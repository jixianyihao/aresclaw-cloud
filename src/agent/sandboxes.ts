import { randomBytes, randomUUID } from 'node:crypto'
import type { SandboxPolicy } from '../runtime/lifecycle-policy.js'
import type { Database } from './db.js'
import { BUILTIN_PROFILES, sandboxPolicyFromProfile, type SandboxProfile } from './templates.js'
import { ensureSandboxSchema } from './sandbox-schema.js'

export { ensureSandboxSchema, sandboxSchema } from './sandbox-schema.js'

export interface SandboxRecord extends SandboxPolicy {
  sandboxId: string
  ownerSub: string
  name: string
  clusterId: string
  profileCode: string
  cubeSandboxId: string | null
  dshPid: number | null
  launchPath: string | null
  vmCreatedAt: number | null
  repoInitialized: boolean
  templateId: string | null
  state: 'running' | 'pausing' | 'paused' | 'restoring' | 'terminated'
  pendingAction: 'restart' | 'destroy' | null
  envdTokenEnc: string | null
  trafficTokenEnc: string | null
  dshCookieEnc: string | null
  poolLabel: string
  leaseEpoch: number
  restoreDeadline: number | null
  lastSnapshotId: string | null
  lastSyncedAt: number | null
  oversizedSkippedCount: number
  lastActiveAt: number
  pausedAt: number | null
  createdAt: number
  updatedAt: number
}

export function sandboxDisplayName(sandboxId: string, owner: string, name: string): string {
  return sandboxId === owner && name === owner ? '默认沙盒' : name
}

const columns = {
  repoInitialized: 'repo_initialized',
  templateId: 'template_id',
  cubeSandboxId: 'cube_sandbox_id',
  dshPid: 'dsh_pid',
  launchPath: 'launch_path',
  vmCreatedAt: 'vm_created_at',
  profileCode: 'profile_code',
  state: 'sandbox_state',
  pendingAction: 'pending_action',
  envdTokenEnc: 'envd_token_enc',
  trafficTokenEnc: 'traffic_token_enc',
  dshCookieEnc: 'dsh_cookie_enc',
  poolLabel: 'pool_label',
  restoreDeadline: 'restore_deadline',
  lastSnapshotId: 'last_snapshot_id',
  lastSyncedAt: 'last_synced_at',
  oversizedSkippedCount: 'oversized_skipped_count',
  pausedAt: 'paused_at',
} as const
type RuntimePatch = Partial<Pick<SandboxRecord, keyof typeof columns>> & {
  state?: Exclude<SandboxRecord['state'], 'terminated'>
  activatedAt?: number
}

export interface SandboxOptions {
  restoreConcurrency?: number
  restoreTimeoutMs?: number
}

export interface ReservationRequest {
  ownerSub: string
  sandboxId: string
  leaseEpoch: number
  poolLabel?: string
  cpuMcpu?: number
  memMb?: number
  ttlMs?: number
}

export interface Reservation {
  bind(cubeSandboxId: string, starting?: boolean): Promise<void>
  renew(): Promise<void>
  release(reason: string, scope?: 'unbound'): Promise<void>
}

