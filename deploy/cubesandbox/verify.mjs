import { readFileSync as read } from 'node:fs'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import http from 'node:http'
import assert from 'node:assert/strict'
import { Sandbox } from 'e2b'
import { AccountSandboxPool } from '../../dist/runtime/pool.js'
import { DSH_HOME, EnvdControl, GUEST_USER } from '../../dist/runtime/envd-control.js'
import { S3Storage } from '../../dist/storage/s3.js'
import { dshRpc } from '../../dist/proxy/dsh-client.js'
const apiKey = read('/run/cube-api-key/key', 'utf8').trim()
const apiUrl = 'http://ac-cube-api:3000'
const proxy = 'http://ac-cube-proxy'
const template = process.env.CUBE_TEMPLATE || 'ac-dsh-web'
const ttl = 360000
const user = 'poc-' + randomBytes(6).toString('hex')
const marker = 'ARES_' + randomBytes(6).toString('hex')
const control = new EnvdControl('./guest')
const config = {
  endpoint: 'http://ac-cube-minio:9000',
  region: 'us-east-1',
  bucket: 'ac-poc-archives',
  prefix: 'runs/' + user + '/',
  forcePathStyle: true,
  accessKeyId: 'ac-check',
  secretAccessKey: read('/run/ac-check/password', 'utf8').trim(),
}
const s3 = new S3Storage(config)
const live = new Set()
const short = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10)
const api = async (path) =>
  fetch(apiUrl + path, { headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(12000) })
