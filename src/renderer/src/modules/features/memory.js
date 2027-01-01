// ============================================================================
// src/renderer/src/modules/features/memory.js
// FSRS 记忆复习队列、沉浸式悬浮顶栏锁定、分类下拉、卡片挂起与随身离线包
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { t, tTag, isEnglish } from '../../i18n.js'
import { isHttpMode, imgUrl } from '../../api.js'
import { closeAllDropdowns, closeDatePicker, notifyFloatingOpen } from '../../ui.js'
import { icon } from '../../icons.js'
import { straightenQuotes } from '../../mindmap.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'
import {
  $,
  setStatus,
  showToast,
  hide,
  show,
  escapeHtml
} from '../core/domUtils.js'

export function createMemoryModule(ctx) {
  void appState; void callAction; void bus

let mmQueue = []

let mmIndex = 0

function mmClampIndex() {
  if (mmQueue.length === 0) {
    mmIndex = 0
    return 0
  }
  if (!Number.isInteger(mmIndex) || mmIndex < 0) mmIndex = 0
  else if (mmIndex >= mmQueue.length) mmIndex = mmQueue.length - 1
  return mmIndex
}

function mmCurrentCard() {
  if (mmQueue.length === 0) return null
  return mmQueue[mmClampIndex()] || null
}

let mmBusy = false

let mmInited = false

let mmStartCount = 0

let mmStats = null

let mmFreeMode = false

let mmInTimer = 0

let mmTag = ''

let mmTags = []

let mmTagPool = []

let mmRatedCount = 0

let mmRatedGood = 0

let mmBrowseMode = false

let mmBrowsePool = []

const LS_MM_TAG = 'srt_mm_last_tag'

function mmEl(id) {
  return document.getElementById(id)
}

function mmVisible() {
  const v = $('#view-memory')
  return !!v && !v.classList.contains('hidden')
}

let exportingOfflinePack = false

async function onExportOfflinePack() {
  if (exportingOfflinePack) return
  exportingOfflinePack = true
  const btn = $('#settings-export-pack')
  if (btn) btn.disabled = true
  try {
    setStatus(t('today.offlineExportPacking'), 'loading')
    const r = await ctx.invoke('exportOfflinePack')
    const mb = (r.bytes / 1048576).toFixed(2)
    const where = r.desktopPath || r.savedTo || ''
    if (isHttpMode && r && r.downloadUrl) {
      const link = document.createElement('a')
      link.href = appendTokenToUrl ? appendTokenToUrl(r.downloadUrl) : r.downloadUrl
      link.download = 'StudyReview_iPad随身复习.html'
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      link.remove()
    }
    setStatus(
      t('today.offlineExportStatus', { mb, cards: r.stats.cards, images: r.stats.images }) +
        (where ? ` → ${where}` : ''),
      'ok'
    )
    showToast(isHttpMode ? t('today.offlineExportToastHttp', { mb }) : t('today.offlineExportToastDesktop', { mb }), 1800)
  } catch (err) {
    setStatus(t('today.offlineExportFailed', { msg: err.message }), 'error')
  } finally {
    exportingOfflinePack = false
    if (btn) btn.disabled = false
  }
}

async function onResetToTodayReview() {
  try {
    // ① 所有弹窗 / 灯箱 / 手机解锁层一律收起
    document.querySelectorAll('.modal-mask').forEach((m) => m.classList.add('hidden'))
    hide('#lightbox')
    hide('#mobile-unlock-modal')
    document.querySelectorAll('.day-drill-mask, .ac-mask').forEach((m) => (typeof m.__close === 'function' ? m.__close(true) : m.remove()))
    // ② 回到「今日复盘」（顺带复位导图视野与日期栏显隐）
    if (!$('#view-main') || $('#view-main').classList.contains('hidden')) ctx.switchTab('main')
    // ③ 切换前先保护当前日期未保存的草稿与附件：非今日暂存并清输入；若本就在今日，先落盘当日草稿再重载
    const today = ctx.syncToday()
    if (ctx.currentDate !== today) {
      ctx.stashAndClearDraftFor(ctx.currentDate)
    } else {
      ctx.stashDateDraft(today)
    }
    ctx.lastRenderedDate = ''
    ctx.currentDate = today
    await ctx.loadDay()
    console.log('[复位] 已回到今日复盘 ·', today)
  } catch (err) {
    console.warn('[复位] 回到今日复盘失败：', err && err.message)
  }
}

let offlineImportPayload = ''

let offlineMergedTimer = null

async function onOfflineLogsMerged(info) {
  const n = Number(info && info.count) || 0
  try {
    const v = $('#view-memory')
    if (v && !v.classList.contains('hidden')) await mmRefresh()
    else if (mmInited) {
      // 不在本页时也别把状态晾着：下次进来前先把数据标记为需要刷新
      mmInited = true
    }
  } catch (err) {
    console.warn('[记忆复习] 合流后刷新失败：', err && err.message)
  }
  if (n > 0) {
    if (offlineMergedTimer) clearTimeout(offlineMergedTimer)
    offlineMergedTimer = setTimeout(() => {
      showToast(t('today.offlineAutoMergedToast', { n }), 3000)
    }, 60)
  }
}

function openOfflineImport() {
  // v76.95.4：这个入口在「设置 → 手机端连接」里，设置面板本身是一个 .modal-mask。
  // 之前两层同时开着，导入弹窗被后出现的设置遮罩压住，用户必须点「取消」才看得见。
  // 现在先把设置收起来，再开导入 —— 单一模态栈，不再有层级互压。
  const settings = $('#settings-modal')
  if (settings && !settings.classList.contains('hidden')) hide('#settings-modal')
  offlineImportPayload = ''
  $('#offline-import-text').value = ''
  $('#offline-import-hint').textContent = ''
  $('#offline-import-drop')?.classList.remove('over')
  show('#offline-import-modal')
}

function onPickOfflineJson(ev) {
  const f = ev.target.files && ev.target.files[0]
  if (f) readOfflineFile(f)
  ev.target.value = ''
}

function readOfflineFile(f) {
  const hint = $('#offline-import-hint')
  const isHtml = /\.html?$/i.test(f.name || '')
  const kb = (f.size / 1024).toFixed(1)
  hint.textContent = t('today.offlineReadFile', { name: f.name, kb })
  const reader = new FileReader()
  reader.onload = () => {
    const txt = String(reader.result || '')
    $('#offline-import-text').value = txt
    const hasPack = /srt-embedded-logs/i.test(txt)
    if (isHtml && hasPack) {
      offlineImportPayload = txt
      $('#offline-import-text').value = t('today.offlineReadEmbeddedVal', { name: f.name, mb: (f.size / 1048576).toFixed(2) })
      hint.textContent = t('today.offlineReadEmbeddedHint')
      onConfirmOfflineImport()
      return
    }
    offlineImportPayload = ''
    if (hasPack) hint.textContent = t('today.offlineReadHasPack', { name: f.name })
    else if (/SRT1:/.test(txt)) hint.textContent = t('today.offlineReadHasCode', { name: f.name })
    else hint.textContent = t('today.offlineReadPlainFile', { name: f.name, kb })
  }
  reader.onerror = () => {
    hint.textContent = t('today.offlineReadErr')
  }
  reader.readAsText(f)
}

function bindOfflineDrop() {
  const zone = $('#offline-import-drop')
  const mask = $('#offline-import-modal')
  if (!zone || !mask) return
  const stop = (e) => {
    e.preventDefault()
    e.stopPropagation()
  }
  ;['dragenter', 'dragover'].forEach((t) => {
    zone.addEventListener(t, (e) => {
      stop(e)
      zone.classList.add('over')
    })
  })
  ;['dragleave', 'dragend'].forEach((t) => {
    zone.addEventListener(t, (e) => {
      stop(e)
      zone.classList.remove('over')
    })
  })
  zone.addEventListener('drop', (e) => {
    stop(e)
    zone.classList.remove('over')
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]
    if (f) readOfflineFile(f)
  })
  // 整块弹窗也允许放下，避免用户瞄不准虚线框
  mask.addEventListener('dragover', stop)
  mask.addEventListener('drop', (e) => {
    stop(e)
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]
    if (f) readOfflineFile(f)
  })
}

let isImportingOffline = false

