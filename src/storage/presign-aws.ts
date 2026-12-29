import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { S3Capabilities, S3CompatMode } from '../config.js'
import type { BlobRef } from './types.js'

export type SignedTransfer = {
  method: 'GET' | 'PUT'
  url: string
  headers: Record<string, string>
  expiresIn: number
}

const expiresIn = 300

export function allowedTransferEndpoint(url: URL): boolean {
  if (url.username || url.password || url.search || url.hash) return false
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
}

function encodeContentDispositionFilename(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

/** Generate SigV4 presigned GET/PUT URLs via the official `@aws-sdk/s3-request-presigner`. */
export async function signObject(
  client: S3Client,
  bucket: string,
  endpoint: string | undefined,
  key: string,
  ref: BlobRef,
  method: SignedTransfer['method'],
  name?: string,
  compat: S3CompatMode | S3Capabilities = 'standard',
): Promise<SignedTransfer | undefined> {
  if ((method !== 'GET' && method !== 'PUT') || !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 0 || !/^[a-f0-9]{64}$/.test(ref.sha256)) {
    throw new Error('Invalid transfer parameters')
  }
  if (endpoint && (!URL.canParse(endpoint) || !allowedTransferEndpoint(new URL(endpoint)))) {
    return undefined
  }

  const useChecksums = typeof compat === 'string' ? compat === 'standard' : compat.checksums !== false
  const useConditionalPut = typeof compat === 'string' ? compat === 'standard' : compat.conditionalPut !== false
  const headers: Record<string, string> = {}
  let command: PutObjectCommand | GetObjectCommand
  if (method === 'PUT') {
    const checksumSha256 = Buffer.from(ref.sha256, 'hex').toString('base64')
    if (useConditionalPut) headers['if-none-match'] = '*'
    headers['content-length'] = String(ref.bytes)
    headers['content-type'] = 'application/octet-stream'
    if (useChecksums) headers['x-amz-checksum-sha256'] = checksumSha256
    const metadata: Record<string, string> | undefined = name
      ? { filename: Buffer.from(name).toString('base64url'), sha256: ref.sha256 }
      : undefined
    if (metadata) {
      headers['x-amz-meta-filename'] = metadata.filename!
      headers['x-amz-meta-sha256'] = metadata.sha256!
    }
    command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(useConditionalPut ? { IfNoneMatch: '*' } : {}),
      ...(useChecksums ? { ChecksumSHA256: checksumSha256 } : {}),
      ContentLength: ref.bytes,
      ContentType: 'application/octet-stream',
      ...(metadata ? { Metadata: metadata } : {}),
    })
  } else {
    if (ref.etag) headers['if-match'] = ref.etag
    command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(ref.etag ? { IfMatch: ref.etag } : {}),
      ResponseContentType: 'application/octet-stream',
      ResponseContentDisposition: name
        ? "attachment; filename*=UTF-8''" + encodeContentDispositionFilename(name)
        : 'attachment',
    })
  }

  const headerKeys = new Set(Object.keys(headers))
  const url = await getSignedUrl(client, command, {
    expiresIn,
    unhoistableHeaders: headerKeys,
    signableHeaders: headerKeys,
  })
  const parsed = new URL(url)
  if (!allowedTransferEndpoint(new URL(parsed.origin))) return undefined
  // Fetch sets Content-Length from the Blob. It remains signed but cannot be set by browser code.
  delete headers['content-length']
  return { method, url, headers, expiresIn }
}
