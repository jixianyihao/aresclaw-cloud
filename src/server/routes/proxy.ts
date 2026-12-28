import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { proxyHttpToSandbox, proxyWsToSandbox } from '../../proxy/reverse-proxy.js'
import { writeDomainError, type ServerContext } from '../context.js'
import { watchTurns } from '../fleet-events.js'
import { isSandboxOriginAllowed, parseSandboxContext, portalPath } from '../sandbox-route.js'
import { loginRequired } from './auth.js'

/**
 * Streaming pass-through plugin for machine Agent API (`/v1/agent/*`, `/v1/artifacts/*`),
 * warm static web assets, and native `dsh web` HTTP reverse proxy.
 * Uses `reply.hijack()` with a no-op content-type parser for zero-buffer streaming.
 */
export async function proxyRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const { config, sessions, pool, agent } = ctx.deps

  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (_req, _payload, done) => done(null))

  const serveAgent = async (req: { raw: IncomingMessage }, reply: import('fastify').FastifyReply) => {
    if (!agent) return reply.code(404).send({ error: 'agent-api-disabled' })
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    const url = new URL(req.raw.url || '/', expectedOrigin)
    reply.hijack()
    try {
      await agent.serve(req.raw, reply.raw, url, pool)
    } catch (err) {
      writeDomainError(reply.raw, err)
    }
  }

  app.all('/v1/agent', serveAgent)
  app.all('/v1/agent/*', serveAgent)
  app.all('/v1/artifacts', serveAgent)
  app.all('/v1/artifacts/*', serveAgent)

  app.all('/*', async (req, reply) => {
    const rawUrl = req.raw.url || '/'
    const expectedOrigin = ctx.resolveExpectedOrigin(req.raw)
    if (!isSandboxOriginAllowed(req.raw, expectedOrigin, config.workspaceDomain)) {
      return reply.code(403).send('')
    }

    const session = await ctx.resolveSession(req.raw)
    if (!session) return loginRequired(req.raw, reply, ctx)

    if (!session.oauth?.expired() && ctx.serveWebAsset(req.raw, reply.raw)) {
      reply.hijack()
      return
    }

    if (session.oauth) {
      try {
        await sessions.refreshOAuth(session, req.raw, reply.raw)
      } catch {
        await sessions.revoke(session.token)
        reply.raw.setHeader('set-cookie', sessions.buildClearCookie())
        return loginRequired(req.raw, reply, ctx)
      }
    }

    if (ctx.serveWebAsset(req.raw, reply.raw)) {
      reply.hijack()
      return
    }

    const url = new URL(rawUrl, expectedOrigin)
    const route = parseSandboxContext(req.raw, url, session.user, config.workspaceDomain)
    const sandboxId = route.sandboxId
    if (sandboxId !== session.user && typeof pool.assertOwnedSandbox === 'function') {
      await pool.assertOwnedSandbox(session.user, sandboxId)
    }

    const active = await ctx.resolveActive(session, sandboxId)
    if (!active) {
      const innerPath = route.upstreamUrl.split('?', 1)[0]
      const origin = route.mode === 'subdomain' ? config.publicOrigin : undefined
      const portalUrl = portalPath('/_ac/', sandboxId !== session.user ? sandboxId : undefined, origin)
      if (req.method === 'GET' && (innerPath === '/' || innerPath === '/index.html')) {
        return reply.code(303).header('location', portalUrl).send('')
      }
      return reply.code(503).send({ error: 'sandbox-sleeping', portal: portalUrl })
    }

    reply.hijack()
    proxyHttpToSandbox(req.raw, reply.raw, active.handle, active.dshCookie, {
      targetUrl: route.mode === 'path' ? route.upstreamUrl : undefined,
      sandboxBasePath: route.basePath || undefined,
      sandboxId: sandboxId !== session.user ? sandboxId : undefined,
      onActivity: (key) => {
        sessions.touch(session.user)
        pool.recordActivity?.(key)
      },
      onUnauthorized: () => pool.rejectWebCookie(session.oauth, active.dshCookie, sandboxId),
    })
  })
}

/** Native WebSocket upgrade handler attached directly to the underlying http(s).Server. */
export function createUpgradeHandler(ctx: ServerContext) {
  const { config, sessions, pool, lifecycle } = ctx.deps

  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const expectedOrigin = ctx.resolveExpectedOrigin(req)
    const rawUrl = req.url || '/'
    if (
      !rawUrl.startsWith('/') ||
      rawUrl.startsWith('//') ||
      rawUrl.includes('\\') ||
      rawUrl.startsWith('/_ac/') ||
      req.method !== 'GET' ||
      /^\/v1\/(agent|artifacts)(\/|$)/.test(rawUrl) ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !isSandboxOriginAllowed(req, expectedOrigin, config.workspaceDomain) ||
      (lifecycle && !lifecycle.ready)
    ) {
      socket.destroy()
      return
    }
    const session = await ctx.resolveSession(req)
    if (!session || socket.destroyed || session.oauth?.expired()) {
      socket.destroy()
      return
    }
    const wsUrl = new URL(rawUrl, expectedOrigin)
    const route = parseSandboxContext(req, wsUrl, session.user, config.workspaceDomain)
    const sandboxId = route.sandboxId
    if (sandboxId !== session.user && typeof pool.assertOwnedSandbox === 'function') {
      await pool.assertOwnedSandbox(session.user, sandboxId)
    }
    lifecycle?.trackSocket(socket)
    const active = await ctx.resolveActive(session, sandboxId)
    if (!active || socket.destroyed || (lifecycle && !lifecycle.ready)) {
      socket.destroy()
      return
    }
    proxyWsToSandbox(req, socket, head, active.handle, active.dshCookie, {
      targetUrl: route.mode === 'path' ? route.upstreamUrl : undefined,
      onDshFrame: ctx.observeTurns ? watchTurns(
        () => {
          sessions.touch(session.user)
          pool.recordActivity?.(sandboxId)
        },
        () => {
          void pool.turnCompleted(sandboxId).catch(() => console.error('TURN_SYNC_FAILED', sandboxId))
        },
      ) : undefined,
      onWsCountChange: (key, delta) => {
        pool.adjustWsCount(key, delta)
        if (delta > 0) {
          sessions.touch(session.user)
          pool.recordActivity?.(key)
        }
      },
      onUnauthorized: () => pool.rejectWebCookie(session.oauth, active.dshCookie, sandboxId),
    })
  }
}
