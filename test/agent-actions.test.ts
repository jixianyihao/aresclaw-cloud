import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { it, type TestContext } from 'node:test'
import { CommandExitError, type Sandbox } from 'e2b'
import { generateKeyPair, SignJWT } from 'jose'
import { Clients, type SandboxScope } from '../src/agent/auth.js'
import { AgentApi } from '../src/agent/http.js'
import { Files, MAX_FILE } from '../src/agent/files.js'
import { ApiError } from '../src/agent/tasks.js'
import { userCommand } from '../src/runtime/user-actions.js'
import { SandboxClient } from '../sdk/sandbox.js'

const exec = 'aresclaw.sandbox.exec'
const files = 'aresclaw.sandbox.files'
const lifecycle = 'aresclaw.sandbox.lifecycle'
const scopes: SandboxScope[] = [exec, files, lifecycle]
const token = randomUUID()
const other = randomUUID()
const legacy = randomUUID()
const pat = (value: string) => createHash('sha256').update(value).digest('hex')

it('rejects batch-only sandbox grants and requires both client and JWT scope', async () => {
  const entry = { id: 'client', tokenSha256: pat(token) }
  assert.throws(() => new Clients([{ ...entry, scopes }], () => true))
  assert.throws(() => new Clients([{ ...entry, user: 'alice', scopes: ['*' as SandboxScope] }], () => true))
  const pair = await generateKeyPair('ES256')
  const clients = new Clients([{ id: 'client', subject: 'service', user: 'alice', scopes: [files] }],
    () => true, { issuer: 'idp', audience: 'agent', keys: async () => pair.publicKey })
  const jwt = async (scope: string) => 'Bearer ' + await new SignJWT({ scope })
    .setProtectedHeader({ alg: 'ES256' }).setIssuer('idp').setAudience('agent').setSubject('service')
    .setExpirationTime('1m').sign(pair.privateKey)
  await assert.rejects(clients.authenticate(await jwt(files), files), { status: 401 })
  await assert.rejects(clients.authenticate(await jwt('aresclaw.run'), files), { status: 403 })
  await assert.rejects(clients.authenticate(await jwt('aresclaw.run ' + exec), exec), { status: 403 })
  assert.equal(await clients.authenticate(await jwt('aresclaw.run ' + files), files), 'client:alice')
})

