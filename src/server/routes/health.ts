import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { ServerContext } from '../context.js'
import type { GatewayMetrics } from '../metrics.js'
import { verifyAdminToken } from './admin.js'

const STATIC_ASSETS: ReadonlyArray<{ route: string; file: string; contentType: string }> = [
  { route: '/_ac/portal.css', file: 'portal.css', contentType: 'text/css; charset=utf-8' },
  { route: '/_ac/portal.js', file: 'portal.js', contentType: 'text/javascript; charset=utf-8' },
  { route: '/_ac/activity.mjs', file: 'activity.mjs', contentType: 'text/javascript; charset=utf-8' },
  { route: '/_ac/http-compat.js', file: 'http-compat.js', contentType: 'text/javascript; charset=utf-8' },
]

const assetCache = new Map<string, Buffer>()

function loadPublicAsset(publicDir: string, file: string): Buffer {
  const fullPath = path.join(publicDir, file)
  let cached = assetCache.get(fullPath)
  if (!cached) {
    cached = fs.readFileSync(fullPath)
    assetCache.set(fullPath, cached)
  }
  return cached
}

/** Public liveness/readiness probes, Prometheus metrics, and unauthenticated portal static assets. */
export async function healthRoutes(app: FastifyInstance, ctx: ServerContext, metrics: GatewayMetrics): Promise<void> {
  const { config, pool, lifecycle, cache, checkReady, getQueueMetrics, adminToken } = ctx.deps

  app.get('/_ac/health', async (_req, reply) => {
    return reply.code(200).send({ ok: true, mode: config.mode, storage: config.storageMode })
  })

  app.get('/_ac/ready', async (_req, reply) => {
    if (checkReady) {
      const ok = await checkReady().catch(() => false)
      if (!ok) return reply.code(503).send({ ok: false, reason: 'database-unavailable' })
    }
    return reply.code(200).send({ ok: true })
  })

  app.get('/_ac/metrics', async (req, reply) => {
    if (adminToken && !verifyAdminToken(req.headers.authorization, adminToken)) {
      return reply.code(401).send({ error: 'metrics-auth-required' })
    }
    const active = typeof pool.listActiveSnapshots === 'function' ? pool.listActiveSnapshots() : []
    const wsConnectionsLocal = active.reduce((sum, item) => sum + item.wsConnections, 0)
    const queue = getQueueMetrics ? await getQueueMetrics().catch(() => undefined) : undefined
    const body = await metrics.render({
      activeSandboxesLocal: active.length,
      wsConnectionsLocal,
      draining: lifecycle ? !lifecycle.ready : false,
      redisCircuitOpen: cache?.isCircuitOpen?.() ?? false,
      redisErrorsTotal: cache?.errorTotal?.() ?? 0,
      queuedRuns: queue?.queuedRuns,
      oldestQueuedRunAgeSec: queue?.oldestQueuedRunAgeSec,
    })
    return reply.code(200).header('content-type', metrics.contentType).send(body)
  })

  for (const asset of STATIC_ASSETS) {
    app.get(asset.route, async (_req, reply) => {
      const data = loadPublicAsset(config.publicDir, asset.file)
      return reply
        .code(200)
        .header('content-type', asset.contentType)
        .header('cache-control', 'no-store')
        .send(data)
    })
  }
}
