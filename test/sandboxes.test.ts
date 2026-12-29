import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { Pool } from 'pg'
import { Environments, openDatabase, type Database } from '../src/agent/db.js'
import { Sandboxes, boundProfileCode } from '../src/agent/sandboxes.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { BUILTIN_PROFILES } from '../src/agent/templates.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'

async function fixture(work: (db: Database, a: Sandboxes, b: Sandboxes) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-sandboxes-'))
  const [db, peer] = await Promise.all([
    openDatabase(dir, process.env.ARES_TEST_PG),
    openDatabase(dir, process.env.ARES_TEST_PG),
  ])
  try {
    const a = new Sandboxes(db)
    const b = new Sandboxes(peer)
    await Promise.all([a.ensure(), b.ensure()])
    await work(db, a, b)
  } finally {
    await Promise.all([db.close(), peer.close()])
    await rm(dir, { recursive: true, force: true })
  }
}

async function owned(db: Database, w: Sandboxes, account: string = randomUUID()) {
  const lease = await new Environments(db, 60_000).acquire(account)
  const sandbox = await w.claim(account, lease.holder, '10.0.0.1')
  const request = {
    sandboxId: account, leaseEpoch: sandbox.leaseEpoch, principalType: 'human' as const, principalId: account,
  }
  return { account, lease, sandbox, request }
}

it('blocks a concurrent first wake while deleting a never-started sandbox', { skip: !process.env.ARES_TEST_PG }, () =>
  fixture(async (db, a) => {
    const owner = randomUUID()
    const profile = { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dev' }
    const { sandboxId } = await a.createSandbox(owner, 'unused', profile)
    const peer = new Pool({ connectionString: process.env.ARES_TEST_PG, lock_timeout: 250 })
    let checked = false
    const deleting = new Sandboxes({
      ...db,
      write: (key, fn) => db.write(key, rows => fn(async <T extends Record<string, unknown>>(
        sql: string, ...args: (string | number | null)[]
      ) => {
        if (sql.startsWith('SELECT 1 FROM sandboxes')) {
          checked = true
          await assert.rejects(peer.query('INSERT INTO ac_environments(account) VALUES($1)', [sandboxId]), { code: '55P03' })
        }
        return rows<T>(sql, ...args)
      })),
    })
    try {
      await deleting.deleteSandbox(owner, sandboxId)
      assert.ok(checked)
    } finally {
      await peer.end()
    }
  }))

it('retains usage and snapshot ownership without counting deleted sandboxes', () =>
  fixture(async (db, a) => {
    const owner = randomUUID()
    const gov = new UserGovernanceStore(db)
    const { sandboxId } = await a.createSandbox(owner, 'deleted', { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'std' })
    await gov.upsertUserPolicy(owner, { s3QuotaBytes: 500 })
    await db.rows(`UPDATE sandboxes SET s3_bytes=400,sessions_s3_bytes=50,artifacts_s3_bytes=40,
      last_snapshot_id='snap',repo_initialized=TRUE,session_count=1,artifact_count=1 WHERE sandbox_id=?`, sandboxId)
    const before = await gov.clusterOverview()
    await a.deleteSandbox(owner, sandboxId)
    const summary = await gov.getUserSandboxSummary(owner)
    assert.deepEqual(summary.sandboxes, [])
    assert.equal(summary.storage.quotaPct, 98)
    assert.equal(summary.storage.warning, true)
    const after = await gov.clusterOverview()
    assert.equal(after.s3TotalBytes, before.s3TotalBytes)
    assert.equal(after.totalSandboxes, before.totalSandboxes - 1)
    assert.equal(after.usersOver80PctQuota, before.usersOver80PctQuota)
    const [archive] = await db.rows('SELECT * FROM ac_retained_archives WHERE owner_sub=? AND sandbox_id=?', owner, sandboxId)
    assert.equal(archive?.last_snapshot_id, 'snap')
    assert.ok(!('envd_token_enc' in archive!))
  }))

it('allows deletion only after a never-bound startup reservation expires', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    const profile = { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dev' }
    const { sandboxId } = await a.createSandbox(account, 'abandoned', profile)
    const lease = await new Environments(db, 60_000).acquire(sandboxId)
    const { leaseEpoch } = await a.claim(sandboxId, lease.holder, undefined, { ownerSub: account })
    const run = await a.reserve({ principalType: 'human', principalId: account, sandboxId, leaseEpoch })
    await lease.release()
    await assert.rejects(b.deleteSandbox(account, sandboxId), { statusCode: 409 })
    await db.rows('UPDATE sandbox_runs SET expires_ms=1 WHERE sandbox_id=?', sandboxId)
    await b.deleteSandbox(account, sandboxId)
    await assert.rejects(run.bind('late'), { statusCode: 409 })
    const archived = await db.rows("SELECT payload FROM ac_migration_archive WHERE source='deleted-sandbox-run'")
    const saved = archived.map(r => JSON.parse(String(r.payload))).find(r => r.sandbox_id === sandboxId)
    assert.equal(saved?.end_reason, 'reservation-expired')
  }))

