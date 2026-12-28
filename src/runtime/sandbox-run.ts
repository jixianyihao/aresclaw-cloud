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
  skippedLargeFiles = 0

  constructor(
    readonly store: Sandboxes,
    public row: SandboxRecord,
    private readonly backup?: BackupControl,
    readonly profile?: SandboxProfile,
  ) {}

  get timing() {
    const base = lifecycleTiming(this.row)
    if (!this.profile || this.row.idlePolicy !== 'pause') return base
    const idleMs = this.profile.idlePauseSec != null ? this.profile.idlePauseSec * 1000 : base.idleMs
    const pauseRetentionMs = this.profile.pauseRetentionSec != null ? this.profile.pauseRetentionSec * 1000 : base.pauseRetentionMs
    return {
      ...base,
      idleMs,
      pauseRetentionMs,
      timeoutSeconds: idleMs ? Math.max(base.timeoutSeconds, Math.ceil(idleMs / 1000) + 300) : base.timeoutSeconds,
    }
  }
  get ttlMs() { return this.timing.timeoutSeconds * 1000 }
  get protectedPause() { return this.row.idlePolicy === 'pause' && !this.row.backupEnabled }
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
    const { sandboxId, leaseEpoch, cubeSandboxId, state } = this.row
    if (state === 'paused' && this.protectedPause) throw Error('sandbox-pause-unavailable')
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

  async running(
    handle: SandboxHandle,
    runtime: SandboxRuntime,
    secrets?: { trafficTokenEnc?: string | null; dshCookieEnc?: string | null; envdTokenEnc?: string | null },
  ) {
    if (handle.ttlMs !== this.ttlMs) {
      handle.ttlMs = this.ttlMs
      if (!await runtime.extend(handle)) throw Error('sandbox-lost')
    }
    if (!this.reservation) await this.reserve()
    const cubeSandboxId = handle.cubeSandboxId ?? handle.id
    await this.reservation!.bind(cubeSandboxId)
    if (this.row.backupEnabled) await this.startBackup(handle)
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, {
      state: 'running',
      cubeSandboxId,
      templateId: String(handle.meta?.cubeTemplate ?? ''),
      ...(secrets?.trafficTokenEnc !== undefined ? { trafficTokenEnc: secrets.trafficTokenEnc } : {}),
      ...(secrets?.dshCookieEnc !== undefined ? { dshCookieEnc: secrets.dshCookieEnc } : {}),
      ...(secrets?.envdTokenEnc !== undefined ? { envdTokenEnc: secrets.envdTokenEnc } : {}),
    })
    this.slot = undefined
  }

  async refresh(handle: SandboxHandle) {
    if (this.row.backupEnabled)
      await this.requireBackup().refresh(handle, this.row.leaseEpoch, this.row.sessionPersist, this.profilePersist)
  }

  async snapshot(handle: SandboxHandle, periodic: boolean) {
    if (!this.row.backupEnabled) return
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
      if (previous.backupEnabled) await this.startBackup(handle)
      else if (policy.backupEnabled) await this.requireBackup().stop(handle, previous.leaseEpoch)
      await runtime.extend(handle)
      throw error
    }
  }

  async paused() {
    this.row = await this.store.update(this.row.sandboxId, this.row.leaseEpoch, { state: 'paused' })
    await this.release('paused')
    await this.store.release(this.row.sandboxId, this.row.leaseEpoch, 'paused')
  }

  async release(reason: string) {
    await this.slot?.release()
    this.slot = undefined
    await this.reservation?.release(reason)
    this.reservation = undefined
  }

  async end(reason: string) {
    const { sandboxId, leaseEpoch } = this.row
    if (!(reason === 'lost' && this.protectedPause && this.row.state === 'paused'))
      this.row = await this.store.update(sandboxId, leaseEpoch, { state: 'terminated' })
    await this.store.release(sandboxId, leaseEpoch, reason)
    this.reservation = undefined
    this.slot = undefined
  }
}
