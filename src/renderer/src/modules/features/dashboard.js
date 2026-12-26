// ============================================================================
// src/renderer/src/modules/features/dashboard.js
// 仪表盘 4 核心指标、年度热力图与日钻取弹窗、分类环形图与标签分布下钻
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { rollTo } from '../../micro.js'
import { t, formatNumber, formatYearLabel, isEnglish, formatMonthShort, formatMonthDayWeekday, tTag, tCategory } from '../../i18n.js'
import { icon } from '../../icons.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'
import {
  $,
  setStatus
} from '../core/domUtils.js'

export function createDashboardModule(ctx) {
  void appState; void callAction; void bus

const recordDateCache = new Map()

async function loadRecordDatesForYear(year) {
  if (recordDateCache.has(year)) return recordDateCache.get(year)
  const s = await ctx.invoke('dashboardStats', year)
  const set = new Set((s.heatmap || []).filter((h) => h.count > 0).map((h) => h.date))
  recordDateCache.set(year, set)
  return set
}

let lastDashboardHeatmap = null

let dashboardResizeObserver = null

function bindSmoothWheelContainer(el, axis = 'y') {
  if (!el || el.dataset.wheelBound === axis) return
  el.dataset.wheelBound = axis
  let targetPos = axis === 'x' ? el.scrollLeft : el.scrollTop
  let rafId = 0
  const step = () => {
    rafId = 0
    const maxScroll = axis === 'x' ? Math.max(0, el.scrollWidth - el.clientWidth) : Math.max(0, el.scrollHeight - el.clientHeight)
    targetPos = Math.max(0, Math.min(maxScroll, targetPos))
    const cur = axis === 'x' ? el.scrollLeft : el.scrollTop
    const diff = targetPos - cur
    if (Math.abs(diff) <= 0.8) {
      if (axis === 'x') el.scrollLeft = targetPos
      else el.scrollTop = targetPos
      return
    }
    const next = cur + diff * 0.35
    if (axis === 'x') el.scrollLeft = next
    else el.scrollTop = next
    if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(step)
  }
  el.addEventListener('wheel', (e) => {
    const maxScroll = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight
    if (maxScroll <= 1) return
    const delta = axis === 'x' ? (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) : e.deltaY
    if (!delta) return
    e.preventDefault()
    e.stopPropagation()
    if (!rafId) targetPos = axis === 'x' ? el.scrollLeft : el.scrollTop
    targetPos = Math.max(0, Math.min(maxScroll, targetPos + delta))
    if (typeof requestAnimationFrame === 'function') {
      if (!rafId) rafId = requestAnimationFrame(step)
    } else {
      if (axis === 'x') el.scrollLeft = targetPos
      else el.scrollTop = targetPos
    }
  }, { passive: false })
}

function ensureDashboardResponsive() {
  bindSmoothWheelContainer($('#dash-heatmap-wrap'), 'x')
  bindSmoothWheelContainer($('#dash-tag-list'), 'y')
  const view = $('#view-dashboard')
  if (!view || view.dataset.dashObsBound || typeof ResizeObserver === 'undefined') return
  view.dataset.dashObsBound = '1'
  let timer = null
  let lastW = 0
  let lastH = 0
  dashboardResizeObserver = new ResizeObserver(() => {
    if (view.classList.contains('hidden')) return
    const w = view.clientWidth || 0
    const h = view.clientHeight || 0
    if (w <= 0 || h <= 0) return
    if (Math.abs(w - lastW) < 2 && Math.abs(h - lastH) < 2) return
    lastW = w
    lastH = h
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (view.classList.contains('hidden')) return
      if (Array.isArray(lastDashboardHeatmap) && lastDashboardHeatmap.length > 0) renderHeatmap(lastDashboardHeatmap)
      drawDonut()
    }, 100)
  })
  dashboardResizeObserver.observe(view)
}

let dashboardLoadSeq = 0

