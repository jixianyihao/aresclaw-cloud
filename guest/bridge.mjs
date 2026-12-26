import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { exportTarZstd, importTarZstd, fingerprint } from './archive.mjs'

const TOKEN_ENV = process.env.ARES_BRIDGE_TOKEN ?? ''
if (!/^[a-f0-9]{64}$/.test(TOKEN_ENV)) {
  console.error('ARES_BRIDGE_TOKEN must be a 64-character hex string')
  process.exit(1)
}
const BRIDGE_TOKEN = Buffer.from(TOKEN_ENV, 'utf8')
delete process.env.ARES_BRIDGE_TOKEN

const MODEL_API_KEY = process.env.ARES_MODEL_API_KEY
const MODEL_BASE_URL = process.env.ARES_MODEL_BASE_URL
const MINIMAX_API_KEY = process.env.ARES_MINIMAX_API_KEY
const MINIMAX_BASE_URL = process.env.ARES_MINIMAX_BASE_URL
const EXTRA_CA_CERTS = process.env.ARES_EXTRA_CA_CERTS
const DSH_PERMISSION_MODE = process.env.ARES_DSH_PERMISSION_MODE
delete process.env.ARES_MODEL_API_KEY
delete process.env.ARES_MODEL_BASE_URL
delete process.env.ARES_MINIMAX_API_KEY
delete process.env.ARES_MINIMAX_BASE_URL
delete process.env.ARES_EXTRA_CA_CERTS
delete process.env.ARES_DSH_PERMISSION_MODE

const BRIDGE_HOST = process.env.ARES_BRIDGE_HOST || '0.0.0.0'
const BRIDGE_PORT = Number(process.env.ARES_BRIDGE_PORT ?? '3080')
const DSH_PORT_REQ = Number(process.env.ARES_DSH_PORT ?? '3081')
const WORK_DIR = path.resolve(process.env.ARES_WORK_DIR || '/workspace/project')
const DSH_HOME = path.resolve(process.env.ARES_DSH_HOME || '/home/user/.dsh-cloud')
const DSH_BIN = process.env.ARES_DSH_BIN || '/opt/dsh/node_modules/.bin/dsh'
const NODE_BIN = process.env.ARES_NODE_BIN || process.execPath
const PATCH_PATH = process.env.ARES_PATCH_PATH || '/opt/aresclaw/web.patch.yml'
const DEFER_START = process.env.ARES_DEFER_START === '1'
const MAX_ARCHIVE_BYTES = Number(process.env.ARES_MAX_ARCHIVE_BYTES ?? String(100 * 1024 * 1024))
const DROP_UID = process.env.ARES_DROP_UID !== undefined && process.env.ARES_DROP_UID !== ''
  ? Number(process.env.ARES_DROP_UID)
  : undefined
const DROP_GID = process.env.ARES_DROP_GID !== undefined && process.env.ARES_DROP_GID !== ''
  ? Number(process.env.ARES_DROP_GID)
  : undefined

fs.mkdirSync(WORK_DIR, { recursive: true, mode: 0o700 })
fs.mkdirSync(DSH_HOME, { recursive: true, mode: 0o700 })
maybeChownSync(WORK_DIR)
maybeChownSync(DSH_HOME)
maybeChownSync(path.dirname(DSH_HOME))

let dshChild = null
let dshPort = null
let launchPath = null
let dshReady = false
let dshExiting = false
let dshLastExitCode = null
let dshStderrTail = ''
let lifecycleChain = Promise.resolve()

function maybeChownSync(target) {
  if (typeof process.getuid === 'function' && process.getuid() === 0 && DROP_UID !== undefined && DROP_GID !== undefined) {
    try {
      fs.chownSync(target, DROP_UID, DROP_GID)
    } catch {
      // Ignore chown errors on read-only or virtual filesystems.
    }
  }
}

async function chownTree(rootDir) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0 || DROP_UID === undefined || DROP_GID === undefined) {
    return
  }
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    try {
      await fsp.chown(dir, DROP_UID, DROP_GID)
      const entries = await fsp.readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
        } else {
          await fsp.lchown(full, DROP_UID, DROP_GID).catch(() => {})
        }
      }
    } catch {
      // Ignore entries removed concurrently.
    }
  }
}

function authorized(req) {
  const provided = req.headers['x-ares-token']
  if (typeof provided !== 'string') return false
  const buf = Buffer.from(provided, 'utf8')
  return buf.byteLength === BRIDGE_TOKEN.byteLength && timingSafeEqual(buf, BRIDGE_TOKEN)
}

