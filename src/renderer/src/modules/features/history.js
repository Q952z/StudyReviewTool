// ============================================================================
// src/renderer/src/modules/features/history.js
// 历史回顾周/月/年/全量查询、时间线/导图/周期总结/行动建议四视图与标签云 3 行滚动筛选
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { isEnglish, formatYearLabel, formatMonthShort, t, tTag, formatMonthDayWeekday } from '../../i18n.js'
import { $, escapeHtml, setStatus, show, hide, isImeCooling, bindTwoStepConfirm } from '../core/domUtils.js'
import { closeDatePicker, closeAllDropdowns, showConfirmDialog } from '../../ui.js'
import { DEFAULT_FOLD_LEVEL, nameInFilter, formatCatTag, straightenQuotes, parseScriptRecordContent } from '../../mindmap.js'
import { icon } from '../../icons.js'
import { imgUrl } from '../../api.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'

export function createHistoryModule(ctx) {

function getAllTimeModeLabel() {
  return isEnglish() ? 'All Time' : '全部'
}

function ensureHistoryAllModeOption() {
  const sel = $('#history-mode')
  if (!sel) return null
  let opt = sel.querySelector('option[value="all"]')
  if (!opt) {
    opt = document.createElement('option')
    opt.value = 'all'
    sel.appendChild(opt)
  }
  opt.textContent = getAllTimeModeLabel()
  return opt
}

function refreshHistoryAllModeLocale() {
  ensureHistoryAllModeOption()
  const sel = $('#history-mode')
  if (sel && sel.value === 'all' && historyRange.mode === 'all') {
    historyRange.label = getAllTimeModeLabel()
  }
}

function initHistoryControls() {
  ensureHistoryAllModeOption()
  const yearSelect = $('#history-year')
  if (yearSelect.options.length === 0) {
    const nowYear = new Date().getFullYear()
    for (let y = nowYear; y >= 2024; y--) {
      const opt = document.createElement('option')
      opt.value = y
      opt.textContent = formatYearLabel(y)
      yearSelect.appendChild(opt)
    }
  }
  // 周模式的日期默认今天是第一次进入时
  // v76.7：走 setWeekAnchor 而不是直写 .value —— 要显示成整周区间，不能留单日文本
  if (!$('#history-week-date').value) setWeekAnchor(ctx.currentDate)
}

function onHistoryModeChange() {
  const mode = $('#history-mode').value

  // v76.5：先强制收掉所有已展开的浮层，再切控件。
  // 之前的症状：周模式的日历面板开着时把「查看方式」切成按月，被隐藏的只是那个
  // 输入框，面板本身还挂在 body 上（fixed 定位、锚点已不可见）→ 屏幕上留一个
  // 关不掉也看不懂的"幽灵浮层"。这里主动 close，而不是等用户点到别处才自动关。
  closeDatePicker()
  closeAllDropdowns()

  $('#history-week-date').classList.toggle('hidden', mode !== 'week')
  $('#history-month').classList.toggle('hidden', mode !== 'month')
  $('#history-year').classList.toggle('hidden', mode !== 'year')
  // ⚠️ 这个"仅在空值时兜底"的写法必须保留：gotoHistoryDate()（热力图下钻）
  // 会先把 #history-month 设成目标月、再调用本函数，若无脑覆盖就把下钻目标冲掉了。
  // 用户主动切模式时的"重置为当前周/月/年"放在 change 监听里做，两者互不干扰。
  if (mode === 'month' && !historyMonthRaw()) {
    setHistoryMonth(ctx.currentDate) // 默认当月（显示「10月」，原始值进 dataset）
  }
}

function fmtYmd(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function weekRangeOf(anchor) {
  const value = /^\d{4}-\d{2}-\d{2}$/.test(String(anchor || '')) ? String(anchor) : ctx.syncToday()
  const [y, m, d] = value.split('-').map(Number)
  const day = (new Date(y, m - 1, d).getDay() + 6) % 7 // 周日=0 → 6，周一=1 → 0
  return {
    start: fmtYmd(new Date(y, m - 1, d - day)),
    end: fmtYmd(new Date(y, m - 1, d - day + 6))
  }
}

function weekDisplayOf(value) {
  const m = String(value || '').match(/\d{4}-\d{2}-\d{2}/)
  if (!m) return value
  const { start, end } = weekRangeOf(m[0])
  return compactRangeLabel(start, end)
}

function compactRangeLabel(start, end) {
  const y = String(new Date().getFullYear())
  const sy = String(start).slice(0, 4)
  const ey = String(end).slice(0, 4)
  if (sy !== ey) return `${start} ~ ${end}`
  if (sy !== y) return `${start} ~ ${end}`
  return `${start.slice(5)} ~ ${end.slice(5)}`
}

function monthDisplayOf(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})/)
  if (!m) return value
  const mon = Number(m[2])
  const sameYear = m[1] === String(new Date().getFullYear())
  if (isEnglish()) {
    return sameYear ? formatMonthShort(mon) : `${formatMonthShort(mon)} ${m[1]}`
  }
  return sameYear ? `${mon}月` : `${m[1]}年${mon}月`
}

function historyMonthRaw() {
  const el = $('#history-month')
  if (!el) return ''
  const raw = String(el.dataset.rawValue || '').match(/\d{4}-\d{2}/)
  if (raw) return raw[0]
  const m = String(el.value || '').match(/\d{4}-\d{2}/)
  return m ? m[0] : ''
}

function setHistoryMonth(v) {
  const el = $('#history-month')
  const val = String(v || '').slice(0, 7)
  if (!el || !/^\d{4}-\d{2}$/.test(val)) return
  el.dataset.rawValue = val
  el.value = monthDisplayOf(val)
}

function weekAnchorDate() {
  const el = $('#history-week-date')
  if (!el) return ''
  // v76.84：显示文本已省掉年份（10-19 ~ 10-25），锚点改从 dataset.rawValue 取；
  //   没有 dataset（老数据 / 外部直写 .value）时再退回正则，两种形态都能解析。
  const raw = String(el.dataset.rawValue || '').match(/\d{4}-\d{2}-\d{2}/)
  if (raw) return raw[0]
  const m = String(el.value || '').match(/\d{4}-\d{2}-\d{2}/)
  return m ? m[0] : ''
}

function setWeekAnchor(anchor) {
  const el = $('#history-week-date')
  const day = String(anchor || ctx.syncToday()).match(/\d{4}-\d{2}-\d{2}/)
  if (day) el.dataset.rawValue = day[0] // 原始锚点（区间首日），供 weekAnchorDate 反解
  el.value = weekDisplayOf(anchor || ctx.syncToday())
}

function resetHistoryRangeToNow() {
  const today = ctx.syncToday() // YYYY-MM-DD，跨午夜也自动滚到新一天
  const mode = $('#history-mode').value
  // v76.7：周模式写的是整周区间显示（区间首日 = 今天所在的周一）
  if (mode === 'week') setWeekAnchor(today)
  else if (mode === 'month') setHistoryMonth(today)
  else if (mode === 'year') $('#history-year').value = today.slice(0, 4)
}

function computeHistoryRange() {
  const mode = $('#history-mode').value

  if (mode === 'all') {
    return { start: '2000-01-01', end: ctx.syncToday(), label: getAllTimeModeLabel() }
  }

  if (mode === 'week') {
    // v76.7：输入框显示的是整周区间，锚点取区间里的第一个日期（weekAnchorDate 负责反解）；
    // 空值兜底用今天。周界仍按"周一 ~ 周日"算 —— 与热力图、日历面板同源。
    const { start, end } = weekRangeOf(weekAnchorDate() || ctx.syncToday())
    // v76.84：区间文案统一由 compactRangeLabel 出（当年省年份、往年/跨年带年份）
    return { start, end, label: compactRangeLabel(start, end) }
  }

  if (mode === 'month') {
    // v76.84：控件显示的是「10月」，原始值必须走 historyMonthRaw（dataset.rawValue）
    const value = historyMonthRaw() || ctx.currentDate.slice(0, 7)
    const [y, m] = value.split('-').map(Number)
    const lastDay = new Date(y, m, 0).getDate() // 下个月 0 号 = 本月最后一天
    const start = `${value}-01`
    // value 形如 "2026-08"（YYYY-MM），end 只需再拼 "-DD"，不能再把 m 拼进去
    const end = `${value}-${String(lastDay).padStart(2, '0')}`
    // ⛔ 旧写法 `value.slice(0,4) === String(y)` 恒为真（y 就是 value 的年份），
    //    往年月份也会被写成「10月」→ 由 monthDisplayOf 按**当前年份**判定。
    return { start, end, label: monthDisplayOf(value) }
  }

  // 年模式
  const year = $('#history-year').value || String(new Date().getFullYear())
  // v76.84：去掉「全年：」前缀 —— 这个 label 会直接成为导图根节点与副标题，
  //   「全年：2026 年」在图上既长又啰嗦，任务书要求按年模式根节点就是「2026 年」。
  return { start: `${year}-01-01`, end: `${year}-12-31`, label: formatYearLabel(Number(year)) }
}

let historyRange = { mode: 'week', start: '', end: '', label: '' }

let historyRecords = []

let lastSeenDataVersion = null

let historyQueried = false

let historyDataRange = null

let suppressHistoryAutoLoad = false

let historyQuerySeq = 0

let historyAutoQueryTimer = null

function scheduleHistoryAutoQuery() {
  if (historyAutoQueryTimer) clearTimeout(historyAutoQueryTimer)
  historyAutoQueryTimer = setTimeout(() => {
    historyAutoQueryTimer = null
    loadHistory()
  }, 250)
}

