import { randomUUID } from 'node:crypto'
import {
  Environments,
  OwnerBusy,
  purgeExpiredPins,
  purgeExpiredSessions,
  type Ownership,
} from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import { TaskBusy, type NativePolicy } from '../agent/native.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { GatewayCache } from '../storage/redis.js'
import type { SyncReason } from '../storage/types.js'
import { matchesRunningDsh, type ActiveEntry, type LifecycleEvent, type SleepCommand, type SyncSummary } from './pool-types.js'
import type { SandboxRuntime } from './types.js'
import { hasRecoveryPoint, type BackupControl } from './sandbox-run.js'
import { logWarn } from '../server/log.js'

const governanceTtlMs = 25_000
/** Covers a full 60s peer activity flush cycle + 5s write throttle during Redis blips. */
export const REDIS_ACTIVITY_GRACE_MS = 65_000

export function pauseExpired(row: SandboxRecord, now: number, retentionMs: number | null | undefined): boolean {
  return row.state === 'paused' && hasRecoveryPoint(row) && row.pausedAt != null &&
    retentionMs != null && retentionMs > 0 && now - row.pausedAt >= retentionMs
}

export interface GovernanceLoopHost {
  entries: Map<string, ActiveEntry>
  busyUsers: Set<string>
  pins: Map<string, number>
  pendingActivity: Map<string, number>
  sandboxes: Sandboxes
  governance?: UserGovernanceStore
  guestBackup?: BackupControl
  cache?: GatewayCache
  native?: NativePolicy
  runtime: SandboxRuntime
  syncIntervalMs: number
  renewIntervalMs: number
  clock: () => number
  emit: (sandboxId: string, type: LifecycleEvent['type'], detail?: string, elapsedMs?: Record<string, number>) => void
  effectiveTiming: (user: string, row?: SandboxRecord) => Promise<{ timeoutSeconds: number; idleMs: number | null; pauseRetentionMs: number | null }>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner: Ownership) => Promise<T>) => Promise<T>
  invalidateRoute: (sandboxId: string) => Promise<void>
  detachLocalEntry: (sandboxId: string, entry: ActiveEntry) => void
  recheckPause: (sandboxId: string, entry: ActiveEntry) => Promise<SandboxRecord | null | undefined>
  restartDsh: (row: SandboxRecord, owner: Ownership) => Promise<unknown>
  forget: (sandboxId: string, entry: ActiveEntry, reason?: string) => Promise<void>
  finishDestroy: (entry: ActiveEntry, owner: Ownership) => Promise<void>
  discardDetachedLocked: (user: string, sandboxId: string, target: { pause: SandboxRecord }, owner: Ownership) => Promise<boolean>
  sleep: (user: string, reason: SyncReason, expected?: SleepCommand, sandboxId?: string) => Promise<SyncSummary | null>
  sync: (user: string, reason: SyncReason, sandboxId?: string) => Promise<SyncSummary | null>
  use: <T>(user: string, action: (active: { handle: ActiveEntry['handle']; dshCookie: string }) => Promise<T>, keepWarm?: boolean, sandboxId?: string) => Promise<T>
  renewWsPins?: () => Promise<void>
}

/**
 * Owns periodic background governance: leader election (Redis + PG lease),
 * remote running sandbox reclaim, expired pause sweep, scheduled alarm wakeups,
 * lost-sandbox reconciliation, and monotonic activity flushing.
 */
export class PoolGovernanceLoop {
  private readonly podId = randomUUID()
  private holdsGovernanceLock = false
  private governanceLease?: Ownership
  private election?: Promise<boolean>
  private nextActivity = 0
  private nextReconcile = 0
  private pausedAfter = ''
  private transitionAfter = ''
  private maintenance?: Promise<void>
  private cleanup?: Promise<void>
  private reconciling?: Promise<void>
  private scanning = false
  private readonly remoteRenewedAt = new Map<string, number>()

  constructor(private readonly host: GovernanceLoopHost) {}

