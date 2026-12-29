import { randomBytes, randomUUID } from 'node:crypto'
import { policyForMode, type SandboxPolicy } from '../runtime/lifecycle-policy.js'
import type { Database } from './db.js'
import { sandboxPolicyFromProfile, type SandboxProfile } from './templates.js'
import { ensureSandboxSchema } from './sandbox-schema.js'

export { ensureSandboxSchema, sandboxSchema } from './sandbox-schema.js'

export interface SandboxRecord extends SandboxPolicy {
  sandboxId: string
  ownerSub: string
  name: string
  clusterId: string
  profileCode: string
  cubeSandboxId: string | null
  version: number
  repoInitialized: boolean
  templateId: string | null
  state: 'running' | 'pausing' | 'paused' | 'restoring' | 'terminated'
  envdTokenEnc: string | null
  trafficTokenEnc: string | null
  dshCookieEnc: string | null
  upstreamHost: string | null
  poolLabel: string
  leaseEpoch: number
  restoreDeadline: number | null
  lastSnapshotId: string | null
  lastActiveAt: number
  pausedAt: number | null
  createdAt: number
  updatedAt: number
}

const columns = {
  repoInitialized: 'repo_initialized', templateId: 'template_id',
  cubeSandboxId: 'cube_sandbox_id', profileCode: 'profile_code',
  state: 'sandbox_state', envdTokenEnc: 'envd_token_enc', trafficTokenEnc: 'traffic_token_enc',
  dshCookieEnc: 'dsh_cookie_enc', poolLabel: 'pool_label', restoreDeadline: 'restore_deadline',
  lastSnapshotId: 'last_snapshot_id', pausedAt: 'paused_at',
} as const
type RuntimePatch = Partial<Pick<SandboxRecord, keyof typeof columns>> & { activatedAt?: number }

export interface SandboxOptions {
  restoreConcurrency?: number
  restoreTimeoutMs?: number
}

type Principal = { principalType: 'human' | 'sdk_client'; principalId: string }
type Resources = {
  poolLabel?: string
  cpuMcpu?: number
  memMb?: number
  ttlMs?: number
}
export type ReservationRequest = Resources & Principal & (
  | { sandboxId: string; leaseEpoch: number }
  | { principalType: 'sdk_client'; requestId: string; workerId: string }
)
export interface Reservation {
  bind(cubeSandboxId: string): Promise<void>
  renew(): Promise<void>
  release(reason: string, scope?: 'unbound'): Promise<void>
}

const owner = `sandbox_id=? AND lease_epoch=? AND EXISTS (
  SELECT 1 FROM ac_environments e WHERE e.account=sandboxes.sandbox_id
  AND e.holder=sandboxes.lease_holder AND e.expires_ms>db_now_ms())`
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 })
const full = (message: string) => Object.assign(new Error(message), { statusCode: 429 })
const asTime = (value: unknown) => {
  if (value instanceof Date) return value.getTime()
  const iso = String(value).replace(' ', 'T')
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(iso) ? iso : iso + 'Z')
}
const timestamp = (ms: number) => new Date(ms).toISOString().slice(0, -1).replace('T', ' ')
const text = (value: unknown) => value == null ? null : String(value)

function sandbox(row: Record<string, unknown>): SandboxRecord {
  return {
    sandboxId: String(row.sandbox_id), ownerSub: String(row.owner_sub), name: String(row.name),
    clusterId: row.cluster_id ? String(row.cluster_id) : 'default',
    profileCode: row.profile_code ? String(row.profile_code) : 'standard',
    cubeSandboxId: text(row.cube_sandbox_id),
    ephemeral: Boolean(row.ephemeral), idlePolicy: row.idle_policy as SandboxRecord['idlePolicy'],
    backupEnabled: Boolean(row.backup_enabled), sessionPersist: Boolean(row.session_persist),
    version: Number(row.policy_version), repoInitialized: Boolean(row.repo_initialized),
    templateId: text(row.template_id), state: row.sandbox_state as SandboxRecord['state'],
    envdTokenEnc: text(row.envd_token_enc), trafficTokenEnc: text(row.traffic_token_enc),
    dshCookieEnc: text(row.dsh_cookie_enc), upstreamHost: text(row.upstream_host),
    poolLabel: String(row.pool_label), leaseEpoch: Number(row.lease_epoch),
    restoreDeadline: row.restore_deadline == null ? null : asTime(row.restore_deadline),
    lastSnapshotId: text(row.last_snapshot_id), lastActiveAt: asTime(row.last_active_at),
    pausedAt: row.paused_at == null ? null : asTime(row.paused_at),
    createdAt: asTime(row.created_at), updatedAt: asTime(row.updated_at),
  }
}

