import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { it } from 'node:test'
import { runInNewContext } from 'node:vm'

it('keeps the original sandbox when a DSH tab returns to the portal or signs in again', async () => {
  const script = await readFile(new URL('../public/activity.mjs', import.meta.url), 'utf8')
  async function check(status: number, state = 'running', sandboxId = 'ws-old') {
    const location = { href: '' }
    const urls: string[] = []
    let tick!: () => Promise<void>
    runInNewContext(script, {
      window: { __ARES_SANDBOX_ID: sandboxId, addEventListener() {} },
      document: { body: null }, location, AbortSignal,
      setTimeout(fn: typeof tick) { tick = fn },
      async fetch(url: string) {
        urls.push(url)
        if (url.includes('/reconnect') || state === 'expired') return new Response(null, { status })
        return Response.json({ reconnect: state === 'running', sandbox: { state } })
      },
    })
    for (let i = 0; i < 4 && !location.href; i++) await tick()
    for (const url of urls) assert.equal(new URL(url, 'https://portal.test').searchParams.get('sandbox_id'), sandboxId || null)
    return location.href
  }
  assert.equal(await check(409), '/_ac/?sandbox_id=ws-old')
  assert.equal(await check(503), '/_ac/?sandbox_id=ws-old')
  assert.equal(await check(200, 'paused'), '/_ac/?sandbox_id=ws-old')
  assert.equal(await check(200, 'sleeping', 'sb-new'), '/_ac/?sandbox_id=sb-new')
  assert.equal(await check(401, 'expired'), '/_ac/login?sandbox_id=ws-old')
  assert.equal(await check(401), '/_ac/login?sandbox_id=ws-old')
  assert.equal(await check(409, 'running', ''), '/_ac/')
})

it('labels the measured interval as overlay load and separates time before sending', async () => {
  const script = await readFile(new URL('../public/activity.mjs', import.meta.url), 'utf8')
  class Element {
    style = {}
    children: Element[] = []
    textContent = ''
    id = ''
    parentElement?: Element
    append(...nodes: Element[]) {
      for (const node of nodes) node.parentElement = this
      this.children.push(...nodes)
    }
    replaceChildren() { this.children = [] }
    click?: () => Promise<void>
    addEventListener(type: string, fn: () => Promise<void>) { if (type === 'click') this.click = fn }
    setAttribute() {}
  }
  const body = new Element()
  const window = new EventTarget()
  const posts: string[] = []
  const confirmations: string[] = []
  Object.assign(window, { confirm(text: string) { confirmations.push(text); return false } })
  let check!: () => Promise<void>
  let supportsSandboxCreation = false
  let policyUnavailable = false
  runInNewContext(script, {
    window, location: { hash: '' }, document: { body, createElement: () => new Element(), getElementById() {} },
    sessionStorage: { getItem: () => JSON.stringify({ phase: '启动', start: 1000, elapsed: 1500 }), removeItem() {} },
    performance: { timeOrigin: 2600, now: () => 400 }, clearInterval() {}, AbortSignal,
    setTimeout(fn: typeof check) { check = fn },
    fetch: async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST') posts.push(url)
      if (url.endsWith('/sync')) return Response.json({ revision: 7, includesFiles: true, includesSessions: false, skippedLargeFiles: 2 })
      if (policyUnavailable && url.endsWith('/policy')) return new Response(null, { status: 503 })
      return Response.json({ supportsSandboxCreation, ephemeral: true, backupEnabled: false })
    },
  })
  await body.children[0]!.children.find(el => el.textContent === '休眠')!.click!()
  assert.deepEqual(posts, [])
  assert.match(confirmations[0]!, /文件/)
  policyUnavailable = true
  await body.children[0]!.children.find(el => el.textContent === '保存')!.click!()
  assert.deepEqual(posts, ['/_ac/api/sync'])
  assert.match(body.children[0]!.children[0]!.textContent, /未保存会话.*2 个超大文件未包含/)
  const link = body.children[0]!.children.find(el => el.textContent.includes('新建沙盒'))! as Element & { hidden: boolean }
  assert.equal(link.hidden, true)
  for (supportsSandboxCreation of [false, true, false]) {
    await check()
    assert.equal(link.hidden, !supportsSandboxCreation)
  }
  window.dispatchEvent(new CustomEvent('ac:timing', { detail: { start: 5000, end: 6000, status: '未完成' } }))
  const panel = body.children[0]!.children.find(el => el.id === 'ac-timing')!
  const values = new Map(panel.children.map(row => [row.textContent, row.children[0]!.textContent]))
  assert.equal(values.get('沙盒启动'), '1.500 秒')
  assert.equal(values.get('启动结束到浮层加载'), '0.500 秒')
  assert.equal(values.get('浮层加载到发送'), '2.000 秒')
  assert.equal(values.get('启动到发送（含输入）'), '4.000 秒')
})

