import type { SavedUserState } from '../storage/user-state.js'
import type { StorageBackend, UserManifest } from '../storage/types.js'

export type SandboxProvider = 'local' | 'aliyun-e2b' | 'cubesandbox'

export interface SandboxCreateOptions {
  ttlMs?: number
  /** Stable per-user working directory path so restored DSH workspace metadata matches. */
  workDir?: string
  /** Stable per-user DSH_HOME path. */
  dshHome?: string
  /** Delay DSH startup until both stored archives are restored. */
  deferStart?: boolean
  /** Optional model proxy URL for DeepSeek (used in local mode so real API keys never enter the sandbox). */
  modelProxyUrl?: string
  /** Optional model proxy URL for MiniMax CN. */
  minimaxProxyUrl?: string
  /** Optional ephemeral token for model proxy authentication. */
  modelProxyToken?: string
}

export interface SandboxHandle {
  id: string
  user: string
  provider: SandboxProvider
  serviceUrl: string
  serviceToken: string
  /** Internal CubeProxy route. Only id (a digest) may appear in portal responses. */
  cubeSandboxId?: string
  workDir: string
  dshHome: string
  createdAt: number
  renewedAt: number
  ttlMs?: number
  startupMs?: Record<string, number>
  meta?: Record<string, unknown>
}

export type ArchiveTarget = 'workspace' | 'dsh-state'

export interface ArchiveFingerprint {
  fingerprint: string
  workEntries: number
  dshEntries: number
  workspaceFingerprint?: string
  dshFingerprint?: string
  oversizedFiles?: { path: string; size: number }[]
}

export interface GuestControl {
  uploadUserState?(handle: SandboxHandle, storage: StorageBackend, version: string, sessionPersist: boolean,
    previous?: UserManifest | null): Promise<SavedUserState | undefined>
  startDshAndWait(handle: SandboxHandle, timeoutMs?: number): Promise<{dshPid: number | null; launchPath: string | null}>
  stopDsh(handle: SandboxHandle): Promise<void>
  fingerprint(handle: SandboxHandle): Promise<ArchiveFingerprint>
  exportArchive(handle: SandboxHandle, target: ArchiveTarget): Promise<Buffer>
  importArchive(handle: SandboxHandle, target: ArchiveTarget, data: Buffer, clean: boolean): Promise<void>
}

export interface SandboxRuntime {
  userSandbox?(handle: SandboxHandle): import('e2b').Sandbox
  readonly control: GuestControl
  readonly provider: SandboxProvider
  create(user: string, options: SandboxCreateOptions): Promise<SandboxHandle>
  /** False means still running and safe to keep serving (e.g. an open exec). */
  pause?(handle: SandboxHandle): Promise<boolean>
  /** Null only after confirming the original sandbox no longer exists. */
  connect?(handle: SandboxHandle): Promise<Record<string, number> | null>
  /** A live attachment is independent of the last archive, which may not exist yet. */
  saveRunning?(handle: SandboxHandle, pausedRevision?: number): Promise<boolean>
  recoverRunning?(user: string, expectedId?: string): Promise<SandboxHandle | null>
  /** Use only after a confirmed pause and a successful archive checkpoint under the account lease. */
  savePaused?(handle: SandboxHandle, revision: number): Promise<boolean>
  recoverPaused?(user: string, manifest: UserManifest | null): Promise<SandboxHandle | null>
  discardPaused?(user: string, manifest: UserManifest, requireRecord?: boolean): Promise<void>
  /** Provider-confirmed losses and running account bindings, using local handle IDs. */
  reconcile?(): Promise<{ lost: Set<string>; running: Map<string, string> }>
  /** Drop only this process's references. Preserve the VM and its durable credentials. */
  detach?(handle: SandboxHandle): void
  extend(handle: SandboxHandle): Promise<boolean>
  destroy(handle: SandboxHandle): Promise<void>
}
