import { randomBytes, randomUUID } from 'node:crypto'
import { policyForMode, type WorkspacePolicy } from '../runtime/lifecycle-policy.js'
import type { Database } from './db.js'
import { workspacePolicyFromProfile, type SandboxProfile } from './templates.js'

// The standalone gateway ships without deploy/. A parity test checks the numbered migration.
export const workspaceSchema = `
CREATE TABLE IF NOT EXISTS workspaces (
    workspace_id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    ephemeral BOOLEAN NOT NULL DEFAULT TRUE,
    idle_policy TEXT NOT NULL DEFAULT 'kill' CHECK (idle_policy IN ('none','pause','kill')),
    backup_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    session_persist BOOLEAN NOT NULL DEFAULT TRUE,
    policy_version BIGINT NOT NULL DEFAULT 0,
    repo_initialized BOOLEAN NOT NULL DEFAULT FALSE,
    template_id TEXT,
    sandbox_id TEXT,
    sandbox_state TEXT NOT NULL DEFAULT 'terminated'
        CHECK (sandbox_state IN ('running','pausing','paused','restoring','terminated')),
    envd_token_enc TEXT,
    traffic_token_enc TEXT,
    dsh_cookie_enc TEXT,
    upstream_host TEXT,
    pool_label TEXT NOT NULL DEFAULT 'interactive',
    lease_holder TEXT,
    lease_epoch BIGINT NOT NULL DEFAULT 0,
    restore_id TEXT,
    restore_deadline TIMESTAMPTZ,
    last_snapshot_id TEXT,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paused_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ws_owner ON workspaces (owner_sub,updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_sandbox ON workspaces (sandbox_id) WHERE sandbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ws_reclaim ON workspaces (sandbox_state,idle_policy,last_active_at);
CREATE INDEX IF NOT EXISTS idx_ws_restore ON workspaces (restore_deadline) WHERE restore_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sandbox_runs (
    run_id TEXT PRIMARY KEY,
    sandbox_id TEXT,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces (workspace_id),
    lease_epoch BIGINT,
    request_id TEXT,
    worker_id TEXT,
    pool_label TEXT NOT NULL,
    cpu_mcpu INTEGER NOT NULL CHECK (cpu_mcpu > 0),
    mem_mb INTEGER NOT NULL CHECK (mem_mb > 0),
    expires_ms BIGINT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at TIMESTAMPTZ,
    end_reason TEXT,
    CHECK ((workspace_id IS NOT NULL AND lease_epoch IS NOT NULL AND request_id IS NULL AND worker_id IS NULL)
        OR (principal_type='sdk_client' AND workspace_id IS NULL AND lease_epoch IS NULL
            AND request_id IS NOT NULL AND worker_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_workspace ON sandbox_runs (workspace_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_request ON sandbox_runs (request_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_sandbox ON sandbox_runs (sandbox_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_runs_active ON sandbox_runs (principal_type,principal_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS tenant_quotas (
    principal_type TEXT NOT NULL CHECK (principal_type IN ('human','sdk_client')),
    principal_id TEXT NOT NULL,
    max_running_sandboxes INTEGER NOT NULL CHECK (max_running_sandboxes >= 0),
    max_cpu_mcpu INTEGER NOT NULL DEFAULT 4000 CHECK (max_cpu_mcpu >= 0),
    max_mem_mb INTEGER NOT NULL DEFAULT 4096 CHECK (max_mem_mb >= 0),
    PRIMARY KEY (principal_type,principal_id)
);
`

export interface Workspace extends WorkspacePolicy {
  workspaceId: string
  ownerSub: string
  name: string
  clusterId: string
  profileCode: string
  cubeSandboxId: string | null
  version: number
  repoInitialized: boolean
  templateId: string | null
  sandboxId: string | null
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
  repoInitialized: 'repo_initialized', templateId: 'template_id', sandboxId: 'sandbox_id',
  cubeSandboxId: 'cube_sandbox_id', profileCode: 'profile_code',
  state: 'sandbox_state', envdTokenEnc: 'envd_token_enc', trafficTokenEnc: 'traffic_token_enc',
  dshCookieEnc: 'dsh_cookie_enc', poolLabel: 'pool_label', restoreDeadline: 'restore_deadline',
  lastSnapshotId: 'last_snapshot_id', pausedAt: 'paused_at',
} as const
type RuntimePatch = Partial<Pick<Workspace, keyof typeof columns>>

