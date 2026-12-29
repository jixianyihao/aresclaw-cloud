import { matchesInstance } from './instance-compat.js'
import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import type { Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GatewayCache } from '../storage/redis.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import { userArchiveRoot } from '../storage/user-state.js'
import { buildCheckpoint } from './checkpoint.js'
import { pauseExpired, REDIS_ACTIVITY_GRACE_MS } from './governance-loop.js'
import type { SandboxPolicy } from './lifecycle-policy.js'
import type {
  AccountPoolOptions,
  ActiveEntry,
  LifecycleEvent,
  PoolLifecycleObserver,
  SleepCommand,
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

type NonIdleSleepCommand = { id: string; action: 'pause' | 'destroy' | 'expire' | 'turn' }

type NotifyFn = <K extends keyof PoolLifecycleObserver>(
  hook: K,
  payload: Parameters<NonNullable<PoolLifecycleObserver[K]>>[0],
) => Promise<void>

export interface SleepCoordinatorDeps {
  entries: Map<string, ActiveEntry>
  pins: Map<string, number>
  isPinned: (sandboxId: string) => Promise<boolean>
  sandboxes?: Sandboxes
  governance?: UserGovernanceStore
  cache?: GatewayCache
  native?: NativePolicy
  runtime: SandboxRuntime
  storage: StorageBackend
  control: GuestControl
  router: SandboxRouteCoordinator
  clock: () => number
  getUserSessionState: AccountPoolOptions['getUserSessionState']
  activeGrant?: AccountPoolOptions['activeGrant']
  onSandboxDestroyed?: (handle: SandboxHandle) => void
  emit: (key: string, type: LifecycleEvent['type'], detail?: string, elapsedMs?: Record<string, number>) => void
  hasObservers: () => boolean
  notify: NotifyFn
  assertOwnedSandbox: (user: string, sandboxId: string) => Promise<SandboxRecord | null>
  effectiveTiming: (user: string, row?: SandboxRecord) => Promise<EffectiveTiming>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner?: Ownership) => Promise<T>) => Promise<T>
  ensureAttachedRunning: (
    user: string,
    sandboxId: string,
    owner: Ownership | undefined,
    opts: { expectedId?: string; bumpEpoch: boolean },
  ) => Promise<ActiveEntry | null>
  markRunning: (entry: ActiveEntry, owner?: Ownership, pausedRevision?: number) => Promise<void>
  detachLocalEntry: (key: string, entry: ActiveEntry) => void
  matchesPause: (entry: Pick<ActiveEntry, 'run' | 'handle'>, current: SandboxRecord | null) => boolean
  sharedActivityAt: (row: SandboxRecord, redisActive?: number | null) => number
}

function manifestKeyOf(user: string, sandboxId: string): string {
  return userArchiveRoot(user, sandboxId) + '/manifest.json'
}

/**
 * Owns the downward sandbox lifecycle: checkpoint sync, idle/sleep/evict policy
 * evaluation, pause transition, graceful shutdown handoff, destroy, and detached discard.
 */
export class SandboxSleepCoordinator {
  constructor(private readonly deps: SleepCoordinatorDeps) {}

