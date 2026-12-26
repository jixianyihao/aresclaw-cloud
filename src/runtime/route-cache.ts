import { createHash } from 'node:crypto'
import type { Workspaces } from '../agent/workspaces.js'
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
  workspaces?: Workspaces
  cache?: GatewayCache
  sealBox?: Pick<SecretBox, 'seal' | 'open'>
  runtime: SandboxRuntime
  control: GuestControl
  clock: () => number
  detachLocalEntry: (wsId: string, entry: ActiveEntry) => void
  withUserLock: <T>(wsId: string, fn: () => Promise<T>) => Promise<T>
}

/**
 * Owns stateless hot-route caching (Redis + PG), sealed cookie storage,
 * per-WebGrant cookie isolation, and coalesced DSH authentication handshakes.
 */
export class SandboxRouteCoordinator {
  private readonly statelessCookies = new Map<string, { sandboxId: string; cookie: string }>()
  private readonly statelessWebCookies = new WeakMap<WebGrant, Map<string, { sandboxId: string; cookie: string; rejected?: boolean }>>()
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

  getCachedStatelessCookie(wsId: string, sandboxId: string): string | undefined {
    const rec = this.statelessCookies.get(wsId)
    return rec && rec.sandboxId === sandboxId ? rec.cookie : undefined
  }

  async publishRouteCache(wsId: string, entry: ActiveEntry, launchPath?: string): Promise<void> {
    const path = launchPath ?? entry.launchPath
    if (!this.deps.cache || !this.deps.sealBox || entry.state !== 'running' || !path) return
    const route: CachedRunningRoute = {
      id: entry.handle.id,
      user: entry.handle.user,
      ...(wsId !== entry.handle.user ? { workspaceId: wsId } : {}),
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
    await this.deps.cache.setRoute(wsId, this.deps.sealBox.seal(JSON.stringify(route), 'route:' + wsId), 30)
  }

  async readCachedRoute(wsId: string, expectedUser?: string): Promise<CachedRunningRoute | null> {
    if (!this.deps.cache || !this.deps.sealBox) return null
    const sealed = await this.deps.cache.getRoute(wsId)
    if (!sealed) return null
    const raw = this.openSealed(sealed, 'route:' + wsId)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as CachedRunningRoute
      if (parsed && parsed.id && parsed.serviceUrl && parsed.launchPath &&
          (!expectedUser || parsed.user === expectedUser)) return parsed
    } catch {}
    return null
  }

  async invalidateRoute(wsId: string): Promise<void> {
    this.statelessCookies.delete(wsId)
    await this.deps.cache?.delRoute(wsId)
  }

  async loadRunningRoute(user: string, workspaceId = user): Promise<CachedRunningRoute | null> {
    const cached = await this.readCachedRoute(workspaceId, user)
    if (cached) return cached

    if (this.deps.workspaces) {
      const row = await this.deps.workspaces.get(workspaceId)
      if (!row || row.ownerSub !== user || row.state !== 'running' || !row.sandboxId) return null
      const resolved = await this.deps.runtime.resolveRunning?.(workspaceId, user)
      if (!resolved || resolved.handle.id !== row.sandboxId) return null
      const dshCookie = this.openSealed(row.dshCookieEnc, 'dsh:' + workspaceId + ':' + row.sandboxId)
      const route: CachedRunningRoute = {
        id: resolved.handle.id,
        user,
        ...(workspaceId !== user ? { workspaceId } : {}),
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
        await this.deps.cache.setRoute(workspaceId, this.deps.sealBox.seal(JSON.stringify(route), 'route:' + workspaceId), 30)
      }
      return route
    }

    const resolved = await this.deps.runtime.resolveRunning?.(workspaceId, user)
    if (!resolved) return null
    const route: CachedRunningRoute = {
      id: resolved.handle.id,
      user,
      ...(workspaceId !== user ? { workspaceId } : {}),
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
      await this.deps.cache.setRoute(workspaceId, this.deps.sealBox.seal(JSON.stringify(route), 'route:' + workspaceId), 30)
    }
    return route
  }

  getActive(user: string, grant?: WebGrant, workspaceId = user): { handle: SandboxHandle; dshCookie: string } | null {
    const entry = this.deps.entries.get(workspaceId)
    if (!entry || entry.state !== 'running' || entry.handle.user !== user) return null
    const dshCookie = grant ? entry.webCookies.get(grant) : entry.dshCookie
    return dshCookie ? { handle: entry.handle, dshCookie } : null
  }

