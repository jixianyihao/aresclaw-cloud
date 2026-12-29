import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { openDatabase } from '../src/agent/db.js'
import { Files } from '../src/agent/files.js'
import { ApiError, Tasks } from '../src/agent/tasks.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import { createAresClawServer } from '../src/server/app.js'
import { createServerContext, PORTAL_CSP } from '../src/server/context.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { redactSecretText } from '../src/server/log.js'
import { GatewayMetrics } from '../src/server/metrics.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { S3Storage } from '../src/storage/s3.js'
import type { UserManifest } from '../src/storage/types.js'

const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

function makeSingleFileTarZst(name: string, body: Buffer): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = 0x30
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  const pad = (512 - (body.length % 512)) % 512
  return zstdCompressSync(Buffer.concat([header, body, Buffer.alloc(pad), Buffer.alloc(1024)]))
}

it('isolates corrupt schedules in Tasks.fireDue() without blocking healthy schedules', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-p1-sched-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })
  const tasks = new Tasks(db)

  // Insert one broken schedule (earlier due time) and one healthy schedule.
  await db.rows(
    `INSERT INTO ac_schedules(id,owner,ticket,payload,state,next_ms,created_ms)
     VALUES('bad-sched','client:a','t-bad',?,'active',1000,1000)`,
    JSON.stringify({ prompt: 'hi', mode: 'batch', outputs: [], inputs: [], cron: '* * * * *', timezone: 'Mars/Olympus' }),
  )
  await db.rows(
    `INSERT INTO ac_schedules(id,owner,ticket,payload,state,next_ms,created_ms)
     VALUES('good-sched','client:b','t-good',?,'active',2000,2000)`,
    JSON.stringify({ prompt: 'ok', mode: 'batch', outputs: [], inputs: [], cron: '0 * * * *', timezone: 'Asia/Shanghai' }),
  )

  await tasks.fireDue()

  const [bad] = await db.rows<{ state: string; next_ms: number | null }>('SELECT state,next_ms FROM ac_schedules WHERE id=?', 'bad-sched')
  assert.equal(bad?.state, 'error')
  assert.equal(bad?.next_ms, null)

  const runs = await db.rows<{ owner: string; schedule_id: string }>('SELECT owner,schedule_id FROM ac_runs')
  assert.equal(runs.length, 1)
  assert.equal(runs[0]?.schedule_id, 'good-sched')
  assert.equal(runs[0]?.owner, 'client:b')
})

it('collects outputs atomically without leaving orphan objects when a later output is missing', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-p1-files-'))
  t.after(() => dir.remove())
  const storage = new LocalFsStorage(dir.path)
  const files = new Files(storage)
  const archive = makeSingleFileTarZst('report.txt', Buffer.from('done'))
  const runtime = {
    provider: 'local',
    control: { exportArchive: async () => archive },
  } as unknown as SandboxRuntime
  const handle = { id: 'h1', user: 'alice' } as SandboxHandle

  await assert.rejects(
    files.collect('client:alice', ['report.txt', 'missing.txt'], runtime, handle),
    (err: unknown) => err instanceof ApiError && err.status === 422 && err.message === 'output-not-found',
  )
  assert.deepEqual(await storage.list('artifacts/'), [])

  // Valid set saves cleanly.
  const saved = await files.collect('client:alice', ['report.txt'], runtime, handle)
  assert.equal(saved.length, 1)
  assert.equal(saved[0]?.name, 'report.txt')
})

it('supports independent S3 checksums and conditionalPut capability overrides for OceanStor Pacific 8.2', async t => {
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  let sawConditionalHeader = false
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (req.method === 'PUT') {
      // Reject AWS 2022 Flexible Checksums while enforcing 2024 PutObject conditional headers.
      if (req.headers['x-amz-checksum-sha256']) return res.writeHead(501).end('ChecksumNotImplemented')
      if (req.headers['if-none-match'] === '*') {
        sawConditionalHeader = true
        if (objects.has(pathname)) return res.writeHead(412).end()
      }
      if (req.headers['if-match']) {
        sawConditionalHeader = true
        if (objects.get(pathname)?.headers.etag !== req.headers['if-match']) return res.writeHead(412).end()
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
  const saved = await s3.put('users/alice/a1', payload, 'file.bin')
  assert.equal(saved.sha256, digest(payload))
  assert.equal((await s3.uploadedArtifact('users/alice/a1'))?.name, 'file.bin')

  const manifest: UserManifest = {
    schemaVersion: 1, user: 'alice', revision: 1, updatedAt: 1, reason: 'manual',
    indexBlob: { key: 'i', bytes: 2, sha256: digest(Buffer.from('{}')) },
    workspaceBlob: { key: 'workspace:disabled', bytes: 0, sha256: '' },
    dshStateBlob: { key: 'd', bytes: 0, sha256: '' },
  }
  await s3.putManifestIfRevision('users/alice/manifest.json', manifest, 0)
  await s3.putManifestIfRevision('users/alice/manifest.json', { ...manifest, revision: 2 }, 1)
  assert.equal(sawConditionalHeader, true)

  const grant = await s3.presign({ key: 'users/alice/artifacts/s1/x', bytes: payload.length, sha256: digest(payload) }, 'PUT', 'f.bin')
  assert.ok(grant)
  assert.equal(grant.headers['if-none-match'], '*')
  assert.equal(grant.headers['x-amz-checksum-sha256'], undefined)

  // Verify loadConfig granular override parsing.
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

it('keeps /_ac/metrics readable during drain, exposes business metrics, respects presignEnabled CSP and redacts secrets', async t => {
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
  obs.onSynced?.({ user: 'alice', sandboxId: 'alice', manifest: {} as UserManifest, index: null, oversizedSkippedCount: 0, nextWakeAt: null, syncedAt: Date.now() })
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

  // When presignEnabled=false, portalCsp must not include the S3 endpoint.
  const ctx = createServerContext({ config, accounts, sessions, storage, pool })
  assert.equal(ctx.portalCsp, PORTAL_CSP)

  const server = createAresClawServer({
    config, accounts, sessions, storage, pool, lifecycle, metrics,
    getQueueMetrics: async () => ({ queuedRuns: 3, oldestQueuedRunAgeSec: 42 }),
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port

  // Put server into draining state; /_ac/metrics must still return 200 with draining=1!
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
  assert.match(text, /aresclaw_queued_runs 3/)
  assert.match(text, /aresclaw_oldest_queued_run_age_seconds 42/)

  // Expanded secret redaction check.
  const raw = 'rest:https://alice:topsecret@backup.local/a e2b-traffic-access-token:abc123 x-ares-token=xyz789 x-api-key:key999 ac_mp_deadbeef12345678'
  const clean = redactSecretText(raw)
  for (const secret of ['topsecret', 'abc123', 'xyz789', 'key999', 'deadbeef12345678']) {
    assert.equal(clean.includes(secret), false, `Secret leaked in: ${clean}`)
  }
})
