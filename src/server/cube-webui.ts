import { createServer } from 'node:http'
import type { Sandboxes } from '../agent/sandboxes.js'
import type { GatewayLifecycle } from './lifecycle.js'
import { logWarn } from './log.js'

// Only enrich instances already visible in the caller's CubeOps response.
async function withAliases(body: string, sandboxes: Pick<Sandboxes, 'cubeBindings'>): Promise<string> {
  const data = JSON.parse(body)
  const items = (Array.isArray(data) ? data : [data]).filter(item => typeof item?.sandboxID === 'string')
  const bindings = await sandboxes.cubeBindings(items.map(item => item.sandboxID))
  if (!bindings.size) return body
  for (const item of items) {
    const binding = bindings.get(item.sandboxID)
    if (!binding) continue
    const label = `创建人 ${binding.owner} · 上游沙盒 ${binding.name}`
    item.alias = item.alias ? `${label} · ${item.alias}` : label
  }
  return JSON.stringify(data)
}

// Cluster-only listener for Cube WebUI. No gateway session, API key or service account is used.
export function cubeWebUI(ops: string, sandboxes: Pick<Sandboxes, 'cubeBindings'>, lifecycle: GatewayLifecycle) {
  return createServer(async (req, res) => {
    const path = req.url ?? ''
    if (req.method !== 'GET' || !/^\/api\/v1\/sdk\/(v2\/sandboxes|sandboxes\/[\w-]+)(\?.*)?$/.test(path)) {
      return res.writeHead(404).end()
    }
    const authorization = req.headers.authorization
    if (!authorization) return res.writeHead(401).end()
    if (!lifecycle.ready) return res.writeHead(503).end()
    lifecycle.trackResponse(res)
    try {
      const upstream = await fetch(ops + path, {
        headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      })
      let body = await upstream.text()
      if (upstream.status === 200) {
        try {
          body = await withAliases(body, sandboxes)
        } catch {
          logWarn('CUBE_WEBUI_ALIAS_UNAVAILABLE')
        }
      }
      res.setHeader('Cache-Control', 'no-store')
      for (const name of ['content-type', 'x-next-token', 'www-authenticate', 'retry-after']) {
        const value = upstream.headers.get(name)
        if (value) res.setHeader(name, value)
      }
      return res.writeHead(upstream.status).end(body)
    } catch {
      return res.writeHead(502).end()
    }
  })
}
