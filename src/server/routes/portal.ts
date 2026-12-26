import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { UserSession } from '../../auth/sessions.js'
import { writeDomainError, type ServerContext } from '../context.js'
import { handlePortalApi } from '../portal-api.js'
import { handlePresign } from '../presign.js'
import { isWorkspaceOriginAllowed, parseWorkspaceContext } from '../workspace-route.js'

declare module 'fastify' {
  interface FastifyRequest {
    acSession?: UserSession
    acExpectedOrigin?: string
    acUrl?: URL
    acWorkspaceId?: string
  }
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
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    if (!isWorkspaceOriginAllowed(req.raw, expectedOrigin, config.workspaceDomain)) {
      return reply.code(403).send('')
    }
    const session = await ctx.resolveSession(req.raw)
    if (!session) {
      const pathname = (req.raw.url || '/').split('?', 1)[0]
      if (req.method === 'GET' && (pathname === '/_ac' || pathname === '/_ac/')) {
        return reply.code(303).header('location', '/_ac/login').send('')
      }
      return reply.code(401).send({ error: 'login-required' })
    }
    if (session.oauth) {
      try {
        await sessions.refreshOAuth(session, req.raw, reply.raw)
      } catch {
        await sessions.revoke(session.token)
        reply.raw.setHeader('set-cookie', sessions.buildClearCookie())
        return reply.code(401).send({ error: 'login-required' })
      }
    }
    const url = new URL(req.raw.url || '/', expectedOrigin)
    const wsCtx = parseWorkspaceContext(req.raw, url, session.user, config.workspaceDomain)
    if (wsCtx.workspaceId !== session.user && typeof pool.assertOwnedWorkspace === 'function') {
      await pool.assertOwnedWorkspace(session.user, wsCtx.workspaceId)
    }
    req.acSession = session
    req.acExpectedOrigin = expectedOrigin
    req.acUrl = url
    req.acWorkspaceId = wsCtx.workspaceId
  })

  app.get('/_ac', async (_req, reply) => {
    return reply.code(303).header('location', '/_ac/').send('')
  })

  app.get('/_ac/', async (_req, reply) => {
    const html = fs.readFileSync(path.join(config.publicDir, 'portal.html'))
    return reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('content-security-policy', ctx.portalCsp)
      .send(html)
  })

  app.post('/_ac/api/reconnect', async (req, reply) => {
    const active = await ctx.reconnect(req.acSession!, req.acWorkspaceId!)
    return reply.code(active ? 200 : 409).send({ connected: Boolean(active) })
  })

  app.all('/_ac/api/*', async (req, reply) => {
    const session = req.acSession!
    const url = req.acUrl!
    const workspaceId = req.acWorkspaceId!
    const expectedOrigin = req.acExpectedOrigin!

    if (url.pathname === '/_ac/api/state' && req.method === 'GET' && url.searchParams.has('connection')) {
      const status = await ctx.resolveStatus(session.user, workspaceId)
      const active = status.state === 'running' ? await ctx.resolveActive(session, workspaceId) : null
      const needReconnect = status.state === 'running' && !active
      return reply.code(200).send({ reconnect: needReconnect, workspaceId, sandbox: { state: status.state } })
    }

    reply.hijack()
    try {
      if (await handlePresign(req.raw, reply.raw, url, session.user, storage, {
        workspaceId,
        expectedOrigin,
        workspaceDomain: config.workspaceDomain,
        governance,
      })) return

      const handled = await handlePortalApi(req.raw, reply.raw, url, session.user, {
        pool,
        storage,
        sessions,
        oauth: session.oauth,
        webAssets: ctx.webAssetsEnabled,
        workspaceId,
        publicOrigin: config.publicOrigin,
        workspaceDomain: config.workspaceDomain,
      })
      if (!handled && !reply.raw.headersSent) {
        reply.raw.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        reply.raw.end(JSON.stringify({ error: 'not-found' }))
      }
    } catch (err) {
      writeDomainError(reply.raw, err)
    }
  })

  app.all('/_ac/*', async (_req, reply) => {
    return reply.code(404).send({ error: 'not-found' })
  })
}
