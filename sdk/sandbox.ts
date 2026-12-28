/** Node 24 client for the caller's own CubeSandbox. Credentials are server-side only. */
type Status = { sandbox_id: string; state: string }
type Result = { exitCode: number; stdout: string; stderr: string }
type Event = { type: 'stdout' | 'stderr'; data: string } | { type: 'exit'; exitCode: number }
type Job = { id: string; state: 'running' | 'succeeded' | 'failed'; error?: string } & Partial<Result>

export class SandboxClient {
  constructor(private readonly origin: string, private readonly token: string, private readonly sandboxId?: string) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error('Use HTTPS or a loopback URL')
  }
  private async request(path: string, method = 'GET', data?: unknown, timeoutMs = 0) {
    const binary = data instanceof Uint8Array
    const response = await fetch(new URL('/v1/agent/sandbox' + path, this.origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(120_000 + timeoutMs),
      headers: { authorization: 'Bearer ' + this.token,
        'content-type': binary ? 'application/octet-stream' : 'application/json' },
      body: binary ? Buffer.from(data) : JSON.stringify(data),
    })
    if (!response.ok) throw Error('AresClaw HTTP ' + response.status + ' ' + (await response.text()).slice(0, 256))
    return response
  }
  private target(path: string, sandboxId = this.sandboxId) {
    if (sandboxId === undefined) return path
    return path + (path.includes('?') ? '&' : '?') + 'sandbox_id=' + encodeURIComponent(sandboxId)
  }
  async status(sandboxId?: string): Promise<Status> {
    return (await this.request(this.target('', sandboxId))).json()
  }
  async wake(sandboxId = this.sandboxId): Promise<Status> {
    return (await this.request('/wake', 'POST', { sandbox_id: sandboxId })).json()
  }
  async control(action: 'pause' | 'destroy', sandboxId: string): Promise<Status> {
    return (await this.request('/' + action, 'POST', { sandbox_id: sandboxId })).json()
  }
  async run(command: string, timeoutMs = 30_000): Promise<Result> {
    return (await this.request(this.target('/commands'), 'POST', { command, timeoutMs }, timeoutMs)).json()
  }
  async start(command: string, timeoutMs = 30_000): Promise<Job> {
    return (await this.request(this.target('/commands'), 'POST', { command, timeoutMs, mode: 'background' })).json()
  }
  async job(id: string): Promise<Job> {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid command ID')
    return (await this.request('/commands/' + id)).json()
  }
  async *stream(command: string, timeoutMs = 30_000): AsyncGenerator<Event> {
    const res = await this.request(this.target('/commands'), 'POST', { command, timeoutMs, mode: 'stream' }, timeoutMs)
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) throw Error('Command stream closed before exit')
        const lines = (pending + value).split('\n')
        pending = lines.pop()!
        for (const line of lines) {
          const event = JSON.parse(line)
          if (event.type === 'error') throw Error(event.error)
          yield event
          if (event.type === 'exit') return
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  private files(path: string, list = false) {
    return this.target('/files?' + (list ? 'list=1&' : '') + 'path=' + encodeURIComponent(path))
  }
  async read(path: string) {
    const response = await this.request(this.files(path))
    return Buffer.from(await response.arrayBuffer())
  }
  async write(path: string, data: Uint8Array) {
    await (await this.request(this.files(path), 'PUT', data)).json()
  }
  async remove(path: string) {
    await (await this.request(this.files(path), 'DELETE')).json()
  }
  async list(path = ''): Promise<{ items: { name: string; kind: string }[] }> {
    return (await this.request(this.files(path, true))).json()
  }
}
