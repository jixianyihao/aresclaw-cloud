import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plan } from '../deploy/intranet/acceptance/probe.mjs'
import { run } from '../deploy/intranet/acceptance/run.mjs'
import { continuity, Gateway, longTask } from '../deploy/intranet/acceptance/web.mjs'

const credentials = {
  AC_CHECK_ORIGIN: 'https://lab.invalid', AC_CHECK_ACCOUNT: 'lab', AC_CHECK_COOKIE: 'cookie=PRIVATE',
}

test('no implicit requests, unsafe origins, or hidden side effects', async t => {
  const http = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected') })
  await run([], credentials)
  await assert.rejects(run(['chat'], credentials), /isolated/)
  for (const origin of ['http://untrusted.invalid', 'https://a:b@lab.invalid', 'https://lab.invalid/path']) {
    await assert.rejects(run(['chat', '--isolated'], { ...credentials, AC_CHECK_ORIGIN: origin }), /origin/)
  }
  assert.equal(http.mock.callCount(), 0)
})

test('mismatched web account or non-disposable sandbox stops after state GET', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(init.method + ' ' + new URL(url).pathname)
    return Response.json({ user: 'lab', sandbox_id: 'lab', sandbox: { wsConnections: 0 } })
  })
  await assert.rejects(run(['failed-restore', '--isolated'], { ...credentials, AC_CHECK_ACCOUNT: 'other' }), /wrong-account/)
  await assert.rejects(run(['failed-restore', '--isolated'], credentials), /disposable/)
  assert.deepEqual(requests, ['GET /_ac/api/state', 'GET /_ac/api/state'])
})

test('outage verification rejects a portal redirect and never calls wake to rescue a failed navigation', async t => {
  const web = new Gateway(credentials.AC_CHECK_ORIGIN, credentials.AC_CHECK_COOKIE, 'lab')
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    requests.push((init.method ?? 'GET') + ' ' + path)
    if (path === '/_ac/api/state') return Response.json({ user: 'lab', sandbox_id: 'lab', sandbox: { state: 'running' } })
    assert.equal(init.redirect, 'manual')
    if (requests.length === 1) return new Response(null, { status: 303, headers: { location: '/_ac/' } })
    return new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
  })
  await assert.rejects(web.openWorkspace(), /workspace-not-restored/)
  assert.equal(await web.openWorkspace(), 'lab')
  assert.deepEqual(requests, ['GET /', 'GET /', 'GET /_ac/api/state'])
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

test('failed-restore rejects draining 503 and unentered restores, and passes only after confirmed cleanup', async t => {
  const { Gateway } = await import('../deploy/intranet/acceptance/web.mjs')
  const { failedRestore } = await import('../deploy/intranet/acceptance/recovery.mjs')
  t.mock.method(console, 'log', () => {})
  let readyStatus = 503
  let wakeStatus = 503
  let wakeError = 'gateway-draining'
  let epoch = '1'
  let runs: Array<{ run_id: string; cube_sandbox_id: string | null; ended_at: string | null; end_reason: string | null }> = []
  let onWake = () => {}

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const u = new URL(url)
    if (u.pathname === '/_ac/ready') return Response.json({ ok: readyStatus === 200 }, { status: readyStatus })
    if (u.pathname === '/_ac/api/wake') {
      onWake()
      return Response.json({ error: wakeError }, { status: wakeStatus })
    }
    if (u.pathname === '/v2/sandboxes') return Response.json([])
    throw Error('unexpected fetch ' + url)
  })
  const db = {
    async query(sql: string) {
      if (sql.includes('FROM sandboxes')) {
        return { rows: [{ sandbox_id: 'lab', cube_sandbox_id: null, backup_enabled: true, last_snapshot_id: 'a'.repeat(64), lease_epoch: epoch, sandbox_state: 'terminated' }] }
      }
      return { rows: runs.map(r => ({ ...r, lease_epoch: epoch })) }
    },
  }
  const web = new Gateway('https://lab.invalid', 'cookie=PRIVATE', 'lab')
  const cube = { apiUrl: 'https://cube.invalid', apiKey: 'k' }

  // 1) Draining /_ac/ready 503 must fail immediately.
  await assert.rejects(() => failedRestore(web, db, cube), /gateway-not-ready/)

  // 2) Ready 200, but wake returns 503 gateway-draining -> must fail.
  readyStatus = 200
  await assert.rejects(() => failedRestore(web, db, cube), /wake-blocked-before-restore:gateway-draining/)

  // 3) Wake returns 500 restore-failed, but lease_epoch did not advance -> must fail.
  wakeStatus = 500
  wakeError = 'restore-failed'
  await assert.rejects(() => failedRestore(web, db, cube), /restore-attempt-not-entered/)

  // 4) Wake enters restore, but VM creation failed before binding cube_sandbox_id -> must fail!
  onWake = () => {
    epoch = '2'
    runs = [{ run_id: 'r0', cube_sandbox_id: null, ended_at: '2026-12-29T00:00:00Z', end_reason: 'startup-failed' }]
  }
  await assert.rejects(() => failedRestore(web, db, cube), /failed-restore-cleanup-unconfirmed/)

  // A VM id alone does not prove that restore was attempted.
  onWake = () => {
    epoch = '3'
    runs = [{ run_id: 'r1', cube_sandbox_id: 'cube-dead', ended_at: '2026-12-29T00:00:00Z', end_reason: 'startup-failed' }]
  }
  await assert.rejects(() => failedRestore(web, db, cube), /failed-restore-cleanup-unconfirmed/)
  onWake = () => {
    epoch = '4'
    runs = [{ run_id: 'r2', cube_sandbox_id: 'cube-dead', ended_at: '2026-12-29T00:00:00Z', end_reason: 'restore-failed' }]
  }
  await failedRestore(web, db, cube)
})