async function onConfirmOfflineImport() {
  if (isImportingOffline) return
  const text = offlineImportPayload || String($('#offline-import-text').value || '').trim()
  if (!text) {
    $('#offline-import-hint').textContent = t('today.offlineNeedInput')
    return
  }
  isImportingOffline = true
  const okBtn = $('#offline-import-ok')
  if (okBtn) okBtn.disabled = true
  try {
    $('#offline-import-hint').textContent = t('today.offlineImporting')
    const r = await ctx.invoke('importOfflineHistory', { text })
    hide('#offline-import-modal')
    const suffix = (r.firstDate ? ` · ${r.firstDate} ~ ${r.lastDate}` : '') + ')'
    setStatus(
      t('today.offlineImportedWithSkipped', { applied: r.applied, skipped: r.skipped, cards: r.cards, suffix }),
      'ok'
    )
    showToast(t('today.offlineImportedToast', { n: r.applied }), 1800)
    if (!$('#view-memory').classList.contains('hidden')) await mmRefresh()
  } catch (err) {
    $('#offline-import-hint').textContent = t('today.offlineImportFailed', { msg: err.message })
  } finally {
    isImportingOffline = false
    if (okBtn) okBtn.disabled = false
  }
}

async function enterMemory() {
  if (!mmInited) {
    try {
      // 幂等：已建卡的会被 SQL 直接排除，所以每次启动都跑一遍也绝对安全
      const r = await ctx.invoke('backfillReviewCards')
      if (r && r.created > 0) {
        console.log(`[记忆复习] 历史补全：新建 ${r.created} 张卡片，其中今天到期 ${r.todayCount} 张`)
      }
      // v75.1 一次性放卡：修「卡片总数 N 但今日待复习 0」的断层（v75 上线时的既成事实）。
      // settings 里 flag 上锁 → 真正只生效一次；重复调用不会重复塞卡，不会架空艾宾浩斯周期。
      const s = await ctx.invoke('seedTodayReview', 15)
      if (s && s.seeded > 0) {
        console.log(`[记忆复习] 一次性放卡 ${s.seeded} 张至 ${s.today}`)
      }
    } catch (err) {
      setStatus(t('review.seedFailed', { msg: err.message }), 'error')
    }
    mmInited = true
  }
  mmSuppressNextCardIn = true
  await mmRefresh({ skipCardInAnim: true })
}

let mmRefreshSeq = 0

let mmSuppressNextCardIn = false

async function mmRefresh(opts = {}) {
  const reqSeq = ++mmRefreshSeq
  let due = null
  let stats = null
  let tagStats = []
  try {
    const today = ctx.syncToday()
    due = await ctx.invoke('getDueReviewCards', today)
    stats = await ctx.invoke('getReviewStats', today)
    try { tagStats = await ctx.invoke('getReviewTagStats', today) } catch { tagStats = [] }
  } catch (err) {
    if (reqSeq === mmRefreshSeq) setStatus(t('review.loadDueFailed', { msg: err.message }), 'error')
    return
  }
  if (reqSeq !== mmRefreshSeq) return
  mmTags = (Array.isArray(tagStats) ? tagStats : []).filter((t) => t && t.tag)
  // 分类兜底（v76.95.7）：「全部」取消后当前分类必须是真实分类 ——
  //   上次记的分类还在就继续用它，否则落在第 1 个分类。
  if (!mmTags.some((t) => t.tag === mmTag)) {
    let saved = ''
    try { saved = localStorage.getItem(LS_MM_TAG) || '' } catch { /* 隐私模式忽略 */ }
    // v76.96.2：首次进入（无存档）优先选「今天还有待复习」的分类，
    //   免得一进来就落在 (0) 分类的纯浏览模式里。存档分类仍然优先。
    const savedHit = mmTags.find((t) => t.tag === saved)
    const firstDue = mmTags.find((t) => Number(t.due) > 0)
    mmTag = (savedHit || firstDue || mmTags[0] || { tag: '' }).tag
  }
  const all = Array.isArray(due) ? due : []
  mmTagPool = mmTag ? all.filter((c) => mmTagOf(c) === mmTag) : all
  mmFreeMode = false
  // v76.96.1：该分类今日待复习为 0 → 不弹空白结算页，直接进「纯浏览模式」
  if (!mmTagPool.length) {
    const ok = await mmLoadBrowsePool(reqSeq, mmTag)
    if (!ok || reqSeq !== mmRefreshSeq) return
  } else {
    mmBrowseMode = false
    mmBrowsePool = []
    mmQueue = mmTagPool.slice()
    mmIndex = 0
  }
  mmStartCount = mmQueue.length
  mmRatedCount = 0
  mmRatedGood = 0
  mmRenderTagbar()
  mmRenderStats(stats)
  mmRenderCard(opts)
  // v76.28：进入/刷新本页时同步「已挂起」入口（统计里已带回数量，这里主要是兜底）。
  // 面板若正开着也要重画 —— 否则在别处恢复的卡片会留在列表里显示陈旧数据。
  if (!$('#mm-suspended')?.classList.contains('hidden')) await mmRenderSuspendedList()
}

function mmTagOf(card) {
  return String((card && (card.tag || card.category)) || '').trim() || '未分类'
}

function mmTagStatsFor(tag) {
  return mmTags.find((t) => t.tag === tag) || null
}

const MM_NON_DEVOPS_TAIL = ['未分类']

function mmTagRank(name) {
  const s = String(name || '').trim().toLowerCase()
  for (let t = 0; t < MM_NON_DEVOPS_TAIL.length; t++) {
    if (s === MM_NON_DEVOPS_TAIL[t]) return 500 + t
  }
  const dr = ctx.devopsTagRank(name)
  if (dr < 999) return dr
  for (let t = 0; t < MM_NON_DEVOPS_TAIL.length; t++) {
    if (s.includes(MM_NON_DEVOPS_TAIL[t])) return 500 + t
  }
  return 100
}

function mmSortedTags() {
  return mmTags
    .filter((x) => (Number(x.total) || 0) > 0 || (Number(x.due) || 0) > 0)
    .slice()
    .sort((a, b) =>
      mmTagRank(a.tag) - mmTagRank(b.tag) ||
      String(a.tag).localeCompare(String(b.tag), 'zh'))
}

function formatMmTagLabel(tagItem) {
  const due = Number(tagItem && tagItem.due) || 0
  const name = tTag(tagItem ? tagItem.tag : '')
  if (due > 0) return `${name} (${due})`
  return name
}

let reviewTopbarHideTimer = null

let reviewTopbarHovering = false

let reviewFocusBound = false

let mmTagDropdownBound = false

let lastRealPointerX = 0

let lastRealPointerY = 0

let hasRealPointer = false

let lastHoverPointerX = -1

let lastHoverPointerY = -1

let hasHoverPointer = false

if (typeof document !== 'undefined') {
  document.addEventListener(
    'mousedown',
    (e) => {
      if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        lastHoverPointerX = e.clientX
        lastHoverPointerY = e.clientY
        hasHoverPointer = true
        if (e.isTrusted) {
          lastRealPointerX = e.clientX
          lastRealPointerY = e.clientY
          hasRealPointer = true
        }
      }
    },
    { capture: true, passive: true }
  )
  document.addEventListener(
    'mousemove',
    (e) => {
      if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        lastHoverPointerX = e.clientX
        lastHoverPointerY = e.clientY
        hasHoverPointer = true
        if (e.isTrusted) {
          lastRealPointerX = e.clientX
          lastRealPointerY = e.clientY
          hasRealPointer = true
        }
      }
    },
    { capture: true, passive: true }
  )
  document.addEventListener(
    'pointermove',
    (e) => {
      if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        lastHoverPointerX = e.clientX
        lastHoverPointerY = e.clientY
        hasHoverPointer = true
      }
    },
    { capture: true, passive: true }
  )
}

const REVIEW_TOPBAR_OPEN_Y = 22

const REVIEW_TOPBAR_BUFFER_PX = 26

const REVIEW_TOPBAR_HIDE_MS = 120

function getReviewTopbarTop() {
  const dino = document.querySelector('.dino-bar')
  if (!dino || document.body.classList.contains('dino-hidden')) return 0
  const cs = getComputedStyle(dino)
  if (cs.display === 'none') return 0
  const r = dino.getBoundingClientRect()
  return r && r.height > 0 ? Math.round(r.bottom) : 0
}

