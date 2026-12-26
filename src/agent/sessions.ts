import { dshRpc, DshRpcFailure } from '../proxy/dsh-client.js'
import type { AccountSandboxPool } from '../runtime/pool.js'
import { validUsername as isValidWorkspaceId } from '../auth/accounts.js'
import { createDshSession, rpc, type Active } from './native.js'
import { ApiError, requireField, type Tasks } from './tasks.js'

export type SessionPool = Pick<AccountSandboxPool, 'use' | 'sync'>
export type RouteOwner = (account: string, workspaceId?: string, body?: Record<string, unknown>) => Promise<boolean>
type SessionContext = { pool?: SessionPool; account: string; owner: string; tasks: Tasks; routeOwner?: RouteOwner }
type SessionRef = { workspace_id: string; session_id: string }
type DshSummary = {
  sessionId: string
  updatedAt: number
  running: boolean
  agentAvailable: boolean
  blank: boolean
  projections?: { values?: { title?: string } }
}
type History = {
  cursor: number
  hasMore: boolean
  records: { type: 'event'; event: { seq: number } }[]
}
type Page = { beforeSeq?: number; throughSeq?: number; maxMessages?: number }

async function listSessions(active: Active, workspaceId: string) {
  const { items } = await dshRpc<{ items: DshSummary[] }>(
    active.handle, active.dshCookie, 'session/list', { _request: {} },
  )
  return {
    workspace_id: workspaceId,
    items: items.map(s => ({
      workspace_id: workspaceId, session_id: s.sessionId, title: s.projections?.values?.title,
      updated_at: s.updatedAt, running: s.running, agent_available: s.agentAvailable, blank: s.blank,
    })),
  }
}

function pageOptions(query: URLSearchParams): Page {
  function integer(key: string, min: number) {
    const raw = query.get(key)
    if (raw === null) return undefined
    const n = Number(raw)
    requireField(/^-?\d+$/.test(raw) && Number.isSafeInteger(n) && n >= min, 'invalid-' + key)
    return n
  }
  return {
    beforeSeq: integer('before_seq', 0),
    throughSeq: integer('through_seq', -1),
    maxMessages: integer('max_messages', 1),
  }
}

async function history(active: Active, ref: SessionRef, page: Page) {
  const { cursor, records, hasMore } = await rpc<History>(active, 'session/events', {
    address: { kind: 'session', sessionId: ref.session_id }, ...page,
  })
  // DSH returns chronological records. The oldest event is the exclusive boundary for the next page.
  if (hasMore && !records.length) throw new ApiError(502, 'invalid-history-page')
  return { ...ref, cursor, records, has_more: hasMore, next_before_seq: hasMore ? records[0]!.event.seq : null }
}

function sessionRoute(method: string, url: URL) {
  const path = url.pathname.match(
    /^\/v1\/agent\/sessions(?:\/((?:[\w.:-]|%3[Aa]){1,128})(?:\/(messages|restore|artifacts(?:\/[0-9a-f-]{36})?))?)?$/,
  )
  if (!path) throw new ApiError(404, 'unknown-endpoint')
  const sessionId = path[1] && decodeURIComponent(path[1])
  const [action, artifactId] = path[2]?.split('/') ?? []
  const create = !sessionId && method === 'POST'
  const restore = action === 'restore'
  const post = create || restore
  if (method !== (post ? 'POST' : 'GET')) throw new ApiError(405, 'method-not-allowed')

  const query = url.searchParams
  const allowed = action === 'messages' ? ['workspace_id', 'before_seq', 'through_seq', 'max_messages'] : ['workspace_id']
  for (const key of query.keys()) {
    requireField(!post && allowed.includes(key) && query.getAll(key).length === 1, 'invalid-query')
  }
  return { sessionId, action, artifactId, create, restore, post, page: pageOptions(query) }
}

export async function sessionRequest(
  { pool, account, owner, tasks, routeOwner }: SessionContext, method: string, url: URL, readBody: () => Promise<Record<string, unknown>>,
) {
  const { sessionId, action, artifactId, create, restore, post, page } = sessionRoute(method, url)
  const input = post ? await readBody() : Object.fromEntries(url.searchParams)
  if (post) requireField(Object.keys(input).every(k => k === 'workspace_id'), 'unexpected-field')
  const workspaceId = input.workspace_id === undefined ? account : input.workspace_id
  requireField(typeof workspaceId === 'string' && isValidWorkspaceId(workspaceId), 'invalid-workspace')

  // Completed runs and their files outlive the sandbox. Never wake it to read an artifact.
  if (action === 'artifacts' && sessionId) {
    const ref = { workspace_id: workspaceId, session_id: sessionId }
    const items = await tasks.sessionArtifacts(owner, account, ref)
    if (!artifactId) return { status: 200, result: { ...ref, items } }
    if (!items.some(item => item.id === artifactId)) throw new ApiError(404, 'unknown-artifact')
    return { downloadId: artifactId }
  }
  if (await routeOwner?.(account, workspaceId, post ? input : undefined)) return
  if (!pool) throw new ApiError(404, 'sessions-unavailable')
  try {
    // use() checks ownership and restores this workspace before any DSH call.
    const result = await pool.use(account, async active => {
      if (create) {
        const id = await createDshSession(active)
        await pool.sync(account, 'manual', workspaceId)
        return { workspace_id: workspaceId, session_id: id }
      }
      if (!sessionId) return listSessions(active, workspaceId)
      const ref = { workspace_id: workspaceId, session_id: sessionId }
      if (action === 'messages') return history(active, ref, page)
      const state = await rpc<{ cursor: number }>(active, 'session/state', { sessionId })
      if (!restore) return { ...ref, state }
      // Resume by ID, never create a replacement or replay a previous prompt.
      return { ...ref, state, history: await history(active, ref, { throughSeq: state.cursor }) }
    }, true, workspaceId)
    return { status: create ? 201 : 200, result }
  } catch (err) {
    if (!(err instanceof DshRpcFailure)) throw err
    if (err.code === 'session/not-found') throw new ApiError(404, 'session-not-found')
    if (err.code === 'gateway/bad-request') throw new ApiError(400, 'invalid-session-request')
    throw new ApiError(502, 'session-rpc-failed')
  }
}
