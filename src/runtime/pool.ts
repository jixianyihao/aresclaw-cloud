import { randomUUID } from 'node:crypto'
import type { GatewayCache } from '../storage/redis.js'
import { TaskBusy, hasNativeWork, type NativePolicy } from '../agent/native.js'
import { Environments, type Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import { InvalidBusinessTemplate, type SandboxProfile } from '../agent/templates.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import { lifecycleTiming, sessionsExcluded } from './lifecycle-policy.js'
import { hasRecoveryPoint, SandboxRun, type BackupControl } from './sandbox-run.js'
import type { SyncReason } from '../storage/types.js'
import { DshSessionExpired, DshUnavailable, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'
import { GovernanceObserver } from './governance-observer.js'
import { logError, logWarn } from '../server/log.js'
import { PoolGovernanceLoop } from './governance-loop.js'
import { SandboxRouteCoordinator, type RouteCheck } from './route-cache.js'
import { SandboxManager } from './sandbox-manager.js'
import { observeSnapshot, SandboxSleepCoordinator } from './sleep-coordinator.js'
import { matchesRunningDsh } from './pool-types.js'
import type {
  AccountPoolOptions,
  ActiveEntry,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
  SleepCommand,
  SyncSummary,
} from './pool-types.js'

export type {
  AccountPoolOptions,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
  SandboxSummaryView,
  SyncSummary,
} from './pool-types.js'

function applyProfile(handle: SandboxHandle, profile?: SandboxProfile) {
  if (!profile) return
  handle.profileCode = profile.code
  handle.profilePersist = profile.profilePersist
  handle.allowSkillInstall = profile.allowSkillInstall
}

/**
 * Core sandbox lifecycle state machine (wake / open / locking / facade).
 * Delegates hot-route caching & DSH handshakes to `SandboxRouteCoordinator`,
 * sandbox catalog CRUD to `SandboxManager`,
 * Restic snapshot sync / pause / destroy to `SandboxSleepCoordinator`,
 * periodic sweeps & leader election to `PoolGovernanceLoop`,
 * and catalog/metrics side-effects to `PoolLifecycleObserver` listeners.
 */
export class AccountSandboxPool {
  private readonly sandboxes: Sandboxes
  private readonly transitionLocks: Environments
  private readonly governance?: UserGovernanceStore
  private readonly observers: PoolLifecycleObserver[]
  private readonly guestBackup?: BackupControl
  private readonly cache?: GatewayCache
  private readonly runtime: SandboxRuntime
  private readonly getUserSessionState: AccountPoolOptions['getUserSessionState']
  private readonly activeGrant?: AccountPoolOptions['activeGrant']
  private readonly idleTimeoutMs: number
  private readonly syncIntervalMs: number
  private readonly renewIntervalMs: number
  private readonly onSandboxDestroyed?: (handle: SandboxHandle) => void
  private readonly clock: () => number
  private readonly control: GuestControl
  private readonly native?: NativePolicy

  private static readonly MAX_EVENT_KEYS = 2_000
  private static readonly MAX_ACTIVITY_KEYS = 5_000

  private readonly entries = new Map<string, ActiveEntry>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly checking = new Map<string, Promise<boolean>>()
  private readonly busyUsers = new Set<string>()
  private readonly events = new Map<string, LifecycleEvent[]>()
  private readonly pins = new Map<string, number>()
  private readonly podId = randomUUID()
  private readonly wsCounts = new Map<string, number>()
  private readonly wsPins = new Map<string, string>()
  private readonly activeWorkCleanups = new Set<() => Promise<void>>()
  private readonly pendingActivity = new Map<string, number>()
  private readonly lastRedisActivity = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null

  private readonly router: SandboxRouteCoordinator
  private readonly sandboxManager: SandboxManager
  private readonly sleeper: SandboxSleepCoordinator
  private readonly loop: PoolGovernanceLoop

  constructor(options: AccountPoolOptions) {
    this.sandboxes = options.sandboxes
    this.transitionLocks = options.native?.environments ?? new Environments(options.sandboxes.db, 30_000)
    this.governance = options.governance
    this.observers = [
      ...(options.governance ? [new GovernanceObserver(options.governance)] : []),
      ...(options.observers ?? []),
    ]
    this.guestBackup = options.guestBackup
    this.cache = options.cache
    this.native = options.native
    this.runtime = options.runtime
    this.getUserSessionState = options.getUserSessionState
    this.activeGrant = options.activeGrant
    this.idleTimeoutMs = options.idleTimeoutMs
    this.syncIntervalMs = options.syncIntervalMs
    this.renewIntervalMs = options.renewIntervalMs
    this.onSandboxDestroyed = options.onSandboxDestroyed
    this.clock = options.clock ?? Date.now
    this.control = options.runtime.control

    this.router = new SandboxRouteCoordinator({
      entries: this.entries,
      sandboxes: this.sandboxes,
      cache: this.cache,
      sealBox: options.sealBox,
      runtime: this.runtime,
      control: this.control,
      clock: this.clock,
      detachLocalEntry: (sandboxId, entry) => this.detachLocalEntry(sandboxId, entry),
      withUserLock: (sandboxId, fn) => this.withUserLock(sandboxId, fn),
    })

    this.sandboxManager = new SandboxManager({
      sandboxes: this.sandboxes,
      templates: options.templates,
      governance: this.governance,
      idleTimeoutMs: this.idleTimeoutMs,
      clock: this.clock,
      getUserSessionState: this.getUserSessionState,
      getSharedStatus: (u, sandboxId) => this.getSharedStatus(u, sandboxId, 'summary'),
      invalidateRoute: (sandboxId) => this.invalidateRoute(sandboxId),
    })

    this.sleeper = new SandboxSleepCoordinator({
      entries: this.entries,
      pins: this.pins,
      isPinned: (sandboxId, includeWs) => this.isPinned(sandboxId, includeWs),
      hasLocalWs: (sandboxId) => this.hasLocalWs(sandboxId),
      sandboxes: this.sandboxes,
      governance: this.governance,
      cache: this.cache,
      native: this.native,
      runtime: this.runtime,
      control: this.control,
      router: this.router,
      clock: this.clock,
      activeGrant: this.activeGrant,
      onSandboxDestroyed: this.onSandboxDestroyed,
      emit: (sandboxId, type, detail, elapsedMs) => this.emit(sandboxId, type, detail, elapsedMs),
      hasObservers: () => this.observers.length > 0,
      notify: (hook, payload) => this.notify(hook, payload),
      assertOwnedSandbox: (u, id) => this.assertOwnedSandbox(u, id),
      effectiveTiming: (u, row) => this.effectiveTiming(u, row),
      withUserLock: (k, fn) => this.withUserLock(k, fn),
      withTransitionLock: (k, fn) => this.withTransitionLock(k, fn),
      ensureAttachedRunning: (u, id, owner, opts) => this.ensureAttachedRunning(u, id, owner, opts),
      markRunning: (entry, owner) => this.markRunning(entry, owner),
      detachLocalEntry: (key, entry) => this.detachLocalEntry(key, entry),
      matchesPause: (entry, current) => this.matchesPause(entry, current),
      sharedActivityAt: (row, redisActive) => this.loop.sharedActivityAt(row, redisActive),
    })

    this.loop = new PoolGovernanceLoop({
      entries: this.entries,
      busyUsers: this.busyUsers,
      pins: this.pins,
      pendingActivity: this.pendingActivity,
      sandboxes: this.sandboxes,
      governance: this.governance,
      guestBackup: this.guestBackup,
      cache: this.cache,
      native: this.native,
      runtime: this.runtime,
      syncIntervalMs: this.syncIntervalMs,
      renewIntervalMs: this.renewIntervalMs,
      clock: this.clock,
      emit: (sandboxId, type, detail, elapsedMs) => this.emit(sandboxId, type, detail, elapsedMs),
      effectiveTiming: (user, row) => this.effectiveTiming(user, row),
      withUserLock: (key, fn) => this.withUserLock(key, fn),
      withTransitionLock: (key, fn) => this.withTransitionLock(key, fn),
      invalidateRoute: (sandboxId) => this.invalidateRoute(sandboxId),
      detachLocalEntry: (sandboxId, entry) => this.detachLocalEntry(sandboxId, entry),
      recheckPause: async (id, entry) => (await this.validateLocalPause(id, entry, false)).current,
      restartDsh: (row, owner) => this.tryFastAttachRunning(row, undefined, owner),
      forget: (sandboxId, entry, reason) => this.forget(sandboxId, entry, reason),
      finishDestroy: (entry, owner) => this.finishDestroy(entry, owner),
      discardDetachedLocked: (user, sandboxId, target, owner) => this.discardDetachedLocked(user, sandboxId, target, owner),
      sleep: (user, reason, cmd, sandboxId) => this.sleep(user, reason, cmd, sandboxId),
      sync: (user, reason, sandboxId) => this.sync(user, reason, sandboxId),
      use: (user, action, keepWarm, sandboxId) => this.use(user, action, keepWarm, sandboxId),
      renewWsPins: () => this.renewWsPins(),
    })
  }

  private async notify<K extends keyof PoolLifecycleObserver>(
    hook: K,
    payload: Parameters<NonNullable<PoolLifecycleObserver[K]>>[0],
  ): Promise<void> {
    if (!this.observers.length) return
    await Promise.allSettled(
      this.observers.map((obs) => {
        const fn = obs[hook] as ((arg: typeof payload) => Promise<void> | void) | undefined
        return fn ? fn.call(obs, payload) : undefined
      }),
    )
  }

  startTicker(intervalMs = 5_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick().catch((err) => logError('POOL_SCAN_FAILED', undefined, err))
    }, intervalMs)
    this.timer.unref()
  }

  stopTicker(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private emit(key: string, type: LifecycleEvent['type'], detail?: string, elapsedMs?: Record<string, number>): void {
    let list = this.events.get(key)
    if (!list) {
      if (this.events.size >= AccountSandboxPool.MAX_EVENT_KEYS) {
        const oldest = this.events.keys().next().value
        if (oldest !== undefined) this.events.delete(oldest)
      }
      list = []
    }
    list.unshift({ at: this.clock(), type, ...(detail ? { detail } : {}), ...(elapsedMs ? { elapsedMs } : {}) })
    if (list.length > 50) list.length = 50
    this.events.set(key, list)
  }

  getEvents(sandboxId: string): LifecycleEvent[] {
    return this.events.get(sandboxId) ?? []
  }

  // ---- Management Plane Extension & Inspection Hooks ----

  addObserver(observer: PoolLifecycleObserver): () => void {
    this.observers.push(observer)
    return () => {
      const idx = this.observers.indexOf(observer)
      if (idx >= 0) this.observers.splice(idx, 1)
    }
  }

  async inspectSandbox(user: string, sandboxId = user) {
    const [status, governance] = await Promise.all([
      this.getSharedStatus(user, sandboxId),
      this.getUserGovernanceSummary(user),
    ])
    const local = this.entries.get(sandboxId)
    return {
      user,
      sandboxId,
      status,
      localAttached: Boolean(local),
      wsConnections: local?.wsConnections ?? 0,
      events: this.getEvents(sandboxId),
      governance,
    }
  }

  async forcePause(user: string, sandboxId = user) {
    const status = await this.getSharedStatus(user, sandboxId)
    if (!status.id || status.state !== 'running') return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'pause' }, sandboxId)
    const after = await this.getSharedStatus(user, sandboxId)
    return { ok: true, state: after.state, sandboxId }
  }

  async forceStop(user: string, sandboxId = user) {
    const status = await this.getSharedStatus(user, sandboxId)
    if (!status.id) return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'destroy' }, sandboxId)
    const after = await this.getSharedStatus(user, sandboxId)
    return { ok: true, state: after.state, sandboxId }
  }

  listActiveSnapshots() {
    return [...this.entries.entries()].map(([sandboxId, entry]) => ({
      sandboxId,
      user: entry.handle.user,
      provider: entry.handle.provider,
      profileCode: entry.profile?.code ?? entry.handle.profileCode ?? 'standard',
      state: entry.state,
      wsConnections: Math.max(entry.wsConnections, this.wsCounts.get(sandboxId) ?? 0),
      runningSince: entry.runningSince,
      lastSyncedAt: entry.lastSyncedAt,
      lastError: entry.lastError,
    }))
  }

  // ---- Profile & SandboxRecord CRUD Delegation ----

  private resolveProfile(user: string, profileCode?: string, mode?: 'inspect') {
    return this.sandboxManager.resolveProfile(user, profileCode, mode)
  }
  listProfiles() { return this.sandboxManager.listProfiles() }
  getUserGovernanceSummary(user: string) {
    return this.sandboxManager.getUserGovernanceSummary(user)
  }
  private async effectiveTiming(user: string, row?: SandboxRecord) {
    try {
      return await this.sandboxManager.effectiveTiming(user, row)
    } catch (error) {
      if (row?.state !== 'running' && !(row?.state === 'paused' && error instanceof InvalidBusinessTemplate)) throw error
      this.emit(row.sandboxId, 'error', 'policy-unavailable')
      return { timeoutSeconds: lifecycleTiming(row).timeoutSeconds, idleMs: null, pauseRetentionMs: null, idlePolicy: 'none' as const }
    }
  }
  assertOwnedSandbox(user: string, sandboxId: string) { return this.sandboxManager.assertOwnedSandbox(user, sandboxId) }
  listSandboxes(user: string) { return this.sandboxManager.listSandboxes(user) }
  createSandbox(user: string, name: string, profileCode = 'standard') {
    return this.sandboxManager.createSandbox(user, name, profileCode)
  }
  async deleteSandbox(user: string, sandboxId: string) {
    await this.sandboxManager.deleteSandbox(user, sandboxId)
    this.events.delete(sandboxId)
    this.lastRedisActivity.delete(sandboxId)
    this.pendingActivity.delete(sandboxId)
  }

  // ---- Routing & Status Delegation ----

  invalidateRoute(sandboxId: string): Promise<void> { return this.router.invalidateRoute(sandboxId) }
  getActive(user: string, grant?: WebGrant, sandboxId = user) { return this.router.getActive(user, grant, sandboxId) }
  resolveActive(user: string, grant?: WebGrant, sandboxId = user) {
    return this.router.resolveActive(user, grant, sandboxId)
      .catch(error => this.recoverHandshake(error, user, sandboxId, grant))
  }
  rebindRunning(user: string, grant?: WebGrant, sandboxId = user) {
    return this.router.rebindRunning(user, grant, sandboxId)
      .catch(error => this.recoverHandshake(error, user, sandboxId, grant))
  }

  private async recoverHandshake(error: unknown, user: string, sandboxId: string, grant?: WebGrant) {
    if (error instanceof DshUnavailable) {
      const active = await this.recoverLost(user, sandboxId, grant, error.instanceId)
      if (active) return active
    }
    throw error
  }
  rebindExisting(user: string, grant?: WebGrant, sandboxId = user) { return this.router.rebindRunning(user, grant, sandboxId) }
  rejectWebCookie(grant: WebGrant | undefined, cookie: string, sandboxId?: string) {
    this.router.rejectWebCookie(grant, cookie, sandboxId)
  }

  // Only a failed proxy request or an explicit wake probes Cube. Coalesce a page's concurrent failures.
  async checkMissing(user: string, sandboxId: string, cubeId: string): Promise<boolean> {
    if (!this.runtime.probeState) return false
    const key = JSON.stringify([user, sandboxId, cubeId])
    let pending = this.checking.get(key)
    if (!pending) {
      pending = this.confirmLoss(user, sandboxId, cubeId).finally(() => this.checking.delete(key))
      this.checking.set(key, pending)
    }
    return pending
  }

  private async confirmLoss(user: string, sandboxId: string, cubeId: string) {
    const before = await this.sandboxes.get(sandboxId)
    if (before?.ownerSub !== user || before.state !== 'running' || before.cubeSandboxId !== cubeId) return false
    if (await this.runtime.probeState!(cubeId) !== 'missing') return false
    return this.withUserLock(sandboxId, async () => {
      const cleared = await this.sandboxes.lost(new Set([cubeId]), before)
      if (!cleared.length) return false
      const local = this.entries.get(sandboxId)
      if (local?.handle.id === cubeId) {
        this.detachLocalEntry(sandboxId, local)
        this.onSandboxDestroyed?.(local.handle)
      }
      await this.invalidateRoute(sandboxId)
      this.emit(sandboxId, 'error', 'sandbox-lost')
      return true
    })
  }

  async canRecover(user: string, sandboxId: string) {
    const row = await this.sandboxes.get(sandboxId)
    return row?.ownerSub === user && row.state === 'terminated' && hasRecoveryPoint(row) &&
      this.sandboxes.wasLost(user, sandboxId)
  }

  async recoverLost(user: string, sandboxId: string, grant?: WebGrant, failedId?: string) {
    if (grant && grant.user !== user) return null
    if (failedId) await this.checkMissing(user, sandboxId, failedId)
    return this.withUserLock(sandboxId, async () => {
      const row = await this.sandboxes.get(sandboxId)
      if (row?.ownerSub !== user) return null
      if (row.state === 'running' && row.cubeSandboxId !== failedId) {
        return this.router.resolveActive(user, grant, sandboxId, { row, publish: false })
      }
      if (row.state !== 'terminated' || !hasRecoveryPoint(row)) return null
      return this.withTransitionLock(sandboxId, async owner => {
        if (!await this.canRecover(user, sandboxId)) return null
        const stale = this.entries.get(sandboxId)
        if (stale) this.detachLocalEntry(sandboxId, stale)
        const profile = await this.resolveProfile(user, row.profileCode)
        return this.bootFreshOrRecovered(user, sandboxId, profile, grant, owner)
      })
    })
  }

  private setLastRedisActivity(sandboxId: string, now: number): void {
    if (!this.lastRedisActivity.has(sandboxId) && this.lastRedisActivity.size >= AccountSandboxPool.MAX_ACTIVITY_KEYS) {
      const oldest = this.lastRedisActivity.keys().next().value
      if (oldest !== undefined) this.lastRedisActivity.delete(oldest)
    }
    this.lastRedisActivity.set(sandboxId, now)
  }

  recordActivity(sandboxId: string): void {
    const now = this.clock()
    const prev = this.pendingActivity.get(sandboxId) ?? 0
    if (now > prev) this.pendingActivity.set(sandboxId, now)
    if (this.cache && now - (this.lastRedisActivity.get(sandboxId) ?? 0) >= 5_000) {
      this.setLastRedisActivity(sandboxId, now)
      void this.cache.touchActivity(sandboxId, now, 600, 'throw').catch(() => {
        void this.sandboxes.touch(new Map([[sandboxId, now]])).catch(() => {})
      })
    }
  }

  private async touchSharedActivity(sandboxId: string): Promise<void> {
    const now = this.clock()
    const prev = this.pendingActivity.get(sandboxId) ?? 0
    if (now > prev) this.pendingActivity.set(sandboxId, now)
    this.setLastRedisActivity(sandboxId, now)
    const entry = this.entries.get(sandboxId)
    if (entry && entry.run.row.lastActiveAt < now) entry.run.row.lastActiveAt = now
    await Promise.all([
      this.cache?.touchActivity(sandboxId, now, 600).catch(() => {}),
      this.sandboxes.touch(new Map([[sandboxId, now]])).catch(() => {}),
    ])
  }

  private hasLocalWs(sandboxId: string): boolean {
    return (this.wsCounts.get(sandboxId) ?? 0) > 0 || (this.entries.get(sandboxId)?.wsConnections ?? 0) > 0
  }

  adjustWsCount(sandboxId: string, delta: number): void {
    const next = Math.max(0, (this.wsCounts.get(sandboxId) ?? 0) + delta)
    if (next > 0) this.wsCounts.set(sandboxId, next)
    else this.wsCounts.delete(sandboxId)
    const entry = this.entries.get(sandboxId)
    if (entry) entry.wsConnections = next
  }

  async beginWs(user: string, sandboxId = user) {
    this.adjustWsCount(sandboxId, 1)
    const pinId = `ws:${this.podId}:${randomUUID()}`
    const env = this.native?.environments
    let check: RouteCheck | undefined
    if (env) {
      try {
        await env.pin(sandboxId, 60_000, pinId)
        const row = await this.sandboxes.get(sandboxId)
        if (row?.state !== 'running' || row.ownerSub !== user) throw new TaskBusy()
        // A socket protects against eviction but does not exclude explicit sleep.
        check = { row, publish: false }
        this.wsPins.set(pinId, sandboxId)
      } catch (err) {
        this.adjustWsCount(sandboxId, -1)
        await env.unpin(pinId).catch(() => {})
        throw err
      }
    }
    let released = false
    const release = async () => {
      if (released) return
      released = true
      this.adjustWsCount(sandboxId, -1)
      if (this.wsPins.delete(pinId)) await env?.unpin(pinId).catch(() => {})
    }
    return { release, resolveActive: (grant?: WebGrant) => this.router.resolveActive(user, grant, sandboxId, check) }
  }

  private async renewWsPins(): Promise<void> {
    if (!this.native || !this.wsPins.size) return
    const env = this.native.environments
    const pins = [...this.wsPins]
    try {
      await env.pinBatch(pins, 60_000)
    } catch (err) {
      logWarn('WS_PIN_RENEW_FAILED', undefined, err)
    } finally {
      // A socket may have closed while the upsert was in flight.
      const closed = pins.filter(([id]) => !this.wsPins.has(id))
      await Promise.allSettled(closed.map(([id]) => env.unpin(id)))
    }
  }

  private async pinWork(sandboxId: string, beatMs: number, ttlMs: number, isAborted?: () => boolean) {
    this.pins.set(sandboxId, (this.pins.get(sandboxId) ?? 0) + 1)
    const env = this.native?.environments
    const releaseLocal = () => {
      const count = (this.pins.get(sandboxId) ?? 1) - 1
      if (count > 0) this.pins.set(sandboxId, count)
      else this.pins.delete(sandboxId)
    }
    let id: string | undefined
    try {
      id = await env?.pin(sandboxId, ttlMs)
    } catch (err) {
      releaseLocal()
      throw err
    }
    let renewing: Promise<void> | undefined
    let closing: Promise<void> | undefined
    const heartbeat = env && id ? setInterval(() => {
      if (isAborted?.()) return void release()
      if (renewing || closing) return
      // Upsert the original ID in case a peer purged it during a DB outage.
      renewing = env.pin(sandboxId, ttlMs, id)
        .then(() => {}, err => { logWarn('WORK_PIN_RENEW_FAILED', { sandboxId }, err) })
        .finally(() => { renewing = undefined })
    }, beatMs).unref() : undefined
    const release = () => {
      if (closing) return closing
      if (heartbeat) clearInterval(heartbeat)
      releaseLocal()
      closing = (async () => {
        if (renewing) await renewing
        if (id) await env?.unpin(id).catch(err => logWarn('WORK_PIN_RELEASE_FAILED', { sandboxId }, err))
        this.activeWorkCleanups.delete(release)
      })()
      return closing
    }
    this.activeWorkCleanups.add(release)
    return release
  }

  // Pin before reading 'running'. Sleep performs the inverse check after writing 'pausing'.
  async beginWebWork(user: string, sandboxId: string, isAborted?: () => boolean) {
    if (isAborted?.()) return null
    const release = await this.pinWork(sandboxId, 10_000, 30_000, isAborted)
    try {
      const row = isAborted?.() ? null : await this.sandboxes.get(sandboxId)
      if (isAborted?.()) {
        await release()
        return null
      }
      if (!row || row.ownerSub !== user || row.state !== 'running') {
        await release()
        await this.invalidateRoute(sandboxId)
        return null
      }
      return {
        release,
        resolveActive: (grant?: WebGrant) => this.router.resolveActive(user, grant, sandboxId, { row, publish: true }),
      }
    } catch (err) {
      await release()
      throw err
    }
  }

  getStatus(sandboxId: string): SandboxStatusView {
    const entry = this.entries.get(sandboxId)
    if (!entry) {
      return {
        state: 'sleeping', id: null, provider: null, createdAt: null, renewedAt: null,
        lastSyncedAt: null, lastSyncReason: null, lastSnapshotId: null,
        idleDeadline: null, wsConnections: 0, syncError: null, lastError: null,
      }
    }
    const idleMs = entry.run.timing.idleMs
    const lastActive = this.loop.lastActiveAt(entry)
    return {
      state: entry.state,
      sessionsExcluded: sessionsExcluded(entry.run.row) || undefined,
      skippedLargeFiles: entry.run.skippedLargeFiles,
      id: entry.handle.id,
      provider: entry.handle.provider,
      createdAt: entry.handle.createdAt,
      renewedAt: entry.handle.renewedAt,
      lastSyncedAt: entry.lastSyncedAt ?? entry.run.row.lastSyncedAt,
      lastSyncReason: entry.lastSyncReason,
      lastSnapshotId: entry.run.row.lastSnapshotId,
      idleDeadline: !entry.paused && idleMs && lastActive > 0 ? lastActive + idleMs : null,
      wsConnections: entry.wsConnections,
      syncError: entry.syncError?.message ?? null,
      lastError: entry.lastError,
    }
  }

  async getSharedStatus(user: string, sandboxId = user, view: 'full' | 'summary' = 'full'): Promise<SandboxStatusView> {
    const cached = this.entries.get(sandboxId)
    if (cached?.paused && cached.state !== 'waking') {
      await this.validateLocalPause(sandboxId, cached, false)
    }
    const local = this.getStatus(sandboxId)
    if (view === 'summary') local.idleDeadline = null
    if (local.id) {
      if (local.state === 'running') {
        const row = await this.sandboxes.get(sandboxId)
        if (!cached || !matchesRunningDsh(cached, row) || row.ownerSub !== user) {
          const entry = this.entries.get(sandboxId)
          if (entry !== cached || entry?.state !== 'running') return this.getStatus(sandboxId)
          this.detachLocalEntry(sandboxId, entry)
        } else {
          if (view === 'full' && this.governance && cached) {
            const { idleMs } = await this.effectiveTiming(user, row)
            const lastActive = Math.max(row.lastActiveAt, this.loop.lastActiveAt(cached))
            local.idleDeadline = idleMs && lastActive > 0 ? lastActive + idleMs : null
          }
          if (cached) {
            observeSnapshot(cached, row.lastSnapshotId, row.lastSyncedAt)
            local.syncError = cached.syncError?.message ?? null
          }
          local.lastSyncedAt = row.lastSyncedAt ?? local.lastSyncedAt
          local.lastSnapshotId = row.lastSnapshotId ?? local.lastSnapshotId
          local.skippedLargeFiles = row.oversizedSkippedCount
          local.sessionsExcluded = sessionsExcluded(row) || undefined
          return local
        }
      } else {
        return local
      }
    }
    const row = await this.sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user) return this.getStatus(sandboxId)
    const status = {
      ...this.getStatus(sandboxId),
      sessionsExcluded: sessionsExcluded(row) || undefined,
      skippedLargeFiles: row.oversizedSkippedCount,
      lastSyncedAt: row.lastSyncedAt,
      lastSnapshotId: row.lastSnapshotId,
    }
    if (row.state === 'restoring' && row.restoreDeadline && row.restoreDeadline > this.clock()) {
      return { ...status, state: 'waking' }
    }
    if (row.cubeSandboxId && (row.state === 'running' || row.state === 'pausing' || row.state === 'paused')) {
      const idleMs = view === 'full' && row.state === 'running' ? (await this.effectiveTiming(user, row)).idleMs : null
      const redisActive = idleMs ? await this.cache?.getActivity(sandboxId) : null
      const lastActive = this.loop.sharedActivityAt(row, redisActive)
      return {
        ...status,
        id: row.cubeSandboxId,
        provider: this.runtime.provider,
        state: row.state === 'pausing' ? 'syncing' : row.state,
        idleDeadline: idleMs && lastActive > 0 ? lastActive + idleMs : null,
      }
    }
    return status
  }

  // ---- Locking & Sandbox Control ----

  private async withUserLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.then(() => next)
    this.locks.set(key, tail)
    await prev
    this.busyUsers.add(key)
    try {
      return await fn()
    } finally {
      this.busyUsers.delete(key)
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  private async withTransitionLock<T>(key: string, fn: (owner: Ownership) => Promise<T>): Promise<T> {
    const owner = await this.transitionLocks.acquire(key)
    const period = Math.max(2_000, Math.min(10_000, Math.floor(this.transitionLocks.ttlMs / 3)))
    const heartbeat = setInterval(() => { void owner.check().catch(() => {}) }, period)
    heartbeat.unref()
    try {
      return await fn(owner)
    } finally {
      clearInterval(heartbeat)
      await owner.release().catch(() => {})
    }
  }

  private detachLocalEntry(key: string, entry: ActiveEntry): void {
    if (this.entries.get(key) === entry) this.entries.delete(key)
    this.lastRedisActivity.delete(key)
    this.runtime.detach?.(entry.handle)
  }

  private async isPinned(sandboxId: string, includeWs = false): Promise<boolean> {
    if (this.pins.has(sandboxId)) return true
    if (includeWs && this.hasLocalWs(sandboxId)) return true
    if (!this.native) return false
    try {
      return await this.native.environments.hasActivePin(sandboxId, includeWs)
    } catch (err) {
      logWarn('SANDBOX_PIN_CHECK_FAILED', { sandboxId }, err)
      return true
    }
  }

  private matchesPause(entry: Pick<ActiveEntry, 'run' | 'handle'>, current: SandboxRecord | null): boolean {
    const cached = entry.run.row
    return current?.state === 'paused' && current.ownerSub === entry.handle.user &&
      current.cubeSandboxId === entry.handle.id && current.leaseEpoch === cached.leaseEpoch &&
      current.pausedAt === cached.pausedAt
  }

  private async validateLocalPause(sandboxId: string, entry: ActiveEntry, locked = true) {
    if (!locked && this.busyUsers.has(sandboxId)) return { valid: true }
    const pause = entry.paused
    const current = await this.sandboxes.get(sandboxId)
    if (this.entries.get(sandboxId) !== entry || entry.paused !== pause || entry.state === 'waking') return { valid: false }
    if (!locked && this.busyUsers.has(sandboxId)) return { valid: true }
    if (entry.lastError === 'pause-unconfirmed' && current?.cubeSandboxId === entry.handle.id &&
        current.ownerSub === entry.handle.user && current.leaseEpoch === entry.run.row.leaseEpoch) {
      if (current.state === 'pausing' && !locked) return { valid: true }
      if (current.state === 'paused') {
        entry.run.row = current
        entry.state = 'paused'
        entry.lastError = null
        return { valid: true }
      }
    }
    if (this.matchesPause(entry, current)) return { valid: true }
    this.detachLocalEntry(sandboxId, entry)
    return { valid: false, current }
  }

  async controlSandbox(user: string, action: 'pause' | 'destroy', expectedId: string, sandboxId = user) {
    await this.sleep(user, 'sleep', { id: expectedId, action }, sandboxId)
  }

  async use<T>(
    user: string,
    action: (active: { handle: SandboxHandle; dshCookie: string }) => Promise<T>,
    keepWarm = false,
    sandboxId = user,
  ): Promise<T> {
    const beatMs = Math.min(30_000, Math.max(1_000, Math.floor(this.idleTimeoutMs / 3)))
    const release = await this.pinWork(sandboxId, beatMs, Math.max(beatMs * 3, 45_000))
    try {
      const active = await this.wake(user, undefined, sandboxId)
      await this.touchSharedActivity(sandboxId)
      const heartbeat = setInterval(() => {
        void this.touchSharedActivity(sandboxId)
      }, beatMs)
      heartbeat.unref()
      try {
        return await action(active)
      } finally {
        clearInterval(heartbeat)
        const entry = this.entries.get(sandboxId)
        if (keepWarm && entry?.handle === active.handle && !this.getUserSessionState(user).activeCount) {
          entry.protectUntil = Math.max(entry.protectUntil, this.clock() + this.idleTimeoutMs)
        }
        this.recordActivity(sandboxId)
      }
    } finally {
      await release()
    }
  }

  private newRun(row: SandboxRecord, profile?: SandboxProfile): SandboxRun {
    return new SandboxRun(this.sandboxes, row, this.guestBackup, profile, this.runtime.provider !== 'local')
  }

  private async ensureAttachedRunning(
    user: string,
    sandboxId: string,
    owner: Ownership,
    opts: { expectedId?: string; bumpEpoch: boolean },
  ): Promise<ActiveEntry | null> {
    let existing = this.entries.get(sandboxId)
    if (existing?.paused && !(await this.validateLocalPause(sandboxId, existing)).valid) existing = undefined
    if (existing) {
      if (existing.state === 'running') {
        const current = await this.sandboxes.get(sandboxId)
        if (!matchesRunningDsh(existing, current) || current.ownerSub !== user) {
          this.detachLocalEntry(sandboxId, existing)
        } else {
          existing.run.row = await this.sandboxes.claim(sandboxId, owner.holder, {
            bumpEpoch: opts.bumpEpoch, ownerSub: user,
          })
          return existing
        }
      } else {
        return existing
      }
    }

    if (!this.runtime.attachRunning) return null
    const row = await this.sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user || row.state !== 'running' || !row.cubeSandboxId) return null
    if (opts.expectedId && row.cubeSandboxId !== opts.expectedId) return null
    const handle = await this.runtime.attachRunning(row)
    if (!handle) throw new TaskBusy()
    try {
      const profile = await this.resolveProfile(user, row.profileCode, 'inspect')
      applyProfile(handle, profile)
      const claimed = await this.sandboxes.claim(sandboxId, owner.holder, {
        bumpEpoch: opts.bumpEpoch, ownerSub: user, profile,
      })
      const run = this.newRun(claimed, profile)
      const launch = await this.control.startDshAndWait(handle)
      const savedCookie = this.router.openCookie(row.dshCookieEnc, sandboxId, handle.id)
      const cachedCookie = this.router.getCachedStatelessCookie(sandboxId, handle.id, row.launchPath, row.dshPid)
      const entry: ActiveEntry = {
        sandboxId, run, profile, liveHandoff: true,
        dshPid: launch.dshPid ?? row.dshPid,
        launchPath: launch.launchPath ?? row.launchPath ?? undefined,
        protectUntil: 0, runningSince: Math.min(row.lastActiveAt, this.clock()),
        handle, dshCookie: cachedCookie ?? savedCookie ?? '',
        webCookies: new WeakMap(), state: 'running',
        lastSyncedAt: row.lastSyncedAt, lastSyncReason: null,
        lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
        retryAfter: 0, lastError: null,
      }
      this.entries.set(sandboxId, entry)
      return entry
    } catch (error) {
      this.runtime.detach?.(handle)
      throw error
    }
  }

  private async markRunning(entry: ActiveEntry, owner: Ownership) {
    const sandboxId = entry.sandboxId
    const envdTokenEnc = entry.handle.envdToken
      ? this.router.seal(entry.handle.envdToken, 'envd:' + entry.handle.id)
      : undefined
    const trafficTokenEnc = entry.handle.serviceToken
      ? this.router.seal(entry.handle.serviceToken, 'traffic:' + sandboxId + ':' + entry.handle.id)
      : null
    const dshCookieEnc = !entry.oauthOnly && entry.dshCookie
      ? this.router.seal(entry.dshCookie, 'dsh:' + sandboxId + ':' + entry.handle.id)
      : null
    await entry.run.running(entry.handle, this.runtime, {
      clock: this.clock,
      restartingDsh: entry.state === 'syncing',
      dshPid: entry.dshPid ?? null,
      launchPath: entry.launchPath ?? null,
      ...(envdTokenEnc ? { envdTokenEnc } : {}),
      ...(trafficTokenEnc !== null ? { trafficTokenEnc } : {}),
      ...(dshCookieEnc !== null ? { dshCookieEnc } : {}),
    })
    await owner.check()
    entry.liveHandoff = Boolean(this.runtime.attachRunning && this.runtime.detach && entry.handle.envdToken && this.router.hasSealBox)
    entry.paused = undefined
    entry.state = 'running'
    entry.lastError = null
    entry.lastSyncAttemptAt = this.clock()
    await this.router.publishRouteCache(sandboxId, entry)
  }

  private async reserveForWake(run: SandboxRun) {
    try {
      await run.reserve()
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'sandbox-quota-exceeded') throw error
      if (!await this.evictOldestIdleSandbox(run.row.ownerSub, run.row.sandboxId)) throw error
      await run.reserve()
    }
  }

  private async evictOldestIdleSandbox(ownerSub: string, excludeSandboxId: string): Promise<boolean> {
    if (!this.runtime.pause || !this.runtime.connect) return false
    const candidates = await this.sandboxes.findEvictableRunning(ownerSub, excludeSandboxId)
    for (const candidate of candidates) {
      if (!candidate.cubeSandboxId || await this.isPinned(candidate.sandboxId, true)) continue
      const policy = this.governance
        ? (await this.effectiveTiming(ownerSub, candidate)).idlePolicy
        : candidate.idlePolicy
      if (policy !== 'pause') continue
      try {
        await this.sleep(ownerSub, 'idle', { id: candidate.cubeSandboxId, action: 'pause' }, candidate.sandboxId)
        return true
      } catch {}
    }
    return false
  }

  // ---- Wake / Open State Machine ----

  private async reuseRunning(user: string, entry: ActiveEntry, grant?: WebGrant) {
    if (entry.handle.user !== user) throw Error('Unexpected sandbox owner')
    if (!await this.router.validateLocalRunning(entry)) return null
    return this.router.bindDsh(entry, grant)
  }

  private async rollbackResume(entry: Pick<ActiveEntry, 'run' | 'handle' | 'sandboxId'>, owner: Ownership) {
    const { run, handle, sandboxId } = entry
    if (!this.matchesPause(entry, run.row)) return
    try {
      await owner.check()
      await run.bind(handle)
      if (!this.matchesPause(entry, await run.store.get(sandboxId))) return
      if (await this.runtime.pause?.(handle)) await run.release('resume-rolled-back')
      else this.emit(sandboxId, 'error', 'pause-unconfirmed')
    } catch {
      this.emit(sandboxId, 'error', 'pause-unconfirmed')
    }
  }

  private async tryResumeLocalPaused(
    user: string,
    sandboxId: string,
    existing: ActiveEntry,
    grant: WebGrant | undefined,
    owner: Ownership,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.connect || !existing.paused) return null
    // Apply the same eligibility check as a peer before reserving quota or touching the VM.
    await this.resolveProfile(user, existing.run.row.profileCode)
    const began = this.clock()
    this.emit(sandboxId, 'wake')
    existing.state = 'waking'
    let connectedVm = false
    try {
      existing.run.row = await this.sandboxes.claim(sandboxId, owner.holder, {
        bumpEpoch: false, ownerSub: user,
      })
      await this.reserveForWake(existing.run)
      const elapsed = await this.runtime.connect(existing.handle)
      if (elapsed) {
        connectedVm = true
        const connected = this.clock()
        let active = await this.router.bindDsh(existing, grant)
        try {
          await hasNativeWork(active)
        } catch (error) {
          if (!(error instanceof DshSessionExpired)) throw error
          if (grant) existing.webCookies.delete(grant)
          else existing.dshCookie = ''
          active = await this.router.bindDsh(existing, grant)
          await hasNativeWork(active)
        }
        elapsed.dshProbe = this.clock() - connected
        await this.markRunning(existing, owner)
        existing.runningSince = this.clock()
        elapsed.total = this.clock() - began
        this.emit(sandboxId, 'sandbox-resumed', sandboxId, elapsed)
        await this.notify('onResumed', {
          user, sandboxId, handle: existing.handle, profile: existing.profile,
          bootMs: elapsed.total, countBoot: true, at: existing.runningSince,
        })
        return active
      }
    } catch (error) {
      if (connectedVm || (error instanceof Error && (error as { resumeUnconfirmed?: boolean }).resumeUnconfirmed)) {
        await this.rollbackResume(existing, owner)
      } else {
        await existing.run.release('connect-failed', 'unbound')
      }
      existing.state = 'paused'
      existing.lastError = 'resume-unconfirmed'
      this.emit(sandboxId, 'error', existing.lastError)
      await this.notify('onError', { user, sandboxId, state: 'paused', error: existing.lastError, at: this.clock() })
      throw error
    }
    await this.forget(sandboxId, existing, 'lost')
    this.emit(sandboxId, 'error', 'sandbox-lost')
    return null
  }

  private async tryFastAttachRunning(
    preRow: SandboxRecord,
    grant: WebGrant | undefined,
    owner: Ownership,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.attachRunning || !preRow.cubeSandboxId) return null
    const { ownerSub: user, sandboxId } = preRow
    const restarting = preRow.pendingAction === 'restart'
    const profile = await this.resolveProfile(user, preRow.profileCode, 'inspect')
    const attached = await this.runtime.attachRunning(preRow)
    if (!attached) return null
    try {
      applyProfile(attached, profile)
      const launch = restarting ? preRow : await this.control.startDshAndWait(attached)
      const claimed = await this.sandboxes.claim(sandboxId, owner.holder, { bumpEpoch: false, ownerSub: user, profile })
      const attachedRun = this.newRun(claimed, profile)
      const entry: ActiveEntry = {
        sandboxId, run: attachedRun, profile, liveHandoff: true, oauthOnly: Boolean(grant),
        dshPid: launch.dshPid ?? preRow.dshPid,
        launchPath: launch.launchPath ?? preRow.launchPath ?? undefined,
        protectUntil: 0, runningSince: this.clock(), handle: attached,
        dshCookie: this.router.openCookie(preRow.dshCookieEnc, sandboxId, attached.id) ?? '',
        webCookies: new WeakMap(), state: 'waking', lastSyncedAt: preRow.lastSyncedAt, lastSyncReason: null,
        lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
        retryAfter: 0, lastError: null,
      }
      if (restarting) {
        await owner.check()
        await this.control.stopDsh(attached)
        entry.state = 'syncing'
        const active = await this.sleeper.restartDsh(entry, owner, grant)
        this.entries.set(sandboxId, entry)
        return active
      }
      const active = await this.router.bindDsh(entry, grant)
      await hasNativeWork(active)
      entry.state = 'running'
      entry.runningSince = this.clock()
      this.entries.set(sandboxId, entry)
      await this.router.publishRouteCache(sandboxId, entry)
      this.emit(sandboxId, 'sandbox-resumed', sandboxId)
      await this.notify('onResumed', {
        user, sandboxId, handle: attached, profile, countBoot: false, at: entry.runningSince,
      })
      return active
    } catch (err) {
      this.runtime.detach?.(attached)
      if (restarting) throw err
      if (err instanceof Error && (/HTTP 40[13]|grant|OAuth|Invalid DSH SSO/i.test(err.message))) throw err
      return null
    }
  }

  async wake(user: string, grant?: WebGrant, sandboxId = user) {
    if (grant && grant.user !== user) throw new Error('OAuth account mismatch')
    const row = await this.assertOwnedSandbox(user, sandboxId)
    if (row?.state === 'running' && row.cubeSandboxId && this.entries.get(sandboxId)?.state === 'running') {
      await this.checkMissing(user, sandboxId, row.cubeSandboxId)
    }
    const active = this.pendingActivity.get(sandboxId)
    if (row?.state === 'running' && active && active > row.lastActiveAt) {
      await this.sandboxes.touch(new Map([[sandboxId, active]]))
    }
    return this.withUserLock(sandboxId, async () => {
      const local = this.entries.get(sandboxId)
      if (local?.state === 'running' && !local.pendingDestroy) {
        const active = await this.reuseRunning(user, local, grant)
        if (active) return active
      }

      return this.withTransitionLock(sandboxId, async (owner) => {
        let existing = this.entries.get(sandboxId)
        if (existing?.pendingDestroy) {
          await this.finishDestroy(existing, owner)
          existing = undefined
        }
        if (existing?.state === 'running') {
          const active = await this.reuseRunning(user, existing, grant)
          if (active) return active
          existing = undefined
        }
        if (existing?.paused && !(await this.validateLocalPause(sandboxId, existing)).valid) existing = undefined
        if (existing?.paused) {
          const resumed = await this.tryResumeLocalPaused(user, sandboxId, existing, grant, owner)
          if (resumed) return resumed
        } else if (existing) {
          throw new Error(`Sandbox is busy (${existing.state})`)
        }

        const preRow = await this.sandboxes.get(sandboxId)
        if (preRow?.pendingAction === 'destroy' || (preRow?.state === 'restoring' && preRow.cubeSandboxId)) throw new TaskBusy()
        if (preRow?.state === 'running' || preRow?.pendingAction === 'restart') {
          const fastAttached = await this.tryFastAttachRunning(preRow, grant, owner)
          if (fastAttached) return fastAttached
          if (preRow.pendingAction) throw new TaskBusy()
        }
        const profile = await this.resolveProfile(user, preRow?.profileCode)
        return this.bootFreshOrRecovered(user, sandboxId, profile, grant, owner)
      })
    })
  }

  private async bootFreshOrRecovered(
    user: string,
    sandboxId: string,
    profile: SandboxProfile | undefined,
    grant: WebGrant | undefined,
    owner: Ownership,
  ): Promise<{ handle: SandboxHandle; dshCookie: string }> {
    this.emit(sandboxId, 'wake')
    const began = this.clock()
    let run: SandboxRun | undefined
    let resumed = false
    const releaseOnFailure = async (error: unknown): Promise<never> => {
      if (!resumed && run && run.row.state !== 'running') await run.abortCreation(this.runtime)
      throw error
    }
    const row = await this.sandboxes.claim(sandboxId, owner.holder, { ownerSub: user, profile }).catch(releaseOnFailure)
    run = this.newRun(row, profile)
    await this.reserveForWake(run).catch(releaseOnFailure)

    const wasRunning = row.state === 'running'
    let recovered: SandboxHandle | null = null
    if (row.cubeSandboxId && (row.state === 'running' || row.state === 'paused' || row.state === 'pausing') && this.runtime.rejoin) {
      if (row.state !== 'running') await owner.check().catch(releaseOnFailure)
      recovered = await this.runtime.rejoin(
        row,
        row.state !== 'running'
          ? (handle) => {
              resumed = true
              return this.rollbackResume({ run: run!, sandboxId, handle }, owner)
            }
          : undefined,
      ).catch(releaseOnFailure)
    }

    if (!recovered) await run.beginCreation().catch(releaseOnFailure)
    const handle = recovered ?? await this.runtime.create(user, {
      onAllocated: id => run.trackAllocation(id),
      deferStart: true,
      ttlMs: run.ttlMs,
      ...(profile ? { template: profile.cubeTemplateId, profileCode: profile.code, profilePersist: profile.profilePersist } : {}),
      ...(sandboxId !== user ? { sandboxId } : {}),
    }).catch(releaseOnFailure)

    applyProfile(handle, profile)
    if (sandboxId !== user) handle.sandboxId = sandboxId
    const elapsed: Record<string, number> = { ...handle.startupMs }
    const connected = this.clock()
    if (!recovered) this.emit(sandboxId, 'sandbox-created', `${handle.provider}:${sandboxId}`)

    const entry: ActiveEntry = {
      sandboxId, run, profile, liveHandoff: wasRunning && Boolean(recovered), oauthOnly: Boolean(grant),
      ...(recovered ? { dshPid: row.dshPid, launchPath: row.launchPath ?? undefined } : {}),
      protectUntil: 0, runningSince: this.clock(), handle, dshCookie: '', webCookies: new WeakMap(),
      state: 'waking', lastSyncedAt: row.lastSyncedAt, lastSyncReason: null,
      lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
      retryAfter: 0, lastError: null,
    }
    this.entries.set(sandboxId, entry)

    if (recovered) {
      try {
        await owner.check()
        const active = await this.router.bindDsh(entry, grant)
        await hasNativeWork(active)
        await this.markRunning(entry, owner)
        entry.runningSince = this.clock()
        elapsed.dshProbe = this.clock() - connected
        elapsed.total = this.clock() - began
        this.emit(sandboxId, 'sandbox-resumed', sandboxId, elapsed)
        await this.notify('onResumed', {
          user, sandboxId, handle, profile, bootMs: elapsed.total, countBoot: true, at: entry.runningSince,
        })
        return active
      } catch (error) {
        if (!wasRunning) await this.rollbackResume(entry, owner)
        this.detachLocalEntry(sandboxId, entry)
        this.emit(sandboxId, 'error', 'resume-unconfirmed')
        await this.notify('onError', { user, sandboxId, error: 'resume-unconfirmed', at: this.clock() })
        throw error
      }
    }

    try {
      Object.assign(elapsed, await this.restoreState(entry))

      await owner.check()
      const starting = this.clock()
      const readyState = await this.control.startDshAndWait(handle)
      const ready = this.clock()
      if (!readyState.launchPath) throw new Error('DSH started without launchPath')
      entry.dshPid = readyState.dshPid
      entry.launchPath = readyState.launchPath

      const envdMs = handle.startupMs?.envd ?? 0
      if (envdMs) elapsed.envd = envdMs
      elapsed.dshWait = Math.max(0, ready - starting - envdMs)
      const { dshCookie } = await this.router.bindDsh(entry, grant, readyState.launchPath)
      const authenticated = this.clock()
      elapsed.auth = authenticated - ready
      await ensureWorkspaceBound(handle, dshCookie, run.row.name && run.row.name !== user ? run.row.name : '我的云空间')
      elapsed.workspace = this.clock() - authenticated

      await this.markRunning(entry, owner)
      entry.runningSince = this.clock()
      elapsed.total = this.clock() - began
      this.emit(sandboxId, 'dsh-ready', `pid=${readyState.dshPid ?? 'unknown'}`, elapsed)
      await this.notify('onStarted', {
        user, sandboxId, handle, profile, leaseEpoch: run.row.leaseEpoch,
        bootMs: elapsed.total, at: entry.runningSince,
      })
      return { handle, dshCookie }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      entry.state = 'error'
      entry.lastError = msg
      this.emit(sandboxId, 'error', msg.slice(0, 200))
      this.entries.delete(sandboxId)
      // Publication may have committed even if the response or the lease was lost.
      if (entry.liveHandoff || (handle.cubeSandboxId &&
          !await this.sandboxes.ownsRestore(run.row, owner.holder, handle.cubeSandboxId).catch(error => {
            logWarn('STARTUP_OWNERSHIP_UNCONFIRMED', { sandboxId }, error)
            return false
          }))) {
        this.runtime.detach?.(handle)
        throw err
      }
      await this.runtime.destroy(handle)
        .then(async () => { await run.end('startup-failed') })
        .catch(() => {
          this.runtime.detach?.(handle)
          this.emit(sandboxId, 'error', 'startup-cleanup-pending')
        })
      this.onSandboxDestroyed?.(handle)
      await this.notify('onError', { user, sandboxId, state: 'stopped', error: msg, at: this.clock() })
      throw err
    }
  }

  private async restoreState(entry: ActiveEntry) {
    const started = this.clock()
    const restored = await entry.run.restore(entry.handle)
    if (!restored) return {}
    this.emit(entry.sandboxId, 'state-restored', 'restic')
    return { restore: this.clock() - started }
  }

  // ---- Sync, Pause & Destroy Delegation ----

  sync(user: string, reason: SyncReason = 'manual', sandboxId = user, grant?: WebGrant): Promise<SyncSummary | null> {
    return this.sleeper.sync(user, reason, sandboxId, grant)
  }

  sleep(
    user: string,
    reason: SyncReason = 'sleep',
    target?: SleepCommand,
    sandboxId = user,
  ): Promise<SyncSummary | null> {
    return this.sleeper.sleep(user, reason, target, sandboxId)
  }

  private finishDestroy(entry: ActiveEntry, owner: Ownership) {
    return this.sleeper.finishDestroy(entry, owner)
  }

  private forget(sandboxId: string, entry: ActiveEntry, reason = 'destroyed') {
    this.lastRedisActivity.delete(sandboxId)
    return this.sleeper.forget(sandboxId, entry, reason)
  }

  private discardDetachedLocked(
    user: string,
    sandboxId: string,
    target: { id: string } | { pause: SandboxRecord },
    owner: Ownership,
  ) {
    return this.sleeper.discardDetachedLocked(user, sandboxId, target, owner)
  }

  // ---- Background Governance Loop Delegation ----

  tick(): Promise<void> {
    return this.loop.tick()
  }

  async shutdownAll(): Promise<void> {
    this.stopTicker()
    await this.loop.shutdown()
    await Promise.allSettled([...this.activeWorkCleanups].map(release => release()))
    const wsPins = [...this.wsPins.keys()]
    this.wsPins.clear()
    this.wsCounts.clear()
    if (this.native && wsPins.length) {
      await Promise.allSettled(wsPins.map((pinId) => this.native!.environments.unpin(pinId)))
    }
    const items = [...this.entries.entries()]
    await Promise.allSettled(items.map(([sandboxId, entry]) => this.sleep(entry.handle.user, 'shutdown', undefined, sandboxId)))
  }
}
