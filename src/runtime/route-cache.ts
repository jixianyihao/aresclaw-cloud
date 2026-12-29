import { openInstanceSecret } from './instance-compat.js'
import { hash } from 'node:crypto'
import type { Sandboxes } from '../agent/sandboxes.js'
import type { SecretBox } from '../auth/seal.js'
import type { WebGrant } from '../auth/web-oauth.js'
import { authenticateDsh } from '../proxy/dsh-client.js'
import type { GatewayCache } from '../storage/redis.js'
import { routeToHandle, type ActiveEntry, type CachedRunningRoute } from './pool-types.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'

export interface RouteCoordinatorDeps {
  entries: Map<string, ActiveEntry>
  sandboxes?: Sandboxes
  cache?: GatewayCache
  sealBox?: Pick<SecretBox, 'seal' | 'open'>
  runtime: SandboxRuntime
  control: GuestControl
  clock: () => number
  detachLocalEntry: (sandboxId: string, entry: ActiveEntry) => void
  withUserLock: <T>(sandboxId: string, fn: () => Promise<T>) => Promise<T>
}

/**
 * Owns stateless hot-route caching (Redis + PG), sealed cookie storage,
 * per-WebGrant cookie isolation, and coalesced DSH authentication handshakes.
 */
export class SandboxRouteCoordinator {
  private readonly statelessCookies = new Map<string, { cubeSandboxId: string; cookie: string }>()
  private readonly statelessWebCookies = new WeakMap<WebGrant, Map<string, { cubeSandboxId: string; cookie: string; rejected?: boolean }>>()
  private readonly handshakeInFlight = new Map<string, Promise<string>>()

  constructor(private readonly deps: RouteCoordinatorDeps) {}

  seal(value: string, context: string): string | null {
    return this.deps.sealBox ? this.deps.sealBox.seal(value, context) : null
  }

  openSealed(value: string | null | undefined, context: string): string | undefined {
    if (!value || !this.deps.sealBox) return undefined
    try {
      return this.deps.sealBox.open(value, context)
    } catch {
      return undefined
    }
  }

  openCookie(value: string | null, sandboxId: string, cubeSandboxId: string): string | undefined {
    if (!value || !this.deps.sealBox) return undefined
    try {
      return openInstanceSecret(this.deps.sealBox, value, cubeSandboxId, id => 'dsh:' + sandboxId + ':' + id)
    } catch {
      // Expired or unavailable login state is recovered by the DSH handshake.
      return undefined
    }
  }

  getCachedStatelessCookie(sandboxId: string, cubeSandboxId: string): string | undefined {
    const rec = this.statelessCookies.get(sandboxId)
    return rec && rec.cubeSandboxId === cubeSandboxId ? rec.cookie : undefined
  }

  private async cacheRoute(sandboxId: string, route: CachedRunningRoute) {
    const { cache, sealBox } = this.deps
    if (cache && sealBox) await cache.setRoute(sandboxId, sealBox.seal(JSON.stringify(route), 'route:v2:' + sandboxId), 30)
    return route
  }

  private routeFields(sandboxId: string, handle: SandboxHandle, launchPath: string) {
    const { id, user, provider, cubeSandboxId, serviceUrl, serviceToken, workDir, dshHome, createdAt } = handle
    return {
      id, user, provider, cubeSandboxId, serviceUrl, serviceToken, workDir, dshHome, createdAt, launchPath,
      ...(sandboxId !== user ? { sandboxId } : {}),
      ...(handle.meta?.cubeTemplate ? { template: String(handle.meta.cubeTemplate) } : {}),
    }
  }

  async publishRouteCache(sandboxId: string, entry: ActiveEntry, launchPath?: string): Promise<void> {
    const path = launchPath ?? entry.launchPath
    if (!this.deps.cache || !this.deps.sealBox || entry.state !== 'running' || !path) return
    await this.cacheRoute(sandboxId, {
      ...this.routeFields(sandboxId, entry.handle, path),
      profileCode: entry.handle.profileCode,
      profilePersist: entry.handle.profilePersist,
      leaseEpoch: entry.run?.row.leaseEpoch,
      ...(!entry.oauthOnly && entry.dshCookie ? { dshCookie: entry.dshCookie } : {}),
    })
  }

