import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import type { Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GatewayCache } from '../storage/redis.js'
import type { SyncReason } from '../storage/types.js'
import { pauseExpired, REDIS_ACTIVITY_GRACE_MS } from './governance-loop.js'
import type { SandboxPolicy } from './lifecycle-policy.js'
import type {
  AccountPoolOptions,
  ActiveEntry,
  LifecycleEvent,
  PoolLifecycleObserver,
  SleepCommand,
  SyncSummary,
} from './pool-types.js'
import type { SandboxRouteCoordinator } from './route-cache.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'
import { logError } from '../server/log.js'

type EffectiveTiming = {
  timeoutSeconds: number
  idleMs: number | null
  pauseRetentionMs: number | null
  idlePolicy: SandboxPolicy['idlePolicy']
}

type NonIdleSleepCommand = { id: string; action: 'pause' | 'destroy' | 'expire' }

type NotifyFn = <K extends keyof PoolLifecycleObserver>(
  hook: K,
  payload: Parameters<NonNullable<PoolLifecycleObserver[K]>>[0],
) => Promise<void>

export interface SleepCoordinatorDeps {
  entries: Map<string, ActiveEntry>
  pins: Map<string, number>
  isPinned: (sandboxId: string, includeWs?: boolean) => Promise<boolean>
  hasLocalWs: (sandboxId: string) => boolean
  sandboxes: Sandboxes
  governance?: UserGovernanceStore
  cache?: GatewayCache
  native?: NativePolicy
  runtime: SandboxRuntime
  control: GuestControl
  router: SandboxRouteCoordinator
  clock: () => number
  activeGrant?: AccountPoolOptions['activeGrant']
  onSandboxDestroyed?: (handle: SandboxHandle) => void
  emit: (key: string, type: LifecycleEvent['type'], detail?: string, elapsedMs?: Record<string, number>) => void
  hasObservers: () => boolean
  notify: NotifyFn
  assertOwnedSandbox: (user: string, sandboxId: string) => Promise<SandboxRecord | null>
  effectiveTiming: (user: string, row?: SandboxRecord) => Promise<EffectiveTiming>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner: Ownership) => Promise<T>) => Promise<T>
  ensureAttachedRunning: (
    user: string,
    sandboxId: string,
    owner: Ownership,
    opts: { expectedId?: string; bumpEpoch: boolean },
  ) => Promise<ActiveEntry | null>
  markRunning: (entry: ActiveEntry, owner: Ownership) => Promise<void>
  detachLocalEntry: (key: string, entry: ActiveEntry) => void
  matchesPause: (entry: Pick<ActiveEntry, 'run' | 'handle'>, current: SandboxRecord | null) => boolean
  sharedActivityAt: (row: SandboxRecord, redisActive?: number | null) => number
}

/**
 * Owns the downward sandbox lifecycle: Restic snapshot sync, idle/sleep/evict policy
 * evaluation, pause transition, graceful shutdown handoff, destroy, and detached discard.
 */
export class SandboxSleepCoordinator {
  constructor(private readonly deps: SleepCoordinatorDeps) {}

