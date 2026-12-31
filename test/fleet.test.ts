import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { Environments, openDatabase } from '../src/agent/db.js'
import { TaskBusy } from '../src/agent/native.js'
import { InvalidBusinessTemplate } from '../src/agent/templates.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { loadConfig } from '../src/config.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { GatewayCache } from '../src/storage/redis.js'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

const origin = new URL('https://site.example.test')
const key = '4c'.repeat(32)

function createMemoryCache(): GatewayCache & { routes: Map<string, string>; activities: Map<string, number> } {
  const routes = new Map<string, string>()
  const activities = new Map<string, number>()
  const strings = new Map<string, string>()
  const locks = new Map<string, string>()
  return {
    routes, activities,
    async getRoute(id) { return routes.get(id) ?? null },
    async setRoute(id, sealed) { routes.set(id, sealed) },
    async delRoute(id) { routes.delete(id) },
    async touchActivity(id, nowMs) { activities.set(id, nowMs) },
    async getActivity(id) { return activities.get(id) ?? null },
    async getActivities(ids) {
      const m = new Map<string, number>()
      for (const id of ids) if (activities.has(id)) m.set(id, activities.get(id)!)
      return m
    },
    async checkRateLimit() { return false },
    async tryAcquireLock(name, token) {
      if (locks.has(name) && locks.get(name) !== token) return false
      locks.set(name, token)
      return true
    },
    async renewLock(name, token) { return locks.get(name) === token },
    async releaseLock(name, token) { if (locks.get(name) === token) locks.delete(name) },
    async getString(k) { return strings.get(k) ?? null },
    async setString(k, v, _ttl, nx) {
      if (nx && strings.has(k)) return false
      strings.set(k, v)
      return true
    },
    async delKey(k) { strings.delete(k) },
    async close() {},
  }
}

