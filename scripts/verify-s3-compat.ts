/**
 * S3 / Huawei OceanStor Pacific 8.2 capability probe.
 *
 * Run against a real intranet bucket before deployment:
 *   S3_ENDPOINT=https://oceanstor.internal:8080 S3_BUCKET=aresclaw \
 *   S3_ACCESS_KEY=... S3_SECRET_KEY=... npx tsx scripts/verify-s3-compat.ts
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { signObject } from '../src/storage/presign-aws.js'

const endpoint = process.env.S3_ENDPOINT || undefined
const region = process.env.S3_REGION || 'us-east-1'
const bucket = process.env.S3_BUCKET
const accessKeyId = process.env.S3_ACCESS_KEY
const secretAccessKey = process.env.S3_SECRET_KEY
const prefix = (process.env.S3_PREFIX || 'aresclaw/v1/').replace(/^\/+/, '').replace(/\/?$/, '/')
const forcePathStyle = process.env.S3_FORCE_PATH_STYLE !== 'false'

if (!bucket || !accessKeyId || !secretAccessKey) {
  console.error('Missing S3_BUCKET, S3_ACCESS_KEY, or S3_SECRET_KEY')
  process.exit(1)
}

const client = new S3Client({
  endpoint,
  region,
  forcePathStyle,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  credentials: { accessKeyId, secretAccessKey },
  maxAttempts: 1,
})

const probeRoot = `${prefix}_compat_probe/${randomUUID()}/`
const cleanupKeys: string[] = []
const results: Array<{ check: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }> = []

function record(check: string, status: 'PASS' | 'WARN' | 'FAIL', detail: string) {
  results.push({ check, status, detail })
  console.log(`[${status}] ${check}: ${detail}`)
}

function errMsg(err: unknown): string {
  const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } }
  return `http=${e.$metadata?.httpStatusCode ?? '?'} ${e.name ?? 'Error'}: ${e.message ?? String(err)}`
}

async function run() {
  const payload = Buffer.from(`aresclaw-s3-probe-${Date.now()}`)
  const sha = createHash('sha256').update(payload).digest('hex')
  const shaB64 = Buffer.from(sha, 'hex').toString('base64')
  let needBasicCompat = false
  let presignBasicOk = false

  // 1. Basic CRUD + Metadata
  const basicKey = probeRoot + 'basic.bin'
  cleanupKeys.push(basicKey)
  const putRes = await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: basicKey,
    Body: payload,
    ContentType: 'application/octet-stream',
    Metadata: { filename: Buffer.from('test.bin').toString('base64url'), sha256: sha },
  }))
  const headRes = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: basicKey }))
  const getRes = await client.send(new GetObjectCommand({ Bucket: bucket, Key: basicKey }))
  const readBack = Buffer.from(await getRes.Body!.transformToByteArray())
  const listRes = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: probeRoot }))
  if (!readBack.equals(payload) || headRes.Metadata?.sha256 !== sha || !(listRes.Contents ?? []).some((o) => o.Key === basicKey)) {
    throw new Error('Basic CRUD / metadata / listing verification failed')
  }
  record('Basic CRUD + Metadata + ListV2', 'PASS', `etag=${putRes.ETag ?? 'none'}`)

  // 2. PutObject If-None-Match: *
  const condKey = probeRoot + 'cond.bin'
  cleanupKeys.push(condKey)
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: condKey, Body: payload, IfNoneMatch: '*' }))
    try {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: condKey, Body: payload, IfNoneMatch: '*' }))
      record('PutObject If-None-Match: *', 'WARN', 'accepted but NOT enforced (overwrote with 200); use ARES_S3_COMPAT=basic')
      needBasicCompat = true
    } catch (dupErr) {
      const code = (dupErr as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (code === 412 || code === 409) {
        record('PutObject If-None-Match: *', 'PASS', `enforced with HTTP ${code}`)
      } else {
        record('PutObject If-None-Match: *', 'WARN', `unexpected duplicate error (${errMsg(dupErr)}); use ARES_S3_COMPAT=basic`)
        needBasicCompat = true
      }
    }
  } catch (err) {
    record('PutObject If-None-Match: *', 'WARN', `rejected (${errMsg(err)}); use ARES_S3_COMPAT=basic`)
    needBasicCompat = true
  }

  // 3. PutObject If-Match: <etag>
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: basicKey, Body: payload, IfMatch: '"non-matching-etag"' }))
    record('PutObject If-Match', 'WARN', 'accepted mismatched ETag (ignored); use ARES_S3_COMPAT=basic')
    needBasicCompat = true
  } catch (err) {
    const code = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    if (code === 412) {
      record('PutObject If-Match', 'PASS', 'enforced mismatched ETag with HTTP 412')
    } else {
      record('PutObject If-Match', 'WARN', `rejected (${errMsg(err)}); use ARES_S3_COMPAT=basic`)
      needBasicCompat = true
    }
  }

  // 4. Flexible Checksum (x-amz-checksum-sha256 + ChecksumMode: ENABLED)
  const csumKey = probeRoot + 'checksum.bin'
  cleanupKeys.push(csumKey)
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: csumKey, Body: payload, ChecksumSHA256: shaB64,
    }))
    const head = await client.send(new HeadObjectCommand({
      Bucket: bucket, Key: csumKey, ChecksumMode: 'ENABLED',
    }))
    record('AWS Flexible Checksum (SHA256)', 'PASS', `stored=${head.ChecksumSHA256 ?? 'omitted'}`)
  } catch (err) {
    record('AWS Flexible Checksum (SHA256)', 'WARN', `rejected (${errMsg(err)}); use ARES_S3_COMPAT=basic`)
    needBasicCompat = true
  }

  // 5 & 6. Presigned PUT + GET (standard vs basic)
  for (const mode of ['standard', 'basic'] as const) {
    const key = `${probeRoot}presign-${mode}.bin`
    cleanupKeys.push(key)
    try {
      const ref = { key, bytes: payload.length, sha256: sha }
      const putGrant = await signObject(client, bucket!, endpoint, key, ref, 'PUT', 'probe.bin', mode)
      if (!putGrant) {
        record(`Presign PUT/GET (${mode})`, 'WARN', 'endpoint rejected by allowedTransferEndpoint (use HTTPS or localhost)')
        continue
      }
      const putResp = await fetch(putGrant.url, { method: 'PUT', headers: putGrant.headers, body: payload })
      if (!putResp.ok) {
        const text = (await putResp.text().catch(() => '')).slice(0, 160)
        throw new Error(`PUT HTTP ${putResp.status} ${text}`)
      }
      const getGrant = await signObject(client, bucket!, endpoint, key, ref, 'GET', 'probe.bin', mode)
      const getResp = await fetch(getGrant!.url, { headers: getGrant!.headers })
      if (!getResp.ok) throw new Error(`GET HTTP ${getResp.status}`)
      const downloaded = Buffer.from(await getResp.arrayBuffer())
      if (!downloaded.equals(payload)) throw new Error('Presigned GET payload mismatch')
      record(`Presign PUT/GET (${mode})`, 'PASS', 'upload & download verified')
      if (mode === 'basic') presignBasicOk = true
    } catch (err) {
      record(`Presign PUT/GET (${mode})`, 'WARN', errMsg(err))
      if (mode === 'standard') needBasicCompat = true
    }
  }

  console.log('\n--- Recommended Gateway Env ---')
  console.log(`ARES_S3_COMPAT=${needBasicCompat ? 'basic' : 'standard'}`)
  if (!presignBasicOk) {
    console.log('ARES_S3_PRESIGN=0  # Direct presigned transfer failed; gateway proxy transfer will be used')
  }
}

try {
  await run()
} catch (err) {
  record('Fatal', 'FAIL', errMsg(err))
  process.exitCode = 1
} finally {
  for (const key of cleanupKeys) {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {})
  }
  client.destroy()
}
