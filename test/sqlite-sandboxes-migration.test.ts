import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { openDatabase, SandboxKeys, type Database } from '../src/agent/db.js'
import { ensureSandboxSchema, Sandboxes } from '../src/agent/sandboxes.js'
import { SecretBox } from '../src/auth/seal.js'
import { ResumeStore } from '../src/runtime/resume-store.js'

const migrations = new URL('../deploy/intranet/sql/migrations/', import.meta.url)

for (const withBindings of [false, true]) {
  it('opens a pre-upgrade SQLite database twice with ' + (withBindings ? 'a running binding' : 'only credentials'), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ac-upgrade-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const box = new SecretBox(randomBytes(32).toString('hex'))
    const cubeId = 'vm-original'
    const digest = createHash('sha256').update(cubeId).digest('hex').slice(0, 12)
    const legacy = new DatabaseSync(join(dir, 'agent.db'))
    try {
      legacy.exec(`CREATE TABLE ac_sandbox_keys (
        sandbox_id TEXT PRIMARY KEY, account TEXT, provider TEXT, cube_sandbox_id TEXT,
        envd_token TEXT, created_ms BIGINT, updated_ms BIGINT, revoked_ms BIGINT)`)
      legacy.prepare("INSERT INTO ac_sandbox_keys VALUES (?,'sam','cubesandbox',?,?,1,1,NULL)")
        .run(digest, cubeId, box.seal('original', 'envd:' + digest))
      if (withBindings) {
        legacy.exec('CREATE TABLE ac_paused_sandboxes(account TEXT PRIMARY KEY, sandbox_id TEXT, revision BIGINT, sealed TEXT)')
        const payload = { cubeId, template: 'base', traffic: 'fixture', createdAt: 1, dshPid: 7, launchPath: '/?token=one' }
        const context = JSON.stringify(['cube-running-v1', 'sam', digest, 0])
        legacy.prepare("INSERT INTO ac_paused_sandboxes VALUES ('sam',?,0,?)")
          .run(digest, box.seal(JSON.stringify(payload), context))
      }
    } finally {
      legacy.close()
    }
    for (let i = 0; i < 2; i++) {
      const db = await openDatabase(dir)
      try {
        const keys = new SandboxKeys(db, box)
        assert.equal((await keys.getActive(cubeId))?.envd_token, 'original')
        assert.equal(await keys.getActive(digest), null)
        if (withBindings) {
          assert.equal((await new ResumeStore(db, box).loadRunning('sam'))?.cubeId, cubeId)
          assert.equal((await new Sandboxes(db).getOwned('sam', 'sam'))?.cubeSandboxId, cubeId)
        }
      } finally {
        await db.close()
      }
    }
  })
}

function inMemory() {
  const sqlite = new DatabaseSync(':memory:')
  const rows: Database['rows'] = async <T>(sql: string, ...args: Array<number | string | null>) =>
    sqlite.prepare(sql).all(...args) as T[]
  const db: Database = {
    dialect: 'sqlite',
    rows,
    async write(_key, fn) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn(rows)
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
    async close() { sqlite.close() },
  }
  return { db, sqlite }
}

async function oldDatabase(sqlite: DatabaseSync) {
  for (const file of ['003_workspaces.sql', '006_user_governance_and_metrics.sql']) {
    const sql = await readFile(new URL(file, migrations), 'utf8')
    sqlite.exec(sql.replaceAll('public.', ''))
  }
  sqlite.exec(`
    ALTER TABLE workspaces ADD COLUMN cube_sandbox_id TEXT;
    ALTER TABLE workspaces ADD COLUMN profile_code TEXT NOT NULL DEFAULT 'standard';
    CREATE TABLE ac_environments (account TEXT PRIMARY KEY, next_ms INTEGER, revision INTEGER);
    CREATE TABLE ac_sandbox_keys (sandbox_id TEXT PRIMARY KEY, account TEXT, provider TEXT, cube_sandbox_id TEXT);
    INSERT INTO ac_environments VALUES ('ws-a', 1234000, 4);
    INSERT INTO ac_sandbox_keys VALUES ('current', 'sam', 'cubesandbox', 'cube-b');
    INSERT INTO workspaces(workspace_id,owner_sub,name,sandbox_id,cube_sandbox_id,sandbox_state,
                           repo_initialized,last_snapshot_id,lease_epoch)
    VALUES ('ws-a','sam','One','old-a','cube-a','paused',TRUE,'snapshot-a',13),
           ('ws-b','sam','Two','current',NULL,'running',TRUE,'snapshot-b',16);
    INSERT INTO sandbox_runs(run_id,sandbox_id,workspace_id,principal_type,principal_id,lease_epoch,pool_label,
                             cpu_mcpu,mem_mb,ended_at)
    VALUES ('r1','old-a','ws-a','human','sam',13,'interactive',2000,4096,NULL),
           ('r2','current','ws-b','human','sam',16,'interactive',1000,2048,NULL),
           ('r3','unmapped','ws-b','human','sam',11,'interactive',1000,2048,CURRENT_TIMESTAMP);
    INSERT INTO user_sandboxes(owner_sub,sandbox_state,artifact_count,artifacts_s3_bytes,boot_count)
    VALUES ('sam','stopped',2,40,7);
    INSERT INTO user_projects(project_id,owner_sub,name,s3_repo_prefix,last_snapshot_id,s3_bytes,session_count)
    VALUES ('ws-a','sam','wrong','users/sam/workspaces/ws-a','older',10,3),
           ('ws-b','sam','wrong','users/sam/workspaces/ws-b','older',20,4),
           ('deleted','sam','old','users/sam/workspaces/deleted','deleted',20,1);
  `)
}

