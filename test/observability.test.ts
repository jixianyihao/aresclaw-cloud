import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import type { SandboxRuntime } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { redactSecretText } from '../src/server/log.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import type { GatewayCache } from '../src/storage/redis.js'

it('redacts tokens, cookies and credentials in structured error text', () => {
  const text = 'Auth failed: Bearer secret-jwt-12345 Basic dXNlcjpwYXNz cookie w3-sso=abc123; acaccess=xyz999 https://idp.test/cb?code=mycode&token=mytok password=hunter2'
  const clean = redactSecretText(text)
  for (const leaked of ['secret-jwt-12345', 'dXNlcjpwYXNz', 'abc123', 'xyz999', 'mycode', 'mytok', 'hunter2']) {
    assert.equal(clean.includes(leaked), false, `should redact ${leaked}: ${clean}`)
  }
  assert.match(clean, /Bearer \[redacted\]/)
  assert.match(clean, /w3-sso=\[redacted\]/)
})

it('reports DB readiness in /_ac/ready and exposes minimal Prometheus /_ac/metrics', async (t) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'ac-obs-'))
  const storage = new LocalFsStorage(join(root.path, 'storage'))
  const accounts = new AccountStore()
  accounts.addPlaintextForDev('alice', 'pass123456')
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const lifecycle = new GatewayLifecycle()

  let dbHealthy = true
  let circuitOpen = false
  let redisErrors = 0
  const cache: GatewayCache = {
    async getRoute() { return null },
    async setRoute() {},
    async delRoute() {},
    async touchActivity() {},
    async getActivity() { return null },
    async getActivities() { return new Map() },
    async checkRateLimit() { return false },
    async tryAcquireLock() { return true },
    async renewLock() { return true },
    async releaseLock() {},
    async getString() { return null },
    async setString() { return true },
    async delKey() {},
    isCircuitOpen: () => circuitOpen,
    errorTotal: () => redisErrors,
    async close() {},
  }

  const runtime: SandboxRuntime = {
    provider: 'local',
    async create(user) {
      return {
        id: 'local-1', user, provider: 'local', serviceUrl: 'http://127.0.0.1:9', serviceToken: 'tok',
        workDir: '/workspace/project', dshHome: '/dsh', createdAt: Date.now(), renewedAt: Date.now(),
      }
    },
    control: {
      async startDshAndWait() { return { launchPath: '/?token=ok', dshPid: 1 } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'fp', workEntries: 0, dshEntries: 0 } },
      async exportArchive() { return zstdCompressSync(Buffer.alloc(128)) },
      async importArchive() {},
    },
    async extend() { return true },
    async destroy() {},
  }
  const pool = new AccountSandboxPool({
    runtime, storage, getUserSessionState: (u) => sessions.getUserState(u),
    idleTimeoutMs: 60_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
  })
  const config = { ...loadConfig(), webAssets: undefined }
  const server = createAresClawServer({
    config, accounts, sessions, storage, pool, lifecycle, cache,
    adminToken: 'admin-secret',
    checkReady: async () => dbHealthy,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  t.after(() => {
    server.closeAllConnections()
    server.close()
    root.remove()
  })

  // Readiness reflects DB availability while liveness /_ac/health stays 200.
  assert.equal((await fetch(origin + '/_ac/ready')).status, 200)
  dbHealthy = false
  const degraded = await fetch(origin + '/_ac/ready')
  assert.equal(degraded.status, 503)
  assert.equal(((await degraded.json()) as { reason: string }).reason, 'database-unavailable')
  assert.equal((await fetch(origin + '/_ac/health')).status, 200)
  dbHealthy = true

  // /_ac/metrics reuses adminToken when set, and exposes concise Prometheus counters/gauges.
  assert.equal((await fetch(origin + '/_ac/metrics')).status, 401)
  circuitOpen = true
  redisErrors = 4
  const metricsRes = await fetch(origin + '/_ac/metrics', { headers: { authorization: 'Bearer admin-secret' } })
  assert.equal(metricsRes.status, 200)
  assert.match(metricsRes.headers.get('content-type') || '', /text\/plain/)
  const body = await metricsRes.text()
  assert.match(body, /aresclaw_http_requests_total\{group="health",status_class="5xx"\} 1/)
  assert.match(body, /aresclaw_redis_circuit_open 1/)
  assert.match(body, /aresclaw_redis_errors_total 4/)
  assert.match(body, /aresclaw_active_sandboxes_local 0/)
  assert.match(body, /aresclaw_process_rss_bytes \d+/)

  // When no adminToken is set (isolated internal scrape), /_ac/metrics works directly.
  const openServer = createAresClawServer({ config, accounts, sessions, storage, pool })
  openServer.listen(0, '127.0.0.1')
  await once(openServer, 'listening')
  const openOrigin = 'http://127.0.0.1:' + (openServer.address() as AddressInfo).port
  t.after(() => { openServer.closeAllConnections(); openServer.close() })
  assert.equal((await fetch(openOrigin + '/_ac/metrics')).status, 200)
})
