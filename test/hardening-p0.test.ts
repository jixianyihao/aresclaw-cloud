import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { Environments, openDatabase, purgeExpiredOAuthState, purgeExpiredPins } from '../src/agent/db.js'
import { TaskBusy } from '../src/agent/native.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { AccountSandboxPool, type AccountPoolOptions } from '../src/runtime/pool.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { decompressZstdAllFrames, parseTarEntries } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { RedisCache, RedisClient, type GatewayCache } from '../src/storage/redis.js'
import { startMockOidc } from './fixtures/mock-oidc.js'

function makeTarHeader(name: string, size: number, typeFlag: string): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = typeFlag.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

function makeTarBlock(name: string, body: Buffer, typeFlag = '0'): Buffer {
  const header = makeTarHeader(name, body.length, typeFlag)
  const pad = (512 - (body.length % 512)) % 512
  return Buffer.concat([header, body, Buffer.alloc(pad)])
}

async function createMultiReplicaFixture(t: TestContext) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'ac-p0-'))
  const db = await openDatabase(join(root.path, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const storage = new LocalFsStorage(join(root.path, 'storage'))
  let now = Date.now()
  let creates = 0
  let attachCalls = 0
  let failExport = false
  let failSavePaused = false

  const dshServer = createServer((req, res) => {
    req.resume()
    if (req.url === '/?token=test') {
      return res.writeHead(302, { 'set-cookie': 'dsh=ok; Path=/' }).end()
    }
    const value = req.url === '/api/workspace/create' ? { workspace: { id: 'ws' } } : { items: [], total: 0 }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, value } }))
  })
  dshServer.listen(0, '127.0.0.1')
  await once(dshServer, 'listening')
  const serviceUrl = 'http://127.0.0.1:' + (dshServer.address() as AddressInfo).port
  t.after(async () => {
    dshServer.closeAllConnections()
    dshServer.close()
    await db.close()
    root.remove()
  })

  const liveHandles = new Map<string, SandboxHandle>()
  const makeRuntime = (): SandboxRuntime => ({
    provider: 'cubesandbox',
    async create(account, options) {
      const id = 'cube-' + ++creates
      const h: SandboxHandle = {
        id,
        user: account,
        ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}),
        provider: 'cubesandbox',
        cubeSandboxId: id,
        serviceUrl,
        serviceToken: 'tok',
        createdAt: now,
        renewedAt: now,
        ttlMs: options.ttlMs,
        workDir: '/workspace/project',
        dshHome: '/dsh',
        meta: { cubeTemplate: 'interactive' },
      }
      liveHandles.set(id, h)
      return h
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=test' } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'fp-' + now, workEntries: 1, dshEntries: 0 } },
      async exportArchive() {
        if (failExport) throw new Error('export-boom')
        return zstdCompressSync(Buffer.alloc(1024))
      },
      async importArchive() {},
    },
    async attachRunning(_sandboxId, expectedId) {
      attachCalls++
      const h = expectedId ? liveHandles.get(expectedId) : undefined
      return h ? { ...h } : null
    },
    async saveRunning() { return true },
    async savePaused() {
      if (failSavePaused) throw new Error('save-paused-boom')
      return true
    },
    detach() {},
    async pause() { return true },
    async connect() { return { connect: 1 } },
    async extend() { return true },
    async destroy(h) { liveHandles.delete(h.id) },
  })

  const makePool = (extra?: Partial<AccountPoolOptions>) => new AccountSandboxPool({
    runtime: makeRuntime(),
    storage,
    sandboxes,
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    clock: () => now,
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 60_000), earlyMs: 1_000, batchSize: 4 },
    ...extra,
  })

  return {
    db,
    sandboxes,
    storage,
    makePool,
    getAttachCalls: () => attachCalls,
    setFailExport: (v: boolean) => { failExport = v },
    setFailSavePaused: (v: boolean) => { failSavePaused = v },
    advance: (ms: number) => { now += ms },
  }
}

