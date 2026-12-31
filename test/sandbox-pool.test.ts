import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { Environments, openDatabase, purgeExpiredPins } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { BusinessTemplates, InvalidBusinessTemplate } from '../src/agent/templates.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { GuestRestoreFailed } from '../src/runtime/guest-backup.js'
import { AccountSandboxPool, type AccountPoolOptions } from '../src/runtime/pool.js'
import type { SandboxRuntime } from '../src/runtime/types.js'
import { handlePortalApi } from '../src/server/portal-api.js'
import type { GatewayCache } from '../src/storage/redis.js'

const user = 'current'

async function fixture(t: TestContext, withGuest = true) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'ac-policy-pool-'))
  const db = await openDatabase(join(root.path, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const session = { activeCount: 1, lastActiveAt: Date.now() + 60_000 }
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
        if (!await handlePortalApi(req, res, url, user, { pool, sessions })) res.writeHead(404).end()
      } catch (err) {
        res.writeHead(500).end(String(err))
      }
      return
    }
    req.resume()
    if (req.url === '/?token=restarted') {
      return res.writeHead(302, { 'set-cookie': 'dsh=restarted; Path=/' }).end()
    }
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
        provider: 'cubesandbox', cubeSandboxId: 'cube-' + state.creates, envdToken: 'envd-tok-' + state.creates,
        serviceUrl, serviceToken: 'fixture', createdAt: state.now, renewedAt: state.now, ttlMs: options.ttlMs,
        workDir: '/root/workspace', dshHome: '/root/.dsh', meta: { cubeTemplate: 'interactive' },
      }
    },
    control: {
      async startDshAndWait() { return { dshPid: 42, launchPath: '/?token=test' } },
      async stopDsh() {},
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
      await sandboxes.update(handle.sandboxId ?? handle.user, Number(epoch), {
        lastSnapshotId: snapshotId, lastSyncedAt: state.now, oversizedSkippedCount: state.skippedLargeFiles,
      })
      return { snapshotId, skippedLargeFiles: state.skippedLargeFiles }
    },
    async restore(_handle, _epoch, snapshotId) { events.push('restore-' + snapshotId) },
  }
  const sealBox = new SecretBox('ab'.repeat(32))
  const makePool = (
    templates?: BusinessTemplates,
    governance?: UserGovernanceStore,
    extra?: Partial<AccountPoolOptions>,
  ) => new AccountSandboxPool({
    runtime, sandboxes, templates, governance, sealBox, guestBackup: withGuest ? guestBackup : undefined,
    getUserSessionState: () => session, clock: () => state.now,
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 420_000), earlyMs: 1000, batchSize: 2 },
    ...extra,
  })
  const pool = makePool()
  const activeRuns = () => db.rows('SELECT * FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', user)
  return { pool, makePool, state, session, events, sandboxes, activeRuns, db, serviceUrl, runtime, guestBackup, sealBox }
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
    const { db, makePool, state, sandboxes, runtime, activeRuns } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    await governance.upsertUserPolicy(user, { idlePolicy: 'kill', idlePauseSec: 1800 })
    const pool = makePool(undefined, governance)
    await pool.wake(user)
    await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
    const destroy = t.mock.method(runtime, 'destroy')
    destroy.mock.mockImplementationOnce(async () => { throw Error('delete failed') })
    await assert.rejects(pool.sleep(user), /delete failed/)
    assert.equal((await activeRuns()).length, 1)
    if (takeover) {
      const peer = await new Environments(db, 30_000).acquire(user)
      await sandboxes.claim(user, peer.holder, { bumpEpoch: false })
      await peer.release()
    }
    state.now += 6000
    await pool.tick()
    assert.equal(state.destroys, takeover ? 0 : 1)
    assert.equal((await sandboxes.get(user))?.state, takeover ? 'pausing' : 'terminated')
    assert.equal((await activeRuns()).length, takeover ? 1 : 0)
  })
}

