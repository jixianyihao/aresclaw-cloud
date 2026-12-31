import type { UserGovernanceStore } from '../agent/governance.js'
import { BUILTIN_PROFILES, type BusinessTemplates, type SandboxProfile } from '../agent/templates.js'
import { sandboxDisplayName, type SandboxRecord, type Sandboxes } from '../agent/sandboxes.js'
import { governedIdlePolicy, lifecycleTiming } from './lifecycle-policy.js'
import type { SandboxStatusView, SandboxSummaryView } from './pool-types.js'

export interface SandboxManagerDeps {
  sandboxes: Sandboxes
  templates?: BusinessTemplates
  governance?: UserGovernanceStore
  idleTimeoutMs: number
  clock: () => number
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  getSharedStatus: (user: string, sandboxId?: string) => Promise<SandboxStatusView>
  invalidateRoute: (sandboxId: string) => Promise<void>
}

/**
 * Owns profile resolution, effective cooldown timing, sandbox CRUD, and ownership verification.
 */
export class SandboxManager {
  constructor(private readonly deps: SandboxManagerDeps) {}

  async resolveProfile(user: string, profileCode?: string, mode?: 'inspect'): Promise<SandboxProfile | undefined> {
    const { governance, templates } = this.deps
    if (!governance) return templates?.profileForAccount(user, profileCode, mode)
    const { profile, effective: eff } = await governance.profilePolicy(user, templates, { boundCode: profileCode, mode })
    const base = profile ?? { ...(BUILTIN_PROFILES[eff.profileCode] ?? BUILTIN_PROFILES.standard!), cubeTemplateId: 'dsh-standard' }
    return {
      ...base,
      idlePauseSec: eff.idlePauseSec,
      pauseRetentionSec: eff.pauseRetentionSec,
      defaultCpuMcpu: eff.cpuMcpu,
      defaultMemMb: eff.memMb,
    }
  }

  async listProfiles(): Promise<SandboxProfile[]> {
    if (this.deps.templates) return this.deps.templates.listVisible()
    return [
      { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'dsh-standard' },
      { ...BUILTIN_PROFILES.developer!, cubeTemplateId: 'dsh-dev' },
    ]
  }

  getUserGovernanceSummary(user: string) {
    return this.deps.governance?.getUserSandboxSummary(user, this.deps.templates) ?? null
  }

  async effectiveTiming(user: string, row?: SandboxRecord) {
    const { templates, governance } = this.deps
    if (!governance) {
      const profile = row?.idlePolicy === 'pause' || row?.state === 'paused'
        ? await templates?.profileForAccount(user, row.profileCode) : undefined
      return row ? { ...lifecycleTiming(row, profile), idlePolicy: row.idlePolicy }
        : { timeoutSeconds: 86400, idleMs: this.deps.idleTimeoutMs, pauseRetentionMs: null, idlePolicy: 'pause' as const }
    }
    const { effective: eff } = await governance.profilePolicy(user, templates, { boundCode: row?.profileCode })
    const useSavedMode = row && eff.sources.idle === 'profile'
    const idlePolicy = !row ? eff.idlePolicy : useSavedMode ? row.idlePolicy : governedIdlePolicy(row, eff.idlePolicy)
    const policy = { backupEnabled: true, sessionPersist: true, ...row, idlePolicy }
    const timing = lifecycleTiming(policy, {
      idlePauseSec: useSavedMode && idlePolicy !== eff.idlePolicy ? undefined : eff.idlePauseSec,
      pauseRetentionSec: eff.pauseRetentionSec === null && eff.idlePolicy === 'pause' ? 0 : eff.pauseRetentionSec,
    })
    return { ...timing, idlePolicy }
  }

  async assertOwnedSandbox(user: string, sandboxId: string): Promise<SandboxRecord | null> {
    const row = await this.deps.sandboxes.get(sandboxId)
    if (!row) {
      if (sandboxId === user) return null
      throw Object.assign(new Error('sandbox-not-found'), { statusCode: 404 })
    }
    if (row.ownerSub !== user) throw Object.assign(new Error('sandbox-forbidden'), { statusCode: 403 })
    return row
  }

  async listSandboxes(user: string): Promise<SandboxSummaryView[]> {
    const profiles = new Map((await this.listProfiles()).map((p) => [p.code, p]))
    const defaultProfile = profiles.get('standard') ?? { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'dsh-standard' }
    const rows = await this.deps.sandboxes.listByOwner(user)
    const result: SandboxSummaryView[] = []
    let hasDefault = false
    for (const row of rows) {
      if (row.sandboxId === user) hasDefault = true
      const status = await this.deps.getSharedStatus(user, row.sandboxId)
      const prof = profiles.get(row.profileCode) ?? BUILTIN_PROFILES[row.profileCode] ?? defaultProfile
      result.push({
        sandboxId: row.sandboxId,
        name: sandboxDisplayName(row.sandboxId, row.ownerSub, row.name),
        profileCode: row.profileCode,
        isDefault: row.sandboxId === user,
        state: status.state,
        lastActiveAt: row.lastActiveAt,
        createdAt: row.createdAt,
        allowSkillInstall: prof.allowSkillInstall,
      })
    }
    if (!hasDefault) {
      const { governance, templates } = this.deps
      const code = (await governance?.getUserPolicy(user))?.profileCode ?? undefined
      const assigned = await templates?.describeAccount(user, code)
      const profile = assigned ?? profiles.get(code ?? 'standard') ?? defaultProfile
      const status = await this.deps.getSharedStatus(user)
      result.unshift({
        sandboxId: user,
        name: '默认沙盒',
        profileCode: profile.code,
        profileUnavailable: assigned?.profileUnavailable,
        isDefault: true,
        state: status.state,
        lastActiveAt: this.deps.getUserSessionState(user).lastActiveAt || this.deps.clock(),
        createdAt: status.createdAt ?? this.deps.clock(),
        allowSkillInstall: profile.allowSkillInstall,
      })
    }
    return result
  }

  async createSandbox(user: string, name: string, profileCode = 'standard'): Promise<SandboxSummaryView> {
    const profile = this.deps.templates
      ? await this.deps.templates.profileForAccount(user, profileCode)
      : { ...(BUILTIN_PROFILES[profileCode] ?? BUILTIN_PROFILES.standard!), cubeTemplateId: 'dsh-standard' }
    if (!profile.visible && profileCode !== 'standard') {
      throw Object.assign(new Error('profile-not-allowed'), { statusCode: 403 })
    }
    const policy = await this.deps.governance?.resolveEffectivePolicy(user, profile)
    const row = await this.deps.sandboxes.createSandbox(user, name, profile, policy?.maxSandboxes)
    return {
      sandboxId: row.sandboxId,
      name: row.name,
      profileCode: row.profileCode,
      isDefault: false,
      state: 'sleeping',
      lastActiveAt: row.lastActiveAt,
      createdAt: row.createdAt,
      allowSkillInstall: profile.allowSkillInstall,
    }
  }

  async deleteSandbox(user: string, sandboxId: string): Promise<void> {
    await this.deps.sandboxes.deleteSandbox(user, sandboxId)
    await this.deps.invalidateRoute(sandboxId)
  }
}
