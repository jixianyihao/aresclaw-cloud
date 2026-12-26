import formbody from '@fastify/formbody'
import type { FastifyInstance } from 'fastify'
import { TaskBusy } from '../../agent/native.js'
import { PORTAL_CSP, renderLoginHtml, type ServerContext } from '../context.js'
import { isWorkspaceOriginAllowed } from '../workspace-route.js'

/** Authentication routes: OAuth callback, password login form, and logout. */
export async function authRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const { config, accounts, sessions, pool, oauth } = ctx.deps

  // Scoped strictly to form login; reject non-form bodies with 415.
  app.removeAllContentTypeParsers()
  await app.register(formbody, { bodyLimit: 4096 })

  if (oauth) {
    app.get('/_ac/oauth/callback', async (req, reply) => {
      const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
      const url = new URL(req.raw.url || '/_ac/oauth/callback', expectedOrigin)
      try {
        const { grant, clearCookie } = await oauth.finish(req.raw, url)
        const session = sessions.create(grant.user, sessions.readCookie(req.raw))
        session.oauth = grant
        return reply
          .code(303)
          .header('set-cookie', [clearCookie, sessions.buildSetCookie(session.token)])
          .header('clear-site-data', '"cache", "storage"')
          .header('location', '/_ac/')
          .send('')
      } catch {
        return reply.code(401).send({ error: 'oauth-login-failed' })
      }
    })
  }

  app.get('/_ac/login', async (req, reply) => {
    if (await ctx.resolveSession(req.raw)) {
      return reply.code(303).header('location', '/_ac/').send('')
    }
    if (oauth) {
      reply.hijack()
      await oauth.begin(reply.raw).catch(() => {
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          reply.raw.end(JSON.stringify({ error: 'oauth-provider-unavailable' }))
        }
      })
      return
    }
    const html = renderLoginHtml(config.publicDir)
    return reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', PORTAL_CSP)
      .send(html)
  })

  app.post('/_ac/login', async (req, reply) => {
    if (oauth) return reply.code(405).send({ error: 'oauth-login-required' })
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    if (req.headers.origin && req.headers.origin !== expectedOrigin && req.headers.origin !== 'null') {
      return reply.code(403).send('')
    }
    const ip = req.raw.socket.remoteAddress || 'unknown'
    if (await sessions.isRateLimitedShared(ip)) {
      const html = renderLoginHtml(config.publicDir, '尝试次数过多，请 1 分钟后再试')
      return reply
        .code(429)
        .header('content-type', 'text/html; charset=utf-8')
        .header('content-security-policy', PORTAL_CSP)
        .send(html)
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const user = typeof body.user === 'string' ? body.user.trim() : ''
    const pass = typeof body.pass === 'string' ? body.pass : ''
    if (!accounts.verify(user, pass)) {
      sessions.recordFailure(ip)
      const html = renderLoginHtml(config.publicDir, '账号或口令有误')
      return reply
        .code(401)
        .header('content-type', 'text/html; charset=utf-8')
        .header('content-security-policy', PORTAL_CSP)
        .send(html)
    }
    sessions.clearFailures(ip)
    const oldToken = sessions.readCookie(req.raw)
    const session = await sessions.createPassword(user, oldToken)
    return reply
      .code(303)
      .header('set-cookie', sessions.buildSetCookie(session.token))
      .header('clear-site-data', '"cache", "storage"')
      .header('location', '/_ac/')
      .send('')
  })

  app.post('/_ac/logout', async (req, reply) => {
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    if (!isWorkspaceOriginAllowed(req.raw, expectedOrigin, config.workspaceDomain)) {
      return reply.code(403).send('')
    }
    const session = await ctx.resolveSession(req.raw)
    if (!session) return reply.code(401).send({ error: 'login-required' })

    const user = session.user
    await sessions.revoke(session.token)
    ctx.clearAutoSession(session.token)
    const remaining = sessions.getUserState(user).activeCount
    if (remaining === 0) {
      void pool.sleep(user, 'logout').catch((err) => {
        if (err instanceof TaskBusy) return
        console.error('LOGOUT_SLEEP_ERROR', user, err instanceof Error ? err.message : String(err))
      })
    }
    return reply
      .code(303)
      .header('set-cookie', sessions.buildClearCookie())
      .header('clear-site-data', '"cache", "storage"')
      .header('location', config.autoLoginUser && !oauth ? '/_ac/' : '/_ac/login')
      .send('')
  })
}
