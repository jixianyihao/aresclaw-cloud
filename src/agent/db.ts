import { legacyFingerprint, openInstanceSecret } from '../runtime/instance-compat.js'
import { upgradeBindings, keySchema } from './instance-bindings.js'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import type { SecretBox } from '../auth/seal.js'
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
    next_ms BIGINT, retry_ms BIGINT NOT NULL DEFAULT 0, revision BIGINT NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS ac_next_wake ON ac_environments (next_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_session_creates (
    owner TEXT NOT NULL, ticket TEXT NOT NULL, sandbox_id TEXT NOT NULL,
    preparing_until_ms BIGINT, session_id TEXT, synced BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(owner,ticket))`,
  `CREATE TABLE IF NOT EXISTS ac_runs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, ticket TEXT NOT NULL,
    payload TEXT NOT NULL, state TEXT NOT NULL, schedule_id TEXT, session_id TEXT,
    output TEXT, error TEXT, worker TEXT, created_ms BIGINT NOT NULL, updated_ms BIGINT NOT NULL,
    UNIQUE(owner,ticket))`,
  `CREATE INDEX IF NOT EXISTS ac_run_queue ON ac_runs (state,created_ms)`,
  `CREATE INDEX IF NOT EXISTS ac_run_owner ON ac_runs (owner,created_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_schedules (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, ticket TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL, next_ms BIGINT, created_ms BIGINT NOT NULL, UNIQUE(owner,ticket))`,
  `CREATE INDEX IF NOT EXISTS ac_next_schedule ON ac_schedules (state,next_ms)`,
  ...keySchema,
  `CREATE TABLE IF NOT EXISTS ac_sandbox_jobs (
    job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL,
    state TEXT NOT NULL, result_json TEXT, error TEXT, expires_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_expires ON ac_sandbox_jobs (expires_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_oauth_state (
    token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, expires_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_state_expires ON ac_oauth_state (expires_ms)`,
  `CREATE TABLE IF NOT EXISTS ac_sandbox_pins (
    pin_id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, expires_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_pins_sandbox ON ac_sandbox_pins (sandbox_id, expires_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_pins_expires ON ac_sandbox_pins (expires_ms)`,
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
    pg.on('error', (err) => logError('AGENT_DB_CONNECTION_LOST', undefined, err))
    db = {
      dialect: 'pg',
      rows: postgresRows(pg),
      async write(key, fn) {
        const client = await pg.connect()
        try {
          // The statements after a contended advisory lock must see the previous holder's commit.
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
    const path = join(realpathSync.native(dir), 'agent.db')
    const sqlite = new DatabaseSync(path)
    sqlite.function('legacy_fingerprint', { deterministic: true }, id => legacyFingerprint(String(id)))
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
    // CREATE TABLE IF NOT EXISTS alone can race on a fresh PostgreSQL database.
    await db.write('aresclaw.schema', async rows => {
      for (const statement of schema) await rows(statement)
      await upgradeBindings(rows, db.dialect)
    })
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}

export async function purgeExpiredCommands(db: Pick<Database, 'rows'>) {
  // Recheck expiry if a concurrent completion has extended the result's lifetime.
  await db.rows(`DELETE FROM ac_sandbox_jobs WHERE expires_ms<=db_now_ms() AND job_id IN (
    SELECT job_id FROM ac_sandbox_jobs WHERE expires_ms<=db_now_ms() ORDER BY expires_ms LIMIT 100
  )`)
}

export async function purgeExpiredOAuthState(db: Pick<Database, 'rows'>) {
  await db.rows(`DELETE FROM ac_oauth_state WHERE expires_ms<=db_now_ms() AND token_hash IN (
    SELECT token_hash FROM ac_oauth_state WHERE expires_ms<=db_now_ms() ORDER BY expires_ms LIMIT 100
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
  reserveAlarm(nextMs: number): Promise<void>
  checkpoint(nextMs: number | null, revision: number): Promise<void>
  release(): Promise<void>
}

/** A random generation is never reused, including when one gateway reopens the same account. */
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
      account,
      holder,
      this.ttlMs,
    )
    if (!acquired.length) throw new OwnerBusy()
    return {
      holder,
      check: async (ttlMs = this.ttlMs) => {
        const ok = await this.db.rows(
          `UPDATE ac_environments SET expires_ms=${clock} + ? WHERE account=? AND holder=?
           AND expires_ms>${clock} RETURNING account`,
          Math.min(this.ttlMs, ttlMs),
          account,
          holder,
        )
        if (!ok.length) throw new Error('environment-lease-lost')
      },
      // If a writer dies after publishing the manifest, the earlier wake remains discoverable.
      // An abandoned candidate can wake the old revision early. Only DSH can deliver its tasks.
      reserveAlarm: async (nextMs) => {
        const ok = await this.db.rows(
          `UPDATE ac_environments SET next_ms=CASE WHEN next_ms IS NULL OR next_ms>? THEN ? ELSE next_ms END,
            retry_ms=0, expires_ms=${clock}+? WHERE account=? AND holder=? AND expires_ms>${clock} RETURNING account`,
          nextMs,
          nextMs,
          this.ttlMs,
          account,
          holder,
        )
        if (!ok.length) throw new Error('environment-lease-lost')
      },
      checkpoint: async (nextMs, revision) => {
        const ok = await this.db.rows(
          `UPDATE ac_environments SET next_ms=?,revision=?,retry_ms=0 WHERE account=? AND holder=?
           AND expires_ms>${clock} AND revision<=? RETURNING account`,
          nextMs,
          revision,
          account,
          holder,
          revision,
        )
        if (!ok.length) throw new Error('environment-checkpoint-rejected')
      },
      release: async () => {
        await this.db.rows(
          'UPDATE ac_environments SET holder=NULL,expires_ms=0 WHERE account=? AND holder=?',
          account,
          holder,
        )
      },
    }
  }

  async due(leadMs: number, limit: number) {
    return this.db.rows<{ account: string; next_ms: number | string }>(
      `SELECT account,next_ms FROM ac_environments
       WHERE next_ms<=db_now_ms()+? AND expires_ms<=db_now_ms() AND retry_ms<=db_now_ms()
       ORDER BY next_ms LIMIT ?`,
      leadMs,
      limit,
    )
  }

  async retryLater(account: string) {
    await this.db.rows(
      `UPDATE ac_environments SET retry_ms=db_now_ms()+30000 WHERE account=? AND expires_ms<=db_now_ms()`,
      account,
    )
  }

  /** Record a cross-replica active-use pin so peer replicas do not pause or evict the sandbox mid-operation. */
  async pin(sandboxId: string, ttlMs: number): Promise<string> {
    const pinId = randomUUID()
    await this.db.rows(
      `INSERT INTO ac_sandbox_pins(pin_id,sandbox_id,expires_ms) VALUES(?,?,db_now_ms()+?)`,
      pinId,
      sandboxId,
      Math.max(1_000, Math.floor(ttlMs)),
    )
    return pinId
  }

  async renewPin(pinId: string, ttlMs: number): Promise<void> {
    await this.db.rows(
      `UPDATE ac_sandbox_pins SET expires_ms=db_now_ms()+? WHERE pin_id=?`,
      Math.max(1_000, Math.floor(ttlMs)),
      pinId,
    )
  }

  async unpin(pinId: string): Promise<void> {
    await this.db.rows('DELETE FROM ac_sandbox_pins WHERE pin_id=?', pinId)
  }

  async hasActivePin(sandboxId: string): Promise<boolean> {
    const rows = await this.db.rows(
      'SELECT 1 AS ok FROM ac_sandbox_pins WHERE sandbox_id=? AND expires_ms>db_now_ms() LIMIT 1',
      sandboxId,
    )
    return rows.length > 0
  }
}

export type SandboxKeyRecord = {
  sandbox_id: string
  account: string
  provider: string
  cube_sandbox_id: string
  envd_token: string
  created_ms: number | string
  updated_ms: number | string
  revoked_ms: number | string | null
}

/** Enterprise-managed per-sandbox envd access tokens stored in PG/SQLite for gateway control and auditability. */
export class SandboxKeys {
  constructor(readonly db: Database, private readonly box?: SecretBox) {}

  async protectExisting() {
    if (!this.box) return
    const rows = await this.db.rows<{cube_sandbox_id: string; envd_token: string}>(
      "SELECT cube_sandbox_id, envd_token FROM ac_sandbox_keys WHERE revoked_ms IS NULL AND envd_token NOT LIKE 'v1:%'",
    )
    for (const row of rows) {
      await this.db.rows('UPDATE ac_sandbox_keys SET envd_token=? WHERE cube_sandbox_id=? AND envd_token=? AND revoked_ms IS NULL',
        this.box.seal(row.envd_token, 'envd:' + row.cube_sandbox_id), row.cube_sandbox_id, row.envd_token)
    }
    await this.db.rows("UPDATE ac_sandbox_keys SET envd_token='' WHERE revoked_ms IS NOT NULL AND envd_token<>''")
  }

  async record(entry: {
    sandboxId?: string
    account: string
    provider: string
    cubeSandboxId: string
    envdToken: string
  }): Promise<void> {
    await this.db.rows(
      `INSERT INTO ac_sandbox_keys(sandbox_id,account,provider,cube_sandbox_id,envd_token,created_ms,updated_ms,revoked_ms)
       VALUES(?,?,?,?,?,db_now_ms(),db_now_ms(),NULL)
       ON CONFLICT(cube_sandbox_id) DO UPDATE SET
         account=excluded.account,
         sandbox_id=excluded.sandbox_id,
         envd_token=excluded.envd_token,
         updated_ms=db_now_ms(),
         revoked_ms=NULL`,
      entry.sandboxId ?? entry.account, entry.account, entry.provider, entry.cubeSandboxId,
      this.box ? this.box.seal(entry.envdToken, 'envd:' + entry.cubeSandboxId) : entry.envdToken,
    )
  }

  async assign(cubeSandboxId: string, account: string, sandboxId = account): Promise<void> {
    await this.db.rows(
      `UPDATE ac_sandbox_keys SET account=?,sandbox_id=?,updated_ms=db_now_ms() WHERE cube_sandbox_id=? AND revoked_ms IS NULL`,
      account, sandboxId, cubeSandboxId,
    )
  }

  async revoke(cubeSandboxId: string): Promise<void> {
    await this.db.rows(
      `UPDATE ac_sandbox_keys SET envd_token='',revoked_ms=db_now_ms(),updated_ms=db_now_ms() WHERE cube_sandbox_id=? AND revoked_ms IS NULL`,
      cubeSandboxId,
    )
  }

  activeCubeBindings(account?: string, sandboxId?: string) {
    return this.db.rows<{ account: string; sandbox_id: string; cube_sandbox_id: string }>(
      "SELECT account,sandbox_id,cube_sandbox_id FROM ac_sandbox_keys WHERE provider='cubesandbox' AND revoked_ms IS NULL" +
        (account === undefined ? '' : ' AND account=?') + (sandboxId === undefined ? '' : ' AND sandbox_id=?'),
      ...(account === undefined ? [] : [account]), ...(sandboxId === undefined ? [] : [sandboxId]),
    )
  }

  // Only an already-provisioned model proxy token can require the old prefix.
  async getLegacyTokenKey(prefix: string): Promise<SandboxKeyRecord | null> {
    const digest = this.db.dialect === 'pg'
      ? "left(encode(sha256(convert_to(cube_sandbox_id,'UTF8')),'hex'),12)"
      : 'legacy_fingerprint(cube_sandbox_id)'
    const keys = await this.db.rows<{cube_sandbox_id: string}>(
      `SELECT cube_sandbox_id FROM ac_sandbox_keys WHERE revoked_ms IS NULL AND ${digest}=? LIMIT 2`, prefix)
    return keys.length === 1 ? this.getActive(keys[0]!.cube_sandbox_id) : null
  }

  async getActive(cubeSandboxId: string): Promise<SandboxKeyRecord | null> {
    const [row] = await this.db.rows<SandboxKeyRecord>(
      'SELECT * FROM ac_sandbox_keys WHERE cube_sandbox_id=? AND revoked_ms IS NULL',
      cubeSandboxId,
    )
    if (!row) return null
    if (this.box) row.envd_token = openInstanceSecret(this.box, row.envd_token, cubeSandboxId, id => 'envd:' + id)
    else if (row.envd_token.startsWith('v1:')) throw new Error('Missing ARES_STATE_KEY')
    return row
  }
}
