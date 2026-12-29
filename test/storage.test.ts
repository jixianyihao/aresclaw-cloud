import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LocalFsStorage } from '../src/storage/local-fs.js'

describe('LocalFsStorage', () => {
  it('stores, reads, lists, and deletes blobs while rejecting path traversal', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-store-'))
    try {
      const storage = new LocalFsStorage(tmp)
      const blob = await storage.put('users/demo1/sandboxes/demo1/artifacts/s1/file.bin', Buffer.from('abc123'))
      assert.equal(blob.bytes, 6)
      assert.equal((await storage.get(blob.key))?.toString('utf8'), 'abc123')

      const keys = await storage.list('users/demo1/')
      assert.deepEqual(keys, ['users/demo1/sandboxes/demo1/artifacts/s1/file.bin'])

      await storage.delete(blob.key)
      assert.equal(await storage.get(blob.key), null)
      await assert.rejects(() => storage.get('../escape'), /escapes root/)
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})
