import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it } from 'node:test'
import { promisify } from 'node:util'
import type { Sandbox } from 'e2b'
import { exportTarZstd, fingerprint, importTarZstd } from '../guest/archive.mjs'
import { EnvdControl } from '../src/runtime/envd-control.js'
import type { SandboxHandle } from '../src/runtime/types.js'
import { inspectWorkspaceTarZst, parseDshStateTarZst } from '../src/storage/archive.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { saveUserState } from '../src/storage/user-state.js'

const limit = 1024 * 1024

it('archives Skill dependencies and examples without splitting them into DSH sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ares-skill-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'project')
  const dsh = join(root, 'dsh')
  const project = ['.agents/skills/demo/node_modules/lib/index.js', 'nested/.dsh/skills/tool/dist/app.js']
  const personal = ['agent-skills/demo/tmp/example.lock', 'skills/tool/cache/sessions/demo/sample/session.v1.jsonl']
  for (const [dir, files] of [[work, project], [dsh, personal]] as const) {
    for (const file of files) {
      await mkdir(dirname(join(dir, file)), { recursive: true })
      await writeFile(join(dir, file), '{"type":"session","id":"sample"}')
    }
  }
  const before = await fingerprint(work, dsh)
  await writeFile(join(work, project[0]!), 'new code')
  await writeFile(join(dsh, personal[0]!), 'new lockfile')
  const after = await fingerprint(work, dsh)
  assert.notEqual(before.workspaceFingerprint, after.workspaceFingerprint)
  assert.notEqual(before.dshFingerprint, after.dshFingerprint)
  const workFile = join(root, 'work.zst')
  await exportTarZstd(createWriteStream(workFile), work, true)
  assert.deepEqual(inspectWorkspaceTarZst(await readFile(workFile)).map(f => f.path), project)
  const dshFile = join(root, 'dsh.zst')
  await exportTarZstd(createWriteStream(dshFile), dsh, false)
  const storage = new LocalFsStorage(join(root, 'store'))
  const saved = await saveUserState(storage, 'demo', 'v1', await readFile(dshFile), true)
  assert.deepEqual(saved.sessionBlobs, [])
  assert.deepEqual(saved.sessions, [])
  const profile = (await storage.get(saved.dshStateBlob.key))!
  assert.deepEqual(inspectWorkspaceTarZst(profile).map(f => f.path), personal)
  assert.deepEqual(parseDshStateTarZst(profile), [])
})

it('keeps ~/.agents/skills across VM replacement and rejects unexpected links', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ares-skill-vm-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const control = new EnvdControl('guest')
  const work = join(root, 'project')
  await mkdir(work)
  // Run the actual guest checkpoint command as a local process against a disposable home.
  async function checkpoint(home: string, allowSkillInstall?: boolean) {
    const handle = { user: 'demo', provider: 'cubesandbox', allowSkillInstall } as SandboxHandle
    control.attach(handle, {
      commands: { run(cmd: string) {
        const local = cmd.replaceAll('/home/user', home).replaceAll('/workspace/project', work)
          .replace('/opt/node/bin/node', process.execPath)
        return promisify(execFile)('/bin/sh', ['-c', local])
      } },
    } as unknown as Sandbox, {})
    return control.fingerprint(handle)
  }
  const old = join(root, 'old')
  const fresh = join(root, 'fresh')
  const skill = '.agents/skills/demo/SKILL.md'
  await mkdir(dirname(join(old, skill)), { recursive: true })
  await mkdir(join(old, '.dsh-cloud'))
  await writeFile(join(old, skill), 'installed')
  await checkpoint(old, false)
  await assert.rejects(readlink(join(old, '.agents/skills')), { code: 'EINVAL' })
  const initial = await checkpoint(old)
  assert.equal(await readlink(join(old, '.agents/skills')), join(old, '.dsh-cloud/agent-skills'))
  assert.deepEqual(await checkpoint(old), initial)
  await writeFile(join(old, skill), 'updated')
  assert.notEqual((await checkpoint(old)).dshFingerprint, initial.dshFingerprint)
  const archive = join(root, 'state.zst')
  await exportTarZstd(createWriteStream(archive), join(old, '.dsh-cloud'), false)
  await importTarZstd(createReadStream(archive), join(fresh, '.dsh-cloud'), true, limit)
  await checkpoint(fresh)
  assert.equal(await readFile(join(fresh, skill), 'utf8'), 'updated')
  const conflict = join(root, 'conflict')
  await mkdir(conflict)
  await symlink(work, join(conflict, '.agents'))
  await assert.rejects(checkpoint(conflict), /envd archive command failed/)
  await assert.rejects(readlink(join(work, 'skills')), { code: 'ENOENT' })
})
