import { matchesInstance } from './instance-compat.js'
import { hash } from 'node:crypto'
import type { Restic } from '../storage/restic.js'
import type { GatewayCache } from '../storage/redis.js'
import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import type { Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import { InvalidBusinessTemplate, type SandboxProfile } from '../agent/templates.js'
import { boundProfileCode, type SandboxRecord, type Sandboxes } from '../agent/sandboxes.js'
import { isEmptyWorkspace, loadUserState, userArchiveRoot } from '../storage/user-state.js'
import { buildCheckpoint } from './checkpoint.js'
import { lifecycleTiming, type SandboxPolicy } from './lifecycle-policy.js'
import { SandboxRun, type BackupControl } from './sandbox-run.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import { DshSessionExpired, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'
import { GovernanceObserver } from './governance-observer.js'
import { pauseExpired, PoolGovernanceLoop, REDIS_ACTIVITY_GRACE_MS } from './governance-loop.js'
import { SandboxRouteCoordinator } from './route-cache.js'
import { SandboxManager } from './sandbox-manager.js'
import type {
  AccountPoolOptions,
  ActiveEntry,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
  SleepCommand,
} from './pool-types.js'

export type {
  AccountPoolOptions,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
  SandboxSummaryView,
} from './pool-types.js'

export function userManifestKey(user: string, sandboxId?: string): string {
  return userArchiveRoot(user, sandboxId) + '/manifest.json'
}

function applyProfile(handle: SandboxHandle, profile?: SandboxProfile) {
  if (!profile) return
  handle.profileCode = profile.code
  handle.profilePersist = profile.profilePersist
  handle.allowSkillInstall = profile.allowSkillInstall
}

/**
 * Core sandbox lifecycle state machine (open / sync / pause / stop / destroy).
 * Delegates hot-route caching & DSH cookie handshakes to `SandboxRouteCoordinator`,
 * periodic sweeps & leader election to `PoolGovernanceLoop`,
 * and catalog/metrics side-effects to `PoolLifecycleObserver` listeners.
 */
export class AccountSandboxPool {
  private readonly sandboxes?: Sandboxes
  private readonly governance?: UserGovernanceStore
  private readonly observers: PoolLifecycleObserver[]
  private readonly guestBackup?: BackupControl
  private readonly cache?: GatewayCache
  private readonly runtime: SandboxRuntime
  private readonly storage: StorageBackend
  private readonly getUserSessionState: AccountPoolOptions['getUserSessionState']
  private readonly activeGrant?: AccountPoolOptions['activeGrant']
  private readonly idleTimeoutMs: number
  private readonly syncIntervalMs: number
  private readonly renewIntervalMs: number
  private readonly onSandboxDestroyed?: (handle: SandboxHandle) => void
  private readonly clock: () => number
  private readonly control: GuestControl
  private readonly restic?: Restic
  private readonly native?: NativePolicy

  private readonly entries = new Map<string, ActiveEntry>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly busyUsers = new Set<string>()
  private readonly events = new Map<string, LifecycleEvent[]>()
  private readonly pins = new Map<string, number>()
  private readonly pendingActivity = new Map<string, number>()
  private readonly lastRedisActivity = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null

  private readonly router: SandboxRouteCoordinator
  private readonly sandboxManager: SandboxManager
  private readonly loop: PoolGovernanceLoop

  constructor(options: AccountPoolOptions) {
    this.sandboxes = options.sandboxes
    this.governance = options.governance
    this.observers = [
      ...(options.governance ? [new GovernanceObserver(options.governance, !!options.sandboxes)] : []),
      ...(options.observers ?? []),
    ]
    this.guestBackup = options.guestBackup
    this.cache = options.cache
    this.restic = options.restic
    this.native = options.native
    this.runtime = options.runtime
    this.storage = options.storage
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
      guestBackup: this.guestBackup,
      native: this.native,
      runtime: this.runtime,
      idleTimeoutMs: this.idleTimeoutMs,
      clock: this.clock,
      getUserSessionState: this.getUserSessionState,
      getSharedStatus: (u, sandboxId) => this.getSharedStatus(u, sandboxId, 'summary'),
      invalidateRoute: (sandboxId) => this.invalidateRoute(sandboxId),
      withUserLock: (k, fn) => this.withUserLock(k, fn),
      withTransitionLock: (k, fn) => this.withTransitionLock(k, fn),
      ensureAttachedRunning: (u, sandboxId, owner, opts) => this.ensureAttachedRunning(u, sandboxId, owner, opts),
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
      idleTimeoutMs: this.idleTimeoutMs,
      syncIntervalMs: this.syncIntervalMs,
      renewIntervalMs: this.renewIntervalMs,
      clock: this.clock,
      getUserSessionState: this.getUserSessionState,
      emit: (sandboxId, type, detail, elapsedMs) => this.emit(sandboxId, type, detail, elapsedMs),
      effectiveTiming: (user, row) => this.effectiveTiming(user, row),
      withUserLock: (key, fn) => this.withUserLock(key, fn),
      withTransitionLock: (key, fn) => this.withTransitionLock(key, fn),
      invalidateRoute: (sandboxId) => this.invalidateRoute(sandboxId),
      detachLocalEntry: (sandboxId, entry) => this.detachLocalEntry(sandboxId, entry),
      recheckPause: async (id, entry) => (await this.validateLocalPause(id, entry, false)).current,
      forget: (sandboxId, entry, reason) => this.forget(sandboxId, entry, reason),
      finishDestroy: (entry, manifest, owner) => this.finishDestroy(entry, manifest, owner),
      discardDetachedLocked: (user, sandboxId, target, owner) => this.discardDetachedLocked(user, sandboxId, target, owner),
      sleep: (user, reason, cmd, sandboxId) => this.sleep(user, reason, cmd, sandboxId),
      sync: (user, reason, sandboxId) => this.sync(user, reason, sandboxId),
      use: (user, action, keepWarm, sandboxId) => this.use(user, action, keepWarm, sandboxId),
      notifyActivityFlushed: (act) => this.notify('onActivityFlushed', act),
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
      void this.tick().catch(() => console.error('POOL_SCAN_FAILED'))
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
    const list = this.events.get(key) ?? []
    list.unshift({ at: this.clock(), type, ...(detail ? { detail } : {}), ...(elapsedMs ? { elapsedMs } : {}) })
    if (list.length > 50) list.length = 50
    this.events.set(key, list)
  }

  getEvents(sandboxId: string): LifecycleEvent[] {
    return this.events.get(sandboxId) ?? []
  }

  // ---- Management Plane Extension & Inspection Hooks ----

  /** Register an external observer (billing, alerting, metrics, audit) without modifying core pool code. */
  addObserver(observer: PoolLifecycleObserver): () => void {
    this.observers.push(observer)
    return () => {
      const idx = this.observers.indexOf(observer)
      if (idx >= 0) this.observers.splice(idx, 1)
    }
  }

  /** Inspect live runtime state, WS connections, recent lifecycle events, and governance summary. */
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

  /** Safe operator force-pause: flushes latest state to S3 before suspending the sandbox. */
  async forcePause(user: string, sandboxId = user) {
    const status = await this.getSharedStatus(user, sandboxId)
    if (!status.id || status.state !== 'running') return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'pause' }, sandboxId)
    const after = await this.getSharedStatus(user, sandboxId)
    return { ok: true, state: after.state, sandboxId }
  }

  /** Safe operator force-stop: flushes final checkpoint then destroys VM (cloud S3 assets preserved). */
  async forceStop(user: string, sandboxId = user) {
    const status = await this.getSharedStatus(user, sandboxId)
    if (!status.id) return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'destroy' }, sandboxId)
    const after = await this.getSharedStatus(user, sandboxId)
    return { ok: true, state: after.state, sandboxId }
  }

  /** Snapshot of active sandbox handles held locally on this gateway replica (for monitoring / drain checks). */
  listActiveSnapshots() {
    return [...this.entries.entries()].map(([sandboxId, entry]) => ({
      sandboxId,
      user: entry.handle.user,
      provider: entry.handle.provider,
      profileCode: entry.profile?.code ?? entry.handle.profileCode ?? 'standard',
      state: entry.state,
      wsConnections: entry.wsConnections,
      runningSince: entry.runningSince,
      lastSyncedAt: entry.lastSyncedAt,
      lastError: entry.lastError,
    }))
  }

  // ---- Profile, SandboxRecord CRUD & Policy Delegation ----

  private resolveProfile(user: string, profileCode?: string, mode?: 'inspect') {
    return this.sandboxManager.resolveProfile(user, profileCode, mode)
  }
  listProfiles() { return this.sandboxManager.listProfiles() }
  getUserGovernanceSummary(user: string) { return this.sandboxManager.getUserGovernanceSummary(user) }
  private async effectiveTiming(user: string, row?: SandboxRecord) {
    try {
      return await this.sandboxManager.effectiveTiming(user, row)
    } catch (error) {
      if (row?.state !== 'running' && !(row?.state === 'paused' && error instanceof InvalidBusinessTemplate)) throw error
      // Keep the existing VM alive. No idle action until its policy is known.
      this.emit(row.sandboxId, 'error', 'policy-unavailable')
      return { timeoutSeconds: lifecycleTiming(row).timeoutSeconds, idleMs: null, pauseRetentionMs: null, idlePolicy: 'none' as const }
    }
  }
  assertOwnedSandbox(user: string, sandboxId: string) { return this.sandboxManager.assertOwnedSandbox(user, sandboxId) }
  listSandboxes(user: string) { return this.sandboxManager.listSandboxes(user) }
  get supportsSandboxCreation() { return Boolean(this.sandboxes) }
  createSandbox(user: string, name: string, profileCode = 'standard') {
    return this.sandboxManager.createSandbox(user, name, profileCode)
  }
  deleteSandbox(user: string, sandboxId: string) { return this.sandboxManager.deleteSandbox(user, sandboxId) }
  getSandboxPolicy(user: string, sandboxId = user) { return this.sandboxManager.getSandboxPolicy(user, sandboxId) }
  setSandboxPolicy(user: string, policy: SandboxPolicy, expectedVersion: number, sandboxId = user) {
    return this.sandboxManager.setSandboxPolicy(user, policy, expectedVersion, sandboxId)
  }

  // ---- Routing & Status Delegation ----

  invalidateRoute(sandboxId: string): Promise<void> { return this.router.invalidateRoute(sandboxId) }
  getActive(user: string, grant?: WebGrant, sandboxId = user) { return this.router.getActive(user, grant, sandboxId) }
  resolveActive(user: string, grant?: WebGrant, sandboxId = user) { return this.router.resolveActive(user, grant, sandboxId) }
  rebindRunning(user: string, grant?: WebGrant, sandboxId = user) { return this.router.rebindRunning(user, grant, sandboxId) }
  rebindExisting(user: string, grant?: WebGrant, sandboxId = user) { return this.router.rebindRunning(user, grant, sandboxId) }
  rejectWebCookie(grant: WebGrant | undefined, cookie: string, sandboxId?: string) {
    this.router.rejectWebCookie(grant, cookie, sandboxId)
  }

  async recoverExisting(user: string, expectedId: string, sandboxId = user): Promise<boolean> {
    const status = await this.getSharedStatus(user, sandboxId)
    return status.state === 'running' && status.id === expectedId
  }

  recordActivity(sandboxId: string): void {
    const now = this.clock()
    const prev = this.pendingActivity.get(sandboxId) ?? 0
    if (now > prev) this.pendingActivity.set(sandboxId, now)
    if (this.cache && now - (this.lastRedisActivity.get(sandboxId) ?? 0) >= 5_000) {
      this.lastRedisActivity.set(sandboxId, now)
      void this.cache.touchActivity(sandboxId, now, 600, 'throw').catch(() => {
        // Fall back to PG when Redis is cooling down or timed out so peers see fresh activity.
        void this.sandboxes?.touch(new Map([[sandboxId, now]])).catch(() => {})
      })
    }
  }

  private async touchSharedActivity(sandboxId: string): Promise<void> {
    const now = this.clock()
    const prev = this.pendingActivity.get(sandboxId) ?? 0
    if (now > prev) this.pendingActivity.set(sandboxId, now)
    this.lastRedisActivity.set(sandboxId, now)
    const entry = this.entries.get(sandboxId)
    if (entry?.run && entry.run.row.lastActiveAt < now) entry.run.row.lastActiveAt = now
    await Promise.all([
      this.cache?.touchActivity(sandboxId, now, 600).catch(() => {}),
      this.sandboxes?.touch(new Map([[sandboxId, now]])).catch(() => {}),
    ])
  }

  adjustWsCount(sandboxId: string, delta: number): void {
    const entry = this.entries.get(sandboxId)
    if (entry) entry.wsConnections = Math.max(0, entry.wsConnections + delta)
  }

  getStatus(sandboxId: string): SandboxStatusView {
    const entry = this.entries.get(sandboxId)
    if (!entry) {
      return {
        state: 'sleeping', id: null, provider: null, createdAt: null, renewedAt: null,
        lastSyncedAt: null, lastSyncReason: null, idleDeadline: null, wsConnections: 0,
        syncError: null, lastError: null,
      }
    }
    const idleMs = entry.run ? entry.run.timing.idleMs : this.idleTimeoutMs
    const lastActive = this.loop.lastActiveAt(entry)
    return {
      state: entry.state,
      skippedLargeFiles: entry.run?.skippedLargeFiles,
      id: entry.handle.id,
      provider: entry.handle.provider,
      createdAt: entry.handle.createdAt,
      renewedAt: entry.handle.renewedAt,
      lastSyncedAt: entry.lastSyncedAt,
      lastSyncReason: entry.lastSyncReason,
      idleDeadline: !entry.paused && idleMs && lastActive > 0 ? lastActive + idleMs : null,
      wsConnections: entry.wsConnections,
      syncError: entry.syncError,
      lastError: entry.lastError,
    }
  }

  async getSharedStatus(user: string, sandboxId = user, view: 'full' | 'summary' = 'full'): Promise<SandboxStatusView> {
    const cached = this.entries.get(sandboxId)
    if (cached?.paused && (cached.state === 'paused' || cached.pendingDestroy)) {
      await this.validateLocalPause(sandboxId, cached, false)
    }
    const local = this.getStatus(sandboxId)
    if (view === 'summary') local.idleDeadline = null
    if (local.id) {
      if (this.sandboxes && local.state === 'running') {
        const row = await this.sandboxes.get(sandboxId)
        if (!row || row.ownerSub !== user || row.state !== 'running' || row.cubeSandboxId !== local.id) {
          const entry = this.entries.get(sandboxId)
          if (entry !== cached || entry?.state !== 'running') return this.getStatus(sandboxId)
          this.detachLocalEntry(sandboxId, entry)
        } else {
          if (view === 'full' && this.governance && cached) {
            const { idleMs } = await this.effectiveTiming(user, row)
            const lastActive = Math.max(row.lastActiveAt, this.loop.lastActiveAt(cached))
            local.idleDeadline = idleMs && lastActive > 0 ? lastActive + idleMs : null
          }
          return local
        }
      } else {
        return local
      }
    }
    if (this.sandboxes) {
      const row = await this.sandboxes.get(sandboxId)
      if (row && row.ownerSub === user && row.cubeSandboxId && (row.state === 'running' || row.state === 'paused')) {
        const idleMs = view === 'full' && row.state === 'running' ? (await this.effectiveTiming(user, row)).idleMs : null
        const redisActive = idleMs ? await this.cache?.getActivity(sandboxId) : null
        const lastActive = this.loop.sharedActivityAt(row, redisActive)
        return {
          ...this.getStatus(sandboxId),
          id: row.cubeSandboxId,
          provider: this.runtime.provider,
          state: row.state,
          idleDeadline: idleMs && lastActive > 0 ? lastActive + idleMs : null,
        }
      }
      return this.getStatus(sandboxId)
    }
    const resolved = await this.runtime.resolveRunning?.(sandboxId, user)
    if (resolved) {
      return {
        ...local, state: 'running', id: resolved.handle.id, provider: this.runtime.provider,
        createdAt: resolved.handle.createdAt, renewedAt: resolved.handle.renewedAt,
      }
    }
    return local
  }

  async portalStatus(user: string, manifest: UserManifest | null, sandboxId = user): Promise<SandboxStatusView> {
    const shared = await this.getSharedStatus(user, sandboxId)
    if (shared.id && shared.state === 'running') {
      return {
        ...shared,
        lastSyncedAt: shared.lastSyncedAt ?? (manifest?.user === user ? manifest.updatedAt : null),
        lastSyncReason: shared.lastSyncReason ?? (manifest?.user === user ? manifest.reason : null),
      }
    }
    if (shared.state === 'paused' && manifest && manifest.user === user && shared.id && matchesInstance(manifest, sandboxId, shared.id)) {
      return { ...shared, lastSyncedAt: manifest.updatedAt, lastSyncReason: manifest.reason }
    }
    if (this.sandboxes && shared.state === 'paused') return this.getStatus(sandboxId)
    return shared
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

  private async withTransitionLock<T>(key: string, fn: (owner?: Ownership) => Promise<T>): Promise<T> {
    if (!this.native) return fn(undefined)
    const owner = await this.native.environments.acquire(key)
    const period = Math.max(2_000, Math.min(10_000, Math.floor(this.native.environments.ttlMs / 3)))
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
    this.runtime.detach?.(entry.handle)
  }

  private matchesPause(entry: Pick<ActiveEntry, 'run' | 'handle'>, current: SandboxRecord | null): boolean {
    const cached = entry.run?.row
    return !!cached && current?.state === 'paused' && current.ownerSub === entry.handle.user &&
      current.cubeSandboxId === entry.handle.id && current.leaseEpoch === cached.leaseEpoch &&
      current.pausedAt === cached.pausedAt
  }

  private async validateLocalPause(sandboxId: string, entry: ActiveEntry, locked = true) {
    if (!this.sandboxes || (!locked && this.busyUsers.has(sandboxId))) return { valid: true }
    const pause = entry.paused
    const current = await this.sandboxes.get(sandboxId)
    if (this.entries.get(sandboxId) !== entry || entry.paused !== pause || entry.state === 'waking') return { valid: false }
    if ((!locked && this.busyUsers.has(sandboxId)) || this.matchesPause(entry, current)) return { valid: true }
    this.detachLocalEntry(sandboxId, entry)
    return { valid: false, current }
  }

  async turnCompleted(sandboxId: string) {
    let local = this.entries.get(sandboxId)
    if (local?.paused && !(await this.validateLocalPause(sandboxId, local, false)).valid) local = this.entries.get(sandboxId)
    let ephemeral = local?.run?.row.ephemeral
    let cubeSandboxId = local?.handle.id
    let ownerSub = local?.handle.user ?? sandboxId
    if (!local && this.sandboxes) {
      const row = await this.sandboxes.get(sandboxId)
      if (!row || row.state !== 'running' || !row.cubeSandboxId) return
      ephemeral = row.ephemeral
      cubeSandboxId = row.cubeSandboxId
      ownerSub = row.ownerSub
    } else if (!local || !local.run || local.state !== 'running') {
      return
    }
    if (!ephemeral) {
      await this.sync(ownerSub, 'manual', sandboxId)
      return
    }
    if (local) local.turnEnded = true
    try {
      await this.sleep(ownerSub, 'idle', { id: cubeSandboxId!, action: 'turn' }, sandboxId)
    } catch (err) {
      if (!(err instanceof TaskBusy)) throw err
    }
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
    this.pins.set(sandboxId, (this.pins.get(sandboxId) ?? 0) + 1)
    try {
      this.recordActivity(sandboxId)
      const active = await this.wake(user, undefined, sandboxId)
      await this.touchSharedActivity(sandboxId)
      const beatMs = Math.min(30_000, Math.max(1_000, Math.floor(this.idleTimeoutMs / 3)))
      const heartbeat = setInterval(() => { void this.touchSharedActivity(sandboxId) }, beatMs)
      heartbeat.unref()
      try {
        return await action(active)
      } finally {
        clearInterval(heartbeat)
        const entry = this.entries.get(sandboxId)
        if (keepWarm && entry?.handle === active.handle && !this.getUserSessionState(user).activeCount) {
          entry.protectUntil = Math.max(entry.protectUntil, this.clock() + this.idleTimeoutMs)
        }
        await this.touchSharedActivity(sandboxId)
      }
    } finally {
      const count = (this.pins.get(sandboxId) ?? 1) - 1
      if (count) this.pins.set(sandboxId, count)
      else this.pins.delete(sandboxId)
    }
  }

  async readWorkspace(manifest: UserManifest, user: string) {
    if (manifest.user !== user) throw new Error('Unexpected archive owner')
    const ref = manifest.workspaceBlob
    if (isEmptyWorkspace(ref)) throw Error('Workspace archive unavailable')
    if (ref.key.startsWith('restic:')) {
      if (!this.restic) throw new Error('Restic is required to restore this account')
      return this.restic.restore(user, ref)
    }
    const archive = await this.storage.get(ref.key)
    if (!archive || hash('sha256', archive) !== ref.sha256) throw new Error('Workspace archive checksum mismatch')
    return archive
  }

  private async ensureAttachedRunning(
    user: string,
    sandboxId: string,
    owner: Ownership | undefined,
    opts: { expectedId?: string; bumpEpoch: boolean },
  ): Promise<ActiveEntry | null> {
    let existing = this.entries.get(sandboxId)
    if (existing?.paused && !(await this.validateLocalPause(sandboxId, existing)).valid) existing = undefined
    if (existing) {
      if (existing.state === 'running' && this.sandboxes && owner) {
        const current = await this.sandboxes.get(sandboxId)
        if (!current || current.ownerSub !== user || current.state !== 'running' || current.cubeSandboxId !== existing.handle.id) {
          this.detachLocalEntry(sandboxId, existing)
        } else {
          const claimed = await this.sandboxes.claim(sandboxId, owner.holder, undefined, {
            bumpEpoch: opts.bumpEpoch, ownerSub: user,
          })
          if (existing.run) existing.run.row = claimed
          else existing.run = new SandboxRun(this.sandboxes, claimed, this.guestBackup, existing.profile)
          return existing
        }
      } else {
        return existing
      }
    }

    if (!this.runtime.attachRunning) return null
    let row: SandboxRecord | null = null
    if (this.sandboxes) {
      row = await this.sandboxes.get(sandboxId)
      if (!row || row.ownerSub !== user || row.state !== 'running' || !row.cubeSandboxId) return null
      if (opts.expectedId && row.cubeSandboxId !== opts.expectedId) return null
    }
    const handle = await this.runtime.attachRunning(sandboxId, opts.expectedId ?? row?.cubeSandboxId ?? undefined, user)
    if (!handle && row) throw new TaskBusy()
    if (!handle) return null
    try {
      // An already-running VM must remain manageable even after its business template is disabled.
      const profile = await this.resolveProfile(user, boundProfileCode(row), 'inspect')
      applyProfile(handle, profile)
      let run: SandboxRun | undefined
      if (this.sandboxes && owner && row) {
        const claimed = await this.sandboxes.claim(sandboxId, owner.holder, undefined, {
          bumpEpoch: opts.bumpEpoch, ownerSub: user, profile,
        })
        run = new SandboxRun(this.sandboxes, claimed, this.guestBackup, profile)
      }
      const launch = await this.control.startDshAndWait(handle)
      const savedCookie = row ? this.router.openCookie(row.dshCookieEnc, sandboxId, handle.id) : undefined
      const cachedCookie = this.router.getCachedStatelessCookie(sandboxId, handle.id)
      const entry: ActiveEntry = {
        sandboxId, run, profile, liveHandoff: true, launchPath: launch.launchPath ?? undefined,
        protectUntil: 0, runningSince: row ? Math.min(row.lastActiveAt, this.clock()) : this.clock(),
        handle, dshCookie: savedCookie ?? cachedCookie ?? '',
        webCookies: new WeakMap(), state: 'running', lastSyncedAt: null, lastSyncReason: null,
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

  private async markRunning(entry: ActiveEntry, owner?: Ownership, pausedRevision?: number) {
    const sandboxId = entry.sandboxId
    const trafficTokenEnc = entry.handle.serviceToken
      ? this.router.seal(entry.handle.serviceToken, 'traffic:' + sandboxId + ':' + entry.handle.id)
      : null
    const dshCookieEnc = !entry.oauthOnly && entry.dshCookie
      ? this.router.seal(entry.dshCookie, 'dsh:' + sandboxId + ':' + entry.handle.id)
      : null
    const secrets = (trafficTokenEnc !== null || dshCookieEnc !== null) ? { trafficTokenEnc, dshCookieEnc } : undefined
    const ttlMs = this.governance && entry.run
      ? (await this.effectiveTiming(entry.handle.user, entry.run.row)).timeoutSeconds * 1000
      : undefined
    await entry.run?.running(entry.handle, this.runtime, {
      clock: this.clock, restartingDsh: entry.state === 'syncing', ttlMs, ...secrets,
    })
    if ((!entry.liveHandoff || pausedRevision !== undefined) && owner && this.runtime.saveRunning && this.runtime.detach) {
      await owner.check()
      entry.liveHandoff = await this.runtime.saveRunning(entry.handle, pausedRevision)
    }
    await owner?.check()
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
    if (!this.sandboxes || !this.runtime.pause || !this.runtime.connect) return false
    const candidates = await this.sandboxes.findEvictableRunning(ownerSub, excludeSandboxId)
    for (const candidate of candidates) {
      if (!candidate.cubeSandboxId || this.pins.has(candidate.sandboxId)) continue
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

  // ---- Wake / Open State Machine (decomposed into clean stage helpers) ----

  private async reuseRunning(user: string, entry: ActiveEntry, grant?: WebGrant) {
    if (entry.handle.user !== user) throw Error('Unexpected sandbox owner')
    if (!await this.router.validateLocalRunning(entry)) return null
    const active = await this.router.bindDsh(entry, grant)
    await this.router.publishRouteCache(entry.sandboxId, entry)
    return active
  }

  private async rollbackResume(entry: Pick<ActiveEntry, 'run' | 'handle' | 'sandboxId'>, owner?: Ownership) {
    const { run, handle, sandboxId } = entry
    if (!owner || !run || !this.matchesPause(entry, run.row)) return
    try {
      await owner.check()
      // A failed DSH probe may precede running(). Keep the quota until pause is confirmed.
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
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.connect || !existing.paused) return null
    const began = this.clock()
    this.emit(sandboxId, 'wake')
    existing.state = 'waking'
    let connectedVm = false
    try {
      if (this.sandboxes && owner && existing.run) {
        existing.run.row = await this.sandboxes.claim(sandboxId, owner.holder, undefined, {
          bumpEpoch: false, ownerSub: user,
        })
        await this.reserveForWake(existing.run)
      }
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
        await this.markRunning(existing, owner, existing.paused.manifest.revision)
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
        await existing.run?.release('connect-failed', 'unbound')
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
    user: string,
    sandboxId: string,
    preRow: SandboxRecord | null,
    profile: SandboxProfile | undefined,
    grant: WebGrant | undefined,
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.attachRunning || (this.sandboxes && preRow?.state !== 'running')) return null
    const attached = await this.runtime.attachRunning(sandboxId, preRow?.cubeSandboxId ?? undefined, user)
    if (!attached) return null
    try {
      applyProfile(attached, profile)
      const launch = await this.control.startDshAndWait(attached)
      let attachedRun: SandboxRun | undefined
      if (this.sandboxes && owner && preRow) {
        const claimed = await this.sandboxes.claim(sandboxId, owner.holder, undefined, { bumpEpoch: false, ownerSub: user, profile })
        attachedRun = new SandboxRun(this.sandboxes, claimed, this.guestBackup, profile)
      }
      const entry: ActiveEntry = {
        sandboxId, run: attachedRun, profile, liveHandoff: true, oauthOnly: Boolean(grant),
        launchPath: launch.launchPath ?? undefined, protectUntil: 0, runningSince: this.clock(), handle: attached,
        dshCookie: preRow ? (this.router.openCookie(preRow.dshCookieEnc, sandboxId, attached.id) ?? '') : '',
        webCookies: new WeakMap(), state: 'waking', lastSyncedAt: null, lastSyncReason: null,
        lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
        retryAfter: 0, lastError: null,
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
      if (err instanceof Error && (/HTTP 40[13]|grant|OAuth|Invalid DSH SSO/i.test(err.message))) throw err
      return null
    }
  }

  async wake(user: string, grant?: WebGrant, sandboxId = user) {
    if (grant && grant.user !== user) throw new Error('OAuth account mismatch')
    const row = await this.assertOwnedSandbox(user, sandboxId)
    const active = this.pendingActivity.get(sandboxId)
    // Reusing a live VM skips the running transition. Peers cannot wait for the next activity flush.
    if (this.sandboxes && row?.state === 'running' && active && active > row.lastActiveAt) {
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
          await this.finishDestroy(existing, existing.pendingDestroy.manifest, owner)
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

        const preRow = this.sandboxes ? await this.sandboxes.get(sandboxId) : null
        if (preRow?.state === 'running') {
          const runningProfile = await this.resolveProfile(user, boundProfileCode(preRow), 'inspect')
          const fastAttached = await this.tryFastAttachRunning(user, sandboxId, preRow, runningProfile, grant, owner)
          if (fastAttached) return fastAttached
        }
        const profile = await this.resolveProfile(user, boundProfileCode(preRow))
        if (!preRow) {
          const fastAttached = await this.tryFastAttachRunning(user, sandboxId, preRow, profile, grant, owner)
          if (fastAttached) return fastAttached
        }

        return this.bootFreshOrRecovered(user, sandboxId, profile, grant, owner)
      })
    })
  }

  private async bootFreshOrRecovered(
    user: string,
    sandboxId: string,
    profile: SandboxProfile | undefined,
    grant: WebGrant | undefined,
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string }> {
    this.emit(sandboxId, 'wake')
    const began = this.clock()
    let run: SandboxRun | undefined
    let resumed = false
    const releaseOnFailure = async (error: unknown): Promise<never> => {
      if (!resumed && run && run.row.state !== 'running') await run.release('startup-failed', 'unbound')
      throw error
    }
    if (this.sandboxes && owner) {
      const row = await this.sandboxes.claim(sandboxId, owner.holder, undefined, { ownerSub: user, profile }).catch(releaseOnFailure)
      run = new SandboxRun(this.sandboxes, row, this.guestBackup, profile)
      await this.reserveForWake(run).catch(releaseOnFailure)
    }
    const running = owner && this.runtime.recoverRunning
      ? await this.runtime.recoverRunning(sandboxId, undefined, user).catch(releaseOnFailure)
      : null
    const manifestKey = userManifestKey(user, sandboxId)
    const manifest = running ? null : await this.storage.getJson<UserManifest>(manifestKey).catch(releaseOnFailure)
    const manifestRead = this.clock()
    if (manifest && manifest.user !== user) return releaseOnFailure(Error('Unexpected archive owner'))
    if (!running && owner && this.runtime.recoverPaused) await owner.check().catch(releaseOnFailure)
    const recovered = running ?? (owner && this.runtime.recoverPaused
      ? await this.runtime.recoverPaused(sandboxId, manifest, user, handle => {
          resumed = true
          return this.rollbackResume({ run, sandboxId, handle }, owner)
        }).catch(releaseOnFailure)
      : null)
    if (!recovered) await run?.beginCreation().catch(releaseOnFailure)
    const handle = recovered ?? await this.runtime.create(user, {
      deferStart: Boolean(manifest || owner),
      ...(run ? { ttlMs: run.ttlMs } : {}),
      ...(profile ? { template: profile.cubeTemplateId, profileCode: profile.code, profilePersist: profile.profilePersist } : {}),
      ...(sandboxId !== user ? { sandboxId } : {}),
    }).catch(releaseOnFailure)

    applyProfile(handle, profile)
    if (sandboxId !== user) handle.sandboxId = sandboxId
    const elapsed: Record<string, number> = { ...handle.startupMs }
    if (!running) elapsed.manifest = manifestRead - began
    const connected = this.clock()
    if (!recovered) this.emit(sandboxId, 'sandbox-created', `${handle.provider}:${sandboxId}`)

    const entry: ActiveEntry = {
      sandboxId, run, profile, liveHandoff: Boolean(running), oauthOnly: Boolean(grant),
      protectUntil: 0, runningSince: this.clock(), handle, dshCookie: '', webCookies: new WeakMap(),
      state: 'waking', lastSyncedAt: manifest?.updatedAt ?? null, lastSyncReason: manifest?.reason ?? null,
      lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
      retryAfter: 0, lastError: null,
    }
    this.entries.set(sandboxId, entry)

    if (recovered) {
      try {
        await owner?.check()
        const active = await this.router.bindDsh(entry, grant)
        await hasNativeWork(active)
        await this.markRunning(entry, owner, manifest?.revision)
        entry.runningSince = this.clock()
        elapsed.dshProbe = this.clock() - connected
        elapsed.total = this.clock() - began
        this.emit(sandboxId, 'sandbox-resumed', sandboxId, elapsed)
        await this.notify('onResumed', {
          user, sandboxId, handle, profile, bootMs: elapsed.total, countBoot: true, at: entry.runningSince,
        })
        return active
      } catch (error) {
        if (!running) await this.rollbackResume(entry, owner)
        this.detachLocalEntry(sandboxId, entry)
        this.emit(sandboxId, 'error', 'resume-unconfirmed')
        await this.notify('onError', { user, sandboxId, error: 'resume-unconfirmed', at: this.clock() })
        throw error
      }
    }

    try {
      Object.assign(elapsed, await this.restoreState(entry, manifest))

      await owner?.check()
      const starting = this.clock()
      const readyState = await this.control.startDshAndWait(handle)
      const ready = this.clock()
      if (!readyState.launchPath) throw new Error('DSH started without launchPath')

      const envdMs = handle.startupMs?.envd ?? 0
      if (envdMs) elapsed.envd = envdMs
      elapsed.dshWait = Math.max(0, ready - starting - envdMs)
      const { dshCookie } = await this.router.bindDsh(entry, grant, readyState.launchPath)
      const authenticated = this.clock()
      elapsed.auth = authenticated - ready
      await ensureWorkspaceBound(handle, dshCookie, run?.row.name && run.row.name !== user ? run.row.name : '我的云空间')
      elapsed.workspace = this.clock() - authenticated

      await this.markRunning(entry, owner)
      entry.runningSince = this.clock()
      elapsed.total = this.clock() - began
      this.emit(sandboxId, 'dsh-ready', `pid=${readyState.dshPid ?? 'unknown'}`, elapsed)
      await this.notify('onStarted', {
        user, sandboxId, handle, profile, leaseEpoch: run?.row.leaseEpoch ?? 0,
        bootMs: elapsed.total, at: entry.runningSince,
      })
      return { handle, dshCookie }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      entry.state = 'error'
      entry.lastError = msg
      this.emit(sandboxId, 'error', msg.slice(0, 200))
      await this.notify('onError', { user, sandboxId, state: 'stopped', error: msg, at: this.clock() })
      this.entries.delete(sandboxId)
      if (entry.liveHandoff) {
        this.runtime.detach!(handle)
        throw err
      }
      await this.runtime.destroy(handle)
        .then(async () => { await run?.end('startup-failed') })
        .catch(() => { this.emit(sandboxId, 'error', 'startup-cleanup-pending') })
      this.onSandboxDestroyed?.(handle)
      throw err
    }
  }

  private async restoreState(entry: ActiveEntry, manifest: UserManifest | null) {
    const { handle, run, sandboxId } = entry
    const started = this.clock()
    const restored = await run?.restore(handle)
    const row = run?.row
    // Restic already restored both trees. Only a live checkpoint tied to this
    // snapshot can have newer DSH data. Never overwrite a newer guest snapshot.
    if (restored && (row?.lastSnapshotId !== manifest?.guestSnapshot ||
        (manifest?.reason !== 'periodic' && manifest?.reason !== 'manual'))) {
      this.emit(sandboxId, 'state-restored', 'restic')
      return { import: this.clock() - started }
    }
    if (!manifest) return {}
    if (row?.backupEnabled && manifest.guestSnapshot && !restored) throw Error('sandbox-snapshot-unavailable')
    const importFiles = !restored && row?.backupEnabled !== false && !isEmptyWorkspace(manifest.workspaceBlob)
    const [files, state] = await Promise.all([
      importFiles ? this.readWorkspace(manifest, handle.user) : null,
      loadUserState(this.storage, manifest, row?.sessionPersist ?? true, handle),
    ])
    const verified = this.clock()
    const imports = await Promise.allSettled([
      files ? this.control.importArchive(handle, 'workspace', files, true) : undefined,
      this.control.importArchive(handle, 'dsh-state', state, true),
    ])
    for (const result of imports) if (result.status === 'rejected') throw result.reason
    this.emit(sandboxId, 'state-restored', `rev=${manifest.revision}`)
    return { readAndVerify: verified - started, import: this.clock() - verified }
  }

  // ---- Sync, Pause & Destroy ----

  private async syncEntry(
    entry: ActiveEntry,
    reason: SyncReason,
    mode: 'live' | 'pause' | 'stop',
    owner?: Ownership,
    grant?: WebGrant,
  ): Promise<UserManifest | null> {
    const user = entry.handle.user
    const sandboxId = entry.sandboxId
    const manifestKey = userManifestKey(user, sandboxId)
    entry.lastSyncAttemptAt = this.clock()

    await owner?.check()
    const prevManifest = await this.storage.getJson<UserManifest>(manifestKey)
    if (prevManifest && prevManifest.user !== user) throw new Error('Unexpected archive owner')
    if (this.native && !entry.dshCookie) {
      await this.router.bindDsh(entry, grant ?? await this.activeGrant?.(user))
    }
    let allowSchedule = Boolean(this.native)
    if (allowSchedule && this.governance) {
      const eff = await this.governance.resolveEffectivePolicy(user, entry.profile).catch(() => null)
      if (eff) allowSchedule = eff.scheduleEnabled
    }
    const nextWakeAt = allowSchedule ? await nextAlarm(entry) : undefined
    if (mode !== 'live' && this.native && reason !== 'shutdown') {
      if ((nextWakeAt != null && nextWakeAt <= this.clock() + this.native.earlyMs) ||
          (await hasNativeWork(entry)) || this.pins.has(sandboxId)) {
        throw new TaskBusy()
      }
    }
    if (mode === 'stop') {
      entry.state = 'syncing'
      await this.control.stopDsh(entry.handle)
      entry.liveHandoff = false
    }
    const fp = await this.control.fingerprint(entry.handle)
    const guestSnapshot = await entry.run?.snapshot(entry.handle, reason === 'periodic')
    const skipped = Math.max(entry.run?.skippedLargeFiles ?? 0, fp.oversizedFiles?.length ?? 0)
    if (entry.run) entry.run.skippedLargeFiles = skipped
    // Unmanaged runtimes also discard the live workspace after the final archive.
    if (mode !== 'live' && entry.run?.row.backupEnabled !== false && skipped > 0) {
      throw Error('sandbox-backup-incomplete-large-files')
    }
    const updatedAt = this.clock()
    const profilePersist = entry.profile ? entry.profile.profilePersist : (entry.handle.profilePersist ?? true)
    const result = await buildCheckpoint({
      storage: this.storage, control: this.control, handle: entry.handle, restic: this.restic,
      checkpoint: entry.checkpoint, fp, reason, prevManifest, nextWakeAt, updatedAt,
      policy: entry.run?.row, profilePersist, guestSnapshot,
    })
    if (!result) {
      this.emit(sandboxId, 'sync-skipped', `rev=${prevManifest!.revision}`)
      return prevManifest
    }
    const { manifest, expectedRevision, detail } = result
    if (nextWakeAt != null) await owner?.reserveAlarm(nextWakeAt)
    else await owner?.check()
    const published = await this.storage.putManifestIfRevision(manifestKey, manifest, expectedRevision)
    await owner?.checkpoint(nextWakeAt ?? null, manifest.revision)

    entry.checkpoint = { manifestHash: published.sha256, fp }
    entry.lastSyncedAt = updatedAt
    entry.lastSyncReason = reason
    entry.syncError = null
    entry.syncFailures = 0
    entry.retryAfter = 0
    this.emit(sandboxId, 'sync-ok', detail)

    if (this.observers.length) {
      const idx = await this.storage.getJson<UserIndex>(manifest.indexBlob.key).catch(() => null)
      await this.notify('onSynced', {
        user, sandboxId, manifest, index: idx,
        guestSnapshot, oversizedSkippedCount: fp.oversizedFiles?.length ?? 0,
        nextWakeAt: nextWakeAt ?? null, syncedAt: updatedAt,
      })
    }
    return manifest
  }

  async sync(user: string, reason: SyncReason = 'manual', sandboxId = user, grant?: WebGrant): Promise<UserManifest | null> {
    await this.assertOwnedSandbox(user, sandboxId)
    return this.withUserLock(sandboxId, async () => {
      return this.withTransitionLock(sandboxId, async (owner) => {
        const entry = await this.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
        if (!entry) return this.storage.getJson<UserManifest>(userManifestKey(user, sandboxId))
        if (entry.pendingDestroy) return entry.pendingDestroy.manifest
        if (entry.paused) return entry.paused.manifest
        try {
          return await this.syncEntry(entry, reason, 'live', owner, grant)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          entry.syncError = msg
          entry.syncFailures++
          entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
          this.emit(sandboxId, 'sync-error', msg.slice(0, 200))
          throw err
        }
      })
    })
  }

  private async checkIdleReady(user: string, row: SandboxRecord) {
    const timing = await this.effectiveTiming(user, row)
    // Attaching here is maintenance, not user activity. Apply a grace window if Redis is down.
    let redisActive: number | null = null
    let redisUnavailable = false
    if (this.cache) {
      try { redisActive = await this.cache.getActivity(row.sandboxId, 'throw') }
      catch { redisUnavailable = true }
    }
    const active = this.loop.sharedActivityAt(row, redisActive)
    const graceMs = redisUnavailable ? REDIS_ACTIVITY_GRACE_MS : 0
    if (timing.idleMs == null || this.clock() - active < timing.idleMs + graceMs) throw new TaskBusy()
    return timing
  }

  async sleep(
    user: string,
    reason: SyncReason = 'sleep',
    target?: SleepCommand,
    sandboxId = user,
  ): Promise<UserManifest | null> {
    const command = target?.action === 'idle' ? undefined : target
    const expiring = command?.action === 'expire' ? this.entries.get(sandboxId)?.paused : undefined
    if (reason !== 'shutdown') await this.assertOwnedSandbox(user, sandboxId)
    return this.withUserLock(sandboxId, async () => {
      const manifestKey = userManifestKey(user, sandboxId)
      const existingBeforeLock = this.entries.get(sandboxId)
      if (reason === 'shutdown' && existingBeforeLock &&
          (existingBeforeLock.paused?.durable || (!existingBeforeLock.paused && existingBeforeLock.liveHandoff))) {
        try {
          if (existingBeforeLock.paused) return existingBeforeLock.paused.manifest
          return await this.withTransitionLock(sandboxId, async (owner) => {
            const attached = await this.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
            return attached ? await this.syncEntry(attached, reason, 'live', owner) : null
          })
        } catch {
          this.emit(sandboxId, 'sync-error', 'shutdown-checkpoint-failed')
          return null
        } finally {
          this.detachLocalEntry(sandboxId, existingBeforeLock)
        }
      }

      return this.withTransitionLock(sandboxId, async (owner) => {
        if (command?.action === 'expire') {
          const paused = this.entries.get(sandboxId)
          if (!paused?.paused || paused.paused !== expiring || paused.handle.id !== command.id || this.pins.has(sandboxId)) return null
          if (!paused.run) return null
          const timing = await this.effectiveTiming(user, paused.run.row)
          if (!pauseExpired(paused.run.row, this.clock(), timing.pauseRetentionMs)) return null
          return this.finishDestroy(paused, paused.paused.manifest, owner)
        }
        const wasLocal = this.entries.has(sandboxId)
        if (!wasLocal && target?.action === 'idle' && this.sandboxes) {
          const current = await this.sandboxes.get(sandboxId)
          if (!current || current.ownerSub !== user || current.state !== 'running' ||
              current.cubeSandboxId !== target.id || current.leaseEpoch !== target.epoch) throw new TaskBusy()
          await this.checkIdleReady(user, current)
        }
        const entry = await this.ensureAttachedRunning(user, sandboxId, owner, { expectedId: target?.id, bumpEpoch: false })
        const abortAttached = (): never => {
          if (!wasLocal && entry && this.entries.get(sandboxId) === entry) this.detachLocalEntry(sandboxId, entry)
          throw new TaskBusy()
        }
        if (!entry && command?.action === 'destroy' && command.id) {
          return this.discardDetachedLocked(user, sandboxId, { id: command.id }, owner)
        }
        if (target && (!entry || entry.handle.id !== target.id)) abortAttached()
        if (target?.action === 'idle' && entry?.run?.row.leaseEpoch !== target.epoch) abortAttached()
        if (command?.action === 'turn' && !entry?.run?.row.ephemeral) {
          if (entry) entry.turnEnded = false
          if (!wasLocal && entry && this.entries.get(sandboxId) === entry) this.detachLocalEntry(sandboxId, entry)
          return null
        }
        if (this.sandboxes && reason === 'logout') return entry?.paused?.manifest ?? null
        if (!entry && reason === 'logout' && this.runtime.discardPaused && this.native && owner) {
          const manifest = await this.storage.getJson<UserManifest>(manifestKey)
          await owner.check()
          if (manifest && !this.pins.has(sandboxId) && !this.getUserSessionState(user).activeCount) {
            await this.runtime.discardPaused(sandboxId, manifest, false, user)
          }
          return manifest
        }
        if (!entry) return this.storage.getJson<UserManifest>(manifestKey)

        const explicit = command?.action === 'pause' || command?.action === 'destroy'
        if (this.pins.has(sandboxId) || (explicit && entry.wsConnections > 0) ||
            (command?.action === 'pause' && entry.pendingDestroy) ||
            (!command && reason !== 'shutdown' && entry.protectUntil > this.clock())) abortAttached()
        await entry.renewing
        if (this.entries.get(sandboxId) !== entry) return this.storage.getJson<UserManifest>(manifestKey)
        if (entry.pendingDestroy) return this.finishDestroy(entry, entry.pendingDestroy.manifest, owner)
        if (entry.paused) {
          const { manifest } = entry.paused
          if (reason === 'shutdown' || reason === 'logout' || command?.action === 'destroy') {
            return this.finishDestroy(entry, manifest, owner)
          }
          return manifest
        }
        let idlePolicy = entry.run?.row.idlePolicy ?? 'pause'
        // Both user interfaces request sleep. Neither implicitly authorizes losing persistent files.
        if (reason === 'sleep' && entry.run && !entry.run.row.ephemeral && !entry.run.row.backupEnabled) {
          idlePolicy = 'pause'
        }
        if (reason === 'idle' && command?.action === 'pause' && entry.run) {
          // Quota eviction may choose an LRU candidate, but must respect the effective policy.
          const effectivePolicy = this.governance
            ? (await this.effectiveTiming(user, entry.run.row)).idlePolicy
            : entry.run.row.idlePolicy
          if (effectivePolicy !== 'pause') abortAttached()
        }
        if (!command && reason === 'idle' && entry.run) {
          let timing
          try {
            timing = await this.checkIdleReady(user, entry.run.row)
          } catch (err) {
            if (err instanceof TaskBusy) abortAttached()
            throw err
          }
          if (!entry.run.row.ephemeral) idlePolicy = timing.idlePolicy
        }
        const wantsPause = command ? command.action === 'pause'
          : (reason === 'sleep' || reason === 'idle') && idlePolicy === 'pause'
        const pause = wantsPause && this.runtime.connect ? this.runtime.pause?.bind(this.runtime) : undefined
        if (wantsPause && !pause && (command || entry.run)) abortAttached()

        let manifest: UserManifest | null
        try {
          if (pause) entry.state = 'syncing'
          manifest = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop', owner)
          if (pause && (this.pins.has(sandboxId) || (this.native && await hasNativeWork(entry)))) throw new TaskBusy()
        } catch (err) {
          if (pause) entry.state = 'running'
          if (err instanceof TaskBusy) throw err
          const msg = err instanceof Error ? err.message : String(err)
          entry.syncError = msg
          entry.syncFailures++
          entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
          this.emit(sandboxId, 'sync-error', `abort-destroy: ${msg.slice(0, 160)}`)
          await owner?.check()
          await this.runtime.extend(entry.handle).catch(() => {})
          if (entry.state === 'running') throw err
          try {
            const restarted = await this.control.startDshAndWait(entry.handle)
            if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
            entry.webCookies = new WeakMap()
            await this.router.bindDsh(entry, await this.activeGrant?.(user), restarted.launchPath)
            await this.markRunning(entry, owner)
          } catch (restartErr) {
            entry.state = 'error'
            entry.lastError = restartErr instanceof Error ? restartErr.message : String(restartErr)
          }
          throw err
        }

        await this.invalidateRoute(sandboxId)

        if (pause && manifest) {
          const started = this.clock()
          try {
            if (!await pause(entry.handle)) throw new TaskBusy()
            if (owner && this.runtime.savePaused && this.runtime.detach && this.runtime.saveRunning) {
              await owner.check()
              const durable = await this.runtime.savePaused(entry.handle, manifest.revision)
              entry.paused = { manifest, checkedAt: this.clock(), durable }
            }
          } catch (err) {
            if (err instanceof TaskBusy) {
              entry.state = 'running'
              await this.router.publishRouteCache(sandboxId, entry)
            } else {
              entry.paused = { manifest, checkedAt: this.clock() }
              entry.state = 'error'
              entry.lastError = 'pause-unconfirmed'
              this.emit(sandboxId, 'error', entry.lastError)
            }
            throw err
          }
          entry.paused ??= { manifest, checkedAt: this.clock() }
          entry.state = 'paused'
          await entry.run?.paused()
          const nowPaused = this.clock()
          const runtimeSec = Math.max(0, Math.round((nowPaused - entry.runningSince) / 1000))
          this.emit(sandboxId, 'sandbox-paused', sandboxId, { pause: nowPaused - started })
          await this.notify('onPaused', { user, sandboxId, at: nowPaused, runtimeSec })
          return manifest
        }

        const beforeDestroy = this.clock()
        const runtimeSec = entry.paused ? 0 : Math.max(0, Math.round((beforeDestroy - entry.runningSince) / 1000))
        await this.finishDestroy(entry, manifest, owner)
        this.emit(sandboxId, 'sleep', `${reason} rev=${manifest?.revision ?? 0}`)
        await this.notify('onStopped', { user, sandboxId, reason, at: beforeDestroy, runtimeSec })
        return manifest
      })
    })
  }

  private async finishDestroy(entry: ActiveEntry, manifest: UserManifest | null, owner?: Ownership) {
    const sandboxId = entry.sandboxId
    if (entry.paused && this.sandboxes) {
      if (!owner || !entry.run) throw new TaskBusy()
      if (!this.matchesPause(entry, await this.sandboxes.get(sandboxId))) {
        this.detachLocalEntry(sandboxId, entry)
        return null
      }
      entry.run.row = await this.sandboxes.claim(sandboxId, owner.holder, undefined, {
        bumpEpoch: false, ownerSub: entry.handle.user,
      })
    } else if (entry.pendingDestroy && this.sandboxes) {
      if (!owner || !entry.run || !entry.pendingDestroy.holder) throw new TaskBusy()
      const row = await this.sandboxes.reclaimDestroy(entry.run.row, entry.pendingDestroy.holder, owner.holder)
      if (!row) {
        await owner.check()
        this.detachLocalEntry(sandboxId, entry)
        return null
      }
      entry.run.row = row
    }
    entry.pendingDestroy = { manifest, holder: owner?.holder }
    await this.invalidateRoute(sandboxId)
    try {
      await owner?.check()
      if (entry.paused?.durable && this.sandboxes && this.runtime.discardPaused) {
        await this.runtime.discardPaused(sandboxId, entry.paused.manifest, true, entry.handle.user)
        this.runtime.detach?.(entry.handle)
      } else {
        await this.runtime.destroy(entry.handle)
      }
    } catch (error) {
      entry.state = 'error'
      entry.lastError = 'destroy-unconfirmed'
      entry.retryAfter = this.clock() + 5000
      this.emit(sandboxId, 'error', entry.lastError)
      throw error
    }
    await this.forget(sandboxId, entry)
    return manifest
  }

  private async forget(sandboxId: string, entry: ActiveEntry, reason = 'destroyed') {
    this.entries.delete(sandboxId)
    await this.invalidateRoute(sandboxId)
    this.onSandboxDestroyed?.(entry.handle)
    await entry.run?.end(reason)
    if (reason === 'lost') {
      await this.notify('onStopped', {
        user: entry.handle.user, sandboxId, reason: 'lost', at: this.clock(), runtimeSec: 0,
      })
    }
  }

  private async discardDetachedLocked(
    user: string,
    sandboxId: string,
    target: { id: string } | { pause: SandboxRecord },
    owner?: Ownership,
  ) {
    if (!this.sandboxes || !this.native || !owner || !this.runtime.discardPaused || this.pins.has(sandboxId)) throw new TaskBusy()
    const row = await this.sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.cubeSandboxId) throw new TaskBusy()
    if ('id' in target) {
      if (target.id !== row.cubeSandboxId) throw new TaskBusy()
    } else {
      const { pause } = target
      if (pause.cubeSandboxId !== row.cubeSandboxId || pause.leaseEpoch !== row.leaseEpoch || pause.pausedAt !== row.pausedAt) return null
      const timing = await this.effectiveTiming(user, row)
      if (!pauseExpired(row, this.clock(), timing.pauseRetentionMs)) return null
    }
    const manifest = await this.storage.getJson<UserManifest>(userManifestKey(user, sandboxId))
    if (!manifest || manifest.user !== user || !matchesInstance(manifest, sandboxId, row.cubeSandboxId)) throw new TaskBusy()
    const current = await this.sandboxes.claim(sandboxId, owner.holder, undefined, { bumpEpoch: false, ownerSub: user })
    if (current.state !== 'paused' || current.cubeSandboxId !== row.cubeSandboxId || this.pins.has(sandboxId)) throw new TaskBusy()
    if ('pause' in target && (current.leaseEpoch !== row.leaseEpoch || current.pausedAt !== row.pausedAt ||
        !current.backupEnabled || current.lastSnapshotId !== row.lastSnapshotId)) throw new TaskBusy()
    await owner.check()
    await this.runtime.discardPaused(sandboxId, manifest, true, user)
    await this.sandboxes.update(sandboxId, current.leaseEpoch, { state: 'terminated' })
    await this.sandboxes.release(sandboxId, current.leaseEpoch, 'destroyed')
    await this.invalidateRoute(sandboxId)
    await this.notify('onStopped', { user, sandboxId, reason: 'expired', at: this.clock(), runtimeSec: 0 })
    return manifest
  }

  // ---- Background Governance Loop Delegation ----

  tick(): Promise<void> {
    return this.loop.tick()
  }

  async shutdownAll(): Promise<void> {
    this.stopTicker()
    await this.loop.shutdown()
    const items = [...this.entries.entries()]
    await Promise.allSettled(items.map(([sandboxId, entry]) => this.sleep(entry.handle.user, 'shutdown', undefined, sandboxId)))
  }
}