function jsonReply(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function withLifecycle(fn) {
  const next = lifecycleChain.then(fn, fn)
  lifecycleChain = next.then(() => undefined, () => undefined)
  return next
}

function buildDshEnv() {
  const home = path.dirname(DSH_HOME)
  const basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin'
  const nodeDir = path.dirname(NODE_BIN)
  const pathParts = basePath.split(path.delimiter).filter(Boolean)
  const effectivePath = nodeDir && pathParts[0] !== nodeDir
    ? [nodeDir, ...pathParts.filter((p) => p !== nodeDir)].join(path.delimiter)
    : basePath
  const env = {
    ...process.platform === 'win32' ? { SystemRoot:process.env.SystemRoot, USERPROFILE:home, TEMP:os.tmpdir(),TMP:os.tmpdir() } : {},
    HOME: home,
    DSH_HOME,
    PATH: effectivePath,
    LANG: process.env.LANG || 'C.UTF-8',
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    DSH_TELEMETRY_DISABLED: '1',
    CI: '1',
    NO_COLOR: '1',
  }
  if (process.env.ARES_DSH_COMPILE_CACHE) env.NODE_COMPILE_CACHE = process.env.ARES_DSH_COMPILE_CACHE
  if (MODEL_API_KEY) env.DEEPSEEK_API_KEY = MODEL_API_KEY
  if (MODEL_BASE_URL) env.DEEPSEEK_BASE_URL = MODEL_BASE_URL
  if (MINIMAX_API_KEY) env.MINIMAX_CN_API_KEY = MINIMAX_API_KEY
  if (MINIMAX_BASE_URL) env.MINIMAX_CN_BASE_URL = MINIMAX_BASE_URL
  if (EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = EXTRA_CA_CERTS
  if (DSH_PERMISSION_MODE) env.DSH_PERMISSION_MODE = DSH_PERMISSION_MODE
  return env
}

function spawnDsh() {
  if (dshChild && dshChild.exitCode === null && dshChild.signalCode === null) {
    return { started: false, pid: dshChild.pid ?? null }
  }
  dshPort = null
  launchPath = null
  dshReady = false
  dshExiting = false
  dshStderrTail = ''

  const args = [
    '--preserve-symlinks',
    DSH_BIN,
    '--profile',
    'web',
    '--patch',
    PATCH_PATH,
    '--no-open',
    '--host',
    '127.0.0.1',
    '--port',
    String(DSH_PORT_REQ),
  ]

  const opts = {
    cwd: WORK_DIR,
    env: buildDshEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0 && DROP_UID !== undefined && DROP_GID !== undefined) {
    opts.uid = DROP_UID
    opts.gid = DROP_GID
  }

  const child = spawn(NODE_BIN, args, opts)
  dshChild = child

  let stdoutBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    while (true) {
      const idx = stdoutBuf.indexOf('\n')
      if (idx < 0) break
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, '')
      stdoutBuf = stdoutBuf.slice(idx + 1)
      const match = line.match(/^dsh web: (http:\/\/127\.0\.0\.1:(\d+)(\/\?token=[A-Za-z0-9_-]+))(?:\s|$)/)
      if (match) {
        dshPort = Number(match[2])
        launchPath = match[3]
        dshReady = true
        console.log(`DSH_READY ${JSON.stringify({ pid: child.pid ?? null, port: dshPort })}`)
      }
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    const sanitized = chunk.replace(/token=[A-Za-z0-9_-]+/g, 'token=[redacted]')
    dshStderrTail = (dshStderrTail + sanitized).slice(-2000)
  })

  child.once('error', (err) => {
    console.error('DSH_SPAWN_ERROR', err.message)
    if (dshChild === child) {
      dshChild = null
      dshReady = false
      dshExiting = false
      dshPort = null
      launchPath = null
    }
  })

  child.once('exit', (code, signal) => {
    dshLastExitCode = code ?? (signal ? 128 : 0)
    if (dshChild === child) {
      dshChild = null
      dshReady = false
      dshExiting = false
      dshPort = null
      launchPath = null
    }
    console.log(`DSH_EXIT ${JSON.stringify({ code, signal })}`)
  })

  return { started: true, pid: child.pid ?? null }
}

async function stopDsh() {
  const child = dshChild
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    dshChild = null
    dshReady = false
    dshExiting = false
    dshPort = null
    launchPath = null
    return { exited: true, code: dshLastExitCode ?? 0 }
  }
  dshReady = false
  dshExiting = true
  const exited = new Promise((resolve) => {
    child.once('exit', (code) => resolve(code ?? 0))
  })
  try {
    child.kill('SIGTERM')
  } catch {
    return { exited: true, code: 0 }
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }, 10_000)
  killTimer.unref()
  const code = await exited
  clearTimeout(killTimer)
  return { exited: true, code }
}

function proxyHeaders(req, ws) {
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase()
    if (key === 'x-ares-token' || key === 'connection' || key === 'keep-alive') continue
    if (v !== undefined) headers[key] = v
  }
  const targetHost = `127.0.0.1:${dshPort}`
  headers.host = targetHost
  headers['sec-fetch-site'] = 'same-origin'
  if (headers.origin) headers.origin = `http://${targetHost}`
  if (ws) {
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
  }
  return headers
}

function sendReadiness(res) {
  return jsonReply(res, 200, {
    ready: dshReady,
    dshPid: dshChild?.pid ?? null,
    dshPort,
    launchPath,
    exiting: dshExiting,
    lastExitCode: dshLastExitCode,
    workDir: WORK_DIR,
    dshHome: DSH_HOME,
    stderrTail: dshReady ? '' : dshStderrTail,
  })
}

