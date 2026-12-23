import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { RevisionConflictError, type UserManifest } from '../src/storage/types.js'

describe('LocalFsStorage', () => {
  it('verifies read-back SHA-256 and enforces CAS revision progression', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-store-'))
    try {
      const storage = new LocalFsStorage(tmp)
      const blob = await storage.put('users/demo1/revs/1/workspace.tar.zst', Buffer.from('abc123'))
      assert.equal(blob.bytes, 6)
      assert.equal((await storage.get(blob.key))?.toString('utf8'), 'abc123')

      const m1: UserManifest = {
        schemaVersion: 1,
        user: 'demo1',
        revision: 1,
        updatedAt: 100,
        workspaceBlob: blob,
        dshStateBlob: blob,
        indexBlob: blob,
        reason: 'manual',
      }
      await storage.putManifestIfRevision('users/demo1/manifest.json', m1, 0)

      // Stale expectedRevision=0 must fail.
      await assert.rejects(
        () => storage.putManifestIfRevision('users/demo1/manifest.json', { ...m1, revision: 2 }, 0),
        RevisionConflictError,
      )

      // Correct expectedRevision=1 succeeds.
      await storage.putManifestIfRevision('users/demo1/manifest.json', { ...m1, revision: 2 }, 1)
      const loaded = await storage.getJson<UserManifest>('users/demo1/manifest.json')
      assert.equal(loaded?.revision, 2)

      const keys = await storage.list('users/demo1/')
      assert.deepEqual(keys, ['users/demo1/manifest.json', 'users/demo1/revs/1/workspace.tar.zst'])
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})
