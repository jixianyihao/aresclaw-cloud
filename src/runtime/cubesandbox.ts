import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Sandbox } from 'e2b'
import type { SandboxKeys } from '../agent/db.js'
import type { UserManifest } from '../storage/types.js'
import type { ResumeRecord, ResumeStore } from './resume-store.js'
import type { BusinessTemplates } from '../agent/templates.js'
import type { CubeConfig } from '../config.js'
import type { ModelProxy } from '../proxy/model-proxy.js'
import { CubeApiClient } from './cube-api.js'
import { envdRelay, initEnvdAccess } from './cube-relay.js'
import { EnvdControl } from './envd-control.js'
import { StandbySandboxPool } from './standby-pool.js'
import type { RunningSandboxRoute, SandboxCreateOptions, SandboxHandle, SandboxRuntime } from './types.js'

export { envdRelay, initEnvdAccess } from './cube-relay.js'
export { CubeApiClient } from './cube-api.js'
export { StandbySandboxPool } from './standby-pool.js'

/**
 * CubeSandbox runtime adapter: orchestrates VM allocation, standby checkout,
 * stateless direct-route resolution, on-demand envd attachment, pause/connect, and reconciliation.
 * Delegates CubeAPI HTTP calls to `CubeApiClient`, envd tunneling to `envdRelay`,
 * and warm VM pooling to `StandbySandboxPool`.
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
    private keys?: SandboxKeys,
    private resumeStore?: ResumeStore,
    private templates?: BusinessTemplates,
    maxArchiveBytes?: number,
    standbySize = 1,
  ) {
    this.control = new EnvdControl(guestDir, maxArchiveBytes)
    this.api = new CubeApiClient(cfg)
    this.standbyPool = new StandbySandboxPool({
      allocateAndPrime: () => this.allocateAndPrimeStandby(),
      extend: (h) => this.tryExtend(h),
      forget: (h) => this.forget(h),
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
      this.control.attach(h, box, { ...this.guestEnv(), HOME: '/tmp/ares-prime', DSH_HOME: '/tmp/ares-prime/dsh' })
      await this.control.startDshAndWait(h)
      await this.control.stopDsh(h)
      this.control.detach(h)
      return h
    } catch (error) {
      await this.destroy(h)
      throw error
    }
  }

  private async allocate(user: string, template?: string, ttlMs = this.ttlMs, sandboxId = user): Promise<SandboxHandle> {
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
      if (!box.trafficAccessToken || !/^[\w-]+$/.test(box.sandboxId)) {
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
        serviceUrl: this.cfg.proxyUrl,
        serviceToken: box.trafficAccessToken,
        workDir: '/workspace/project',
        dshHome: '/home/user/.dsh-cloud',
        createdAt,
        renewedAt: createdAt,
        meta: { cubeTemplate: template },
      }
      await this.keys?.record({
        sandboxId,
        account: user || '_standby',
        provider: this.provider,
        cubeSandboxId: box.sandboxId,
        envdToken,
      })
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
    const handle = spare ?? await this.allocate(user, template, options.ttlMs, options.sandboxId)
    handle.ttlMs = options.ttlMs
    handle.user = user
    if (options.sandboxId) handle.sandboxId = options.sandboxId
    if (options.profileCode) handle.profileCode = options.profileCode
    if (options.profilePersist !== undefined) handle.profilePersist = options.profilePersist
    if (spare) {
      await this.keys?.assign(handle.id, user, options.sandboxId).catch(async (err) => {
        await this.destroy(handle).catch(() => {})
        throw err
      })
    }
    const allocated = Date.now()
    handle.startupMs = { [spare ? 'standby' : 'create']: allocated - started }
    const { box, close } = this.active.get(handle)!
    try {
      if (options.ttlMs !== undefined) {
        const info = await box.getInfo({ requestTimeoutMs: 5_000 })
        if (info.sandboxId !== handle.cubeSandboxId || !info.templateId) throw Error('Unconfirmed CubeSandbox template')
        handle.meta = { cubeTemplate: info.templateId }
      }
      let secret: string | undefined
      if (this.cfg.modelProxyUrl && this.proxy && this.keys && !this.cfg.pluginMode) {
        // Batch VMs have instance credentials even though they never resume.
        const key = await this.keys.getActive(handle.id)
        if (!key?.envd_token || key.account !== user) throw Error('Missing CubeSandbox relay binding')
        secret = key.envd_token
      }
      const envs = this.guestEnv(handle, secret)
      if (envs.MINIMAX_CN_BASE_URL) {
        const patch = readFileSync(join(this.guestDir, 'web.patch.yml'), 'utf8')
          .replace('provider: deepseek-official', 'provider: minimax-cn')
          .replace('model: deepseek-v4-flash', 'model: MiniMax-M4')
        await box.files.write('/tmp/ares-web.patch.yml', patch, { user: 'user' })
      }
      if (envs.MINIMAX_CN_BASE_URL || envs.DEEPSEEK_BASE_URL) handle.startupMs.configure = Date.now() - allocated
      this.control.attach(handle, box, envs)
      this.active.set(handle, { box, close })
      return handle
    } catch (err) {
      this.proxy?.revokeSandbox(handle.id)
      await this.destroy(handle).catch(() => {})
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

  private async attachment(handle: SandboxHandle) {
    const { dshPid, launchPath } = await this.control.dshLaunch(handle)
    if (!handle.cubeSandboxId) throw Error('Missing CubeSandbox ID')
    return {
      cubeId: handle.cubeSandboxId, traffic: handle.serviceToken, createdAt: handle.createdAt,
      template: String(handle.meta?.cubeTemplate ?? this.cfg.template), dshPid, launchPath,
    }
  }

  private buildHandle(bindingKey: string, record: ResumeRecord, ownerSub?: string): SandboxHandle {
    const user = ownerSub ?? bindingKey
    return {
      id: record.id,
      user,
      ...(bindingKey !== user ? { sandboxId: bindingKey } : {}),
      provider: this.provider,
      cubeSandboxId: record.cubeId,
      serviceUrl: this.cfg.proxyUrl,
      serviceToken: record.traffic,
      workDir: '/workspace/project',
      dshHome: '/home/user/.dsh-cloud',
      createdAt: record.createdAt,
      renewedAt: Date.now(),
      meta: { cubeTemplate: record.template },
    }
  }

  private async verifyRecordKey(bindingKey: string, record: ResumeRecord, ownerSub?: string) {
    if (!this.keys || !this.resumeStore) throw Error('Incompatible CubeSandbox resume mode')
    const user = ownerSub ?? bindingKey
    const key = await this.keys.getActive(record.id)
    if (!key || key.sandbox_id !== bindingKey || (key.account !== user && key.account !== bindingKey) || key.provider !== this.provider ||
        key.cube_sandbox_id !== record.cubeId || !key.envd_token) {
      throw Error('CubeSandbox credentials unavailable')
    }
    return { user, key }
  }

  async saveRunning(handle: SandboxHandle, pausedRevision?: number): Promise<boolean> {
    if (!this.resumeStore || !this.keys) return false
    await this.resumeStore.saveRunning(handle.sandboxId ?? handle.user, handle.id, await this.attachment(handle), pausedRevision)
    return true
  }

  async savePaused(handle: SandboxHandle, revision: number): Promise<boolean> {
    if (!this.resumeStore || !this.keys) return false
    await this.resumeStore.save(handle.sandboxId ?? handle.user, handle.id, revision, await this.attachment(handle))
    return true
  }

  async resolveRunning(bindingKey: string, ownerSub?: string): Promise<RunningSandboxRoute | null> {
    const record = await this.resumeStore?.loadRunning(bindingKey)
    if (!record) return null
    return { handle: this.buildHandle(bindingKey, record, ownerSub), launchPath: record.launchPath, dshPid: record.dshPid }
  }

  async attachRunning(bindingKey: string, expectedId?: string, ownerSub?: string): Promise<SandboxHandle | null> {
    const record = await this.resumeStore?.loadRunning(bindingKey)
    if (!record || (expectedId && record.id !== expectedId)) return null
    const { user, key } = await this.verifyRecordKey(bindingKey, record, ownerSub)
    const relay = await envdRelay(this.cfg.proxyUrl)
    try {
      relay.attach({ sandboxId: record.cubeId, trafficAccessToken: record.traffic }, key.envd_token)
      const box = new Sandbox({
        sandboxId: record.cubeId, apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey,
        sandboxUrl: relay.sandboxUrl, domain: this.cfg.domain ?? 'sandbox.ares.test',
        envdVersion: '0.2.10', trafficAccessToken: record.traffic,
        httpVersion: '1.1', retries: 0, requestTimeoutMs: 60_000,
      })
      const handle = this.buildHandle(bindingKey, record, user)
      const envs = this.guestEnv(handle, key.envd_token)
      this.control.attachExisting(handle, box, record.dshPid, record.launchPath, envs)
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

  async recoverRunning(bindingKey: string, expectedId?: string, ownerSub?: string) {
    const record = await this.resumeStore?.loadRunning(bindingKey)
    if (!record || (expectedId && record.id !== expectedId)) return null
    return this.rejoin(bindingKey, record, ownerSub)
  }

  async recoverPaused(bindingKey: string, manifest: UserManifest | null, ownerSub?: string,
    rollback?: (handle: SandboxHandle) => Promise<void>) {
    if (!this.resumeStore) return null
    const record = await this.resumeStore.load(bindingKey, manifest, ownerSub)
    if (record) return this.rejoin(bindingKey, record, ownerSub, rollback)
    const user = ownerSub ?? bindingKey
    if (!this.keys) throw Error('Incompatible CubeSandbox resume mode')
    for (const binding of await this.keys.activeCubeBindings(user, bindingKey)) {
      if (await this.api.getStatus(binding.cube_sandbox_id) !== 404) {
        throw Error('CubeSandbox resume credentials unavailable')
      }
      await this.keys.revoke(binding.cube_sandbox_id)
    }
    return null
  }

  private async rejoin(bindingKey: string, record: ResumeRecord, ownerSub?: string,
    rollback?: (handle: SandboxHandle) => Promise<void>): Promise<SandboxHandle | null> {
    const { user, key } = await this.verifyRecordKey(bindingKey, record, ownerSub)
    const handle = this.buildHandle(bindingKey, record, user)
    const relay = await envdRelay(this.cfg.proxyUrl)
    const start = Date.now()
    try {
      let box: Sandbox
      try {
        box = await Sandbox.connect(record.cubeId, {
          apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey, sandboxUrl: relay.sandboxUrl,
          domain: this.cfg.domain ?? 'sandbox.ares.test', timeoutMs: this.ttlMs,
          requestTimeoutMs: 60_000, httpVersion: '1.1', retries: 0,
        })
      } catch (error) {
        const state = await this.api.probeState(record.cubeId)
        if (state === 'missing') {
          await this.resumeStore!.clear(bindingKey, record.id)
          await this.keys!.revoke(record.id)
          relay.close()
          return null
        }
        // If Cube may already have resumed the VM, keep quota reserved until reconciled.
        if (state !== 'paused') await rollback?.(handle)
        throw error
      }
      if (box.sandboxId !== record.cubeId) throw Error('Wrong CubeSandbox returned by connect')
      this.active.set(handle, { box, close: relay.close })
      relay.attach({ sandboxId: record.cubeId, trafficAccessToken: record.traffic }, key.envd_token)
      const envs = this.guestEnv(handle, key.envd_token)
      await this.control.rejoin(handle, box, record.dshPid, record.launchPath, envs)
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
    if (!this.keys) return { lost, running }
    const bindings = await this.keys.activeCubeBindings()
    if (!bindings.length) return { lost, running }
    const states = await this.api.listSandboxes()
    for (const binding of bindings) {
      const { sandbox_id: sandboxId, cube_sandbox_id: id } = binding
      const state = states.get(id)
      if (state === 'running' && this.resumeStore && sandboxId && !sandboxId.startsWith('_')) running.set(sandboxId, id)
      if (state === 'running' || state === 'paused' || state === 'pausing') continue
      if (await this.api.getStatus(id).catch(() => 0) !== 404) continue
      await this.resumeStore?.clear(sandboxId, id)
      await this.keys.revoke(id)
      this.standbyPool.dropLost(id)
      lost.add(id)
    }
    return { lost, running }
  }

  async discardPaused(bindingKey: string, manifest: UserManifest, requireRecord = false, ownerSub = bindingKey): Promise<void> {
    const record = await this.resumeStore?.load(bindingKey, manifest, ownerSub)
    if (!record || !this.resumeStore || !this.keys) {
      if (requireRecord) throw Error('CubeSandbox pause record unavailable')
      return
    }
    await this.api.deleteConfirmedPause(record.cubeId)
    await this.resumeStore.clear(bindingKey, record.id)
    await this.keys.revoke(record.id)
  }

  async pause(handle: SandboxHandle): Promise<boolean> {
    const instance = this.active.get(handle)
    if (instance) {
      await instance.box.pause({ requestTimeoutMs: 60_000 }).catch(() => false)
      return this.api.waitPauseConfirmed(instance.box.sandboxId)
    }
    if (!handle.cubeSandboxId) throw Error('Missing CubeSandbox handle')
    // Support pause rollback when connect/rejoin failed before this.active was registered.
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
        await this.forget(handle)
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

  private async forget(handle: SandboxHandle): Promise<void> {
    await this.resumeStore?.clear(handle.sandboxId ?? handle.user, handle.id)
    await this.keys?.revoke(handle.id)
    this.detach(handle)
  }

  async extend(handle: SandboxHandle): Promise<boolean> {
    const alive = await this.tryExtend(handle)
    if (!alive && handle.cubeSandboxId) await this.forget(handle)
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
      await this.forget(handle)
      return
    }
    if (!handle.cubeSandboxId) return
    await this.api.requestSandbox(handle.cubeSandboxId, 'DELETE').then((r) => r.body?.cancel()).catch(() => {})
    await this.api.confirmDeletion(handle.cubeSandboxId)
    await this.forget(handle)
  }
}