// Both named sandboxes and the first claim of a default sandbox initialize the same policy.
function initialProfileValues(profile?: SandboxProfile) {
  const policy = profile ? sandboxPolicyFromProfile(profile) : policyForMode('ephemeral')
  return [
    profile?.code ?? 'standard', profile?.poolLabel ?? 'interactive', profile?.cubeTemplateId ?? null,
    Number(policy.ephemeral), policy.idlePolicy, Number(policy.backupEnabled), Number(policy.sessionPersist),
    profile ? 1 : 0, profile?.defaultCpuMcpu ?? 1000, profile?.defaultMemMb ?? 2048,
  ]
}

// A pre-policy single-sandbox catalog may contain only usage and a snapshot.
// Treat that default row like a first claim, never reset an existing policy.
export function boundProfileCode(row?: SandboxRecord | null) {
  if (row && row.sandboxId === row.ownerSub && row.version === 0 && row.leaseEpoch === 0) return undefined
  return row?.profileCode
}

const initializeDefault = [
  'profile_code', 'pool_label', 'template_id', 'ephemeral', 'idle_policy', 'backup_enabled',
  'session_persist', 'policy_version', 'cpu_mcpu', 'mem_mb',
].map(col => `${col}=CASE WHEN sandboxes.sandbox_id=sandboxes.owner_sub AND sandboxes.lease_epoch=0
  AND sandboxes.policy_version=0 AND excluded.policy_version>0 THEN excluded.${col} ELSE sandboxes.${col} END`).join(', ')

export class Sandboxes {
  private readonly restoreConcurrency: number
  private readonly restoreTimeoutMs: number
  private readonly lock: string
  private readonly now: string

  constructor(private readonly db: Database, options: SandboxOptions = {}) {
    this.restoreConcurrency = options.restoreConcurrency ?? 12
    this.restoreTimeoutMs = options.restoreTimeoutMs ?? 300_000
    if (!Number.isInteger(this.restoreConcurrency) || this.restoreConcurrency < 1 || this.restoreConcurrency > 15 ||
        !Number.isSafeInteger(this.restoreTimeoutMs) || this.restoreTimeoutMs <= 0) throw Error('invalid-restore-options')
    this.lock = db.dialect === 'pg' ? ' FOR UPDATE' : ''
    this.now = db.dialect === 'pg' ? 'clock_timestamp()' : "strftime('%Y-%m-%d %H:%M:%f','now')"
  }

  ensure() {
    return ensureSandboxSchema(this.db)
  }

  async get(sandboxId: string): Promise<SandboxRecord | null> {
    const [row] = await this.db.rows('SELECT * FROM sandboxes WHERE sandbox_id=?', sandboxId)
    return row ? sandbox(row) : null
  }

  async getOwned(ownerSub: string, sandboxId: string): Promise<SandboxRecord | null> {
    const [row] = await this.db.rows(
      'SELECT * FROM sandboxes WHERE sandbox_id=? AND owner_sub=?',
      sandboxId,
      ownerSub,
    )
    return row ? sandbox(row) : null
  }

  async listByOwner(ownerSub: string): Promise<SandboxRecord[]> {
    const rows = await this.db.rows(
      'SELECT * FROM sandboxes WHERE owner_sub=? ORDER BY CASE WHEN sandbox_id=owner_sub THEN 0 ELSE 1 END, updated_at DESC',
      ownerSub,
    )
    return rows.map(sandbox)
  }

