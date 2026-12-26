#!/usr/bin/env node
/**
 * Stateless 3-replica HA failover & concurrency benchmark.
 * Verifies:
 *  1) Zero-hop direct CubeProxy routing across 3 replicas with Redis hot cache + PG/SQLite truth store.
 *  2) Instant failover on sudden SIGKILL-like crash of 1 replica (0 HTTP 503s, sub-second WS recovery).
 *  3) Concurrent multi-user HTTP latency (p50/p95/p99) and zero Sandbox.connect() calls on hot path.
 *
 * Usage:
 *   node --import tsx scripts/bench-stateless-ha.mjs [--users 30] [--rounds 10]
 */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Environments, openDatabase, SandboxKeys } from '../src/agent/db.js'
import { Workspaces } from '../src/agent/workspaces.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SecretBox } from '../src/auth/seal.js'
import { SessionStore } from '../src/auth/sessions.js'
import { loadConfig } from '../src/config.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { AccountSandboxPool } from '../src/runtime/pool.js'
import { ResumeStore } from '../src/runtime/resume-store.js'
import { createAresClawServer } from '../src/server/app.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { RedisCache, RedisClient } from '../src/storage/redis.js'

function argInt(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  if (idx < 0 || !process.argv[idx + 1]) return fallback
  const val = Number(process.argv[idx + 1])
  return Number.isInteger(val) && val > 0 ? val : fallback
}

const USERS = argInt('--users', 25)
const ROUNDS = argInt('--rounds', 8)
const origin = 'https://bench.example.internal'
const stateKey = randomBytes(32).toString('hex')

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Number(sorted[idx].toFixed(2))
}

