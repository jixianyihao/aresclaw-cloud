import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { openDatabase } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { loadConfig } from '../src/config.js'
import { authenticateDsh } from '../src/proxy/dsh-client.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import type { SandboxRuntime } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { startMockOidc } from './fixtures/mock-oidc.js'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function setup(t: TestContext) {
  const idp = await startMockOidc()
  t.after(() => idp.close())
  idp.subject = 'opaque-subject'
  const calls: { path: string; cookie?: string }[] = []
  let rejectProbe = false
  let bindings = 0
  const plugin = createServer((req, res) => {
    const path = req.url!
    calls.push({ path, cookie: req.headers.cookie })
    if (path === '/?token=launch') {
      if (req.headers.cookie !== 'w3-sso=' + idp.accessToken) return res.writeHead(403).end()
      res.writeHead(303, { 'set-cookie': [
        'dsh-auth-mock=' + ++bindings + '; Path=/; HttpOnly',
        'w3-sso=' + idp.accessToken + '; Path=/',
        'W3-SSO=; Max-Age=0',
      ], location: '/' }).end()
      return
    }
    if (path === '/api/session/list' && rejectProbe) {
      rejectProbe = false
      return res.writeHead(401).end()
    }
    const value = { workspace: { workspaceId: 'ws', title: '我的云空间' }, items: [], accepted: true }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, value } }))
  })
  plugin.on('upgrade', (req, socket) => {
    calls.push({ path: req.url!, cookie: req.headers.cookie })
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  const serviceUrl = await listen(t, plugin)
  const dir = await mkdtemp(join(tmpdir(), 'ac-oidc-'))
  const accounts = new AccountStore()
  accounts.add('demo1', '0'.repeat(64))
  const sessions = new SessionStore({ ttlMs: 3600000, cookieSecure: false })
  const storage = new LocalFsStorage(dir)
  const runtime: SandboxRuntime = {
    provider: 'cubesandbox',
    async create(user) {
      return { id: 'cube', cubeSandboxId: 'cube', provider: 'cubesandbox', user, serviceUrl, serviceToken: 'local',
        workDir: '/workspace/project', dshHome: '/dsh', createdAt: Date.now(), renewedAt: Date.now() }
    },
    control: {
      async startDshAndWait() { return { launchPath: '/?token=launch', dshPid: 1 } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'empty', workEntries: 0, dshEntries: 0 } },
      async exportArchive() { return zstdCompressSync(Buffer.alloc(1024)) },
      async importArchive() {},
    },
    async destroy() {}, async pause() { return true },
    async connect() { return { connect: 1 } }, async extend() { return true },
  }
  const db = await openDatabase(join(dir, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  await sandboxes.setPolicy('demo1', { ...policyForMode('pause'), backupEnabled: false }, 0)
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const pool = new AccountSandboxPool({
    sandboxes,
    runtime, storage, getUserSessionState: user => sessions.getUserState(user),
    activeGrant: user => sessions.activeGrant(user), idleTimeoutMs: 60000, syncIntervalMs: 0, renewIntervalMs: 60000,
  })
  const config = { ...loadConfig(), autoLoginUser: 'demo1', publicOrigin: 'http://127.0.0.1:14318', webAssets: undefined }
  const env = {
    ARES_WEB_OAUTH_ISSUER: idp.issuer, ARES_WEB_OAUTH_CLIENT_ID: idp.clientId, ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USERS: JSON.stringify([{ issuer: idp.issuer, sub: idp.subject, user: 'demo1' }]),
  }
  const oauth = WebOAuth.fromEnvironment(config.publicOrigin, accounts, env)
  const origin = await listen(t, createAresClawServer({ accounts, config, storage, pool, sessions, oauth }))
  const send = (path: string, cookie = '', method = 'GET') =>
    fetch(origin + path, { method, headers: { cookie }, redirect: 'manual' })
  const begin = async (loginPath = '/_ac/login') => {
    const start = await send(loginPath)
    assert.equal(start.status, 302)
    const browser = start.headers.getSetCookie()[0]!.split(';')[0]!
    const redirect = await fetch(start.headers.get('location')!, { redirect: 'manual' })
    const back = new URL(redirect.headers.get('location')!)
    assert.equal(back.origin, config.publicOrigin)
    assert.equal(back.pathname, '/_ac/oauth/callback')
    return { browser, path: back.pathname + back.search }
  }
  const login = async () => {
    const { browser, path } = await begin()
    const done = await send(path, browser)
    assert.equal(done.status, 303)
    assert.equal(done.headers.get('location'), '/_ac/')
    assert.equal(JSON.stringify([...done.headers]).includes(idp.accessToken), false)
    assert.equal((await send(path, browser)).status, 401)
    return done.headers.getSetCookie().find(c => c.startsWith('acaccess='))!.split(';')[0]!
  }
  return { idp, pool, origin, calls, begin, login, send, accounts, env, sessions, runtime,
    expireDsh: () => { rejectProbe = true } }
}

it('restores only the sandbox selected before OAuth and still checks ownership after login', async t => {
  const { begin, send, calls } = await setup(t)
  const page = await send('/w/ws-original/')
  assert.equal(page.status, 303)
  assert.equal(page.headers.get('location'), '/_ac/login?sandbox_id=ws-original')
  const { browser, path } = await begin(page.headers.get('location')! + '&returnTo=https://other.invalid/')
  const done = await send(path + '&sandbox_id=sb-changed', browser)
  assert.equal(done.status, 303)
  assert.equal(done.headers.get('location'), '/_ac/?sandbox_id=ws-original')
  const cookie = done.headers.getSetCookie().find(c => c.startsWith('acaccess='))!.split(';')[0]!
  assert.equal((await send(done.headers.get('location')!, cookie)).status, 404)
  assert.equal((await send('/_ac/login?sandbox_id=//other.invalid/')).status, 400)
  assert.equal(calls.length, 0)
})

it('web OAuth binds w3-sso only at DSH login and keeps browser sessions separate on a shared VM', async t => {
  const { idp, calls, origin, login, send, pool } = await setup(t)
  const first = await login()
  assert.equal(calls.length, 0)
  const wake = () => send('/_ac/api/wake', first + '; w3-sso=browser-forgery', 'POST')
  assert.equal((await wake()).status, 200)
  assert.deepEqual(calls, [
    { path: '/?token=launch', cookie: 'w3-sso=' + idp.accessToken },
    { path: '/api/workspace/create', cookie: 'dsh-auth-mock=1' },
  ])
  assert.equal((await wake()).status, 200)
  assert.equal((await send('/api/session/prompt', first, 'POST')).status, 200)
  const ws = request(origin + '/api/remote.mux', { headers: { cookie: first, connection: 'Upgrade', upgrade: 'websocket' } })
  ws.end()
  const [, socket] = await once(ws, 'upgrade')
  socket.destroy()
  assert.deepEqual(calls.slice(2).map(c => c.cookie), ['dsh-auth-mock=1', 'dsh-auth-mock=1'])
  const second = await login()
  assert.equal((await send('/api/session/list', second, 'POST')).status, 200)
  assert.equal(calls.at(-2)?.cookie, 'w3-sso=' + idp.accessToken)
  assert.equal(calls.at(-1)?.cookie, 'dsh-auth-mock=2')
  await send('/api/session/list', first, 'POST')
  assert.equal(calls.at(-1)?.cookie, 'dsh-auth-mock=1')
  assert.equal(JSON.stringify(pool.getEvents('demo1')).includes(idp.accessToken), false)
  await send('/_ac/logout', first, 'POST')
  assert.equal((await send('/_ac/api/state', first)).status, 401)
})

it('refreshes a short-lived grant once and reauthenticates only if a paused DSH lost its session', async t => {
  const { idp, login, calls, send, expireDsh } = await setup(t)
  idp.expiresIn = 0.1
  const cookie = await login()
  const original = idp.accessToken
  idp.expiresIn = 3600
  await new Promise(resolve => setTimeout(resolve, 130))
  const act = (action: string) => send('/_ac/api/' + action, cookie, 'POST')
  const wakes = await Promise.all([act('wake'), act('wake')])
  assert.deepEqual(wakes.map(w => w.status), [200, 200])
  assert.equal(idp.refreshCount, 1)
  assert.notEqual(idp.accessToken, original)
  assert.equal(calls[0]!.cookie, 'w3-sso=' + idp.accessToken)
  assert.equal((await act('sleep')).status, 200)
  assert.equal((await act('wake')).status, 200)
  assert.equal(calls.at(-1)?.cookie, 'dsh-auth-mock=1')
  assert.equal(calls.filter(c => c.path.startsWith('/?token')).length, 1)
  await act('sleep')
  expireDsh()
  assert.equal((await act('wake')).status, 200)
  assert.deepEqual(calls.slice(-2).map(c => c.cookie), ['w3-sso=' + idp.accessToken, 'dsh-auth-mock=2'])
})

it('drops a rejected DSH cookie and rebinds at the next wake without replaying an RPC', async t => {
  const { idp, login, calls, send, expireDsh } = await setup(t)
  const cookie = await login()
  await send('/_ac/api/wake', cookie, 'POST')
  expireDsh()
  assert.equal((await send('/api/session/list', cookie, 'POST')).status, 401)
  assert.equal(calls.filter(c => c.path === '/api/session/list').length, 1)
  assert.equal((await send('/_ac/api/wake', cookie, 'POST')).status, 200)
  assert.equal(calls.at(-1)?.cookie, 'w3-sso=' + idp.accessToken)
  assert.equal((await send('/api/session/list', cookie, 'POST')).status, 200)
  assert.equal(calls.at(-1)?.cookie, 'dsh-auth-mock=2')
})

it('rejects invalid callbacks, alternate login paths, unmapped identities and unsafe cookie values', async t => {
  const { idp, begin, send, calls, env, accounts, sessions, runtime, pool } = await setup(t)
  assert.equal(WebOAuth.fromEnvironment(undefined, accounts, {}), undefined)
  assert.equal((await send('/_ac/login', '', 'POST')).status, 405)
  assert.equal((await send('/_ac/api/state')).status, 401)
  const { path, browser } = await begin()
  assert.equal((await send(path)).status, 401)
  assert.equal((await send(path + '&state=duplicate', browser)).status, 401)
  idp.nextNonce = 'wrong'
  assert.equal((await send(path, browser)).status, 401)
  const other = await begin()
  idp.nextSubject = 'demo1'
  assert.equal((await send(other.path, other.browser)).status, 401)
  assert.throws(() => WebOAuth.fromEnvironment('http://localhost', accounts,
    { ...env, ARES_WEB_OAUTH_ISSUER: 'https://unrelated.invalid' }), /mapping/)
  assert.deepEqual(sessions.listActiveUsers(), [])
  const handle = await runtime.create('demo1', {})
  await assert.rejects(authenticateDsh(handle, '/?token=launch', 'bad; other=1'), /Invalid DSH SSO/)
  assert.equal(calls.length, 0)
  const rejected = { user: 'demo1', expired: () => false, accessToken: async () => 'invalid-access-token' }
  await assert.rejects(pool.wake('demo1', rejected), /HTTP 403/)
  assert.equal(pool.getActive('demo1', rejected), null)
  assert.equal(calls.length, 1)
  assert.equal(JSON.stringify(pool.getEvents('demo1')).includes('invalid-access-token'), false)
})

it('maps enterprise OIDC users dynamically by verified ID token claim without a static user table', async t => {
  const idp = await startMockOidc()
  t.after(() => idp.close())
  idp.subject = 'oidc-uid-999'
  idp.claims = { email: 'w0012@corp.example' }

  const accounts = new AccountStore()
  accounts.add('static_override', '0'.repeat(64))
  const baseEnv = {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USER_CLAIM: 'email',
    ARES_WEB_OAUTH_USERS: JSON.stringify([{ issuer: idp.issuer, sub: 'override-sub', user: 'static_override' }]),
  }
  assert.throws(() => WebOAuth.fromEnvironment('http://127.0.0.1:14318', accounts, {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
  }), /USERS\|USER_CLAIM/)

  const dir = await mkdtemp(join(tmpdir(), 'ac-oidc-dyn-'))
  const sessions = new SessionStore({ ttlMs: 3600000, cookieSecure: false })
  const storage = new LocalFsStorage(dir)
  const runtime: SandboxRuntime = {
    provider: 'cubesandbox',
    async create(user) {
      return { id: 'vm', provider: 'cubesandbox', user, serviceUrl: 'http://127.0.0.1:9', serviceToken: 't',
        workDir: '/workspace/project', dshHome: '/dsh', createdAt: Date.now(), renewedAt: Date.now() }
    },
    control: {
      async startDshAndWait() { return { launchPath: '/?token=launch', dshPid: 1 } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'empty', workEntries: 0, dshEntries: 0 } },
      async exportArchive() { return zstdCompressSync(Buffer.alloc(1024)) },
      async importArchive() {},
    },
    async destroy() {}, async extend() { return true },
  }
  const db = await openDatabase(join(dir, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const pool = new AccountSandboxPool({
    sandboxes,
    runtime, storage, getUserSessionState: u => sessions.getUserState(u),
    idleTimeoutMs: 60000, syncIntervalMs: 0, renewIntervalMs: 60000,
  })
  const config = { ...loadConfig(), publicOrigin: 'http://127.0.0.1:14318', webAssets: undefined }
  const oauth = WebOAuth.fromEnvironment(config.publicOrigin, accounts, baseEnv)!
  assert.equal(oauth.isAccountAllowed('w0012'), true)
  assert.equal(oauth.isAccountAllowed('bad user!'), false)
  assert.equal(oauth.isAccountAllowed('static_override'), true)

  const origin = await listen(t, createAresClawServer({ accounts, config, storage, pool, sessions, oauth }))
  const runFlow = async () => {
    const start = await fetch(origin + '/_ac/login', { redirect: 'manual' })
    const flowCookie = start.headers.getSetCookie()[0]!.split(';')[0]!
    const idpResp = await fetch(start.headers.get('location')!, { redirect: 'manual' })
    const back = new URL(idpResp.headers.get('location')!)
    return fetch(origin + back.pathname + back.search, { headers: { cookie: flowCookie }, redirect: 'manual' })
  }

  // Dynamic corporate user logs in without being listed in static AccountStore.
  const ok = await runFlow()
  assert.equal(ok.status, 303)
  const accessCookie = ok.headers.getSetCookie().find(c => c.startsWith('acaccess='))!.split(';')[0]!
  const state = await (await fetch(origin + '/_ac/api/state', { headers: { cookie: accessCookie } })).json() as { user: string }
  assert.equal(state.user, 'w0012')

  // Reject unsafe characters in claim value.
  idp.claims = { email: '../bad@corp.example' }
  assert.equal((await runFlow()).status, 401)

  // Static mapping still takes precedence when configured.
  idp.subject = 'override-sub'
  idp.claims = { email: 'w0099@corp.example' }
  const over = await runFlow()
  assert.equal(over.status, 303)
  const overCookie = over.headers.getSetCookie().find(c => c.startsWith('acaccess='))!.split(';')[0]!
  const overState = await (await fetch(origin + '/_ac/api/state', { headers: { cookie: overCookie } })).json() as { user: string }
  assert.equal(overState.user, 'static_override')
})
