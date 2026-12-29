import { once } from 'node:events'
import { createServer } from 'node:http'
import { zstdCompressSync } from 'node:zlib'
import type { Sandboxes } from '../../src/agent/sandboxes.js'
import type { BackupControl } from '../../src/runtime/sandbox-run.js'
import type { SandboxRuntime } from '../../src/runtime/types.js'

export function mockGuestBackup(sandboxes: Sandboxes): BackupControl {
  let snapSeq = 0
  return {
    async init(h, epoch) {
      await sandboxes.update(h.sandboxId ?? h.user, epoch, { repoInitialized: true })
    },
    async start() {},
    async stop() {},
    async refresh() {},
    async restore() {},
    async snapshot(h, epoch) {
      const snapshotId = 'snap-' + (++snapSeq)
      await sandboxes.update(h.sandboxId ?? h.user, epoch, { lastSnapshotId: snapshotId })
      return { snapshotId, skippedLargeFiles: 0 }
    },
  }
}

function createTarZst(files: Array<{ path: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = []
  for (const f of files) {
    const hdr = Buffer.alloc(512, 0)
    hdr.write(f.path, 0, Math.min(100, Buffer.byteLength(f.path)), 'utf8')
    hdr.write('0000644\0', 100, 'ascii')
    hdr.write('0000000\0', 108, 'ascii')
    hdr.write('0000000\0', 116, 'ascii')
    hdr.write(f.content.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
    hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii')
    hdr.fill(0x20, 148, 156)
    hdr.write('0', 156, 'ascii')
    hdr.write('ustar\0', 257, 'ascii')
    hdr.write('00', 263, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += hdr[i]!
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
    blocks.push(hdr)
    if (f.content.length > 0) {
      blocks.push(f.content)
      const pad = (512 - (f.content.length % 512)) % 512
      if (pad) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return zstdCompressSync(Buffer.concat(blocks))
}

export async function mockDshServer() {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(302, { 'set-cookie': 'dsh_sid=test-cookie; Path=/; HttpOnly', location: '/' }).end()
      return
    }
    if (!req.url?.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>ok</html>')
      return
    }
    if (!['/api/workspace/create', '/api/session/list', '/api/schedule/list'].includes(req.url)) {
      res.writeHead(404).end()
      return
    }
    const value = req.url === '/api/workspace/create'
      ? { workspace: { workspaceId: 'ws-1', title: '我的云空间' } } : { items: [] }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'server-response', result: { ok: true, value } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

export function makeFakeRuntime(dshUrl: string, clock: () => number, provider: SandboxRuntime['provider'] = 'local') {
  let seq = 0
  const pausedIds = new Set<string>()
  const destroyedIds = new Set<string>()
  const workspace = createTarZst([{ path: 'README.md', content: Buffer.from('hello world') }])
  const dsh = createTarZst([{
    path: 'sessions/proj/s1/events.jsonl',
    content: Buffer.from('{"type":"header","sessionId":"s1","title":"demo"}\n'),
  }])
  const runtime: SandboxRuntime = {
    provider,
    control: {
      async startDshAndWait() { return { dshPid: 123, launchPath: '/?token=test-tok' } },
      async stopDsh() {},
      async fingerprint() { return { fingerprint: 'w1:d1', workEntries: 1, dshEntries: 1 } },
      async exportArchive(_h, kind) { return kind === 'workspace' ? workspace : dsh },
      async importArchive() {},
    },
    async create(user, opts) {
      const id = `${provider === 'local' ? '' : 'fw-'}sbx-${++seq}`
      return {
        id, user, provider, sandboxId: opts.sandboxId ?? user, profileCode: opts.profileCode ?? 'standard',
        serviceUrl: dshUrl, serviceToken: 'test-token', createdAt: clock(), renewedAt: clock(),
        workDir: '/workspace/project', dshHome: '/home/user/.dsh-cloud',
        cubeSandboxId: provider === 'cubesandbox' ? id : undefined,
        meta: { cubeTemplate: opts.template ?? 'dsh-standard' },
      }
    },
    async extend(h) { h.renewedAt = clock(); return !destroyedIds.has(h.id) },
    async pause(h) { pausedIds.add(h.id); return true },
    async connect(h) {
      if (!pausedIds.delete(h.id)) return null
      h.renewedAt = clock()
      return { connect: 5 }
    },
    async destroy(h) { pausedIds.delete(h.id); destroyedIds.add(h.id) },
  }
  return { runtime, pausedIds, destroyedIds }
}
