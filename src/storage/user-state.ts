import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { validUsername } from '../auth/accounts.js'
import { decompressZstdAllFrames, parseDshSessions, parseTarEntries, type TarEntry } from './archive.js'
import type { BlobRef, SessionSummary, StorageBackend, UserIndex, UserManifest } from './types.js'

// A disabled workspace has neither a storage object nor a reference to an old backup.
export function emptyWorkspaceRef(): BlobRef {
  return { key: 'workspace:disabled', bytes: 0, sha256: '' }
}

export function isEmptyWorkspace(ref: BlobRef): boolean {
  return ref.key === 'workspace:disabled'
}

export interface SavedUserState {
  dshStateBlob: BlobRef
  sessionBlobs: BlobRef[]
  sessions: SessionSummary[]
}

// Sandbox-scoped template options. Older deployments without profiles keep both trees.
interface StateScope {
  sandboxId?: string
  profilePersist?: boolean
  allowSkillInstall?: boolean
}

function keepPersonalPath(path: string, scope: StateScope) {
  const root = path.split('/', 1)[0]
  if (root === 'profiles') return scope.profilePersist !== false
  if (root === 'skills' || root === 'agent-skills') return scope.allowSkillInstall !== false
  return true
}

const segment = /^[a-zA-Z0-9_-]{1,128}$/
const sandboxSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/

