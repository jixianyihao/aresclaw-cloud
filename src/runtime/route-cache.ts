import { hash } from 'node:crypto'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { SecretBox } from '../auth/seal.js'
import type { WebGrant } from '../auth/web-oauth.js'
import { authenticateDsh } from '../proxy/dsh-client.js'
import type { GatewayCache } from '../storage/redis.js'
import { matchesRunningDsh, routeToHandle, type ActiveEntry, type CachedRunningRoute } from './pool-types.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'

type CachedCookie = { cubeSandboxId: string; dshPid?: number | null; launchPath: string; cookie: string; rejected?: boolean }

export interface RouteCoordinatorDeps {
  entries: Map<string, ActiveEntry>
  sandboxes: Sandboxes
  cache?: GatewayCache
  sealBox?: Pick<SecretBox, 'seal' | 'open'>
  runtime: SandboxRuntime
  control: GuestControl
  clock: () => number
  detachLocalEntry: (sandboxId: string, entry: ActiveEntry) => void
  withUserLock: <T>(sandboxId: string, fn: () => Promise<T>) => Promise<T>
}

export type RouteCheck = { row: SandboxRecord; publish: boolean }

/**
 * Owns stateless hot-route caching (Redis + PG), sealed cookie storage,
 * per-WebGrant cookie isolation, and coalesced DSH authentication handshakes.
 */
export class SandboxRouteCoordinator {
  private readonly statelessCookies = new Map<string, CachedCookie>()
  private readonly statelessWebCookies = new WeakMap<WebGrant, Map<string, CachedCookie>>()
  private readonly handshakeInFlight = new Map<string, Promise<string>>()

  constructor(private readonly deps: RouteCoordinatorDeps) {}

