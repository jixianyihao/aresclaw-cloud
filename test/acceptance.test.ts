import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plan } from '../deploy/intranet/acceptance/probe.mjs'
import { run, sample } from '../deploy/intranet/acceptance/run.mjs'
import { continuity, longTask } from '../deploy/intranet/acceptance/web.mjs'
import { restore } from '../deploy/intranet/acceptance/recovery.mjs'

const credentials = {
  AC_CHECK_ORIGIN: 'https://lab.invalid', AC_CHECK_ACCOUNT: 'lab', AC_CHECK_COOKIE: 'cookie=PRIVATE',
  AC_CHECK_TOKEN: 'PRIVATE', AC_CHECK_FIRST_SECONDS: '5',
}

test('no implicit requests, unsafe origins, unbounded load or hidden side effects', async t => {
  const http = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected') })
  await run([], credentials)
  await assert.rejects(run(['chat'], credentials), /isolated/)
  for (const origin of ['http://untrusted.invalid', 'https://a:b@lab.invalid', 'https://lab.invalid/path']) {
    await assert.rejects(run(['chat', '--isolated'], { ...credentials, AC_CHECK_ORIGIN: origin }), /origin/)
  }
  for (const value of ['0', '-1', '201', '2e2', '1.2', 'NaN']) {
    await assert.rejects(run(['load', '--isolated', value], credentials), /count/)
  }
  assert.equal(http.mock.callCount(), 0)
})

test('mismatched web account or non-disposable sandbox stops after state GET', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(init.method + ' ' + new URL(url).pathname)
    return Response.json({ user: 'lab', sandbox_id: 'lab', sandbox: { wsConnections: 0 } })
  })
  await assert.rejects(run(['cycle', '--isolated'], { ...credentials, AC_CHECK_ACCOUNT: 'other' }), /wrong-account/)
  await assert.rejects(run(['cycle', '--isolated'], credentials), /disposable/)
  assert.deepEqual(requests, ['GET /_ac/api/state', 'GET /_ac/api/state'])
})

test('guest allowlist and deny witness must agree with the address plan', () => {
  const input = {
    source: '192.0.2.5', sourceCidr: '192.0.2.0/24', allowedCidrs: ['198.51.100.0/28'],
    targets: { model: ['198.51.100.1', 443], restic: ['198.51.100.2', 443], s3: ['198.51.100.3', 443],
      mirror: ['198.51.100.4', 443], other: ['198.51.100.20', 443] },
  }
  assert.deepEqual(plan('guest', input).map((x: { allowed: boolean }) => x.allowed), [true, true, true, true, false])
  assert.throws(() => plan('guest', { ...input, allowedCidrs: ['198.51.100.0/24'] }))
  assert.throws(() => plan('guest', { ...input, source: '192.0.3.5' }))
  assert.throws(() => plan('proxy', { ...input, targets: { mapped: ['192.0.2.8', 30000] } }))
})

test('two web turns require same sandbox and remembered challenge, no cookie or deltas in audit', async t => {
  let socket: FakeSocket
  let marker = ''
  let prompts = 0
  class FakeSocket {
    onopen!: () => void
    onmessage!: (input: { data: string }) => void
    constructor(url: string, config: { headers: { cookie: string } }) {
      assert.equal(url, 'wss://lab.invalid/api/remote.mux')
      assert.equal(config.headers.cookie, credentials.AC_CHECK_COOKIE)
      socket = this
      queueMicrotask(() => this.onopen())
    }
    emit(value: unknown) { this.onmessage({ data: JSON.stringify({ value }) }) }
    send(frame: string) {
      assert.equal(JSON.parse(frame).payload.args.request.address.sessionId, 'session')
      this.emit({ type: 'snapshot' })
    }
    close() {}
  }
  const original = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = original })
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  const log = t.mock.method(console, 'log', () => {})
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/_ac/api/state') return Response.json({ user: 'lab', sandbox_id: 'lab', sandbox: { state: 'running' } })
    if (path === '/_ac/api/wake') return Response.json({ state: 'running', sandbox_id: 'lab' })
    if (path === '/api/session/create') return Response.json({ result: { ok: true, value: { sessionId: 'session' } } })
    assert.equal(path, '/api/session/prompt')
    const request = JSON.parse(String(init.body)).payload.args.request
    assert.equal(request.sessionId, 'session')
    const text = request.content[0].text
    if (++prompts === 1) marker = text.match(/[A-F0-9]{12}/)[0]
    else assert.ok(!text.includes(marker))
    socket.emit({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: prompts === 1 ? 'OK' : marker } } })
    socket.emit({ type: 'event', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    return Response.json({ result: { ok: true, value: { accepted: true } } })
  })
  await run(['chat', '--isolated'], credentials)
  assert.equal(prompts, 2)
  const audit = log.mock.calls.map(c => c.arguments.join('')).join('\n')
  assert.match(audit, /"sameSession":true/)
  assert.match(audit, /"sameInstance":null/)
  assert.ok(!audit.includes(marker) && !audit.includes('PRIVATE'))
})

test('unchanged sandbox ID cannot hide an instance replacement after a second turn', async t => {
  t.mock.method(console, 'log', () => {})
  let response = ''
  const web = {
    async wake() { return 'lab' },
    async create() { return 'session' },
    follow(_session: string, prompt: string) {
      response = prompt.match(/[A-F0-9]{12}/)![0]!
      return { done: Promise.resolve({ firstSeconds: 1, seconds: 2 }), close() {} }
    },
    async state() { return { sandbox_id: 'lab' } },
    async chat() { return { response } },
  }
  const ids = ['vm-1', 'vm-2']
  await assert.rejects(continuity(web, false, async () => ids.shift()), /instance-replaced/)
})

