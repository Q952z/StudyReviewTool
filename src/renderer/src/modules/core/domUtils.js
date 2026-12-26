// ============================================================================
// src/renderer/src/modules/core/domUtils.js
// 渲染层基础 DOM/文本工具、主题切换、错误钩子、IME 冷却、两段轻确认与 HUD/Toast 提示
// ============================================================================
import { t, isEnglish } from '../../i18n.js'
import { showConfirmDialog } from '../../ui.js'
import { icon } from '../../icons.js'
import { callAction } from './state.js'

const $ = (sel) => document.querySelector(sel)

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function disableSpellcheckOnElement(el) {
  if (!el || typeof el !== 'object') return
  try {
    el.spellcheck = false
    if (typeof el.setAttribute === 'function') {
      el.setAttribute('spellcheck', 'false')
      el.setAttribute('autocorrect', 'off')
      el.setAttribute('autocapitalize', 'off')
    }
  } catch {}
}

function disableAllSpellcheck(root = document) {
  if (!root) return
  if (document.body) disableSpellcheckOnElement(document.body)
  if (typeof root.querySelectorAll === 'function') {
    for (const el of root.querySelectorAll('textarea, input, [contenteditable]')) {
      disableSpellcheckOnElement(el)
    }
  }
}

if (typeof document !== 'undefined') {
  const _origCreateElement = document.createElement.bind(document)
  document.createElement = function (tagName, options) {
    const el = _origCreateElement(tagName, options)
    const lower = String(tagName || '').toLowerCase()
    if (lower === 'textarea' || lower === 'input') {
      disableSpellcheckOnElement(el)
    }
    return el
  }
  document.addEventListener('focusin', (e) => {
    const t = e && e.target
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)) {
      disableSpellcheckOnElement(t)
    }
  }, true)
}

const themeMQ = window.matchMedia('(prefers-color-scheme: dark)')

function resolveThemePref(pref) {
  if (pref === 'system') return themeMQ.matches ? 'dark' : 'light'
  return pref === 'dark' ? 'dark' : 'light'
}

function renderThemeSeg(pref) {
  const seg = document.querySelector('#theme-seg')
  if (!seg) return
  seg.querySelectorAll('.seg-btn').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.themePref === pref))
  })
}

let rtErrorCount = 0

let rtBannerTimer = null

function reportRuntimeError(message, detail) {
  rtErrorCount += 1
  try {
    console.error('[学习复盘工具][运行时错误 #' + rtErrorCount + ']', message, detail || '')
  } catch { /* 忽略：连 console 都不可用时也要往下走 */ }
  if (rtErrorCount > 20) return // 雪崩保护：不再无限刷条
  try {
    let box = document.getElementById('rt-error-banner')
    if (!box) {
      box = document.createElement('div')
      box.id = 'rt-error-banner'
      box.className = 'rt-error-banner'
      box.title = t('common.closeErrTip')
      box.addEventListener('click', () => box.remove())
      document.body.appendChild(box)
    }
    const row = document.createElement('div')
    row.className = 'rt-error-row'
    row.textContent = '# ' + String(message || t('common.unknownError'))
    box.appendChild(row)
    while (box.childElementCount > 3) box.removeChild(box.firstElementChild)
    box.classList.add('show')
    clearTimeout(rtBannerTimer)
    rtBannerTimer = setTimeout(() => box.classList.remove('show'), 12000)
  } catch { /* 提示条失败不能反过来影响主流程 */ }
}

function installRuntimeErrorHooks() {
  if (typeof window === 'undefined' || window.__rtHooked) return
  window.__rtHooked = true
  window.addEventListener('error', (e) => {
    const msg = (e && (e.message || (e.error && e.error.message))) || t('common.scriptError')
    const where = e && e.filename ? ' @ ' + e.filename + ':' + (e.lineno || 0) : ''
    reportRuntimeError(msg + where, (e && e.error && e.error.stack) || '')
  })
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason
    if (typeof Event !== 'undefined' && r instanceof Event) {
      try {
        console.warn('[学习复盘工具][非标准拒绝·仅记录] Event:' + (r.type || '?'), r.target || '')
      } catch { /* 忽略 */ }
      return
    }
    reportRuntimeError(t('common.unhandledRejection', { msg: (r && (r.message || r)) || t('common.unknownError') }), (r && r.stack) || '')
  })
}

