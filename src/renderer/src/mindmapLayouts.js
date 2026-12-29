// ============================================================================
// mindmapLayouts.js —— v1.0 独立多方向思维导图布局引擎（XMind 极简无框分支风）
// ----------------------------------------------------------------------------
// 零修改受保护核心文件 mindmap.js，零新增 npm 依赖：
//   · 复用 markmap-lib (Transformer) + d3 (zoom / zoomIdentity / select)
//   · 复用 mindmap.js 已导出的 buildMarkdown / buildHistoryMarkdown / nameInFilter
//   · 深度无关通用节点模型 { id, html, text, depth, children, folded, recId, side, w, h, x, y }
//     天然支持任意深度（0..N），无缝兼容后续 .xmind 深层知识树导入
//   · v1.0 升级要点：
//     1) 剥离 <foreignObject> 上的旧引擎外层类名，阻断 width:max-content 溢出击穿
//     2) 测绘 100% 同构的离屏测量（先按 max-width 折行，再取 max(rect, scrollWidth/Height)，不强行裁宽）
//     3) 纯图标根节点紧凑居中（无空洞留白）；balanced 左支多行与图片重心稳定
//     4) XMind 极简无框分支风：醒目主题根块 + 轻柔一级主干 + 二级起完全无框透气文字 + 圆角折线 + 彩色数字折叠角标
//     5) org 混合排布：depth 0→1→2 横向清晰分列，多条明细叶节点纵向紧凑缩进挂接，彻底防撞车与防横向拉爆
// ============================================================================

import { Transformer } from 'markmap-lib'
import { zoom, zoomIdentity, select } from 'd3'
import { buildMarkdown, buildHistoryMarkdown, nameInFilter, DEFAULT_FOLD_LEVEL } from './mindmap.js'
import { t as tr } from './i18n.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'

const transformer = new Transformer()

/** 每个容器对应的自定义布局实例状态 */
const customStates = new WeakMap()
/** 已在 container.parentElement 绑定祖先捕获监听的容器集合（严格早于 mindmap.js 挂在 container 上的捕获监听） */
const boundFoldCaptureHosts = new WeakSet()
/** 供 main.js 注入的「定位记录卡片」回调 */
let customJumpHandler = null

/**
 * v1.0：在 container.parentElement 注册祖先捕获监听，先于 mindmap.js:1514 接管自定义布局内
 * .mm-fold-btn / .mm-fold-wrap 点击，彻底根治 DOM 被旧引擎劫持展开但不重测重排导致的遮挡事故。
 */
function ensureCustomFoldCapture(container) {
  const host = container && container.parentElement
  if (!host || boundFoldCaptureHosts.has(host)) return
  boundFoldCaptureHosts.add(host)
  host.addEventListener(
    'click',
    (e) => {
      const t = e && e.target
      if (!t || typeof t.closest !== 'function') return
      const customSvg = t.closest('svg.mm-custom-layout')
      if (!customSvg) return
      const curContainer = customSvg.parentElement
      const st = curContainer && customStates.get(curContainer)
      if (!st || !st.root) return

      const foldBtn = t.closest('.mm-fold-btn')
      const foldWrap = !t.closest('.mm-image, .mm-file-chip, a, code') ? t.closest('.mm-fold-wrap') : null
      if (!foldBtn && !foldWrap) return

      const nodeG = (foldBtn || foldWrap).closest('g.mml-node[data-path]')
      const pathId = nodeG ? nodeG.getAttribute('data-path') : ''
      const node = pathId ? findNodeById(st.root, pathId) : null
      if (!node || node.depth === 0) return

      if (foldBtn) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const wrap = foldBtn.closest('.mm-fold-wrap')
        const nowExpanded = wrap ? wrap.classList.contains('is-collapsed') : true
        node.html = applyFoldHtmlState(node.html, nowExpanded)
        st.activeBranchId = node.id
        renderCustomSvgDom(st, { refit: false })
        return
      }

      // 拦截自定义布局内 .mm-fold-wrap 点击，严禁穿透给 mindmap.js 捕获监听私改 DOM
      e.stopImmediatePropagation()
      const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
      const hasSel = Boolean(sel && !sel.isCollapsed && sel.toString().trim())
      if (!hasSel && foldWrap.classList.contains('is-collapsed')) {
        node.html = applyFoldHtmlState(node.html, true)
        st.activeBranchId = node.id
        renderCustomSvgDom(st, { refit: false })
      }
    },
    true
  )
}

/** 清爽低饱和 8 色自然分支板（零紫色占比，浅/深 6 套主题均克制清晰） */
const BRANCH_PALETTE = [
  '#2563eb', // 清澈天蓝
  '#0d9488', // 松石青
  '#d97706', // 琥珀暖橙
  '#059669', // 森林绿
  '#e11d48', // 绯红玫瑰
  '#0284c7', // 海湾蓝
  '#65a30d', // 橄榄绿
  '#64748b'  // 石墨青灰
]

function normalizeSideKey(text) {
  return String(text || '').trim().toLowerCase()
}

/** 首次构建时按静态全树权重一次性锁定左右平衡分侧，展开/折叠绝不互换 */
function assignBalancedSides(root, sideMap) {
  if (!root || !root.children || root.children.length === 0) return
  if (root.children.length === 1) {
    root.children[0]._balancedSide = 1
    if (sideMap) {
      const k = normalizeSideKey(root.children[0].text)
      if (k) sideMap.set(k, 1)
    }
    return
  }
  const unresolved = []
  let rightWeight = 0
  let leftWeight = 0
  for (let idx = 0; idx < root.children.length; idx++) {
    const ch = root.children[idx]
    const staticWeight = countAllDescendants(ch) + 1
    if (ch._balancedSide === 1 || ch._balancedSide === -1) {
      if (ch._balancedSide > 0) rightWeight += staticWeight
      else leftWeight += staticWeight
      continue
    }
    const key = normalizeSideKey(ch.text)
    const remembered = sideMap && key ? sideMap.get(key) : null
    if (remembered === 1 || remembered === -1) {
      ch._balancedSide = remembered
      if (remembered > 0) rightWeight += staticWeight
      else leftWeight += staticWeight
    } else {
      unresolved.push({ node: ch, idx, key, weight: staticWeight })
    }
  }
  if (unresolved.length > 0) {
    unresolved.sort((a, b) => b.weight - a.weight || a.idx - b.idx)
    for (const item of unresolved) {
      const side = rightWeight <= leftWeight ? 1 : -1
      item.node._balancedSide = side
      if (side > 0) rightWeight += item.weight
      else leftWeight += item.weight
      if (sideMap && item.key) sideMap.set(item.key, side)
    }
  }
  // 兜底：若删除/筛选后仅剩多个分支全落在同一侧，重新静态均衡一次
  const hasR = root.children.some((c) => c._balancedSide > 0)
  const hasL = root.children.some((c) => c._balancedSide < 0)
  if (root.children.length >= 2 && (!hasR || !hasL)) {
    const items = root.children.map((node, idx) => ({
      node,
      idx,
      key: normalizeSideKey(node.text),
      weight: countAllDescendants(node) + 1
    }))
    items.sort((a, b) => b.weight - a.weight || a.idx - b.idx)
    let rw = 0
    let lw = 0
    for (const it of items) {
      const side = rw <= lw ? 1 : -1
      it.node._balancedSide = side
      if (side > 0) rw += it.weight
      else lw += it.weight
      if (sideMap && it.key) sideMap.set(it.key, side)
    }
  }
}

export function setCustomMindmapJumpHandler(fn) {
  customJumpHandler = typeof fn === 'function' ? fn : null
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function stripTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return '' }
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)) } catch { return '' }
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function filterPointNode(node, filterSet) {
  if (!node) return null
  const hitSelf = nameInFilter(filterSet, node.tag) || nameInFilter(filterSet, node.category)
  const keptChildren = (node.children || []).map((c) => filterPointNode(c, filterSet)).filter(Boolean)
  if (!hitSelf && keptChildren.length === 0) return null
  return { ...node, children: hitSelf ? (node.children || []) : keptChildren }
}

/** 与 mindmap.js 保持严格同口径的 OR 筛选 */
function applyFilter(records, filterSet) {
  if (!filterSet || filterSet.size === 0) return records || []
  const out = []
  for (const record of records || []) {
    const manualTag = String(record.manual_tag || '').trim()
    const manualHit = nameInFilter(filterSet, record.manual_category) || nameInFilter(filterSet, manualTag)
    if (manualHit) {
      out.push(record)
      continue
    }
    if (manualTag) continue
    const allPoints = record.points || []
    if (allPoints.length > 0) {
      const points = allPoints.map((p) => filterPointNode(p, filterSet)).filter(Boolean)
      if (points.length > 0) out.push({ ...record, points })
    }
  }
  return out
}

