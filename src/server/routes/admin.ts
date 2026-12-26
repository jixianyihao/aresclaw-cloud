import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { IdlePolicy, SandboxState, UserGovernanceStore } from '../../agent/governance.js'
import type { BusinessTemplates } from '../../agent/templates.js'
import type { ClusterRuntimeRegistry } from '../../runtime/factory.js'
import type { AccountSandboxPool } from '../../runtime/pool.js'

export interface AdminPluginOpts {
  governance?: UserGovernanceStore
  templates?: BusinessTemplates
  pool?: AccountSandboxPool
  clusters?: ClusterRuntimeRegistry
  adminToken?: string
}

const SANDBOX_STATES = ['stopped', 'creating', 'running', 'pausing', 'paused', 'waking', 'stopping'] as const
const IDLE_POLICIES = ['none', 'pause', 'kill'] as const
const AUDIT_TARGETS = ['tier', 'user', 'profile'] as const

function verifyAdminToken(authHeader: string | undefined, expected: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(authHeader || '')
  if (!match?.[1]) return false
  const a = Buffer.from(match[1], 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function actorOf(raw: string | string[] | undefined): string {
  const val = Array.isArray(raw) ? raw[0] : raw
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, 64) : 'admin'
}

/**
 * Encapsulated Fastify plugin for operator governance under `/_ac/admin/*`.
 * Enforces constant-time Bearer auth on every route via a single `onRequest` hook
 * and validates all params, querystrings, and payloads via compiled Fastify JSON Schemas.
 */
export async function adminRoutes(app: FastifyInstance, opts: AdminPluginOpts): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    if (!opts.governance || !opts.adminToken) {
      return reply.code(404).send({ error: 'admin-api-disabled' })
    }
    if (!verifyAdminToken(req.headers.authorization, opts.adminToken)) {
      return reply.code(401).send({ error: 'admin-auth-required' })
    }
  })

  app.get('/overview', async () => {
    return opts.governance!.clusterOverview()
  })

  app.get<{
    Querystring: {
      state?: SandboxState
      tier?: string
      profile?: string
      dept?: string
      sort?: 's3' | 'active' | 'boots'
      limit?: number
      offset?: number
    }
  }>('/sandboxes', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          state: { type: 'string', enum: [...SANDBOX_STATES] },
          tier: { type: 'string', minLength: 1, maxLength: 32 },
          profile: { type: 'string', minLength: 1, maxLength: 64 },
          dept: { type: 'string', minLength: 1, maxLength: 128 },
          sort: { type: 'string', enum: ['s3', 'active', 'boots'] },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
          offset: { type: 'integer', minimum: 0, maximum: 100_000 },
        },
      },
    },
  }, async (req) => {
    const q = req.query
    const sortBy = q.sort === 'active' ? 'last_active_at' : q.sort === 'boots' ? 'boot_count' : 's3_total_bytes'
    const sandboxes = await opts.governance!.listSandboxes({
      ...(q.state ? { state: q.state } : {}),
      ...(q.tier ? { tierCode: q.tier } : {}),
      ...(q.profile ? { profileCode: q.profile } : {}),
      ...(q.dept ? { department: q.dept } : {}),
      sortBy,
      limit: q.limit ?? 50,
      offset: q.offset ?? 0,
    })
    return { sandboxes }
  })

  app.get('/tiers', async () => {
    const tiers = await opts.governance!.listTiers()
    return { tiers }
  })

  app.put<{
    Params: { tierCode: string }
    Body: {
      name?: string
      idlePolicy: IdlePolicy
      idlePauseSec?: number | null
      pauseRetentionSec?: number | null
      s3QuotaBytes?: number
      maxProjects?: number
      defaultCpuMcpu?: number | null
      defaultMemMb?: number | null
      scheduleEnabled?: boolean
      warmStandbyEnabled?: boolean
    }
  }>('/tiers/:tierCode', {
    schema: {
      params: {
        type: 'object',
        required: ['tierCode'],
        properties: { tierCode: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' } },
      },
      body: {
        type: 'object',
        required: ['idlePolicy'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: 128 },
          idlePolicy: { type: 'string', enum: [...IDLE_POLICIES] },
          idlePauseSec: { type: ['integer', 'null'], minimum: 1 },
          pauseRetentionSec: { type: ['integer', 'null'], minimum: 0 },
          s3QuotaBytes: { type: 'integer', minimum: 1 },
          maxProjects: { type: 'integer', minimum: 1 },
          defaultCpuMcpu: { type: ['integer', 'null'], minimum: 1 },
          defaultMemMb: { type: ['integer', 'null'], minimum: 1 },
          scheduleEnabled: { type: 'boolean' },
          warmStandbyEnabled: { type: 'boolean' },
        },
      },
    },
  }, async (req) => {
    const b = req.body
    const tier = await opts.governance!.upsertTier({
      tierCode: req.params.tierCode,
      name: b.name ?? req.params.tierCode,
      idlePolicy: b.idlePolicy,
      idlePauseSec: b.idlePauseSec ?? null,
      pauseRetentionSec: b.pauseRetentionSec ?? null,
      s3QuotaBytes: b.s3QuotaBytes ?? (10 * 1024 * 1024 * 1024),
      maxProjects: b.maxProjects ?? 20,
      defaultCpuMcpu: b.defaultCpuMcpu ?? null,
      defaultMemMb: b.defaultMemMb ?? null,
      scheduleEnabled: b.scheduleEnabled ?? false,
      warmStandbyEnabled: b.warmStandbyEnabled ?? true,
    }, actorOf(req.headers['x-admin-actor']))
    return { tier }
  })

  app.get<{ Params: { user: string } }>('/users/:user/summary', async (req) => {
    const ownerSub = req.params.user
    const profile = opts.templates ? await opts.templates.profileForAccount(ownerSub).catch(() => undefined) : undefined
    return opts.governance!.getUserSandboxSummary(ownerSub, profile)
  })

  app.get<{ Params: { user: string } }>('/users/:user/policy', async (req) => {
    const ownerSub = req.params.user
    const [override, profile] = await Promise.all([
      opts.governance!.getUserPolicy(ownerSub),
      opts.templates ? opts.templates.profileForAccount(ownerSub).catch(() => undefined) : Promise.resolve(undefined),
    ])
    const effective = await opts.governance!.resolveEffectivePolicy(ownerSub, profile)
    return { override, effective }
  })

  app.put<{
    Params: { user: string }
    Body: {
      department?: string | null
      tierCode?: string | null
      profileCode?: string | null
      idlePolicy?: IdlePolicy | null
      idlePauseSec?: number | null
      pauseRetentionSec?: number | null
      cpuMcpu?: number | null
      memMb?: number | null
      s3QuotaBytes?: number | null
      maxProjects?: number | null
      scheduleEnabled?: boolean | null
      warmStandbyEnabled?: boolean | null
      remark?: string | null
    }
  }>('/users/:user/policy', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          department: { type: ['string', 'null'], maxLength: 128 },
          tierCode: { type: ['string', 'null'], maxLength: 32 },
          profileCode: { type: ['string', 'null'], maxLength: 64 },
          idlePolicy: { type: ['string', 'null'], enum: [...IDLE_POLICIES, null] },
          idlePauseSec: { type: ['integer', 'null'], minimum: 1 },
          pauseRetentionSec: { type: ['integer', 'null'], minimum: 0 },
          cpuMcpu: { type: ['integer', 'null'], minimum: 1 },
          memMb: { type: ['integer', 'null'], minimum: 1 },
          s3QuotaBytes: { type: ['integer', 'null'], minimum: 1 },
          maxProjects: { type: ['integer', 'null'], minimum: 1 },
          scheduleEnabled: { type: ['boolean', 'null'] },
          warmStandbyEnabled: { type: ['boolean', 'null'] },
          remark: { type: ['string', 'null'], maxLength: 500 },
        },
      },
    },
  }, async (req) => {
    const ownerSub = req.params.user
    const b = req.body
    const override = await opts.governance!.upsertUserPolicy(ownerSub, {
      department: b.department !== undefined ? (b.department?.trim() || null) : undefined,
      tierCode: b.tierCode !== undefined ? (b.tierCode?.trim() || null) : undefined,
      profileCode: b.profileCode !== undefined ? (b.profileCode?.trim() || null) : undefined,
      idlePolicy: b.idlePolicy,
      idlePauseSec: b.idlePauseSec,
      pauseRetentionSec: b.pauseRetentionSec,
      cpuMcpu: b.cpuMcpu,
      memMb: b.memMb,
      s3QuotaBytes: b.s3QuotaBytes,
      maxProjects: b.maxProjects,
      scheduleEnabled: b.scheduleEnabled,
      warmStandbyEnabled: b.warmStandbyEnabled,
      remark: b.remark !== undefined ? (b.remark?.trim() || null) : undefined,
    }, actorOf(req.headers['x-admin-actor']))
    const profile = opts.templates ? await opts.templates.profileForAccount(ownerSub).catch(() => undefined) : undefined
    const effective = await opts.governance!.resolveEffectivePolicy(ownerSub, profile)
    return { override, effective }
  })

  app.delete<{ Params: { user: string } }>('/users/:user/policy', async (req) => {
    const deleted = await opts.governance!.deleteUserPolicy(req.params.user, actorOf(req.headers['x-admin-actor']))
    return { ok: true, deleted }
  })

  app.get<{
    Querystring: {
      targetType?: 'tier' | 'user' | 'profile'
      targetId?: string
      limit?: number
    }
  }>('/audit', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targetType: { type: 'string', enum: [...AUDIT_TARGETS] },
          targetId: { type: 'string', minLength: 1, maxLength: 128 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
  }, async (req) => {
    const logs = await opts.governance!.listAuditLogs(req.query.targetType, req.query.targetId, req.query.limit ?? 50)
    return { logs }
  })
}