for (const recovery of ['local', 'peer']) {
  it(`preserves an unconfirmed destroy across reconciliation and retries on ${recovery}`, async t => {
    const { db, pool, makePool, runtime, sandboxes, state, activeRuns } = await fixture(t)
    const { handle } = await pool.wake(user)
    await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    runtime.probeState = async () => 'running'
    const destroy = t.mock.method(runtime, 'destroy')
    destroy.mock.mockImplementationOnce(async () => { throw Error('delete failed') })
    await assert.rejects(pool.sleep(user), /delete failed/)
    const peer = makePool()
    state.now += 4000
    if (recovery === 'local') {
      await pool.tick()
      assert.equal((await sandboxes.get(user))?.state, 'pausing')
      assert.equal((await activeRuns()).length, 1)
      state.now += 2000
      await pool.tick()
      assert.equal(destroy.mock.callCount(), 2)
    } else {
      await assert.rejects(peer.wake(user), /background-task-active/)
      const ids: string[] = []
      runtime.destroyById = async id => {
        ids.push(id)
        if (ids.length === 1) throw Error('still unconfirmed')
      }
      await peer.tick()
      assert.equal((await sandboxes.get(user))?.state, 'pausing')
      assert.equal((await activeRuns()).length, 1)
      state.now += 31_000
      await peer.tick()
      assert.deepEqual(ids, [handle.id, handle.id])
      await pool.tick()
      assert.equal(destroy.mock.callCount(), 1)
    }
    assert.equal((await sandboxes.get(user))?.state, 'terminated')
    assert.equal((await activeRuns()).length, 0)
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

it('drops cached DSH sessions after the same VM publishes a new launch path', async t => {
  const { pool, makePool, runtime, db } = await fixture(t)
  const { handle } = await pool.wake(user)
  runtime.resolveRunning = row => ({ handle, launchPath: row.launchPath!, dshPid: row.dshPid! })
  const peer = makePool()
  const grant = { user, accessToken: async () => 'device-b', expired: () => false }
  await db.rows('UPDATE sandboxes SET dsh_cookie_enc=NULL WHERE sandbox_id=?', user)
  assert.equal((await peer.resolveActive(user))?.dshCookie, 'dsh=ok')
  assert.equal((await peer.resolveActive(user, grant))?.dshCookie, 'dsh=second')
  await db.rows("UPDATE sandboxes SET launch_path='/?token=restarted',dsh_pid=43 WHERE sandbox_id=?", user)
  assert.equal((await pool.resolveActive(user))?.dshCookie, 'dsh=restarted')
  assert.equal((await peer.resolveActive(user))?.dshCookie, 'dsh=restarted')
  assert.equal((await peer.resolveActive(user, grant))?.dshCookie, 'dsh=restarted')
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
    const { pool, makePool, runtime, guestBackup, state, activeRuns, sandboxes, events } = await fixture(t)
    runtime.detach = () => {}
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    runtime.rejoin = async () => ({ ...handle })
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
      runtime.rejoin = async () => { throw Error('connect-409') }
      await assert.rejects(target.wake(user), /connect-409/)
      assert.equal((await activeRuns()).length, 1)
      state.capacity = true
      runtime.rejoin = async () => ({ ...handle })
    }
    assert.equal((await target.wake(user)).handle.id, handle.id)
    assert.equal((await activeRuns()).length, 1)
  })
}

for (const initialState of ['pausing', 'paused']) {
  it(`advances past unconfirmed ${initialState} rows and wraps back to retry them`, async t => {
    const { pool, runtime, db, state, sandboxes } = await fixture(t)
    const seen: string[] = []
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    runtime.probeState = async id => {
      seen.push(id)
      return id === 'vm-33' ? 'paused' : 'unknown'
    }
    for (let n = 1; n <= 33; n++) {
      const id = String(n).padStart(2, '0')
      await db.rows(`INSERT INTO sandboxes (sandbox_id,owner_sub,name,cube_sandbox_id,sandbox_state)
        VALUES (?,?,?,?,?)`, id, id, id, 'vm-' + id, initialState)
    }
    await db.rows(`INSERT INTO sandbox_runs (run_id,cube_sandbox_id,owner_sub,sandbox_id,lease_epoch,cpu_mcpu,mem_mb)
      SELECT sandbox_id,cube_sandbox_id,owner_sub,sandbox_id,lease_epoch,1000,2048 FROM sandboxes`)
    await pool.tick()
    assert.equal(seen.length, 32)
    state.now += 30_001
    await pool.tick()
    assert.equal((await sandboxes.get('33'))?.state, 'paused')
    assert.equal((await db.rows('SELECT 1 FROM sandbox_runs WHERE ended_at IS NULL')).length, 32)
    state.now += 30_001
    await pool.tick()
    assert.equal(seen.filter(id => id === 'vm-01').length, 2)
  })
}

for (const recheck of ['overview', 'renewal']) {
  it(`adopts a peer-confirmed pause on ${recheck} without losing the paused handle`, async t => {
    const { pool, makePool, runtime, state, activeRuns } = await fixture(t)
    const { handle } = await pool.wake(user)
    const pause = runtime.pause!.bind(runtime)
    runtime.pause = async h => {
      await pause(h)
      throw Error('lost confirmation')
    }
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    runtime.probeState = async () => 'paused'
    await assert.rejects(pool.sleep(user), /lost confirmation/)
    assert.equal((await pool.getSharedStatus(user)).lastError, 'pause-unconfirmed')
    const peer = makePool()
    await peer.tick()
    assert.equal((await peer.getSharedStatus(user)).state, 'paused')
    assert.equal((await activeRuns()).length, 0)
    if (recheck === 'renewal') {
      state.now += 60_001
      await pool.tick()
    } else {
      assert.equal((await pool.getSharedStatus(user)).state, 'paused')
    }
    assert.equal(pool.getStatus(user).state, 'paused')
    assert.equal(pool.getStatus(user).lastError, null)
    assert.equal((await pool.wake(user)).handle.id, handle.id)
  })
}

it('keeps local attachment while a pause is being published', async t => {
  const { pool, runtime, sandboxes } = await fixture(t)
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

for (const concurrent of ['overview', 'renewal']) {
  it(`keeps the instance attached during kill preflight with concurrent ${concurrent}`, async t => {
    const { pool, runtime, sandboxes, state, db } = await fixture(t)
    await pool.wake(user)
    assert.equal(state.snapshots, 1)
    assert.ok((await sandboxes.get(user))?.lastSnapshotId)
    await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
    const detach = t.mock.fn()
    runtime.detach = detach
    const update = sandboxes.update.bind(sandboxes)
    t.mock.method(sandboxes, 'update', async (...args: Parameters<typeof update>) => {
      const row = await update(...args)
      if (args[2].state === 'pausing') {
        if (concurrent === 'overview') await pool.getSharedStatus(user)
        else {
          state.now += 60_001
          await pool.tick()
        }
        assert.equal(detach.mock.callCount(), 0)
      }
      return row
    })
    await pool.sleep(user)
    assert.equal(state.snapshots, 2)
    assert.equal(state.destroys, 1)
    assert.equal((await sandboxes.get(user))?.state, 'terminated')
  })
}

it('repairs purged work pins and drains a pending renewal before releasing', async t => {
  const { makePool, db } = await fixture(t)
  const environments = new Environments(db, 30_000)
  const pool = makePool(undefined, undefined, {
    native: { environments, enabled: () => true, earlyMs: 1000, batchSize: 2 },
  })
  await pool.wake(user)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const work = await pool.beginWebWork(user, user)
  assert.ok(work)
  await pool.use(user, async () => {
    const records = () => db.rows('SELECT pin_id FROM ac_sandbox_pins WHERE sandbox_id=? ORDER BY pin_id', user)
    const before = await records()
    assert.equal(before.length, 2)
    await db.rows('UPDATE ac_sandbox_pins SET expires_ms=0 WHERE sandbox_id=?', user)
    await purgeExpiredPins(db)
    assert.equal((await records()).length, 0)
    t.mock.timers.tick(30_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(await records(), before)
  })
  const gate = Promise.withResolvers<void>()
  const pin = environments.pin.bind(environments)
  const renew = t.mock.method(environments, 'pin', async (...args: Parameters<typeof pin>) => {
    await gate.promise
    return pin(...args)
  })
  t.mock.timers.tick(20_000)
  assert.equal(renew.mock.callCount(), 1)
  const closing = work.release()
  gate.resolve()
  await closing
  await work.release()
  assert.equal(await environments.hasActivePin(user), false)
})

it('repairs missing WebSocket pins without reviving a connection closed during renewal', async t => {
  const { makePool, db } = await fixture(t)
  const environments = new Environments(db, 30_000)
  const pool = makePool(undefined, undefined, {
    native: { environments, enabled: () => true, earlyMs: 1000, batchSize: 2 },
  })
  await pool.wake(user)
  await assert.rejects(pool.beginWs('other', user))
  assert.equal(pool.getStatus(user).wsConnections, 0)
  assert.equal(await environments.hasActivePin(user, true), false)
  const { release } = await pool.beginWs(user)
  await db.rows('DELETE FROM ac_sandbox_pins WHERE sandbox_id=?', user)
  await pool.tick()
  assert.equal(await environments.hasActivePin(user, true), true)
  const renew = environments.pinBatch.bind(environments)
  t.mock.method(environments, 'pinBatch', async (...args: Parameters<typeof renew>) => {
    await release()
    return renew(...args)
  })
  await pool.tick()
  assert.equal(await environments.hasActivePin(user, true), false)
  assert.equal(pool.getStatus(user).wsConnections, 0)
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

it('does not evict a VIP default sandbox to make room for a second one', async t => {
  const { db, makePool, state } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { tierCode: 'vip' })
  const pool = makePool(new BusinessTemplates(db, 'dev', 'developer'), governance)
  await pool.wake(user)
  state.now += 100_000
  const second = await pool.createSandbox(user, 'Second', 'developer')
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE owner_sub=?', user)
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
    runtime.resolveRunning = () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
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
  assert.equal((await pool.listSandboxes(user))[0]?.profileUnavailable, true)
  assert.equal((await pool.getUserGovernanceSummary(user))?.profileUnavailable, true)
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

it('checks the bound template before resuming a pause on either gateway', async t => {
  const { db, makePool, state, sandboxes, activeRuns } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dev',1)")
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  const pool = makePool(templates)
  const peer = makePool(templates)
  const { handle } = await pool.wake(user)
  await pool.sleep(user)
  for (const change of ['enabled=0', "enabled=1,cube_template_id=''"]) {
    await db.rows('UPDATE business_templates SET ' + change)
    for (const target of [peer, pool]) {
      await assert.rejects(target.wake(user), InvalidBusinessTemplate)
      assert.equal((await sandboxes.get(user))?.state, 'paused')
      assert.equal((await activeRuns()).length, 0)
    }
  }
  assert.equal(state.connects, 0)
  await db.rows("UPDATE business_templates SET cube_template_id='dev'")
  assert.equal((await pool.wake(user)).handle.id, handle.id)
  assert.equal(state.creates, 1)
})

it('keeps a remote VM alive without reclaiming it when its template is disabled', async t => {
  const { db, makePool, runtime, state, sandboxes } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dsh-dev',1)")
  const templates = new BusinessTemplates(db, 'dev', 'developer')
  const governance = new UserGovernanceStore(db)
  const { handle } = await makePool(templates, governance).wake(user)
  runtime.resolveRunning = () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
  const extend = t.mock.fn(async () => true)
  runtime.extendById = extend
  await db.rows('UPDATE business_templates SET enabled=0')
  state.now += 1_000_000
  await makePool(templates, governance).tick()
  assert.equal(extend.mock.callCount(), 1)
  assert.equal((await sandboxes.get(user))?.state, 'running')
})

it('renews remote instances while one expired-session cleanup is still pending', async t => {
  const { db, makePool, pool, runtime, state } = await fixture(t)
  const { handle } = await pool.wake(user)
  const leader = makePool()
  runtime.resolveRunning = () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
  const extend = t.mock.fn(async () => true)
  runtime.extendById = extend
  const resume = Promise.withResolvers<void>()
  const rows = db.rows.bind(db)
  let deletes = 0
  t.mock.method(db, 'rows', async (sql: string, ...args: (string | number | null)[]) => {
    if (sql.startsWith('DELETE FROM ac_web_sessions')) { deletes++; await resume.promise }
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
    const { pool, makePool, runtime, sandboxes, db, state } = await fixture(t)
    const { handle } = await pool.wake(user)
    await db.rows('UPDATE sandboxes SET backup_enabled=0 WHERE sandbox_id=?', user)
    await pool.sleep(user)
    state.now += 960_000
    runtime.rejoin = async () => ({ ...handle })
    const peer = makePool()
    await peer.wake(user)
    assert.equal((await sandboxes.get(user))!.lastActiveAt, state.now)
    runtime.resolveRunning = () => ({ handle, launchPath: '/?token=test', dshPid: 42 })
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
    state.now += 65_000
    await pool.tick()
    assert.equal(extend.mock.callCount(), pauseAgain ? 0 : 1)
    if (!pauseAgain) assert.equal(extend.mock.calls[0]!.arguments[0], handle.id)
    assert.equal((await sandboxes.get(user))?.state, pauseAgain ? 'paused' : 'running')
    assert.equal(state.destroys, 0)
  })
}

for (const first of ['status', 'sync', 'sleep']) {
  it('revalidates a peer-resumed pause before ' + first, async t => {
    const { pool, makePool, runtime, sandboxes, events } = await fixture(t)
    const { handle } = await pool.wake(user)
    await pool.sleep(user)
    runtime.rejoin = runtime.attachRunning = async () => ({ ...handle })
    const peer = makePool()
    await peer.wake(user)
    const saved = await peer.sync(user)
    if (first === 'status') assert.equal((await pool.getSharedStatus(user)).state, 'running')
    else if (first === 'sync') assert.notEqual((await pool.sync(user))?.snapshotId, saved!.snapshotId)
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
    assert.equal(state.snapshots, backup ? 1 : 0)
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
    assert.equal(state.snapshots, backup ? 2 : 0)
  })
}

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

it('releases a paused reservation and checks quota again before reconnecting', async t => {
  const { pool, state, activeRuns, db, sandboxes } = await fixture(t)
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
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=0 WHERE owner_sub=?', user)
  await assert.rejects(pool.wake(user), /quota-exceeded/)
  assert.equal(state.connects, 0)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE owner_sub=?', user)
  assert.equal((await pool.wake(user)).handle.id, original.handle.id)
  const runs = await activeRuns()
  assert.equal(runs.length, 1)
  assert.notEqual(runs[0]!.run_id, before.run_id)
  assert.equal(runs[0]!.sandbox_id, user)
  assert.equal(runs[0]!.cube_sandbox_id, before.cube_sandbox_id)
  assert.equal(state.creates, 1)
})

it('expires a backed-up pause at 24 hours without reconnecting it', async t => {
  const { pool, sandboxes, state } = await fixture(t)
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
  const { db, pool, makePool, runtime, state, sandboxes } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  const discarded: string[] = []
  runtime.discardPaused = async row => { discarded.push(row.sandboxId) }
  await pool.wake(user)
  await pool.sleep(user)
  const paused = await sandboxes.get(user)
  assert.ok(paused?.pausedAt && paused.lastSnapshotId)
  await governance.upsertUserPolicy(user, { pauseRetentionSec: 3600 }, 'ops')

  for (const [key, seconds] of [['a-long', 172800], ['b-forever', 0]] as const) {
    await governance.upsertUserPolicy(key, { pauseRetentionSec: seconds }, 'ops')
    await db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,cube_sandbox_id,sandbox_state,lease_epoch,paused_at,last_snapshot_id)
      VALUES(?,?,?,?, 'paused', 1, datetime('now','-25 hours'), ?)`, key, key, key, 'cube-' + key, paused.lastSnapshotId)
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
    const { db, pool, makePool, runtime, state, sandboxes } = await fixture(t)
    const governance = new UserGovernanceStore(db)
    const discard = t.mock.fn(async () => {})
    runtime.discardPaused = discard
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
  const { pool, sandboxes, state, runtime } = await fixture(t)
  const discarded: string[] = []
  runtime.attachRunning = async () => null
  runtime.rejoin = async () => null
  runtime.detach = () => {}
  runtime.discardPaused = async row => {
    assert.equal(row.sandboxId, user)
    assert.equal(row.ownerSub, user)
    assert.ok(row.cubeSandboxId)
    discarded.push(row.cubeSandboxId)
  }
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
    const { pool, makePool, sandboxes, state, runtime, activeRuns } = await fixture(t)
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

    runtime.rejoin = async () => ({ ...handle })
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

for (const observer of ['overview', 'periodic']) {
  it(`only clears a backup failure on later success via ${observer}`, async t => {
    const { pool, db, state } = await fixture(t)
    await pool.wake(user)
    const publish = (id: string, at: number) => db.rows(
      'UPDATE sandboxes SET last_snapshot_id=?,last_synced_at=? WHERE sandbox_id=?',
      id, new Date(at).toISOString(), user,
    )
    const observe = async () => {
      if (observer === 'overview') return (await pool.getSharedStatus(user)).syncError
      await pool.sync(user, 'periodic')
      return pool.getStatus(user).syncError
    }
    // The gateway has not polled since the background backup.
    await publish('before', state.now - 1000)
    state.failBackup = true
    await assert.rejects(pool.sync(user), /snapshot-failed/)
    assert.equal(await observe(), 'snapshot-failed')
    await publish('same-time', state.now)
    assert.equal(await observe(), 'snapshot-failed')
    await publish('after', state.now + 1000)
    state.now += 2000
    assert.equal(await observe(), null)
  })
}

it('forces a fresh guest snapshot before kill, aborts on failure and restores the committed snapshot', async t => {
  const { db, makePool, state, events, activeRuns, sandboxes, guestBackup } = await fixture(t)
  const governance = new UserGovernanceStore(db)
  await governance.upsertUserPolicy(user, { idlePolicy: 'kill', idlePauseSec: 1800 })
  const pool = makePool(undefined, governance)
  const original = await pool.wake(user)
  await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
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

it('replaces a peer handle for the same VM when DSH has restarted before the next shutdown', async t => {
  const { pool, makePool, runtime, db, sandboxes, state } = await fixture(t)
  const { handle } = await pool.wake(user)
  await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
  const pids = new WeakMap([[handle, 42]])
  const stopped: number[] = []
  runtime.attachRunning = async row => {
    const attached = { ...handle }
    pids.set(attached, row.dshPid!)
    return attached
  }
  runtime.detach = h => { pids.delete(h) }
  runtime.control.stopDsh = async h => {
    stopped.push(pids.get(h)!)
    pids.delete(h)
  }
  runtime.control.startDshAndWait = async h => {
    if (!pids.has(h)) pids.set(h, 43)
    return { dshPid: pids.get(h)!, launchPath: '/?token=test' }
  }
  const peer = makePool()
  await peer.wake(user)
  state.failBackup = true
  await assert.rejects(pool.sleep(user), /snapshot-failed/)
  assert.equal((await sandboxes.get(user))?.dshPid, 43)
  state.failBackup = false
  await peer.sleep(user)
  assert.deepEqual(stopped, [42, 43])
  assert.equal(state.destroys, 1)
})

for (const retry of ['wake', 'reconcile']) {
  it(`keeps a running VM closed after failed backup and DSH restart until ${retry} verifies DSH`, async t => {
    const { pool, makePool, runtime, db, sandboxes, state, activeRuns } = await fixture(t)
    const { handle } = await pool.wake(user)
    await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
    runtime.attachRunning = async () => ({ ...handle })
    runtime.detach = () => {}
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    runtime.probeState = async () => 'running'
    runtime.destroyById = async () => { state.destroys++ }
    state.failBackup = true
    let ready = false
    t.mock.method(runtime.control!, 'startDshAndWait', async () => {
      if (!ready) throw Error('restart-failed')
      return { dshPid: 43, launchPath: '/?token=test' }
    })
    await assert.rejects(pool.sleep(user), /snapshot-failed/)
    const peer = makePool()
    await peer.tick()
    assert.equal((await sandboxes.get(user))?.state, 'pausing')
    assert.equal(await peer.beginWebWork(user, user), null)
    await assert.rejects(peer.wake(user), /restart-failed/)
    assert.equal((await activeRuns()).length, 1)
    ready = true
    if (retry === 'wake') {
      assert.equal((await pool.wake(user)).handle.id, handle.id)
    } else {
      state.now += 31_000
      await peer.tick()
    }
    assert.equal((await sandboxes.get(user))?.dshPid, 43)
    assert.equal((await pool.getSharedStatus(user)).state, 'running')
    const work = await peer.beginWebWork(user, user)
    assert.ok(work)
    work.release()
    assert.equal(state.creates, 1)
    assert.equal(state.destroys, 0)
    assert.equal((await activeRuns()).length, 1)
  })
}

for (const failure of ['timeout', 'pid-write']) {
  it(`cleans up an unrecorded DSH process on ${failure} before a peer retries`, async t => {
    const { pool, makePool, runtime, db, sandboxes, state } = await fixture(t)
    const { handle } = await pool.wake(user)
    await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
    runtime.attachRunning = async () => ({ ...handle })
    runtime.detach = () => {}
    state.failBackup = true
    const pids = new WeakMap([[handle, 42]])
    let listening: number | undefined = 42
    let next = 43
    t.mock.method(runtime.control, 'stopDsh', async (h: typeof handle) => {
      if ((pids.get(h) ?? 42) === listening) listening = undefined
    })
    t.mock.method(runtime.control, 'startDshAndWait', async (h: typeof handle) => {
      if (listening) throw Error('EADDRINUSE')
      listening = next++
      pids.set(h, listening)
      if (listening === 43 && failure === 'timeout') throw Error('startup timeout')
      return { dshPid: listening, launchPath: '/?token=test' }
    })
    const update = sandboxes.update.bind(sandboxes)
    t.mock.method(sandboxes, 'update', async (...args: Parameters<typeof update>) => {
      if (args[2].dshPid === 43 && failure === 'pid-write') throw Error('write failed')
      return update(...args)
    })
    await assert.rejects(pool.sleep(user), /snapshot-failed/)
    assert.equal(listening, undefined)
    assert.equal((await makePool().wake(user)).handle.id, handle.id)
    assert.equal(listening, 44)
    assert.equal((await sandboxes.get(user))?.pendingAction, null)
    assert.equal(state.destroys, 0)
  })
}

for (const failure of ['lost-lease', 'lost-ack']) {
  it('never destroys an instance published before ' + failure, async t => {
    const { pool, makePool, db, runtime, sandboxes, state, activeRuns } = await fixture(t)
    const peer = makePool()
    let handle: Awaited<ReturnType<typeof runtime.create>>
    const create = runtime.create.bind(runtime)
    runtime.create = async (...args) => (handle = await create(...args))
    runtime.detach = () => {}
    runtime.attachRunning = async () => ({ ...handle })
    runtime.resolveRunning = row => ({ handle, launchPath: row.launchPath!, dshPid: row.dshPid! })
    const update = sandboxes.update.bind(sandboxes)
    let work: Awaited<ReturnType<typeof pool.beginWebWork>>
    sandboxes.update = async (...args) => {
      const row = await update(...args)
      if (args[2].state === 'running') {
        if (failure === 'lost-lease') {
          await db.rows('UPDATE ac_environments SET expires_ms=0 WHERE account=?', user)
          assert.equal((await peer.wake(user)).handle.id, handle.id)
        }
        work = await peer.beginWebWork(user, user)
        assert.equal((await work?.resolveActive())?.handle.id, handle.id)
        if (failure === 'lost-ack') throw Error('publication-ack-lost')
      }
      return row
    }
    try {
      await assert.rejects(pool.wake(user), failure === 'lost-ack' ? /publication-ack-lost/ : /environment-lease-lost/)
      assert.equal(state.destroys, 0)
      assert.equal((await peer.getSharedStatus(user)).state, 'running')
      assert.equal((await activeRuns()).length, 1)
    } finally {
      work?.release()
    }
  })
}

for (const deleted of [false, true]) {
  it('tracks a VM even when provider setup fails before create returns, deleted=' + deleted, async t => {
    const { pool, runtime, activeRuns, sandboxes, makePool } = await fixture(t)
    const create = t.mock.method(runtime, 'create', async (...args: Parameters<typeof runtime.create>) => {
      await args[1].onAllocated!('early-vm')
      throw Error('envd init failed')
    })
    runtime.probeState = async () => deleted ? 'missing' : 'running'
    await assert.rejects(pool.wake(user), /envd init failed/)
    const row = await sandboxes.get(user)
    assert.equal(row?.cubeSandboxId, deleted ? null : 'early-vm')
    assert.equal(row?.state, deleted ? 'terminated' : 'restoring')
    assert.equal((await activeRuns()).length, deleted ? 0 : 1)
    if (!deleted) {
      await assert.rejects(makePool().wake(user))
      assert.equal(create.mock.callCount(), 1)
    }
  })
}

for (const committed of [false, true]) {
  it('tracks a single allocation through a lost bind response, committed=' + committed, async t => {
    const { pool, makePool, db, runtime, sandboxes, activeRuns } = await fixture(t)
    const write = db.write.bind(db)
    const create = t.mock.method(runtime, 'create', async (_user, options) => {
      t.mock.method(db, 'write', async (key, fn) => {
        if (committed) await write(key, fn)
        else await write(key, async rows => {
          await fn(rows)
          throw Error('rollback')
        })
        throw Error('ack lost')
      }, { times: 1 })
      await options.onAllocated('allocated-vm')
      throw Error('setup and delete failed')
    })
    runtime.probeState = async () => 'running'
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    await assert.rejects(pool.wake(user), /setup and delete failed/)
    assert.equal(create.mock.callCount(), 1)
    assert.equal((await sandboxes.get(user))?.cubeSandboxId, 'allocated-vm')
    assert.deepEqual((await activeRuns()).map(row => row.cube_sandbox_id), ['allocated-vm'])
    const deleted: string[] = []
    runtime.destroyById = async id => { deleted.push(id) }
    await makePool().tick()
    assert.deepEqual(deleted, ['allocated-vm'])
    assert.equal((await activeRuns()).length, 0)
  })
}

for (const persistentlyDown of [false, true]) {
  it('blocks duplicate creation when both binding and cleanup fail, still offline=' + persistentlyDown, async t => {
    const { pool, makePool, db, runtime, sandboxes, activeRuns } = await fixture(t)
    await db.rows('INSERT INTO tenant_quotas(owner_sub,max_running_sandboxes) VALUES(?,1)', user)
    const write = db.write.bind(db)
    const create = t.mock.method(runtime, 'create', async (_user, options) => {
      t.mock.method(db, 'write', async (key, fn) => write(key, async rows => {
        await fn(rows)
        throw Error('binding rollback')
      }), { times: persistentlyDown ? 3 : 2 })
      await options.onAllocated('pending-vm')
      throw Error('unexpected successful allocation')
    })
    runtime.probeState = async () => 'unknown'
    runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
    await assert.rejects(pool.wake(user), /binding rollback/)
    const peer = makePool()
    await assert.rejects(peer.wake(user), persistentlyDown ? /environment-lease-lost/ : /background-task-active/)
    assert.equal(create.mock.callCount(), 1)
    assert.equal((await activeRuns()).length, 1)
    if (persistentlyDown) {
      assert.equal((await sandboxes.get(user))?.state, 'restoring')
      await db.rows("UPDATE sandboxes SET restore_deadline='2001-01-01 00:00:00' WHERE sandbox_id=?", user)
      create.mock.restore()
      await peer.wake(user)
    } else {
      assert.equal((await sandboxes.get(user))?.cubeSandboxId, 'pending-vm')
      runtime.probeState = async () => 'missing'
      await peer.tick()
      assert.equal((await activeRuns()).length, 0)
    }
  })
}

it('rolls back termination if closing the run fails and lets a peer recover the quota', async t => {
  const { pool, makePool, db, runtime, sandboxes, activeRuns } = await fixture(t)
  await db.rows('INSERT INTO tenant_quotas(owner_sub,max_running_sandboxes) VALUES(?,1)', user)
  const other = await pool.createSandbox(user, 'Other')
  await db.rows(`CREATE TEMP TRIGGER fail_release BEFORE UPDATE OF ended_at ON sandbox_runs
    WHEN NEW.end_reason='startup-failed' BEGIN SELECT RAISE(ABORT, 'release failed'); END`)
  t.mock.method(runtime, 'create', async (_user, options) => {
    await options.onAllocated('failed-vm')
    throw Error('init failed')
  }, { times: 1 })
  runtime.probeState = async () => 'missing'
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  await assert.rejects(pool.wake(user))
  assert.equal((await sandboxes.get(user))?.cubeSandboxId, 'failed-vm')
  assert.equal((await activeRuns()).length, 1)
  await db.rows('DROP TRIGGER fail_release')
  const peer = makePool()
  await peer.tick()
  assert.equal((await activeRuns()).length, 0)
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
  await peer.wake(user, undefined, other.sandboxId)
})

it('blocks publication until the first snapshot is committed, then reuses it on resume', async t => {
  const { pool, sandboxes, guestBackup, events, state } = await fixture(t)
  t.mock.method(guestBackup, 'snapshot', async () => ({ snapshotId: 'f'.repeat(64), skippedLargeFiles: 0 }), { times: 1 })
  await assert.rejects(pool.wake(user), /sandbox-snapshot-unconfirmed/)
  assert.equal(pool.getActive(user), null)
  assert.ok(!events.includes('start'))
  await pool.wake(user)
  assert.ok((await sandboxes.get(user))?.lastSnapshotId)
  await pool.sleep(user)
  const saved = state.snapshots
  await pool.wake(user)
  assert.equal(state.snapshots, saved)
})

it('continues after losing an init reply only when the same lease committed', async t => {
  const { pool, sandboxes, guestBackup, events } = await fixture(t)
  const init = t.mock.method(guestBackup, 'init', async () => { throw Error('lost init reply') })
  await assert.rejects(pool.wake(user), /lost init reply/)
  assert.ok(!events.includes('start'))
  init.mock.mockImplementation(async (_handle, epoch) => {
    await sandboxes.update(user, Number(epoch), { repoInitialized: true })
    throw Error('lost init reply')
  })
  await pool.wake(user)
  assert.equal(init.mock.callCount(), 2)
  assert.equal(events.filter(event => event === 'start').length, 1)
})

it('keeps failed restores charged until a peer confirms VM deletion', async t => {
  const { pool, makePool, db, runtime, guestBackup, state, activeRuns, sandboxes } = await fixture(t)
  await pool.wake(user)
  await db.rows("UPDATE sandboxes SET idle_policy='kill' WHERE sandbox_id=?", user)
  await pool.sleep(user)
  const failed = () => db.rows("SELECT * FROM sandbox_runs WHERE sandbox_id=? AND end_reason='restore-failed'", user)
  t.mock.method(runtime, 'create', async () => { throw Error('create failed') }, { times: 1 })
  await assert.rejects(pool.wake(user), /create failed/)
  assert.equal((await failed()).length, 0)
  t.mock.method(guestBackup, 'restore', async () => { throw Error('RESTIC_PASSWORD is required') }, { times: 1 })
  await assert.rejects(pool.wake(user), /RESTIC_PASSWORD/)
  assert.equal((await failed()).length, 0)
  const restore = t.mock.method(guestBackup, 'restore', async () => { throw new GuestRestoreFailed() })
  await assert.rejects(pool.wake(user), /restore failed/)
  assert.equal(state.destroys, 3)
  assert.equal((await activeRuns()).length, 0)
  const runs = await failed()
  assert.equal(runs.length, 1)
  assert.equal(runs[0]!.cube_sandbox_id, 'cube-3')
  assert.ok(runs[0]!.ended_at)
  t.mock.method(runtime, 'destroy', async () => { throw Error('delete failed') })
  await assert.rejects(pool.wake(user), /restore failed/)
  assert.equal((await failed()).length, 1)
  const peer = makePool()
  const id = 'cube-4'
  assert.equal((await activeRuns())[0]?.cube_sandbox_id, id)
  assert.equal((await activeRuns())[0]?.expires_ms, null)
  assert.equal((await sandboxes.get(user))?.state, 'restoring')
  await assert.rejects(peer.wake(user))
  assert.equal(state.creates, 4)
  // Per-instance recovery must still make progress when listing the fleet is unavailable.
  runtime.reconcile = async () => { throw Error('list unavailable') }
  runtime.probeState = async () => 'running'
  const deletes: string[] = []
  runtime.destroyById = async cube => {
    deletes.push(cube)
    if (deletes.length === 1) throw Error('still live')
  }
  await peer.tick()
  assert.equal((await activeRuns()).length, 1)
  await assert.rejects(pool.wake(user))
  assert.equal(state.creates, 4)
  state.now += 31_000
  await peer.tick()
  assert.deepEqual(deletes, [id, id])
  assert.equal((await activeRuns()).length, 0)
  assert.equal((await sandboxes.get(user))?.state, 'terminated')
  restore.mock.restore()
  assert.equal((await peer.wake(user)).handle.id, 'cube-5')
})

it('never boots a backed-up CubeSandbox when guest backup is unavailable', async t => {
  const { pool, state, activeRuns } = await fixture(t, false)
  await assert.rejects(pool.wake(user), /sandbox-backup-unavailable/)
  assert.equal(state.creates, 0)
  assert.equal((await activeRuns()).length, 0)
})

it('shows a durable pause after restart and rejects stale control destroy without waking the VM', async t => {
  const { pool, runtime, serviceUrl, sandboxes, db, state } = await fixture(t)
  const env = new Environments(db, 420_000)
  const lease = await env.acquire(user)
  const row = await sandboxes.claim(user, lease.holder)
  await sandboxes.update(user, row.leaseEpoch, { state: 'paused', cubeSandboxId: 'original' })
  await lease.release()
  let discarded = 0
  runtime.discardPaused = async target => {
    assert.equal(target.sandboxId, user)
    assert.equal(target.cubeSandboxId, 'original')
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

it('falls back to PG activity on Redis write failure and applies grace window during Redis read outage', async t => {
  const { makePool, sandboxes, state } = await fixture(t)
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

  redisDown = true
  state.now = initialActive + 30_000
  pool.recordActivity(user)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await sandboxes.get(user))!.lastActiveAt, state.now)

  const latestActive = state.now
  state.now = latestActive + 900_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'running')

  state.now = latestActive + 900_000 + 65_000
  await pool.tick()
  assert.equal((await sandboxes.get(user))?.state, 'paused')
})

it('publishes cross-gateway activity in pool.use() and avoids dual-attach leak on remote idle race', async t => {
  const { pool, makePool, sandboxes, runtime, state } = await fixture(t)
  const { handle } = await pool.wake(user)
  let attached = 0
  let detached = 0
  runtime.attachRunning = async () => { attached++; return { ...handle } }
  runtime.detach = () => { detached++ }

  const peer = makePool()
  const baseActive = (await sandboxes.get(user))!.lastActiveAt
  state.now = baseActive + 899_999
  await peer.use(user, async () => {
    state.now = baseActive + 900_001
    await pool.tick()
    assert.equal((await sandboxes.get(user))?.state, 'running')
  })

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
  const { pool, runtime, guestBackup, state, activeRuns } = await fixture(t)
  runtime.detach = () => {}
  const { handle } = await pool.wake(user)
  await pool.sleep(user)

  state.canPause = false
  const start = t.mock.method(guestBackup, 'start', async () => { throw Error('backup-start-failed') })
  await assert.rejects(pool.wake(user), /backup-start-failed/)
  start.mock.restore()
  assert.equal((await activeRuns()).length, 1)

  let probed: 'running' | 'paused' = 'running'
  runtime.reconcile = async () => ({ lost: new Set(), running: new Map() })
  runtime.probeState = async () => probed
  state.now += 35_000
  await pool.tick()
  assert.equal((await activeRuns()).length, 1)

  probed = 'paused'
  state.now += 35_000
  await pool.tick()
  assert.equal((await activeRuns()).length, 0)

  const resumed = await pool.wake(user)
  assert.equal(resumed.handle.id, handle.id)
  assert.equal((await activeRuns()).length, 1)
})

it('uses the registered standard for standby, first wake and recreation on another gateway', async t => {
  const { db, makePool, runtime } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-std',1,1),('developer','dsh-dev',1,1)")
  const templates = new BusinessTemplates(db, 'dsh-dev')
  const governance = new UserGovernanceStore(db)
  const pool = makePool(templates, governance)
  const create = t.mock.method(runtime, 'create')
  const { handle } = await pool.wake(user)
  await pool.controlSandbox(user, 'destroy', handle.id)
  await makePool(templates, governance).wake(user)
  assert.deepEqual(create.mock.calls.map(c => c.arguments[1].template), ['dsh-std', 'dsh-std'])
  assert.equal(await templates.forAccount(''), 'dsh-std')
})

it('isolates a malformed visible template without hiding healthy sandboxes or allowing fallback creation', async t => {
  const { db, makePool } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-std',1,1),('developer','',1,1)")
  const templates = new BusinessTemplates(db, 'fallback', 'standard')
  const pool = makePool(templates, new UserGovernanceStore(db))
  const named = await pool.createSandbox(user, 'Valid', 'standard')
  await pool.wake(user)
  assert.deepEqual((await pool.listProfiles()).map(p => p.code), ['standard'])
  assert.deepEqual((await pool.listSandboxes(user)).map(s => s.sandboxId).sort(), [user, named.sandboxId].sort())
  await assert.rejects(pool.createSandbox(user, 'Invalid', 'developer'), /missing, invalid or disabled/)
  await db.rows("UPDATE business_templates SET cube_template_id='dsh-dev' WHERE code='developer'")
  assert.deepEqual((await pool.listProfiles()).map(p => p.code), ['developer', 'standard'])
  await db.rows('DROP TABLE business_templates')
  await db.rows('CREATE TABLE business_templates(code TEXT)')
  await assert.rejects(pool.listProfiles(), /no such column/)
})

for (const binding of ['account', 'policy']) {
  it('keeps named sandboxes usable when a virtual default has a broken ' + binding + ' binding', async t => {
    const { db, makePool, state } = await fixture(t)
    await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
    await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-std',1,1),('developer','',1,1)")
    const templates = new BusinessTemplates(db, 'fallback', 'standard',
      binding === 'account' ? JSON.stringify({ [user]: 'developer' }) : undefined)
    const governance = new UserGovernanceStore(db)
    if (binding === 'policy') await governance.upsertUserPolicy(user, { profileCode: 'developer' })
    const pool = makePool(templates, governance)
    const named = await pool.createSandbox(user, 'Valid', 'standard')
    await pool.wake(user, undefined, named.sandboxId)
    const peer = makePool(templates, governance)
    const [placeholder, actual] = await peer.listSandboxes(user)
    assert.equal(placeholder?.profileCode, 'developer')
    assert.equal(placeholder?.profileUnavailable, true)
    assert.equal(placeholder?.allowSkillInstall, false)
    assert.equal(actual?.state, 'running')
    const summary = await peer.getUserGovernanceSummary(user)
    assert.equal(summary?.policy.profileCode, 'developer')
    assert.equal(summary?.profileUnavailable, true)
    assert.equal(summary?.sandboxes.length, 1)
    await assert.rejects(peer.wake(user), /missing, invalid or disabled/)
    assert.equal(state.creates, 1)
    await db.rows("UPDATE business_templates SET cube_template_id='dsh-dev' WHERE code='developer'")
    assert.equal((await peer.listSandboxes(user))[0]?.profileUnavailable, undefined)
    assert.equal((await peer.getUserGovernanceSummary(user))?.profileUnavailable, undefined)
  })
}

it('rejects a missing standard before allocation without blocking named developer sandboxes', async t => {
  const { db, makePool, state, sandboxes } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  await db.rows("INSERT INTO business_templates VALUES ('developer','dsh-dev',1,1)")
  const pool = makePool(new BusinessTemplates(db, 'dsh-fallback'), new UserGovernanceStore(db))
  await assert.rejects(pool.wake(user), /missing, invalid or disabled/)
  assert.equal(state.creates, 0)
  assert.equal(await sandboxes.get(user), null)
  const named = await pool.createSandbox(user, 'Named', 'developer')
  await pool.wake(user, undefined, named.sandboxId)
  assert.equal((await pool.listSandboxes(user))[0]?.profileUnavailable, true)
  assert.ok((await pool.listSandboxes(user)).some(s => s.sandboxId === named.sandboxId && s.state === 'running'))
  assert.equal((await pool.getUserGovernanceSummary(user))?.sandboxes.length, 1)
})

it('boots a default sandbox when business_templates is empty and default template is unset', async t => {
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

it('evicts a standalone sandbox when admin governance overrides it to pause and cleans up attach errors', async t => {
  const { db, makePool, runtime, sandboxes } = await fixture(t)
  await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN, default_idle_policy TEXT)')
  await db.rows("INSERT INTO business_templates VALUES ('standard','dsh-std',1,1,'none'),('developer','dsh-dev',1,1,'pause')")
  const templates = new BusinessTemplates(db, 'dsh-std', 'standard')
  const governance = new UserGovernanceStore(db)
  const pool = makePool(templates, governance)
  const { handle } = await pool.wake(user)
  assert.equal((await sandboxes.get(user))!.idlePolicy, 'none')

  await governance.upsertUserPolicy(user, { idlePolicy: 'pause', idlePauseSec: 60 })
  const second = await pool.createSandbox(user, 'Second', 'developer')
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE owner_sub=?', user)
  await pool.wake(user, undefined, second.sandboxId)
  assert.equal((await sandboxes.get(user))?.state, 'paused')

  await db.rows("UPDATE business_templates SET enabled=0 WHERE code='developer'")
  const peer = makePool(templates, governance)
  const secondRow = (await sandboxes.get(second.sandboxId))!
  let detachCount = 0
  runtime.attachRunning = async (row) => ({
    ...handle, id: row.cubeSandboxId ?? secondRow.cubeSandboxId!, cubeSandboxId: row.cubeSandboxId ?? secondRow.cubeSandboxId!,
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
})

it('reports session exclusions from the saved sandbox on both gateways and on sync', async t => {
  const { pool, makePool, db, serviceUrl } = await fixture(t)
  await db.rows('INSERT INTO sandboxes(sandbox_id,owner_sub,name,backup_enabled,session_persist) VALUES (?,?,?,1,0)', user, user, user)
  const peer = makePool()
  assert.equal((await peer.getSharedStatus(user)).sessionsExcluded, true)
  await pool.wake(user)
  assert.equal((await peer.getSharedStatus(user)).sessionsExcluded, true)
  const overview = await (await fetch(serviceUrl + '/_ac/api/overview')).json()
  assert.equal(overview.sandbox.sessionsExcluded, true)
  const saved = await (await fetch(serviceUrl + '/_ac/api/sync', { method: 'POST' })).json()
  assert.ok(saved.snapshotId)
  assert.equal(saved.sessionsExcluded, true)
})

it('reports skippedLargeFiles from /_ac/api/sync for partial saves', async t => {
  const { pool, serviceUrl, state } = await fixture(t)
  await pool.wake(user)
  state.skippedLargeFiles = 2
  const res = await fetch(serviceUrl + '/_ac/api/sync', { method: 'POST' })
  assert.equal(res.status, 200)
  const body = await res.json() as { skippedLargeFiles: number; snapshotId: string | null }
  assert.equal(body.skippedLargeFiles, 2)
  assert.ok(body.snapshotId)
})
