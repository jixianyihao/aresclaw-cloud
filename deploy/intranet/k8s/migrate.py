"""Build one psql transaction for the AresClaw business DB. Cube owns its schema."""
from pathlib import Path
import hashlib
import re

MIGRATIONS = Path(__file__).resolve().parents[1] / "sql" / "migrations"


def script(directory=MIGRATIONS):
    files = sorted(directory.glob("*.sql"))
    if not files:
        raise ValueError("没有找到业务库迁移文件")
    lines = [r"""\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL search_path = public, pg_catalog;
SELECT pg_advisory_xact_lock(hashtext('aresclaw.schema'));
CREATE TABLE IF NOT EXISTS public.ac_schema_migrations (
  version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
);
"""]
    for i, path in enumerate(files, 1):
        if not re.fullmatch(rf"{i:03d}_[a-z0-9_]+\.sql", path.name):
            raise ValueError("迁移文件应按 001、002 顺序编号，检查 " + path.name)
        body = path.read_text(encoding="utf-8")
        digest = hashlib.sha256(body.encode()).hexdigest()
        lines.append(fr"""
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.ac_schema_migrations WHERE version='{path.stem}' AND sha256<>'{digest}') THEN
    RAISE EXCEPTION 'Migration changed: {path.stem}. Restore it and add a new version.';
  END IF;
END $$;
SELECT NOT EXISTS (SELECT FROM public.ac_schema_migrations WHERE version='{path.stem}') AS pending \gset
\if :pending
{body}
INSERT INTO public.ac_schema_migrations(version,sha256) VALUES ('{path.stem}','{digest}');
\endif
""")
    lines.append("""SELECT id,name,cube_template_id,default_model,config,enabled,code,visible,allow_skill_install
FROM public.business_templates LIMIT 0;
SELECT tier_code,idle_policy,max_sandboxes FROM public.policy_tiers LIMIT 0;
SELECT owner_sub,tier_code,max_sandboxes FROM public.user_policies LIMIT 0;
SELECT id,target_type,target_id FROM public.policy_audit_logs LIMIT 0;
SELECT sandbox_id,cube_sandbox_id,owner_sub,sandbox_state,profile_code,lease_epoch,
       dsh_pid,launch_path,vm_created_at,envd_token_enc,traffic_token_enc,dsh_cookie_enc,
       repo_initialized,backup_enabled,last_snapshot_id,session_count,s3_bytes
FROM public.sandboxes LIMIT 0;
SELECT sandbox_id,owner_sub,s3_bytes FROM public.ac_retained_archives LIMIT 0;
SELECT sandbox_id,cube_sandbox_id FROM public.sandbox_runs LIMIT 0;
SELECT owner_sub,max_running_sandboxes FROM public.tenant_quotas LIMIT 0;
SELECT account,holder,expires_ms,next_ms FROM public.ac_environments LIMIT 0;
SELECT pin_id,sandbox_id,expires_ms FROM public.ac_sandbox_pins LIMIT 0;
SELECT sid_hash,user_sub,oauth_enc,expires_ms FROM public.ac_web_sessions LIMIT 0;
COMMIT;
""")
    return "\n".join(lines)


if __name__ == "__main__":
    print(script())
