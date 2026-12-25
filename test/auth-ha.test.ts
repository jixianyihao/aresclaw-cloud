import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Database } from '../src/agent/db.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayFleet } from '../src/server/fleet.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { startMockOidc } from './fixtures/mock-oidc.js'

const origin = 'https://gateway.example'
const request = (cookie: string) => ({ headers: { cookie } }) as IncomingMessage
const pair = (cookie: string) => cookie.split(';')[0]!
const corrupt = (cookie: string) => cookie.slice(0, -2) + (cookie.at(-2) === 'A' ? 'B' : 'A') + cookie.at(-1)

async function setup(t: TestContext, routed = false) {
  const idp = await startMockOidc()
  t.after(() => idp.close())
  const accounts = new AccountStore()
  accounts.add('alice', 'a'.repeat(64))
  accounts.add('bob', 'b'.repeat(64))
  const users = (user: string) => JSON.stringify([{ issuer: idp.issuer, sub: idp.subject, user }])
  const env = {
    ARES_GATEWAY_HEADLESS: 'gateway.internal', ARES_STATE_KEY: randomBytes(32).toString('hex'),
    ARES_WEB_OAUTH_ISSUER: idp.issuer, ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret, ARES_WEB_OAUTH_USERS: users('alice'),
  }
  let now = Date.now()
  async function gateway(changes: NodeJS.ProcessEnv = {}, ownerPort?: number) {
    const oauth = WebOAuth.fromEnvironment(origin, accounts, { ...env, ...changes })!
    const sessions = new SessionStore({
      ttlMs: 12 * 3600_000, cookieSecure: true, clock: () => now,
    })
    const db = {
      async rows(sql: string, user: string) {
        assert.match(sql, /FROM workspaces/)
        assert.equal(user, 'alice')
        return [{ owner_sub: user, upstream_host: '127.0.0.1', holder: 'lease', lease_holder: 'lease', remaining: 60_000 }]
      },
    } as unknown as Database
    const fleet = ownerPort === undefined ? undefined : new GatewayFleet(db, {
      ip: ownerPort ? '127.0.0.2' : '127.0.0.1', port: ownerPort, service: env.ARES_GATEWAY_HEADLESS,
      key: env.ARES_STATE_KEY, origin: new URL(origin), tls: false,
    }, async () => ['127.0.0.1'])
    // As behind TLS termination, the public origin is HTTPS and each replica listens on HTTP.
    const config = { ...loadConfig(), publicOrigin: origin, autoLoginUser: undefined, webAssets: undefined }
    const pool = { sleep: async () => null } as unknown as AccountSandboxPool
    const server = createAresClawServer({
      config, pool, storage: new LocalFsStorage(config.dataDir), accounts, oauth, sessions, fleet,
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const port = (server.address() as AddressInfo).port
    const url = 'http://127.0.0.1:' + port
    const send = (path: string, cookie = '') => fetch(url + path, {
      redirect: 'manual', method: path === '/_ac/logout' ? 'POST' : 'GET', headers: { cookie },
    })
    return { sessions, send, port }
  }
  const a = await gateway({}, routed ? 0 : undefined)
  const b = await gateway({}, routed ? a.port : undefined)
  async function begin() {
    const start = await a.send('/_ac/login')
    assert.equal(start.status, 302)
    const flow = start.headers.getSetCookie()[0]!
    assert.match(flow, /^__Host-ac-oauth=.*HttpOnly.*SameSite=Lax.*Max-Age=300.*Secure/)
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
    assert.match(cookie, /Max-Age=28800; Path=\/; HttpOnly; SameSite=Lax; Secure/)
    assert.ok(!cookie.includes(idp.accessToken))
    assert.equal((await a.send(path, flow)).status, 401)
    return pair(cookie)
  }
  return { a, b, env, accounts, users, gateway, idp, begin, login, advance: (ms: number) => { now += ms } }
}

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

it('coalesces refresh at the owner, rotates the browser credentials and preserves the absolute deadline', async t => {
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
  assert.equal(a.sessions.getFromRequest(request(cookie)), undefined)
  assert.match((await c.send('/_ac/logout', cookie)).headers.getSetCookie()[0]!, /Max-Age=0;/)
  assert.equal(c.sessions.getFromRequest(request(cookie)), undefined)
  assert.equal(c.sessions.getFromRequest(request(old)), undefined)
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
