import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionStore, UserSession } from '../auth/sessions.js'
import { InvalidBusinessTemplate } from '../agent/templates.js'
import type { AccountSandboxPool, SandboxSummaryView } from '../runtime/pool.js'
import { readJsonBody, sendJson } from './http-util.js'
import { isValidSandboxId, sandboxEntryUrl } from './sandbox-route.js'

export { readJsonBody, sendJson } from './http-util.js'

export interface PortalApiDeps {
  pool: AccountSandboxPool
  sessions: SessionStore
  session?: UserSession
  sandboxId?: string
}

function portalSandbox(item: SandboxSummaryView, user: string) {
  const { sandboxId, ...summary } = item
  return {
    sandbox_id: sandboxId,
    ...summary,
    entryUrl: sandboxEntryUrl(sandboxId, user),
  }
}

export async function handlePortalApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  user: string,
  deps: PortalApiDeps,
): Promise<boolean> {
  const { pathname, searchParams } = url
  const method = req.method || 'GET'
  const sandboxId = deps.sandboxId ?? user

  if (pathname === '/_ac/api/profiles' && method === 'GET') {
    const profiles = (await deps.pool.listProfiles()).map((p) => ({
      code: p.code,
      name: p.name,
      poolLabel: p.poolLabel,
      allowSkillInstall: p.allowSkillInstall,
      profilePersist: p.profilePersist,
      workspaceBackup: p.workspaceBackup,
      sessionPersist: p.sessionPersist,
      artifactsEnabled: p.artifactsEnabled,
      defaultIdlePolicy: p.defaultIdlePolicy,
      defaultCpuMcpu: p.defaultCpuMcpu,
      defaultMemMb: p.defaultMemMb,
    }))
    sendJson(res, 200, { profiles })
    return true
  }

  if (pathname === '/_ac/api/account/summary' && method === 'GET') {
    const summary = typeof deps.pool.getUserGovernanceSummary === 'function'
      ? await deps.pool.getUserGovernanceSummary(user)
      : null
    if (!summary) {
      sendJson(res, 404, { error: 'governance-disabled' })
      return true
    }
    sendJson(res, 200, summary)
    return true
  }

  if (pathname === '/_ac/api/sandboxes' && method === 'GET') {
    const sandboxes = await deps.pool.listSandboxes(user)
    sendJson(res, 200, { sandboxes: sandboxes.map(item => portalSandbox(item, user)) })
    return true
  }

  if (pathname === '/_ac/api/sandboxes' && method === 'POST') {
    try {
      const body = await readJsonBody(req)
      if (Object.keys(body).some(key => key !== 'name' && key !== 'profileCode')) {
        sendJson(res, 400, { error: 'invalid-sandbox-request' })
        return true
      }
      const name = typeof body.name === 'string' ? body.name : ''
      const profileCode = typeof body.profileCode === 'string' && body.profileCode.trim()
        ? body.profileCode.trim()
        : 'standard'
      const created = await deps.pool.createSandbox(user, name, profileCode)
      sendJson(res, 201, portalSandbox(created, user))
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) return sendJson(res, code, { error: err.message }), true
      if (err instanceof InvalidBusinessTemplate) {
        return sendJson(res, 400, { error: 'invalid-profile' }), true
      }
      throw err
    }
    return true
  }

  const deleteMatch = /^\/_ac\/api\/sandboxes\/([^/]+)$/.exec(pathname)
  if (deleteMatch && method === 'DELETE') {
    const targetId = decodeURIComponent(deleteMatch[1]!)
    if (!isValidSandboxId(targetId) || (searchParams.has('sandbox_id') && targetId !== sandboxId)) {
      sendJson(res, 400, { error: 'invalid-sandbox-id' })
      return true
    }
    try {
      await deps.pool.deleteSandbox(user, targetId)
      sendJson(res, 200, { ok: true, sandbox_id: targetId })
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) return sendJson(res, code, { error: err.message }), true
      throw err
    }
    return true
  }

  if (pathname === '/_ac/api/activity' && method === 'POST') {
    deps.sessions.touch(user)
    deps.pool.recordActivity?.(sandboxId)
    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
    return true
  }

  if ((pathname === '/_ac/api/overview' || pathname === '/_ac/api/state') && method === 'GET') {
    const sessionState = deps.sessions.getUserState(user)
    const { id: _instance, ...sandbox } = await deps.pool.getSharedStatus(user, sandboxId)
    sendJson(res, 200, {
      user,
      sandbox_id: sandboxId,
      activeSessions: sessionState.activeCount,
      sandbox,
      events: deps.pool.getEvents(sandboxId),
    })
    return true
  }

  if (pathname === '/_ac/api/wake' && method === 'POST') {
    deps.sessions.touch(user)
    deps.pool.recordActivity?.(sandboxId)
    const grant = deps.session ? deps.sessions.dshGrant(deps.session) : undefined
    try {
      await deps.pool.wake(user, grant, sandboxId)
    } catch (err) {
      if (!(err instanceof InvalidBusinessTemplate)) throw err
      sendJson(res, 409, { error: 'profile-unavailable' })
      return true
    }
    sendJson(res, 200, {
      state: 'running',
      sandbox_id: sandboxId,
      redirect: sandboxEntryUrl(sandboxId, user),
    })
    return true
  }

  if (pathname === '/_ac/api/sync' && method === 'POST') {
    deps.sessions.touch(user)
    const grant = deps.session ? deps.sessions.dshGrant(deps.session) : undefined
    const summary = await deps.pool.sync(user, 'manual', sandboxId, grant)
    const skippedLargeFiles = summary?.skippedLargeFiles ?? deps.pool.getStatus?.(sandboxId)?.skippedLargeFiles ?? 0
    sendJson(res, 200, {
      backupEnabled: summary?.backupEnabled ?? false,
      sessionsExcluded: summary?.sessionsExcluded,
      reused: summary?.reused ?? false,
      snapshotId: summary?.snapshotId ?? null,
      updatedAt: summary?.syncedAt ?? null,
      skippedLargeFiles,
    })
    return true
  }

  if (pathname === '/_ac/api/sleep' && method === 'POST') {
    const summary = await deps.pool.sleep(user, 'sleep', undefined, sandboxId)
    sendJson(res, 200, {
      state: deps.pool.getStatus(sandboxId).state,
      snapshotId: summary?.snapshotId ?? null,
      updatedAt: summary?.syncedAt ?? null,
    })
    return true
  }

  return false
}
