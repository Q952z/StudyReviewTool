// ============================================================================
// src/renderer/src/modules/features/mindmapBridge.js
// 导图布局下拉、3× 缩略图 LRU 预热、导图全屏与切日、PNG 导出、历史顶栏合流与承托线交互
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { tTag, tCategory, t, isEnglish, formatMonthShort } from '../../i18n.js'
import { $, escapeHtml, reportRuntimeError, setStatus } from '../core/domUtils.js'
import { expectedMindmapSnapshot, getMindmapRenderKey, prewarmMindmapThumbs, getMindmapThumbCacheStats, inspectMindmapTreeMetrics, renderMindmap as renderMarkmapDefault, resetMindmap as resetMarkmapDefault, refitMindmap as refitMarkmapDefault, getMindmapLevelState as getMarkmapLevelStateDefault, setMindmapLevel as setMarkmapLevelDefault, expandActiveBranch as expandMarkmapActiveBranchDefault, getActiveBranchState as getMarkmapActiveBranchDefault, setActiveBranchByLabel as setMarkmapActiveBranchByLabelDefault, setMindmapJumpHandler as setMarkmapJumpHandlerDefault, handleMindmapArrowFold as handleMarkmapArrowFoldDefault } from '../../mindmap.js'
import { icon } from '../../icons.js'
import { closeAllDropdowns, closeDatePicker, notifyFloatingOpen } from '../../ui.js'
import { hasCustomMindmap, destroyCustomMindmap, renderCustomMindmap, refitCustomMindmap, getCustomMindmapLevelState, setCustomMindmapLevel, expandCustomActiveBranch, getCustomActiveBranchState, setCustomActiveBranchByLabel, setCustomMindmapJumpHandler, handleCustomMindmapArrowFold } from '../../mindmapLayouts.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'

export function createMindmapBridgeModule(ctx) {

let lastMindmapReviewDate = ''

if (document.body) {
  delete document.body.dataset.mmLineJump
}

function resolveCanonicalMindmapBranch(label, depth = 1) {
  const rawInput = String(label || '').trim()
  const key = rawInput.toLowerCase()
  if (!key) return { name: rawInput, kind: depth >= 2 ? 'tag' : 'cat' }
  const pools = [ctx.dayRecords, ctx.historyRecords, ctx.reviewSource && ctx.reviewSource.records]
  let matchedTagName = ''
  let matchedCatName = ''
  const matchTag = (raw) => {
    const s = String(raw || '').trim()
    if (!s) return false
    return s.toLowerCase() === key || String(tTag(s) || '').trim().toLowerCase() === key
  }
  const matchCat = (raw) => {
    const s = String(raw || '').trim()
    if (!s) return false
    return s.toLowerCase() === key || String(tCategory(s) || '').trim().toLowerCase() === key
  }
  const walkPoints = (pts) => {
    for (const p of pts || []) {
      if (!p) continue
      if (!matchedTagName && matchTag(p.tag)) matchedTagName = String(p.tag).trim()
      if (!matchedCatName && matchCat(p.category)) matchedCatName = String(p.category).trim()
      if (Array.isArray(p.children) && p.children.length) walkPoints(p.children)
    }
  }
  for (const list of pools) {
    if (!Array.isArray(list)) continue
    for (const r of list) {
      if (!r) continue
      if (!matchedTagName && matchTag(r.manual_tag)) matchedTagName = String(r.manual_tag).trim()
      if (!matchedCatName && matchCat(r.manual_category)) matchedCatName = String(r.manual_category).trim()
      if (Array.isArray(r.points) && r.points.length) walkPoints(r.points)
    }
  }
  if (!matchedCatName && Array.isArray(ctx.categoryCandidates)) {
    const hitCat = ctx.categoryCandidates.find((c) => matchCat(c))
    if (hitCat) matchedCatName = String(hitCat).trim()
  }
  if (matchedTagName && !matchedCatName) return { name: matchedTagName, kind: 'tag' }
  if (matchedCatName && !matchedTagName) return { name: matchedCatName, kind: 'cat' }
  if (matchedTagName && matchedCatName) {
    return depth >= 2 ? { name: matchedTagName, kind: 'tag' } : { name: matchedCatName, kind: 'cat' }
  }
  return { name: rawInput, kind: depth >= 2 ? 'tag' : 'cat' }
}

let mmUnderlineJumpHostsBound = false

function ensureMindmapUnderlineJumpCapture() {
  if (mmUnderlineJumpHostsBound) return
  mmUnderlineJumpHostsBound = true

  // 1) 今日复盘导图（#mindmap-card）：悬停微放大仅限承托线 + 统一平移防误触 + 左键精准跳转
  const todayHost = document.querySelector('#mindmap-card')
  if (todayHost) {
    todayHost.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return
      todayHost.__mmDown = { x: ev.clientX, y: ev.clientY, moved: false }
    }, true)
    todayHost.addEventListener('pointermove', (ev) => {
      const d = todayHost.__mmDown
      if (!d || d.moved) return
      if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) d.moved = true
    }, true)
    todayHost.addEventListener('pointerup', () => {
      const d = todayHost.__mmDown
      if (d && d.moved) todayHost.__mmLastPanTs = Date.now()
      todayHost.__mmDown = null
    }, true)

    // 悬停严格收窄：默认 right 布局仅在鼠标直接悬停承托线热区且开关开启时放行微亮，正文区绝不触发；
    // v1.0：仅对当前直接命中的单个节点挂 .mm-direct-line-hot，避免整条祖先链承托线一起变粗
    const clearDirectLineHot = (svgRoot) => {
      if (!svgRoot) return
      for (const el of svgRoot.querySelectorAll('.mm-direct-line-hot')) el.classList.remove('mm-direct-line-hot')
    }
    todayHost.addEventListener(
      'mouseover',
      (e) => {
        const t = e && e.target
        if (!t || typeof t.closest !== 'function') return
        const defaultSvg = t.closest('svg.markmap:not(.mm-custom-layout)')
        if (!defaultSvg) return
        const hitLane = t.closest('line.mm-node-hit')
        const directLine = t.closest('g.markmap-node > line')
        const onLine = Boolean(hitLane || directLine)
        if (!onLine) {
          for (const el of defaultSvg.querySelectorAll('.mm-chain-hot')) el.classList.remove('mm-chain-hot')
          clearDirectLineHot(defaultSvg)
          e.stopImmediatePropagation()
          return
        }
        let targetNode = directLine ? directLine.closest('g.markmap-node') : null
        if (!targetNode && hitLane) {
          const p = hitLane.getAttribute('data-path') || ''
          if (p) targetNode = defaultSvg.querySelector(`g.markmap-node[data-path="${p.replace(/"/g, '\\"')}"]`)
        }
        clearDirectLineHot(defaultSvg)
        const isBranchTarget = Boolean(
          targetNode &&
          targetNode.querySelector(':scope > foreignObject .mm-branch') &&
          !targetNode.querySelector(':scope > foreignObject [data-rec], :scope > foreignObject .mm-text')
        )
        const isNonClickableRoot = !isBranchTarget
        if (isNonClickableRoot) {
          for (const el of defaultSvg.querySelectorAll('.mm-chain-hot')) el.classList.remove('mm-chain-hot')
          e.stopImmediatePropagation()
          return
        }
        targetNode.classList.add('mm-direct-line-hot')
      },
      true
    )
    todayHost.addEventListener(
      'mouseout',
      (e) => {
        const t = e && e.target
        if (!t || typeof t.closest !== 'function') return
        const defaultSvg = t.closest('svg.markmap:not(.mm-custom-layout)')
        if (!defaultSvg) return
        if (t.closest('line.mm-node-hit, g.markmap-node > line')) {
          const rel = e.relatedTarget
          if (!rel || typeof rel.closest !== 'function' || !rel.closest('line.mm-node-hit, g.markmap-node > line')) {
            clearDirectLineHot(defaultSvg)
          }
        }
      },
      true
    )
    todayHost.addEventListener('mouseleave', () => {
      const defaultSvg = todayHost.querySelector('svg.markmap:not(.mm-custom-layout)')
      clearDirectLineHot(defaultSvg)
    })

    todayHost.addEventListener(
      'click',
      (e) => {
        if (e.button && e.button !== 0) return
        const t = e && e.target
        if (!t || typeof t.closest !== 'function') return
        if (t.closest('.mm-fold-btn, .mm-fold-wrap, .mml-toggle, g.markmap-node > circle, .mm-image, .mm-file-chip, a, code, button, .mm-layout-picker')) {
          return
        }
        const selection = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
        if (selection && !selection.isCollapsed && selection.toString().trim()) return
        if (todayHost.__mmLastPanTs && Date.now() - todayHost.__mmLastPanTs < 250) return

        // 1a) 自定义布局（balanced / org）：精准命中 .mml-underline-hit
        const customSvg = t.closest('svg.mm-custom-layout')
        if (customSvg) {
          if (customSvg.__mmlLastPanTs && Date.now() - customSvg.__mmlLastPanTs < 250) return
          let hitLine = t.closest('line.mml-underline-hit, line.mml-underline')
          let nodeG = hitLine ? hitLine.closest('g.mml-node') : null
          if (!nodeG && typeof e.clientX === 'number' && typeof e.clientY === 'number' && !t.closest('.mm-text, .mm-branch, p, pre')) {
            const stack = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(e.clientX, e.clientY) || [] : []
            for (const el of stack) {
              const hl = el && el.closest ? el.closest('line.mml-underline-hit, line.mml-underline') : null
              if (hl) {
                hitLine = hl
                nodeG = hl.closest('g.mml-node')
                break
              }
            }
          }
          if (!nodeG) return
          const branchLabel = (nodeG.getAttribute('data-branch-label') || '').trim()
          const depth = Number(nodeG.getAttribute('data-branch-depth') || nodeG.getAttribute('data-depth') || 1)
          if (branchLabel) {
            e.preventDefault()
            e.stopImmediatePropagation()
            const target = resolveCanonicalMindmapBranch(branchLabel, depth)
            ctx.dashboardMod.drillDownToHistoryMindmap(target.name, target.kind, { mode: 'all' })
          }
          return
        }

        // 1b) 默认向右逻辑图（markmap.js 0 改动）：仅在祖先捕获层抢先接管分类/标签分支承托线（含单标签根）
        const defaultSvg = t.closest('svg.markmap:not(.mm-custom-layout)')
        if (!defaultSvg) return
        let lane = t.closest('line.mm-node-hit')
        let directLine = t.closest('g.markmap-node > line')
        if (!lane && !directLine && typeof e.clientX === 'number' && typeof e.clientY === 'number' && !t.closest('.mm-text, .mm-branch, p, pre')) {
          const stack = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(e.clientX, e.clientY) || [] : []
          for (const el of stack) {
            if (!el || typeof el.closest !== 'function') continue
            lane = el.closest('line.mm-node-hit')
            if (lane) break
            directLine = el.closest('g.markmap-node > line')
            if (directLine) break
          }
        }
        if (!lane && !directLine) return
        const nodePath = lane
          ? lane.getAttribute('data-path') || ''
          : directLine && directLine.parentElement
            ? directLine.parentElement.getAttribute('data-path') || ''
            : ''
        const nodeG = nodePath ? defaultSvg.querySelector(`g.markmap-node[data-path="${nodePath}"]`) : null
        if (!nodeG) return
        // v1.0：单条记录承托线彻底纯阅读静默，不再触发左侧卡片定位
        if (nodeG.querySelector(':scope > foreignObject [data-rec], :scope > foreignObject .mm-text')) {
          e.stopImmediatePropagation()
          return
        }
        const branchEl = nodeG.querySelector(':scope > foreignObject .mm-branch')
        const branchLabel = String((branchEl && branchEl.textContent) || '').trim()
        const depth = Number(nodeG.getAttribute('data-depth') || 0)
        if (!branchLabel) return
        e.preventDefault()
        e.stopImmediatePropagation()
        const target = resolveCanonicalMindmapBranch(branchLabel, depth)
        ctx.dashboardMod.drillDownToHistoryMindmap(target.name, target.kind, { mode: 'all' })
      },
      true
    )
  }

  // 2) 历史回顾导图（#history-mindmap-pane）：彻底停用左键承托线跳转与悬停微亮，100% 保留右键编辑
  const historyHost = document.querySelector('#history-mindmap-pane')
  if (historyHost) {
    historyHost.addEventListener(
      'mouseover',
      (e) => {
        const t = e && e.target
        if (!t || typeof t.closest !== 'function') return
        const defaultSvg = t.closest('svg.markmap:not(.mm-custom-layout)')
        if (!defaultSvg) return
        for (const el of defaultSvg.querySelectorAll('.mm-chain-hot')) el.classList.remove('mm-chain-hot')
        e.stopImmediatePropagation()
      },
      true
    )
    historyHost.addEventListener(
      'click',
      (e) => {
        if (e.button && e.button !== 0) return
        const t = e && e.target
        if (!t || typeof t.closest !== 'function') return
        if (t.closest('.mm-fold-btn, .mm-fold-wrap, .mml-toggle, g.markmap-node > circle, .mm-image, .mm-file-chip, a, code, button, .mm-layout-picker')) {
          return
        }
        const defaultSvg = t.closest('svg.markmap:not(.mm-custom-layout)')
        if (!defaultSvg) return
        if (t.closest('line.mm-node-hit, g.markmap-node > line')) {
          e.stopImmediatePropagation()
        }
      },
      true
    )
  }
}

