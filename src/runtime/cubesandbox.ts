import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Sandbox } from 'e2b'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { BusinessTemplates } from '../agent/templates.js'
import type { SecretBox } from '../auth/seal.js'
import type { CubeConfig } from '../config.js'
import type { ModelProxy } from '../proxy/model-proxy.js'
import { CubeApiClient } from './cube-api.js'
import { envdRelay, initEnvdAccess } from './cube-relay.js'
import { DSH_HOME, EnvdControl, GUEST_USER, WORK_DIR } from './envd-control.js'
import { StandbySandboxPool } from './standby-pool.js'
import type { RunningSandboxRoute, SandboxCreateOptions, SandboxHandle, SandboxRuntime } from './types.js'

export { envdRelay, initEnvdAccess } from './cube-relay.js'
export { CubeApiClient } from './cube-api.js'
export { StandbySandboxPool } from './standby-pool.js'

/**
 * CubeSandbox runtime adapter: orchestrates VM allocation, standby checkout,
 * stateless direct-route resolution, on-demand envd attachment, pause/connect, and reconciliation.
 * Reads and persists VM credentials exclusively via the unified `sandboxes` table.
 */
export class CubeSandboxRuntime implements SandboxRuntime {
  readonly provider = 'cubesandbox'
  readonly control: EnvdControl
  readonly api: CubeApiClient
  private readonly standbyPool: StandbySandboxPool
  private readonly active = new WeakMap<SandboxHandle, { box: Sandbox; close: () => void }>()

  constructor(
    private cfg: CubeConfig,
    private ttlMs: number,
    private guestDir: string,
    private proxy?: ModelProxy,
    private sandboxes?: Sandboxes,
    private sealBox?: Pick<SecretBox, 'seal' | 'open'>,
    private templates?: BusinessTemplates,
    standbySize = 1,
  ) {
    this.control = new EnvdControl()
    this.api = new CubeApiClient(cfg)
    this.standbyPool = new StandbySandboxPool({
      allocateAndPrime: () => this.allocateAndPrimeStandby(),
      extend: (h) => this.tryExtend(h),
      forget: (h) => { this.detach(h); return Promise.resolve() },
      destroy: (h) => this.destroy(h),
      detach: (h) => this.detach(h),
    }, ttlMs, standbySize)
  }

  startStandby(): void { this.standbyPool.start() }
  stopStandby(): Promise<void> { return this.standbyPool.stop() }
  standbyStats() { return this.standbyPool.stats() }

  private guestEnv(handle?: SandboxHandle, secret?: string): Record<string, string> {
    if (this.cfg.pluginMode) return {}
    const proxyEnv = handle && this.proxy && this.cfg.modelProxyUrl
      ? this.modelEnv(handle, this.cfg.modelProxyUrl, secret) : {}
    return { RES_OPTIONS: 'attempts:0', ...proxyEnv }
  }

  userSandbox(handle: SandboxHandle): Sandbox {
    const instance = this.active.get(handle)
    if (!instance) throw Error('Missing CubeSandbox handle')
    return instance.box
  }

  private async allocateAndPrimeStandby(): Promise<SandboxHandle> {
    const h = await this.allocate('')
    try {
      const { box } = this.active.get(h)!
      this.control.attach(h, box, { ...this.guestEnv(), HOME: '/tmp/ares-prime', DSH_HOME: '/tmp/ares-prime/.dsh' })
      await this.control.startDshAndWait(h)
      await this.control.stopDsh(h)
      this.control.detach(h)
      return h
    } catch (error) {
      await this.destroy(h)
      throw error
    }
  }