async function loadDashboard() {
  const seq = ++dashboardLoadSeq
  ensureDashboardResponsive()
  try {
    const year = Number($('#dash-year').value) || new Date().getFullYear()
    const s = await ctx.invoke('dashboardStats', year)
    if (seq !== dashboardLoadSeq) return
    // v76.67 靶点1：主进程的 tagDist 只数 points.tag 与 manual_tag → "只有分类、没录标签"的记录
    //   （实测：日常复盘 11 条、AI提示词 3 条）会漏计成 1。这里**在渲染层**补一层分类兜底，
    //   刻意不动主进程 —— 红线：主进程 bundle（out/main/index.js）必须零字节漂移。
    //   ⚠️ 知识点分布 donut 无需补：主进程 categoryDist 已有「无 points 记录按 manual_category
    //      计」的分支，日常复盘 / AI提示词 本就正确为 11 / 3。
    // v76.92 模块 2：分类兜底统计已下沉至主进程 db.js getDashboardStats(year) 的 SQL 聚合（s.categoryFallback），
    //   彻底移除前端 invoke('getRangeRecords', ...) 全表冗余拉取，同时保持 tagDist 口径一致。
    try {
      const fbList = Array.isArray(s.categoryFallback) ? s.categoryFallback : []
      // v1.0：仪表盘高频榜统一按 raw.trim().toLowerCase() 大小写不敏感归并，
      // 展示名优先最高频写法（同频优先含大写字母），与历史标签云严格同口径
      const buckets = new Map()
      const addEntry = (rawName, count) => {
        const clean = String(rawName || '').trim()
        const c = Number(count) || 0
        if (!clean || c <= 0) return
        const low = clean.toLowerCase()
        let b = buckets.get(low)
        if (!b) {
          b = { total: 0, variants: new Map() }
          buckets.set(low, b)
        }
        b.total += c
        b.variants.set(clean, (b.variants.get(clean) || 0) + c)
      }
      for (const item of s.tagDist || []) addEntry(item && item.tag, item && item.c)
      for (const item of fbList) addEntry(item && (item.tag || item.category), item && item.c)
      const merged = []
      for (const b of buckets.values()) {
        let best = ''
        let bestCount = -1
        let bestHasUpper = false
        for (const [name, c] of b.variants.entries()) {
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
        if (best) merged.push({ tag: best, c: b.total })
      }
      s.tagDist = merged.sort((a, b) => b.c - a.c || a.tag.localeCompare(b.tag, 'zh-CN'))
    } catch { /* 兜底失败不影响仪表盘主体 */ }
    // v1.0：首卡切换为「今日待复习」，数字优先取 dashboardStats.dueCount，缺省兜底 getReviewStats
    let dueCount = s.dueCount
    if (dueCount == null) {
      const rStats = await ctx.invoke('getReviewStats', ctx.syncToday()).catch(() => null)
      if (seq !== dashboardLoadSeq) return
      dueCount = Number(rStats && rStats.due) || 0
    } else {
      dueCount = Number(dueCount) || 0
    }
    const dueEl = $('#dash-due-review')
    const dueCard = $('#dash-due-card')
    rollTo($('#dash-due-review'), dueCount, 500)
    if (dueEl) dueEl.classList.toggle('has-due', dueCount > 0)
    if (dueCard) dueCard.classList.toggle('has-due', dueCount > 0)
    rollTo($('#dash-total-days'), s.totalDays, 500)
    rollTo($('#dash-points'), s.pointCount, 500)
    rollTo($('#dash-week'), s.weekCount, 500)
    renderWarnBanner(s.bareCount)
    lastDashboardHeatmap = s.heatmap || []
    renderHeatmap(s.heatmap)
    renderCategoryDonut(s.categoryDist)
    renderTagList(s.tagDist)
  } catch (err) {
    if (seq !== dashboardLoadSeq) return
    setStatus(t('dashboard.loadFailed', { msg: err.message }), 'error')
  }
}

function renderWarnBanner(bareCount) {
  const banner = $('#dash-warn-banner')
  if (!banner) return
  // v73：横幅整体可点击 → 跳「今日复盘」补齐。
  // 原实现靠一句长解释告诉用户"该去哪儿、点哪个按钮"；v73 把这句删掉后，
  // 可发现性改由一个点击手势承担 —— 视觉更干净，信息也没丢。
  // 用 __warnBound 守卫只绑一次：本函数每次刷新仪表盘都会跑，否则监听会层层叠加。
  if (!banner.__warnBound) {
    banner.__warnBound = true
    banner.addEventListener('click', () => ctx.switchTab('main'))
  }
  if (!bareCount || bareCount <= 0) {
    banner.classList.add('hidden')
    banner.innerHTML = ''
    return
  }
  banner.classList.remove('hidden')
  banner.innerHTML = `${icon('triangle-alert')} ${t('dashboard.warnBareBanner', { n: formatNumber(bareCount) })}`
}

async function initDashYearSelect() {
  const sel = $('#dash-year')
  if (!sel) return
  // 优先用 boot 时拿到的 yearRange；如未取到，再走一次 IPC 兜底
  let range = ctx.appInfo && ctx.appInfo.yearRange
  if (!range || typeof range.earliest !== 'number' || typeof range.current !== 'number') {
    try {
      range = await ctx.invoke('recordYearRange')
    } catch {
      range = null
    }
  }
  const current = new Date().getFullYear()
  const earliest =
    range && Number.isFinite(range.earliest) && range.earliest <= current ? range.earliest : current
  // 生成 earliest..current 的闭区间（用户跨年到 2099 也能 100% 跟上）
  const years = []
  for (let y = current; y >= earliest; y--) years.push(y)
  // 重建前先记住旧值：innerHTML='' 会让 sel.value 自动落到第一项（当前年），
  // 用户选过的历史年必须显式恢复，否则每次重进都被强抹成当前年。
  const prev = sel.dataset.touched ? sel.value : ''
  // 清空旧选项再重建（保险：万一重复 init）
  sel.innerHTML = ''
  years.forEach((y) => {
    const opt = document.createElement('option')
    opt.value = String(y)
    opt.textContent = formatYearLabel(y)
    sel.appendChild(opt)
  })
  // v76.8 修复：原来每次切进仪表盘都会重新 addEventListener('change')，
  // 而 innerHTML='' 只清子节点不清 sel 自身监听 → N 次进入 = N 个监听 =
  // 换一次年触发 N 次并发 loadDashboard（竞态 + 浪费）。守卫只绑一次。
  // 用户动过下拉且旧值仍合法 → 恢复其选择；否则回落当前年。
  if (!sel.dataset.bound) {
    sel.dataset.bound = '1'
    sel.addEventListener('change', () => {
      sel.dataset.touched = '1'
      loadDashboard()
    })
  }
  sel.value = sel.dataset.touched && prev && years.includes(Number(prev)) ? prev : String(current)
  // v1.0 P2-1：仅 1 个年份时设为只读禁用态，避免无效空下拉
  const singleYear = years.length <= 1
  sel.disabled = singleYear
  sel.classList.toggle('is-single-year', singleYear)
  const ddWrap = sel.closest('.dd-wrap')
  if (ddWrap) {
    ddWrap.classList.toggle('is-single-year', singleYear)
    const trig = ddWrap.querySelector('.dd-trigger')
    if (trig) trig.disabled = singleYear
  }
}

const HEAT_PALETTE = ['#ebedf0', '#ffe0cc', '#ffaa66', '#ff6f00', '#c42600']

const HEAT_PALETTE_DARK = ['#232838', '#5a3313', '#a04d00', '#d96600', '#ff7a1a']

function heatLevel(count) {
  const c = Number(count) || 0
  if (c <= 0) return 0
  if (c <= 2) return 1
  if (c <= 4) return 2
  if (c <= 7) return 3
  return 4
}

function renderHeatmap(heatmap = lastDashboardHeatmap) {
  const canvas = $('#dash-heatmap')
  const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null
  const wrapEl = $('#dash-heatmap-wrap')
  if (!Array.isArray(heatmap) || heatmap.length === 0 || !canvas || !ctx) {
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      canvas.width = 0
      canvas.height = 0
      canvas.style.width = '0px'
      canvas.style.height = '0px'
    }
    if (wrapEl) wrapEl.dataset.empty = '1'
    return
  }
  if (wrapEl) wrapEl.removeAttribute('data-empty')
  const cell = 12
  const gap = 3
  const days = heatmap.length // 自然年：365 或 366 天

  // 1) 找到第一列的起始日期：从 1月1日向左回溯到所在周的「周一」（含 1月1日本身的周一）。
  // 2) 列数 = 从那一周一开始，到 12月31日所在周的周一（包含），跨了多少个周一。
  // 3) 总单元格 = 列数 × 7（首列/末列含空白占位）
  const firstDate = new Date(heatmap[0].date + 'T00:00:00') // 本地时区 00:00
  const firstWeekday = (firstDate.getDay() + 6) % 7 // 周一=0 … 周日=6
  const startOfWeek1 = new Date(firstDate)
  startOfWeek1.setDate(startOfWeek1.getDate() - firstWeekday) // 落到那一周的周一

  const lastDate = new Date(heatmap[days - 1].date + 'T00:00:00')
  const lastWeekday = (lastDate.getDay() + 6) % 7
  const endOfWeekLast = new Date(lastDate)
  endOfWeekLast.setDate(endOfWeekLast.getDate() + (6 - lastWeekday)) // 到那一周的周日

  const totalDays =
    Math.round((endOfWeekLast - startOfWeek1) / 86400000) + 1
  const cols = Math.ceil(totalDays / 7) // 53 列左右

  // ====== 2026-09-07 优化：DPR 缩放 + 中文化 + 主题色 + 字体规格统一 ======
  // 1) 主题感知文字色：Canvas 是位图不吃 CSS 变量，需 JS 自适配；
  //    Slate-500(浅) / Slate-400(深) 替代原 #9ca3af，对比度大幅提升，避免文字发灰
  const isDark = document.body.dataset.theme === 'dark'
  const textColor = isDark ? '#94a3b8' : '#64748b'
  // v1.0：色板与画布底色动态跟随当前主题 --card-bg，杜绝深色模式白底残留
  const heatPalette = isDark ? HEAT_PALETTE_DARK : HEAT_PALETTE
  const cardBgVar = (getComputedStyle(document.body).getPropertyValue('--card-bg') || '').trim()
  const canvasBg = cardBgVar || (isDark ? '#161922' : '#ffffff')
  // 2) 统一字体栈：500 字重 + 11px（比原 10px 提升 10%），原生系统中文字体优先
  const labelFont =
    '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif'
  // 3) DPR 缩放：CSS 像素 1:1 展示、内部按物理像素绘制，文字与线条不再发虚
  const dpr = Math.max(1, window.devicePixelRatio || 1)

  const leftPad = isEnglish() ? 36 : 28 // en-US 需给 Mon/Wed/Fri 留足宽度
  const topPad = 20 // 顶部月份坐标留白
  const colsWidth = cols * (cell + gap)
  const wrap = $('#dash-heatmap-wrap')
  bindSmoothWheelContainer(wrap, 'x')
  // 保证窄窗下格子依然保持可读最小尺寸，超出部分通过无滚动条横向滚轮平滑查看
  const minColsWidth = cols * (cell + gap)
  const avail = Math.max(minColsWidth, (wrap?.clientWidth || 880) - leftPad - 14)
  const scale = avail / colsWidth
  // v1.0：底部与右侧各多留 4px 安全边距，防止边缘格子微放大时被画布裁切
  const logicalW = leftPad + Math.ceil(colsWidth * scale) + 8
  const logicalH = 7 * (cell + gap) + topPad + 8
  canvas.width = Math.round(logicalW * dpr)
  canvas.height = Math.round(logicalH * dpr)
  canvas.style.width = logicalW + 'px'
  canvas.style.height = logicalH + 'px'

  if (canvas.__heatRaf) {
    cancelAnimationFrame(canvas.__heatRaf)
    canvas.__heatRaf = 0
  }

  const wkKeys = ['common.wkMon', 'common.wkTue', 'common.wkWed', 'common.wkThu', 'common.wkFri', 'common.wkSat', 'common.wkSun']
  const weekRows = [0, 2, 4]
  const yearStr = heatmap[0].date.substring(0, 4)
  const monthByCol = new Array(cols).fill('')
  for (let m = 1; m <= 12; m++) {
    const first = new Date(`${yearStr}-${String(m).padStart(2, '0')}-01T00:00:00`)
    const offsetDays = Math.round((first - startOfWeek1) / 86400000)
    const col = Math.floor(offsetDays / 7)
    if (col >= 0 && col < cols) monthByCol[col] = formatMonthShort(m)
  }

  const cells = []
  const cellMap = new Map()
  for (let i = 0; i < days; i++) {
    const d = new Date(heatmap[i].date + 'T00:00:00')
    const offsetDays = Math.round((d - startOfWeek1) / 86400000)
    const col = Math.floor(offsetDays / 7)
    const row = (d.getDay() + 6) % 7
    const x = leftPad + col * (cell + gap) * scale
    const y = topPad + row * (cell + gap)
    const w = Math.max(1, cell * scale - (gap * (scale - 1)) / (scale || 1))
    const info = { col, row, x, y, w, h: cell, count: heatmap[i].count }
    cells.push(info)
    cellMap.set(`${col},${row}`, info)
  }

  const drawRounded = (x, y, w, h, r) => {
    const rad = Math.min(r, w / 2, h / 2)
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, rad)
    } else {
      ctx.rect(x, y, w, h)
    }
    ctx.fill()
  }

  const easeOutBack = (t) => {
    const c1 = 1.45
    const c3 = c1 + 1
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
  }

  const drawFrame = (hoverCol, hoverRow, scaleT) => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = canvasBg
    ctx.fillRect(0, 0, logicalW, logicalH)

    ctx.fillStyle = textColor
    ctx.font = labelFont
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    weekRows.forEach((row) => {
      const y = topPad + row * (cell + gap) + (cell + gap) / 2
      ctx.fillText(t(wkKeys[row]), leftPad - 8, y)
    })

    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    let prevMonth = ''
    monthByCol.forEach((m, col) => {
      if (m && m !== prevMonth) {
        ctx.fillText(m, leftPad + (col * (cell + gap) + cell / 2) * scale, 4)
        prevMonth = m
      }
    })

    const hoverKey = hoverCol >= 0 && hoverRow >= 0 ? `${hoverCol},${hoverRow}` : ''
    let hovered = null
    for (const c of cells) {
      if (hoverKey && c.col === hoverCol && c.row === hoverRow) {
        hovered = c
        continue
      }
      ctx.fillStyle = heatPalette[heatLevel(c.count)]
      drawRounded(c.x, c.y, c.w, c.h, 2.5)
    }

    if (hovered) {
      const k = Math.max(0, Math.min(1, scaleT))
      const lv = heatLevel(hovered.count)
      const factor = 1 + 0.30 * easeOutBack(k)
      const nw = hovered.w * factor
      const nh = hovered.h * factor
      const nx = hovered.x - (nw - hovered.w) / 2
      const ny = hovered.y - (nh - hovered.h) / 2
      const hoverShadowLight = [
        [100, 116, 139, 0.14],
        [255, 170, 102, 0.40],
        [255, 130, 46, 0.44],
        [234, 88, 12, 0.46],
        [196, 38, 0, 0.44]
      ]
      const hoverStrokeLight = [
        [148, 163, 184, 0.50],
        [234, 136, 62, 0.68],
        [217, 98, 18, 0.74],
        [194, 58, 0, 0.78],
        [148, 24, 0, 0.82]
      ]
      const hoverShadowDark = [
        [148, 163, 184, 0.16],
        [255, 136, 56, 0.34],
        [255, 130, 40, 0.40],
        [255, 122, 26, 0.44],
        [255, 122, 26, 0.50]
      ]
      const hoverStrokeDark = [
        [148, 163, 184, 0.30],
        [245, 168, 106, 0.52],
        [255, 178, 108, 0.60],
        [255, 188, 122, 0.66],
        [255, 204, 148, 0.74]
      ]
      const sh = (isDark ? hoverShadowDark : hoverShadowLight)[lv] || hoverShadowLight[0]
      const st = (isDark ? hoverStrokeDark : hoverStrokeLight)[lv] || hoverStrokeLight[0]
      ctx.save()
      ctx.shadowColor = `rgba(${sh[0]}, ${sh[1]}, ${sh[2]}, ${(sh[3] * k).toFixed(3)})`
      ctx.shadowBlur = 7 * k
      ctx.shadowOffsetY = 1.5 * k
      ctx.fillStyle = heatPalette[lv]
      drawRounded(nx, ny, nw, nh, 3)
      ctx.shadowColor = 'transparent'
      ctx.lineWidth = 1
      ctx.strokeStyle = `rgba(${st[0]}, ${st[1]}, ${st[2]}, ${(st[3] * k).toFixed(3)})`
      ctx.stroke()
      ctx.restore()
    }
  }

  let activeCol = -1
  let activeRow = -1
  let animCol = -1
  let animRow = -1
  let animStart = 0
  let animFrom = 0
  let animTo = 0
  let curT = 0
  const ANIM_MS = 140
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const startHoverAnim = (col, row, targetT) => {
    if (canvas.__heatRaf) {
      cancelAnimationFrame(canvas.__heatRaf)
      canvas.__heatRaf = 0
    }
    if (reduceMotion) {
      curT = targetT
      animCol = targetT > 0 ? col : -1
      animRow = targetT > 0 ? row : -1
      drawFrame(animCol, animRow, curT)
      return
    }
    animCol = col
    animRow = row
    animFrom = targetT > 0 ? 0 : curT
    animTo = targetT
    animStart = performance.now()
    const step = (now) => {
      const p = Math.min(1, (now - animStart) / ANIM_MS)
      curT = animFrom + (animTo - animFrom) * p
      drawFrame(animCol, animRow, curT)
      if (p < 1) {
        canvas.__heatRaf = requestAnimationFrame(step)
      } else {
        canvas.__heatRaf = 0
        if (animTo === 0) {
          animCol = -1
          animRow = -1
          drawFrame(-1, -1, 0)
        }
      }
    }
    canvas.__heatRaf = requestAnimationFrame(step)
  }

  drawFrame(-1, -1, 0)

  // v50：hitDate() 抽出共用 —— 悬停显示 tooltip，点击打开当日下钻弹窗。
  const hitDate = (e) => {
    const rect = canvas.getBoundingClientRect()
    const sx = logicalW / (rect.width || logicalW)
    const sy = logicalH / (rect.height || logicalH)
    const x = (e.clientX - rect.left) * sx - leftPad
    const y = (e.clientY - rect.top) * sy - topPad
    const col = Math.floor(x / ((cell + gap) * scale))
    const row = Math.floor(y / (cell + gap))
    if (col < 0 || col >= cols || row < 0 || row >= 7) return null
    if (!cellMap.has(`${col},${row}`)) return null
    const cellDate = new Date(startOfWeek1)
    cellDate.setDate(cellDate.getDate() + col * 7 + row)
    const p2 = (n) => String(n).padStart(2, '0')
    const ymd = `${cellDate.getFullYear()}-${p2(cellDate.getMonth() + 1)}-${p2(cellDate.getDate())}`
    const found = heatmap.find((h) => h.date === ymd)
    return { ymd, col, row, count: found ? found.count : 0 }
  }
  canvas.onmousemove = (e) => {
    const hit = hitDate(e)
    if (!hit) {
      $('#dash-heatmap-tooltip').classList.add('hidden')
      canvas.style.cursor = 'default'
      if (activeCol !== -1 || activeRow !== -1) {
        const prevCol = activeCol
        const prevRow = activeRow
        activeCol = -1
        activeRow = -1
        startHoverAnim(prevCol, prevRow, 0)
      }
      return
    }
    if (hit.col !== activeCol || hit.row !== activeRow) {
      activeCol = hit.col
      activeRow = hit.row
      if (cellMap.has(`${hit.col},${hit.row}`)) {
        startHoverAnim(hit.col, hit.row, 1)
      } else {
        drawFrame(-1, -1, 0)
      }
    }
    canvas.style.cursor = 'pointer'
    const tip = $('#dash-heatmap-tooltip')
    const tipMonth = Number(hit.ymd.slice(5, 7))
    const tipDay = Number(hit.ymd.slice(8, 10))
    const wkKeysTip = ['common.wkMon', 'common.wkTue', 'common.wkWed', 'common.wkThu', 'common.wkFri', 'common.wkSat', 'common.wkSun']
    const datePart = isEnglish() ? `${formatMonthShort(tipMonth)} ${tipDay}` : `${tipMonth}月${tipDay}日`
    if (hit.count <= 0) {
      tip.textContent = t('dashboard.heatmapTooltip', { date: datePart, weekday: t(wkKeysTip[hit.row]), count: '0' }).split(' · ')[0]
    } else {
      const tipKey = hit.count === 1 ? 'dashboard.heatmapTooltipOne' : 'dashboard.heatmapTooltip'
      tip.textContent = t(tipKey, { date: datePart, weekday: t(wkKeysTip[hit.row]), count: formatNumber(hit.count) })
    }
    const crect = canvas.getBoundingClientRect()
    const cursorX = e.clientX - crect.left
    const cursorY = e.clientY - crect.top
    tip.classList.remove('hidden')
    const tipW = tip.offsetWidth || 0
    const tipH = tip.offsetHeight || 0
    const wrapEl = $('#dash-heatmap-wrap')
    const wrapW = wrapEl ? wrapEl.clientWidth : 0
    let tipLeft = cursorX + 14
    if (wrapW > 0 && tipLeft + tipW + 8 > wrapW) tipLeft = cursorX - tipW - 10
    if (tipLeft < 4) tipLeft = 4
    let tipTop = cursorY - tipH - 8
    if (tipTop < 2) tipTop = cursorY + 16
    tip.style.left = `${tipLeft}px`
    tip.style.top = `${tipTop}px`
  }
  canvas.onmouseleave = () => {
    $('#dash-heatmap-tooltip').classList.add('hidden')
    if (activeCol !== -1 || activeRow !== -1) {
      const prevCol = activeCol
      const prevRow = activeRow
      activeCol = -1
      activeRow = -1
      startHoverAnim(prevCol, prevRow, 0)
    }
  }
  // v50：点击日期方块 → 当日复盘下钻弹窗（居中浮层，不离开当前页面）
  canvas.onclick = (e) => {
    const hit = hitDate(e)
    if (hit) openDayDrillModal(hit.ymd)
  }
}

