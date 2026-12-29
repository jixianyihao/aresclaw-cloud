import type { SavedUserState } from '../storage/user-state.js'
import type { StorageBackend, UserManifest } from '../storage/types.js'

export type SandboxProvider = 'local' | 'aliyun-e2b' | 'cubesandbox'

export interface SandboxCreateOptions {
  ttlMs?: number
  /** Explicit CubeSandbox template ID/alias selected from a SandboxProfile. */
  template?: string
  /** Stable business sandbox ID. Defaults to the owner's account. */
  sandboxId?: string
  /** Applied SandboxProfile code (e.g. standard | developer | batch). */
  profileCode?: string
  /** Whether user-level profile/ & installed plugins are persisted/restored. */
  profilePersist?: boolean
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
  sandboxId?: string
  profileCode?: string
  profilePersist?: boolean
  allowSkillInstall?: boolean
  provider: SandboxProvider
  serviceUrl: string
  serviceToken: string
  /** Native CubeSandbox routing ID. Never expose the runtime handle as the business ID. */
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
    previous?: UserManifest | null, profilePersist?: boolean): Promise<SavedUserState | undefined>
  startDshAndWait(handle: SandboxHandle, timeoutMs?: number): Promise<{dshPid: number | null; launchPath: string | null}>
  stopDsh(handle: SandboxHandle): Promise<void>
  fingerprint(handle: SandboxHandle): Promise<ArchiveFingerprint>
  exportArchive(handle: SandboxHandle, target: ArchiveTarget): Promise<Buffer>
  importArchive(handle: SandboxHandle, target: ArchiveTarget, data: Buffer, clean: boolean): Promise<void>
}

export interface RunningSandboxRoute {
  handle: SandboxHandle
  launchPath: string
  dshPid: number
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
  /** Read direct CubeProxy route metadata without calling Sandbox.connect() or envd. */
  resolveRunning?(bindingKey: string, ownerSub?: string): Promise<RunningSandboxRoute | null>
  /** Attach an on-demand envd/control handle to an already-running VM without calling connect(). */
  attachRunning?(bindingKey: string, expectedId?: string, ownerSub?: string): Promise<SandboxHandle | null>
  /** Extend a running VM's Cube timeout directly via CubeAPI without holding an active handle. */
  extendById?(cubeSandboxId: string, ttlMs: number): Promise<boolean>
  recoverRunning?(bindingKey: string, expectedId?: string, ownerSub?: string): Promise<SandboxHandle | null>
  /** Use only after a confirmed pause and a successful archive checkpoint under the account lease. */
  savePaused?(handle: SandboxHandle, revision: number): Promise<boolean>
  /** After a successful connect, allow lease-aware rollback before dropping a failed attachment. */
  recoverPaused?(bindingKey: string, manifest: UserManifest | null, ownerSub?: string,
    rollback?: (handle: SandboxHandle) => Promise<void>): Promise<SandboxHandle | null>
  discardPaused?(bindingKey: string, manifest: UserManifest, requireRecord?: boolean, ownerSub?: string): Promise<void>
  /** Provider-confirmed losses and running account bindings, using local handle IDs. */
  reconcile?(): Promise<{ lost: Set<string>; running: Map<string, string> }>
  /** Live single-VM state probe for rare dangling quota reconciliation. */
  probeState?(cubeSandboxId: string): Promise<'missing' | 'paused' | 'running' | 'unknown'>
  /** Drop only this process's references. Preserve the VM and its durable credentials. */
  detach?(handle: SandboxHandle): void
  extend(handle: SandboxHandle): Promise<boolean>
  destroy(handle: SandboxHandle): Promise<void>
}
