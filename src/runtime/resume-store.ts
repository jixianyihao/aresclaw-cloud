import { matchesInstance, openInstanceSecret } from './instance-compat.js'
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

export type ResumeRecord = ResumePayload & { id: string }

interface Marker {
  cube_sandbox_id: string
  revision: number | string
  sealed: string
}

function validate(id: string, value: ResumePayload) {
  if (!value || typeof value.cubeId !== 'string' || !/^[\w-]+$/.test(value.cubeId) ||
      value.cubeId !== id ||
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

  private context(sandboxId: string, id: string, revision: number) {
    return JSON.stringify([revision === 0 ? 'cube-running-v1' : 'cube-pause-v1', sandboxId, id, revision])
  }

  // A running VM can predate the first archive. Reserve zero for that binding.
  // Moving between running and paused replaces one sealed row without a delete gap.
  saveRunning(sandboxId: string, id: string, payload: ResumePayload, pausedRevision = 0) {
    return this.write(sandboxId, id, 0, payload, pausedRevision)
  }

  async save(sandboxId: string, id: string, revision: number, payload: ResumePayload) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid pause revision')
    await this.write(sandboxId, id, revision, payload, revision)
  }

  private async write(sandboxId: string, id: string, revision: number, payload: ResumePayload, expected: number) {
    validate(id, payload)
    if (!sandboxId || !Number.isSafeInteger(expected) || expected < 0) throw Error('Invalid resume binding')
    const sealed = this.box.seal(JSON.stringify(payload), this.context(sandboxId, id, revision))
    const rows = await this.db.rows(
      `INSERT INTO ac_paused_sandboxes(sandbox_id,cube_sandbox_id,revision,sealed) VALUES(?,?,?,?)
       ON CONFLICT(sandbox_id) DO UPDATE SET sealed=excluded.sealed,revision=excluded.revision
       WHERE ac_paused_sandboxes.cube_sandbox_id=excluded.cube_sandbox_id
         AND ac_paused_sandboxes.revision IN (0,?)
       RETURNING sandbox_id`,
      sandboxId, id, revision, sealed, expected)
    if (!rows.length) throw Error('Another CubeSandbox resume record is active')
  }

  private async read(sandboxId: string) {
    const [row] = await this.db.rows<Marker & Record<string, unknown>>(
      'SELECT cube_sandbox_id,revision,sealed FROM ac_paused_sandboxes WHERE sandbox_id=?', sandboxId)
    return row
  }

  private open(sandboxId: string, row: Marker): ResumeRecord {
    const payload: ResumePayload = JSON.parse(openInstanceSecret(this.box, row.sealed, row.cube_sandbox_id,
      id => this.context(sandboxId, id, Number(row.revision))))
    validate(row.cube_sandbox_id, payload)
    return { ...payload, id: row.cube_sandbox_id }
  }

  async loadRunning(sandboxId: string) {
    const row = await this.read(sandboxId)
    return row && Number(row.revision) === 0 ? this.open(sandboxId, row) : null
  }

  async load(sandboxId: string, manifest: UserManifest | null, ownerSub = sandboxId) {
    const row = await this.read(sandboxId)
    if (!row || Number(row.revision) === 0) return null
    if (!manifest || manifest.user !== ownerSub || !matchesInstance(manifest, sandboxId, row.cube_sandbox_id) ||
        !Number.isSafeInteger(manifest.revision) || manifest.revision !== Number(row.revision)) {
      throw Error('CubeSandbox pause manifest mismatch')
    }
    return this.open(sandboxId, row)
  }

  async clear(sandboxId: string, id: string) {
    await this.db.rows('DELETE FROM ac_paused_sandboxes WHERE sandbox_id=? AND cube_sandbox_id=?', sandboxId, id)
  }
}
