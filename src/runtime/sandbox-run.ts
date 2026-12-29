import type { SandboxProfile } from '../agent/templates.js'
import type { Reservation, SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { GuestBackup } from './guest-backup.js'
import { lifecycleTiming } from './lifecycle-policy.js'
import type { SandboxHandle, SandboxRuntime } from './types.js'

export type BackupControl = Pick<GuestBackup, 'start' | 'stop' | 'refresh' | 'snapshot' | 'restore' | 'init'>

export interface SnapshotOutcome {
  kind: 'created' | 'reused' | 'disabled'
  snapshotId: string | null
  skippedLargeFiles: number
  syncedAt: number | null
}

// The DB fences quota and restore commits by (sandboxId, leaseEpoch).
export class SandboxRun {
  private reservation?: Reservation
  private slot?: { release(): Promise<void> }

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
  get protectedPause() { return this.row.state === 'paused' && !this.row.backupEnabled }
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
    if (cubeSandboxId) {
      await this.end('lost')
      await this.reserve()
    }
    this.slot = await this.store.acquireRestore(sandboxId, leaseEpoch)
  }

  async restore(handle: SandboxHandle) {
    const { backupEnabled, repoInitialized, leaseEpoch, lastSnapshotId, sessionPersist } = this.row
    if (!backupEnabled || !lastSnapshotId || (!this.backup && !this.requireGuestBackup)) return false
    if (!repoInitialized) throw Error('sandbox-repository-unavailable')
    await this.requireBackup().restore(handle, leaseEpoch, lastSnapshotId, sessionPersist, this.profilePersist)
    return true
  }

  private async startBackup(handle: SandboxHandle) {
    const { sandboxId, leaseEpoch, repoInitialized, sessionPersist } = this.row
    const backup = this.requireBackup()
    if (!repoInitialized) {
      await backup.init(handle, leaseEpoch)
      const current = await this.store.get(sandboxId)
      if (!current?.repoInitialized || current.leaseEpoch !== leaseEpoch) throw Error('sandbox-init-unconfirmed')
      this.row = current
    }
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
    await this.bind(handle)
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
    this.row = await this.store.update(sandboxId, leaseEpoch, {
      oversizedSkippedCount: result.skippedLargeFiles,
      lastSyncedAt: syncedAt,
    })
    return {
      kind: 'created',
      snapshotId: this.row.lastSnapshotId,
      skippedLargeFiles: result.skippedLargeFiles,
      syncedAt,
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
    const { sandboxId, leaseEpoch } = this.row
    if (!(reason === 'lost' && this.protectedPause))
      this.row = await this.store.update(sandboxId, leaseEpoch, { state: 'terminated' })
    await this.store.release(sandboxId, leaseEpoch, reason)
    this.reservation = undefined
    this.slot = undefined
  }
}