async function loadHistory(opts = null) {
  const skipRender = Boolean(opts && opts.skipRender)
  const seq = ++historyQuerySeq // v72：本次查询的序号，用于丢弃过期响应
  const mode = $('#history-mode').value
  const { start, end, label } = computeHistoryRange()
  // v72 修复 BUG-002 的副作用：只有范围真的变了才清空标签筛选与折叠层级。
  // 「进入历史页自动重查 / 切走再切回」不该让用户重建筛选（范围没变，保留即可）。
  const rangeChanged =
    historyRange.mode !== mode || historyRange.start !== start || historyRange.end !== end
  historyRange = { mode, start, end, label }
  if (rangeChanged) {
    historyTagFilter.clear() // 查询范围变了，重置标签筛选
    pendingFoldLevel = DEFAULT_FOLD_LEVEL // v55：新范围回到默认二级折叠（标签筛选已被清空）
  }

  let records
  try {
    records = await ctx.invoke('getRangeRecords', start, end)
  } catch (err) {
    if (seq !== historyQuerySeq) return // 已被更新的查询取代，丢弃本次结果
    const errHtml = `<p class="empty">${escapeHtml(t('history.queryFailed', { msg: err.message }))}</p>`
    $('#history-outline').innerHTML = errHtml
    $('#history-timeline').innerHTML = errHtml
    $('#history-mindmap-container').innerHTML = errHtml
    return
  }
  if (seq !== historyQuerySeq) return // 同上：旧请求不得覆盖新请求的结果
  historyRecords = records
  historyQueried = true
  historyDataRange = { mode, start, end }
  if (mode === 'all' && records.length > 0) {
    let earliest = ''
    for (const r of records) {
      const d = String((r && r.record_date) || '')
      if (d && (!earliest || d < earliest)) earliest = d
    }
    historyRange.firstDate = earliest
  } else {
    historyRange.firstDate = ''
  }

  if (records.length === 0) {
    const tc = $('#history-tagcloud')
    tc.classList.add('hidden')
    tc.dataset.hasChips = '0'
    tc.innerHTML = ''
    historyTagFilter.clear()
    syncHistoryTagSep()
    const emptyHtml = `<p class="empty">${escapeHtml(t('history.queryEmpty'))}</p>`
    $('#history-outline').innerHTML = emptyHtml
    $('#history-timeline').innerHTML = emptyHtml
    ctx.resetMindmap($('#history-mindmap-container')) // v41 极简：无记录时容器纯净留白并清理实例
    ctx.updateMindmapLevelUI()
    renderHistoryView()
    return
  }

  // v76.77：原「📈 汇总 N 条记录 · N 个要点」胶囊整块删除 ——
  //   它唯一的作用是把首行右侧占住（标签组因此被挤到最右、窄窗口还会压出横向滚动条），
  //   而条数/要点数在下方的标签计数与各视图里本来就看得到。此处不再渲染任何汇总文本。
  if (skipRender) return
  renderHistoryTagCloud()
  renderHistoryView()
  ctx.scheduleHistoryMindmapThumbPrewarm(historyRecords)
}

let historyView = 'timeline'

let lastRenderedHistoryView = null

let dashboardDrillState = null

function sortRecordsChronologicalAsc(records) {
  return (records || []).slice().sort((a, b) => {
    const da = String((a && (a.record_date || a.date)) || '')
    const db = String((b && (b.record_date || b.date)) || '')
    if (da !== db) return da < db ? -1 : 1
    const ca = String((a && a.created_at) || '')
    const cb = String((b && b.created_at) || '')
    if (ca !== cb) return ca < cb ? -1 : 1
    return (Number(a && a.id) || 0) - (Number(b && b.id) || 0)
  })
}

function clearDashboardDrillState({ restoreRange = true } = {}) {
  if (typeof ctx.invalidateHistoryCache === 'function') ctx.invalidateHistoryCache()
  if (!dashboardDrillState) return false
  const { prevMode, prevYear } = dashboardDrillState
  dashboardDrillState = null
  historyTagFilter.clear()
  pendingFoldLevel = DEFAULT_FOLD_LEVEL
  if (restoreRange) {
    const modeSel = $('#history-mode')
    const yearSel = $('#history-year')
    if (modeSel && prevMode) modeSel.value = prevMode
    if (yearSel && prevYear) yearSel.value = prevYear
    onHistoryModeChange()
    historyRange = computeHistoryRange()
  }
  renderHistoryTagCloud()
  return true
}

let timelineAsc = false

let historyHighlight = ''

let historyTagFilter = new Set()

let pendingFoldLevel = null

let currentPeriodSummaries = []

let periodRangeInSync = false

function renderHistoryView(opts = null) {
  ctx.aiMenuMod.closeActiveAiMenu()
  const forceMindmap = Boolean(opts && opts.forceMindmap)
  const prevRenderedHistoryView = lastRenderedHistoryView
  lastRenderedHistoryView = historyView
  const empty = !historyRecords || historyRecords.length === 0
  const panes = {
    actions: $('#history-actions'),
    timeline: $('#history-timeline'),
    mindmap: $('#history-mindmap-pane'),
    summaries: $('#history-period-summaries')
  }
  // 旧「大纲」容器保留在 DOM 里但永久隐藏（已由「行动建议」取代）
  const outlinePane = $('#history-outline')
  if (outlinePane) outlinePane.classList.add('hidden')

  for (const [name, pane] of Object.entries(panes)) {
    if (pane) pane.classList.toggle('hidden', name !== historyView)
  }
  $('#timeline-sort').classList.toggle('hidden', historyView !== 'timeline' || empty)
  if (typeof ctx.syncHistoryMindmapControlsPlacement === 'function') ctx.syncHistoryMindmapControlsPlacement()
  syncHistoryAiToolbarControls()
  // v76.83：行动建议 / 周期总结 是宏观视角，不需要局部标签切片 —— 直接藏掉过滤条
  const macroView = historyView === 'actions' || historyView === 'summaries'
  const tagcloud = $('#history-tagcloud')
  if (tagcloud) {
    if (macroView) tagcloud.classList.add('hidden')
    else if (tagcloud.dataset.hasChips === '1') tagcloud.classList.remove('hidden')
  }
  // v76.84：标签组不见了，它左边那条 1px 竖线必须同时收掉 ——
  //   否则顶栏右侧会拖着一根孤零零的竖线 + 一截空底，看起来像"没加载完"。
  syncHistoryTagSep()
  // v67：顶栏不再挂载「用 Claude 总结本周期」——按钮已移入「周期总结」内容区右上角操作组，
  // 随所属 pane 的显隐自动出现，顶栏分栏 Tab 栏因此永远不受它出现/消失影响，彻底消除左右跳动。
  document.querySelectorAll('#history-view-switch .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === historyView)
  })

  if (historyView === 'summaries') {
    loadPeriodSummaryView()
    return
  }
  if (historyView === 'actions') {
    renderActionsView()
    return
  }
  if (empty) {
    ctx.updateMindmapLevelUI()
    return
  }
  const filtered = filterHistoryByTag(historyRecords)
  if (historyView === 'timeline') {
    renderTimelineView(filtered)
    if (typeof ctx.syncAllScrollLatestPills === 'function') ctx.syncAllScrollLatestPills()
  } else {
    // 标签筛选后没有命中记录：在导图容器里给出明确提示（而不是通用空状态）
    if (historyTagFilter.size > 0 && filtered.length === 0) {
      const container = $('#history-mindmap-container')
      ctx.resetMindmap(container)
      container.innerHTML = `<p class="empty">${t('history.emptyFilterMindmap')}</p>`
      pendingFoldLevel = null // v55：本次没有渲染导图，清掉待用层级，避免污染下一次渲染
      ctx.updateMindmapLevelUI() // v54：无导图实例 → 控制器整体禁用
      return
    }
    const filterSet = historyTagFilter.size ? new Set(historyTagFilter) : null
    const isDrillActive = Boolean(dashboardDrillState && dashboardDrillState.active)
    const isAllSummary = historyTagFilter.size === 0 && !isDrillActive
    const level = pendingFoldLevel != null ? pendingFoldLevel : (isAllSummary ? DEFAULT_FOLD_LEVEL : null)
    pendingFoldLevel = null
    // v1.0：彻底移除 30 条截断保护，「全部」汇总直接送全量记录并默认折叠至分类/标签概览层
    const mindmapSource = isDrillActive
      ? sortRecordsChronologicalAsc(filtered)
      : sortRecordsChronologicalAsc(historyRecords)
    const enteringMindmap = prevRenderedHistoryView !== 'mindmap'
    ctx.renderMindmap($('#history-mindmap-container'), historyRange.label || t('history.mindmapTitle'), mindmapSource, filterSet, 'expanded', level, forceMindmap, {
      historyMode: historyRange.mode,
      drillRoot: dashboardDrillState && dashboardDrillState.active
        ? { type: dashboardDrillState.type, value: dashboardDrillState.value }
        : null
    })
    if (enteringMindmap) {
      setTimeout(() => ctx.refitMindmap($('#history-mindmap-container')), 60)
      setTimeout(() => ctx.refitMindmap($('#history-mindmap-container')), 160)
    }
    // v54：渲染落定后刷新层级控制器（默认展开至第 2 级：分类/标签可见，文字/图片折叠）
    ctx.updateMindmapLevelUI()
  }
}

function filterHistoryByTag(records) {
  if (!historyTagFilter || historyTagFilter.size === 0) return records
  // v76.65 靶点1：键改成带类型前缀（cat: / tag:），且**分类键对带标签的要点同样生效** ——
  // 必须与 mindmap.js 的 filterNode 保持同一口径，否则「时间线」与「导图」会筛出不同结果。
  // v76.68 靶点1：统一改用 nameInFilter（名字匹配、tag/cat 都认），与 mindmap.js 的
  //   filterNode / applyFilter **完全同口径**；多选始终是并集（OR）。
  const hasTag = (nodes) =>
    (nodes || []).some((n) => nameInFilter(historyTagFilter, n.tag) || nameInFilter(historyTagFilter, n.category) || hasTag(n.children))
  return records.filter((r) => {
    const mTag = String(r.manual_tag || '').trim()
    if (nameInFilter(historyTagFilter, r.manual_category) || nameInFilter(historyTagFilter, mTag)) return true
    if (mTag) return false
    if ((r.points || []).length > 0) return hasTag(r.points)
    return false
  })
}

function hasAnyTag(node) {
  if (!node) return false
  if (String(node.tag || '').trim()) return true
  return (node.children || []).some((c) => hasAnyTag(c))
}

function categoryFallbackCounts(records) {
  const out = new Map()
  for (const r of records || []) {
    if (!r) continue
    if (String(r.manual_tag || '').trim()) continue // 已有手动标签 → 不兜底
    const pts = r.points || []
    if (pts.some((n) => hasAnyTag(n))) continue // 要点里已有标签 → 不兜底
    const fromPoints = (pts.find((n) => String((n && n.category) || '').trim()) || {}).category
    const name = String(fromPoints || r.manual_category || '').trim()
    if (!name) continue
    out.set(name, (out.get(name) || 0) + 1)
  }
  return out
}

function syncHistoryTagSep() {
  const bar = document.querySelector('.history-toolbar')
  const box = $('#history-tagcloud')
  if (!bar || !box) return
  const show = !box.classList.contains('hidden')
  bar.classList.toggle('no-chips', !show)
  const sep = $('#history-tag-sep')
  if (sep) sep.classList.toggle('hidden', !show)
}

