import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/agent/db.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { RedisCache, RedisClient } from '../src/storage/redis.js'
import { startMockOidc } from './fixtures/mock-oidc.js'

const origin = 'https://gateway.example'
const request = (cookie: string) => ({ headers: { cookie } }) as IncomingMessage
const pair = (cookie: string) => cookie.split(';')[0]!
const corrupt = (cookie: string) => cookie.slice(0, -2) + (cookie.at(-2) === 'A' ? 'B' : 'A') + cookie.at(-1)

async function setup(t: TestContext, shared = false) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-oauth-ha-'))
  const db = shared ? await openDatabase(dir) : undefined
  t.after(async () => {
    await db?.close()
    await rm(dir, { recursive: true, force: true })
  })
  const idp = await startMockOidc()
  t.after(() => idp.close())
  const accounts = new AccountStore()
  accounts.add('alice', 'a'.repeat(64))
  accounts.add('bob', 'b'.repeat(64))
  const users = (user: string) => JSON.stringify([{ issuer: idp.issuer, sub: idp.subject, user }])
  const env = {
    ARES_MULTI_REPLICA: '1', ARES_STATE_KEY: randomBytes(32).toString('hex'),
    ARES_WEB_OAUTH_ISSUER: idp.issuer, ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret, ARES_WEB_OAUTH_USERS: users('alice'),
  }
  let now = Date.now()
  async function gateway(changes: NodeJS.ProcessEnv = {}) {
    const oauth = WebOAuth.fromEnvironment(origin, accounts, { ...env, ...changes })!
    const sessions = new SessionStore({
      ttlMs: 12 * 3600_000, cookieSecure: true, clock: () => now, db,
    })
    const lifecycle = shared ? new GatewayLifecycle() : undefined
    // As behind TLS termination, the public origin is HTTPS and each replica listens on HTTP.
    const config = { ...loadConfig(), publicOrigin: origin, autoLoginUser: undefined, webAssets: undefined }
    const pool = { sleep: async () => null } as unknown as AccountSandboxPool
    const server = createAresClawServer({
      config, pool, storage: new LocalFsStorage(config.dataDir), accounts, oauth, sessions, lifecycle,
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const port = (server.address() as AddressInfo).port
    const url = 'http://127.0.0.1:' + port
    const send = (path: string, cookie = '') => fetch(url + path, {
      redirect: 'manual', method: ['/_ac/logout', '/_ac/api/wake', '/_ac/api/sync'].includes(path) ? 'POST' : 'GET', headers: { cookie },
    })
    return { sessions, send, port, pool }
  }
  const a = await gateway()
  const b = await gateway()
  async function begin() {
    const start = await a.send('/_ac/login')
    assert.equal(start.status, 302)
    const flow = start.headers.getSetCookie()[0]!
    assert.ok(flow.startsWith('__Host-ac-oauth='))
    for (const attr of ['Max-Age=300', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']) {
      assert.ok(flow.includes(attr), `missing ${attr} in ${flow}`)
    }
    const auth = new URL(start.headers.get('location')!)
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256')
    for (const field of ['state', 'nonce']) assert.ok(!flow.includes(auth.searchParams.get(field)!))
    const callback = await fetch(auth, { redirect: 'manual' })
    const back = new URL(callback.headers.get('location')!)
    return { flow: pair(flow), path: back.pathname + back.search }
  }
  async function login() {
    const { path, flow } = await begin()
    const response = await b.send(path, flow)
    assert.equal(response.status, 303)
    const headers = response.headers.getSetCookie()
    assert.ok(headers.some(cookie => cookie.startsWith('__Host-ac-oauth=;') && cookie.includes('Max-Age=0')))
    const cookie = headers.find(cookie => cookie.startsWith('__Host-acaccess='))!
    for (const attr of ['Max-Age=28800', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']) {
      assert.ok(cookie.includes(attr), `missing ${attr} in ${cookie}`)
    }
    assert.ok(!cookie.includes(idp.accessToken))
    assert.equal((await a.send(path, flow)).status, 401)
    return pair(cookie)
  }
  return { a, b, db, env, accounts, users, gateway, idp, begin, login, advance: (ms: number) => { now += ms } }
}

it('publishes a rotation during a cold wake before redirecting to another gateway', async t => {
  const { a, b, idp, login, db } = await setup(t, true)
  idp.expiresIn = 60
  const old = await login()
  idp.expiresIn = 3600
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  a.pool.wake = async (_user, grant) => {
    assert.equal(grant!.expired(), false)
    t.mock.timers.tick(61_000)
    await grant!.accessToken()
    return {} as never
  }
  const res = await a.send('/_ac/api/wake', old)
  assert.equal(res.status, 200)
  assert.equal(res.headers.getSetCookie().length, 1)
  assert.equal((await db!.rows("SELECT 1 FROM ac_oauth_state WHERE kind='rotated'")).length, 1)
  assert.equal((await b.send('/_ac/', old)).status, 200)
  assert.equal(idp.refreshCount, 1)
})

for (const logout of [false, true]) {
  it('handles rotation before a failed wake, concurrent logout=' + logout, async t => {
    const { a, b, idp, login, gateway, advance } = await setup(t, true)
    idp.expiresIn = 60
    const old = await login()
    idp.expiresIn = 3600
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    a.pool.wake = async (_user, grant) => {
      t.mock.timers.tick(61_000)
      await grant!.accessToken()
      if (logout) assert.equal((await b.send('/_ac/logout', old)).status, 303)
      throw Error('workspace-creation-failed')
    }
    const res = await a.send('/_ac/api/wake', old)
    assert.equal(res.status, 500)
    const cookies = res.headers.getSetCookie()
    assert.equal(cookies.length, logout ? 0 : 1)
    advance(61_000)
    const peer = await gateway()
    if (!logout) assert.equal((await peer.send('/_ac/', pair(cookies[0]!))).status, 200)
    else assert.equal(await peer.sessions.getSharedSession(request(old)), undefined)
    assert.equal(idp.refreshCount, 1)
  })
}

it('uses the requesting login for sync and skips peer-revoked grants for background work', async t => {
  const { a, b, login } = await setup(t, true)
  const old = await login()
  const current = await login()
  const first = await a.sessions.getSharedSession(request(old))
  const second = await a.sessions.getSharedSession(request(current))
  assert.ok(first && second && first !== second)
  const grant = a.sessions.dshGrant(second)
  assert.ok(grant)
  a.pool.sync = async (_user, _reason, _id, selected) => {
    assert.equal(selected, grant)
    return null
  }
  assert.equal((await a.send('/_ac/api/sync', current)).status, 200)
  assert.equal((await b.send('/_ac/logout', old)).status, 303)
  assert.equal(await a.sessions.activeGrant('alice'), grant)
  assert.equal(a.sessions.getUserState('alice').activeCount, 1)
  assert.equal((await b.send('/_ac/logout', current)).status, 303)
  assert.equal(await a.sessions.activeGrant('alice'), undefined)
})

async function expiredLogin(t: TestContext, shared = true) {
  const fixture = await setup(t, shared)
  fixture.idp.expiresIn = 0.001
  const cookie = await fixture.login()
  fixture.idp.expiresIn = 3600
  await new Promise(resolve => setTimeout(resolve, 10))
  return { ...fixture, cookie }
}

function refreshCache(t: TestContext, lock: () => Promise<boolean>) {
  const client = RedisClient.fromEnvironment({ ARES_REDIS_URL: 'redis://localhost' })!
  t.mock.method(client, 'command', async ([cmd, key]: string[]) => {
    if (cmd === 'SET' && key!.includes('lock:oauth-refresh:')) return await lock() ? 'OK' : null
    return null
  })
  return new RedisCache(client)
}

for (const withDatabase of [false, true]) {
  it('requires a shared logout acknowledgement, database=' + withDatabase, async t => {
    const { a, b, login } = await setup(t, withDatabase)
    const cookie = await login()
    const client = RedisClient.fromEnvironment({ ARES_REDIS_URL: 'redis://localhost' })!
    let outage = 'SET'
    const values = new Map<string, string>()
    t.mock.method(client, 'command', async ([cmd, key, value]: string[]) => {
      if (cmd === outage) throw Error('Redis circuit open')
      if (cmd === 'SET') { values.set(key!, value!); return 'OK' }
      return values.get(key!) ?? null
    })
    const cache = new RedisCache(client)
    for (const { sessions } of [a, b]) sessions.enableSharedState({ cache })
    assert.equal((await b.send('/_ac/', cookie)).status, 200)
    const logout = await a.send('/_ac/logout', cookie)
    if (withDatabase) {
      assert.equal(logout.status, 303)
    } else {
      assert.equal(logout.status, 503)
      assert.deepEqual(logout.headers.getSetCookie(), [])
      outage = 'GET'
      assert.equal((await b.send('/_ac/', cookie)).status, 503)
      outage = ''
      assert.equal((await a.send('/_ac/logout', cookie)).status, 303)
    }
    assert.equal(await b.sessions.getSharedSession(request(cookie)), undefined)
  })
}

it('shares the OAuth refresh lock across a partial Redis outage', { timeout: 10_000 }, async t => {
  const { a, b, db, cookie, idp } = await expiredLogin(t)
  const unavailable = refreshCache(t, async () => { throw Error('Redis unavailable') })
  const healthy = refreshCache(t, async () => true)
  a.sessions.enableSharedState({ cache: unavailable })
  b.sessions.enableSharedState({ cache: healthy })
  const first = a.sessions.getFromRequest(request(cookie))!.oauth!
  const accessToken = first.accessToken.bind(first)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  t.mock.method(first, 'accessToken', async () => {
    entered.resolve()
    await resume.promise
    return accessToken()
  })
  const pending = a.send('/_ac', cookie)
  await entered.promise
  const locks = () => db!.rows("SELECT token_hash FROM ac_oauth_state WHERE kind='lock'")
  try {
    assert.equal((await locks()).length, 1)
    const released = Promise.withResolvers<void>()
    t.mock.method(healthy, 'releaseLock', async () => released.resolve())
    const other = b.send('/_ac', cookie)
    const same = a.send('/_ac', cookie)
    await released.promise
    assert.equal(idp.refreshCount, 0)
    resume.resolve()
    for (const response of await Promise.all([pending, other, same])) {
      assert.equal(response.status, 303)
      assert.ok(response.headers.getSetCookie()[0]?.startsWith('__Host-acaccess='))
    }
    assert.equal(idp.refreshCount, 1)
    assert.equal((await locks()).length, 0)
  } finally { resume.resolve() }
})

it('waits for a Redis lock owner without taking the database lock or refreshing without it', async t => {
  const { a, b, db, cookie, idp } = await expiredLogin(t)
  const cache = refreshCache(t, async () => false)
  a.sessions.enableSharedState({ cache })
  const rows = t.mock.method(db!, 'rows')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let reads = 0
  t.mock.method(cache, 'getString', async (key: string) => {
    if (key.startsWith('oauth:rot:') && ++reads === 2) t.mock.timers.tick(8100)
    return null
  })
  const response = await a.send('/_ac', cookie)
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('retry-after'), '1')
  assert.deepEqual(response.headers.getSetCookie(), [])
  assert.ok(!rows.mock.calls.some(call => call.arguments[0].includes("'lock'")))
  assert.equal(idp.refreshCount, 0)
  assert.equal((await b.send('/_ac', cookie)).status, 303)
  assert.equal(idp.refreshCount, 1)
})

it('preserves the login on the proxy when Redis is unavailable without a shared database', async t => {
  const { a, idp, cookie } = await expiredLogin(t, false)
  a.sessions.enableSharedState({ cache: refreshCache(t, async () => { throw Error('offline') }) })
  const response = await a.send('/api/session/list', cookie)
  assert.equal(response.status, 503)
  assert.deepEqual(response.headers.getSetCookie(), [])
  assert.equal(idp.refreshCount, 0)
  a.sessions.enableSharedState({ cache: refreshCache(t, async () => true) })
  assert.equal((await a.send('/_ac', cookie)).status, 303)
  assert.equal(idp.refreshCount, 1)
})

it('accepts a PKCE callback on another gateway and restores the mapped login with an 8 h deadline', async t => {
  const { a, b, idp, begin, login, gateway, users, advance } = await setup(t)
  const { path, flow } = await begin()
  assert.equal((await b.send(path, corrupt(flow))).status, 401)
  assert.equal((await b.send(path, flow + '; ' + flow)).status, 401)
  assert.equal((await b.send(path + '&state=duplicate', flow)).status, 401)
  idp.nextNonce = 'wrong'
  assert.equal((await b.send(path, flow)).status, 401)
  const cookie = await login()
  const session = a.sessions.getFromRequest(request(cookie))!
  assert.equal(session.user, 'alice')
  assert.equal(await session.oauth?.accessToken(), idp.accessToken)
  assert.ok(!JSON.stringify(session).includes(idp.accessToken))
  assert.equal(b.sessions.getFromRequest(request(cookie))?.epoch, session.epoch)
  assert.equal(a.sessions.getFromRequest(request(cookie))?.oauth, session.oauth)
  for (const invalid of [corrupt(cookie), cookie + '; ' + cookie, '__Host-acaccess=' + session.token,
    flow.replace('__Host-ac-oauth=', '__Host-acaccess=')]) {
    assert.equal(a.sessions.getFromRequest(request(invalid)), undefined)
  }
  for (const changes of [
    { ARES_STATE_KEY: '1'.repeat(64) }, { ARES_WEB_OAUTH_CLIENT_ID: 'other' }, { ARES_WEB_OAUTH_USERS: users('bob') },
  ]) assert.equal((await gateway(changes)).sessions.getFromRequest(request(cookie)), undefined)
  advance(8 * 3600_000)
  assert.equal(a.sessions.getFromRequest(request(cookie)), undefined)
  assert.equal((await gateway()).sessions.getFromRequest(request(cookie)), undefined)
})

it('coalesces refresh across stateless replicas, rotates credentials and propagates logout everywhere', async t => {
  const { a, b, idp, login, gateway, advance } = await setup(t, true)
  idp.expiresIn = 0.001
  const old = await login()
  const original = a.sessions.getFromRequest(request(old))!
  advance(3600_000)
  idp.expiresIn = 3600
  await new Promise(resolve => setTimeout(resolve, 10))
  const responses = await Promise.all([a.send('/_ac', old), b.send('/_ac', old)])
  assert.equal(idp.refreshCount, 1)
  for (const response of responses) {
    assert.equal(response.status, 303)
    const rotated = response.headers.getSetCookie()[0]!
    assert.match(rotated, /Max-Age=25200;/)
    assert.ok(!rotated.includes(idp.accessToken))
    assert.notEqual(pair(rotated), old)
  }
  const cookie = pair(responses[0]!.headers.getSetCookie()[0]!)
  const c = await gateway()
  const restored = c.sessions.getFromRequest(request(cookie))!
  assert.equal(restored.expiresAt, original.expiresAt)
  assert.equal(await restored.oauth!.accessToken(), idp.accessToken)
  assert.equal(idp.refreshCount, 1)
  assert.deepEqual((await c.send('/_ac', cookie)).headers.getSetCookie(), [])
  assert.match((await b.send('/_ac/logout', cookie)).headers.getSetCookie()[0]!, /Max-Age=0;/)
  // Logout on replica B is immediately respected by BOTH replica A and replica C via shared state.
  assert.equal(await a.sessions.getSharedSession(request(cookie)), undefined)
  assert.equal(await c.sessions.getSharedSession(request(cookie)), undefined)
  assert.equal((await c.send('/_ac/api/state', cookie)).status, 401)
})

it('can use the rotated single-use refresh token on a newly started gateway', async t => {
  const { a, idp, login, gateway } = await setup(t)
  idp.expiresIn = 0.001
  const initial = await login()
  await new Promise(resolve => setTimeout(resolve, 10))
  const refreshed = await a.send('/_ac', initial)
  assert.equal(refreshed.status, 303)
  const cookie = pair(refreshed.headers.getSetCookie()[0]!)
  idp.expiresIn = 3600
  const restarted = await gateway()
  await new Promise(resolve => setTimeout(resolve, 10))
  const renewed = await restarted.send('/_ac', cookie)
  assert.equal(renewed.status, 303)
  assert.equal(idp.refreshCount, 2)
  const current = pair(renewed.headers.getSetCookie()[0]!)
  const restored = a.sessions.getFromRequest(request(current))!
  assert.equal(await restored.oauth!.accessToken(), idp.accessToken)
  assert.equal(idp.refreshCount, 2)
})

it('fails closed on insecure or incomplete multi-gateway OAuth configuration', async t => {
  const { accounts, env } = await setup(t)
  assert.throws(() => WebOAuth.fromEnvironment('http://localhost', accounts, env), /HTTPS/)
  assert.throws(() => WebOAuth.fromEnvironment(origin, accounts, { ...env, ARES_STATE_KEY: '' }), /ARES_STATE_KEY/)
  assert.throws(() => WebOAuth.fromEnvironment(origin, accounts, { ...env, ARES_STATE_KEY: 'bad' }), /ARES_STATE_KEY/)
  const oauth = WebOAuth.fromEnvironment(origin, accounts, env)!
  const insecure = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  assert.throws(() => insecure.useWebOAuth(oauth), /Incompatible/)
})