  async syncEntry(
    entry: ActiveEntry,
    reason: SyncReason,
    mode: 'live' | 'pause' | 'stop',
    owner?: Ownership,
    grant?: WebGrant,
  ): Promise<UserManifest | null> {
    const user = entry.handle.user
    const sandboxId = entry.sandboxId
    const manifestKey = manifestKeyOf(user, sandboxId)
    entry.lastSyncAttemptAt = this.deps.clock()

    await owner?.check()
    const prevManifest = await this.deps.storage.getJson<UserManifest>(manifestKey)
    if (prevManifest && prevManifest.user !== user) throw new Error('Unexpected archive owner')
    if (this.deps.native && !entry.dshCookie) {
      await this.deps.router.bindDsh(entry, grant ?? await this.deps.activeGrant?.(user))
    }

    const nextWakeAt = await this.resolveNextWakeAt(user, entry)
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

    const fp = await this.deps.control.fingerprint(entry.handle)
    const guestSnapshot = await entry.run?.snapshot(entry.handle, reason === 'periodic')
    const skipped = Math.max(entry.run?.skippedLargeFiles ?? 0, fp.oversizedFiles?.length ?? 0)
    if (entry.run) entry.run.skippedLargeFiles = skipped
    // Unmanaged runtimes also discard the live workspace after the final archive.
    if (mode !== 'live' && entry.run?.row.backupEnabled !== false && skipped > 0) {
      throw Error('sandbox-backup-incomplete-large-files')
    }

    const updatedAt = this.deps.clock()
    const profilePersist = entry.profile ? entry.profile.profilePersist : (entry.handle.profilePersist ?? true)
    const result = await buildCheckpoint({
      storage: this.deps.storage, control: this.deps.control, handle: entry.handle,
      checkpoint: entry.checkpoint, fp, reason, prevManifest, nextWakeAt, updatedAt,
      policy: entry.run?.row, profilePersist, guestSnapshot,
    })
    if (!result) {
      this.deps.emit(sandboxId, 'sync-skipped', `rev=${prevManifest!.revision}`)
      return prevManifest
    }

    const { manifest, expectedRevision, detail } = result
    if (nextWakeAt != null) await owner?.reserveAlarm(nextWakeAt)
    else await owner?.check()
    const published = await this.deps.storage.putManifestIfRevision(manifestKey, manifest, expectedRevision)
    await owner?.checkpoint(nextWakeAt ?? null, manifest.revision)

    entry.checkpoint = { manifestHash: published.sha256, fp }
    entry.lastSyncedAt = updatedAt
    entry.lastSyncReason = reason
    entry.syncError = null
    entry.syncFailures = 0
    entry.retryAfter = 0
    this.deps.emit(sandboxId, 'sync-ok', detail)

    if (this.deps.hasObservers()) {
      const idx = await this.deps.storage.getJson<UserIndex>(manifest.indexBlob.key).catch(() => null)
      await this.deps.notify('onSynced', {
        user, sandboxId, manifest, index: idx,
        guestSnapshot, oversizedSkippedCount: fp.oversizedFiles?.length ?? 0,
        nextWakeAt: nextWakeAt ?? null, syncedAt: updatedAt,
      })
    }
    return manifest
  }

