import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { openDatabase, SandboxKeys } from '../src/agent/db.js'
import { SecretBox } from '../src/auth/seal.js'
import { loadHostDshCredentials } from '../src/auth/host-credentials.js'
import { ModelProxy } from '../src/proxy/model-proxy.js'

describe('loadHostDshCredentials', () => {
  it('parses quoted and unquoted entries under refs: and ignores foreign sections', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-cred-'))
    const file = path.join(tmp, '.credentials.yaml')
    try {
      await fs.writeFile(
        file,
        [
          'version: 1',
          '# comment line',
          'refs:',
          '  DEEPSEEK_API_KEY: ds-plain-123',
          '  MINIMAX_CN_API_KEY: "sk-cp-first-part-\\',
          '    second-part-456"',
          "  SINGLE_KEY: 'mm-single-456'",
          '  OTHER_KEY: "double-\\"789\\""',
          'records:',
          '  IGNORED_KEY: should-not-appear',
          '',
        ].join('\n'),
        'utf8',
      )
      const creds = loadHostDshCredentials(file)
      assert.deepEqual(creds, {
        DEEPSEEK_API_KEY: 'ds-plain-123',
        MINIMAX_CN_API_KEY: 'sk-cp-first-part-second-part-456',
        SINGLE_KEY: 'mm-single-456',
        OTHER_KEY: 'double-"789"',
      })
      assert.deepEqual(loadHostDshCredentials(path.join(tmp, 'missing.yaml')), {})
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('ModelProxy multi-provider routing', () => {
  it('keeps M4 available after the issuing gateway exits and rejects revoked VM credentials', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-m4-'))
    const db = await openDatabase(dir)
    const cubeKeys = new SandboxKeys(db, new SecretBox('ac'.repeat(32)))
    const cubeSandboxId = 'cube-vm-1'
    await cubeKeys.record({ sandboxId: 'sb-demo', provider: 'cubesandbox', cubeSandboxId, account: 'alice', envdToken: 'fixture' })
    const calls: string[] = []
    const upstream = http.createServer((req, res) => {
      calls.push(req.headers.authorization ?? '')
      req.resume()
      res.writeHead(200).end('ok')
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const port = (upstream.address() as { port: number }).port
    const providers = { 'minimax-cn': { upstreamBaseUrl: 'http://127.0.0.1:' + port, upstreamApiKey: 'model-key' } }
    const gateway = new ModelProxy({ providers })
    const token = gateway.issueToken('alice', cubeSandboxId, 'fixture')
    const wrong = gateway.issueToken('bob', cubeSandboxId, 'fixture')
    // A VM paused before the migration still carries its original model credential.
    const fingerprint = createHash('sha256').update(cubeSandboxId).digest('hex').slice(0, 12)
    const signature = createHmac('sha256', 'fixture')
      .update(JSON.stringify(['ac-model-v1', 'alice', fingerprint])).digest('hex').slice(0, 48)
    const legacy = 'ac_mp_' + fingerprint + '_' + signature
    gateway.revokeSandbox(cubeSandboxId)
    const relay = new ModelProxy({ providers, cubeKeys })
    t.after(async () => {
      await relay.stop()
      upstream.close()
      await db.close()
      await fs.rm(dir, { recursive: true, force: true })
    })
    await relay.start()
    const send = async (credential: string) => {
      const res = await fetch(relay.providerUrl('minimax-cn') + '/v1/messages', {
        method: 'POST', headers: { authorization: 'Bearer ' + credential }, body: '{}',
      })
      await res.text()
      return res.status
    }
    assert.equal(await send(wrong), 401)
    assert.equal(await send(token), 200)
    assert.equal(await send(legacy), 200)
    await cubeKeys.revoke(cubeSandboxId)
    assert.equal(await send(token), 401)
    assert.equal(await send(legacy), 401)
    assert.deepEqual(calls, ['Bearer model-key', 'Bearer model-key'])
  })

  it('routes /p/deepseek and /p/minimax-cn separately and mirrors auth header style', async () => {
    const seen: Array<{ path: string; xApiKey?: string; auth?: string; body: string }> = []
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      seen.push({
        path: req.url ?? '',
        xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const upPort = (upstream.address() as { port: number }).port

    const proxy = new ModelProxy({
      providers: {
        deepseek: { upstreamBaseUrl: `http://127.0.0.1:${upPort}/ds/anthropic`, upstreamApiKey: 'real-ds-key' },
        'minimax-cn': { upstreamBaseUrl: `http://127.0.0.1:${upPort}/mm/anthropic`, upstreamApiKey: 'real-mm-key' },
      },
    })
    await proxy.start()
    try {
      assert.deepEqual(proxy.listProviders().sort(), ['deepseek', 'minimax-cn'])
      const token = proxy.issueToken('demo1', 'sb-1')

      // Invalid token rejected.
      const denied = await fetch(`${proxy.providerUrl('deepseek')}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': 'wrong' },
        body: '{}',
      })
      assert.equal(denied.status, 401)

      // Unknown provider rejected.
      const unknown = await fetch(`${proxy.baseUrl}/p/unknown/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': token },
        body: '{}',
      })
      assert.equal(unknown.status, 404)

      // DeepSeek using x-api-key style.
      const r1 = await fetch(`${proxy.providerUrl('deepseek')}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4-flash' }),
      })
      assert.equal(r1.status, 200)

      // MiniMax using Authorization: Bearer style.
      const r2 = await fetch(`${proxy.providerUrl('minimax-cn')}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'MiniMax-M4' }),
      })
      assert.equal(r2.status, 200)

      assert.equal(seen.length, 2)
      assert.equal(seen[0]!.path, '/ds/anthropic/v1/messages')
      assert.equal(seen[0]!.xApiKey, 'real-ds-key')
      assert.equal(seen[0]!.auth, undefined)

      assert.equal(seen[1]!.path, '/mm/anthropic/v1/messages')
      assert.equal(seen[1]!.xApiKey, undefined)
      assert.equal(seen[1]!.auth, 'Bearer real-mm-key')
    } finally {
      await proxy.stop()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })
})
