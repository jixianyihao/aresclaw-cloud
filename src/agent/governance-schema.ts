import { ensureSandboxSchema } from './sandbox-schema.js'
import type { SandboxRecord } from './sandboxes.js'
import type { Database } from './db.js'
import type { SandboxPolicy } from '../runtime/lifecycle-policy.js'

export type Param = string | number | null
export type IdlePolicy = SandboxPolicy['idlePolicy']
export type SandboxState = SandboxRecord['state']
export type PolicySource = 'user' | 'tier' | 'profile'

export interface PolicyTier {
  tierCode: string
  name: string
  idlePolicy: IdlePolicy
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  s3QuotaBytes: number
  maxSandboxes: number
  defaultCpuMcpu: number | null
  defaultMemMb: number | null
  scheduleEnabled: boolean
  warmStandbyEnabled: boolean
  updatedAt: number
}

export interface UserPolicyOverride {
  ownerSub: string
  department: string | null
  tierCode: string | null
  profileCode: string | null
  idlePolicy: IdlePolicy | null
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  cpuMcpu: number | null
  memMb: number | null
  s3QuotaBytes: number | null
  maxSandboxes: number | null
  scheduleEnabled: boolean | null
  warmStandbyEnabled: boolean | null
  remark: string | null
  updatedBy: string | null
  updatedAt: number
}

export interface EffectiveUserPolicy {
  ownerSub: string
  department: string | null
  tierCode: string | null
  profileCode: string
  idlePolicy: IdlePolicy
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  idleMs: number | null
  pauseRetentionMs: number | null
  cpuMcpu: number
  memMb: number
  s3QuotaBytes: number
  maxSandboxes: number
  scheduleEnabled: boolean
  warmStandbyEnabled: boolean
  sources: {
    idle: PolicySource
    retention: PolicySource
    quota: PolicySource
    resources: PolicySource
    schedule: PolicySource
  }
}

export interface UserSandboxRecord {
  sandbox_id: string
  cube_sandbox_id: string | null
  ownerSub: string
  name: string
  department: string | null
  tierCode: string | null
  profileCode: string
  templateId: string | null
  sandboxState: SandboxState
  cpuMcpu: number
  memMb: number
  leaseEpoch: number
  lastActiveAt: number
  pausedAt: number | null
  nextWakeAt: number | null
  lastSyncedAt: number | null
  lastSyncRevision: number
  lastBootMs: number | null
  bootCount: number
  totalRuntimeSec: number
  lastError: string | null
  lastErrorAt: number | null
  lastSnapshotId: string | null
  fileCount: number
  oversizedSkippedCount: number
  sessionCount: number
  artifactCount: number
  filesS3Bytes: number
  sessionsS3Bytes: number
  artifactsS3Bytes: number
  s3TotalBytes: number
  createdAt: number
  updatedAt: number
}

export interface PolicyAuditLog {
  id: string
  targetType: 'tier' | 'user' | 'profile'
  targetId: string
  actor: string
  action: string
  beforeJson: string | null
  afterJson: string | null
  createdAt: number
}

export interface SyncMetricsInput {
  fileCount: number | null
  filesS3Bytes: number | null
  oversizedSkippedCount: number
  sessionCount: number | null
  sessionsS3Bytes: number
  revision: number
  syncedAt: number
  nextWakeAt: number | null
}

export interface ClusterOverview {
  totalUsers: number
  byState: Record<string, number>
  vipAlwaysOnUsers: number
  totalSandboxes: number
  totalSessions: number
  totalArtifacts: number
  filesS3Bytes: number
  sessionsS3Bytes: number
  artifactsS3Bytes: number
  s3TotalBytes: number
  usersOver80PctQuota: number
}

export const BUILTIN_TIERS: readonly Omit<PolicyTier, 'updatedAt'>[] = [
  {
    tierCode: 'vip',
    name: 'VIP 永不停机',
    idlePolicy: 'none',
    idlePauseSec: null,
    pauseRetentionSec: null,
    s3QuotaBytes: 50 * 1024 * 1024 * 1024,
    maxSandboxes: 100,
    defaultCpuMcpu: 2000,
    defaultMemMb: 4096,
    scheduleEnabled: true,
    warmStandbyEnabled: true,
  },
  {
    tierCode: 'active',
    name: '活跃用户（24h）',
    idlePolicy: 'pause',
    idlePauseSec: 86_400,
    pauseRetentionSec: 259_200,
    s3QuotaBytes: 20 * 1024 * 1024 * 1024,
    maxSandboxes: 50,
    defaultCpuMcpu: 1000,
    defaultMemMb: 2048,
    scheduleEnabled: true,
    warmStandbyEnabled: true,
  },
  {
    tierCode: 'normal',
    name: '普通用户（2h）',
    idlePolicy: 'pause',
    idlePauseSec: 7_200,
    pauseRetentionSec: 86_400,
    s3QuotaBytes: 10 * 1024 * 1024 * 1024,
    maxSandboxes: 20,
    defaultCpuMcpu: 1000,
    defaultMemMb: 2048,
    scheduleEnabled: false,
    warmStandbyEnabled: true,
  },
]

