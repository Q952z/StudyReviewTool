// ============================================================================
// src/renderer/src/modules/features/settings.js
// 设置弹窗全部面板（外观、AI 模型组合框、手机端二维码、个人记忆、应用图标、快捷键、回收站与备份同步）
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { $, hide, show, isImeCooling, renderThemeSeg, updateAccentSwatches, setStatus, showToast, confirmDialog, escapeHtml, resetAllTwoStepConfirms, bindTwoStepConfirm, hideStatusPill } from '../core/domUtils.js'
import { isEnglish, t, getLangPref, tCategory, tTag } from '../../i18n.js'
import { icon, hydrateIcons } from '../../icons.js'
import { closeAllDropdowns, closeDatePicker, notifyFloatingOpen, invalidateCalMarks, enhanceSelect } from '../../ui.js'
import { imgUrl } from '../../api.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'

export function createSettingsModule(ctx) {

function renderProviderSelectOptions(selectedId) {
  const select = $('#provider-select')
  if (!select || !Array.isArray(ctx.providerList) || !ctx.providerList.length) return
  const keep = selectedId != null ? selectedId : select.value
  const en = isEnglish()
  select.innerHTML = ''
  for (const p of ctx.providerList) {
    const opt = document.createElement('option')
    opt.value = p.id
    opt.dataset.label = p.name
    opt.dataset.badge = p.hasKey ? (en ? 'Configured' : '已配置') : (en ? 'No key' : '未配置')
    opt.dataset.badgeState = p.hasKey ? 'ok' : 'muted'
    opt.textContent = p.name + (p.hasKey ? t('settings.providerConfiguredSuffix') : t('settings.providerUnconfiguredSuffix'))
    select.appendChild(opt)
  }
  if (keep && ctx.providerList.some((p) => p.id === keep)) select.value = keep
  if (typeof syncSelectDropdown === 'function') syncSelectDropdown(select)
}

const DINO_PREF_KEY = 'studyreview_show_dino'

function isDinoEnabled() {
  try {
    return localStorage.getItem(DINO_PREF_KEY) !== 'false'
  } catch {
    return true
  }
}

function applyDinoVisibility(enabled) {
  const on = Boolean(enabled)
  if (document.body) document.body.classList.toggle('dino-hidden', !on)
  const input = document.getElementById('dino-toggle')
  if (input) input.checked = on
}

function refreshDinoToggleLocale() {
  const row = document.getElementById('dino-toggle-row')
  if (!row) return
  const en = isEnglish()
  const labelEl = row.querySelector('.switch-label')
  const subEl = row.querySelector('.switch-sub')
  if (labelEl) labelEl.textContent = en ? 'Top Dino Animation' : '顶部小恐龙动画'
  if (subEl) {
    subEl.textContent = en
      ? 'Hide the top running dino bar and pause its animation for extra vertical space'
      : '关闭后收起顶部奔跑小恐龙并停止动画，腾出更多纵向空间'
  }
}

function ensureDinoToggleControl() {
  const panel = document.querySelector('.settings-panel[data-panel="appearance"]')
  if (!panel) return null
  let row = document.getElementById('dino-toggle-row')
  if (!row) {
    row = document.createElement('div')
    row.id = 'dino-toggle-row'
    row.className = 'switch-row dino-toggle-row'
    row.innerHTML =
      '<div class="switch-text">' +
      '<div class="switch-label"></div>' +
      '<div class="switch-sub"></div>' +
      '</div>' +
      '<label class="switch">' +
      '<input type="checkbox" id="dino-toggle" spellcheck="false" autocorrect="off" autocapitalize="off" />' +
      '<span class="slider"></span>' +
      '</label>'
    const pwdBlock = panel.querySelector('.settings-block-pwd')
    if (pwdBlock && pwdBlock.parentNode === panel) panel.insertBefore(row, pwdBlock)
    else panel.appendChild(row)
    const input = row.querySelector('#dino-toggle')
    if (input) {
      input.addEventListener('change', () => {
        const checked = Boolean(input.checked)
        try {
          localStorage.setItem(DINO_PREF_KEY, checked ? 'true' : 'false')
        } catch {}
        applyDinoVisibility(checked)
      })
    }
  }
  refreshDinoToggleLocale()
  applyDinoVisibility(isDinoEnabled())
  return row
}

applyDinoVisibility(isDinoEnabled())

function ensureShortcutCheatsheetControl() {
  const panel = document.querySelector('.settings-panel[data-panel="system"]')
  if (!panel) return null
  let btn = document.getElementById('shortcut-cheatsheet-btn')
  if (!btn) {
    const titleEl = panel.querySelector('.settings-panel-title[data-i18n="settings.shortcutSectionTitle"]') ||
      (panel.querySelector('[data-i18n="settings.shortcutSectionTitle"]') && panel.querySelector('[data-i18n="settings.shortcutSectionTitle"]').closest('.settings-panel-title'))
    if (!titleEl) return null
    if (titleEl.hasAttribute('data-i18n')) {
      const i18nKey = titleEl.getAttribute('data-i18n')
      const span = document.createElement('span')
      span.setAttribute('data-i18n', i18nKey)
      span.textContent = titleEl.textContent
      titleEl.removeAttribute('data-i18n')
      titleEl.textContent = ''
      titleEl.appendChild(span)
    }
    titleEl.classList.add('ss-title-with-action')
    btn = document.createElement('button')
    btn.id = 'shortcut-cheatsheet-btn'
    btn.type = 'button'
    btn.className = 'ss-title-action-btn'
    btn.addEventListener('click', openShortcutCheatsheetModal)
    titleEl.appendChild(btn)
  }
  refreshShortcutCheatsheetLocale()
  return btn
}

function buildShortcutCheatsheetGroups(en) {
  const quickVal = String(($('#quick-shortcut-input') && $('#quick-shortcut-input').value) || '').trim() || 'Alt+Shift+R'
  const mainEnabled = Boolean($('#shortcut-enabled') && $('#shortcut-enabled').checked)
  const mainRaw = String(($('#shortcut-input') && $('#shortcut-input').value) || '').trim()
  const mainVal = mainEnabled && mainRaw ? mainRaw : (en ? 'Not enabled' : '未启用')
  return [
    {
      title: en ? 'Global Hotkeys' : '全局热键',
      rows: [
        { desc: en ? 'Toggle Quick Capture window' : '呼出 / 隐藏快捷打卡悬浮窗', keys: [quickVal] },
        { desc: en ? 'Bring main window to front' : '后台托盘一键呼出主窗口', keys: [mainVal] }
      ]
    },
    {
      title: en ? 'Navigation' : '全局导航',
      rows: [
        { desc: en ? 'Open / close Settings' : '打开 / 关闭设置弹窗', keys: ['Ctrl+,'] },
        { desc: en ? 'Switch previous / next day (incl. fullscreen mindmap)' : '切换上一天 / 下一天（含导图全屏）', keys: ['←', '→'] },
        { desc: en ? 'Expand / collapse hovered card, mindmap or timeline' : '展开 / 收起悬停记录卡、导图或时间线', keys: ['↑', '↓'] },
        { desc: en ? 'Move focus across saved records' : '在左侧记录卡片间上下游走聚焦', keys: ['J', 'K'] }
      ]
    },
    {
      title: en ? 'Editing & Undo' : '编辑与撤回',
      rows: [
        { desc: en ? 'Save note / submit edit modal' : '保存记录 / 提交编辑弹窗', keys: ['Ctrl+Enter'] },
        { desc: en ? 'Inline edit: save / newline / cancel' : '短记录原地编辑：保存 / 换行 / 取消', keys: ['Enter', 'Ctrl+Enter', 'Esc'] },
        { desc: en ? 'Silent undo delete record or category/tag change' : '输入框外静默撤回删记录或改分类标签', keys: ['Ctrl+Z'] }
      ]
    },
    {
      title: en ? 'Memory Review' : '记忆复习',
      rows: [
        { desc: en ? 'Rate card: Again / Hard / Good' : '评分：忘记 / 模糊 / 掌握', keys: ['1', '2', '3'] },
        { desc: en ? 'Cycle previous / next card without rating' : '上一张 / 下一张翻卡（不改排期）', keys: ['←', '→'] }
      ]
    },
    {
      title: en ? 'Modals & Lightbox' : '弹窗与灯箱',
      rows: [
        { desc: en ? 'Close active overlay, fullscreen or lightbox' : '关闭当前浮层、导图全屏或图片灯箱', keys: ['Esc'] },
        { desc: en ? 'Switch previous / next image in lightbox' : '图片灯箱内切换上一张 / 下一张', keys: ['←', '→'] },
        { desc: en ? 'Navigate Settings sidebar tabs when focused' : '设置左侧栏聚焦时切换分组', keys: ['↑', '↓'] }
      ]
    }
  ]
}

function renderShortcutCheatsheetContent(modal) {
  if (!modal) return
  const en = isEnglish()
  const titleEl = modal.querySelector('.shortcut-cs-title')
  const closeBtn = modal.querySelector('.shortcut-cs-close')
  const bodyEl = modal.querySelector('.shortcut-cs-body')
  if (titleEl) titleEl.textContent = en ? 'Keyboard Shortcuts' : '快捷键速查'
  if (closeBtn) closeBtn.setAttribute('aria-label', en ? 'Close' : '关闭')
  if (!bodyEl) return
  bodyEl.innerHTML = ''
  for (const grp of buildShortcutCheatsheetGroups(en)) {
    const box = document.createElement('div')
    box.className = 'shortcut-cs-group'
    const gTitle = document.createElement('div')
    gTitle.className = 'shortcut-cs-group-title'
    gTitle.textContent = grp.title
    box.appendChild(gTitle)
    for (const r of grp.rows) {
      const row = document.createElement('div')
      row.className = 'shortcut-cs-row'
      const desc = document.createElement('span')
      desc.className = 'shortcut-cs-desc'
      desc.textContent = r.desc
      const keys = document.createElement('span')
      keys.className = 'shortcut-cs-keys'
      for (const k of r.keys) {
        const kbd = document.createElement('kbd')
        kbd.className = 'shortcut-cs-kbd'
        kbd.textContent = k
        keys.appendChild(kbd)
      }
      row.append(desc, keys)
      box.appendChild(row)
    }
    bodyEl.appendChild(box)
  }
}

function openShortcutCheatsheetModal() {
  let modal = document.getElementById('shortcut-cheatsheet-modal')
  if (!modal) {
    modal = document.createElement('div')
    modal.id = 'shortcut-cheatsheet-modal'
    modal.className = 'modal-mask hidden'
    modal.innerHTML =
      '<div class="modal shortcut-cs-dialog" role="dialog" aria-modal="true">' +
      '<div class="shortcut-cs-head"><h3 class="shortcut-cs-title"></h3><button type="button" class="shortcut-cs-close">' + icon('x') + '</button></div>' +
      '<div class="shortcut-cs-body"></div>' +
      '</div>'
    modal.querySelector('.shortcut-cs-close').addEventListener('click', () => hide('#shortcut-cheatsheet-modal'))
    document.body.appendChild(modal)
  }
  renderShortcutCheatsheetContent(modal)
  show('#shortcut-cheatsheet-modal')
}

function refreshShortcutCheatsheetLocale() {
  const btn = document.getElementById('shortcut-cheatsheet-btn')
  if (btn) btn.textContent = isEnglish() ? 'Shortcuts' : '快捷键速查'
  const modal = document.getElementById('shortcut-cheatsheet-modal')
  if (modal && !modal.classList.contains('hidden')) renderShortcutCheatsheetContent(modal)
}

function renderVaultMobileCard() {
  const card = $('#vault-mobile-note')
  if (card) {
    card.style.display = 'none'
    card.textContent = ''
  }
}

function refreshSettingsHeaderLocale() {
  const titleEl = document.querySelector('#settings-desktop-head .settings-desktop-title')
  if (titleEl) titleEl.textContent = t('settings.modalTitle')
  const closeBtn = document.getElementById('settings-close-btn')
  if (closeBtn) {
    const label = t('common.close')
    closeBtn.setAttribute('aria-label', label)
    closeBtn.removeAttribute('title')
  }
}

function ensureSettingsDesktopHeader() {
  const modalBox = document.querySelector('#settings-modal .modal.modal-settings')
  if (!modalBox) return null
  let head = document.getElementById('settings-desktop-head')
  if (!head) {
    head = document.createElement('div')
    head.id = 'settings-desktop-head'
    head.className = 'settings-desktop-head'

    const titleEl = document.createElement('h2')
    titleEl.className = 'settings-desktop-title'

    const closeBtn = document.createElement('button')
    closeBtn.id = 'settings-close-btn'
    closeBtn.className = 'settings-close-btn'
    closeBtn.type = 'button'
    closeBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
    closeBtn.addEventListener('click', (e) => {
      if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
      cleanupSettingsModalClose()
      hide('#settings-modal')
    })

    head.append(titleEl, closeBtn)
    modalBox.insertBefore(head, modalBox.firstChild)
  }
  refreshSettingsHeaderLocale()
  return head
}

function tagSettingsFlatRows(root) {
  const scope = root || document
  const inlineControlSelectors = [
    '#theme-seg',
    '#accent-row',
    '#lang-select',
    '#provider-select',
    '#provider-key',
    '#provider-model',
    '#reminder-time',
    '#period-remind-time',
    '#shortcut-input',
    '#quick-shortcut-input',
    '#quick-direct-category'
  ]
  for (const sel of inlineControlSelectors) {
    const ctrl = scope.querySelector(sel)
    const field = ctrl && ctrl.closest('.settings-field')
    if (field) field.classList.add('ss-row-inline')
  }
  const exportPackBtn = scope.querySelector('#settings-export-pack')
  const packRow = exportPackBtn && exportPackBtn.closest('.mobile-addr')
  if (packRow) packRow.classList.add('mobile-pack-actions')
}

const AUTOSAVE_PANELS = new Set(['appearance', 'data', 'memory', 'mobile', 'trash'])

function canQuickCloseSettingsModal(checkFocus = false) {
  const activeTab = (document.querySelector('.settings-tab.active') || {}).dataset?.tab || ''
  if (!AUTOSAVE_PANELS.has(activeTab)) return false
  if (ctx.recordingShortcut || ctx.recordingQuickShortcut) return false
  if (document.querySelector('#settings-modal .dd-menu:not(.hidden)')) return false
  if (checkFocus) {
    const act = document.activeElement
    const tag = act && act.tagName ? act.tagName.toUpperCase() : ''
    const isTextInput = tag === 'INPUT' && act.type !== 'checkbox' && act.type !== 'radio'
    if (isTextInput || tag === 'TEXTAREA' || tag === 'SELECT' || (act && act.isContentEditable)) return false
  }
  return true
}

function syncFooterForPanel(name) {
  abortShortcutRecording()
  const auto = AUTOSAVE_PANELS.has(name || '')
  const saveBtn = $('#settings-save')
  const cancelBtn = $('#settings-cancel')
  if (saveBtn) saveBtn.classList.toggle('hidden', auto)
  if (cancelBtn) cancelBtn.textContent = auto ? t('common.done') : t('common.cancel')
  if (name === 'appearance') ensureDinoToggleControl()
  if (name === 'system') {
    ensureShortcutCheatsheetControl()
  }
}

async function openSettingsModal() {
  try {
    renderThemeSeg(document.body.dataset.themePref || 'light')
    updateAccentSwatches(document.body.dataset.accent || 'purple')
    await renderAppIconGrid()
    const langSel = $('#lang-select')
    if (langSel) langSel.value = getLangPref()
    ensureDinoToggleControl()
    ensureShortcutCheatsheetControl()
    syncFooterForPanel((document.querySelector('.settings-tab.active') || {}).dataset?.tab || 'appearance')

    // ---- AI 服务商部分 ----
    aiProviderModelDrafts.clear()
    aiActiveProviderId = ''
    ctx.providerList = await ctx.invoke('listAIProviders')
    for (const p of ctx.providerList || []) {
      if (p && p.id && Array.isArray(p.cachedModels) && p.cachedModels.length > 0) {
        aiProviderFetchedModels.set(p.id, p.cachedModels)
      }
    }
    ctx.aiMenuMod.applyAiProviderKeyList(ctx.providerList)
    const current = ctx.providerList.find((p) => p.selected)
    renderProviderSelectOptions(current ? current.id : null)
    ensureAIModelSettingsEnhancements()
    await onProviderSelectChange()

    // ---- 每日提醒部分 ----
    const enabled = await ctx.invoke('getSetting', 'reminder_enabled')
    const time = await ctx.invoke('getSetting', 'reminder_time')
    $('#reminder-enabled').checked = enabled !== '0' // 只有显式 '0' 才算关闭
    $('#reminder-time').value = time || '23:00'
    $('#onthisday-enabled').checked = (await ctx.invoke('getSetting', 'onthisday_enabled')) !== '0' // 默认开启

    // ---- 周期总结自动提醒 ----
    $('#period-remind-time').value = (await ctx.invoke('getSetting', 'period_remind_time')) || '21:00'
    $('#period-weekly').checked = (await ctx.invoke('getSetting', 'period_remind_weekly')) === '1'
    $('#period-monthly').checked = (await ctx.invoke('getSetting', 'period_remind_monthly')) === '1'
    $('#period-yearly').checked = (await ctx.invoke('getSetting', 'period_remind_yearly')) === '1'

    // ---- 关闭按钮行为 ----
    const closeBehavior = (await ctx.invoke('getSetting', 'close_behavior')) || 'tray'
    const radio = document.querySelector(`input[name="close-behavior"][value="${closeBehavior}"]`)
    if (radio) radio.checked = true

    // ---- 开机自启动（读系统真实状态，而非本地配置，保证回显与系统一致）----
    try {
      $('#auto-launch').checked = await ctx.invoke('getAutoLaunch')
    } catch {
      $('#auto-launch').checked = false // 读取失败时保守显示为"关"
    }

    // ---- 全局快捷键 ----
    $('#shortcut-enabled').checked = (await ctx.invoke('getSetting', 'shortcut_enabled')) === '1'
    $('#shortcut-input').value = (await ctx.invoke('getSetting', 'global_shortcut')) || ''
    window.__pendingShortcut = ''
    ctx.recordingShortcut = false
    updateShortcutWarning()

    // ---- v58 快捷打卡悬浮窗：快捷键回显 + 冲突提醒回显 + 注册状态 ----
    try {
      const q = await ctx.invoke('getQuickShortcut')
      $('#quick-shortcut-enabled').checked = q.enabled !== false
      $('#quick-shortcut-input').value = q.accelerator || q.default || ''
      window.__pendingQuickShortcut = ''
      ctx.recordingQuickShortcut = false
      updateQuickConflictWarning(q.accelerator || '')
      renderQuickShortcutStatus(q)
    } catch {
      $('#quick-shortcut-enabled').checked = true
    }

    // ---- v1.0：双键直达分类下拉（仅列出有活跃记录的分类/标签，改动即刻保存） ----
    await loadQuickDirectCategoryOptions()

    // ---- 知识库同步（单向镜像到本地 Obsidian 知识库） ----
    try {
      const vcfg = await ctx.invoke('getVaultConfig')
      $('#vault-autosync').checked = !!vcfg.autoSync
      syncVaultPathUiState(vcfg)
    } catch {
      $('#vault-status').textContent = ''
    }
  } catch (err) {
    setStatus(t('settings.loadSettingsFailed', { msg: err.message }), 'error')
    $('#reminder-enabled').checked = true
    $('#reminder-time').value = '23:00'
  }
/**
 * v76.73 靶点5：把设置面板重排成 macOS「分组圆角卡片」。
 *
 * 做法刻意**不碰任何 DOM id / class 语义**：只把面板的**直接子元素**按
 *   `.settings-divider` → 断卡
 *   `.settings-panel-title` → 新卡开头
 * 切成若干组，包一层 `.ss-card`。节点是**整块移动**（appendChild），
 * 既有事件监听器跟着节点走、不会失效 —— 这是「只做容器规整」最安全的方式。
 * 幂等：面板上打 `data-ss-grouped`，重复调用直接跳过。
 */
function groupSettingsCards(root) {
  const scope = root || document
  for (const panel of scope.querySelectorAll('.settings-panel')) {
    if (panel.dataset.ssGrouped) continue
    const kids = [...panel.children]
    let bucket = []
    const flush = () => {
      if (!bucket.length) return
      const card = document.createElement('div')
      card.className = 'ss-card'
      const firstChildCard = bucket[0]
      panel.insertBefore(card, firstChildCard && firstChildCard.parentNode === panel ? firstChildCard : null)
      for (const el of bucket) card.appendChild(el)
      bucket = []
    }
    for (const el of kids) {
      if (el.classList.contains('settings-divider')) {
        flush() // 旧的通栏虚线 → 换成卡片之间的间距
        el.style.display = 'none'
        continue
      }
      // 已有卡片（标签与数据的灾备/知识库）自成一体，不再套一层
      if (el.classList.contains('settings-card')) {
        flush()
        continue
      }
      if (el.classList.contains('settings-panel-title')) flush()
      bucket.push(el)
    }
    flush()
    panel.dataset.ssGrouped = '1'
  }
}

  show('#settings-modal')
  ctx.ensureDictOverlay()
  groupSettingsCards($('#settings-modal')) // v76.73 靶点5：分组圆角卡片（幂等）
  await Promise.all([ctx.refreshSaveTagSuggestions(), ctx.refreshCategoryCandidates()])
  ctx.dictRender() // v76.72 / v1.0 / v1.0：双栏分类标签管理（含最新库分类与拖拽排序）
  ctx.condenseDataPanelNotes() // v1.0：将灾备与知识库长说明收纳进标题旁柔和提示气泡
  ensureSettingsDesktopHeader()
  tagSettingsFlatRows($('#settings-modal'))
  ensureAIModelSettingsEnhancements()
  await refreshPasswordSection()
  switchMemoryView('list') // 每次打开设置回到记忆列表态（v34 三态视图）
  renderMemoryList() // 个人记忆卡片（打开设置即刷新，幂等轻量）
  refreshClaudeInstructions() // 「给 Claude 的说明」回显（无未保存改动时才覆盖文本框）
  // v1.0：移动同步页已下线，若历史激活态落在 mobile Tab 自动切回外观页
  const activeSettingsTab = document.querySelector('.settings-tab.active')
  if (activeSettingsTab && activeSettingsTab.dataset.tab === 'mobile') {
    const fallbackTab = document.querySelector('.settings-tab[data-tab="appearance"]')
    if (fallbackTab) fallbackTab.click()
  } else if (activeSettingsTab && activeSettingsTab.dataset.tab === 'trash') {
    await renderTrash()
  }
}

async function refreshMobilePanel() {
  const status = await ctx.invoke('getMobileStatus')
  const dot = $('#mobile-status-dot')
  const txt = $('#mobile-status-text')
  dot.classList.toggle('on', !!status.running)
  dot.classList.toggle('off', !status.running)
  txt.textContent = status.running
    ? t('mobile.statusRunning')
    : (status.error ? t('mobile.statusError', { err: status.error }) : t('mobile.statusStopped'))
  window.__mobileStatus = status

  // v76.3：不再向用户罗列 IP（虚拟网卡已在服务端过滤；容器保留但恒 hidden，防旧引用报错）
  const urls = $('#mobile-urls')
  if (urls) urls.innerHTML = ''

  await refreshMobileQR()

  // PIN：v76.9 起固定展示掩码占位，不再显示明文、不再动态改提示文案（固定文案见 index.html #mobile-pin-note）。
  // getMobilePin 仍调一次：让主进程侧 ensureMobilePin() 确保 PIN 哈希存在（首次启动自生成）。
  await ctx.invoke('getMobilePin')
  $('#mobile-pin-display').textContent = '••••••'
  $('#mobile-pin-input').value = ''
  $('#mobile-pin-msg').textContent = ''
}

function pickPrimaryIp(status) {
  if (!status) return ''
  const list = Array.isArray(status.lanIPs) ? status.lanIPs.filter((x) => x && x !== '127.0.0.1') : []
  if (list.length) return list[0]
  return status.host && status.host !== '127.0.0.1' ? status.host : ''
}

function renderMobileAddress(status) {
  const box = $('#mobile-addr')
  const code = $('#mobile-addr-text')
  if (!box || !code) return
  const ip = pickPrimaryIp(status)
  if (!status || !status.running || !ip) {
    box.classList.add('hidden')
    code.textContent = ''
    return
  }
  code.textContent = `http://${ip}:${status.port}`
  box.classList.remove('hidden')
  box.scrollTop = 0
}

async function refreshMobileQR() {
  const img = $('#mobile-qr-img')
  const hint = $('#mobile-qr-hint')
  let status
  try {
    status = await ctx.invoke('getMobileStatus') // ★ 每次实时问一次（服务端实时嗅探网卡）
  } catch {
    status = { running: false }
  }
  window.__mobileStatus = status
  renderMobileAddress(status)
  if (!status.running) {
    img.style.display = 'none'
    hint.style.display = ''
    hint.textContent = t('mobile.qrNoService')
    return
  }
  const ip = pickPrimaryIp(status)
  if (!ip) {
    img.style.display = 'none'
    hint.style.display = ''
    hint.textContent = t('mobile.qrNoNetwork')
    return
  }
  const url = `http://${ip}:${status.port}/?s=${status.tokenEpoch || 0}`
  try {
    const dataUrl = await ctx.invoke('mobileQrcode', url)
    if (dataUrl) {
      img.src = dataUrl
      img.style.display = ''
      hint.style.display = 'none'
    } else {
      throw new Error('empty')
    }
  } catch {
    img.style.display = 'none'
    hint.style.display = ''
    hint.textContent = t('mobile.qrGenFailed')
  }
}

let isRefreshingMobileQR = false

async function onRefreshMobileQR() {
  if (isRefreshingMobileQR) return
  isRefreshingMobileQR = true
  const btn = $('#mobile-qr-refresh')
  let prevMinWidth = ''
  if (btn) {
    prevMinWidth = btn.style.minWidth || ''
    const w = Math.ceil(btn.getBoundingClientRect().width)
    if (w > 0) btn.style.minWidth = `${w}px`
    btn.disabled = true
    btn.innerHTML = `${STEADY_SPINNER_SVG}<span>${escapeHtml(t('mobile.refreshingBtn'))}</span>`
  }
  try {
    await ctx.invoke('refreshMobileToken')
    await refreshMobileQR()
    const ip = pickPrimaryIp(window.__mobileStatus || {})
    showToast(ip ? t('mobile.refreshedToastIp', { ip }) : t('mobile.refreshedToastNone'))
  } catch (err) {
    showToast(t('mobile.refreshFailedToast', { msg: err.message }))
  } finally {
    isRefreshingMobileQR = false
    if (btn) {
      btn.disabled = false
      btn.style.minWidth = prevMinWidth
      btn.innerHTML = `<span data-icon="refresh-cw"></span> <span data-i18n="mobile.qrRefreshBtn">${escapeHtml(t('mobile.qrRefreshBtn'))}</span>`
      hydrateIcons(btn)
    }
  }
}

let memoryViewMode = 'list'

let memoryCurrentCard = null

let memoryEditOrigin = 'list'

function refreshMemoryHeaderLocale() {
  const en = isEnglish()
  const hint = document.getElementById('memory-purpose-hint')
  if (hint) {
    hint.textContent = en
      ? 'Stored locally to save your web AI (Claude / ChatGPT) personal memories for quick viewing and copying.'
      : '仅存本地，用于暂存你在 Claude / ChatGPT 等网页版 AI 里的个人记忆，方便随时查阅或复制。'
  }
  const importBtn = document.getElementById('memory-import-btn')
  if (importBtn) {
    importBtn.removeAttribute('data-i18n')
    importBtn.textContent = en ? 'Import from Web AI' : '从网页 AI 导入'
  }
}

function ensureMemoryHeaderPolish() {
  const panel = document.querySelector('.settings-panel[data-panel="memory"]')
  if (!panel) return
  const titleEl = panel.querySelector('.settings-panel-title')
  const importBtn = document.getElementById('memory-import-btn')
  if (titleEl && importBtn && importBtn.parentNode !== titleEl) {
    if (titleEl.hasAttribute('data-i18n')) {
      const i18nKey = titleEl.getAttribute('data-i18n')
      const span = document.createElement('span')
      span.setAttribute('data-i18n', i18nKey)
      span.textContent = titleEl.textContent
      titleEl.removeAttribute('data-i18n')
      titleEl.textContent = ''
      titleEl.appendChild(span)
    }
    titleEl.classList.add('ss-title-with-action')
    importBtn.classList.add('ss-title-action-btn')
    titleEl.appendChild(importBtn)
  }
  if (titleEl && !document.getElementById('memory-purpose-hint')) {
    const hint = document.createElement('p')
    hint.id = 'memory-purpose-hint'
    hint.className = 'memory-purpose-hint'
    titleEl.insertAdjacentElement('afterend', hint)
  }
  refreshMemoryHeaderLocale()
}

function switchMemoryView(mode) {
  memoryViewMode = mode
  const panel = document.querySelector('.settings-panel[data-panel="memory"]')
  if (panel) panel.dataset.memoryView = mode
  const map = { list: '#memory-view-list', detail: '#memory-view-detail', edit: '#memory-view-edit' }
  for (const key of Object.keys(map)) {
    const el = $(map[key])
    if (el) el.classList.toggle('hidden', key !== mode)
  }
}

function memoryRelTime(iso) {
  if (!iso) return ''
  const d = new Date(String(iso).replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16)
  const diff = Date.now() - d.getTime()
  if (diff < 60 * 1000) return t('common.justNow')
  if (diff < 3600 * 1000) return t('memory.relMinute', { n: Math.floor(diff / 60000) })
  if (diff < 86400 * 1000) return t('memory.relHour', { n: Math.floor(diff / 3600000) })
  if (diff < 7 * 86400 * 1000) return t('memory.relDay', { n: Math.floor(diff / 86400000) })
  return String(iso).slice(5, 16)
}

function formatMemoryDate(iso) {
  if (!iso) return ''
  const raw = String(iso).trim()
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  const nowYear = new Date().getFullYear()
  if (m) {
    const y = Number(m[1])
    return y === nowYear ? `${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`
  }
  const d = new Date(raw.replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10)
  const y = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return y === nowYear ? `${mm}-${dd}` : `${y}-${mm}-${dd}`
}

let memoryInstrSaved = ''

let memoryInstrSaving = false

async function refreshClaudeInstructions() {
  const ta = $('#memory-claude-instructions')
  if (!ta) return
  try {
    const val = (await ctx.invoke('getSetting', 'claude_instructions')) || ''
    memoryInstrSaved = val
    if (ta.value !== val && document.activeElement !== ta) ta.value = val
  } catch {
    /* 读取失败保持现状，保存路径统一报错 */
  }
}

async function saveClaudeInstructions() {
  const ta = $('#memory-claude-instructions')
  const st = $('#memory-instructions-status')
  if (!ta || memoryInstrSaving) return
  const val = ta.value
  if (val === memoryInstrSaved) return
  memoryInstrSaving = true
  try {
    await ctx.invoke('setSetting', 'claude_instructions', val)
    memoryInstrSaved = val
    if (st) {
      st.textContent = t('memory.savedStatus')
      st.classList.add('show')
      setTimeout(() => st.classList.remove('show'), 1800)
    }
  } catch (err) {
    if (st) {
      st.textContent = t('common.saveFailed', { msg: err.message })
      st.classList.add('show')
      setTimeout(() => st.classList.remove('show'), 3000)
    }
  } finally {
    memoryInstrSaving = false
  }
}

async function deleteMemoryCardFlow(c, opts = {}) {
  if (!opts.skipConfirm) {
    const ok = await confirmDialog(t('memory.confirmDeleteCard', { title: c.title }))
    if (!ok) return
  }
  try {
    await ctx.invoke('deleteMemoryCard', c.id)
    setMemoryStatus(t('memory.deletedCardStatus'))
    switchMemoryView('list')
    await renderMemoryList()
  } catch (err) {
    setMemoryStatus(t('memory.deleteFailed', { msg: err.message }))
  }
}

async function renderMemoryList() {
  ensureMemoryHeaderPolish()
  const box = $('#memory-list')
  if (!box) return
  let cards = []
  try {
    // v76.97：补 null 兜底 —— invoke 解析出 null 时下面 cards.length 会抛
    //   「Cannot read properties of null」，直接被 HUD 报成未处理的 Promise 拒绝。
    cards = (await ctx.invoke('listMemoryCards')) || []
  } catch (err) {
    box.innerHTML = ''
    const p = document.createElement('p')
    p.className = 'empty'
    p.textContent = t('memory.readFailed', { msg: err.message })
    box.appendChild(p)
    return
  }
  box.innerHTML = ''
  if (cards.length === 0) {
    const p = document.createElement('p')
    p.className = 'empty'
    p.textContent = isEnglish()
      ? 'No personal memories yet. Click "Import from Web AI" above to get started.'
      : '还没有保存的个人记忆，点击右上角「从网页 AI 导入」即可快速录入。'
    box.appendChild(p)
    return
  }

  const groups = new Map()
  for (const c of cards) {
    const key = c.category || t('memory.uncategorized')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }

  // 固定分类权重（v36）：你 → 主题 → 地区，其余未定义分类按出现顺序排在末尾。
  // 禁止直接按 Map 迭代序输出（SQL 按 category 字母序，「地区」会被排到最后）。
  const categoryOrder = ['你', '主题', '地区']
  const orderedCats = [
    ...categoryOrder.filter((cat) => groups.has(cat)),
    ...[...groups.keys()].filter((cat) => !categoryOrder.includes(cat)),
  ]

  for (const cat of orderedCats) {
    const items = groups.get(cat)
    const group = document.createElement('div')
    group.className = 'memory-group'
    const head = document.createElement('div')
    head.className = 'memory-group-head'
    head.textContent = cat
    group.appendChild(head)
    for (const c of items) {
      group.appendChild(buildMemoryRow(c))
    }
    box.appendChild(group)
  }
}

function buildMemoryRow(c) {
  const row = document.createElement('div')
  row.className = 'memory-row'

  const title = document.createElement('span')
  title.className = 'memory-row-title'
  title.textContent = c.title

  const summary = document.createElement('span')
  summary.className = 'memory-row-summary'
  summary.textContent = c.summary || ''

  const right = document.createElement('span')
  right.className = 'memory-row-right'
  const time = document.createElement('span')
  time.className = 'memory-row-time'
  time.textContent = formatMemoryDate(c.updated_at)
  right.appendChild(time)

  const ops = document.createElement('span')
  ops.className = 'memory-row-ops'
  const editBtn = document.createElement('button')
  editBtn.className = 'memory-icon-btn'
  editBtn.innerHTML = icon('pencil')
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    openMemoryEdit(c, 'list')
  })
  const delBtn = document.createElement('button')
  delBtn.className = 'memory-icon-btn danger'
  delBtn.innerHTML = icon('trash-2')
  bindTwoStepConfirm(delBtn, {
    getArmedLabel: () => (isEnglish() ? 'Sure?' : '确认删？'),
    onConfirm: () => deleteMemoryCardFlow(c, { skipConfirm: true })
  })
  ops.append(editBtn, delBtn)
  right.appendChild(ops)

  row.addEventListener('click', () => openMemoryDetail(c))
  row.append(title, summary, right)
  return row
}

