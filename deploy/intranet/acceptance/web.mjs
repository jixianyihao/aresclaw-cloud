import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

export const elapsed = start => Number(((performance.now() - start) / 1000).toFixed(3))
export const report = data => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }))

// Error bodies, addresses, nested exceptions and model output can contain user data.
export class CheckFailed extends Error {}
export function requireCheck(condition, code) {
  if (!condition) throw new CheckFailed(code)
}

export class Gateway {
  constructor(origin, cookie, account, provider, model) {
    this.origin = origin
    this.headers = { cookie, origin, 'content-type': 'application/json' }
    this.account = account
    this.model = model && { provider, model }
  }

  async api(path, data) {
    const res = await fetch(this.origin + path, {
      headers: this.headers, method: data ? 'POST' : 'GET', body: JSON.stringify(data),
      signal: AbortSignal.timeout(300_000), redirect: 'error',
    })
    if (!res.ok) {
      let code = ''
      try {
        const parsed = await res.json()
        if (parsed && typeof parsed.error === 'string') code = parsed.error
      } catch {}
      const err = new CheckFailed(path + ' HTTP ' + res.status + (code ? ' ' + code : ''))
      err.status = res.status
      err.code = code
      throw err
    }
    return res.json()
  }

  async ready() {
    const res = await fetch(this.origin + '/_ac/ready', {
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    })
    await res.body?.cancel()
    requireCheck(res.status === 200, 'gateway-not-ready')
  }

  async state() {
    const s = await this.api('/_ac/api/state')
    requireCheck(s.user === this.account, 'wrong-account')
    requireCheck(s.sandbox_id === this.account, 'wrong-default-sandbox')
    return { ...s.sandbox, sandbox_id: s.sandbox_id }
  }

  async wake() {
    const started = performance.now()
    const data = await this.api('/_ac/api/wake', {})
    requireCheck(data.state === 'running' && data.sandbox_id === this.account, 'wake-failed')
    report({ stage: 'wake', seconds: elapsed(started) })
    return data.sandbox_id
  }

  async openWorkspace() {
    const res = await fetch(this.origin + '/', {
      headers: { ...this.headers, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(300_000),
    })
    await res.body?.cancel()
    requireCheck(res.status === 200 && res.headers.get('content-type')?.startsWith('text/html'), 'workspace-not-restored')
    const state = await this.state()
    requireCheck(state.state === 'running', 'workspace-not-running')
    return state.sandbox_id
  }

  async rpc(method, request) {
    return this.rpcArgs(method, { request })
  }

  async rpcArgs(method, args) {
    const { result } = await this.api('/api/' + method, {
      type: 'client-request', rpcId: randomUUID(), method, payload: { args },
    })
    requireCheck(result?.ok, method + '-failed')
    return result.value
  }

  async create() {
    const { sessionId } = await this.rpc('session/create', {})
    requireCheck(sessionId, 'missing-session')
    if (this.model) await this.rpc('session/selectModel', { sessionId, ...this.model })
    return sessionId
  }

  async prompt(sessionId, text) {
    const requestId = randomUUID()
    const reply = await this.rpc('session/prompt', {
      sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }],
    })
    requireCheck(reply.accepted === true, 'prompt-rejected')
    return requestId
  }

  follow(sessionId, text) {
    const ws = new WebSocket(this.origin.replace(/^http/, 'ws') + '/api/remote.mux', {
      headers: { origin: this.origin, cookie: this.headers.cookie },
    })
    const streamId = randomUUID()
    const turn = Promise.withResolvers()
    const closed = Promise.withResolvers()
    const timer = setTimeout(() => turn.reject(new CheckFailed('turn-timeout')), 180_000)
    let sent, first, response = '', dispatch
    ws.onclose = ({ code }) => {
      closed.resolve({ code, time: performance.now() })
      turn.reject(new CheckFailed('early-websocket-close'))
    }
    ws.onerror = () => turn.reject(new CheckFailed('websocket-error'))
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId }, maxMessages: 10, activate: true, assistantStream: true,
      } } },
    }))
    ws.onmessage = message => {
      try {
        const packet = JSON.parse(message.data)
        if (packet.streamId && packet.streamId !== streamId) return
        const v = packet.value
        if (!sent && v?.type === 'snapshot') {
          sent = performance.now()
          dispatch = this.prompt(sessionId, text)
          dispatch.catch(turn.reject)
        }
        if (!sent) return
        const chunk = v?.frame?.chunk
        if (v?.type === 'assistant-stream' && v.frame?.type === 'chunk' && chunk?.type === 'text-delta' && chunk.text) {
          first ??= performance.now()
          response += chunk.text
        }
        if (v?.type === 'event' && v.event?.type === 'turn/end') {
          requireCheck(v.event.data.reason?.kind === 'completed' && first, 'missing-completed-delta')
          turn.resolve({ response, first, firstSeconds: Number(((first - sent) / 1000).toFixed(3)), seconds: elapsed(sent) })
        }
      } catch (error) { turn.reject(error) }
    }
    return {
      closed: closed.promise, close: () => ws.close(),
      done: turn.promise.finally(() => clearTimeout(timer)).then(async result => {
        await dispatch
        return result
      }),
    }
  }

  async chat(sessionId, text) {
    const stream = this.follow(sessionId, text)
    try { return await stream.done }
    finally { stream.close() }
  }
}