  async tick(): Promise<void> {
    const now = this.host.clock()
    this.election ??= this.acquireLeader().finally(() => { this.election = undefined })
    const isLeader = await this.election

    if (isLeader && this.host.runtime.reconcile && !this.reconciling && now >= this.nextReconcile) {
      this.nextReconcile = now + 30_000
      this.reconciling = this.reconcile()
        .catch((err) => logWarn('SANDBOX_RECONCILE_FAILED', undefined, err))
        .finally(() => { this.reconciling = undefined })
    }
    const maintenance = now >= this.nextActivity
      ? this.maintainSandboxes(now, isLeader).catch((err) => logWarn('SANDBOX_MAINTENANCE_FAILED', undefined, err)) : undefined
    if (maintenance) this.nextActivity = now + 60_000

    const localIds = [...this.host.entries.keys()]
    let redisActivities = new Map<string, number>()
    let redisUnavailable = false
    if (this.host.cache && localIds.length) {
      try {
        redisActivities = await this.host.cache.getActivities(localIds, 'throw')
      } catch {
        redisUnavailable = true
      }
    }

    const work = [...this.host.entries].map(async ([sandboxId, entry]) => {
      await this.tickEntry(sandboxId, entry, now, redisActivities.get(sandboxId) ?? 0, redisUnavailable)
    })
    await Promise.all([
      ...work,
      this.host.renewWsPins ? this.host.renewWsPins().catch(() => {}) : Promise.resolve(),
      isLeader ? this.wakeDue() : Promise.resolve(),
      this.reconciling,
      maintenance,
    ])
  }

  async shutdown(): Promise<void> {
    await this.election
    const lease = this.governanceLease
    this.governanceLease = undefined
    await Promise.allSettled([this.reconciling, this.maintenance, this.cleanup])
    await this.flushActivity().catch(() => {})
    await lease?.release().catch(() => {})
    if (this.holdsGovernanceLock && this.host.cache) {
      this.holdsGovernanceLock = false
      await this.host.cache.releaseLock('governance', this.podId).catch(() => {})
    }
  }

  async flushActivity(): Promise<void> {
    const activity = new Map<string, number>(this.host.pendingActivity)
    this.host.pendingActivity.clear()
    for (const [id, at] of activity) {
      const row = this.host.entries.get(id)?.run.row
      if (row && row.lastActiveAt < at) row.lastActiveAt = at
    }
    return this.host.sandboxes.touch(activity)
  }

  sharedActivityAt(row: SandboxRecord, redisActive?: number | null): number {
    return Math.max(row.lastActiveAt, redisActive ?? 0, this.host.pendingActivity.get(row.sandboxId) ?? 0)
  }

  lastActiveAt(entry: ActiveEntry, redisActive = 0): number {
    return Math.max(this.sharedActivityAt(entry.run.row, redisActive), entry.runningSince)
  }

  private async tickEntry(sandboxId: string, entry: ActiveEntry, now: number, redisActive: number, redisUnavailable = false): Promise<void> {
    const user = entry.handle.user
    if (entry.pendingDestroy) {
      if (!this.host.busyUsers.has(sandboxId) && now >= entry.retryAfter) {
        await this.host.withUserLock(sandboxId, async () => {
          if (this.host.entries.get(sandboxId) === entry && entry.pendingDestroy) {
            await this.host.withTransitionLock(sandboxId, (owner) => this.host.finishDestroy(entry, owner))
          }
        }).catch(() => {})
      }
      return
    }
    if (entry.state === 'syncing' || entry.state === 'waking') return
    if (now - (entry.paused?.checkedAt ?? entry.handle.renewedAt) >= this.host.renewIntervalMs) {
      entry.renewing ??= this.renew(sandboxId, entry).finally(() => { entry.renewing = undefined })
      await entry.renewing
    }
    if (this.host.entries.get(sandboxId) !== entry || this.host.busyUsers.has(sandboxId)) return

    const timing = this.host.governance
      ? await this.host.effectiveTiming(user, entry.run.row)
      : entry.run.timing
    if (entry.paused && pauseExpired(entry.run.row, now, timing.pauseRetentionMs)) {
      await this.host.sleep(user, 'idle', { id: entry.handle.id, action: 'expire' }, sandboxId)
      return
    }
    if (entry.state !== 'running') return

    const { idleMs } = timing
    const lastActive = this.lastActiveAt(entry, redisActive) || entry.handle.createdAt
    const graceMs = redisUnavailable ? REDIS_ACTIVITY_GRACE_MS : 0
    const idle = idleMs != null && now - lastActive >= idleMs + graceMs
    if (
      idle &&
      !this.host.pins.has(sandboxId) &&
      entry.protectUntil <= now &&
      now >= entry.retryAfter
    ) {
      try {
        const target: SleepCommand = { action: 'idle', id: entry.handle.id, epoch: entry.run.row.leaseEpoch }
        const slept = await this.host.sleep(user, 'idle', target, sandboxId)
        if (slept || this.host.entries.get(sandboxId) !== entry || entry.state !== 'running') return
      } catch (err) {
        if (!(err instanceof TaskBusy)) return
      }
    }
    if (
      this.host.syncIntervalMs > 0 &&
      now >= entry.retryAfter &&
      now - entry.lastSyncAttemptAt >= this.host.syncIntervalMs
    ) {
      await this.host.sync(user, 'periodic', sandboxId).catch(() => {})
    }
  }

