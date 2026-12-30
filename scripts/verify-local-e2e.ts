import assert from 'node:assert/strict'
import { hash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { Environments, openDatabase } from '../src/agent/db.js'
import { UserGovernanceStore } from '../src/agent/governance.js'
import { rpc as direct } from '../src/agent/native.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { ModelProxy } from '../src/proxy/model-proxy.js'
import { LocalRuntime } from '../src/runtime/local.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { createAresClawServer } from '../src/server/app.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { S3Storage } from '../src/storage/s3.js'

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
    const allMessagesText = JSON.stringify(body.messages ?? [])
    const hasToolResult = allMessagesText.includes('tool_result')

    const resume = JSON.stringify(body.messages?.at(-1) ?? {}).includes('Copy report.txt to continued.txt')
    if (shellTool && allMessagesText.includes(MARKER) && (!hasToolResult || resume)) {
      stats.sawShellTool = true
      const powershell = /pwsh|powershell/i.test(shellTool.name!)
      const initial = powershell
        ? `Set-Content -LiteralPath ./report.txt -Value '${MARKER}' -Encoding ascii; Copy-Item -LiteralPath ./report.txt -Destination ./.check; Get-Content -LiteralPath ./report.txt`
        : `printf '${MARKER}\\n' > report.txt && cp report.txt .check && cat report.txt`
      const continued = powershell
        ? 'Copy-Item ./report.txt ./continued.txt; Get-Content ./continued.txt'
        : 'cp report.txt continued.txt && cat continued.txt'
      const cmd = resume ? continued : initial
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
      if (resultText.includes('"is_error":true') || (resultText.includes('"type":"tool_result"') && !resultText.includes(MARKER))) {
        console.error('MOCK_LLM_TOOL_ERROR', resultText.slice(0, 800))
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
  const modelProxy = new ModelProxy({
    providers: { default: { upstreamBaseUrl: mockLlm.url, upstreamApiKey: REAL_UPSTREAM_KEY } },
  })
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
  const database = await openDatabase(tmpData, process.env.ARES_TEST_PG)
  const sessions = new SessionStore({ ttlMs: 3600_000, cookieSecure: false, db: database })

  const endpoint = process.env.ARES_TEST_MINIO
  const bucket = 'agent-test-' + randomBytes(8).toString('hex')
  if (endpoint) {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
    const client = new S3Client({
      endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: process.env.ARES_TEST_MINIO_USER!, secretAccessKey: process.env.ARES_TEST_MINIO_PASS! },
    })
    await client.send(new CreateBucketCommand({ Bucket: bucket }))
    client.destroy()
  }
  const storage = endpoint
    ? new S3Storage({
        endpoint,
        region: 'us-east-1',
        bucket,
        prefix: 'ac/',
        forcePathStyle: true,
        accessKeyId: process.env.ARES_TEST_MINIO_USER!,
        secretAccessKey: process.env.ARES_TEST_MINIO_PASS!,
      })
    : new LocalFsStorage(path.join(tmpData, 'storage'))

  const runtime = new LocalRuntime({
    dataDir: tmpData,
    nodeBin: config.localNodeBin,
    dshBin: config.localDshBin,
    guestDir: config.guestDir,
    modelProxyUrl,
    modelProxyTokenProvider: (u, id) => modelProxy.issueToken(u, id),
  })
  const sandboxes = new Sandboxes(database)
  await sandboxes.ensure()
  const governance = new UserGovernanceStore(database, storage instanceof S3Storage ? storage : undefined)
  await governance.ensure()
  const environments = new Environments(database, 300000)
  const pool = new AccountSandboxPool({
    sandboxes,
    governance,
    native: { environments, enabled: (user) => accounts.has(user), earlyMs: 4500, batchSize: 5 },
    runtime,
    getUserSessionState: (u) => sessions.getUserState(u),
    idleTimeoutMs: config.idleTimeoutMs,
    syncIntervalMs: config.syncIntervalMs,
    renewIntervalMs: config.renewIntervalMs,
    onSandboxDestroyed: (h) => modelProxy.revokeSandbox(h.id),
  })
  const server = createAresClawServer({ config, accounts, sessions, storage, pool })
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
    const overview = await (await req('/_ac/api/overview')).json()
    assert.deepEqual(overview, initState)
    console.log('STEP_1_LOGIN_PORTAL_OK')

    // 3. Wake sandbox #1 -> verify bridge rejects unauthorized callers.
    const wake1Res = await req('/_ac/api/wake', { method: 'POST', headers: { origin } })
    assert.equal(wake1Res.status, 200)
    const wake1 = (await wake1Res.json()) as { sandbox_id: string }
    const active1 = pool.getActive('demo1')
    assert.ok(active1)
    const home = path.join(tmpData, 'sandboxes', 'demo1', 'home')
    assert.equal(active1.handle.dshHome, path.join(home, '.dsh'))
    assert.equal(active1.handle.workDir, path.join(home, 'workspace'))
    assert.ok((await fs.lstat(active1.handle.workDir)).isDirectory())
    const unauthBridge = await fetch(`${active1.handle.serviceUrl}/_bridge/ready`)
    assert.equal(unauthBridge.status, 403)
    assert.equal(wake1.sandbox_id, 'demo1')
    console.log('STEP_2_BRIDGE_AUTH_AND_WAKE_OK', wake1.sandbox_id)

    if (endpoint) {
      const payload = Buffer.from('artifact-usage-probe')
      const signed = await req('/_ac/api/artifacts/presign', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: randomUUID(), name: 'probe.bin', bytes: payload.length, sha256: hash('sha256', payload),
        }),
      })
      assert.equal(signed.status, 200)
      const { method, url, headers } = await signed.json()
      assert.equal(method, 'PUT')
      assert.equal(new URL(url).origin, endpoint)
      const summary = async () => (await req('/_ac/api/account/summary')).json()
      assert.equal((await summary()).storage.artifactsBytes, 0)
      const upload = await fetch(url, { method, headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      assert.equal(upload.status, 200)
      const account = await summary()
      assert.equal(account.storage.artifactsBytes, payload.length)
      assert.equal(account.sandboxes[0].artifactCount, 1)
      assert.equal((await governance.clusterOverview()).artifactsS3Bytes, payload.length)
      assert.equal((await governance.listSandboxes())[0]?.artifactsS3Bytes, payload.length)
      console.log('ARTIFACT_USAGE_OK', payload.length)
    }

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

    // 5. Real DSH turn executing Shell tool (creating report.txt and .check).
    const original = await rpc('workspace/create', { path: active1.handle.workDir })
    assert.equal(original.created, false)
    const workspaceId = original.workspace.id ?? original.workspace.workspaceId
    assert.ok(workspaceId)
    const created = await rpc<{ sessionId: string }>('session/create', { workspaceId })
    const sessionId = created.sessionId
    async function shellTurn(text: string) {
      const { cursor } = await rpc<{ cursor: number }>('session/state', { sessionId })
      const { accepted } = await rpc<{ accepted: boolean }>('session/prompt', {
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text }],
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
      assert.ok(combined.includes('DONE_WITH_REAL_SHELL'), `Unexpected DSH output: ${combined.slice(0, 400)}`)
    }
    await shellTurn(`Run shell to write ${MARKER} to report.txt and read it back.`)
    assert.ok(mockLlm.stats.keyMatched, 'Real upstream key must only be added by ModelProxy')
    assert.ok(mockLlm.stats.sawShellTool, 'DSH must advertise shell tool to model')
    const localReport = await fs.readFile(path.join(active1.handle.workDir, 'report.txt'), 'utf8')
    assert.equal(localReport.trim(), MARKER)
    console.log('STEP_4_REAL_SHELL_AND_KEY_ISOLATION_OK', { calls: mockLlm.stats.calls })

    // 6. Sleep (graceful stop; local dev workspace stays on disk).
    const sleepRes = await req('/_ac/api/sleep', { method: 'POST', headers: { origin } })
    assert.equal(sleepRes.status, 200)
    const sleepData = (await sleepRes.json()) as { state: string }
    assert.equal(sleepData.state, 'sleeping')
    console.log('STEP_5_SLEEP_OK')

    // 7. Wake sandbox #2 -> verify persisted report.txt, .check, and native DSH session list.
    const wake2Res = await req('/_ac/api/wake', { method: 'POST', headers: { origin } })
    assert.equal(wake2Res.status, 200)
    const wake2 = (await wake2Res.json()) as { sandbox_id: string }
    assert.equal(wake2.sandbox_id, wake1.sandbox_id)
    const active2 = pool.getActive('demo1')
    assert.ok(active2)
    assert.notEqual(active1.handle.id, active2.handle.id)
    assert.equal(active2.handle.workDir, active1.handle.workDir)
    const rebound = await rpc('workspace/create', { path: active2.handle.workDir })
    assert.equal(rebound.created, false)
    assert.equal(rebound.workspace.id ?? rebound.workspace.workspaceId, workspaceId)
    const restoredReport = await fs.readFile(path.join(active2.handle.workDir, 'report.txt'), 'utf8')
    assert.equal(restoredReport.trim(), MARKER)
    await fs.access(path.join(active2.handle.workDir, '.check'))

    const listRes = await rpc<{ items: Array<{ sessionId: string }> }>('session/list', {}, '_request')
    assert.ok(
      listRes.items.some((i) => i.sessionId === sessionId),
      'Persisted DSH session missing from session/list',
    )
    await shellTurn('Copy report.txt to continued.txt and read it back.')
    assert.equal((await fs.readFile(path.join(active2.handle.workDir, 'continued.txt'), 'utf8')).trim(), MARKER)
    console.log('STEP_6_RESTART_PERSISTENCE_OK', { sandbox_id: wake2.sandbox_id })

    // 8. Native DSH offline scheduled wake + auto-recycle.
    await governance.upsertUserPolicy('demo1', { scheduleEnabled: true, idlePauseSec: 2 })
    const task = await rpc<{ id: string; status: string }>('schedule/create', {
      title: 'Native offline wake',
      prompt: 'Read the project summary.',
      timing: { kind: 'after', after_seconds: 11 },
      target: { kind: 'session', sessionId },
    })
    assert.equal(task.status, 'active')
    const before = mockLlm.stats.calls
    const sleep2Res = await req('/_ac/api/sleep', { method: 'POST', headers: { origin } })
    assert.equal(sleep2Res.status, 200)
    const logoutRes = await req('/_ac/logout', { method: 'POST', headers: { origin } })
    assert.equal(logoutRes.status, 303)
    assert.equal(pool.getStatus('demo1').state, 'sleeping')
    assert.equal(sessions.getUserState('demo1').activeCount, 0)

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
    console.log('STEP_7_OFFLINE_WAKE_AND_AUTO_RECYCLE_OK')
    console.log('LOCAL_E2E_OK')
  } finally {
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
