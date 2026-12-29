// Injected into native DSH Web at `/` or `/w/{sandbox_id}/`.
// Sends throttled user-activity heartbeats and renders a minimal floating sandbox capsule.
const MIN_INTERVAL_MS = 15_000
let lastSent = 0
let sleeping = false
let createLink

const SANDBOX_ID = typeof window.__ARES_SANDBOX_ID === 'string' ? window.__ARES_SANDBOX_ID : ''
function apiPath(base, query = '') {
  const params = []
  if (query) params.push(query)
  if (SANDBOX_ID) params.push('sandbox_id=' + encodeURIComponent(SANDBOX_ID))
  return params.length ? `${base}?${params.join('&')}` : base
}

function login() {
  location.href = apiPath('/_ac/login')
}

function reportActivity() {
  const now = Date.now()
  if (now - lastSent < MIN_INTERVAL_MS) return
  lastSent = now
  fetch(apiPath('/_ac/api/activity'), { method: 'POST', credentials: 'same-origin' }).catch(() => {})
}

for (const evt of ['pointerdown', 'keydown', 'wheel']) {
  window.addEventListener(evt, reportActivity, { passive: true, capture: true })
}

function takeLaunchTiming() {
  try {
    let launch
    if (location.hash.startsWith('#ac-launch=')) {
      const data = location.hash.slice('#ac-launch='.length)
      history.replaceState(history.state, '', location.pathname + location.search)
      launch = JSON.parse(decodeURIComponent(data))
    } else {
      const key = 'ac:launch:' + SANDBOX_ID
      launch = JSON.parse(sessionStorage.getItem(key))
      sessionStorage.removeItem(key)
    }
    if (['启动', '唤醒', '连接'].includes(launch?.phase) && Number.isFinite(launch.start) &&
        Number.isFinite(launch.elapsed) && launch.elapsed >= 0 && launch.start <= performance.timeOrigin &&
        Math.abs(performance.timeOrigin - launch.start - launch.elapsed) < 30000) return launch
  } catch { /* Timing is optional when browser storage is unavailable. */ }
}

function mountTiming(bar, makeBtn) {
  const launch = takeLaunchTiming()
  const overlayLoaded = performance.timeOrigin + performance.now()
  const seconds = ms => Number.isFinite(ms) && ms >= 0 ? (ms / 1000).toFixed(3) + ' 秒' : '—'
  const panel = document.createElement('div')
  panel.id = 'ac-timing'
  panel.hidden = true
  panel.style.cssText = 'position:absolute;right:0;bottom:calc(100% + 8px);box-sizing:border-box;width:min(282px,calc(100vw - 28px));padding:15px 17px;background:#15222cf5;border:1px solid #ffffff18;border-radius:14px;box-shadow:0 8px 28px #0002;font:13px/1.8 system-ui,sans-serif;font-variant-numeric:tabular-nums;color:#fff'
  const toggle = makeBtn('耗时', () => {
    panel.hidden = !panel.hidden
    toggle.setAttribute('aria-expanded', String(!panel.hidden))
  })
  toggle.setAttribute('aria-controls', panel.id)
  toggle.setAttribute('aria-expanded', 'false')
  toggle.style.color = '#8ee4c9'
  toggle.style.fontVariantNumeric = 'tabular-nums'
  bar.append(toggle, panel)

  function line(label, value) {
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:space-between;gap:10px'
    row.textContent = label
    const number = document.createElement('strong')
    number.style.color = '#8ee4c9'
    number.textContent = value
    row.append(number)
    panel.append(row)
    return number
  }

  let interval
  let firstSend
  function render(t) {
    clearInterval(interval)
    panel.replaceChildren()
    if (launch) {
      line('沙盒' + launch.phase, seconds(launch.elapsed))
      line(launch.phase + '结束到浮层加载', seconds(overlayLoaded - launch.start - launch.elapsed))
    }
    if (!t) {
      toggle.textContent = launch ? `耗时 ${seconds(launch.elapsed)}` : '耗时'
      line('发送消息后显示首字和回复耗时', '')
      return
    }
    firstSend ??= t.start
    const total = line('本轮对话', t.status || '等待回复')
    total.parentElement.style.cssText += ';margin-top:6px;padding-top:6px;border-top:1px solid #ffffff30'
    line('发送到首字', seconds(t.first - t.start))
    const complete = t.status === '已完成' ? t.answer : undefined
    line('发送到完整回复', seconds(complete - t.start))
    if (launch && firstSend === t.start) {
      line('浮层加载到发送', seconds(t.start - overlayLoaded))
      line(launch.phase + '到发送（含输入）', seconds(t.start - launch.start))
      line(launch.phase + '到首字（含输入）', seconds(t.first - launch.start))
      line(launch.phase + '到回复（含输入）', seconds(complete - launch.start))
    }
    if (t.status) {
      toggle.textContent = complete ? '耗时 ' + seconds(complete - t.start) : t.status
      return
    }
    const tick = () => {
      const live = ((performance.timeOrigin + performance.now() - t.start) / 1000).toFixed(1) + ' 秒'
      total.textContent = live
      toggle.textContent = (t.first ? '回复 ' : '等待 ') + live
    }
    tick()
    interval = setInterval(tick, 100)
  }
  render()
  window.addEventListener('ac:timing', e => render(e.detail))
}

