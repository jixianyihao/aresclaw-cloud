"""Build one psql transaction for the AresClaw business DB. Cube owns its schema."""
from pathlib import Path
import hashlib
import re

MIGRATIONS = Path(__file__).resolve().parents[1] / "sql" / "migrations"


def script(directory=MIGRATIONS):
    files = sorted(directory.glob("*.sql"))
    if not files or files[0].name != "001_init.sql":
        raise ValueError("业务库迁移必须从 001_init.sql 开始")
    for i, path in enumerate(files, 1):
        if not re.fullmatch(rf"{i:03d}_[a-z0-9_]+\.sql", path.name):
            raise ValueError("迁移文件应按 001、002 顺序编号，检查 " + path.name)
    versions = ", ".join(f"'{path.stem}'" for path in files)
    lines = [fr"""\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL search_path = public, pg_catalog;
SELECT pg_advisory_xact_lock(hashtext('aresclaw.schema'));
CREATE TABLE IF NOT EXISTS public.ac_schema_migrations (
  version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
);
DO $$
DECLARE
  planned CONSTANT text[] := ARRAY[{versions}];
  applied text[] := ARRAY(SELECT version FROM public.ac_schema_migrations ORDER BY version COLLATE "C");
BEGIN
  IF applied IS DISTINCT FROM planned[1:cardinality(applied)] THEN
    RAISE EXCEPTION 'Migration history mismatch. Restore applied filenames and append new versions only.';
  END IF;
END $$;
"""]
    for path in files:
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
    lines.append((MIGRATIONS.parent / "verify.sql").read_text(encoding="utf-8"))
    lines.append("COMMIT;\n")
    return "\n".join(lines)


if __name__ == "__main__":
    import sys
    sys.stdout.buffer.write(script().encode("utf-8"))
