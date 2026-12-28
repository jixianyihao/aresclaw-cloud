import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { Sandbox } from 'e2b'
import { SandboxClient } from '../sdk/sandbox.js'
import { Clients } from '../src/agent/auth.js'
import { openDatabase } from '../src/agent/db.js'
import { AgentApi } from '../src/agent/http.js'
import type { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { GatewayCache } from '../src/storage/redis.js'

it('executes commands and polls background jobs statelessly across replicas via shared DB', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-actions-ha-'))
  const db = await openDatabase(dir)
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }) })
  const origin = new URL('https://gateway.example')
  const token = randomUUID()
  const denied = randomUUID()
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const pending = Promise.withResolvers<void>()
  t.after(() => pending.resolve())
  const calls: string[] = []
  let account = 'alice'
  let defaultState: 'running' | 'paused' = 'running'
  let namedState: 'running' | 'paused' = 'paused'
  const selected: string[] = []

  const sandboxes = {
    get: async (sandboxId: string) => ({
      ownerSub: account, sandboxId, cubeSandboxId: 'vm-' + sandboxId,
      state: sandboxId === 'alice' ? defaultState : namedState, envdTokenEnc: 'hidden',
    }),
  } as unknown as Sandboxes

  async function replica(stores: { db: typeof db; cache?: GatewayCache } = { db }) {
    const config = { ...loadConfig(), publicOrigin: origin.origin, autoLoginUser: undefined, webAssets: undefined }
    const lifecycle = new GatewayLifecycle()
    const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: true })
    const accounts = new AccountStore()
    accounts.add('alice', '0'.repeat(64))
    const clients = new Clients([
      { id: 'app', user: 'alice', tokenSha256: sha(token), scopes: ['aresclaw.sandbox.exec', 'aresclaw.sandbox.lifecycle'] },
      { id: 'legacy', user: 'alice', tokenSha256: sha(denied), scopes: [] },
    ], u => accounts.has(u))
    const pool = {
      getStatus: () => ({ id: null, state: 'sleeping' }),
      async use(user: string, action: (input: object) => Promise<unknown>, _warm: boolean, sandboxId: string) {
        assert.equal(user, 'alice')
        selected.push(sandboxId)
        if (sandboxId === 'ws-b') namedState = 'running'
        return action({ handle: { user, sandboxId, provider: 'cubesandbox', id: 'vm-' + sandboxId, workDir: '/workspace/project' } })
      },
      async controlSandbox(user: string, action: string, expected: string, sandboxId: string) {
        assert.deepEqual([user, action, expected, sandboxId], ['alice', 'pause', 'vm-ws-b', 'ws-b'])
        namedState = 'paused'
      },
    } as unknown as AccountSandboxPool
    const box = { commands: { async run(command: string, options: { onStdout(data: string): Promise<void> }) {
      calls.push(command)
      return { async wait() { await pending.promise; await options.onStdout('ok'); return { exitCode: 0 } } }
    } } } as unknown as Sandbox
    const agent = new AgentApi(clients, {} as never, {} as never, { pool, sandbox: () => box, sandboxes, ...stores })
    const server = createAresClawServer({
      config, pool, storage: new LocalFsStorage(config.dataDir), accounts, sessions, lifecycle, agent,
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = (server.address() as AddressInfo).port
    const client = (key = token) => new SandboxClient('http://127.0.0.1:' + address, key)
    return { client, address }
  }

  const edgeA = await replica()
  const edgeB = await replica()
  const edgeC = await replica()

  await assert.rejects(edgeA.client(randomUUID()).start('no'), /401/)
  await assert.rejects(edgeA.client(denied).start('no'), /403/)

  // Start background command on replica A, poll status + completion directly from replica B!
  const startedAt = Date.now()
  const job = await edgeA.client().start('echo ok', 900_000)
  assert.equal((await edgeB.client().job(job.id)).state, 'running')
  const [record] = await db.rows<{ expires_ms: number }>('SELECT expires_ms FROM ac_sandbox_jobs WHERE job_id=?', job.id)
  assert.ok(record && record.expires_ms > startedAt + 900_000)
  pending.resolve()
  // Wait briefly for the async completion callback to persist to shared DB.
  let result = await edgeB.client().job(job.id)
  for (let i = 0; i < 20 && result.state === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20))
    result = await edgeB.client().job(job.id)
  }
  assert.equal(result.state, 'succeeded')
  assert.equal(result.stdout, 'ok')
  assert.deepEqual(calls, ['echo ok'])

  const records = new Map<string, string>()
  const lifetimes = new Map<string, number>()
  const unavailable = { ...db, async rows(): Promise<never> { throw Error('database offline') } }
  let writable = false
  const cache = {
    async setString(key: string, value: string, ttlSec: number) {
      if (!writable) return false
      lifetimes.set(JSON.parse(value).state, ttlSec)
      records.set(key, value)
      return true
    },
    async getString(key: string) { return records.get(key) ?? null },
    async delKey(key: string) { records.delete(key) },
  } as GatewayCache
  const degraded = (await replica({ db: unavailable, cache })).client()
  const peer = (await replica({ db: unavailable, cache })).client()
  await t.test('rejects before execution when neither shared store confirms the job', async () => {
    await assert.rejects(degraded.start('must-not-run'), /503.*command-store-unavailable/)
    assert.deepEqual(calls, ['echo ok'])
    await assert.rejects(peer.job(job.id), /503/)
  })
  await t.test('either shared store can acknowledge a job independently', async () => {
    const writer = (await replica({ db, cache })).client()
    const dbJob = await writer.start('db-only')
    assert.equal((await edgeB.client().job(dbJob.id)).id, dbJob.id)
    writable = true
    const cacheJob = await degraded.start('cache-only', 900_000)
    assert.equal((await peer.job(cacheJob.id)).id, cacheJob.id)
    assert.ok(lifetimes.get('running')! > 900)
    assert.equal(lifetimes.get('succeeded'), 300)
    assert.deepEqual(calls, ['echo ok', 'db-only', 'cache-only'])
  })
  await t.test('a stale running cache entry cannot hide a completed database result', async () => {
    records.set('cmd:' + job.id, JSON.stringify({ owner: 'app', state: 'running' }))
    const reader = (await replica({ db, cache })).client()
    assert.equal((await reader.job(job.id)).state, 'succeeded')
  })

  // Status works on replica C for both running and paused states, and enforces owner check.
  assert.deepEqual(await edgeC.client().status(), { sandbox_id: 'alice', state: 'running' })
  const named = new SandboxClient('http://127.0.0.1:' + edgeB.address, token, 'ws-b')
  assert.deepEqual(await named.wake(), { sandbox_id: 'ws-b', state: 'running' })
  await named.run('echo named')
  assert.deepEqual(selected.slice(-2), ['ws-b', 'ws-b'])
  assert.deepEqual(await edgeC.client().control('pause', 'ws-b'), { sandbox_id: 'ws-b', state: 'paused' })
  assert.deepEqual(await edgeA.client().status('ws-b'), { sandbox_id: 'ws-b', state: 'paused' })
  assert.equal((await edgeA.client().status()).state, 'running')
  defaultState = 'paused'
  assert.deepEqual(await edgeC.client().status(), { sandbox_id: 'alice', state: 'paused' })
  account = 'bob'
  await assert.rejects(edgeC.client().status(), /403/)
  await assert.rejects(named.control('pause', 'ws-b'), /403/)
})