test('a stale write must return exactly 409 and cleanup is limited to the new random lock', async t => {
  const config = { ...credentials, AC_CHECK_STALE: 'rest:https://epoch-2:OLD@lab.invalid/lab/',
    AC_CHECK_CURRENT: 'rest:https://epoch-3:NEW@lab.invalid/lab/' }
  let staleCode = 409, lock = '', exists = false, deletes = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/lab/config') return new Response()
    assert.match(path, /^\/lab\/locks\/[0-9a-f]{64}$/)
    if (init.method === 'HEAD') { lock = path; return new Response(null, { status: exists ? 200 : 404 }) }
    assert.equal(path, lock)
    const old = new Headers(init.headers).get('authorization') === 'Basic ' + Buffer.from('epoch-2:OLD').toString('base64')
    if (init.method === 'DELETE') { assert.equal(old, false); exists = false; deletes++; return new Response() }
    if (old) return new Response(null, { status: staleCode })
    exists = true
    return new Response()
  })
  await run(['fence', '--isolated'], config)
  staleCode = 401
  await assert.rejects(run(['fence', '--isolated'], config), /stale-epoch/)
  assert.equal(deletes, 2)
  assert.equal(exists, false)
})

test('load reports live distinct SDK bindings only and checks for the interactive pool', async () => {
  const db = { async query(sql: string, params: unknown[]) {
    assert.match(sql, /COUNT\(DISTINCT s\.cube_sandbox_id\)/)
    assert.match(sql, /WHERE cube_sandbox_id=\$2/)
    assert.match(sql, /s.pool_label='sdk-batch'/)
    assert.match(sql, /s.ended_at IS NULL/)
    assert.deepEqual(params, [['one', 'two'], 'interactive'])
    return { rows: [{ running: 1, finished: 0, errors: 0, interactive: false }] }
  } }
  await assert.rejects(sample(db, ['one', 'two'], 'interactive'), /interactive-lost/)
})

test('long task never polls during quiet window and rejects a short turn despite elapsed client timer', async t => {
  t.mock.method(console, 'log', () => {})
  let marker = '', checks = 0, waited = 0, span = 915000
  const web = {
    async wake() { return 'instance' },
    async create() { return 'session' },
    async prompt(_session: string, text: string) { marker = text.match(/[a-f0-9]{12}/)![0]; return 'request' },
    async state() { assert.equal(waited, 900000); return { sandbox_id: 'instance', state: 'running' } },
    async rpc(method: string) {
      assert.ok(waited >= 900000)
      if (method === 'session/state') return { running: ++checks === 1 }
      assert.equal(method, 'session/events')
      return { records: [
        { event: { seq: 1, type: 'user/message', data: { source: { rpcId: 'request' } }, timestamp: 100 } },
        { event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: marker }] } } } },
        { event: { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } }, timestamp: 100 + span } },
      ] }
    },
  }
  const delay = async (ms: number) => { waited += ms }
  await longTask(web, delay)
  checks = waited = 0
  span = 5000
  await assert.rejects(longTask(web, delay), /missing-long-turn/)
})

test('failed fixture verification cannot flush a replacement, policy rolls back using the latest version', async t => {
  t.mock.method(console, 'log', () => {})
  let id = 'first', mode = 'standalone', version = 3, snapshots = 0
  const modes: string[] = []
  const web = {
    origin: credentials.AC_CHECK_ORIGIN, account: 'lab',
    async wake() { if (!id) id = 'replacement'; return 'lab' },
    async state() { return { sandbox_id: 'lab' } },
    async api(path: string, body?: { mode: string; expectedVersion: number }) {
      if (path.endsWith('/policy')) {
        assert.equal(path, '/_ac/api/sandbox/policy')
        if (body) {
          assert.equal(body.expectedVersion, version++)
          mode = body.mode
          modes.push(mode)
        }
        return { mode, version, backupEnabled: true }
      }
      if (path.endsWith('/sync')) { snapshots++; return {} }
      assert.equal(path, '/_ac/api/sleep')
      if (mode === 'pause') return { state: 'paused' }
      id = ''
      return { state: 'sleeping' }
    },
  }
  const db = {
    async query(sql: string) {
      assert.match(sql, /FROM sandboxes WHERE owner_sub=\$1 AND sandbox_id=\$1/)
      return { rows: [{
        sandbox_id: 'lab', cube_sandbox_id: id,
        last_snapshot_id: snapshots ? 'a'.repeat(64) : null, lease_epoch: id === 'replacement' ? 2 : 1,
      }] }
    },
  }
  const cube = { async query() { return { rows: [{ host_id: id }] } } }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ sandbox_id: 'lab', state: 'running' })
    const { command } = JSON.parse(String(init.body))
    assert.doesNotMatch(command, /unlink/)
    return Response.json({ exitCode: id === 'replacement' ? 1 : 0 })
  })
  await assert.rejects(restore(web, db, cube, 'token', false, async () => 'ready'), /fixture-verify/)
  assert.equal(snapshots, 1)
  assert.deepEqual(modes, ['ephemeral', 'standalone', 'pause', 'kill', 'standalone'])
})
