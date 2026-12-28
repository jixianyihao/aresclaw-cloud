import type { Database } from './db.js'

type Rows = Database['rows']

async function columns(rows: Rows, table: string): Promise<Set<string>> {
  const result = await rows<{ name: string }>(`PRAGMA table_info(${table})`)
  return new Set(result.map(c => c.name))
}

/** Keep legacy integers and timestamps in SQLite rather than round-tripping them through JavaScript. */
async function archiveMetrics(rows: Rows, table: 'user_sandboxes' | 'user_projects') {
  const fields = await columns(rows, table)
  const pairs = [...fields].map(f => `'${f.replaceAll("'", "''")}',"${f.replaceAll('"', '""')}"`)
  const projection = table === 'user_sandboxes'
    ? "'account', owner_sub, artifact_count, artifacts_s3_bytes"
    : "'project', project_id, 0, 0"
  await rows(`INSERT INTO ac_migration_archive(source,record_key,artifact_count,artifacts_s3_bytes,payload)
    SELECT ${projection},json_object(${pairs.join(',')}) FROM ${table}`)
}

async function renameBindings(rows: Rows, usageColumns: string[]) {
  await rows('ALTER TABLE workspaces RENAME TO sandboxes')
  await rows('ALTER TABLE sandboxes RENAME COLUMN sandbox_id TO old_instance')
  await rows('ALTER TABLE sandboxes RENAME COLUMN workspace_id TO sandbox_id')
  await rows('ALTER TABLE sandbox_runs RENAME COLUMN sandbox_id TO old_instance')
  await rows('ALTER TABLE sandbox_runs RENAME COLUMN workspace_id TO sandbox_id')
  await rows('ALTER TABLE sandbox_runs ADD COLUMN cube_sandbox_id TEXT')
  const existing = await columns(rows, 'sandboxes')
  for (const column of [
    "cluster_id TEXT NOT NULL DEFAULT 'default'", "profile_code TEXT NOT NULL DEFAULT 'standard'",
    'cube_sandbox_id TEXT', ...usageColumns,
  ]) {
    if (!existing.has(column.split(' ')[0]!)) await rows(`ALTER TABLE sandboxes ADD COLUMN ${column}`)
  }
}

async function resolveInstances(rows: Rows) {
  const hasOldKeys = (await columns(rows, 'ac_sandbox_keys')).has('sandbox_id')
  if (hasOldKeys) {
    const conflict = await rows(`SELECT 1 FROM sandboxes s JOIN ac_sandbox_keys k ON k.sandbox_id=s.old_instance
      WHERE k.provider='cubesandbox' AND (k.account NOT IN (s.owner_sub,s.sandbox_id)
      OR k.cube_sandbox_id <> s.cube_sandbox_id) LIMIT 1`)
    if (conflict.length) throw Error('Conflicting CubeSandbox binding in existing database')
    await rows(`UPDATE sandboxes AS s SET cube_sandbox_id=k.cube_sandbox_id
      FROM ac_sandbox_keys k WHERE s.cube_sandbox_id IS NULL AND k.sandbox_id=s.old_instance
      AND k.provider='cubesandbox' AND k.account IN (s.owner_sub,s.sandbox_id)`)
  }

  // A run that ended before a rebuild must not inherit the current VM.
  await rows(`UPDATE sandbox_runs AS r SET cube_sandbox_id=s.cube_sandbox_id
    FROM sandboxes s WHERE r.sandbox_id=s.sandbox_id AND r.old_instance=s.old_instance`)
  if (hasOldKeys) {
    await rows(`UPDATE sandbox_runs AS r SET cube_sandbox_id=k.cube_sandbox_id
      FROM ac_sandbox_keys k WHERE r.cube_sandbox_id IS NULL AND k.sandbox_id=r.old_instance
      AND k.provider='cubesandbox' AND (r.principal_type='sdk_client' OR k.account IN (r.principal_id,r.sandbox_id))`)
  }

  const missing = 'old_instance IS NOT NULL AND cube_sandbox_id IS NULL'
  const live = await rows(`SELECT 1 FROM sandboxes WHERE ${missing} AND sandbox_state<>'terminated'
    UNION ALL SELECT 1 FROM sandbox_runs WHERE ${missing} AND ended_at IS NULL LIMIT 1`)
  if (live.length) throw Error('Missing native CubeSandbox ID for a live binding')
  await rows(`INSERT INTO ac_migration_archive(source,record_key,payload)
    SELECT 'binding',sandbox_id,json_object('digest',old_instance) FROM sandboxes WHERE ${missing}
    UNION ALL SELECT 'run',run_id,json_object('digest',old_instance) FROM sandbox_runs WHERE ${missing}`)
}

