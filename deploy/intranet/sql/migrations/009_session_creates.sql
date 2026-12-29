CREATE TABLE IF NOT EXISTS public.ac_session_creates (
    owner TEXT NOT NULL, ticket TEXT NOT NULL, sandbox_id TEXT NOT NULL,
    preparing_until_ms BIGINT, session_id TEXT, synced BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(owner,ticket));