  async createSandbox(ownerSub: string, name: string, profile: SandboxProfile, maxSandboxes?: number): Promise<SandboxRecord> {
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 64 || /[\x00-\x1f\x7f]/.test(cleanName)) {
      throw Object.assign(new Error('invalid-sandbox-name'), { statusCode: 400 })
    }
    return this.db.write('sandboxes:' + ownerSub, async rows => {
      if (maxSandboxes !== undefined) {
        // The default sandbox occupies one slot before its first persistent row exists.
        const [count] = await rows('SELECT COUNT(*) + 1 AS n FROM sandboxes WHERE owner_sub=? AND sandbox_id<>owner_sub', ownerSub)
        if (Number(count!.n) >= maxSandboxes) throw full('sandbox-limit-reached')
      }
      const sandboxId = 'sb-' + randomBytes(6).toString('hex')
      const [row] = await rows(
        `INSERT INTO sandboxes(
          sandbox_id,owner_sub,name,profile_code,pool_label,template_id,
          ephemeral,idle_policy,backup_enabled,session_persist,policy_version,cpu_mcpu,mem_mb
        ) VALUES(?,?,?,?,?,?,?<>0,?,?<>0,?<>0,?,?,?) RETURNING *`,
        sandboxId,
        ownerSub,
        cleanName,
        ...initialProfileValues(profile),
      )
      if (!row) throw conflict('sandbox-create-failed')
      return sandbox(row)
    })
  }

  async deleteSandbox(ownerSub: string, sandboxId: string): Promise<void> {
    if (sandboxId === ownerSub) throw conflict('cannot-delete-default-sandbox')
    await this.db.write('sandboxes:' + ownerSub, async rows => {
      // A never-started sandbox has no lease row to lock against a concurrent first wake.
      await rows('INSERT INTO ac_environments(account) VALUES(?) ON CONFLICT(account) DO NOTHING', sandboxId)
      const [lease] = await rows(`SELECT expires_ms>db_now_ms() AS busy FROM ac_environments WHERE account=?${this.lock}`, sandboxId)
      const [row] = await rows(`SELECT 1 FROM sandboxes WHERE sandbox_id=? AND owner_sub=?
        AND sandbox_state='terminated' AND cube_sandbox_id IS NULL${this.lock}`, sandboxId, ownerSub)
      if (!row || lease?.busy) throw conflict('sandbox-busy-or-missing')
      await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='reservation-expired'
        WHERE sandbox_id=? AND ended_at IS NULL AND cube_sandbox_id IS NULL AND expires_ms<=db_now_ms()`, sandboxId)
      const [active] = await rows('SELECT 1 FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL', sandboxId)
      if (active) throw conflict('sandbox-busy-or-missing')
      await rows(`INSERT INTO ac_retained_archives(sandbox_id,owner_sub,lease_epoch,last_snapshot_id,repo_initialized,
          s3_bytes,session_count,sessions_s3_bytes,artifact_count,artifacts_s3_bytes)
        SELECT sandbox_id,owner_sub,lease_epoch,last_snapshot_id,repo_initialized,
          s3_bytes,session_count,sessions_s3_bytes,artifact_count,artifacts_s3_bytes
        FROM sandboxes WHERE sandbox_id=? AND (repo_initialized OR last_snapshot_id IS NOT NULL OR last_sync_revision>0
          OR s3_bytes+sessions_s3_bytes+artifacts_s3_bytes>0 OR session_count+artifact_count>0)`, sandboxId)
      // Retain the original usage and audit trail without keeping a live foreign key.
      const payload = this.db.dialect === 'pg' ? 'row_to_json(r)::text' : `json_object(
        'run_id',run_id,'sandbox_id',sandbox_id,'cube_sandbox_id',cube_sandbox_id,'lease_epoch',lease_epoch,
        'principal_type',principal_type,'principal_id',principal_id,'pool_label',pool_label,'cpu_mcpu',cpu_mcpu,
        'mem_mb',mem_mb,'started_at',started_at,'ended_at',ended_at,'end_reason',end_reason,
        'expires_ms',expires_ms,'request_id',request_id,'worker_id',worker_id)`
      await rows(`INSERT INTO ac_migration_archive(source,record_key,payload)
        SELECT 'deleted-sandbox-run',run_id,${payload} FROM sandbox_runs r WHERE sandbox_id=?`, sandboxId)
      await rows('DELETE FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NOT NULL', sandboxId)
      await rows('DELETE FROM ac_environments WHERE account=?', sandboxId)
      await rows('DELETE FROM sandboxes WHERE sandbox_id=? AND owner_sub=?', sandboxId, ownerSub)
    })
  }

  /** Oldest running persistent sandboxes owned by the same user, eligible for LRU pause eviction on quota overflow. */
  async findEvictableRunning(ownerSub: string, excludeSandboxId: string): Promise<SandboxRecord[]> {
    const rows = await this.db.rows(
      `SELECT * FROM sandboxes
        WHERE owner_sub=? AND sandbox_id<>? AND sandbox_state='running' AND NOT ephemeral
        ORDER BY last_active_at ASC LIMIT 16`,
      ownerSub,
      excludeSandboxId,
    )
    return rows.map(sandbox)
  }

  async listRunning(limit = 500, afterId = ''): Promise<SandboxRecord[]> {
    // Activity and state can change during a sweep. Page by the immutable primary key.
    const rows = await this.db.rows(
      "SELECT * FROM sandboxes WHERE sandbox_state='running' AND sandbox_id>? ORDER BY sandbox_id LIMIT ?",
      afterId, limit,
    )
    return rows.map(sandbox)
  }

  async setPolicy(sandboxId: string, policy: SandboxPolicy, expectedVersion: number, epoch?: number): Promise<SandboxRecord> {
    const args = [Number(policy.ephemeral), policy.idlePolicy, Number(policy.backupEnabled), Number(policy.sessionPersist)]
    const [row] = expectedVersion === 0 && epoch === undefined
      ? await this.db.rows(`INSERT INTO sandboxes(sandbox_id,owner_sub,name,ephemeral,idle_policy,backup_enabled,session_persist,policy_version)
          VALUES(?,?,?,?<>0,?,?<>0,?<>0,1)
          ON CONFLICT(sandbox_id) DO UPDATE SET ephemeral=excluded.ephemeral,idle_policy=excluded.idle_policy,
            backup_enabled=excluded.backup_enabled,session_persist=excluded.session_persist,policy_version=1,updated_at=CURRENT_TIMESTAMP
          WHERE sandboxes.policy_version=0 AND sandboxes.owner_sub=excluded.owner_sub RETURNING *`, sandboxId, sandboxId, sandboxId, ...args)
      : await this.db.rows(`UPDATE sandboxes SET ephemeral=?<>0,idle_policy=?,backup_enabled=?<>0,session_persist=?<>0,
          policy_version=policy_version+1,updated_at=CURRENT_TIMESTAMP
          WHERE policy_version=? AND ${epoch === undefined ? 'sandbox_id=?' : owner} RETURNING *`,
        ...args, expectedVersion, sandboxId, ...(epoch === undefined ? [] : [epoch]))
    if (!row) throw conflict('sandbox-policy-conflict')
    return sandbox(row)
  }

  // A peer can reattach to the same VM without changing its backup epoch.
  async reclaimDestroy(previous: SandboxRecord, previousHolder: string, holder: string) {
    const [row] = await this.db.rows(`UPDATE sandboxes SET lease_holder=?,updated_at=CURRENT_TIMESTAMP
      WHERE sandbox_id=? AND owner_sub=? AND sandbox_state='running' AND cube_sandbox_id=?
        AND lease_epoch=? AND lease_holder=? AND EXISTS (
          SELECT 1 FROM ac_environments WHERE account=? AND holder=? AND expires_ms>db_now_ms()${this.lock}
        ) RETURNING *`,
      holder, previous.sandboxId, previous.ownerSub, previous.cubeSandboxId, previous.leaseEpoch, previousHolder,
      previous.sandboxId, holder)
    return row ? sandbox(row) : null
  }

  // Lock the environment row while publishing its transition holder, so a late claimant cannot overwrite a successor.
  // When bumpEpoch is false (operating on an already-running VM), keep lease_epoch intact so active guest backups keep working.
  async claim(
    sandboxId: string,
    holder: string,
    upstreamHost?: string,
    options?: { bumpEpoch?: boolean; ownerSub?: string; profile?: SandboxProfile },
  ): Promise<SandboxRecord> {
    const ownerSub = options?.ownerSub ?? sandboxId
    const epochExpr = options?.bumpEpoch === false
      ? 'CASE WHEN sandboxes.lease_epoch>0 THEN sandboxes.lease_epoch ELSE 1 END'
      : 'sandboxes.lease_epoch+CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN 0 ELSE 1 END'
    const [row] = await this.db.rows(`INSERT INTO sandboxes(
        sandbox_id,owner_sub,name,profile_code,pool_label,template_id,
        ephemeral,idle_policy,backup_enabled,session_persist,policy_version,cpu_mcpu,mem_mb,lease_epoch,lease_holder,upstream_host)
      SELECT account,?,?,?,?,?,?<>0,?,?<>0,?<>0,?,?,?,1,holder,? FROM ac_environments
      WHERE account=? AND holder=? AND expires_ms>db_now_ms()
        AND (account=? OR EXISTS (SELECT 1 FROM sandboxes s WHERE s.sandbox_id=ac_environments.account AND s.owner_sub=?))${this.lock}
      ON CONFLICT(sandbox_id) DO UPDATE SET
        ${initializeDefault},
        lease_epoch=${epochExpr},
        restore_id=CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN sandboxes.restore_id END,
        restore_deadline=CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN sandboxes.restore_deadline END,
        lease_holder=excluded.lease_holder,upstream_host=excluded.upstream_host,updated_at=CURRENT_TIMESTAMP
      WHERE sandboxes.owner_sub=excluded.owner_sub
      RETURNING *`, ownerSub, sandboxId, ...initialProfileValues(options?.profile), upstreamHost || null, sandboxId, holder, ownerSub, ownerSub)
    if (!row) throw conflict('environment-lease-lost')
    return sandbox(row)
  }

  private date(ms: number) {
    return this.db.dialect === 'pg' ? new Date(ms).toISOString() : timestamp(ms)
  }

  async update(sandboxId: string, epoch: number, patch: RuntimePatch): Promise<SandboxRecord> {
    const sets = ['updated_at=CURRENT_TIMESTAMP']
    const args: (number | string | null)[] = []
    for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
      const value = patch[key]
      if (value === undefined) continue
      if (key.endsWith('Enc') && value !== null && !String(value).startsWith('v1:')) throw Error('unsealed-sandbox-secret')
      sets.push(columns[key] + (typeof value === 'boolean' ? '=?<>0' : '=?'))
      args.push(typeof value === 'boolean' ? Number(value) : typeof value === 'number' ? this.date(value) : value)
    }
    const finishing = patch.state && patch.state !== 'restoring'
    // Publish the new activity floor with the running state, before another gateway can reclaim it.
    if (patch.state === 'running' && patch.activatedAt !== undefined) {
      const at = this.date(patch.activatedAt)
      sets.push('last_active_at=CASE WHEN last_active_at<? THEN ? ELSE last_active_at END')
      args.push(at, at)
    }
    if (finishing) {
      sets.push('restore_id=NULL')
      if (patch.restoreDeadline === undefined) sets.push('restore_deadline=NULL')
      if (patch.pausedAt === undefined) sets.push(patch.state === 'paused' ? 'paused_at=CURRENT_TIMESTAMP' : 'paused_at=NULL')
    }
    if (patch.state === 'terminated') {
      for (const key of ['cubeSandboxId', 'envdTokenEnc', 'trafficTokenEnc', 'dshCookieEnc'] as const) {
        if (patch[key] === undefined) sets.push(columns[key] + '=NULL')
      }
    }
    const deadline = patch.state === 'running' ? ` AND (restore_deadline IS NULL OR restore_deadline>${this.now})` : ''
    const [row] = await this.db.rows(`UPDATE sandboxes SET ${sets.join(',')} WHERE ${owner}${deadline} RETURNING *`,
      ...args, sandboxId, epoch)
    if (!row) throw conflict('environment-lease-lost')
    return sandbox(row)
  }

  async touch(activity: ReadonlyMap<string, number>): Promise<void> {
    const entries = [...activity]
    const cast = this.db.dialect === 'pg' ? 'CAST(? AS TIMESTAMPTZ)' : '?'
    for (let i = 0; i < entries.length; i += 400) {
      const batch = entries.slice(i, i + 400)
      const values = batch.map(() => `(?,${cast})`).join(',')
      await this.db.rows(`WITH activity(target_id,at_time) AS (VALUES ${values})
        UPDATE sandboxes SET last_active_at=activity.at_time,updated_at=CURRENT_TIMESTAMP
        FROM activity WHERE sandbox_id=activity.target_id AND last_active_at<activity.at_time`,
        ...batch.flatMap(([sandboxId, ms]) => [sandboxId, this.date(ms)]))
    }
  }

  async expiredPauses(beforeMs: number, limit: number, afterId = ''): Promise<string[]> {
    const rows = await this.db.rows<{ sandbox_id: string }>(`SELECT sandbox_id FROM sandboxes s
      WHERE sandbox_state='paused' AND backup_enabled=TRUE AND paused_at<=? AND sandbox_id>?
      AND NOT EXISTS (SELECT 1 FROM ac_environments e WHERE e.account=s.sandbox_id AND e.expires_ms>db_now_ms())
      ORDER BY sandbox_id LIMIT ?`, this.date(beforeMs), afterId, limit)
    return rows.map(row => row.sandbox_id)
  }

  /** Find the rare unleased paused sandboxes that still hold an open quota run after an unconfirmed rollback. */
  async danglingPausedRuns(limit = 32): Promise<Array<{ runId: string; sandboxId: string; cubeSandboxId: string }>> {
    const rows = await this.db.rows(`SELECT r.run_id, s.sandbox_id, s.cube_sandbox_id
      FROM sandbox_runs r
      JOIN sandboxes s ON s.sandbox_id=r.sandbox_id AND s.cube_sandbox_id=r.cube_sandbox_id
      LEFT JOIN ac_environments e ON e.account=s.sandbox_id
      WHERE r.ended_at IS NULL AND s.sandbox_state='paused' AND s.cube_sandbox_id IS NOT NULL
        AND (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms())
      LIMIT ?`, limit)
    return rows.map(row => ({
      runId: String(row.run_id), sandboxId: String(row.sandbox_id), cubeSandboxId: String(row.cube_sandbox_id),
    }))
  }

  /** Close one specific dangling quota run after a fresh provider probe confirms the VM is paused. */
  async releaseRunIfPaused(runId: string, sandboxId: string, cubeSandboxId: string): Promise<void> {
    await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='reconciled-paused'
      WHERE run_id=? AND sandbox_id=? AND cube_sandbox_id=? AND ended_at IS NULL
      AND EXISTS (
        SELECT 1 FROM sandboxes s LEFT JOIN ac_environments e ON e.account=s.sandbox_id
        WHERE s.sandbox_id=sandbox_runs.sandbox_id AND s.sandbox_state='paused'
          AND s.cube_sandbox_id=sandbox_runs.cube_sandbox_id
          AND (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms())
      )`, runId, sandboxId, cubeSandboxId)
  }

  /** Only for confirmed provider 404s. A list omission is not evidence that the VM disappeared. */
  async lost(ids: ReadonlySet<string>): Promise<void> {
    const all = [...ids]
    for (let i = 0; i < all.length; i += 100) {
      const batch = all.slice(i, i + 100)
      await this.db.write('aresclaw.lost', async rows => {
        const gone = await rows(`SELECT s.sandbox_id,s.lease_epoch,s.cube_sandbox_id,s.sandbox_state,s.backup_enabled
          FROM sandboxes s LEFT JOIN ac_environments e ON e.account=s.sandbox_id
          WHERE (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms()) AND s.cube_sandbox_id IN (${batch.map(() => '?').join(',')})
          AND s.sandbox_state IN ('running','pausing','paused')${this.lock ? ' FOR UPDATE OF s' : ''}`, ...batch)
        for (const row of gone) {
          const args = [String(row.sandbox_id), Number(row.lease_epoch), String(row.cube_sandbox_id)]
          // Without a backup the suspended VM was the only copy. Leave its tombstone visible.
          if (row.sandbox_state !== 'paused' || row.backup_enabled) {
            await rows(`UPDATE sandboxes SET sandbox_state='terminated',cube_sandbox_id=NULL,paused_at=NULL,
              envd_token_enc=NULL,traffic_token_enc=NULL,dsh_cookie_enc=NULL,updated_at=CURRENT_TIMESTAMP
              WHERE sandbox_id=? AND lease_epoch=? AND cube_sandbox_id=?`, ...args)
          }
          await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='provider-not-found'
            WHERE sandbox_id=? AND lease_epoch<=? AND (cube_sandbox_id=? OR cube_sandbox_id IS NULL) AND ended_at IS NULL`, ...args)
        }
      })
    }
  }

  // Count and claim under a transaction-scoped lock shared by all gateways. The restore itself
  // happens after COMMIT. A crashed process cannot keep a slot beyond its database deadline.
  async acquireRestore(sandboxId: string, epoch: number) {
    const id = await this.db.write('aresclaw.restore', async rows => {
      const [current] = await rows(`SELECT sandbox_state,restore_id,restore_deadline>${this.now} AS valid FROM sandboxes
        WHERE ${owner}${this.lock}`, sandboxId, epoch)
      if (!current) throw conflict('environment-lease-lost')
      if (current.sandbox_state !== 'terminated' && current.sandbox_state !== 'restoring') throw conflict('sandbox-busy')
      if (current.restore_id && current.valid) return String(current.restore_id)
      const [count] = await rows(`SELECT COUNT(*) AS n FROM sandboxes
        WHERE restore_id IS NOT NULL AND restore_deadline>${this.now}`)
      if (Number(count!.n) >= this.restoreConcurrency) throw full('sandbox-restore-limit')
      const expires = this.db.dialect === 'pg'
        ? "clock_timestamp() + CAST(? AS bigint) * interval '1 millisecond'"
        : "strftime('%Y-%m-%d %H:%M:%f','now',(?/1000.0)||' seconds')"
      const token = randomUUID()
      const [row] = await rows(`UPDATE sandboxes SET restore_id=?,restore_deadline=${expires},
        sandbox_state='restoring',updated_at=CURRENT_TIMESTAMP WHERE ${owner} RETURNING sandbox_id`,
        token, this.restoreTimeoutMs, sandboxId, epoch)
      if (!row) throw conflict('environment-lease-lost')
      return token
    })
    return {
      release: async () => {
        await this.db.rows(`UPDATE sandboxes SET restore_id=NULL,restore_deadline=NULL,
          sandbox_state='terminated',updated_at=CURRENT_TIMESTAMP
          WHERE ${owner} AND restore_id=? AND sandbox_state='restoring'`, sandboxId, epoch, id)
      },
    }
  }

  /** End an adopted run after the gateway has confirmed the sandbox is no longer running. */
  async release(sandboxId: string, epoch: number, reason: string): Promise<void> {
    await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
      WHERE sandbox_id=? AND lease_epoch<=? AND ended_at IS NULL
      AND EXISTS (SELECT 1 FROM sandboxes WHERE ${owner})`, reason, sandboxId, epoch, sandboxId, epoch)
  }

  async reserve(request: ReservationRequest): Promise<Reservation> {
    const { principalType, principalId, cpuMcpu = 1000, memMb = 2048, ttlMs = 300_000 } = request
    const batch = 'requestId' in request
    const pool = request.poolLabel ?? (batch ? 'sdk-batch' : 'interactive')
    if (!principalId || [cpuMcpu, memMb, ttlMs].some(v => !Number.isSafeInteger(v) || v <= 0)) {
      throw Error('invalid-sandbox-reservation')
    }
    const principal = [principalType, principalId]
    const identity = batch ? 'request_id=?' : 'sandbox_id=?'
    const subject = batch ? request.requestId : request.sandboxId
    const generation = batch ? request.workerId : request.leaseEpoch
    const actor = batch
      ? `SELECT 1 FROM ac_runs WHERE id=? AND worker=? AND state IN ('starting','running','waiting')
         AND substr(owner,1,length(CAST(? AS TEXT))+1)=?||':'`
      : `SELECT cube_sandbox_id FROM sandboxes WHERE ${owner}`
    const actorArgs = batch ? [subject, generation, principalId, principalId] : [subject, generation]
    const lost = () => conflict('sandbox-reservation-lost')
    // The lock is per principal. A quota check and its pending run commit together before
    // calling Cube. All handles are fenced by both a unique run ID and the current owner.
    const run = await this.db.write(`aresclaw.quota:${principalType}:${principalId}`, async rows => {
      const [active] = await rows(actor + this.lock, ...actorArgs)
      if (!active) throw lost()
      await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='reservation-expired'
        WHERE principal_type=? AND principal_id=? AND ended_at IS NULL AND expires_ms<=db_now_ms()`, ...principal)
      const [previous] = await rows(`SELECT * FROM sandbox_runs WHERE ${identity} AND ended_at IS NULL${this.lock}`, subject)
      // The old process may have died after bind() but before publishing running. In that
      // case we must allow either adoption or replacement once Cube has been queried.
      const takeover = previous && !batch && Number(previous.lease_epoch) !== generation
      if (previous && takeover && (!active.cube_sandbox_id || previous.cube_sandbox_id !== active.cube_sandbox_id)) {
        await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='unpublished'
          WHERE run_id=?`, String(previous.run_id))
      } else if (previous) {
        if (previous.principal_type !== principalType || previous.principal_id !== principalId ||
            previous.pool_label !== pool || Number(previous.cpu_mcpu) !== cpuMcpu || Number(previous.mem_mb) !== memMb ||
            (batch && previous.worker_id !== request.workerId)) throw conflict('sandbox-reservation-conflict')
        if (takeover) {
          await rows('UPDATE sandbox_runs SET lease_epoch=? WHERE run_id=?', generation, String(previous.run_id))
        }
        return String(previous.run_id)
      }
      await rows(`INSERT INTO tenant_quotas(principal_type,principal_id,max_running_sandboxes) VALUES(?,?,2)
        ON CONFLICT(principal_type,principal_id) DO NOTHING`, ...principal)
      const [quota] = await rows(`SELECT * FROM tenant_quotas WHERE principal_type=? AND principal_id=?${this.lock}`, ...principal)
      const [usage] = await rows(`SELECT COUNT(*) AS n,SUM(cpu_mcpu) AS cpu,SUM(mem_mb) AS mem FROM sandbox_runs
        WHERE principal_type=? AND principal_id=? AND ended_at IS NULL`, ...principal)
      if (Number(usage!.n) >= Number(quota!.max_running_sandboxes) ||
          Number(usage!.cpu) + cpuMcpu > Number(quota!.max_cpu_mcpu) ||
          Number(usage!.mem) + memMb > Number(quota!.max_mem_mb)) throw full('sandbox-quota-exceeded')
      const id = randomUUID()
      await rows(`INSERT INTO sandbox_runs(run_id,principal_type,principal_id,sandbox_id,lease_epoch,request_id,worker_id,
        pool_label,cpu_mcpu,mem_mb,expires_ms) VALUES(?,?,?,?,?,?,?,?,?,?,db_now_ms()+?)`, id, ...principal,
        batch ? null : subject, batch ? null : generation, batch ? subject : null, batch ? generation : null,
        pool, cpuMcpu, memMb, ttlMs)
      return id
    })

    const key = `run_id=? AND ${batch ? 'worker_id' : 'lease_epoch'}=? AND ended_at IS NULL`
    const guard = `${key} AND (expires_ms IS NULL OR expires_ms>db_now_ms()) AND EXISTS (${actor})`
    return {
      bind: async (cubeSandboxId) => {
        if (!cubeSandboxId) throw lost()
        const [row] = await this.db.rows(`UPDATE sandbox_runs SET cube_sandbox_id=?,expires_ms=${batch ? 'db_now_ms()+?' : 'NULL'}
          WHERE (cube_sandbox_id IS NULL OR cube_sandbox_id=?) AND ${guard} RETURNING run_id`,
          cubeSandboxId, ...(batch ? [ttlMs] : []), cubeSandboxId, run, generation, ...actorArgs)
        if (!row) throw lost()
      },
      renew: async () => {
        const [row] = await this.db.rows(`UPDATE sandbox_runs SET
          expires_ms=CASE WHEN expires_ms IS NULL THEN NULL ELSE db_now_ms()+? END
          WHERE ${guard} RETURNING run_id`, ttlMs, run, generation, ...actorArgs)
        if (!row) throw lost()
      },
      release: async (reason, scope) => {
        await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
          WHERE ${key}${scope === 'unbound' ? ' AND cube_sandbox_id IS NULL' : ''}${batch ? '' : ' AND EXISTS (' + actor + ')'}`,
          reason, run, generation, ...(batch ? [] : actorArgs))
      },
    }
  }
}
