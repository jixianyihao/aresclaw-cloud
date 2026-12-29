export type LifecycleMode = 'ephemeral' | 'standalone' | 'pause' | 'kill'

export interface SandboxPolicy {
  ephemeral: boolean
  idlePolicy: 'none' | 'pause' | 'kill'
  backupEnabled: boolean
  sessionPersist: boolean
}

export function policyForMode(mode: LifecycleMode): SandboxPolicy {
  return {
    ephemeral: mode === 'ephemeral',
    idlePolicy: mode === 'standalone' ? 'none' : mode === 'pause' ? 'pause' : 'kill',
    backupEnabled: mode !== 'ephemeral',
    sessionPersist: true,
  }
}

export function modeOf(policy: SandboxPolicy): LifecycleMode {
  if (policy.ephemeral) return 'ephemeral'
  return policy.idlePolicy === 'none' ? 'standalone' : policy.idlePolicy
}

// A governance override must not discard the only copy of a persistent workspace.
export function governedIdlePolicy(policy: SandboxPolicy, requested: SandboxPolicy['idlePolicy']) {
  return requested === 'kill' && !policy.ephemeral && !policy.backupEnabled ? policy.idlePolicy : requested
}

export interface LifecycleTimingOverrides {
  /** Idle seconds before pause/kill; null/undefined uses default, ignored when idlePolicy === 'none'. */
  idlePauseSec?: number | null
  /** Paused retention seconds before destroy; 0 means never expire paused, null/undefined uses default. */
  pauseRetentionSec?: number | null
}

// Cube's timeout is a safety net, in seconds. Gateway idle decisions use milliseconds.
export function lifecycleTiming(policy: SandboxPolicy, overrides?: LifecycleTimingOverrides) {
  const minute = 60_000
  const customIdleMs = overrides?.idlePauseSec != null && overrides.idlePauseSec > 0
    ? overrides.idlePauseSec * 1000
    : null
  const customRetentionMs = overrides?.pauseRetentionSec === 0
    ? null
    : overrides?.pauseRetentionSec != null && overrides.pauseRetentionSec > 0
      ? overrides.pauseRetentionSec * 1000
      : undefined

  switch (modeOf(policy)) {
    case 'ephemeral':
      // Recycle at turn completion. Also cap an unused workspace with no completed turn.
      return { timeoutSeconds: 300, idleMs: customIdleMs ?? 5 * minute, pauseRetentionMs: null }
    case 'standalone':
      return { timeoutSeconds: 86400, idleMs: null, pauseRetentionMs: null }
    case 'pause': {
      // Without a backup the suspended VM is the only copy. Retry connect on the same node.
      const idleMs = customIdleMs ?? 15 * minute
      const defaultRetentionMs = policy.backupEnabled ? 24 * 60 * minute : null
      const pauseRetentionMs = !policy.backupEnabled
        ? null
        : customRetentionMs !== undefined
          ? customRetentionMs
          : defaultRetentionMs
      return { timeoutSeconds: Math.max(86400, Math.ceil(idleMs / 1000) + 300), idleMs, pauseRetentionMs }
    }
    case 'kill': {
      const idleMs = customIdleMs ?? 30 * minute
      return { timeoutSeconds: Math.max(2100, Math.ceil(idleMs / 1000) + 300), idleMs, pauseRetentionMs: null }
    }
  }
}
