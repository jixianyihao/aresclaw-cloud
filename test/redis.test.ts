import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import { it, type TestContext } from 'node:test'
import { loadRedisConfig, RedisCache, RedisClient } from '../src/storage/redis.js'

interface MockRedisState {
  store: Map<string, { value: string; expiresAt: number | null }>
  readonly: boolean
  silent?: boolean
  password?: string
  selectedDb: number
  commands: string[][]
}

function encodeBulk(val: string | null): Buffer {
  if (val === null) return Buffer.from('$-1\r\n')
  const buf = Buffer.from(val, 'utf8')
  return Buffer.concat([Buffer.from(`$${buf.byteLength}\r\n`), buf, Buffer.from('\r\n')])
}

function encodeArray(items: Array<string | null>): Buffer {
  return Buffer.concat([Buffer.from(`*${items.length}\r\n`), ...items.map(encodeBulk)])
}

function parseCommands(buf: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = []
  let pos = 0
  while (pos < buf.length) {
    if (buf[pos] !== 0x2a) break
    const lineEnd = buf.indexOf('\r\n', pos)
    if (lineEnd === -1) break
    const count = Number(buf.subarray(pos + 1, lineEnd).toString('utf8'))
    let cur = lineEnd + 2
    const args: string[] = []
    let complete = true
    for (let i = 0; i < count; i++) {
      if (cur >= buf.length || buf[cur] !== 0x24) { complete = false; break }
      const lenEnd = buf.indexOf('\r\n', cur)
      if (lenEnd === -1) { complete = false; break }
      const len = Number(buf.subarray(cur + 1, lenEnd).toString('utf8'))
      const start = lenEnd + 2
      if (start + len + 2 > buf.length) { complete = false; break }
      args.push(buf.subarray(start, start + len).toString('utf8'))
      cur = start + len + 2
    }
    if (!complete) break
    commands.push(args)
    pos = cur
  }
  return { commands, rest: buf.subarray(pos) }
}