it('protects active pool.use() sandboxes from cross-replica pause and LRU eviction via shared DB pins', async t => {
  const { db, sandboxes, makePool } = await createMultiReplicaFixture(t)
  const poolA = makePool()
  const poolB = makePool()
  const user = 'alice'
  await sandboxes.setPolicy(user, { ...policyForMode('pause'), backupEnabled: false }, 0)
  const { handle } = await poolA.wake(user)
  const second = await poolA.createSandbox(user, 'Second', 'standard')
  await sandboxes.setPolicy(second.sandboxId, { ...policyForMode('pause'), backupEnabled: false }, 1)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE principal_id=?', user)

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const activeUse = poolA.use(user, async () => {
    entered.resolve()
    await release.promise
  }, false, user)
  await entered.promise

  // Peer replica B cannot pause or LRU-evict the sandbox while A holds the shared pin.
  await assert.rejects(poolB.controlSandbox(user, 'pause', handle.id, user), TaskBusy)
  await assert.rejects(poolB.wake(user, undefined, second.sandboxId), /sandbox-quota-exceeded/)
  assert.equal((await sandboxes.get(user))?.state, 'running')

  // Overlapping concurrent pins keep the sandbox protected until the last pin releases.
  const env = new Environments(db, 60_000)
  const extraPin = await env.pin(user, 60_000)
  release.resolve()
  await activeUse
  await assert.rejects(poolB.controlSandbox(user, 'pause', handle.id, user), TaskBusy)
  await env.unpin(extraPin)

  // Once all pins are released, peer replica B can pause cleanly.
  await poolB.controlSandbox(user, 'pause', handle.id, user)
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('does not attach remote sandboxes on managed logout and reports shutdown handoff failures', async t => {
  const { sandboxes, makePool, getAttachCalls, setFailExport } = await createMultiReplicaFixture(t)
  const errors: string[] = []
  const poolA = makePool({ observers: [{ onError: (ev) => { errors.push(ev.error) } }] })
  const poolB = makePool()
  const user = 'bob'
  await sandboxes.setPolicy(user, { ...policyForMode('pause'), backupEnabled: false }, 0)
  await poolA.wake(user)

  // Managed logout on peer B must short-circuit without attaching remote sandbox.
  const before = getAttachCalls()
  assert.equal(await poolB.sleep(user, 'logout', undefined, user), null)
  assert.equal(getAttachCalls(), before)

  // Shutdown handoff sync failure must notify onError observers instead of failing silently.
  setFailExport(true)
  await poolA.shutdownAll()
  assert.ok(errors.includes('shutdown-checkpoint-failed'))
})

it('does not wedge PG running state or quota when savePaused fails after Cube confirms pause', async t => {
  const { db, sandboxes, makePool, setFailSavePaused } = await createMultiReplicaFixture(t)
  const errors: string[] = []
  const pool = makePool({ observers: [{ onError: (ev) => { errors.push(ev.error) } }] })
  const user = 'carol'
  await sandboxes.setPolicy(user, { ...policyForMode('pause'), backupEnabled: false }, 0)
  const { handle } = await pool.wake(user)

  setFailSavePaused(true)
  await assert.rejects(pool.controlSandbox(user, 'pause', handle.id, user), /save-paused-boom/)
  assert.equal((await sandboxes.get(user))?.state, 'paused')
  const openRuns = await db.rows('SELECT * FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', user)
  assert.equal(openRuns.length, 0)
  assert.ok(errors.includes('pause-unconfirmed'))
})

it('elects a single governance leader in PG-only mode without Redis and purges expired OAuth/pin rows', async t => {
  const { db, makePool } = await createMultiReplicaFixture(t)
  let reconciles = 0
  const poolA = makePool()
  const poolB = makePool()
  const wrapReconcile = (pool: AccountSandboxPool) => {
    const rt = (pool as unknown as { runtime: SandboxRuntime }).runtime
    rt.reconcile = async () => {
      reconciles++
      return { lost: new Set<string>(), running: new Map<string, string>() }
    }
  }
  wrapReconcile(poolA)
  wrapReconcile(poolB)

  await db.rows("INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES('old-tok','revoked','1',1)")
  await db.rows("INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES('live-tok','revoked','1',db_now_ms()+60000)")
  await db.rows("INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES('old-pin','u1',1)")
  await db.rows("INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES('live-pin','u1',db_now_ms()+60000)")

  // Without Redis, only one replica acquires the DB :governance lease.
  await poolA.tick()
  await poolB.tick()
  assert.equal(reconciles, 1)

  const oauthRows = await db.rows<{ token_hash: string }>('SELECT token_hash FROM ac_oauth_state')
  assert.deepEqual(oauthRows.map((r) => r.token_hash), ['live-tok'])
  const pinRows = await db.rows<{ pin_id: string }>('SELECT pin_id FROM ac_sandbox_pins')
  assert.deepEqual(pinRows.map((r) => r.pin_id), ['live-pin'])

  // Explicit helpers also remain idempotent.
  await purgeExpiredOAuthState(db)
  await purgeExpiredPins(db)

  // After leader A shuts down cleanly, replica B takes over governance.
  await poolA.shutdownAll()
  await poolB.tick()
  assert.equal(reconciles, 2)
  await poolB.shutdownAll()
})

it('pauses an unregistered CubeSandbox handle via CubeApiClient during rejoin rollback', async t => {
  let state = 'running'
  let pausePosts = 0
  const api = createServer((req, res) => {
    if (req.url === '/sandboxes/sb-rejoin-1/pause' && req.method === 'POST') {
      pausePosts++
      state = 'paused'
      return res.writeHead(204).end()
    }
    if (req.url === '/sandboxes/sb-rejoin-1' && req.method === 'GET') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state }))
    }
    res.writeHead(404).end()
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => { api.closeAllConnections(); api.close() })
  const apiUrl = 'http://127.0.0.1:' + (api.address() as AddressInfo).port

  const runtime = new CubeSandboxRuntime(
    { apiUrl, apiKey: 'test-key', proxyUrl: apiUrl, template: 'dsh-std' },
    60_000,
    join(process.cwd(), 'guest'),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    0,
  )
  const handle: SandboxHandle = {
    id: 'sb-rejoin-1',
    cubeSandboxId: 'sb-rejoin-1',
    user: 'alice',
    provider: 'cubesandbox',
    serviceUrl: apiUrl,
    serviceToken: 'tok',
    workDir: '/workspace/project',
    dshHome: '/dsh',
    createdAt: Date.now(),
    renewedAt: Date.now(),
  }
  assert.equal(await runtime.pause(handle), true)
  assert.equal(pausePosts, 1)
})

