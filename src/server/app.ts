import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import Fastify, { type FastifyError } from 'fastify'
import { createServerContext, setSecurityHeaders, writeDomainError, type AppServerDeps } from './context.js'
import { logError } from './log.js'
import { GatewayMetrics } from './metrics.js'
import { adminRoutes } from './routes/admin.js'
import { authRoutes } from './routes/auth.js'
import { healthRoutes } from './routes/health.js'
import { portalRoutes } from './routes/portal.js'
import { createUpgradeHandler, proxyRoutes } from './routes/proxy.js'

export type { AppServerDeps } from './context.js'

/**
 * Builds the Fastify-powered AresClaw Gateway HTTP/HTTPS server with encapsulated route plugins:
 *  - `healthRoutes` (/_ac/health, /_ac/ready, static portal assets)
 *  - `authRoutes`   (/_ac/login, /_ac/oauth/callback, /_ac/logout)
 *  - `adminRoutes`  (/_ac/admin/* with Bearer auth + compiled JSON Schema validation)
 *  - `portalRoutes` (/_ac/, /_ac/api/* with session + sandbox ownership guard)
 *  - `proxyRoutes`  (native DSH HTTP reverse proxy + WS upgrade)
 */
export function createAresClawServer(deps: AppServerDeps): http.Server | https.Server {
  const { config, lifecycle } = deps
  const ctx = createServerContext(deps)
  const metrics = deps.metrics ?? new GatewayMetrics()
  ctx.metrics = metrics
  const detachObserver = typeof deps.pool.addObserver === 'function'
    ? deps.pool.addObserver(metrics.lifecycleObserver())
    : undefined

  const app = Fastify({
    logger: false,
    bodyLimit: 16_384,
    routerOptions: { ignoreTrailingSlash: false },
  })

  // Global raw-URL safety check, security headers, and graceful drain gate.
  app.addHook('onRequest', async (req, reply) => {
    setSecurityHeaders(reply.raw)
    const rawUrl = req.raw.url || '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      return reply.code(400).send('')
    }
    const pathname = rawUrl.split('?', 1)[0]
    if (lifecycle && pathname !== '/_ac/health' && pathname !== '/_ac/metrics') {
      if (!lifecycle.ready) {
        return reply.code(503).header('Retry-After', '1').send({ error: 'gateway-draining' })
      }
      lifecycle.trackResponse(reply.raw)
    }
  })

  app.addHook('onResponse', async (req, reply) => {
    const pathname = (req.raw.url || '/').split('?', 1)[0] || '/'
    metrics.recordHttp(pathname, reply.statusCode)
  })

  app.setErrorHandler((err: FastifyError | Error, _req, reply) => {
    if (reply.raw.headersSent) {
      reply.raw.destroy()
      return
    }
    if (!reply.sent && 'validation' in err && err.validation) {
      void reply.code(400).send({ error: 'invalid-request', message: err.message })
      return
    }
    writeDomainError(reply.raw, err, metrics)
    if (!reply.sent) reply.hijack()
  })

  void app.register(async (scoped) => { await healthRoutes(scoped, ctx, metrics) })
  void app.register(async (scoped) => { await authRoutes(scoped, ctx) })
  void app.register(adminRoutes, {
    prefix: '/_ac/admin',
    governance: deps.governance,
    templates: deps.templates,
    adminToken: deps.adminToken,
  })
  void app.register(async (scoped) => { await portalRoutes(scoped, ctx) })
  void app.register(async (scoped) => { await proxyRoutes(scoped, ctx) })

  let isReady = false
  const readyPromise = app.ready().then(() => { isReady = true })

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    // Reject malformed URLs before Fastify's URL normalizer can canonicalize `//` or `\`.
    const rawUrl = req.url || '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      setSecurityHeaders(res)
      res.writeHead(400).end()
      return
    }
    if (isReady) {
      app.routing(req, res)
      return
    }
    readyPromise.then(
      () => app.routing(req, res),
      (err) => {
        logError('FASTIFY_BOOT_ERROR', undefined, err)
        if (!res.headersSent) res.writeHead(500).end()
      },
    )
  }

  const server =
    config.tlsCertPath && config.tlsKeyPath
      ? https.createServer(
          {
            cert: fs.readFileSync(config.tlsCertPath),
            key: fs.readFileSync(config.tlsKeyPath),
            minVersion: 'TLSv1.2',
          },
          listener,
        )
      : http.createServer(listener)

  const upgrade = createUpgradeHandler(ctx)
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    // A client FIN during asynchronous registration may otherwise leave a half-open socket.
    socket.once('end', () => socket.destroy())
    void upgrade(req, socket, head).catch(() => socket.destroy())
  })

  server.once('close', () => {
    detachObserver?.()
    void app.close().catch(() => {})
  })

  return server
}
