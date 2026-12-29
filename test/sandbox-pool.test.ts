import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { Environments, openDatabase } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { BusinessTemplates } from '../src/agent/templates.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { SessionStore } from '../src/auth/sessions.js'
import { policyForMode, type LifecycleMode } from '../src/runtime/lifecycle-policy.js'
import { AccountSandboxPool, userManifestKey, type AccountPoolOptions } from '../src/runtime/pool.js'
import type { SandboxRuntime } from '../src/runtime/types.js'
import { handlePortalApi } from '../src/server/portal-api.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { GatewayCache } from '../src/storage/redis.js'
import { emptyWorkspaceRef } from '../src/storage/user-state.js'

const user = 'current'

// Exercise the real lease, policy, quota, checkpoint and portal code. Only the
// remote DSH, Cube operations and guest backup process are substituted.
async function fixture(t: TestContext, withGuest = true) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'ac-policy-pool-'))
  const db = await openDatabase(join(root.path, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const storage = new LocalFsStorage(join(root.path, 'storage'))
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const session = { activeCount: 1, lastActiveAt: Date.now() }
  const state = {
    now: session.lastActiveAt, creates: 0, connects: 0, snapshots: 0, destroys: 0, alarm: 0,
    failBackup: false, skippedLargeFiles: 0, capacity: true, canPause: true, busy: false, failExtendOnce: false,
  }
  const events: string[] = []
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url?.startsWith('/_ac/api/')) {
      try {
        const url = new URL(req.url, serviceUrl)
        if (!await handlePortalApi(req, res, url, user, { pool, storage, sessions })) res.writeHead(404).end()
      } catch (err) {
        res.writeHead(500).end(String(err))
      }
      return
    }
    req.resume()
    if (req.url === '/?token=test') {
      const value = req.headers.cookie === 'w3-sso=device-b' ? 'second' : 'ok'
      return res.writeHead(302, { 'set-cookie': 'dsh=' + value + '; Path=/' }).end()
    }
    if (req.headers.cookie !== 'dsh=ok') return res.writeHead(401).end()
    const items = req.url === '/api/session/list' ? [{ running: state.busy }]
      : req.url === '/api/schedule/list' && state.alarm ? [{ scheduledAt: new Date(state.alarm).toISOString() }] : []
    const value = req.url === '/api/workspace/create' ? { workspace: { id: 'ws' } } : { items, total: items.length }
    res.end(JSON.stringify({ result: { ok: true, value } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const serviceUrl = 'http://127.0.0.1:' + address.port
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    root.remove()
  })

  const runtime: SandboxRuntime = {
    provider: 'cubesandbox',
    async create(account, options) {
      state.creates++
      return {
        id: 'cube-' + state.creates, user: account,
        ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}),
        provider: 'cubesandbox', cubeSandboxId: 'cube-' + state.creates,
        serviceUrl, serviceToken: 'fixture', createdAt: state.now, renewedAt: state.now, ttlMs: options.ttlMs,
        workDir: '/home/user/workspace', dshHome: '/home/user/.dsh', meta: { cubeTemplate: 'interactive' },
      }
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=test' } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'unchanged', workEntries: 1, dshEntries: 0 } },
      async exportArchive(_handle, target) {
        assert.equal(target, 'dsh-state', 'workspace backups must remain in the guest')
        return zstdCompressSync(Buffer.alloc(1024))
      },
      async importArchive(_handle, target) { assert.equal(target, 'dsh-state') },
    },
    async pause() { events.push('pause'); return state.canPause },
    async connect() {
      state.connects++
      if (!state.capacity) throw Error('connect-409')
      return { connect: 3 }
    },
    async extend(handle) {
      if (state.failExtendOnce) {
        state.failExtendOnce = false
        throw Error('extend-failed')
      }
      events.push('extend-' + handle.ttlMs)
      handle.renewedAt = state.now
      return true
    },
    async destroy() { state.destroys++; events.push('destroy') },
  }
  const guestBackup: AccountPoolOptions['guestBackup'] = {
    async init(handle, epoch) {
      events.push('init')
      await sandboxes.update(handle.sandboxId ?? handle.user, Number(epoch), { repoInitialized: true })
    },
    async start() { events.push('start') },
    async stop() { events.push('stop') },
    async refresh() { events.push('refresh') },
    async snapshot(handle, epoch) {
      events.push('snapshot')
      if (state.failBackup) throw Error('snapshot-failed')
      const snapshotId = (++state.snapshots).toString(16).padStart(64, '0')
      // The restic proxy records the snapshot before acknowledging the guest.
      await sandboxes.update(handle.sandboxId ?? handle.user, Number(epoch), { lastSnapshotId: snapshotId })
      return { snapshotId, skippedLargeFiles: state.skippedLargeFiles }
    },
    async restore(_handle, _epoch, snapshotId) { events.push('restore-' + snapshotId) },
  }
  const makePool = (
    templates?: BusinessTemplates,
    governance?: UserGovernanceStore,
    extra?: Partial<AccountPoolOptions>,
  ) => new AccountSandboxPool({
    runtime, storage, sandboxes, templates, governance, guestBackup: withGuest ? guestBackup : undefined,
    getUserSessionState: () => session, clock: () => state.now,
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 420_000), earlyMs: 1000, batchSize: 2 },
    ...extra,
  })
  const pool = makePool()
  const url = serviceUrl + '/_ac/api/sandbox/policy'
  async function change(mode: LifecycleMode, backupEnabled?: boolean) {
    const current = await fetch(url)
    assert.equal(current.status, 200)
    const { version } = await current.json()
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, backupEnabled, expectedVersion: version, confirmDataLoss: true }),
    })
    assert.equal(res.status, 200, await res.text())
    assert.equal((await sandboxes.get(user))?.version, version + 1)
  }
  const activeRuns = () => db.rows('SELECT * FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', user)
  return { pool, makePool, state, session, events, sandboxes, change, activeRuns, db, storage, serviceUrl, runtime, guestBackup }
}

it('activity in a second sandbox does not advance the default sandbox activity or idle deadline', async t => {
  const { pool, state, session, sandboxes } = await fixture(t)
  await pool.wake(user)
  const second = await pool.createSandbox(user, 'Second')
  const firstActivity = (await sandboxes.get(user))!.lastActiveAt
  const firstDeadline = pool.getStatus(user).idleDeadline
  state.now += 15_000
  session.lastActiveAt = state.now
  pool.recordActivity(second.sandboxId)
  await pool.tick()
  assert.equal((await sandboxes.get(second.sandboxId))!.lastActiveAt, state.now)
  assert.equal((await sandboxes.get(user))!.lastActiveAt, firstActivity)
  assert.equal(pool.getStatus(user).idleDeadline, firstDeadline)
})