test('cycle recovery requires the complete restored file even if chat repeats the original payload', async t => {
  const { restore } = await import('../deploy/intranet/acceptance/recovery.mjs')
  t.mock.method(console, 'log', () => {})
  let step = 0
  let writtenPayload = ''
  let verifyMode = 'missing'
  let writtenFile = ''

  const runRestore = async (outage = false) => {
    step = 0
    writtenPayload = ''
    let cubeId = 'cube-1'
    let snap = '0'.repeat(64)
    let epoch = '1'
    const db = {
      async query() {
        return {
          rows: [{
            sandbox_id: 'lab', cube_sandbox_id: cubeId, backup_enabled: true,
            last_snapshot_id: snap, lease_epoch: epoch, sandbox_state: 'running',
          }],
        }
      },
    }
    const cube = {
      async query(_sql: string, [id]: string[]) {
        return { rows: [{ host_id: id === 'cube-1' ? 'node-a' : 'node-b' }] }
      },
    }
    const web = {
      account: 'lab',
      async wake() {
        assert.ok(!outage || step === 0, 'outage must recover without a second wake')
        step++
        if (step === 2) { cubeId = 'cube-2'; epoch = '2' }
        return 'lab'
      },
      async openWorkspace() {
        assert.ok(outage)
        step++
        cubeId = 'cube-2'
        epoch = '2'
        return 'lab'
      },
      async state() { return { sandbox_id: 'lab' } },
      async create() { return 'sess-1' },
      async api(path: string) {
        if (path === '/_ac/api/sync') {
          snap = '1'.repeat(64)
          return { snapshotId: snap }
        }
        return {}
      },
      async rpc(method: string) {
        if (method === 'session/list') return { items: [{ sessionId: 'sess-1' }] }
        return {}
      },
      async rpcArgs(method: string, args: unknown) {
        assert.equal(method, 'workspaceFiles/read')
        assert.deepEqual(args, { workspaceFileScopeId: 'sess-1', path: writtenFile, range: {} })
        if (step === 2 && verifyMode === 'missing') return { text: 'File not found: ' + writtenFile }
        const extra = step === 2 && verifyMode === 'extra' ? 1 : 0
        return { text: writtenPayload, bytes: writtenPayload.length + extra, eof: true }
      },
      async chat(_sid: string, prompt: string) {
        const writeMatch = /printf %s '(VERIFIED-[0-9a-f]+)' > \.\/(ac-check-[0-9a-f]+\.txt)/.exec(prompt)
        if (writeMatch) {
          writtenPayload = writeMatch[1]!
          writtenFile = writeMatch[2]!
          return { response: writtenPayload }
        }
        return { response: writtenPayload }
      },
    }
    await restore(web, db, cube, outage, async () => outage ? new Date().toISOString() : 'ready')
  }

  await assert.rejects(runRestore, /fixture-verify-failed/)
  verifyMode = 'extra'
  await assert.rejects(runRestore, /fixture-verify-failed/)

  verifyMode = 'real-payload'
  await runRestore()
  await runRestore(true)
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
