import type { SandboxProfile } from '../agent/templates.js'
import type { Reservation, SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import { logWarn } from '../server/log.js'
import { GuestRestoreFailed, type GuestBackup } from './guest-backup.js'
import { lifecycleTiming } from './lifecycle-policy.js'
import type { SandboxHandle, SandboxRuntime } from './types.js'

export type BackupControl = Pick<GuestBackup, 'start' | 'stop' | 'refresh' | 'snapshot' | 'restore' | 'init'>

export function hasRecoveryPoint(row: SandboxRecord) {
  return row.backupEnabled && row.repoInitialized && !!row.lastSnapshotId
}

export interface SnapshotOutcome {
  kind: 'created' | 'reused' | 'disabled'
  snapshotId: string | null
  skippedLargeFiles: number
  syncedAt: number | null
}

// The DB fences quota and restore commits by (sandboxId, leaseEpoch).
export class SandboxRun {
  private reservation?: Reservation
  private unconfirmedAllocation?: string
  private slot?: { release(): Promise<void> }
  private restoreFailed = false

  constructor(
    readonly store: Sandboxes,
    public row: SandboxRecord,
    private readonly backup?: BackupControl,
    readonly profile?: SandboxProfile,
    private readonly requireGuestBackup = true,
  ) {}

  get skippedLargeFiles() { return this.row.oversizedSkippedCount }

  get timing() {
    return lifecycleTiming(this.row, this.row.idlePolicy === 'pause' ? this.profile : undefined)
  }
  get ttlMs() { return this.timing.timeoutSeconds * 1000 }
  get protectedPause() {
    return this.row.state === 'paused' && !hasRecoveryPoint(this.row)
  }
  get profilePersist() { return this.profile ? this.profile.profilePersist : true }

  private requireBackup() {
    if (!this.backup) throw Error('sandbox-backup-unavailable')
    return this.backup
  }

  async reserve() {
    if (this.row.backupEnabled && this.requireGuestBackup) this.requireBackup()
    const { sandboxId, ownerSub, leaseEpoch, poolLabel } = this.row
    this.reservation = await this.store.reserve({
      ownerSub,
      sandboxId,
      leaseEpoch,
      poolLabel: this.profile?.poolLabel ?? poolLabel,
      ...(this.profile ? { cpuMcpu: this.profile.defaultCpuMcpu, memMb: this.profile.defaultMemMb } : {}),
      ttlMs: 420_000,
    })
  }

  async beginCreation() {
    const { sandboxId, leaseEpoch, cubeSandboxId } = this.row
    if (this.protectedPause) throw Error('sandbox-pause-unavailable')
    if (cubeSandboxId) await this.end('lost')
    if (!hasRecoveryPoint(this.row) && (this.row.backupEnabled || this.row.sessionPersist) &&
      (cubeSandboxId || (leaseEpoch > 1 && await this.store.wasLost(this.row.ownerSub, sandboxId)))) {
      throw Error('sandbox-recovery-unavailable')
    }
    if (cubeSandboxId) await this.reserve()
    this.slot = await this.store.acquireRestore(sandboxId, leaseEpoch)
  }

  async trackAllocation(id: string) {
    if (this.row.cubeSandboxId === id) return
    if (!this.slot || !this.reservation) throw Error('sandbox-reservation-lost')
    try {
      await this.reservation.bind(id, true)
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err && err.statusCode === 409) throw err
      // The commit acknowledgement may have been lost. Retry only this reservation and VM.
      logWarn('SANDBOX_ALLOCATION_BIND_RETRY', { sandboxId: this.row.sandboxId, cubeSandboxId: id })
      this.unconfirmedAllocation = id
      await this.reservation.bind(id, true)
      this.unconfirmedAllocation = undefined
    }
    this.row = { ...this.row, cubeSandboxId: id, state: 'restoring' }
  }

  async abortCreation(runtime: SandboxRuntime) {
    const id = this.slot && (this.row.cubeSandboxId ?? this.unconfirmedAllocation)
    if (!id) return this.release('startup-failed', 'unbound')
    // The provider has now attempted cleanup. Preserve the ID for reconciliation unless gone.
    if (await runtime.probeState?.(id).catch(() => 'unknown') === 'missing') {
      if (this.unconfirmedAllocation) return this.release('startup-failed', 'unbound')
      return this.end('startup-failed')
    }
    if (this.unconfirmedAllocation) {
      await this.reservation?.bind(id, true).catch(() => {
        logWarn('SANDBOX_ALLOCATION_UNCONFIRMED', { sandboxId: this.row.sandboxId, cubeSandboxId: id })
      })
    }
  }

  async restore(handle: SandboxHandle) {
    if (handle.cubeSandboxId) await this.trackAllocation(handle.cubeSandboxId)
    const { backupEnabled, repoInitialized, leaseEpoch, lastSnapshotId, sessionPersist } = this.row
    if (!backupEnabled || !lastSnapshotId || (!this.backup && !this.requireGuestBackup)) return false
    if (!repoInitialized) throw Error('sandbox-repository-unavailable')
    const backup = this.requireBackup()
    try {
      await backup.restore(handle, leaseEpoch, lastSnapshotId, sessionPersist, this.profilePersist)
    } catch (err) {
      if (err instanceof GuestRestoreFailed) this.restoreFailed = true
      throw err
    }
    return true
  }

  private async startBackup(handle: SandboxHandle) {
    const { sandboxId, leaseEpoch, repoInitialized, sessionPersist } = this.row
    const backup = this.requireBackup()
    if (!repoInitialized) {
      // The proxy can commit before envd loses its reply. Never repeat the guest command here.
      let initError: unknown
      try { await backup.init(handle, leaseEpoch) } catch (error) { initError = error }
      const current = await this.store.get(sandboxId)
      if (!current?.repoInitialized || !current.backupEnabled ||
          current.ownerSub !== this.row.ownerSub || current.leaseEpoch !== leaseEpoch) {
        throw initError ?? Error('sandbox-init-unconfirmed')
      }
      this.row = current
    }
    // Don't expose a new persistent VM until the backup proxy has committed a recovery point.
    if (!this.row.lastSnapshotId) await this.snapshot(handle, true)
    await backup.start(handle, leaseEpoch, sessionPersist, this.profilePersist)
  }

  async bind(handle: SandboxHandle) {
    if (!this.reservation) await this.reserve()
    await this.reservation!.bind(handle.cubeSandboxId ?? handle.id)
  }

  async running(
    handle: SandboxHandle,
    runtime: SandboxRuntime,
    options: {
      clock: () => number
      restartingDsh: boolean
      dshPid?: number | null
      launchPath?: string | null
      envdTokenEnc?: string | null
      trafficTokenEnc?: string | null
      dshCookieEnc?: string | null
    },
  ) {
    const { clock, restartingDsh, ...fields } = options
    if (handle.ttlMs !== this.ttlMs) {
      handle.ttlMs = this.ttlMs
      if (!await runtime.extend(handle)) throw Error('sandbox-lost')
    }
    if (!this.slot || !handle.cubeSandboxId) await this.bind(handle)
    const cubeSandboxId = handle.cubeSandboxId ?? handle.id
    const wasLive = this.row.state === 'running' || this.row.state === 'pausing'
    const sameRun = restartingDsh && wasLive && this.row.cubeSandboxId === cubeSandboxId
    if (this.row.backupEnabled && !sameRun && (this.backup || this.requireGuestBackup)) await this.startBackup(handle)
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, {
      state: 'running',
      activatedAt: wasLive ? undefined : clock(),
      cubeSandboxId,
      templateId: String(handle.meta?.cubeTemplate ?? ''),
      vmCreatedAt: handle.createdAt,
      ...fields,
    })
    this.slot = undefined
  }

  async refresh(handle: SandboxHandle) {
    if (this.row.backupEnabled && (this.backup || this.requireGuestBackup))
      await this.requireBackup().refresh(handle, this.row.leaseEpoch, this.row.sessionPersist, this.profilePersist)
  }

  async snapshot(handle: SandboxHandle, periodic: boolean, syncedAt = Date.now()): Promise<SnapshotOutcome> {
    if (!this.row.backupEnabled || (!this.backup && !this.requireGuestBackup)) {
      return {
        kind: 'disabled',
        snapshotId: this.row.lastSnapshotId,
        skippedLargeFiles: this.row.oversizedSkippedCount,
        syncedAt: this.row.lastSyncedAt,
      }
    }
    const { sandboxId, leaseEpoch, sessionPersist } = this.row
    if (periodic) {
      const current = await this.store.get(sandboxId)
      if (current?.leaseEpoch !== leaseEpoch) throw Error('environment-lease-lost')
      this.row = current
      if (current.lastSnapshotId) {
        return {
          kind: 'reused',
          snapshotId: current.lastSnapshotId,
          skippedLargeFiles: current.oversizedSkippedCount,
          syncedAt: current.lastSyncedAt,
        }
      }
    }
    const result = await this.requireBackup().snapshot(handle, leaseEpoch, sessionPersist, this.profilePersist)
    const saved = await this.store.get(sandboxId)
    if (saved?.leaseEpoch !== leaseEpoch || saved.lastSnapshotId !== result.snapshotId)
      throw Error('sandbox-snapshot-unconfirmed')
    this.row = saved
    return {
      kind: 'created',
      snapshotId: this.row.lastSnapshotId,
      skippedLargeFiles: Math.max(saved.oversizedSkippedCount, result.skippedLargeFiles),
      syncedAt: saved.lastSyncedAt ?? syncedAt,
    }
  }

  async pausing() {
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, { state: 'pausing' })
  }

  async revertPausing() {
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, { state: 'running' })
  }

  async paused() {
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, { state: 'paused' })
    await this.release('paused')
    await this.store.release(this.row.sandboxId, this.row.leaseEpoch, 'paused')
  }

  async release(reason: string, scope?: 'unbound') {
    await this.slot?.release()
    this.slot = undefined
    await this.reservation?.release(reason, scope)
    this.reservation = undefined
  }

  async end(reason: string) {
    if (reason === 'lost' && this.protectedPause) {
      await this.store.release(this.row.sandboxId, this.row.leaseEpoch, reason)
    } else {
      this.row = await this.store.terminate(this.row, reason === 'startup-failed' && this.restoreFailed ? 'restore-failed' : reason)
    }
    this.reservation = undefined
    this.slot = undefined
  }
}
