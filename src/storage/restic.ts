import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { decompressZstdAllFrames } from './archive.js'
import type { BlobRef } from './types.js'

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

/** Store only the project tar in restic. DSH state and the portal index stay in their original storage. */
export class Restic {
  constructor(
    private readonly binary: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    if (!env.RESTIC_REPOSITORY || (!env.RESTIC_PASSWORD_FILE && !env.RESTIC_PASSWORD)) {
      throw new Error('Configure an initialized RESTIC_REPOSITORY and password source')
    }
  }

  private async call(args: string[], limit: number, data?: Buffer): Promise<Buffer> {
    const child = spawn(this.binary, args, {
      env: this.env,
      windowsHide: true,
      timeout: 240000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const output: Buffer[] = []
    let size = 0
    let incomplete = false
    child.stderr.resume()
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        incomplete = true
        child.kill()
        return
      }
      output.push(chunk)
    })
    child.stdin.on('error', () => {
      incomplete = true
    })
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        if (code !== 0 || incomplete) reject(new Error('Restic operation incomplete, exit ' + code))
        else resolve()
      })
      child.stdin.end(data)
    })
    return Buffer.concat(output)
  }

  private async dump(user: string, id: string, size: number, hash: string) {
    if (!/^[a-f\d]{64}$/.test(id) || !Number.isSafeInteger(size) || size < 0 || size > 512 * 1024 * 1024)
      throw Error('Invalid snapshot reference')
    const raw = await this.call(['dump', id, '/' + digest(user) + '.tar'], size)
    if (raw.length !== size || digest(raw) !== hash) throw Error('Restic restore verification failed')
    return raw
  }

  async backup(user: string, archive: Buffer): Promise<BlobRef> {
    const raw = decompressZstdAllFrames(archive)
    if (raw.length > 512 * 1024 * 1024) throw Error('Workspace exceeds restic staging limit')
    const summary = await this.call(
      [
        'backup',
        '--json',
        '--quiet',
        '--stdin',
        '--stdin-filename',
        digest(user) + '.tar',
        '--host',
        'aresclaw',
        '--tag',
        digest(user),
      ],
      1024 * 1024,
      raw,
    )
    const snapshot = summary
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((item) => item.message_type === 'summary')?.snapshot_id
    if (typeof snapshot !== 'string') throw Error('Missing restic snapshot ID')
    const sha256 = digest(raw)
    await this.dump(user, snapshot, raw.length, sha256)
    return { key: 'restic:' + snapshot, sha256, bytes: raw.length }
  }

  async restore(user: string, ref: BlobRef) {
    if (!ref.key.startsWith('restic:')) throw Error('Restic reference required')
    return zstdCompressSync(await this.dump(user, ref.key.slice(7), ref.bytes, ref.sha256))
  }
}
