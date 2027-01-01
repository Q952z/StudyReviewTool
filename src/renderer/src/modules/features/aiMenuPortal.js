// ============================================================================
// src/renderer/src/modules/features/aiMenuPortal.js
// 全站 4 处 AI 按钮统一 Portal 下拉菜单控制器与 API Key 状态缓存
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { isHttpMode } from '../../api.js'
import { isEnglish } from '../../i18n.js'
import { icon } from '../../icons.js'
import { closeAllDropdowns, closeDatePicker, notifyFloatingOpen } from '../../ui.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'
import {
  $,
  hideStatusPill,
  scheduleStatusAutoHide,
  setStatus
} from '../core/domUtils.js'

export function createAiMenuPortalModule(ctx) {
  void appState; void callAction; void bus

const aiMenuRegistry = new Map()

let activeAiMenu = null

let aiMenuGlobalsBound = false

const aiProviderKeyState = {
  loaded: false,
  hasKey: true,
  providerId: 'deepseek',
  providerName: 'DeepSeek'
}

function applyAiProviderKeyList(list) {
  if (!Array.isArray(list) || list.length === 0) return false
  const sel = list.find((p) => p && p.selected) || list.find((p) => p && p.id === 'deepseek') || list[0]
  if (!sel) return false
  aiProviderKeyState.loaded = true
  aiProviderKeyState.hasKey = Boolean(sel.hasKey)
  aiProviderKeyState.providerId = sel.id || 'deepseek'
  aiProviderKeyState.providerName = sel.name || 'DeepSeek'
  syncAllAiMenuKeyBadges()
  return true
}

async function refreshAiProviderKeyState(force = false) {
  if (isHttpMode) return aiProviderKeyState
  if (aiProviderKeyState.loaded && !force) return aiProviderKeyState
  try {
    const list = await ctx.invoke('listAIProviders')
    applyAiProviderKeyList(list)
  } catch {
    /* 沙盒/离线未注入 ai:listProviders 时保守保持默认态，不阻断既有流程 */
  }
  return aiProviderKeyState
}

function syncAiMenuKeyBadgeForBtn(btn) {
  if (!btn || !btn.isConnected) return
  let badge = btn.querySelector('.ai-key-badge')
  const showBadge = Boolean(aiProviderKeyState.loaded && !aiProviderKeyState.hasKey)
  if (!showBadge) {
    if (badge) badge.remove()
    return
  }
  if (!badge) {
    badge = document.createElement('span')
    badge.className = 'ai-key-badge'
    btn.appendChild(badge)
  }
  badge.textContent = isEnglish() ? 'No Key' : '未配 Key'
}

function syncAllAiMenuKeyBadges() {
  for (const entry of aiMenuRegistry.values()) {
    if (entry && entry.deepseekBtn) syncAiMenuKeyBadgeForBtn(entry.deepseekBtn)
  }
}

function attachStatusPillAction(label, onClick, durationMs = 5500) {
  const pill = $('#status-pill')
  if (!pill) return
  pill.querySelectorAll('.status-pill-action').forEach((n) => n.remove())
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'status-pill-action'
  btn.textContent = label
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    hideStatusPill()
    if (typeof onClick === 'function') onClick()
  })
  const closeBtn = $('#status-pill-close')
  if (closeBtn && closeBtn.parentNode === pill) pill.insertBefore(btn, closeBtn)
  else pill.appendChild(btn)
  if (durationMs > 0) scheduleStatusAutoHide(durationMs)
}

async function openSettingsModalToTab(tabName) {
  await ctx.openSettingsModal()
  const targetTab = document.querySelector(`.settings-tab[data-tab="${tabName}"]`)
  if (targetTab) targetTab.click()
}

async function ensureActiveAiKeyReady() {
  if (isHttpMode) return true
  if (!aiProviderKeyState.loaded) await refreshAiProviderKeyState(true)
  if (!aiProviderKeyState.loaded || aiProviderKeyState.hasKey) return true
  const name = aiProviderKeyState.providerName || 'DeepSeek'
  const msg = isEnglish()
    ? `${name} API Key is not configured yet. Please add it in Settings → Models first.`
    : `尚未配置 ${name} API Key，请先到「设置 → AI 模型」填入密钥后再使用`
  setStatus(msg, 'warn', 'triangle-alert')
  attachStatusPillAction(
    isEnglish() ? 'Open Settings' : '前往设置',
    () => { void openSettingsModalToTab('model') },
    6000
  )
  return false
}

