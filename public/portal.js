const el = (id) => document.getElementById(id)

const STATE_LABELS = {
  sleeping: '未运行', paused: '已休眠', waking: '正在启动',
  running: '运行中', syncing: '正在保存', error: '运行异常',
}

const EVENT_LABELS = {
  wake: '开始启动', 'sandbox-created': '运行环境已创建', 'sandbox-paused': '已休眠',
  'sandbox-resumed': '已恢复运行', 'state-restored': '已恢复保存内容', 'dsh-ready': '对话已就绪',
  'sync-ok': '保存完成', 'sync-skipped': '内容无变化', 'sync-error': '保存失败',
  sleep: '已结束运行', error: '运行异常',
}

const PROFILE_LABELS = { standard: '标准', developer: '开发', batch: '批处理' }

let currentFiles = []
let currentUser = ''
let selectedSandboxId = new URLSearchParams(location.search).get('sandbox_id') || ''
let sandboxList = []
let profilesList = []
let canCreate = false
let selectedSessionId = null
let busyAction = false
let navigating = false
let prepareAssets = false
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

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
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
  'sandbox-pause-unavailable': '暂时无法恢复沙盒，请稍后重试。',
  'sandbox-busy-or-missing': '沙盒不存在或正在使用中，暂时无法删除。',
  'sandbox-not-found': '目标沙盒不存在或已被删除。',
  'sandbox-forbidden': '无权访问该沙盒。',
  'invalid-sandbox-name': '请输入 1 到 64 个字符的沙盒名称。',
  'sandbox-limit-reached': '已达到沙盒数量上限，无法新建沙盒。',
  'sandbox-policy-disabled': '暂时无法新建沙盒。',
  'profile-not-allowed': '当前账号不能使用这个沙盒类型。',
  'invalid-profile': '沙盒类型不可用，请重新选择。',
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
      selectedSandboxId = nextSandboxId
      selectedSessionId = null
      syncUrlSandbox()
      clearAlert()
      renderSandboxes()
      void loadSaveScope().catch(() => {})
      void refresh().catch((err) => showAlert('加载失败，请稍后重试。', 'error-bar'))
    })
  }
  const canDelete = Boolean(current && !current.isDefault && current.state === 'sleeping')
  delBtn.classList.toggle('hidden', !canDelete)
  delBtn.disabled = busyAction || !canDelete
}

async function loadSandboxesAndProfiles() {
  const requested = selectedSandboxId
  try {
    const [{ sandboxes, supportsSandboxCreation }, { profiles }] = await Promise.all([
      api('/_ac/api/sandboxes'),
      api('/_ac/api/profiles'),
    ])
    if (requested !== selectedSandboxId) return
    sandboxList = sandboxes || []
    profilesList = profiles || []
    canCreate = supportsSandboxCreation === true && profilesList.length > 0
    renderProfiles()
    renderSandboxes()
  } catch (err) {
    if (err.status === 404) {
      canCreate = false
      el('sandboxBar')?.classList.add('hidden')
      return
    }
    throw err
  }
}

async function readSaveScope() {
  try {
    return await api(sandboxPath('/_ac/api/sandbox/policy'))
  } catch (err) {
    if (err.status !== 404) throw err
  }
}

async function loadSaveScope() {
  const requested = selectedSandboxId
  const scope = await readSaveScope()
  if (requested !== selectedSandboxId) return
  const warning = el('policyWarning')
  const excludesFiles = scope?.backupEnabled === false
  const files = !excludesFiles ? '' : scope.ephemeral
    ? '本轮对话结束后文件不会保留，请及时下载需要的文件。'
    : '保存内容不包含沙盒文件。如需保留文件，请另行下载。'
  warning.textContent = (scope?.sessionPersist === false ? '保存内容不包含会话。' : '') + files
  warning.classList.toggle('hidden', !warning.textContent)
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
    selectedSessionId = null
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
    await loadSaveScope().catch(() => {})
  })
})

el('deleteSandboxBtn')?.addEventListener('click', () => {
  const current = activeSandbox()
  if (!current || current.isDefault || busyAction) return
  if (!window.confirm(`确认删除沙盒「${current.name}」？此操作会移除沙盒记录。`)) return
  void runAction('正在删除沙盒…', async () => {
    await api(`/_ac/api/sandboxes/${encodeURIComponent(current.sandbox_id)}`, { method: 'DELETE' })
    selectedSandboxId = currentUser || ''
    selectedSessionId = null
    syncUrlSandbox()
    await loadSandboxesAndProfiles()
    await loadSaveScope().catch(() => {})
    showAlert(`已删除沙盒「${current.name}」。`)
  })
})

