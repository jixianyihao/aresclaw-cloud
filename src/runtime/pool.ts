import { createHash } from 'node:crypto'
import type { Restic } from '../storage/restic.js'
import type { GatewayCache } from '../storage/redis.js'
import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import { OwnerBusy, type Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { SandboxProfile } from '../agent/templates.js'
import type { Workspace, Workspaces } from '../agent/workspaces.js'
import { isEmptyWorkspace, loadUserState } from '../storage/user-state.js'
import { buildCheckpoint } from './checkpoint.js'
import type { WorkspacePolicy } from './lifecycle-policy.js'
import { WorkspaceRun, type BackupControl } from './workspace-run.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import { DshSessionExpired, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'
import { GovernanceObserver } from './governance-observer.js'
import { pauseExpired, PoolGovernanceLoop } from './governance-loop.js'
import { SandboxRouteCoordinator } from './route-cache.js'
import { WorkspaceManager } from './workspace-manager.js'
import type {
  AccountPoolOptions,
  ActiveEntry,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
} from './pool-types.js'

export type {
  AccountPoolOptions,
  LifecycleEvent,
  PoolLifecycleObserver,
  SandboxStatusView,
  WorkspaceSummaryView,
} from './pool-types.js'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function userManifestKey(user: string, workspaceId?: string): string {
  if (workspaceId && workspaceId !== user) return `users/${user}/workspaces/${workspaceId}/manifest.json`
  return `users/${user}/manifest.json`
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
  private readonly workspaces?: Workspaces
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
  private readonly wsManager: WorkspaceManager
  private readonly loop: PoolGovernanceLoop

  constructor(options: AccountPoolOptions) {
    this.workspaces = options.workspaces
    this.governance = options.governance
    this.observers = [
      ...(options.governance ? [new GovernanceObserver(options.governance)] : []),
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
      workspaces: this.workspaces,
      cache: this.cache,
      sealBox: options.sealBox,
      runtime: this.runtime,
      control: this.control,
      clock: this.clock,
      detachLocalEntry: (wsId, entry) => this.detachLocalEntry(wsId, entry),
      withUserLock: (wsId, fn) => this.withUserLock(wsId, fn),
    })

    this.wsManager = new WorkspaceManager({
      workspaces: this.workspaces,
      templates: options.templates,
      governance: this.governance,
      guestBackup: this.guestBackup,
      native: this.native,
      runtime: this.runtime,
      idleTimeoutMs: this.idleTimeoutMs,
      clock: this.clock,
      getUserSessionState: this.getUserSessionState,
      getSharedStatus: (u, wsId) => this.getSharedStatus(u, wsId),
      invalidateRoute: (wsId) => this.invalidateRoute(wsId),
      withUserLock: (k, fn) => this.withUserLock(k, fn),
      withTransitionLock: (k, fn) => this.withTransitionLock(k, fn),
      ensureAttachedRunning: (u, wsId, owner, opts) => this.ensureAttachedRunning(u, wsId, owner, opts),
      onProjectCreated: (info) => this.notify('onProjectCreated', info),
      onProjectDeleted: (info) => this.notify('onProjectDeleted', info),
    })

    this.loop = new PoolGovernanceLoop({
      entries: this.entries,
      busyUsers: this.busyUsers,
      pins: this.pins,
      pendingActivity: this.pendingActivity,
      workspaces: this.workspaces,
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
      emit: (wsId, type, detail, elapsedMs) => this.emit(wsId, type, detail, elapsedMs),
      effectiveTiming: (user, row, profile) => this.effectiveTiming(user, row, profile),
      withUserLock: (key, fn) => this.withUserLock(key, fn),
      withTransitionLock: (key, fn) => this.withTransitionLock(key, fn),
      invalidateRoute: (wsId) => this.invalidateRoute(wsId),
      detachLocalEntry: (wsId, entry) => this.detachLocalEntry(wsId, entry),
      forget: (wsId, entry, reason) => this.forget(wsId, entry, reason),
      finishDestroy: (entry, manifest, owner) => this.finishDestroy(entry, manifest, owner),
      discardDetachedLocked: (user, wsId, target, owner) => this.discardDetachedLocked(user, wsId, target, owner),
      sleep: (user, reason, cmd, wsId) => this.sleep(user, reason, cmd, wsId),
      sync: (user, reason, wsId) => this.sync(user, reason, wsId),
      use: (user, action, keepWarm, wsId) => this.use(user, action, keepWarm, wsId),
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

  getEvents(workspaceId: string): LifecycleEvent[] {
    return this.events.get(workspaceId) ?? []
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
  async inspectSandbox(user: string, workspaceId = user) {
    const [status, governance] = await Promise.all([
      this.getSharedStatus(user, workspaceId),
      this.getUserGovernanceSummary(user),
    ])
    const local = this.entries.get(workspaceId)
    return {
      user,
      workspaceId,
      status,
      localAttached: Boolean(local),
      wsConnections: local?.wsConnections ?? 0,
      events: this.getEvents(workspaceId),
      governance,
    }
  }

  /** Safe operator force-pause: flushes latest state to S3 before suspending the sandbox. */
  async forcePause(user: string, workspaceId = user) {
    const status = await this.getSharedStatus(user, workspaceId)
    if (!status.id || status.state !== 'running') return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'pause' }, workspaceId)
    const after = await this.getSharedStatus(user, workspaceId)
    return { ok: true, state: after.state, sandboxId: status.id }
  }

  /** Safe operator force-stop: flushes final checkpoint then destroys VM (cloud S3 assets preserved). */
  async forceStop(user: string, workspaceId = user) {
    const status = await this.getSharedStatus(user, workspaceId)
    if (!status.id) return { ok: false, state: status.state }
    await this.sleep(user, 'sleep', { id: status.id, action: 'destroy' }, workspaceId)
    const after = await this.getSharedStatus(user, workspaceId)
    return { ok: true, state: after.state, sandboxId: status.id }
  }

  /** Snapshot of active sandbox handles held locally on this gateway replica (for monitoring / drain checks). */
  listActiveSnapshots() {
    return [...this.entries.entries()].map(([workspaceId, entry]) => ({
      workspaceId,
      user: entry.handle.user,
      sandboxId: entry.handle.id,
      provider: entry.handle.provider,
      profileCode: entry.profile?.code ?? entry.handle.profileCode ?? 'standard',
      state: entry.state,
      wsConnections: entry.wsConnections,
      runningSince: entry.runningSince,
      lastSyncedAt: entry.lastSyncedAt,
      lastError: entry.lastError,
    }))
  }

  // ---- Profile, Workspace CRUD & Policy Delegation ----

  private resolveProfile(user: string, profileCode?: string) { return this.wsManager.resolveProfile(user, profileCode) }
  listProfiles() { return this.wsManager.listProfiles() }
  getUserGovernanceSummary(user: string) { return this.wsManager.getUserGovernanceSummary(user) }
  private effectiveTiming(user: string, row?: Workspace, profile?: SandboxProfile) {
    return this.wsManager.effectiveTiming(user, row, profile)
  }
  assertOwnedWorkspace(user: string, workspaceId: string) { return this.wsManager.assertOwnedWorkspace(user, workspaceId) }
  listWorkspaces(user: string) { return this.wsManager.listWorkspaces(user) }
  createWorkspace(user: string, name: string, profileCode = 'standard') {
    return this.wsManager.createWorkspace(user, name, profileCode)
  }
  deleteWorkspace(user: string, workspaceId: string) { return this.wsManager.deleteWorkspace(user, workspaceId) }
  getWorkspacePolicy(user: string, workspaceId = user) { return this.wsManager.getWorkspacePolicy(user, workspaceId) }
  setWorkspacePolicy(user: string, policy: WorkspacePolicy, expectedVersion: number, workspaceId = user) {
    return this.wsManager.setWorkspacePolicy(user, policy, expectedVersion, workspaceId)
  }

  // ---- Routing & Status Delegation ----

  invalidateRoute(wsId: string): Promise<void> { return this.router.invalidateRoute(wsId) }
  getActive(user: string, grant?: WebGrant, workspaceId = user) { return this.router.getActive(user, grant, workspaceId) }
  resolveActive(user: string, grant?: WebGrant, workspaceId = user) { return this.router.resolveActive(user, grant, workspaceId) }
  rebindRunning(user: string, grant?: WebGrant, workspaceId = user) { return this.router.rebindRunning(user, grant, workspaceId) }
  rebindExisting(user: string, grant?: WebGrant, workspaceId = user) { return this.router.rebindRunning(user, grant, workspaceId) }
  rejectWebCookie(grant: WebGrant | undefined, cookie: string, workspaceId?: string) {
    this.router.rejectWebCookie(grant, cookie, workspaceId)
  }

  async recoverExisting(user: string, expectedId: string, workspaceId = user): Promise<boolean> {
    const status = await this.getSharedStatus(user, workspaceId)
    return status.state === 'running' && status.id === expectedId
  }

  recordActivity(workspaceId: string): void {
    const now = this.clock()
    const prev = this.pendingActivity.get(workspaceId) ?? 0
    if (now > prev) this.pendingActivity.set(workspaceId, now)
    if (this.cache && now - (this.lastRedisActivity.get(workspaceId) ?? 0) >= 5_000) {
      this.lastRedisActivity.set(workspaceId, now)
      void this.cache.touchActivity(workspaceId, now, 600)
    }
  }

  adjustWsCount(workspaceId: string, delta: number): void {
    const entry = this.entries.get(workspaceId)
    if (entry) entry.wsConnections = Math.max(0, entry.wsConnections + delta)
  }

  getStatus(workspaceId: string): SandboxStatusView {
    const entry = this.entries.get(workspaceId)
    const owner = entry?.handle.user ?? workspaceId
    const session = this.getUserSessionState(owner)
    if (!entry) {
      return {
        state: 'sleeping', id: null, provider: null, createdAt: null, renewedAt: null,
        lastSyncedAt: null, lastSyncReason: null, idleDeadline: null, wsConnections: 0,
        syncError: null, lastError: null,
      }
    }
    const idleMs = entry.run ? entry.run.timing.idleMs : this.idleTimeoutMs
    const lastActive = Math.max(session.lastActiveAt, this.pendingActivity.get(workspaceId) ?? 0)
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

  async getSharedStatus(user: string, workspaceId = user): Promise<SandboxStatusView> {
    const local = this.getStatus(workspaceId)
    if (local.id) {
      if (this.workspaces && local.state === 'running') {
        const row = await this.workspaces.get(workspaceId)
        if (!row || row.ownerSub !== user || row.state !== 'running' || row.sandboxId !== local.id) {
          const entry = this.entries.get(workspaceId)
          if (entry) this.detachLocalEntry(workspaceId, entry)
        } else {
          return local
        }
      } else {
        return local
      }
    }
    if (this.workspaces) {
      const row = await this.workspaces.get(workspaceId)
      if (row && row.ownerSub === user && row.sandboxId && (row.state === 'running' || row.state === 'paused')) {
        const timing = await this.effectiveTiming(user, row)
        const redisActive = await this.cache?.getActivity(workspaceId)
        const lastActive = Math.max(row.lastActiveAt, redisActive ?? 0, this.pendingActivity.get(workspaceId) ?? 0)
        return {
          ...this.getStatus(workspaceId),
          id: row.sandboxId,
          provider: this.runtime.provider,
          state: row.state,
          idleDeadline: row.state === 'running' && timing.idleMs && lastActive > 0 ? lastActive + timing.idleMs : null,
        }
      }
      return this.getStatus(workspaceId)
    }
    const resolved = await this.runtime.resolveRunning?.(workspaceId, user)
    if (resolved) {
      return {
        ...local, state: 'running', id: resolved.handle.id, provider: this.runtime.provider,
        createdAt: resolved.handle.createdAt, renewedAt: resolved.handle.renewedAt,
      }
    }
    return local
  }

  async portalStatus(user: string, manifest: UserManifest | null, workspaceId = user): Promise<SandboxStatusView> {
    const shared = await this.getSharedStatus(user, workspaceId)
    if (shared.id && shared.state === 'running') {
      return {
        ...shared,
        lastSyncedAt: shared.lastSyncedAt ?? (manifest?.user === user ? manifest.updatedAt : null),
        lastSyncReason: shared.lastSyncReason ?? (manifest?.user === user ? manifest.reason : null),
      }
    }
    if (shared.state === 'paused' && manifest && manifest.user === user && shared.id === manifest.sandboxId) {
      return { ...shared, lastSyncedAt: manifest.updatedAt, lastSyncReason: manifest.reason }
    }
    if (this.workspaces && shared.state === 'paused') return this.getStatus(workspaceId)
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

  private matchesPause(entry: ActiveEntry, current: Workspace | null): boolean {
    const cached = entry.run?.row
    return !!cached && current?.state === 'paused' && current.ownerSub === entry.handle.user &&
      current.sandboxId === entry.handle.id && current.leaseEpoch === cached.leaseEpoch &&
      current.pausedAt === cached.pausedAt
  }

  async turnCompleted(workspaceId: string) {
    const local = this.entries.get(workspaceId)
    let ephemeral = local?.run?.row.ephemeral
    let sandboxId = local?.handle.id
    let ownerSub = local?.handle.user ?? workspaceId
    if (!local && this.workspaces) {
      const row = await this.workspaces.get(workspaceId)
      if (!row || row.state !== 'running' || !row.sandboxId) return
      ephemeral = row.ephemeral
      sandboxId = row.sandboxId
      ownerSub = row.ownerSub
    } else if (!local || !local.run || local.state !== 'running') {
      return
    }
    if (!ephemeral) {
      await this.sync(ownerSub, 'manual', workspaceId)
      return
    }
    if (local) local.turnEnded = true
    try {
      await this.sleep(ownerSub, 'idle', { id: sandboxId!, action: 'turn' }, workspaceId)
    } catch (err) {
      if (!(err instanceof TaskBusy)) throw err
    }
  }

  async controlSandbox(user: string, action: 'pause' | 'destroy', expectedId: string, workspaceId = user) {
    await this.sleep(user, 'sleep', { id: expectedId, action }, workspaceId)
  }

  async use<T>(
    user: string,
    action: (active: { handle: SandboxHandle; dshCookie: string }) => Promise<T>,
    keepWarm = false,
    workspaceId = user,
  ): Promise<T> {
    this.pins.set(workspaceId, (this.pins.get(workspaceId) ?? 0) + 1)
    try {
      const active = await this.wake(user, undefined, workspaceId)
      this.recordActivity(workspaceId)
      try {
        return await action(active)
      } finally {
        const entry = this.entries.get(workspaceId)
        if (keepWarm && entry?.handle === active.handle && !this.getUserSessionState(user).activeCount) {
          entry.protectUntil = Math.max(entry.protectUntil, this.clock() + this.idleTimeoutMs)
        }
        this.recordActivity(workspaceId)
      }
    } finally {
      const count = (this.pins.get(workspaceId) ?? 1) - 1
      if (count) this.pins.set(workspaceId, count)
      else this.pins.delete(workspaceId)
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
    if (!archive || sha256(archive) !== ref.sha256) throw new Error('Workspace archive checksum mismatch')
    return archive
  }

  private async ensureAttachedRunning(
    user: string,
    workspaceId: string,
    owner: Ownership | undefined,
    opts: { expectedId?: string; bumpEpoch: boolean },
  ): Promise<ActiveEntry | null> {
    const existing = this.entries.get(workspaceId)
    if (existing) {
      if (existing.state === 'running' && this.workspaces && owner) {
        const current = await this.workspaces.get(workspaceId)
        if (!current || current.ownerSub !== user || current.state !== 'running' || current.sandboxId !== existing.handle.id) {
          this.detachLocalEntry(workspaceId, existing)
        } else {
          const claimed = await this.workspaces.claim(workspaceId, owner.holder, undefined, {
            bumpEpoch: opts.bumpEpoch, ownerSub: user,
          })
          if (existing.run) existing.run.row = claimed
          else existing.run = new WorkspaceRun(this.workspaces, claimed, this.guestBackup, existing.profile)
          return existing
        }
      } else {
        return existing
      }
    }

    if (!this.runtime.attachRunning) return null
    let row: Workspace | null = null
    if (this.workspaces) {
      row = await this.workspaces.get(workspaceId)
      if (!row || row.ownerSub !== user || row.state !== 'running' || !row.sandboxId) return null
      if (opts.expectedId && row.sandboxId !== opts.expectedId) return null
    }
    const handle = await this.runtime.attachRunning(workspaceId, opts.expectedId ?? row?.sandboxId ?? undefined, user)
    if (!handle) return null
    const profile = await this.resolveProfile(user, row?.profileCode)
    applyProfile(handle, profile)
    let run: WorkspaceRun | undefined
    if (this.workspaces && owner && row) {
      const claimed = await this.workspaces.claim(workspaceId, owner.holder, undefined, {
        bumpEpoch: opts.bumpEpoch, ownerSub: user,
      })
      run = new WorkspaceRun(this.workspaces, claimed, this.guestBackup, profile)
    }
    const launch = await this.control.startDshAndWait(handle)
    const savedCookie = row ? this.router.openSealed(row.dshCookieEnc, 'dsh:' + workspaceId + ':' + handle.id) : undefined
    const cachedCookie = this.router.getCachedStatelessCookie(workspaceId, handle.id)
    const entry: ActiveEntry = {
      workspaceId, run, profile, liveHandoff: true, launchPath: launch.launchPath ?? undefined,
      protectUntil: 0, runningSince: this.clock(), handle, dshCookie: savedCookie ?? cachedCookie ?? '',
      webCookies: new WeakMap(), state: 'running', lastSyncedAt: null, lastSyncReason: null,
      lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
      retryAfter: 0, lastError: null,
    }
    this.entries.set(workspaceId, entry)
    return entry
  }

  private async markRunning(entry: ActiveEntry, owner?: Ownership, pausedRevision?: number) {
    const wsId = entry.workspaceId
    const trafficTokenEnc = entry.handle.serviceToken
      ? this.router.seal(entry.handle.serviceToken, 'traffic:' + wsId + ':' + entry.handle.id)
      : null
    const dshCookieEnc = !entry.oauthOnly && entry.dshCookie
      ? this.router.seal(entry.dshCookie, 'dsh:' + wsId + ':' + entry.handle.id)
      : null
    const secrets = (trafficTokenEnc !== null || dshCookieEnc !== null) ? { trafficTokenEnc, dshCookieEnc } : undefined
    await entry.run?.running(entry.handle, this.runtime, secrets)
    if ((!entry.liveHandoff || pausedRevision !== undefined) && owner && this.runtime.saveRunning && this.runtime.detach) {
      await owner.check()
      entry.liveHandoff = await this.runtime.saveRunning(entry.handle, pausedRevision)
    }
    await owner?.check()
    entry.paused = undefined
    entry.state = 'running'
    entry.lastError = null
    entry.lastSyncAttemptAt = this.clock()
    await this.router.publishRouteCache(wsId, entry)
  }

  private async evictOldestIdleWorkspace(ownerSub: string, excludeWorkspaceId: string): Promise<boolean> {
    if (!this.workspaces || !this.runtime.pause || !this.runtime.connect) return false
    const candidates = await this.workspaces.findEvictableRunning(ownerSub, excludeWorkspaceId)
    for (const candidate of candidates) {
      if (!candidate.sandboxId || this.pins.has(candidate.workspaceId)) continue
      try {
        await this.sleep(ownerSub, 'idle', { id: candidate.sandboxId, action: 'pause' }, candidate.workspaceId)
        return true
      } catch {}
    }
    return false
  }

  // ---- Wake / Open State Machine (decomposed into clean stage helpers) ----

  wake(user: string, grant?: WebGrant, workspaceId = user) {
    return this.open(user, grant, undefined, workspaceId)
  }

  private async validateLocalRunning(user: string, workspaceId: string, existing: ActiveEntry): Promise<boolean> {
    if (!this.workspaces) return true
    const row = await this.workspaces.get(workspaceId)
    if (!row || row.ownerSub !== user || row.state !== 'running' || row.sandboxId !== existing.handle.id) {
      this.detachLocalEntry(workspaceId, existing)
      return false
    }
    return true
  }

  private async tryResumeLocalPaused(
    user: string,
    workspaceId: string,
    existing: ActiveEntry,
    grant: WebGrant | undefined,
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.connect || !existing.paused) return null
    const began = this.clock()
    this.emit(workspaceId, 'wake')
    existing.state = 'waking'
    let connectedVm = false
    try {
      if (this.workspaces && owner && existing.run) {
        existing.run.row = await this.workspaces.claim(workspaceId, owner.holder, undefined, {
          bumpEpoch: false, ownerSub: user,
        })
        try {
          await existing.run.reserve()
        } catch (err) {
          if (err instanceof Error && err.message === 'sandbox-quota-exceeded' &&
              await this.evictOldestIdleWorkspace(user, workspaceId)) {
            await existing.run.reserve()
          } else {
            throw err
          }
        }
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
        this.emit(workspaceId, 'sandbox-resumed', existing.handle.id, elapsed)
        await this.notify('onResumed', {
          user, workspaceId, handle: existing.handle, profile: existing.profile,
          bootMs: elapsed.total, countBoot: true, at: existing.runningSince,
        })
        return active
      }
    } catch (error) {
      if (!connectedVm) await existing.run?.release('connect-failed')
      existing.state = 'paused'
      existing.lastError = 'resume-unconfirmed'
      this.emit(workspaceId, 'error', existing.lastError)
      await this.notify('onError', { user, workspaceId, state: 'paused', error: existing.lastError, at: this.clock() })
      throw error
    }
    await this.forget(workspaceId, existing, 'lost')
    this.emit(workspaceId, 'error', 'sandbox-lost')
    return null
  }

  private async tryFastAttachRunning(
    user: string,
    workspaceId: string,
    preRow: Workspace | null,
    profile: SandboxProfile | undefined,
    expectedRunningId: string | undefined,
    grant: WebGrant | undefined,
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string } | null> {
    if (!this.runtime.attachRunning || (this.workspaces && preRow?.state !== 'running')) return null
    const attached = await this.runtime.attachRunning(workspaceId, expectedRunningId ?? preRow?.sandboxId ?? undefined, user)
    if (!attached) return null
    applyProfile(attached, profile)
    const launch = await this.control.startDshAndWait(attached)
    let attachedRun: WorkspaceRun | undefined
    if (this.workspaces && owner && preRow) {
      const claimed = await this.workspaces.claim(workspaceId, owner.holder, undefined, { bumpEpoch: false, ownerSub: user })
      attachedRun = new WorkspaceRun(this.workspaces, claimed, this.guestBackup, profile)
    }
    const entry: ActiveEntry = {
      workspaceId, run: attachedRun, profile, liveHandoff: true, oauthOnly: Boolean(grant),
      launchPath: launch.launchPath ?? undefined, protectUntil: 0, runningSince: this.clock(), handle: attached,
      dshCookie: preRow ? (this.router.openSealed(preRow.dshCookieEnc, 'dsh:' + workspaceId + ':' + attached.id) ?? '') : '',
      webCookies: new WeakMap(), state: 'waking', lastSyncedAt: null, lastSyncReason: null,
      lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
      retryAfter: 0, lastError: null,
    }
    try {
      const active = await this.router.bindDsh(entry, grant)
      await hasNativeWork(active)
      entry.state = 'running'
      entry.runningSince = this.clock()
      this.entries.set(workspaceId, entry)
      await this.router.publishRouteCache(workspaceId, entry)
      this.emit(workspaceId, 'sandbox-resumed', attached.id)
      await this.notify('onResumed', {
        user, workspaceId, handle: attached, profile, countBoot: false, at: entry.runningSince,
      })
      return active
    } catch (err) {
      this.runtime.detach?.(attached)
      if (err instanceof Error && (/HTTP 40[13]|grant|OAuth|Invalid DSH SSO/i.test(err.message))) throw err
      return null
    }
  }

  private async open(user: string, grant?: WebGrant, expectedRunningId?: string, workspaceId = user) {
    if (grant && grant.user !== user) throw new Error('OAuth account mismatch')
    await this.assertOwnedWorkspace(user, workspaceId)
    return this.withUserLock(workspaceId, async () => {
      let existing = this.entries.get(workspaceId)
      if (!expectedRunningId && existing && existing.state === 'running' && !existing.pendingDestroy) {
        if (await this.validateLocalRunning(user, workspaceId, existing)) {
          const active = await this.router.bindDsh(existing, grant)
          await this.router.publishRouteCache(workspaceId, existing)
          return active
        }
        existing = undefined
      }

      return this.withTransitionLock(workspaceId, async (owner) => {
        existing = this.entries.get(workspaceId)
        if (expectedRunningId && existing) throw new OwnerBusy()
        if (existing?.pendingDestroy) {
          await this.finishDestroy(existing, existing.pendingDestroy.manifest, owner)
          existing = undefined
        }
        if (existing && existing.state === 'running') {
          if (await this.validateLocalRunning(user, workspaceId, existing)) {
            const active = await this.router.bindDsh(existing, grant)
            await this.router.publishRouteCache(workspaceId, existing)
            return active
          }
          existing = undefined
        }
        if (existing?.paused && this.workspaces && !this.matchesPause(existing, await this.workspaces.get(workspaceId))) {
          this.detachLocalEntry(workspaceId, existing)
          existing = undefined
        }
        if (existing?.paused) {
          const resumed = await this.tryResumeLocalPaused(user, workspaceId, existing, grant, owner)
          if (resumed) return resumed
        } else if (existing) {
          throw new Error(`Sandbox is busy (${existing.state})`)
        }

        const preRow = this.workspaces ? await this.workspaces.get(workspaceId) : null
        const profile = await this.resolveProfile(user, preRow?.profileCode)
        const fastAttached = await this.tryFastAttachRunning(user, workspaceId, preRow, profile, expectedRunningId, grant, owner)
        if (fastAttached) return fastAttached

        return this.bootFreshOrRecovered(user, workspaceId, profile, expectedRunningId, grant, owner)
      })
    })
  }

  private async bootFreshOrRecovered(
    user: string,
    workspaceId: string,
    profile: SandboxProfile | undefined,
    expectedRunningId: string | undefined,
    grant: WebGrant | undefined,
    owner: Ownership | undefined,
  ): Promise<{ handle: SandboxHandle; dshCookie: string }> {
    this.emit(workspaceId, 'wake')
    const began = this.clock()
    let run: WorkspaceRun | undefined
    const releaseOnFailure = async (error: unknown): Promise<never> => {
      if (run && run.row.state !== 'running') await run.release('startup-failed')
      throw error
    }
    if (this.workspaces && owner) {
      const row = await this.workspaces.claim(workspaceId, owner.holder, undefined, { ownerSub: user, profile }).catch(releaseOnFailure)
      run = new WorkspaceRun(this.workspaces, row, this.guestBackup, profile)
      try {
        await run.reserve()
      } catch (err) {
        if (err instanceof Error && err.message === 'sandbox-quota-exceeded' &&
            await this.evictOldestIdleWorkspace(user, workspaceId)) {
          await run.reserve().catch(releaseOnFailure)
        } else {
          return releaseOnFailure(err)
        }
      }
    }
    const running = owner && this.runtime.recoverRunning
      ? await this.runtime.recoverRunning(workspaceId, expectedRunningId, user).catch(releaseOnFailure)
      : null
    if (expectedRunningId && !running) return releaseOnFailure(Error('Running CubeSandbox binding changed'))
    const manifestKey = userManifestKey(user, workspaceId)
    const manifest = running ? null : await this.storage.getJson<UserManifest>(manifestKey).catch(releaseOnFailure)
    const manifestRead = this.clock()
    if (manifest && manifest.user !== user) return releaseOnFailure(Error('Unexpected archive owner'))
    if (!running && owner && this.runtime.recoverPaused) await owner.check().catch(releaseOnFailure)
    const recovered = running ?? (owner && this.runtime.recoverPaused
      ? await this.runtime.recoverPaused(workspaceId, manifest, user).catch(releaseOnFailure)
      : null)
    if (!recovered) await run?.beginCreation().catch(releaseOnFailure)
    const handle = recovered ?? await this.runtime.create(user, {
      deferStart: Boolean(manifest || owner),
      ...(run ? { ttlMs: run.ttlMs } : {}),
      ...(profile ? { template: profile.cubeTemplateId, profileCode: profile.code, profilePersist: profile.profilePersist } : {}),
      ...(workspaceId !== user ? { workspaceId } : {}),
    }).catch(releaseOnFailure)

    applyProfile(handle, profile)
    if (workspaceId !== user) handle.workspaceId = workspaceId
    const elapsed: Record<string, number> = { ...handle.startupMs }
    if (!running) elapsed.manifest = manifestRead - began
    const connected = this.clock()
    if (!recovered) this.emit(workspaceId, 'sandbox-created', `${handle.provider}:${handle.id}`)

    const entry: ActiveEntry = {
      workspaceId, run, profile, liveHandoff: Boolean(running), oauthOnly: Boolean(grant),
      protectUntil: 0, runningSince: this.clock(), handle, dshCookie: '', webCookies: new WeakMap(),
      state: 'waking', lastSyncedAt: manifest?.updatedAt ?? null, lastSyncReason: manifest?.reason ?? null,
      lastSyncAttemptAt: this.clock(), wsConnections: 0, syncError: null, syncFailures: 0,
      retryAfter: 0, lastError: null,
    }
    this.entries.set(workspaceId, entry)

    if (recovered) {
      try {
        await owner?.check()
        const active = await this.router.bindDsh(entry, grant)
        await hasNativeWork(active)
        await this.markRunning(entry, owner, manifest?.revision)
        entry.runningSince = this.clock()
        elapsed.dshProbe = this.clock() - connected
        elapsed.total = this.clock() - began
        this.emit(workspaceId, 'sandbox-resumed', handle.id, elapsed)
        await this.notify('onResumed', {
          user, workspaceId, handle, profile, bootMs: elapsed.total, countBoot: true, at: entry.runningSince,
        })
        return active
      } catch (error) {
        this.entries.delete(workspaceId)
        this.runtime.detach!(handle)
        this.emit(workspaceId, 'error', 'resume-unconfirmed')
        await this.notify('onError', { user, workspaceId, error: 'resume-unconfirmed', at: this.clock() })
        return releaseOnFailure(error)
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
      this.emit(workspaceId, 'dsh-ready', `pid=${readyState.dshPid ?? 'unknown'}`, elapsed)
      await this.notify('onStarted', {
        user, workspaceId, handle, profile, leaseEpoch: run?.row.leaseEpoch ?? 0,
        bootMs: elapsed.total, at: entry.runningSince,
      })
      return { handle, dshCookie }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      entry.state = 'error'
      entry.lastError = msg
      this.emit(workspaceId, 'error', msg.slice(0, 200))
      await this.notify('onError', { user, workspaceId, state: 'stopped', error: msg, at: this.clock() })
      this.entries.delete(workspaceId)
      if (entry.liveHandoff) {
        this.runtime.detach!(handle)
        throw err
      }
      await this.runtime.destroy(handle)
        .then(async () => { await run?.end('startup-failed') })
        .catch(() => { this.emit(workspaceId, 'error', 'startup-cleanup-pending') })
      this.onSandboxDestroyed?.(handle)
      throw err
    }
  }

  private async restoreState(entry: ActiveEntry, manifest: UserManifest | null) {
    const { handle, run, workspaceId } = entry
    const started = this.clock()
    const restored = await run?.restore(handle)
    const row = run?.row
    // Restic already restored both trees. Only a live checkpoint tied to this
    // snapshot can have newer DSH data. Never overwrite a newer guest snapshot.
    if (restored && (row?.lastSnapshotId !== manifest?.guestSnapshot ||
        (manifest?.reason !== 'periodic' && manifest?.reason !== 'manual'))) {
      this.emit(workspaceId, 'state-restored', 'restic')
      return { import: this.clock() - started }
    }
    if (!manifest) return {}
    if (row?.backupEnabled && manifest.guestSnapshot && !restored) throw Error('workspace-snapshot-unavailable')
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
    this.emit(workspaceId, 'state-restored', `rev=${manifest.revision}`)
    return { readAndVerify: verified - started, import: this.clock() - verified }
  }

  // ---- Sync, Pause & Destroy ----

  private async ensureDshCookieForControl(entry: ActiveEntry): Promise<void> {
    if (entry.dshCookie) return
    await this.router.bindDsh(entry, this.activeGrant?.(entry.handle.user))
  }

  private async syncEntry(
    entry: ActiveEntry,
    reason: SyncReason,
    mode: 'live' | 'pause' | 'stop',
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    const user = entry.handle.user
    const wsId = entry.workspaceId
    const manifestKey = userManifestKey(user, wsId)
    entry.lastSyncAttemptAt = this.clock()

    await owner?.check()
    const prevManifest = await this.storage.getJson<UserManifest>(manifestKey)
    if (prevManifest && prevManifest.user !== user) throw new Error('Unexpected archive owner')
    if (this.native) await this.ensureDshCookieForControl(entry)
    let allowSchedule = Boolean(this.native)
    if (allowSchedule && this.governance) {
      const eff = await this.governance.resolveEffectivePolicy(user, entry.profile).catch(() => null)
      if (eff) allowSchedule = eff.scheduleEnabled
    }
    const nextWakeAt = allowSchedule ? await nextAlarm(entry) : undefined
    if (mode !== 'live' && this.native && reason !== 'shutdown') {
      if ((nextWakeAt != null && nextWakeAt <= this.clock() + this.native.earlyMs) ||
          (await hasNativeWork(entry)) || this.pins.has(wsId)) {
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
    if (entry.run && fp.oversizedFiles?.length) {
      entry.run.skippedLargeFiles = Math.max(entry.run.skippedLargeFiles, fp.oversizedFiles.length)
    }
    // A paused VM can expire later without another sync. Keep the live copy on incomplete backup.
    if (mode !== 'live' && entry.run?.row.backupEnabled && entry.run.skippedLargeFiles > 0) {
      throw Error('workspace-backup-incomplete-large-files')
    }
    const updatedAt = this.clock()
    const profilePersist = entry.profile ? entry.profile.profilePersist : (entry.handle.profilePersist ?? true)
    const result = await buildCheckpoint({
      storage: this.storage, control: this.control, handle: entry.handle, restic: this.restic,
      checkpoint: entry.checkpoint, fp, reason, prevManifest, nextWakeAt, updatedAt,
      policy: entry.run?.row, profilePersist, guestSnapshot,
    })
    if (!result) {
      this.emit(wsId, 'sync-skipped', `rev=${prevManifest!.revision}`)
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
    this.emit(wsId, 'sync-ok', detail)

    if (this.observers.length) {
      const idx = await this.storage.getJson<UserIndex>(manifest.indexBlob.key).catch(() => null)
      await this.notify('onSynced', {
        user, workspaceId: wsId, projectName: entry.run?.row.name, manifest, index: idx,
        guestSnapshot, oversizedSkippedCount: fp.oversizedFiles?.length ?? 0,
        nextWakeAt: nextWakeAt ?? null, syncedAt: updatedAt,
      })
    }
    return manifest
  }

  async sync(user: string, reason: SyncReason = 'manual', workspaceId = user): Promise<UserManifest | null> {
    await this.assertOwnedWorkspace(user, workspaceId)
    return this.withUserLock(workspaceId, async () => {
      return this.withTransitionLock(workspaceId, async (owner) => {
        const entry = await this.ensureAttachedRunning(user, workspaceId, owner, { bumpEpoch: false })
        if (!entry) return this.storage.getJson<UserManifest>(userManifestKey(user, workspaceId))
        if (entry.pendingDestroy) return entry.pendingDestroy.manifest
        if (entry.paused) return entry.paused.manifest
        try {
          return await this.syncEntry(entry, reason, 'live', owner)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          entry.syncError = msg
          entry.syncFailures++
          entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
          this.emit(workspaceId, 'sync-error', msg.slice(0, 200))
          throw err
        }
      })
    })
  }

  async sleep(
    user: string,
    reason: SyncReason = 'sleep',
    command?: { id: string; action: 'pause' | 'destroy' | 'turn' | 'expire' },
    workspaceId = user,
  ): Promise<UserManifest | null> {
    if (reason !== 'shutdown') await this.assertOwnedWorkspace(user, workspaceId)
    return this.withUserLock(workspaceId, async () => {
      const manifestKey = userManifestKey(user, workspaceId)
      const existingBeforeLock = this.entries.get(workspaceId)
      if (reason === 'shutdown' && existingBeforeLock &&
          (existingBeforeLock.paused?.durable || (!existingBeforeLock.paused && existingBeforeLock.liveHandoff))) {
        try {
          if (existingBeforeLock.paused) return existingBeforeLock.paused.manifest
          return await this.withTransitionLock(workspaceId, async (owner) => {
            const attached = await this.ensureAttachedRunning(user, workspaceId, owner, { bumpEpoch: false })
            return attached ? await this.syncEntry(attached, reason, 'live', owner) : null
          })
        } catch {
          this.emit(workspaceId, 'sync-error', 'shutdown-checkpoint-failed')
          return null
        } finally {
          this.detachLocalEntry(workspaceId, existingBeforeLock)
        }
      }

      return this.withTransitionLock(workspaceId, async (owner) => {
        const entry = await this.ensureAttachedRunning(user, workspaceId, owner, { expectedId: command?.id, bumpEpoch: false })
        if (!entry && command?.action === 'destroy' && command.id) {
          return this.discardDetachedLocked(user, workspaceId, { id: command.id }, owner)
        }
        if (command && (!entry || entry.handle.id !== command.id)) throw new TaskBusy()
        if (command?.action === 'turn' && !entry?.run?.row.ephemeral) return null
        if (command?.action === 'expire' && !entry?.paused) return null
        if (this.workspaces && reason === 'logout') return entry?.paused?.manifest ?? null
        if (!entry && reason === 'logout' && this.runtime.discardPaused && this.native && owner) {
          const manifest = await this.storage.getJson<UserManifest>(manifestKey)
          await owner.check()
          if (manifest && !this.pins.has(workspaceId) && !this.getUserSessionState(user).activeCount) {
            await this.runtime.discardPaused(workspaceId, manifest, false, user)
          }
          return manifest
        }
        if (!entry) return this.storage.getJson<UserManifest>(manifestKey)

        const explicit = command?.action === 'pause' || command?.action === 'destroy'
        if (this.pins.has(workspaceId) || (explicit && entry.wsConnections > 0) ||
            (command?.action === 'pause' && entry.pendingDestroy) ||
            (!command && reason !== 'shutdown' && entry.protectUntil > this.clock())) throw new TaskBusy()
        await entry.renewing
        if (this.entries.get(workspaceId) !== entry) return this.storage.getJson<UserManifest>(manifestKey)
        if (entry.pendingDestroy) return this.finishDestroy(entry, entry.pendingDestroy.manifest, owner)
        if (entry.paused) {
          const { manifest } = entry.paused
          if (reason === 'shutdown' || reason === 'logout' || command?.action === 'destroy' || command?.action === 'expire') {
            return this.finishDestroy(entry, manifest, owner)
          }
          return manifest
        }
        const wantsPause = command ? command.action === 'pause'
          : (reason === 'sleep' || reason === 'idle') && (!entry.run || entry.run.row.idlePolicy === 'pause')
        const pause = wantsPause && this.runtime.connect ? this.runtime.pause?.bind(this.runtime) : undefined
        if (wantsPause && !pause && (command || entry.run)) throw new TaskBusy()

        let manifest: UserManifest | null
        try {
          if (pause) entry.state = 'syncing'
          manifest = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop', owner)
          if (pause && (this.pins.has(workspaceId) || (this.native && await hasNativeWork(entry)))) throw new TaskBusy()
        } catch (err) {
          if (pause) entry.state = 'running'
          if (err instanceof TaskBusy) throw err
          const msg = err instanceof Error ? err.message : String(err)
          entry.syncError = msg
          entry.syncFailures++
          entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
          this.emit(workspaceId, 'sync-error', `abort-destroy: ${msg.slice(0, 160)}`)
          await owner?.check()
          await this.runtime.extend(entry.handle).catch(() => {})
          if (entry.state === 'running') throw err
          try {
            const restarted = await this.control.startDshAndWait(entry.handle)
            if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
            entry.webCookies = new WeakMap()
            await this.router.bindDsh(entry, this.activeGrant?.(user), restarted.launchPath)
            await this.markRunning(entry, owner)
          } catch (restartErr) {
            entry.state = 'error'
            entry.lastError = restartErr instanceof Error ? restartErr.message : String(restartErr)
          }
          throw err
        }

        await this.invalidateRoute(workspaceId)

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
              await this.router.publishRouteCache(workspaceId, entry)
            } else {
              entry.paused = { manifest, checkedAt: this.clock() }
              entry.state = 'error'
              entry.lastError = 'pause-unconfirmed'
              this.emit(workspaceId, 'error', entry.lastError)
            }
            throw err
          }
          entry.paused ??= { manifest, checkedAt: this.clock() }
          entry.state = 'paused'
          await entry.run?.paused()
          const nowPaused = this.clock()
          const runtimeSec = Math.max(0, Math.round((nowPaused - entry.runningSince) / 1000))
          this.emit(workspaceId, 'sandbox-paused', entry.handle.id, { pause: nowPaused - started })
          await this.notify('onPaused', { user, workspaceId, at: nowPaused, runtimeSec })
          return manifest
        }

        const beforeDestroy = this.clock()
        const runtimeSec = entry.paused ? 0 : Math.max(0, Math.round((beforeDestroy - entry.runningSince) / 1000))
        await this.finishDestroy(entry, manifest, owner)
        this.emit(workspaceId, 'sleep', `${reason} rev=${manifest?.revision ?? 0}`)
        await this.notify('onStopped', { user, workspaceId, reason, at: beforeDestroy, runtimeSec })
        return manifest
      })
    })
  }

  private async finishDestroy(entry: ActiveEntry, manifest: UserManifest | null, owner?: Ownership) {
    const wsId = entry.workspaceId
    if (entry.paused && this.workspaces) {
      if (!owner || !entry.run) throw new TaskBusy()
      if (!this.matchesPause(entry, await this.workspaces.get(wsId))) {
        this.detachLocalEntry(wsId, entry)
        return null
      }
      entry.run.row = await this.workspaces.claim(wsId, owner.holder, undefined, {
        bumpEpoch: false, ownerSub: entry.handle.user,
      })
    }
    entry.pendingDestroy = { manifest }
    await this.invalidateRoute(wsId)
    try {
      await owner?.check()
      if (entry.paused?.durable && this.workspaces && this.runtime.discardPaused) {
        await this.runtime.discardPaused(wsId, entry.paused.manifest, true, entry.handle.user)
        this.runtime.detach?.(entry.handle)
      } else {
        await this.runtime.destroy(entry.handle)
      }
    } catch (error) {
      entry.state = 'error'
      entry.lastError = 'destroy-unconfirmed'
      entry.retryAfter = this.clock() + 5000
      this.emit(wsId, 'error', entry.lastError)
      throw error
    }
    await this.forget(wsId, entry)
    return manifest
  }

  private async forget(wsId: string, entry: ActiveEntry, reason = 'destroyed') {
    this.entries.delete(wsId)
    await this.invalidateRoute(wsId)
    this.onSandboxDestroyed?.(entry.handle)
    await entry.run?.end(reason)
    if (reason === 'lost') {
      await this.notify('onStopped', {
        user: entry.handle.user, workspaceId: wsId, reason: 'lost', at: this.clock(), runtimeSec: 0,
      })
    }
  }

  private async discardDetachedLocked(
    user: string,
    workspaceId: string,
    target: { id: string } | { pause: Workspace },
    owner?: Ownership,
  ) {
    if (!this.workspaces || !this.native || !owner || !this.runtime.discardPaused || this.pins.has(workspaceId)) throw new TaskBusy()
    const row = await this.workspaces.get(workspaceId)
    if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.sandboxId) throw new TaskBusy()
    if ('id' in target) {
      if (target.id !== row.sandboxId) throw new TaskBusy()
    } else {
      const { pause } = target
      if (pause.sandboxId !== row.sandboxId || pause.leaseEpoch !== row.leaseEpoch || pause.pausedAt !== row.pausedAt) return null
      const timing = await this.effectiveTiming(user, row)
      if (!pauseExpired(row, this.clock(), timing.pauseRetentionMs)) return null
    }
    const manifest = await this.storage.getJson<UserManifest>(userManifestKey(user, workspaceId))
    if (!manifest || manifest.user !== user || manifest.sandboxId !== row.sandboxId) throw new TaskBusy()
    const current = await this.workspaces.claim(workspaceId, owner.holder, undefined, { bumpEpoch: false, ownerSub: user })
    if (current.state !== 'paused' || current.sandboxId !== row.sandboxId || this.pins.has(workspaceId)) throw new TaskBusy()
    if ('pause' in target && (current.leaseEpoch !== row.leaseEpoch || current.pausedAt !== row.pausedAt ||
        !current.backupEnabled || current.lastSnapshotId !== row.lastSnapshotId)) throw new TaskBusy()
    await owner.check()
    await this.runtime.discardPaused(workspaceId, manifest, true, user)
    await this.workspaces.update(workspaceId, current.leaseEpoch, { state: 'terminated' })
    await this.workspaces.release(workspaceId, current.leaseEpoch, 'destroyed')
    await this.invalidateRoute(workspaceId)
    await this.notify('onStopped', { user, workspaceId, reason: 'expired', at: this.clock(), runtimeSec: 0 })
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
    await Promise.allSettled(items.map(([wsId, entry]) => this.sleep(entry.handle.user, 'shutdown', undefined, wsId)))
  }
}
