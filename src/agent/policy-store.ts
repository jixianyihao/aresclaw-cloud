import { randomUUID } from 'node:crypto'
import type { Database } from './db.js'
import { BUILTIN_PROFILES, type SandboxProfile } from './templates.js'
import {
  asText,
  asTimeReq,
  boolParam,
  mapTier,
  mapUserPolicy,
  utcIso,
  type EffectiveUserPolicy,
  type IdlePolicy,
  type Param,
  type PolicyAuditLog,
  type PolicySource,
  type PolicyTier,
  type UserPolicyOverride,
} from './governance-schema.js'

/**
 * Owns tiered default policies (`policy_tiers`), per-user overrides (`user_policies`),
 * 3-layer precedence resolution (`user > tier > profile`), and immutable policy audit logs.
 */
export class PolicyStore {
  constructor(
    private readonly db: Database,
    private readonly ensureSchema: () => Promise<void>,
  ) {}

  async listTiers(): Promise<PolicyTier[]> {
    await this.ensureSchema()
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM policy_tiers ORDER BY tier_code ASC',
    )
    return rows.map(mapTier)
  }

  async getTier(tierCode: string): Promise<PolicyTier | null> {
    await this.ensureSchema()
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM policy_tiers WHERE tier_code=?',
      tierCode,
    )
    return rows[0] ? mapTier(rows[0]) : null
  }

  async upsertTier(input: Omit<PolicyTier, 'updatedAt'>, actor = 'admin'): Promise<PolicyTier> {
    await this.ensureSchema()
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(input.tierCode)) {
      throw Object.assign(new Error('invalid-tier-code'), { statusCode: 400 })
    }
    if (input.idlePolicy !== 'none' && input.idlePolicy !== 'pause' && input.idlePolicy !== 'kill') {
      throw Object.assign(new Error('invalid-idle-policy'), { statusCode: 400 })
    }
    if (input.idlePauseSec !== null && (!Number.isSafeInteger(input.idlePauseSec) || input.idlePauseSec <= 0)) {
      throw Object.assign(new Error('invalid-idle-pause-sec'), { statusCode: 400 })
    }
    if (input.pauseRetentionSec !== null && (!Number.isSafeInteger(input.pauseRetentionSec) || input.pauseRetentionSec < 0)) {
      throw Object.assign(new Error('invalid-pause-retention-sec'), { statusCode: 400 })
    }
    const before = await this.getTier(input.tierCode)
    const now = utcIso(Date.now())!
    await this.db.write(`tier:${input.tierCode}`, async (rows) => {
      await rows(
        `INSERT INTO policy_tiers (
          tier_code, name, idle_policy, idle_pause_sec, pause_retention_sec,
          s3_quota_bytes, max_projects, default_cpu_mcpu, default_mem_mb,
          schedule_enabled, warm_standby_enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tier_code) DO UPDATE SET
          name=excluded.name,
          idle_policy=excluded.idle_policy,
          idle_pause_sec=excluded.idle_pause_sec,
          pause_retention_sec=excluded.pause_retention_sec,
          s3_quota_bytes=excluded.s3_quota_bytes,
          max_projects=excluded.max_projects,
          default_cpu_mcpu=excluded.default_cpu_mcpu,
          default_mem_mb=excluded.default_mem_mb,
          schedule_enabled=excluded.schedule_enabled,
          warm_standby_enabled=excluded.warm_standby_enabled,
          updated_at=excluded.updated_at`,
        input.tierCode, input.name.trim() || input.tierCode, input.idlePolicy,
        input.idlePolicy === 'none' ? null : input.idlePauseSec,
        input.idlePolicy === 'none' ? null : input.pauseRetentionSec,
        input.s3QuotaBytes, input.maxProjects, input.defaultCpuMcpu, input.defaultMemMb,
        boolParam(this.db, input.scheduleEnabled), boolParam(this.db, input.warmStandbyEnabled), now,
      )
    })
    const after = (await this.getTier(input.tierCode))!
    await this.audit('tier', input.tierCode, actor, before ? 'update' : 'create', before, after)
    return after
  }

  async getUserPolicy(ownerSub: string): Promise<UserPolicyOverride | null> {
    await this.ensureSchema()
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM user_policies WHERE owner_sub=?',
      ownerSub,
    )
    return rows[0] ? mapUserPolicy(rows[0]) : null
  }

  async upsertUserPolicy(
    ownerSub: string,
    patch: Partial<Omit<UserPolicyOverride, 'ownerSub' | 'updatedAt' | 'updatedBy'>>,
    actor = 'admin',
  ): Promise<UserPolicyOverride> {
    await this.ensureSchema()
    if (!ownerSub || ownerSub.length > 128) {
      throw Object.assign(new Error('invalid-owner'), { statusCode: 400 })
    }
    const before = await this.getUserPolicy(ownerSub)
    const merged: Omit<UserPolicyOverride, 'updatedAt'> = {
      ownerSub,
      department: patch.department !== undefined ? patch.department : (before?.department ?? null),
      tierCode: patch.tierCode !== undefined ? patch.tierCode : (before?.tierCode ?? null),
      profileCode: patch.profileCode !== undefined ? patch.profileCode : (before?.profileCode ?? null),
      idlePolicy: patch.idlePolicy !== undefined ? patch.idlePolicy : (before?.idlePolicy ?? null),
      idlePauseSec: patch.idlePauseSec !== undefined ? patch.idlePauseSec : (before?.idlePauseSec ?? null),
      pauseRetentionSec: patch.pauseRetentionSec !== undefined ? patch.pauseRetentionSec : (before?.pauseRetentionSec ?? null),
      cpuMcpu: patch.cpuMcpu !== undefined ? patch.cpuMcpu : (before?.cpuMcpu ?? null),
      memMb: patch.memMb !== undefined ? patch.memMb : (before?.memMb ?? null),
      s3QuotaBytes: patch.s3QuotaBytes !== undefined ? patch.s3QuotaBytes : (before?.s3QuotaBytes ?? null),
      maxProjects: patch.maxProjects !== undefined ? patch.maxProjects : (before?.maxProjects ?? null),
      scheduleEnabled: patch.scheduleEnabled !== undefined ? patch.scheduleEnabled : (before?.scheduleEnabled ?? null),
      warmStandbyEnabled: patch.warmStandbyEnabled !== undefined ? patch.warmStandbyEnabled : (before?.warmStandbyEnabled ?? null),
      remark: patch.remark !== undefined ? patch.remark : (before?.remark ?? null),
      updatedBy: actor,
    }
    if (merged.tierCode) {
      const tier = await this.getTier(merged.tierCode)
      if (!tier) throw Object.assign(new Error('unknown-tier'), { statusCode: 400 })
    }
    if (merged.idlePolicy !== null && !['none', 'pause', 'kill'].includes(merged.idlePolicy)) {
      throw Object.assign(new Error('invalid-idle-policy'), { statusCode: 400 })
    }
    if (merged.idlePolicy === 'none') {
      merged.idlePauseSec = null
      merged.pauseRetentionSec = null
    }
    if (merged.idlePauseSec !== null && (!Number.isSafeInteger(merged.idlePauseSec) || merged.idlePauseSec <= 0)) {
      throw Object.assign(new Error('invalid-idle-pause-sec'), { statusCode: 400 })
    }
    if (merged.pauseRetentionSec !== null && (!Number.isSafeInteger(merged.pauseRetentionSec) || merged.pauseRetentionSec < 0)) {
      throw Object.assign(new Error('invalid-pause-retention-sec'), { statusCode: 400 })
    }
    const now = utcIso(Date.now())!
    await this.db.write(`policy:${ownerSub}`, async (rows) => {
      await rows(
        `INSERT INTO user_policies (
          owner_sub, department, tier_code, profile_code, idle_policy, idle_pause_sec,
          pause_retention_sec, cpu_mcpu, mem_mb, s3_quota_bytes, max_projects,
          schedule_enabled, warm_standby_enabled, remark, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (owner_sub) DO UPDATE SET
          department=excluded.department,
          tier_code=excluded.tier_code,
          profile_code=excluded.profile_code,
          idle_policy=excluded.idle_policy,
          idle_pause_sec=excluded.idle_pause_sec,
          pause_retention_sec=excluded.pause_retention_sec,
          cpu_mcpu=excluded.cpu_mcpu,
          mem_mb=excluded.mem_mb,
          s3_quota_bytes=excluded.s3_quota_bytes,
          max_projects=excluded.max_projects,
          schedule_enabled=excluded.schedule_enabled,
          warm_standby_enabled=excluded.warm_standby_enabled,
          remark=excluded.remark,
          updated_by=excluded.updated_by,
          updated_at=excluded.updated_at`,
        merged.ownerSub, merged.department, merged.tierCode, merged.profileCode,
        merged.idlePolicy, merged.idlePauseSec, merged.pauseRetentionSec,
        merged.cpuMcpu, merged.memMb, merged.s3QuotaBytes, merged.maxProjects,
        boolParam(this.db, merged.scheduleEnabled), boolParam(this.db, merged.warmStandbyEnabled),
        merged.remark, actor, now,
      )
    })
    const after = (await this.getUserPolicy(ownerSub))!
    await this.audit('user', ownerSub, actor, before ? 'update' : 'create', before, after)
    return after
  }

  async deleteUserPolicy(ownerSub: string, actor = 'admin'): Promise<boolean> {
    await this.ensureSchema()
    const before = await this.getUserPolicy(ownerSub)
    if (!before) return false
    const now = utcIso(Date.now())!
    await this.db.write(`policy:${ownerSub}`, async (rows) => {
      await rows('DELETE FROM user_policies WHERE owner_sub=?', ownerSub)
      await rows(
        'UPDATE user_sandboxes SET tier_code=NULL, department=NULL, updated_at=? WHERE owner_sub=?',
        now, ownerSub,
      )
    })
    await this.audit('user', ownerSub, actor, 'delete', before, null)
    return true
  }

  /** Resolves effective runtime policy with strict 3-layer precedence: user > tier > profile. */
  async resolveEffectivePolicy(
    ownerSub: string,
    profile?: Partial<SandboxProfile>,
  ): Promise<EffectiveUserPolicy> {
    await this.ensureSchema()
    const userOverride = await this.getUserPolicy(ownerSub)
    const tier = userOverride?.tierCode ? await this.getTier(userOverride.tierCode) : null
    const resolvedProfileCode = userOverride?.profileCode || profile?.code || 'standard'
    const baseProfile = BUILTIN_PROFILES[resolvedProfileCode] ?? BUILTIN_PROFILES.standard!
    const pIdlePolicy: IdlePolicy = profile?.defaultIdlePolicy ?? baseProfile.defaultIdlePolicy
    const pIdlePauseSec = profile?.idlePauseSec !== undefined ? profile.idlePauseSec : baseProfile.idlePauseSec
    const pRetentionSec = profile?.pauseRetentionSec !== undefined ? profile.pauseRetentionSec : baseProfile.pauseRetentionSec
    const pCpu = profile?.defaultCpuMcpu ?? baseProfile.defaultCpuMcpu
    const pMem = profile?.defaultMemMb ?? baseProfile.defaultMemMb

    let idlePolicy: IdlePolicy
    let idlePauseSec: number | null
    let idleSource: PolicySource
    if (userOverride?.idlePolicy != null || userOverride?.idlePauseSec != null) {
      idleSource = 'user'
      const inheritedIdle = tier?.idlePolicy ?? pIdlePolicy
      idlePolicy = userOverride.idlePolicy ?? (userOverride.idlePauseSec != null && inheritedIdle === 'none' ? 'pause' : inheritedIdle)
      idlePauseSec = idlePolicy === 'none'
        ? null
        : (userOverride.idlePauseSec ?? tier?.idlePauseSec ?? pIdlePauseSec)
    } else if (tier) {
      idleSource = 'tier'
      idlePolicy = tier.idlePolicy
      idlePauseSec = idlePolicy === 'none' ? null : tier.idlePauseSec
    } else {
      idleSource = 'profile'
      idlePolicy = pIdlePolicy
      idlePauseSec = idlePolicy === 'none' ? null : pIdlePauseSec
    }

    let pauseRetentionSec: number | null
    let retentionSource: PolicySource
    if (idlePolicy !== 'pause') {
      pauseRetentionSec = null
      retentionSource = idleSource
    } else if (userOverride?.pauseRetentionSec != null) {
      retentionSource = 'user'
      pauseRetentionSec = userOverride.pauseRetentionSec === 0 ? null : userOverride.pauseRetentionSec
    } else if (tier) {
      retentionSource = 'tier'
      pauseRetentionSec = tier.pauseRetentionSec === 0 ? null : tier.pauseRetentionSec
    } else {
      retentionSource = 'profile'
      pauseRetentionSec = pRetentionSec
    }

    const quotaSource: PolicySource = userOverride?.s3QuotaBytes != null || userOverride?.maxProjects != null
      ? 'user' : tier ? 'tier' : 'profile'
    const s3QuotaBytes = userOverride?.s3QuotaBytes ?? tier?.s3QuotaBytes ?? (10 * 1024 * 1024 * 1024)
    const maxProjects = userOverride?.maxProjects ?? tier?.maxProjects ?? 20

    const resourcesSource: PolicySource = userOverride?.cpuMcpu != null || userOverride?.memMb != null
      ? 'user' : (tier?.defaultCpuMcpu != null || tier?.defaultMemMb != null) ? 'tier' : 'profile'
    const cpuMcpu = userOverride?.cpuMcpu ?? tier?.defaultCpuMcpu ?? pCpu
    const memMb = userOverride?.memMb ?? tier?.defaultMemMb ?? pMem

    const scheduleSource: PolicySource = userOverride?.scheduleEnabled != null
      ? 'user' : tier ? 'tier' : 'profile'
    const scheduleEnabled = userOverride?.scheduleEnabled ?? tier?.scheduleEnabled ?? (resolvedProfileCode === 'developer')
    const warmStandbyEnabled = userOverride?.warmStandbyEnabled ?? tier?.warmStandbyEnabled ?? (resolvedProfileCode === 'standard')

    return {
      ownerSub,
      department: userOverride?.department ?? null,
      tierCode: tier?.tierCode ?? null,
      profileCode: resolvedProfileCode,
      idlePolicy,
      idlePauseSec,
      pauseRetentionSec,
      idleMs: idlePauseSec != null ? idlePauseSec * 1000 : null,
      pauseRetentionMs: pauseRetentionSec != null ? pauseRetentionSec * 1000 : null,
      cpuMcpu,
      memMb,
      s3QuotaBytes,
      maxProjects,
      scheduleEnabled,
      warmStandbyEnabled,
      sources: {
        idle: idleSource,
        retention: retentionSource,
        quota: quotaSource,
        resources: resourcesSource,
        schedule: scheduleSource,
      },
    }
  }

  async listAuditLogs(
    targetType?: 'tier' | 'user' | 'profile',
    targetId?: string,
    limit = 50,
  ): Promise<PolicyAuditLog[]> {
    await this.ensureSchema()
    const where: string[] = []
    const args: Param[] = []
    if (targetType) { where.push('target_type=?'); args.push(targetType) }
    if (targetId) { where.push('target_id=?'); args.push(targetId) }
    args.push(Math.min(200, Math.max(1, limit)))
    const rows = await this.db.rows<Record<string, unknown>>(
      `SELECT * FROM policy_audit_logs${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`,
      ...args,
    )
    return rows.map((r) => ({
      id: String(r.id),
      targetType: String(r.target_type) as PolicyAuditLog['targetType'],
      targetId: String(r.target_id),
      actor: String(r.actor),
      action: String(r.action),
      beforeJson: asText(r.before_json),
      afterJson: asText(r.after_json),
      createdAt: asTimeReq(r.created_at),
    }))
  }

  private async audit(
    targetType: 'tier' | 'user' | 'profile',
    targetId: string,
    actor: string,
    action: string,
    before: unknown,
    after: unknown,
  ): Promise<void> {
    await this.db.write(`audit:${targetType}:${targetId}`, async (rows) => {
      await rows(
        `INSERT INTO policy_audit_logs (id, target_type, target_id, actor, action, before_json, after_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(), targetType, targetId, actor, action,
        before == null ? null : JSON.stringify(before),
        after == null ? null : JSON.stringify(after),
        utcIso(Date.now())!,
      )
    })
  }
}
