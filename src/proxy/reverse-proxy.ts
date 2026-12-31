import { serviceHeaders } from './sandbox-service.js'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { posix } from 'node:path'
import type { SandboxHandle } from '../runtime/types.js'

const HTTP_COMPAT_TAG = '<script src="/_ac/http-compat.js"></script>'
const ACTIVITY_INJECT_TAG = '<script type="module" src="/_ac/activity.mjs"></script>'

// Shared pooled Keep-Alive agents for high-concurrency HTTP traffic to CubeProxy / local DSH.
const httpProxyAgent = new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 64, keepAliveMsecs: 30_000 })
const httpsProxyAgent = new https.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 64, keepAliveMsecs: 30_000 })
const WS_HANDSHAKE_TIMEOUT_MS = 15_000

export interface ReverseProxyCallbacks {
  onActivity?: (sandboxKey: string) => void
  onWsCountChange?: (sandboxKey: string, delta: number) => void
  onUnauthorized?: (cookie: string) => void
  onUnavailable?: () => Promise<{ handle: SandboxHandle; dshCookie: string } | null>
  /** Stripped upstream path+query when proxying a path-prefixed workspace (/w/{id}/...). */
  targetUrl?: string
  /** Browser path prefix ('/w/{id}') for client-side fetch/WS rewrite and Location rewriting. */
  sandboxBasePath?: string
  /** Explicit sandboxId injected into the page for activity.mjs multi-tab isolation. */
  sandboxId?: string
}

function buildSandboxBootstrapTag(sandboxId?: string, basePath?: string): string {
  if (!sandboxId && !basePath) return ''
  const idJson = JSON.stringify(sandboxId ?? '')
  const baseJson = JSON.stringify(basePath ?? '')
  if (!basePath) {
    return `<script>window.__ARES_SANDBOX_ID=${idJson};window.__ARES_SANDBOX_BASE="";</script>`
  }
  // Transparently prefix root-relative DSH API / WebSocket URLs with /w/{sandboxId} without changing DSH source.
  return `<script>(function(){var B=${baseJson};window.__ARES_SANDBOX_ID=${idJson};window.__ARES_SANDBOX_BASE=B;` +
    `function rw(u){if(typeof u==='string'&&u.startsWith('/')&&!u.startsWith('//')&&!u.startsWith('/_ac/')&&!u.startsWith(B+'/')&&u!==B)return B+u;return u;}` +
    `var F=window.fetch;if(F){window.fetch=function(i,o){if(typeof i==='string')return F.call(this,rw(i),o);if(i&&typeof i.url==='string'){var p=new URL(i.url,location.href);if(p.origin===location.origin){var n=rw(p.pathname+p.search);if(n!==p.pathname+p.search)return F.call(this,new Request(n,i),o);}}return F.call(this,i,o);};}` +
    `var W=window.WebSocket;if(W){window.WebSocket=function(u,p){if(typeof u==='string'){var parsed=new URL(u,location.href);if(parsed.host===location.host){parsed.pathname=rw(parsed.pathname);u=parsed.href;}}return p!==undefined?new W(u,p):new W(u);};window.WebSocket.prototype=W.prototype;Object.assign(window.WebSocket,W);}` +
    `})();</script>`
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  handle: SandboxHandle,
  dshCookie: string,
  isWs: boolean,
  targetUrl?: string,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  const allowed = [
    'content-type',
    'content-length',
    'accept',
    'accept-encoding',
    'accept-language',
    'cache-control',
    'if-none-match',
    'if-modified-since',
    'range',
    'if-range',
    'sec-fetch-mode',
    'sec-fetch-dest',
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-extensions',
    'sec-websocket-protocol',
    'upgrade',
    'user-agent',
  ]
  for (const name of allowed) {
    const val = req.headers[name]
    if (val !== undefined) headers[name] = val
  }
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.startsWith('x-dsh-') && v !== undefined) headers[k] = v
  }
  const reqPath = (targetUrl ?? req.url ?? '/').split('?', 1)[0]
  if (!isWs && req.method === 'GET' && (reqPath === '/' || reqPath === '/index.html')) {
    headers['accept-encoding'] = 'identity'
    delete headers['if-none-match']
    delete headers['if-modified-since']
  }
  if (isWs) {
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
  }
  Object.assign(headers, serviceHeaders(handle))
  headers.cookie = dshCookie
  headers['sec-fetch-site'] = 'same-origin'
  return headers
}

