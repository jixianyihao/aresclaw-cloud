import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { it, type TestContext } from 'node:test'
import { cubeWebUI } from '../src/server/cube-webui.js'
import { GatewayLifecycle } from '../src/server/lifecycle.js'

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return `http://127.0.0.1:${addr.port}`
}

it('adds names to authorized WebUI pages and details without changing template identity or metadata', async t => {
  const item = { sandboxID: 'vm-1', templateID: 'same', metadata: { team: 'test' } }
  const spare = { sandboxID: 'warm', templateID: 'same', alias: 'original' }
  const ops = await listen(t, createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer console') return res.writeHead(401).end('expired')
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/v1/sdk/v2/sandboxes?state=running&nextToken=a%2Bb') {
      return res.writeHead(200, { 'x-next-token': 'next' }).end(JSON.stringify([item, spare]))
    }
    if (req.url === '/api/v1/sdk/sandboxes/vm-1') return res.end(JSON.stringify({ ...item, alias: 'old' }))
    return res.writeHead(404).end()
  }))
  const batches: string[][] = []
  const lifecycle = new GatewayLifecycle()
  const ui = await listen(t, cubeWebUI(ops, { async cubeBindings(ids) {
    batches.push(ids)
    return new Map([['vm-1', { owner: 'alice', name: '开发 <A> & B' }]])
  } }, lifecycle)) + '/api/v1/sdk'
  const headers = { authorization: 'Bearer console' }
  const detail = ui + '/sandboxes/vm-1'
  assert.equal((await fetch(detail)).status, 401)
  const expired = await fetch(detail, { headers: { authorization: 'Bearer expired' } })
  assert.equal(expired.status, 401)
  assert.equal(await expired.text(), 'expired')
  assert.equal((await fetch(detail, { method: 'DELETE', headers })).status, 404)
  assert.equal((await fetch(detail + '/logs', { headers })).status, 404)
  assert.deepEqual(batches, [])
  const page = await fetch(ui + '/v2/sandboxes?state=running&nextToken=a%2Bb', { headers })
  assert.equal(page.headers.get('x-next-token'), 'next')
  const alias = '创建人 alice · 上游沙盒 开发 <A> & B'
  assert.deepEqual(await page.json(), [{ ...item, alias }, spare])
  assert.deepEqual(await (await fetch(detail, { headers })).json(), { ...item, alias: alias + ' · old' })
  assert.deepEqual(batches, [['vm-1', 'warm'], ['vm-1']])
  await lifecycle.drain()
  assert.equal((await fetch(detail, { headers })).status, 503)
})

it('keeps the original CubeOps response if binding lookup fails', async t => {
  const body = '[{"sandboxID":"vm-2","alias":"original"}]'
  const ops = await listen(t, createServer((_req, res) => res.end(body)))
  const ui = await listen(t, cubeWebUI(ops, { async cubeBindings() { throw Error('unavailable') } }, new GatewayLifecycle()))
  const result = await fetch(ui + '/api/v1/sdk/v2/sandboxes', { headers: { authorization: 'Bearer test' } })
  assert.equal(result.status, 200)
  assert.equal(await result.text(), body)
})
