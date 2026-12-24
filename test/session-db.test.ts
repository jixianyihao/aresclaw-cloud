import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { openDatabase } from '../src/agent/db.js'
import { AccountStore, hashPasswordScrypt } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { createAresClawServer } from '../src/server/app.js'
import type { AccountSandboxPool } from '../src/runtime/pool.js'
import { LocalFsStorage } from '../src/storage/local-fs.js'
import { loadConfig } from '../src/config.js'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-session-db-'))
  const db = await openDatabase(dir)
  t.after(async () => {
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const accounts = new AccountStore()
  const verifier = hashPasswordScrypt('fixture-password')
  accounts.add('user', verifier)
  const key = randomBytes(32).toString('hex')
  let now = 30_000
  async function restart(current = accounts, disabled = false, bindingKey = key) {
    const store = new SessionStore({ ttlMs: 1000, cookieSecure: false, clock: () => now })
    await store.restorePasswords(db, current, bindingKey, disabled)
    return store
  }
  return { accounts, db, dir, restart, verifier, advance: (delta: number) => { now += delta } }
}

it('password sessions survive gateway restart, reuse the epoch and never persist browser or DSH tokens', async t => {
  const { accounts, db, restart, verifier, advance } = await fixture(t)
  const original = await restart()
  const a = await original.createPassword('user')
  advance(100)
  const b = await original.createPassword('user')
  const persisted = JSON.stringify(await db.rows('SELECT * FROM ac_web_sessions'))
  assert.doesNotMatch(persisted, /dsh_?(?:cookie|sandbox_?id)/i)
  for (const secret of [a.token, b.token, verifier, verifier.split(':')[2]!]) {
    assert(!persisted.includes(secret))
  }
  const otherProcess = new AccountStore()
  otherProcess.add('user', verifier)
  const next = await restart(otherProcess)
  assert.equal(next.getUserState('user').activeCount, 2)
  const restored = next.getByToken(a.token)!
  assert.equal(restored.epoch, b.epoch)
  assert.equal(restored.token, a.token)
  assert.ok(!Object.hasOwn(restored, 'dshCookie'))
  assert.ok(!Object.hasOwn(restored, 'dshSandboxId'))
  assert.equal(restored.expiresAt, a.expiresAt)
  advance(901)
  assert.equal(next.getByToken(a.token), undefined)
  assert.equal((await restart(accounts)).getUserState('user').activeCount, 1)
  advance(100)
  assert.equal((await restart()).getUserState('user').activeCount, 0)
  assert.deepEqual(await db.rows('SELECT * FROM ac_web_sessions'), [])
})

it('invalidates stale credentials, deleted accounts, forged sessions, key rotations and OAuth mode switches', async t => {
  const { accounts, db, restart } = await fixture(t)
  const changed = new AccountStore()
  changed.addPlaintextForDev('user', 'new-password')
  for (const [users, disabled, key] of [
    [changed, false], [new AccountStore(), false], [accounts, true], [accounts, false, '0'.repeat(64)],
  ] as const) {
    const old = await (await restart()).createPassword('user')
    assert.equal((await restart(users, disabled, key)).getByToken(old.token), undefined)
    assert.equal((await restart()).getByToken(old.token), undefined)
  }
  const single = await restart()
  const old = await single.createPassword('user')
  await db.rows('UPDATE ac_web_sessions SET epoch=?', 'forged')
  assert.equal((await restart()).getByToken(old.token), undefined)
  const oauth = await restart(accounts, true)
  const session = oauth.create('user')
  session.oauth = { user: 'user', expired: () => false, accessToken: async () => 'oauth-only' }
  assert.deepEqual(await db.rows('SELECT * FROM ac_web_sessions'), [])
  assert.equal((await restart()).getByToken(session.token), undefined)
})

it('preserves the old cookie on a failed rotation and stops counting sessions after a password change', async t => {
  const { accounts, db, restart } = await fixture(t)
  const sessions = await restart()
  const old = await sessions.createPassword('user')
  await db.rows("CREATE TRIGGER fail_rotation BEFORE UPDATE ON ac_web_sessions BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  await assert.rejects(sessions.createPassword('user', old.token), /write failed/)
  assert.equal(sessions.getByToken(old.token)?.user, 'user')
  assert.equal((await restart()).getByToken(old.token)?.user, 'user')
  accounts.addPlaintextForDev('user', 'replacement')
  assert.equal(sessions.getUserState('user').activeCount, 0)
})

it('waits for storage on HTTP login, cookie rotation and logout before returning to the browser', async t => {
  const { accounts, restart, dir } = await fixture(t)
  const config = { ...loadConfig(), autoLoginUser: undefined, webAssets: undefined }
  const storage = new LocalFsStorage(dir)
  const pool = { sleep: async () => null } as unknown as AccountSandboxPool
  async function start() {
    const server = createAresClawServer({ config, accounts, sessions: await restart(), storage, pool })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    return (path: string, cookie = '') => fetch(origin + path, {
      redirect: 'manual',
      method: path === '/_ac' ? 'GET' : 'POST',
      headers: { cookie },
      body: path === '/_ac/login' ? new URLSearchParams({ user: 'user', pass: 'fixture-password' }) : undefined,
    })
  }
  const first = await start()
  const issued = await first('/_ac/login')
  assert.equal(issued.status, 303)
  const oldCookie = issued.headers.getSetCookie()[0]!.split(';')[0]!
  const second = await start()
  assert.equal((await second('/_ac', oldCookie)).headers.get('location'), '/_ac/')
  const rotated = await second('/_ac/login', oldCookie)
  const cookie = rotated.headers.getSetCookie()[0]!.split(';')[0]!
  assert.notEqual(cookie, oldCookie)
  const third = await start()
  assert.equal((await third('/_ac', oldCookie)).headers.get('location'), '/_ac/login')
  assert.equal((await third('/_ac/logout', cookie)).status, 303)
  assert.equal((await (await start())('/_ac', cookie)).headers.get('location'), '/_ac/login')
})
