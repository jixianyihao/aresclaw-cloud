import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { openDatabase } from '../src/agent/db.js'
import { Files } from '../src/agent/files.js'
import { parseInput, Tasks } from '../src/agent/tasks.js'
import { AgentWorker } from '../src/agent/worker.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { validUsername } from '../src/auth/accounts.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

async function fixture(t: TestContext, { separatePool = true, policies = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-sdk-batch-'))
  const db = await openDatabase(dir)
  const tasks = new Tasks(db)
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const stats = {
    create: 0, web: 0, destroy: 0, renew: 0, revoke: 0, detached: 0, prompts: 0,
    user: '', failCreate: false, failDelete: false, personal: [] as string[],
    createdIn: [] as string[], prompted: [] as [string, string][],
  }
  const idle = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const handle = (user: string): SandboxHandle => ({
    provider: 'cubesandbox', user, id: 'cube-id', cubeSandboxId: 'cube-id',
    serviceUrl: 'https://gateway.invalid', serviceToken: 'fixture',
    workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud', createdAt: 0, renewedAt: 0,
  })
  const batch: SandboxRuntime = {
    provider: 'cubesandbox',
    async create(user, options) {
      stats.user = user
      stats.create++
      assert.equal(options.ttlMs, 300_000)
      if (stats.failCreate) throw Error('failed to start')
      return handle(user)
    },
    async extend() { stats.renew++; return true },
    detach() { stats.detached++ },
    async destroy() {
      stats.destroy++
      if (stats.failDelete) throw Error('delete timeout')
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=fixture' } },
      async stopDsh() {},
      async fingerprint() { throw Error('batch sandboxes must not be archived') },
      async exportArchive() { throw Error('no outputs requested') },
      async importArchive() { throw Error('no inputs provided') },
    },
  }
  const web: SandboxRuntime = { ...batch, async create() { stats.web++; throw Error('unexpected web checkout') } }
  let requestId = ''
  const reply = (value: unknown) => Response.json({ result: { ok: true, value } })
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    switch (new URL(url).pathname) {
      case '/': return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh=fixture' } })
      case '/api/workspace/create': return reply({ workspace: { id: 'ws' } })
      case '/api/session/create':
        stats.createdIn.push(JSON.parse(String(opts.body)).payload.args.request.workspaceId)
        return reply({ sessionId: 'session' })
      case '/api/session/state': return reply({ cursor: 0, running: false, pendingInput: [] })
      case '/api/session/prompt': {
        stats.prompts++
        const request = JSON.parse(String(opts.body)).payload.args.request
        requestId = request.requestId
        stats.prompted.push([new Headers(opts.headers).get('e2b-sandbox-id')!, request.sessionId])
        return reply({ accepted: true })
      }
      case '/api/session/wait':
        waiting.resolve()
        await idle.promise
        return reply({ reason: 'idle', state: { running: false, cursor: 4 } })
      case '/api/session/events':
        return reply({ hasMore: false, records: [
          { seq: 1, type: 'turn/start', data: { turn: 1 } },
          { seq: 2, type: 'user/message', data: { source: { rpcId: requestId } } },
          { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
          { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ].map(event => ({ type: 'event', event })) })
      default: throw Error('unexpected RPC')
    }
  })
  const worker = new AgentWorker({
    pool: {
      async use(user, action, _keepWarm, sandboxId = user) {
        stats.personal.push('pin')
        try {
          const target = { ...handle(user), sandboxId, id: 'cube-' + sandboxId, cubeSandboxId: 'cube-' + sandboxId }
          return await action({ handle: target, dshCookie: 'dsh=fixture' })
        } finally { stats.personal.push('unpin') }
      },
      async sync(user, _reason, sandboxId = user) { stats.personal.push('sync-' + sandboxId); return null },
      async turnCompleted(user) { stats.personal.push('turn-' + user) },
    },
    runtime: web, batchRuntime: separatePool ? batch : undefined,
    tasks, sandboxes: policies ? sandboxes : undefined, files: new Files(new LocalFsStorage(dir)),
    account: () => 'alice', concurrency: 2, renewMs: 120_000, maxRunMs: 600_000,
    revoke: () => { stats.revoke++ },
  })
  t.after(async () => {
    idle.resolve()
    await worker.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  async function start(mode: 'batch' | 'personal' = 'batch', target: { sandbox_id?: string; session_id?: string } = {}) {
    const input = parseInput({ mode, prompt: 'hello', ...target }, true, false)
    const run = await tasks.enqueue('client:alice', randomUUID(), input)
    await worker.tick()
    return run.id
  }
  async function result(id: string, states = ['succeeded', 'unknown', 'failed', 'cancelled']) {
    for (let n = 0; n < 100; n++) {
      const row = await tasks.get('client:alice', id)
      if (states.includes(row.state)) return row
      await nextTurn()
    }
    throw Error('worker did not finish')
  }
  return { db, stats, start, result, idle, waiting, tasks, worker, sandboxes }
}

it('charges the SDK client, renews an outbound-only task every 60s and releases its isolated VM', async t => {
  const { db, stats, start, result, waiting, idle } = await fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  await db.rows("INSERT INTO tenant_quotas(principal_type,principal_id,max_running_sandboxes) VALUES('sdk_client','client',1)")
  const id = await start()
  await waiting.promise
  assert.equal(stats.web, 0)
  assert.deepEqual(stats.personal, [])
  assert.equal(validUsername(stats.user), false)
  const [binding] = await db.rows('SELECT * FROM sandbox_runs WHERE request_id=?', id)
  assert.equal(binding!.cube_sandbox_id, 'cube-id')
  assert.equal(binding!.sandbox_id, null)
  assert.equal(binding!.pool_label, 'sdk-batch')
  assert.equal(binding!.principal_id, 'client')
  assert.equal(binding!.principal_type, 'sdk_client')
  assert.deepEqual(await db.rows('SELECT * FROM sandboxes'), [])
  assert.equal((await result(await start())).error, 'sandbox-quota-exceeded')
  assert.equal(stats.create, 1)
  t.mock.timers.tick(59_999)
  await nextTurn()
  assert.equal(stats.renew, 0)
  t.mock.timers.tick(1)
  await nextTurn()
  assert.equal(stats.renew, 1)
  t.mock.timers.tick(60_000)
  await nextTurn()
  assert.equal(stats.renew, 2)
  idle.resolve()
  assert.equal((await result(id)).state, 'succeeded')
  assert.equal(stats.destroy, 1)
  assert.equal(stats.revoke, 1)
  assert.deepEqual(await db.rows('SELECT * FROM sandbox_runs WHERE ended_at IS NULL'), [])
  t.mock.timers.tick(60_000)
  await nextTurn()
  assert.equal(stats.renew, 2)
})

it('does not fall back to an interactive Cube template when sandbox policies are enabled', async t => {
  const { stats, start, result } = await fixture(t, { separatePool: false })
  assert.equal((await result(await start())).error, 'batch-template-unavailable')
  assert.equal(stats.web + stats.create, 0)
})

it('releases failed allocations and preserves the quota charge while VM deletion is unconfirmed', async t => {
  const { db, stats, start, result, idle } = await fixture(t)
  stats.failCreate = true
  assert.equal((await result(await start())).state, 'failed')
  assert.deepEqual(await db.rows('SELECT * FROM sandbox_runs WHERE ended_at IS NULL'), [])
  stats.failCreate = false
  stats.failDelete = true
  idle.resolve()
  assert.equal((await result(await start())).error, 'cleanup-unconfirmed')
  assert.equal(stats.revoke, 1)
  assert.equal(stats.detached, 1)
  const active = await db.rows('SELECT * FROM sandbox_runs WHERE ended_at IS NULL')
  assert.equal(active.length, 1)
  assert.ok(Number(active[0]!.expires_ms) > Date.now())
})

it('honors cancellation during a wait RPC and does not publish the late result', async t => {
  const { db, tasks, stats, start, result, waiting, idle } = await fixture(t)
  const id = await start()
  await waiting.promise
  await tasks.cancel('client:alice', id)
  idle.resolve()
  const run = await result(id)
  assert.equal(run.state, 'cancelled')
  assert.equal(run.output, null)
  assert.equal(stats.destroy, 1)
  assert.deepEqual(await db.rows('SELECT * FROM sandbox_runs WHERE ended_at IS NULL'), [])
})

it('stops renewal when the reservation expires and never submits a second prompt', async t => {
  const { db, stats, start, result, waiting, idle } = await fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const id = await start()
  await waiting.promise
  await db.rows('UPDATE sandbox_runs SET expires_ms=0 WHERE request_id=?', id)
  t.mock.timers.tick(60_000)
  await nextTurn()
  assert.equal(stats.renew, 0)
  idle.resolve()
  const run = await result(id)
  assert.equal(run.state, 'unknown')
  assert.equal(run.output, null)
  assert.equal(stats.prompts, 1)
  assert.equal(stats.destroy, 1)
})

it('waits for a crashed pre-dispatch reservation to expire before retrying a batch', async t => {
  const { db, tasks, sandboxes, worker, stats, idle, result } = await fixture(t)
  const { id } = await tasks.enqueue('client:alice', randomUUID(), {
    mode: 'batch', prompt: 'hello', inputs: [], outputs: [],
  })
  const workerId = randomUUID()
  await db.rows("UPDATE ac_runs SET worker=?,state='starting',updated_ms=0 WHERE id=?", workerId, id)
  const previous = await sandboxes.reserve({
    principalType: 'sdk_client', principalId: 'client', requestId: id, workerId,
  })
  await previous.bind('orphan')
  await worker.tick()
  await nextTurn()
  assert.equal((await result(id, ['queued', 'failed'])).state, 'queued')
  assert.equal(stats.create, 0)
  await db.rows('UPDATE sandbox_runs SET expires_ms=0 WHERE request_id=?', id)
  await db.rows('UPDATE ac_runs SET updated_ms=0 WHERE id=?', id)
  idle.resolve()
  await worker.tick()
  assert.equal((await result(id)).state, 'succeeded')
  assert.equal(stats.create, 1)
  assert.equal(stats.prompts, 1)
  assert.deepEqual(await db.rows('SELECT * FROM sandbox_runs WHERE ended_at IS NULL'), [])
})

it('continues a pre-upgrade queued turn without creating a new DSH session', async t => {
  const { db, stats, tasks, worker, idle, result } = await fixture(t)
  const input = parseInput({ prompt: 'continue', session_id: 'existing' }, true, false)
  const row = await tasks.enqueue('client:alice', 'previous', input)
  await db.rows('UPDATE ac_runs SET payload=? WHERE id=?',
    JSON.stringify({ ...input, workspaceId: 'ws-original' }), row.id)
  idle.resolve()
  await worker.tick()
  assert.equal((await result(row.id)).state, 'succeeded')
  assert.deepEqual(stats.prompted, [['cube-ws-original', 'existing']])
  assert.deepEqual(stats.createdIn, [])
})

for (const policies of [true, false]) {
  it(`routes new and continued DSH sessions to the specified sandbox (policies=${policies})`, async t => {
    const { stats, start, result, idle } = await fixture(t, { policies })
    idle.resolve()
    const target = { sandbox_id: 'ws-project-b' }
    const created = await result(await start('personal', target))
    assert.equal(created.state, 'succeeded')
    assert.equal(created.session_id, 'session')
    assert.deepEqual(stats.createdIn, ['ws']) // DSH's own workspace ID inside the chosen sandbox
    const continued = await result(await start('personal', { ...target, session_id: created.session_id! }))
    assert.equal(continued.state, 'succeeded')
    assert.deepEqual(stats.createdIn, ['ws'])
    assert.deepEqual(stats.prompted, [['cube-ws-project-b', 'session'], ['cube-ws-project-b', 'session']])
    const turn = policies ? ['pin', 'unpin', 'turn-ws-project-b'] : ['pin', 'sync-ws-project-b', 'unpin']
    assert.deepEqual(stats.personal, [...turn, ...turn])
  })

  it(`applies the personal SDK completion policy exactly once (policies=${policies})`, async t => {
    const { db, stats, start, result, idle } = await fixture(t, { policies })
    idle.resolve()
    assert.equal((await result(await start('personal'))).state, 'succeeded')
    assert.deepEqual(stats.prompted, [['cube-alice', 'session']])
    assert.deepEqual(stats.personal, policies ? ['pin', 'unpin', 'turn-alice'] : ['pin', 'sync-alice', 'unpin'])
    assert.equal(stats.create, 0)
    assert.deepEqual(await db.rows('SELECT * FROM sandbox_runs'), [])
  })
}
