-- Additive enterprise governance, per-tier/per-user cooldown policies,
-- 1-user-1-sandbox holographic profile, per-project metadata, S3 usage accounting, and policy audit logs.
-- Compatible with 001..005; never modifies earlier migrations.

CREATE TABLE IF NOT EXISTS public.policy_tiers (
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

INSERT INTO public.policy_tiers (
    tier_code, name, idle_policy, idle_pause_sec, pause_retention_sec,
    s3_quota_bytes, max_projects, default_cpu_mcpu, default_mem_mb,
    schedule_enabled, warm_standby_enabled
) VALUES
    ('vip',    'VIP 永不停机',     'none',  NULL,  NULL,   53687091200, 100, 2000, 4096, TRUE,  TRUE),
    ('active', '活跃用户（24h）',  'pause', 86400, 259200, 21474836480, 50,  1000, 2048, TRUE,  TRUE),
    ('normal', '普通用户（2h）',   'pause', 7200,  86400,  10737418240, 20,  1000, 2048, FALSE, TRUE)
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
    max_projects INTEGER CHECK (max_projects IS NULL OR max_projects > 0),
    schedule_enabled BOOLEAN,
    warm_standby_enabled BOOLEAN,
    remark TEXT,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_user_policies_tier ON public.user_policies (tier_code);
CREATE INDEX IF NOT EXISTS idx_user_policies_dept ON public.user_policies (department);

CREATE TABLE IF NOT EXISTS public.user_sandboxes (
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
CREATE INDEX IF NOT EXISTS idx_us_state_active ON public.user_sandboxes (sandbox_state, last_active_at);
CREATE INDEX IF NOT EXISTS idx_us_s3_rank ON public.user_sandboxes (s3_total_bytes DESC);
CREATE INDEX IF NOT EXISTS idx_us_node ON public.user_sandboxes (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_us_dept ON public.user_sandboxes (department, s3_total_bytes DESC);

CREATE TABLE IF NOT EXISTS public.user_projects (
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
CREATE INDEX IF NOT EXISTS idx_up_owner ON public.user_projects (owner_sub, last_opened_at DESC);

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
