import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { Clients } from '../src/agent/auth.js'
import { Environments, openDatabase, SandboxKeys } from '../src/agent/db.js'
import { TaskBusy } from '../src/agent/native.js'
import { Files } from '../src/agent/files.js'
import { AgentApi } from '../src/agent/http.js'
import { Tasks } from '../src/agent/tasks.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { ResumeStore } from '../src/runtime/resume-store.js'
import { createAresClawServer } from '../src/server/app.js'
import { watchTurns } from '../src/server/fleet-events.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { packDirToTarZst } from '../src/storage/archive.js'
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
const pat = 'test'.repeat(10)

function createMemoryCache(): GatewayCache & { routes: Map<string, string>; activities: Map<string, number> } {
  const routes = new Map<string, string>()
  const activities = new Map<string, number>()
  const strings = new Map<string, string>()
  const locks = new Map<string, string>()
  return {
    routes,
    activities,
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

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'stateless-ha-'))
  const db = await openDatabase(dir)
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }) })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const box = new SecretBox(key)
  const keys = new SandboxKeys(db, box)
  const resumeStore = new ResumeStore(db, box)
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
    // CubeProxy DSH endpoints
    if (req.url === launchPath) {
      calls.push('dsh-auth')
      return res.writeHead(302, { 'set-cookie': 'dsh=shared-cookie; Path=/; HttpOnly' }).end()
    }
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ result: { ok: true, value: { items: [], total: 0 } } }))
    }
    calls.push(JSON.stringify({
      url: req.url,
      body,
      cookie: req.headers.cookie,
      cubeId: req.headers['e2b-sandbox-id'],
      port: req.headers['e2b-sandbox-port'],
      traffic: req.headers['e2b-traffic-access-token'],
    }))
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'dsh=private' }).end(body)
  })
  cube.on('upgrade', (req, socket) => {
    calls.push('ws:' + req.headers.cookie + ':' + req.headers['e2b-sandbox-id'] + ':' + req.headers['e2b-sandbox-port'])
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
  const cubeUrl = 'http://127.0.0.1:' + await listen(t, cube)

  // Simulate a running sandbox after its transition lease has been released.
  await keys.record({ sandboxId, account: 'alice', provider: 'cubesandbox', cubeSandboxId: cubeId, envdToken: 'envd-secret' })
  await resumeStore.saveRunning(sandboxId, cubeId, {
    cubeId, template: 'ac-dsh', traffic, createdAt: 1000, dshPid: 101, launchPath,
  })
  const seedOwner = await new Environments(db, 30_000).acquire('alice')
  const claimed = await sandboxes.claim('alice', seedOwner.holder)
  await sandboxes.update('alice', claimed.leaseEpoch, {
    state: 'running',
    cubeSandboxId: cubeId,
    templateId: 'ac-dsh',
    trafficTokenEnc: box.seal(traffic, 'traffic:alice:' + cubeId),
    dshCookieEnc: box.seal('dsh=owner', 'dsh:alice:' + cubeId),
  })
  await seedOwner.release()

  const accounts = new AccountStore()
  for (const user of ['alice', 'bob']) accounts.add(user, '0'.repeat(64))
  const storage = new LocalFsStorage(dir)
  const config = {
    ...loadConfig(),
    mode: 'cubesandbox' as const,
    cube: { apiUrl: cubeUrl, proxyUrl: cubeUrl, apiKey: 'test-key', template: 'ac-dsh', pluginMode: false },
    publicOrigin: origin.origin,
    autoLoginUser: undefined,
  }
  const nowRef = { now: Date.now() }

  async function replica() {
    const sessions = new SessionStore({ ttlMs: 60000, cookieSecure: true })
    await sessions.restorePasswords(db, accounts, key)
    sessions.enableSharedState({ db, cache })
    const lifecycle = new GatewayLifecycle()
    const runtime = new CubeSandboxRuntime(config.cube, 180_000, config.guestDir, undefined, keys, resumeStore)
    let failure: string | undefined
    const pool = new AccountSandboxPool({
      sandboxes,
      cache,
      sealBox: box,
      runtime,
      storage,
      getUserSessionState: u => sessions.getUserState(u),
      idleTimeoutMs: 600_000,
      syncIntervalMs: 0,
      renewIntervalMs: 30_000,
      clock: () => nowRef.now,
      native: { environments: new Environments(db, 30_000), enabled: u => accounts.has(u), earlyMs: 1000, batchSize: 10 },
    })
    const origWake = pool.wake.bind(pool)
    const origSleep = pool.sleep.bind(pool)
    pool.wake = async (...args) => { if (failure) throw Error(failure); return origWake(...args) }
    pool.sleep = async (...args) => { if (failure) throw Error(failure); return origSleep(...args) }
    pool.turnCompleted = async (user: string) => { calls.push('complete:' + user) }
    t.after(() => pool.shutdownAll())

    const clients = new Clients([{ id: 'service', user: 'alice', scopes: ['aresclaw.sandbox.lifecycle'],
      tokenSha256: createHash('sha256').update(pat).digest('hex') }], user => accounts.has(user))
    const agent = new AgentApi(clients, new Tasks(db), new Files(storage), {
      pool, sandboxes, db, cache, sandbox() { throw Error('status must not open a VM') },
    })
    const server = createAresClawServer({ config, accounts, pool, storage, sessions, lifecycle, agent })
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
    const session = await replicaA.sessions.createPassword(user)
    return replicaA.sessions.cookieName + '=' + session.token
  }
  const cookie = await login('alice')
  const sendTo = (target: { url: string }, path: string, init: RequestInit = {}) => fetch(target.url + path, {
    ...init, headers: { cookie, origin: origin.origin, ...init.headers },
  })
  return {
    db, storage, cache, config, sandboxId, cubeId, nowRef, login,
    replicaA, replicaB, replicaC, sendTo, cookie, calls, cubeApiCalls, replica,
  }
}

it('reads sessions and files under the original named sandbox object prefix on any replica', async t => {
  const { db, storage, replicaA, replicaB, replicaC, sendTo, login, cubeApiCalls } = await setup(t)
  const sandboxId = 'ws-001122334455'
  await db.rows('INSERT INTO sandboxes(sandbox_id,owner_sub,name) VALUES (?,?,?)', sandboxId, 'alice', 'original')
  const dir = await mkdtemp(join(tmpdir(), 'sandbox-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'saved.txt'), 'original file')
  const root = 'users/alice/workspaces/' + sandboxId
  const file = await storage.put(root + '/revs/1/workspace.tar.zst', await packDirToTarZst(dir))
  const session = { sessionId: 'chat-1', title: 'original chat', messages: [{ role: 'user', text: 'hello' }] }
  const indexBlob = await storage.putJson(root + '/revs/1/index.json', { sessions: [session], files: [] })
  const manifest = await storage.putJson(root + '/manifest.json', {
    schemaVersion: 1, user: 'alice', sandboxId: '123456789abc', revision: 1, workspaceBlob: file, indexBlob,
  })
  const path = '/_ac/api/sessions/chat-1?sandbox_id=' + sandboxId
  assert.deepEqual(await (await sendTo(replicaA, path)).json(), { session })
  const download = await sendTo(replicaB, '/_ac/api/files/download?path=saved.txt&sandbox_id=' + sandboxId)
  assert.equal(download.status, 200)
  assert.equal(await download.text(), 'original file')
  assert.equal((await sendTo(replicaC, path, { headers: { cookie: await login('bob') } })).status, 403)
  assert.equal((await sendTo(replicaC, '/_ac/api/sessions/chat-1')).status, 404)
  const untouched = await storage.get(manifest.key)
  assert.ok(untouched)
  assert.equal(createHash('sha256').update(untouched).digest('hex'), manifest.sha256)
  assert.deepEqual(cubeApiCalls, [])
})

it('sweeps expired commands left by a previous gateway without deleting fresh results', async t => {
  const { db, replicaB, nowRef } = await setup(t)
  await db.rows(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<101)
    INSERT INTO ac_sandbox_jobs(job_id,owner,account,state,expires_ms)
    SELECT 'old-'||i,'sdk','alice','done',0 FROM n`)
  await db.rows(`INSERT INTO ac_sandbox_jobs(job_id,owner,account,state,expires_ms)
    VALUES('fresh','sdk','alice','running',db_now_ms()+600000)`)
  await replicaB.pool.tick()
  assert.equal((await db.rows('SELECT job_id FROM ac_sandbox_jobs')).length, 2)
  nowRef.now += 60_001
  await replicaB.pool.tick()
  assert.deepEqual((await db.rows('SELECT job_id FROM ac_sandbox_jobs')).map(r => r.job_id), ['fresh'])
})

it('reuses an existing DSH login after migration and ignores cached routes with obsolete IDs', async t => {
  const { db, cache, sandboxId, cubeId, replicaB, sendTo, calls, cubeApiCalls } = await setup(t)
  const box = new SecretBox(key)
  const fingerprint = createHash('sha256').update(cubeId).digest('hex').slice(0, 12)
  await db.rows('UPDATE sandboxes SET dsh_cookie_enc=? WHERE sandbox_id=?',
    box.seal('dsh=prior', 'dsh:' + sandboxId + ':' + fingerprint), sandboxId)
  const oldRoute = { user: 'alice', id: fingerprint, serviceUrl: replicaB.url, launchPath: '/?token=stale' }
  cache.routes.set(sandboxId, box.seal(JSON.stringify(oldRoute), 'route:' + sandboxId))
  const response = await sendTo(replicaB, '/api/ping')
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  const request = JSON.parse(calls[0]!)
  assert.equal(request.cookie, 'dsh=prior')
  assert.equal(request.cubeId, cubeId)
  assert.deepEqual(cubeApiCalls, [])
})

it('routes authenticated HTTP directly from any replica to CubeProxy with zero hops, zero connect() and zero owner lease', async t => {
  const { login, replicaA, replicaB, replicaC, sendTo, calls, cubeApiCalls, cubeId, cache } = await setup(t)
  const payload = JSON.stringify({ text: '完整对话', account: 'bob' })
  const path = '/api/session/prompt?account=bob'

  // Both replicaB and replicaC proxy directly to CubeProxy without touching replicaA or Sandbox.connect().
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
  assert.equal(calls.length, 3)
  assert.deepEqual(JSON.parse(calls[0]!), {
    url: path, body: payload, cookie: 'dsh=owner', cubeId, port: '3081', traffic: 'cube-traffic-secret',
  })
})

it('survives sudden SIGKILL-like pod crash with immediate zero-503 failover for HTTP and WebSocket', { timeout: 5000 }, async t => {
  const { replicaA, replicaB, replicaC, sendTo, cookie, calls, cubeApiCalls, cubeId } = await setup(t)
  // First request hits replicaA, then replicaA crashes suddenly with zero graceful drain.
  assert.equal((await sendTo(replicaA, '/api/ping', { method: 'POST', body: 'a' })).status, 200)
  replicaA.crash()

  // Immediately route HTTP and WS to surviving replicas B & C: 0ms wait, 0 503s!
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
  assert.ok(calls.includes(`ws:dsh=owner:${cubeId}:3081`))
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

  // The surviving gateways have already flushed activity. Takeover must not wait for the next flush.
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
  const { replicaA: { runtime }, db } = fleet
  const seed = await runtime.resolveRunning('alice')
  assert.ok(seed)
  await db.rows(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
    INSERT INTO sandboxes(sandbox_id,owner_sub,name,cube_sandbox_id,sandbox_state,last_active_at)
    SELECT 'sb-'||n, 'alice', 'sandbox', 'cube-'||n, 'running', last_active_at
    FROM ids CROSS JOIN sandboxes WHERE sandbox_id='alice'`, count - 1)
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  runtime.resolveRunning = async sandboxId => {
    if (sandboxId === 'alice') return seed
    const cubeSandboxId = sandboxId.replace(/^sb-/, 'cube-')
    return { ...seed, handle: { ...seed.handle, sandboxId, id: cubeSandboxId, cubeSandboxId } }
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

it('stops dispatching renewals when another gateway takes the governance lease', async t => {
  const { replicaA: { pool, runtime }, cache } = await runningFleet(t, 33)
  const resolveRunning = runtime.resolveRunning
  const extend = t.mock.method(runtime, 'extendById', async () => true)
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let resolved = 0
  runtime.resolveRunning = async id => {
    resolved++
    started.resolve()
    await resume.promise
    return resolveRunning(id)
  }
  const pending = pool.tick()
  await started.promise
  cache.renewLock = cache.tryAcquireLock = async () => false
  await pool.tick()
  resume.resolve()
  await pending
  assert.equal(resolved, 16)
  assert.equal(extend.mock.callCount(), 0)
})

it('renews a remote sandbox when an active DSH task prevents idle suspension', async t => {
  const { replicaA: { pool, runtime }, cubeApiCalls, nowRef } = await setup(t)
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  const sleep = t.mock.method(pool, 'sleep', async () => { throw new TaskBusy() })
  nowRef.now += 360_000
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

it('checks machine scopes and reports running/paused status directly from any replica', async t => {
  const { replicaB, sendTo, calls, sandboxId } = await setup(t)
  const path = '/v1/agent/sandbox'
  const headers = { authorization: 'Bearer ' + pat }
  assert.equal((await sendTo(replicaB, path)).status, 401)
  assert.equal((await sendTo(replicaB, path + '/files', { headers })).status, 403)
  assert.equal((await fetch(replicaB.url + '/api/session/list', { headers })).status, 401)
  assert.equal((await sendTo(replicaB, path + '?user=bob', { headers })).status, 400)
  assert.equal((await sendTo(replicaB, path + '?sandbox_id=bob', { headers })).status, 403)
  const res = await sendTo(replicaB, path + '?sandbox_id=' + sandboxId, { headers })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { sandbox_id: sandboxId, state: 'running' })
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
    const { replicaB, sendTo } = await setup(t)
    const csp = (await sendTo(replicaB, '/_ac/')).headers.get('content-security-policy')!
    assert.equal(csp.includes('connect-src'), allowed)
    if (allowed) assert.ok(csp.endsWith("connect-src 'self' https://objects.example.test:8443"))
    assert.doesNotMatch(csp, /user|pass|private|key=abc/)
  }
})

it('the browser retries a draining replica and requests reattachment without sending a prompt', async () => {
  const script = await readFile(new URL('../public/activity.mjs', import.meta.url), 'utf8')
  const callbacks: (() => Promise<void>)[] = []
  const calls: string[] = []
  const responses = [
    new Response(null, { status: 503 }),
    Response.json({ reconnect: true, sandbox: { state: 'running' } }),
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
})

it('invalidates route cache and rejects reconnect when a sandbox is paused', async t => {
  const { db, cache, replicaB, sendTo, calls } = await setup(t)
  // Running sandbox can rebind via /_ac/api/reconnect.
  assert.equal((await sendTo(replicaB, '/_ac/api/reconnect', { method: 'POST' })).status, 200)
  assert.ok(calls.includes('dsh-auth'))

  // Transition sandbox to paused and clear route cache.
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
  assert.ok(calls.includes(`ws:dsh=owner:${cubeId}:3081`))
  const closed = once(socket, 'data')
  const draining = replicaB.lifecycle.drain(500)
  assert.deepEqual((await closed)[0], Buffer.from([0x88, 2, 3, 0xf4]))
  socket.destroy()
  await draining
  assert.equal((await fetch(replicaB.url + '/_ac/ready')).status, 503)
  assert.equal((await fetch(replicaB.url + '/_ac/health')).status, 200)
})

it('observes turn completion directly at the serving replica while forwarding the same bytes', { timeout: 5000 }, async t => {
  const { replicaC, cookie, calls, cubeId } = await setup(t)
  const client = request(replicaC.url + '/api/remote.mux?events=1', { headers: {
    cookie, origin: origin.origin, connection: 'Upgrade', upgrade: 'websocket',
    'sec-websocket-extensions': 'permessage-deflate',
  } })
  client.end()
  const [, socket, head] = await once(client, 'upgrade')
  t.after(() => socket.destroy())
  let received = head.toString()
  while (!received.includes('turn/end')) received += (await once(socket, 'data'))[0].toString()
  assert.match(received, /turn\/start/)
  assert.deepEqual(calls, [`ws:dsh=owner:${cubeId}:3081`, 'complete:alice'])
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