function openMemoryDetail(c) {
  memoryCurrentCard = c
  const box = $('#memory-view-detail')
  if (!box) return
  box.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'memory-detail-head'
  const back = document.createElement('button')
  back.className = 'memory-back-btn'
  back.textContent = t('memory.backBtn')
  back.addEventListener('click', () => {
    switchMemoryView('list')
    renderMemoryList()
  })
  const ops = document.createElement('div')
  ops.className = 'memory-detail-ops'
  const editBtn = document.createElement('button')
  editBtn.className = 'memory-outline-btn'
  editBtn.textContent = t('common.edit')
  editBtn.addEventListener('click', () => openMemoryEdit(c, 'detail'))
  const delBtn = document.createElement('button')
  delBtn.className = 'memory-outline-btn danger'
  delBtn.textContent = t('common.delete')
  bindTwoStepConfirm(delBtn, {
    getArmedLabel: () => (isEnglish() ? 'Confirm?' : '确认删除？'),
    onConfirm: () => deleteMemoryCardFlow(c, { skipConfirm: true })
  })
  ops.append(editBtn, delBtn)
  head.append(back, ops)
  box.appendChild(head)

  const h = document.createElement('h2')
  h.className = 'memory-detail-title'
  h.textContent = c.title
  box.appendChild(h)

  const sumLabel = document.createElement('div')
  sumLabel.className = 'memory-detail-label'
  sumLabel.textContent = t('memory.summaryLabel')
  box.appendChild(sumLabel)
  const sumText = document.createElement('p')
  sumText.className = 'memory-detail-text'
  sumText.textContent = c.summary || t('memory.noSummary')
  box.appendChild(sumText)

  const detLabel = document.createElement('div')
  detLabel.className = 'memory-detail-label'
  detLabel.textContent = t('memory.detailsLabel')
  box.appendChild(detLabel)
  const ul = document.createElement('ul')
  ul.className = 'memory-detail-points'
  const lines = String(c.detail || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    const li = document.createElement('li')
    li.textContent = t('memory.noDetails')
    ul.appendChild(li)
  } else {
    for (const line of lines) {
      const li = document.createElement('li')
      li.textContent = line
      ul.appendChild(li)
    }
  }
  box.appendChild(ul)

  switchMemoryView('detail')
}

