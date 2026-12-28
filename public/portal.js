const el = (id) => document.getElementById(id)

const STATE_LABELS = {
  sleeping: '已休眠 · 零算力',
  paused: '已暂停 · 保留现场',
  waking: '正在唤醒沙盒',
  running: '运行中',
  syncing: '正在存档',
  error: '异常',
}

const EVENT_LABELS = {
  wake: '发起唤醒',
  'sandbox-created': '创建沙盒',
  'sandbox-paused': '原生暂停',
  'sandbox-resumed': '原实例已恢复',
  'state-restored': '恢复存档',
  'dsh-ready': 'DSH 已就绪',
  'sync-ok': '存档校验完成',
  'sync-skipped': '无变更跳过存档',
  'sync-error': '存档失败',
  sleep: '已保存并休眠',
  renew: '沙盒租期续约',
  error: '运行错误',
}

const TIMINGS = {
  manifest: '读取存档清单',
  pause: '暂停沙盒',
  connect: '唤醒原沙盒',
  modelReconnect: '重连模型通道',
  dshProbe: '确认 DSH 响应',
  create: '分配沙盒',
  standby: '接管备用沙盒',
  model: '连接模型代理',
  configure: '写入模型配置',
  envd: 'envd 准备运行环境',
  readAndVerify: '下载与校验存档',
  import: '传入沙盒并解压',
  dshWait: '等待 DSH 就绪',
  auth: 'DSH 鉴权',
  workspace: '绑定 DSH 目录',
  fingerprint: '文件检查',
  total: '后端合计',
}

function timingText(elapsed) {
  if (!elapsed) return ''
  return Object.entries(TIMINGS)
    .filter(([key]) => Number.isFinite(elapsed[key]))
    .map(([key, label]) => label + ' ' + (elapsed[key] / 1000).toFixed(3) + ' 秒')
    .join(' · ')
}

const PROFILE_LABELS = {
  standard: '标准受管',
  developer: '研发自定义',
  batch: '批处理',
}

let currentFiles = []
let currentUser = ''
let selectedSandboxId = new URLSearchParams(location.search).get('sandbox_id') || ''
let sandboxList = []
let profilesList = []
let multiSandboxSupported = true
let selectedSessionId = null
let busyAction = false
let navigating = false
let prepareAssets = false
let sandboxPolicy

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
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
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

const policyPath = '/_ac/api/sandbox/policy'
const actionErrors = {
  'sandbox-busy': '沙盒暂时无法切换设置，请在唤醒后或任务结束后重试。',
  'sandbox-backup-unavailable': '沙盒备份服务尚未配置，无法启用备份。',
  'sandbox-pause-unavailable': '无法恢复原沙盒。为保留未备份文件，请稍后重试。',
  'sandbox-policy-immutable': '当前沙盒使用托管模板，安全与存储策略由平台统一管理。',
  'sandbox-busy-or-missing': '只能删除已休眠（未运行/未暂停）的非默认沙盒。',
  'sandbox-not-found': '目标沙盒不存在或已被删除。',
  'sandbox-forbidden': '无权访问该沙盒。',
  'invalid-sandbox-name': '请输入 1 到 64 个字符的沙盒名称。',
  'sandbox-quota-exceeded': '沙盒配额已用完，请释放其他实例后重试。',
  'sandbox-restore-limit': '同时恢复的沙盒过多，请稍后重试。',
}

function profileBadge(code) {
  return PROFILE_LABELS[code] || code || '标准受管'
}

function formatProfileSummary(profile) {
  if (!profile) return ''
  const cpu = (profile.defaultCpuMcpu / 1000).toFixed(profile.defaultCpuMcpu % 1000 === 0 ? 0 : 1)
  const mem = profile.defaultMemMb >= 1024 ? `${(profile.defaultMemMb / 1024).toFixed(0)}G` : `${profile.defaultMemMb}M`
  const skillText = profile.allowSkillInstall ? '允许自装 Skill/插件' : '仅内置合规 Skill（禁止自装）'
  const persistText = profile.profilePersist ? '保存对话、沙盒目录、产物与个人配置' : '仅保存对话、沙盒目录与产物（按需恢复）'
  const mutableText = profile.userPolicyMutable ? '支持自助调整休眠策略' : '安全与生命周期策略由平台统一托管'
  return `${profile.name} · 规格 ${cpu}C/${mem} · ${skillText} · ${persistText} · ${mutableText}`
}

