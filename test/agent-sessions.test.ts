import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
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
  const tasks = {
    async enqueue(_owner: string, _ticket: string, input: Input) {
      runs.push(input)
      return { id: 'run-1', state: 'queued', session_id: null, payload: JSON.stringify(input) }
    },
  } as Tasks
  const api = new AgentApi(clients, tasks, {} as never)
  const synced: string[] = []
  const requests: { ws: string; method: string; args: { request?: { throughSeq?: number } } }[] = []
  const pool: SessionPool = {
    async use(user, action, _warm, sandboxId = user) {
      assert.equal(user, 'alice')
      if (!['alice', 'ws-a', 'ws-b'].includes(sandboxId))
        throw Object.assign(Error('sandbox-forbidden'), { statusCode: 403 })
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
    if (method === 'session/create' && request.workspaceId === 'inner-' + ws) return reply({ sessionId })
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
  return { origin, api: new AresClaw(origin, token), requests, synced, runs }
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
  const { origin, runs } = await fixture(t)
  await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', `
import sys
from sdk.aresclaw import AresClaw
api = AresClaw(sys.argv[1], sys.argv[2])
ref = api.create_session('ws-b')
assert api.list_sessions('ws-b')['items'][0]['session_id'] == ref['session_id']
assert api.get_session(ref)['state']['cursor'] == 9
session = api.restore_session(ref)
assert session['history']['records'][0]['event']['data']['text'] == 'history-ws-b'
assert not api.session_messages(session, before_seq=6, through_seq=9)['has_more']
assert api.continue_session(session, 'hello')['state'] == 'queued'
`, origin, token])
  assert.equal(runs[0]?.sandboxId, 'ws-b')
  assert.equal(runs[0]?.sessionId, 'session-ws-b')
})