export async function continuity(web, rolling, currentInstance) {
  const id = await web.wake()
  const instance = await currentInstance?.()
  if (currentInstance) requireCheck(instance, 'missing-instance')
  const sessionId = await web.create()
  const marker = randomBytes(6).toString('hex').toUpperCase()
  const initial = web.follow(sessionId, '记住验证码 ' + marker + '，不要用工具，本轮只回复 OK。')
  let start
  try {
    const { firstSeconds, seconds } = await initial.done
    report({ stage: 'initial', firstSeconds, seconds })
    if (rolling) {
      report({ stage: 'await-operator-rollout', deadlineSeconds: 600 })
      const stop = new AbortController()
      try {
        const { code, time } = await Promise.race([
          initial.closed,
          sleep(600_000, null, { signal: stop.signal }).then(() => { throw new CheckFailed('no-websocket-close') }),
        ])
        report({ stage: 'disconnected', code })
        start = time
      } finally { stop.abort() }
    } else start = performance.now()
  } finally { initial.close() }
  // Retry only read-only readiness. Never replay prompts after ambiguous errors.
  for (;;) {
    try { await web.state(); break }
    catch (error) {
      if (elapsed(start) >= 120 || error.message === 'wrong-account') throw error
      await sleep(500)
    }
  }
  requireCheck(await web.wake() === id, 'sandbox-changed')
  const resume = elapsed(start)
  const { response, first, seconds, firstSeconds } = await web.chat(sessionId,
    '请仅回复本次会话第一条用户消息中的验证码，保持原样，不要调用工具。')
  const totalSeconds = elapsed(start)
  requireCheck(response.includes(marker), 'context-lost')
  requireCheck((await web.state()).sandbox_id === id, 'sandbox-changed')
  if (currentInstance) requireCheck(await currentInstance() === instance, 'instance-replaced')
  report({ stage: 'continuation', sameSandbox: true, sameInstance: currentInstance ? true : null, sameSession: true, resumeSeconds: resume,
    firstSeconds, seconds, totalFirstSeconds: Number(((first - start) / 1000).toFixed(3)), totalSeconds })
}

// A queued SDK run invokes session/wait. Here there is no follow socket, state request
// or client polling during the quiet window. Check actual event times, not just our timer.
export async function longTask(web, delay = sleep) {
  const id = await web.wake()
  const sessionId = await web.create()
  const marker = randomBytes(6).toString('hex')
  const requestId = await web.prompt(sessionId,
    '请执行一次 shell 工具命令 sleep 915 && printf ' + marker + '，超时设为 960 秒，等命令完成后仅回复输出。')
  const quiet = performance.now()
  report({ stage: 'no-client-traffic', seconds: 900 })
  await delay(900_000)
  const quietSeconds = elapsed(quiet)
  const status = await web.state()
  requireCheck(status.sandbox_id === id && status.state === 'running', 'sandbox-no-longer-running')
  // Observe liveness before the end of a turn can legitimately recycle the sandbox.
  let state = await web.rpc('session/state', { sessionId })
  requireCheck(state.running, 'not-running-after-quiet-window')
  while (state.running && elapsed(quiet) < 1020) {
    await delay(3000)
    state = await web.rpc('session/state', { sessionId })
  }
  requireCheck(!state.running, 'long-turn-not-finished')
  const { records } = await web.rpc('session/events', { address: { kind: 'session', sessionId }, maxMessages: 50 })
  const events = records.flatMap(r => r.event ? [r.event] : []).sort((a, b) => a.seq - b.seq)
  const match = events.find(e => e.type === 'user/message' && e.data.source?.rpcId === requestId)
  const end = events.find(e => e.type === 'turn/end' && e.seq > match?.seq)
  const reply = events.findLast(e => e.type === 'assistant/message' && e.seq > match?.seq && e.seq < end?.seq)
  const timestamp = event => event?.timestamp ?? event?.ts ?? event?.createdAt ?? event?.time
  const duration = (timestamp(end) - timestamp(match)) / 1000
  requireCheck(end?.data.reason?.kind === 'completed' && Number.isFinite(duration) && duration >= 900 &&
    reply?.data.message?.content?.some(c => c.type === 'text' && c.text.includes(marker)), 'missing-long-turn')
  report({ stage: 'long-turn', taskSeconds: duration, quietSeconds, needs: 'cube-renewal-and-ingress-logs' })
}