for (const takeover of [false, true]) {
  it('rechecks the running VM on destroy retry and releases only its own quota, takeover=' + takeover, async t => {
    const { pool, db, change, state, sandboxes, runtime, activeRuns } = await fixture(t)
    await change('kill')
    await pool.wake(user)
    const destroy = t.mock.method(runtime, 'destroy')
    destroy.mock.mockImplementationOnce(async () => { throw Error('delete failed') })
    await assert.rejects(pool.sleep(user), /delete failed/)
    assert.equal((await activeRuns()).length, 1)
    if (takeover) {
      const peer = await new Environments(db, 30_000).acquire(user)
      await sandboxes.claim(user, peer.holder, undefined, { bumpEpoch: false })
      await peer.release()
    }
    state.now += 6000
    await pool.tick()
    assert.equal(state.destroys, takeover ? 0 : 1)
    assert.equal((await sandboxes.get(user))?.state, takeover ? 'running' : 'terminated')
    assert.equal((await activeRuns()).length, takeover ? 1 : 0)
  })
}

it('binds a second grant on a shared running route without recycling a rejected cookie', async t => {
  const { pool } = await fixture(t)
  const grant = (token: string) => ({ user, accessToken: async () => token, expired: () => false })
  const a = grant('device-a'), b = grant('device-b')
  await pool.wake(user, a)
  assert.equal((await pool.resolveActive(user, b))?.dshCookie, 'dsh=second')
  pool.rejectWebCookie(b, 'dsh=second')
  assert.equal(await pool.resolveActive(user, b), null)
  assert.equal((await pool.resolveActive(user, a))?.dshCookie, 'dsh=ok')
  assert.equal(await pool.resolveActive(user, { ...b, user: 'other' }), null)
})

it('counts the default sandbox exactly once, including before its first wake', async t => {
  const { db, makePool, sandboxes } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const pool = makePool(undefined, governance)
  await governance.upsertUserPolicy(user, { maxSandboxes: 1 })
  await assert.rejects(pool.createSandbox(user, 'A'), { statusCode: 429 })
  assert.equal(await sandboxes.get(user), null)
  await governance.upsertUserPolicy(user, { maxSandboxes: 2 })
  await pool.createSandbox(user, 'A')
  await assert.rejects(pool.createSandbox(user, 'B'), { statusCode: 429 })
  await pool.wake(user)
  await assert.rejects(pool.createSandbox(user, 'C'), { statusCode: 429 })
  assert.equal((await sandboxes.listByOwner(user)).length, 2)
})

it('serializes two gateways competing for the last sandbox slot', async t => {
  const { db, makePool, sandboxes } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { maxSandboxes: 2 })
  const a = makePool(undefined, governance)
  const b = makePool(undefined, governance)
  await a.wake(user)
  const results = await Promise.allSettled([a.createSandbox(user, 'A'), b.createSandbox(user, 'B')])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const failure = results.find(result => result.status === 'rejected')
  assert.equal(failure?.reason.statusCode, 429)
  assert.equal((await sandboxes.listByOwner(user)).length, 2)
})

it('uses the bound developer profile for native alarms and honors an operator veto', async t => {
  const { makePool, db, state } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const pool = makePool(new BusinessTemplates(db, 'dev', 'developer'), governance)
  await pool.wake(user)
  state.alarm = state.now + 60_000
  assert.equal((await pool.sleep(user))?.nextWakeAt, state.alarm)
  state.now = state.alarm
  await governance.upsertUserPolicy(user, { scheduleEnabled: false })
  await pool.tick()
  assert.equal(state.connects, 0)
  await governance.deleteUserPolicy(user)
  await pool.tick()
  assert.equal(state.connects, 1)
})

for (const local of [true, false]) for (const canPause of [true, false]) {
  it(`rolls back a failed backup restart, local=${local}, pause confirmed=${canPause}`, async t => {
    const { pool, makePool, change, runtime, guestBackup, state, activeRuns, sandboxes, events } = await fixture(t)
    runtime.savePaused = runtime.saveRunning = async () => true
    runtime.detach = () => {}
    await change('pause')
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    runtime.recoverPaused = async () => ({ ...handle })
    const target = local ? pool : makePool()
    state.canPause = canPause
    events.length = 0
    const start = t.mock.method(guestBackup, 'start', async () => { throw Error('Guest backup start failed') })
    await assert.rejects(target.wake(user), /Guest backup start failed/)
    assert.equal(events.filter(event => event === 'pause').length, 1)
    assert.equal((await activeRuns()).length, canPause ? 0 : 1)
    assert.equal(state.destroys, 0)
    assert.equal((await sandboxes.get(user))?.cubeSandboxId, handle.id)
    start.mock.restore()
    if (!canPause) {
      state.capacity = false
      runtime.recoverPaused = async () => { throw Error('connect-409') }
      await assert.rejects(target.wake(user), /connect-409/)
      assert.equal((await activeRuns()).length, 1)
      state.capacity = true
      runtime.recoverPaused = async () => ({ ...handle })
    }
    assert.equal((await target.wake(user)).handle.id, handle.id)
    assert.equal((await activeRuns()).length, 1)
  })
}

it('keeps local attachment while a pause is being published', async t => {
  const { pool, runtime, sandboxes, change } = await fixture(t)
  await change('pause')
  await pool.wake(user)
  const detach = t.mock.fn()
  runtime.detach = detach
  const update = sandboxes.update.bind(sandboxes)
  t.mock.method(sandboxes, 'update', async (...args: Parameters<typeof update>) => {
    if (args[2].state === 'paused') await pool.getSharedStatus(user)
    return update(...args)
  })
  await pool.sleep(user)
  assert.equal(pool.getStatus(user).state, 'paused')
  assert.equal(detach.mock.callCount(), 0)
})

it('uses the same template idle time locally and remotely without governance overrides', async t => {
  const { db, makePool, sandboxes } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, idle_pause_sec INTEGER)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dsh-dev',1,1200)")
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  const pool = makePool(templates)
  const { handle } = await pool.wake(user)
  const { lastActiveAt } = (await sandboxes.get(user))!
  assert.equal((await pool.getSharedStatus(user)).idleDeadline, Math.max(lastActiveAt, handle.createdAt) + 1_200_000)
  assert.equal((await makePool(templates).getSharedStatus(user)).idleDeadline, lastActiveAt + 1_200_000)
})

for (const paused of [false, true]) {
  it('drops revoked timing overrides on a cached VM, paused=' + paused, async t => {
    const { db, makePool, state, sandboxes } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    const templates = new BusinessTemplates(db, 'dev', 'developer')
    await governance.upsertUserPolicy(user, { idlePolicy: 'pause', idlePauseSec: 60, pauseRetentionSec: 60 })
    const pool = makePool(templates, governance)
    await pool.wake(user)
    if (paused) await pool.sleep(user)
    await governance.deleteUserPolicy(user)
    state.now = (await sandboxes.get(user))!.lastActiveAt + 65_000
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, paused ? 'paused' : 'running')
    if (!paused) assert.equal((await pool.getSharedStatus(user)).idleDeadline, state.now - 65_000 + 900_000)
  })
}

