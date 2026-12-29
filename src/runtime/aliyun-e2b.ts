import { createHash, randomBytes } from 'node:crypto'
import { Sandbox, type SandboxNetworkRule } from 'e2b'
import type { E2BConfig } from '../config.js'
import { EnvdControl, DSH_PORT } from './envd-control.js'
import type { SandboxCreateOptions, SandboxHandle, SandboxRuntime } from './types.js'

const GUEST_WORK_DIR = '/workspace/project'
const GUEST_DSH_HOME = '/home/user/.dsh-cloud'

function sha12(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12)
}

interface AliyunSandboxMeta {
  sandbox: Sandbox
  sandboxId: string
}

/**
 * Alibaba Cloud FC Agent Sandbox runtime (E2B-compatible API).
 * Real DEEPSEEK_API_KEY never enters the sandbox: Aliyun's egress proxy replaces
 * the per-sandbox placeholder on HTTPS calls to api.deepseek.com:443.
 */
export class AliyunE2BRuntime implements SandboxRuntime {
  readonly provider = 'aliyun-e2b' as const
  private readonly cfg: E2BConfig
  private readonly ttlMs: number
  readonly control: EnvdControl

  constructor(options: { config: E2BConfig; ttlMs: number; guestDir: string }) {
    this.cfg = options.config
    this.ttlMs = options.ttlMs
    this.control = new EnvdControl(options.guestDir)
  }

  private async controlRequest(pathname: string): Promise<Response> {
    const apiUrl = this.cfg.apiUrl.replace(/\/+$/, '')
    return fetch(`${apiUrl}${pathname}`, {
      headers: { 'X-API-Key': this.cfg.apiKey },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
  }

  async create(user: string, _options: SandboxCreateOptions): Promise<SandboxHandle> {
    if (this.cfg.template === 'code-interpreter-v1') {
      throw new Error('Set E2B_TEMPLATE to the prebuilt native DSH Web template')
    }

    const envs: Record<string, string> = {}
    const replacements = new Map<string, { placeholder: string; value: string }[]>()
    for (const [prefix, alias, value, url] of [
      ['DEEPSEEK', 'DS', this.cfg.deepseekApiKey, this.cfg.deepseekBaseUrl],
      ['MINIMAX_CN', 'MM', this.cfg.minimaxApiKey, this.cfg.minimaxBaseUrl],
    ] as const) {
      if (!value) continue
      const placeholder = `AC_${alias}_${randomBytes(20).toString('hex')}`
      envs[prefix + '_API_KEY'] = placeholder
      envs[prefix + '_BASE_URL'] = url
      const { host, port } = new URL(url)
      const key = port ? host : host + ':443'
      replacements.set(key, [...(replacements.get(key) ?? []), { placeholder, value }])
    }
    const rules: Record<string, SandboxNetworkRule[]> = {}
    for (const [host, values] of replacements) {
      const headers = { 'fc.sandbox.network.header-value-replacements': JSON.stringify(values) }
      rules[host] = [{ transform: { headers } }]
    }
    const network = { allowPublicTraffic: false, rules }

    const started = Date.now()
    const sandbox = await Sandbox.create(this.cfg.template, {
      apiKey: this.cfg.apiKey,
      domain: this.cfg.domain,
      apiUrl: this.cfg.apiUrl,
      timeoutMs: this.ttlMs,
      lifecycle: { onTimeout: 'kill' },
      metadata: {
        aresclawUser: user,
        aresclawMode: 'envd-direct-web',
      },
      network,
      requestTimeoutMs: 30_000,
    })

    try {
      const created = Date.now()
      const host = sandbox.getHost(DSH_PORT)
      if (!/^[a-z0-9.-]+$/i.test(host) || !sandbox.trafficAccessToken) {
        throw new Error('E2B did not return a protected application endpoint')
      }
      const handle: SandboxHandle = {
        id: sha12(sandbox.sandboxId),
        user,
        provider: this.provider,
        serviceUrl: 'https://' + host,
        serviceToken: sandbox.trafficAccessToken,
        workDir: GUEST_WORK_DIR,
        dshHome: GUEST_DSH_HOME,
        createdAt: created,
        renewedAt: created,
        meta: { sandbox, sandboxId: sandbox.sandboxId } satisfies AliyunSandboxMeta,
      }
      this.control.attach(handle, sandbox, envs)
      handle.startupMs = { create: created - started }
      return handle
    } catch (err) {
      await sandbox.kill({ requestTimeoutMs: 10_000 }).catch(() => {})
      throw err
    }
  }

  async extend(handle: SandboxHandle): Promise<boolean> {
    const meta = handle.meta as unknown as AliyunSandboxMeta
    try {
      await meta.sandbox.setTimeout(this.ttlMs, { requestTimeoutMs: 8_000 })
      handle.renewedAt = Date.now()
      return true
    } catch (err) {
      const check = await this.controlRequest(`/sandboxes/${encodeURIComponent(meta.sandboxId)}`).catch(() => null)
      if (check?.status === 404) return false
      throw err
    }
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const meta = handle.meta as unknown as AliyunSandboxMeta
    await meta.sandbox.kill({ requestTimeoutMs: 10_000 }).catch(() => {})
    for (let i = 0; i < 10; i++) {
      const detail = await this.controlRequest(`/sandboxes/${encodeURIComponent(meta.sandboxId)}`).catch(() => null)
      if (detail?.status === 404) {
        this.control.detach(handle)
        return
      }
      await new Promise((r) => setTimeout(r, 800))
    }
    throw new Error(`Failed to confirm deletion of Aliyun sandbox ${handle.id}`)
  }
}
