/**
 * Phase 2 live Alibaba Cloud FC Agent Sandbox comprehensive verification script.
 * Requires E2B_API_KEY (and optional E2B_TEMPLATE, DEEPSEEK_API_KEY, MINIMAX_CN_API_KEY, E2B_DOMAIN).
 */
import assert from 'node:assert/strict'
import https from 'node:https'
import { randomBytes, randomUUID } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { AliyunE2BRuntime } from '../src/runtime/aliyun-e2b.js'
import { serviceHeaders } from '../src/proxy/sandbox-service.js'
import { authenticateDsh, dshRpc, ensureWorkspaceBound } from '../src/proxy/dsh-client.js'
import { inspectWorkspaceTarZst } from '../src/storage/archive.js'
import type { SandboxHandle } from '../src/runtime/types.js'

async function rpcCall<T = any>(
  handle: SandboxHandle,
  cookie: string,
  method: string,
  request: Record<string, unknown>,
  argKey = 'request',
): Promise<T> {
  const url = handle.serviceUrl.replace(/\/+$/, '') + `/api/${method}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...serviceHeaders(handle),
      cookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method,
      payload: { args: { [argKey]: request } },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
  })
  assert.equal(res.status, 200, `RPC ${method} HTTP ${res.status}`)
  const env = (await res.json()) as { result?: { ok?: boolean; value?: T; error?: unknown } }
  assert.equal(env.result?.ok, true, `RPC ${method} error: ${JSON.stringify(env.result?.error)}`)
  return env.result!.value as T
}

async function runTurn(
  handle: SandboxHandle,
  cookie: string,
  sessionId: string,
  prompt: string,
): Promise<string> {
  const { cursor } = await rpcCall<{ cursor: number }>(handle, cookie, 'session/state', { sessionId })
  const { accepted } = await rpcCall<{ accepted: boolean }>(handle, cookie, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: prompt }],
  })
  assert.equal(accepted, true)
  let after = cursor
  let out = ''
  for (let i = 0; i < 12; i++) {
    const res = await rpcCall<{
      reason: 'idle' | 'input-required' | 'timeout'
      state?: { cursor?: number; running?: boolean; pendingInput?: string[] }
      output?: { records?: unknown[] }
    }>(handle, cookie, 'session/wait', {
      sessionId,
      afterSeq: after,
      timeoutMs: 25_000,
      maxMessages: 50,
    })
    out += JSON.stringify(res.output?.records ?? [])
    if (res.reason === 'input-required') {
      throw new Error(`DSH requested interactive input: ${JSON.stringify(res.state?.pendingInput)}`)
    }
    after = res.state?.cursor ?? after
    if (res.reason === 'idle' && !res.state?.running) break
  }
  return out
}

async function main(): Promise<void> {
  process.env.ARES_MODE = 'aliyun-e2b'
  const config = loadConfig()
  if (!config.e2b) throw new Error('Missing E2B config')

  const runtime = new AliyunE2BRuntime({
    config: config.e2b,
    ttlMs: config.sandboxTtlMs,
    guestDir: config.guestDir,
  })
  const control = runtime.control
  const recall = 'MEM_' + randomBytes(5).toString('hex')
  const marker = `CLOUD_E2E_${randomBytes(4).toString('hex')}`

  const t0 = Date.now()
  const sb1 = await runtime.create('probe-user', { deferStart: true })
  let releasedFirst = false
  let sb2: SandboxHandle | null = null
  try {
    console.log('SB1_CREATED', { id: sb1.id, ms: Date.now() - t0 })

    // 1. Private service rejects unauthenticated callers.
    const unauth = await fetch(`${sb1.serviceUrl}/`)
    assert.equal(unauth.status, 403, 'Service must reject unauthenticated callers')
    await unauth.body?.cancel()

    // 2. Confirm real API keys are NOT inside sandbox env or processes.
    const meta1 = sb1.meta as { sandbox: { commands: { run: (cmd: string, opts?: Record<string, unknown>) => Promise<{ stdout: string }> } } }
    const envCheck = await meta1.sandbox.commands.run(
      'python3 -c "import os,glob; bad=0; print(\'KEYS_CHECK_OK\' if not any(k in os.environ for k in (\'DEEPSEEK_API_KEY\',\'MINIMAX_CN_API_KEY\',\'E2B_API_KEY\')) else \'LEAK\')"',
      { timeoutMs: 10_000 },
    )
    assert.ok(envCheck.stdout.includes('KEYS_CHECK_OK'), `Unexpected env check: ${envCheck.stdout}`)

    // 3. Start full native DSH web & verify WS 101.
    const ready1 = await control.startDshAndWait(sb1, 60_000)
    assert.equal(ready1.ready, true)
    assert.ok(ready1.launchPath)
    assert.ok(ready1.dshPid, 'DSH PID must be reported')
    assert.equal((await control.startDshAndWait(sb1)).dshPid, ready1.dshPid)
    const portCheck = await meta1.sandbox.commands.run(
      "python3 -c \"import socket; print([socket.socket().connect_ex(('127.0.0.1',3080)) != 0]);\"; if pgrep -f '^(/[^ ]*/)?node .*bridge[.]mjs' >/dev/null; then exit 1; fi",
      { user: 'user', timeoutMs: 6000 },
    )
    assert.match(portCheck.stdout, /True/)
    console.log('DIRECT_DSH_NO_BRIDGE_3080_CLOSED_PID_REUSED')
    console.log('SB1_DSH_READY', { ms: Date.now() - t0, pid: ready1.dshPid })

    // Verify DSH process holds only per-sandbox placeholders (never real API keys).
    const procEnvCheck = await meta1.sandbox.commands.run(
      `python3 -c "import sys; raw=open('/proc/${ready1.dshPid}/environ','rb').read().split(b'\\0'); env=dict(x.decode('utf-8','replace').split('=',1) for x in raw if b'=' in x); ds=env.get('DEEPSEEK_API_KEY',''); mm=env.get('MINIMAX_CN_API_KEY',''); print('DS_OK' if (not '${config.e2b.deepseekApiKey ? '1' : ''}' or ds.startswith('AC_DS_')) else 'DS_BAD'); print('MM_OK' if (not '${config.e2b.minimaxApiKey ? '1' : ''}' or mm.startswith('AC_MM_')) else 'MM_BAD')"`,
      { timeoutMs: 10_000 },
    )
    assert.ok(procEnvCheck.stdout.includes('DS_OK'), `Unexpected DEEPSEEK placeholder check: ${procEnvCheck.stdout}`)
    assert.ok(procEnvCheck.stdout.includes('MM_OK'), `Unexpected MINIMAX placeholder check: ${procEnvCheck.stdout}`)
    console.log('SB1_PLACEHOLDER_ENV_OK')
    if (config.e2b.template !== 'code-interpreter-v1') {
      const security = await meta1.sandbox.commands.run(
        `awk '/^(Uid|NoNewPrivs):/ { print $1, $2 }' /proc/${ready1.dshPid}/status`,
      )
      assert.match(security.stdout, /^Uid: [1-9]\d*$/m, 'DSH must be unprivileged')
      assert.match(security.stdout, /^NoNewPrivs: 1$/m, 'DSH and child tools must not gain privileges')
      console.log('SB1_DSH_NONROOT_OK')
    }

    const cookie1 = await authenticateDsh(sb1, ready1.launchPath)
    const workspaceId = await ensureWorkspaceBound(sb1, cookie1, '我的云空间')

    await new Promise<void>((resolve, reject) => {
      const target = new URL(`${sb1.serviceUrl}/api/remote.mux`)
      const req = https.request(target, {
        headers: {
          ...serviceHeaders(sb1),
          cookie: cookie1,
          upgrade: 'websocket',
          connection: 'upgrade',
          'sec-websocket-version': '13',
          'sec-websocket-key': randomBytes(16).toString('base64'),
        },
      })
      req.on('upgrade', (r, sock) => {
        try {
          assert.equal(r.statusCode, 101)
          sock.destroy()
          resolve()
        } catch (err) {
          sock.destroy()
          reject(err)
        }
      })
      req.on('response', (r) => reject(new Error(`WS upgrade failed HTTP ${r.statusCode}`)))
      req.on('error', reject)
      req.end()
    })
    console.log('SB1_WS_101_OK')

    // 4. Real turns (DeepSeek + MiniMax if keys configured) + Bash file I/O.
    const { sessionId } = await rpcCall<{ sessionId: string }>(sb1, cookie1, 'session/create', { workspaceId })
    console.log('SB1_SESSION', { sessionId, workDir: sb1.workDir, dshHome: sb1.dshHome })
    if (config.e2b.deepseekApiKey) {
      await runTurn(
        sb1,
        cookie1,
        sessionId,
        `请用 bash 工具在当前工作区 ${sb1.workDir} 创建 report.txt（内容写入 ${marker}），读回确认，普通文件即可。另外请记住只在聊天中出现的口令 ${recall}，勿把口令写入文件。最后只回复 DONE_DS。`,
      )
      const check1 = await meta1.sandbox.commands.run(
        `cat ${sb1.workDir}/report.txt`,
        { user: 'user', timeoutMs: 10_000 },
      )
      assert.equal(check1.stdout.trim(), marker)
      console.log('SB1_DEEPSEEK_PLAIN_FILE_OK')
    }
    if (config.e2b.minimaxApiKey && process.env.ARES_CHECK_MINIMAX !== '0') {
      await dshRpc(sb1, cookie1, 'session/selectModel', {
        request: { sessionId, provider: 'minimax-cn', model: 'MiniMax-M4' },
      })
      const mmOut = await runTurn(
        sb1,
        cookie1,
        sessionId,
        '请将“MM”、“CLOUD”、“OK”三段用下划线拼接后直接回复结果，不要加引号或多余文字。',
      )
      assert.ok(mmOut.includes('MM_CLOUD_OK'), `MiniMax turn failed: ${mmOut.slice(-1000)}`)
      console.log('SB1_MINIMAX_OK')
    }

    // 5. Graceful stop & export archives.
    await control.stopDsh(sb1)
    console.log('SB1_STOP_OK')
    const [wsArchive, dshArchive] = await Promise.all([
      control.exportArchive(sb1, 'workspace'),
      control.exportArchive(sb1, 'dsh-state'),
    ])
    const exportedFiles = inspectWorkspaceTarZst(wsArchive).map((f) => f.path)
    console.log('SB1_EXPORTED', { wsBytes: wsArchive.byteLength, dshBytes: dshArchive.byteLength, fileCount: exportedFiles.length, sample: exportedFiles.slice(0, 8) })
    if (config.e2b.deepseekApiKey) {
      assert.ok(exportedFiles.includes('report.txt'), `Exported workspace missing report.txt: ${exportedFiles.join(',')}`)
    }

    // 6. Destroy sandbox #1 (confirms 404).
    await runtime.destroy(sb1)
    releasedFirst = true
    console.log('SB1_DESTROYED_404', { id: sb1.id })

    // 7. Create sandbox #2, restore archives, verify files & session/list!
    const t1 = Date.now()
    sb2 = await runtime.create('probe-user', { deferStart: true })
    assert.notEqual(sb2.id, sb1.id)
    await control.importArchive(sb2, 'workspace', wsArchive, true)
    await control.importArchive(sb2, 'dsh-state', dshArchive, true)
    const ready2 = await control.startDshAndWait(sb2, 60_000)
    assert.ok(ready2.launchPath)
    const cookie2 = await authenticateDsh(sb2, ready2.launchPath)
    const list2 = await rpcCall<{ items: Array<{ sessionId: string }> }>(sb2, cookie2, 'session/list', {}, '_request')
    assert.ok(list2.items.some((i) => i.sessionId === sessionId), 'Session missing after cross-sandbox restore')
    if (config.e2b.deepseekApiKey) {
      const meta2 = sb2.meta as { sandbox: { commands: { run: (cmd: string, opts?: Record<string, unknown>) => Promise<{ stdout: string }> } } }
      const restored = await meta2.sandbox.commands.run(`cat ${sb2.workDir}/report.txt`, { timeoutMs: 10_000 })
      assert.ok(restored.stdout.includes(marker), `Restored report.txt mismatch: ${restored.stdout}`)
    }
    if (config.e2b.deepseekApiKey) {
      const resumed = await runTurn(sb2, cookie2, sessionId,
        '不要用工具，直接回复之前我让你记住的仅在聊天出现的口令（MEM_开头），不要回复文件内容。')
      assert.ok(resumed.includes(recall), 'Restored model did not recall the previous workspace marker')
      console.log('SB2_CONTEXT_RECALL_OK')
    }
    console.log('SB2_RESTORE_OK', { id: sb2.id, ms: Date.now() - t1 })
  } finally {
    if (sb2) { await runtime.destroy(sb2); console.log('SB2_DESTROYED_404') }
    if (!releasedFirst) await runtime.destroy(sb1)
  }
  console.log('ALIYUN_E2B_OK')
}

main().catch((err) => {
  console.error('ALIYUN_E2B_FAILED', String(err?.message).replace(/[A-Za-z0-9_-]{30,}/g,'[redacted]').slice(0,300))
  process.exit(1)
})
