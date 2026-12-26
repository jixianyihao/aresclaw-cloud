import type { UserGovernanceStore } from '../agent/governance.js'
import type { PoolLifecycleObserver } from './pool-types.js'

/**
 * Decoupled lifecycle observer that mirrors sandbox state transitions, runtime duration,
 * project changes, activity timestamps, and S3 asset metrics into `UserGovernanceStore`.
 * Any failure is swallowed so non-critical telemetry never disrupts sandbox availability.
 */
export class GovernanceObserver implements PoolLifecycleObserver {
  constructor(private readonly governance: UserGovernanceStore) {}

  async onStarted(info: Parameters<NonNullable<PoolLifecycleObserver['onStarted']>>[0]): Promise<void> {
    await this.governance.syncSandboxRuntime(info.user, {
      profileCode: info.profile?.code ?? info.handle.profileCode ?? 'standard',
      sandboxId: info.handle.id,
      cubeSandboxId: info.handle.cubeSandboxId ?? null,
      templateId: info.handle.meta?.cubeTemplate ? String(info.handle.meta.cubeTemplate) : null,
      sandboxState: 'running',
      cpuMcpu: info.profile?.defaultCpuMcpu ?? 1000,
      memMb: info.profile?.defaultMemMb ?? 2048,
      leaseEpoch: info.leaseEpoch,
      lastActiveAt: info.at,
      pausedAt: null,
      lastBootMs: info.bootMs,
      bootIncrement: 1,
      lastError: null,
    }).catch(() => {})
  }

  async onResumed(info: Parameters<NonNullable<PoolLifecycleObserver['onResumed']>>[0]): Promise<void> {
    await this.governance.syncSandboxRuntime(info.user, {
      profileCode: info.profile?.code ?? info.handle.profileCode ?? 'standard',
      sandboxId: info.handle.id,
      cubeSandboxId: info.handle.cubeSandboxId ?? null,
      ...(info.profile ? { cpuMcpu: info.profile.defaultCpuMcpu, memMb: info.profile.defaultMemMb } : {}),
      sandboxState: 'running',
      lastActiveAt: info.at,
      pausedAt: null,
      ...(info.bootMs !== undefined ? { lastBootMs: info.bootMs } : {}),
      ...(info.countBoot ? { bootIncrement: 1 } : {}),
      lastError: null,
    }).catch(() => {})
  }

  async onSynced(info: Parameters<NonNullable<PoolLifecycleObserver['onSynced']>>[0]): Promise<void> {
    const sessionsBytes = (info.manifest.sessionBlobs ?? []).reduce(
      (total, blob) => total + blob.bytes,
      info.manifest.dshStateBlob.bytes,
    )
    await this.governance.recordSyncMetrics(info.user, {
      projectId: info.workspaceId,
      projectName: info.projectName,
      s3RepoPrefix: info.workspaceId === info.user
        ? `users/${info.user}`
        : `users/${info.user}/workspaces/${info.workspaceId}`,
      lastSnapshotId: info.guestSnapshot ?? null,
      mountState: 'mounted',
      fileCount: info.index?.files.length ?? 0,
      projectS3Bytes: info.manifest.workspaceBlob.bytes,
      oversizedSkippedCount: info.oversizedSkippedCount,
      sessionCount: info.index?.sessions.length ?? 0,
      sessionsS3Bytes: sessionsBytes,
      revision: info.manifest.revision,
      syncedAt: info.syncedAt,
    }).catch(() => {})
    if (info.nextWakeAt !== undefined) {
      await this.governance.syncSandboxRuntime(info.user, { nextWakeAt: info.nextWakeAt }).catch(() => {})
    }
  }

  async onPaused(info: Parameters<NonNullable<PoolLifecycleObserver['onPaused']>>[0]): Promise<void> {
    await this.governance.syncSandboxRuntime(info.user, {
      sandboxState: 'paused',
      pausedAt: info.at,
      addRuntimeSec: info.runtimeSec,
    }).catch(() => {})
  }

  async onStopped(info: Parameters<NonNullable<PoolLifecycleObserver['onStopped']>>[0]): Promise<void> {
    await this.governance.syncSandboxRuntime(info.user, {
      sandboxState: 'stopped',
      sandboxId: null,
      cubeSandboxId: null,
      pausedAt: null,
      ...(info.runtimeSec > 0 ? { addRuntimeSec: info.runtimeSec } : {}),
      ...(info.reason === 'lost' ? { lastError: 'sandbox-lost', lastErrorAt: info.at } : {}),
    }).catch(() => {})
  }

  async onError(info: Parameters<NonNullable<PoolLifecycleObserver['onError']>>[0]): Promise<void> {
    await this.governance.syncSandboxRuntime(info.user, {
      ...(info.state ? { sandboxState: info.state } : {}),
      ...(info.state === 'stopped' ? { sandboxId: null, cubeSandboxId: null } : {}),
      lastError: info.error.slice(0, 200),
      lastErrorAt: info.at,
    }).catch(() => {})
  }

  async onProjectCreated(info: { user: string; workspaceId: string; name: string }): Promise<void> {
    await this.governance.recordSyncMetrics(info.user, {
      projectId: info.workspaceId,
      projectName: info.name,
      s3RepoPrefix: `users/${info.user}/workspaces/${info.workspaceId}`,
      mountState: 'cloud_only',
    }).catch(() => {})
  }

  async onProjectDeleted(info: { user: string; workspaceId: string }): Promise<void> {
    await this.governance.deleteProjectRecord(info.user, info.workspaceId).catch(() => {})
  }

  async onActivityFlushed(userActivity: Map<string, number>): Promise<void> {
    if (userActivity.size > 0) {
      await this.governance.touchActivities(userActivity).catch(() => {})
    }
  }
}
