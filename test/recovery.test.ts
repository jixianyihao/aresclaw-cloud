import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Environments, openDatabase, OwnerBusy, SandboxKeys } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { SecretBox } from '../src/auth/seal.js'
import { CubeSandboxRuntime } from '../src/runtime/cubesandbox.js'
import { ModelProxy } from '../src/proxy/model-proxy.js'
import { AccountSandboxPool, userManifestKey } from '../src/runtime/pool.js'
import { ResumeStore } from '../src/runtime/resume-store.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { packDirToTarZst } from '../src/storage/archive.js'
import type { UserManifest } from '../src/storage/types.js'

async function fixture(t: TestContext, seeded = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-recovery-'))
  const db = await openDatabase(path.join(dir, 'db'))
  const storage = new LocalFsStorage(path.join(dir,'s3'))
  const key = new SecretBox(randomBytes(32).toString('hex'))
  const user = 'u', cubeId = 'paused-cube'
  const dshPid = 313, launchPath = '/?token=fixture', template = 'ac-dsh-warm'
  const traffic = 'fixture-traffic'
  let envdToken = 'fixture-envd'
  const keys = new SandboxKeys(db,key)
  const store = new ResumeStore(db,key)
  const env = new Environments(db, 420000)
  const state = { connects: 0, lists: 0, creates: 0, inits: 0, deletes: 0, pauses: 0, starts: 0, stops: 0,
    vm: seeded ? 'paused' : 'missing', renewals: 0, error: 0, dshPid, login: '', lastSession: '',
    logins: 0, expireCookie: false, now: 1000, pages: 0, listError: false, omit: false, detailError: false, patch: '' }
  const server = http.createServer((req,res) => {
    req.resume()
    res.setHeader('content-type','application/json')
    if (req.url === '/v2/sandboxes' && req.method === 'POST') {
      state.creates++
      state.vm = 'running'
      return res.writeHead(201).end(JSON.stringify({sandboxID:cubeId,envdVersion:'0.2.10',trafficAccessToken:traffic}))
    }
    if (req.url?.startsWith('/v2/sandboxes?')) {
      state.pages++
      const query = new URL(req.url, 'http://localhost').searchParams
      if (!query.get('nextToken')) {
        res.setHeader('x-next-token', 'next+/=')
        return res.end(JSON.stringify([{ sandboxID: 'unrelated', state: 'running' }]))
      }
      if (state.listError || query.get('nextToken') !== 'next+/=') return res.writeHead(503).end()
      return res.end(JSON.stringify(state.omit ? [] : [{ sandboxID: cubeId, state: state.vm }]))
    }
    if (req.url === '/v2/sandboxes/paused-cube/connect' && req.method === 'POST') {
      state.connects++
      if (state.error) return res.writeHead(state.error).end(JSON.stringify({message:'failed'}))
      state.vm = 'running'
      // Simulate Cube without replacement envd/traffic credentials.
      return res.end(JSON.stringify({sandboxID:cubeId,envdVersion:'0.2.10'}))
    }
    if (req.url === '/sandboxes/paused-cube/pause') {
      state.pauses++
      state.vm = 'paused'
      return res.writeHead(204).end()
    }
    if (req.url === '/sandboxes/paused-cube/timeout') {
      state.renewals++
      return res.writeHead(state.vm === 'missing' ? 404 : 204).end()
    }
    if (req.url === '/sandboxes/paused-cube') {
      if (state.detailError) return res.writeHead(503).end('{}')
      if (state.vm === 'missing') return res.writeHead(404).end('{}')
      if (req.method === 'DELETE') {
        state.deletes++
        state.vm = 'missing'
        return res.writeHead(204).end()
      }
      return res.end(JSON.stringify({state: state.vm, sandboxID: cubeId, templateID: 'immutable-template-id'}))
    }
    if (req.headers['e2b-sandbox-id'] !== cubeId || req.headers['e2b-traffic-access-token'] !== traffic) {
      return res.writeHead(401).end('{}')
    }
    if (req.url === '/init') {
      state.inits++
      let body = ''
      req.on('data', chunk => { body += chunk })
      return req.on('end', () => {
        envdToken = JSON.parse(body).accessToken
        res.writeHead(204).end()
      })
    }
    if (req.url?.startsWith('/files?') && req.method === 'POST') {
      req.on('data', chunk => { state.patch += chunk })
      return req.on('end', () => res.end(JSON.stringify([{ path: '/tmp/ares-web.patch.yml' }])))
    }
    if (req.url === '/api/workspace/create')
      return res.end(JSON.stringify({result:{ok:true,value:{workspace:{id:'ws'}}}}))
    if (req.url === '/process.Process/List') {
      if (req.headers['x-access-token'] !== envdToken || req.headers['e2b-sandbox-port'] !== '49983') {
        return res.writeHead(401).end('{}')
      }
      state.lists++
      return res.end(JSON.stringify({processes:[{pid:state.dshPid, config:{cmd:'/bin/bash',args:['-c','exec /opt/dsh/node_modules/.bin/dsh --profile web']}}]}))
    }
    if (req.url === launchPath) {
      state.logins++
      state.login = req.headers.cookie ?? ''
      return res.writeHead(302,{'set-cookie':'dsh=renewed; Path=/; HttpOnly'}).end()
    }
    if (req.url === '/api/session/list' || req.url === '/api/schedule/list') {
      if (state.expireCookie) {
        state.expireCookie = false
        return res.writeHead(401).end('{}')
      }
      state.lastSession = req.headers.cookie ?? ''
      return res.end(JSON.stringify({result:{ok:true,value:{items:[],total:0}}}))
    }
    res.writeHead(404).end('{}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const url = 'http://127.0.0.1:' + (server.address() as {port:number}).port
  const cfg = { apiUrl:url,proxyUrl:url,apiKey:'fixture',template,pluginMode:true }
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    await rm(dir,{recursive:true,force:true})
  })
  await writeFile(path.join(dir,'doc'),'saved')
  const archive = await packDirToTarZst(dir,['db'])
  const ref = await storage.put('archive',archive)
  const manifest: UserManifest = {
    schemaVersion:1,user,revision:1,updatedAt:1000,workspaceBlob:ref,dshStateBlob:ref,
    indexBlob:ref,sandboxId:user,cubeSandboxId:cubeId,reason:'sleep',
  }
  if (seeded) {
    await storage.putManifestIfRevision(userManifestKey(user),manifest,0)
    await keys.record({sandboxId:user,cubeSandboxId:cubeId,account:user,provider:'cubesandbox',envdToken})
    await store.save(user,cubeId,1,{cubeId,dshPid,launchPath,traffic,template,createdAt:100})
  }
  function processPool(activeCount = 1, coldStart = false, sandboxes?: Sandboxes) {
    const runtime = new CubeSandboxRuntime(cfg,360000,path.resolve('guest'),undefined,keys,store)
    if (coldStart) {
      runtime.control.dshLaunch = async () => ({ ready:true, dshPid, launchPath })
      runtime.control.startDshAndWait = async handle => { state.starts++; return runtime.control.dshLaunch(handle) }
    } else {
      runtime.create = async () => { state.creates++; throw Error('archive-rebuild') }
    }
    runtime.control.stopDsh = async () => { state.stops++ }
    runtime.control.exportArchive = async () => archive
    runtime.control.fingerprint = async () => ({ fingerprint:'fp',workEntries:1,dshEntries:0 })
    return new AccountSandboxPool({
      runtime, storage, sandboxes, getUserSessionState: () => ({ activeCount,lastActiveAt:1000 }),
      clock: () => state.now,
      idleTimeoutMs:60000,syncIntervalMs:30000,renewIntervalMs:15000,
      native:{enabled:()=>true,earlyMs:1000,batchSize:2,environments:env},
    })
  }
  return {processPool,db,keys,store,state,user,id:cubeId,manifest,env,cfg,storage,key}
}

it('resumes an existing pause with a v1 manifest and sealed binding, then writes the two current IDs', async t => {
  const { processPool, db, store, state, user, id: cubeId, manifest, key, storage } = await fixture(t)
  const oldId = createHash('sha256').update(cubeId).digest('hex').slice(0, 12)
  const record = await store.load(user, manifest)
  assert.ok(record)
  const { id, ...payload } = record
  assert.equal(id, cubeId)
  const sealed = key.seal(JSON.stringify(payload), JSON.stringify(['cube-pause-v1', user, oldId, 1]))
  await db.rows('UPDATE ac_paused_sandboxes SET sealed=? WHERE sandbox_id=?', sealed, user)
  await db.rows('UPDATE ac_sandbox_keys SET envd_token=? WHERE cube_sandbox_id=?',
    key.seal('fixture-envd', 'envd:' + oldId), cubeId)
  const legacy = { ...manifest, sandboxId: oldId }
  delete legacy.cubeSandboxId
  await storage.putJson(userManifestKey(user), legacy)
  await assert.rejects(store.load(user, { ...legacy, sandboxId: '000000000000' }), /mismatch/)
  const first = processPool()
  assert.equal((await first.wake(user)).handle.id, cubeId)
  const saved = await first.sleep(user)
  assert.equal(saved?.sandboxId, user)
  assert.equal(saved?.cubeSandboxId, cubeId)
  await first.shutdownAll()
  const second = processPool()
  assert.equal((await second.wake(user)).handle.id, cubeId)
  assert.equal(state.creates + state.deletes, 0)
  assert.equal(state.connects, 2)
  await second.shutdownAll()
})

it('issues an instance-bound relay token for a batch Cube without a resume store', async t => {
  const { cfg, keys, user } = await fixture(t, false)
  const providers = { 'minimax-cn': { upstreamBaseUrl: 'https://model.invalid', upstreamApiKey: 'fixture' } }
  const proxy = new ModelProxy({ providers })
  const runtime = new CubeSandboxRuntime(
    { ...cfg, pluginMode: false, modelProxyUrl: 'https://relay.invalid' }, 360000, path.resolve('guest'), proxy, keys,
  )
  const attach = t.mock.method(runtime.control, 'attach')
  const handle = await runtime.create(user, { sandboxId: 'batch-job' })
  t.after(() => runtime.detach(handle))
  const key = await keys.getActive(handle.id)
  assert.ok(key?.envd_token)
  const expected = new ModelProxy({ providers }).issueToken(user, handle.id, key.envd_token)
  assert.equal(attach.mock.calls[0]!.arguments[2].MINIMAX_CN_API_KEY, expected)
})

it('configures M4 on creation only for the direct owner, without putting the key in the patch or handle', async t => {
  const { cfg, state, user } = await fixture(t, false)
  const directMinimax = { user, apiKey: 'direct-key-fixture' }
  const runtime = new CubeSandboxRuntime({ ...cfg, pluginMode: false, directMinimax }, 360000, path.resolve('guest'))
  const attach = t.mock.method(runtime.control, 'attach')
  const owner = await runtime.create(user, { sandboxId: 'ws-owner' })
  t.after(() => runtime.detach(owner))
  assert.deepEqual(attach.mock.calls[0]!.arguments[2], {
    MINIMAX_CN_BASE_URL: 'https://api.minimaxi.com/anthropic', MINIMAX_CN_API_KEY: directMinimax.apiKey,
  })
  assert.match(state.patch, /model: MiniMax-M4/)
  assert.doesNotMatch(state.patch, /id: api-remotes\s+disabled: true/)
  assert.doesNotMatch(state.patch + JSON.stringify(owner), /direct-key-fixture/)
  state.patch = ''
  const other = await runtime.create('other', {})
  t.after(() => runtime.detach(other))
  assert.equal(attach.mock.calls[1]!.arguments[2].MINIMAX_CN_API_KEY, undefined)
  assert.equal(state.patch, '')
})

it('takes over a fresh live VM before its first archive, including when storage is down', async t => {
  const { processPool, state, user, id, store, storage, db } = await fixture(t, false)
  const first = processPool(1, true)
  const grant = { user, accessToken: async () => 'first-login', expired: () => false }
  const original = await first.wake(user, grant)
  assert.equal((await store.loadRunning(user))?.id, id)
  assert.equal(await storage.getJson(userManifestKey(user)), null)
  const rows = await db.rows('SELECT * FROM ac_paused_sandboxes')
  assert.equal(rows[0]?.sandbox_id, user)
  assert.equal(rows[0]?.cube_sandbox_id, id)
  assert.doesNotMatch(JSON.stringify(rows), /first-login|fixture-|dsh=|token=/)
  assert.doesNotMatch(String(rows[0]?.sealed), /paused-cube/)
  let reads = 0
  storage.getJson = async () => { reads++; throw Error('storage unavailable') }
  await first.shutdownAll()
  assert.equal(state.vm, 'running')
  const before = reads
  const second = processPool()
  const fresh = { ...grant, accessToken: async () => 'second-login' }
  const [a, b] = await Promise.all([second.wake(user, fresh), second.wake(user, fresh)])
  assert.equal(reads, before)
  assert.equal(a.handle, b.handle)
  assert.equal(a.handle.id, id)
  assert.equal(a.handle.createdAt, original.handle.createdAt)
  assert.equal(state.login, 'w3-sso=second-login')
  assert.equal(state.lastSession, 'dsh=renewed')
  assert.equal(state.logins, 2)
  await second.shutdownAll()
  assert.equal(state.creates, 1)
  assert.equal(state.inits, 1)
  assert.equal(state.starts, 1)
  assert.equal(state.connects, 0)
  assert.equal(state.pauses + state.deletes + state.stops, 0)
})

it('releases the transition lock immediately after wake so peer replicas serve and take over without a 90s lease wait', async t => {
  const { processPool, db, user, state, id, store } = await fixture(t)
  const first = processPool()
  await first.wake(user)
  await first.sync(user)
  const [lease] = await db.rows('SELECT holder, expires_ms FROM ac_environments WHERE account=?', user)
  assert.equal(lease!.holder, null)
  assert.equal(Number(lease!.expires_ms), 0)
  // Second replica immediately serves/attaches without waiting for any lease expiry and without Sandbox.connect().
  const second = processPool()
  const active = await second.wake(user)
  assert.equal(active.handle.id, id)
  assert.equal(state.connects, 1) // Only the initial paused->running connect by first!
  await first.shutdownAll()
  assert.equal(state.deletes + state.stops + state.creates, 0)
  assert.equal((await store.loadRunning(user))?.id, id)
  await second.shutdownAll()
  assert.equal(state.vm, 'running')
})

it('clears credentials across replicas when CubeSandbox confirms 404 loss on renew', async t => {
  const { processPool, state, user, store, keys, id } = await fixture(t)
  const first = processPool()
  const a = await first.wake(user)
  const second = processPool()
  const b = await second.wake(user)
  a.handle.renewedAt = b.handle.renewedAt = state.now
  state.now += 16_000
  await second.tick()
  assert.equal(state.renewals, 1)
  assert.ok(await store.loadRunning(user))
  b.handle.renewedAt = state.now
  state.now += 16_000
  state.vm = 'missing'
  await second.tick()
  assert.equal(state.renewals, 2)
  assert.equal(second.getActive(user), null)
  assert.equal(await store.loadRunning(user), null)
  assert.equal(await keys.getActive(id), null)
  await first.shutdownAll()
  await second.shutdownAll()
})

for (const outcome of ['paused', 'unconfirmed', 'read failed']) {
  it('accounts for a resumed VM when process verification fails, rollback=' + outcome, async t => {
    const { db, env, id, user, state, processPool } = await fixture(t)
    const sandboxes = new Sandboxes(db)
    await sandboxes.ensure()
    const owner = await env.acquire(user)
    const row = await sandboxes.claim(user, owner.holder)
    await sandboxes.setPolicy(user, { ephemeral: false, idlePolicy: 'pause', backupEnabled: false, sessionPersist: true },
      row.version, row.leaseEpoch)
    await sandboxes.update(user, row.leaseEpoch, { state: 'paused', cubeSandboxId: id })
    await owner.release()
    const confirmed = outcome === 'paused'
    if (outcome === 'unconfirmed') t.mock.method(CubeSandboxRuntime.prototype, 'pause', async () => false)
    if (outcome === 'read failed') {
      const get = sandboxes.get.bind(sandboxes)
      t.mock.method(sandboxes, 'get', (key: string) => {
        if (state.vm === 'running') throw Error('db-unavailable')
        return get(key)
      })
    }
    state.dshPid++
    await assert.rejects(processPool(1, false, sandboxes).wake(user), /verify suspended/)
    assert.equal(state.vm, confirmed ? 'paused' : 'running')
    const runs = await db.rows('SELECT cube_sandbox_id,expires_ms FROM sandbox_runs WHERE ended_at IS NULL')
    assert.equal(runs.length, confirmed ? 0 : 1)
    if (!confirmed) {
      assert.equal(runs[0]?.cube_sandbox_id, id)
      assert.equal(runs[0]?.expires_ms, null)
    }
  })
}

it('keeps a live binding for retry after connect, process verification or DSH authentication fails', async t => {
  const { processPool, state, user, store, keys, id } = await fixture(t)
  const first = processPool()
  await first.wake(user)
  await first.shutdownAll()
  const next = processPool(0)
  await next.tick()
  assert.equal(state.connects, 1)
  // Simulate DSH unreachable so attachRunning falls back to recoverRunning (Sandbox.connect + process verify).
  state.expireCookie = true
  state.error = 503
  await assert.rejects(next.wake(user))
  state.expireCookie = true
  state.error = 404
  await assert.rejects(next.wake(user))
  state.expireCookie = true
  state.error = 0
  state.dshPid++
  await assert.rejects(next.wake(user), /verify suspended/)
  state.dshPid--
  await assert.rejects(next.wake(user, { user, accessToken: async () => { throw Error('grant expired') },
    expired: () => true }), /grant expired/)
  assert.equal((await store.loadRunning(user))?.id, id)
  assert.equal(state.creates + state.deletes + state.pauses, 0)
  state.expireCookie = true
  state.error = 404
  state.vm = 'missing'
  await assert.rejects(next.wake(user), /archive-rebuild/)
  assert.equal(state.creates, 1)
  assert.equal(await store.loadRunning(user), null)
  assert.equal(await keys.getActive(id), null)
})

it('does not duplicate a live VM from an older gateway with incomplete connection details', async t => {
  const { processPool, state, user, store, id } = await fixture(t)
  await store.clear(user, id)
  state.vm = 'running'
  await assert.rejects(processPool().wake(user), /credentials unavailable/)
  assert.equal(state.connects + state.creates + state.deletes, 0)
})

it('keeps both bindings for one owner without mistaking a named sandbox for the default', async t => {
  const { cfg, keys, store, state, user, id } = await fixture(t, false)
  const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, keys, store)
  const bindings = new Map([['ws-001122334455', id], ['sb-aabbccddeeff', 'unrelated']])
  for (const [sandboxId, cubeSandboxId] of bindings) {
    await keys.record({ account: user, sandboxId, cubeSandboxId, provider: 'cubesandbox', envdToken: 'fixture' })
  }
  state.vm = 'running'
  assert.equal(await runtime.recoverPaused(user, null, user), null)
  await assert.rejects(runtime.recoverPaused('ws-001122334455', null, user), /credentials unavailable/)
  state.vm = 'missing'
  assert.equal(await runtime.recoverPaused('ws-001122334455', null, user), null)
  assert.equal(await keys.getActive(id), null)
  assert.ok(await keys.getActive('unrelated'))
  bindings.delete('ws-001122334455')
  state.vm = 'running'
  assert.deepEqual((await runtime.reconcile()).running, bindings)
  assert.equal(state.connects + state.creates + state.deletes, 0)
})