function getReviewTopbarSafeBottom() {
  const topbar = document.querySelector('.topbar')
  const rect = topbar ? topbar.getBoundingClientRect() : null
  const topY = getReviewTopbarTop()
  const bottom = rect && rect.bottom > topY + 20 ? rect.bottom : topY + 46
  return Math.round(bottom) + REVIEW_TOPBAR_BUFFER_PX
}

function syncReviewTopbarBackdrop() {
  const topbar = document.querySelector('.topbar')
  if (!topbar) return
  const topY = getReviewTopbarTop()
  document.body.style.setProperty('--review-topbar-top', `${topY}px`)
  topbar.style.setProperty('--review-topbar-top', `${topY}px`)
  let bg = topbar.querySelector(':scope > .review-topbar-bg')
  if (!bg) {
    bg = document.createElement('div')
    bg.className = 'review-topbar-bg'
    bg.setAttribute('aria-hidden', 'true')
    topbar.insertBefore(bg, topbar.firstChild)
  }
  if (!document.body.classList.contains('is-review-focus')) return
  const sb = $('#search-box') || topbar.querySelector('.search-box')
  const tabs = topbar.querySelector('.tabs')
  const firstRight = sb && sb.getBoundingClientRect().width > 0 ? sb : tabs
  const trig = $('#mm-tag-trigger')
  let trigRight = 220
  if (trig) {
    const tr = trig.getBoundingClientRect()
    if (tr && tr.width > 0 && tr.height > 0) trigRight = Math.ceil(tr.right)
  }
  const sbRect = firstRight ? firstRight.getBoundingClientRect() : null
  const leftPx = sbRect && sbRect.width > 0
    ? Math.max(trigRight + 10, Math.floor(sbRect.left) - 12)
    : trigRight + 16
  bg.style.left = `${leftPx}px`
}

function isPointerInReviewTagZone(x) {
  if (!Number.isFinite(x)) return false
  let rightBound = 240
  const trig = $('#mm-tag-trigger')
  if (trig) {
    const tr = trig.getBoundingClientRect()
    if (tr && tr.width > 0 && tr.height > 0) {
      rightBound = Math.max(rightBound, Math.ceil(tr.right) + 24)
    }
  }
  const bar = mmEl('mm-tagbar')
  if (bar && bar.classList.contains('is-open')) {
    const br = bar.getBoundingClientRect()
    if (br && br.width > 0 && br.height > 0) {
      rightBound = Math.max(rightBound, Math.ceil(br.right) + 16)
    }
  }
  return x <= rightBound
}

function isReviewTopbarLocked() {
  const searchInput = $('#global-search')
  if (searchInput && document.activeElement === searchInput) return true
  const sr = $('#search-results')
  if (sr && !sr.classList.contains('hidden')) return true
  const sb = $('#search-box')
  if (sb && sb.classList.contains('is-expanded')) return true
  if (
    document.querySelector(
      '.modal-mask:not(.hidden), .update-release-mask:not(.hidden), .dd-menu:not(.hidden), .ai-menu-panel.is-open, .cal-panel:not(.hidden), .tabs.is-tab-reordering, #cat-popover:not(.hidden)'
    )
  ) {
    return true
  }
  return false
}

function openReviewTopbar() {
  if (reviewTopbarHideTimer) {
    clearTimeout(reviewTopbarHideTimer)
    reviewTopbarHideTimer = null
  }
  if (!document.body.classList.contains('is-review-focus')) return
  if (isMmTagDropdownOpen()) return
  document.body.classList.add('is-review-topbar-open')
  syncReviewTopbarBackdrop()
}

function scheduleReviewTopbarHide(delay = REVIEW_TOPBAR_HIDE_MS) {
  if (reviewTopbarHideTimer) {
    clearTimeout(reviewTopbarHideTimer)
    reviewTopbarHideTimer = null
  }
  if (!document.body.classList.contains('is-review-focus')) {
    document.body.classList.remove('is-review-topbar-open')
    return
  }
  reviewTopbarHideTimer = setTimeout(() => {
    reviewTopbarHideTimer = null
    if (!document.body.classList.contains('is-review-focus')) {
      document.body.classList.remove('is-review-topbar-open')
      return
    }
    if (reviewTopbarHovering || isReviewTopbarLocked()) return
    document.body.classList.remove('is-review-topbar-open')
  }, delay)
}

function isMmTagDropdownOpen() {
  const bar = mmEl('mm-tagbar')
  return Boolean(bar && bar.classList.contains('is-open'))
}

function closeMmTagDropdown() {
  const bar = mmEl('mm-tagbar')
  const trig = $('#mm-tag-trigger')
  if (bar) {
    bar.classList.remove('is-open')
    bar.style.left = ''
    bar.style.top = ''
    bar.style.maxHeight = ''
    bar.style.visibility = ''
  }
  if (trig) {
    trig.classList.remove('is-open')
    trig.setAttribute('aria-expanded', 'false')
  }
}

function positionMmTagDropdown() {
  const bar = mmEl('mm-tagbar')
  const trig = $('#mm-tag-trigger')
  if (!bar || !trig) return false
  const r = trig.getBoundingClientRect()
  if (!r || (r.width === 0 && r.height === 0)) {
    closeMmTagDropdown()
    return false
  }
  bar.style.visibility = 'hidden'
  bar.style.maxHeight = ''
  bar.classList.add('is-open')
  const w = bar.offsetWidth || 320
  const h = bar.offsetHeight || 160
  let left = r.left
  if (left + w > window.innerWidth - 12) left = Math.max(12, window.innerWidth - w - 12)
  if (left < 12) left = 12
  const spaceBelow = Math.max(0, window.innerHeight - r.bottom - 16)
  const spaceAbove = Math.max(0, r.top - 16)
  let top = r.bottom + 8
  let maxH = Math.min(360, Math.floor(window.innerHeight * 0.6))
  if (h > spaceBelow && spaceAbove > spaceBelow) {
    maxH = Math.max(140, Math.min(maxH, spaceAbove - 8))
    const actualH = Math.min(h, maxH)
    top = Math.max(12, r.top - actualH - 8)
  } else {
    maxH = Math.max(140, Math.min(maxH, spaceBelow - 4))
    top = Math.max(12, Math.min(r.bottom + 8, window.innerHeight - Math.min(h, maxH) - 12))
  }
  bar.style.maxHeight = `${maxH}px`
  bar.style.left = `${Math.round(left)}px`
  bar.style.top = `${Math.round(top)}px`
  bar.style.visibility = ''
  bar.scrollTop = 0
  return true
}

function openMmTagDropdown() {
  ctx.closeCatPopover()
  ctx.closeActiveAiMenu()
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('mm-tagbar')
  if (reviewTopbarHideTimer) {
    clearTimeout(reviewTopbarHideTimer)
    reviewTopbarHideTimer = null
  }
  reviewTopbarHovering = false
  document.body.classList.remove('is-review-topbar-open')
  const trig = $('#mm-tag-trigger')
  if (!positionMmTagDropdown()) return
  if (trig) {
    trig.classList.add('is-open')
    trig.setAttribute('aria-expanded', 'true')
  }
}

function toggleMmTagDropdown() {
  if (isMmTagDropdownOpen()) closeMmTagDropdown()
  else openMmTagDropdown()
}

function syncMmTagTriggerLabel() {
  const trig = $('#mm-tag-trigger')
  if (!trig) return
  const en = isEnglish()
  const sorted = mmSortedTags()
  let active = sorted.find((x) => x.tag === mmTag) || sorted[0] || null
  const label = active
    ? formatMmTagLabel(active)
    : (en ? 'All due' : '全部待复习')
  trig.innerHTML =
    `${icon('tag')} <span class="mm-tag-trigger-text">${escapeHtml(label)}</span>` +
    `<span class="mm-tag-trigger-caret" aria-hidden="true">${icon('chevron-down')}</span>`
  trig.title = en ? 'Switch review tag' : '切换复习分类'
  trig.setAttribute('aria-expanded', isMmTagDropdownOpen() ? 'true' : 'false')
  trig.classList.toggle('is-open', isMmTagDropdownOpen())
}

