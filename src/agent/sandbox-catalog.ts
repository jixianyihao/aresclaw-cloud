import type { Database } from './db.js'
import {
  asNum, mapUserSandbox, utcIso,
  type ClusterOverview, type Param, type SandboxState, type SyncMetricsInput,
} from './governance-schema.js'

interface CatalogFilter {
  state?: SandboxState
  tierCode?: string
  profileCode?: string
  department?: string
  sortBy?: 's3_total_bytes' | 'last_active_at' | 'boot_count'
  limit?: number
  offset?: number
}

const timestamp = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, -1)

// Explicit projection keeps credentials out of management queries.
const selectSandboxes = `
  SELECT s.sandbox_id, s.cube_sandbox_id, s.owner_sub, s.name, s.profile_code, s.template_id,
         s.sandbox_state, s.cpu_mcpu, s.mem_mb, s.lease_epoch, s.last_active_at, s.paused_at,
         s.next_wake_at, s.last_synced_at, s.last_sync_revision, s.last_boot_ms, s.boot_count,
         s.total_runtime_sec, s.last_error, s.last_error_at, s.last_snapshot_id, s.file_count,
         s.oversized_skipped_count, s.session_count, s.artifact_count, s.s3_bytes,
         s.sessions_s3_bytes, s.artifacts_s3_bytes,
         s.s3_bytes+s.sessions_s3_bytes+s.artifacts_s3_bytes AS s3_total_bytes,
         s.created_at, s.updated_at, u.department, u.tier_code
    FROM sandboxes s LEFT JOIN user_policies u ON u.owner_sub=s.owner_sub`

// Only live catalog rows consume a sandbox slot. All retained bytes count towards storage.
const usageRows = `
  SELECT owner_sub, 1 AS boxes, session_count, artifact_count, s3_bytes, sessions_s3_bytes, artifacts_s3_bytes FROM sandboxes
  UNION ALL
  SELECT owner_sub, 0, session_count, artifact_count, s3_bytes, sessions_s3_bytes, artifacts_s3_bytes FROM ac_retained_archives
  UNION ALL
  SELECT record_key, 0, 0, artifact_count, 0, 0, artifacts_s3_bytes FROM ac_migration_archive WHERE source='account'`

export class SandboxCatalog {
  constructor(
    private readonly db: Database,
    private readonly ensureSchema: () => Promise<void>,
  ) {}

  // The single-sandbox runtime has no lifecycle store. Only it creates a default row here.
  async startDefault(owner: string, data: {
    profileCode: string; cubeSandboxId: string | null; templateId: string | null; at: number
  }) {
    await this.ensureSchema()
    await this.db.rows(
      `INSERT INTO sandboxes(sandbox_id,owner_sub,name,profile_code,cube_sandbox_id,template_id,
                             sandbox_state,last_active_at)
       VALUES(?,?,?,?,?,?,'running',?)
       ON CONFLICT (sandbox_id) DO UPDATE SET
        sandbox_state='running', paused_at=NULL, last_active_at=excluded.last_active_at,
        profile_code=excluded.profile_code, cube_sandbox_id=excluded.cube_sandbox_id,
        template_id=excluded.template_id, updated_at=CURRENT_TIMESTAMP
       WHERE sandboxes.owner_sub=excluded.owner_sub AND sandboxes.lease_epoch=0`,
      owner, owner, owner, data.profileCode, data.cubeSandboxId, data.templateId, timestamp(data.at),
    )
  }

  async stopDefault(owner: string, state: 'paused' | 'terminated', at: number) {
    await this.ensureSchema()
    await this.db.rows(
      `UPDATE sandboxes SET sandbox_state=?, paused_at=?, updated_at=CURRENT_TIMESTAMP,
       cube_sandbox_id=CASE WHEN ?='terminated' THEN NULL ELSE cube_sandbox_id END
       WHERE owner_sub=? AND sandbox_id=? AND lease_epoch=0`,
      state, state === 'paused' ? timestamp(at) : null, state, owner, owner,
    )
  }

