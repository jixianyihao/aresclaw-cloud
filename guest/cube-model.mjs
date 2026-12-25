// A loopback-only Messages endpoint. The gateway owns the upstream and its credentials.
import http from 'node:http'
import { once } from 'node:events'

const requests = new Map()
let nextId = 0
function send(frame) {
  return process.stdout.write(JSON.stringify(frame) + '\n')
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !/^\/p\/(deepseek|minimax-cn)\/v1\/messages(?:\?[^#]*)?$/.test(req.url)) return res.writeHead(404).end()
  if (!req.headers['x-api-key'] && !req.headers.authorization) return res.writeHead(401).end()
  if (requests.size >= 8) return res.writeHead(429).end()
  const id = ++nextId
  requests.set(id, res)
  res.on('close', () => {
    if (requests.delete(id)) send({ id, cancel: true })
  })
  try {
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) =>
      /^(x-api-key|authorization|content-type|accept|anthropic-version|anthropic-beta|x-deepseek-harness-[a-z-]+)$/.test(k)))
    send({ id, path: req.url, headers })
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 16 * 1024 * 1024) return res.writeHead(413).end()
      for (let i = 0; i < chunk.length; i += 12288) {
        if (!requests.has(id)) return
        if (!send({ id, data: chunk.subarray(i, i + 12288).toString('base64') })) {
          await once(process.stdout, 'drain')
        }
      }
    }
    send({ id, end: true })
  } catch {
    res.destroy()
  }
})

function receive(frame) {
  if (frame.sync) {
    // No model POST is safe to replay across an owner change. Fail interrupted callers explicitly.
    for (const res of requests.values()) {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    }
    requests.clear()
    return send({ sync: frame.sync, lastId: nextId, port: server.address().port })
  }
  const res = requests.get(frame.id)
  if (!res) return // The caller may have cancelled while a response was in flight.
  if (frame.status) {
    res.writeHead(frame.status, frame.headers)
    res.flushHeaders()
  } else if (frame.data) {
    res.write(Buffer.from(frame.data, 'base64'))
    if (res.writableLength > 1024 * 1024) res.destroy()
  } else {
    requests.delete(frame.id)
    if (frame.end) res.end()
    else if (res.headersSent) res.destroy()
    else res.writeHead(502).end()
  }
}

let pending = ''
process.stdin.setEncoding('utf8').on('data', chunk => {
  const lines = (pending + chunk).split('\n')
  pending = lines.pop()
  if (pending.length > 32768) process.exit(1)
  for (const line of lines) {
    if (line.length > 32768) process.exit(1)
    receive(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))
server.listen(0, '127.0.0.1', () => send({ port: server.address().port }))