function verifyMindmapFreshness(attempt = 0) {
  const container = $('#mindmap-container')
  if (!container || !container.querySelector('svg')) return
  // v1.0：回顾态容器里渲染的是「另一天」的 markdown，拿今天的快照去比必然误报
  if (ctx.reviewSource) return
  let snap
  try {
    snap = expectedMindmapSnapshot(ctx.currentDate, ctx.dayRecords, mindmapFilter, 'compact')
  } catch (err) {
    return // 快照算不出来（数据形态异常）时不误报，交给别的路径暴露
  }
  const rendered = getMindmapRenderKey(container)
  if (rendered === null) return // 没渲染过（空数据 / 刚清空），无从比较
  if (rendered === snap.md) return // 完全一致 —— 导图渲染的就是当前数据
  const brief =
    '渲染=' + String(rendered).length + 'B / 当前=' + String(snap.md).length + 'B'
  if (attempt === 0) {
    console.warn('[学习复盘工具] 导图渲染的数据与当前数据不一致（第 1 轮观察）：', brief)
    setTimeout(() => verifyMindmapFreshness(1), 700)
    return
  }
  if (attempt === 1) {
    console.warn('[学习复盘工具] 仍不一致，强制重建导图：', brief)
    resetMindmap(container)
    ctx.markMindmapDirty()
    renderMindmapView()
    setTimeout(() => verifyMindmapFreshness(2), 900)
    return
  }
  reportRuntimeError(t('today.mindmapSyncMismatch', { brief }))
}

let mindmapVerifyTimer = null

function scheduleMindmapVerify() {
  clearTimeout(mindmapVerifyTimer)
  mindmapVerifyTimer = setTimeout(() => verifyMindmapFreshness(), 900)
}

function renderMindmapView() {
  // v76.43：mindmapForceNext 由「记录变更后的级联同步」置位 —— 本次渲染强制重新解析并
  //   全量渲染（绕过 mindmap.js 的"同数据跳过重绘"），视野由那边原样保留。
  const force = ctx.mindmapForceNext
  ctx.mindmapForceNext = false
  // v1.0：回顾态渲染「另一天」的记录（日期也要传那天的，markdown 根节点写的是它的日期）。
  //   ⛔ 只换导图数据源，不碰 currentDate / dayRecords —— 保存目标日期始终是今天。
  const reviewing = !!(ctx.reviewSource && ctx.reviewSource.records && ctx.reviewSource.records.length)
  const srcDate = reviewing ? ctx.reviewSource.date : ctx.currentDate
  const srcRecords = reviewing ? ctx.reviewSource.records : ctx.dayRecords
  renderMindmap($('#mindmap-container'), srcDate, srcRecords, mindmapFilter, 'compact', null, force)
}

const MM_PREWARM_RECENT_DAYS = []

let mmPrewarmTimer = null

let mmPrewarmIdleHandle = null

function shiftYmdByDays(ymd, deltaDays) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ''
  const [y, m, d] = ymd.split('-').map(Number)
  return ctx.formatDate(new Date(y, m - 1, d + deltaDays))
}

function collectRecordImages(records) {
  const out = []
  if (!Array.isArray(records)) return out
  for (const r of records) {
    const imgs = r && Array.isArray(r.images) ? r.images : []
    for (const fn of imgs) {
      if (typeof fn === 'string' && fn.trim()) out.push(fn.trim())
    }
  }
  return out
}

function runIdlePrewarm(fn) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    mmPrewarmIdleHandle = window.requestIdleCallback(() => {
      mmPrewarmIdleHandle = null
      fn()
    }, { timeout: 1200 })
  } else {
    mmPrewarmIdleHandle = setTimeout(() => {
      mmPrewarmIdleHandle = null
      fn()
    }, 120)
  }
}

