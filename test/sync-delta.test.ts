import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprint } from '../guest/archive.mjs'
import { packDirToTarZst } from '../src/storage/archive.js'
import { S3Storage } from '../src/storage/s3.js'
import type { UserIndex } from '../src/storage/types.js'
import { openDatabase } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { AccountSandboxPool, userManifestKey } from '../src/runtime/pool.js'
import { EnvdControl } from '../src/runtime/envd-control.js'
import type { SandboxHandle, SandboxRuntime } from '../src/runtime/types.js'
import type { Sandbox } from 'e2b'

it('only exports changed archive groups, repairs lost objects, and includes final writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ares-sync-'))
  const project = join(root, 'work')
  const home = join(root, 'home')
  const session = join(home, 'sessions', 'space', 'sample')
  const log = join(session, 'session.v1.jsonl')
  await mkdir(project)
  await mkdir(session, { recursive: true })
  await writeFile(join(project, 'doc.txt'), 'file')
  const blobs = new Map<string, Buffer>()
  const calls: string[] = []
  const exports: string[] = []
  let failPublish = false
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname
    if (path === '/') return res.writeHead(302, { 'set-cookie': 'dsh=t; Path=/' }).end()
    if (path === '/api/workspace/create') {
      res.end(JSON.stringify({ result: { ok: true, value: { workspace: { id: 'work' } } } }))
      return
    }
    const key = path.slice('/backup/'.length)
    calls.push(req.method + ' ' + key)
    if (req.method === 'PUT') {
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      if (failPublish && key.endsWith('/manifest.json')) return res.writeHead(412).end()
      blobs.set(key, Buffer.concat(parts))
    }
    const bytes = blobs.get(key)
    if (!bytes) return res.writeHead(404).end()
    res.setHeader('ETag', '"' + createHash('sha256').update(bytes).digest('hex') + '"')
    if (req.method !== 'PUT') res.setHeader('Content-Length', bytes.length)
    res.end(req.method === 'GET' ? bytes : undefined)
  })
  const db = await openDatabase(join(root, 'db'))
  const sandboxes = new Sandboxes(db)
  await sandboxes.ensure()
  await sandboxes.setPolicy('a', policyForMode('kill'), 0)
  await sandboxes.setPolicy('b', policyForMode('kill'), 0)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    await rm(root, { recursive: true, force: true })
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port
  const storage = new S3Storage({ endpoint: url, bucket: 'backup', region: 'us-east-1', prefix: '',
    forcePathStyle: true, accessKeyId: 'fixture', secretAccessKey: 'fixture' })
  let legacy = false
  let transient = false
  const runtime: SandboxRuntime = {
    provider: 'local',
    async create(user) {
      return { id: 'box-' + user, user, provider: 'local', cubeSandboxId: 'box-' + user, serviceUrl: url,
        serviceToken: 'fixture', workDir: project, dshHome: home, createdAt: 1, renewedAt: 1 }
    },
    async destroy() {}, async extend() { return true },
    control: {
      async startDshAndWait() { return { dshPid: 22, launchPath: '/?token=x' } },
      async stopDsh() { await rm(log, { force: true }) },
      async fingerprint() {
        const fp = await fingerprint(project, home)
        return legacy ? { fingerprint: fp.fingerprint, workEntries: fp.workEntries, dshEntries: fp.dshEntries } : fp
      },
      async exportArchive(h, target) {
        exports.push(target)
        if (target === 'workspace' && transient) {
          transient = false
          const path = join(h.workDir, 'transient.txt')
          await writeFile(path, 'exists only during export')
          const archive = await packDirToTarZst(h.workDir)
          await rm(path)
          return archive
        }
        return packDirToTarZst(target === 'workspace' ? h.workDir : h.dshHome)
      },
      async importArchive() {},
    },
  }
  const pool = new AccountSandboxPool({
    sandboxes,
    runtime, storage, getUserSessionState: () => ({activeCount: 1, lastActiveAt: 1}),
    idleTimeoutMs: 30_000, syncIntervalMs: 30_000, renewIntervalMs: 60_000,
  })
  await pool.wake('a')
  const first = (await pool.sync('a'))!
  assert.deepEqual(exports.splice(0), ['workspace', 'dsh-state'])
  calls.length = 0
  assert.equal((await pool.sync('a', 'periodic'))!.revision, first.revision)
  assert.equal(calls.filter(c => c.startsWith('HEAD ')).length, 3)
  assert.ok(!calls.includes('GET ' + first.indexBlob.key))
  calls.length = 0
  await writeFile(log, '{"type":"session","id":"sample"}\n')
  const second = (await pool.sync('a', 'periodic'))!
  assert.deepEqual(exports.splice(0), ['dsh-state'])
  assert.deepEqual(second.workspaceBlob, first.workspaceBlob)
  assert.ok(calls.includes('HEAD ' + first.workspaceBlob.key))
  assert.ok(!calls.includes('GET ' + first.workspaceBlob.key))
  assert.ok(!calls.some(x => x.startsWith('PUT ') && x.endsWith('/workspace.tar.zst')))
  let index = (await storage.getJson<UserIndex>(second.indexBlob.key))!
  assert.equal(index.files[0]!.path, 'doc.txt')
  assert.equal(index.sessions[0]!.sessionId, 'sample')

  await rm(join(project, 'doc.txt'))
  const third = (await pool.sync('a'))!
  assert.deepEqual(exports.splice(0), ['workspace'])
  assert.deepEqual(third.dshStateBlob, second.dshStateBlob)
  index = (await storage.getJson<UserIndex>(third.indexBlob.key))!
  assert.deepEqual(index.files, [])
  assert.equal(index.sessions[0]!.sessionId, 'sample')
  blobs.delete(third.workspaceBlob.key)
  transient = true
  const fourth = (await pool.sync('a', 'periodic'))!
  assert.deepEqual(exports.splice(0), ['workspace'])
  assert.notEqual(fourth.workspaceBlob.key, third.workspaceBlob.key)
  assert.equal((await storage.getJson<UserIndex>(fourth.indexBlob.key))!.files[0]!.path, 'transient.txt')
  const afterRemoval = (await pool.sync('a', 'periodic'))!
  assert.deepEqual(exports.splice(0), ['workspace'])
  assert.deepEqual((await storage.getJson<UserIndex>(afterRemoval.indexBlob.key))!.files, [])
  blobs.set(afterRemoval.indexBlob.key, Buffer.from('corrupt'))
  const repaired = (await pool.sync('a', 'periodic'))!
  assert.deepEqual(exports.splice(0), ['workspace', 'dsh-state'])
  const beforeConflict = blobs.get(userManifestKey('a'))
  await writeFile(join(project, 'retry.txt'), 'retry')
  failPublish = true
  await assert.rejects(pool.sync('a'), /revision|conflict/i)
  assert.deepEqual(blobs.get(userManifestKey('a')), beforeConflict)
  failPublish = false
  const retry = (await pool.sync('a'))!
  assert.deepEqual(exports.splice(0), ['workspace', 'workspace'])
  assert.equal(retry.revision, repaired.revision + 1)

  await pool.wake('b')
  const other = (await pool.sync('b'))!
  assert.deepEqual(exports.splice(0), ['workspace', 'dsh-state'])
  assert.match(other.workspaceBlob.key, /^users\/b\//)
  blobs.set(userManifestKey('b'), Buffer.from(JSON.stringify(retry)))
  await assert.rejects(pool.sync('b'), /owner/)
  blobs.set(userManifestKey('b'), Buffer.from(JSON.stringify(other)))
  legacy = true
  await pool.sync('b')
  assert.deepEqual(exports.splice(0), ['workspace', 'dsh-state'])
  legacy = false

  const final = (await pool.sleep('a', 'sleep'))!
  assert.deepEqual(exports.splice(0), ['dsh-state'])
  assert.deepEqual(final.workspaceBlob, retry.workspaceBlob)
  index = (await storage.getJson<UserIndex>(final.indexBlob.key))!
  assert.deepEqual(index.sessions, [])
  assert.equal(index.files[0]!.path, 'retry.txt')
})

it('applies the configured per-archive limit before envd transfer in both directions', async () => {
  const control = new EnvdControl('guest', 3)
  const handle = { workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud' } as SandboxHandle
  let reads = 0, writes = 0, removed = 0, size = 4
  control.attach(handle, {
    commands: { async run(cmd: string) { assert.match(cmd, /fsp\.stat\('/); return { stdout: String(size) } } },
    files: {
      async read() { reads++; return Buffer.alloc(3) },
      async write() { writes++ },
      async remove() { removed++ },
    },
  } as unknown as Sandbox, {})
  await assert.rejects(control.exportArchive(handle, 'workspace'), /workspace archive 4 bytes exceeds ARES_MAX_ARCHIVE_BYTES=3/)
  await assert.rejects(control.importArchive(handle, 'dsh-state', Buffer.alloc(4)), /dsh-state archive 4 bytes exceeds/)
  assert.equal(reads + writes, 0)
  assert.equal(removed, 1)
  size = 3
  assert.equal((await control.exportArchive(handle, 'workspace')).length, 3)
  assert.equal(reads, 1)
  assert.equal(removed, 2)
  assert.throws(() => new EnvdControl('guest', 0), /Invalid ARES_MAX_ARCHIVE_BYTES/)
})