let dayDrillSeq = 0

async function openDayDrillModal(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return
  const seq = ++dayDrillSeq
  let records = []
  try {
    records = (await ctx.invoke('getDayRecords', date)) || []
  } catch {
    records = []
  }
  if (seq !== dayDrillSeq) return
  showDayDrillModal(date, records)
}

function countPointTree(nodes) {
  let n = 0
  for (const p of nodes || []) {
    n++
    n += countPointTree(p.children)
  }
  return n
}

const DAY_DRILL_EMPTY_SVG =
  '<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="3" y="4.5" width="18" height="16.5" rx="3"/>' +
  '<line x1="3" y1="9.5" x2="21" y2="9.5"/>' +
  '<line x1="8" y1="2.5" x2="8" y2="6.5"/>' +
  '<line x1="16" y1="2.5" x2="16" y2="6.5"/>' +
  '<circle cx="12" cy="15" r="1.2" fill="currentColor" stroke="none"/>' +
  '</svg>'

function showDayDrillModal(date, records) {
  const existing = document.querySelector('.day-drill-mask')
  if (existing) {
    if (typeof existing.__close === 'function') existing.__close(true)
    else existing.remove()
  }

  const prettyDate = formatMonthDayWeekday(date)

  const mask = document.createElement('div')
  mask.className = 'day-drill-mask'
  mask.innerHTML =
    '<div class="day-drill-card" role="dialog" aria-modal="true">' +
    '  <button type="button" class="day-drill-close">' + icon('x') + '</button>' +
    '  <div class="day-drill-head">' +
    '    <div class="day-drill-date"></div>' +
    '    <div class="day-drill-sub"></div>' +
    '  </div>' +
    '  <div class="day-drill-body"></div>' +
    '  <div class="day-drill-foot"></div>' +
    '</div>'
  mask.querySelector('.day-drill-date').textContent = prettyDate

  const body = mask.querySelector('.day-drill-body')
  const recordCount = records.length
  const isEmpty = !recordCount
  const subEl = mask.querySelector('.day-drill-sub')
  if (isEmpty) {
    if (subEl) {
      subEl.textContent = ''
      subEl.classList.add('hidden')
    }
  } else if (subEl) {
    subEl.classList.remove('hidden')
    subEl.textContent = t('dashboard.drillSub', { records: formatNumber(recordCount) })
  }

  if (isEmpty) {
    mask.querySelector('.day-drill-card').classList.add('is-empty')
    const empty = document.createElement('div')
    empty.className = 'day-drill-empty'
    empty.innerHTML =
      `<div class="day-drill-empty-icon">${DAY_DRILL_EMPTY_SVG}</div>` +
      `<div class="day-drill-empty-text">${t('dashboard.drillEmptyTitle')}</div>` +
      `<div class="day-drill-empty-hint">${t('dashboard.drillEmptyHint')}</div>`
    body.appendChild(empty)
  } else {
    for (const r of records) {
      const item = document.createElement('div')
      item.className = 'day-drill-record'

      const lbl = ctx.recordCategoryLabel(r)
      const rawTag = String((lbl && (lbl.tag || lbl.category)) || '').trim()
      if (rawTag) {
        const meta = document.createElement('div')
        meta.className = 'day-drill-meta'
        const tagEl = document.createElement('span')
        tagEl.className = 'day-drill-tag'
        tagEl.textContent = tTag(rawTag)
        meta.appendChild(tagEl)
        item.appendChild(meta)
      }

      const content = String(r.content || '').trim()
      if (content) {
        const c = document.createElement('div')
        c.className = 'day-drill-content'
        c.textContent = content
        item.appendChild(c)
      }
      body.appendChild(item)
    }
  }

  const foot = mask.querySelector('.day-drill-foot')
  const jump = document.createElement('button')
  jump.type = 'button'
  jump.className = 'day-drill-jump'
  jump.textContent = isEmpty ? t('dashboard.drillLogDay') : t('dashboard.drillJumpHistory')
  jump.addEventListener('click', () => {
    closeDrill()
    if (isEmpty) {
      ctx.gotoDayFromQuick(date)
      setTimeout(() => { const inp = $('#input-text'); if (inp) inp.focus() }, 160)
    } else {
      gotoHistoryDate(date)
    }
  })
  foot.appendChild(jump)

  let closed = false
  const closeDrill = (immediate = false) => {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey, true)
    if (immediate) {
      mask.remove()
      return
    }
    mask.classList.add('drill-closing')
    setTimeout(() => mask.remove(), 180)
  }
  mask.__close = closeDrill
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeDrill()
    }
  }
  mask.querySelector('.day-drill-close').addEventListener('click', closeDrill)
  mask.addEventListener('click', (e) => {
    if (e.target === mask) closeDrill()
  })
  document.addEventListener('keydown', onKey, true)

  document.body.appendChild(mask)
  requestAnimationFrame(() => mask.classList.add('drill-open'))
}

