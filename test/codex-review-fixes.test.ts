import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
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

it('#1 rejects unbacked kill templates promising persistence and never fakes sync updates', async t => {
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

  // Direct SQL insertion of contradictory sandbox row is blocked by CHECK constraint.
  await assert.rejects(
    () => db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,idle_policy,backup_enabled,session_persist)
                   VALUES ('bad-sb','alice','Bad','kill',0,1)`),
    /CHECK constraint/i,
  )

  // Manual sync on an unbacked remote sandbox reports backupEnabled=false, snapshotId=null, syncedAt=null.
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

it('#2 preserves sole unbacked paused VM on gateway shutdown even if lease check failed after pause confirmation', async t => {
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
      // Simulate transient DB lease renew failure right after Cube confirms pause.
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
  // Gateway shuts down right after the unconfirmed-lease pause: must NEVER destroy the sole VM copy.
  await pool.shutdownAll()
  assert.equal(destroyCalls, 0)
})

it('#3 protects active WebSocket from cross-replica LRU eviction and fences mutating Web RPCs against concurrent pause', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-codex-3-'))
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
        id: row.cubeSandboxId,
        user: row.ownerSub,
        sandboxId: row.sandboxId,
        provider: runtime.provider,
        cubeSandboxId: row.cubeSandboxId,
        serviceUrl: dsh.url,
        serviceToken: 'test-token',
        createdAt: now,
        renewedAt: now,
        workDir: '/workspace/project',
        dshHome: '/home/user/.dsh-cloud',
      } : null,
    detach: () => {},
  }
  const envsA = new Environments(db, 30_000)
  const envsB = new Environments(db, 30_000)
  const poolA = new AccountSandboxPool({
    sandboxes,
    runtime: sharedRuntime,
    native: { environments: envsA, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 3_600_000,
    clock: () => now,
  })
  const poolB = new AccountSandboxPool({
    sandboxes,
    runtime: sharedRuntime,
    native: { environments: envsB, enabled: () => true, earlyMs: 1000, batchSize: 5 },
    getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
    idleTimeoutMs: 60_000,
    syncIntervalMs: 0,
    renewIntervalMs: 3_600_000,
    clock: () => now,
  })

  // Scenario A: Active WS on Replica A blocks LRU quota eviction initiated on Replica B.
  await poolA.wake('alice')
  const releaseWs = await poolA.beginWs('alice')
  const sb2 = await poolB.createSandbox('alice', 'Second')
  await assert.rejects(() => poolB.wake('alice', undefined, sb2.sandboxId), /sandbox-quota-exceeded/)
  assert.equal((await sandboxes.get('alice'))?.state, 'running')

  // Idle timeout MUST still be allowed to pause even with an open WS tab (blank page doesn't pin forever).
  now += 120_000
  const releaseWork = await poolA.beginWebWork('alice', 'alice')
  assert.ok(releaseWork, 'mutating Web work acquires pin while running')
  // Scenario B (Case 1): Active mutating Web work on Replica A blocks pause on Replica A/B.
  const activeId = (await sandboxes.get('alice'))!.cubeSandboxId!
  const epoch = (await sandboxes.get('alice'))!.leaseEpoch
  await assert.rejects(() => poolA.sleep('alice', 'idle', { action: 'idle', id: activeId, epoch }, 'alice'), TaskBusy)
  assert.equal((await sandboxes.get('alice'))?.state, 'running')
  releaseWork()

  // Scenario B (Case 2): Once pause sets state='pausing', beginWebWork returns null (503) so prompt never slips through.
  await db.rows("UPDATE sandboxes SET sandbox_state='pausing' WHERE sandbox_id='alice'")
  assert.equal(await poolB.beginWebWork('alice', 'alice'), null)
  await db.rows("UPDATE sandboxes SET sandbox_state='running' WHERE sandbox_id='alice'")

  // Release WS and verify LRU eviction succeeds cleanly on Replica B.
  await releaseWs()
  await poolB.wake('alice', undefined, sb2.sandboxId)
  assert.equal((await sandboxes.get('alice'))?.state, 'paused')
  assert.equal((await sandboxes.get(sb2.sandboxId))?.state, 'running')
})

it('#4 keeps backup timestamp, error, Prometheus counts, and cross-replica skippedLargeFiles truthful across periodic reuse', async t => {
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
  const snapId = 'a'.repeat(64)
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
        snapId, 'alice', epoch)
      return { snapshotId: snapId, skippedLargeFiles: 4 }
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
  assert.equal(first?.snapshotId, snapId)
  assert.equal(first?.skippedLargeFiles, 4)
  assert.equal(first?.syncedAt, t1)
  assert.equal(snapshotCalls, 1)

  // Manual backup fails later -> syncError recorded & error counter increments.
  now += 60_000
  failManual = true
  await assert.rejects(() => pool.sync('alice', 'manual'), /restic-upload-timeout/)
  assert.match(pool.getStatus('alice').syncError ?? '', /restic-upload-timeout/)

  // Two rounds of periodic check reuse existing snapId:
  // must NOT change lastSyncedAt, must NOT clear syncError, must NOT overwrite skippedLargeFiles to 0, must NOT inflate ok metric.
  now += 60_000
  const p1 = await pool.sync('alice', 'periodic')
  now += 60_000
  const p2 = await pool.sync('alice', 'periodic')
  assert.equal(snapshotCalls, 2) // 1 success + 1 failed manual; 0 new snapshots from periodic reuse
  assert.equal(p1?.reused, true)
  assert.equal(p2?.reused, true)
  assert.equal(p2?.syncedAt, t1)
  assert.equal(p2?.skippedLargeFiles, 4)
  assert.equal((await sandboxes.get('alice'))?.oversizedSkippedCount, 4)
  assert.equal((await pool.getSharedStatus('alice')).skippedLargeFiles, 4)
  assert.equal((await pool.getSharedStatus('alice')).lastSyncedAt, t1)
  assert.match(pool.getStatus('alice').syncError ?? '', /restic-upload-timeout/)

  const rendered = await metrics.render({
    activeSandboxesLocal: 1, wsConnectionsLocal: 0, draining: false, redisCircuitOpen: false, redisErrorsTotal: 0,
  })
  assert.match(rendered, /aresclaw_backup_events_total\{result="ok"\} 1/)
  assert.match(rendered, /aresclaw_backup_events_total\{result="error"\} 1/)
})

it('#5/#6 offline build scripts drop deleted files and failed-restore rejects draining 503', async () => {
  for (const rel of [
    'deploy/intranet/source/rebuild.sh',
    'deploy/cubesandbox/wsl-gateway.sh',
    'deploy/cubesandbox/wsl-verify.sh',
  ]) {
    const content = readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
    assert.ok(!content.includes('guest/archive.mjs'), `${rel} still references guest/archive.mjs`)
    assert.ok(!/\bsdk\b/.test(content), `${rel} still references deleted sdk/`)
  }

  // Verify recovery.mjs checks /_ac/ready and rejects draining / non-entering 5xx.
  const recSrc = readFileSync(new URL('../deploy/intranet/acceptance/recovery.mjs', import.meta.url), 'utf8')
  assert.match(recSrc, /await web\.ready\(\)/)
  assert.match(recSrc, /gateway-draining/)
  assert.match(recSrc, /restore-attempt-not-entered/)
  assert.match(recSrc, /session-not-restored/)
})

it('#9 never pre-charges S3 quota on unuploaded presign PUT links and measures confirmed S3 objects', async t => {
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

  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  const s3Endpoint = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const items = [...objects.entries()]
        .filter(([k]) => k.slice('/bucket/'.length).startsWith(prefix))
        .map(([k, v]) => `<Contents><Key>${k.slice('/bucket/'.length)}</Key><Size>${v.data.length}</Size></Contents>`)
        .join('')
      return res.writeHead(200, { 'content-type': 'application/xml' })
        .end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`)
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      objects.set(url.pathname, { data: body, headers: { etag: '"e1"', 'content-length': String(body.length) } })
      return res.writeHead(200, { etag: '"e1"' }).end()
    }
    res.writeHead(404).end()
  }))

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

  // Request TWO 4 MiB upload links WITHOUT uploading anything -> quota stays 0% and no warning!
  const r1 = await postPresign({ name: 'a.bin', bytes: fourMiB, sha256: fakeSha, sessionId: 's1' })
  const r2 = await postPresign({ name: 'b.bin', bytes: fourMiB, sha256: fakeSha, sessionId: 's1' })
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  const beforeUpload = await gov.getUserSandboxSummary('alice', undefined, storage)
  assert.equal(beforeUpload.storage.artifactsBytes, 0)
  assert.equal(beforeUpload.storage.totalBytes, 0)
  assert.equal(beforeUpload.storage.warning, false)
  assert.equal(beforeUpload.storage.workspaceUsageAvailable, false)

  // Now actually upload a real 16-byte object -> confirmed S3 bytes reflected accurately.
  const payload = Buffer.from('0123456789abcdef')
  const realSha = createHash('sha256').update(payload).digest('hex')
  const r3 = await postPresign({ name: 'real.bin', bytes: payload.length, sha256: realSha, sessionId: 's1' })
  assert.equal(r3.status, 200)
  const grant = await r3.json() as { url: string; method: string; headers: Record<string, string> }
  assert.equal((await fetch(grant.url, { method: grant.method, headers: grant.headers, body: payload })).status, 200)

  const afterUpload = await gov.getUserSandboxSummary('alice', undefined, storage)
  assert.equal(afterUpload.storage.artifactsBytes, payload.length)
  assert.equal(afterUpload.storage.totalBytes, payload.length)
  assert.equal(afterUpload.storage.warning, false)
})