  private async renew(sandboxId: string, entry: ActiveEntry): Promise<void> {
    try {
      if (entry.paused) {
        entry.paused.checkedAt = this.host.clock()
        if (entry.state === 'error') await this.host.recheckPause(sandboxId, entry)
        return
      }
      const row = await this.host.sandboxes.get(sandboxId)
      if (!matchesRunningDsh(entry, row)) {
        this.host.detachLocalEntry(sandboxId, entry)
        return
      }
      entry.run.row = row
      if (this.host.governance) {
        const { timeoutSeconds } = await this.host.effectiveTiming(entry.handle.user, entry.run.row)
        entry.handle.ttlMs = timeoutSeconds * 1000
      }
      const alive = await this.host.runtime.extend(entry.handle)
      if (this.host.entries.get(sandboxId) !== entry) return
      if (!alive) {
        await this.forgetLost(sandboxId, entry)
      } else {
        await entry.run.refresh(entry.handle)
        this.host.emit(sandboxId, 'renew', sandboxId)
      }
    } catch {
      this.host.emit(sandboxId, 'error', 'renew-unconfirmed')
    }
  }

  private async wakeDue(): Promise<void> {
    const policy = this.host.native
    if (!policy || this.scanning) return
    this.scanning = true
    try {
      const alarms = await policy.environments.due(policy.earlyMs, policy.batchSize)
      const due = new Map(alarms.map(({ account, next_ms }) => [account, Number(next_ms)]))
      for (const [sandboxId, entry] of this.host.entries) {
        const alarm = entry.paused?.nextWakeAt
        if (alarm != null && alarm <= this.host.clock() + policy.earlyMs && !due.has(sandboxId)) {
          due.set(sandboxId, alarm)
        }
      }
      await Promise.all(
        Array.from(due, async ([sandboxId, alarm]) => {
          const row = await this.host.sandboxes.get(sandboxId)
          if (this.host.busyUsers.has(sandboxId)) return
          const local = this.host.entries.get(sandboxId)
          if (local?.state === 'running' && row?.state === 'running' && row.cubeSandboxId === local.handle.id) return
          const ownerSub = row?.ownerSub ?? sandboxId
          if (!policy.enabled(ownerSub)) return policy.environments.retryLater(sandboxId)
          if (this.host.governance) {
            const profile = row ? { code: row.profileCode } : local?.profile
            const eff = await this.host.governance.resolveEffectivePolicy(ownerSub, profile).catch(() => null)
            if (!eff?.scheduleEnabled) return policy.environments.retryLater(sandboxId)
          }
          try {
            await this.host.use(ownerSub, async () => {
              const entry = this.host.entries.get(sandboxId)!
              entry.protectUntil = Math.max(entry.protectUntil, Math.max(this.host.clock(), alarm) + 3000)
            }, false, sandboxId)
          } catch (err) {
            if (!(err instanceof OwnerBusy)) {
              await policy.environments.retryLater(sandboxId)
              this.host.emit(sandboxId, 'error', 'scheduled-wake-failed')
            }
          }
        }),
      )
    } finally {
      this.scanning = false
    }
  }

  private async forgetLost(sandboxId: string, entry: ActiveEntry) {
    const { sandboxes, entries } = this.host
    await this.host.withTransitionLock(sandboxId, async owner => {
      const current = await sandboxes.get(sandboxId)
      if (current?.cubeSandboxId === entry.handle.id) {
        entry.run.row = await sandboxes.claim(sandboxId, owner.holder, {
          bumpEpoch: false, ownerSub: entry.handle.user,
        })
      }
      if (entries.get(sandboxId) === entry) await this.host.forget(sandboxId, entry, 'lost')
    }).catch(() => {
      if (entries.get(sandboxId) === entry) entries.delete(sandboxId)
    })
    this.host.emit(sandboxId, 'error', 'sandbox-lost')
  }