/** 将 markmap-lib Transformer 产出的 IPureNode 转换为任意深度通用节点模型 */
function toGenericTree(raw, depth = 0, pathId = '0', inheritedColor = -1) {
  if (!raw) return null
  const html = String(raw.content || '')
  const text = stripTags(html)
  const recMatch = html.match(/data-rec="([^"]+)"/)
  const rawChildren = Array.isArray(raw.children) ? raw.children : []
  const children = rawChildren
    .map((ch, idx) => {
      const childColor = depth === 0 ? idx % BRANCH_PALETTE.length : inheritedColor
      return toGenericTree(ch, depth + 1, `${pathId}.${idx}`, childColor)
    })
    .filter(Boolean)

  return {
    id: pathId,
    html,
    text,
    iconOnly: depth === 0 && !text && /<svg\b/i.test(html),
    isMultiLine: false,
    orgStacked: false,
    orgStackParent: false,
    depth,
    children,
    folded: Boolean(raw.payload && raw.payload.fold),
    recId: recMatch ? recMatch[1] : '',
    colorIdx: inheritedColor,
    side: 0,
    w: 80,
    h: 32,
    x: 0,
    y: 0
  }
}

function treeMaxDepth(node) {
  if (!node || !node.children || node.children.length === 0) return node ? node.depth : 0
  let m = node.depth
  for (const ch of node.children) {
    const d = treeMaxDepth(ch)
    if (d > m) m = d
  }
  return m
}

function subtreeMaxRelativeDepth(node) {
  if (!node || !node.children || node.children.length === 0) return 0
  let m = 0
  for (const ch of node.children) {
    const d = 1 + subtreeMaxRelativeDepth(ch)
    if (d > m) m = d
  }
  return m
}

function subtreeVisibleDepth(node) {
  if (!node || node.folded || !node.children || node.children.length === 0) return 0
  let m = 0
  for (const ch of node.children) {
    const d = 1 + subtreeVisibleDepth(ch)
    if (d > m) m = d
  }
  return m
}

function applyGlobalFoldLevel(node, level) {
  if (!node) return
  if (node.children && node.children.length > 0) {
    let fold = Number.isFinite(level) ? node.depth >= level : false
    // v1.0：「全部」默认折叠到分类/标签层（level === 2）时，若一级分类不含标签分支、
    // 直接挂了 >= 4 条裸记录，同样默认折叠至分类层防裸记录铺满画布
    if (
      !fold &&
      level === 2 &&
      node.depth === 1 &&
      node.children.length >= 4 &&
      !node.children.some((ch) => /mm-branch/.test(ch.html || '') || (ch.children && ch.children.length > 0))
    ) {
      fold = true
    }
    node.folded = fold
    for (const ch of node.children) applyGlobalFoldLevel(ch, level)
  } else {
    node.folded = false
  }
}

function hasAnyFoldedCustomBranch(node) {
  if (!node || !node.children || node.children.length === 0) return false
  if (node.depth >= 1 && node.folded) return true
  for (const ch of node.children) {
    if (hasAnyFoldedCustomBranch(ch)) return true
  }
  return false
}

function applySubtreeRelativeDepth(node, maxRelDepth, rel = 0) {
  if (!node) return
  if (node.children && node.children.length > 0) {
    node.folded = rel >= maxRelDepth
    for (const ch of node.children) applySubtreeRelativeDepth(ch, maxRelDepth, rel + 1)
  } else {
    node.folded = false
  }
}

function findNodeById(node, id) {
  if (!node) return null
  if (node.id === id) return node
  for (const ch of node.children || []) {
    const hit = findNodeById(ch, id)
    if (hit) return hit
  }
  return null
}

function findNodeByLabel(root, targetVariants) {
  if (!root) return null
  const rawList = Array.isArray(targetVariants) ? targetVariants : [targetVariants]
  const wants = [...new Set(rawList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))]
  if (!wants.length) return null

  let bestNode = null
  let bestScore = -1
  const walk = (node) => {
    if (!node) return
    const hasKids = Boolean(node.children && node.children.length > 0)
    const eligibleRoot = node.depth === 0 && !node.iconOnly && hasKids
    if ((node.depth > 0 && hasKids) || eligibleRoot) {
      const txt = String(node.text || '').trim().toLowerCase()
      if (txt) {
        let score = -1
        for (const w of wants) {
          if (txt === w) score = Math.max(score, 100)
          else if (txt.startsWith(w)) score = Math.max(score, 70)
          else if (w.startsWith(txt)) score = Math.max(score, 50)
        }
        if (score >= 0) {
          const weighted = score + (node.depth > 0 ? 1 : 0)
          if (weighted > bestScore) {
            bestScore = weighted
            bestNode = node
          }
        }
      }
    }
    for (const ch of node.children || []) walk(ch)
  }
  walk(root)
  return bestNode
}

function collectVisibleNodes(node, out = []) {
  if (!node) return out
  out.push(node)
  if (!node.folded) {
    for (const ch of node.children || []) collectVisibleNodes(ch, out)
  }
  return out
}

function countAllDescendants(node) {
  if (!node || !node.children || node.children.length === 0) return 0
  let total = node.children.length
  for (const ch of node.children) total += countAllDescendants(ch)
  return total
}

function isRecordContentNode(node) {
  return Boolean(node && node.depth > 0 && (node.recId || !node.children || node.children.length === 0))
}

function getMaxWidthForNode(node, layoutType, siblingCount = 1, isMultiCol = false) {
  if (layoutType === 'org') {
    if (node.depth === 0) return 260
    if (!isRecordContentNode(node) && !isMultiCol) return 240
    if (isMultiCol && /mm-image-row/i.test(String(node.html || ''))) return 304
    if (isMultiCol) return 320
    if (siblingCount <= 1) return 440
    if (siblingCount === 2) return 380
    if (siblingCount === 3) return 340
    return 320
  }
  if (node.depth === 0) return 280
  if (!isRecordContentNode(node) && node.depth === 1) return 260
  return /<code\b/i.test(String(node.html || '')) ? 440 : 360
}

/**
 * 测绘 100% 同构的单批离屏 DOM 尺寸测量：
 *   · 测量项自身带与真实 .mml-node-content 严格一致的 box-sizing / padding / font / code / max-width
 *   · 先按 max-width 自然折行，再取 Math.ceil(Math.max(rect, scrollWidth/Height)) + 安全余量
 *   · 严禁测完后用 Math.min 强行裁宽，从根源杜绝文本溢出边框与右侧截断
 *   · 纯图标根节点特化为紧凑居中 46×36，彻底消灭空洞留白
 */
function measureVisibleNodes(root, layoutType, container = null) {
  if (!root || typeof document === 'undefined') return
  const rootIsMultiCol = layoutType === 'org' && isOrgMultiColRoot(root)
  const entries = []
  const walkMeasure = (node, siblingCount, inMultiCol) => {
    if (!node) return
    entries.push({ node, siblingCount, inMultiCol })
    if (!node.folded && node.children && node.children.length > 0) {
      const childCount = node.children.length
      const childInMultiCol = inMultiCol || (node === root && rootIsMultiCol)
      for (const ch of node.children) walkMeasure(ch, childCount, childInMultiCol)
    }
  }
  walkMeasure(root, 1, false)
  if (entries.length === 0) return

  const host = document.createElement('div')
  host.className = `mml-measure-host mml-layout-${layoutType}`
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText =
    'position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none;z-index:-1;contain:layout style;'

  const wrappers = []
  const frag = document.createDocumentFragment()
  for (const { node: n, siblingCount, inMultiCol } of entries) {
    if (n.iconOnly) {
      // v1.0：严格对齐布局 1 实测 44×30px 外框（43×29 + 1.2px 居中描边 = 44.2×30.2px）
      n.w = 43
      n.h = 29
      n.isMultiLine = false
      continue
    }
    const box = document.createElement('div')
    const tierClass = n.depth === 0 ? 'is-root' : n.depth === 1 ? 'is-branch' : 'is-leaf'
    const recClass = isRecordContentNode(n) ? ' is-record' : ''
    box.className = `mml-measure-item ${tierClass}${recClass}`
    box.style.maxWidth = `${getMaxWidthForNode(n, layoutType, siblingCount, inMultiCol)}px`
    box.innerHTML = n.html || '&nbsp;'
    frag.appendChild(box)
    wrappers.push({ node: n, el: box })
  }

  if (wrappers.length === 0) return

  host.appendChild(frag)
  // v1.0：优先就地挂载到当前导图容器内，100% 继承 #mindmap-container / #history-mindmap-container 下的 code 与 .mm-image ID 样式
  const mountParent = container && container.isConnected ? container : document.body
  mountParent.appendChild(host)

  try {
    for (const { node, el } of wrappers) {
      const rect = el.getBoundingClientRect()
      const minW = node.depth === 0 ? 36 : node.depth === 1 ? 44 : 28
      const minH = node.depth === 0 ? 24 : node.depth === 1 ? 30 : 24
      const rawW = Math.ceil(Math.max(rect.width || 0, el.scrollWidth || 0))
      const rawH = Math.ceil(Math.max(rect.height || 0, el.scrollHeight || 0))
      // +4px（文字根）/ +6px 水平抗亚像素余量、+2px 垂直余量，确保任何缩放倍率下 scrollWidth <= clientWidth
      const padW = node.depth === 0 ? 4 : 6
      node.w = Math.max(minW, rawW + padW)
      node.h = Math.max(minH, rawH + (node.depth === 0 ? 0 : 2))
      node.isMultiLine =
        rawH > (node.depth === 0 ? 32 : node.depth === 1 ? 36 : 34) ||
        /mm-image-row|mm-file-row|mm-fold-wrap/.test(node.html)
    }
  } finally {
    host.remove()
  }
}

