import type { Ownership } from '../agent/db.js'
import type { UserGovernanceStore } from '../agent/governance.js'
import type { NativePolicy } from '../agent/native.js'
import { BUILTIN_PROFILES, workspacePolicyFromProfile, type BusinessTemplates, type SandboxProfile } from '../agent/templates.js'
import type { Workspace, Workspaces } from '../agent/workspaces.js'
import { lifecycleTiming, policyForMode, type WorkspacePolicy } from './lifecycle-policy.js'
import type { ActiveEntry, SandboxStatusView, WorkspaceSummaryView } from './pool-types.js'
import type { SandboxRuntime } from './types.js'
import type { BackupControl } from './workspace-run.js'

export interface WorkspaceManagerDeps {
  workspaces?: Workspaces
  templates?: BusinessTemplates
  governance?: UserGovernanceStore
  guestBackup?: BackupControl
  native?: NativePolicy
  runtime: SandboxRuntime
  idleTimeoutMs: number
  clock: () => number
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  getSharedStatus: (user: string, workspaceId?: string) => Promise<SandboxStatusView>
  invalidateRoute: (wsId: string) => Promise<void>
  withUserLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  withTransitionLock: <T>(key: string, fn: (owner?: Ownership) => Promise<T>) => Promise<T>
  ensureAttachedRunning: (user: string, wsId: string, owner: Ownership | undefined, opts: { bumpEpoch: boolean }) => Promise<ActiveEntry | null>
  onProjectCreated: (info: { user: string; workspaceId: string; name: string }) => Promise<void>
  onProjectDeleted: (info: { user: string; workspaceId: string }) => Promise<void>
}

/**
 * Owns profile resolution, effective cooldown timing, project/workspace CRUD,
 * ownership verification, and workspace lifecycle policy updates.
 */
export class WorkspaceManager {
  constructor(private readonly deps: WorkspaceManagerDeps) {}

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
      // A user default selects a template only for an unbound workspace.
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

  async effectiveTiming(user: string, row?: Workspace, profile?: SandboxProfile) {
    // Detached pauses have no in-memory profile. Never expire one on a guessed retention.
    if (!profile && row?.state === 'paused' && this.deps.templates) {
      profile = await this.deps.templates.profileForAccount(user, row.profileCode)
    }
    if (!this.deps.governance) {
      return row ? lifecycleTiming(row, { pauseRetentionSec: profile?.pauseRetentionSec })
        : { timeoutSeconds: 86400, idleMs: this.deps.idleTimeoutMs, pauseRetentionMs: null }
    }
    const resolvedProfile = profile ?? (await this.resolveProfile(user, row?.profileCode).catch(() => undefined))
    const eff = await this.deps.governance.resolveEffectivePolicy(user, resolvedProfile)
    const policy: WorkspacePolicy = row
      ? { ...row, idlePolicy: eff.idlePolicy }
      : { ephemeral: false, idlePolicy: eff.idlePolicy, backupEnabled: true, sessionPersist: true }
    return lifecycleTiming(policy, {
      idlePauseSec: eff.idlePauseSec,
      pauseRetentionSec: eff.pauseRetentionSec === null && eff.idlePolicy === 'pause' ? 0 : eff.pauseRetentionSec,
    })
  }

  async assertOwnedWorkspace(user: string, workspaceId: string): Promise<Workspace | null> {
    if (!this.deps.workspaces) {
      if (workspaceId !== user) throw Object.assign(new Error('workspace-not-found'), { statusCode: 404 })
      return null
    }
    const row = await this.deps.workspaces.get(workspaceId)
    if (!row) {
      if (workspaceId === user) return null
      throw Object.assign(new Error('workspace-not-found'), { statusCode: 404 })
    }
    if (row.ownerSub !== user) throw Object.assign(new Error('workspace-forbidden'), { statusCode: 403 })
    return row
  }

  async listWorkspaces(user: string): Promise<WorkspaceSummaryView[]> {
    const profiles = new Map((await this.listProfiles()).map((p) => [p.code, p]))
    const defaultProfile = profiles.get('standard') ?? { ...BUILTIN_PROFILES.standard!, cubeTemplateId: 'dsh-standard' }
    if (!this.deps.workspaces) {
      const status = await this.deps.getSharedStatus(user)
      return [{
        workspaceId: user,
        name: '我的云空间',
        profileCode: defaultProfile.code,
        isDefault: true,
        state: status.state,
        sandboxId: status.id,
        lastActiveAt: this.deps.getUserSessionState(user).lastActiveAt || this.deps.clock(),
        createdAt: status.createdAt ?? this.deps.clock(),
        allowSkillInstall: defaultProfile.allowSkillInstall,
        userPolicyMutable: defaultProfile.userPolicyMutable,
      }]
    }
    const rows = await this.deps.workspaces.listByOwner(user)
    const result: WorkspaceSummaryView[] = []
    let hasDefault = false
    for (const row of rows) {
      if (row.workspaceId === user) hasDefault = true
      const status = await this.deps.getSharedStatus(user, row.workspaceId)
      const prof = profiles.get(row.profileCode) ?? BUILTIN_PROFILES[row.profileCode] ?? defaultProfile
      result.push({
        workspaceId: row.workspaceId,
        name: row.workspaceId === user && row.name === user ? '我的云空间' : row.name,
        profileCode: row.profileCode,
        isDefault: row.workspaceId === user,
        state: status.state,
        sandboxId: status.id ?? row.sandboxId,
        lastActiveAt: row.lastActiveAt,
        createdAt: row.createdAt,
        allowSkillInstall: prof.allowSkillInstall,
        userPolicyMutable: prof.userPolicyMutable,
      })
    }
    if (!hasDefault) {
      const status = await this.deps.getSharedStatus(user)
      result.unshift({
        workspaceId: user,
        name: '我的云空间',
        profileCode: defaultProfile.code,
        isDefault: true,
        state: status.state,
        sandboxId: status.id,
        lastActiveAt: this.deps.getUserSessionState(user).lastActiveAt || this.deps.clock(),
        createdAt: status.createdAt ?? this.deps.clock(),
        allowSkillInstall: defaultProfile.allowSkillInstall,
        userPolicyMutable: defaultProfile.userPolicyMutable,
      })
    }
    return result
  }

