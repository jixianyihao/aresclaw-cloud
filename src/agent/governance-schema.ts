import type { Database } from './db.js'
import type { WorkspacePolicy } from '../runtime/lifecycle-policy.js'

export type Param = string | number | null
export type IdlePolicy = WorkspacePolicy['idlePolicy']
export type SandboxState = 'stopped' | 'creating' | 'running' | 'pausing' | 'paused' | 'waking' | 'stopping'
export type MountState = 'cloud_only' | 'hydrating' | 'mounted' | 'dehydrating'
export type PolicySource = 'user' | 'tier' | 'profile'

export interface PolicyTier {
  tierCode: string
  name: string
  idlePolicy: IdlePolicy
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  s3QuotaBytes: number
  maxProjects: number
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
  maxProjects: number | null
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
  maxProjects: number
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
  ownerSub: string
  department: string | null
  tierCode: string | null
  profileCode: string
  sandboxId: string | null
  cubeSandboxId: string | null
  templateId: string | null
  nodeId: string | null
  nodeIp: string | null
  sandboxState: SandboxState
  cpuMcpu: number
  memMb: number
  leaseEpoch: number
  transitionDeadline: number | null
  lastActiveAt: number | null
  pausedAt: number | null
  nextWakeAt: number | null
  lastSyncAt: number | null
  lastSyncRevision: number
  lastBootMs: number | null
  bootCount: number
  totalRuntimeSec: number
  lastError: string | null
  lastErrorAt: number | null
  projectCount: number
  mountedProjectCount: number
  sessionCount: number
  artifactCount: number
  projectsS3Bytes: number
  sessionsS3Bytes: number
  artifactsS3Bytes: number
  s3TotalBytes: number
  metricsUpdatedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface UserProjectRecord {
  projectId: string
  ownerSub: string
  name: string
  s3RepoPrefix: string
  lastSnapshotId: string | null
  mountState: MountState
  fileCount: number
  s3Bytes: number
  sessionCount: number
  sessionsS3Bytes: number
  oversizedSkippedCount: number
  lastOpenedAt: number | null
  lastSyncedAt: number | null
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

export interface SandboxRuntimePatch {
  department?: string | null
  tierCode?: string | null
  profileCode?: string
  sandboxId?: string | null
  cubeSandboxId?: string | null
  templateId?: string | null
  nodeId?: string | null
  nodeIp?: string | null
  sandboxState?: SandboxState
  cpuMcpu?: number
  memMb?: number
  leaseEpoch?: number
  transitionDeadline?: number | null
  lastActiveAt?: number | null
  pausedAt?: number | null
  nextWakeAt?: number | null
  lastSyncAt?: number | null
  lastSyncRevision?: number
  lastBootMs?: number | null
  bootIncrement?: number
  addRuntimeSec?: number
  lastError?: string | null
  lastErrorAt?: number | null
}

export interface SyncMetricsInput {
  projectId: string
  projectName?: string
  s3RepoPrefix?: string
  lastSnapshotId?: string | null
  mountState?: MountState
  fileCount?: number
  projectS3Bytes?: number
  oversizedSkippedCount?: number
  sessionCount?: number
  sessionsS3Bytes?: number
  revision?: number
  syncedAt?: number
}

export interface ClusterOverview {
  totalUsers: number
  byState: Record<string, number>
  vipAlwaysOnUsers: number
  totalProjects: number
  totalSessions: number
  totalArtifacts: number
  projectsS3Bytes: number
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
    maxProjects: 100,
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
    maxProjects: 50,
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
    maxProjects: 20,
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
    max_projects INTEGER NOT NULL DEFAULT 20 CHECK (max_projects > 0),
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
    max_projects INTEGER CHECK (max_projects IS NULL OR max_projects > 0),
    schedule_enabled BOOLEAN,
    warm_standby_enabled BOOLEAN,
    remark TEXT,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_user_policies_tier ON user_policies (tier_code);
CREATE INDEX IF NOT EXISTS idx_user_policies_dept ON user_policies (department);

CREATE TABLE IF NOT EXISTS user_sandboxes (
    owner_sub TEXT PRIMARY KEY,
    department TEXT,
    tier_code TEXT,
    profile_code TEXT NOT NULL DEFAULT 'standard',
    sandbox_id TEXT,
    cube_sandbox_id TEXT,
    template_id TEXT,
    node_id TEXT,
    node_ip TEXT,
    sandbox_state TEXT NOT NULL DEFAULT 'stopped'
        CHECK (sandbox_state IN ('stopped', 'creating', 'running', 'pausing', 'paused', 'waking', 'stopping')),
    cpu_mcpu INTEGER NOT NULL DEFAULT 1000 CHECK (cpu_mcpu > 0),
    mem_mb INTEGER NOT NULL DEFAULT 2048 CHECK (mem_mb > 0),
    lease_epoch BIGINT NOT NULL DEFAULT 0,
    transition_deadline TIMESTAMPTZ,
    last_active_at TIMESTAMPTZ,
    paused_at TIMESTAMPTZ,
    next_wake_at TIMESTAMPTZ,
    last_sync_at TIMESTAMPTZ,
    last_sync_revision BIGINT NOT NULL DEFAULT 0,
    last_boot_ms INTEGER,
    boot_count INTEGER NOT NULL DEFAULT 0,
    total_runtime_sec BIGINT NOT NULL DEFAULT 0,
    last_error TEXT,
    last_error_at TIMESTAMPTZ,
    project_count INTEGER NOT NULL DEFAULT 0,
    mounted_project_count INTEGER NOT NULL DEFAULT 0,
    session_count INTEGER NOT NULL DEFAULT 0,
    artifact_count INTEGER NOT NULL DEFAULT 0,
    projects_s3_bytes BIGINT NOT NULL DEFAULT 0,
    sessions_s3_bytes BIGINT NOT NULL DEFAULT 0,
    artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0,
    s3_total_bytes BIGINT NOT NULL DEFAULT 0,
    metrics_updated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_us_state_active ON user_sandboxes (sandbox_state, last_active_at);
CREATE INDEX IF NOT EXISTS idx_us_s3_rank ON user_sandboxes (s3_total_bytes DESC);
CREATE INDEX IF NOT EXISTS idx_us_node ON user_sandboxes (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_us_dept ON user_sandboxes (department, s3_total_bytes DESC);

CREATE TABLE IF NOT EXISTS user_projects (
    project_id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    s3_repo_prefix TEXT NOT NULL,
    last_snapshot_id TEXT,
    mount_state TEXT NOT NULL DEFAULT 'cloud_only'
        CHECK (mount_state IN ('cloud_only', 'hydrating', 'mounted', 'dehydrating')),
    file_count INTEGER NOT NULL DEFAULT 0,
    s3_bytes BIGINT NOT NULL DEFAULT 0,
    session_count INTEGER NOT NULL DEFAULT 0,
    sessions_s3_bytes BIGINT NOT NULL DEFAULT 0,
    oversized_skipped_count INTEGER NOT NULL DEFAULT 0,
    last_opened_at TIMESTAMPTZ,
    last_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_up_owner ON user_projects (owner_sub, last_opened_at DESC);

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
  await db.write('aresclaw.governance.schema', async (rows) => {
    for (const stmt of governanceSchema.trim().split(';')) {
      if (stmt.trim()) await rows(stmt)
    }
    for (const t of BUILTIN_TIERS) {
      await rows(
        `INSERT INTO policy_tiers (
          tier_code, name, idle_policy, idle_pause_sec, pause_retention_sec,
          s3_quota_bytes, max_projects, default_cpu_mcpu, default_mem_mb,
          schedule_enabled, warm_standby_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tier_code) DO NOTHING`,
        t.tierCode, t.name, t.idlePolicy, t.idlePauseSec, t.pauseRetentionSec,
        t.s3QuotaBytes, t.maxProjects, t.defaultCpuMcpu, t.defaultMemMb,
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
    maxProjects: asNum(row.max_projects, 20),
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
    maxProjects: asNumOrNull(row.max_projects),
    scheduleEnabled: asBoolOrNull(row.schedule_enabled),
    warmStandbyEnabled: asBoolOrNull(row.warm_standby_enabled),
    remark: asText(row.remark),
    updatedBy: asText(row.updated_by),
    updatedAt: asTimeReq(row.updated_at),
  }
}

export function mapUserSandbox(row: Record<string, unknown>): UserSandboxRecord {
  return {
    ownerSub: String(row.owner_sub),
    department: asText(row.department),
    tierCode: asText(row.tier_code),
    profileCode: String(row.profile_code || 'standard'),
    sandboxId: asText(row.sandbox_id),
    cubeSandboxId: asText(row.cube_sandbox_id),
    templateId: asText(row.template_id),
    nodeId: asText(row.node_id),
    nodeIp: asText(row.node_ip),
    sandboxState: String(row.sandbox_state || 'stopped') as SandboxState,
    cpuMcpu: asNum(row.cpu_mcpu, 1000),
    memMb: asNum(row.mem_mb, 2048),
    leaseEpoch: asNum(row.lease_epoch, 0),
    transitionDeadline: asTime(row.transition_deadline),
    lastActiveAt: asTime(row.last_active_at),
    pausedAt: asTime(row.paused_at),
    nextWakeAt: asTime(row.next_wake_at),
    lastSyncAt: asTime(row.last_sync_at),
    lastSyncRevision: asNum(row.last_sync_revision, 0),
    lastBootMs: asNumOrNull(row.last_boot_ms),
    bootCount: asNum(row.boot_count, 0),
    totalRuntimeSec: asNum(row.total_runtime_sec, 0),
    lastError: asText(row.last_error),
    lastErrorAt: asTime(row.last_error_at),
    projectCount: asNum(row.project_count, 0),
    mountedProjectCount: asNum(row.mounted_project_count, 0),
    sessionCount: asNum(row.session_count, 0),
    artifactCount: asNum(row.artifact_count, 0),
    projectsS3Bytes: asNum(row.projects_s3_bytes, 0),
    sessionsS3Bytes: asNum(row.sessions_s3_bytes, 0),
    artifactsS3Bytes: asNum(row.artifacts_s3_bytes, 0),
    s3TotalBytes: asNum(row.s3_total_bytes, 0),
    metricsUpdatedAt: asTime(row.metrics_updated_at),
    createdAt: asTimeReq(row.created_at),
    updatedAt: asTimeReq(row.updated_at),
  }
}

export function mapUserProject(row: Record<string, unknown>): UserProjectRecord {
  return {
    projectId: String(row.project_id),
    ownerSub: String(row.owner_sub),
    name: String(row.name),
    s3RepoPrefix: String(row.s3_repo_prefix),
    lastSnapshotId: asText(row.last_snapshot_id),
    mountState: String(row.mount_state || 'cloud_only') as MountState,
    fileCount: asNum(row.file_count, 0),
    s3Bytes: asNum(row.s3_bytes, 0),
    sessionCount: asNum(row.session_count, 0),
    sessionsS3Bytes: asNum(row.sessions_s3_bytes, 0),
    oversizedSkippedCount: asNum(row.oversized_skipped_count, 0),
    lastOpenedAt: asTime(row.last_opened_at),
    lastSyncedAt: asTime(row.last_synced_at),
    createdAt: asTimeReq(row.created_at),
    updatedAt: asTimeReq(row.updated_at),
  }
}