  async syncEntry(
    entry: ActiveEntry,
    reason: SyncReason,
    mode: 'live' | 'pause' | 'stop',
    owner: Ownership,
    grant?: WebGrant,
  ): Promise<SyncSummary> {
    const user = entry.handle.user
    const sandboxId = entry.sandboxId
    entry.lastSyncAttemptAt = this.deps.clock()

    await owner.check()
    if (this.deps.native && !entry.dshCookie) {
      await this.deps.router.bindDsh(entry, grant ?? await this.deps.activeGrant?.(user))
    }

    const nextWakeAt = (await this.resolveNextWakeAt(user, entry)) ?? null
    if (mode !== 'live' && this.deps.native && reason !== 'shutdown') {
      if ((nextWakeAt != null && nextWakeAt <= this.deps.clock() + this.deps.native.earlyMs) ||
          (await hasNativeWork(entry)) || await this.deps.isPinned(sandboxId)) {
        throw new TaskBusy()
      }
    }
    if (mode === 'stop') {
      entry.state = 'syncing'
      await this.deps.control.stopDsh(entry.handle)
      entry.liveHandoff = false
    }

    const now = this.deps.clock()
    const snap = await entry.run.snapshot(entry.handle, reason === 'periodic', now)
    const snapshotId = snap.snapshotId
    const skippedLargeFiles = snap.skippedLargeFiles
    if (mode !== 'live' && entry.run.row.backupEnabled && skippedLargeFiles > 0) {
      throw Error('sandbox-backup-incomplete-large-files')
    }

    await owner.setAlarm(nextWakeAt)
    const isLocalSave = snap.kind === 'disabled' && this.deps.runtime.provider === 'local'
    const created = snap.kind === 'created' || isLocalSave
    const reused = snap.kind === 'reused'
    const syncedAt = isLocalSave ? now : snap.syncedAt

    if (created) {
      entry.lastConfirmedSnapshotId = snapshotId
      entry.lastSyncedAt = syncedAt
      entry.lastSyncReason = reason
      entry.syncError = null
      entry.syncFailures = 0
      entry.retryAfter = 0
      this.deps.emit(sandboxId, 'sync-ok', snapshotId ? `snap=${snapshotId}` : 'local')
    } else if (reused) {
      if (snapshotId && snapshotId !== entry.lastConfirmedSnapshotId) {
        entry.lastConfirmedSnapshotId = snapshotId
        entry.syncError = null
        entry.syncFailures = 0
      }
      entry.lastSyncedAt = syncedAt ?? entry.lastSyncedAt
      this.deps.emit(sandboxId, 'sync-skipped', snapshotId ? `reused=${snapshotId}` : 'reused')
    } else {
      this.deps.emit(sandboxId, 'sync-skipped', 'backup-disabled')
    }

    if (this.deps.hasObservers() && created) {
      await this.deps.notify('onSynced', {
        user, sandboxId, snapshotId, created: true,
        oversizedSkippedCount: skippedLargeFiles,
        nextWakeAt, syncedAt,
      })
    }
    return {
      sandboxId,
      backupEnabled: entry.run.row.backupEnabled,
      reused,
      snapshotId,
      skippedLargeFiles,
      nextWakeAt,
      reason,
      syncedAt,
    }
  }

  async sync(user: string, reason: SyncReason = 'manual', sandboxId = user, grant?: WebGrant): Promise<SyncSummary | null> {
    await this.deps.assertOwnedSandbox(user, sandboxId)
    return this.deps.withUserLock(sandboxId, async () => {
      return this.deps.withTransitionLock(sandboxId, async (owner) => {
        const entry = await this.deps.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
        if (!entry || entry.pendingDestroy || entry.paused) return null
        try {
          return await this.syncEntry(entry, reason, 'live', owner, grant)
        } catch (err) {
          this.recordSyncFailure(entry, sandboxId, err)
          throw err
        }
      })
    })
  }

  async sleep(
    user: string,
    reason: SyncReason = 'sleep',
    target?: SleepCommand,
    sandboxId = user,
  ): Promise<SyncSummary | null> {
    const command = target?.action === 'idle' ? undefined : target
    const expiring = command?.action === 'expire' ? this.deps.entries.get(sandboxId)?.paused : undefined
    if (reason !== 'shutdown') await this.deps.assertOwnedSandbox(user, sandboxId)

    return this.deps.withUserLock(sandboxId, async () => {
      const existingBeforeLock = this.deps.entries.get(sandboxId)
      const remoteHandoffCapable = Boolean(this.deps.runtime.rejoin && this.deps.runtime.detach)
      if (reason === 'shutdown' && existingBeforeLock &&
          (existingBeforeLock.paused?.durable ||
            (!existingBeforeLock.paused && existingBeforeLock.liveHandoff) ||
            (remoteHandoffCapable && (Boolean(existingBeforeLock.paused) || !existingBeforeLock.run.row.backupEnabled)))) {
        return this.handleShutdownHandoff(user, sandboxId, existingBeforeLock, reason)
      }

      return this.deps.withTransitionLock(sandboxId, async (owner) => {
        if (command?.action === 'expire') {
          return this.handleExpireSleep(user, sandboxId, command.id, expiring, owner)
        }
        return this.sleepLocked(user, reason, target, command, sandboxId, owner)
      })
    })
  }