for (const idlePolicy of ['none', 'kill'] as const) {
  it('keeps a temporary ' + idlePolicy + ' rule out of the saved default policy', async t => {
    const { db, makePool, sandboxes, state } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    const templates = new BusinessTemplates(db, 'dev', 'developer')
    const pool = makePool(templates, governance)
    await governance.upsertUserPolicy(user, { idlePolicy, idlePauseSec: 1800 })
    await pool.wake(user)
    state.now = (await sandboxes.get(user))!.lastActiveAt
    assert.equal((await pool.getSharedStatus(user)).idleDeadline, idlePolicy === 'none' ? null : state.now + 1_800_000)
    await governance.deleteUserPolicy(user)
    for (const gateway of [pool, makePool(templates, governance)]) {
      assert.equal((await gateway.getSharedStatus(user)).idleDeadline, state.now + 900_000)
    }
    state.now += 900_000
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, 'paused')
  })
}

it('does not evict a protected default sandbox to make room for a second one', async t => {
  const { db, makePool, state } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { tierCode: 'vip' })
  const pool = makePool(new BusinessTemplates(db, 'dev', 'developer'), governance)
  await pool.wake(user)
  state.now += 100_000
  const second = await pool.createSandbox(user, 'Second', 'developer')
  await pool.setSandboxPolicy(user, { ...policyForMode('pause'), backupEnabled: false }, 1, second.sandboxId)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE principal_id=?', user)
  await assert.rejects(pool.wake(user, undefined, second.sandboxId), /quota-exceeded/)
  assert.equal(pool.getStatus(user).state, 'running')
})

for (const change of ['policy', 'activity', 'remote activity', 'retention']) {
  it('rechecks ' + change + ' after acquiring the transition lock', async t => {
    const { db, makePool, state, runtime, sandboxes } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    const templates = new BusinessTemplates(db, 'dev', 'developer')
    const pool = makePool(templates, governance)
    const { handle } = await pool.wake(user)
    const remote = change === 'remote activity'
    const scanner = remote ? makePool(templates, governance) : pool
    const extend = t.mock.fn(async () => true)
    runtime.extendById = extend
    runtime.resolveRunning = async () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
    runtime.attachRunning = async () => ({ ...handle })
    if (change === 'retention') await pool.sleep(user)
    state.now += change === 'retention' ? 86_405_000 : 905_000
    const acquire = Environments.prototype.acquire
    let raced = false
    t.mock.method(Environments.prototype, 'acquire', async function (this: Environments, key: string) {
      if (key === user) {
        raced = true
        if (change === 'policy') await governance.upsertUserPolicy(user, { idlePolicy: 'kill', idlePauseSec: 7200 })
        else if (change === 'retention') await governance.upsertUserPolicy(user, { pauseRetentionSec: 0 })
        else if (remote) await sandboxes.touch(new Map([[user, state.now]]))
        else pool.recordActivity(user)
      }
      return acquire.call(this, key)
    })
    await scanner.tick()
    assert.ok(raced)
    assert.equal((await sandboxes.get(user))?.state, change === 'retention' ? 'paused' : 'running')
    if (remote) assert.equal(extend.mock.callCount(), 1)
    assert.equal(state.destroys, 0)
  })
}

it('does not resolve per-instance idle rules for the list or connection heartbeat', async t => {
  const { db, makePool } = await fixture(t)
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  const governance = new UserGovernanceStore(db)
  const pool = makePool(templates, governance)
  await pool.wake(user)
  const policy = t.mock.method(governance, 'profilePolicy')
  for (const gateway of [pool, makePool(templates, governance)]) {
    assert.equal((await gateway.listSandboxes(user))[0]?.state, 'running')
    assert.equal((await gateway.getSharedStatus(user, user, 'summary')).state, 'running')
  }
  assert.equal(policy.mock.callCount(), 0)
  assert.ok((await pool.getSharedStatus(user)).idleDeadline)
  assert.equal(policy.mock.callCount(), 1)
})

it('keeps other sandboxes visible and a cached pause safe when the default template is disabled', async t => {
  const { db, makePool, sandboxes, state } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dev',0,1),('standard','std',1,1)")
  const pool = makePool(new BusinessTemplates(db, 'dev', 'developer'), new UserGovernanceStore(db))
  const second = await pool.createSandbox(user, 'Second')
  assert.deepEqual((await pool.listSandboxes(user)).map(s => s.sandboxId), [user, second.sandboxId])
  assert.deepEqual((await pool.listProfiles()).map(p => p.code), ['standard'])
  await assert.rejects(pool.wake(user), /disabled/)
  await db.rows('UPDATE business_templates SET enabled=1')
  await pool.wake(user)
  await pool.sleep(user)
  await db.rows('UPDATE business_templates SET enabled=0')
  assert.deepEqual(await pool.listProfiles(), [])
  state.now += 90_000_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('keeps a remote VM alive without reclaiming it when its template is disabled', async t => {
  const { db, makePool, runtime, state, sandboxes } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dsh-dev',1)")
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  const governance = new UserGovernanceStore(db)
  const { handle } = await makePool(templates, governance).wake(user)
  runtime.resolveRunning = async () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
  const extend = t.mock.fn(async () => true)
  runtime.extendById = extend
  await db.rows('UPDATE business_templates SET enabled=0')
  state.now += 1_000_000
  await makePool(templates, governance).tick()
  assert.equal(extend.mock.callCount(), 1)
  assert.equal((await sandboxes.get(user))?.state, 'running')
})

it('renews remote instances while one expired-command sweep is still pending', async t => {
  const { db, makePool, pool, runtime, state } = await fixture(t)
  const { handle } = await pool.wake(user)
  const leader = makePool()
  runtime.resolveRunning = async () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
  const extend = t.mock.fn(async () => true)
  runtime.extendById = extend
  const resume = Promise.withResolvers<void>()
  const rows = db.rows.bind(db)
  let deletes = 0
  t.mock.method(db, 'rows', async (sql: string, ...args: (string | number | null)[]) => {
    if (sql.startsWith('DELETE FROM ac_sandbox_jobs')) { deletes++; await resume.promise }
    return rows(sql, ...args)
  })
  state.now += 65_000
  const tick = leader.tick()
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(extend.mock.callCount(), 1)
    state.now += 65_000
    const next = leader.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(extend.mock.callCount(), 2)
    assert.equal(deletes, 1)
    resume.resolve()
    await next
  } finally { resume.resolve(); await tick }
})

it('publishes user activity before a peer attaches to an already running VM', async t => {
  const { db, makePool, runtime, sandboxes, state } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  await governance.upsertUserPolicy(user, { idlePolicy: 'kill', idlePauseSec: 900 })
  const pool = makePool(templates, governance)
  const { handle } = await pool.wake(user)
  runtime.attachRunning = async () => ({ ...handle })
  const peer = makePool(templates, governance)
  state.now = (await sandboxes.get(user))!.lastActiveAt + 899_999
  peer.recordActivity(user)
  await peer.wake(user)
  state.now += 2
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'running')
  assert.equal(state.destroys, 0)
})