function memoryCardToText(c) {
  const lines = [`分类: ${c.category || ''}`, `标题: ${c.title || ''}`]
  if (c.summary) lines.push(`摘要: ${c.summary}`)
  const dl = String(c.detail || '')
    .split('\n')
    .filter((s) => s.trim())
  if (dl.length > 0) {
    lines.push(`详情: ${dl[0].trim()}`)
    for (const extra of dl.slice(1)) lines.push(extra)
  }
  return lines.join('\n')
}

function memoryExitEdit(card) {
  if (memoryEditOrigin === 'detail' && card && card.id) {
    openMemoryDetail(card)
  } else {
    switchMemoryView('list')
    renderMemoryList()
  }
}

function openMemoryEdit(c, origin = 'list') {
  memoryCurrentCard = c
  memoryEditOrigin = origin
  const box = $('#memory-view-edit')
  if (!box) return
  box.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'memory-detail-head'
  const back = document.createElement('button')
  back.className = 'memory-back-btn'
  back.textContent = t('memory.backBtn')
  back.addEventListener('click', () => memoryExitEdit(c))
  head.appendChild(back)
  box.appendChild(head)

  const desc = document.createElement('p')
  desc.className = 'memory-edit-desc'
  desc.textContent = isEnglish()
    ? 'Saved locally only, never sent to AI. Edit the field lines below directly.'
    : '仅存本地，不会发给 AI；按下方字段行直接编辑即可'
  box.appendChild(desc)

  const ta = document.createElement('textarea')
  ta.className = 'memory-edit-textarea'
  ta.rows = 14
  ta.value = memoryCardToText(c)
  ta.spellcheck = false
  box.appendChild(ta)

  const actions = document.createElement('div')
  actions.className = 'memory-edit-actions'
  const cancelBtn = document.createElement('button')
  cancelBtn.className = 'memory-outline-btn'
  cancelBtn.textContent = t('common.cancel')
  cancelBtn.addEventListener('click', () => memoryExitEdit(c))
  const saveBtn = document.createElement('button')
  saveBtn.className = 'memory-cta-btn'
  saveBtn.textContent = t('common.save')
  saveBtn.addEventListener('click', async () => {
    const parsed = parseMemoryImportCards(`---CARD---\n${ta.value}`)[0]
    if (!parsed || !parsed.title) {
      setMemoryStatus(t('memory.missingTitleErr'))
      return
    }
    try {
      await ctx.invoke('saveMemoryCard', {
        id: c.id,
        category: parsed.category,
        title: parsed.title,
        summary: parsed.summary,
        detail: parsed.detail
      })
      setMemoryStatus(t('memory.updatedCardStatus'))
      const fresh = await ctx.invoke('listMemoryCards')
      const updated = fresh.find((x) => x.id === c.id) || null
      memoryExitEdit(updated)
    } catch (err) {
      setMemoryStatus(t('common.saveFailed', { msg: err.message }))
    }
  })
  actions.append(cancelBtn, saveBtn)
  box.appendChild(actions)

  switchMemoryView('edit')
  ta.focus()
}

function setMemoryStatus(text) {
  const el = $('#memory-status')
  if (el) el.textContent = text
}

const MEMORY_IMPORT_TEMPLATE = [
  '---CARD---',
  '分类: 你',
  '标题: （卡片标题）',
  '摘要: （一句话摘要）',
  '详情: （详情多行文本，可换行）',
  '---END---',
  '---CARD---',
  '分类: 主题',
  '标题: （卡片标题）',
  '摘要: （一句话摘要）',
  '详情: （详情多行文本）',
  '---END---'
].join('\n')

function renderMemoryImportPreview(cards) {
  const box = $('#memory-import-preview-list')
  box.innerHTML = ''
  cards.forEach((c, i) => {
    const row = document.createElement('div')
    row.className = 'action-preview-item'
    const warns = c.warns && c.warns.length ? ` ⚠️ ${c.warns.join('、')}` : ''
    const hasSum = c.summary ? t('memory.hasYes') : t('memory.emptyDetail')
    const detTxt = c.detail ? t('memory.detailChars', { n: c.detail.length }) : t('memory.emptyDetail')
    row.textContent = `${i + 1}. [${c.category || t('memory.uncategorized')}] ${c.title || t('memory.noTitleLabel')} — ${t('memory.summaryLabel')} ${hasSum} · ${t('memory.detailsLabel')} ${detTxt}${warns}`
    box.appendChild(row)
  })
}

function bindMemorySection() {
  $('#memory-instructions-save').addEventListener('click', saveClaudeInstructions)
  $('#memory-claude-instructions').addEventListener('blur', saveClaudeInstructions)
  $('#memory-import-btn').addEventListener('click', () => {
    $('#memory-import-text').value = ''
    $('#memory-import-preview').classList.add('hidden')
    $('#memory-import-preview-list').innerHTML = ''
    $('#memory-import-hint').textContent = ''
    $('#memory-import-confirm').disabled = true
    show('#memory-import-modal')
  })
  $('#memory-import-cancel').addEventListener('click', () => hide('#memory-import-modal'))
  $('#memory-import-parse').addEventListener('click', () => {
    const text = $('#memory-import-text').value
    const cards = parseMemoryImportCards(text)
    if (cards.length === 0) {
      $('#memory-import-hint').textContent = t('memory.emptyParseHint')
      $('#memory-import-hint').className = 'status warn'
      $('#memory-import-preview').classList.add('hidden')
      $('#memory-import-confirm').disabled = true
      return
    }
    renderMemoryImportPreview(cards)
    $('#memory-import-preview').classList.remove('hidden')
    const warnCount = cards.filter((c) => c.warns.length > 0).length
    $('#memory-import-hint').textContent = t('memory.parsedCountOk', {
      n: cards.length,
      warn: warnCount ? t('memory.parsedWarnPart', { n: warnCount }) : ''
    })
    $('#memory-import-hint').className = `status ${warnCount ? 'warn' : 'ok'}`
    $('#memory-import-confirm').disabled = false
    $('#memory-import-confirm').dataset.payload = JSON.stringify(cards)
  })
  let isImportingMemory = false
  $('#memory-import-confirm').addEventListener('click', async () => {
    if (isImportingMemory) return
    const confirmBtn = $('#memory-import-confirm')
    isImportingMemory = true
    if (confirmBtn) confirmBtn.disabled = true
    try {
      const cards = JSON.parse((confirmBtn && confirmBtn.dataset.payload) || '[]')
      const res = await ctx.invoke('importMemoryCards', cards)
      hide('#memory-import-modal')
      switchMemoryView('list')
      await renderMemoryList()
      setMemoryStatus(t('memory.savedCardsCount', { n: res.inserted }))
    } catch (err) {
      $('#memory-import-hint').textContent = t('memory.importFail', { msg: err.message })
      $('#memory-import-hint').className = 'status error'
      if (confirmBtn) confirmBtn.disabled = false
    } finally {
      isImportingMemory = false
    }
  })
  $('#memory-import-template').addEventListener('click', async () => {
    try {
      await ctx.invoke('writeClipboard', MEMORY_IMPORT_TEMPLATE)
      $('#memory-import-hint').textContent = t('memory.templateCopiedLong')
      $('#memory-import-hint').className = 'status ok'
    } catch (err) {
      $('#memory-import-hint').textContent = t('memory.copyFail', { msg: err.message })
      $('#memory-import-hint').className = 'status error'
    }
  })
}

