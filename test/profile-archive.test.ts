import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { exportTarZstd, fingerprint, importTarZstd } from '../guest/archive.mjs'
import { inspectWorkspaceTarZst, parseDshStateTarZst } from '../src/storage/archive.js'

it('persists profile settings and installed packages without exposing plugin files as sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ares-profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'project')
  const home = join(root, 'home')
  const web = join(home, 'profiles/web')
  const modules = join(web, 'node_modules')
  const dep = '.pnpm/tmp@1/node_modules/tmp'
  const nested = join(modules, dep, 'sessions/sample/plugin')
  for (const dir of [nested, join(work, 'node_modules'), join(home, 'cache'), join(home, 'sessions/demo/actual')]) {
    await mkdir(dir, { recursive: true })
  }
  const start = await fingerprint(work, home)
  await writeFile(join(web, 'cordis.patch.yml'), 'personal')
  assert.notEqual((await fingerprint(work, home)).fingerprint, start.fingerprint)
  await writeFile(join(web, 'package.json'), '{"dependencies":{"tmp":"1"}}')
  await writeFile(join(web, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
  await writeFile(join(modules, dep, 'index.js'), 'export default 7')
  await symlink(dep, join(modules, 'tmp'))
  await symlink('../../../../../outside', join(modules, 'external'))
  await symlink('/tmp', join(web, 'absolute'))
  await writeFile(join(nested, 'session.v1.jsonl'), '{"type":"session","id":"plugin"}')
  await writeFile(join(home, 'sessions/demo/actual/session.v1.jsonl'), '{"type":"session","id":"actual"}')
  const before = await fingerprint(work, home)
  await writeFile(join(home, 'cache/state'), 'skip')
  await writeFile(join(work, 'node_modules/dev.js'), 'skip')
  assert.deepEqual(await fingerprint(work, home), before)
  const archive = join(root, 'dsh.zst')
  await exportTarZstd(createWriteStream(archive), home, false)
  assert.deepEqual(parseDshStateTarZst(await readFile(archive)).map(s => s.sessionId), ['actual'])
  const dest = join(root, 'fresh')
  await importTarZstd(createReadStream(archive), dest, true, 1024 * 1024)
  const restored = join(dest, 'profiles/web')
  for (const file of ['cordis.patch.yml', 'package.json', 'pnpm-lock.yaml', 'node_modules/tmp/index.js']) {
    assert.deepEqual(await readFile(join(restored, file)), await readFile(join(web, file)))
  }
  assert.equal(normalize(await readlink(join(restored, 'node_modules/tmp'))), normalize(dep))
  for (const file of ['cache/state', 'profiles/web/absolute', 'profiles/web/node_modules/external']) {
    await assert.rejects(readFile(join(dest, file)), { code: 'ENOENT' })
  }
  await writeFile(join(work, 'project.txt'), 'keep')
  const workspace = join(root, 'work.zst')
  await exportTarZstd(createWriteStream(workspace), work, true)
  assert.deepEqual(inspectWorkspaceTarZst(await readFile(workspace)).map(e => e.path), ['project.txt'])
})

it('restores an empty legacy state and removes plugins deleted in a later revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ares-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  await mkdir(home)
  const archive = join(root, 'empty.zst')
  await exportTarZstd(createWriteStream(archive), home, false)
  await mkdir(join(home, 'profiles/web'), { recursive: true })
  await writeFile(join(home, 'profiles/web/extra'), 'stale')
  await importTarZstd(createReadStream(archive), home, true, 1024 * 1024)
  await assert.rejects(readFile(join(home, 'profiles/web/extra')), { code: 'ENOENT' })
})
