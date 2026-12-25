import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { Sandbox } from 'e2b'
import type { SandboxKeys } from '../agent/db.js'
import type { UserManifest } from '../storage/types.js'
import type { ResumeRecord, ResumeStore } from './resume-store.js'
import type { BusinessTemplates } from '../agent/templates.js'
import type { CubeConfig } from '../config.js'
import type { ModelProxy } from '../proxy/model-proxy.js'
import { startCubeModel } from './cube-model.js'
import { EnvdControl } from './envd-control.js'
import { listCubeSandboxes } from './cube-inventory.js'
import type { SandboxCreateOptions, SandboxHandle, SandboxRuntime } from './types.js'

/** Lock guest envd immediately after VM boot so local processes cannot call localhost:49983 unauthenticated as root. */
export async function initEnvdAccess(
  proxyUrl: string,
  sandboxId: string,
  trafficAccessToken: string,
  accessToken: string,
  defaultWorkdir = '/workspace/project',
): Promise<void> {
  if (!accessToken || /["\\]/.test(accessToken)) throw new Error('Invalid envd access token')
  const url = proxyUrl.replace(/\/+$/, '') + '/init'
  const body = JSON.stringify({ accessToken, defaultUser: 'user', defaultWorkdir })
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'e2b-sandbox-id': sandboxId,
          'e2b-sandbox-port': '49983',
          'e2b-traffic-access-token': trafficAccessToken,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel()
      if (response.status === 204) return
      lastError = new Error(`CubeSandbox envd /init failed: HTTP ${response.status}`)
      if (response.status !== 502 && response.status !== 503 && response.status !== 504) {
        throw lastError
      }
    } catch (err) {
      if (err === lastError) throw err
      lastError = err
    }
    if (attempt < 4) await delay(200 * (attempt + 1))
  }
  throw lastError instanceof Error ? lastError : new Error('CubeSandbox envd /init failed')
}