function parseMemoryImportCards(text) {
  const src = String(text || '').replace(/\r\n/g, '\n')
  const chunks = src.split(/^\s*---CARD---\s*$/m).slice(1)
  const out = []
  for (const chunk of chunks) {
    const body = chunk.split(/^\s*---END---\s*$/m)[0]
    const lines = body.split('\n')
    const card = { category: '', title: '', summary: '', detail: '', warns: [] }
    let inDetail = false
    const detailLines = []
    for (const line of lines) {
      const m = line.match(/^\s*(分类|标题|摘要|详情|Category|Title|Summary|Details?)\s*[:：]\s*(.*)$/i)
      if (m) {
        const fk = m[1].toLowerCase()
        inDetail = m[1] === '详情' || fk === 'detail' || fk === 'details'
        const val = m[2].trim()
        if (m[1] === '分类' || fk === 'category') card.category = val
        else if (m[1] === '标题' || fk === 'title') card.title = val
        else if (m[1] === '摘要' || fk === 'summary') card.summary = val
        else if (inDetail) detailLines.push(val)
      } else if (inDetail && line.trim()) {
        detailLines.push(line)
      }
    }
    card.detail = detailLines.join('\n').trim()
    if (!card.title) card.warns.push(t('memory.warnMissingTitle'))
    if (!card.summary) card.warns.push(t('memory.warnMissingSummary'))
    if (!card.detail) card.warns.push(t('memory.warnMissingDetail'))
    out.push(card)
  }
  return out
}

let appIconList = []

async function renderAppIconGrid() {
  const grid = $('#appicon-grid')
  if (!grid) return
  const current = (await ctx.invoke('getSetting', 'app_icon')) || 'purple-gradient'
  if (appIconList.length === 0) {
    appIconList = await ctx.invoke('listAppIcons')
  }
  grid.innerHTML = ''
  for (const it of appIconList) {
    const cell = document.createElement('button')
    cell.type = 'button'
    cell.className = 'appicon-cell' + (it.key === current ? ' on' : '')
    const img = document.createElement('img')
    img.src = it.dataUrl
    img.alt = it.key
    img.draggable = false
    cell.appendChild(img)
    // 选择后立即生效（主进程同步持久化到 settings.app_icon），无需点「保存」
    cell.addEventListener('click', async () => {
      try {
        await ctx.invoke('setAppIcon', it.key)
        grid.querySelectorAll('.appicon-cell').forEach((el) => el.classList.remove('on'))
        cell.classList.add('on')
        setStatus(t('settings.appIconSwitched'), 'ok')
      } catch (err) {
        setStatus(t('settings.appIconFailed', { msg: err.message }), 'error')
      }
    })
    grid.appendChild(cell)
  }
}

async function refreshPasswordSection() {
  let state
  try {
    state = await ctx.invoke('authState')
  } catch (err) {
    $('#pwd-state-text').textContent = t('settings.pwdStateReadFailed', { msg: err.message })
    return
  }
  const textEl = $('#pwd-state-text')
  const btn = $('#pwd-toggle-btn')
  if (state === 'off') {
    textEl.textContent = t('settings.pwdStateOff')
    btn.textContent = t('settings.pwdEnableBtn')
    btn.onclick = () => ctx.navMod.showLock('set', 'settings')
  } else if (state === 'set') {
    textEl.textContent = t('settings.pwdStatePendingSet')
    btn.textContent = t('settings.pwdDisableBtn')
    btn.onclick = async () => {
      await ctx.invoke('authDisable')
      await refreshPasswordSection()
      setStatus(t('settings.pwdClosedOk'), 'ok')
    }
  } else {
    textEl.textContent = t('settings.pwdStateOn')
    btn.textContent = t('settings.pwdDisableBtn')
    btn.onclick = () => ctx.navMod.showLock('verify-disable', 'settings')
  }
}

const AI_EYE_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z" />' +
  '<circle cx="8" cy="8" r="1.8" />' +
  '</svg>'

const AI_EYE_OFF_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2 2l12 12" />' +
  '<path d="M6.7 6.7a1.8 1.8 0 0 0 2.6 2.6" />' +
  '<path d="M4.2 4.5C2.6 5.6 1.5 8 1.5 8s2.4 4 6.5 4c1.2 0 2.3-.3 3.2-.9" />' +
  '<path d="M6.4 4.1A6.6 6.6 0 0 1 8 4c4.1 0 6.5 4 6.5 4a11 11 0 0 1-1.6 2.1" />' +
  '</svg>'

const AI_CHEVRON_DOWN_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 6l4 4 4-4" />' +
  '</svg>'

const aiProviderModelDrafts = new Map()

const aiProviderFetchedModels = new Map()

let aiActiveProviderId = ''
let aiActiveProviderKeyInfo = { configured: false, maskedHint: '' }

let aiSettingsModalObserver = null

let aiModelDocClickBound = false

function normalizeProviderKeyInfo(res) {
  if (res && typeof res === 'object') {
    return {
      configured: Boolean(res.configured),
      maskedHint: String(res.maskedHint || '').trim()
    }
  }
  const raw = String(res || '').trim()
  if (!raw) return { configured: false, maskedHint: '' }
  const tail = raw.length >= 4 ? raw.slice(-4) : raw
  if (raw.length <= 6) return { configured: true, maskedHint: `••••${tail}` }
  const prefixMatch = raw.match(/^[a-z]{2,4}-/i)
  return { configured: true, maskedHint: `${prefixMatch ? prefixMatch[0] : ''}••••${tail}` }
}

function renderProviderKeyStateUI(info) {
  const normalized = normalizeProviderKeyInfo(info)
  aiActiveProviderKeyInfo = normalized
  const keyEl = $('#provider-key')
  const state = $('#provider-key-state')
  const clearBtn = $('#btn-clear-provider-key')
  if (keyEl) {
    keyEl.placeholder = normalized.configured && normalized.maskedHint
      ? t('settings.providerKeySavedPlaceholder', { mask: normalized.maskedHint })
      : t('settings.providerKeyPlaceholder')
  }
  if (state) {
    if (normalized.configured) {
      const savedText = normalized.maskedHint
        ? String(t('settings.providerKeySavedMasked', { mask: normalized.maskedHint }) || '')
        : String(t('settings.providerKeySaved') || '')
      const cleanText = savedText.replace(/^[✓✔]\s*/, '')
      state.innerHTML = `<span class="ai-key-saved-icon" aria-hidden="true">${icon('check')}</span><span>${escapeHtml(cleanText)}</span>`
    } else {
      state.innerHTML = icon('triangle-alert') + ' ' + t('settings.providerKeyMissing')
    }
    state.className = 'settings-note'
  }
  if (clearBtn) {
    clearBtn.textContent = t('settings.providerKeyClearBtn')
    clearBtn.classList.toggle('hidden', !normalized.configured)
  }
}

async function onClearProviderKeyClick(e) {
  if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
  const pid = $('#provider-select')?.value || aiActiveProviderId
  if (!pid) return
  const clearBtn = $('#btn-clear-provider-key')
  if (clearBtn) clearBtn.disabled = true
  try {
    let res = { configured: false, maskedHint: '' }
    if (window.api && typeof window.api.clearAIProviderKey === 'function') {
      res = await ctx.invoke('clearAIProviderKey', pid)
    } else {
      await ctx.invoke('saveAIProviderSettings', pid, { [pid]: '' })
    }
    const keyEl = $('#provider-key')
    if (keyEl) keyEl.value = ''
    setProviderKeyMasked(true)
    const p = ctx.providerList.find((x) => x.id === pid)
    const nextInfo = normalizeProviderKeyInfo(res)
    if (p) p.hasKey = nextInfo.configured
    const sel = $('#provider-select')
    if (sel && p) {
      const opt = [...sel.options].find((o) => o.value === pid)
      if (opt) {
        opt.textContent = p.name + (p.hasKey ? t('settings.providerConfiguredSuffix') : t('settings.providerUnconfiguredSuffix'))
      }
      enhanceSelect(sel)
    }
    renderProviderKeyStateUI(nextInfo)
    void ctx.aiMenuMod.refreshAiProviderKeyState(true)
    showToast(t('settings.providerKeyCleared'), 1800)
  } catch (err) {
    showToast(String(err?.message || err || 'Clear failed'), 2200)
  } finally {
    if (clearBtn) clearBtn.disabled = false
  }
}

function setProviderKeyMasked(masked = true) {
  const keyEl = $('#provider-key')
  const btn = $('#btn-toggle-provider-key')
  if (keyEl) keyEl.type = masked ? 'password' : 'text'
  if (btn) {
    const en = isEnglish()
    const tip = masked
      ? (en ? 'Show API Key' : '显示 API Key')
      : (en ? 'Hide API Key' : '隐藏 API Key')
    btn.setAttribute('aria-pressed', masked ? 'false' : 'true')
    btn.setAttribute('aria-label', tip)
    btn.removeAttribute('title')
    btn.innerHTML = masked ? icon('eye') : icon('eye-off')
  }
}

function setAIModelTestStatus(text = '', kind = '') {
  const el = $('#ai-model-test-status')
  if (!el) return
  if (!text) {
    el.textContent = ''
    el.className = 'ai-model-test-status hidden'
    return
  }
  el.textContent = text
  el.className = `ai-model-test-status${kind ? ' is-' + kind : ''}`
}

function closeAIModelDropdown() {
  const dd = $('#ai-model-dropdown')
  const toggleBtn = $('#btn-ai-model-toggle')
  const combo = document.querySelector('.ai-model-combo')
  if (dd) dd.classList.add('hidden')
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false')
  if (combo) combo.classList.remove('is-open')
}

const AI_MODEL_DISPLAY_NAMES = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'kimi-k3.1-pro': 'Kimi-K3.1-Pro',
  'kimi-k3.1-pro-highspeed': 'Kimi-K3.1-Pro-Highspeed',
  'kimi-k3': 'Kimi-K3',
  'kimi-k3.2-flash': 'Kimi-K3.2-Flash',
  'glm-5.3-flash': 'GLM-5.3-Flash',
  'glm-5.4': 'GLM-5.4',
  'glm-5.3': 'GLM-5.3',
  'glm-5.2': 'GLM-5.2',
  'qwen3.7-plus': 'Qwen3.7-Plus',
  'qwen4-max': 'Qwen4-Max',
  'qwen3.8-flash': 'Qwen3.8-Flash',
  'qwen-plus': 'Qwen-Plus',
  'qwen-max': 'Qwen-Max'
}

const AI_FETCH_REFRESH_SVG =
  '<svg class="btn-steady-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>'

const STEADY_SPINNER_SVG =
  '<svg class="btn-steady-ico btn-steady-spin" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true">' +
  '<path d="M8 2a6 6 0 1 1-4.24 1.76"/></svg>'

const STEADY_CHECK_SVG =
  '<svg class="btn-steady-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M3.2 8.4l3.1 3.1 6.5-6.7"/></svg>'

function formatAiProviderDisplayName(pid, rawName = '') {
  const mapEn = { deepseek: 'DeepSeek', kimi: 'Kimi', glm: 'GLM', qwen: 'Qwen' }
  if (isEnglish()) return mapEn[pid] || rawName || pid || 'AI'
  return rawName || (ctx.providerList.find((x) => x.id === pid) || {}).name || pid || 'AI'
}

function formatAiErrorForLocale(res, pid, modelId = '') {
  const en = isEnglish()
  const provider = formatAiProviderDisplayName(pid, res && res.providerName)
  const model = formatAIModelDisplayName(modelId || (res && res.model) || '')
  const code = String((res && (res.errorCode || res.code)) || '').toUpperCase()
  const status = Number((res && res.httpStatus) || 0)
  if (!en) {
    const raw = String((res && (res.message || res.error)) || '').trim()
    if (raw) return raw
  }
  if (code === 'NO_KEY') return t('settings.aiErrNoKey', { provider })
  if (code === 'AUTH') return t('settings.aiErrAuth', { provider })
  if (code === 'BALANCE') return t('settings.aiErrBalance', { provider })
  if (code === 'MODEL_NOT_FOUND') return t('settings.aiErrModelNotFound', { model: model || '?' })
  if (code === 'FORBIDDEN') return t('settings.aiErrForbidden', { provider })
  if (code === 'RATE_LIMIT') return t('settings.aiErrRateLimit', { provider })
  if (code === 'SERVER') return t('settings.aiErrServer', { provider, status: status || 500 })
  if (code === 'TIMEOUT') return t('settings.aiErrTimeout', { provider })
  if (code === 'NETWORK') return t('settings.aiErrNetwork', { provider })
  if (code === 'EMPTY') return t('settings.aiErrEmptyModels', { provider })
  if (status > 0 || /^HTTP_\d+$/.test(code)) {
    const httpNum = status || Number(code.replace('HTTP_', '')) || 400
    return t('settings.aiErrHttp', { provider, status: httpNum })
  }
  const fallback = String((res && (res.message || res.error)) || '').trim()
  if (en && /[\u4e00-\u9fff]/.test(fallback)) {
    return t('settings.aiErrNetwork', { provider })
  }
  return fallback || t('settings.aiErrNetwork', { provider })
}

function formatAIModelDisplayName(modelId) {
  return AI_MODEL_DISPLAY_NAMES[modelId] || modelId
}

function resolveAIModelId(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  for (const [id, label] of Object.entries(AI_MODEL_DISPLAY_NAMES)) {
    if (label.toLowerCase() === lower) return id
  }
  return trimmed
}