function renderProfiles() {
  const select = el('newSandboxProfile')
  if (!select) return
  const prev = select.value
  select.innerHTML = profilesList
    .map((p) => `<option value="${esc(p.code)}">${esc(p.name)} (${esc(profileBadge(p.code))})</option>`)
    .join('')
  if (prev && profilesList.some((p) => p.code === prev)) {
    select.value = prev
  } else if (profilesList.some((p) => p.code === 'standard')) {
    select.value = 'standard'
  }
  const current = profilesList.find((p) => p.code === select.value) || profilesList[0]
  el('profileSummary').textContent = formatProfileSummary(current)
}

function renderSandboxes() {
  const bar = el('sandboxBar')
  const list = el('sandboxList')
  const delBtn = el('deleteSandboxBtn')
  if (!bar || !list) return
  if (!multiSandboxSupported || !sandboxList.length) {
    bar.classList.add('hidden')
    return
  }
  bar.classList.remove('hidden')
  const current = activeSandbox()
  if (current && selectedSandboxId !== current.sandbox_id) {
    selectedSandboxId = current.sandbox_id
    syncUrlSandbox()
  }
  list.innerHTML = sandboxList
    .map((w) => {
      const isActive = current && w.sandbox_id === current.sandbox_id
      const stateTitle = STATE_LABELS[w.state] || w.state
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
      void loadPolicy().catch(() => {})
      void refresh().catch((err) => showAlert(`加载失败：${err.message}`, 'error-bar'))
    })
  }
  const canDelete = Boolean(current && !current.isDefault && current.state === 'sleeping')
  delBtn.classList.toggle('hidden', !canDelete)
  delBtn.disabled = busyAction || !canDelete
}

async function loadSandboxesAndProfiles() {
  if (!multiSandboxSupported) return
  const requested = selectedSandboxId
  try {
    const [{ sandboxes }, { profiles }] = await Promise.all([
      api('/_ac/api/sandboxes'),
      api('/_ac/api/profiles'),
    ])
    if (requested !== selectedSandboxId) return
    sandboxList = sandboxes || []
    profilesList = profiles || []
    renderProfiles()
    renderSandboxes()
  } catch (err) {
    if (err.status === 404) {
      multiSandboxSupported = false
      el('sandboxBar')?.classList.add('hidden')
      return
    }
    throw err
  }
}

function updatePolicyHint() {
  const pause = el('policyMode').value === 'pause'
  const backup = el('policyBackup').checked
  const hint = backup
    ? (pause ? '暂停满 24 小时后销毁，下次从备份恢复。' : '') + '超过 100 MiB 的文件会跳过备份。'
    : (pause ? '暂停后只能在原节点唤醒。若资源不足，请稍后重试。' : '销毁后，未备份的沙盒文件将丢失。')
  el('policyHint').textContent = hint
}

function renderPolicy(policy) {
  sandboxPolicy = policy
  const selected = activeSandbox()
  const mutable = selected ? selected.userPolicyMutable !== false : true
  el('policyTab').classList.remove('hidden')
  el('policyMode').value = policy.mode
  el('policyBackup').checked = policy.backupEnabled
  el('policySessions').checked = policy.sessionPersist
  el('policyMode').disabled = !mutable
  el('policyBackup').disabled = !mutable
  el('policySessions').disabled = !mutable
  el('policySave').classList.toggle('hidden', !mutable)
  const locked = el('policyLockedNotice')
  if (locked) {
    locked.classList.toggle('hidden', mutable)
    locked.textContent = mutable
      ? ''
      : `当前沙盒使用「${profileBadge(selected?.profileCode)}」模板，安全与生命周期策略由平台统一管理。`
  }
  const warning = el('policyWarning')
  warning.classList.toggle('hidden', policy.backupEnabled || policy.idlePolicy !== 'kill')
  warning.textContent = (policy.ephemeral ? '每轮对话结束' : '空闲 30 分钟') +
    '后沙盒会自动销毁，沙盒文件不会保留。' + (mutable ? '可在「沙盒设置」中开启备份。' : '')
  el('syncBtn').textContent = policy.backupEnabled ? '立即保存' : policy.sessionPersist ? '保存配置和会话' : '保存配置'
  el('sleepBtn').textContent = policy.mode === 'pause' ? '暂停沙盒' : '销毁沙盒'
  updatePolicyHint()
}