for (const pauseAgain of [false, true]) {
  it('checks a cached pause before renewing a peer-resumed VM, paused again=' + pauseAgain, async t => {
    const { pool, makePool, runtime, sandboxes, change, state } = await fixture(t)
    await change('pause', false)
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    state.now += 960_000 // Older than the idle timeout, with no Redis activity to mask a stale DB timestamp.
    runtime.recoverPaused = async () => ({ ...handle })
    const peer = makePool()
    await peer.wake(user)
    assert.equal((await sandboxes.get(user))!.lastActiveAt, state.now)
    runtime.resolveRunning = async () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
    runtime.attachRunning = async () => ({ ...handle })
    const extend = t.mock.fn(async (_id: string, _ttl: number) => true)
    runtime.extendById = extend
    if (pauseAgain) {
      const list = sandboxes.listRunning.bind(sandboxes)
      t.mock.method(sandboxes, 'listRunning', async (...args: Parameters<typeof list>) => {
        const page = await list(...args)
        await peer.sleep(user)
        return page
      })
    }
    // No traffic or status lookup on the leader after the other gateway resumes the VM.
    state.now += 65_000
    await pool.tick()
    assert.equal(extend.mock.callCount(), pauseAgain ? 0 : 1)
    if (!pauseAgain) assert.equal(extend.mock.calls[0]!.arguments[0], handle.id)
    assert.equal((await sandboxes.get(user))?.state, pauseAgain ? 'paused' : 'running')
    assert.equal(state.destroys, 0)
  })
}

for (const first of ['status', 'sync', 'sleep', 'turn']) {
  it('revalidates a peer-resumed pause before ' + first, async t => {
    const { pool, makePool, runtime, sandboxes, change, events } = await fixture(t)
    await change('pause')
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    runtime.recoverPaused = runtime.attachRunning = async () => ({ ...handle })
    const peer = makePool()
    await peer.wake(user)
    const saved = await peer.sync(user)
    if (first === 'status') assert.equal((await pool.getSharedStatus(user)).state, 'running')
    if (first === 'turn') {
      await pool.turnCompleted(user)
      assert.equal((await pool.getSharedStatus(user)).lastSyncReason, 'manual')
    } else if (first !== 'sleep') assert.equal((await pool.sync(user))?.revision, saved!.revision + 1)
    await pool.sleep(user)
    assert.equal((await sandboxes.get(user))?.state, 'paused')
    assert.equal(events.filter(e => e === 'pause').length, 2)
  })
}

for (const [saved, backup, beforeWake, expected] of [
  ['pause', false, false, 'paused'],
  ['none', false, false, 'running'],
  ['pause', false, true, 'paused'],
  ['pause', true, false, 'terminated'],
] as const) {
  it(`resolves idle kill against ${saved}, backup=${backup}, beforeWake=${beforeWake}`, async t => {
    const { makePool, db, state, sandboxes } = await fixture(t)
    await db.rows(`CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN,
      workspace_backup BOOLEAN, user_policy_mutable BOOLEAN, default_idle_policy TEXT, idle_pause_sec INTEGER)`)
    await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-standard',1,?,0,?,1800)", Number(backup), saved)
    const governance = new UserGovernanceStore(db)
    const pool = makePool(new BusinessTemplates(db, 'dsh-standard', 'standard'), governance)
    const override = () => governance.upsertUserPolicy(user, { idlePolicy: 'kill', idlePauseSec: 900 }, 'ops')
    if (beforeWake) await override()
    await pool.wake(user)
    if (!beforeWake) await override()
    const lastActive = (await sandboxes.get(user))!.lastActiveAt
    const deadline = expected === 'running' ? null : Math.max(lastActive, state.now) + 900_000
    assert.equal((await pool.getSharedStatus(user)).idleDeadline, deadline)
    const peer = makePool(new BusinessTemplates(db, 'dsh-standard'), governance)
    assert.equal((await peer.getSharedStatus(user)).idleDeadline, expected === 'running' ? null : lastActive + 900_000)
    state.now = Math.max(lastActive, state.now) + 899_999
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, 'running')
    state.now++
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, expected)
    assert.equal(state.destroys, backup ? 1 : 0)
    assert.equal(state.snapshots, backup ? 1 : 0)
  })
}

it('keeps unarchived files when a persistent sandbox is put to sleep from either UI', async t => {
  const { pool, change, serviceUrl, state, sandboxes } = await fixture(t)
  await change('standalone', false)
  await pool.wake(user)
  state.canPause = false
  await assert.rejects(pool.sleep(user))
  assert.equal(state.destroys, 0)
  state.canPause = true
  const res = await fetch(serviceUrl + '/_ac/api/sleep', { method: 'POST' })
  assert.equal(res.status, 200)
  assert.equal((await sandboxes.get(user))?.state, 'paused')
  assert.equal(state.destroys, 0)
})

it('keeps a governed standalone sandbox alive until an explicit pause override applies', async t => {
  const { makePool, db, state } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const pool = makePool(new BusinessTemplates(db, 'dsh-dev', 'developer'), governance)
  await pool.wake(user)
  await pool.setSandboxPolicy(user, { ...policyForMode('standalone'), backupEnabled: false }, 1)
  state.now += 900_001
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'running')
  await governance.upsertUserPolicy(user, { idlePolicy: 'pause', idlePauseSec: 900 })
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'paused')
  assert.equal(state.destroys, 0)
})

it('requires the selected template before creating a sandbox and reserves its own resources', async t => {
  const { db, makePool, runtime, state, sandboxes, activeRuns } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { profileCode: 'developer', memMb: 3072 }, 'ops')
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dsh-dev',0)")
  const pool = makePool(new BusinessTemplates(db, 'dsh-standard'), governance)
  await assert.rejects(pool.wake(user), /missing, invalid or disabled/)
  assert.equal(state.creates, 0)
  assert.equal(await sandboxes.get(user), null)
  await db.rows('UPDATE business_templates SET enabled=1')
  const create = t.mock.method(runtime, 'create')
  const { handle } = await pool.wake(user)
  assert.equal(handle.profileCode, 'developer')
  assert.equal(create.mock.calls[0]!.arguments[1].template, 'dsh-dev')
  const [run] = await activeRuns()
  assert.equal(run?.cpu_mcpu, 2000)
  assert.equal(run?.mem_mb, 3072)
})

it('keeps the explicit sandbox profile when the user default changes', async t => {
  const { db, makePool, change } = await fixture(t)
  await change('pause')
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { profileCode: 'developer' }, 'ops')
  const pool = makePool(new BusinessTemplates(db, 'dsh-standard'), governance)
  assert.equal((await pool.wake(user)).handle.profileCode, 'standard')
})

it('keeps a new standard sandbox and snapshots its files after the first turn', async t => {
  const { makePool, db, sandboxes, state } = await fixture(t)
  const pool = makePool(new BusinessTemplates(db, 'dsh-standard'))
  const preview = await pool.getSandboxPolicy(user)
  assert.equal(await sandboxes.get(user), null)
  const { handle } = await pool.wake(user)
  await pool.turnCompleted(user)
  assert.equal(state.destroys, 0)
  assert.deepEqual(preview, { ...policyForMode('pause'), version: 0, profileCode: 'standard' })
  const row = await sandboxes.get(user)
  assert.ok(row?.lastSnapshotId)
  assert.equal(row.state, 'running')
  assert.equal(row.sandboxId, user)
  assert.equal(row.cubeSandboxId, handle.id)
  assert.equal(row.ephemeral, false)
  assert.equal(row.idlePolicy, 'pause')
  assert.equal(row.backupEnabled, true)
  assert.equal(row.sessionPersist, true)
  assert.equal(row.version, 1)
})

