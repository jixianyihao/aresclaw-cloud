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
import { RevisionConflictError, StorageBackend, checkManifestRevision, type BlobRef, type UserManifest } from './types.js'

export class S3Storage extends StorageBackend {
  private readonly client: S3Client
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
    if (data.length !== ref.bytes || hash('sha256', data) !== ref.sha256) throw new Error('Uploaded archive checksum mismatch')
    return { data, ref: { ...ref, etag: obj.ETag } }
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
    return (await this.readObject(key))?.data ?? null
  }

  private async readObject(key: string) {
    try {
      const resp = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
      )
      if (!resp.Body) return null
      return { data: Buffer.from(await resp.Body.transformToByteArray()), etag: resp.ETag }
    } catch (err) {
      const name = (err as { name?: string; $metadata?: { httpStatusCode?: number } }).name
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) return null
      throw err
    }
  }

  override async matchesBlob(ref: BlobRef): Promise<boolean> {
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

  async putManifestIfRevision(manifestKey: string, manifest: UserManifest, expectedRevision: number): Promise<BlobRef> {
    const fullKey = this.fullKey(manifestKey)
    const previous = await this.readObject(manifestKey)
    const etag = previous?.etag
    const current = previous ? JSON.parse(previous.data.toString('utf8')) as UserManifest : null
    checkManifestRevision(manifestKey, current?.revision ?? 0, expectedRevision, manifest.revision)
    const body = Buffer.from(JSON.stringify(manifest), 'utf8')
    const expectedSha = hash('sha256', body)
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: fullKey,
          Body: body,
          ...(this.useConditionalPut ? (etag ? { IfMatch: etag } : { IfNoneMatch: '*' }) : {}),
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
    if (!verify || hash('sha256', verify) !== expectedSha) {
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
