import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { it } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { postgresRows } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { sandboxSchema } from '../src/agent/sandbox-schema.js'

const migrations = new URL('../deploy/intranet/sql/migrations/', import.meta.url)

async function deployedColumns(client: PoolClient) {
  return (await client.query(`SELECT table_name,column_name,data_type,is_nullable,column_default
    FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name IN ('sandboxes','sandbox_runs','tenant_quotas')
    ORDER BY table_name,column_name`)).rows
}

async function seedLegacyRows(client: PoolClient) {
  await client.query(`
    INSERT INTO ac_schedules (id, owner, ticket, payload, state, next_ms, created_ms)
    VALUES ('cron', 'owner', 'ticket', '{"workspaceId":"ws-b"}', 'active', 50, 1);
    INSERT INTO ac_runs (id, owner, ticket, payload, state, schedule_id, session_id, output, created_ms, updated_ms)
    SELECT 'task', owner, ticket, payload, 'completed', id, 'session-b', 'original', 1, 2 FROM ac_schedules;

    INSERT INTO ac_sandbox_keys
      (sandbox_id, account, provider, cube_sandbox_id, envd_token, created_ms, updated_ms)
    SELECT left(encode(sha256(convert_to(vm, 'UTF8')), 'hex'), 12), 'owner', 'cubesandbox', vm, 'fixture', 1, 2
    FROM (VALUES ('vm-old'), ('vm-a'), ('vm-b')) AS ids(vm);

    INSERT INTO workspaces
      (workspace_id, owner_sub, name, sandbox_id, cube_sandbox_id, sandbox_state,
       last_snapshot_id, backup_enabled, repo_initialized, session_persist, lease_epoch)
    SELECT sid, account, label, sandbox_id, cube_sandbox_id, state, snapshot, true, true, true, 7
    FROM ac_sandbox_keys JOIN (VALUES
      ('owner', 'Default', 'vm-a', 'running', 'snap-a'),
      ('ws-b', 'Second', 'vm-b', 'paused', 'snap-b')
    ) AS previous(sid, label, vm, state, snapshot) ON cube_sandbox_id=vm;

    INSERT INTO ac_paused_sandboxes (account, sandbox_id, revision, sealed)
    SELECT workspace_id, sandbox_id, CASE WHEN sandbox_state='paused' THEN 9 ELSE 0 END, 'sealed-'||workspace_id
    FROM workspaces;

    -- The account summary can refer to the wrong instance and state.
    INSERT INTO user_sandboxes (owner_sub, sandbox_state, artifact_count, artifacts_s3_bytes, boot_count)
    VALUES ('owner', 'stopped', 3, 321, 8);
    INSERT INTO user_projects
      (owner_sub, project_id, name, s3_repo_prefix, last_snapshot_id,
       file_count, s3_bytes, session_count, sessions_s3_bytes)
    VALUES
      ('owner', 'owner', 'stale', 'users/owner', 'old-a', 2, 100, 4, 200),
      ('owner', 'ws-b', 'stale', 'users/owner/workspaces/ws-b', 'old-b', 3, 300, 5, 400),
      ('owner', 'ws-lost', 'orphan', 'users/owner/workspaces/ws-lost', 'old-c', 1, 500, 6, 600);

    -- A retired instance and its successor share one permanent sandbox ID.
    INSERT INTO sandbox_runs
      (run_id, sandbox_id, principal_type, principal_id, workspace_id, lease_epoch, pool_label, cpu_mcpu, mem_mb, ended_at)
    SELECT cube_sandbox_id, sandbox_id, 'human', account, CASE WHEN cube_sandbox_id='vm-old' THEN 'ws-b' ELSE 'owner' END,
           7, 'interactive', 1000, 2048,
           CASE WHEN cube_sandbox_id='vm-old' THEN now() END
    FROM ac_sandbox_keys WHERE cube_sandbox_id IN ('vm-old','vm-a');
  `)
}

