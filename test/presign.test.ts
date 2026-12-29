import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { test, type TestContext } from 'node:test'
import { MAX_FILE, presignWebArtifact } from '../src/agent/files.js'
import { handlePresign } from '../src/server/presign.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { S3Storage } from '../src/storage/s3.js'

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

test('web signs only same-origin POSTs and scopes artifacts to users/{owner}/sandboxes/{sandboxId}', async t => {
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
  assert.equal(url.pathname, '/test-bucket/tenant%20prefix/users/alice/sandboxes/alice/artifacts/s1/' + grant.id)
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
  await assert.rejects(presignWebArtifact(storage, 'bob', get), /unknown-artifact/)
  const download = await (await post(get)).json()
  assert.equal(download.name, input.name)
  assert.equal(download.method, 'GET')
  assert.equal(download.headers['if-match'], '"object"')
  assert.match(new URL(download.url).searchParams.get('response-content-disposition')!, /^attachment;/)
  assert.equal(await (await fetch(download.url, { headers: download.headers })).text(), data.toString())
  await assert.rejects(presignWebArtifact(new LocalFsStorage('.'), 'alice', upload), /presign-unavailable/)
})

test('web presign isolates artifacts per named sandbox', async t => {
  const storage = await store(t)
  const origin = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url!, origin)
    const sb = url.searchParams.get('sandbox_id') || 'alice'
    const handled = await handlePresign(req, res, url, 'alice', storage, {
      sandboxId: sb,
      expectedOrigin: 'https://portal.example.test',
    })
    if (!handled) res.writeHead(404).end()
  }))
  const post = (sb: string, body: unknown, source = 'https://portal.example.test') =>
    fetch(`${origin}/_ac/api/artifacts/presign?sandbox_id=${sb}`, {
      method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
  const upload = { ...input, sessionId: 's1' }
  assert.equal((await post('sb-proj1', upload, 'https://evil.invalid')).status, 403)
  const res = await post('sb-proj1', upload)
  assert.equal(res.status, 200)
  const grant = await res.json()
  assert.equal(new URL(grant.url).pathname, '/test-bucket/tenant%20prefix/users/alice/sandboxes/sb-proj1/artifacts/s1/' + grant.id)
  assert.equal((await fetch(grant.url, { method: grant.method, headers: grant.headers, body: data })).status, 200)
  // Sandbox B cannot download sandbox A's artifact even with the same sessionId & artifact id.
  assert.equal((await post('sb-proj2', { id: grant.id, sessionId: 's1' })).status, 404)
  assert.equal((await post('sb-proj1', { id: grant.id, sessionId: 's1' })).status, 200)
})

test('basic S3 compat mode omits PutObject conditional writes and Flexible Checksums for OceanStor Pacific 8.2', async t => {
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>()
  const endpoint = await listen(t, createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (req.method === 'PUT') {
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
  const saved = await basic.put('users/alice/sandboxes/alice/art-1', data, 'report.txt')
  assert.equal(saved.sha256, input.sha256)
  const meta = await basic.uploadedArtifact('users/alice/sandboxes/alice/art-1')
  assert.equal(meta?.name, 'report.txt')
  assert.equal(meta?.sha256, input.sha256)

  const putGrant = await basic.presign({ key: 'users/alice/sandboxes/alice/artifacts/s1/a1', bytes: data.length, sha256: input.sha256 }, 'PUT', '结果.txt')
  assert(putGrant)
  assert.equal(putGrant.headers['if-none-match'], undefined)
  assert.equal(putGrant.headers['x-amz-checksum-sha256'], undefined)
  assert.equal((await fetch(putGrant.url, { method: 'PUT', headers: putGrant.headers, body: data })).status, 200)

  const noPresign = new S3Storage({ ...config, endpoint, compat: 'basic', presignEnabled: false })
  assert.equal(noPresign.supportsDirectTransfers, false)
  assert.equal(await noPresign.presign({ key: 'users/alice/sandboxes/alice/a', bytes: 1, sha256: input.sha256 }, 'PUT'), undefined)
})
