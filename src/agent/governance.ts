import type { Database } from './db.js'
import type { SandboxProfile } from './templates.js'
import {
  ensureGovernanceSchema,
  type ClusterOverview,
  type EffectiveUserPolicy,
  type PolicyAuditLog,
  type PolicyTier,
  type SandboxRuntimePatch,
  type SandboxState,
  type SyncMetricsInput,
  type UserPolicyOverride,
  type UserProjectRecord,
  type UserSandboxRecord,
} from './governance-schema.js'
import { PolicyStore } from './policy-store.js'
import { SandboxCatalog } from './sandbox-catalog.js'

export * from './governance-schema.js'
export { PolicyStore } from './policy-store.js'
export { SandboxCatalog } from './sandbox-catalog.js'

/**
 * Thin facade composing `PolicyStore` (tier/user cooldown & quota rules + audit)
 * and `SandboxCatalog` (per-user sandbox profiles, projects, S3 accounting, overview).
 */
export class UserGovernanceStore {
  private ready?: Promise<void>
  readonly policies: PolicyStore
  readonly catalog: SandboxCatalog

  constructor(private readonly db: Database) {
    const ensure = () => this.ensure()
    this.policies = new PolicyStore(db, ensure)
    this.catalog = new SandboxCatalog(db, ensure)
  }

  ensure(): Promise<void> {
    return this.ready ??= ensureGovernanceSchema(this.db).catch((err) => {
      this.ready = undefined
      throw err
    })
  }

  listTiers(): Promise<PolicyTier[]> { return this.policies.listTiers() }
  getTier(tierCode: string): Promise<PolicyTier | null> { return this.policies.getTier(tierCode) }
  upsertTier(input: Omit<PolicyTier, 'updatedAt'>, actor = 'admin'): Promise<PolicyTier> {
    return this.policies.upsertTier(input, actor)
  }
  getUserPolicy(ownerSub: string): Promise<UserPolicyOverride | null> { return this.policies.getUserPolicy(ownerSub) }
  async upsertUserPolicy(
    ownerSub: string,
    patch: Partial<Omit<UserPolicyOverride, 'ownerSub' | 'updatedAt' | 'updatedBy'>>,
    actor = 'admin',
  ): Promise<UserPolicyOverride> {
    const saved = await this.policies.upsertUserPolicy(ownerSub, patch, actor)
    await this.catalog.syncSandboxRuntime(ownerSub, {
      ...(saved.department !== null ? { department: saved.department } : {}),
      ...(saved.tierCode !== null ? { tierCode: saved.tierCode } : {}),
      ...(saved.profileCode !== null ? { profileCode: saved.profileCode } : {}),
    })
    return saved
  }
  deleteUserPolicy(ownerSub: string, actor = 'admin'): Promise<boolean> {
    return this.policies.deleteUserPolicy(ownerSub, actor)
  }
  resolveEffectivePolicy(ownerSub: string, profile?: Partial<SandboxProfile>): Promise<EffectiveUserPolicy> {
    return this.policies.resolveEffectivePolicy(ownerSub, profile)
  }
  listAuditLogs(targetType?: 'tier' | 'user' | 'profile', targetId?: string, limit = 50): Promise<PolicyAuditLog[]> {
    return this.policies.listAuditLogs(targetType, targetId, limit)
  }

  getUserSandbox(ownerSub: string): Promise<UserSandboxRecord | null> { return this.catalog.getUserSandbox(ownerSub) }
  syncSandboxRuntime(ownerSub: string, patch: SandboxRuntimePatch): Promise<UserSandboxRecord> {
    return this.catalog.syncSandboxRuntime(ownerSub, patch)
  }
  touchActivities(activity: Map<string, number>): Promise<void> { return this.catalog.touchActivities(activity) }
  recordSyncMetrics(ownerSub: string, input: SyncMetricsInput): Promise<UserSandboxRecord> {
    return this.catalog.recordSyncMetrics(ownerSub, input)
  }
  deleteProjectRecord(ownerSub: string, projectId: string): Promise<UserSandboxRecord> {
    return this.catalog.deleteProjectRecord(ownerSub, projectId)
  }
  recordArtifactDelta(ownerSub: string, delta: { countDelta: number; bytesDelta: number }): Promise<UserSandboxRecord> {
    return this.catalog.recordArtifactDelta(ownerSub, delta)
  }
  listProjects(ownerSub: string): Promise<UserProjectRecord[]> { return this.catalog.listProjects(ownerSub) }
  listSandboxes(filter?: {
    state?: SandboxState
    tierCode?: string
    profileCode?: string
    department?: string
    sortBy?: 's3_total_bytes' | 'last_active_at' | 'boot_count'
    limit?: number
    offset?: number
  }): Promise<UserSandboxRecord[]> {
    return this.catalog.listSandboxes(filter)
  }
  clusterOverview(): Promise<ClusterOverview> { return this.catalog.clusterOverview() }

  async getUserSandboxSummary(ownerSub: string, profile?: Partial<SandboxProfile>) {
    await this.ensure()
    const [sandbox, policy, projects] = await Promise.all([
      this.catalog.getUserSandbox(ownerSub),
      this.policies.resolveEffectivePolicy(ownerSub, profile),
      this.catalog.listProjects(ownerSub),
    ])
    const s3Used = sandbox?.s3TotalBytes ?? 0
    const quotaPct = policy.s3QuotaBytes > 0 ? +((s3Used / policy.s3QuotaBytes) * 100).toFixed(1) : 0
    return {
      ownerSub,
      sandbox,
      policy,
      projects,
      storage: {
        projectsBytes: sandbox?.projectsS3Bytes ?? 0,
        sessionsBytes: sandbox?.sessionsS3Bytes ?? 0,
        artifactsBytes: sandbox?.artifactsS3Bytes ?? 0,
        totalBytes: s3Used,
        quotaBytes: policy.s3QuotaBytes,
        quotaPct,
        warning: quotaPct >= 80,
      },
    }
  }
}
