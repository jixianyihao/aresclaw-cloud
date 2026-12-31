import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { proxyHttpToSandbox, proxyWsToSandbox } from '../../proxy/reverse-proxy.js'
import type { ServerContext } from '../context.js'
import type { UserSession } from '../../auth/sessions.js'
import { isSandboxOriginAllowed, parseSandboxContext, portalPath } from '../sandbox-route.js'
import { authenticateWeb } from './auth.js'
import { logWarn } from '../log.js'

function onUnavailable(ctx: ServerContext, session: UserSession, sandboxId: string, cubeId?: string) {
  if (!cubeId) return undefined
  const { pool, sessions, lifecycle } = ctx.deps
  return async () => {
    if (lifecycle && !lifecycle.ready) return null
    try {
      return await pool.recoverLost(session.user, sandboxId, sessions.dshGrant(session), cubeId)
    } catch {
      logWarn('SANDBOX_RECOVERY_UNAVAILABLE', { sandboxId })
      return null
    }
  }
}

/**
 * Streaming pass-through plugin for native `dsh web` HTTP reverse proxy.
 * Uses `reply.hijack()` with a no-op content-type parser for zero-buffer streaming.
 */
export async function proxyRoutes(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const { sessions, pool } = ctx.deps

  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (_req, _payload, done) => done(null))

  app.all('/*', async (req, reply) => {
    const auth = await authenticateWeb(req.raw, reply, ctx)
    if (!auth) return reply
    const { session, expectedOrigin } = auth

    const url = new URL(req.raw.url || '/', expectedOrigin)
    const route = parseSandboxContext(req.raw, url, session.user)
    const sandboxId = route.sandboxId
    if (sandboxId !== session.user && typeof pool.assertOwnedSandbox === 'function') {
      await pool.assertOwnedSandbox(session.user, sandboxId)
    }

    const isMutatingWork = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS'
    let active
    let releaseWork: (() => void) | undefined
    if (isMutatingWork && typeof pool.beginWebWork === 'function') {
      let closedEarly = false
      // Node can destroy the request stream after reading a complete body while the reply is still pending.
      const isClosed = () => closedEarly || (req.raw.destroyed && !req.raw.complete) ||
        reply.raw.destroyed || reply.raw.writableEnded || reply.raw.closed
      if (isClosed()) return reply
      const onEarlyClose = () => { closedEarly = true }
      reply.raw.once('close', onEarlyClose)
      req.raw.once('aborted', onEarlyClose)
      try {
        const work = await pool.beginWebWork(session.user, sandboxId, isClosed)
        releaseWork = work?.release
        if (work && !isClosed()) active = await work.resolveActive(sessions.dshGrant(session))
        if (isClosed()) {
          releaseWork?.()
          return reply
        }
      } catch (err) {
        releaseWork?.()
        throw err
      } finally {
        reply.raw.off('close', onEarlyClose)
        req.raw.off('aborted', onEarlyClose)
      }
    } else {
      active = await ctx.resolveActive(session, sandboxId)
    }
    const innerPath = route.upstreamUrl.split('?', 1)[0]
    const navigation = req.method === 'GET' && (innerPath === '/' || innerPath === '/index.html')
    if (!active && navigation) {
      active = await pool.recoverLost?.(session.user, sandboxId, sessions.dshGrant(session))
    }
    if (!active) {
      releaseWork?.()
      const portalUrl = portalPath('/_ac/', sandboxId !== session.user ? sandboxId : undefined)
      if (navigation) {
        return reply.code(303).header('location', portalUrl).send('')
      }
      return reply.code(503).send({ error: 'sandbox-sleeping', portal: portalUrl })
    }
    reply.hijack()
    if (releaseWork) {
      if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) {
        releaseWork()
        return
      }
      reply.raw.once('close', releaseWork)
    }
    try {
      proxyHttpToSandbox(req.raw, reply.raw, active.handle, active.dshCookie, {
        onUnavailable: onUnavailable(ctx, session, sandboxId, active.handle.cubeSandboxId),
        targetUrl: route.mode === 'path' ? route.upstreamUrl : undefined,
        sandboxBasePath: route.basePath || undefined,
        sandboxId: sandboxId !== session.user ? sandboxId : undefined,
        onActivity: (key) => {
          sessions.touch(session.user)
          pool.recordActivity?.(key)
        },
        onUnauthorized: cookie => pool.rejectWebCookie(sessions.dshGrant(session), cookie, sandboxId),
      })
    } catch (err) {
      releaseWork?.()
      throw err
    }
  })
}

/** Native WebSocket upgrade handler attached directly to the underlying http(s).Server. */
export function createUpgradeHandler(ctx: ServerContext) {
  const { sessions, pool, lifecycle } = ctx.deps

  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const expectedOrigin = ctx.resolveExpectedOrigin(req)
    const rawUrl = req.url || '/'
    if (
      !rawUrl.startsWith('/') ||
      rawUrl.startsWith('//') ||
      rawUrl.includes('\\') ||
      rawUrl.startsWith('/_ac/') ||
      req.method !== 'GET' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !isSandboxOriginAllowed(req, expectedOrigin) ||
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
    const route = parseSandboxContext(req, wsUrl, session.user)
    const sandboxId = route.sandboxId
    if (sandboxId !== session.user && typeof pool.assertOwnedSandbox === 'function') {
      await pool.assertOwnedSandbox(session.user, sandboxId)
    }
    lifecycle?.trackSocket(socket)
    let wsClosedEarly = false
    let releaseWs: (() => Promise<void>) | undefined
    socket.once('close', () => {
      wsClosedEarly = true
      void releaseWs?.()
    })
    let active
    try {
      const work = typeof pool.beginWs === 'function' ? await pool.beginWs(session.user, sandboxId) : undefined
      releaseWs = work?.release
      if (!wsClosedEarly && !socket.destroyed) {
        active = work ? await work.resolveActive(sessions.dshGrant(session)) : await ctx.resolveActive(session, sandboxId)
      }
    } catch (err) {
      await releaseWs?.()
      throw err
    }
    if (!active || wsClosedEarly || socket.destroyed || (lifecycle && !lifecycle.ready)) {
      void releaseWs?.()
      socket.destroy()
      return
    }
    try {
      proxyWsToSandbox(req, socket, head, active.handle, active.dshCookie, {
        onUnavailable: onUnavailable(ctx, session, sandboxId, active.handle.cubeSandboxId),
        targetUrl: route.mode === 'path' ? route.upstreamUrl : undefined,
        onWsCountChange: (key, delta) => {
          if (!releaseWs) pool.adjustWsCount(key, delta)
          if (delta > 0) {
            sessions.touch(session.user)
            pool.recordActivity?.(key)
          }
        },
        onUnauthorized: cookie => pool.rejectWebCookie(sessions.dshGrant(session), cookie, sandboxId),
      })
    } catch (err) {
      void releaseWs?.()
      throw err
    }
  }
}
