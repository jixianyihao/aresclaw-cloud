import { it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import type { SandboxHandle } from '../src/runtime/types.js'
import { EnvdControl } from '../src/runtime/envd-control.js'
import { envdRelay, initEnvdAccess } from '../src/runtime/cubesandbox.js'
import { serviceHeaders } from '../src/proxy/sandbox-service.js'
import { allowedWebPath } from '../src/proxy/reverse-proxy.js'

const handle: SandboxHandle = {
  id: 'fixture', cubeSandboxId: 'fixture', user: 'demo', provider: 'cubesandbox',
  serviceToken: 'traffic-token', serviceUrl: 'https://3081-example.invalid',
  workDir: '/root/workspace', dshHome: '/root/.dsh',
  createdAt: 0, renewedAt: 0,
}

it('authenticates the service independently from envd and refuses an unprotected endpoint', () => {
  assert.deepEqual(serviceHeaders(handle), {
    'e2b-sandbox-id': 'fixture', 'e2b-sandbox-port': '3081',
    'e2b-traffic-access-token': 'traffic-token', origin: handle.serviceUrl, 'sec-fetch-site': 'same-origin',
  })
  assert.throws(() => serviceHeaders({ ...handle, serviceToken: '' }), /Missing/)
  assert.deepEqual(serviceHeaders({ ...handle, provider: 'local' }), { 'x-ares-token': 'traffic-token' })
})

it('keeps CubeProxy HTTP and WebSocket requests on the DSH port', () => {
  const cube: SandboxHandle = {
    ...handle, id: 'full-id', sandboxId: 'sb-demo', cubeSandboxId: 'full-id',
    provider: 'cubesandbox', serviceUrl: 'http://ac-cube-proxy',
  }
  const headers = serviceHeaders(cube)
  assert.equal(headers['e2b-sandbox-id'], 'full-id')
  assert.equal(headers['e2b-sandbox-port'], '3081')
  assert.equal(headers.origin, cube.serviceUrl)
  assert.throws(() => serviceHeaders({ ...cube, cubeSandboxId: undefined }), /route/)
  for (const path of ['/sandbox/id/49983/', '/a/../sandbox/id/49983', '/%73andbox%2fid/49983/', '//sandbox/id/49983/']) {
    assert.equal(allowedWebPath(cube, path), false)
  }
  for (const path of ['/', '/api/remote.mux', '/api/session/list', '/plugins/??a&rev=aa', '/?ref=/sandbox']) {
    assert.equal(allowedWebPath(cube, path), true)
  }
})

it('starts one DSH per instance and waits for a complete login address across stdout chunks', async () => {
  let calls = 0
  const control = new EnvdControl()
  const sandbox = {
    commands: {
      async run(cmd: string, opts: {onStdout: (data: string) => void; user: string; cwd: string; timeoutMs: number}) {
        calls++
        assert.ok(cmd.includes(' HOME=/root USER=root LOGNAME=root '))
        assert.deepEqual(cmd.match(/ PATH=\S+/g), [' PATH=/opt/node/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'])
        assert.ok(cmd.includes(' DSH_HOME=' + handle.dshHome + ' '))
        assert.ok(cmd.includes('saved=' + handle.dshHome + '/agent-skills\n'))
        assert.match(cmd, /--port 3081 --trusted-host 3081-example.invalid/)
        assert.doesNotMatch(cmd, /bridge|traffic-token|3080/)
        assert.equal(opts.user, 'root')
        assert.equal(opts.cwd, '/root/workspace')
        assert.equal(opts.timeoutMs, 0)
        opts.onStdout('dsh web: http://192.0.2.1:3081/?token=first')
        opts.onStdout('_second\n')
        return {pid: 234, wait: () => new Promise(() => {}), disconnect: async () => {}}
      },
    },
  }
  control.attach(handle, sandbox as Sandbox, {})
  const [first, next] = await Promise.all([control.startDshAndWait(handle), control.startDshAndWait(handle)])
  assert.equal(first, next)
  assert.equal(first.launchPath, '/?token=first_second')
  assert.equal(calls, 1)
  control.detach(handle)
  assert.throws(() => control.startDshAndWait(handle), /not attached/)
})

it('locks guest envd via POST /init and forwards X-Access-Token through envdRelay', async () => {
  const seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = []
  let failOnce = true
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString('utf8')
    seen.push({ method: req.method, url: req.url, headers: req.headers, body })
    if (req.url === '/init') {
      if (failOnce) {
        failOnce = false
        res.writeHead(503).end()
        return
      }
      res.writeHead(204).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== 'string')
  const proxyUrl = `http://127.0.0.1:${addr.port}`

  const relay = await envdRelay(proxyUrl)
  try {
    await initEnvdAccess(proxyUrl, 'sb-123', 'traffic-tok', 'envd-secret-token')
    assert.equal(seen.length, 2)
    assert.equal(seen[1]!.headers['e2b-sandbox-id'], 'sb-123')
    assert.equal(seen[1]!.headers['e2b-sandbox-port'], '49983')
    assert.equal(seen[1]!.headers['e2b-traffic-access-token'], 'traffic-tok')
    assert.deepEqual(JSON.parse(seen[1]!.body), {
      accessToken: 'envd-secret-token',
      defaultUser: 'root',
      defaultWorkdir: '/root/workspace',
    })

    // Before attach, relay rejects requests.
    assert.equal((await fetch(relay.sandboxUrl + '/envs')).status, 400)

    relay.attach({ sandboxId: 'sb-123', trafficAccessToken: 'traffic-tok' }, 'envd-secret-token')
    // Relay blocks reinitialization and alternate usernames, including duplicates.
    assert.equal((await fetch(relay.sandboxUrl + '/init', { method: 'POST' })).status, 403)
    assert.equal((await fetch(relay.sandboxUrl + '/files?username=user')).status, 403)
    assert.equal((await fetch(relay.sandboxUrl + '/files?username=root&username=other')).status, 403)

    const ok = await fetch(relay.sandboxUrl + '/files?username=root&path=/root/workspace/a.txt', {
      headers: { 'x-api-key': 'should-strip' },
    })
    assert.equal(ok.status, 200)
    const forwarded = seen.at(-1)!
    assert.equal(forwarded.headers['x-access-token'], 'envd-secret-token')
    assert.equal(forwarded.headers.authorization, 'Basic ' + Buffer.from('root:').toString('base64'))
    assert.equal(forwarded.headers['e2b-sandbox-id'], 'sb-123')
    assert.equal(forwarded.headers['e2b-sandbox-port'], '49983')
    assert.equal(forwarded.headers['e2b-traffic-access-token'], 'traffic-tok')
    assert.equal(forwarded.headers['x-api-key'], undefined)
  } finally {
    relay.close()
    upstream.close()
  }
})
