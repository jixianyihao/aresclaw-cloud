import net from 'node:net'
import tls from 'node:tls'

export interface RedisConfig {
  mode: 'standalone' | 'sentinel'
  host?: string
  port?: number
  sentinels?: Array<{ host: string; port: number }>
  masterName?: string
  password?: string
  sentinelPassword?: string
  db: number
  tls: boolean
  prefix: string
  commandTimeoutMs: number
}

export interface GatewayCache {
  getRoute(sandboxId: string): Promise<string | null>
  setRoute(sandboxId: string, sealed: string, ttlSec?: number): Promise<void>
  delRoute(sandboxId: string): Promise<void>
  touchActivity(sandboxId: string, nowMs: number, ttlSec?: number, onError?: 'throw'): Promise<void>
  getActivity(sandboxId: string, onError?: 'throw'): Promise<number | null>
  getActivities(sandboxIds: string[], onError?: 'throw'): Promise<Map<string, number>>
  checkRateLimit(bucket: string, limit: number, windowSec: number): Promise<boolean>
  tryAcquireLock(name: string, token: string, ttlMs: number, onError?: 'throw'): Promise<boolean>
  renewLock(name: string, token: string, ttlMs: number): Promise<boolean>
  releaseLock(name: string, token: string): Promise<void>
  getString(key: string, onError?: 'throw'): Promise<string | null>
  setString(key: string, value: string, ttlSec: number, nx?: boolean): Promise<boolean>
  delKey(key: string): Promise<void>
  isCircuitOpen?(): boolean
  errorTotal?(): number
  close(): Promise<void>
}

export type RespValue = string | number | null | RespValue[] | Error

class RedisReplyError extends Error {}

interface Pending {
  resolve: (value: RespValue) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

function encodeCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')]
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8')
    parts.push(Buffer.from(`$${buf.byteLength}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'))
  }
  return Buffer.concat(parts)
}

function parseResp(buf: Buffer, offset = 0): { value: RespValue; next: number } | null {
  if (offset >= buf.length) return null
  const prefix = buf[offset]!
  const lineEnd = buf.indexOf('\r\n', offset + 1)
  if (lineEnd === -1) return null
  const line = buf.subarray(offset + 1, lineEnd).toString('utf8')
  const afterLine = lineEnd + 2

  if (prefix === 0x2b) return { value: line, next: afterLine } // '+'
  if (prefix === 0x2d) return { value: new RedisReplyError(line), next: afterLine } // '-'
  if (prefix === 0x3a) return { value: Number(line), next: afterLine } // ':'
  if (prefix === 0x24) { // '$'
    const len = Number(line)
    if (len === -1) return { value: null, next: afterLine }
    if (!Number.isInteger(len) || len < 0) throw new Error('Invalid RESP bulk length')
    const end = afterLine + len
    if (end + 2 > buf.length) return null
    return { value: buf.subarray(afterLine, end).toString('utf8'), next: end + 2 }
  }
  if (prefix === 0x2a) { // '*'
    const count = Number(line)
    if (count === -1) return { value: null, next: afterLine }
    if (!Number.isInteger(count) || count < 0) throw new Error('Invalid RESP array length')
    const items: RespValue[] = []
    let cursor = afterLine
    for (let i = 0; i < count; i++) {
      const parsed = parseResp(buf, cursor)
      if (!parsed) return null
      items.push(parsed.value)
      cursor = parsed.next
    }
    return { value: items, next: cursor }
  }
  throw new Error(`Unexpected RESP prefix: 0x${prefix.toString(16)}`)
}

function parseHostPort(raw: string): { host: string; port: number } {
  const trimmed = raw.trim()
  const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed)
  if (bracket) {
    const port = Number(bracket[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid Redis port: ${raw}`)
    return { host: bracket[1]!, port }
  }
  const idx = trimmed.lastIndexOf(':')
  if (idx <= 0) throw new Error(`Invalid Redis host:port: ${raw}`)
  const host = trimmed.slice(0, idx)
  const port = Number(trimmed.slice(idx + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid Redis host:port: ${raw}`)
  return { host, port }
}

export function loadRedisConfig(env: NodeJS.ProcessEnv = process.env): RedisConfig | undefined {
  const rawPrefix = env.ARES_REDIS_PREFIX ?? 'ares:'
  const prefix = rawPrefix.endsWith(':') || !rawPrefix ? rawPrefix : rawPrefix + ':'
  const db = Number(env.ARES_REDIS_DB ?? env.REDIS_DB ?? '0')
  if (!Number.isInteger(db) || db < 0 || db > 15) throw new Error('Invalid ARES_REDIS_DB')
  const commandTimeoutMs = Number(env.ARES_REDIS_TIMEOUT_MS ?? '2000')
  if (!Number.isInteger(commandTimeoutMs) || commandTimeoutMs < 100) throw new Error('Invalid ARES_REDIS_TIMEOUT_MS')

  const sentinelNodes = (env.ARES_REDIS_SENTINEL_NODES || env.REDIS_SENTINEL_NODES || '').trim()
  if (sentinelNodes) {
    const sentinels = sentinelNodes.split(',').map((s) => s.trim()).filter(Boolean).map(parseHostPort)
    if (!sentinels.length) throw new Error('Empty ARES_REDIS_SENTINEL_NODES')
    const masterName = (env.ARES_REDIS_MASTER_NAME || env.REDIS_MASTER_NAME || 'mymaster').trim()
    if (!masterName) throw new Error('Missing ARES_REDIS_MASTER_NAME')
    return {
      mode: 'sentinel',
      sentinels,
      masterName,
      password: env.ARES_REDIS_PASSWORD || env.REDIS_PASSWORD || undefined,
      sentinelPassword: env.ARES_REDIS_SENTINEL_PASSWORD || env.REDIS_SENTINEL_PASSWORD || undefined,
      db,
      tls: env.ARES_REDIS_TLS === '1',
      prefix,
      commandTimeoutMs,
    }
  }

  const rawUrl = (env.ARES_REDIS_URL || env.REDIS_URL || '').trim()
  if (!rawUrl) return undefined
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis URL protocol: ${parsed.protocol}`)
  }
  const pathDb = parsed.pathname && parsed.pathname !== '/' ? Number(parsed.pathname.slice(1)) : db
  if (!Number.isInteger(pathDb) || pathDb < 0 || pathDb > 15) throw new Error('Invalid Redis DB in URL')
  return {
    mode: 'standalone',
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    password: parsed.password ? decodeURIComponent(parsed.password) : (env.ARES_REDIS_PASSWORD || env.REDIS_PASSWORD || undefined),
    db: pathDb,
    tls: parsed.protocol === 'rediss:' || env.ARES_REDIS_TLS === '1',
    prefix,
    commandTimeoutMs,
  }
}

