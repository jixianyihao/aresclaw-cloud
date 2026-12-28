import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { openDatabase } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { BUILTIN_PROFILES } from '../src/agent/templates.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { GovernanceObserver } from '../src/runtime/governance-observer.js'
import { lifecycleTiming } from '../src/runtime/lifecycle-policy.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { zstdCompressSync } from 'node:zlib'
import { LocalFsStorage } from '../src/storage/local-fs.js'

function createTarZst(files: Array<{ path: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = []
  for (const f of files) {
    const hdr = Buffer.alloc(512, 0)
    hdr.write(f.path, 0, Math.min(100, Buffer.byteLength(f.path)), 'utf8')
    hdr.write('0000644\0', 100, 'ascii')
    hdr.write('0000000\0', 108, 'ascii')
    hdr.write('0000000\0', 116, 'ascii')
    hdr.write(f.content.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
    hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii')
    hdr.fill(0x20, 148, 156)
    hdr.write('0', 156, 'ascii')
    hdr.write('ustar\0', 257, 'ascii')
    hdr.write('00', 263, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += hdr[i]!
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
    blocks.push(hdr)
    if (f.content.length > 0) {
      blocks.push(f.content)
      const pad = (512 - (f.content.length % 512)) % 512
      if (pad) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return zstdCompressSync(Buffer.concat(blocks))
}

function mockDshServer() {
  const srv = http.createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(302, { 'set-cookie': 'dsh_sid=test-cookie; Path=/; HttpOnly', location: '/' }).end()
      return
    }
    if (req.url === '/api/workspace/create') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        type: 'server-response',
        result: { ok: true, value: { workspace: { workspaceId: 'ws-1', title: '我的云空间' } } },
      }))
      return
    }
    if (req.url === '/api/session/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        type: 'server-response',
        result: { ok: true, value: { items: [] } },
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<html>ok</html>')
  })
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      })
    })
  })
}

function makeFakeRuntime(dshUrl: string, clock: () => number) {
  let seq = 0
  const pausedIds = new Set<string>()
  const destroyedIds = new Set<string>()
  const emptyWs = createTarZst([{ path: 'README.md', content: Buffer.from('hello world') }])
  const emptyDsh = createTarZst([{
    path: 'sessions/proj/s1/events.jsonl',
    content: Buffer.from('{"type":"header","sessionId":"s1","title":"demo"}\n'),
  }])
  const control: GuestControl = {
    async startDshAndWait() { return { dshPid: 123, launchPath: '/?token=test-tok' } },
    async stopDsh() {},
    async fingerprint() { return { fingerprint: 'w1:d1', workEntries: 1, dshEntries: 1 } },
    async exportArchive(_h, kind) { return kind === 'workspace' ? emptyWs : emptyDsh },
    async importArchive() {},
  }
  const runtime: SandboxRuntime = {
    provider: 'local',
    control,
    async create(user, opts) {
      const id = `sbx-${++seq}`
      return {
        id,
        user,
        sandboxId: opts.sandboxId,
        profileCode: opts.profileCode ?? 'standard',
        provider: 'local',
        serviceUrl: dshUrl,
        serviceToken: 'tok',
        workDir: '/workspace/project',
        dshHome: '/home/user/.dsh-cloud',
        createdAt: clock(),
        renewedAt: clock(),
        meta: { cubeTemplate: opts.template ?? 'dsh-standard' },
      }
    },
    async extend() { return true },
    async pause(h: SandboxHandle) { pausedIds.add(h.id); return true },
    async connect() { return { connect: 10 } },
    async destroy(h: SandboxHandle) { destroyedIds.add(h.id) },
  }
  return { runtime, pausedIds, destroyedIds }
}

