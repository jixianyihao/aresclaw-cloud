import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client'
import type { PoolLifecycleObserver } from '../runtime/pool-types.js'

export interface MetricsSnapshot {
  activeSandboxesLocal: number
  wsConnectionsLocal: number
  draining: boolean
  redisCircuitOpen: boolean
  redisErrorsTotal: number
}

export function routeGroup(pathname: string): string {
  if (pathname === '/_ac/health' || pathname === '/_ac/ready') return 'health'
  if (pathname === '/_ac/metrics') return 'metrics'
  if (pathname.startsWith('/_ac/admin')) return 'admin'
  if (pathname === '/_ac/login' || pathname === '/_ac/logout' || pathname.startsWith('/_ac/oauth')) return 'auth'
  if (pathname.startsWith('/_ac/')) return 'portal'
  return 'proxy'
}

function statusClass(code: number): string {
  if (code >= 500) return '5xx'
  if (code >= 400) return '4xx'
  if (code >= 300) return '3xx'
  if (code >= 200) return '2xx'
  return '1xx'
}

/** Standard Prometheus metrics collector backed by `@prometheus-io/client` with bounded label cardinality. */
export class GatewayMetrics {
  private readonly registry = new Registry()
  private readonly httpRequests: Counter<'group' | 'status_class'>
  private readonly sandboxEvents: Counter<'type'>
  private readonly sandboxBootDuration: Histogram<'kind'>
  private readonly backupEvents: Counter<'result'>
  private readonly quotaRejections: Counter
  private readonly activeSandboxes: Gauge
  private readonly wsConnections: Gauge
  private readonly draining: Gauge
  private readonly redisCircuitOpen: Gauge
  private readonly redisErrors: Counter
  private readonly processUptime: Gauge
  private readonly processRss: Gauge
  private readonly startedAt = Date.now()
  private lastRedisErrors = 0

  constructor() {
    const registers = [this.registry]
    this.httpRequests = new Counter({
      name: 'aresclaw_http_requests_total',
      help: 'Total HTTP requests served by route group and status class',
      labelNames: ['group', 'status_class'],
      registers,
    })
    this.sandboxEvents = new Counter({
      name: 'aresclaw_sandbox_events_total',
      help: 'Total sandbox lifecycle events observed by this gateway replica',
      labelNames: ['type'],
      registers,
    })
    this.sandboxBootDuration = new Histogram({
      name: 'aresclaw_sandbox_boot_duration_seconds',
      help: 'Sandbox cold boot and warm resume duration in seconds',
      labelNames: ['kind'],
      buckets: [0.5, 1, 2, 5, 10, 20, 40, 60, 120],
      registers,
    })
    this.backupEvents = new Counter({
      name: 'aresclaw_backup_events_total',
      help: 'Total sandbox backup outcomes observed by this gateway replica',
      labelNames: ['result'],
      registers,
    })
    this.quotaRejections = new Counter({
      name: 'aresclaw_quota_rejections_total',
      help: 'Total sandbox quota and restore-slot rejections returned to clients',
      registers,
    })
    this.activeSandboxes = new Gauge({
      name: 'aresclaw_active_sandboxes_local',
      help: 'Active sandbox entries attached to this gateway replica',
      registers,
    })
    this.wsConnections = new Gauge({
      name: 'aresclaw_ws_connections_local',
      help: 'Active WebSocket proxy connections on this gateway replica',
      registers,
    })
    this.draining = new Gauge({
      name: 'aresclaw_gateway_draining',
      help: 'Whether this gateway replica is draining traffic (1 = draining, 0 = ready)',
      registers,
    })
    this.redisCircuitOpen = new Gauge({
      name: 'aresclaw_redis_circuit_open',
      help: 'Whether the Redis client circuit breaker is currently open (1 = open, 0 = closed)',
      registers,
    })
    this.redisErrors = new Counter({
      name: 'aresclaw_redis_errors_total',
      help: 'Total Redis command failures observed by this gateway replica',
      registers,
    })
    this.processUptime = new Gauge({
      name: 'aresclaw_process_uptime_seconds',
      help: 'Gateway process uptime in seconds',
      registers,
    })
    this.processRss = new Gauge({
      name: 'aresclaw_process_rss_bytes',
      help: 'Gateway process resident set size in bytes',
      registers,
    })
  }

  get contentType(): string {
    return this.registry.contentType
  }

  recordHttp(pathname: string, statusCode: number): void {
    this.httpRequests.inc({ group: routeGroup(pathname), status_class: statusClass(statusCode) })
  }

  recordSandboxEvent(type: string): void {
    this.sandboxEvents.inc({ type })
  }

  recordQuotaRejection(): void {
    this.quotaRejections.inc()
  }

  lifecycleObserver(): PoolLifecycleObserver {
    return {
      onStarted: ({ bootMs }) => {
        this.recordSandboxEvent('started')
        if (typeof bootMs === 'number' && bootMs >= 0) {
          this.sandboxBootDuration.observe({ kind: 'cold' }, bootMs / 1000)
        }
      },
      onResumed: ({ bootMs }) => {
        this.recordSandboxEvent('resumed')
        if (typeof bootMs === 'number' && bootMs >= 0) {
          this.sandboxBootDuration.observe({ kind: 'resume' }, bootMs / 1000)
        }
      },
      onSynced: ({ created }) => {
        if (!created) return
        this.recordSandboxEvent('synced')
        this.backupEvents.inc({ result: 'ok' })
      },
      onPaused: () => { this.recordSandboxEvent('paused') },
      onStopped: ({ reason }) => { this.recordSandboxEvent('stopped_' + reason) },
      onError: ({ error }) => {
        this.recordSandboxEvent('error')
        if (/checkpoint|backup|sync/i.test(error)) {
          this.backupEvents.inc({ result: 'error' })
        }
      },
    }
  }

  async render(snapshot: MetricsSnapshot): Promise<string> {
    this.activeSandboxes.set(snapshot.activeSandboxesLocal)
    this.wsConnections.set(snapshot.wsConnectionsLocal)
    this.draining.set(snapshot.draining ? 1 : 0)
    this.redisCircuitOpen.set(snapshot.redisCircuitOpen ? 1 : 0)
    const redisDelta = snapshot.redisErrorsTotal - this.lastRedisErrors
    if (redisDelta > 0) {
      this.redisErrors.inc(redisDelta)
      this.lastRedisErrors = snapshot.redisErrorsTotal
    }
    this.processUptime.set(Math.max(0, Math.round((Date.now() - this.startedAt) / 100) / 10))
    this.processRss.set(process.memoryUsage().rss)
    return this.registry.metrics()
  }
}
