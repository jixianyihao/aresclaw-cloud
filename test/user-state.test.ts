import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { exportStateParts, exportTarZstd, fingerprint, importTarZstd } from '../guest/archive.mjs'
import { buildCheckpoint } from '../src/runtime/checkpoint.js'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import type { GuestControl, SandboxHandle } from '../src/runtime/types.js'
import { extractFileFromTarZst, inspectWorkspaceTarZst, packDirToTarZst, parseDshStateTarZst } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { reusableArchives } from '../src/storage/reuse.js'
import { emptyWorkspaceRef, isEmptyWorkspace, loadUserState, parseStatePart, saveUserState, userStateKey } from '../src/storage/user-state.js'
import type { UserIndex, UserManifest } from '../src/storage/types.js'

const plugin = 'profiles/web/node_modules/tmp/cache/dependency.pid'
const attachment = 'attachments/v1/shared'
const journal = 'sessions/project/s1/session.v4.jsonl'
const limit = 1024 * 1024

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ares-parts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const work = join(root, 'work')
  const storage = new LocalFsStorage(join(root, 'store'))
  await mkdir(work)
  for (const [file, data] of Object.entries({
    [plugin]: 'dependency',
    'profiles/web/cordis.patch.yml': 'personal',
    [journal]: '{"type":"session","id":"s1"}\n{"type":"user","data":{"text":"private message"}}',
    'sessions/project/s2/session.v1.jsonl': '{"type":"session","id":"s2"}',
    'storages/session_projcache/sessions/s1.json': 'private preview',
    '.credentials.yaml': 'runtime token',
    [attachment]: 'private attachment',
  })) {
    await mkdir(dirname(join(home, file)), { recursive: true })
    await writeFile(join(home, file), data)
  }
  const archive = await packDirToTarZst(home)
  return { root, home, work, storage, archive }
}

it('separates profile, attachments and individual session archives and verifies them before restore', async t => {
  const { root, storage, archive } = await fixture(t)
  const { dshStateBlob, sessionBlobs, sessions } = await saveUserState(storage, 'u', 'users/u/revs/1-x', archive, true)
  assert.equal(dshStateBlob.key, 'users/u/profile/1-x.tar.zst')
  assert.deepEqual(sessionBlobs.map(ref => ref.key).sort(), ['_attachments', 's1', 's2'].map(id => userStateKey('u', '1-x', id)))
  assert.equal(sessions.find(s => s.sessionId === 's1')?.preview, 'private message')
  const profile = (await storage.get(dshStateBlob.key))!
  assert.deepEqual(parseStatePart(profile), [])
  assert.equal(extractFileFromTarZst(profile, journal), null)
  const manifest: UserManifest = {
    schemaVersion: 1, revision: 1, reason: 'logout', updatedAt: 1, user: 'u',
    dshStateBlob, sessionBlobs, workspaceBlob: emptyWorkspaceRef(), indexBlob: dshStateBlob,
  }
  const restored = await loadUserState(storage, manifest, true)
  assert.deepEqual(parseDshStateTarZst(restored).map(s => s.sessionId).sort(), ['s1', 's2'])
  const dir = join(root, 'restore')
  await importTarZstd(Readable.from([restored]), dir, true, limit)
  for (const file of [plugin, journal, attachment]) {
    assert.deepEqual(await readFile(join(dir, file)), extractFileFromTarZst(archive, file))
  }
  assert.throws(() => parseStatePart(archive), /Unexpected/)
  assert.throws(() => userStateKey('u', '1', '../elsewhere'), /Invalid/)
  await assert.rejects(loadUserState(storage, { ...manifest, user: 'v' }, true), /owner/)
  await storage.put(sessionBlobs[0]!.key, Buffer.from('corrupt'))
  await assert.rejects(loadUserState(storage, manifest, true), /checksum/)
  assert.deepEqual(await loadUserState(storage, manifest, false), profile)
})