function sha256(data: Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

/** Keep the original S3 layout, including the shorter prefix for the default sandbox. */
export function userArchiveRoot(user: string, sandboxId = user): string {
  if (!validUsername(user) || !sandboxSegment.test(sandboxId)) throw new Error('Invalid user state object path')
  return sandboxId === user ? `users/${user}` : `users/${user}/workspaces/${sandboxId}`
}

export function userStateKey(user: string, version: string, sessionId?: string, sandboxId?: string): string {
  const root = userArchiveRoot(user, sandboxId)
  const revisionPrefix = root + '/revs/'
  if (version.startsWith(revisionPrefix)) version = version.slice(revisionPrefix.length)
  else if (version.startsWith(`users/${user}/revs/`)) version = version.slice(`users/${user}/revs/`.length)
  if (!segment.test(version) || (sessionId !== undefined && !segment.test(sessionId))) {
    throw new Error('Invalid user state object path')
  }
  const part = sessionId ? `sessions/${sessionId}` : 'profile'
  return `${root}/${part}/${version}.tar.zst`
}

function ownsPart(user: string, ref: BlobRef, id?: string, sandboxId?: string) {
  const version = ref.key.split('/').at(-1)!.replace(/\.tar\.zst$/, '')
  return segment.test(version) && ref.key === userStateKey(user, version, id, sandboxId)
}

function sessionIdFromRef(ref: BlobRef, sandboxId?: string, user?: string): string | undefined {
  const parts = ref.key.split('/')
  if (sandboxId && user && sandboxId !== user && parts[2] === 'workspaces' && parts[3] === sandboxId && parts[4] === 'sessions') {
    return parts[5]
  }
  return parts[3]
}

export async function matchesStoredBlob(storage: StorageBackend, ref: BlobRef): Promise<boolean> {
  if (storage.matchesBlob) return storage.matchesBlob(ref)
  const data = await storage.get(ref.key)
  return !!data && data.length === ref.bytes && sha256(data) === ref.sha256
}

// Bound concurrent object-store requests for accounts with long conversation histories.
export async function mapArchiveBatches<T, R>(parts: T[], fn: (part: T) => Promise<R>): Promise<R[]> {
  const result: R[] = []
  for (let i = 0; i < parts.length; i += 8) result.push(...await Promise.all(parts.slice(i, i + 8).map(fn)))
  return result
}

type StatePart = { name: string; sessionId?: string; ref: BlobRef }

/** A new turn normally modifies only one journal. Reuse only the same user's
 * same part, with a matching content digest and a verified immutable object. */
export async function reusableStateParts(
  storage: StorageBackend, user: string, previous: UserManifest | null | undefined, parts: StatePart[],
  sandboxId?: string,
) {
  const reused = new Map<string, { ref: BlobRef; sessions: SessionSummary[] }>()
  if (!previous?.sessionBlobs || previous.user !== user) return reused
  const old = new Map(previous.sessionBlobs.map(ref => [sessionIdFromRef(ref, sandboxId, user), ref]))
  const candidates = parts.filter(({ sessionId, ref }) => {
    const prior = sessionId ? old.get(sessionId) : previous.dshStateBlob
    return prior && prior.sha256 === ref.sha256 && prior.bytes === ref.bytes && ownsPart(user, prior, sessionId, sandboxId)
  })
  const summaries = new Map<string, SessionSummary>()
  if (candidates.some(part => part.sessionId && part.sessionId !== '_attachments')) {
    const indexRef = previous.indexBlob
    const prefix = userArchiveRoot(user, sandboxId) + '/revs/'
    if (!indexRef.key.startsWith(prefix) || !/^[a-zA-Z0-9_-]+\/index\.json$/.test(indexRef.key.slice(prefix.length))) return reused
    const raw = await storage.get(indexRef.key)
    if (!raw || sha256(raw) !== indexRef.sha256) return reused
    const index = JSON.parse(raw.toString('utf8')) as UserIndex
    if (index.revision !== previous.revision || !Array.isArray(index.sessions)) return reused
    for (const summary of index.sessions) summaries.set(summary.sessionId, summary)
  }
  await mapArchiveBatches(candidates, async ({ name, sessionId }) => {
    const ref = sessionId ? old.get(sessionId)! : previous.dshStateBlob
    if (await matchesStoredBlob(storage, ref)) {
      const summary = sessionId && summaries.get(sessionId)
      reused.set(name, { ref, sessions: summary ? [summary] : [] })
    }
  })
  return reused
}

// undefined = profile, null = discarded transient or derived state. DSH_HOME
// stores shared content-addressed attachments outside individual session dirs.
function partFor(path: string): string | undefined | null {
  if (/^(profiles|skills|agent-skills)(\/|$)/.test(path)) return undefined
  if (path === '.credentials.yaml' || /^storages\/session_projcache(?:\/|$)/.test(path)) return null
  if (/^attachments(?:\/|$)/.test(path)) return '_attachments'
  if (!/(?:^|\/)sessions(?:\/|$)/.test(path)) return undefined
  const id = path.match(/(?:^|\/)sessions\/[^/]+\/([^/]+)\//)?.[1]
  if (!id) return null
  if (!segment.test(id) || id === '_attachments') throw new Error('Invalid session directory')
  return id
}

function sessionIndex(entries: TarEntry[], id: string): SessionSummary[] {
  const sessions = parseDshSessions(entries)
  if (sessions.some(s => s.sessionId !== id)) throw new Error('Unexpected DSH session id')
  return sessions
}

/** Check the guest's signed upload before publishing its ref in the manifest. */
export function parseStatePart(archive: Buffer, sessionId?: string): SessionSummary[] {
  const entries = parseTarEntries(decompressZstdAllFrames(archive), !!sessionId, entry => {
    if (partFor(entry.path) !== sessionId) throw new Error('Unexpected DSH state archive entry')
  })
  return sessionId ? sessionIndex(entries, sessionId) : []
}

function pack(records: Buffer[]) {
  return zstdCompressSync(Buffer.concat([...records, Buffer.alloc(1024)]))
}

/** Bridge-compatible path. Keep original tar metadata instead of extracting user files on the gateway. */
export async function saveUserState(
  storage: StorageBackend, user: string, version: string, archive: Buffer, sessionPersist: boolean,
  previous?: UserManifest | null, scope: StateScope = {},
): Promise<SavedUserState> {
  const { sandboxId } = scope
  const profile: Buffer[] = []
  const parts = new Map<string, { records: Buffer[]; entries: TarEntry[] }>()
  parseTarEntries(decompressZstdAllFrames(archive), sessionPersist, (entry, record) => {
    const id = partFor(entry.path)
    if (id === undefined) {
      if (keepPersonalPath(entry.path, scope)) profile.push(record)
    } else if (sessionPersist && id !== null) {
      const part = parts.get(id) ?? { records: [], entries: [] }
      part.records.push(record)
      part.entries.push(entry)
      parts.set(id, part)
    }
  })
  const sessions: SessionSummary[] = []
  function prepare(records: Buffer[], sessionId?: string) {
    const data = pack(records)
    const key = userStateKey(user, version, sessionId, sandboxId)
    return { name: key, sessionId, data, ref: { key, bytes: data.length, sha256: sha256(data) } }
  }
  const uploads = [prepare(profile)]
  for (const [id, part] of parts) {
    sessions.push(...sessionIndex(part.entries, id))
    uploads.push(prepare(part.records, id))
  }
  const reused = await reusableStateParts(storage, user, previous, uploads, sandboxId)
  const refs = await mapArchiveBatches(uploads, async ({ name, data }) => reused.get(name)?.ref ?? storage.put(name, data))
  sessions.sort((a, b) => b.updatedAt - a.updatedAt)
  return { dshStateBlob: refs[0]!, sessionBlobs: refs.slice(1), sessions }
}

async function verified(storage: StorageBackend, ref: BlobRef): Promise<Buffer> {
  const buf = await storage.get(ref.key)
  if (!buf || buf.length !== ref.bytes || sha256(buf) !== ref.sha256) {
    throw new Error('DSH state archive checksum mismatch')
  }
  return buf
}

export async function loadUserState(
  storage: StorageBackend, manifest: UserManifest, sessionPersist: boolean,
  scope: StateScope = {},
): Promise<Buffer> {
  const { sandboxId } = scope
  const { user, dshStateBlob, sessionBlobs } = manifest
  const records: Buffer[] = []
  const persist = sessionPersist && manifest.sessionPersist !== false
  if (sessionBlobs === undefined) {
    if (dshStateBlob.key.startsWith('users/') && !dshStateBlob.key.startsWith(`users/${user}/`)) {
      throw new Error('Unexpected DSH state archive owner')
    }
    const legacy = await verified(storage, dshStateBlob)
    if (persist && scope.profilePersist !== false && scope.allowSkillInstall !== false) return legacy
    parseTarEntries(decompressZstdAllFrames(legacy), false, (entry, record) => {
      const id = partFor(entry.path)
      if (id === undefined) {
        if (keepPersonalPath(entry.path, scope)) records.push(record)
      } else if (persist && id !== null) {
        records.push(record)
      }
    })
    return pack(records)
  }

  const read = async (ref: BlobRef, id?: string) => {
    // Existing manifests may point to an immutable profile under the original per-user prefix.
    const legacyProfile = !id && sandboxId && sandboxId !== user && ownsPart(user, ref)
    if (!legacyProfile && !ownsPart(user, ref, id, sandboxId)) throw new Error('Unexpected DSH state archive owner or path')
    const archive = await verified(storage, ref)
    const part: Buffer[] = []
    parseTarEntries(decompressZstdAllFrames(archive), false, (entry, record) => {
      if (partFor(entry.path) !== id) throw new Error('Unexpected DSH state archive entry')
      if (id === undefined && !keepPersonalPath(entry.path, scope)) return
      part.push(record)
    })
    return part
  }
  const profile = await read(dshStateBlob)
  if (!persist) return pack(profile)
  const sessions = await mapArchiveBatches(sessionBlobs, ref => {
    const id = sessionIdFromRef(ref, sandboxId, user)
    if (!id) throw new Error('Missing session id')
    return read(ref, id)
  })
  return pack(profile.concat(sessions.flat()))
}
