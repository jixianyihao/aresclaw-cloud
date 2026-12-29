-- AresClaw Enterprise Web Gateway — Unified PostgreSQL 15 Schema
-- Single clean initial migration (no legacy compatibility shims).

-- 1. Business sandbox templates & profiles
CREATE TABLE IF NOT EXISTS public.business_templates (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  cube_template_id TEXT NOT NULL,
  default_model TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  visible BOOLEAN NOT NULL DEFAULT TRUE,
  pool_label TEXT NOT NULL DEFAULT 'interactive',
  allow_skill_install BOOLEAN NOT NULL DEFAULT FALSE,
  profile_persist BOOLEAN NOT NULL DEFAULT FALSE,
  workspace_backup BOOLEAN NOT NULL DEFAULT TRUE,
  session_persist BOOLEAN NOT NULL DEFAULT TRUE,
  artifacts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  default_idle_policy TEXT NOT NULL DEFAULT 'pause' CHECK (default_idle_policy IN ('none', 'pause', 'kill')),
  idle_pause_sec INTEGER DEFAULT 1800,
  pause_retention_sec INTEGER DEFAULT 86400,
  default_cpu_mcpu INTEGER NOT NULL DEFAULT 1000,
  default_mem_mb INTEGER NOT NULL DEFAULT 2048,
  CONSTRAINT chk_business_templates_persistence CHECK (
    workspace_backup
    OR default_idle_policy <> 'kill'
    OR (NOT session_persist AND NOT profile_persist AND NOT allow_skill_install)
  )
);

