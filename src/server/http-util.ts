import type { IncomingMessage, ServerResponse } from 'node:http'

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.byteLength
    if (size > maxBytes) throw Object.assign(new Error('too-large'), { statusCode: 413 })
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 8192,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const isJson = /^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')
  if (!allowEmpty && !isJson) {
    throw Object.assign(new Error('expected-json'), { statusCode: 415 })
  }
  const data = await readRawBody(req, maxBytes)
  if (!data.length && allowEmpty) return {}
  if (!isJson) {
    throw Object.assign(new Error('expected-json'), { statusCode: 415 })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(data.toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid-json'), { statusCode: 400 })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('invalid-json'), { statusCode: 400 })
  }
  return parsed as Record<string, unknown>
}