/** 计算水平方向子树占用总高度（用于左右平衡图权重分配与防重叠排布） */
function computeSubtreeHeight(node, vGap) {
  if (!node) return 0
  if (node.folded || !node.children || node.children.length === 0) {
    node._subH = node.h
    return node._subH
  }
  let sum = 0
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) sum += vGap
    sum += computeSubtreeHeight(node.children[i], vGap)
  }
  node._subH = Math.max(node.h, sum)
  return node._subH
}

function assignHorizontalCoords(node, edgeX, centerY, side, hGap, vGap) {
  node.side = side
  node.orgStacked = false
  node.orgStackParent = false
  node.x = side >= 0 ? edgeX : edgeX - node.w
  node.y = centerY - node.h / 2
  if (node.folded || !node.children || node.children.length === 0) return

  let totalChildrenH = 0
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) totalChildrenH += vGap
    totalChildrenH += node.children[i]._subH
  }
  let curTop = centerY - totalChildrenH / 2
  const nextEdgeX = side >= 0 ? node.x + node.w + hGap : node.x - hGap
  for (const ch of node.children) {
    const chCenterY = curTop + ch._subH / 2
    assignHorizontalCoords(ch, nextEdgeX, chCenterY, side, hGap, vGap)
    curTop += ch._subH + vGap
  }
}

/**
 * 布局 1：左右平衡思维导图（balanced）
 *   · 根节点居中 (0, 0)
 *   · 一级分支按静态全树权重一次性锁定左右分侧（_balancedSide），展开/折叠绝不左右互换
 *   · 右侧向 +X 展开，左侧向 -X 镜像展开
 */
function layoutBalancedTree(root, expanded, sideMap = null) {
  const hGapRoot = expanded ? 62 : 50
  const hGap = expanded ? 48 : 38
  const vGap = expanded ? 12 : 10

  root.side = 0
  root.orgStacked = false
  root.orgStackParent = false
  root._orgCols = null
  root.x = -root.w / 2
  root.y = -root.h / 2

  if (root.folded || !root.children || root.children.length === 0) return

  assignBalancedSides(root, sideMap)

  for (const ch of root.children) {
    computeSubtreeHeight(ch, vGap)
  }

  const rightList = []
  const leftList = []

  for (const ch of root.children) {
    if (ch._balancedSide < 0) leftList.push(ch)
    else rightList.push(ch)
  }

  const placeSide = (list, side) => {
    if (!list.length) return
    const startEdgeX = side > 0 ? root.x + root.w + hGapRoot : root.x - hGapRoot
    if (list.length === 1) {
      const ch = list[0]
      // 单侧仅 1 分支时令承托线（ch.y + ch.h）精确齐平于胶囊水平中轴 y = 0，主干呈 180° 笔直直线
      assignHorizontalCoords(ch, startEdgeX, -ch.h / 2, side, hGap, vGap)
      return
    }
    let totalH = 0
    for (let i = 0; i < list.length; i++) {
      if (i > 0) totalH += vGap * 1.5
      totalH += list[i]._subH
    }
    let curTop = -totalH / 2
    for (const ch of list) {
      const chCenterY = curTop + ch._subH / 2
      assignHorizontalCoords(ch, startEdgeX, chCenterY, side, hGap, vGap)
      curTop += ch._subH + vGap * 1.5
    }
  }

  placeSide(rightList, 1)
  placeSide(leftList, -1)
}

/**
 * 判定 org 布局中某节点是否应把子节点采用「XMind 纵向缩进列表」排布：
 *   · depth 0 → 1 始终横向分列（组织图顶层骨架）
 *   · depth === 1：若其下有子分支（如 分类 → 标签 → 记录），保持 depth 2 横向清晰分列；
 *     若其下全为多条纯叶子记录（>= 2 条），则纵向缩进排布避免横向无限拉爆
 *   · depth >= 2：所有下挂明细记录统一沿左侧柔和彩线纵向紧凑缩进挂接
 */
function shouldUseOrgVerticalStack(node) {
  if (!node || node.folded || !node.children || node.children.length === 0) return false
  if (node.depth === 0) return false
  // v1.0：单标签按月/旬/季分列节点下无论记录是否含括号子行，一律沿左侧彩线纵向叠排
  if (/mm-month-col/.test(node.html || '')) return true
  if (node.depth >= 2) return true
  const anyChildHasGrandchildren = node.children.some((ch) => ch.children && ch.children.length > 0)
  return !anyChildHasGrandchildren && node.children.length >= 2
}

const ORG_STACK_INDENT = 24
const ORG_STACK_TOP_GAP = 10
const ORG_STACK_ITEM_GAP = 8
const ORG_COL_RAIL_INDENT = 16

/** 判定是否为单根多节点场景（如单标签下钻 K8s 10 条记录，含部分二级子节点）：自动切换 2~3 列纵向导轨防拉成超宽蚂蚁字 */
function isOrgMultiColRoot(node) {
  if (!node || node.depth !== 0 || node.folded || !node.children || node.children.length < 4) return false
  // v1.0：按月/旬/季分列节点永远保持横向分列展开，严禁被误塞进垂直导轨
  if (node.children.some((ch) => /mm-month-col/.test(ch.html || ''))) return false
  const leafCount = node.children.filter((ch) => !ch.children || ch.children.length === 0).length
  if (leafCount >= Math.ceil(node.children.length * 0.5)) return true
  return !node.iconOnly && /mm-branch/.test(node.html || '') && node.children.length >= 4
}

/** 计算混合组织结构图子树真实占用宽/高（自底向上严格累加，数学保证零重叠） */
function computeOrgMetrics(node, hGap, vGap, inVerticalStack = false) {
  if (!node) return { w: 0, h: 0 }
  node.orgStacked = inVerticalStack
  node._orgCols = null
  if (node.folded || !node.children || node.children.length === 0) {
    node.orgStackParent = false
    node._subW = node.w
    node._subH = node.h
    return { w: node._subW, h: node._subH }
  }

  if (isOrgMultiColRoot(node)) {
    const colCount = node.children.length >= 7 ? 3 : 2
    for (const ch of node.children) {
      computeOrgMetrics(ch, hGap, vGap, true)
    }
    const buckets = Array.from({ length: colCount }, (_, idx) => ({
      idx,
      items: [],
      maxItemW: 0,
      colH: 0
    }))
    const assignColorSubtree = (n, cIdx) => {
      n.colorIdx = cIdx
      for (const sub of n.children || []) assignColorSubtree(sub, cIdx)
    }
    for (const ch of node.children) {
      let best = buckets[0]
      for (let c = 1; c < buckets.length; c++) {
        if (buckets[c].colH < best.colH) best = buckets[c]
      }
      assignColorSubtree(ch, best.idx)
      if (best.items.length > 0) best.colH += ORG_STACK_ITEM_GAP
      best.colH += ch._subH
      if (ch._subW > best.maxItemW) best.maxItemW = ch._subW
      best.items.push(ch)
    }
    const cols = []
    let totalColsW = 0
    let maxColH = 0
    for (const b of buckets) {
      if (!b.items.length) continue
      const colW = ORG_COL_RAIL_INDENT + b.maxItemW
      if (cols.length > 0) totalColsW += hGap
      totalColsW += colW
      if (b.colH > maxColH) maxColH = b.colH
      cols.push({ idx: b.idx, items: b.items, colW, colH: b.colH, railX: 0, topY: 0 })
    }
    node.orgStackParent = false
    node._orgCols = cols
    node._subW = Math.max(node.w, totalColsW)
    node._subH = node.h + vGap + maxColH
    return { w: node._subW, h: node._subH }
  }

  const stackKids = inVerticalStack || shouldUseOrgVerticalStack(node)
  node.orgStackParent = stackKids

  if (stackKids) {
    let maxChildSpan = 0
    let totalChildH = 0
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) totalChildH += ORG_STACK_ITEM_GAP
      const m = computeOrgMetrics(node.children[i], hGap, vGap, true)
      if (ORG_STACK_INDENT + m.w > maxChildSpan) maxChildSpan = ORG_STACK_INDENT + m.w
      totalChildH += m.h
    }
    node._subW = Math.max(node.w, maxChildSpan)
    node._subH = node.h + ORG_STACK_TOP_GAP + totalChildH
    return { w: node._subW, h: node._subH }
  }

  let sumW = 0
  let maxChildH = 0
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) sumW += hGap
    const m = computeOrgMetrics(node.children[i], hGap, vGap, false)
    sumW += m.w
    if (m.h > maxChildH) maxChildH = m.h
  }
  node._subW = Math.max(node.w, sumW)
  node._subH = node.h + vGap + maxChildH
  return { w: node._subW, h: node._subH }
}

