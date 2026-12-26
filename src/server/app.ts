import type { AgentApi } from '../agent/http.js'
import { OwnerBusy } from '../agent/db.js'
import { TaskBusy } from '../agent/native.js'
import { loadWebAssets } from './web-assets.js'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { AppConfig } from '../config.js'
import type { AccountStore } from '../auth/accounts.js'
import type { WebOAuth } from '../auth/web-oauth.js'
import { isSameOriginAllowed, type SessionStore, type UserSession } from '../auth/sessions.js'
import type { StorageBackend } from '../storage/types.js'
import type { AccountSandboxPool } from '../runtime/pool.js'
import { proxyHttpToSandbox, proxyWsToSandbox } from '../proxy/reverse-proxy.js'
import { handlePortalApi, sendJson } from './portal-api.js'
import type { GatewayFleet, LocalRoute } from './fleet.js'
import { watchTurns } from './fleet-events.js'
import { handlePresign } from './presign.js'

export interface AppServerDeps {
  config: AppConfig
  accounts: AccountStore
  oauth?: WebOAuth
  sessions: SessionStore
  storage: StorageBackend
  agent?: AgentApi
  fleet?: GatewayFleet
  pool: AccountSandboxPool
}

const PORTAL_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

function portalPolicy(endpoint?: string) {
  const url = endpoint && URL.parse(endpoint)
  if (!url || url.protocol !== 'https:' || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(url.hostname)) return PORTAL_CSP
  return PORTAL_CSP + "; connect-src 'self' " + url.origin
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
}

async function readFormBody(req: IncomingMessage, maxBytes = 4096): Promise<URLSearchParams> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.byteLength
    if (size > maxBytes) throw new Error('form-too-large')
    chunks.push(buf)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

function serveStaticFile(res: ServerResponse, filePath: string, contentType: string, csp?: string): void {
  const data = fs.readFileSync(filePath)
  const headers: http.OutgoingHttpHeaders = {
    'content-type': contentType,
    'content-length': String(data.byteLength),
    'cache-control': 'no-store',
  }
  if (csp) headers['content-security-policy'] = csp
  res.writeHead(200, headers)
  res.end(data)
}

function renderLoginHtml(publicDir: string, errorMessage?: string): Buffer {
  const raw = fs.readFileSync(path.join(publicDir, 'login.html'), 'utf8')
  const banner = errorMessage
    ? `<p class="error" role="alert">${errorMessage.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`
    : ''
  return Buffer.from(raw.replace('<!--ERROR_SLOT-->', banner), 'utf8')
}

