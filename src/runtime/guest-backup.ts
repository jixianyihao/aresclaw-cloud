import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { isDeepStrictEqual } from 'node:util'
import { CommandExitError, Sandbox } from 'e2b'
import { issueResticRepository } from '../backup-proxy/ticket.js'
import { logWarn } from '../server/log.js'
import type { SandboxHandle } from './types.js'

export interface EnvdKeyBinding {
  sandboxId: string
  ownerSub: string
  cubeSandboxId: string
  envdToken: string
}

export type EnvdKeyResolver = (cubeSandboxId: string) => Promise<EnvdKeyBinding | null>

type Epoch = string | number | bigint
type Action = 'init' | 'restore' | 'start' | 'refresh' | 'snapshot' | 'stop'
export type GuestSnapshot = { snapshotId: string; skippedLargeFiles: number }
const snapshotPattern = /^[0-9a-f]{64}$/
const helper = '/usr/local/bin/ac-backupd'
const interpreter = '/usr/bin/python3'

// Fail closed if the SDK changes its process shape. A caller reaching the
// loopback socket cannot select another executable, environment or argument.
async function fixedCommand(req: http.IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024) throw Error()
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  if (body[0] !== 0 || body.readUInt32BE(1) !== size - 5 ||
      !isDeepStrictEqual(JSON.parse(body.subarray(5).toString()), {
        process: { cmd: interpreter, args: ['-I', helper], cwd: '/' }, stdin: true,
      })) throw Error()
  return body
}