  async touchDefaults(activity: Map<string, number>) {
    if (!activity.size) return
    await this.ensureSchema()
    await this.db.write('sandbox:default-activity', async rows => {
      for (const [owner, ms] of activity) {
        const at = timestamp(ms)
        await rows(`UPDATE sandboxes SET last_active_at=?
          WHERE owner_sub=? AND sandbox_id=? AND lease_epoch=0 AND last_active_at<?`, at, owner, owner, at)
      }
    })
  }

  async recordStart(owner: string, id: string, input: {
    countBoot: boolean; bootMs?: number; cpuMcpu?: number; memMb?: number
  }) {
    await this.ensureSchema()
    await this.db.rows(
      `UPDATE sandboxes SET boot_count=boot_count+?, last_boot_ms=COALESCE(?,last_boot_ms),
       cpu_mcpu=COALESCE(?,cpu_mcpu), mem_mb=COALESCE(?,mem_mb), last_error=NULL, last_error_at=NULL
       WHERE owner_sub=? AND sandbox_id=?`,
      Number(input.countBoot), input.bootMs == null ? null : Math.max(0, Math.round(input.bootMs)),
      input.cpuMcpu ?? null, input.memMb ?? null, owner, id,
    )
  }

  async recordStop(owner: string, id: string, runtimeSec: number) {
    if (runtimeSec <= 0) return
    await this.ensureSchema()
    await this.db.rows(
      'UPDATE sandboxes SET total_runtime_sec=total_runtime_sec+? WHERE owner_sub=? AND sandbox_id=?',
      Math.round(runtimeSec), owner, id,
    )
  }

  async recordError(owner: string, id: string, error: string, at: number) {
    await this.ensureSchema()
    await this.db.rows(
      'UPDATE sandboxes SET last_error=?, last_error_at=? WHERE owner_sub=? AND sandbox_id=?',
      error.slice(0, 200), utcIso(at), owner, id,
    )
  }

  async recordSyncMetrics(owner: string, id: string, input: SyncMetricsInput) {
    await this.ensureSchema()
    // A stale checkpoint must not overwrite newer metrics or re-create a deleted sandbox.
    await this.db.rows(
      `UPDATE sandboxes SET file_count=COALESCE(?,file_count), s3_bytes=COALESCE(?,s3_bytes),
       session_count=COALESCE(?,session_count), sessions_s3_bytes=?, oversized_skipped_count=?,
       last_sync_revision=?, last_synced_at=?, next_wake_at=?
       WHERE owner_sub=? AND sandbox_id=? AND last_sync_revision<=?`,
      input.fileCount, input.filesS3Bytes, input.sessionCount, input.sessionsS3Bytes, input.oversizedSkippedCount,
      input.revision, utcIso(input.syncedAt), utcIso(input.nextWakeAt), owner, id, input.revision,
    )
  }

  async recordArtifactDelta(owner: string, id: string, delta: { countDelta: number; bytesDelta: number }) {
    await this.ensureSchema()
    const count = Math.round(delta.countDelta)
    const bytes = Math.round(delta.bytesDelta)
    await this.db.rows(
      `UPDATE sandboxes SET
       artifact_count=CASE WHEN artifact_count+?<0 THEN 0 ELSE artifact_count+? END,
       artifacts_s3_bytes=CASE WHEN artifacts_s3_bytes+?<0 THEN 0 ELSE artifacts_s3_bytes+? END
       WHERE owner_sub=? AND sandbox_id=?`,
      count, count, bytes, bytes, owner, id,
    )
  }

  async listForOwner(owner: string) {
    await this.ensureSchema()
    const records = await this.db.rows(
      `${selectSandboxes} WHERE s.owner_sub=? ORDER BY s.updated_at DESC, s.sandbox_id`, owner,
    )
    return records.map(mapUserSandbox)
  }

  async storageUsage(owner: string) {
    await this.ensureSchema()
    const [row] = await this.db.rows(`SELECT SUM(s3_bytes) AS files, SUM(sessions_s3_bytes) AS sessions,
      SUM(artifacts_s3_bytes) AS artifacts FROM (${usageRows}) usage_rows WHERE owner_sub=?`, owner)
    return { filesBytes: asNum(row?.files), sessionsBytes: asNum(row?.sessions), artifactsBytes: asNum(row?.artifacts) }
  }