async function setup(t: TestContext, beforeReply?: () => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'stateless-ha-'))
  const db = await openDatabase(dir)
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }) })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const box = new SecretBox(key)
  const cache = createMemoryCache()

  const cubeId = 'cube-vm-1'
  const sandboxId = 'alice'
  const traffic = 'cube-traffic-secret'
  const launchPath = '/?token=launchtok'
  let vmState = 'running'
  const calls: string[] = []
  const cubeApiCalls: string[] = []

  const cube = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url?.startsWith('/v2/sandboxes?') && req.method === 'GET') {
      const instances = vmState === 'missing' ? [] : [{ sandboxID: cubeId, state: vmState }]
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(instances))
    }
    if (req.url === `/sandboxes/${cubeId}/timeout` && req.method === 'POST') {
      cubeApiCalls.push('timeout:' + body)
      return res.writeHead(vmState === 'missing' ? 404 : 204).end()
    }
    if (req.url === `/sandboxes/${cubeId}/pause` && req.method === 'POST') {
      cubeApiCalls.push('pause')
      vmState = 'paused'
      return res.writeHead(204).end()
    }
    if (req.url === `/sandboxes/${cubeId}`) {
      if (req.method === 'DELETE') {
        cubeApiCalls.push('delete')
        vmState = 'missing'
        return res.writeHead(204).end()
      }
      return res.writeHead(vmState === 'missing' ? 404 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ state: vmState, sandboxID: cubeId, templateID: 'ac-dsh' }))
    }
    if (req.url?.startsWith('/v2/sandboxes/') && req.url.endsWith('/connect')) {
      cubeApiCalls.push('connect')
      vmState = 'running'
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sandboxID: cubeId, envdVersion: '0.2.10' }))
    }
    if (req.url === '/?token=restarted') {
      return res.writeHead(302, { 'set-cookie': 'dsh=restarted; Path=/; HttpOnly' }).end()
    }
    if (req.url === launchPath) {
      calls.push('dsh-auth')
      return res.writeHead(302, { 'set-cookie': 'dsh=shared-cookie; Path=/; HttpOnly' }).end()
    }
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ result: { ok: true, value: { items: [], total: 0 } } }))
    }
    calls.push(JSON.stringify({
      url: req.url, body, cookie: req.headers.cookie,
      cubeId: req.headers['e2b-sandbox-id'], port: req.headers['e2b-sandbox-port'],
      traffic: req.headers['e2b-traffic-access-token'],
    }))
    await beforeReply?.()
    if (req.url === '/lost' && req.headers['e2b-sandbox-id'] === cubeId) return res.writeHead(502).end('lost')
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'dsh=private' }).end(body)
  })
  cube.on('upgrade', (req, socket) => {
    calls.push('ws:' + req.headers.cookie + ':' + req.headers['e2b-sandbox-id'] + ':' + req.headers['e2b-sandbox-port'])
    socket.on('error', () => socket.destroy())
    socket.on('end', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.on('data', data => socket.write(data))
  })
  const cubeUrl = 'http://127.0.0.1:' + await listen(t, cube)

  const seedOwner = await new Environments(db, 30_000).acquire('alice')
  const claimed = await sandboxes.claim('alice', seedOwner.holder)
  await sandboxes.update('alice', claimed.leaseEpoch, {
    state: 'running',
    cubeSandboxId: cubeId,
    templateId: 'ac-dsh',
    dshPid: 101,
    launchPath,
    vmCreatedAt: 1000,
    envdTokenEnc: box.seal('envd-secret', 'envd:' + cubeId),
    trafficTokenEnc: box.seal(traffic, 'traffic:alice:' + cubeId),
    dshCookieEnc: box.seal('dsh=owner', 'dsh:alice:' + cubeId),
  })
  await seedOwner.release()

  const accounts = new AccountStore()
  for (const user of ['alice', 'bob']) accounts.addPlaintextForDev(user, 'pass-' + user)
  const storage = new LocalFsStorage(dir)
  const config = {
    ...loadConfig(),
    mode: 'cubesandbox' as const,
    cube: { apiUrl: cubeUrl, proxyUrl: cubeUrl, apiKey: 'test-key', template: 'ac-dsh', pluginMode: false },
    publicOrigin: origin.origin,
    autoLoginUser: undefined,
  }
  const nowRef = { now: Date.now() + 60_000 }

  const oauth = WebOAuth.fromEnvironment(origin.origin, accounts, {
    ARES_WEB_OAUTH_ISSUER: 'https://idp.example.test',
    ARES_WEB_OAUTH_CLIENT_ID: 'ac-fleet',
    ARES_WEB_OAUTH_CLIENT_SECRET: 'fleet-secret',
    ARES_WEB_OAUTH_USER_CLAIM: 'sub',
    ARES_STATE_KEY: key,
  })!

  async function replica() {
    const sessions = new SessionStore({ ttlMs: 60000, cookieSecure: true, db, cache })
    sessions.useWebOAuth(oauth)
    const lifecycle = new GatewayLifecycle()
    const runtime = new CubeSandboxRuntime(config.cube, 180_000, config.guestDir, undefined, sandboxes, box, undefined, 0)
    let failure: string | undefined
    const pool = new AccountSandboxPool({
      sandboxes, cache, sealBox: box, runtime,
      getUserSessionState: u => sessions.getUserState(u),
      idleTimeoutMs: 600_000, syncIntervalMs: 0, renewIntervalMs: 30_000,
      clock: () => nowRef.now,
      native: { environments: new Environments(db, 30_000), enabled: u => accounts.has(u), earlyMs: 1000, batchSize: 10 },
    })
    const origWake = pool.wake.bind(pool)
    const origSleep = pool.sleep.bind(pool)
    pool.wake = async (...args) => { if (failure) throw Error(failure); return origWake(...args) }
    pool.sleep = async (...args) => { if (failure) throw Error(failure); return origSleep(...args) }
    t.after(() => pool.shutdownAll())

    const server = createAresClawServer({ config, accounts, oauth, pool, storage, sessions, lifecycle })
    const address = await listen(t, server)
    return {
      lifecycle, sessions, server, pool, runtime, address,
      url: 'http://127.0.0.1:' + address,
      fail(message: string) { failure = message },
      crash() { server.closeAllConnections(); server.close() },
    }
  }

  const replicaA = await replica()
  const replicaB = await replica()
  const replicaC = await replica()
  const login = async (user: string) => {
    const session = await replicaA.sessions.create(user, undefined, {
      sub: user, nonce: 'n-' + user, access: 'sso-' + user, refresh: 'ref-' + user,
      expires: Date.now() + 3_600_000,
    })
    return replicaA.sessions.buildSetCookie(session.token).split(';')[0]!
  }
  const cookie = await login('alice')
  const sendTo = (target: { url: string }, path: string, init: RequestInit = {}) => fetch(target.url + path, {
    ...init, headers: { cookie, origin: origin.origin, ...init.headers },
  })
  return {
    db, storage, cache, config, sandboxes, sandboxId, cubeId, cube, nowRef, login,
    replicaA, replicaB, replicaC, sendTo, cookie, calls, cubeApiCalls, replica,
  }
}