async function gotoHistoryDate(date) {
  // v72 + v1.0：切入前先清下钻态并失效历史缓存，再按目标月单次拉取
  if (typeof ctx.clearDashboardDrillState === 'function') ctx.clearDashboardDrillState({ restoreRange: false })
  if (typeof ctx.invalidateHistoryCache === 'function') ctx.invalidateHistoryCache()
  $('#history-mode').value = 'month'
  ctx.setHistoryMonth(date)
  ctx.suppressHistoryAutoLoad = true
  ctx.switchTab('history')
  ctx.suppressHistoryAutoLoad = false
  ctx.onHistoryModeChange()
  try {
    await ctx.loadHistory()
  } catch {
    return
  }
  ctx.historyView = 'timeline'
  ctx.renderHistoryView()
  requestAnimationFrame(() => {
    const pane = $('#history-timeline')
    if (!pane) return
    const target = [...pane.querySelectorAll('.tl-date')].find((el) => el.dataset.date === date)
    if (!target) return
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    const day = target.closest('.tl-day')
    if (day) {
      day.classList.add('tl-locate')
      setTimeout(() => day.classList.remove('tl-locate'), 2600)
    }
  })
}

const DONUT_W = 480

const DONUT_H = 300

const DONUT_FONT = "'Segoe UI', 'Microsoft YaHei', system-ui, sans-serif"

