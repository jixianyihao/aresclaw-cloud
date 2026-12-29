/** Server-side SDK for Node 24. Never put enterprise credentials in browser bundles. */
export type Job = {
  prompt: string
  mode?: 'personal' | 'batch'
  session_id?: string
  sandbox_id?: string
  input_artifact_ids?: string[]
  outputs?: string[]
}
export type Schedule = Job & ({ at: string } | { cron: string; timezone?: string })
export type SessionRef = { sandbox_id: string; session_id: string }
export type Artifact = { id: string; name: string; bytes: number; sha256: string }
export type SessionArtifact = Artifact & { run_id: string; created_at: number }
export type SessionSummary = SessionRef & {
  title?: string
  updated_at: number
  running: boolean
  agent_available: boolean
  blank: boolean
}
export type SessionDetails = SessionRef & {
  state: { cursor: number; active: boolean; running: boolean; queue: unknown[] | null; pendingInput: unknown[] }
}
export type SessionHistory = SessionRef & {
  cursor: number
  has_more: boolean
  next_before_seq: number | null
  records: { type: 'event'; event: { seq: number; time: number; type: string; data: unknown } }[]
}
type Page = { before_seq?: number; through_seq?: number; max_messages?: number }

// A saved session must never silently fall back to the default sandbox.
function requireSandboxId(id: unknown) {
  if (typeof id !== 'string') throw Error('Session reference requires sandbox_id')
}

function sessionPath(session: SessionRef) {
  requireSandboxId(session.sandbox_id)
  return 'agent/sessions/' + encodeURIComponent(session.session_id)
}

function sessionQuery(sandboxId?: string, page: Page = {}) {
  const query = new URLSearchParams()
  if (sandboxId !== undefined) query.set('sandbox_id', sandboxId)
  for (const name of ['before_seq', 'through_seq', 'max_messages'] as const) {
    const value = page[name]
    if (value !== undefined) query.set(name, String(value))
  }
  return query.size ? '?' + query : ''
}

export type Run = {
  run_id: string
  sandbox_id?: string
  session_id: string | null
  state:
    'queued' | 'starting' | 'running' | 'waiting' | 'succeeded' | 'cancelling' | 'cancelled' | 'failed' | 'unknown'
  text?: string
  error: string | null
  artifacts?: Artifact[]
}
type ScheduleSummary = { schedule_id: string; sandbox_id?: string; state: string }

const streamEnd = ['run.completed', 'run.failed', 'run.cancelled', 'run.unknown', 'run.existing'] as const
export type StreamEvent = { run_id: string; sandbox_id?: string; session_id?: string | null } & (
  | { type: 'run.started' | 'run.waiting' }
  | { type: 'session.ready'; session_id: string }
  | { type: 'text.delta'; text: string }
  | { type: 'tool.started' | 'tool.completed'; name?: string; call_id?: string }
  | { type: 'stream.interrupted'; error: string }
  | (Run & { type: (typeof streamEnd)[number] })
)

export class AresClaw {
  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly sessionTimeoutMs = 180_000,
  ) {
    const u = new URL(origin)
    if (
      u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    )
      throw Error('Use HTTPS or a loopback URL')
  }
  private async request(
    path: string,
    method: string,
    data: unknown,
    { key, stream, signal }: { key?: string; stream?: boolean; signal?: AbortSignal },
  ) {
    const binary = data instanceof Uint8Array
    const response = await fetch(new URL('/v1/' + path, this.origin), {
      method,
      redirect: 'error',
      signal: stream ? signal : AbortSignal.timeout(path.startsWith('agent/sessions') ? this.sessionTimeoutMs : 30_000),
      headers: {
        authorization: 'Bearer ' + this.token,
        ...(stream ? { accept: 'text/event-stream' } : {}),
        'content-type': binary ? 'application/octet-stream' : 'application/json',
        ...(method === 'POST' ? { 'idempotency-key': key ?? crypto.randomUUID() } : {}),
      },
      body: binary ? Buffer.from(data) : JSON.stringify(data),
    })
    if (!response.ok) throw Error('AresClaw HTTP ' + response.status + ' ' + (await response.text()).slice(0, 256))
    return response
  }
  private async call<T>(path: string, method = 'GET', data?: unknown, key?: string): Promise<T> {
    const response = await this.request(path, method, data, { key })
    return (
      response.headers.get('content-type')?.startsWith('application/octet-stream')
        ? Buffer.from(await response.arrayBuffer())
        : await response.json()
    ) as T
  }
  createSession(sandboxId?: string, key?: string) {
    return this.call<SessionRef>('agent/sessions', 'POST', { sandbox_id: sandboxId }, key)
  }
  listSessions(sandboxId?: string) {
    return this.call<{ sandbox_id: string; items: SessionSummary[] }>('agent/sessions' + sessionQuery(sandboxId))
  }
  getSession(session: SessionRef) {
    return this.call<SessionDetails>(sessionPath(session) + sessionQuery(session.sandbox_id))
  }
  sessionMessages(session: SessionRef, page?: Page) {
    return this.call<SessionHistory>(sessionPath(session) + '/messages' + sessionQuery(session.sandbox_id, page))
  }
  restoreSession(session: SessionRef) {
    return this.call<SessionDetails & { history: SessionHistory }>(sessionPath(session) + '/restore', 'POST', {
      sandbox_id: session.sandbox_id,
    })
  }
  listArtifacts(session: SessionRef) {
    return this.call<SessionRef & { items: SessionArtifact[] }>(
      sessionPath(session) + '/artifacts' + sessionQuery(session.sandbox_id),
    )
  }
  downloadArtifact(session: SessionRef, artifactId: string) {
    const path = sessionPath(session) + '/artifacts/' + encodeURIComponent(artifactId)
    return this.call<Buffer>(path + sessionQuery(session.sandbox_id))
  }
  continueSession(
    { sandbox_id, session_id }: SessionRef, prompt: string, options?: string | { key?: string; outputs?: string[] },
  ) {
    requireSandboxId(sandbox_id)
    const { key, outputs } = typeof options === 'string' ? { key: options } : options ?? {}
    return this.submit({ mode: 'personal', sandbox_id, session_id, prompt, outputs }, key)
  }
  submit(job: Job, key?: string) {
    return this.call<Run>('agent/runs', 'POST', job, key)
  }
  /** Stopping the iterator closes the subscription. Use run(run_id) to check the task later. */
  async *stream(job: Job, key?: string, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const res = await this.request('agent/runs', 'POST', job, { key, stream: true, signal })
    if (!res.body || !/^text\/event-stream(?:;|$)/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel()
      throw Error('Expected an AresClaw event stream')
    }
    let pending = ''
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const frames = (pending + chunk).split(/\r?\n\r?\n/)
      pending = frames.pop()!
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5))
        if (!data.length) continue
        const event: StreamEvent = JSON.parse(data.join('\n'))
        yield event
        if (streamEnd.some(type => type === event.type)) return
      }
    }
    throw Error('AresClaw stream closed before the final event')
  }
  run(id: string) {
    return this.call<Run>('agent/runs/' + encodeURIComponent(id))
  }
  cancel(id: string) {
    return this.call<Run>('agent/runs/' + encodeURIComponent(id) + '/cancel', 'POST')
  }
  schedule(job: Schedule, key?: string) {
    return this.call<ScheduleSummary>('agent/schedules', 'POST', job, key)
  }
  plans() {
    return this.call<{ items: ScheduleSummary[] }>('agent/schedules')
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
