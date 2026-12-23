import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  extractFileFromTarZst,
  inspectWorkspaceTarZst,
  normalizeArchivePath,
  packDirToTarZst,
  parseDshStateTarZst,
  parseTarEntries,
} from '../src/storage/archive.js'

function makeTarHeader(name: string, size: number, typeFlag = '0', linkName = ''): Buffer {
  const hdr = Buffer.alloc(512, 0)
  hdr.write(name, 0, Math.min(100, name.length), 'utf8')
  hdr.write('0000644\0', 100, 8, 'ascii')
  hdr.write('0000000\0', 108, 8, 'ascii')
  hdr.write('0000000\0', 116, 8, 'ascii')
  hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  hdr.write('00000000000\0', 136, 12, 'ascii')
  hdr.write('        ', 148, 8, 'ascii')
  hdr.write(typeFlag, 156, 1, 'ascii')
  if (linkName) hdr.write(linkName, 157, Math.min(100, linkName.length), 'utf8')
  hdr.write('ustar\0', 257, 6, 'ascii')
  hdr.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const b of hdr) sum += b
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return hdr
}

describe('archive helpers', () => {
  it('preserves dotfiles and .git while excluding node_modules and extracts single file', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-arc-'))
    try {
      await fs.mkdir(path.join(tmp, '.git'), { recursive: true })
      await fs.mkdir(path.join(tmp, 'node_modules/pkg'), { recursive: true })
      await fs.writeFile(path.join(tmp, 'hello.txt'), 'hello-cloud')
      await fs.writeFile(path.join(tmp, '.env.example'), 'FOO=bar')
      await fs.writeFile(path.join(tmp, '.git/HEAD'), 'ref: refs/heads/main\n')
      await fs.writeFile(path.join(tmp, 'node_modules/pkg/index.js'), 'skip')

      const archive = await packDirToTarZst(tmp, ['node_modules'])
      const files = inspectWorkspaceTarZst(archive)
      const paths = files.map((f) => f.path)
      assert.deepEqual(paths, ['.env.example', '.git/HEAD', 'hello.txt'])
      assert.equal(files.find((f) => f.path === '.git/HEAD')?.isDotfile, true)
      assert.equal(files.find((f) => f.path === 'hello.txt')?.isDotfile, false)

      const extracted = extractFileFromTarZst(archive, 'hello.txt')
      assert.equal(extracted?.toString('utf8'), 'hello-cloud')
      assert.equal(extractFileFromTarZst(archive, 'missing.txt'), null)
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('rejects path traversal and escaping symlinks', () => {
    assert.throws(() => normalizeArchivePath('../etc/passwd'))
    assert.throws(() => normalizeArchivePath('..\\outside'))
    assert.throws(() => normalizeArchivePath('C:/outside'))
    assert.throws(() => normalizeArchivePath('/etc/passwd'))

    const badTar = Buffer.concat([
      makeTarHeader('../../evil.txt', 0),
      Buffer.alloc(1024, 0),
    ])
    assert.throws(() => parseTarEntries(badTar))

    const badSym = Buffer.concat([
      makeTarHeader('escape', 0, '2', '../../secret'),
      Buffer.alloc(1024, 0),
    ])
    assert.throws(() => parseTarEntries(badSym))
  })

  it('parses multi-frame Zstd DSH session logs without magic-byte slicing', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-dsh-'))
    try {
      const sessDir = path.join(tmp, 'sessions', '--workspace-project--', 'sess-multi-1')
      await fs.mkdir(sessDir, { recursive: true })
      const frame1 = zstdCompressSync(
        Buffer.from(JSON.stringify({ type: 'session', id: 'sess-multi-1', cwd: '/workspace/project', timestamp: 1000 }) + '\n'),
      )
      const frame2 = zstdCompressSync(
        Buffer.from(
          JSON.stringify({ type: 'user/message', timestamp: 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Write report' }] } }) + '\n' +
          JSON.stringify({ type: 'user/message', timestamp: 2001, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Internal context' }] } }) + '\n' +
          JSON.stringify({
            type: 'assistant/message',
            timestamp: 3000,
            data: { message: { content: [{ type: 'tool_use', name: 'bash', input: { command: 'echo ok' } }, { type: 'text', text: 'Done!' }] } },
          }) + '\n' +
          JSON.stringify({
            type: 'tool/result',
            timestamp: 3001,
            data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
          }) + '\n',
        ),
      )
      await fs.writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frame2]))

      const archive = await packDirToTarZst(tmp)
      const sessions = parseDshStateTarZst(archive)
      assert.equal(sessions.length, 1)
      assert.equal(sessions[0]!.sessionId, 'sess-multi-1')
      assert.equal(sessions[0]!.title, 'Write report')
      assert.equal(sessions[0]!.messageCount, 2)
      assert.equal(sessions[0]!.messages.length, 3)
      assert.equal(sessions[0]!.messages[1]!.tools?.[0]?.name, 'bash')
      assert.equal(sessions[0]!.messages[1]!.text, 'Done!')
      assert.equal(sessions[0]!.messages[2]!.role, 'tool')
      assert.equal(sessions[0]!.messages[2]!.text, 'ok')
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})
