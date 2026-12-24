import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Database } from '../agent/db.js'
import type { AccountStore } from './accounts.js'
import { digestToken, PasswordSessionDb } from './session-db.js'
import type { WebGrant } from './web-oauth.js'

export interface UserSession {
  token: string
  user: string
  epoch: string
  createdAt: number
  expiresAt: number
  lastActiveAt: number
  oauth?: WebGrant
  dshCookie?: string
  dshSandboxId?: string
}

interface FailureWindow {
  count: number
  resetAt: number
}

export class SessionStore {
  private sessions = new Map<string, UserSession>()
  private passwords?: PasswordSessionDb
  private readonly failures = new Map<string, FailureWindow>()
  private readonly ttlMs: number
  private readonly clock: () => number
  readonly cookieName: string
  readonly cookieSecure: boolean

  constructor(options: { ttlMs: number; cookieSecure: boolean; clock?: () => number }) {
    this.ttlMs = options.ttlMs
    this.cookieSecure = options.cookieSecure
    this.cookieName = options.cookieSecure ? '__Host-acaccess' : 'acaccess'
    this.clock = options.clock ?? Date.now
  }

  /** Call once at startup before listening. Password changes and deleted accounts invalidate old cookies. */
  async restorePasswords(db: Database, accounts: AccountStore, bindingKey: string, disabled = false) {
    if (this.sessions.size || this.passwords) throw Error('Session store already in use')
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
    if (existingToken) this.sessions.delete(digestToken(existingToken))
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
    return this.getByToken(this.readCookie(req))
  }

  readCookie(req: IncomingMessage): string | undefined {
    const header = req.headers.cookie
    if (!header) return undefined
    const prefix = `${this.cookieName}=`
    for (const part of header.split(';')) {
      const trimmed = part.trim()
      if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length)
    }
    return undefined
  }

  buildSetCookie(token: string): string {
    const maxAge = Math.max(0, Math.floor(this.ttlMs / 1000))
    const attrs = `${this.cookieName}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax`
    return this.cookieSecure ? `${attrs}; Secure` : attrs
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
    this.sessions.delete(hash)
    return existing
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
