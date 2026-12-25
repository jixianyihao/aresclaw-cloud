import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { Environments, openDatabase } from '../src/agent/db.js'
import { Workspaces } from '../src/agent/workspaces.js'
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
  const workspaces = new Workspaces(db)
  await workspaces.ensure()
  const storage = new LocalFsStorage(join(root.path, 'storage'))
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const session = { activeCount: 1, lastActiveAt: Date.now() }
  const state = {
    now: session.lastActiveAt, creates: 0, connects: 0, snapshots: 0, destroys: 0,
    failBackup: false, capacity: true, canPause: true, busy: false, failExtendOnce: false,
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
        id: 'vm-' + state.creates, user: account, provider: 'cubesandbox', cubeSandboxId: 'cube-' + state.creates,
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
      await workspaces.update(handle.user, Number(epoch), { repoInitialized: true })
    },
    async start() { events.push('start') },
    async stop() { events.push('stop') },
    async refresh() { events.push('refresh') },
    async snapshot(handle, epoch) {
      events.push('snapshot')
      if (state.failBackup) throw Error('snapshot-failed')
      const snapshotId = (++state.snapshots).toString(16).padStart(64, '0')
      // The restic proxy records the snapshot before acknowledging the guest.
      await workspaces.update(handle.user, Number(epoch), { lastSnapshotId: snapshotId })
      return { snapshotId, skippedLargeFiles: 2 }
    },
    async restore(_handle, _epoch, snapshotId) { events.push('restore-' + snapshotId) },
  }
  const pool = new AccountSandboxPool({
    runtime, storage, workspaces, guestBackup: withGuest ? guestBackup : undefined,
    getUserSessionState: () => session, clock: () => state.now,
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
    native: { enabled: () => true, environments: new Environments(db, 420_000), earlyMs: 1000, batchSize: 2 },
  })
  const url = serviceUrl + '/_ac/api/workspace/policy'
  async function change(mode: LifecycleMode, backupEnabled?: boolean) {
    const current = await fetch(url)
    assert.equal(current.status, 200)
    const { version } = await current.json()
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, backupEnabled, expectedVersion: version, confirmDataLoss: true }),
    })
    assert.equal(res.status, 200, await res.text())
    assert.equal((await workspaces.get(user))?.version, version + 1)
  }
  const activeRuns = () => db.rows('SELECT * FROM sandbox_runs WHERE workspace_id=? AND ended_at IS NULL', user)
  return { pool, state, events, workspaces, change, activeRuns, db, storage, serviceUrl, runtime }
}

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
  assert.deepEqual(await missing.json(), { error: 'workspace-archive-unavailable' })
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
  const { pool, state, change, workspaces } = await fixture(t)
  await change('ephemeral')
  const { handle } = await pool.wake(user)
  state.failExtendOnce = true
  await assert.rejects(pool.setWorkspacePolicy(user, policyForMode('kill'), 1), /extend-failed/)
  const row = await workspaces.get(user)
  assert.ok(row?.ephemeral && !row.backupEnabled)
  assert.equal(handle.ttlMs, 300_000)
  assert.equal(pool.getActive(user)?.handle.id, handle.id)
  assert.equal(state.destroys, 0)
})

it('releases a paused reservation and checks quota again before reconnecting', async t => {
  const { pool, change, state, activeRuns, db, workspaces } = await fixture(t)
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
  assert.equal((await workspaces.get(user))?.state, 'paused')
  assert.equal((await activeRuns()).length, 0)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=0 WHERE principal_id=?', user)
  await assert.rejects(pool.wake(user), /quota-exceeded/)
  assert.equal(state.connects, 0)
  await db.rows('UPDATE tenant_quotas SET max_running_sandboxes=1 WHERE principal_id=?', user)
  assert.equal((await pool.wake(user)).handle.id, original.handle.id)
  const runs = await activeRuns()
  assert.equal(runs.length, 1)
  assert.notEqual(runs[0]!.run_id, before.run_id)
  assert.equal(runs[0]!.sandbox_id, before.sandbox_id)
  assert.equal(state.creates, 1)
})