async function fixture(t: TestContext) {
  const clients = new Clients([
    { id: 'full', user: 'alice', scopes, tokenSha256: pat(token) },
    { id: 'command', user: 'alice', scopes: [exec], tokenSha256: pat(other) },
    { id: 'legacy', user: 'alice', tokenSha256: pat(legacy) },
  ], u => u === 'alice')
  const handle = { id: 'opaque', user: 'alice', provider: 'cubesandbox', workDir: '/workspace/project' }
  const options: Record<string, any>[] = []
  const store = new Map<string, Buffer>()
  const pending = Promise.withResolvers<void>()
  let state = 'sleeping'
  let pins = 0
  const pool = {
    getStatus(user: string) {
      assert.equal(user, 'alice')
      return { id: state === 'sleeping' ? null : handle.id, state, lastError: 'hidden' }
    },
    async use(user: string, action: (a: object) => Promise<unknown>, keepWarm: boolean) {
      assert.equal(user, 'alice')
      assert.equal(keepWarm, true)
      pins++
      state = 'running'
      try { return await action({ handle }) } finally { pins-- }
    },
    async controlSandbox(user: string, action: string, expected: string) {
      assert.equal(user, 'alice')
      if (expected !== handle.id || pins) throw new ApiError(409, 'busy')
      state = action === 'pause' ? 'paused' : 'sleeping'
    },
  }
  const box = { commands: {
    async run(command: string, opts: Record<string, any>) {
      options.push(opts)
      const chunks: Buffer[] = []
      return {
        sendStdin: async (chunk: Buffer) => { chunks.push(chunk) },
        async wait() {
          if (!opts.onStdout) {
            const { action, path } = JSON.parse(command)
            if (action === 'write') store.set(path, Buffer.concat(chunks))
            if (action === 'delete') store.delete(path)
            if (action === 'read' && !store.has(path)) throw new CommandExitError({ exitCode: 11, stdout: '', stderr: '' })
            return { stdout: action === 'list' ? JSON.stringify({ items: [...store.keys()] }) :
              action === 'read' ? store.get(path)!.toString('base64') : '' }
          }
          if (command === 'hold') await pending.promise
          await opts.onStdout('1000\n')
          await opts.onStderr('warning')
          if (command === 'fail') throw new CommandExitError({ exitCode: 7, stdout: '', stderr: '' })
          if (command === 'overflow') await opts.onStdout('x'.repeat(1024 * 1024))
          return { exitCode: 0 }
        },
        kill: async () => true,
      }
    },
  } } as unknown as Sandbox
  const api = new AgentApi(clients, {} as never, {} as never, { pool: pool as never, sandbox: () => box })
  const server = createServer((req, res) => {
    void api.serve(req, res, new URL(req.url!, 'http://localhost')).catch(err => {
      res.writeHead(500).end(String(err))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { pending.resolve(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const call = (path: string, method = 'GET', body?: unknown, key: string = token) =>
    fetch(origin + '/v1/agent/sandbox' + path, {
      method, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-user': 'bob' },
      body: Buffer.isBuffer(body) ? Buffer.from(body) : JSON.stringify(body),
    })
  return { origin, call, handle, store, options, box, finish: pending.resolve, pins: () => pins }
}

it('requires new permissions even for account-bound clients and never returns private handle fields', async t => {
  const { call, handle, options } = await fixture(t)
  for (const path of ['', '/files?path=a', '/commands', '/pause', '/destroy', '/wake']) {
    assert.equal((await call(path, 'POST', {}, legacy)).status, 403)
  }
  assert.equal((await call('/files?path=a', 'GET', undefined, other)).status, 403)
  assert.equal((await call('/ports/49983')).status, 404)
  const body = { sandbox_id: 'alice' }
  assert.deepEqual(await (await call('')).json(), { ...body, state: 'sleeping' })
  assert.deepEqual(await (await call('/wake', 'POST')).json(), { ...body, state: 'running' })
  assert.equal((await call('/destroy', 'POST', { sandboxId: handle.id })).status, 400)
  assert.equal((await call('/destroy', 'POST', { sandbox_id: 'wrong' })).status, 403)
  assert.equal((await call('/destroy', 'POST', {})).status, 400)
  assert.equal((await call('/wake', 'POST', { workspace_id: 'ws-b' })).status, 400)
  assert.equal((await call('/commands?workspace_id=ws-b', 'POST', { command: 'id' })).status, 400)
  assert.equal((await call('/files?path=a&sandbox_id=alice&sandbox_id=ws-b')).status, 400)
  assert.deepEqual(await (await call('/pause', 'POST', body)).json(), { ...body, state: 'paused' })
  assert.deepEqual(await (await call('/destroy', 'POST', body)).json(), { ...body, state: 'sleeping' })
  assert.equal((await call('/destroy', 'POST', body)).status, 409)
  handle.user = 'bob'
  assert.equal((await call('/commands', 'POST', { command: 'id' })).status, 403)
  assert.equal((await call('/commands', 'POST', { command: 'id', mode: 'background' })).status, 403)
  assert.deepEqual(options, [])
})

it('fixes guest identity, handles nonzero exit and sends separate stdout/stderr events before exit', async t => {
  const { call, options } = await fixture(t)
  const post = (body: object) => call('/commands', 'POST', body)
  for (const field of [{ timeoutMs: 0 }, { cwd: '/' }, { account: 'bob' }, { envs: {} }, { mode: 'tty' }])
    assert.equal((await post({ command: 'id', ...field })).status, 400)
  assert.deepEqual(await (await post({ command: 'fail', user: 'root' })).json(),
    { stdout: '1000\n', stderr: 'warning', exitCode: 7 })
  const response = await post({ command: 'id', mode: 'stream' })
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson')
  assert.deepEqual((await response.text()).trim().split('\n').map(line => JSON.parse(line)), [
    { type: 'stdout', data: '1000\n' }, { type: 'stderr', data: 'warning' }, { type: 'exit', exitCode: 0 },
  ])
  assert.equal((await post({ command: 'overflow' })).status, 413)
  for (const option of options) {
    assert.equal(option.user, 'user')
    assert.equal(option.cwd, '/workspace/project')
    assert.equal(option.retainOutput, false)
    assert.deepEqual(option.shell.slice(0, 4), ['/usr/bin/setpriv', '--no-new-privs', '/usr/bin/env', '-i'])
  }
})

it('pins background jobs and binds opaque results to the issuing client, even on a shared account', async t => {
  const { call, pins, finish } = await fixture(t)
  const res = await call('/commands', 'POST', { mode: 'background', command: 'hold' })
  assert.equal(res.status, 202)
  const job = await res.json()
  const path = '/commands/' + job.id
  assert.deepEqual(job, { id: job.id, state: 'running' })
  assert.equal(pins(), 1)
  assert.equal((await call(path, 'GET', undefined, other)).status, 404)
  assert.equal((await call('/pause', 'POST', { sandbox_id: 'alice' })).status, 409)
  finish()
  const result = await (await call(path)).json()
  assert.equal(result.state, 'succeeded')
  assert.equal(result.exitCode, 0)
  assert.equal(pins(), 0)
})

it('rejects invalid paths before waking, transmits binary content separately from argv and collects individual outputs', async t => {
  const { call, store, options, box, handle } = await fixture(t)
  const path = (name: string) => '/files?path=' + encodeURIComponent(name)
  for (const invalid of ['/etc/x', '\\tmp', '..', '../file', 'x/./y', 'a//b', 'a/', 'x\0y', 'a'.repeat(256)])
    assert.equal((await call(path(invalid))).status, 400)
  assert.equal(options.length, 0)
  const file = path('reports/季度 $(id).bin')
  const bytes = Buffer.alloc(300_000, 255)
  assert.equal((await call(file, 'PUT', bytes)).status, 200)
  assert.deepEqual(Buffer.from(await (await call(file)).arrayBuffer()), bytes)
  assert.deepEqual(await (await call('/files?list=1')).json(), { items: ['reports/季度 $(id).bin'] })
  assert.equal((await call(file, 'DELETE')).status, 200)
  assert.equal((await call(file)).status, 404)
  assert.ok(options.every(o => o.user === 'user' && !o.shell.join(' ').includes('$(id)')))
  const files = new Files({} as never)
  files.save = async (_owner, name, data) => ({ name, bytes: data.length, sha256: 'hash', id: 'opaque' })
  const runtime = { userSandbox: () => box } as never
  store.set('a', Buffer.alloc(3))
  const collect = (...names: string[]) => files.collect('full:alice', names, runtime, handle as never)
  assert.equal((await collect('a'))[0]?.bytes, 3)
  await assert.rejects(collect('missing'), { status: 422 })
  store.set('b', Buffer.alloc(MAX_FILE))
  await assert.rejects(collect('a', 'b'), { status: 413 })
})

it('kills the command handle on disconnect, without accepting a pid', async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers<{ exitCode: number }>()
  let killed = false
  const box = { commands: { run: async () => ({
    wait: () => pending.promise,
    kill: async () => { killed = true; pending.resolve({ exitCode: 137 }) },
  }) } } as unknown as Sandbox
  const result = userCommand(box, 'id', 1000, controller.signal)
  await Promise.resolve()
  controller.abort()
  await result
  assert.equal(killed, true)
})

it('Node SDK follows the deployed HTTP contract without exposing a guest id or URL', async t => {
  const { origin } = await fixture(t)
  assert.throws(() => new SandboxClient('http://example.com', token))
  const client = new SandboxClient(origin, token)
  const status = await client.wake()
  assert.equal(status.state, 'running')
  assert.deepEqual(await client.status(), status)
  const name = '你 好&.bin'
  await client.write(name, Buffer.from([1, 2, 255]))
  assert.deepEqual(await client.read(name), Buffer.from([1, 2, 255]))
  assert.equal((await client.list()).items.length, 1)
  await client.remove(name)
  assert.equal((await client.run('id')).exitCode, 0)
  const job = await client.start('id')
  assert.equal((await client.job(job.id)).state, 'succeeded')
  const events = []
  for await (const event of client.stream('id')) events.push(event)
  assert.equal(events.at(-1)?.type, 'exit')
  assert.equal((await client.control('pause', status.sandbox_id)).state, 'paused')
})