function scheduleAdjacentMindmapThumbPrewarm(anchorDate, currentRecs = null) {
  if (!anchorDate || !/^\d{4}-\d{2}-\d{2}$/.test(anchorDate)) return
  // 先把当前日及近期常看日登记进最近 5 日 LRU
  const idx = MM_PREWARM_RECENT_DAYS.indexOf(anchorDate)
  if (idx >= 0) MM_PREWARM_RECENT_DAYS.splice(idx, 1)
  MM_PREWARM_RECENT_DAYS.unshift(anchorDate)
  if (MM_PREWARM_RECENT_DAYS.length > 5) MM_PREWARM_RECENT_DAYS.length = 5

  // 当前日图片立即排队预热（供切布局/全屏秒出）
  const curImgs = collectRecordImages(currentRecs)
  if (curImgs.length > 0) prewarmMindmapThumbs(curImgs)

  if (mmPrewarmTimer) clearTimeout(mmPrewarmTimer)
  if (mmPrewarmIdleHandle != null) {
    if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      try { window.cancelIdleCallback(mmPrewarmIdleHandle) } catch {}
    } else {
      clearTimeout(mmPrewarmIdleHandle)
    }
    mmPrewarmIdleHandle = null
  }
  mmPrewarmTimer = setTimeout(() => {
    mmPrewarmTimer = null
    runIdlePrewarm(async () => {
      try {
        const today = ctx.syncToday()
        const start = shiftYmdByDays(anchorDate, -6)
        const rawEnd = shiftYmdByDays(anchorDate, 6)
        const end = rawEnd && rawEnd > today ? today : rawEnd
        const imgs = []
        if (start && end && start <= end) {
          const rangeRecs = await ctx.invoke('getRangeRecords', start, end)
          imgs.push(...collectRecordImages(rangeRecs))
        }
        // 补充窗口外的最近访问日（最多 5 日内不在 ±6 天窗口者）
        for (const d of MM_PREWARM_RECENT_DAYS) {
          if (d && (d < start || d > end)) {
            try {
              const recs = await ctx.invoke('getDayRecords', d)
              imgs.push(...collectRecordImages(recs))
            } catch {}
          }
        }
        if (imgs.length > 0) prewarmMindmapThumbs(imgs)
      } catch {
        /* 后台静默预热异常不影响前台交互 */
      }
    })
  }, 300)
}

function scheduleHistoryMindmapThumbPrewarm(records) {
  const imgs = collectRecordImages(records)
  if (!imgs.length) return
  runIdlePrewarm(() => prewarmMindmapThumbs(imgs))
}

if (typeof window !== 'undefined') {
  window.__getMindmapThumbCacheStats = getMindmapThumbCacheStats
}

async function resolveMindmapReview(isToday) {
  ctx.reviewSource = null
  hideReviewBadge()
  // 非今天（历史日期）：即使 0 条，也不替用户翻别人的导图
  if (!isToday) return
  // 今天已有记录 → 看自己的；或用户已经点掉 → 保持空白
  if (ctx.dayRecords.length > 0 || ctx.todayReviewDismissed) return
  // ⛔ 输入框已经聚焦 / 已有内容 → 用户显然正在写今天，绝不能把「别的一天」塞到他眼前。
  //   这一条同时兜住一个隐蔽竞态：焦点本来就在输入框里时再调 .focus() 不会触发 focus 事件，
  //   dismissTodayReview 根本收不到通知（v1.0 实测踩到：切回今天后回顾又冒出来）。
  const reviewTa = document.getElementById('input-text')
  if (reviewTa && (document.activeElement === reviewTa || String(reviewTa.value || '').trim())) {
    ctx.todayReviewDismissed = true
    return
  }

  let prev = null
  try {
    prev = await ctx.invoke('getLatestRecordDateBefore', ctx.currentDate)
  } catch {
    prev = null
  }
  if (!prev || !prev.date) return

  let recs = []
  try {
    recs = (await ctx.invoke('getDayRecords', prev.date)) || []
  } catch {
    recs = []
  }
  if (!Array.isArray(recs) || recs.length === 0) return

  ctx.reviewSource = { date: prev.date, records: recs }
  showReviewBadge(prev.date)
}

function showReviewBadge(dateStr) {
  lastMindmapReviewDate = String(dateStr || '')
  const el = document.getElementById('mindmap-review-badge')
  if (!el) return
  const mmdd = (lastMindmapReviewDate.match(/^(\d{4})-(\d{2})-(\d{2})$/) || [])
  const label = mmdd.length ? mmdd[2] + '-' + mmdd[3] : lastMindmapReviewDate
  const y = new Date(ctx.currentDate + 'T00:00:00')
  y.setDate(y.getDate() - 1)
  const isYesterday = ctx.formatDate(y) === dateStr
  el.textContent = label + (isYesterday ? t('nav.onThisDayYesterday') : t('nav.onThisDayReview'))
  el.classList.remove('hidden')
}

function hideReviewBadge() {
  lastMindmapReviewDate = ''
  const el = document.getElementById('mindmap-review-badge')
  if (!el) return
  el.classList.add('hidden')
  el.textContent = ''
}

function dismissTodayReview() {
  if (!ctx.reviewSource) return
  if (ctx.currentDate !== ctx.appInfo.today) return
  ctx.todayReviewDismissed = true
  ctx.reviewSource = null
  hideReviewBadge()
  ctx.mindmapForceNext = false
  renderMindmapView()
}

let mindmapFullscreen = false

let historyMindmapFullscreen = false

const MM_LAYOUT_KEYS = {
  today: 'studyreview_mm_layout_today',
  history: 'studyreview_mm_layout_history'
}

const MM_LAYOUT_AUTO_MIGRATED_KEY = 'studyreview_mm_layout_auto_migrated_v1'

const MM_VALID_LAYOUTS = new Set(['auto', 'right', 'balanced', 'org'])

const lastMindmapRenderArgs = new WeakMap()

const lastEffectiveMindmapLayouts = {
  today: 'right',
  history: 'right'
}

let mmLayoutAutoMigrated = false

function ensureMindmapAutoLayoutMigrated() {
  if (mmLayoutAutoMigrated) return
  mmLayoutAutoMigrated = true
  try {
    if (localStorage.getItem(MM_LAYOUT_AUTO_MIGRATED_KEY) !== '1') {
      localStorage.removeItem(MM_LAYOUT_KEYS.today)
      localStorage.removeItem(MM_LAYOUT_KEYS.history)
      localStorage.setItem(MM_LAYOUT_AUTO_MIGRATED_KEY, '1')
    }
  } catch {}
}

const MM_LAYOUT_SVGS = {
  auto:
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 2.25L9.3 6.7L13.75 8L9.3 9.3L8 13.75L6.7 9.3L2.25 8L6.7 6.7Z"/></svg>',
  right:
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="3.25" cy="8" r="1.5"/>' +
    '<path d="M4.75 8H13.75M8.25 8V4.25A1.25 1.25 0 0 1 9.5 3H13.75M8.25 8V11.75A1.25 1.25 0 0 0 9.5 13H13.75"/></svg>',
  balanced:
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="1.6"/>' +
    '<path d="M9.6 8H11.5M11.5 8V5.25A1.25 1.25 0 0 1 12.75 4H14M11.5 8V10.75A1.25 1.25 0 0 0 12.75 12H14"/>' +
    '<path d="M6.4 8H4.5M4.5 8V5.25A1.25 1.25 0 0 0 3.25 4H2M4.5 8V10.75A1.25 1.25 0 0 1 3.25 12H2"/></svg>',
  org:
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="8" cy="3.25" r="1.5"/>' +
    '<path d="M8 4.75V13M3 13V9.5A1.5 1.5 0 0 1 4.5 8H11.5A1.5 1.5 0 0 1 13 9.5V13"/></svg>'
}

const MM_LAYOUT_CARET_SVG =
  '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M3 4.5L6 7.5L9 4.5"/></svg>'

function getMindmapLayout(viewKey) {
  ensureMindmapAutoLayoutMigrated()
  const storageKey = MM_LAYOUT_KEYS[viewKey] || MM_LAYOUT_KEYS.today
  try {
    const v = String(localStorage.getItem(storageKey) || 'auto').trim()
    return MM_VALID_LAYOUTS.has(v) ? v : 'auto'
  } catch {
    return 'auto'
  }
}

function resolveEffectiveMindmapLayout(viewKey, records, filterSet = null, opts = null) {
  const pref = getMindmapLayout(viewKey)
  if (pref !== 'auto') {
    lastEffectiveMindmapLayouts[viewKey] = pref
    return pref
  }
  const { topCategoryCount, totalItemCount } = inspectMindmapTreeMetrics(records, filterSet, opts)
  let effective = 'right'
  if (topCategoryCount >= 4) {
    effective = 'balanced'
  } else if (topCategoryCount >= 2 && topCategoryCount <= 3) {
    effective = 'org'
  } else if (totalItemCount >= 9) {
    effective = 'org'
  } else {
    effective = 'right'
  }
  lastEffectiveMindmapLayouts[viewKey] = effective
  return effective
}

