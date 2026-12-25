import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { it } from 'node:test'
import type { Sandbox } from 'e2b'
import { SandboxClient } from '../sdk/sandbox.js'
import { Clients } from '../src/agent/auth.js'
import type { Database } from '../src/agent/db.js'
import { AgentApi } from '../src/agent/http.js'
import type { Workspaces } from '../src/agent/workspaces.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayFleet } from '../src/server/fleet.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

it('routes commands and polls across replicas after authentication, without plaintext machine credentials', async t => {
  const origin = new URL('https://gateway.example')
  const token = randomUUID()
  const denied = randomUUID()
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const key = randomBytes(32).toString('hex')
  const pending = Promise.withResolvers<void>()
  t.after(() => pending.resolve())
  const calls: string[] = []
  let authorizedHops = 0
  let detached = false
  let account = 'alice'
  const db = {
    async rows(sql: string, user: string) {
      assert.match(sql, /FROM workspaces/)
      assert.equal(user, 'alice')
      if (detached) return []
      return [{ owner_sub: user, upstream_host: '127.0.0.1', holder: 'lease', lease_holder: 'lease', remaining: 60_000 }]
    },
  } as unknown as Database
  const workspaces = { get: async () => ({
    ownerSub: account, workspaceId: 'alice', sandboxId: 'opaque', state: 'paused', envdTokenEnc: 'hidden',
  }) } as unknown as Workspaces

  async function replica(ip: string, port = 0) {
    const owner = ip === '127.0.0.1'
    const config = { ...loadConfig(), publicOrigin: origin.origin, autoLoginUser: undefined, webAssets: undefined }
    const fleet = new GatewayFleet(db, { ip, service: 'peers', port, key, origin, tls: false }, async () => ['127.0.0.1'])
    const sessions = new SessionStore({ ttlMs: 60_000, cookieSecure: true })
    const accounts = new AccountStore()
    accounts.add('alice', '0'.repeat(64))
    const clients = new Clients([
      { id: 'app', user: 'alice', tokenSha256: sha(token), scopes: ['aresclaw.sandbox.exec', 'aresclaw.sandbox.lifecycle'] },
      { id: 'legacy', user: 'alice', tokenSha256: sha(denied), scopes: owner ? [] : ['aresclaw.sandbox.exec'] },
    ], u => accounts.has(u))
    const pool = {
      getStatus: () => ({ id: null, state: 'sleeping' }),
      async use(user: string, action: (input: object) => Promise<unknown>) {
        assert.equal(user, 'alice')
        assert.ok(owner)
        return action({ handle: { user, provider: 'cubesandbox', id: 'opaque', workDir: '/workspace/project' } })
      },
    } as unknown as AccountSandboxPool
    const box = { commands: { async run(command: string, options: { onStdout(data: string): Promise<void> }) {
      calls.push(command)
      return { async wait() { await pending.promise; await options.onStdout('ok'); return { exitCode: 0 } } }
    } } } as unknown as Sandbox
    const agent = new AgentApi(clients, {} as never, {} as never, { pool, sandbox: () => box, workspaces })
    const server = createAresClawServer({
      config, pool, storage: new LocalFsStorage(config.dataDir), accounts, sessions, fleet, agent,
    })
    if (owner) server.prependListener('request', req => {
      assert.equal(req.headers.authorization, undefined)
      assert.equal(req.headers.cookie, undefined)
      assert.ok(req.headers['x-ares-gateway-hop'])
      assert.ok(!JSON.stringify(req.headers).includes(token))
      authorizedHops++
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = (server.address() as AddressInfo).port
    const client = (key = token) => new SandboxClient('http://127.0.0.1:' + address, key)
    return { client, address }
  }
  const owner = await replica('127.0.0.1')
  const edgeA = await replica('127.0.0.2', owner.address)
  const edgeB = await replica('127.0.0.3', owner.address)
  await assert.rejects(edgeA.client(randomUUID()).start('no'), /401/)
  assert.equal(authorizedHops, 0)
  await assert.rejects(edgeA.client(denied).start('no'), /403/)
  assert.equal(authorizedHops, 1)
  const job = await edgeA.client().start('echo ok')
  assert.equal((await edgeB.client().job(job.id)).state, 'running')
  pending.resolve()
  const result = await edgeB.client().job(job.id)
  assert.equal(result.state, 'succeeded')
  assert.equal(result.stdout, 'ok')
  assert.deepEqual(calls, ['echo ok'])
  detached = true
  const edgeC = await replica('127.0.0.4', owner.address)
  assert.deepEqual(await edgeC.client().status(), { id: 'opaque', state: 'paused' })
  account = 'bob'
  await assert.rejects(edgeC.client().status(), /403/)
})
