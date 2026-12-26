-- Phase 2: SandboxProfile columns on business_templates + multi-project workspace binding.
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS pool_label TEXT NOT NULL DEFAULT 'interactive';
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS allow_skill_install BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS profile_persist BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS workspace_backup BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS session_persist BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS artifacts_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS restore_mode TEXT NOT NULL DEFAULT 'on_demand';
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS default_idle_policy TEXT NOT NULL DEFAULT 'pause';
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS idle_pause_sec INTEGER DEFAULT 1800;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS pause_retention_sec INTEGER DEFAULT 86400;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS user_policy_mutable BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS default_cpu_mcpu INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS default_mem_mb INTEGER NOT NULL DEFAULT 2048;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_bt_restore_mode') THEN
    ALTER TABLE public.business_templates
      ADD CONSTRAINT chk_bt_restore_mode CHECK (restore_mode IN ('on_demand', 'inputs_only'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_bt_idle_policy') THEN
    ALTER TABLE public.business_templates
      ADD CONSTRAINT chk_bt_idle_policy CHECK (default_idle_policy IN ('none', 'pause', 'kill'));
  END IF;
END $$;

ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS profile_code TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS cube_sandbox_id TEXT;
CREATE INDEX IF NOT EXISTS idx_ws_owner_profile ON public.workspaces (owner_sub, profile_code, updated_at DESC);
