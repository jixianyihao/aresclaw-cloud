import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseCookie, stringifySetCookie } from 'cookie'
import type { Database } from '../agent/db.js'
import type { GatewayCache } from '../storage/redis.js'
import type { AccountStore } from './accounts.js'
import { digestToken, PasswordSessionDb } from './session-db.js'
import type { WebGrant, WebOAuth } from './web-oauth.js'

function appendSetCookie(res: ServerResponse, cookie: string, cookieName: string): void {
  const existing = typeof res.getHeader === 'function' ? res.getHeader('set-cookie') : undefined
  const list = Array.isArray(existing)
    ? existing.map(String)
    : typeof existing === 'string'
      ? [existing]
      : []
  const prefix = cookieName + '='
  const next = list.filter((entry) => !entry.startsWith(prefix))
  next.push(cookie)
  res.setHeader('set-cookie', next.length === 1 ? next[0]! : next)
}

export function readUniqueCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie
  if (!raw) return undefined
  // Reject duplicate cookie names to defend against cookie tossing before parsing.
  const count = raw.split(';').filter((c) => c.trim().startsWith(name + '=')).length
  if (count !== 1) return undefined
  return parseCookie(raw, { decode: (v) => v })[name]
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

export class OAuthStateUnavailable extends Error {
  constructor() { super('oauth-state-unavailable') }
}

interface FailureWindow {
  count: number
  resetAt: number
}

