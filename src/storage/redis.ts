import { Redis, type RedisOptions } from 'ioredis'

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
const failoverPattern = /READONLY|NOREPLICAS|LOADING|connection is closed|connection closed|socket not connected|ECONNRESET|EPIPE/i

function buildIoRedisOptions(config: RedisConfig): RedisOptions {
  const base: RedisOptions = {
    password: config.password,
    db: config.db,
    tls: config.tls ? {} : undefined,
    protocol: 2,
    disableClientInfo: true,
    maintNotifications: 'disabled',
    connectTimeout: config.commandTimeoutMs,
    commandTimeout: config.commandTimeoutMs,
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    sentinelRetryStrategy: () => null,
  }
  if (config.mode === 'sentinel') {
    return {
      ...base,
      sentinels: config.sentinels,
      name: config.masterName,
      sentinelPassword: config.sentinelPassword,
      sentinelTLS: config.tls ? {} : undefined,
      enableTLSForSentinelMode: config.tls,
      sentinelCommandTimeout: config.commandTimeoutMs,
      updateSentinels: false,
    }
  }
  return { ...base, host: config.host, port: config.port }
}

/**
 * Standard ioredis client wrapped with a bounded 5s circuit breaker and single-probe recovery.
 * Supports standalone, Sentinel, TLS, and failover without maintaining a custom RESP parser.
 */
export class RedisClient {
  private io?: Redis
  private pendingIo?: Redis
  private connecting?: Promise<Redis>
  private closed = false
  private retryAt = 0
  private errors = 0

  constructor(readonly config: RedisConfig) {}

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): RedisClient | undefined {
    const config = loadRedisConfig(env)
    return config ? new RedisClient(config) : undefined
  }

  isCircuitOpen(): boolean {
    return Date.now() < this.retryAt
  }

  errorTotal(): number {
    return this.errors
  }

  private dropConnection(io: Redis): void {
    if (this.io === io) this.io = undefined
    try { io.disconnect(false) } catch {}
  }

  private async ensureConnection(): Promise<Redis> {
    if (this.closed) throw new Error('RedisClient closed')
    if (this.io && this.io.status === 'ready') return this.io
    if (this.io) this.dropConnection(this.io)
    if (!this.connecting) {
      this.connecting = (async () => {
        const io = new Redis(buildIoRedisOptions(this.config))
        this.pendingIo = io
        io.on('error', () => {})
        try {
          await io.connect()
          if (this.closed) {
            io.disconnect(false)
            throw new Error('RedisClient closed')
          }
          this.io = io
          return io
        } catch (err) {
          io.disconnect(false)
          throw err
        } finally {
          if (this.pendingIo === io) this.pendingIo = undefined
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
        const io = await this.ensureConnection()
        try {
          const [cmd, ...rest] = args
          const reply = await io.call(String(cmd), ...rest)
          healthy = true
          return reply as RespValue
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const isReplyError = err instanceof Error && err.name === 'ReplyError'
          if (!failoverPattern.test(msg)) {
            healthy = isReplyError
            if (!isReplyError) this.dropConnection(io)
            throw err
          }
          this.dropConnection(io)
          if (attempt || this.closed || (!probing && Date.now() < this.retryAt && mode !== 'invalidate')) throw err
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
    const io = this.io
    const pending = this.pendingIo
    this.io = undefined
    this.pendingIo = undefined
    if (io) io.disconnect(false)
    if (pending && pending !== io) pending.disconnect(false)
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