it('upgrades both local sandbox bindings once, without losing per-sandbox or account-only metadata',
  { skip: !existsSync(migrations) }, async () => {
    const { db, sqlite } = inMemory()
    const fresh = inMemory()
    try {
      await oldDatabase(sqlite)
      await ensureSandboxSchema(db)
      await ensureSandboxSchema(db)
      const list = await db.rows(`SELECT sandbox_id,cube_sandbox_id,sandbox_state,name,last_snapshot_id,lease_epoch,
        session_count,s3_bytes,artifact_count,last_sync_revision,cpu_mcpu FROM sandboxes ORDER BY sandbox_id`)
      assert.deepEqual(list.map(r => Object.values(r)), [
        ['ws-a','cube-a','paused','One','snapshot-a',13,3,10,0,4,2000],
        ['ws-b','cube-b','running','Two','snapshot-b',16,4,20,0,0,1000],
      ])
      const runs = await db.rows('SELECT sandbox_id,cube_sandbox_id FROM sandbox_runs ORDER BY run_id')
      assert.deepEqual(runs.map(r => Object.values(r)), [['ws-a','cube-a'],['ws-b','cube-b'],['ws-b',null]])
      const removed = await db.rows("SELECT name FROM sqlite_schema WHERE name IN ('user_sandboxes','user_projects','workspaces')")
      assert.deepEqual(removed, [])
      const old = await db.rows(`SELECT payload,artifact_count,artifacts_s3_bytes FROM ac_migration_archive
        WHERE source='account' AND record_key='sam'`)
      assert.equal(old[0]!.artifact_count, 2)
      assert.equal(old[0]!.artifacts_s3_bytes, 40)
      assert.equal(JSON.parse(String(old[0]!.payload)).boot_count, 7)
      const digest = await db.rows("SELECT payload FROM ac_migration_archive WHERE source='run' AND record_key='r3'")
      assert.equal(JSON.parse(String(digest[0]!.payload)).digest, 'unmapped')
      const orphan = await db.rows("SELECT payload FROM ac_migration_archive WHERE source='project' AND record_key='deleted'")
      assert.equal(JSON.parse(String(orphan[0]!.payload)).s3_repo_prefix, 'users/sam/workspaces/deleted')
      assert.equal((await db.rows("SELECT max_sandboxes FROM policy_tiers WHERE tier_code='normal'"))[0]!.max_sandboxes, 20)
      await ensureSandboxSchema(fresh.db)
      for (const table of ['sandboxes', 'sandbox_runs']) {
        const columns = `SELECT name,type,"notnull",dflt_value,pk FROM pragma_table_info('${table}') ORDER BY name`
        assert.deepEqual(await db.rows(columns), await fresh.db.rows(columns))
      }
      assert.deepEqual(await db.rows('PRAGMA foreign_key_check'), [])
    } finally {
      await db.close()
      await fresh.db.close()
    }
  })

it('rolls back the local schema upgrade when a live instance cannot be identified',
  { skip: !existsSync(migrations) }, async () => {
    const { db, sqlite } = inMemory()
    try {
      await oldDatabase(sqlite)
      sqlite.exec("DELETE FROM ac_sandbox_keys WHERE sandbox_id='current'")
      await assert.rejects(ensureSandboxSchema(db), /Missing native CubeSandbox ID/)
      const original = await db.rows('SELECT workspace_id,sandbox_id FROM workspaces ORDER BY workspace_id')
      assert.deepEqual(original.map(r => Object.values(r)), [['ws-a','old-a'],['ws-b','current']])
      assert.equal((await db.rows('SELECT * FROM user_projects')).length, 3)
      assert.deepEqual(await db.rows("SELECT name FROM sqlite_schema WHERE name='sandboxes'"), [])
    } finally {
      await db.close()
    }
  })

it('preserves an implicit default sandbox without reviving unrelated deleted sandboxes',
  { skip: !existsSync(migrations) }, async () => {
    const { db, sqlite } = inMemory()
    try {
      await oldDatabase(sqlite)
      sqlite.exec(`DROP TABLE sandbox_runs;
        DROP TABLE workspaces;
        INSERT INTO user_projects(project_id,owner_sub,name,s3_repo_prefix,last_opened_at,session_count)
        VALUES('sam','sam','Default','users/sam','2026-05-16T12:15:33.000Z',5)`)
      const store = new Sandboxes(db)
      await store.ensure()
      const items = await store.listByOwner('sam')
      assert.equal(items.length, 1)
      assert.equal(items[0]!.sandboxId, 'sam')
      assert.equal(items[0]!.lastActiveAt, Date.parse('2026-05-16T12:15:33.000Z'))
      assert.equal((await db.rows("SELECT session_count FROM sandboxes WHERE sandbox_id='sam'"))[0]!.session_count, 5)
    } finally {
      await db.close()
    }
  })
