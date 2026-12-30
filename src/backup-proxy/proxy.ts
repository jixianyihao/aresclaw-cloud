import { createHash } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3'
import { verifyResticTicket, type ResticTicket } from './ticket.js'
import { sandboxPrefix } from './config.js'

type SandboxDatabase = {
  query(sql: string, values: string[]): Promise<{ rows: Record<string, unknown>[] }>
}

export type ProxyOptions = {
  database: SandboxDatabase
  signingKey: Buffer
  s3: S3Client
  bucket: string
  prefix: string
  /** Avoid `PutObject If-None-Match: *` for S3 gateways without 2024 conditional writes (e.g. OceanStor Pacific 8.2). */
  basicCompat?: boolean
}

class RestError extends Error {
  constructor(readonly status: number) { super('restic HTTP ' + status) }
}

function upstreamStatus(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}

async function checkLease(db: SandboxDatabase, { account, sandboxId = account, epoch, scope }: ResticTicket): Promise<boolean> {
  const { rows: [sandbox] } = await db.query(
    `SELECT lease_epoch::text AS epoch, repo_initialized
       FROM sandboxes WHERE sandbox_id = $1 AND owner_sub = $2 AND backup_enabled = TRUE`,
    [sandboxId, account],
  )
  if (!sandbox) throw new RestError(403)
  if (sandbox.epoch !== epoch) throw new RestError(409)
  if (scope !== 'init' && !sandbox.repo_initialized) throw new RestError(409)
  return Boolean(sandbox.repo_initialized)
}

async function publish(
  db: SandboxDatabase,
  { account, sandboxId = account, epoch }: ResticTicket,
  snapshot?: string,
  previous = '',
  skippedLargeFiles = 0,
) {
  const { rows } = await db.query(
    snapshot
      ? `UPDATE sandboxes
            SET last_snapshot_id = $4,
                last_synced_at = CURRENT_TIMESTAMP,
                oversized_skipped_count = CAST($6 AS INTEGER),
                last_sync_revision = last_sync_revision + 1,
                updated_at = CURRENT_TIMESTAMP
          WHERE sandbox_id = $1 AND owner_sub = $2 AND backup_enabled = TRUE AND lease_epoch = $3
            AND repo_initialized = TRUE AND COALESCE(last_snapshot_id, '') = $5 AND $5 <> $4
          RETURNING sandbox_id`
      : `UPDATE sandboxes
            SET repo_initialized = TRUE, updated_at = CURRENT_TIMESTAMP
          WHERE sandbox_id = $1 AND owner_sub = $2 AND backup_enabled = TRUE AND lease_epoch = $3
            AND repo_initialized = FALSE
          RETURNING sandbox_id`,
    snapshot ? [sandboxId, account, epoch, snapshot, previous, String(skippedLargeFiles)] : [sandboxId, account, epoch],
  )
  if (rows.length) return
  // A retry after a lost response must not rewrite the original commit's timestamp or skipped count.
  if (snapshot) {
    const confirmed = await db.query(
      `SELECT 1 FROM sandboxes WHERE sandbox_id=$1 AND owner_sub=$2 AND lease_epoch=$3
        AND backup_enabled=TRUE AND repo_initialized=TRUE AND last_snapshot_id=$4`,
      [sandboxId, account, epoch, snapshot],
    )
    if (confirmed.rows.length) return
  } else if (await checkLease(db, { account, sandboxId, epoch, scope: 'init' })) return
  throw new RestError(409)
}

// REST uses data/<id>. Direct S3 clients (including offline GC) use data/<first two digits>/<id>.
function filename(kind: string, id: string): string {
  if (kind === 'config') return kind
  return kind === 'data' ? 'data/' + id.slice(0, 2) + '/' + id : kind + '/' + id
}

async function *listing(
  { s3, bucket }: ProxyOptions, root: string, kind: string, signal: AbortSignal,
) {
  const prefix = root + kind + '/'
  let token: string | undefined
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, ContinuationToken: token,
    }), { abortSignal: signal })
    for (const { Key, Size } of page.Contents ?? []) {
      const name = Key?.slice(-64)
      if (name && /^[0-9a-f]{64}$/.test(name) && Key === root + filename(kind, name) && Size !== undefined) {
        yield { name, size: Size }
      }
    }
    token = page.NextContinuationToken
    if (page.IsTruncated && !token) throw new RestError(502)
  } while (token)
}

