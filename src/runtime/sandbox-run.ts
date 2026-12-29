import type { SandboxProfile } from '../agent/templates.js'
import type { Reservation, SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { GuestBackup } from './guest-backup.js'
import { lifecycleTiming, type SandboxPolicy } from './lifecycle-policy.js'
import type { SandboxHandle, SandboxRuntime } from './types.js'

export type BackupControl = Pick<GuestBackup, 'start' | 'stop' | 'refresh' | 'snapshot' | 'restore' | 'init'>

// The DB fences quota and restore commits by (sandboxId, leaseEpoch).
export class SandboxRun {
  private reservation?: Reservation
  private slot?: { release(): Promise<void> }
  private backupUnconfirmed = false
  skippedLargeFiles = 0

  constructor(
    readonly store: Sandboxes,
    public row: SandboxRecord,
    private readonly backup?: BackupControl,
    readonly profile?: SandboxProfile,
  ) {}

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
    if (this.row.backupEnabled) this.requireBackup()
    const { sandboxId, ownerSub, leaseEpoch, poolLabel } = this.row
    this.reservation ??= await this.store.reserve({
      principalType: 'human',
      principalId: ownerSub,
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
    if (!backupEnabled || !lastSnapshotId) return false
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
    options: { clock: () => number; restartingDsh: boolean; ttlMs?: number; trafficTokenEnc?: string | null; dshCookieEnc?: string | null },
  ) {
    const { clock, restartingDsh, ttlMs, ...secrets } = options
    const desiredTtlMs = ttlMs ?? this.ttlMs
    if (handle.ttlMs !== desiredTtlMs) {
      handle.ttlMs = desiredTtlMs
      if (!await runtime.extend(handle)) throw Error('sandbox-lost')
    }
    await this.bind(handle)
    const cubeSandboxId = handle.cubeSandboxId ?? handle.id
    // After a failed stop checkpoint, keep DSH recoverable even if backup-proxy is down.
    // Re-start backup whenever this is a new run or a previous rollback left backup unconfirmed.
    const sameRun = restartingDsh && this.row.state === 'running' && this.row.cubeSandboxId === cubeSandboxId
    if (this.row.backupEnabled && (!sameRun || this.backupUnconfirmed)) {
      if (sameRun) {
        try {
          await this.startBackup(handle)
          this.backupUnconfirmed = false
        } catch {
          this.backupUnconfirmed = true
        }
      } else {
        await this.startBackup(handle)
        this.backupUnconfirmed = false
      }
    }
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, {
      state: 'running',
      activatedAt: this.row.state === 'running' ? undefined : clock(),
      cubeSandboxId,
      templateId: String(handle.meta?.cubeTemplate ?? ''),
      ...secrets,
    })
    this.slot = undefined
  }

  async refresh(handle: SandboxHandle) {
    if (!this.row.backupEnabled) return
    if (this.backupUnconfirmed) {
      await this.startBackup(handle)
      this.backupUnconfirmed = false
      return
    }
    await this.requireBackup().refresh(handle, this.row.leaseEpoch, this.row.sessionPersist, this.profilePersist)
  }

  async snapshot(handle: SandboxHandle, periodic: boolean) {
    if (!this.row.backupEnabled) return
    if (this.backupUnconfirmed) {
      await this.startBackup(handle)
      this.backupUnconfirmed = false
    }
    const { sandboxId, leaseEpoch, sessionPersist } = this.row
    // The guest daemon debounces normal writes. Only force a snapshot at explicit barriers.
    if (periodic) {
      const current = await this.store.get(sandboxId)
      if (current?.leaseEpoch !== leaseEpoch) throw Error('environment-lease-lost')
      this.row = current
      if (current.lastSnapshotId) return current.lastSnapshotId
    }
    const result = await this.requireBackup().snapshot(handle, leaseEpoch, sessionPersist, this.profilePersist)
    this.skippedLargeFiles = result.skippedLargeFiles
    const saved = await this.store.get(sandboxId)
    if (saved?.leaseEpoch !== leaseEpoch || saved.lastSnapshotId !== result.snapshotId)
      throw Error('sandbox-snapshot-unconfirmed')
    this.row = saved
    return saved.lastSnapshotId
  }

  async change(handle: SandboxHandle, runtime: SandboxRuntime, policy: SandboxPolicy, expectedVersion: number) {
    const previous = this.row
    if (previous.version !== expectedVersion) throw Error('sandbox-policy-conflict')
    if (policy.backupEnabled) this.requireBackup()
    if (previous.backupEnabled && !policy.backupEnabled) await this.snapshot(handle, false)
    this.row = await this.store.setPolicy(previous.sandboxId, policy, expectedVersion, previous.leaseEpoch)
    try {
      if (previous.backupEnabled && !policy.backupEnabled)
        await this.requireBackup().stop(handle, previous.leaseEpoch)
      if (policy.backupEnabled) await this.startBackup(handle)
      handle.ttlMs = this.ttlMs
      if (!await runtime.extend(handle)) throw Error('sandbox-lost')
      return this.row
    } catch (error) {
      // Revert only the policy generation that failed. Never overwrite a later edit.
      this.row = await this.store.setPolicy(previous.sandboxId, previous, this.row.version, previous.leaseEpoch)
      handle.ttlMs = this.ttlMs
      if (previous.backupEnabled) {
        try {
          await this.startBackup(handle)
          this.backupUnconfirmed = false
        } catch {
          this.backupUnconfirmed = true
        }
      } else if (policy.backupEnabled) {
        await this.requireBackup().stop(handle, previous.leaseEpoch).catch(() => {})
      }
      await runtime.extend(handle)
      throw error
    }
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
