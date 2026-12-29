import { dshRpc, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { SandboxHandle } from '../runtime/types.js'
import type { Environments } from './db.js'

export type Active = { handle: SandboxHandle; dshCookie: string }
export function rpc<T>(active: Active, method: string, request: Record<string, unknown>, timeout = 12000) {
  return dshRpc<T>(active.handle, active.dshCookie, method, { request }, timeout)
}

export async function createDshSession(active: Active, boundWorkspace?: string): Promise<string> {
  // AresClaw selects the sandbox. DSH assigns its own ID to the directory inside it.
  const workspaceId = boundWorkspace ?? await ensureWorkspaceBound(active.handle, active.dshCookie)
  const { sessionId } = await rpc<{ sessionId: string }>(active, 'session/create', { workspaceId })
  return sessionId
}

export class TaskBusy extends Error {
  constructor() {
    super('background-task-active')
  }
}

export interface NativePolicy {
  environments: Environments
  enabled(user: string): boolean
  earlyMs: number
  batchSize: number
}

/** Read native scheduling state before quiescing DSH. Only DSH delivers these tasks. */
export async function nextAlarm(active: Active): Promise<number | null> {
  let offset = 0
  let next: number | null = null
  while (true) {
    const page = await rpc<{ items: { scheduledAt?: string | null }[]; total: number }>(active, 'schedule/list', {
      active: true,
      limit: 100,
      offset,
    })
    if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total)) throw new Error('invalid-schedule-page')
    for (const row of page.items) {
      if (!row.scheduledAt) continue
      const time = Date.parse(row.scheduledAt)
      if (!Number.isFinite(time)) throw new Error('invalid-native-schedule')
      next = Math.min(next ?? time, time)
    }
    offset += page.items.length
    if (offset >= page.total) return next
    if (!page.items.length) throw new Error('incomplete-schedule-page')
  }
}

export async function hasNativeWork(active: Active): Promise<boolean> {
  const { items } = await dshRpc<{ items: { running: boolean; sessionId: string; agentAvailable: boolean }[] }>(
    active.handle,
    active.dshCookie,
    'session/list',
    { _request: {} },
    10000,
  )
  if (!Array.isArray(items) || items.some((s) => typeof s.running !== 'boolean'))
    throw new Error('invalid-session-page')
  return items.some((s) => s.running)
}
