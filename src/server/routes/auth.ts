import formbody from '@fastify/formbody'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { IncomingMessage } from 'node:http'
import { TaskBusy } from '../../agent/native.js'
import { OAuthStateUnavailable } from '../../auth/sessions.js'
import { PORTAL_CSP, renderLoginHtml, type ServerContext } from '../context.js'
import { isSandboxOriginAllowed, parseSandboxContext, portalPath } from '../sandbox-route.js'

/** Only page loads redirect. API calls must report expiration to the current tab. */
function loginRequired(req: IncomingMessage, reply: FastifyReply, ctx: ServerContext) {
  const unauthorized = () => reply.code(401).send({ error: 'login-required' })
  if (req.method !== 'GET') return unauthorized()
  const url = new URL(req.url || '/', ctx.resolveExpectedOrigin(req))
  if (url.pathname.startsWith('/_ac/api/')) return unauthorized()
  const { config } = ctx.deps
  const route = parseSandboxContext(req, url, '', config.workspaceDomain)
  const page = route.upstreamUrl.split('?', 1)[0]!
  if (!['/', '/_ac', '/_ac/'].includes(page) && !(route.sandboxId && page === '/index.html')) return unauthorized()
  const origin = route.mode === 'subdomain' ? config.publicOrigin : undefined
  return reply.code(303).header('location', portalPath('/_ac/login', route.sandboxId, origin)).send('')
}

/** Portal and HTTP proxy share one origin check and one session refresh policy. */
export async function authenticateWeb(req: IncomingMessage, reply: FastifyReply, ctx: ServerContext) {
  const { config, sessions } = ctx.deps
  const expectedOrigin = ctx.resolveExpectedOrigin(req)
  if (!isSandboxOriginAllowed(req, expectedOrigin, config.workspaceDomain)) {
    reply.code(403).send('')
    return
  }
  const session = await ctx.resolveSession(req)
  if (session && !session.oauth) return { session, expectedOrigin }
  if (session) {
    try {
      if (await sessions.refreshOAuth(session, req, reply.raw)) return { session, expectedOrigin }
      reply.code(503).header('retry-after', '1').send({ error: 'oauth-refresh-busy' })
      return
    } catch (err) {
      if (err instanceof OAuthStateUnavailable) throw err
      await sessions.revoke(session.token)
      reply.raw.setHeader('set-cookie', sessions.buildClearCookie())
    }
  }
  loginRequired(req, reply, ctx)
  return
}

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
        const { grant, clearCookie, sandboxId } = await oauth.finish(req.raw, url)
        const session = sessions.create(grant.user, sessions.readCookie(req.raw))
        session.oauth = grant
        return reply
          .code(303)
          .header('set-cookie', [clearCookie, sessions.buildSetCookie(session.token)])
          .header('clear-site-data', '"cache", "storage"')
          .header('location', portalPath('/_ac/', sandboxId))
          .send('')
      } catch {
        return reply.code(401).send({ error: 'oauth-login-failed' })
      }
    })
  }

  app.get('/_ac/login', async (req, reply) => {
    const url = new URL(req.raw.url || '/_ac/login', ctx.resolveExpectedOrigin(req.raw))
    const { sandboxId, mode } = parseSandboxContext(req.raw, url, '', config.workspaceDomain)
    if (mode === 'subdomain' && config.publicOrigin && new URL(config.publicOrigin).host !== req.headers.host) {
      return reply.code(303).header('location', portalPath('/_ac/login', sandboxId, config.publicOrigin)).send('')
    }
    if (await ctx.resolveSession(req.raw)) {
      return reply.code(303).header('location', portalPath('/_ac/', sandboxId)).send('')
    }
    if (oauth) {
      reply.hijack()
      await oauth.begin(reply.raw, sandboxId || undefined).catch(() => {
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
    const url = new URL(req.raw.url || '/_ac/login', expectedOrigin)
    const { sandboxId } = parseSandboxContext(req.raw, url, '', config.workspaceDomain)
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
      .header('location', portalPath('/_ac/', sandboxId))
      .send('')
  })

  app.post('/_ac/logout', async (req, reply) => {
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    if (!isSandboxOriginAllowed(req.raw, expectedOrigin, config.workspaceDomain)) {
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
