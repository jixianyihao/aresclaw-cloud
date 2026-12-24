export type SandboxProvider = 'local' | 'aliyun-e2b' | 'cubesandbox'

export interface SandboxCreateOptions {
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
  startupMs?: Record<string, number>
  meta?: Record<string, unknown>
}

export type ArchiveTarget = 'workspace' | 'dsh-state'

export interface GuestControl {
  startDshAndWait(handle: SandboxHandle, timeoutMs?: number): Promise<{dshPid: number | null; launchPath: string | null}>
  stopDsh(handle: SandboxHandle): Promise<void>
  fingerprint(handle: SandboxHandle): Promise<{ fingerprint: string; workEntries: number; dshEntries: number }>
  exportArchive(handle: SandboxHandle, target: ArchiveTarget): Promise<Buffer>
  importArchive(handle: SandboxHandle, target: ArchiveTarget, data: Buffer, clean: boolean): Promise<void>
}

export interface SandboxRuntime {
  readonly control: GuestControl
  readonly provider: SandboxProvider
  create(user: string, options: SandboxCreateOptions): Promise<SandboxHandle>
  /** False means still running and safe to keep serving (e.g. an open exec). */
  pause?(handle: SandboxHandle): Promise<boolean>
  /** Null only after confirming the original sandbox no longer exists. */
  connect?(handle: SandboxHandle): Promise<Record<string, number> | null>
  extend(handle: SandboxHandle): Promise<boolean>
  destroy(handle: SandboxHandle): Promise<void>
  isAlive(handle: SandboxHandle): Promise<boolean>
}