const DONUT_CX = 150

const DONUT_RING_CX = DONUT_CX - 24

const DONUT_CY = 150

const DONUT_R_OUT = 86

const DONUT_R_IN = 67

const DONUT_GAP = 0.055

const DONUT_MIN_SWEEP = 0.13

const DONUT_LEGEND_X = 256

const DONUT_ROW_H = 30

const DONUT_PALETTE = ['#2563eb', '#32ADE6', '#FF9F0A', '#30D158', '#FF453A', '#14b8a6', '#64D2FF', '#FFD60A']

const donutState = { dist: [], hover: -1, weights: [], raf: 0, lastTs: 0, leaveTimer: null }

function donutSegments(dist) {
  const list = Array.isArray(dist) ? dist.filter((d) => d && d.c > 0) : []
  if (list.length === 0) return []
  const total = list.reduce((a, b) => a + b.c, 0) || 1
  const full = Math.PI * 2
  const gap = list.length > 1 ? DONUT_GAP : 0
  const minSlot = list.length > 1 ? Math.min(DONUT_MIN_SWEEP + gap, full / list.length) : full
  const slots = list.map((d) => (d.c / total) * full)
  if (list.length > 1) {
    for (let pass = 0; pass < 4; pass++) {
      let deficit = 0
      let excessSum = 0
      for (let i = 0; i < slots.length; i++) {
        if (slots[i] < minSlot) {
          deficit += minSlot - slots[i]
          slots[i] = minSlot
        } else {
          excessSum += slots[i] - minSlot
        }
      }
      if (deficit <= 1e-6 || excessSum <= 1e-6) break
      const ratio = Math.min(1, deficit / excessSum)
      for (let i = 0; i < slots.length; i++) {
        if (slots[i] > minSlot) slots[i] -= (slots[i] - minSlot) * ratio
      }
    }
  }
  const out = []
  let start = -Math.PI / 2 // 12 点方向起笔
  for (let i = 0; i < list.length; i++) {
    const d = list[i]
    const sweep = slots[i]
    const a0 = list.length > 1 ? start + gap / 2 : start
    const a1 = list.length > 1 ? Math.max(a0 + 0.02, start + sweep - gap / 2) : start + full
    const rawName = d.category || '未分类'
    out.push({
      a0,
      a1,
      c: d.c,
      rawName,
      name: tCategory(rawName),
      pct: Math.round((d.c / total) * 100),
      total
    })
    start += sweep
  }
  return out
}

