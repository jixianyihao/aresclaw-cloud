import { createHash, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { Client } from 'pg'
import { SandboxClient } from '../../../sdk/sandbox.ts'
import { listCubeSandboxes } from '../../../src/runtime/cube-inventory.ts'
import { CheckFailed, elapsed, report, requireCheck } from './web.mjs'

const policyPath = '/_ac/api/sandbox/policy'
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
  // An idle socket loss will fail the next query. Do not print a pg Error with DSN details.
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
async function host(cube, binding, id) {
  requireCheck(binding.sandbox_id === id && binding.cube_sandbox_id, 'wrong-binding')
  const { rows } = await cube.query(
    'SELECT host_id FROM t_cube_sandbox_spec WHERE sandbox_id=$1 AND deleted_at IS NULL', [binding.cube_sandbox_id])
  requireCheck(rows.length === 1 && rows[0].host_id, 'missing-host')
  return rows[0].host_id
}

async function fixture(sdk, id, key, action) {
  const status = await sdk.status()
  requireCheck(status.sandbox_id === id && status.state === 'running', 'different-sdk-sandbox')
  // No account, URL, prompt or operator input goes into the guest command.
  const prefix = 'set -eu; umask 077; test "$(id -u):$(id -g)" = 1000:1000; ' +
    'f=ac-check-' + key + '; d=/home/user/.dsh-cloud/profiles/$f; '
  const commands = {
    write: 'test ! -e "$f"; mkdir -p /home/user/.dsh-cloud/profiles; mkdir "$d"; mkdir "$d/node_modules"; ' +
      'printf %s "$f" > "$f"; printf %s "module.exports=require(\'dep\')" > "$d/index.js"; ' +
      'printf %s "module.exports=\'$f\'" > "$d/node_modules/dep.js"',
    verify: 'for i in "$f" "$d/index.js" "$d/node_modules/dep.js"; do test "$(stat -c %u:%g "$i")" = 1000:1000; done; ' +
      'test "$(cat "$f")" = "$f"; test "$(node -p "require(\'$d\')")" = "$f"',
    clean: 'unlink "$f"; unlink "$d/node_modules/dep.js"; unlink "$d/index.js"; rmdir "$d/node_modules" "$d"',
  }
  const result = await sdk.run(prefix + commands[action])
  requireCheck(result.exitCode === 0, 'fixture-' + action)
}

export async function restore(web, db, cube, token, outage, ask = operator) {
  const sdk = new SandboxClient(web.origin, token)
  const original = await web.api(policyPath)
  requireCheck(original.backupEnabled, 'start-with-backups-enabled')
  let policy = original
  async function change(mode, backupEnabled) {
    policy = await web.api(policyPath, { mode, expectedVersion: policy.version, backupEnabled })
    requireCheck(policy.mode === mode && policy.backupEnabled === backupEnabled, 'policy-not-applied')
  }
  const id = await web.wake()
  const read = () => defaultSandbox(db, web.account)
  const before = await read()
  const node = await host(cube, before, id)
  const key = randomBytes(8).toString('hex')
  let fixtureInstance
  try {
    if (!outage) {
      // Test the idle modes with backups retained throughout. Do not auto-confirm data loss.
      for (const mode of ['ephemeral', 'standalone', 'pause']) {
        await change(mode, true)
        requireCheck((await web.state()).sandbox_id === id && (await read()).cube_sandbox_id === before.cube_sandbox_id,
          'instance-changed-in-' + mode)
      }
      const paused = await web.api('/_ac/api/sleep', {})
      requireCheck(paused.state === 'paused' && await web.wake() === id &&
        (await read()).cube_sandbox_id === before.cube_sandbox_id, 'pause-not-resumed')
      await change('kill', true)
    }
    const written = Date.now()
    await fixture(sdk, id, key, 'write')
    fixtureInstance = before.cube_sandbox_id
    await web.api('/_ac/api/sync', {})
    const fresh = await read()
    requireCheck(fresh.cube_sandbox_id === fixtureInstance, 'instance-changed-before-restore')
    requireCheck(fresh.last_snapshot_id && fresh.last_snapshot_id !== before.last_snapshot_id, 'no-new-snapshot')
    if (!outage) {
      const result = await web.api('/_ac/api/sleep', {})
      requireCheck(result.state === 'sleeping', 'kill-not-applied')
    }
    const input = await ask(outage
      ? '隔离节点断电后输入故障 UTC 时间（ISO 8601），工具不会操作节点 > '
      : '确认旧节点已停止接收新任务后输入 ready > ')
    const failure = Date.parse(input)
    if (outage) requireCheck(input.endsWith('Z') && failure >= written && failure <= Date.now(), 'invalid-outage-time')
    else requireCheck(input === 'ready', 'operator-stopped')
    const expected = await read()
    requireCheck(/^[0-9a-f]{64}$/.test(expected.last_snapshot_id), 'missing-pinned-snapshot')
    const started = performance.now()
    const next = await web.wake()
    const after = await read()
    requireCheck(next === id && after.cube_sandbox_id !== before.cube_sandbox_id, 'sandbox-not-rebuilt')
    requireCheck(await host(cube, after, next) !== node, 'same-compute-node')
    requireCheck(BigInt(after.lease_epoch) > BigInt(expected.lease_epoch), 'epoch-not-advanced')
    await fixture(sdk, next, key, 'verify')
    // Never force a fresh snapshot of an empty or partly restored replacement.
    fixtureInstance = after.cube_sandbox_id
    report({ stage: outage ? 'outage' : 'cycle', seconds: elapsed(started), changedHost: true,
      owner: '1000:1000', pluginDependency: true, expectedSnapshotHash: hash(expected.last_snapshot_id).slice(0, 12),
      ...(outage && { markerRpoUpperBoundSeconds: (failure - written) / 1000, outageToReadSeconds: (Date.now() - failure) / 1000 }),
      needs: 'compare-restore-log-snapshot' })
  } finally {
    try {
      if (fixtureInstance && (await web.state()).sandbox_id === id && (await read()).cube_sandbox_id === fixtureInstance) {
        await fixture(sdk, id, key, 'clean')
        await web.api('/_ac/api/sync', {})
      } else if (fixtureInstance) report({ stage: 'cleanup-pending', file: 'ac-check-' + key })
    } finally {
      if (policy.version !== original.version) await change(original.mode, original.backupEnabled)
    }
  }
}

async function failedRestore(web, db, config) {
  const before = await defaultSandbox(db, web.account)
  requireCheck(before.last_snapshot_id && !before.cube_sandbox_id, 'expected-offline-snapshot')
  await listCubeSandboxes(config)
  const bindings = async () => (await db.query(
    'SELECT cube_sandbox_id,revoked_ms FROM ac_sandbox_keys WHERE account=$1 AND sandbox_id=$1', [web.account])).rows
  // A standby may have been created before wake and assigned to this account during restore.
  const existing = new Set((await bindings()).map(row => row.cube_sandbox_id))
  const start = performance.now()
  try {
    await web.wake()
    throw new CheckFailed('restore-unexpectedly-worked')
  } catch (err) {
    if (!(err instanceof CheckFailed && /^\/_ac\/api\/wake HTTP 5\d\d$/.test(err.message))) throw err
  }
  const after = await defaultSandbox(db, web.account)
  const active = await listCubeSandboxes(config)
  const rows = (await bindings()).filter(row => !existing.has(row.cube_sandbox_id))
  requireCheck(rows.length && rows.every(r => r.cube_sandbox_id &&
    r.revoked_ms && !active.has(r.cube_sandbox_id)), 'failed-restore-cleanup-unconfirmed')
  requireCheck(after.last_snapshot_id === before.last_snapshot_id && !after.cube_sandbox_id, 'unexpected-sandbox-change')
  report({ stage: 'failed-restore', removed: rows.length, seconds: elapsed(start), needs: 'restore-error-and-no-backup-log' })
}

export async function recovery(web, action, env) {
  const db = await database(env.AC_CHECK_PG)
  try {
    if (action === 'failed-restore') {
      const { AC_CHECK_CUBE_URL: apiUrl, AC_CHECK_CUBE_KEY: apiKey } = env
      requireCheck(apiKey && new URL(apiUrl).origin === apiUrl && apiUrl.startsWith('https:'), 'missing-cube-access')
      return await failedRestore(web, db, { apiUrl, apiKey })
    }
    requireCheck(process.stdin.isTTY && env.AC_CHECK_TOKEN, 'terminal-and-sdk-token-required')
    const cube = await database(env.AC_CHECK_CUBE_PG)
    try { await restore(web, db, cube, env.AC_CHECK_TOKEN, action === 'outage') }
    finally { await cube.end() }
  } finally { await db.end() }
}