it('hands off confirmed pauses across gateways, with fresh DSH authentication and no VM fork',async t=>{
  const {processPool,db,store,state,user,id,manifest,env,cfg}=await fixture(t)
  const first=processPool()
  const previous=await env.acquire(user)
  await assert.rejects(first.wake(user),OwnerBusy)
  assert.equal(state.connects,0)
  await previous.release()
  const grant={user, accessToken:async()=> 'fixture-oauth',expired:()=>false}
  const a=await first.wake(user,grant)
  assert.equal(a.handle.id,id)
  assert.equal(state.login,'w3-sso=fixture-oauth')
  assert.equal(state.lastSession,'dsh=renewed')
  assert.equal(await store.load(user,manifest),null)
  const saved=await first.sleep(user)
  assert.equal(saved?.revision,2)
  await first.shutdownAll()
  assert.equal(state.vm,'paused')
  const rows=await db.rows('SELECT * FROM ac_paused_sandboxes')
  assert.equal(rows.length,1)
  assert.equal(rows[0]?.sandbox_id, user)
  assert.equal(rows[0]?.cube_sandbox_id, id)
  assert.doesNotMatch(JSON.stringify(rows),/fixture-|dsh=|token=/)
  assert.doesNotMatch(String(rows[0]?.sealed), /paused-cube/)
  cfg.template = 'updated-template'
  const second=processPool()
  const b=await second.wake(user,{...grant,accessToken:async()=> 'new-login'})
  assert.equal(state.login,'w3-sso=new-login')
  assert.equal(b.handle.id,id)
  assert.equal(b.handle.meta?.cubeTemplate, 'ac-dsh-warm')
  assert.equal(state.connects,2)
  assert.equal(state.lists,2)
  assert.equal(state.creates,0)
  await second.sleep(user)
  await second.shutdownAll()
})

