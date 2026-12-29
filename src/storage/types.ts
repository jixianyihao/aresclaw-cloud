export interface BlobRef {
  key: string
  sha256: string
  bytes: number
  etag?: string
}

export type SyncReason = 'periodic' | 'manual' | 'sleep' | 'idle' | 'shutdown'

export abstract class StorageBackend {
  abstract get(key: string): Promise<Buffer | null>
  /** Write bytes and verify SHA-256 by reading back from the backend. */
  abstract put(key: string, data: Buffer): Promise<BlobRef>
  abstract delete(key: string): Promise<void>
  abstract list(prefix: string): Promise<string[]>
}