function renderHistoryTagCloud() {
  const box = $('#history-tagcloud')
  // v1.0 (G1)：.history-tagcloud 为多行纵向滚动容器（overflow-y: auto），
  // 移除旧版横向滚轮 preventDefault 劫持，恢复丝滑原生纵向滚动
  if (!historyRecords || historyRecords.length === 0) {
    box.classList.add('hidden')
    box.innerHTML = ''
    box.dataset.hasChips = '0'
    syncHistoryTagSep()
    return
  }
  // v1.0：历史标签云按 raw.trim().toLowerCase() 大小写不敏感归并，
  // 展示名优先桶内最高频写法（同频优先含大写字母），彻底消除 java基础 / Java基础 双胶囊分裂。
  const buckets = new Map() // lowKey -> { total, variants: Map<raw, count> }
  const bumpTag = (rawName, delta = 1) => {
    const clean = String(rawName || '').trim()
    if (!clean || delta <= 0) return
    const low = clean.toLowerCase()
    let b = buckets.get(low)
    if (!b) {
      b = { total: 0, variants: new Map() }
      buckets.set(low, b)
    }
    b.total += delta
    b.variants.set(clean, (b.variants.get(clean) || 0) + delta)
  }
  const pickCanonicalVariant = (variants) => {
    let best = ''
    let bestCount = -1
    let bestHasUpper = false
    for (const [name, c] of variants.entries()) {
      const hasUpper = /[A-Z]/.test(name)
      if (
        c > bestCount ||
        (c === bestCount && hasUpper && !bestHasUpper) ||
        (c === bestCount && hasUpper === bestHasUpper && (!best || name.localeCompare(best, 'zh-CN') < 0))
      ) {
        best = name
        bestCount = c
        bestHasUpper = hasUpper
      }
    }
    return best
  }
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.tag) bumpTag(n.tag, 1)
      walk(n.children)
    }
  }
  for (const r of historyRecords) {
    const mTag = String(r.manual_tag || '').trim()
    if (mTag) {
      bumpTag(mTag, 1)
      continue
    }
    if ((r.points || []).length > 0) {
      walk(r.points)
      continue
    }
  }

  for (const [name, c] of categoryFallbackCounts(historyRecords)) {
    bumpTag(name, c)
  }

  const counts = new Map() // 'tag:<canonicalName>' -> total
  const lowerToKey = new Map() // low -> 'tag:<canonicalName>'
  for (const [low, b] of buckets.entries()) {
    const canonical = pickCanonicalVariant(b.variants)
    if (!canonical) continue
    const k = 'tag:' + canonical
    counts.set(k, b.total)
    lowerToKey.set(low, k)
  }

  // v72 + v1.0：大小写归一化同步 historyTagFilter，避免原大小写变体被误判不存在或高亮错位
  if (historyTagFilter.size > 0) {
    for (const t of [...historyTagFilter]) {
      if (t.startsWith('cat:')) {
        const catName = t.slice(4)
        const catLow = catName.trim().toLowerCase()
        let catCount = 0
        const hasCat = (nodes) =>
          (nodes || []).some((n) => String(n.category || '').trim().toLowerCase() === catLow || hasCat(n.children))
        for (const r of historyRecords) {
          if ((r.points || []).length > 0 ? hasCat(r.points) : String(r.manual_category || '').trim().toLowerCase() === catLow) catCount++
        }
        const matchedTagKey = lowerToKey.get(catLow)
        if (matchedTagKey) {
          historyTagFilter.delete(t)
          historyTagFilter.add(matchedTagKey)
          if (catCount > (counts.get(matchedTagKey) || 0)) counts.set(matchedTagKey, catCount)
          continue
        }
        if (catCount > 0) counts.set(t, catCount)
      } else if (t.startsWith('tag:')) {
        const low = t.slice(4).trim().toLowerCase()
        const canonicalKey = lowerToKey.get(low)
        if (canonicalKey && canonicalKey !== t) {
          historyTagFilter.delete(t)
          historyTagFilter.add(canonicalKey)
          continue
        }
      }
      if (!counts.has(t)) historyTagFilter.delete(t)
    }
  }

  if (counts.size === 0) {
    box.classList.add('hidden')
    box.innerHTML = ''
    syncHistoryTagSep()
    return
  }
  box.classList.remove('hidden')
  box.innerHTML = ''

  // v76.5：标签云并入顶栏汇总行后，横向空间紧张 —— 标题只留 tag 图标，
  // 去掉「标签：」三个字（胶囊本身就是"标签名 + 计数"，语义已经自明）。
  const title = document.createElement('span')
  title.className = 'tc-title'
  title.innerHTML = icon('tag')
  box.appendChild(title)

  const all = document.createElement('button')
  all.className = 'chip' + (historyTagFilter.size === 0 ? ' on' : '')
  all.textContent = t('history.tagAll')
  all.addEventListener('click', () => {
    dashboardDrillState = null
    historyTagFilter.clear()
    pendingFoldLevel = DEFAULT_FOLD_LEVEL // v55：回到「全部」→ 复位二级折叠，露出主干
    renderHistoryView()
    renderHistoryTagCloud()
  })
  box.appendChild(all)

  // 标签栏按记录条数降序展示（支持分类管理自定义顺序）
  const sorted = ctx.sortOpsRoadmapFirst([...counts.entries()], 'history', historyRecords)
  // v76.83：记录"当前有没有可筛选的标签"，供 renderHistoryView 在宏观视图切回时恢复显示
  box.dataset.hasChips = sorted.length ? '1' : '0'
  for (const [key, count] of sorted) {
    const chip = document.createElement('button')
    chip.className = 'chip' + (historyTagFilter.has(key) ? ' on' : '')
    const rawChipName = key.slice(key.indexOf(':') + 1)
    chip.textContent = `${tTag(rawChipName)} (${count})`
    chip.title = t('history.tagFilterTip')
    chip.addEventListener('click', () => {
      const wasDrilling = Boolean(dashboardDrillState && dashboardDrillState.active)
      dashboardDrillState = null
      // v1.0：仪表盘下钻单标签态点击其他具体标签 → 单选聚焦切换；常规态保留多选 OR 并集
      if (wasDrilling && !historyTagFilter.has(key)) {
        historyTagFilter.clear()
        historyTagFilter.add(key)
      } else if (historyTagFilter.has(key)) {
        historyTagFilter.delete(key)
      } else {
        historyTagFilter.add(key)
      }
      // v55：选中任一筛选 → 该分支专属全开（文字+图片一次铺到底）；取消到空 → 复位二级折叠
      pendingFoldLevel = historyTagFilter.size > 0 ? Infinity : DEFAULT_FOLD_LEVEL
      renderHistoryView()
      // v76.66 靶点2：把该标签对应的分支**直接注册为活跃分支** ——
      //   否则用户点完药丸 activeBranch 仍为空，右上角 ＋/－ 静默不响应。
      //   ⚠️ 只在"选中"时注册；取消选中（回到全部）不去动它，避免抢走用户手点的分支。
      if (historyView === 'mindmap' && historyTagFilter.has(key)) {
        const tagName = key.slice(key.indexOf(':') + 1)
        if (!ctx.setActiveBranchByLabel($('#history-mindmap-container'), tagName)) {
          setStatus(t('history.branchMissingStatus', { name: tTag(tagName) }), 'warn')
        }
      }
      ctx.updateMindmapLevelUI()
      renderHistoryTagCloud()
    })
    box.appendChild(chip)
  }
  // v76.84：标签组重新可见 → 左侧竖线一起回来（与隐藏时成对，别只藏不放）
  syncHistoryTagSep()
}

function getActionModuleMeta(mod) {
  if (mod === 'action') return { title: t('history.modActionTitle'), sub: t('history.modActionSub'), empty: t('history.modActionEmpty') }
  if (mod === 'pitfall') return { title: icon('triangle-alert') + ' ' + t('history.modPitfallTitle'), sub: t('history.modPitfallSub'), empty: t('history.modPitfallEmpty') }
  return { title: icon('circle-help') + ' ' + t('history.modQuestionTitle'), sub: t('history.modQuestionSub'), empty: t('history.modQuestionEmpty') }
}

let currentActionSuggestion = null

const actionCardEls = {}

const actionArchiveOpen = { action: false, pitfall: false, question: false }

function buildActionRow(mod, it) {
  const row = document.createElement('label')
  row.className = 'action-item' + (it.done ? ' done' : '')
  row.dataset.itemId = String(it.id)
  const cb = document.createElement('input')
  cb.type = 'checkbox'
  cb.className = 'action-check'
  cb.checked = !!it.done
  cb.addEventListener('change', () => onToggleActionItem(mod, it.id, cb.checked, row))
  const txt = document.createElement('span')
  txt.className = 'action-item-text'
  txt.textContent = it.text
  row.append(cb, txt)
  return row
}

function buildActionArchive(mod, archived) {
  const box = document.createElement('div')
  box.className = 'action-archive' + (actionArchiveOpen[mod] ? ' open' : '')
  const head = document.createElement('button')
  head.type = 'button'
  head.className = 'action-archive-head'
  head.setAttribute('aria-expanded', String(!!actionArchiveOpen[mod]))
  const caret = document.createElement('span')
  caret.className = 'action-archive-caret'
  caret.textContent = '▶'
  const label = document.createElement('span')
  label.textContent = t('history.actionsArchiveLabel', { n: archived.length })
  head.append(caret, label)

  const body = document.createElement('div')
  body.className = 'action-archive-body'
  for (const it of archived) body.appendChild(buildActionRow(mod, it))

  head.addEventListener('click', () => {
    actionArchiveOpen[mod] = !actionArchiveOpen[mod]
    box.classList.toggle('open', actionArchiveOpen[mod])
    head.setAttribute('aria-expanded', String(!!actionArchiveOpen[mod]))
  })

  box.append(head, body)
  return box
}

function buildActionCard(mod, items) {
  const meta = getActionModuleMeta(mod)
  const list_ = Array.isArray(items) ? items : []
  const pending = list_.filter((it) => !it.done)
  const archived = list_.filter((it) => it.done)

  const card = document.createElement('div')
  card.className = 'action-card'

  const cardHead = document.createElement('div')
  cardHead.className = 'action-card-head'
  const cardTitle = document.createElement('div')
  cardTitle.className = 'action-card-title'
  cardTitle.innerHTML = meta.title // title 可含 Lucide 图标 SVG（静态字符串，innerHTML 安全）
  const cardSub = document.createElement('div')
  cardSub.className = 'action-card-sub'
  cardSub.textContent = meta.sub
  cardHead.append(cardTitle, cardSub)
  card.appendChild(cardHead)

  const list = document.createElement('div')
  list.className = 'action-list'
  if (list_.length === 0) {
    list.innerHTML = `<p class="empty">${meta.empty}</p>`
  } else if (pending.length === 0) {
    list.innerHTML = `<p class="empty action-all-done">${t('history.actionsAllDone')}</p>`
  } else {
    for (const it of pending) list.appendChild(buildActionRow(mod, it))
  }
  card.appendChild(list)

  // 已完成项：折叠沉底；被勾选的条目自动落到这里（取消勾选立刻回到上面的待办区）
  if (archived.length > 0) card.appendChild(buildActionArchive(mod, archived))
  return card
}