it('replaces a pause committed before a lost response and retries an expired password login once', async t => {
  const { processPool, state, user, store, db } = await fixture(t)
  const pool = processPool()
  await pool.wake(user)
  const save = store.save.bind(store)
  store.save = async (...args) => {
    await save(...args)
    throw Error('lost reply')
  }
  await assert.rejects(pool.sleep(user), /lost reply/)
  assert.equal((await db.rows('SELECT sandbox_id FROM ac_paused_sandboxes')).length, 1)
  state.expireCookie = true
  await pool.wake(user)
  assert.equal(state.logins, 2)
  assert.equal(state.creates, 0)
  assert.ok(await store.loadRunning(user))
  store.save = save
  await pool.sleep(user)
  await pool.shutdownAll()
})

it('reconciles every 30 seconds, tolerates incomplete lists and clears only confirmed losses', async t => {
  const { processPool, state, store, keys, user, id } = await fixture(t)
  const pool = processPool()
  await pool.wake(user)
  const saved = await pool.sleep(user)
  await pool.tick()
  assert.equal(state.pages, 2)
  state.now += 29_999
  await pool.tick()
  assert.equal(state.pages, 2)
  state.now++
  state.listError = true
  await pool.tick()
  assert.equal(state.pages, 4)
  assert.ok(await store.load(user, saved))
  state.listError = false
  state.omit = true
  state.detailError = true
  state.now += 30_000
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'paused')
  state.detailError = false
  state.now += 30_000
  await pool.tick()
  assert.ok(await keys.getActive(id))
  state.vm = 'missing'
  state.now += 30_000
  await pool.tick()
  assert.equal(pool.getStatus(user).state, 'sleeping')
  assert.equal(await store.load(user, saved), null)
  assert.equal(await keys.getActive(id), null)
  assert.equal(state.creates, 0)
})

