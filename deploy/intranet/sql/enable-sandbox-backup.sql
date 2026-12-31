-- Operator opt-in for exactly one verified paused VM. Never run from migrate.
\set ON_ERROR_STOP on
WITH idle AS (
  SELECT account FROM public.ac_environments
  WHERE account = :'sandbox_id' AND expires_ms <= (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
  FOR UPDATE
)
UPDATE public.sandboxes s SET backup_enabled = true, updated_at = CURRENT_TIMESTAMP
FROM idle, public.business_templates t
WHERE s.sandbox_id = idle.account AND s.owner_sub = :'owner' AND s.cube_sandbox_id = :'cube_id'
  AND s.sandbox_state = 'paused' AND s.pending_action IS NULL
  AND NOT s.backup_enabled AND NOT s.repo_initialized AND s.last_snapshot_id IS NULL
  AND t.code = s.profile_code AND t.enabled AND t.workspace_backup
  AND t.session_persist = s.session_persist
  AND NOT EXISTS (SELECT 1 FROM public.sandbox_runs r WHERE r.sandbox_id=s.sandbox_id AND r.ended_at IS NULL)
RETURNING s.sandbox_id, s.owner_sub, s.backup_enabled, s.last_snapshot_id;
