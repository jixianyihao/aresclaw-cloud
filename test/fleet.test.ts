import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { Clients } from '../src/agent/auth.js'
import { openDatabase } from '../src/agent/db.js'
import { Files } from '../src/agent/files.js'
import { AgentApi } from '../src/agent/http.js'
import { Tasks } from '../src/agent/tasks.js'
import { Workspaces } from '../src/agent/workspaces.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayFleet } from '../src/server/fleet.js'
import { watchTurns } from '../src/server/fleet-events.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

const origin = new URL('https://site.example.test')
const key = '4c'.repeat(32)
const pat = 'test'.repeat(10)

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-'))
  const db = await openDatabase(dir)
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }) })
  const ws = new Workspaces(db)
  await ws.ensure()
  await db.rows("INSERT INTO ac_environments(account,holder,expires_ms) VALUES('alice','owner1',db_now_ms()+60000)")
  const { leaseEpoch } = await ws.claim('alice', 'owner1', '127.0.0.1')
  await ws.update('alice', leaseEpoch, { state: 'running', sandboxId: 'vm1' })
  const calls: string[] = []
  const dsh = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push(JSON.stringify({ url: req.url, body, cookie: req.headers.cookie, hop: req.headers['x-ares-gateway-hop'] }))
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'dsh=private' }).end(body)
  })
  dsh.on('upgrade', (req, socket) => {
    calls.push('ws:' + req.headers.cookie)
    socket.on('error', () => socket.destroy())
    socket.on('end', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    if (req.url === '/api/remote.mux?events=1') {
      assert.equal(req.headers['sec-websocket-extensions'], undefined)
      for (const type of ['turn/start', 'turn/end']) {
        const event = Buffer.from(JSON.stringify({ type: 'item', streamId: 's1',
          value: { type: 'event', event: { type, data: { turn: 1 } } } }))
        socket.write(Buffer.concat([Buffer.from([129, event.length]), event]))
      }
      return
    }
    socket.on('data', data => socket.write(data))
  })
  const serviceUrl = 'http://127.0.0.1:' + await listen(t, dsh)
  const handle = { id: 'vm1', provider: 'local', user: 'alice', serviceUrl, serviceToken: 'mock' }
  const accounts = new AccountStore()
  for (const user of ['alice', 'bob']) accounts.add(user, '0'.repeat(64))
  const storage = new LocalFsStorage(dir)
  const config = { ...loadConfig(), publicOrigin: origin.origin, autoLoginUser: undefined }
  const destinations: string[] = []
  async function replica(ip: string, port: number) {
    const sessions = new SessionStore({ ttlMs: 60000, cookieSecure: true })
    await sessions.restorePasswords(db, accounts, key)
    const fleet = new GatewayFleet(db, { ip, service: 'peers', port, origin, tls: false, key }, async name => {
      destinations.push(name)
      return ['127.0.0.1']
    })
    let running = ip === '127.0.0.1'
    let failure: string | undefined
    const pool = {
      getActive: (u: string) => u === 'alice' && running ? { handle, dshCookie: 'dsh=owner' } : null,
      getStatus: () => ({ id: running ? 'vm1' : null, state: running ? 'running' : 'sleeping' }),
      adjustWsCount() {},
      async turnCompleted(user: string) { calls.push('complete:' + user) },
      async recoverExisting(user: string, id: string) {
        calls.push('recover:' + user + ':' + id)
        return running = user === 'alice' && id === 'vm1'
      },
      async wake() { throw Error(failure ?? 'must not create a VM') },
      async sleep() { if (failure) throw Error(failure) },
    } as unknown as AccountSandboxPool
    const clients = new Clients([{ id: 'service', user: 'alice', scopes: ['aresclaw.sandbox.lifecycle'],
      tokenSha256: createHash('sha256').update(pat).digest('hex') }], user => accounts.has(user))
    const agent = new AgentApi(clients, new Tasks(db), new Files(storage), {
      pool, sandbox() { throw Error('status must not open a VM') },
    })
    const server = createAresClawServer({ config, accounts, pool, storage, sessions, fleet, agent })
    const address = await listen(t, server)
    return { fleet, sessions, server, address, url: 'http://127.0.0.1:' + address, fail(message: string) { failure = message } }
  }
  const owner = await replica('127.0.0.1', 0)
  const edge = await replica('127.0.0.2', owner.address)
  const login = async (user: string) => {
    const session = await edge.sessions.createPassword(user)
    return edge.sessions.cookieName + '=' + session.token
  }
  const cookie = await login('alice')
  const send = (path: string, init: RequestInit = {}) => fetch(edge.url + path, {
    ...init, headers: { cookie, origin: origin.origin, ...init.headers },
  })
  return { db, config, login, owner, edge, send, cookie, calls, destinations, replica }
}