// CubeProxy resolves /sandbox/:id/:port before consulting the gateway's routing headers.
export function allowedWebPath(handle: SandboxHandle, url: string): boolean {
  if (!url.startsWith('/') || url.startsWith('//')) return false
  if (handle.provider !== 'cubesandbox') return true
  try {
    const path = decodeURIComponent(url.split('?', 1)[0]!)
    return !path.includes('\\') && !/^\/sandbox(?:\/|$)/.test(posix.normalize(path))
  } catch {
    return false
  }
}

export function proxyHttpToSandbox(
  req: IncomingMessage,
  res: ServerResponse,
  handle: SandboxHandle,
  dshCookie: string,
  callbacks: ReverseProxyCallbacks = {},
): void {
  const reqUrl = callbacks.targetUrl ?? req.url ?? '/'
  if (!allowedWebPath(handle, reqUrl)) {
    res.writeHead(400).end()
    return
  }
  const reqPath = reqUrl.split('?', 1)[0]
  const activityKey = handle.sandboxId ?? handle.user
  if (req.method === 'POST' && reqPath === '/api/session/prompt') {
    callbacks.onActivity?.(activityKey)
  }

  const target = new URL(handle.serviceUrl.replace(/\/+$/, '') + reqUrl)
  const isHttps = target.protocol === 'https:'
  const transport = isHttps ? https : http
  const upstream = transport.request(target, {
    method: req.method,
    headers: buildUpstreamHeaders(req, handle, dshCookie, false, reqUrl),
    agent: isHttps ? httpsProxyAgent : httpProxyAgent,
  })

  const injectHtml =
    req.method === 'GET' && (reqPath === '/' || reqPath === '/index.html')

  // Never replay a prompt, tool invocation or streamed request body.
  const recover = async () => {
    const pending = callbacks.onUnavailable?.()
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers['transfer-encoding'] ||
        Number(req.headers['content-length'] ?? 0) !== 0) return false
    const active = await pending
    if (!active || res.destroyed || res.headersSent) return false
    proxyHttpToSandbox(req, res, active.handle, active.dshCookie, { ...callbacks, onUnavailable: undefined })
    return true
  }
  let received = false
  upstream.on('response', async (upRes) => {
    received = true
    if (callbacks.onUnavailable && (upRes.statusCode === 502 || upRes.statusCode === 503 || upRes.statusCode === 504 ||
        (injectHtml && upRes.statusCode === 404))) {
      let interrupted = false
      const onError = () => { interrupted = true }
      upRes.once('error', onError)
      if (await recover()) { upRes.resume(); return }
      upRes.off('error', onError)
      if (res.destroyed) { upRes.destroy(); return }
      if (interrupted || upRes.destroyed) { res.writeHead(502).end(); return }
    }
    if (upRes.statusCode === 401) callbacks.onUnauthorized?.(dshCookie)
    const outHeaders: http.OutgoingHttpHeaders = { ...upRes.headers }
    delete outHeaders['set-cookie']
    delete outHeaders['access-control-allow-origin']
    delete outHeaders['access-control-allow-credentials']
    delete outHeaders['access-control-expose-headers']
    delete outHeaders['e2b-traffic-access-token']
    delete outHeaders['x-access-token']
    if (typeof outHeaders.location === 'string') {
      if (!/^\/(?!\/)/.test(outHeaders.location)) {
        delete outHeaders.location
      } else if (callbacks.sandboxBasePath && !outHeaders.location.startsWith(callbacks.sandboxBasePath + '/')) {
        outHeaders.location = callbacks.sandboxBasePath + outHeaders.location
      }
    }

    const contentType = String(outHeaders['content-type'] ?? '')
    const contentEncoding = outHeaders['content-encoding']
    if (injectHtml && upRes.statusCode === 200 && contentType.startsWith('text/html') && !contentEncoding) {
      const chunks: Buffer[] = []
      upRes.on('error', () => res.destroy())
      upRes.on('data', (chunk: Buffer) => chunks.push(chunk))
      upRes.once('end', () => {
        const rawHtml = Buffer.concat(chunks).toString('utf8')
        const headInject = `${buildSandboxBootstrapTag(callbacks.sandboxId, callbacks.sandboxBasePath)}${HTTP_COMPAT_TAG}`
        const withCompat = /<head(?:\s[^>]*)?>/i.test(rawHtml)
          ? rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${headInject}`)
          : `${headInject}${rawHtml}`
        const html = withCompat.includes('</body>')
          ? withCompat.replace('</body>', `${ACTIVITY_INJECT_TAG}</body>`)
          : withCompat + ACTIVITY_INJECT_TAG
        const body = Buffer.from(html, 'utf8')
        delete outHeaders['content-length']
        delete outHeaders.etag
        delete outHeaders['transfer-encoding']
        outHeaders['content-length'] = String(body.byteLength)
        outHeaders['cache-control'] = 'no-store'
        res.writeHead(200, outHeaders)
        res.end(body)
      })
      return
    }

    res.writeHead(upRes.statusCode ?? 502, outHeaders)
    upRes.on('error', () => res.destroy())
    res.once('close', () => {
      if (!upRes.readableEnded) upRes.destroy()
    })
    upRes.pipe(res)
  })

  upstream.on('error', async () => {
    if (received || res.destroyed) return
    if (callbacks.onUnavailable && await recover()) return
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'sandbox-unreachable' }))
    } else {
      res.destroy()
    }
  })

  res.once('close', () => {
    if (!res.writableFinished) upstream.destroy()
  })

  if (req.readableEnded) upstream.end()
  else req.pipe(upstream)
}

export function proxyWsToSandbox(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handle: SandboxHandle,
  dshCookie: string,
  callbacks: ReverseProxyCallbacks = {},
): void {
  const reqUrl = callbacks.targetUrl ?? req.url ?? '/'
  if (!allowedWebPath(handle, reqUrl)) {
    socket.destroy()
    return
  }
  const target = new URL(handle.serviceUrl.replace(/\/+$/, '') + reqUrl)
  const transport = target.protocol === 'https:' ? https : http
  const headers = buildUpstreamHeaders(req, handle, dshCookie, true, reqUrl)
  const upstream = transport.request(target, {
    method: 'GET',
    headers,
    agent: false,
  })
  const handshakeTimer = setTimeout(() => {
    upstream.destroy()
    socket.destroy()
  }, WS_HANDSHAKE_TIMEOUT_MS)
  handshakeTimer.unref()
  const cancelHandshake = () => {
    clearTimeout(handshakeTimer)
    upstream.destroy()
  }
  socket.once('close', cancelHandshake)

  const activityKey = handle.sandboxId ?? handle.user
  upstream.on('upgrade', (upRes, remote, rest) => {
    socket.off('close', cancelHandshake)
    clearTimeout(handshakeTimer)
    if (socket.destroyed || socket.writableEnded) {
      remote.destroy()
      return
    }
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      if (/^(e2b-traffic-access-token|x-access-token|set-cookie)$/i.test(upRes.rawHeaders[i]!)) continue
      lines.push(`${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}`)
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    if (rest.length > 0) socket.write(rest)
    if (head.length > 0) remote.write(head)

    callbacks.onWsCountChange?.(activityKey, 1)
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      callbacks.onWsCountChange?.(activityKey, -1)
    }
    remote.on('error', () => { cleanup(); socket.destroy() })
    remote.once('end', () => { cleanup(); socket.end(); remote.destroy() })
    remote.once('close', () => { cleanup(); socket.destroy() })
    socket.on('error', () => { cleanup(); remote.destroy() })
    socket.once('end', () => { cleanup(); remote.destroy(); socket.destroy() })
    socket.once('close', () => { cleanup(); remote.destroy() })
    socket.pipe(remote).pipe(socket)
  })

  upstream.on('error', () => {
    clearTimeout(handshakeTimer)
    if (!socket.destroyed) void callbacks.onUnavailable?.()
    socket.destroy()
  })
  upstream.on('response', (upRes) => {
    clearTimeout(handshakeTimer)
    if (upRes.statusCode === 502 || upRes.statusCode === 503 || upRes.statusCode === 504) void callbacks.onUnavailable?.()
    if (upRes.statusCode === 401) callbacks.onUnauthorized?.(dshCookie)
    upRes.resume()
    socket.destroy()
  })
  upstream.end()
}
