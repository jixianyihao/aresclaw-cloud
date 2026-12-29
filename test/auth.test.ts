import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { AccountStore, hashPasswordScrypt, validUsername } from '../src/auth/accounts.js'
import { SessionStore } from '../src/auth/sessions.js'
import { isSandboxOriginAllowed } from '../src/server/sandbox-route.js'

describe('AccountStore', () => {
  it('validates usernames and verifies scrypt & legacy sha256 verifiers', () => {
    assert.equal(validUsername('demo1'), true)
    assert.equal(validUsername('alice.smith-01'), true)
    assert.equal(validUsername('../root'), false)
    assert.equal(validUsername(''), false)

    const store = new AccountStore()
    store.add('alice', hashPasswordScrypt('s3cr3t-pass'))
    const legacyDigest = createHash('sha256').update('legacy-pass').digest('hex')
    store.add('bob', legacyDigest)

    assert.equal(store.verify('alice', 's3cr3t-pass'), true)
    assert.equal(store.verify('alice', 'wrong'), false)
    assert.equal(store.verify('bob', 'legacy-pass'), true)
    assert.equal(store.verify('bob', 'wrong'), false)
    assert.equal(store.verify('missing', 'anything'), false)
  })
})

describe('SessionStore', () => {
  it('rate-limits repeated failures per IP', () => {
    let now = 1_000
    const store = new SessionStore({ ttlMs: 60_000, cookieSecure: false, clock: () => now })
    for (let i = 0; i < 8; i++) store.recordFailure('10.0.0.5')
    assert.equal(store.isRateLimited('10.0.0.5'), true)
    assert.equal(store.isRateLimited('10.0.0.6'), false)
    now += 61_000
    assert.equal(store.isRateLimited('10.0.0.5'), false)
  })

  it('aggregates multi-device epoch until all sessions expire or revoke', () => {
    let now = 10_000
    const store = new SessionStore({ ttlMs: 60_000, cookieSecure: true, clock: () => now })
    assert.equal(store.cookieName, '__Host-acaccess')

    const s1 = store.create('demo1')
    const s2 = store.create('demo1')
    assert.equal(s1.epoch, s2.epoch)
    assert.equal(store.getUserState('demo1').activeCount, 2)

    store.revoke(s1.token)
    assert.equal(store.getUserState('demo1').activeCount, 1)
    assert.equal(store.getUserState('demo1').epoch, s2.epoch)

    now += 20_000
    store.touch('demo1')
    assert.equal(store.getUserState('demo1').lastActiveAt, now)

    store.revoke(s2.token)
    assert.equal(store.getUserState('demo1').activeCount, 0)
  })

  it('rejects cross-origin mutating requests', () => {
    const okReq = {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4318', 'sec-fetch-site': 'same-origin' },
    } as unknown as IncomingMessage
    const badReq = {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    } as unknown as IncomingMessage
    const navReq = {
      method: 'GET',
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    } as unknown as IncomingMessage

    assert.equal(isSandboxOriginAllowed(okReq, 'http://127.0.0.1:4318'), true)
    assert.equal(isSandboxOriginAllowed(badReq, 'http://127.0.0.1:4318'), false)
    assert.equal(isSandboxOriginAllowed(navReq, 'http://127.0.0.1:4318'), true)

    const crossSiteOnly = {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
    } as unknown as IncomingMessage
    const badOriginOnly = {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    } as unknown as IncomingMessage
    assert.equal(isSandboxOriginAllowed(crossSiteOnly, 'http://127.0.0.1:4318'), false)
    assert.equal(isSandboxOriginAllowed(badOriginOnly, 'http://127.0.0.1:4318'), false)
  })

  it('switches cookie name and Secure flag based on cookieSecure', () => {
    const httpStore = new SessionStore({ ttlMs: 60_000, cookieSecure: false })
    assert.equal(httpStore.cookieName, 'acaccess')
    const httpCookie = httpStore.buildSetCookie('tok123')
    assert.match(httpCookie, /^acaccess=tok123;/)
    assert.doesNotMatch(httpCookie, /;\s*Secure/i)

    const httpsStore = new SessionStore({ ttlMs: 60_000, cookieSecure: true })
    assert.equal(httpsStore.cookieName, '__Host-acaccess')
    const httpsCookie = httpsStore.buildSetCookie('tok456')
    assert.match(httpsCookie, /^__Host-acaccess=tok456;/)
    assert.match(httpsCookie, /;\s*Secure/i)
  })
})
