import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractFileFromTarZst, packDirToTarZst } from '../storage/archive.js'
import { S3Storage } from '../storage/s3.js'
import { validUsername } from '../auth/accounts.js'
import type { StorageBackend } from '../storage/types.js'
import type { SandboxRuntime, SandboxHandle } from '../runtime/types.js'
import { workspaceFile } from '../runtime/user-actions.js'
import { isValidSandboxId } from '../server/sandbox-route.js'
import { ApiError, requireField, validFilename } from './tasks.js'

export const MAX_FILE = 16 * 1024 * 1024
export type Artifact = { id: string; name: string; bytes: number; sha256: string }

function objectKey(owner: string, id: string) {
  requireField(/^[0-9a-f-]{36}$/.test(id))
  return 'artifacts/' + createHash('sha256').update(owner).digest('hex') + '/' + id
}

/** SDK batch inputs exist before a run. Reserve a client-scoped namespace outside Web session IDs. */
function transferKey(owner: string, id: string, sessionId?: string, sandboxId?: string) {
  requireField(/^[0-9a-f-]{36}$/.test(id))
  if (sessionId !== undefined) {
    requireField(validUsername(owner) && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId), 'invalid-session')
    if (sandboxId && sandboxId !== owner) {
      requireField(isValidSandboxId(sandboxId), 'invalid-sandbox')
      return `users/${owner}/workspaces/${sandboxId}/artifacts/${sessionId}/${id}`
    }
    return `users/${owner}/artifacts/${sessionId}/${id}`
  }
  const [, user] = owner.split(':')
  requireField(!user || validUsername(user))
  const client = createHash('sha256').update(owner).digest('hex')
  return `users/${user || '_sdk'}/artifacts/sdk:${client}/${id}`
}

export class Files {
  constructor(readonly storage: StorageBackend) {}

  /** No metadata is published for abandoned PUTs. A signed single-object HEAD lookup is sufficient. */
  async presign(owner: string, body: Record<string, unknown>, web = false, sandboxId?: string) {
    const storage = this.storage
    if (!(storage instanceof S3Storage) || !storage.supportsDirectTransfers) throw new ApiError(503, 'presign-unavailable')
    const { id, name, bytes, sha256 } = body
    const session = web ? body.sessionId : undefined
    requireField(!web || typeof session === 'string', 'invalid-session')
    const sessionId = typeof session === 'string' ? session : undefined
    const fields = id === undefined ? ['name', 'bytes', 'sha256'] : ['id']
    requireField(Object.keys(body).every(k => fields.includes(k) || (web && k === 'sessionId')), 'unexpected-field')
    try {
      if (id === undefined) {
        requireField(typeof name === 'string' && validFilename(name), 'invalid-filename')
        requireField(typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0, 'invalid-bytes')
        if (bytes > MAX_FILE) throw new ApiError(413, 'file-too-large')
        requireField(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), 'invalid-sha256')
        const entry = { id: randomUUID(), name, bytes, sha256 }
        const key = transferKey(owner, entry.id, sessionId, sandboxId)
        const grant = await storage.presign({ key, bytes, sha256 }, 'PUT', name)
        if (!grant) throw new ApiError(503, 'presign-unavailable')
        return { ...entry, ...grant }
      }
      requireField(typeof id === 'string')
      const { entry, key, etag } = await this.locate(owner, id, sessionId, sandboxId)
      const grant = await storage.presign({ key, bytes: entry.bytes, sha256: entry.sha256, etag }, 'GET', entry.name)
      if (!grant) throw new ApiError(503, 'presign-unavailable')
      return { ...entry, ...grant }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(503, 'presign-unavailable')
    }
  }

  async save(owner: string, name: string, data: Buffer): Promise<Artifact> {
    requireField(validFilename(name), 'invalid-filename')
    if (data.length > MAX_FILE) throw new ApiError(413, 'file-too-large')
    const id = randomUUID()
    if (this.storage instanceof S3Storage && this.storage.supportsDirectTransfers) {
      const ref = await this.storage.put(transferKey(owner, id), data, name)
      return { id, name, bytes: ref.bytes, sha256: ref.sha256 }
    }
    const key = objectKey(owner, id)
    const ref = await this.storage.put(key, data)
    const entry = { id, name, bytes: ref.bytes, sha256: ref.sha256 }
    await this.storage.putJson(key + '.json', entry)
    return entry
  }

  private async locate(owner: string, id: string, sessionId?: string, sandboxId?: string) {
    if (this.storage instanceof S3Storage) {
      const key = transferKey(owner, id, sessionId, sandboxId)
      const meta = await this.storage.uploadedArtifact(key)
      if (meta) {
        const { name, bytes, sha256, etag } = meta
        if (!validFilename(name) || bytes < 0 || bytes > MAX_FILE) throw new ApiError(503, 'artifact-incomplete')
        return { key, entry: { id, name, bytes, sha256 }, etag }
      }
    }
    // Web sessions never inherit SDK artifacts. Existing SDK files may predate S3 metadata.
    if (sessionId !== undefined) throw new ApiError(404, 'unknown-artifact')
    const key = objectKey(owner, id)
    const entry = await this.storage.getJson<Artifact>(key + '.json')
    if (!entry) throw new ApiError(404, 'unknown-artifact')
    if (entry.id !== id || !validFilename(entry.name) || entry.bytes > MAX_FILE) throw new ApiError(503, 'artifact-incomplete')
    return { key, entry, etag: undefined }
  }

  async read(owner: string, id: string) {
    const { key, entry } = await this.locate(owner, id)
    const data = await this.storage.get(key)
    if (!data || data.length !== entry.bytes || createHash('sha256').update(data).digest('hex') !== entry.sha256) {
      throw new ApiError(503, 'artifact-incomplete')
    }
    return { entry, data }
  }

  async prepare(owner: string, inputs: string[]) {
    if (!inputs.length) return undefined
    const tmp = await mkdtemp(join(tmpdir(), 'ac-input-'))
    try {
      let total = 0
      const names = new Set<string>()
      for (const id of inputs) {
        const { entry, data } = await this.read(owner, id)
        total += data.length
        requireField(total <= MAX_FILE && validFilename(entry.name), 'invalid-input-files')
        const normalized = entry.name.normalize('NFC').toLowerCase()
        requireField(!names.has(normalized), 'duplicate-input-filename')
        names.add(normalized)
        await writeFile(join(tmp, entry.name), data, { flag: 'wx', mode: 0o600 })
      }
      return await packDirToTarZst(tmp)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }

  async collect(owner: string, names: string[], runtime: SandboxRuntime, handle: SandboxHandle) {
    const entries: Artifact[] = []
    if (!names.length) return entries
    requireField(names.every(validFilename), 'invalid-filename')
    const box = runtime.userSandbox?.(handle)
    const archive = box ? undefined : await runtime.control.exportArchive(handle, 'workspace')
    // Validate and buffer all requested outputs (bounded by MAX_FILE) before saving so failures leave zero orphan objects.
    const staged: Array<{ name: string; data: Buffer }> = []
    let total = 0
    for (const name of names) {
      let data: Buffer | null
      try {
        data = box ? await workspaceFile(box, 'read', name) : extractFileFromTarZst(archive!, name)
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 404) throw err
        data = null
      }
      if (!data) throw new ApiError(422, 'output-not-found')
      total += data.length
      if (total > MAX_FILE) throw new ApiError(413, 'outputs-too-large')
      staged.push({ name, data })
    }
    for (const item of staged) {
      entries.push(await this.save(owner, item.name, item.data))
    }
    return entries
  }
}
