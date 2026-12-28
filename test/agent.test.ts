import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { SignJWT, generateKeyPair } from 'jose'
import { Environments, openDatabase, OwnerBusy, SandboxKeys, type Database } from '../src/agent/db.js'
import { Clients } from '../src/agent/auth.js'
import { Tasks, parseInput, runView, scheduleView, type Run } from '../src/agent/tasks.js'
import { AgentWorker } from '../src/agent/worker.js'

async function testDb(work: (db: Database) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ares-db-'))
  const db = await openDatabase(dir, process.env.ARES_TEST_PG)
  try {
    await work(db)
  } finally {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}
const input = { mode: 'batch' as const, prompt: 'Summarize.', inputs: [], outputs: [] }

it('scope comes from server configuration, never IDs in the body', async () => {
  assert.throws(() => parseInput({ prompt: 'go', user: 'demo1' }, false, false))
  assert.throws(() => parseInput({ prompt: 'go', session_id: 'foo' }, false, false))
  assert.throws(() => parseInput({ prompt: 'go', sandbox_id: 'ws-a', mode: 'batch' }, true, false))
  assert.throws(() => parseInput({ prompt: 'go', sandbox_id: ':invalid' }, true, false))
  assert.throws(() => parseInput({ prompt: 'go', workspace_id: 'ws-a' }, true, true))
  assert.throws(() => parseInput({ prompt: 'go', mode: 'personal' }, false, false))
  for (const name of [
    '../bad',
    'file:stream',
    'aux.txt',
    'COM1',
    'trailing.',
    'NUL',
    'dir\\out.txt',
    '文'.repeat(90),
  ]) {
    assert.throws(() => parseInput({ prompt: 'go', outputs: [name] }, true, false))
  }
  assert.deepEqual(parseInput({ prompt: 'go', outputs: ['季度报告.csv'] }, true, false).outputs, ['季度报告.csv'])
  assert.throws(() => parseInput({ prompt: 'go', at: 'now' }, true, true))
  const token = randomUUID()
  let enabled = true
  const clients = new Clients(
    [{ id: 'app', user: 'demo1', tokenSha256: createHash('sha256').update(token).digest('hex') }],
    () => enabled,
  )
  assert.equal(await clients.authenticate('Bearer ' + token), 'app:demo1')
  enabled = false
  await assert.rejects(clients.authenticate('Bearer ' + token))
  await assert.rejects(clients.authenticate())
})

it('OAuth enforces issuer, expiration, audience, scope and exact subject', async () => {
  const keys = await generateKeyPair('ES256')
  const clients = new Clients([{ id: 'a', subject: 'service' }], () => true, {
    issuer: 'idp',
    audience: 'ares',
    keys: async () => keys.publicKey,
  })
  const auth = async (sub = 'service', scope = 'aresclaw.run', aud = 'ares', issuer = 'idp', expiry = '2m') => {
    const token = await new SignJWT({ scope })
      .setProtectedHeader({ alg: 'ES256' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(sub)
      .setExpirationTime(expiry)
      .sign(keys.privateKey)
    return clients.authenticate('Bearer ' + token)
  }
  assert.equal(await auth(), 'a:')
  await assert.rejects(auth('other'))
  await assert.rejects(auth('service', 'wrong'))
  await assert.rejects(auth('service', 'aresclaw.run', 'foreign'))
  await assert.rejects(auth('service', 'aresclaw.run', 'ares', 'other-issuer'))
  await assert.rejects(auth('service', 'aresclaw.run', 'ares', 'idp', '-5m'))
})

it('only one of eight contenders owns an environment and stale holders cannot publish or release', () =>
  testDb(async (db) => {
    const account = randomUUID()
    const env = new Environments(db, 30000)
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => env.acquire(account)))
    assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
    const old = attempts.find((r) => r.status === 'fulfilled')!.value
    // due() compares against the database clock, which can differ from the test host's.
    const now = Number((await db.rows('SELECT db_now_ms() AS ms'))[0]!.ms)
    await old.checkpoint(now - 500, 2)
    await db.rows('UPDATE ac_environments SET expires_ms=0 WHERE account=?', account)
    assert.equal(
      (await env.due(10, 10)).some((row) => row.account === account),
      true,
    )
    const fresh = await env.acquire(account)
    await assert.rejects(old.check())
    await assert.rejects(old.reserveAlarm(now))
    await assert.rejects(old.checkpoint(null, 3))
    await old.release()
    await fresh.check()
    await assert.rejects(fresh.checkpoint(null, 1))
    await assert.rejects(env.acquire(account), OwnerBusy)
    await fresh.checkpoint(null, 3)
    const next = now - 100
    await fresh.reserveAlarm(next)
    await fresh.reserveAlarm(next + 86400000)
    await db.rows('UPDATE ac_environments SET expires_ms=0 WHERE account=?', account)
    const alarm = (await env.due(10, 10)).find((row) => row.account === account)
    assert.equal(Number(alarm?.next_ms), next)
    const takeover = await env.acquire(account)
    await takeover.checkpoint(null, 4)
    await takeover.release()
    assert.equal(
      (await env.due(10, 10)).some((row) => row.account === account),
      false,
    )
  }))

it('persists, reassigns, and revokes per-sandbox envd keys in the database', () =>
  testDb(async (db) => {
    const keys = new SandboxKeys(db)
    const id = 'cube-' + randomUUID()
    await keys.record({
      account: '_standby',
      provider: 'cubesandbox',
      cubeSandboxId: id,
      envdToken: 'tok-' + id,
    })
    const initial = await keys.getActive(id)
    assert.equal(initial?.account, '_standby')
    assert.equal(initial?.sandbox_id, '_standby')
    assert.equal(initial?.envd_token, 'tok-' + id)
    assert.equal(initial?.cube_sandbox_id, id)
    assert.equal(initial?.revoked_ms, null)

    const logical = 'sb-' + randomUUID().slice(0, 8)
    await keys.assign(id, 'demo1', logical)
    const assigned = await keys.getActive(id)
    assert.equal(assigned?.account, 'demo1')
    assert.equal(assigned?.sandbox_id, logical)
    assert.equal(assigned?.cube_sandbox_id, id)
    assert.deepEqual((await keys.activeCubeBindings('demo1', logical)).map(row => row.cube_sandbox_id), [id])
    assert.equal(assigned?.envd_token, 'tok-' + id)

    await keys.revoke(id)
    assert.equal(await keys.getActive(id), null)
    const rows = await db.rows<{ revoked_ms: number | string | null }>(
      'SELECT revoked_ms FROM ac_sandbox_keys WHERE cube_sandbox_id=?',
      id,
    )
    assert.ok(Number(rows[0]?.revoked_ms) > 0)
  }))

it('concurrent SDK submissions and plan scans are idempotent, scoped and cancellable', () =>
  testDb(async (db) => {
    const owner = randomUUID()
    const tasks = new Tasks(db)
    const runs = await Promise.all(Array.from({ length: 8 }, () => tasks.enqueue(owner, 'test', input)))
    const first = runs[0]!
    assert.equal(new Set(runs.map((r) => r.id)).size, 1)
    await assert.rejects(tasks.enqueue(owner, 'test', { ...input, prompt: 'different' }))
    await assert.rejects(tasks.get('stranger', first.id))
    await assert.rejects(tasks.cancel('stranger', first.id))
    assert.equal((await tasks.cancel(owner, first.id)).state, 'cancelled')
    const plan = await tasks.plan(owner, 'schedule', { ...input, at: new Date(0).toISOString(), timezone: 'UTC' })
    await tasks.change(owner, plan.id, 'pause')
    await tasks.fireDue()
    assert.equal((await db.rows('SELECT id FROM ac_runs WHERE schedule_id=?', plan.id)).length, 0)
    await tasks.change(owner, plan.id, 'resume')
    await Promise.all(Array.from({ length: 8 }, () => tasks.fireDue()))
    const [row, ...others] = await db.rows<Run>('SELECT * FROM ac_runs WHERE schedule_id=?', plan.id)
    assert.equal(row?.state, 'queued')
    assert.equal(others.length, 0)
    await tasks.cancel(owner, row!.id)
    await assert.rejects(tasks.change(owner, plan.id, 'resume'))
    const repeat = await tasks.plan(owner, 'cron', {
      ...input,
      cron: '0 9 * * MON-FRI',
      timezone: 'Asia/Shanghai',
    })
    assert.equal(new Date(Number(repeat.next_ms)).getUTCHours(), 1)
    await assert.rejects(tasks.plan(owner, 'bad', { ...input, cron: '* * * * *', timezone: 'bogus' }))
    await tasks.change(owner, repeat.id, 'delete')
  }))

it('reuses pre-upgrade tickets and dispatches historical schedules to the original sandbox', () =>
  testDb(async db => {
    const owner = randomUUID()
    const tasks = new Tasks(db)
    const target = { ...input, mode: 'personal' as const, sessionId: 'prior-turn', sandboxId: 'ws-prior' }
    const { sandboxId, ...rest } = target
    const legacy = { workspaceId: sandboxId, ...rest }
    const run = await tasks.enqueue(owner, 'old-run', target)
    await db.rows('UPDATE ac_runs SET payload=? WHERE id=?', JSON.stringify(legacy), run.id)
    const retry = await tasks.enqueue(owner, 'old-run', target)
    assert.equal(retry.id, run.id)
    assert.equal(runView(retry).sandbox_id, sandboxId)
    await assert.rejects(tasks.enqueue(owner, 'old-run', { ...target, sandboxId: 'ws-other' }), { status: 409 })

    const timing = { at: new Date(0).toISOString(), timezone: 'UTC' }
    const plan = await tasks.plan(owner, 'old-plan', { ...target, ...timing })
    await db.rows('UPDATE ac_schedules SET payload=? WHERE id=?', JSON.stringify({ ...legacy, ...timing }), plan.id)
    const retried = await tasks.plan(owner, 'old-plan', { ...target, ...timing })
    assert.equal(retried.id, plan.id)
    assert.equal(scheduleView(retried).sandbox_id, sandboxId)
    await tasks.fireDue()
    const [dispatched] = await db.rows<Run>('SELECT * FROM ac_runs WHERE schedule_id=?', plan.id)
    assert.deepEqual(JSON.parse(dispatched!.payload), target)
  }))

it('after worker loss dispatched tasks are never automatically resubmitted', () =>
  testDb(async (db) => {
    const owner = randomUUID()
    const tasks = new Tasks(db)
    const row = await tasks.enqueue(owner, 'id', input)
    await db.rows("UPDATE ac_runs SET state='running',worker='gone',updated_ms=0 WHERE id=?", row.id)
    const worker = new AgentWorker({
      tasks,
      pool: null!,
      runtime: null!,
      files: null!,
      concurrency: 1,
      maxRunMs: 1000,
      account: () => undefined,
      renewMs: 1000,
    })
    await worker.tick()
    await worker.close()
    const result = await tasks.get(owner, row.id)
    assert.equal(result.state, 'unknown')
    assert.equal(result.error, 'worker-lost')
    assert.equal((await tasks.enqueue(owner, 'id', input)).state, 'unknown')
  }))
