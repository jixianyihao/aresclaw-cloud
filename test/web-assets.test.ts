import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { loadWebAssets } from '../src/server/web-assets.js'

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
    assert.throws(() => loadWebAssets(dir, 'other'), /different E2B template/)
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