function ensureReviewFocusControls() {
  if (!$('#review-top-sensor')) {
    const sensor = document.createElement('div')
    sensor.id = 'review-top-sensor'
    sensor.className = 'review-top-sensor'
    sensor.setAttribute('aria-hidden', 'true')
    document.body.appendChild(sensor)
  }
  const mmWrap = document.querySelector('#view-memory .mm-wrap')
  if (mmWrap && !mmWrap.querySelector('.mm-focus-bar')) {
    const bar = document.createElement('div')
    bar.className = 'mm-focus-bar'
    const trig = document.createElement('button')
    trig.type = 'button'
    trig.id = 'mm-tag-trigger'
    trig.className = 'mm-tag-trigger'
    trig.setAttribute('aria-expanded', 'false')
    trig.setAttribute('aria-haspopup', 'listbox')
    trig.addEventListener('click', (e) => {
      e.stopPropagation()
      if (e.detail > 0) trig.blur()
      toggleMmTagDropdown()
    })
    bar.appendChild(trig)
    const stageEl = mmEl('mm-stage')
    const freeEl = mmEl('mm-free-badge')
    const beforeEl = freeEl && freeEl.parentNode === mmWrap ? freeEl : stageEl
    if (beforeEl && beforeEl.parentNode === mmWrap) mmWrap.insertBefore(bar, beforeEl)
    else mmWrap.appendChild(bar)
  }
  if (!reviewFocusBound) {
    reviewFocusBound = true
    const sensor = $('#review-top-sensor')
    const topbar = document.querySelector('.topbar')
    const searchInput = $('#global-search')
    if (sensor) {
      sensor.addEventListener('mouseenter', () => {
        reviewTopbarHovering = true
        openReviewTopbar()
      })
    }
    if (topbar) {
      topbar.addEventListener('mouseenter', () => {
        reviewTopbarHovering = true
        openReviewTopbar()
      })
    }
    document.addEventListener(
      'mousemove',
      (e) => {
        if (!document.body.classList.contains('is-review-focus')) return
        const y = Number(e.clientY)
        const x = Number(e.clientX)
        if (!Number.isFinite(y)) return
        const isOpen = document.body.classList.contains('is-review-topbar-open')
        if (!isOpen) {
          if (isMmTagDropdownOpen() || isPointerInReviewTagZone(x)) return
          if (y <= getReviewTopbarTop() + REVIEW_TOPBAR_OPEN_Y) {
            reviewTopbarHovering = true
            openReviewTopbar()
          }
          return
        }
        const inSafeX = !Number.isFinite(x) || !isPointerInReviewTagZone(x)
        if (y <= getReviewTopbarSafeBottom() && inSafeX) {
          reviewTopbarHovering = true
          if (reviewTopbarHideTimer) {
            clearTimeout(reviewTopbarHideTimer)
            reviewTopbarHideTimer = null
          }
        } else {
          reviewTopbarHovering = false
          if (!isReviewTopbarLocked() && !reviewTopbarHideTimer) {
            scheduleReviewTopbarHide(REVIEW_TOPBAR_HIDE_MS)
          }
        }
      },
      { passive: true }
    )
    document.documentElement.addEventListener('mouseleave', (e) => {
      if (!document.body.classList.contains('is-review-focus')) return
      if (!document.body.classList.contains('is-review-topbar-open')) return
      const y = Number(e.clientY)
      // 向上滑进系统/自定义标题栏（clientY <= 2）：严格保持顶栏展开，绝不误缩回
      if (Number.isFinite(y) && y <= 2) {
        reviewTopbarHovering = true
        if (reviewTopbarHideTimer) {
          clearTimeout(reviewTopbarHideTimer)
          reviewTopbarHideTimer = null
        }
        return
      }
      reviewTopbarHovering = false
      if (!isReviewTopbarLocked()) scheduleReviewTopbarHide(REVIEW_TOPBAR_HIDE_MS)
    })
    if (searchInput) {
      searchInput.addEventListener('focus', () => {
        if (document.body.classList.contains('is-review-focus')) {
          openReviewTopbar()
          setTimeout(syncReviewTopbarBackdrop, 40)
        }
      })
      searchInput.addEventListener('blur', () => {
        if (document.body.classList.contains('is-review-focus')) {
          setTimeout(syncReviewTopbarBackdrop, 40)
          scheduleReviewTopbarHide(REVIEW_TOPBAR_HIDE_MS)
        }
      })
    }
    window.addEventListener('resize', () => {
      if (document.body.classList.contains('is-review-focus')) syncReviewTopbarBackdrop()
    })
    document.addEventListener('click', () => {
      if (document.body.classList.contains('is-review-focus') && document.body.classList.contains('is-review-topbar-open')) {
        if (!reviewTopbarHovering && !isReviewTopbarLocked()) scheduleReviewTopbarHide(REVIEW_TOPBAR_HIDE_MS)
      }
    })
    document.addEventListener('keydown', (e) => {
      if (
        e.key === 'Escape' &&
        document.body.classList.contains('is-review-focus') &&
        document.body.classList.contains('is-review-topbar-open') &&
        !isMmTagDropdownOpen()
      ) {
        setTimeout(() => {
          if (document.body.classList.contains('is-review-focus') && !reviewTopbarHovering && !isReviewTopbarLocked()) {
            document.body.classList.remove('is-review-topbar-open')
          }
        }, 40)
      }
    })
  }
  if (!mmTagDropdownBound) {
    mmTagDropdownBound = true
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!isMmTagDropdownOpen()) return
        const bar = mmEl('mm-tagbar')
        const trig = $('#mm-tag-trigger')
        if ((bar && bar.contains(e.target)) || (trig && trig.contains(e.target))) return
        closeMmTagDropdown()
      },
      true
    )
    window.addEventListener('resize', () => {
      if (isMmTagDropdownOpen()) closeMmTagDropdown()
    })
    window.addEventListener('ui:floating-open', (e) => {
      const src = String((e && e.detail && e.detail.source) || '')
      if (src !== 'mm-tagbar' && isMmTagDropdownOpen()) closeMmTagDropdown()
    })
  }
}

function setReviewFocusMode(active) {
  ensureReviewFocusControls()
  if (reviewTopbarHideTimer) {
    clearTimeout(reviewTopbarHideTimer)
    reviewTopbarHideTimer = null
  }
  reviewTopbarHovering = false
  document.body.classList.toggle('is-review-focus', Boolean(active))
  closeMmTagDropdown()
  const viewMem = $('#view-memory')
  if (viewMem) viewMem.classList.toggle('is-review-instant', Boolean(active))
  if (active) {
    clearTimeout(mmInTimer)
    const card = mmEl('mm-card')
    if (card) card.classList.remove('mm-in', 'mm-out')
    syncMmTagTriggerLabel()
    syncReviewTopbarBackdrop()
    // v1.0：真实鼠标正停留在顶栏（如刚点击 #tab-memory）时原位保持展开实现 0.0px 无缝切换，移回卡片区再自动收起
    const keepOpen =
      hasRealPointer &&
      lastRealPointerY <= getReviewTopbarTop() + 56 &&
      !isPointerInReviewTagZone(lastRealPointerX)
    if (keepOpen) {
      reviewTopbarHovering = true
      document.body.classList.add('is-review-topbar-open')
      syncReviewTopbarBackdrop()
    } else {
      document.body.classList.remove('is-review-topbar-open')
    }
  } else {
    document.body.classList.remove('is-review-topbar-open')
  }
}

function mmRenderTagbar() {
  ensureReviewFocusControls()
  const box = mmEl('mm-tagbar')
  if (!box) return
  const frag = document.createDocumentFragment()
  const en = isEnglish()
  for (const tagItem of mmSortedTags()) {
    const due = Number(tagItem.due) || 0
    const total = Number(tagItem.total) || 0
    const isActive = tagItem.tag === mmTag
    const b = document.createElement('button')
    b.type = 'button'
    // v1.0 (2A)：今日仍有待复习显 (due)，今日已清零且有卡片显 ✓ total（保留 .is-done 供历史门禁兼容）
    b.className = 'mm-tagpill' + (isActive ? ' on' : '') + (due === 0 ? ' is-done' : '')
    b.dataset.tag = tagItem.tag
    b.dataset.due = String(due)
    b.dataset.total = String(total)
    b.dataset.active = isActive ? '1' : '0'
    b.setAttribute('aria-pressed', isActive ? 'true' : 'false')
    b.textContent = formatMmTagLabel(tagItem)
    b.title = due === 0
      ? (total > 0
          ? (en ? `Completed today · ${total} cards ready for free review` : `今日已复习完，共 ${total} 张卡可自由复习`)
          : t('review.tagDoneTip'))
      : t('review.tagDueTip', { n: due })
    b.addEventListener('click', () => {
      closeMmTagDropdown()
      void mmSelectTag(tagItem.tag)
    })
    frag.appendChild(b)
  }
  box.replaceChildren(frag)
  syncMmTagTriggerLabel()
}

