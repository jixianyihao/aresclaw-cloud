import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Environments, openDatabase, OwnerBusy } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { SecretBox } from '../src/auth/seal.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { ModelProxy } from '../src/proxy/model-proxy.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'

async function fixture(t: TestContext, seeded = true, backupEnabled = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-recovery-'))
  const db = await openDatabase(path.join(dir, 'db'))
  const key = new SecretBox(randomBytes(32).toString('hex'))
  const user = 'u'
  let cubeId = 'paused-cube'
  const dshPid = 313, launchPath = '/?token=fixture', template = 'ac-dsh-warm'
  const traffic = 'fixture-traffic'
  let envdToken = 'fixture-envd'
  const env = new Environments(db, 420000)
  const state = {
    restored: [] as string[],
    connects: 0, lists: 0, creates: 0, inits: 0, deletes: 0, pauses: 0, starts: 0, stops: 0,
    vm: seeded ? 'paused' : 'missing', renewals: 0, error: 0, dshPid, login: '', lastSession: '',
    logins: 0, expireCookie: false, now: Date.now() + 60_000, pages: 0, listError: false, omit: false, detailError: false, patch: '',
  }
  const server = http.createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (req.url === '/v2/sandboxes' && req.method === 'POST') {
      state.creates++
      if (seeded) cubeId = 'replacement-' + state.creates
      state.vm = 'running'
      return res.writeHead(201).end(JSON.stringify({ sandboxID: cubeId, envdVersion: '0.2.10', trafficAccessToken: traffic }))
    }
    if (req.url?.startsWith('/v2/sandboxes?')) {
      state.pages++
      const query = new URL(req.url, 'http://localhost').searchParams
      if (!query.get('nextToken')) {
        res.setHeader('x-next-token', 'next+/=')
        return res.end(JSON.stringify([{ sandboxID: 'unrelated', state: 'running' }]))
      }
      if (state.listError || query.get('nextToken') !== 'next+/=') return res.writeHead(503).end()
      return res.end(JSON.stringify(state.omit ? [] : [{ sandboxID: cubeId, state: state.vm }]))
    }
    if (req.url === `/v2/sandboxes/${cubeId}/connect` && req.method === 'POST') {
      state.connects++
      if (state.error) return res.writeHead(state.error).end(JSON.stringify({ message: 'failed' }))
      state.vm = 'running'
      return res.end(JSON.stringify({ sandboxID: cubeId, envdVersion: '0.2.10' }))
    }
    if (req.url === `/sandboxes/${cubeId}/pause`) {
      state.pauses++
      state.vm = 'paused'
      return res.writeHead(204).end()
    }
    if (req.url === `/sandboxes/${cubeId}/timeout`) {
      state.renewals++
      return res.writeHead(state.vm === 'missing' ? 404 : 204).end()
    }
    if (req.url === `/sandboxes/${cubeId}`) {
      if (state.detailError) return res.writeHead(503).end('{}')
      if (state.vm === 'missing') return res.writeHead(404).end('{}')
      if (req.method === 'DELETE') {
        state.deletes++
        state.vm = 'missing'
        return res.writeHead(204).end()
      }
      return res.end(JSON.stringify({ state: state.vm, sandboxID: cubeId, templateID: 'immutable-template-id' }))
    }
    if (req.headers['e2b-sandbox-id'] !== cubeId || req.headers['e2b-traffic-access-token'] !== traffic) {
      return res.writeHead(401).end('{}')
    }
    if (req.url === '/init') {
      state.inits++
      let body = ''
      req.on('data', chunk => { body += chunk })
      return req.on('end', () => {
        envdToken = JSON.parse(body).accessToken
        res.writeHead(204).end()
      })
    }
    if (req.url?.startsWith('/files?') && req.method === 'POST') {
      req.on('data', chunk => { state.patch += chunk })
      return req.on('end', () => res.end(JSON.stringify([{ path: '/tmp/ares-web.patch.yml' }])))
    }
    if (req.url === '/api/workspace/create') {
      return res.end(JSON.stringify({ result: { ok: true, value: { workspace: { id: 'ws' } } } }))
    }
    if (req.url === '/process.Process/List') {
      if (req.headers['x-access-token'] !== envdToken || req.headers['e2b-sandbox-port'] !== '49983') {
        return res.writeHead(401).end('{}')
      }
      state.lists++
      return res.end(JSON.stringify({ processes: [{ pid: state.dshPid, config: { cmd: '/bin/bash', args: ['-c', 'exec /opt/dsh/node_modules/.bin/dsh --profile web'] } }] }))
    }
    if (req.url === launchPath) {
      if (state.vm === 'missing') return res.writeHead(404).end()
      state.logins++
      state.login = req.headers.cookie ?? ''
      return res.writeHead(302, { 'set-cookie': 'dsh=renewed; Path=/; HttpOnly' }).end()
    }
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      if (state.expireCookie) {
        state.expireCookie = false
        return res.writeHead(401).end('{}')
      }
      state.lastSession = req.headers.cookie ?? ''
      return res.end(JSON.stringify({ result: { ok: true, value: { items: [], total: 0 } } }))
    }
    res.writeHead(404).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const cfg = { apiUrl: url, proxyUrl: url, apiKey: 'fixture', template, pluginMode: true }
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })

  const defaultSandboxes = new Sandboxes(db)
  await defaultSandboxes.ensure()
  const seedLease = await env.acquire(user)
  const claimed = await defaultSandboxes.claim(user, seedLease.holder)
  await db.rows('UPDATE sandboxes SET backup_enabled=? WHERE sandbox_id=?', backupEnabled ? 1 : 0, user)
  if (seeded) {
    await defaultSandboxes.update(user, claimed.leaseEpoch, {
      state: 'paused',
      cubeSandboxId: cubeId,
      templateId: template,
      dshPid,
      launchPath,
      vmCreatedAt: 100,
      envdTokenEnc: key.seal(envdToken, 'envd:' + cubeId),
      trafficTokenEnc: key.seal(traffic, 'traffic:' + user + ':' + cubeId),
    })
  }
  await seedLease.release()

  const guestBackup = backupEnabled ? {
    async init(h: { sandboxId?: string; user: string }, epoch: string | number | bigint) {
      await defaultSandboxes.update(h.sandboxId ?? h.user, Number(epoch), { repoInitialized: true })
    },
    async start() {},
    async stop() {},
    async refresh() {},
    async restore(_handle: unknown, _epoch: unknown, snapshot: string) { state.restored.push(snapshot) },
    async snapshot(h: { sandboxId?: string; user: string }, epoch: string | number | bigint) {
      const id = 'a'.repeat(64)
      await defaultSandboxes.update(h.sandboxId ?? h.user, Number(epoch), { lastSnapshotId: id })
      return { snapshotId: id, skippedLargeFiles: 0 }
    },
  } : undefined

  function processPool(activeCount = 1, coldStart = false, sandboxes = defaultSandboxes) {
    const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, sandboxes, key, undefined, 0)
    if (coldStart) {
      runtime.control.startDshAndWait = async () => { state.starts++; return { dshPid, launchPath } }
    } else {
      runtime.create = async () => { state.creates++; throw Error('archive-rebuild') }
    }
    runtime.control.stopDsh = async () => { state.stops++ }
    return new AccountSandboxPool({
      runtime, sandboxes, sealBox: key, guestBackup,
      getUserSessionState: () => ({ activeCount, lastActiveAt: state.now }),
      clock: () => state.now,
      idleTimeoutMs: 60000, syncIntervalMs: 30000, renewIntervalMs: 15000,
      native: { enabled: () => true, earlyMs: 1000, batchSize: 2, environments: env },
    })
  }
  return { processPool, db, sandboxes: defaultSandboxes, state, user, id: cubeId, env, cfg, key }
}

