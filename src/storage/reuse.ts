import { createHash } from 'node:crypto'
import type { ArchiveFingerprint } from '../runtime/types.js'
import type { BlobRef, StorageBackend, UserIndex, UserManifest } from './types.js'
import { isEmptyWorkspace, mapArchiveBatches, matchesStoredBlob } from './user-state.js'

export interface ArchiveCheckpoint {
  manifestHash: string
  fp: ArchiveFingerprint
}

interface ReusableArchives {
  workspace?: { ref: BlobRef; files: UserIndex['files'] }
  dsh?: { ref: BlobRef; sessionBlobs: BlobRef[]; sessions: UserIndex['sessions'] }
}

function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex')
}

// A fresh restore has no checkpoint. Return null only when the entire sync can be skipped.
export async function reusableArchives(
  storage: StorageBackend,
  manifest: UserManifest,
  checkpoint: ArchiveCheckpoint | undefined,
  fp: ArchiveFingerprint,
  options: { restic: boolean; periodicUnchangedAlarm: boolean; sessionPersist?: boolean; backupEnabled?: boolean },
): Promise<ReusableArchives | null> {
  if (!checkpoint || checkpoint.manifestHash !== sha256(JSON.stringify(manifest))) return {}
  const persist = options.sessionPersist !== false
  const disabled = options.backupEnabled === false
  // Fingerprints describe files, not policies. On a policy change publish a new
  // index even when the guest did not touch a single file.
  if ((options.sessionPersist !== undefined) !== (manifest.sessionBlobs !== undefined) ||
      persist !== (manifest.sessionPersist !== false) || disabled !== isEmptyWorkspace(manifest.workspaceBlob) ||
      (!persist && manifest.sessionBlobs?.length)) return {}
  const sessionBlobs = manifest.sessionBlobs ?? []
  const previous = checkpoint.fp
  if (!fp.workspaceFingerprint && !fp.dshFingerprint) {
    return options.periodicUnchangedAlarm && fp.fingerprint === previous.fingerprint ? null : {}
  }
  const workspace = disabled || (!options.restic && fp.workspaceFingerprint && fp.workspaceFingerprint === previous.workspaceFingerprint)
  const dsh = fp.dshFingerprint && fp.dshFingerprint === previous.dshFingerprint
  if (!workspace && !dsh) return {}

  // S3 can confirm unchanged objects with HEADs, without downloading transcripts.
  const canSkip = options.periodicUnchangedAlarm && workspace && dsh && storage.matchesBlob
  const [indexOk, workspaceOk, dshOk] = await Promise.all([
    canSkip && matchesStoredBlob(storage, manifest.indexBlob),
    disabled || (workspace && matchesStoredBlob(storage, manifest.workspaceBlob)),
    dsh && mapArchiveBatches([manifest.dshStateBlob, ...sessionBlobs], ref => matchesStoredBlob(storage, ref)).then(ok => ok.every(Boolean)),
  ])
  if (indexOk && workspaceOk && dshOk) return null
  if (!workspaceOk && !dshOk) return {}
  const raw = await storage.get(manifest.indexBlob.key)
  if (!raw || sha256(raw) !== manifest.indexBlob.sha256) return {}
  const index = JSON.parse(raw.toString('utf8')) as UserIndex
  if (index.revision !== manifest.revision || !Array.isArray(index.files) || !Array.isArray(index.sessions)) return {}
  if (options.periodicUnchangedAlarm && workspaceOk && dshOk) return null
  return {
    workspace: workspaceOk ? { ref: manifest.workspaceBlob, files: disabled ? [] : index.files } : undefined,
    dsh: dshOk ? { ref: manifest.dshStateBlob, sessionBlobs, sessions: persist ? index.sessions : [] } : undefined,
  }
}
