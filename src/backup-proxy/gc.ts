import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { Environments, OwnerBusy, postgresRows, type Database, type Ownership } from '../agent/db.js'
import { validUsername } from '../auth/accounts.js'
import { nativeRepository, required, validWorkspaceId } from './config.js'

type Candidate = { workspace_id: string; owner_sub: string; epoch: string; last_snapshot_id: string }
type Run = (workspace: string, args: string[], signal: AbortSignal, ownerSub?: string) => Promise<string>

const inactive = `SELECT w.workspace_id, w.owner_sub, CAST(w.lease_epoch AS TEXT) AS epoch, w.last_snapshot_id
  FROM workspaces w
  WHERE w.sandbox_state = 'terminated'
    AND w.backup_enabled AND w.repo_initialized AND w.last_snapshot_id IS NOT NULL`
const retention = ['forget', '--keep-last', '20', '--keep-hourly', '24', '--keep-daily', '7']

// Use only complete IDs selected by restic. A new snapshot between the preview and prune can never enter this list.
function removalPlan(json: string, current: string): string[] {
  const groups: { keep: { id: string }[] | null; remove: { id: string }[] | null }[] = JSON.parse(json)
  const remove = groups.flatMap(group => group.remove ?? []).map(snapshot => snapshot.id)
  if (!groups.some(group => group.keep?.some(snapshot => snapshot.id === current)) ||
      remove.some(id => !/^[0-9a-f]{64}$/.test(id) || id === current)) {
    throw Error('Unsafe retention plan')
  }
  return remove
}

export async function collectRepositories(rows: Database['rows'], run: Run, apply = false) {
  const ownership = new Environments({ rows }, 120_000)
  const candidates = await rows<Candidate>(inactive + ' ORDER BY w.workspace_id')
  let planned = 0, removed = 0, skipped = 0, failed = 0
  for (const { workspace_id: workspaceId, owner_sub: ownerSub, epoch, last_snapshot_id: current } of candidates) {
    const abort = new AbortController()
    let lease: Ownership | undefined
    let renew: NodeJS.Timeout | undefined
    try {
      if (!validWorkspaceId(workspaceId) || !validUsername(ownerSub) || !/^[0-9a-f]{64}$/.test(current)) {
        throw Error('Invalid workspace record')
      }
      // Share the gateway's workspace transition lock. Never hold a PG transaction while restic runs.
      lease = await ownership.acquire(workspaceId)
      renew = setInterval(() => lease!.check().catch(() => abort.abort()), 30_000)
      const unchanged = async () => (await rows(
        inactive + ' AND w.workspace_id = ? AND w.owner_sub = ? AND w.lease_epoch = ? AND w.last_snapshot_id = ?',
        workspaceId, ownerSub, epoch, current,
      )).length === 1
      if (!await unchanged()) { skipped++; continue }
      const preview = await run(workspaceId, [...retention, '--dry-run', '--json'], abort.signal, ownerSub)
      const ids = removalPlan(preview, current)
      planned += ids.length
      if (!apply || !ids.length) continue
      await lease.check()
      if (!await unchanged()) { skipped++; continue }
      await run(workspaceId, ['forget', '--prune', ...ids], abort.signal, ownerSub)
      removed += ids.length
    } catch (error) {
      if (error instanceof OwnerBusy) { skipped++; continue }
      // Never print restic's command, environment, or snapshot metadata.
      console.error('Restic GC failed for workspace', workspaceId)
      failed++
    } finally {
      clearInterval(renew)
      await lease?.release()
    }
  }
  return { workspaces: candidates.length, planned, removed, skipped, failed }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== '--apply')) throw Error('Usage: gc.js [--apply]')
  const database = new Pool({
    connectionString: required('GC_DATABASE_URL'), max: 1, connectionTimeoutMillis: 5000, statement_timeout: 10_000,
  })
  const execute = promisify(execFile)
  try {
    const result = await collectRepositories(postgresRows(database), async (workspaceId, command, signal, ownerSub) => {
      const repo = nativeRepository('GC', ownerSub ?? workspaceId, process.env, workspaceId)
      const { stdout } = await execute('restic', [...repo.args, ...command], {
        signal, env: repo.env, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
      })
      return stdout
    }, args.includes('--apply'))
    console.log(JSON.stringify(result))
    if (result.failed > 0) process.exitCode = 1
  } finally {
    await database.end()
  }
}
