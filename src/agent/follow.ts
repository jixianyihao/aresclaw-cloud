import { serviceHeaders } from '../proxy/sandbox-service.js'
import type { Active } from './native.js'
import { ApiError } from './tasks.js'

export type RunFeed = {
  signal: AbortSignal
  emit(type: string, data?: Record<string, unknown>): void
}

type Frame = {
  type: string
  header?: { id: string }
  event?: {
    type: string
    data: { turn?: number; source?: { rpcId?: string; kind?: string }; name?: string; callId?: string; message?: { toolCallId?: string } }
  }
  frame?: { type: string; turn?: number; attemptId: string; chunk?: { type: string; text?: string } }
}

// A follow subscription observes the whole DSH session, including prompts from the Web UI.
// Only the user/message carrying this run's requestId can start forwarding deltas.
function turnListener(runId: string, feed: RunFeed, stop: (error?: string) => void) {
  let turn: number | undefined
  let ours = false
  let other = false
  let attempt: string | undefined
  return ({ event, frame }: Frame) => {
    if (event?.type === 'turn/start') {
      turn = event.data.turn
      ours = other = false
      attempt = undefined
    }
    if (turn === undefined) return
    if (event?.type === 'user/message') {
      const source = event.data.source
      if (source?.rpcId === runId) ours = true
      else if (source?.kind === 'user' || source?.kind === 'schedule' || source?.kind === 'retry') other = true
      if (ours && other) stop('overlapping-input')
      return
    }
    if (!ours) return
    if (frame?.type === 'start') {
      attempt = frame.turn === turn ? frame.attemptId : undefined
    } else if (frame && attempt && frame.attemptId === attempt) {
      if (frame.type === 'end') attempt = undefined
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && frame.chunk.text) {
        feed.emit('text.delta', { text: frame.chunk.text })
      }
    }
    if (!event || event.data.turn !== turn) return
    if (event.type === 'tool/call') feed.emit('tool.started', { name: event.data.name, call_id: event.data.callId })
    if (event.type === 'tool/result') feed.emit('tool.completed', { call_id: event.data.message?.toolCallId })
    if (event.type === 'turn/end') stop()
  }
}

export async function followSession(active: Active, sessionId: string, runId: string, feed: RunFeed) {
  if (feed.signal.aborted) return
  const url = new URL(active.handle.serviceUrl.replace(/\/$/, '') + '/api/remote.mux')
  const headers = { ...serviceHeaders(active.handle), cookie: active.dshCookie }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const NodeSocket = globalThis.WebSocket as typeof import('undici-types').WebSocket
  const ws = new NodeSocket(url, { headers })
  const ready = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  let subscribed = false
  let closed = false
  const timeout = setTimeout(() => stop('subscription-timeout'), 12_000)
  const close = () => stop()
  function stop(error?: string) {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    feed.signal.removeEventListener('abort', close)
    if (!subscribed && error) ready.reject(new ApiError(502, error))
    else if (error) feed.emit('stream.interrupted', { error })
    ready.resolve()
    done.resolve()
    ws.close()
  }
  const receive = turnListener(runId, feed, stop)
  feed.signal.addEventListener('abort', close, { once: true })
  ws.onerror = ws.onclose = () => stop('subscription-closed')
  ws.onopen = () => ws.send(JSON.stringify({
    type: 'open', streamId: runId, endpoint: 'session/follow',
    payload: { args: { request: {
      address: { kind: 'session', sessionId }, maxMessages: 1, activate: true, assistantStream: true,
    } } },
  }))
  ws.onmessage = ({ data }) => {
    if (closed) return
    try {
      const packet = JSON.parse(String(data)) as { type: string; streamId: string; value?: Frame }
      if (packet.streamId !== runId) return
      if (packet.type === 'error' || packet.type === 'end') return stop('subscription-closed')
      if (packet.type !== 'item' || !packet.value) return
      if (!subscribed) {
        if (packet.value.type !== 'snapshot' || packet.value.header?.id !== sessionId) return stop('invalid-snapshot')
        subscribed = true
        clearTimeout(timeout)
        ready.resolve()
      } else receive(packet.value)
    } catch { stop('invalid-stream-frame') }
  }
  await ready.promise
  return {
    close,
    async drain() {
      // The HTTP wait can arrive before the final frames on the other connection.
      const timer = setTimeout(() => stop('missing-turn-end'), 1500)
      await done.promise
      clearTimeout(timer)
    },
  }
}
