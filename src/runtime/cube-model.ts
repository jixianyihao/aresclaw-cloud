import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandHandle, Sandbox } from 'e2b'
import { TaskBusy } from '../agent/native.js'

interface Exchange {
  path: string
  headers: Record<string, string>
  chunks: Buffer[]
  size: number
  upstream?: AbortController
}

/** Carry Messages requests over the existing envd stream without granting the VM network egress. */
export async function startCubeModel(
  box: Sandbox, guestDir: string, providerUrl: string, saved?: { pid: number; port: number },
) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(providerUrl)) throw Error('Invalid local model proxy')
  const ready = Promise.withResolvers<number>()
  const active = new Map<number, Exchange>()
  let proc: CommandHandle<undefined> | undefined
  let stopped = false
  let pending = ''
  let lastRequestId = 0
  let sync = saved ? randomUUID() : undefined
  let writes = Promise.resolve()

  function stopCommand(command: CommandHandle<undefined>) {
    if (command.exitCode === undefined) void command.closeStdin().catch(() => command.kill()).catch(() => {})
  }

  function close() {
    if (stopped) return
    stopped = true
    ready.resolve(0)
    for (const job of active.values()) job.upstream?.abort()
    active.clear()
    if (proc && !sync) stopCommand(proc)
    else if (proc) void proc.disconnect().catch(() => {})
  }

  // Leave the loopback listener alive when handing ownership to another gateway.
  function release() {
    const previous = proc
    proc = undefined
    close()
    if (previous) void previous.disconnect().catch(() => {})
  }

  // One ordered stdin stream for all callers. Each response waits for its own write
  // before reading further, so a fast model cannot build an unbounded SSE queue.
  function send(id: number, job: Exchange, frame: object) {
    const stream = proc
    writes = writes.then(async () => {
      if (stream && active.get(id) === job) await stream.sendStdin(JSON.stringify({ id, ...frame }) + '\n')
    }).catch(() => { if (proc === stream) close() })
    return writes
  }

  async function forward(id: number, job: Exchange) {
    const controller = job.upstream = new AbortController()
    try {
      const body = Buffer.concat(job.chunks, job.size)
      job.chunks = []
      const response = await fetch(providerUrl + job.path, {
        method: 'POST', headers: job.headers, body, redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
      })
      const headers = Object.fromEntries([...response.headers].filter(([key]) =>
        /^(content-type|cache-control|retry-after|x-request-id|request-id)$/.test(key)))
      await send(id, job, { status: response.status, headers })
      if (response.body) {
        for await (const chunk of response.body) {
          for (let i = 0; i < chunk.length; i += 12288) {
            await send(id, job, { data: Buffer.from(chunk.subarray(i, i + 12288)).toString('base64') })
          }
        }
      }
      await send(id, job, { end: true })
    } catch {
      await send(id, job, { error: true })
    } finally {
      if (active.get(id) === job) active.delete(id)
    }
  }

  function receive(line: string) {
    if (line.length > 32768) return close()
    const frame = JSON.parse(line)
    if (sync) {
      if (frame.sync !== sync) return
      if (frame.port !== saved?.port || !Number.isSafeInteger(frame.lastId) || frame.lastId < 0) return close()
      lastRequestId = frame.lastId
      sync = undefined
    }
    if (Number.isInteger(frame.port) && frame.port > 0 && frame.port <= 65535) {
      ready.resolve(frame.port)
      return
    }
    // Treat stdout as untrusted. Only the fixed local Messages route can be reached.
    const { id, path, headers, data } = frame
    if (!Number.isSafeInteger(id) || id <= 0) return close()
    const job = active.get(id)
    if (path !== undefined) {
      // The same guest PID emits monotonically increasing IDs. Never replay a completed model call.
      if (!job && id <= lastRequestId) return
      if (job || active.size >= 8 || typeof path !== 'string' ||
          !/^\/p\/(deepseek|minimax-cn)\/v1\/messages(?:\?[\x21-\x22\x24-\x7e]*)?$/.test(path)) return close()
      const filtered: Record<string, string> = {}
      for (const [key, value] of Object.entries(headers)) {
        if (/^(x-api-key|authorization|content-type|accept|anthropic-version|anthropic-beta|x-deepseek-harness-[a-z-]+)$/.test(key)
            && typeof value === 'string') filtered[key] = value
      }
      lastRequestId = id
      active.set(id, { path, headers: filtered, chunks: [], size: 0 })
    } else if (job && frame.cancel) {
      active.delete(id)
      job.upstream?.abort()
    } else if (job && !job.upstream) {
      if (frame.end) return void forward(id, job)
      if (typeof data !== 'string' || data.length === 0) return close()
      const chunk = Buffer.from(data, 'base64')
      job.size += chunk.length
      if (!chunk.length || job.size > 16 * 1024 * 1024 || job.chunks.length >= 8192) return close()
      job.chunks.push(chunk)
    }
  }

  const source = readFileSync(join(guestDir, 'cube-model.mjs')).toString('base64')
  // Use -e so the program doesn't consume the stdin channel reserved for responses.
  const command = `exec /usr/bin/setpriv --no-new-privs /usr/bin/env -i /opt/node/bin/node --input-type=module -e 'import "data:text/javascript;base64,${source}"'`
  async function attach(pid?: number) {
    // envd can emit before run/connect resolves. Only the current stream owns the parser and stdin.
    let stream: CommandHandle<undefined> | undefined
    let early = ''
    function onStdout(chunk: string) {
      if (stopped) return
      if (!stream) {
        early += chunk
        if (early.length > 65536) close()
        return
      }
      if (proc !== stream) return
      try {
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!
        if (pending.length > 32768) return close()
        for (const line of lines) {
          if (stopped) return
          receive(line)
        }
      } catch { close() }
    }
    const opts = { timeoutMs: 0, retainOutput: false, onStdout } as const
    stream = pid === undefined
      ? await box.commands.run(command, {
        ...opts, user: 'user', cwd: '/workspace/project', stdin: true, background: true,
      })
      : await box.commands.connect(pid, { ...opts, requestTimeoutMs: 5000 })
    if (stopped || (pid !== undefined && stream.pid !== pid)) {
      await stream.disconnect()
      throw Error('Cube model relay unavailable')
    }
    proc = stream
    const ended = () => { if (proc === stream) close() }
    void stream.wait().then(ended, ended)
    if (early) onStdout(early)
    return stream.pid
  }

  const pid = await attach(saved?.pid)
  // Serialize duplicate pause/connect requests. Failed connects leave the original PID retryable.
  let transition = Promise.resolve()
  function serialize(fn: () => Promise<void>) {
    const next = transition.then(async () => {
      if (stopped) throw Error('Cube model relay closed')
      await fn()
    })
    transition = next.catch(() => {})
    return next
  }
  function detach() {
    return serialize(async () => {
      if (!proc) return
      if (active.size || pending) throw new TaskBusy()
      const previous = proc
      // Invalidate before disconnect: its wait() may reject while the guest process is still alive.
      proc = undefined
      await previous.disconnect()
    })
  }
  function reconnect() {
    return serialize(async () => {
      if (!proc) await attach(pid)
      if (stopped) throw Error('Cube model relay unavailable')
    })
  }
  const timeout = setTimeout(close, 15000)
  try {
    if (sync) await proc!.sendStdin(JSON.stringify({ sync }) + '\n')
    const port = await ready.promise
    if (!port || stopped) throw Error('Cube model relay unavailable')
    return { baseUrl: `http://127.0.0.1:${port}`, binding: { pid, port }, close, release, detach, reconnect }
  } catch (err) {
    release()
    throw err
  } finally {
    clearTimeout(timeout)
  }
}
