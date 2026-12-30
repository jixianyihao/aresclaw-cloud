import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { S3Client } from '@aws-sdk/client-s3'
import { decodeJwt, SignJWT } from 'jose'
import type { Database } from '../src/agent/db.js'
import { nativeRepository, repositoryPassword } from '../src/backup-proxy/config.js'
import { dumpSandboxFile, snapshotPath as filePath } from '../src/backup-proxy/dump.js'
import { createResticProxy } from '../src/backup-proxy/proxy.js'
import { issueResticRepository, resticSigningKey, type ResticScope } from '../src/backup-proxy/ticket.js'

const env = { ARES_RESTIC_PROXY_URL: 'https://proxy.test:8443', ARES_RESTIC_SIGNING_KEY: '12'.repeat(32) }
const root = 'restic/v1/users/alice/sandboxes/alice/'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const config = 'encrypted configuration'
const key = 'encrypted secret'
const snapshot = 'encrypted snapshot'
const keyPath = 'keys/' + hash(key)
const snapshotPath = 'snapshots/' + hash(snapshot)
const lockPath = 'locks/' + hash('lock')

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

// Real AWS SDK and streams against loopback S3. One key per page to exercise pagination.
async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE sandboxes(sandbox_id TEXT, owner_sub TEXT, lease_epoch TEXT, backup_enabled BOOLEAN,
            repo_initialized BOOLEAN, last_snapshot_id TEXT, last_synced_at TEXT,
            oversized_skipped_count INTEGER DEFAULT 0, last_sync_revision INTEGER DEFAULT 0, updated_at TEXT);
           INSERT INTO sandboxes VALUES ('alice','alice','7',TRUE,FALSE,NULL,NULL,0,0,NULL)`)
  t.after(() => db.close())
  const database = {
    async query(sql: string, values: string[]) {
      const statement = db.prepare(sql.replace('lease_epoch::text', 'CAST(lease_epoch AS TEXT)'))
      return { rows: statement.all(Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))) }
    },
  }
  const row = () => db.prepare('SELECT * FROM sandboxes').get()!
  const objects = new Map<string, Buffer>()
  const faults = { afterPut: () => {}, head: 0, put: 0 }
  const endpoint = await listen(t, async (req, res) => {
    const url = new URL(req.url!, 'http://store')
    const name = url.pathname.slice('/bucket/'.length)
    if (url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()].filter(k => k.startsWith(url.searchParams.get('prefix')!))
      const start = Number(url.searchParams.get('continuation-token'))
      const item = keys[start]
      const more = keys.length > start + 1
      const xml = item ? `<Contents><Key>${item}</Key><Size>${objects.get(item)!.length}</Size>
        <LastModified>2025-01-01T00:00:00.000Z</LastModified></Contents>` : ''
      const next = more ? `<NextContinuationToken>${start + 1}</NextContinuationToken>` : ''
      res.end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${xml}${next}</ListBucketResult>`)
      return
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      try {
        for await (const chunk of req) chunks.push(chunk)
      } catch { return }
      if (req.headers['if-none-match'] !== '*') return res.writeHead(403).end()
      if (objects.has(name)) return res.writeHead(412).end()
      if (faults.put) return res.writeHead(faults.put).end()
      objects.set(name, Buffer.concat(chunks))
      faults.afterPut()
      return res.end()
    }
    if (req.method === 'DELETE') {
      objects.delete(name)
      return res.writeHead(204).end()
    }
    if (req.method === 'HEAD' && faults.head) return res.writeHead(faults.head).end()
    const value = objects.get(name)
    if (!value) return res.writeHead(404).end()
    res.setHeader('Last-Modified', 'Wed, 01 Jan 2025 00:00:00 GMT')
    if (req.headers.range) {
      const [from, to] = req.headers.range.slice(6).split('-')
      const end = to ? Number(to) : value.length - 1
      res.setHeader('Content-Range', `bytes ${from}-${end}/${value.length}`)
      res.statusCode = 206
      return res.end(value.subarray(Number(from), end + 1))
    }
    res.setHeader('Content-Length', value.length)
    res.end(value)
  })
  const s3 = new S3Client({
    endpoint, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  })
  t.after(() => s3.destroy())
  const origin = await listen(t, createResticProxy({
    database, s3, prefix: 'restic/v1/', bucket: 'bucket', signingKey: resticSigningKey(env),
  }))
  async function authorization(scope: ResticScope, epoch = '7') {
    const url = new URL((await issueResticRepository('alice', epoch, scope, env)).slice(5))
    return 'Basic ' + Buffer.from(url.username + ':' + url.password).toString('base64')
  }
  async function call(
    scope: ResticScope, method: string, path: string, data = '', headers: Record<string, string> = {},
  ) {
    const authorizationHeader = await authorization(scope)
    return new Promise<{ status: number; content: string; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = request(origin, {
        // Send the target verbatim so traversal cases aren't normalized by fetch.
        path: path.startsWith('/') ? path : '/alice/' + path, method,
        headers: { authorization: authorizationHeader, 'content-length': Buffer.byteLength(data), ...headers },
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => resolve({
          status: res.statusCode!, content: Buffer.concat(chunks).toString(), headers: res.headers,
        }))
      })
      req.on('error', reject)
      req.end(data)
    })
  }
  function initialized() {
    db.exec('UPDATE sandboxes SET repo_initialized = TRUE')
    objects.set(root + 'config', Buffer.from(config))
    objects.set(root + keyPath, Buffer.from(key))
  }
  return { call, db, objects, faults, row, initialized, authorization, origin, endpoint }
}