function getAiMenuDefaultLabel(kind) {
  if (kind === 'suggest') return isEnglish() ? 'AI Suggest' : 'AI 建议'
  return isEnglish() ? 'AI Summary' : 'AI 总结'
}

function isComposerAiMenuOpen() {
  return Boolean(activeAiMenu && activeAiMenu.scope === 'composer')
}

function closeActiveAiMenu(opts = null) {
  if (!activeAiMenu) return
  const cur = activeAiMenu
  activeAiMenu = null
  if (cur.panel) {
    cur.panel.classList.remove('is-open')
    cur.panel.style.visibility = ''
  }
  if (cur.wrap) cur.wrap.classList.remove('is-open')
  if (cur._hostRecord) {
    cur._hostRecord.classList.remove('has-ai-menu')
    cur._hostRecord = null
  }
  if (cur.trigger) {
    cur.trigger.setAttribute('aria-expanded', 'false')
    if (opts && opts.restoreFocus && cur.trigger.isConnected && !cur.trigger.disabled) {
      cur.trigger.focus()
    }
  }
  if (cur.scope === 'composer') ctx.syncInputEditingClass()
}

function ensureAiMenuGlobals() {
  if (aiMenuGlobalsBound) return
  aiMenuGlobalsBound = true
  document.addEventListener('mousedown', (e) => {
    if (!activeAiMenu) return
    const target = e.target
    if (target && (activeAiMenu.panel.contains(target) || activeAiMenu.trigger.contains(target))) return
    closeActiveAiMenu()
  }, true)
  window.addEventListener('keydown', (e) => {
    if (!activeAiMenu || e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    closeActiveAiMenu({ restoreFocus: true })
  }, true)
  window.addEventListener('resize', () => {
    if (activeAiMenu) closeActiveAiMenu()
  })
  window.addEventListener('ui:floating-open', (e) => {
    const src = String((e && e.detail && e.detail.source) || '')
    if (src !== 'ai-menu' && activeAiMenu) closeActiveAiMenu()
  })
  document.addEventListener('scroll', (e) => {
    if (!activeAiMenu) return
    const target = e.target
    if (target && activeAiMenu.panel && activeAiMenu.panel.contains(target)) return
    closeActiveAiMenu()
  }, { capture: true, passive: true })
}

function pruneDetachedAiMenus() {
  for (const [scope, entry] of aiMenuRegistry.entries()) {
    if (!entry.wrap || !entry.wrap.isConnected) {
      if (activeAiMenu === entry) closeActiveAiMenu()
      if (entry.panel && entry.panel.parentNode) entry.panel.remove()
      aiMenuRegistry.delete(scope)
    }
  }
}

function cleanupAiMenusByScopePrefix(prefix) {
  for (const [scope, entry] of aiMenuRegistry.entries()) {
    if (scope === prefix || scope.startsWith(prefix)) {
      if (activeAiMenu === entry) closeActiveAiMenu()
      if (entry.panel && entry.panel.parentNode) entry.panel.remove()
      aiMenuRegistry.delete(scope)
    }
  }
}

function positionAiMenuPanel(entry) {
  const { trigger, panel, align } = entry
  if (!trigger || !panel || !trigger.isConnected) return false
  const tr = trigger.getBoundingClientRect()
  if (!tr || (tr.width === 0 && tr.height === 0)) {
    panel.classList.remove('is-open')
    panel.style.visibility = ''
    return false
  }
  panel.style.visibility = 'hidden'
  panel.style.left = '-9999px'
  panel.style.top = '-9999px'
  panel.classList.add('is-open')
  const pw = panel.offsetWidth || 136
  const ph = panel.offsetHeight || 84
  const vw = window.innerWidth || document.documentElement.clientWidth || 1280
  const vh = window.innerHeight || document.documentElement.clientHeight || 800
  const margin = 8
  const gap = 6
  let top = tr.bottom + gap
  if (top + ph > vh - margin && tr.top - gap - ph >= margin) {
    top = tr.top - gap - ph
  }
  top = Math.max(margin, Math.min(top, vh - ph - margin))
  let left = align === 'right' ? tr.right - pw : tr.left
  left = Math.max(margin, Math.min(left, vw - pw - margin))
  panel.style.left = `${Math.round(left)}px`
  panel.style.top = `${Math.round(top)}px`
  panel.style.visibility = ''
  return true
}

function openAiMenu(entry) {
  if (!entry || !entry.trigger || entry.trigger.disabled) return
  pruneDetachedAiMenus()
  if (activeAiMenu === entry) {
    closeActiveAiMenu()
    return
  }
  closeActiveAiMenu()
  if (typeof ctx.closeCatPopover === 'function') ctx.closeCatPopover()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  if (typeof closeAllDropdowns === 'function') closeAllDropdowns()
  if (typeof closeDatePicker === 'function') closeDatePicker()
  notifyFloatingOpen('ai-menu')
  syncAiMenuKeyBadgeForBtn(entry.deepseekBtn)
  // v1.0：先锁死输入卡展开态，再量锚点定位，杜绝 180ms 收缩竞态与空矩形飞移 (0, 0)
  activeAiMenu = entry
  entry.wrap.classList.add('is-open')
  const hostRecord = entry.wrap && entry.wrap.closest ? entry.wrap.closest('.record-item') : null
  if (hostRecord) {
    entry._hostRecord = hostRecord
    hostRecord.classList.add('has-ai-menu')
  }
  entry.trigger.setAttribute('aria-expanded', 'true')
  if (entry.scope === 'composer') ctx.syncInputEditingClass()
  if (!positionAiMenuPanel(entry)) {
    closeActiveAiMenu()
  }
}

function wrapAiMenuPair({ scope, kind = 'summary', variant = 'composer', align = 'left', claudeBtn, deepseekBtn, container = null, insertBefore = null }) {
  if (!claudeBtn || !deepseekBtn) return null
  ensureAiMenuGlobals()
  const existing = aiMenuRegistry.get(scope)
  if (existing) {
    if (activeAiMenu === existing) closeActiveAiMenu()
    if (existing.panel && existing.panel.parentNode) existing.panel.remove()
    aiMenuRegistry.delete(scope)
  }

  const wrap = document.createElement('div')
  wrap.className = `ai-menu-wrap ai-menu-wrap--${variant}`
  wrap.dataset.aiScope = scope

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = variant === 'record' ? 'record-regen-btn ai-menu-trigger' : 'btn-ghost ai-menu-trigger'
  trigger.dataset.aiScope = scope
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('aria-expanded', 'false')
  const labelSpan = document.createElement('span')
  labelSpan.className = 'ai-menu-trigger-label'
  labelSpan.textContent = getAiMenuDefaultLabel(kind)
  const caretSpan = document.createElement('span')
  caretSpan.className = 'ai-menu-caret'
  caretSpan.setAttribute('aria-hidden', 'true')
  caretSpan.innerHTML = icon('chevron-down')
  trigger.append(labelSpan, caretSpan)
  wrap.appendChild(trigger)

  const host = container || claudeBtn.parentNode
  const ref = insertBefore || (claudeBtn.parentNode === host ? claudeBtn : null)
  if (host) {
    if (ref && ref.parentNode === host) host.insertBefore(wrap, ref)
    else host.appendChild(wrap)
  }

  const panel = document.createElement('div')
  panel.className = `ai-menu-panel ai-menu-panel--${variant}`
  panel.setAttribute('role', 'menu')
  panel.dataset.aiScope = scope
  claudeBtn.classList.add('ai-menu-item')
  deepseekBtn.classList.add('ai-menu-item')
  claudeBtn.setAttribute('role', 'menuitem')
  deepseekBtn.setAttribute('role', 'menuitem')
  panel.append(claudeBtn, deepseekBtn)
  document.body.appendChild(panel)

  const entry = { scope, kind, variant, align, wrap, trigger, labelSpan, panel, claudeBtn, deepseekBtn, busy: false, disabled: false }
  aiMenuRegistry.set(scope, entry)

  if (variant === 'composer') {
    trigger.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    panel.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
  }
  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.detail > 0 && variant !== 'composer') trigger.blur()
    openAiMenu(entry)
  })
  panel.addEventListener('click', (e) => {
    const itemBtn = e.target && e.target.closest ? e.target.closest('button') : null
    if (!itemBtn || itemBtn.disabled) return
    closeActiveAiMenu()
  }, true)

  syncAiMenuKeyBadgeForBtn(deepseekBtn)
  return entry
}