it('honors an assigned batch template on first wake and retains its temporary lifecycle', async t => {
  const { makePool, db, sandboxes, state } = await fixture(t)
  const pool = makePool(new BusinessTemplates(db, 'dsh-batch', 'batch'))
  await pool.wake(user)
  const row = await sandboxes.get(user)
  assert.equal(row?.profileCode, 'batch')
  assert.equal(row.poolLabel, 'sdk-batch')
  assert.equal(row.sessionPersist, false)
  await pool.turnCompleted(user)
  assert.equal(state.destroys, 1)
  assert.equal(state.snapshots, 0)
})

it('does not overwrite an existing sandbox policy when claiming it with a template', async t => {
  const { makePool, db, change, sandboxes } = await fixture(t, false)
  await change('pause', false)
  const pool = makePool(new BusinessTemplates(db, 'dsh-standard'))
  await pool.wake(user)
  const row = await sandboxes.get(user)
  assert.equal(row?.backupEnabled, false)
  assert.equal(row.version, 1)
})

it('counts split DSH data, rejects foreign manifests and reports missing workspace archives as 404', async t => {
  const { storage, serviceUrl } = await fixture(t)
  const manifest = {
    user, revision: 1, workspaceBlob: emptyWorkspaceRef(),
    indexBlob: await storage.putJson('index', { files: [], sessions: [] }),
    dshStateBlob: { bytes: 5 }, sessionBlobs: [{ bytes: 8 }, { bytes: 6 }],
  }
  const overview = () => fetch(serviceUrl + '/_ac/api/overview').then(res => res.json())
  const download = () => fetch(serviceUrl + '/_ac/api/files/download?path=note')
  await storage.putJson(userManifestKey(user), manifest)
  assert.equal((await overview()).manifest.dshStateBytes, 19)
  const sync = () => fetch(serviceUrl + '/_ac/api/sync', { method: 'POST' }).then(res => res.json())
  const legacy = await sync()
  assert.equal(legacy.includesFiles, false)
  assert.equal(legacy.includesSessions, true)
  await storage.putJson(userManifestKey(user), { ...manifest, guestSnapshot: 'a'.repeat(64), sessionPersist: false })
  const snapshot = await sync()
  assert.equal(snapshot.includesFiles, true)
  assert.equal(snapshot.includesSessions, false)
  const missing = await download()
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { error: 'sandbox-archive-unavailable' })
  await storage.putJson(userManifestKey(user), { ...manifest, user: 'other' })
  assert.equal((await overview()).manifest, null)
  assert.equal((await download()).status, 404)
})

it('hot-switches modes in place and keeps standalone running beyond the old idle limit', async t => {
  const { pool, change, events, state } = await fixture(t)
  await change('ephemeral')
  const { handle } = await pool.wake(user)
  assert.equal(handle.ttlMs, 300_000)
  await change('standalone')
  assert.ok(events.includes('init') && events.includes('start'))
  assert.ok(events.includes('extend-86400000'))
  state.now += 3_600_000
  await pool.tick()
  assert.equal(pool.getStatus(user).idleDeadline, null)
  assert.equal(pool.getStatus(user).state, 'running')
  await change('pause')
  await change('kill')
  assert.ok(events.includes('extend-2100000'))
  assert.equal(pool.getActive(user)?.handle.id, handle.id)
  assert.equal(state.creates, 1)
  assert.equal(state.destroys, 0)
  await change('ephemeral')
  assert.ok(events.includes('stop'))
  await pool.turnCompleted(user)
  assert.equal(state.destroys, 1)
})

it('rolls back backup activation on an incompatible guest without losing the instance', async t => {
  const { pool, guestBackup, change, sandboxes, state, events } = await fixture(t)
  await change('pause', false)
  const { handle } = await pool.wake(user)
  t.mock.method(guestBackup, 'start', async () => { throw Error('sandbox-backup-unavailable') })
  await assert.rejects(pool.setSandboxPolicy(user, policyForMode('pause'), 1), /sandbox-backup-unavailable/)
  assert.equal((await sandboxes.get(user))!.backupEnabled, false)
  assert.equal(pool.getActive(user)?.handle.id, handle.id)
  assert.ok(events.includes('stop'))
  assert.equal(state.destroys, 0)
})

it('restores the previous policy and timeout when a hot change is rejected by Cube', async t => {
  const { pool, state, change, sandboxes } = await fixture(t)
  await change('ephemeral')
  const { handle } = await pool.wake(user)
  state.failExtendOnce = true
  await assert.rejects(pool.setSandboxPolicy(user, policyForMode('kill'), 1), /extend-failed/)
  const row = await sandboxes.get(user)
  assert.ok(row?.ephemeral && !row.backupEnabled)
  assert.equal(handle.ttlMs, 300_000)
  assert.equal(pool.getActive(user)?.handle.id, handle.id)
  assert.equal(state.destroys, 0)
})

it('releases a paused reservation and checks quota again before reconnecting', async t => {
  const { pool, change, state, activeRuns, db, sandboxes } = await fixture(t)
  await change('pause')
  const original = await pool.wake(user)
  const [before] = await activeRuns()
  assert.ok(before)
  state.now += 900_000
  state.canPause = false
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'running')
  assert.equal((await activeRuns()).length, 1)
  state.canPause = true
  state.now += 60_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'paused')
  assert.equal((await activeRuns()).length, 0)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=0 WHERE principal_id=?', user)
  await assert.rejects(pool.wake(user), /quota-exceeded/)
  assert.equal(state.connects, 0)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE principal_id=?', user)
  assert.equal((await pool.wake(user)).handle.id, original.handle.id)
  const runs = await activeRuns()
  assert.equal(runs.length, 1)
  assert.notEqual(runs[0]!.run_id, before.run_id)
  assert.equal(runs[0]!.sandbox_id, user)
  assert.equal(before.sandbox_id, user)
  assert.equal(before.cube_sandbox_id, original.handle.id)
  assert.equal(runs[0]!.cube_sandbox_id, before.cube_sandbox_id)
  assert.equal(state.creates, 1)
})

it('expires a backed-up pause at 24 hours without reconnecting it', async t => {
  const { pool, change, sandboxes, state } = await fixture(t)
  await change('pause')
  await pool.wake(user)
  await pool.sleep(user)
  const paused = await sandboxes.get(user)
  assert.ok(paused?.pausedAt && paused.lastSnapshotId)
  state.now = paused.pausedAt + 86_400_000 - 1
  await pool.tick()
  assert.equal(state.destroys, 0)
  state.now++
  await pool.tick()
  assert.equal(state.destroys, 1)
  assert.equal(state.connects, 0)
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
})