async function loadPolicy() {
  const requested = selectedSandboxId
  try {
    const policy = await api(sandboxPath(policyPath))
    if (requested === selectedSandboxId) renderPolicy(policy)
  } catch (err) {
    if (requested !== selectedSandboxId) return
    if (err.status !== 404) throw err
    sandboxPolicy = null
  }
}

el('newSandboxProfile')?.addEventListener('change', () => {
  const current = profilesList.find((p) => p.code === el('newSandboxProfile').value)
  el('profileSummary').textContent = formatProfileSummary(current)
})

el('newSandboxToggle')?.addEventListener('click', () => {
  const form = el('createSandboxForm')
  const open = form.classList.toggle('hidden')
  if (!open) el('newSandboxName').focus()
})

el('createSandboxCancel')?.addEventListener('click', () => {
  el('createSandboxForm').classList.add('hidden')
  el('newSandboxName').value = ''
})

el('createSandboxForm')?.addEventListener('submit', (event) => {
  event.preventDefault()
  if (busyAction) return
  const name = el('newSandboxName').value.trim()
  const profileCode = el('newSandboxProfile').value || 'standard'
  if (!name) return
  void runAction('正在创建新沙盒…', async () => {
    const created = await api('/_ac/api/sandboxes', {
      method: 'POST',
      body: JSON.stringify({ name, profileCode }),
    })
    if (!created.sandbox_id || created.isDefault) throw new Error('未获取到新沙盒 ID')
    el('createSandboxForm').classList.add('hidden')
    el('newSandboxName').value = ''
    selectedSandboxId = created.sandbox_id
    selectedSessionId = null
    syncUrlSandbox()
    await loadSandboxesAndProfiles()
    await loadPolicy().catch(() => {})
    showAlert(`已创建沙盒「${created.name}」（${profileBadge(created.profileCode)}）。`)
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
    await loadPolicy().catch(() => {})
    showAlert(`已删除沙盒「${current.name}」。`)
  })
})

el('policyMode').addEventListener('change', () => {
  const mode = el('policyMode').value
  el('policyBackup').checked = mode === sandboxPolicy.mode ? sandboxPolicy.backupEnabled : mode !== 'ephemeral'
  updatePolicyHint()
})
el('policyBackup').addEventListener('change', updatePolicyHint)
el('policyForm').addEventListener('submit', (event) => {
  event.preventDefault()
  const selected = activeSandbox()
  if (!sandboxPolicy || busyAction || (selected && selected.userPolicyMutable === false)) return
  const mode = el('policyMode').value
  const backupEnabled = el('policyBackup').checked
  const sessionPersist = el('policySessions').checked
  const confirmDataLoss = !backupEnabled && (mode === 'ephemeral' || mode === 'kill')
  if (confirmDataLoss && !window.confirm('该模式会自动销毁沙盒。未备份的沙盒文件将丢失，确认应用？')) return
  const body = JSON.stringify({ mode, backupEnabled, sessionPersist, confirmDataLoss, expectedVersion: sandboxPolicy.version })
  void runAction('正在应用沙盒设置…', async () => {
    try {
      renderPolicy(await api(sandboxPath(policyPath), { method: 'POST', body }))
      showAlert('沙盒设置已应用。')
    } catch (err) {
      if (err.message === 'sandbox-policy-conflict') {
        renderPolicy(await api(sandboxPath(policyPath)))
        showAlert('设置已被其他页面修改。已加载最新设置，请核对后重试。', 'error-bar')
      } else throw err
    }
  })
})