it('probes only the failed VM, coalesces failures and ignores unavailable or superseded bindings', async t => {
  const { processPool, state, user, id, sandboxes, db } = await fixture(t, true, true)
  const pool = processPool()
  await pool.wake(user)
  const probe = t.mock.method(CubeSandboxRuntime.prototype, 'probeState', async () => 'unknown' as const)
  const check = () => pool.checkMissing(user, user, id)
  assert.deepEqual(await Promise.all([check(), check()]), [false, false])
  assert.equal(probe.mock.callCount(), 1)
  assert.equal(state.pages, 0)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, id)
  probe.mock.mockImplementation(async () => {
    await db.rows('UPDATE sandboxes SET cube_sandbox_id=?,lease_epoch=lease_epoch+1 WHERE sandbox_id=?', 'new', user)
    return 'missing'
  })
  assert.equal(await check(), false)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, 'new')
  await pool.resolveActive(user)
  await pool.shutdownAll()
})

for (const background of [false, true]) {
  it('recovers a lost running VM from its exact snapshot once, reconciled=' + background, async t => {
    const { processPool, state, db, user, id } = await fixture(t, true, true)
    const pool = processPool(1, true)
    await pool.wake(user)
    const snapshot = 'b'.repeat(64)
    await db.rows('UPDATE sandboxes SET last_snapshot_id=? WHERE sandbox_id=?', snapshot, user)
    state.vm = 'missing'
    state.omit = true
    if (background) await pool.tick()
    const recover = () => pool.recoverLost(user, user, undefined, background ? undefined : id)
    const [first, second] = await Promise.all([recover(), recover()])
    assert.ok(first && second)
    assert.notEqual(first.handle.id, id)
    assert.equal(first.handle.id, second.handle.id)
    assert.equal(state.creates, 1)
    assert.deepEqual(state.restored, [snapshot])
    await pool.sleep(user)
    assert.equal(await pool.recoverLost(user, user), null)
    assert.equal(state.creates, 1)
    await pool.shutdownAll()
  })
}

