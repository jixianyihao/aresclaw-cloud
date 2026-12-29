import fs from 'node:fs/promises'
import path from 'node:path'
import { hash, randomBytes } from 'node:crypto'
import { StorageBackend, checkManifestRevision, type BlobRef, type UserManifest } from './types.js'

export class LocalFsStorage extends StorageBackend {
  private readonly root: string
  private readonly locks = new Map<string, Promise<void>>()

  constructor(rootDir: string) {
    super()
    this.root = path.resolve(rootDir)
  }

  private resolveKey(key: string): string {
    const cleaned = key.replace(/^\/+/, '')
    if (!cleaned || cleaned.includes('\0')) throw new Error(`Invalid storage key: ${key}`)
    const full = path.resolve(this.root, cleaned)
    const rel = path.relative(this.root, full)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Storage key escapes root: ${key}`)
    }
    return full
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.then(() => next)
    this.locks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const file = this.resolveKey(key)
    try {
      return await fs.readFile(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  async put(key: string, data: Buffer): Promise<BlobRef> {
    const file = this.resolveKey(key)
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
    await fs.writeFile(tmp, data, { mode: 0o600 })
    await fs.rename(tmp, file)
    const expected = hash('sha256', data)
    const readBack = await fs.readFile(file)
    const actual = hash('sha256', readBack)
    if (actual !== expected) {
      throw new Error(`Storage read-back verification failed for ${key}`)
    }
    return { key, sha256: expected, bytes: data.byteLength }
  }

  async putManifestIfRevision(manifestKey: string, manifest: UserManifest, expectedRevision: number): Promise<BlobRef> {
    return this.withKeyLock(manifestKey, async () => {
      const current = await this.getJson<UserManifest>(manifestKey)
      checkManifestRevision(manifestKey, current?.revision ?? 0, expectedRevision, manifest.revision)
      return this.putJson(manifestKey, manifest)
    })
  }

  async delete(key: string): Promise<void> {
    const file = this.resolveKey(key)
    await fs.rm(file, { force: true })
  }

  async list(prefix: string): Promise<string[]> {
    const cleanPrefix = prefix.replace(/^\/+/, '')
    const baseDir = this.resolveKey(cleanPrefix || '.')
    const results: string[] = []
    async function walk(dir: string): Promise<void> {
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile()) {
          results.push(full)
        }
      }
    }
    await walk(baseDir)
    return results
      .map((full) => path.relative(this.root, full).split(path.sep).join('/'))
      .filter((rel) => rel.startsWith(cleanPrefix))
      .sort()
  }
}