function setAiMenuBusy(scope, busy, busyLabel = '') {
  const entry = aiMenuRegistry.get(scope)
  if (!entry) return
  entry.busy = Boolean(busy)
  if (entry.busy) closeActiveAiMenu()
  entry.trigger.classList.toggle('is-loading', entry.busy)
  entry.trigger.disabled = entry.busy || entry.disabled
  entry.labelSpan.textContent = entry.busy && busyLabel ? busyLabel : getAiMenuDefaultLabel(entry.kind)
}

function syncAiMenuDisabled(scope, disabled, reasonTip = '') {
  const entry = aiMenuRegistry.get(scope)
  if (!entry) return
  entry.disabled = Boolean(disabled)
  if (entry.disabled && activeAiMenu === entry) closeActiveAiMenu()
  entry.trigger.disabled = entry.busy || entry.disabled
  entry.wrap.classList.toggle('is-disabled', entry.disabled)
  entry.wrap.title = entry.disabled ? reasonTip : ''
  entry.trigger.title = entry.disabled ? reasonTip : ''
}

function refreshAllAiMenuLabels() {
  for (const entry of aiMenuRegistry.values()) {
    if (!entry.busy && entry.labelSpan) {
      entry.labelSpan.textContent = getAiMenuDefaultLabel(entry.kind)
    }
    syncAiMenuKeyBadgeForBtn(entry.deepseekBtn)
  }
}