function refreshActionCard(mod) {
  const sug = currentActionSuggestion
  if (!sug || !sug.modules) return
  const card = buildActionCard(mod, sug.modules[mod] || [])
  const old = actionCardEls[mod]
  if (old && old.parentNode) old.replaceWith(card)
  actionCardEls[mod] = card
}

function buildHistoryEmptyCard(iconName, text) {
  const box = document.createElement('div')
  box.className = 'empty history-empty-card'
  const ico = document.createElement('span')
  ico.className = 'history-empty-icon'
  ico.setAttribute('aria-hidden', 'true')
  ico.innerHTML = icon(iconName)
  const tx = document.createElement('span')
  tx.textContent = String(text || '')
  box.append(ico, tx)
  return box
}

function syncActionsAllModeHint(body) {
  const hint = isEnglish()
    ? 'Action suggestions are generated per Week, Month, or Year. Switch the range above to view or generate.'
    : '行动建议按周 / 月 / 年周期生成与追踪，请先切换上方查看方式。'
  body.replaceChildren(buildHistoryEmptyCard('target', hint))
}

function syncPeriodSummaryAllModeUI(isAllMode, subtitle) {
  const noSummaryRecords = !isAllMode && getPeriodSummaryRecords().length === 0
  const periodDisabled = Boolean(isAllMode || noSummaryRecords)
  const tip = isAllMode
    ? (isEnglish() ? 'Switch to Week, Month, or Year to generate a new summary' : '请切至按周 / 按月 / 按年生成周期总结')
    : noSummaryRecords
      ? (isEnglish() ? 'No entries in this period yet' : '当前周期暂无可分析的记录')
      : ''
  for (const id of ['#history-claude', '#history-deepseek']) {
    const b = $(id)
    if (b) {
      b.disabled = periodDisabled
      b.title = periodDisabled ? tip : ''
    }
  }
  ctx.aiMenuMod.syncAiMenuDisabled('period', periodDisabled, tip)
  if (subtitle) {
    subtitle.textContent = ''
    subtitle.classList.add('hidden')
  }
}

function ensureHistoryAiToolbarSlot() {
  const row = document.querySelector('.history-toolbar-row')
  if (!row) return null
  let slot = document.getElementById('history-ai-toolbar-controls')
  if (!slot) {
    slot = document.createElement('div')
    slot.id = 'history-ai-toolbar-controls'
    slot.className = 'history-ai-toolbar-controls hidden'
    row.appendChild(slot)
  }
  let periodSlot = document.getElementById('history-ai-period-slot')
  if (!periodSlot) {
    periodSlot = document.createElement('div')
    periodSlot.id = 'history-ai-period-slot'
    periodSlot.className = 'history-ai-slot hidden'
    slot.appendChild(periodSlot)
  }
  let actionsSlot = document.getElementById('history-ai-actions-slot')
  if (!actionsSlot) {
    actionsSlot = document.createElement('div')
    actionsSlot.id = 'history-ai-actions-slot'
    actionsSlot.className = 'history-ai-slot hidden'
    slot.appendChild(actionsSlot)
  }
  const periodWrap = document.querySelector('.ai-menu-wrap[data-ai-scope="period"]')
  if (periodWrap && periodWrap.parentNode !== periodSlot) {
    periodSlot.appendChild(periodWrap)
  }
  return { slot, periodSlot, actionsSlot }
}

function syncHistoryAiToolbarControls() {
  const parts = ensureHistoryAiToolbarSlot()
  if (!parts) return
  const isSummaries = historyView === 'summaries'
  const isActions = historyView === 'actions'
  parts.slot.classList.toggle('hidden', !isSummaries && !isActions)
  parts.periodSlot.classList.toggle('hidden', !isSummaries)
  parts.actionsSlot.classList.toggle('hidden', !isActions)
}

function buildActionsHeadBtns(isAllMode, container = null) {
  const host = container || document.createElement('div')
  if (!container) host.className = 'history-ai-actions-inner'
  const noHistory = !historyRecords || historyRecords.length === 0
  const actDisabled = isAllMode || noHistory
  const actTip = isAllMode
    ? (isEnglish() ? 'Switch to Week, Month, or Year to generate suggestions' : '请切至按周 / 按月 / 按年生成行动建议')
    : noHistory
      ? (isEnglish() ? 'No entries in this period yet' : '当前周期暂无可分析的记录')
      : ''
  const claudeBtn = document.createElement('button')
  claudeBtn.className = 'btn-ghost actions-claude-btn'
  claudeBtn.innerHTML = `<span class="claude-word">Claude</span><span class="btn-suffix">${t('common.suggestWord')}</span>`
  claudeBtn.disabled = actDisabled
  claudeBtn.addEventListener('click', openActionClaudeModal)
  const genBtn = document.createElement('button')
  genBtn.className = 'btn-ghost actions-gen-btn'
  genBtn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.suggestWord')}</span>`
  genBtn.disabled = actDisabled
  genBtn.addEventListener('click', generateActions)
  ctx.aiMenuMod.wrapAiMenuPair({ scope: 'actions', kind: 'suggest', variant: 'header', align: 'right', claudeBtn, deepseekBtn: genBtn, container: host })
  ctx.aiMenuMod.syncAiMenuDisabled('actions', actDisabled, actTip)
  return host
}

let actionsRenderSeq = 0

async function renderActionsView() {
  ctx.aiMenuMod.cleanupAiMenusByScopePrefix('actions')
  const seq = ++actionsRenderSeq
  const pane = $('#history-actions')
  if (!pane) return
  // 实时读取当前 UI 周期范围（与周期总结一致，消除 250ms 防抖窗口内读到旧 historyRange 的串台）
  const mode = $('#history-mode').value || 'week'
  const { start, end, label } = computeHistoryRange()

  pane.innerHTML = ''
  currentActionSuggestion = null
  for (const k of Object.keys(actionCardEls)) delete actionCardEls[k]

  const head = document.createElement('div')
  head.className = 'actions-head hidden'
  const headText = document.createElement('div')
  headText.className = 'actions-head-text'
  const title = document.createElement('div')
  title.className = 'actions-head-title'
  title.innerHTML = icon('target') + ' ' + t('history.actionsTitle')
  const sub = document.createElement('div')
  sub.className = 'actions-head-sub hidden'
  const isAllMode = mode === 'all'
  sub.textContent = ''
  headText.append(title, sub)
  head.appendChild(headText)
  pane.appendChild(head)

  const toolbarParts = ensureHistoryAiToolbarSlot()
  if (toolbarParts && toolbarParts.actionsSlot) {
    toolbarParts.actionsSlot.replaceChildren()
    buildActionsHeadBtns(isAllMode, toolbarParts.actionsSlot)
  } else {
    head.appendChild(buildActionsHeadBtns(isAllMode))
  }
  syncHistoryAiToolbarControls()

  const body = document.createElement('div')
  body.className = 'actions-body'
  pane.appendChild(body)

  if (isAllMode) {
    syncActionsAllModeHint(body)
    return
  }

  if (!historyRecords || historyRecords.length === 0) {
    body.replaceChildren(buildHistoryEmptyCard('target', t('history.actionsNoRecords')))
    return
  }

  let sug = null
  try {
    sug = await ctx.invoke('listActionSuggestion', mode, start, end)
    if (seq !== actionsRenderSeq) return
  } catch (err) {
    if (seq !== actionsRenderSeq) return
    body.innerHTML = `<p class="empty">${t('history.actionsLoadFailed', { msg: err.message })}</p>`
    return
  }

  if (!sug) {
    body.replaceChildren(buildHistoryEmptyCard('target', t('history.actionsEmpty')))
    return
  }

  // v57：留一份本地快照 —— 勾选后就地改它再重渲染单卡，无需重新读库
  currentActionSuggestion = sug

  // 三大模块卡片（每张卡内部再分为「待办行动区」+「已完成项折叠归档区」）
  for (const mod of ['action', 'pitfall', 'question']) {
    const card = buildActionCard(mod, (sug.modules && sug.modules[mod]) || [])
    actionCardEls[mod] = card
    body.appendChild(card)
  }
}

async function generateActions(event) {
  if (!historyRecords || historyRecords.length === 0) {
    setStatus(t('actionsModal.needHistoryForGen'), 'warn')
    return
  }
  if (!(await ctx.aiMenuMod.ensureActiveAiKeyReady())) return
  const force = !!(event && event.shiftKey)
  const mode = historyRange.mode || $('#history-mode').value || 'week'
  const genBtn = document.querySelector('.actions-gen-btn')
  const restoreBtn = () => {
    ctx.aiMenuMod.setAiMenuBusy('actions', false)
    if (genBtn) {
      genBtn.disabled = !historyRecords || historyRecords.length === 0
      genBtn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.suggestWord')}</span>`
      ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn(genBtn)
    }
  }
  ctx.aiMenuMod.setAiMenuBusy('actions', true, t('actionsModal.genAnalyzingBtn'))
  if (genBtn) {
    genBtn.disabled = true
    genBtn.textContent = t('actionsModal.genAnalyzingBtn')
  }
  setStatus(t('actionsModal.genLoadingStatus'), 'loading')
  try {
    const res = await ctx.invoke('syncActionSuggestions', {
      periodType: mode,
      startDate: historyRange.start,
      endDate: historyRange.end,
      force
    })
    restoreBtn()
    if (res.mode === 'noop') {
      // v1.0：内容无变化时补清晰轻提示，不再静默无反应
      setStatus(
        isEnglish()
          ? 'No new changes in this period — suggestions are up to date (Shift+click to regenerate)'
          : '当前周期笔记无变化，行动建议已是最新；按住 Shift 点击可强制重新生成',
        'ok'
      )
      return
    }
    await renderActionsView()
    const providerNote = res.providerName ? `（${res.providerName}${res.fellBack ? `，已切换兜底模型 ${res.modelUsed}` : ''}）` : ''
    const failNote = res.failedDates && res.failedDates.length > 0
      ? t('actionsModal.actionGenFailNote', { n: res.failedDates.length })
      : ''
    if (res.mode === 'full') {
      setStatus(t('actionsModal.actionGenFull', { provider: providerNote, fail: failNote }), 'ok')
    } else if (res.mode === 'revise') {
      if (res.contentChanged === false) {
        setStatus(t('actionsModal.actionGenNoChange'), 'ok')
      } else {
        const n = (res.changedDates || []).length - (res.failedDates || []).length
        setStatus(t('actionsModal.actionGenRevise', { n, provider: providerNote, fail: failNote }), res.failedDates.length ? 'warn' : 'ok')
      }
    } else if (res.mode === 'delete_only') {
      setStatus(t('actionsModal.actionGenDeleteOnly'), 'ok')
    } else if (res.mode === 'bootstrap') {
      setStatus(t('actionsModal.actionGenBootstrap'), 'ok')
    }
  } catch (err) {
    restoreBtn()
    if (err.code === 'CANCELLED') {
      setStatus(t('actionsModal.actionGenCancelled'), 'warn')
    } else {
      setStatus(t('actionsModal.actionGenFailed', { msg: err.message }), 'error')
    }
  }
}