  async resolveActive(user: string, grant?: WebGrant, workspaceId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    const local = this.deps.entries.get(workspaceId)
    if (local && local.state === 'running' && local.handle.user === user) {
      if (this.deps.cache || this.deps.workspaces) {
        const cached = await this.readCachedRoute(workspaceId, user)
        if (cached) {
          if (cached.id !== local.handle.id) {
            this.deps.detachLocalEntry(workspaceId, local)
          } else {
            const dshCookie = grant ? local.webCookies.get(grant) : local.dshCookie
            return dshCookie ? { handle: local.handle, dshCookie } : null
          }
        } else if (this.deps.workspaces) {
          const row = await this.deps.workspaces.get(workspaceId)
          if (!row || row.ownerSub !== user || row.state !== 'running' || row.sandboxId !== local.handle.id) {
            this.deps.detachLocalEntry(workspaceId, local)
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

    const route = await this.loadRunningRoute(user, workspaceId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())

    if (grant) {
      const existing = this.getStatelessWebCookie(grant, workspaceId)
      if (existing && existing.sandboxId === route.id) {
        if (existing.rejected || !existing.cookie) return null
        return { handle, dshCookie: existing.cookie }
      }
      const token = await grant.accessToken()
      const key = `oauth:${workspaceId}:${route.id}:${sha256(Buffer.from(token)).slice(0, 16)}`
      const dshCookie = await this.coalesceHandshake(key, () => authenticateDsh(handle, route.launchPath, token))
      this.setStatelessWebCookie(grant, workspaceId, { sandboxId: route.id, cookie: dshCookie })
      return { handle, dshCookie }
    }

    if (route.dshCookie) return { handle, dshCookie: route.dshCookie }
    const existing = this.statelessCookies.get(workspaceId)
    if (existing && existing.sandboxId === route.id) return { handle, dshCookie: existing.cookie }
    const dshCookie = await this.coalesceHandshake(`pwd:${workspaceId}:${route.id}`, () => authenticateDsh(handle, route.launchPath))
    this.statelessCookies.set(workspaceId, { sandboxId: route.id, cookie: dshCookie })
    if (this.deps.cache && this.deps.sealBox) {
      const updated: CachedRunningRoute = { ...route, dshCookie }
      await this.deps.cache.setRoute(workspaceId, this.deps.sealBox.seal(JSON.stringify(updated), 'route:' + workspaceId), 30)
    }
    return { handle, dshCookie }
  }

  async rebindRunning(user: string, grant?: WebGrant, workspaceId = user): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (grant && grant.user !== user) throw Error('OAuth account mismatch')
    const local = this.deps.entries.get(workspaceId)
    if (local && local.state === 'running' && local.handle.user === user) {
      if (this.deps.workspaces) {
        const row = await this.deps.workspaces.get(workspaceId)
        if (!row || row.ownerSub !== user || row.state !== 'running' || row.sandboxId !== local.handle.id) {
          this.deps.detachLocalEntry(workspaceId, local)
        } else {
          return this.deps.withUserLock(workspaceId, () => this.bindDsh(local, grant))
        }
      } else {
        return this.deps.withUserLock(workspaceId, () => this.bindDsh(local, grant))
      }
    }
    const route = await this.loadRunningRoute(user, workspaceId)
    if (!route) return null
    const handle = routeToHandle(route, this.deps.clock())
    const dshCookie = await authenticateDsh(handle, route.launchPath, await grant?.accessToken())
    if (grant) this.setStatelessWebCookie(grant, workspaceId, { sandboxId: route.id, cookie: dshCookie })
    else {
      this.statelessCookies.set(workspaceId, { sandboxId: route.id, cookie: dshCookie })
      if (this.deps.cache && this.deps.sealBox) {
        await this.deps.cache.setRoute(workspaceId, this.deps.sealBox.seal(JSON.stringify({ ...route, dshCookie }), 'route:' + workspaceId), 30)
      }
    }
    return { handle, dshCookie }
  }

  rejectWebCookie(grant: WebGrant | undefined, cookie: string, workspaceId?: string): void {
    if (grant) {
      const wsId = workspaceId ?? grant.user
      const entry = this.deps.entries.get(wsId)
      if (entry?.webCookies.get(grant) === cookie) entry.webCookies.delete(grant)
      const stateless = this.getStatelessWebCookie(grant, wsId)
      if (stateless && stateless.cookie === cookie) {
        this.setStatelessWebCookie(grant, wsId, { sandboxId: stateless.sandboxId, cookie: '', rejected: true })
      }
      return
    }
    if (workspaceId) {
      const cached = this.statelessCookies.get(workspaceId)
      if (cached && cached.cookie === cookie) this.statelessCookies.delete(workspaceId)
      void this.deps.cache?.delRoute(workspaceId)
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
      this.setStatelessWebCookie(grant, entry.workspaceId, { sandboxId: entry.handle.id, cookie: dshCookie })
    }
    entry.dshCookie = dshCookie
    return { handle: entry.handle, dshCookie }
  }

  private getStatelessWebCookie(grant: WebGrant, wsId: string) {
    return this.statelessWebCookies.get(grant)?.get(wsId)
  }

  private setStatelessWebCookie(
    grant: WebGrant,
    wsId: string,
    entry: { sandboxId: string; cookie: string; rejected?: boolean },
  ) {
    let byWs = this.statelessWebCookies.get(grant)
    if (!byWs) {
      byWs = new Map()
      this.statelessWebCookies.set(grant, byWs)
    }
    byWs.set(wsId, entry)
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
