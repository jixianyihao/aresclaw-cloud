import http from 'node:http'
import https from 'node:https'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'

interface TokenBinding {
  user: string
  sandboxId: string
  tokenBuf: Buffer
}

export interface UpstreamProviderConfig {
  upstreamBaseUrl: string
  upstreamApiKey: string
}

export interface ModelProxyOptions {
  /** Legacy single-provider mode (used when `providers` is omitted). */
  upstreamBaseUrl?: string
  upstreamApiKey?: string
  /** Multi-provider mode keyed by route name (e.g. `deepseek`, `minimax-cn`). */
  providers?: Record<string, UpstreamProviderConfig>
}

/**
 * Lightweight streaming HTTP reverse proxy for model calls (Anthropic-messages compatible).
 * Used in Local / self-hosted mode so real API keys never enter sandbox environments.
 */
export class ModelProxy {
  private readonly providers = new Map<string, { baseUrl: URL; apiKey: string }>()
  private readonly defaultProvider: { baseUrl: URL; apiKey: string } | null
  private readonly tokens = new Map<string, TokenBinding>()
  private server: http.Server | null = null
  private port = 0

  constructor(options: ModelProxyOptions) {
    if (options.providers) {
      for (const [name, cfg] of Object.entries(options.providers)) {
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
          throw new Error(`Invalid ModelProxy provider name: ${name}`)
        }
        this.providers.set(name, {
          baseUrl: new URL(cfg.upstreamBaseUrl.replace(/\/+$/, '')),
          apiKey: cfg.upstreamApiKey,
        })
      }
    }
    if (options.upstreamBaseUrl && options.upstreamApiKey) {
      this.defaultProvider = {
        baseUrl: new URL(options.upstreamBaseUrl.replace(/\/+$/, '')),
        apiKey: options.upstreamApiKey,
      }
    } else {
      this.defaultProvider = this.providers.values().next().value ?? null
    }
  }

  listProviders(): string[] {
    return [...this.providers.keys()]
  }

  issueToken(user: string, sandboxId: string, relaySecret?: string): string {
    // Rebuild only the VM-scoped proxy credential after a gateway handoff.
    const key = relaySecret
      ? createHmac('sha256', relaySecret).update(JSON.stringify(['ac-model-v1', user, sandboxId])).digest('hex').slice(0, 48)
      : randomBytes(24).toString('hex')
    const token = 'ac_mp_' + key
    this.tokens.set(token, { user, sandboxId, tokenBuf: Buffer.from(token, 'utf8') })
    return token
  }

  revokeSandbox(sandboxId: string): void {
    for (const [key, val] of this.tokens) {
      if (val.sandboxId === sandboxId) this.tokens.delete(key)
    }
  }

  private verifyRequest(req: http.IncomingMessage): TokenBinding | null {
    const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
    const bearer = authHeader?.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : undefined
    const presented = xApiKey ?? bearer
    if (!presented) return null
    const presentedBuf = Buffer.from(presented, 'utf8')
    for (const binding of this.tokens.values()) {
      if (presentedBuf.byteLength === binding.tokenBuf.byteLength && timingSafeEqual(presentedBuf, binding.tokenBuf)) {
        return binding
      }
    }
    return null
  }

  get baseUrl(): string {
    if (!this.server || !this.port) throw new Error('ModelProxy is not started')
    return `http://127.0.0.1:${this.port}`
  }

  providerUrl(name: string): string {
    if (!this.providers.has(name)) {
      throw new Error(`ModelProxy provider not registered: ${name}`)
    }
    return `${this.baseUrl}/p/${name}`
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl
    const server = http.createServer((req, res) => {
      const binding = this.verifyRequest(req)
      if (!binding) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid-proxy-token' }))
        return
      }

      const incomingUrl = req.url || '/'
      let provider = this.defaultProvider
      let restPath = incomingUrl

      if (incomingUrl.startsWith('/p/')) {
        const afterPrefix = incomingUrl.slice(3)
        const slashIdx = afterPrefix.indexOf('/')
        const queryIdx = afterPrefix.indexOf('?')
        const splitIdx =
          slashIdx >= 0 && queryIdx >= 0 ? Math.min(slashIdx, queryIdx) : slashIdx >= 0 ? slashIdx : queryIdx
        const routeName = splitIdx >= 0 ? afterPrefix.slice(0, splitIdx) : afterPrefix
        restPath = splitIdx >= 0 ? afterPrefix.slice(splitIdx) : '/'
        provider = this.providers.get(routeName) ?? null
        if (!provider) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unknown-provider' }))
          return
        }
      }

      if (!provider) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no-upstream-configured' }))
        return
      }

      const targetPath = provider.baseUrl.pathname.replace(/\/+$/, '') + (restPath.startsWith('/') ? restPath : `/${restPath}`)
      const targetUrl = new URL(targetPath, provider.baseUrl.origin)
      const transport = targetUrl.protocol === 'https:' ? https : http

      const hadXApiKey = typeof req.headers['x-api-key'] === 'string'
      const hadAuth = typeof req.headers.authorization === 'string'

      const headers: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase()
        if (key === 'host' || key === 'x-api-key' || key === 'authorization' || key === 'connection') continue
        if (v !== undefined) headers[key] = v
      }
      if (hadXApiKey) headers['x-api-key'] = provider.apiKey
      if (hadAuth) headers.authorization = `Bearer ${provider.apiKey}`
      if (!hadXApiKey && !hadAuth) headers['x-api-key'] = provider.apiKey

      const upstream = transport.request(targetUrl, {
        method: req.method,
        headers,
      })

      upstream.on('response', (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.on('error', () => res.destroy())
        upRes.pipe(res)
      })
      upstream.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'upstream-error', message: err.message }))
        } else {
          res.destroy()
        }
      })
      res.once('close', () => {
        if (!res.writableFinished) upstream.destroy()
      })
      req.pipe(upstream)
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    this.server = server
    const addr = server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return this.baseUrl
  }

  async stop(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    this.port = 0
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}
