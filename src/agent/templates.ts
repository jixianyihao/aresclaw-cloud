import type { Database } from './db.js'
import type { SandboxPolicy } from '../runtime/lifecycle-policy.js'

type IdlePolicy = SandboxPolicy['idlePolicy']

export type RestoreMode = 'on_demand' | 'inputs_only'

export interface SandboxProfile {
  code: string
  name: string
  cubeTemplateId: string
  poolLabel: string
  allowSkillInstall: boolean
  profilePersist: boolean
  workspaceBackup: boolean
  sessionPersist: boolean
  artifactsEnabled: boolean
  restoreMode: RestoreMode
  defaultIdlePolicy: IdlePolicy
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  userPolicyMutable: boolean
  defaultCpuMcpu: number
  defaultMemMb: number
  visible: boolean
}

export const BUILTIN_PROFILES: Record<string, Omit<SandboxProfile, 'cubeTemplateId'>> = {
  standard: {
    code: 'standard',
    name: '标准受管沙盒',
    poolLabel: 'interactive',
    allowSkillInstall: false,
    profilePersist: false,
    workspaceBackup: true,
    sessionPersist: true,
    artifactsEnabled: true,
    restoreMode: 'on_demand',
    defaultIdlePolicy: 'pause',
    idlePauseSec: 1800,
    pauseRetentionSec: 86400,
    userPolicyMutable: false,
    defaultCpuMcpu: 1000,
    defaultMemMb: 2048,
    visible: true,
  },
  developer: {
    code: 'developer',
    name: '研发自定义沙盒',
    poolLabel: 'interactive',
    allowSkillInstall: true,
    profilePersist: true,
    workspaceBackup: true,
    sessionPersist: true,
    artifactsEnabled: true,
    restoreMode: 'on_demand',
    defaultIdlePolicy: 'pause',
    idlePauseSec: 900,
    pauseRetentionSec: 86400,
    userPolicyMutable: true,
    defaultCpuMcpu: 2000,
    defaultMemMb: 4096,
    visible: true,
  },
  batch: {
    code: 'batch',
    name: '批处理任务沙盒',
    poolLabel: 'sdk-batch',
    allowSkillInstall: false,
    profilePersist: false,
    workspaceBackup: false,
    sessionPersist: false,
    artifactsEnabled: true,
    restoreMode: 'inputs_only',
    defaultIdlePolicy: 'kill',
    idlePauseSec: 300,
    pauseRetentionSec: null,
    userPolicyMutable: false,
    defaultCpuMcpu: 1000,
    defaultMemMb: 2048,
    visible: false,
  },
}

export function sandboxPolicyFromProfile(profile: SandboxProfile): SandboxPolicy {
  return {
    ephemeral: profile.restoreMode === 'inputs_only',
    idlePolicy: profile.defaultIdlePolicy,
    backupEnabled: profile.workspaceBackup,
    sessionPersist: profile.sessionPersist,
  }
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  return Boolean(Number(value) || value === true)
}

function asIntOrNull(value: unknown, fallback: number | null): number | null {
  if (value === undefined) return fallback
  if (value === null) return null
  const num = Number(value)
  return Number.isSafeInteger(num) ? num : fallback
}

function asIdlePolicy(value: unknown, fallback: IdlePolicy): IdlePolicy {
  return value === 'none' || value === 'pause' || value === 'kill' ? value : fallback
}

function asRestoreMode(value: unknown, fallback: RestoreMode): RestoreMode {
  return value === 'on_demand' || value === 'inputs_only' ? value : fallback
}

export class InvalidBusinessTemplate extends Error {
  constructor() { super('Business template is missing, invalid or disabled') }
}