it('archives completed runs on delete and refuses to remove live reservations', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    const profile = { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dev' }
    const { sandboxId } = await a.createSandbox(account, 'history', profile)
    const lease = await new Environments(db, 60_000).acquire(sandboxId)
    const { leaseEpoch } = await a.claim(sandboxId, lease.holder, undefined, { ownerSub: account })
    const run = await a.reserve({ principalType: 'human', principalId: account, sandboxId, leaseEpoch })
    const id = randomUUID()
    await run.bind(id)
    await a.update(sandboxId, leaseEpoch, { state: 'running', cubeSandboxId: id })
    await a.update(sandboxId, leaseEpoch, { state: 'terminated' })
    await assert.rejects(b.deleteSandbox(account, sandboxId), { statusCode: 409 })
    await run.release('destroyed')
    await lease.release()
    await assert.rejects(b.deleteSandbox('other', sandboxId), { statusCode: 409 })
    await b.deleteSandbox(account, sandboxId)
    assert.equal(await a.get(sandboxId), null)
    const archived = await db.rows("SELECT payload FROM ac_migration_archive WHERE source='deleted-sandbox-run'")
    assert.ok(archived.some(x => JSON.parse(String(x.payload)).cube_sandbox_id === id))
    const stale = await new Environments(db, 60_000).acquire(sandboxId)
    await assert.rejects(a.claim(sandboxId, stale.holder, undefined, { ownerSub: account }), { statusCode: 409 })
    await stale.release()
  }))

