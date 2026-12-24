import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionStore } from '../auth/sessions.js'
import type { WebGrant } from '../auth/web-oauth.js'
import { extractFileFromTarZst, normalizeArchivePath } from '../storage/archive.js'
import type { StorageBackend, UserIndex, UserManifest } from '../storage/types.js'
import { userManifestKey, type AccountSandboxPool } from '../runtime/pool.js'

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
}

async function loadUserIndex(storage: StorageBackend, user: string): Promise<{ manifest: UserManifest | null; index: UserIndex | null }> {
  const manifest = await storage.getJson<UserManifest>(userManifestKey(user))
  if (!manifest) return { manifest: null, index: null }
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

  if (pathname === '/_ac/api/activity' && method === 'POST') {
    deps.sessions.touch(user)
    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
    return true
  }

  const overview = pathname === '/_ac/api/overview'
  if ((overview || pathname === '/_ac/api/state') && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user)
    const sessionState = deps.sessions.getUserState(user)
    sendJson(res, 200, {
      user,
      activeSessions: sessionState.activeCount,
      sandbox: deps.pool.getStatus(user),
      manifest: manifest
        ? {
            revision: manifest.revision,
            updatedAt: manifest.updatedAt,
            reason: manifest.reason,
            fileCount: index?.files.length ?? 0,
            sessionCount: index?.sessions.length ?? 0,
            workspaceBytes: manifest.workspaceBlob.bytes,
            dshStateBytes: manifest.dshStateBlob.bytes,
          }
        : null,
      events: deps.pool.getEvents(user),
      ...(overview && deps.webAssets ? { webAssets: true } : {}),
      ...(overview ? { sessions: sessionSummaries(index), files: index?.files ?? [] } : {}),
    })
    return true
  }

  if (pathname === '/_ac/api/sessions' && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user)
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
    const { index } = await loadUserIndex(deps.storage, user)
    const found = index?.sessions.find((s) => s.sessionId === sessionId)
    if (!found) {
      sendJson(res, 404, { error: 'session-not-found' })
      return true
    }
    sendJson(res, 200, { session: found })
    return true
  }

  if (pathname === '/_ac/api/files' && method === 'GET') {
    const { manifest, index } = await loadUserIndex(deps.storage, user)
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
    const manifest = await deps.storage.getJson<UserManifest>(userManifestKey(user))
    if (!manifest) {
      sendJson(res, 404, { error: 'no-archive' })
      return true
    }
    const wsArchive = await deps.pool.readWorkspace(manifest,user)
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
    const active = await deps.pool.wake(user, deps.oauth)
    sendJson(res, 200, {
      state: 'running',
      sandboxId: active.handle.id,
      redirect: '/',
    })
    return true
  }

  if (pathname === '/_ac/api/sync' && method === 'POST') {
    deps.sessions.touch(user)
    const manifest = await deps.pool.sync(user, 'manual')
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
    const manifest = await deps.pool.sleep(user, 'sleep')
    sendJson(res, 200, {
      state: deps.pool.getStatus(user).state,
      revision: manifest?.revision ?? 0,
      updatedAt: manifest?.updatedAt ?? null,
    })
    return true
  }

  return false
}