function donutPick(x, y, segs) {
  if (!Array.isArray(segs) || segs.length === 0) return -1
  // ① 右侧图例区（含行卡片的整段宽度，与 drawDonut 行顶边 top 严格 1:1 对齐）
  if (x >= DONUT_LEGEND_X - 14 && x <= DONUT_W) {
    const top = DONUT_CY - (segs.length * DONUT_ROW_H) / 2
    const idx = Math.floor((y - top) / DONUT_ROW_H)
    return idx >= 0 && idx < segs.length ? idx : -1
  }
  // ② 圆环：先算半径带，再算角度落在哪段
  const dx = x - DONUT_RING_CX
  const dy = y - DONUT_CY
  const r = Math.sqrt(dx * dx + dy * dy)
  if (r < DONUT_R_IN - 8 || r > DONUT_R_OUT + 12) return -1
  let ang = Math.atan2(dy, dx)
  if (ang < -Math.PI / 2) ang += Math.PI * 2 // 归一到 [-π/2, 3π/2)
  let best = -1
  let bestD = Infinity
  for (let i = 0; i < segs.length; i++) {
    const s0 = segs[i]
    const d = ang >= s0.a0 && ang <= s0.a1 ? 0 : Math.min(Math.abs(ang - s0.a0), Math.abs(ang - s0.a1))
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

function donutCenterText(segs, hover) {
  const total = segs && segs.length ? segs[0].total : 0
  if (hover >= 0 && segs && segs[hover]) {
    const s = segs[hover]
    return { big: String(s.c), mid: s.name, sub: s.pct + '%' }
  }
  return { big: String(total), mid: '', sub: t('dashboard.donutCenterSub') }
}

function donutRoundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, h / 2, w / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function donutEllipsis(ctx, text, maxW) {
  let t = String(text || '')
  if (ctx.measureText(t).width <= maxW) return t
  while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1)
  return t + '…'
}

function scheduleDonutAnim(targetIdx) {
  if (donutState.hover === targetIdx && !donutState.raf) return
  donutState.hover = targetIdx
  if (donutState.raf) return
  donutState.lastTs = 0
  const step = (ts) => {
    const dt = donutState.lastTs ? Math.min(48, Math.max(8, ts - donutState.lastTs)) : 16
    donutState.lastTs = ts
    const segsLen = donutState.dist.filter((d) => d && d.c > 0).length
    if (donutState.weights.length !== segsLen) {
      donutState.weights = new Array(segsLen).fill(0)
    }
    const alpha = 1 - Math.exp(-dt / 55)
    let moving = false
    for (let i = 0; i < segsLen; i++) {
      const target = i === donutState.hover ? 1 : 0
      const next = donutState.weights[i] + (target - donutState.weights[i]) * alpha
      if (Math.abs(target - next) < 0.004) {
        donutState.weights[i] = target
      } else {
        donutState.weights[i] = next
        moving = true
      }
    }
    drawDonut()
    if (moving) {
      donutState.raf = requestAnimationFrame(step)
    } else {
      donutState.raf = 0
    }
  }
  donutState.raf = requestAnimationFrame(step)
}

function setDonutHoverDebounced(canvas, idx, immediate = false) {
  if (donutState.leaveTimer) {
    clearTimeout(donutState.leaveTimer)
    donutState.leaveTimer = null
  }
  if (idx >= 0) {
    canvas.style.cursor = 'pointer'
    if (idx !== donutState.hover) scheduleDonutAnim(idx)
    return
  }
  if (immediate || donutState.hover === -1) {
    canvas.style.cursor = 'default'
    if (donutState.hover !== -1) scheduleDonutAnim(-1)
    return
  }
  donutState.leaveTimer = setTimeout(() => {
    donutState.leaveTimer = null
    canvas.style.cursor = 'default'
    scheduleDonutAnim(-1)
  }, 30)
}

function drawDonut() {
  const canvas = $('#dash-category-chart')
  if (!canvas) return
  const dpr = Math.max(1, window.devicePixelRatio || 1)
  const physW = Math.round(DONUT_W * dpr)
  const physH = Math.round(DONUT_H * dpr)
  if (canvas.width !== physW || canvas.height !== physH) {
    canvas.width = physW // 物理像素（仅尺寸变化时重设，杜绝 rAF 每帧重建纹理闪烁）
    canvas.height = physH
  }
  const wrap = canvas.parentElement
  const wrapW = wrap && wrap.clientWidth > 40 ? wrap.clientWidth : DONUT_W
  const wrapH = wrap && wrap.clientHeight > 40 ? wrap.clientHeight : DONUT_H
  const fitScale = Math.min(1, wrapW / DONUT_W, wrapH / DONUT_H)
  const cssW = `${Math.round(DONUT_W * fitScale)}px`
  const cssH = `${Math.round(DONUT_H * fitScale)}px`
  if (canvas.style.width !== cssW) canvas.style.width = cssW
  if (canvas.style.height !== cssH) canvas.style.height = cssH
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const isDark = document.body.dataset.theme === 'dark'
  const cs = getComputedStyle(document.body)
  const cssVar = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback
  const textColor = cssVar('--text', isDark ? '#e6e6f0' : '#1f2937')
  const mutedColor = cssVar('--text-light', isDark ? '#b6b6c9' : '#4b5563')
  ctx.clearRect(0, 0, DONUT_W, DONUT_H)

  const segs = donutSegments(donutState.dist)
  const hover = donutState.hover
  if (donutState.weights.length !== segs.length) {
    donutState.weights = segs.map((_, i) => (i === hover ? 1 : 0))
  }
  const maxW = donutState.weights.reduce((m, v) => (v > m ? v : m), 0)

  // ── 环：现代分段细环（平口扇环 + 干净微缝，彻底消除圆头叠加；悬停径向轻外扩 + 柔和阴影）──
  const baseMidR = (DONUT_R_OUT + DONUT_R_IN) / 2
  segs.forEach((seg, i) => {
    const w = donutState.weights[i] || 0
    const color = DONUT_PALETTE[i % DONUT_PALETTE.length]
    const dimFactor = maxW > 0.01 ? 1 - 0.64 * maxW * (1 - w) : 1
    const rOut = DONUT_R_OUT + 2.5 * w
    const rIn = DONUT_R_IN - 0.8 * w
    const midR = (rOut + rIn) / 2
    ctx.save()
    ctx.globalAlpha = dimFactor
    ctx.beginPath()
    ctx.lineCap = 'butt'
    ctx.lineWidth = rOut - rIn
    ctx.strokeStyle = color
    if (w > 0.02) {
      ctx.shadowColor = color
      ctx.shadowBlur = 6 * w
    }
    ctx.arc(DONUT_RING_CX, DONUT_CY, midR || baseMidR, seg.a0, seg.a1)
    ctx.stroke()
    ctx.restore()
  })

  // ── 圆心：默认总数，悬停平滑切成该分类 ──
  const t = donutCenterText(segs, hover)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (t.mid) {
    ctx.font = `600 12.5px ${DONUT_FONT}`
    ctx.fillStyle = mutedColor
    ctx.fillText(donutEllipsis(ctx, t.mid, 108), DONUT_RING_CX, DONUT_CY - 27)
    ctx.font = `bold 27px ${DONUT_FONT}`
    ctx.fillStyle = textColor
    ctx.fillText(t.big, DONUT_RING_CX, DONUT_CY - 1)
    ctx.font = `600 12px ${DONUT_FONT}`
    ctx.fillStyle = mutedColor
    ctx.fillText(t.sub, DONUT_RING_CX, DONUT_CY + 22)
  } else {
    ctx.font = `bold 27px ${DONUT_FONT}`
    ctx.fillStyle = textColor
    ctx.fillText(t.big, DONUT_RING_CX, DONUT_CY - 9)
    ctx.font = `12px ${DONUT_FONT}`
    ctx.fillStyle = mutedColor
    ctx.fillText(t.sub, DONUT_RING_CX, DONUT_CY + 17)
  }

  // ── 右侧图例：top 为第 0 行顶边、y 为行中心（与 donutPick 严丝合缝 1:1 对齐且垂直居中于 DONUT_CY）──
  const top = DONUT_CY - (segs.length * DONUT_ROW_H) / 2
  const rowX = DONUT_LEGEND_X - 10
  const rowW = DONUT_W - rowX - 4
  segs.forEach((seg, i) => {
    const rowTop = top + i * DONUT_ROW_H
    const y = top + (i + 0.5) * DONUT_ROW_H
    const w = donutState.weights[i] || 0
    const color = DONUT_PALETTE[i % DONUT_PALETTE.length]
    const dimRow = maxW > 0.01 ? 1 - 0.35 * maxW * (1 - w) : 1

    ctx.save()
    ctx.globalAlpha = dimRow
    if (w > 0.005) {
      ctx.fillStyle = isDark ? `rgba(255,255,255,${(0.08 * w).toFixed(3)})` : `rgba(15,23,42,${(0.052 * w).toFixed(3)})`
      donutRoundRect(ctx, rowX, rowTop + 2, rowW, DONUT_ROW_H - 4, 8)
      ctx.fill()
    }

    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(DONUT_LEGEND_X + 2, y, 4.5 + 0.9 * w, 0, Math.PI * 2)
    ctx.fill()

    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = `600 11px ${DONUT_FONT}`
    const pctText = seg.pct + '%'
    const pw = ctx.measureText(pctText).width + 14
    const px = DONUT_W - 8 - pw
    const maxNameW = Math.min(136, Math.max(96, px - DONUT_LEGEND_X - 24))
    ctx.font = `600 13px ${DONUT_FONT}`
    ctx.fillStyle = textColor
    ctx.fillText(donutEllipsis(ctx, seg.name, maxNameW), DONUT_LEGEND_X + 15, y)

    ctx.font = `600 11px ${DONUT_FONT}`
    ctx.fillStyle = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.05)'
    donutRoundRect(ctx, px, y - 9, pw, 18, 9)
    ctx.fill()
    ctx.fillStyle = mutedColor
    ctx.textAlign = 'center'
    ctx.fillText(pctText, px + pw / 2, y)

    ctx.textAlign = 'right'
    ctx.font = `600 12px ${DONUT_FONT}`
    ctx.fillStyle = mutedColor
    ctx.fillText(String(seg.c), px - 7, y)
    ctx.restore()
  })
}

