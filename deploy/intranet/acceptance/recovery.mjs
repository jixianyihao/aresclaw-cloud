import { createHash, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { Client } from 'pg'
import { listCubeSandboxes } from '../../../src/runtime/cube-inventory.ts'
import { CheckFailed, elapsed, report, requireCheck } from './web.mjs'

const hash = data => createHash('sha256').update(data).digest('hex')

async function operator(message) {
  requireCheck(process.stdin.isTTY, 'operator-terminal-required')
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try { return (await terminal.question(message)).trim() }
  finally { terminal.close() }
}

export async function database(connectionString) {
  requireCheck(connectionString, 'missing-readonly-dsn')
  const db = new Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 })
  await db.connect()
  db.on('error', () => {})
  try { await db.query('SET default_transaction_read_only = on') }
  catch (error) { await db.end(); throw error }
  return db
}

export async function defaultSandbox(db, account) {
  const { rows: [row] } = await db.query(
    'SELECT sandbox_id,cube_sandbox_id,backup_enabled,last_snapshot_id,lease_epoch,sandbox_state FROM sandboxes ' +
    'WHERE owner_sub=$1 AND sandbox_id=$1', [account])
  requireCheck(row, 'missing-sandbox')
  return row
}

async function host(cube, binding, id) {
  requireCheck(binding.sandbox_id === id && binding.cube_sandbox_id, 'wrong-binding')
  const { rows } = await cube.query(
    'SELECT host_id FROM t_cube_sandbox_spec WHERE sandbox_id=$1 AND deleted_at IS NULL', [binding.cube_sandbox_id])
  requireCheck(rows.length === 1 && rows[0].host_id, 'missing-host')
  return rows[0].host_id
}

export async function restore(web, db, cube, outage, ask = operator) {
  const id = await web.wake()
  const read = () => defaultSandbox(db, web.account)
  const before = await read()
  requireCheck(before.backup_enabled, 'start-with-backups-enabled')
  const node = await host(cube, before, id)
  // Keep file name and file payload completely independent so echoing the file name
  // (e.g. "File not found: ac-check-....txt") can never satisfy content verification.
  const file = 'ac-check-' + randomBytes(6).toString('hex') + '.txt'
  const payload = 'VERIFIED-' + randomBytes(12).toString('hex')
  let sessionId = ''
  let fixtureInstance = ''

  try {
    const written = Date.now()
    sessionId = await web.create()
    const writeTurn = await web.chat(
      sessionId,
      `请使用 shell 工具执行 printf %s '${payload}' > ./${file} && cat ./${file}，然后仅回复 ${payload}。`,
    )
    requireCheck(writeTurn.response.includes(payload), 'fixture-write-failed')
    fixtureInstance = before.cube_sandbox_id

    const synced = await web.api('/_ac/api/sync', {})
    const fresh = await read()
    requireCheck(fresh.cube_sandbox_id === fixtureInstance, 'instance-changed-before-restore')
    requireCheck(/^[0-9a-f]{64}$/.test(fresh.last_snapshot_id || '') && fresh.last_snapshot_id !== before.last_snapshot_id, 'no-new-snapshot')
    if (synced.snapshotId) requireCheck(synced.snapshotId === fresh.last_snapshot_id, 'snapshot-mismatch')

    const input = await ask(outage
      ? '隔离节点断电后输入故障 UTC 时间（ISO 8601），工具不会操作节点 > '
      : '请隔离旧计算节点并确认旧实例已销毁（sandboxes.cube_sandbox_id 为空）后输入 ready > ')
    const failure = Date.parse(input)
    if (outage) requireCheck(input.endsWith('Z') && failure >= written && failure <= Date.now(), 'invalid-outage-time')
    else requireCheck(input === 'ready', 'operator-stopped')

    const expected = await read()
    requireCheck(/^[0-9a-f]{64}$/.test(expected.last_snapshot_id || ''), 'missing-pinned-snapshot')
    const started = performance.now()
    const next = await web.wake()
    const after = await read()
    requireCheck(next === id && after.cube_sandbox_id && after.cube_sandbox_id !== before.cube_sandbox_id, 'sandbox-not-rebuilt')
    requireCheck(await host(cube, after, next) !== node, 'same-compute-node')
    requireCheck(BigInt(after.lease_epoch) > BigInt(expected.lease_epoch), 'epoch-not-advanced')

    const listed = await web.rpc('session/list', {})
    requireCheck(Array.isArray(listed?.items) && listed.items.some(item => item.sessionId === sessionId), 'session-not-restored')
    const verifyTurn = await web.chat(
      sessionId,
      `请使用 shell 工具读取 ./${file} 的内容并仅原样输出，不要修改文件。`,
    )
    requireCheck(verifyTurn.response.includes(payload), 'fixture-verify-failed')
    fixtureInstance = after.cube_sandbox_id

    report({
      stage: outage ? 'outage' : 'cycle',
      seconds: elapsed(started),
      changedHost: true,
      sessionRestored: true,
      fileRestored: true,
      expectedSnapshotHash: hash(expected.last_snapshot_id).slice(0, 12),
      ...(outage && {
        markerRpoUpperBoundSeconds: (failure - written) / 1000,
        outageToReadSeconds: (Date.now() - failure) / 1000,
      }),
      needs: 'compare-restore-log-snapshot',
    })
  } finally {
    if (fixtureInstance && sessionId && (await web.state()).sandbox_id === id && (await read()).cube_sandbox_id === fixtureInstance) {
      await web.chat(sessionId, `请使用 shell 工具删除 ./${file} 后回复 OK。`).catch(() => {})
      await web.api('/_ac/api/sync', {}).catch(() => {})
    } else if (fixtureInstance) {
      report({ stage: 'cleanup-pending', file })
    }
  }
}

