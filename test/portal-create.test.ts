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
  querySelectorAll() { return [] }
  focus() {}
  setAttribute() {}
}

async function portal(missing: string[] = [], supportsSandboxCreation = true, temporary = false) {
  const html = await readFile(new URL('../public/portal.html', import.meta.url), 'utf8')
  const script = await readFile(new URL('../public/portal.js', import.meta.url), 'utf8')
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1]!, new Control()]))
  const get = (id: string) => nodes.get(id)!
  for (const id of missing) nodes.delete(id)
  const form = get('createSandboxForm')
  form.elements = [get('newSandboxName'), get('newSandboxProfile'), get('createSandboxSubmit')]
  const location = new URL('https://portal.test/_ac/#new-sandbox')
  const sandboxes = [{ sandbox_id: 'alice', name: 'default', isDefault: true, state: 'sleeping' }]
  const posts: string[] = []
  const bodies: unknown[] = []
  const wakes: Response[] = []
  const wake = () => Response.json({ sandbox_id: 'sb-new', redirect: '/w/sb-new/' })
  async function fetch(path: string, init: RequestInit) {
    const url = new URL(path, location)
    if (init.method === 'POST') posts.push(path)
    switch (url.pathname) {
      case '/_ac/api/profiles': return Response.json({ profiles: [{ code: 'standard', name: 'Standard' }] })
      case '/_ac/api/sandbox/policy': return Response.json({ ephemeral: temporary, mode: temporary ? 'ephemeral' : 'pause',
        backupEnabled: !temporary, sessionPersist: true, userPolicyMutable: true })
      case '/_ac/api/overview': return Response.json({
        user: 'alice', sandbox_id: url.searchParams.get('sandbox_id') ?? 'alice',
        sandbox: { state: 'running', idleDeadline: Date.now() + 10_000, skippedLargeFiles: 20 },
        events: [{ type: 'renew', detail: 'internal-id' }, { type: 'dsh-ready', detail: 'internal-id' }],
      })
      case '/_ac/api/sandboxes':
        if (init.method !== 'POST') return Response.json({ sandboxes, supportsSandboxCreation })
        bodies.push(JSON.parse(String(init.body)))
        sandboxes.push({ sandbox_id: 'sb-new', name: 'New', isDefault: false, state: 'sleeping' })
        return Response.json(sandboxes.at(-1))
      case '/_ac/api/wake': return wakes.shift() ?? wake()
      case '/_ac/api/sync': return Response.json({ revision: 7, includesSessions: false, includesFiles: false })
      default: throw Error(path)
    }
  }
  const confirmations: string[] = []
  runInNewContext(script, {
    window: { confirm(text: string) { confirmations.push(text); return false } },
    document: { getElementById: get, querySelectorAll: () => [] },
    location, history: { replaceState(_state: unknown, _title: string, url: string) { location.href = new URL(url, location).href } },
    URL, URLSearchParams, performance, fetch, setInterval() {}, clearInterval() {},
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
  return { get, submit, location, posts, bodies, wakes, confirmations }
}

const create = '/_ac/api/sandboxes'
const enter = '/_ac/api/wake?sandbox_id=sb-new'

it('shows task outcomes without operator settings or raw infrastructure details', async () => {
  const { get, posts, confirmations } = await portal([], true, true)
  assert.match(get('largeFileWarning').textContent, /至少有 20 个文件超过 100 MiB/)
  for (const id of ['userLabel', 'metricIdle', 'wakeBtn', 'profileSummary', 'eventList', 'policyWarning']) {
    assert.doesNotMatch(get(id).textContent + get(id).innerHTML, /internal-id|DSH|备份|销毁|空闲|租期|策略|原生|NaN/)
  }
  get('sleepBtn').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.match(confirmations[0]!, /文件/)
  assert.deepEqual(posts, [])
  get('syncBtn').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.match(get('alertBar').textContent, /未保存会话和沙盒文件/)
})

it('keeps creation unavailable for a direct #new-sandbox link in single-sandbox mode', async () => {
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

it('keeps an unmarked legacy create button from starting a sandbox', async () => {
  const { get, posts } = await portal()
  const button = get('createSandboxSubmit')
  button.value = ''
  get('createSandboxForm').dispatchEvent(Object.assign(new Event('submit'), { submitter: button }))
  await setImmediate()
  assert.deepEqual(posts, [create])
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