function renderAIModelDropdown(filterText = '') {
  const dd = $('#ai-model-dropdown')
  const sel = $('#provider-select')
  const input = $('#provider-model')
  if (!dd || !sel || !input) return
  const pid = sel.value
  const provider = ctx.providerList.find((x) => x.id === pid)
  if (!provider) {
    dd.innerHTML = ''
    return
  }
  const en = isEnglish()
  const q = String(filterText || '').trim().toLowerCase()
  const currentVal = resolveAIModelId(input.value.trim()) || provider.defaultModel
  const fetched = aiProviderFetchedModels.get(pid) || (Array.isArray(provider.cachedModels) ? provider.cachedModels : [])
  const builtin = Array.isArray(provider.models) ? provider.models : []
  const merged = fetched.length ? [...new Set([...fetched, ...builtin])] : [...builtin]
  const matches = q
    ? merged.filter((m) => m.toLowerCase().includes(q) || formatAIModelDisplayName(m).toLowerCase().includes(q))
    : merged

  dd.innerHTML = ''
  for (const modelId of matches) {
    const opt = document.createElement('button')
    opt.type = 'button'
    opt.className = 'ai-model-opt' + (modelId === currentVal ? ' is-selected' : '')
    opt.dataset.model = modelId
    opt.setAttribute('role', 'option')
    opt.setAttribute('aria-selected', modelId === currentVal ? 'true' : 'false')
    const nameSpan = document.createElement('span')
    nameSpan.className = 'ai-model-opt-name'
    nameSpan.textContent = formatAIModelDisplayName(modelId)
    opt.appendChild(nameSpan)
    if (modelId === provider.defaultModel) {
      const tag = document.createElement('span')
      tag.className = 'ai-model-default-badge'
      tag.textContent = en ? 'Default' : '默认'
      opt.appendChild(tag)
    }
    if (modelId === currentVal) {
      const chk = document.createElement('span')
      chk.className = 'ai-model-opt-check'
      chk.setAttribute('aria-hidden', 'true')
      chk.innerHTML = icon('check')
      opt.appendChild(chk)
    }
    opt.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    opt.addEventListener('click', (e) => {
      e.stopPropagation()
      input.value = formatAIModelDisplayName(modelId)
      aiProviderModelDrafts.set(pid, modelId)
      setAIModelTestStatus('')
      closeAIModelDropdown()
    })
    dd.appendChild(opt)
  }

  if (!dd.children.length) {
    const empty = document.createElement('div')
    empty.className = 'ai-model-empty'
    empty.textContent = en
      ? 'No preset match — press Save to use custom model name'
      : '无预设匹配，可直接手输自定义模型名并测试连接'
    dd.appendChild(empty)
  }
}

function openAIModelDropdown(filterText = '') {
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('ai-model-dd')
  ctx.closeAllMindmapLayoutMenus()
  if (typeof ctx.closeDictRowMenu === 'function') ctx.closeDictRowMenu()
  const dd = $('#ai-model-dropdown')
  const toggleBtn = $('#btn-ai-model-toggle')
  const combo = document.querySelector('.ai-model-combo')
  if (!dd) return
  renderAIModelDropdown(filterText)
  dd.classList.remove('is-flip-up')
  dd.classList.remove('hidden')
  if (combo) {
    const cr = combo.getBoundingClientRect()
    const dh = Math.min(dd.scrollHeight || dd.offsetHeight || 180, 210)
    const spaceBelow = window.innerHeight - cr.bottom - 12
    const spaceAbove = cr.top - 12
    if (spaceBelow < dh && spaceAbove > spaceBelow) {
      dd.classList.add('is-flip-up')
    }
  }
  dd.scrollTop = 0
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true')
  if (combo) combo.classList.add('is-open')
}

function refreshAIModelPanelLocale() {
  const en = isEnglish()
  const keyEl = $('#provider-key')
  setProviderKeyMasked(!keyEl || keyEl.type !== 'text')
  renderProviderKeyStateUI(aiActiveProviderKeyInfo)
  const toggleBtn = $('#btn-ai-model-toggle')
  if (toggleBtn) {
    const lbl = en ? 'Choose model' : '选择模型'
    toggleBtn.setAttribute('aria-label', lbl)
    toggleBtn.removeAttribute('title')
  }
  const fetchBtn = $('#btn-ai-fetch-models')
  if (fetchBtn && !fetchBtn.disabled) {
    fetchBtn.innerHTML = `${AI_FETCH_REFRESH_SVG}<span>${escapeHtml(t('settings.aiFetchLatestBtn'))}</span>`
  }
  const testBtn = $('#btn-ai-test-conn')
  if (testBtn && !testBtn.disabled) {
    testBtn.textContent = en ? 'Test connection' : '测试连接'
  }
  const dd = $('#ai-model-dropdown')
  if (dd && !dd.classList.contains('hidden')) {
    renderAIModelDropdown('')
  }
}

function ensureAIModelSettingsEnhancements() {
  // 1. API Key 同列等宽 + 默认密文脱敏 + 框内右侧小眼睛（0 改 index.html）
  const keyInput = $('#provider-key')
  if (keyInput && !keyInput.closest('.ai-key-control-col')) {
    const keyField = keyInput.closest('.settings-field')
    const keyState = $('#provider-key-state')
    const keyCol = document.createElement('div')
    keyCol.className = 'ai-key-control-col'
    const wrap = document.createElement('div')
    wrap.className = 'ai-key-wrap'
    keyInput.parentNode.insertBefore(keyCol, keyInput)
    wrap.appendChild(keyInput)
    const eyeBtn = document.createElement('button')
    eyeBtn.type = 'button'
    eyeBtn.id = 'btn-toggle-provider-key'
    eyeBtn.className = 'ai-key-eye-btn'
    eyeBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (e.detail > 0) eyeBtn.blur()
      setProviderKeyMasked(keyInput.type !== 'password')
    })
    wrap.appendChild(eyeBtn)
    keyCol.appendChild(wrap)
    const stateRow = document.createElement('div')
    stateRow.className = 'ai-key-state-row'
    if (keyState && keyField && keyField.contains(keyState)) {
      stateRow.appendChild(keyState)
    }
    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.id = 'btn-clear-provider-key'
    clearBtn.className = 'ai-key-clear-btn hidden'
    clearBtn.textContent = t('settings.providerKeyClearBtn')
    clearBtn.addEventListener('click', onClearProviderKeyClick)
    stateRow.appendChild(clearBtn)
    keyCol.appendChild(stateRow)
    if (keyField) keyField.classList.add('ss-row-inline')
  }
  setProviderKeyMasked(true)

  // 2. 模型输入升级为「下拉常用/拉取模型 + 自由手输」组合框 + 拉取/测试连接操作行
  const modelInput = $('#provider-model')
  if (modelInput && !modelInput.closest('.ai-model-control-col')) {
    const controlCol = document.createElement('div')
    controlCol.className = 'ai-model-control-col'
    const combo = document.createElement('div')
    combo.className = 'ai-model-combo'
    const inputRow = document.createElement('div')
    inputRow.className = 'ai-model-input-row'

    modelInput.parentNode.insertBefore(controlCol, modelInput)
    modelInput.readOnly = false
    modelInput.setAttribute('role', 'combobox')
    modelInput.setAttribute('aria-autocomplete', 'list')
    modelInput.setAttribute('aria-haspopup', 'listbox')
    inputRow.appendChild(modelInput)

    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.id = 'btn-ai-model-toggle'
    toggleBtn.className = 'ai-model-chevron-btn'
    toggleBtn.setAttribute('aria-expanded', 'false')
    toggleBtn.innerHTML = icon('chevron-down')
    toggleBtn.addEventListener('mousedown', (e) => e.preventDefault())
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (e.detail > 0) toggleBtn.blur()
      const dd = $('#ai-model-dropdown')
      if (dd && !dd.classList.contains('hidden')) closeAIModelDropdown()
      else openAIModelDropdown('')
    })
    inputRow.appendChild(toggleBtn)

    const dd = document.createElement('div')
    dd.id = 'ai-model-dropdown'
    dd.className = 'ai-model-dropdown hidden'
    dd.setAttribute('role', 'listbox')
    combo.append(inputRow, dd)

    const actions = document.createElement('div')
    actions.className = 'ai-model-actions'

    const fetchBtn = document.createElement('button')
    fetchBtn.type = 'button'
    fetchBtn.id = 'btn-ai-fetch-models'
    fetchBtn.className = 'btn-ghost ai-model-action-btn'
    fetchBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      if (e.detail > 0) fetchBtn.blur()
      if (fetchBtn.disabled) return
      const pid = $('#provider-select')?.value || ''
      const apiKey = $('#provider-key')?.value.trim() || ''
      const prevMinW = fetchBtn.style.minWidth || ''
      const btnW = Math.ceil(fetchBtn.getBoundingClientRect().width)
      if (btnW > 0) fetchBtn.style.minWidth = `${btnW}px`
      fetchBtn.disabled = true
      fetchBtn.innerHTML = `${STEADY_SPINNER_SVG}<span>${escapeHtml(t('settings.aiFetchingBtn'))}</span>`
      setAIModelTestStatus('')
      try {
        const res = await ctx.invoke('fetchAIModels', { providerId: pid, apiKey })
        if (res && res.ok && Array.isArray(res.models) && res.models.length > 0) {
          aiProviderFetchedModels.set(pid, res.models)
          const pItem = ctx.providerList.find((x) => x.id === pid)
          if (pItem) {
            pItem.cachedModels = res.models
            pItem.cachedAt = res.fetchedAt || Date.now()
          }
          openAIModelDropdown('')
          setAIModelTestStatus(t('settings.aiFetchedModelsOk', { n: res.models.length }), 'ok')
        } else {
          setAIModelTestStatus(formatAiErrorForLocale(res, pid), 'err')
        }
      } catch (err) {
        setAIModelTestStatus(
          formatAiErrorForLocale({ errorCode: 'NETWORK', message: (err && err.message) || String(err) }, pid),
          'err'
        )
      } finally {
        fetchBtn.disabled = false
        fetchBtn.style.minWidth = prevMinW
        refreshAIModelPanelLocale()
      }
    })

    const testBtn = document.createElement('button')
    testBtn.type = 'button'
    testBtn.id = 'btn-ai-test-conn'
    testBtn.className = 'btn-ghost ai-model-action-btn'
    testBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      if (e.detail > 0) testBtn.blur()
      if (testBtn.disabled) return
      const pid = $('#provider-select')?.value || ''
      const apiKey = $('#provider-key')?.value.trim() || ''
      const model = resolveAIModelId($('#provider-model')?.value.trim() || '')
      const prevMinW = testBtn.style.minWidth || ''
      const btnW = Math.ceil(testBtn.getBoundingClientRect().width)
      if (btnW > 0) testBtn.style.minWidth = `${btnW}px`
      testBtn.disabled = true
      testBtn.innerHTML = `${STEADY_SPINNER_SVG}<span>${escapeHtml(t('settings.aiTestingBtn'))}</span>`
      setAIModelTestStatus('')
      try {
        const res = await ctx.invoke('testAIConnection', { providerId: pid, apiKey, model })
        if (res && res.ok) {
          const dispModel = formatAIModelDisplayName(res.model || model)
          if (isEnglish()) {
            const ms = Number(res.latencyMs || 0)
            setAIModelTestStatus(
              ms > 0
                ? t('settings.aiConnectedOk', { model: dispModel, ms })
                : `Connected · ${dispModel}`,
              'ok'
            )
          } else {
            const rawMsg = res.message ? String(res.message) : ''
            const friendlyMsg = rawMsg && res.model ? rawMsg.replace(res.model, dispModel) : rawMsg
            setAIModelTestStatus(friendlyMsg || `连接成功 · ${dispModel} 可用`, 'ok')
          }
        } else {
          setAIModelTestStatus(formatAiErrorForLocale(res, pid, model), 'err')
        }
      } catch (err) {
        setAIModelTestStatus(
          formatAiErrorForLocale({ code: 'NETWORK', message: (err && err.message) || String(err) }, pid, model),
          'err'
        )
      } finally {
        testBtn.disabled = false
        testBtn.style.minWidth = prevMinW
        refreshAIModelPanelLocale()
      }
    })

    const statusLine = document.createElement('p')
    statusLine.id = 'ai-model-test-status'
    statusLine.className = 'ai-model-test-status hidden'

    actions.append(fetchBtn, testBtn)
    controlCol.append(combo, actions, statusLine)

    let kbdActiveIdx = -1
    const syncAiModelKbdHighlight = (nextIdx) => {
      const ddEl = $('#ai-model-dropdown')
      if (!ddEl) return []
      const opts = [...ddEl.querySelectorAll('.ai-model-opt')]
      if (!opts.length) {
        kbdActiveIdx = -1
        return opts
      }
      if (nextIdx < 0) kbdActiveIdx = opts.length - 1
      else if (nextIdx >= opts.length) kbdActiveIdx = 0
      else kbdActiveIdx = nextIdx
      opts.forEach((o, i) => o.classList.toggle('is-kbd-active', i === kbdActiveIdx))
      const activeEl = opts[kbdActiveIdx]
      if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ block: 'nearest' })
      }
      return opts
    }

    modelInput.addEventListener('click', (e) => {
      e.stopPropagation()
      const dd = $('#ai-model-dropdown')
      if (dd && dd.classList.contains('hidden')) {
        kbdActiveIdx = -1
        openAIModelDropdown('')
      }
    })
    modelInput.addEventListener('input', () => {
      const pid = $('#provider-select')?.value || ''
      if (pid) aiProviderModelDrafts.set(pid, resolveAIModelId(modelInput.value))
      setAIModelTestStatus('')
      kbdActiveIdx = -1
      openAIModelDropdown(modelInput.value)
    })
    modelInput.addEventListener('keydown', (e) => {
      if (isImeCooling(e)) return
      const curDd = $('#ai-model-dropdown')
      const isOpen = Boolean(curDd && !curDd.classList.contains('hidden'))
      if (e.key === 'Escape') {
        if (isOpen) {
          e.stopPropagation()
          kbdActiveIdx = -1
          closeAIModelDropdown()
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (!isOpen) {
          kbdActiveIdx = -1
          openAIModelDropdown('')
        }
        syncAiModelKbdHighlight(kbdActiveIdx + 1)
      } else if (e.key === 'ArrowUp') {
        if (!isOpen) return
        e.preventDefault()
        syncAiModelKbdHighlight(kbdActiveIdx - 1)
      } else if (e.key === 'Enter') {
        if (isOpen) {
          e.preventDefault()
          const opts = [...curDd.querySelectorAll('.ai-model-opt')]
          const picked = kbdActiveIdx >= 0 && kbdActiveIdx < opts.length ? opts[kbdActiveIdx] : null
          if (picked) {
            picked.click()
          } else {
            closeAIModelDropdown()
          }
          kbdActiveIdx = -1
        }
      }
    })
  }

  if (!aiModelDocClickBound) {
    aiModelDocClickBound = true
    document.addEventListener('click', (e) => {
      const combo = document.querySelector('.ai-model-combo')
      if (combo && !combo.contains(e.target)) closeAIModelDropdown()
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const curDd = $('#ai-model-dropdown')
        if (curDd && !curDd.classList.contains('hidden')) {
          e.preventDefault()
          e.stopImmediatePropagation()
          closeAIModelDropdown()
        }
      }
    }, true)
    window.addEventListener('dd:open', () => {
      closeAIModelDropdown()
      ctx.closeAllMindmapLayoutMenus()
    })
    window.addEventListener('ui:floating-open', (e) => {
      const src = String((e && e.detail && e.detail.source) || '')
      if (src !== 'ai-model-dd') closeAIModelDropdown()
    })
  }

  const settingsModal = $('#settings-modal')
  if (settingsModal && !aiSettingsModalObserver && typeof MutationObserver !== 'undefined') {
    aiSettingsModalObserver = new MutationObserver(() => {
      if (settingsModal.classList.contains('hidden')) {
        cleanupSettingsModalClose()
      }
    })
    aiSettingsModalObserver.observe(settingsModal, { attributes: true, attributeFilter: ['class'] })
  }

  refreshAIModelPanelLocale()
}