async function finishBindings(rows: Rows) {
  // SQLite requires dropping dependent indexes explicitly. The installer recreates the current ones.
  for (const index of ['idx_ws_owner', 'idx_ws_owner_profile', 'idx_ws_sandbox', 'idx_ws_reclaim',
    'idx_ws_restore', 'idx_runs_workspace', 'idx_runs_sandbox']) {
    await rows(`DROP INDEX IF EXISTS ${index}`)
  }
  await rows('ALTER TABLE sandboxes DROP COLUMN old_instance')
  await rows('ALTER TABLE sandbox_runs DROP COLUMN old_instance')
  await rows(`UPDATE sandboxes AS s SET cpu_mcpu=r.cpu_mcpu, mem_mb=r.mem_mb
    FROM sandbox_runs r WHERE r.sandbox_id=s.sandbox_id AND r.ended_at IS NULL`)
}

/** Equivalent to migration 007, inside the gateway's schema transaction. */
export async function prepareSqliteSandboxes(rows: Rows, usageColumns: string[]) {
  const tables = new Set((await rows("SELECT name FROM sqlite_schema WHERE type='table'")).map(t => t.name))
  if (tables.has('workspaces')) {
    await renameBindings(rows, usageColumns)
    await resolveInstances(rows)
    await finishBindings(rows)
  }
  for (const table of ['policy_tiers', 'user_policies']) {
    if (tables.has(table) && (await columns(rows, table)).has('max_projects')) {
      await rows(`ALTER TABLE ${table} RENAME COLUMN max_projects TO max_sandboxes`)
    }
  }
}

// Older single-sandbox installations have the catalog but no business table.
// Only the implicit default sandbox can be reconstructed without reviving deletions.
export async function mergeSqliteMetrics(rows: Rows) {
  const legacy = await rows("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('user_sandboxes','user_projects')")
  if (!legacy.length) return
  if (legacy.some(t => t.name === 'user_sandboxes')) {
    await archiveMetrics(rows, 'user_sandboxes')
    await rows('DROP TABLE user_sandboxes')
  }
  if (legacy.some(t => t.name === 'user_projects')) {
    await archiveMetrics(rows, 'user_projects')
    await rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,last_active_at,created_at,updated_at)
      SELECT project_id,owner_sub,name,COALESCE(last_opened_at,updated_at),created_at,updated_at
      FROM user_projects WHERE project_id=owner_sub ON CONFLICT(sandbox_id) DO NOTHING`)
    await rows(`UPDATE sandboxes AS s SET file_count=p.file_count, s3_bytes=p.s3_bytes, session_count=p.session_count,
      sessions_s3_bytes=p.sessions_s3_bytes, oversized_skipped_count=p.oversized_skipped_count,
      last_synced_at=p.last_synced_at, last_snapshot_id=COALESCE(s.last_snapshot_id,p.last_snapshot_id)
      FROM user_projects p WHERE p.project_id=s.sandbox_id AND p.owner_sub=s.owner_sub`)
    await rows('DROP TABLE user_projects')
  }
  await rows(`UPDATE sandboxes AS s SET last_sync_revision=e.revision,
      next_wake_at=strftime('%Y-%m-%d %H:%M:%f',e.next_ms/1000.0,'unixepoch')
    FROM ac_environments e WHERE e.account=s.sandbox_id`)
}
