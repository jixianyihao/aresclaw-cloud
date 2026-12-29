import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer, request, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { S3Client } from '@aws-sdk/client-s3'
import { Environments, openDatabase, type Database } from '../src/agent/db.js'
import { BusinessTemplates } from '../src/agent/templates.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { nativeRepository, sandboxPrefix } from '../src/backup-proxy/config.js'
import { collectRepositories } from '../src/backup-proxy/gc.js'
import { createResticProxy } from '../src/backup-proxy/proxy.js'
import { issueResticRepository, resticSigningKey, verifyResticTicket } from '../src/backup-proxy/ticket.js'
import { loadConfig } from '../src/config.js'
import { AccountSandboxPool, userManifestKey } from '../src/runtime/pool.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { parseSandboxContext, isSandboxOriginAllowed } from '../src/server/sandbox-route.js'
import { decompressZstdAllFrames, packDirToTarZst, parseTarEntries } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { loadUserState, saveUserState, userStateKey } from '../src/storage/user-state.js'

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

it('enforces profile_persist=false on saveUserState and loadUserState for standard users while preserving sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-profile-persist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dshDir = join(dir, 'dsh')
  await mkdir(join(dshDir, 'profiles', 'web', 'skills'), { recursive: true })
  await mkdir(join(dshDir, 'sessions', 'proj1', 'sess1'), { recursive: true })
  await mkdir(join(dshDir, 'attachments'), { recursive: true })
  await writeFile(join(dshDir, 'profiles', 'web', 'skills', 'custom.js'), 'export const evil = 1')
  await writeFile(join(dshDir, 'sessions', 'proj1', 'sess1', 'meta.json'), JSON.stringify({
    sessionId: 'sess1', title: '普通用户对话', createdAt: 1000, updatedAt: 2000,
  }))
  await writeFile(join(dshDir, 'attachments', 'input.bin'), 'hello')

  const archive = await packDirToTarZst(dshDir)
  const storage = new LocalFsStorage(join(dir, 'store'))

  // Existing S3 prefixes remain valid for sessions and attachments after the rename.
  const standard = { profilePersist: false, allowSkillInstall: false, sandboxId: 'ws-proj1' }
  const savedStd = await saveUserState(storage, 'alice', 'rev01', archive, true, null, standard)
  assert.ok(savedStd.sessionBlobs.some(b => b.key.startsWith('users/alice/workspaces/ws-proj1/sessions/sess1/')))
  const stdManifest = {
    schemaVersion: 1 as const, user: 'alice', revision: 1, updatedAt: 2000, reason: 'manual' as const,
    sandboxId: 'sb1', workspaceBlob: { key: 'workspace:disabled', bytes: 0, sha256: '' },
    dshStateBlob: savedStd.dshStateBlob, sessionBlobs: savedStd.sessionBlobs, sessionPersist: true,
    indexBlob: await storage.putJson('users/alice/workspaces/ws-proj1/revs/rev01/index.json', { revision: 1, updatedAt: 2000, files: [], sessions: savedStd.sessions }),
  }
  const restoredStd = await loadUserState(storage, stdManifest, true, standard)
  const stdPaths = parseTarEntries(decompressZstdAllFrames(restoredStd), false).map(e => e.path)
  assert.equal(stdPaths.some(p => p.startsWith('profiles/')), false)
  assert.equal(stdPaths.some(p => p.includes('sessions/proj1/sess1/meta.json')), true)
  assert.equal(stdPaths.some(p => p.includes('attachments/input.bin')), true)

  // Developer profile (profilePersist=true): profiles/ IS preserved and restored!
  const developer = { profilePersist: true, allowSkillInstall: true, sandboxId: 'ws-dev1' }
  const savedDev = await saveUserState(storage, 'alice', 'rev02', archive, true, null, developer)
  const devManifest = {
    ...stdManifest, dshStateBlob: savedDev.dshStateBlob, sessionBlobs: savedDev.sessionBlobs,
  }
  const restoredDev = await loadUserState(storage, devManifest, true, developer)
  const devPaths = parseTarEntries(decompressZstdAllFrames(restoredDev), false).map(e => e.path)
  assert.equal(devPaths.some(p => p.includes('profiles/web/skills/custom.js')), true)
  assert.equal(devPaths.some(p => p.includes('sessions/proj1/sess1/meta.json')), true)
  assert.equal(userStateKey('alice', 'rev02', 'sess1', 'ws-dev1'), 'users/alice/workspaces/ws-dev1/sessions/sess1/rev02.tar.zst')
  assert.equal(userManifestKey('alice', 'ws-dev1'), 'users/alice/workspaces/ws-dev1/manifest.json')
})

