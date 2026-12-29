import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

class Control extends EventTarget {
  innerHTML = ''
  value = ''
  textContent = ''
  disabled = false
  elements: Control[] = []
  classList = { add() {}, remove() {}, toggle() {} }
  dataset = { sandboxId: '' }
  querySelectorAll(): Control[] { return [] }
  focus() {}
  setAttribute() {}
}

async function portal(missing: string[] = [], hasProfiles = true) {
  const html = await readFile(new URL('../public/portal.html', import.meta.url), 'utf8')
  const script = await readFile(new URL('../public/portal.js', import.meta.url), 'utf8')
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1]!, new Control()]))
  const get = (id: string) => nodes.get(id)!
  for (const id of missing) nodes.delete(id)
  const form = get('createSandboxForm')
  form.elements = [get('newSandboxName'), get('newSandboxProfile'), get('createSandboxSubmit')]
  const location = new URL('https://portal.test/_ac/#new-sandbox')
  const sandboxes = [{ sandbox_id: 'alice', name: 'default', isDefault: true, state: 'sleeping', profileCode: 'standard' }]
  const chips = new Map<string, Control>()
  get('sandboxList').querySelectorAll = () => sandboxes.map(item => {
    const button = new Control()
    button.dataset.sandboxId = item.sandbox_id
    chips.set(item.sandbox_id, button)
    return button
  })
  const overviews: Promise<Response>[] = []
  const posts: string[] = []
  const bodies: unknown[] = []
  const wakes: Response[] = []
  const syncs: Response[] = []
  const sandbox = { state: 'running', idleDeadline: Date.now() + 10_000, skippedLargeFiles: 20,
    lastSnapshotId: 'abcdef1234567890', syncError: null as string | null, sessionsExcluded: false }
  let poll!: () => void
  const wake = () => Response.json({ sandbox_id: 'sb-new', redirect: '/w/sb-new/' })
  async function fetch(path: string, init: RequestInit) {
    const url = new URL(path, location)
    if (init.method === 'POST') posts.push(path)
    switch (url.pathname) {
      case '/_ac/api/profiles': return Response.json({ profiles: hasProfiles ? [{ code: 'standard', name: 'Standard' }] : [] })
      case '/_ac/api/overview': return overviews.shift() ?? Response.json({
        user: 'alice', sandbox_id: url.searchParams.get('sandbox_id') ?? 'alice',
        sandbox,
        events: [{ type: 'renew', detail: 'internal-id' }, { type: 'dsh-ready', detail: 'internal-id' }, { type: 'sync-skipped' }],
      })
      case '/_ac/api/sandboxes':
        if (init.method !== 'POST') return Response.json({ sandboxes })
        bodies.push(JSON.parse(String(init.body)))
        sandboxes.push({ sandbox_id: 'sb-new', name: 'New', isDefault: false, state: 'sleeping', profileCode: 'standard' })
        return Response.json(sandboxes.at(-1))
      case '/_ac/api/wake': return wakes.shift() ?? wake()
      case '/_ac/api/sync': return syncs.shift() ?? Response.json({ snapshotId: 'abcdef1234567890', updatedAt: Date.now(), skippedLargeFiles: 2 })
      case '/_ac/api/sleep': return Response.json({ state: 'paused', snapshotId: 'abcdef1234567890', updatedAt: Date.now() })
      default: throw Error(path)
    }
  }
  runInNewContext(script, {
    window: { confirm: () => true },
    document: { getElementById: get, querySelectorAll: () => [] },
    location, history: { replaceState(_state: unknown, _title: string, url: string) { location.href = new URL(url, location).href } },
    URL, URLSearchParams, performance, fetch, setInterval(fn: () => void) { poll = fn }, clearInterval() {},
  })
  await setImmediate()
  assert.match(get('userLabel').textContent, /alice/)
  get('newSandboxName').value = ' New '
  const markup = html.match(/<form id="createSandboxForm"[\s\S]*?<\/form>/)![0]
  const buttons = [...markup.matchAll(/<button type="submit"([^>]*)>/g)]
    .map(m => ({ value: m[1]!.match(/value="([^"]+)"/)?.[1] ?? '' }))
  assert.equal(buttons.length, 2)
  get('createSandboxSubmit').value = buttons[0]!.value
  const submit = (index?: number) => {
    const event = new Event('submit', { cancelable: true })
    form.dispatchEvent(Object.assign(event, { submitter: index === undefined ? null : buttons[index] }))
    assert.ok(event.defaultPrevented)
  }
  return { get, submit, location, posts, bodies, wakes, syncs, sandbox, sandboxes, poll, chips, overviews }
}

const create = '/_ac/api/sandboxes'
const enter = '/_ac/api/wake?sandbox_id=sb-new'

it('shows task outcomes without operator settings or raw infrastructure details', async () => {
  const { get, posts } = await portal([], true)
  assert.match(get('largeFileWarning').textContent, /至少有 20 个超大文件未能备份/)
  for (const id of ['userLabel', 'metricIdle', 'wakeBtn', 'profileSummary', 'eventList']) {
    assert.doesNotMatch(get(id).textContent + get(id).innerHTML, /internal-id|DSH|销毁|空闲|租期|策略|原生|NaN/)
  }
  get('syncBtn').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual(posts, ['/_ac/api/sync'])
  assert.match(get('alertBar').textContent, /内容已保存（abcdef123456），2 个超大文件未保存/)
})

it('removes a recovered backup warning without clearing other portal messages', async () => {
  const { get, sandbox, poll } = await portal()
  get('alertBar').textContent = '操作结果'
  sandbox.syncError = 'backup-failed'
  poll()
  await setImmediate()
  const messages = () => get('alertBar').textContent + get('largeFileWarning').textContent
  assert.match(messages(), /最近一次备份失败/)
  sandbox.syncError = null
  poll()
  await setImmediate()
  assert.doesNotMatch(messages(), /最近一次备份失败/)
  assert.match(messages(), /20 个超大文件/)
  assert.equal(get('alertBar').textContent, '操作结果')
})

it('does not promise automatic backup or report historical snapshots as newly saved', async () => {
  const { get, syncs } = await portal()
  assert.doesNotMatch(get('metricSynced').textContent, /自动/)
  assert.match(get('eventList').innerHTML, /未创建新备份/)
  for (const snapshotId of [null, 'previous-backup']) {
    syncs.push(Response.json({ backupEnabled: false, snapshotId, updatedAt: snapshotId ? Date.now() : null }))
    get('syncBtn').dispatchEvent(new Event('click'))
    await setImmediate()
    assert.match(get('alertBar').textContent, /本次未备份.*下载/)
  }
})

it('explains session exclusions before sleep and after a partial save', async () => {
  const { get, sandbox, syncs, poll } = await portal()
  sandbox.sessionsExcluded = true
  poll()
  await setImmediate()
  assert.match(get('largeFileWarning').textContent, /备份不包含会话和附件/)
  syncs.push(Response.json({ snapshotId: 'abcdef1234567890', sessionsExcluded: true, skippedLargeFiles: 2 }))
  get('syncBtn').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.match(get('alertBar').textContent, /会话和附件.*2 个超大文件/)
  assert.doesNotMatch(get('alertBar').textContent, /内容已保存/)
})

it('disables only the unavailable default and recovers when its binding is fixed', async () => {
  const { get, sandboxes, poll } = await portal()
  Object.assign(sandboxes[0]!, { profileUnavailable: true })
  poll()
  await setImmediate()
  assert.equal(get('wakeBtn').disabled, true)
  assert.equal(get('newSandboxToggle').disabled, false)
  assert.match(get('largeFileWarning').textContent, /默认沙盒暂不可用/)
  Object.assign(sandboxes[0]!, { profileUnavailable: undefined })
  poll()
  await setImmediate()
  assert.equal(get('wakeBtn').disabled, false)
  assert.doesNotMatch(get('largeFileWarning').textContent, /默认沙盒暂不可用/)
})

it('blocks actions on switch until the selected overview succeeds', async () => {
  const { get, posts, sandboxes, poll, chips, overviews } = await portal()
  sandboxes.push({ ...sandboxes[0]!, sandbox_id: 'second', name: 'Second', isDefault: false, state: 'running' })
  poll()
  await setImmediate()
  assert.equal(get('sleepBtn').disabled, false)
  const pending = Promise.withResolvers<Response>()
  overviews.push(pending.promise)
  chips.get('second')!.dispatchEvent(new Event('click'))
  for (const button of ['sleepBtn', 'wakeBtn', 'syncBtn']) {
    assert.equal(get(button).disabled, true)
    get(button).dispatchEvent(new Event('click'))
  }
  await setImmediate()
  assert.deepEqual(posts, [])
  pending.resolve(Response.json({}, { status: 503 }))
  await setImmediate()
  assert.equal(get('sleepBtn').disabled, true)
  poll()
  await setImmediate()
  assert.equal(get('sleepBtn').disabled, false)
  assert.match(get('userLabel').textContent, /Second/)
  get('sleepBtn').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual(posts, ['/_ac/api/sleep?sandbox_id=second'])
})

it('keeps creation unavailable when no profiles are visible', async () => {
  const { get, posts, submit } = await portal([], false)
  submit()
  await setImmediate()
  assert.deepEqual(posts, [])
  assert.equal(get('newSandboxToggle').disabled, true)
})

it('enters the new sandbox on default submit and ignores a double submission', async () => {
  const { submit, location, posts, bodies } = await portal()
  submit()
  submit()
  await setImmediate()
  assert.deepEqual(bodies, [{ name: 'New', profileCode: 'standard' }])
  assert.deepEqual(posts, [create, enter])
  assert.equal(location.pathname, '/w/sb-new/')
})

for (const missing of [['launchTimer', 'launchPhase', 'launchElapsed'], ['launchElapsed'], ['launchPhase']]) {
  it('can enter without timer markup: ' + missing.join(', '), async () => {
    const { submit, location, posts } = await portal(missing)
    submit()
    await setImmediate()
    assert.deepEqual(posts, [create, enter])
    assert.equal(location.pathname, '/w/sb-new/')
  })
}

it('selects the created sandbox without waking it on secondary submit', async () => {
  const { submit, location, posts } = await portal()
  submit(1)
  await setImmediate()
  assert.deepEqual(posts, [create])
  assert.equal(location.pathname, '/_ac/')
  assert.equal(location.searchParams.get('sandbox_id'), 'sb-new')
})

for (const failure of ['quota', 'mismatch']) {
  it('keeps the new selection and retries wake without a second create after ' + failure, async () => {
    const { get, submit, location, posts, wakes } = await portal()
    wakes.push(failure === 'quota' ? Response.json({ error: 'sandbox-quota-exceeded' }, { status: 429 })
      : Response.json({ sandbox_id: 'alice', redirect: '/' }))
    submit(0)
    await setImmediate()
    assert.equal(location.searchParams.get('sandbox_id'), 'sb-new')
    assert.equal(get('wakeBtn').disabled, false)
    assert.match(get('alertBar').textContent, /已创建.*重试/)
    get('wakeBtn').dispatchEvent(new Event('click'))
    await setImmediate()
    assert.deepEqual(posts, [create, enter, enter])
    assert.equal(location.pathname, '/w/sb-new/')
  })
}