export class SessionStore {
  private sessions = new Map<string, UserSession>()
  private passwords?: PasswordSessionDb
  private oauth?: WebOAuth
  private readonly dshGrants = new WeakMap<WebGrant, WebGrant>()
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
    if (this.cache) {
      // Atomic INCR+EXPIRE across gateway replicas so distributed brute-force attempts accumulate.
      void this.cache.checkRateLimit('loginfail:' + ip, 7, 60)
    }
  }

  clearFailures(ip: string): void {
    this.failures.delete(ip)
    if (this.cache) void this.cache.delKey('ratelimit:loginfail:' + ip)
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

  private openOAuthFromRequest(req: IncomingMessage): { session: UserSession; hash: string } | undefined {
    const value = this.readCookie(req)
    if (!value || !this.oauth) return undefined
    const session = this.oauth.openSession(value, this.clock(), this.ttlMs, req, token => this.getByToken(token))
    if (!session) return undefined
    const hash = digestToken(session.token)
    if (this.revoked.has(hash)) return undefined
    return { session, hash }
  }

  getFromRequest(req: IncomingMessage): UserSession | undefined {
    const value = this.readCookie(req)
    if (!value || !this.oauth) return this.getByToken(value)
    const opened = this.openOAuthFromRequest(req)
    if (!opened) return undefined
    this.sessions.set(opened.hash, opened.session)
    return opened.session
  }

  /** Stateless shared session lookup: validates password sessions in DB and OAuth revocations across replicas. */
  async getSharedSession(req: IncomingMessage): Promise<UserSession | undefined> {
    if (this.oauth) {
      const opened = this.openOAuthFromRequest(req)
      if (!opened) return undefined
      if (await this.isOAuthRevoked(opened.hash)) {
        this.forgetOAuth(opened.session)
        return undefined
      }
      this.sessions.set(opened.hash, opened.session)
      return opened.session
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
      const hit = await this.cache.getString('oauth:revoked:' + hash, this.sharedDb ? undefined : 'throw')
        .catch(() => { throw new OAuthStateUnavailable() })
      if (hit === '1') return true
    }
    if (this.sharedDb) {
      const rows = await this.sharedDb.rows<{ expires_ms: number | string }>(
        "SELECT expires_ms FROM ac_oauth_state WHERE token_hash=? AND kind='revoked' AND expires_ms>?",
        'rev:' + hash,
        this.clock(),
      ).catch(() => { throw new OAuthStateUnavailable() })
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

  private async acquireOAuthRefreshLock(hash: string): Promise<'busy' | 'unavailable' | (() => Promise<void>)> {
    const holder = randomBytes(12).toString('hex')
    const key = 'oauth-refresh:' + hash
    const cache = this.cache
    const redis = await cache?.tryAcquireLock(key, holder, 10_000, 'throw').catch(() => null)
    if (redis === false) return 'busy'
    const releaseRedis = async () => {
      if (redis) await cache?.releaseLock(key, holder)
    }
    const db = this.sharedDb
    if (!db) return redis ? releaseRedis : 'unavailable'

    // Even a healthy replica must contend with peers that have lost Redis.
    const rows = await db.rows(
      `INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES(?,'lock',?,db_now_ms()+10000)
       ON CONFLICT(token_hash) DO UPDATE SET payload=excluded.payload,expires_ms=excluded.expires_ms
       WHERE ac_oauth_state.expires_ms<=db_now_ms() RETURNING token_hash`,
      'lock:' + hash, holder,
    ).catch(() => null)
    if (!rows?.length) {
      await releaseRedis()
      return rows ? 'busy' : 'unavailable'
    }
    return async () => {
      await db.rows(
        "DELETE FROM ac_oauth_state WHERE token_hash=? AND kind='lock' AND payload=?",
        'lock:' + hash, holder,
      ).catch(() => {}) // The lease also expires if the database disconnects.
      await releaseRedis()
    }
  }

  readCookie(req: IncomingMessage): string | undefined {
    return readUniqueCookie(req, this.cookieName)
  }

  private async refreshSharedOAuth(session: UserSession, grant: WebGrant, oauth: WebOAuth): Promise<boolean> {
    const hash = digestToken(session.token)
    const revision = oauth.grantRevision(grant)
    const rotKey = `rot:${hash}:${revision}`
    const reuse = async () => {
      if (oauth.grantRevision(grant) > revision) return true
      const sealed = await this.readRotatedOAuth(rotKey)
      return !!sealed && oauth.applySealedSession(session, sealed, this.clock(), this.ttlMs)
    }
    if (await reuse()) return true
    const release = await this.acquireOAuthRefreshLock(hash)
    if (release === 'unavailable') return false
    if (release === 'busy') {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
        if (await reuse()) return true
      }
      return false
    }
    try {
      if (!await reuse()) {
        await grant.accessToken()
        await this.writeRotatedOAuth(rotKey, oauth.sealSession(session))
      }
      return true
    } finally {
      await release()
    }
  }

  // Keep a stable identity for the DSH cookie cache. Long-running launches and
  // background handshakes share the same refresh lock as the HTTP entry point.
  dshGrant(session: UserSession): WebGrant | undefined {
    const grant = session.oauth
    const oauth = this.oauth
    if (!grant || !oauth) return grant
    let managed = this.dshGrants.get(grant)
    if (!managed) {
      managed = {
        user: grant.user,
        expired: () => grant.expired(),
        accessToken: async () => {
          if (this.getByToken(session.token) !== session) throw Error('OAuth session expired')
          if (grant.expired() && (this.cache || this.sharedDb)) {
            if (await this.isOAuthRevoked(digestToken(session.token))) throw Error('OAuth session revoked')
            if (!await this.refreshSharedOAuth(session, grant, oauth) || grant.expired()) throw Error('oauth-refresh-busy')
          }
          return grant.accessToken()
        },
      }
      this.dshGrants.set(grant, managed)
    }
    return managed
  }

  async refreshOAuth(session: UserSession, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const grant = session.oauth
    if (!grant || !this.oauth) return true
    if (grant.expired()) {
      if (this.cache || this.sharedDb) {
        if (!await this.refreshSharedOAuth(session, grant, this.oauth)) return false
      } else {
        await grant.accessToken()
      }
    }
    await this.renewOAuthCookie(session, req, res)
    return true
  }

  // A DSH handshake can rotate the token even if the enclosing operation later fails.
  async withOAuthRenewal<T>(session: UserSession | undefined, req: IncomingMessage, res: ServerResponse,
    action: (grant?: WebGrant) => Promise<T>): Promise<T> {
    if (!session?.oauth) return action()
    try {
      return await action(this.dshGrant(session))
    } finally {
      if (!res.headersSent && !res.destroyed) await this.renewOAuthCookie(session, req, res)
    }
  }

  private async renewOAuthCookie(session: UserSession, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!session.oauth || !this.oauth?.needsRenewal(req, session.oauth)) return
    if (await this.isOAuthRevoked(digestToken(session.token)) || this.getByToken(session.token) !== session) return
    appendSetCookie(res, this.buildSetCookie(session.token), this.cookieName)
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
    const cookie = stringifySetCookie({
      name: this.cookieName,
      value,
      maxAge: Math.max(0, maxAge),
      path: '/',
      ...(this.cookieDomain ? { domain: this.cookieDomain } : {}),
      httpOnly: true,
      sameSite: 'lax',
      ...(this.cookieSecure ? { secure: true } : {}),
    })
    if (this.oauth && cookie.length > 4096) {
      this.sessions.delete(digestToken(token))
      throw Error('Web OAuth session exceeds browser cookie limit')
    }
    return cookie
  }

  buildClearCookie(): string {
    return stringifySetCookie({
      name: this.cookieName,
      value: '',
      maxAge: 0,
      path: '/',
      ...(this.cookieDomain ? { domain: this.cookieDomain } : {}),
      httpOnly: true,
      sameSite: 'lax',
      ...(this.cookieSecure ? { secure: true } : {}),
    })
  }

  async revoke(token: string | undefined): Promise<UserSession | undefined> {
    if (!token) return undefined
    const hash = digestToken(token)
    const existing = this.sessions.get(hash)
    if (this.passwords) await this.passwords.remove(hash)
    if (existing?.oauth || this.oauth) {
      const expiresAt = existing?.expiresAt ?? (this.clock() + this.ttlMs)
      // Keep the local session retryable until the authoritative store confirms revocation.
      if (this.sharedDb) {
        await this.sharedDb.rows(
          `INSERT INTO ac_oauth_state(token_hash,kind,payload,expires_ms) VALUES(?,'revoked','1',?)
           ON CONFLICT(token_hash) DO UPDATE SET expires_ms=excluded.expires_ms`,
          'rev:' + hash,
          expiresAt,
        ).catch(() => { throw new OAuthStateUnavailable() })
      }
      if (this.cache) {
        const ttlSec = Math.max(1, Math.ceil((expiresAt - this.clock()) / 1000))
        const stored = await this.cache.setString('oauth:revoked:' + hash, '1', ttlSec)
        if (!stored && !this.sharedDb) throw new OAuthStateUnavailable()
      }
      if (existing) this.forgetOAuth(existing)
      else this.revoked.set(hash, expiresAt)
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

  async activeGrant(user: string): Promise<WebGrant | undefined> {
    for (const [hash, session] of this.sessions) {
      if (session.user !== user || session.expiresAt <= this.clock() || !session.oauth) continue
      if (await this.isOAuthRevoked(hash)) {
        this.forgetOAuth(session)
        continue
      }
      if (this.sessions.get(hash) === session) return this.dshGrant(session)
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