it('routes authenticated HTTP once, preserves streaming bodies and isolates cookies and accounts', async t => {
  const { login, send, calls, destinations } = await setup(t)
  const payload = JSON.stringify({ text: '完整对话', account: 'bob' })
  const path = '/api/session/prompt?account=bob'
  const res = await send(path, { method: 'POST', body: payload, headers: { 'x-forwarded-host': 'other' } })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), payload)
  assert.equal(res.headers.get('set-cookie'), null)
  assert.equal((await send('/_ac/api/activity', { method: 'POST' })).status, 204)
  assert.equal((await send(path, { headers: { cookie: await login('bob') } })).status, 503)
  assert.equal((await send(path, { headers: { origin: 'https://bad.example.test' } })).status, 403)
  assert.equal((await send(path, { headers: { 'x-ares-gateway-hop': 'forged' } })).status, 403)
  assert.deepEqual(calls.map(c => JSON.parse(c)), [{ url: path, body: payload, cookie: 'dsh=owner' }])
  assert.deepEqual(destinations, ['peers'])
})

it('shares login and logout across three replicas without a sticky ingress', async t => {
  const { edge, owner, cookie, send, replica } = await setup(t)
  const other = await replica('127.0.0.3', owner.address)
  const headers = { cookie, origin: origin.origin }
  const path = '/_ac/api/activity'
  assert.equal((await fetch(other.url + path, { method: 'POST', headers })).status, 204)
  const logout = await send('/_ac/logout', { method: 'POST', redirect: 'manual' })
  assert.equal(logout.status, 303)
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/)
  for (const { url } of [edge, owner, other]) {
    assert.equal((await fetch(url + path, { method: 'POST', headers })).status, 401)
  }
})

it('accepts each sealed internal hop only once, for its original operation', async t => {
  const { owner, send, cookie } = await setup(t)
  const path = '/_ac/api/activity'
  let sealed = ''
  owner.server.prependOnceListener('request', req => {
    sealed = String(req.headers['x-ares-gateway-hop'])
    assert.equal(req.headers.cookie, undefined)
  })
  assert.equal((await send(path, { method: 'POST' })).status, 204)
  assert.ok(sealed.startsWith('v1:') && !sealed.includes(cookie))
  for (const suffix of [path, '/_ac/api/wake', '/v1/agent/sandbox/wake']) {
    const response = await fetch(owner.url + suffix, {
      method: 'POST', headers: { origin: origin.origin, 'x-ares-gateway-hop': sealed },
    })
    assert.equal(response.status, 403)
  }
})