installRuntimeErrorHooks()

let statusTimer = null

let lastCompositionEndAt = 0

if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('compositionend', () => {
    lastCompositionEndAt = performance.now()
  })
}

function isImeCooling(e) {
  if (!e) return false
  return Boolean(
    e.isComposing ||
      e.keyCode === 229 ||
      (lastCompositionEndAt > 0 && performance.now() - lastCompositionEndAt < 450)
  )
}

function inferTipType(text) {
  const s = String(text || '')
  if (/^❌|失败|错误|出错|无法|\b(failed|error|unable)\b/i.test(s)) return 'error'
  if (/^⚠|^注意|警告|\b(warn|warning)\b/i.test(s)) return 'warn'
  if (/^✅|成功|已保存|已删除|已更新|已添加|已复制|已导入|已清空|已合并|已修改|\b(saved|deleted|updated|added|copied|imported|cleared|merged|success|restored)\b/i.test(s)) return 'success'
  return 'info'
}

function normalizeTipOpts(opts) {
  if (typeof opts === 'number') return { duration: opts }
  if (typeof opts === 'string') {
    const s = opts.trim().toLowerCase()
    if (s === 'err' || s === 'error') return { type: 'error' }
    if (s === 'warn' || s === 'warning') return { type: 'warn' }
    if (s === 'ok' || s === 'success') return { type: 'success' }
    if (s === 'info') return { type: 'info' }
    return {}
  }
  return opts || {}
}

function showHud(text, opts) {
  const o = normalizeTipOpts(opts)
  const duration = o.duration == null ? 2200 : o.duration
  let el = $('#app-hud')
  if (!el) {
    el = document.createElement('div')
    el.id = 'app-hud'
    el.className = 'app-hud'
    document.body.appendChild(el)
  }
  el.dataset.type = o.type || inferTipType(text)
  el.textContent = text
  el.classList.remove('show')
  void el.offsetWidth            // 强制重排：连续触发也能重放动画
  el.classList.add('show')
  clearTimeout(showHud._timer)
  showHud._timer = setTimeout(() => el.classList.remove('show'), duration)
}

function showToast(text, opts) {
  const o = normalizeTipOpts(opts)
  const duration = o.duration == null ? 2400 : o.duration
  let toast = $('#app-toast')
  if (!toast) {
    toast = document.createElement('div')
    toast.id = 'app-toast'
    toast.className = 'app-toast'
    document.body.appendChild(toast)
  }
  toast.dataset.type = o.type || inferTipType(text)
  toast.textContent = text
  // 先移除再添加，保证连续点击时动画能重新触发
  toast.classList.remove('show')
  void toast.offsetWidth
  toast.classList.add('show')
  clearTimeout(showToast._timer)
  showToast._timer = setTimeout(() => toast.classList.remove('show'), duration)
}

function applyTheme(pref, accent, save = true) {
  const p = ['light', 'dark', 'system'].includes(pref) ? pref : 'light'
  const t = resolveThemePref(p)
  const a = ['purple', 'blue', 'orange'].includes(accent) ? accent : 'purple'
  document.body.dataset.themePref = p
  document.body.dataset.theme = t
  document.body.dataset.accent = a
  // v1.0：同步移动端 PWA 状态栏 theme-color 至当前主色计算值
  const metaTheme = document.querySelector('meta[name="theme-color"]')
  if (metaTheme) {
    const computedPrimary = getComputedStyle(document.body).getPropertyValue('--primary').trim()
    if (computedPrimary) metaTheme.setAttribute('content', computedPrimary)
  }
  if (save) {
    Promise.resolve(callAction('invoke', 'setSetting', 'theme', p)).catch(() => {})
    Promise.resolve(callAction('invoke', 'setSetting', 'accent', a)).catch(() => {})
    Promise.resolve(callAction('invoke', 'applyTheme', p)).catch(() => {})
  }
  // v76.97：Canvas 是位图，不吃 CSS 变量 —— 不重绘就永远停在上一个主题的配色里
  redrawThemeCanvases()
}

