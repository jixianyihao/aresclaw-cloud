import { createHash } from 'node:crypto'
import type { Database } from '../agent/db.js'
import type { AccountStore } from './accounts.js'
import type { UserSession } from './sessions.js'

type SessionRow = {
  token_hash: string; account: string; epoch: string; created_ms: number | string
  expires_ms: number | string; binding: string
}

export function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Password sessions only. No OAuth grants, cookies, or raw browser tokens cross the DB boundary. */
export class PasswordSessionDb {
  private readonly key: Buffer
  private readonly bindings = new WeakMap<UserSession, string>()

  constructor(
    private readonly db: Database,
    private readonly accounts: AccountStore,
    bindingKey: string,
    private readonly cookieName: string,
  ) {
    if (!/^[a-f0-9]{64}$/i.test(bindingKey)) throw Error('Invalid ARES_STATE_KEY')
    this.key = Buffer.from(bindingKey, 'hex')
  }

  private sign(hash: string, s: UserSession) {
    const claims = JSON.stringify([this.cookieName, hash, s.epoch, s.createdAt, s.expiresAt])
    return this.accounts.sessionProof(s.user, this.key, claims)
  }

  valid(hash: string, session: UserSession): boolean {
    const binding = this.bindings.get(session)
    return binding === undefined || binding === this.sign(hash, session)
  }

  private restore(row: SessionRow, now: number, ttlMs: number): UserSession | undefined {
    const createdAt = Number(row.created_ms)
    const expiresAt = Number(row.expires_ms)
    const session: UserSession = {
      token: '', user: row.account, epoch: row.epoch, createdAt, expiresAt, lastActiveAt: createdAt,
    }
    if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= now || expiresAt > createdAt + ttlMs || this.sign(row.token_hash, session) !== row.binding) return
    this.bindings.set(session, row.binding)
    return session
  }

  async find(hash: string, now: number, ttlMs: number) {
    const [row] = await this.db.rows<SessionRow>(
      'SELECT token_hash, account, epoch, created_ms, expires_ms, binding FROM ac_web_sessions WHERE token_hash=?', hash,
    )
    return row && this.restore(row, now, ttlMs)
  }

  async load(now: number, ttlMs: number, disabled: boolean) {
    const loaded = new Map<string, UserSession>()
    await this.db.rows(
      'CREATE TABLE IF NOT EXISTS ac_web_sessions (token_hash TEXT PRIMARY KEY, account TEXT NOT NULL, ' +
      'epoch TEXT NOT NULL, created_ms BIGINT NOT NULL, expires_ms BIGINT NOT NULL, binding TEXT NOT NULL)',
    )
    await this.db.rows('CREATE INDEX IF NOT EXISTS ac_web_sessions_expiry ON ac_web_sessions(expires_ms)')
    if (disabled) {
      // Enabling OAuth or auto-login invalidates password sessions even if the mode is later reverted.
      await this.db.rows('DELETE FROM ac_web_sessions')
      return loaded
    }
    await this.db.rows('DELETE FROM ac_web_sessions WHERE expires_ms <= ?', now)
    const rows = await this.db.rows<SessionRow>(
      'SELECT token_hash, account, epoch, created_ms, expires_ms, binding FROM ac_web_sessions',
    )
    for (const row of rows) {
      const session = this.restore(row, now, ttlMs)
      if (session) loaded.set(row.token_hash, session)
      else await this.remove(row.token_hash)
    }
    return loaded
  }

  async save(session: UserSession, replaceHash?: string) {
    if (session.oauth) throw Error('Cannot persist OAuth grants')
    const hash = digestToken(session.token)
    const binding = this.sign(hash, session)
    if (!binding) throw Error('Unknown session account')
    await this.db.rows('DELETE FROM ac_web_sessions WHERE expires_ms <= ?', session.createdAt)
    const values = [hash, session.user, session.epoch, session.createdAt, session.expiresAt, binding]
    // A failed rotation must leave the old login intact. UPDATE is atomic in both PG and SQLite.
    const rotated = replaceHash && await this.db.rows(
      'UPDATE ac_web_sessions SET token_hash=?,account=?,epoch=?,created_ms=?,expires_ms=?,binding=? WHERE token_hash=? RETURNING token_hash',
      ...values, replaceHash)
    if (!rotated?.length) {
      await this.db.rows(
        'INSERT INTO ac_web_sessions(token_hash,account,epoch,created_ms,expires_ms,binding) VALUES(?,?,?,?,?,?)',
        ...values)
    }
    this.bindings.set(session, binding)
  }

  async remove(hash: string) {
    await this.db.rows('DELETE FROM ac_web_sessions WHERE token_hash=?', hash)
  }
}
