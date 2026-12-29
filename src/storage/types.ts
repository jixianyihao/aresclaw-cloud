export interface BlobRef {
  key: string
  sha256: string
  bytes: number
  etag?: string
}

export interface SignedTransferGrant {
  method: 'GET' | 'PUT'
  url: string
  headers: Record<string, string>
  expiresIn: number
}

export interface UploadedArtifactMeta {
  name: string
  sha256: string
  bytes: number
  etag?: string
}

export interface DirectTransferStorage {
  readonly supportsDirectTransfers: boolean
  presign(ref: BlobRef, method: 'GET' | 'PUT', name?: string): Promise<SignedTransferGrant | undefined>
  uploadedArtifact(key: string): Promise<UploadedArtifactMeta | null>
  measurePrefix?(prefix: string): Promise<{ count: number; bytes: number }>
}

export function isDirectTransferStorage(value: unknown): value is DirectTransferStorage {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<DirectTransferStorage>
  return typeof candidate.supportsDirectTransfers === 'boolean' &&
    typeof candidate.presign === 'function' &&
    typeof candidate.uploadedArtifact === 'function'
}

export type SyncReason = 'periodic' | 'manual' | 'sleep' | 'idle' | 'shutdown'

export abstract class StorageBackend {
  abstract get(key: string): Promise<Buffer | null>
  /** Write bytes and verify SHA-256 by reading back from the backend. */
  abstract put(key: string, data: Buffer): Promise<BlobRef>
  abstract delete(key: string): Promise<void>
  abstract list(prefix: string): Promise<string[]>
}