// SDK 2.x does not propagate the CubeProxy traffic token on envd RPCs. Keep
// envdRelay's user-only policy intact. This single-use loopback URL accepts
// only the SDK's Start followed by SendInput, never /init or a file operation.
async function execute(handle: SandboxHandle, token: string, input: string, timeoutMs: number) {
  const proxy = new URL(handle.serviceUrl)
  const transport = proxy.protocol === 'https:' ? https : http
  const path = '/' + randomBytes(32).toString('hex')
  let next = path + '/process.Process/Start'
  let host = ''
  const server = http.createServer(async (req, res) => {
    if (!next || req.method !== 'POST' || req.headers.host !== host || req.url !== next) {
      res.writeHead(403).end()
      return
    }
    const start = next.endsWith('/Start')
    next = ''
    const body = start ? await fixedCommand(req).catch(() => null) : undefined
    if (body === null) {
      res.writeHead(403).end()
      return
    }
    if (start) next = path + '/process.Process/SendInput'
    const upstream = transport.request(proxy, {
      path: req.url.slice(path.length), method: 'POST',
      headers: {
        ...req.headers, host: proxy.host,
        authorization: 'Basic ' + Buffer.from('root:').toString('base64'),
        'e2b-sandbox-id': handle.cubeSandboxId,
        'e2b-sandbox-port': '49983',
        'e2b-traffic-access-token': handle.serviceToken,
        'x-access-token': token,
      },
    }, response => {
      // SDK fetch follows redirects. Never redirect the stdin request.
      if (response.statusCode !== 200) {
        response.destroy()
        res.writeHead(502).end()
        return
      }
      res.writeHead(200, response.headers)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    if (body) upstream.end(body)
    else req.pipe(upstream)
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error()
    host = '127.0.0.1:' + addr.port
    // Bind the existing VM without calling connect(), which can wake a VM.
    const box = new Sandbox({
      sandboxId: handle.cubeSandboxId!, sandboxUrl: 'http://' + host + path,
      envdVersion: '0.2.10', httpVersion: '1.1', retries: 0, requestTimeoutMs: 10_000,
    })
    const proc = await box.commands.run(helper, {
      shell: [interpreter, '-I'], user: 'root', cwd: '/', stdin: true,
      background: true, timeoutMs, signal: AbortSignal.timeout(timeoutMs),
    })
    try {
      // A newline is sufficient, including on envd builds without CloseStdin.
      await proc.sendStdin(input + '\n', { requestTimeoutMs: 10_000 })
      return JSON.parse((await proc.wait()).stdout) as {
        ok?: unknown; commitVersion?: unknown; snapshotId?: unknown; skippedLargeFiles?: unknown; autoBackupFailed?: unknown
      }
    } finally {
      await proc.disconnect().catch(() => {})
    }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

export class GuestRestoreFailed extends Error {
  constructor() { super('Guest backup restore failed') }
}

/** Internal operations only. Authorize each call against the initialized VM's binding. */
export class GuestBackup {
  constructor(
    private readonly resolveKey: EnvdKeyResolver,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  private async invoke(
    action: Action,
    handle: SandboxHandle,
    epoch: Epoch,
    sessionPersist = true,
    snapshotId?: string,
    profilePersist = handle.profilePersist,
  ) {
    const sandboxId = handle.sandboxId ?? handle.user
    const key = handle.envdToken
      ? { sandboxId, ownerSub: handle.user, cubeSandboxId: handle.cubeSandboxId ?? handle.id, envdToken: handle.envdToken }
      : await this.resolveKey(handle.id)
    if (!key?.envdToken || !handle.cubeSandboxId || !handle.serviceToken ||
        handle.provider !== 'cubesandbox' || handle.id !== handle.cubeSandboxId ||
        key.sandboxId !== sandboxId || key.ownerSub !== handle.user || key.cubeSandboxId !== handle.cubeSandboxId ||
        handle.serviceUrl !== new URL(this.env.CUBE_PROXY_URL || 'http://ac-cube-proxy').origin ||
        !/^\d{1,19}$/.test(String(epoch)) || (typeof epoch === 'number' && !Number.isSafeInteger(epoch))) {
      throw Error('Invalid backup sandbox binding')
    }
    const scope = action === 'restore' || action === 'init' ? action : 'backup'
    const password = action === 'stop' ? undefined : this.env.RESTIC_PASSWORD
    if (action !== 'stop' && !password) throw Error('RESTIC_PASSWORD is required')
    const repository = action === 'stop'
      ? undefined
      : await issueResticRepository(handle.user, epoch, scope, this.env, sandboxId)
    const jitterSec = action === 'start' || action === 'refresh'
      ? createHash('sha256').update(sandboxId).digest()[0]! % 30
      : undefined
    const input = JSON.stringify({
      action,
      epoch: String(epoch),
      repository,
      password,
      sessionPersist,
      profilePersist,
      allowSkillInstall: handle.allowSkillInstall,
      ...(jitterSec !== undefined ? { jitterSec } : {}),
      snapshotId,
    })
    try {
      const timeoutMs = action === 'start' || action === 'refresh' ? 20_000 : 300_000
      const result = await execute(handle, key.envdToken, input, timeoutMs)
      if (result?.ok !== true) throw Error()
      return result
    } catch (err) {
      // Neither SDK errors nor raw command output are safe to publish.
      if (action === 'restore' && err instanceof CommandExitError && err.exitCode === 1 &&
          err.stdout.trim() === '{"ok":false,"stage":"restic-restore"}') throw new GuestRestoreFailed()
      throw Error('Guest backup ' + action + ' failed')
    }
  }

  async init(handle: SandboxHandle, epoch: Epoch): Promise<void> {
    await this.invoke('init', handle, epoch)
  }

  async restore(handle: SandboxHandle, epoch: Epoch, snapshotId: string, sessionPersist = true, profilePersist?: boolean): Promise<void> {
    if (!snapshotPattern.test(snapshotId)) throw Error('Expected a full restic snapshot ID')
    await this.invoke('restore', handle, epoch, sessionPersist, snapshotId, profilePersist)
  }

  async start(handle: SandboxHandle, epoch: Epoch, sessionPersist = true, profilePersist?: boolean): Promise<void> {
    const result = await this.invoke('start', handle, epoch, sessionPersist, undefined, profilePersist)
    if (result.commitVersion !== 1) throw Error('sandbox-backup-unavailable')
  }

  async refresh(handle: SandboxHandle, epoch: Epoch, sessionPersist = true, profilePersist?: boolean): Promise<void> {
    const sandboxId = handle.sandboxId ?? handle.user
    try {
      const result = await this.invoke('refresh', handle, epoch, sessionPersist, undefined, profilePersist)
      if (result.autoBackupFailed === true) logWarn('CUBE_AUTO_BACKUP_FAILED', { sandboxId })
    } catch (err) {
      logWarn('CUBE_AUTO_BACKUP_STATUS_UNKNOWN', { sandboxId })
      throw err
    }
  }

  async snapshot(handle: SandboxHandle, epoch: Epoch, sessionPersist = true, profilePersist?: boolean): Promise<GuestSnapshot> {
    const { snapshotId, skippedLargeFiles } = await this.invoke('snapshot', handle, epoch, sessionPersist, undefined, profilePersist)
    if (typeof snapshotId !== 'string' || !snapshotPattern.test(snapshotId) ||
        typeof skippedLargeFiles !== 'number' || !Number.isSafeInteger(skippedLargeFiles) ||
        skippedLargeFiles < 0) throw Error('Invalid guest snapshot result')
    if (skippedLargeFiles) logWarn('CUBE_BACKUP_SKIPPED_LARGE_FILES', { sandboxId: handle.sandboxId ?? handle.user, skipped: skippedLargeFiles })
    return { snapshotId, skippedLargeFiles }
  }

  async stop(handle: SandboxHandle, epoch: Epoch): Promise<void> {
    await this.invoke('stop', handle, epoch)
  }
}
