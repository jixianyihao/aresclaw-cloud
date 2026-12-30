import { once } from 'node:events'
import { createServer } from 'node:http'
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
      ? { workspace: { workspaceId: 'ws-1', title: '我的云空间' } }
      : req.url === '/api/schedule/list'
        ? { items: [], total: 0 }
        : { items: [] }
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
  const runtime: SandboxRuntime = {
    provider,
    control: {
      async startDshAndWait() { return { dshPid: 123, launchPath: '/?token=test-tok' } },
      async stopDsh() {},
    },
    async create(user, opts) {
      const id = `${provider === 'local' ? '' : 'fw-'}sbx-${++seq}`
      return {
        id, user, provider, sandboxId: opts.sandboxId ?? user, profileCode: opts.profileCode ?? 'standard',
        serviceUrl: dshUrl, serviceToken: 'test-token', createdAt: clock(), renewedAt: clock(),
        workDir: '/home/aresclaw/workspace', dshHome: '/home/aresclaw/.dsh',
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
