import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { Environments, openDatabase, purgeExpiredPins, purgeExpiredSessions } from '../src/agent/db.js'
import { TaskBusy } from '../src/agent/native.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { WebOAuth } from '../src/auth/web-oauth.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { AccountSandboxPool, type AccountPoolOptions } from '../src/runtime/pool.js'
import type { BackupControl } from '../src/runtime/sandbox-run.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { RedisClient, type GatewayCache } from '../src/storage/redis.js'
import { startMockOidc } from './fixtures/mock-oidc.js'

async function createMultiReplicaFixture(t: TestContext) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'ac-p0-'))
  const db = await openDatabase(join(root.path, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const sealBox = new SecretBox('cd'.repeat(32))
  let now = Date.now() + 60_000
  let creates = 0
  let snapSeq = 0
  let failSnapshot = false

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
        id, user: account,
        ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}),
        provider: 'cubesandbox', cubeSandboxId: id, envdToken: 'envd-' + id,
        serviceUrl, serviceToken: 'tok', createdAt: now, renewedAt: now, ttlMs: options.ttlMs,
        workDir: '/home/aresclaw/workspace', dshHome: '/dsh', meta: { cubeTemplate: 'interactive' },
      }
      liveHandles.set(id, h)
      return h
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=test' } },
      async stopDsh() {},
    },
    async attachRunning(row) {
      const h = row.cubeSandboxId ? liveHandles.get(row.cubeSandboxId) : undefined
      return h ? { ...h } : null
    },
    detach() {},
    async pause() { return true },
    async connect() { return { connect: 1 } },
    async extend() { return true },
    async destroy(h) { liveHandles.delete(h.id) },
  })

  const guestBackup: BackupControl = {
    async init(h, epoch) { await sandboxes.update(h.sandboxId ?? h.user, Number(epoch), { repoInitialized: true }) },
    async start() {},
    async stop() {},
    async refresh() {},
    async restore() {},
    async snapshot(h, epoch) {
      if (failSnapshot) throw new Error('snapshot-boom')
      const snapshotId = (++snapSeq).toString(16).padStart(64, '0')
      await sandboxes.update(h.sandboxId ?? h.user, Number(epoch), { lastSnapshotId: snapshotId })
      return { snapshotId, skippedLargeFiles: 0 }
    },
  }

  const makePool = (extra?: Partial<AccountPoolOptions>) => new AccountSandboxPool({
    runtime: makeRuntime(),
    sandboxes,
    sealBox,
    guestBackup,
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    clock: () => now,
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 60_000), earlyMs: 1_000, batchSize: 4 },
    ...extra,
  })

  return {
    db, sandboxes, makePool,
    setFailSnapshot: (v: boolean) => { failSnapshot = v },
    advance: (ms: number) => { now += ms },
  }
}