it('pages past older retained pauses and expires a detached VM exactly at its own deadline', async t => {
  const { db, pool, makePool, change, runtime, state, storage, sandboxes } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const discarded: string[] = []
  runtime.discardPaused = async key => { discarded.push(key) }
  await change('pause')
  await pool.wake(user)
  await pool.sleep(user)
  const paused = await sandboxes.get(user)
  assert.ok(paused?.pausedAt && paused.lastSnapshotId)
  await governance.upsertUserPolicy(user, { pauseRetentionSec: 3600 }, 'ops')

  // Fill the first page with two older VMs that must not expire.
  for (const [key, seconds] of [['a-long', 172800], ['b-forever', 0]] as const) {
    await governance.upsertUserPolicy(key, { pauseRetentionSec: seconds }, 'ops')
    await sandboxes.setPolicy(key, policyForMode('pause'), 0)
    await db.rows(`UPDATE sandboxes SET cube_sandbox_id=?,sandbox_state='paused',lease_epoch=1,
      paused_at=datetime('now','-25 hours'),last_snapshot_id=? WHERE sandbox_id=?`, 'cube-' + key, paused.lastSnapshotId, key)
    await storage.putJson(userManifestKey(key), { user: key, sandboxId: key, cubeSandboxId: 'cube-' + key })
  }
  state.now = paused.pausedAt + 3_600_000 - 1
  const scanner = makePool(undefined, governance)
  await scanner.tick()
  assert.deepEqual(discarded, [])
  await scanner.shutdownAll()
  state.now++
  await makePool(undefined, governance).tick()
  assert.deepEqual(discarded, [user])
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
  assert.equal(state.connects, 0)
})

for (const changeDuringSweep of ['retention extended', 'same VM paused again'] as const) {
  it(`rechecks a detached pause under the transition lock: ${changeDuringSweep}`, async t => {
    const { db, pool, makePool, change, runtime, state, sandboxes } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    const discard = t.mock.fn(async () => {})
    runtime.discardPaused = discard
    await change('pause')
    await pool.wake(user)
    await pool.sleep(user)
    const paused = await sandboxes.get(user)
    assert.ok(paused?.pausedAt && paused.lastSnapshotId)
    state.now = paused.pausedAt + 86_400_000
    const acquire = Environments.prototype.acquire
    let changed = false
    t.mock.method(Environments.prototype, 'acquire', async function (this: Environments, key: string) {
      if (key === user) {
        changed = true
        if (changeDuringSweep === 'retention extended') {
          await governance.upsertUserPolicy(user, { pauseRetentionSec: 0 }, 'ops')
        } else {
          // A different gateway paused the same VM in the same timestamp tick.
          await db.rows('UPDATE sandboxes SET lease_epoch=lease_epoch+1 WHERE sandbox_id=?', user)
        }
      }
      return acquire.call(this, key)
    })
    await makePool(undefined, governance).tick()
    assert.ok(changed)
    assert.equal(discard.mock.callCount(), 0)
    assert.equal((await sandboxes.get(user))?.state, 'paused')
  })
}

it('checks a durable pause with the provider before expiring it', async t => {
  const { pool, change, sandboxes, state, runtime } = await fixture(t)
  const discarded: string[] = []
  runtime.saveRunning = runtime.savePaused = async () => true
  runtime.detach = () => {}
  runtime.discardPaused = async (key, manifest, required, owner) => {
    assert.equal(key, user)
    assert.equal(owner, user)
    assert.equal(required, true)
    assert.equal(manifest.sandboxId, user)
    assert.ok(manifest.cubeSandboxId)
    discarded.push(manifest.cubeSandboxId)
  }
  await change('pause')
  const { handle } = await pool.wake(user)
  await pool.sleep(user)
  const paused = await sandboxes.get(user)
  assert.ok(paused?.pausedAt)
  state.now = paused.pausedAt + 86_400_000
  await pool.tick()
  assert.deepEqual(discarded, [handle.id])
  assert.equal(state.destroys, 0)
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
})

for (const scenario of ['resumed', 'paused again', 'resumed after a failed delete'] as const) {
  it(`does not expire a VM that another gateway has ${scenario}`, async t => {
    const { pool, makePool, change, sandboxes, state, runtime, activeRuns } = await fixture(t)
    await change('pause')
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    const paused = await sandboxes.get(user)
    assert.ok(paused?.pausedAt && paused.lastSnapshotId)
    const expiry = paused.pausedAt + 86_400_000
    if (scenario === 'resumed after a failed delete') {
      const destroy = runtime.destroy
      runtime.destroy = async () => { throw Error('delete failed') }
      state.now = expiry
      await assert.rejects(pool.tick(), /delete failed/)
      assert.equal(pool.getStatus(user).lastError, 'destroy-unconfirmed')
      runtime.destroy = destroy
    }

    runtime.recoverPaused = async () => ({ ...handle })
    const peer = makePool()
    assert.equal((await peer.wake(user)).handle.id, handle.id)
    if (scenario === 'paused again') await peer.sleep(user)
    const current = await sandboxes.get(user)
    assert.ok(current && current.leaseEpoch > paused.leaseEpoch)
    state.now = expiry + 5000
    await pool.tick()
    assert.equal(state.destroys, 0)
    assert.equal(pool.getStatus(user).id, null)
    assert.equal((await sandboxes.get(user))?.state, current.state)
    assert.equal((await pool.getSharedStatus(user)).state, current.state)
    assert.equal((await activeRuns()).length, scenario === 'paused again' ? 0 : 1)
  })
}

it('does not fork a paused sandbox without backups on a capacity conflict', async t => {
  const { pool, change, state, events, activeRuns } = await fixture(t)
  await change('pause', false)
  const original = await pool.wake(user)
  await pool.sleep(user)
  state.now += 90_000_000
  await pool.tick()
  assert.equal(state.destroys, 0)
  state.capacity = false
  await assert.rejects(pool.wake(user), /connect-409/)
  assert.equal((await activeRuns()).length, 0)
  assert.equal(pool.getStatus(user).state, 'paused')
  state.capacity = true
  assert.equal((await pool.wake(user)).handle.id, original.handle.id)
  assert.equal(state.creates, 1)
  assert.equal(events.includes('snapshot'), false)
})

