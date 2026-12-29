import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { loadWebAssets } from '../src/server/web-assets.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

test('the authenticated portal can preload release assets without waking a sandbox', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ares-preload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const url = '/assets/index-preload.js'
  const bytes = gzipSync('export const ready = true')
  const hash = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(dir, hash), bytes)
  writeFileSync(join(dir, 'assets.json'), JSON.stringify({
    template: 'test', entries: [{ url, type: 'text/javascript', hash }],
  }))
  const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
  const server = createAresClawServer({
    config: {
      ...loadConfig(), autoLoginUser: undefined, webAssets: dir,
      cube: { template: 'test', apiKey: 'test', apiUrl: 'http://cube.test', proxyUrl: 'http://proxy.test' },
    },
    accounts: new AccountStore(), sessions, storage: new LocalFsStorage(dir), pool: {} as AccountSandboxPool,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  const manifest = base + '/_ac/api/web-assets'
  assert.equal((await fetch(manifest)).status, 401)
  const cookie = sessions.buildSetCookie(sessions.create('alice').token).split(';')[0]!
  const response = await fetch(manifest, { headers: { cookie } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), [url])
  assert.equal(await (await fetch(base + url, { headers: { cookie } })).text(), 'export const ready = true')
})

test('serves only exact versioned guest assets and rejects changed release files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ares-assets-'))
  const url = '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=ab0123456789'
  const bytes = gzipSync('export const ok = true')
  const hash = createHash('sha256').update(bytes).digest('hex')
  const manifest = (resource: string) => writeFileSync(join(dir, 'assets.json'), JSON.stringify({
    template: 'test', entries: [{ url: resource, type: 'text/javascript', hash }],
  }))
  try {
    manifest('/api/session/list')
    assert.throws(() => loadWebAssets(dir, 'test'), /Invalid Web asset/)
    manifest(url)
    assert.throws(() => loadWebAssets(dir, 'other'), /different sandbox template/)
    writeFileSync(join(dir, hash), 'changed')
    assert.throws(() => loadWebAssets(dir, 'test'), /checksum/)
    writeFileSync(join(dir, hash), bytes)
    const serve = loadWebAssets(dir, 'test')
    const server = createServer((req, res) => {
      if (!serve(req, res)) res.writeHead(404).end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const addr = server.address()
      assert.ok(addr && typeof addr !== 'string')
      const base = 'http://127.0.0.1:' + addr.port
      assert.equal(await (await fetch(base + url)).text(), 'export const ok = true')
      assert.equal((await fetch(base + url + '1')).status, 404)
      assert.equal((await fetch(base + url, { headers: { 'accept-encoding': 'identity' } })).status, 404)
      assert.equal((await fetch(base + '/api/session/list')).status, 404)
    } finally { server.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