function setMindmapLayout(viewKey, layout) {
  ensureMindmapAutoLayoutMigrated()
  const safe = MM_VALID_LAYOUTS.has(layout) ? layout : 'auto'
  const storageKey = MM_LAYOUT_KEYS[viewKey] || MM_LAYOUT_KEYS.today
  try {
    localStorage.setItem(storageKey, safe)
  } catch {}
  syncMindmapLayoutPickerUI(viewKey)
  const container = viewKey === 'history' ? $('#history-mindmap-container') : $('#mindmap-container')
  if (!container) return
  const cached = lastMindmapRenderArgs.get(container)
  if (cached) {
    renderMindmap(container, cached.date, cached.records, cached.filterSet, cached.mode, null, true, cached.opts)
    if (viewKey === 'history') updateMindmapLevelUI()
  }
}

function getLayoutLabels() {
  return {
    trigger: t('mindmap.layoutTrigger'),
    auto: t('mindmap.layoutAuto'),
    right: t('mindmap.layoutRight'),
    balanced: t('mindmap.layoutBalanced'),
    org: t('mindmap.layoutOrg'),
    shortRight: t('mindmap.layoutShortRight'),
    shortBalanced: t('mindmap.layoutShortBalanced'),
    shortOrg: t('mindmap.layoutShortOrg')
  }
}

function closeAllMindmapLayoutMenus(exceptPicker = null) {
  document.querySelectorAll('.mm-layout-picker.is-open').forEach((p) => {
    if (p === exceptPicker) return
    p.classList.remove('is-open')
    const btn = p.querySelector('.mm-layout-btn')
    const menu = p.querySelector('.mm-layout-menu')
    if (btn) btn.setAttribute('aria-expanded', 'false')
    if (menu) menu.classList.add('hidden')
  })
}

function syncMindmapLayoutPickerUI(viewKey) {
  const picker = document.getElementById(`mm-layout-picker-${viewKey}`)
  if (!picker) return
  const active = getMindmapLayout(viewKey)
  const effective = active === 'auto' ? (lastEffectiveMindmapLayouts[viewKey] || 'right') : active
  const labels = getLayoutLabels()
  const btn = picker.querySelector('.mm-layout-btn')
  if (btn) {
    const iconSpan = btn.querySelector('.mm-layout-btn-icon')
    const txtSpan = btn.querySelector('.mm-layout-btn-label')
    const shortLabels = {
      auto: labels.auto,
      right: labels.shortRight,
      balanced: labels.shortBalanced,
      org: labels.shortOrg
    }
    if (iconSpan) iconSpan.innerHTML = MM_LAYOUT_SVGS[active] || MM_LAYOUT_SVGS.auto
    if (txtSpan) txtSpan.textContent = shortLabels[active] || labels.auto
    if (active === 'auto') {
      const tip = t('mindmap.layoutAutoTip', { active: labels[effective] || labels.right })
      btn.title = tip
      btn.setAttribute('aria-label', `${labels.trigger}: ${tip}`)
    } else {
      btn.title = `${labels.trigger}: ${labels[active]}`
      btn.setAttribute('aria-label', `${labels.trigger}: ${labels[active]}`)
    }
    btn.dataset.effectiveLayout = effective
  }
  picker.querySelectorAll('.mm-layout-opt').forEach((opt) => {
    const val = opt.dataset.layout || 'auto'
    const on = val === active
    opt.classList.toggle('is-active', on)
    opt.setAttribute('aria-checked', on ? 'true' : 'false')
    const nameEl = opt.querySelector('.mm-layout-opt-name')
    if (nameEl) nameEl.textContent = labels[val] || ''
  })
}

function refreshMindmapLayoutPickersLocale() {
  syncMindmapLayoutPickerUI('today')
  syncMindmapLayoutPickerUI('history')
}

let mmLayoutGlobalBound = false

function ensureHistoryMindmapToolbarSlot() {
  const row = document.querySelector('.history-toolbar-row')
  if (!row) return null
  let slot = document.getElementById('history-mm-toolbar-controls')
  if (!slot) {
    slot = document.createElement('div')
    slot.id = 'history-mm-toolbar-controls'
    slot.className = 'history-mm-toolbar-controls hidden'
    row.appendChild(slot)
  }
  return slot
}

function syncHistoryMindmapControlsPlacement() {
  const card = document.getElementById('history-mindmap-card')
  const header = card ? card.querySelector(':scope > h2.mindmap-header') : null
  const slot = ensureHistoryMindmapToolbarSlot()
  if (!card || !header || !slot) return
  const isFs = card.classList.contains('fullscreen')
  const picker = document.getElementById('mm-layout-picker-history')
  const btns =
    header.querySelector(':scope > .mindmap-header-btns') ||
    slot.querySelector(':scope > .mindmap-header-btns')

  if (isFs) {
    if (btns && btns.parentNode !== header) header.appendChild(btns)
    if (picker && btns && picker.parentNode !== header) header.insertBefore(picker, btns)
    slot.classList.add('hidden')
  } else {
    if (picker && picker.parentNode !== slot) slot.appendChild(picker)
    if (btns && btns.parentNode !== slot) slot.appendChild(btns)
    slot.classList.toggle('hidden', ctx.historyView !== 'mindmap')
  }
}

function ensureMindmapLayoutPickers() {
  const specs = [
    { viewKey: 'today', headerSel: '#mindmap-card > h2.mindmap-header' },
    { viewKey: 'history', headerSel: '#history-mindmap-card > h2.mindmap-header' }
  ]
  for (const spec of specs) {
    const header = document.querySelector(spec.headerSel)
    const histSlot = spec.viewKey === 'history' ? document.getElementById('history-mm-toolbar-controls') : null
    const btns =
      (header && header.querySelector(':scope > .mindmap-header-btns')) ||
      (histSlot && histSlot.querySelector(':scope > .mindmap-header-btns'))
    if (!header || !btns) continue
    let picker = document.getElementById(`mm-layout-picker-${spec.viewKey}`)
    if (!picker) {
      picker = document.createElement('div')
      picker.id = `mm-layout-picker-${spec.viewKey}`
      picker.className = 'mm-layout-picker'
      picker.dataset.view = spec.viewKey

      const trigger = document.createElement('button')
      trigger.type = 'button'
      trigger.id = `btn-mm-layout-${spec.viewKey}`
      trigger.className = 'btn-ghost mm-layout-btn'
      trigger.setAttribute('aria-haspopup', 'menu')
      trigger.setAttribute('aria-expanded', 'false')
      trigger.innerHTML = `<span class="mm-layout-btn-icon"></span><span class="mm-layout-btn-label"></span><span class="mm-layout-btn-caret" aria-hidden="true">${MM_LAYOUT_CARET_SVG}</span>`

      const menu = document.createElement('div')
      menu.className = 'mm-layout-menu hidden'
      menu.setAttribute('role', 'menu')

      for (const key of ['auto', 'right', 'balanced', 'org']) {
        const opt = document.createElement('button')
        opt.type = 'button'
        opt.className = 'mm-layout-opt'
        opt.dataset.layout = key
        opt.setAttribute('role', 'menuitemradio')
        opt.innerHTML =
          `<span class="mm-layout-opt-icon">${MM_LAYOUT_SVGS[key]}</span>` +
          '<span class="mm-layout-opt-name"></span>' +
          `<span class="mm-layout-opt-check" aria-hidden="true">${icon('check')}</span>`
        opt.addEventListener('click', (e) => {
          e.stopPropagation()
          closeAllMindmapLayoutMenus()
          setMindmapLayout(spec.viewKey, key)
        })
        menu.appendChild(opt)
      }

      trigger.addEventListener('click', (e) => {
        e.stopPropagation()
        if (e.detail > 0) trigger.blur()
        const willOpen = !picker.classList.contains('is-open')
        if (willOpen) {
          closeAllDropdowns()
          closeDatePicker()
          notifyFloatingOpen('mm-layout')
          ctx.closeAIModelDropdown()
          ctx.aiMenuMod.closeActiveAiMenu()
          if (typeof ctx.closeCatPopover === 'function') ctx.closeCatPopover()
          if (typeof ctx.closeDictRowMenu === 'function') ctx.closeDictRowMenu()
        }
        closeAllMindmapLayoutMenus(picker)
        picker.classList.toggle('is-open', willOpen)
        trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false')
        menu.classList.remove('is-flip-up')
        menu.classList.toggle('hidden', !willOpen)
        if (willOpen) {
          const tr = trigger.getBoundingClientRect()
          const mh = menu.offsetHeight || 152
          const spaceBelow = window.innerHeight - tr.bottom - 12
          const spaceAbove = tr.top - 12
          if (spaceBelow < mh && spaceAbove > spaceBelow) {
            menu.classList.add('is-flip-up')
          }
        }
      })

      picker.append(trigger, menu)
      // 严禁放入 .mindmap-header-btns 内部，必须作为其前置兄弟节点挂载以保住 2 按钮门禁
      if (btns.parentNode) btns.parentNode.insertBefore(picker, btns)
      else header.insertBefore(picker, btns)
    }
    syncMindmapLayoutPickerUI(spec.viewKey)
  }
  syncHistoryMindmapControlsPlacement()

  if (!mmLayoutGlobalBound) {
    mmLayoutGlobalBound = true
    document.addEventListener('click', (e) => {
      if (!e.target || !e.target.closest || !e.target.closest('.mm-layout-picker')) {
        closeAllMindmapLayoutMenus()
      }
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.querySelector('.mm-layout-picker.is-open')) {
        e.preventDefault()
        e.stopImmediatePropagation()
        closeAllMindmapLayoutMenus()
      }
    }, true)
    window.addEventListener('ui:floating-open', (e) => {
      const src = String((e && e.detail && e.detail.source) || '')
      if (src !== 'mm-layout') closeAllMindmapLayoutMenus()
    })
  }
}

