import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { postgresPool, postgresRows, type Database } from '../agent/db.js'
import { validUsername } from '../auth/accounts.js'
import { nativeRepository, required, validSandboxId } from './config.js'

// Expose only the two logical trees backed up by guest/ac-backupd.
export function snapshotPath(path: string): string {
  const match = /^\/home\/(?:aresclaw|user)\/(workspace|\.dsh)\/(.+)$/.exec(path)
  if (!match || /[\x00-\x1f\x7f\\]/.test(path) || match[2]!.split('/').some(p => !p || p === '.' || p === '..')) {
    throw Error('Expected one canonical workspace file path')
  }
  return (match[1] === 'workspace' ? '/workspace/project/' : '/home/aresclaw/.dsh/') + match[2]
}

export async function dumpSandboxFile(
  rows: Database['rows'],
  account: string,
  path: string,
  output: Writable,
  env: NodeJS.ProcessEnv = process.env,
  sandboxId = account,
) {
  const authorized = env.DUMP_SANDBOX_ID
  if (!validUsername(account) || !validSandboxId(sandboxId) || sandboxId !== authorized) {
    throw Error('Unauthorized sandbox')
  }
  const canonical = snapshotPath(path)
  // The caller always uses ~/.dsh, even for snapshots made before the directory rename.
  const paths = canonical.startsWith('/home/aresclaw/.dsh/')
    ? [canonical, canonical.replace('/home/aresclaw/.dsh/', '/home/user/.dsh-cloud/')] : [canonical]
  const getSnapshot = async () => {
    const [row] = await rows(`SELECT last_snapshot_id FROM sandboxes
      WHERE sandbox_id = ? AND owner_sub = ? AND backup_enabled = TRUE AND repo_initialized = TRUE`,
      sandboxId, account)
    const id = row?.last_snapshot_id
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw Error('Sandbox snapshot unavailable')
    return id
  }
  const id = await getSnapshot()
  const repo = nativeRepository('DUMP', account, env, sandboxId)
  const args = [...repo.args, '--no-lock']
  const options = { env: repo.env, windowsHide: true, timeout: 300_000 }
  // A directory passed to restic dump would export an entire archive. Require an exact regular file first.
  const listing = await promisify(execFile)('restic', [...args, 'ls', '--json', id, ...paths], options)
  const matches = listing.stdout.trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => paths.includes(entry.path))
  if (matches.length !== 1 || matches[0].type !== 'file' || id !== await getSnapshot()) {
    throw Error('File unavailable or snapshot changed')
  }
  const file = matches[0].path
  const child = spawn('restic', [...args, 'dump', id, file], { ...options, stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const [[code]] = await Promise.all([once(child, 'close'), pipeline(child.stdout, output)])
    if (code !== 0) throw Error('restic dump failed')
  } finally {
    if (child.exitCode === null) child.kill()
  }
}

if (import.meta.main) {
  const [account, file, ...extra] = process.argv.slice(2)
  if (!account || !file || extra.length) throw Error('Usage: dump.js <account> /home/aresclaw/workspace/<file>')
  const database = postgresPool(required('DUMP_DATABASE_URL'), 1)
  try {
    await dumpSandboxFile(postgresRows(database), account, file, process.stdout)
  } catch {
    console.error('Sandbox file export failed. Discard any partial output.')
    process.exitCode = 1
  } finally {
    await database.end()
  }
}