function redrawThemeCanvases() {
  callAction('redrawThemeCanvases')
}

function updateAccentSwatches(accent) {
  document.querySelectorAll('.accent-swatch').forEach((sw) => {
    const on = sw.dataset.accent === accent
    sw.classList.toggle('on', on)
    sw.setAttribute('aria-checked', String(on))
  })
}

const activeTwoStepConfirmers = new Set()

function resetAllTwoStepConfirms(exceptApi = null) {
  for (const api of [...activeTwoStepConfirmers]) {
    if (api !== exceptApi) api.reset()
  }
}

function bindTwoStepConfirm(btnEl, opts = {}) {
  if (!btnEl) return null
  if (btnEl.__twoStepApi) return btnEl.__twoStepApi
  const timeout = Number(opts.timeout) || 3000
  const getIdleLabel = typeof opts.getIdleLabel === 'function' ? opts.getIdleLabel : null
  const getIdleHTML = typeof opts.getIdleHTML === 'function' ? opts.getIdleHTML : null
  const getArmedLabel =
    typeof opts.getArmedLabel === 'function'
      ? opts.getArmedLabel
      : () => (isEnglish() ? 'Confirm?' : '确认操作？')
  const onConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : () => undefined
  const initialText = String(btnEl.textContent || '').trim()
  const initialHTML = btnEl.innerHTML
  let armed = false
  let busy = false
  let timer = 0

  const renderIdle = () => {
    if (getIdleHTML) btnEl.innerHTML = String(getIdleHTML())
    else if (getIdleLabel) btnEl.textContent = String(getIdleLabel())
    else if (initialHTML && /<svg/i.test(initialHTML)) btnEl.innerHTML = initialHTML
    else btnEl.textContent = initialText
  }

  const detach = () => {
    window.removeEventListener('blur', onResetEvent)
    document.removeEventListener('visibilitychange', onVisChange)
    document.removeEventListener('pointerdown', onOutsidePointer, true)
  }

  const reset = () => {
    if (timer) { clearTimeout(timer); timer = 0 }
    detach()
    activeTwoStepConfirmers.delete(api)
    if (!armed) return
    armed = false
    btnEl.classList.remove('is-confirm-armed')
    btnEl.removeAttribute('data-confirm-armed')
    renderIdle()
  }

  const onResetEvent = () => reset()
  const onVisChange = () => { if (document.hidden) reset() }
  const onOutsidePointer = (ev) => {
    if (!btnEl.contains(ev.target)) reset()
  }

  btnEl.classList.add('two-step-confirm')
  renderIdle()

  btnEl.addEventListener('click', async (e) => {
    e.stopPropagation()
    if (btnEl.disabled || busy) return
    if (!armed) {
      resetAllTwoStepConfirms(api)
      armed = true
      btnEl.classList.add('is-confirm-armed')
      btnEl.setAttribute('data-confirm-armed', '1')
      btnEl.textContent = String(getArmedLabel())
      activeTwoStepConfirmers.add(api)
      window.addEventListener('blur', onResetEvent)
      document.addEventListener('visibilitychange', onVisChange)
      document.addEventListener('pointerdown', onOutsidePointer, true)
      timer = setTimeout(reset, timeout)
      return
    }
    reset()
    busy = true
    try {
      await onConfirm()
    } finally {
      busy = false
      renderIdle()
    }
  })

  const api = { reset, syncIdle: () => { if (!armed) renderIdle() }, isArmed: () => armed }
  btnEl.__twoStepApi = api
  return api
}

function confirmDialog(text, opts = {}) {
  return showConfirmDialog({
    title: opts.title || t('dialog.confirmTitle'),
    message: String(text || ''),
    confirmText: opts.confirmText || t('common.delete'),
    cancelText: opts.cancelText || t('common.cancel'),
    isDanger: opts.isDanger !== false
  })
}

function show(sel) {
  $(sel).classList.remove('hidden')
}

function hide(sel) {
  $(sel).classList.add('hidden')
}

let statusHideRemainingMs = 0

let statusHideStartedAt = 0

let statusPillHovered = false

let statusPillBound = false

