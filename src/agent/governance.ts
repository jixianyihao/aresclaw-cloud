import type { Database } from './db.js'
import type { BusinessTemplates, SandboxProfile } from './templates.js'
import {
  ensureGovernanceSchema,
  type ClusterOverview,
  type EffectiveUserPolicy,
  type PolicyAuditLog,
  type PolicyTier,
  type UserPolicyOverride,
} from './governance-schema.js'
import { PolicyStore } from './policy-store.js'
import { SandboxCatalog } from './sandbox-catalog.js'
import { ArtifactUsage, type ObjectListing } from './artifact-usage.js'

export * from './governance-schema.js'
export { PolicyStore } from './policy-store.js'
export { SandboxCatalog } from './sandbox-catalog.js'

/**
 * Thin facade composing `PolicyStore` (tier/user cooldown & quota rules + audit)
 * and `SandboxCatalog` (per-sandbox metrics and aggregate storage usage).
 */
export class UserGovernanceStore {
  private ready?: Promise<void>
  readonly policies: PolicyStore
  readonly catalog: SandboxCatalog

  constructor(private readonly db: Database, objects?: ObjectListing) {
    const ensure = () => this.ensure()
    this.policies = new PolicyStore(db, ensure)
    this.catalog = new SandboxCatalog(db, ensure, objects && new ArtifactUsage(objects))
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
  async profilePolicy(ownerSub: string, templates?: BusinessTemplates, options?: { boundCode?: string; mode?: 'inspect' }) {
    const override = await this.getUserPolicy(ownerSub)
    const code = options?.boundCode ?? override?.profileCode ?? undefined
    const profile = await templates?.profileForAccount(ownerSub, code, options?.mode)
    const effective = await this.policies.resolveEffectivePolicy(ownerSub, profile ?? (code ? { code } : undefined), override)
    return { profile, override, effective }
  }
  upsertUserPolicy(
    ownerSub: string,
    patch: Partial<Omit<UserPolicyOverride, 'ownerSub' | 'updatedAt' | 'updatedBy'>>,
    actor = 'admin',
  ): Promise<UserPolicyOverride> {
    return this.policies.upsertUserPolicy(ownerSub, patch, actor)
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

  recordArtifactDelta(ownerSub: string, sandboxId: string, delta: { countDelta: number; bytesDelta: number }) {
    return this.catalog.recordArtifactDelta(ownerSub, sandboxId, delta)
  }
  listSandboxes(filter?: Parameters<SandboxCatalog['listSandboxes']>[0]) {
    return this.catalog.listSandboxes(filter)
  }
  clusterOverview(): Promise<ClusterOverview> { return this.catalog.clusterOverview() }

  private async summaryPolicy(ownerSub: string, templates?: BusinessTemplates) {
    const override = await this.getUserPolicy(ownerSub)
    const profile = await templates?.describeAccount(ownerSub, override?.profileCode ?? undefined)
    const policy = await this.policies.resolveEffectivePolicy(ownerSub, profile, override)
    return { policy, profileUnavailable: profile?.profileUnavailable }
  }

  async getUserSandboxSummary(ownerSub: string, templates?: BusinessTemplates) {
    const [records, { policy, profileUnavailable }, usage] = await Promise.all([
      this.catalog.listForOwner(ownerSub),
      this.summaryPolicy(ownerSub, templates),
      this.catalog.storageUsage(ownerSub),
    ])
    const sandboxes = records.map(({ cube_sandbox_id: _private, ...sandbox }) => sandbox)
    const { filesBytes, sessionsBytes, artifactsBytes } = usage
    const totalBytes = filesBytes + sessionsBytes + artifactsBytes
    const quotaPct = policy.s3QuotaBytes > 0 ? +((totalBytes / policy.s3QuotaBytes) * 100).toFixed(1) : 0
    return {
      ownerSub,
      sandboxes,
      policy,
      profileUnavailable,
      storage: {
        filesBytes, sessionsBytes, artifactsBytes, totalBytes,
        workspaceUsageAvailable: false,
        quotaBytes: policy.s3QuotaBytes,
        quotaPct,
        warning: policy.s3QuotaBytes > 0 && totalBytes * 100 >= policy.s3QuotaBytes * 80,
      },
    }
  }
}