function renderFiles() {
  const showDot = el('showDotfiles').checked
  const visible = showDot ? currentFiles : currentFiles.filter((f) => !f.isDotfile)
  const hiddenCount = currentFiles.length - visible.length
  el('filesSummary').textContent = showDot
    ? `共 ${visible.length} 个文件`
    : `显示 ${visible.length} 个文件（已隐藏 ${hiddenCount} 个点文件）`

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
  view.innerHTML = '<div class="empty">正在读取存档内容...</div>'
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
    view.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`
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
  if (multiSandboxSupported) {
    await loadSandboxesAndProfiles().catch(() => {})
  }
  const requested = selectedSandboxId
  const state = await readOverview()
  if (requested !== selectedSandboxId) return
  if (requested && state.sandbox_id !== requested) throw new Error('返回的沙盒与选择不一致')
  currentUser = state.user || currentUser
  if (!selectedSandboxId && state.sandbox_id) selectedSandboxId = state.sandbox_id
  prepareAssets = state.webAssets === true

  const selected = activeSandbox()
  const sandboxSuffix = selected ? ` · 沙盒：${selected.name}（${profileBadge(selected.profileCode)}）` : ''
  el('userLabel').textContent = `账号：${state.user} · 在线登录：${state.activeSessions}${sandboxSuffix}`
  const sb = state.sandbox
  const pill = el('sandboxPill')
  pill.textContent = STATE_LABELS[sb.state] || sb.state
  pill.className = `status-pill ${sb.state}`

  el('metricState').textContent = STATE_LABELS[sb.state] || sb.state
  if (sb.state === 'running' && sb.idleDeadline) {
    const remainSec = Math.max(0, Math.round((sb.idleDeadline - Date.now()) / 1000))
    const mm = Math.floor(remainSec / 60)
    const ss = String(remainSec % 60).padStart(2, '0')
    el('metricIdle').textContent = `沙盒 ${state.sandbox_id} · 空闲倒计时 ${mm}:${ss}`
  } else if (state.sandbox_id) {
    el('metricIdle').textContent = `沙盒 ${state.sandbox_id}`
  } else {
    el('metricIdle').textContent = '进入沙盒后分配计算实例'
  }

  const m = state.manifest
  el('metricRevision').textContent = m ? `v${m.revision}` : '尚未存档'
  el('metricSynced').textContent = m ? `上次保存：${fmtTime(m.updatedAt)}` : '完成首次保存后可离线查看'
  el('metricSessions').textContent = String(m?.sessionCount ?? 0)
  el('metricFiles').textContent = String(m?.fileCount ?? 0)

  el('wakeBtn').textContent = sb.state === 'paused' ? '唤醒原沙盒' :
    sb.state === 'running' ? '回到云沙盒 (完整 DSH)' : '进入云沙盒 (完整 DSH)'
  el('syncBtn').disabled = busyAction || sb.state !== 'running'
  el('sleepBtn').disabled = busyAction || sb.state !== 'running'

  if (sb.syncError) {
    showAlert(`最近一次存档失败，已阻止销毁沙盒以防丢数据：${sb.syncError}`, 'error-bar')
  }
  const large = el('largeFileWarning')
  large.classList.toggle('hidden', !(sb.skippedLargeFiles > 0))
  large.textContent = sb.skippedLargeFiles > 0
    ? `最近一次备份跳过了 ${sb.skippedLargeFiles} 个超过 100 MiB 的文件，请在销毁沙盒前另行保存。` : ''

  const sessionList = el('sessionList')
  const sessions = state.sessions || []
  if (sessions.length === 0) {
    sessionList.innerHTML = '<div class="empty">暂无已存档会话。</div>'
    el('transcriptView').innerHTML = '<div class="empty">暂无已存档会话。点击右上角「进入云沙盒」开始对话。</div>'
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

  const events = state.events || []
  const eventList = el('eventList')
  if (events.length === 0) {
    eventList.innerHTML = '<li class="empty">暂无事件记录。</li>'
  } else {
    eventList.innerHTML = events
      .map(
        (ev) => `<li>
          <span class="event-time">${esc(fmtTime(ev.at))}</span>
          <span class="event-type">${esc(EVENT_LABELS[ev.type] || ev.type)}</span>
          <span class="mono muted">${esc([ev.detail, timingText(ev.elapsedMs)].filter(Boolean).join(' · '))}</span>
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
  el('policySave').disabled = true
  if (el('createSandboxSubmit')) el('createSandboxSubmit').disabled = true
  if (el('deleteSandboxBtn')) el('deleteSandboxBtn').disabled = true
  showAlert(label)
  try {
    await fn()
  } catch (err) {
    showAlert(actionErrors[err.message] || `操作失败：${err.message}`, 'error-bar')
  } finally {
    busyAction = false
    el('wakeBtn').disabled = false
    el('policySave').disabled = false
    if (el('createSandboxSubmit')) el('createSandboxSubmit').disabled = false
    if (!navigating) await refresh().catch(() => {})
  }
}

