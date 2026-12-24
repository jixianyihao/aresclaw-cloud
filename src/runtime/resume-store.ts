import { createHash } from 'node:crypto'
import type { Database } from '../agent/db.js'
import type { SecretBox } from '../auth/seal.js'
import type { UserManifest } from '../storage/types.js'

interface ResumePayload {
  cubeId: string
  template: string
  traffic: string
  createdAt: number
  dshPid: number
  launchPath: string
}

interface Marker {
  sandbox_id: string
  revision: number | string
  sealed: string
}

function validate(id: string, value: ResumePayload) {
  if (!value || typeof value.cubeId !== 'string' || !/^[\w-]+$/.test(value.cubeId) ||
      createHash('sha256').update(value.cubeId).digest('hex').slice(0, 12) !== id ||
      typeof value.traffic !== 'string' || !/^[\x21-\x7e]+$/.test(value.traffic) ||
      typeof value.template !== 'string' || !value.template ||
      !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.dshPid) || value.dshPid <= 1 ||
      typeof value.launchPath !== 'string' || !/^\/\?token=[A-Za-z0-9_-]+$/.test(value.launchPath)) {
    throw Error('Invalid CubeSandbox resume record')
  }
}

/** No browser login, OAuth grant, DSH cookie, model credential or proxy URL belongs here. */
export class ResumeStore {
  constructor(private db: Database, private box: Pick<SecretBox,'seal'|'open'>) {}

  private context(account: string, id: string, revision: number) {
    return JSON.stringify(['cube-pause-v1', account, id, revision])
  }

  async save(account: string, id: string, revision: number, payload: ResumePayload) {
    validate(id, payload)
    if (!account || !Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid pause revision')
    const sealed = this.box.seal(JSON.stringify(payload), this.context(account, id, revision))
    const rows = await this.db.rows(
      `INSERT INTO ac_paused_sandboxes(account,sandbox_id,revision,sealed) VALUES(?,?,?,?)
       ON CONFLICT(account) DO UPDATE SET sealed=excluded.sealed,revision=excluded.revision
       WHERE ac_paused_sandboxes.sandbox_id=excluded.sandbox_id AND ac_paused_sandboxes.revision<=excluded.revision
       RETURNING account`,
      account, id, revision, sealed)
    if (!rows.length) throw Error('Another pause record is active')
  }

  async load(account: string, manifest: UserManifest | null) {
    const [row] = await this.db.rows<Marker & Record<string, unknown>>(
      'SELECT sandbox_id,revision,sealed FROM ac_paused_sandboxes WHERE account=?', account)
    if (!row) return null
    if (!manifest || manifest.user !== account || manifest.sandboxId !== row.sandbox_id ||
        !Number.isSafeInteger(manifest.revision) || manifest.revision !== Number(row.revision)) {
      throw Error('CubeSandbox pause manifest mismatch')
    }
    const payload: ResumePayload = JSON.parse(this.box.open(row.sealed,
      this.context(account, row.sandbox_id, manifest.revision)))
    validate(row.sandbox_id, payload)
    return { id: row.sandbox_id, ...payload }
  }

  async clear(account: string, id: string) {
    await this.db.rows('DELETE FROM ac_paused_sandboxes WHERE account=? AND sandbox_id=?', account, id)
  }
}
