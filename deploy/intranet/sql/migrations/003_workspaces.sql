CREATE TABLE IF NOT EXISTS workspaces (
    workspace_id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    ephemeral BOOLEAN NOT NULL DEFAULT TRUE,
    idle_policy TEXT NOT NULL DEFAULT 'kill' CHECK (idle_policy IN ('none','pause','kill')),
    backup_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    session_persist BOOLEAN NOT NULL DEFAULT TRUE,
    policy_version BIGINT NOT NULL DEFAULT 0,
    repo_initialized BOOLEAN NOT NULL DEFAULT FALSE,
    template_id TEXT,
    sandbox_id TEXT,
    sandbox_state TEXT NOT NULL DEFAULT 'terminated'
        CHECK (sandbox_state IN ('running','pausing','paused','restoring','terminated')),
    envd_token_enc TEXT,
    traffic_token_enc TEXT,
    dsh_cookie_enc TEXT,
    upstream_host TEXT,
    pool_label TEXT NOT NULL DEFAULT 'interactive',
    lease_holder TEXT,
    lease_epoch BIGINT NOT NULL DEFAULT 0,
    restore_id TEXT,
    restore_deadline TIMESTAMPTZ,
    last_snapshot_id TEXT,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paused_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ws_owner ON workspaces (owner_sub,updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_sandbox ON workspaces (sandbox_id) WHERE sandbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ws_reclaim ON workspaces (sandbox_state,idle_policy,last_active_at);
CREATE INDEX IF NOT EXISTS idx_ws_restore ON workspaces (restore_deadline) WHERE restore_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sandbox_runs (
    run_id TEXT PRIMARY KEY,
    sandbox_id TEXT,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces (workspace_id),
    lease_epoch BIGINT,
    request_id TEXT,
    worker_id TEXT,
    pool_label TEXT NOT NULL,
    cpu_mcpu INTEGER NOT NULL CHECK (cpu_mcpu > 0),
    mem_mb INTEGER NOT NULL CHECK (mem_mb > 0),
    expires_ms BIGINT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at TIMESTAMPTZ,
    end_reason TEXT,
    CHECK ((workspace_id IS NOT NULL AND lease_epoch IS NOT NULL AND request_id IS NULL AND worker_id IS NULL)
        OR (principal_type='sdk_client' AND workspace_id IS NULL AND lease_epoch IS NULL
            AND request_id IS NOT NULL AND worker_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_workspace ON sandbox_runs (workspace_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_request ON sandbox_runs (request_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_sandbox ON sandbox_runs (sandbox_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_runs_active ON sandbox_runs (principal_type,principal_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS tenant_quotas (
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    max_running_sandboxes INTEGER NOT NULL CHECK (max_running_sandboxes >= 0),
    max_cpu_mcpu INTEGER NOT NULL DEFAULT 4000 CHECK (max_cpu_mcpu >= 0),
    max_mem_mb INTEGER NOT NULL DEFAULT 4096 CHECK (max_mem_mb >= 0),
    PRIMARY KEY (principal_type,principal_id)
);