  private async allocate(user: string, template?: string, ttlMs = this.ttlMs, onAllocated?: SandboxCreateOptions['onAllocated']): Promise<SandboxHandle> {
    template ??= await this.templateFor(user)
    const relay = await envdRelay(this.cfg.proxyUrl)
    let box: Sandbox | undefined
    try {
      box = await Sandbox.create(template, {
        apiUrl: this.cfg.apiUrl,
        apiKey: this.cfg.apiKey,
        sandboxUrl: relay.sandboxUrl,
        domain: this.cfg.domain ?? 'sandbox.ares.test',
        timeoutMs: ttlMs,
        allowInternetAccess: false,
        network: {
          allowPublicTraffic: false,
          ...(this.cfg.allowOut?.length ? { allowOut: this.cfg.allowOut } : {}),
        },
        requestTimeoutMs: 60_000,
        httpVersion: '1.1',
        retries: 0,
      })
      if (!/^[\w-]+$/.test(box.sandboxId)) throw Error('Invalid CubeSandbox ID')
      await onAllocated?.(box.sandboxId)
      if (!box.trafficAccessToken) {
        throw new Error('Missing protected CubeSandbox endpoint')
      }
      const envdToken = randomBytes(32).toString('hex')
      await initEnvdAccess(this.cfg.proxyUrl, box.sandboxId, box.trafficAccessToken, envdToken)
      relay.attach(box, envdToken)
      const createdAt = Date.now()
      const handle: SandboxHandle = {
        id: box.sandboxId,
        user,
        provider: this.provider,
        cubeSandboxId: box.sandboxId,
        envdToken,
        serviceUrl: this.cfg.proxyUrl,
        serviceToken: box.trafficAccessToken,
        workDir: WORK_DIR,
        dshHome: DSH_HOME,
        createdAt,
        renewedAt: createdAt,
        meta: { cubeTemplate: template },
      }
      this.active.set(handle, { box, close: relay.close })
      return handle
    } catch (err) {
      relay.close()
      await box?.kill({ requestTimeoutMs: 10_000 }).catch(() => {})
      throw err
    }
  }

  async create(user: string, options: SandboxCreateOptions): Promise<SandboxHandle> {
    const started = Date.now()
    const template = options.template ?? await this.templateFor(user)
    const spare = await this.standbyPool.checkout(template, options.ttlMs)
    const handle = spare ?? await this.allocate(user, template, options.ttlMs, options.onAllocated)
    handle.ttlMs = options.ttlMs
    handle.user = user
    if (options.sandboxId) handle.sandboxId = options.sandboxId
    if (options.profileCode) handle.profileCode = options.profileCode
    if (options.profilePersist !== undefined) handle.profilePersist = options.profilePersist
    const allocated = Date.now()
    handle.startupMs = { [spare ? 'standby' : 'create']: allocated - started }
    const { box, close } = this.active.get(handle)!
    try {
      if (spare) await options.onAllocated?.(spare.id)
      if (options.ttlMs !== undefined) {
        const info = await box.getInfo({ requestTimeoutMs: 5_000 })
        if (info.sandboxId !== handle.cubeSandboxId || !info.templateId) throw Error('Unconfirmed CubeSandbox template')
        handle.meta = { cubeTemplate: info.templateId }
      }
      const envs = this.guestEnv(handle, handle.envdToken)
      if (envs.MINIMAX_CN_BASE_URL) {
        const patch = readFileSync(join(this.guestDir, 'web.patch.yml'), 'utf8')
          .replace('provider: deepseek-official', 'provider: minimax-cn')
          .replace('model: deepseek-v4-flash', 'model: MiniMax-M4')
        await box.files.write('/tmp/ares-web.patch.yml', patch, { user: GUEST_USER })
      }
      if (envs.MINIMAX_CN_BASE_URL || envs.DEEPSEEK_BASE_URL) handle.startupMs.configure = Date.now() - allocated
      this.control.attach(handle, box, envs)
      this.active.set(handle, { box, close })
      return handle
    } catch (err) {
      this.proxy?.revokeSandbox(handle.id)
      await this.destroy(handle).catch(() => this.detach(handle))
      throw err
    }
  }

  private modelEnv(handle: SandboxHandle, baseUrl: string, secret?: string): Record<string, string> {
    const providers = this.proxy!.listProviders()
    const token = this.proxy!.issueToken(handle.user, handle.id, secret)
    const envs: Record<string, string> = {}
    if (providers.includes('deepseek')) {
      envs.DEEPSEEK_BASE_URL = baseUrl + '/p/deepseek'
      envs.DEEPSEEK_API_KEY = token
    }
    if (providers.includes('minimax-cn')) {
      envs.MINIMAX_CN_BASE_URL = baseUrl + '/p/minimax-cn'
      envs.MINIMAX_CN_API_KEY = token
    }
    return envs
  }

  private async templateFor(user: string): Promise<string> {
    return this.templates ? this.templates.forAccount(user) : this.cfg.template
  }

  private openCredentials(row: SandboxRecord): { cubeId: string; dshPid: number; launchPath: string; traffic: string; envd: string } | null {
    if (!this.sealBox || !row.cubeSandboxId || row.dshPid == null || !row.launchPath || !row.trafficTokenEnc || !row.envdTokenEnc) {
      return null
    }
    try {
      const traffic = this.sealBox.open(row.trafficTokenEnc, 'traffic:' + row.sandboxId + ':' + row.cubeSandboxId)
      const envd = this.sealBox.open(row.envdTokenEnc, 'envd:' + row.cubeSandboxId)
      return { cubeId: row.cubeSandboxId, dshPid: row.dshPid, launchPath: row.launchPath, traffic, envd }
    } catch {
      return null
    }
  }

