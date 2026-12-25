import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Database } from '../agent/db.js'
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
  private readonly revoked = new Map<string, number>()
  private readonly failures = new Map<string, FailureWindow>()
  private ttlMs: number
  private readonly clock: () => number
  readonly cookieName: string
  readonly cookieSecure: boolean

  constructor(options: { ttlMs: number; cookieSecure: boolean; clock?: () => number }) {
    this.ttlMs = options.ttlMs
    this.cookieSecure = options.cookieSecure
    this.cookieName = options.cookieSecure ? '__Host-acaccess' : 'acaccess'
    this.clock = options.clock ?? Date.now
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

  recordFailure(ip: string): void {
    const now = this.clock()
    const entry = this.failures.get(ip)
    if (!entry || now > entry.resetAt) {
      this.failures.set(ip, { count: 1, resetAt: now + 60_000 })
      return
    }
    entry.count++
  }

  clearFailures(ip: string): void {
    this.failures.delete(ip)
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

  /** In a fleet, the login may have been issued, rotated or revoked on another replica. */
  async getSharedSession(req: IncomingMessage): Promise<UserSession | undefined> {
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

  readCookie(req: IncomingMessage): string | undefined {
    return readUniqueCookie(req, this.cookieName)
  }

  async refreshOAuth(session: UserSession, req: IncomingMessage, res: ServerResponse) {
    const grant = session.oauth
    if (!grant) return
    if (grant.expired()) await grant.accessToken()
    if (this.oauth?.needsRenewal(req, grant)) {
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
    const attrs = `${this.cookieName}=${value}; Max-Age=${Math.max(0, maxAge)}; Path=/; HttpOnly; SameSite=Lax`
    const cookie = this.cookieSecure ? `${attrs}; Secure` : attrs
    if (this.oauth && cookie.length > 4096) {
      this.sessions.delete(digestToken(token))
      throw Error('Web OAuth session exceeds browser cookie limit')
    }
    return cookie
  }

  buildClearCookie(): string {
    const attrs = `${this.cookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`
    return this.cookieSecure ? `${attrs}; Secure` : attrs
  }

  async revoke(token: string | undefined): Promise<UserSession | undefined> {
    if (!token) return undefined
    const hash = digestToken(token)
    const existing = this.sessions.get(hash)
    if (this.passwords) await this.passwords.remove(hash)
    if (existing?.oauth) this.forgetOAuth(existing)
    else this.sessions.delete(hash)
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
