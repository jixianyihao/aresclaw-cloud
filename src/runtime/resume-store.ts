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
  modelRelay?: { pid: number; port: number }
}

export type ResumeRecord = ResumePayload & { id: string }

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
      (value.modelRelay !== undefined && (!value.modelRelay || !Number.isSafeInteger(value.modelRelay.pid) ||
        value.modelRelay.pid <= 1 || !Number.isInteger(value.modelRelay.port) ||
        value.modelRelay.port < 1 || value.modelRelay.port > 65535)) ||
      typeof value.launchPath !== 'string' || !/^\/\?token=[A-Za-z0-9_-]+$/.test(value.launchPath)) {
    throw Error('Invalid CubeSandbox resume record')
  }
}

/** No browser login, OAuth grant, DSH cookie, model credential or proxy URL belongs here. */
export class ResumeStore {
  constructor(private db: Database, private box: Pick<SecretBox,'seal'|'open'>) {}

  private context(account: string, id: string, revision: number) {
    return JSON.stringify([revision === 0 ? 'cube-running-v1' : 'cube-pause-v1', account, id, revision])
  }

  // A running VM can predate the first archive. Reserve zero for that binding.
  // Moving between running and paused replaces one sealed row without a delete gap.
  saveRunning(account: string, id: string, payload: ResumePayload, pausedRevision = 0) {
    return this.write(account, id, 0, payload, pausedRevision)
  }

  async save(account: string, id: string, revision: number, payload: ResumePayload) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid pause revision')
    await this.write(account, id, revision, payload, revision)
  }

  private async write(account: string, id: string, revision: number, payload: ResumePayload, expected: number) {
    validate(id, payload)
    if (!account || !Number.isSafeInteger(expected) || expected < 0) throw Error('Invalid resume binding')
    const sealed = this.box.seal(JSON.stringify(payload), this.context(account, id, revision))
    const rows = await this.db.rows(
      `INSERT INTO ac_paused_sandboxes(account,sandbox_id,revision,sealed) VALUES(?,?,?,?)
       ON CONFLICT(account) DO UPDATE SET sealed=excluded.sealed,revision=excluded.revision
       WHERE ac_paused_sandboxes.sandbox_id=excluded.sandbox_id
         AND ac_paused_sandboxes.revision IN (0,?)
       RETURNING account`,
      account, id, revision, sealed, expected)
    if (!rows.length) throw Error('Another CubeSandbox resume record is active')
  }

  private async read(account: string) {
    const [row] = await this.db.rows<Marker & Record<string, unknown>>(
      'SELECT sandbox_id,revision,sealed FROM ac_paused_sandboxes WHERE account=?', account)
    return row
  }

  private open(account: string, row: Marker): ResumeRecord {
    const payload: ResumePayload = JSON.parse(this.box.open(row.sealed,
      this.context(account, row.sandbox_id, Number(row.revision))))
    validate(row.sandbox_id, payload)
    return { ...payload, id: row.sandbox_id }
  }

  async loadRunning(account: string) {
    const row = await this.read(account)
    return row && Number(row.revision) === 0 ? this.open(account, row) : null
  }

  async load(account: string, manifest: UserManifest | null) {
    const row = await this.read(account)
    if (!row || Number(row.revision) === 0) return null
    if (!manifest || manifest.user !== account || manifest.sandboxId !== row.sandbox_id ||
        !Number.isSafeInteger(manifest.revision) || manifest.revision !== Number(row.revision)) {
      throw Error('CubeSandbox pause manifest mismatch')
    }
    return this.open(account, row)
  }

  async clear(account: string, id: string) {
    await this.db.rows('DELETE FROM ac_paused_sandboxes WHERE account=? AND sandbox_id=?', account, id)
  }
}
