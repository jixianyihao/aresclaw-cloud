import type { PoolLifecycleObserver } from '../runtime/pool-types.js'

export interface MetricsSnapshot {
  activeSandboxesLocal: number
  wsConnectionsLocal: number
  draining: boolean
  redisCircuitOpen: boolean
  redisErrorsTotal: number
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

export function routeGroup(pathname: string): string {
  if (pathname === '/_ac/health' || pathname === '/_ac/ready') return 'health'
  if (pathname === '/_ac/metrics') return 'metrics'
  if (pathname.startsWith('/_ac/admin')) return 'admin'
  if (pathname === '/_ac/login' || pathname === '/_ac/logout' || pathname.startsWith('/_ac/oauth')) return 'auth'
  if (pathname.startsWith('/_ac/')) return 'portal'
  if (pathname.startsWith('/v1/agent') || pathname.startsWith('/v1/artifacts')) return 'agent'
  return 'proxy'
}

function statusClass(code: number): string {
  if (code >= 500) return '5xx'
  if (code >= 400) return '4xx'
  if (code >= 300) return '3xx'
  if (code >= 200) return '2xx'
  return '1xx'
}

/** Minimal zero-dependency Prometheus metrics collector with bounded label cardinality. */
export class GatewayMetrics {
  private readonly httpRequests = new Map<string, number>()
  private readonly sandboxEvents = new Map<string, number>()
  private readonly startedAt = Date.now()

  recordHttp(pathname: string, statusCode: number): void {
    const key = `${routeGroup(pathname)}\0${statusClass(statusCode)}`
    this.httpRequests.set(key, (this.httpRequests.get(key) ?? 0) + 1)
  }

  recordSandboxEvent(type: string): void {
    this.sandboxEvents.set(type, (this.sandboxEvents.get(type) ?? 0) + 1)
  }

  lifecycleObserver(): PoolLifecycleObserver {
    return {
      onStarted: () => { this.recordSandboxEvent('started') },
      onResumed: () => { this.recordSandboxEvent('resumed') },
      onSynced: () => { this.recordSandboxEvent('synced') },
      onPaused: () => { this.recordSandboxEvent('paused') },
      onStopped: ({ reason }) => { this.recordSandboxEvent('stopped_' + reason) },
      onError: () => { this.recordSandboxEvent('error') },
    }
  }

  render(snapshot: MetricsSnapshot): string {
    const mem = process.memoryUsage()
    const uptimeSec = Math.max(0, (Date.now() - this.startedAt) / 1000)
    const lines = [
      '# TYPE aresclaw_http_requests_total counter',
      ...[...this.httpRequests].map(([key, v]) => {
        const [group, cls] = key.split('\0')
        return `aresclaw_http_requests_total{group="${escapeLabel(group!)}",status_class="${cls}"} ${v}`
      }),
      '# TYPE aresclaw_sandbox_events_total counter',
      ...[...this.sandboxEvents].map(([type, v]) => `aresclaw_sandbox_events_total{type="${escapeLabel(type)}"} ${v}`),
      '# TYPE aresclaw_active_sandboxes_local gauge',
      `aresclaw_active_sandboxes_local ${snapshot.activeSandboxesLocal}`,
      '# TYPE aresclaw_ws_connections_local gauge',
      `aresclaw_ws_connections_local ${snapshot.wsConnectionsLocal}`,
      '# TYPE aresclaw_gateway_draining gauge',
      `aresclaw_gateway_draining ${snapshot.draining ? 1 : 0}`,
      '# TYPE aresclaw_redis_circuit_open gauge',
      `aresclaw_redis_circuit_open ${snapshot.redisCircuitOpen ? 1 : 0}`,
      '# TYPE aresclaw_redis_errors_total counter',
      `aresclaw_redis_errors_total ${snapshot.redisErrorsTotal}`,
      '# TYPE aresclaw_process_uptime_seconds gauge',
      `aresclaw_process_uptime_seconds ${uptimeSec.toFixed(1)}`,
      '# TYPE aresclaw_process_rss_bytes gauge',
      `aresclaw_process_rss_bytes ${mem.rss}`,
    ]
    return lines.join('\n') + '\n'
  }
}