  private async retryPendingAction(target: Pick<SandboxRecord, 'sandboxId' | 'cubeSandboxId' | 'leaseEpoch' | 'state' | 'pendingAction'>) {
    const { sandboxId: id, cubeSandboxId: cubeId, leaseEpoch: epoch, state, pendingAction } = target
    const { runtime, entries, sandboxes } = this.host
    if (!cubeId || entries.get(id)?.pendingDestroy) return false
    try {
      return await this.host.withUserLock(id, () => this.host.withTransitionLock(id, async owner => {
        const row = await sandboxes.get(id)
        if (!row || row.cubeSandboxId !== cubeId || row.leaseEpoch !== epoch || entries.get(id)?.pendingDestroy) return false
        if (row.state !== state || row.pendingAction !== pendingAction) return false
        await owner.check()
        if (pendingAction === 'restart') {
          const local = entries.get(id)
          if (local) this.host.detachLocalEntry(id, local)
          if (runtime.extendById) {
            const { timeoutSeconds } = await this.host.effectiveTiming(row.ownerSub, row)
            await runtime.extendById(cubeId, timeoutSeconds * 1000)
          }
          await this.host.restartDsh(row, owner)
        } else if ((state === 'restoring' || pendingAction === 'destroy') && runtime.destroyById) {
          await runtime.destroyById(cubeId)
          return true
        }
        return false
      }))
    } catch (err) {
      if (!(err instanceof OwnerBusy)) logWarn('SANDBOX_TRANSITION_RETRY_FAILED', { sandboxId: id, state, pendingAction }, err)
      return false
    }
  }

  private async reconcile(): Promise<void> {
    const { lost } = await this.host.runtime.reconcile!().catch(err => {
      logWarn('SANDBOX_FLEET_RECONCILE_FAILED', undefined, err)
      // A failed listing confirms no losses. Known transition IDs can still be probed.
      return { lost: new Set<string>() }
    })
    const allLost = new Set(lost)
    const cleared = await this.host.sandboxes.lost(lost)
    await Promise.all(cleared.map(id => this.host.invalidateRoute(id)))
    if (this.host.runtime.probeState) {
      // Advance even when provider probes are inconclusive. Retry from the start after the last page.
      const limit = 32
      const dangling = await this.host.sandboxes.danglingPausedRuns(limit, this.pausedAfter)
      this.pausedAfter = dangling.length === limit ? dangling[limit - 1]!.sandboxId : ''
      for (const run of dangling) {
        if (await this.host.runtime.probeState(run.cubeSandboxId) === 'paused') {
          await this.host.sandboxes.releaseRunIfPaused(run.runId, run.sandboxId, run.cubeSandboxId)
        }
      }
      const stuck = await this.host.sandboxes.stuckTransitions(limit, this.transitionAfter)
      this.transitionAfter = stuck.length === limit ? stuck[limit - 1]!.sandboxId : ''
      for (const row of stuck) {
        let live = await this.host.runtime.probeState(row.cubeSandboxId)
        if ((row.state === 'restoring' || row.pendingAction) && live !== 'missing') {
          if (row.pendingAction === 'restart' && live !== 'running') continue
          const deleted = await this.retryPendingAction(row)
          if (!deleted) continue
          live = 'missing'
        }
        if (live === 'paused' || live === 'running') {
          const healed = await this.host.sandboxes.reconcilePausing(row.sandboxId, row.leaseEpoch, row.cubeSandboxId, live)
          if (healed) {
            if (live === 'paused') await this.host.invalidateRoute(row.sandboxId)
            const local = this.host.entries.get(row.sandboxId)
            if (local?.paused && local.lastError === 'pause-unconfirmed') {
              await this.host.recheckPause(row.sandboxId, local)
            } else if (local && local.handle.id === row.cubeSandboxId && local.state === 'error' && !local.pendingDestroy) {
              await this.host.withUserLock(row.sandboxId, async () => {
                if (this.host.entries.get(row.sandboxId) === local && local.state === 'error') {
                  this.host.detachLocalEntry(row.sandboxId, local)
                }
              })
            }
          }
        } else if (live === 'missing') {
          await this.host.sandboxes.lost(new Set([row.cubeSandboxId]))
          await this.host.invalidateRoute(row.sandboxId)
          allLost.add(row.cubeSandboxId)
        }
      }
    }
    for (const [sandboxId, entry] of this.host.entries) {
      if (!allLost.has(entry.handle.id)) continue
      await this.host.withUserLock(sandboxId, async () => {
        if (this.host.entries.get(sandboxId) !== entry) return
        this.host.runtime.detach?.(entry.handle)
        await this.forgetLost(sandboxId, entry)
      })
    }
  }

