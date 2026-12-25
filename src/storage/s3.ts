import { createHash } from 'node:crypto'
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
import { RevisionConflictError, type BlobRef, type StorageBackend, type UserManifest } from './types.js'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export class S3Storage implements StorageBackend {
  private readonly client: S3Client
  private readonly bucket: string
  private readonly prefix: string
  private readonly presignEndpoint?: string

  constructor(config: S3Config) {
    this.bucket = config.bucket
    this.prefix = config.prefix
    this.presignEndpoint = process.env.ARES_S3_PRESIGN_ENDPOINT || config.endpoint
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      maxAttempts: 3,
    })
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
    return signObject(this.client, this.bucket, this.presignEndpoint, this.fullKey(ref.key), ref, method, name)
  }

  get supportsDirectTransfers(): boolean {
    if (!this.presignEndpoint) return true
    return URL.canParse(this.presignEndpoint) && allowedTransferEndpoint(new URL(this.presignEndpoint))
  }

  /** An ETag is useful for later HEAD checks only after the initial read-back passed SHA-256. */
  async verifyUpload(ref: BlobRef) {
    const obj = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket, Key: this.fullKey(ref.key),
    }))
    if (!obj.Body || obj.ContentLength !== ref.bytes) {
      if (obj.Body && 'destroy' in obj.Body) obj.Body.destroy()
      throw new Error('Unexpected uploaded archive length')
    }
    const data = Buffer.from(await obj.Body.transformToByteArray())
    if (data.length !== ref.bytes || sha256(data) !== ref.sha256) throw new Error('Uploaded archive checksum mismatch')
    return { data, ref: { ...ref, etag: obj.ETag } }
  }

  async uploadedArtifact(key: string) {
    try {
      const obj = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket, Key: this.fullKey(key), ChecksumMode: 'ENABLED',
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

  async getJson<T>(key: string): Promise<T | null> {
    const buf = await this.get(key)
    if (!buf) return null
    return JSON.parse(buf.toString('utf8')) as T
  }

  async matchesBlob(ref: BlobRef): Promise<boolean> {
    if (!ref.etag) return false
    try {
      const obj = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.fullKey(ref.key) }))
      return obj.ETag === ref.etag && obj.ContentLength === ref.bytes
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
      throw error
    }
  }

  async put(key: string, data: Buffer, artifactName?: string): Promise<BlobRef> {
    const fullKey = this.fullKey(key)
    const expected = sha256(data)
    const result = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: fullKey,
        Body: data,
        ...(artifactName && {
          Metadata: { filename: Buffer.from(artifactName).toString('base64url'), sha256: expected },
          ChecksumSHA256: Buffer.from(expected, 'hex').toString('base64'),
        }),
      }),
    )
    const readBack = await this.get(key)
    if (!readBack || sha256(readBack) !== expected) {
      throw new Error(`S3 read-back SHA-256 verification failed for ${key}`)
    }
    return { key, sha256: expected, bytes: data.byteLength, etag: result.ETag }
  }

  async putJson(key: string, value: unknown): Promise<BlobRef> {
    return this.put(key, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  async putManifestIfRevision(
    manifestKey: string,
    manifest: UserManifest,
    expectedRevision: number,
  ): Promise<BlobRef> {
    // Write a versioned immutable manifest first, verify current revision matches, then attempt atomic swap via IfMatch when supported.
    const fullKey = this.fullKey(manifestKey)
    let etag: string | undefined
    let currentRev = 0
    try {
      const existing = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: fullKey }),
      )
      etag = existing.ETag
      if (existing.Body) {
        const parsed = JSON.parse(Buffer.from(await existing.Body.transformToByteArray()).toString('utf8')) as UserManifest
        currentRev = parsed.revision ?? 0
      }
    } catch (err) {
      const name = (err as { name?: string; $metadata?: { httpStatusCode?: number } }).name
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (name !== 'NoSuchKey' && name !== 'NotFound' && status !== 404) throw err
    }

    if (currentRev !== expectedRevision) {
      throw new RevisionConflictError(
        `Expected revision ${expectedRevision} for ${manifestKey}, found ${currentRev}`,
      )
    }
    if (manifest.revision !== expectedRevision + 1) {
      throw new RevisionConflictError(
        `Next manifest revision must be ${expectedRevision + 1}, got ${manifest.revision}`,
      )
    }

    const body = Buffer.from(JSON.stringify(manifest), 'utf8')
    const expectedSha = sha256(body)
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: fullKey,
          Body: body,
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
        }),
      )
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      const name = (err as { name?: string }).name
      if (status === 412 || name === 'PreconditionFailed') {
        throw new RevisionConflictError(`S3 CAS precondition failed for ${manifestKey}`)
      }
      // Unconditional replacement can publish an obsolete writer after a lease handoff.
      throw err
    }
    const verify = await this.get(manifestKey)
    if (!verify || sha256(verify) !== expectedSha) {
      throw new Error(`S3 manifest read-back verification failed for ${manifestKey}`)
    }
    return { key: manifestKey, sha256: expectedSha, bytes: body.byteLength }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
    )
  }

  async list(prefix: string): Promise<string[]> {
    const fullPrefix = `${this.prefix}${prefix.replace(/^\/+/, '')}`
    const keys: string[] = []
    let token: string | undefined
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: fullPrefix,
          ContinuationToken: token,
        }),
      )
      for (const obj of page.Contents ?? []) {
        if (obj.Key && obj.Key.startsWith(this.prefix)) {
          keys.push(obj.Key.slice(this.prefix.length))
        }
      }
      token = page.NextContinuationToken
    } while (token)
    return keys.sort()
  }
}