it('routes authenticated HTTP directly from any replica to CubeProxy with zero hops, zero connect() and zero owner lease', async t => {
  const { login, replicaA, replicaB, replicaC, sendTo, calls, cubeApiCalls, cubeId, cache } = await setup(t)
  const payload = JSON.stringify({ text: '完整对话', account: 'bob' })
  const path = '/api/session/prompt?account=bob'

  for (const target of [replicaB, replicaC, replicaA]) {
    const res = await sendTo(target, path, { method: 'POST', body: payload, headers: { 'x-forwarded-host': 'other' } })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), payload)
    assert.equal(res.headers.get('set-cookie'), null)
  }
  assert.equal(cubeApiCalls.length, 0)
  assert.ok(cache.routes.has('alice'))
  assert.ok(cache.activities.has('alice'))
  assert.equal((await sendTo(replicaB, '/_ac/api/activity', { method: 'POST' })).status, 204)
  assert.equal((await sendTo(replicaB, path, { headers: { cookie: await login('bob') } })).status, 503)
  assert.equal((await sendTo(replicaB, path, { headers: { origin: 'https://bad.example.test' } })).status, 403)
  const proxied = calls.filter(c => c !== 'dsh-auth')
  assert.equal(proxied.length, 3)
  assert.deepEqual(JSON.parse(proxied[0]!), {
    url: path, body: payload, cookie: 'dsh=shared-cookie', cubeId, port: '3081', traffic: 'cube-traffic-secret',
  })
})

it('retries a failed read once on the replacement, without ever replaying a POST', async t => {
  const { replicaA, sendTo, cubeId, calls } = await setup(t)
  const active = await replicaA.pool.resolveActive('alice')
  const recovery = t.mock.method(replicaA.pool, 'recoverLost', async (_user, _sandboxId, _grant, failedId) => {
    assert.equal(failedId, cubeId)
    return { ...active!, handle: { ...active!.handle, id: 'replacement', cubeSandboxId: 'replacement' } }
  })
  assert.equal((await sendTo(replicaA, '/lost')).status, 200)
  assert.equal((await sendTo(replicaA, '/lost', { method: 'POST', body: 'once' })).status, 502)
  assert.equal(recovery.mock.callCount(), 2)
  assert.equal(calls.filter(line => line.includes('once')).length, 1)
  assert.equal(calls.filter(line => line.includes('replacement')).length, 1)
})

it('protects a completed POST body until the slow upstream response finishes', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const { db, replicaA, replicaB, sendTo } = await setup(t, () => {
    received.resolve()
    return reply.promise
  })
  const env = new Environments(db, 30_000)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const response = sendTo(replicaA, '/api/session/uploadFileBinary', { method: 'POST', body: 'payload' })
  await received.promise
  try {
    t.mock.timers.tick(20_000)
    assert.equal(await env.hasActivePin('alice'), true)
    await assert.rejects(replicaB.pool.sleep('alice'), TaskBusy)
  } finally {
    reply.resolve()
    assert.equal(await (await response).text(), 'payload')
  }
  assert.equal(await env.hasActivePin('alice'), false)
})