function viewKeyOfContainer(container) {
  return container && container.id === 'history-mindmap-container' ? 'history' : 'today'
}

function tagMindmapBranchNodes(container) {
  if (!container) return
  const svg = container.querySelector('svg.markmap:not(.mm-custom-layout)')
  if (!svg) return
  const nonClickablePaths = new Set()
  for (const g of svg.querySelectorAll('g.markmap-node')) {
    const isBranch = Boolean(g.querySelector('.mm-branch') && !g.querySelector('[data-rec], .mm-text'))
    g.classList.toggle('mm-is-branch-node', isBranch)
    if (isBranch) g.setAttribute('data-mm-branch', '1')
    else g.removeAttribute('data-mm-branch')
    // v1.0：除分类/标签分支节点外，纯根节点与全部单条记录节点承托线一律纯阅读静默
    if (!isBranch) {
      const dp = g.getAttribute('data-path') || ''
      if (dp) nonClickablePaths.add(dp)
    }
  }
  for (const hit of svg.querySelectorAll('g.mm-node-hits line.mm-node-hit')) {
    const dp = hit.getAttribute('data-path') || ''
    hit.classList.toggle('mm-hit-disabled', Boolean(dp && nonClickablePaths.has(dp)))
  }
}

function ensureMindmapBranchObserver(container) {
  if (!container || container.__mmBranchObs || typeof MutationObserver !== 'function') return
  let scheduled = false
  const obs = new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      tagMindmapBranchNodes(container)
    })
  })
  obs.observe(container, { childList: true, subtree: true })
  container.__mmBranchObs = obs
}

function renderMindmap(container, date, records, filterSet, mode = 'compact', foldLevel = null, force = false, opts = null) {
  if (!container) return
  lastMindmapRenderArgs.set(container, { date, records, filterSet, mode, foldLevel, opts })
  const viewKey = viewKeyOfContainer(container)
  const layout = resolveEffectiveMindmapLayout(viewKey, records, filterSet, opts)
  syncMindmapLayoutPickerUI(viewKey)
  if (layout === 'right') {
    const wasCustom = hasCustomMindmap(container)
    if (wasCustom) {
      // v1.0：双缓冲原子切换 —— 不先清空容器，留旧画布兜底直至布局 1 新 SVG 就绪同帧替换
      destroyCustomMindmap(container)
    }
    if (viewKey === 'history' && !container.__mmFoldChangeBound) {
      container.__mmFoldChangeBound = true
      container.addEventListener('mm:foldchange', () => updateMindmapLevelUI())
    }
    ensureMindmapBranchObserver(container)
    renderMarkmapDefault(container, date, records, filterSet, mode, foldLevel, force || wasCustom, opts)
    tagMindmapBranchNodes(container)
    requestAnimationFrame(() => tagMindmapBranchNodes(container))
    setTimeout(() => tagMindmapBranchNodes(container), 140)
    setTimeout(() => tagMindmapBranchNodes(container), 360)
    return
  }
  const wasDefault = !hasCustomMindmap(container)
  if (wasDefault) resetMarkmapDefault(container, { preserveDom: true })
  renderCustomMindmap(
    container,
    date,
    records,
    filterSet,
    mode,
    foldLevel,
    force || wasDefault,
    opts,
    layout,
    () => { if (viewKey === 'history') updateMindmapLevelUI() }
  )
}

function refitMindmap(container) {
  if (!container) return
  if (hasCustomMindmap(container)) {
    refitCustomMindmap(container)
    return
  }
  refitMarkmapDefault(container)
}

function resetMindmap(container) {
  if (!container) return
  lastMindmapRenderArgs.delete(container)
  destroyCustomMindmap(container)
  resetMarkmapDefault(container)
}

function getMindmapLevelState(container) {
  if (hasCustomMindmap(container)) return getCustomMindmapLevelState(container)
  return getMarkmapLevelStateDefault(container)
}

function setMindmapLevel(container, level) {
  if (hasCustomMindmap(container)) return setCustomMindmapLevel(container, level)
  return setMarkmapLevelDefault(container, level)
}

function expandActiveBranch(container, dir) {
  if (hasCustomMindmap(container)) return expandCustomActiveBranch(container, dir)
  return expandMarkmapActiveBranchDefault(container, dir)
}

function getActiveBranchState(container) {
  if (hasCustomMindmap(container)) return getCustomActiveBranchState(container)
  return getMarkmapActiveBranchDefault(container)
}

function setActiveBranchByLabel(container, label) {
  if (hasCustomMindmap(container)) {
    const want = String(label || '').trim()
    const variants = want ? [...new Set([want, tTag(want), tCategory(want)].filter(Boolean))] : []
    return setCustomActiveBranchByLabel(container, label, variants)
  }
  return setMarkmapActiveBranchByLabelDefault(container, label)
}

function setMindmapJumpHandler(fn) {
  setMarkmapJumpHandlerDefault(fn)
  setCustomMindmapJumpHandler(fn)
}

function handleMindmapArrowFold(container, clientX, clientY, dir) {
  if (hasCustomMindmap(container)) return handleCustomMindmapArrowFold(container, clientX, clientY, dir)
  return handleMarkmapArrowFoldDefault(container, clientX, clientY, dir)
}

const MINDMAP_VIEWS = {
  today: {
    card: '#mindmap-card',
    btn: '#btn-mindmap-fullscreen',
    hint: '#mindmap-hint',
    container: '#mindmap-container',
    hintIdle: '' // v41 极简：空闲时不再显示括号说明小字（全屏时仍显示 Esc 提示）
  },
  history: {
    card: '#history-mindmap-card',
    btn: '#btn-history-mindmap-fullscreen',
    hint: '#history-mindmap-hint',
    container: '#history-mindmap-container',
    hintIdle: ''
  }
}

function applyMindmapFullscreen(on, view) {
  const card = $(view.card)
  if (!card) return
  card.classList.toggle('fullscreen', on)
  const btn = $(view.btn)
  if (btn) {
    const isHist = view === MINDMAP_VIEWS.history
    const i18nKey = on
      ? (isHist ? 'history.exitFullscreenBtn' : 'today.btnExitFullscreen')
      : (isHist ? 'history.fullscreenBtn' : 'today.btnFullscreen')
    const iconName = on ? 'minimize' : 'maximize'
    let iconEl = btn.querySelector('span[data-icon]')
    let textEl = btn.querySelector('span[data-i18n]')
    if (!iconEl || !textEl) {
      btn.innerHTML = `<span data-icon="${iconName}"></span> <span data-i18n="${i18nKey}"></span>`
      iconEl = btn.querySelector('span[data-icon]')
      textEl = btn.querySelector('span[data-i18n]')
    }
    if (iconEl) {
      iconEl.dataset.icon = iconName
      iconEl.innerHTML = icon(iconName)
    }
    if (textEl) {
      textEl.setAttribute('data-i18n', i18nKey)
      textEl.textContent = t(i18nKey)
    }
  }
  const hint = $(view.hint)
  if (hint) hint.textContent = on ? t('today.fullscreenIdleHint') : view.hintIdle
  if (view === MINDMAP_VIEWS.history) syncHistoryMindmapControlsPlacement()
  setTimeout(() => refitMindmap($(view.container)), 80)
  setTimeout(() => refitMindmap($(view.container)), 160)
  // v54：层级控制器只属于历史知识树，全屏切换后刷新状态感知（层级随全屏保留）
  if (view === MINDMAP_VIEWS.history) setTimeout(updateMindmapLevelUI, 120)
}

