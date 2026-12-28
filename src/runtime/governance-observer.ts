import type { UserGovernanceStore } from '../agent/governance.js'
import type { PoolLifecycleObserver } from './pool-types.js'

type EventOf<K extends keyof PoolLifecycleObserver> = Parameters<NonNullable<PoolLifecycleObserver[K]>>[0]

/** Lifecycle writes own the binding and state. The observer only records metrics
 * except in single-sandbox mode, where there is no lifecycle store. */
export class GovernanceObserver implements PoolLifecycleObserver {
  constructor(
    private readonly governance: UserGovernanceStore,
    private readonly managed: boolean,
  ) {}

  onStarted(info: EventOf<'onStarted'>) {
    return this.start(info, true)
  }

  onResumed(info: EventOf<'onResumed'>) {
    return this.start(info, info.countBoot)
  }

  private async start(info: EventOf<'onStarted'> | EventOf<'onResumed'>, countBoot: boolean) {
    const { user, sandboxId, handle, profile } = info
    if (!this.managed && user === sandboxId) {
      await this.governance.catalog.startDefault(user, {
        profileCode: profile?.code ?? handle.profileCode ?? 'standard',
        cubeSandboxId: handle.cubeSandboxId ?? null,
        templateId: handle.meta?.cubeTemplate ? String(handle.meta.cubeTemplate) : null,
        at: info.at,
      })
    }
    await this.governance.catalog.recordStart(user, sandboxId, {
      countBoot, bootMs: info.bootMs,
      cpuMcpu: this.managed ? undefined : profile?.defaultCpuMcpu,
      memMb: this.managed ? undefined : profile?.defaultMemMb,
    })
  }

  onSynced(info: EventOf<'onSynced'>) {
    const { manifest, index } = info
    const sessionsBytes = (manifest.sessionBlobs ?? []).reduce(
      (total, blob) => total + blob.bytes,
      manifest.dshStateBlob.bytes,
    )
    // Guest backups publish a placeholder archive. Its size is not a Restic usage measurement.
    return this.governance.catalog.recordSyncMetrics(info.user, info.sandboxId, {
      fileCount: info.guestSnapshot ? null : (index?.files.length ?? null),
      filesS3Bytes: info.guestSnapshot ? null : manifest.workspaceBlob.bytes,
      oversizedSkippedCount: info.oversizedSkippedCount,
      sessionCount: index?.sessions.length ?? null,
      sessionsS3Bytes: sessionsBytes,
      revision: manifest.revision,
      syncedAt: info.syncedAt,
      nextWakeAt: info.nextWakeAt ?? null,
    })
  }

  async onPaused(info: EventOf<'onPaused'>) {
    if (!this.managed && info.user === info.sandboxId) {
      await this.governance.catalog.stopDefault(info.user, 'paused', info.at)
    }
    await this.governance.catalog.recordStop(info.user, info.sandboxId, info.runtimeSec)
  }

  async onStopped(info: EventOf<'onStopped'>) {
    const { user, sandboxId } = info
    if (!this.managed && user === sandboxId) {
      await this.governance.catalog.stopDefault(user, 'terminated', info.at)
    }
    await this.governance.catalog.recordStop(user, sandboxId, info.runtimeSec)
    if (info.reason === 'lost') {
      await this.governance.catalog.recordError(user, sandboxId, 'sandbox-lost', info.at)
    }
  }

  async onError(info: EventOf<'onError'>) {
    if (!this.managed && info.user === info.sandboxId && info.state) {
      await this.governance.catalog.stopDefault(info.user, info.state === 'paused' ? 'paused' : 'terminated', info.at)
    }
    await this.governance.catalog.recordError(info.user, info.sandboxId, info.error, info.at)
  }

  async onActivityFlushed(userActivity: Map<string, number>) {
    if (!this.managed) await this.governance.catalog.touchDefaults(userActivity)
  }
}
