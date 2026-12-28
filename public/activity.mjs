// Injected into native DSH Web at `/` or `/w/{sandbox_id}/`.
// Sends throttled user-activity heartbeats and renders a minimal floating sandbox capsule.
const MIN_INTERVAL_MS = 15_000
let lastSent = 0
let sleeping = false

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
    'align-items:center',
    'gap:6px',
    'padding:6px 10px',
    'border-radius:999px',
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

  let actionBusy = false
  let saveBtn
  let sleepBtn

  const setBusy = (busy) => {
    actionBusy = busy
    if (saveBtn) saveBtn.disabled = busy
    if (sleepBtn) sleepBtn.disabled = busy
  }

  saveBtn = makeBtn('保存', async () => {
    if (actionBusy) return
    setBusy(true)
    status.textContent = '保存中...'
    try {
      const res = await fetch(apiPath('/_ac/api/sync'), { method: 'POST', credentials: 'same-origin' })
      if (res.status === 401) return login()
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      status.textContent = `已存 v${data.revision}`
    } catch {
      status.textContent = '保存失败'
    } finally {
      setBusy(false)
    }
  })

  sleepBtn = makeBtn('休眠', async () => {
    if (actionBusy) return
    setBusy(true)
    sleeping = true
    status.textContent = '休眠中...'
    try {
      const res = await fetch(apiPath('/_ac/api/sleep'), { method: 'POST', credentials: 'same-origin' })
      if (res.status === 401) return login()
      if (!res.ok) throw new Error(String(res.status))
      window.location.replace(apiPath('/_ac/'))
    } catch {
      sleeping = false
      status.textContent = '休眠失败'
      setBusy(false)
    }
  })

  bar.append(
    status,
    makeLink('门户', apiPath('/_ac/')),
    saveBtn,
    sleepBtn,
  )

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
