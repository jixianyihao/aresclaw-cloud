import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import https from 'node:https'
import { isIPv4 } from 'node:net'
import type { Duplex } from 'node:stream'
import { OwnerBusy, type Database } from '../agent/db.js'
import { ApiError } from '../agent/tasks.js'
import { SecretBox } from '../auth/seal.js'
import type { SessionStore } from '../auth/sessions.js'
import type { AppConfig } from '../config.js'
import { sendJson } from './portal-api.js'

const HOP = 'x-ares-gateway-hop'
const ROUTE_MS = 30_000
type Route = { ip: string; holder: string; until: number }
export type LocalRoute = 'local' | 'unowned' | { detached: string }
type Hop = { user: string; holder: string; credential: string; kind: 'web' | 'agent'; time: number }
type Target = { res: ServerResponse; workspaceId?: string; body?: Record<string, unknown> } | { socket: Duplex; head: Buffer }
type Options = { ip: string; service: string; port: number; origin: URL; tls: boolean; key: string }

// Only the gateway endpoint and port come from deployment config. A workspace
// may select one current Pod IP, never a URL, arbitrary port or DNS name.
async function members(service: string) {
  return (await lookup(service, { all: true, family: 4 })).map(record => record.address)
}

function hopContext(req: IncomingMessage, ip: string) {
  return JSON.stringify([ip, req.method, req.url, req.headers.origin, req.headers.upgrade?.toLowerCase()])
}

function requestHeaders(req: IncomingMessage, hop: string, host: string, ws: boolean) {
  const headers: OutgoingHttpHeaders = { host, [HOP]: hop }
  for (const [name, value] of Object.entries(req.headers)) {
    if (/^(?:accept(?:-encoding|-language)?|cache-control|content-(?:length|type)|if-[\w-]+|range|origin|sec-fetch-[\w-]+|user-agent|x-dsh-[\w-]+|sec-websocket-[\w-]+)$/.test(name)) {
      headers[name] = value
    }
  }
  if (ws) {
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
  }
  return headers
}

export class GatewayFleet {
  private readonly box: SecretBox
  private readonly cache = new Map<string, Route>()
  private readonly hops = new WeakMap<IncomingMessage, Hop>()
  private readonly received = new Map<string, number>()
  private readonly responses = new Set<ServerResponse>()
  private readonly sockets = new Set<Duplex>()
  private stopping = false

  static fromEnvironment(db: Database, config: AppConfig, env = process.env) {
    const ip = env.ARES_GATEWAY_POD_IP
    const service = env.ARES_GATEWAY_HEADLESS
    if (!ip && !service) return undefined
    if (!ip || !isIPv4(ip) || !service || !/^[a-z0-9][a-z0-9.-]*$/i.test(service) || isIPv4(service) ||
        !env.ARES_DATABASE_URL || !env.ARES_STATE_KEY || !config.publicOrigin || config.autoLoginUser) {
      throw Error('Gateway replicas require Pod IPv4, headless service, PostgreSQL, state key, public origin and explicit login')
    }
    return new GatewayFleet(db, { ip, service, port: config.port, key: env.ARES_STATE_KEY,
      origin: new URL(config.publicOrigin), tls: Boolean(config.tlsCertPath) })
  }

  constructor(private readonly db: Database, private readonly options: Options, private readonly resolve = members) {
    this.box = new SecretBox(options.key, 'gateway-peer')
  }

  get ready() { return !this.stopping }

  // Authenticate the single internal hop before parsing credentials. Web and
  // SDK authentication remain separate and are repeated at the owning Pod.
  accept(req: IncomingMessage, sessions?: SessionStore): boolean {
    const header = req.headers[HOP]
    if (header === undefined) return true
    if (typeof header !== 'string' || req.headers.cookie || req.headers.authorization) return false
    try {
      const hop: Hop = JSON.parse(this.box.open(header, hopContext(req, this.options.ip)))
      const now = Date.now()
      if (hop.kind !== (sessions ? 'web' : 'agent') || Math.abs(now - hop.time) >= ROUTE_MS) return false
      // Expire in arrival order. Do not keep credentials or allow a captured
      // internal request to be used twice within the clock-skew window.
      for (const [key, until] of this.received) {
        if (until > now) break
        this.received.delete(key)
      }
      const id = createHash('sha256').update(header).digest('base64url')
      if (this.received.has(id)) return false
      this.received.set(id, now + 2 * ROUTE_MS)
      this.hops.set(req, hop)
      delete req.headers[HOP]
      if (sessions) req.headers.cookie = sessions.cookieName + '=' + hop.credential
      else req.headers.authorization = hop.credential
      return true
    } catch {
      return false
    }
  }