async function list(
  options: ProxyOptions, root: string, kind: string, signal: AbortSignal, req: IncomingMessage, res: ServerResponse,
) {
  const media = 'application/vnd.x.restic.rest.v'
  const v2 = req.headers.accept?.split(',').some(value => value.trim() === media + '2')
  res.setHeader('content-type', media + (v2 ? '2' : '1'))
  // Fetch the first page before committing 200. Terminate a partial response on later page failures.
  let first = true
  for await (const entry of listing(options, root, kind, signal)) {
    const part = (first ? '[' : ',') + JSON.stringify(v2 ? entry : entry.name)
    first = false
    if (!res.write(part)) await once(res, 'drain', { signal })
  }
  res.end(first ? '[]' : ']')
}

async function hasConfig({ s3, bucket }: ProxyOptions, root: string, signal: AbortSignal) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: root + 'config' }), { abortSignal: signal })
    return true
  } catch (error) {
    if (upstreamStatus(error) === 404) return false
    throw error
  }
}

async function hasKey(options: ProxyOptions, root: string, signal: AbortSignal) {
  for await (const key of listing(options, root, 'keys', signal)) {
    if (key.size > 0) return true
  }
  return false
}

async function read(
  options: ProxyOptions, key: string, signal: AbortSignal, req: IncomingMessage, res: ServerResponse,
) {
  const object = { Bucket: options.bucket, Key: key }
  const range = req.headers.range
  if (range && !/^bytes=\d+-\d*$/.test(range)) throw new RestError(416)
  if (req.method === 'HEAD') {
    const head = await options.s3.send(new HeadObjectCommand(object), { abortSignal: signal })
    if (head.ContentLength === undefined) throw new RestError(502)
    res.setHeader('content-length', head.ContentLength)
    res.end()
    return
  }
  const result = await options.s3.send(new GetObjectCommand({ ...object, Range: range }), { abortSignal: signal })
  const body = result.Body as Readable | undefined
  if (!body || result.ContentLength === undefined || (range && !result.ContentRange)) {
    body?.destroy()
    throw new RestError(502)
  }
  if (result.ContentRange) {
    res.statusCode = 206
    res.setHeader('content-range', result.ContentRange)
  }
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('content-type', 'application/octet-stream')
  res.setHeader('content-length', result.ContentLength)
  await pipeline(body, res, { signal })
}

async function upload(
  options: ProxyOptions, ticket: ResticTicket, key: string, id: string, req: IncomingMessage, abort: AbortController,
) {
  const length = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(length) || length <= 0) throw new RestError(411)
  // Withhold the last chunk until the digest and lease match. Earlier chunks go straight to S3.
  async function *verifiedStream() {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of req) {
      hash.update(chunk)
      size += chunk.length
      if (size === length) {
        if (id && hash.digest('hex') !== id) throw new RestError(400)
        const initialized = await checkLease(options.database, ticket)
        if (ticket.scope === 'init' && initialized) throw new RestError(409)
      }
      yield chunk
    }
    if (size !== length) throw new RestError(400)
  }
  if (options.basicCompat) {
    try {
      await options.s3.send(new HeadObjectCommand({ Bucket: options.bucket, Key: key }), { abortSignal: abort.signal })
      throw new RestError(409)
    } catch (error) {
      if (error instanceof RestError) throw error
      if (upstreamStatus(error) !== 404) throw error
    }
  }
  const body = Readable.from(verifiedStream(), { objectMode: false })
  body.once('error', error => abort.abort(error))
  try {
    await options.s3.send(new PutObjectCommand({
      Bucket: options.bucket, Key: key, Body: body, ContentLength: length,
      ...(options.basicCompat ? {} : { IfNoneMatch: '*' }),
    }), { abortSignal: abort.signal })
  } catch (error) {
    throw abort.signal.reason ?? error
  } finally {
    body.destroy()
  }
}