  async createWorkspace(user: string, name: string, profileCode = 'standard'): Promise<WorkspaceSummaryView> {
    if (!this.deps.workspaces) throw Object.assign(new Error('workspace-policy-disabled'), { statusCode: 404 })
    const profile = this.deps.templates
      ? await this.deps.templates.profileForAccount(user, profileCode)
      : { ...(BUILTIN_PROFILES[profileCode] ?? BUILTIN_PROFILES.standard!), cubeTemplateId: 'dsh-standard' }
    if (!profile.visible && profileCode !== 'standard') {
      throw Object.assign(new Error('profile-not-allowed'), { statusCode: 403 })
    }
    if (this.deps.governance) {
      const [eff, existing] = await Promise.all([
        this.deps.governance.resolveEffectivePolicy(user, profile),
        this.deps.workspaces.listByOwner(user),
      ])
      if (existing.length >= eff.maxProjects) {
        throw Object.assign(new Error('project-limit-reached'), { statusCode: 429 })
      }
    }
    const row = await this.deps.workspaces.createProject(user, name, profile)
    await this.deps.onProjectCreated({ user, workspaceId: row.workspaceId, name: row.name })
    return {
      workspaceId: row.workspaceId,
      name: row.name,
      profileCode: row.profileCode,
      isDefault: false,
      state: 'sleeping',
      sandboxId: null,
      lastActiveAt: row.lastActiveAt,
      createdAt: row.createdAt,
      allowSkillInstall: profile.allowSkillInstall,
      userPolicyMutable: profile.userPolicyMutable,
    }
  }

  async deleteWorkspace(user: string, workspaceId: string): Promise<void> {
    if (!this.deps.workspaces) throw Object.assign(new Error('workspace-policy-disabled'), { statusCode: 404 })
    await this.deps.workspaces.deleteProject(user, workspaceId)
    await this.deps.invalidateRoute(workspaceId)
    await this.deps.onProjectDeleted({ user, workspaceId })
  }

  async getWorkspacePolicy(user: string, workspaceId = user) {
    if (!this.deps.workspaces) return null
    const row = await this.assertOwnedWorkspace(user, workspaceId)
    if (row) return row
    const profile = await this.resolveProfile(user)
    const policy = profile ? workspacePolicyFromProfile(profile) : policyForMode('ephemeral')
    return { ...policy, version: 0, profileCode: profile?.code ?? 'standard' }
  }

  async setWorkspacePolicy(user: string, policy: WorkspacePolicy, expectedVersion: number, workspaceId = user) {
    return this.deps.withUserLock(workspaceId, async () => {
      if (!this.deps.workspaces || !this.deps.native) throw Error('workspace-policy-disabled')
      const existingRow = await this.assertOwnedWorkspace(user, workspaceId)
      if (this.deps.templates) {
        const profile = await this.resolveProfile(user, existingRow?.profileCode)
        if (profile && !profile.userPolicyMutable) {
          throw Object.assign(new Error('workspace-policy-immutable'), { statusCode: 403 })
        }
      }
      if (policy.backupEnabled && !this.deps.guestBackup) throw Error('workspace-backup-unavailable')
      return this.deps.withTransitionLock(workspaceId, async (owner) => {
        const entry = await this.deps.ensureAttachedRunning(user, workspaceId, owner, { bumpEpoch: false })
        if (entry) {
          if (!entry.run || entry.state !== 'running') throw Error('workspace-busy')
          await entry.renewing
          const row = await entry.run.change(entry.handle, this.deps.runtime, policy, expectedVersion)
          entry.checkpoint = undefined
          entry.turnEnded = false
          return row
        }
        const current = await this.deps.workspaces!.get(workspaceId)
        if (current && current.state !== 'terminated') throw Error('workspace-busy')
        return await this.deps.workspaces!.setPolicy(workspaceId, policy, expectedVersion)
      })
    })
  }
}
