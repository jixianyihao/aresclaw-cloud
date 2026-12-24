-- Credentials for paused sandboxes are sealed with the key held by the gateway.
CREATE TABLE IF NOT EXISTS public.ac_paused_sandboxes (
    account text PRIMARY KEY, sandbox_id text NOT NULL, revision bigint NOT NULL, sealed text NOT NULL
);
CREATE TABLE IF NOT EXISTS public.ac_web_sessions (
    token_hash text PRIMARY KEY, account text NOT NULL, epoch text NOT NULL,
    created_ms bigint NOT NULL, expires_ms bigint NOT NULL, binding text NOT NULL
);
CREATE INDEX IF NOT EXISTS ac_web_sessions_expiry ON public.ac_web_sessions(expires_ms);