function updateMindmapLevelUI() {
  const main = $('#btn-mm-expand-all')
  const plus = $('#btn-mm-level-plus')
  const minus = $('#btn-mm-level-minus')
  if (!main || !plus || !minus) return
  const st = getMindmapLevelState($('#history-mindmap-container'))
  if (!st) {
    // 无渲染实例（未查询/无数据/被筛选清空）：整体禁用，避免点出无效操作
    for (const b of [main, plus, minus]) b.disabled = true
    return
  }
  const allOpen = st.level >= st.maxDepth
  main.disabled = false
  const expandSvg =
    '<svg class="btn-inline-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5L9.2 6.8M2.5 13.5l4.3-4.3"/></svg>'
  const collapseSvg =
    '<svg class="btn-inline-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M9.5 6.5H13M9.5 6.5V3M6.5 9.5H3M6.5 9.5V13M13.5 2.5L9.5 6.5M2.5 13.5l4-4"/></svg>'
  main.innerHTML = `${allOpen ? collapseSvg : expandSvg}<span>${escapeHtml(allOpen ? t('history.collapseAllBtn') : t('history.expandAllBtn'))}</span>`
  const ab = getActiveBranchState($('#history-mindmap-container'))
  if (ab && ab.hasActive) {
    plus.disabled = ab.depth >= ab.maxDepth
    minus.disabled = ab.depth <= 0
    plus.title = t('history.branchExpandTip', { label: ab.label, d: ab.depth, m: ab.maxDepth })
    minus.title = t('history.branchCollapseTip', { label: ab.label })
  } else {
    plus.disabled = false
    minus.disabled = false
    plus.title = t('history.branchExpandIdleTip')
    minus.title = t('history.branchCollapseIdleTip')
  }
}

let suppressFsExitReturnToday = false

let isShiftingFsDay = false

