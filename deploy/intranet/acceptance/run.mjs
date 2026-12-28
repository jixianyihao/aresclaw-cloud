import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { AresClaw } from '../../../sdk/aresclaw.ts'
import { CheckFailed, Gateway, continuity, elapsed, longTask, report, requireCheck } from './web.mjs'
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
    // The random, content-addressed probe lock was absent immediately before this test.
    requireCheck(await request(current, 'DELETE', lock) === 200 &&
      await request(current, 'HEAD', lock) === 404, 'remove-probe-lock-' + lock)
  }
  report({ stage: 'probe-lock-removed' })
}

// Count distinct live SDK bindings for this run only, in a single PostgreSQL snapshot.
// A 202, a queue length or a Promise.all length is not a concurrency measurement.
export async function sample(db, ids, interactiveId) {
  const { rows: [row] } = await db.query(
    "SELECT COUNT(DISTINCT s.cube_sandbox_id) FILTER (WHERE a.state='running' AND s.pool_label='sdk-batch')::int AS running," +
    " COUNT(*) FILTER (WHERE a.state='succeeded' AND s.request_id IS NULL)::int AS finished," +
    " COUNT(*) FILTER (WHERE a.state NOT IN ('succeeded','queued','starting','running'))::int AS errors," +
    " EXISTS(SELECT 1 FROM sandbox_runs WHERE cube_sandbox_id=$2 AND pool_label='interactive' AND ended_at IS NULL) AS interactive " +
    'FROM ac_runs a LEFT JOIN sandbox_runs s ON s.request_id=a.id AND s.ended_at IS NULL WHERE a.id=ANY($1::text[])',
    [ids, interactiveId])
  requireCheck(row.interactive && !row.errors, 'job-error-or-interactive-lost')
  return row
}

async function load(web, db, sdk, count, limit) {
  const id = await web.wake()
  const instance = (await defaultSandbox(db, web.account)).cube_sandbox_id
  requireCheck(instance, 'missing-instance')
  const session = await web.create()
  const prompt = async () => {
    const { response, firstSeconds } = await web.chat(session, '仅回复 OK。')
    requireCheck(response.trim().toUpperCase().includes('OK'), 'invalid-interactive-turn')
    return firstSeconds
  }
  const baselineSeconds = await prompt()
  const batch = randomUUID()
  const keys = Array.from({ length: count }, (_, i) => 'lab-' + batch + '-' + i)
  const ids = []
  const started = performance.now()
  let stop = false, peak = 0, duringSeconds, finished = false
  const interrupt = () => { stop = true }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  report({ stage: 'submit', count, batch, baselineSeconds })
  try {
    await sample(db, [], instance)
    for (let offset = 0; offset < keys.length; offset += 10) {
      requireCheck(!stop, 'interrupted')
      const results = await Promise.allSettled(keys.slice(offset, offset + 10).map(async key => {
        const run = await sdk.submit({ mode: 'batch', prompt: '请在沙盒中执行 sleep 120，等待成功后仅回复 OK。' }, key)
        requireCheck(run.run_id, 'missing-run-id')
        ids.push(run.run_id)
      }))
      requireCheck(results.every(r => r.status === 'fulfilled'), 'submit-incomplete')
    }
    while (!stop && elapsed(started) < 600) {
      const state = await sample(db, ids, instance)
      peak = Math.max(peak, state.running)
      if (state.running === count && duringSeconds === undefined) {
        duringSeconds = await prompt()
        requireCheck((await sample(db, ids, instance)).running === count, 'load-ended-during-turn')
      }
      if (state.finished === count) { finished = true; break }
      await sleep(2000)
    }
    report({ stage: 'overlap', peak, target: count, baselineSeconds, duringSeconds, limitSeconds: limit, finished })
    requireCheck(finished && peak === count && duringSeconds <= limit, 'incomplete-overlap-or-over-budget')
    requireCheck((await web.state()).sandbox_id === id &&
      (await defaultSandbox(db, web.account)).cube_sandbox_id === instance, 'interactive-replaced')
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    if (!finished) {
      // Resolve ambiguous submissions by the per-attempt idempotency keys. Never cancel by owner alone.
      const { rows } = await db.query("SELECT id FROM ac_runs WHERE ticket=ANY($1::text[]) AND state IN ('queued','starting','running','waiting')",
        [keys.map(key => 'request:' + key)])
      for (let i = 0; i < rows.length; i += 10) {
        const results = await Promise.allSettled(rows.slice(i, i + 10).map(r => sdk.cancel(r.id)))
        report({ stage: 'cancel-requested', attempted: results.length, rejected: results.filter(r => r.status === 'rejected').length })
      }
    }
  }
}

export async function run(args, env) {
  if (!args.length) {
    console.log('Final v1.2 §6 — no requests made. See README.md.\n1 envd  2 management  3 egress  4 long  5 cycle  6 outage  7 fence + failed-restore  8 load + reconnect')
    return
  }
  const [action, guard, rawCount] = args
  const { AC_CHECK_ORIGIN: origin, AC_CHECK_ACCOUNT: account, AC_CHECK_COOKIE: cookie, AC_CHECK_TOKEN: token,
    AC_CHECK_PROVIDER: provider, AC_CHECK_MODEL: model } = env
  requireCheck(['chat', 'reconnect', 'long', 'cycle', 'outage', 'failed-restore', 'fence', 'load'].includes(action) &&
    guard === '--isolated' && args.length === (action === 'load' ? 3 : 2), 'expected-action-and-isolated-flag')
  requireCheck(origin && account && new URL(origin).origin === origin &&
    (origin.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)), 'expected-https-origin-and-account')
  if (action === 'fence') return fence(origin, account, env)
  requireCheck(cookie && Boolean(provider) === Boolean(model), 'missing-cookie-or-incomplete-model-selection')
  const web = new Gateway(origin, cookie, account, provider, model)
  if (action === 'load') {
    const count = Number(rawCount)
    const limit = Number(env.AC_CHECK_FIRST_SECONDS)
    requireCheck(token && Number.isSafeInteger(count) && count >= 1 && count <= 200 && String(count) === rawCount &&
      Number.isFinite(limit) && limit > 0, 'expected-token-count-1-200-and-first-token-budget')
    const db = await database(env.AC_CHECK_PG)
    try {
      await web.state()
      return await load(web, db, new AresClaw(origin, token), count, limit)
    } finally { await db.end() }
  }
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