class RespConnection {
  private socket?: net.Socket
  private buffer: Buffer = Buffer.alloc(0)
  private readonly queue: Pending[] = []
  private closed = false

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly useTls: boolean,
    private readonly timeoutMs: number,
    private readonly onDrop?: () => void,
  ) {}

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Redis connection closed')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`Redis connect timeout ${this.host}:${this.port}`))
      }, this.timeoutMs)
      timer.unref()
      const sock = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: net.isIP(this.host) ? undefined : this.host })
        : net.createConnection({ host: this.host, port: this.port })
      sock.setNoDelay(true)
      const onError = (err: Error) => {
        clearTimeout(timer)
        reject(err)
      }
      sock.once('error', onError)
      sock.once(this.useTls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer)
        sock.off('error', onError)
        this.socket = sock
        sock.on('data', (chunk: Buffer) => this.onData(chunk))
        sock.on('error', (err) => this.failAll(err))
        sock.on('close', () => this.failAll(new Error('Redis connection closed')))
        resolve()
      })
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    while (this.buffer.length > 0 && this.queue.length > 0) {
      let parsed: { value: RespValue; next: number } | null
      try {
        parsed = parseResp(this.buffer, 0)
      } catch (err) {
        this.failAll(err instanceof Error ? err : new Error(String(err)))
        this.socket?.destroy()
        return
      }
      if (!parsed) break
      this.buffer = parsed.next === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(parsed.next))
      const pending = this.queue.shift()!
      clearTimeout(pending.timer)
      if (parsed.value instanceof Error) pending.reject(parsed.value)
      else pending.resolve(parsed.value)
    }
  }

  private failAll(err: Error): void {
    this.socket = undefined
    this.buffer = Buffer.alloc(0)
    while (this.queue.length > 0) {
      const pending = this.queue.shift()!
      clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.onDrop?.()
  }

  command(args: Array<string | number>): Promise<RespValue> {
    if (!this.socket || this.socket.destroyed || this.closed) {
      return Promise.reject(new Error('Redis socket not connected'))
    }
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        // All pipelined replies share one socket. Do not retry its other commands on close.
        this.socket?.destroy()
        this.failAll(new Error(`Redis command timeout: ${String(args[0])}`))
      }, this.timeoutMs)
      timer.unref()
      const entry: Pending = { resolve, reject, timer }
      this.queue.push(entry)
      this.socket!.write(encodeCommand(args))
    })
  }

  close(): void {
    this.closed = true
    const sock = this.socket
    this.socket = undefined
    sock?.destroy()
    this.failAll(new Error('Redis connection closed'))
  }
}

