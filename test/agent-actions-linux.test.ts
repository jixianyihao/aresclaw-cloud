import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { CommandExitError, type Sandbox } from 'e2b'
import { MAX_WORKSPACE_FILE, workspaceFile } from '../src/runtime/user-actions.js'

// Run the exact guest program with Node in a private Linux temp directory. No envd or network.
it('uses descriptor-relative file operations, rejects hard/symbolic links and caps file size',
  { skip: process.platform !== 'linux' && 'Linux /proc/self/fd required' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ac-guest-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const workspace = join(dir, 'project')
    await mkdir(join(workspace, 'reports'), { recursive: true })
    const outside = join(dir, 'other')
    await writeFile(outside, 'unchanged')
    await symlink(outside, join(workspace, 'symlink'))
    await symlink(dir, join(workspace, 'dirlink'))
    await link(outside, join(workspace, 'hardlink'))
    const box = { commands: {
      async run(arg: string, opts: { shell: string[]; user: string }) {
        assert.equal(opts.user, 'user')
        const code = opts.shell[opts.shell.indexOf('-e') + 1]!.replace("'/workspace/project'", "'.'")
        const chunks: Buffer[] = []
        return {
          sendStdin: async (data: Buffer) => { chunks.push(data) },
          async wait() {
            const child = spawnSync(process.execPath, ['-e', code, '--', arg], {
              input: Buffer.concat(chunks), cwd: workspace, encoding: 'utf8', timeout: 10_000,
            })
            if (child.error) throw child.error
            if (child.status) throw new CommandExitError({ exitCode: child.status, stdout: child.stdout, stderr: child.stderr })
            return { stdout: child.stdout }
          },
          kill: async () => true,
        }
      },
    } } as unknown as Sandbox
    const path = 'reports/空 格 $(false).txt'
    const data = Buffer.alloc(305_000, 255)
    await workspaceFile(box, 'write', path, data)
    assert.deepEqual(await workspaceFile(box, 'read', path), data)
    const { items } = JSON.parse((await workspaceFile(box, 'list', 'reports')).toString())
    assert.deepEqual(items, [{ name: '空 格 $(false).txt', kind: 'file' }])
    await workspaceFile(box, 'write', path, Buffer.alloc(0))
    assert.equal((await workspaceFile(box, 'read', path)).length, 0)
    await truncate(join(workspace, path), MAX_WORKSPACE_FILE + 1)
    await assert.rejects(workspaceFile(box, 'read', path), { status: 413 })
    await workspaceFile(box, 'delete', path)
    await assert.rejects(workspaceFile(box, 'read', path), { status: 404 })
    for (const attack of ['symlink', 'hardlink', 'dirlink/other']) {
      await assert.rejects(workspaceFile(box, 'read', attack), { status: 403 })
      await assert.rejects(workspaceFile(box, 'write', attack, data), { status: 403 })
      await assert.rejects(workspaceFile(box, 'delete', attack), { status: 403 })
    }
    assert.equal(await readFile(outside, 'utf8'), 'unchanged')
  })
