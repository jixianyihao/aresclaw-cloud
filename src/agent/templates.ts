import type { Database } from './db.js'
import type { SandboxPolicy } from '../runtime/lifecycle-policy.js'
import { logWarn } from '../server/log.js'

type IdlePolicy = SandboxPolicy['idlePolicy']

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
  defaultIdlePolicy: IdlePolicy
  idlePauseSec: number | null
  pauseRetentionSec: number | null
  defaultCpuMcpu: number
  defaultMemMb: number
  visible: boolean
  enabled?: boolean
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
    defaultIdlePolicy: 'pause',
    idlePauseSec: 1800,
    pauseRetentionSec: 86400,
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
    defaultIdlePolicy: 'pause',
    idlePauseSec: 900,
    pauseRetentionSec: 86400,
    defaultCpuMcpu: 2000,
    defaultMemMb: 4096,
    visible: true,
  },
}

export function sandboxPolicyFromProfile(profile: SandboxProfile): SandboxPolicy {
  return {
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

export class InvalidBusinessTemplate extends Error {
  constructor() { super('Business template is missing, invalid or disabled') }
}

const templateCode = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

function mapProfileRow(row: Record<string, unknown>): SandboxProfile {
  const code = String(row.code)
  if (!templateCode.test(code)) throw new InvalidBusinessTemplate()
  const base = BUILTIN_PROFILES[code] ?? BUILTIN_PROFILES.standard!
  const cubeTemplateId = String(row.cube_template_id ?? '')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(cubeTemplateId)) {
    throw new InvalidBusinessTemplate()
  }
  const allowSkillInstall = asBool(row.allow_skill_install, base.allowSkillInstall)
  const profilePersist = asBool(row.profile_persist, base.profilePersist)
  const workspaceBackup = asBool(row.workspace_backup, base.workspaceBackup)
  const sessionPersist = asBool(row.session_persist, base.sessionPersist)
  const defaultIdlePolicy = asIdlePolicy(row.default_idle_policy, base.defaultIdlePolicy)
  // Single Restic backup is controlled by workspaceBackup; reject kill templates promising unbacked persistence.
  if (!workspaceBackup && defaultIdlePolicy === 'kill' && (sessionPersist || profilePersist || allowSkillInstall)) {
    throw new InvalidBusinessTemplate()
  }
  return {
    code,
    name: row.name ? String(row.name) : base.name,
    cubeTemplateId,
    poolLabel: row.pool_label ? String(row.pool_label) : base.poolLabel,
    allowSkillInstall,
    profilePersist,
    workspaceBackup,
    sessionPersist,
    artifactsEnabled: asBool(row.artifacts_enabled, base.artifactsEnabled),
    defaultIdlePolicy,
    idlePauseSec: asIntOrNull(row.idle_pause_sec, base.idlePauseSec),
    pauseRetentionSec: asIntOrNull(row.pause_retention_sec, base.pauseRetentionSec),
    defaultCpuMcpu: asIntOrNull(row.default_cpu_mcpu, base.defaultCpuMcpu) ?? base.defaultCpuMcpu,
    defaultMemMb: asIntOrNull(row.default_mem_mb, base.defaultMemMb) ?? base.defaultMemMb,
    visible: asBool(row.visible, base.visible),
    enabled: asBool(row.enabled, true),
  }
}

/** Only operator-owned bindings can supply a template code. Never accept a raw template from a browser. */
export class BusinessTemplates {
  private readonly codes = new Map<string, string>()
  private invalidVisible = new Set<string>()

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
    if (!templateCode.test(code)) {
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
    return mapProfileRow(rows[0]!)
  }

  private async isEmpty() {
    return (await this.db.rows('SELECT 1 FROM business_templates LIMIT 1')).length === 0
  }

  private missingLocalTable(err: unknown) {
    return this.db.dialect === 'sqlite' && err instanceof Error && /no such table: business_templates/i.test(err.message)
  }

  private assignedCode(account: string) {
    return this.codes.get(account) || this.defaultCode
  }

  async profileForAccount(account: string, explicitCode?: string, mode?: 'inspect'): Promise<SandboxProfile> {
    const assigned = this.assignedCode(account)
    const code = explicitCode || assigned || 'standard'
    try {
      return await this.byCode(code, mode)
    } catch (err) {
      if (err instanceof InvalidBusinessTemplate && !assigned && code === 'standard') {
        if (await this.isEmpty()) return this.defaultProfile()
        if (mode === 'inspect' && !explicitCode) return { ...this.defaultProfile(), enabled: false }
      }
      if (this.missingLocalTable(err)) {
        if (Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, code)) return this.defaultProfile(code)
        throw new InvalidBusinessTemplate()
      }
      throw err
    }
  }

  // Read-only views may describe a broken binding. Never supply an alternative VM image.
  async describeAccount(account: string, explicitCode?: string) {
    try {
      const profile = await this.profileForAccount(account, explicitCode, 'inspect')
      return { ...profile, profileUnavailable: profile.enabled === false || undefined }
    } catch (err) {
      if (!(err instanceof InvalidBusinessTemplate)) throw err
      const code = explicitCode || this.assignedCode(account) || 'standard'
      return { code, allowSkillInstall: false, profileUnavailable: true }
    }
  }

  async listVisible(): Promise<SandboxProfile[]> {
    try {
      const rows = await this.db.rows<Record<string, unknown>>(
        'SELECT * FROM business_templates WHERE enabled AND visible ORDER BY code ASC',
      )
      const visible: SandboxProfile[] = []
      const invalid = new Set<string>()
      for (const row of rows) {
        try {
          visible.push(mapProfileRow(row))
        } catch (err) {
          if (!(err instanceof InvalidBusinessTemplate)) throw err
          const code = String(row.code)
          invalid.add(code)
          if (!this.invalidVisible.has(code)) logWarn('INVALID_BUSINESS_TEMPLATE', { code })
        }
      }
      this.invalidVisible = invalid
      if (!rows.length && !this.defaultCode && await this.isEmpty()) return [this.defaultProfile()]
      return visible
    } catch (err) {
      if (!this.missingLocalTable(err)) throw err
    }
    return [this.defaultProfile('standard'), this.defaultProfile('developer')]
  }

  async forAccount(account: string): Promise<string> {
    return (await this.profileForAccount(account)).cubeTemplateId
  }
}