function renderFiles() {
  const showDot = el('showDotfiles').checked
  const visible = showDot ? currentFiles : currentFiles.filter((f) => !f.isDotfile)
  const hiddenCount = currentFiles.length - visible.length
  el('filesSummary').textContent = showDot
    ? `共 ${visible.length} 个文件`
    : `显示 ${visible.length} 个文件（已隐藏 ${hiddenCount} 个隐藏文件）`

  const tbody = el('fileRows')
  if (visible.length === 0) {
    tbody.innerHTML = '<tr><td colspan="3" class="empty">暂无匹配文件。</td></tr>'
    return
  }
  tbody.innerHTML = visible
    .map(
      (f) => `<tr>
        <td class="mono">${esc(f.path)}</td>
        <td class="mono">${esc(fmtBytes(f.size))}</td>
        <td><a class="btn btn-secondary" href="${esc(sandboxPath(`/_ac/api/files/download?path=${encodeURIComponent(f.path)}`))}">下载</a></td>
      </tr>`,
    )
    .join('')
}

async function loadSessionDetail(sessionId) {
  const requested = selectedSandboxId
  selectedSessionId = sessionId
  for (const node of document.querySelectorAll('.session-item')) {
    node.classList.toggle('active', node.dataset.id === sessionId)
  }
  const view = el('transcriptView')
  view.innerHTML = '<div class="empty">正在读取保存内容...</div>'
  try {
    const { session } = await api(sandboxPath(`/_ac/api/sessions/${encodeURIComponent(sessionId)}`))
    if (selectedSandboxId !== requested || selectedSessionId !== sessionId) return
    const header = `<div><strong>${esc(session.title)}</strong> <span class="muted">· ${esc(fmtTime(session.updatedAt))}</span></div>`
    const body = (session.messages || [])
      .map((m) => {
        const tools = (m.tools || [])
          .map((t) => `<span class="tool-tag">${esc(t.name)}${t.summary ? `: ${esc(t.summary)}` : ''}</span>`)
          .join('')
        const roleLabel = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : '工具输出'
        return `<div class="msg ${esc(m.role)}">
          <div class="msg-role">${roleLabel}</div>
          ${m.text ? `<pre class="msg-body">${esc(m.text)}</pre>` : ''}
          ${tools ? `<div class="tool-tags">${tools}</div>` : ''}
        </div>`
      })
      .join('')
    view.innerHTML = header + (body || '<div class="empty">此会话暂无可展示的文本消息。</div>')
  } catch (err) {
    if (selectedSandboxId !== requested || selectedSessionId !== sessionId) return
    view.innerHTML = '<div class="empty">暂时无法加载会话，请稍后重试。</div>'
  }
}

let legacyPortal = false

async function readOverview() {
  if (!legacyPortal) {
    try {
      return await api(sandboxPath('/_ac/api/overview'))
    } catch (err) {
      if (err.status !== 404) throw err
      // Older running gateways can serve the new static files before the next restart.
      legacyPortal = true
    }
  }
  const [state, { sessions }, { files }] = await Promise.all([
    api(sandboxPath('/_ac/api/state')), api(sandboxPath('/_ac/api/sessions')), api(sandboxPath('/_ac/api/files')),
  ])
  return { ...state, sessions, files }
}

async function refresh() {
  await loadSandboxesAndProfiles().catch(() => {})
  const requested = selectedSandboxId
  const state = await readOverview()
  if (requested !== selectedSandboxId) return
  if (requested && state.sandbox_id !== requested) throw new Error('返回的沙盒与选择不一致')
  currentUser = state.user || currentUser
  if (!selectedSandboxId && state.sandbox_id) selectedSandboxId = state.sandbox_id
  prepareAssets = state.webAssets === true

  const selected = activeSandbox()
  const sandboxSuffix = selected ? ` · ${selected.name}` : ''
  el('userLabel').textContent = `${state.user}${sandboxSuffix}`
  const sb = state.sandbox
  const pill = el('sandboxPill')
  pill.textContent = STATE_LABELS[sb.state] || '状态未知'
  pill.className = `status-pill ${sb.state}`

  el('metricState').textContent = pill.textContent
  el('metricIdle').textContent = selected?.name || '默认沙盒'

  const m = state.manifest
  el('metricRevision').textContent = m ? `v${m.revision}` : '尚未保存'
  el('metricSynced').textContent = m ? `上次保存于 ${fmtTime(m.updatedAt)}` : '保存后可在门户查看'
  el('metricSessions').textContent = String(m?.sessionCount ?? 0)
  el('metricFiles').textContent = String(m?.fileCount ?? 0)

  el('wakeBtn').textContent = sb.state === 'running' ? '继续对话' : '进入沙盒'
  el('syncBtn').disabled = busyAction || sb.state !== 'running'
  el('sleepBtn').disabled = busyAction || sb.state !== 'running'

  if (sb.syncError) showAlert('最近一次保存失败，请重试。', 'error-bar')
  const large = el('largeFileWarning')
  large.classList.toggle('hidden', !(sb.skippedLargeFiles > 0))
  large.textContent = sb.skippedLargeFiles > 0
    ? `至少有 ${sb.skippedLargeFiles} 个文件超过 100 MiB，未能保存。请另行下载。` : ''

  const sessionList = el('sessionList')
  const sessions = state.sessions || []
  if (sessions.length === 0) {
    sessionList.innerHTML = '<div class="empty">暂无已保存会话。</div>'
    el('transcriptView').innerHTML = '<div class="empty">暂无已保存会话。点击右上角「进入沙盒」开始对话。</div>'
  } else {
    sessionList.innerHTML = sessions
      .map(
        (s) => `<button type="button" class="session-item ${s.sessionId === selectedSessionId ? 'active' : ''}" data-id="${esc(s.sessionId)}">
          <span class="session-title">${esc(s.title)}</span>
          <span class="session-meta">${esc(fmtTime(s.updatedAt))} · ${esc(s.messageCount)} 条消息</span>
          <span class="session-preview">${esc(s.preview || '')}</span>
        </button>`,
      )
      .join('')
    for (const node of sessionList.querySelectorAll('.session-item')) {
      node.addEventListener('click', () => loadSessionDetail(node.dataset.id))
    }
    if (!selectedSessionId) {
      void loadSessionDetail(sessions[0].sessionId)
    }
  }

  currentFiles = state.files || []
  renderFiles()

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

async function runAction(label, fn) {
  if (busyAction) return
  busyAction = true
  el('wakeBtn').disabled = true
  el('syncBtn').disabled = true
  el('sleepBtn').disabled = true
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
    el('wakeBtn').disabled = false
    for (const control of el('createSandboxForm').elements) control.disabled = false
    el('newSandboxToggle').disabled = !canCreate
    if (!navigating) await refresh().catch(() => {})
  }
}

