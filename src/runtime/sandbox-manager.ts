import type { Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { NativePolicy } from '../agent/native.js'
import { BUILTIN_PROFILES, sandboxPolicyFromProfile, type BusinessTemplates, type SandboxProfile } from '../agent/templates.js'
import { boundProfileCode, type SandboxRecord, type Sandboxes } from '../agent/sandboxes.js'
import { lifecycleTiming, policyForMode, type SandboxPolicy } from './lifecycle-policy.js'
import type { ActiveEntry, SandboxStatusView, SandboxSummaryView } from './pool-types.js'
import type { SandboxRuntime } from './types.js'
import type { BackupControl } from './sandbox-run.js'

export interface SandboxManagerDeps {
  sandboxes?: Sandboxes
  templates?: BusinessTemplates
  governance?: UserGovernanceStore
  guestBackup?: BackupControl
  native?: NativePolicy
  runtime: SandboxRuntime
  idleTimeoutMs: number
  clock: () => number
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  getSharedStatus: (user: string, sandboxId?: string) => Promise<SandboxStatusView>
  invalidateRoute: (sandboxId: string) => Promise<void>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner?: Ownership) => Promise<T>) => Promise<T>
  ensureAttachedRunning: (user: string, sandboxId: string, owner: Ownership | undefined, opts: { bumpEpoch: boolean }) => Promise<ActiveEntry | null>
}

/**
 * Owns profile resolution, effective cooldown timing, sandbox CRUD,
 * ownership verification, and sandbox lifecycle policy updates.
 */
export class SandboxManager {
  constructor(private readonly deps: SandboxManagerDeps) {}