let providerSwitchSeq = 0

function cleanupSettingsModalClose() {
  abortShortcutRecording()
  setProviderKeyMasked(true)
  closeAIModelDropdown()
  if (typeof ctx.closeDictRowMenu === 'function') ctx.closeDictRowMenu()
  setAIModelTestStatus('')
  aiProviderModelDrafts.clear()
  aiActiveProviderId = ''
}

async function onProviderSelectChange() {
  const seq = ++providerSwitchSeq
  const prevPid = aiActiveProviderId
  const modelEl = $('#provider-model')
  const nextPid = $('#provider-select')?.value || ''
  if (prevPid && prevPid !== nextPid && modelEl) {
    aiProviderModelDrafts.set(prevPid, resolveAIModelId(modelEl.value))
  }
  const p = ctx.providerList.find((x) => x.id === nextPid)
  if (!p) return
  aiActiveProviderId = p.id
  const keyInfo = await ctx.invoke('getAIProviderKey', p.id)
  if (seq !== providerSwitchSeq) return
  $('#provider-key').value = ''
  setProviderKeyMasked(true)
  renderProviderKeyStateUI(keyInfo)
  if (modelEl) {
    const storedModel = aiProviderModelDrafts.has(p.id) ? aiProviderModelDrafts.get(p.id) : (p.customModel || '')
    modelEl.value = storedModel ? formatAIModelDisplayName(storedModel) : ''
    modelEl.placeholder = formatAIModelDisplayName(p.defaultModel)
  }
  closeAIModelDropdown()
  setAIModelTestStatus('')
}

let isSavingSettings = false

async function onSaveSettings() {
  if (isSavingSettings) return
  isSavingSettings = true
  const saveBtn = $('#settings-save')
  if (saveBtn) saveBtn.disabled = true
  const providerId = $('#provider-select').value
  const key = $('#provider-key').value.trim()
  const model = resolveAIModelId($('#provider-model').value.trim())

  // 保存服务商选择（Key 只在填了新值时才更新；各家 Key 互相独立）
  const keysPayload = key ? { [providerId]: key } : {}
  try {
    // v76.97：外观项（主题 / 主题色 / 图标）已在点击时即时落盘，
    //   这里**不再重复写库** —— 原来这一行会让「取消」按钮彻底失去意义（见 syncFooterForPanel）。

    await ctx.invoke('saveAIProviderSettings', providerId, keysPayload, model)
    if (key) {
      const keyEl = $('#provider-key')
      if (keyEl) keyEl.value = ''
    }
    void ctx.aiMenuMod.refreshAiProviderKeyState(true)

    // ---- 每日提醒部分 ----
    const time = $('#reminder-time').value || '23:00'
    const enabled = $('#reminder-enabled').checked ? '1' : '0'
    await ctx.invoke('setSetting', 'reminder_time', time)
    await ctx.invoke('setSetting', 'reminder_enabled', enabled)
    await ctx.invoke('setSetting', 'reminder_last_date', '') // 允许今天重新按新时间判断
    await ctx.invoke('setSetting', 'onthisday_enabled', $('#onthisday-enabled').checked ? '1' : '0')

    // ---- 周期总结自动提醒 ----
    await ctx.invoke('setSetting', 'period_remind_time', $('#period-remind-time').value || '21:00')
    await ctx.invoke('setSetting', 'period_remind_weekly', $('#period-weekly').checked ? '1' : '0')
    await ctx.invoke('setSetting', 'period_remind_monthly', $('#period-monthly').checked ? '1' : '0')
    await ctx.invoke('setSetting', 'period_remind_yearly', $('#period-yearly').checked ? '1' : '0')

    // ---- 关闭按钮行为 ----
    const closeBehavior = document.querySelector('input[name="close-behavior"]:checked')?.value || 'tray'
    await ctx.invoke('setSetting', 'close_behavior', closeBehavior)

    // ---- 全局快捷键 ----
    await ctx.invoke('setSetting', 'shortcut_enabled', $('#shortcut-enabled').checked ? '1' : '0')
    if (window.__pendingShortcut) {
      await ctx.invoke('setSetting', 'global_shortcut', window.__pendingShortcut)
      window.__pendingShortcut = ''
    }

    // ---- v58 快捷打卡呼出键：持久化 + 主进程立即注销旧键、注册新键 ----
    // 高危组合键照样保存并生效（只提醒不拦截）
    const quickAcc = window.__pendingQuickShortcut || $('#quick-shortcut-input').value || ''
    const quickInfo = await ctx.invoke('setQuickShortcut', quickAcc, $('#quick-shortcut-enabled').checked)
    window.__pendingQuickShortcut = ''
    renderQuickShortcutStatus(quickInfo)
    const directSel = $('#quick-direct-category')
    if (directSel) {
      const directVal = directSel.value === '__auto__' ? '' : (directSel.value || '')
      await ctx.invoke('setSetting', 'quick_direct_category', directVal).catch(() => {})
    }

    // 让主进程立即按新配置工作（提醒 + 主窗快捷键；打卡键已由上一行 setQuickShortcut 完成注册，避免二次竞态）
    await ctx.invoke('refreshReminder', { skipQuick: true })

    hide('#settings-modal')
    // v1.0：正常保存精简为极简提示；仅打卡键未能注册时保留告警，不吞异常
    if (quickInfo && !quickInfo.disabled && !quickInfo.registered) {
      setStatus(
        isEnglish()
          ? 'Settings saved (Quick shortcut failed to register)'
          : '设置已保存（打卡键未能注册，可能已被占用）',
        'warn'
      )
    } else {
      setStatus(isEnglish() ? 'Settings saved' : '设置已保存', 'ok')
    }
  } catch (err) {
    setStatus(t('settings.saveFailed', { msg: err.message }), 'error')
  } finally {
    isSavingSettings = false
    if (saveBtn) saveBtn.disabled = false
  }
}

function updateShortcutWarning() {
  const closeBehavior = document.querySelector('input[name="close-behavior"]:checked')?.value
  $('#shortcut-warning').classList.toggle('hidden', closeBehavior !== 'exit')
}

async function loadQuickDirectCategoryOptions() {
  const sel = $('#quick-direct-category')
  if (!sel) return
  let groups = []
  let saved = ''
  try {
    const res = await ctx.invoke('quickListActiveGroups')
    groups = Array.isArray(res && res.groups) ? res.groups : []
  } catch { groups = [] }
  try {
    saved = String((await ctx.invoke('getSetting', 'quick_direct_category')) || '').trim()
  } catch { saved = '' }

  sel.innerHTML = ''
  const autoOpt = document.createElement('option')
  autoOpt.value = '__auto__'
  autoOpt.textContent = t('settings.quickDirectCatAuto')
  sel.appendChild(autoOpt)

  for (const g of groups) {
    if (!g || g.kind !== 'cat' || !g.key || !g.name || !(Number(g.count) > 0)) continue
    const opt = document.createElement('option')
    opt.value = g.key
    opt.textContent = `${tCategory(g.name)} (${g.count})`
    sel.appendChild(opt)
  }

  const savedLower = saved.toLowerCase()
  const matchedOpt = saved
    ? [...sel.options].find((o) => o.value === saved || o.value.toLowerCase() === savedLower)
    : null
  sel.value = matchedOpt ? matchedOpt.value : '__auto__'
  enhanceSelect(sel)
  const triggerLabel = sel.closest('.dd-wrap')?.querySelector('.dd-label')
  if (triggerLabel) {
    const curOpt = sel.options[sel.selectedIndex]
    if (curOpt) triggerLabel.textContent = curOpt.textContent
  }
}

const isMacPlatform = () => Boolean(window.api && window.api.platform === 'darwin')

function formatShortcutDisplay(acc) {
  const raw = String(acc || '').trim()
  if (!raw || !isMacPlatform()) return raw
  return raw
    .split('+')
    .map((part) => (part === 'Command' || part === 'Cmd' ? '⌘' : part))
    .join('+')
}

const QUICK_CONFLICT_KEYS = {
  'Alt+Space': 'settings.conflictAltSpace',
  'Alt+Tab': 'settings.conflictAltTab',
  'Alt+Escape': 'settings.conflictAltEscape',
  'Alt+F4': 'settings.conflictAltF4',
  'Ctrl+Escape': 'settings.conflictCtrlEscape',
  'Ctrl+Shift+Escape': 'settings.conflictCtrlShiftEscape',
  'Ctrl+Alt+Delete': 'settings.conflictCtrlAltDelete',
  'PrintScreen': 'settings.conflictPrintScreen'
}

const MAC_CONFLICT_KEYS = {
  'Command+Q': 'settings.conflictMacCmdQ',
  'Command+W': 'settings.conflictMacCmdW',
  'Command+H': 'settings.conflictMacCmdH',
  'Command+M': 'settings.conflictMacCmdM',
  'Command+Space': 'settings.conflictMacCmdSpace',
  'Command+Tab': 'settings.conflictMacCmdTab'
}

function quickConflictReason(acc) {
  const key = String(acc || '').trim()
  if (!key) return ''
  const parts = key.split('+')
  const mods = parts.slice(0, -1)
  const main = parts[parts.length - 1]
  if (isMacPlatform()) {
    if (MAC_CONFLICT_KEYS[key]) return t(MAC_CONFLICT_KEYS[key])
    if (main === 'Escape') return t('settings.conflictEsc')
    return ''
  }
  if (QUICK_CONFLICT_KEYS[key]) return t(QUICK_CONFLICT_KEYS[key])
  if (mods.includes('Super')) return t('settings.conflictWinLogo')
  if (main === 'PrintScreen') return t('settings.conflictPrintScreen')
  if (main === 'Escape') return t('settings.conflictEsc')
  if (mods.length === 2 && mods.includes('Ctrl') && mods.includes('Alt')) return ''
  return ''
}

function updateQuickConflictWarning(acc) {
  const reason = quickConflictReason(acc)
  const box = $('#quick-shortcut-conflict')
  if (!box) return
  if (!reason) {
    box.classList.add('hidden')
    return
  }
  box.innerHTML = `${icon('triangle-alert')} ${t('settings.quickConflictMsg', { reason })}`
  box.classList.remove('hidden')
  box.scrollTop = 0
}

function renderQuickShortcutStatus(info) {
  if (!info) return
  ctx.lastQuickShortcutInfo = info
  const box = $('#quick-shortcut-status')
  if (!box) return
  if (info.disabled) {
    box.textContent = t('settings.quickDisabledNote')
    box.classList.remove('hidden', 'ok-note')
    return
  }
  if (info.registered) {
    box.textContent = t('settings.quickRegisteredNote', { acc: info.accelerator })
    box.classList.add('ok-note')
    box.classList.remove('hidden')
  } else {
    box.textContent = t('settings.quickFailedNote', { acc: info.accelerator, err: info.error || t('settings.quickOccupiedFallback') })
    box.classList.remove('hidden', 'ok-note')
  }
}

const QUICK_KEY_ALIAS = { ' ': 'Space' }

let activeQuickShortcutAbort = null
let activeShortcutAbort = null

function abortShortcutRecording() {
  if (typeof activeQuickShortcutAbort === 'function') {
    const fn = activeQuickShortcutAbort
    activeQuickShortcutAbort = null
    fn()
  }
  if (typeof activeShortcutAbort === 'function') {
    const fn = activeShortcutAbort
    activeShortcutAbort = null
    fn()
  }
  ctx.recordingQuickShortcut = false
  ctx.recordingShortcut = false
  window.__pendingQuickShortcut = ''
  window.__pendingShortcut = ''
}

function startQuickShortcutRecord() {
  const input = $('#quick-shortcut-input')
  if (!input || ctx.recordingQuickShortcut) return
  const recordingText = t('settings.quickRecordingInput')
  const rawPrev = String(input.value || '').trim()
  const prevValue = (rawPrev && rawPrev !== recordingText)
    ? rawPrev
    : String(window.__pendingQuickShortcut || (ctx.lastQuickShortcutInfo && ctx.lastQuickShortcutInfo.accelerator) || '').trim()
  if (prevValue) window.__pendingQuickShortcut = prevValue
  input.value = recordingText
  ctx.recordingQuickShortcut = true
  const isOnlyModifier = (k) => k === 'Control' || k === 'Shift' || k === 'Alt' || k === 'Meta'
  const onVisChange = () => {
    if (document.hidden) onBlur()
  }
  const cleanup = () => {
    document.removeEventListener('keydown', onKey, true)
    input.removeEventListener('blur', onBlur)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisChange)
    if (activeQuickShortcutAbort === onAbort) activeQuickShortcutAbort = null
    ctx.recordingQuickShortcut = false
  }
  const restorePrev = () => {
    const fallback = String(window.__pendingQuickShortcut || prevValue || '').trim()
    window.__pendingQuickShortcut = fallback
    input.value = fallback
  }
  const onAbort = () => {
    cleanup()
    input.value = prevValue
  }
  activeQuickShortcutAbort = onAbort
  const onBlur = () => {
    cleanup()
    restorePrev()
  }
  const onKey = (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (isOnlyModifier(e.key)) return
    cleanup()
    if (e.key === 'Escape') {
      restorePrev()
      return
    }
    const parts = []
    if (e.ctrlKey) parts.push('Ctrl')
    if (e.altKey) parts.push('Alt')
    if (e.shiftKey) parts.push('Shift')
    if (e.metaKey) parts.push(isMacPlatform() ? 'Command' : 'Super')
    const codeMain = /^Key([A-Z])$/.test(e.code || '') ? e.code.slice(3) : /^Digit([0-9])$/.test(e.code || '') ? e.code.slice(5) : /^F\d{1,2}$/.test(e.code || '') ? e.code : ''
    const rawMain = QUICK_KEY_ALIAS[e.key] || (e.key.length === 1 ? e.key.toUpperCase() : e.key)
    const main = (/^[A-Z0-9]$/.test(rawMain) || /^F\d{1,2}$/.test(rawMain)) ? rawMain : (codeMain || rawMain)
    // 必须带修饰键（或功能键），且主键是字母/数字/F键才有效
    const validMain = /^[A-Z0-9]$/.test(main) || /^F\d{1,2}$/.test(main)
    if (parts.length === 0 && !validMain) {
      restorePrev()
      return
    }
    parts.push(main)
    window.__pendingQuickShortcut = parts.join('+')
    input.value = formatShortcutDisplay(window.__pendingQuickShortcut)
    // 录入即给冲突反馈，不必等保存
    updateQuickConflictWarning(window.__pendingQuickShortcut)
  }
  input.addEventListener('blur', onBlur)
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVisChange)
  document.addEventListener('keydown', onKey, true)
}