describe('UserGovernanceStore: two-tier cooldown policies, sandbox profile & S3 metrics', () => {
  it('ships additive 006 migration file without breaking earlier migrations', () => {
    const mig = new URL('../deploy/intranet/sql/migrations/006_user_governance_and_metrics.sql', import.meta.url)
    assert.equal(existsSync(mig), true)
  })

  it('resolves 3-layer policy precedence (per-user > tier > profile) and writes audit logs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ares-gov-'))
    const db = await openDatabase(dir)
    try {
      const gov = new UserGovernanceStore(db)
      await gov.ensure()

      const tiers = await gov.listTiers()
      assert.deepEqual(tiers.map(t => t.tierCode).sort(), ['active', 'normal', 'vip'])

      // 1) No override -> falls back to profile default (standard = 1800s / 30m)
      const pDefault = await gov.resolveEffectivePolicy('u_plain', { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'dsh-standard' })
      assert.equal(pDefault.idlePolicy, 'pause')
      assert.equal(pDefault.idlePauseSec, 1800)
      assert.equal(pDefault.sources.idle, 'profile')

      // 2) Assign VIP tier -> never stops (idlePolicy='none', idleMs=null)
      await gov.upsertUserPolicy('u_vip', { tierCode: 'vip', department: 'exec', remark: '高管保障' }, 'ops-alice')
      const pVip = await gov.resolveEffectivePolicy('u_vip')
      assert.equal(pVip.tierCode, 'vip')
      assert.equal(pVip.idlePolicy, 'none')
      assert.equal(pVip.idlePauseSec, null)
      assert.equal(pVip.idleMs, null)
      assert.equal(pVip.pauseRetentionMs, null)
      assert.equal(pVip.cpuMcpu, 2000)
      assert.equal(pVip.s3QuotaBytes, 50 * 1024 * 1024 * 1024)
      assert.equal(pVip.sources.idle, 'tier')

      // 3) Assign Active tier (24h) and Normal tier (2h)
      await gov.upsertUserPolicy('u_active', { tierCode: 'active', department: 'rd' }, 'ops-alice')
      await gov.upsertUserPolicy('u_normal', { tierCode: 'normal', department: 'sales' }, 'ops-alice')
      assert.equal((await gov.resolveEffectivePolicy('u_active')).idlePauseSec, 86_400)
      assert.equal((await gov.resolveEffectivePolicy('u_normal')).idlePauseSec, 7_200)

      // 4) Per-user explicit override beats tier default (e.g. normal user temporarily given 6h + 4C8G)
      await gov.upsertUserPolicy('u_normal', { idlePauseSec: 21_600, cpuMcpu: 4000, memMb: 8192 }, 'ops-bob')
      const pOverridden = await gov.resolveEffectivePolicy('u_normal')
      assert.equal(pOverridden.tierCode, 'normal')
      assert.equal(pOverridden.idlePauseSec, 21_600)
      assert.equal(pOverridden.cpuMcpu, 4000)
      assert.equal(pOverridden.memMb, 8192)
      assert.equal(pOverridden.sources.idle, 'user')
      assert.equal(pOverridden.sources.resources, 'user')

      // 5) Explicit idlePauseSec on a VIP user promotes idlePolicy from 'none' -> 'pause' instead of silently ignoring
      await gov.upsertUserPolicy('u_vip', { idlePauseSec: 3600 }, 'ops-bob')
      const pVipCustom = await gov.resolveEffectivePolicy('u_vip')
      assert.equal(pVipCustom.idlePolicy, 'pause')
      assert.equal(pVipCustom.idlePauseSec, 3600)

      // 6) Audit logs captured every mutation
      const logs = await gov.listAuditLogs('user', 'u_normal')
      assert.equal(logs.length, 2)
      assert.equal(logs[0]!.actor, 'ops-bob')
      assert.equal(logs[0]!.action, 'update')

      // Policy changes do not create sandboxes or overwrite a sandbox's template.
      assert.deepEqual(await gov.listSandboxes(), [])
      await db.rows("INSERT INTO sandboxes (sandbox_id,owner_sub,name,profile_code) VALUES ('sb-1','u_normal','dev','developer')")
      assert.equal((await gov.listSandboxes({ tierCode: 'normal', department: 'sales' }))[0]?.profileCode, 'developer')
      assert.equal(await gov.deleteUserPolicy('u_normal', 'ops-bob'), true)
      const pReverted = await gov.resolveEffectivePolicy('u_normal')
      assert.equal(pReverted.sources.idle, 'profile')
      const [sbAfterDelete] = await gov.listSandboxes()
      assert.equal(sbAfterDelete?.tierCode, null)
      assert.equal(sbAfterDelete?.department, null)
      assert.equal(sbAfterDelete?.profileCode, 'developer')

      // lifecycleTiming respects custom cooldowns & VIP none
      assert.equal(lifecycleTiming({ ephemeral: false, idlePolicy: 'none', backupEnabled: true, sessionPersist: true }).idleMs, null)
      assert.equal(lifecycleTiming({ ephemeral: false, idlePolicy: 'pause', backupEnabled: true, sessionPersist: true }, { idlePauseSec: 7200, pauseRetentionSec: 0 }).idleMs, 7_200_000)
      assert.equal(lifecycleTiming({ ephemeral: false, idlePolicy: 'pause', backupEnabled: true, sessionPersist: true }, { idlePauseSec: 7200, pauseRetentionSec: 0 }).pauseRetentionMs, null)
    } finally {
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps two sandboxes of one owner isolated through pause, stop, sync and deletion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ares-gov-many-'))
    const db = await openDatabase(dir)
    try {
      const gov = new UserGovernanceStore(db)
      await gov.ensure()
      const observer = new GovernanceObserver(gov, true)
      const { runtime } = makeFakeRuntime('http://127.0.0.1', Date.now)
      const user = 'same'
      for (const id of ['A', 'B']) {
        await db.rows(`INSERT INTO sandboxes (owner_sub,sandbox_id,name,cube_sandbox_id,sandbox_state,lease_epoch)
          VALUES (?,?,?,?,'running',3)`, user, id, id, 'cube-' + id)
        const handle = await runtime.create(user, { sandboxId: id })
        await observer.onStarted({ user, sandboxId: id, handle, leaseEpoch: 3, at: Date.now(), bootMs: 8 })
      }
      assert.deepEqual((await gov.clusterOverview()).byState, { running: 2 })
      await db.rows("UPDATE sandboxes SET sandbox_state='paused' WHERE sandbox_id='A'")
      await observer.onPaused({ user, sandboxId: 'A', at: Date.now(), runtimeSec: 12 })
      assert.deepEqual((await gov.clusterOverview()).byState, { running: 1, paused: 1 })
      await db.rows("UPDATE sandboxes SET sandbox_state='terminated',cube_sandbox_id=NULL WHERE sandbox_id='A'")
      await observer.onStopped({ user, sandboxId: 'A', at: Date.now(), runtimeSec: 0, reason: 'expired' })
      await observer.onError({ user, sandboxId: 'A', error: 'old error', state: 'stopped', at: Date.now() })
      const a = (await gov.listSandboxes({ state: 'terminated' }))[0]!
      assert.equal(a.sandbox_id, 'A')
      assert.equal(a.totalRuntimeSec, 12)
      assert.equal(a.cube_sandbox_id, null)
      const b = (await gov.listSandboxes({ state: 'running' }))[0]!
      assert.equal(b.sandbox_id, 'B')
      assert.equal(b.cube_sandbox_id, 'cube-B')
      assert.equal(b.lastError, null)
      assert.equal(b.totalRuntimeSec, 0)
      assert.equal(b.bootCount, 1)
      assert.equal(b.leaseEpoch, 3)

      const input = {
        fileCount: 3, filesS3Bytes: 1000, sessionCount: 4, sessionsS3Bytes: 500,
        revision: 2, oversizedSkippedCount: 0, syncedAt: Date.now(), nextWakeAt: null,
      }
      await gov.catalog.recordSyncMetrics(user, 'A', input)
      await gov.catalog.recordSyncMetrics(user, 'B', {
        ...input, fileCount: 2, filesS3Bytes: 2000, sessionCount: 6, sessionsS3Bytes: 700,
      })
      await gov.catalog.recordSyncMetrics(user, 'B', { ...input, revision: 1 })
      await gov.catalog.recordSyncMetrics('other', 'B', { ...input, revision: 3 })
      await gov.recordArtifactDelta('other', 'B', { countDelta: 1, bytesDelta: 999 })
      await gov.recordArtifactDelta(user, 'A', { countDelta: 1, bytesDelta: 100 })
      await gov.upsertUserPolicy(user, { s3QuotaBytes: 5500 })
      await db.rows(`INSERT INTO ac_migration_archive(source,record_key,payload,artifact_count,artifacts_s3_bytes)
        VALUES ('account',?,'{}',2,200)`, user)
      const summary = await gov.getUserSandboxSummary(user)
      assert.equal(summary.sandboxes.length, 2)
      assert.equal('cube_sandbox_id' in summary.sandboxes[0]!, false)
      assert.equal(summary.sandboxes.find(s => s.sandbox_id === 'B')!.artifactCount, 0)
      assert.equal(summary.storage.filesBytes, 3000)
      assert.equal(summary.storage.sessionsBytes, 1200)
      assert.equal(summary.storage.artifactsBytes, 300)
      assert.equal(summary.storage.totalBytes, 4500)
      assert.equal(summary.storage.warning, true)
      const overview = await gov.clusterOverview()
      assert.equal(overview.totalSandboxes, 2)
      assert.equal(overview.totalUsers, 1)
      assert.equal(overview.usersOver80PctQuota, 1)
      assert.equal(overview.totalSessions, 10)
      assert.equal(overview.totalArtifacts, 3)
      assert.equal(overview.s3TotalBytes, 4500)

      await db.rows("DELETE FROM sandboxes WHERE sandbox_id='A'")
      await gov.catalog.recordSyncMetrics(user, 'A', input)
      await gov.recordArtifactDelta(user, 'A', { countDelta: 1, bytesDelta: 100 })
      assert.deepEqual((await gov.listSandboxes()).map(s => s.sandbox_id), ['B'])
      assert.equal((await gov.getUserSandboxSummary(user)).storage.totalBytes, 2900)
    } finally {
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces live per-user cooldowns in AccountSandboxPool.tick() and records S3/sandbox/session metrics', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ares-gov-pool-'))
    const db = await openDatabase(dir)
    const dsh = await mockDshServer()
    let now = Date.parse('2026-12-26T08:00:00Z')
    try {
      const gov = new UserGovernanceStore(db)
      await gov.ensure()
      await gov.upsertUserPolicy('vip1', { tierCode: 'vip', department: 'exec' }, 'ops')
      await gov.upsertUserPolicy('act1', { tierCode: 'active', department: 'eng' }, 'ops')
      await gov.upsertUserPolicy('nor1', { tierCode: 'normal', department: 'ops' }, 'ops')

      const storage = new LocalFsStorage(join(dir, 's3'))
      const { runtime, pausedIds } = makeFakeRuntime(dsh.url, () => now)
      const pool = new AccountSandboxPool({
        governance: gov,
        runtime,
        storage,
        getUserSessionState: () => ({ activeCount: 1, lastActiveAt: Date.parse('2026-12-26T08:00:00Z') }),
        idleTimeoutMs: 15 * 60_000, // default 15m — overridden per user by governance!
        syncIntervalMs: 0,
        renewIntervalMs: 3_600_000,
        clock: () => now,
      })

      await pool.wake('vip1')
      await pool.wake('act1')
      await pool.wake('nor1')

      // Trigger manual sync for nor1 to populate file + session S3 metrics
      await pool.sync('nor1', 'manual')
      await gov.recordArtifactDelta('nor1', 'nor1', { countDelta: 2, bytesDelta: 2048 })

      const summary = await gov.getUserSandboxSummary('nor1')
      assert.equal(summary.sandboxes[0]?.sandboxState, 'running')
      assert.equal(summary.sandboxes[0]?.bootCount, 1)
      assert.equal(summary.sandboxes.length, 1)
      assert.ok((summary.sandboxes[0]?.filesS3Bytes ?? 0) > 0)
      assert.ok((summary.sandboxes[0]?.sessionsS3Bytes ?? 0) > 0)
      assert.equal(summary.sandboxes[0]?.artifactCount, 2)
      assert.equal(summary.sandboxes[0]?.artifactsS3Bytes, 2048)
      assert.equal(
        summary.sandboxes[0]?.s3TotalBytes,
        (summary.sandboxes[0]?.filesS3Bytes ?? 0) + (summary.sandboxes[0]?.sessionsS3Bytes ?? 0) + 2048,
      )

      // Advance 1 hour -> nobody pauses yet (normal=2h, active=24h, vip=never)
      now += 3_600_000
      await pool.tick()
      assert.equal(pool.getStatus('nor1').state, 'running')
      assert.equal(pool.getStatus('act1').state, 'running')
      assert.equal(pool.getStatus('vip1').state, 'running')

      // Advance to +2h 1m -> ONLY nor1 pauses; act1 and vip1 stay running!
      now += 3_660_000
      await pool.tick()
      assert.equal(pool.getStatus('nor1').state, 'paused')
      assert.equal(pausedIds.size, 1)
      assert.equal(pool.getStatus('act1').state, 'running')
      assert.equal(pool.getStatus('vip1').state, 'running')

      // Advance to +24h 5m -> act1 pauses; vip1 STILL stays running!
      now += 22 * 3_600_000 + 300_000
      await pool.tick()
      assert.equal(pool.getStatus('act1').state, 'paused')
      assert.equal(pool.getStatus('vip1').state, 'running')

      // Advance to +48h -> vip1 STILL running!
      now += 24 * 3_600_000
      await pool.tick()
      assert.equal(pool.getStatus('vip1').state, 'running')

      // Resume nor1 from pause -> state returns to 'running', pausedAt cleared, bootCount increments, runtime not double-counted
      await pool.wake('nor1')
      const resumed = (await gov.getUserSandboxSummary('nor1')).sandboxes[0]
      assert.equal(resumed?.sandboxState, 'running')
      assert.equal(resumed?.pausedAt, null)
      assert.equal(resumed?.bootCount, 2)
      const rtBeforeSecondPause = resumed?.totalRuntimeSec ?? 0
      now += 120_000
      await pool.sleep('nor1', 'sleep')
      const afterSecondPause = (await gov.getUserSandboxSummary('nor1')).sandboxes[0]
      assert.equal(afterSecondPause?.sandboxState, 'paused')
      assert.equal((afterSecondPause?.totalRuntimeSec ?? 0) - rtBeforeSecondPause, 120)

      // Cluster overview & top-S3 ranking
      const overview = await gov.clusterOverview()
      assert.equal(overview.totalUsers, 3)
      assert.equal(overview.vipAlwaysOnUsers, 1)
      assert.equal(overview.byState.running, 1)
      assert.equal(overview.byState.paused, 2)
      assert.ok(overview.s3TotalBytes > 2048)

      const ranked = await gov.listSandboxes({ sortBy: 's3_total_bytes' })
      assert.equal(ranked[0]!.ownerSub, 'nor1')
    } finally {
      await dsh.close()
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('exposes authenticated /_ac/admin/* governance API and user /_ac/api/account/summary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ares-gov-http-'))
    const db = await openDatabase(dir)
    const dsh = await mockDshServer()
    try {
      const gov = new UserGovernanceStore(db)
      await gov.ensure()
      const storage = new LocalFsStorage(join(dir, 's3'))
      const { runtime } = makeFakeRuntime(dsh.url, () => Date.now())
      const accounts = new AccountStore()
      accounts.addPlaintextForDev('alice', 'secret123')
      const sessions = new SessionStore({ ttlMs: 3600_000, cookieSecure: false })
      const pool = new AccountSandboxPool({
        governance: gov,
        runtime,
        storage,
        getUserSessionState: (u) => sessions.getUserState(u),
        idleTimeoutMs: 1800_000,
        syncIntervalMs: 0,
        renewIntervalMs: 3600_000,
      })
      const config = loadConfig({ ARES_DATA_DIR: dir, ARES_HOST: '127.0.0.1', ARES_PORT: '0' })
      const server = createAresClawServer({
        config,
        accounts,
        sessions,
        storage,
        pool,
        governance: gov,
        adminToken: 'super-secret-admin-token',
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const port = (server.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}`
      try {
        // 1) Admin route rejects missing/wrong token and bad query params with 400
        assert.equal((await fetch(`${base}/_ac/admin/overview`)).status, 401)
        assert.equal((await fetch(`${base}/_ac/admin/overview`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
        assert.equal((await fetch(`${base}/_ac/admin/sandboxes?limit=abc`, { headers: { authorization: 'Bearer super-secret-admin-token' } })).status, 400)
        assert.equal((await fetch(`${base}/_ac/admin/sandboxes?state=bogus`, { headers: { authorization: 'Bearer super-secret-admin-token' } })).status, 400)

        // 2) Admin configures alice as VIP never-stop
        const putRes = await fetch(`${base}/_ac/admin/users/alice/policy`, {
          method: 'PUT',
          headers: {
            authorization: 'Bearer super-secret-admin-token',
            'content-type': 'application/json',
            'x-admin-actor': 'cto-ops',
          },
          body: JSON.stringify({ tierCode: 'vip', department: 'ai-lab', maxSandboxes: 5, remark: '核心研发免停机' }),
        })
        assert.equal(putRes.status, 200)
        const putBody = await putRes.json() as { effective: { idlePolicy: string; idleMs: number | null; maxSandboxes: number } }
        assert.equal(putBody.effective.idlePolicy, 'none')
        assert.equal(putBody.effective.idleMs, null)
        assert.equal(putBody.effective.maxSandboxes, 5)

        // 3) Admin queries overview & sandboxes
        await db.rows(`INSERT INTO sandboxes (sandbox_id,owner_sub,name,cube_sandbox_id,sandbox_state) VALUES
          ('sb-a','alice','A','cube-a','paused'), ('sb-b','alice','B','cube-b','running'),
          ('sb-c','bob','C','cube-c','running')`)
        const listing = await fetch(`${base}/_ac/admin/sandboxes?dept=ai-lab&state=running`, {
          headers: { authorization: 'Bearer super-secret-admin-token' },
        })
        assert.equal(listing.status, 200)
        const { sandboxes } = await listing.json() as { sandboxes: Array<{ sandbox_id: string; cube_sandbox_id: string }> }
        assert.deepEqual(sandboxes.map(s => [s.sandbox_id, s.cube_sandbox_id]), [['sb-b', 'cube-b']])
        const ovRes = await fetch(`${base}/_ac/admin/overview`, {
          headers: { authorization: 'Bearer super-secret-admin-token' },
        })
        assert.equal(ovRes.status, 200)
        const ov = await ovRes.json() as { vipAlwaysOnUsers: number }
        assert.equal(ov.vipAlwaysOnUsers, 1)

        // 4) Logged-in alice can inspect her own /_ac/api/account/summary
        const loginRes = await fetch(`${base}/_ac/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
          body: 'user=alice&pass=secret123',
          redirect: 'manual',
        })
        const cookie = loginRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
        const sumRes = await fetch(`${base}/_ac/api/account/summary`, { headers: { cookie } })
        assert.equal(sumRes.status, 200)
        const sum = await sumRes.json() as Awaited<ReturnType<UserGovernanceStore['getUserSandboxSummary']>>
        assert.equal(sum.ownerSub, 'alice')
        assert.deepEqual(sum.sandboxes.map(s => s.sandbox_id).sort(), ['sb-a', 'sb-b'])
        assert.equal(sum.sandboxes.some(s => 'cube_sandbox_id' in s), false)
        assert.equal(sum.policy.tierCode, 'vip')
        assert.equal(sum.policy.idlePolicy, 'none')
        assert.equal(sum.storage.quotaBytes, 50 * 1024 * 1024 * 1024)
      } finally {
        server.close()
      }
    } finally {
      await dsh.close()
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