it('forces a fresh guest snapshot before kill, aborts on failure and restores the committed snapshot', async t => {
  const { pool, change, state, events, activeRuns, sandboxes, guestBackup } = await fixture(t)
  await change('kill')
  const original = await pool.wake(user)
  state.skippedLargeFiles = 2
  await pool.sync(user)
  assert.equal(pool.getStatus(user).skippedLargeFiles, 2)
  const first = (await sandboxes.get(user))?.lastSnapshotId
  assert.ok(first)
  state.failBackup = true
  const start = t.mock.method(guestBackup, 'start', async () => { throw Error('backup-proxy-down') })
  await assert.rejects(pool.sleep(user), /snapshot-failed/)
  assert.equal((await pool.wake(user)).handle.id, original.handle.id)
  assert.equal(start.mock.callCount(), 0)
  start.mock.restore()
  assert.equal(pool.getStatus(user).state, 'running')
  assert.equal(state.destroys, 0)
  assert.equal((await activeRuns()).length, 1)
  assert.equal((await sandboxes.get(user))?.lastSnapshotId, first)
  state.failBackup = false
  await assert.rejects(pool.sleep(user), /sandbox-backup-incomplete-large-files/)
  assert.equal(state.destroys, 0)
  assert.equal(pool.getStatus(user).state, 'running')
  state.skippedLargeFiles = 0
  state.now += 1_800_000
  await pool.tick()
  assert.equal(state.destroys, 1)
  assert.equal((await activeRuns()).length, 0)
  const final = await sandboxes.get(user)
  assert.equal(final?.state, 'terminated')
  assert.ok(final?.lastSnapshotId && final.lastSnapshotId !== first)
  assert.ok(events.lastIndexOf('snapshot') < events.indexOf('destroy'))
  assert.notEqual((await pool.wake(user)).handle.id, original.handle.id)
  assert.ok(events.includes('restore-' + final.lastSnapshotId))
  assert.equal(events.filter(event => event === 'init').length, 1)
})

it('does not overwrite a complete Restic restore with an older DSH export', async t => {
  const { pool, change, storage, runtime, sandboxes } = await fixture(t)
  await change('kill')
  await pool.wake(user)
  const initial = await pool.sync(user)
  const final = await pool.sleep(user)
  assert.ok(initial?.guestSnapshot && final?.guestSnapshot)
  assert.notEqual(initial.guestSnapshot, final.guestSnapshot)
  const imports = t.mock.method(runtime.control, 'importArchive')
  await pool.wake(user)
  assert.equal(imports.mock.callCount(), 0)
  await pool.sleep(user)
  const latest = (await sandboxes.get(user))!.lastSnapshotId
  // A crash between the guest snapshot and manifest publication leaves an older export.
  await storage.putJson(userManifestKey(user), initial)
  await pool.wake(user)
  assert.equal((await sandboxes.get(user))!.lastSnapshotId, latest)
  assert.equal(imports.mock.callCount(), 0)
})

it('retires ephemeral sandboxes and releases their quota at turn completion without backing up files', async t => {
  const { pool, change, state, events, activeRuns } = await fixture(t)
  await change('ephemeral')
  await pool.wake(user)
  await pool.turnCompleted(user)
  assert.equal(pool.getStatus(user).state, 'sleeping')
  assert.equal(state.destroys, 1)
  assert.equal((await activeRuns()).length, 0)
  assert.equal(events.includes('snapshot'), false)
})

it('renews ephemeral work past the safety timeout while DSH reports an active turn', async t => {
  const { pool, change, state, events } = await fixture(t)
  await change('ephemeral')
  await pool.wake(user)
  state.busy = true
  for (let minute = 0; minute < 6; minute++) {
    state.now += 60_000
    await pool.tick()
  }
  assert.equal(events.filter(event => event === 'extend-300000').length, 6)
  assert.equal(state.destroys, 0)
  state.busy = false
  await pool.turnCompleted(user)
  assert.equal(state.destroys, 1)
})

it('never falls back to a gateway workspace archive when guest backup is unavailable', async t => {
  const { pool, sandboxes, state, activeRuns } = await fixture(t, false)
  await assert.rejects(pool.setSandboxPolicy(user, policyForMode('kill'), 0), /sandbox-backup-unavailable/)
  assert.equal((await sandboxes.get(user))?.version ?? 0, 0)
  await sandboxes.setPolicy(user, policyForMode('pause'), 0)
  await assert.rejects(pool.wake(user), /sandbox-backup-unavailable/)
  assert.equal(state.creates, 0)
  assert.equal((await activeRuns()).length, 0)
})

it('shows a durable pause after restart and rejects a stale SDK destroy without waking the VM', async t => {
  const { pool, runtime, serviceUrl, sandboxes, storage, db, state } = await fixture(t)
  const env = new Environments(db, 420_000)
  const lease = await env.acquire(user)
  const row = await sandboxes.claim(user, lease.holder)
  await sandboxes.update(user, row.leaseEpoch, { state: 'paused', cubeSandboxId: 'original' })
  await lease.release()
  await storage.putJson(userManifestKey(user), {
    user, sandboxId: user, cubeSandboxId: 'original', revision: 2, workspaceBlob: emptyWorkspaceRef(),
    dshStateBlob: { bytes: 9 }, indexBlob: await storage.putJson('index', { files: [], sessions: [] }),
  })
  let discarded = 0
  runtime.discardPaused = async (account, manifest, strict) => {
    assert.equal(account, user)
    assert.equal(manifest.sandboxId, user)
    assert.equal(manifest.cubeSandboxId, 'original')
    assert.equal(strict, true)
    discarded++
  }
  const overview = await (await fetch(serviceUrl + '/_ac/api/overview')).json()
  assert.equal(overview.sandbox_id, user)
  assert.doesNotMatch(JSON.stringify(overview), /original/)
  assert.equal(overview.sandbox.state, 'paused')
  await assert.rejects(pool.controlSandbox(user, 'destroy', 'stale'))
  assert.equal(discarded, 0)
  await pool.controlSandbox(user, 'destroy', 'original')
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
  assert.equal(discarded, 1)
  assert.equal(state.connects + state.creates, 0)
})

