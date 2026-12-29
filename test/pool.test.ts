import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { packDirToTarZst } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { Environments, openDatabase } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import http from 'node:http'
import { once } from 'node:events'

async function startFakeDshEndpoint(state?: { busy: boolean; alarm?: number }) {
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
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      if (req.headers.cookie !== 'dsh=ok') return res.writeHead(401).end()
      const items = req.url.endsWith('session/list') ? [{ running: state?.busy ?? false }]
        : state?.alarm ? [{ scheduledAt: new Date(state.alarm).toISOString() }] : []
      res.end(JSON.stringify({ result: { ok: true, value: { items, total: items.length } } }))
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
  it('pauses without stopping DSH and resumes the original handle, only falling back on confirmed loss', async (t) => {
    const state = { busy: true, alarm: 0 }
    const fake = await startFakeDshEndpoint(state)
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-pause-'))
    const db = await openDatabase(path.join(root, 'db'))
    const sandboxes = new Sandboxes(db)
    await sandboxes.ensure()
    await sandboxes.setPolicy('u', policyForMode('pause'), 0)
    const environments = new Environments(db, 420_000)
    t.after(async () => {
      await db.close()
      await fake.close()
      await fs.rm(root, { recursive: true, force: true })
    })
    await fs.writeFile(path.join(root, 'note.txt'), 'checkpoint')
    const archive = await packDirToTarZst(root, ['db'])
    const storage = new LocalFsStorage(root)
    let now = Date.now() + 60_000
    const startNow = now
    let launches = 0, stops = 0, imports = 0, pauses = 0, connects = 0, destroys = 0, extensions = 0
    let outcome = 'busy'
    const runtime: SandboxRuntime = {
      provider: 'local',
      async create(user) {
        return {
          id: 'cube-' + launches, user, provider: 'local', cubeSandboxId: 'cube-' + launches,
          serviceUrl: fake.url, serviceToken: 'fixture', createdAt: now, renewedAt: now,
          workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud',
        }
      },
      control: {
        async startDshAndWait() { launches++; return { dshPid: 10, launchPath: '/?token=test' } },
        async stopDsh() { stops++ },
        async fingerprint() { return { fingerprint: 'fp', workEntries: 1, dshEntries: 0 } },
        async exportArchive() {
          if (outcome === 'offline') throw Error('archive-offline')
          return archive
        },
        async importArchive() { imports++ },
      },
      async pause() { pauses++; return outcome !== 'busy' },
      async connect(handle) {
        connects++
        if (outcome === 'retry') throw Error('capacity')
        if (outcome === 'lost') return null
        handle.renewedAt = now
        return { connect: 123, modelReconnect: 30 }
      },
      async extend() { extensions++; return true },
      async destroy() { destroys++ },
    }
    const pool = new AccountSandboxPool({
      sandboxes,
      runtime, storage, getUserSessionState: () => ({ activeCount: 1, lastActiveAt: startNow }),
      idleTimeoutMs: 60_000, syncIntervalMs: 30_000, renewIntervalMs: 15_000, clock: () => now,
      native: { enabled: () => true, earlyMs: 1000, batchSize: 2, environments },
    })
    const first = await pool.wake('u')
    await assert.rejects(pool.sleep('u'), /background-task-active/)
    assert.equal(pauses, 0)
    state.busy = false
    outcome = 'offline'
    await assert.rejects(pool.sleep('u'), /archive-offline/)
    assert.equal(pauses, 0)
    outcome = 'busy'
    await assert.rejects(pool.sleep('u'), /background-task-active/)
    assert.equal(pool.getStatus('u').state, 'running')
    outcome = 'ok'
    const saved = await pool.sleep('u')
    assert.equal(pool.getStatus('u').state, 'paused')
    // Stateless transition lock is released once pause commits so any peer replica can resume without a 90s wait.
    const probeLock = await environments.acquire('u')
    await probeLock.release()
    assert.equal(pool.getActive('u'), null)
    assert.equal(await pool.sleep('u'), saved)
    assert.equal(await pool.sync('u'), saved)
    assert.equal(pauses, 2)
    const before = extensions
    now += 45_000
    await pool.tick()
    assert.equal(extensions, before)
    outcome = 'retry'
    await assert.rejects(pool.wake('u'), /capacity/)
    assert.equal(pool.getStatus('u').state, 'paused')
    outcome = 'ok'
    const [a,b] = await Promise.all([pool.wake('u'), pool.wake('u')])
    assert.equal(a.handle, first.handle)
    assert.equal(b.handle, first.handle)
    assert.equal(connects, 2)
    assert.equal(stops + destroys + imports, 0)
    assert.equal(launches, 1)
    now += 15 * 60_000
    state.alarm = now + 20_000
    await pool.tick()
    assert.equal(pool.getStatus('u').state, 'paused')
    now += 19_000
    await pool.tick()
    assert.equal(pool.getActive('u')?.handle, first.handle)
    // The old alarm remains due until DSH's next checkpoint. Scans must not count as user activity.
    const deadline = pool.getStatus('u').idleDeadline!
    state.alarm = 0
    state.busy = true
    now += 10_000
    await pool.tick()
    assert.equal(pool.getStatus('u').idleDeadline, deadline)
    now = deadline
    await pool.tick()
    assert.equal(pool.getStatus('u').state, 'running', 'DSH is still executing the scheduled turn')
    state.busy = false
    now += 250
    await pool.tick()
    assert.equal(pool.getStatus('u').state, 'paused')
    assert.deepEqual(await environments.due(1000, 2), [])
    await pool.tick()
    assert.equal(pool.getStatus('u').state, 'paused', 'the completed alarm must not wake the sandbox again')
    outcome = 'lost'
    assert.notEqual((await pool.wake('u')).handle.id, first.handle.id)
    assert.equal(imports, 2)
    assert.equal(launches, 2)
    await pool.sleep('u')
    await pool.shutdownAll()
    assert.equal(destroys, 1)
    assert.equal(stops, 0)
  })

  it('reuses active sandbox, refuses to destroy on sync failure, and reclaims on idle', async () => {
    const fakeDsh = await startFakeDshEndpoint()
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-pool-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-sample-'))
    const db = await openDatabase(path.join(storageDir, 'db'))
    try {
      const sandboxes = new Sandboxes(db)
      await sandboxes.ensure()
      await sandboxes.setPolicy('demo1', policyForMode('kill'), 0)
      await fs.writeFile(path.join(sampleDir, 'note.txt'), 'saved-data')
      const sampleArchive = await packDirToTarZst(sampleDir)
      const storage = new LocalFsStorage(storageDir)

      let created = 0
      let destroyed = 0
      let failDestroy = false
      let failExport = false
      let now = Date.now() + 60_000
      let activeCount = 1
      let lastActiveAt = now

      const runtime: Omit<SandboxRuntime, 'control'> = {
        provider: 'local',
        async create(user, options) {
          assert.equal(options.deferStart, true)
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
          if (failDestroy) throw Error('delete timeout')
          destroyed++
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
        sandboxes,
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

      const normal = control.fingerprint
      control.fingerprint = async handle => ({
        ...await normal(handle), oversizedFiles: [{ path: 'large', size: 100 * 1024 * 1024 + 1 }],
      })
      await assert.rejects(pool.sleep('demo1'), /sandbox-backup-incomplete-large-files/)
      assert.equal(destroyed, 0)
      assert.equal(pool.getStatus('demo1').state, 'running')
      control.fingerprint = normal

      // Sync failure MUST abort destroy.
      failExport = true
      await assert.rejects(() => pool.sleep('demo1', 'sleep'), /storage-export-boom/)
      assert.equal(destroyed, 0)
      assert.equal(pool.getStatus('demo1').state, 'running')
      assert.match(pool.getStatus('demo1').syncError ?? '', /storage-export-boom/)

      // Once healthy, idle tick saves & destroys after the kill idle window (30m).
      failExport = false
      now += 31 * 60_000
      await pool.tick()
      assert.equal(destroyed, 1)
      assert.equal(pool.getStatus('demo1').state, 'sleeping')

      // Wake again creates sandbox #2 and restores, then pin protects against sleep and retry cleans up destroy failure.
      activeCount = 1
      lastActiveAt = now
      const third = await pool.wake('demo1')
      assert.equal(third.handle.id, 'sb-2')
      assert.equal(created, 2)

      activeCount = 0
      await pool.use('demo1', async () => {
        await assert.rejects(pool.sleep('demo1', 'sleep'), /background-task-active/)
        await pool.tick()
        assert.equal(destroyed, 1)
      }, true)
      now += 29 * 60_000
      await pool.tick()
      assert.equal(pool.getActive('demo1')?.handle.id, 'sb-2')
      now += 2 * 60_000
      failDestroy = true
      await pool.tick()
      assert.equal(pool.getStatus('demo1').lastError, 'destroy-unconfirmed')
      await assert.rejects(pool.wake('demo1'), /delete timeout/)
      assert.equal(created, 2)
      failDestroy = false
      failExport = true // Retrying cleanup must not depend on a stopped guest.
      now += 5_001
      await pool.tick()
      assert.equal(destroyed, 2)
      assert.equal(pool.getStatus('demo1').state, 'sleeping')
    } finally {
      await db.close()
      await fakeDsh.close()
      await fs.rm(storageDir, { recursive: true, force: true })
      await fs.rm(sampleDir, { recursive: true, force: true })
    }
  })
})