function assignOrgCoords(node, colLeft, topY, hGap, vGap) {
  node.side = 0
  if (node.orgStacked) {
    // 纵向缩进列表内严格左对齐，沿父节点左侧柔和彩线整齐下排
    node.x = colLeft
    node.y = topY
  } else if (node.orgStackParent) {
    // 纵向列表的列标题：左对齐到本列起点（若自身更宽则铺满本列），确保子缩进严格落在 [colLeft, colLeft + _subW]
    node.x = colLeft
    node.y = topY
  } else {
    // 横向展开节点在所属列内居中
    node.x = colLeft + (node._subW - node.w) / 2
    node.y = topY
  }

  if (node.folded || !node.children || node.children.length === 0) return

  if (node._orgCols && node._orgCols.length > 0) {
    let totalColsW = 0
    for (let i = 0; i < node._orgCols.length; i++) {
      if (i > 0) totalColsW += hGap
      totalColsW += node._orgCols[i].colW
    }
    let curLeft = colLeft + (node._subW - totalColsW) / 2
    const startY = node.y + node.h + vGap
    for (const col of node._orgCols) {
      col.railX = curLeft + 4
      col.topY = startY
      let curY = startY
      for (const ch of col.items) {
        assignOrgCoords(ch, curLeft + ORG_COL_RAIL_INDENT, curY, hGap, vGap)
        curY += ch._subH + ORG_STACK_ITEM_GAP
      }
      curLeft += col.colW + hGap
    }
    return
  }

  if (node.orgStackParent) {
    let curY = node.y + node.h + ORG_STACK_TOP_GAP
    const childLeft = node.x + ORG_STACK_INDENT
    for (const ch of node.children) {
      assignOrgCoords(ch, childLeft, curY, hGap, vGap)
      curY += ch._subH + ORG_STACK_ITEM_GAP
    }
    return
  }

  let totalChildrenW = 0
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) totalChildrenW += hGap
    totalChildrenW += node.children[i]._subW
  }
  let curLeft = colLeft + (node._subW - totalChildrenW) / 2
  const nextTopY = node.y + node.h + vGap
  for (const ch of node.children) {
    assignOrgCoords(ch, curLeft, nextTopY, hGap, vGap)
    curLeft += ch._subW + hGap
  }
}

/**
 * 布局 2：向下组织结构图（org · XMind 混合排布）
 *   · 根节点居中偏上，depth 0→1→2 横向清晰分列
 *   · 多条明细叶节点沿左侧细彩线纵向紧凑缩进挂接，零重叠、防横向拉爆
 */
function layoutOrgTree(root, expanded) {
  const hGap = expanded ? 30 : 24
  const vGap = expanded ? 44 : 38
  computeOrgMetrics(root, hGap, vGap, false)
  assignOrgCoords(root, -root._subW / 2, 0, hGap, vGap)
}

/** XMind 圆角水平折线（balanced 二级及以下分支） */
function buildHorizontalRoundedElbow(x1, y1, x2, y2, side) {
  const dx = Math.abs(x2 - x1)
  const dy = y2 - y1
  if (Math.abs(dy) < 1.5) {
    return `M ${x1} ${y1} L ${x2} ${y2}`
  }
  const stem = Math.min(18, dx * 0.44)
  const midX = x1 + side * stem
  const dirY = dy > 0 ? 1 : -1
  const r = Math.max(2, Math.min(8, Math.abs(dy) / 2, Math.abs(midX - x1), Math.abs(x2 - midX)))
  const p1x = midX - side * r
  const p2y = y1 + dirY * r
  const p3y = y2 - dirY * r
  const p4x = midX + side * r
  return `M ${x1} ${y1} L ${p1x} ${y1} Q ${midX} ${y1} ${midX} ${p2y} L ${midX} ${p3y} Q ${midX} ${y2} ${p4x} ${y2} L ${x2} ${y2}`
}

/** XMind 组织图圆角正交折线（org 横向分列） */
function buildVerticalRoundedElbow(x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  if (Math.abs(dx) < 1.5) {
    return `M ${x1} ${y1} L ${x2} ${y2}`
  }
  const midY = y1 + dy * 0.5
  const dirX = dx > 0 ? 1 : -1
  const r = Math.max(2, Math.min(7, Math.abs(dx) / 2, Math.abs(midY - y1), Math.abs(y2 - midY)))
  const p1y = midY - r
  const p2x = x1 + dirX * r
  const p3x = x2 - dirX * r
  const p4y = midY + r
  return `M ${x1} ${y1} L ${x1} ${p1y} Q ${x1} ${midY} ${p2x} ${midY} L ${p3x} ${midY} Q ${x2} ${midY} ${x2} ${p4y} L ${x2} ${y2}`
}

/** 组织图纵向缩进列表柔和圆角 L 折线（平滑接入子节点底部承托线左端） */
function buildOrgStackElbow(parent, child) {
  const railX = parent.x + 10
  const startY = parent.y + parent.h
  const targetX = child.x
  const targetY = child.y + child.h
  const r = Math.max(2, Math.min(7, Math.abs(targetX - railX) * 0.6, Math.abs(targetY - startY) * 0.5))
  const bendY = Math.max(startY, targetY - r)
  return `M ${railX} ${startY} L ${railX} ${bendY} Q ${railX} ${targetY} ${railX + r} ${targetY} L ${targetX} ${targetY}`
}