let actionClaudePeriod = { type: 'week', start: '', end: '', label: '' }

let actionClaudeParsed = null

function openActionClaudeModal() {
  if (!historyRecords || historyRecords.length === 0) {
    setStatus(t('actionsModal.needHistoryFirst'), 'warn')
    return
  }
  actionClaudePeriod = {
    type: historyRange.mode || $('#history-mode').value || 'week',
    start: historyRange.start,
    end: historyRange.end,
    label: historyRange.label || ''
  }
  actionClaudeParsed = null
  $('#action-claude-paste').value = ''
  $('#action-claude-paste-wrap')?.classList.remove('hidden')
  $('#action-claude-parsed-bar')?.classList.add('hidden')
  const repasteBtn = $('#action-claude-repaste-btn')
  if (repasteBtn) repasteBtn.textContent = t('today.claudeRepasteBtn')
  $('#action-claude-preview-list').innerHTML = ''
  $('#action-claude-preview').classList.add('hidden')
  $('#action-claude-hint').textContent = t('today.claudeAutoCopyingHint')
  $('#action-claude-hint').className = 'status'
  const saveBtn = $('#action-claude-save')
  if (saveBtn) {
    saveBtn.disabled = true
    saveBtn.innerHTML = icon('save') + ' <span data-i18n="actionsModal.saveBtn">' + escapeHtml(t('actionsModal.saveBtn')) + '</span>'
  }
  const periodInfoEl = $('#action-claude-period-info')
  if (periodInfoEl) {
    periodInfoEl.textContent = t('actionsModal.periodInfo', {
      label: actionClaudePeriod.label,
      start: actionClaudePeriod.start,
      end: actionClaudePeriod.end
    })
  }
  show('#action-claude-modal')
  void onActionClaudeCopy()
  requestAnimationFrame(() => $('#action-claude-paste')?.focus())
}

async function onActionClaudeCopy() {
  try {
    const res = await ctx.invoke('prepareActionClaude', actionClaudePeriod.type, actionClaudePeriod.start, actionClaudePeriod.end)
    $('#action-claude-hint').textContent = t('actionsModal.copiedHint', { chars: res.copiedChars, dates: res.dates })
    $('#action-claude-hint').className = 'status ok'
    $('#action-claude-paste').focus()
  } catch (err) {
    $('#action-claude-hint').textContent = `❌ ${err.message}`
    $('#action-claude-hint').className = 'status error'
  }
}

async function onActionClaudePreview() {
  const pasted = $('#action-claude-paste').value.trim()
  if (!pasted) {
    $('#action-claude-hint').textContent = t('actionsModal.pasteFirst')
    $('#action-claude-hint').className = 'status warn'
    return
  }
  try {
    const res = await ctx.invoke('parseActionClaudeReply', pasted)
    if (!res.ok) {
      $('#action-claude-hint').textContent = `⚠️ ${res.reason}`
      $('#action-claude-hint').className = 'status warn'
      $('#action-claude-preview').classList.add('hidden')
      $('#action-claude-save').disabled = true
      return
    }
    actionClaudeParsed = res.modules
    const box = $('#action-claude-preview-list')
    box.innerHTML = ''
    const meta = [
      ['action', t('actionsModal.modAction')],
      ['pitfall', t('actionsModal.modPitfall')],
      ['question', t('actionsModal.modQuestion')]
    ]
    for (const [mod, name] of meta) {
      const items = actionClaudeParsed[mod] || []
      const head = document.createElement('div')
      head.className = 'action-preview-head'
      head.innerHTML = `<span class="badge">${escapeHtml(t('actionsModal.itemCountBadge', { name, n: items.length }))}</span>`
      box.appendChild(head)
      for (const it of items.slice(0, 8)) {
        const row = document.createElement('div')
        row.className = 'action-preview-item'
        row.textContent = `• ${it.text}${it.sources && it.sources.length ? t('actionsModal.itemSources', { sources: it.sources.join(', ') }) : ''}`
        box.appendChild(row)
      }
    }
    $('#action-claude-preview').classList.remove('hidden')
    $('#action-claude-paste-wrap')?.classList.add('hidden')
    $('#action-claude-parsed-bar')?.classList.remove('hidden')
    const repasteBtn = $('#action-claude-repaste-btn')
    if (repasteBtn) repasteBtn.textContent = t('today.claudeRepasteBtn')
    $('#action-claude-hint').textContent = t('actionsModal.previewReadyHint')
    $('#action-claude-hint').className = 'status ok'
    $('#action-claude-save').disabled = false
  } catch (err) {
    $('#action-claude-hint').textContent = t('actionsModal.parseFailed', { msg: err.message })
    $('#action-claude-hint').className = 'status error'
  }
}

let isSavingActionClaude = false

async function onActionClaudeSave() {
  if (!actionClaudeParsed || isSavingActionClaude) return
  isSavingActionClaude = true
  const saveBtn = $('#action-claude-save')
  if (saveBtn) {
    saveBtn.disabled = true
    saveBtn.textContent = t('actionsModal.savingBtn')
  }
  try {
    await ctx.invoke('saveActionManual', actionClaudePeriod.type, actionClaudePeriod.start, actionClaudePeriod.end, actionClaudeParsed)
    hide('#action-claude-modal')
    await renderActionsView()
    setStatus(t('actionsModal.savedStatus', { label: actionClaudePeriod.label || actionClaudePeriod.start }), 'ok')
  } catch (err) {
    $('#action-claude-hint').textContent = t('actionsModal.saveFailed', { msg: err.message })
    $('#action-claude-hint').className = 'status error'
  } finally {
    isSavingActionClaude = false
    if (saveBtn) {
      saveBtn.disabled = false
      saveBtn.innerHTML = icon('save') + ' <span data-i18n="actionsModal.saveBtn">' + escapeHtml(t('actionsModal.saveBtn')) + '</span>'
    }
  }
}

const togglingActionIds = new Set()

async function onToggleActionItem(mod, itemId, done, rowEl) {
  const key = Number(itemId)
  if (togglingActionIds.has(key)) return
  togglingActionIds.add(key)
  if (rowEl) rowEl.classList.toggle('done', done) // 即时反馈（IPC 回来前）
  let res = null
  try {
    try {
      res = await ctx.invoke('toggleActionItem', itemId, done)
    } catch (err) {
      setStatus(t('actionsModal.toggleFailed', { msg: err.message }), 'error')
      if (rowEl) rowEl.classList.toggle('done', !done)
      return
    }
    if (!res) {
      setStatus(t('actionsModal.toggleNotFound'), 'error')
      if (rowEl) rowEl.classList.toggle('done', !done)
      return
    }
    // 就地更新本地快照（不重新读库），再重渲染这一张卡完成「沉底 / 回迁」
    const arr = (currentActionSuggestion && currentActionSuggestion.modules && currentActionSuggestion.modules[mod]) || []
    const item = arr.find((x) => Number(x.id) === Number(itemId))
    if (item) {
      item.done = !!done
      item.completed_at = done ? res.completed_at || null : null
    }
    refreshActionCard(mod)
    if (done) setStatus(t('history.actionsDoneStatus'), 'ok')
  } finally {
    togglingActionIds.delete(key)
  }
}

let periodSummarySeq = 0

async function loadPeriodSummaryView() {
  const seq = ++periodSummarySeq
  const pane = $('#history-period-summaries')
  const currentBox = $('#period-summary-current')
  const subtitle = $('#period-summary-subtitle')
  // v56 修复「范围错位」：唯一依据 = 当前「查看方式」下拉框 + 该粒度对应的日期控件。
  // 旧版直接沿用 historyRange（只有点过「查询」才刷新），于是出现「选择器已切到按周、
  // 下方却仍按上一次查询的按年展示年总结」的上下脱节 + 镜像重复。现在改为实时取 UI 状态，
  // 并严格按 period_type + 时间范围精确匹配：按周只查 week、按月只查 month、按年只查 year，
  // 绝不跨粒度回退展示。
  const mode = $('#history-mode').value || 'week'
  const isAllMode = mode === 'all'
  const { start, end, label } = computeHistoryRange()
  const typeText = periodTypeText(mode)
  periodRangeInSync =
    !!historyDataRange &&
    historyDataRange.mode === mode &&
    historyDataRange.start === start &&
    historyDataRange.end === end

  syncPeriodSummaryAllModeUI(isAllMode, subtitle, label, typeText)
  syncHistoryAiToolbarControls()
  currentBox.innerHTML = `<p class="empty">${t('history.periodLoading')}</p>`

  try {
    const queryFilter = isAllMode ? { limit: 50 } : { periodType: mode, startDate: start, endDate: end, limit: 20 }
    const fetched = await ctx.invoke('listPeriodSummaries', queryFilter)
    if (seq !== periodSummarySeq) return
    currentPeriodSummaries = fetched
    // v76.31：移除空态里的「生成本周总结」冗余按钮 —— 右上角已有「用 Claude 总结本周期 /
    // 用DeepSeek总结」两枚常驻按钮，空态再放一个同功能入口既重复又抢视线。
    // 空态文案顺带指引到右上角入口。
    renderPeriodSummaryCards(currentBox, currentPeriodSummaries, {
      emptyText: t('history.periodEmpty'),
      showTitle: Boolean(isAllMode || currentPeriodSummaries.length > 1)
    })
  } catch (err) {
    if (seq !== periodSummarySeq) return
    currentBox.innerHTML = `<p class="empty">${t('history.periodLoadFailed', { msg: err.message })}</p>`
  }
  pane.scrollTop = 0
}