async function mmSelectTag(tag) {
  closeMmTagDropdown()
  if (!tag || tag === mmTag) return
  mmTag = tag
  try { localStorage.setItem(LS_MM_TAG, tag) } catch { /* 忽略 */ }
  mmRenderTagbar()
  await mmRefresh()
}

function mmRenderStats(stats) {
  if (!stats) return
  mmStats = stats
  const t = mmTag ? mmTagStatsFor(mmTag) : null
  const due = t ? Number(t.due) || 0 : Number(stats.due) || 0
  const ratedToday = t ? Number(t.ratedToday) || 0 : 0
  // v76.28：已挂起计数由后端统计一并带回（避免再发一次请求）
  if (typeof stats.suspended === 'number') {
    mmSuspendedCount = stats.suspended
    mmSyncSuspendEntry()
  }
  const base = ratedToday + due
  // v76.96.1 + v1.0：自由复习模式下按本批 10 张进度推进（(mmStartCount - mmQueue.length) / mmStartCount）；
  // 纯浏览模式锁 100%；常规队列按今日已刷/初始待复习计算。
  const tagTotal = t ? Number(t.total) || 0 : 0
  const pct = mmBrowseMode
    ? 100
    : mmFreeMode
      ? (mmStartCount > 0 ? Math.max(0, Math.min(100, Math.round(((mmStartCount - mmQueue.length) / mmStartCount) * 100))) : 100)
      : (base > 0 ? Math.round((ratedToday / base) * 100) : (tagTotal > 0 ? 100 : 0))
  const fill = mmEl('mm-progress-fill')
  if (fill) fill.style.width = `${Math.min(100, pct)}%`
  const pctEl = mmEl('mm-progress-pct')
  if (pctEl) pctEl.textContent = `${pct}%`
}