async function handleControl(req, res, pathname, searchParams) {
  if (pathname === '/_bridge/ready' && req.method === 'GET') {
    return sendReadiness(res)
  }
  if (pathname === '/_bridge/start-dsh' && req.method === 'POST') {
    const result = await withLifecycle(async () => spawnDsh())
    if (searchParams.get('wait') === '1') {
      const deadline = Date.now() + 6000
      while (!dshReady && dshChild && Date.now() < deadline && !res.destroyed) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      if (dshReady) return sendReadiness(res)
    }
    return jsonReply(res, 200, result)
  }
  if (pathname === '/_bridge/stop-dsh' && req.method === 'POST') {
    const result = await withLifecycle(stopDsh)
    return jsonReply(res, 200, result)
  }
  if (pathname === '/_bridge/fingerprint' && req.method === 'GET') {
    return jsonReply(res, 200, await fingerprint(WORK_DIR, DSH_HOME))
  }
  if (pathname === '/_bridge/export/workspace' && req.method === 'GET') {
    res.setHeader('content-type', 'application/zstd')
    res.setHeader('cache-control', 'no-store')
    return exportTarZstd(res, WORK_DIR, true)
  }
  if (pathname === '/_bridge/export/dsh-state' && req.method === 'GET') {
    res.setHeader('content-type', 'application/zstd')
    res.setHeader('cache-control', 'no-store')
    return exportTarZstd(res, DSH_HOME, false)
  }
  if (pathname === '/_bridge/import/workspace' && req.method === 'POST') {
    if (dshChild && dshChild.exitCode === null) {
      return jsonReply(res, 409, { error: 'Stop DSH before importing workspace' })
    }
    const clean = searchParams.get('clean') === '1'
    const result = await importTarZstd(req, WORK_DIR, clean, MAX_ARCHIVE_BYTES)
    await chownTree(WORK_DIR)
    return jsonReply(res, 200, result)
  }
  if (pathname === '/_bridge/import/dsh-state' && req.method === 'POST') {
    if (dshChild && dshChild.exitCode === null) {
      return jsonReply(res, 409, { error: 'Stop DSH before importing DSH state' })
    }
    const clean = searchParams.get('clean') === '1'
    const result = await importTarZstd(req, DSH_HOME, clean, MAX_ARCHIVE_BYTES)
    await chownTree(DSH_HOME)
    return jsonReply(res, 200, result)
  }
  return jsonReply(res, 404, { error: 'Unknown bridge route' })
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) {
    return jsonReply(res, 403, { error: 'Forbidden' })
  }
  const url = new URL(req.url || '/', 'http://bridge.local')
  if (url.pathname.startsWith('/_bridge/')) {
    try {
      await handleControl(req, res, url.pathname, url.searchParams)
    } catch (err) {
      console.error('BRIDGE_CONTROL_ERROR', url.pathname, err instanceof Error ? err.message : String(err))
      if (!res.headersSent) jsonReply(res, 500, { error: err instanceof Error ? err.message : 'Bridge error' })
      else res.destroy()
    }
    return
  }

  if (!dshReady || !dshPort) {
    return jsonReply(res, 503, { error: 'DSH is not ready' })
  }

  const upstream = http.request({
    host: '127.0.0.1',
    port: dshPort,
    path: req.url || '/',
    method: req.method,
    headers: proxyHeaders(req, false),
  })
  upstream.on('response', (upRes) => {
    const outHeaders = { ...upRes.headers }
    if (typeof outHeaders.location === 'string') {
      outHeaders.location = outHeaders.location.replace(`http://127.0.0.1:${dshPort}/`, '/')
    }
    res.writeHead(upRes.statusCode ?? 502, outHeaders)
    upRes.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) jsonReply(res, 502, { error: 'Upstream DSH unavailable' })
    else res.destroy()
  })
  res.once('close', () => {
    if (!res.writableFinished) upstream.destroy()
  })
  req.pipe(upstream)
})

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy())
  if (!authorized(req) || !dshReady || !dshPort) {
    socket.destroy()
    return
  }
  const upstream = http.request({
    host: '127.0.0.1',
    port: dshPort,
    path: req.url || '/',
    method: 'GET',
    headers: proxyHeaders(req, true),
  })
  upstream.on('upgrade', (upRes, remote, rest) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\n')
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      socket.write(`${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`)
    }
    socket.write('\r\n')
    if (rest.length > 0) socket.write(rest)
    if (head.length > 0) remote.write(head)
    remote.on('error', () => socket.destroy())
    remote.on('close', () => socket.destroy())
    socket.on('close', () => remote.destroy())
    socket.pipe(remote).pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
  upstream.on('response', (upRes) => {
    upRes.resume()
    socket.destroy()
  })
  upstream.end()
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  server.close()
  await stopDsh()
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })

server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : BRIDGE_PORT
  if (!DEFER_START) spawnDsh()
  console.log(`BRIDGE_READY ${JSON.stringify({ host: BRIDGE_HOST, port: actualPort, workDir: WORK_DIR, dshHome: DSH_HOME, deferStart: DEFER_START })}`)
})