it('recovers a peer route when the old VM disappears before the DSH handshake', async t => {
  const { processPool, state, user, id } = await fixture(t, true, true)
  const first = processPool()
  await first.wake(user)
  const peer = processPool(1, true)
  state.vm = 'missing'
  const grant = { user, accessToken: async () => 'fixture-oauth', expired: () => false }
  const active = await peer.resolveActive(user, grant)
  assert.ok(active && active.handle.id !== id)
  assert.equal(state.creates, 1)
  await first.shutdownAll()
  await peer.shutdownAll()
})

it('reports a restoration in progress as waking on the other gateway', async t => {
  const { processPool, user, db } = await fixture(t)
  await db.rows("UPDATE sandboxes SET sandbox_state='restoring',restore_deadline=datetime('now','+5 minutes') WHERE sandbox_id=?", user)
  assert.equal((await processPool().getSharedStatus(user)).state, 'waking')
})

it('retains a confirmed loss after a failed allocation but respects a later deliberate stop', async t => {
  const { processPool, state, user, id } = await fixture(t, true, true)
  const pool = processPool(1, true)
  await pool.wake(user)
  state.vm = 'missing'
  t.mock.method(CubeSandboxRuntime.prototype, 'create', async () => { throw Error('capacity') }, { times: 1 })
  await assert.rejects(pool.recoverLost(user, user, undefined, id), /capacity/)
  assert.ok(await pool.recoverLost(user, user))
  await pool.forceStop(user)
  assert.equal(await pool.recoverLost(user, user), null)
  assert.equal(state.creates, 1)
  await pool.shutdownAll()
})

it('never creates an empty replacement for a lost persistent VM with no recovery point', async t => {
  const { processPool, db, state, user, id } = await fixture(t, true, true)
  const pool = processPool(1, true)
  await pool.wake(user)
  await db.rows('UPDATE sandboxes SET last_snapshot_id=NULL WHERE sandbox_id=?', user)
  state.vm = 'missing'
  assert.equal(await pool.recoverLost(user, user, undefined, id), null)
  await assert.rejects(pool.wake(user), /sandbox-recovery-unavailable/)
  assert.equal(state.creates, 0)
  await pool.shutdownAll()
})

it('does not return a stale local VM when explicitly woken after external termination', async t => {
  const { processPool, state, user } = await fixture(t, true, true)
  const pool = processPool(1, true)
  await pool.wake(user)
  state.vm = 'missing'
  state.error = 404
  await pool.wake(user)
  assert.equal(state.creates, 1)
  assert.equal(state.pages, 0)
  await pool.shutdownAll()
})

