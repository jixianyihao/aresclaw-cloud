import type { Database } from './db.js'
import { prepareSqliteSandboxes, mergeSqliteMetrics } from './sqlite-sandboxes.js'

const usageColumns = [
  'file_count INTEGER NOT NULL DEFAULT 0',
  's3_bytes BIGINT NOT NULL DEFAULT 0',
  'session_count INTEGER NOT NULL DEFAULT 0',
  'sessions_s3_bytes BIGINT NOT NULL DEFAULT 0',
  'oversized_skipped_count INTEGER NOT NULL DEFAULT 0',
  'artifact_count INTEGER NOT NULL DEFAULT 0',
  'artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0',
  'last_sync_revision BIGINT NOT NULL DEFAULT 0',
  'boot_count INTEGER NOT NULL DEFAULT 0',
  'total_runtime_sec BIGINT NOT NULL DEFAULT 0',
  'last_boot_ms INTEGER',
  'last_error TEXT',
  'last_error_at TIMESTAMPTZ',
  'last_synced_at TIMESTAMPTZ',
  'next_wake_at TIMESTAMPTZ',
  'cpu_mcpu INTEGER NOT NULL DEFAULT 1000 CHECK (cpu_mcpu > 0)',
  'mem_mb INTEGER NOT NULL DEFAULT 2048 CHECK (mem_mb > 0)',
]

const archiveSchema = `CREATE TABLE IF NOT EXISTS ac_migration_archive (
    source TEXT NOT NULL,
    record_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    artifact_count INTEGER NOT NULL DEFAULT 0,
    artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (source, record_key)
)`

// Standalone gateways also initialize empty development databases without deploy/ assets.
export const sandboxSchema = `
CREATE TABLE IF NOT EXISTS sandboxes (
    sandbox_id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    ephemeral BOOLEAN NOT NULL DEFAULT TRUE,
    idle_policy TEXT NOT NULL DEFAULT 'kill' CHECK (idle_policy IN ('none','pause','kill')),
    backup_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    session_persist BOOLEAN NOT NULL DEFAULT TRUE,
    policy_version BIGINT NOT NULL DEFAULT 0,
    repo_initialized BOOLEAN NOT NULL DEFAULT FALSE,
    template_id TEXT,
    cluster_id TEXT NOT NULL DEFAULT 'default',
    profile_code TEXT NOT NULL DEFAULT 'standard',
    cube_sandbox_id TEXT,
    ${usageColumns.join(',\n    ')},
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
CREATE INDEX IF NOT EXISTS idx_sandboxes_owner ON sandboxes (owner_sub,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandboxes_owner_profile ON sandboxes (owner_sub,profile_code,updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandboxes_cube ON sandboxes (cube_sandbox_id) WHERE cube_sandbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sandboxes_reclaim ON sandboxes (sandbox_state,idle_policy,last_active_at);
CREATE INDEX IF NOT EXISTS idx_sandboxes_restore ON sandboxes (restore_deadline) WHERE restore_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ac_retained_archives (
    sandbox_id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, lease_epoch BIGINT NOT NULL,
    last_snapshot_id TEXT, repo_initialized BOOLEAN NOT NULL, deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    s3_bytes BIGINT NOT NULL, session_count INTEGER NOT NULL, sessions_s3_bytes BIGINT NOT NULL,
    artifact_count INTEGER NOT NULL, artifacts_s3_bytes BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retained_owner ON ac_retained_archives (owner_sub);

CREATE TABLE IF NOT EXISTS sandbox_runs (
    run_id TEXT PRIMARY KEY,
    cube_sandbox_id TEXT,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    sandbox_id TEXT REFERENCES sandboxes (sandbox_id),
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
    CHECK ((sandbox_id IS NOT NULL AND lease_epoch IS NOT NULL AND request_id IS NULL AND worker_id IS NULL)
        OR (principal_type='sdk_client' AND sandbox_id IS NULL AND lease_epoch IS NULL
            AND request_id IS NOT NULL AND worker_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_sandbox ON sandbox_runs (sandbox_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_request ON sandbox_runs (request_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_cube ON sandbox_runs (cube_sandbox_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_runs_active ON sandbox_runs (principal_type,principal_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS tenant_quotas (
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    max_running_sandboxes INTEGER NOT NULL CHECK (max_running_sandboxes >= 0),
    max_cpu_mcpu INTEGER NOT NULL DEFAULT 4000 CHECK (max_cpu_mcpu >= 0),
    max_mem_mb INTEGER NOT NULL DEFAULT 4096 CHECK (max_mem_mb >= 0),
    PRIMARY KEY (principal_type,principal_id)
);
`

export async function ensureSandboxSchema(db: Database): Promise<void> {
  await db.write('aresclaw.schema', rows => installSandboxSchema(rows, db.dialect))
}

export async function installSandboxSchema(rows: Database['rows'], dialect: Database['dialect']) {
  if (dialect === 'pg') {
    const legacy = await rows(`SELECT 1 WHERE to_regclass('workspaces') IS NOT NULL
      OR to_regclass('user_sandboxes') IS NOT NULL OR to_regclass('user_projects') IS NOT NULL`)
    if (legacy.length) throw Error('Existing sandbox database requires the numbered migrations before gateway startup')
  }
  await rows(archiveSchema)
  if (dialect === 'sqlite') await prepareSqliteSandboxes(rows, usageColumns)
  for (const statement of sandboxSchema.trim().split(';')) if (statement.trim()) await rows(statement)
  if (dialect === 'sqlite') await mergeSqliteMetrics(rows)
}