it('clears stale turnEnded after a peer switches ephemeral to persistent so periodic sync and idle pause resume', async t => {
  const { makePool, change, sandboxes, runtime, state, events } = await fixture(t)
  await change('ephemeral')
  const gwA = makePool(undefined, undefined, { syncIntervalMs: 60_000 })
  const { handle } = await gwA.wake(user)
  // Turn ends while the sandbox is busy (pinned by an active turn), setting entry.turnEnded = true.
  state.busy = true
  await gwA.turnCompleted(user)
  state.busy = false
  // Another gateway switches the sandbox from ephemeral to persistent pause mode.
  runtime.attachRunning = async () => ({ ...handle })
  const peer = makePool()
  const current = (await sandboxes.get(user))!
  await peer.setSandboxPolicy(user, policyForMode('pause'), current.version)
  // First tick clears stale turnEnded and still performs periodic sync instead of looping forever.
  state.now += 65_000
  events.length = 0
  await gwA.tick()
  assert.equal(gwA.getStatus(user).state, 'running')
  assert.equal(events.includes('snapshot'), true)
  // After idle timeout elapses, normal idle pause works.
  state.now = (await sandboxes.get(user))!.lastActiveAt + 900_000
  await gwA.tick()
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('falls back to PG activity on Redis write failure and applies grace window during Redis read outage', async t => {
  const { makePool, change, sandboxes, state } = await fixture(t)
  await change('pause')
  let redisDown = false
  const activities = new Map<string, number>()
  const cache: GatewayCache = {
    async getRoute() { return null },
    async setRoute() {},
    async delRoute() {},
    async touchActivity(id, nowMs, _ttl, onError) {
      if (redisDown) {
        if (onError === 'throw') throw new Error('Redis circuit open')
        return
      }
      activities.set(id, nowMs)
    },
    async getActivity(id, onError) {
      if (redisDown) {
        if (onError === 'throw') throw new Error('Redis circuit open')
        return null
      }
      return activities.get(id) ?? null
    },
    async getActivities(ids, onError) {
      if (redisDown) {
        if (onError === 'throw') throw new Error('Redis circuit open')
        return new Map()
      }
      const out = new Map<string, number>()
      for (const id of ids) { const v = activities.get(id); if (v != null) out.set(id, v) }
      return out
    },
    async checkRateLimit() { return false },
    async tryAcquireLock() { return true },
    async renewLock() { return true },
    async releaseLock() {},
    async getString() { return null },
    async setString() { return true },
    async delKey() {},
    async close() {},
  }
  const pool = makePool(undefined, undefined, { cache })
  await pool.wake(user)
  const initialActive = (await sandboxes.get(user))!.lastActiveAt

  // Write failure during circuit cooldown falls back immediately to PG.
  redisDown = true
  state.now = initialActive + 30_000
  pool.recordActivity(user)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await sandboxes.get(user))!.lastActiveAt, state.now)

  // Read failure during Redis outage grants a 65s grace window beyond idleMs (900s), then still reclaims.
  const latestActive = state.now
  state.now = latestActive + 900_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'running')

  state.now = latestActive + 900_000 + 65_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('publishes cross-gateway activity in pool.use() and avoids dual-attach leak on remote idle race', async t => {
  const { pool, makePool, change, sandboxes, runtime, state } = await fixture(t)
  await change('pause')
  const { handle } = await pool.wake(user)
  let attached = 0
  let detached = 0
  runtime.attachRunning = async () => { attached++; return { ...handle } }
  runtime.detach = () => { detached++ }

  const peer = makePool()
  const baseActive = (await sandboxes.get(user))!.lastActiveAt
  // Just before idleMs (900s), peer starts pool.use(); shared PG activity advances before action runs.
  state.now = baseActive + 899_999
  await peer.use(user, async () => {
    state.now = baseActive + 900_001
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, 'running')
  })

  // Remote idle sleep against an active sandbox rejects before attaching or leaking local entries.
  const leader = makePool()
  const row = (await sandboxes.get(user))!
  const beforeAttach = attached
  const beforeDetach = detached
  await assert.rejects(
    leader.sleep(user, 'idle', { action: 'idle', id: row.cubeSandboxId!, epoch: row.leaseEpoch }),
    /background-task-active/,
  )
  assert.equal(attached, beforeAttach)
  assert.equal(detached, beforeDetach)
  assert.equal(leader.getStatus(user).state, 'sleeping')
})

it('reconcile probes live VM state before releasing dangling quota and allows subsequent wake on the original gateway', async t => {
  const { pool, change, runtime, guestBackup, state, activeRuns } = await fixture(t)
  runtime.savePaused = runtime.saveRunning = async () => true
  runtime.detach = () => {}
  await change('pause')
  const { handle } = await pool.wake(user)
  await pool.sleep(user)

  state.canPause = false
  const start = t.mock.method(guestBackup, 'start', async () => { throw Error('backup-start-failed') })
  await assert.rejects(pool.wake(user), /backup-start-failed/)
  start.mock.restore()
  assert.equal((await activeRuns()).length, 1)

  // If live probe still sees running, do not release quota prematurely.
  let probed: 'running' | 'paused' = 'running'
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  runtime.probeState = async () => probed
  state.now += 35_000
  await pool.tick()
  assert.equal((await activeRuns()).length, 1)

  // Once live probe confirms paused, release quota and verify the original gateway can wake again cleanly.
  probed = 'paused'
  state.now += 35_000
  await pool.tick()
  assert.equal((await activeRuns()).length, 0)

  const resumed = await pool.wake(user)
  assert.equal(resumed.handle.id, handle.id)
  assert.equal((await activeRuns()).length, 1)
})

it('boots a default sandbox when business_templates exists without a standard row and default template is unset', async t => {
  const { db, makePool, sandboxes, state } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  const templates = new BusinessTemplates(db, 'dsh-fallback')
  const governance = new UserGovernanceStore(db)
  const pool = makePool(templates, governance)
  const { handle } = await pool.wake(user)
  assert.equal(pool.getStatus(user).state, 'running')
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, handle.id)
  assert.equal(state.destroys, 0)
})

it('evicts a standalone sandbox when admin governance overrides it to pause and preserves relay cleanup on attach errors', async t => {
  const { db, makePool, runtime, sandboxes, state } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN, default_idle_policy TEXT)')
  await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-std',1,1,'none'),('developer','dsh-dev',1,1,'pause')")
  const templates = new BusinessTemplates(db, 'dsh-std', 'standard')
  const governance = new UserGovernanceStore(db)
  const pool = makePool(templates, governance)
  const { handle } = await pool.wake(user)
  assert.equal((await sandboxes.get(user))!.idlePolicy, 'none')

  // Admin overrides idle policy to pause; LRU eviction can now pause the standalone sandbox.
  await governance.upsertUserPolicy(user, { idlePolicy: 'pause', idlePauseSec: 60 })
  const second = await pool.createSandbox(user, 'Second', 'developer')
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE principal_id=?', user)
  await pool.wake(user, undefined, second.sandboxId)
  assert.equal((await sandboxes.get(user))?.state, 'paused')

  // Disabling a template does not block attaching to an already-running VM, and attach failures detach cleanly.
  await db.rows("UPDATE business_templates SET enabled=0 WHERE code='developer'")
  const peer = makePool(templates, governance)
  const secondRow = (await sandboxes.get(second.sandboxId))!
  let detachCount = 0
  runtime.attachRunning = async (_k, expected) => ({
    ...handle, id: expected ?? secondRow.cubeSandboxId!, cubeSandboxId: expected ?? secondRow.cubeSandboxId!,
    sandboxId: second.sandboxId,
  })
  runtime.detach = () => { detachCount++ }
  await peer.sync(user, 'manual', second.sandboxId)
  assert.equal(peer.getStatus(second.sandboxId).state, 'running')

  const peerFail = makePool(templates, governance)
  const startDsh = t.mock.method(runtime.control, 'startDshAndWait', async () => { throw Error('dsh-attach-failed') })
  await assert.rejects(peerFail.sync(user, 'manual', second.sandboxId), /dsh-attach-failed/)
  startDsh.mock.restore()
  assert.equal(detachCount, 1)
  void state
})

it('reports skippedLargeFiles from /_ac/api/sync for partial saves', async t => {
  const { pool, change, serviceUrl, state } = await fixture(t)
  await change('pause')
  await pool.wake(user)
  state.skippedLargeFiles = 2
  const res = await fetch(serviceUrl + '/_ac/api/sync', { method: 'POST' })
  assert.equal(res.status, 200)
  const body = await res.json() as { skippedLargeFiles: number; revision: number }
  assert.equal(body.skippedLargeFiles, 2)
  assert.ok(body.revision >= 1)
})