it('protects active pool.use() sandboxes from cross-replica pause and LRU eviction via shared DB pins', async t => {
  const { db, sandboxes, makePool } = await createMultiReplicaFixture(t)
  const poolA = makePool()
  const poolB = makePool()
  const user = 'alice'
  const { handle } = await poolA.wake(user)
  const second = await poolA.createSandbox(user, 'Second', 'standard')
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE owner_sub=?', user)

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const activeUse = poolA.use(user, async () => {
    entered.resolve()
    await release.promise
  }, false, user)
  await entered.promise

  await assert.rejects(poolB.controlSandbox(user, 'pause', handle.id, user), TaskBusy)
  await assert.rejects(poolB.wake(user, undefined, second.sandboxId), /sandbox-quota-exceeded/)
  assert.equal((await sandboxes.get(user))?.state, 'running')

  const env = new Environments(db, 60_000)
  const extraPin = await env.pin(user, 60_000)
  release.resolve()
  await activeUse
  await assert.rejects(poolB.controlSandbox(user, 'pause', handle.id, user), TaskBusy)
  await env.unpin(extraPin)

  await poolB.controlSandbox(user, 'pause', handle.id, user)
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('reports shutdown handoff snapshot failures to observers without swallowing errors', async t => {
  const { makePool, setFailSnapshot } = await createMultiReplicaFixture(t)
  const errors: string[] = []
  const poolA = makePool({ observers: [{ onError: (ev) => { errors.push(ev.error) } }] })
  const user = 'bob'
  await poolA.wake(user)

  setFailSnapshot(true)
  await poolA.shutdownAll()
  assert.ok(errors.includes('shutdown-checkpoint-failed'))
})

it('elects a single governance leader in PG-only mode without Redis and purges expired sessions/pins', async t => {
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

  await db.rows("INSERT INTO ac_web_sessions(sid_hash,user_sub,created_ms,expires_ms,last_active_ms) VALUES('old-sid','u1',1,1,1)")
  await db.rows("INSERT INTO ac_web_sessions(sid_hash,user_sub,created_ms,expires_ms,last_active_ms) VALUES('live-sid','u1',1,db_now_ms()+60000,1)")
  await db.rows("INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES('old-pin','u1',1)")
  await db.rows("INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES('live-pin','u1',db_now_ms()+60000)")

  await poolA.tick()
  await poolB.tick()
  assert.equal(reconciles, 1)

  const sessionRows = await db.rows<{ sid_hash: string }>('SELECT sid_hash FROM ac_web_sessions')
  assert.deepEqual(sessionRows.map((r) => r.sid_hash), ['live-sid'])
  const pinRows = await db.rows<{ pin_id: string }>('SELECT pin_id FROM ac_sandbox_pins')
  assert.deepEqual(pinRows.map((r) => r.pin_id), ['live-pin'])

  await purgeExpiredSessions(db)
  await purgeExpiredPins(db)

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
    60_000, join(process.cwd(), 'guest'), undefined, undefined, undefined, undefined, 0,
  )
  const handle: SandboxHandle = {
    id: 'sb-rejoin-1', cubeSandboxId: 'sb-rejoin-1', user: 'alice', provider: 'cubesandbox',
    serviceUrl: apiUrl, serviceToken: 'tok', workDir: '/home/aresclaw/workspace', dshHome: '/dsh',
    createdAt: Date.now(), renewedAt: Date.now(),
  }
  assert.equal(await runtime.pause(handle), true)
  assert.equal(pausePosts, 1)
})

it('retries once on READONLY during post-cooldown Redis probe', async () => {
  const client = RedisClient.fromEnvironment({ ARES_REDIS_URL: 'redis://127.0.0.1:6379' })!
  let calls = 0
  const fakeIo = {
    status: 'ready',
    disconnect() {},
    async call() {
      calls++
      if (calls === 1) throw new Error("READONLY You can't write against a read only replica.")
      return 'PONG'
    },
  }
  ;(client as unknown as { ensureConnection: () => Promise<typeof fakeIo> }).ensureConnection = async () => fakeIo
  ;(client as unknown as { retryAt: number }).retryAt = Date.now() - 10
  const reply = await client.command(['PING'])
  assert.equal(reply, 'PONG')
  assert.equal(calls, 2)
  assert.equal(client.isCircuitOpen(), false)
  await client.close()
})

it('hardens OAuth auth-method/env checks, atomic shared login rate limit, and cross-replica session revocation', async t => {
  const idp = await startMockOidc()
  t.after(() => idp.close())
  const accounts = new AccountStore()
  accounts.addPlaintextForDev('alice', 'pass-alice')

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
  const sess = await storeA.create('alice', undefined, {
    sub: idp.subject, nonce: 'n', access: 'tok', refresh: 'ref', expires: Date.now() + 3600_000,
  })
  const cookieHeader = storeA.buildSetCookie(sess.token).split(';')[0]!
  assert.equal((await storeB.getSharedSession({ headers: { cookie: cookieHeader } } as IncomingMessage))?.user, 'alice')
  await storeA.revoke(sess.token)
  assert.equal(await storeB.getSharedSession({ headers: { cookie: cookieHeader } } as IncomingMessage), undefined)
  assert.equal(storeB.getByToken(sess.token), undefined)
})