el('wakeBtn').addEventListener('click', () => {
  void runAction('正在唤醒或复用云沙盒，请稍候...', async () => {
    const target = selectedSandboxId
    const pending = api(sandboxPath('/_ac/api/wake'), { method: 'POST' })
    if (prepareAssets) {
      // Only fetch immutable public files. The native Web page still chooses which code to execute.
      void api('/_ac/api/web-assets').then(urls => Promise.allSettled(urls.map(async url => {
        const response = await fetch(url, { mode: 'same-origin', cache: 'force-cache', redirect: 'error' })
        await response.arrayBuffer()
      }))).catch(() => { /* The browser will load missing assets with the native page. */ })
    }
    const res = await pending
    if (target && res.sandbox_id !== target) throw new Error('返回的沙盒与所选沙盒不一致')
    if (!res.redirect && target && target !== currentUser) throw new Error('未获取到沙盒地址')
    location.href = res.redirect || '/'
    navigating = true
  })
})

el('syncBtn').addEventListener('click', () => {
  void runAction('正在保存…', async () => {
    const res = await api(sandboxPath('/_ac/api/sync'), { method: 'POST' })
    if (sandboxPolicy && !sandboxPolicy.backupEnabled) {
      return showAlert(sandboxPolicy.sessionPersist ? '已保存配置和会话，沙盒文件未备份。' : '已保存配置，沙盒文件未备份。')
    }
    showAlert(`保存完成：版本 v${res.revision}（${res.fileCount} 个文件，${res.sessionCount} 个会话）`)
  })
})

el('sleepBtn').addEventListener('click', () => {
  void runAction('正在处理沙盒…', async () => {
    // A second tab may have changed "pause" to "destroy" since this page opened.
    if (sandboxPolicy !== null) {
      const latest = await api(sandboxPath(policyPath))
      if (latest.version !== sandboxPolicy?.version) {
        renderPolicy(latest)
        return showAlert('沙盒设置已更新，请核对后重新操作。', 'error-bar')
      }
      if (!latest.backupEnabled && latest.mode !== 'pause' &&
        !window.confirm('未备份的沙盒文件将丢失，确认销毁沙盒？')) return clearAlert()
    }
    const res = await api(sandboxPath('/_ac/api/sleep'), { method: 'POST' })
    if (sandboxPolicy) {
      return showAlert(res.state === 'paused' ? '原沙盒已暂停，可在原节点唤醒。' : '沙盒已销毁。')
    }
    showAlert(res.state === 'paused'
      ? `原沙盒已暂停，数据已保存至 v${res.revision}。唤醒后可继续对话。`
      : `已安全休眠，存档版本 v${res.revision}，当前零算力消耗。`)
  })
})

el('showDotfiles').addEventListener('change', renderFiles)

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    clearAlert()
    const target = tab.dataset.tab
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab)
    for (const panel of ['sessions', 'files', 'events', 'policy']) {
      el(`tab-${panel}`).classList.toggle('hidden', panel !== target)
    }
  })
}

void refresh()
  .then(() => loadPolicy().catch(() => showAlert('沙盒设置加载失败，请刷新页面重试。', 'error-bar')))
  .catch((err) => showAlert(`加载失败：${err.message}`, 'error-bar'))
setInterval(() => {
  if (!busyAction) void refresh().catch(() => {})
}, 8000)
