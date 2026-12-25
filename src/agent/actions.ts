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
import type { SandboxScope } from './auth.js'
import { ApiError, requireField } from './tasks.js'
import type { Workspaces } from './workspaces.js'

export interface SandboxAccess {
  pool: Pick<AccountSandboxPool, 'use' | 'getStatus' | 'controlSandbox'>
  sandbox(handle: SandboxHandle): Sandbox
  workspaces?: Pick<Workspaces, 'get'>
}
type Route = { scope: SandboxScope; resource: string; id?: string }
type Job = { owner: string; state: 'running' | 'succeeded' | 'failed'; result?: CommandResult; error?: string }
type Input = Record<string, unknown>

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

  private use<T>(account: string, run: (box: Sandbox) => Promise<T>) {
    return this.access.pool.use(account, async ({ handle }) => {
      if (handle.user !== account || handle.provider !== 'cubesandbox' || handle.workDir !== '/workspace/project')
        throw new ApiError(403, 'sandbox-mismatch')
      return run(this.access.sandbox(handle))
    }, true)
  }

  async serve(
    route: Route, owner: string, account: string, method: string, query: URLSearchParams, res: ServerResponse,
    json: () => Promise<Input>, body: () => Promise<Buffer>,
  ) {
    const { resource, id } = route
    const { pool } = this.access
    if (resource === 'files') {
      const list = query.get('list') === '1'
      if (!['GET', 'PUT', 'DELETE'].includes(method)) throw new ApiError(405, 'method-not-allowed')
      requireField(!list || method === 'GET')
      const action = method === 'PUT' ? 'write' : method === 'DELETE' ? 'delete' : list ? 'list' : 'read'
      const path = query.get('path') ?? ''
      checkWorkspacePath(action, path)
      const data = action === 'write' ? await body() : undefined
      const result = await this.use(account, box => workspaceFile(box, action, path, data))
      if (list) return sendJson(res, 200, JSON.parse(result.toString()))
      if (action !== 'read') return sendJson(res, 200, { ok: true })
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': result.length,
        'cache-control': 'no-store', 'content-disposition': 'attachment' })
      res.end(result)
      return
    }
    if (resource === 'commands') {
      if (!id && method === 'POST') return this.command(owner, account, await json(), res)
      if (!id || method !== 'GET') throw new ApiError(405, 'method-not-allowed')
      const job = this.jobs.get(id)
      if (job?.owner !== owner) throw new ApiError(404, 'unknown-command')
      return sendJson(res, 200, { id, state: job.state, ...job.result, error: job.error })
    }
    if (resource === 'wake' && method === 'POST') {
      await this.use(account, async () => {})
    } else if ((resource === 'pause' || resource === 'destroy') && method === 'POST') {
      const input = await json()
      requireField(Object.keys(input).length === 1 && typeof input.sandboxId === 'string' && input.sandboxId)
      await pool.controlSandbox(account, resource, input.sandboxId)
    } else if (resource !== 'status' || method !== 'GET') {
      throw new ApiError(405, 'method-not-allowed')
    }
    const status = pool.getStatus(account)
    if (resource === 'status' && status.state === 'sleeping' && this.access.workspaces) {
      const saved = await this.access.workspaces.get(account)
      if (saved && (saved.ownerSub !== account || saved.workspaceId !== account))
        throw new ApiError(403, 'sandbox-mismatch')
      if (saved?.state === 'paused' && saved.sandboxId)
        return sendJson(res, 200, { id: saved.sandboxId, state: 'paused' })
    }
    sendJson(res, 200, { id: status.id, state: status.state })
  }

  private async command(owner: string, account: string, input: Input, res: ServerResponse) {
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
      this.jobs.set(id, job)
      // Return 202 only once the owner lease is routable. Keep the pin until the process exits.
      void this.use(account, box => {
        claimed.resolve()
        return execute(box)
      }).then(result => {
        job.result = result
        job.state = result.exitCode === 0 ? 'succeeded' : 'failed'
      }, err => {
        claimed.reject(err)
        job.error = err instanceof ApiError ? err.message : 'command-failed'
        job.state = 'failed'
      }).finally(() => setTimeout(() => this.jobs.delete(id), 300_000).unref())
      try {
        await claimed.promise
      } catch (err) {
        this.jobs.delete(id)
        throw err
      }
      return sendJson(res, 202, { id, state: job.state })
    }
    const abort = () => controller.abort()
    if (res.destroyed) return
    res.once('close', abort)
    try {
      if (mode === 'sync') return sendJson(res, 200, await this.use(account, box => execute(box)))
      const send = async (event: CommandEvent) => {
        if (!res.headersSent) res.writeHead(200, {
          'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no',
        })
        if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal: controller.signal })
      }
      const { exitCode } = await this.use(account, box => execute(box, send))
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
