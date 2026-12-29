import { once } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import type { Sandbox } from 'e2b'
import { GUEST_USER } from './envd-control.js'

const httpRelayAgent = new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 30_000 })
const httpsRelayAgent = new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 30_000 })

export interface EnvdRelayHandle {
  readonly sandboxUrl: string
  attach(sandbox: Pick<Sandbox, 'sandboxId' | 'trafficAccessToken'>, token: string): void
  close(): void
}

/**
 * Lock guest envd immediately after VM boot so local processes cannot call localhost:49983
 * unauthenticated as root. Retries transient 502/503/504 while envd finishes starting.
 */
export async function initEnvdAccess(
  proxyUrl: string,
  sandboxId: string,
  trafficAccessToken: string,
  accessToken: string,
  defaultWorkdir = '/workspace/project',
): Promise<void> {
  if (!accessToken || /["\\]/.test(accessToken)) throw new Error('Invalid envd access token')
  const url = proxyUrl.replace(/\/+$/, '') + '/init'
  const body = JSON.stringify({ accessToken, defaultUser: GUEST_USER, defaultWorkdir })
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'e2b-sandbox-id': sandboxId,
          'e2b-sandbox-port': '49983',
          'e2b-traffic-access-token': trafficAccessToken,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel()
      if (response.status === 204) return
      lastError = new Error(`CubeSandbox envd /init failed: HTTP ${response.status}`)
      if (response.status !== 502 && response.status !== 503 && response.status !== 504) {
        throw lastError
      }
    } catch (err) {
      if (err === lastError) throw err
      lastError = err
    }
    if (attempt < 4) await delay(200 * (attempt + 1))
  }
  throw lastError instanceof Error ? lastError : new Error('CubeSandbox envd /init failed')
}

/**
 * Private loopback envd relay for one CubeSandbox control handle.
 * The E2B SDK requires `sandboxUrl` before `Sandbox.create` returns the traffic token;
 * this relay injects the per-sandbox `x-access-token` and enforces the non-root guest account.
 */
export async function envdRelay(proxy: string): Promise<EnvdRelayHandle> {
  let box: Pick<Sandbox, 'sandboxId' | 'trafficAccessToken'> | undefined
  let accessToken = ''
  let closed = false
  const isHttps = proxy.startsWith('https:')
  const transport = isHttps ? https : http
  const agent = isHttps ? httpsRelayAgent : httpRelayAgent

  let host = ''
  const server = http.createServer((req, res) => {
    if (!box?.trafficAccessToken || !accessToken || !req.url?.startsWith('/') || req.headers.host !== host) {
      res.writeHead(400).end()
      return
    }
    const parsed = new URL('http://localhost' + req.url)
    if (parsed.pathname === '/init') {
      res.writeHead(403).end()
      return
    }
    const users = parsed.searchParams.getAll('username')
    if (users.some((name) => name !== GUEST_USER)) {
      res.writeHead(403).end()
      return
    }
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      authorization: 'Basic ' + Buffer.from(GUEST_USER + ':').toString('base64'),
      'x-access-token': accessToken,
      'e2b-sandbox-id': box.sandboxId,
      'e2b-sandbox-port': '49983',
      'e2b-traffic-access-token': box.trafficAccessToken,
    }
    delete headers['x-api-key']
    const upstream = transport.request(proxy, {
      path: req.url,
      headers,
      method: req.method,
      agent,
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Invalid envd listener')
  host = '127.0.0.1:' + addr.port

  return {
    sandboxUrl: 'http://' + host,
    attach(sandbox, token) {
      box = sandbox
      accessToken = token
    },
    close() {
      if (closed) return
      closed = true
      box = undefined
      accessToken = ''
      server.close()
      server.closeAllConnections()
    },
  }
}