it('migrates a multi-sandbox PG account without mixing instances, snapshots or usage',
  { skip: !process.env.ARES_TEST_PG }, async () => {
    const pool = new Pool({ connectionString: process.env.ARES_TEST_PG })
    const schema = 'migration_' + randomBytes(12).toString('hex')
    const files = (await readdir(migrations)).filter(f => /^\d{3}_.*\.sql$/.test(f)).sort()
    assert.ok(files.includes('009_session_creates.sql'))
    assert.ok(files.includes('010_retained_archives.sql'))
    const client = await pool.connect()
    try {
      await client.query(`BEGIN; CREATE SCHEMA ${schema}; SET LOCAL search_path = ${schema}, pg_catalog`)
      // Standalone installs already have the six schemas but no ac_schema_migrations.
      // Their first managed upgrade replays 001..006 before applying the later migrations.
      const scripts = await Promise.all(files.map(async file =>
        (await readFile(new URL(file, migrations), 'utf8')).replace(/\bpublic\b/g, schema)))
      const baseline = scripts.slice(0, 6)
      for (const sql of baseline) await client.query(sql)
      await seedLegacyRows(client)
      for (const sql of baseline) await client.query(sql)

      // When a pause marker points at the other VM, neither the table merge nor
      // the rewritten credential keys may survive the failed upgrade.
      const upgrade = scripts.slice(6).join('\n')
      await client.query('SAVEPOINT old_schema')
      await client.query(`UPDATE ac_paused_sandboxes SET sandbox_id=(
        SELECT sandbox_id FROM ac_sandbox_keys WHERE cube_sandbox_id='vm-old') WHERE account='ws-b'`)
      await assert.rejects(client.query(upgrade), /Conflicting sandbox resume binding/)
      await client.query('ROLLBACK TO old_schema')
      const original = await client.query(`SELECT w.workspace_id,p.sealed,k.cube_sandbox_id
        FROM workspaces w JOIN ac_paused_sandboxes p ON w.workspace_id=p.account
        JOIN ac_sandbox_keys k ON k.sandbox_id=p.sandbox_id WHERE w.workspace_id='ws-b'`)
      assert.deepEqual(original.rows, [{ workspace_id: 'ws-b', sealed: 'sealed-ws-b', cube_sandbox_id: 'vm-b' }])
      await client.query(upgrade)
      const created = await client.query(`INSERT INTO ac_session_creates(owner,ticket,sandbox_id)
        VALUES('client:owner','request:retry','ws-b') RETURNING session_id,synced,preparing_until_ms`)
      assert.deepEqual(created.rows, [{ session_id: null, synced: false, preparing_until_ms: null }])

      const sandboxes = await client.query({ rowMode: 'array', text: `
        SELECT sandbox_id, owner_sub, name, cube_sandbox_id, sandbox_state, last_snapshot_id,
               backup_enabled, repo_initialized, session_persist, lease_epoch::int,
               file_count, s3_bytes::int, session_count, sessions_s3_bytes::int, artifact_count
        FROM sandboxes ORDER BY sandbox_id` })
      assert.deepEqual(sandboxes.rows, [
        ['owner', 'owner', 'Default', 'vm-a', 'running', 'snap-a', true, true, true, 7, 2, 100, 4, 200, 0],
        ['ws-b', 'owner', 'Second', 'vm-b', 'paused', 'snap-b', true, true, true, 7, 3, 300, 5, 400, 0],
      ])
      const runs = await client.query({ rowMode: 'array', text: `
        SELECT sandbox_id, cube_sandbox_id, ended_at IS NULL FROM sandbox_runs ORDER BY run_id` })
      assert.deepEqual(runs.rows, [['owner', 'vm-a', true], ['ws-b', 'vm-old', false]])
      const previous = await client.query("SELECT sandbox_id FROM ac_sandbox_keys WHERE cube_sandbox_id='vm-old'")
      assert.deepEqual(previous.rows, [{ sandbox_id: 'ws-b' }])
      const attached = await client.query({ rowMode: 'array', text: `
        SELECT p.sandbox_id,p.cube_sandbox_id,p.revision::int,p.sealed,k.envd_token
        FROM ac_paused_sandboxes p JOIN ac_sandbox_keys k USING (sandbox_id,cube_sandbox_id)
        ORDER BY p.sandbox_id` })
      assert.deepEqual(attached.rows, [
        ['owner','vm-a',0,'sealed-owner','fixture'],
        ['ws-b','vm-b',9,'sealed-ws-b','fixture'],
      ])
      const account = await client.query({ rowMode: 'array', text: `
        SELECT artifact_count::int, artifacts_s3_bytes::int, (payload::json->>'boot_count')::int
        FROM ac_migration_archive WHERE source='account' AND record_key='owner'` })
      assert.deepEqual(account.rows, [[3, 321, 8]])
      const orphan = await client.query({ rowMode: 'array', text: `
        SELECT payload::json->>'s3_repo_prefix', payload::json->>'last_snapshot_id'
        FROM ac_migration_archive WHERE source='project' AND record_key='ws-lost'` })
      assert.deepEqual(orphan.rows, [['users/owner/workspaces/ws-lost', 'old-c']])
      const obsolete = await client.query(`
        SELECT table_name FROM information_schema.columns WHERE table_schema=current_schema() AND (
          table_name IN ('workspaces', 'user_projects', 'user_sandboxes')
          OR (table_name IN ('sandboxes', 'sandbox_runs') AND column_name='workspace_id')
        )`)
      assert.deepEqual(obsolete.rows, [])
      const history = await client.query({ rowMode: 'array', text: `
        SELECT r.session_id, r.output, r.payload, s.payload, s.next_ms::int
        FROM ac_runs r JOIN ac_schedules s ON s.id=r.schedule_id AND s.owner=r.owner` })
      assert.deepEqual(history.rows, [['session-b', 'original', '{"workspaceId":"ws-b"}', '{"workspaceId":"ws-b"}', 50]])

      const rows = postgresRows(client)
      const governance = new UserGovernanceStore({
        dialect: 'pg', rows, write: (_, fn) => fn(rows), close: async () => {},
      })
      const usage = await governance.clusterOverview()
      assert.equal(usage.totalUsers, 1)
      assert.equal(usage.totalSandboxes, 2)
      assert.deepEqual(usage.byState, { running: 1, paused: 1 })
      assert.equal(usage.totalSessions, 9)
      assert.equal(usage.totalArtifacts, 3)
      assert.equal(usage.s3TotalBytes, 1321)

      // Fresh standalone boot and an upgraded deployment must accept the same queries.
      const upgraded = await deployedColumns(client)
      await client.query(`CREATE SCHEMA ${schema}_fresh; SET LOCAL search_path = ${schema}_fresh, pg_catalog`)
      await client.query(sandboxSchema)
      assert.deepEqual(await deployedColumns(client), upgraded)
    } finally {
      try { await client.query('ROLLBACK') } finally {
        client.release()
        await pool.end()
      }
    }
  })