it('resumes a paused sandbox from unified sandboxes row across gateway restart', async t => {
  const { processPool, sandboxes, state, user, id: cubeId } = await fixture(t)
  const first = processPool()
  assert.equal((await first.wake(user)).handle.id, cubeId)
  await first.sleep(user)
  const row = await sandboxes.get(user)
  assert.equal(row?.state, 'paused')
  assert.equal(row?.cubeSandboxId, cubeId)
  await first.shutdownAll()
  const second = processPool()
  assert.equal((await second.wake(user)).handle.id, cubeId)
  assert.equal(state.creates + state.deletes, 0)
  assert.equal(state.connects, 2)
  await second.shutdownAll()
})

it('issues an instance-bound model relay token from in-memory handle.envdToken', async t => {
  const { cfg, sandboxes, key, user } = await fixture(t, false)
  const providers = { 'minimax-cn': { upstreamBaseUrl: 'https://model.invalid', upstreamApiKey: 'fixture' } }
  const proxy = new ModelProxy({ providers })
  const runtime = new CubeSandboxRuntime(
    { ...cfg, pluginMode: false, modelProxyUrl: 'https://relay.invalid' }, 360000, path.resolve('guest'), proxy, sandboxes, key, undefined, 0,
  )
  const attach = t.mock.method(runtime.control, 'attach')
  const handle = await runtime.create(user, { sandboxId: 'job-1' })
  t.after(() => runtime.detach(handle))
  assert.ok(handle.envdToken)
  const expected = new ModelProxy({ providers }).issueToken(user, handle.id, handle.envdToken)
  assert.equal(attach.mock.calls[0]!.arguments[2].MINIMAX_CN_API_KEY, expected)
})

it('takes over a fresh live VM across replicas with encrypted credentials on sandboxes', async t => {
  const { processPool, state, user, id, sandboxes, db } = await fixture(t, false)
  const first = processPool(1, true)
  const grant = { user, accessToken: async () => 'first-login', expired: () => false }
  const original = await first.wake(user, grant)
  const row = await sandboxes.get(user)
  assert.equal(row?.state, 'running')
  assert.equal(row?.cubeSandboxId, id)
  assert.match(row?.envdTokenEnc ?? '', /^v1:/)
  assert.match(row?.trafficTokenEnc ?? '', /^v1:/)
  const rawRows = await db.rows('SELECT envd_token_enc, traffic_token_enc, dsh_cookie_enc FROM sandboxes WHERE sandbox_id=?', user)
  assert.doesNotMatch(JSON.stringify(rawRows), /first-login|fixture-|dsh=/)

  await first.shutdownAll()
  assert.equal(state.vm, 'running')

  const second = processPool()
  const fresh = { ...grant, accessToken: async () => 'second-login' }
  const [a, b] = await Promise.all([second.wake(user, fresh), second.wake(user, fresh)])
  assert.equal(a.handle, b.handle)
  assert.equal(a.handle.id, id)
  assert.equal(a.handle.createdAt, original.handle.createdAt)
  assert.equal(state.login, 'w3-sso=second-login')
  assert.equal(state.lastSession, 'dsh=renewed')
  assert.equal(state.logins, 2)
  await second.shutdownAll()
  assert.equal(state.creates, 1)
  assert.equal(state.inits, 1)
  assert.equal(state.starts, 1)
  assert.equal(state.connects, 0)
  assert.equal(state.pauses + state.deletes + state.stops, 0)
})

it('releases the transition lock immediately after wake so peer replicas attach without Sandbox.connect()', async t => {
  const { processPool, db, sandboxes, user, state, id } = await fixture(t)
  const first = processPool()
  await first.wake(user)
  await first.sync(user)
  const [lease] = await db.rows('SELECT holder, expires_ms FROM ac_environments WHERE account=?', user)
  assert.equal(lease!.holder, null)
  assert.equal(Number(lease!.expires_ms), 0)
  const second = processPool()
  const active = await second.wake(user)
  assert.equal(active.handle.id, id)
  assert.equal(state.connects, 1)
  await first.shutdownAll()
  assert.equal(state.deletes + state.stops + state.creates, 0)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, id)
  await second.shutdownAll()
  assert.equal(state.vm, 'running')
})

