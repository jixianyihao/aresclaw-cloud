import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import type { Sandbox } from 'e2b'
import type { AccountSandboxPool } from '../runtime/pool.js'
import type { SandboxHandle } from '../runtime/types.js'
import {
  checkWorkspacePath, userCommand, workspaceFile, type CommandEvent, type CommandResult,
} from '../runtime/user-actions.js'
import { sendJson } from '../server/portal-api.js'
import { logError } from '../server/log.js'
import { isValidSandboxId } from '../server/sandbox-route.js'
import type { SandboxScope } from './auth.js'
import type { Database } from './db.js'
import { ApiError, requireField } from './tasks.js'
import type { Sandboxes } from './sandboxes.js'
import type { GatewayCache } from '../storage/redis.js'

export interface SandboxAccess {
  pool: Pick<AccountSandboxPool, 'use' | 'getStatus' | 'controlSandbox'> & {
    getSharedStatus?: AccountSandboxPool['getSharedStatus']
  }
  sandbox(handle: SandboxHandle): Sandbox
  sandboxes?: Pick<Sandboxes, 'get'>
  db?: Database
  cache?: GatewayCache
}
type Route = { scope: SandboxScope; resource: string; id?: string }
type Job = { owner: string; state: 'running' | 'succeeded' | 'failed'; result?: CommandResult; error?: string }
type Input = Record<string, unknown>
const jobRetentionSec = 300

export function sandboxRoute(pathname: string): Route | undefined {
  const route = pathname.match(/^\/v1\/agent\/sandbox(?:\/(wake|pause|destroy|files)|\/commands(?:\/([a-f0-9-]{36}))?)?$/)
  if (!route) return
  const resource = route[1] ?? (pathname.endsWith('/sandbox') ? 'status' : 'commands')
  const scope = resource === 'commands' ? 'aresclaw.sandbox.exec' :
    resource === 'files' ? 'aresclaw.sandbox.files' : 'aresclaw.sandbox.lifecycle'
  return { resource, scope, id: route[2] }
}

export class SandboxActions {
  private readonly jobs = new Map<string, Job>()
  constructor(private readonly access: SandboxAccess) {}

  private use<T>(account: string, sandboxId: string, run: (box: Sandbox) => Promise<T>) {
    return this.access.pool.use(account, async ({ handle }) => {
      if (handle.user !== account || (handle.sandboxId ?? handle.user) !== sandboxId ||
          handle.provider !== 'cubesandbox' || handle.workDir !== '/workspace/project')
        throw new ApiError(403, 'sandbox-mismatch')
      return run(this.access.sandbox(handle))
    }, true, sandboxId)
  }

  private async status(account: string, sandboxId: string) {
    const { pool, sandboxes } = this.access
    const saved = await sandboxes?.get(sandboxId)
    if (!saved && sandboxId !== account) throw new ApiError(403, 'sandbox-mismatch')
    if (saved && (saved.ownerSub !== account || saved.sandboxId !== sandboxId))
      throw new ApiError(403, 'sandbox-mismatch')
    if (saved?.cubeSandboxId && (saved.state === 'paused' || saved.state === 'running'))
      return { id: saved.cubeSandboxId, state: saved.state }
    return pool.getSharedStatus ? pool.getSharedStatus(account, sandboxId) : pool.getStatus(sandboxId)
  }

  private async lifecycle(
    resource: string, account: string, method: string, query: URLSearchParams, json: () => Promise<Input>,
  ) {
    const status = resource === 'status'
    if (method !== (status ? 'GET' : 'POST')) throw new ApiError(405, 'method-not-allowed')
    requireField(status ? query.size <= 1 : query.size === 0, 'invalid-query')
    const input = status ? Object.fromEntries(query) : await json()
    requireField(Object.keys(input).every(k => k === 'sandbox_id'), 'unexpected-field')
    const control = resource === 'pause' || resource === 'destroy'
    const sandboxId = input.sandbox_id === undefined && !control ? account : input.sandbox_id
    requireField(typeof sandboxId === 'string' && isValidSandboxId(sandboxId), 'invalid-sandbox')
    if (control) {
      // Pin the current instance for the transition without returning provider IDs to clients.
      const current = await this.status(account, sandboxId)
      if (!current.id) throw new ApiError(409, 'sandbox-not-active')
      await this.access.pool.controlSandbox(account, resource, current.id, sandboxId)
    } else if (!status) {
      await this.use(account, sandboxId, async () => {})
    }
    const { state } = await this.status(account, sandboxId)
    return { sandbox_id: sandboxId, state }
  }

