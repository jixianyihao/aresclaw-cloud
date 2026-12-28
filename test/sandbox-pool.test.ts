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
    now: session.lastActiveAt, creates: 0, connects: 0, snapshots: 0, destroys: 0,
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
    if (req.url === '/?token=test') return res.writeHead(302, { 'set-cookie': 'dsh=ok; Path=/' }).end()
    if (req.headers.cookie !== 'dsh=ok') return res.writeHead(401).end()
    const items = req.url === '/api/session/list' ? [{ running: state.busy }] : []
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
        id: 'cube-' + state.creates, user: account, provider: 'cubesandbox', cubeSandboxId: 'cube-' + state.creates,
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
      await sandboxes.update(handle.user, Number(epoch), { repoInitialized: true })
    },
    async start() { events.push('start') },
    async stop() { events.push('stop') },
    async refresh() { events.push('refresh') },
    async snapshot(handle, epoch) {
      events.push('snapshot')
      if (state.failBackup) throw Error('snapshot-failed')
      const snapshotId = (++state.snapshots).toString(16).padStart(64, '0')
      // The restic proxy records the snapshot before acknowledging the guest.
      await sandboxes.update(handle.user, Number(epoch), { lastSnapshotId: snapshotId })
      return { snapshotId, skippedLargeFiles: state.skippedLargeFiles }
    },
    async restore(_handle, _epoch, snapshotId) { events.push('restore-' + snapshotId) },
  }
  const makePool = (templates?: BusinessTemplates, governance?: UserGovernanceStore) => new AccountSandboxPool({
    runtime, storage, sandboxes, templates, governance, guestBackup: withGuest ? guestBackup : undefined,
    getUserSessionState: () => session, clock: () => state.now,
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 420_000), earlyMs: 1000, batchSize: 2 },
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
  return { pool, makePool, state, session, events, sandboxes, change, activeRuns, db, storage, serviceUrl, runtime }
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
  await makePool(undefined, governance).tick()
  assert.deepEqual(discarded, [])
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
  const { pool, change, state, events, activeRuns, sandboxes } = await fixture(t)
  await change('kill')
  const original = await pool.wake(user)
  state.skippedLargeFiles = 2
  await pool.sync(user)
  assert.equal(pool.getStatus(user).skippedLargeFiles, 2)
  const first = (await sandboxes.get(user))?.lastSnapshotId
  assert.ok(first)
  state.failBackup = true
  await assert.rejects(pool.sleep(user), /snapshot-failed/)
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