// The SDK needs its envd URL before create returns CubeProxy's traffic token.
// Keep this listener private to the gateway. Always inject the per-sandbox envd token and non-root user.
export async function envdRelay(proxy: string) {
  let box: Pick<Sandbox, 'sandboxId' | 'trafficAccessToken'> | undefined
  let accessToken = ''
  const transport = proxy.startsWith('https:') ? https : http
  const server = http.createServer((req, res) => {
    if (!box?.trafficAccessToken || !accessToken || !req.url?.startsWith('/') || req.headers.host !== host) {
      res.writeHead(400).end()
      return
    }
    const parsed = new URL('http://localhost' + req.url)
    if (parsed.pathname === '/init') {
      res.writeHead(403).end()
      return
    }
    const users = parsed.searchParams.getAll('username')
    if (users.some(name => name !== 'user')) {
      res.writeHead(403).end()
      return
    }
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      authorization: 'Basic ' + Buffer.from('user:').toString('base64'),
      'x-access-token': accessToken,
      'e2b-sandbox-id': box.sandboxId,
      'e2b-sandbox-port': '49983',
      'e2b-traffic-access-token': box.trafficAccessToken,
    }
    delete headers['x-api-key']
    const upstream = transport.request(proxy, { path: req.url, headers, method: req.method }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  let host = ''
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Invalid envd listener')
  host = '127.0.0.1:' + addr.port
  return {
    sandboxUrl: 'http://' + host,
    attach(sandbox: Pick<Sandbox, 'sandboxId' | 'trafficAccessToken'>, token: string) {
      box = sandbox
      accessToken = token
    },
    close() {
      box = undefined
      accessToken = ''
      server.close()
      server.closeAllConnections()
    },
  }
}

export class CubeSandboxRuntime implements SandboxRuntime {
  readonly provider = 'cubesandbox'
  readonly control: EnvdControl
  private readonly active = new WeakMap<SandboxHandle, {
    box: Sandbox
    model?: Awaited<ReturnType<typeof startCubeModel>>
    close: () => void
  }>()
  private standby?: SandboxHandle
  private timer?: NodeJS.Timeout
  private preparing?: Promise<void>

  constructor(
    private cfg: CubeConfig,
    private ttlMs: number,
    private guestDir: string,
    private proxy?: ModelProxy,
    private keys?: SandboxKeys,
    private resumeStore?: ResumeStore,
    private templates?: BusinessTemplates,
    maxArchiveBytes?: number,
  ) {
    this.control = new EnvdControl(guestDir, maxArchiveBytes)
  }

  // Keep one unused VM warm. No user state or model credentials are attached until checkout.
  startStandby() {
    const tick = () => {
      if (this.preparing) return
      this.preparing = this.prepare().catch((err) => {
        console.warn('CubeSandbox standby unavailable:', err instanceof Error ? err.message : String(err))
      }).finally(() => { this.preparing = undefined })
    }
    this.timer = setInterval(tick, 10_000).unref()
    tick()
  }

  private async prepare() {
    const current = this.standby
    if (current) {
      if (Date.now() - current.renewedAt > this.ttlMs / 3 && !await this.extend(current) && current === this.standby) {
        this.standby = undefined
      }
      return
    }
    const h = await this.allocate('')
    try {
      const { box } = this.active.get(h)!
      this.control.attach(h, box, { ...this.guestEnv(), HOME: '/tmp/ares-prime', DSH_HOME: '/tmp/ares-prime/dsh' })
      await this.control.startDshAndWait(h)
      await this.control.stopDsh(h)
      this.control.detach(h)
      this.standby = h
      console.log('CUBE_STANDBY_READY')
    } catch (error) {
      await this.destroy(h)
      throw error
    }
  }

  async stopStandby() {
    clearInterval(this.timer)
    await this.preparing
    if (this.standby) await this.destroy(this.standby)
    this.standby = undefined
  }

  private guestEnv(): Record<string, string> {
    return this.cfg.pluginMode ? {} : { RES_OPTIONS: 'attempts:0' }
  }

  userSandbox(handle: SandboxHandle): Sandbox {
    const instance = this.active.get(handle)
    if (!instance) throw Error('Missing CubeSandbox handle')
    return instance.box
  }

  private async allocate(user: string, template?: string, ttlMs = this.ttlMs): Promise<SandboxHandle> {
    template ??= await this.templateFor(user)
    const relay = await envdRelay(this.cfg.proxyUrl)
    let box: Sandbox | undefined
    try {
      box = await Sandbox.create(template, {
        apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey, sandboxUrl: relay.sandboxUrl,
        domain: this.cfg.domain ?? 'sandbox.ares.test', timeoutMs: ttlMs,
        allowInternetAccess: false, network: { allowPublicTraffic: false,
          ...(this.cfg.allowOut?.length ? { allowOut: this.cfg.allowOut } : {}) },
        requestTimeoutMs: 60_000, httpVersion: '1.1', retries: 0,
      })
      if (!box.trafficAccessToken || !/^[\w-]+$/.test(box.sandboxId)) {
        throw new Error('Missing protected CubeSandbox endpoint')
      }
      const envdToken = randomBytes(32).toString('hex')
      await initEnvdAccess(this.cfg.proxyUrl, box.sandboxId, box.trafficAccessToken, envdToken)
      relay.attach(box, envdToken)
      const createdAt = Date.now()
      const handle: SandboxHandle = {
        id: createHash('sha256').update(box.sandboxId).digest('hex').slice(0, 12),
        user, provider: this.provider, cubeSandboxId: box.sandboxId,
        serviceUrl: this.cfg.proxyUrl, serviceToken: box.trafficAccessToken,
        workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud',
        createdAt, renewedAt: createdAt, meta: { cubeTemplate: template },
      }
      await this.keys?.record({
        sandboxId: handle.id,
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
    const template = await this.templateFor(user)
    const spare = this.standby?.meta?.cubeTemplate === template ? this.standby : undefined
    if (spare) {
      this.standby = undefined
      spare.ttlMs = options.ttlMs
    }
    const warm = spare && await this.extend(spare).catch(async () => {
      await this.destroy(spare).catch(() => {})
      return false
    })
    const handle = spare && warm ? spare : await this.allocate(user, template, options.ttlMs)
    handle.ttlMs = options.ttlMs
    handle.user = user
    if (spare && warm) {
      await this.keys?.assign(handle.id, user).catch(async (err) => {
        await this.destroy(handle).catch(() => {})
        throw err
      })
    }
    const allocated = Date.now()
    handle.startupMs = { [warm ? 'standby' : 'create']: allocated - started }
    const { box, close } = this.active.get(handle)!
    let model: Awaited<ReturnType<typeof startCubeModel>> | undefined
    try {
      if (options.ttlMs !== undefined) {
        // The configured alias may move during a rollout. Persist the immutable template of this VM.
        const info = await box.getInfo({ requestTimeoutMs: 5_000 })
        if (info.sandboxId !== handle.cubeSandboxId || !info.templateId) throw Error('Unconfirmed CubeSandbox template')
        handle.meta = { cubeTemplate: info.templateId }
      }
      const envs = this.guestEnv()
      if (this.proxy && !this.cfg.pluginMode) {
        model = await startCubeModel(box, this.guestDir, this.proxy.baseUrl)
        const connected = Date.now()
        handle.startupMs.model = connected - allocated
        const secret = this.resumeStore ? (await this.keys?.getActive(handle.id))?.envd_token : undefined
        if (this.resumeStore && !secret) throw Error('Missing model relay binding')
        Object.assign(envs, this.modelEnv(handle, model.baseUrl, secret))
        if (envs.MINIMAX_CN_BASE_URL) {
          const patch = readFileSync(join(this.guestDir, 'web.patch.yml'), 'utf8')
            .replace('provider: deepseek-official', 'provider: minimax-cn')
            .replace('model: deepseek-v4-flash', 'model: MiniMax-M4')
          await box.files.write('/tmp/ares-web.patch.yml', patch, { user: 'user' })
        }
        handle.startupMs.configure = Date.now() - connected
      }
      this.control.attach(handle, box, envs)
      this.active.set(handle, { box, model, close })
      return handle
    } catch (err) {
      model?.close()
      this.proxy?.revokeSandbox(handle.id)
      await this.destroy(handle).catch(() => {})
      throw err
    }
  }

  private modelEnv(handle: SandboxHandle, baseUrl: string, secret?: string) {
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

  private async templateFor(user: string) {
    return this.templates ? this.templates.forAccount(user) : this.cfg.template
  }

  private async attachment(handle: SandboxHandle) {
    const { dshPid, launchPath } = await this.control.dshLaunch(handle)
    if (!handle.cubeSandboxId) throw Error('Missing CubeSandbox ID')
    return {
      modelRelay: this.active.get(handle)?.model?.binding,
      cubeId: handle.cubeSandboxId, traffic: handle.serviceToken, createdAt: handle.createdAt,
      template: String(handle.meta?.cubeTemplate ?? this.cfg.template), dshPid, launchPath,
    }
  }

  async saveRunning(handle: SandboxHandle, pausedRevision?: number) {
    if (!this.resumeStore || !this.keys) return false
    await this.resumeStore.saveRunning(handle.user, handle.id, await this.attachment(handle), pausedRevision)
    return true
  }

  async savePaused(handle: SandboxHandle, revision: number) {
    if (!this.resumeStore || !this.keys) return false
    await this.resumeStore.save(handle.user, handle.id, revision, await this.attachment(handle))
    return true
  }

  async recoverRunning(user: string, expectedId?: string) {
    const record = await this.resumeStore?.loadRunning(user)
    if (!record || (expectedId && record.id !== expectedId)) return null
    return this.rejoin(user, record)
  }

  async recoverPaused(user: string, manifest: UserManifest | null) {
    if (!this.resumeStore) return null
    const record = await this.resumeStore.load(user, manifest)
    if (record) return this.rejoin(user, record)
    // An older gateway may have saved only the envd token. Never fork a live workspace.
    if (!this.keys) throw Error('Incompatible CubeSandbox resume mode')
    for (const binding of await this.keys.activeCubeBindings(user)) {
      if (await this.status({ sandboxId: binding.cube_sandbox_id }) !== 404)
        throw Error('CubeSandbox resume credentials unavailable')
      await this.keys.revoke(binding.sandbox_id)
    }
    return null
  }

  private async rejoin(user: string, record: ResumeRecord) {
    if (!!(this.proxy && !this.cfg.pluginMode) !== !!record.modelRelay || !this.keys || !this.resumeStore)
      throw Error('Incompatible CubeSandbox resume mode')
    // Template selection applies only to creation. A live VM keeps its original image.
    const key = await this.keys.getActive(record.id)
    if (!key || key.account !== user || key.provider !== this.provider ||
        key.cube_sandbox_id !== record.cubeId || !key.envd_token) throw Error('CubeSandbox credentials unavailable')
    const relay = await envdRelay(this.cfg.proxyUrl)
    const start = Date.now()
    try {
      let box: Sandbox
      try {
        box = await Sandbox.connect(record.cubeId, {
          apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey, sandboxUrl: relay.sandboxUrl,
          domain: this.cfg.domain ?? 'sandbox.ares.test', timeoutMs: this.ttlMs, requestTimeoutMs: 60_000, httpVersion: '1.1', retries: 0,
        })
      } catch (error) {
        if (await this.status({ sandboxId: record.cubeId }) !== 404) throw error
        await this.resumeStore.clear(user, record.id)
        await this.keys.revoke(record.id)
        relay.close()
        return null
      }
      if (box.sandboxId !== record.cubeId) throw Error('Wrong CubeSandbox returned by connect')
      // Cube does not reissue the original route token. Do not call /init on a restored VM.
      relay.attach({ sandboxId: record.cubeId, trafficAccessToken: record.traffic }, key.envd_token)
      const handle: SandboxHandle = {
        id: record.id, user, provider: this.provider, cubeSandboxId: record.cubeId,
        serviceUrl: this.cfg.proxyUrl, serviceToken: record.traffic,
        workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud',
        createdAt: record.createdAt, renewedAt: Date.now(), meta: { cubeTemplate: record.template },
      }
      const envs = this.guestEnv()
      await this.control.rejoin(handle, box, record.dshPid, record.launchPath, envs, record.modelRelay?.pid)
      const model = record.modelRelay && this.proxy
        ? await startCubeModel(box, this.guestDir, this.proxy.baseUrl, record.modelRelay) : undefined
      if (model) Object.assign(envs, this.modelEnv(handle, model.baseUrl, key.envd_token))
      handle.startupMs = { connect: Date.now() - start }
      this.active.set(handle, { box, model, close: relay.close })
      return handle
    } catch (error) {
      relay.close()
      throw error
    }
  }

  async reconcile() {
    const lost = new Set<string>()
    const running = new Map<string, string>()
    if (!this.keys) return { lost, running }
    const bindings = await this.keys.activeCubeBindings()
    if (!bindings.length) return { lost, running }
    const states = await listCubeSandboxes(this.cfg)
    for (const binding of bindings) {
      const { account, sandbox_id: id, cube_sandbox_id: sandboxId } = binding
      const state = states.get(sandboxId)
      if (state === 'running' && this.resumeStore && !account.startsWith('_')) running.set(account, id)
      if (state === 'running' || state === 'paused' || state === 'pausing') continue
      // Paging can race with creation and deletion. A list gap never proves loss.
      if (await this.status({ sandboxId }).catch(() => 0) !== 404) continue
      await this.resumeStore?.clear(account, id)
      await this.keys.revoke(id)
      if (this.standby?.id === id) {
        this.detach(this.standby)
        this.standby = undefined
      }
      lost.add(id)
    }
    return { lost, running }
  }

  // Last logout after a gateway restart, before the browser wakes the VM.
  async discardPaused(user: string, manifest: UserManifest, requireRecord = false) {
    const record = await this.resumeStore?.load(user, manifest)
    if (!record || !this.resumeStore || !this.keys) {
      if (requireRecord) throw Error('CubeSandbox pause record unavailable')
      return
    }
    const box = { sandboxId: record.cubeId }
    const response = await this.requestBox(box)
    if (response.ok) {
      const { state } = await response.json() as { state: string }
      if (state !== 'paused') throw Error('Refusing to discard an unconfirmed pause')
      const deleted = await this.requestBox(box, 'DELETE')
      await deleted.body?.cancel()
      if (!deleted.ok && deleted.status !== 404) throw Error('CubeSandbox delete HTTP ' + deleted.status)
      await this.confirmDeletion(box)
    } else {
      await response.body?.cancel()
      if (response.status !== 404) throw Error('CubeSandbox status HTTP ' + response.status)
    }
    await this.resumeStore.clear(user, record.id)
    await this.keys.revoke(record.id)
  }

  private requestBox(box: Pick<Sandbox,'sandboxId'>, method: 'GET' | 'DELETE' = 'GET') {
    return fetch(this.cfg.apiUrl + '/sandboxes/' + encodeURIComponent(box.sandboxId), {
      method, headers: { 'X-API-Key': this.cfg.apiKey },
      signal: AbortSignal.timeout(method === 'GET' ? 5000 : 20_000), redirect: 'error',
    })
  }

  private async status(box: Pick<Sandbox,'sandboxId'>): Promise<number> {
    const response = await this.requestBox(box)
    await response.body?.cancel()
    return response.status
  }

  async pause(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) throw Error('Missing CubeSandbox handle')
    const { box, model } = instance
    await model?.detach()
    // A 409 becomes false in the SDK. A timeout may also hide a completed pause.
    // Confirm the VM state before publishing it or reattaching the original stream.
    await box.pause({ requestTimeoutMs: 60_000 }).catch(() => false)
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await this.requestBox(box)
      if (!response.ok) {
        await response.body?.cancel()
        throw Error('CubeSandbox pause status HTTP ' + response.status)
      }
      const { state } = await response.json() as { state: string }
      if (state === 'paused') return true
      if (state === 'running') {
        await model?.reconnect()
        return false
      }
      if (state !== 'pausing') break
      await delay(250)
    }
    throw Error('CubeSandbox pause unconfirmed')
  }

  async connect(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) throw Error('Missing CubeSandbox handle')
    const { box, model } = instance
    const start = Date.now()
    try {
      // Reuse the original SDK object: Cube does not reissue traffic or envd tokens.
      await box.connect({ timeoutMs: handle.ttlMs ?? this.ttlMs, requestTimeoutMs: 60_000 })
    } catch (error) {
      if (await this.status(box) !== 404) throw error
      await this.forget(handle)
      return null
    }
    handle.renewedAt = Date.now()
    const elapsed: Record<string, number> = { connect: handle.renewedAt - start }
    if (model) {
      await model.reconnect()
      elapsed.modelReconnect = Date.now() - handle.renewedAt
    }
    return elapsed
  }

  detach(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    instance?.model?.release()
    if (instance?.model) this.proxy?.revokeSandbox(handle.id)
    instance?.close()
    this.active.delete(handle)
    this.control.detach(handle)
  }

  private async forget(handle: SandboxHandle) {
    await this.resumeStore?.clear(handle.user, handle.id)
    await this.keys?.revoke(handle.id)
    this.detach(handle)
  }

  async extend(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) return false
    try {
      await instance.box.setTimeout(handle.ttlMs ?? this.ttlMs, { requestTimeoutMs: 8000 })
      handle.renewedAt = Date.now()
      return true
    } catch (err) {
      if (await this.status(instance.box) !== 404) throw err
      await this.forget(handle)
      return false
    }
  }

  async destroy(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) return
    await instance.box.kill({ requestTimeoutMs: 20_000 }).catch(() => {})
    await this.confirmDeletion(instance.box)
    await this.forget(handle)
  }

  private async confirmDeletion(box: Pick<Sandbox, 'sandboxId'>) {
    for (let i = 0; i < 18; i++) {
      if (await this.status(box).catch(() => 0) === 404) return
      await delay(450)
    }
    throw new Error('CubeSandbox deletion unconfirmed')
  }
}