const guest = { user: GUEST_USER, cwd: '/workspace/project', timeoutMs: 15000 }
// The PoC uses ClusterIP and header routing. No wildcard DNS or credentials in the browser.
// This harness handles only synthetic data on a dedicated test release.
const runtime = {
  provider: 'cubesandbox',
  control,
  async create() {
    const t = Date.now()
    const h = {
      user,
      provider: this.provider,
      workDir: guest.cwd,
      dshHome: DSH_HOME,
      listeners: [],
    }
    async function listen(port) {
      const srv = http.createServer((req, res) => {
        if (!h.box || !req.url.startsWith('/') || req.headers.host !== '127.0.0.1:' + srv.address().port)
          return res.writeHead(400).end()
        const headers = {
          ...req.headers,
          'e2b-sandbox-id': h.box.sandboxId,
          'e2b-sandbox-port': String(port),
          'e2b-traffic-access-token': h.serviceToken,
        }
        delete headers['x-api-key']
        delete headers.authorization
        // This envd uses the Basic username as the Unix identity. Omission defaults to root.
        if (port === 49983) {
          const usernames = new URL(req.url, 'http://localhost').searchParams.getAll('username')
          if (usernames.some((name) => name !== guest.user)) return res.writeHead(403).end()
          headers.authorization = 'Basic ' + Buffer.from(guest.user + ':').toString('base64')
        }
        const p = http.request(proxy, { path: req.url, headers, method: req.method }, (r) => {
          res.writeHead(r.statusCode, r.headers)
          r.pipe(res)
        })
        p.on('error', (e) => res.destroy(e))
        res.on('close', () => p.destroy())
        req.pipe(p)
      })
      srv.listen(0, '127.0.0.1')
      await once(srv, 'listening')
      h.listeners.push(srv)
      return 'http://127.0.0.1:' + srv.address().port
    }
    live.add(h)
    h.serviceUrl = await listen(3081)
    const sandboxUrl = await listen(49983)
    const box = (h.box = await Sandbox.create(template, {
      apiKey,
      apiUrl,
      sandboxUrl,
      domain: 'sandbox.ares.test',
      timeoutMs: ttl,
      secure: true,
      network: { allowPublicTraffic: false },
      allowInternetAccess: false,
      requestTimeoutMs: 60000,
      httpVersion: '1.1',
      retries: 0,
    }))
    h.createdAt = h.renewedAt = Date.now()
    h.startupMs = { create: h.createdAt - t }
    h.id = h.cubeSandboxId = box.sandboxId
    h.serviceToken = box.trafficAccessToken
    assert.ok(h.serviceToken)
    console.log('CREATE', h.startupMs.create, 'ms', 'separate envd token', Boolean(box.envdAccessToken))
    await box.setTimeout(ttl)
    const probe = proxy + '/sandbox/' + box.sandboxId + '/49983/health'
    assert.equal((await fetch(probe)).status, 403)
    assert.equal(
      (await fetch(probe, { headers: { 'e2b-traffic-access-token': h.serviceToken } })).status,
      204,
    )
    const uid = await box.commands.run('id -un; id -u; id -g; echo "$HOME"; /opt/node/bin/node -v', guest)
    assert.match(uid.stdout, /^aresclaw\n1000\n1000\n\/home\/aresclaw\nv24\./)
    console.log('PROXY_OK aresclaw UID=1000')
    await box.files.write(
      '/home/aresclaw/test-model.mjs',
      read(new URL('./test-model.mjs', import.meta.url), 'utf8'),
      { user: guest.user },
    )
    const model = await box.commands.run('exec /opt/node/bin/node /home/aresclaw/test-model.mjs', {
      ...guest,
      envs: { MARKER: marker },
      background: true,
      timeoutMs: 0,
      retainOutput: false,
    })
    await model.disconnect()
    control.attach(h, box, {
      RES_OPTIONS: 'attempts:0',
      DEEPSEEK_API_KEY: 'test-only',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:18818/anthropic',
    })
    return h
  },
  async extend(h) {
    await h.box.setTimeout(ttl)
    return true
  },
  async destroy(h) {
    try {
      if (h.box) {
        await h.box.kill({ requestTimeoutMs: 20000 })
        for (let i = 0; i < 18; i++) {
          if ((await api('/sandboxes/' + h.box.sandboxId)).status === 404) {
            console.log('DESTROY_CONFIRMED', 404)
            live.delete(h)
            return
          }
          await sleep(450)
        }
        throw Error('No deletion confirmation')
      }
    } finally {
      for (const s of h.listeners) {
        s.closeAllConnections()
        s.close()
      }
      control.detach(h)
    }
  },
}
const pool = new AccountSandboxPool({
  runtime,
  storage: s3,
  getUserSessionState: () => ({ activeCount: 0, lastActiveAt: 0 }),
  idleTimeoutMs: 300000,
  syncIntervalMs: 60000,
  renewIntervalMs: 60000,
})
async function verifyWeb({ handle: h, dshCookie: cookie }) {
  const headers = {
    host: new URL(h.serviceUrl).host,
    origin: h.serviceUrl,
    cookie,
    'e2b-sandbox-id': h.box.sandboxId,
    'e2b-sandbox-port': '3081',
    'e2b-traffic-access-token': h.serviceToken,
  }
  const html = await fetch(h.serviceUrl, { headers: { cookie } })
  assert.equal(html.status, 200)
  assert.ok((await html.text()).includes('<title>DeepSeek Harness</title>'))
  await new Promise((resolve, reject) => {
    const r = http.request(proxy + '/api/remote.mux', {
      headers: {
        ...headers,
        connection: 'upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    })
    r.setTimeout(10000, () => r.destroy(Error('WS timeout')))
    r.on('upgrade', (resp, s) => {
      s.destroy()
      if (resp.statusCode === 101) resolve()
      else reject(Error('WS ' + resp.statusCode))
    })
    r.on('error', reject)
    r.on('response', (res) => {
      res.resume()
      reject(Error('WS ' + res.statusCode))
    })
    r.end()
  })
  console.log('WEB_OK HTTP 200 WS 101', pool.getEvents(user).find((e) => e.type === 'dsh-ready').elapsedMs)
}
let active
const rpc = (method, request) => dshRpc(active.handle, active.dshCookie, method, { request })
async function turn(sessionId, text, expected = 'DONE_WITH_REAL_SHELL') {
  let { cursor } = await rpc('session/state', { sessionId })
  const { accepted } = await rpc('session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text }],
  })
  assert.ok(accepted)
  let output = ''
  for (let i = 0; i < 6; i++) {
    const w = await rpc('session/wait', { sessionId, afterSeq: cursor, timeoutMs: 15000, maxMessages: 30 })
    output += JSON.stringify(w)
    cursor = w.state.cursor
    if (w.reason === 'idle') break
  }
  assert.ok(output.includes(expected), 'missing reply ' + expected)
}
try {
  active = await pool.wake(user)
  await verifyWeb(active)
  const first = active.handle
  const { sessionId } = await rpc('session/create', {})
  await turn(sessionId, 'Use bash to write ' + marker + ' to report.txt and read it.')
  const checkFile = async () =>
    assert.equal(
      (await active.handle.box.files.read('/workspace/project/report.txt', { user: guest.user })).trim(),
      marker,
    )
  await checkFile()
  const again = await pool.wake(user)
  assert.ok(again.handle === first)
  const pid = await control.startDshAndWait(first)
  const processIdentity = async () => {
    assert.ok(Number.isSafeInteger(pid.dshPid) && pid.dshPid > 1)
    const info = await first.box.commands.run(
      'set -e; cd /proc/' +
        pid.dshPid +
        '; grep -aq /opt/dsh/node_modules/.bin/dsh cmdline; grep -E "^Uid:[[:space:]]+1000[[:space:]]" status; cut -d " " -f 22 stat',
      guest,
    )
    return info.stdout
  }
  const before = await processIdentity()
  await turn(sessionId, 'Check again and confirm completion.', 'FOLLOWUP_PROVED')
  assert.equal(await processIdentity(), before)
  console.log('SHELL_FOLLOWUP_OK', short(sessionId), 'pid', pid.dshPid, 'file', short(marker))
  const m = await pool.sleep(user)
  assert.equal(m.revision, 1)
  console.log('ARCHIVE_OK', m.revision, m.workspaceBlob.bytes, m.dshStateBlob.bytes)
  active = await pool.wake(user)
  assert.notEqual(first.box.sandboxId, active.handle.box.sandboxId)
  await verifyWeb(active)
  await checkFile()
  const sessions = await dshRpc(active.handle, active.dshCookie, 'session/list', { _request: {} })
  assert.ok(sessions.items.some((s) => s.sessionId === sessionId))
  await turn(sessionId, 'Continue this session after restore.', 'RESTORED_FOLLOWUP_PROVED')
  console.log('RESTORE_OK', short(sessionId), short(marker))
  const restored = await pool.sleep(user)
  assert.equal(restored.revision, 2)
  console.log('CUBE_WSL_E2E_OK')
} catch (e) {
  for (let err = e; err; err = err.cause)
    console.error(
      err.name,
      err.message?.replace(/([a-zA-Z0-9_-]{20,}|token=\S+)/g, '[redacted]').slice(0, 300),
    )
  process.exitCode = 1
} finally {
  for (const h of live) await runtime.destroy(h)
}