  private async acquireDbGovernanceLease(): Promise<boolean> {
    if (!this.host.native) return true
    if (this.governanceLease) {
      try {
        await this.governanceLease.check()
        return true
      } catch {
        this.governanceLease = undefined
      }
    }
    try {
      const leases = new Environments(this.host.native.environments.db, governanceTtlMs)
      this.governanceLease = await leases.acquire(':governance')
      this.nextActivity = this.nextReconcile = 0
      return true
    } catch (error) {
      if (!(error instanceof OwnerBusy)) logWarn('GOVERNANCE_LEASE_UNAVAILABLE', undefined, error)
      return false
    }
  }

  private async renewLeaderLease(lease?: Ownership): Promise<void> {
    await lease?.check()
    if (this.holdsGovernanceLock && this.host.cache) {
      await this.host.cache.renewLock('governance', this.podId, governanceTtlMs).catch(() => {})
    }
  }

  private async acquireLeader(): Promise<boolean> {
    if (!this.host.cache) {
      return this.acquireDbGovernanceLease()
    }
    const renewed = this.holdsGovernanceLock &&
      await this.host.cache.renewLock('governance', this.podId, governanceTtlMs).catch(() => false)
    const elected = renewed ||
      await this.host.cache.tryAcquireLock('governance', this.podId, governanceTtlMs, 'throw').catch(() => null)
    this.holdsGovernanceLock = elected === true
    if (!this.host.native) return this.holdsGovernanceLock

    if (elected === false) {
      const lease = this.governanceLease
      this.governanceLease = undefined
      await lease?.release().catch(() => {})
      return false
    }
    return this.acquireDbGovernanceLease()
  }

  private async maintainSandboxes(now: number, isLeader: boolean): Promise<void> {
    const lease = this.governanceLease
    await this.flushActivity()
    if (!isLeader || !this.host.native || lease !== this.governanceLease) return
    const db = this.host.native.environments.db
    this.cleanup ??= Promise.all([
      purgeExpiredSessions(db),
      purgeExpiredPins(db),
    ])
      .then(() => {})
      .catch((err) => logWarn('STATE_CLEANUP_FAILED', undefined, err))
      .finally(() => { this.cleanup = undefined })
    this.maintenance ??= this.sweepSandboxes(now, lease).finally(() => { this.maintenance = undefined })
    await Promise.all([this.cleanup, this.maintenance])
  }

  private async sweepSandboxes(now: number, lease?: Ownership): Promise<void> {
    if (!this.host.native) return
    await this.governRemoteRunning(now, lease)
    if (lease !== this.governanceLease || !this.host.runtime.discardPaused) return
    const { batchSize } = this.host.native
    let afterId = ''
    while (lease === this.governanceLease) {
      await this.renewLeaderLease(lease)
      const page = await this.host.sandboxes.expiredPauses(now, batchSize, afterId)
      for (const sandboxId of page) {
        if (lease !== this.governanceLease) return
        if (this.host.entries.has(sandboxId) || this.host.busyUsers.has(sandboxId)) continue
        await this.expireDetached(sandboxId, now, lease)
          .catch(() => this.host.emit(sandboxId, 'error', 'pause-expiry-unconfirmed'))
      }
      if (page.length < batchSize) return
      afterId = page[page.length - 1]!
    }
  }

  private async expireDetached(sandboxId: string, now: number, lease?: Ownership): Promise<void> {
    const row = await this.host.sandboxes.get(sandboxId)
    if (!row || row.state !== 'paused' || !row.lastSnapshotId) return
    const timing = await this.host.effectiveTiming(row.ownerSub, row)
    if (!pauseExpired(row, now, timing.pauseRetentionMs)) return
    await this.host.withUserLock(sandboxId, async () => {
      if (this.host.entries.has(sandboxId) || lease !== this.governanceLease) return
      await this.host.withTransitionLock(sandboxId, async owner => {
        if (lease !== this.governanceLease) return
        await lease?.check()
        await this.host.discardDetachedLocked(row.ownerSub, sandboxId, { pause: row }, owner)
      })
    })
  }