  private async owner(user: string, incoming?: Pick<Hop, 'user' | 'holder'>, workspaceId?: string): Promise<Route | Exclude<LocalRoute, 'local'>> {
    const now = Date.now()
    // The web cache is keyed by account. SDK workspaces can move independently between turns.
    if (workspaceId === undefined) {
      const cached = this.cache.get(user)
      if (!incoming && cached && cached.until > now) return cached
      this.cache.delete(user)
    }
    const [row] = await this.db.rows<{
      owner_sub: string; sandbox_state: string; sandbox_id: string | null; upstream_host: string | null
      lease_holder: string | null; holder: string | null; remaining: string | number | null
    }>(`SELECT w.owner_sub,w.sandbox_state,w.sandbox_id,w.upstream_host,w.lease_holder,e.holder,
              e.expires_ms-db_now_ms() AS remaining
       FROM workspaces w LEFT JOIN ac_environments e ON e.account=w.workspace_id
       WHERE w.workspace_id=?`, workspaceId ?? user)
    if (workspaceId !== undefined && (row?.owner_sub ?? workspaceId) !== user) throw new ApiError(403, 'workspace-forbidden')
    if (row && row.owner_sub !== user) throw new OwnerBusy()
    if (!row?.holder || Number(row.remaining) <= 0) {
      if (incoming) throw new OwnerBusy()
      return row?.sandbox_state === 'running' && row.sandbox_id ? { detached: row.sandbox_id } : 'unowned'
    }
    const ip = row.upstream_host
    if (!ip || !isIPv4(ip) || row.lease_holder !== row.holder) throw new OwnerBusy()
    if (incoming && (ip !== this.options.ip || incoming.user !== user || incoming.holder !== row.holder)) {
      throw new OwnerBusy()
    }
    const route = { ip, holder: row.holder, until: now + Math.min(ROUTE_MS, Number(row.remaining)) }
    if (ip === this.options.ip) return route
    if (!(await this.resolve(this.options.service).catch((): string[] => [])).includes(ip)) throw new OwnerBusy()
    // Cache only remote destinations. Serving a local request always checks the current generation.
    if (workspaceId === undefined) this.cache.set(user, route)
    return route
  }

  async route(req: IncomingMessage, target: Target, user: string, sessions?: SessionStore) {
    const route = await this.owner(user, this.hops.get(req), 'res' in target ? target.workspaceId : undefined)
    if (this.stopping) throw new OwnerBusy()
    if (typeof route === 'string' || 'detached' in route) return route
    if (route.until <= Date.now()) throw new OwnerBusy()
    if (route.ip === this.options.ip) {
      if ('socket' in target) this.watchLease(target.socket, user, route)
      return 'local' as const
    }
    const credential = sessions ? sessions.readCookie(req) : req.headers.authorization
    if (!credential) throw new OwnerBusy()
    const hop: Hop = { user, holder: route.holder, credential, kind: sessions ? 'web' : 'agent', time: Date.now() }
    this.forward(req, target, route.ip, this.box.seal(JSON.stringify(hop), hopContext(req, route.ip)), () => {
      if (this.cache.get(user) === route) this.cache.delete(user)
    })
    return 'forwarded' as const
  }

