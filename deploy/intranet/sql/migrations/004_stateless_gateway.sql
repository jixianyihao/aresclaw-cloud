-- Additive stateless gateway schema (compatible with 001..003).
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS cluster_id TEXT NOT NULL DEFAULT 'default';

CREATE TABLE IF NOT EXISTS public.ac_sandbox_jobs (
    job_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    account TEXT NOT NULL,
    state TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    expires_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_expires ON public.ac_sandbox_jobs (expires_ms);

CREATE TABLE IF NOT EXISTS public.ac_oauth_state (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    expires_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_state_expires ON public.ac_oauth_state (expires_ms);