const owner = `sandbox_id=? AND lease_epoch=? AND EXISTS (
  SELECT 1 FROM ac_environments e WHERE e.account=sandboxes.sandbox_id
  AND e.holder=sandboxes.lease_holder AND e.expires_ms>db_now_ms())`
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 })
const terminateSql = `UPDATE sandboxes SET sandbox_state='terminated',pending_action=NULL,cube_sandbox_id=NULL,paused_at=NULL,
  dsh_pid=NULL,launch_path=NULL,vm_created_at=NULL,restore_id=NULL,restore_deadline=NULL,
  envd_token_enc=NULL,traffic_token_enc=NULL,dsh_cookie_enc=NULL,updated_at=CURRENT_TIMESTAMP`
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
    sandboxId: String(row.sandbox_id),
    ownerSub: String(row.owner_sub),
    name: String(row.name),
    clusterId: row.cluster_id ? String(row.cluster_id) : 'default',
    profileCode: row.profile_code ? String(row.profile_code) : 'standard',
    cubeSandboxId: text(row.cube_sandbox_id),
    dshPid: row.dsh_pid == null ? null : Number(row.dsh_pid),
    launchPath: text(row.launch_path),
    vmCreatedAt: row.vm_created_at == null ? null : asTime(row.vm_created_at),
    idlePolicy: row.idle_policy as SandboxRecord['idlePolicy'],
    backupEnabled: Boolean(row.backup_enabled),
    sessionPersist: Boolean(row.session_persist),
    repoInitialized: Boolean(row.repo_initialized),
    templateId: text(row.template_id),
    state: row.sandbox_state as SandboxRecord['state'],
    pendingAction: row.pending_action as SandboxRecord['pendingAction'],
    envdTokenEnc: text(row.envd_token_enc),
    trafficTokenEnc: text(row.traffic_token_enc),
    dshCookieEnc: text(row.dsh_cookie_enc),
    poolLabel: String(row.pool_label),
    leaseEpoch: Number(row.lease_epoch),
    restoreDeadline: row.restore_deadline == null ? null : asTime(row.restore_deadline),
    lastSnapshotId: text(row.last_snapshot_id),
    lastSyncedAt: row.last_synced_at == null ? null : asTime(row.last_synced_at),
    oversizedSkippedCount: Number(row.oversized_skipped_count ?? 0),
    lastActiveAt: asTime(row.last_active_at),
    pausedAt: row.paused_at == null ? null : asTime(row.paused_at),
    createdAt: asTime(row.created_at),
    updatedAt: asTime(row.updated_at),
  }
}

function initialProfileValues(profile?: SandboxProfile) {
  const effective = profile ?? { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'dsh-standard' }
  const policy = sandboxPolicyFromProfile(effective)
  return [
    effective.code, effective.poolLabel, profile?.cubeTemplateId ?? null,
    policy.idlePolicy, Number(policy.backupEnabled), Number(policy.sessionPersist),
    effective.defaultCpuMcpu, effective.defaultMemMb,
  ]
}

export class Sandboxes {
  private readonly restoreConcurrency: number
  private readonly restoreTimeoutMs: number
  private readonly lock: string
  private readonly now: string

