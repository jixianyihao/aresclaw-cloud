import type { SandboxRuntime } from './types.js'

export interface RegisteredCluster {
  clusterId: string
  provider: SandboxRuntime['provider']
  runtime: SandboxRuntime
  label?: string
  defaultCluster: boolean
}

/**
 * Multi-cluster sandbox runtime registry.
 * Allows routing allocation/connection to named clusters (`default`, `zone-a`, `gpu-pool`, etc.)
 * without hardcoding provider conditionals across the gateway or management APIs.
 */
export class ClusterRuntimeRegistry {
  private readonly clusters = new Map<string, RegisteredCluster>()
  private defaultId = 'default'

  register(clusterId: string, runtime: SandboxRuntime, options?: { label?: string; isDefault?: boolean }): void {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(clusterId)) {
      throw new Error(`Invalid clusterId: ${clusterId}`)
    }
    const isDefault = Boolean(options?.isDefault) || this.clusters.size === 0
    if (isDefault) {
      for (const item of this.clusters.values()) item.defaultCluster = false
      this.defaultId = clusterId
    }
    this.clusters.set(clusterId, {
      clusterId,
      provider: runtime.provider,
      runtime,
      label: options?.label,
      defaultCluster: isDefault,
    })
  }

  get(clusterId?: string): SandboxRuntime {
    const id = clusterId || this.defaultId
    const entry = this.clusters.get(id)
    if (!entry) throw new Error(`Unknown sandbox cluster: ${id}`)
    return entry.runtime
  }

  has(clusterId: string): boolean {
    return this.clusters.has(clusterId)
  }

  list(): Array<{ clusterId: string; provider: SandboxRuntime['provider']; label?: string; defaultCluster: boolean }> {
    return [...this.clusters.values()].map(({ clusterId, provider, label, defaultCluster }) => ({
      clusterId,
      provider,
      ...(label ? { label } : {}),
      defaultCluster,
    }))
  }
}
