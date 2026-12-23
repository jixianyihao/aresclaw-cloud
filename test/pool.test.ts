import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { packDirToTarZst } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import http from 'node:http'
import { once } from 'node:events'

async function startFakeDshEndpoint(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(302, { 'set-cookie': 'dsh=ok; Path=/; HttpOnly', location: '/' })
      res.end()
      return
    }
    if (req.url === '/api/workspace/create') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: { workspace: { workspaceId: 'ws-1', title: '我的云空间' } } } }))
      return
    }
    res.writeHead(200).end('ok')
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const addr = srv.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('AccountSandboxPool', () => {
  it('reuses active sandbox, refuses to destroy on sync failure, and reclaims on idle/logout', async () => {
    const fakeDsh = await startFakeDshEndpoint()
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-pool-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-sample-'))
    try {
      await fs.writeFile(path.join(sampleDir, 'note.txt'), 'saved-data')
      const sampleArchive = await packDirToTarZst(sampleDir)
      const storage = new LocalFsStorage(storageDir)

      let created = 0
      let destroyed = 0
      let failExport = false
      let now = 10_000
      let activeCount = 1
      let lastActiveAt = now

      const runtime: Omit<SandboxRuntime, 'control'> = {
        provider: 'local',
        async create(user, options) {
          assert.equal(options.deferStart, created > 0, 'Only restored workspaces defer DSH startup')
          created++
          return {
            id: `sb-${created}`,
            user,
            provider: 'local',
            serviceUrl: fakeDsh.url,
            serviceToken: 'a'.repeat(64),
            workDir: '/workspace/project',
            dshHome: '/home/user/.dsh-cloud',
            createdAt: now,
            renewedAt: now,
          }
        },
        async extend(handle: SandboxHandle) {
          handle.renewedAt = now
          return true
        },
        async destroy() {
          destroyed++
        },
        async isAlive() {
          return true
        },
      }

      const control: SandboxRuntime['control'] = {
        async startDshAndWait() { return { dshPid: 123, launchPath: '/?token=abc' } },
        async stopDsh() {},
        async fingerprint() { return { fingerprint: `fp-${now}`, workEntries: 1, dshEntries: 0 } },
        async exportArchive() {
          if (failExport) throw new Error('storage-export-boom')
          return sampleArchive
        },
        async importArchive() {},
      }

      const pool = new AccountSandboxPool({
        runtime: { ...runtime, control },
        storage,
        getUserSessionState: () => ({ activeCount, lastActiveAt }),
        idleTimeoutMs: 60_000,
        syncIntervalMs: 30_000,
        renewIntervalMs: 15_000,
        clock: () => now,
      })

      const first = await pool.wake('demo1')
      const second = await pool.wake('demo1')
      assert.equal(first.handle.id, second.handle.id)
      assert.equal(created, 1)

      // Sync failure MUST abort destroy.
      failExport = true
      await assert.rejects(() => pool.sleep('demo1', 'sleep'), /storage-export-boom/)
      assert.equal(destroyed, 0)
      assert.equal(pool.getStatus('demo1').state, 'running')
      assert.match(pool.getStatus('demo1').syncError ?? '', /storage-export-boom/)

      // Once healthy, idle tick saves & destroys.
      failExport = false
      now += 70_000
      await pool.tick()
      assert.equal(destroyed, 1)
      assert.equal(pool.getStatus('demo1').state, 'sleeping')

      // Wake again creates sandbox #2 and restores, then logout reclaims it.
      activeCount = 1
      lastActiveAt = now
      const third = await pool.wake('demo1')
      assert.equal(third.handle.id, 'sb-2')
      assert.equal(created, 2)

      activeCount = 0
      await pool.use('demo1', async () => {
        await assert.rejects(pool.sleep('demo1', 'logout'), /background-task-active/)
        await pool.tick()
        assert.equal(destroyed, 1)
      }, true)
      now += 59_000
      await pool.tick()
      assert.equal(pool.getActive('demo1')?.handle.id, 'sb-2')
      now += 1_001
      await pool.tick()
      assert.equal(destroyed, 2)
      assert.equal(pool.getStatus('demo1').state, 'sleeping')
    } finally {
      await fakeDsh.close()
      await fs.rm(storageDir, { recursive: true, force: true })
      await fs.rm(sampleDir, { recursive: true, force: true })
    }
  })
})
