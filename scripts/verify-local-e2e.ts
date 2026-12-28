import { AresClaw } from '../sdk/aresclaw.js'
import { Restic } from '../src/storage/restic.js'
import { Files } from '../src/agent/files.js'
import { Clients } from '../src/agent/auth.js'
import { AgentApi } from '../src/agent/http.js'
import { AgentWorker } from '../src/agent/worker.js'
import { Tasks } from '../src/agent/tasks.js'
import { createHash } from 'node:crypto'
import { S3Storage } from '../src/storage/s3.js'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { Environments, openDatabase } from '../src/agent/db.js'
import { rpc as direct } from '../src/agent/native.js'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { ModelProxy } from '../src/proxy/model-proxy.js'
import { LocalRuntime } from '../src/runtime/local.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { createAresClawServer } from '../src/server/app.js'

const REAL_UPSTREAM_KEY = `sk-real-upstream-${randomBytes(8).toString('hex')}`
const MARKER = `ARES_MARKER_${randomBytes(4).toString('hex')}`
const DEV_PASS = `e2e-${randomBytes(6).toString('hex')}`

function writeSseEvent(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function sendAnthropicText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  writeSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'deepseek-v4-flash',
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  })
  writeSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  })
  const mid = Math.ceil(text.length / 2)
  writeSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: text.slice(0, mid) },
  })
  writeSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: text.slice(mid) },
  })
  writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  writeSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 },
  })
  writeSseEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

function sendAnthropicToolUse(
  res: http.ServerResponse,
  toolName: string,
  inputObj: Record<string, unknown>,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const toolId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  writeSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'deepseek-v4-flash',
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 1 },
    },
  })
  writeSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: toolId, name: toolName, input: {} },
  })
  writeSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(inputObj) },
  })
  writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  writeSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 18 },
  })
  writeSseEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

