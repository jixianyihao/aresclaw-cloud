import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import type { Sandbox } from 'e2b'
import { Files, MAX_FILE } from '../src/agent/files.js'
import { buildCheckpoint } from '../src/runtime/checkpoint.js'
import { EnvdControl } from '../src/runtime/envd-control.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { userManifestKey } from '../src/runtime/pool.js'
import type { GuestControl, SandboxHandle } from '../src/runtime/types.js'
import { handlePresign } from '../src/server/presign.js'
import { extractFileFromTarZst, packDirToTarZst } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { presignArchive } from '../src/storage/presign.js'
import { tryUploadUserState } from '../src/storage/presign-envd.js'
import { S3Storage } from '../src/storage/s3.js'
import type { UserManifest } from '../src/storage/types.js'
import { loadUserState, saveUserState } from '../src/storage/user-state.js'

// Always sign for the fixture, even on a workstation configured for an external S3 endpoint.
delete process.env.ARES_S3_PRESIGN_ENDPOINT
const data = Buffer.from('direct transfer')
const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')
const input = { name: '结果.txt', bytes: data.length, sha256: digest(data) }
const config = {
  bucket: 'test-bucket', region: 'us-east-1', prefix: 'tenant prefix/', forcePathStyle: true,
  accessKeyId: 'offline-test', secretAccessKey: 'offline-test-secret',
}

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

// Exercise real SDK HEAD/GET/PUT and browser-style requests against a loopback object store.
async function store(t: TestContext) {
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  const endpoint = await listen(t, createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (req.method === 'PUT') {
      if (objects.has(pathname) && req.headers['if-none-match'] === '*') return res.writeHead(412).end()
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      if ((!req.headers.authorization || req.headers['x-amz-checksum-sha256']) &&
          req.headers['x-amz-checksum-sha256'] !== Buffer.from(digest(body), 'hex').toString('base64')) {
        return res.writeHead(400).end()
      }
      const headers: Record<string, string> = { etag: '"object"', 'content-length': String(body.length) }
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && /^x-amz-(meta-|checksum-)/.test(name)) headers[name] = value
      }
      objects.set(pathname, { data: body, headers })
      return res.writeHead(200, { etag: headers.etag! }).end()
    }
    const obj = objects.get(pathname)
    if (!obj) return res.writeHead(404).end()
    res.writeHead(200, obj.headers).end(req.method === 'HEAD' ? undefined : obj.data)
  }))
  return new S3Storage({ ...config, endpoint })
}