  async listSandboxes(filter: CatalogFilter = {}) {
    await this.ensureSchema()
    const where: string[] = []
    const args: Param[] = []
    if (filter.state) { where.push('s.sandbox_state=?'); args.push(filter.state) }
    if (filter.tierCode) { where.push('u.tier_code=?'); args.push(filter.tierCode) }
    if (filter.profileCode) { where.push('s.profile_code=?'); args.push(filter.profileCode) }
    if (filter.department) { where.push('u.department=?'); args.push(filter.department) }
    const orderCol = filter.sortBy === 'last_active_at' ? 's.last_active_at'
      : filter.sortBy === 'boot_count' ? 's.boot_count' : 's3_total_bytes'
    const sql = `${selectSandboxes}${where.length ? ' WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${orderCol} DESC,s.updated_at DESC,s.sandbox_id LIMIT ? OFFSET ?`
    args.push(Math.min(200, Math.max(1, filter.limit ?? 50)), Math.max(0, filter.offset ?? 0))
    return (await this.db.rows(sql, ...args)).map(mapUserSandbox)
  }

  async clusterOverview(): Promise<ClusterOverview> {
    await this.ensureSchema()
    const stateRows = await this.db.rows('SELECT sandbox_state, COUNT(*) AS cnt FROM sandboxes GROUP BY sandbox_state')
    const byState: Record<string, number> = {}
    for (const row of stateRows) byState[String(row.sandbox_state)] = asNum(row.cnt)

    const [agg] = await this.db.rows(`
      WITH usage_rows AS (${usageRows}), totals AS (
        SELECT owner_sub, SUM(boxes) AS boxes, SUM(session_count) AS sessions, SUM(artifact_count) AS artifacts,
               SUM(s3_bytes) AS files_bytes, SUM(sessions_s3_bytes) AS sessions_bytes,
               SUM(artifacts_s3_bytes) AS artifacts_bytes
          FROM usage_rows GROUP BY owner_sub
      )
      SELECT COUNT(CASE WHEN t.boxes>0 THEN 1 END) AS total_users,
             SUM(t.boxes) AS total_sandboxes, SUM(t.sessions) AS total_sessions, SUM(t.artifacts) AS total_artifacts,
             SUM(t.files_bytes) AS files_bytes, SUM(t.sessions_bytes) AS sessions_bytes,
             SUM(t.artifacts_bytes) AS artifacts_bytes,
             COUNT(CASE WHEN (t.files_bytes+t.sessions_bytes+t.artifacts_bytes)*100 >=
                     COALESCE(u.s3_quota_bytes,p.s3_quota_bytes,10737418240)*80 THEN 1 END) AS quota_warnings
        FROM totals t LEFT JOIN user_policies u ON t.owner_sub=u.owner_sub
        LEFT JOIN policy_tiers p ON p.tier_code=u.tier_code`)
    const [vip] = await this.db.rows(`
      SELECT COUNT(*) AS cnt FROM user_policies u LEFT JOIN policy_tiers p ON p.tier_code=u.tier_code
        WHERE COALESCE(u.idle_policy,p.idle_policy)='none'`)
    const filesS3Bytes = asNum(agg?.files_bytes)
    const sessionsS3Bytes = asNum(agg?.sessions_bytes)
    const artifactsS3Bytes = asNum(agg?.artifacts_bytes)
    return {
      totalUsers: asNum(agg?.total_users), totalSandboxes: asNum(agg?.total_sandboxes),
      byState, vipAlwaysOnUsers: asNum(vip?.cnt),
      totalSessions: asNum(agg?.total_sessions), totalArtifacts: asNum(agg?.total_artifacts),
      filesS3Bytes, sessionsS3Bytes, artifactsS3Bytes,
      s3TotalBytes: filesS3Bytes + sessionsS3Bytes + artifactsS3Bytes,
      usersOver80PctQuota: asNum(agg?.quota_warnings),
    }
  }
}