-- 2. Tiered cooldown / quota policies, per-user overrides, and immutable audit log
CREATE TABLE IF NOT EXISTS public.policy_tiers (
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

INSERT INTO public.policy_tiers (
  tier_code, name, idle_policy, idle_pause_sec, pause_retention_sec,
  s3_quota_bytes, max_sandboxes, default_cpu_mcpu, default_mem_mb,
  schedule_enabled, warm_standby_enabled
) VALUES
  ('vip', 'VIP 永不停机', 'none', NULL, NULL, 53687091200, 100, 2000, 4096, TRUE, TRUE),
  ('active', '活跃用户（24h）', 'pause', 86400, 259200, 21474836480, 50, 1000, 2048, TRUE, TRUE),
  ('normal', '普通用户（2h）', 'pause', 7200, 86400, 10737418240, 20, 1000, 2048, FALSE, TRUE)
ON CONFLICT (tier_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.user_policies (
  owner_sub TEXT PRIMARY KEY,
  department TEXT,
  tier_code TEXT REFERENCES public.policy_tiers (tier_code),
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
CREATE INDEX IF NOT EXISTS idx_user_policies_tier ON public.user_policies (tier_code);
CREATE INDEX IF NOT EXISTS idx_user_policies_dept ON public.user_policies (department);

CREATE TABLE IF NOT EXISTS public.policy_audit_logs (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('tier', 'user', 'profile')),
  target_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_policy_audit_target ON public.policy_audit_logs (target_type, target_id, created_at DESC);

-- 3. Unified per-sandbox state, encrypted credentials, Restic snapshot, and usage metrics
CREATE TABLE IF NOT EXISTS public.sandboxes (
  sandbox_id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  name TEXT NOT NULL,
  idle_policy TEXT NOT NULL DEFAULT 'pause' CHECK (idle_policy IN ('none', 'pause', 'kill')),
  backup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  session_persist BOOLEAN NOT NULL DEFAULT TRUE,
  repo_initialized BOOLEAN NOT NULL DEFAULT FALSE,
  template_id TEXT,
  cluster_id TEXT NOT NULL DEFAULT 'default',
  profile_code TEXT NOT NULL DEFAULT 'standard',
  cube_sandbox_id TEXT,
  dsh_pid INTEGER,
  launch_path TEXT,
  vm_created_at TIMESTAMPTZ,
  file_count INTEGER NOT NULL DEFAULT 0,
  s3_bytes BIGINT NOT NULL DEFAULT 0,
  session_count INTEGER NOT NULL DEFAULT 0,
  sessions_s3_bytes BIGINT NOT NULL DEFAULT 0,
  oversized_skipped_count INTEGER NOT NULL DEFAULT 0,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0,
  last_sync_revision BIGINT NOT NULL DEFAULT 0,
  boot_count INTEGER NOT NULL DEFAULT 0,
  total_runtime_sec BIGINT NOT NULL DEFAULT 0,
  last_boot_ms INTEGER,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ,
  next_wake_at TIMESTAMPTZ,
  cpu_mcpu INTEGER NOT NULL DEFAULT 1000 CHECK (cpu_mcpu > 0),
  mem_mb INTEGER NOT NULL DEFAULT 2048 CHECK (mem_mb > 0),
  sandbox_state TEXT NOT NULL DEFAULT 'terminated'
    CHECK (sandbox_state IN ('running', 'pausing', 'paused', 'restoring', 'terminated')),
  pending_action TEXT CHECK (pending_action IN ('restart', 'destroy')),
  envd_token_enc TEXT,
  traffic_token_enc TEXT,
  dsh_cookie_enc TEXT,
  pool_label TEXT NOT NULL DEFAULT 'interactive',
  lease_holder TEXT,
  lease_epoch BIGINT NOT NULL DEFAULT 0,
  restore_id TEXT,
  restore_deadline TIMESTAMPTZ,
  last_snapshot_id TEXT,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paused_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_sandboxes_persistence CHECK (backup_enabled OR idle_policy <> 'kill' OR NOT session_persist)
);
CREATE INDEX IF NOT EXISTS idx_sandboxes_owner ON public.sandboxes (owner_sub, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandboxes_owner_profile ON public.sandboxes (owner_sub, profile_code, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandboxes_cube ON public.sandboxes (cube_sandbox_id) WHERE cube_sandbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sandboxes_reclaim ON public.sandboxes (sandbox_state, idle_policy, last_active_at);
CREATE INDEX IF NOT EXISTS idx_sandboxes_restore ON public.sandboxes (restore_deadline) WHERE restore_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.ac_retained_archives (
  sandbox_id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  lease_epoch BIGINT NOT NULL,
  last_snapshot_id TEXT,
  repo_initialized BOOLEAN NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  s3_bytes BIGINT NOT NULL,
  session_count INTEGER NOT NULL,
  sessions_s3_bytes BIGINT NOT NULL,
  artifact_count INTEGER NOT NULL,
  artifacts_s3_bytes BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retained_owner ON public.ac_retained_archives (owner_sub);

CREATE TABLE IF NOT EXISTS public.sandbox_runs (
  run_id TEXT PRIMARY KEY,
  cube_sandbox_id TEXT,
  owner_sub TEXT NOT NULL,
  sandbox_id TEXT NOT NULL REFERENCES public.sandboxes (sandbox_id),
  lease_epoch BIGINT NOT NULL,
  pool_label TEXT NOT NULL DEFAULT 'interactive',
  cpu_mcpu INTEGER NOT NULL CHECK (cpu_mcpu > 0),
  mem_mb INTEGER NOT NULL CHECK (mem_mb > 0),
  expires_ms BIGINT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at TIMESTAMPTZ,
  end_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_sandbox ON public.sandbox_runs (sandbox_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_cube ON public.sandbox_runs (cube_sandbox_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_runs_active ON public.sandbox_runs (owner_sub) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS public.tenant_quotas (
  owner_sub TEXT PRIMARY KEY,
  max_running_sandboxes INTEGER NOT NULL CHECK (max_running_sandboxes >= 0),
  max_cpu_mcpu INTEGER NOT NULL DEFAULT 4000 CHECK (max_cpu_mcpu >= 0),
  max_mem_mb INTEGER NOT NULL DEFAULT 4096 CHECK (max_mem_mb >= 0)
);

-- 4. Short transition leases, cross-replica active-use pins, and server-side Web sessions
CREATE TABLE IF NOT EXISTS public.ac_environments (
  account TEXT PRIMARY KEY,
  holder TEXT,
  expires_ms BIGINT NOT NULL DEFAULT 0,
  next_ms BIGINT,
  retry_ms BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ac_next_wake ON public.ac_environments (next_ms);

CREATE TABLE IF NOT EXISTS public.ac_sandbox_pins (
  pin_id TEXT PRIMARY KEY,
  sandbox_id TEXT NOT NULL,
  expires_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_pins_sandbox ON public.ac_sandbox_pins (sandbox_id, expires_ms);
CREATE INDEX IF NOT EXISTS idx_sandbox_pins_expires ON public.ac_sandbox_pins (expires_ms);

CREATE TABLE IF NOT EXISTS public.ac_web_sessions (
  sid_hash TEXT PRIMARY KEY,
  user_sub TEXT NOT NULL,
  oauth_enc TEXT,
  created_ms BIGINT NOT NULL,
  expires_ms BIGINT NOT NULL,
  last_active_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON public.ac_web_sessions (user_sub);
CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON public.ac_web_sessions (expires_ms);