export async function failedRestore(web, db, config) {
  await web.ready()
  const before = await defaultSandbox(db, web.account)
  requireCheck(before.last_snapshot_id && !before.cube_sandbox_id, 'expected-offline-snapshot')
  await listCubeSandboxes(config)
  const listRuns = async () => (await db.query(
    'SELECT run_id, cube_sandbox_id, ended_at, end_reason FROM sandbox_runs WHERE sandbox_id=$1',
    [web.account],
  )).rows
  const existingRunIds = new Set((await listRuns()).map(r => r.run_id))

  const start = performance.now()
  try {
    await web.wake()
    throw new CheckFailed('restore-unexpectedly-worked')
  } catch (err) {
    if (!(err instanceof CheckFailed && typeof err.status === 'number' && err.status >= 500 && err.status < 600)) throw err
    requireCheck(!['gateway-draining', 'environment-owned-by-another-worker', 'sandbox-sleeping'].includes(err.code),
      'wake-blocked-before-restore:' + (err.code || err.status))
  }

  const after = await defaultSandbox(db, web.account)
  requireCheck(BigInt(after.lease_epoch) > BigInt(before.lease_epoch), 'restore-attempt-not-entered')
  requireCheck(after.last_snapshot_id === before.last_snapshot_id && !after.cube_sandbox_id, 'unexpected-sandbox-change')

  const active = await listCubeSandboxes(config)
  const newRuns = (await listRuns()).filter(r => !existingRunIds.has(r.run_id))
  // Require at least one replacement VM to have been allocated & bound (entered restore), then cleaned up.
  requireCheck(
    newRuns.length > 0 &&
      newRuns.some(r => Boolean(r.cube_sandbox_id)) &&
      newRuns.every(r => r.ended_at && (!r.cube_sandbox_id || !active.has(r.cube_sandbox_id))),
    'failed-restore-cleanup-unconfirmed',
  )

  report({ stage: 'failed-restore', removed: newRuns.length, seconds: elapsed(start), needs: 'restore-error-and-no-backup-log' })
}

export async function recovery(web, action, env) {
  const db = await database(env.AC_CHECK_PG)
  try {
    if (action === 'failed-restore') {
      const { AC_CHECK_CUBE_URL: apiUrl, AC_CHECK_CUBE_KEY: apiKey } = env
      requireCheck(apiKey && new URL(apiUrl).origin === apiUrl && apiUrl.startsWith('https:'), 'missing-cube-access')
      return await failedRestore(web, db, { apiUrl, apiKey })
    }
    requireCheck(action === 'cycle' || action === 'outage', 'unsupported-recovery-action')
    requireCheck(process.stdin.isTTY, 'operator-terminal-required')
    const cube = await database(env.AC_CHECK_CUBE_PG)
    try { return await restore(web, db, cube, action === 'outage') }
    finally { await cube.end() }
  } finally { await db.end() }
}