it('checks machine scopes before routing and never substitutes a browser login', async t => {
  const { edge, send, destinations, calls } = await setup(t)
  const path = '/v1/agent/sandbox'
  const headers = { authorization: 'Bearer ' + pat }
  assert.equal((await send(path)).status, 401)
  assert.equal((await send(path + '/files', { headers })).status, 403)
  assert.deepEqual(destinations, [])
  assert.equal((await fetch(edge.url + '/api/session/list', { headers })).status, 401)
  const res = await send(path + '?user=bob', { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { id: 'vm1', state: 'running' })
  assert.deepEqual(destinations, ['peers'])
  assert.deepEqual(calls, [])
})

it('allows only the configured HTTPS origin for direct portal transfers', async t => {
  const previous = process.env.ARES_S3_PRESIGN_ENDPOINT
  t.after(() => {
    if (previous === undefined) delete process.env.ARES_S3_PRESIGN_ENDPOINT
    else process.env.ARES_S3_PRESIGN_ENDPOINT = previous
  })
  for (const [endpoint, allowed] of [
    ['https://user:pass@objects.example.test:8443/private?key=abc', true],
    ['http://objects.example.test/private', false],
    ['https://*.example.test', false],
  ] as const) {
    process.env.ARES_S3_PRESIGN_ENDPOINT = endpoint
    const { send } = await setup(t)
    const csp = (await send('/_ac/')).headers.get('content-security-policy')!
    assert.equal(csp.includes('connect-src'), allowed)
    if (allowed) assert.ok(csp.endsWith("connect-src 'self' https://objects.example.test:8443"))
    assert.doesNotMatch(csp, /user|pass|private|key=abc/)
  }
})

it('the browser retries a draining owner and requests reattachment without sending a prompt', async () => {
  const script = await readFile(new URL('../public/activity.mjs', import.meta.url), 'utf8')
  const callbacks: (() => Promise<void>)[] = []
  const calls: string[] = []
  const responses = [
    new Response(null, { status: 503 }),
    Response.json({ fleet: true, reconnect: true, sandbox: { state: 'sleeping' } }),
    Response.json({ connected: true }),
  ]
  runInNewContext(script, {
    document: {}, window: { addEventListener() {} }, AbortSignal,
    location: { reload: () => calls.push('reload') },
    setTimeout(fn: () => Promise<void>) { callbacks.push(fn) },
    async fetch(path: string, init: RequestInit) {
      calls.push((init.method ?? 'GET') + ' ' + path)
      return responses.shift()
    },
  })
  await callbacks.shift()!()
  await callbacks.shift()!()
  assert.deepEqual(calls, ['GET /_ac/api/state?connection=1', 'GET /_ac/api/state?connection=1',
    'POST /_ac/api/reconnect', 'reload'])
})

it('preserves backpressure and lifecycle errors from the owning replica', async t => {
  const { owner, send } = await setup(t)
  for (const error of ['sandbox-quota-exceeded', 'workspace-restore-limit']) {
    owner.fail(error)
    const response = await send('/_ac/api/wake', { method: 'POST' })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.deepEqual(await response.json(), { error })
  }
  owner.fail('workspace-pause-unavailable')
  const response = await send('/_ac/api/sleep', { method: 'POST' })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'workspace-pause-unavailable' })
})

it('rejects a stale cached lease before DSH, never replays POST, and refuses untrusted destinations', async t => {
  const { db, send, calls } = await setup(t)
  assert.equal((await send('/_ac/api/activity', { method: 'POST' })).status, 204)
  await db.rows("UPDATE ac_environments SET holder='owner2'")
  await db.rows("UPDATE workspaces SET lease_holder='owner2'")
  const post = () => send('/api/session/prompt', { method: 'POST', body: 'ask once' })
  assert.equal((await post()).status, 503)
  assert.deepEqual(calls, [])
  assert.equal((await post()).status, 200)
  await db.rows("UPDATE workspaces SET upstream_host='10.1.2.3'")
  assert.equal((await post()).status, 503)
  for (const ip of ['169.254.169.254', 'localhost', '127.0.0.1:4444', 'https://example.test/']) {
    await db.rows('UPDATE workspaces SET upstream_host=?', ip)
    assert.equal((await post()).status, 503)
  }
  await db.rows("UPDATE workspaces SET upstream_host='127.0.0.1',owner_sub='bob'")
  assert.equal((await post()).status, 503)
  assert.equal(calls.length, 1)
})