test('short-lived HTTPS repository tickets reject invalid account, epoch, key, URL and TTL', async () => {
  const url = await issueResticRepository('alice', 9223372036854775807n, 'backup', env)
  assert.match(url, /^rest:https:\/\/epoch-9223372036854775807:[\w.-]+@proxy\.test:8443\/alice\/$/)
  await assert.rejects(issueResticRepository('../alice', 1, 'backup', env))
  for (const epoch of ['9223372036854775808', -1, '007', 9007199254740992]) {
    await assert.rejects(issueResticRepository('alice', epoch, 'backup', env))
  }
  for (const bad of [
    { ARES_RESTIC_SIGNING_KEY: 'short' }, { ARES_RESTIC_TOKEN_TTL_SECONDS: '86400' },
    { ARES_RESTIC_PROXY_URL: 'http://insecure' }, { ARES_RESTIC_PROXY_URL: 'https://proxy/../' },
  ]) await assert.rejects(issueResticRepository('alice', 1, 'backup', { ...env, ...bad }))
})

test('every request binds epoch, owner, sandbox, scope and enabled flag', async t => {
  const { call, authorization, db, initialized, origin } = await fixture(t)
  assert.equal((await fetch(origin + '/healthz')).status, 200)
  assert.equal((await call('backup', 'GET', 'config')).status, 409)
  initialized()
  for (const path of ['/mallory/config', '../alice/config', 'data/%2e%2e/config', 'index//', 'config?create=true',
    'locks/../../alice/config', 'locks/%2Fconfig', 'data/' + 'a'.repeat(63)]) {
    assert.equal((await call('restore', 'GET', path)).status, 403, path)
  }
  for (const auth of ['', 'Basic ZGF0YQ==', (await authorization('backup')).slice(0, -5) + 'XXXXX']) {
    assert.equal((await call('backup', 'GET', 'config', '', { authorization: auth })).status, 401)
  }
  const stale = { authorization: await authorization('restore', '6') }
  assert.equal((await call('restore', 'HEAD', 'config', '', stale)).status, 409)
  assert.equal((await call('restore', 'DELETE', lockPath, '', stale)).status, 409)
  db.exec("UPDATE sandboxes SET owner_sub = 'mallory'")
  assert.equal((await call('backup', 'GET', 'config')).status, 403)
  db.exec("UPDATE sandboxes SET owner_sub = 'alice', backup_enabled = FALSE")
  assert.equal((await call('backup', 'GET', 'config')).status, 403)
})

