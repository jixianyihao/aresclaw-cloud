import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionStore } from '../auth/sessions.js'
import type { WebGrant } from '../auth/web-oauth.js'
import { extractFileFromTarZst, normalizeArchivePath } from '../storage/archive.js'
import type { StorageBackend, UserIndex, UserManifest } from '../storage/types.js'
import { isEmptyWorkspace } from '../storage/user-state.js'
import { userManifestKey, type AccountSandboxPool } from '../runtime/pool.js'
import { handleWorkspacePolicy } from './workspace-policy.js'
import { isValidWorkspaceId, workspaceEntryUrl } from './workspace-route.js'

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

export interface PortalApiDeps {
  pool: AccountSandboxPool
  storage: StorageBackend
  sessions: SessionStore
  oauth?: WebGrant
  webAssets?: boolean
  workspaceId?: string
  publicOrigin?: string
  workspaceDomain?: string
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw Object.assign(new Error('expected-json'), { statusCode: 415 })
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.byteLength
    if (size > maxBytes) throw Object.assign(new Error('too-large'), { statusCode: 413 })
    chunks.push(buf)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid-json'), { statusCode: 400 })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('invalid-json'), { statusCode: 400 })
  }
  return parsed as Record<string, unknown>
}

async function loadUserIndex(
  storage: StorageBackend,
  user: string,
  workspaceId = user,
): Promise<{ manifest: UserManifest | null; index: UserIndex | null }> {
  const manifest = await storage.getJson<UserManifest>(userManifestKey(user, workspaceId))
  if (!manifest || manifest.user !== user) return { manifest: null, index: null }
  const index = await storage.getJson<UserIndex>(manifest.indexBlob.key)
  return { manifest, index }
}

