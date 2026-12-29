import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { parseCookie, stringifySetCookie } from 'cookie'
import { Environments, OwnerBusy, type Database } from '../agent/db.js'
import type { GatewayCache } from '../storage/redis.js'
import type { OAuthCredentials, WebGrant, WebOAuth } from './web-oauth.js'

function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function readUniqueCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie
  if (!raw) return undefined
  const count = raw.split(';').filter((c) => c.trim().startsWith(name + '=')).length
  if (count !== 1) return undefined
  return parseCookie(raw, { decode: (v) => v })[name]
}

export interface UserSession {
  token: string
  user: string
  createdAt: number
  expiresAt: number
  lastActiveAt: number
  oauth?: WebGrant
}

export class OAuthStateUnavailable extends Error {
  constructor() { super('oauth-state-unavailable') }
}

type StoredRow = {
  sid_hash: string
  user_sub: string
  oauth_enc: string | null
  created_ms: number | string
  expires_ms: number | string
  last_active_ms: number | string
} & Record<string, unknown>

interface SessionRecord extends UserSession {
  sidHash: string
  credentials?: OAuthCredentials
}

interface FailureWindow {
  count: number
  resetAt: number
}

const SESSION_CACHE_TTL_SEC = 60

/**
 * Classic server-side session store: cookies hold only a 64-hex random `sid`.
 * Multi-replica state lives in PG `ac_web_sessions` with optional Redis caching
 * and per-session distributed locking for OAuth refresh.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly refreshing = new Map<string, Promise<boolean>>()
  private readonly failures = new Map<string, FailureWindow>()
  private oauth?: WebOAuth
  private db?: Database
  private cache?: GatewayCache
  private ttlMs: number
  private readonly clock: () => number
  readonly cookieName: string
  readonly cookieSecure: boolean

  constructor(options: {
    ttlMs: number
    cookieSecure: boolean
    clock?: () => number
    db?: Database
    cache?: GatewayCache
  }) {
    this.ttlMs = options.ttlMs
    this.cookieSecure = options.cookieSecure
    this.cookieName = this.cookieSecure ? '__Host-acaccess' : 'acaccess'
    this.clock = options.clock ?? Date.now
    this.db = options.db
    this.cache = options.cache
  }

  enableSharedState(options: { db?: Database; cache?: GatewayCache }): void {
    if (options.db) this.db = options.db
    if (options.cache) this.cache = options.cache
  }

  useWebOAuth(oauth: WebOAuth) {
    if (oauth.secure !== this.cookieSecure || (this.oauth && this.oauth !== oauth)) {
      throw Error('Incompatible Web OAuth session configuration')
    }
    this.oauth = oauth
    this.ttlMs = Math.min(this.ttlMs, 8 * 3600_000)
  }

  // ---- Login Rate Limiting ----

  isRateLimited(ip: string): boolean {
    const entry = this.failures.get(ip)
    if (!entry) return false
    if (this.clock() > entry.resetAt) {
      this.failures.delete(ip)
      return false
    }
    return entry.count >= 8
  }

  async isRateLimitedShared(ip: string): Promise<boolean> {
    if (this.isRateLimited(ip)) return true
    if (!this.cache) return false
    const raw = await this.cache.getString('ratelimit:loginfail:' + ip)
    return raw !== null && Number(raw) >= 8
  }

  recordFailure(ip: string): void {
    const now = this.clock()
    const entry = this.failures.get(ip)
    if (!entry || now > entry.resetAt) {
      this.failures.set(ip, { count: 1, resetAt: now + 60_000 })
    } else {
      entry.count++
    }
    void this.cache?.checkRateLimit('loginfail:' + ip, 8, 60).catch(() => {})
  }

  clearFailures(ip: string): void {
    this.failures.delete(ip)
    void this.cache?.delKey('ratelimit:loginfail:' + ip).catch(() => {})
  }

  // ---- Session CRUD ----

  private makeGrant(record: SessionRecord): WebGrant {
    return {
      user: record.user,
      expired: () => !record.credentials || this.clock() >= (record.credentials.refreshAt ?? record.credentials.expires),
      accessToken: async () => {
        if (record.credentials && this.clock() < (record.credentials.refreshAt ?? record.credentials.expires)) {
          return record.credentials.access
        }
        const ok = await this.refreshOAuth(record)
        if (!ok || !record.credentials) throw new Error('OAuth login expired')
        return record.credentials.access
      },
    }
  }

  async create(user: string, oldToken?: string, credentials?: OAuthCredentials): Promise<UserSession> {
    if (oldToken) await this.revoke(oldToken)
    const now = this.clock()
    const token = randomBytes(32).toString('hex')
    const sidHash = digestToken(token)
    const oauthEnc = credentials && this.oauth ? this.oauth.sealCredentials(sidHash, credentials) : null
    const record: SessionRecord = {
      token,
      sidHash,
      user,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      lastActiveAt: now,
      credentials,
    }
    if (credentials) record.oauth = this.makeGrant(record)

    if (this.db) {
      await this.db.rows(
        `INSERT INTO ac_web_sessions(sid_hash,user_sub,oauth_enc,created_ms,expires_ms,last_active_ms)
         VALUES(?,?,?,?,?,?)`,
        sidHash, user, oauthEnc, record.createdAt, record.expiresAt, record.lastActiveAt,
      )
    }
    if (this.cache) {
      const payload = JSON.stringify({
        user, createdAt: record.createdAt, expiresAt: record.expiresAt, oauthEnc,
      })
      await this.cache.setString('sess:' + sidHash, payload, SESSION_CACHE_TTL_SEC).catch(() => {})
    }
    this.sessions.set(token, record)
    return record
  }

  readCookie(req: IncomingMessage): string | undefined {
    return readUniqueCookie(req, this.cookieName)
  }

  getByToken(token: string | undefined): UserSession | undefined {
    if (!token) return undefined
    const s = this.sessions.get(token)
    if (!s) return undefined
    if (this.clock() > s.expiresAt) {
      this.sessions.delete(token)
      return undefined
    }
    return s
  }

  private hydrateRecord(
    token: string,
    sidHash: string,
    data: { user: string; createdAt: number; expiresAt: number; oauthEnc: string | null },
  ): SessionRecord | undefined {
    const now = this.clock()
    if (data.expiresAt <= now) return undefined
    let credentials: OAuthCredentials | undefined
    if (this.oauth) {
      if (!data.oauthEnc) return undefined
      const opened = this.oauth.openCredentials(sidHash, data.oauthEnc)
      if (!opened || !this.oauth.isIdentityAllowed(opened.sub, data.user)) return undefined
      credentials = opened
    }
    const existing = this.sessions.get(token)
    if (existing && existing.user === data.user) {
      existing.expiresAt = data.expiresAt
      if (credentials) {
        existing.credentials = credentials
        existing.oauth ??= this.makeGrant(existing)
      }
      return existing
    }
    const record: SessionRecord = {
      token, sidHash, user: data.user,
      createdAt: data.createdAt, expiresAt: data.expiresAt, lastActiveAt: now,
      credentials,
    }
    if (credentials) record.oauth = this.makeGrant(record)
    this.sessions.set(token, record)
    return record
  }

  async getSharedSession(req: IncomingMessage): Promise<UserSession | undefined> {
    const token = this.readCookie(req)
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return undefined
    if (!this.db && !this.cache) return this.getByToken(token)

    const sidHash = digestToken(token)
    if (this.cache) {
      const cached = await this.cache.getString('sess:' + sidHash).catch(() => null)
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { user: string; createdAt: number; expiresAt: number; oauthEnc: string | null }
          const rec = this.hydrateRecord(token, sidHash, parsed)
          if (rec) return rec
        } catch {}
      }
    }
    if (!this.db) return this.getByToken(token)

    const [row] = await this.db.rows<StoredRow>(
      'SELECT sid_hash,user_sub,oauth_enc,created_ms,expires_ms,last_active_ms FROM ac_web_sessions WHERE sid_hash=?',
      sidHash,
    )
    if (!row) {
      this.sessions.delete(token)
      return undefined
    }
    const data = {
      user: String(row.user_sub),
      createdAt: Number(row.created_ms),
      expiresAt: Number(row.expires_ms),
      oauthEnc: row.oauth_enc ? String(row.oauth_enc) : null,
    }
    const rec = this.hydrateRecord(token, sidHash, data)
    if (!rec) {
      this.sessions.delete(token)
      return undefined
    }
    if (this.cache) {
      await this.cache.setString('sess:' + sidHash, JSON.stringify(data), SESSION_CACHE_TTL_SEC).catch(() => {})
    }
    return rec
  }

  /** Refresh an expiring OAuth token under a short per-session lock (coalesced across replicas). */
  async refreshOAuth(session: UserSession): Promise<boolean> {
    const record = this.sessions.get(session.token)
    if (!record?.oauth || !record.credentials || !this.oauth) return true
    if (!record.oauth.expired()) return true

    const existing = this.refreshing.get(record.sidHash)
    if (existing) return existing

    const work = this.runOAuthRefresh(record).finally(() => {
      if (this.refreshing.get(record.sidHash) === work) this.refreshing.delete(record.sidHash)
    })
    this.refreshing.set(record.sidHash, work)
    return work
  }

  private async runOAuthRefresh(record: SessionRecord): Promise<boolean> {
    const oauth = this.oauth!
    const lockKey = 'oauth:' + record.sidHash
    const lockToken = randomBytes(12).toString('hex')
    let redisLocked = false
    let dbLease: Awaited<ReturnType<Environments['acquire']>> | undefined

    try {
      if (this.cache) {
        try {
          redisLocked = await this.cache.tryAcquireLock(lockKey, lockToken, 15_000, 'throw')
          if (!redisLocked) return await this.waitForPeerRefresh(record)
        } catch {
          if (!this.db) throw new OAuthStateUnavailable()
        }
      }
      if (this.db) {
        try {
          dbLease = await new Environments(this.db, 15_000).acquire(':sess:' + record.sidHash)
        } catch (err) {
          if (err instanceof OwnerBusy) return await this.waitForPeerRefresh(record)
          throw new OAuthStateUnavailable()
        }
      }

      // Re-read DB under lock: another replica may have already rotated the token.
      if (this.db) {
        const [row] = await this.db.rows<StoredRow>(
          'SELECT sid_hash,user_sub,oauth_enc,created_ms,expires_ms,last_active_ms FROM ac_web_sessions WHERE sid_hash=?',
          record.sidHash,
        )
        if (!row) throw new Error('OAuth session revoked')
        if (row.oauth_enc) {
          const fresh = oauth.openCredentials(record.sidHash, String(row.oauth_enc))
          if (fresh && this.clock() < (fresh.refreshAt ?? fresh.expires)) {
            record.credentials = fresh
            return true
          }
        }
      }

      const next = await oauth.refreshCredentials(record.credentials!)
      record.credentials = next
      const oauthEnc = oauth.sealCredentials(record.sidHash, next)
      const now = this.clock()
      if (this.db) {
        const updated = await this.db.rows(
          'UPDATE ac_web_sessions SET oauth_enc=?,last_active_ms=? WHERE sid_hash=? RETURNING sid_hash',
          oauthEnc, now, record.sidHash,
        )
        if (!updated.length) throw new Error('OAuth session revoked')
      }
      if (this.cache) {
        const payload = JSON.stringify({
          user: record.user, createdAt: record.createdAt, expiresAt: record.expiresAt, oauthEnc,
        })
        await this.cache.setString('sess:' + record.sidHash, payload, SESSION_CACHE_TTL_SEC).catch(() => {})
      }
      return true
    } finally {
      await dbLease?.release().catch(() => {})
      if (redisLocked && this.cache) {
        await this.cache.releaseLock(lockKey, lockToken).catch(() => {})
      }
    }
  }

  private async waitForPeerRefresh(record: SessionRecord): Promise<boolean> {
    if (!this.db || !this.oauth) return false
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const [row] = await this.db.rows<StoredRow>(
        'SELECT sid_hash,user_sub,oauth_enc,created_ms,expires_ms,last_active_ms FROM ac_web_sessions WHERE sid_hash=?',
        record.sidHash,
      )
      if (!row) throw new Error('OAuth session revoked')
      if (row.oauth_enc) {
        const fresh = this.oauth.openCredentials(record.sidHash, String(row.oauth_enc))
        if (fresh && this.clock() < (fresh.refreshAt ?? fresh.expires)) {
          record.credentials = fresh
          return true
        }
      }
    }
    return false
  }

  async revoke(token: string): Promise<void> {
    this.sessions.delete(token)
    const sidHash = digestToken(token)
    if (this.db) await this.db.rows('DELETE FROM ac_web_sessions WHERE sid_hash=?', sidHash)
    if (this.cache) await this.cache.delKey('sess:' + sidHash).catch(() => {})
  }

  touch(user: string): void {
    const now = this.clock()
    for (const s of this.sessions.values()) {
      if (s.user === user && now <= s.expiresAt) s.lastActiveAt = now
    }
  }

  dshGrant(session: UserSession): WebGrant | undefined {
    return session.oauth
  }

  async activeGrant(user: string): Promise<WebGrant | undefined> {
    const now = this.clock()
    for (const s of this.sessions.values()) {
      if (s.user === user && now <= s.expiresAt && s.oauth && !s.oauth.expired()) return s.oauth
    }
    return undefined
  }

  getUserState(user: string): { activeCount: number; lastActiveAt: number } {
    const now = this.clock()
    let activeCount = 0
    let lastActiveAt = 0
    for (const [token, s] of this.sessions) {
      if (now > s.expiresAt) {
        this.sessions.delete(token)
        continue
      }
      if (s.user === user) {
        activeCount++
        if (s.lastActiveAt > lastActiveAt) lastActiveAt = s.lastActiveAt
      }
    }
    return { activeCount, lastActiveAt }
  }

  listActiveUsers(): string[] {
    const now = this.clock()
    const users = new Set<string>()
    for (const [token, s] of this.sessions) {
      if (now > s.expiresAt) {
        this.sessions.delete(token)
        continue
      }
      users.add(s.user)
    }
    return [...users]
  }

  buildSetCookie(token: string): string {
    return stringifySetCookie({
      name: this.cookieName,
      value: token,
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: Math.floor(this.ttlMs / 1000),
      ...(this.cookieSecure ? { secure: true } : {}),
    })
  }

  buildClearCookie(): string {
    return stringifySetCookie({
      name: this.cookieName,
      value: '',
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
      ...(this.cookieSecure ? { secure: true } : {}),
    })
  }
}