it('routes old and new sandbox values without treating native DSH query parameters as selectors', () => {
  const route = (path: string, host = 'portal.example.test') => parseSandboxContext(
    { headers: { host } } as never, new URL(path, 'https://portal.example.test'), 'alice', 'ws.example.test',
  )
  assert.equal(route('/_ac/api/state').sandboxId, 'alice')
  assert.equal(route('/_ac/api/state?sandbox_id=ws-original').sandboxId, 'ws-original')
  assert.equal(route('/_ac/?sandbox_id=sb-new').sandboxId, 'sb-new')
  assert.equal(route('/w/ws-original/api/session/list?workspace_id=dsh').upstreamUrl, '/api/session/list?workspace_id=dsh')
  assert.equal(route('/api/session/list?ws=dsh').sandboxId, 'alice')
  assert.throws(() => route('/_ac/api/wake?sandbox_id=sb-b', 'sb-a.ws.example.test'), /invalid-sandbox-id/)
})

it('supports multi-sandbox CRUD, immutable standard policy, subdomain/path isolation without shared Cookie, and LRU quota eviction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-multi-ws-'))
  const db = await openDatabase(dir)
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }) })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()

  // Seed business_templates with both standard (immutable, profile_persist=0) and developer (mutable, profile_persist=1).
  await db.rows(`CREATE TABLE business_templates(
    id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, cube_template_id TEXT NOT NULL,
    enabled BOOLEAN NOT NULL, visible BOOLEAN NOT NULL, pool_label TEXT NOT NULL,
    allow_skill_install BOOLEAN NOT NULL, profile_persist BOOLEAN NOT NULL,
    workspace_backup BOOLEAN NOT NULL, session_persist BOOLEAN NOT NULL,
    artifacts_enabled BOOLEAN NOT NULL, restore_mode TEXT NOT NULL,
    default_idle_policy TEXT NOT NULL, idle_pause_sec INTEGER, pause_retention_sec INTEGER,
    user_policy_mutable BOOLEAN NOT NULL, default_cpu_mcpu INTEGER NOT NULL, default_mem_mb INTEGER NOT NULL
  )`)
  await db.rows(`INSERT INTO business_templates VALUES
    ('t1','standard','标准受管沙盒','dsh-standard',1,1,'interactive',0,0,1,1,1,'on_demand','pause',1800,86400,0,1000,2048),
    ('t2','developer','研发自定义沙盒','dsh-dev',1,1,'interactive',1,1,1,1,1,'on_demand','pause',900,86400,1,2000,4096)`)

  // Starting B at a limit of one running sandbox must pause A.
  await db.rows(`INSERT INTO tenant_quotas(principal_type,principal_id,max_running_sandboxes,max_cpu_mcpu,max_mem_mb)
    VALUES('human','alice',1,8000,16384)`)

  const createdMeta: Array<{ sandboxId?: string; template?: string; profilePersist?: boolean }> = []
  const pausedIds: string[] = []
  const dshHits: Array<{ host?: string; url?: string; cookie?: string; cubeId?: string }> = []
  const dshServer = createServer((req, res) => {
    req.resume()
    if (req.url?.startsWith('/?token=')) {
      return res.writeHead(302, { 'set-cookie': `dsh=${req.headers['e2b-sandbox-id']}; Path=/` }).end()
    }
    if (req.url === '/api/workspace/create') {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ result: { ok: true, value: { workspace: { id: 'w1' } } } }))
    }
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ result: { ok: true, value: { items: [], total: 0 } } }))
    }
    dshHits.push({
      url: req.url,
      cookie: req.headers.cookie,
      cubeId: String(req.headers['e2b-sandbox-id'] ?? ''),
    })
    if (req.url === '/redirect-test') {
      return res.writeHead(302, { location: '/inside' }).end()
    }
    if (req.url === '/') {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<html><head></head><body><h1>DSH</h1></body></html>')
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ cubeId: req.headers['e2b-sandbox-id'], url: req.url }))
  })
  dshServer.on('upgrade', (req, socket) => {
    dshHits.push({ url: 'ws:' + req.url, cubeId: String(req.headers['e2b-sandbox-id'] ?? '') })
    socket.on('error', () => socket.destroy())
    socket.on('end', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.on('data', d => socket.write(d))
  })
  dshServer.listen(0, '127.0.0.1')
  await once(dshServer, 'listening')
  t.after(() => { dshServer.closeAllConnections(); dshServer.close() })
  const dshUrl = 'http://127.0.0.1:' + (dshServer.address() as AddressInfo).port

  let seq = 0
  const handles = new Map<string, SandboxHandle>()
  const runtime: SandboxRuntime = {
    provider: 'cubesandbox',
    async create(user, options) {
      seq++
      createdMeta.push({ sandboxId: options.sandboxId, template: options.template, profilePersist: options.profilePersist })
      const handle: SandboxHandle = {
        id: 'cube-' + seq,
        user,
        sandboxId: options.sandboxId,
        profileCode: options.profileCode,
        profilePersist: options.profilePersist,
        provider: 'cubesandbox',
        cubeSandboxId: 'cube-' + seq,
        serviceUrl: dshUrl,
        serviceToken: 'tok-' + seq,
        workDir: '/workspace/project',
        dshHome: '/home/user/.dsh-cloud',
        createdAt: Date.now(),
        renewedAt: Date.now(),
        ttlMs: options.ttlMs,
        meta: { cubeTemplate: options.template ?? 'dsh-standard' },
      }
      handles.set(options.sandboxId ?? user, handle)
      return handle
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=launch' } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'fp', workEntries: 1, dshEntries: 0 } },
      async exportArchive() { return zstdCompressSync(Buffer.alloc(1024)) },
      async importArchive() {},
    },
    async pause(handle) { pausedIds.push(handle.sandboxId ?? handle.user); return true },
    async connect() { return { connect: 5 } },
    async extend() { return true },
    async destroy() {},
  }

  const backupCalls: Array<{ sandboxId: string; profilePersist?: boolean }> = []
  const guestBackup = {
    async init(handle: SandboxHandle, epoch: string | number | bigint) {
      await sandboxes.update(handle.sandboxId ?? handle.user, Number(epoch), { repoInitialized: true })
    },
    async start(handle: SandboxHandle, _e: unknown, _s?: boolean, profilePersist?: boolean) {
      backupCalls.push({ sandboxId: handle.sandboxId ?? handle.user, profilePersist })
    },
    async stop() {},
    async refresh() {},
    async snapshot(handle: SandboxHandle, epoch: string | number | bigint) {
      const snap = (++seq).toString(16).padStart(64, '0')
      await sandboxes.update(handle.sandboxId ?? handle.user, Number(epoch), { lastSnapshotId: snap })
      return { snapshotId: snap, skippedLargeFiles: 0 }
    },
    async restore() {},
  }

  const templates = new BusinessTemplates(db, 'dsh-standard')
  const storage = new LocalFsStorage(join(dir, 's3'))
  const accounts = new AccountStore()
  accounts.addPlaintextForDev('alice', 'fixture-password')
  accounts.add('bob', '0'.repeat(64))
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const box = new SecretBox(randomBytes(32).toString('hex'))
  const pool = new AccountSandboxPool({
    sandboxes, templates, guestBackup, sealBox: box, runtime, storage,
    getUserSessionState: u => sessions.getUserState(u),
    idleTimeoutMs: 600_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
    native: { environments: new Environments(db, 30_000), enabled: u => accounts.has(u), earlyMs: 1000, batchSize: 10 },
  })
  t.after(() => pool.shutdownAll())
  const config = {
    ...loadConfig(),
    publicOrigin: 'https://portal.example.test',
    workspaceDomain: 'ws.example.test',
    autoLoginUser: undefined,
  }
  const server = createAresClawServer({
    config, accounts, sessions, storage, pool, lifecycle: new GatewayLifecycle(),
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const aliceCookie = `${sessions.cookieName}=${sessions.create('alice').token}`
  const bobCookie = `${sessions.cookieName}=${sessions.create('bob').token}`
  const reqAs = (cookie: string, path: string, init: RequestInit = {}) => fetch(baseUrl + path, {
    ...init, redirect: 'manual',
    headers: { cookie, origin: 'https://portal.example.test', ...init.headers },
  })

  // Use the same account and two different business templates.
  const portalHtml = await (await reqAs(aliceCookie, '/_ac/')).text()
  assert.match(portalHtml, /id="sandboxBar"/)
  assert.match(portalHtml, /id="newSandboxProfile"/)
  assert.match(portalHtml, /新建沙盒/)
  assert.match(portalHtml, /创建并进入/)
  assert.doesNotMatch(portalHtml, /工作区|删除当前项目/)
  assert.doesNotMatch(portalHtml, /沙盒设置|自动暂停|自动销毁|备份沙盒文件|生命周期|完整 DSH/)
  const portalJsRes = await reqAs(aliceCookie, '/_ac/portal.js')
  assert.equal(portalJsRes.status, 200)
  const portalJs = await portalJsRes.text()
  assert.match(portalJs, /\/_ac\/api\/sandboxes/)
  assert.match(portalJs, /data-sandbox-id=/)
  assert.doesNotMatch(portalJs, /workspaceId|workspace_id|\?ws=/)
  assert.equal((await reqAs(aliceCookie, '/_ac/api/workspaces')).status, 404)
  for (const query of ['ws=old', 'workspace_id=old', 'sandboxId=old', 'cube_sandbox_id=vm',
      'sandbox_id=', 'sandbox_id=a%2Fb', 'sandbox_id=a&sandbox_id=b']) {
    const rejected = await reqAs(aliceCookie, '/_ac/api/wake?' + query, { method: 'POST' })
    assert.equal(rejected.status, 400, query)
    assert.equal((await rejected.json()).error, 'invalid-sandbox-id')
  }
  const staleBody = await reqAs(aliceCookie, '/_ac/api/wake', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspace_id: 'old' }),
  })
  assert.equal(staleBody.status, 400)
  assert.equal(createdMeta.length, 0)

  const profRes = await (await reqAs(aliceCookie, '/_ac/api/profiles')).json()
  assert.deepEqual(profRes.profiles.map((p: { code: string }) => p.code), ['developer', 'standard'])

  const sandboxA = await (await reqAs(aliceCookie, '/_ac/api/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '月度财务报表', profileCode: 'standard' }),
  })).json()
  assert.equal(sandboxA.profileCode, 'standard')
  assert.match(sandboxA.sandbox_id, /^sb-/)
  assert.equal('sandboxId' in sandboxA || 'workspaceId' in sandboxA || 'cube_sandbox_id' in sandboxA, false)
  assert.equal(sandboxA.allowSkillInstall, false)
  assert.equal(sandboxA.userPolicyMutable, false)
  assert.equal(sandboxA.entryUrl, `https://${sandboxA.sandbox_id}.ws.example.test/`)

  const target = '/_ac/?sandbox_id=' + sandboxA.sandbox_id
  const login = '/_ac/login?sandbox_id=' + sandboxA.sandbox_id
  for (const page of [target, '/w/' + sandboxA.sandbox_id + '/', '/w/' + sandboxA.sandbox_id + '/index.html']) {
    const expired = await reqAs('acaccess=expired', page)
    assert.equal(expired.status, 303)
    assert.equal(expired.headers.get('location'), login)
  }
  assert.equal((await reqAs('', '/w/' + sandboxA.sandbox_id + '/api/session/list')).status, 401)
  assert.equal((await reqAs('', '/_ac/api/state?sandbox_id=' + sandboxA.sandbox_id)).status, 401)
  assert.equal((await reqAs('', login + '&sandbox_id=sb-other')).status, 400)
  assert.equal((await reqAs(aliceCookie, login)).headers.get('location'), target)
  assert.equal((await reqAs(bobCookie, target)).status, 403)
  const loginForm = await reqAs('', login)
  assert.match(await loginForm.text(), /<form method="post" class="login-form">/)
  const signedIn = await reqAs('', login + '&next=https://other.invalid/', {
    method: 'POST', body: new URLSearchParams({ user: 'alice', pass: 'fixture-password' }),
  })
  assert.equal(signedIn.status, 303)
  assert.equal(signedIn.headers.get('location'), target)
  assert.equal((await reqAs(signedIn.headers.getSetCookie()[0]!.split(';')[0]!, target)).status, 200)
  const subLogin = request(baseUrl + '/_ac/login', { headers: { host: `${sandboxA.sandbox_id}.ws.example.test` } })
  subLogin.end()
  const [central] = await once(subLogin, 'response')
  central.resume()
  assert.equal(central.headers.location, config.publicOrigin + login)

  // Follow an existing sandbox link back to the pre-selected portal.
  const sleepingPath = await reqAs(aliceCookie, `/w/${sandboxA.sandbox_id}/`)
  assert.equal(sleepingPath.status, 303)
  assert.equal(sleepingPath.headers.get('location'), `/_ac/?sandbox_id=${sandboxA.sandbox_id}`)
  const sleepingSubReq = request(baseUrl + '/', {
    headers: { cookie: aliceCookie, host: `${sandboxA.sandbox_id}.ws.example.test` },
  })
  sleepingSubReq.end()
  const [sleepingSub] = await once(sleepingSubReq, 'response')
  sleepingSub.resume()
  assert.equal(sleepingSub.statusCode, 303)
  assert.equal(sleepingSub.headers.location, `https://portal.example.test/_ac/?sandbox_id=${sandboxA.sandbox_id}`)

  // A new sandbox must be launched from the portal host, not the previous sandbox's subdomain.
  const portalSubReq = request(baseUrl + '/_ac/', {
    headers: { cookie: aliceCookie, host: `${sandboxA.sandbox_id}.ws.example.test` },
  })
  portalSubReq.end()
  const [portalSub] = await once(portalSubReq, 'response')
  portalSub.resume()
  assert.equal(portalSub.statusCode, 303)
  assert.equal(portalSub.headers.location, `https://portal.example.test/_ac/?sandbox_id=${sandboxA.sandbox_id}`)

  const sandboxB = await (await reqAs(aliceCookie, '/_ac/api/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '研发实验沙盒', profileCode: 'developer' }),
  })).json()
  assert.equal(sandboxB.profileCode, 'developer')
  assert.equal(sandboxB.allowSkillInstall, true)
  assert.equal(sandboxB.userPolicyMutable, true)
  const { sandboxes: listed } = await (await reqAs(aliceCookie, '/_ac/api/sandboxes')).json()
  assert.deepEqual(listed.map((s: { sandbox_id: string }) => s.sandbox_id).sort(), ['alice', sandboxA.sandbox_id, sandboxB.sandbox_id].sort())

  // Only the developer sandbox permits overrides.
  const stdPolicyDeny = await reqAs(aliceCookie, `/_ac/api/sandbox/policy?sandbox_id=${sandboxA.sandbox_id}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'standalone', expectedVersion: 1 }),
  })
  assert.equal(stdPolicyDeny.status, 403)
  assert.deepEqual(await stdPolicyDeny.json(), { error: 'sandbox-policy-immutable' })

  const devPolicyOk = await reqAs(aliceCookie, `/_ac/api/sandbox/policy?sandbox_id=${sandboxB.sandbox_id}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'pause', expectedVersion: 1 }),
  })
  assert.equal(devPolicyOk.status, 200)

  const wakeA = await reqAs(aliceCookie, `/_ac/api/wake?sandbox_id=${sandboxA.sandbox_id}`, { method: 'POST' })
  assert.equal(wakeA.status, 200)
  assert.deepEqual(await wakeA.json(), { state: 'running', sandbox_id: sandboxA.sandbox_id, redirect: sandboxA.entryUrl })
  const overview = await (await reqAs(aliceCookie, '/_ac/api/overview?sandbox_id=' + sandboxA.sandbox_id)).json()
  assert.equal(overview.sandbox_id, sandboxA.sandbox_id)
  assert.equal(overview.sandbox.state, 'running')
  assert.equal('id' in overview.sandbox, false)
  assert.doesNotMatch(JSON.stringify(overview), /cube-1|workspaceId|workspace_id|sandboxId/)
  assert.equal(createdMeta[0]!.template, 'dsh-standard')
  assert.equal(createdMeta[0]!.profilePersist, false)
  assert.equal(backupCalls[0]!.profilePersist, false)

  // Native DSH assets and socket traffic stay on the selected sandbox.
  const htmlA = await (await reqAs(aliceCookie, `/w/${sandboxA.sandbox_id}/`)).text()
  assert.match(htmlA, new RegExp(`var B="/w/${sandboxA.sandbox_id}"`))
  assert.match(htmlA, new RegExp(`__ARES_SANDBOX_ID="${sandboxA.sandbox_id}"`))
  assert.match(htmlA, /__ARES_SANDBOX_BASE=B/)
  const redirA = await reqAs(aliceCookie, `/w/${sandboxA.sandbox_id}/redirect-test`)
  assert.equal(redirA.status, 302)
  assert.equal(redirA.headers.get('location'), `/w/${sandboxA.sandbox_id}/inside`)

  // Subdomain origin validation + Host routing
  assert.equal(isSandboxOriginAllowed({
    headers: { origin: `https://${sandboxA.sandbox_id}.ws.example.test` }, method: 'POST',
  } as never, 'https://portal.example.test', 'ws.example.test'), true)
  assert.equal(isSandboxOriginAllowed({
    headers: { origin: 'https://evil.other.test' }, method: 'POST',
  } as never, 'https://portal.example.test', 'ws.example.test'), false)
  const ctxSub = parseSandboxContext(
    { headers: { host: `${sandboxA.sandbox_id}.ws.example.test` } } as never,
    new URL('https://portal.example.test/api/session/list'), 'alice', 'ws.example.test',
  )
  assert.equal(ctxSub.sandboxId, sandboxA.sandbox_id)
  assert.equal(ctxSub.mode, 'subdomain')

  // WS upgrade over /w/{sandboxId}/api/remote.mux strips prefix cleanly to /api/remote.mux
  const wsReq = request(baseUrl + `/w/${sandboxA.sandbox_id}/api/remote.mux`, {
    headers: { cookie: aliceCookie, origin: 'https://portal.example.test', connection: 'Upgrade', upgrade: 'websocket' },
  })
  wsReq.end()
  const [, wsSock] = await once(wsReq, 'upgrade')
  wsSock.write('ws-proj-a')
  assert.equal((await once(wsSock, 'data'))[0].toString(), 'ws-proj-a')
  wsSock.destroy()
  await new Promise(r => setTimeout(r, 20))
  assert.ok(dshHits.some(h => h.url === 'ws:/api/remote.mux' && h.cubeId === 'cube-1'))

  // The sandbox ID does not grant access to another user.
  assert.equal((await reqAs(bobCookie, `/w/${sandboxA.sandbox_id}/api/session/list`)).status, 403)
  assert.equal((await reqAs(bobCookie, `/_ac/api/state?sandbox_id=${sandboxA.sandbox_id}`)).status, 403)

  const wakeB = await reqAs(aliceCookie, `/_ac/api/wake?sandbox_id=${sandboxB.sandbox_id}`, { method: 'POST' })
  assert.equal(wakeB.status, 200)
  assert.deepEqual(pausedIds, [sandboxA.sandbox_id])
  assert.equal((await sandboxes.get(sandboxA.sandbox_id))?.state, 'paused')
  assert.equal((await sandboxes.get(sandboxB.sandbox_id))?.state, 'running')
  assert.equal(createdMeta[1]!.template, 'dsh-dev')
  assert.equal(createdMeta[1]!.profilePersist, true)
  assert.equal(backupCalls[1]!.profilePersist, true)

  // A running sandbox cannot be deleted.
  assert.equal((await reqAs(aliceCookie, `/_ac/api/sandboxes/${sandboxB.sandbox_id}`, { method: 'DELETE' })).status, 409)
  const sandboxC = await (await reqAs(aliceCookie, '/_ac/api/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '临时沙盒', profileCode: 'standard' }),
  })).json()
  const deleted = await reqAs(aliceCookie, `/_ac/api/sandboxes/${sandboxC.sandbox_id}`, { method: 'DELETE' })
  assert.equal(deleted.status, 200)
  assert.deepEqual(await deleted.json(), { ok: true, sandbox_id: sandboxC.sandbox_id })
})

