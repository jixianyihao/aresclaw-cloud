import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { Pool } from 'pg'
import { Environments, openDatabase, type Database } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { BUILTIN_PROFILES } from '../src/agent/templates.js'

it('checks the PostgreSQL release before startup and never creates missing tables', async t => {
  const dir = new URL('../deploy/intranet/sql/migrations/', import.meta.url)
  const versions = await Promise.all((await readdir(dir)).filter(name => name.endsWith('.sql')).sort().map(async name => ({
    version: name.slice(0, -4),
    sha256: createHash('sha256').update((await readFile(new URL(name, dir), 'utf8')).replaceAll('\r\n', '\n')).digest('hex'),
  })))
  let history = versions.slice(0, -1)
  let fieldMissing = false
  const queries: string[] = []
  t.mock.method(Pool.prototype, 'query', async (sql: string) => {
    queries.push(sql)
    if (sql.includes('ac_schema_migrations')) return { rows: history }
    if (fieldMissing && sql.includes('pending_action')) throw Object.assign(Error('missing column'), { code: '42703' })
    return { rows: [] }
  })
  t.mock.method(Pool.prototype, 'connect', async () => { throw Error('unexpected database write') })
  const start = () => openDatabase('', 'postgres://localhost/unused')
  await assert.rejects(start(), /migrat/i)
  history = versions.map(row => ({ ...row, sha256: '0'.repeat(64) }))
  await assert.rejects(start(), /migrat/i)
  // An older gateway can keep running during an additive upgrade.
  history = [...versions, { version: '999_future', sha256: 'a'.repeat(64) }]
  fieldMissing = true
  await assert.rejects(start(), /migrat/i)
  fieldMissing = false
  const db = await start()
  try {
    await new Sandboxes(db).ensure()
    await new UserGovernanceStore(db).ensure()
    assert.ok(queries.some(q => q.includes('business_templates')))
    assert.ok(queries.every(q => !/\b(CREATE|ALTER|INSERT|UPDATE|DELETE)\b/i.test(q)))
  } finally { await db.close() }
})

it('verifies public indexes regardless of PostgreSQL search path and identifier quoting', { skip: !process.env.ARES_TEST_PG }, async () => {
  const url = new URL(process.env.ARES_TEST_PG!)
  url.searchParams.set('options', '-c search_path=pg_catalog -c quote_all_identifiers=on')
  const db = await openDatabase('', url.toString())
  try {
    assert.equal((await db.rows('SHOW quote_all_identifiers'))[0]?.quote_all_identifiers, 'on')
    const lease = await new Environments(db, 60_000).acquire(randomUUID())
    await lease.release()
  } finally { await db.close() }
})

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
  const sandbox = await w.claim(account, lease.holder)
  const request = { ownerSub: account, sandboxId: account, leaseEpoch: sandbox.leaseEpoch }
  return { account, lease, sandbox, request }
}

it('matches only current Cube bindings and uses the same names as the portal', () =>
  fixture(async (db, a) => {
    const { account, sandbox } = await owned(db, a)
    const cube = randomUUID(), spare = randomUUID(), other = randomUUID()
    await a.update(account, sandbox.leaseEpoch, { cubeSandboxId: cube, state: 'paused' })
    const { sandboxId } = await a.createSandbox(account, '数据分析', { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'std' })
    assert.deepEqual(await a.cubeBindings([]), new Map())
    assert.deepEqual(await a.cubeBindings([cube, spare]), new Map([[cube, { owner: account, name: '默认沙盒' }]]))
    await db.rows("UPDATE sandboxes SET cube_sandbox_id=?,sandbox_state='running' WHERE sandbox_id=?", spare, sandboxId)
    assert.deepEqual(await a.cubeBindings([spare]), new Map([[spare, { owner: account, name: '数据分析' }]]))
    await db.rows('UPDATE sandboxes SET cube_sandbox_id=? WHERE sandbox_id=?', other, sandboxId)
    assert.deepEqual(await a.cubeBindings([spare, other]), new Map([[other, { owner: account, name: '数据分析' }]]))
  }))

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
    const { leaseEpoch } = await a.claim(sandboxId, lease.holder, { ownerSub: account })
    const run = await a.reserve({ ownerSub: account, sandboxId, leaseEpoch })
    await lease.release()
    await assert.rejects(b.deleteSandbox(account, sandboxId), { statusCode: 409 })
    await db.rows('UPDATE sandbox_runs SET expires_ms=1 WHERE sandbox_id=?', sandboxId)
    await b.deleteSandbox(account, sandboxId)
    await assert.rejects(run.bind('late'), { statusCode: 409 })
    assert.equal(await a.get(sandboxId), null)
  }))