export const governanceSchema = `
CREATE TABLE IF NOT EXISTS policy_tiers (
    tier_code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    idle_policy TEXT NOT NULL DEFAULT 'pause' CHECK (idle_policy IN ('none', 'pause', 'kill')),
    idle_pause_sec INTEGER CHECK (idle_pause_sec IS NULL OR idle_pause_sec > 0),
    pause_retention_sec INTEGER CHECK (pause_retention_sec IS NULL OR pause_retention_sec >= 0),
    s3_quota_bytes BIGINT NOT NULL DEFAULT 10737418240 CHECK (s3_quota_bytes > 0),
    max_sandboxes INTEGER NOT NULL DEFAULT 20 CHECK (max_sandboxes > 0),
    default_cpu_mcpu INTEGER CHECK (default_cpu_mcpu IS NULL OR default_cpu_mcpu > 0),
    default_mem_mb INTEGER CHECK (default_mem_mb IS NULL OR default_mem_mb > 0),
    schedule_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    warm_standby_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_policies (
    owner_sub TEXT PRIMARY KEY,
    department TEXT,
    tier_code TEXT REFERENCES policy_tiers (tier_code),
    profile_code TEXT,
    idle_policy TEXT CHECK (idle_policy IS NULL OR idle_policy IN ('none', 'pause', 'kill')),
    idle_pause_sec INTEGER CHECK (idle_pause_sec IS NULL OR idle_pause_sec > 0),
    pause_retention_sec INTEGER CHECK (pause_retention_sec IS NULL OR pause_retention_sec >= 0),
    cpu_mcpu INTEGER CHECK (cpu_mcpu IS NULL OR cpu_mcpu > 0),
    mem_mb INTEGER CHECK (mem_mb IS NULL OR mem_mb > 0),
    s3_quota_bytes BIGINT CHECK (s3_quota_bytes IS NULL OR s3_quota_bytes > 0),
    max_sandboxes INTEGER CHECK (max_sandboxes IS NULL OR max_sandboxes > 0),
    schedule_enabled BOOLEAN,
    warm_standby_enabled BOOLEAN,
    remark TEXT,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_user_policies_tier ON user_policies (tier_code);
CREATE INDEX IF NOT EXISTS idx_user_policies_dept ON user_policies (department);

CREATE TABLE IF NOT EXISTS policy_audit_logs (
    id TEXT PRIMARY KEY,
    target_type TEXT NOT NULL CHECK (target_type IN ('tier', 'user', 'profile')),
    target_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_policy_audit_target ON policy_audit_logs (target_type, target_id, created_at DESC);
`

export const asTime = (v: unknown): number | null => {
  if (v == null) return null
  if (v instanceof Date) return v.getTime()
  const raw = String(v)
  const parsed = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z')
  return Number.isFinite(parsed) ? parsed : null
}
export const asTimeReq = (v: unknown): number => asTime(v) ?? 0
export const utcIso = (ms: number | null | undefined): string | null =>
  ms == null ? null : new Date(ms).toISOString()
export const asText = (v: unknown): string | null => v == null ? null : String(v)
export const asNum = (v: unknown, fallback = 0): number => v == null ? fallback : Number(v)
export const asNumOrNull = (v: unknown): number | null => v == null ? null : Number(v)
export const asBool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true'
export const asBoolOrNull = (v: unknown): boolean | null => v == null ? null : asBool(v)

export function boolParam(db: Database, v: boolean | null | undefined): Param {
  if (v == null) return null
  return db.dialect === 'pg' ? (v ? 'true' : 'false') : (v ? 1 : 0)
}