  private buildHandle(row: SandboxRecord, traffic: string, envdToken?: string): SandboxHandle {
    const cubeId = row.cubeSandboxId!
    return {
      id: cubeId,
      user: row.ownerSub,
      ...(row.sandboxId !== row.ownerSub ? { sandboxId: row.sandboxId } : {}),
      profileCode: row.profileCode,
      provider: this.provider,
      cubeSandboxId: cubeId,
      ...(envdToken ? { envdToken } : {}),
      serviceUrl: this.cfg.proxyUrl,
      serviceToken: traffic,
      workDir: WORK_DIR,
      dshHome: DSH_HOME,
      createdAt: row.vmCreatedAt ?? row.createdAt,
      renewedAt: Date.now(),
      meta: { cubeTemplate: row.templateId ?? this.cfg.template },
    }
  }

  resolveRunning(row: SandboxRecord): RunningSandboxRoute | null {
    if (!this.sealBox || !row.cubeSandboxId || row.dshPid == null || !row.launchPath || !row.trafficTokenEnc) {
      return null
    }
    let traffic: string
    try {
      traffic = this.sealBox.open(row.trafficTokenEnc, 'traffic:' + row.sandboxId + ':' + row.cubeSandboxId)
    } catch {
      return null
    }
    return {
      handle: this.buildHandle(row, traffic),
      launchPath: row.launchPath,
      dshPid: row.dshPid,
    }
  }

  async attachRunning(row: SandboxRecord): Promise<SandboxHandle | null> {
    const creds = this.openCredentials(row)
    if (!creds) return null
    const relay = await envdRelay(this.cfg.proxyUrl)
    try {
      relay.attach({ sandboxId: creds.cubeId, trafficAccessToken: creds.traffic }, creds.envd)
      const box = new Sandbox({
        sandboxId: creds.cubeId, apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey,
        sandboxUrl: relay.sandboxUrl, domain: this.cfg.domain ?? 'sandbox.ares.test',
        envdVersion: '0.2.10', trafficAccessToken: creds.traffic,
        httpVersion: '1.1', retries: 0, requestTimeoutMs: 60_000,
      })
      const handle = this.buildHandle(row, creds.traffic, creds.envd)
      const envs = this.guestEnv(handle, creds.envd)
      this.control.attachExisting(handle, box, creds.dshPid, creds.launchPath, envs)
      this.active.set(handle, { box, close: relay.close })
      return handle
    } catch (error) {
      relay.close()
      throw error
    }
  }

  extendById(cubeSandboxId: string, ttlMs: number): Promise<boolean> {
    return this.api.extendTimeout(cubeSandboxId, ttlMs)
  }

  async rejoin(row: SandboxRecord, rollback?: (handle: SandboxHandle) => Promise<void>): Promise<SandboxHandle | null> {
    const creds = this.openCredentials(row)
    if (!creds) {
      if (row.cubeSandboxId && await this.api.getStatus(row.cubeSandboxId) !== 404) {
        throw Error('CubeSandbox credentials unavailable')
      }
      return null
    }
    const handle = this.buildHandle(row, creds.traffic, creds.envd)
    const relay = await envdRelay(this.cfg.proxyUrl)
    const start = Date.now()
    try {
      let box: Sandbox
      try {
        box = await Sandbox.connect(creds.cubeId, {
          apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey, sandboxUrl: relay.sandboxUrl,
          domain: this.cfg.domain ?? 'sandbox.ares.test', timeoutMs: this.ttlMs,
          requestTimeoutMs: 60_000, httpVersion: '1.1', retries: 0,
        })
      } catch (error) {
        const state = await this.api.probeState(creds.cubeId)
        if (state === 'missing') {
          relay.close()
          return null
        }
        // If Cube may already have resumed the VM, keep quota reserved until reconciled.
        if (state !== 'paused') await rollback?.(handle)
        throw error
      }
      if (box.sandboxId !== creds.cubeId) throw Error('Wrong CubeSandbox returned by connect')
      this.active.set(handle, { box, close: relay.close })
      relay.attach({ sandboxId: creds.cubeId, trafficAccessToken: creds.traffic }, creds.envd)
      const envs = this.guestEnv(handle, creds.envd)
      await this.control.rejoin(handle, box, creds.dshPid, creds.launchPath, envs)
      handle.startupMs = { connect: Date.now() - start }
      return handle
    } catch (error) {
      if (this.active.has(handle)) {
        try { await rollback?.(handle) } finally { this.detach(handle) }
      } else relay.close()
      throw error
    }
  }

