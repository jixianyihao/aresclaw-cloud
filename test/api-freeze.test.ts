import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { Clients } from '../src/agent/auth.js'
import { openDatabase } from '../src/agent/db.js'
import { Files } from '../src/agent/files.js'
import { AgentApi } from '../src/agent/http.js'
import { Tasks } from '../src/agent/tasks.js'
import { BusinessTemplates, InvalidBusinessTemplate } from '../src/agent/templates.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

it('allows cross-gateway standard resume when business_templates is empty, while still rejecting disabled templates when configured', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-tpl-empty-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })

  await db.rows('CREATE TABLE business_templates(code TEXT PRIMARY KEY, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  const templates = new BusinessTemplates(db, 'dsh-interactive')

  // Empty table + no defaultCode: implicit 'standard' bound by Gateway A must still resolve on Gateway B!
  const implicit = await templates.profileForAccount('alice', 'standard')
  assert.equal(implicit.code, 'standard')
  assert.equal(implicit.cubeTemplateId, 'dsh-interactive')

  // Explicit non-standard code on an empty table must still fail closed.
  await assert.rejects(templates.profileForAccount('alice', 'developer'), InvalidBusinessTemplate)

  // Once any template row exists, disabled or missing 'standard' must still fail closed.
  await db.rows("INSERT INTO business_templates VALUES('standard', 'dsh-std', 0, 1)")
  await assert.rejects(templates.profileForAccount('alice', 'standard'), InvalidBusinessTemplate)
})

it('supports backward-compatible optional cursor pagination on GET /v1/agent/runs and /v1/agent/schedules', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-page-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })

  const token = 'page-token-secret-0123456789abcdef'
  const clients = new Clients(
    [{ id: 'c1', user: 'alice', tokenSha256: createHash('sha256').update(token).digest('hex') }],
    () => true,
  )
  const tasks = new Tasks(db)
  const files = new Files(new LocalFsStorage(join(dir.path, 'files')))
  const api = new AgentApi(clients, tasks, files)
  const server = createServer((req, res) => {
    void api.serve(req, res, new URL(req.url!, 'http://127.0.0.1'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const headers = { authorization: 'Bearer ' + token }

  // Insert 5 runs with tied timestamps to prove stable (created_ms, id) tie-breaking.
  const owner = 'c1:alice'
  const payload = JSON.stringify({ mode: 'batch', prompt: 'hi', outputs: [], inputs: [] })
  const ids = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000004',
    '00000000-0000-4000-8000-000000000005',
  ]
  const times = [1000, 2000, 2000, 2000, 3000]
  for (let i = 0; i < ids.length; i++) {
    await db.rows(
      `INSERT INTO ac_runs(id,owner,ticket,payload,state,created_ms,updated_ms) VALUES(?,?,?,?,'queued',?,?)`,
      ids[i]!, owner, 'tk-' + i, payload, times[i]!, times[i]!,
    )
  }

  // No query params preserves exact legacy shape `{ items }` without pagination keys.
  const legacy = await (await fetch(origin + '/v1/agent/runs', { headers })).json() as Record<string, unknown>
  assert.deepEqual(Object.keys(legacy), ['items'])
  assert.equal((legacy.items as unknown[]).length, 5)

  // Paginate 2 per page and verify complete non-overlapping coverage in descending order.
  const seen: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < 5; page++) {
    const q = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2'
    const res = await fetch(origin + '/v1/agent/runs' + q, { headers })
    assert.equal(res.status, 200)
    const body = await res.json() as { items: Array<{ run_id: string }>; has_more: boolean; next_cursor: string | null }
    seen.push(...body.items.map((r) => r.run_id))
    cursor = body.next_cursor
    if (!body.has_more) {
      assert.equal(body.next_cursor, null)
      break
    }
    assert.ok(body.next_cursor)
  }
  assert.deepEqual(seen, [...ids].reverse())

  // Schedules cursor pagination works identically.
  const sPayload = JSON.stringify({ mode: 'batch', prompt: 'hi', outputs: [], inputs: [], cron: '0 * * * *', timezone: 'Asia/Shanghai' })
  for (let i = 0; i < 3; i++) {
    await db.rows(
      `INSERT INTO ac_schedules(id,owner,ticket,payload,state,next_ms,created_ms) VALUES(?,?,?,?,'active',5000,?)`,
      ids[i]!, owner, 'sk-' + i, sPayload, 1000 + i,
    )
  }
  const p1 = await (await fetch(origin + '/v1/agent/schedules?limit=2', { headers })).json() as {
    items: Array<{ schedule_id: string }>; has_more: boolean; next_cursor: string | null
  }
  assert.equal(p1.items.length, 2)
  assert.equal(p1.has_more, true)
  assert.ok(p1.next_cursor)
  const p2 = await (await fetch(origin + '/v1/agent/schedules?limit=2&cursor=' + encodeURIComponent(p1.next_cursor!), { headers })).json() as {
    items: Array<{ schedule_id: string }>; has_more: boolean; next_cursor: string | null
  }
  assert.deepEqual([...p1.items, ...p2.items].map((s) => s.schedule_id), [ids[2], ids[1], ids[0]])
  assert.equal(p2.has_more, false)
  assert.equal(p2.next_cursor, null)

  // Invalid query params and malformed cursors return 400.
  assert.equal((await fetch(origin + '/v1/agent/runs?limit=0', { headers })).status, 400)
  assert.equal((await fetch(origin + '/v1/agent/runs?limit=101', { headers })).status, 400)
  assert.equal((await fetch(origin + '/v1/agent/runs?cursor=not-valid', { headers })).status, 400)
  assert.equal((await fetch(origin + '/v1/agent/runs?unknown=1', { headers })).status, 400)
})
