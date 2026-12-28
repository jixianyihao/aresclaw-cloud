import { randomBytes } from 'node:crypto'
import { inspectWorkspaceTarZst, parseDshStateTarZst } from '../storage/archive.js'
import type { Restic } from '../storage/restic.js'
import { reusableArchives, type ArchiveCheckpoint } from '../storage/reuse.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import { emptyWorkspaceRef, saveUserState } from '../storage/user-state.js'
import type { WorkspacePolicy } from './lifecycle-policy.js'
import type { ArchiveFingerprint, GuestControl, SandboxHandle } from './types.js'

interface CheckpointInput {
  storage: StorageBackend
  control: GuestControl
  handle: SandboxHandle
  restic?: Restic
  checkpoint?: ArchiveCheckpoint
  fp: ArchiveFingerprint
  reason: SyncReason
  prevManifest: UserManifest | null
  nextWakeAt?: number | null
  updatedAt: number
  policy?: WorkspacePolicy
  profilePersist?: boolean
  guestSnapshot?: string
}

/** Stage immutable objects. The pool rechecks ownership before publishing by CAS. */
export async function buildCheckpoint(input: CheckpointInput) {
  const { storage, control, handle, restic, checkpoint, fp, reason, prevManifest, nextWakeAt, updatedAt, policy } = input
  const user = handle.user
  const workspaceId = handle.workspaceId && handle.workspaceId !== user ? handle.workspaceId : undefined
  const profilePersist = input.profilePersist ?? handle.profilePersist ?? true
  if (prevManifest && prevManifest.user !== user) throw new Error('Unexpected archive owner')
  const guestSnapshot = policy?.backupEnabled === false ? undefined : input.guestSnapshot
  const saveWorkspace = !guestSnapshot && policy?.backupEnabled !== false
  const reuse = prevManifest ? await reusableArchives(storage, prevManifest, checkpoint, fp, {
    restic: !!restic,
    sessionPersist: policy?.sessionPersist,
    backupEnabled: saveWorkspace,
    periodicUnchangedAlarm: reason === 'periodic' && prevManifest.nextWakeAt === nextWakeAt &&
      prevManifest.guestSnapshot === guestSnapshot,
  }) : {}
  if (!reuse) return null

  const expectedRevision = prevManifest?.revision ?? 0
  const revision = expectedRevision + 1
  const revRoot = workspaceId ? `users/${user}/workspaces/${workspaceId}/revs` : `users/${user}/revs`
  const revPrefix = `${revRoot}/${String(revision).padStart(6, '0')}-${randomBytes(4).toString('hex')}`
  const workspace = async () => {
    if (!saveWorkspace) return { ref: emptyWorkspaceRef(), files: [] }
    if (reuse.workspace) return reuse.workspace
    const data = await control.exportArchive(handle, 'workspace')
    const files = inspectWorkspaceTarZst(data)
    const ref = restic ? await restic.backup(user, data) : await storage.put(`${revPrefix}/workspace.tar.zst`, data)
    return { ref, files }
  }
  const state = async () => {
    if (reuse.dsh) return reuse.dsh
    if (!policy) {
      const data = await control.exportArchive(handle, 'dsh-state')
      const sessions = parseDshStateTarZst(data)
      const ref = await storage.put(`${revPrefix}/dsh-state.tar.zst`, data)
      return { ref, sessions, sessionBlobs: [] }
    }
    // Direct uploads contain the whole profile. Filter managed paths before publishing.
    const direct = profilePersist && handle.allowSkillInstall !== false
      ? await control.uploadUserState?.(handle, storage, revPrefix, policy.sessionPersist, prevManifest, profilePersist)
      : undefined
    const saved = direct ?? await saveUserState(
      storage, user, revPrefix, await control.exportArchive(handle, 'dsh-state'), policy.sessionPersist,
      prevManifest, { workspaceId, profilePersist, allowSkillInstall: handle.allowSkillInstall },
    )
    if (!policy.sessionPersist && (saved.sessionBlobs.length || saved.sessions.length)) {
      throw new Error('Unexpected session data with session persistence disabled')
    }
    return { ref: saved.dshStateBlob, sessions: saved.sessions, sessionBlobs: saved.sessionBlobs }
  }
  const [ws, dsh] = await Promise.all([workspace(), state()])
  const index: UserIndex = { revision, updatedAt, files: ws.files, sessions: dsh.sessions }
  const manifest: UserManifest = {
    schemaVersion: 1, user, revision, updatedAt, reason, nextWakeAt, sandboxId: handle.id,
    workspaceBlob: ws.ref, dshStateBlob: dsh.ref,
    ...(guestSnapshot ? { guestSnapshot } : {}),
    ...(policy ? { sessionPersist: policy.sessionPersist, sessionBlobs: dsh.sessionBlobs } : {}),
    indexBlob: await storage.putJson(`${revPrefix}/index.json`, index),
  }
  const workspaceStatus = guestSnapshot ? 'guest' : !saveWorkspace ? 'disabled' : reuse.workspace ? 'reused' : 'saved'
  const skipped = saveWorkspace && !reuse.workspace ? fp.oversizedFiles?.length : 0
  if (skipped) console.warn('CUBE_BACKUP_SKIPPED_LARGE_FILES', handle.id, skipped)
  const detail = `rev=${revision} files=${ws.files.length} sessions=${dsh.sessions.length} reason=${reason}` +
    ` workspace=${workspaceStatus} dsh=${reuse.dsh ? 'reused' : 'saved'}` +
    (skipped ? ` 跳过${skipped === 20 ? '至少' : ''}${skipped} 个超过 100 MiB 的文件` : '')
  return { manifest, expectedRevision, detail }
}
