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
    const dsAlias = `AC_DS_${randomBytes(20).toString('hex')}`
    const mmAlias = `AC_MM_${randomBytes(20).toString('hex')}`
    if (this.cfg.template === 'code-interpreter-v1') {
      throw new Error('Set E2B_TEMPLATE to the prebuilt native DSH Web template')
    }

    const rules: Record<string, SandboxNetworkRule[]> = {}
    if (this.cfg.deepseekApiKey) {
      const targetHost = new URL(this.cfg.deepseekBaseUrl).host
      const ruleKey = targetHost.includes(':') ? targetHost : `${targetHost}:443`
      rules[ruleKey] = [
        {
          transform: {
            headers: {
              'fc.sandbox.network.header-value-replacements': JSON.stringify([
                { placeholder: dsAlias, value: this.cfg.deepseekApiKey },
              ]),
            },
          },
        },
      ]
    }
    if (this.cfg.minimaxApiKey) {
      const targetHost = new URL(this.cfg.minimaxBaseUrl).host
      const ruleKey = targetHost.includes(':') ? targetHost : `${targetHost}:443`
      rules[ruleKey] = [
        {
          transform: {
            headers: {
              'fc.sandbox.network.header-value-replacements': JSON.stringify([
                { placeholder: mmAlias, value: this.cfg.minimaxApiKey },
              ]),
            },
          },
        },
      ]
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
      secure: true,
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
      const envs: Record<string, string> = {}
      if (this.cfg.deepseekApiKey) {
        envs.DEEPSEEK_API_KEY = dsAlias
        envs.DEEPSEEK_BASE_URL = this.cfg.deepseekBaseUrl
      }
      if (this.cfg.minimaxApiKey) {
        envs.MINIMAX_CN_API_KEY = mmAlias
        envs.MINIMAX_CN_BASE_URL = this.cfg.minimaxBaseUrl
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

  async isAlive(handle: SandboxHandle): Promise<boolean> {
    const meta = handle.meta as unknown as AliyunSandboxMeta
    const detail = await this.controlRequest(`/sandboxes/${encodeURIComponent(meta.sandboxId)}`).catch(() => null)
    return Boolean(detail && detail.ok)
  }
}