  async finishDestroy(entry: ActiveEntry, owner: Ownership): Promise<void> {
    const sandboxId = entry.sandboxId
    if (entry.paused) {
      if (!this.deps.matchesPause(entry, await this.deps.sandboxes.get(sandboxId))) {
        this.deps.detachLocalEntry(sandboxId, entry)
        return
      }
      entry.run.row = await this.deps.sandboxes.claim(sandboxId, owner.holder, {
        bumpEpoch: false, ownerSub: entry.handle.user,
      })
    } else if (entry.pendingDestroy) {
      if (!entry.pendingDestroy.holder) throw new TaskBusy()
      const row = await this.deps.sandboxes.reclaimDestroy(entry.run.row, entry.pendingDestroy.holder, owner.holder)
      if (!row) {
        await owner.check()
        this.deps.detachLocalEntry(sandboxId, entry)
        return
      }
      entry.run.row = row
    }

    entry.pendingDestroy = { holder: owner.holder }
    await this.deps.router.invalidateRoute(sandboxId)
    try {
      await owner.check()
      if (entry.paused?.durable && this.deps.runtime.discardPaused) {
        await this.deps.runtime.discardPaused(entry.run.row)
        this.deps.runtime.detach?.(entry.handle)
      } else {
        await this.deps.runtime.destroy(entry.handle)
      }
    } catch (error) {
      entry.state = 'error'
      entry.lastError = 'destroy-unconfirmed'
      entry.retryAfter = this.deps.clock() + 5000
      this.deps.emit(sandboxId, 'error', entry.lastError)
      throw error
    }
    await this.forget(sandboxId, entry)
  }

  async forget(sandboxId: string, entry: ActiveEntry, reason = 'destroyed'): Promise<void> {
    this.deps.entries.delete(sandboxId)
    await this.deps.router.invalidateRoute(sandboxId)
    this.deps.onSandboxDestroyed?.(entry.handle)
    await entry.run.end(reason)
    if (reason === 'lost') {
      await this.deps.notify('onStopped', {
        user: entry.handle.user, sandboxId, reason: 'lost', at: this.deps.clock(), runtimeSec: 0,
      })
    }
  }

