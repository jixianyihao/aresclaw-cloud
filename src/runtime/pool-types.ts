import type { Restic } from '../storage/restic.js'
import type { GatewayCache } from '../storage/redis.js'
import type { NativePolicy } from '../agent/native.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { BusinessTemplates, SandboxProfile } from '../agent/templates.js'
import type { Workspaces } from '../agent/workspaces.js'
import type { SecretBox } from '../auth/seal.js'
import type { WorkspaceRun, BackupControl } from './workspace-run.js'
import type { ArchiveCheckpoint } from '../storage/reuse.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { SandboxHandle, SandboxProvider, SandboxRuntime } from './types.js'

export interface LifecycleEvent {
  at: number
  type:
    | 'wake'
    | 'sandbox-created'
    | 'sandbox-paused'
    | 'sandbox-resumed'
    | 'state-restored'
    | 'dsh-ready'
    | 'sync-ok'
    | 'sync-skipped'
    | 'sync-error'
    | 'sleep'
    | 'renew'
    | 'error'
  detail?: string
  elapsedMs?: Record<string, number>
}

export type PoolState = 'sleeping' | 'waking' | 'running' | 'syncing' | 'paused' | 'error'

export interface SandboxStatusView {
  state: PoolState
  skippedLargeFiles?: number
  id: string | null
  provider: SandboxProvider | null
  createdAt: number | null
  renewedAt: number | null
  lastSyncedAt: number | null
  lastSyncReason: SyncReason | null
  idleDeadline: number | null
  wsConnections: number
  syncError: string | null
  lastError: string | null
}

export interface WorkspaceSummaryView {
  workspaceId: string
  name: string
  profileCode: string
  isDefault: boolean
  state: PoolState
  sandboxId: string | null
  lastActiveAt: number
  createdAt: number
  allowSkillInstall: boolean
  userPolicyMutable: boolean
}

export interface ActiveEntry {
  workspaceId: string
  run?: WorkspaceRun
  profile?: SandboxProfile
  turnEnded?: boolean
  liveHandoff?: boolean
  oauthOnly?: boolean
  launchPath?: string
  pendingDestroy?: { manifest: UserManifest | null }
  paused?: { manifest: UserManifest; checkedAt: number; durable?: boolean }
  protectUntil: number
  runningSince: number
  renewing?: Promise<void>
  handle: SandboxHandle
  dshCookie: string
  webCookies: WeakMap<WebGrant, string>
  state: PoolState
  lastSyncedAt: number | null
  lastSyncReason: SyncReason | null
  lastSyncAttemptAt: number
  checkpoint?: ArchiveCheckpoint
  wsConnections: number
  syncError: string | null
  syncFailures: number
  retryAfter: number
  lastError: string | null
}

export interface CachedRunningRoute {
  id: string
  user: string
  workspaceId?: string
  profileCode?: string
  profilePersist?: boolean
  provider: SandboxProvider
  cubeSandboxId?: string
  serviceUrl: string
  serviceToken: string
  workDir: string
  dshHome: string
  createdAt: number
  template?: string
  launchPath: string
  leaseEpoch?: number
  dshCookie?: string
}

/** Observer interface decoupling telemetry, catalog metrics, billing, or alerting from pool state transitions. */
export interface PoolLifecycleObserver {
  onStarted?(info: {
    user: string
    workspaceId: string
    handle: SandboxHandle
    profile?: SandboxProfile
    leaseEpoch: number
    bootMs: number
    at: number
  }): Promise<void> | void
  onResumed?(info: {
    user: string
    workspaceId: string
    handle: SandboxHandle
    profile?: SandboxProfile
    bootMs?: number
    countBoot: boolean
    at: number
  }): Promise<void> | void
  onSynced?(info: {
    user: string
    workspaceId: string
    projectName?: string
    manifest: UserManifest
    index: UserIndex | null
    guestSnapshot?: string
    oversizedSkippedCount: number
    nextWakeAt?: number | null
    syncedAt: number
  }): Promise<void> | void
  onPaused?(info: {
    user: string
    workspaceId: string
    at: number
    runtimeSec: number
  }): Promise<void> | void
  onStopped?(info: {
    user: string
    workspaceId: string
    reason: string
    at: number
    runtimeSec: number
  }): Promise<void> | void
  onError?(info: {
    user: string
    workspaceId: string
    state?: 'stopped' | 'paused'
    error: string
    at: number
  }): Promise<void> | void
  onProjectCreated?(info: { user: string; workspaceId: string; name: string }): Promise<void> | void
  onProjectDeleted?(info: { user: string; workspaceId: string }): Promise<void> | void
  onActivityFlushed?(userActivity: Map<string, number>): Promise<void> | void
}

export interface AccountPoolOptions {
  workspaces?: Workspaces
  templates?: BusinessTemplates
  governance?: UserGovernanceStore
  observers?: PoolLifecycleObserver[]
  guestBackup?: BackupControl
  cache?: GatewayCache
  sealBox?: Pick<SecretBox, 'seal' | 'open'>
  runtime: SandboxRuntime
  storage: StorageBackend
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  activeGrant?: (user: string) => WebGrant | undefined
  idleTimeoutMs: number
  syncIntervalMs: number
  renewIntervalMs: number
  onSandboxDestroyed?: (handle: SandboxHandle) => void
  restic?: Restic
  native?: NativePolicy
  clock?: () => number
}

export function routeToHandle(route: CachedRunningRoute, now: number): SandboxHandle {
  return {
    id: route.id,
    user: route.user,
    ...(route.workspaceId && route.workspaceId !== route.user ? { workspaceId: route.workspaceId } : {}),
    ...(route.profileCode ? { profileCode: route.profileCode } : {}),
    ...(route.profilePersist !== undefined ? { profilePersist: route.profilePersist } : {}),
    provider: route.provider,
    ...(route.cubeSandboxId ? { cubeSandboxId: route.cubeSandboxId } : {}),
    serviceUrl: route.serviceUrl,
    serviceToken: route.serviceToken,
    workDir: route.workDir,
    dshHome: route.dshHome,
    createdAt: route.createdAt,
    renewedAt: now,
    ...(route.template ? { meta: { cubeTemplate: route.template } } : {}),
  }
}
