import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { UserSession } from '../../auth/sessions.js'
import { writeDomainError, type ServerContext } from '../context.js'
import { handlePortalApi, readJsonBody } from '../portal-api.js'
import { handlePresign } from '../presign.js'
import { parseSandboxContext, portalPath } from '../sandbox-route.js'
import { authenticateWeb } from './auth.js'

declare module 'fastify' {
  interface FastifyRequest {
    acSession?: UserSession
    acExpectedOrigin?: string
    acUrl?: URL
    acSandboxId?: string
  }
}

const portalHtmlCache = new Map<string, Buffer>()

function loadPortalHtml(publicDir: string): Buffer {
  const fullPath = path.join(publicDir, 'portal.html')
  let cached = portalHtmlCache.get(fullPath)
  if (!cached) {
    cached = fs.readFileSync(fullPath)
    portalHtmlCache.set(fullPath, cached)
  }
  return cached
}

/**
 * Authenticated user portal UI (`/_ac/`) and control-plane API (`/_ac/api/*`).
 * Keeps raw stream pass-through so `handlePortalApi` and `handlePresign` preserve exact
 * size limits, 415 checks, and standalone unit-test parity.
 */
export async function portalRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const { config, sessions, storage, pool, governance } = ctx.deps

  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (_req, _payload, done) => done(null))

  app.addHook('preHandler', async (req, reply) => {
    const auth = await authenticateWeb(req.raw, reply, ctx)
    if (!auth) return reply
    const { session, expectedOrigin } = auth
    const url = new URL(req.raw.url || '/', expectedOrigin)
    const route = parseSandboxContext(req.raw, url, session.user, config.workspaceDomain)
    if (route.sandboxId !== session.user && typeof pool.assertOwnedSandbox === 'function') {
      await pool.assertOwnedSandbox(session.user, route.sandboxId)
    }
    // Mutating controls select via URL. Reject body selectors instead of touching the default sandbox.
    if (req.method === 'POST' && /^\/_ac\/api\/(wake|sleep|sync|activity|reconnect)$/.test(url.pathname) &&
        (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) {
      if (Object.keys(await readJsonBody(req.raw)).length) {
        return reply.code(400).send({ error: 'invalid-sandbox-request' })
      }
    }
    if (route.mode === 'subdomain' && req.method === 'GET' && url.pathname === '/_ac/' && config.publicOrigin) {
      if (new URL(config.publicOrigin).host !== req.headers.host) {
        return reply.code(303).header('location', portalPath('/_ac/', route.sandboxId, config.publicOrigin)).send('')
      }
    }
    req.acSession = session
    req.acExpectedOrigin = expectedOrigin
    req.acUrl = url
    req.acSandboxId = route.sandboxId
  })

  app.get('/_ac', async (req, reply) => {
    return reply.code(303).header('location', '/_ac/' + req.acUrl!.search).send('')
  })

  app.get('/_ac/', async (_req, reply) => {
    const html = loadPortalHtml(config.publicDir)
    return reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('content-security-policy', ctx.portalCsp)
      .send(html)
  })

  app.post('/_ac/api/reconnect', async (req, reply) => {
    const active = await sessions.withOAuthRenewal(req.acSession, req.raw, reply.raw,
      () => ctx.reconnect(req.acSession!, req.acSandboxId!))
    return reply.code(active ? 200 : 409).send({ connected: Boolean(active) })
  })

  app.all('/_ac/api/*', async (req, reply) => {
    const session = req.acSession!
    const url = req.acUrl!
    const sandboxId = req.acSandboxId!
    const expectedOrigin = req.acExpectedOrigin!

    if (url.pathname === '/_ac/api/state' && req.method === 'GET' && url.searchParams.has('connection')) {
      const status = await ctx.resolveStatus(session.user, sandboxId)
      const active = status.state === 'running' ? await sessions.withOAuthRenewal(session, req.raw, reply.raw,
        () => ctx.resolveActive(session, sandboxId)) : null
      const needReconnect = status.state === 'running' && !active
      return reply.code(200).send({ reconnect: needReconnect, sandbox_id: sandboxId,
        sandbox: { state: status.state }, supportsSandboxCreation: pool.supportsSandboxCreation })
    }

    reply.hijack()
    try {
      if (ctx.serveWebAsset(req.raw, reply.raw)) return
      if (await handlePresign(req.raw, reply.raw, url, session.user, storage, {
        sandboxId,
        expectedOrigin,
        workspaceDomain: config.workspaceDomain,
        governance,
      })) return

      const handled = await handlePortalApi(req.raw, reply.raw, url, session.user, {
        pool,
        storage,
        sessions,
        session,
        webAssets: ctx.webAssetsEnabled,
        sandboxId,
        publicOrigin: config.publicOrigin,
        workspaceDomain: config.workspaceDomain,
      })
      if (!handled && !reply.raw.headersSent) {
        reply.raw.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        reply.raw.end(JSON.stringify({ error: 'not-found' }))
      }
    } catch (err) {
      writeDomainError(reply.raw, err, ctx.metrics)
    }
  })

  app.all('/_ac/*', async (_req, reply) => {
    return reply.code(404).send({ error: 'not-found' })
  })
}