it('clears credentials across replicas when CubeSandbox confirms 404 loss on renew', async t => {
  const { processPool, state, user, sandboxes } = await fixture(t)
  const first = processPool()
  const a = await first.wake(user)
  const second = processPool()
  const b = await second.wake(user)
  a.handle.renewedAt = b.handle.renewedAt = state.now
  const renewalsBefore = state.renewals
  state.now += 16_000
  await second.tick()
  assert.equal(state.renewals, renewalsBefore + 1)
  assert.equal((await sandboxes.get(user))?.state, 'running')
  b.handle.renewedAt = state.now
  state.now += 16_000
  state.vm = 'missing'
  await second.tick()
  assert.equal(state.renewals, renewalsBefore + 2)
  assert.equal(second.getActive(user), null)
  const row = await sandboxes.get(user)
  assert.equal(row?.state, 'terminated')
  assert.equal(row?.cubeSandboxId, null)
  assert.equal(row?.envdTokenEnc, null)
  await first.shutdownAll()
  await second.shutdownAll()
})

for (const outcome of ['paused', 'unconfirmed', 'read failed']) {
  it('accounts for a resumed VM when process verification fails, rollback=' + outcome, async t => {
    const { db, sandboxes, id, user, state, processPool } = await fixture(t)
    const confirmed = outcome === 'paused'
    if (outcome === 'unconfirmed') t.mock.method(CubeSandboxRuntime.prototype, 'pause', async () => false)
    if (outcome === 'read failed') {
      const get = sandboxes.get.bind(sandboxes)
      t.mock.method(sandboxes, 'get', (key: string) => {
        if (state.vm === 'running') throw Error('db-unavailable')
        return get(key)
      })
    }
    state.dshPid++
    await assert.rejects(processPool(1, false, sandboxes).wake(user), /verify suspended/)
    assert.equal(state.vm, confirmed ? 'paused' : 'running')
    const runs = await db.rows('SELECT cube_sandbox_id,expires_ms FROM sandbox_runs WHERE ended_at IS NULL')
    assert.equal(runs.length, confirmed ? 0 : 1)
    if (!confirmed) {
      assert.equal(runs[0]?.cube_sandbox_id, id)
      assert.equal(runs[0]?.expires_ms, null)
    }
  })
}

it('keeps a live binding for retry after connect, process verification or DSH authentication fails', async t => {
  const { processPool, state, user, sandboxes, id } = await fixture(t, true, true)
  const first = processPool()
  await first.wake(user)
  await first.shutdownAll()
  const next = processPool(0)
  await next.tick()
  assert.equal(state.connects, 1)
  state.expireCookie = true
  state.error = 503
  await assert.rejects(next.wake(user))
  state.expireCookie = true
  state.error = 404
  await assert.rejects(next.wake(user))
  state.expireCookie = true
  state.error = 0
  state.dshPid++
  await assert.rejects(next.wake(user), /verify suspended/)
  state.dshPid--
  await assert.rejects(next.wake(user, {
    user, accessToken: async () => { throw Error('grant expired') }, expired: () => true,
  }), /grant expired/)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, id)
  assert.equal(state.creates + state.deletes + state.pauses, 0)
  state.expireCookie = true
  state.error = 404
  state.vm = 'missing'
  await assert.rejects(next.wake(user), /archive-rebuild/)
  assert.equal(state.creates, 1)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, null)
})

it('does not duplicate a live VM with incomplete connection details', async t => {
  const { processPool, state, user, db } = await fixture(t)
  await db.rows('UPDATE sandboxes SET envd_token_enc=NULL WHERE sandbox_id=?', user)
  state.vm = 'running'
  await assert.rejects(processPool().wake(user), /credentials unavailable/)
  assert.equal(state.connects + state.creates + state.deletes, 0)
})

