import { openInstanceSecret } from './instance-compat.js'
import { createHash } from 'node:crypto'
import type { Sandboxes } from '../agent/sandboxes.js'
import type { SecretBox } from '../auth/seal.js'
import type { WebGrant } from '../auth/web-oauth.js'
import { authenticateDsh } from '../proxy/dsh-client.js'
import type { GatewayCache } from '../storage/redis.js'
import { routeToHandle, type ActiveEntry, type CachedRunningRoute } from './pool-types.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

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

  async publishRouteCache(sandboxId: string, entry: ActiveEntry, launchPath?: string): Promise<void> {
    const path = launchPath ?? entry.launchPath
    if (!this.deps.cache || !this.deps.sealBox || entry.state !== 'running' || !path) return
    const route: CachedRunningRoute = {
      id: entry.handle.id,
      user: entry.handle.user,
      ...(sandboxId !== entry.handle.user ? { sandboxId } : {}),
      ...(entry.handle.profileCode ? { profileCode: entry.handle.profileCode } : {}),
      ...(entry.handle.profilePersist !== undefined ? { profilePersist: entry.handle.profilePersist } : {}),
      provider: entry.handle.provider,
      ...(entry.handle.cubeSandboxId ? { cubeSandboxId: entry.handle.cubeSandboxId } : {}),
      serviceUrl: entry.handle.serviceUrl,
      serviceToken: entry.handle.serviceToken,
      workDir: entry.handle.workDir,
      dshHome: entry.handle.dshHome,
      createdAt: entry.handle.createdAt,
      ...(entry.handle.meta?.cubeTemplate ? { template: String(entry.handle.meta.cubeTemplate) } : {}),
      launchPath: path,
      ...(entry.run ? { leaseEpoch: entry.run.row.leaseEpoch } : {}),
      ...(!entry.oauthOnly && entry.dshCookie ? { dshCookie: entry.dshCookie } : {}),
    }
    await this.deps.cache.setRoute(sandboxId, this.deps.sealBox.seal(JSON.stringify(route), 'route:v2:' + sandboxId), 30)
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

    if (this.deps.sandboxes) {
      const row = await this.deps.sandboxes.get(sandboxId)
      if (!row || row.ownerSub !== user || row.state !== 'running' || !row.cubeSandboxId) return null
      const resolved = await this.deps.runtime.resolveRunning?.(sandboxId, user)
      if (!resolved || resolved.handle.id !== row.cubeSandboxId) return null
      const dshCookie = this.openCookie(row.dshCookieEnc, sandboxId, row.cubeSandboxId)
      const route: CachedRunningRoute = {
        id: resolved.handle.id,
        user,
        ...(sandboxId !== user ? { sandboxId } : {}),
        profileCode: row.profileCode,
        provider: resolved.handle.provider,
        ...(resolved.handle.cubeSandboxId ? { cubeSandboxId: resolved.handle.cubeSandboxId } : {}),
        serviceUrl: resolved.handle.serviceUrl,
        serviceToken: resolved.handle.serviceToken,
        workDir: resolved.handle.workDir,
        dshHome: resolved.handle.dshHome,
        createdAt: resolved.handle.createdAt,
        ...(resolved.handle.meta?.cubeTemplate ? { template: String(resolved.handle.meta.cubeTemplate) } : {}),
        launchPath: resolved.launchPath,
        leaseEpoch: row.leaseEpoch,
        ...(dshCookie ? { dshCookie } : {}),
      }
      if (this.deps.cache && this.deps.sealBox) {
        await this.deps.cache.setRoute(sandboxId, this.deps.sealBox.seal(JSON.stringify(route), 'route:v2:' + sandboxId), 30)
      }
      return route
    }

    const resolved = await this.deps.runtime.resolveRunning?.(sandboxId, user)
    if (!resolved) return null
    const route: CachedRunningRoute = {
      id: resolved.handle.id,
      user,
      ...(sandboxId !== user ? { sandboxId } : {}),
      provider: resolved.handle.provider,
      ...(resolved.handle.cubeSandboxId ? { cubeSandboxId: resolved.handle.cubeSandboxId } : {}),
      serviceUrl: resolved.handle.serviceUrl,
      serviceToken: resolved.handle.serviceToken,
      workDir: resolved.handle.workDir,
      dshHome: resolved.handle.dshHome,
      createdAt: resolved.handle.createdAt,
      ...(resolved.handle.meta?.cubeTemplate ? { template: String(resolved.handle.meta.cubeTemplate) } : {}),
      launchPath: resolved.launchPath,
    }
    if (this.deps.cache && this.deps.sealBox) {
      await this.deps.cache.setRoute(sandboxId, this.deps.sealBox.seal(JSON.stringify(route), 'route:v2:' + sandboxId), 30)
    }
    return route
  }

  getActive(user: string, grant?: WebGrant, sandboxId = user): { handle: SandboxHandle; dshCookie: string } | null {
    const entry = this.deps.entries.get(sandboxId)
    if (!entry || entry.state !== 'running' || entry.handle.user !== user) return null
    const dshCookie = grant ? entry.webCookies.get(grant) : entry.dshCookie
    return dshCookie ? { handle: entry.handle, dshCookie } : null
  }

  async resolveActive(user: string, grant?: WebGrant, sandboxId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    const local = this.deps.entries.get(sandboxId)
    if (local && local.state === 'running' && local.handle.user === user) {
      if (this.deps.cache || this.deps.sandboxes) {
        const cached = await this.readCachedRoute(sandboxId, user)
        if (cached) {
          if (cached.id !== local.handle.id) {
            this.deps.detachLocalEntry(sandboxId, local)
          } else {
            const dshCookie = grant ? local.webCookies.get(grant) : local.dshCookie
            return dshCookie ? { handle: local.handle, dshCookie } : null
          }
        } else if (this.deps.sandboxes) {
          const row = await this.deps.sandboxes.get(sandboxId)
          if (!row || row.ownerSub !== user || row.state !== 'running' || row.cubeSandboxId !== local.handle.id) {
            this.deps.detachLocalEntry(sandboxId, local)
            return null
          }
          const dshCookie = grant ? local.webCookies.get(grant) : local.dshCookie
          return dshCookie ? { handle: local.handle, dshCookie } : null
        } else {
          const dshCookie = grant ? local.webCookies.get(grant) : local.dshCookie
          return dshCookie ? { handle: local.handle, dshCookie } : null
        }
      } else {
        const dshCookie = grant ? local.webCookies.get(grant) : local.dshCookie
        return dshCookie ? { handle: local.handle, dshCookie } : null
      }
    }

    const route = await this.loadRunningRoute(user, sandboxId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())

    if (grant) {
      const existing = this.getStatelessWebCookie(grant, sandboxId)
      if (existing && existing.cubeSandboxId === route.id) {
        if (existing.rejected || !existing.cookie) return null
        return { handle, dshCookie: existing.cookie }
      }
      const token = await grant.accessToken()
      const key = `oauth:${sandboxId}:${route.id}:${sha256(Buffer.from(token)).slice(0, 16)}`
      const dshCookie = await this.coalesceHandshake(key, () => authenticateDsh(handle, route.launchPath, token))
      this.setStatelessWebCookie(grant, sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
      return { handle, dshCookie }
    }

    if (route.dshCookie) return { handle, dshCookie: route.dshCookie }
    const existing = this.statelessCookies.get(sandboxId)
    if (existing && existing.cubeSandboxId === route.id) return { handle, dshCookie: existing.cookie }
    const dshCookie = await this.coalesceHandshake(`pwd:${sandboxId}:${route.id}`, () => authenticateDsh(handle, route.launchPath))
    this.statelessCookies.set(sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
    if (this.deps.cache && this.deps.sealBox) {
      const updated: CachedRunningRoute = { ...route, dshCookie }
      await this.deps.cache.setRoute(sandboxId, this.deps.sealBox.seal(JSON.stringify(updated), 'route:v2:' + sandboxId), 30)
    }
    return { handle, dshCookie }
  }

  async rebindRunning(user: string, grant?: WebGrant, sandboxId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (grant && grant.user !== user) throw Error('OAuth account mismatch')
    const local = this.deps.entries.get(sandboxId)
    if (local && local.state === 'running' && local.handle.user === user) {
      if (this.deps.sandboxes) {
        const row = await this.deps.sandboxes.get(sandboxId)
        if (!row || row.ownerSub !== user || row.state !== 'running' || row.cubeSandboxId !== local.handle.id) {
          this.deps.detachLocalEntry(sandboxId, local)
        } else {
          return this.deps.withUserLock(sandboxId, () => this.bindDsh(local, grant))
        }
      } else {
        return this.deps.withUserLock(sandboxId, () => this.bindDsh(local, grant))
      }
    }
    const route = await this.loadRunningRoute(user, sandboxId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())
    const dshCookie = await authenticateDsh(handle, route.launchPath, await grant?.accessToken())
    if (grant) this.setStatelessWebCookie(grant, sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
    else {
      this.statelessCookies.set(sandboxId, { cubeSandboxId: route.id, cookie: dshCookie })
      if (this.deps.cache && this.deps.sealBox) {
        await this.deps.cache.setRoute(sandboxId, this.deps.sealBox.seal(JSON.stringify({ ...route, dshCookie }), 'route:v2:' + sandboxId), 30)
      }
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