  constructor(readonly db: Database, options: SandboxOptions = {}) {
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

  async getByCubeId(cubeSandboxId: string): Promise<SandboxRecord | null> {
    const [row] = await this.db.rows('SELECT * FROM sandboxes WHERE cube_sandbox_id=?', cubeSandboxId)
    return row ? sandbox(row) : null
  }

  async cubeBindings(ids: string[]) {
    if (!ids.length) return new Map<string, { owner: string; name: string }>()
    const rows = await this.db.rows<{ cube_sandbox_id: string; sandbox_id: string; owner_sub: string; name: string }>(
      `SELECT cube_sandbox_id, sandbox_id, owner_sub, name FROM sandboxes
       WHERE cube_sandbox_id IN (${ids.map(() => '?').join(',')})`, ...ids)
    return new Map(rows.map(row => [row.cube_sandbox_id, {
      owner: row.owner_sub, name: sandboxDisplayName(row.sandbox_id, row.owner_sub, row.name),
    }]))
  }

  async listActiveBindings(): Promise<Array<{ sandboxId: string; ownerSub: string; cubeSandboxId: string; state: SandboxRecord['state'] }>> {
    const rows = await this.db.rows(
      "SELECT sandbox_id, owner_sub, cube_sandbox_id, sandbox_state FROM sandboxes WHERE cube_sandbox_id IS NOT NULL AND sandbox_state IN ('running','pausing','paused')",
    )
    return rows.map((r) => ({
      sandboxId: String(r.sandbox_id),
      ownerSub: String(r.owner_sub),
      cubeSandboxId: String(r.cube_sandbox_id),
      state: r.sandbox_state as SandboxRecord['state'],
    }))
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
        const [count] = await rows('SELECT COUNT(*) + 1 AS n FROM sandboxes WHERE owner_sub=? AND sandbox_id<>owner_sub', ownerSub)
        if (Number(count!.n) >= maxSandboxes) throw full('sandbox-limit-reached')
      }
      const sandboxId = 'sb-' + randomBytes(6).toString('hex')
      const [row] = await rows(
        `INSERT INTO sandboxes(
          sandbox_id,owner_sub,name,profile_code,pool_label,template_id,
          idle_policy,backup_enabled,session_persist,cpu_mcpu,mem_mb
        ) VALUES(?,?,?,?,?,?,?,?<>0,?<>0,?,?) RETURNING *`,
        sandboxId, ownerSub, cleanName, ...initialProfileValues(profile),
      )
      if (!row) throw conflict('sandbox-create-failed')
      return sandbox(row)
    })
  }

  async deleteSandbox(ownerSub: string, sandboxId: string): Promise<void> {
    if (sandboxId === ownerSub) throw conflict('cannot-delete-default-sandbox')
    await this.db.write('sandboxes:' + ownerSub, async rows => {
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
      await rows('DELETE FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NOT NULL', sandboxId)
      await rows('DELETE FROM ac_environments WHERE account=?', sandboxId)
      await rows('DELETE FROM sandboxes WHERE sandbox_id=? AND owner_sub=?', sandboxId, ownerSub)
    })
  }

  async findEvictableRunning(ownerSub: string, excludeSandboxId: string): Promise<SandboxRecord[]> {
    const rows = await this.db.rows(
      `SELECT * FROM sandboxes
        WHERE owner_sub=? AND sandbox_id<>? AND sandbox_state='running'
        ORDER BY last_active_at ASC LIMIT 16`,
      ownerSub, excludeSandboxId,
    )
    return rows.map(sandbox)
  }

  async listRunning(limit = 500, afterId = ''): Promise<SandboxRecord[]> {
    const rows = await this.db.rows(
      "SELECT * FROM sandboxes WHERE sandbox_state='running' AND sandbox_id>? ORDER BY sandbox_id LIMIT ?",
      afterId, limit,
    )
    return rows.map(sandbox)
  }

  async reclaimDestroy(previous: SandboxRecord, previousHolder: string, holder: string) {
    const [row] = await this.db.rows(`UPDATE sandboxes SET lease_holder=?,updated_at=CURRENT_TIMESTAMP
      WHERE sandbox_id=? AND owner_sub=? AND sandbox_state IN ('running','pausing') AND cube_sandbox_id=?
        AND lease_epoch=? AND lease_holder=? AND EXISTS (
          SELECT 1 FROM ac_environments WHERE account=? AND holder=? AND expires_ms>db_now_ms()${this.lock}
        ) RETURNING *`,
      holder, previous.sandboxId, previous.ownerSub, previous.cubeSandboxId, previous.leaseEpoch, previousHolder,
      previous.sandboxId, holder)
    return row ? sandbox(row) : null
  }

  async claim(
    sandboxId: string,
    holder: string,
    options?: { bumpEpoch?: boolean; ownerSub?: string; profile?: SandboxProfile },
  ): Promise<SandboxRecord> {
    const ownerSub = options?.ownerSub ?? sandboxId
    const epochExpr = options?.bumpEpoch === false
      ? 'CASE WHEN sandboxes.lease_epoch>0 THEN sandboxes.lease_epoch ELSE 1 END'
      : 'sandboxes.lease_epoch+CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN 0 ELSE 1 END'
    const [row] = await this.db.rows(`INSERT INTO sandboxes(
        sandbox_id,owner_sub,name,profile_code,pool_label,template_id,
        idle_policy,backup_enabled,session_persist,cpu_mcpu,mem_mb,lease_epoch,lease_holder)
      SELECT account,?,?,?,?,?,?,?<>0,?<>0,?,?,1,holder FROM ac_environments
      WHERE account=? AND holder=? AND expires_ms>db_now_ms()
        AND (account=? OR EXISTS (SELECT 1 FROM sandboxes s WHERE s.sandbox_id=ac_environments.account AND s.owner_sub=?))${this.lock}
      ON CONFLICT(sandbox_id) DO UPDATE SET
        lease_epoch=${epochExpr},
        restore_id=CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN sandboxes.restore_id END,
        restore_deadline=CASE WHEN sandboxes.lease_holder=excluded.lease_holder THEN sandboxes.restore_deadline END,
        lease_holder=excluded.lease_holder,updated_at=CURRENT_TIMESTAMP
      WHERE sandboxes.owner_sub=excluded.owner_sub
        AND NOT (sandboxes.sandbox_state='restoring' AND (sandboxes.cube_sandbox_id IS NOT NULL
          OR (sandboxes.restore_deadline IS NOT NULL AND sandboxes.restore_deadline>${this.now}
              AND sandboxes.lease_holder<>excluded.lease_holder)))
      RETURNING *`, ownerSub, sandboxId, ...initialProfileValues(options?.profile), sandboxId, holder, ownerSub, ownerSub)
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
      const isDate = key === 'vmCreatedAt' || key === 'restoreDeadline' || key === 'pausedAt' || key === 'lastSyncedAt'
      sets.push(columns[key] + (typeof value === 'boolean' ? '=?<>0' : '=?'))
      args.push(typeof value === 'boolean' ? Number(value) : typeof value === 'number' && isDate ? this.date(value) : value)
    }
    const finishing = patch.state && patch.state !== 'restoring'
    if (patch.state === 'running' && patch.activatedAt !== undefined) {
      const at = this.date(patch.activatedAt)
      sets.push('last_active_at=CASE WHEN last_active_at<? THEN ? ELSE last_active_at END')
      args.push(at, at)
    }
    if (finishing) {
      if (patch.state !== 'pausing') sets.push('pending_action=NULL')
      sets.push('restore_id=NULL')
      if (patch.restoreDeadline === undefined) sets.push('restore_deadline=NULL')
      if (patch.pausedAt === undefined) sets.push(patch.state === 'paused' ? 'paused_at=CURRENT_TIMESTAMP' : 'paused_at=NULL')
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
      WHERE sandbox_state='paused' AND backup_enabled AND repo_initialized AND last_snapshot_id IS NOT NULL
      AND paused_at<=? AND sandbox_id>?
      AND NOT EXISTS (SELECT 1 FROM ac_environments e WHERE e.account=s.sandbox_id AND e.expires_ms>db_now_ms())
      ORDER BY sandbox_id LIMIT ?`, this.date(beforeMs), afterId, limit)
    return rows.map(row => row.sandbox_id)
  }

  async danglingPausedRuns(limit = 32, afterId = ''): Promise<Array<{ runId: string; sandboxId: string; cubeSandboxId: string }>> {
    const rows = await this.db.rows(`SELECT r.run_id, s.sandbox_id, s.cube_sandbox_id
      FROM sandbox_runs r
      JOIN sandboxes s ON s.sandbox_id=r.sandbox_id AND s.cube_sandbox_id=r.cube_sandbox_id
      LEFT JOIN ac_environments e ON e.account=s.sandbox_id
      WHERE r.ended_at IS NULL AND s.sandbox_state='paused' AND s.cube_sandbox_id IS NOT NULL AND s.sandbox_id>?
        AND (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms())
      ORDER BY s.sandbox_id LIMIT ?`, afterId, limit)
    return rows.map(row => ({
      runId: String(row.run_id), sandboxId: String(row.sandbox_id), cubeSandboxId: String(row.cube_sandbox_id),
    }))
  }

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

  async stuckTransitions(limit = 32, afterId = '') {
    const rows = await this.db.rows(`SELECT s.sandbox_id, s.cube_sandbox_id, s.lease_epoch, s.pending_action, s.sandbox_state
      FROM sandboxes s
      LEFT JOIN ac_environments e ON e.account=s.sandbox_id
      WHERE s.sandbox_state IN ('pausing','restoring') AND s.cube_sandbox_id IS NOT NULL AND s.sandbox_id>?
        AND (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms())
      ORDER BY s.sandbox_id LIMIT ?`, afterId, limit)
    return rows.map(row => ({
      sandboxId: String(row.sandbox_id), cubeSandboxId: String(row.cube_sandbox_id), leaseEpoch: Number(row.lease_epoch),
      state: row.sandbox_state as 'pausing' | 'restoring',
      pendingAction: row.pending_action as SandboxRecord['pendingAction'],
    }))
  }

  async reconcilePausing(sandboxId: string, leaseEpoch: number, cubeSandboxId: string, target: 'running' | 'paused'): Promise<boolean> {
    return this.db.write('aresclaw.reconcile', async rows => {
      const pausedExpr = target === 'paused' ? 'CURRENT_TIMESTAMP' : 'NULL'
      const [updated] = await rows(`UPDATE sandboxes SET sandbox_state=?, paused_at=${pausedExpr}, updated_at=CURRENT_TIMESTAMP
        WHERE sandbox_id=? AND lease_epoch=? AND cube_sandbox_id=? AND sandbox_state='pausing'
          AND pending_action IS NULL
          AND NOT EXISTS (SELECT 1 FROM ac_environments e WHERE e.account=sandboxes.sandbox_id AND e.expires_ms>db_now_ms())
        RETURNING sandbox_id`, target, sandboxId, leaseEpoch, cubeSandboxId)
      if (!updated) return false
      if (target === 'paused') {
        await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP, end_reason='reconciled-paused'
          WHERE sandbox_id=? AND cube_sandbox_id=? AND ended_at IS NULL`, sandboxId, cubeSandboxId)
      }
      return true
    })
  }

  async terminate(current: SandboxRecord, reason: string): Promise<SandboxRecord> {
    const { ownerSub, sandboxId, leaseEpoch, cubeSandboxId } = current
    return this.db.write(`aresclaw.quota:${ownerSub}`, async rows => {
      const [ended] = await rows(`${terminateSql} WHERE ${owner} AND COALESCE(cube_sandbox_id,'')=? RETURNING *`,
        sandboxId, leaseEpoch, cubeSandboxId ?? '')
      if (!ended) throw conflict('environment-lease-lost')
      // The locked sandbox row fences this transaction even if the lease expires between statements.
      await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
        WHERE sandbox_id=? AND lease_epoch<=? AND ended_at IS NULL`, reason, sandboxId, leaseEpoch)
      return sandbox(ended)
    })
  }

  // Failed allocations advance the epoch but do not supersede the last running VM.
  async wasLost(user: string, sandboxId: string): Promise<boolean> {
    const [last] = await this.db.rows(`SELECT end_reason FROM sandbox_runs
      WHERE owner_sub=? AND sandbox_id=? AND cube_sandbox_id IS NOT NULL AND ended_at IS NOT NULL
        AND end_reason NOT IN ('startup-failed','restore-failed')
      ORDER BY lease_epoch DESC, ended_at DESC,
        CASE WHEN end_reason IN ('lost','provider-not-found') THEN 1 ELSE 0 END LIMIT 1`, user, sandboxId)
    return last?.end_reason === 'lost' || last?.end_reason === 'provider-not-found'
  }

  /** Only for confirmed provider 404s. Return the business IDs whose routes were cleared. */
  async lost(ids: ReadonlySet<string>, expected?: SandboxRecord): Promise<string[]> {
    const cleared: string[] = []
    const all = [...ids]
    for (let i = 0; i < all.length; i += 100) {
      const batch = all.slice(i, i + 100)
      await this.db.write('aresclaw.lost', async rows => {
        const gone = await rows(`SELECT s.sandbox_id,s.lease_epoch,s.cube_sandbox_id,s.sandbox_state,s.pending_action,
            s.backup_enabled,s.repo_initialized,s.last_snapshot_id
          FROM sandboxes s LEFT JOIN ac_environments e ON e.account=s.sandbox_id
          WHERE (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms()) AND s.cube_sandbox_id IN (${batch.map(() => '?').join(',')})
          AND s.sandbox_state IN ('running','pausing','paused','restoring')${this.lock ? ' FOR UPDATE OF s' : ''}`, ...batch)
        for (const row of gone) {
          if (expected && (row.sandbox_id !== expected.sandboxId || Number(row.lease_epoch) !== expected.leaseEpoch ||
            row.cube_sandbox_id !== expected.cubeSandboxId || row.sandbox_state !== 'running' || row.pending_action)) continue
          const args = [String(row.sandbox_id), Number(row.lease_epoch), String(row.cube_sandbox_id)]
          if (row.sandbox_state !== 'paused' || (row.backup_enabled && row.repo_initialized && row.last_snapshot_id)) {
            await rows(`${terminateSql} WHERE sandbox_id=? AND lease_epoch=? AND cube_sandbox_id=?`, ...args)
            cleared.push(String(row.sandbox_id))
          }
          const reason = row.sandbox_state === 'restoring' ? 'startup-failed'
            : row.sandbox_state === 'running' && !row.pending_action ? 'provider-not-found' : 'destroyed'
          await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
            WHERE sandbox_id=? AND lease_epoch<=? AND (cube_sandbox_id=? OR cube_sandbox_id IS NULL) AND ended_at IS NULL`, reason, ...args)
        }
      })
    }
    return cleared
  }

  async ownsRestore(row: SandboxRecord, holder: string, cubeId: string): Promise<boolean> {
    const [owned] = await this.db.rows(`SELECT 1 FROM sandboxes WHERE ${owner}
      AND lease_holder=? AND sandbox_state='restoring' AND cube_sandbox_id=?`,
      row.sandboxId, row.leaseEpoch, holder, cubeId)
    return Boolean(owned)
  }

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
          WHERE ${owner} AND restore_id=? AND sandbox_state='restoring' AND cube_sandbox_id IS NULL`, sandboxId, epoch, id)
      },
    }
  }

  async release(sandboxId: string, epoch: number, reason: string): Promise<void> {
    await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
      WHERE sandbox_id=? AND lease_epoch<=? AND ended_at IS NULL
      AND EXISTS (SELECT 1 FROM sandboxes WHERE ${owner})`, reason, sandboxId, epoch, sandboxId, epoch)
  }

  async reserve(request: ReservationRequest): Promise<Reservation> {
    const { ownerSub, sandboxId, leaseEpoch, poolLabel = 'interactive', cpuMcpu = 1000, memMb = 2048, ttlMs = 420_000 } = request
    if (!ownerSub || [cpuMcpu, memMb, ttlMs].some(v => !Number.isSafeInteger(v) || v <= 0)) {
      throw Error('invalid-sandbox-reservation')
    }
    const actor = `SELECT cube_sandbox_id FROM sandboxes WHERE ${owner}`
    const actorArgs = [sandboxId, leaseEpoch]
    const lost = () => conflict('sandbox-reservation-lost')

    const run = await this.db.write(`aresclaw.quota:${ownerSub}`, async rows => {
      const [active] = await rows(actor + this.lock, ...actorArgs)
      if (!active) throw lost()
      await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='reservation-expired'
        WHERE owner_sub=? AND ended_at IS NULL AND expires_ms<=db_now_ms()`, ownerSub)
      const [previous] = await rows(`SELECT * FROM sandbox_runs WHERE sandbox_id=? AND ended_at IS NULL${this.lock}`, sandboxId)
      const takeover = previous && Number(previous.lease_epoch) !== leaseEpoch
      if (previous && takeover && (!active.cube_sandbox_id || previous.cube_sandbox_id !== active.cube_sandbox_id)) {
        await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='unpublished'
          WHERE run_id=?`, String(previous.run_id))
      } else if (previous) {
        if (previous.owner_sub !== ownerSub || previous.pool_label !== poolLabel ||
            Number(previous.cpu_mcpu) !== cpuMcpu || Number(previous.mem_mb) !== memMb) {
          throw conflict('sandbox-reservation-conflict')
        }
        if (takeover) {
          await rows('UPDATE sandbox_runs SET lease_epoch=? WHERE run_id=?', leaseEpoch, String(previous.run_id))
        }
        return String(previous.run_id)
      }
      await rows(`INSERT INTO tenant_quotas(owner_sub,max_running_sandboxes) VALUES(?,2)
        ON CONFLICT(owner_sub) DO NOTHING`, ownerSub)
      const [quota] = await rows(`SELECT * FROM tenant_quotas WHERE owner_sub=?${this.lock}`, ownerSub)
      const [usage] = await rows(`SELECT COUNT(*) AS n,SUM(cpu_mcpu) AS cpu,SUM(mem_mb) AS mem FROM sandbox_runs
        WHERE owner_sub=? AND ended_at IS NULL`, ownerSub)
      if (Number(usage!.n) >= Number(quota!.max_running_sandboxes) ||
          Number(usage!.cpu) + cpuMcpu > Number(quota!.max_cpu_mcpu) ||
          Number(usage!.mem) + memMb > Number(quota!.max_mem_mb)) throw full('sandbox-quota-exceeded')
      const id = randomUUID()
      await rows(`INSERT INTO sandbox_runs(run_id,owner_sub,sandbox_id,lease_epoch,
        pool_label,cpu_mcpu,mem_mb,expires_ms) VALUES(?,?,?,?,?,?,?,db_now_ms()+?)`,
        id, ownerSub, sandboxId, leaseEpoch, poolLabel, cpuMcpu, memMb, ttlMs)
      return id
    })

    const key = 'run_id=? AND lease_epoch=? AND ended_at IS NULL'
    const guard = `${key} AND (expires_ms IS NULL OR expires_ms>db_now_ms()) AND EXISTS (${actor})`
    return {
      bind: async (cubeSandboxId, starting = false) => {
        if (!cubeSandboxId) throw lost()
        const bind = async (rows: Database['rows']) => {
          if (starting) {
            const [vm] = await rows(`UPDATE sandboxes SET cube_sandbox_id=?,updated_at=CURRENT_TIMESTAMP
              WHERE ${owner} AND sandbox_state='restoring'
              AND (cube_sandbox_id IS NULL OR cube_sandbox_id=?) RETURNING sandbox_id`,
              cubeSandboxId, ...actorArgs, cubeSandboxId)
            if (!vm) throw lost()
          }
          const [row] = await rows(`UPDATE sandbox_runs SET cube_sandbox_id=?,expires_ms=NULL
            WHERE (cube_sandbox_id IS NULL OR cube_sandbox_id=?) AND ${guard} RETURNING run_id`,
            cubeSandboxId, cubeSandboxId, run, leaseEpoch, ...actorArgs)
          if (!row) throw lost()
        }
        if (starting) await this.db.write(`aresclaw.quota:${ownerSub}`, bind)
        else await bind(this.db.rows)
      },
      renew: async () => {
        const [row] = await this.db.rows(`UPDATE sandbox_runs SET
          expires_ms=CASE WHEN expires_ms IS NULL THEN NULL ELSE db_now_ms()+? END
          WHERE ${guard} RETURNING run_id`, ttlMs, run, leaseEpoch, ...actorArgs)
        if (!row) throw lost()
      },
      release: async (reason, scope) => {
        await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
          WHERE ${key}${scope === 'unbound' ? ' AND cube_sandbox_id IS NULL' : ''} AND EXISTS (${actor})`,
          reason, run, leaseEpoch, ...actorArgs)
      },
    }
  }
}