function sessionSummaries(index: UserIndex | null) {
  return (index?.sessions ?? []).map((s) => ({
    sessionId: s.sessionId,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: s.messageCount,
    preview: s.preview,
  }))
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
  const wsId = deps.workspaceId ?? user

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
      restoreMode: p.restoreMode,
      defaultIdlePolicy: p.defaultIdlePolicy,
      userPolicyMutable: p.userPolicyMutable,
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

  if (pathname === '/_ac/api/workspaces' && method === 'GET') {
    const items = (await deps.pool.listWorkspaces(user)).map((w) => ({
      ...w,
      entryUrl: workspaceEntryUrl(w.workspaceId, user, deps.publicOrigin, deps.workspaceDomain),
    }))
    sendJson(res, 200, { workspaces: items })
    return true
  }

  if (pathname === '/_ac/api/workspaces' && method === 'POST') {
    try {
      const body = await readJsonBody(req)
      const name = typeof body.name === 'string' ? body.name : ''
      const profileCode = typeof body.profileCode === 'string' && body.profileCode.trim()
        ? body.profileCode.trim()
        : 'standard'
      const created = await deps.pool.createWorkspace(user, name, profileCode)
      sendJson(res, 201, {
        ...created,
        entryUrl: workspaceEntryUrl(created.workspaceId, user, deps.publicOrigin, deps.workspaceDomain),
      })
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) return sendJson(res, code, { error: err.message }), true
      if (err instanceof Error && /Business template/.test(err.message)) {
        return sendJson(res, 400, { error: 'invalid-profile' }), true
      }
      throw err
    }
    return true
  }

  const wsDeleteMatch = /^\/_ac\/api\/workspaces\/([^/]+)$/.exec(pathname)
  if (wsDeleteMatch && method === 'DELETE') {
    const targetId = decodeURIComponent(wsDeleteMatch[1]!)
    if (!isValidWorkspaceId(targetId)) {
      sendJson(res, 400, { error: 'invalid-workspace-id' })
      return true
    }
    try {
      await deps.pool.deleteWorkspace(user, targetId)
      sendJson(res, 200, { ok: true, workspaceId: targetId })
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) return sendJson(res, code, { error: err.message }), true
      throw err
    }
    return true
  }

  if (pathname === '/_ac/api/workspace/policy') {
    const { status, body } = await handleWorkspacePolicy(req, user, deps.pool, wsId)
    if (status === 405) res.setHeader('Allow', 'GET, POST')
    sendJson(res, status, body)
    return true
  }

  if (pathname === '/_ac/api/activity' && method === 'POST') {
    deps.sessions.touch(user)
    deps.pool.recordActivity?.(wsId)
    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
    return true
  }

  const overview = pathname === '/_ac/api/overview'
  if ((overview || pathname === '/_ac/api/state') && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user, wsId)
    const sessionState = deps.sessions.getUserState(user)
    sendJson(res, 200, {
      user,
      workspaceId: wsId,
      activeSessions: sessionState.activeCount,
      sandbox: await deps.pool.portalStatus(user, manifest, wsId),
      manifest: manifest
        ? {
            revision: manifest.revision,
            updatedAt: manifest.updatedAt,
            reason: manifest.reason,
            fileCount: index?.files.length ?? 0,
            sessionCount: index?.sessions.length ?? 0,
            workspaceBytes: manifest.workspaceBlob.bytes,
            dshStateBytes: (manifest.sessionBlobs ?? []).reduce((total, blob) => total + blob.bytes, manifest.dshStateBlob.bytes),
          }
        : null,
      events: deps.pool.getEvents(wsId),
      ...(overview && deps.webAssets ? { webAssets: true } : {}),
      ...(overview ? { sessions: sessionSummaries(index), files: index?.files ?? [] } : {}),
    })
    return true
  }

  if (pathname === '/_ac/api/sessions' && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user, wsId)
    const list = sessionSummaries(index)
    sendJson(res, 200, {
      revision: manifest?.revision ?? 0,
      updatedAt: manifest?.updatedAt ?? null,
      sessions: list,
    })
    return true
  }

  if (pathname.startsWith('/_ac/api/sessions/') && method === 'GET') {
    const sessionId = decodeURIComponent(pathname.slice('/_ac/api/sessions/'.length))
    if (!sessionId || sessionId.includes('/')) {
      sendJson(res, 400, { error: 'invalid-session-id' })
      return true
    }
    const { index } = await loadUserIndex(deps.storage, user, wsId)
    const found = index?.sessions.find((s) => s.sessionId === sessionId)
    if (!found) {
      sendJson(res, 404, { error: 'session-not-found' })
      return true
    }
    sendJson(res, 200, { session: found })
    return true
  }

  if (pathname === '/_ac/api/files' && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user, wsId)
    sendJson(res, 200, {
      revision: manifest?.revision ?? 0,
      updatedAt: manifest?.updatedAt ?? null,
      files: index?.files ?? [],
    })
    return true
  }

  if (pathname === '/_ac/api/files/download' && method === 'GET') {
    const rawPath = searchParams.get('path') ?? ''
    let relPath: string
    try {
      relPath = normalizeArchivePath(rawPath)
    } catch {
      sendJson(res, 400, { error: 'invalid-path' })
      return true
    }
    if (!relPath) {
      sendJson(res, 400, { error: 'missing-path' })
      return true
    }
    const manifest = await deps.storage.getJson<UserManifest>(userManifestKey(user, wsId))
    if (!manifest || manifest.user !== user) {
      sendJson(res, 404, { error: 'no-archive' })
      return true
    }
    if (isEmptyWorkspace(manifest.workspaceBlob)) {
      sendJson(res, 404, { error: 'workspace-archive-unavailable' })
      return true
    }
    const wsArchive = await deps.pool.readWorkspace(manifest, user)
    if (!wsArchive) {
      sendJson(res, 404, { error: 'archive-missing' })
      return true
    }
    const fileBuf = extractFileFromTarZst(wsArchive, relPath)
    if (!fileBuf) {
      sendJson(res, 404, { error: 'file-not-found' })
      return true
    }
    const filename = path.posix.basename(relPath)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(fileBuf.byteLength),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'cache-control': 'no-store',
    })
    res.end(fileBuf)
    return true
  }

  if (pathname === '/_ac/api/wake' && method === 'POST') {
    deps.sessions.touch(user)
    deps.pool.recordActivity?.(wsId)
    const active = await deps.pool.wake(user, deps.oauth, wsId)
    sendJson(res, 200, {
      state: 'running',
      workspaceId: wsId,
      sandboxId: active.handle.id,
      redirect: workspaceEntryUrl(wsId, user, deps.publicOrigin, deps.workspaceDomain),
    })
    return true
  }

  if (pathname === '/_ac/api/sync' && method === 'POST') {
    deps.sessions.touch(user)
    const manifest = await deps.pool.sync(user, 'manual', wsId)
    if (manifest && manifest.user !== user) {
      sendJson(res, 404, { error: 'no-archive' })
      return true
    }
    const index = manifest ? await deps.storage.getJson<UserIndex>(manifest.indexBlob.key) : null
    sendJson(res, 200, {
      revision: manifest?.revision ?? 0,
      updatedAt: manifest?.updatedAt ?? null,
      fileCount: index?.files.length ?? 0,
      sessionCount: index?.sessions.length ?? 0,
    })
    return true
  }

  if (pathname === '/_ac/api/sleep' && method === 'POST') {
    const manifest = await deps.pool.sleep(user, 'sleep', undefined, wsId)
    sendJson(res, 200, {
      state: deps.pool.getStatus(wsId).state,
      revision: manifest?.revision ?? 0,
      updatedAt: manifest?.updatedAt ?? null,
    })
    return true
  }

  return false
}