function buildLinkPath(parent, child, layoutType) {
  if (layoutType === 'org') {
    if (child.orgStacked) {
      return buildOrgStackElbow(parent, child)
    }
    const x1 = parent.x + parent.w / 2
    const y1 = parent.y + parent.h
    const x2 = child.x + child.w / 2
    const y2 = child.y
    const midY = y1 + (y2 - y1) * 0.5
    return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
  }

  // 左右平衡图：根节点主干自中心胶囊左右正中（y = parent.y + parent.h / 2）水平笔直切出，其余层级承托线衔接
  const side = child.side < 0 ? -1 : 1
  const x1 = side > 0 ? parent.x + parent.w : parent.x
  const y1 = parent.depth === 0 ? parent.y + parent.h / 2 : parent.y + parent.h
  const x2 = side > 0 ? child.x : child.x + child.w
  const y2 = child.y + child.h
  const midX = x1 + (x2 - x1) * 0.5
  return `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
}

function branchColorOf(node) {
  if (!node || node.depth === 0) return 'var(--border-strong, #94a3b8)'
  const idx = node.colorIdx >= 0 ? node.colorIdx % BRANCH_PALETTE.length : 0
  return BRANCH_PALETTE[idx]
}

function computeContentBounds(root) {
  const nodes = collectVisibleNodes(root, [])
  if (!nodes.length) return { minX: -100, minY: -50, maxX: 100, maxY: 50, width: 200, height: 100 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    const hasKids = n.children && n.children.length > 0
    const padL = n.side < 0 && hasKids ? 22 : 6
    const padR = n.side >= 0 && hasKids ? 22 : 6
    const padB = hasKids ? 18 : 6
    if (n.x - padL < minX) minX = n.x - padL
    if (n.y - 6 < minY) minY = n.y - 6
    if (n.x + n.w + padR > maxX) maxX = n.x + n.w + padR
    if (n.y + n.h + padB > maxY) maxY = n.y + n.h + padB
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY)
  }
}

function applyFoldHtmlState(html, expanded) {
  let out = String(html || '')
  if (expanded) {
    out = out.replace(/mm-fold-wrap is-collapsed\b/, 'mm-fold-wrap')
    out = out.replace(/aria-expanded="false"/, 'aria-expanded="true"')
    out = out.replace(
      /(<button\b[^>]*class="[^"]*\bmm-fold-btn\b[^"]*"[^>]*>)[^<]*(<\/button>)/,
      `$1${escapeHtml(tr('mindmap.collapseText'))}$2`
    )
  } else {
    out = out.replace(/\bmm-fold-wrap(?! is-collapsed)\b/, 'mm-fold-wrap is-collapsed')
    out = out.replace(/aria-expanded="true"/, 'aria-expanded="false"')
    out = out.replace(
      /(<button\b[^>]*class="[^"]*\bmm-fold-btn\b[^"]*"[^>]*>)[^<]*(<\/button>)/,
      `$1${escapeHtml(tr('mindmap.expandText'))}$2`
    )
  }
  return out
}

function fitCustomView(state, immediate = false) {
  if (!state || !state.svg || !state.zoomBehavior || !state.root) return false
  const svgEl = state.svg
  if (!svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) return false
  const { width: vw, height: vh } = svgEl.getBoundingClientRect()
  if (vw <= 0 || vh <= 0) return false

  // v1.0：三布局统一「内容视觉重心居中」（与布局 1 fitVisualCentroid 完全同源）
  const b = computeContentBounds(state.root)
  const isWide = Boolean(state.expanded || vw >= 1000)
  const padL = isWide ? 28 : 20
  const padR = isWide ? 32 : 22
  const padT = isWide ? 32 : 22
  const padB = isWide ? 32 : 22
  const availW = Math.max(80, vw - padL - padR)
  const availH = Math.max(80, vh - padT - padB)
  const rawScale = Math.min(availW / b.width, availH / b.height, 1.05)
  const isUltraTallOrg =
    (state.layoutType === 'org' || !state.expanded) &&
    b.height > availH * 1.45 &&
    rawScale < 0.78
  let scale = Math.max(0.2, rawScale)
  if (isUltraTallOrg) {
    scale = Math.max(scale, Math.min(availW / b.width, 0.78, 1.05))
  }
  scale = Math.round(scale * 50) / 50

  const allNodes = collectVisibleNodes(state.root, [])
  const contentNodes = allNodes.filter((n) => n.depth >= 1)
  const activeNodes = contentNodes.length > 0 ? contentNodes : allNodes

  let cMinX = Infinity
  let cMinY = Infinity
  let cMaxX = -Infinity
  let cMaxY = -Infinity
  let sumW = 0
  let sumX = 0
  let sumY = 0
  for (const n of activeNodes) {
    const nw = Math.max(1, n.w || 1)
    const nh = Math.max(1, n.h || 1)
    const x1 = n.x
    const y1 = n.y
    const x2 = n.x + nw
    const y2 = n.y + nh
    if (x1 < cMinX) cMinX = x1
    if (y1 < cMinY) cMinY = y1
    if (x2 > cMaxX) cMaxX = x2
    if (y2 > cMaxY) cMaxY = y2
    const weight = Math.sqrt(nw * nh) * (n.depth >= 2 ? 1.2 : 1.0)
    sumW += weight
    sumX += weight * (x1 + nw / 2)
    sumY += weight * (y1 + nh / 2)
  }
  const bCx = isFinite(cMinX) ? (cMinX + cMaxX) / 2 : (b.minX + b.maxX) / 2
  const bCy = isFinite(cMinY) ? (cMinY + cMaxY) / 2 : (b.minY + b.maxY) / 2
  const gx = sumW > 0 ? sumX / sumW : bCx
  const gy = sumW > 0 ? sumY / sumW : bCy
  const cx = 0.65 * gx + 0.35 * bCx
  const cy = 0.5 * gy + 0.5 * bCy

  let tx = vw / 2 - scale * cx
  let ty = isUltraTallOrg ? padT - scale * b.minY : vh / 2 - scale * cy
  if (b.width * scale <= availW) {
    const minTx = padL - scale * b.minX
    const maxTx = vw - padR - scale * b.maxX
    tx = Math.max(minTx, Math.min(tx, maxTx))
  } else {
    tx = padL - scale * b.minX
  }
  if (!isUltraTallOrg && b.height * scale <= availH) {
    const minTy = padT - scale * b.minY
    const maxTy = vh - padB - scale * b.maxY
    ty = Math.max(minTy, Math.min(ty, maxTy))
  } else {
    ty = padT - scale * b.minY
  }

  tx = Math.round(tx)
  ty = Math.round(ty)
  const next = zoomIdentity.translate(tx, ty).scale(scale)

  try {
    if (immediate) {
      select(svgEl).call(state.zoomBehavior.transform, next)
    } else {
      select(svgEl).transition().duration(150).call(state.zoomBehavior.transform, next)
    }
    return true
  } catch {
    return false
  }
}

function renderCustomSvgDom(state, opts = {}) {
  const { container, root, layoutType, expanded } = state
  if (!container || !root) return

  if (!opts._skipMeasure) {
    measureVisibleNodes(root, layoutType, container)
  }
  if (layoutType === 'org') layoutOrgTree(root, expanded)
  else layoutBalancedTree(root, expanded, state.balancedSideMap)

  let svg = state.svg
  let gRoot = state.gRoot
  const staleChildren = []
  if (!svg || !container.contains(svg)) {
    // v1.0 + v1.0：双缓冲原子替换 —— 叠层覆盖挂载新 SVG，彻底防止被旧画布顶出视口下方
    for (const child of [...container.children]) {
      child.setAttribute('data-mm-stale', '1')
      staleChildren.push(child)
    }
    if (staleChildren.length > 0 && typeof getComputedStyle === 'function') {
      try {
        if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
      } catch {}
    }
    svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', `markmap mm-custom-layout mm-layout-${layoutType}`)
    svg.dataset.layout = layoutType
    svg.style.width = '100%'
    svg.style.height = '100%'
    svg.style.display = 'block'
    if (staleChildren.length > 0) {
      svg.style.position = 'absolute'
      svg.style.inset = '0'
    }

    gRoot = document.createElementNS(SVG_NS, 'g')
    gRoot.setAttribute('class', 'mml-stage')
    gRoot.style.willChange = 'auto'
    svg.appendChild(gRoot)
    container.appendChild(svg)

    const zb = zoom()
      .scaleExtent([0.12, 2.6])
      .filter((event) => {
        if (!event) return true
        if (event.type === 'wheel') {
          const t = event.target
          const foldBody =
            t && typeof t.closest === 'function'
              ? t.closest('.mm-fold-wrap:not(.is-collapsed) .mm-fold-body')
              : null
          if (foldBody && foldBody.scrollHeight > foldBody.clientHeight + 1) return false
          return true
        }
        const target = event.target
        if (target && typeof target.closest === 'function') {
          if (target.closest('.mml-toggle, .mm-fold-btn, .mm-image, .mm-file-chip')) return false
          // 允许在节点文本内正常划词复制，空白画布或按住中键拖拽平移
          if (event.type === 'mousedown' && event.button === 0 && target.closest('.mml-node-content')) {
            return false
          }
        }
        return !event.ctrlKey && !event.button
      })
      .on('zoom', (event) => {
        if (event && event.transform) {
          gRoot.setAttribute('transform', event.transform.toString())
          if (event.sourceEvent) state.userInteracted = true
        }
      })

    select(svg).call(zb).on('dblclick.zoom', null)
    // v1.0：三套布局统一双击空白画布平滑复位居中（排除节点/折叠钮/图片/附件胶囊误触）
    svg.addEventListener('dblclick', (ev) => {
      const t = ev && ev.target
      if (t && typeof t.closest === 'function') {
        if (t.closest('.mml-node, .mml-toggle, .mm-fold-btn, .mm-image, .mm-file-chip, a, button')) return
      }
      state.userInteracted = false
      fitCustomView(state, false)
    })
    // 记录画布平移位移，防止拖拽后松手经过承托线误触发点击跳转
    svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return
      svg.__mmlDown = { x: ev.clientX, y: ev.clientY, moved: false }
    }, true)
    svg.addEventListener('pointermove', (ev) => {
      const d = svg.__mmlDown
      if (!d || d.moved) return
      if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) d.moved = true
    }, true)
    svg.addEventListener('pointerup', () => {
      const d = svg.__mmlDown
      if (d && d.moved) {
        svg.__mmlLastPanTs = Date.now()
      }
      svg.__mmlDown = null
    }, true)
    state.svg = svg
    state.gRoot = gRoot
    state.zoomBehavior = zb
  } else {
    svg.setAttribute('class', `markmap mm-custom-layout mm-layout-${layoutType}`)
    svg.dataset.layout = layoutType
  }

  gRoot.innerHTML = ''

  const linksLayer = document.createElementNS(SVG_NS, 'g')
  linksLayer.setAttribute('class', 'mml-links')
  const nodesLayer = document.createElementNS(SVG_NS, 'g')
  nodesLayer.setAttribute('class', 'mml-nodes')

  const visibleNodes = collectVisibleNodes(root, [])
  const linkFrag = document.createDocumentFragment()
  const nodeFrag = document.createDocumentFragment()

  // 1. 连线层（统一 1.6px 实色等宽 + 纵向导轨单脊线零叠画）
  for (const node of visibleNodes) {
    if (node.folded || !node.children || node.children.length === 0) continue
    if (layoutType === 'org' && node._orgCols && node._orgCols.length > 0) {
      const rootX = node.x + node.w / 2
      const rootY = node.y + node.h
      for (const col of node._orgCols) {
        if (!col.items.length) continue
        const colColor = BRANCH_PALETTE[col.idx % BRANCH_PALETTE.length]
        const railStartY = Math.max(rootY + 12, col.topY - 8)
        const midY = rootY + (railStartY - rootY) * 0.52
        // 根底中 → 列导轨顶部平滑贝塞尔主干
        const trunkEl = document.createElementNS(SVG_NS, 'path')
        trunkEl.setAttribute('class', 'mml-link is-trunk')
        trunkEl.setAttribute('d', `M ${rootX} ${rootY} C ${rootX} ${midY}, ${col.railX} ${midY}, ${col.railX} ${railStartY}`)
        trunkEl.setAttribute('stroke', colColor)
        trunkEl.setAttribute('stroke-width', '1.6')
        trunkEl.setAttribute('fill', 'none')
        linkFrag.appendChild(trunkEl)

        // 1 条非重叠垂直主脊线（railStartY → 末项圆角起点），杜绝 N 次叠画导致上粗下细
        const lastCh = col.items[col.items.length - 1]
        const lastTargetY = lastCh.y + lastCh.h
        const lastR = Math.max(2, Math.min(6, Math.abs(lastCh.x - col.railX) * 0.55, Math.abs(lastTargetY - railStartY) * 0.5))
        const lastBendY = Math.max(railStartY, lastTargetY - lastR)
        if (lastBendY > railStartY + 0.5) {
          const spineEl = document.createElementNS(SVG_NS, 'path')
          spineEl.setAttribute('class', 'mml-link mml-rail-spine')
          spineEl.setAttribute('d', `M ${col.railX} ${railStartY} L ${col.railX} ${lastBendY}`)
          spineEl.setAttribute('stroke', colColor)
          spineEl.setAttribute('stroke-width', '1.6')
          spineEl.setAttribute('fill', 'none')
          linkFrag.appendChild(spineEl)
        }

        // 每条记录仅画独立短圆角拐入支线，零重叠
        for (const ch of col.items) {
          const targetX = ch.x
          const targetY = ch.y + ch.h
          const r = Math.max(2, Math.min(6, Math.abs(targetX - col.railX) * 0.55, Math.abs(targetY - railStartY) * 0.5))
          const bendY = Math.max(railStartY, targetY - r)
          const itemPath = document.createElementNS(SVG_NS, 'path')
          itemPath.setAttribute('class', 'mml-link')
          itemPath.setAttribute(
            'd',
            `M ${col.railX} ${bendY} Q ${col.railX} ${targetY} ${col.railX + r} ${targetY} L ${targetX} ${targetY}`
          )
          itemPath.setAttribute('stroke', colColor)
          itemPath.setAttribute('stroke-width', '1.6')
          itemPath.setAttribute('fill', 'none')
          linkFrag.appendChild(itemPath)
        }
      }
      continue
    }
    if (layoutType === 'org' && node.orgStackParent && node.children.length > 0) {
      const railX = node.x + 10
      const startY = node.y + node.h
      const stackColor = branchColorOf(node.children[0])
      const lastCh = node.children[node.children.length - 1]
      const lastTargetY = lastCh.y + lastCh.h
      const lastR = Math.max(2, Math.min(7, Math.abs(lastCh.x - railX) * 0.6, Math.abs(lastTargetY - startY) * 0.5))
      const lastBendY = Math.max(startY, lastTargetY - lastR)
      if (lastBendY > startY + 0.5) {
        const spineEl = document.createElementNS(SVG_NS, 'path')
        spineEl.setAttribute('class', 'mml-link mml-rail-spine')
        spineEl.setAttribute('d', `M ${railX} ${startY} L ${railX} ${lastBendY}`)
        spineEl.setAttribute('stroke', stackColor)
        spineEl.setAttribute('stroke-width', '1.6')
        spineEl.setAttribute('fill', 'none')
        linkFrag.appendChild(spineEl)
      }
      for (const ch of node.children) {
        const targetX = ch.x
        const targetY = ch.y + ch.h
        const r = Math.max(2, Math.min(7, Math.abs(targetX - railX) * 0.6, Math.abs(targetY - startY) * 0.5))
        const bendY = Math.max(startY, targetY - r)
        const tickEl = document.createElementNS(SVG_NS, 'path')
        tickEl.setAttribute('class', 'mml-link')
        tickEl.setAttribute('d', `M ${railX} ${bendY} Q ${railX} ${targetY} ${railX + r} ${targetY} L ${targetX} ${targetY}`)
        tickEl.setAttribute('stroke', branchColorOf(ch))
        tickEl.setAttribute('stroke-width', '1.6')
        tickEl.setAttribute('fill', 'none')
        linkFrag.appendChild(tickEl)
      }
      continue
    }
    for (const ch of node.children) {
      const pathEl = document.createElementNS(SVG_NS, 'path')
      pathEl.setAttribute('class', `mml-link${ch.depth === 1 ? ' is-trunk' : ''}`)
      pathEl.setAttribute('d', buildLinkPath(node, ch, layoutType))
      pathEl.setAttribute('stroke', branchColorOf(ch))
      pathEl.setAttribute('stroke-width', '1.6')
      pathEl.setAttribute('fill', 'none')
      linkFrag.appendChild(pathEl)
    }
  }
  linksLayer.appendChild(linkFrag)

  // 2. 节点层（全层级零方框极简风 + 底部 1.6px 实色等宽承托线 + 仅今日复盘挂载 14px 承托线交互热区）
  const renderedContentRefs = []
  for (const node of visibleNodes) {
    const g = document.createElementNS(SVG_NS, 'g')
    const tierClass = node.depth === 0 ? 'is-root' : node.depth === 1 ? 'is-branch' : 'is-leaf'
    const sideClass = node.side < 0 ? 'is-left' : node.side > 0 ? 'is-right' : 'is-center'
    const extraFlags = [
      node.iconOnly ? 'is-icon-only' : '',
      node.isMultiLine ? 'is-multiline' : '',
      node.orgStacked ? 'is-org-stacked' : '',
      isRecordContentNode(node) ? 'is-record' : ''
    ].filter(Boolean).join(' ')
    g.setAttribute('class', `markmap-node mml-node ${tierClass} ${sideClass}${extraFlags ? ' ' + extraFlags : ''}`)
    g.setAttribute('data-path', node.id)
    g.setAttribute('data-depth', String(node.depth))
    g.setAttribute('data-side', String(node.side))
    const isBranchNode = !node.recId && !node.iconOnly && Boolean(node.text) && (node.depth > 0 || /mm-branch/.test(node.html))
    if (node.recId) {
      g.setAttribute('data-rec', String(node.recId))
    } else if (isBranchNode) {
      g.setAttribute('data-branch-label', node.text)
      g.setAttribute('data-branch-depth', String(node.depth))
    }
    g.setAttribute('transform', `translate(${node.x}, ${node.y})`)
    const bColor = branchColorOf(node)
    g.style.setProperty('--mml-color', bColor)

    const isPillRoot = node.depth === 0
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('class', `mml-node-box ${tierClass}`)
    rect.setAttribute('x', '0')
    rect.setAttribute('y', '0')
    rect.setAttribute('width', String(node.w))
    rect.setAttribute('height', String(node.h))
    const boxRadius = isPillRoot ? String(Math.round(node.h / 2)) : '6'
    rect.setAttribute('rx', boxRadius)
    rect.setAttribute('ry', boxRadius)
    if (isPillRoot) {
      // 布局 2 & 3 统一中心根：极克制白底细边全圆角小胶囊（inline style + CSS 变量实时响应浅/深色，零 style.css stroke: 冲突）
      rect.setAttribute('fill', '#ffffff')
      rect.setAttribute('stroke', '#cbd5e1')
      rect.setAttribute('stroke-width', '1.2')
      rect.style.fill = 'var(--mm-bal-root-fill, #ffffff)'
      rect.style.stroke = 'var(--mm-bal-root-border, #cbd5e1)'
      rect.style.strokeWidth = '1.2'
    } else {
      // 其余层级保持彻底去方框：仅保留透明几何热区
      rect.setAttribute('fill', 'transparent')
      rect.setAttribute('stroke', 'none')
    }
    g.appendChild(rect)

    // 原始向右逻辑图同款底部精细承托线（根节点保留 DOM 但视觉隐身，兼容历史门禁）
    const underline = document.createElementNS(SVG_NS, 'line')
    underline.setAttribute('class', `mml-underline ${tierClass}`)
    underline.setAttribute('x1', '0')
    underline.setAttribute('y1', String(node.h))
    underline.setAttribute('x2', String(node.w))
    underline.setAttribute('y2', String(node.h))
    underline.setAttribute('stroke', bColor)
    underline.setAttribute('stroke-width', '1.6')
    underline.setAttribute('stroke-linecap', 'round')
    if (isPillRoot) underline.setAttribute('opacity', '0')
    g.appendChild(underline)

    // ⚠️ 严禁添加旧引擎外层容器类名，防止命中历史 width:max-content !important 规则击穿布局
    const fo = document.createElementNS(SVG_NS, 'foreignObject')
    fo.setAttribute('class', 'mml-fo')
    fo.setAttribute('x', '0')
    fo.setAttribute('y', '0')
    fo.setAttribute('width', String(node.w))
    fo.setAttribute('height', String(node.h))

    const div = document.createElementNS(XHTML_NS, 'div')
    div.setAttribute('class', `mml-node-content ${tierClass} ${sideClass}${extraFlags ? ' ' + extraFlags : ''}`)
    div.innerHTML = node.html
    fo.appendChild(div)
    g.appendChild(fo)
    if (!node.iconOnly) renderedContentRefs.push({ node, div })

    // v1.0：仅今日复盘模式（!expanded）且为分类/标签分支节点（isBranchNode）挂载 8px 承托线热区，
    // 单条记录节点与历史导图均不生成热区，天生保持 1.6px + default 纯阅读静默
    if (!expanded && isBranchNode) {
      const hitLine = document.createElementNS(SVG_NS, 'line')
      hitLine.setAttribute('class', 'mml-underline-hit')
      hitLine.setAttribute('x1', '-4')
      hitLine.setAttribute('y1', String(node.h))
      hitLine.setAttribute('x2', String(node.w + 4))
      hitLine.setAttribute('y2', String(node.h))
      hitLine.setAttribute('stroke', 'transparent')
      hitLine.setAttribute('stroke-width', '8')
      hitLine.setAttribute('stroke-linecap', 'round')
      hitLine.addEventListener('mouseenter', () => g.classList.add('is-line-hot'))
      hitLine.addEventListener('mouseleave', () => g.classList.remove('is-line-hot'))
      g.appendChild(hitLine)
    }

    // 节点交互：长文展开/收起 + 图片灯箱 + 右键回跳记录
    div.addEventListener('click', (e) => {
      const foldBtn = e.target && e.target.closest ? e.target.closest('.mm-fold-btn') : null
      if (foldBtn) {
        e.stopPropagation()
        const wrap = foldBtn.closest('.mm-fold-wrap')
        const nowExpanded = wrap ? wrap.classList.contains('is-collapsed') : true
        node.html = applyFoldHtmlState(node.html, nowExpanded)
        state.activeBranchId = node.id
        renderCustomSvgDom(state, { refit: false })
        return
      }
      const fileChip = e.target && e.target.closest ? e.target.closest('.mm-file-chip') : null
      if (fileChip) {
        e.preventDefault()
        e.stopPropagation()
        if (typeof fileChip.blur === 'function') fileChip.blur()
        const fn = fileChip.getAttribute('data-file')
        if (fn && typeof window.__openMindmapAttachment === 'function') {
          window.__openMindmapAttachment(fn)
        }
        return
      }
      const img = e.target && e.target.closest ? e.target.closest('.mm-image') : null
      if (img && typeof window.openLightbox === 'function') {
        e.stopPropagation()
        const fn = img.getAttribute('data-img')
        const fullSrc = fn ? `appimg:///${fn}` : img.src
        if (fullSrc) window.openLightbox(fullSrc, img)
        return
      }
      if (node.children && node.children.length > 0) {
        state.activeBranchId = node.id
      }
    })

    if (node.recId) {
      g.addEventListener('contextmenu', (e) => {
        if (!customJumpHandler) return
        e.preventDefault()
        e.stopPropagation()
        customJumpHandler(Number(node.recId) || node.recId, 'edit')
      })
    }

    // 轻量折叠圆点/微胶囊角标（v1.0：彻底取消根节点折叠圆点与点击，仅 depth > 0 分支生成）
    if (node.depth > 0 && node.children && node.children.length > 0) {
      const toggleG = document.createElementNS(SVG_NS, 'g')
      toggleG.setAttribute('class', `mml-toggle${node.folded ? ' is-folded' : ''}`)
      let tx = node.w
      let ty = node.h
      if (layoutType === 'org') {
        if (node.orgStackParent && !node.folded) {
          tx = 10
          ty = node.h
        } else {
          tx = node.w / 2
          ty = node.h
        }
      } else if (node.depth === 0) {
        tx = node.w / 2
        ty = node.h
      } else if (node.side < 0) {
        tx = 0
        ty = node.h
      }
      toggleG.setAttribute('transform', `translate(${tx}, ${ty})`)

      if (node.folded) {
        const cnt = countAllDescendants(node)
        const label = cnt > 99 ? '99+' : String(cnt)
        const pillW = label.length >= 3 ? 24 : label.length === 2 ? 19 : 15
        const pillH = 15
        const badge = document.createElementNS(SVG_NS, 'rect')
        badge.setAttribute('class', 'mml-toggle-badge')
        badge.setAttribute('x', String(-pillW / 2))
        badge.setAttribute('y', String(-pillH / 2))
        badge.setAttribute('width', String(pillW))
        badge.setAttribute('height', String(pillH))
        badge.setAttribute('rx', String(pillH / 2))
        badge.setAttribute('ry', String(pillH / 2))
        badge.setAttribute('fill', bColor)
        toggleG.appendChild(badge)

        const countTxt = document.createElementNS(SVG_NS, 'text')
        countTxt.setAttribute('class', 'mml-toggle-count')
        countTxt.setAttribute('text-anchor', 'middle')
        countTxt.setAttribute('dominant-baseline', 'central')
        countTxt.textContent = label
        toggleG.appendChild(countTxt)
      } else {
        const circle = document.createElementNS(SVG_NS, 'circle')
        circle.setAttribute('r', '4')
        circle.setAttribute('stroke', bColor)
        circle.setAttribute('class', 'mml-toggle-circle')
        toggleG.appendChild(circle)
      }

      toggleG.addEventListener('click', (e) => {
        e.stopPropagation()
        node.folded = !node.folded
        state.activeBranchId = node.id
        renderCustomSvgDom(state, { refit: false })
        if (typeof state.onStateChange === 'function') state.onStateChange()
      })
      g.appendChild(toggleG)
    }

    nodeFrag.appendChild(g)
  }

  nodesLayer.appendChild(nodeFrag)
  gRoot.appendChild(linksLayer)
  gRoot.appendChild(nodesLayer)

  const cleanupStaleChildren = () => {
    if (svg && svg.style) {
      svg.style.position = ''
      svg.style.inset = ''
    }
    if (gRoot && gRoot.style) gRoot.style.willChange = 'auto'
    const destroyAndRemove = (el) => {
      if (!el || el === svg || el.parentNode !== container) return
      if (el.__mmStaleInstance && typeof el.__mmStaleInstance.destroy === 'function') {
        try { el.__mmStaleInstance.destroy() } catch {}
      }
      el.remove()
    }
    for (const oldEl of staleChildren) destroyAndRemove(oldEl)
    // 无条件扫荡全部滞留 [data-mm-stale="1"] 与孤儿 <svg>，彻底杜绝僵尸画布锁死
    for (const stray of [...container.querySelectorAll(':scope > [data-mm-stale="1"], :scope > svg')]) {
      if (stray !== svg) destroyAndRemove(stray)
    }
  }

  // v1.0 + v1.0 + v1.0：在屏真实渲染尺寸双向自愈校验（早退前必清理僵尸画布）
  if (!opts._selfHealed && renderedContentRefs.length > 0) {
    let needsHeal = false
    for (const { node, div } of renderedContentRefs) {
      const sw = Math.ceil(div.scrollWidth || 0)
      const sh = Math.ceil(div.scrollHeight || 0)
      if (sw > node.w + 1 || sh > node.h + 1) {
        node.w = Math.max(node.w, sw + 6)
        node.h = Math.max(node.h, sh + 2)
        needsHeal = true
      } else if (/mm-image-row|mm-file-row/i.test(String(node.html || ''))) {
        const prevH = div.style.height
        div.style.height = 'auto'
        const naturalH = Math.ceil(Math.max(div.getBoundingClientRect().height || 0, div.scrollHeight || 0))
        div.style.height = prevH
        const targetH = Math.max(24, naturalH + 2)
        if (naturalH > 0 && targetH < node.h - 6) {
          node.h = targetH
          needsHeal = true
        }
      }
    }
    if (needsHeal) {
      renderCustomSvgDom(state, { ...opts, _skipMeasure: true, _selfHealed: true })
      cleanupStaleChildren()
      return
    }
  }

  if (opts.refit !== false) {
    fitCustomView(state, opts.immediate !== false)
  }

  cleanupStaleChildren()
}

