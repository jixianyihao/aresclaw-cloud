import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractFileFromTarZst, packDirToTarZst } from '../storage/archive.js'
import type { StorageBackend } from '../storage/types.js'
import type { SandboxRuntime, SandboxHandle } from '../runtime/types.js'
import { ApiError, requireField, validFilename } from './tasks.js'

export const MAX_FILE = 16 * 1024 * 1024
export type Artifact = { id: string; name: string; bytes: number; sha256: string }

function objectKey(owner: string, id: string) {
  requireField(/^[0-9a-f-]{36}$/.test(id))
  return 'artifacts/' + createHash('sha256').update(owner).digest('hex') + '/' + id
}

export class Files {
  constructor(readonly storage: StorageBackend) {}

  async save(owner: string, name: string, data: Buffer): Promise<Artifact> {
    requireField(validFilename(name), 'invalid-filename')
    if (data.length > MAX_FILE) throw new ApiError(413, 'file-too-large')
    const id = randomUUID()
    const key = objectKey(owner, id)
    const ref = await this.storage.put(key, data)
    const entry = { id, name, bytes: ref.bytes, sha256: ref.sha256 }
    await this.storage.putJson(key + '.json', entry)
    return entry
  }

  async read(owner: string, id: string) {
    const key = objectKey(owner, id)
    const entry = await this.storage.getJson<Artifact>(key + '.json')
    if (!entry) throw new ApiError(404, 'unknown-artifact')
    const data = await this.storage.get(key)
    if (!data || entry.id !== id || createHash('sha256').update(data).digest('hex') !== entry.sha256) {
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
    if (names.length) {
      const archive = await runtime.control.exportArchive(handle, 'workspace')
      for (const name of names) {
        const data = extractFileFromTarZst(archive, name)
        if (!data) throw new ApiError(422, 'output-not-found')
        entries.push(await this.save(owner, name, data))
      }
    }
    return entries
  }
}
