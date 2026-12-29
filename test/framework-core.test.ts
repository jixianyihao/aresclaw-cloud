import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { openDatabase } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { envdRelay } from '../src/runtime/cube-relay.js'
import { ClusterRuntimeRegistry } from '../src/runtime/factory.js'
import { AccountSandboxPool, type PoolLifecycleObserver } from '../src/runtime/pool.js'
import { StandbySandboxPool } from '../src/runtime/standby-pool.js'
import type { SandboxHandle } from '../src/runtime/types.js'
import { makeFakeRuntime, mockDshServer } from './fixtures/mock-sandbox.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

describe('Core sandbox allocation & connection framework', () => {
  it('ClusterRuntimeRegistry manages named clusters, default switching, and ID validation', () => {
    const registry = new ClusterRuntimeRegistry()
    const clock = () => Date.now()
    const r1 = makeFakeRuntime('http://127.0.0.1:1', clock, 'cubesandbox').runtime
    const r2 = makeFakeRuntime('http://127.0.0.1:2', clock, 'aliyun-e2b').runtime

    assert.throws(() => registry.register('Invalid_Upper', r1), /Invalid clusterId/)
    assert.throws(() => registry.register('../escape', r1), /Invalid clusterId/)
    assert.throws(() => registry.get(), /Unknown sandbox cluster/)

    registry.register('zone-a', r1, { label: 'Primary Cluster' })
    assert.equal(registry.get(), r1)
    assert.equal(registry.get('zone-a'), r1)
    assert.equal(registry.has('zone-a'), true)

    registry.register('zone-b', r2, { label: 'GPU Cluster', isDefault: true })
    assert.equal(registry.get(), r2)
    assert.equal(registry.get('zone-a'), r1)
    const listed = registry.list()
    assert.equal(listed.length, 2)
    assert.equal(listed.find((c) => c.clusterId === 'zone-a')?.defaultCluster, false)
    assert.equal(listed.find((c) => c.clusterId === 'zone-b')?.defaultCluster, true)
    assert.equal(listed.find((c) => c.clusterId === 'zone-b')?.provider, 'aliyun-e2b')
  })

  it('StandbySandboxPool scales to N, skips dead spares cleanly, and drains on stop', async () => {
    let seq = 0
    const aliveSet = new Set<string>()
    const detached: string[] = []
    const destroyed: string[] = []

    const pool = new StandbySandboxPool({
      async allocateAndPrime(): Promise<SandboxHandle> {
        const id = `sb-${++seq}`
        aliveSet.add(id)
        return {
          id,
          user: '',
          provider: 'cubesandbox',
          serviceUrl: 'http://127.0.0.1:9',
          createdAt: Date.now(),
          renewedAt: Date.now(),
          meta: { cubeTemplate: 'dsh-standard' },
        }
      },
      async extend(h) { return aliveSet.has(h.id) },
      async destroy(h) { aliveSet.delete(h.id); destroyed.push(h.id) },
      detach(h) { detached.push(h.id) },
    }, 60_000, 3)

    // Start fast replenishment ticks to fill 3 spares
    pool.start(15)
    for (let i = 0; i < 40 && pool.stats().readyCount < 3; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(pool.stats().targetSize, 3)
    assert.equal(pool.stats().readyCount, 3)

    // Kill sb-1 externally; checkout should detach sb-1 and atomically return sb-2
    aliveSet.delete('sb-1')
    const claimed = await pool.checkout('dsh-standard', 120_000)
    assert.equal(claimed?.id, 'sb-2')
    assert.equal(claimed?.ttlMs, 120_000)
    assert.ok(detached.includes('sb-1'))

    // Non-matching template returns undefined without disturbing spares
    assert.equal(await pool.checkout('dsh-gpu'), undefined)

    // dropLost detaches a lost spare without destroying it
    pool.dropLost('sb-3')
    assert.ok(detached.includes('sb-3'))

    // Stop drains all remaining spares
    await pool.stop()
    assert.equal(pool.stats().readyCount, 0)
  })

  it('ignores a late renewal after checkout and retains spares on transient errors', async () => {
    const deferred = Promise.withResolvers<boolean>()
    const detached: string[] = []
    let next = 0
    let attempts = 0
    const pool = new StandbySandboxPool({
      async allocateAndPrime() {
        return {
          id: String(++next), user: '', provider: 'cubesandbox', createdAt: 0, renewedAt: Date.now(),
          serviceUrl: '', serviceToken: '', workDir: '', dshHome: '', meta: { cubeTemplate: 'standard' },
        }
      },
      async extend() {
        if (++attempts === 1) return deferred.promise
        if (attempts === 3) throw Error('temporary timeout')
        return true
      },
      async destroy() {},
      detach(h) { detached.push(h.id) },
    }, 60_000, 2)
    await pool['replenish']()
    await pool['replenish']()
    const [first, second] = pool['ready']
    first!.renewedAt = 0
    const renewal = pool['replenish']()
    assert.equal(await pool.checkout('standard'), first)
    deferred.resolve(false)
    await renewal
    assert.deepEqual(detached, [])
    second!.renewedAt = 0
    await pool['replenish']()
    assert.equal(await pool.checkout('standard'), second)
    assert.deepEqual(detached, [])
    await pool.stop()
  })

  it('AccountSandboxPool exposes observer hooks, inspectSandbox, listActiveSnapshots, forcePause, and forceStop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ares-fw-pool-'))
    const dsh = await mockDshServer()
    const db = await openDatabase(dir)
    try {
      let now = Date.UTC(2026, 6, 1, 10, 0, 0)
      const governance = new UserGovernanceStore(db)
      await governance.ensure()
      const storage = new LocalFsStorage(join(dir, 's3'))
      const { runtime, pausedIds, destroyedIds } = makeFakeRuntime(dsh.url, () => now, 'cubesandbox')

      const pool = new AccountSandboxPool({
        runtime,
        storage,
        governance,
        getUserSessionState: () => ({ activeCount: 1, lastActiveAt: now }),
        idleTimeoutMs: 2 * 3600_000,
        syncIntervalMs: 300_000,
        renewIntervalMs: 60_000,
        clock: () => now,
      })

      const observed: string[] = []
      const obs: PoolLifecycleObserver = {
        onStarted: (e) => { observed.push(`start:${e.user}:${e.handle.id}`) },
        onPaused: (e) => { observed.push(`pause:${e.user}:${e.runtimeSec}`) },
        onResumed: (e) => { observed.push(`resume:${e.user}:${e.handle.id}`) },
        onStopped: (e) => { observed.push(`stop:${e.user}:${e.reason}`) },
      }
      const unsub = pool.addObserver(obs)

      const opened = await pool.wake('alice')
      assert.equal(opened.handle.id, 'fw-sbx-1')
      assert.deepEqual(observed, ['start:alice:fw-sbx-1'])

      const snaps = pool.listActiveSnapshots()
      assert.equal(snaps.length, 1)
      assert.equal(snaps[0]?.user, 'alice')
      assert.equal(snaps[0]?.state, 'running')
      assert.equal(snaps[0]?.wsConnections, 0)

      const inspected = await pool.inspectSandbox('alice')
      assert.equal(inspected.localAttached, true)
      assert.equal(inspected.status.state, 'running')
      assert.equal(inspected.governance?.sandboxes?.[0]?.sandboxState, 'running')
      assert.equal(inspected.governance?.policy.idlePolicy, 'pause')

      // Advance 90s and forcePause
      now += 90_000
      const paused = await pool.forcePause('alice')
      assert.equal(paused.ok, true)
      assert.equal(paused.state, 'paused')
      assert.equal(pausedIds.has('fw-sbx-1'), true)
      assert.ok(observed.includes('pause:alice:90'))

      // Resume via wake()
      now += 30_000
      const resumed = await pool.wake('alice')
      assert.equal(resumed.handle.id, 'fw-sbx-1')
      assert.ok(observed.includes('resume:alice:fw-sbx-1'))

      // Unsubscribe observer before forceStop to verify detachment
      unsub()
      now += 60_000
      const stopped = await pool.forceStop('alice')
      assert.equal(stopped.ok, true)
      assert.equal(stopped.state, 'sleeping')
      assert.equal(destroyedIds.has('fw-sbx-1'), true)
      assert.equal(observed.some((e) => e.startsWith('stop:')), false)
      assert.equal(pool.listActiveSnapshots().length, 0)
    } finally {
      await db.close()
      await dsh.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('envdRelay blocks /init and root impersonation, injects auth headers, and closes idempotently', async () => {
    const receivedHeaders: Array<http.IncomingHttpHeaders> = []
    const upstreamProxy = http.createServer((req, res) => {
      receivedHeaders.push({ ...req.headers })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, url: req.url }))
    })
    await new Promise<void>((r) => upstreamProxy.listen(0, '127.0.0.1', r))
    const addr = upstreamProxy.address() as { port: number }
    const relay = await envdRelay(`http://127.0.0.1:${addr.port}`)

    try {
      // Unattached relay rejects with 400
      const preAttach = await fetch(`${relay.sandboxUrl}/files?username=user`)
      assert.equal(preAttach.status, 400)

      relay.attach({ sandboxId: 'sbx-99', trafficAccessToken: 'tok-traffic' }, 'tok-access')

      // /init and non-user usernames are strictly forbidden (403)
      const initRes = await fetch(`${relay.sandboxUrl}/init`, { method: 'POST' })
      assert.equal(initRes.status, 403)
      const rootRes = await fetch(`${relay.sandboxUrl}/files?username=root`)
      assert.equal(rootRes.status, 403)

      // Valid non-root user call injects per-sandbox credentials and strips x-api-key
      const okRes = await fetch(`${relay.sandboxUrl}/files?username=user`, {
        headers: { 'x-api-key': 'should-be-stripped' },
      })
      assert.equal(okRes.status, 200)
      assert.equal(receivedHeaders.length, 1)
      assert.equal(receivedHeaders[0]?.['x-access-token'], 'tok-access')
      assert.equal(receivedHeaders[0]?.['e2b-sandbox-id'], 'sbx-99')
      assert.equal(receivedHeaders[0]?.['e2b-sandbox-port'], '49983')
      assert.equal(receivedHeaders[0]?.['e2b-traffic-access-token'], 'tok-traffic')
      assert.equal(receivedHeaders[0]?.['x-api-key'], undefined)

      // Double close is idempotent
      relay.close()
      relay.close()
    } finally {
      relay.close()
      upstreamProxy.closeAllConnections()
      await new Promise<void>((r) => upstreamProxy.close(() => r()))
    }
  })
})
