import type { IncomingMessage } from 'node:http'

export interface SandboxRouteContext {
  sandboxId: string
  mode: 'default' | 'subdomain' | 'path' | 'query'
  /** Upstream path+query to send to DSH (stripped of /w/{id} prefix when mode === 'path'). */
  upstreamUrl: string
  /** Browser path prefix ('/w/{id}' when mode === 'path', '' otherwise). */
  basePath: string
}

const VALID_SANDBOX_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/
const VALID_SUBDOMAIN_LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/

export function isValidSandboxId(value: string): boolean {
  return VALID_SANDBOX_ID.test(value)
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

function invalidTarget(): never {
  throw Object.assign(new Error('invalid-sandbox-id'), { statusCode: 400 })
}

// A stale or malformed selector must never turn into an operation on the default sandbox.
// Native DSH endpoints own their own query parameters.
function portalTarget(url: URL): string | undefined {
  if (!['/_ac', '/_ac/', '/_ac/login'].includes(url.pathname) && !url.pathname.startsWith('/_ac/api/')) return
  const params = url.searchParams
  for (const key of ['ws', 'workspace_id', 'workspaceId', 'sandboxId', 'cube_sandbox_id', 'cubeSandboxId', 'project_id', 'projectId']) {
    if (params.has(key)) invalidTarget()
  }
  const ids = params.getAll('sandbox_id')
  if (ids.length > 1 || (ids.length === 1 && !isValidSandboxId(ids[0]!))) invalidTarget()
  return ids[0]
}

/** The only login destinations are local portal pages, optionally on the configured portal origin. */
export function portalPath(path: '/_ac/login' | '/_ac/', sandboxId?: string, publicOrigin?: string): string {
  if (sandboxId && !isValidSandboxId(sandboxId)) invalidTarget()
  const target = sandboxId ? path + '?sandbox_id=' + encodeURIComponent(sandboxId) : path
  return publicOrigin ? new URL(target, publicOrigin).href : target
}

/** Select per request so independent tabs never share an active sandbox cookie. */
export function parseSandboxContext(
  req: IncomingMessage,
  url: URL,
  defaultUser: string,
  workspaceDomain?: string,
): SandboxRouteContext {
  const selected = portalTarget(url)
  const domain = workspaceDomain?.trim().toLowerCase().replace(/^\.+/, '')
  if (domain) {
    const host = requestHostname(req)
    const suffix = '.' + domain
    if (host.endsWith(suffix)) {
      const label = host.slice(0, -suffix.length)
      if (!VALID_SUBDOMAIN_LABEL.test(label) || (selected && selected !== label)) invalidTarget()
      return {
        sandboxId: label,
        mode: 'subdomain',
        upstreamUrl: url.pathname + url.search,
        basePath: '',
      }
    }
  }

  if (url.pathname.startsWith('/w/')) {
    const [, sandboxId, innerPath] = /^\/w\/([^/]+)(\/.*)?$/.exec(url.pathname) ?? []
    if (!sandboxId || !isValidSandboxId(sandboxId)) invalidTarget()
    return {
      sandboxId,
      mode: 'path',
      upstreamUrl: (innerPath || '/') + url.search,
      basePath: '/w/' + sandboxId,
    }
  }

  return {
    sandboxId: selected ?? defaultUser,
    mode: selected ? 'query' : 'default',
    upstreamUrl: url.pathname + url.search,
    basePath: '',
  }
}

export function sandboxEntryUrl(
  sandboxId: string,
  ownerSub: string,
  publicOrigin?: string,
  workspaceDomain?: string,
): string {
  if (sandboxId === ownerSub) return '/'
  const domain = workspaceDomain?.trim().toLowerCase().replace(/^\.+/, '')
  if (domain && VALID_SUBDOMAIN_LABEL.test(sandboxId)) {
    const parsed = publicOrigin ? URL.parse(publicOrigin) : null
    const proto = parsed?.protocol ?? 'https:'
    const port = parsed?.port ? ':' + parsed.port : ''
    return `${proto}//${sandboxId}.${domain}${port}/`
  }
  return `/w/${encodeURIComponent(sandboxId)}/`
}

export function isSandboxOriginAllowed(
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