test('web signs only same-origin POSTs and the caller/session owns the resulting artifact', async t => {
  const storage = await store(t)
  const origin = await listen(t, createServer(async (req, res) => {
    const handled = await handlePresign(req, res, new URL(req.url!, origin), 'alice', storage)
    if (!handled) res.writeHead(404).end()
  }))
  const post = (body: unknown, source = origin) => fetch(origin + '/_ac/api/artifacts/presign', {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const upload = { ...input, sessionId: 's1' }
  assert.equal((await post(upload, 'https://untrusted.invalid')).status, 403)
  assert.equal((await post({ ...upload, key: 'users/bob' })).status, 400)
  assert.equal((await post({ ...upload, sessionId: '../s2' })).status, 400)
  assert.equal((await post({ ...upload, bytes: MAX_FILE + 1 })).status, 413)
  assert.equal((await post({ ...upload, sha256: 'abc' })).status, 400)
  assert.equal((await post({ ...upload, name: 'x'.repeat(4096) })).status, 413)
  const result = await post(upload)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  const grant = await result.json()
  const url = new URL(grant.url)
  assert.equal(url.pathname, '/test-bucket/tenant%20prefix/users/alice/artifacts/s1/' + grant.id)
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300')
  assert.match(url.searchParams.get('X-Amz-Signature')!, /^[0-9a-f]{64}$/)
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'),
    'content-length;content-type;host;if-none-match;x-amz-checksum-sha256;x-amz-meta-filename;x-amz-meta-sha256')
  assert.equal(grant.headers['if-none-match'], '*')
  assert.ok(!JSON.stringify(grant).includes(config.secretAccessKey))
  const get = { id: grant.id, sessionId: 's1' }
  assert.equal((await post(get)).status, 404)
  const put = () => fetch(grant.url, { method: grant.method, headers: grant.headers, body: data })
  assert.equal((await put()).status, 200)
  assert.equal((await put()).status, 412)
  assert.equal((await post({ ...get, sessionId: 's2' })).status, 404)
  await assert.rejects(new Files(storage).presign('bob', get, true), /unknown-artifact/)
  const download = await (await post(get)).json()
  assert.equal(download.name, input.name)
  assert.equal(download.method, 'GET')
  assert.equal(download.headers['if-match'], '"object"')
  assert.match(new URL(download.url).searchParams.get('response-content-disposition')!, /^attachment;/)
  assert.equal(await (await fetch(download.url, { headers: download.headers })).text(), data.toString())
})

test('web presign isolates artifacts per sandbox and allows sandbox subdomain origins', async t => {
  const storage = await store(t)
  const origin = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url!, origin)
    const ws = url.searchParams.get('sandbox_id') || 'alice'
    const handled = await handlePresign(req, res, url, 'alice', storage, {
      sandboxId: ws,
      expectedOrigin: 'https://portal.example.test',
      workspaceDomain: 'ws.example.test',
    })
    if (!handled) res.writeHead(404).end()
  }))
  const post = (ws: string, body: unknown, source = `https://${ws}.ws.example.test`) =>
    fetch(`${origin}/_ac/api/artifacts/presign?sandbox_id=${ws}`, {
      method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
  const upload = { ...input, sessionId: 's1' }
  assert.equal((await post('ws-proj1', upload, 'https://evil.invalid')).status, 403)
  const res = await post('ws-proj1', upload)
  assert.equal(res.status, 200)
  const grant = await res.json()
  assert.equal(new URL(grant.url).pathname, '/test-bucket/tenant%20prefix/users/alice/workspaces/ws-proj1/artifacts/s1/' + grant.id)
  assert.equal((await fetch(grant.url, { method: grant.method, headers: grant.headers, body: data })).status, 200)
  // Sandbox B cannot download sandbox A's artifact even with the same sessionId & artifact id.
  assert.equal((await post('ws-proj2', { id: grant.id, sessionId: 's1' })).status, 404)
  assert.equal((await post('ws-proj1', { id: grant.id, sessionId: 's1' })).status, 200)
})

test('direct SDK input is readable by the original client and generated outputs are downloadable', async t => {
  const files = new Files(await store(t))
  const owner = 'client:alice'
  const upload = await files.presign(owner, input)
  assert.equal((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: data })).status, 200)
  assert.deepEqual((await files.read(owner, upload.id)).data, data)
  await assert.rejects(files.presign('another-client:alice', { id: upload.id }), /unknown-artifact/)
  const output = await files.save(owner, input.name, data)
  const download = await files.presign(owner, { id: output.id })
  assert.equal(await (await fetch(download.url, { headers: download.headers })).text(), data.toString())
  await assert.rejects(files.presign(owner, { ...input, name: '../secret' }), /invalid-filename/)
})

