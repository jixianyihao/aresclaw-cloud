import type { GatewayCache } from '../storage/redis.js'
import type { NativePolicy } from '../agent/native.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { BusinessTemplates, SandboxProfile } from '../agent/templates.js'
import type { SandboxRecord, Sandboxes } from '../agent/sandboxes.js'
import type { SecretBox } from '../auth/seal.js'
import type { SandboxRun, BackupControl } from './sandbox-run.js'
import type { SyncReason } from '../storage/types.js'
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

export interface SyncSummary {
  sandboxId: string
  backupEnabled: boolean
  sessionsExcluded?: boolean
  reused: boolean
  snapshotId: string | null
  skippedLargeFiles: number
  nextWakeAt: number | null
  reason: SyncReason
  syncedAt: number | null
}

export interface SandboxStatusView {
  state: PoolState
  sessionsExcluded?: boolean
  skippedLargeFiles?: number
  id: string | null
  provider: SandboxProvider | null
  createdAt: number | null
  renewedAt: number | null
  lastSyncedAt: number | null
  lastSyncReason: SyncReason | null
  lastSnapshotId?: string | null
  idleDeadline: number | null
  wsConnections: number
  syncError: string | null
  lastError: string | null
}

export interface SandboxSummaryView {
  sandboxId: string
  name: string
  profileCode: string
  profileUnavailable?: boolean
  isDefault: boolean
  state: PoolState
  lastActiveAt: number
  createdAt: number
  allowSkillInstall: boolean
}

export type SleepCommand =
  | { id: string; action: 'pause' | 'destroy' | 'expire' }
  | { id: string; action: 'idle'; epoch: number }

export interface ActiveEntry {
  sandboxId: string
  run: SandboxRun
  profile?: SandboxProfile
  liveHandoff?: boolean
  oauthOnly?: boolean
  dshPid?: number | null
  launchPath?: string
  pendingDestroy?: { holder?: string }
  paused?: { checkedAt: number; nextWakeAt?: number | null; durable?: boolean }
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
  wsConnections: number
  syncError: { message: string; at: number; snapshotId: string | null } | null
  syncFailures: number
  retryAfter: number
  lastError: string | null
}

// A failed final snapshot may restart DSH without replacing the VM.
export function matchesRunningDsh(entry: ActiveEntry, row: SandboxRecord | null): row is SandboxRecord {
  return row?.state === 'running' && row.ownerSub === entry.handle.user &&
    row.cubeSandboxId === entry.handle.id && row.dshPid === (entry.dshPid ?? null) &&
    row.launchPath === (entry.launchPath ?? null)
}

export interface CachedRunningRoute {
  id: string
  user: string
  sandboxId?: string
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
  dshPid?: number | null
  leaseEpoch?: number
  dshCookie?: string
}

/** Observer interface decoupling telemetry, catalog metrics, billing, or alerting from pool state transitions. */
export interface PoolLifecycleObserver {
  onStarted?(info: {
    user: string
    sandboxId: string
    handle: SandboxHandle
    profile?: SandboxProfile
    leaseEpoch: number
    bootMs: number
    at: number
  }): Promise<void> | void
  onResumed?(info: {
    user: string
    sandboxId: string
    handle: SandboxHandle
    profile?: SandboxProfile
    bootMs?: number
    countBoot: boolean
    at: number
  }): Promise<void> | void
  onSynced?(info: {
    user: string
    sandboxId: string
    snapshotId: string | null
    created: boolean
    oversizedSkippedCount: number
    nextWakeAt: number | null
    syncedAt: number | null
  }): Promise<void> | void
  onPaused?(info: {
    user: string
    sandboxId: string
    at: number
    runtimeSec: number
  }): Promise<void> | void
  onStopped?(info: {
    user: string
    sandboxId: string
    reason: string
    at: number
    runtimeSec: number
  }): Promise<void> | void
  onError?(info: {
    user: string
    sandboxId: string
    state?: 'stopped' | 'paused'
    error: string
    at: number
  }): Promise<void> | void
}

export interface AccountPoolOptions {
  sandboxes: Sandboxes
  templates?: BusinessTemplates
  governance?: UserGovernanceStore
  observers?: PoolLifecycleObserver[]
  guestBackup?: BackupControl
  cache?: GatewayCache
  sealBox?: Pick<SecretBox, 'seal' | 'open'>
  runtime: SandboxRuntime
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  activeGrant?: (user: string) => Promise<WebGrant | undefined>
  idleTimeoutMs: number
  syncIntervalMs: number
  renewIntervalMs: number
  onSandboxDestroyed?: (handle: SandboxHandle) => void
  native?: NativePolicy
  clock?: () => number
}

export function routeToHandle(route: CachedRunningRoute, now: number): SandboxHandle {
  return {
    id: route.id,
    user: route.user,
    ...(route.sandboxId && route.sandboxId !== route.user ? { sandboxId: route.sandboxId } : {}),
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