it('keeps disabled sessions out of storage, summaries and legacy restores, and fences policy switches', async t => {
  const { storage, archive, work, home } = await fixture(t)
  const { dshStateBlob, sessionBlobs, sessions } = await saveUserState(storage, 'u', '2', archive, false)
  assert.deepEqual(sessions, [])
  assert.deepEqual(sessionBlobs, [])
  assert.deepEqual(await storage.list('users/u/'), [dshStateBlob.key])
  const profile = (await storage.get(dshStateBlob.key))!
  assert.deepEqual(inspectWorkspaceTarZst(profile).map(f => f.path).sort(), [plugin, 'profiles/web/cordis.patch.yml'].sort())
  const indexBlob = await storage.putJson('index', { revision: 1, files: [], sessions: [] })
  const manifest: UserManifest = {
    schemaVersion: 1, revision: 1, reason: 'periodic', updatedAt: 2, user: 'u', sessionPersist: false,
    dshStateBlob, sessionBlobs, workspaceBlob: emptyWorkspaceRef(), indexBlob,
  }
  assert.ok(isEmptyWorkspace(manifest.workspaceBlob))
  const fp = await fingerprint(work, home)
  const checkpoint = { fp, manifestHash: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') }
  const opts = { sessionPersist: false, backupEnabled: false, restic: false, periodicUnchangedAlarm: true }
  assert.equal(await reusableArchives(storage, manifest, checkpoint, fp, opts), null)
  for (const change of [{ sessionPersist: true }, { backupEnabled: true }]) {
    assert.deepEqual(await reusableArchives(storage, manifest, checkpoint, fp, { ...opts, ...change }), {})
  }
  const legacy = { ...manifest, sessionPersist: undefined, sessionBlobs: undefined, dshStateBlob: await storage.put('old', archive) }
  assert.deepEqual(await loadUserState(storage, legacy, true), archive)
  assert.deepEqual(await loadUserState(storage, legacy, false), profile)
})

it('isolates personal settings and Skills by sandbox, including restores from the old profile prefix', async t => {
  const { storage, home } = await fixture(t)
  const skills = ['skills/a/SKILL.md', 'agent-skills/b/SKILL.md']
  for (const file of [...skills, 'cordis.patch.yml']) {
    await mkdir(dirname(join(home, file)), { recursive: true })
    await writeFile(join(home, file), file)
  }
  const archive = await packDirToTarZst(home)
  const developer = { sandboxId: 'ws-dev', profilePersist: true, allowSkillInstall: true }
  const managed = { ...developer, profilePersist: false, allowSkillInstall: false }
  const saved = await saveUserState(storage, 'u', 'one', archive, true, null, developer)
  assert.equal(saved.dshStateBlob.key, 'users/u/workspaces/ws-dev/profile/one.tar.zst')
  const manifest: UserManifest = {
    ...saved, schemaVersion: 1, user: 'u', revision: 1, updatedAt: 1, reason: 'manual',
    workspaceBlob: emptyWorkspaceRef(), indexBlob: saved.dshStateBlob, sandboxId: '0123456789ab',
  }
  const restored = await loadUserState(storage, manifest, true, developer)
  assert.deepEqual(parseDshStateTarZst(restored).map(s => s.sessionId).sort(), ['s1', 's2'])
  assert.deepEqual(await loadUserState(storage, { ...manifest, sandboxId: 'ws-dev', cubeSandboxId: 'vm-2' },
    true, developer), restored)
  for (const file of skills) assert.equal(extractFileFromTarZst(restored, file)?.toString(), file)
  await assert.rejects(loadUserState(storage, manifest, true, { sandboxId: 'ws-other' }), /owner or path/)
  const prior = await storage.put('users/u/profile/one.tar.zst', (await storage.get(saved.dshStateBlob.key))!)
  assert.deepEqual(await loadUserState(storage, { ...manifest, dshStateBlob: prior }, true, developer), restored)
  const limited = await saveUserState(storage, 'u', 'two', archive, true, null, managed)
  const filtered = await loadUserState(storage, manifest, true, managed)
  for (const data of [filtered, (await storage.get(limited.dshStateBlob.key))!]) {
    for (const file of [...skills, plugin, '.credentials.yaml']) assert.equal(extractFileFromTarZst(data, file), null)
    assert.ok(extractFileFromTarZst(data, 'cordis.patch.yml'))
  }
  assert.ok(extractFileFromTarZst(filtered, journal))
})

it('guest export produces the same part boundaries and excludes large workspace files and caches', async t => {
  const { root, home, work } = await fixture(t)
  for (const enabled of [false, true]) {
    const output = join(root, String(enabled))
    await mkdir(output)
    const parts = await exportStateParts(output, home, enabled, limit)
    assert.equal(parts.length, enabled ? 4 : 1)
    for (const part of parts) {
      const bytes = await readFile(join(output, part.name))
      assert.equal(createHash('sha256').update(bytes).digest('hex'), part.sha256)
      assert.equal(bytes.length, part.bytes)
      const sessions = parseStatePart(bytes, part.sessionId)
      if (!part.sessionId) assert.equal(extractFileFromTarZst(bytes, plugin)?.toString(), 'dependency')
      if (part.sessionId === 's1') assert.equal(sessions[0]?.preview, 'private message')
    }
  }
  for (const dir of ['.npm', '.cache', '.local/share/uv', 'src/dist', 'app/target', 'lib/node_modules', '.venv', '__pycache__']) {
    await mkdir(join(work, dir), { recursive: true })
    await writeFile(join(work, dir, 'ignored'), 'skip')
  }
  await writeFile(join(work, 'source'), 'keep')
  await writeFile(join(work, 'huge'), '')
  const size = 100 * limit + 1
  await truncate(join(work, 'huge'), size)
  assert.deepEqual((await fingerprint(work, home)).oversizedFiles, [{ path: 'huge', size }])
  const out = join(root, 'workspace.zst')
  await exportTarZstd(createWriteStream(out), work, true)
  assert.deepEqual(inspectWorkspaceTarZst(await readFile(out)).map(f => f.path), ['source'])
})

it('publishes guest snapshots without staging workspace bytes and skips identical periodic checkpoints', async t => {
  const { storage, archive, work, home } = await fixture(t)
  const fp = await fingerprint(work, home)
  const policy = policyForMode('pause')
  const handle = { id: 'vm', user: 'u' } as SandboxHandle
  const calls: string[] = []
  const control = {
    async exportArchive() { throw Error('guest state must not transit gateway') },
    async uploadUserState(h, backend, prefix, persist) {
      calls.push('upload')
      assert.equal(h, handle)
      return saveUserState(backend, h.user, prefix, archive, persist)
    },
  } as GuestControl
  const input = {
    storage, control, handle, fp, reason: 'periodic' as const, prevManifest: null, updatedAt: 123,
    policy, guestSnapshot: 'a'.repeat(64),
  }
  const result = (await buildCheckpoint(input))!
  const prevManifest = result.manifest
  assert.equal(result.expectedRevision, 0)
  assert.equal(prevManifest.guestSnapshot, input.guestSnapshot)
  assert.ok(isEmptyWorkspace(prevManifest.workspaceBlob))
  assert.equal((await storage.getJson<UserIndex>(prevManifest.indexBlob.key))!.sessions.length, 2)
  const checkpoint = { fp, manifestHash: createHash('sha256').update(JSON.stringify(prevManifest)).digest('hex') }
  const next = { ...input, prevManifest, checkpoint }
  assert.equal(await buildCheckpoint(next), null)
  const rotated = (await buildCheckpoint({ ...next, guestSnapshot: 'b'.repeat(64) }))!
  assert.equal(rotated.manifest.guestSnapshot, 'b'.repeat(64))
  assert.equal(rotated.expectedRevision, 1)
  assert.deepEqual(calls, ['upload'])
  const off = (await buildCheckpoint({ ...next, policy: { ...policy, backupEnabled: false, sessionPersist: false } }))!
  assert.equal(off.manifest.guestSnapshot, undefined)
  assert.deepEqual(off.manifest.sessionBlobs, [])
  assert.deepEqual((await storage.getJson<UserIndex>(off.manifest.indexBlob.key))!.sessions, [])
  assert.deepEqual(calls, ['upload', 'upload'])
  await storage.delete(prevManifest.sessionBlobs![0]!.key)
  const repaired = (await buildCheckpoint(next))!
  assert.equal(repaired.manifest.sessionBlobs!.length, 3)
  assert.deepEqual(calls, ['upload', 'upload', 'upload'])
})

it('falls back when direct uploads are unavailable and preserves combined archives for legacy deployments', async t => {
  const { storage, archive, work, home } = await fixture(t)
  const fp = await fingerprint(work, home)
  const calls: string[] = []
  const input = {
    storage, fp, updatedAt: 123, prevManifest: null, reason: 'manual' as const,
    handle: { id: 'vm', user: 'u' } as SandboxHandle,
    control: {
      async exportArchive(_, target) { calls.push(target); return target === 'workspace' ? packDirToTarZst(work) : archive },
      async uploadUserState() { calls.push('attempt'); return undefined },
    } as GuestControl,
  }
  const legacy = (await buildCheckpoint(input))!
  assert.deepEqual(calls.splice(0), ['workspace', 'dsh-state'])
  assert.equal(legacy.manifest.sessionBlobs, undefined)
  assert.deepEqual(await storage.get(legacy.manifest.dshStateBlob.key), archive)
  const off = (await buildCheckpoint({
    ...input, prevManifest: legacy.manifest,
    policy: { ...policyForMode('ephemeral'), sessionPersist: false },
  }))!
  assert.deepEqual(calls, ['attempt', 'dsh-state'])
  assert.equal(off.manifest.revision, 2)
  assert.ok(isEmptyWorkspace(off.manifest.workspaceBlob))
  assert.deepEqual(await storage.getJson(off.manifest.indexBlob.key), { revision: 2, updatedAt: 123, files: [], sessions: [] })
  assert.deepEqual(parseDshStateTarZst(await loadUserState(storage, off.manifest, true)), [])
})

it('writes only the changed session, repairs missing parts and never reuses references from another user', async t => {
  const { storage, archive, home } = await fixture(t)
  const { sessions, dshStateBlob, sessionBlobs } = await saveUserState(storage, 'u', 'one', archive, true)
  const indexBlob = await storage.putJson('users/u/revs/one/index.json', { revision: 1, sessions, files: [] })
  const previous: UserManifest = {
    schemaVersion: 1, user: 'u', revision: 1, reason: 'manual', updatedAt: 1, sessionPersist: true,
    workspaceBlob: emptyWorkspaceRef(), dshStateBlob, sessionBlobs, indexBlob,
  }
  await appendFile(join(home, journal), '\n{"type":"user","data":{"text":"changed"}}')
  const changed = await packDirToTarZst(home)
  const next = await saveUserState(storage, 'u', 'two', changed, true, previous)
  assert.deepEqual(next.dshStateBlob, dshStateBlob)
  assert.deepEqual((await storage.list('users/u/')).filter(key => key.endsWith('/two.tar.zst')),
    ['users/u/sessions/s1/two.tar.zst'])
  assert.equal(next.sessions.find(s => s.sessionId === 's1')?.preview, 'changed')
  const absent = sessionBlobs.find(s => s.key.includes('/s2/'))!
  await storage.delete(absent.key)
  const repaired = await saveUserState(storage, 'u', 'three', changed, true, previous)
  assert.ok(repaired.sessionBlobs.some(s => s.key === 'users/u/sessions/s2/three.tar.zst'))
  for (const forged of [previous, { ...previous, user: 'v' }]) {
    const other = await saveUserState(storage, 'v', 'four', archive, true, forged)
    assert.match(other.dshStateBlob.key, /^users\/v\/profile\//)
    assert.ok(other.sessionBlobs.every(s => s.key.startsWith('users/v/sessions/')))
  }
})
