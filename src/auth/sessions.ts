import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Database } from '../agent/db.js'
import type { GatewayCache } from '../storage/redis.js'
import type { AccountStore } from './accounts.js'
import { digestToken, PasswordSessionDb } from './session-db.js'
import type { WebGrant, WebOAuth } from './web-oauth.js'

export function readUniqueCookie(req: IncomingMessage, name: string): string | undefined {
  const matches = req.headers.cookie?.split(';').map(c => c.trim()).filter(c => c.startsWith(name + '='))
  return matches?.length === 1 ? matches[0]!.slice(name.length + 1) : undefined
}

export interface UserSession {
  token: string
  user: string
  epoch: string
  createdAt: number
  expiresAt: number
  lastActiveAt: number
  oauth?: WebGrant
}

interface FailureWindow {
  count: number
  resetAt: number
}

export class SessionStore {
  private sessions = new Map<string, UserSession>()
  private passwords?: PasswordSessionDb
  private oauth?: WebOAuth
  private sharedDb?: Database
  private cache?: GatewayCache
  private readonly revoked = new Map<string, number>()
  private readonly failures = new Map<string, FailureWindow>()
  private ttlMs: number
  private readonly clock: () => number
  readonly cookieName: string
  readonly cookieSecure: boolean
  readonly cookieDomain?: string

  constructor(options: {
    ttlMs: number
    cookieSecure: boolean
    cookieDomain?: string
    clock?: () => number
    db?: Database
    cache?: GatewayCache
  }) {
    this.ttlMs = options.ttlMs
    this.cookieSecure = options.cookieSecure
    this.cookieDomain = options.cookieDomain?.trim() || undefined
    // RFC 6265: __Host- cookies cannot carry a Domain attribute; use acaccess with Secure when sharing across project subdomains.
    this.cookieName = this.cookieSecure && !this.cookieDomain ? '__Host-acaccess' : 'acaccess'
    this.clock = options.clock ?? Date.now
    this.sharedDb = options.db
    this.cache = options.cache
  }

  enableSharedState(options: { db?: Database; cache?: GatewayCache }): void {
    if (options.db) this.sharedDb = options.db
    if (options.cache) this.cache = options.cache
  }

  useWebOAuth(oauth: WebOAuth) {
    if (oauth.secure !== this.cookieSecure || this.passwords || (this.oauth && this.oauth !== oauth)) {
      throw Error('Incompatible Web OAuth session configuration')
    }
    this.oauth = oauth
    this.ttlMs = Math.min(this.ttlMs, 8 * 3600_000)
  }

  /** Call once at startup before listening. Password changes and deleted accounts invalidate old cookies. */
  async restorePasswords(db: Database, accounts: AccountStore, bindingKey: string, disabled = false) {
    if (this.sessions.size || this.passwords || (this.oauth && !disabled)) throw Error('Session store already in use')
    const persistence = new PasswordSessionDb(db, accounts, bindingKey, this.cookieName)
    this.sessions = await persistence.load(this.clock(), this.ttlMs, disabled)
    if (!disabled) this.passwords = persistence
  }

