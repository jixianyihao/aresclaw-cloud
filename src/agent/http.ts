import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonBody, readRawBody, sendJson } from '../server/http-util.js'
import type { Clients } from './auth.js'
import { SandboxActions, sandboxRoute, type SandboxAccess } from './actions.js'
import { MAX_WORKSPACE_FILE } from '../runtime/user-actions.js'
import {
  ApiError,
  parseInput,
  readPayload,
  requireField,
  runView,
  scheduleView,
  type Tasks,
  type Input,
  type Run,
  type Plan,
  type Schedule,
} from './tasks.js'
import { MAX_FILE, type Files } from './files.js'
import { sessionRequest, type SessionPool } from './sessions.js'
import type { AgentWorker } from './worker.js'

async function streamRun(
  res: ServerResponse, worker: AgentWorker, owner: string, ticket: string, input: Input,
) {
  const subscription = new AbortController()
  res.once('close', () => subscription.abort())
  let runId: unknown
  const emit = (type: string, data: Record<string, unknown> = {}) => {
    if (res.destroyed || res.writableEnded) return
    if (!res.headersSent) {
      runId = data.run_id
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      })
    }
    // A slow reader can reconnect to the durable result. Do not buffer an entire turn.
    if (res.writableLength > 1024 * 1024) return void res.destroy()
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, run_id: runId, ...data })}\n\n`)
  }
  const heartbeat = setInterval(() => {
    if (res.headersSent && !res.destroyed && !res.writableNeedDrain) res.write(': keepalive\n\n')
  }, 15_000)
  try {
    const row = await worker.stream(owner, ticket, input, { signal: subscription.signal, emit })
    const end = row.state === 'succeeded' ? 'completed' :
      ['failed', 'cancelled', 'unknown'].includes(row.state) ? row.state : 'existing'
    emit('run.' + end, runView(row))
    if (!res.destroyed) res.end()
  } finally {
    clearInterval(heartbeat)
  }
}

async function body(req: IncomingMessage, max: number) {
  try {
    return await readRawBody(req, max)
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode
    if (code && err instanceof Error) throw new ApiError(code, err.message)
    throw err
  }
}

async function json(req: IncomingMessage, allowEmpty = false) {
  try {
    return await readJsonBody(req, 128 * 1024, allowEmpty)
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode
    if (code && err instanceof Error) throw new ApiError(code, err.message)
    throw err
  }
}

type PageCursor = { createdMs: number; id: string }

function parsePagination(query: URLSearchParams): { paginated: boolean; limit: number; cursor?: PageCursor } {
  if (query.size === 0) return { paginated: false, limit: 100 }
  for (const key of query.keys()) {
    requireField((key === 'limit' || key === 'cursor') && query.getAll(key).length === 1, 'invalid-query')
  }
  const rawLimit = query.get('limit')
  let limit = 50
  if (rawLimit !== null) {
    requireField(/^\d+$/.test(rawLimit), 'invalid-query')
    limit = Number(rawLimit)
    requireField(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'invalid-query')
  }
  const rawCursor = query.get('cursor')
  let cursor: PageCursor | undefined
  if (rawCursor !== null) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'))
      requireField(
        Array.isArray(parsed) &&
          parsed.length === 2 &&
          typeof parsed[0] === 'number' &&
          Number.isSafeInteger(parsed[0]) &&
          parsed[0] >= 0 &&
          typeof parsed[1] === 'string' &&
          /^[0-9a-f-]{36}$/.test(parsed[1]),
        'invalid-cursor',
      )
      cursor = { createdMs: parsed[0] as number, id: parsed[1] as string }
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw new ApiError(400, 'invalid-cursor')
    }
  }
  return { paginated: true, limit, cursor }
}

function encodeCursor(createdMs: number | string, id: string): string {
  return Buffer.from(JSON.stringify([Number(createdMs), id]), 'utf8').toString('base64url')
}

function requestToken(token: string | string[]) {
  requireField(typeof token === 'string' && /^[\w.:-]{1,128}$/.test(token), 'invalid-idempotency-key')
  return token
}

export class AgentApi {
  private readonly actions?: SandboxActions

  constructor(
    readonly clients: Clients,
    readonly tasks: Tasks,
    readonly files: Files,
    access?: SandboxAccess,
    private readonly worker?: AgentWorker,
  ) {
    if (access) this.actions = new SandboxActions(access)
  }

  private async download(res: ServerResponse, owner: string, id: string) {
    const { entry, data } = await this.files.read(owner, id)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': data.length,
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(entry.name),
    })
    res.end(data)
  }

  async serve(req: IncomingMessage, res: ServerResponse, url: URL, pool?: SessionPool) {
    try {
      const { pathname } = url
      const route = sandboxRoute(pathname)
      const owner = await this.clients.authenticate(req.headers.authorization, route?.scope)
      const verb = req.method
      if (pathname === '/v1/agent/sessions' || pathname.startsWith('/v1/agent/sessions/')) {
        const account = this.clients.account(owner)
        if (!account) throw new ApiError(403, 'personal-access-denied')
        const key = req.headers['idempotency-key']
        const ticket = key !== undefined && verb === 'POST' && pathname === '/v1/agent/sessions'
          ? 'request:' + requestToken(key) : undefined
        const reply = await sessionRequest({ pool, account, owner, tasks: this.tasks, ticket }, verb ?? '', url, () => json(req))
        if (reply.downloadId !== undefined) return await this.download(res, owner, reply.downloadId)
        return sendJson(res, reply.status, reply.result)
      }
      if (route) {
        const account = this.clients.account(owner)
        if (!account) throw new ApiError(403, 'account-required')
        if (!this.actions) throw new ApiError(404, 'sandbox-api-disabled')
        return await this.actions.serve(route, owner, account, verb ?? '', url.searchParams, res,
          () => json(req, route.resource === 'wake'), () => body(req, MAX_WORKSPACE_FILE))
      }
      const token = requestToken(req.headers['idempotency-key'] ?? randomUUID())
      const ticket = 'request:' + token
      const { db } = this.tasks
      if (pathname === '/v1/artifacts/presign' && verb === 'POST')
        return sendJson(res, 200, await this.files.presign(owner, await json(req)))
      if (pathname === '/v1/artifacts' && verb === 'POST') {
        const name = url.searchParams.get('name')
        requireField(name)
        return sendJson(res, 201, await this.files.save(owner, name, await body(req, MAX_FILE)))
      }
      const artifact = pathname.match(/^\/v1\/artifacts\/([0-9a-f-]{36})$/)
      if (artifact && verb === 'GET') return await this.download(res, owner, artifact[1]!)
      const path = pathname.match(
        /^\/v1\/agent\/(runs|schedules)(?:\/([0-9a-f-]{36})(?:\/(cancel|pause|resume|run|runs))?)?$/,
      )
      if (!path) throw new ApiError(404, 'unknown-endpoint')
      const [, resource, id, action] = path
      const runs = resource === 'runs'
      if (!(!id && verb === 'GET')) requireField(url.searchParams.size === 0, 'invalid-query')
      if (!id && verb === 'POST') {
        const input = parseInput(await json(req), !!this.clients.account(owner), !runs)
        if (runs && req.headers.accept?.split(',').some(value => value.trim().split(';')[0] === 'text/event-stream')) {
          if (!this.worker) throw new ApiError(503, 'stream-unavailable')
          return await streamRun(res, this.worker, owner, ticket, input)
        }
        if (runs) return sendJson(res, 202, runView(await this.tasks.enqueue(owner, ticket, input)))
        return sendJson(res, 201, scheduleView(await this.tasks.plan(owner, ticket, input as Plan)))
      }
      if (!id && verb === 'GET') {
        const { paginated, limit, cursor } = parsePagination(url.searchParams)
        const fetchLimit = paginated ? limit + 1 : limit
        const cursorClause = cursor ? ' AND (created_ms < ? OR (created_ms = ? AND id < ?))' : ''
        const cursorArgs = cursor ? [cursor.createdMs, cursor.createdMs, cursor.id] : []
        const rawRows = runs
          ? await db.rows<Run>(
              `SELECT * FROM ac_runs WHERE owner=?${cursorClause} ORDER BY created_ms DESC, id DESC LIMIT ?`,
              owner, ...cursorArgs, fetchLimit,
            )
          : await db.rows<Schedule>(
              `SELECT * FROM ac_schedules WHERE owner=? AND state<>'deleted'${cursorClause} ORDER BY created_ms DESC, id DESC LIMIT ?`,
              owner, ...cursorArgs, fetchLimit,
            )
        const hasMore = paginated && rawRows.length > limit
        const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows
        const items = runs
          ? (pageRows as Run[]).map(runView)
          : (pageRows as Schedule[]).map(scheduleView)
        if (!paginated) return sendJson(res, 200, { items })
        const last = pageRows.at(-1)
        const next_cursor = hasMore && last ? encodeCursor(last.created_ms, last.id) : null
        return sendJson(res, 200, { items, has_more: hasMore, next_cursor })
      }
      if (id && runs) {
        if (verb === 'GET' && !action) return sendJson(res, 200, runView(await this.tasks.get(owner, id)))
        if (verb === 'POST' && action === 'cancel')
          return sendJson(res, 200, runView(await this.tasks.cancel(owner, id)))
      }
      if (id && !runs) {
        const [row] = await db.rows<Schedule>(
          "SELECT * FROM ac_schedules WHERE owner=? AND id=? AND state<>'deleted'",
          owner,
          id,
        )
        if (!row) throw new ApiError(404, 'unknown-schedule')
        if (verb === 'GET' && !action) return sendJson(res, 200, scheduleView(row))
        if (verb === 'GET' && action === 'runs') {
          const list = await db.rows<Run>(
            'SELECT * FROM ac_runs WHERE owner=? AND schedule_id=? ORDER BY created_ms DESC LIMIT 100',
            owner,
            id,
          )
          return sendJson(res, 200, { items: list.map(runView) })
        }
        if (verb === 'POST' && action === 'run') {
          const { at, cron, timezone, ...input } = readPayload<Plan>(row.payload)
          return sendJson(
            res,
            202,
            runView(await this.tasks.enqueue(owner, 'manual:' + id + ':' + token, input, id)),
          )
        }
        if (verb === 'DELETE' && !action)
          return sendJson(res, 200, scheduleView(await this.tasks.change(owner, id, 'delete')))
        if (verb === 'POST' && (action === 'pause' || action === 'resume')) {
          return sendJson(res, 200, scheduleView(await this.tasks.change(owner, id, action)))
        }
      }
      throw new ApiError(405, 'method-not-allowed')
    } catch (err) {
      if (err instanceof ApiError) return sendJson(res, err.status, { error: err.message })
      throw err
    }
  }
}
