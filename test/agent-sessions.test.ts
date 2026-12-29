import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/agent/db.js'
import { createServer } from 'node:http'
import { it, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { AresClaw } from '../sdk/aresclaw.js'
import { Clients } from '../src/agent/auth.js'
import { AgentApi } from '../src/agent/http.js'
import type { SessionPool } from '../src/agent/sessions.js'
import type { Input, Tasks } from '../src/agent/tasks.js'
import { writeDomainError } from '../src/server/context.js'

const token = 'session-client-for-tests-only'
const batchToken = 'batch-client-for-tests-only'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

async function fixture(t: TestContext) {
  const clients = new Clients([
    { id: 'sdk', user: 'alice', tokenSha256: digest(token) },
    { id: 'batch', tokenSha256: digest(batchToken) },
  ], user => user === 'alice')
  const runs: Input[] = []
  const dir = mkdtempDisposableSync(join(tmpdir(), 'session-api-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })
  const tasks = {
    db,
    async enqueue(_owner: string, _ticket: string, input: Input) {
      runs.push(input)
      return { id: 'run-1', state: 'queued', session_id: null, payload: JSON.stringify(input) }
    },
  } as Tasks
  const api = new AgentApi(clients, tasks, {} as never)
  const synced: string[] = []
  const createErrors: string[] = []
  const requests: { ws: string; method: string; args: { request?: { throughSeq?: number } } }[] = []
  const pool: SessionPool = {
    async assertOwnedSandbox(user, sandboxId = user) {
      assert.equal(user, 'alice')
      if (!['alice', 'ws-a', 'ws-b'].includes(sandboxId))
        throw Object.assign(Error('sandbox-forbidden'), { statusCode: 403 })
      return null
    },
    async use(user, action, _warm, sandboxId = user) {
      await pool.assertOwnedSandbox(user, sandboxId)
      return action({
        dshCookie: 'session-cookie',
        handle: {
          user, sandboxId, id: sandboxId, cubeSandboxId: sandboxId, provider: 'cubesandbox',
          serviceUrl: origin, serviceToken: 'internal', workDir: '/workspace/project', dshHome: '/dsh',
          createdAt: 0, renewedAt: 0,
        },
      })
    },
    async sync(_user, _reason, ws) { synced.push(ws!); return null },
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin)
    if (url.pathname.startsWith('/v1/')) {
      return api.serve(req, res, url, pool).catch(error => writeDomainError(res, error))
    }
    // Each simulated DSH exposes different sessions and requires its own internal workspace ID.
    const ws = String(req.headers['e2b-sandbox-id'])
    let body = ''
    for await (const chunk of req) body += chunk
    const { method, payload: { args } } = JSON.parse(body)
    requests.push({ ws, method, args })
    const request = args.request
    const sessionId = 'session-' + ws
    const reply = (value: unknown) => res.end(JSON.stringify({ result: { ok: true, value } }))
    if (method === 'workspace/create') return reply({ workspace: { id: 'inner-' + ws } })
    if (method === 'session/create' && request.workspaceId === 'inner-' + ws) {
      const code = createErrors.shift()
      if (code) return res.end(JSON.stringify({ result: { ok: false, error: { code } } }))
      return reply({ sessionId })
    }
    if (method === 'session/list' && args._request)
      return reply({ items: [{ sessionId, running: false, updatedAt: 1, blank: false, agentAvailable: false }] })
    if ((request?.sessionId ?? request?.address?.sessionId) !== sessionId)
      return res.end(JSON.stringify({ result: { ok: false, error: { code: 'session/not-found' } } }))
    if (method === 'session/state') return reply({ cursor: 9, running: false, active: false, queue: null, pendingInput: [] })
    if (method === 'session/events') {
      const seq = request.beforeSeq === undefined ? 6 : 0
      const event = { seq, time: 1, type: 'user/message', data: { text: 'history-' + ws } }
      return reply({ cursor: request.throughSeq ?? 9, hasMore: seq > 0, records: [{ type: 'event', event }] })
    }
    res.writeHead(500).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  return { origin, api: new AresClaw(origin, token), requests, synced, runs, pool, db, createErrors }
}

it('creates, lists, recovers and continues the same session in each chosen sandbox', async t => {
  const { api, requests, synced, runs } = await fixture(t)
  for (const ws of ['ws-a', 'ws-b']) {
    const runsBefore = runs.length
    const ref = await api.createSession(ws)
    assert.deepEqual(ref, { sandbox_id: ws, session_id: 'session-' + ws })
    const list = await api.listSessions(ws)
    assert.deepEqual(list.items.map(item => item.session_id), [ref.session_id])
    assert.equal((await api.getSession(list.items[0]!)).state.active, false)
    const restored = await api.restoreSession(ref)
    assert.deepEqual(restored.history.records[0]?.event.data, { text: 'history-' + ws })
    assert.equal(restored.history.next_before_seq, 6)
    assert.equal(requests.at(-1)?.args.request?.throughSeq, 9)
    const older = await api.sessionMessages(restored, {
      through_seq: restored.history.cursor, before_seq: restored.history.next_before_seq!, max_messages: 2,
    })
    assert.equal(older.next_before_seq, null)
    assert.deepEqual(requests.at(-1)?.args.request, {
      address: { kind: 'session', sessionId: ref.session_id }, throughSeq: 9, beforeSeq: 6, maxMessages: 2,
    })
    assert.equal(runs.length, runsBefore, 'reading or restoring history must not submit another prompt')
    await api.continueSession(restored, 'continue')
    assert.equal(runs.at(-1)?.sandboxId, ws)
    assert.equal(runs.at(-1)?.sessionId, ref.session_id)
  }
  assert.deepEqual(synced, ['ws-a', 'ws-b'])
  assert.deepEqual(requests.filter(r => r.method === 'session/create').map(r => r.ws), synced)
  assert.equal((await api.listSessions()).sandbox_id, 'alice')
})

it('releases a create key only for proven pre-creation refusals', async t => {
  const { api, createErrors, requests } = await fixture(t)
  createErrors.push('workspace/not-found')
  await assert.rejects(api.createSession('ws-a', 'retryable'), /502/)
  assert.equal((await api.createSession('ws-a', 'retryable')).session_id, 'session-ws-a')
  createErrors.push('session/workspace-attach-failed')
  await assert.rejects(api.createSession('ws-a', 'uncertain'), /502/)
  await assert.rejects(api.createSession('ws-a', 'uncertain'), /409.*session-create-unconfirmed/)
  assert.equal(requests.filter(r => r.method === 'session/create').length, 3)
})

it('never repeats an unconfirmed session RPC and applies the SDK cold-start timeout', async t => {
  const { api, db, requests, origin } = await fixture(t)
  await db.rows("INSERT INTO ac_session_creates(owner,ticket,sandbox_id) VALUES('sdk:alice','request:unknown','ws-a')")
  const timeout = t.mock.method(AbortSignal, 'timeout')
  await assert.rejects(api.createSession('ws-a', 'unknown'), /409.*session-create-unconfirmed/)
  assert.equal(timeout.mock.calls[0]?.arguments[0], 180_000)
  await assert.rejects(new AresClaw(origin, token, 88_000).createSession('ws-a', 'unknown'), /409/)
  assert.ok(timeout.mock.calls.some(call => call.arguments[0] === 88_000))
  assert.equal(requests.length, 0)
})

it('deduplicates concurrent and retried session creates and rejects key reuse on another sandbox', async t => {
  const { api, origin, requests, synced } = await fixture(t)
  const client = new AresClaw(origin, token, 90_000)
  const attempts = await Promise.allSettled([api.createSession('ws-a', 'retry'), client.createSession('ws-a', 'retry')])
  assert.ok(attempts.some(a => a.status === 'fulfilled'))
  for (const a of attempts) if (a.status === 'rejected') assert.match(String(a.reason), /409/)
  assert.equal((await client.createSession('ws-a', 'retry')).session_id, 'session-ws-a')
  await assert.rejects(api.createSession('ws-b', 'retry'), /409/)
  await assert.rejects(api.createSession('ws-a', 'bad key'), /400/)
  assert.equal(requests.filter(r => r.method === 'session/create').length, 1)
  assert.deepEqual(synced, ['ws-a'])
})

it('claims a create key before waking either sandbox and releases it after a failed wake', async t => {
  const { api, pool, requests } = await fixture(t)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const use = t.mock.method(pool, 'use')
  use.mock.mockImplementationOnce(async () => {
    entered.resolve()
    await resume.promise
    throw Error('wake failed')
  })
  const first = assert.rejects(api.createSession('ws-a', 'busy'), /500/)
  await entered.promise
  try {
    await assert.rejects(api.createSession('ws-b', 'busy'), /409.*idempotency-key-conflict/)
    await assert.rejects(api.createSession('ws-a', 'busy'), /409/)
    assert.equal(use.mock.callCount(), 1)
    assert.equal(requests.length, 0)
  } finally { resume.resolve(); await first }
  assert.equal((await api.createSession('ws-a', 'busy')).session_id, 'session-ws-a')
})

it('fences a slow preparer after another gateway takes over its expired reservation', async t => {
  const { api, pool, requests, db } = await fixture(t)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const original = pool.use.bind(pool)
  t.mock.method(pool, 'use').mock.mockImplementationOnce(async (...args: Parameters<typeof pool.use>) => {
    entered.resolve()
    await resume.promise
    return original(...args)
  })
  const first = assert.rejects(api.createSession('ws-a', 'late'), /409/)
  await entered.promise
  try {
    await db.rows("UPDATE ac_session_creates SET preparing_until_ms=1 WHERE ticket='request:late'")
    await api.createSession('ws-a', 'late')
  } finally { resume.resolve(); await first }
  assert.equal(requests.filter(r => r.method === 'session/create').length, 1)
})

it('allows only one sync for a session create while its first checkpoint is in flight', async t => {
  const { api, pool, requests } = await fixture(t)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const sync = t.mock.method(pool, 'sync')
  sync.mock.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; return null })
  const create = () => api.createSession('ws-a', 'saving')
  const first = create()
  await entered.promise
  try {
    await assert.rejects(create(), /409.*session-create-unconfirmed/)
  } finally { resume.resolve(); await first }
  assert.equal((await create()).session_id, 'session-ws-a')
  assert.equal(requests.filter(r => r.method === 'session/create').length, 1)
  assert.equal(sync.mock.callCount(), 1)
})

it('retries sync without creating another session after a lost response', async t => {
  const { api, pool, requests, db } = await fixture(t)
  const sync = t.mock.method(pool, 'sync')
  sync.mock.mockImplementationOnce(async () => { throw Error('sync unavailable') })
  await assert.rejects(api.createSession('ws-a', 'lost'))
  const [claim] = await db.rows("SELECT preparing_until_ms FROM ac_session_creates WHERE ticket='request:lost'")
  assert.equal(claim?.preparing_until_ms, null)
  // Also cover a retry after a different gateway disappeared while syncing.
  await db.rows("UPDATE ac_session_creates SET preparing_until_ms=1 WHERE ticket='request:lost'")
  assert.equal((await api.createSession('ws-a', 'lost')).session_id, 'session-ws-a')
  assert.equal(requests.filter(r => r.method === 'session/create').length, 1)
  assert.equal(sync.mock.callCount(), 2)
})

it('rejects foreign sandboxes, unbound clients, malformed selectors and missing sessions without fallback', async t => {
  const { api, requests, runs, origin } = await fixture(t)
  await assert.rejects(api.createSession('ws-other'), /403/)
  await assert.rejects(new AresClaw(origin, batchToken).listSessions('ws-a'), /403/)
  await assert.rejects(api.listSessions(''), /400/)
  const ref = { sandbox_id: 'ws-a', session_id: 'session-ws-b' }
  await assert.rejects(api.sessionMessages(ref, { max_messages: 0 }), /400/)
  await assert.rejects(api.sessionMessages(ref, { before_seq: -1 }), /400/)
  const ambiguous = await fetch(origin + '/v1/agent/sessions?sandbox_id=ws-a&sandbox_id=ws-b', {
    headers: { authorization: 'Bearer ' + token },
  })
  assert.equal(ambiguous.status, 400)
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const old = { method: 'POST', headers, body: JSON.stringify({ workspace_id: 'ws-a' }) }
  assert.equal((await fetch(origin + '/v1/agent/sessions?workspace_id=ws-a', { headers })).status, 400)
  assert.equal((await fetch(origin + '/v1/agent/sessions', old)).status, 400)
  assert.equal((await fetch(origin + '/v1/agent/runs', {
    ...old, body: JSON.stringify({ workspace_id: 'ws-a', prompt: 'go' }),
  })).status, 400)
  assert.equal(requests.length, 0)
  await assert.rejects(api.restoreSession(ref), /404.*session-not-found/)
  assert.deepEqual(requests.map(r => [r.ws, r.method]), [['ws-a', 'session/state']])
  assert.equal(runs.length, 0)
})

it('Python SDK carries both IDs through session recovery and continuation', async t => {
  const { origin, runs, requests } = await fixture(t)
  await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', `
import sys
from sdk.aresclaw import AresClaw
from urllib.error import HTTPError
api = AresClaw(sys.argv[1], sys.argv[2])
try:
    api.create_session('ws-b', key='')
    raise AssertionError('empty key silently replaced')
except HTTPError as error:
    assert error.code == 400
ref = api.create_session('ws-b', key='python-key')
assert ref == api.create_session('ws-b', key='python-key')
assert api.list_sessions('ws-b')['items'][0]['session_id'] == ref['session_id']
assert api.get_session(ref)['state']['cursor'] == 9
session = api.restore_session(ref)
assert session['history']['records'][0]['event']['data']['text'] == 'history-ws-b'
assert not api.session_messages(session, before_seq=6, through_seq=9)['has_more']
assert api.continue_session(session, 'hello')['state'] == 'queued'
`, origin, token])
  assert.equal(requests.filter(r => r.method === 'session/create').length, 1)
  assert.equal(runs[0]?.sandboxId, 'ws-b')
  assert.equal(runs[0]?.sessionId, 'session-ws-b')
})