export interface WorkspaceOptions {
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
  | { workspaceId: string; leaseEpoch: number }
  | { principalType: 'sdk_client'; requestId: string; workerId: string }
)
export interface Reservation {
  bind(sandboxId: string): Promise<void>
  renew(): Promise<void>
  release(reason: string): Promise<void>
}

const owner = `workspace_id=? AND lease_epoch=? AND EXISTS (
  SELECT 1 FROM ac_environments e WHERE e.account=workspaces.workspace_id
  AND e.holder=workspaces.lease_holder AND e.expires_ms>db_now_ms())`
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 })
const full = (message: string) => Object.assign(new Error(message), { statusCode: 429 })
const asTime = (value: unknown) => value instanceof Date ? value.getTime() : Date.parse(String(value).replace(' ', 'T') + 'Z')
const timestamp = (ms: number) => new Date(ms).toISOString().slice(0, -1).replace('T', ' ')
const text = (value: unknown) => value == null ? null : String(value)

function workspace(row: Record<string, unknown>): Workspace {
  return {
    workspaceId: String(row.workspace_id), ownerSub: String(row.owner_sub), name: String(row.name),
    clusterId: row.cluster_id ? String(row.cluster_id) : 'default',
    profileCode: row.profile_code ? String(row.profile_code) : 'standard',
    cubeSandboxId: text(row.cube_sandbox_id),
    ephemeral: Boolean(row.ephemeral), idlePolicy: row.idle_policy as Workspace['idlePolicy'],
    backupEnabled: Boolean(row.backup_enabled), sessionPersist: Boolean(row.session_persist),
    version: Number(row.policy_version), repoInitialized: Boolean(row.repo_initialized),
    templateId: text(row.template_id), sandboxId: text(row.sandbox_id), state: row.sandbox_state as Workspace['state'],
    envdTokenEnc: text(row.envd_token_enc), trafficTokenEnc: text(row.traffic_token_enc),
    dshCookieEnc: text(row.dsh_cookie_enc), upstreamHost: text(row.upstream_host),
    poolLabel: String(row.pool_label), leaseEpoch: Number(row.lease_epoch),
    restoreDeadline: row.restore_deadline == null ? null : asTime(row.restore_deadline),
    lastSnapshotId: text(row.last_snapshot_id), lastActiveAt: asTime(row.last_active_at),
    pausedAt: row.paused_at == null ? null : asTime(row.paused_at),
    createdAt: asTime(row.created_at), updatedAt: asTime(row.updated_at),
  }
}

// Both named projects and the first claim of a default workspace initialize the same policy.
function initialProfileValues(profile?: SandboxProfile) {
  const policy = profile ? workspacePolicyFromProfile(profile) : policyForMode('ephemeral')
  return [
    profile?.code ?? 'standard', profile?.poolLabel ?? 'interactive', profile?.cubeTemplateId ?? null,
    Number(policy.ephemeral), policy.idlePolicy, Number(policy.backupEnabled), Number(policy.sessionPersist),
    profile ? 1 : 0,
  ]
}

export class Workspaces {
  private readonly restoreConcurrency: number
  private readonly restoreTimeoutMs: number
  private readonly lock: string
  private readonly now: string

  constructor(private readonly db: Database, options: WorkspaceOptions = {}) {
    this.restoreConcurrency = options.restoreConcurrency ?? 12
    this.restoreTimeoutMs = options.restoreTimeoutMs ?? 300_000
    if (!Number.isInteger(this.restoreConcurrency) || this.restoreConcurrency < 1 || this.restoreConcurrency > 15 ||
        !Number.isSafeInteger(this.restoreTimeoutMs) || this.restoreTimeoutMs <= 0) throw Error('invalid-restore-options')
    this.lock = db.dialect === 'pg' ? ' FOR UPDATE' : ''
    this.now = db.dialect === 'pg' ? 'clock_timestamp()' : "strftime('%Y-%m-%d %H:%M:%f','now')"
  }

