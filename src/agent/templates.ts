import type { Database } from './db.js'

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

  async forAccount(account: string) {
    const code = this.codes.get(account) || this.defaultCode
    if (!code) return this.fallback
    const rows = await this.db.rows<{cube_template_id: string}>(
      'SELECT cube_template_id FROM business_templates WHERE enabled AND code=?', code)
    // Hidden templates are allowed for explicit assignments. Never read default_model or config as env.
    const template = rows[0]?.cube_template_id
    if (rows.length !== 1 || !template || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(template)) {
      throw Error('Business template is missing, invalid or disabled')
    }
    return template
  }
}