it('expires a backed-up pause at 24 hours without reconnecting it', async t => {
  const { pool, change, workspaces, state } = await fixture(t)
  await change('pause')
  await pool.wake(user)
  await pool.sleep(user)
  const paused = await workspaces.get(user)
  assert.ok(paused?.pausedAt && paused.lastSnapshotId)
  state.now = paused.pausedAt + 86_400_000 - 1
  await pool.tick()
  assert.equal(state.destroys, 0)
  state.now++
  await pool.tick()
  assert.equal(state.destroys, 1)
  assert.equal(state.connects, 0)
  assert.equal((await workspaces.get(user))?.state, 'terminated')
})

it('does not fork a paused workspace without backups on a capacity conflict', async t => {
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
  const { pool, change, state, events, activeRuns, workspaces } = await fixture(t)
  await change('kill')
  const original = await pool.wake(user)
  await pool.sync(user)
  assert.equal(pool.getStatus(user).skippedLargeFiles, 2)
  const first = (await workspaces.get(user))?.lastSnapshotId
  assert.ok(first)
  state.failBackup = true
  await assert.rejects(pool.sleep(user), /snapshot-failed/)
  assert.equal(pool.getStatus(user).state, 'running')
  assert.equal(state.destroys, 0)
  assert.equal((await activeRuns()).length, 1)
  assert.equal((await workspaces.get(user))?.lastSnapshotId, first)
  state.failBackup = false
  state.now += 1_800_000
  await pool.tick()
  assert.equal(state.destroys, 1)
  assert.equal((await activeRuns()).length, 0)
  const final = await workspaces.get(user)
  assert.equal(final?.state, 'terminated')
  assert.ok(final?.lastSnapshotId && final.lastSnapshotId !== first)
  assert.ok(events.lastIndexOf('snapshot') < events.indexOf('destroy'))
  assert.notEqual((await pool.wake(user)).handle.id, original.handle.id)
  assert.ok(events.includes('restore-' + final.lastSnapshotId))
  assert.equal(events.filter(event => event === 'init').length, 1)
})

it('retires ephemeral workspaces and releases their quota at turn completion without backing up files', async t => {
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
  const { pool, workspaces, state, activeRuns } = await fixture(t, false)
  await assert.rejects(pool.setWorkspacePolicy(user, policyForMode('kill'), 0), /workspace-backup-unavailable/)
  assert.equal((await workspaces.get(user))?.version ?? 0, 0)
  await workspaces.setPolicy(user, policyForMode('pause'), 0)
  await assert.rejects(pool.wake(user), /workspace-backup-unavailable/)
  assert.equal(state.creates, 0)
  assert.equal((await activeRuns()).length, 0)
})

it('shows a durable pause after restart and rejects a stale SDK destroy without waking the VM', async t => {
  const { pool, runtime, serviceUrl, workspaces, storage, db, state } = await fixture(t)
  const env = new Environments(db, 420_000)
  const lease = await env.acquire(user)
  const row = await workspaces.claim(user, lease.holder)
  await workspaces.update(user, row.leaseEpoch, { state: 'paused', sandboxId: 'original' })
  await lease.release()
  await storage.putJson(userManifestKey(user), {
    user, sandboxId: 'original', revision: 2, workspaceBlob: emptyWorkspaceRef(),
    dshStateBlob: { bytes: 9 }, indexBlob: await storage.putJson('index', { files: [], sessions: [] }),
  })
  let discarded = 0
  runtime.discardPaused = async (account, manifest, strict) => {
    assert.equal(account, user)
    assert.equal(manifest.sandboxId, 'original')
    assert.equal(strict, true)
    discarded++
  }
  const overview = await (await fetch(serviceUrl + '/_ac/api/overview')).json()
  assert.equal(overview.sandbox.id, 'original')
  assert.equal(overview.sandbox.state, 'paused')
  await assert.rejects(pool.controlSandbox(user, 'destroy', 'stale'))
  assert.equal(discarded, 0)
  await pool.controlSandbox(user, 'destroy', 'original')
  assert.equal((await workspaces.get(user))?.state, 'terminated')
  assert.equal(discarded, 1)
  assert.equal(state.connects + state.creates, 0)
})
