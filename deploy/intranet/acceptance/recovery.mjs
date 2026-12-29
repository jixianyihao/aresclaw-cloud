import { Client } from 'pg'
import { listCubeSandboxes } from '../../../src/runtime/cube-inventory.ts'
import { CheckFailed, elapsed, report, requireCheck } from './web.mjs'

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
    'SELECT sandbox_id,cube_sandbox_id,last_snapshot_id,lease_epoch FROM sandboxes ' +
    'WHERE owner_sub=$1 AND sandbox_id=$1', [account])
  requireCheck(row, 'missing-sandbox')
  return row
}

async function failedRestore(web, db, config) {
  const before = await defaultSandbox(db, web.account)
  requireCheck(before.last_snapshot_id && !before.cube_sandbox_id, 'expected-offline-snapshot')
  await listCubeSandboxes(config)
  const start = performance.now()
  try {
    await web.wake()
    throw new CheckFailed('restore-unexpectedly-worked')
  } catch (err) {
    if (!(err instanceof CheckFailed && /^\/_ac\/api\/wake HTTP 5\d\d$/.test(err.message))) throw err
  }
  const after = await defaultSandbox(db, web.account)
  requireCheck(after.last_snapshot_id === before.last_snapshot_id && !after.cube_sandbox_id, 'unexpected-sandbox-change')
  report({ stage: 'failed-restore', seconds: elapsed(start), needs: 'restore-error-and-no-backup-log' })
}

export async function recovery(web, action, env) {
  const db = await database(env.AC_CHECK_PG)
  try {
    requireCheck(action === 'failed-restore', 'unsupported-recovery-action')
    const { AC_CHECK_CUBE_URL: apiUrl, AC_CHECK_CUBE_KEY: apiKey } = env
    requireCheck(apiKey && new URL(apiUrl).origin === apiUrl && apiUrl.startsWith('https:'), 'missing-cube-access')
    return await failedRestore(web, db, { apiUrl, apiKey })
  } finally { await db.end() }
}
