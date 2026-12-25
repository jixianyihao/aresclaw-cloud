import type { S3Client } from '@aws-sdk/client-s3'
import { buildQueryString, escapeUri, escapeUriPath, HttpRequest } from '@smithy/core/protocols'
import type { RequestPresigner, RequestSigner } from '@smithy/types'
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

/** Use the S3 client's endpoint rules and SigV4 signer, including path-style buckets. */
export async function signObject(
  client: S3Client, bucket: string, endpoint: string | undefined, key: string,
  ref: BlobRef, method: SignedTransfer['method'], name?: string,
): Promise<SignedTransfer | undefined> {
  if ((method !== 'GET' && method !== 'PUT') || !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 0 || !/^[a-f0-9]{64}$/.test(ref.sha256)) {
    throw new Error('Invalid transfer parameters')
  }
  const { url } = await client.config.endpointProvider({
    Bucket: bucket, Endpoint: endpoint, Region: await client.config.region(),
    ForcePathStyle: client.config.forcePathStyle,
  })
  if (!allowedTransferEndpoint(url)) return undefined
  const headers: Record<string, string> = {}
  const query: Record<string, string> = {}
  if (method === 'PUT') {
    headers['if-none-match'] = '*'
    headers['content-length'] = String(ref.bytes)
    headers['content-type'] = 'application/octet-stream'
    headers['x-amz-checksum-sha256'] = Buffer.from(ref.sha256, 'hex').toString('base64')
    if (name) {
      headers['x-amz-meta-filename'] = Buffer.from(name).toString('base64url')
      headers['x-amz-meta-sha256'] = ref.sha256
    }
  } else {
    if (ref.etag) headers['if-match'] = ref.etag
    query['response-content-type'] = 'application/octet-stream'
    query['response-content-disposition'] = name ? "attachment; filename*=UTF-8''" + escapeUri(name) : 'attachment'
  }
  const request = new HttpRequest({
    method, protocol: url.protocol, hostname: url.hostname, port: Number(url.port) || undefined,
    path: url.pathname.replace(/\/$/, '') + '/' + escapeUriPath(key), query,
    headers: { host: url.host, 'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD', ...headers },
  })
  const signer: RequestSigner & Partial<RequestPresigner> = await client.config.signer()
  if (!signer.presign) return undefined
  const signed = await signer.presign(request, { expiresIn, unhoistableHeaders: new Set(Object.keys(headers)) })
  // Fetch sets Content-Length from the Blob. It remains signed but cannot be set by browser code.
  delete headers['content-length']
  return { method, url: url.origin + signed.path + '?' + buildQueryString(signed.query ?? {}), headers, expiresIn }
}
