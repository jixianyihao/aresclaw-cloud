import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { AresClaw } from '../sdk/aresclaw.js'
import { Clients } from '../src/agent/auth.js'
import { openDatabase } from '../src/agent/db.js'
import { Files } from '../src/agent/files.js'
import { AgentApi } from '../src/agent/http.js'
import { Tasks } from '../src/agent/tasks.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'

const a = { sandbox_id: 'ws-a', session_id: 'same:id' }
const b = { ...a, sandbox_id: 'ws-b' }
const token = randomUUID()
const other = randomUUID()
const unbound = randomUUID()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-artifacts-'))
  const clients = new Clients([
    { id: 'sdk', user: 'alice', tokenSha256: digest(token) },
    { id: 'other', user: 'alice', tokenSha256: digest(other) },
    { id: 'batch', tokenSha256: digest(unbound) },
  ], user => user === 'alice')
  const files = new Files(new LocalFsStorage(dir))
  let db = await openDatabase(dir)
  let time = 0
  async function save(data: string, target: { sandboxId?: string; workspaceId?: string }, mode = 'personal', state = 'succeeded') {
    const entry = await files.save('sdk:alice', '报告.txt', Buffer.from(data))
    const run_id = randomUUID()
    const created_at = ++time
    // First turns have no sessionId in the payload. DSH supplies the session_id column.
    await db.rows(
      `INSERT INTO ac_runs(id,owner,ticket,state,session_id,payload,output,created_ms,updated_ms)
       VALUES(?,'sdk:alice',?,?,?,?,?,?,?)`,
      run_id, run_id, state, a.session_id, JSON.stringify({ mode, ...target }),
      JSON.stringify({ text: 'private reply', artifacts: [entry] }), created_at, created_at,
    )
    return { ...entry, run_id, created_at }
  }
  const first = await save('first', { workspaceId: a.sandbox_id }) // Pre-upgrade payload
  const second = await save('second', { sandboxId: a.sandbox_id })
  const otherBox = await save('sandbox B', { sandboxId: b.sandbox_id })
  const home = await save('default', {})
  await save('batch', {}, 'batch')
  await save('failed', { sandboxId: a.sandbox_id }, 'personal', 'failed')
  await db.close()

  // Reopen only the database and durable files. No pool, worker, sandbox or DSH is available.
  db = await openDatabase(dir)
  const tasks = new Tasks(db)
  const gateway = new AgentApi(clients, tasks, new Files(new LocalFsStorage(dir)))
  const server = createServer((req, res) => gateway.serve(req, res, new URL(req.url!, origin)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { api: new AresClaw(origin, token), tasks, origin, first, second, otherBox, home }
}

it('keeps both versions and scopes the same session ID to each sandbox after restart', async t => {
  const { api, tasks, origin, first, second, otherBox, home } = await fixture(t)
  assert.deepEqual(await api.listArtifacts(a), { ...a, items: [second, first] })
  assert.deepEqual(await api.listArtifacts(b), { ...b, items: [otherBox] })
  assert.equal((await api.downloadArtifact(a, first.id)).toString(), 'first')
  assert.equal((await api.downloadArtifact(a, second.id)).toString(), 'second')
  assert.equal((await api.downloadArtifact(b, otherBox.id)).toString(), 'sandbox B')
  const list = await fetch(origin + '/v1/agent/sessions/same:id/artifacts', {
    headers: { authorization: 'Bearer ' + token },
  })
  assert.deepEqual(await list.json(), { ...a, sandbox_id: 'alice', items: [home] })
  const run = await api.continueSession(b, 'write report', { key: 'report', outputs: ['报告.txt'] })
  const row = await tasks.get('sdk:alice', run.run_id)
  assert.equal(row.ticket, 'request:report')
  assert.deepEqual(JSON.parse(row.payload).outputs, ['报告.txt'])
})

it('rejects mismatched clients, sandboxes, sessions and unlinked uploads', async t => {
  const { api, first, origin } = await fixture(t)
  const wrong = { ...a, session_id: 'another' }
  const peer = new AresClaw(origin, other)
  assert.deepEqual((await peer.listArtifacts(a)).items, [])
  assert.deepEqual((await api.listArtifacts(wrong)).items, [])
  await assert.rejects(peer.downloadArtifact(a, first.id), /404/)
  await assert.rejects(api.downloadArtifact(wrong, first.id), /404/)
  await assert.rejects(api.downloadArtifact(b, first.id), /404/)
  await assert.rejects(new AresClaw(origin, unbound).listArtifacts(a), /403/)
  await assert.rejects(api.listArtifacts({ ...a, sandbox_id: '' }), /400/)
  const upload = await api.upload('input.txt', Buffer.from('input'))
  await assert.rejects(api.downloadArtifact(a, upload.id), /404/)
  assert.equal((await api.download(upload.id)).toString(), 'input')
})

it('Python SDK selects the sandbox for output collection, listing and download', async t => {
  const { origin, tasks } = await fixture(t)
  const { stdout } = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', `
import sys
from sdk.aresclaw import AresClaw
api = AresClaw(sys.argv[1], sys.argv[2])
ref = {"sandbox_id": "ws-b", "session_id": "same:id"}
item, = api.list_artifacts(ref)["items"]
assert api.download_artifact(ref, item["id"]) == b"sandbox B"
print(api.continue_session(ref, "write report", outputs=["report.txt"])["run_id"])
`, origin, token])
  const input = JSON.parse((await tasks.get('sdk:alice', stdout.trim())).payload)
  assert.deepEqual(input.outputs, ['report.txt'])
  assert.equal(input.sandboxId, b.sandbox_id)
  assert.equal(input.sessionId, b.session_id)
})