  async ensure() {
    await this.db.write('aresclaw.schema', async rows => {
      for (const statement of workspaceSchema.trim().split(';')) if (statement.trim()) await rows(statement)
      const additive: Array<[string, string]> = [
        ['cluster_id', "TEXT NOT NULL DEFAULT 'default'"],
        ['profile_code', "TEXT NOT NULL DEFAULT 'standard'"],
        ['cube_sandbox_id', 'TEXT'],
      ]
      if (this.db.dialect === 'pg') {
        for (const [col, def] of additive) {
          await rows(`ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS ${col} ${def}`)
        }
      } else {
        const cols = await rows<{ name: string }>('PRAGMA table_info(workspaces)')
        const existing = new Set(cols.map(col => col.name))
        for (const [col, def] of additive) {
          if (!existing.has(col)) await rows(`ALTER TABLE workspaces ADD COLUMN ${col} ${def}`)
        }
      }
    })
  }

  async get(workspaceId: string): Promise<Workspace | null> {
    const [row] = await this.db.rows('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId)
    return row ? workspace(row) : null
  }

  async getOwned(ownerSub: string, workspaceId: string): Promise<Workspace | null> {
    const [row] = await this.db.rows(
      'SELECT * FROM workspaces WHERE workspace_id=? AND owner_sub=?',
      workspaceId,
      ownerSub,
    )
    return row ? workspace(row) : null
  }

  async listByOwner(ownerSub: string): Promise<Workspace[]> {
    const rows = await this.db.rows(
      'SELECT * FROM workspaces WHERE owner_sub=? ORDER BY CASE WHEN workspace_id=owner_sub THEN 0 ELSE 1 END, updated_at DESC',
      ownerSub,
    )
    return rows.map(workspace)
  }

  async createProject(ownerSub: string, name: string, profile: SandboxProfile): Promise<Workspace> {
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 64 || /[\x00-\x1f\x7f]/.test(cleanName)) {
      throw Object.assign(new Error('invalid-workspace-name'), { statusCode: 400 })
    }
    const workspaceId = 'ws-' + randomBytes(6).toString('hex')
    const [row] = await this.db.rows(
      `INSERT INTO workspaces(
        workspace_id,owner_sub,name,profile_code,pool_label,template_id,
        ephemeral,idle_policy,backup_enabled,session_persist,policy_version
      ) VALUES(?,?,?,?,?,?,?<>0,?,?<>0,?<>0,?) RETURNING *`,
      workspaceId,
      ownerSub,
      cleanName,
      ...initialProfileValues(profile),
    )
    if (!row) throw conflict('workspace-create-failed')
    return workspace(row)
  }

  async deleteProject(ownerSub: string, workspaceId: string): Promise<void> {
    if (workspaceId === ownerSub) throw conflict('cannot-delete-default-workspace')
    const [row] = await this.db.rows(
      `DELETE FROM workspaces WHERE workspace_id=? AND owner_sub=? AND sandbox_state='terminated' RETURNING workspace_id`,
      workspaceId,
      ownerSub,
    )
    if (!row) throw conflict('workspace-busy-or-missing')
  }

  /** Oldest running workspaces owned by the same user, eligible for LRU pause eviction on quota overflow. */
  async findEvictableRunning(ownerSub: string, excludeWorkspaceId: string): Promise<Workspace[]> {
    const rows = await this.db.rows(
      `SELECT * FROM workspaces
        WHERE owner_sub=? AND workspace_id<>? AND sandbox_state='running' AND idle_policy='pause'
        ORDER BY last_active_at ASC LIMIT 8`,
      ownerSub,
      excludeWorkspaceId,
    )
    return rows.map(workspace)
  }

  async listRunning(limit = 500, afterId = ''): Promise<Workspace[]> {
    // Activity and state can change during a sweep. Page by the immutable primary key.
    const rows = await this.db.rows(
      "SELECT * FROM workspaces WHERE sandbox_state='running' AND workspace_id>? ORDER BY workspace_id LIMIT ?",
      afterId, limit,
    )
    return rows.map(workspace)
  }

  async setPolicy(account: string, policy: WorkspacePolicy, expectedVersion: number, epoch?: number): Promise<Workspace> {
    const args = [Number(policy.ephemeral), policy.idlePolicy, Number(policy.backupEnabled), Number(policy.sessionPersist)]
    const [row] = expectedVersion === 0 && epoch === undefined
      ? await this.db.rows(`INSERT INTO workspaces(workspace_id,owner_sub,name,ephemeral,idle_policy,backup_enabled,session_persist,policy_version)
          VALUES(?,?,?,?<>0,?,?<>0,?<>0,1)
          ON CONFLICT(workspace_id) DO UPDATE SET ephemeral=excluded.ephemeral,idle_policy=excluded.idle_policy,
            backup_enabled=excluded.backup_enabled,session_persist=excluded.session_persist,policy_version=1,updated_at=CURRENT_TIMESTAMP
          WHERE workspaces.policy_version=0 RETURNING *`, account, account, account, ...args)
      : await this.db.rows(`UPDATE workspaces SET ephemeral=?<>0,idle_policy=?,backup_enabled=?<>0,session_persist=?<>0,
          policy_version=policy_version+1,updated_at=CURRENT_TIMESTAMP
          WHERE policy_version=? AND ${epoch === undefined ? 'workspace_id=?' : owner} RETURNING *`,
        ...args, expectedVersion, account, ...(epoch === undefined ? [] : [epoch]))
    if (!row) throw conflict('workspace-policy-conflict')
    return workspace(row)
  }

