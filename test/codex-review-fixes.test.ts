import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { Environments, openDatabase } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { TaskBusy } from '../src/agent/native.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { BusinessTemplates, InvalidBusinessTemplate } from '../src/agent/templates.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import type { BackupControl } from '../src/runtime/sandbox-run.js'
import type { SandboxHandle } from '../src/runtime/types.js'
import { GatewayMetrics } from '../src/server/metrics.js'
import { handlePresign } from '../src/server/presign.js'
import { S3Storage } from '../src/storage/s3.js'
import { makeFakeRuntime, mockDshServer } from './fixtures/mock-sandbox.js'

async function listen(t: TestContext, server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

it('rejects unbacked kill templates promising persistence and never fakes sync updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-1-'))
  const db = await openDatabase(dir)
  const dsh = await mockDshServer()
  t.after(async () => {
    await dsh.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  await db.rows(`CREATE TABLE business_templates (
    code TEXT PRIMARY KEY, name TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN,
    workspace_backup BOOLEAN, session_persist BOOLEAN, profile_persist BOOLEAN, allow_skill_install BOOLEAN,
    default_idle_policy TEXT
  )`)
  await db.rows(`INSERT INTO business_templates VALUES
    ('bad-kill','Bad','tpl-1',1,1,0,1,0,0,'kill'),
    ('ok-pause','Unbacked Pause','tpl-1',1,1,0,1,0,0,'pause')`)

  const templates = new BusinessTemplates(db, 'tpl-1')
  await assert.rejects(() => templates.byCode('bad-kill'), InvalidBusinessTemplate)
  const okPause = await templates.byCode('ok-pause')
  assert.equal(okPause.workspaceBackup, false)
  assert.equal(okPause.defaultIdlePolicy, 'pause')

  await assert.rejects(
    () => db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,idle_policy,backup_enabled,session_persist)
                   VALUES ('bad-sb','alice','Bad','kill',0,1)`),
    /CHECK constraint/i,
  )

  const { runtime } = makeFakeRuntime(dsh.url, () => Date.now())
  const remoteRuntime = { ...runtime, provider: 'cubesandbox' as const }
  const pool = new AccountSandboxPool({
    sandboxes,
    templates,
    runtime: remoteRuntime,
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: Date.now() }),
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 60_000,
  })
  const created = await pool.createSandbox('alice', 'Unbacked', 'ok-pause')
  await pool.wake('alice', undefined, created.sandboxId)
  const syncRes = await pool.sync('alice', 'manual', created.sandboxId)
  assert.ok(syncRes)
  assert.equal(syncRes.backupEnabled, false)
  assert.equal(syncRes.snapshotId, null)
  assert.equal(syncRes.syncedAt, null)
})

it('preserves sole unbacked paused VM on gateway shutdown even after transient lease check failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-2-'))
  const db = await openDatabase(dir)
  const dsh = await mockDshServer()
  t.after(async () => {
    await dsh.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  await db.rows(`CREATE TABLE business_templates (
    code TEXT PRIMARY KEY, name TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN,
    workspace_backup BOOLEAN, session_persist BOOLEAN, default_idle_policy TEXT
  )`)
  await db.rows(`INSERT INTO business_templates VALUES ('nobackup','NoBackup','tpl-1',1,1,0,1,'pause')`)
  const templates = new BusinessTemplates(db, 'tpl-1', 'nobackup')

  let destroyCalls = 0
  let failNextLeaseCheck = false
  const envs = new Environments(db, 30_000)
  const origAcquire = envs.acquire.bind(envs)
  envs.acquire = async (account: string) => {
    const owner = await origAcquire(account)
    const origCheck = owner.check
    return {
      ...owner,
      check: async (ttl?: number) => {
        if (failNextLeaseCheck) {
          failNextLeaseCheck = false
          throw new Error('transient-lease-renew-error')
        }
        return origCheck(ttl)
      },
    }
  }

  const { runtime } = makeFakeRuntime(dsh.url, () => Date.now())
  const remoteRuntime = {
    ...runtime,
    provider: 'cubesandbox' as const,
    rejoin: async () => null,
    detach: () => {},
    pause: async (h: SandboxHandle) => {
      const ok = await runtime.pause!(h)
      failNextLeaseCheck = true
      return ok
    },
    destroy: async (h: SandboxHandle) => {
      destroyCalls++
      return runtime.destroy(h)
    },
  }

  const pool = new AccountSandboxPool({
    sandboxes,
    templates,
    runtime: remoteRuntime,
    native: { environments: envs, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: Date.now() }),
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 60_000,
  })

  await pool.wake('alice')
  await assert.rejects(() => pool.sleep('alice', 'sleep'), /transient-lease-renew-error/)
  await pool.shutdownAll()
  assert.equal(destroyCalls, 0)
})

it('reverts pausing on pre-pause DSH errors and self-heals stuck pausing rows in reconcile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-pausing-'))
  const db = await openDatabase(dir)
  let failSessionList = false
  const dshUrl = await listen(t, createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) return res.writeHead(302, { 'set-cookie': 'dsh_sid=c; Path=/', location: '/' }).end()
    if (req.url === '/api/workspace/create') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, value: { workspace: { workspaceId: 'w1' } } } }))
    }
    if (req.url === '/api/schedule/list') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, value: { items: [], total: 0 } } }))
    }
    if (req.url === '/api/session/list') {
      if (failSessionList) return res.writeHead(503).end('dsh-busy')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, value: { items: [] } } }))
    }
    res.writeHead(404).end()
  }))
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })

  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  let now = Date.now()
  let probeResult: 'running' | 'paused' | 'missing' = 'paused'
  let pauseCalls = 0
  const { runtime } = makeFakeRuntime(dshUrl, () => now, 'cubesandbox')
  const envs = new Environments(db, 30_000)
  const pool = new AccountSandboxPool({
    sandboxes,
    guestBackup: {
      init: async (_h, epoch) => { await db.rows('UPDATE sandboxes SET repo_initialized=1 WHERE sandbox_id=? AND lease_epoch=?', 'alice', epoch) },
      start: async () => {},
      stop: async () => {},
      refresh: async () => {},
      restore: async () => {},
      snapshot: async (_h, epoch) => {
        const snap = 'b'.repeat(64)
        await db.rows('UPDATE sandboxes SET last_snapshot_id=? WHERE sandbox_id=? AND lease_epoch=?', snap, 'alice', epoch)
        return { snapshotId: snap, skippedLargeFiles: 0 }
      },
    },
    runtime: {
      ...runtime,
      pause: async (h) => { pauseCalls++; return runtime.pause!(h) },
      reconcile: async () => ({ lost: new Set<string>() }),
      probeState: async () => probeResult,
    },
    native: { environments: envs, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 600_000,
    syncIntervalMs: 0,
    renewIntervalMs: 600_000,
    clock: () => now,
  })

  await pool.wake('alice')
  // 1) Pre-pause DSH 503 error before Cube pause is ever called -> DB MUST revert back to 'running'!
  failSessionList = true
  await assert.rejects(() => pool.sleep('alice', 'sleep'))
  assert.equal(pauseCalls, 0)
  assert.equal((await sandboxes.get('alice'))?.state, 'running')
  const workRelease = await pool.beginWebWork('alice', 'alice')
  assert.ok(workRelease, 'mutating Web RPC still allowed after pre-pause abort')
  workRelease()

  // 2) Simulate stuck 'pausing' after Cube already paused (e.g. pod crashed before DB commit) -> reconcile heals to 'paused' and frees quota!
  failSessionList = false
  await db.rows("UPDATE sandboxes SET sandbox_state='pausing' WHERE sandbox_id='alice'")
  probeResult = 'paused'
  now += 60_000
  await pool.tick()
  assert.equal((await sandboxes.get('alice'))?.state, 'paused')
  const openRuns = await db.rows("SELECT 1 FROM sandbox_runs WHERE sandbox_id='alice' AND ended_at IS NULL")
  assert.equal(openRuns.length, 0)

  // 3) Simulate stuck 'pausing' while Cube VM is still 'running' -> reconcile heals back to 'running'!
  await db.rows("UPDATE sandboxes SET sandbox_state='pausing' WHERE sandbox_id='alice'")
  probeResult = 'running'
  now += 60_000
  await pool.tick()
  assert.equal((await sandboxes.get('alice'))?.state, 'running')
})

it('fences schedule/prompt RPCs during sleep snapshot, prevents HTTP early-disconnect pin leaks, and isolates WS reconnect pins', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-concurrency-'))
  const db = await openDatabase(dir)
  const dsh = await mockDshServer()
  let now = Date.now()
  t.after(async () => {
    await dsh.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  await db.rows(`INSERT INTO tenant_quotas(owner_sub,max_running_sandboxes,max_cpu_mcpu,max_mem_mb)
                 VALUES ('alice',1,4000,4096)`)

  const { runtime } = makeFakeRuntime(dsh.url, () => now)
  const sharedRuntime = {
    ...runtime,
    attachRunning: async (row: { sandboxId: string; ownerSub: string; cubeSandboxId: string | null }) =>
      row.cubeSandboxId ? {
        id: row.cubeSandboxId, user: row.ownerSub, sandboxId: row.sandboxId,
        provider: runtime.provider, cubeSandboxId: row.cubeSandboxId,
        serviceUrl: dsh.url, serviceToken: 'test-token', createdAt: now, renewedAt: now,
        workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud',
      } : null,
    detach: () => {},
  }
  const envsA = new Environments(db, 30_000)
  const envsB = new Environments(db, 30_000)

  let inSnapshot = Promise.withResolvers<void>()
  let finishSnapshot = Promise.withResolvers<void>()
  let gateSnapshot = false
  const guestBackup: BackupControl = {
    init: async (h, epoch) => { await db.rows('UPDATE sandboxes SET repo_initialized=1 WHERE sandbox_id=? AND lease_epoch=?', h.sandboxId ?? h.user, epoch) },
    start: async () => {},
    stop: async () => {},
    refresh: async () => {},
    restore: async () => {},
    snapshot: async (h, epoch) => {
      if (gateSnapshot) {
        inSnapshot.resolve()
        await finishSnapshot.promise
      }
      const snap = 'c'.repeat(64)
      await db.rows('UPDATE sandboxes SET last_snapshot_id=? WHERE sandbox_id=? AND lease_epoch=?', snap, h.sandboxId ?? h.user, epoch)
      return { snapshotId: snap, skippedLargeFiles: 0 }
    },
  }

  const poolA = new AccountSandboxPool({
    sandboxes, guestBackup, runtime: { ...sharedRuntime, provider: 'cubesandbox' },
    native: { environments: envsA, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 3_600_000, clock: () => now,
  })
  const poolB = new AccountSandboxPool({
    sandboxes, guestBackup, runtime: { ...sharedRuntime, provider: 'cubesandbox' },
    native: { environments: envsB, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 3_600_000, clock: () => now,
  })

  await poolA.wake('alice')

  // 1) HTTP early disconnect during beginWebWork MUST NOT leak pin or renewal timer!
  let abortedDuringPin = false
  const origPin = envsA.pin.bind(envsA)
  envsA.pin = async (id, ttl, custom) => {
    const pinId = await origPin(id, ttl, custom)
    abortedDuringPin = true
    return pinId
  }
  const leaked = await poolA.beginWebWork('alice', 'alice', () => abortedDuringPin)
  envsA.pin = origPin
  assert.equal(leaked, null)
  assert.equal(await envsB.hasActivePin('alice', true), false)

  // 2) WS fast-reconnect: closing old WS while new WS opens must NOT delete new WS's pin!
  const releaseWs1 = await poolA.beginWs('alice')
  const releaseWs2 = await poolA.beginWs('alice')
  await releaseWs1()
  assert.equal(await envsB.hasActivePin('alice', true), true, 'WS #2 pin remains intact after WS #1 unpin')
  const sb2 = await poolB.createSandbox('alice', 'Second')
  await assert.rejects(() => poolB.wake('alice', undefined, sb2.sandboxId), /sandbox-quota-exceeded/)
  await releaseWs2()
  assert.equal(await envsB.hasActivePin('alice', true), false)

  // 3) Mutating Web RPC (e.g. schedule/create) during sleep snapshot MUST be rejected (503) because DB is already 'pausing'!
  gateSnapshot = true
  const sleepPromise = poolA.sleep('alice', 'sleep')
  await inSnapshot.promise
  assert.equal((await sandboxes.get('alice'))?.state, 'pausing')
  assert.equal(await poolB.beginWebWork('alice', 'alice'), null, 'schedule/prompt blocked during sleep snapshot')
  finishSnapshot.resolve()
  await sleepPromise
  assert.equal((await sandboxes.get('alice'))?.state, 'paused')
})

it('keeps backup metadata truthful on periodic reuse and clears stale error when a newer snapshot arrives', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-4-'))
  const db = await openDatabase(dir)
  const dsh = await mockDshServer()
  let now = 1_700_000_000_000
  t.after(async () => {
    await dsh.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  const gov = new UserGovernanceStore(db)
  await gov.ensure()
  const metrics = new GatewayMetrics()
  const { runtime } = makeFakeRuntime(dsh.url, () => now)

  let snapshotCalls = 0
  let failManual = false
  const snap1 = 'a'.repeat(64)
  const snap2 = 'f'.repeat(64)
  const guestBackup: BackupControl = {
    init: async (_h, epoch) => {
      await db.rows('UPDATE sandboxes SET repo_initialized=1 WHERE sandbox_id=? AND lease_epoch=?', 'alice', epoch)
    },
    start: async () => {},
    stop: async () => {},
    refresh: async () => {},
    restore: async () => {},
    snapshot: async (_h, epoch) => {
      snapshotCalls++
      if (failManual) throw new Error('restic-upload-timeout')
      await db.rows('UPDATE sandboxes SET repo_initialized=1, last_snapshot_id=? WHERE sandbox_id=? AND lease_epoch=?',
        snap1, 'alice', epoch)
      return { snapshotId: snap1, skippedLargeFiles: 4 }
    },
  }

  const pool = new AccountSandboxPool({
    sandboxes,
    governance: gov,
    observers: [metrics.lifecycleObserver()],
    guestBackup,
    runtime: { ...runtime, provider: 'cubesandbox' },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 600_000,
    syncIntervalMs: 0,
    renewIntervalMs: 600_000,
    clock: () => now,
  })

  await pool.wake('alice')
  const t1 = now
  const first = await pool.sync('alice', 'manual')
  assert.equal(first?.snapshotId, snap1)
  assert.equal(first?.skippedLargeFiles, 4)
  assert.equal(first?.syncedAt, t1)

  now += 60_000
  failManual = true
  await assert.rejects(() => pool.sync('alice', 'manual'), /restic-upload-timeout/)
  assert.match(pool.getStatus('alice').syncError ?? '', /restic-upload-timeout/)

  // Periodic reuse of SAME snap1: preserves t1, skippedLargeFiles=4, syncError, and exact metrics (ok=1, error=1).
  now += 60_000
  const p1 = await pool.sync('alice', 'periodic')
  assert.equal(p1?.reused, true)
  assert.equal(p1?.syncedAt, t1)
  assert.equal(p1?.skippedLargeFiles, 4)
  assert.equal((await sandboxes.get('alice'))?.oversizedSkippedCount, 4)
  assert.match(pool.getStatus('alice').syncError ?? '', /restic-upload-timeout/)

  // Simulate background ac-backupd / peer replica committing a NEWER snap2 with skipped=2 -> clears stale syncError!
  const t2Iso = new Date(now + 10_000).toISOString()
  await db.rows('UPDATE sandboxes SET last_snapshot_id=?, last_synced_at=?, oversized_skipped_count=2 WHERE sandbox_id=?',
    snap2, t2Iso, 'alice')
  const statusAfterPeer = await pool.getSharedStatus('alice')
  assert.equal(statusAfterPeer.lastSnapshotId, snap2)
  assert.equal(statusAfterPeer.skippedLargeFiles, 2)
  assert.equal(statusAfterPeer.syncError, null)

  const rendered = await metrics.render({
    activeSandboxesLocal: 1, wsConnectionsLocal: 0, draining: false, redisCircuitOpen: false, redisErrorsTotal: 0,
  })
  assert.match(rendered, /aresclaw_backup_events_total\{result="ok"\} 1/)
  assert.match(rendered, /aresclaw_backup_events_total\{result="error"\} 1/)
})

it('never pre-charges S3 quota on unuploaded presign PUT links and keeps summary/overview accounting consistent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-9-'))
  const db = await openDatabase(dir)
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const gov = new UserGovernanceStore(db)
  await gov.ensure()
  await gov.upsertUserPolicy('alice', { s3QuotaBytes: 10 * 1024 * 1024 })
  await db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name) VALUES ('alice','alice','Default')`)

  const s3Endpoint = await listen(t, createServer((_req, res) => { res.writeHead(200).end() }))
  const storage = new S3Storage({
    endpoint: s3Endpoint, bucket: 'bucket', region: 'us-east-1', prefix: 'ac/',
    forcePathStyle: true, accessKeyId: 'k', secretAccessKey: 's',
  })
  const origin = await listen(t, createServer(async (req, res) => {
    const handled = await handlePresign(req, res, new URL(req.url!, origin), 'alice', storage, { governance: gov })
    if (!handled) res.writeHead(404).end()
  }))

  const fourMiB = 4 * 1024 * 1024
  const fakeSha = createHash('sha256').update('placeholder').digest('hex')
  const postPresign = (body: unknown) => fetch(origin + '/_ac/api/artifacts/presign', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  // Request TWO 4 MiB upload links without uploading -> 0 bytes, no false 80% warning, and consistent across all endpoints!
  assert.equal((await postPresign({ name: 'a.bin', bytes: fourMiB, sha256: fakeSha, sessionId: 's1' })).status, 200)
  assert.equal((await postPresign({ name: 'b.bin', bytes: fourMiB, sha256: fakeSha, sessionId: 's1' })).status, 200)
  const summary = await gov.getUserSandboxSummary('alice')
  const overview = await gov.clusterOverview()
  assert.equal(summary.storage.artifactsBytes, 0)
  assert.equal(summary.storage.totalBytes, 0)
  assert.equal(summary.storage.warning, false)
  assert.equal(summary.storage.workspaceUsageAvailable, false)
  assert.equal(overview.s3TotalBytes, summary.storage.totalBytes)
})
