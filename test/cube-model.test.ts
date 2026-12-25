import { it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import type { Sandbox } from 'e2b'
import { ModelProxy } from '../src/proxy/model-proxy.js'
import { TaskBusy } from '../src/agent/native.js'
import { startCubeModel } from '../src/runtime/cube-model.js'

type Listener = { onStdout: (text: string) => void }

function stream({ onStdout }: Listener) {
  const exited = Promise.withResolvers<void>()
  return {
    pid: 421, exited, onStdout, disconnects: 0, closes: 0,
    writes: [] as { status?: number; id: number; data?: string; end?: boolean }[],
    wait: () => exited.promise,
    async sendStdin(line: string) { this.writes.push(JSON.parse(line)) },
    async disconnect() { this.disconnects++ },
    async closeStdin() { this.closes++ },
  }
}

async function fixture() {
  const streams: ReturnType<typeof stream>[] = []
  const commands = {
    async run(_cmd: string, opts: Listener) {
      opts.onStdout('{"port":17890}\n')
      const original = stream(opts)
      streams.push(original)
      return original
    },
    async connect(pid: number, opts: Listener) {
      assert.equal(pid, 421)
      const resumed = stream(opts)
      streams.push(resumed)
      return resumed
    },
  }
  const model = await startCubeModel({ commands } as unknown as Sandbox, 'guest', 'http://127.0.0.1:1')
  return { model, commands, streams, original: streams[0]! }
}

const start = '{"id":1,"path":"/p/minimax-cn/v1/messages","headers":{}}\n'

it('keeps the original guest listener and forwards on the reconnected envd stream', async (t) => {
  const { model, original, streams } = await fixture()
  t.after(model.close)
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('continued'))
  await Promise.all([model.detach(), model.detach()])
  assert.equal(original.disconnects, 1)
  assert.equal(original.closes, 0)
  await Promise.all([model.reconnect(), model.reconnect()])
  assert.equal(streams.length, 2)
  assert.equal(model.baseUrl, 'http://127.0.0.1:17890')
  const resumed = streams[1]!
  original.exited.reject(Error('old stream disconnected'))
  original.onStdout('invalid stale stdout\n')
  await setImmediate()
  resumed.onStdout(start + '{"id":1,"end":true}\n')
  await setImmediate()
  assert.equal(upstream.mock.callCount(), 1)
  assert.deepEqual(original.writes, [])
  assert.equal(resumed.writes[0]?.status, 200)
  assert.equal(Buffer.from(resumed.writes[1]!.data!, 'base64').toString(), 'continued')
  assert.deepEqual(resumed.writes.at(-1), { id: 1, end: true })
  assert.equal(resumed.closes, 0)
  await model.detach()
  await model.reconnect()
  const current = streams[2]!
  current.onStdout(start + '{"id":1,"end":true}\n')
  current.onStdout(start.replace('"id":1', '"id":2') + '{"id":2,"end":true}\n')
  await setImmediate()
  assert.equal(upstream.mock.callCount(), 2)
  assert.ok(current.writes.length > 0 && current.writes.every((w) => w.id === 2))
  model.close()
  assert.equal(current.closes, 1)
})

it('refuses to detach mid-frame or during a request and permits retry after cancellation', async (t) => {
  const { model, original } = await fixture()
  t.after(model.close)
  original.onStdout(start.slice(0, 5))
  await assert.rejects(model.detach(), TaskBusy)
  original.onStdout(start.slice(5))
  await assert.rejects(model.detach(), TaskBusy)
  assert.equal(original.disconnects, 0)
  original.onStdout('{"id":1,"cancel":true}\n')
  await model.detach()
  assert.equal(original.disconnects, 1)
})

it('allows a transient envd connection failure to be retried and respects close during reconnect', async () => {
  const { model, commands, streams } = await fixture()
  const connect = commands.connect
  await model.detach()
  commands.connect = async () => { throw Error('not ready') }
  await assert.rejects(model.reconnect(), /not ready/)
  commands.connect = connect
  await model.reconnect()
  await model.detach()
  commands.connect = async (pid, opts) => {
    model.close()
    return connect(pid, opts)
  }
  await assert.rejects(model.reconnect(), /unavailable/)
  assert.equal(streams.at(-1)?.disconnects, 1)
  await assert.rejects(model.reconnect(), /closed/)
})

it('recovers a relay after a process handoff without replaying historical Messages requests', async t => {
  const { model, original } = await fixture()
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('continued'))
  model.release()
  assert.equal(original.closes, 0)
  assert.equal(original.disconnects, 1)
  const commands = {
    async connect(pid: number, opts: Listener) {
      assert.equal(pid, original.pid)
      opts.onStdout(start + '{"id":1,"end":true}\n')
      const current = stream(opts)
      current.sendStdin = async line => {
        const { sync } = JSON.parse(line)
        if (sync) opts.onStdout(JSON.stringify({ sync, lastId: 1, port: 17890 }) + '\n')
      }
      return current
    },
  }
  const resumed = await startCubeModel({ commands } as unknown as Sandbox, 'guest', 'http://127.0.0.1:1', model.binding)
  t.after(resumed.release)
  assert.deepEqual(resumed.binding, model.binding)
  assert.equal(upstream.mock.callCount(), 0)
  const proxy = () => new ModelProxy({ providers: {} })
  const key = proxy().issueToken('u', 'vm1', 'secret')
  assert.equal(proxy().issueToken('u', 'vm1', 'secret'), key)
  assert.notEqual(proxy().issueToken('u', 'vm2', 'secret'), key)
  assert.notEqual(proxy().issueToken('v', 'vm1', 'secret'), key)
})
