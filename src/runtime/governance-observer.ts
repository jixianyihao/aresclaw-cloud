import type { UserGovernanceStore } from '../agent/governance.js'
import type { PoolLifecycleObserver } from './pool-types.js'

type EventOf<K extends keyof PoolLifecycleObserver> = Parameters<NonNullable<PoolLifecycleObserver[K]>>[0]

/** Records runtime and backup metrics alongside lifecycle transitions owned by Sandboxes. */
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
    if (!info.created || info.syncedAt == null) return
    return this.governance.catalog.recordSyncMetrics(info.user, info.sandboxId, {
      snapshotId: info.snapshotId,
      oversizedSkippedCount: info.oversizedSkippedCount,
      syncedAt: info.syncedAt,
      nextWakeAt: info.nextWakeAt,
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
