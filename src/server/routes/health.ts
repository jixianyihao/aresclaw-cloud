import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { ServerContext } from '../context.js'

const STATIC_ASSETS: ReadonlyArray<{ route: string; file: string; contentType: string }> = [
  { route: '/_ac/portal.css', file: 'portal.css', contentType: 'text/css; charset=utf-8' },
  { route: '/_ac/portal.js', file: 'portal.js', contentType: 'text/javascript; charset=utf-8' },
  { route: '/_ac/activity.mjs', file: 'activity.mjs', contentType: 'text/javascript; charset=utf-8' },
  { route: '/_ac/http-compat.js', file: 'http-compat.js', contentType: 'text/javascript; charset=utf-8' },
]

/** Public liveness/readiness probes and unauthenticated portal static assets. */
export async function healthRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const { config } = ctx.deps

  app.get('/_ac/health', async (_req, reply) => {
    return reply.code(200).send({ ok: true, mode: config.mode, storage: config.storageMode })
  })

  app.get('/_ac/ready', async (_req, reply) => {
    return reply.code(200).send({ ok: true })
  })

  for (const asset of STATIC_ASSETS) {
    app.get(asset.route, async (_req, reply) => {
      const data = fs.readFileSync(path.join(config.publicDir, asset.file))
      return reply
        .code(200)
        .header('content-type', asset.contentType)
        .header('cache-control', 'no-store')
        .send(data)
    })
  }
}
