import { createHash } from 'node:crypto'
import type { ArchiveFingerprint } from '../runtime/types.js'
import type { BlobRef, StorageBackend, UserIndex, UserManifest } from './types.js'

export interface ArchiveCheckpoint {
  manifestHash: string
  fp: ArchiveFingerprint
}

interface ReusableArchives {
  workspace?: { ref: BlobRef; files: UserIndex['files'] }
  dsh?: { ref: BlobRef; sessions: UserIndex['sessions'] }
}

function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex')
}

async function matches(storage: StorageBackend, ref: BlobRef) {
  if (storage.matchesBlob) return storage.matchesBlob(ref)
  const bytes = await storage.get(ref.key)
  return !!bytes && bytes.length === ref.bytes && sha256(bytes) === ref.sha256
}

// A fresh restore has no checkpoint. Return null only when the entire sync can be skipped.
export async function reusableArchives(
  storage: StorageBackend,
  manifest: UserManifest,
  checkpoint: ArchiveCheckpoint | undefined,
  fp: ArchiveFingerprint,
  options: { restic: boolean; periodicUnchangedAlarm: boolean },
): Promise<ReusableArchives | null> {
  if (!checkpoint || checkpoint.manifestHash !== sha256(JSON.stringify(manifest))) return {}
  const previous = checkpoint.fp
  if (!fp.workspaceFingerprint && !fp.dshFingerprint) {
    return options.periodicUnchangedAlarm && fp.fingerprint === previous.fingerprint ? null : {}
  }
  const workspace = !options.restic && fp.workspaceFingerprint && fp.workspaceFingerprint === previous.workspaceFingerprint
  const dsh = fp.dshFingerprint && fp.dshFingerprint === previous.dshFingerprint
  if (!workspace && !dsh) return {}

  // S3 can confirm an unchanged revision with three HEADs, without downloading transcripts.
  const canSkip = options.periodicUnchangedAlarm && workspace && dsh && storage.matchesBlob
  const [indexOk, workspaceOk, dshOk] = await Promise.all([
    canSkip && matches(storage, manifest.indexBlob),
    workspace && matches(storage, manifest.workspaceBlob),
    dsh && matches(storage, manifest.dshStateBlob),
  ])
  if (indexOk && workspaceOk && dshOk) return null
  if (!workspaceOk && !dshOk) return {}
  const raw = await storage.get(manifest.indexBlob.key)
  if (!raw || sha256(raw) !== manifest.indexBlob.sha256) return {}
  const index = JSON.parse(raw.toString('utf8')) as UserIndex
  if (index.revision !== manifest.revision || !Array.isArray(index.files) || !Array.isArray(index.sessions)) return {}
  if (options.periodicUnchangedAlarm && workspaceOk && dshOk) return null
  return {
    workspace: workspaceOk ? { ref: manifest.workspaceBlob, files: index.files } : undefined,
    dsh: dshOk ? { ref: manifest.dshStateBlob, sessions: index.sessions } : undefined,
  }
}
