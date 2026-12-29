import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Environments, OwnerBusy, type Database } from '../src/agent/db.js'
import { nativeRepository } from '../src/backup-proxy/config.js'
import { collectRepositories } from '../src/backup-proxy/gc.js'

const current = 'a'.repeat(64)
const older = 'b'.repeat(64)

test('GC only receives its own S3 credentials and canonical per-sandbox repository', () => {
  const env = {
    GC_S3_ACCESS_KEY: 'collector', GC_S3_SECRET_KEY: 'only-gc', S3_ACCESS_KEY: 'proxy',
    S3_ENDPOINT: 'https://store:8443/', S3_BUCKET: 'restic-test', RESTIC_PASSWORD: 'test',
    ARES_RESTIC_SIGNING_KEY: 'never-in-gc', GC_DATABASE_URL: 'private',
  }
  const child = nativeRepository('GC', 'alice', env).env
  assert.equal(child.AWS_ACCESS_KEY_ID, 'collector')
  assert.equal(child.RESTIC_REPOSITORY, 's3:https://store:8443/restic-test/restic/v1/users/alice/workspaces/alice/')
  assert.equal(child.ARES_RESTIC_SIGNING_KEY, undefined)
  assert.equal(child.GC_DATABASE_URL, undefined)
  assert.equal(child.S3_ACCESS_KEY, undefined)
  assert.throws(() => nativeRepository('GC', '../alice', env))
  assert.throws(() => nativeRepository('GC', 'alice', { ...env, GC_S3_ACCESS_KEY: '' }))
  assert.throws(() => nativeRepository('GC', 'alice', { ...env, S3_PREFIX: '/other/../' }))
})

test('GC protects running, leased and changing sandboxes and defaults to dry-run', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE sandboxes(sandbox_id TEXT, owner_sub TEXT, lease_epoch TEXT, backup_enabled BOOLEAN,
             repo_initialized BOOLEAN, last_snapshot_id TEXT, sandbox_state TEXT);
           CREATE TABLE ac_environments(account TEXT PRIMARY KEY, holder TEXT, expires_ms INTEGER);
           INSERT INTO ac_environments VALUES ('bob', 'owner', 9999999999999);
           INSERT INTO sandboxes VALUES
             ('alice','alice','7',TRUE,TRUE,'${current}','terminated'),
             ('bob','bob','8',TRUE,TRUE,'${current}','terminated'),
             ('cal','cal','9',TRUE,TRUE,'${current}','running'),
             ('dan','dan','9',FALSE,TRUE,'${current}','terminated'),
             ('eve','eve','9',TRUE,TRUE,'${current}','paused')`)
  const adapter: Database['rows'] = async <T>(sql: string, ...values: (string | number | null)[]) => {
    return db.prepare(sql.replaceAll('db_now_ms()', '1000')).all(...values) as T[]
  }
  const gateway = new Environments({ rows: adapter }, 60_000)
  const calls: string[][] = []
  const run = async (account: string, args: string[]) => {
    await assert.rejects(gateway.acquire(account), OwnerBusy)
    calls.push([account, ...args])
    return JSON.stringify([{ keep: [{ id: current }], remove: [{ id: older }] }])
  }
  assert.deepEqual(await collectRepositories(adapter, run),
    { sandboxes: 2, planned: 1, removed: 0, skipped: 1, failed: 0 })
  assert.deepEqual(calls, [
    ['alice', 'forget', '--keep-last', '20', '--keep-hourly', '24', '--keep-daily', '7', '--dry-run', '--json'],
  ])
  const applied = await collectRepositories(adapter, run, true)
  assert.equal(applied.removed, 1)
  assert.deepEqual(calls.at(-1), ['alice', 'forget', '--prune', older])
  const protectedPlan = await collectRepositories(adapter, async (_sandbox, args) => {
    if (args.includes('--dry-run')) return JSON.stringify([{ keep: null, remove: [{ id: current }, { id: older }] }])
    assert.deepEqual(args, ['forget', '--prune', older])
    return ''
  }, true)
  assert.equal(protectedPlan.removed, 1)
  const denied = await collectRepositories(adapter, async () =>
    JSON.stringify([{ keep: [], remove: [{ id: older }] }]), true)
  assert.equal(denied.failed, 1)
  db.exec("INSERT INTO sandboxes VALUES ('fred','fred','2',TRUE,TRUE,NULL,'terminated')")
  const missing = await collectRepositories(adapter, run)
  assert.equal(missing.failed, 1)
  assert.ok(!calls.some(call => call[0] === 'fred'))
  const raced = await collectRepositories(adapter, async (account, args) => {
    db.exec("UPDATE sandboxes SET lease_epoch = '10' WHERE sandbox_id = 'alice'")
    return run(account, args)
  }, true)
  assert.equal(raced.skipped, 2)
  assert.equal(raced.removed, 0)
  await (await gateway.acquire('alice')).release()
})