function formatMindmapFsDatePill(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ''
  const [y, m, d] = ymd.split('-').map(Number)
  const wd = (new Date(y, m - 1, d).getDay() + 6) % 7
  const wkKeys = ['common.wkMon', 'common.wkTue', 'common.wkWed', 'common.wkThu', 'common.wkFri', 'common.wkSat', 'common.wkSun']
  const wk = t(wkKeys[wd])
  if (isEnglish()) return `${formatMonthShort(m)} ${d} (${wk})`
  return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} (${wk})`
}

function updateMindmapFullscreenDatePill() {
  const host = document.querySelector('#mindmap-card .mindmap-header > span:first-child')
  if (!host) return
  let pill = document.getElementById('mindmap-fs-date-pill')
  if (!pill) {
    pill = document.createElement('span')
    pill.id = 'mindmap-fs-date-pill'
    pill.className = 'mm-fs-date-pill hidden'
    const hintEl = document.getElementById('mindmap-hint')
    if (hintEl && hintEl.parentNode === host) host.insertBefore(pill, hintEl)
    else host.appendChild(pill)
  }
  const today = ctx.syncToday()
  const show = Boolean(mindmapFullscreen && ctx.currentDate && ctx.currentDate !== today)
  if (show) {
    pill.textContent = formatMindmapFsDatePill(ctx.currentDate)
    pill.classList.remove('hidden')
  } else {
    pill.classList.add('hidden')
  }
}

async function shiftMindmapFullscreenDay(delta) {
  if (isShiftingFsDay || !mindmapFullscreen) return
  const today = ctx.syncToday()
  if (delta > 0 && ctx.currentDate >= today) return
  isShiftingFsDay = true
  try {
    const curYear = Number(String(ctx.currentDate || today).slice(0, 4))
    const todayYear = Number(today.slice(0, 4))
    const dates = new Set()
    const addYear = async (yr) => {
      if (!Number.isFinite(yr) || yr < 2000 || yr > todayYear) return
      try {
        const s = await ctx.dashboardMod.loadRecordDatesForYear(yr)
        if (s) s.forEach((dt) => { if (dt <= today) dates.add(dt) })
      } catch {}
    }
    await addYear(curYear)
    if (todayYear !== curYear) await addYear(todayYear)
    let sorted = Array.from(dates).sort()
    let target = ''
    if (delta < 0) {
      const earlier = sorted.filter((dt) => dt < ctx.currentDate)
      if (earlier.length > 0) {
        target = earlier[earlier.length - 1]
      } else {
        try {
          const prev = await ctx.invoke('getLatestRecordDateBefore', ctx.currentDate)
          if (prev && prev.date && prev.date < ctx.currentDate) target = prev.date
        } catch {}
      }
    } else {
      let later = sorted.filter((dt) => dt > ctx.currentDate && dt <= today)
      if (later.length === 0 && curYear < todayYear) {
        for (let yr = curYear + 1; yr <= todayYear; yr++) await addYear(yr)
        sorted = Array.from(dates).sort()
        later = sorted.filter((dt) => dt > ctx.currentDate && dt <= today)
      }
      if (later.length > 0) target = later[0]
      else if (ctx.currentDate < today) target = today
    }
    if (!target || target === ctx.currentDate) return
    ctx.stashAndClearDraftFor(ctx.currentDate)
    ctx.currentDate = target
    // v1.0：全屏切日期同步完成渲染，仅保留轻量兜底 refit
    await ctx.loadDay()
    updateMindmapFullscreenDatePill()
  } finally {
    isShiftingFsDay = false
  }
}

function toggleMindmapFullscreen(force, opts = {}) {
  const wasFs = mindmapFullscreen
  mindmapFullscreen = force !== undefined ? force : !mindmapFullscreen
  applyMindmapFullscreen(mindmapFullscreen, MINDMAP_VIEWS.today)
  updateMindmapFullscreenDatePill()
  const shouldReturnToday = opts.returnToday !== false && !suppressFsExitReturnToday
  if (wasFs && !mindmapFullscreen && shouldReturnToday) {
    const today = ctx.syncToday()
    if (ctx.currentDate !== today) {
      ctx.stashAndClearDraftFor(ctx.currentDate)
      ctx.currentDate = today
      ctx.loadDay()
    }
  }
}

function toggleHistoryMindmapFullscreen(force) {
  historyMindmapFullscreen = force !== undefined ? force : !historyMindmapFullscreen
  applyMindmapFullscreen(historyMindmapFullscreen, MINDMAP_VIEWS.history)
}

let isExportingMindmapPng = false

async function exportMindmapPng(container, baseName) {
  if (isExportingMindmapPng) return
  const svg = container && (container.querySelector('svg:not([data-mm-stale="1"])') || container.querySelector('svg'))
  if (!svg) {
    setStatus(t('today.mindmapEmptyExport'), 'warn')
    return
  }
  isExportingMindmapPng = true
  try {
    // v76.39：导出**完整全图**（不再只截当前视口），3× 超采样保证长文本/代码清晰。
    // ① 临时摘掉 zoom 层 transform，用 getBBox() 取整棵导图的内容边界（同一帧内还原，
    //    浏览器不会绘制中间态）。
    const zoomLayer = svg.querySelector(':scope > g')
    const savedTf = zoomLayer ? zoomLayer.getAttribute('transform') : null
    if (zoomLayer && savedTf) zoomLayer.removeAttribute('transform')
    let bbox
    try {
      bbox = svg.getBBox()
    } finally {
      if (zoomLayer && savedTf) zoomLayer.setAttribute('transform', savedTf)
    }
    if (!bbox || !bbox.width || !bbox.height) {
      const r = svg.getBoundingClientRect()
      bbox = { x: 0, y: 0, width: r.width || 800, height: r.height || 600 }
    }
    const padPx = 24
    const vbX = bbox.x - padPx
    const vbY = bbox.y - padPx
    const vbW = bbox.width + padPx * 2
    const vbH = bbox.height + padPx * 2
    // ② 克隆 SVG：重置 zoom transform、写死 viewBox=整图边界、覆盖宽高、垫纯白底。
    //    用 style.width/height 覆盖（保留 markmap 注入在 style 上的 CSS 变量），不动屏幕那份。
    const clone = svg.cloneNode(true)
    const cloneZoom = clone.querySelector(':scope > g')
    if (cloneZoom) cloneZoom.removeAttribute('transform')
    // 移除交互式折叠按钮，避免导出的静态 PNG 出现原生灰色 button 控件残影
    clone.querySelectorAll('.mm-fold-btn').forEach((btn) => btn.remove())
    // 注入与主窗口对齐的样式（data:image/svg+xml 不加载外部 style.css）
    const exportStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style')
    exportStyle.textContent = [
      'svg.markmap { --markmap-font: 400 14.5px/1.48 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif; --markmap-text-color: #333333; --markmap-code-bg: rgba(15, 23, 42, 0.06); --markmap-code-color: #333333; }',
      'foreignObject { overflow: visible; }',
      'foreignObject, foreignObject * { font-size: 14.5px !important; line-height: 1.48 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif !important; }',
      'foreignObject code, foreignObject pre, foreignObject pre code { font-family: "JetBrains Mono", "Cascadia Mono", "Cascadia Code", "Fira Code", "SF Mono", "Consolas", "Segoe UI Mono", monospace !important; }',
      '.mm-text { display: inline-block; max-width: 440px; white-space: pre-wrap; word-break: break-word; color: #333333; font-weight: 400; }',
      '.mm-text:has(code), .mm-text.mm-has-code, .mm-fold-wrap:has(code) { max-width: 520px; }',
      '.mm-image-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; max-width: 288px; }',
      '.mm-image-row > .mm-image, .mm-image { width: 92px; height: 68px; object-fit: cover; border-radius: 6px; border: 1px solid #d1d5db; flex: 0 0 auto; margin-top: 0; }',
      '.mm-file-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; max-width: 360px; }',
      '.mm-file-chip { display: inline-flex; align-items: center; gap: 5px; max-width: 290px; padding: 3px 9px; border-radius: 999px; border: 1px solid #d1d5db; background: #fafafa; color: #1f2328; font-size: 12.5px !important; line-height: 1.35 !important; font-family: inherit; }',
      '.mm-file-chip-icon { display: inline-flex; align-items: center; flex: 0 0 auto; }',
      '.mm-file-chip-icon svg.lucide { width: 13px; height: 13px; color: #475569; }',
      '.mm-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.mm-branch { font-weight: 500; color: #333333; }',
      '.mm-fold-wrap.is-collapsed .mm-fold-body { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 6; max-height: calc(6 * 1.5em + 4px); overflow: hidden; }',
      '.mm-fold-wrap.is-collapsed .mm-fold-body.mm-has-code { max-height: calc(6 * 1.75em + 6px); }',
      'code { background: rgba(15, 23, 42, 0.06); color: #1f2328; border: 1px solid rgba(15, 23, 42, 0.1); padding: 1.5px 5.5px; border-radius: 5px; font-weight: 400 !important; font-size: 12.5px !important; letter-spacing: 0 !important; }',
      'pre.mm-codeblock { margin: 4px 0 0; padding: 6px 8px; background: #f3f4f6; border-radius: 6px; font-weight: 400 !important; line-height: 1.55 !important; }',
      '.mml-link { fill: none; stroke-linecap: round; stroke-linejoin: round; opacity: 1; }',
      '.mml-underline { stroke-linecap: round; opacity: 1; }',
      '.mml-underline-hit { display: none; }',
      '.mml-node-box.is-root { fill: transparent; stroke: none; }',
      '.mm-layout-balanced .mml-node-box.is-root { fill: #ffffff; stroke: #cbd5e1; stroke-width: 1.2; }',
      '.mm-custom-layout .mml-node-box.is-root { fill: #ffffff; stroke: #cbd5e1; stroke-width: 1.2; }',
      '.mm-custom-layout .mml-underline.is-root, .mm-layout-balanced .mml-underline.is-root { opacity: 0; }',
      '.mm-custom-layout .mml-fo > div.mml-node-content.is-root.is-icon-only svg.lucide { width: 16px; height: 16px; stroke-width: 1.75; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node[data-depth="0"] > circle, svg.markmap:not(.mm-custom-layout) g.markmap-node[data-path="1"] > circle, svg.markmap:not(.mm-custom-layout) g.markmap-node[data-depth="0"] > line, svg.markmap:not(.mm-custom-layout) g.markmap-node[data-path="1"] > line { opacity: 0; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node[data-depth="0"] > foreignObject > div, svg.markmap:not(.mm-custom-layout) g.markmap-node[data-path="1"] > foreignObject > div { position: relative; top: 15px; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node[data-depth="0"] > foreignObject > div > div, svg.markmap:not(.mm-custom-layout) g.markmap-node[data-path="1"] > foreignObject > div > div { min-width: 44px; min-height: 30px; padding: 5px 12px; background: #ffffff; border: 1.2px solid #cbd5e1; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; }',
      '.mml-node-box.is-branch { fill: transparent; stroke: none; }',
      '.mml-node-box.is-leaf { fill: transparent; stroke: none; }',
      '.mml-fo > div.mml-node-content { width: 100% !important; max-width: 100% !important; height: 100%; display: flex; flex-direction: column; justify-content: center; align-items: flex-start; text-align: left; padding: 2px 8px 3px; box-sizing: border-box; color: #333333; font-size: 14.5px !important; font-weight: 400; line-height: 1.48 !important; overflow-wrap: anywhere; word-break: break-word; }',
      '.mml-fo > div.mml-node-content.is-root { align-items: center; text-align: center; font-weight: 600; font-size: 15px !important; padding: 4px 10px 3px; color: #18181b; }',
      '.mml-fo > div.mml-node-content.is-root.is-icon-only { padding: 0; }',
      '.mml-fo > div.mml-node-content.is-root svg.lucide { color: #18181b; width: 18px; height: 18px; }',
      'g.markmap-node[data-depth="0"] foreignObject, g.markmap-node[data-depth="0"] foreignObject *, g.markmap-node[data-path="1"] foreignObject, g.markmap-node[data-path="1"] foreignObject * { color: #18181b !important; font-weight: 600 !important; font-size: 15px !important; }',
      '.mml-fo > div.mml-node-content.is-branch:not(.is-record) { font-weight: 500; padding: 3px 8px 3px; color: #333333; }',
      '.mml-fo > div.mml-node-content.is-record, .mml-fo > div.mml-node-content.is-leaf { font-weight: 400; color: #333333; }',
      '.mml-fo > div.mml-node-content.is-left:not(.is-multiline) { align-items: flex-end; text-align: right; }',
      '.mml-fo > div.mml-node-content.is-left.is-multiline { align-items: flex-start; text-align: left; }',
      '.mm-layout-org .mml-fo > div.mml-node-content.is-branch:not(.is-record) { align-items: center; text-align: center; }',
      '.mm-layout-org .mml-fo > div.mml-node-content.is-record, .mm-layout-org .mml-fo > div.mml-node-content.is-leaf, .mm-layout-org .mml-fo > div.mml-node-content.is-org-stacked { align-items: flex-start; text-align: left; }',
      '.mml-fo > div.mml-node-content .mm-text { display: inline; max-width: 100% !important; width: auto !important; text-wrap: pretty; font-weight: 400; }',
      '.mml-toggle-circle { fill: #ffffff; stroke-width: 1.5; }',
      '.mml-toggle-count, .mm-fold-badge-text { font-size: 10px !important; font-weight: 700 !important; fill: #ffffff !important; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node.mm-root-text > foreignObject > div { top: 12px; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node.mm-root-text > foreignObject > div > div { min-width: 36px; min-height: 24px; padding: 3px 9px; font-size: 12.5px !important; font-weight: 600 !important; line-height: 1.25 !important; }',
      'svg.markmap:not(.mm-custom-layout) g.markmap-node.mm-root-text foreignObject, svg.markmap:not(.mm-custom-layout) g.markmap-node.mm-root-text foreignObject * { font-size: 12.5px !important; font-weight: 600 !important; line-height: 1.25 !important; }',
      '.mm-custom-layout .mml-fo > div.mml-node-content.is-root:not(.is-icon-only) { font-size: 12.5px !important; font-weight: 600 !important; line-height: 1.25 !important; padding: 3px 9px; }'
    ].join('\n')
    clone.insertBefore(exportStyle, clone.firstChild)
    clone.setAttribute('viewBox', `${vbX} ${vbY} ${vbW} ${vbH}`)
    clone.style.width = `${vbW}px`
    clone.style.height = `${vbH}px`
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    bg.setAttribute('x', String(vbX))
    bg.setAttribute('y', String(vbY))
    bg.setAttribute('width', String(vbW))
    bg.setAttribute('height', String(vbH))
    bg.setAttribute('fill', '#ffffff')
    clone.insertBefore(bg, clone.firstChild)

    // v1.0 (B5)：把克隆体内的 appimg:// / 相对路径节点缩略图转为内联 dataURL，防止 <img> 沙盒导出变空白
    const origImgs = [...svg.querySelectorAll('img.mm-image')]
    const cloneImgs = [...clone.querySelectorAll('img.mm-image')]
    await Promise.all(
      cloneImgs.map(async (imgEl, idx) => {
        const rawSrc = imgEl.getAttribute('src') || ''
        if (!rawSrc || /^data:/i.test(rawSrc)) return
        try {
          let dataUrl = ''
          const dataImgFn = imgEl.getAttribute('data-img') || ''
          if ((/^appimg:\/\//i.test(rawSrc) || (/^blob:/i.test(rawSrc) && dataImgFn)) && window.api && typeof window.api.readImageDataUrl === 'function') {
            const fn = dataImgFn || decodeURIComponent(rawSrc.replace(/^appimg:\/\/\/?/i, '').split(/[?#]/)[0])
            const r = await window.api.readImageDataUrl(fn)
            if (r && r.ok && r.data && r.data.dataUrl) dataUrl = r.data.dataUrl
          }
          if (!dataUrl && !/^appimg:\/\//i.test(rawSrc)) {
            const resp = await fetch(rawSrc)
            if (resp.ok) {
              const blob = await resp.blob()
              dataUrl = await new Promise((resolve, reject) => {
                const fr = new FileReader()
                fr.onload = () => resolve(fr.result)
                fr.onerror = reject
                fr.readAsDataURL(blob)
              })
            }
          }
          if (!dataUrl) {
            const liveImg = origImgs[idx]
            if (liveImg && liveImg.complete && (liveImg.naturalWidth || liveImg.width) > 0) {
              const cw = Math.min(600, Math.max(1, (liveImg.naturalWidth || liveImg.width) * 2))
              const ch = Math.min(600, Math.max(1, (liveImg.naturalHeight || liveImg.height) * 2))
              const cv = document.createElement('canvas')
              cv.width = cw
              cv.height = ch
              const cx = cv.getContext('2d')
              if (cx) {
                cx.drawImage(liveImg, 0, 0, cw, ch)
                dataUrl = cv.toDataURL('image/png')
              }
            }
          }
          if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
            imgEl.setAttribute('src', dataUrl)
          }
        } catch {
          /* 单图转换失败静默跳过，不阻断整图导出 */
        }
      })
    )

    const xml = new XMLSerializer().serializeToString(clone)
    const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
    const img = new Image()
    await new Promise((resolve, reject) => {
      img.onload = resolve
      img.onerror = () => reject(new Error(t('today.mindmapSvgErr')))
      img.src = svgUrl
    })
    // v1.0 (B4)：常规导图保持 3× 超清，超大导图按单边 <= 14000px / 总面积 <= 1.6e8 动态钳制防 0 字节坏图，并改用 toBlob + ObjectURL
    const SS = computeMindmapExportScale(vbW, vbH)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(vbW * SS))
    canvas.height = Math.max(1, Math.round(vbH * SS))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)

    const blob = await new Promise((resolve) => {
      if (typeof canvas.toBlob === 'function') canvas.toBlob(resolve, 'image/png')
      else resolve(null)
    })
    if (!blob || blob.size === 0) {
      throw new Error(isEnglish() ? 'Exported PNG is empty, try folding some branches' : '导出图片为空，请收起部分分支后重试')
    }
    const d = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const a = document.createElement('a')
    a.download = `${baseName}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.png`
    let revokeUrl = ''
    if (blob.size <= 1.5 * 1024 * 1024) {
      a.href = await new Promise((resolve, reject) => {
        const fr = new FileReader()
        fr.onload = () => resolve(String(fr.result || ''))
        fr.onerror = () => reject(new Error('PNG encode failed'))
        fr.readAsDataURL(blob)
      })
    } else {
      revokeUrl = URL.createObjectURL(blob)
      a.href = revokeUrl
    }
    a.click()
    if (revokeUrl) {
      setTimeout(() => {
        try { URL.revokeObjectURL(revokeUrl) } catch {}
      }, 30000)
    }
    setStatus(t('today.mindmapExported', { w: canvas.width, h: canvas.height, name: a.download }), 'ok')
  } catch (err) {
    setStatus(t('today.mindmapExportFailed', { msg: err.message }), 'error')
  } finally {
    isExportingMindmapPng = false
  }
}

let mindmapFilter = null

function rebuildMindmapFilters() {
  mindmapFilter = null
}

function computeMindmapExportScale(vbW, vbH) {
  const w = Math.max(1, Number(vbW) || 1)
  const h = Math.max(1, Number(vbH) || 1)
  const MAX_SIDE = 14000
  const MAX_AREA = 1.6e8
  return Math.max(0.25, Math.min(3, MAX_SIDE / Math.max(w, h), Math.sqrt(MAX_AREA / (w * h))))
}

if (typeof window !== 'undefined') window.__computeMindmapExportScale = computeMindmapExportScale

  const api = {
    closeAllMindmapLayoutMenus,
    dismissTodayReview,
    ensureMindmapLayoutPickers,
    ensureMindmapUnderlineJumpCapture,
    expandActiveBranch,
    exportMindmapPng,
    getActiveBranchState,
    getMindmapLevelState,
    handleMindmapArrowFold,
    hideReviewBadge,
    get historyMindmapFullscreen() { return historyMindmapFullscreen },
    set historyMindmapFullscreen(v) { historyMindmapFullscreen = v },
    get lastMindmapReviewDate() { return lastMindmapReviewDate },
    set lastMindmapReviewDate(v) { lastMindmapReviewDate = v },
    get mindmapFullscreen() { return mindmapFullscreen },
    set mindmapFullscreen(v) { mindmapFullscreen = v },
    rebuildMindmapFilters,
    refitMindmap,
    refreshMindmapLayoutPickersLocale,
    renderMindmap,
    renderMindmapView,
    resetMindmap,
    resolveMindmapReview,
    scheduleAdjacentMindmapThumbPrewarm,
    scheduleHistoryMindmapThumbPrewarm,
    scheduleMindmapVerify,
    setActiveBranchByLabel,
    setMindmapJumpHandler,
    setMindmapLevel,
    shiftMindmapFullscreenDay,
    showReviewBadge,
    get suppressFsExitReturnToday() { return suppressFsExitReturnToday },
    set suppressFsExitReturnToday(v) { suppressFsExitReturnToday = v },
    syncHistoryMindmapControlsPlacement,
    toggleHistoryMindmapFullscreen,
    toggleMindmapFullscreen,
    updateMindmapFullscreenDatePill,
    updateMindmapLevelUI
  }
  registerActions({
    closeAllMindmapLayoutMenus: api.closeAllMindmapLayoutMenus,
    dismissTodayReview: api.dismissTodayReview,
    ensureMindmapLayoutPickers: api.ensureMindmapLayoutPickers,
    ensureMindmapUnderlineJumpCapture: api.ensureMindmapUnderlineJumpCapture,
    expandActiveBranch: api.expandActiveBranch,
    exportMindmapPng: api.exportMindmapPng,
    getActiveBranchState: api.getActiveBranchState,
    getMindmapLevelState: api.getMindmapLevelState,
    handleMindmapArrowFold: api.handleMindmapArrowFold,
    hideReviewBadge: api.hideReviewBadge,
    rebuildMindmapFilters: api.rebuildMindmapFilters,
    refitMindmap: api.refitMindmap,
    refreshMindmapLayoutPickersLocale: api.refreshMindmapLayoutPickersLocale,
    renderMindmap: api.renderMindmap,
    renderMindmapView: api.renderMindmapView,
    resetMindmap: api.resetMindmap,
    resolveMindmapReview: api.resolveMindmapReview,
    scheduleAdjacentMindmapThumbPrewarm: api.scheduleAdjacentMindmapThumbPrewarm,
    scheduleHistoryMindmapThumbPrewarm: api.scheduleHistoryMindmapThumbPrewarm,
    scheduleMindmapVerify: api.scheduleMindmapVerify,
    setActiveBranchByLabel: api.setActiveBranchByLabel,
    setMindmapJumpHandler: api.setMindmapJumpHandler,
    setMindmapLevel: api.setMindmapLevel,
    shiftMindmapFullscreenDay: api.shiftMindmapFullscreenDay,
    showReviewBadge: api.showReviewBadge,
    syncHistoryMindmapControlsPlacement: api.syncHistoryMindmapControlsPlacement,
    toggleHistoryMindmapFullscreen: api.toggleHistoryMindmapFullscreen,
    toggleMindmapFullscreen: api.toggleMindmapFullscreen,
    updateMindmapFullscreenDatePill: api.updateMindmapFullscreenDatePill,
    updateMindmapLevelUI: api.updateMindmapLevelUI
  })
  return api
}
