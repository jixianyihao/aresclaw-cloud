import { createHash, randomBytes } from 'node:crypto'
import { CheckFailed, Gateway, continuity, longTask, report, requireCheck } from './web.mjs'
import { database, defaultSandbox, recovery } from './recovery.mjs'

function ticket(raw, origin, account) {
  requireCheck(raw?.startsWith('rest:https://'), 'missing-repository-ticket')
  const url = new URL(raw.slice(5))
  requireCheck(url.origin === origin && url.pathname === '/' + account + '/' && !url.search && !url.hash &&
    /^epoch-\d+$/.test(url.username) && url.password, 'ticket-target-mismatch')
  const authorization = 'Basic ' + Buffer.from(url.username + ':' + url.password).toString('base64')
  return { epoch: BigInt(url.username.slice(6)), authorization }
}

export async function fence(origin, account, env) {
  const current = ticket(env.AC_CHECK_CURRENT, origin, account)
  const stale = ticket(env.AC_CHECK_STALE, origin, account)
  requireCheck(stale.epoch < current.epoch, 'expected-older-ticket')
  const body = randomBytes(64)
  const lock = 'locks/' + createHash('sha256').update(body).digest('hex')
  const request = async (ticket, method, path) => {
    const result = await fetch(origin + '/' + account + '/' + path, {
      headers: { authorization: ticket.authorization }, method, redirect: 'error',
      body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(10_000),
    })
    await result.body?.cancel()
    return result.status
  }
  requireCheck(await request(current, 'HEAD', 'config') === 200, 'missing-repository')
  requireCheck(await request(current, 'HEAD', lock) === 404, 'unexpected-lock')
  try {
    const status = await request(stale, 'POST', lock)
    report({ stage: 'stale-write', status })
    requireCheck(status === 409, 'stale-epoch-not-rejected')
    requireCheck(await request(current, 'POST', lock) === 200 &&
      await request(current, 'HEAD', lock) === 200, 'current-lock-not-written')
  } finally {
    requireCheck(await request(current, 'DELETE', lock) === 200 &&
      await request(current, 'HEAD', lock) === 404, 'remove-probe-lock-' + lock)
  }
  report({ stage: 'probe-lock-removed' })
}

export async function run(args, env) {
  if (!args.length) {
    console.log('Enterprise Web Gateway acceptance checks — no requests made.\nActions: chat | reconnect | long | cycle | outage | failed-restore | fence')
    return
  }
  const [action, guard] = args
  const { AC_CHECK_ORIGIN: origin, AC_CHECK_ACCOUNT: account, AC_CHECK_COOKIE: cookie,
    AC_CHECK_PROVIDER: provider, AC_CHECK_MODEL: model } = env
  requireCheck(['chat', 'reconnect', 'long', 'cycle', 'outage', 'failed-restore', 'fence'].includes(action) &&
    guard === '--isolated' && args.length === 2, 'expected-action-and-isolated-flag')
  requireCheck(origin && account && new URL(origin).origin === origin &&
    (origin.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)), 'expected-https-origin-and-account')
  if (action === 'fence') return fence(origin, account, env)
  requireCheck(cookie && Boolean(provider) === Boolean(model), 'missing-cookie-or-incomplete-model-selection')
  const web = new Gateway(origin, cookie, account, provider, model)
  const state = await web.state()
  if (action === 'chat' || action === 'reconnect') {
    const rolling = action === 'reconnect'
    if (!env.AC_CHECK_PG) return continuity(web, rolling)
    const db = await database(env.AC_CHECK_PG)
    try { return await continuity(web, rolling, async () => (await defaultSandbox(db, account)).cube_sandbox_id) }
    finally { await db.end() }
  }
  if (action === 'long') return longTask(web)
  requireCheck(!state.wsConnections && env.AC_CHECK_DISPOSABLE === account, 'disposable-idle-sandbox-required')
  return recovery(web, action, env)
}

if (import.meta.main) {
  try { await run(process.argv.slice(2), process.env) }
  catch (error) {
    report({ stage: 'incomplete', reason: error instanceof CheckFailed ? error.message : 'check-network-input-and-service-logs' })
    process.exitCode = 1
  }
}