  async createPassword(user: string, existingToken?: string): Promise<UserSession> {
    if (!this.passwords) return this.create(user, existingToken)
    const session = this.issue(user)
    const previous = existingToken ? digestToken(existingToken) : undefined
    await this.passwords.save(session, previous)
    if (previous) this.sessions.delete(previous)
    this.sessions.set(digestToken(session.token), session)
    return session
  }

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
    const raw = await this.cache.getString('loginfail:' + ip)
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
    if (this.cache) {
      const count = this.failures.get(ip)?.count ?? 1
      void this.cache.setString('loginfail:' + ip, String(count), 60)
    }
  }

  clearFailures(ip: string): void {
    this.failures.delete(ip)
    if (this.cache) void this.cache.delKey('loginfail:' + ip)
  }

  create(user: string, existingToken?: string): UserSession {
    const session = this.issue(user)
    if (existingToken) {
      if (this.oauth) {
        const old = this.oauth.openSession(existingToken, this.clock(), this.ttlMs)
        if (old) this.forgetOAuth(old)
      } else {
        this.sessions.delete(digestToken(existingToken))
      }
    }
    this.sessions.set(digestToken(session.token), session)
    return session
  }

  private issue(user: string): UserSession {
    this.prune()
    const now = this.clock()
    // Keep one shared epoch across all concurrent devices/tabs for this user.
    let epoch: string | undefined
    for (const s of this.sessions.values()) {
      if (s.user === user && s.expiresAt > now) {
        epoch = s.epoch
        break
      }
    }
    return {
      token: randomBytes(32).toString('base64url'),
      user,
      epoch: epoch ?? randomBytes(12).toString('hex'),
      createdAt: now,
      expiresAt: now + this.ttlMs,
      lastActiveAt: now,
    }
  }

  getByToken(token: string | undefined): UserSession | undefined {
    if (!token) return undefined
    const hash = digestToken(token)
    const session = this.sessions.get(hash)
    if (!session) return undefined
    if (session.expiresAt <= this.clock() || this.passwords?.valid(hash, session) === false) {
      this.sessions.delete(hash)
      return undefined
    }
    // Restored sessions only get a raw token when the browser presents the corresponding cookie.
    session.token ||= token
    return session
  }

  getFromRequest(req: IncomingMessage): UserSession | undefined {
    const value = this.readCookie(req)
    if (!value || !this.oauth) return this.getByToken(value)
    const session = this.oauth.openSession(value, this.clock(), this.ttlMs, req, token => this.getByToken(token))
    if (!session) return
    const hash = digestToken(session.token)
    if (this.revoked.has(hash)) return
    this.sessions.set(hash, session)
    return session
  }

  /** Stateless shared session lookup: validates password sessions in DB and OAuth revocations across replicas. */
  async getSharedSession(req: IncomingMessage): Promise<UserSession | undefined> {
    if (this.oauth) {
      const session = this.getFromRequest(req)
      if (!session) return undefined
      const hash = digestToken(session.token)
      if (await this.isOAuthRevoked(hash)) {
        this.forgetOAuth(session)
        return undefined
      }
      return session
    }
    if (!this.passwords) return this.getFromRequest(req)
    const token = this.readCookie(req)
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return
    const hash = digestToken(token)
    const session = await this.passwords.find(hash, this.clock(), this.ttlMs)
    if (!session || session.expiresAt <= this.clock()) {
      this.sessions.delete(hash)
      return
    }
    session.token = token
    session.lastActiveAt = this.sessions.get(hash)?.lastActiveAt ?? this.clock()
    this.sessions.set(hash, session)
    return session
  }

  private async isOAuthRevoked(hash: string): Promise<boolean> {
    if (this.revoked.has(hash)) return true
    if (this.cache) {
      const hit = await this.cache.getString('oauth:revoked:' + hash)
      if (hit === '1') return true
    }
    if (this.sharedDb) {
      const rows = await this.sharedDb.rows<{ expires_ms: number | string }>(
        "SELECT expires_ms FROM ac_oauth_state WHERE token_hash=? AND kind='revoked' AND expires_ms>?",
        'rev:' + hash,
        this.clock(),
      ).catch(() => [])
      if (rows.length > 0) return true
    }
    return false
  }

  private async readRotatedOAuth(rotKey: string): Promise<string | null> {
    if (this.cache) {
      const hit = await this.cache.getString('oauth:' + rotKey)
      if (hit) return hit
    }
    if (this.sharedDb) {
      const [row] = await this.sharedDb.rows<{ payload: string }>(
        "SELECT payload FROM ac_oauth_state WHERE token_hash=? AND kind='rotated' AND expires_ms>?",
        rotKey,
        this.clock(),
      ).catch(() => [])
      if (row?.payload) return row.payload
    }
    return null
  }

  private async writeRotatedOAuth(rotKey: string, sealed: string): Promise<void> {
    if (this.cache) await this.cache.setString('oauth:' + rotKey, sealed, 60)
    if (this.sharedDb) {
      await this.sharedDb.rows(
        `INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES(?,'rotated',?,?)
         ON CONFLICT(token_hash) DO UPDATE SET payload=excluded.payload,expires_ms=excluded.expires_ms`,
        rotKey,
        sealed,
        this.clock() + 60_000,
      ).catch(() => {})
    }
  }

  private async tryAcquireOAuthRefreshLock(lockKey: string, holder: string): Promise<boolean> {
    if (this.cache) return this.cache.tryAcquireLock('oauth-refresh:' + lockKey, holder, 10_000)
    if (this.sharedDb) {
      const now = this.clock()
      const rows = await this.sharedDb.rows(
        `INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES(?,'lock',?,?)
         ON CONFLICT(token_hash) DO UPDATE SET payload=excluded.payload,expires_ms=excluded.expires_ms
         WHERE ac_oauth_state.expires_ms<=? RETURNING token_hash`,
        'lock:' + lockKey,
        holder,
        now + 10_000,
        now,
      ).catch(() => [])
      return rows.length > 0
    }
    return true
  }

  private async releaseOAuthRefreshLock(lockKey: string, holder: string): Promise<void> {
    if (this.cache) await this.cache.releaseLock('oauth-refresh:' + lockKey, holder)
    if (this.sharedDb) {
      await this.sharedDb.rows(
        "DELETE FROM ac_oauth_state WHERE token_hash=? AND kind='lock' AND payload=?",
        'lock:' + lockKey,
        holder,
      ).catch(() => {})
    }
  }

  readCookie(req: IncomingMessage): string | undefined {
    return readUniqueCookie(req, this.cookieName)
  }

  async refreshOAuth(session: UserSession, req: IncomingMessage, res: ServerResponse) {
    const grant = session.oauth
    if (!grant || !this.oauth) return
    if (grant.expired()) {
      if (this.cache || this.sharedDb) {
        const hash = digestToken(session.token)
        const rev = this.oauth.grantRevision(grant)
        const rotKey = `rot:${hash}:${rev}`
        const existing = await this.readRotatedOAuth(rotKey)
        if (existing && this.oauth.applySealedSession(session, existing, this.clock(), this.ttlMs)) {
          // Already refreshed by a peer replica.
        } else {
          const holder = randomBytes(12).toString('hex')
          const acquired = await this.tryAcquireOAuthRefreshLock(hash, holder)
          if (acquired) {
            try {
              const again = await this.readRotatedOAuth(rotKey)
              if (!again || !this.oauth.applySealedSession(session, again, this.clock(), this.ttlMs)) {
                await grant.accessToken()
                await this.writeRotatedOAuth(rotKey, this.oauth.sealSession(session))
              }
            } finally {
              await this.releaseOAuthRefreshLock(hash, holder)
            }
          } else {
            const deadline = Date.now() + 8_000
            let applied = false
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 25))
              const rotated = await this.readRotatedOAuth(rotKey)
              if (rotated && this.oauth.applySealedSession(session, rotated, this.clock(), this.ttlMs)) {
                applied = true
                break
              }
            }
            if (!applied) await grant.accessToken()
          }
        }
      } else {
        await grant.accessToken()
      }
    }
    if (this.oauth.needsRenewal(req, grant)) {
      // Include a rotated refresh token without extending the original login deadline.
      res.setHeader('set-cookie', this.buildSetCookie(session.token))
    }
  }

  buildSetCookie(token: string): string {
    let value = token
    let maxAge = Math.floor(this.ttlMs / 1000)
    if (this.oauth) {
      const session = this.getByToken(token)
      if (!session) throw Error('Invalid Web OAuth session')
      maxAge = Math.ceil((session.expiresAt - this.clock()) / 1000)
      value = this.oauth.sealSession(session)
    }
    const domainAttr = this.cookieDomain ? `; Domain=${this.cookieDomain}` : ''
    const attrs = `${this.cookieName}=${value}; Max-Age=${Math.max(0, maxAge)}; Path=/${domainAttr}; HttpOnly; SameSite=Lax`
    const cookie = this.cookieSecure ? `${attrs}; Secure` : attrs
    if (this.oauth && cookie.length > 4096) {
      this.sessions.delete(digestToken(token))
      throw Error('Web OAuth session exceeds browser cookie limit')
    }
    return cookie
  }

  buildClearCookie(): string {
    const domainAttr = this.cookieDomain ? `; Domain=${this.cookieDomain}` : ''
    const attrs = `${this.cookieName}=; Max-Age=0; Path=/${domainAttr}; HttpOnly; SameSite=Lax`
    return this.cookieSecure ? `${attrs}; Secure` : attrs
  }

  async revoke(token: string | undefined): Promise<UserSession | undefined> {
    if (!token) return undefined
    const hash = digestToken(token)
    const existing = this.sessions.get(hash)
    if (this.passwords) await this.passwords.remove(hash)
    if (existing?.oauth || this.oauth) {
      const expiresAt = existing?.expiresAt ?? (this.clock() + this.ttlMs)
      if (existing) this.forgetOAuth(existing)
      else this.revoked.set(hash, expiresAt)
      const ttlSec = Math.max(1, Math.ceil((expiresAt - this.clock()) / 1000))
      if (this.cache) await this.cache.setString('oauth:revoked:' + hash, '1', ttlSec)
      if (this.sharedDb) {
        await this.sharedDb.rows(
          `INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES(?,'revoked','1',?)
           ON CONFLICT(token_hash) DO UPDATE SET expires_ms=excluded.expires_ms`,
          'rev:' + hash,
          expiresAt,
        ).catch(() => {})
      }
    } else {
      this.sessions.delete(hash)
    }
    return existing
  }

  // The browser clears the cookie on logout. Also reject stale in-flight copies on this owner.
  private forgetOAuth(session: UserSession) {
    const hash = digestToken(session.token)
    this.revoked.set(hash, session.expiresAt)
    this.sessions.delete(hash)
  }

  touch(user: string): number {
    const now = this.clock()
    for (const s of this.sessions.values()) {
      if (s.user === user && s.expiresAt > now) {
        s.lastActiveAt = now
      }
    }
    return now
  }

  getUserState(user: string): { activeCount: number; epoch?: string; lastActiveAt: number; expiresAt: number } {
    this.prune()
    const now = this.clock()
    let activeCount = 0
    let epoch: string | undefined
    let lastActiveAt = 0
    let expiresAt = 0
    for (const s of this.sessions.values()) {
      if (s.user === user && s.expiresAt > now) {
        activeCount++
        epoch = s.epoch
        lastActiveAt = Math.max(lastActiveAt, s.lastActiveAt)
        expiresAt = Math.max(expiresAt, s.expiresAt)
      }
    }
    return { activeCount, epoch, lastActiveAt, expiresAt }
  }

  listActiveUsers(): string[] {
    this.prune()
    const now = this.clock()
    const users = new Set<string>()
    for (const s of this.sessions.values()) {
      if (s.expiresAt > now) users.add(s.user)
    }
    return [...users]
  }

  activeGrant(user: string): WebGrant | undefined {
    for (const session of this.sessions.values()) {
      if (session.user === user && session.expiresAt > this.clock() && session.oauth) return session.oauth
    }
    return undefined
  }

  prune(): void {
    const now = this.clock()
    for (const [hash, expires] of this.revoked) if (expires <= now) this.revoked.delete(hash)
    for (const [hash, s] of this.sessions) {
      if (s.expiresAt <= now || this.passwords?.valid(hash, s) === false) this.sessions.delete(hash)
    }
  }
}

export function isSameOriginAllowed(req: IncomingMessage, expectedOrigin: string): boolean {
  const origin = req.headers.origin
  if (origin && origin !== expectedOrigin) return false
  const secFetchSite = req.headers['sec-fetch-site']
  if (secFetchSite === 'cross-site') {
    const isNavGet = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate'
    if (!isNavGet) return false
  }
  return true
}