export async function ensureGovernanceSchema(db: Database): Promise<void> {
  await ensureSandboxSchema(db)
  await db.write('aresclaw.governance.schema', async (rows) => {
    for (const stmt of governanceSchema.trim().split(';')) {
      if (stmt.trim()) await rows(stmt)
    }
    for (const t of BUILTIN_TIERS) {
      await rows(
        `INSERT INTO policy_tiers (
          tier_code, name, idle_policy, idle_pause_sec, pause_retention_sec,
          s3_quota_bytes, max_sandboxes, default_cpu_mcpu, default_mem_mb,
          schedule_enabled, warm_standby_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tier_code) DO NOTHING`,
        t.tierCode, t.name, t.idlePolicy, t.idlePauseSec, t.pauseRetentionSec,
        t.s3QuotaBytes, t.maxSandboxes, t.defaultCpuMcpu, t.defaultMemMb,
        boolParam(db, t.scheduleEnabled), boolParam(db, t.warmStandbyEnabled),
      )
    }
  })
}

export function mapTier(row: Record<string, unknown>): PolicyTier {
  return {
    tierCode: String(row.tier_code),
    name: String(row.name),
    idlePolicy: String(row.idle_policy) as IdlePolicy,
    idlePauseSec: asNumOrNull(row.idle_pause_sec),
    pauseRetentionSec: asNumOrNull(row.pause_retention_sec),
    s3QuotaBytes: asNum(row.s3_quota_bytes, 10 * 1024 * 1024 * 1024),
    maxSandboxes: asNum(row.max_sandboxes, 20),
    defaultCpuMcpu: asNumOrNull(row.default_cpu_mcpu),
    defaultMemMb: asNumOrNull(row.default_mem_mb),
    scheduleEnabled: asBool(row.schedule_enabled),
    warmStandbyEnabled: asBool(row.warm_standby_enabled),
    updatedAt: asTimeReq(row.updated_at),
  }
}

export function mapUserPolicy(row: Record<string, unknown>): UserPolicyOverride {
  return {
    ownerSub: String(row.owner_sub),
    department: asText(row.department),
    tierCode: asText(row.tier_code),
    profileCode: asText(row.profile_code),
    idlePolicy: asText(row.idle_policy) as IdlePolicy | null,
    idlePauseSec: asNumOrNull(row.idle_pause_sec),
    pauseRetentionSec: asNumOrNull(row.pause_retention_sec),
    cpuMcpu: asNumOrNull(row.cpu_mcpu),
    memMb: asNumOrNull(row.mem_mb),
    s3QuotaBytes: asNumOrNull(row.s3_quota_bytes),
    maxSandboxes: asNumOrNull(row.max_sandboxes),
    scheduleEnabled: asBoolOrNull(row.schedule_enabled),
    warmStandbyEnabled: asBoolOrNull(row.warm_standby_enabled),
    remark: asText(row.remark),
    updatedBy: asText(row.updated_by),
    updatedAt: asTimeReq(row.updated_at),
  }
}

export function mapUserSandbox(row: Record<string, unknown>): UserSandboxRecord {
  return {
    sandbox_id: String(row.sandbox_id),
    cube_sandbox_id: asText(row.cube_sandbox_id),
    ownerSub: String(row.owner_sub),
    name: String(row.name),
    department: asText(row.department),
    tierCode: asText(row.tier_code),
    profileCode: String(row.profile_code),
    templateId: asText(row.template_id),
    sandboxState: String(row.sandbox_state) as SandboxState,
    cpuMcpu: asNum(row.cpu_mcpu),
    memMb: asNum(row.mem_mb),
    leaseEpoch: asNum(row.lease_epoch),
    lastActiveAt: asTimeReq(row.last_active_at),
    pausedAt: asTime(row.paused_at),
    nextWakeAt: asTime(row.next_wake_at),
    lastSyncedAt: asTime(row.last_synced_at),
    lastSyncRevision: asNum(row.last_sync_revision),
    lastBootMs: asNumOrNull(row.last_boot_ms),
    bootCount: asNum(row.boot_count),
    totalRuntimeSec: asNum(row.total_runtime_sec),
    lastError: asText(row.last_error),
    lastErrorAt: asTime(row.last_error_at),
    lastSnapshotId: asText(row.last_snapshot_id),
    fileCount: asNum(row.file_count),
    oversizedSkippedCount: asNum(row.oversized_skipped_count),
    sessionCount: asNum(row.session_count),
    artifactCount: asNum(row.artifact_count),
    filesS3Bytes: asNum(row.s3_bytes),
    sessionsS3Bytes: asNum(row.sessions_s3_bytes),
    artifactsS3Bytes: asNum(row.artifacts_s3_bytes),
    s3TotalBytes: asNum(row.s3_total_bytes),
    createdAt: asTimeReq(row.created_at),
    updatedAt: asTimeReq(row.updated_at),
  }
}