function startShortcutRecord() {
  const input = $('#shortcut-input')
  if (ctx.recordingShortcut) return
  const recordingText = t('settings.quickRecordingInput')
  const rawPrev = String(input.value || '').trim()
  const prevValue = (rawPrev && rawPrev !== recordingText) ? rawPrev : String(window.__pendingShortcut || '').trim()
  window.__pendingShortcut = window.__pendingShortcut || ''
  input.value = recordingText
  ctx.recordingShortcut = true
  const isOnlyModifier = (k) => k === 'Control' || k === 'Shift' || k === 'Alt' || k === 'Meta'
  const onVisChange = () => {
    if (document.hidden) onBlur()
  }
  const cleanup = () => {
    document.removeEventListener('keydown', onKey, true)
    input.removeEventListener('blur', onBlur)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisChange)
    if (activeShortcutAbort === onAbort) activeShortcutAbort = null
    ctx.recordingShortcut = false
  }
  const onAbort = () => {
    cleanup()
    input.value = prevValue
  }
  activeShortcutAbort = onAbort
  const onBlur = () => {
    cleanup()
    input.value = window.__pendingShortcut || prevValue || ''
  }
  const onKey = (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (isOnlyModifier(e.key)) return
    cleanup()
    if (e.key === 'Escape') {
      input.value = window.__pendingShortcut || ''
      return
    }
    const parts = []
    if (e.ctrlKey) parts.push('Ctrl')
    if (e.altKey) parts.push('Alt')
    if (e.shiftKey) parts.push('Shift')
    if (e.metaKey) parts.push(isMacPlatform() ? 'Command' : 'Super')
    // 单字符键名归一（空格 → Space），与「快捷打卡」录入器同一份映射，避免录出 'Alt+ ' 这类坏值
    const codeMain = /^Key([A-Z])$/.test(e.code || '') ? e.code.slice(3) : /^Digit([0-9])$/.test(e.code || '') ? e.code.slice(5) : /^F\d{1,2}$/.test(e.code || '') ? e.code : ''
    const rawMain = QUICK_KEY_ALIAS[e.key] || (e.key.length === 1 ? e.key.toUpperCase() : e.key)
    const main = (/^[A-Z0-9]$/.test(rawMain) || /^F\d{1,2}$/.test(rawMain)) ? rawMain : (codeMain || rawMain)
    // 必须带修饰键，且主键是字母/数字/F键才有效
    if (parts.length === 0 || (!/^[A-Z0-9]$/.test(main) && !/^F\d{1,2}$/.test(main))) {
      input.value = formatShortcutDisplay(window.__pendingShortcut || '')
      return
    }
    parts.push(main)
    window.__pendingShortcut = parts.join('+')
    input.value = formatShortcutDisplay(window.__pendingShortcut)
  }
  input.addEventListener('blur', onBlur)
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVisChange)
  document.addEventListener('keydown', onKey, true)
}

let trashFilter = 'record'

let trashCachedItems = []

const trashSelectedKeys = new Set()

function ensureTrashMinimalTopbar() {
  const controlsCard = document.querySelector('#settings-modal .settings-panel[data-panel="trash"] .trash-controls-card')
  const filtersEl = $('#trash-filters')
  const emptyBtn = $('#trash-empty-btn')
  if (controlsCard && filtersEl && emptyBtn && !controlsCard.contains(emptyBtn)) {
    controlsCard.insertBefore(emptyBtn, filtersEl.nextSibling)
  }
  if (filtersEl) {
    if (trashFilter !== 'record' && trashFilter !== 'image') trashFilter = 'record'
    filtersEl.querySelectorAll('.trash-filter-pill').forEach((p) => {
      p.classList.toggle('active', p.dataset.trashFilter === trashFilter)
    })
  }
}

function trashItemKey(item) { return `${item.kind === 'image' ? 'image' : 'record'}:${item.id}` }

function getFilteredTrashItems() {
  if (trashFilter === 'record') return trashCachedItems.filter((x) => x.kind !== 'image')
  if (trashFilter === 'image') return trashCachedItems.filter((x) => x.kind === 'image')
  return trashCachedItems
}

function syncTrashBatchUI() {
  const visible = getFilteredTrashItems()
  let selectedVisible = 0
  for (const it of visible) {
    if (trashSelectedKeys.has(trashItemKey(it))) selectedVisible++
  }
  const selectAll = $('#trash-select-all')
  if (selectAll) {
    selectAll.disabled = visible.length === 0
    selectAll.checked = visible.length > 0 && selectedVisible === visible.length
    selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length
  }
  const countEl = $('#trash-selected-count')
  if (countEl) countEl.textContent = t('trash.selectedCount', { n: trashSelectedKeys.size })
  const batchRestore = $('#trash-batch-restore')
  const batchDelete = $('#trash-batch-delete')
  const noneSelected = trashSelectedKeys.size === 0
  if (batchRestore) batchRestore.disabled = noneSelected
  if (batchDelete) batchDelete.disabled = noneSelected
}

function bindTrashToolbar() {
  if (bindTrashToolbar.bound) return
  bindTrashToolbar.bound = true
  ensureTrashMinimalTopbar()
  const filtersEl = $('#trash-filters')
  if (filtersEl) {
    filtersEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.trash-filter-pill')
      if (!btn || !btn.dataset.trashFilter) return
      resetAllTwoStepConfirms()
      trashFilter = btn.dataset.trashFilter
      filtersEl.querySelectorAll('.trash-filter-pill').forEach((p) => p.classList.toggle('active', p === btn))
      renderTrashVisibleList()
    })
  }
  const selectAll = $('#trash-select-all')
  if (selectAll) {
    selectAll.addEventListener('change', () => {
      const visible = getFilteredTrashItems()
      for (const it of visible) {
        const k = trashItemKey(it)
        if (selectAll.checked) trashSelectedKeys.add(k)
        else trashSelectedKeys.delete(k)
      }
      renderTrashVisibleList()
    })
  }
  const batchRestore = $('#trash-batch-restore')
  if (batchRestore) {
    batchRestore.addEventListener('click', () => onBatchRestoreTrash())
  }
  const batchDelete = $('#trash-batch-delete')
  if (batchDelete) {
    batchDelete.addEventListener('click', () => onBatchHardDeleteTrash())
  }
}

function renderTrashVisibleList() {
  ensureTrashMinimalTopbar()
  const list = $('#trash-list')
  if (!list) return
  const visible = getFilteredTrashItems()
  syncTrashBatchUI()
  const emptyBtn = $('#trash-empty-btn')
  if (emptyBtn) {
    emptyBtn.disabled = visible.length === 0
    if (emptyBtn.disabled && emptyBtn.__twoStepApi) emptyBtn.__twoStepApi.reset()
  }
  list.classList.toggle('is-record-mode', trashFilter !== 'image')
  list.classList.toggle('is-image-mode', trashFilter === 'image')
  list.innerHTML = ''
  if (visible.length === 0) {
    const box = document.createElement('div')
    box.className = 'trash-empty-state'
    const iconBox = document.createElement('div')
    iconBox.className = 'trash-empty-icon'
    iconBox.innerHTML = icon('trash-2')
    const text = document.createElement('div')
    text.className = 'trash-empty-text'
    text.textContent = trashFilter === 'image'
      ? (isEnglish() ? 'No deleted images' : '暂无已删图片')
      : (isEnglish() ? 'No deleted records' : '暂无已删记录')
    box.appendChild(iconBox)
    box.appendChild(text)
    list.appendChild(box)
    return
  }
  for (const item of visible) list.appendChild(buildTrashCard(item))
}

let trashLoadSeq = 0

async function renderTrash() {
  const list = $('#trash-list')
  if (!list) return
  const seq = ++trashLoadSeq
  let data
  try {
    data = await ctx.invoke('listTrashRecords')
  } catch (err) {
    if (seq !== trashLoadSeq) return
    list.innerHTML = ''
    const box = document.createElement('p')
    box.className = 'settings-note'
    box.textContent = t('trash.readFailed', { msg: err.message })
    list.appendChild(box)
    return
  }
  if (seq !== trashLoadSeq) return
  const items = ((data && data.items) || []).map((x) => Object.assign({ kind: 'record' }, x))
  trashCachedItems = items
  const validKeys = new Set(items.map(trashItemKey))
  for (const k of [...trashSelectedKeys]) if (!validKeys.has(k)) trashSelectedKeys.delete(k)

  const recCount = items.filter((x) => x.kind !== 'image').length
  const imgCount = items.filter((x) => x.kind === 'image').length
  const cAll = $('#trash-count-all')
  const cRec = $('#trash-count-record')
  const cImg = $('#trash-count-image')
  if (cAll) cAll.textContent = String(items.length)
  if (cRec) cRec.textContent = String(recCount)
  if (cImg) cImg.textContent = String(imgCount)

  renderTrashVisibleList()
}

function buildTrashCard(item) {
  const isImg = item.kind === 'image'
  const card = document.createElement('div')
  card.className = 'trash-item'
  card.dataset.trashId = String(item.id)
  card.dataset.trashKind = isImg ? 'image' : 'record'

  const check = document.createElement('input')
  check.type = 'checkbox'
  check.className = 'trash-check'
  const key = trashItemKey(item)
  check.checked = trashSelectedKeys.has(key)
  check.addEventListener('change', () => {
    if (check.checked) trashSelectedKeys.add(key)
    else trashSelectedKeys.delete(key)
    syncTrashBatchUI()
  })
  card.appendChild(check)

  if (isImg && item.filename) {
    const thumb = document.createElement('img')
    thumb.className = 'trash-thumb' + (/\.svg$/i.test(item.filename) ? ' is-svg-img' : '')
    thumb.src = imgUrl(item.filename)
    thumb.alt = t('trash.thumbAlt')
    thumb.setAttribute('aria-label', isEnglish() ? 'Click to preview' : '点击查看大图')
    thumb.addEventListener('click', (e) => {
      e.stopPropagation()
      if (thumb.classList.contains('is-broken')) return
      ctx.offlineLbMod.openLightbox(imgUrl(item.filename), thumb)
    })
    thumb.addEventListener('error', () => {
      thumb.classList.add('is-broken')
      thumb.setAttribute('aria-label', isEnglish() ? 'Image unavailable' : '图片无法加载')
    })
    card.appendChild(thumb)
  }

  const main = document.createElement('div')
  main.className = 'trash-item-main'

  const dateEl = document.createElement('div')
  dateEl.className = 'trash-item-date'
  const kindTag = document.createElement('span')
  kindTag.className = 'trash-kind-tag' + (isImg ? ' is-img' : '')
  const tagText = isImg ? t('trash.tagImage') : t('trash.tagRecord')
  kindTag.textContent = tagText
  dateEl.appendChild(kindTag)
  const fullDateLabel = String(item.recordDate || t('trash.noDate'))
  dateEl.appendChild(document.createTextNode(fullDateLabel))

  const recImages = !isImg && Array.isArray(item.images) ? item.images.filter(Boolean) : []
  const hasRecImgs = recImages.length > 0
  const excerptText = isImg
    ? (item.filename || t('trash.excerptImageFallback'))
    : (item.excerpt || (hasRecImgs
      ? (isEnglish() ? `${recImages.length} image${recImages.length > 1 ? 's' : ''}` : `${recImages.length} 张图片`)
      : t('trash.excerptEmptyFallback')))
  const excerptEl = document.createElement('div')
  excerptEl.className = 'trash-item-excerpt'
  excerptEl.textContent = excerptText

  main.appendChild(dateEl)
  main.appendChild(excerptEl)

  if (hasRecImgs) {
    const strip = document.createElement('div')
    strip.className = 'trash-record-thumbs'
    const previewList = recImages.slice(0, 3)
    for (const fn of previewList) {
      const thumb = document.createElement('img')
      thumb.className = 'trash-thumb trash-rec-thumb' + (/\.svg$/i.test(fn) ? ' is-svg-img' : '')
      thumb.src = imgUrl(fn)
      thumb.alt = t('trash.thumbAlt')
      thumb.setAttribute('aria-label', isEnglish() ? 'Click to preview' : '点击查看大图')
      thumb.addEventListener('click', (e) => {
        e.stopPropagation()
        if (thumb.classList.contains('is-broken')) return
        ctx.offlineLbMod.openLightbox(imgUrl(fn), thumb)
      })
      thumb.addEventListener('error', () => {
        thumb.classList.add('is-broken')
        thumb.setAttribute('aria-label', isEnglish() ? 'Image unavailable' : '图片无法加载')
      })
      strip.appendChild(thumb)
    }
    if (recImages.length > 3) {
      const more = document.createElement('span')
      more.className = 'trash-thumb-more'
      more.textContent = `+${recImages.length - 3}`
      strip.appendChild(more)
    }
    main.appendChild(strip)
  }

  const badge = document.createElement('span')
  const days = Number(item.daysLeft) || 0
  badge.className = 'trash-badge' + (days <= 3 ? ' urgent' : '')
  badge.textContent = isEnglish() ? `${days}d left` : `剩 ${days} 天删除`
  const deletedDateText = String(item.deletedAt || '').slice(0, 10)
  if (deletedDateText) {
    badge.setAttribute('aria-label', isEnglish() ? `Deleted on ${deletedDateText}` : `删除于 ${deletedDateText}`)
  }

  const actions = document.createElement('div')
  actions.className = 'trash-item-actions'

  const restoreBtn = document.createElement('button')
  restoreBtn.type = 'button'
  restoreBtn.className = 'trash-btn trash-btn-restore'
  restoreBtn.textContent = isEnglish() ? 'Restore' : '恢复'
  restoreBtn.addEventListener('click', () => onRestoreTrash(item))

  const delBtn = document.createElement('button')
  delBtn.type = 'button'
  delBtn.className = 'trash-btn trash-btn-delete'
  delBtn.textContent = isEnglish() ? 'Delete' : '彻底删除'
  // v1.0：取消漫长长按，统一改原地 3 秒两段轻确认（二次点击即刻执行）
  bindTwoStepConfirm(delBtn, {
    timeout: 3000,
    getIdleLabel: () => (isEnglish() ? 'Delete' : '彻底删除'),
    getArmedLabel: () => (isEnglish() ? 'Confirm delete?' : '确认删除？'),
    onConfirm: () => hardDeleteTrashDirect(item)
  })

  actions.appendChild(restoreBtn)
  actions.appendChild(delBtn)

  card.appendChild(main)
  card.appendChild(badge)
  card.appendChild(actions)
  return card
}

function getSelectedTrashPayload() {
  return trashCachedItems
    .filter((it) => trashSelectedKeys.has(trashItemKey(it)))
    .map((it) => ({ kind: it.kind === 'image' ? 'image' : 'record', id: it.id }))
}

async function onRestoreTrash(item) {
  try {
    if (item.kind === 'image') {
      const res = await ctx.invoke('restoreTrashImage', item.id)
      await renderTrash()
      if (res && res.recordDate === ctx.currentDate) {
        await ctx.cascadeSyncAfterRecordChange({ flashRecordId: res.recordId })
      } else {
        ctx.cascadeInvalidateViews()
      }
      setStatus(t('trash.restoredImage'), 'ok')
      return
    }
    const res = await ctx.invoke('restoreRecord', item.id)
    await renderTrash()
    if (res && res.recordDate === ctx.currentDate) {
      await ctx.cascadeSyncAfterRecordChange({ flashRecordId: item.id })
    } else {
      ctx.cascadeInvalidateViews()
    }
    setStatus(t('trash.restoredRecord'), 'ok')
  } catch (err) {
    setStatus(t('trash.restoreFailed', { msg: err.message }), 'error')
  }
}

