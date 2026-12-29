import type { SandboxRecord } from '../agent/sandboxes.js'

export type SandboxProvider = 'local' | 'cubesandbox'

export interface SandboxCreateOptions {
  onAllocated?: (cubeSandboxId: string) => Promise<void>
  ttlMs?: number
  template?: string
  sandboxId?: string
  profileCode?: string
  profilePersist?: boolean
  workDir?: string
  dshHome?: string
  deferStart?: boolean
  modelProxyUrl?: string
  minimaxProxyUrl?: string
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
  /** Native CubeSandbox routing ID. Never expose externally. */
  cubeSandboxId?: string
  /** In-memory envd access token (sealed into sandboxes.envd_token_enc at rest). */
  envdToken?: string
  workDir: string
  dshHome: string
  createdAt: number
  renewedAt: number
  ttlMs?: number
  startupMs?: Record<string, number>
  meta?: Record<string, unknown>
}

export interface GuestControl {
  startDshAndWait(handle: SandboxHandle, timeoutMs?: number): Promise<{ dshPid: number | null; launchPath: string | null }>
  stopDsh(handle: SandboxHandle): Promise<void>
}

export interface RunningSandboxRoute {
  handle: SandboxHandle
  launchPath: string
  dshPid: number
}

export interface SandboxRuntime {
  readonly control: GuestControl
  readonly provider: SandboxProvider
  create(user: string, options: SandboxCreateOptions): Promise<SandboxHandle>
  pause?(handle: SandboxHandle): Promise<boolean>
  connect?(handle: SandboxHandle): Promise<Record<string, number> | null>
  /** Resolve direct CubeProxy route metadata from the persisted sandboxes row. */
  resolveRunning?(row: SandboxRecord): RunningSandboxRoute | null
  /** Attach an on-demand envd handle to an already-running VM without calling connect(). */
  attachRunning?(row: SandboxRecord): Promise<SandboxHandle | null>
  /** Reconnect & verify DSH on a running or paused VM from its sandboxes row. */
  rejoin?(row: SandboxRecord, rollback?: (handle: SandboxHandle) => Promise<void>): Promise<SandboxHandle | null>
  /** Delete a confirmed paused VM directly via CubeAPI without waking it. */
  discardPaused?(row: SandboxRecord): Promise<void>
  /** Finish a previously authorized deletion without resuming the guest. */
  destroyById?(cubeSandboxId: string): Promise<void>
  extendById?(cubeSandboxId: string, ttlMs: number): Promise<boolean>
  reconcile?(): Promise<{ lost: Set<string>; running: Map<string, string> }>
  probeState?(cubeSandboxId: string): Promise<'missing' | 'paused' | 'running' | 'unknown'>
  detach?(handle: SandboxHandle): void
  extend(handle: SandboxHandle): Promise<boolean>
  destroy(handle: SandboxHandle): Promise<void>
}