it('deletes completed runs on delete and refuses to remove live reservations', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    const profile = { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dev' }
    const { sandboxId } = await a.createSandbox(account, 'history', profile)
    const lease = await new Environments(db, 60_000).acquire(sandboxId)
    const { leaseEpoch } = await a.claim(sandboxId, lease.holder, { ownerSub: account })
    const run = await a.reserve({ ownerSub: account, sandboxId, leaseEpoch })
    const id = randomUUID()
    await run.bind(id)
    await a.update(sandboxId, leaseEpoch, { state: 'running', cubeSandboxId: id })
    await a.terminate((await a.get(sandboxId))!, 'destroyed')
    await lease.release()
    const pending = await new Environments(db, 60_000).acquire(sandboxId)
    const current = await a.claim(sandboxId, pending.holder, { ownerSub: account })
    const reservation = await a.reserve({ ownerSub: account, sandboxId, leaseEpoch: current.leaseEpoch })
    await assert.rejects(b.deleteSandbox(account, sandboxId), { statusCode: 409 })
    await reservation.release('cancelled')
    await pending.release()
    await assert.rejects(b.deleteSandbox('other', sandboxId), { statusCode: 409 })
    await b.deleteSandbox(account, sandboxId)
    assert.equal(await a.get(sandboxId), null)
    const stale = await new Environments(db, 60_000).acquire(sandboxId)
    await assert.rejects(a.claim(sandboxId, stale.holder, { ownerSub: account }), { statusCode: 409 })
    await stale.release()
  }))

