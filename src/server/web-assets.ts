import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

interface Entry {
  url: string
  hash: string
  type: string
}

/** Read only release-time JS and CSS. User sandboxes never populate this cache. */
export function loadWebAssets(directory?: string, template?: string) {
  const files = new Map<string, { data: Buffer; type: string }>()
  if (directory && template) {
    const manifest = JSON.parse(readFileSync(path.join(directory, 'assets.json'), 'utf8')) as { template: string; entries: Entry[] }
    if (manifest.template !== template) throw Error('Web assets belong to a different sandbox template')
    for (const { url, hash, type } of manifest.entries) {
      const asset = /^\/assets\/index-[\w-]+\.(css|js)$/.test(url)
      const plugin = /^\/plugins\/(\?\?@deepseek-ai\/[\w@.,/-]+&|@deepseek-ai\/[\w.-]+\/[\w.-]+\.js\?)rev=[0-9a-f]{12}$/.test(url)
      if ((!asset && !plugin) || url.includes('..') || !/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid Web asset')
      if (!/^(?:text\/css|(?:application|text)\/javascript)(?:; charset=utf-8)?$/i.test(type)) throw Error('Invalid Web asset type')
      const data = readFileSync(path.join(directory, hash))
      if (createHash('sha256').update(data).digest('hex') !== hash) throw Error('Web asset checksum mismatch')
      files.set(url, { data, type })
    }
  }

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    if (req.method !== 'GET' || !files.size) return false
    if (req.url === '/_ac/api/web-assets') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify([...files.keys()]))
      return true
    }
    const found = files.get(req.url ?? '')
    if (!found || req.headers.range || !/\bgzip\b/.test(req.headers['accept-encoding'] ?? '') ||
        /gzip\s*;\s*q=0(?:\.0*)?(?:,|$)/i.test(req.headers['accept-encoding'] ?? '')) return false
    res.writeHead(200, {
      'content-type': found.type,
      'content-length': found.data.length,
      'cache-control': 'private, max-age=31536000, immutable',
      'content-encoding': 'gzip',
      'vary': 'Accept-Encoding',
    })
    res.end(found.data)
    return true
  }
}