async function handle(
  options: ProxyOptions, req: IncomingMessage, res: ServerResponse, abort: AbortController,
) {
  const signal = abort.signal
  if (req.url === '/healthz' && req.method === 'GET') return res.end('ok')
  const ticket = await verifyResticTicket(req.headers.authorization, options.signingKey)
  if (!ticket) throw new RestError(401)
  const { account, sandboxId = account, scope } = ticket
  // Match the raw request target. URL normalization would silently fold traversal or encoded paths.
  if (!req.url?.startsWith('/' + sandboxId + '/')) throw new RestError(403)
  const path = req.url.slice(sandboxId.length + 2)
  const initialized = await checkLease(options.database, ticket)
  const root = sandboxPrefix(options.prefix, account, sandboxId)
  // Recovery after a lost init acknowledgement. The guest has opened the repository
  // with its own password. Only confirm the existing objects, never replace them.
  if (path === 'commit' && req.method === 'POST' && scope === 'init') {
    if (!initialized) {
      if (!await hasConfig(options, root, signal) || !await hasKey(options, root, signal)) throw new RestError(409)
      await publish(options.database, ticket)
    }
    return res.end()
  }
  // Restic may upload a partial snapshot before exiting with status 3. Only the
  // supervising helper knows whether backup succeeded.
  if (path === 'commit' && req.method === 'GET' && scope === 'backup') {
    const { rows: [row] } = await options.database.query(
      'SELECT last_snapshot_id FROM sandboxes WHERE sandbox_id=$1 AND owner_sub=$2 AND lease_epoch=$3',
      [sandboxId, account, ticket.epoch],
    )
    if (!row) throw new RestError(409)
    return res.end(String(row.last_snapshot_id ?? ''))
  }
  const commit = /^commit\/([0-9a-f]{64})$/.exec(path)
  if (commit && req.method === 'POST' && scope === 'backup') {
    const previous = req.headers['x-previous-snapshot'] ?? ''
    if (typeof previous !== 'string' || (previous && !/^[0-9a-f]{64}$/.test(previous))) throw new RestError(400)
    const rawSkipped = req.headers['x-skipped-large-files']
    let skippedLargeFiles = 0
    if (rawSkipped !== undefined) {
      if (typeof rawSkipped !== 'string' || !/^\d{1,9}$/.test(rawSkipped)) throw new RestError(400)
      skippedLargeFiles = Number(rawSkipped)
    }
    const id = commit[1]!
    await options.s3.send(new HeadObjectCommand({ Bucket: options.bucket, Key: root + 'snapshots/' + id }), { abortSignal: signal })
    await publish(options.database, ticket, id, previous, skippedLargeFiles)
    return res.end()
  }
  if (path === '?create=true' && req.method === 'POST') {
    if (scope !== 'init') throw new RestError(403)
    if (initialized || await hasConfig(options, root, signal) || await hasKey(options, root, signal)) throw new RestError(409)
    return res.end()
  }

  const match = /^(config)$|^(data|keys|index|snapshots|locks)\/([0-9a-f]{64})?$/.exec(path)
  if (!match) throw new RestError(403)
  const kind = match[1] ?? match[2]!
  const id = match[3] ?? ''
  if (!id && kind !== 'config') {
    if (req.method !== 'GET') throw new RestError(403)
    return list(options, root, kind, signal, req, res)
  }

  const key = root + filename(kind, id)
  if (req.method === 'GET' || req.method === 'HEAD') {
    await read(options, key, signal, req, res)
    if (req.method === 'GET' && scope === 'restore' && kind === 'snapshots') {
      console.info('RESTIC_RESTORE_SNAPSHOT', createHash('sha256').update(id).digest('hex').slice(0, 12))
    }
    return
  }
  if (req.method === 'DELETE' && kind === 'locks') {
    await options.s3.send(new DeleteObjectCommand({ Bucket: options.bucket, Key: key }), { abortSignal: signal })
    return res.end()
  }
  if (req.method !== 'POST') throw new RestError(403)
  const initFile = kind === 'config' || kind === 'keys'
  if (kind !== 'locks' && scope !== (initFile ? 'init' : 'backup')) throw new RestError(403)
  if (scope === 'init' && initialized) throw new RestError(409)
  await upload(options, ticket, key, id, req, abort)
  if (kind === 'snapshots') await checkLease(options.database, ticket)
  // restic versions differ in whether config or keys are uploaded first.
  if (initFile && await hasConfig(options, root, signal) && await hasKey(options, root, signal)) {
    await publish(options.database, ticket)
  }
  res.end()
}

export function createResticProxy(options: ProxyOptions): RequestListener {
  return (req, res) => {
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    res.setHeader('cache-control', 'no-store')
    void handle(options, req, res, abort).catch(error => {
      if (res.headersSent || res.destroyed) {
        res.destroy()
        return
      }
      const upstream = upstreamStatus(error)
      res.statusCode = error instanceof RestError ? error.status
        : upstream === 409 || upstream === 412 ? 409
        : upstream === 404 || upstream === 416 ? upstream : 502
      if (res.statusCode === 401) res.setHeader('www-authenticate', 'Basic realm="restic"')
      res.end()
    })
  }
}
