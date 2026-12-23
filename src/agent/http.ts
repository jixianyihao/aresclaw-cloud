import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendJson } from '../server/portal-api.js'
import type { Clients } from './auth.js'
import {
  ApiError,
  parseInput,
  requireField,
  runView,
  scheduleView,
  type Tasks,
  type Run,
  type Plan,
  type Schedule,
} from './tasks.js'
import { MAX_FILE, type Files } from './files.js'

async function body(req: IncomingMessage, max: number) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > max) throw new ApiError(413, 'too-large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
async function json(req: IncomingMessage) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    throw new ApiError(415, 'expected-json')
  const data = await body(req, 128 * 1024)
  try {
    const value: unknown = JSON.parse(data.toString('utf8'))
    requireField(value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
  } catch {
    throw new ApiError(400, 'invalid-json')
  }
}

export class AgentApi {
  constructor(
    readonly clients: Clients,
    readonly tasks: Tasks,
    readonly files: Files,
  ) {}

  async serve(req: IncomingMessage, res: ServerResponse, url: URL) {
    try {
      const owner = await this.clients.authenticate(req.headers.authorization)
      const { pathname } = url
      const verb = req.method
      const token = req.headers['idempotency-key'] ?? randomUUID()
      requireField(typeof token === 'string' && /^[\w.:-]{1,128}$/.test(token), 'invalid-idempotency-key')
      const ticket = 'request:' + token
      const { db } = this.tasks
      if (pathname === '/v1/artifacts' && verb === 'POST') {
        const name = url.searchParams.get('name')
        requireField(name)
        return sendJson(res, 201, await this.files.save(owner, name, await body(req, MAX_FILE)))
      }
      const artifact = pathname.match(/^\/v1\/artifacts\/([0-9a-f-]{36})$/)
      if (artifact && verb === 'GET') {
        const { entry, data } = await this.files.read(owner, artifact[1]!)
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': data.length,
          'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(entry.name),
        })
        res.end(data)
        return
      }
      const path = pathname.match(
        /^\/v1\/agent\/(runs|schedules)(?:\/([0-9a-f-]{36})(?:\/(cancel|pause|resume|run|runs))?)?$/,
      )
      if (!path) throw new ApiError(404, 'unknown-endpoint')
      const [, resource, id, action] = path
      const runs = resource === 'runs'
      if (!id && verb === 'POST') {
        const input = parseInput(await json(req), !!this.clients.account(owner), !runs)
        if (runs) return sendJson(res, 202, runView(await this.tasks.enqueue(owner, ticket, input)))
        return sendJson(res, 201, scheduleView(await this.tasks.plan(owner, ticket, input as Plan)))
      }
      if (!id && verb === 'GET') {
        const items = runs
          ? (
              await db.rows<Run>('SELECT * FROM ac_runs WHERE owner=? ORDER BY created_ms DESC LIMIT 100', owner)
            ).map(runView)
          : (
              await db.rows<Schedule>(
                "SELECT * FROM ac_schedules WHERE owner=? AND state<>'deleted' ORDER BY created_ms DESC LIMIT 100",
                owner,
              )
            ).map(scheduleView)
        return sendJson(res, 200, { items })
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
          const { at, cron, timezone, ...input } = JSON.parse(row.payload) as Plan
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
