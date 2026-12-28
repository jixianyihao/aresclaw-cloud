-- Run inside migrate.py's transaction while older gateways and backup writers are stopped.
-- Renames retain grants, foreign keys, immutable sandbox IDs and existing object-store paths.
ALTER TABLE public.workspaces RENAME TO sandboxes;
ALTER TABLE public.sandboxes RENAME COLUMN sandbox_id TO old_instance;
ALTER TABLE public.sandboxes RENAME COLUMN workspace_id TO sandbox_id;
ALTER TABLE public.sandbox_runs RENAME COLUMN sandbox_id TO old_instance;
ALTER TABLE public.sandbox_runs RENAME COLUMN workspace_id TO sandbox_id;
ALTER TABLE public.sandbox_runs ADD COLUMN cube_sandbox_id TEXT;
ALTER TABLE public.policy_tiers RENAME COLUMN max_projects TO max_sandboxes;
ALTER TABLE public.user_policies RENAME COLUMN max_projects TO max_sandboxes;
LOCK TABLE public.user_sandboxes, public.user_projects IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.sandboxes
    ADD COLUMN file_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN s3_bytes BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN session_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN sessions_s3_bytes BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN oversized_skipped_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN artifact_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN last_sync_revision BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN boot_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN total_runtime_sec BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN last_boot_ms INTEGER,
    ADD COLUMN last_error TEXT,
    ADD COLUMN last_error_at TIMESTAMPTZ,
    ADD COLUMN last_synced_at TIMESTAMPTZ,
    ADD COLUMN next_wake_at TIMESTAMPTZ,
    ADD COLUMN cpu_mcpu INTEGER NOT NULL DEFAULT 1000 CHECK (cpu_mcpu > 0),
    ADD COLUMN mem_mb INTEGER NOT NULL DEFAULT 2048 CHECK (mem_mb > 0);

-- One-time records only. Old account totals have no trustworthy per-sandbox attribution.
-- Keep original metrics and orphaned metadata for reconciliation without reviving deleted sandboxes.
CREATE TABLE IF NOT EXISTS public.ac_migration_archive (
    source TEXT NOT NULL,
    record_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    artifact_count INTEGER NOT NULL DEFAULT 0,
    artifacts_s3_bytes BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (source, record_key)
);
INSERT INTO public.ac_migration_archive (source, record_key, payload, artifact_count, artifacts_s3_bytes)
SELECT 'account', owner_sub, row_to_json(u)::text, artifact_count, artifacts_s3_bytes
FROM public.user_sandboxes u;
INSERT INTO public.ac_migration_archive (source, record_key, payload)
SELECT 'project', project_id, row_to_json(p)::text FROM public.user_projects p;

-- Older installations stored a short instance digest. Resolve it before 008 migrates credentials.
UPDATE public.sandboxes s SET cube_sandbox_id = k.cube_sandbox_id
FROM public.ac_sandbox_keys k
WHERE s.cube_sandbox_id IS NULL AND s.old_instance = k.sandbox_id
  AND k.account IN (s.owner_sub, s.sandbox_id) AND k.provider = 'cubesandbox';

-- A previous run may reference a completely different VM from the current one.
UPDATE public.sandbox_runs r SET cube_sandbox_id = s.cube_sandbox_id
FROM public.sandboxes s
WHERE r.sandbox_id = s.sandbox_id AND r.old_instance = s.old_instance;
UPDATE public.sandbox_runs r SET cube_sandbox_id = k.cube_sandbox_id
FROM public.ac_sandbox_keys k
WHERE r.cube_sandbox_id IS NULL AND r.old_instance = k.sandbox_id AND k.provider = 'cubesandbox'
  AND (r.principal_type = 'sdk_client' OR k.account IN (r.principal_id, r.sandbox_id));