it('initializes an imported default sandbox from the account profile only on its first claim', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    await db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,session_count,last_snapshot_id)
                   VALUES (?,?,'Imported',5,'snapshot')`, account, account)
    assert.equal(boundProfileCode(await a.get(account)), undefined)
    const lease = await new Environments(db, 60_000).acquire(account)
    try {
      const profile = { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dev' }
      const first = await a.claim(account, lease.holder, undefined, { profile })
      assert.equal(first.backupEnabled, true)
      assert.equal(first.sessionPersist, true)
      assert.equal(boundProfileCode(first), 'developer')
      const second = await b.claim(account, lease.holder, undefined, {
        profile: { ...BUILTIN_PROFILES.batch!, cubeTemplateId: 'batch' },
      })
      assert.equal(second.name, 'Imported')
      assert.equal(second.templateId, 'dev')
      assert.equal(second.version, 1)
      assert.equal(second.lastSnapshotId, 'snapshot')
      const [usage] = await db.rows('SELECT session_count FROM sandboxes WHERE sandbox_id=?', account)
      assert.equal(Number(usage?.session_count), 5)
    } finally {
      await lease.release()
    }
  }))

it('separates policy CAS from live lease epochs, fences stale owners and batches monotonic activity', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    assert.equal(await a.get(account), null)
    await assert.rejects(a.setPolicy(account, policyForMode('pause'), 2), { statusCode: 409 })
    const { sandbox, lease } = await owned(db, a, account)
    assert.equal(sandbox.version, 0)
    assert.equal(sandbox.ephemeral, true)
    assert.equal(sandbox.leaseEpoch, 1)
    assert.equal((await b.claim(account, lease.holder, '10.0.0.1')).leaseEpoch, 1)
    await assert.rejects(b.claim(account, randomUUID()), { statusCode: 409 })
    const updates = await Promise.allSettled([a, b].map(w => w.setPolicy(account, policyForMode('pause'), 0)))
    assert.equal(updates.filter(r => r.status === 'fulfilled').length, 1)
    const policy = await a.setPolicy(account, policyForMode('standalone'), 1)
    assert.equal(policy.version, 2)
    assert.equal(policy.leaseEpoch, 1)
    assert.equal(policy.idlePolicy, 'none')
    const other = randomUUID()
    await b.setPolicy(other, policyForMode('pause'), 0)
    const now = Date.now() + 60_000
    await a.touch(new Map([[account, now], [other, now + 1000]]))
    await b.touch(new Map([[account, now - 1]]))
    assert.equal((await a.get(account))?.lastActiveAt, now)
    assert.equal((await a.get(other))?.lastActiveAt, now + 1000)
    await assert.rejects(a.update(account, 1, { envdTokenEnc: 'clear' }), /unsealed/)
    const cubeSandboxId = randomUUID()
    await a.update(account, 1, {
      state: 'running', cubeSandboxId, envdTokenEnc: 'v1:sealed', repoInitialized: true,
      lastSnapshotId: 'snapshot', templateId: 'dsh-interactive',
    })
    await lease.release()
    await assert.rejects(a.update(account, 1, { state: 'terminated' }), { statusCode: 409 })
    const fresh = await new Environments(db, 60_000).acquire(account)
    const next = await b.claim(account, fresh.holder, '10.0.0.2')
    assert.equal(next.leaseEpoch, 2)
    assert.equal(next.upstreamHost, '10.0.0.2')
    assert.equal(next.cubeSandboxId, cubeSandboxId)
    assert.equal(next.lastSnapshotId, 'snapshot')
    assert.equal(next.repoInitialized, true)
    await assert.rejects(a.claim(account, lease.holder), { statusCode: 409 })
    await assert.rejects(a.update(account, 1, { state: 'terminated' }), { statusCode: 409 })
    const ended = await b.update(account, 2, { state: 'terminated' })
    assert.equal(ended.envdTokenEnc, null)
    assert.equal(ended.cubeSandboxId, null)
    assert.equal(ended.sandboxId, account)
    assert.equal(ended.lastSnapshotId, 'snapshot')
  }))

it('reserves once, transfers the same VM to a fresh owner and retains history across pause/connect', () =>
  fixture(async (db, a, b) => {
    const { account, lease, request } = await owned(db, a)
    const id = randomUUID()
    const handles = await Promise.all([a.reserve(request), b.reserve(request)])
    await Promise.all(handles.map(h => h.bind(id)))
    await a.update(account, 1, { state: 'running', cubeSandboxId: id })
    await assert.rejects(handles[0]!.bind('another-id'), /reservation-lost/)
    await lease.release()
    const fresh = await owned(db, b, account)
    const adopted = await b.reserve(fresh.request)
    await adopted.bind(id)
    await handles[0]!.release('stale')
    await a.release(account, 1, 'stale')
    await assert.rejects(handles[1]!.renew(), /reservation-lost/)
    await adopted.renew()
    await adopted.release('pause')
    const resumed = await b.reserve(fresh.request)
    await resumed.bind(id)
    await adopted.release('duplicate')
    const history = await db.rows('SELECT end_reason FROM sandbox_runs WHERE cube_sandbox_id=?', id)
    assert.equal(history.length, 2)
    assert.ok(history.some(row => row.end_reason === 'pause'))
    assert.ok(history.some(row => row.end_reason === null))
    await b.release(account, fresh.sandbox.leaseEpoch, 'destroy')
    await assert.rejects(resumed.renew(), /reservation-lost/)
  }))

it('allows a new owner to replace a VM bound before its predecessor crashed during restore', () =>
  fixture(async (db, a, b) => {
    const { account, lease, request } = await owned(db, a)
    const uncommitted = await a.reserve(request)
    const stale = await a.acquireRestore(account, 1)
    const oldId = randomUUID()
    await uncommitted.bind(oldId)
    await lease.release()
    const next = await owned(db, b, account)
    const run = await b.reserve(next.request)
    const restore = await b.acquireRestore(account, 2)
    await stale.release()
    await uncommitted.release('stale')
    await assert.rejects(a.update(account, 1, { state: 'running', cubeSandboxId: oldId }), { statusCode: 409 })
    assert.equal((await a.get(account))?.state, 'restoring')
    const newId = randomUUID()
    await run.bind(newId)
    await b.update(account, 2, { state: 'running', cubeSandboxId: newId })
    await restore.release()
    const active = await db.rows('SELECT cube_sandbox_id FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', account)
    assert.deepEqual(active.map(row => row.cube_sandbox_id), [newId])
    await assert.rejects(b.acquireRestore(account, 2), /sandbox-busy/)
  }))

it('limits each principal across connections and rejects CPU, memory and count overflow independently', () =>
  fixture(async (db, a, b) => {
    const principalId = randomUUID()
    const columns = ['max_running_sandboxes', 'max_cpu_mcpu', 'max_mem_mb']
    const tasks = await Promise.all(Array.from({ length: 8 }, () => owned(db, a)))
    const requests = tasks.map(task => ({ ...task.request, principalId }))
    await db.rows(`INSERT INTO tenant_quotas(principal_type,principal_id,max_running_sandboxes,max_cpu_mcpu,max_mem_mb)
      VALUES('human',?,2,8000,16384)`, principalId)
    for (const [index, column] of columns.entries()) {
      if (index) await db.rows(`UPDATE tenant_quotas SET max_running_sandboxes=8,max_cpu_mcpu=8000,
        max_mem_mb=16384 WHERE principal_id=?`, principalId)
      await db.rows(`UPDATE tenant_quotas SET ${column}=? WHERE principal_id=?`, [2, 2000, 4096][index]!, principalId)
      const results = await Promise.allSettled(requests.map((req, i) => (i % 2 ? a : b).reserve(req)))
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 2)
      for (const result of results) {
        if (result.status === 'fulfilled') await result.value.release('done')
        else assert.equal(result.reason.statusCode, 429)
      }
    }
    await assert.rejects(a.reserve({ ...requests[0]!, cpuMcpu: -1 }), /invalid-sandbox-reservation/)
    const first = await a.reserve(requests[0]!)
    await db.rows('UPDATE sandbox_runs SET expires_ms=0 WHERE principal_id=? AND ended_at IS NULL', principalId)
    const replacement = await b.reserve(requests[0]!)
    await assert.rejects(first.bind(randomUUID()), /reservation-lost/)
    await first.release('stale')
    await replacement.bind(randomUUID())
  }))

it('isolates SDK applications from users, checks task ownership and reclaims expired worker reservations', () =>
  fixture(async (db, a, b) => {
    const { account, request } = await owned(db, a)
    const human = await a.reserve(request)
    await human.bind(randomUUID())
    const workerId = randomUUID()
    const requestId = randomUUID()
    const batch = { principalType: 'sdk_client' as const, principalId: account, workerId, requestId }
    await db.rows(`INSERT INTO ac_runs(id,owner,ticket,payload,state,worker,created_ms,updated_ms)
      VALUES(?,?,?,'{}','starting',?,db_now_ms(),db_now_ms())`, requestId, account + ':web', randomUUID(), workerId)
    await assert.rejects(a.reserve({ ...batch, principalId: 'another' }), /reservation-lost/)
    const task = await b.reserve(batch)
    const id = randomUUID()
    await task.bind(id)
    await task.renew()
    const [run] = await db.rows('SELECT * FROM sandbox_runs WHERE cube_sandbox_id=?', id)
    assert.equal(run!.sandbox_id, null)
    assert.equal(run!.pool_label, 'sdk-batch')
    const next = { ...batch, workerId: randomUUID() }
    await db.rows('UPDATE ac_runs SET worker=? WHERE id=?', next.workerId, requestId)
    await assert.rejects(task.renew(), /reservation-lost/)
    await db.rows('UPDATE sandbox_runs SET expires_ms=0 WHERE request_id=?', requestId)
    const fresh = await a.reserve(next)
    await task.release('stale')
    await fresh.renew()
    await human.renew()
  }))

it('admits at most twelve simultaneous restores and fences expired callbacks', () =>
  fixture(async (db, a, b) => {
    const accounts = await Promise.all(Array.from({ length: 17 }, () => owned(db, a)))
    const attempts = await Promise.allSettled(accounts.map(({ account }, i) => (i % 2 ? a : b).acquireRestore(account, 1)))
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 12)
    for (const result of attempts) if (result.status === 'rejected') assert.equal(result.reason.statusCode, 429)
    const index = attempts.findIndex(r => r.status === 'fulfilled')
    const account = accounts[index]!.account
    const first = await b.acquireRestore(account, 1)
    assert.equal((await a.get(account))?.state, 'restoring')
    await db.rows("UPDATE sandboxes SET restore_deadline='2001-01-01 00:00:00' WHERE sandbox_id=?", account)
    await assert.rejects(a.update(account, 1, { state: 'running' }), { statusCode: 409 })
    const retry = await b.acquireRestore(account, 1)
    await first.release()
    assert.equal((await a.get(account))?.state, 'restoring')
    await a.update(account, 1, { state: 'running', cubeSandboxId: randomUUID() })
    await retry.release()
    assert.equal((await a.get(account))?.state, 'running')
    for (const result of attempts) if (result.status === 'fulfilled') await result.value.release()
  }))

it('reclaims only ownerless instances, leaving paused sandboxes without backups intact', () =>
  fixture(async (db, a, b) => {
    for (const backupEnabled of [false, true]) {
      const { account, lease, request } = await owned(db, a)
      await b.setPolicy(account, { ...policyForMode('pause'), backupEnabled }, 0)
      const run = await a.reserve(request)
      const cubeSandboxId = randomUUID()
      await run.bind(cubeSandboxId)
      await a.update(account, 1, { state: 'paused', cubeSandboxId, pausedAt: Date.now() - 60_000 })
      await b.lost(new Set([cubeSandboxId]))
      assert.equal((await b.get(account))?.state, 'paused')
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), false)
      await lease.release()
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), backupEnabled)
      await b.lost(new Set([cubeSandboxId]))
      const final = await a.get(account)
      assert.equal(final?.state, backupEnabled ? 'terminated' : 'paused')
      assert.equal(final?.cubeSandboxId, backupEnabled ? null : cubeSandboxId)
      assert.equal((await db.rows('SELECT 1 FROM sandbox_runs WHERE cube_sandbox_id=? AND ended_at IS NULL', cubeSandboxId)).length, 0)
    }
  }))

it('rejects late hot switches and compensating updates after an owner change', () =>
  fixture(async (db, a, b) => {
    const { account, lease, sandbox } = await owned(db, a)
    const next = await a.setPolicy(account, policyForMode('pause'), 0, sandbox.leaseEpoch)
    await lease.release()
    const peer = await owned(db, b, account)
    await assert.rejects(a.setPolicy(account, sandbox, next.version, sandbox.leaseEpoch), { statusCode: 409 })
    const updated = await b.setPolicy(account, policyForMode('kill'), next.version, peer.sandbox.leaseEpoch)
    assert.equal(updated.idlePolicy, 'kill')
    await peer.lease.release()
  }))
