// Plain-HTTP LAN compatibility: browsers hide crypto.randomUUID outside Secure Contexts,
// while crypto.getRandomValues remains available.
if (
  typeof crypto !== 'undefined' &&
  typeof crypto.randomUUID !== 'function' &&
  typeof crypto.getRandomValues === 'function'
) {
  crypto.randomUUID = function randomUUID() {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return (
      hex.slice(0, 8) +
      '-' +
      hex.slice(8, 12) +
      '-' +
      hex.slice(12, 16) +
      '-' +
      hex.slice(16, 20) +
      '-' +
      hex.slice(20)
    )
  }
}

// Runs in <head> before DSH opens its multiplexed socket. Observe the existing
// prompt and stream without submitting requests or retaining message content.
;(() => {
  if (!window.WebSocket || !window.fetch) return
  const now = () => performance.timeOrigin + performance.now()
  const publish = (timing) => window.dispatchEvent(new CustomEvent('ac:timing', { detail: { ...timing } }))
  let current

  function finish(status) {
    clearTimeout(current.timer)
    const time = current.time
    current = undefined
    publish({ ...time, status, end: now() })
  }

  // A local unsubscribe or removal in another tab can leave no terminal frame.
  function boundObservation(call, ms) {
    clearTimeout(call.timer)
    call.timer = setTimeout(() => { if (current === call) finish('计时中断') }, ms)
  }

  const send = window.fetch
  window.fetch = function (url, init) {
    const endpoint = typeof init?.body === 'string' && /(?:^|\/)api\/session\/(prompt|updateQueue)(?:\?|$)/.exec(String(url))
    if (!endpoint) return send.apply(this, arguments)
    let request
    try { request = JSON.parse(init.body).payload.args.request } catch { /* unrelated request */ }
    const response = send.apply(this, arguments)
    if (endpoint[1] === 'updateQueue') {
      const call = current
      if (call?.itemId && !call.started && request?.action?.kind === 'remove' &&
          request.sessionId === call.sessionId && request.itemId === call.itemId) {
        response.then(async res => {
          const result = res.ok && (await res.clone().json()).result
          if (call === current && !call.started && result?.ok && result.value?.accepted) finish('已取消')
        }).catch(() => { /* An unconfirmed removal may still run. */ })
      }
      return response
    }
    if (!request?.requestId) return response
    clearTimeout(current?.timer)
    const call = { requestId: request.requestId, sessionId: request.sessionId, time: { start: now() } }
    current = call
    boundObservation(call, 5 * 60_000)
    publish(call.time)
    // A matching queue or message event already confirms acceptance.
    const unconfirmed = () => call === current && !call.socket
    const uncertain = () => {
      if (!unconfirmed()) return
      call.uncertain = true
      publish({ ...call.time, status: '发送结果待确认' })
    }
    response.then(async res => {
      if (!unconfirmed()) return
      if ([400, 401, 403, 404, 413, 422, 429].includes(res.status)) return finish('发送失败')
      const body = await res.clone().json().catch(() => null)
      if (!unconfirmed()) return
      // Gateway pre-forward rejections (e.g. sandbox-sleeping, oauth-refresh-busy) return JSON { error }.
      if (res.status === 503 && typeof body?.error === 'string') return finish('发送失败')
      const result = res.ok && body?.result
      if (result?.ok === false || result?.value?.accepted === false) return finish('发送失败')
      if (!result?.value?.accepted) uncertain()
    }).catch(uncertain)
    return response
  }

  function observe(socket, data) {
    if (!current || typeof data !== 'string') return
    let packet
    try { packet = JSON.parse(data) } catch { return }
    const streamId = packet?.streamId
    const matches = current.socket === socket && current.stream === streamId
    if (matches && (packet.type === 'error' || packet.type === 'end')) return finish('连接中断')
    if (packet?.type !== 'item' || !packet.value) return
    const { event, frame } = packet.value
    if (!current.started && event?.type === 'agent/inbox/spliced') {
      const item = event.data?.inserted?.find(entry => entry.source?.rpcId === current.requestId)
      if (item) Object.assign(current, { socket, stream: streamId, itemId: item.id })
    }
    // The previous turn can finish while this request is still queued.
    if (!current.started && event?.type === 'user/message' && event.data?.source?.rpcId === current.requestId) {
      Object.assign(current, { socket, stream: streamId, started: true })
      boundObservation(current, 30 * 60_000)
    }
    if (current.uncertain && current.socket) {
      current.uncertain = false
      publish(current.time)
    }
    if (!current.started || current.socket !== socket || current.stream !== streamId) return
    if (frame?.type === 'start') current.attempt = frame.attemptId
    if (!current.time.first && frame?.type === 'chunk' && frame.attemptId === current.attempt &&
      frame.chunk?.type === 'text-delta' && frame.chunk.text?.trim()) {
      current.time.first = now()
      publish(current.time)
    }
    if (event?.type === 'assistant/message' && event.data?.message?.content?.some(c => c.type === 'text' && c.text?.trim())) {
      current.time.answer = now()
    }
    if (event?.type === 'turn/end') {
      finish(event.data?.reason?.kind === 'completed' ? '已完成' : '未完成')
    }
  }

  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args, ctor) {
      const socket = Reflect.construct(target, args, ctor)
      if (/\/api\/remote\.mux(?:\?|$)/.test(socket.url)) {
        socket.addEventListener('message', ({ data }) => observe(socket, data))
        socket.addEventListener('close', () => { if (current?.socket === socket) finish('连接中断') })
      }
      return socket
    },
  })
})()
