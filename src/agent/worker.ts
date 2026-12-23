import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { AccountSandboxPool } from '../runtime/pool.js'
import type { SandboxRuntime } from '../runtime/types.js'
import { authenticateDsh, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import { OwnerBusy } from './db.js'
import { ApiError, Tasks, type Input, type Run } from './tasks.js'
import { rpc, type Active } from './native.js'
import type { Files } from './files.js'

type SessionState = { cursor: number; running: boolean; pendingInput: string[]; queue: unknown[] | null }
type Event = {
  seq: number
  type: string
  data: {
    turn?: number
    source?: { rpcId?: string; kind?: string }
    reason?: { kind: string }
    message?: { content?: { type: string; text?: string }[] }
  }
}
type History = { records: { type: string; event?: Event }[]; hasMore: boolean }

/** Pin history to the observed cut. Correlate using the durable user message, even with simultaneous Web input. */
export async function turnResult(active: Active, sessionId: string, id: string, after: number, through: number) {
  const events: Event[] = []
  let beforeSeq: number | undefined
  for (let page = 0; page < 20; page++) {
    const history = await rpc<History>(active, 'session/events', {
      address: { kind: 'session', sessionId },
      throughSeq: through,
      beforeSeq,
      maxMessages: 50,
    })
    const batch = history.records.flatMap((r) =>
      r.type === 'event' && r.event && r.event.seq > after ? [r.event] : [],
    )
    if (!batch.length) break
    events.push(...batch)
    beforeSeq = Math.min(...batch.map((e) => e.seq))
    if (beforeSeq <= after + 1 || !history.hasMore) break
  }
  events.sort((a, b) => a.seq - b.seq)
  const index = events.findIndex((e) => e.type === 'user/message' && e.data.source?.rpcId === id)
  if (index < 0) throw new Error('missing-request')
  const start = events.slice(0, index).findLast((e) => e.type === 'turn/start')
  const end = events.slice(index + 1).find((e) => e.type === 'turn/end')
  if (!start || !end || start.data.turn !== end.data.turn) throw new Error('unconfirmed-turn')
  const turn = events.filter((e) => e.seq > start.seq && e.seq < end.seq)
  const mixed = turn.some(
    (e) =>
      e.type === 'user/message' &&
      (e.data.source?.kind === 'user' || e.data.source?.kind === 'schedule') &&
      e.data.source.rpcId !== id,
  )
  if (mixed) throw new Error('overlapping-input')
  if (end.data.reason?.kind !== 'completed') throw new ApiError(422, 'dsh-turn-incomplete')
  const text = turn
    .findLast((e) => e.type === 'assistant/message')
    ?.data.message?.content?.filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  if (text === undefined) throw new Error('missing-result')
  return { text, turn: end.data.turn, end_seq: end.seq }
}

type WorkerOptions = {
  pool: AccountSandboxPool
  runtime: SandboxRuntime
  tasks: Tasks
  files: Files
  account(owner: string): string | null | undefined
  revoke?(sandboxId: string): void
  concurrency: number
  renewMs: number
  maxRunMs: number
  batchRuntime?: SandboxRuntime
}

export class AgentWorker {
  private timer?: NodeJS.Timeout
  private scanning?: Promise<void>
  private readonly inFlight = new Set<Promise<void>>()
  private closing = false
  private readonly worker = randomUUID()
  constructor(readonly opts: WorkerOptions) {}

  start(interval = 1000) {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick().catch(() => console.error('AGENT_SCAN_FAILED'))
    }, interval)
    this.timer.unref()
  }

  tick() {
    this.scanning ??= this.scan().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  async close() {
    this.closing = true
    clearInterval(this.timer)
    await this.scanning
    await Promise.allSettled(this.inFlight)
  }

  private async scan() {
    if (this.closing) return
    const { tasks, concurrency } = this.opts
    await tasks.fireDue()
    // No prompt can have been submitted in "starting". An expired dispatched job must not run again.
    await tasks.db.rows(`UPDATE ac_runs SET state=CASE WHEN state='starting' THEN 'queued' ELSE 'unknown' END,
      error=CASE WHEN state='starting' THEN NULL ELSE 'worker-lost' END,worker=NULL,updated_ms=db_now_ms()
      WHERE state IN ('starting','running','waiting','cancelling') AND updated_ms < db_now_ms()-120000`)
    const room = concurrency - this.inFlight.size
    if (room <= 0) return
    const rows = await tasks.db.rows<Run>(
      `SELECT * FROM ac_runs WHERE state='queued' AND updated_ms<=db_now_ms() ORDER BY created_ms LIMIT ?`,
      room,
    )
    for (const row of rows) {
      if (this.closing) break
      const work = this.claim(row)
        .catch(() => console.error('RUN_UNCONFIRMED', row.id))
        .finally(() => this.inFlight.delete(work))
      this.inFlight.add(work)
    }
  }

  private async claim(row: Run) {
    const { tasks, account, pool } = this.opts
    const { db } = tasks
    const owned = await db.rows(
      `UPDATE ac_runs SET worker=?,state='starting',updated_ms=db_now_ms()
       WHERE id=? AND state='queued' RETURNING id`,
      this.worker,
      row.id,
    )
    if (!owned.length) return
    const input = JSON.parse(row.payload) as Input
    const user = account(row.owner)
    let dispatched = false
    let complete = false
    const heartbeat = setInterval(() => {
      void db
        .rows('UPDATE ac_runs SET updated_ms=db_now_ms() WHERE id=? AND worker=?', row.id, this.worker)
        .catch(() => console.error('RUN_HEARTBEAT_LOST', row.id))
    }, 15000)
    const execute = async (active: Active, runtime: SandboxRuntime) => {
      const sessionId =
        input.sessionId ??
        (
          await rpc<{ sessionId: string }>(active, 'session/create', {
            workspaceId: input.workspaceId ?? (await ensureWorkspaceBound(active.handle, active.dshCookie)),
          })
        ).sessionId
      const state = await rpc<SessionState>(active, 'session/state', { sessionId })
      if (state.running || state.queue?.length || state.pendingInput.length)
        throw new ApiError(409, 'session-busy')
      const claimed = await db.rows(
        `UPDATE ac_runs SET state='running',session_id=?,updated_ms=db_now_ms()
         WHERE id=? AND state='starting' AND worker=? RETURNING id`,
        sessionId,
        row.id,
        this.worker,
      )
      if (!claimed.length) throw new ApiError(409, 'cancelled')
      dispatched = true
      const sent = await rpc<{ accepted: boolean }>(active, 'session/prompt', {
        sessionId,
        requestId: row.id,
        mode: 'queue',
        content: [{ type: 'text', text: input.prompt }],
      })
      if (!sent.accepted) throw new ApiError(422, 'dsh-not-accepted')
      const deadline = Date.now() + this.opts.maxRunMs
      while (Date.now() < deadline && !this.closing) {
        const current = await tasks.get(row.owner, row.id)
        if (current.state === 'cancelling' && input.mode === 'batch') {
          await rpc(active, 'session/cancel', { sessionId })
          throw new ApiError(409, 'cancelled')
        }
        if (!['waiting', 'running'].includes(current.state)) throw new Error('claim-lost')
        const status = await rpc<{ reason: string; state: SessionState }>(active, 'session/wait', {
          sessionId,
          afterSeq: state.cursor,
          timeoutMs: 1500,
          maxMessages: 1,
        })
        if (status.reason === 'idle' && !status.state.running && !status.state.queue?.length) {
          const result = await turnResult(active, sessionId, row.id, state.cursor, status.state.cursor)
          const artifacts = await this.opts.files.collect(row.owner, input.outputs, runtime, active.handle)
          if (input.mode === 'personal' && user) await pool.sync(user)
          complete = true
          return { ...result, artifacts }
        }
        if (status.reason === 'input-required') {
          if (input.mode === 'batch') throw new ApiError(422, 'requires-human-input')
          await db.rows(
            `UPDATE ac_runs SET state='waiting' WHERE id=? AND worker=? AND state='running'`,
            row.id,
            this.worker,
          )
          await wait(1000)
        }
      }
      throw new Error('result-unconfirmed')
    }
    try {
      if (user === undefined || (input.mode === 'personal' && !user))
        throw new ApiError(403, 'authorization-revoked')
      const result =
        input.mode === 'personal' && user
          ? await pool.use(user, (active) => execute(active, this.opts.runtime), !row.schedule_id)
          : await this.batch(row, input, execute)
      await db.rows(
        `UPDATE ac_runs SET state='succeeded',output=?,error=NULL,worker=NULL,updated_ms=db_now_ms()
        WHERE id=? AND worker=?`,
        JSON.stringify(result),
        row.id,
        this.worker,
      )
    } catch (err) {
      if (!dispatched && err instanceof OwnerBusy) {
        await db.rows(
          `UPDATE ac_runs SET worker=NULL,updated_ms=db_now_ms()+1500,
          state=CASE WHEN state='cancelling' THEN 'cancelled' ELSE 'queued' END WHERE id=? AND worker=?`,
          row.id,
          this.worker,
        )
        return
      }
      const cancelled = err instanceof ApiError && err.message === 'cancelled'
      const state = cancelled ? 'cancelled' : dispatched && !(err instanceof ApiError) ? 'unknown' : 'failed'
      const error =
        err instanceof ApiError
          ? err.message
          : complete
            ? 'cleanup-unconfirmed'
            : dispatched
              ? 'result-unconfirmed'
              : 'preparation-failed'
      await db.rows(
        `UPDATE ac_runs SET state=?,error=?,worker=NULL,updated_ms=db_now_ms() WHERE id=? AND worker=?`,
        state,
        error,
        row.id,
        this.worker,
      )
    } finally {
      clearInterval(heartbeat)
    }
  }

  private async batch<T>(
    row: Run,
    input: Input,
    execute: (active: Active, runtime: SandboxRuntime) => Promise<T>,
  ) {
    const runtime = this.opts.batchRuntime ?? this.opts.runtime
    const data = await this.opts.files.prepare(row.owner, input.inputs)
    const handle = await runtime.create('batch-' + randomUUID().replaceAll('-', '').slice(0, 24), {
      deferStart: true,
    })
    const renewal = setInterval(() => {
      void runtime.extend(handle).catch(() => console.error('BATCH_RENEW_UNCONFIRMED', row.id))
    }, this.opts.renewMs)
    try {
      if (data) await runtime.control.importArchive(handle, 'workspace', data, true)
      const started = await runtime.control.startDshAndWait(handle)
      if (!started.launchPath) throw new Error('missing-DSH-endpoint')
      const dshCookie = await authenticateDsh(handle, started.launchPath)
      return await execute({ handle, dshCookie }, runtime)
    } finally {
      clearInterval(renewal)
      try {
        await runtime.destroy(handle)
      } finally {
        this.opts.revoke?.(handle.id)
      }
    }
  }
}
