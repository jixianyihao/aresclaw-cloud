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
const corrupt = (cookie: string) => cookie.slice(0, -2) + (cookie.at(-2) === 'a' ? 'b' : 'a') + cookie.at(-1)

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-oauth-ha-'))
  const db = await openDatabase(dir)
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const idp = await startMockOidc()
  t.after(() => idp.close())
  const accounts = new AccountStore()
  accounts.addPlaintextForDev('alice', 'pass-alice')
  accounts.addPlaintextForDev('bob', 'pass-bob')
  const users = (user: string) => JSON.stringify([{ issuer: idp.issuer, sub: idp.subject, user }])
  const env = {
    ARES_MULTI_REPLICA: '1', ARES_STATE_KEY: randomBytes(32).toString('hex'),
    ARES_WEB_OAUTH_ISSUER: idp.issuer, ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret, ARES_WEB_OAUTH_USERS: users('alice'),
  }
  let offset = 0
  async function gateway(changes: NodeJS.ProcessEnv = {}) {
    const oauth = WebOAuth.fromEnvironment(origin, accounts, { ...env, ...changes })!
    const sessions = new SessionStore({
      ttlMs: 12 * 3600_000, cookieSecure: true, clock: () => Date.now() + offset, db,
    })
    const lifecycle = new GatewayLifecycle()
    const config = { ...loadConfig(), publicOrigin: origin, autoLoginUser: undefined }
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
      redirect: 'manual',
      method: ['/_ac/logout', '/_ac/api/wake', '/_ac/api/sync'].includes(path) ? 'POST' : 'GET',
      headers: { cookie },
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
    const sid = pair(cookie).split('=')[1]!
    assert.match(sid, /^[a-f0-9]{64}$/)
    assert.ok(!cookie.includes(idp.accessToken))
    assert.equal((await a.send(path, flow)).status, 401)
    return pair(cookie)
  }
  return { a, b, db, env, accounts, users, gateway, idp, begin, login, advance: (ms: number) => { offset += ms } }
}

it('accepts a PKCE callback on another gateway and restores server-side sessions with an 8h deadline', async t => {
  const { a, b, idp, begin, login, gateway, users, advance } = await setup(t)
  const { path, flow } = await begin()
  assert.equal((await b.send(path, corrupt(flow))).status, 401)
  assert.equal((await b.send(path, flow + '; ' + flow)).status, 401)
  assert.equal((await b.send(path + '&state=duplicate', flow)).status, 401)
  idp.nextNonce = 'wrong'
  assert.equal((await b.send(path, flow)).status, 401)

  const cookie = await login()
  const sessionA = await a.sessions.getSharedSession(request(cookie))
  const sessionB = await b.sessions.getSharedSession(request(cookie))
  assert.ok(sessionA && sessionB)
  assert.equal(sessionA.user, 'alice')
  assert.equal(sessionB.user, 'alice')
  assert.equal(await sessionA.oauth?.accessToken(), idp.accessToken)
  assert.equal(await sessionB.oauth?.accessToken(), idp.accessToken)

  for (const invalid of [corrupt(cookie), cookie + '; ' + cookie, '__Host-acaccess=not-hex']) {
    assert.equal(await a.sessions.getSharedSession(request(invalid)), undefined)
  }
  for (const changes of [
    { ARES_STATE_KEY: '1'.repeat(64) }, { ARES_WEB_OAUTH_CLIENT_ID: 'other' }, { ARES_WEB_OAUTH_USERS: users('bob') },
  ]) {
    assert.equal(await (await gateway(changes)).sessions.getSharedSession(request(cookie)), undefined)
  }

  advance(8 * 3600_000 + 1)
  assert.equal(await a.sessions.getSharedSession(request(cookie)), undefined)
  assert.equal(await (await gateway()).sessions.getSharedSession(request(cookie)), undefined)
})

it('coalesces OAuth refresh across replicas in place without cookie rotation and propagates logout globally', async t => {
  const { a, b, idp, login, gateway, advance } = await setup(t)
  idp.expiresIn = 0.001
  const cookie = await login()
  idp.expiresIn = 3600
  await new Promise(resolve => setTimeout(resolve, 15))

  const responses = await Promise.all([a.send('/_ac', cookie), b.send('/_ac', cookie)])
  assert.equal(idp.refreshCount, 1)
  for (const response of responses) {
    assert.equal(response.status, 303)
    // Server-side session refreshes in place: browser sid cookie stays unchanged.
    assert.deepEqual(response.headers.getSetCookie(), [])
  }

  const c = await gateway()
  const restored = await c.sessions.getSharedSession(request(cookie))
  assert.ok(restored)
  assert.equal(await restored.oauth!.accessToken(), idp.accessToken)
  assert.equal(idp.refreshCount, 1)

  const logout = await b.send('/_ac/logout', cookie)
  assert.equal(logout.status, 303)
  assert.match(logout.headers.getSetCookie()[0]!, /Max-Age=0;/)
  assert.equal(await a.sessions.getSharedSession(request(cookie)), undefined)
  assert.equal(await c.sessions.getSharedSession(request(cookie)), undefined)
  assert.equal((await c.send('/_ac/api/state', cookie)).status, 401)
})

it('handles refresh during a cold wake and skips revoked grants for sync', async t => {
  const { a, b, idp, login, advance } = await setup(t)
  idp.expiresIn = 60
  const cookie = await login()
  idp.expiresIn = 3600
  a.pool.wake = async (_user, grant) => {
    assert.equal(grant!.expired(), false)
    advance(61_000)
    assert.equal(grant!.expired(), true)
    await grant!.accessToken()
    return {} as never
  }
  assert.equal((await a.send('/_ac/api/wake', cookie)).status, 200)
  assert.equal(idp.refreshCount, 1)
  // Another replica immediately reads the refreshed token from ac_web_sessions.
  assert.equal((await b.send('/_ac/', cookie)).status, 200)
  assert.equal(idp.refreshCount, 1)

  const second = await login()
  const s2 = await a.sessions.getSharedSession(request(second))
  const grant2 = a.sessions.dshGrant(s2!)
  a.pool.sync = async (_u, _r, _id, selected) => {
    assert.equal(selected, grant2)
    return null
  }
  assert.equal((await a.send('/_ac/api/sync', second)).status, 200)
  assert.equal((await b.send('/_ac/logout', cookie)).status, 303)
  assert.equal((await b.send('/_ac/logout', second)).status, 303)
  assert.equal(await a.sessions.getSharedSession(request(second)), undefined)
})

it('falls back to DB session lock during a partial Redis outage and refreshes once', async t => {
  const { a, b, idp, login, advance } = await setup(t)
  idp.expiresIn = 0.001
  const cookie = await login()
  idp.expiresIn = 3600
  await new Promise(resolve => setTimeout(resolve, 15))

  const makeCache = (failLock: boolean) => {
    const client = RedisClient.fromEnvironment({ ARES_REDIS_URL: 'redis://localhost' })!
    t.mock.method(client, 'command', async ([cmd, key]: string[]) => {
      if (cmd === 'SET' && key!.includes('lock:oauth:')) {
        if (failLock) throw Error('Redis unavailable')
        return 'OK'
      }
      return null
    })
    return new RedisCache(client)
  }
  a.sessions.enableSharedState({ cache: makeCache(true) })
  b.sessions.enableSharedState({ cache: makeCache(false) })

  const results = await Promise.all([a.send('/_ac', cookie), b.send('/_ac', cookie)])
  assert.deepEqual(results.map(r => r.status), [303, 303])
  assert.equal(idp.refreshCount, 1)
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