it('fences stale lease epochs, seals runtime credentials on sandboxes, and batches monotonic activity', () =>
  fixture(async (db, a, b) => {
    const account = randomUUID()
    assert.equal(await a.get(account), null)
    const { sandbox, lease } = await owned(db, a, account)
    assert.equal(sandbox.leaseEpoch, 1)
    assert.equal(sandbox.idlePolicy, 'pause')
    assert.equal((await b.claim(account, lease.holder)).leaseEpoch, 1)
    await assert.rejects(b.claim(account, randomUUID()), { statusCode: 409 })

    const other = randomUUID()
    const otherLease = await new Environments(db, 60_000).acquire(other)
    await b.claim(other, otherLease.holder)
    await otherLease.release()

    const now = Date.now() + 60_000
    await a.touch(new Map([[account, now], [other, now + 1000]]))
    await b.touch(new Map([[account, now - 1]]))
    assert.equal((await a.get(account))?.lastActiveAt, now)
    assert.equal((await a.get(other))?.lastActiveAt, now + 1000)

    await assert.rejects(a.update(account, 1, { envdTokenEnc: 'clear' }), /unsealed/)
    const cubeSandboxId = randomUUID()
    const running = await a.update(account, 1, {
      state: 'running', cubeSandboxId, dshPid: 42, launchPath: '/?token=abc',
      vmCreatedAt: now, envdTokenEnc: 'v1:sealed-envd', trafficTokenEnc: 'v1:sealed-traffic',
      repoInitialized: true, lastSnapshotId: 'snapshot', templateId: 'dsh-interactive',
    })
    assert.equal((await a.getByCubeId(cubeSandboxId))?.sandboxId, account)
    assert.equal((await a.listActiveBindings()).some(r => r.cubeSandboxId === cubeSandboxId), true)

    await lease.release()
    await assert.rejects(a.terminate(running, 'destroyed'), { statusCode: 409 })
    const fresh = await new Environments(db, 60_000).acquire(account)
    const next = await b.claim(account, fresh.holder)
    assert.equal(next.leaseEpoch, 2)
    assert.equal(next.cubeSandboxId, cubeSandboxId)
    assert.equal(next.dshPid, 42)
    assert.equal(next.launchPath, '/?token=abc')
    assert.equal(next.lastSnapshotId, 'snapshot')
    assert.equal(next.repoInitialized, true)
    await assert.rejects(a.claim(account, lease.holder), { statusCode: 409 })
    await assert.rejects(a.terminate(running, 'destroyed'), { statusCode: 409 })
    await assert.rejects(b.terminate({ ...next, cubeSandboxId: 'stale' }, 'destroyed'), { statusCode: 409 })
    const ended = await b.terminate(next, 'destroyed')
    assert.equal(ended.envdTokenEnc, null)
    assert.equal(ended.trafficTokenEnc, null)
    assert.equal(ended.dshPid, null)
    assert.equal(ended.launchPath, null)
    assert.equal(ended.cubeSandboxId, null)
    assert.equal(ended.lastSnapshotId, 'snapshot')
    await fresh.release()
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

it('fences a VM bound before a crash during restore until its deletion is confirmed', () =>
  fixture(async (db, a, b) => {
    const { account, lease, request } = await owned(db, a)
    const uncommitted = await a.reserve(request)
    const stale = await a.acquireRestore(account, 1)
    const oldId = randomUUID()
    await uncommitted.bind(oldId, true)
    await uncommitted.bind(oldId, true)
    await assert.rejects(uncommitted.bind(randomUUID(), true), { statusCode: 409 })
    assert.ok(!(await b.stuckTransitions()).some(r => r.cubeSandboxId === oldId))
    await lease.release()
    assert.ok((await b.stuckTransitions()).some(r => r.cubeSandboxId === oldId))
    const blocked = await new Environments(db, 60_000).acquire(account)
    await assert.rejects(b.claim(account, blocked.holder), { statusCode: 409 })
    await blocked.release()
    await b.lost(new Set([oldId]))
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

it('limits each owner across connections and rejects CPU, memory and count overflow independently', () =>
  fixture(async (db, a, b) => {
    const ownerSub = randomUUID()
    const columns = ['max_running_sandboxes', 'max_cpu_mcpu', 'max_mem_mb']
    const profile = { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'std' }
    const tasks = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const created = await a.createSandbox(ownerSub, `sb-${i}`, profile)
      const lease = await new Environments(db, 60_000).acquire(created.sandboxId)
      const sandbox = await a.claim(created.sandboxId, lease.holder, { ownerSub })
      return { lease, request: { ownerSub, sandboxId: created.sandboxId, leaseEpoch: sandbox.leaseEpoch } }
    }))
    const requests = tasks.map(t => t.request)
    await db.rows(`INSERT INTO tenant_quotas(owner_sub,max_running_sandboxes,max_cpu_mcpu,max_mem_mb)
      VALUES(?,2,8000,16384)`, ownerSub)
    for (const [index, column] of columns.entries()) {
      if (index) await db.rows(`UPDATE tenant_quotas SET max_running_sandboxes=8,max_cpu_mcpu=8000,
        max_mem_mb=16384 WHERE owner_sub=?`, ownerSub)
      await db.rows(`UPDATE tenant_quotas SET ${column}=? WHERE owner_sub=?`, [2, 2000, 4096][index]!, ownerSub)
      const results = await Promise.allSettled(requests.map((req, i) => (i % 2 ? a : b).reserve(req)))
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 2)
      for (const result of results) {
        if (result.status === 'fulfilled') await result.value.release('done')
        else assert.equal(result.reason.statusCode, 429)
      }
    }
    await assert.rejects(a.reserve({ ...requests[0]!, cpuMcpu: -1 }), /invalid-sandbox-reservation/)
    const first = await a.reserve(requests[0]!)
    await db.rows('UPDATE sandbox_runs SET expires_ms=0 WHERE owner_sub=? AND ended_at IS NULL', ownerSub)
    const replacement = await b.reserve(requests[0]!)
    await assert.rejects(first.bind(randomUUID()), /reservation-lost/)
    await first.release('stale')
    await replacement.bind(randomUUID())
    for (const task of tasks) await task.lease.release()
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

it('opts in a single verified, idle historical VM without inventing a snapshot', { skip: !process.env.ARES_TEST_PG }, () =>
  fixture(async (db, a) => {
    const { account, lease } = await owned(db, a)
    const vm = randomUUID(), code = randomUUID()
    await db.rows("INSERT INTO business_templates(code,name,cube_template_id) VALUES(?,'test','test')", code)
    await db.rows('UPDATE sandboxes SET backup_enabled=false,session_persist=true,profile_code=? WHERE sandbox_id=?', code, account)
    await a.update(account, 1, { state: 'paused', cubeSandboxId: vm })
    const file = new URL('../deploy/intranet/sql/enable-sandbox-backup.sql', import.meta.url)
    const sql = (await readFile(file, 'utf8')).replace(/^\\set .*$/m, '')
      .replace(":'sandbox_id'", '?').replace(":'owner'", '?').replace(":'cube_id'", '?')
    const enable = (cubeId = vm) => db.rows(sql, account, account, cubeId)
    assert.deepEqual(await enable(), [])
    await lease.release()
    assert.deepEqual(await enable(randomUUID()), [])
    assert.equal((await enable()).length, 1)
    assert.deepEqual(await enable(), [])
    const row = await a.get(account)
    assert.ok(row?.backupEnabled && !row.repoInitialized && !row.lastSnapshotId)
    assert.equal(row.cubeSandboxId, vm)
  }))

it('distinguishes a lost running instance from a completed administrative stop', () =>
  fixture(async (db, a, b) => {
    for (const pendingAction of [null, 'destroy'] as const) {
      const { account, lease, request } = await owned(db, a)
      const run = await a.reserve(request)
      const cubeSandboxId = randomUUID()
      await run.bind(cubeSandboxId)
      const current = await a.update(account, 1, { state: 'running', cubeSandboxId })
      if (pendingAction) await a.update(account, 1, { state: 'pausing', pendingAction })
      const ids = new Set([cubeSandboxId])
      assert.deepEqual(await b.lost(ids, current), [])
      await lease.release()
      if (pendingAction) assert.deepEqual(await b.lost(ids, current), [])
      assert.deepEqual(await b.lost(ids), [account])
      assert.equal(await b.wasLost(account, account), !pendingAction)
    }
  }))

it('reclaims only ownerless instances, leaving paused sandboxes without backups intact', () =>
  fixture(async (db, a, b) => {
    for (const [backupEnabled, hasSnapshot] of [[false, false], [true, false], [true, true]]) {
      const { account, lease, request } = await owned(db, a)
      await db.rows('UPDATE sandboxes SET backup_enabled=? WHERE sandbox_id=?', backupEnabled ? 1 : 0, account)
      const run = await a.reserve(request)
      const cubeSandboxId = randomUUID()
      await run.bind(cubeSandboxId)
      await a.update(account, 1, { state: 'paused', cubeSandboxId, pausedAt: Date.now() - 60_000,
        repoInitialized: hasSnapshot, lastSnapshotId: hasSnapshot ? 'a'.repeat(64) : null })
      await b.lost(new Set([cubeSandboxId]))
      assert.equal((await b.get(account))?.state, 'paused')
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), false)
      await lease.release()
      assert.equal((await b.expiredPauses(Date.now(), 100)).includes(account), hasSnapshot)
      await b.lost(new Set([cubeSandboxId]))
      const final = await a.get(account)
      assert.equal(final?.state, hasSnapshot ? 'terminated' : 'paused')
      assert.equal(final?.cubeSandboxId, hasSnapshot ? null : cubeSandboxId)
      assert.equal((await db.rows('SELECT 1 FROM sandbox_runs WHERE cube_sandbox_id=? AND ended_at IS NULL', cubeSandboxId)).length, 0)
    }
  }))
