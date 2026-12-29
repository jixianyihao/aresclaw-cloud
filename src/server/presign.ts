import type { IncomingMessage, ServerResponse } from 'node:http'
import { Files } from '../agent/files.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import { ApiError } from '../agent/tasks.js'
import type { StorageBackend } from '../storage/types.js'
import { readJsonBody, sendJson } from './http-util.js'
import { isSandboxOriginAllowed } from './sandbox-route.js'

export interface PresignOptions {
  sandboxId?: string
  expectedOrigin?: string
  workspaceDomain?: string
  governance?: UserGovernanceStore
}

/** Web only. The server resolves the signed-in user and checks OAuth before entering this route. */
export async function handlePresign(
  req: IncomingMessage, res: ServerResponse, url: URL, user: string, storage: StorageBackend,
  options: PresignOptions = {},
): Promise<boolean> {
  if (url.pathname !== '/_ac/api/artifacts/presign') return false
  try {
    if (req.method !== 'POST') throw new ApiError(405, 'method-not-allowed')
    if (!req.headers.origin || !isSandboxOriginAllowed(req, options.expectedOrigin ?? url.origin, options.workspaceDomain)) {
      throw new ApiError(403, 'origin-required')
    }
    const body = await readJsonBody(req, 4096).catch((err) => {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) throw new ApiError(code, err.message)
      throw err
    })
    const granted = await new Files(storage).presign(user, body, true, options.sandboxId)
    if ((body as Record<string, unknown>).id === undefined && options.governance && typeof granted.bytes === 'number') {
      await options.governance.recordArtifactDelta(user, options.sandboxId ?? user, { countDelta: 1, bytesDelta: granted.bytes }).catch(() => {})
    }
    sendJson(res, 200, granted)
  } catch (error) {
    if (error instanceof ApiError) sendJson(res, error.status, { error: error.message })
    else if (error instanceof SyntaxError) sendJson(res, 400, { error: 'invalid-json' })
    else throw error
  }
  return true
}