test('named sandbox Restic tickets target only that sandbox and reject unknown claims', async t => {
  const { call, db, objects, initialized, row } = await fixture(t)
  initialized()
  db.exec("INSERT INTO sandboxes VALUES ('sb-extra','alice','7',TRUE,TRUE,NULL,NULL,0,0,NULL)")
  const prefix = 'restic/v1/users/alice/sandboxes/sb-extra/'
  objects.set(prefix + 'config', Buffer.from('existing repository'))
  const repository = await issueResticRepository('alice', 7, 'backup', env, 'sb-extra')
  const url = new URL(repository.slice(5))
  assert.equal(url.pathname, '/sb-extra/')
  assert.equal(decodeJwt(url.password).sandbox_id, 'sb-extra')
  const headers = { authorization: 'Basic ' + Buffer.from(url.username + ':' + url.password).toString('base64') }
  assert.equal((await call('backup', 'GET', '/sb-extra/config', '', headers)).content, 'existing repository')
  assert.equal((await call('backup', 'GET', '/alice/config', '', headers)).status, 403)
  assert.equal((await call('backup', 'POST', '/sb-extra/' + snapshotPath, snapshot, headers)).status, 200)
  assert.equal(objects.get(prefix + snapshotPath)?.toString(), snapshot)
  assert.equal((await call('backup', 'POST', '/sb-extra/commit/' + hash(snapshot), '', headers)).status, 200)
  assert.equal(db.prepare("SELECT last_snapshot_id FROM sandboxes WHERE sandbox_id='sb-extra'").get()?.last_snapshot_id, hash(snapshot))
  assert.equal(row().last_snapshot_id, null)
  const forged = await new SignJWT({ epoch: '7', scope: 'backup', sandbox_id: '../alice' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer('aresclaw-gateway').setAudience('aresclaw-restic-proxy').setSubject('alice')
    .setIssuedAt().setExpirationTime('5m').sign(resticSigningKey(env))
  assert.equal((await call('backup', 'GET', '/alice/config', '', {
    authorization: 'Basic ' + Buffer.from('epoch-7:' + forged).toString('base64'),
  })).status, 401)
})

test('init confirmation repairs a lost publication once and fences old leases', async t => {
  const { call, db, objects, row, faults } = await fixture(t)
  assert.equal((await call('init', 'POST', keyPath, key)).status, 200)
  assert.equal((await call('init', 'POST', '?create=true')).status, 409)
  assert.equal((await call('init', 'POST', 'commit')).status, 409)
  faults.afterPut = () => { faults.head = 503 }
  assert.equal((await call('init', 'POST', 'config', config)).status, 502)
  assert.equal(row().repo_initialized, 0)
  faults.head = 0
  assert.equal((await call('init', 'POST', 'commit')).status, 200)
  assert.equal(row().repo_initialized, 1)
  db.exec("UPDATE sandboxes SET updated_at = 'unchanged'")
  assert.equal((await call('init', 'POST', 'commit')).status, 200)
  assert.equal(row().updated_at, 'unchanged')
  assert.equal((await call('restore', 'POST', 'commit')).status, 403)
  db.exec("UPDATE sandboxes SET lease_epoch = '8'")
  assert.equal((await call('init', 'POST', 'commit')).status, 409)
  assert.equal(objects.size, 2)
})

for (const first of ['keys', 'config']) {
  test(`init with ${first} first publishes only a complete repository`, async t => {
    const { call, row, faults } = await fixture(t)
    assert.equal((await call('init', 'HEAD', 'config')).status, 404)
    faults.head = 503
    assert.equal((await call('init', 'POST', '?create=true')).status, 502)
    faults.head = 0
    assert.equal((await call('init', 'POST', '?create=true')).status, 200)
    const items: [string, string][] = [[keyPath, key], ['config', config]]
    if (first === 'config') items.reverse()
    for (const [path, value] of items) {
      assert.equal(row().repo_initialized, 0)
      assert.equal((await call('init', 'POST', path, value)).status, 200)
    }
    assert.equal(row().repo_initialized, 1)
    assert.equal((await call('init', 'POST', '?create=true')).status, 409)
    assert.equal((await call('init', 'POST', 'config', config)).status, 409)
    assert.equal((await call('restore', 'POST', '?create=true')).status, 403)
  })
}

test('v1/v2 pagination, streaming, ranges, data sharding, conditional PUT and lock-only deletion', async t => {
  const { call, objects, row, initialized } = await fixture(t)
  initialized()
  const data = '0123456789'.repeat(110_000)
  const id = hash(data)
  const path = 'data/' + id
  assert.equal((await call('backup', 'POST', path, data)).status, 200)
  assert.equal(objects.get(root + 'data/' + id.slice(0, 2) + '/' + id)?.length, data.length)
  assert.equal((await call('backup', 'POST', path, data)).status, 409)
  const head = await call('restore', 'HEAD', path)
  assert.equal(head.headers['content-length'], String(data.length))
  const partial = await call('restore', 'GET', path, '', { range: 'bytes=3-6' })
  assert.equal(partial.status, 206)
  assert.equal(partial.content, '3456')
  assert.equal(partial.headers['content-range'], 'bytes 3-6/' + data.length)
  assert.equal((await call('restore', 'GET', path, '', { range: 'bytes=1099995-' })).content, '56789')
  assert.equal((await call('restore', 'GET', path, '', { range: 'bytes=1-3,7-12' })).status, 416)
  objects.set(root + 'data/other/' + id, Buffer.from('invalid layout'))
  const id2 = hash('extra')
  assert.equal((await call('backup', 'POST', 'data/' + id2, 'extra')).status, 200)
  assert.deepEqual(JSON.parse((await call('backup', 'GET', 'data/')).content), [id, id2])
  const accept = 'application/vnd.x.restic.rest.v2'
  const list = await call('restore', 'GET', 'data/', '', { accept })
  assert.equal(list.headers['content-type'], accept)
  assert.deepEqual(JSON.parse(list.content), [{ name: id, size: data.length }, { name: id2, size: 5 }])
  assert.equal((await call('backup', 'POST', snapshotPath, snapshot)).status, 200)
  assert.equal(row().last_snapshot_id, null)
  assert.equal((await call('backup', 'POST', 'commit/' + hash(snapshot))).status, 200)
  assert.equal(row().last_snapshot_id, hash(snapshot))
  for (const target of ['config', path, snapshotPath, keyPath, 'index/' + id, 'locks/']) {
    assert.equal((await call('backup', 'DELETE', target)).status, 403)
    assert.equal((await call('restore', 'POST', target, data.slice(0, 1))).status, 403)
  }
  assert.equal((await call('restore', 'POST', lockPath, 'lock')).status, 200)
  assert.equal((await call('restore', 'DELETE', lockPath)).status, 200)
  assert.equal(objects.has(root + lockPath), false)
})

test('unconfirmed uploads and invalid commits leave the last complete snapshot intact', async t => {
  const { initialized, db, call, row } = await fixture(t)
  initialized()
  db.prepare('UPDATE sandboxes SET last_snapshot_id=?').run(hash('original'))
  const target = 'commit/' + hash(snapshot)
  assert.equal((await call('backup', 'POST', target)).status, 404)
  assert.equal((await call('backup', 'POST', snapshotPath, snapshot)).status, 200)
  assert.equal(row().last_snapshot_id, hash('original'))
  assert.equal((await call('backup', 'GET', 'commit')).content, hash('original'))
  assert.equal((await call('backup', 'POST', target)).status, 409)
  assert.equal((await call('restore', 'POST', target)).status, 403)
  const expected = { 'x-previous-snapshot': hash('original') }
  assert.equal((await call('backup', 'POST', target, '', { ...expected, 'x-skipped-large-files': '-1' })).status, 400)
  assert.equal((await call('backup', 'POST', target, '', { ...expected, 'x-skipped-large-files': '3' })).status, 200)
  assert.equal(row().oversized_skipped_count, 3)
  assert.ok(row().last_synced_at)
  assert.equal(row().last_sync_revision, 1)
  db.exec("UPDATE sandboxes SET last_synced_at='2026-01-01T00:00:00Z'")
  assert.equal((await call('backup', 'POST', target, '', expected)).status, 200)
  assert.equal(row().oversized_skipped_count, 3)
  assert.equal(row().last_synced_at, '2026-01-01T00:00:00Z')
  assert.equal(row().last_sync_revision, 1)
  db.exec("UPDATE sandboxes SET lease_epoch='8'")
  assert.equal((await call('backup', 'POST', target)).status, 409)
  assert.equal(row().last_snapshot_id, hash(snapshot))
})

test('digest mismatch, upload failure and epoch race cannot publish a snapshot', async t => {
  const { call, db, initialized, faults, row, objects } = await fixture(t)
  initialized()
  assert.equal((await call('backup', 'POST', snapshotPath, 'wrong')).status, 400)
  assert.equal(objects.has(root + snapshotPath), false)
  faults.put = 500
  assert.equal((await call('backup', 'POST', snapshotPath, snapshot)).status, 502)
  assert.equal(row().last_snapshot_id, null)
  faults.put = 0
  faults.afterPut = () => db.exec("UPDATE sandboxes SET lease_epoch = '8'")
  assert.equal((await call('backup', 'POST', snapshotPath, snapshot)).status, 409)
  assert.equal(row().last_snapshot_id, null)
})

test('single-file export binds sandbox, owner, canonical home path and full snapshot ID', async t => {
  const { db, initialized } = await fixture(t)
  initialized()
  const rows: Database['rows'] = async <T>(sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).all(...args) as T[]
  const dump = (account: string) =>
    dumpSandboxFile(rows, account, '/root/workspace/report.md', new PassThrough(), { DUMP_SANDBOX_ID: 'alice' })
  assert.equal(filePath('/root/.dsh/profiles/p.txt'), '/root/.dsh/profiles/p.txt')
  assert.equal(filePath('/root/workspace/文件.txt'), '/root/workspace/文件.txt')
  for (const invalid of ['/root/', '/home/other/.dsh/file', '/root/.ssh/id', '/root/.dsh/../file',
    '/root/workspace//path', '/root/workspace/a/', '/tmp/file', '/root/workspace/./a']) {
    assert.throws(() => filePath(invalid))
  }
  await assert.rejects(dump('bob'), /Unauthorized sandbox/)
  db.exec("UPDATE sandboxes SET last_snapshot_id = 'latest'")
  await assert.rejects(dump('alice'), /snapshot unavailable/)
  db.prepare("UPDATE sandboxes SET owner_sub = 'bob', last_snapshot_id = ?").run(hash(snapshot))
  await assert.rejects(dump('alice'), /snapshot unavailable/)
})

test('repository passwords are stable across VM rebuilds and scoped to owner and sandbox', () => {
  const env = { RESTIC_PASSWORD: 'isolated-test-only' }
  const password = repositoryPassword('alice', 'sb-1', env)
  assert.notEqual(password, env.RESTIC_PASSWORD)
  assert.equal(password, repositoryPassword('alice', 'sb-1', { ...env }))
  assert.notEqual(password, repositoryPassword('alice', 'sb-2', env))
  assert.notEqual(password, repositoryPassword('bob', 'sb-1', env))
})

// Run against an installed CLI offline with ARES_TEST_RESTIC_BIN=/path/to/restic.
const binary = process.env.ARES_TEST_RESTIC_BIN
if (binary) test('real restic client can initialize, back up, check and restore the recorded snapshot', async t => {
  const { row, origin, objects, endpoint, db, call } = await fixture(t)
  const cwd = mkdtempSync(join(tmpdir(), 'ac-restic-client-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const run = async (scope: ResticScope, ...args: string[]) => {
    const repo = await issueResticRepository('alice', 7, scope, env)
    const target = new URL(repo.slice(5))
    target.protocol = 'http:' // loopback fixture only
    target.host = new URL(origin).host
    return promisify(execFile)(binary, ['--no-cache', ...args], {
      cwd, timeout: 20_000, windowsHide: true,
      env: { RESTIC_REPOSITORY: 'rest:' + target.href, RESTIC_PASSWORD: repositoryPassword('alice', 'alice', settings) },
    })
  }
  const settings = {
    GC_S3_ACCESS_KEY: 'test-access', GC_S3_SECRET_KEY: 'test-secret', S3_BUCKET: 'bucket',
    S3_ENDPOINT: endpoint, RESTIC_PASSWORD: 'isolated-test-only',
  }
  await assert.rejects(run('init', '--no-lock', 'cat', 'config'), { code: 10 })
  await run('init', 'init')
  assert.equal(row().repo_initialized, 1)
  db.exec('UPDATE sandboxes SET repo_initialized = FALSE')
  await run('init', '--no-lock', 'cat', 'config')
  assert.equal((await call('init', 'POST', 'commit')).status, 200)
  assert.equal(row().repo_initialized, 1)
  mkdirSync(join(cwd, 'root/workspace'), { recursive: true })
  writeFileSync(join(cwd, 'root/workspace/source.txt'), 'persist me')
  mkdirSync(join(cwd, 'root/.dsh/sessions'), { recursive: true })
  writeFileSync(join(cwd, 'root/.dsh/sessions/chat'), 'new session')
  const { stdout } = await run('backup', '--json', 'backup', '--host', 'alice', 'root/workspace', 'root/.dsh')
  const summary = JSON.parse(stdout.trim().split('\n').at(-1)!)
  assert.equal((await call('backup', 'POST', 'commit/' + summary.snapshot_id)).status, 200)
  const id = String(row().last_snapshot_id)
  assert.match(id, /^[a-f0-9]{64}$/)
  await run('restore', 'check', '--read-data')
  await run('restore', 'restore', id, '--target', 'recovered')
  assert.equal(readFileSync(join(cwd, 'recovered/root/workspace/source.txt'), 'utf8'), 'persist me')
  assert.equal([...objects.keys()].some(path => path.includes('/locks/')), false)

  // GC opens the same objects via the native S3 backend, without passing through the REST proxy.
  const direct = nativeRepository('GC', 'alice', settings)
  const result = await promisify(execFile)(binary, [
    ...direct.args, '--no-lock',
    'forget', '--keep-last', '20', '--keep-hourly', '24', '--keep-daily', '7', '--dry-run', '--json',
  ], { cwd, timeout: 20_000, windowsHide: true, env: direct.env })
  assert.equal(JSON.parse(result.stdout)[0].keep[0].id, id)
  const rows: Database['rows'] = async <T>(sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).all(...args) as T[]
  const dumpEnv = {
    ...settings, DUMP_SANDBOX_ID: 'alice', PATH: dirname(binary),
    DUMP_S3_ACCESS_KEY: 'test-reader', DUMP_S3_SECRET_KEY: 'test-read-secret',
  }
  const read = async (path: string) => {
    const out = new PassThrough()
    await dumpSandboxFile(rows, 'alice', path, out, dumpEnv)
    return out.read().toString()
  }
  assert.equal(await read('/root/workspace/source.txt'), 'persist me')
  assert.equal(await read('/root/.dsh/sessions/chat'), 'new session')
  await assert.rejects(read('/root/.dsh/sessions'), /File unavailable/)

  if (process.getuid?.()) {
    // A non-root Restic really uploads a partial snapshot before reporting unreadable input.
    const snapshots = () => [...objects.keys()].filter(path => path.includes('/snapshots/'))
    const before = snapshots().length
    writeFileSync(join(cwd, 'root/workspace/unreadable'), 'not backed up', { mode: 0 })
    await assert.rejects(run('backup', '--json', 'backup', '--host', 'alice', 'root/workspace'), { code: 3 })
    assert.equal(snapshots().length, before + 1)
    assert.equal(row().last_snapshot_id, id)
  }
})
