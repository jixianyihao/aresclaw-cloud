import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { logError } from '../server/log.js'

type Param = string | number | null
type Row = Record<string, unknown>

/** Only group short SQL operations in a write. Never hold a transaction across a sandbox call. */
export interface Database {
  dialect: 'pg' | 'sqlite'
  rows<T extends Row>(sql: string, ...args: Param[]): Promise<T[]>
  write<T>(key: string, fn: (rows: Database['rows']) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export function postgresRows(client: Pool | PoolClient): Database['rows'] {
  return async <T extends Row>(sql: string, ...args: Param[]) => {
    let index = 0
    const q = sql
      .replaceAll('?', () => '$' + ++index)
      .replaceAll('db_now_ms()', '(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint')
    return (await client.query<T>(q, args)).rows
  }
}

// DatabaseSync must not wait for another connection whose COMMIT is queued on this event loop.
const sqliteWriters = new Map<string, Promise<void>>()
async function serialized<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = sqliteWriters.get(path)
  let release!: () => void
  const next = new Promise<void>((resolve) => { release = resolve })
  sqliteWriters.set(path, next)
  try {
    await previous
    return await operation()
  } finally {
    release()
    if (sqliteWriters.get(path) === next) sqliteWriters.delete(path)
  }
}

const schema = [
  `CREATE TABLE IF NOT EXISTS ac_environments (
    account TEXT PRIMARY KEY, holder TEXT, expires_ms BIGINT NOT NULL DEFAULT 0,
    next_ms BIGINT, retry_ms BIGINT NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS ac_next_wake ON ac_environments (next_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_sandbox_pins (
    pin_id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, expires_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_pins_sandbox ON ac_sandbox_pins (sandbox_id, expires_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_pins_expires ON ac_sandbox_pins (expires_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_web_sessions (
    sid_hash TEXT PRIMARY KEY, user_sub TEXT NOT NULL, oauth_enc TEXT,
    created_ms BIGINT NOT NULL, expires_ms BIGINT NOT NULL, last_active_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON ac_web_sessions (user_sub)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON ac_web_sessions (expires_ms)`,
]

export async function openDatabase(dir: string, url?: string): Promise<Database> {
  let db: Database
  if (url) {
    const pg = new Pool({
      connectionString: url,
      max: 10,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    })
    pg.on('error', (err) => logError('DB_CONNECTION_LOST', undefined, err))
    db = {
      dialect: 'pg',
      rows: postgresRows(pg),
      async write(key, fn) {
        const client = await pg.connect()
        try {
          await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
          const result = await fn(postgresRows(client))
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      },
      close: () => pg.end(),
    }
  } else {
    const { DatabaseSync } = await import('node:sqlite')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(realpathSync.native(dir), 'aresclaw.db')
    const sqlite = new DatabaseSync(path)
    sqlite.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    const rows = async <T extends Row>(sql: string, ...args: Param[]) => {
      const q = sql.replaceAll('db_now_ms()', "CAST(unixepoch('subsec')*1000 AS INTEGER)")
      return sqlite.prepare(q).all(...args) as T[]
    }
    db = {
      dialect: 'sqlite',
      rows: <T extends Row>(sql: string, ...args: Param[]) => serialized(path, () => rows<T>(sql, ...args)),
      write(_key, fn) {
        return serialized(path, async () => {
          sqlite.exec('BEGIN IMMEDIATE')
          try {
            const result = await fn(rows)
            sqlite.exec('COMMIT')
            return result
          } catch (error) {
            sqlite.exec('ROLLBACK')
            throw error
          }
        })
      },
      async close() {
        await serialized(path, async () => sqlite.close())
      },
    }
  }
  try {
    await db.write('aresclaw.schema', async rows => {
      for (const statement of schema) await rows(statement)
    })
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}

export async function purgeExpiredSessions(db: Pick<Database, 'rows'>) {
  await db.rows(`DELETE FROM ac_web_sessions WHERE expires_ms<=db_now_ms() AND sid_hash IN (
    SELECT sid_hash FROM ac_web_sessions WHERE expires_ms<=db_now_ms() ORDER BY expires_ms LIMIT 100
  )`)
}

export async function purgeExpiredPins(db: Pick<Database, 'rows'>) {
  await db.rows(`DELETE FROM ac_sandbox_pins WHERE expires_ms<=db_now_ms() AND pin_id IN (
    SELECT pin_id FROM ac_sandbox_pins WHERE expires_ms<=db_now_ms() ORDER BY expires_ms LIMIT 100
  )`)
}

export class OwnerBusy extends Error {
  constructor() {
    super('environment-owned-by-another-worker')
  }
}

export interface Ownership {
  readonly holder: string
  check(ttlMs?: number): Promise<void>
  setAlarm(nextMs: number | null): Promise<void>
  release(): Promise<void>
}

/** Short-lived per-sandbox transition lock & governance leader lease. */
export class Environments {
  constructor(
    readonly db: Pick<Database, 'rows'>,
    readonly ttlMs: number,
  ) {}

  async acquire(account: string): Promise<Ownership> {
    const holder = randomUUID()
    const clock = 'db_now_ms()'
    const acquired = await this.db.rows(
      `INSERT INTO ac_environments(account,holder,expires_ms) VALUES(?,?,${clock} + ?)
       ON CONFLICT(account) DO UPDATE SET holder=excluded.holder,expires_ms=excluded.expires_ms
       WHERE ac_environments.expires_ms <= ${clock} RETURNING account`,
      account, holder, this.ttlMs,
    )
    if (!acquired.length) throw new OwnerBusy()
    return {
      holder,
      check: async (ttlMs = this.ttlMs) => {
        const ok = await this.db.rows(
          `UPDATE ac_environments SET expires_ms=${clock} + ? WHERE account=? AND holder=?
           AND expires_ms>${clock} RETURNING account`,
          Math.min(this.ttlMs, ttlMs), account, holder,
        )
        if (!ok.length) throw new Error('environment-lease-lost')
      },
      setAlarm: async (nextMs) => {
        const ok = await this.db.rows(
          `UPDATE ac_environments SET next_ms=?, retry_ms=0, expires_ms=${clock}+?
           WHERE account=? AND holder=? AND expires_ms>${clock} RETURNING account`,
          nextMs, this.ttlMs, account, holder,
        )
        if (!ok.length) throw new Error('environment-lease-lost')
      },
      release: async () => {
        await this.db.rows(
          'UPDATE ac_environments SET holder=NULL,expires_ms=0 WHERE account=? AND holder=?',
          account, holder,
        )
      },
    }
  }

  async due(leadMs: number, limit: number) {
    return this.db.rows<{ account: string; next_ms: number | string }>(
      `SELECT account,next_ms FROM ac_environments
       WHERE next_ms<=db_now_ms()+? AND expires_ms<=db_now_ms() AND retry_ms<=db_now_ms()
       ORDER BY next_ms LIMIT ?`,
      leadMs, limit,
    )
  }

  async retryLater(account: string) {
    await this.db.rows(
      `UPDATE ac_environments SET retry_ms=db_now_ms()+30000 WHERE account=? AND expires_ms<=db_now_ms()`,
      account,
    )
  }

  async pin(sandboxId: string, ttlMs: number, customPinId?: string): Promise<string> {
    const pinId = customPinId ?? ('work:' + randomUUID())
    await this.db.rows(
      `INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES(?,?,db_now_ms()+?)
       ON CONFLICT(pin_id) DO UPDATE SET sandbox_id=excluded.sandbox_id, expires_ms=excluded.expires_ms`,
      pinId, sandboxId, Math.max(1_000, Math.floor(ttlMs)),
    )
    return pinId
  }

  async renewPin(pinId: string, ttlMs: number): Promise<void> {
    await this.db.rows(
      `UPDATE ac_sandbox_pins SET expires_ms=db_now_ms()+? WHERE pin_id=?`,
      Math.max(1_000, Math.floor(ttlMs)), pinId,
    )
  }

  async renewPins(pinIds: string[], ttlMs: number): Promise<void> {
    if (!pinIds.length) return
    const ttl = Math.max(1_000, Math.floor(ttlMs))
    for (let i = 0; i < pinIds.length; i += 200) {
      const batch = pinIds.slice(i, i + 200)
      await this.db.rows(
        `UPDATE ac_sandbox_pins SET expires_ms=db_now_ms()+? WHERE pin_id IN (${batch.map(() => '?').join(',')})`,
        ttl, ...batch,
      )
    }
  }

  async unpin(pinId: string): Promise<void> {
    await this.db.rows('DELETE FROM ac_sandbox_pins WHERE pin_id=?', pinId)
  }

  async hasActivePin(sandboxId: string, includeWs = false): Promise<boolean> {
    const filter = includeWs ? '' : " AND pin_id NOT LIKE 'ws:%'"
    const rows = await this.db.rows(
      `SELECT 1 AS ok FROM ac_sandbox_pins WHERE sandbox_id=?${filter} AND expires_ms>db_now_ms() LIMIT 1`,
      sandboxId,
    )
    return rows.length > 0
  }
}