it('retries once on READONLY during post-cooldown Redis probe instead of aborting due to retryAt=Infinity', async () => {
  const client = RedisClient.fromEnvironment({ ARES_REDIS_URL: 'redis://127.0.0.1:6379' })!
  let calls = 0
  const fakeIo = {
    status: 'ready',
    disconnect() {},
    async call() {
      calls++
      if (calls === 1) throw new Error('READONLY You can\'t write against a read only replica.')
      return 'PONG'
    },
  }
  ;(client as unknown as { ensureConnection: () => Promise<typeof fakeIo> }).ensureConnection = async () => fakeIo
  // Put the client in post-cooldown probe state (retryAt in the past, non-zero).
  ;(client as unknown as { retryAt: number }).retryAt = Date.now() - 10
  const reply = await client.command(['PING'])
  assert.equal(reply, 'PONG')
  assert.equal(calls, 2)
  assert.equal(client.isCircuitOpen(), false)
  await client.close()
})

it('skips POSIX Global PAX g headers when slicing tar rawRecord and bounds Zstd decompression', () => {
  const paxGlobal = makeTarBlock('pax_global_header', Buffer.from('20 comment=test-tag\n'), 'g')
  const fileBody = Buffer.from('hello world\n')
  const fileRecord = makeTarBlock('notes/hello.txt', fileBody, '0')
  const tarBuf = Buffer.concat([paxGlobal, fileRecord, Buffer.alloc(1024)])

  const rawRecords: Buffer[] = []
  const entries = parseTarEntries(tarBuf, true, (_entry, rawRecord) => rawRecords.push(rawRecord))
  assert.equal(entries.length, 1)
  assert.equal(entries[0]!.path, 'notes/hello.txt')
  assert.equal(entries[0]!.data!.toString(), 'hello world\n')
  assert.equal(rawRecords.length, 1)
  // rawRecord must start at the file entry itself, not the leading 'g' global PAX block.
  assert.equal(rawRecords[0]![156], '0'.charCodeAt(0))
  assert.equal(rawRecords[0]!.length, fileRecord.length)

  const big = Buffer.alloc(128 * 1024, 0x41)
  const compressed = zstdCompressSync(big)
  assert.equal(decompressZstdAllFrames(compressed).length, big.length)
  assert.throws(() => decompressZstdAllFrames(compressed, 32 * 1024), /maximum decompressed size/)
})

