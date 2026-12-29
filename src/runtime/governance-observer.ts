import type { UserGovernanceStore } from '../agent/governance.js'
import type { PoolLifecycleObserver } from './pool-types.js'

type EventOf<K extends keyof PoolLifecycleObserver> = Parameters<NonNullable<PoolLifecycleObserver[K]>>[0]

/** Records runtime and storage metrics alongside lifecycle transitions owned by Sandboxes. */
export class GovernanceObserver implements PoolLifecycleObserver {
  constructor(private readonly governance: UserGovernanceStore) {}

  onStarted(info: EventOf<'onStarted'>) {
    return this.governance.catalog.recordStart(info.user, info.sandboxId, {
      countBoot: true,
      bootMs: info.bootMs,
    })
  }

  onResumed(info: EventOf<'onResumed'>) {
    return this.governance.catalog.recordStart(info.user, info.sandboxId, {
      countBoot: info.countBoot,
      bootMs: info.bootMs,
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

  onPaused(info: EventOf<'onPaused'>) {
    return this.governance.catalog.recordStop(info.user, info.sandboxId, info.runtimeSec)
  }

  async onStopped(info: EventOf<'onStopped'>) {
    await this.governance.catalog.recordStop(info.user, info.sandboxId, info.runtimeSec)
    if (info.reason === 'lost') {
      await this.governance.catalog.recordError(info.user, info.sandboxId, 'sandbox-lost', info.at)
    }
  }

  onError(info: EventOf<'onError'>) {
    return this.governance.catalog.recordError(info.user, info.sandboxId, info.error, info.at)
  }
}
