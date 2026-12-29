import { dshRpc, DshRpcFailure, DshSessionExpired, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { AccountSandboxPool } from '../runtime/pool.js'
import { isValidSandboxId } from '../server/sandbox-route.js'
import { createDshSession, rpc, type Active } from './native.js'
import { ApiError, requireField, type Tasks } from './tasks.js'

export type SessionPool = Pick<AccountSandboxPool, 'use' | 'sync' | 'assertOwnedSandbox'>
type SessionContext = { pool?: SessionPool; account: string; owner: string; tasks: Tasks; ticket?: string }
type SessionRef = { sandbox_id: string; session_id: string }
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

async function listSessions(active: Active, sandboxId: string) {
  const { items } = await dshRpc<{ items: DshSummary[] }>(
    active.handle, active.dshCookie, 'session/list', { _request: {} },
  )
  return {
    sandbox_id: sandboxId,
    items: items.map(s => ({
      sandbox_id: sandboxId, session_id: s.sessionId, title: s.projections?.values?.title,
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
  const allowed = action === 'messages' ? ['sandbox_id', 'before_seq', 'through_seq', 'max_messages'] : ['sandbox_id']
  for (const key of query.keys()) {
    requireField(!post && allowed.includes(key) && query.getAll(key).length === 1, 'invalid-query')
  }
  return { sessionId, action, artifactId, create, restore, post, page: pageOptions(query) }
}

async function createSession(ctx: SessionContext, pool: SessionPool, sandboxId: string): Promise<SessionRef> {
  const { tasks: { db }, owner, account, ticket } = ctx
  const unconfirmed = () => new ApiError(409, 'session-create-unconfirmed')
  let preparing: number | undefined
  let id: string | undefined
  if (ticket) {
    await pool.assertOwnedSandbox(account, sandboxId)
    // A dispatched create without a session ID is never safe to repeat.
    const [claim] = await db.rows(`INSERT INTO ac_session_creates(owner,ticket,sandbox_id,preparing_until_ms)
      VALUES(?,?,?,db_now_ms()+420000) ON CONFLICT(owner,ticket) DO UPDATE
      SET preparing_until_ms=excluded.preparing_until_ms WHERE ac_session_creates.sandbox_id=excluded.sandbox_id
        AND ac_session_creates.preparing_until_ms<=db_now_ms() AND ac_session_creates.session_id IS NULL
      RETURNING preparing_until_ms`, owner, ticket, sandboxId)
    if (claim) preparing = Number(claim.preparing_until_ms)
    else {
      const [prior] = await db.rows(`SELECT sandbox_id,session_id,synced,preparing_until_ms>db_now_ms() AS syncing
        FROM ac_session_creates WHERE owner=? AND ticket=?`, owner, ticket)
      if (prior && prior.sandbox_id !== sandboxId) throw new ApiError(409, 'idempotency-key-conflict')
      if (!prior?.session_id || prior.syncing) throw unconfirmed()
      id = String(prior.session_id)
      if (prior.synced) return { sandbox_id: sandboxId, session_id: id }
    }
  }
  return pool.use(account, async active => {
    if (id) await rpc(active, 'session/state', { sessionId: id })
    else {
      const workspaceId = await ensureWorkspaceBound(active.handle, active.dshCookie)
      if (ticket && preparing) {
        const claimed = await db.rows(`UPDATE ac_session_creates SET preparing_until_ms=NULL
          WHERE owner=? AND ticket=? AND preparing_until_ms=? AND session_id IS NULL RETURNING owner`, owner, ticket, preparing)
        if (!claimed.length) throw unconfirmed()
        preparing = undefined
      }
      try {
        id = await createDshSession(active, workspaceId)
      } catch (error) {
        // An attach failure or a lost response may follow creation. Keep those claims.
        const refused = error instanceof DshSessionExpired ||
          (error instanceof DshRpcFailure && error.code === 'workspace/not-found')
        if (ticket && refused) await db.rows(
          'DELETE FROM ac_session_creates WHERE owner=? AND ticket=? AND session_id IS NULL', owner, ticket,
        )
        throw error
      }
    }
    if (ticket) {
      // Persist the created ID and claim its checkpoint together. A retry can only sync that same ID.
      const [claim] = await db.rows(`UPDATE ac_session_creates SET session_id=?,preparing_until_ms=db_now_ms()+420000
        WHERE owner=? AND ticket=? AND NOT synced AND (session_id IS NULL OR session_id=?)
          AND (preparing_until_ms IS NULL OR preparing_until_ms<=db_now_ms()) RETURNING preparing_until_ms`,
        id, owner, ticket, id)
      if (!claim) throw unconfirmed()
      preparing = Number(claim.preparing_until_ms)
    }
    await pool.sync(account, 'manual', sandboxId)
    if (ticket && preparing) {
      const saved = await db.rows(`UPDATE ac_session_creates SET synced=TRUE,preparing_until_ms=NULL
        WHERE owner=? AND ticket=? AND preparing_until_ms=? AND session_id=? RETURNING owner`, owner, ticket, preparing, id)
      if (!saved.length) throw unconfirmed()
    }
    return { sandbox_id: sandboxId, session_id: id }
  }, true, sandboxId).catch(async error => {
    if (ticket && preparing) {
      if (id) await db.rows(`UPDATE ac_session_creates SET preparing_until_ms=NULL
        WHERE owner=? AND ticket=? AND preparing_until_ms=? AND session_id=?`, owner, ticket, preparing, id)
      else await db.rows(`DELETE FROM ac_session_creates
        WHERE owner=? AND ticket=? AND preparing_until_ms=? AND session_id IS NULL`, owner, ticket, preparing)
    }
    throw error
  })
}

export async function sessionRequest(
  ctx: SessionContext, method: string, url: URL, readBody: () => Promise<Record<string, unknown>>,
) {
  const { pool, account, owner, tasks } = ctx
  const { sessionId, action, artifactId, create, restore, post, page } = sessionRoute(method, url)
  const input = post ? await readBody() : Object.fromEntries(url.searchParams)
  if (post) requireField(Object.keys(input).every(k => k === 'sandbox_id'), 'unexpected-field')
  const sandboxId = input.sandbox_id === undefined ? account : input.sandbox_id
  requireField(typeof sandboxId === 'string' && isValidSandboxId(sandboxId), 'invalid-sandbox')

  // Completed runs and their files outlive the sandbox. Never wake it to read an artifact.
  if (action === 'artifacts' && sessionId) {
    const ref = { sandbox_id: sandboxId, session_id: sessionId }
    const items = await tasks.sessionArtifacts(owner, account, ref)
    if (!artifactId) return { status: 200, result: { ...ref, items } }
    if (!items.some(item => item.id === artifactId)) throw new ApiError(404, 'unknown-artifact')
    return { downloadId: artifactId }
  }
  if (!pool) throw new ApiError(404, 'sessions-unavailable')
  try {
    if (create) return { status: 201, result: await createSession(ctx, pool, sandboxId) }
    // use() checks ownership and restores this sandbox before any DSH call.
    const result = await pool.use(account, async active => {
      if (!sessionId) return listSessions(active, sandboxId)
      const ref = { sandbox_id: sandboxId, session_id: sessionId }
      if (action === 'messages') return history(active, ref, page)
      const state = await rpc<{ cursor: number }>(active, 'session/state', { sessionId })
      if (!restore) return { ...ref, state }
      // Resume by ID, never create a replacement or replay a previous prompt.
      return { ...ref, state, history: await history(active, ref, { throughSeq: state.cursor }) }
    }, true, sandboxId)
    return { status: 200, result }
  } catch (err) {
    if (!(err instanceof DshRpcFailure)) throw err
    if (err.code === 'session/not-found') throw new ApiError(404, 'session-not-found')
    if (err.code === 'gateway/bad-request') throw new ApiError(400, 'invalid-session-request')
    throw new ApiError(502, 'session-rpc-failed')
  }
}
