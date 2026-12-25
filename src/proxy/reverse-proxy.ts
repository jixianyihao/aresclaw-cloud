import { serviceHeaders } from './sandbox-service.js'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { posix } from 'node:path'
import type { SandboxHandle } from '../runtime/types.js'

const HTTP_COMPAT_TAG = '<script src="/_ac/http-compat.js"></script>'
const ACTIVITY_INJECT_TAG = '<script type="module" src="/_ac/activity.mjs"></script>'

export interface ReverseProxyCallbacks {
  onActivity?: (user: string) => void
  onWsCountChange?: (user: string, delta: number) => void
  onDshFrame?: (chunk: Buffer) => void
  onUnauthorized?: () => void
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  handle: SandboxHandle,
  dshCookie: string,
  isWs: boolean,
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
  const reqPath = (req.url ?? '/').split('?', 1)[0]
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
  const reqUrl = req.url || '/'
  if (!allowedWebPath(handle, reqUrl)) {
    res.writeHead(400).end()
    return
  }
  const reqPath = reqUrl.split('?', 1)[0]
  if (req.method === 'POST' && reqPath === '/api/session/prompt') {
    callbacks.onActivity?.(handle.user)
  }

  const target = new URL(handle.serviceUrl.replace(/\/+$/, '') + reqUrl)
  const transport = target.protocol === 'https:' ? https : http
  const upstream = transport.request(target, {
    method: req.method,
    headers: buildUpstreamHeaders(req, handle, dshCookie, false),
  })

  const injectHtml =
    req.method === 'GET' && (reqPath === '/' || reqPath === '/index.html')

  upstream.on('response', (upRes) => {
    if (upRes.statusCode === 401) callbacks.onUnauthorized?.()
    const outHeaders: http.OutgoingHttpHeaders = { ...upRes.headers }
    delete outHeaders['set-cookie']
    delete outHeaders['access-control-allow-origin']
    delete outHeaders['access-control-allow-credentials']
    delete outHeaders['access-control-expose-headers']
    delete outHeaders['x-fc-request-id']
    delete outHeaders['e2b-traffic-access-token']
    delete outHeaders['x-access-token']
    // Alibaba Cloud FC injects bare `content-disposition: attachment` on *.aliyuncs.com
    // sandbox responses; preserve explicit filename downloads while letting browsers render UI.
    const disp = outHeaders['content-disposition']
    if (typeof disp === 'string' && /^attachment\s*$/i.test(disp.trim())) {
      delete outHeaders['content-disposition']
    }
    if (typeof outHeaders.location === 'string' && !/^\/(?!\/)/.test(outHeaders.location)) {
      delete outHeaders.location
    }

    const contentType = String(outHeaders['content-type'] ?? '')
    const contentEncoding = outHeaders['content-encoding']
    if (injectHtml && upRes.statusCode === 200 && contentType.startsWith('text/html') && !contentEncoding) {
      const chunks: Buffer[] = []
      upRes.on('error', () => res.destroy())
      upRes.on('data', (chunk: Buffer) => chunks.push(chunk))
      upRes.once('end', () => {
        const rawHtml = Buffer.concat(chunks).toString('utf8')
        const withCompat = /<head(?:\s[^>]*)?>/i.test(rawHtml)
          ? rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${HTTP_COMPAT_TAG}`)
          : `${HTTP_COMPAT_TAG}${rawHtml}`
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

  upstream.on('error', () => {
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

  req.pipe(upstream)
}

export function proxyWsToSandbox(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handle: SandboxHandle,
  dshCookie: string,
  callbacks: ReverseProxyCallbacks = {},
): void {
  const reqUrl = req.url || '/'
  if (!allowedWebPath(handle, reqUrl)) {
    socket.destroy()
    return
  }
  const target = new URL(handle.serviceUrl.replace(/\/+$/, '') + reqUrl)
  const transport = target.protocol === 'https:' ? https : http
  const headers = buildUpstreamHeaders(req, handle, dshCookie, true)
  const observe = target.pathname === '/api/remote.mux' ? callbacks.onDshFrame : undefined
  if (observe) delete headers['sec-websocket-extensions']
  const upstream = transport.request(target, {
    method: 'GET',
    headers,
  })

  upstream.on('upgrade', (upRes, remote, rest) => {
    if (socket.destroyed || socket.writableEnded) return remote.destroy()
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      if (/^(e2b-traffic-access-token|x-access-token|set-cookie)$/i.test(upRes.rawHeaders[i]!)) continue
      lines.push(`${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}`)
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    if (rest.length > 0) socket.write(rest)
    if (head.length > 0) remote.write(head)

    callbacks.onWsCountChange?.(handle.user, 1)
    if (observe && !upRes.headers['sec-websocket-extensions']) {
      if (rest.length) observe(rest)
      remote.on('data', observe)
    }
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      callbacks.onWsCountChange?.(handle.user, -1)
    }
    remote.on('error', () => { cleanup(); socket.destroy() })
    remote.once('close', () => { cleanup(); socket.destroy() })
    socket.on('error', () => { cleanup(); remote.destroy() })
    socket.once('close', () => { cleanup(); remote.destroy() })
    socket.pipe(remote).pipe(socket)
  })

  upstream.on('error', () => socket.destroy())
  upstream.on('response', (upRes) => {
    if (upRes.statusCode === 401) callbacks.onUnauthorized?.()
    upRes.resume()
    socket.destroy()
  })
  upstream.end()
}
