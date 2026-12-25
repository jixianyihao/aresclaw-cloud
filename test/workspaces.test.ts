import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { Environments, openDatabase, type Database } from '../src/agent/db.js'
import { Workspaces, workspaceSchema } from '../src/agent/workspaces.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'

const migration = new URL('../deploy/intranet/sql/migrations/003_workspaces.sql', import.meta.url)
it('keeps the standalone gateway schema equal to the numbered deployment migration',
  { skip: !existsSync(migration) }, async () => {
    assert.equal((await readFile(migration, 'utf8')).replaceAll('\r\n', '\n').trim(), workspaceSchema.trim())
  })

async function fixture(work: (db: Database, a: Workspaces, b: Workspaces) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-workspaces-'))
  const [db, peer] = await Promise.all([
    openDatabase(dir, process.env.ARES_TEST_PG),
    openDatabase(dir, process.env.ARES_TEST_PG),
  ])
  try {
    const a = new Workspaces(db)
    const b = new Workspaces(peer)
    await Promise.all([a.ensure(), b.ensure()])
    await work(db, a, b)
  } finally {
    await Promise.all([db.close(), peer.close()])
    await rm(dir, { recursive: true, force: true })
  }
}

async function owned(db: Database, w: Workspaces, account: string = randomUUID()) {
  const lease = await new Environments(db, 60_000).acquire(account)
  const workspace = await w.claim(account, lease.holder, '10.0.0.1')
  const request = {
    workspaceId: account, leaseEpoch: workspace.leaseEpoch, principalType: 'human' as const, principalId: account,
  }
  return { account, lease, workspace, request }
}

it('separates policy CAS from live lease epochs, fences stale owners and batches monotonic activity', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    assert.equal(await a.get(account), null)
    await assert.rejects(a.setPolicy(account, policyForMode('pause'), 2), { statusCode: 409 })
    const { workspace, lease } = await owned(db, a, account)
    assert.equal(workspace.version, 0)
    assert.equal(workspace.ephemeral, true)
    assert.equal(workspace.leaseEpoch, 1)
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
    const sandboxId = randomUUID()
    await a.update(account, 1, {
      state: 'running', sandboxId, envdTokenEnc: 'v1:sealed', repoInitialized: true,
      lastSnapshotId: 'snapshot', templateId: 'dsh-interactive',
    })
    await lease.release()
    await assert.rejects(a.update(account, 1, { state: 'terminated' }), { statusCode: 409 })
    const fresh = await new Environments(db, 60_000).acquire(account)
    const next = await b.claim(account, fresh.holder, '10.0.0.2')
    assert.equal(next.leaseEpoch, 2)
    assert.equal(next.upstreamHost, '10.0.0.2')
    assert.equal(next.sandboxId, sandboxId)
    assert.equal(next.lastSnapshotId, 'snapshot')
    assert.equal(next.repoInitialized, true)
    await assert.rejects(a.claim(account, lease.holder), { statusCode: 409 })
    await assert.rejects(a.update(account, 1, { state: 'terminated' }), { statusCode: 409 })
    const ended = await b.update(account, 2, { state: 'terminated' })
    assert.equal(ended.envdTokenEnc, null)
    assert.equal(ended.sandboxId, null)
    assert.equal(ended.lastSnapshotId, 'snapshot')
  }))

it('reserves once, transfers the same VM to a fresh owner and retains history across pause/connect', () =>
  fixture(async (db, a, b) => {
    const { account, lease, request } = await owned(db, a)
    const id = randomUUID()
    const handles = await Promise.all([a.reserve(request), b.reserve(request)])
    await Promise.all(handles.map(h => h.bind(id)))
    await a.update(account, 1, { state: 'running', sandboxId: id })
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
    const history = await db.rows('SELECT end_reason FROM sandbox_runs WHERE sandbox_id=?', id)
    assert.equal(history.length, 2)
    assert.ok(history.some(row => row.end_reason === 'pause'))
    assert.ok(history.some(row => row.end_reason === null))
    await b.release(account, fresh.workspace.leaseEpoch, 'destroy')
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
    await assert.rejects(a.update(account, 1, { state: 'running', sandboxId: oldId }), { statusCode: 409 })
    assert.equal((await a.get(account))?.state, 'restoring')
    const newId = randomUUID()
    await run.bind(newId)
    await b.update(account, 2, { state: 'running', sandboxId: newId })
    await restore.release()
    const active = await db.rows('SELECT sandbox_id FROM sandbox_runs WHERE workspace_id=? AND ended_at IS NULL', account)
    assert.deepEqual(active.map(row => row.sandbox_id), [newId])
    await assert.rejects(b.acquireRestore(account, 2), /workspace-busy/)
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
    const [run] = await db.rows('SELECT * FROM sandbox_runs WHERE sandbox_id=?', id)
    assert.equal(run!.workspace_id, null)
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
    await db.rows("UPDATE workspaces SET restore_deadline='2001-01-01 00:00:00' WHERE workspace_id=?", account)
    await assert.rejects(a.update(account, 1, { state: 'running' }), { statusCode: 409 })
    const retry = await b.acquireRestore(account, 1)
    await first.release()
    assert.equal((await a.get(account))?.state, 'restoring')
    await a.update(account, 1, { state: 'running', sandboxId: randomUUID() })
    await retry.release()
    assert.equal((await a.get(account))?.state, 'running')
    for (const result of attempts) if (result.status === 'fulfilled') await result.value.release()
  }))

it('reclaims only ownerless instances, leaving paused workspaces without backups intact', () =>
  fixture(async (db, a, b) => {
    for (const backupEnabled of [false, true]) {
      const { account, lease, request } = await owned(db, a)
      await b.setPolicy(account, { ...policyForMode('pause'), backupEnabled }, 0)
      const run = await a.reserve(request)
      const sandboxId = randomUUID()
      await run.bind(sandboxId)
      await a.update(account, 1, { state: 'paused', sandboxId, pausedAt: Date.now() - 60_000 })
      await b.lost(new Set([sandboxId]))
      assert.equal((await b.get(account))?.state, 'paused')
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), false)
      await lease.release()
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), backupEnabled)
      await b.lost(new Set([sandboxId]))
      const final = await a.get(account)
      assert.equal(final?.state, backupEnabled ? 'terminated' : 'paused')
      assert.equal(final?.sandboxId, backupEnabled ? null : sandboxId)
      assert.equal((await db.rows('SELECT 1 FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', sandboxId)).length, 0)
    }
  }))

it('rejects late hot switches and compensating updates after an owner change', () =>
  fixture(async (db, a, b) => {
    const { account, lease, workspace } = await owned(db, a)
    const next = await a.setPolicy(account, policyForMode('pause'), 0, workspace.leaseEpoch)
    await lease.release()
    const peer = await owned(db, b, account)
    await assert.rejects(a.setPolicy(account, workspace, next.version, workspace.leaseEpoch), { statusCode: 409 })
    const updated = await b.setPolicy(account, policyForMode('kill'), next.version, peer.workspace.leaseEpoch)
    assert.equal(updated.idlePolicy, 'kill')
    await peer.lease.release()
  }))