it('hands off confirmed pauses across gateways with fresh DSH authentication and preserves pinned template', async t => {
  const { processPool, db, state, user, id, env, cfg } = await fixture(t)
  const first = processPool()
  const previous = await env.acquire(user)
  await assert.rejects(first.wake(user), OwnerBusy)
  assert.equal(state.connects, 0)
  await previous.release()
  const grant = { user, accessToken: async () => 'fixture-oauth', expired: () => false }
  const a = await first.wake(user, grant)
  assert.equal(a.handle.id, id)
  assert.equal(state.login, 'w3-sso=fixture-oauth')
  assert.equal(state.lastSession, 'dsh=renewed')
  await first.sleep(user)
  await first.shutdownAll()
  assert.equal(state.vm, 'paused')
  const rows = await db.rows('SELECT sandbox_id, cube_sandbox_id, envd_token_enc, traffic_token_enc FROM sandboxes WHERE sandbox_id=?', user)
  assert.equal(rows[0]?.cube_sandbox_id, id)
  assert.doesNotMatch(JSON.stringify(rows), /fixture-|dsh=|token=/)
  cfg.template = 'updated-template'
  const second = processPool()
  const b = await second.wake(user, { ...grant, accessToken: async () => 'new-login' })
  assert.equal(state.login, 'w3-sso=new-login')
  assert.equal(b.handle.id, id)
  assert.equal(b.handle.meta?.cubeTemplate, 'ac-dsh-warm')
  assert.equal(state.connects, 2)
  assert.equal(state.lists, 2)
  assert.equal(state.creates, 0)
  await second.sleep(user)
  await second.shutdownAll()
})

it('bounds secondary probes to eight and ignores unknown node state and ordinary inventory entries', async t => {
  const { cfg, sandboxes, key } = await fixture(t)
  const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, sandboxes, key)
  const ids = Array.from({ length: 22 }, (_, i) => 'vm' + i)
  t.mock.method(sandboxes, 'listActiveBindings', async () =>
    ids.map(id => ({ sandboxId: id, ownerSub: 'u', cubeSandboxId: id, state: 'running' as const })))
  t.mock.method(runtime.api, 'listSandboxes', async () =>
    new Map([['vm0', 'running'], ['vm1', 'paused'], ['vm2', 'pausing'], ['vm3', 'unknown']]))
  let active = 0, peak = 0
  const seen: string[] = []
  t.mock.method(runtime, 'probeState', async (id: string) => {
    seen.push(id)
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return id === 'vm21' ? 'missing' : 'unknown'
  })
  const { lost, running } = await runtime.reconcile()
  assert.deepEqual(seen, ids.slice(3))
  assert.equal(peak, 8)
  assert.deepEqual([...lost], ['vm21'])
  assert.deepEqual([...running], [['vm0', 'vm0']])
})

it('requires a detail 404 even when timeout renewal reports 404', async t => {
  const { cfg, sandboxes, key, state, id } = await fixture(t, false)
  const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, sandboxes, key)
  state.detailError = true
  await assert.rejects(runtime.extendById(id, 60000), /timeout HTTP 404/)
  state.detailError = false
  assert.equal(await runtime.extendById(id, 60000), false)
})

it('reconciles every 30 seconds, tolerates incomplete lists and clears only confirmed losses', async t => {
  const { processPool, state, sandboxes, user, id } = await fixture(t, true, true)
  const pool = processPool()
  await pool.wake(user)
  await pool.sleep(user)
  await pool.tick()
  assert.equal(state.pages, 2)
  state.now += 29_999
  await pool.tick()
  assert.equal(state.pages, 2)
  state.now++
  state.listError = true
  await pool.tick()
  assert.equal(state.pages, 4)
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, id)
  state.listError = false
  state.omit = true
  state.detailError = true
  state.now += 30_000
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'paused')
  state.detailError = false
  state.now += 30_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, id)
  state.vm = 'missing'
  state.now += 30_000
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'sleeping')
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, null)
  assert.equal(state.creates, 0)
})

it('pins the resolved template when a sandbox was created from an alias', async t => {
  const { cfg, user, sandboxes, key } = await fixture(t, false)
  const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, sandboxes, key, undefined, 0)
  const handle = await runtime.create(user, { ttlMs: 300000 })
  try {
    assert.equal(handle.meta?.cubeTemplate, 'immutable-template-id')
    assert.equal(handle.ttlMs, 300000)
  } finally {
    await runtime.destroy(handle)
  }
})