  private async saveJob(id: string, account: string, job: Job, timeoutMs = 0): Promise<void> {
    const { cache, db } = this.access
    if (!cache && !db) return // Standalone mode keeps jobs in this process.
    const ttlSec = Math.ceil(timeoutMs / 1000) + jobRetentionSec
    const cached = await cache?.setString('cmd:' + id, JSON.stringify(job), ttlSec).catch(() => false)
    if (db) {
      const expires = Date.now() + ttlSec * 1000
      const stored = await db.rows(
        `INSERT INTO ac_sandbox_jobs(job_id,owner,account,state,result_json,error,expires_ms)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(job_id) DO UPDATE SET state=excluded.state,result_json=excluded.result_json,
           error=excluded.error,expires_ms=excluded.expires_ms`,
        id,
        job.owner,
        account,
        job.state,
        job.result ? JSON.stringify(job.result) : null,
        job.error ?? null,
        expires,
      ).then(() => true, () => false)
      if (stored) return
    }
    if (!cached) throw new ApiError(503, 'command-store-unavailable')
  }

  private async loadJob(id: string): Promise<Job | undefined> {
    const local = this.jobs.get(id)
    if (local) return local
    let cached: Job | undefined
    const raw = await this.access.cache?.getString('cmd:' + id).catch(() => null)
    if (raw) {
      try { cached = JSON.parse(raw) as Job } catch { /* Fall back to the database. */ }
      // A failed cache update may leave 'running' behind after the DB recorded completion.
      if (cached && cached.state !== 'running') return cached
    }
    if (this.access.db) {
      const [row] = await this.access.db.rows<{
        owner: string; state: Job['state']; result_json: string | null; error: string | null
      }>('SELECT owner,state,result_json,error FROM ac_sandbox_jobs WHERE job_id=? AND expires_ms>db_now_ms()', id)
        .catch(() => {
          if (!cached) throw new ApiError(503, 'command-store-unavailable')
          return []
        })
      if (row) {
        return {
          owner: row.owner,
          state: row.state,
          ...(row.result_json ? { result: JSON.parse(row.result_json) as CommandResult } : {}),
          ...(row.error ? { error: row.error } : {}),
        }
      }
    }
    return cached
  }

  private async deleteJob(id: string): Promise<void> {
    this.jobs.delete(id)
    if (this.access.cache) await this.access.cache.delKey('cmd:' + id)
    if (this.access.db) await this.access.db.rows('DELETE FROM ac_sandbox_jobs WHERE job_id=?', id).catch(() => {})
  }