const RATE_LIMIT_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`

const RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

const circuitCooldownMs = 5_000

export class RedisClient {
  private conn?: RespConnection
  private connecting?: Promise<RespConnection>
  private closed = false
  private retryAt = 0
  private errors = 0

  constructor(readonly config: RedisConfig) {}

  isCircuitOpen(): boolean {
    return Date.now() < this.retryAt
  }

  errorTotal(): number {
    return this.errors
  }

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): RedisClient | undefined {
    const config = loadRedisConfig(env)
    return config ? new RedisClient(config) : undefined
  }

  private async discoverMaster(): Promise<{ host: string; port: number }> {
    if (this.config.mode === 'standalone') {
      return { host: this.config.host!, port: this.config.port! }
    }
    let lastError: Error = new Error('No Redis Sentinel reachable')
    for (const node of this.config.sentinels ?? []) {
      const sentinel = new RespConnection(node.host, node.port, this.config.tls, this.config.commandTimeoutMs)
      try {
        await sentinel.connect()
        if (this.config.sentinelPassword) {
          await sentinel.command(['AUTH', this.config.sentinelPassword])
        }
        const reply = await sentinel.command(['SENTINEL', 'get-master-addr-by-name', this.config.masterName!])
        if (Array.isArray(reply) && reply.length >= 2 && typeof reply[0] === 'string') {
          const port = Number(reply[1])
          if (reply[0] && Number.isInteger(port) && port > 0 && port <= 65535) {
            return { host: reply[0], port }
          }
        }
        lastError = new Error(`Sentinel ${node.host}:${node.port} returned unknown master`)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
      } finally {
        sentinel.close()
      }
    }
    throw lastError
  }

  private async ensureConnection(): Promise<RespConnection> {
    if (this.closed) throw new Error('RedisClient closed')
    if (this.conn) return this.conn
    if (!this.connecting) {
      this.connecting = (async () => {
        const { host, port } = await this.discoverMaster()
        const conn = new RespConnection(host, port, this.config.tls, this.config.commandTimeoutMs, () => {
          if (this.conn === conn) this.conn = undefined
        })
        try {
          await conn.connect()
          if (this.config.password) {
            await conn.command(['AUTH', this.config.password])
          }
          if (this.config.db > 0) {
            await conn.command(['SELECT', this.config.db])
          }
          this.conn = conn
          return conn
        } catch (err) {
          conn.close()
          throw err
        }
      })().finally(() => {
        this.connecting = undefined
      })
    }
    return this.connecting
  }

  async command(args: Array<string | number>, mode?: 'invalidate'): Promise<RespValue> {
    if (this.closed) throw new Error('RedisClient closed')
    const cooling = Date.now() < this.retryAt
    // Invalidation still gets a bounded attempt without admitting ordinary traffic.
    if (cooling && mode !== 'invalidate') throw new Error('Redis circuit open')
    const probing = !cooling && this.retryAt !== 0
    if (probing) this.retryAt = Infinity // Only this command may probe after cooldown.
    let healthy = false
    try {
      for (let attempt = 0; ; attempt++) {
        const conn = await this.ensureConnection()
        try {
          const reply = await conn.command(args)
          healthy = true
          return reply
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!/READONLY|NOREPLICAS|LOADING|connection closed|socket not connected/i.test(msg)) {
            healthy = err instanceof RedisReplyError
            throw err
          }
          if (this.conn === conn) this.conn = undefined
          conn.close()
          if (attempt || this.closed) throw err
        }
      }
    } finally {
      if (!healthy) this.errors++
      // A late result from another in-flight command cannot reset or extend the cooldown.
      if (probing || !this.retryAt) this.retryAt = healthy ? 0 : Date.now() + circuitCooldownMs
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const conn = this.conn
    this.conn = undefined
    conn?.close()
  }
}

export class RedisCache implements GatewayCache {
  private readonly prefix: string

  constructor(private readonly client: RedisClient) {
    this.prefix = client.config.prefix
  }

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): RedisCache | undefined {
    const client = RedisClient.fromEnvironment(env)
    return client ? new RedisCache(client) : undefined
  }

  private key(suffix: string): string {
    return this.prefix + suffix
  }

  private async safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn()
    } catch {
      return fallback
    }
  }

  getRoute(sandboxId: string): Promise<string | null> {
    return this.safe(async () => {
      const value = await this.client.command(['GET', this.key('route:' + sandboxId)])
      return typeof value === 'string' ? value : null
    }, null)
  }

  async setRoute(sandboxId: string, sealed: string, ttlSec = 30): Promise<void> {
    await this.safe(async () => {
      await this.client.command(['SET', this.key('route:' + sandboxId), sealed, 'EX', Math.max(1, Math.floor(ttlSec))])
    }, undefined)
  }

  async delRoute(sandboxId: string): Promise<void> {
    await this.safe(async () => {
      await this.client.command(['DEL', this.key('route:' + sandboxId)], 'invalidate')
    }, undefined)
  }

  touchActivity(sandboxId: string, nowMs: number, ttlSec = 600, onError?: 'throw'): Promise<void> {
    const touch = async () => {
      await this.client.command(['SET', this.key('active:' + sandboxId), String(Math.floor(nowMs)), 'EX', Math.max(1, Math.floor(ttlSec))])
    }
    return onError === 'throw' ? touch() : this.safe(touch, undefined)
  }

  getActivity(sandboxId: string, onError?: 'throw'): Promise<number | null> {
    const get = async () => {
      const value = await this.client.command(['GET', this.key('active:' + sandboxId)])
      if (typeof value !== 'string') return null
      const num = Number(value)
      return Number.isSafeInteger(num) ? num : null
    }
    return onError === 'throw' ? get() : this.safe(get, null)
  }

  async getActivities(sandboxIds: string[], onError?: 'throw'): Promise<Map<string, number>> {
    const result = new Map<string, number>()
    if (!sandboxIds.length) return result
    const load = async () => {
      const keys = sandboxIds.map((id) => this.key('active:' + id))
      const reply = await this.client.command(['MGET', ...keys])
      if (!Array.isArray(reply)) return
      for (let i = 0; i < sandboxIds.length; i++) {
        const raw = reply[i]
        if (typeof raw === 'string') {
          const num = Number(raw)
          if (Number.isSafeInteger(num)) result.set(sandboxIds[i]!, num)
        }
      }
    }
    if (onError === 'throw') await load()
    else await this.safe(load, undefined)
    return result
  }

  checkRateLimit(bucket: string, limit: number, windowSec: number): Promise<boolean> {
    return this.safe(async () => {
      const count = await this.client.command(['EVAL', RATE_LIMIT_LUA, 1, this.key('ratelimit:' + bucket), Math.max(1, Math.floor(windowSec))])
      return typeof count === 'number' && count > limit
    }, false)
  }

  tryAcquireLock(name: string, token: string, ttlMs: number, onError?: 'throw'): Promise<boolean> {
    const acquire = async () => {
      const reply = await this.client.command(['SET', this.key('lock:' + name), token, 'NX', 'PX', Math.max(100, Math.floor(ttlMs))])
      return reply === 'OK'
    }
    return onError === 'throw' ? acquire() : this.safe(acquire, false)
  }

  renewLock(name: string, token: string, ttlMs: number): Promise<boolean> {
    return this.safe(async () => {
      const reply = await this.client.command(['EVAL', RENEW_LOCK_LUA, 1, this.key('lock:' + name), token, Math.max(100, Math.floor(ttlMs))])
      return reply === 1
    }, false)
  }

  async releaseLock(name: string, token: string): Promise<void> {
    await this.safe(async () => {
      await this.client.command(['EVAL', RELEASE_LOCK_LUA, 1, this.key('lock:' + name), token])
    }, undefined)
  }

  getString(key: string, onError?: 'throw'): Promise<string | null> {
    const get = async () => {
      const value = await this.client.command(['GET', this.key(key)])
      return typeof value === 'string' ? value : null
    }
    return onError === 'throw' ? get() : this.safe(get, null)
  }

  setString(key: string, value: string, ttlSec: number, nx = false): Promise<boolean> {
    return this.safe(async () => {
      const args: Array<string | number> = ['SET', this.key(key), value, 'EX', Math.max(1, Math.floor(ttlSec))]
      if (nx) args.push('NX')
      const reply = await this.client.command(args)
      return reply === 'OK'
    }, false)
  }

  async delKey(key: string): Promise<void> {
    await this.safe(async () => {
      await this.client.command(['DEL', this.key(key)])
    }, undefined)
  }

  isCircuitOpen(): boolean {
    return this.client.isCircuitOpen()
  }

  errorTotal(): number {
    return this.client.errorTotal()
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}
