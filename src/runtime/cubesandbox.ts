import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { Sandbox } from 'e2b'
import type { SandboxKeys } from '../agent/db.js'
import type { CubeConfig } from '../config.js'
import type { ModelProxy } from '../proxy/model-proxy.js'
import { startCubeModel } from './cube-model.js'
import { EnvdControl } from './envd-control.js'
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
  ) {
    this.control = new EnvdControl(guestDir)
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
      this.control.attach(h, box, { RES_OPTIONS: 'attempts:0', HOME: '/tmp/ares-prime', DSH_HOME: '/tmp/ares-prime/dsh' })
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

  private async allocate(user: string): Promise<SandboxHandle> {
    const relay = await envdRelay(this.cfg.proxyUrl)
    let box: Sandbox | undefined
    try {
      box = await Sandbox.create(this.cfg.template, {
        apiUrl: this.cfg.apiUrl, apiKey: this.cfg.apiKey, sandboxUrl: relay.sandboxUrl,
        domain: 'sandbox.ares.test', secure: true, timeoutMs: this.ttlMs,
        allowInternetAccess: false, network: { allowPublicTraffic: false },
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
        createdAt, renewedAt: createdAt,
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

  async create(user: string, _options: SandboxCreateOptions): Promise<SandboxHandle> {
    const started = Date.now()
    const spare = this.standby
    this.standby = undefined
    const warm = spare && await this.extend(spare).catch(async () => {
      await this.destroy(spare).catch(() => {})
      return false
    })
    const handle = spare && warm ? spare : await this.allocate(user)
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
      const envs: Record<string, string> = { RES_OPTIONS: 'attempts:0' }
      if (this.proxy) {
        model = await startCubeModel(box, this.guestDir, this.proxy.baseUrl)
        const connected = Date.now()
        handle.startupMs.model = connected - allocated
        const providers = this.proxy.listProviders()
        const token = this.proxy.issueToken(user, handle.id)
        if (providers.includes('deepseek')) {
          envs.DEEPSEEK_BASE_URL = model.baseUrl + '/p/deepseek'
          envs.DEEPSEEK_API_KEY = token
        }
        if (providers.includes('minimax-cn')) {
          envs.MINIMAX_CN_BASE_URL = model.baseUrl + '/p/minimax-cn'
          const patch = readFileSync(join(this.guestDir, 'web.patch.yml'), 'utf8')
            .replace('provider: deepseek-official', 'provider: minimax-cn')
            .replace('model: deepseek-v4-flash', 'model: MiniMax-M4')
          await box.files.write('/tmp/ares-web.patch.yml', patch, { user: 'user' })
          envs.MINIMAX_CN_API_KEY = token
        }
        handle.startupMs.configure = Date.now() - connected
      }
      this.control.attach(handle, box, envs)
      this.active.set(handle, { box, model, close: () => {
        model?.close()
        close()
      } })
      return handle
    } catch (err) {
      model?.close()
      this.proxy?.revokeSandbox(handle.id)
      await this.destroy(handle).catch(() => {})
      throw err
    }
  }

  private inspect(box: Sandbox) {
    return fetch(this.cfg.apiUrl + '/sandboxes/' + encodeURIComponent(box.sandboxId), {
      headers: { 'X-API-Key': this.cfg.apiKey }, signal: AbortSignal.timeout(5000), redirect: 'error',
    })
  }

  private async status(box: Sandbox): Promise<number> {
    const response = await this.inspect(box)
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
      const response = await this.inspect(box)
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
      await box.connect({ timeoutMs: this.ttlMs, requestTimeoutMs: 60_000 })
    } catch (error) {
      if (await this.status(box) !== 404) throw error
      this.detach(handle)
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

  private detach(handle: SandboxHandle) {
    this.active.get(handle)?.close()
    this.active.delete(handle)
    this.control.detach(handle)
    void this.keys?.revoke(handle.id).catch(() => {})
  }

  async isAlive(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    return !!instance && await this.status(instance.box) === 200
  }

  async extend(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) return false
    try {
      await instance.box.setTimeout(this.ttlMs, { requestTimeoutMs: 8000 })
      handle.renewedAt = Date.now()
      return true
    } catch (err) {
      if (await this.status(instance.box) !== 404) throw err
      this.detach(handle)
      return false
    }
  }

  async destroy(handle: SandboxHandle) {
    const instance = this.active.get(handle)
    if (!instance) return
    await instance.box.kill({ requestTimeoutMs: 20_000 }).catch(() => {})
    for (let i = 0; i < 18; i++) {
      if (await this.status(instance.box).catch(() => 0) === 404) {
        await this.keys?.revoke(handle.id).catch(() => {})
        this.detach(handle)
        return
      }
      await delay(450)
    }
    throw new Error('CubeSandbox deletion unconfirmed for ' + handle.id)
  }
}
