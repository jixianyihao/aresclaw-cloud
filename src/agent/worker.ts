import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { AccountSandboxPool } from '../runtime/pool.js'
import type { SandboxRuntime } from '../runtime/types.js'
import { authenticateDsh } from '../proxy/dsh-client.js'
import { logError, logWarn } from '../server/log.js'
import { OwnerBusy } from './db.js'
import { followSession, type RunFeed } from './follow.js'
import { ApiError, readPayload, Tasks, type Input, type Run } from './tasks.js'
import { createDshSession, rpc, type Active } from './native.js'
import type { Files } from './files.js'
import type { Sandboxes } from './sandboxes.js'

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
  pool: Pick<AccountSandboxPool, 'use' | 'sync' | 'turnCompleted'>
  runtime: SandboxRuntime
  tasks: Tasks
  files: Files
  account(owner: string): string | null | undefined
  revoke?(cubeSandboxId: string): void
  concurrency: number
  renewMs: number
  maxRunMs: number
  batchRuntime?: SandboxRuntime
  sandboxes?: Pick<Sandboxes, 'reserve'>
  batchTtlMs?: number
}

export class AgentWorker {
  private timer?: NodeJS.Timeout
  private scanning?: Promise<void>
  private readonly inFlight = new Set<Promise<unknown>>()
  private closing = false
  private drainUntil = Infinity
  constructor(readonly opts: WorkerOptions) {}