  private async governRemoteRunning(now: number, lease?: Ownership): Promise<void> {
    if (!this.host.runtime.extendById || !this.host.runtime.resolveRunning) return
    const pageSize = 500
    const concurrency = 16
    for (const [id, at] of this.remoteRenewedAt) {
      if (now - at >= this.host.renewIntervalMs) this.remoteRenewedAt.delete(id)
    }
    let afterId = ''
    while (lease === this.governanceLease) {
      if (afterId) await this.renewLeaderLease(lease)
      const page = await this.host.sandboxes.listRunning(pageSize, afterId)
      if (!page.length) return
      const remote = page.filter(({ sandboxId }) => {
        const local = this.host.entries.get(sandboxId)
        return (!local || local.state === 'paused') && !this.host.busyUsers.has(sandboxId)
      })
      let activities: Map<string, number> | undefined
      let redisUnavailable = false
      if (remote.length && this.host.cache) {
        try {
          activities = await this.host.cache.getActivities(remote.map((r) => r.sandboxId), 'throw')
        } catch {
          redisUnavailable = true
        }
      }
      let cursor = 0
      const worker = async () => {
        while (lease === this.governanceLease && cursor < remote.length) {
          let row = remote[cursor++]!
          const sandboxId = row.sandboxId
          try {
            const local = this.host.entries.get(sandboxId)
            if (local?.state === 'paused') {
              const current = await this.host.recheckPause(sandboxId, local)
              if (lease !== this.governanceLease || current?.state !== 'running' || current.ownerSub !== row.ownerSub) continue
              row = current
            }
            if (this.host.entries.has(sandboxId) || this.host.busyUsers.has(sandboxId)) continue
            await this.governRemoteSandbox(row, now, activities?.get(sandboxId) ?? 0, lease, redisUnavailable)
          } catch {
            this.host.emit(sandboxId, 'error', 'renew-unconfirmed')
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, remote.length) }, worker))
      if (page.length < pageSize) return
      afterId = page[page.length - 1]!.sandboxId
    }
  }

  private async governRemoteSandbox(
    row: SandboxRecord,
    now: number,
    redisActive: number,
    lease?: Ownership,
    redisUnavailable = false,
  ): Promise<void> {
    const { sandboxId, ownerSub: user, cubeSandboxId } = row
    const lastActive = this.sharedActivityAt(row, redisActive)
    const timing = await this.host.effectiveTiming(user, row)
    const graceMs = redisUnavailable ? REDIS_ACTIVITY_GRACE_MS : 0
    if (cubeSandboxId && timing.idleMs != null && now - lastActive >= timing.idleMs + graceMs) {
      try {
        await this.host.sleep(user, 'idle', { action: 'idle', id: cubeSandboxId, epoch: row.leaseEpoch }, sandboxId)
        return
      } catch (err) {
        if (err instanceof OwnerBusy) return
        if (!(err instanceof TaskBusy)) this.host.emit(sandboxId, 'error', 'remote-idle-reclaim-unconfirmed')
        const current = await this.host.sandboxes.get(sandboxId)
        if (current?.state !== 'running' || current.cubeSandboxId !== cubeSandboxId || current.leaseEpoch !== row.leaseEpoch) return
      }
    }
    if (!cubeSandboxId || this.remoteRenewedAt.has(cubeSandboxId)) return
    const resolved = this.host.runtime.resolveRunning!(row)
    if (lease !== this.governanceLease || !resolved?.handle.cubeSandboxId || resolved.handle.id !== cubeSandboxId) return
    const alive = await this.host.runtime.extendById!(resolved.handle.cubeSandboxId, timing.timeoutSeconds * 1000)
    this.remoteRenewedAt.set(cubeSandboxId, now)
    if (!alive) {
      await this.host.sandboxes.lost(new Set([cubeSandboxId]))
      await this.host.invalidateRoute(sandboxId)
    } else if (row.backupEnabled && this.host.guestBackup) {
      await this.host.guestBackup.refresh(resolved.handle, row.leaseEpoch, row.sessionPersist).catch(() => {})
    }
  }
}