function hideStatusPill() {
  if (statusTimer) {
    clearTimeout(statusTimer)
    statusTimer = null
  }
  statusHideRemainingMs = 0
  statusHideStartedAt = 0
  const el = $('#ai-status')
  if (el) {
    el.textContent = ''
    el.className = 'status'
  }
  const pill = $('#status-pill')
  if (pill) {
    pill.querySelectorAll('.status-pill-action').forEach((n) => n.remove())
    pill.className = 'status-pill hidden'
  }
}

function scheduleStatusAutoHide(delayMs) {
  if (statusTimer) {
    clearTimeout(statusTimer)
    statusTimer = null
  }
  statusHideRemainingMs = delayMs
  if (!(delayMs > 0) || statusPillHovered) return
  statusHideStartedAt = Date.now()
  statusTimer = setTimeout(() => {
    hideStatusPill()
  }, delayMs)
}

function ensureStatusPillBound() {
  if (statusPillBound) return
  const pill = $('#status-pill')
  if (!pill) return
  statusPillBound = true
  pill.addEventListener('mouseenter', () => {
    statusPillHovered = true
    if (statusTimer && statusHideRemainingMs > 0) {
      clearTimeout(statusTimer)
      statusTimer = null
      const elapsed = Date.now() - statusHideStartedAt
      statusHideRemainingMs = Math.max(800, statusHideRemainingMs - elapsed)
    }
  })
  pill.addEventListener('mouseleave', () => {
    statusPillHovered = false
    if (statusHideRemainingMs > 0 && !pill.classList.contains('hidden')) {
      scheduleStatusAutoHide(statusHideRemainingMs)
    }
  })
  const closeBtn = $('#status-pill-close')
  if (closeBtn) {
    closeBtn.addEventListener('click', () => hideStatusPill())
  }
}

function setStatus(text, type = '', iconName = '') {
  const msg = String(text || '').trim()
  const el = $('#ai-status')
  if (el) {
    el.textContent = msg
    // iconName 可选：在消息文本前插入 Lucide 图标（正文仍走 textContent，防注入）
    if (iconName && msg) el.insertAdjacentHTML('afterbegin', icon(iconName) + ' ')
    el.className = `status ${type}`.trim()
  }

  if (statusTimer) {
    clearTimeout(statusTimer)
    statusTimer = null
  }
  statusHideRemainingMs = 0
  statusHideStartedAt = 0

  ensureStatusPillBound()
  const pill = $('#status-pill')
  const iconEl = $('#status-pill-icon')
  const textEl = $('#status-pill-text')
  if (!pill || !textEl) return
  pill.querySelectorAll('.status-pill-action').forEach((n) => n.remove())

  if (!msg) {
    pill.className = 'status-pill hidden'
    if (iconEl) iconEl.innerHTML = ''
    textEl.textContent = ''
    return
  }

  if (iconEl) {
    if (iconName) {
      iconEl.innerHTML = icon(iconName)
    } else if (type === 'ok') {
      iconEl.innerHTML = msg.startsWith('✅') ? '' : icon('check')
    } else if (type === 'loading') {
      iconEl.textContent = '⏳'
    } else if (type === 'warn') {
      iconEl.textContent = msg.startsWith('⚠') ? '' : '⚠'
    } else if (type === 'error') {
      iconEl.innerHTML = msg.startsWith('❌') || msg.startsWith('⚠') ? '' : icon('x')
    } else {
      iconEl.textContent = ''
    }
  }
  textEl.textContent = msg
  pill.className = `status-pill ${type}`.trim()

  if (type !== 'loading' && type !== 'error') {
    scheduleStatusAutoHide(2000)
  }
}

export {
  $,
  showHud,
  setStatus,
  hide,
  show,
  applyTheme,
  isImeCooling,
  escapeHtml,
  confirmDialog,
  bindTwoStepConfirm,
  showToast,
  reportRuntimeError,
  renderThemeSeg,
  themeMQ,
  updateAccentSwatches,
  resetAllTwoStepConfirms,
  hideStatusPill,
  scheduleStatusAutoHide,
  disableAllSpellcheck,
  resolveThemePref,
  installRuntimeErrorHooks
}
