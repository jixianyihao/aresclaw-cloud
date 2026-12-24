import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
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
  private readonly sessions = new Map<string, UserSession>()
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
    if (existingToken) this.sessions.delete(existingToken)

    const session: UserSession = {
      token: randomBytes(32).toString('base64url'),
      user,
      epoch: epoch ?? randomBytes(12).toString('hex'),
      createdAt: now,
      expiresAt: now + this.ttlMs,
      lastActiveAt: now,
    }
    this.sessions.set(session.token, session)
    return session
  }

  getByToken(token: string | undefined): UserSession | undefined {
    if (!token) return undefined
    const session = this.sessions.get(token)
    if (!session) return undefined
    if (session.expiresAt <= this.clock()) {
      this.sessions.delete(token)
      return undefined
    }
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

  revoke(token: string | undefined): UserSession | undefined {
    if (!token) return undefined
    const existing = this.sessions.get(token)
    this.sessions.delete(token)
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
    for (const [token, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(token)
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
