-- Read-only contract shared by the migration job and gateway startup.
SELECT id,code,name,cube_template_id,default_model,config,enabled,visible,pool_label,
       allow_skill_install,profile_persist,workspace_backup,session_persist,artifacts_enabled,
       default_idle_policy,idle_pause_sec,pause_retention_sec,default_cpu_mcpu,default_mem_mb
FROM public.business_templates LIMIT 0;
SELECT tier_code,name,idle_policy,idle_pause_sec,pause_retention_sec,s3_quota_bytes,
       max_sandboxes,default_cpu_mcpu,default_mem_mb,schedule_enabled,warm_standby_enabled,
       updated_at
FROM public.policy_tiers LIMIT 0;
SELECT owner_sub,department,tier_code,profile_code,idle_policy,idle_pause_sec,
       pause_retention_sec,cpu_mcpu,mem_mb,s3_quota_bytes,max_sandboxes,schedule_enabled,
       warm_standby_enabled,remark,updated_by,updated_at
FROM public.user_policies LIMIT 0;
SELECT id,target_type,target_id,actor,action,before_json,after_json,created_at
FROM public.policy_audit_logs LIMIT 0;
SELECT sandbox_id,owner_sub,name,idle_policy,backup_enabled,session_persist,repo_initialized,
       template_id,cluster_id,profile_code,cube_sandbox_id,dsh_pid,launch_path,vm_created_at,
       file_count,s3_bytes,session_count,sessions_s3_bytes,oversized_skipped_count,
       artifact_count,artifacts_s3_bytes,last_sync_revision,boot_count,total_runtime_sec,
       last_boot_ms,last_error,last_error_at,last_synced_at,next_wake_at,cpu_mcpu,mem_mb,
       sandbox_state,pending_action,envd_token_enc,traffic_token_enc,dsh_cookie_enc,pool_label,
       lease_holder,lease_epoch,restore_id,restore_deadline,last_snapshot_id,last_active_at,
       paused_at,created_at,updated_at
FROM public.sandboxes LIMIT 0;
SELECT sandbox_id,owner_sub,lease_epoch,last_snapshot_id,repo_initialized,deleted_at,s3_bytes,
       session_count,sessions_s3_bytes,artifact_count,artifacts_s3_bytes
FROM public.ac_retained_archives LIMIT 0;
SELECT run_id,cube_sandbox_id,owner_sub,sandbox_id,lease_epoch,pool_label,cpu_mcpu,mem_mb,
       expires_ms,started_at,ended_at,end_reason
FROM public.sandbox_runs LIMIT 0;
SELECT owner_sub,max_running_sandboxes,max_cpu_mcpu,max_mem_mb
FROM public.tenant_quotas LIMIT 0;
SELECT account,holder,expires_ms,next_ms,retry_ms
FROM public.ac_environments WHERE expires_ms > 0 LIMIT 0;
SELECT pin_id,sandbox_id,expires_ms
FROM public.ac_sandbox_pins LIMIT 0;
SELECT sid_hash,user_sub,oauth_enc,created_ms,expires_ms,last_active_ms
FROM public.ac_web_sessions LIMIT 0;

-- Check the unique keys that fence leases, instance ownership and active quota.
DO $$
DECLARE missing text;
BEGIN
  -- pg_get_expr otherwise adds quotes according to the caller's session settings.
  PERFORM pg_catalog.set_config('quote_all_identifiers', 'off', true);
  SELECT a.attrelid::regclass::text INTO missing
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid IN ('public.ac_environments'::regclass, 'public.ac_sandbox_pins'::regclass,
                       'public.ac_web_sessions'::regclass, 'public.sandbox_runs'::regclass)
    AND a.attname='expires_ms' AND a.atttypid<>'bigint'::regtype
  LIMIT 1;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'Expected bigint for %.expires_ms', missing;
  END IF;

  SELECT k.tab || '.' || k.col INTO missing
  FROM (VALUES
    ('ac_environments','account',NULL),
    ('ac_sandbox_pins','pin_id',NULL),
    ('sandboxes','sandbox_id',NULL),
    ('sandboxes','cube_sandbox_id','(cube_sandbox_id IS NOT NULL)'),
    ('tenant_quotas','owner_sub',NULL),
    ('sandbox_runs','sandbox_id','(ended_at IS NULL)'),
    ('sandbox_runs','cube_sandbox_id','(ended_at IS NULL)')
  ) AS k(tab,col,predicate)
  WHERE NOT EXISTS (
    SELECT FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
    WHERE i.indrelid=('public.' || k.tab)::regclass AND a.attname=k.col
      AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indnkeyatts=1
      -- Concurrent reservations do not yet have a Cube ID.
      AND NOT (k.tab='sandbox_runs' AND k.col='cube_sandbox_id' AND i.indnullsnotdistinct)
      AND pg_catalog.pg_get_expr(i.indpred,i.indrelid) IS NOT DISTINCT FROM k.predicate
  ) LIMIT 1;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'Missing required unique index on %', missing;
  END IF;
END $$;