export function createAresClawServer(deps: AppServerDeps): http.Server | https.Server {
  const { config, accounts, sessions, storage, pool, oauth, fleet } = deps
  if (oauth) sessions.useWebOAuth(oauth)
  const portalCsp = portalPolicy(process.env.ARES_S3_PRESIGN_ENDPOINT || config.s3?.endpoint)
  const observeTurns = Boolean(fleet || (config.cube && process.env.ARES_WORKSPACE_POLICIES === '1'))
  const webTemplate = config.cube?.template ?? config.e2b?.template
  const serveWebAsset = loadWebAssets(config.webAssets, webTemplate)
  let autoSession: UserSession | undefined

  const getOrRefreshAutoSession = (): UserSession | undefined => {
    if (!config.autoLoginUser) return undefined
    const existing = autoSession ? sessions.getByToken(autoSession.token) : undefined
    if (existing) return existing
    autoSession = sessions.create(config.autoLoginUser)
    return autoSession
  }

  const resolveSession = async (req: IncomingMessage): Promise<UserSession | undefined> => {
    const session = fleet ? await sessions.getSharedSession(req) : sessions.getFromRequest(req)
    if (oauth) return session?.oauth ? session : undefined
    return session ?? getOrRefreshAutoSession()
  }

  // Reattach only the VM recorded as running. A closed tab must never start a new
  // ephemeral job, undo a manual sleep or replay a prompt.
  const reconnect = async (session: UserSession, route: LocalRoute) => {
    const { user, oauth: grant } = session
    if (typeof route === 'object' && !await pool.recoverExisting(user, route.detached)) return null
    if (route === 'unowned' || pool.getStatus(user).state !== 'running') return null
    return pool.getActive(user, grant) ?? pool.rebindExisting(user, grant)
  }

  const resolveExpectedOrigin = (req: IncomingMessage): string => {
    if (config.publicOrigin) return config.publicOrigin
    const proto = config.tlsCertPath ? 'https' : 'http'
    return `${proto}://${req.headers.host || `${config.host}:${config.port}`}`
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setSecurityHeaders(res)
    const rawUrl = req.url || '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      res.writeHead(400).end()
      return
    }

    const expectedOrigin = resolveExpectedOrigin(req)
    const url = new URL(rawUrl, expectedOrigin)
    const { pathname } = url
    const method = req.method || 'GET'

    if (fleet && pathname !== '/_ac/health') {
      if (!fleet.ready) {
        res.setHeader('Retry-After', '1')
        return sendJson(res, 503, { error: 'gateway-draining' })
      }
      fleet.trackResponse(res)
    }
    if (pathname === '/_ac/ready' && method === 'GET') return sendJson(res, 200, { ok: true })

    // Machine credentials must never enter the Web reverse proxy or fall back to an auto-login.
    if (/^\/v1\/(agent|artifacts)(\/|$)/.test(pathname)) {
      if (!deps.agent) return sendJson(res,404,{error:'agent-api-disabled'})
      if (fleet && /^\/v1\/agent\/(?:sandbox|sessions|runs)(\/|$)/.test(pathname)) {
        if (!fleet.accept(req)) return sendJson(res, 403, { error: 'invalid-hop' })
        return deps.agent.serve(req, res, url, pool, async (account, workspaceId, body) => {
          // AgentApi supplies this account only after it verifies the bearer and required scope.
          const route = await fleet.route(req, { res, workspaceId, body }, account)
          // Session and streaming handlers use pool.use(), which also reattaches detached VMs.
          if (!workspaceId && typeof route === 'object' && !await pool.recoverExisting(account, route.detached)) throw new OwnerBusy()
          return route === 'forwarded'
        })
      }
      return deps.agent.serve(req, res, url, pool)
    }

    // Public health endpoint (contains zero sensitive details).
    if (pathname === '/_ac/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, mode: config.mode, storage: config.storageMode })
      return
    }

    // Static assets needed by login/portal/DSH activity overlay.
    if (pathname === '/_ac/portal.css' && method === 'GET') {
      serveStaticFile(res, path.join(config.publicDir, 'portal.css'), 'text/css; charset=utf-8')
      return
    }
    if (pathname === '/_ac/portal.js' && method === 'GET') {
      serveStaticFile(res, path.join(config.publicDir, 'portal.js'), 'text/javascript; charset=utf-8')
      return
    }
    if (pathname === '/_ac/activity.mjs' && method === 'GET') {
      serveStaticFile(res, path.join(config.publicDir, 'activity.mjs'), 'text/javascript; charset=utf-8')
      return
    }
    if (pathname === '/_ac/http-compat.js' && method === 'GET') {
      serveStaticFile(res, path.join(config.publicDir, 'http-compat.js'), 'text/javascript; charset=utf-8')
      return
    }

    // The provider redirects across origins. Bind the code to the initiating browser before creating a session.
    if (oauth && pathname === '/_ac/oauth/callback' && method === 'GET') {
      try {
        const { grant, clearCookie } = await oauth.finish(req, url)
        const session = sessions.create(grant.user, sessions.readCookie(req))
        session.oauth = grant
        res.writeHead(303, {
          'set-cookie': [clearCookie, sessions.buildSetCookie(session.token)],
          'clear-site-data': '"cache", "storage"',
          location: '/_ac/',
        }).end()
      } catch {
        sendJson(res, 401, { error: 'oauth-login-failed' })
      }
      return
    }

    // Login page & submit.
    if (pathname === '/_ac/login' && method === 'GET') {
      if (await resolveSession(req)) {
        res.writeHead(303, { location: '/_ac/', 'content-length': '0' }).end()
        return
      }
      if (oauth) {
        await oauth.begin(res).catch(() => sendJson(res, 502, { error: 'oauth-provider-unavailable' }))
        return
      }
      const html = renderLoginHtml(config.publicDir)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.byteLength),
        'content-security-policy': PORTAL_CSP,
      })
      res.end(html)
      return
    }

    if (pathname === '/_ac/login' && method === 'POST') {
      if (oauth) return sendJson(res, 405, { error: 'oauth-login-required' })
      if (req.headers.origin && req.headers.origin !== expectedOrigin && req.headers.origin !== 'null') {
        res.writeHead(403).end()
        return
      }
      if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')) {
        res.writeHead(415).end()
        return
      }
      const ip = req.socket.remoteAddress || 'unknown'
      if (sessions.isRateLimited(ip)) {
        const html = renderLoginHtml(config.publicDir, '尝试次数过多，请 1 分钟后再试')
        res.writeHead(429, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PORTAL_CSP }).end(html)
        return
      }
      const form = await readFormBody(req)
      const user = (form.get('user') || '').trim()
      const pass = form.get('pass') || ''
      if (!accounts.verify(user, pass)) {
        sessions.recordFailure(ip)
        const html = renderLoginHtml(config.publicDir, '账号或口令有误')
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PORTAL_CSP }).end(html)
        return
      }
      sessions.clearFailures(ip)
      const oldToken = sessions.readCookie(req)
      const session = await sessions.createPassword(user, oldToken)
      res.writeHead(303, {
        'set-cookie': sessions.buildSetCookie(session.token),
        'clear-site-data': '"cache", "storage"',
        location: '/_ac/',
        'content-length': '0',
      })
      res.end()
      return
    }

    // Enforce same-origin for all remaining requests.
    if (!isSameOriginAllowed(req, expectedOrigin)) {
      res.writeHead(403).end()
      return
    }

    if (fleet && !fleet.accept(req, sessions)) return sendJson(res, 403, { error: 'invalid-hop' })
    const session = await resolveSession(req)
    if (!session) {
      if (method === 'GET' && (pathname === '/' || pathname === '/_ac' || pathname === '/_ac/')) {
        res.writeHead(303, { location: '/_ac/login', 'content-length': '0' }).end()
        return
      }
      sendJson(res, 401, { error: 'login-required' })
      return
    }

    // Release assets are identical on every replica. Avoid an extra gateway hop for each bundle.
    if (fleet && !session.oauth?.expired() && serveWebAsset(req, res)) return
    const route = fleet ? await fleet.route(req, { res }, session.user, sessions) : 'local'
    if (route === 'forwarded') return

    if (session.oauth && pathname !== '/_ac/logout') {
      try {
        await sessions.refreshOAuth(session, req, res)
      } catch {
        await sessions.revoke(session.token)
        res.setHeader('set-cookie', sessions.buildClearCookie())
        return sendJson(res, 401, { error: 'login-required' })
      }
    }
    if (serveWebAsset(req, res)) return

    if (pathname === '/_ac/logout' && method === 'POST') {
      const user = session.user
      await sessions.revoke(session.token)
      if (autoSession?.token === session.token) autoSession = undefined
      const remaining = sessions.getUserState(user).activeCount
      if (remaining === 0) {
        // Trigger graceful flush-and-sleep in background immediately on last logout.
        void pool.sleep(user, 'logout').catch((err) => {
          if (err instanceof TaskBusy) return
          console.error('LOGOUT_SLEEP_ERROR', user, err instanceof Error ? err.message : String(err))
        })
      }
      res.writeHead(303, {
        'set-cookie': sessions.buildClearCookie(),
        'clear-site-data': '"cache", "storage"',
        location: config.autoLoginUser && !oauth ? '/_ac/' : '/_ac/login',
        'content-length': '0',
      })
      res.end()
      return
    }

    if (pathname === '/_ac') {
      res.writeHead(303, { location: '/_ac/', 'content-length': '0' }).end()
      return
    }
    if (pathname === '/_ac/' && method === 'GET') {
      serveStaticFile(res, path.join(config.publicDir, 'portal.html'), 'text/html; charset=utf-8', portalCsp)
      return
    }

    if (pathname.startsWith('/_ac/api/')) {
      if (fleet && pathname === '/_ac/api/state' && method === 'GET' && url.searchParams.has('connection')) {
        const state = pool.getStatus(session.user).state
        if (route === 'local' && state === 'sleeping') throw new OwnerBusy()
        const reconnect = typeof route === 'object' ||
          (route === 'local' && state === 'running' && !pool.getActive(session.user, session.oauth))
        return sendJson(res, 200, { fleet: true, reconnect, sandbox: { state } })
      }
      if (fleet && pathname === '/_ac/api/reconnect' && method === 'POST') {
        const active = await reconnect(session, route)
        return sendJson(res, active ? 200 : 409, { connected: Boolean(active) })
      }
      if (await handlePresign(req, res, url, session.user, storage)) return
      const handled = await handlePortalApi(req, res, url, session.user, {
        pool, storage, sessions, oauth: session.oauth, webAssets: Boolean(webTemplate && config.webAssets),
      })
      if (!handled) sendJson(res, 404, { error: 'not-found' })
      return
    }

    if (pathname.startsWith('/_ac/')) {
      sendJson(res, 404, { error: 'not-found' })
      return
    }

    // All remaining routes belong to the user's running native `dsh web` sandbox.
    const active = route === 'local' ? pool.getActive(session.user, session.oauth) : null
    if (!active) {
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(303, { location: '/_ac/', 'content-length': '0' }).end()
        return
      }
      sendJson(res, 503, { error: 'sandbox-sleeping', portal: '/_ac/' })
      return
    }

    proxyHttpToSandbox(req, res, active.handle, active.dshCookie, {
      onActivity: (u) => { sessions.touch(u) },
      onUnauthorized: () => pool.rejectWebCookie(session.oauth, active.dshCookie),
    })
  }

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent && err instanceof Error) {
        if (err.message === 'sandbox-quota-exceeded' || err.message === 'workspace-restore-limit') {
          res.setHeader('Retry-After', '5')
          return sendJson(res, 429, { error: err.message })
        }
        if (err.message === 'workspace-pause-unavailable') return sendJson(res, 409, { error: err.message })
      }
      if (!res.headersSent && err instanceof TaskBusy) return sendJson(res,409,{ error:err.message })
      if (!res.headersSent && err instanceof OwnerBusy) {
        res.setHeader('Retry-After','2')
        return sendJson(res,503,{error:err.message})
      }
      console.error('HTTP_ERROR', err instanceof Error ? err.message : String(err))
      if (!res.headersSent) sendJson(res, 500, { error: 'internal-error' })
      else res.destroy()
    })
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

  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const expectedOrigin = resolveExpectedOrigin(req)
    const rawUrl = req.url || '/'
    if (
      !rawUrl.startsWith('/') ||
      rawUrl.startsWith('//') ||
      rawUrl.includes('\\') ||
      rawUrl.startsWith('/_ac/') ||
      req.method !== 'GET' ||
      /^\/v1\/(agent|artifacts)(\/|$)/.test(rawUrl) ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !isSameOriginAllowed(req, expectedOrigin) ||
      (fleet && (!fleet.ready || !fleet.accept(req, sessions)))
    ) {
      socket.destroy()
      return
    }
    const session = await resolveSession(req)
    if (!session || socket.destroyed) {
      socket.destroy()
      return
    }
    fleet?.trackSocket(socket)
    const route = fleet ? await fleet.route(req, { socket, head }, session.user, sessions) : 'local'
    if (route === 'forwarded') return
    if (session.oauth?.expired()) return socket.destroy()
    const active = fleet ? await reconnect(session, route) : pool.getActive(session.user, session.oauth)
    if (!active || socket.destroyed || (fleet && !fleet.ready)) {
      socket.destroy()
      return
    }
    if (fleet && typeof route === 'object') await fleet.watchRecovered(socket, session.user)
    proxyWsToSandbox(req, socket, head, active.handle, active.dshCookie, {
      onDshFrame: observeTurns ? watchTurns(
        () => sessions.touch(session.user),
        () => {
          if (pool.getActive(session.user, session.oauth)?.handle !== active.handle) return
          void pool.turnCompleted(session.user).catch(() => console.error('TURN_SYNC_FAILED', session.user))
        },
      ) : undefined,
      onWsCountChange: (u, delta) => {
        pool.adjustWsCount(u, delta)
        if (delta > 0) sessions.touch(u)
      },
      onUnauthorized: () => pool.rejectWebCookie(session.oauth, active.dshCookie),
    })
  }
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    void upgrade(req, socket, head).catch(() => socket.destroy())
  })

  return server
}