it('selects the current DSH after WebSocket registration without publishing a read-only route', { timeout: 5000 }, async t => {
  const { db, cache, replicaA, sendTo, cookie, calls, cubeId } = await setup(t)
  assert.equal((await sendTo(replicaA, '/api/ping', { method: 'POST', body: 'first' })).status, 200)
  const old = cache.routes.get('alice')
  assert.ok(old)
  const pin = Environments.prototype.pin
  t.mock.method(Environments.prototype, 'pin', async function (this: Environments, ...args: Parameters<typeof pin>) {
    await db.rows("UPDATE sandboxes SET dsh_pid=102,launch_path='/?token=restarted' WHERE sandbox_id='alice'")
    return pin.apply(this, args)
  }, { times: 1 })
  const client = request(replicaA.url + '/api/remote.mux', {
    headers: { cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket' },
  })
  client.end()
  const [, socket] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  assert.deepEqual(calls.filter(value => value.startsWith('ws:')), [`ws:dsh=restarted:${cubeId}:3081`])
  assert.equal(cache.routes.get('alice'), old)
})

it('does not dial the upstream when a WebSocket client disconnects during registration', { timeout: 5000 }, async t => {
  const { replicaA, cookie, calls, db } = await setup(t)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const unpin = Environments.prototype.unpin
  t.mock.method(Environments.prototype, 'unpin', async function (this: Environments, id: string) {
    await unpin.call(this, id)
    released.resolve()
  })
  const pin = Environments.prototype.pin
  t.mock.method(Environments.prototype, 'pin', async function (this: Environments, ...args: Parameters<typeof pin>) {
    entered.resolve()
    await resume.promise
    return pin.apply(this, args)
  })
  const connected = once(replicaA.server, 'upgrade')
  const client = request(replicaA.url + '/api/remote.mux', {
    headers: { cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket' },
  })
  client.on('error', () => {})
  client.end()
  const [, socket] = await connected
  await entered.promise
  const closed = once(socket, 'close')
  const ended = once(socket, 'end')
  client.destroy()
  await ended
  resume.resolve()
  await Promise.all([closed, released.promise])
  assert.equal(calls.some(call => call.startsWith('ws:')), false)
  assert.equal(await new Environments(db, 30_000).hasActivePin('alice', true), false)
})

it('cancels a pending upstream WebSocket handshake when its client disconnects', { timeout: 5000 }, async t => {
  const { replicaA, cookie, cube, db } = await setup(t)
  cube.removeAllListeners('upgrade')
  const connected = once(cube, 'upgrade')
  const client = request(replicaA.url + '/api/remote.mux', {
    headers: { cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket' },
  })
  client.on('error', () => {})
  client.end()
  const [, upstream] = await connected
  t.after(() => upstream.destroy())
  const ended = once(upstream, 'end')
  client.destroy()
  await ended
  assert.equal(await new Environments(db, 30_000).hasActivePin('alice', true), false)
})

it('refuses WebSocket upgrade when the shared pin cannot be registered', { timeout: 5000 }, async t => {
  const { replicaA, cookie, calls, db } = await setup(t)
  t.mock.method(Environments.prototype, 'pin', async () => { throw Error('pin unavailable') }, { times: 1 })
  const client = request(replicaA.url + '/api/remote.mux', {
    headers: { cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket' },
  })
  client.on('upgrade', (_, socket) => socket.destroy())
  client.end()
  await assert.rejects(once(client, 'upgrade'), { code: 'ECONNRESET' })
  assert.equal(calls.some(call => call.startsWith('ws:')), false)
  assert.equal(await new Environments(db, 30_000).hasActivePin('alice', true), false)
})

it('survives sudden SIGKILL-like pod crash with immediate zero-503 failover for HTTP and WebSocket', { timeout: 5000 }, async t => {
  const { replicaA, replicaB, replicaC, sendTo, cookie, calls, cubeApiCalls, cubeId } = await setup(t)
  assert.equal((await sendTo(replicaA, '/api/ping', { method: 'POST', body: 'a' })).status, 200)
  replicaA.crash()

  const resB = await sendTo(replicaB, '/api/ping', { method: 'POST', body: 'after-crash' })
  assert.equal(resB.status, 200)
  assert.equal(await resB.text(), 'after-crash')

  const client = request(replicaC.url + '/api/remote.mux', {
    headers: { cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket' },
  })
  client.end()
  const [, socket] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  socket.write('hello-after-crash')
  assert.equal((await once(socket, 'data'))[0].toString(), 'hello-after-crash')
  assert.ok(calls.includes(`ws:dsh=shared-cookie:${cubeId}:3081`))
  assert.equal(cubeApiCalls.length, 0)
})

it('renews CubeSandbox timeout remotely from a surviving governance leader after creator pod crash', async t => {
  const { replicaA, replicaB, nowRef, cubeApiCalls } = await setup(t)
  replicaA.crash()
  nowRef.now += 65_000
  await replicaB.pool.tick()
  assert.ok(cubeApiCalls.some(c => c.startsWith('timeout:')))
})

it('keeps one scheduler during Redis outage, lease takeover and Redis recovery', async t => {
  const { db, replicaA, replicaB, replicaC, nowRef, cubeApiCalls, cache } = await setup(t)
  const a = replicaA.pool, b = replicaB.pool, c = replicaC.pool
  const due = t.mock.method(Environments.prototype, 'due')
  const reconcile = t.mock.method(CubeSandboxRuntime.prototype, 'reconcile', async () => ({
    lost: new Set<string>(), running: new Map<string, string>(),
  }))
  const timeouts = () => cubeApiCalls.filter(call => call.startsWith('timeout:')).length
  const acquire = cache.tryAcquireLock
  const renew = cache.renewLock
  cache.tryAcquireLock = async () => { throw Error('Redis unavailable') }
  cache.renewLock = async () => false
  await a.tick()
  await Promise.all([b.tick(), c.tick()])
  assert.equal(timeouts(), 1)
  assert.equal(due.mock.callCount(), 1)
  assert.equal(reconcile.mock.callCount(), 1)

  await db.rows("UPDATE ac_environments SET expires_ms=0 WHERE account=':governance'")
  nowRef.now += 5000
  await Promise.all([b.tick(), c.tick()])
  assert.equal(timeouts(), 2)
  assert.equal(due.mock.callCount(), 2)
  assert.equal(reconcile.mock.callCount(), 2)

  cache.tryAcquireLock = acquire
  cache.renewLock = renew
  nowRef.now += 60_000
  await Promise.all([b.tick(), c.tick()])
  assert.equal(timeouts(), 3)
  assert.equal(due.mock.callCount(), 3)
  assert.equal(reconcile.mock.callCount(), 3)
})

it('does not treat a busy Redis lock as an outage or elect two leaders on a partial outage', async t => {
  const { replicaA, replicaB, replicaC, cache, cubeApiCalls, nowRef } = await setup(t)
  const due = t.mock.method(Environments.prototype, 'due')
  t.mock.method(CubeSandboxRuntime.prototype, 'reconcile', async () => ({
    lost: new Set<string>(), running: new Map<string, string>(),
  }))
  await replicaA.pool.tick()
  await replicaB.pool.tick()
  cache.tryAcquireLock = async () => { throw Error('Redis unavailable on C') }
  await replicaC.pool.tick()
  assert.equal(due.mock.callCount(), 1)
  assert.equal(cubeApiCalls.filter(call => call.startsWith('timeout:')).length, 1)
  cache.renewLock = async () => false
  nowRef.now += 60_000
  await Promise.all([replicaA.pool.tick(), replicaB.pool.tick(), replicaC.pool.tick()])
  assert.equal(due.mock.callCount(), 2)
  assert.equal(cubeApiCalls.filter(call => call.startsWith('timeout:')).length, 2)
})

async function runningFleet(t: TestContext, count: number) {
  const fleet = await setup(t)
  const { replicaA: { runtime }, sandboxes, db } = fleet
  const row = (await sandboxes.get('alice'))!
  const seed = runtime.resolveRunning(row)
  assert.ok(seed)
  await db.rows(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
    INSERT INTO sandboxes(sandbox_id,owner_sub,name,cube_sandbox_id,sandbox_state,last_active_at)
    SELECT 'sb-'||n, 'alice', 'sandbox', 'cube-'||n, 'running', last_active_at
    FROM ids CROSS JOIN sandboxes WHERE sandbox_id='alice'`, count - 1)
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  runtime.resolveRunning = target => {
    if (target.sandboxId === 'alice') return seed
    const cubeSandboxId = target.sandboxId.replace(/^sb-/, 'cube-')
    return { ...seed, handle: { ...seed.handle, sandboxId: target.sandboxId, id: cubeSandboxId, cubeSandboxId } }
  }
  return fleet
}

it('visits all 2,000 running sandboxes once with bounded concurrency even across a slow scan', async t => {
  const { replicaA: { pool, runtime }, cache, nowRef, cubeId } = await runningFleet(t, 2000)
  const pages = t.mock.method(cache, 'getActivities')
  const visits: string[] = []
  let active = 0
  let peak = 0
  let overlap: Promise<void> | undefined
  runtime.extendById = async id => {
    visits.push(id)
    peak = Math.max(peak, ++active)
    if (!overlap) {
      nowRef.now += 60_000
      overlap = pool.tick()
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    active--
    if (id === 'cube-100') throw Error('one timeout request failed')
    return true
  }
  await pool.tick()
  await overlap
  assert.equal(new Set(visits).size, 2000)
  assert.equal(visits.length, 2000)
  assert.ok(visits.includes(cubeId))
  assert.ok(peak > 1 && peak <= 16)
  assert.deepEqual(pages.mock.calls.map(call => call.arguments[0].length), [500, 500, 500, 500])
  assert.equal(pool.getEvents('sb-100').at(-1)?.detail, 'renew-unconfirmed')
})

it('renews a remote sandbox when an active DSH task prevents idle suspension', async t => {
  const { replicaA: { pool, runtime }, cubeApiCalls, nowRef } = await setup(t)
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  const sleep = t.mock.method(pool, 'sleep', async () => { throw new TaskBusy() })
  nowRef.now += 1_000_000
  await pool.tick()
  assert.equal(sleep.mock.callCount(), 1)
  assert.equal(cubeApiCalls.filter(call => call.startsWith('timeout:')).length, 1)
})

it('shares login and logout across three replicas without a sticky ingress', async t => {
  const { replicaA, replicaB, replicaC, cookie, sendTo } = await setup(t)
  const headers = { cookie, origin: origin.origin }
  const path = '/_ac/api/activity'
  assert.equal((await fetch(replicaC.url + path, { method: 'POST', headers })).status, 204)
  const logout = await sendTo(replicaB, '/_ac/logout', { method: 'POST', redirect: 'manual' })
  assert.equal(logout.status, 303)
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/)
  for (const { url } of [replicaA, replicaB, replicaC]) {
    assert.equal((await fetch(url + path, { method: 'POST', headers })).status, 401)
  }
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
    const { replicaB, sendTo } = await setup(t)
    const csp = (await sendTo(replicaB, '/_ac/')).headers.get('content-security-policy')!
    assert.equal(csp.includes('connect-src'), allowed)
    if (allowed) assert.ok(csp.endsWith("connect-src 'self' https://objects.example.test:8443"))
    assert.doesNotMatch(csp, /user|pass|private|key=abc/)
  }
})

for (const state of ['running', 'sleeping']) {
  it('the browser reconnects without sending a prompt when state is ' + state, async () => {
    const script = await readFile(new URL('../public/activity.mjs', import.meta.url), 'utf8')
    const callbacks: (() => Promise<void>)[] = []
    const calls: string[] = []
    const responses = [
      new Response(null, { status: 503 }),
      Response.json({ reconnect: true, sandbox: { state } }),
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
}

it('preserves backpressure and lifecycle errors on any replica', async t => {
  const { replicaB, sendTo } = await setup(t)
  for (const error of ['sandbox-quota-exceeded', 'sandbox-restore-limit']) {
    replicaB.fail(error)
    const response = await sendTo(replicaB, '/_ac/api/wake', { method: 'POST' })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.deepEqual(await response.json(), { error })
  }
  replicaB.fail('sandbox-pause-unavailable')
  const response = await sendTo(replicaB, '/_ac/api/sleep', { method: 'POST' })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'sandbox-pause-unavailable' })
  replicaB.pool.wake = async () => { throw new InvalidBusinessTemplate() }
  const unavailable = await sendTo(replicaB, '/_ac/api/wake', { method: 'POST' })
  assert.equal(unavailable.status, 409)
  assert.deepEqual(await unavailable.json(), { error: 'profile-unavailable' })
})

it('never forwards a POST to an obsolete cached VM or lets a late read overwrite the new route', async t => {
  const { cache, db, sandboxes, replicaA, replicaB, replicaC, sendTo, calls } = await setup(t)
  const post = (replica: typeof replicaA) => sendTo(replica, '/api/session/prompt', { method: 'POST', body: 'once' })
  assert.equal((await post(replicaB)).status, 200)
  const old = cache.routes.get('alice')!
  await cache.delRoute('alice')
  const read = sandboxes.get.bind(sandboxes)
  const blocked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  t.mock.method(sandboxes, 'get', async (id: string) => {
    const result = await read(id)
    blocked.resolve()
    await resume.promise
    return result
  }, { times: 1 })
  const delayed = replicaC.pool.resolveActive('alice')
  await blocked.promise
  const box = new SecretBox(key)
  await db.rows(`UPDATE sandboxes SET cube_sandbox_id='cube-vm-2',lease_epoch=lease_epoch+1,dsh_pid=102,
    traffic_token_enc=?,dsh_cookie_enc=NULL WHERE sandbox_id='alice'`, box.seal('new','traffic:alice:cube-vm-2'))
  try {
    assert.equal((await post(replicaA)).status, 200)
  } finally { resume.resolve() }
  await delayed
  const cachedId = () => JSON.parse(box.open(cache.routes.get('alice')!, 'route:v2:alice')).id
  assert.equal(cachedId(), 'cube-vm-2')
  cache.routes.set('alice', old)
  assert.equal((await post(replicaB)).status, 200)
  assert.equal(cachedId(), 'cube-vm-2')
  assert.deepEqual(calls.filter(c => c.startsWith('{')).map(c => JSON.parse(c).cubeId),
    ['cube-vm-1', 'cube-vm-2', 'cube-vm-2'])
})

it('keeps a successful reconnect ahead of the older persisted route for the same process', async t => {
  const { replicaB: { pool } } = await setup(t)
  assert.equal((await pool.resolveActive('alice'))?.dshCookie, 'dsh=owner')
  const connected = await pool.rebindRunning('alice')
  assert.equal(connected?.dshCookie, 'dsh=shared-cookie')
  assert.equal((await pool.resolveActive('alice'))?.dshCookie, connected.dshCookie)
})

it('releases write protection if a route disappears or cannot be resolved', async t => {
  const { db, replicaB, sendTo, calls } = await setup(t)
  const resolve = t.mock.method(replicaB.runtime, 'resolveRunning')
  resolve.mock.mockImplementationOnce(() => null)
  resolve.mock.mockImplementationOnce(() => { throw Error('unavailable') }, 1)
  for (const status of [503, 500]) {
    assert.equal((await sendTo(replicaB, '/api/session/prompt', { method: 'POST' })).status, status)
    assert.deepEqual(await db.rows('SELECT pin_id FROM ac_sandbox_pins'), [])
  }
  assert.equal(calls.length, 0)
})

it('refreshes the route when a stateless peer sees a new PID at the same launch path', async t => {
  const { db, cache, replicaB, sendTo, calls } = await setup(t)
  const post = () => sendTo(replicaB, '/api/session/prompt', { method: 'POST', body: 'once' })
  assert.equal((await post()).status, 200)
  await db.rows("UPDATE sandboxes SET dsh_pid=102 WHERE sandbox_id='alice'")
  await cache.delRoute('alice')
  assert.equal((await post()).status, 200)
  assert.equal(calls.filter(c => c === 'dsh-auth').length, 2)
  assert.equal(calls.filter(c => c.includes('/api/session/prompt')).length, 2)
})

for (const cached of [false, true]) {
  it('forwards the first POST once after a peer restarts DSH on the same VM, cached=' + cached, async t => {
    const { db, cache, sandboxes, replicaA, replicaB, sendTo, calls, cubeApiCalls } = await setup(t)
    const { pool, runtime } = replicaA
    const row = (await sandboxes.get('alice'))!
    runtime.attachRunning = async record => runtime.resolveRunning(record)!.handle
    runtime.control.startDshAndWait = async () => ({ dshPid: row.dshPid!, launchPath: row.launchPath! })
    await pool.wake('alice')
    assert.ok(pool.getActive('alice'))
    await db.rows("UPDATE sandboxes SET dsh_pid=102 WHERE sandbox_id='alice'")
    await cache.delRoute('alice')
    if (cached) {
      assert.equal((await sendTo(replicaB, '/api/ping', { method: 'POST' })).status, 200)
      assert.ok(cache.routes.has('alice'))
    }
    const res = await sendTo(replicaA, '/api/session/prompt', { method: 'POST', body: 'once' })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'once')
    assert.equal(calls.filter(c => c.includes('/api/session/prompt')).length, 1)
    assert.equal(pool.getActive('alice'), null)
    assert.deepEqual(cubeApiCalls, [])
  })
}

it('reports a peer sleep as in progress until it commits or rolls back', async t => {
  const { db, replicaB, sendTo } = await setup(t)
  await db.rows("UPDATE sandboxes SET sandbox_state='pausing' WHERE sandbox_id='alice'")
  const connection = await (await sendTo(replicaB, '/_ac/api/state?connection=1')).json()
  assert.equal(connection.sandbox.state, 'syncing')
  assert.equal(connection.reconnect, false)
  const overview = await (await sendTo(replicaB, '/_ac/api/overview')).json()
  assert.equal(overview.sandbox.state, 'syncing')
  await db.rows("UPDATE sandboxes SET sandbox_state='running' WHERE sandbox_id='alice'")
  const resumed = await (await sendTo(replicaB, '/_ac/api/state?connection=1')).json()
  assert.equal(resumed.sandbox.state, 'running')
})

it('invalidates route cache and rejects reconnect when a sandbox is paused', async t => {
  const { db, cache, replicaB, sendTo, calls } = await setup(t)
  assert.equal((await sendTo(replicaB, '/_ac/api/reconnect', { method: 'POST' })).status, 200)
  assert.ok(calls.includes('dsh-auth'))

  await db.rows("UPDATE sandboxes SET sandbox_state='paused'")
  await cache.delRoute('alice')
  const state = await (await sendTo(replicaB, '/_ac/api/state?connection=1')).json()
  assert.equal(state.sandbox.state, 'paused')
  assert.equal(state.reconnect, false)
  assert.equal((await sendTo(replicaB, '/_ac/api/reconnect', { method: 'POST' })).status, 409)
  assert.equal((await sendTo(replicaB, '/api/ping', { method: 'POST', body: 'x' })).status, 503)
})

it('drains open WebSockets with restart code 1012 while separating readiness and liveness', { timeout: 5000 }, async t => {
  const { replicaB, cookie, calls, cubeId } = await setup(t)
  const client = request(replicaB.url + '/api/remote.mux', { headers: {
    cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket',
  } })
  client.end()
  const [, socket] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  socket.write('ping')
  assert.equal((await once(socket, 'data'))[0].toString(), 'ping')
  assert.ok(calls.includes(`ws:dsh=shared-cookie:${cubeId}:3081`))
  const closed = once(socket, 'data')
  const draining = replicaB.lifecycle.drain(500)
  assert.deepEqual((await closed)[0], Buffer.from([0x88, 2, 3, 0xf4]))
  socket.destroy()
  await draining
  assert.equal((await fetch(replicaB.url + '/_ac/ready')).status, 503)
  assert.equal((await fetch(replicaB.url + '/_ac/health')).status, 200)
})