  // Lock the environment row while publishing its transition holder, so a late claimant cannot overwrite a successor.
  // When bumpEpoch is false (operating on an already-running VM), keep lease_epoch intact so active guest backups keep working.
  async claim(
    workspaceId: string,
    holder: string,
    upstreamHost?: string,
    options?: { bumpEpoch?: boolean; ownerSub?: string; profile?: SandboxProfile },
  ): Promise<Workspace> {
    const ownerSub = options?.ownerSub ?? workspaceId
    const epochExpr = options?.bumpEpoch === false
      ? 'CASE WHEN workspaces.lease_epoch>0 THEN workspaces.lease_epoch ELSE 1 END'
      : 'workspaces.lease_epoch+CASE WHEN workspaces.lease_holder=excluded.lease_holder THEN 0 ELSE 1 END'
    const [row] = await this.db.rows(`INSERT INTO workspaces(
        workspace_id,owner_sub,name,profile_code,pool_label,template_id,
        ephemeral,idle_policy,backup_enabled,session_persist,policy_version,lease_epoch,lease_holder,upstream_host)
      SELECT account,?,?,?,?,?,?<>0,?,?<>0,?<>0,?,1,holder,? FROM ac_environments
      WHERE account=? AND holder=? AND expires_ms>db_now_ms()${this.lock}
      ON CONFLICT(workspace_id) DO UPDATE SET
        lease_epoch=${epochExpr},
        restore_id=CASE WHEN workspaces.lease_holder=excluded.lease_holder THEN workspaces.restore_id END,
        restore_deadline=CASE WHEN workspaces.lease_holder=excluded.lease_holder THEN workspaces.restore_deadline END,
        lease_holder=excluded.lease_holder,upstream_host=excluded.upstream_host,updated_at=CURRENT_TIMESTAMP
      RETURNING *`, ownerSub, workspaceId, ...initialProfileValues(options?.profile), upstreamHost || null, workspaceId, holder)
    if (!row) throw conflict('environment-lease-lost')
    return workspace(row)
  }

  private date(ms: number) {
    return this.db.dialect === 'pg' ? new Date(ms).toISOString() : timestamp(ms)
  }

