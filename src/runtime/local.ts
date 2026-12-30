import { BridgeClient } from './bridge-client.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { SandboxCreateOptions, SandboxHandle, SandboxRuntime } from './types.js'

interface LocalInstance {
  child: ChildProcess
  alive: boolean
}

export interface LocalRuntimeConfig {
  dataDir: string
  nodeBin: string
  dshBin: string
  guestDir: string
  modelProxyUrl?: string
  minimaxProxyUrl?: string
  modelProxyTokenProvider?: (user: string, sandboxId: string) => string
}

/**
 * Local laptop development runtime: runs `dsh web` behind `guest/bridge.mjs` with
 * persistent per-sandbox directories under `dataDir/sandboxes/<sandboxId>/`.
 */
export class LocalRuntime implements SandboxRuntime {
  readonly control = new BridgeClient()
  readonly provider = 'local' as const
  private readonly instances = new Map<string, LocalInstance>()

  constructor(private readonly cfg: LocalRuntimeConfig) {}

  private sandboxRoot(sandboxId: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(sandboxId)) {
      throw new Error(`Invalid sandboxId for local sandbox: ${sandboxId}`)
    }
    return path.join(this.cfg.dataDir, 'sandboxes', sandboxId)
  }

  async create(user: string, options: SandboxCreateOptions): Promise<SandboxHandle> {
    const id = `local-${randomBytes(6).toString('hex')}`
    const sandboxId = options.sandboxId ?? user
    const serviceToken = randomBytes(32).toString('hex')
    const rootDir = this.sandboxRoot(sandboxId)
    const workDir = options.workDir ?? path.join(rootDir, 'home', 'workspace')
    const dshHome = options.dshHome ?? path.join(rootDir, 'home', '.dsh')

    await fs.mkdir(workDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(dshHome, { recursive: true, mode: 0o700 })

    const bridgeScript = path.join(this.cfg.guestDir, 'bridge.mjs')
    const patchPath = path.join(this.cfg.guestDir, 'web.patch.yml')
    const modelBaseUrl = options.modelProxyUrl ?? this.cfg.modelProxyUrl
    const minimaxBaseUrl = options.minimaxProxyUrl ?? this.cfg.minimaxProxyUrl
    const needsProxyToken = Boolean(modelBaseUrl || minimaxBaseUrl)
    const modelApiKey =
      options.modelProxyToken ??
      (needsProxyToken && this.cfg.modelProxyTokenProvider
        ? this.cfg.modelProxyTokenProvider(user, id)
        : undefined)

    const env: NodeJS.ProcessEnv = {
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATHEXT: process.env.PATHEXT }),
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG || 'C.UTF-8',
      TMPDIR: process.env.TMPDIR || '/tmp',
      ARES_BRIDGE_TOKEN: serviceToken,
      ARES_BRIDGE_HOST: '127.0.0.1',
      ARES_BRIDGE_PORT: '0',
      ARES_DSH_PORT: '0',
      ARES_WORK_DIR: workDir,
      ARES_DSH_HOME: dshHome,
      ARES_DSH_BIN: this.cfg.dshBin,
      ARES_NODE_BIN: this.cfg.nodeBin,
      ARES_PATCH_PATH: patchPath,
      ARES_DEFER_START: options.deferStart ? '1' : '0',
    }
    if (modelBaseUrl) {
      env.ARES_MODEL_BASE_URL = modelBaseUrl
      if (modelApiKey) env.ARES_MODEL_API_KEY = modelApiKey
    }
    if (minimaxBaseUrl) {
      env.ARES_MINIMAX_BASE_URL = minimaxBaseUrl
      if (modelApiKey) env.ARES_MINIMAX_API_KEY = modelApiKey
    }

    const child = spawn(this.cfg.nodeBin, [bridgeScript], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const rec: LocalInstance = { child, alive: true }
    this.instances.set(id, rec)

    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-1500) })
    child.once('exit', () => { rec.alive = false })

    const readyPayload = await new Promise<{ port: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`Local bridge startup timed out: ${stderrTail}`))
      }, 20_000)

      child.once('error', (err) => { clearTimeout(timer); rec.alive = false; this.instances.delete(id); reject(err) })
      child.once('exit', (code) => {
        clearTimeout(timer); rec.alive = false; this.instances.delete(id)
        reject(new Error(`Local bridge exited early (${code}): ${stderrTail}`))
      })
      if (!child.stdout) { clearTimeout(timer); reject(new Error('Missing bridge stdout')); return }
      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (!line.startsWith('BRIDGE_READY ')) return
        clearTimeout(timer)
        try { resolve(JSON.parse(line.slice('BRIDGE_READY '.length)) as { port: number }) } catch (err) { reject(err) }
      })
    })

    const now = Date.now()
    return {
      id, user, sandboxId, provider: 'local',
      serviceUrl: `http://127.0.0.1:${readyPayload.port}`,
      serviceToken, workDir, dshHome, createdAt: now, renewedAt: now,
    }
  }

  async extend(handle: SandboxHandle): Promise<boolean> {
    const alive = await this.isAlive(handle)
    if (alive) handle.renewedAt = Date.now()
    return alive
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const rec = this.instances.get(handle.id)
    this.instances.delete(handle.id)
    if (rec && rec.child.exitCode === null && rec.child.signalCode === null) {
      const exited = new Promise<void>((resolve) => { rec.child.once('exit', () => resolve()) })
      try { rec.child.kill('SIGTERM') } catch {}
      const timer = setTimeout(() => {
        if (rec.child.exitCode === null && rec.child.signalCode === null) {
          try { rec.child.kill('SIGKILL') } catch {}
        }
      }, 10_000)
      timer.unref()
      await exited
      clearTimeout(timer)
    }
  }

  async isAlive(handle: SandboxHandle): Promise<boolean> {
    const rec = this.instances.get(handle.id)
    return Boolean(rec && rec.alive && rec.child.exitCode === null && rec.child.signalCode === null)
  }
}