function ensureResizeObserver(state) {
  if (state.resizeObserver || !state.container || typeof ResizeObserver === 'undefined') return
  let lastW = state.container.clientWidth || 0
  let lastH = state.container.clientHeight || 0
  const ro = new ResizeObserver(() => {
    const w = state.container.clientWidth || 0
    const h = state.container.clientHeight || 0
    if (w <= 0 || h <= 0) {
      lastW = 0
      lastH = 0
      return
    }
    const changed = Math.abs(w - lastW) >= 2 || Math.abs(h - lastH) >= 2
    lastW = w
    lastH = h
    if (changed) {
      fitCustomView(state, true)
    }
  })
  ro.observe(state.container)
  state.resizeObserver = ro
}

export function destroyCustomMindmap(container) {
  const st = container && customStates.get(container)
  if (!st) return
  if (st.resizeObserver) {
    try { st.resizeObserver.disconnect() } catch {}
    st.resizeObserver = null
  }
  customStates.delete(container)
}

export function resetCustomMindmap(container) {
  destroyCustomMindmap(container)
  if (container) container.innerHTML = ''
}

export function hasCustomMindmap(container) {
  return Boolean(container && customStates.has(container))
}

/**
 * 使用自定义多方向引擎渲染思维导图（balanced / org）
 */