  async discardDetachedLocked(
    user: string,
    sandboxId: string,
    target: { id: string } | { pause: SandboxRecord },
    owner: Ownership,
  ): Promise<boolean> {
    const { sandboxes, runtime } = this.deps
    if (!runtime.discardPaused || await this.deps.isPinned(sandboxId)) throw new TaskBusy()
    const row = await sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.cubeSandboxId) throw new TaskBusy()
    if ('id' in target) {
      if (target.id !== row.cubeSandboxId) throw new TaskBusy()
    } else {
      const { pause } = target
      if (pause.cubeSandboxId !== row.cubeSandboxId || pause.leaseEpoch !== row.leaseEpoch || pause.pausedAt !== row.pausedAt) return false
      const timing = await this.deps.effectiveTiming(user, row)
      if (!pauseExpired(row, this.deps.clock(), timing.pauseRetentionMs)) return false
    }
    const current = await sandboxes.claim(sandboxId, owner.holder, { bumpEpoch: false, ownerSub: user })
    if (current.state !== 'paused' || current.cubeSandboxId !== row.cubeSandboxId || await this.deps.isPinned(sandboxId)) throw new TaskBusy()
    if ('pause' in target && (current.leaseEpoch !== row.leaseEpoch || current.pausedAt !== row.pausedAt ||
        !current.backupEnabled || current.lastSnapshotId !== row.lastSnapshotId)) throw new TaskBusy()
    await owner.check()
    await runtime.discardPaused(current)
    await sandboxes.update(sandboxId, current.leaseEpoch, { state: 'terminated' })
    await sandboxes.release(sandboxId, current.leaseEpoch, 'destroyed')
    await this.deps.router.invalidateRoute(sandboxId)
    await this.deps.notify('onStopped', { user, sandboxId, reason: 'expired', at: this.deps.clock(), runtimeSec: 0 })
    return true
  }

  private async resolveNextWakeAt(user: string, entry: ActiveEntry): Promise<number | null | undefined> {
    if (!this.deps.native) return undefined
    let allowSchedule = true
    if (this.deps.governance) {
      const eff = await this.deps.governance.resolveEffectivePolicy(user, entry.profile).catch(() => null)
      if (eff) allowSchedule = eff.scheduleEnabled
    }
    return allowSchedule ? await nextAlarm(entry) : undefined
  }

  private recordSyncFailure(entry: ActiveEntry, sandboxId: string, err: unknown, prefix = ''): void {
    const msg = err instanceof Error ? err.message : String(err)
    entry.syncError = msg
    entry.syncFailures++
    entry.retryAfter = this.deps.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
    this.deps.emit(sandboxId, 'sync-error', prefix ? `${prefix}${msg.slice(0, 160)}` : msg.slice(0, 200))
    if (this.deps.hasObservers()) {
      void this.deps.notify('onError', {
        user: entry.handle.user,
        sandboxId,
        error: `backup-sync-failed: ${msg.slice(0, 140)}`,
        at: this.deps.clock(),
      }).catch(() => {})
    }
  }

  private async checkIdleReady(user: string, row: SandboxRecord): Promise<EffectiveTiming> {
    const timing = await this.deps.effectiveTiming(user, row)
    let redisActive: number | null = null
    let redisUnavailable = false
    if (this.deps.cache) {
      try { redisActive = await this.deps.cache.getActivity(row.sandboxId, 'throw') }
      catch { redisUnavailable = true }
    }
    const active = this.deps.sharedActivityAt(row, redisActive)
    const graceMs = redisUnavailable ? REDIS_ACTIVITY_GRACE_MS : 0
    if (timing.idleMs == null || this.deps.clock() - active < timing.idleMs + graceMs) throw new TaskBusy()
    return timing
  }

  private async handleShutdownHandoff(
    user: string,
    sandboxId: string,
    existing: ActiveEntry,
    reason: SyncReason,
  ): Promise<SyncSummary | null> {
    try {
      if (existing.paused) return null
      return await this.deps.withTransitionLock(sandboxId, async (owner) => {
        const attached = await this.deps.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
        return attached ? await this.syncEntry(attached, reason, 'live', owner) : null
      })
    } catch (err) {
      logError('SHUTDOWN_CHECKPOINT_FAILED', { user, sandboxId }, err)
      this.deps.emit(sandboxId, 'sync-error', 'shutdown-checkpoint-failed')
      await this.deps.notify('onError', {
        user,
        sandboxId,
        error: 'shutdown-checkpoint-failed',
        at: this.deps.clock(),
      }).catch(() => {})
      return null
    } finally {
      this.deps.detachLocalEntry(sandboxId, existing)
    }
  }

  private async handleExpireSleep(
    user: string,
    sandboxId: string,
    expectedId: string,
    expiring: ActiveEntry['paused'],
    owner: Ownership,
  ): Promise<SyncSummary | null> {
    const paused = this.deps.entries.get(sandboxId)
    if (!paused?.paused || paused.paused !== expiring || paused.handle.id !== expectedId || await this.deps.isPinned(sandboxId)) {
      return null
    }
    const timing = await this.deps.effectiveTiming(user, paused.run.row)
    if (!pauseExpired(paused.run.row, this.deps.clock(), timing.pauseRetentionMs)) return null
    await this.finishDestroy(paused, owner)
    return null
  }

  private async sleepLocked(
    user: string,
    reason: SyncReason,
    target: SleepCommand | undefined,
    command: NonIdleSleepCommand | undefined,
    sandboxId: string,
    owner: Ownership,
  ): Promise<SyncSummary | null> {
    if (await this.deps.isPinned(sandboxId, command?.action === 'pause' || command?.action === 'destroy')) throw new TaskBusy()

    const wasLocal = this.deps.entries.has(sandboxId)
    if (!wasLocal && target?.action === 'idle') {
      const current = await this.deps.sandboxes.get(sandboxId)
      if (!current || current.ownerSub !== user || current.state !== 'running' ||
          current.cubeSandboxId !== target.id || current.leaseEpoch !== target.epoch) throw new TaskBusy()
      await this.checkIdleReady(user, current)
    }

    const entry = await this.deps.ensureAttachedRunning(user, sandboxId, owner, { expectedId: target?.id, bumpEpoch: false })
    const abortAttached = (): never => {
      if (!wasLocal && entry && this.deps.entries.get(sandboxId) === entry) this.deps.detachLocalEntry(sandboxId, entry)
      throw new TaskBusy()
    }

    if (!entry && command?.action === 'destroy' && command.id) {
      await this.discardDetachedLocked(user, sandboxId, { id: command.id }, owner)
      return null
    }
    if (target && (!entry || entry.handle.id !== target.id)) abortAttached()
    if (target?.action === 'idle' && entry?.run.row.leaseEpoch !== target.epoch) abortAttached()
    if (!entry) return null

    const explicit = command?.action === 'pause' || command?.action === 'destroy'
    if (await this.deps.isPinned(sandboxId, explicit) ||
        (explicit && (entry.wsConnections > 0 || this.deps.hasLocalWs(sandboxId))) ||
        (command?.action === 'pause' && entry.pendingDestroy) ||
        (!command && reason !== 'shutdown' && entry.protectUntil > this.deps.clock())) abortAttached()

    await entry.renewing
    if (this.deps.entries.get(sandboxId) !== entry) return null
    if (entry.pendingDestroy) {
      await this.finishDestroy(entry, owner)
      return null
    }
    if (entry.paused) {
      if (command?.action === 'destroy') {
        await this.finishDestroy(entry, owner)
      } else if (reason === 'shutdown') {
        const keepOnShutdown = entry.paused.durable ||
          Boolean(this.deps.runtime.rejoin && this.deps.runtime.detach) ||
          !entry.run.row.backupEnabled
        if (keepOnShutdown) this.deps.detachLocalEntry(sandboxId, entry)
        else await this.finishDestroy(entry, owner)
      }
      return null
    }

    const pause = await this.resolvePauseFn(user, entry, reason, command, abortAttached)
    if (reason === 'shutdown' && !command && !pause &&
        this.deps.runtime.rejoin && this.deps.runtime.detach && !entry.run.row.backupEnabled) {
      this.deps.detachLocalEntry(sandboxId, entry)
      return null
    }

    // Unified Dekker fence for BOTH pause and kill: publish 'pausing' and clear route cache
    // BEFORE reading schedules, checking active work, or running the final snapshot.
    await entry.run.pausing()
    try {
      await this.deps.router.invalidateRoute(sandboxId)
      if (await this.deps.isPinned(sandboxId, explicit) ||
          (explicit && (entry.wsConnections > 0 || this.deps.hasLocalWs(sandboxId)))) {
        abortAttached()
      }
    } catch (err) {
      await entry.run.revertPausing().catch(() => {})
      entry.state = 'running'
      await this.deps.router.publishRouteCache(sandboxId, entry).catch(() => {})
      throw err
    }

    const summary = await this.syncBeforeSleep(user, entry, reason, pause, owner, explicit)
    if (pause) return this.executePause(user, entry, summary, pause, owner, explicit)

    const beforeDestroy = this.deps.clock()
    const runtimeSec = entry.paused ? 0 : Math.max(0, Math.round((beforeDestroy - entry.runningSince) / 1000))
    await this.finishDestroy(entry, owner)
    this.deps.emit(sandboxId, 'sleep', `${reason}${summary.snapshotId ? ` snap=${summary.snapshotId}` : ''}`)
    await this.deps.notify('onStopped', { user, sandboxId, reason, at: beforeDestroy, runtimeSec })
    return summary
  }

  private async resolvePauseFn(
    user: string,
    entry: ActiveEntry,
    reason: SyncReason,
    command: NonIdleSleepCommand | undefined,
    abortAttached: () => never,
  ): Promise<((handle: SandboxHandle) => Promise<boolean>) | undefined> {
    let idlePolicy = entry.run.row.idlePolicy
    if (reason === 'sleep' && !entry.run.row.backupEnabled) {
      idlePolicy = 'pause'
    }
    if (reason === 'idle' && command?.action === 'pause') {
      const effectivePolicy = this.deps.governance
        ? (await this.deps.effectiveTiming(user, entry.run.row)).idlePolicy
        : entry.run.row.idlePolicy
      if (effectivePolicy !== 'pause') abortAttached()
    }
    if (!command && reason === 'idle') {
      let timing: EffectiveTiming
      try {
        timing = await this.checkIdleReady(user, entry.run.row)
      } catch (err) {
        if (err instanceof TaskBusy) abortAttached()
        throw err
      }
      idlePolicy = timing.idlePolicy
    }
    const wantsPause = command
      ? command.action === 'pause'
      : (reason === 'sleep' || reason === 'idle') && idlePolicy === 'pause'
    const pause = wantsPause && this.deps.runtime.connect
      ? this.deps.runtime.pause?.bind(this.deps.runtime)
      : undefined
    if (wantsPause && !pause && (command || this.deps.runtime.provider !== 'local')) abortAttached()
    return pause
  }

  private async syncBeforeSleep(
    user: string,
    entry: ActiveEntry,
    reason: SyncReason,
    pause: ((handle: SandboxHandle) => Promise<boolean>) | undefined,
    owner: Ownership,
    explicit: boolean,
  ): Promise<SyncSummary> {
    const sandboxId = entry.sandboxId
    const restoreLive = async () => {
      await entry.run.revertPausing().catch(() => {})
      entry.state = 'running'
      await this.deps.router.publishRouteCache(sandboxId, entry).catch(() => {})
    }
    try {
      if (pause) entry.state = 'syncing'
      const summary = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop', owner)
      if (pause && (await this.deps.isPinned(sandboxId, explicit) ||
          (explicit && (entry.wsConnections > 0 || this.deps.hasLocalWs(sandboxId))) ||
          (this.deps.native && await hasNativeWork(entry)))) {
        throw new TaskBusy()
      }
      return summary
    } catch (err) {
      const dshStopped = !pause && entry.state === 'syncing'
      if (!dshStopped) await restoreLive()
      if (err instanceof TaskBusy) throw err
      this.recordSyncFailure(entry, sandboxId, err, 'abort-destroy: ')
      await owner.check()
      await this.deps.runtime.extend(entry.handle).catch(() => {})
      if (!dshStopped) throw err
      try {
        const restarted = await this.deps.control.startDshAndWait(entry.handle)
        if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
        entry.dshPid = restarted.dshPid
        entry.webCookies = new WeakMap()
        await this.deps.router.bindDsh(entry, await this.deps.activeGrant?.(user), restarted.launchPath)
        await this.deps.markRunning(entry, owner)
      } catch (restartErr) {
        entry.state = 'error'
        entry.lastError = restartErr instanceof Error ? restartErr.message : String(restartErr)
      }
      throw err
    }
  }

  private async executePause(
    user: string,
    entry: ActiveEntry,
    summary: SyncSummary,
    pause: (handle: SandboxHandle) => Promise<boolean>,
    owner: Ownership,
    explicit: boolean,
  ): Promise<SyncSummary> {
    const sandboxId = entry.sandboxId
    const started = this.deps.clock()
    let pauseAttempted = false
    let pauseConfirmed = false
    try {
      if (await this.deps.isPinned(sandboxId, explicit) ||
          (explicit && (entry.wsConnections > 0 || this.deps.hasLocalWs(sandboxId))) ||
          (this.deps.native && await hasNativeWork(entry))) {
        throw new TaskBusy()
      }
      pauseAttempted = true
      if (!await pause(entry.handle)) throw new TaskBusy()
      pauseConfirmed = true
      await owner.check()
    } catch (err) {
      if (err instanceof TaskBusy || !pauseAttempted) {
        await entry.run.revertPausing().catch(() => {})
        entry.state = 'running'
        await this.deps.router.publishRouteCache(sandboxId, entry).catch(() => {})
        if (!(err instanceof TaskBusy)) {
          logError('SANDBOX_PAUSE_PRECHECK_FAILED', { user, sandboxId }, err)
          this.deps.emit(sandboxId, 'error', 'pause-aborted')
        }
      } else {
        const durable = Boolean(this.deps.runtime.rejoin && this.deps.runtime.detach)
        entry.paused = { checkedAt: this.deps.clock(), nextWakeAt: summary.nextWakeAt, durable }
        entry.state = 'error'
        entry.lastError = 'pause-unconfirmed'
        if (pauseConfirmed) {
          await entry.run.paused().catch(() => {})
        }
        logError('SANDBOX_PAUSE_FAILED', { user, sandboxId, pauseConfirmed }, err)
        this.deps.emit(sandboxId, 'error', entry.lastError)
        await this.deps.notify('onError', {
          user,
          sandboxId,
          state: pauseConfirmed ? 'paused' : undefined,
          error: entry.lastError,
          at: this.deps.clock(),
        }).catch(() => {})
      }
      throw err
    }
    const nowPaused = this.deps.clock()
    const durable = Boolean(this.deps.runtime.rejoin && this.deps.runtime.detach && entry.liveHandoff)
    entry.paused = { checkedAt: nowPaused, nextWakeAt: summary.nextWakeAt, durable }
    entry.state = 'paused'
    await entry.run.paused()
    const runtimeSec = Math.max(0, Math.round((nowPaused - entry.runningSince) / 1000))
    this.deps.emit(sandboxId, 'sandbox-paused', sandboxId, { pause: nowPaused - started })
    await this.deps.notify('onPaused', { user, sandboxId, at: nowPaused, runtimeSec })
    return summary
  }
}
