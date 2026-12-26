import type { IncomingMessage } from 'node:http'

export interface WorkspaceRouteContext {
  workspaceId: string
  mode: 'default' | 'subdomain' | 'path' | 'query'
  /** Upstream path+query to send to DSH (stripped of /w/{id} prefix when mode === 'path'). */
  upstreamUrl: string
  /** Browser path prefix ('/w/{id}' when mode === 'path', '' otherwise). */
  basePath: string
}

const VALID_WS_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/
const VALID_SUBDOMAIN_LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/

export function isValidWorkspaceId(value: string): boolean {
  return VALID_WS_ID.test(value)
}

function requestHostname(req: IncomingMessage): string {
  const raw = (req.headers.host ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 0 ? raw.slice(0, end + 1) : raw
  }
  return raw.split(':', 1)[0]!
}

/**
 * Resolve target workspace strictly from request Host (per-project subdomain),
 * explicit path prefix (/w/{workspace_id}/...), or portal API ?ws= query.
 * NEVER reads a shared active-project Cookie (prevents multi-tab cross-talk).
 */
export function parseWorkspaceContext(
  req: IncomingMessage,
  url: URL,
  defaultUser: string,
  workspaceDomain?: string,
): WorkspaceRouteContext {
  const domain = workspaceDomain?.trim().toLowerCase().replace(/^\.+/, '')
  if (domain) {
    const host = requestHostname(req)
    const suffix = '.' + domain
    if (host.endsWith(suffix)) {
      const label = host.slice(0, -suffix.length)
      if (VALID_SUBDOMAIN_LABEL.test(label)) {
        return {
          workspaceId: label,
          mode: 'subdomain',
          upstreamUrl: url.pathname + url.search,
          basePath: '',
        }
      }
    }
  }

  const pathMatch = /^\/w\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,31})(\/.*)?$/.exec(url.pathname)
  if (pathMatch) {
    const workspaceId = pathMatch[1]!
    const innerPath = pathMatch[2] || '/'
    return {
      workspaceId,
      mode: 'path',
      upstreamUrl: innerPath + url.search,
      basePath: '/w/' + workspaceId,
    }
  }

  if (url.pathname.startsWith('/_ac/api/')) {
    const ws = url.searchParams.get('ws')?.trim()
    if (ws && VALID_WS_ID.test(ws)) {
      return {
        workspaceId: ws,
        mode: 'query',
        upstreamUrl: url.pathname + url.search,
        basePath: '',
      }
    }
  }

  return {
    workspaceId: defaultUser,
    mode: 'default',
    upstreamUrl: url.pathname + url.search,
    basePath: '',
  }
}

export function workspaceEntryUrl(
  workspaceId: string,
  ownerSub: string,
  publicOrigin?: string,
  workspaceDomain?: string,
): string {
  if (workspaceId === ownerSub) return '/'
  const domain = workspaceDomain?.trim().toLowerCase().replace(/^\.+/, '')
  if (domain && VALID_SUBDOMAIN_LABEL.test(workspaceId)) {
    const parsed = publicOrigin ? URL.parse(publicOrigin) : null
    const proto = parsed?.protocol ?? 'https:'
    const port = parsed?.port ? ':' + parsed.port : ''
    return `${proto}//${workspaceId}.${domain}${port}/`
  }
  return `/w/${encodeURIComponent(workspaceId)}/`
}

export function isWorkspaceOriginAllowed(
  req: IncomingMessage,
  expectedOrigin: string,
  workspaceDomain?: string,
): boolean {
  const origin = req.headers.origin
  if (origin) {
    if (origin !== expectedOrigin) {
      const domain = workspaceDomain?.trim().toLowerCase().replace(/^\.+/, '')
      if (!domain) return false
      const parsedOrigin = URL.parse(origin)
      const parsedExpected = URL.parse(expectedOrigin)
      if (!parsedOrigin || !parsedExpected) return false
      if (parsedOrigin.protocol !== parsedExpected.protocol || parsedOrigin.port !== parsedExpected.port) return false
      const suffix = '.' + domain
      const host = parsedOrigin.hostname.toLowerCase()
      if (!host.endsWith(suffix)) return false
      const label = host.slice(0, -suffix.length)
      if (!VALID_SUBDOMAIN_LABEL.test(label)) return false
    }
  }
  const secFetchSite = req.headers['sec-fetch-site']
  if (secFetchSite === 'cross-site') {
    const isNavGet = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate'
    if (!isNavGet) return false
  }
  return true
}