test('a rebuilt sandbox reads pre-migration S3 files, skills and sessions without renaming archive keys', async t => {
  const storage = await store(t)
  const root = await mkdtemp(join(tmpdir(), 'ac-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const prefix = 'users/alice/workspaces/ws-old'
  const journal = 'sessions/p/s1/meta.json'
  const skill = 'skills/saved/SKILL.md'
  for (const file of [journal, skill]) {
    const path = join(root, 'dsh', file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, file)
  }
  await mkdir(join(root, 'files'))
  await writeFile(join(root, 'files', 'report.txt'), 'report.txt')
  const archive = await packDirToTarZst(join(root, 'dsh'))
  const { dshStateBlob, sessionBlobs } = await saveUserState(storage, 'alice', 'v4', archive, true, null, { sandboxId: 'ws-old' })
  assert.equal(dshStateBlob.key, prefix + '/profile/v4.tar.zst')
  assert.equal(sessionBlobs[0]?.key, prefix + '/sessions/s1/v4.tar.zst')
  await storage.putJson(prefix + '/manifest.json', {
    schemaVersion: 1, user: 'alice', sandboxId: '0123456789ab', revision: 4, updatedAt: 1, reason: 'sleep',
    workspaceBlob: await storage.put(prefix + '/revs/v4/workspace.tar.zst', await packDirToTarZst(join(root, 'files'))),
    dshStateBlob, sessionBlobs,
    indexBlob: await storage.putJson(prefix + '/revs/v4/index.json', { revision: 4, sessions: [], files: [] }),
  })
  const handle = { id: 'vm-new', user: 'alice', sandboxId: 'ws-old', cubeSandboxId: 'vm-new' } as SandboxHandle
  const key = userManifestKey(handle.user, handle.sandboxId)
  const prevManifest = (await storage.getJson<UserManifest>(key))!
  const files = (await storage.get(prevManifest.workspaceBlob.key))!
  const state = await loadUserState(storage, prevManifest, true, handle)
  assert.equal(extractFileFromTarZst(files, 'report.txt')?.toString(), 'report.txt')
  for (const path of [journal, skill]) assert.equal(extractFileFromTarZst(state, path)?.toString(), path)
  const next = (await buildCheckpoint({
    storage, handle, prevManifest, reason: 'manual', updatedAt: 2, policy: policyForMode('pause'),
    fp: { fingerprint: 'after', workEntries: 1, dshEntries: 2 },
    control: { async exportArchive(_, target) { return target === 'workspace' ? files : state } } as GuestControl,
  }))!
  await storage.putManifestIfRevision(key, next.manifest, next.expectedRevision)
  const current = (await storage.getJson<UserManifest>(prefix + '/manifest.json'))!
  assert.equal(current.sandboxId, 'ws-old')
  assert.equal(current.cubeSandboxId, 'vm-new')
  assert.equal(current.revision, 5)
  assert.ok(current.indexBlob.key.startsWith(prefix + '/revs/'))
  assert.deepEqual(await storage.get(prevManifest.workspaceBlob.key), files)
  assert.deepEqual(await loadUserState(storage, current, true, handle), state)
  assert.equal(await storage.get('users/alice/manifest.json'), null)
})

test('only a scoped profile or session archive can receive a grant', async () => {
  const storage = new S3Storage({ ...config, endpoint: 'https://s3.example.test', forcePathStyle: false })
  const ref = { key: 'users/alice/profile/rev-1.tar.zst', bytes: data.length, sha256: digest(data) }
  const grant = await presignArchive(storage, 'alice', ref, 'GET')
  assert.equal(new URL(grant!.url).hostname, 'test-bucket.s3.example.test')
  await assert.rejects(presignArchive(storage, 'bob', ref, 'PUT'), /scope/)
  await assert.rejects(presignArchive(storage, 'alice', { ...ref, key: 'users/alice/manifest.json' }, 'PUT'), /scope/)
  await assert.rejects(presignArchive(storage, 'alice', ref, 'PUT', 1), /scope/)
  // Sandbox archive keys require matching sandboxId scope.
  const wsRef = { key: 'users/alice/workspaces/ws-proj1/sessions/s1/rev-1.tar.zst', bytes: data.length, sha256: digest(data) }
  const wsGrant = await presignArchive(storage, 'alice', wsRef, 'PUT', 1024 * 1024, 'ws-proj1')
  assert.ok(wsGrant?.url.includes('/users/alice/workspaces/ws-proj1/sessions/s1/rev-1.tar.zst'))
  await assert.rejects(presignArchive(storage, 'alice', wsRef, 'PUT'), /scope/)
  await assert.rejects(presignArchive(storage, 'alice', wsRef, 'PUT', 1024 * 1024, 'ws-other'), /scope/)
  await assert.rejects(presignArchive(storage, 'bob', wsRef, 'PUT', 1024 * 1024, 'ws-proj1'), /scope/)
  const fs = new LocalFsStorage('.')
  assert.equal(await presignArchive(fs, 'alice', ref, 'PUT'), undefined)
  await assert.rejects(new Files(fs).presign('client:', input), /presign-unavailable/)
  const http = new S3Storage({ ...config, endpoint: 'http://s3.example.test' })
  assert.equal(await presignArchive(http, 'alice', ref, 'PUT'), undefined)
})

test('envd receives grants in a temporary file, verifies uploaded bytes and rejects transient sessions', async t => {
  const storage = await store(t)
  const body = zstdCompressSync(Buffer.alloc(1024))
  const profile = { name: 'profile.tar.zst', bytes: body.length, sha256: digest(body) }
  const parts = [profile, { ...profile, name: 's-a.tar.zst', sessionId: 'a' }]
  let grants: { grant: { url: string; headers: Record<string, string> } }[] = []
  let cleaned = 0
  const sandbox = { files: {
    write: async (_path: string, json: string) => { grants = JSON.parse(json) },
    remove: async () => { cleaned++ },
  } } as unknown as Sandbox
  const execute = async (cmd: string) => {
    assert.doesNotMatch(cmd, /X-Amz-Signature|offline-test-secret/)
    if (cmd.includes('exportStateParts')) return JSON.stringify(parts)
    for (const { grant } of grants) {
      const response = await fetch(grant.url, { method: 'PUT', headers: grant.headers, body })
      assert.equal(response.status, 200)
    }
    return ''
  }
  const send = (persist: boolean) => tryUploadUserState(sandbox, execute, '/home/user/.dsh', 4096,
    storage, 'alice', 'v1', persist)
  const result = await send(true)
  assert.equal(result?.dshStateBlob.key, 'users/alice/profile/v1.tar.zst')
  assert.equal(result?.sessionBlobs[0]?.key, 'users/alice/sessions/a/v1.tar.zst')
  assert.equal(result?.sessionBlobs[0]?.etag, '"object"')
  await assert.rejects(send(false), /descriptor/)
  assert.equal(cleaned, 2)
  assert.equal(await tryUploadUserState(sandbox, async cmd => {
    if (cmd.includes('exportStateParts')) return JSON.stringify([profile])
    throw new Error('unreachable')
  }, '/home/user/.dsh', 4096, storage, 'alice', 'v2', false), undefined)
  assert.equal(cleaned, 3)
})

test('guest archive program uploads profile and session from a private temp directory', async t => {
  const storage = await store(t)
  const root = await mkdtemp(join(tmpdir(), 'ac-direct-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'dsh')
  const session = join(home, 'sessions', 'p', 'session1')
  await mkdir(session, { recursive: true })
  await writeFile(join(home, 'settings.json'), '{}')
  await writeFile(join(session, 'meta.json'), '{}')
  // Rebase the guest temp path into the test directory and run the actual envd program in Node.
  const local = (value: string) => value.replaceAll('/tmp/ares-state-', './ares-state-')
  const box = {
    commands: { run: async (cmd: string) => {
      const program = cmd.split("<<'ARES_ARCHIVE'\n")[1]!.split('\nARES_ARCHIVE')[0]!
      assert.doesNotMatch(program, /X-Amz-Signature|offline-test-secret/)
      return promisify(execFile)(process.execPath, ['--input-type=module', '-e', local(program)], { cwd: root })
    } },
    files: {
      write: (file: string, value: string) => writeFile(join(root, local(file)), value),
      remove: (dir: string) => rm(join(root, local(dir)), { recursive: true }),
    },
  }
  const control = new EnvdControl('guest')
  const handle = { user: 'alice', dshHome: home } as SandboxHandle
  control.attach(handle, box as unknown as Sandbox, {})
  const result = await control.uploadUserState(handle, storage, 'rev-1', true)
  assert.equal(result?.dshStateBlob.key, 'users/alice/profile/rev-1.tar.zst')
  assert.deepEqual(result?.sessionBlobs.map(blob => blob.key), ['users/alice/sessions/session1/rev-1.tar.zst'])
  assert(result)
  const indexBlob = await storage.putJson('users/alice/revs/rev-1/index.json',
    { revision: 1, sessions: result.sessions, files: [], updatedAt: 123 })
  const previous: UserManifest = {
    schemaVersion: 1, user: 'alice', revision: 1, updatedAt: 123, reason: 'periodic',
    indexBlob, workspaceBlob: { key: 'workspace:disabled', sha256: '', bytes: 0 }, sessionPersist: true,
    dshStateBlob: result.dshStateBlob, sessionBlobs: result.sessionBlobs,
  }
  await writeFile(join(session, 'meta.json'), '{"changed":true}')
  const next = await control.uploadUserState(handle, storage, 'rev-2', true, previous)
  assert.deepEqual(next?.dshStateBlob, previous.dshStateBlob)
  assert.equal(next?.sessionBlobs[0]?.key, 'users/alice/sessions/session1/rev-2.tar.zst')
})

test('basic S3 compat mode omits PutObject conditional writes and Flexible Checksums for OceanStor Pacific 8.2', async t => {
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  const endpoint = await listen(t, createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (req.method === 'PUT') {
      // Simulate an S3 gateway that rejects 2024 PutObject preconditions and 2022 Flexible Checksums.
      if (req.headers['if-none-match'] || req.headers['if-match'] || req.headers['x-amz-checksum-sha256']) {
        return res.writeHead(501).end('NotImplemented')
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const headers: Record<string, string> = { etag: `"${digest(body).slice(0, 16)}"`, 'content-length': String(body.length) }
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && name.startsWith('x-amz-meta-')) headers[name] = value
      }
      objects.set(pathname, { data: body, headers })
      return res.writeHead(200, { etag: headers.etag! }).end()
    }
    if (req.method === 'HEAD' && req.headers['x-amz-checksum-mode']) {
      return res.writeHead(501).end('NotImplemented')
    }
    const obj = objects.get(pathname)
    if (!obj) return res.writeHead(404).end()
    res.writeHead(200, obj.headers).end(req.method === 'HEAD' ? undefined : obj.data)
  }))

  const basic = new S3Storage({ ...config, endpoint, compat: 'basic' })
  const saved = await basic.put('users/alice/art-1', data, 'report.txt')
  assert.equal(saved.sha256, input.sha256)
  const meta = await basic.uploadedArtifact('users/alice/art-1')
  assert.equal(meta?.name, 'report.txt')
  assert.equal(meta?.sha256, input.sha256)

  const manifest: UserManifest = {
    schemaVersion: 1, user: 'alice', revision: 1, updatedAt: 1000, reason: 'manual',
    indexBlob: { key: 'idx', bytes: 2, sha256: digest(Buffer.from('{}')) },
    workspaceBlob: { key: 'workspace:disabled', bytes: 0, sha256: '' },
    dshStateBlob: { key: 'dsh', bytes: 0, sha256: '' },
  }
  await basic.putManifestIfRevision('users/alice/manifest.json', manifest, 0)
  await basic.putManifestIfRevision('users/alice/manifest.json', { ...manifest, revision: 2 }, 1)

  const putGrant = await basic.presign({ key: 'users/alice/artifacts/s1/a1', bytes: data.length, sha256: input.sha256 }, 'PUT', '结果.txt')
  assert(putGrant)
  assert.equal(putGrant.headers['if-none-match'], undefined)
  assert.equal(putGrant.headers['x-amz-checksum-sha256'], undefined)
  assert.equal((await fetch(putGrant.url, { method: 'PUT', headers: putGrant.headers, body: data })).status, 200)

  const noPresign = new S3Storage({ ...config, endpoint, compat: 'basic', presignEnabled: false })
  assert.equal(noPresign.supportsDirectTransfers, false)
  assert.equal(await noPresign.presign({ key: 'users/alice/a', bytes: 1, sha256: input.sha256 }, 'PUT'), undefined)
})
