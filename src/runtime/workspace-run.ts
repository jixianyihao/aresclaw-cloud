import type { Reservation, Workspace, Workspaces } from '../agent/workspaces.js'
import type { GuestBackup } from './guest-backup.js'
import { lifecycleTiming, type WorkspacePolicy } from './lifecycle-policy.js'
import type { SandboxHandle, SandboxRuntime } from './types.js'

export type BackupControl = Pick<GuestBackup, 'start' | 'stop' | 'refresh' | 'snapshot' | 'restore' | 'init'>

// One instance per owner lease. The DB fences quota and restore commits by the same epoch.
export class WorkspaceRun {
  private reservation?: Reservation
  private slot?: { release(): Promise<void> }
  skippedLargeFiles = 0

  constructor(
    readonly store: Workspaces,
    public row: Workspace,
    private readonly backup?: BackupControl,
  ) {}

  get timing() { return lifecycleTiming(this.row) }
  get ttlMs() { return this.timing.timeoutSeconds * 1000 }
  get protectedPause() { return this.row.idlePolicy === 'pause' && !this.row.backupEnabled }

  private requireBackup() {
    if (!this.backup) throw Error('workspace-backup-unavailable')
    return this.backup
  }

  async reserve() {
    if (this.row.backupEnabled) this.requireBackup()
    const { workspaceId, leaseEpoch } = this.row
    this.reservation ??= await this.store.reserve({
      principalType: 'human', principalId: this.row.ownerSub, workspaceId, leaseEpoch, ttlMs: 420_000,
    })
  }

  async beginCreation() {
    const { workspaceId, leaseEpoch, sandboxId, state } = this.row
    if (state === 'paused' && this.protectedPause) throw Error('workspace-pause-unavailable')
    if (sandboxId) {
      await this.end('lost')
      await this.reserve()
    }
    this.slot = await this.store.acquireRestore(workspaceId, leaseEpoch)
  }

  async restore(handle: SandboxHandle) {
    const { backupEnabled, repoInitialized, leaseEpoch, lastSnapshotId, sessionPersist } = this.row
    if (!backupEnabled || !lastSnapshotId) return false
    if (!repoInitialized) throw Error('workspace-repository-unavailable')
    await this.requireBackup().restore(handle, leaseEpoch, lastSnapshotId, sessionPersist)
    return true
  }

  private async startBackup(handle: SandboxHandle) {
    const { leaseEpoch, repoInitialized, sessionPersist } = this.row
    const backup = this.requireBackup()
    if (!repoInitialized) {
      await backup.init(handle, leaseEpoch)
      const current = await this.store.get(handle.user)
      if (!current?.repoInitialized || current.leaseEpoch !== leaseEpoch) throw Error('workspace-init-unconfirmed')
      this.row = current
    }
    await backup.start(handle, leaseEpoch, sessionPersist)
  }

  async running(handle: SandboxHandle, runtime: SandboxRuntime) {
    if (handle.ttlMs !== this.ttlMs) {
      handle.ttlMs = this.ttlMs
      if (!await runtime.extend(handle)) throw Error('workspace-sandbox-lost')
    }
    await this.reservation!.bind(handle.id)
    if (this.row.backupEnabled) await this.startBackup(handle)
    this.row = await this.store.update(handle.user, this.row.leaseEpoch, {
      state: 'running', sandboxId: handle.id, templateId: String(handle.meta?.cubeTemplate ?? ''),
    })
    this.slot = undefined
  }

  async refresh(handle: SandboxHandle) {
    if (this.row.backupEnabled)
      await this.requireBackup().refresh(handle, this.row.leaseEpoch, this.row.sessionPersist)
  }

  async snapshot(handle: SandboxHandle, periodic: boolean) {
    if (!this.row.backupEnabled) return
    const { leaseEpoch, sessionPersist } = this.row
    // The guest daemon debounces normal writes. Only force a snapshot at explicit barriers.
    if (periodic) {
      const current = await this.store.get(handle.user)
      if (current?.leaseEpoch !== leaseEpoch) throw Error('environment-lease-lost')
      this.row = current
      if (current.lastSnapshotId) return current.lastSnapshotId
    }
    const result = await this.requireBackup().snapshot(handle, leaseEpoch, sessionPersist)
    this.skippedLargeFiles = result.skippedLargeFiles
    const saved = await this.store.get(handle.user)
    if (saved?.leaseEpoch !== leaseEpoch || saved.lastSnapshotId !== result.snapshotId)
      throw Error('workspace-snapshot-unconfirmed')
    this.row = saved
    return saved.lastSnapshotId
  }

  async change(handle: SandboxHandle, runtime: SandboxRuntime, policy: WorkspacePolicy, expectedVersion: number) {
    const previous = this.row
    if (previous.version !== expectedVersion) throw Error('workspace-policy-conflict')
    if (policy.backupEnabled) this.requireBackup()
    if (previous.backupEnabled && !policy.backupEnabled) await this.snapshot(handle, false)
    this.row = await this.store.setPolicy(handle.user, policy, expectedVersion, previous.leaseEpoch)
    try {
      if (previous.backupEnabled && !policy.backupEnabled)
        await this.requireBackup().stop(handle, previous.leaseEpoch)
      if (policy.backupEnabled) await this.startBackup(handle)
      handle.ttlMs = this.ttlMs
      if (!await runtime.extend(handle)) throw Error('workspace-sandbox-lost')
      return this.row
    } catch (error) {
      // Revert only the policy generation that failed. Never overwrite a later edit.
      this.row = await this.store.setPolicy(handle.user, previous, this.row.version, previous.leaseEpoch)
      handle.ttlMs = this.ttlMs
      if (previous.backupEnabled) await this.startBackup(handle)
      else if (policy.backupEnabled) await this.requireBackup().stop(handle, previous.leaseEpoch)
      await runtime.extend(handle)
      throw error
    }
  }

  async paused() {
    this.row = await this.store.update(this.row.workspaceId, this.row.leaseEpoch, { state: 'paused' })
    await this.release('paused')
  }

  async release(reason: string) {
    await this.slot?.release()
    this.slot = undefined
    await this.reservation?.release(reason)
    this.reservation = undefined
  }

  async end(reason: string) {
    const { workspaceId, leaseEpoch } = this.row
    if (!(reason === 'lost' && this.protectedPause && this.row.state === 'paused'))
      this.row = await this.store.update(workspaceId, leaseEpoch, { state: 'terminated' })
    await this.store.release(workspaceId, leaseEpoch, reason)
    this.reservation = undefined
    this.slot = undefined
  }
}
