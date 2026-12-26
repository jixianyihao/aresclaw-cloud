import { randomUUID } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import type { Database } from './db.js'
import type { Artifact } from './files.js'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code)
  }
}

export type Input = {
  prompt: string
  mode: 'personal' | 'batch'
  sessionId?: string
  workspaceId?: string
  outputs: string[]
  inputs: string[]
}
export type Plan = Input & { cron?: string; timezone: string; at?: string }
export type Run = {
  id: string
  worker: string | null
  owner: string
  ticket: string
  state: string
  payload: string
  output: string | null
  error: string | null
  session_id: string | null
  schedule_id: string | null
  created_ms: string | number
}
export type Schedule = {
  id: string
  owner: string
  payload: string
  state: string
  next_ms: string | number | null
  created_ms: string | number
}

export function requireField(ok: unknown, code = 'invalid-input'): asserts ok {
  if (!ok) throw new ApiError(400, code)
}

export function stringList(value: unknown, pattern: RegExp) {
  if (value === undefined) return []
  requireField(
    Array.isArray(value) &&
      value.length <= 20 &&
      value.every((field) => typeof field === 'string' && pattern.test(field)),
  )
  return [...new Set<string>(value)]
}

/** Accept a single portable filename, including when a Linux upload is staged on Windows. */
export function validFilename(name: string): boolean {
  return (
    /^[^<>:"/\\|?*\x00-\x1f]{1,240}$/u.test(name) &&
    Buffer.byteLength(name) <= 255 &&
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
  )
}

export function parseInput(raw: Record<string, unknown>, personal: boolean, planned: boolean): Input | Plan {
  const allowed = ['mode', 'prompt', 'session_id', 'workspace_id', 'outputs', 'input_artifact_ids']
  if (planned) allowed.push('cron', 'timezone', 'at')
  requireField(
    Object.keys(raw).every((k) => allowed.includes(k)),
    'unexpected-field',
  )
  const mode = raw.mode ?? (personal ? 'personal' : 'batch')
  requireField(mode === 'personal' || mode === 'batch')
  if (mode === 'personal' && !personal) throw new ApiError(403, 'personal-access-denied')
  requireField(typeof raw.prompt === 'string' && raw.prompt.trim() && raw.prompt.length <= 32000, 'invalid-prompt')
  const { session_id: sessionId, workspace_id: workspaceId } = raw
  for (const id of [sessionId, workspaceId]) {
    requireField(
      id === undefined || (mode === 'personal' && typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(id)),
    )
  }
  const outputs = stringList(raw.outputs, /./u)
  requireField(outputs.every(validFilename), 'invalid-filename')
  const inputs = stringList(raw.input_artifact_ids, /^[a-f0-9-]{36}$/)
  requireField(!inputs.length || mode === 'batch', 'batch-files-only')
  const input: Input = {
    mode,
    prompt: raw.prompt,
    outputs,
    inputs,
    ...(typeof sessionId === 'string' && { sessionId }),
    ...(typeof workspaceId === 'string' && { workspaceId }),
  }
  if (!planned) return input
  const { at, cron, timezone = 'Asia/Shanghai' } = raw
  requireField(typeof timezone === 'string' && timezone.length <= 64)
  if (at !== undefined) {
    requireField(
      cron === undefined &&
        typeof at === 'string' &&
        /(Z|[+-]\d\d:\d\d)$/.test(at) &&
        Number.isFinite(Date.parse(at)),
      'invalid-at',
    )
    return { ...input, at, timezone }
  }
  requireField(
    typeof cron === 'string' &&
      cron.length <= 128 &&
      cron.trim().split(/\s+/).length === 5 &&
      !/H/.test(cron.replace(/THU/gi, '')),
    'invalid-cron',
  )
  return { ...input, cron, timezone }
}

function next(plan: Plan, now: number) {
  if (!plan.cron) return null
  try {
    new Intl.DateTimeFormat('en', { timeZone: plan.timezone })
    return CronExpressionParser.parse(plan.cron, { tz: plan.timezone, currentDate: new Date(now) })
      .next()
      .getTime()
  } catch {
    throw new ApiError(400, 'invalid-cron-or-timezone')
  }
}

function checkTicket<T extends { payload: string }>(row: T | undefined, payload: string): T {
  if (!row || row.payload !== payload) throw new ApiError(409, 'idempotency-conflict')
  return row
}

export function runView(row: Run) {
  return {
    run_id: row.id,
    state: row.state,
    created_at: Number(row.created_ms),
    session_id: row.session_id,
    schedule_id: row.schedule_id,
    error: row.error,
    ...(row.output ? JSON.parse(row.output) : {}),
  }
}
export function scheduleView(row: Schedule) {
  const { cron, timezone, at, mode } = JSON.parse(row.payload) as Plan
  return {
    schedule_id: row.id,
    mode,
    state: row.state,
    cron,
    timezone,
    at,
    next_at: row.next_ms == null ? null : Number(row.next_ms),
  }
}

export class Tasks {
  constructor(readonly db: Database) {}

  async queued(limit: number, podIp?: string) {
    const ready = "SELECT * FROM ac_runs r WHERE state='queued' AND updated_ms<=db_now_ms()"
    const order = ' ORDER BY created_ms LIMIT ?'
    if (!podIp) return this.db.rows<Run>(ready + order, limit)

    // Filter before LIMIT so a busy peer's queue cannot block this replica or batch jobs.
    // The server stores owner as client:account. Older personal runs omit workspaceId.
    const pg = this.db.dialect === 'pg'
    const account = pg ? "split_part(r.owner, ':', 2)" : "substr(r.owner, instr(r.owner, ':')+1)"
    const payload = pg ? 'r.payload::json' : 'r.payload'
    return this.db.rows<Run>(ready + ` AND NOT EXISTS (
      SELECT 1 FROM workspaces w JOIN ac_environments e ON e.account=w.workspace_id
      WHERE ${payload}->>'mode'='personal' AND w.owner_sub=${account}
        AND w.workspace_id=COALESCE(${payload}->>'workspaceId', ${account})
        AND e.holder=w.lease_holder AND e.expires_ms>db_now_ms() AND w.upstream_host<>?
    )` + order, podIp, limit)
  }

  async enqueue(owner: string, ticket: string, input: Input, scheduleId: string | null = null, worker: string | null = null) {
    const payload = JSON.stringify(input)
    const inserted = await this.db.rows<Run>(
      `INSERT INTO ac_runs(id,owner,ticket,payload,state,worker,schedule_id,created_ms,updated_ms)
       VALUES(?,?,?,?,?,?,?,db_now_ms(),db_now_ms()) ON CONFLICT(owner,ticket) DO NOTHING RETURNING *`,
      randomUUID(),
      owner,
      ticket,
      payload,
      worker ? 'starting' : 'queued',
      worker,
      scheduleId,
    )
    return (
      inserted[0] ??
      checkTicket(
        (await this.db.rows<Run>('SELECT * FROM ac_runs WHERE owner=? AND ticket=?', owner, ticket))[0],
        payload,
      )
    )
  }

  async plan(owner: string, ticket: string, plan: Plan) {
    const payload = JSON.stringify(plan)
    const due = plan.at ? Date.parse(plan.at) : next(plan, Date.now())
    const inserted = await this.db.rows<Schedule>(
      `INSERT INTO ac_schedules(id,owner,ticket,payload,state,next_ms,created_ms) VALUES(?,?,?,?,'active',?,db_now_ms())
       ON CONFLICT(owner,ticket) DO NOTHING RETURNING *`,
      randomUUID(),
      owner,
      ticket,
      payload,
      due,
    )
    return (
      inserted[0] ??
      checkTicket(
        (await this.db.rows<Schedule>('SELECT * FROM ac_schedules WHERE owner=? AND ticket=?', owner, ticket))[0],
        payload,
      )
    )
  }

  async change(owner: string, id: string, action: 'resume' | 'pause' | 'delete') {
    const [row] = await this.db.rows<Schedule>('SELECT * FROM ac_schedules WHERE owner=? AND id=?', owner, id)
    if (!row || row.state === 'deleted') throw new ApiError(404, 'unknown-schedule')
    const state = { pause: 'paused', resume: 'active', delete: 'deleted' }[action]
    if (row.state === state) return row
    if (row.state === 'ended' && action !== 'delete') throw new ApiError(409, 'schedule-ended')
    const plan = JSON.parse(row.payload) as Plan
    const due = action === 'resume' ? (plan.at ? Date.parse(plan.at) : next(plan, Date.now())) : null
    const [changed] = await this.db.rows<Schedule>(
      'UPDATE ac_schedules SET state=?,next_ms=? WHERE owner=? AND id=? AND state=? RETURNING *',
      state,
      due,
      owner,
      id,
      row.state,
    )
    if (!changed) throw new ApiError(409, 'schedule-changed')
    return changed
  }

  /** An insert is conditional on the plan still being active. Crash before advancement reuses the same ticket. */
  async fireDue() {
    const plans = await this.db.rows<Schedule>(
      `SELECT * FROM ac_schedules WHERE state='active' AND next_ms<=db_now_ms() ORDER BY next_ms LIMIT 100`,
    )
    for (const row of plans) {
      const { at, cron, timezone, ...input } = JSON.parse(row.payload) as Plan
      const due = Number(row.next_ms)
      const upcoming = next({ ...input, cron, timezone }, Math.max(Date.now(), due))
      await this.db.rows(
        `INSERT INTO ac_runs(id,owner,ticket,payload,state,schedule_id,created_ms,updated_ms)
         SELECT ?,owner,?,?,'queued',id,db_now_ms(),db_now_ms() FROM ac_schedules WHERE id=? AND state='active' AND next_ms=?
         ON CONFLICT(owner,ticket) DO NOTHING`,
        randomUUID(),
        'schedule:' + row.id + ':' + due,
        JSON.stringify(input),
        row.id,
        due,
      )
      await this.db.rows(
        `UPDATE ac_schedules SET next_ms=?,state=? WHERE id=? AND state='active' AND next_ms=?`,
        upcoming,
        upcoming ? 'active' : 'ended',
        row.id,
        due,
      )
    }
  }

  async get(owner: string, id: string) {
    const [row] = await this.db.rows<Run>('SELECT * FROM ac_runs WHERE owner=? AND id=?', owner, id)
    if (!row) throw new ApiError(404, 'unknown-run')
    return row
  }

  async sessionArtifacts(owner: string, account: string, ref: { workspace_id: string; session_id: string }) {
    // A first turn gets its session ID from DSH after enqueue. Older runs omit the default workspace.
    // Both databases store JSON as text. Project only the manifest, never the conversation.
    const cast = this.db.dialect === 'pg' ? '::json' : ''
    const rows = await this.db.rows<{ id: string; created_ms: string | number; artifacts: string | null }>(
      `SELECT id, created_ms, output${cast}->>'artifacts' AS artifacts
       FROM ac_runs WHERE owner=? AND session_id=? AND state='succeeded' AND output IS NOT NULL
         AND payload${cast}->>'mode'='personal' AND COALESCE(payload${cast}->>'workspaceId', ?)=?
       ORDER BY created_ms DESC, id DESC`,
      owner, ref.session_id, account, ref.workspace_id,
    )
    return rows.flatMap(row => {
      const entries = JSON.parse(row.artifacts ?? '[]') as Artifact[]
      return entries.map(entry => ({ ...entry, run_id: row.id, created_at: Number(row.created_ms) }))
    })
  }

  async cancel(owner: string, id: string) {
    const row = await this.get(owner, id)
    const batch = (JSON.parse(row.payload) as Input).mode === 'batch'
    // DSH cancellation is session-scoped. Never interrupt a shared chat after dispatch.
    const [updated] = await this.db.rows<Run>(
      `UPDATE ac_runs SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'cancelling' END,
        updated_ms=db_now_ms() WHERE owner=? AND id=? AND state IN ('queued','starting'${batch ? ",'running','waiting'" : ''}) RETURNING *`,
      owner,
      id,
    )
    if (updated) return updated
    const current = await this.get(owner, id)
    if (['running', 'waiting'].includes(current.state)) throw new ApiError(409, 'cancel-in-original-conversation')
    return current
  }
}