it('hardens OAuth auth-method/env checks, atomic shared login rate limit, revocation caching and Set-Cookie preservation', async t => {
  const idp = await startMockOidc()
  t.after(() => idp.close())
  const accounts = new AccountStore()
  accounts.add('alice', 'a'.repeat(64))

  // REDIS_URL / REDIS_SENTINEL_NODES without HTTPS+ARES_STATE_KEY must be rejected.
  assert.throws(() => WebOAuth.fromEnvironment('http://127.0.0.1:14318', accounts, {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USER_CLAIM: 'email',
    REDIS_URL: 'redis://127.0.0.1:6379',
  }), /Shared Web OAuth requires HTTPS/)

  assert.throws(() => WebOAuth.fromEnvironment('http://127.0.0.1:14318', accounts, {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USER_CLAIM: 'email',
    ARES_WEB_OAUTH_AUTH_METHOD: 'jwt',
  }), /ARES_WEB_OAUTH_AUTH_METHOD/)

  const postOAuth = WebOAuth.fromEnvironment('https://gw.example', accounts, {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USER_CLAIM: 'email',
    ARES_WEB_OAUTH_AUTH_METHOD: 'post',
    ARES_STATE_KEY: randomBytes(32).toString('hex'),
  })!
  assert.ok(postOAuth)

  // Atomic shared rate limit across two replicas via checkRateLimit.
  const counts = new Map<string, number>()
  const sharedCache = {
    async checkRateLimit(bucket: string, limit: number) {
      const next = (counts.get('ratelimit:' + bucket) ?? 0) + 1
      counts.set('ratelimit:' + bucket, next)
      return next > limit
    },
    async getString(key: string) {
      const v = counts.get(key)
      return v === undefined ? null : String(v)
    },
    async delKey(key: string) { counts.delete(key) },
  } as unknown as GatewayCache
  const s1 = new SessionStore({ ttlMs: 3600_000, cookieSecure: false, cache: sharedCache })
  const s2 = new SessionStore({ ttlMs: 3600_000, cookieSecure: false, cache: sharedCache })
  for (let i = 0; i < 4; i++) s1.recordFailure('10.0.0.9')
  for (let i = 0; i < 4; i++) s2.recordFailure('10.0.0.9')
  assert.equal(await s1.isRateLimitedShared('10.0.0.9'), true)
  assert.equal(await s2.isRateLimitedShared('10.0.0.9'), true)
  s1.clearFailures('10.0.0.9')
  assert.equal(await s2.isRateLimitedShared('10.0.0.9'), false)

  // Revoked OAuth session must never be cached in this.sessions during getSharedSession.
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-p0-oauth-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })
  const oauth = WebOAuth.fromEnvironment('https://gw.example', accounts, {
    ARES_WEB_OAUTH_ISSUER: idp.issuer,
    ARES_WEB_OAUTH_CLIENT_ID: idp.clientId,
    ARES_WEB_OAUTH_CLIENT_SECRET: idp.clientSecret,
    ARES_WEB_OAUTH_USERS: JSON.stringify([{ issuer: idp.issuer, sub: idp.subject, user: 'alice' }]),
    ARES_STATE_KEY: randomBytes(32).toString('hex'),
  })!
  const storeA = new SessionStore({ ttlMs: 3600_000, cookieSecure: true, db })
  const storeB = new SessionStore({ ttlMs: 3600_000, cookieSecure: true, db })
  storeA.useWebOAuth(oauth)
  storeB.useWebOAuth(oauth)
  const sess = storeA.create('alice')
  // Attach a valid grant via oauth finish-equivalent internal seal.
  const grant = (oauth as unknown as { grant: (u: string, c: Record<string, unknown>) => unknown }).grant('alice', {
    sub: idp.subject, nonce: 'n', access: 'tok', refresh: 'ref', expires: Date.now() + 3600_000, revision: 0,
  })
  sess.oauth = grant as never
  const cookieHeader = storeA.buildSetCookie(sess.token).split(';')[0]!
  await storeA.revoke(sess.token)
  assert.equal(await storeB.getSharedSession({ headers: { cookie: cookieHeader } } as IncomingMessage), undefined)
  assert.equal(storeB.getByToken(sess.token), undefined)

  // renewOAuthCookie preserves unrelated Set-Cookie headers.
  const storeC = new SessionStore({ ttlMs: 3600_000, cookieSecure: true })
  storeC.useWebOAuth(oauth)
  const sessC = storeC.create('alice')
  const grantC = (oauth as unknown as { grant: (u: string, c: Record<string, unknown>) => unknown }).grant('alice', {
    sub: idp.subject, nonce: 'n2', access: 'tok2', refresh: 'ref2', expires: Date.now() + 3600_000, revision: 1,
  })
  sessC.oauth = grantC as never
  const req = { headers: { cookie: '' } } as IncomingMessage
  const headers = new Map<string, string | string[]>([['set-cookie', 'other=1; Path=/']])
  const fakeRes = {
    headersSent: false,
    destroyed: false,
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    setHeader: (k: string, v: string | string[]) => { headers.set(k.toLowerCase(), v) },
  } as unknown as ServerResponse
  await storeC.refreshOAuth(sessC, req, fakeRes)
  const setCookies = headers.get('set-cookie')
  assert.ok(Array.isArray(setCookies) && setCookies.length === 2)
  assert.ok(setCookies.includes('other=1; Path=/'))
  assert.ok(setCookies.some((c) => c.startsWith('__Host-acaccess=')))
})