function mountCapsule() {
  if (document.getElementById('aresclaw-capsule')) return
  const bar = document.createElement('div')
  bar.id = 'aresclaw-capsule'
  bar.style.cssText = [
    'position:fixed',
    'right:14px',
    'bottom:14px',
    'z-index:2147483000',
    'display:flex',
    'box-sizing:border-box',
    'flex-wrap:wrap',
    'max-width:calc(100vw - 28px)',
    'align-items:center',
    'gap:6px',
    'padding:6px 10px',
    'border-radius:18px',
    'background:rgba(21,34,44,0.86)',
    'color:#fff',
    'font:12px/1 system-ui,-apple-system,sans-serif',
    'box-shadow:0 4px 16px rgba(0,0,0,0.2)',
    'backdrop-filter:blur(6px)',
  ].join(';')

  const makeLink = (label, href) => {
    const a = document.createElement('a')
    a.textContent = label
    a.href = href
    a.style.cssText = 'color:#d7f5ec;text-decoration:none;padding:4px 7px;border-radius:999px;'
    return a
  }

  const makeBtn = (label, onClick) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.style.cssText = 'border:0;background:rgba(255,255,255,0.14);color:#fff;font:inherit;padding:4px 9px;border-radius:999px;cursor:pointer;'
    b.addEventListener('click', onClick)
    return b
  }

  const status = document.createElement('span')
  status.textContent = '云沙盒'
  status.style.cssText = 'padding:0 4px;font-weight:600;color:#8ee4c9;'

  const saveBtn = makeBtn('保存', () => runAction(false))
  const sleepBtn = makeBtn('休眠', () => runAction(true))

  async function runAction(sleep) {
    if (saveBtn.disabled) return
    saveBtn.disabled = sleepBtn.disabled = true
    const label = sleep ? '休眠' : '保存'
    status.textContent = label + '中…'
    try {
      if (sleep) {
        const check = await fetch(apiPath('/_ac/api/sandbox/policy'))
        if (check.status === 401) return login()
        if (!check.ok && check.status !== 404) throw Error()
        const scope = check.ok ? await check.json() : null
        if (scope?.ephemeral && !scope.backupEnabled &&
            !window.confirm('结束本次运行后，沙盒中的文件将丢失。是否继续？')) {
          status.textContent = '云沙盒'
          return
        }
      }
      sleeping = sleep
      const res = await fetch(apiPath(sleep ? '/_ac/api/sleep' : '/_ac/api/sync'), { method: 'POST' })
      if (res.status === 401) return login()
      if (!res.ok) throw Error()
      if (sleep) return window.location.replace(apiPath('/_ac/'))
      const { revision, includesSessions, includesFiles, skippedLargeFiles } = await res.json()
      const omitted = [includesSessions === false && '会话', includesFiles === false && '沙盒文件'].filter(Boolean)
      const skipped = Number(skippedLargeFiles) > 0 ? `，${skippedLargeFiles} 个超大文件未包含` : ''
      status.textContent = !revision ? '暂无可保存的内容' : omitted.length
        ? '本次未保存' + omitted.join('和') + skipped : `已保存 v${revision}${skipped}`
    } catch {
      sleeping = false
      status.textContent = label + '失败'
    } finally {
      saveBtn.disabled = sleepBtn.disabled = sleeping
    }
  }

  createLink = makeLink('+ 新建沙盒', apiPath('/_ac/') + '#new-sandbox')
  createLink.hidden = true
  bar.append(
    status,
    makeLink('门户', apiPath('/_ac/')),
    createLink,
    saveBtn,
    sleepBtn,
  )

  mountTiming(bar, makeBtn)
  document.body.append(bar)
}

if (document.body) mountCapsule()
else window.addEventListener('DOMContentLoaded', mountCapsule, { once: true })

// During a rollout, only rebind an existing, running sandbox.
// User prompts and tool actions are never retried.
let interval = 10_000
let attempts = 0
async function checkConnection() {
  try {
    if (sleeping) return
    const res = await fetch(apiPath('/_ac/api/state', 'connection=1'), { credentials: 'same-origin', signal: AbortSignal.timeout(10_000) })
    if (res.status === 401) return login()
    if (res.status === 503) interval = 2_000
    if (!res.ok) return
    const data = await res.json()
    if (sleeping) return
    if (createLink) createLink.hidden = data.supportsSandboxCreation !== true
    interval = 10_000
    if (data.reconnect) {
      if (++attempts > 3) {
        location.href = apiPath('/_ac/')
        return
      }
      const restored = await fetch(apiPath('/_ac/api/reconnect'), { method: 'POST', credentials: 'same-origin' })
      if (restored.ok && !sleeping) location.reload()
      if (restored.status === 401) return login()
      if (restored.status === 409) location.href = apiPath('/_ac/')
      return
    }
    attempts = 0
    if (['sleeping', 'paused'].includes(data?.sandbox?.state)) {
      location.href = apiPath('/_ac/')
    }
  } catch {
    // Ignore transient network blips.
  } finally {
    setTimeout(checkConnection, interval)
  }
}
setTimeout(checkConnection, 5_000)
