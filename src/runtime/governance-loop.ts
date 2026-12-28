import { randomUUID } from 'node:crypto'
import { Environments, OwnerBusy, type Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import { TaskBusy, type NativePolicy } from '../agent/native.js'
import type { SandboxProfile } from '../agent/templates.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { GatewayCache } from '../storage/redis.js'
import type { SyncReason, UserManifest } from '../storage/types.js'
import type { ActiveEntry, LifecycleEvent } from './pool-types.js'
import type { SandboxRuntime } from './types.js'
import type { BackupControl } from './sandbox-run.js'

const governanceTtlMs = 25_000

export function pauseExpired(row: SandboxRecord, now: number, retentionMs: number | null | undefined): boolean {
  return row.state === 'paused' && row.backupEnabled && !!row.lastSnapshotId && row.pausedAt != null &&
    retentionMs != null && retentionMs > 0 && now - row.pausedAt >= retentionMs
}

export interface GovernanceLoopHost {
  entries: Map<string, ActiveEntry>
  busyUsers: Set<string>
  pins: Map<string, number>
  pendingActivity: Map<string, number>
  sandboxes?: Sandboxes
  governance?: UserGovernanceStore
  guestBackup?: BackupControl
  cache?: GatewayCache
  native?: NativePolicy
  runtime: SandboxRuntime
  idleTimeoutMs: number
  syncIntervalMs: number
  renewIntervalMs: number
  clock: () => number
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  emit: (sandboxId: string, type: LifecycleEvent['type'], detail?: string, elapsedMs?: Record<string, number>) => void
  effectiveTiming: (user: string, row?: SandboxRecord, profile?: SandboxProfile) => Promise<{ timeoutSeconds: number; idleMs: number | null; pauseRetentionMs: number | null }>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner?: Ownership) => Promise<T>) => Promise<T>
  invalidateRoute: (sandboxId: string) => Promise<void>
  detachLocalEntry: (sandboxId: string, entry: ActiveEntry) => void
  forget: (sandboxId: string, entry: ActiveEntry, reason?: string) => Promise<void>
  finishDestroy: (entry: ActiveEntry, manifest: UserManifest | null, owner?: Ownership) => Promise<UserManifest | null>
  discardDetachedLocked: (user: string, sandboxId: string, target: { pause: SandboxRecord }, owner?: Ownership) => Promise<UserManifest | null>
  sleep: (user: string, reason: SyncReason, expected?: { id: string; action: 'pause' | 'destroy' | 'expire' | 'turn' }, sandboxId?: string) => Promise<UserManifest | null>
  sync: (user: string, reason: SyncReason, sandboxId?: string) => Promise<UserManifest | null>
  use: <T>(user: string, action: (active: { handle: ActiveEntry['handle']; dshCookie: string }) => Promise<T>, keepWarm?: boolean, sandboxId?: string) => Promise<T>
  notifyActivityFlushed: (userActivity: Map<string, number>) => Promise<void>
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
  private maintenance?: Promise<void>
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
        .catch(() => console.warn('SANDBOX_RECONCILE_FAILED'))
        .finally(() => { this.reconciling = undefined })
    }
    const maintenance = (this.host.sandboxes || this.host.governance) && now >= this.nextActivity
      ? this.maintainSandboxes(now, isLeader).catch(() => console.warn('SANDBOX_MAINTENANCE_FAILED')) : undefined
    if (maintenance) this.nextActivity = now + 60_000

    const localIds = [...this.host.entries.keys()]
    const redisActivities = this.host.cache && localIds.length
      ? await this.host.cache.getActivities(localIds)
      : new Map<string, number>()

    const work = [...this.host.entries].map(async ([sandboxId, entry]) => {
      await this.tickEntry(sandboxId, entry, now, redisActivities.get(sandboxId) ?? 0)
    })
    await Promise.all([...work, isLeader ? this.wakeDue() : Promise.resolve(), this.reconciling, maintenance])
  }

  async shutdown(): Promise<void> {
    await this.election
    const lease = this.governanceLease
    this.governanceLease = undefined
    await Promise.allSettled([this.reconciling, this.maintenance])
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
    // A browser session covers the account. Only sandbox-scoped traffic can
    // advance last_active_at for a managed sandbox.
    if (this.host.sandboxes) {
      for (const [id, at] of activity) {
        const row = this.host.entries.get(id)?.run?.row
        if (row && row.lastActiveAt < at) row.lastActiveAt = at
      }
      return this.host.sandboxes.touch(activity)
    }
    for (const [sandboxId, entry] of this.host.entries) {
      if (entry.state !== 'running') continue
      const active = this.host.getUserSessionState(entry.handle.user).lastActiveAt
      if (active > (activity.get(sandboxId) ?? 0)) activity.set(sandboxId, active)
    }
    if (activity.size > 0) await this.host.notifyActivityFlushed(activity)
  }

  lastActiveAt(entry: ActiveEntry, redisActive = 0): number {
    const lastActive = entry.run
      ? Math.max(entry.run.row.lastActiveAt, entry.runningSince)
      : this.host.getUserSessionState(entry.handle.user).lastActiveAt
    return Math.max(lastActive, this.host.pendingActivity.get(entry.sandboxId) ?? 0, redisActive)
  }

  private async tickEntry(sandboxId: string, entry: ActiveEntry, now: number, redisActive: number): Promise<void> {
    const user = entry.handle.user
    if (entry.pendingDestroy) {
      if (!this.host.busyUsers.has(sandboxId) && now >= entry.retryAfter) {
        await this.host.withUserLock(sandboxId, async () => {
          if (this.host.entries.get(sandboxId) === entry && entry.pendingDestroy) {
            await this.host.withTransitionLock(sandboxId, (owner) =>
              this.host.finishDestroy(entry, entry.pendingDestroy!.manifest, owner),
            )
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

    const effective = await this.host.effectiveTiming(user, entry.run?.row, entry.profile)
    const retention = this.host.governance ? effective.pauseRetentionMs : entry.run?.timing.pauseRetentionMs
    if (entry.paused && entry.run && pauseExpired(entry.run.row, now, retention)) {
      await this.host.sleep(user, 'idle', { id: entry.handle.id, action: 'expire' }, sandboxId)
      return
    }
    if (entry.state !== 'running') return

    const idleMs = this.host.governance
      ? effective.idleMs
      : (entry.run ? entry.run.timing.idleMs : this.host.idleTimeoutMs)
    const lastActive = this.lastActiveAt(entry, redisActive) || entry.handle.createdAt
    const idle = idleMs != null && now - lastActive >= idleMs
    const logout = !entry.run && this.host.getUserSessionState(user).activeCount === 0
    if (
      (logout || idle || entry.turnEnded) &&
      !this.host.pins.has(sandboxId) &&
      entry.protectUntil <= now &&
      now >= entry.retryAfter
    ) {
      try {
        await this.host.sleep(user, logout ? 'logout' : 'idle', undefined, sandboxId)
        return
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
        return
      }
      if (this.host.sandboxes) {
        const row = await this.host.sandboxes.get(sandboxId)
        if (!row || row.state !== 'running' || row.cubeSandboxId !== entry.handle.id) {
          this.host.detachLocalEntry(sandboxId, entry)
          return
        }
        if (entry.run) entry.run.row = row
      }
      const alive = await this.host.runtime.extend(entry.handle)
      if (this.host.entries.get(sandboxId) !== entry) return
      if (!alive) {
        await this.host.withTransitionLock(sandboxId, async (owner) => {
          if (this.host.sandboxes && owner && entry.run) {
            const current = await this.host.sandboxes.get(sandboxId)
            if (current && current.cubeSandboxId === entry.handle.id) {
              entry.run.row = await this.host.sandboxes.claim(sandboxId, owner.holder, undefined, {
                bumpEpoch: false,
                ownerSub: entry.handle.user,
              })
            }
          }
          await this.host.forget(sandboxId, entry, 'lost')
        }).catch(() => {
          this.host.entries.delete(sandboxId)
        })
        this.host.emit(sandboxId, 'error', 'sandbox-lost')
      } else {
        await entry.run?.refresh(entry.handle)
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
        const alarm = entry.paused?.manifest.nextWakeAt
        if (alarm != null && alarm <= this.host.clock() + policy.earlyMs && !due.has(sandboxId)) {
          due.set(sandboxId, alarm)
        }
      }
      await Promise.all(
        Array.from(due, async ([sandboxId, alarm]) => {
          const row = this.host.sandboxes ? await this.host.sandboxes.get(sandboxId) : null
          if (this.host.busyUsers.has(sandboxId)) return
          // The alarm stays due until the next checkpoint. Reusing a running DSH on every scan
          // would refresh both user activity and the wake grace period, preventing that checkpoint.
          const local = this.host.entries.get(sandboxId)
          if (local?.state === 'running' && (!this.host.sandboxes ||
              (row?.state === 'running' && row.cubeSandboxId === local.handle.id))) return
          const ownerSub = row?.ownerSub ?? sandboxId
          if (!policy.enabled(ownerSub)) return policy.environments.retryLater(sandboxId)
          if (this.host.governance) {
            const eff = await this.host.governance.resolveEffectivePolicy(ownerSub).catch(() => null)
            if (eff && !eff.scheduleEnabled) return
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

  private async reconcile(): Promise<void> {
    const { lost } = await this.host.runtime.reconcile!()
    await this.host.sandboxes?.lost(lost)
    for (const [sandboxId, entry] of this.host.entries) {
      if (!lost.has(entry.handle.id)) continue
      await this.host.withUserLock(sandboxId, async () => {
        if (this.host.entries.get(sandboxId) !== entry) return
        this.host.runtime.detach?.(entry.handle)
        await this.host.withTransitionLock(sandboxId, async (owner) => {
          if (this.host.sandboxes && owner && entry.run) {
            const current = await this.host.sandboxes.get(sandboxId)
            if (current && current.cubeSandboxId === entry.handle.id) {
              entry.run.row = await this.host.sandboxes.claim(sandboxId, owner.holder, undefined, {
                bumpEpoch: false,
                ownerSub: entry.handle.user,
              })
            }
          }
          await this.host.forget(sandboxId, entry, 'lost')
        }).catch(() => {
          this.host.entries.delete(sandboxId)
        })
        this.host.emit(sandboxId, 'error', 'sandbox-lost')
      })
    }
  }

  private async acquireLeader(): Promise<boolean> {
    if (!this.host.cache) return true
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
      if (!(error instanceof OwnerBusy)) console.warn('GOVERNANCE_LEASE_UNAVAILABLE')
      return false
    }
  }

  private async maintainSandboxes(now: number, isLeader: boolean): Promise<void> {
    const lease = this.governanceLease
    await this.flushActivity()
    if (!isLeader || this.maintenance || lease !== this.governanceLease) return
    this.maintenance = this.sweepSandboxes(now, lease).finally(() => { this.maintenance = undefined })
    await this.maintenance
  }

  private async sweepSandboxes(now: number, lease?: Ownership): Promise<void> {
    if (!this.host.sandboxes || !this.host.native) return
    await this.governRemoteRunning(now, lease)
    if (lease !== this.governanceLease || !this.host.runtime.discardPaused) return
    // Retention varies by sandbox. A page of long-lived pauses must not hide later ones.
    const { batchSize } = this.host.native
    let afterId = ''
    while (lease === this.governanceLease) {
      await lease?.check()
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
    const row = await this.host.sandboxes!.get(sandboxId)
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
    if (!this.host.sandboxes || !this.host.runtime.extendById || !this.host.runtime.resolveRunning) return
    const pageSize = 500
    const concurrency = 16
    for (const [id, at] of this.remoteRenewedAt) {
      if (now - at >= this.host.renewIntervalMs) this.remoteRenewedAt.delete(id)
    }
    let afterId = ''
    while (lease === this.governanceLease) {
      if (afterId) await lease?.check()
      const page = await this.host.sandboxes.listRunning(pageSize, afterId)
      if (!page.length) return
      const remote = page.filter((row) => !this.host.entries.has(row.sandboxId) && !this.host.busyUsers.has(row.sandboxId))
      const activities = remote.length ? await this.host.cache?.getActivities(remote.map((r) => r.sandboxId)) : undefined
      let cursor = 0
      const worker = async () => {
        while (lease === this.governanceLease && cursor < remote.length) {
          const row = remote[cursor++]!
          const sandboxId = row.sandboxId
          if (this.host.entries.has(sandboxId) || this.host.busyUsers.has(sandboxId)) continue
          try {
            await this.governRemoteSandbox(row, now, activities?.get(sandboxId) ?? 0, lease)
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

  private async governRemoteSandbox(row: SandboxRecord, now: number, redisActive: number, lease?: Ownership): Promise<void> {
    const { sandboxId, ownerSub: user, cubeSandboxId } = row
    const lastActive = Math.max(row.lastActiveAt, redisActive, this.host.pendingActivity.get(sandboxId) ?? 0)
    const timing = await this.host.effectiveTiming(user, row)
    if (timing.idleMs != null && now - lastActive >= timing.idleMs) {
      try {
        await this.host.sleep(user, 'idle', undefined, sandboxId)
        return
      } catch (err) {
        if (err instanceof OwnerBusy) return
        if (!(err instanceof TaskBusy)) this.host.emit(sandboxId, 'error', 'remote-idle-reclaim-unconfirmed')
        const current = await this.host.sandboxes!.get(sandboxId)
        if (current?.state !== 'running' || current.cubeSandboxId !== cubeSandboxId || current.leaseEpoch !== row.leaseEpoch) return
      }
    }
    if (!cubeSandboxId || this.remoteRenewedAt.has(cubeSandboxId)) return
    const resolved = await this.host.runtime.resolveRunning!(sandboxId, user)
    if (lease !== this.governanceLease || !resolved?.handle.cubeSandboxId || resolved.handle.id !== cubeSandboxId) return
    const alive = await this.host.runtime.extendById!(resolved.handle.cubeSandboxId, timing.timeoutSeconds * 1000)
    this.remoteRenewedAt.set(cubeSandboxId, now)
    if (!alive) {
      await this.host.sandboxes!.lost(new Set([cubeSandboxId]))
      await this.host.invalidateRoute(sandboxId)
    } else if (row.backupEnabled && this.host.guestBackup) {
      await this.host.guestBackup.refresh(resolved.handle, row.leaseEpoch, row.sessionPersist).catch(() => {})
    }
  }
}
