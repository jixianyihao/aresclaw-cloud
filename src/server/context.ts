import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { AppConfig } from '../config.js'
import type { AccountStore } from '../auth/accounts.js'
import type { WebOAuth } from '../auth/web-oauth.js'
import { OAuthStateUnavailable, type SessionStore, type UserSession } from '../auth/sessions.js'
import type { GatewayCache } from '../storage/redis.js'
import type { StorageBackend } from '../storage/types.js'
import type { AccountSandboxPool } from '../runtime/pool.js'
import type { ClusterRuntimeRegistry } from '../runtime/factory.js'
import { OwnerBusy } from '../agent/db.js'
import type { AgentApi } from '../agent/http.js'
import { TaskBusy } from '../agent/native.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { BusinessTemplates } from '../agent/templates.js'
import type { GatewayLifecycle } from './lifecycle.js'
import { logError } from './log.js'
import type { GatewayMetrics } from './metrics.js'
import { sendJson } from './portal-api.js'
import { loadWebAssets } from './web-assets.js'

export function writeDomainError(res: ServerResponse, err: unknown, metrics?: GatewayMetrics): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  if (err && typeof err === 'object' && 'validation' in err && (err as { validation?: unknown }).validation) {
    const msg = err instanceof Error ? err.message : 'invalid-request'
    sendJson(res, 400, { error: 'invalid-request', message: msg })
    return
  }
  if (err instanceof TaskBusy) {
    sendJson(res, 409, { error: err.message })
    return
  }
  if (err instanceof OwnerBusy) {
    res.setHeader('Retry-After', '2')
    sendJson(res, 503, { error: err.message })
    return
  }
  if (err instanceof Error) {
    const statusCode = (err as { statusCode?: number }).statusCode
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      if (err.message === 'sandbox-quota-exceeded' || err.message === 'sandbox-restore-limit') {
        metrics?.recordQuotaRejection()
      }
      sendJson(res, statusCode, { error: err.message })
      return
    }
    if (err instanceof OAuthStateUnavailable || err.message === 'oauth-refresh-busy') {
      res.setHeader('Retry-After', '1')
      sendJson(res, 503, { error: err.message })
      return
    }
    if (err.message === 'sandbox-quota-exceeded' || err.message === 'sandbox-restore-limit') {
      metrics?.recordQuotaRejection()
      res.setHeader('Retry-After', '5')
      sendJson(res, 429, { error: err.message })
      return
    }
    if (err.message === 'sandbox-pause-unavailable') {
      sendJson(res, 409, { error: err.message })
      return
    }
  }
  logError('HTTP_ERROR', undefined, err)
  sendJson(res, 500, { error: 'internal-error' })
}

export interface AppServerDeps {
  config: AppConfig
  accounts: AccountStore
  oauth?: WebOAuth
  sessions: SessionStore
  storage: StorageBackend
  agent?: AgentApi
  lifecycle?: GatewayLifecycle
  pool: AccountSandboxPool
  clusters?: ClusterRuntimeRegistry
  governance?: UserGovernanceStore
  templates?: BusinessTemplates
  adminToken?: string
  cache?: GatewayCache
  checkReady?: () => Promise<boolean>
  getQueueMetrics?: () => Promise<{ queuedRuns: number; oldestQueuedRunAgeSec: number }>
  metrics?: GatewayMetrics
}

export const PORTAL_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

function buildPortalPolicy(endpoint?: string): string {
  const url = endpoint && URL.parse(endpoint)
  if (!url || url.protocol !== 'https:' || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(url.hostname)) return PORTAL_CSP
  return PORTAL_CSP + "; connect-src 'self' " + url.origin
}

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
}

const loginHtmlCache = new Map<string, string>()

export function renderLoginHtml(publicDir: string, errorMessage?: string): Buffer {
  const fullPath = path.join(publicDir, 'login.html')
  let raw = loginHtmlCache.get(fullPath)
  if (!raw) {
    raw = fs.readFileSync(fullPath, 'utf8')
    loginHtmlCache.set(fullPath, raw)
  }
  const banner = errorMessage
    ? `<p class="error" role="alert">${errorMessage.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`
    : ''
  return Buffer.from(raw.replace('<!--ERROR_SLOT-->', banner), 'utf8')
}

export function createServerContext(deps: AppServerDeps) {
  const { config, sessions, pool, oauth, lifecycle } = deps
  if (oauth) sessions.useWebOAuth(oauth)
  const portalCsp = config.s3?.presignEnabled === false
    ? PORTAL_CSP
    : buildPortalPolicy(process.env.ARES_S3_PRESIGN_ENDPOINT || config.s3?.endpoint)
  const observeTurns = Boolean(lifecycle || (config.cube && process.env.ARES_WORKSPACE_POLICIES === '1'))
  const webTemplate = config.cube?.template
  const serveWebAsset = loadWebAssets(config.webAssets, webTemplate)
  let autoSession: UserSession | undefined

  const getOrRefreshAutoSession = (): UserSession | undefined => {
    if (!config.autoLoginUser) return undefined
    const existing = autoSession ? sessions.getByToken(autoSession.token) : undefined
    if (existing) return existing
    autoSession = sessions.create(config.autoLoginUser)
    return autoSession
  }

  const clearAutoSession = (token: string) => {
    if (autoSession?.token === token) autoSession = undefined
  }

  const resolveSession = async (req: IncomingMessage): Promise<UserSession | undefined> => {
    const session = await sessions.getSharedSession(req)
    if (oauth) return session?.oauth ? session : undefined
    return session ?? getOrRefreshAutoSession()
  }

  const resolveActive = async (session: UserSession, sandboxId = session.user) => {
    const grant = sessions.dshGrant(session)
    if (typeof pool.resolveActive === 'function') return pool.resolveActive(session.user, grant, sandboxId)
    return pool.getActive(session.user, grant, sandboxId)
  }

  const resolveStatus = async (user: string, sandboxId = user) => {
    if (typeof pool.getSharedStatus === 'function') return pool.getSharedStatus(user, sandboxId, 'summary')
    return pool.getStatus(sandboxId)
  }

  const reconnect = async (session: UserSession, sandboxId = session.user) => {
    const { user } = session
    const grant = sessions.dshGrant(session)
    if (typeof pool.rebindRunning === 'function') return pool.rebindRunning(user, grant, sandboxId)
    const status = await resolveStatus(user, sandboxId)
    if (status.state !== 'running') return null
    return pool.getActive(user, grant, sandboxId) ?? pool.rebindExisting(user, grant, sandboxId)
  }

  const resolveExpectedOrigin = (req: IncomingMessage): string => {
    if (config.publicOrigin) return config.publicOrigin
    const proto = config.tlsCertPath ? 'https' : 'http'
    return `${proto}://${req.headers.host || `${config.host}:${config.port}`}`
  }

  return {
    deps,
    metrics: deps.metrics,
    portalCsp,
    observeTurns,
    webAssetsEnabled: Boolean(webTemplate && config.webAssets),
    serveWebAsset,
    clearAutoSession,
    resolveSession,
    resolveActive,
    resolveStatus,
    reconnect,
    resolveExpectedOrigin,
  }
}

export type ServerContext = ReturnType<typeof createServerContext>