function isAiPromptRecord(record) {
  if (!record) return false
  if (String(record.manual_category || '').trim() === 'AI提示词') return true
  if (String(record.manual_tag || '').trim() === 'AI提示词') return true
  const stack = Array.isArray(record.points) ? [...record.points] : []
  while (stack.length > 0) {
    const p = stack.pop()
    if (!p) continue
    if (String(p.category || '').trim() === 'AI提示词' || String(p.tag || '').trim() === 'AI提示词') return true
    if (Array.isArray(p.children) && p.children.length) stack.push(...p.children)
  }
  return false
}

function getPeriodSummaryRecords() {
  return (historyRecords || []).filter((r) => !isAiPromptRecord(r))
}

async function onGenerateCurrentPeriodSummary() {
  const mode = $('#history-mode').value || 'week'
  const periodWord = { week: t('history.periodWordWeek'), month: t('history.periodWordMonth'), year: t('history.periodWordYear') }[mode] || t('history.periodWordDefault')
  if (!periodRangeInSync) await loadHistory()
  const summarySource = getPeriodSummaryRecords()
  if (summarySource.length === 0) {
    setStatus(t('history.periodNoRecords', { type: periodWord }), 'warn')
    return
  }
  ctx.openClaudeHistoryModal()
}

function buildPeriodAggText() {
  const byDate = new Map()
  for (const r of getPeriodSummaryRecords()) {
    if (!byDate.has(r.record_date)) byDate.set(r.record_date, [])
    byDate.get(r.record_date).push(r.content)
  }
  const parts = []
  for (const [date, contents] of byDate) {
    parts.push(`【${date}】\n${contents.join('\n')}`)
  }
  return parts.join('\n\n')
}

function restorePeriodDeepSeekBtn(btn) {
  ctx.aiMenuMod.setAiMenuBusy('period', false)
  if (!btn) return
  btn.disabled = false
  btn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
  ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn(btn)
}

let isGeneratingPeriodDeepSeek = false

async function onGeneratePeriodDeepSeek() {
  if (isGeneratingPeriodDeepSeek) return
  isGeneratingPeriodDeepSeek = true
  const btn = $('#history-deepseek')
  const restore = () => { isGeneratingPeriodDeepSeek = false; restorePeriodDeepSeekBtn(btn) }
  ctx.aiMenuMod.setAiMenuBusy('period', true, t('history.periodDeepSeekGeneratingBtn'))
  if (btn) {
    btn.disabled = true
    btn.textContent = t('history.periodDeepSeekGeneratingBtn')
  }
  try {
    if (!periodRangeInSync) await loadHistory()
  } catch (err) {
    restore()
    throw err
  }
  const mode = historyRange.mode || $('#history-mode').value || 'week'
  const typeText = periodTypeText(mode)
  const periodWordShort = { week: t('history.periodWordWeek'), month: t('history.periodWordMonth'), year: t('history.periodWordYear') }[mode] || t('history.periodWordDefault')
  const summarySource = getPeriodSummaryRecords()
  if (summarySource.length === 0) {
    restore()
    setStatus(t('history.periodNoRecords', { type: periodWordShort }), 'warn')
    return
  }
  if (!(await ctx.aiMenuMod.ensureActiveAiKeyReady())) {
    restore()
    return
  }
  setStatus(t('history.periodDeepSeekGeneratingStatus', { type: typeText }), 'loading')
  try {
    const saved = await ctx.invoke('generatePeriodDeepseek', {
      periodType: mode,
      startDate: historyRange.start,
      endDate: historyRange.end,
      periodLabel: (historyRange.label || '').replace(/^[^：]*：/, ''),
      recordCount: summarySource.length,
      aggText: buildPeriodAggText(),
      periodWord: { week: '周', month: '月', year: '年' }[mode] || '周'
    })
    restore()
    const note = saved.providerName
      ? ` (${saved.providerName}${saved.fellBack ? t('history.periodDeepSeekFallbackNote', { model: saved.modelUsed }) : ''})`
      : ''
    setStatus(t('history.periodDeepSeekSaved', { type: typeText, note }), 'ok')
    await loadPeriodSummaryView()
  } catch (err) {
    restore()
    setStatus(t('history.periodGenerateFailed', { msg: err.message }), 'error')
  }
}

function allPeriodSummaryRows() {
  const map = new Map()
  for (const s of currentPeriodSummaries) {
    if (s && s.id != null) map.set(Number(s.id), s)
  }
  return map
}

function periodTypeText(type) {
  if (type === 'all') return getAllTimeModeLabel()
  return { week: t('history.periodTypeWeek'), month: t('history.periodTypeMonth'), year: t('history.periodTypeYear') }[type] || t('history.periodTypeDefault')
}

function renderPeriodSummaryCards(container, summaries, empty) {
  const opt = typeof empty === 'string' ? { emptyText: empty } : empty || {}
  container.innerHTML = ''
  if (!summaries || summaries.length === 0) {
    const box = buildHistoryEmptyCard('clipboard-list', opt.emptyText || t('history.periodEmpty'))
    if (opt.actionText && typeof opt.onAction === 'function') {
      const cta = document.createElement('button')
      cta.className = 'btn-ghost period-summary-empty-cta'
      cta.innerHTML = icon('sparkles') + ' ' + opt.actionText
      cta.addEventListener('click', opt.onAction)
      box.appendChild(cta)
    }
    container.appendChild(box)
    return
  }

  const showTitle = opt.showTitle !== undefined ? Boolean(opt.showTitle) : summaries.length > 1

  for (const s of summaries) {
    const card = document.createElement('div')
    card.className = 'period-summary-card' + (showTitle ? '' : ' is-single-minimal')

    const meta = document.createElement('div')
    meta.className = 'period-summary-meta'

    if (showTitle) {
      const title = document.createElement('div')
      title.className = 'period-summary-title'
      title.textContent = `${periodTypeText(s.period_type)} · ${s.period_label || `${s.period_start} ~ ${s.period_end}`}`
      meta.appendChild(title)
    }

    const info = document.createElement('div')
    info.className = 'period-summary-info'
    info.textContent = t('history.summaryMeta', { n: s.record_count || 0 })

    meta.appendChild(info)

    const actions = document.createElement('div')
    actions.className = 'period-summary-card-actions'
    const copy = document.createElement('button')
    copy.className = 'btn-ghost'
    copy.dataset.summaryCopy = s.id
    copy.innerHTML = icon('clipboard-list') + ' ' + t('history.summaryCardCopy')
    const exportBtn = document.createElement('button')
    exportBtn.className = 'btn-ghost'
    exportBtn.dataset.summaryExport = s.id
    exportBtn.textContent = '⬇ ' + t('history.summaryCardExport')
    const del = document.createElement('button')
    del.className = 'btn-ghost period-summary-del'
    del.dataset.summaryDelete = s.id
    del.title = t('history.summaryCardDelete')
    del.innerHTML = icon('trash-2') + ' ' + t('history.summaryCardDelete')
    bindTwoStepConfirm(del, {
      getArmedLabel: () => (isEnglish() ? 'Confirm?' : '确认删除？'),
      onConfirm: () => deletePeriodSummaryById(s.id, { skipConfirm: true })
    })
    actions.append(copy, exportBtn, del)

    const body = document.createElement('div')
    body.className = 'period-summary-content'
    body.dataset.summaryId = String(s.id)
    body.title = t('history.periodSummaryEditHint')
    body.tabIndex = 0
    body.textContent = s.content || ''

    const enterInlineEdit = () => {
      if (body.dataset.editing === '1') return
      body.dataset.editing = '1'
      body.classList.add('is-editing')
      const origText = String(s.content || '')
      const ta = document.createElement('textarea')
      ta.className = 'period-summary-editor'
      ta.value = origText
      ta.spellcheck = false
      body.innerHTML = ''
      body.appendChild(ta)
      const autoResize = () => {
        ta.style.height = 'auto'
        ta.style.height = `${Math.min(420, Math.max(140, ta.scrollHeight + 4))}px`
        ta.style.overflowY = 'auto'
      }
      autoResize()
      ta.addEventListener('input', autoResize)
      ta.focus()
      try {
        const end = ta.value.length
        ta.setSelectionRange(end, end)
      } catch {}

      let done = false
      const finishEdit = async () => {
        if (done) return
        done = true
        const nextText = ta.value.trim()
        body.dataset.editing = ''
        body.classList.remove('is-editing')
        if (!nextText) {
          body.textContent = origText
          setStatus(t('history.periodSummaryEmptyWarn'), 'warn')
          return
        }
        if (nextText === origText.trim()) {
          body.textContent = origText
          return
        }
        body.textContent = nextText
        try {
          await ctx.invoke('updatePeriodSummaryContent', Number(s.id), nextText)
          s.content = nextText
          setStatus(t('history.periodSummarySaved'), 'ok')
        } catch (err) {
          body.textContent = origText
          setStatus(t('history.periodSummarySaveFailed', { msg: err.message }), 'error')
        }
      }

      ta.addEventListener('blur', () => { void finishEdit() })
      ta.addEventListener('keydown', (e) => {
        if (isImeCooling(e)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          e.stopImmediatePropagation()
          void finishEdit()
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          e.stopPropagation()
          e.stopImmediatePropagation()
          void finishEdit()
        }
      })
    }

    body.addEventListener('click', (e) => {
      if (e.target && e.target.tagName === 'TEXTAREA') return
      enterInlineEdit()
    })

    card.append(meta, actions, body)
    container.appendChild(card)
  }
}

async function copyPeriodSummaryById(id) {
  const summary = allPeriodSummaryRows().get(Number(id))
  if (!summary) {
    setStatus(t('history.periodNoSummaryCopy'), 'warn')
    return
  }
  try {
    await writeClipboardText(summary.content || '')
    setStatus(t('history.periodCopied'), 'ok')
  } catch (err) {
    setStatus(t('history.periodCopyFailed', { msg: err.message }), 'error')
  }
}

