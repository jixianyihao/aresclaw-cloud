import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { policyForMode } from '../src/runtime/lifecycle-policy.js'
import { handlePortalApi, type PortalApiDeps } from '../src/server/portal-api.js'
import type { WorkspacePolicyService } from '../src/server/workspace-policy.js'

async function portal(t: TestContext, enabled = true) {
  let row = { ...policyForMode('pause'), version: 3, sessionPersist: false, leaseEpoch: 42, upstreamHost: 'private' }
  const service: WorkspacePolicyService = {
    async getWorkspacePolicy(user) {
      assert.equal(user, 'current')
      return enabled ? row : null
    },
    async setWorkspacePolicy(user, policy, expectedVersion) {
      assert.equal(user, 'current')
      assert.equal(expectedVersion, row.version)
      row = { ...row, ...policy, version: expectedVersion + 1 }
      return row
    },
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    const deps = { pool: service } as PortalApiDeps
    if (!await handlePortalApi(req, res, url, 'current', deps)) res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port + '/_ac/api/workspace/policy'
  function post(input: unknown, type = 'application/json') {
    const body = typeof input === 'string' ? input : JSON.stringify(input)
    return fetch(url, { method: 'POST', body, headers: { 'Content-Type': type } })
  }
  return { url, post, service, version: () => row.version }
}

test('portal reads only public fields, updates in place and preserves independent session settings', async t => {
  const { url, post, version } = await portal(t)
  const current = await fetch(url)
  assert.equal(current.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await current.json(), {
    mode: 'pause', version: 3, ...policyForMode('pause'), sessionPersist: false,
    timeoutSeconds: 86400, idleMs: 900_000, pauseRetentionMs: 86_400_000,
  })
  const changed = await post({ mode: 'standalone', expectedVersion: 3, backupEnabled: false })
  assert.deepEqual(await changed.json(), {
    mode: 'standalone', version: 4, ...policyForMode('standalone'), backupEnabled: false, sessionPersist: false,
    timeoutSeconds: 86400, idleMs: null, pauseRetentionMs: null,
  })
  const same = await post({ mode: 'standalone', expectedVersion: 4, sessionPersist: true })
  assert.equal((await same.json()).backupEnabled, false)
  const kill = await post({ mode: 'kill', expectedVersion: 5 })
  assert.equal((await kill.json()).backupEnabled, true)
  assert.equal(version(), 6)
})

test('ephemeral and kill require explicit confirmation when the workspace will be lost', async t => {
  const { post, version } = await portal(t)
  for (const choice of [{ mode: 'ephemeral' }, { mode: 'kill', backupEnabled: false }]) {
    const denied = await post({ ...choice, expectedVersion: 3 })
    assert.equal(denied.status, 409)
    assert.deepEqual(await denied.json(), { error: 'confirm-data-loss' })
  }
  assert.equal(version(), 3)
  assert.equal((await post({ mode: 'ephemeral', expectedVersion: 3, confirmDataLoss: true })).status, 200)
  assert.equal((await post({ mode: 'ephemeral', expectedVersion: 4, backupEnabled: true })).status, 200)
  assert.equal(version(), 5)
})

test('rejected settings never reach storage', async t => {
  const { post, url, version } = await portal(t)
  const update = { mode: 'pause', expectedVersion: 3 }
  for (const input of [
    'bad-json', null, [], {}, { mode: 'pause' }, { ...update, expectedVersion: -1 },
    { ...update, user: 'other' }, { ...update, mode: 'paused' }, { ...update, idlePolicy: 'kill' },
    { ...update, backupEnabled: 'true' }, { ...update, sessionPersist: null }, { ...update, confirmDataLoss: 1 },
  ]) assert.equal((await post(input)).status, 400)
  assert.equal((await post(update, 'text/plain')).status, 415)
  assert.equal((await post(' '.repeat(4097))).status, 413)
  assert.equal((await fetch(url, { method: 'PUT' })).status, 405)
  assert.equal(version(), 3)
})

test('stale changes and concurrent writes report conflicts without retrying', async t => {
  const { post, service, version } = await portal(t)
  assert.equal((await post({ mode: 'pause', expectedVersion: 2 })).status, 409)
  for (const error of ['workspace-policy-conflict', 'workspace-busy']) {
    service.setWorkspacePolicy = async () => { throw new Error(error) }
    const conflict = await post({ mode: 'pause', expectedVersion: 3 })
    assert.equal(conflict.status, 409)
    assert.deepEqual(await conflict.json(), { error })
  }
  assert.equal(version(), 3)
})

test('disabled policy support leaves legacy workspaces untouched', async t => {
  const { url, post, version } = await portal(t, false)
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await post({ mode: 'pause', expectedVersion: 3 })).status, 404)
  assert.equal(version(), 3)
})

test('unconfigured guest backup is reported without weakening the requested policy', async t => {
  const { post, service, version } = await portal(t)
  service.setWorkspacePolicy = async () => { throw Error('workspace-backup-unavailable') }
  const res = await post({ mode: 'kill', expectedVersion: 3 })
  assert.equal(res.status, 503)
  assert.deepEqual(await res.json(), { error: 'workspace-backup-unavailable' })
  assert.equal(version(), 3)
})