it('reconnect is limited to the previously running sandbox and ignores paused workspaces', async t => {
  const { db, send, calls } = await setup(t)
  await db.rows('UPDATE ac_environments SET holder=NULL,expires_ms=0')
  const state = () => send('/_ac/api/state?connection=1').then(res => res.json())
  const reconnect = () => send('/_ac/api/reconnect', { method: 'POST' })
  assert.equal((await state()).reconnect, true)
  assert.equal((await reconnect()).status, 200)
  await db.rows("UPDATE workspaces SET sandbox_state='paused'")
  assert.equal((await state()).reconnect, false)
  assert.equal((await reconnect()).status, 409)
  assert.deepEqual(calls, ['recover:alice:vm1'])
})

it('forwards native WS and drains it with a restart code while separating readiness and liveness', { timeout: 5000 }, async t => {
  const { edge, owner, cookie, calls } = await setup(t)
  const client = request(edge.url + '/api/remote.mux', { headers: {
    cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket',
  } })
  client.end()
  const [, socket] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  socket.write('ping')
  assert.equal((await once(socket, 'data'))[0].toString(), 'ping')
  assert.deepEqual(calls, ['ws:dsh=owner'])
  const closed = once(socket, 'data')
  const draining = owner.fleet.drain(500)
  assert.deepEqual((await closed)[0], Buffer.from([0x88, 2, 3, 0xf4]))
  socket.destroy()
  await draining
  assert.equal((await fetch(owner.url + '/_ac/ready')).status, 503)
  assert.equal((await fetch(owner.url + '/_ac/health')).status, 200)
})

it('cuts an open WebSocket when its original lease changes', { timeout: 5000 }, async t => {
  const { db, edge, cookie } = await setup(t)
  await db.rows('UPDATE ac_environments SET expires_ms=db_now_ms()+800')
  const client = request(edge.url + '/api/remote.mux', { headers: {
    cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket',
  } })
  client.end()
  const [, socket] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  socket.resume()
  const closed = once(socket, 'close')
  await db.rows("UPDATE ac_environments SET holder='successor',expires_ms=db_now_ms()+60000")
  await db.rows("UPDATE workspaces SET lease_holder='successor'")
  await closed
  assert.equal(socket.destroyed, true)
})

it('observes turn completion at the DSH-facing owner exactly once while forwarding the same bytes', { timeout: 5000 }, async t => {
  const { edge, cookie, calls } = await setup(t)
  const client = request(edge.url + '/api/remote.mux?events=1', { headers: {
    cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket',
    'sec-websocket-extensions': 'permessage-deflate',
  } })
  client.end()
  const [, socket, head] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  let received = head.toString()
  while (!received.includes('turn/end')) received += (await once(socket, 'data'))[0].toString()
  assert.match(received, /turn\/start/)
  assert.deepEqual(calls, ['ws:dsh=owner', 'complete:alice'])
})

it('keeps a standalone gateway unchanged and rejects partial fleet configuration', async t => {
  const { db, config } = await setup(t)
  assert.equal(GatewayFleet.fromEnvironment(db, config, {}), undefined)
  assert.throws(() => GatewayFleet.fromEnvironment(db, config, { ARES_GATEWAY_POD_IP: '127.0.0.1' }))
})

it('only accepts matching live DSH turn events across frame and TCP boundaries', () => {
  const events: string[] = []
  const receive = watchTurns(() => events.push('start'), () => events.push('end'))
  const frame = (type: string, turn = 1) => Buffer.from(JSON.stringify({
    type: 'item', streamId: 's1', value: { type: 'event', event: { type, data: { turn } } },
  }))
  const begin = frame('turn/start')
  const end = frame('turn/end')
  const stream = Buffer.concat([
    Buffer.from([129, end.length]), end, Buffer.from([1, 7]), begin.subarray(0, 7),
    Buffer.from([137, 0, 128, begin.length - 7]), begin.subarray(7),
    Buffer.from([129, 127, 0, 0, 0, 0, 0, 1, 0, 1]), Buffer.alloc(65537),
    Buffer.from([129, end.length]), frame('turn/end', 2),
    Buffer.from([129, end.length]), end, Buffer.from([129, end.length]), end,
  ])
  for (let i = 0; i < stream.length; i += 3) receive(stream.subarray(i, i + 3))
  assert.deepEqual(events, ['start', 'end'])
})
