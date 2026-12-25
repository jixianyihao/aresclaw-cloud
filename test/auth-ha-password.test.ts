import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/agent/db.js'
import { AccountStore } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'

const request = (token: string) => ({ headers: { cookie: '__Host-acaccess=' + token } }) as IncomingMessage

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-auth-ha-'))
  const first = await openDatabase(dir)
  const second = await openDatabase(dir)
  t.after(async () => {
    await Promise.all([first.close(), second.close()])
    await rm(dir, { recursive: true, force: true })
  })
  const accounts = new AccountStore()
  accounts.add('alice', 'a'.repeat(64))
  const key = randomBytes(32).toString('hex')
  let now = 1_000
  const options = { ttlMs: 60_000, clock: () => now, cookieSecure: true }
  const a = new SessionStore(options)
  const b = new SessionStore(options)
  await a.restorePasswords(first, accounts, key)
  await b.restorePasswords(second, accounts, key)
  return { a, b, first, accounts, expire: () => { now += options.ttlMs } }
}

it('shares password logins between live gateways and checks the DB on rotation and logout', async t => {
  const { a, b, first } = await setup(t)
  const old = await a.createPassword('alice')
  const req = request(old.token)
  assert.equal(b.getFromRequest(req), undefined)
  assert.equal((await b.getSharedSession(req))?.epoch, old.epoch)
  const next = await b.createPassword('alice', old.token)
  assert.equal(await a.getSharedSession(req), undefined)
  const rotated = request(next.token)
  assert.equal((await a.getSharedSession(rotated))?.user, 'alice')
  const stored = JSON.stringify(await first.rows('SELECT * FROM ac_web_sessions'))
  assert.ok(!stored.includes(old.token) && !stored.includes(next.token))
  await a.revoke(next.token)
  assert.equal(await b.getSharedSession(rotated), undefined)
  assert.equal(b.getUserState('alice').activeCount, 0)
})

it('does not trust cached credentials after tampering, verifier change, expiry or DB errors', async t => {
  const { a, b, first, accounts, expire } = await setup(t)
  const issue = async () => {
    const req = request((await a.createPassword('alice')).token)
    assert.equal((await b.getSharedSession(req))?.user, 'alice')
    return req
  }
  const forged = await issue()
  await first.rows("UPDATE ac_web_sessions SET epoch='forged'")
  assert.equal(await b.getSharedSession(forged), undefined)
  const changed = await issue()
  accounts.add('alice', 'b'.repeat(64))
  assert.equal(await b.getSharedSession(changed), undefined)
  const stale = await issue()
  expire()
  assert.equal(await b.getSharedSession(stale), undefined)
  const valid = await issue()
  await first.rows('ALTER TABLE ac_web_sessions RENAME TO unavailable')
  await assert.rejects(b.getSharedSession(valid))
})
