import { randomBytes } from 'node:crypto'
import type { Sandbox } from 'e2b'
import { presignArchive } from './presign.js'
import { S3Storage } from './s3.js'
import type { BlobRef, StorageBackend, UserManifest } from './types.js'
import { parseStatePart, reusableStateParts, userStateKey, type SavedUserState } from './user-state.js'

function parseParts(
  raw: string, user: string, version: string, persist: boolean, maxBytes: number, workspaceId?: string,
) {
  const parts: unknown = JSON.parse(raw)
  if (!Array.isArray(parts) || !parts.length) throw new Error('Missing state archive')
  const seen = new Set<string>()
  let total = 0
  return parts.map((part, i) => {
    const { name, bytes, sha256, sessionId } = part ?? {}
    if (!Number.isSafeInteger(bytes) || bytes < 1 || (total += bytes) > maxBytes ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        (i === 0 ? sessionId !== undefined : !persist || typeof sessionId !== 'string') ||
        name !== (i === 0 ? 'profile.tar.zst' : `s-${sessionId}.tar.zst`) || seen.has(name)) {
      throw new Error('Invalid state archive descriptor')
    }
    seen.add(name)
    const ref: BlobRef = { key: userStateKey(user, version, sessionId, workspaceId), bytes, sha256 }
    return { name: String(name), sessionId: sessionId as string | undefined, ref }
  })
}

/** Deliver grants in the private temp directory, never in command arguments, env or logs. */
export async function tryUploadUserState(
  sandbox: Sandbox, execute: (action: string) => Promise<string>, dshHome: string, maxBytes: number,
  storage: StorageBackend, user: string, version: string, sessionPersist: boolean,
  previous?: UserManifest | null, profilePersist = true, workspaceId?: string,
): Promise<SavedUserState | undefined> {
  // When profilePersist is false (standard profile), fall back to gateway-side saveUserState so profiles/ is stripped cleanly.
  if (!profilePersist || !(storage instanceof S3Storage) || !storage.supportsDirectTransfers) return undefined
  const dir = '/tmp/ares-state-' + randomBytes(16).toString('hex')
  const options = { user: 'user', requestTimeoutMs: 15_000 }
  try {
    const raw = await execute(`await fsp.mkdir('${dir}', {mode: 0o700})
console.log(JSON.stringify(await exportStateParts('${dir}', ${JSON.stringify(dshHome)}, ${sessionPersist}, ${maxBytes})))`)
    const parts = parseParts(raw, user, version, sessionPersist, maxBytes, workspaceId)
    const verified = await reusableStateParts(storage, user, previous, parts, workspaceId)
    const changed = parts.filter(part => !verified.has(part.name))
    // Issue short-lived grants just before each batch. Bound both concurrent guest I/O and memory.
    for (let i = 0; i < changed.length; i += 8) {
      const batch = changed.slice(i, i + 8)
      try {
        const grants = await Promise.all(batch.map(async ({ name, ref }) => ({
          name, grant: await presignArchive(storage, user, ref, 'PUT', maxBytes, workspaceId),
        })))
        if (grants.some(g => !g.grant)) return undefined
        await sandbox.files.write(dir + '/grants.json', JSON.stringify(grants), options)
        await execute(`const grants = JSON.parse(await fsp.readFile('${dir}/grants.json', 'utf8'))
await fsp.unlink('${dir}/grants.json')
await Promise.all(grants.map(async ({name, grant}) => {
  const body = await fs.openAsBlob(path.join('${dir}', name))
  const res = await fetch(grant.url, {method: 'PUT', headers: grant.headers, body,
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(45000)})
  await res.body?.cancel()
  if (!res.ok) throw new Error('State upload failed')
}))`)
      } catch {
        // Some S3 installations are reachable only from the gateway. Use its existing archive path.
        return undefined
      }
      for (const part of batch) {
        const { data, ref } = await storage.verifyUpload(part.ref)
        verified.set(part.name, { ref, sessions: parseStatePart(data, part.sessionId) })
      }
    }
    const ordered = parts.map(part => verified.get(part.name)!)
    const refs = ordered.map(({ ref }) => ref)
    const sessions = ordered.flatMap(part => part.sessions)
    sessions.sort((a, b) => b.updatedAt - a.updatedAt)
    return { dshStateBlob: refs[0]!, sessionBlobs: refs.slice(1), sessions }
  } finally {
    await sandbox.files.remove(dir, options).catch(() => {})
  }
}