  async resolveProfile(user: string, profileCode?: string): Promise<SandboxProfile | undefined> {
    if (!this.deps.templates && !this.deps.governance) return undefined
    let base: SandboxProfile | undefined
    if (this.deps.templates) {
      base = await this.deps.templates.profileForAccount(user, profileCode)
    } else if (profileCode && Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, profileCode)) {
      base = { ...BUILTIN_PROFILES[profileCode]!, cubeTemplateId: 'dsh-standard' }
    }
    if (!this.deps.governance) return base
    let eff = await this.deps.governance.resolveEffectivePolicy(user, base)
    if (!base && !this.deps.templates) {
      const builtin = BUILTIN_PROFILES[eff.profileCode] ?? BUILTIN_PROFILES.standard!
      base = { ...builtin, cubeTemplateId: 'dsh-standard' }
    } else if (this.deps.templates && !profileCode && eff.profileCode !== base?.code) {
      // A user default selects a template only for an unbound sandbox.
      // Resolve its resource defaults before applying tier and user overrides.
      base = await this.deps.templates.profileForAccount(user, eff.profileCode)
      eff = await this.deps.governance.resolveEffectivePolicy(user, base)
    }
    if (!base) return undefined
    return {
      ...base,
      defaultIdlePolicy: eff.idlePolicy,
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

  async getUserGovernanceSummary(user: string) {
    if (!this.deps.governance) return null
    const profile = await this.resolveProfile(user).catch(() => undefined)
    return this.deps.governance.getUserSandboxSummary(user, profile)
  }

  async effectiveTiming(user: string, row?: SandboxRecord, profile?: SandboxProfile) {
    // Detached pauses have no in-memory profile. Never expire one on a guessed retention.
    if (!profile && row?.state === 'paused' && this.deps.templates) {
      profile = await this.deps.templates.profileForAccount(user, boundProfileCode(row))
    }
    if (!this.deps.governance) {
      return row ? lifecycleTiming(row, { pauseRetentionSec: profile?.pauseRetentionSec })
        : { timeoutSeconds: 86400, idleMs: this.deps.idleTimeoutMs, pauseRetentionMs: null }
    }
    const resolvedProfile = profile ?? (await this.resolveProfile(user, boundProfileCode(row)).catch(() => undefined))
    const eff = await this.deps.governance.resolveEffectivePolicy(user, resolvedProfile)
    const policy: SandboxPolicy = row
      ? { ...row, idlePolicy: eff.idlePolicy }
      : { ephemeral: false, idlePolicy: eff.idlePolicy, backupEnabled: true, sessionPersist: true }
    return lifecycleTiming(policy, {
      idlePauseSec: eff.idlePauseSec,
      pauseRetentionSec: eff.pauseRetentionSec === null && eff.idlePolicy === 'pause' ? 0 : eff.pauseRetentionSec,
    })
  }

  async assertOwnedSandbox(user: string, sandboxId: string): Promise<SandboxRecord | null> {
    if (!this.deps.sandboxes) {
      if (sandboxId !== user) throw Object.assign(new Error('sandbox-not-found'), { statusCode: 404 })
      return null
    }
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
    if (!this.deps.sandboxes) {
      const status = await this.deps.getSharedStatus(user)
      return [{
        sandboxId: user,
        name: '默认沙盒',
        profileCode: defaultProfile.code,
        isDefault: true,
        state: status.state,
        lastActiveAt: this.deps.getUserSessionState(user).lastActiveAt || this.deps.clock(),
        createdAt: status.createdAt ?? this.deps.clock(),
        allowSkillInstall: defaultProfile.allowSkillInstall,
        userPolicyMutable: defaultProfile.userPolicyMutable,
      }]
    }
    const rows = await this.deps.sandboxes.listByOwner(user)
    const result: SandboxSummaryView[] = []
    let hasDefault = false
    for (const row of rows) {
      if (row.sandboxId === user) hasDefault = true
      const status = await this.deps.getSharedStatus(user, row.sandboxId)
      const prof = profiles.get(row.profileCode) ?? BUILTIN_PROFILES[row.profileCode] ?? defaultProfile
      result.push({
        sandboxId: row.sandboxId,
        name: row.sandboxId === user && row.name === user ? '默认沙盒' : row.name,
        profileCode: row.profileCode,
        isDefault: row.sandboxId === user,
        state: status.state,
        lastActiveAt: row.lastActiveAt,
        createdAt: row.createdAt,
        allowSkillInstall: prof.allowSkillInstall,
        userPolicyMutable: prof.userPolicyMutable,
      })
    }
    if (!hasDefault) {
      const status = await this.deps.getSharedStatus(user)
      result.unshift({
        sandboxId: user,
        name: '默认沙盒',
        profileCode: defaultProfile.code,
        isDefault: true,
        state: status.state,
        lastActiveAt: this.deps.getUserSessionState(user).lastActiveAt || this.deps.clock(),
        createdAt: status.createdAt ?? this.deps.clock(),
        allowSkillInstall: defaultProfile.allowSkillInstall,
        userPolicyMutable: defaultProfile.userPolicyMutable,
      })
    }
    return result
  }

  async createSandbox(user: string, name: string, profileCode = 'standard'): Promise<SandboxSummaryView> {
    if (!this.deps.sandboxes) throw Object.assign(new Error('sandbox-policy-disabled'), { statusCode: 404 })
    const profile = this.deps.templates
      ? await this.deps.templates.profileForAccount(user, profileCode)
      : { ...(BUILTIN_PROFILES[profileCode] ?? BUILTIN_PROFILES.standard!), cubeTemplateId: 'dsh-standard' }
    if (!profile.visible && profileCode !== 'standard') {
      throw Object.assign(new Error('profile-not-allowed'), { statusCode: 403 })
    }
    if (this.deps.governance) {
      const [eff, existing] = await Promise.all([
        this.deps.governance.resolveEffectivePolicy(user, profile),
        this.deps.sandboxes.listByOwner(user),
      ])
      if (existing.length >= eff.maxSandboxes) {
        throw Object.assign(new Error('sandbox-limit-reached'), { statusCode: 429 })
      }
    }
    const row = await this.deps.sandboxes.createSandbox(user, name, profile)
    return {
      sandboxId: row.sandboxId,
      name: row.name,
      profileCode: row.profileCode,
      isDefault: false,
      state: 'sleeping',
      lastActiveAt: row.lastActiveAt,
      createdAt: row.createdAt,
      allowSkillInstall: profile.allowSkillInstall,
      userPolicyMutable: profile.userPolicyMutable,
    }
  }

  async deleteSandbox(user: string, sandboxId: string): Promise<void> {
    if (!this.deps.sandboxes) throw Object.assign(new Error('sandbox-policy-disabled'), { statusCode: 404 })
    await this.deps.sandboxes.deleteSandbox(user, sandboxId)
    await this.deps.invalidateRoute(sandboxId)
  }

  async getSandboxPolicy(user: string, sandboxId = user) {
    if (!this.deps.sandboxes) return null
    const row = await this.assertOwnedSandbox(user, sandboxId)
    if (row) return row
    const profile = await this.resolveProfile(user)
    const policy = profile ? sandboxPolicyFromProfile(profile) : policyForMode('ephemeral')
    return { ...policy, version: 0, profileCode: profile?.code ?? 'standard' }
  }

  async setSandboxPolicy(user: string, policy: SandboxPolicy, expectedVersion: number, sandboxId = user) {
    return this.deps.withUserLock(sandboxId, async () => {
      if (!this.deps.sandboxes || !this.deps.native) throw Error('sandbox-policy-disabled')
      const existingRow = await this.assertOwnedSandbox(user, sandboxId)
      if (this.deps.templates) {
        const profile = await this.resolveProfile(user, boundProfileCode(existingRow))
        if (profile && !profile.userPolicyMutable) {
          throw Object.assign(new Error('sandbox-policy-immutable'), { statusCode: 403 })
        }
      }
      if (policy.backupEnabled && !this.deps.guestBackup) throw Error('sandbox-backup-unavailable')
      return this.deps.withTransitionLock(sandboxId, async (owner) => {
        const entry = await this.deps.ensureAttachedRunning(user, sandboxId, owner, { bumpEpoch: false })
        if (entry) {
          if (!entry.run || entry.state !== 'running') throw Error('sandbox-busy')
          await entry.renewing
          const row = await entry.run.change(entry.handle, this.deps.runtime, policy, expectedVersion)
          entry.checkpoint = undefined
          entry.turnEnded = false
          return row
        }
        const current = await this.deps.sandboxes!.get(sandboxId)
        if (current && current.state !== 'terminated') throw Error('sandbox-busy')
        return await this.deps.sandboxes!.setPolicy(sandboxId, policy, expectedVersion)
      })
    })
  }
}