function preloadAssets() {
  if (prepareAssets) {
    void api('/_ac/api/web-assets').then(urls => Promise.allSettled(urls.map(async url => {
      const response = await fetch(url, { mode: 'same-origin', cache: 'force-cache', redirect: 'error' })
      await response.arrayBuffer()
    }))).catch(() => { /* The browser will load missing assets with the native page. */ })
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
    const pending = api(sandboxPath('/_ac/api/wake'), { method: 'POST' })
    preloadAssets()
    const res = await pending
    const elapsed = performance.now() - start
    if (target && res.sandbox_id !== target) throw new Error('返回的沙盒与所选沙盒不一致')
    if (!res.redirect && target && target !== currentUser) throw new Error('未获取到新沙盒地址')
    const dest = new URL(res.redirect || '/', location.href)
    const timing = { phase, start: performance.timeOrigin + start, elapsed }
    // Pass timing only to this navigation. Never share a conversation or a credential.
    if (dest.origin === location.origin) {
      const key = res.sandbox_id === currentUser ? '' : res.sandbox_id
      try { sessionStorage.setItem('ac:launch:' + key, JSON.stringify(timing)) } catch { /* storage disabled */ }
    } else {
      dest.hash = 'ac-launch=' + encodeURIComponent(JSON.stringify(timing))
    }
    location.href = dest.href
    navigating = true
  } finally {
    stopTimer?.()
  }
}

el('wakeBtn').addEventListener('click', () => {
  void runAction('正在进入沙盒…', enterSandbox)
})

el('syncBtn').addEventListener('click', () => {
  void runAction('正在保存…', async () => {
    const res = await api(sandboxPath('/_ac/api/sync'), { method: 'POST' })
    const omitted = [res.includesSessions === false && '会话', res.includesFiles === false && '沙盒文件'].filter(Boolean)
    const skipped = Number(res.skippedLargeFiles) > 0 ? `，${res.skippedLargeFiles} 个超大文件未包含` : ''
    showAlert(!res.revision ? '暂无可保存的内容。' : omitted.length
      ? `版本 v${res.revision} 未保存${omitted.join('和')}${skipped}。` : `已保存至版本 v${res.revision}${skipped}。`)
  })
})

el('sleepBtn').addEventListener('click', () => {
  void runAction('正在休眠…', async () => {
    const scope = await readSaveScope()
    if (scope?.ephemeral && !scope.backupEnabled &&
        !window.confirm('结束本次运行后，沙盒中的文件将丢失。是否继续？')) return clearAlert()
    await api(sandboxPath('/_ac/api/sleep'), { method: 'POST' })
    showAlert('沙盒已停止运行。')
  })
})

el('showDotfiles').addEventListener('change', renderFiles)

for (const tab of document.querySelectorAll('.tab')) {
  if (tab.dataset.tab === 'policy') continue
  tab.addEventListener('click', () => {
    clearAlert()
    const target = tab.dataset.tab
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab)
    for (const panel of ['sessions', 'files', 'events']) {
      el(`tab-${panel}`).classList.toggle('hidden', panel !== target)
    }
  })
}

void refresh()
  .then(() => {
    if (openNewSandbox) showCreateForm(true)
    return loadSaveScope().catch(() => showAlert('暂时无法确认保存范围，请刷新后重试。', 'error-bar'))
  })
  .catch((err) => showAlert('加载失败，请稍后重试。', 'error-bar'))
setInterval(() => {
  if (!busyAction) void refresh().catch(() => {})
}, 8000)