  probeState(cubeSandboxId: string): Promise<'missing' | 'paused' | 'running' | 'unknown'> {
    return this.api.probeState(cubeSandboxId)
  }

  async reconcile(): Promise<{ lost: Set<string>; running: Map<string, string> }> {
    const lost = new Set<string>()
    const running = new Map<string, string>()
    if (!this.sandboxes) return { lost, running }
    const bindings = await this.sandboxes.listActiveBindings()
    if (!bindings.length) return { lost, running }
    const states = await this.api.listSandboxes()
    const uncertain: string[] = []
    for (const { sandboxId, cubeSandboxId: id } of bindings) {
      const state = states.get(id)
      if (state === 'running') running.set(sandboxId, id)
      else if (state !== 'paused' && state !== 'pausing') uncertain.push(id)
    }
    // Limit secondary probes during node outages. A partial inventory alone cannot prove a loss.
    const batchSize = 8
    for (let i = 0; i < uncertain.length; i += batchSize) {
      await Promise.all(uncertain.slice(i, i + batchSize).map(async id => {
        if (await this.probeState(id) !== 'missing') return
        this.standbyPool.dropLost(id)
        lost.add(id)
      }))
    }
    return { lost, running }
  }

  async discardPaused(row: SandboxRecord): Promise<void> {
    if (!row.cubeSandboxId) throw Error('CubeSandbox pause record unavailable')
    await this.api.deleteConfirmedPause(row.cubeSandboxId)
  }

  async pause(handle: SandboxHandle): Promise<boolean> {
    const instance = this.active.get(handle)
    if (instance) {
      await instance.box.pause({ requestTimeoutMs: 60_000 }).catch(() => false)
      return this.api.waitPauseConfirmed(instance.box.sandboxId)
    }
    if (!handle.cubeSandboxId) throw Error('Missing CubeSandbox handle')
    await this.api.pauseSandbox(handle.cubeSandboxId).catch(() => false)
    return this.api.waitPauseConfirmed(handle.cubeSandboxId)
  }

  async connect(handle: SandboxHandle): Promise<Record<string, number> | null> {
    const instance = this.active.get(handle)
    if (!instance) throw Error('Missing CubeSandbox handle')
    const start = Date.now()
    try {
      await instance.box.connect({ timeoutMs: handle.ttlMs ?? this.ttlMs, requestTimeoutMs: 60_000 })
    } catch (error) {
      const state = await this.api.probeState(instance.box.sandboxId)
      if (state === 'missing') {
        this.detach(handle)
        return null
      }
      if (state !== 'paused') {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { resumeUnconfirmed: true })
      }
      throw error
    }
    handle.renewedAt = Date.now()
    return { connect: handle.renewedAt - start }
  }

  detach(handle: SandboxHandle): void {
    const instance = this.active.get(handle)
    instance?.close()
    this.active.delete(handle)
    this.control.detach(handle)
  }

  async extend(handle: SandboxHandle): Promise<boolean> {
    const alive = await this.tryExtend(handle)
    if (!alive && handle.cubeSandboxId) this.detach(handle)
    return alive
  }

  private async tryExtend(handle: SandboxHandle): Promise<boolean> {
    const instance = this.active.get(handle)
    if (!instance) {
      if (!handle.cubeSandboxId) return false
      const alive = await this.extendById(handle.cubeSandboxId, handle.ttlMs ?? this.ttlMs)
      if (alive) {
        handle.renewedAt = Date.now()
        return true
      }
      return false
    }
    try {
      await instance.box.setTimeout(handle.ttlMs ?? this.ttlMs, { requestTimeoutMs: 8_000 })
      handle.renewedAt = Date.now()
      return true
    } catch (err) {
      if (await this.api.getStatus(instance.box.sandboxId) !== 404) throw err
      return false
    }
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const instance = this.active.get(handle)
    if (instance) {
      await instance.box.kill({ requestTimeoutMs: 20_000 }).catch(() => {})
      await this.api.confirmDeletion(instance.box.sandboxId)
      this.detach(handle)
      return
    }
    if (!handle.cubeSandboxId) return
    await this.destroyById(handle.cubeSandboxId)
    this.detach(handle)
  }

  async destroyById(id: string): Promise<void> {
    await this.api.requestSandbox(id, 'DELETE').then(r => r.body?.cancel()).catch(() => {})
    await this.api.confirmDeletion(id)
  }
}