function mapProfileRow(row: Record<string, unknown>, fallbackTemplate: string): SandboxProfile {
  const code = String(row.code)
  const base = BUILTIN_PROFILES[code] ?? BUILTIN_PROFILES.standard!
  const cubeTemplateId = String(row.cube_template_id || fallbackTemplate)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(cubeTemplateId)) {
    throw new InvalidBusinessTemplate()
  }
  return {
    code,
    name: row.name ? String(row.name) : base.name,
    cubeTemplateId,
    poolLabel: row.pool_label ? String(row.pool_label) : base.poolLabel,
    allowSkillInstall: asBool(row.allow_skill_install, base.allowSkillInstall),
    profilePersist: asBool(row.profile_persist, base.profilePersist),
    workspaceBackup: asBool(row.workspace_backup, base.workspaceBackup),
    sessionPersist: asBool(row.session_persist, base.sessionPersist),
    artifactsEnabled: asBool(row.artifacts_enabled, base.artifactsEnabled),
    restoreMode: asRestoreMode(row.restore_mode, base.restoreMode),
    defaultIdlePolicy: asIdlePolicy(row.default_idle_policy, base.defaultIdlePolicy),
    idlePauseSec: asIntOrNull(row.idle_pause_sec, base.idlePauseSec),
    pauseRetentionSec: asIntOrNull(row.pause_retention_sec, base.pauseRetentionSec),
    userPolicyMutable: asBool(row.user_policy_mutable, base.userPolicyMutable),
    defaultCpuMcpu: asIntOrNull(row.default_cpu_mcpu, base.defaultCpuMcpu) ?? base.defaultCpuMcpu,
    defaultMemMb: asIntOrNull(row.default_mem_mb, base.defaultMemMb) ?? base.defaultMemMb,
    visible: asBool(row.visible, base.visible),
  }
}

/** Only operator-owned bindings can supply a template code. Never accept a raw template from a browser. */
export class BusinessTemplates {
  private readonly codes = new Map<string, string>()

  constructor(private db: Database, private fallback: string, private defaultCode?: string, bindings?: string) {
    if (!bindings) return
    const parsed: unknown = JSON.parse(bindings)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid ARES_ACCOUNT_TEMPLATES')
    for (const [account, code] of Object.entries(parsed)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(account) || typeof code !== 'string' || !code.trim()) {
        throw Error('Invalid account template binding')
      }
      this.codes.set(account, code.trim())
    }
  }

  defaultProfile(code = 'standard'): SandboxProfile {
    const base = BUILTIN_PROFILES[code] ?? BUILTIN_PROFILES.standard!
    return { ...base, cubeTemplateId: this.fallback }
  }

  async byCode(code: string, mode?: 'inspect'): Promise<SandboxProfile> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(code)) {
      throw new InvalidBusinessTemplate()
    }
    const rows = await this.db.rows<Record<string, unknown>>(
      'SELECT * FROM business_templates WHERE code=?' + (mode === 'inspect' ? '' : ' AND enabled'),
      code,
    )
    // Hidden templates are allowed for explicit assignments. Never read default_model or config as env.
    if (rows.length !== 1) {
      throw new InvalidBusinessTemplate()
    }
    return mapProfileRow(rows[0]!, this.fallback)
  }

  async profileForAccount(account: string, explicitCode?: string, mode?: 'inspect'): Promise<SandboxProfile> {
    const assigned = this.codes.get(account) || this.defaultCode
    const code = explicitCode || assigned
    if (!code) return this.defaultProfile('standard')
    try {
      return await this.byCode(code, mode)
    } catch (err) {
      // Allow implicit default 'standard' when business_templates exists with 0 rows and no operator template is assigned.
      if (err instanceof InvalidBusinessTemplate && !assigned && code === 'standard') {
        const existing = await this.db.rows('SELECT 1 FROM business_templates LIMIT 1').catch(() => null)
        if (existing && existing.length === 0) return this.defaultProfile('standard')
        throw err
      }
      // Allow known builtin profiles when business_templates has not been created (e.g. standalone SQLite dev DB).
      const msg = err instanceof Error ? err.message : String(err)
      if (/no such table|does not exist/i.test(msg)) {
        if (Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, code)) return this.defaultProfile(code)
        throw new InvalidBusinessTemplate()
      }
      throw err
    }
  }

  async listVisible(): Promise<SandboxProfile[]> {
    try {
      const rows = await this.db.rows<Record<string, unknown>>(
        'SELECT * FROM business_templates WHERE enabled AND visible ORDER BY code ASC',
      )
      return rows.map((row) => mapProfileRow(row, this.fallback))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/no such table|does not exist/i.test(msg)) throw err
    }
    return [this.defaultProfile('standard'), this.defaultProfile('developer')]
  }

  async forAccount(account: string): Promise<string> {
    const code = this.codes.get(account) || this.defaultCode
    if (!code) return this.fallback
    return (await this.byCode(code)).cubeTemplateId
  }
}
