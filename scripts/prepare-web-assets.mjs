// Collect only versioned, public Web code from a brand-new template, before any user is attached.
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../dist/config.js'
import { AliyunE2BRuntime } from '../dist/runtime/aliyun-e2b.js'
import { CubeSandboxRuntime } from '../dist/runtime/cubesandbox.js'
import { serviceHeaders } from '../dist/proxy/sandbox-service.js'
import { authenticateDsh } from '../dist/proxy/dsh-client.js'

const { e2b, cube, guestDir } = loadConfig()
const dir = process.env.ARES_WEB_ASSETS
const template = (cube ?? e2b)?.template
if (!dir || !template || template === 'code-interpreter-v1') throw Error('Specify a prebuilt template and ARES_WEB_ASSETS')
const runtime = cube ? new CubeSandboxRuntime(cube, 120000, guestDir) : new AliyunE2BRuntime({
  config: { ...e2b, deepseekApiKey: undefined, minimaxApiKey: undefined },
  ttlMs: 90_000, guestDir,
})
const handle = await runtime.create('template-assets', { deferStart: false })
try {
  const { launchPath } = await runtime.control.startDshAndWait(handle)
  if (!launchPath) throw Error('Missing Web URL')
  const cookie = await authenticateDsh(handle, launchPath)
  const get = async url => {
    const response = await fetch(handle.serviceUrl + url, {
      redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { cookie, ...serviceHeaders(handle), 'accept-encoding': 'gzip' },
    })
    if (!response.ok) throw Error('Guest resource returned ' + response.status)
    return response
  }
  const html = await (await get('/')).text()
  const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => '/' + m[1].replace(/^\.\//, '').replaceAll('&amp;', '&'))
    .filter(url => /^\/assets\/index-[\w-]+\.(js|css)$/.test(url) ||
      /^\/plugins\/\?\?@deepseek-ai\/[\w@.,/-]+&rev=[a-f0-9]{12}$/.test(url))
  const react = html.match(/"id":"@deepseek-ai\/dsh-client-ui-react"[^}]{0,320}?"rev":"([0-9a-f]{12})"/)
  if (react) {
    for (const part of ['react', 'react-jsx-runtime', 'react-dom', 'react-virtual', 'react-dom-client', 'rolldown-runtime']) {
      urls.push('/plugins/@deepseek-ai/dsh-client-ui-react/client.' + part + '.js?rev=' + react[1])
    }
  }
  if (!urls.some(u => u.startsWith('/plugins/??')) || !urls.some(u => u.startsWith('/assets/'))) throw Error('No DSH Web manifest')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entries = await Promise.all([...new Set(urls)].map(async url => {
    const response = await get(url)
    const type = response.headers.get('content-type') || ''
    if (!/^(text\/css|(application|text)\/javascript)\b/.test(type)) throw Error('Unexpected guest content type')
    if (url.startsWith('/plugins/') && !response.headers.get('cache-control')?.includes('immutable')) throw Error('Unversioned plugin response')
    const body = gzipSync(new Uint8Array(await response.arrayBuffer()))
    const hash = createHash('sha256').update(body).digest('hex')
    writeFileSync(path.join(dir, hash), body, { mode: 0o600 })
    return { url, hash, type }
  }))
  const out = path.join(dir, 'assets.json')
  writeFileSync(out + '.tmp', JSON.stringify({ template, entries }), { mode: 0o600 })
  renameSync(out + '.tmp', out)
  console.log('Official DSH Web resources', entries.length)
} finally {
  await runtime.destroy(handle)
}
