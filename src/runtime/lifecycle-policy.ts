export type LifecycleMode = 'ephemeral' | 'standalone' | 'pause' | 'kill'

export interface WorkspacePolicy {
  ephemeral: boolean
  idlePolicy: 'none' | 'pause' | 'kill'
  backupEnabled: boolean
  sessionPersist: boolean
}

export function policyForMode(mode: LifecycleMode): WorkspacePolicy {
  return {
    ephemeral: mode === 'ephemeral',
    idlePolicy: mode === 'standalone' ? 'none' : mode === 'pause' ? 'pause' : 'kill',
    backupEnabled: mode !== 'ephemeral',
    sessionPersist: true,
  }
}

export function modeOf(policy: WorkspacePolicy): LifecycleMode {
  if (policy.ephemeral) return 'ephemeral'
  return policy.idlePolicy === 'none' ? 'standalone' : policy.idlePolicy
}

// Cube's timeout is a safety net, in seconds. Gateway idle decisions use milliseconds.
export function lifecycleTiming(policy: WorkspacePolicy) {
  const minute = 60_000
  switch (modeOf(policy)) {
    case 'ephemeral':
      // Recycle at turn completion. Also cap an unused workspace with no completed turn.
      return { timeoutSeconds: 300, idleMs: 5 * minute, pauseRetentionMs: null }
    case 'standalone':
      return { timeoutSeconds: 86400, idleMs: null, pauseRetentionMs: null }
    case 'pause':
      // Without a backup the suspended VM is the only copy. Retry connect on the same node.
      return { timeoutSeconds: 86400, idleMs: 15 * minute, pauseRetentionMs: policy.backupEnabled ? 24 * 60 * minute : null }
    case 'kill':
      return { timeoutSeconds: 2100, idleMs: 30 * minute, pauseRetentionMs: null }
  }
}
