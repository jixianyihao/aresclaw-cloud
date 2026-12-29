import type { IncomingMessage, ServerResponse } from 'node:http'
import { ArtifactError, presignWebArtifact } from '../agent/files.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { StorageBackend } from '../storage/types.js'
import { readJsonBody, sendJson } from './http-util.js'
import { isSandboxOriginAllowed } from './sandbox-route.js'

export interface PresignOptions {
  sandboxId?: string
  expectedOrigin?: string
  governance?: UserGovernanceStore
}

/** Web only. The server resolves the signed-in user and checks OAuth before entering this route. */
export async function handlePresign(
  req: IncomingMessage, res: ServerResponse, url: URL, user: string, storage: StorageBackend,
  options: PresignOptions = {},
): Promise<boolean> {
  if (url.pathname !== '/_ac/api/artifacts/presign') return false
  try {
    if (req.method !== 'POST') throw new ArtifactError(405, 'method-not-allowed')
    if (!req.headers.origin || !isSandboxOriginAllowed(req, options.expectedOrigin ?? url.origin)) {
      throw new ArtifactError(403, 'origin-required')
    }
    const body = await readJsonBody(req, 4096).catch((err) => {
      const code = (err as { statusCode?: number }).statusCode
      if (code && err instanceof Error) throw new ArtifactError(code, err.message)
      throw err
    })
    const granted = await presignWebArtifact(storage, user, body, options.sandboxId)
    if (body.id === undefined && options.governance && typeof granted.bytes === 'number') {
      await options.governance.recordArtifactDelta(user, options.sandboxId ?? user, { countDelta: 1, bytesDelta: granted.bytes }).catch(() => {})
    }
    sendJson(res, 200, granted)
  } catch (error) {
    if (error instanceof ArtifactError) sendJson(res, error.status, { error: error.message })
    else if (error instanceof SyntaxError) sendJson(res, 400, { error: 'invalid-json' })
    else throw error
  }
  return true
}