  get hasSealBox(): boolean {
    return Boolean(this.deps.sealBox)
  }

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
      return this.deps.sealBox.open(value, 'dsh:' + sandboxId + ':' + cubeSandboxId)
    } catch {
      // Expired or unavailable login state is recovered by the DSH handshake.
      return undefined
    }
  }

  getCachedStatelessCookie(sandboxId: string, cubeSandboxId: string, launchPath: string | null, dshPid?: number | null) {
    const rec = this.statelessCookies.get(sandboxId)
    return rec?.cubeSandboxId === cubeSandboxId && rec.launchPath === launchPath && rec.dshPid === dshPid ? rec.cookie : undefined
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
      dshPid: entry.dshPid,
      leaseEpoch: entry.run.row.leaseEpoch,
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

  private async loadRunningRoute(user: string, sandboxId: string, check?: RouteCheck): Promise<CachedRunningRoute | null> {
    const pinned = check?.row
    const cached = await this.readCachedRoute(sandboxId, user)
    if (cached && (!pinned || (cached.id === pinned.cubeSandboxId && cached.leaseEpoch === pinned.leaseEpoch &&
        cached.launchPath === pinned.launchPath && cached.dshPid === pinned.dshPid))) return cached

    const row = pinned ?? await this.deps.sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user || row.state !== 'running' || !row.cubeSandboxId) return null
    const resolved = this.deps.runtime.resolveRunning?.(row)
    if (!resolved || resolved.handle.user !== user || resolved.handle.id !== row.cubeSandboxId) return null
    const route = {
      ...this.routeFields(sandboxId, resolved.handle, resolved.launchPath),
      profileCode: row.profileCode, leaseEpoch: row.leaseEpoch, dshPid: row.dshPid,
      dshCookie: this.openCookie(row.dshCookieEnc, sandboxId, resolved.handle.id),
    }
    // Only the transition owner or a pinned writer can safely populate a shared route.
    return check?.publish ? this.cacheRoute(sandboxId, route) : route
  }

  getActive(user: string, grant?: WebGrant, sandboxId = user): { handle: SandboxHandle; dshCookie: string } | null {
    const entry = this.deps.entries.get(sandboxId)
    if (!entry || entry.state !== 'running' || entry.handle.user !== user) return null
    const dshCookie = grant ? entry.webCookies.get(grant) : entry.dshCookie
    return dshCookie ? { handle: entry.handle, dshCookie } : null
  }

  async validateLocalRunning(entry: ActiveEntry, current?: CachedRunningRoute | SandboxRecord | null) {
    const { sandboxId } = entry
    const matches = current && 'id' in current
      ? current.id === entry.handle.id && current.launchPath === entry.launchPath &&
        (current.dshPid == null || current.dshPid === entry.dshPid)
      : matchesRunningDsh(entry, current ?? await this.deps.sandboxes.get(sandboxId))
    if (entry.state !== 'running' || this.deps.entries.get(sandboxId) !== entry) return false
    if (matches) return true
    this.deps.detachLocalEntry(sandboxId, entry)
    return false
  }

  async resolveActive(user: string, grant?: WebGrant, sandboxId = user, check?: RouteCheck): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (grant && grant.user !== user) return null
    const local = this.deps.entries.get(sandboxId)
    if (local?.state === 'running' && local.handle.user === user) {
      const current = check?.row ?? await this.readCachedRoute(sandboxId, user)
      if (await this.validateLocalRunning(local, current)) {
        if (this.deps.entries.get(sandboxId) !== local || local.state !== 'running') return null
        const active = this.getActive(user, grant, sandboxId)
        if (active || !grant || !local.launchPath) return active
        return this.resolveWebRoute(grant, sandboxId, local.handle, local.launchPath, local.dshPid)
      }
      // Re-resolve a detached handle, but never bypass a local transition in progress.
      if (this.deps.entries.has(sandboxId)) return null
    }

    const route = await this.loadRunningRoute(user, sandboxId, check)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())

    if (grant) return this.resolveWebRoute(grant, sandboxId, handle, route.launchPath, route.dshPid)

    const existing = this.getCachedStatelessCookie(sandboxId, route.id, route.launchPath, route.dshPid) ?? route.dshCookie
    if (existing) return { handle, dshCookie: existing }
    const key = `pwd:${sandboxId}:${route.id}:${route.dshPid}:${route.launchPath}`
    const dshCookie = await this.coalesceHandshake(key, () => authenticateDsh(handle, route.launchPath))
    this.statelessCookies.set(sandboxId, { cubeSandboxId: route.id, launchPath: route.launchPath, dshPid: route.dshPid, cookie: dshCookie })
    return { handle, dshCookie }
  }

  private async resolveWebRoute(grant: WebGrant, sandboxId: string, handle: SandboxHandle, launchPath: string, dshPid?: number | null) {
    const existing = this.getStatelessWebCookie(grant, sandboxId)
    if (existing?.cubeSandboxId === handle.id && existing.launchPath === launchPath && existing.dshPid === dshPid) {
      if (existing.rejected || !existing.cookie) return null
      return { handle, dshCookie: existing.cookie }
    }
    const token = await grant.accessToken()
    const key = `oauth:${sandboxId}:${handle.id}:${dshPid}:${launchPath}:${hash('sha256', token).slice(0, 16)}`
    const dshCookie = await this.coalesceHandshake(key, () => authenticateDsh(handle, launchPath, token))
    this.setStatelessWebCookie(grant, sandboxId, { cubeSandboxId: handle.id, launchPath, dshPid, cookie: dshCookie })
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
    const session = { cubeSandboxId: route.id, launchPath: route.launchPath, dshPid: route.dshPid, cookie: dshCookie }
    if (grant) this.setStatelessWebCookie(grant, sandboxId, session)
    else this.statelessCookies.set(sandboxId, session)
    return { handle, dshCookie }
  }

  rejectWebCookie(grant: WebGrant | undefined, cookie: string, sandboxId?: string): void {
    if (grant) {
      const targetId = sandboxId ?? grant.user
      const entry = this.deps.entries.get(targetId)
      if (entry?.webCookies.get(grant) === cookie) entry.webCookies.delete(grant)
      const stateless = this.getStatelessWebCookie(grant, targetId)
      if (stateless && stateless.cookie === cookie) {
        this.setStatelessWebCookie(grant, targetId, { ...stateless, cookie: '', rejected: true })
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
      if (entry.launchPath) {
        launchPath = entry.launchPath
      } else {
        const ready = await this.deps.control.startDshAndWait(entry.handle)
        if (ready.dshPid != null) entry.dshPid = ready.dshPid
        launchPath = ready.launchPath ?? undefined
      }
    }
    if (!launchPath) throw new Error('DSH started without launchPath')
    entry.launchPath = launchPath
    const dshCookie = await authenticateDsh(entry.handle, launchPath, await grant?.accessToken())
    if (grant) {
      entry.webCookies.set(grant, dshCookie)
      this.setStatelessWebCookie(grant, entry.sandboxId, { cubeSandboxId: entry.handle.id, launchPath, dshPid: entry.dshPid, cookie: dshCookie })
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
    entry: CachedCookie,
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