  async update(account: string, epoch: number, patch: RuntimePatch): Promise<Workspace> {
    const sets = ['updated_at=CURRENT_TIMESTAMP']
    const args: (number | string | null)[] = []
    for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
      const value = patch[key]
      if (value === undefined) continue
      if (key.endsWith('Enc') && value !== null && !String(value).startsWith('v1:')) throw Error('unsealed-workspace-secret')
      sets.push(columns[key] + (typeof value === 'boolean' ? '=?<>0' : '=?'))
      args.push(typeof value === 'boolean' ? Number(value) : typeof value === 'number' ? this.date(value) : value)
    }
    const finishing = patch.state && patch.state !== 'restoring'
    if (finishing) {
      sets.push('restore_id=NULL')
      if (patch.restoreDeadline === undefined) sets.push('restore_deadline=NULL')
      if (patch.pausedAt === undefined) sets.push(patch.state === 'paused' ? 'paused_at=CURRENT_TIMESTAMP' : 'paused_at=NULL')
    }
    if (patch.state === 'terminated') {
      for (const key of ['sandboxId', 'cubeSandboxId', 'envdTokenEnc', 'trafficTokenEnc', 'dshCookieEnc'] as const) {
        if (patch[key] === undefined) sets.push(columns[key] + '=NULL')
      }
    }
    const deadline = patch.state === 'running' ? ` AND (restore_deadline IS NULL OR restore_deadline>${this.now})` : ''
    const [row] = await this.db.rows(`UPDATE workspaces SET ${sets.join(',')} WHERE ${owner}${deadline} RETURNING *`,
      ...args, account, epoch)
    if (!row) throw conflict('environment-lease-lost')
    return workspace(row)
  }

  async touch(activity: ReadonlyMap<string, number>): Promise<void> {
    const entries = [...activity]
    const cast = this.db.dialect === 'pg' ? 'CAST(? AS TIMESTAMPTZ)' : '?'
    for (let i = 0; i < entries.length; i += 400) {
      const batch = entries.slice(i, i + 400)
      const values = batch.map(() => `(?,${cast})`).join(',')
      await this.db.rows(`WITH activity(account,at_time) AS (VALUES ${values})
        UPDATE workspaces SET last_active_at=activity.at_time,updated_at=CURRENT_TIMESTAMP
        FROM activity WHERE workspace_id=activity.account AND last_active_at<activity.at_time`,
        ...batch.flatMap(([account, ms]) => [account, this.date(ms)]))
    }
  }

  async expiredPauses(beforeMs: number, limit: number, afterId = ''): Promise<string[]> {
    const rows = await this.db.rows<{ workspace_id: string }>(`SELECT workspace_id FROM workspaces w
      WHERE sandbox_state='paused' AND backup_enabled=TRUE AND paused_at<=? AND workspace_id>?
      AND NOT EXISTS (SELECT 1 FROM ac_environments e WHERE e.account=w.workspace_id AND e.expires_ms>db_now_ms())
      ORDER BY workspace_id LIMIT ?`, this.date(beforeMs), afterId, limit)
    return rows.map(row => row.workspace_id)
  }

  /** Only for confirmed provider 404s. A list omission is not evidence that the VM disappeared. */
  async lost(ids: ReadonlySet<string>): Promise<void> {
    const all = [...ids]
    for (let i = 0; i < all.length; i += 100) {
      const batch = all.slice(i, i + 100)
      await this.db.write('aresclaw.lost', async rows => {
        const gone = await rows(`SELECT w.workspace_id,w.lease_epoch,w.sandbox_id,w.sandbox_state,w.backup_enabled
          FROM workspaces w LEFT JOIN ac_environments e ON e.account=w.workspace_id
          WHERE (e.expires_ms IS NULL OR e.expires_ms<=db_now_ms()) AND w.sandbox_id IN (${batch.map(() => '?').join(',')})
          AND w.sandbox_state IN ('running','pausing','paused')${this.lock}`, ...batch)
        for (const row of gone) {
          const args = [String(row.workspace_id), Number(row.lease_epoch), String(row.sandbox_id)]
          // Without a backup the suspended VM was the only copy. Leave its tombstone visible.
          if (row.sandbox_state !== 'paused' || row.backup_enabled) {
            await rows(`UPDATE workspaces SET sandbox_state='terminated',sandbox_id=NULL,cube_sandbox_id=NULL,paused_at=NULL,
              envd_token_enc=NULL,traffic_token_enc=NULL,dsh_cookie_enc=NULL,updated_at=CURRENT_TIMESTAMP
              WHERE workspace_id=? AND lease_epoch=? AND sandbox_id=?`, ...args)
          }
          await rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason='provider-not-found'
            WHERE workspace_id=? AND lease_epoch<=? AND (sandbox_id=? OR sandbox_id IS NULL) AND ended_at IS NULL`, ...args)
        }
      })
    }
  }

  // Count and claim under a transaction-scoped lock shared by all gateways. The restore itself
  // happens after COMMIT. A crashed process cannot keep a slot beyond its database deadline.
  async acquireRestore(account: string, epoch: number) {
    const id = await this.db.write('aresclaw.restore', async rows => {
      const [current] = await rows(`SELECT sandbox_state,restore_id,restore_deadline>${this.now} AS valid FROM workspaces
        WHERE ${owner}${this.lock}`, account, epoch)
      if (!current) throw conflict('environment-lease-lost')
      if (current.sandbox_state !== 'terminated' && current.sandbox_state !== 'restoring') throw conflict('workspace-busy')
      if (current.restore_id && current.valid) return String(current.restore_id)
      const [count] = await rows(`SELECT COUNT(*) AS n FROM workspaces
        WHERE restore_id IS NOT NULL AND restore_deadline>${this.now}`)
      if (Number(count!.n) >= this.restoreConcurrency) throw full('workspace-restore-limit')
      const expires = this.db.dialect === 'pg'
        ? "clock_timestamp() + CAST(? AS bigint) * interval '1 millisecond'"
        : "strftime('%Y-%m-%d %H:%M:%f','now',(?/1000.0)||' seconds')"
      const token = randomUUID()
      const [row] = await rows(`UPDATE workspaces SET restore_id=?,restore_deadline=${expires},
        sandbox_state='restoring',updated_at=CURRENT_TIMESTAMP WHERE ${owner} RETURNING workspace_id`,
        token, this.restoreTimeoutMs, account, epoch)
      if (!row) throw conflict('environment-lease-lost')
      return token
    })
    return {
      release: async () => {
        await this.db.rows(`UPDATE workspaces SET restore_id=NULL,restore_deadline=NULL,
          sandbox_state='terminated',updated_at=CURRENT_TIMESTAMP
          WHERE ${owner} AND restore_id=? AND sandbox_state='restoring'`, account, epoch, id)
      },
    }
  }

  /** End an adopted run after the gateway has confirmed the sandbox is no longer running. */
  async release(account: string, epoch: number, reason: string): Promise<void> {
    await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
      WHERE workspace_id=? AND lease_epoch<=? AND ended_at IS NULL
      AND EXISTS (SELECT 1 FROM workspaces WHERE ${owner})`, reason, account, epoch, account, epoch)
  }

  async reserve(request: ReservationRequest): Promise<Reservation> {
    const { principalType, principalId, cpuMcpu = 1000, memMb = 2048, ttlMs = 300_000 } = request
    const batch = 'requestId' in request
    const pool = request.poolLabel ?? (batch ? 'sdk-batch' : 'interactive')
    if (!principalId || [cpuMcpu, memMb, ttlMs].some(v => !Number.isSafeInteger(v) || v <= 0)) {
      throw Error('invalid-sandbox-reservation')
    }
    const principal = [principalType, principalId]
    const identity = batch ? 'request_id=?' : 'workspace_id=?'
    const subject = batch ? request.requestId : request.workspaceId
    const generation = batch ? request.workerId : request.leaseEpoch
    const actor = batch
      ? `SELECT 1 FROM ac_runs WHERE id=? AND worker=? AND state IN ('starting','running','waiting')
         AND substr(owner,1,length(CAST(? AS TEXT))+1)=?||':'`
      : `SELECT sandbox_id FROM workspaces WHERE ${owner}`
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
      if (previous && takeover && (!active.sandbox_id || previous.sandbox_id !== active.sandbox_id)) {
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
      await rows(`INSERT INTO sandbox_runs(run_id,principal_type,principal_id,workspace_id,lease_epoch,request_id,worker_id,
        pool_label,cpu_mcpu,mem_mb,expires_ms) VALUES(?,?,?,?,?,?,?,?,?,?,db_now_ms()+?)`, id, ...principal,
        batch ? null : subject, batch ? null : generation, batch ? subject : null, batch ? generation : null,
        pool, cpuMcpu, memMb, ttlMs)
      return id
    })

    const key = `run_id=? AND ${batch ? 'worker_id' : 'lease_epoch'}=? AND ended_at IS NULL`
    const guard = `${key} AND (expires_ms IS NULL OR expires_ms>db_now_ms()) AND EXISTS (${actor})`
    return {
      bind: async (sandboxId) => {
        if (!sandboxId) throw lost()
        const [row] = await this.db.rows(`UPDATE sandbox_runs SET sandbox_id=?,expires_ms=${batch ? 'db_now_ms()+?' : 'NULL'}
          WHERE (sandbox_id IS NULL OR sandbox_id=?) AND ${guard} RETURNING run_id`,
          sandboxId, ...(batch ? [ttlMs] : []), sandboxId, run, generation, ...actorArgs)
        if (!row) throw lost()
      },
      renew: async () => {
        const [row] = await this.db.rows(`UPDATE sandbox_runs SET
          expires_ms=CASE WHEN expires_ms IS NULL THEN NULL ELSE db_now_ms()+? END
          WHERE ${guard} RETURNING run_id`, ttlMs, run, generation, ...actorArgs)
        if (!row) throw lost()
      },
      release: async (reason) => {
        await this.db.rows(`UPDATE sandbox_runs SET ended_at=CURRENT_TIMESTAMP,end_reason=?
          WHERE ${key}${batch ? '' : ' AND EXISTS (' + actor + ')'}`,
          reason, run, generation, ...(batch ? [] : actorArgs))
      },
    }
  }
}