function bindDonutHover(canvas) {
  if (canvas.dataset.donutHover) return
  canvas.dataset.donutHover = '1'
  const toLocal = (e) => {
    const r = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - r.left) * DONUT_W) / (r.width || DONUT_W),
      y: ((e.clientY - r.top) * DONUT_H) / (r.height || DONUT_H)
    }
  }
  canvas.addEventListener('mousemove', (e) => {
    const p = toLocal(e)
    const idx = donutPick(p.x, p.y, donutSegments(donutState.dist))
    setDonutHoverDebounced(canvas, idx)
  })
  canvas.addEventListener('mouseleave', () => {
    setDonutHoverDebounced(canvas, -1, true)
  })
  canvas.addEventListener('click', (e) => {
    const p = toLocal(e)
    const segs = donutSegments(donutState.dist)
    const idx = donutPick(p.x, p.y, segs)
    const seg = idx >= 0 ? segs[idx] : null
    if (!seg || !seg.rawName || seg.rawName === '未分类') return
    drillDownFromDashboard(seg.rawName, 'cat')
  })
}

function renderCategoryDonut(dist) {
  if (donutState.raf) { cancelAnimationFrame(donutState.raf); donutState.raf = 0 }
  if (donutState.leaveTimer) { clearTimeout(donutState.leaveTimer); donutState.leaveTimer = null }
  if (dist !== undefined) {
    donutState.dist = Array.isArray(dist) ? dist : []
  }
  donutState.hover = -1
  donutState.weights = []
  const canvas = $('#dash-category-chart')
  if (!canvas) return
  bindDonutHover(canvas)
  drawDonut()
}

function redrawThemeCanvases() {
  if (Array.isArray(lastDashboardHeatmap) && lastDashboardHeatmap.length > 0) {
    renderHeatmap(lastDashboardHeatmap)
  }
  if (Array.isArray(donutState.dist) && donutState.dist.length > 0) {
    drawDonut()
  }
}

function renderTagList(tags) {
  const box = $('#dash-tag-list')
  bindSmoothWheelContainer(box, 'y')
  box.innerHTML = ''
  if (!tags || tags.length === 0) {
    box.innerHTML = `<p class="empty">${t('dashboard.tagRankEmpty')}</p>`
    return
  }
  const medal = ['🥇', '🥈', '🥉']
  tags.forEach((item, i) => {
    const row = document.createElement('div')
    row.className = 'tag-rank-item' + (i < 3 ? ` tag-rank-medal rank-${i + 1}` : '')
    row.style.cursor = 'pointer'
    row.style.willChange = 'auto'
    row.dataset.tag = item.tag || ''
    const badge = document.createElement('span')
    badge.className = 'tag-rank-badge' + (i < 3 ? ' medal' : ' plain')
    badge.textContent = i < 3 ? medal[i] : String(i + 1)
    const name = document.createElement('span')
    name.className = 'tag-rank-name'
    name.textContent = tTag(item.tag)
    const num = document.createElement('span')
    num.className = 'tag-rank-count'
    num.textContent = t('dashboard.tagRankCount', { n: formatNumber(item.c) })
    row.append(badge, name, num)
    row.addEventListener('click', () => {
      if (!item.tag) return
      drillDownFromDashboard(item.tag, 'tag')
    })
    box.appendChild(row)
  })
}

let historyDrillSeq = 0