async function startMockRedis(
  t: TestContext,
  opts: { password?: string; fragment?: boolean; sentinelMaster?: () => { host: string; port: number } } = {},
) {
  const state: MockRedisState = {
    store: new Map(),
    readonly: false,
    password: opts.password,
    selectedDb: 0,
    commands: [],
  }
  const writeReply = (sock: net.Socket, payload: Buffer) => {
    if (!opts.fragment) {
      sock.write(payload)
      return
    }
    // Split every reply into tiny chunks to verify streaming RESP2 parsing.
    for (let i = 0; i < payload.length; i += 2) {
      sock.write(payload.subarray(i, Math.min(payload.length, i + 2)))
    }
  }
  const getLive = (key: string): string | null => {
    const entry = state.store.get(key)
    if (!entry) return null
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      state.store.delete(key)
      return null
    }
    return entry.value
  }
  const sockets = new Set<net.Socket>()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.once('close', () => sockets.delete(sock))
    let buf: Buffer = Buffer.alloc(0)
    let authed = !state.password
    sock.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      const { commands, rest } = parseCommands(buf)
      buf = Buffer.from(rest)
      for (const args of commands) {
        state.commands.push(args)
        if (state.silent) continue
        const cmd = args[0]!.toUpperCase()
        if (cmd === 'AUTH') {
          if (args[1] === state.password) {
            authed = true
            writeReply(sock, Buffer.from('+OK\r\n'))
          } else {
            writeReply(sock, Buffer.from('-ERR invalid password\r\n'))
          }
          continue
        }
        if (!authed) {
          writeReply(sock, Buffer.from('-NOAUTH Authentication required.\r\n'))
          continue
        }
        if (cmd === 'SENTINEL' && args[1]?.toLowerCase() === 'get-master-addr-by-name') {
          const master = opts.sentinelMaster?.()
          if (master) writeReply(sock, encodeArray([master.host, String(master.port)]))
          else writeReply(sock, Buffer.from('*-1\r\n'))
          continue
        }
        if (cmd === 'SELECT') {
          state.selectedDb = Number(args[1])
          writeReply(sock, Buffer.from('+OK\r\n'))
          continue
        }
        if (cmd === 'PING') {
          writeReply(sock, Buffer.from('+PONG\r\n'))
          continue
        }
        if (cmd === 'ROLE') {
          const role = state.readonly ? 'slave' : 'master'
          writeReply(sock, Buffer.from(`*3\r\n$${role.length}\r\n${role}\r\n:0\r\n*0\r\n`))
          continue
        }
        if (cmd === 'CLIENT') {
          writeReply(sock, Buffer.from('+OK\r\n'))
          continue
        }
        if (state.readonly && ['SET', 'DEL', 'EVAL'].includes(cmd)) {
          writeReply(sock, Buffer.from('-READONLY You can\'t write against a read only replica.\r\n'))
          continue
        }
        if (cmd === 'GET') {
          writeReply(sock, encodeBulk(getLive(args[1]!)))
          continue
        }
        if (cmd === 'MGET') {
          writeReply(sock, encodeArray(args.slice(1).map(getLive)))
          continue
        }
        if (cmd === 'SET') {
          const key = args[1]!
          const val = args[2]!
          let nx = false
          let ttlMs: number | null = null
          for (let i = 3; i < args.length; i++) {
            const flag = args[i]!.toUpperCase()
            if (flag === 'NX') nx = true
            else if (flag === 'EX') ttlMs = Number(args[++i]) * 1000
            else if (flag === 'PX') ttlMs = Number(args[++i])
          }
          if (nx && getLive(key) !== null) {
            writeReply(sock, Buffer.from('$-1\r\n'))
          } else {
            state.store.set(key, { value: val, expiresAt: ttlMs ? Date.now() + ttlMs : null })
            writeReply(sock, Buffer.from('+OK\r\n'))
          }
          continue
        }
        if (cmd === 'DEL') {
          let removed = 0
          for (const key of args.slice(1)) if (state.store.delete(key)) removed++
          writeReply(sock, Buffer.from(`:${removed}\r\n`))
          continue
        }
        if (cmd === 'EVAL') {
          const script = args[1]!
          const key = args[3]!
          if (script.includes('INCR')) {
            const next = Number(getLive(key) ?? '0') + 1
            const ttlSec = Number(args[4])
            const prev = state.store.get(key)
            state.store.set(key, { value: String(next), expiresAt: next === 1 ? Date.now() + ttlSec * 1000 : (prev?.expiresAt ?? null) })
            writeReply(sock, Buffer.from(`:${next}\r\n`))
          } else if (script.includes('PEXPIRE')) {
            const token = args[4]!
            const ttlMs = Number(args[5])
            if (getLive(key) === token) {
              state.store.set(key, { value: token, expiresAt: Date.now() + ttlMs })
              writeReply(sock, Buffer.from(':1\r\n'))
            } else {
              writeReply(sock, Buffer.from(':0\r\n'))
            }
          } else if (script.includes('DEL')) {
            const token = args[4]!
            if (getLive(key) === token) {
              state.store.delete(key)
              writeReply(sock, Buffer.from(':1\r\n'))
            } else {
              writeReply(sock, Buffer.from(':0\r\n'))
            }
          } else {
            writeReply(sock, Buffer.from('-ERR unsupported script\r\n'))
          }
          continue
        }
        writeReply(sock, Buffer.from(`-ERR unknown command ${cmd}\r\n`))
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as net.AddressInfo).port
  const close = () => {
    for (const s of sockets) s.destroy()
    server.close()
  }
  t.after(close)
  return { host: '127.0.0.1', port, state, close }
}