it('reclaims a confirmed paused VM on last logout after restart without waking it', async t => {
  const { processPool, state, store, manifest, user, keys, id } = await fixture(t)
  await processPool(1).sleep(user, 'logout')
  assert.equal(state.vm, 'paused')
  state.vm = 'running'
  const pool = processPool(0)
  await assert.rejects(pool.sleep(user, 'logout'), /unconfirmed pause/)
  assert.ok(await store.load(user, manifest))
  state.vm = 'paused'
  await pool.sleep(user, 'logout')
  assert.equal(state.vm, 'missing')
  assert.equal(await store.load(user, manifest), null)
  assert.ok(!await keys.getActive(id))
  assert.equal(state.connects + state.creates, 0)
})

it('retains the marker on ambiguous errors and falls back only after an independent 404',async t=>{
  const {processPool,state,store,manifest,user}=await fixture(t)
  const pool=processPool()
  state.error=503
  await assert.rejects(pool.wake(user))
  state.error=404
  await assert.rejects(pool.wake(user))
  assert.ok(await store.load(user,manifest))
  assert.equal(state.creates,0)
  state.error=0
  state.dshPid++
  await assert.rejects(pool.wake(user),/verify suspended/)
  assert.equal(state.creates,0)
  state.error=404
  state.vm='missing'
  await assert.rejects(pool.wake(user),/archive-rebuild/)
  assert.equal(await store.load(user,manifest),null)
  assert.equal(state.creates,1)
})

it('refuses cross-account and mismatched-revision handoff before making a connect request',async t=>{
  const {processPool,db,keys,state,user,id,manifest,store}=await fixture(t)
  await assert.rejects(store.load(user,{...manifest,revision:2}),/mismatch/)
  await assert.rejects(store.load(user,null),/mismatch/)
  await keys.assign(id,'other')
  await assert.rejects(processPool().wake(user),/credentials unavailable/)
  await db.rows("UPDATE ac_paused_sandboxes SET sandbox_id='other' WHERE sandbox_id=?",user)
  await assert.rejects(store.load('other',{...manifest,user:'other',sandboxId:'other'}))
  assert.equal(state.connects+state.creates,0)
})

it('pins the resolved template when a sandbox was created from an alias', async t => {
  const { cfg, user, keys, store } = await fixture(t, false)
  const runtime = new CubeSandboxRuntime(cfg, 360000, path.resolve('guest'), undefined, keys, store)
  const handle = await runtime.create(user, { ttlMs: 300000 })
  try {
    assert.equal(handle.meta?.cubeTemplate, 'immutable-template-id')
    assert.equal(handle.ttlMs, 300000)
  } finally {
    await runtime.destroy(handle)
  }
})
