import { CommandExitError, type Sandbox } from 'e2b'
import { ApiError, requireField } from '../agent/tasks.js'

const guest = { user: 'user', cwd: '/workspace/project', background: true } as const
// No login profiles or inherited model, OAuth or gateway environment. envd passes argv literally.
const clean = [
  '/usr/bin/setpriv', '--no-new-privs', '/usr/bin/env', '-i',
  'HOME=/home/user', 'PATH=/opt/node/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8',
]
export type CommandEvent = { type: 'stdout' | 'stderr'; data: string }
export type CommandResult = { stdout: string; stderr: string; exitCode: number }

export async function userCommand(
  box: Sandbox, command: string, timeoutMs: number, signal: AbortSignal,
  stream?: (event: CommandEvent) => Promise<void>,
): Promise<CommandResult> {
  signal.throwIfAborted()
  const result = { stdout: '', stderr: '', exitCode: 0 }
  let bytes = 0
  let overflow = false
  const output = (type: CommandEvent['type']) => async (data: string) => {
    signal.throwIfAborted()
    bytes += Buffer.byteLength(data)
    if (bytes > (stream ? 16 : 1) * 1024 * 1024) {
      overflow = true
      throw Error('output-too-large')
    }
    if (stream) await stream({ type, data })
    else result[type] += data
  }
  // A transport timeout alone would leave a running process in the guest.
  const proc = await box.commands.run(command, {
    ...guest, retainOutput: false, timeoutMs: timeoutMs + 5000,
    shell: [...clean, '/usr/bin/timeout', '-k', '2', String(timeoutMs / 1000), '/bin/bash', '-c'],
    onStdout: output('stdout'), onStderr: output('stderr'),
  })
  const abort = () => { void proc.kill().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    result.exitCode = (await proc.wait()).exitCode
  } catch (err) {
    if (err instanceof CommandExitError) result.exitCode = err.exitCode
    else {
      if (proc.exitCode === undefined) await proc.kill().catch(() => {})
      if (overflow) throw new ApiError(413, 'output-too-large')
      throw err
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  return result
}

export const MAX_WORKSPACE_FILE = 16 * 1024 * 1024
type FileAction = 'read' | 'write' | 'delete' | 'list'

export function checkWorkspacePath(action: FileAction, path: string) {
  if (action === 'list' && path === '') return
  requireField(Buffer.byteLength(path) <= 4096 && !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255),
    'invalid-workspace-path')
}

// envd file APIs can follow symlinks. Pin each parent directory in the Linux guest, and
// replace files atomically without writing through a hard link. Never evaluate user path text.
const fileProgram = String.raw`
const fs = require('node:fs')
const { O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants
const { action, path, size, max } = JSON.parse(process.argv[1])
try {
  let input
  if (action === 'write') {
    input = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const count = fs.readSync(0, input, offset, size - offset)
      if (!count) process.exit(14)
      offset += count
    }
  }
  const parts = path ? path.split('/') : []
  const name = action === 'list' ? undefined : parts.pop()
  let dir = fs.openSync('/workspace/project', O_DIRECTORY | O_NOFOLLOW)
  const child = part => '/proc/self/fd/' + dir + '/' + part
  for (const part of parts) {
    const next = fs.openSync(child(part), O_DIRECTORY | O_NOFOLLOW)
    fs.closeSync(dir)
    dir = next
  }
  const target = child(name)
  if (action === 'list') {
    const listing = fs.opendirSync(child('.'))
    const items = []
    for (let item; (item = listing.readSync()); ) {
      if (items.length === 1000) process.exit(13)
      items.push({ name: item.name, kind: item.isFile() ? 'file' : item.isDirectory() ? 'directory' : 'other' })
    }
    process.stdout.write(JSON.stringify({ items }))
  } else {
    const check = s => { if (!s.isFile() || s.nlink !== 1) process.exit(12) }
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (stat) check(stat)
    else if (action !== 'write') process.exit(11)
    if (action === 'read') {
      const fd = fs.openSync(target, O_NOFOLLOW | O_NONBLOCK)
      const current = fs.fstatSync(fd)
      check(current)
      if (current.size > max) process.exit(13)
      const data = Buffer.alloc(current.size)
      let offset = 0
      while (offset < data.length) {
        const count = fs.readSync(fd, data, offset, data.length - offset)
        if (!count) break
        offset += count
      }
      process.stdout.write(data.subarray(0, offset).toString('base64'))
    } else if (action === 'delete') {
      fs.unlinkSync(target)
    } else if (action === 'write') {
      const temp = child('.ac-' + require('node:crypto').randomUUID())
      const file = fs.openSync(temp, 'wx', 0o600)
      try {
        fs.writeFileSync(file, input)
        fs.renameSync(temp, target)
      } finally {
        fs.closeSync(file)
        fs.rmSync(temp, { force: true })
      }
    }
  }
} catch (err) {
  process.exit(err.code === 'ENOENT' ? 11 : ['ELOOP','ENOTDIR','EACCES','EPERM'].includes(err.code) ? 12 : 14)
}
`

export async function workspaceFile(box: Sandbox, action: FileAction, path: string, data?: Buffer): Promise<Buffer> {
  checkWorkspacePath(action, path)
  requireField((action === 'write') === (data !== undefined))
  if (data && data.length > MAX_WORKSPACE_FILE) throw new ApiError(413, 'file-too-large')
  const argv = JSON.stringify({ action, path, size: data?.length, max: MAX_WORKSPACE_FILE })
  const proc = await box.commands.run(argv, {
    ...guest, timeoutMs: 60_000, ...(data?.length ? { stdin: true } : {}),
    shell: [...clean, '/usr/bin/timeout', '55', '/opt/node/bin/node', '-e', fileProgram, '--'],
  })
  try {
    if (data) {
      for (let i = 0; i < data.length; i += 256 * 1024)
        await proc.sendStdin(data.subarray(i, i + 256 * 1024))
    }
    const { stdout } = await proc.wait()
    return Buffer.from(stdout, action === 'read' ? 'base64' : 'utf8')
  } catch (err) {
    if (proc.exitCode === undefined) await proc.kill().catch(() => {})
    if (err instanceof CommandExitError) {
      if (err.exitCode === 11) throw new ApiError(404, 'file-not-found')
      if (err.exitCode === 12) throw new ApiError(403, 'unsafe-file')
      if (err.exitCode === 13) throw new ApiError(413, 'file-or-directory-too-large')
    }
    throw new ApiError(502, 'file-operation-failed')
  }
}