  async serve(
    route: Route, owner: string, account: string, method: string, query: URLSearchParams, res: ServerResponse,
    json: () => Promise<Input>, body: () => Promise<Buffer>,
  ) {
    const { resource, id } = route
    if (resource !== 'files' && resource !== 'commands')
      return sendJson(res, 200, await this.lifecycle(resource, account, method, query, json))
    const allowed = resource === 'files' ? ['path', 'list', 'sandbox_id'] : id ? [] : ['sandbox_id']
    for (const key of query.keys()) {
      requireField(allowed.includes(key) && query.getAll(key).length === 1, 'invalid-query')
    }
    const sandboxId = query.get('sandbox_id') ?? account
    requireField(isValidSandboxId(sandboxId), 'invalid-sandbox')
    if (resource === 'files') {
      const list = query.get('list') === '1'
      if (!['GET', 'PUT', 'DELETE'].includes(method)) throw new ApiError(405, 'method-not-allowed')
      requireField(!list || method === 'GET')
      const action = method === 'PUT' ? 'write' : method === 'DELETE' ? 'delete' : list ? 'list' : 'read'
      const path = query.get('path') ?? ''
      checkWorkspacePath(action, path)
      const data = action === 'write' ? await body() : undefined
      const result = await this.use(account, sandboxId, box => workspaceFile(box, action, path, data))
      if (list) return sendJson(res, 200, JSON.parse(result.toString()))
      if (action !== 'read') return sendJson(res, 200, { ok: true })
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': result.length,
        'cache-control': 'no-store', 'content-disposition': 'attachment' })
      res.end(result)
      return
    }
    if (!id && method === 'POST') return this.command(owner, account, sandboxId, await json(), res)
    if (!id || method !== 'GET') throw new ApiError(405, 'method-not-allowed')
    const job = await this.loadJob(id)
    if (job?.owner !== owner) throw new ApiError(404, 'unknown-command')
    return sendJson(res, 200, { id, state: job.state, ...job.result, error: job.error })
  }

  private async command(owner: string, account: string, sandboxId: string, input: Input, res: ServerResponse) {
    const { command, mode = 'sync', timeoutMs = 30_000 } = input
    // Accept a caller's user field for compatibility. The guest identity is always 'user'.
    requireField(Object.keys(input).every(k => ['command', 'mode', 'timeoutMs', 'user'].includes(k)))
    requireField(typeof command === 'string' && command.trim() && !command.includes('\0') &&
      Buffer.byteLength(command) <= 32_768, 'invalid-command')
    requireField(typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) &&
      timeoutMs >= 1000 && timeoutMs <= 900_000, 'invalid-timeout')
    requireField(mode === 'sync' || mode === 'background' || mode === 'stream')
    const controller = new AbortController()
    const execute = (box: Sandbox, stream?: (e: CommandEvent) => Promise<void>) =>
      userCommand(box, command, timeoutMs, controller.signal, stream)
    if (mode === 'background') {
      if (this.jobs.size >= 64 || [...this.jobs.values()].filter(job => job.owner === owner).length >= 8)
        throw new ApiError(429, 'command-limit')
      const id = randomUUID()
      const job: Job = { owner, state: 'running' }
      const claimed = Promise.withResolvers<void>()
      let started = false
      this.jobs.set(id, job)
      // Return 202 only once the sandbox is active and the job is visible across replicas.
      void this.use(account, sandboxId, async box => {
        await this.saveJob(id, account, job, timeoutMs)
        started = true
        claimed.resolve()
        return execute(box)
      }).then(result => {
        job.result = result
        job.state = result.exitCode === 0 ? 'succeeded' : 'failed'
      }, err => {
        if (!started) return claimed.reject(err)
        job.error = err instanceof ApiError ? err.message : 'command-failed'
        job.state = 'failed'
      }).then(async () => {
        if (!started) return
        await this.saveJob(id, account, job).catch((err) => logError('COMMAND_RESULT_STORE_FAILED', { jobId: id }, err))
        setTimeout(() => { void this.deleteJob(id) }, jobRetentionSec * 1000).unref()
      })
      try {
        await claimed.promise
      } catch (err) {
        await this.deleteJob(id)
        throw err
      }
      return sendJson(res, 202, { id, state: job.state })
    }
    const abort = () => controller.abort()
    if (res.destroyed) return
    res.once('close', abort)
    try {
      if (mode === 'sync') return sendJson(res, 200, await this.use(account, sandboxId, box => execute(box)))
      const send = async (event: CommandEvent) => {
        if (!res.headersSent) res.writeHead(200, {
          'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no',
        })
        if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal: controller.signal })
      }
      const { exitCode } = await this.use(account, sandboxId, box => execute(box, send))
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'exit', exitCode }) + '\n')
    } catch (err) {
      if (res.destroyed) return
      if (!res.headersSent) throw err
      const error = err instanceof ApiError ? err.message : 'command-failed'
      res.end(JSON.stringify({ type: 'error', error }) + '\n')
    } finally {
      res.off('close', abort)
    }
  }
}
