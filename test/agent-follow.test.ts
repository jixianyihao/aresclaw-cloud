import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { followSession } from '../src/agent/follow.js'
import type { Active } from '../src/agent/native.js'

function fixture(t: TestContext) {
  const original = globalThis.WebSocket
  const sockets: Socket[] = []
  class Socket {
    onopen!: () => void
    onclose!: () => void
    onmessage!: (event: { data: string }) => void
    closed = false
    streamId = ''
    constructor(readonly url: URL, readonly options: { headers: Record<string, string> }) { sockets.push(this) }
    send(data: string) {
      const packet = JSON.parse(data)
      assert.equal(packet.endpoint, 'session/follow')
      assert.equal(packet.payload.args.request.address.sessionId, 'shared')
      assert.equal(packet.payload.args.request.assistantStream, true)
      this.streamId = packet.streamId
    }
    close() { this.closed = true }
    item(value: object, streamId = this.streamId) {
      this.onmessage({ data: JSON.stringify({ type: 'item', streamId, value }) })
    }
    snapshot(id = 'shared') { this.item({ type: 'snapshot', header: { id }, cursor: 5, records: [] }) }
    event(type: string, data: object) { this.item({ type: 'event', event: { type, data } }) }
    start(turn: number, rpcId: string, attemptId: string) {
      this.event('turn/start', { turn })
      this.event('user/message', { source: { kind: 'user', rpcId } })
      this.item({ type: 'assistant-stream', frame: { type: 'start', turn, attemptId } })
    }
    text(attemptId: string, text: string) {
      this.item({ type: 'assistant-stream', frame: { type: 'chunk', attemptId, chunk: { type: 'text-delta', text } } })
    }
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = original })
  return (id: string) => {
    const abort = new AbortController()
    const events: unknown[] = []
    const active = {
      handle: { provider: 'cubesandbox', cubeSandboxId: id, serviceToken: 'token-' + id, serviceUrl: 'https://cube.test' },
      dshCookie: 'dsh=' + id,
    } as Active
    const ready = followSession(active, 'shared', 'run-' + id, {
      signal: abort.signal, emit: (type, data) => events.push({ type, ...data }),
    })
    const ws = sockets.at(-1)!
    ws.onopen()
    assert.equal(ws.url.href, 'wss://cube.test/api/remote.mux')
    assert.equal(ws.options.headers['e2b-sandbox-id'], id)
    assert.equal(ws.options.headers['e2b-traffic-access-token'], 'token-' + id)
    assert.equal(ws.options.headers.cookie, 'dsh=' + id)
    return { ws, ready, abort, events }
  }
}

it('isolates simultaneous DSH turns, attempts and tool events in sandboxes sharing a session ID', async t => {
  const follow = fixture(t)
  const a = follow('a'), b = follow('b')
  a.ws.item({ type: 'snapshot', header: { id: 'wrong' } }, 'run-b')
  a.ws.snapshot()
  b.ws.snapshot()
  const [first, second] = await Promise.all([a.ready, b.ready])
  a.ws.start(1, 'web', 'old')
  a.ws.text('old', 'web-only')
  a.ws.event('turn/end', { turn: 1 })
  a.ws.start(2, 'run-a', 'current')
  b.ws.start(2, 'run-b', 'current')
  a.ws.text('old', 'stale')
  b.ws.text('current', '乙')
  a.ws.text('current', '甲')
  a.ws.event('tool/call', { turn: 2, name: 'bash', callId: 'c1' })
  a.ws.event('tool/result', { turn: 2, message: { toolCallId: 'c1' } })
  a.ws.event('turn/end', { turn: 2 })
  assert.equal(b.ws.closed, false)
  b.abort.abort()
  b.ws.text('current', 'late')
  await Promise.all([first!.drain(), second!.drain()])
  assert.ok(a.ws.closed && b.ws.closed)
  assert.deepEqual(a.events, [
    { type: 'text.delta', text: '甲' },
    { type: 'tool.started', name: 'bash', call_id: 'c1' },
    { type: 'tool.completed', call_id: 'c1' },
  ])
  assert.deepEqual(b.events, [{ type: 'text.delta', text: '乙' }])
})

it('rejects mismatched DSH snapshots and early socket closure before prompt dispatch', async t => {
  const follow = fixture(t)
  const a = follow('a'), b = follow('b')
  a.ws.snapshot('unrelated')
  b.ws.onclose()
  await Promise.all([assert.rejects(a.ready, /invalid-snapshot/), assert.rejects(b.ready, /subscription-closed/)])
  assert.ok(a.ws.closed && b.ws.closed)
})