it('parses standalone and sentinel Redis environment configurations cleanly', () => {
  assert.equal(loadRedisConfig({}), undefined)
  const standalone = loadRedisConfig({
    ARES_REDIS_URL: 'redis://:s3cr3t@127.0.0.1:6380/2',
    ARES_REDIS_PREFIX: 'gw',
  })!
  assert.equal(standalone.mode, 'standalone')
  assert.equal(standalone.host, '127.0.0.1')
  assert.equal(standalone.port, 6380)
  assert.equal(standalone.password, 's3cr3t')
  assert.equal(standalone.db, 2)
  assert.equal(standalone.prefix, 'gw:')

  const sentinel = loadRedisConfig({
    ARES_REDIS_SENTINEL_NODES: 's1.internal:26379, s2.internal:26379',
    ARES_REDIS_MASTER_NAME: 'mymaster',
    ARES_REDIS_PASSWORD: 'pw',
    ARES_REDIS_SENTINEL_PASSWORD: 'spw',
  })!
  assert.equal(sentinel.mode, 'sentinel')
  assert.equal(sentinel.masterName, 'mymaster')
  assert.deepEqual(sentinel.sentinels, [
    { host: 's1.internal', port: 26379 },
    { host: 's2.internal', port: 26379 },
  ])
})

it('handles AUTH, SELECT, fragmented RESP2 replies, route cache, activity MGET, rate limits and fenced locks', async (t) => {
  const redis = await startMockRedis(t, { password: 'secret', fragment: true })
  const client = new RedisClient({
    mode: 'standalone',
    host: redis.host,
    port: redis.port,
    password: 'secret',
    db: 3,
    tls: false,
    prefix: 'ares:',
    commandTimeoutMs: 2000,
  })
  const cache = new RedisCache(client)
  t.after(() => cache.close())

  // Route cache with UTF-8 + CRLF content
  const sealed = 'v1:中文\r\npayload'
  await cache.setRoute('alice', sealed, 30)
  assert.equal(await cache.getRoute('alice'), sealed)
  assert.equal(redis.state.selectedDb, 3)
  await cache.delRoute('alice')
  assert.equal(await cache.getRoute('alice'), null)

  // Activity heartbeats + batch MGET
  await cache.touchActivity('alice', 1700000001000, 600)
  await cache.touchActivity('bob', 1700000002000, 600)
  const activities = await cache.getActivities(['alice', 'charlie', 'bob'])
  assert.equal(activities.get('alice'), 1700000001000)
  assert.equal(activities.get('bob'), 1700000002000)
  assert.equal(activities.has('charlie'), false)

  // Atomic rate limit
  assert.equal(await cache.checkRateLimit('login:1.2.3.4', 2, 60), false)
  assert.equal(await cache.checkRateLimit('login:1.2.3.4', 2, 60), false)
  assert.equal(await cache.checkRateLimit('login:1.2.3.4', 2, 60), true)

  // Atomic leader lock: wrong token cannot renew or release
  assert.equal(await cache.tryAcquireLock('governance', 'pod-a', 10_000), true)
  assert.equal(await cache.tryAcquireLock('governance', 'pod-b', 10_000), false)
  assert.equal(await cache.tryAcquireLock('governance', 'pod-b', 10_000, 'throw'), false)
  assert.equal(await cache.renewLock('governance', 'pod-b', 10_000), false)
  assert.equal(await cache.renewLock('governance', 'pod-a', 10_000), true)
  await cache.releaseLock('governance', 'pod-b')
  assert.equal(await cache.tryAcquireLock('governance', 'pod-b', 10_000), false)
  await cache.releaseLock('governance', 'pod-a')
  assert.equal(await cache.tryAcquireLock('governance', 'pod-b', 10_000), true)
})

