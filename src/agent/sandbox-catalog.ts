import type { Database } from './db.js'
import {
  asNum,
  mapUserProject,
  mapUserSandbox,
  utcIso,
  type ClusterOverview,
  type Param,
  type SandboxRuntimePatch,
  type SandboxState,
  type SyncMetricsInput,
  type UserProjectRecord,
  type UserSandboxRecord,
} from './governance-schema.js'

/**
 * Owns per-user sandbox holographic profiles (`user_sandboxes`), per-project
 * metadata (`user_projects`), S3 storage accounting, and operator overview queries.
 */
export class SandboxCatalog {
  constructor(
    private readonly db: Database,
    private readonly ensureSchema: () => Promise<void>,
  ) {}

  async getUserSandbox(ownerSub: string): Promise<UserSandboxRecord | null> {
    await this.ensureSchema()
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM user_sandboxes WHERE owner_sub=?',
      ownerSub,
    )
    return rows[0] ? mapUserSandbox(rows[0]) : null
  }

  async syncSandboxRuntime(ownerSub: string, patch: SandboxRuntimePatch): Promise<UserSandboxRecord> {
    await this.ensureSchema()
    const now = utcIso(Date.now())!
    const sets: string[] = ['updated_at=?']
    const args: Param[] = [now]
    const setCol = (col: string, val: Param) => { sets.push(`${col}=?`); args.push(val) }

    if (patch.department !== undefined) setCol('department', patch.department)
    if (patch.tierCode !== undefined) setCol('tier_code', patch.tierCode)
    if (patch.profileCode !== undefined) setCol('profile_code', patch.profileCode)
    if (patch.sandboxId !== undefined) setCol('sandbox_id', patch.sandboxId)
    if (patch.cubeSandboxId !== undefined) setCol('cube_sandbox_id', patch.cubeSandboxId)
    if (patch.templateId !== undefined) setCol('template_id', patch.templateId)
    if (patch.nodeId !== undefined) setCol('node_id', patch.nodeId)
    if (patch.nodeIp !== undefined) setCol('node_ip', patch.nodeIp)
    if (patch.sandboxState !== undefined) setCol('sandbox_state', patch.sandboxState)
    if (patch.cpuMcpu !== undefined) setCol('cpu_mcpu', patch.cpuMcpu)
    if (patch.memMb !== undefined) setCol('mem_mb', patch.memMb)
    if (patch.leaseEpoch !== undefined) setCol('lease_epoch', patch.leaseEpoch)
    if (patch.transitionDeadline !== undefined) setCol('transition_deadline', utcIso(patch.transitionDeadline))
    if (patch.lastActiveAt !== undefined) setCol('last_active_at', utcIso(patch.lastActiveAt))
    if (patch.pausedAt !== undefined) setCol('paused_at', utcIso(patch.pausedAt))
    if (patch.nextWakeAt !== undefined) setCol('next_wake_at', utcIso(patch.nextWakeAt))
    if (patch.lastSyncAt !== undefined) setCol('last_sync_at', utcIso(patch.lastSyncAt))
    if (patch.lastSyncRevision !== undefined) setCol('last_sync_revision', patch.lastSyncRevision)
    if (patch.lastBootMs !== undefined) setCol('last_boot_ms', patch.lastBootMs == null ? null : Math.max(0, Math.round(patch.lastBootMs)))
    if (patch.bootIncrement && patch.bootIncrement > 0) {
      sets.push('boot_count=boot_count+?')
      args.push(Math.round(patch.bootIncrement))
    }
    if (patch.addRuntimeSec && patch.addRuntimeSec > 0) {
      sets.push('total_runtime_sec=total_runtime_sec+?')
      args.push(Math.round(patch.addRuntimeSec))
    }
    if (patch.lastError !== undefined) setCol('last_error', patch.lastError)
    if (patch.lastErrorAt !== undefined) setCol('last_error_at', utcIso(patch.lastErrorAt))

    args.push(ownerSub)
    await this.db.write(`sandbox:${ownerSub}`, async (rows) => {
      await rows(
        `INSERT INTO user_sandboxes (owner_sub, profile_code, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (owner_sub) DO NOTHING`,
        ownerSub, patch.profileCode || 'standard', now, now,
      )
      await rows(`UPDATE user_sandboxes SET ${sets.join(', ')} WHERE owner_sub=?`, ...args)
    })
    return (await this.getUserSandbox(ownerSub))!
  }

  async touchActivities(activity: Map<string, number>): Promise<void> {
    if (!activity.size) return
    await this.ensureSchema()
    const now = utcIso(Date.now())!
    await this.db.write('sandbox:activity-batch', async (rows) => {
      for (const [ownerSub, at] of activity) {
        const atStr = utcIso(at)!
        await rows(
          `UPDATE user_sandboxes
           SET last_active_at=CASE WHEN last_active_at IS NULL OR last_active_at < ? THEN ? ELSE last_active_at END,
               updated_at=?
           WHERE owner_sub=?`,
          atStr, atStr, now, ownerSub,
        )
      }
    })
  }

  async recordSyncMetrics(ownerSub: string, input: SyncMetricsInput): Promise<UserSandboxRecord> {
    await this.ensureSchema()
    const nowMs = input.syncedAt ?? Date.now()
    const now = utcIso(nowMs)!
    const repoPrefix = input.s3RepoPrefix || `users/${ownerSub}/projects/${input.projectId}`
    const existingRows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM user_projects WHERE project_id=?',
      input.projectId,
    )
    const existing = existingRows[0] ? mapUserProject(existingRows[0]) : null
    await this.db.write(`sandbox:${ownerSub}`, async (rows) => {
      await rows(
        `INSERT INTO user_sandboxes (owner_sub, created_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (owner_sub) DO NOTHING`,
        ownerSub, now, now,
      )
      await rows(
        `INSERT INTO user_projects (
          project_id, owner_sub, name, s3_repo_prefix, last_snapshot_id, mount_state,
          file_count, s3_bytes, session_count, sessions_s3_bytes, oversized_skipped_count,
          last_opened_at, last_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET
          name=excluded.name,
          last_snapshot_id=COALESCE(excluded.last_snapshot_id, user_projects.last_snapshot_id),
          mount_state=excluded.mount_state,
          file_count=excluded.file_count,
          s3_bytes=excluded.s3_bytes,
          session_count=excluded.session_count,
          sessions_s3_bytes=excluded.sessions_s3_bytes,
          oversized_skipped_count=excluded.oversized_skipped_count,
          last_synced_at=excluded.last_synced_at,
          updated_at=excluded.updated_at`,
        input.projectId,
        ownerSub,
        input.projectName ?? existing?.name ?? (input.projectId === ownerSub ? '默认工作空间' : input.projectId),
        repoPrefix,
        input.lastSnapshotId !== undefined ? input.lastSnapshotId : (existing?.lastSnapshotId ?? null),
        input.mountState ?? existing?.mountState ?? 'mounted',
        input.fileCount ?? existing?.fileCount ?? 0,
        input.projectS3Bytes ?? existing?.s3Bytes ?? 0,
        input.sessionCount ?? existing?.sessionCount ?? 0,
        input.sessionsS3Bytes ?? existing?.sessionsS3Bytes ?? 0,
        input.oversizedSkippedCount ?? existing?.oversizedSkippedCount ?? 0,
        existing?.lastOpenedAt ? utcIso(existing.lastOpenedAt) : now,
        now,
        existing?.createdAt ? utcIso(existing.createdAt) : now,
        now,
      )
    })
    return this.recomputeUserMetrics(ownerSub, {
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      syncedAt: nowMs,
    })
  }

  async deleteProjectRecord(ownerSub: string, projectId: string): Promise<UserSandboxRecord> {
    await this.ensureSchema()
    await this.db.write(`sandbox:${ownerSub}`, async (rows) => {
      await rows('DELETE FROM user_projects WHERE owner_sub=? AND project_id=?', ownerSub, projectId)
    })
    return this.recomputeUserMetrics(ownerSub)
  }

  async recordArtifactDelta(
    ownerSub: string,
    delta: { countDelta: number; bytesDelta: number },
  ): Promise<UserSandboxRecord> {
    await this.ensureSchema()
    const now = utcIso(Date.now())!
    await this.db.write(`sandbox:${ownerSub}`, async (rows) => {
      await rows(
        `INSERT INTO user_sandboxes (owner_sub, created_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (owner_sub) DO NOTHING`,
        ownerSub, now, now,
      )
      const [curRow] = await rows<Record<string, unknown>>(
        'SELECT * FROM user_sandboxes WHERE owner_sub=?',
        ownerSub,
      )
      const cur = mapUserSandbox(curRow!)
      const nextCount = Math.max(0, cur.artifactCount + Math.round(delta.countDelta))
      const nextBytes = Math.max(0, cur.artifactsS3Bytes + Math.round(delta.bytesDelta))
      const nextTotal = cur.projectsS3Bytes + cur.sessionsS3Bytes + nextBytes
      await rows(
        `UPDATE user_sandboxes
         SET artifact_count=?, artifacts_s3_bytes=?, s3_total_bytes=?, metrics_updated_at=?, updated_at=?
         WHERE owner_sub=?`,
        nextCount, nextBytes, nextTotal, now, now, ownerSub,
      )
    })
    return (await this.getUserSandbox(ownerSub))!
  }

  async listProjects(ownerSub: string): Promise<UserProjectRecord[]> {
    await this.ensureSchema()
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM user_projects WHERE owner_sub=? ORDER BY COALESCE(last_opened_at, updated_at) DESC',
      ownerSub,
    )
    return rows.map(mapUserProject)
  }

  async listSandboxes(filter: {
    state?: SandboxState
    tierCode?: string
    profileCode?: string
    department?: string
    sortBy?: 's3_total_bytes' | 'last_active_at' | 'boot_count'
    limit?: number
    offset?: number
  } = {}): Promise<UserSandboxRecord[]> {
    await this.ensureSchema()
    const where: string[] = []
    const args: Param[] = []
    if (filter.state) { where.push('sandbox_state=?'); args.push(filter.state) }
    if (filter.tierCode) { where.push('tier_code=?'); args.push(filter.tierCode) }
    if (filter.profileCode) { where.push('profile_code=?'); args.push(filter.profileCode) }
    if (filter.department) { where.push('department=?'); args.push(filter.department) }
    const orderCol = filter.sortBy === 'last_active_at'
      ? 'COALESCE(last_active_at, updated_at) DESC'
      : filter.sortBy === 'boot_count'
        ? 'boot_count DESC'
        : 's3_total_bytes DESC, updated_at DESC'
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50))
    const offset = Math.max(0, filter.offset ?? 0)
    const sql = `SELECT * FROM user_sandboxes${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderCol} LIMIT ? OFFSET ?`
    args.push(limit, offset)
    const rows = await this.db.rows<Record<string, unknown>>(sql, ...args)
    return rows.map(mapUserSandbox)
  }

  async clusterOverview(): Promise<ClusterOverview> {
    await this.ensureSchema()
    const stateRows = await this.db.rows<Record<string, unknown>>(
      'SELECT sandbox_state, COUNT(*) AS cnt FROM user_sandboxes GROUP BY sandbox_state',
    )
    const byState: Record<string, number> = {}
    let totalUsers = 0
    for (const r of stateRows) {
      const cnt = asNum(r.cnt, 0)
      byState[String(r.sandbox_state)] = cnt
      totalUsers += cnt
    }
    const aggRows = await this.db.rows<Record<string, unknown>>(
      `SELECT COALESCE(SUM(project_count), 0) AS total_projects,
              COALESCE(SUM(session_count), 0) AS total_sessions,
              COALESCE(SUM(artifact_count), 0) AS total_artifacts,
              COALESCE(SUM(projects_s3_bytes), 0) AS projects_bytes,
              COALESCE(SUM(sessions_s3_bytes), 0) AS sessions_bytes,
              COALESCE(SUM(artifacts_s3_bytes), 0) AS artifacts_bytes,
              COALESCE(SUM(s3_total_bytes), 0) AS total_bytes
       FROM user_sandboxes`,
    )
    const agg = aggRows[0] ?? {}
    const vipRows = await this.db.rows<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt FROM user_policies up
       LEFT JOIN policy_tiers pt ON pt.tier_code = up.tier_code
       WHERE up.idle_policy='none' OR (up.idle_policy IS NULL AND pt.idle_policy='none')`,
    )
    const quotaRows = await this.db.rows<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt
       FROM user_sandboxes us
       LEFT JOIN user_policies up ON up.owner_sub = us.owner_sub
       LEFT JOIN policy_tiers pt ON pt.tier_code = COALESCE(up.tier_code, us.tier_code)
       WHERE us.s3_total_bytes * 100 >= COALESCE(up.s3_quota_bytes, pt.s3_quota_bytes, 10737418240) * 80`,
    )
    return {
      totalUsers,
      byState,
      vipAlwaysOnUsers: asNum(vipRows[0]?.cnt, 0),
      totalProjects: asNum(agg.total_projects, 0),
      totalSessions: asNum(agg.total_sessions, 0),
      totalArtifacts: asNum(agg.total_artifacts, 0),
      projectsS3Bytes: asNum(agg.projects_bytes, 0),
      sessionsS3Bytes: asNum(agg.sessions_bytes, 0),
      artifactsS3Bytes: asNum(agg.artifacts_bytes, 0),
      s3TotalBytes: asNum(agg.total_bytes, 0),
      usersOver80PctQuota: asNum(quotaRows[0]?.cnt, 0),
    }
  }

  private async recomputeUserMetrics(
    ownerSub: string,
    extra?: { sessionCount?: number; sessionsS3Bytes?: number; revision?: number; syncedAt?: number },
  ): Promise<UserSandboxRecord> {
    const now = utcIso(extra?.syncedAt ?? Date.now())!
    await this.db.write(`sandbox:${ownerSub}`, async (rows) => {
      await rows(
        `INSERT INTO user_sandboxes (owner_sub, created_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (owner_sub) DO NOTHING`,
        ownerSub, now, now,
      )
      const aggRows = await rows<Record<string, unknown>>(
        `SELECT COUNT(*) AS project_count,
                SUM(CASE WHEN mount_state='mounted' THEN 1 ELSE 0 END) AS mounted_count,
                COALESCE(SUM(s3_bytes), 0) AS projects_bytes,
                COALESCE(SUM(session_count), 0) AS total_sessions,
                COALESCE(SUM(sessions_s3_bytes), 0) AS total_sessions_bytes
         FROM user_projects WHERE owner_sub=?`,
        ownerSub,
      )
      const agg = aggRows[0] ?? {}
      const projectCount = asNum(agg.project_count, 0)
      const mountedCount = asNum(agg.mounted_count, 0)
      const projectsS3Bytes = asNum(agg.projects_bytes, 0)
      const aggSessions = asNum(agg.total_sessions, 0)
      const aggSessionsBytes = asNum(agg.total_sessions_bytes, 0)

      const [curRow] = await rows<Record<string, unknown>>(
        'SELECT * FROM user_sandboxes WHERE owner_sub=?',
        ownerSub,
      )
      const cur = mapUserSandbox(curRow!)
      const sessionCount = extra?.sessionCount ?? aggSessions
      const sessionsS3Bytes = extra?.sessionsS3Bytes ?? aggSessionsBytes
      const s3TotalBytes = projectsS3Bytes + sessionsS3Bytes + cur.artifactsS3Bytes
      const revision = extra?.revision ?? cur.lastSyncRevision

      await rows(
        `UPDATE user_sandboxes
         SET project_count=?, mounted_project_count=?, projects_s3_bytes=?,
             session_count=?, sessions_s3_bytes=?, s3_total_bytes=?,
             last_sync_revision=?, last_sync_at=COALESCE(?, last_sync_at),
             metrics_updated_at=?, updated_at=?
         WHERE owner_sub=?`,
        projectCount, mountedCount, projectsS3Bytes,
        sessionCount, sessionsS3Bytes, s3TotalBytes,
        revision, extra?.syncedAt ? utcIso(extra.syncedAt) : null,
        now, now, ownerSub,
      )
    })
    return (await this.getUserSandbox(ownerSub))!
  }
}