async function writeClipboardText(text) {
  const payload = String(text ?? '')
  // v1.0 (B7)：Electron 桌面端优先走主进程 clipboard:writeText IPC（preload 暴露为 writeClipboard），避免 file:// 下 navigator.clipboard 不可靠或静默失败
  const nativeWrite = window.api && (typeof window.api.writeClipboard === 'function' ? window.api.writeClipboard : (typeof window.api.writeClipboardText === 'function' ? window.api.writeClipboardText : null))
  if (nativeWrite) {
    try {
      const res = await nativeWrite(payload)
      if (!res || res.ok !== false) return
    } catch {
      /* 降级浏览器原生剪贴板 */
    }
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(payload)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = payload
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error(t('history.clipboardUnavailable'))
}

async function exportPeriodSummaryById(id) {
  const summary = allPeriodSummaryRows().get(Number(id))
  if (!summary) {
    setStatus(t('history.periodNoSummaryExport'), 'warn')
    return
  }
  const title = `${periodTypeText(summary.period_type)}_${summary.period_label || `${summary.period_start}_${summary.period_end}`}`
  const markdown = buildPeriodSummaryMarkdown(summary)
  try {
    const res = await ctx.invoke('exportPeriodSummaryMarkdown', { title, content: markdown })
    if (!res.canceled) setStatus(t('history.periodExported', { path: res.saved }), 'ok')
  } catch (err) {
    setStatus(t('history.periodExportFailed', { msg: err.message }), 'error')
  }
}

async function deletePeriodSummaryById(id, opts = {}) {
  if (!opts.skipConfirm) {
    const summary = allPeriodSummaryRows().get(Number(id))
    const what = summary
      ? `${periodTypeText(summary.period_type)} (${summary.period_label || `${summary.period_start} ~ ${summary.period_end}`})`
      : t('history.deleteSummaryFallback')
    const confirmed = await showConfirmDialog({
      title: t('history.deleteSummaryTitle'),
      message: t('history.deleteSummaryConfirm', { what }),
      confirmText: t('common.delete'),
      cancelText: t('common.cancel'),
      isDanger: true
    })
    if (!confirmed) return
  }
  try {
    const res = await ctx.invoke('deletePeriodSummary', Number(id))
    ctx.flushVaultMirror()
    await loadHistory()
    renderHistoryView()
    const extra = res && res.mirrorDeleted ? t('history.deleteSummaryMirrorExtra', { n: res.mirrorDeleted }) : ''
    setStatus(t('history.deleteSummaryOk', { extra }), 'ok')
  } catch (err) {
    setStatus(t('common.deleteFailed', { msg: err.message }), 'error')
  }
}

function buildPeriodSummaryMarkdown(summary) {
  const label = summary.period_label || `${summary.period_start} ~ ${summary.period_end}`
  return [
    `# ${periodTypeText(summary.period_type)}：${label}`,
    '',
    `- 时间范围：${summary.period_start} ~ ${summary.period_end}`,
    `- 汇总记录数：${summary.record_count || 0}`,
    `- 生成时间：${summary.generated_at || ''}`,
    '',
    '---',
    '',
    summary.content || ''
  ].join('\n')
}

function appendHighlighted(parent, text, kw) {
  const s = String(text == null ? '' : text)
  if (!kw) {
    parent.appendChild(document.createTextNode(s))
    return
  }
  const lower = s.toLowerCase()
  const k = String(kw).toLowerCase()
  let i = 0
  while (true) {
    const hit = lower.indexOf(k, i)
    if (hit < 0) {
      parent.appendChild(document.createTextNode(s.slice(i)))
      break
    }
    if (hit > i) parent.appendChild(document.createTextNode(s.slice(i, hit)))
    const mk = document.createElement('mark')
    mk.textContent = s.slice(hit, hit + k.length)
    parent.appendChild(mk)
    i = hit + k.length
  }
}

function richFragment(text, kw) {
  const frag = document.createDocumentFragment()
  const s = String(text == null ? '' : text)
  for (const part of s.split(/(`[^`\n]+`)/g)) {
    if (!part) continue
    const isCode = part.length > 2 && part[0] === '`' && part[part.length - 1] === '`'
    if (!isCode) {
      appendHighlighted(frag, part, kw)
      continue
    }
    const code = document.createElement('code')
    code.className = 'inline-code'
    if (code.dataset) {
      code.dataset.mdRaw = part
    } else {
      code.dataset = { mdRaw: part }
    }
    if (typeof code.setAttribute === 'function') {
      try { code.setAttribute('data-md-raw', part) } catch {}
    }
    appendHighlighted(code, part.slice(1, -1), kw)
    frag.appendChild(code)
  }
  return frag
}

function highlightFragment(text, kw) {
  return richFragment(text, kw)
}

const hasContent = (p) => p && typeof p === 'object' && String(p.content || '').trim() !== ''

function buildOutlinePoints(listEl, points, kw, depth = 0) {
  for (const p of points || []) {
    if (!hasContent(p)) continue
    const li = document.createElement('li')
    li.className = depth === 0 ? 'point-item tl-point-l1' : 'point-item tl-point-l2'
    const text = document.createElement('span')
    text.className = 'point-text'
    text.appendChild(highlightFragment(String(p.content), kw))
    li.appendChild(text)
    listEl.appendChild(li)
    if (p.children && p.children.length > 0) {
      const childList = document.createElement('ul')
      buildOutlinePoints(childList, p.children, kw, depth + 1)
      listEl.appendChild(childList)
    }
  }
}

function buildRawRecordEntry(record, kw) {
  const det = document.createElement('details')
  det.className = 'raw-record-entry'
  if (kw && String(record.content || '').toLowerCase().includes(kw)) det.open = true
  const sum = document.createElement('summary')
  sum.textContent = t('history.rawRecordEntry')
  det.appendChild(sum)
  const full = document.createElement('div')
  full.className = 'tl-full'
  full.appendChild(highlightFragment(String(record.content || ''), kw))
  det.appendChild(full)
  return det
}

function buildFullRawElement(record, kw) {
  const wrap = document.createElement('div')
  wrap.className = 'raw-full'
  wrap.appendChild(highlightFragment(String(record.content || ''), kw))
  return wrap
}

function buildHistoryImages(record) {
  const filenames = (record.images || []).filter(Boolean)
  if (filenames.length === 0) return null
  const box = document.createElement('div')
  box.className = 'record-images'
  for (const filename of filenames) {
    const thumb = document.createElement('div')
    thumb.className = 'thumb'
    const img = document.createElement('img')
    img.className = 'rec-img'
    img.src = imgUrl(filename)
    img.loading = 'lazy'
    img.decoding = 'async'
    img.alt = t('history.imageAlt')
    img.addEventListener('click', () => ctx.offlineLbMod.openLightbox(img.src, img))
    thumb.appendChild(img)
    box.appendChild(thumb)
  }
  return box
}

function buildHistoryFiles(record) {
  const files = (record.files || []).filter((f) => f && (f.originalName || f.filename))
  if (files.length === 0) return null
  const box = document.createElement('div')
  box.className = 'record-files'
  for (const f of files) {
    const ext = ((f.filename || '').split('.').pop() || '').toLowerCase()
    const chip = document.createElement('span')
    chip.className = 'file-chip file-chip-open'
    chip.setAttribute('role', 'button')
    chip.tabIndex = 0
    const icon = document.createElement('span')
    icon.className = 'file-chip-icon'
    icon.innerHTML = ctx.fileIcon(ext)
    const fullName = f.originalName || f.filename || ''
    const name = document.createElement('span')
    name.className = 'file-chip-name'
    name.textContent = ctx.middleEllipsisFileName(fullName, 24)
    name.title = fullName
    chip.append(icon, name)
    chip.addEventListener('click', () => ctx.openAttachment(f.filename))
    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        ctx.openAttachment(f.filename)
      }
    })
    box.appendChild(chip)
  }
  return box
}

function buildTimelineFoldableRawElement(record, kw) {
  const rawDisplay = straightenQuotes(String(record.content || ''))
  const wrapEl = document.createElement('div')
  wrapEl.className = 'raw-full'
  wrapEl.dataset.rawContent = String(record.content || '')
  const scriptMeta = parseScriptRecordContent(rawDisplay)
  const foldKey = `tl-${record.id}`
  if (scriptMeta.isScript) {
    const rawLines = rawDisplay.split(/\r?\n/)
    const firstIdx = rawLines.findIndex((l) => l.trim().length > 0)
    const headText = rawLines.slice(0, firstIdx + 1).join('\n')
    const tailText = '\n' + rawLines.slice(firstIdx + 1).join('\n')
    const headSpan = document.createElement('span')
    headSpan.className = 'record-fold-head'
    headSpan.appendChild(highlightFragment(headText, kw))
    const tailSpan = document.createElement('span')
    tailSpan.className = 'record-fold-tail'
    tailSpan.appendChild(highlightFragment(tailText, kw))
    wrapEl.replaceChildren(headSpan, tailSpan)
    return ctx.wrapRecordContentFold(foldKey, wrapEl, 'script')
  }
  wrapEl.appendChild(highlightFragment(rawDisplay, kw))
  if (scriptMeta.totalRawLines > ctx.RECORD_FOLD_LINE_LIMIT) {
    return ctx.wrapRecordContentFold(foldKey, wrapEl, 'long')
  }
  return wrapEl
}

function upgradeTallTimelineRecords(paneEl) {
  if (!paneEl || !paneEl.isConnected) return
  paneEl.querySelectorAll('.tl-record').forEach((item) => {
    const rawEl = item.querySelector(':scope > .raw-full')
    if (!rawEl) return
    const cs = getComputedStyle(rawEl)
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.8
    if (rawEl.clientWidth > 0 && rawEl.scrollHeight > Math.round(lh * ctx.RECORD_FOLD_VISUAL_LINES + 8)) {
      const nextSibling = rawEl.nextSibling
      const wrap = ctx.wrapRecordContentFold(`tl-${item.dataset.recordId}`, rawEl, 'long')
      const refNode = nextSibling && nextSibling.parentNode === item ? nextSibling : null
      item.insertBefore(wrap, refNode)
      const stage = wrap.querySelector('.record-fold-stage')
      const fade = stage && stage.querySelector('.record-fold-fade')
      if (stage && rawEl.parentNode !== stage) {
        stage.insertBefore(rawEl, fade && fade.parentNode === stage ? fade : null)
      }
    }
  })
}

function renderHistoryRecordBody(record, kw, opts = {}) {
  const frag = document.createDocumentFragment()
  // v72（BUG-005）：周期总结行（周/月/年）会以一条记录的形式落在**周期结束日**上。
  // 时间线此前对它不显示任何标识，与日视图（有「周总结 2026-09-07 ~ 2026-09-13」徽章）口径不一致，
  // 会让人误以为那天真写了那么多内容。这里补上与日视图同款的周期徽章（纯展示，不改任何数据）。
  const periodNames = { week: t('history.periodTypeWeek'), month: t('history.periodTypeMonth'), year: t('history.periodTypeYear') }
  if (periodNames[record.period_type]) {
    const badge = document.createElement('span')
    badge.className = 'record-period-badge'
    badge.textContent =
      periodNames[record.period_type] + (record.period_range ? ' ' + record.period_range : '')
    frag.appendChild(badge)
  }
  const points = (record.points || []).filter(hasContent)
  const imgs = buildHistoryImages(record)
  const files = buildHistoryFiles(record)
  if (points.length > 0) {
    const list = document.createElement('ul')
    list.className = 'point-tree'
    buildOutlinePoints(list, points, kw)
    frag.appendChild(list)
    if (imgs) frag.appendChild(imgs)
    if (files) frag.appendChild(files)
    frag.appendChild(buildRawRecordEntry(record, kw))
  } else if (record.summary && String(record.summary).trim()) {
    const sumBlock = document.createElement('div')
    sumBlock.className = 'record-summary'
    const label = document.createElement('span')
    label.className = 'label'
    label.textContent = t('history.aiSummaryLabel')
    sumBlock.appendChild(label)
    sumBlock.appendChild(highlightFragment(String(record.summary), kw))
    frag.appendChild(sumBlock)
    if (imgs) frag.appendChild(imgs)
    if (files) frag.appendChild(files)
    frag.appendChild(buildRawRecordEntry(record, kw))
  } else {
    frag.appendChild(opts && opts.foldRaw ? buildTimelineFoldableRawElement(record, kw) : buildFullRawElement(record, kw))
    if (imgs) frag.appendChild(imgs)
    if (files) frag.appendChild(files)
  }
  return frag
}

function renderOutlineView(records) {
  const pane = $('#history-outline')
  const kw = historyHighlight.trim().toLowerCase()
  pane.innerHTML = ''

  if (!records || records.length === 0) {
    pane.innerHTML =
      '<p class="empty">' +
      (historyTagFilter.size ? t('history.emptyFilterList') : t('history.emptyRange')) +
      '</p>'
    return
  }

  // 按日期分组并升序排列（同一天内按记录 id 升序）
  const byDate = new Map()
  for (const r of records) {
    if (!byDate.has(r.record_date)) byDate.set(r.record_date, [])
    byDate.get(r.record_date).push(r)
  }
  const dates = [...byDate.keys()].sort()

  for (const date of dates) {
    const recs = byDate.get(date)
    const dayEl = document.createElement('details')
    dayEl.className = 'ol-cat'
    dayEl.open = true // 大纲父节点永远自动完全展开，点按即看，无需额外点击
    const daySummary = document.createElement('summary')
    daySummary.append(highlightFragment(fmtDayLabel(date), kw))
    const dayCnt = document.createElement('span')
    dayCnt.className = 'ol-count'
    dayCnt.textContent = t('history.outlineCount', { n: recs.length })
    daySummary.appendChild(dayCnt)
    dayEl.appendChild(daySummary)

    recs.forEach((record, index) => {
      const recEl = document.createElement('div')
      recEl.className = 'ol-record'
      if (index > 0) recEl.classList.add('ol-record-plus') // 同日期多条记录并列分隔
      if (kw && (record.content || '').toLowerCase().includes(kw)) recEl.classList.add('hl-match')
      recEl.appendChild(renderHistoryRecordBody(record, kw))
      dayEl.appendChild(recEl)
    })
    pane.appendChild(dayEl)
  }
}

function fmtDayLabel(date) {
  if (isEnglish()) {
    const sameYear = String(date).slice(0, 4) === String(new Date().getFullYear())
    return sameYear ? formatMonthDayWeekday(date) : `${date} · ${formatMonthDayWeekday(date)}`
  }
  const d = new Date(String(date) + 'T00:00:00')
  const wk = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()]
  const sameYear = String(date).slice(0, 4) === String(new Date().getFullYear())
  return `${sameYear ? String(date).slice(5) : date} (周${wk})`
}

function renderTimelineView(records) {
  const pane = $('#history-timeline')
  const kw = historyHighlight.trim().toLowerCase()
  pane.innerHTML = ''

  if (!records || records.length === 0) {
    pane.innerHTML =
      '<p class="empty">' +
      (historyTagFilter.size ? t('history.emptyFilterList') : t('history.emptyRange')) +
      '</p>'
    return
  }

  // 按日期分组
  const byDate = new Map()
  for (const r of records) {
    if (!byDate.has(r.record_date)) byDate.set(r.record_date, [])
    byDate.get(r.record_date).push(r)
  }
  let dates = [...byDate.keys()].sort()
  if (!timelineAsc) dates.reverse()

  const tl = document.createElement('div')
  tl.className = 'timeline'
  for (const date of dates) {
    const dayEl = document.createElement('div')
    dayEl.className = 'tl-day'
    const dateEl = document.createElement('div')
    dateEl.className = 'tl-date'
    dateEl.dataset.date = date
    // v76.83：去掉 📅 与年份，改成自然读法 10-21 (周三)
    dateEl.textContent = fmtDayLabel(date)
    // 该日期的删除按钮（v1.0：统一改原地 3 秒两段轻确认）
    const dayDel = document.createElement('button')
    dayDel.className = 'btn-danger-ghost'
    dayDel.style.marginLeft = '10px'
    const dayCount = byDate.get(date).length
    bindTwoStepConfirm(dayDel, {
      timeout: 3000,
      getIdleHTML: () => icon('trash-2') + ' ' + t('history.deleteDayBtn'),
      getArmedLabel: () => (isEnglish() ? 'Confirm delete?' : '确认删除？'),
      onConfirm: () => ctx.executeDeleteDay(date, dayCount)
    })
    dateEl.appendChild(dayDel)
    dayEl.appendChild(dateEl)

    for (const record of byDate.get(date)) {
      const rec = document.createElement('div')
      rec.className = 'tl-record'
      // v76.43：导图连线右键定位的兜底目标（v76.39 的搜索定位高亮共用同一套逻辑）
      rec.dataset.recordId = String(record.id)
      if (kw && (record.content || '').toLowerCase().includes(kw)) rec.classList.add('hl-match')
      rec.appendChild(renderHistoryRecordBody(record, kw, { foldRaw: true }))
      dayEl.appendChild(rec)
    }
    tl.appendChild(dayEl)
  }
  pane.appendChild(tl)
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => upgradeTallTimelineRecords(pane))
  } else {
    upgradeTallTimelineRecords(pane)
  }
}

let providerList = []

  const api = {
    get actionClaudeParsed() { return actionClaudeParsed },
    set actionClaudeParsed(v) { actionClaudeParsed = v },
    buildHistoryFiles,
    buildPeriodAggText,
    clearDashboardDrillState,
    computeHistoryRange,
    copyPeriodSummaryById,
    get dashboardDrillState() { return dashboardDrillState },
    set dashboardDrillState(v) { dashboardDrillState = v },
    deletePeriodSummaryById,
    ensureHistoryAllModeOption,
    exportPeriodSummaryById,
    getPeriodSummaryRecords,
    get historyAutoQueryTimer() { return historyAutoQueryTimer },
    set historyAutoQueryTimer(v) { historyAutoQueryTimer = v },
    get historyHighlight() { return historyHighlight },
    set historyHighlight(v) { historyHighlight = v },
    historyMonthRaw,
    get historyQueried() { return historyQueried },
    set historyQueried(v) { historyQueried = v },
    get historyRange() { return historyRange },
    set historyRange(v) { historyRange = v },
    get historyRecords() { return historyRecords },
    set historyRecords(v) { historyRecords = v },
    get historyTagFilter() { return historyTagFilter },
    set historyTagFilter(v) { historyTagFilter = v },
    get historyView() { return historyView },
    set historyView(v) { historyView = v },
    initHistoryControls,
    get lastRenderedHistoryView() { return lastRenderedHistoryView },
    set lastRenderedHistoryView(v) { lastRenderedHistoryView = v },
    get lastSeenDataVersion() { return lastSeenDataVersion },
    set lastSeenDataVersion(v) { lastSeenDataVersion = v },
    loadHistory,
    monthDisplayOf,
    onActionClaudePreview,
    onActionClaudeSave,
    onGenerateCurrentPeriodSummary,
    onGeneratePeriodDeepSeek,
    onHistoryModeChange,
    get pendingFoldLevel() { return pendingFoldLevel },
    set pendingFoldLevel(v) { pendingFoldLevel = v },
    get periodRangeInSync() { return periodRangeInSync },
    set periodRangeInSync(v) { periodRangeInSync = v },
    periodTypeText,
    get providerList() { return providerList },
    set providerList(v) { providerList = v },
    refreshHistoryAllModeLocale,
    renderHistoryTagCloud,
    renderHistoryView,
    resetHistoryRangeToNow,
    richFragment,
    scheduleHistoryAutoQuery,
    setHistoryMonth,
    setWeekAnchor,
    get suppressHistoryAutoLoad() { return suppressHistoryAutoLoad },
    set suppressHistoryAutoLoad(v) { suppressHistoryAutoLoad = v },
    get timelineAsc() { return timelineAsc },
    set timelineAsc(v) { timelineAsc = v },
    weekAnchorDate,
    weekDisplayOf,
    writeClipboardText
  }
  registerActions({
    buildHistoryFiles: api.buildHistoryFiles,
    buildPeriodAggText: api.buildPeriodAggText,
    clearDashboardDrillState: api.clearDashboardDrillState,
    computeHistoryRange: api.computeHistoryRange,
    copyPeriodSummaryById: api.copyPeriodSummaryById,
    deletePeriodSummaryById: api.deletePeriodSummaryById,
    ensureHistoryAllModeOption: api.ensureHistoryAllModeOption,
    exportPeriodSummaryById: api.exportPeriodSummaryById,
    getPeriodSummaryRecords: api.getPeriodSummaryRecords,
    historyMonthRaw: api.historyMonthRaw,
    initHistoryControls: api.initHistoryControls,
    loadHistory: api.loadHistory,
    monthDisplayOf: api.monthDisplayOf,
    onActionClaudePreview: api.onActionClaudePreview,
    onActionClaudeSave: api.onActionClaudeSave,
    onGenerateCurrentPeriodSummary: api.onGenerateCurrentPeriodSummary,
    onGeneratePeriodDeepSeek: api.onGeneratePeriodDeepSeek,
    onHistoryModeChange: api.onHistoryModeChange,
    periodTypeText: api.periodTypeText,
    refreshHistoryAllModeLocale: api.refreshHistoryAllModeLocale,
    renderHistoryTagCloud: api.renderHistoryTagCloud,
    renderHistoryView: api.renderHistoryView,
    resetHistoryRangeToNow: api.resetHistoryRangeToNow,
    richFragment: api.richFragment,
    scheduleHistoryAutoQuery: api.scheduleHistoryAutoQuery,
    setHistoryMonth: api.setHistoryMonth,
    setWeekAnchor: api.setWeekAnchor,
    weekAnchorDate: api.weekAnchorDate,
    weekDisplayOf: api.weekDisplayOf,
    writeClipboardText: api.writeClipboardText
  })
  return api
}
