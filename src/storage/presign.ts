import { S3Storage } from './s3.js'
import { userStateKey } from './user-state.js'
import type { BlobRef, StorageBackend } from './types.js'
import type { SignedTransfer } from './presign-aws.js'

/** Server-side only. There is no HTTP endpoint for signing raw archive keys or workspace backups. */
export async function presignArchive(
  storage: StorageBackend, user: string, ref: BlobRef, method: 'GET' | 'PUT',
  maxBytes = 100 * 1024 * 1024, workspaceId?: string,
): Promise<SignedTransfer | undefined> {
  if (!(storage instanceof S3Storage)) return undefined
  const scopedWs = workspaceId && workspaceId !== user ? workspaceId : undefined
  const match = scopedWs
    ? /^users\/[^/]+\/workspaces\/[^/]+\/(?:profile|sessions\/([a-zA-Z0-9_-]+))\/([a-zA-Z0-9_-]+)\.tar\.zst$/.exec(ref.key)
    : /^users\/[^/]+\/(?:profile|sessions\/([a-zA-Z0-9_-]+))\/([a-zA-Z0-9_-]+)\.tar\.zst$/.exec(ref.key)
  if (!match || ref.key !== userStateKey(user, match[2]!, match[1], scopedWs) ||
      !Number.isSafeInteger(maxBytes) || ref.bytes < 1 || ref.bytes > maxBytes) {
    throw new Error('Invalid state transfer scope')
  }
  return storage.presign(ref, method)
}