DO $check$
BEGIN
  IF EXISTS (
      SELECT FROM public.sandboxes s JOIN public.ac_sandbox_keys k ON k.sandbox_id=s.old_instance
      WHERE k.provider='cubesandbox' AND (k.account NOT IN (s.owner_sub, s.sandbox_id)
        OR k.cube_sandbox_id <> s.cube_sandbox_id)
  ) THEN
    RAISE EXCEPTION 'Conflicting CubeSandbox binding. Resolve the credential ownership before migration.';
  END IF;
  IF EXISTS (
      SELECT 1 FROM public.sandboxes WHERE old_instance IS NOT NULL AND cube_sandbox_id IS NULL
        AND sandbox_state <> 'terminated'
      UNION ALL
      SELECT 1 FROM public.sandbox_runs WHERE old_instance IS NOT NULL AND cube_sandbox_id IS NULL
        AND ended_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Missing native CubeSandbox ID for a live binding. Restore its credential mapping before migration.';
  END IF;
END
$check$;

INSERT INTO public.ac_migration_archive (source, record_key, payload)
SELECT 'binding', sandbox_id, json_build_object('digest',old_instance)::text FROM public.sandboxes
WHERE old_instance IS NOT NULL AND cube_sandbox_id IS NULL;
INSERT INTO public.ac_migration_archive (source, record_key, payload)
SELECT 'run', run_id, json_build_object('digest',old_instance)::text FROM public.sandbox_runs
WHERE old_instance IS NOT NULL AND cube_sandbox_id IS NULL;

-- A single-sandbox installation may have tracked usage before enabling lifecycle policies.
-- The default ID equals the owner. Any other orphan might be a deleted sandbox.
INSERT INTO public.sandboxes(sandbox_id,owner_sub,name,last_active_at,created_at,updated_at)
SELECT project_id,owner_sub,name,COALESCE(last_opened_at,updated_at),created_at,updated_at
FROM public.user_projects WHERE project_id=owner_sub ON CONFLICT(sandbox_id) DO NOTHING;

UPDATE public.sandboxes s SET
    file_count=p.file_count, s3_bytes=p.s3_bytes,
    session_count=p.session_count, sessions_s3_bytes=p.sessions_s3_bytes,
    oversized_skipped_count=p.oversized_skipped_count, last_synced_at=p.last_synced_at,
    last_snapshot_id=COALESCE(s.last_snapshot_id,p.last_snapshot_id)
FROM public.user_projects p
WHERE s.sandbox_id=p.project_id AND s.owner_sub=p.owner_sub;

UPDATE public.sandboxes s SET cpu_mcpu=r.cpu_mcpu, mem_mb=r.mem_mb
FROM public.sandbox_runs r
WHERE r.sandbox_id=s.sandbox_id AND r.ended_at IS NULL;
UPDATE public.sandboxes s SET last_sync_revision=e.revision, next_wake_at=to_timestamp(e.next_ms/1000.0)
FROM public.ac_environments e WHERE e.account=s.sandbox_id;

-- Never copy owner-level status, ID, template or policy into a particular sandbox.
DROP TABLE public.user_projects, public.user_sandboxes;
ALTER TABLE public.sandboxes DROP COLUMN old_instance;
ALTER TABLE public.sandbox_runs DROP COLUMN old_instance;
ALTER INDEX IF EXISTS public.workspaces_pkey RENAME TO sandboxes_pkey;
ALTER INDEX IF EXISTS public.idx_ws_owner RENAME TO idx_sandboxes_owner;
ALTER INDEX IF EXISTS public.idx_ws_owner_profile RENAME TO idx_sandboxes_owner_profile;
ALTER INDEX IF EXISTS public.idx_ws_reclaim RENAME TO idx_sandboxes_reclaim;
ALTER INDEX IF EXISTS public.idx_ws_restore RENAME TO idx_sandboxes_restore;
ALTER INDEX IF EXISTS public.idx_runs_workspace RENAME TO idx_runs_sandbox;
CREATE UNIQUE INDEX idx_sandboxes_cube ON public.sandboxes (cube_sandbox_id) WHERE cube_sandbox_id IS NOT NULL;
CREATE UNIQUE INDEX idx_runs_cube ON public.sandbox_runs (cube_sandbox_id) WHERE ended_at IS NULL;
