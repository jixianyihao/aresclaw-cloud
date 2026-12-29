import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import type { SandboxHandle } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { createServerContext, PORTAL_CSP } from '../src/server/context.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { GatewayMetrics } from '../src/server/metrics.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { S3Storage } from '../src/storage/s3.js'

const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

it('supports independent S3 checksums and conditionalPut capability overrides for OceanStor Pacific 8.2', async t => {
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  let sawConditionalHeader = false
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (req.method === 'PUT') {
      if (req.headers['x-amz-checksum-sha256']) return res.writeHead(501).end('ChecksumNotImplemented')
      if (req.headers['if-none-match'] === '*') {
        sawConditionalHeader = true
        if (objects.has(pathname)) return res.writeHead(412).end()
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      const etag = `"${digest(body).slice(0, 12)}"`
      const headers: Record<string, string> = { etag, 'content-length': String(body.length) }
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string' && k.startsWith('x-amz-meta-')) headers[k] = v
      }
      objects.set(pathname, { data: body, headers })
      return res.writeHead(200, { etag }).end()
    }
    if (req.method === 'HEAD' && req.headers['x-amz-checksum-mode']) return res.writeHead(501).end()
    const obj = objects.get(pathname)
    if (!obj) return res.writeHead(404).end()
    res.writeHead(200, obj.headers).end(req.method === 'HEAD' ? undefined : obj.data)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port

  const s3 = new S3Storage({
    endpoint, region: 'us-east-1', bucket: 'b', prefix: 'p/', forcePathStyle: true,
    accessKeyId: 'k', secretAccessKey: 's', compat: 'standard', checksums: false, conditionalPut: true,
  })
  const payload = Buffer.from('oceanstor-data')
  const saved = await s3.put('users/alice/sandboxes/alice/a1', payload, 'file.bin')
  assert.equal(saved.sha256, digest(payload))
  assert.equal((await s3.uploadedArtifact('users/alice/sandboxes/alice/a1'))?.name, 'file.bin')

  const grant = await s3.presign({ key: 'users/alice/sandboxes/alice/artifacts/s1/x', bytes: payload.length, sha256: digest(payload) }, 'PUT', 'f.bin')
  assert.ok(grant)
  assert.equal(grant.headers['if-none-match'], '*')
  assert.equal(grant.headers['x-amz-checksum-sha256'], undefined)
  assert.equal((await fetch(grant.url, { method: 'PUT', headers: grant.headers, body: payload })).status, 200)
  assert.equal(sawConditionalHeader, true)

  const prev = { ...process.env }
  t.after(() => {
    for (const k of ['ARES_STORAGE_MODE', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'ARES_S3_COMPAT', 'ARES_S3_CHECKSUMS', 'ARES_S3_CONDITIONAL_PUT', 'ARES_S3_PRESIGN']) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  })
  process.env.ARES_STORAGE_MODE = 's3'
  process.env.S3_BUCKET = 'b'
  process.env.S3_ACCESS_KEY = 'k'
  process.env.S3_SECRET_KEY = 's'
  process.env.ARES_S3_COMPAT = 'basic'
  process.env.ARES_S3_CONDITIONAL_PUT = '1'
  process.env.ARES_S3_PRESIGN = '0'
  const cfg = loadConfig()
  assert.equal(cfg.s3?.checksums, false)
  assert.equal(cfg.s3?.conditionalPut, true)
  assert.equal(cfg.s3?.presignEnabled, false)
})

it('keeps /_ac/metrics readable during drain, exposes business metrics, and respects presignEnabled CSP', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-p1-metrics-'))
  t.after(() => dir.remove())
  const accounts = new AccountStore()
  accounts.addPlaintextForDev('alice', 'pass')
  const sessions = new SessionStore({ ttlMs: 3600_000, cookieSecure: false })
  const storage = new LocalFsStorage(dir.path)
  const lifecycle = new GatewayLifecycle()
  const metrics = new GatewayMetrics()
  const obs = metrics.lifecycleObserver()
  obs.onStarted?.({ user: 'alice', sandboxId: 'alice', handle: {} as SandboxHandle, leaseEpoch: 1, bootMs: 2500, at: Date.now() })
  obs.onResumed?.({ user: 'alice', sandboxId: 'alice', handle: {} as SandboxHandle, bootMs: 400, countBoot: true, at: Date.now() })
  obs.onSynced?.({ user: 'alice', sandboxId: 'alice', snapshotId: 'snap1', created: true, oversizedSkippedCount: 0, nextWakeAt: null, syncedAt: Date.now() })
  obs.onSynced?.({ user: 'alice', sandboxId: 'alice', snapshotId: 'snap1', created: false, oversizedSkippedCount: 0, nextWakeAt: null, syncedAt: Date.now() })
  obs.onError?.({ user: 'alice', sandboxId: 'alice', error: 'shutdown-checkpoint-failed', at: Date.now() })
  metrics.recordQuotaRejection()

  const config = {
    ...loadConfig(),
    s3: {
      endpoint: 'https://oceanstor.internal:8080',
      region: 'us-east-1', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's',
      prefix: 'p/', forcePathStyle: true, presignEnabled: false,
    },
  }
  const pool = {
    listActiveSnapshots: () => [],
    addObserver: () => () => {},
  } as unknown as AccountSandboxPool

  const ctx = createServerContext({ config, accounts, sessions, storage, pool })
  assert.equal(ctx.portalCsp, PORTAL_CSP)

  const server = createAresClawServer({
    config, accounts, sessions, storage, pool, lifecycle, metrics,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port

  await lifecycle.drain(50)
  const res = await fetch(origin + '/_ac/metrics')
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /aresclaw_gateway_draining 1/)
  assert.match(text, /aresclaw_sandbox_boot_duration_seconds_count\{kind="cold"\} 1/)
  assert.match(text, /aresclaw_sandbox_boot_duration_seconds_count\{kind="resume"\} 1/)
  assert.match(text, /aresclaw_backup_events_total\{result="ok"\} 1/)
  assert.match(text, /aresclaw_backup_events_total\{result="error"\} 1/)
  assert.match(text, /aresclaw_quota_rejections_total 1/)
})