async function startMockLlmServer(): Promise<{
  url: string
  stats: { calls: number; keyMatched: boolean; sawShellTool: boolean }
  close: () => Promise<void>
}> {
  const stats = { calls: 0, keyMatched: true, sawShellTool: false }
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    stats.calls++
    const presentedKey = req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer\s+/i, '')
    if (presentedKey !== REAL_UPSTREAM_KEY) stats.keyMatched = false

    const body = JSON.parse(raw || '{}') as {
      messages?: Array<{ role?: string; content?: unknown }>
      tools?: Array<{ name?: string; input_schema?: { properties?: Record<string, unknown> } }>
    }

    const shellTool = (body.tools ?? []).find(
      (t) => typeof t.name === 'string' && /^(bash|pwsh|powershell)$/i.test(t.name),
    )
    if (!shellTool && body.tools?.length && stats.calls < 4)
      console.log(
        'AVAILABLE_TOOLS',
        body.tools.map((t) => t.name),
      )
    const allMessagesText = JSON.stringify(body.messages ?? [])
    const hasToolResult = allMessagesText.includes('tool_result')

    if (shellTool && !hasToolResult && allMessagesText.includes(MARKER)) {
      stats.sawShellTool = true
      const cmd = /pwsh|powershell/i.test(shellTool.name!)
        ? `Set-Content -LiteralPath ./report.txt -Value '${MARKER}' -Encoding ascii; Copy-Item -LiteralPath ./report.txt -Destination ./.check; Get-Content -LiteralPath ./report.txt`
        : `printf '${MARKER}\\n' > report.txt && cp report.txt .check && cat report.txt`
      const inputProp =
        shellTool.input_schema?.properties && 'cmd' in shellTool.input_schema.properties ? 'cmd' : 'command'
      const toolInput: Record<string, unknown> = { [inputProp]: cmd }
      if (shellTool.input_schema?.properties && 'description' in shellTool.input_schema.properties) {
        toolInput.description = 'Write marker file and verify it'
      }
      sendAnthropicToolUse(res, shellTool.name!, toolInput)
      return
    }

    if (hasToolResult) {
      const lastMsg = body.messages?.at(-1)
      const resultText = JSON.stringify(lastMsg?.content ?? '')
      if (resultText.includes('"is_error":true')) {
        console.error('MOCK_LLM_TOOL_ERROR', resultText.slice(0, 500))
        sendAnthropicText(res, `TOOL_FAILED: ${resultText.slice(0, 200)}`)
        return
      }
      sendAnthropicText(res, `Shell verified. Output contained ${MARKER}. DONE_WITH_REAL_SHELL`)
      return
    }

    sendAnthropicText(res, 'E2E Workspace Ready')
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const addr = srv.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}/anthropic`,
    stats,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-e2e-'))
  const mockLlm = await startMockLlmServer()
  const modelProxy = new ModelProxy({ upstreamBaseUrl: mockLlm.url, upstreamApiKey: REAL_UPSTREAM_KEY })
  const modelProxyUrl = await modelProxy.start()

  const baseConfig = loadConfig()
  const config = {
    ...baseConfig,
    mode: 'local' as const,
    storageMode: 'local-fs' as const,
    host: '127.0.0.1',
    port: 0,
    dataDir: tmpData,
    cookieSecure: false,
    idleTimeoutMs: 5 * 60 * 1000,
    syncIntervalMs: 0,
  }

  const accounts = new AccountStore()
  accounts.addPlaintextForDev('demo1', DEV_PASS)
  const sessions = new SessionStore({ ttlMs: 3600_000, cookieSecure: false })
  const endpoint = process.env.ARES_TEST_MINIO
  const bucket = 'agent-test-' + randomBytes(8).toString('hex')
  const testS3 = {
    endpoint,
    region: 'us-east-1',
    bucket,
    prefix: 'ac/',
    forcePathStyle: true,
    accessKeyId: process.env.ARES_TEST_MINIO_USER!,
    secretAccessKey: process.env.ARES_TEST_MINIO_PASS!,
  }
  if (endpoint) {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
    const client = new S3Client({ endpoint, region: testS3.region, forcePathStyle: true, credentials: testS3 })
    await client.send(new CreateBucketCommand({ Bucket: bucket }))
    client.destroy()
  }
  const storage = endpoint ? new S3Storage(testS3) : new LocalFsStorage(path.join(tmpData, 'storage'))
  const runtime = new LocalRuntime({
    dataDir: tmpData,
    nodeBin: config.localNodeBin,
    dshBin: config.localDshBin,
    guestDir: config.guestDir,
    maxArchiveBytes: config.maxWorkspaceArchiveBytes,
    modelProxyUrl,
    modelProxyTokenProvider: (u, id) => modelProxy.issueToken(u, id),
  })
  const database = await openDatabase(tmpData, process.env.ARES_TEST_PG)
  const environments = new Environments(database, 300000)
  const pool = new AccountSandboxPool({
    restic: process.env.ARES_TEST_RESTIC ? new Restic(process.env.ARES_TEST_RESTIC) : undefined,
    native: { environments, enabled: (user) => accounts.has(user), earlyMs: 4500, batchSize: 5 },
    runtime,
    storage,
    getUserSessionState: (u) => sessions.getUserState(u),
    idleTimeoutMs: config.idleTimeoutMs,
    syncIntervalMs: config.syncIntervalMs,
    renewIntervalMs: config.renewIntervalMs,
    onSandboxDestroyed: (h) => modelProxy.revokeSandbox(h.id),
  })
  const personalToken = randomBytes(32).toString('hex')
  const batchToken = randomBytes(32).toString('hex')
  const digest = (s: string) => createHash('sha256').update(s).digest('hex')
  const clients = new Clients(
    [
      { id: 'person', user: 'demo1', tokenSha256: digest(personalToken) },
      { id: 'office', tokenSha256: digest(batchToken) },
    ],
    (u) => accounts.has(u),
  )
  const tasks = new Tasks(database)
  const files = new Files(storage)
  const worker = new AgentWorker({
    tasks,
    files,
    pool,
    runtime,
    account: (o) => clients.account(o),
    revoke: (id) => modelProxy.revokeSandbox(id),
    concurrency: 3,
    renewMs: 3000,
    maxRunMs: 30000,
  })
  worker.start(200)
  const agent = new AgentApi(clients, tasks, files, undefined, worker)
  const server = createAresClawServer({ config, accounts, sessions, storage, pool, agent })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address() as { port: number }
  const origin = `http://127.0.0.1:${addr.port}`

  const cookies = new Map<string, string>()
  const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ')
  const req = async (route: string, opts: RequestInit = {}) => {
    const r = await fetch(origin + route, {
      redirect: 'manual',
      signal: AbortSignal.timeout(45_000),
      ...opts,
      headers: {
        cookie: cookieHeader(),
        ...(opts.headers as Record<string, string> | undefined),
      },
    })
    for (const rawCookie of r.headers.getSetCookie()) {
      const [k, ...v] = rawCookie.split(';')[0]!.split('=')
      if (k) cookies.set(k, v.join('='))
    }
    return r
  }
  const rpc = async <T = any>(
    method: string,
    request: Record<string, unknown>,
    argKey = 'request',
  ): Promise<T> => {
    const res = await req(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: { [argKey]: request } },
      }),
    })
    assert.equal(res.status, 200, `RPC ${method} HTTP ${res.status}`)
    const data = (await res.json()) as {
      result: { ok: boolean; value?: T; error?: { code?: string; message?: string } }
    }
    assert.equal(data.result.ok, true, `RPC ${method} failed: ${JSON.stringify(data.result.error)}`)
    return data.result.value as T
  }

  try {
    // 1. Unauthenticated access rejected.
    assert.equal((await req('/_ac/api/state')).status, 401)
    assert.equal((await req('/_ac/api/overview')).status, 401)
    assert.equal((await req('/api/session/state')).status, 401)

    // 2. Login -> redirects to Portal; zero sandboxes spawned.
    const loginRes = await req('/_ac/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams({ user: 'demo1', pass: DEV_PASS }).toString(),
    })
    assert.equal(loginRes.status, 303)
    assert.equal(loginRes.headers.get('location'), '/_ac/')

    const homeWhenSleeping = await req('/')
    assert.equal(homeWhenSleeping.status, 303)
    assert.equal(homeWhenSleeping.headers.get('location'), '/_ac/')

    const initState = (await (await req('/_ac/api/state')).json()) as { sandbox: { state: string } }
    assert.equal(initState.sandbox.state, 'sleeping')
    const empty = await (await req('/_ac/api/overview')).json()
    assert.deepEqual(empty, { ...initState, files: [], sessions: [] })
    console.log('STEP_1_LOGIN_PORTAL_OK')

    // 3. Wake sandbox #1 -> verify bridge rejects unauthorized callers.
    const wake1Res = await req('/_ac/api/wake', { method: 'POST', headers: { origin } })
    assert.equal(wake1Res.status, 200)
    const wake1 = (await wake1Res.json()) as { sandbox_id: string }
    const active1 = pool.getActive('demo1')
    assert.ok(active1)
    const unauthBridge = await fetch(`${active1.handle.serviceUrl}/_bridge/ready`)
    assert.equal(unauthBridge.status, 403)
    assert.equal(wake1.sandbox_id, 'demo1')
    console.log('STEP_2_BRIDGE_AUTH_AND_WAKE_OK', wake1.sandbox_id)

    // 4. HTML proxy + injected activity.mjs + WebSocket 101.
    const htmlRes = await req('/')
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.ok(html.includes('<title>DeepSeek Harness</title>'))
    assert.ok(html.includes('/_ac/activity.mjs'))

    await new Promise<void>((resolve, reject) => {
      const wsReq = http.request(`${origin}/api/remote.mux`, {
        headers: {
          origin,
          cookie: cookieHeader(),
          upgrade: 'websocket',
          connection: 'upgrade',
          'sec-websocket-version': '13',
          'sec-websocket-key': randomBytes(16).toString('base64'),
        },
      })
      wsReq.on('upgrade', (r, sock) => {
        try {
          assert.equal(r.statusCode, 101)
          sock.destroy()
          resolve()
        } catch (err) {
          sock.destroy()
          reject(err)
        }
      })
      wsReq.on('response', (r) => reject(new Error(`WS failed with HTTP ${r.statusCode}`)))
      wsReq.on('error', reject)
      wsReq.end()
    })
    console.log('STEP_3_PROXY_HTML_AND_WS_101_OK')

    // 5. Real DSH turn executing Shell tool (creating report.txt).
    const created = await rpc<{ sessionId: string }>('session/create', {})
    const sessionId = created.sessionId
    const { cursor } = await rpc<{ cursor: number }>('session/state', { sessionId })
    const { accepted } = await rpc<{ accepted: boolean }>('session/prompt', {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: `Run shell to write ${MARKER} to report.txt and read it back.` }],
    })
    assert.equal(accepted, true)

    let after = cursor
    let combined = ''
    for (let i = 0; i < 8; i++) {
      const waited = await rpc<{ state: { cursor: number }; reason: string }>('session/wait', {
        sessionId,
        afterSeq: after,
        timeoutMs: 20_000,
        maxMessages: 25,
      })
      combined += JSON.stringify(waited)
      after = waited.state.cursor
      if (waited.reason === 'idle') break
    }
    assert.ok(mockLlm.stats.keyMatched, 'Real upstream key must only be added by ModelProxy')
    assert.ok(mockLlm.stats.sawShellTool, 'DSH must advertise shell tool to model')
    assert.ok(combined.includes('DONE_WITH_REAL_SHELL'), `Unexpected DSH output: ${combined.slice(0, 400)}`)
    const localReport = await fs.readFile(path.join(active1.handle.workDir, 'report.txt'), 'utf8')
    assert.equal(localReport.trim(), MARKER)
    console.log('STEP_4_REAL_SHELL_AND_KEY_ISOLATION_OK', { calls: mockLlm.stats.calls })

    // 6. Sleep (graceful stop -> export -> verify -> destroy).
    const workDirToVerifyGone = active1.handle.workDir
    const sleepRes = await req('/_ac/api/sleep', { method: 'POST', headers: { origin } })
    assert.equal(sleepRes.status, 200)
    const sleepData = (await sleepRes.json()) as { state: string; revision: number }
    assert.equal(sleepData.state, 'sleeping')
    assert.equal(sleepData.revision, 1)
    await assert.rejects(() => fs.access(workDirToVerifyGone))
    console.log('STEP_5_SLEEP_SYNC_AND_DESTROY_OK', { revision: sleepData.revision })

    // 7. Offline Portal APIs while sleeping (files including hidden files, download, sessions transcript).
    const filesData = (await (await req('/_ac/api/files')).json()) as {
      files: Array<{ path: string; isDotfile: boolean }>
    }
    const filePaths = filesData.files.map((f) => f.path)
    assert.ok(filePaths.includes('report.txt'), `Missing report.txt in ${filePaths.join(',')}`)
    assert.ok(
      filePaths.some((p) => p === '.check'),
      `Missing hidden file in ${filePaths.join(',')}`,
    )

    const downloadRes = await req('/_ac/api/files/download?path=report.txt')
    assert.equal(downloadRes.status, 200)
    assert.equal((await downloadRes.text()).trim(), MARKER)

    const sessionsData = (await (await req('/_ac/api/sessions')).json()) as {
      sessions: Array<{ sessionId: string; title: string; messageCount: number }>
    }
    assert.ok(
      sessionsData.sessions.some((s) => s.sessionId === sessionId),
      `Missing session ${sessionId}`,
    )
    const overview = await (await req('/_ac/api/overview')).json()
    assert.equal(overview.sandbox.state, 'sleeping')
    assert.deepEqual(overview.files, filesData.files)
    assert.deepEqual(overview.sessions, sessionsData.sessions)
    assert.ok(overview.sessions.every((s: object) => !('messages' in s)))
    const detailRes = await req(`/_ac/api/sessions/${encodeURIComponent(sessionId)}`)
    assert.equal(detailRes.status, 200)
    const detail = (await detailRes.json()) as { session: { messages: Array<{ role: string; text: string }> } }
    console.log(
      'OFFLINE_SESSION_MESSAGES',
      detail.session.messages.map((m) => ({ role: m.role, len: m.text.length })),
    )
    assert.equal(
      detail.session.messages.filter((m) => m.role === 'user').length,
      1,
      'Offline transcript should exclude internal DSH context injections',
    )
    assert.ok(
      detail.session.messages.some((m) => m.role === 'user' && m.text.includes(MARKER)),
      'Offline transcript missing user message',
    )
    assert.ok(
      detail.session.messages.some((m) => m.role === 'tool' && m.text.includes(MARKER)),
      'Offline transcript missing tool result output',
    )
    assert.ok(
      detail.session.messages.some((m) => m.role === 'assistant' && m.text.includes('DONE_WITH_REAL_SHELL')),
      'Offline transcript missing assistant reply',
    )
    console.log('STEP_6_OFFLINE_PORTAL_APIS_OK')

    // 8. Wake sandbox #2 -> verify restored report.txt, .check, and native DSH session list.
    const personal = new AresClaw(origin, personalToken)
    const ref = { sandbox_id: 'demo1', session_id: sessionId }
    const callsBeforeRestore = mockLlm.stats.calls
    const restored = await personal.restoreSession(ref)
    assert.equal(restored.session_id, sessionId)
    assert.equal(restored.history.cursor, restored.state.cursor)
    assert.ok(JSON.stringify(restored.history.records).includes('DONE_WITH_REAL_SHELL'))
    assert.equal(mockLlm.stats.calls, callsBeforeRestore)
    assert.ok((await personal.listSessions('demo1')).items.some(item => item.session_id === sessionId))
    console.log('SDK_SESSION_COLD_RESTORE_OK')

    const wake2Res = await req('/_ac/api/wake', { method: 'POST', headers: { origin } })
    assert.equal(wake2Res.status, 200)
    const wake2 = (await wake2Res.json()) as { sandbox_id: string }
    assert.equal(wake2.sandbox_id, wake1.sandbox_id)
    const active2 = pool.getActive('demo1')
    assert.ok(active2)
    assert.notEqual(active1.handle.id, active2.handle.id)
    const restoredReport = await fs.readFile(path.join(active2.handle.workDir, 'report.txt'), 'utf8')
    assert.equal(restoredReport.trim(), MARKER)
    await fs.access(path.join(active2.handle.workDir, '.check'))

    const listRes = await rpc<{ items: Array<{ sessionId: string }> }>('session/list', {}, '_request')
    assert.ok(
      listRes.items.some((i) => i.sessionId === sessionId),
      'Restored DSH session missing from session/list',
    )
    console.log('STEP_7_CROSS_INSTANCE_RESTORE_OK', { sandbox_id: wake2.sandbox_id })

    const sdk = async (token: string, route: string, data?: unknown, key = randomUUID()) => {
      const response = await fetch(origin + '/v1/' + route, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': key },
        body: data === undefined ? undefined : JSON.stringify(data),
      })
      return { code: response.status, value: await response.json() }
    }
    const done = async (token: string, runId: string) => {
      for (let i = 0; i < 130; i++) {
        const run = await sdk(token, 'agent/runs/' + runId)
        if (run.value.state === 'succeeded') return run.value
        assert.ok(['queued', 'starting', 'running', 'waiting'].includes(run.value.state), JSON.stringify(run))
        await new Promise((r) => setTimeout(r, 200))
      }
      throw new Error('Run timed out')
    }
    const key = randomUUID()
    const submit = () =>
      sdk(personalToken, 'agent/runs', { prompt: 'What is the current status?', session_id: sessionId, outputs: ['report.txt'] }, key)
    const requests = await Promise.all(Array.from({ length: 8 }, submit))
    assert.equal(requests[0].code, 202)
    assert.equal(new Set(requests.map((r) => r.value.run_id)).size, 1)
    const followup = await done(personalToken, requests[0].value.run_id)
    assert.equal(followup.session_id, sessionId)
    assert.ok(followup.text.includes('DONE_WITH_REAL_SHELL'))
    assert.equal(pool.getActive('demo1')?.handle.id, active2.handle.id)
    assert.equal((await sdk(batchToken, 'agent/runs/' + followup.run_id)).code, 404)
    assert.equal((await sdk(batchToken, 'agent/runs', { mode: 'personal', prompt: 'invalid' })).code, 403)
    const fresh = await personal.createSession('demo1')
    assert.notEqual(fresh.session_id, sessionId)
    assert.equal((await personal.getSession(fresh)).state.running, false)
    const last = await personal.sessionMessages(ref, { max_messages: 1 })
    assert.ok(last.has_more && last.next_before_seq != null)
    const older = await personal.sessionMessages(ref, { through_seq: last.cursor, before_seq: last.next_before_seq })
    assert.ok(older.records.length && older.records.every(r => r.event.seq < last.next_before_seq!))
    console.log('SDK_SESSION_CREATE_AND_HISTORY_OK')
    const streamKey = randomUUID()
    const streamJob = { ...ref, prompt: 'What is the current status?', outputs: ['report.txt'] }
    const events = await Array.fromAsync(personal.stream(streamJob, streamKey))
    console.log('SDK_STREAM_EVENTS', events.map(e => e.type))
    assert.equal(events[0]?.type, 'run.started')
    assert.equal(events.at(-1)?.type, 'run.completed')
    assert.ok(events.some(e => e.type === 'text.delta' && e.text.length > 0))
    assert.ok(!events.some(e => e.type === 'stream.interrupted'))
    const retry = await Array.fromAsync(personal.stream(streamJob, streamKey))
    assert.equal(retry.length, 1)
    assert.equal(retry[0].run_id, events[0].run_id)
    console.log('SDK_STREAM_AND_RETRY_OK')
    console.log('SDK_PERSONAL_IDEMPOTENCY_ISOLATION_OK')

    const client = new AresClaw(origin, batchToken)
    const file = await client.upload('sample.txt', Buffer.from(MARKER))
    const job = await client.submit({
      prompt: 'Run the shell tool for ' + MARKER,
      input_artifact_ids: [file.id],
      outputs: ['report.txt', 'sample.txt'],
    })
    const result = await client.wait(job.run_id, 60000)
    assert.equal(result.state, 'succeeded')
    assert.ok(result.artifacts)
    assert.equal(result.artifacts.length, 2)
    for (const a of result.artifacts) {
      const data = await client.download(a.id)
      assert.equal(data.toString('utf8').trim(), MARKER)
      assert.equal((await sdk(personalToken, 'artifacts/' + a.id)).code, 404)
    }
    assert.equal(pool.getActive('demo1')?.handle.id, active2.handle.id)
    assert.deepEqual(await fs.readdir(path.join(tmpData, 'active')), ['demo1'])
    console.log('SDK_BATCH_FILES_AND_DESTROY_OK')
    const plan = await sdk(batchToken, 'agent/schedules', {
      prompt: 'Check the status',
      at: new Date(Date.now() + 1000).toISOString(),
    })
    assert.equal(plan.code, 201)
    let fired = ''
    for (let i = 0; i < 30 && !fired; i++) {
      await new Promise((r) => setTimeout(r, 150))
      const list = await sdk(batchToken, 'agent/schedules/' + plan.value.schedule_id + '/runs')
      if (list.value.items.length === 1) fired = list.value.items[0].run_id
    }
    assert.ok(fired)
    const planned = await done(batchToken, fired)
    assert.equal(planned.text, 'E2E Workspace Ready')
    console.log('SDK_BATCH_SCHEDULE_OK')
    if (process.env.ARES_TEST_RESTIC) {
      const manifest = await storage.getJson<{ workspaceBlob: { key: string } }>('users/demo1/manifest.json')
      assert.match(manifest!.workspaceBlob.key, /^restic:[a-f0-9]{64}$/)
      assert.ok(!(await storage.list('users/demo1/')).some((key) => key.endsWith('workspace.tar.zst')))
      console.log('RESTIC_RESTORE_WITHOUT_DUPLICATE_WORKSPACE_OK')
    }
    const task = await rpc('schedule/create', {
      title: 'Native offline wake',
      prompt: 'Read the project summary.',
      timing: { kind: 'after', after_seconds: 11 },
      target: { kind: 'session', sessionId },
    })
    assert.equal(task.status, 'active')
    const before = mockLlm.stats.calls
    const logoutRes = await req('/_ac/logout', { method: 'POST', headers: { origin } })
    assert.equal(logoutRes.status, 303)
    for (let i = 0; i < 40 && pool.getStatus('demo1').state !== 'sleeping'; i++) {
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(pool.getStatus('demo1').state, 'sleeping')
    assert.equal(sessions.getUserState('demo1').activeCount, 0)
    await assert.rejects(fs.access(active2.handle.workDir), { code: 'ENOENT' })
    const { items } = await personal.listArtifacts(ref)
    assert.deepEqual(items.map(item => item.run_id), [events[0].run_id, followup.run_id])
    assert.equal(items[1]!.id, followup.artifacts[0].id)
    for (const item of items) {
      assert.equal(item.name, 'report.txt')
      assert.equal((await personal.downloadArtifact(ref, item.id)).toString().trim(), MARKER)
    }
    assert.equal(pool.getStatus('demo1').state, 'sleeping')
    console.log('SDK_SESSION_ARTIFACTS_AFTER_DESTROY_OK')
    pool.startTicker(250)
    let delivered = false
    for (let i = 0; i < 135; i++) {
      await new Promise((r) => setTimeout(r, 200))
      const active = pool.getActive('demo1')
      if (active && mockLlm.stats.calls > before && !delivered) {
        assert.notEqual(active.handle.id, active2.handle.id)
        const history = await direct<{ records: { targetSessionId: string }[] }>(active, 'schedule/history', {
          id: task.id,
          limit: 10,
        })
        assert.equal(history.records.length, 1)
        assert.equal(history.records[0]?.targetSessionId, sessionId)
        delivered = true
      }
      if (delivered && pool.getStatus('demo1').state === 'sleeping') break
    }
    assert.equal(delivered, true)
    assert.equal(mockLlm.stats.calls - before, 1)
    assert.equal(pool.getStatus('demo1').state, 'sleeping')
    assert.equal(sessions.getUserState('demo1').activeCount, 0)
    console.log('STEP_8_OFFLINE_WAKE_AND_AUTO_RECYCLE_OK')
    console.log('LOCAL_E2E_OK')
  } finally {
    await worker.close()
    await pool.shutdownAll()
    await database.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await modelProxy.stop()
    await mockLlm.close()
    await fs.rm(tmpData, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('LOCAL_E2E_FAILED', err)
  process.exit(1)
})
