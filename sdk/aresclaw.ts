/** Server-side SDK for Node 24. Never put enterprise credentials in browser bundles. */
export type Job = {
  prompt: string
  mode?: 'personal' | 'batch'
  session_id?: string
  workspace_id?: string
  input_artifact_ids?: string[]
  outputs?: string[]
}
export type Schedule = Job & ({ at: string } | { cron: string; timezone?: string })
export type Run = {
  run_id: string
  session_id: string | null
  state:
    'queued' | 'starting' | 'running' | 'waiting' | 'succeeded' | 'cancelling' | 'cancelled' | 'failed' | 'unknown'
  text?: string
  error: string | null
  artifacts?: { id: string; name: string; bytes: number; sha256: string }[]
}
export class AresClaw {
  constructor(
    private readonly origin: string,
    private readonly token: string,
  ) {
    const u = new URL(origin)
    if (
      u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    )
      throw Error('Use HTTPS or a loopback URL')
  }
  private async call<T>(path: string, method = 'GET', data?: unknown, key?: string): Promise<T> {
    const binary = data instanceof Uint8Array
    const response = await fetch(new URL('/v1/' + path, this.origin), {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: 'Bearer ' + this.token,
        'content-type': binary ? 'application/octet-stream' : 'application/json',
        ...(method === 'POST' ? { 'idempotency-key': key ?? crypto.randomUUID() } : {}),
      },
      body: binary ? Buffer.from(data) : JSON.stringify(data),
    })
    if (!response.ok) throw Error('AresClaw HTTP ' + response.status + ' ' + (await response.text()).slice(0, 256))
    return (
      response.headers.get('content-type')?.startsWith('application/octet-stream')
        ? Buffer.from(await response.arrayBuffer())
        : await response.json()
    ) as T
  }
  submit(job: Job, key?: string) {
    return this.call<Run>('agent/runs', 'POST', job, key)
  }
  run(id: string) {
    return this.call<Run>('agent/runs/' + encodeURIComponent(id))
  }
  cancel(id: string) {
    return this.call<Run>('agent/runs/' + encodeURIComponent(id) + '/cancel', 'POST')
  }
  schedule(job: Schedule, key?: string) {
    return this.call<{ schedule_id: string; state: string }>('agent/schedules', 'POST', job, key)
  }
  plans() {
    return this.call<{ items: { schedule_id: string; state: string }[] }>('agent/schedules')
  }
  plan(id: string, action: 'get' | 'pause' | 'resume' | 'delete' | 'run' | 'runs' = 'get', key?: string) {
    const method = action === 'delete' ? 'DELETE' : action === 'get' || action === 'runs' ? 'GET' : 'POST'
    const suffix = ['delete', 'get'].includes(action) ? '' : '/' + action
    return this.call<Record<string, unknown>>(
      'agent/schedules/' + encodeURIComponent(id) + suffix,
      method,
      undefined,
      key,
    )
  }
  upload(name: string, data: Uint8Array) {
    return this.call<{ id: string }>('artifacts?name=' + encodeURIComponent(name), 'POST', data)
  }
  download(id: string) {
    return this.call<Buffer>('artifacts/' + encodeURIComponent(id))
  }
  async wait(id: string, timeoutMs = 300000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const row = await this.run(id)
      if (!['queued', 'starting', 'running', 'cancelling'].includes(row.state)) return row
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw Error('Run still pending: ' + id)
  }
}
