CREATE TABLE IF NOT EXISTS public.ac_retained_archives (
    sandbox_id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, lease_epoch BIGINT NOT NULL,
    last_snapshot_id TEXT, repo_initialized BOOLEAN NOT NULL, deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    s3_bytes BIGINT NOT NULL, session_count INTEGER NOT NULL, sessions_s3_bytes BIGINT NOT NULL,
    artifact_count INTEGER NOT NULL, artifacts_s3_bytes BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retained_owner ON public.ac_retained_archives (owner_sub);
