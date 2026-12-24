-- Baseline for existing gateway installations and new databases.
-- The gateway also creates its own four tables at startup.
CREATE TABLE IF NOT EXISTS public.ac_environments (
  account text PRIMARY KEY, holder text, expires_ms bigint NOT NULL DEFAULT 0,
  next_ms bigint, retry_ms bigint NOT NULL DEFAULT 0, revision bigint NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ac_next_wake ON public.ac_environments (next_ms);
CREATE TABLE IF NOT EXISTS public.ac_runs (
  id text PRIMARY KEY, owner text NOT NULL, ticket text NOT NULL, payload text NOT NULL,
  state text NOT NULL, schedule_id text, session_id text, output text, error text, worker text,
  created_ms bigint NOT NULL, updated_ms bigint NOT NULL, UNIQUE (owner, ticket));
CREATE INDEX IF NOT EXISTS ac_run_queue ON public.ac_runs (state, created_ms);
CREATE INDEX IF NOT EXISTS ac_run_owner ON public.ac_runs (owner, created_ms);
CREATE TABLE IF NOT EXISTS public.ac_schedules (
  id text PRIMARY KEY, owner text NOT NULL, ticket text NOT NULL, payload text NOT NULL,
  state text NOT NULL, next_ms bigint, created_ms bigint NOT NULL, UNIQUE (owner, ticket));
CREATE INDEX IF NOT EXISTS ac_next_schedule ON public.ac_schedules (state, next_ms);
CREATE TABLE IF NOT EXISTS public.ac_sandbox_keys (
  sandbox_id text PRIMARY KEY, account text NOT NULL, provider text NOT NULL,
  cube_sandbox_id text, envd_token text NOT NULL, created_ms bigint NOT NULL,
  updated_ms bigint NOT NULL, revoked_ms bigint);
CREATE INDEX IF NOT EXISTS ac_sandbox_keys_account ON public.ac_sandbox_keys (account, created_ms);

CREATE TABLE IF NOT EXISTS public.business_templates (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name text NOT NULL,
  cube_template_id text NOT NULL,
  default_model text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  code text NOT NULL UNIQUE,
  visible boolean NOT NULL DEFAULT true
);
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS visible boolean NOT NULL DEFAULT true;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS code text;
-- A caller-visible business code must be chosen by the operator for legacy rows.
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.business_templates WHERE code IS NULL OR btrim(code) = '') THEN
    RAISE EXCEPTION 'Legacy business_templates need explicit unique codes before migration. See sql/README.md';
  END IF;
  IF NOT EXISTS (
      SELECT FROM pg_constraint WHERE conrelid='public.business_templates'::regclass
        AND contype='u' AND conkey=ARRAY[(SELECT attnum FROM pg_attribute
        WHERE attrelid='public.business_templates'::regclass AND attname='code')]
  ) THEN
    ALTER TABLE public.business_templates ADD CONSTRAINT business_templates_code_key UNIQUE (code);
  END IF;
END $$;
ALTER TABLE public.business_templates ALTER COLUMN code SET NOT NULL;