function mmInlineCodeLine(line) {
  const frag = document.createDocumentFragment()
  // v76.48c：卡片正/背面共用这条路径 —— 引号在这一层就归一（含反引号内的代码）
  for (const part of straightenQuotes(line).split(/(`[^`\n]+`)/g)) {
    if (part === '') continue
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      const code = document.createElement('code')
      code.className = 'mm-code-inline'
      code.textContent = part.slice(1, -1)
      frag.appendChild(code)
    } else {
      frag.appendChild(document.createTextNode(part))
    }
  }
  return frag
}

function mmRenderRichText(box, text) {
  const lines = straightenQuotes(text).split('\n')
  let codeBuf = []
  const flushCode = () => {
    if (codeBuf.length === 0) return
    const pre = document.createElement('code')
    pre.className = 'mm-code'
    pre.textContent = codeBuf.join('\n')
    box.appendChild(pre)
    codeBuf = []
  }
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    // 缩进 4 空格 / 一个 tab 起头的连续行 = 代码块（手写文本里最朴素的代码表达）
    if (/^(\t| {4,})\S/.test(line)) {
      codeBuf.push(line.replace(/^(\t| {4})/, ''))
      continue
    }
    flushCode()
    box.appendChild(mmInlineCodeLine(line))
    box.appendChild(document.createTextNode('\n'))
  }
  flushCode()
}

function mmRenderAnswer(card) {
  const box = mmEl('mm-answer')
  if (!box) return
  box.replaceChildren()
  const images = Array.isArray(card.images) ? card.images : []
  const hasShots = images.length > 0
  const bodyEl = mmEl('mm-card-body')
  if (bodyEl) {
    bodyEl.classList.toggle('has-shots', hasShots)
    bodyEl.classList.toggle('no-shots', !hasShots)
  }

  const grid = document.createElement('div')
  grid.className = 'mm-answer-grid'
  const left = document.createElement('div')
  left.className = 'back-left'
  mmRenderRichText(left, card.content)
  // v76.95.9：补「要点总结」—— 随身包背面一直有 .a 这一块，电脑端此前缺失
  const summary = String(card.summary || '').trim()
  if (summary) {
    const sum = document.createElement('div')
    sum.className = 'mm-summary'
    mmRenderRichText(sum, summary)
    left.appendChild(sum)
  }
  // 附件：直接复用历史回顾页的胶囊构造函数，保证两处样式与交互完全一致
  const fileBox = ctx.buildHistoryFiles(card)
  if (fileBox) left.appendChild(fileBox)
  grid.appendChild(left)

  if (hasShots) {
    const right = document.createElement('div')
    right.className = 'back-right'
    const wrap = document.createElement('div')
    wrap.className = 'mm-images'
    for (const filename of images) {
      const thumb = document.createElement('div')
      thumb.className = 'mm-thumb'
      thumb.setAttribute('role', 'button')
      thumb.setAttribute('aria-label', t('history.imageOpenAria'))
      const img = document.createElement('img')
      img.src = imgUrl(filename)
      img.loading = 'lazy'
      img.alt = t('history.imageAlt')
      // ⚠️ 监听挂在"画框"thumb 上而不是 img 上：v75.2 起图片按 contain 完整装入画框，
      //    画框通常比图大（有留白），挂 img 会让留白区点了没反应。
      thumb.addEventListener('click', (e) => {
        e.stopPropagation()
        ctx.openLightbox(img.src, img)
      })
      thumb.appendChild(img)
      wrap.appendChild(thumb)
    }
    right.appendChild(wrap)
    grid.appendChild(right)
  }
  box.appendChild(grid)
}

function mmSyncFreeUI() {
  const badge = mmEl('mm-free-badge')
  if (badge) badge.classList.toggle('hidden', !mmFreeMode)
  const browse = mmEl('mm-browse')
  if (browse) {
    browse.textContent = mmFreeMode ? t('review.freeNextBatch') : t('review.freeBrowseAll')
  }
}

async function mmLoadBrowsePool(expectedSeq = mmRefreshSeq, expectedTag = mmTag) {
  let all = []
  try {
    if (expectedTag) all = await ctx.invoke('getReviewCardsByTag', expectedTag)
  } catch { all = [] }
  if (expectedSeq !== mmRefreshSeq || expectedTag !== mmTag) return false
  mmFreeMode = false
  mmBrowsePool = (Array.isArray(all) ? all : []).filter((c) => c && c.id != null)
  mmBrowseMode = mmBrowsePool.length > 0
  mmQueue = mmBrowsePool.slice()
  mmIndex = 0
  // v76.96.2：池子一落地就把「选中框 + 进度条」同步掉 —— 绝不让它们滞后一拍
  //   （历史症状：点 (0) 分类后高亮框留在上一个分类、进度条停在 0%）
  mmRenderTagbar()
  mmRenderStats(mmStats)
  return true
}

function mmSyncFooter() {
  const card = mmEl('mm-card')
  // v76.96.2：状态类从 .mm-browse 改名 .is-browse-mode —— 旧名字撞上了
  //   「提前复习」胶囊的 .mm-browse{border-radius:999px}，会把整张卡拉成椭圆
  if (card) card.classList.toggle('is-browse-mode', mmBrowseMode)
  // v1.0 P1-2 + 线性游标首尾禁用态：队首禁用上一张、队尾禁用下一张（保留 DOM 结构）
  const idx = mmClampIndex()
  const prevBtn = mmEl('mm-btn-prev')
  const nextBtn = mmEl('mm-btn-next')
  if (prevBtn) prevBtn.disabled = mmQueue.length < 2 || idx <= 0
  if (nextBtn) nextBtn.disabled = mmQueue.length < 2 || idx >= mmQueue.length - 1
}

function mmRenderCard(opts = {}) {
  mmResetAside()
  const card = mmEl('mm-card')
  const emptyBox = mmEl('mm-empty')
  const viewMem = $('#view-memory')
  const skipCardIn = Boolean((opts && opts.skipCardInAnim) || mmSuppressNextCardIn)
  mmSuppressNextCardIn = false
  mmSyncFreeUI()

  if (mmQueue.length === 0) {
    card.classList.add('hidden')
    card.classList.remove('mm-out', 'mm-in', 'is-browse-mode')
    if (emptyBox) emptyBox.classList.remove('hidden')
    if (viewMem && !skipCardIn) viewMem.classList.remove('is-review-instant')
    mmSyncFooter()
    return
  }

  if (emptyBox) emptyBox.classList.add('hidden')

  const c = mmCurrentCard()
  if (!c) {
    card.classList.add('hidden')
    mmSyncFooter()
    return
  }
  card.classList.remove('hidden', 'mm-out')
  mmSyncFooter()
  // v76.96.0：单面直出，评分栏常驻可点 —— 不再有「正面/背面」与 inert

  // v76.96.0：**单面直出** —— 题干正文 + 代码块 + 要点总结 + 配图一次性渲染进 #mm-answer。
  //   ⛔ 不再有 .mm-question / 正反面 / 翻面；有图且 ≥900px 时自动左文右图（见 CSS）。
  mmRenderAnswer(c)
  const aEl = mmEl('mm-answer')
  if (aEl) aEl.scrollTop = 0

  if (skipCardIn) {
    clearTimeout(mmInTimer)
    card.classList.remove('mm-in', 'mm-out')
    return
  }
  if (viewMem) viewMem.classList.remove('is-review-instant')

  // v76.95.8：底部计数与「还剩 N 张」都已删除（顶部统计栏是唯一口径）
  // 下一帧再加动画类，保证每次换卡都真的重播一次入场动画。
  // ⚠️ 必须在动画播完后把 mm-in 摘掉：该动画的 animation-fill-mode 是 both，
  //    动画结束后最终帧的 transform（translateX(0) scale(1)）会一直占着 transform 属性，
  window.requestAnimationFrame(() => {
    card.classList.add('mm-in')
    card.addEventListener('animationend', () => card.classList.remove('mm-in'), { once: true })
    // 兜底（v75.1）：animationend 并不保证送达 —— rAF 被推迟时动画可能晚于点击才开跑，
    // 元素被隐藏时动画根本不会 start（也就没有 end 事件）。超时后强制摘掉，宁可少一次
    // 入场动画，也不能让 transform 被占住把翻转压死。
    clearTimeout(mmInTimer)
    mmInTimer = setTimeout(() => card.classList.remove('mm-in'), 1200)
  })
}

function mmCycle(delta) {
  if (mmQueue.length < 2 || mmBusy || mmSuspendBusy) return
  const cur = mmClampIndex()
  const next = cur + (delta > 0 ? 1 : -1)
  if (next < 0 || next >= mmQueue.length) return
  mmIndex = next
  mmRenderCard()
}

function mmSetRatingDisabled(disabled) {
  for (const btn of document.querySelectorAll('.mm-rate')) btn.disabled = disabled
}

async function mmRate(rating) {
  // v76.35 防穿透兜底：大图退出 400ms 内的评分点击直接丢弃（配合 .lb-cooling 双保险）
  // v76.95.9：灯箱关闭后的防穿透冷却 400 → 120ms（快速看图再打分不再卡顿）
  if (Date.now() - lastLightboxCloseTime < 120) return
  // v76.96.1：纯浏览模式只翻不评 —— 数字键 1/2/3 在这里被挡掉，绝不写日志/改到期日
  if (mmBrowseMode) return
  if (mmBusy || mmSuspendBusy || mmQueue.length === 0) return
  const idx = mmClampIndex()
  const current = mmQueue[idx]
  if (!current) return
  const seq = mmRefreshSeq
  mmBusy = true
  mmSetRatingDisabled(true)
  const cardEl = mmEl('mm-card')
  try {
    // 第三参 = 自由复习：后端只累计复习次数，绝不改写 due_date / interval（不架空周期）
    const res = await ctx.invoke('submitReview', current.id, Number(rating), mmFreeMode)
    if (seq !== mmRefreshSeq) {
      cardEl.classList.remove('mm-out')
      return
    }
    cardEl.classList.add('mm-out')
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    await new Promise((r) => setTimeout(r, reduce ? 0 : 140))
    if (seq !== mmRefreshSeq) {
      cardEl.classList.remove('mm-out')
      return
    }
    const removeIdx = mmQueue[idx] && mmQueue[idx].id === current.id
      ? idx
      : mmQueue.findIndex((item) => item && item.id === current.id)
    if (removeIdx >= 0) {
      mmQueue.splice(removeIdx, 1)
      mmIndex = Math.min(removeIdx, Math.max(0, mmQueue.length - 1))
    } else {
      mmClampIndex()
    }
    mmRatedCount++
    if (Number(rating) === 3) mmRatedGood++
    // v76.96.1 + v1.0：自由复习评完最后一张先退出自由态回正常流，再决定切浏览或刷今日队列
    const finishedFree = mmFreeMode && mmQueue.length === 0
    if (finishedFree) {
      mmFreeMode = false
      mmBusy = false
      await mmRefresh()
      showToast(t('review.freeFinishedToast'), 1400)
      return
    }
    const toastText = mmFreeMode ? mmFreeRatingToast(Number(rating)) : mmRatingToast(Number(rating), res)
    if (mmQueue.length === 0) {
      await mmLoadBrowsePool()
      if (seq !== mmRefreshSeq) {
        cardEl.classList.remove('mm-out')
        return
      }
    }
    // v1.0（P1-3）：先立刻切到下一张卡片保持连刷零卡顿，统计数与标签栏改为非阻塞后台刷新
    mmRenderCard()
    showToast(toastText, 700)
    const todayStr = ctx.syncToday()
    const statsSeq = mmRefreshSeq
    Promise.allSettled([
      ctx.invoke('getReviewStats', todayStr),
      ctx.invoke('getReviewTagStats', todayStr)
    ]).then(([stRes, tgRes]) => {
      if (statsSeq !== mmRefreshSeq) return
      if (tgRes.status === 'fulfilled' && Array.isArray(tgRes.value)) {
        mmTags = tgRes.value.filter((x) => x && x.tag)
        try { mmRenderTagbar() } catch {}
      }
      if (stRes.status === 'fulfilled' && stRes.value) {
        try { mmRenderStats(stRes.value) } catch {}
      }
    })
  } catch (err) {
    cardEl.classList.remove('mm-out')
    setStatus(t('review.rateSaveFailed', { msg: err.message }), 'error')
  } finally {
    mmBusy = false
    mmSetRatingDisabled(false)
  }
}

let lastLightboxCloseTime = 0

let lbCoolingTimer = null

let mmSuspendBusy = false

let mmSuspendedCount = 0

let mmConfirmingSuspend = false

function mmResetAside() {
  mmConfirmingSuspend = false
  const box = mmEl('mm-aside')
  if (!box) return
  // v76.95.8：次级行只留一枚居中的「不再复习」（X / N 计数已删）
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'mm-suspend'
  btn.className = 'mm-suspend'
  btn.title = t('review.suspendTitle')
  btn.textContent = t('review.suspendBtn')
  btn.addEventListener('click', (e) => {
    e.stopPropagation() // 别让点击穿透到卡片（否则会顺手翻转）
    mmAskSuspend()
  })
  box.replaceChildren(btn)
}

function mmAskSuspend() {
  // v76.35 防穿透兜底：大图退出 400ms 内「不再复习」点击直接丢弃
  if (Date.now() - lastLightboxCloseTime < 120) return
  if (mmBusy || mmSuspendBusy || mmConfirmingSuspend || mmQueue.length === 0) return
  const box = mmEl('mm-aside')
  if (!box) return
  const c = mmCurrentCard()
  if (!c) return
  mmConfirmingSuspend = true
  const text = document.createElement('span')
  text.className = 'mm-suspend-confirm-text'
  text.textContent = t('review.suspendConfirmText', { q: String(c.question || '').slice(0, 18) })
  const ok = document.createElement('button')
  ok.type = 'button'
  ok.className = 'mm-suspend mm-suspend-ok'
  ok.textContent = t('review.suspendBtn')
  ok.addEventListener('click', (e) => { e.stopPropagation(); mmDoSuspend() })
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'mm-suspend mm-suspend-cancel'
  cancel.textContent = t('common.cancel')
  cancel.addEventListener('click', (e) => { e.stopPropagation(); mmResetAside() })
  box.replaceChildren(text, ok, cancel)
}

async function mmDoSuspend() {
  if (mmBusy || mmSuspendBusy || mmQueue.length === 0) return
  const idx = mmClampIndex()
  const current = mmQueue[idx]
  if (!current) return
  const seq = mmRefreshSeq
  mmSuspendBusy = true
  const cardEl = mmEl('mm-card')
  try {
    await ctx.invoke('suspendReviewCard', current.id, true)
    if (seq !== mmRefreshSeq) return
    cardEl.classList.add('mm-out')
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    await new Promise((r) => setTimeout(r, reduce ? 0 : 140))
    if (seq !== mmRefreshSeq) {
      cardEl.classList.remove('mm-out')
      return
    }
    const removeIdx = mmQueue[idx] && mmQueue[idx].id === current.id
      ? idx
      : mmQueue.findIndex((item) => item && item.id === current.id)
    if (removeIdx >= 0) {
      mmQueue.splice(removeIdx, 1)
      mmIndex = Math.min(removeIdx, Math.max(0, mmQueue.length - 1))
    } else {
      mmClampIndex()
    }
    // ⚠️ 分母也要 -1：挂起的卡不是"复习完成"，但它确实离开了今天的队列。
    //    不减的话进度条永远到不了 100%（用户会以为还有卡没刷）。
    mmStartCount = Math.max(0, mmStartCount - 1)
    mmResetAside()
    // 挂起同样让该分类的「今日待复习」−1（标签栏重绘）；它不计入掌握率
    try {
      const tg = await ctx.invoke('getReviewTagStats', ctx.syncToday())
      if (seq !== mmRefreshSeq) return
      if (Array.isArray(tg)) mmTags = tg.filter((x) => x && x.tag)
    } catch { /* 统计失败不影响挂起主流程 */ }
    if (seq !== mmRefreshSeq) return
    mmRenderTagbar()
    if (mmQueue.length === 0) {
      await mmLoadBrowsePool()
      if (seq !== mmRefreshSeq) return
    }
    const nextStats = await ctx.invoke('getReviewStats', ctx.syncToday())
    if (seq !== mmRefreshSeq) return
    mmRenderStats(nextStats)
    if (mmQueue.length === 0) await mmRefresh()
    else mmRenderCard()
    if (seq !== mmRefreshSeq) return
    await mmSuspendedRefresh()
    if (seq !== mmRefreshSeq) return
    showToast(t('review.suspendDoneToast'), 2600)
  } catch (err) {
    cardEl.classList.remove('mm-out')
    mmResetAside()
    if (seq === mmRefreshSeq) setStatus(t('review.suspendFailed', { msg: err.message }), 'error')
  } finally {
    mmSuspendBusy = false
  }
}

async function mmSuspendedRefresh() {
  try {
    const list = await ctx.invoke('listSuspendedReviewCards')
    mmSuspendedCount = Array.isArray(list) ? list.length : 0
  } catch {
    mmSuspendedCount = 0
  }
  mmSyncSuspendEntry()
  return mmSuspendedCount
}

function mmSyncSuspendEntry() {
  const btn = mmEl('mm-suspend-entry')
  const num = mmEl('mm-suspend-entry-num')
  if (num) num.textContent = String(mmSuspendedCount)
  if (btn) btn.classList.toggle('hidden', mmSuspendedCount <= 0)
}

async function mmOpenSuspended() {
  const box = mmEl('mm-suspended')
  if (!box) return
  box.classList.remove('hidden')
  await mmRenderSuspendedList()
}

function mmCloseSuspended() {
  const box = mmEl('mm-suspended')
  if (box) box.classList.add('hidden')
}

let mmSuspendedListSeq = 0

async function mmRenderSuspendedList() {
  const list = mmEl('mm-suspended-list')
  const countEl = mmEl('mm-suspended-count')
  if (!list) return
  const seq = mmRefreshSeq
  const listSeq = ++mmSuspendedListSeq
  let cards = []
  try {
    cards = await ctx.invoke('listSuspendedReviewCards')
  } catch (err) {
    if (listSeq !== mmSuspendedListSeq || seq !== mmRefreshSeq) return
    setStatus(t('review.suspendedLoadFailed', { msg: err.message }), 'error')
  }
  if (listSeq !== mmSuspendedListSeq || seq !== mmRefreshSeq) return
  cards = Array.isArray(cards) ? cards : []
  mmSuspendedCount = cards.length
  if (countEl) countEl.textContent = String(cards.length)
  mmSyncSuspendEntry()
  if (cards.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'mm-suspended-empty'
    empty.textContent = t('review.suspendedEmpty')
    list.replaceChildren(empty)
    return
  }
  const frag = document.createDocumentFragment()
  for (const c of cards) {
    const item = document.createElement('div')
    item.className = 'mm-susp-item'
    const main = document.createElement('div')
    main.className = 'mm-susp-item-main'
    const q = document.createElement('div')
    q.className = 'mm-susp-item-q'
    q.textContent = c.question || t('review.suspendedNoBody')
    const meta = document.createElement('div')
    meta.className = 'mm-susp-item-meta'
    const badge = document.createElement('span')
    badge.className = 'mm-susp-badge'
    badge.textContent = t('review.suspendedBadge')
    const dateSpan = document.createElement('span')
    dateSpan.textContent = t('review.suspendedMeta', { date: c.recordDate, n: c.reviewCount || 0 })
    meta.appendChild(badge)
    meta.appendChild(dateSpan)
    if (c.suspendedAt) {
      const at = document.createElement('span')
      at.textContent = t('review.suspendedAt', { date: String(c.suspendedAt).slice(0, 10) })
      meta.appendChild(at)
    }
    main.appendChild(q)
    main.appendChild(meta)
    const restore = document.createElement('button')
    restore.type = 'button'
    restore.className = 'mm-susp-restore'
    restore.textContent = t('review.suspendedRestore')
    restore.addEventListener('click', (e) => { e.stopPropagation(); mmRestoreCard(c, restore) })
    item.appendChild(main)
    item.appendChild(restore)
    frag.appendChild(item)
  }
  list.replaceChildren(frag)
}

async function mmRestoreCard(card, btn) {
  if (btn) btn.disabled = true
  try {
    await ctx.invoke('suspendReviewCard', card.id, false)
    showToast(t('review.suspendedRestoredToast'), 2400)
    await mmRenderSuspendedList()
    await mmRefresh() // 队列与统计同步刷新（若该卡今天到期，会立刻回到队列）
    if (mmSuspendedCount === 0) mmCloseSuspended()
  } catch (err) {
    if (btn) btn.disabled = false
    setStatus(t('review.suspendedRestoreFailed', { msg: err.message }), 'error')
  }
}

function mmRatingToast(rating, res) {
  const label = rating === 1 ? t('review.rateAgain') : rating === 2 ? t('review.rateHard') : t('review.rateGood')
  if (!res) return t('review.rateToastPlain', { label })
  const grad = res.state === 'mastered' ? t('review.rateToastGrad') : ''
  return t('review.rateToastNext', { label, date: res.dueDate, days: res.intervalDays, grad })
}

function mmFreeRatingToast(rating) {
  const label = rating === 1 ? t('review.rateAgain') : rating === 2 ? t('review.rateHard') : t('review.rateGood')
  return t('review.rateToastFree', { label })
}

async function mmStartFreeReview() {
  if (mmBusy) return
  const seq = mmRefreshSeq
  mmBusy = true
  try {
    const cards = await ctx.invoke('getFreeReviewCards', 10)
    if (seq !== mmRefreshSeq) return
    const list = Array.isArray(cards) ? cards : []
    if (list.length === 0) {
      showToast(t('review.freeEmptyToast'))
      return
    }
    mmFreeMode = true
    mmBrowseMode = false
    mmQueue = list
    mmIndex = 0
    mmStartCount = list.length // 进度条以本批为基准
    mmEl('mm-progress-fill').style.width = '0%'
    mmRenderCard()
    mmRenderStats(mmStats || { due: list.length })
    console.log(`[记忆复习] 进入自由复习：随机载入 ${list.length} 张`)
  } catch (err) {
    if (seq === mmRefreshSeq) setStatus(t('review.freeLoadFailed', { msg: err.message }), 'error')
  } finally {
    mmBusy = false
  }
}

async function mmExitFree() {
  if (mmBusy) return
  mmFreeMode = false
  mmQueue = []
  mmIndex = 0
  mmStartCount = 0
  console.log('[记忆复习] 退出自由复习')
  await mmRefresh() // 重新拉一次：期间可能正好有新卡到期
}

function mmOnKeydown(e) {
  if (!mmVisible()) return
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (e.isComposing || e.keyCode === 229) return
  const isEditableTag = (el) => Boolean(
    el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
  )
  const isVisibleEditable = (el) => Boolean(
    isEditableTag(el) && typeof el.getClientRects === 'function' && el.getClientRects().length > 0
  )
  if (isEditableTag(e.target) || isVisibleEditable(document.activeElement)) return
  const lb = document.getElementById('lightbox')
  if (lb && !lb.classList.contains('hidden')) return
  if (document.querySelector('.modal-mask:not(.hidden), .day-drill-mask, .ac-mask, .update-release-mask:not(.hidden), #lock-screen:not(.hidden), #search-results:not(.hidden), .cal-panel:not(.hidden), .dd-menu:not(.hidden), #cat-popover:not(.hidden), .ai-menu-panel.is-open')) return
  if (isMmTagDropdownOpen()) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeMmTagDropdown()
    } else if (e.key === ' ') {
      e.preventDefault()
    }
    return
  }
  // v76.28：「已挂起」面板打开时，键盘只认 Esc（关面板），其余键位一律不下发 ——
  // 否则用户看着面板按空格/1/2/3 会悄悄改掉背后那张卡的复习状态。
  const suspPanel = mmEl('mm-suspended')
  if (suspPanel && !suspPanel.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      e.preventDefault()
      mmCloseSuspended()
    }
    return
  }
  if (mmQueue.length === 0 || mmBusy || mmSuspendBusy) return

  // v76.96.0：空格键**不做任何事**（长文阅读时按空格只滚动，不会跳卡/误打分）
  if (e.key === 'ArrowRight') { e.preventDefault(); mmCycle(1); return }
  if (e.key === 'ArrowLeft') { e.preventDefault(); mmCycle(-1); return }
  // 单面直出 → 数字键随时可打分，不需要先翻面
  if (e.key === '1' || e.key === '2' || e.key === '3') {
    e.preventDefault()
    mmRate(Number(e.key))
  }
}

function mmBindEvents() {
  const card = mmEl('mm-card')
  if (!card) return

  // v76.1 移动端沉浸式返回按钮：切回今日复盘并恢复全局底部导航
  const mobileBack = document.getElementById('mm-mobile-back')
  if (mobileBack) {
    mobileBack.addEventListener('click', () => {
      ctx.switchTab('main')
      // v76.13：手机端退出沉浸复习 → 回「今日复盘」主页并恢复底部导航
      if (typeof window.__setMobileView === 'function') window.__setMobileView('home')
    })
  }

  // v76.96.0：点卡片空白处不做任何事（图片走灯箱、文字可选中、代码可滚）
  card.addEventListener('click', (e) => {
    if (e.target.closest('.mm-thumb')) return
  })
  // 结算卡两个出口
  // v76.96.1：结算卡下线 → 换成纯浏览模式的「上一张 / 下一张」（与 ←/→ 同一套 mmCycle）
  const prevBtn = mmEl('mm-btn-prev')
  if (prevBtn) prevBtn.addEventListener('click', (e) => { e.stopPropagation(); mmCycle(-1) })
  const nextBtn = mmEl('mm-btn-next')
  if (nextBtn) nextBtn.addEventListener('click', (e) => { e.stopPropagation(); mmCycle(1) })
  // 卡片不再响应 Enter（没有翻面动作）
  for (const btn of document.querySelectorAll('.mm-rate')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      mmRate(Number(btn.dataset.rating))
    })
  }
  // v75.1 完成态出口：提前复习一批 / 退出自由复习
  const browseBtn = mmEl('mm-browse')
  if (browseBtn) browseBtn.addEventListener('click', () => mmStartFreeReview())
  window.__mmStartFreeReview = mmStartFreeReview
  const exitBtn = mmEl('mm-free-exit')
  if (exitBtn) exitBtn.addEventListener('click', () => mmExitFree())

  // ---- v76.28「不再复习 / 挂起」闭环 ----
  // 背面辅助操作行里的按钮是 JS 重建的（见 mmResetAside），所以必须在这里落一次初始化
  mmResetAside()
  const suspEntry = mmEl('mm-suspend-entry')
  if (suspEntry) suspEntry.addEventListener('click', () => mmOpenSuspended())

  // v1.0 (G2)：#mm-tagbar 已升级为纵向悬浮列表（overflow-y: auto），
  // 移除旧版横向滚轮劫持，恢复原生平滑纵向滚轮滚动
  const suspClose = mmEl('mm-suspended-close')
  if (suspClose) suspClose.addEventListener('click', () => mmCloseSuspended())
  // 点背幕（面板自身之外的区域）也关掉 —— 符合"轻面板"的直觉。
  // ⚠️ ::before 伪元素不产生独立事件目标，点在背幕上时 e.target 就是面板元素本身。
  const suspPanel = mmEl('mm-suspended')
  if (suspPanel) {
    suspPanel.addEventListener('click', (e) => {
      if (e.target === suspPanel) mmCloseSuspended()
    })
  }

  window.addEventListener('keydown', mmOnKeydown)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mmBindEvents)
} else {
  mmBindEvents()
}

  const api = {
    mmRenderTagbar,
    mmResetAside,
    mmSyncFreeUI,
    mmSyncSuspendEntry,
    get mmQueue() { return mmQueue },
    set mmQueue(v) { mmQueue = Array.isArray(v) ? v : []; mmIndex = 0 },
    get mmIndex() { return mmClampIndex() },
    mmRenderCard,
    mmRenderSuspendedList,
    get mmInited() { return mmInited },
    set mmInited(v) { mmInited = v },
    mmRefresh,
    onExportOfflinePack,
    openOfflineImport,
    onConfirmOfflineImport,
    onPickOfflineJson,
    get offlineImportPayload() { return offlineImportPayload },
    set offlineImportPayload(v) { offlineImportPayload = v },
    bindOfflineDrop,
    onOfflineLogsMerged,
    onResetToTodayReview,
    isMmTagDropdownOpen,
    closeMmTagDropdown,
    syncReviewTopbarBackdrop,
    setReviewFocusMode,
    enterMemory,
    get reviewTopbarHovering() { return reviewTopbarHovering },
    set reviewTopbarHovering(v) { reviewTopbarHovering = v },
    isReviewTopbarLocked,
    scheduleReviewTopbarHide,
    REVIEW_TOPBAR_HIDE_MS,
    get lastLightboxCloseTime() { return lastLightboxCloseTime },
    set lastLightboxCloseTime(v) { lastLightboxCloseTime = v },
    get lbCoolingTimer() { return lbCoolingTimer },
    set lbCoolingTimer(v) { lbCoolingTimer = v },
    get hasHoverPointer() { return hasHoverPointer },
    set hasHoverPointer(v) { hasHoverPointer = v },
    get lastHoverPointerX() { return lastHoverPointerX },
    set lastHoverPointerX(v) { lastHoverPointerX = v },
    get lastHoverPointerY() { return lastHoverPointerY },
    set lastHoverPointerY(v) { lastHoverPointerY = v }
  }
  registerActions({
    mmRenderTagbar: api.mmRenderTagbar,
    mmResetAside: api.mmResetAside,
    mmSyncFreeUI: api.mmSyncFreeUI,
    mmSyncSuspendEntry: api.mmSyncSuspendEntry,
    mmRenderCard: api.mmRenderCard,
    mmRenderSuspendedList: api.mmRenderSuspendedList,
    mmRefresh: api.mmRefresh,
    onExportOfflinePack: api.onExportOfflinePack,
    openOfflineImport: api.openOfflineImport,
    onConfirmOfflineImport: api.onConfirmOfflineImport,
    onPickOfflineJson: api.onPickOfflineJson,
    bindOfflineDrop: api.bindOfflineDrop,
    onOfflineLogsMerged: api.onOfflineLogsMerged,
    onResetToTodayReview: api.onResetToTodayReview,
    isMmTagDropdownOpen: api.isMmTagDropdownOpen,
    closeMmTagDropdown: api.closeMmTagDropdown,
    syncReviewTopbarBackdrop: api.syncReviewTopbarBackdrop,
    setReviewFocusMode: api.setReviewFocusMode,
    enterMemory: api.enterMemory,
    isReviewTopbarLocked: api.isReviewTopbarLocked,
    scheduleReviewTopbarHide: api.scheduleReviewTopbarHide
  })
  return api
}