  async sync(user: string, reason: SyncReason = 'manual', sandboxId = user, grant?: WebGrant): Promise<UserManifest | null> {
    await this.deps.assertOwnedSandbox(user, sandboxId)
    return this.deps.withUserLock(sandboxId, async () => {
      return this.deps.withTransitionLock(sandboxId, async (owner) => {
        const entry = await this.deps.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
        if (!entry) return this.deps.storage.getJson<UserManifest>(manifestKeyOf(user, sandboxId))
        if (entry.pendingDestroy) return entry.pendingDestroy.manifest
        if (entry.paused) return entry.paused.manifest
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
  ): Promise<UserManifest | null> {
    const command = target?.action === 'idle' ? undefined : target
    const expiring = command?.action === 'expire' ? this.deps.entries.get(sandboxId)?.paused : undefined
    if (reason !== 'shutdown') await this.deps.assertOwnedSandbox(user, sandboxId)

    return this.deps.withUserLock(sandboxId, async () => {
      const existingBeforeLock = this.deps.entries.get(sandboxId)
      if (reason === 'shutdown' && existingBeforeLock &&
          (existingBeforeLock.paused?.durable || (!existingBeforeLock.paused && existingBeforeLock.liveHandoff))) {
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

  async finishDestroy(entry: ActiveEntry, manifest: UserManifest | null, owner?: Ownership): Promise<UserManifest | null> {
    const sandboxId = entry.sandboxId
    if (entry.paused && this.deps.sandboxes) {
      if (!owner || !entry.run) throw new TaskBusy()
      if (!this.deps.matchesPause(entry, await this.deps.sandboxes.get(sandboxId))) {
        this.deps.detachLocalEntry(sandboxId, entry)
        return null
      }
      entry.run.row = await this.deps.sandboxes.claim(sandboxId, owner.holder, undefined, {
        bumpEpoch: false, ownerSub: entry.handle.user,
      })
    } else if (entry.pendingDestroy && this.deps.sandboxes) {
      if (!owner || !entry.run || !entry.pendingDestroy.holder) throw new TaskBusy()
      const row = await this.deps.sandboxes.reclaimDestroy(entry.run.row, entry.pendingDestroy.holder, owner.holder)
      if (!row) {
        await owner.check()
        this.deps.detachLocalEntry(sandboxId, entry)
        return null
      }
      entry.run.row = row
    }

    entry.pendingDestroy = { manifest, holder: owner?.holder }
    await this.deps.router.invalidateRoute(sandboxId)
    try {
      await owner?.check()
      if (entry.paused?.durable && this.deps.sandboxes && this.deps.runtime.discardPaused) {
        await this.deps.runtime.discardPaused(sandboxId, entry.paused.manifest, true, entry.handle.user)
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
    return manifest
  }

  async forget(sandboxId: string, entry: ActiveEntry, reason = 'destroyed'): Promise<void> {
    this.deps.entries.delete(sandboxId)
    await this.deps.router.invalidateRoute(sandboxId)
    this.deps.onSandboxDestroyed?.(entry.handle)
    await entry.run?.end(reason)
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
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    const { sandboxes, native, runtime } = this.deps
    if (!sandboxes || !native || !owner || !runtime.discardPaused || await this.deps.isPinned(sandboxId)) throw new TaskBusy()
    const row = await sandboxes.get(sandboxId)
    if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.cubeSandboxId) throw new TaskBusy()
    if ('id' in target) {
      if (target.id !== row.cubeSandboxId) throw new TaskBusy()
    } else {
      const { pause } = target
      if (pause.cubeSandboxId !== row.cubeSandboxId || pause.leaseEpoch !== row.leaseEpoch || pause.pausedAt !== row.pausedAt) return null
      const timing = await this.deps.effectiveTiming(user, row)
      if (!pauseExpired(row, this.deps.clock(), timing.pauseRetentionMs)) return null
    }
    const manifest = await this.deps.storage.getJson<UserManifest>(manifestKeyOf(user, sandboxId))
    if (!manifest || manifest.user !== user || !matchesInstance(manifest, sandboxId, row.cubeSandboxId)) throw new TaskBusy()
    const current = await sandboxes.claim(sandboxId, owner.holder, undefined, { bumpEpoch: false, ownerSub: user })
    if (current.state !== 'paused' || current.cubeSandboxId !== row.cubeSandboxId || await this.deps.isPinned(sandboxId)) throw new TaskBusy()
    if ('pause' in target && (current.leaseEpoch !== row.leaseEpoch || current.pausedAt !== row.pausedAt ||
        !current.backupEnabled || current.lastSnapshotId !== row.lastSnapshotId)) throw new TaskBusy()
    await owner.check()
    await runtime.discardPaused(sandboxId, manifest, true, user)
    await sandboxes.update(sandboxId, current.leaseEpoch, { state: 'terminated' })
    await sandboxes.release(sandboxId, current.leaseEpoch, 'destroyed')
    await this.deps.router.invalidateRoute(sandboxId)
    await this.deps.notify('onStopped', { user, sandboxId, reason: 'expired', at: this.deps.clock(), runtimeSec: 0 })
    return manifest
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
  }

  private async checkIdleReady(user: string, row: SandboxRecord): Promise<EffectiveTiming> {
    const timing = await this.deps.effectiveTiming(user, row)
    // Attaching here is maintenance, not user activity. Apply a grace window if Redis is down.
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
  ): Promise<UserManifest | null> {
    try {
      if (existing.paused) return existing.paused.manifest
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
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    const paused = this.deps.entries.get(sandboxId)
    if (!paused?.paused || paused.paused !== expiring || paused.handle.id !== expectedId || await this.deps.isPinned(sandboxId)) {
      return null
    }
    if (!paused.run) return null
    const timing = await this.deps.effectiveTiming(user, paused.run.row)
    if (!pauseExpired(paused.run.row, this.deps.clock(), timing.pauseRetentionMs)) return null
    return this.finishDestroy(paused, paused.paused.manifest, owner)
  }

  private async sleepLocked(
    user: string,
    reason: SyncReason,
    target: SleepCommand | undefined,
    command: NonIdleSleepCommand | undefined,
    sandboxId: string,
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    // Managed sandboxes stay alive across web logouts; return early without attaching remote VMs.
    if (this.deps.sandboxes && reason === 'logout' && !target) {
      return this.deps.entries.get(sandboxId)?.paused?.manifest ?? null
    }
    if (await this.deps.isPinned(sandboxId)) throw new TaskBusy()

    const manifestKey = manifestKeyOf(user, sandboxId)
    const wasLocal = this.deps.entries.has(sandboxId)
    if (!wasLocal && target?.action === 'idle' && this.deps.sandboxes) {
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
      return this.discardDetachedLocked(user, sandboxId, { id: command.id }, owner)
    }
    if (target && (!entry || entry.handle.id !== target.id)) abortAttached()
    if (target?.action === 'idle' && entry?.run?.row.leaseEpoch !== target.epoch) abortAttached()
    if (command?.action === 'turn' && !entry?.run?.row.ephemeral) {
      if (entry) entry.turnEnded = false
      if (!wasLocal && entry && this.deps.entries.get(sandboxId) === entry) this.deps.detachLocalEntry(sandboxId, entry)
      return null
    }
    if (this.deps.sandboxes && reason === 'logout') {
      const pausedManifest = entry?.paused?.manifest ?? null
      if (!wasLocal && entry && this.deps.entries.get(sandboxId) === entry) this.deps.detachLocalEntry(sandboxId, entry)
      return pausedManifest
    }
    if (!entry) return this.handleDetachedSleep(user, sandboxId, manifestKey, reason, owner)

    const explicit = command?.action === 'pause' || command?.action === 'destroy'
    if (await this.deps.isPinned(sandboxId) || (explicit && entry.wsConnections > 0) ||
        (command?.action === 'pause' && entry.pendingDestroy) ||
        (!command && reason !== 'shutdown' && entry.protectUntil > this.deps.clock())) abortAttached()

    await entry.renewing
    if (this.deps.entries.get(sandboxId) !== entry) return this.deps.storage.getJson<UserManifest>(manifestKey)
    if (entry.pendingDestroy) return this.finishDestroy(entry, entry.pendingDestroy.manifest, owner)
    if (entry.paused) {
      const { manifest } = entry.paused
      if (reason === 'shutdown' || reason === 'logout' || command?.action === 'destroy') {
        return this.finishDestroy(entry, manifest, owner)
      }
      return manifest
    }

    const pause = await this.resolvePauseFn(user, entry, reason, command, abortAttached)
    const manifest = await this.syncBeforeSleep(user, entry, reason, pause, owner)
    await this.deps.router.invalidateRoute(sandboxId)
    if (pause && manifest) return this.executePause(user, entry, manifest, pause, owner)

    const beforeDestroy = this.deps.clock()
    const runtimeSec = entry.paused ? 0 : Math.max(0, Math.round((beforeDestroy - entry.runningSince) / 1000))
    await this.finishDestroy(entry, manifest, owner)
    this.deps.emit(sandboxId, 'sleep', `${reason} rev=${manifest?.revision ?? 0}`)
    await this.deps.notify('onStopped', { user, sandboxId, reason, at: beforeDestroy, runtimeSec })
    return manifest
  }

  private async handleDetachedSleep(
    user: string,
    sandboxId: string,
    manifestKey: string,
    reason: SyncReason,
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    if (reason === 'logout' && this.deps.runtime.discardPaused && this.deps.native && owner) {
      const manifest = await this.deps.storage.getJson<UserManifest>(manifestKey)
      await owner.check()
      if (manifest && !await this.deps.isPinned(sandboxId) && !this.deps.getUserSessionState(user).activeCount) {
        await this.deps.runtime.discardPaused(sandboxId, manifest, false, user)
      }
      return manifest
    }
    return this.deps.storage.getJson<UserManifest>(manifestKey)
  }

  private async resolvePauseFn(
    user: string,
    entry: ActiveEntry,
    reason: SyncReason,
    command: NonIdleSleepCommand | undefined,
    abortAttached: () => never,
  ): Promise<((handle: SandboxHandle) => Promise<boolean>) | undefined> {
    let idlePolicy = entry.run?.row.idlePolicy ?? 'pause'
    // Both user interfaces request sleep. Neither implicitly authorizes losing persistent files.
    if (reason === 'sleep' && entry.run && !entry.run.row.ephemeral && !entry.run.row.backupEnabled) {
      idlePolicy = 'pause'
    }
    if (reason === 'idle' && command?.action === 'pause' && entry.run) {
      // Quota eviction may choose an LRU candidate, but must respect the effective policy.
      const effectivePolicy = this.deps.governance
        ? (await this.deps.effectiveTiming(user, entry.run.row)).idlePolicy
        : entry.run.row.idlePolicy
      if (effectivePolicy !== 'pause') abortAttached()
    }
    if (!command && reason === 'idle' && entry.run) {
      let timing: EffectiveTiming
      try {
        timing = await this.checkIdleReady(user, entry.run.row)
      } catch (err) {
        if (err instanceof TaskBusy) abortAttached()
        throw err
      }
      if (!entry.run.row.ephemeral) idlePolicy = timing.idlePolicy
    }
    const wantsPause = command
      ? command.action === 'pause'
      : (reason === 'sleep' || reason === 'idle') && idlePolicy === 'pause'
    const pause = wantsPause && this.deps.runtime.connect
      ? this.deps.runtime.pause?.bind(this.deps.runtime)
      : undefined
    if (wantsPause && !pause && (command || entry.run)) abortAttached()
    return pause
  }

  private async syncBeforeSleep(
    user: string,
    entry: ActiveEntry,
    reason: SyncReason,
    pause: ((handle: SandboxHandle) => Promise<boolean>) | undefined,
    owner?: Ownership,
  ): Promise<UserManifest | null> {
    const sandboxId = entry.sandboxId
    try {
      if (pause) entry.state = 'syncing'
      const manifest = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop', owner)
      if (pause && (await this.deps.isPinned(sandboxId) || (this.deps.native && await hasNativeWork(entry)))) {
        throw new TaskBusy()
      }
      return manifest
    } catch (err) {
      if (pause) entry.state = 'running'
      if (err instanceof TaskBusy) throw err
      this.recordSyncFailure(entry, sandboxId, err, 'abort-destroy: ')
      await owner?.check()
      await this.deps.runtime.extend(entry.handle).catch(() => {})
      if (entry.state === 'running') throw err
      try {
        const restarted = await this.deps.control.startDshAndWait(entry.handle)
        if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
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
    manifest: UserManifest,
    pause: (handle: SandboxHandle) => Promise<boolean>,
    owner?: Ownership,
  ): Promise<UserManifest> {
    const sandboxId = entry.sandboxId
    const started = this.deps.clock()
    let pauseConfirmed = false
    try {
      if (!await pause(entry.handle)) throw new TaskBusy()
      pauseConfirmed = true
      if (owner && this.deps.runtime.savePaused && this.deps.runtime.detach && this.deps.runtime.saveRunning) {
        await owner.check()
        const durable = await this.deps.runtime.savePaused(entry.handle, manifest.revision)
        entry.paused = { manifest, checkedAt: this.deps.clock(), durable }
      }
    } catch (err) {
      if (err instanceof TaskBusy) {
        entry.state = 'running'
        await this.deps.router.publishRouteCache(sandboxId, entry)
      } else {
        entry.paused = { manifest, checkedAt: this.deps.clock() }
        entry.state = 'error'
        entry.lastError = 'pause-unconfirmed'
        if (pauseConfirmed) {
          // Cube already confirmed pause; still persist paused state and release quota if the lease is valid.
          await entry.run?.paused().catch(() => {})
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
    entry.paused ??= { manifest, checkedAt: this.deps.clock() }
    entry.state = 'paused'
    await entry.run?.paused()
    const nowPaused = this.deps.clock()
    const runtimeSec = Math.max(0, Math.round((nowPaused - entry.runningSince) / 1000))
    this.deps.emit(sandboxId, 'sandbox-paused', sandboxId, { pause: nowPaused - started })
    await this.deps.notify('onPaused', { user, sandboxId, at: nowPaused, runtimeSec })
    return manifest
  }
}
