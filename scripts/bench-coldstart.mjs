#!/usr/bin/env node
/**
 * AresClaw Cloud — Real-Host Cold-Start, Pause-Wake & Plugin-Pruning Benchmark
 *
 * Zero external dependencies. Works on Windows (local Node) and Linux physical hosts / WSL.
 *
 * Modes:
 *   1) --mode local
 *      Directly benchmarks `@deepseek-ai/dsh --profile web` startup breakdown
 *      (dshStartMs / authMs / workspaceBindMs / sessionListMs / totalMs),
 *      with optional interleaved A/B patch comparison (Control C).
 *
 *   2) --mode gateway
 *      Benchmarks a live AresClaw Gateway end-to-end across Cold Start (UC-02c),
 *      Pause-Wake (UC-02b), Hot Direct (UC-02a), and Sleep/Pause (UC-06),
 *      reading exact server-side sub-stage timings from `/_ac/api/state` (`events[].elapsedMs`).
 *
 * Examples:
 *   # Local DSH baseline (5 warm runs + 1 warmup)
 *   node scripts/bench-coldstart.mjs --mode local --runs 5
 *
 *   # Local A/B comparison (Control C: full patch vs pruned patch)
 *   node scripts/bench-coldstart.mjs --mode local --runs 5 --patch guest/web.patch.yml --patch-b guest/web.standard.patch.yml
 *
 *   # Live Gateway / CubeSandbox benchmark (10 wake/hot/sleep cycles)
 *   node scripts/bench-coldstart.mjs --mode gateway --origin http://127.0.0.1:8787 --user alice --pass secret --runs 10
 *
 *   # Live Gateway pure cold-start with fresh disposable sandboxes (auto-cleaned)
 *   node scripts/bench-coldstart.mjs --mode gateway --origin http://127.0.0.1:8787 --user alice --pass secret --scenario cold-fresh --profile standard --runs 10
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    mode: 'local',
    runs: 5,
    warmup: 1,
    dsh: resolve(REPO_ROOT, 'template/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    patchesA: [],
    patchesB: [],
    compileCache: false,
    timeoutMs: 90_000,
    origin: 'http://127.0.0.1:8787',
    user: '',
    pass: '',
    cookie: '',
    sandboxId: '',
    profile: 'standard',
    scenario: 'wake-cycle', // wake-cycle | cold-fresh | hot-only
    sleepFirst: false,
    json: '',
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === '--mode') opts.mode = next()
    else if (a === '--runs') opts.runs = Number(next())
    else if (a === '--warmup') opts.warmup = Number(next())
    else if (a === '--dsh') opts.dsh = resolve(next())
    else if (a === '--patch' || a === '--patch-a') opts.patchesA.push(resolve(next()))
    else if (a === '--patch-b') opts.patchesB.push(resolve(next()))
    else if (a === '--compile-cache') opts.compileCache = true
    else if (a === '--timeout-ms') opts.timeoutMs = Number(next())
    else if (a === '--origin') opts.origin = next().replace(/\/+$/, '')
    else if (a === '--user') opts.user = next()
    else if (a === '--pass') opts.pass = next()
    else if (a === '--cookie') opts.cookie = next()
    else if (a === '--sandbox-id') {
      opts.sandboxId = next()
      if (!opts.sandboxId) throw new Error('Missing --sandbox-id value')
    } else if (a === '--profile') opts.profile = next()
    else if (a === '--scenario') opts.scenario = next()
    else if (a === '--sleep-first') opts.sleepFirst = true
    else if (a === '--json') opts.json = resolve(next())
    else throw new Error(`Unknown option: ${a}`)
  }
  if (!opts.patchesA.length) {
    const defaultPatch = resolve(REPO_ROOT, 'guest/web.patch.yml')
    if (existsSync(defaultPatch)) opts.patchesA.push(defaultPatch)
  }
  return opts
}

function printHelp() {
  console.log(`AresClaw Cloud Cold-Start & Wake Benchmark

Usage:
  node scripts/bench-coldstart.mjs --mode local [options]
  node scripts/bench-coldstart.mjs --mode gateway --origin <url> [options]

Common options:
  --mode <local|gateway>    Benchmark mode (default: local)
  --runs <N>                Measured iterations (default: 5)
  --warmup <N>              Warmup runs before measurement (default: 1)
  --timeout-ms <ms>         Per-run timeout in ms (default: 90000)
  --json <path>             Write raw JSON report to file

Local mode options (direct DSH web boot):
  --dsh <path>              Path to @deepseek-ai/dsh/lib/bin.js
  --patch <path>            Baseline --patch file (repeatable; default: guest/web.patch.yml)
  --patch-b <path>          Optional variant B --patch overlay (repeatable; layered AFTER --patch if needed, or standalone)
  --compile-cache           Pre-warm and enable NODE_COMPILE_CACHE across runs

Gateway mode options (live AresClaw + CubeSandbox):
  --origin <url>            Gateway base URL (default: http://127.0.0.1:8787)
  --user <name>             Password login username (/_ac/login)
  --pass <password>         Password login password
  --cookie <header>         Pre-authenticated Cookie header (alternative to --user/--pass)
  --sandbox-id <id>         Existing sandbox ID (default: user's default sandbox)
  --scenario <name>         wake-cycle | cold-fresh | hot-only (default: wake-cycle)
  --profile <code>          Profile code for cold-fresh sandboxes (default: standard)
  --sleep-first             Call /_ac/api/sleep before starting wake-cycle

Linux physical-host Control A/B/C checklist:
  Control A (Cold OS page cache): run 'sync && echo 3 | sudo tee /proc/sys/vm/drop_caches' before run 1
  Control B (1 vCPU vs 2 vCPU):   compare templates built with 1C vs 2C using --mode gateway --scenario cold-fresh
  Control C (Plugin pruning):     compare --patch guest/web.patch.yml vs --patch-b <pruned.patch.yml>`)
}

function pct(values, p) {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * p) - 1))
  return +s[idx].toFixed(1)
}

function stats(values) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
  if (!valid.length) return null
  const sum = valid.reduce((a, b) => a + b, 0)
  return {
    n: valid.length,
    min: +Math.min(...valid).toFixed(1),
    avg: +(sum / valid.length).toFixed(1),
    p50: pct(valid, 0.5),
    p90: pct(valid, 0.9),
    p95: pct(valid, 0.95),
    max: +Math.max(...valid).toFixed(1),
  }
}

function printStatsTable(title, metricMap) {
  console.log(`\n=== ${title} ===`)
  const header = `${'Metric'.padEnd(24)} ${'N'.padStart(3)} ${'Min'.padStart(8)} ${'Avg'.padStart(8)} ${'P50'.padStart(8)} ${'P90'.padStart(8)} ${'P95'.padStart(8)} ${'Max'.padStart(8)}`
  console.log(header)
  console.log('-'.repeat(header.length))
  for (const [name, vals] of Object.entries(metricMap)) {
    const st = stats(vals)
    if (!st) continue
    console.log(
      `${name.padEnd(24)} ${String(st.n).padStart(3)} ${`${st.min}ms`.padStart(8)} ${`${st.avg}ms`.padStart(8)} ${`${st.p50}ms`.padStart(8)} ${`${st.p90}ms`.padStart(8)} ${`${st.p95}ms`.padStart(8)} ${`${st.max}ms`.padStart(8)}`,
    )
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

async function runLocalOnce(opts, label, patchFiles, compileCacheDir) {
  const dir = await mkdtemp(join(tmpdir(), 'ares-dsh-bench-'))
  const workDir = join(dir, 'project')
  const dshHome = join(dir, '.dsh-cloud')
  await mkdir(workDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  const port = await freePort()

  const env = {
    ...process.env,
    CI: '1',
    NO_COLOR: '1',
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_HOME: dshHome,
  }
  if (compileCacheDir) env.NODE_COMPILE_CACHE = compileCacheDir
  else delete env.NODE_COMPILE_CACHE

  const args = [opts.dsh, '--profile', 'web']
  for (const p of patchFiles) args.push('--patch', p)
  args.push('--no-open', '--host', '127.0.0.1', '--port', String(port))

  const t0 = performance.now()
  const child = spawn(process.execPath, args, { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let launchPath = ''
  try {
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`DSH startup timeout (${opts.timeoutMs}ms)\nOUT: ${stdout.slice(-400)}\nERR: ${stderr.slice(-400)}`))
      }, opts.timeoutMs)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
        const m = /dsh web: http:\/\/[0-9.]+:\d+(\/\?token=[A-Za-z0-9_-]+)/.exec(stdout)
        if (m) {
          launchPath = m[1]
          clearTimeout(timer)
          resolveReady()
        }
      })
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
      child.once('exit', (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`DSH exited early (code=${code})\nOUT: ${stdout.slice(-400)}\nERR: ${stderr.slice(-400)}`))
      })
    })
    const tReady = performance.now()

    const base = `http://127.0.0.1:${port}`
    const authRes = await fetch(base + launchPath, { redirect: 'manual' })
    const cookie = authRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    await authRes.body?.cancel()
    const tAuth = performance.now()

    const htmlRes = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' })
    const htmlText = await htmlRes.text()
    const tHtml = performance.now()

    const wsRes = await fetch(base + '/api/workspace/create', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'bench-ws',
        method: 'workspace/create',
        payload: { args: { request: { path: workDir } } },
      }),
    })
    await wsRes.text()
    const tWs = performance.now()

    const sessRes = await fetch(base + '/api/session/list', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'bench-sess',
        method: 'session/list',
        payload: { args: { _request: {} } },
      }),
    })
    await sessRes.text()
    const tSess = performance.now()

    const stderrLines = stderr.trim() ? stderr.trim().split('\n') : []
    const inactiveWarn = stderrLines.some((l) => l.includes('did not activate'))
    return {
      label,
      ok: htmlRes.ok && htmlText.includes('<html') && wsRes.ok && sessRes.ok && !inactiveWarn,
      http: { auth: authRes.status, html: htmlRes.status, ws: wsRes.status, sess: sessRes.status },
      inactiveWarn,
      dshStartMs: +(tReady - t0).toFixed(1),
      authMs: +(tAuth - tReady).toFixed(1),
      htmlMs: +(tHtml - tAuth).toFixed(1),
      workspaceBindMs: +(tWs - tHtml).toFixed(1),
      sessionListMs: +(tSess - tWs).toFixed(1),
      totalMs: +(tSess - t0).toFixed(1),
      stderrPreview: stderrLines.slice(0, 6),
    }
  } finally {
    child.kill()
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 2000)),
    ])
    if (child.exitCode === null) child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runLocalMode(opts) {
  if (!existsSync(opts.dsh)) {
    throw new Error(`DSH binary not found at ${opts.dsh} (pass --dsh <path>)`)
  }
  const hasB = opts.patchesB.length > 0
  const cacheDir = opts.compileCache ? await mkdtemp(join(tmpdir(), 'ares-compile-cache-')) : null
  const samplesA = []
  const samplesB = []
  try {
    if (cacheDir) {
      spawnSync(process.execPath, [opts.dsh, '--help'], {
        env: { ...process.env, CI: '1', DSH_TELEMETRY_DISABLED: '1', NODE_COMPILE_CACHE: cacheDir },
        stdio: 'ignore',
      })
    }
    console.log(`[local] node=${process.version} dsh=${opts.dsh}`)
    console.log(`[local] variant A patches: ${opts.patchesA.join(', ') || '(none)'}`)
    if (hasB) console.log(`[local] variant B patches: ${opts.patchesB.join(', ')}`)
    console.log(`[local] warmup=${opts.warmup}, runs=${opts.runs}, compileCache=${Boolean(cacheDir)}\n`)

    for (let w = 1; w <= opts.warmup; w++) {
      const r = await runLocalOnce(opts, `warmup_A_${w}`, opts.patchesA, cacheDir)
      console.log(`warmup  A#${w}: start=${r.dshStartMs}ms auth=${r.authMs}ms ws=${r.workspaceBindMs}ms sess=${r.sessionListMs}ms total=${r.totalMs}ms`)
      if (hasB) {
        const rb = await runLocalOnce(opts, `warmup_B_${w}`, opts.patchesB, cacheDir)
        console.log(`warmup  B#${w}: start=${rb.dshStartMs}ms auth=${rb.authMs}ms ws=${rb.workspaceBindMs}ms sess=${rb.sessionListMs}ms total=${rb.totalMs}ms`)
      }
    }

    for (let i = 1; i <= opts.runs; i++) {
      const ra = await runLocalOnce(opts, `A_${i}`, opts.patchesA, cacheDir)
      samplesA.push(ra)
      console.log(`run     A#${i}: start=${ra.dshStartMs}ms auth=${ra.authMs}ms html=${ra.htmlMs}ms ws=${ra.workspaceBindMs}ms sess=${ra.sessionListMs}ms total=${ra.totalMs}ms ok=${ra.ok}${ra.inactiveWarn ? ' WARN_INACTIVE' : ''}`)
      if (ra.inactiveWarn) console.log('  stderr:', ra.stderrPreview.join(' | '))
      if (hasB) {
        const rb = await runLocalOnce(opts, `B_${i}`, opts.patchesB, cacheDir)
        samplesB.push(rb)
        console.log(`run     B#${i}: start=${rb.dshStartMs}ms auth=${rb.authMs}ms html=${rb.htmlMs}ms ws=${rb.workspaceBindMs}ms sess=${rb.sessionListMs}ms total=${rb.totalMs}ms ok=${rb.ok}${rb.inactiveWarn ? ' WARN_INACTIVE' : ''}`)
        if (rb.inactiveWarn) console.log('  stderr:', rb.stderrPreview.join(' | '))
      }
    }

    const toMap = (arr) => ({
      dshStartMs: arr.map((x) => x.dshStartMs),
      authMs: arr.map((x) => x.authMs),
      htmlMs: arr.map((x) => x.htmlMs),
      workspaceBindMs: arr.map((x) => x.workspaceBindMs),
      sessionListMs: arr.map((x) => x.sessionListMs),
      totalMs: arr.map((x) => x.totalMs),
    })
    printStatsTable('Variant A (Baseline)', toMap(samplesA))
    if (hasB) {
      printStatsTable('Variant B (Candidate)', toMap(samplesB))
      const aStart = stats(samplesA.map((x) => x.dshStartMs))
      const bStart = stats(samplesB.map((x) => x.dshStartMs))
      const aTotal = stats(samplesA.map((x) => x.totalMs))
      const bTotal = stats(samplesB.map((x) => x.totalMs))
      if (aStart && bStart && aTotal && bTotal) {
        const dStart = +(bStart.avg - aStart.avg).toFixed(1)
        const pStart = +((dStart / aStart.avg) * 100).toFixed(1)
        const dTotal = +(bTotal.avg - aTotal.avg).toFixed(1)
        const pTotal = +((dTotal / aTotal.avg) * 100).toFixed(1)
        console.log(`\nDelta (B vs A): dshStart avg ${dStart >= 0 ? '+' : ''}${dStart}ms (${pStart >= 0 ? '+' : ''}${pStart}%) | total avg ${dTotal >= 0 ? '+' : ''}${dTotal}ms (${pTotal >= 0 ? '+' : ''}${pTotal}%)`)
      }
    }
    return { mode: 'local', node: process.version, patchesA: opts.patchesA, patchesB: opts.patchesB, samplesA, samplesB }
  } finally {
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function loginGateway(opts) {
  if (opts.cookie) return opts.cookie
  if (!opts.user) {
    // Try auto-login / health check first
    const probe = await fetch(`${opts.origin}/_ac/api/state`, { redirect: 'manual' })
    if (probe.ok) return ''
    throw new Error('Gateway requires auth: pass --user <u1> --pass <p1> or --cookie <hdr>')
  }
  const body = new URLSearchParams({ user: opts.user, pass: opts.pass }).toString()
  const res = await fetch(`${opts.origin}/_ac/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: opts.origin,
    },
    body,
    redirect: 'manual',
  })
  const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0])
  await res.body?.cancel()
  if ((res.status !== 303 && res.status !== 200) || !cookies.length) {
    throw new Error(`Gateway login failed (status=${res.status})`)
  }
  return cookies.join('; ')
}

function sandboxPaths(sandboxId) {
  const id = encodeURIComponent(sandboxId)
  const selector = sandboxId ? '?sandbox_id=' + id : ''
  return {
    wake: '/_ac/api/wake' + selector,
    sleep: '/_ac/api/sleep' + selector,
    state: '/_ac/api/state' + selector,
    root: sandboxId ? '/w/' + id + '/' : '/',
  }
}

async function gwFetch(opts, cookie, path, init = {}) {
  const headers = {
    ...(cookie ? { cookie } : {}),
    origin: opts.origin,
    ...(init.headers || {}),
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs)
  const t0 = performance.now()
  try {
    const res = await fetch(`${opts.origin}${path}`, { ...init, headers, redirect: 'manual', signal: ac.signal })
    const text = await res.text()
    const elapsedMs = +(performance.now() - t0).toFixed(1)
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    return { status: res.status, ok: res.ok, elapsedMs, json, text }
  } finally {
    clearTimeout(timer)
  }
}

async function runGatewayMode(opts) {
  const health = await gwFetch(opts, '', '/_ac/health')
  if (!health.ok) throw new Error(`Gateway health check failed: status=${health.status} body=${health.text}`)
  console.log(`[gateway] origin=${opts.origin} health=${JSON.stringify(health.json)} scenario=${opts.scenario} runs=${opts.runs}`)
  const cookie = await loginGateway(opts)

  const results = []
  const stageBuckets = {}
  const recordStage = (name, val) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return
    ;(stageBuckets[name] ||= []).push(val)
  }

  if (opts.scenario === 'hot-only') {
    const paths = sandboxPaths(opts.sandboxId)
    await gwFetch(opts, cookie, paths.wake, { method: 'POST' })
    for (let i = 1; i <= opts.runs; i++) {
      const st = await gwFetch(opts, cookie, paths.state)
      const root = await gwFetch(opts, cookie, paths.root)
      results.push({ run: i, stateMs: st.elapsedMs, stateStatus: st.status, rootMs: root.elapsedMs, rootStatus: root.status })
      recordStage('hot.stateMs', st.elapsedMs)
      recordStage('hot.rootMs', root.elapsedMs)
      console.log(`hot#${i}: state=${st.elapsedMs}ms (${st.status}) root=${root.elapsedMs}ms (${root.status})`)
    }
    printStatsTable('Hot Direct Latency (UC-02a)', stageBuckets)
    return { mode: 'gateway', scenario: opts.scenario, results, stageBuckets }
  }

  if (opts.scenario === 'cold-fresh') {
    for (let i = 1; i <= opts.runs; i++) {
      const sandboxName = `bench-cold-${Date.now()}-${i}`
      const created = await gwFetch(opts, cookie, '/_ac/api/sandboxes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: sandboxName, profileCode: opts.profile }),
      })
      if (!created.ok || !created.json?.sandbox_id) {
        throw new Error(`create sandbox failed: status=${created.status} body=${created.text}`)
      }
      const sandboxId = created.json.sandbox_id
      const paths = sandboxPaths(sandboxId)
      try {
        const wake = await gwFetch(opts, cookie, paths.wake, { method: 'POST' })
        const st = await gwFetch(opts, cookie, paths.state)
        const readyEv = (st.json?.events || []).find((e) => e.type === 'dsh-ready' || e.type === 'sandbox-resumed')
        const breakdown = readyEv?.elapsedMs || {}
        recordStage('cold.wallMs', wake.elapsedMs)
        for (const [k, v] of Object.entries(breakdown)) recordStage(`cold.${k}`, v)
        results.push({ run: i, sandbox_id: sandboxId, status: wake.status, wallMs: wake.elapsedMs, eventType: readyEv?.type || null, breakdown })
        console.log(`cold#${i} (${sandboxId}): wall=${wake.elapsedMs}ms event=${readyEv?.type || 'none'} breakdown=${JSON.stringify(breakdown)}`)
      } finally {
        await gwFetch(opts, cookie, paths.sleep, { method: 'POST' }).catch(() => {})
        await gwFetch(opts, cookie, `/_ac/api/sandboxes/${encodeURIComponent(sandboxId)}`, { method: 'DELETE' }).catch(() => {})
      }
    }
    printStatsTable(`Pure Cold-Start Breakdown (${opts.profile})`, stageBuckets)
    return { mode: 'gateway', scenario: opts.scenario, results, stageBuckets }
  }

  // Default: wake-cycle (wake -> hot probe -> sleep)
  const paths = sandboxPaths(opts.sandboxId)
  if (opts.sleepFirst) {
    const sl = await gwFetch(opts, cookie, paths.sleep, { method: 'POST' })
    console.log(`[gateway] initial sleep: status=${sl.status} wall=${sl.elapsedMs}ms state=${sl.json?.state}`)
  }

  for (let i = 1; i <= opts.runs; i++) {
    const beforeState = await gwFetch(opts, cookie, paths.state)
    const prevSandboxState = beforeState.json?.sandbox?.state || 'unknown'
    const lastEvAt = beforeState.json?.events?.[0]?.at ?? 0

    const wake = await gwFetch(opts, cookie, paths.wake, { method: 'POST' })
    const afterWake = await gwFetch(opts, cookie, paths.state)
    const newEvents = (afterWake.json?.events || []).filter((e) => e.at > lastEvAt)
    const readyEv = newEvents.find((e) => e.type === 'dsh-ready' || e.type === 'sandbox-resumed')
    const wakeKind = readyEv?.type === 'sandbox-resumed' ? 'resume' : 'cold'
    const wakeBreakdown = readyEv?.elapsedMs || {}

    const hotRoot = await gwFetch(opts, cookie, paths.root)
    const sleep = await gwFetch(opts, cookie, paths.sleep, { method: 'POST' })
    const afterSleep = await gwFetch(opts, cookie, paths.state)
    const pauseEv = (afterSleep.json?.events || []).find((e) => e.at > lastEvAt && e.type === 'sandbox-paused')

    recordStage(`${wakeKind}.wallMs`, wake.elapsedMs)
    for (const [k, v] of Object.entries(wakeBreakdown)) recordStage(`${wakeKind}.${k}`, v)
    recordStage('hot.rootMs', hotRoot.elapsedMs)
    recordStage('sleep.wallMs', sleep.elapsedMs)
    if (pauseEv?.elapsedMs?.pause != null) recordStage('sleep.pauseMs', pauseEv.elapsedMs.pause)

    const row = {
      run: i,
      fromState: prevSandboxState,
      wakeKind,
      wakeStatus: wake.status,
      wakeWallMs: wake.elapsedMs,
      wakeBreakdown,
      hotRootMs: hotRoot.elapsedMs,
      sleepWallMs: sleep.elapsedMs,
      afterSleepState: sleep.json?.state || afterSleep.json?.sandbox?.state,
      pauseMs: pauseEv?.elapsedMs?.pause ?? null,
    }
    results.push(row)
    console.log(
      `cycle#${i} [${prevSandboxState}->${wakeKind}]: wake=${wake.elapsedMs}ms ${JSON.stringify(wakeBreakdown)} | hot=${hotRoot.elapsedMs}ms | sleep(${row.afterSleepState})=${sleep.elapsedMs}ms`,
    )
  }

  printStatsTable('Gateway Lifecycle Breakdown (Cold / Pause-Wake / Hot / Sleep)', stageBuckets)
  return { mode: 'gateway', scenario: opts.scenario, results, stageBuckets }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }
  const report = opts.mode === 'gateway'
    ? await runGatewayMode(opts)
    : await runLocalMode(opts)
  if (opts.json) {
    await writeFile(opts.json, JSON.stringify({ generatedAt: new Date().toISOString(), ...report }, null, 2), 'utf8')
    console.log(`\nWrote JSON report: ${opts.json}`)
  }
}

main().catch((err) => {
  console.error('BENCH_ERROR:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