async function hardDeleteTrashDirect(item) {
  try {
    if (item.kind === 'image') {
      await ctx.invoke('hardDeleteTrashImage', item.id)
      await renderTrash()
      ctx.cascadeInvalidateViews()
      setStatus(t('trash.hardDeletedImage'), 'ok')
      return
    }
    await ctx.invoke('hardDeleteTrashRecord', item.id)
    ctx.purgeUndoForRecordIds([item.id])
    await renderTrash()
    ctx.cascadeInvalidateViews()
    setStatus(t('trash.hardDeletedRecord'), 'ok')
  } catch (err) {
    setStatus(t('common.deleteFailed', { msg: err.message }), 'error')
  }
}

let isRestoringTrash = false

async function onBatchRestoreTrash() {
  if (isRestoringTrash) return
  const selected = getSelectedTrashPayload()
  if (!selected.length) return
  isRestoringTrash = true
  const btn = $('#trash-batch-restore')
  if (btn) btn.disabled = true
  try {
    const res = await ctx.invoke('batchRestoreTrash', selected)
    trashSelectedKeys.clear()
    await renderTrash()
    invalidateCalMarks()
    if (res && Number(res.restored) > 0) {
      await ctx.cascadeSyncAfterRecordChange()
      ctx.memoryMod.mmInited = false
      if ($('#view-memory') && !$('#view-memory').classList.contains('hidden')) {
        await ctx.memoryMod.enterMemory()
      }
      if ($('#view-history') && !$('#view-history').classList.contains('hidden')) {
        await ctx.loadHistory()
      }
    } else {
      ctx.cascadeInvalidateViews()
    }
    const errs = (res && res.errors) || []
    if (errs.length > 0) {
      setStatus(t('trash.batchRestoredPartial', { n: (res && res.restored) || 0, errCount: errs.length, firstErr: errs[0] }), 'warn')
    } else {
      setStatus(t('trash.batchRestoredAll', { n: (res && res.restored) || 0 }), 'ok')
    }
  } catch (err) {
    setStatus(t('trash.batchRestoreFailed', { msg: err.message }), 'error')
  } finally {
    isRestoringTrash = false
    if (btn) btn.disabled = false
  }
}

let isHardDeletingTrash = false

async function onBatchHardDeleteTrash() {
  if (isHardDeletingTrash) return
  const selected = getSelectedTrashPayload()
  if (!selected.length) return
  const ok = await confirmDialog(t('trash.batchDeleteConfirm', { n: selected.length }))
  if (!ok) return
  isHardDeletingTrash = true
  const btn = $('#trash-batch-delete')
  if (btn) btn.disabled = true
  try {
    const res = await ctx.invoke('batchHardDeleteTrash', selected)
    ctx.purgeUndoForRecordIds(selected.filter((x) => x.kind === 'record').map((x) => x.id))
    trashSelectedKeys.clear()
    await renderTrash()
    ctx.cascadeInvalidateViews()
    setStatus(t('trash.batchDeletedDone', { n: (res && res.removed) || 0 }), 'ok')
  } catch (err) {
    setStatus(t('trash.batchDeleteFailed', { msg: err.message }), 'error')
  } finally {
    isHardDeletingTrash = false
    if (btn) btn.disabled = false
  }
}

async function emptyTrashDirect() {
  const scope = trashFilter === 'image' ? 'image' : 'record'
  try {
    const res = await ctx.invoke('emptyTrash', scope)
    if (scope !== 'image') ctx.purgeUndoForRecordIds(null)
    const prefix = scope === 'image' ? 'image:' : 'record:'
    for (const k of [...trashSelectedKeys]) {
      if (k.startsWith(prefix)) trashSelectedKeys.delete(k)
    }
    await renderTrash()
    ctx.cascadeInvalidateViews()
    setStatus(t('trash.emptiedDone', { n: (res && res.removed) || 0 }), 'ok')
  } catch (err) {
    setStatus(t('trash.emptyFailed', { msg: err.message }), 'error')
  }
}

function syncVaultPathUiState(vcfg = null, opts = {}) {
  const input = $('#vault-path')
  const clearBtn = $('#vault-path-clear')
  const syncBtn = $('#vault-sync-btn')
  const openBtn = $('#vault-open-btn')
  const statusEl = $('#vault-status')
  if (vcfg && input) {
    input.value = vcfg.cleared ? '' : (vcfg.path || '')
  }
  const curVal = input ? input.value.trim() : ''
  const hasPath = curVal.length > 0
  if (clearBtn) clearBtn.classList.toggle('hidden', !hasPath)
  if (syncBtn && !syncBtn.__steadyBusy) syncBtn.disabled = !hasPath
  if (openBtn) openBtn.disabled = !hasPath
  if (statusEl && !opts.keepStatus) {
    if (typeof opts.statusText === 'string') {
      statusEl.textContent = opts.statusText
    } else if (vcfg) {
      statusEl.textContent = !curVal ? '' : (vcfg.exists ? '' : t('settings.vaultPathCheckWarn'))
    }
  }
}

async function onPickVaultFolder() {
  try {
    const cur = $('#vault-path')?.value.trim() || ''
    const picked = await ctx.invoke('pickVaultFolder', cur)
    if (!picked || picked.canceled || !picked.path) return
    const cfg = await ctx.invoke('setVaultConfig', { path: picked.path })
    syncVaultPathUiState(cfg, {
      statusText: cfg.exists ? t('settings.vaultPathSavedOk') : t('settings.vaultPathSavedWarn')
    })
  } catch (err) {
    const statusEl = $('#vault-status')
    if (statusEl) statusEl.textContent = t('common.saveFailed', { msg: err.message })
  }
}

async function onClearVaultPath() {
  try {
    const cfg = await ctx.invoke('setVaultConfig', { path: '' })
    syncVaultPathUiState(cfg, { statusText: t('settings.vaultPathCleared') })
  } catch (err) {
    const statusEl = $('#vault-status')
    if (statusEl) statusEl.textContent = t('common.saveFailed', { msg: err.message })
  }
}

function runSteadyButtonFeedback(btn, { loadingLabel, doneLabel, holdMs = 1500, onRestore } = {}, asyncFn) {
  if (!btn || typeof asyncFn !== 'function') return Promise.resolve(false)
  if (btn.__steadyBusy || btn.disabled) return Promise.resolve(false)
  btn.__steadyBusy = true
  if (btn.__steadyTimer) {
    clearTimeout(btn.__steadyTimer)
    btn.__steadyTimer = 0
  }
  const origHtml = btn.innerHTML
  const prevMinWidth = btn.style.minWidth || ''
  const w = Math.ceil(btn.getBoundingClientRect().width)
  if (w > 0) btn.style.minWidth = `${w}px`
  btn.disabled = true
  btn.classList.remove('is-steady-done')
  btn.classList.add('is-steady-busy')
  btn.innerHTML = `${STEADY_SPINNER_SVG}<span>${escapeHtml(loadingLabel || '')}</span>`

  const finishRestore = () => {
    btn.classList.remove('is-steady-busy', 'is-steady-done')
    btn.innerHTML = origHtml
    btn.style.minWidth = prevMinWidth
    btn.disabled = false
    btn.__steadyBusy = false
    btn.__steadyTimer = 0
    if (typeof onRestore === 'function') onRestore()
  }

  return Promise.resolve()
    .then(() => asyncFn())
    .then((okResult) => {
      if (okResult === false) {
        finishRestore()
        return false
      }
      if (doneLabel) {
        btn.classList.remove('is-steady-busy')
        btn.classList.add('is-steady-done')
        btn.innerHTML = `${STEADY_CHECK_SVG}<span>${escapeHtml(doneLabel)}</span>`
        btn.__steadyTimer = setTimeout(finishRestore, holdMs)
      } else {
        finishRestore()
      }
      return okResult
    })
    .catch((err) => {
      finishRestore()
      throw err
    })
}

async function onVaultSyncNow() {
  const btn = $('#vault-sync-btn')
  const curPath = $('#vault-path')?.value.trim() || ''
  if (!curPath) {
    syncVaultPathUiState(null, { statusText: t('settings.vaultPathCleared') })
    return false
  }
  return runSteadyButtonFeedback(
    btn,
    {
      loadingLabel: t('settings.vaultSyncingBtn'),
      doneLabel: t('settings.vaultSyncedBtn'),
      holdMs: 1500,
      onRestore: () => syncVaultPathUiState(null, { keepStatus: true })
    },
    async () => {
      const status = $('#vault-status')
      try {
        await ctx.invoke('setVaultConfig', { path: curPath })
        if (status) status.textContent = t('nav.syncing')
        const r = await ctx.invoke('syncVaultNow')
        if (status) {
          status.textContent = t('nav.syncDone', {
            daily: r.daily,
            period: r.period,
            backbone: r.backbone ?? 0,
            cards: r.cards,
            att: `+${r.copied}`,
            stats: t('nav.syncStats', { created: r.created, updated: r.updated, skipped: r.skipped }),
            removed: r.removed ? t('nav.syncRemoved', { n: r.removed }) : '',
            err: r.errors && r.errors.length ? t('nav.syncErr', { n: r.errors.length, first: r.errors[0] }) : ''
          })
        }
        return true
      } catch (err) {
        if (status) status.textContent = t('nav.syncFailed', { msg: err.message })
        return false
      }
    }
  )
}

async function onBackupExport() {
  const btn = $('#backup-export')
  return runSteadyButtonFeedback(
    btn,
    {
      loadingLabel: t('settings.backupExportingBtn'),
      doneLabel: t('settings.backupExportedBtn'),
      holdMs: 1500
    },
    async () => {
      setStatus(t('settings.backupExporting'), 'loading')
      try {
        const res = await ctx.invoke('backupExport')
        if (res.canceled) {
          hideStatusPill()
          return false
        }
        $('#backup-status').textContent = t('settings.backupExportedNote', { path: res.saved })
        setStatus(t('settings.backupExportedStatus'), 'ok')
        return true
      } catch (err) {
        $('#backup-status').textContent = t('settings.backupExportFailed', { msg: err.message })
        setStatus(t('common.exportFailed', { msg: err.message }), 'error')
        return false
      }
    }
  )
}

let isImportingBackup = false

async function onBackupImport() {
  if (isImportingBackup) return
  isImportingBackup = true
  const btn = $('#backup-import')
  if (btn) btn.disabled = true
  setStatus(t('settings.backupImportBtn'), 'loading')
  try {
    const res = await ctx.invoke('backupImport')
    if (res.canceled) {
      hideStatusPill()
      return
    }
    location.reload()
  } catch (err) {
    setStatus(t('common.importFailed', { msg: err.message }), 'error')
  } finally {
    isImportingBackup = false
    if (btn) btn.disabled = false
  }
}

  const api = {
    abortShortcutRecording,
    bindMemorySection,
    bindTrashToolbar,
    canQuickCloseSettingsModal,
    cleanupSettingsModalClose,
    closeAIModelDropdown,
    emptyTrashDirect,
    loadQuickDirectCategoryOptions,
    get memoryCurrentCard() { return memoryCurrentCard },
    set memoryCurrentCard(v) { memoryCurrentCard = v },
    get memoryEditOrigin() { return memoryEditOrigin },
    set memoryEditOrigin(v) { memoryEditOrigin = v },
    get memoryViewMode() { return memoryViewMode },
    set memoryViewMode(v) { memoryViewMode = v },
    onBackupExport,
    onBackupImport,
    onClearVaultPath,
    onPickVaultFolder,
    onProviderSelectChange,
    onRefreshMobileQR,
    onSaveSettings,
    onVaultSyncNow,
    openMemoryDetail,
    openMemoryEdit,
    openSettingsModal,
    refreshAIModelPanelLocale,
    refreshDinoToggleLocale,
    refreshMemoryHeaderLocale,
    refreshMobileQR,
    refreshPasswordSection,
    refreshSettingsHeaderLocale,
    refreshShortcutCheatsheetLocale,
    renderMemoryList,
    renderProviderSelectOptions,
    renderQuickShortcutStatus,
    renderTrash,
    renderTrashVisibleList,
    renderVaultMobileCard,
    startQuickShortcutRecord,
    startShortcutRecord,
    syncFooterForPanel,
    syncVaultPathUiState,
    updateQuickConflictWarning,
    updateShortcutWarning
  }
  registerActions({
    abortShortcutRecording: api.abortShortcutRecording,
    bindMemorySection: api.bindMemorySection,
    bindTrashToolbar: api.bindTrashToolbar,
    canQuickCloseSettingsModal: api.canQuickCloseSettingsModal,
    cleanupSettingsModalClose: api.cleanupSettingsModalClose,
    closeAIModelDropdown: api.closeAIModelDropdown,
    emptyTrashDirect: api.emptyTrashDirect,
    loadQuickDirectCategoryOptions: api.loadQuickDirectCategoryOptions,
    onBackupExport: api.onBackupExport,
    onBackupImport: api.onBackupImport,
    onClearVaultPath: api.onClearVaultPath,
    onPickVaultFolder: api.onPickVaultFolder,
    onProviderSelectChange: api.onProviderSelectChange,
    onRefreshMobileQR: api.onRefreshMobileQR,
    onSaveSettings: api.onSaveSettings,
    onVaultSyncNow: api.onVaultSyncNow,
    openMemoryDetail: api.openMemoryDetail,
    openMemoryEdit: api.openMemoryEdit,
    openSettingsModal: api.openSettingsModal,
    refreshAIModelPanelLocale: api.refreshAIModelPanelLocale,
    refreshDinoToggleLocale: api.refreshDinoToggleLocale,
    refreshMemoryHeaderLocale: api.refreshMemoryHeaderLocale,
    refreshMobileQR: api.refreshMobileQR,
    refreshPasswordSection: api.refreshPasswordSection,
    refreshSettingsHeaderLocale: api.refreshSettingsHeaderLocale,
    refreshShortcutCheatsheetLocale: api.refreshShortcutCheatsheetLocale,
    renderMemoryList: api.renderMemoryList,
    renderProviderSelectOptions: api.renderProviderSelectOptions,
    renderQuickShortcutStatus: api.renderQuickShortcutStatus,
    renderTrash: api.renderTrash,
    renderTrashVisibleList: api.renderTrashVisibleList,
    renderVaultMobileCard: api.renderVaultMobileCard,
    startQuickShortcutRecord: api.startQuickShortcutRecord,
    startShortcutRecord: api.startShortcutRecord,
    syncFooterForPanel: api.syncFooterForPanel,
    syncVaultPathUiState: api.syncVaultPathUiState,
    updateQuickConflictWarning: api.updateQuickConflictWarning,
    updateShortcutWarning: api.updateShortcutWarning
  })
  return api
}
