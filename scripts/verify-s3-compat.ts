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
  let ifNoneMatchOk = false
  let ifMatchOk = false
  let checksumOk = false
  let presignOk = false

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
      record('PutObject If-None-Match: *', 'WARN', 'accepted but NOT enforced (overwrote with 200); set ARES_S3_CONDITIONAL_PUT=0')
    } catch (dupErr) {
      const code = (dupErr as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (code === 412 || code === 409) {
        record('PutObject If-None-Match: *', 'PASS', `enforced with HTTP ${code}`)
        ifNoneMatchOk = true
      } else {
        record('PutObject If-None-Match: *', 'WARN', `unexpected duplicate error (${errMsg(dupErr)}); set ARES_S3_CONDITIONAL_PUT=0`)
      }
    }
  } catch (err) {
    record('PutObject If-None-Match: *', 'WARN', `rejected (${errMsg(err)}); set ARES_S3_CONDITIONAL_PUT=0`)
  }

  // 3. PutObject If-Match: <etag>
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: basicKey, Body: payload, IfMatch: '"non-matching-etag"' }))
    record('PutObject If-Match', 'WARN', 'accepted mismatched ETag (ignored); set ARES_S3_CONDITIONAL_PUT=0')
  } catch (err) {
    const code = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    if (code === 412) {
      record('PutObject If-Match', 'PASS', 'enforced mismatched ETag with HTTP 412')
      ifMatchOk = true
    } else {
      record('PutObject If-Match', 'WARN', `rejected (${errMsg(err)}); set ARES_S3_CONDITIONAL_PUT=0`)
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
    checksumOk = true
  } catch (err) {
    record('AWS Flexible Checksum (SHA256)', 'WARN', `rejected (${errMsg(err)}); set ARES_S3_CHECKSUMS=0`)
  }

  const conditionalPutOk = ifNoneMatchOk && ifMatchOk

  // 5. Presigned PUT + GET with detected capabilities and basic fallback
  const presignProfiles: Array<{ label: string; caps: { checksums: boolean; conditionalPut: boolean } }> = [
    { label: 'detected', caps: { checksums: checksumOk, conditionalPut: conditionalPutOk } },
    ...(checksumOk || conditionalPutOk ? [{ label: 'basic', caps: { checksums: false, conditionalPut: false } }] : []),
  ]
  for (const profile of presignProfiles) {
    const key = `${probeRoot}presign-${profile.label}.bin`
    cleanupKeys.push(key)
    try {
      const ref = { key, bytes: payload.length, sha256: sha }
      const putGrant = await signObject(client, bucket!, endpoint, key, ref, 'PUT', 'probe.bin', profile.caps)
      if (!putGrant) {
        record(`Presign PUT/GET (${profile.label})`, 'WARN', 'endpoint rejected by allowedTransferEndpoint (use HTTPS or localhost)')
        continue
      }
      const putResp = await fetch(putGrant.url, { method: 'PUT', headers: putGrant.headers, body: payload })
      if (!putResp.ok) {
        const text = (await putResp.text().catch(() => '')).slice(0, 160)
        throw new Error(`PUT HTTP ${putResp.status} ${text}`)
      }
      const getGrant = await signObject(client, bucket!, endpoint, key, ref, 'GET', 'probe.bin', profile.caps)
      const getResp = await fetch(getGrant!.url, { headers: getGrant!.headers })
      if (!getResp.ok) throw new Error(`GET HTTP ${getResp.status}`)
      const downloaded = Buffer.from(await getResp.arrayBuffer())
      if (!downloaded.equals(payload)) throw new Error('Presigned GET payload mismatch')
      record(`Presign PUT/GET (${profile.label})`, 'PASS', 'upload & download verified')
      presignOk = true
      if (profile.label === 'detected') break
    } catch (err) {
      record(`Presign PUT/GET (${profile.label})`, 'WARN', errMsg(err))
    }
  }

  console.log('\n--- Recommended Gateway & Backup-Proxy Env ---')
  if (conditionalPutOk && checksumOk) {
    console.log('ARES_S3_COMPAT=standard')
  } else if (!conditionalPutOk && !checksumOk) {
    console.log('ARES_S3_COMPAT=basic')
  } else {
    console.log('ARES_S3_COMPAT=standard')
    if (!checksumOk) console.log('ARES_S3_CHECKSUMS=0  # Flexible Checksums unsupported; keep conditional PutObject CAS enabled')
    if (!conditionalPutOk) console.log('ARES_S3_CONDITIONAL_PUT=0  # Conditional PutObject unsupported; keep Flexible Checksums enabled')
  }
  if (!presignOk) {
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
