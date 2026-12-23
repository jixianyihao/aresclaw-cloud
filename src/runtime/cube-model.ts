import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandHandle, Sandbox } from 'e2b'

interface Exchange {
  path: string
  headers: Record<string, string>
  chunks: Buffer[]
  size: number
  upstream?: AbortController
}

/** Carry Messages requests over the existing envd stream without granting the VM network egress. */
export async function startCubeModel(
  box: Sandbox, guestDir: string, providerUrl: string,
): Promise<{ baseUrl: string; close: () => void }> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(providerUrl)) throw Error('Invalid local model proxy')
  const ready = Promise.withResolvers<number>()
  const active = new Map<number, Exchange>()
  let proc: CommandHandle<undefined> | undefined
  let stopped = false
  let pending = ''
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
    if (proc) stopCommand(proc)
  }

  // One ordered stdin stream for all callers. Each response waits for its own write
  // before reading further, so a fast model cannot build an unbounded SSE queue.
  function send(id: number, job: Exchange, frame: object) {
    writes = writes.then(async () => {
      if (active.get(id) === job) await proc!.sendStdin(JSON.stringify({ id, ...frame }) + '\n')
    }).catch(close)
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
    if (Number.isInteger(frame.port) && frame.port > 0 && frame.port <= 65535) {
      ready.resolve(frame.port)
      return
    }
    // Treat stdout as untrusted. Only the fixed local Messages route can be reached.
    const { id, path, headers, data } = frame
    if (!Number.isSafeInteger(id) || id <= 0) return close()
    const job = active.get(id)
    if (path !== undefined) {
      if (job || active.size >= 8 || typeof path !== 'string' ||
          !/^\/p\/(deepseek|minimax-cn)\/v1\/messages(?:\?[\x21-\x22\x24-\x7e]*)?$/.test(path)) return close()
      const filtered: Record<string, string> = {}
      for (const [key, value] of Object.entries(headers)) {
        if (/^(x-api-key|authorization|content-type|accept|anthropic-version|anthropic-beta|x-deepseek-harness-[a-z-]+)$/.test(key)
            && typeof value === 'string') filtered[key] = value
      }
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
  proc = await box.commands.run(command, {
    user: 'user', cwd: '/workspace/project', stdin: true, background: true, timeoutMs: 0, retainOutput: false,
    onStdout(chunk) {
      try {
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!
        if (pending.length > 32768) return close()
        for (const line of lines) {
          if (stopped) return
          receive(line)
        }
      } catch { close() }
    },
  })
  void proc.wait().then(close, close)
  if (stopped) stopCommand(proc) // stdout can arrive before commands.run resolves.
  const timeout = setTimeout(close, 15000)
  try {
    const port = await ready.promise
    if (!port || stopped) throw Error('Cube model relay unavailable')
    return { baseUrl: `http://127.0.0.1:${port}`, close }
  } finally {
    clearTimeout(timeout)
  }
}