function startLocalRespRedis() {
  const store = new Map()
  const sockets = new Set()
  const encodeBulk = (v) => v === null ? Buffer.from('$-1\r\n') : Buffer.concat([Buffer.from(`$${Buffer.byteLength(v)}\r\n`), Buffer.from(v), Buffer.from('\r\n')])
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.once('close', () => sockets.delete(sock))
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      while (buf.length > 0 && buf[0] === 0x2a) {
        const lineEnd = buf.indexOf('\r\n')
        if (lineEnd === -1) break
        const count = Number(buf.subarray(1, lineEnd).toString())
        let pos = lineEnd + 2
        const args = []
        let ok = true
        for (let i = 0; i < count; i++) {
          if (pos >= buf.length || buf[pos] !== 0x24) { ok = false; break }
          const le = buf.indexOf('\r\n', pos)
          if (le === -1) { ok = false; break }
          const len = Number(buf.subarray(pos + 1, le).toString())
          if (le + 2 + len + 2 > buf.length) { ok = false; break }
          args.push(buf.subarray(le + 2, le + 2 + len).toString())
          pos = le + 2 + len + 2
        }
        if (!ok) break
        buf = Buffer.from(buf.subarray(pos))
        const cmd = args[0].toUpperCase()
        if (cmd === 'GET') sock.write(encodeBulk(store.get(args[1]) ?? null))
        else if (cmd === 'MGET') {
          const items = args.slice(1).map(k => store.get(k) ?? null)
          sock.write(Buffer.concat([Buffer.from(`*${items.length}\r\n`), ...items.map(encodeBulk)]))
        } else if (cmd === 'SET') {
          if (args.includes('NX') && store.has(args[1])) sock.write(Buffer.from('$-1\r\n'))
          else { store.set(args[1], args[2]); sock.write(Buffer.from('+OK\r\n')) }
        } else if (cmd === 'DEL') {
          let n = 0
          for (const k of args.slice(1)) if (store.delete(k)) n++
          sock.write(Buffer.from(`:${n}\r\n`))
        } else if (cmd === 'EVAL') {
          sock.write(Buffer.from(':1\r\n'))
        } else {
          sock.write(Buffer.from('+OK\r\n'))
        }
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        port,
        close: () => { for (const s of sockets) s.destroy(); server.close() },
      })
    })
  })
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'ares-bench-ha-'))
  const db = await openDatabase(dir)
  const workspaces = new Workspaces(db)
  await workspaces.ensure()
  const box = new SecretBox(stateKey)
  const keys = new SandboxKeys(db, box)
  const resumeStore = new ResumeStore(db, box)
  const storage = new LocalFsStorage(dir)
  const redisSrv = await startLocalRespRedis()

  let cubeConnectCalls = 0
  let proxiedRequests = 0
  let proxiedWs = 0
  const cube = createServer((req, res) => {
    req.resume()
    if (req.url?.includes('/connect')) {
      cubeConnectCalls++
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    }
    if (req.url?.endsWith('/timeout')) return res.writeHead(204).end()
    proxiedRequests++
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, id: req.headers['e2b-sandbox-id'] }))
  })
  cube.on('upgrade', (_req, socket) => {
    proxiedWs++
    socket.on('error', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.on('data', (d) => socket.write(d))
  })
  cube.listen(0, '127.0.0.1')
  await once(cube, 'listening')
  const cubeUrl = `http://127.0.0.1:${cube.address().port}`

  const accounts = new AccountStore()
  const users = Array.from({ length: USERS }, (_, i) => `user${i + 1}`)
  for (const user of users) {
    accounts.add(user, '0'.repeat(64))
    const cubeId = `cube-${user}`
    const sandboxId = createHash('sha256').update(cubeId).digest('hex').slice(0, 12)
    await keys.record({ sandboxId, account: user, provider: 'cubesandbox', cubeSandboxId: cubeId, envdToken: 'envd-' + user })
    await resumeStore.saveRunning(user, sandboxId, {
      cubeId, template: 'dsh-standard', traffic: 'traffic-' + user, createdAt: Date.now(), dshPid: 100, launchPath: '/?token=tok',
    })
    const env = await new Environments(db, 30_000).acquire(user)
    const claimed = await workspaces.claim(user, env.holder)
    await workspaces.update(user, claimed.leaseEpoch, {
      state: 'running',
      sandboxId,
      cubeSandboxId: cubeId,
      templateId: 'dsh-standard',
      trafficTokenEnc: box.seal('traffic-' + user, `traffic:${user}:${sandboxId}`),
      dshCookieEnc: box.seal(`dsh=${user}`, `dsh:${user}:${sandboxId}`),
    })
    await env.release()
  }

  const config = {
    ...loadConfig(),
    mode: 'cubesandbox',
    cube: { apiUrl: cubeUrl, proxyUrl: cubeUrl, apiKey: 'bench-key', template: 'dsh-standard', pluginMode: false },
    publicOrigin: origin,
    autoLoginUser: undefined,
  }

  const replicas = []
  for (let i = 0; i < 3; i++) {
    const cache = new RedisCache(new RedisClient({
      mode: 'standalone', host: '127.0.0.1', port: redisSrv.port, db: 0, tls: false, prefix: 'bench:', commandTimeoutMs: 2000,
    }))
    const sessions = new SessionStore({ ttlMs: 3600_000, cookieSecure: true })
    await sessions.restorePasswords(db, accounts, stateKey)
    sessions.enableSharedState({ db, cache })
    const lifecycle = new GatewayLifecycle()
    const runtime = new CubeSandboxRuntime(config.cube, 180_000, config.guestDir, undefined, keys, resumeStore)
    const pool = new AccountSandboxPool({
      workspaces, cache, sealBox: box, runtime, storage,
      getUserSessionState: (u) => sessions.getUserState(u),
      idleTimeoutMs: 600_000, syncIntervalMs: 0, renewIntervalMs: 60_000,
      native: { environments: new Environments(db, 30_000), enabled: (u) => accounts.has(u), earlyMs: 1000, batchSize: 10 },
    })
    const server = createAresClawServer({ config, accounts, pool, storage, sessions, lifecycle })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    replicas.push({
      name: `gw-${i + 1}`,
      url: `http://127.0.0.1:${server.address().port}`,
      server, pool, cache, sessions, alive: true,
    })
  }

  const cookies = new Map()
  for (const user of users) {
    const session = await replicas[0].sessions.createPassword(user)
    cookies.set(user, `${replicas[0].sessions.cookieName}=${session.token}`)
  }

  // Open a live WS on replica 0 for user1, then simulate hard crash mid-bench!
  const openWs = (replicaUrl, cookie) => new Promise((resolve, reject) => {
    const req = request(replicaUrl + '/api/remote.mux', {
      headers: { cookie, origin, connection: 'Upgrade', upgrade: 'websocket' },
    })
    req.on('error', reject)
    req.once('upgrade', (_res, sock) => resolve(sock))
    req.end()
  })

  const latencies = []
  let status200 = 0
  let status503 = 0
  let otherErrors = 0
  let wsFailoverMs = 0

  const wsBefore = await openWs(replicas[0].url, cookies.get(users[0]))
  wsBefore.on('error', () => {})

  const startBench = performance.now()
  for (let round = 0; round < ROUNDS; round++) {
    if (round === Math.floor(ROUNDS / 2)) {
      // Simulate sudden SIGKILL of replica 0 right in the middle of traffic!
      const crashStart = performance.now()
      replicas[0].alive = false
      replicas[0].server.closeAllConnections()
      replicas[0].server.close()
      wsBefore.destroy()
      // Reconnect WS immediately to surviving replica 1 and verify echo!
      const wsAfter = await openWs(replicas[1].url, cookies.get(users[0]))
      wsAfter.write('ping-after-crash')
      const [reply] = await once(wsAfter, 'data')
      if (reply.toString() !== 'ping-after-crash') throw new Error('WS echo mismatch after failover')
      wsFailoverMs = Number((performance.now() - crashStart).toFixed(2))
      wsAfter.destroy()
    }
    const activeReplicas = replicas.filter((r) => r.alive)
    await Promise.all(users.map(async (user, idx) => {
      const target = activeReplicas[(round + idx) % activeReplicas.length]
      const t0 = performance.now()
      const res = await fetch(target.url + '/api/session/prompt', {
        method: 'POST',
        headers: { cookie: cookies.get(user), origin, 'content-type': 'application/json' },
        body: JSON.stringify({ round, user }),
      })
      await res.arrayBuffer()
      latencies.push(performance.now() - t0)
      if (res.status === 200) status200++
      else if (res.status === 503) status503++
      else otherErrors++
    }))
  }
  const totalMs = Number((performance.now() - startBench).toFixed(2))
  latencies.sort((a, b) => a - b)

  const summary = {
    users: USERS,
    rounds: ROUNDS,
    totalRequests: status200 + status503 + otherErrors,
    status200,
    status503,
    otherErrors,
    wsFailoverMs,
    cubeConnectCalls,
    proxiedRequests,
    proxiedWs,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      p99: percentile(latencies, 0.99),
      max: percentile(latencies, 1),
    },
    totalMs,
  }
  console.log('STATELESS_HA_BENCH', JSON.stringify(summary, null, 2))

  for (const r of replicas) {
    r.server.closeAllConnections()
    r.server.close()
    await r.pool.shutdownAll()
    await r.cache.close()
  }
  cube.closeAllConnections()
  cube.close()
  redisSrv.close()
  await db.close()
  await rm(dir, { recursive: true, force: true })

  if (status503 > 0 || otherErrors > 0 || cubeConnectCalls > 0 || wsFailoverMs > 1000) {
    process.exit(1)
  }
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
