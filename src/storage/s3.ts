import { hash } from 'node:crypto'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import type { S3Config } from '../config.js'
import { allowedTransferEndpoint, signObject } from './presign-aws.js'
import { StorageBackend, type BlobRef } from './types.js'

export class S3Storage extends StorageBackend {
  private readonly client: S3Client
  private readonly listingClient: S3Client
  private readonly presignClient: S3Client
  private readonly bucket: string
  private readonly prefix: string
  private readonly presignEndpoint?: string
  private readonly useChecksums: boolean
  private readonly useConditionalPut: boolean
  private readonly presignEnabled: boolean

  constructor(config: S3Config) {
    super()
    this.bucket = config.bucket
    this.prefix = config.prefix
    this.presignEndpoint = process.env.ARES_S3_PRESIGN_ENDPOINT || config.endpoint
    const defaultCap = (config.compat ?? 'standard') === 'standard'
    this.useChecksums = config.checksums ?? defaultCap
    this.useConditionalPut = config.conditionalPut ?? defaultCap
    this.presignEnabled = config.presignEnabled !== false
    const baseOptions = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      maxAttempts: 3,
    }
    this.client = new S3Client({ ...baseOptions, endpoint: config.endpoint })
    // Paginated usage scans must not occupy the sockets used for download lookups.
    this.listingClient = new S3Client({
      ...baseOptions, endpoint: config.endpoint,
      requestHandler: { httpAgent: { maxSockets: 8 }, httpsAgent: { maxSockets: 8 }, socketTimeout: 10_000 },
    })
    this.presignClient = this.presignEndpoint && this.presignEndpoint !== config.endpoint
      ? new S3Client({ ...baseOptions, endpoint: this.presignEndpoint })
      : this.client
  }

  private fullKey(key: string): string {
    const clean = key.replace(/^\/+/, '')
    if (!clean || clean.includes('..') || clean.includes('\0')) {
      throw new Error(`Invalid storage key: ${key}`)
    }
    return `${this.prefix}${clean}`
  }

  /** Callers must derive the scoped key from the authenticated owner, never a request path. */
  presign(ref: BlobRef, method: 'GET' | 'PUT', name?: string) {
    if (!this.presignEnabled) return Promise.resolve(undefined)
    return signObject(this.presignClient, this.bucket, this.presignEndpoint, this.fullKey(ref.key), ref, method, name, {
      checksums: this.useChecksums,
      conditionalPut: this.useConditionalPut,
    })
  }

  get supportsDirectTransfers(): boolean {
    if (!this.presignEnabled) return false
    if (!this.presignEndpoint) return true
    return URL.canParse(this.presignEndpoint) && allowedTransferEndpoint(new URL(this.presignEndpoint))
  }

  async uploadedArtifact(key: string) {
    try {
      const obj = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket, Key: this.fullKey(key),
        ...(this.useChecksums ? { ChecksumMode: 'ENABLED' as const } : {}),
      }))
      const digest = obj.Metadata?.sha256
      const filename = obj.Metadata?.filename
      if (!digest || !filename || obj.ContentLength == null || !/^[a-f0-9]{64}$/.test(digest) ||
          (obj.ChecksumSHA256 && obj.ChecksumSHA256 !== Buffer.from(digest, 'hex').toString('base64'))) {
        throw new Error('Invalid uploaded artifact metadata')
      }
      return {
        name: Buffer.from(filename, 'base64url').toString('utf8'),
        sha256: digest, bytes: obj.ContentLength, etag: obj.ETag,
      }
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null
      throw error
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const resp = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
      )
      if (!resp.Body) return null
      return Buffer.from(await resp.Body.transformToByteArray())
    } catch (err) {
      const name = (err as { name?: string; $metadata?: { httpStatusCode?: number } }).name
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) return null
      throw err
    }
  }

  async put(key: string, data: Buffer, artifactName?: string): Promise<BlobRef> {
    const fullKey = this.fullKey(key)
    const expected = hash('sha256', data)
    const result = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: fullKey,
        Body: data,
        ...(artifactName && {
          Metadata: { filename: Buffer.from(artifactName).toString('base64url'), sha256: expected },
          ...(this.useChecksums ? { ChecksumSHA256: Buffer.from(expected, 'hex').toString('base64') } : {}),
        }),
      }),
    )
    const readBack = await this.get(key)
    if (!readBack || hash('sha256', readBack) !== expected) {
      throw new Error(`S3 read-back SHA-256 verification failed for ${key}`)
    }
    return { key, sha256: expected, bytes: data.byteLength, etag: result.ETag }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
    )
  }

  async *listObjects(prefix: string) {
    const fullPrefix = `${this.prefix}${prefix.replace(/^\/+/, '')}`
    let token: string | undefined
    do {
      const page = await this.listingClient.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: fullPrefix,
          ContinuationToken: token,
        }),
      )
      const objects = page.Contents ?? []
      if (typeof page.IsTruncated !== 'boolean' ||
          (page.KeyCount != null && page.KeyCount !== objects.length) ||
          (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === token))) {
        throw Error('incomplete-s3-list')
      }
      for (const obj of objects) {
        if (!obj.Key?.startsWith(fullPrefix)) continue
        yield { key: obj.Key.slice(this.prefix.length), bytes: obj.Size }
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = []
    for await (const { key } of this.listObjects(prefix)) keys.push(key)
    return keys.sort()
  }
}
