export interface BlobRef {
  key: string
  sha256: string
  bytes: number
  /** Identity of an immutable S3 object whose contents passed SHA-256 read-back. */
  etag?: string
}

export type SyncReason = 'periodic' | 'manual' | 'sleep' | 'idle' | 'logout' | 'shutdown' | 'migration'

export interface UserManifest {
  schemaVersion: 1
  user: string
  revision: number
  updatedAt: number
  workspaceBlob: BlobRef
  /** Full restic ID from the guest backup daemon. No gateway workspace archive is stored. */
  guestSnapshot?: string
  /** Profile only when sessionBlobs is present, otherwise a legacy combined DSH_HOME archive. */
  dshStateBlob: BlobRef
  sessionBlobs?: BlobRef[]
  sessionPersist?: boolean
  indexBlob: BlobRef
  nextWakeAt?: number | null
  /** Stable AresClaw ID. Pre-migration Cube manifests used the instance fingerprint here. */
  sandboxId?: string
  cubeSandboxId?: string
  reason: SyncReason
}

export interface WorkspaceFileEntry {
  path: string
  size: number
  mtimeMs: number
  isDotfile: boolean
}

export interface SessionToolSummary {
  name: string
  summary?: string
}

export interface SessionTranscriptMessage {
  role: 'user' | 'assistant' | 'tool'
  text: string
  thinking?: string
  tools?: SessionToolSummary[]
  timestamp?: number
}

export interface SessionSummary {
  sessionId: string
  title: string
  cwd: string
  createdAt: number
  updatedAt: number
  messageCount: number
  preview: string
  messages: SessionTranscriptMessage[]
}

export interface UserIndex {
  revision: number
  updatedAt: number
  files: WorkspaceFileEntry[]
  sessions: SessionSummary[]
}

export class RevisionConflictError extends Error {
  constructor(message = 'Manifest revision conflict') {
    super(message)
    this.name = 'RevisionConflictError'
  }
}

export function checkManifestRevision(key: string, current: number, expected: number, next: number) {
  if (current !== expected) throw new RevisionConflictError(`Expected revision ${expected} for ${key}, found ${current}`)
  if (next !== expected + 1) throw new RevisionConflictError(`Next manifest revision must be ${expected + 1}, got ${next}`)
}

export abstract class StorageBackend {
  abstract get(key: string): Promise<Buffer | null>
  matchesBlob?(ref: BlobRef): Promise<boolean>
  async getJson<T>(key: string): Promise<T | null> {
    const data = await this.get(key)
    return data ? JSON.parse(data.toString('utf8')) as T : null
  }
  /** Write bytes and verify SHA-256 by reading back from the backend. */
  abstract put(key: string, data: Buffer): Promise<BlobRef>
  putJson(key: string, value: unknown): Promise<BlobRef> {
    return this.put(key, Buffer.from(JSON.stringify(value)))
  }
  /** Atomically advance a manifest JSON only when current revision equals expectedRevision. */
  abstract putManifestIfRevision(manifestKey: string, manifest: UserManifest, expectedRevision: number): Promise<BlobRef>
  abstract delete(key: string): Promise<void>
  abstract list(prefix: string): Promise<string[]>
}