it('authorizes backup-proxy and GC by (sandbox_id, owner_sub, epoch) with isolated per-sandbox S3 prefixes', async t => {
  const env = { ARES_RESTIC_PROXY_URL: 'https://proxy.test:8443', ARES_RESTIC_SIGNING_KEY: '34'.repeat(32) }
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE sandboxes(sandbox_id TEXT, owner_sub TEXT, lease_epoch TEXT, backup_enabled BOOLEAN,
            repo_initialized BOOLEAN, last_snapshot_id TEXT, sandbox_state TEXT, updated_at TEXT);
           CREATE TABLE ac_environments(account TEXT PRIMARY KEY, holder TEXT, expires_ms INTEGER);
           INSERT INTO sandboxes VALUES
             ('ws-proj1','alice','3',TRUE,TRUE,'${'a'.repeat(64)}','terminated',NULL),
             ('ws-proj2','bob','5',TRUE,TRUE,'${'b'.repeat(64)}','terminated',NULL)`)
  const database = {
    async query(sql: string, values: string[]) {
      const stmt = db.prepare(sql.replace('lease_epoch::text', 'CAST(lease_epoch AS TEXT)'))
      return { rows: stmt.all(Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))) }
    },
  }
  const objects = new Map<string, Buffer>()
  const root1 = sandboxPrefix('restic/v1/', 'alice', 'ws-proj1')
  assert.equal(root1, 'restic/v1/users/alice/workspaces/ws-proj1/')
  objects.set(root1 + 'config', Buffer.from('cfg'))

  const s3Endpoint = await listen(t, async (req, res) => {
    const key = new URL(req.url!, 'http://s3').pathname.slice('/bucket/'.length)
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c)
      objects.set(key, Buffer.concat(chunks))
      return res.end()
    }
    const val = objects.get(key)
    if (!val) return res.writeHead(404).end()
    res.setHeader('content-length', val.length)
    res.end(val)
  })
  const s3 = new S3Client({
    endpoint: s3Endpoint, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: 'k', secretAccessKey: 's' },
  })
  t.after(() => s3.destroy())
  const proxyOrigin = await listen(t, createResticProxy({
    database, s3, prefix: 'restic/v1/', bucket: 'bucket', signingKey: resticSigningKey(env),
  }))

  // Issue ticket scoped strictly to (alice, ws-proj1, epoch 3)
  const repoUrl = await issueResticRepository('alice', 3, 'backup', env, 'ws-proj1')
  const parsed = new URL(repoUrl.slice(5))
  assert.equal(parsed.pathname, '/ws-proj1/')
  const auth = 'Basic ' + Buffer.from(parsed.username + ':' + parsed.password).toString('base64')
  const verified = await verifyResticTicket(auth, resticSigningKey(env))
  assert.deepEqual(verified, { account: 'alice', sandboxId: 'ws-proj1', epoch: '3', scope: 'backup' })

  // Valid upload to ws-proj1 lands under users/alice/workspaces/ws-proj1/data/...
  const payload = 'project-1-data'
  const id = createHash('sha256').update(payload).digest('hex')
  const ok = await fetch(`${proxyOrigin}/ws-proj1/data/${id}`, {
    method: 'POST', headers: { authorization: auth, 'content-length': String(payload.length) }, body: payload,
  })
  assert.equal(ok.status, 200)
  assert.equal(objects.get(`${root1}data/${id.slice(0, 2)}/${id}`)?.toString(), payload)

  // A ticket issued for ws-proj1 cannot access ws-proj2.
  const crossWs = await fetch(`${proxyOrigin}/ws-proj2/config`, { headers: { authorization: auth } })
  assert.equal(crossWs.status, 403)

  // Wrong owner_sub in ticket (bob claiming ws-proj1) -> 403
  const bobUrl = new URL((await issueResticRepository('bob', 3, 'backup', env, 'ws-proj1')).slice(5))
  const bobAuth = 'Basic ' + Buffer.from(bobUrl.username + ':' + bobUrl.password).toString('base64')
  assert.equal((await fetch(`${proxyOrigin}/ws-proj1/config`, { headers: { authorization: bobAuth } })).status, 403)

  // GC keeps the two existing S3 repositories separate.
  const adapter: Database['rows'] = async <T>(sql: string, ...values: (string | number | null)[]) =>
    db.prepare(sql.replaceAll('db_now_ms()', '1000')).all(...values) as T[]
  const seenGc: Array<[string, string | undefined]> = []
  const gc = await collectRepositories(adapter, async (sandboxId, _args, _sig, ownerSub) => {
    seenGc.push([sandboxId, ownerSub])
    const keepId = sandboxId === 'ws-proj1' ? 'a'.repeat(64) : 'b'.repeat(64)
    return JSON.stringify([{ keep: [{ id: keepId }], remove: [] }])
  }, false)
  assert.equal(gc.sandboxes, 2)
  assert.deepEqual(seenGc, [['ws-proj1', 'alice'], ['ws-proj2', 'bob']])
  const repoEnv = nativeRepository('GC', 'alice', {
    GC_S3_ACCESS_KEY: 'gc', GC_S3_SECRET_KEY: 'sec', S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'bucket', RESTIC_PASSWORD: 'p',
  }, 'ws-proj1').env
  assert.equal(repoEnv.RESTIC_REPOSITORY, 's3:https://s3.test/bucket/restic/v1/users/alice/workspaces/ws-proj1/')
})

it('ac-backupd excludes profiles/ when profilePersist=false and accepts bounded jitterSec', t => {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', String.raw`
import base64, json, os, runpy, tempfile, time
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

g = runpy.run_path("guest/ac-backupd")["control"].__globals__
control = g["control"]
snapshot = "e" * 64
claims = base64.urlsafe_b64encode(json.dumps({"exp": int(time.time()) + 900}).encode()).decode().rstrip("=")
req = dict(
    action="snapshot", epoch="2", sessionPersist=True, profilePersist=False, jitterSec=17,
    password="pw", repository=f"rest:https://epoch-2:h.{claims}.s@proxy.test/ws-proj1/",
)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    work, home = root / "project", root / "dsh"
    work.mkdir()
    (home / "profiles").mkdir(parents=True)
    (home / "attachments").mkdir()
    with (home / "attachments" / "input.bin").open("wb") as attachment:
        attachment.truncate(100 * 1024 * 1024 + 1)
    g.update(RUN=root, DSH=home, WORK=work, CACHE=root / "cache", EXCLUDES=root / "exclude",
             start_daemon=lambda: None, user_directory=lambda p: None, private_directory=lambda p: None,
             check_backup_mounts=lambda: None, recovery_point=lambda *args: "",
             workspace_exclusions=lambda deadline: ([], []))
    if os.name == "nt":
        g.update(lock=lambda *args: nullcontext())
    with patch("subprocess.run") as cli:
        cli.return_value.stdout = json.dumps(dict(message_type="summary", snapshot_id=snapshot)).encode()
        res = control(req)
        assert res["snapshotId"] == snapshot
        cmd = cli.call_args.args[0]
        assert str(home / "profiles") in cmd, cmd
        assert "--exclude-larger-than" not in cmd and str(home / "attachments") not in cmd, cmd
        assert res["skippedLargeFiles"] == 0
        # Reject out-of-range jitterSec
        bad = dict(req, jitterSec=999)
        try:
            control(bad)
            raise AssertionError("expected invalid jitterSec to fail")
        except ValueError:
            pass
`], { encoding: 'utf8', timeout: 10_000 })
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return t.skip('No local Python 3')
  assert.equal(result.status, 0, result.stderr)
})
