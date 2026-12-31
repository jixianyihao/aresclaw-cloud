const el = (id) => document.getElementById(id)

const STATE_LABELS = {
  sleeping: '未运行', paused: '已休眠', waking: '正在启动',
  running: '运行中', syncing: '正在处理', error: '运行异常',
}

const EVENT_LABELS = {
  wake: '开始启动', 'sandbox-created': '运行环境已创建', 'sandbox-paused': '已休眠',
  'sandbox-resumed': '已恢复运行', 'state-restored': '已恢复备份内容', 'dsh-ready': '对话已就绪',
  'sync-ok': '备份完成', 'sync-skipped': '未创建新备份', 'sync-error': '备份失败',
  sleep: '已结束运行', error: '运行异常',
}

const PROFILE_LABELS = { standard: '标准', developer: '开发' }

let currentUser = ''
let selectedSandboxId = new URLSearchParams(location.search).get('sandbox_id') || ''
let sandboxList = []
let profilesList = []
let canCreate = false
let busyAction = false
let navigating = false
const openNewSandbox = location.hash === '#new-sandbox'

function activeSandbox() {
  return selectedSandboxId
    ? sandboxList.find(item => item.sandbox_id === selectedSandboxId)
    : sandboxList.find(item => item.isDefault)
}

function sandboxPath(path) {
  const selected = selectedSandboxId
  if (!selected || (currentUser && selected === currentUser)) return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}sandbox_id=${encodeURIComponent(selected)}`
}

function syncUrlSandbox() {
  const url = new URL(location.href)
  if (selectedSandboxId && (!currentUser || selectedSandboxId !== currentUser)) {
    url.searchParams.set('sandbox_id', selectedSandboxId)
  } else {
    url.searchParams.delete('sandbox_id')
  }
  history.replaceState(null, '', url.pathname + url.search)
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function fmtTime(ts) {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function showAlert(message, kind = 'info-bar') {
  const bar = el('alertBar')
  bar.textContent = message
  bar.className = `alert ${kind}`
}

function clearAlert() {
  el('alertBar').className = 'alert hidden'
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  if (res.status === 401) {
    location.href = sandboxPath('/_ac/login')
    throw new Error('login-required')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status })
  return data
}

const actionErrors = {
  'sandbox-busy': '沙盒正在使用中，请稍后重试。',
  'background-task-active': '任务仍在执行，请在任务结束后重试。',
  'sandbox-pause-unavailable': '原沙盒不可用，当前没有可用备份。请联系管理员。',
  'sandbox-recovery-unavailable': '原沙盒已丢失，没有可用备份。请联系管理员。',
  'sandbox-busy-or-missing': '沙盒不存在或正在使用中，暂时无法删除。',
  'sandbox-not-found': '目标沙盒不存在或已被删除。',
  'sandbox-forbidden': '无权访问该沙盒。',
  'invalid-sandbox-name': '请输入 1 到 64 个字符的沙盒名称。',
  'sandbox-limit-reached': '已达到沙盒数量上限，无法新建沙盒。',
  'profile-not-allowed': '当前账号不能使用这个沙盒类型。',
  'invalid-profile': '沙盒类型不可用，请重新选择。',
  'profile-unavailable': '此沙盒暂不可用，请选择其他沙盒或联系管理员。',
  'sandbox-quota-exceeded': '已达到同时运行的沙盒数量或资源上限，请将其他沙盒休眠后重试。',
  'sandbox-restore-limit': '同时恢复的沙盒过多，请稍后重试。',
}

function profileBadge(code) {
  return PROFILE_LABELS[code] || profilesList.find(p => p.code === code)?.name || '其他'
}

function updateProfileSummary() {
  const profile = profilesList.find(p => p.code === el('newSandboxProfile').value)
  el('profileSummary').textContent = profile?.allowSkillInstall ? '支持安装个人技能' : '使用预装技能'
}

function renderProfiles() {
  const select = el('newSandboxProfile')
  if (!select) return
  const prev = select.value
  select.innerHTML = profilesList
    .map((p) => `<option value="${esc(p.code)}">${esc(PROFILE_LABELS[p.code] || p.name)}</option>`)
    .join('')
  if (prev && profilesList.some((p) => p.code === prev)) {
    select.value = prev
  } else if (profilesList.some((p) => p.code === 'standard')) {
    select.value = 'standard'
  }
  updateProfileSummary()
}

function renderSandboxes() {
  const bar = el('sandboxBar')
  const list = el('sandboxList')
  const delBtn = el('deleteSandboxBtn')
  if (!bar || !list) return
  bar.classList.toggle('hidden', !canCreate && sandboxList.length < 2)
  el('newSandboxToggle').disabled = !canCreate || busyAction
  el('newSandboxToggle').classList.toggle('hidden', !canCreate)
  if (!canCreate) showCreateForm(false)
  const current = activeSandbox()
  if (current && selectedSandboxId !== current.sandbox_id) {
    selectedSandboxId = current.sandbox_id
    syncUrlSandbox()
  }
  list.innerHTML = sandboxList
    .map((w) => {
      const isActive = current && w.sandbox_id === current.sandbox_id
      const stateTitle = STATE_LABELS[w.state] || '状态未知'
      return `<button type="button" class="sandbox-chip ${isActive ? 'active' : ''}" role="tab" aria-selected="${isActive ? 'true' : 'false'}" data-sandbox-id="${esc(w.sandbox_id)}" title="${esc(stateTitle)}">
        <span class="sandbox-dot ${esc(w.state)}" aria-hidden="true"></span>
        <span>${esc(w.name)}</span>
        <span class="sandbox-badge">${esc(profileBadge(w.profileCode))}</span>
      </button>`
    })
    .join('')
  for (const btn of list.querySelectorAll('.sandbox-chip')) {
    btn.addEventListener('click', () => {
      const nextSandboxId = btn.dataset.sandboxId
      if (!nextSandboxId || nextSandboxId === selectedSandboxId || busyAction) return
      disableSandboxActions()
      selectedSandboxId = nextSandboxId
      syncUrlSandbox()
      clearAlert()
      renderSandboxes()
      void refresh().catch(() => {
        if (selectedSandboxId === nextSandboxId) showAlert('加载失败，请稍后重试。', 'error-bar')
      })
    })
  }
  const canDelete = Boolean(current && !current.isDefault && current.state === 'sleeping')
  delBtn.classList.toggle('hidden', !canDelete)
  delBtn.disabled = busyAction || !canDelete
}

async function loadSandboxesAndProfiles() {
  const requested = selectedSandboxId
  const [{ sandboxes }, { profiles }] = await Promise.all([
    api('/_ac/api/sandboxes'),
    api('/_ac/api/profiles'),
  ])
  if (requested !== selectedSandboxId) return
  sandboxList = sandboxes || []
  profilesList = profiles || []
  canCreate = profilesList.length > 0
  renderProfiles()
  renderSandboxes()
}

el('newSandboxProfile')?.addEventListener('change', updateProfileSummary)

function showCreateForm(open) {
  if (open && !canCreate) return
  el('createSandboxForm').classList.toggle('hidden', !open)
  el('newSandboxToggle').setAttribute('aria-expanded', String(open))
  if (open) el('newSandboxName').focus()
  else el('newSandboxName').value = ''
}

el('newSandboxToggle')?.addEventListener('click', () => {
  showCreateForm(el('createSandboxForm').classList.contains('hidden'))
})

el('createSandboxCancel')?.addEventListener('click', () => {
  showCreateForm(false)
  el('newSandboxToggle').focus()
})

el('createSandboxForm')?.addEventListener('submit', (event) => {
  event.preventDefault()
  if (busyAction || !canCreate) return
  const name = el('newSandboxName').value.trim()
  const profileCode = el('newSandboxProfile').value
  const launch = (event.submitter ?? el('createSandboxSubmit'))?.value === 'launch'
  if (!name || !profileCode) return
  void runAction('正在创建沙盒…', async () => {
    const created = await api('/_ac/api/sandboxes', {
      method: 'POST',
      body: JSON.stringify({ name, profileCode }),
    })
    if (!created.sandbox_id || created.isDefault) throw new Error('未获取到新沙盒 ID')
    showCreateForm(false)
    selectedSandboxId = created.sandbox_id
    syncUrlSandbox()
    sandboxList.push(created)
    renderSandboxes()
    if (launch) {
      showAlert(`正在启动新沙盒「${created.name}」…`)
      try {
        return await enterSandbox()
      } catch (err) {
        showAlert(`已创建「${created.name}」，启动失败。${actionErrors[err.message] || '请稍后重试。'} 可点击「进入沙盒」重试。`, 'error-bar')
      }
    } else {
      showAlert(`已创建「${created.name}」，进入时启动沙盒。`)
    }
  })
})

el('deleteSandboxBtn')?.addEventListener('click', () => {
  const current = activeSandbox()
  if (!current || current.isDefault || busyAction) return
  if (!window.confirm(`确认删除沙盒「${current.name}」？此操作会移除沙盒记录。`)) return
  void runAction('正在删除沙盒…', async () => {
    await api(`/_ac/api/sandboxes/${encodeURIComponent(current.sandbox_id)}`, { method: 'DELETE' })
    selectedSandboxId = currentUser || ''
    syncUrlSandbox()
    await loadSandboxesAndProfiles()
    showAlert(`已删除沙盒「${current.name}」。`)
  })
})

async function refresh() {
  await loadSandboxesAndProfiles().catch(() => {})
  const requested = selectedSandboxId
  const state = await api(sandboxPath('/_ac/api/overview'))
  if (requested !== selectedSandboxId) return
  if (requested && state.sandbox_id !== requested) throw new Error('返回的沙盒与选择不一致')
  currentUser = state.user || currentUser
  if (!selectedSandboxId && state.sandbox_id) selectedSandboxId = state.sandbox_id

  const selected = activeSandbox()
  const sandboxSuffix = selected ? ` · ${selected.name}` : ''
  el('userLabel').textContent = `${state.user}${sandboxSuffix}`
  const sb = state.sandbox
  const pill = el('sandboxPill')
  pill.textContent = STATE_LABELS[sb.state] || '状态未知'
  pill.className = `status-pill ${sb.state}`

  el('metricState').textContent = pill.textContent
  el('metricIdle').textContent = selected?.name || '默认沙盒'

  el('metricSnapshot').textContent = sb.lastSnapshotId ? sb.lastSnapshotId.slice(0, 12) : '尚未备份'
  el('metricSynced').textContent = sb.lastSnapshotId && sb.lastSyncedAt ? `上次备份于 ${fmtTime(sb.lastSyncedAt)}` : '重要文件请及时下载'
  el('metricProfile').textContent = selected ? profileBadge(selected.profileCode) : '标准'
  el('metricSkillNote').textContent = selected?.profileUnavailable ? '暂不可用'
    : selected?.allowSkillInstall ? '支持安装个人技能' : '使用预装技能'

  el('wakeBtn').disabled = busyAction || Boolean(selected?.profileUnavailable)
  el('wakeBtn').textContent = selected?.profileUnavailable ? '暂时无法进入' : sb.state === 'running' ? '继续对话' : '进入沙盒'
  el('syncBtn').disabled = busyAction || sb.state !== 'running'
  el('sleepBtn').disabled = busyAction || sb.state !== 'running'

  const warning = el('largeFileWarning')
  const messages = []
  if (selected?.profileUnavailable) messages.push('默认沙盒暂不可用，请选择其他沙盒或联系管理员。')
  if (sb.syncError) messages.push('最近一次备份失败，请重试。')
  if (sb.sessionsExcluded) messages.push('备份不包含会话和附件，请另行保存重要内容。')
  if (sb.skippedLargeFiles > 0) messages.push(`至少有 ${sb.skippedLargeFiles} 个超大文件未能备份，请另行下载。`)
  warning.textContent = messages.join(' ')
  warning.classList.toggle('hidden', !messages.length)

  const events = (state.events || []).filter(ev => Object.hasOwn(EVENT_LABELS, ev.type))
  const eventList = el('eventList')
  if (events.length === 0) {
    eventList.innerHTML = '<li class="empty">暂无事件记录。</li>'
  } else {
    eventList.innerHTML = events
      .map(
        (ev) => `<li>
          <span class="event-time">${esc(fmtTime(ev.at))}</span>
          <span class="event-type">${esc(EVENT_LABELS[ev.type])}</span>
          <span class="mono muted">${esc(Number.isFinite(ev.elapsedMs?.total) ? (ev.elapsedMs.total / 1000).toFixed(2) + ' 秒' : '')}</span>
        </li>`,
      )
      .join('')
  }
}

function disableSandboxActions() {
  el('wakeBtn').disabled = true
  el('syncBtn').disabled = true
  el('sleepBtn').disabled = true
}

async function runAction(label, fn) {
  if (busyAction) return
  busyAction = true
  disableSandboxActions()
  for (const control of el('createSandboxForm').elements) control.disabled = true
  el('newSandboxToggle').disabled = true
  if (el('deleteSandboxBtn')) el('deleteSandboxBtn').disabled = true
  showAlert(label)
  try {
    await fn()
  } catch (err) {
    showAlert(actionErrors[err.message] || '操作失败，请稍后重试。', 'error-bar')
  } finally {
    busyAction = false
    for (const control of el('createSandboxForm').elements) control.disabled = false
    el('newSandboxToggle').disabled = !canCreate
    if (!navigating) await refresh().catch(() => {})
  }
}

function startLaunchTimer(phase, start) {
  const timer = el('launchTimer')
  const label = el('launchPhase')
  const elapsed = el('launchElapsed')
  if (!timer || !label || !elapsed) return
  label.textContent = `正在${phase}沙盒`
  timer.classList.remove('hidden')
  const tick = () => { elapsed.textContent = ((performance.now() - start) / 1000).toFixed(1) + ' 秒' }
  tick()
  const interval = setInterval(tick, 100)
  return () => {
    clearInterval(interval)
    if (navigating) label.textContent = '正在打开对话页'
    else timer.classList.add('hidden')
  }
}

async function enterSandbox() {
  const target = selectedSandboxId
  const state = activeSandbox()?.state
  const phase = state === 'paused' ? '唤醒' : state === 'running' ? '连接' : '启动'
  const start = performance.now()
  const stopTimer = startLaunchTimer(phase, start)
  try {
    const res = await api(sandboxPath('/_ac/api/wake'), { method: 'POST' })
    const elapsed = performance.now() - start
    if (target && res.sandbox_id !== target) throw new Error('返回的沙盒与所选沙盒不一致')
    if (!res.redirect && target && target !== currentUser) throw new Error('未获取到新沙盒地址')
    const dest = new URL(res.redirect || '/', location.href)
    const timing = { phase, start: performance.timeOrigin + start, elapsed }
    const key = res.sandbox_id === currentUser ? '' : res.sandbox_id
    try { sessionStorage.setItem('ac:launch:' + key, JSON.stringify(timing)) } catch { /* storage disabled */ }
    location.href = dest.href
    navigating = true
  } finally {
    stopTimer?.()
  }
}

el('wakeBtn').addEventListener('click', () => {
  if (el('wakeBtn').disabled) return
  void runAction('正在进入沙盒…', enterSandbox)
})

el('syncBtn').addEventListener('click', () => {
  if (el('syncBtn').disabled) return
  void runAction('正在备份…', async () => {
    const res = await api(sandboxPath('/_ac/api/sync'), { method: 'POST' })
    if (res.backupEnabled === false) return showAlert('本次未备份，请及时下载重要文件。')
    const skipped = Number(res.skippedLargeFiles) > 0 ? `，${res.skippedLargeFiles} 个超大文件未保存，请及时下载` : ''
    if (res.sessionsExcluded && res.snapshotId) {
      return showAlert(`文件已备份（${res.snapshotId.slice(0, 12)}），未包含会话和附件${skipped}。`)
    }
    showAlert(res.snapshotId
      ? `内容已保存（${res.snapshotId.slice(0, 12)}）${skipped}。`
      : res.updatedAt ? `内容已保存${skipped}。` : '未确认备份结果，请稍后重试。')
  })
})

el('sleepBtn').addEventListener('click', () => {
  if (el('sleepBtn').disabled) return
  void runAction('正在休眠…', async () => {
    await api(sandboxPath('/_ac/api/sleep'), { method: 'POST' })
    showAlert('沙盒已休眠。')
  })
})

disableSandboxActions()
void refresh()
  .then(() => {
    if (openNewSandbox) showCreateForm(true)
  })
  .catch(() => showAlert('加载失败，请稍后重试。', 'error-bar'))
setInterval(() => {
  if (!busyAction) void refresh().catch(() => {})
}, 8000)