  start(interval = 1000) {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick().catch((err) => logError('AGENT_SCAN_FAILED', undefined, err))
    }, interval)
    this.timer.unref()
  }

  tick() {
    this.scanning ??= this.scan().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  async close(graceMs = 30_000) {
    this.closing = true
    this.drainUntil = Math.min(this.drainUntil, Date.now() + graceMs)
    clearInterval(this.timer)
    // A failed scan must not interrupt draining claims that it already started.
    await this.scanning?.catch((err) => logError('AGENT_FINAL_SCAN_FAILED', undefined, err))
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
      if (this.closing || this.inFlight.size >= concurrency) break
      const work = this.claim(row)
        .catch((err) => logError('RUN_UNCONFIRMED', { runId: row.id }, err))
        .finally(() => this.inFlight.delete(work))
      this.inFlight.add(work)
    }
  }

  stream(owner: string, ticket: string, input: Input, feed: RunFeed) {
    if (this.closing || this.inFlight.size >= this.opts.concurrency) throw new ApiError(503, 'worker-busy')
    // Claim on insert so another replica cannot dispatch before this one subscribes.
    const worker = randomUUID()
    const { tasks } = this.opts
    const work = tasks.enqueue(owner, ticket, input, null, worker).then(async row => {
      if (row.worker !== worker) return row
      feed.emit('run.started', { run_id: row.id, sandbox_id: input.sandboxId, session_id: input.sessionId })
      await this.executeRun(row, worker, feed)
      return tasks.get(owner, row.id)
    }).finally(() => this.inFlight.delete(work))
    this.inFlight.add(work)
    return work
  }

  private async claim(row: Run) {
    const { db } = this.opts.tasks
    // A timed-out attempt can be reclaimed in the same gateway process.
    const worker = randomUUID()
    const [owned] = await db.rows<Run>(
      `UPDATE ac_runs SET worker=?,state='starting',updated_ms=db_now_ms()
       WHERE id=? AND state='queued' AND updated_ms<=db_now_ms() RETURNING *`,
      worker,
      row.id,
    )
    if (owned) await this.executeRun(owned, worker)
  }

  private async executeRun(row: Run, worker: string, feed?: RunFeed) {
    const { tasks, account, pool } = this.opts
    const { db } = tasks
    let follow: Awaited<ReturnType<typeof followSession>>
    const input = readPayload(row.payload)
    const user = account(row.owner)
    // A personal session survives a handoff. A batch session belongs to its disposable VM.
    let personalSession = input.mode === 'personal' ? input.sessionId ?? row.session_id : null
    let dispatched = false
    let complete = false
    const heartbeat = setInterval(() => {
      void db
        .rows('UPDATE ac_runs SET updated_ms=db_now_ms() WHERE id=? AND worker=?', row.id, worker)
        .catch((err) => logWarn('RUN_HEARTBEAT_LOST', { runId: row.id }, err))
    }, 15000)
    const execute = async (active: Active, runtime: SandboxRuntime, checkBatch?: () => void) => {
      if (this.closing) throw new OwnerBusy()
      const sessionId = personalSession ?? input.sessionId ?? (await createDshSession(active))
      if (input.mode === 'personal') personalSession = sessionId
      const state = await rpc<SessionState>(active, 'session/state', { sessionId })
      if (state.running || state.queue?.length || state.pendingInput.length)
        throw new ApiError(409, 'session-busy')
      if (feed) follow = await followSession(active, sessionId, row.id, feed)
      const claimed = await db.rows(
        `UPDATE ac_runs SET state='running',session_id=?,updated_ms=db_now_ms()
         WHERE id=? AND state='starting' AND worker=? RETURNING id`,
        sessionId,
        row.id,
        worker,
      )
      if (!claimed.length) throw new ApiError(409, 'cancelled')
      // Shutdown may have started while the claim was being written.
      if (this.closing) throw new OwnerBusy()
      checkBatch?.()
      feed?.emit('session.ready', {
        session_id: sessionId,
        sandbox_id: input.mode === 'personal' ? active.handle.sandboxId ?? input.sandboxId ?? user : undefined,
      })
      dispatched = true
      const sent = await rpc<{ accepted: boolean }>(active, 'session/prompt', {
        sessionId,
        requestId: row.id,
        mode: 'queue',
        content: [{ type: 'text', text: input.prompt }],
      })
      if (!sent.accepted) throw new ApiError(422, 'dsh-not-accepted')
      const deadline = Date.now() + this.opts.maxRunMs
      while (Date.now() < Math.min(deadline, this.drainUntil)) {
        checkBatch?.()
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
          // A cancellation may arrive while the DSH wait RPC is in flight.
          if (input.mode === 'batch' && (await tasks.get(row.owner, row.id)).state === 'cancelling')
            throw new ApiError(409, 'cancelled')
          checkBatch?.()
          const result = await turnResult(active, sessionId, row.id, state.cursor, status.state.cursor)
          await follow?.drain()
          const artifacts = await this.opts.files.collect(row.owner, input.outputs, runtime, active.handle)
          if (input.mode === 'personal' && user && !this.opts.sandboxes) await pool.sync(user, 'manual', input.sandboxId)
          complete = true
          return { ...result, artifacts }
        }
        if (status.reason === 'input-required') {
          if (input.mode === 'batch') throw new ApiError(422, 'requires-human-input')
          const changed = await db.rows(
            `UPDATE ac_runs SET state='waiting',updated_ms=db_now_ms()
             WHERE id=? AND worker=? AND state='running' RETURNING id`, row.id, worker,
          )
          if (changed.length) feed?.emit('run.waiting', { session_id: sessionId })
          await wait(1000)
        } else if (current.state === 'waiting' && status.state.running && !status.state.pendingInput?.length) {
          await db.rows(
            `UPDATE ac_runs SET state='running',updated_ms=db_now_ms()
             WHERE id=? AND worker=? AND state='waiting'`, row.id, worker,
          )
        }
      }
      throw new Error('result-unconfirmed')
    }
    try {
      if (user === undefined || (input.mode === 'personal' && !user))
        throw new ApiError(403, 'authorization-revoked')
      if (this.closing) throw new OwnerBusy()
      const result =
        input.mode === 'personal' && user
          ? await pool.use(user, (active) => execute(active, this.opts.runtime), !row.schedule_id, input.sandboxId)
          : await this.batch(row, worker, input, execute)
      // Only the pool may decide whether to save or destroy a personal sandbox.
      // Release this run's pin first so simultaneous turns still protect the VM.
      if (input.mode === 'personal' && user && this.opts.sandboxes) await pool.turnCompleted(input.sandboxId ?? user)
      await db.rows(
        `UPDATE ac_runs SET state=CASE WHEN state='cancelling' THEN 'cancelled' ELSE 'succeeded' END,
        output=CASE WHEN state='cancelling' THEN NULL ELSE ? END,error=NULL,worker=NULL,updated_ms=db_now_ms()
        WHERE id=? AND worker=?`,
        JSON.stringify(result),
        row.id,
        worker,
      )
    } catch (err) {
      if (!dispatched && err instanceof OwnerBusy && (!feed || this.closing)) {
        await db.rows(
          `UPDATE ac_runs SET worker=NULL,session_id=?,updated_ms=db_now_ms()+1500,
          state=CASE WHEN state='cancelling' THEN 'cancelled' ELSE 'queued' END
          WHERE id=? AND worker=? AND state IN ('starting','running','cancelling')`,
          personalSession,
          row.id,
          worker,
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
        `UPDATE ac_runs SET state=CASE WHEN state='cancelling' THEN 'cancelled' ELSE ? END,
        error=CASE WHEN state='cancelling' THEN 'cancelled' ELSE ? END,
        worker=NULL,updated_ms=db_now_ms() WHERE id=? AND worker=?`,
        state,
        error,
        row.id,
        worker,
      )
    } finally {
      follow?.close()
      clearInterval(heartbeat)
    }
  }

  private async batch<T>(
    row: Run,
    workerId: string,
    input: Input,
    execute: (active: Active, runtime: SandboxRuntime, checkBatch: () => void) => Promise<T>,
  ) {
    const { batchRuntime, sandboxes, batchTtlMs = 300_000 } = this.opts
    if (sandboxes && this.opts.runtime.provider === 'cubesandbox' &&
        (!batchRuntime || batchRuntime === this.opts.runtime || batchRuntime.provider !== 'cubesandbox')) {
      throw new ApiError(503, 'batch-template-unavailable')
    }
    const runtime = batchRuntime ?? this.opts.runtime
    const data = await this.opts.files.prepare(row.owner, input.inputs)
    // Authentication supplies "clientId:optionalWebsiteAccount". Charge the
    // SDK client even when it also has access to a personal sandbox.
    const reservation = await sandboxes?.reserve({
      principalType: 'sdk_client', principalId: row.owner.split(':', 1)[0]!,
      requestId: row.id, workerId, poolLabel: 'sdk-batch', ttlMs: batchTtlMs,
    }).catch(error => {
      // A crashed starting attempt's reservation may outlive its worker heartbeat.
      // Reuse the pre-dispatch retry path until its VM and reservation expire.
      if (error instanceof Error && error.message === 'sandbox-reservation-conflict') throw new OwnerBusy()
      if (error instanceof Error && error.message === 'sandbox-quota-exceeded')
        throw new ApiError(429, error.message)
      throw error
    })
    // A Cube batch binding must never be a valid website account or a takeover target.
    const prefix = runtime.provider === 'cubesandbox' ? '_sdk-' : 'batch-'
    const handle = await runtime.create(prefix + randomUUID().replaceAll('-', '').slice(0, 24), {
      deferStart: true,
      ...(reservation && { ttlMs: batchTtlMs }),
    }).catch(async error => {
      await reservation?.release('create-failed')
      throw error
    })
    let timer: NodeJS.Timeout | undefined
    let renewing: Promise<void> | undefined
    let lost = false
    const checkBatch = () => {
      if (lost) throw new Error('batch-lease-lost')
    }
    const renew = async () => {
      await reservation?.renew()
      if (!await runtime.extend(handle)) lost = true
    }
    let reason = 'failed'
    try {
      await reservation?.bind(handle.id)
      // Outbound tool/model traffic does not reset Cube's timeout. Keep one
      // renewal in flight at most, independent of DSH requests and polling.
      timer = setInterval(() => {
        if (lost || renewing) return
        renewing = renew().catch(error => {
          if (error instanceof Error && error.message === 'sandbox-reservation-lost') lost = true
          logWarn('BATCH_RENEW_UNCONFIRMED', { runId: row.id }, error)
        }).finally(() => { renewing = undefined })
      }, Math.min(this.opts.renewMs, 60_000, batchTtlMs / 2))
      if (data) await runtime.control.importArchive(handle, 'workspace', data, true)
      const started = await runtime.control.startDshAndWait(handle)
      if (!started.launchPath) throw new Error('missing-DSH-endpoint')
      const dshCookie = await authenticateDsh(handle, started.launchPath)
      checkBatch()
      const result = await execute({ handle, dshCookie }, runtime, checkBatch)
      checkBatch()
      reason = 'completed'
      return result
    } catch (error) {
      if (error instanceof ApiError && error.message === 'cancelled') reason = 'cancelled'
      throw error
    } finally {
      clearInterval(timer)
      await renewing
      try {
        await runtime.destroy(handle).catch(error => {
          // No pool owns this ephemeral handle to retry cleanup. Drop local relay
          // resources and let the provider TTL and inventory sweep finish the job.
          runtime.detach?.(handle)
          throw error
        })
        // If deletion is uncertain, retain the charge until its TTL expires.
        await reservation?.release(reason)
      } catch (error) {
        // Preserve the original failure (including a pre-dispatch handoff).
        if (reason === 'completed') throw error
        logWarn('BATCH_CLEANUP_UNCONFIRMED', { runId: row.id }, error)
      } finally {
        this.opts.revoke?.(handle.id)
      }
    }
  }
}
