import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { AresClaw } from '../sdk/aresclaw.js'
import { Clients } from '../src/agent/auth.js'
import { openDatabase, OwnerBusy } from '../src/agent/db.js'
import { AgentApi } from '../src/agent/http.js'
import type { SessionPool } from '../src/agent/sessions.js'
import { Tasks } from '../src/agent/tasks.js'
import type { AgentWorker } from '../src/agent/worker.js'
import { Workspaces } from '../src/agent/workspaces.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayFleet } from '../src/server/fleet.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

it('leaves queued personal turns for their holder without blocking later batch jobs', async t => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'dsh-queue-'))
  const db = await openDatabase(root.path)
  t.after(async () => { await db.close(); root.remove() })
  await new Workspaces(db).ensure()
  const tasks = new Tasks(db)
  const input = { mode: 'personal' as const, prompt: 'next', inputs: [], outputs: [] }
  for (const workspaceId of ['alice', 'ws-a']) {
    await db.rows(`INSERT INTO workspaces(workspace_id,owner_sub,name,upstream_host,lease_holder)
      VALUES(?,'alice','A','127.0.0.1','lease')`, workspaceId)
    await db.rows("INSERT INTO ac_environments(account,holder,expires_ms) VALUES(?,'lease',db_now_ms()+60000)", workspaceId)
    await tasks.enqueue('app:alice', workspaceId, { ...input, workspaceId: workspaceId === 'alice' ? undefined : workspaceId })
  }
  await tasks.enqueue('app:alice', 'batch', { ...input, mode: 'batch' })
  assert.deepEqual((await tasks.queued(1, '127.0.0.2')).map(row => row.ticket), ['batch'])
  assert.equal((await tasks.queued(3, '127.0.0.1')).length, 3)
  await db.rows('UPDATE ac_environments SET expires_ms=0')
  assert.equal((await tasks.queued(3, '127.0.0.2')).length, 3)
})

it('routes SDK queries, restore and streaming turns to the current workspace lease holder', async t => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'dsh-fleet-'))
  const db = await openDatabase(root.path)
  t.after(async () => { await db.close(); root.remove() })
  await new Workspaces(db).ensure()
  const ref = { workspace_id: 'ws-a', session_id: 'session-a' }
  const first = '127.0.0.1', second = '127.0.0.2'
  let holder = first
  await db.rows(`INSERT INTO workspaces(workspace_id,owner_sub,name,sandbox_state,sandbox_id,upstream_host,lease_holder)
    VALUES('ws-a','alice','A','running','vm-a',?,'lease-1')`, first)
  await db.rows("INSERT INTO ac_environments(account,holder,expires_ms) VALUES('ws-a','lease-1',db_now_ms()+60000)")

  async function listen(server: Server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    return (server.address() as AddressInfo).port
  }
  const dsh = await listen(createServer((req, res) => {
    req.resume()
    const value = req.url === '/api/session/events' ? { cursor: 9, records: [], hasMore: false } : { cursor: 9 }
    res.end(JSON.stringify({ result: { ok: true, value } }))
  }))
  const origin = new URL('https://gateway.example')
  const key = randomBytes(32).toString('hex')
  const token = randomUUID()
  const tokenSha256 = createHash('sha256').update(token).digest('hex')
  const clients = new Clients([{ id: 'app', user: 'alice', tokenSha256 }], user => user === 'alice')
  const calls: string[] = []

  async function replica(ip: string, port = 0) {
    const config = { ...loadConfig(), publicOrigin: origin.origin, autoLoginUser: undefined, webAssets: undefined }
    const fleet = new GatewayFleet(db, { ip, service: 'peers', port, key, origin, tls: false }, async () => [first, second])
    const pool: Pick<SessionPool, 'use'> = {
      async use(user, action, _warm, workspace) {
        if (ip !== holder) throw new OwnerBusy()
        calls.push(ip)
        assert.equal(user, 'alice')
        assert.equal(workspace, ref.workspace_id)
        return action({ dshCookie: 'dsh=cookie', handle: {
          user, id: 'vm-a', provider: 'local', serviceUrl: 'http://127.0.0.1:' + dsh,
          serviceToken: 'fixture', workDir: '/project', dshHome: '/dsh', createdAt: 0, renewedAt: 0,
        } })
      },
    }
    const worker: Pick<AgentWorker, 'stream'> = {
      async stream(owner, ticket, input, feed) {
        if (ip !== holder) throw new OwnerBusy()
        calls.push(ip)
        assert.deepEqual([owner, ticket, input.workspaceId, input.sessionId, input.prompt],
          ['app:alice', 'request:turn-1', 'ws-a', 'session-a', '继续'])
        const id = randomUUID()
        feed.emit('run.started', { run_id: id })
        feed.emit('text.delta', { text: 'ok' })
        return { id, owner, ticket, state: 'succeeded', session_id: ref.session_id, payload: JSON.stringify(input),
          output: null, worker: null, error: null, created_ms: Date.now(), schedule_id: null }
      },
    }
    const agent = new AgentApi(clients, new Tasks(db), {} as never, undefined, worker as AgentWorker)
    const server = createAresClawServer({
      config, agent, fleet, pool: pool as AccountSandboxPool, storage: new LocalFsStorage(root.path),
      accounts: new AccountStore(), sessions: new SessionStore({ ttlMs: 60_000, cookieSecure: true }),
    })
    const address = await listen(server)
    return { address, api: new AresClaw('http://127.0.0.1:' + address, token) }
  }

  const owner = await replica(first)
  const { api } = await replica(second, owner.address)
  assert.equal((await api.getSession(ref)).state.cursor, 9)
  assert.equal((await api.restoreSession(ref)).history.cursor, 9)
  const events = []
  for await (const event of api.stream({ ...ref, prompt: '继续' }, 'turn-1')) events.push(event.type)
  assert.deepEqual(events, ['run.started', 'text.delta', 'run.completed'])
  await db.rows("INSERT INTO workspaces(workspace_id,owner_sub,name) VALUES('ws-b','bob','B')")
  await assert.rejects(api.getSession({ ...ref, workspace_id: 'ws-b' }), /403|404/)
  assert.deepEqual(calls, [first, first, first])

  // The new owner must not forward to the old Pod while its previous cache entry is still fresh.
  holder = second
  await db.rows("UPDATE workspaces SET upstream_host=?,lease_holder='lease-2' WHERE workspace_id='ws-a'", second)
  await db.rows("UPDATE ac_environments SET holder='lease-2' WHERE account='ws-a'")
  assert.equal((await api.getSession(ref)).state.cursor, 9)
  assert.equal(calls.at(-1), second)
})