export function renderCustomMindmap(
  container,
  date,
  records,
  filterSet,
  mode = 'compact',
  foldLevel = null,
  force = false,
  opts = null,
  layoutType = 'balanced',
  onStateChange = null
) {
  if (!container) return
  const expanded = mode === 'expanded'
  const visible = applyFilter(records, filterSet)

  if (!visible || visible.length === 0) {
    resetCustomMindmap(container)
    return
  }

  const md = expanded
    ? buildHistoryMarkdown(date, visible, { ...(opts || {}), effectiveLayout: layoutType })
    : buildMarkdown(date, visible)
  const normalizedMd = String(md || '').replace(
    /data-img="([^"]+)"([^>]*?) src="blob:[^"]*"/g,
    'data-img="$1"$2 src="appimg:///$1"'
  )

  const prev = customStates.get(container)
  const effectiveLevel =
    foldLevel != null
      ? foldLevel
      : prev && prev.foldLevel != null
        ? prev.foldLevel
        : expanded
          ? DEFAULT_FOLD_LEVEL
          : Infinity

  if (
    !force &&
    prev &&
    prev.md === normalizedMd &&
    prev.layoutType === layoutType &&
    prev.foldLevel === effectiveLevel &&
    prev.svg &&
    container.contains(prev.svg)
  ) {
    fitCustomView(prev, true)
    return
  }

  const { root: rawRoot } = transformer.transform(md)
  let root = toGenericTree(rawRoot, 0, '0', -1)
  if (!root) {
    resetCustomMindmap(container)
    return
  }

  // v1.0 + v1.0：balanced 与 org 共同防单侧偏枯/单竖条——
  // 当根下仅 1 个一级子节点且沿单子链下挂 >=2 个条目时，将该唯一分支提拔为中心根
  if (layoutType === 'balanced' || layoutType === 'org') {
    let cur = root
    while (cur && cur.children && cur.children.length === 1 && cur.children[0].children && cur.children[0].children.length >= 1) {
      if (cur.children[0].children.length >= 2) {
        cur = cur.children[0]
        break
      }
      cur = cur.children[0]
    }
    if (cur !== root && cur.children && cur.children.length >= 2) {
      const reindexBalancedRoot = (node, depth, pathId, inheritedColor) => {
        node.depth = depth
        node.id = pathId
        node.iconOnly = depth === 0 && !node.text && /<svg\b/i.test(node.html || '')
        node.colorIdx = depth === 0 ? -1 : inheritedColor
        const kids = node.children || []
        for (let i = 0; i < kids.length; i++) {
          const childColor = depth === 0 ? i % BRANCH_PALETTE.length : inheritedColor
          reindexBalancedRoot(kids[i], depth + 1, `${pathId}.${i}`, childColor)
        }
      }
      reindexBalancedRoot(cur, 0, '0', -1)
      root = cur
    }
  }

  // v1.0：历史自定义导图小树（总节点数 <= 25）初次进入或全部范围自动全展开；
  // 若用户是从已折叠的默认图就地切布局（force && 非全部模式），保持原层级一致
  const totalNodes = 1 + countAllDescendants(root)
  const isInitialOrNewData = !prev || prev.md !== normalizedMd
  const allowSmallAutoExpand = !force || Boolean(opts && opts.historyMode === 'all')
  let resolvedFoldLevel = effectiveLevel
  if (
    expanded &&
    totalNodes <= 25 &&
    isInitialOrNewData &&
    allowSmallAutoExpand &&
    (foldLevel == null || foldLevel === DEFAULT_FOLD_LEVEL)
  ) {
    resolvedFoldLevel = Infinity
  }

  applyGlobalFoldLevel(root, resolvedFoldLevel)

  const state = prev || {
    container,
    svg: null,
    gRoot: null,
    zoomBehavior: null,
    resizeObserver: null,
    balancedSideMap: new Map(),
    activeBranchId: '',
    userInteracted: false
  }
  if (!state.balancedSideMap) state.balancedSideMap = new Map()
  state.mode = mode
  state.expanded = expanded
  state.layoutType = layoutType
  state.md = normalizedMd
  state.root = root
  state.foldLevel = resolvedFoldLevel
  state.maxDepth = treeMaxDepth(root)
  state.onStateChange = typeof onStateChange === 'function' ? onStateChange : state.onStateChange || null
  if (state.activeBranchId && !findNodeById(root, state.activeBranchId)) {
    state.activeBranchId = ''
  }

  customStates.set(container, state)
  ensureCustomFoldCapture(container)
  ensureResizeObserver(state)
  renderCustomSvgDom(state, { refit: true, immediate: true })
}

