import { randomUUID } from 'node:crypto'
import { validUsername } from '../auth/accounts.js'
import { isValidSandboxId } from '../server/sandbox-route.js'
import { S3Storage } from '../storage/s3.js'
import type { StorageBackend } from '../storage/types.js'

export const MAX_FILE = 16 * 1024 * 1024

export class ArtifactError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function requireField(ok: unknown, message = 'invalid-request'): asserts ok {
  if (!ok) throw new ArtifactError(400, message)
}

function validFilename(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) {
    return false
  }
  return Buffer.byteLength(name) <= 255
}

function artifactKey(owner: string, sandboxId: string, sessionId: string, id: string): string {
  requireField(/^[0-9a-f-]{36}$/.test(id))
  requireField(validUsername(owner) && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId), 'invalid-session')
  requireField(isValidSandboxId(sandboxId), 'invalid-sandbox')
  return `users/${owner}/sandboxes/${sandboxId}/artifacts/${sessionId}/${id}`
}

/** Presign scoped browser artifact upload/download directly against S3. */
export async function presignWebArtifact(
  storage: StorageBackend,
  owner: string,
  body: Record<string, unknown>,
  sandboxId = owner,
) {
  if (!(storage instanceof S3Storage) || !storage.supportsDirectTransfers) {
    throw new ArtifactError(503, 'presign-unavailable')
  }
  const { id, name, bytes, sha256, sessionId } = body
  requireField(typeof sessionId === 'string', 'invalid-session')
  const allowed = id === undefined ? ['name', 'bytes', 'sha256', 'sessionId'] : ['id', 'sessionId']
  requireField(Object.keys(body).every(k => allowed.includes(k)), 'unexpected-field')

  if (id === undefined) {
    requireField(typeof name === 'string' && validFilename(name), 'invalid-filename')
    requireField(typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0, 'invalid-bytes')
    if (bytes > MAX_FILE) throw new ArtifactError(413, 'file-too-large')
    requireField(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), 'invalid-sha256')
    const artifactId = randomUUID()
    const key = artifactKey(owner, sandboxId, sessionId, artifactId)
    const grant = await storage.presign({ key, bytes, sha256 }, 'PUT', name)
    if (!grant) throw new ArtifactError(503, 'presign-unavailable')
    return { id: artifactId, name, bytes, sha256, ...grant }
  }

  requireField(typeof id === 'string')
  const key = artifactKey(owner, sandboxId, sessionId, id)
  const uploaded = await storage.uploadedArtifact(key)
  if (!uploaded) throw new ArtifactError(404, 'unknown-artifact')
  const grant = await storage.presign({ key, ...uploaded }, 'GET', uploaded.name)
  if (!grant) throw new ArtifactError(503, 'presign-unavailable')
  return { id, name: uploaded.name, bytes: uploaded.bytes, sha256: uploaded.sha256, ...grant }
}