function initStaticAiMenus() {
  const btnClaude = $('#btn-claude')
  const btnGen = $('#btn-generate')
  if (btnClaude && btnGen && !aiMenuRegistry.has('composer')) {
    wrapAiMenuPair({
      scope: 'composer',
      kind: 'summary',
      variant: 'composer',
      align: 'left',
      claudeBtn: btnClaude,
      deepseekBtn: btnGen,
      container: btnClaude.parentNode,
      insertBefore: btnClaude
    })
  }
  const histClaude = $('#history-claude')
  const histDs = $('#history-deepseek')
  if (histClaude && histDs && !aiMenuRegistry.has('period')) {
    wrapAiMenuPair({
      scope: 'period',
      kind: 'summary',
      variant: 'header',
      align: 'right',
      claudeBtn: histClaude,
      deepseekBtn: histDs,
      container: histClaude.parentNode,
      insertBefore: histClaude
    })
  }
}

  const api = {
    refreshAllAiMenuLabels,
    initStaticAiMenus,
    refreshAiProviderKeyState,
    closeActiveAiMenu,
    ensureActiveAiKeyReady,
    setAiMenuBusy,
    syncAiMenuKeyBadgeForBtn,
    isComposerAiMenuOpen,
    cleanupAiMenusByScopePrefix,
    wrapAiMenuPair,
    syncAiMenuDisabled,
    applyAiProviderKeyList
  }
  registerActions({
    refreshAllAiMenuLabels: api.refreshAllAiMenuLabels,
    initStaticAiMenus: api.initStaticAiMenus,
    refreshAiProviderKeyState: api.refreshAiProviderKeyState,
    closeActiveAiMenu: api.closeActiveAiMenu,
    ensureActiveAiKeyReady: api.ensureActiveAiKeyReady,
    setAiMenuBusy: api.setAiMenuBusy,
    syncAiMenuKeyBadgeForBtn: api.syncAiMenuKeyBadgeForBtn,
    isComposerAiMenuOpen: api.isComposerAiMenuOpen,
    cleanupAiMenusByScopePrefix: api.cleanupAiMenusByScopePrefix,
    wrapAiMenuPair: api.wrapAiMenuPair,
    syncAiMenuDisabled: api.syncAiMenuDisabled,
    applyAiProviderKeyList: api.applyAiProviderKeyList
  })
  return api
}