  async readCachedRoute(sandboxId: string, expectedUser?: string): Promise<CachedRunningRoute | null> {
    if (!this.deps.cache || !this.deps.sealBox) return null
    const sealed = await this.deps.cache.getRoute(sandboxId)
    if (!sealed) return null
    const raw = this.openSealed(sealed, 'route:v2:' + sandboxId)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as CachedRunningRoute
      if (parsed && parsed.id && parsed.serviceUrl && parsed.launchPath &&
          (!expectedUser || parsed.user === expectedUser)) return parsed
    } catch {}
    return null
  }

  async invalidateRoute(sandboxId: string): Promise<void> {
    this.statelessCookies.delete(sandboxId)
    await this.deps.cache?.delRoute(sandboxId)
  }

  async loadRunningRoute(user: string, sandboxId = user): Promise<CachedRunningRoute | null> {
    const cached = await this.readCachedRoute(sandboxId, user)
    if (cached) return cached

    const row = await this.deps.sandboxes?.get(sandboxId)
    if (this.deps.sandboxes && (!row || row.ownerSub !== user || row.state !== 'running' || !row.cubeSandboxId)) return null
    const resolved = await this.deps.runtime.resolveRunning?.(sandboxId, user)
    if (!resolved || resolved.handle.user !== user || (row && resolved.handle.id !== row.cubeSandboxId)) return null
    const route = this.routeFields(sandboxId, resolved.handle, resolved.launchPath)
    return this.cacheRoute(sandboxId, row ? {
      ...route, profileCode: row.profileCode, leaseEpoch: row.leaseEpoch,
      dshCookie: this.openCookie(row.dshCookieEnc, sandboxId, route.id),
    } : route)
  }

  getActive(user: string, grant?: WebGrant, sandboxId = user): { handle: SandboxHandle; dshCookie: string } | null {
    const entry = this.deps.entries.get(sandboxId)
    if (!entry || entry.state !== 'running' || entry.handle.user !== user) return null
    const dshCookie = grant ? entry.webCookies.get(grant) : entry.dshCookie
    return dshCookie ? { handle: entry.handle, dshCookie } : null
  }

  async validateLocalRunning(entry: ActiveEntry) {
    if (!this.deps.sandboxes) return true
    const { handle, sandboxId } = entry
    const row = await this.deps.sandboxes.get(sandboxId)
    if (row?.ownerSub === handle.user && row.state === 'running' && row.cubeSandboxId === handle.id) return true
    this.deps.detachLocalEntry(sandboxId, entry)
    return false
  }

  async resolveActive(user: string, grant?: WebGrant, sandboxId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (grant && grant.user !== user) return null
    const local = this.deps.entries.get(sandboxId)
    if (local?.state === 'running' && local.handle.user === user) {
      const cached = await this.readCachedRoute(sandboxId, user)
      if (!cached && !this.deps.sandboxes) return this.getActive(user, grant, sandboxId)
      if (!cached && !await this.validateLocalRunning(local)) return null
      if (cached && cached.id !== local.handle.id) {
        this.deps.detachLocalEntry(sandboxId, local)
      } else {
        const active = this.getActive(user, grant, sandboxId)
        const launchPath = cached?.launchPath ?? local.launchPath
        if (active || !grant || !launchPath || this.deps.entries.get(sandboxId) !== local) return active
        return this.resolveWebRoute(grant, sandboxId, local.handle, launchPath)
      }
    }

    const route = await this.loadRunningRoute(user, sandboxId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())

    if (grant) return this.resolveWebRoute(grant, sandboxId, handle, route.launchPath)

    if (route.dshCookie) return { handle, dshCookie: route.dshCookie }
    const existing = this.statelessCookies.get(sandboxId)
    if (existing && existing.cubeSandboxId === route.id) return { handle, dshCookie: existing.cookie }
    const dshCookie = await this.coalesceHandshake(`pwd:${sandboxId}:${route.id}`, () => authenticateDsh(handle, route.launchPath))
    this.statelessCookies.set(sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
    await this.cacheRoute(sandboxId, { ...route, dshCookie })
    return { handle, dshCookie }
  }

  private async resolveWebRoute(grant: WebGrant, sandboxId: string, handle: SandboxHandle, launchPath: string) {
    const existing = this.getStatelessWebCookie(grant, sandboxId)
    if (existing?.cubeSandboxId === handle.id) {
      if (existing.rejected || !existing.cookie) return null
      return { handle, dshCookie: existing.cookie }
    }
    const token = await grant.accessToken()
    const key = `oauth:${sandboxId}:${handle.id}:${hash('sha256', token).slice(0, 16)}`
    const dshCookie = await this.coalesceHandshake(key, () => authenticateDsh(handle, launchPath, token))
    this.setStatelessWebCookie(grant, sandboxId, { cubeSandboxId: handle.id, cookie: dshCookie })
    return { handle, dshCookie }
  }

  async rebindRunning(user: string, grant?: WebGrant, sandboxId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (grant && grant.user !== user) throw Error('OAuth account mismatch')
    const local = this.deps.entries.get(sandboxId)
    if (local?.state === 'running' && local.handle.user === user && await this.validateLocalRunning(local)) {
      return this.deps.withUserLock(sandboxId, () => this.bindDsh(local, grant))
    }
    const route = await this.loadRunningRoute(user, sandboxId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())
    const dshCookie = await authenticateDsh(handle, route.launchPath, await grant?.accessToken())
    if (grant) this.setStatelessWebCookie(grant, sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
    else {
      this.statelessCookies.set(sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
      await this.cacheRoute(sandboxId, { ...route, dshCookie })
    }
    return { handle, dshCookie }
  }

  rejectWebCookie(grant: WebGrant | undefined, cookie: string, sandboxId?: string): void {
    if (grant) {
      const targetId = sandboxId ?? grant.user
      const entry = this.deps.entries.get(targetId)
      if (entry?.webCookies.get(grant) === cookie) entry.webCookies.delete(grant)
      const stateless = this.getStatelessWebCookie(grant, targetId)
      if (stateless && stateless.cookie === cookie) {
        this.setStatelessWebCookie(grant, targetId, { cubeSandboxId: stateless.cubeSandboxId, cookie: '', rejected: true })
      }
      return
    }
    if (sandboxId) {
      const cached = this.statelessCookies.get(sandboxId)
      if (cached && cached.cookie === cookie) this.statelessCookies.delete(sandboxId)
      void this.deps.cache?.delRoute(sandboxId)
    }
  }

  async bindDsh(entry: ActiveEntry, grant?: WebGrant, launchPath?: string): Promise<{ handle: SandboxHandle; dshCookie: string }> {
    if (grant) entry.oauthOnly = true
    if (!launchPath) {
      const existing = grant ? entry.webCookies.get(grant) : entry.dshCookie
      if (existing) return { handle: entry.handle, dshCookie: existing }
      launchPath = entry.launchPath ?? (await this.deps.control.startDshAndWait(entry.handle)).launchPath ?? undefined
    }
    if (!launchPath) throw new Error('DSH started without launchPath')
    entry.launchPath = launchPath
    const dshCookie = await authenticateDsh(entry.handle, launchPath, await grant?.accessToken())
    if (grant) {
      entry.webCookies.set(grant, dshCookie)
      this.setStatelessWebCookie(grant, entry.sandboxId, { cubeSandboxId: entry.handle.id, cookie: dshCookie })
    }
    entry.dshCookie = dshCookie
    return { handle: entry.handle, dshCookie }
  }

  private getStatelessWebCookie(grant: WebGrant, sandboxId: string) {
    return this.statelessWebCookies.get(grant)?.get(sandboxId)
  }

  private setStatelessWebCookie(
    grant: WebGrant,
    sandboxId: string,
    entry: { cubeSandboxId: string; cookie: string; rejected?: boolean },
  ) {
    let bySandbox = this.statelessWebCookies.get(grant)
    if (!bySandbox) {
      bySandbox = new Map()
      this.statelessWebCookies.set(grant, bySandbox)
    }
    bySandbox.set(sandboxId, entry)
  }

  private coalesceHandshake(key: string, fn: () => Promise<string>): Promise<string> {
    let pending = this.handshakeInFlight.get(key)
    if (!pending) {
      pending = fn().finally(() => {
        if (this.handshakeInFlight.get(key) === pending) this.handshakeInFlight.delete(key)
      })
      this.handshakeInFlight.set(key, pending)
    }
    return pending
  }
}