it('discovers master via Sentinel and automatically fails over on READONLY demotion', async (t) => {
  const masterA = await startMockRedis(t, { password: 'mpw' })
  const masterB = await startMockRedis(t, { password: 'mpw' })
  let activeMaster = { host: masterA.host, port: masterA.port }
  const sentinel = await startMockRedis(t, {
    password: 'spw',
    sentinelMaster: () => activeMaster,
  })
  const cache = new RedisCache(new RedisClient({
    mode: 'sentinel',
    sentinels: [{ host: sentinel.host, port: sentinel.port }],
    masterName: 'mymaster',
    password: 'mpw',
    sentinelPassword: 'spw',
    db: 0,
    tls: false,
    prefix: 'ares:',
    commandTimeoutMs: 2000,
  }))
  t.after(() => cache.close())

  await cache.setRoute('alice', 'v1:on-master-a', 30)
  assert.equal(await cache.getRoute('alice'), 'v1:on-master-a')

  // Simulate masterA demoted to READONLY replica and Sentinel promoting masterB.
  masterA.state.readonly = true
  activeMaster = { host: masterB.host, port: masterB.port }

  await cache.setRoute('alice', 'v1:on-master-b', 30)
  assert.equal(await cache.getRoute('alice'), 'v1:on-master-b')
  assert.equal(masterB.state.store.get('ares:route:alice')?.value, 'v1:on-master-b')
})

it('cuts off a silent Redis connection, admits one recovery probe and resumes normal traffic', async t => {
  const redis = await startMockRedis(t)
  const client = new RedisClient({
    mode: 'standalone', host: redis.host, port: redis.port, db: 0, tls: false, prefix: 'ares:', commandTimeoutMs: 150,
  })
  const cache = new RedisCache(client)
  t.after(() => cache.close())
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await cache.setRoute('alice', 'ready')
  await cache.setRoute('paused', 'stale')
  redis.state.commands.length = 0
  redis.state.silent = true
  const strictLock = () => cache.tryAcquireLock('oauth-refresh:alice', 'pod-a', 10_000, 'throw')
  const results = await Promise.all([cache.getRoute('alice'), cache.getActivity('alice'), cache.checkRateLimit('ip', 1, 60)])
  assert.deepEqual(results, [null, null, false])
  assert.equal(redis.state.commands.length, 3)
  await assert.rejects(strictLock(), /circuit open/)
  assert.equal(await cache.getString('key'), null)
  assert.equal(redis.state.commands.length, 3)

  t.mock.timers.tick(5000)
  await Promise.all([cache.getRoute('alice'), cache.getActivity('alice'), cache.setRoute('alice', 'ignored')])
  assert.equal(redis.state.commands.length, 4)
  redis.state.silent = false
  await cache.delRoute('paused')
  assert.equal(redis.state.store.has('ares:route:paused'), false)
  t.mock.timers.tick(4999)
  await assert.rejects(strictLock(), /circuit open/)
  t.mock.timers.tick(1)
  assert.equal(await cache.getRoute('alice'), 'ready')
  assert.equal(await strictLock(), true)
  assert.equal(await strictLock(), false)
  await assert.rejects(client.command(['INVALID']), /unknown command/)
  assert.equal(await client.command(['PING']), 'PONG')
})

it('degrades gracefully without throwing when Redis is unreachable', async (t) => {
  const temp = await startMockRedis(t)
  const deadPort = temp.port
  temp.close()
  const cache = new RedisCache(new RedisClient({
    mode: 'standalone',
    host: '127.0.0.1',
    port: deadPort,
    db: 0,
    tls: false,
    prefix: 'ares:',
    commandTimeoutMs: 200,
  }))
  t.after(() => cache.close())

  assert.equal(await cache.getRoute('alice'), null)
  await cache.setRoute('alice', 'v1:ignored', 30)
  assert.equal(await cache.getActivity('alice'), null)
  assert.equal(await cache.checkRateLimit('ip', 5, 60), false)
  assert.equal(await cache.tryAcquireLock('governance', 'pod-a', 1000), false)
  await assert.rejects(cache.tryAcquireLock('governance', 'pod-a', 1000, 'throw'), /circuit open/)
})