async function drillDownToHistoryMindmap(name, kind = 'tag', opts = {}) {
  const target = String(name || '').trim()
  if (!target) return
  const drillReqId = ++historyDrillSeq
  if (ctx.historyAutoQueryTimer) {
    clearTimeout(ctx.historyAutoQueryTimer)
    ctx.historyAutoQueryTimer = null
  }
  ctx.suppressFsExitReturnToday = true
  try {
    if (ctx.mindmapFullscreen) ctx.toggleMindmapFullscreen(false)
    if (ctx.historyMindmapFullscreen) ctx.toggleHistoryMindmapFullscreen(false)
  } finally {
    ctx.suppressFsExitReturnToday = false
  }
  ctx.initHistoryControls()
  const modeSel = $('#history-mode')
  const yearSel = $('#history-year')
  const targetMode = opts && opts.mode ? String(opts.mode) : 'all'
  const targetYear = opts && opts.year ? String(opts.year) : String(new Date().getFullYear())
  const prevMode = ctx.dashboardDrillState ? ctx.dashboardDrillState.prevMode : (modeSel && modeSel.value) || 'week'
  const prevYear = ctx.dashboardDrillState ? ctx.dashboardDrillState.prevYear : (yearSel && yearSel.value) || String(new Date().getFullYear())
  ctx.dashboardDrillState = {
    active: true,
    type: kind === 'cat' ? 'cat' : 'tag',
    value: target,
    prevMode,
    prevYear
  }
  if (modeSel) {
    if (targetMode === 'all') ctx.ensureHistoryAllModeOption()
    modeSel.value = targetMode
  }
  if (targetMode === 'year' && yearSel) {
    if (![...yearSel.options].some((o) => o.value === targetYear)) {
      const opt = document.createElement('option')
      opt.value = targetYear
      opt.textContent = formatYearLabel(Number(targetYear))
      yearSel.appendChild(opt)
    }
    yearSel.value = targetYear
  }
  ctx.historyView = 'mindmap'
  ctx.suppressHistoryAutoLoad = true
  ctx.switchTab('history')
  ctx.suppressHistoryAutoLoad = false
  ctx.onHistoryModeChange()
  // v1.0：原子化单次拉取（skipRender=true），严禁先渲染无筛选全量树再二次跳闪重绘
  try {
    await ctx.loadHistory({ skipRender: true })
  } catch {
    return
  }
  if (drillReqId !== historyDrillSeq) return
  ctx.historyTagFilter.clear()
  ctx.historyTagFilter.add((kind === 'cat' ? 'cat:' : 'tag:') + target)
  ctx.pendingFoldLevel = Infinity
  ctx.lastRenderedHistoryView = null
  ctx.renderHistoryTagCloud()
  ctx.renderHistoryView({ forceMindmap: true })
  if (ctx.historyView === 'mindmap') {
    ctx.setActiveBranchByLabel($('#history-mindmap-container'), target)
    ctx.updateMindmapLevelUI()
    // 等 #view-history 与 #history-mindmap-container 真实可见（双 rAF）后静默居中校准
    const scheduleCenterFit = () => {
      if (drillReqId !== historyDrillSeq) return
      const container = $('#history-mindmap-container')
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        ctx.refitMindmap(container)
      }
    }
    requestAnimationFrame(() => requestAnimationFrame(scheduleCenterFit))
    setTimeout(scheduleCenterFit, 140)
  }
  requestAnimationFrame(() => {
    const box = $('#history-tagcloud')
    const activeChip = box && box.querySelector('.chip.on:not(:first-of-type)')
    if (activeChip && typeof activeChip.scrollIntoView === 'function') {
      activeChip.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
    }
  })
}

async function drillDownFromDashboard(name, kind = 'tag') {
  const target = String(name || '').trim()
  if (!target) return
  const drillReqId = ++historyDrillSeq
  if (ctx.historyAutoQueryTimer) {
    clearTimeout(ctx.historyAutoQueryTimer)
    ctx.historyAutoQueryTimer = null
  }
  ctx.suppressFsExitReturnToday = true
  try {
    if (ctx.mindmapFullscreen) ctx.toggleMindmapFullscreen(false)
    if (ctx.historyMindmapFullscreen) ctx.toggleHistoryMindmapFullscreen(false)
  } finally {
    ctx.suppressFsExitReturnToday = false
  }
  ctx.initHistoryControls()
  const dashYear = ($('#dash-year') && $('#dash-year').value) || String(new Date().getFullYear())
  const modeSel = $('#history-mode')
  const yearSel = $('#history-year')
  const prevMode = ctx.dashboardDrillState ? ctx.dashboardDrillState.prevMode : (modeSel && modeSel.value) || 'week'
  const prevYear = ctx.dashboardDrillState ? ctx.dashboardDrillState.prevYear : (yearSel && yearSel.value) || String(new Date().getFullYear())
  ctx.dashboardDrillState = {
    active: true,
    type: kind === 'cat' ? 'cat' : 'tag',
    value: target,
    prevMode,
    prevYear
  }
  if (modeSel) modeSel.value = 'year'
  if (yearSel) {
    if (![...yearSel.options].some((o) => o.value === String(dashYear))) {
      const opt = document.createElement('option')
      opt.value = String(dashYear)
      opt.textContent = formatYearLabel(Number(dashYear))
      yearSel.appendChild(opt)
    }
    yearSel.value = String(dashYear)
  }
  ctx.historyView = 'mindmap'
  ctx.suppressHistoryAutoLoad = true
  ctx.switchTab('history')
  ctx.suppressHistoryAutoLoad = false
  ctx.onHistoryModeChange()
  // v1.0：对齐 drillDownToHistoryMindmap 原子化单次渲染，消除并发二次渲染反杀白屏
  try {
    await ctx.loadHistory({ skipRender: true })
  } catch {
    return
  }
  if (drillReqId !== historyDrillSeq) return
  ctx.historyTagFilter.clear()
  ctx.historyTagFilter.add((kind === 'cat' ? 'cat:' : 'tag:') + target)
  ctx.pendingFoldLevel = Infinity
  ctx.lastRenderedHistoryView = null
  ctx.renderHistoryTagCloud()
  ctx.renderHistoryView({ forceMindmap: true })
  if (ctx.historyView === 'mindmap') {
    ctx.setActiveBranchByLabel($('#history-mindmap-container'), target)
    ctx.updateMindmapLevelUI()
    const scheduleCenterFit = () => {
      if (drillReqId !== historyDrillSeq) return
      const container = $('#history-mindmap-container')
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        ctx.refitMindmap(container)
      }
    }
    requestAnimationFrame(() => requestAnimationFrame(scheduleCenterFit))
    setTimeout(scheduleCenterFit, 140)
  }
  requestAnimationFrame(() => {
    const box = $('#history-tagcloud')
    const activeChip = box && box.querySelector('.chip.on:not(:first-of-type)')
    if (activeChip && typeof activeChip.scrollIntoView === 'function') {
      activeChip.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
    }
  })
}

  const api = {
    loadDashboard,
    drillDownToHistoryMindmap,
    loadRecordDatesForYear,
    recordDateCache,
    initDashYearSelect,
    renderHeatmap,
    renderCategoryDonut,
    redrawThemeCanvases
  }
  registerActions({
    loadDashboard: api.loadDashboard,
    drillDownToHistoryMindmap: api.drillDownToHistoryMindmap,
    loadRecordDatesForYear: api.loadRecordDatesForYear,
    initDashYearSelect: api.initDashYearSelect,
    renderHeatmap: api.renderHeatmap,
    renderCategoryDonut: api.renderCategoryDonut,
    redrawThemeCanvases: api.redrawThemeCanvases
  })
  return api
}