export function refitCustomMindmap(container) {
  const st = container && customStates.get(container)
  if (!st) return false
  return fitCustomView(st, true)
}

export function getCustomMindmapLevelState(container) {
  const st = container && customStates.get(container)
  if (!st || !st.root) return null
  const maxDepth = Math.max(1, treeMaxDepth(st.root))
  const hasFolded = hasAnyFoldedCustomBranch(st.root)
  const curVis = subtreeVisibleDepth(st.root)
  const level = hasFolded ? Math.min(curVis, Math.max(1, maxDepth - 1)) : Infinity
  return { level, maxDepth, hasFolded }
}

export function setCustomMindmapLevel(container, level) {
  const st = container && customStates.get(container)
  if (!st || !st.root) return Promise.resolve()
  const maxDepth = Math.max(1, treeMaxDepth(st.root))
  const target = level === Infinity ? Infinity : Math.max(1, Math.min(Number(level) || 1, maxDepth))
  st.foldLevel = target
  applyGlobalFoldLevel(st.root, target)
  renderCustomSvgDom(st, { refit: true, immediate: true })
  return Promise.resolve()
}

export function getCustomActiveBranchState(container) {
  const st = container && customStates.get(container)
  if (!st || !st.root) return null
  const node = st.activeBranchId ? findNodeById(st.root, st.activeBranchId) : null
  if (!node) return { hasActive: false, label: '', depth: 0, maxDepth: 0 }
  return {
    hasActive: true,
    label: node.text,
    depth: subtreeVisibleDepth(node),
    maxDepth: subtreeMaxRelativeDepth(node)
  }
}

export function setCustomActiveBranchByLabel(container, label, variants = null) {
  const st = container && customStates.get(container)
  if (!st || !st.root || !label) return false
  const candidates = [label, ...(Array.isArray(variants) ? variants : [])]
  const hit = findNodeByLabel(st.root, candidates)
  if (!hit) return false
  st.activeBranchId = hit.id
  return true
}

export function expandCustomActiveBranch(container, dir) {
  const st = container && customStates.get(container)
  if (!st || !st.root) return { ok: false, reason: 'no-map' }
  const node = st.activeBranchId ? findNodeById(st.root, st.activeBranchId) : null
  if (node) {
    const maxD = subtreeMaxRelativeDepth(node)
    const cur = subtreeVisibleDepth(node)
    const next = Math.max(0, Math.min(cur + (dir > 0 ? 1 : -1), maxD))
    if (next === cur) {
      return { ok: false, reason: dir > 0 ? 'max' : 'min', depth: cur, maxDepth: maxD, label: node.text }
    }
    applySubtreeRelativeDepth(node, next, 0)
    renderCustomSvgDom(st, { refit: true, immediate: true })
    return { ok: true, depth: next, maxDepth: maxD, label: node.text, op: Promise.resolve() }
  }
  // 无显式活跃分支时平滑降级为全树逐级步进，确保「全部折叠 → +」直观可用
  const maxD = Math.max(1, treeMaxDepth(st.root))
  const cur = Math.max(1, subtreeVisibleDepth(st.root))
  const next = Math.max(1, Math.min(cur + (dir > 0 ? 1 : -1), maxD))
  if (next === cur) {
    return { ok: false, reason: dir > 0 ? 'max' : 'min', depth: cur, maxDepth: maxD, label: st.root.text }
  }
  st.foldLevel = next >= maxD ? Infinity : next
  applyGlobalFoldLevel(st.root, next)
  renderCustomSvgDom(st, { refit: true, immediate: true })
  return { ok: true, depth: next, maxDepth: maxD, label: st.root.text, op: Promise.resolve() }
}

export function handleCustomMindmapArrowFold(container, clientX, clientY, dir) {
  const st = container && customStates.get(container)
  if (!st || !st.root || !st.svg) return false
  const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(clientX, clientY) : null
  const nodeG = el && el.closest ? el.closest('g.mml-node[data-path]') : null
  if (!nodeG || !container.contains(nodeG)) return false
  const pathId = nodeG.getAttribute('data-path')
  const node = findNodeById(st.root, pathId)
  if (!node) return false

  const foldWrap = nodeG.querySelector('.mm-fold-wrap')
  if (foldWrap) {
    const isCollapsed = foldWrap.classList.contains('is-collapsed')
    if ((dir > 0 && isCollapsed) || (dir < 0 && !isCollapsed)) {
      node.html = applyFoldHtmlState(node.html, dir > 0)
      renderCustomSvgDom(st, { refit: false })
      return true
    }
  }
  if (node.children && node.children.length > 0) {
    const wantFold = dir < 0
    if (node.folded !== wantFold) {
      node.folded = wantFold
      st.activeBranchId = node.id
      renderCustomSvgDom(st, { refit: false })
      if (typeof st.onStateChange === 'function') st.onStateChange()
      return true
    }
  }
  return false
}