  // A WS can outlive both a route cache entry and the process' lease. Check
  // before expiry and cut the stream on takeover or a stalled database.
  private watchLease(socket: Duplex, user: string, lease: Route) {
    const remaining = lease.until - Date.now()
    if (socket.destroyed || socket.writableEnded || remaining <= 0) return socket.destroy()
    const deadline = setTimeout(() => socket.destroy(), remaining)
    const check = setTimeout(async () => {
      try {
        const current = await this.owner(user, { user, holder: lease.holder })
        if (typeof current === 'string' || 'detached' in current) return socket.destroy()
        clearTimeout(deadline)
        socket.off('close', stop)
        this.watchLease(socket, user, current)
      } catch {
        socket.destroy()
      }
    }, Math.max(250, remaining * 0.75))
    function stop() {
      clearTimeout(check)
      clearTimeout(deadline)
    }
    socket.once('close', stop)
  }

  async watchRecovered(socket: Duplex, user: string) {
    const lease = await this.owner(user)
    if (typeof lease === 'string' || 'detached' in lease || lease.ip !== this.options.ip) throw new OwnerBusy()
    this.watchLease(socket, user, lease)
  }

  private forward(req: IncomingMessage, target: Target, ip: string, hop: string, invalidate: () => void) {
    const { origin, port, tls } = this.options
    const transport = tls ? https : http
    const headers = requestHeaders(req, hop, origin.host, 'socket' in target)
    // Selecting a workspace consumed the bounded JSON body. Preserve the original idempotency key.
    const payload = 'res' in target && target.body ? Buffer.from(JSON.stringify(target.body)) : undefined
    if (payload) {
      headers['content-length'] = payload.length
      if (req.headers['idempotency-key']) headers['idempotency-key'] = req.headers['idempotency-key']
    }
    const peer = transport.request({
      hostname: ip, port, servername: origin.hostname, method: req.method, path: req.url,
      headers,
    })
    // Bound connection establishment without imposing a deadline on a live model stream.
    const timeout = setTimeout(() => peer.destroy(Error('peer-connect-timeout')), 3000)
    peer.on('socket', socket => {
      if (!socket.connecting) clearTimeout(timeout)
      else socket.once(tls ? 'secureConnect' : 'connect', () => clearTimeout(timeout))
    })
    peer.once('close', () => clearTimeout(timeout))
    peer.on('error', () => {
      invalidate()
      if ('socket' in target) return target.socket.destroy()
      if (target.res.headersSent) return target.res.destroy()
      target.res.setHeader('Retry-After', '1')
      sendJson(target.res, 503, { error: 'gateway-unavailable' })
    })
    peer.on('response', response => {
      if (response.statusCode === 503) invalidate()
      if ('socket' in target) {
        response.resume()
        target.socket.destroy()
        return
      }
      const { res } = target
      const headers = { ...response.headers }
      delete headers.connection
      delete headers['keep-alive']
      delete headers['transfer-encoding']
      delete headers[HOP]
      res.writeHead(response.statusCode ?? 502, headers)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    if ('res' in target) {
      target.res.once('close', () => { if (!target.res.writableFinished) peer.destroy() })
      if (payload) peer.end(payload)
      else req.pipe(peer)
      return
    }
    const { socket, head } = target
    socket.once('close', () => peer.destroy())
    peer.on('upgrade', (response, remote, rest) => {
      if (socket.destroyed || this.stopping) return remote.destroy()
      const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket']
      for (const [name, value] of Object.entries(response.headers)) {
        if (name.startsWith('sec-websocket-')) lines.push(name + ': ' + value)
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n')
      remote.on('error', () => socket.destroy())
      remote.once('close', () => socket.destroy())
      socket.once('close', () => remote.destroy())
      if (rest.length) socket.write(rest)
      if (head.length) remote.write(head)
      socket.pipe(remote).pipe(socket)
    })
    peer.end()
  }

  trackResponse(res: ServerResponse) {
    this.responses.add(res)
    res.once('close', () => this.responses.delete(res))
  }

  trackSocket(socket: Duplex) {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }

  async drain(graceMs = 5_000) {
    this.stopping = true
    // RFC 6455 server close frame, status 1012 (service restart).
    for (const socket of this.sockets) socket.end(Buffer.from([0x88, 2, 0x03, 0xf4]))
    const deadline = Date.now() + graceMs
    while ((this.responses.size || this.sockets.size) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    for (const socket of this.sockets) socket.destroy()
    for (const res of this.responses) res.destroy()
  }
}