it('ends interrupted and removed prompts without stopping an unrelated or replacement request', async () => {
  const script = await readFile(new URL('../public/http-compat.js', import.meta.url), 'utf8')
  const statuses: string[] = []
  const timers = new Set<() => void>()
  class Socket extends EventTarget {
    url = 'wss://portal.test/api/remote.mux'
    packet(type: string, streamId = 'a', event?: object) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, streamId, value: event && { event } }) }))
    }
  }
  let pending: Promise<Response> | undefined
  const window = {
    WebSocket: Socket,
    async fetch(_url: string, _init: object) { return pending ?? Response.json({ result: { ok: true, value: { accepted: true } } }) },
    dispatchEvent(event: CustomEvent) { if (event.detail.status) statuses.push(event.detail.status) },
  }
  runInNewContext(script, {
    window, CustomEvent, performance, setTimeout(fn: () => void) { timers.add(fn); return fn },
    clearTimeout(fn: () => void) { timers.delete(fn) },
  })
  const socket = new window.WebSocket()
  const send = async (requestId: string, change?: object) => {
    const request = { sessionId: 's', ...(change ?? { requestId }) }
    await window.fetch('/api/session/' + (change ? 'updateQueue' : 'prompt'), {
      body: JSON.stringify({ payload: { args: { request } } }),
    })
    await new Promise(resolve => setImmediate(resolve))
  }
  for (const queued of [true, false]) {
    const response = Promise.withResolvers<Response>()
    pending = response.promise
    const sent = send('accepted')
    const source = { rpcId: 'accepted' }
    const message = { type: 'user/message', data: { source } }
    socket.packet('item', 'a', queued ? { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'item', source }] } } : message)
    if (queued) {
      response.reject(Error('lost response'))
      await assert.rejects(sent, /lost response/)
    } else {
      response.resolve(new Response(null, { status: 502 }))
      await sent
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(statuses, [])
    if (queued) socket.packet('item', 'a', message)
    socket.packet('item', 'a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(statuses.pop(), '已完成')
  }
  pending = Promise.resolve(new Response(null, { status: 502 }))
  await send('late-confirmation')
  assert.equal(statuses.pop(), '发送结果待确认')
  socket.packet('item', 'a', { type: 'user/message', data: { source: { rpcId: 'late-confirmation' } } })
  socket.packet('item', 'a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(statuses.pop(), '已完成')
  pending = Promise.resolve(Response.json({ error: 'sandbox-sleeping' }, { status: 503 }))
  await send('gateway-503')
  assert.equal(statuses.pop(), '发送失败')
  assert.equal(timers.size, 0)
  pending = Promise.resolve(Response.json({ result: { ok: true, value: { accepted: false } } }))
  await send('not-accepted')
  assert.equal(statuses.pop(), '发送失败')
  assert.equal(timers.size, 0)
  pending = undefined
  for (const type of ['error', 'end']) {
    await send(type)
    socket.packet('item', 'a', { type: 'user/message', data: { source: { rpcId: type } } })
    socket.packet(type, 'other')
    assert.equal(statuses.length, 0)
    socket.packet(type)
    assert.equal(statuses.pop(), '连接中断')
  }
  await send('queue')
  socket.packet('item', 'a', { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'item', source: { rpcId: 'queue' } }] } })
  socket.packet('item', 'a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await send('', { itemId: 'item', action: { kind: 'edit' } })
  await send('', { itemId: 'other', action: { kind: 'remove' } })
  assert.equal(statuses.length, 0)
  await send('', { itemId: 'item', action: { kind: 'remove' } })
  assert.equal(statuses.pop(), '已取消')
  await send('old')
  const [stale] = timers
  await send('new')
  stale!()
  socket.dispatchEvent(new Event('close'))
  assert.equal(statuses.length, 0)
  assert.equal(timers.size, 1)
  for (const expire of timers) expire()
  assert.equal(statuses.pop(), '计时中断')
  assert.equal(timers.size, 0)
})

it('times the matching DSH request only, through the last answer, without changing the request', async () => {
  const script = await readFile(new URL('../public/http-compat.js', import.meta.url), 'utf8')
  const times: Record<string, number | string>[] = []
  let clock = 0
  class Socket extends EventTarget {
    url = 'wss://portal.test/w/ws-1/api/remote.mux'
    item(value: object, streamId = 'ours') {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'item', streamId, value }) }))
    }
  }
  const body = JSON.stringify({ payload: { args: { request: { requestId: 'r1', content: ['private'] } } } })
  const reply = Response.json({ result: { ok: true, value: { accepted: true } } })
  let calls = 0
  const window = {
    WebSocket: Socket,
    async fetch(_url: string, init: RequestInit) {
      assert.equal(init.body, body)
      calls++
      return reply
    },
    dispatchEvent(event: CustomEvent) { times.push(event.detail) },
  }
  runInNewContext(script, { window, CustomEvent, setTimeout, clearTimeout, performance: { timeOrigin: 1000, now: () => clock } })
  const socket = new window.WebSocket()
  assert.equal(await window.fetch('api/session/prompt', { method: 'POST', body }), reply)
  const user = (rpcId: string) => ({ event: { type: 'user/message', data: { source: { rpcId } } } })
  const text = (attemptId: string) => ({ frame: { type: 'chunk', attemptId, chunk: { type: 'text-delta', text: 'private' } } })
  const answer = { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'private' }] } } } }
  socket.item(user('other'))
  socket.item(text('old'))
  socket.item(user('r1'))
  socket.item({ frame: { type: 'start', attemptId: 'a' } })
  socket.item(text('a'), 'other')
  socket.item(text('old'))
  clock = 100
  socket.item(text('a'))
  socket.item(answer)
  clock = 200
  socket.item(text('a'))
  socket.item(answer)
  clock = 210
  socket.item({ event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
  assert.equal(calls, 1)
  assert.deepEqual(structuredClone(times), [
    { start: 1000 }, { start: 1000, first: 1100 },
    { start: 1000, first: 1100, answer: 1200, end: 1210, status: '已完成' },
  ])
})
