// ============================================================================
// mindmap.js —— 思维导图渲染（界面进程）
// ----------------------------------------------------------------------------
// 使用 markmap 渲染树状思维导图：
//   markmap-lib 的 Transformer 把 Markdown 文本转成导图数据结构
//   markmap-view 的 Markmap 把数据画成可交互的 SVG（自带缩放/平移/折叠）
// 我们要做的只是：把当天的记录组装成 Markdown → 交给 markmap 渲染。
// ============================================================================

import { Transformer } from 'markmap-lib'
import { Markmap } from 'markmap-view'
// d3 是 markmap-view 的依赖（markmap-view 内部也从 d3 导入 zoomIdentity），
// 这里直接复用其 zoomIdentity 来构造自定义的「根节点靠左」缩放变换。
import { zoomIdentity, select } from 'd3'
// Lucide 线条图标（空状态占位与导图根节点用）
import { icon } from './icons.js'
import { t as tr, tCategory, tTag, isEnglish } from './i18n.js'
import { mergeBrokenLines } from '../../shared/textCleanup.js'
// 注：markmap-view 0.18+ 的节点样式由库自身自动注入，无需引入 CSS 文件

/** Markdown → 导图数据 的转换器（创建一次反复用） */
const transformer = new Transformer()

/** 每个容器一个独立的导图实例（主界面与历史回顾互不干扰） */
const instances = new WeakMap()

/** 每个容器的布局信息（是否 expanded 展开模式 + 根节点靠左比例） */
const layoutInfo = new WeakMap()

/** v76.39：#2 每个容器上次渲染的视图键（日期 / 周期标签）—— 用于判断「同视图刷新」并保持视野 */
const lastViewKey = new WeakMap()

/** v76.92.3：模块级渲染延时定时器句柄（切 0 条记录日期或重置时立即清理，防脱离文档的 SVG 触发 SVGLength 报错） */
let pendingViewTimer = null
const pendingViewTimers = new WeakMap()

/** 每个容器上次渲染的 Markdown（v41：同数据跳过重绘，根治切 Tab 闪烁） */
const lastRender = new WeakMap()

/**
 * v54 层级折叠控制（仅 expanded=历史知识树启用）：
 *  - foldLevels：会话内展开层级记忆（1=只到分类，2=到标签（默认），3=到文字记录…Infinity=全部）
 *  - currentRoots：每容器最近一次 transform 出的 root（层级控制直接改 payload.fold 后 setData）
 * 层级深度约定：根=0，分类=1，标签=2，文字记录=3，图片=4。
 */
/** v1.0: shared zero-purple 8-color natural branch palette */
const BRANCH_PALETTE = [
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#059669',
  '#e11d48',
  '#0284c7',
  '#65a30d',
  '#64748b'
]
const branchColorMaps = new WeakMap()

function resolveBranchColor(container, node) {
  const p = String((node && node.state && node.state.path) || '')
  const parts = p ? p.split('.') : []
  if (parts.length <= 1) return '#64748b'
  const frozenKey = parts.slice(0, 2).join('.')
  let cmap = branchColorMaps.get(container)
  if (!cmap) {
    cmap = new Map()
    branchColorMaps.set(container, cmap)
  }
  if (!cmap.has(frozenKey)) {
    cmap.set(frozenKey, BRANCH_PALETTE[cmap.size % BRANCH_PALETTE.length])
  }
  return cmap.get(frozenKey)
}

function countAllDescendants(node) {
  if (!node || !Array.isArray(node.children) || node.children.length === 0) return 0
  let total = node.children.length
  for (const ch of node.children) total += countAllDescendants(ch)
  return total
}

const foldLevels = new WeakMap()
const currentRoots = new WeakMap()
/** 默认展开层级（1=只到分类，2=到标签，3=到文字记录…）；v55 起导出，供标签胶囊联动复位 */
export const DEFAULT_FOLD_LEVEL = 2

/**
 * v76.7：导图动效时长（毫秒）—— 200~250 是「看得出枝叶舒展、又不需要等」的甜区。
 * 为什么不是 markmap 默认的 500ms：一次「全部展开」会让**上百个节点同时转场**，
 * d3 的转场共用一个定时器，同一帧要插值上千个 transform 属性 —— 500ms 意味着
 * 这个负担要持续约 30 帧，掉帧肉眼可见。压到 220ms 后有效动画窗口缩短一半以上，
 * 观感反而更"灵动"（参考值：v76.6 线上是 200，本轮显式收敛到 220 并加了守卫）。
 * ⚠️ 该值必须留在 200~250 —— `scripts/verify/verify-ui-polish-v767.cjs` 的 A14
 *    会把它从**产物字节**里抠出来断言（源码改了不构建也算数）。
 */
const MM_ANIM_MS = 220

/**
 * v76.68 靶点3：面向核显（iGPU）的**自适应**动效时长。
 *   节点少（<= 15）：保持 MM_ANIM_MS —— 顺滑缓动，肉眼几乎零成本。
 *   节点多（> 15） ：压到 MM_ANIM_FAST_MS（150~180 区间）—— 上百个节点同时转场时，
 *     d3 每帧都要对全部 SVG 节点做插值 + 重排，核显/共享显存下瞬间吃满 CPU；
 *     缩短有效转场帧数是最直接的减压手段（观感上"快而不卡"优于"慢且掉帧"）。
 * ⛔ `Markmap.create` 里的 `duration: MM_ANIM_MS` **必须保持不动** ——
 *    scripts/verify/verify-ui-polish-v767.cjs 的 A14 会从**产物字节**里抠这个字面量
 *    断言它落在 200~250ms。自适应只走 `markmap.options.duration`（markmap 每次转场现读）。
 */
const MM_ANIM_FAST_MS = 160
/** v76.68 靶点3：批量阈值——可见节点数超过它就走快速时长 */
const MM_BULK_NODE_THRESHOLD = 15

/** v76.68 靶点3：当前"可见（未被 fold 掉）"的节点数 —— 近似本次转场真正参与插值的规模 */
function visibleNodeCount(node) {
  if (!node) return 0
  let n = 1
  if (!(node.payload && node.payload.fold)) {
    for (const ch of node.children || []) n += visibleNodeCount(ch)
  }
  return n
}

/**
 * v76.68 靶点3：按本次规模挑动效时长并写回实例，返回选中的毫秒数（供后续等待用同一值）。
 * markmap 每次 `transition()` 都现读 `options.duration`，所以改这里即可生效。
 */
function applyAnimMs(markmap, root) {
  const ms = visibleNodeCount(root) > MM_BULK_NODE_THRESHOLD ? MM_ANIM_FAST_MS : MM_ANIM_MS
  if (markmap && markmap.options && markmap.options.duration !== ms) markmap.options.duration = ms
  return ms
}

/**
 * v76.7：每个容器上"正在进行"的层级切换（并发重入守卫）。
 * 「全部展开 / ＋ / －」连点会叠出两批同时跑的全量转场，帧预算直接翻倍 ——
 * 用户观感就是"越点越卡"。有在跑的就直接并入那一次，不再新开一波。
 */
const levelOps = new WeakMap()

/**
 * v76.65 靶点3：「当前活跃分支」——最近一次点击折叠圆圈的那个节点 path。
 *   ＋ / － 此后**只作用于它**，绝不触碰其它分支，根除 v54 时代"全树层级步进器"
 *   把用户已经定位好的分支连带收起重置的问题。
 *   v76.67 靶点2：**只保留数据层记录，不再往节点挂任何 DOM 高亮**（.mm-active 已物理移除）。
 */
const activeBranches = new WeakMap()

/** v76.68 靶点2：画布平移手势状态（key = 容器）—— 用于 4px 阈值判定"平移 vs 划词" */
const panState = new WeakMap()
const panEndHandlers = new WeakMap()
const panEndCleanups = new WeakMap()
/** v76.68 靶点2：位移阈值（px）—— 超过即判定为"平移画布"，清掉任何文字选区 */
const PAN_SLOP = 4

/**
 * v76.70 靶点1：「划选沙盒」—— 本次划词手势所锁定的 foreignObject。
 *   pointerdown 落在正文时锁定，pointerup/pointercancel 时释放（只覆盖"拖动划词"这一段）。
 */
let activeSelSandbox = null

/** v76.70 靶点2：整树全貌自适应的缩放钳制区间（文字既不被缩到看不清，也不被放大到虚化） */
const FIT_SCALE_MIN = 0.75
const FIT_SCALE_MAX = 1.05
/** v1.0：智能抓重点居中安全下限缩放（避免 0.75 死下限把宽节点顶出右边框） */
const SAFE_MIN_SCALE = 0.38
/** v76.70 靶点2：可见节点数 <= 该阈值 → 走"整树全貌居中"，而不是普通的 fitExpanded */
const MM_FULLFIT_MAX_NODES = 25

/** v1.0：静态直出辅助 —— 临时把 markmap.options.duration 置 0 执行，完成后恢复原值 */
function withStaticDuration(markmap, fn) {
  if (!markmap || !markmap.options) return fn()
  const prev = markmap.options.duration || MM_ANIM_MS
  markmap.options.duration = 0
  let res
  try {
    res = fn()
  } catch (err) {
    if (markmap.options) markmap.options.duration = prev
    throw err
  }
  if (res && typeof res.finally === 'function') {
    return res.finally(() => {
      if (markmap.options) markmap.options.duration = prev
    })
  }
  if (markmap.options) markmap.options.duration = prev
  return res
}

/**
 * v76.70 靶点1：取容器内**首/末**文本节点的边界位置（用于把选区夹回沙盒）。
 * 找不到文本节点（纯图片节点）→ 返回 null，调用方保持浏览器原样。
 */
function textBoundsOf(el) {
  if (!el || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return null
  try {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const first = walker.nextNode()
    if (!first) return null
    let last = first
    let n = walker.nextNode()
    while (n) { last = n; n = walker.nextNode() }
    const lenOf = (t) => String(t.nodeValue == null ? '' : t.nodeValue).length
    return { first: { node: first, offset: 0 }, last: { node: last, offset: lenOf(last) } }
  } catch {
    return null
  }
}

/**
 * v76.70 靶点1：划选「单节点沙盒」—— 把逃出容器的选区强行收缩回去。
 *
 * 病根：节点正文是 <foreignObject> 里的**真实文本**，浏览器原生 Selection 会自由向外蔓延，
 *   一次拖动就能把相邻兄弟节点的文字、承托线、缩略图整片拉成蓝底（实测图1）。
 *   v76.47 的 `.mm-sel-lock` 本来就是这个思路，但代码里**写死了 `#mindmap-container`**，
 *   历史回顾页（图1 所在页）从未被锁 → 本轮把它推广到两个容器（见 ensureNodeInteraction ③），
 *   再补这道 Range 层的兜底。
 *
 * 策略：**只有当某一端逃出沙盒时才动手**，且只把逃出的那一端夹回沙盒边界，
 *   绝不重排整个选区 —— 正常的"单节点内划词"完全不受影响。
 * ⚠️ Range 端点非法会抛异常 → 全程 try/catch，失败就保持浏览器原样（不折腾好过折腾坏）。
 */
function clampSelectionTo(sandbox) {
  if (!sandbox) return
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return
  let r = null
  try { r = sel.getRangeAt(0) } catch { return }
  if (!r) return
  let startIn = false
  let endIn = false
  try {
    startIn = sandbox.contains(r.startContainer)
    endIn = sandbox.contains(r.endContainer)
  } catch { return }
  if (startIn && endIn) return // 都在沙盒内 → 不动
  const b = textBoundsOf(sandbox)
  if (!b) return
  try {
    const next = document.createRange()
    if (startIn && !endIn) {
      next.setStart(r.startContainer, r.startOffset)
      next.setEnd(b.last.node, b.last.offset)
    } else if (!startIn && endIn) {
      next.setStart(b.first.node, b.first.offset)
      next.setEnd(r.endContainer, r.endOffset)
    } else {
      next.setStart(b.first.node, b.first.offset)
      next.setEnd(b.last.node, b.last.offset)
    }
    sel.removeAllRanges()
    sel.addRange(next)
  } catch {
    /* 端点非法 → 保持浏览器原样 */
  }
}

/**
 * v76.69：命中的是不是"可划选的正文"（**事件源白名单**）。
 * 口径按实施规范：foreignObject / .mm-text / p / pre / code / span。
 *   —— `.mm-text` 自身就是 span，但 markmap 渲染 markdown 时还会产出 p / pre / code / span，
 *      所以整条选择器都保留：**宁可多放行正文，也绝不漏判**（漏判 = 正文划不动，就是本轮要修的 bug）。
 */
const TEXT_HIT_SELECTOR = 'foreignObject, .mm-text, p, pre, code, span'
function isTextHit(el) {
  if (!el || typeof el.closest !== 'function') return false
  try {
    return !!el.closest(TEXT_HIT_SELECTOR)
  } catch {
    return false
  }
}

/** v1.0：导图容器内「已展开全文」的节点 foldKey 集合（切视图时自动清空） */
const expandedFoldKeys = new WeakMap()

function applyNodeFoldHtml(html, expanded) {
  let out = String(html || '')
  if (expanded) {
    out = out.replace(/mm-fold-wrap is-collapsed\b/, 'mm-fold-wrap')
    out = out.replace(/aria-expanded="false"/, 'aria-expanded="true"')
    out = out.replace(/>(?:展开全文 ▾|Expand ▾)<\/button>/, '>' + escapeHtml(tr('mindmap.collapseText')) + '</button>')
  } else {
    out = out.replace(/\bmm-fold-wrap(?! is-collapsed)\b/, 'mm-fold-wrap is-collapsed')
    out = out.replace(/aria-expanded="true"/, 'aria-expanded="false"')
    out = out.replace(/>(?:收起 ▴|Collapse ▴)<\/button>/, '>' + escapeHtml(tr('mindmap.expandText')) + '</button>')
  }
  return out
}

function syncRootFoldStates(root, expandedSet) {
  if (!root || !expandedSet || expandedSet.size === 0) return
  const walk = (node) => {
    if (!node) return
    const c = String(node.content || '')
    if (c.includes('mm-fold-wrap')) {
      const m = c.match(/data-fold-key="([^"]+)"/)
      if (m && expandedSet.has(m[1])) {
        node.content = applyNodeFoldHtml(c, true)
      }
    }
    for (const ch of node.children || []) walk(ch)
  }
  walk(root)
}

function toggleMindmapNodeFold(container, wrapEl) {
  if (!container || !wrapEl) return
  const key = wrapEl.getAttribute('data-fold-key') || ''
  let set = expandedFoldKeys.get(container)
  if (!set) {
    set = new Set()
    expandedFoldKeys.set(container, set)
  }
  const nowCollapsed = wrapEl.classList.toggle('is-collapsed')
  if (key) {
    if (nowCollapsed) set.delete(key)
    else set.add(key)
  }
  const btn = wrapEl.querySelector('.mm-fold-btn')
  if (btn) {
    btn.textContent = nowCollapsed ? tr('mindmap.expandText') : tr('mindmap.collapseText')
    btn.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true')
  }
  const markmap = instances.get(container)
  const root = (markmap && markmap.state && markmap.state.data) || currentRoots.get(container)
  if (root && key) {
    const marker = `data-fold-key="${escapeHtml(key)}"`
    const walk = (node) => {
      if (!node) return false
      if (typeof node.content === 'string' && node.content.includes(marker)) {
        node.content = applyNodeFoldHtml(node.content, !nowCollapsed)
        return true
      }
      for (const ch of node.children || []) {
        if (walk(ch)) return true
      }
      return false
    }
    walk(root)
  }
  userInteracted.add(container)
  if (markmap && typeof markmap.renderData === 'function') {
    withStaticDuration(markmap, () => markmap.renderData())
      .then(() => {
        scheduleLaneSync(container)
        scheduleDoubleRafFit(container, () => {
          syncNodeHitLanes(container)
          fitSmartFocus(container, { durationMs: 0 })
        })
      })
      .catch(() => {})
  }
}

/** 每个容器的 resize 清理函数（断开 ResizeObserver） */
const resizeCleanups = new WeakMap()
const userInteracted = new WeakSet()
const pendingFitOnShow = new WeakSet()
const pendingRafMap = new WeakMap()
const pendingCenterTimerMap = new WeakMap()
const pendingResizeTimerMap = new WeakMap()
const pendingPostResizeTimerMap = new WeakMap()
const lastPanGesture = new WeakMap()
const centerGenMap = new WeakMap()
const settledCenterGenMap = new WeakMap()
const lastDataAnimEndMap = new WeakMap()

/** v1.0：检测节点树是否存在被隐藏态 _relayout() 清零的退化几何尺寸 */
function hasDegenerateRects(svgEl, markmap) {
  if (!svgEl || !markmap) return false
  const nodes = svgEl.querySelectorAll('g.markmap-node[data-path]')
  if (!nodes.length) return false
  for (const g of nodes) {
    const fo = g.querySelector('foreignObject')
    if (!fo) continue
    const hasContent = Boolean(String(fo.textContent || '').trim() || fo.querySelector('img, svg'))
    if (!hasContent) continue
    const stRect = g.__data__ && g.__data__.state && g.__data__.state.rect
    if (!stRect || !isFinite(stRect.width) || stRect.width <= 0 || !isFinite(stRect.height) || stRect.height <= 0) {
      return true
    }
  }
  return false
}

function cancelPendingCenter(container) {
  if (!container) return
  const tid = pendingCenterTimerMap.get(container)
  if (tid) clearTimeout(tid)
  pendingCenterTimerMap.delete(container)
  const rtid = pendingResizeTimerMap.get(container)
  if (rtid) clearTimeout(rtid)
  pendingResizeTimerMap.delete(container)
  const ptid = pendingPostResizeTimerMap.get(container)
  if (ptid) clearTimeout(ptid)
  pendingPostResizeTimerMap.delete(container)
  const rafId = pendingRafMap.get(container)
  if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
  pendingRafMap.delete(container)
  centerGenMap.set(container, (centerGenMap.get(container) || 0) + 1)
}

function scheduleDoubleRafFit(container, fn) {
  if (!container || typeof fn !== 'function') return
  const prevId = pendingRafMap.get(container)
  if (prevId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(prevId)
  if (typeof requestAnimationFrame !== 'function') {
    setTimeout(fn, 0)
    return
  }
  const id1 = requestAnimationFrame(() => {
    const id2 = requestAnimationFrame(() => {
      pendingRafMap.delete(container)
      fn()
    })
    pendingRafMap.set(container, id2)
  })
  pendingRafMap.set(container, id1)
}

/**
 * 布局预设：今日复盘（compact，适配侧边栏小宽度）vs 历史回顾（expanded，适配全屏宽屏）。
 * 两个页面解耦，各自独立调参，互不影响。
 */
const PRESETS = {
  compact: {
    spacingHorizontal: 90, // 层级横向间距：紧凑（侧边栏空间有限）
    spacingVertical: 10,   // 同级纵向间距：v1.0 微调至 10，配合 8px 精准热区彻底隔离上下节点正文防串行误触
    maxInitialScale: FIT_SCALE_MAX
  },
  expanded: {
    spacingHorizontal: 150, // 层级横向间距：横向舒展、层级分明（v51 微收，给文本留足可读宽度）
    spacingVertical: 6,     // 同级纵向间距：18 → 6（v51 对标 XMind 紧凑排布——叶子多时纵向跨度
                            // 决定 fit 缩放，间距收紧后整图横向饱满、不再缩成细长竖条）
    nodeMinHeight: 16,      // 节点最小高度：22 → 16，行距收紧但不贴死
    fitRatio: 0.9,          // 缩放填充比：留一点呼吸边距，不顶满到边缘
    marginRatio: 0.04,      // v55：横向缩放最多铺到 (1 - 2×4%)，左右各留 4% 呼吸边距
    centerBias: 0.5,        // v1.0：整体对称居中聚焦（0.5=正中，避免树偏到右下角外侧）
    maxInitialScale: FIT_SCALE_MAX
  }
}

/**
 * v76.54：**取消导图节点的自动折行** —— 不再给 markmap 传 maxWidth。
 *
 * 【为什么要改】markmap 的 maxWidth 会注入 CSS 变量 --markmap-max-width:Npx，
 *   而它内建样式 `.markmap-foreign > div { width: var(--markmap-max-width) }` 是**固定宽度**，
 *   于是超过 N 像素的长文本会被浏览器强制折行 —— 公式、代码、关键词会被拦腰切断。
 *
 * 【改后行为】选项缺省时 markmap 自己执行
 *   `svg.style("--markmap-max-width", o ? `${o}px` : null)`，即把变量设为 null
 *   → 回落到它内建 CSS 的 9999px；同时 style.css 里有
 *   `svg.markmap .markmap-foreign > div { width: max-content }`
 *   让节点宽度**随内容自适应撑开**。
 *   最终：节点只在**原始记录里的真实回车（\n）**处换行；
 *         未回车的单行文本永远保持一行，绝不折断公式或关键词。
 *
 * ⛔ 不要重新引入 maxWidth —— 一旦传入，立刻恢复"按固定像素拦腰折行"的旧行为。
 */

/**
 * 「内容居中偏右」的自动填充视口（用于历史回顾 expanded 模式）。
 *
 * 早期版本把根节点（内容左边缘）锚定在视口左侧 13%，但缩放常被纵向高度限制
 * （树高、行距决定），此时内容实际宽度远小于视口宽度，右侧就留下大片空白、
 * 整棵树缩在左边——这就是「重心严重偏左」的根因。
 *
 * v55 改为「留白分配」模型：
 *   ① 缩放 = min(按可用宽度铺满, 按高度×fitRatio, maxInitialScale)——宽树铺满、高树保比例；
 *   ② 水平方向把「视口宽 − 内容实际宽」的剩余留白按 centerBias 分配：
 *      0.5 = 严格居中，0.68 = 明显偏右（视觉重心落位）；宽树剩余留白≈0，自然仍是从左铺满。
 * 于是窄树整体右移到画面中部偏右、不再贴左留白，宽树也不受影响。
 *
 * @param {Markmap} markmap
 * @param {{marginRatio?:number, centerBias?:number}} [preset] 布局预设（取自 PRESETS.expanded）
 */
/** v1.0：记录每个 SVG 正在收敛或已到达的目标 zoom 变换，防止多重定时器打断平滑动画 */
const lastZoomTargets = new WeakMap()
const MM_FIT_TRANSITION_MS = 320

/**
 * 统一思维导图居中聚焦过渡：
 *   · durationMs > 0 走独立 320ms easeCubicOut（不修改受 A14 锁定的 MM_ANIM_MS=220）；
 *   · 同目标去重（<0.5px 且 <0.002）避免 setData/rAF/refit 多路定时器打断正在进行的镜头移动；
 *   · durationMs <= 0 仅用于首次隐身渲染瞬间归位，随后淡入展示。
 */
function animateZoomTo(markmap, svgEl, next, durationMs = MM_FIT_TRANSITION_MS) {
  if (!markmap || !svgEl || !next) return false
  const cur = svgEl.__zoom
  const last = lastZoomTargets.get(svgEl)
  const nearCur = cur && Math.abs((cur.x || 0) - next.x) < 0.5 && Math.abs((cur.y || 0) - next.y) < 0.5 && Math.abs((cur.k || 1) - next.k) < 0.002
  if (nearCur) return true
  const nearInFlight = last && (Date.now() - last.ts) < (Math.max(durationMs, 0) + 40) && Math.abs(last.x - next.x) < 0.5 && Math.abs(last.y - next.y) < 0.5 && Math.abs(last.k - next.k) < 0.002
  if (nearInFlight && durationMs > 0) return true
  lastZoomTargets.set(svgEl, { x: next.x, y: next.y, k: next.k, ts: Date.now() })
  try {
    if (durationMs > 0 && svgEl.style.opacity !== '0') {
      select(svgEl)
        .interrupt()
        .transition()
        .duration(durationMs)
        .ease(easeCubicOut)
        .call(markmap.zoom.transform, next)
    } else {
      markmap.zoom.transform(select(svgEl), zoomIdentity.translate(next.x, next.y).scale(next.k))
    }
    return true
  } catch {
    try {
      markmap.zoom.transform(select(svgEl), zoomIdentity.translate(next.x, next.y).scale(next.k))
      return true
    } catch { return false }
  }
}

function fitExpanded(markmap, preset = PRESETS.expanded, opts = {}) {
  const svgEl = markmap && markmap.svg && markmap.svg.node ? markmap.svg.node() : null
  if (!svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    return false
  }
  const svgNode = svgEl
  const { width: vw, height: vh } = svgNode.getBoundingClientRect()
  if (!vw || !vh) return false // 容器隐藏时尺寸为 0，跳过
  const r = markmap.state.rect
  const cw = Math.max(1, r.x2 - r.x1)
  const ch = Math.max(1, r.y2 - r.y1)
  const fitRatio = markmap.options.fitRatio
  const marginRatio = preset.marginRatio ?? 0.04
  const centerBias = preset.centerBias ?? 0.5
  const scale = Math.min(
    (vw * (1 - marginRatio * 2)) / cw,
    (vh / ch) * fitRatio,
    markmap.options.maxInitialScale
  )
  // 水平：剩余留白按 centerBias 分配（>0.5 → 整体向右平移）
  const freeW = Math.max(0, vw - cw * scale)
  const tx = freeW * centerBias - r.x1 * scale
  const ty = (vh - ch * scale) / 2 - r.y1 * scale
  // 用与 markmap.fit() 一致的 transition 方式应用，保证平滑且内部 zoom 状态同步。
  // v76.7：缓动显式改成「三次方缓出」（起步就动、收尾柔）——
  //   d3 默认的 easeCubic 是 in-out，前 30% 几乎没位移；在 220ms 这种短时长下
  //   会显得"点了半天不动、最后一下怼过去"。缓出曲线让位移一开始就最大、
  //   末段平滑收敛，观感是"镜头迅捷跟上然后稳稳停住"。
  //   公式与 d3-ease 的 easeCubicOut 完全一致，所以不额外引依赖（d3 只是 markmap 的传递依赖）。
  const durationMs = typeof opts.durationMs === 'number' ? opts.durationMs : MM_FIT_TRANSITION_MS
  return animateZoomTo(markmap, svgEl, zoomIdentity.translate(tx, ty).scale(scale), durationMs)
}

/** d3-ease 的 easeCubicOut：1-(1-t)^3（自带实现，避免为一行公式引 d3 依赖） */
function easeCubicOut(t) {
  return 1 - Math.pow(1 - t, 3)
}

/** v1.0：标记布局 1 根节点类型（纯图标 .mm-root-icon vs 无图标缩小型分类文字 .mm-root-text） */
function tagMarkmapRootType(svgEl) {
  if (!svgEl) return
  const rootG = svgEl.querySelector('g.markmap-node[data-depth="0"], g.markmap-node[data-path="1"]')
  if (!rootG) return
  const fo = rootG.querySelector('foreignObject')
  const hasSvgIcon = Boolean(fo && fo.querySelector('svg.lucide'))
  const txt = String((fo && fo.textContent) || '').trim()
  const isIcon = hasSvgIcon && !txt
  rootG.classList.toggle('mm-root-icon', isIcon)
  rootG.classList.toggle('mm-root-text', !isIcon)
}

/**
 * v1.0：方案 P1 导图 3× 离屏高清缩略图 blob: URL 预解码 LRU 缓存（上限 120 张 ≈ 27MB，0 改主进程）
 * - .svg 保持原 appimg:/// 路径以确保矢量渲染与 [src$='.svg'] 规则 100% 生效
 * - 光栅图通过离屏 276×204（3× 92×68）canvas 等比居中裁切导出 blob: URL 并 decode() 后入 LRU
 */
const MM_THUMB_LRU_MAX = 120
const MM_THUMB_W = 276
const MM_THUMB_H = 204
const MM_THUMB_CONCURRENCY = 2
const mmThumbCache = new Map()
const mmThumbInFlight = new Map()
const mmThumbQueue = []
let mmThumbActive = 0

function normalizeMindmapRenderKey(md) {
  return String(md || '').replace(
    /data-img="([^"]+)"([^>]*?) src="blob:[^"]*"/g,
    'data-img="$1"$2 src="appimg:///$1"'
  )
}

function isRasterThumbCandidate(filename) {
  const fn = String(filename || '').trim()
  if (!fn || /\.svg$/i.test(fn)) return false
  return true
}

function touchThumbLru(filename, entry) {
  mmThumbCache.delete(filename)
  mmThumbCache.set(filename, entry)
  while (mmThumbCache.size > MM_THUMB_LRU_MAX) {
    const oldestKey = mmThumbCache.keys().next().value
    const oldest = mmThumbCache.get(oldestKey)
    mmThumbCache.delete(oldestKey)
    if (oldest) {
      try { if (oldest.img) oldest.img.src = '' } catch {}
      try { if (oldest.url && oldest.url.startsWith('blob:')) URL.revokeObjectURL(oldest.url) } catch {}
    }
  }
}

function buildOneMindmapThumb(filename) {
  if (!isRasterThumbCandidate(filename)) return Promise.resolve('')
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve('')
  }
  const existing = mmThumbCache.get(filename)
  if (existing && existing.url) {
    touchThumbLru(filename, existing)
    return Promise.resolve(existing.url)
  }
  if (mmThumbInFlight.has(filename)) return mmThumbInFlight.get(filename)

  const task = (async () => {
    let sourceUrl = ''
    try {
      if (typeof window !== 'undefined' && window.api && typeof window.api.readImageDataUrl === 'function') {
        const res = await window.api.readImageDataUrl(filename)
        if (res && res.ok && res.data && res.data.dataUrl) sourceUrl = res.data.dataUrl
      }
    } catch {
      sourceUrl = ''
    }
    if (!sourceUrl) sourceUrl = `appimg:///${filename}`

    return await new Promise((resolve) => {
      const srcImg = new Image()
      srcImg.decoding = 'async'
      const cleanupSrc = () => {
        srcImg.onload = null
        srcImg.onerror = null
        try { srcImg.src = '' } catch {}
      }
      srcImg.onerror = () => {
        cleanupSrc()
        resolve('')
      }
      srcImg.onload = () => {
        try {
          const nw = srcImg.naturalWidth || srcImg.width || 0
          const nh = srcImg.naturalHeight || srcImg.height || 0
          if (nw <= 0 || nh <= 0) {
            cleanupSrc()
            resolve('')
            return
          }
          const cv = document.createElement('canvas')
          cv.width = MM_THUMB_W
          cv.height = MM_THUMB_H
          const ctx = cv.getContext('2d')
          if (!ctx) {
            cleanupSrc()
            resolve('')
            return
          }
          // 等比 object-fit: cover 居中裁切绘制 3× 高清缩略图
          const srcRatio = nw / nh
          const dstRatio = MM_THUMB_W / MM_THUMB_H
          let sx = 0
          let sy = 0
          let sw = nw
          let sh = nh
          if (srcRatio > dstRatio) {
            sw = nh * dstRatio
            sx = (nw - sw) / 2
          } else if (srcRatio < dstRatio) {
            sh = nw / dstRatio
            sy = (nh - sh) / 2
          }
          ctx.imageSmoothingEnabled = true
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(srcImg, sx, sy, sw, sh, 0, 0, MM_THUMB_W, MM_THUMB_H)
          cleanupSrc()

          const finishBlob = (blob) => {
            if (!blob) {
              resolve('')
              return
            }
            const blobUrl = URL.createObjectURL(blob)
            const thumbImg = new Image()
            thumbImg.width = 92
            thumbImg.height = 68
            thumbImg.src = blobUrl
            const commit = () => {
              touchThumbLru(filename, { url: blobUrl, img: thumbImg })
              resolve(blobUrl)
            }
            if (typeof thumbImg.decode === 'function') {
              thumbImg.decode().then(commit, commit)
            } else {
              commit()
            }
          }
          cv.toBlob(
            (b) => {
              if (b) finishBlob(b)
              else cv.toBlob((pngB) => finishBlob(pngB), 'image/png')
            },
            'image/webp',
            0.88
          )
        } catch {
          cleanupSrc()
          resolve('')
        }
      }
      srcImg.src = sourceUrl
    })
  })().finally(() => {
    mmThumbInFlight.delete(filename)
  })

  mmThumbInFlight.set(filename, task)
  return task
}

function drainMindmapThumbQueue() {
  while (mmThumbActive < MM_THUMB_CONCURRENCY && mmThumbQueue.length > 0) {
    const fn = mmThumbQueue.shift()
    if (!fn || mmThumbCache.has(fn) || mmThumbInFlight.has(fn)) continue
    mmThumbActive++
    buildOneMindmapThumb(fn).finally(() => {
      mmThumbActive--
      drainMindmapThumbQueue()
    })
  }
}

export function prewarmMindmapThumbs(filenames) {
  if (!Array.isArray(filenames) || filenames.length === 0) return
  for (const raw of filenames) {
    const fn = String(raw || '').trim()
    if (!isRasterThumbCandidate(fn)) continue
    if (mmThumbCache.has(fn) || mmThumbInFlight.has(fn)) continue
    if (!mmThumbQueue.includes(fn)) mmThumbQueue.push(fn)
  }
  drainMindmapThumbQueue()
}

export function getMindmapThumbUrl(filename) {
  const fn = String(filename || '').trim()
  if (!fn) return ''
  if (!isRasterThumbCandidate(fn)) return `appimg:///${fn}`
  const hit = mmThumbCache.get(fn)
  if (hit && hit.url) {
    touchThumbLru(fn, hit)
    return hit.url
  }
  prewarmMindmapThumbs([fn])
  return `appimg:///${fn}`
}

export function getMindmapThumbCacheStats() {
  return { size: mmThumbCache.size, max: MM_THUMB_LRU_MAX, queued: mmThumbQueue.length, inFlight: mmThumbInFlight.size }
}

/**
 * v1.0：三布局统一「内容视觉重心居中」算法（布局 1 Markmap 实现，零触碰 fitSmartFocus/fitFullTree 逐字锁）
 * - 以内容节点（depth >= 1）次线性面积加权质心 + 内容外接盒中点合成视觉焦点对齐画布正中
 * - 以全树外接盒 B_all 联合缩放并做四周安全钳制（根节点左缘 padL >= 20px / 宽画布 28px 永不裁切）
 */
function fitVisualCentroid(container, opts = {}) {
  const markmap = container && instances.get(container)
  const svgEl =
    (opts && opts.svgEl) ||
    (markmap && markmap.svg && typeof markmap.svg.node === 'function' ? markmap.svg.node() : null) ||
    (container && container.querySelector('svg:not([data-mm-stale="1"])'))
  if (!svgEl || !markmap) return false
  if (!svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    return false
  }
  const svgRect = svgEl.getBoundingClientRect()
  const vw = svgEl.clientWidth || svgRect.width
  const vh = svgEl.clientHeight || svgRect.height
  if (!vw || !vh) return false

  const zoom = svgEl.__zoom
  const curK = (zoom && zoom.k) || 1
  const curX = (zoom && zoom.x) || 0
  const curY = (zoom && zoom.y) || 0

  const nodes = [...svgEl.querySelectorAll('g.markmap-node[data-path]')]
  if (!nodes.length) return false

  let minDepth = Infinity
  const items = []
  for (const g of nodes) {
    const dAttr = g.getAttribute('data-depth')
    const stateDepth = g.__data__ && g.__data__.state && typeof g.__data__.state.depth === 'number'
      ? g.__data__.state.depth
      : null
    const depth = stateDepth != null ? stateDepth : (dAttr != null && dAttr !== '' ? Number(dAttr) : 1)
    if (depth < minDepth) minDepth = depth

    const fo = g.querySelector('foreignObject')
    const stRect = g.__data__ && g.__data__.state && g.__data__.state.rect
    let ux1, uy1, ux2, uy2
    if (stRect && isFinite(stRect.x) && isFinite(stRect.y) && stRect.width > 0 && stRect.height > 0) {
      ux1 = stRect.x
      uy1 = stRect.y
      ux2 = stRect.x + stRect.width
      uy2 = stRect.y + stRect.height
    } else {
      const box = fo || g
      const r = box.getBoundingClientRect()
      if (!r || (!r.width && !r.height)) continue
      ux1 = (r.left - svgRect.left - curX) / curK
      uy1 = (r.top - svgRect.top - curY) / curK
      ux2 = (r.right - svgRect.left - curX) / curK
      uy2 = (r.bottom - svgRect.top - curY) / curK
    }
    if (!isFinite(ux1) || !isFinite(uy1) || !isFinite(ux2) || !isFinite(uy2) || ux2 <= ux1 || uy2 <= uy1) continue
    items.push({ depth, ux1, uy1, ux2, uy2 })
  }
  if (!items.length) return false

  const bAll = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity }
  const bContent = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity }
  const contentItems = []
  for (const it of items) {
    // 布局 1 根微胶囊存在 12~15px 下移偏移，垂直外接盒纳入该视觉下缘防底边裁切
    const extraBottom = it.depth === minDepth ? 15 : 0
    if (it.ux1 < bAll.x1) bAll.x1 = it.ux1
    if (it.uy1 < bAll.y1) bAll.y1 = it.uy1
    if (it.ux2 > bAll.x2) bAll.x2 = it.ux2
    if (it.uy2 + extraBottom > bAll.y2) bAll.y2 = it.uy2 + extraBottom
    if (it.depth > minDepth) {
      contentItems.push(it)
      if (it.ux1 < bContent.x1) bContent.x1 = it.ux1
      if (it.uy1 < bContent.y1) bContent.y1 = it.uy1
      if (it.ux2 > bContent.x2) bContent.x2 = it.ux2
      if (it.uy2 > bContent.y2) bContent.y2 = it.uy2
    }
  }
  const activeItems = contentItems.length > 0 ? contentItems : items
  const focusBox = contentItems.length > 0 ? bContent : bAll

  const info = layoutInfo.get(container)
  const isWide = Boolean((info && info.expanded) || vw >= 1000)
  const padL = isWide ? 28 : 20
  const padR = isWide ? 32 : 22
  const padT = isWide ? 32 : 22
  const padB = isWide ? 32 : 22
  const availW = Math.max(60, vw - padL - padR)
  const availH = Math.max(60, vh - padT - padB)

  const allW = Math.max(1, bAll.x2 - bAll.x1)
  const allH = Math.max(1, bAll.y2 - bAll.y1)
  const rawK = Math.min(availW / allW, availH / allH)
  let k = Math.max(SAFE_MIN_SCALE, Math.min(rawK, FIT_SCALE_MAX))
  if (k * allW > availW) {
    k = Math.max(0.24, Math.min(k, availW / allW))
  }

  let sumW = 0
  let sumX = 0
  let sumY = 0
  for (const it of activeItems) {
    const nw = Math.max(1, it.ux2 - it.ux1)
    const nh = Math.max(1, it.uy2 - it.uy1)
    const tierBoost = it.depth >= minDepth + 2 ? 1.2 : 1.0
    const weight = Math.sqrt(nw * nh) * tierBoost
    sumW += weight
    sumX += weight * ((it.ux1 + it.ux2) / 2)
    sumY += weight * ((it.uy1 + it.uy2) / 2)
  }
  const gx = sumW > 0 ? sumX / sumW : (focusBox.x1 + focusBox.x2) / 2
  const gy = sumW > 0 ? sumY / sumW : (focusBox.y1 + focusBox.y2) / 2
  const cx = 0.65 * gx + 0.35 * ((focusBox.x1 + focusBox.x2) / 2)
  const cy = 0.5 * gy + 0.5 * ((focusBox.y1 + focusBox.y2) / 2)

  let tx = vw / 2 - k * cx
  let ty = vh / 2 - k * cy

  if (k * allW <= availW) {
    const minTx = padL - k * bAll.x1
    const maxTx = vw - padR - k * bAll.x2
    tx = Math.max(minTx, Math.min(tx, maxTx))
  } else {
    tx = padL - k * bAll.x1
  }

  if (k * allH <= availH) {
    const minTy = padT - k * bAll.y1
    const maxTy = vh - padB - k * bAll.y2
    ty = Math.max(minTy, Math.min(ty, maxTy))
  } else {
    ty = padT - k * bAll.y1
  }

  k = Math.round(k * 50) / 50
  tx = Math.round(tx)
  ty = Math.round(ty)
  const next = zoomIdentity.translate(tx, ty).scale(k)
  const durationMs = typeof opts.durationMs === 'number' ? opts.durationMs : 0
  return animateZoomTo(markmap, svgEl, next, durationMs)
}

function applyCenteredFit(container, opts = {}) {
  const markmap = container && instances.get(container)
  const svgEl =
    (markmap && markmap.svg && typeof markmap.svg.node === 'function' ? markmap.svg.node() : null) ||
    (container && container.querySelector('svg:not([data-mm-stale="1"])'))
  if (!markmap || !svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    if (container) pendingFitOnShow.add(container)
    return false
  }
  if (svgEl.style && svgEl.style.opacity === '0') svgEl.style.opacity = '1'
  if (opts.recoverDegenerate !== false && hasDegenerateRects(svgEl, markmap) && typeof markmap.renderData === 'function') {
    lastZoomTargets.delete(svgEl)
    const gen = centerGenMap.get(container) || 0
    withStaticDuration(markmap, () => markmap.renderData())
      .then(() => {
        if (centerGenMap.get(container) !== gen) return
        scheduleLaneSync(container)
        scheduleDoubleRafFit(container, () => {
          if (centerGenMap.get(container) !== gen) return
          syncNodeHitLanes(container)
          applyCenteredFit(container, { ...opts, recoverDegenerate: false, durationMs: 0 })
          settledCenterGenMap.set(container, gen)
        })
      })
      .catch(() => {})
    return true
  }
  const staticOpts = { ...opts, durationMs: 0 }
  const info = layoutInfo.get(container)
  if (fitVisualCentroid(container, staticOpts)) {
    return true
  }
  if (info && info.expanded) {
    fitExpanded(markmap, info.preset, staticOpts)
    return true
  }
  fitExpanded(markmap, { marginRatio: 0.04, centerBias: 0.5, fitRatio: 0.92 }, staticOpts)
  return true
}

/**
 * 为历史/今日导图容器挂载一次 ResizeObserver：
 *   · 容器首次从隐藏(0x0)变成可见非零尺寸时自动双 rAF 居中聚焦
 *   · 窗口拖拽/面板尺寸变化且用户未手动拖动缩放时自适应重居中
 */
function ensureResizeFit(container, markmap, preset) {
  if (resizeCleanups.has(container)) return // 已挂过，复用
  let lastW = container.clientWidth || 0
  let lastH = container.clientHeight || 0
  const observer = new ResizeObserver(() => {
    const w = container.clientWidth || 0
    const h = container.clientHeight || 0
    if (w <= 0 || h <= 0) {
      lastW = 0
      lastH = 0
      return
    }
    const becameVisible = lastW <= 0 || lastH <= 0 || pendingFitOnShow.has(container)
    const sizeChanged = Math.abs(w - lastW) >= 2 || Math.abs(h - lastH) >= 2
    lastW = w
    lastH = h
    if (!becameVisible && !sizeChanged) return
    if (becameVisible) {
      pendingFitOnShow.delete(container)
      const curSvg = container.querySelector('svg')
      if (curSvg) lastZoomTargets.delete(curSvg)
    }
    if (!sizeChanged && userInteracted.has(container)) return
    cancelPendingCenter(container)
    const gen = centerGenMap.get(container) || 0
    const waitMs = Math.max(becameVisible ? 0 : 40, (lastDataAnimEndMap.get(container) || 0) - Date.now())
    const tid = setTimeout(() => {
      if (centerGenMap.get(container) !== gen) return
      if (!sizeChanged && userInteracted.has(container)) return
      scheduleDoubleRafFit(container, () => {
        if (centerGenMap.get(container) !== gen) return
        applyCenteredFit(container, { durationMs: 0 })
        settledCenterGenMap.set(container, gen)
      })
    }, waitMs)
    pendingResizeTimerMap.set(container, tid)
    if (becameVisible || sizeChanged) {
      // v1.0：无论显隐恢复还是全屏/分栏尺寸变化，越过 markmap-view 100ms 防抖后再做 150ms 零动画复核
      const ptid = setTimeout(() => {
        pendingPostResizeTimerMap.delete(container)
        if (centerGenMap.get(container) !== gen || (!sizeChanged && userInteracted.has(container))) return
        const curSvg = container.querySelector('svg')
        if (curSvg) lastZoomTargets.delete(curSvg)
        applyCenteredFit(container, { durationMs: 0 })
        settledCenterGenMap.set(container, gen)
      }, 150)
      pendingPostResizeTimerMap.set(container, ptid)
    }
  })
  observer.observe(container)
  resizeCleanups.set(container, () => {
    cancelPendingCenter(container)
    observer.disconnect()
  })
}

/** 断开容器的 resize 观察（容器清空/无记录时调用） */
function cleanupResizeFit(container) {
  cancelPendingCenter(container)
  const fn = resizeCleanups.get(container)
  if (fn) {
    fn()
    resizeCleanups.delete(container)
  }
}

/**
 * 渲染某天的思维导图
 * @param {HTMLElement} container 导图容器
 * @param {string} date    根节点标题（日期或时间范围）
 * @param {Array}  records 记录列表（含 points 要点树）
 * @param {Set|null} filterSet 允许显示的分类键集合（'tag:Linux' / 'cat:运维技术'），
 *                              null 或空集 = 显示全部
 * @param {'compact'|'expanded'} mode 布局模式：compact=今日复盘（侧栏紧凑），
 *                              expanded=历史回顾（全屏宽屏、居中偏右、横向舒展）
 * @param {number|Infinity|null} [foldLevel] v55 指定渲染时的展开层级（写入会话记忆）；
 *                              null/省略 = 沿用记忆（首次为 DEFAULT_FOLD_LEVEL）。
 *                              标签胶囊联动时传 Infinity（单标签全开）/ DEFAULT_FOLD_LEVEL（全部）。
 */
export function renderMindmap(container, date, records, filterSet, mode = 'compact', foldLevel = null, force = false, opts = null) {
  const expanded = mode === 'expanded'
  const preset = expanded ? PRESETS.expanded : PRESETS.compact
  const visible = applyFilter(records, filterSet)

  // 没有记录（v41 极简）：容器直接清空留白，不再放大图标 + 说明文字喧宾夺主
  if (!visible || visible.length === 0) {
    resetMindmap(container)
    lastRender.delete(container)
    layoutInfo.delete(container)
    cleanupResizeFit(container)
    return
  }

  // 先构建本渲染的 Markdown（只依赖 date/visible/mode，与画布状态无关）
  const md = expanded ? buildHistoryMarkdown(date, visible, opts || {}) : buildMarkdown(date, visible)
  // v55：本渲染要应用的展开层级（expanded 专用）。显式传入则写入会话记忆。
  const resolvedLevel = expanded
    ? (foldLevel == null ? (foldLevels.get(container) ?? DEFAULT_FOLD_LEVEL) : foldLevel)
    : null
  if (expanded) foldLevels.set(container, resolvedLevel)
  // 重绘跳过键把「层级」也算进去：数据不变但层级变了（如点标签全开）必须重画
  // v1.0：renderKey 归一 blob: 缩略图地址为 appimg:///，避免后台预热落定触发虚假不一致重绘
  const normalizedMd = normalizeMindmapRenderKey(md)
  const renderKey = expanded ? `${normalizedMd}\n@@fold=${resolvedLevel}` : normalizedMd

  // 第一次渲染：创建 SVG 画布 + 该容器专属的 markmap 实例
  let markmap = instances.get(container)
  let svgEl =
    (markmap && markmap.svg && typeof markmap.svg.node === 'function' ? markmap.svg.node() : null) ||
    container.querySelector('svg:not([data-mm-stale="1"])')

  // —— v41 防闪烁①：同数据跳过重绘 ——
  // 切 Tab 回来 / 同日期重复渲染时，画布上已是同一份导图；再走一遍 setData+fit
  //（节点重进动画 + 视口缩放动画）正是「每切一次闪一次」的根源。数据没变就原样保留。
  // ⚠️ 前提是「实例 + 画布」都活着：loadHistory 等外部路径可能直接 innerHTML='' 清掉画布
  //（不清 lastRender），此时必须走完整重绘，否则新画布永远等不到 setData 会卡在透明。
  // v76.43：force=true 时**跳过**「同数据跳过重绘」——
  //   记录正文/总结变更后的全链路级联同步要求「重新解析并全量渲染」，哪怕 markmap 的
  //   markdown 恰好没变（例如只改了原文，而导图只吃要点）。视野不会被重置：
  //   下面的 sameView/prevZoom 会原样恢复当前的缩放与平移。
  if (!force && markmap && svgEl && container.contains(svgEl) && lastRender.get(container) === renderKey) {
    if (svgEl.style && svgEl.style.opacity === '0') svgEl.style.opacity = '1'
    if (pendingFitOnShow.has(container) || hasDegenerateRects(svgEl, markmap)) {
      if (svgEl.isConnected && svgEl.clientWidth > 0 && svgEl.clientHeight > 0) {
        pendingFitOnShow.delete(container)
        lastZoomTargets.delete(svgEl)
        refitMindmap(container)
      } else {
        pendingFitOnShow.add(container)
      }
    }
    return
  }

  // v1.0：双缓冲原子切换 —— 首次建图、布局 2/3 切回布局 1，或跨日期切换（!sameView）均使用离屏叠层新 SVG，
  // 待 setData + 同步居中完全落定后同帧原子替换旧 SVG，彻底消除 1~2 帧白闪与旧节点残影
  const isViewSwitch = Boolean(markmap && svgEl && lastViewKey.get(container) && lastViewKey.get(container) !== date)
  const needsFreshBuffer = !markmap || !svgEl || !container.contains(svgEl) || isViewSwitch
  let freshInstance = false
  let prevMarkmapForSwap = null
  const staleChildren = []

  if (needsFreshBuffer) {
    if (markmap) {
      prevMarkmapForSwap = markmap
    }
    const existingChildren = [...container.children]
    for (const child of existingChildren) {
      child.setAttribute('data-mm-stale', '1')
      staleChildren.push(child)
    }
    if (staleChildren.length > 0 && typeof getComputedStyle === 'function') {
      try {
        if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
      } catch {}
    }
    svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svgEl.style.width = '100%'
    svgEl.style.height = '100%'
    if (staleChildren.length > 0) {
      svgEl.style.position = 'absolute'
      svgEl.style.inset = '0'
      svgEl.style.pointerEvents = 'none'
    }
    // v1.0 + v1.0：离屏叠层隐藏构建，算好静态坐标并瞬时居中后原子显屏并移除旧画布
    svgEl.style.opacity = '0'
    svgEl.style.transition = 'none'
    freshInstance = true
    container.appendChild(svgEl)
    markmap = Markmap.create(svgEl, {
      initialExpandLevel: -1, // -1 = 默认全部展开，无需手动一层层点开
      // v76.54：**不再传 maxWidth** —— 取消自动折行，节点宽度随内容自适应（见文件头说明）
      nodeMinHeight: preset.nodeMinHeight ?? 16,
      spacingHorizontal: preset.spacingHorizontal,
      spacingVertical: preset.spacingVertical,
      fitRatio: preset.fitRatio ?? 0.95,
      maxInitialScale: preset.maxInitialScale ?? FIT_SCALE_MAX,
      paddingX: 8,
      colorFreezeLevel: 2,
      color: (node) => resolveBranchColor(container, node),
      // v76.7：动效时长收敛到 200~250ms 甜区（见 MM_ANIM_MS 注释）。
      // markmap 的 transition() 每次都现读实例上的 options.duration，
      // 所以这里设一次即可对后续所有 setData（含全展开）生效。
      duration: MM_ANIM_MS
    })
    // v1.0：三套布局统一 HiDPI 清晰度（禁用主变换层合成模糊）、统一缩放区间 [0.12, 2.6] 与双击空白复位
    const stageG = (markmap.g && typeof markmap.g.node === 'function' ? markmap.g.node() : null) || svgEl.querySelector(':scope > g')
    if (stageG && stageG.style) stageG.style.willChange = 'auto'
    if (markmap.zoom && typeof markmap.zoom.scaleExtent === 'function') {
      markmap.zoom.scaleExtent([0.12, 2.6])
    }
    if (markmap.svg && typeof markmap.svg.on === 'function') {
      markmap.svg.on('dblclick.zoom', null)
    }
    svgEl.addEventListener('dblclick', (ev) => {
      const t = ev && ev.target
      if (t && typeof t.closest === 'function') {
        if (t.closest('foreignObject, .markmap-foreign, g.markmap-node > circle, .mm-fold-btn, .mm-fold-badge-item, .mm-image, .mm-file-chip, a, button')) return
      }
      userInteracted.delete(container)
      lastZoomTargets.delete(svgEl)
      fitVisualCentroid(container, { durationMs: 160 })
    })
    // v1.0：同步直写拦截 markmap.transition —— 默认态（首屏/切日/切布局/全屏/100ms _observer 回调）
    // 直接返回纯 d3 Selection 同步落位（0 d3.transition、0 零长度折叠点、0 220ms 根部拉丝连接动画），
    // 仅手动点击分支折叠圆圈时短暂开启 __allowManualAnim 保留 150ms 轻快手感
    if (markmap && typeof markmap.transition === 'function' && !markmap.__syncTransitionGuarded) {
      markmap.__syncTransitionGuarded = true
      markmap.__allowManualAnim = false
      const origTransition = markmap.transition.bind(markmap)
      markmap.transition = (sel) => {
        if (!markmap.__allowManualAnim) {
          if (sel === markmap.svg) return origTransition(sel).duration(0)
          return sel
        }
        return origTransition(sel)
      }
    }
    // v1.0：守卫 markmap._relayout —— 容器隐藏（display: none）时严禁把 state.rect 写回 0x0
    // v1.0：在 _relayout 测量尺寸前先同步标记根节点类型（.mm-root-icon / .mm-root-text）
    if (markmap && typeof markmap._relayout === 'function' && !markmap.__hiddenRelayoutGuarded) {
      markmap.__hiddenRelayoutGuarded = true
      const origRelayout = markmap._relayout.bind(markmap)
      markmap._relayout = (...args) => {
        if (!svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
          if (container) pendingFitOnShow.add(container)
          return
        }
        tagMarkmapRootType(svgEl)
        return origRelayout(...args)
      }
    }
    // v1.0：彻底取消布局 1（向右树）根节点点击折叠整树交互，保留二级及以上分支正常折展
    // v1.0：分支手动折展结束后立即复位 __allowManualAnim，杜绝泄漏给后续 100ms _observer
    if (markmap && typeof markmap.handleClick === 'function' && !markmap.__rootClickGuarded) {
      markmap.__rootClickGuarded = true
      const origHandleClick = markmap.handleClick.bind(markmap)
      markmap.handleClick = (ev, node) => {
        const st = node && node.state
        const rootData = (markmap.state && markmap.state.data) || currentRoots.get(container)
        if (node === rootData || (st && (st.depth === 0 || String(st.path || '') === '1'))) {
          return
        }
        const ret = origHandleClick(ev, node)
        if (ret && typeof ret.finally === 'function') {
          return ret.finally(() => {
            if (markmap) markmap.__allowManualAnim = false
            try { container.dispatchEvent(new CustomEvent('mm:foldchange')) } catch {}
          })
        }
        try { container.dispatchEvent(new CustomEvent('mm:foldchange')) } catch {}
        return ret
      }
    }
    instances.set(container, markmap)

    // 图片点击预览 & 文件胶囊点击直开：用事件委托绑在容器上，导图重绘/折叠后依然有效
    if (!container.__mmImgBound) {
      container.__mmImgBound = true
      container.addEventListener('click', (e) => {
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
        if (!img) return
        e.stopPropagation()
        const filename = img.getAttribute('data-img')
        // v76.37 节点级相册漫游：data-group 存「所属这条记录」的全部图片文件名（JSON 数组），
        // 翻页范围严格锁定在当前记录内，不跨记录串联其它知识点配图。
        let list = []
        try {
          const raw = img.getAttribute('data-group')
          if (raw) list = (JSON.parse(raw) || []).map((f) => `appimg:///${f}`)
        } catch { /* data-group 缺失/损坏 → 退化单图 */ }
        const src = filename ? `appimg:///${filename}` : img.getAttribute('src')
        if (!list.length && src) list = [src]
        const index = Math.max(0, list.indexOf(src))
        if (window.__lbViewer && window.__lbViewer.open) window.__lbViewer.open(list, index)
        else if (src && window.openLightbox) window.openLightbox(src)
      })
    }
  }
  layoutInfo.set(container, { expanded, preset })
  // v76.43：连线交互（悬停加粗 / 右键直达）是容器级的一次性绑定
  ensureNodeInteraction(container)

  const sameView = !freshInstance && lastViewKey.get(container) === date
  if (!sameView) {
    expandedFoldKeys.delete(container)
    userInteracted.delete(container)
    pendingFitOnShow.delete(container)
    if (svgEl) lastZoomTargets.delete(svgEl)
  }

  const { root } = transformer.transform(md)
  if (sameView) syncRootFoldStates(root, expandedFoldKeys.get(container))

  // v54：缓存本渲染的 root 供层级控制器使用；expanded（历史知识树）按记忆层级折叠。
  // 手动点击圆圈的展开/收起由 markmap 改同一棵 root 的 payload.fold，全局控制会整体重置。
  branchColorMaps.set(container, new Map())
  currentRoots.set(container, root)
  if (expanded) applyFoldLevel(root, resolvedLevel)

  // —— v39/v41 幽灵节点清理 ——
  // markmap-view 对"消失节点"的移除链路是 exit selection → transition 动画结束 → remove()。
  // 一旦转场动画没有走完（窗口被遮挡/最小化时 rAF 节流、动画被打断等），旧节点就永久残留：
  // 表现为改分类后旧分支还在、切日期后前一天的记录内容混进当前导图。
  // v41 调整：setData 一落定立刻删除残留节点（不再等 450ms 动画窗口），
  // 删除与 fit 合并在同一时机完成，杜绝「先渲染旧的 → 450ms 后突然删节点再重缩放」的二次跳变。
  const validNodes = collectValidNodes(root)

  // 视口适配时序（重要，别改回 setTimeout(fit, 80)）：
  // markmap 的 renderData 内部是 style(--markmap-max-width) → await requestAnimationFrame
  // → _relayout() 测量布局。窗口被遮挡时 rAF 可能被节流，固定延时 fit 会抢在测量之前
  // 读到极小的 rect，fit 出错误的缩放（内容被放大到视口外，表现为导图区几乎空白）。
  // 改为：setData 完成后（测量+布局已定稿）立刻 fit，外加 600ms 兜底再校一次
  // （可见状态下两次 fit 目标一致 = 视觉零变化；仅 rAF 节流场景第二次才真正纠偏）。
  const fitViewport = (fitOpts = {}) => {
    if (!svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
      pendingFitOnShow.add(container)
      return
    }
    const durationMs = typeof fitOpts.durationMs === 'number' ? fitOpts.durationMs : 0
    if (fitVisualCentroid(container, { durationMs })) {
      return
    }
    if (!expanded) {
      if (!fitExpanded(markmap, { marginRatio: 0.04, centerBias: 0.5, fitRatio: 0.92 }, { durationMs })) {
        try { markmap.fit() } catch (err) { /* 忽略异常 */ }
      }
      return
    }
    fitExpanded(markmap, preset, { durationMs })
  }

  // v76.39 #2：同视图（同日期 / 同周期标签）内的数据刷新（左侧增删改 → 右侧重绘）
  //   保持用户当前视野（pan/zoom），不再强制 fit 回中心，避免看图时镜头被重置。
  //   首次渲染 / 切换日期（周期）仍正常 fit。
  lastViewKey.set(container, date)
  // v76.65：path 是**位置性**的（1.2.3），换了日期/周期后同一个 path 会指到别的节点 →
  //   必须清掉活跃分支，否则 ＋/－ 会去展开一个用户从没点过的分支。
  if (!sameView) activeBranches.delete(container)
  const prevZoom =
    sameView && svgEl && svgEl.__zoom && svgEl.__zoom.k != null
      ? { k: svgEl.__zoom.k, x: svgEl.__zoom.x, y: svgEl.__zoom.y }
      : null
  /** 恢复上次视野（同视图刷新）或 fit（首次 / 切视图） */
  const applyView = () => {
    if (prevZoom) {
      const target = zoomIdentity.translate(prevZoom.x, prevZoom.y).scale(prevZoom.k)
      if (animateZoomTo(markmap, svgEl, target, 0)) return
    }
    fitViewport({ durationMs: 0 })
  }

  // v1.0 + v1.0：0 延迟同步瞬切 + 双缓冲原子换画布（消除白闪、旧图残影与根部拉丝连接动画）
  cancelPendingCenter(container)
  const centerGen = centerGenMap.get(container) || 0
  applyAnimMs(markmap, root)
  lastDataAnimEndMap.set(container, Date.now())
  let swapped = false
  const commitSwap = () => {
    if (swapped) return
    swapped = true
    if (svgEl && svgEl.style) {
      svgEl.style.position = ''
      svgEl.style.inset = ''
      svgEl.style.pointerEvents = ''
      svgEl.style.opacity = '1'
    }
    if (prevMarkmapForSwap && prevMarkmapForSwap !== markmap && typeof prevMarkmapForSwap.destroy === 'function') {
      try { prevMarkmapForSwap.destroy() } catch {}
      prevMarkmapForSwap = null
    }
    for (const oldEl of staleChildren) {
      if (oldEl && oldEl !== svgEl && oldEl.parentNode === container) {
        if (oldEl.__mmStaleInstance && typeof oldEl.__mmStaleInstance.destroy === 'function') {
          try { oldEl.__mmStaleInstance.destroy() } catch {}
        }
        oldEl.remove()
      }
    }
    for (const stray of [...container.querySelectorAll('[data-mm-stale="1"]')]) {
      if (stray !== svgEl) {
        if (stray.__mmStaleInstance && typeof stray.__mmStaleInstance.destroy === 'function') {
          try { stray.__mmStaleInstance.destroy() } catch {}
        }
        stray.remove()
      }
    }
  }

  withStaticDuration(markmap, () => markmap.setData(root)).then(() => {
    if (instances.get(container) !== markmap) {
      // 本次异步渲染已被更新的切日/切布局取代：仅销毁已被替换的过期离屏实例，绝不反杀复用的活画布
      if (freshInstance) {
        if (markmap && typeof markmap.destroy === 'function') {
          try { markmap.destroy() } catch {}
        }
        if (svgEl && svgEl.parentNode === container) svgEl.remove()
      }
      return
    }
    const centerSuperseded = centerGenMap.get(container) !== centerGen
    tagMarkmapRootType(svgEl)
    pruneGhostNodes(container, validNodes)
    scheduleLaneSync(container)
    const reveal = () => commitSwap()
    if (centerSuperseded) {
      // 仍是当前活实例，仅居中代际被 resize/refit 递增：必须原子揭幕并清除 stale 旧画布，避免双 SVG 滞留
      reveal()
      if (!userInteracted.has(container)) fitViewport({ durationMs: 0 })
      lastRender.set(container, renderKey)
      return
    }
    const degenerate = hasDegenerateRects(svgEl, markmap)
    if (freshInstance) {
      if (!degenerate) {
        if (!userInteracted.has(container)) {
          fitViewport({ durationMs: 0 })
          settledCenterGenMap.set(container, centerGen)
        }
        reveal()
      } else {
        scheduleDoubleRafFit(container, () => {
          if (centerGenMap.get(container) === centerGen && !userInteracted.has(container)) {
            fitViewport({ durationMs: 0 })
            settledCenterGenMap.set(container, centerGen)
          }
          reveal()
        })
        const tid = setTimeout(reveal, 180)
        pendingCenterTimerMap.set(container, tid)
      }
    } else if (prevZoom) {
      reveal()
      applyView()
      settledCenterGenMap.set(container, centerGen)
    } else if (!userInteracted.has(container)) {
      reveal()
      if (!degenerate) {
        fitViewport({ durationMs: 0 })
        settledCenterGenMap.set(container, centerGen)
      } else {
        scheduleDoubleRafFit(container, () => {
          reveal()
          if (centerGenMap.get(container) !== centerGen || userInteracted.has(container)) return
          fitViewport({ durationMs: 0 })
          settledCenterGenMap.set(container, centerGen)
        })
      }
    } else {
      reveal()
    }
    // lastRender 在 setData 落定后才记账：挂起/失败时下次渲染仍会走完整流程重试
    lastRender.set(container, renderKey)
  }).catch((err) => {
    if (svgEl && svgEl.style && instances.get(container) === markmap) commitSwap()
    else if (freshInstance && svgEl && svgEl.parentNode === container) svgEl.remove()
    // 失败不记账（下次渲染自动重试）；v76.8：除了 console 再往容器里放一条
    // 轻提示（下次渲染会被清掉），用户不再对"导图空白"毫无知觉
    console.error('[mindmap] setData 渲染失败:', err)
    try {
      const tip = document.createElement('div')
      tip.style.cssText = 'padding:24px;text-align:center;color:var(--text-tertiary,#888);font-size:13px'
      tip.textContent = tr('mindmap.renderFailed')
      container.appendChild(tip)
    } catch { /* 容器不可用时保持静默 */ }
  })
  // 兜底也走 applyView：同视图刷新时恢复视野而非重 fit（v76.43：顺带再同步一次命中带，
  // 因为 600ms 内可能已经有转场把连线的 d 改掉了）
  clearTimeout(pendingViewTimers.get(container))
  const nextViewTimer = setTimeout(() => {
    if (svgEl && svgEl.style && svgEl.style.opacity === '0') svgEl.style.opacity = '1'
    if (!svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
      pendingFitOnShow.add(container)
      return
    }
    if (instances.get(container) !== markmap) return
    if (settledCenterGenMap.get(container) !== centerGen) {
      if (sameView && prevZoom) {
        applyView()
      } else if (!userInteracted.has(container)) {
        fitViewport({ durationMs: 0 })
      }
      settledCenterGenMap.set(container, centerGen)
    }
    syncNodeHitLanes(container) // 600ms 兜底再校一次（rAF 被节流时的唯一保障）
  }, 600)
  pendingViewTimers.set(container, nextViewTimer)

  ensureResizeFit(container, markmap, preset)
}

/**
 * v76.45 同步自检：取该容器**上一次实际渲染**时解析的那份 markdown（渲染键）。
 * 未渲染过（空数据 / 刚被 resetMindmap 清空）返回 null。
 * 用途：main.js 把「当前数据算出来的 markdown」与它逐字比对 —— 相等就说明导图
 *   渲染的正是眼下这份数据，不等就是"库改了、图还是旧的"。
 * ⚠️ 比 markdown 而不是比 DOM 文本：两者来自同一个 buildMarkdown，是**精确**比较；
 *    比 DOM 文本要做归一化（换行 / 标点 / 实体），v76.45 实测会误报 6 个正常节点。
 */
export function getMindmapRenderKey(container) {
  if (!container) return null
  return lastRender.has(container) ? lastRender.get(container) : null
}

/**
 * 按 markmap-view _initializeData 的同款规则预计算当前数据的合法节点集合。
 * 关键对齐点：全局先序计数 id；path = [parentPath, id].join('.')（根为 "1"）。
 */
function collectValidNodes(root) {
  const paths = new Set()
  const texts = new Set()
  let id = 0
  const walk = (node, parentPath) => {
    id += 1
    const path = parentPath ? parentPath + '.' + id : String(id)
    paths.add(path)
    // 文本比对用去标签后的纯文本（HTML 节点如图标/缩略图会得到空串，跳过文本比对），
    // 同时把实体转义还原回来（escapeHtml 后的标签在 DOM 里 textContent 是原始字符）。
    const plain = decodeEntities(String(node.content || '').replace(/<[^>]*>/g, ''))
      .replace(/\s+/g, ' ')
      .trim()
    if (plain) texts.add(plain)
    for (const child of node.children || []) walk(child, path)
  }
  walk(root, '')
  return { paths, texts }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

/**
 * v76.45 同步自检用：按**当前数据**算出「导图里应当出现」的节点 path 与文本集合。
 * 编号规则与 markmap 的 _initializeData 对齐（见 collectValidNodes 注释）。
 *
 * ⚠️ 只做**单向**核对：调用方只检查"DOM 里出现了预期集合之外的节点"。
 *    用户可以手动折叠节点（folding 会让 markmap 重新编号、DOM 节点数天然少于数据），
 *    反向核对必然误报。
 */
export function expectedMindmapSnapshot(date, records, filterSet, mode = 'compact', opts = null) {
  const visible = applyFilter(records, filterSet)
  if (!visible || !visible.length) return { paths: [], texts: [], md: '' }
  const md = mode === 'expanded' ? buildHistoryMarkdown(date, visible, opts || {}) : buildMarkdown(date, visible)
  const { root } = transformer.transform(md)
  const snap = collectValidNodes(root)
  return { paths: [...snap.paths], texts: [...snap.texts], md: normalizeMindmapRenderKey(md) }
}

/** 删除 SVG 中不属于当前数据的幽灵节点，返回删除数量（用于决定是否重新 fit） */
function pruneGhostNodes(container, valid) {
  const mm = container && instances.get(container)
  const svg =
    (mm && mm.svg && typeof mm.svg.node === 'function' ? mm.svg.node() : null) ||
    container.querySelector('svg:not([data-mm-stale="1"])')
  if (!svg) return 0
  let removed = 0
  for (const g of [...svg.querySelectorAll('g.markmap-node')]) {
    const p = g.getAttribute('data-path')
    const fo = g.querySelector('foreignObject')
    const t = fo ? fo.textContent.replace(/\s+/g, ' ').trim() : ''
    // path 不在当前数据 → 幽灵；path 相同但文本对不上 → 旧元素被 d3 key 复用前的残留，同样清掉
    if (!p || !valid.paths.has(p) || (t !== '' && !valid.texts.has(t))) {
      g.remove()
      removed++
    }
  }
  for (const link of [...svg.querySelectorAll('path.markmap-link')]) {
    const p = link.getAttribute('data-path')
    if (!p || !valid.paths.has(p)) {
      link.remove()
      removed++
    }
  }
  return removed
}

// ============================================================================
// v76.45 **承托线**交互：悬停加粗 + 右键直达记录
// ----------------------------------------------------------------------------
// 目标元素 = 各级节点【文字正下方那条水平承托线】（markmap 的 `g.markmap-node > line`），
// 不是从父节点引出的弯曲分支线 —— 那条只是父子关系的装饰，承托线才与节点一一对应。
//
// ⛔ v76.44 为什么"完全没有响应"，以及三条必须守住的规则（v76.45 用运行时探针 + 读
//    markmap-view 源码定位；只靠 grep 静态断言是查不出来的）：
//   ① **坐标空间**：承托线的 x1/x2/y1/y2 是**节点局部坐标**（x1=-1、x2=rect.width+2、
//      y=rect.height+h/2），真正落点由节点组自己的 `transform="translate(x,y)"` 决定。
//      v76.44 只把四个坐标复制进平行图层（没有 transform）→ 所有命中带堆在缩放层原点，
//      既不在文字下面、也点不到。**复制几何必须连 transform 一起复制。**
//   ② **不能塞进节点组**：markmap 用 `nodeGroup.selectAll('line')` 做数据绑定，任何塞进
//      `g.markmap-node` 的多余 <line> 都会被当成 exit 元素（stroke-width→0 后 remove）。
//      命中带只能待在**兄弟图层** g.mm-node-hits。
//   ③ **不能绑在 SVG 内部元素上**：d3/markmap 每次重绘都会销毁重建节点，绑在节点上的
//      监听器当场失效 → 全部走**容器级事件委托**（见 ensureNodeInteraction）。
// 命中带必须压在「连线之上、**节点之下**」：盖在节点上会抢走折叠圆圈（circle）与
//   导图内缩略图（.mm-image）的点击。
// ⚠️ 悬停**只加粗、绝不写 stroke** —— 承托线颜色是 markmap 按节点 path 哈希出的分支色，
//    覆盖成主题色会毁掉整张图的分支配色体系（v76.43 的教训）。
// ============================================================================
const SVG_NS = 'http://www.w3.org/2000/svg'
/** 命中带左右各外扩的像素（承托线本身只有 rect.width 那么长） */
const HIT_LANE_PAD = 8
/**
 * v76.48：承托线的"文字呼吸留白"改由 CSS 完成（`foreignObject > div > div { padding-bottom: 3px }`）——
 * 让 markmap 的 rect.height 本身变大，**线与贝塞尔连线一起重算**，几何永远咬合。
 * ⛔ 这里不再做任何 Y 偏移：v76.47 曾把承托线单独 translateY(2px)，而连线用的是原 rect，
 * 结果线与曲线之间裂开 2px 断层（用户实测）。命中带也随节点坐标自然一致，无需补偿。
 */
/**
 * v1.0：命中带纵向偏移回调为 0，配合 8px 精准热区与 spacingVertical=10，
 * 杜绝向下越界侵入下一条记录正文，同时保持视觉承托线与贝塞尔连线零断层。
 */
const LANE_Y_OFFSET = 0
/** 每个容器当前被悬停高亮的那个节点组（g.markmap-node） */
const hoveredNodes = new WeakMap()
/** 每个容器上一次同步命中带的时间戳（mousemove 节流用） */
const laneSyncAt = new WeakMap()
/** 每个容器待执行的命中带同步定时器（下次同步前清掉，避免层层堆积） */
const laneSyncTimers = new WeakMap()
const laneSyncRafs = new WeakMap()
/** 右键承托线后的处理器（由 main.js 启动时注入，今日复盘与历史回顾共用） */
let jumpHandler = null

/**
 * 注册「右键承托线 → 定位记录卡片」的处理器。
 * 放在本模块是因为命中带与节点都归这里管；**跳到哪**（切 Tab / 切日期 / 哪张卡片）
 * 由 main.js 决定 —— 历史回顾里的记录通常不在当前日期，需要跨页跳转。
 */
export function setMindmapJumpHandler(fn) {
  jumpHandler = typeof fn === 'function' ? fn : null
}

/** 写入前先比对：转场期间每帧都会同步，能省掉大量无谓的 setAttribute */
function setAttr(el, name, value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

/** 取数值属性（缺失 / 非法 → 0） */
function numAttr(el, name) {
  const v = parseFloat(el.getAttribute(name))
  return Number.isFinite(v) ? v : 0
}

/**
 * 取（必要时创建）命中带图层，并把它稳稳压在「连线之上、**节点之下**」。
 *
 * 为什么必须在**节点之下**：命中带是加宽到 16px 的透明元素，一旦盖在节点组上，
 *   就会抢走节点内部的点击 —— 缩略图（`.mm-image`）、文字、以及**压在同一条承托线上的
 *   折叠圆圈（`circle`，点它要展开/收起子节点）**全都会失灵。
 * 为什么必须在**连线之上**：承托线粗细由 markmap 按深度给（1~4px），命中带负责补足可打面积。
 */
function ensureHitLayer(host) {
  let layer = host.querySelector(':scope > g.mm-node-hits')
  if (!layer) {
    layer = document.createElementNS(SVG_NS, 'g')
    layer.setAttribute('class', 'mm-node-hits')
  }
  const firstNode = host.querySelector(':scope > g.markmap-node')
  if (firstNode) {
    // insertBefore 对已在文档中的元素 = 移动，天然幂等
    if (layer.nextElementSibling !== firstNode) host.insertBefore(layer, firstNode)
  } else if (layer.parentNode !== host) {
    host.appendChild(layer)
  }
  return layer
}

/**
 * 把每个节点的承托线复制成一条「透明加宽命中带」，**连节点组的 transform 一起复制**。
 * 结构：svg > g(zoom 层) > [ path.markmap-link… , g.mm-node-hits > line.mm-node-hit… , g.markmap-node… ]
 * 命中带与承托线共用同一套局部坐标（左右各外扩 HIT_LANE_PAD），
 * 粗细由 style.css 的 `line.mm-node-hit { stroke-width }` 给（**只此一处来源**，
 * JS 侧不再定义宽度常量 —— 它驱动不了 CSS，只会被 rollup 摇掉、误导后来人）。
 * 承托线坐标与节点组 transform 都会被 d3 转场逐帧改写 → 交给 scheduleLaneSync 跟随。
 */
function syncNodeHitLanes(container) {
  const svg = container.querySelector('svg')
  if (!svg) return
  const nodes = svg.querySelectorAll('g.markmap-node')
  if (!nodes.length) return
  // ⚠️ 命中带必须挂在与节点**同一个被 zoom 变换的 <g>** 里，否则平移/缩放后会整体错位。
  const host = nodes[0].parentNode || svg
  const layer = ensureHitLayer(host)
  let lanes = layer.querySelectorAll('line.mm-node-hit')
  for (let i = lanes.length; i < nodes.length; i++) {
    const l = document.createElementNS(SVG_NS, 'line')
    l.setAttribute('class', 'mm-node-hit')
    layer.appendChild(l)
  }
  lanes = layer.querySelectorAll('line.mm-node-hit')
  for (let i = nodes.length; i < lanes.length; i++) lanes[i].remove()
  lanes = layer.querySelectorAll('line.mm-node-hit')
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const src = node.querySelector('line')
    // markmap 每个节点组恰好绑一条承托线；缺失（转场中间态）就先跳过，下一帧自然补上
    if (!src) continue
    const lane = lanes[i]
    // ⛔ transform 必须复制 —— 见本节头注释 ①（v76.44 就是漏了这一步，整块交互因此全灭）
    setAttr(lane, 'transform', node.getAttribute('transform') || '')
    const y1 = numAttr(src, 'y1')
    const y2 = numAttr(src, 'y2')
    setAttr(lane, 'x1', String(numAttr(src, 'x1') - HIT_LANE_PAD))
    setAttr(lane, 'y1', String(y1 + LANE_Y_OFFSET)) // LANE_Y_OFFSET 恒 0（见常量处注释）
    setAttr(lane, 'x2', String(numAttr(src, 'x2') + HIT_LANE_PAD))
    setAttr(lane, 'y2', String((y2 || y1) + LANE_Y_OFFSET))
    // data-path 取「承托线所属节点组」的 path —— 悬停/右键时据此反查节点与记录
    setAttr(lane, 'data-path', node.getAttribute('data-path') || '')
  }
  syncNodeFoldBadges(container, host)
}

function syncNodeFoldBadges(container, host) {
  if (!container || !host) return
  let badgeLayer = host.querySelector(':scope > g.mm-fold-badges')
  if (!badgeLayer) {
    badgeLayer = document.createElementNS(SVG_NS, 'g')
    badgeLayer.setAttribute('class', 'mm-fold-badges')
    badgeLayer.setAttribute('pointer-events', 'none')
    host.appendChild(badgeLayer)
  } else if (badgeLayer.parentNode === host && host.lastElementChild !== badgeLayer) {
    host.appendChild(badgeLayer)
  }
  const root = currentRoots.get(container)
  if (!root) {
    badgeLayer.innerHTML = ''
    return
  }
  const pathMap = buildPathIndex(root)
  const nodes = host.querySelectorAll(':scope > g.markmap-node')
  const frag = document.createDocumentFragment()
  for (const node of nodes) {
    const dp = node.getAttribute('data-path') || ''
    const dataNode = dp ? pathMap.get(dp) : null
    if (!dataNode || !(dataNode.payload && dataNode.payload.fold)) continue
    const hiddenCount = countAllDescendants(dataNode)
    if (hiddenCount <= 0) continue
    const circle = node.querySelector(':scope > circle')
    if (!circle) continue
    const cx = numAttr(circle, 'cx')
    const cy = numAttr(circle, 'cy')
    const fill = circle.getAttribute('stroke') || BRANCH_PALETTE[0]
    const pillW = hiddenCount >= 100 ? 28 : hiddenCount >= 10 ? 22 : 18
    const g = document.createElementNS(SVG_NS, 'g')
    g.setAttribute('class', 'mm-fold-badge-item')
    g.setAttribute('data-path', dp)
    g.setAttribute('transform', node.getAttribute('transform') || '')
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('class', 'mm-fold-badge-pill')
    rect.setAttribute('x', String(cx - pillW / 2))
    rect.setAttribute('y', String(cy - 8))
    rect.setAttribute('width', String(pillW))
    rect.setAttribute('height', '16')
    rect.setAttribute('rx', '8')
    rect.setAttribute('fill', fill)
    const text = document.createElementNS(SVG_NS, 'text')
    text.setAttribute('class', 'mm-fold-badge-text')
    text.setAttribute('x', String(cx))
    text.setAttribute('y', String(cy + 3.5))
    text.setAttribute('text-anchor', 'middle')
    text.textContent = String(hiddenCount)
    g.append(rect, text)
    frag.appendChild(g)
  }
  badgeLayer.innerHTML = ''
  badgeLayer.appendChild(frag)
}

/**
 * 同步命中带几何，并在接下来的 ~250ms 里**跟随 d3 转场**。
 * 节点组 transform 与承托线坐标都是逐帧插值的，只在渲染落定时同步一次会让命中带
 * 停在旧位置（点不中）。rAF 在窗口被遮挡 / 最小化时会被节流，所以另补 setTimeout 兜底。
 */
function scheduleLaneSync(container) {
  const prev = laneSyncTimers.get(container)
  if (prev) for (const t of prev) clearTimeout(t)
  const prevRaf = laneSyncRafs.get(container)
  if (prevRaf) cancelAnimationFrame(prevRaf)
  const timers = []
  laneSyncTimers.set(container, timers)
  syncNodeHitLanes(container)
  let frames = 0
  const tick = () => {
    laneSyncRafs.delete(container)
    if (!instances.has(container)) return
    syncNodeHitLanes(container)
    if (++frames < 14) {
      const id = requestAnimationFrame(tick)
      laneSyncRafs.set(container, id)
    }
  }
  const id = requestAnimationFrame(tick)
  laneSyncRafs.set(container, id)
  for (const ms of [120, 320, 600]) timers.push(setTimeout(() => syncNodeHitLanes(container), ms))
}

/** 停掉某容器的命中带同步（容器被清空 / 硬重置时） */
function stopLaneSync(container) {
  const prev = laneSyncTimers.get(container)
  if (prev) for (const t of prev) clearTimeout(t)
  laneSyncTimers.delete(container)
  const prevRaf = laneSyncRafs.get(container)
  if (prevRaf) {
    cancelAnimationFrame(prevRaf)
    laneSyncRafs.delete(container)
  }
}

/**
 * v76.45：**硬重置**一个导图容器（清实例 + 全部缓存 + 画布）。
 * 用于「数据已经变了、但导图没跟上」的自动纠偏（见 main.js 的 verifyMindmapFreshness）。
 * ⚠️ 容器上的事件委托标记（__mmNodeBound / __mmImgBound）刻意**保留** ——
 *    那两个绑定与画布内容无关，重建后依然要生效（清了就再也绑不回来）。
 */
export function resetMindmap(container, opts = null) {
  if (!container) return
  const preserveDom = Boolean(opts && opts.preserveDom)
  branchColorMaps.delete(container)
  clearTimeout(pendingViewTimers.get(container))
  pendingViewTimers.delete(container)
  const cleanPanEnd = panEndCleanups.get(container)
  if (cleanPanEnd) cleanPanEnd()
  panState.delete(container)
  if (activeSelSandbox && (!activeSelSandbox.isConnected || container.contains(activeSelSandbox))) {
    activeSelSandbox = null
  }
  stopLaneSync(container)
  const oldMm = instances.get(container)
  if (preserveDom) {
    const oldSvg = oldMm && oldMm.svg && typeof oldMm.svg.node === 'function' ? oldMm.svg.node() : container.querySelector('svg')
    if (oldSvg) {
      oldSvg.setAttribute('data-mm-stale', '1')
      if (oldMm) oldSvg.__mmStaleInstance = oldMm
    } else if (oldMm && typeof oldMm.destroy === 'function') {
      try { oldMm.destroy() } catch {}
    }
  } else {
    if (oldMm) {
      try {
        if (typeof oldMm.destroy === 'function') oldMm.destroy()
      } catch {
        /* 忽略旧实例销毁异常 */
      }
    }
    container.innerHTML = ''
  }
  instances.delete(container)
  lastRender.delete(container)
  lastViewKey.delete(container)
  layoutInfo.delete(container)
  currentRoots.delete(container)
  foldLevels.delete(container)
  hoveredNodes.delete(container)
  userInteracted.delete(container)
  pendingFitOnShow.delete(container)
  lastPanGesture.delete(container)
  activeBranches.delete(container)
  expandedFoldKeys.delete(container)
  levelOps.delete(container)
  laneSyncAt.delete(container)
  centerGenMap.delete(container)
  settledCenterGenMap.delete(container)
  lastDataAnimEndMap.delete(container)
  cleanupResizeFit(container)
}

/** 按 data-path 找回节点组（同一容器内 path 唯一；path 只含数字与点，可安全内插进属性选择器） */
function findNodeByPath(svg, path) {
  if (!svg || !path) return null
  return svg.querySelector(`g.markmap-node[data-path="${path}"]`)
}

/** 节点 path 的数字段比较（markmap 的 path 是 "1" / "1.3" / "1.3.7" 这种先序编号） */
function pathLess(a, b) {
  const A = a.split('.').map(Number)
  const B = b.split('.').map(Number)
  const n = Math.max(A.length, B.length)
  for (let i = 0; i < n; i++) {
    const x = i < A.length ? A[i] : -1
    const y = i < B.length ? B[i] : -1
    if (x !== y) return x < y
  }
  return false
}

/** 取某个节点自带的记录 id（叶子/图片节点上有 data-rec；分类/标签分支节点没有） */
function recordIdAt(svg, path) {
  if (!path) return ''
  const el = svg.querySelector(`g.markmap-node[data-path="${path}"] [data-rec]`)
  return el ? String(el.getAttribute('data-rec') || '') : ''
}

/**
 * path → 记录 id。
 * 叶子节点直接命中；分类/标签这类**分支节点**自身不挂记录，回溯它子树里"最先出现"
 * 的那个带 data-rec 的后代 —— 于是右键一根「Linux」承托线，直达该分支下的第一条记录。
 */
function resolveRecordIdFromPath(svg, path) {
  if (!svg || !path) return ''
  const direct = recordIdAt(svg, path)
  if (direct) return direct
  let best = null
  for (const g of svg.querySelectorAll('g.markmap-node[data-path]')) {
    const p = g.getAttribute('data-path')
    if (!p || p === path || !p.startsWith(path + '.')) continue
    if (!recordIdAt(svg, p)) continue
    if (best === null || pathLess(p, best)) best = p
  }
  return best ? recordIdAt(svg, best) : ''
}

/**
 * 从鼠标位置解析出「承托线所属的节点组」。
 *
 * ⛔ 为什么不能只看 e.target（v76.45 运行时实测踩到）：
 *   命中带必须留在**节点之下**（否则会抢走折叠圆圈与导图内图片的点击）——
 *   而节点的内容 div 常年压在它上面。于是鼠标只要稍微偏离那条 1~2px 的细线几像素，
 *   最上层元素就变成某个 DIV，e.target 里根本没有"线"，悬停随即被 mouseout 清掉。
 *   解法：用 document.elementsFromPoint 把该坐标上**整摞**元素都拿出来，
 *   只要命中带 / 承托线在其中就算命中 —— 这就是"触碰或靠近承托横线"的语义。
 *
 * @param {MouseEvent} e 需要带 clientX / clientY
 */
function nodeOfPointer(container, e) {
  const t = e.target
  const svg = container.querySelector('svg')
  if (!svg) return null
  const fromElement = (el) => {
    if (!el || !el.closest) return null
    const lane = el.closest('line.mm-node-hit')
    if (lane) {
      const node = findNodeByPath(svg, lane.getAttribute('data-path') || '')
      if (node) return node
    }
    // v76.47：节点内容（文字 foreignObject / 图片）也算命中 —— 右键**文字**同样要能
    // 直接跳转定位（需求四2：右键与复制彻底解耦，复制统一走 Ctrl+C）。
    // 顺序刻意放在命中带之后：指针靠近承托线时仍以线的归属为准。
    const fo = el.closest('foreignObject')
    if (fo) {
      const g = fo.closest('g.markmap-node')
      if (g) return g
    }
    const line = el.closest('g.markmap-node > line')
    if (line && line.parentNode) return line.parentNode
    const directNode = el.closest('g.markmap-node')
    if (directNode) return directNode
    return null
  }
  const direct = fromElement(t)
  if (direct) return direct
  const x = e.clientX
  const y = e.clientY
  if (typeof x !== 'number' || typeof y !== 'number') return null
  if (typeof document.elementsFromPoint !== 'function') return null
  let stack = []
  try {
    stack = document.elementsFromPoint(x, y) || []
  } catch {
    return null
  }
  const cands = []
  for (const el of stack) {
    const hit = fromElement(el)
    if (hit && cands.indexOf(hit) < 0) cands.push(hit)
  }
  if (!cands.length) return null
  if (cands.length === 1) return cands[0]
  // 命中带有 20px 厚，相邻节点的带宽可能轻微重叠 → 取**承托线离指针最近**的那个，
  //   否则会出现"指着 A 的行、亮的却是 B"。
  let best = cands[0]
  let bestDist = Infinity
  for (const node of cands) {
    const line = node.querySelector('line')
    if (!line) continue
    const b = line.getBoundingClientRect()
    const d = Math.abs((b.top + b.bottom) / 2 - y)
    if (d < bestDist) {
      bestDist = d
      best = node
    }
  }
  return best
}

/** 链路点亮的 class（同时打在节点承托线与贝塞尔连线上，样式见 style.css） */
const CHAIN_CLASS = 'mm-chain-hot'

/**
 * 从某个节点出发，收集「它自己 → 根」整条链路上的所有元素：
 *   · 各级节点的承托线（`g.markmap-node`，含 hover 的那个）
 *   · 连接父子节点的贝塞尔连线（`path.markmap-link`）
 * markmap 给连线打的 `data-path` 记的是**子节点**的 path（见其 renderData 的
 * `.attr("data-path", r => r.target.state.path)`），所以按「当前 path」就能取到它到父级那段。
 * path 形如 "1.2.3.4"，逐段去掉尾巴即为祖先。
 */
function collectChain(svg, node) {
  const chain = []
  if (!svg || !node) return chain
  let path = node.getAttribute('data-path') || ''
  while (path) {
    const g = findNodeByPath(svg, path)
    if (g) chain.push(g)
    const link = svg.querySelector(`path.markmap-link[data-path="${path}"]`)
    if (link) chain.push(link)
    const cut = path.lastIndexOf('.')
    path = cut > 0 ? path.slice(0, cut) : ''
  }
  return chain
}

/**
 * 承托线交互的一次性绑定 —— **容器级事件委托**。
 * ⛔ 绝不能改成"给每个 node/line 单独 addEventListener"：markmap 每次重绘都会销毁
 *   重建这些元素，监听器当场失效（这正是 v76.43/v76.44 两轮"点了没反应"的机制来源之一）。
 * 绑在 #mindmap-container 而不是 <svg> 上：容器在整个页面生命周期里只此一个，
 *   而 <svg> 在「无记录留白 / 切日期重建」时会被换掉 —— 绑容器的存活面更大。
 */
function bindPanWindowListeners(container) {
  if (typeof window === 'undefined' || panEndCleanups.has(container)) return
  const endPan = panEndHandlers.get(container)
  if (!endPan) return
  window.addEventListener('pointerup', endPan, true)
  window.addEventListener('pointercancel', endPan, true)
  window.addEventListener('blur', endPan)
  panEndCleanups.set(container, () => {
    window.removeEventListener('pointerup', endPan, true)
    window.removeEventListener('pointercancel', endPan, true)
    window.removeEventListener('blur', endPan)
    panEndCleanups.delete(container)
  })
}

function ensureNodeInteraction(container) {
  if (container.__mmNodeBound) {
    bindPanWindowListeners(container)
    return
  }
  container.__mmNodeBound = true

  const clearHover = () => {
    const prev = hoveredNodes.get(container)
    if (prev) {
      for (const el of prev) el.classList.remove(CHAIN_CLASS)
      hoveredNodes.delete(container)
    }
  }

  // ① 悬停承托线（文字或图片的都一样）→ **整条链路一起膨胀**：
  //    本节点承托线 + 它到父级的贝塞尔连线 + 各级祖先分支线（iOS 风格 Single Branch Traceback）。
  //    视觉加粗完全交给 CSS（只写 stroke-width，绝不写 stroke —— 保持分支原生色）。
  container.addEventListener('mouseover', (e) => {
    const svg = container.querySelector('svg')
    if (!svg || svg.classList.contains('mm-custom-layout')) return
    const node = nodeOfPointer(container, e)
    if (!node) return
    const chain = collectChain(svg, node)
    if (!chain.length) return
    const prev = hoveredNodes.get(container)
    if (prev && prev.length === chain.length && prev[0] === chain[0]) return // 同一条链路，别反复擦写
    clearHover()
    for (const el of chain) el.classList.add(CHAIN_CLASS)
    hoveredNodes.set(container, chain)
  })
  // ② **移出即清（零延迟）**：不再判断"新位置是不是还有线"——
  //    多等一拍去判定，正是"鼠标快速滑动时高亮黏着不走"的根源。
  //    真有新目标的话，紧随其后的 mouseover 会在同一帧里立刻重新点亮，肉眼看不到闪烁。
  container.addEventListener('mouseout', clearHover)
  container.addEventListener('mouseleave', clearHover)

  // ② v76.47 右键全容器接管：思维导图内右键 = 「直接跳转定位」，复制统一走 Ctrl+C —— 二者彻底解耦，
  //    绝不弹任何冲突菜单。凡命中节点（文字 / 承托线 / 图片都算，nodeOfPointer 已按整摞元素兜底）
  //    且能解析出记录 → 跳转；命中空白（SVG 背景）→ 只吞菜单不跳转。
  container.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const node = nodeOfPointer(container, e)
    if (!node) return
    const svg = container.querySelector('svg')
    const directRec = e.target && e.target.closest ? e.target.closest('[data-rec]') : null
    const recId = (directRec && directRec.getAttribute('data-rec')) ||
      (svg ? resolveRecordIdFromPath(svg, node.getAttribute('data-path') || '') : '')
    if (!recId || typeof jumpHandler !== 'function') return
    jumpHandler(recId, 'edit')
  })

  // ③ v76.47 划选跨节点隔离（防串台）—— ⛔ 必须挂 **document 捕获阶段**：
  //    d3-zoom 会在 svg 上 mousedown 时 stopImmediatePropagation（防原生文本选择），
  //    挂在容器的冒泡监听**永远收不到 mousedown**（v76.47 首轮运行时实测：合成事件到
  //    fo、容器 class 纹丝不动）。capture 在 target 之前跑，d3 拦不住。
  //    逻辑：mousedown 落在某节点的文字区 → 容器挂 .mm-sel-lock（CSS 据此把**其它**
  //    foreignObject 全部 user-select:none，只放行源节点），划出源节点边界即截断；
  //    锁保留到下一次 mousedown（选区做好后 CSS 变化不吞已成立的选区，Ctrl+C 照常复制）。
  if (!ensureNodeInteraction.__docSelBound) {
    ensureNodeInteraction.__docSelBound = true
    document.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      // v76.70 靶点1：原实现写死 `#mindmap-container`（今日复盘）→ 历史回顾页从不加锁，
      //   于是在历史页划词会把整片相邻节点拉蓝（实测图1）。这里改成**认容器**：
      //   事件落在哪个导图容器里，就锁哪个。
      const t = e.target
      const host = t && t.closest ? t.closest('#mindmap-container, #history-mindmap-container') : null
      // 先把所有导图容器上的旧锁清干净（避免上一个容器残留 mm-sel-lock）
      for (const c of document.querySelectorAll('.mm-sel-lock')) {
        if (c !== host) c.classList.remove('mm-sel-lock')
      }
      if (!host) return
      host.classList.remove('mm-sel-lock')
      const prevSrc = host.querySelector('foreignObject.mm-sel-src')
      if (prevSrc) prevSrc.classList.remove('mm-sel-src')
      const fo = t.closest('foreignObject')
      if (!fo) return
      host.classList.add('mm-sel-lock')
      fo.classList.add('mm-sel-src')
    }, true)
  }

  // v76.70 靶点1：Range 层兜底 —— 划词过程中一旦有端点逃出沙盒，立刻夹回去。
  //   只在"拖动划词"这一段生效（activeSelSandbox 由 pointerdown 置、pointerup 清），
  //   所以不会拖慢平时的选区操作。
  if (!ensureNodeInteraction.__selClampBound) {
    ensureNodeInteraction.__selClampBound = true
    document.addEventListener('selectionchange', () => {
      if (!activeSelSandbox) return
      clampSelectionTo(activeSelSandbox)
    })
  }

  // ④ v76.66 靶点2：**任何**落在节点上的点击都把焦点交给该分支。
  //    ⛔ 必须挂 capture：markmap 的折叠圆圈自带 click 处理器，而 d3-zoom 会在指针路径上做
  //       stopImmediatePropagation —— capture 在 target 之前跑，才拦得住（v76.47 同类教训）。
  //    ⛔ v76.65 的缺陷：只认 `g.markmap-node > circle` 太窄 —— 用户点节点**文字/外框**时
  //       activeBranch 恒为空，右上角 ＋/－ 因此**静默瘫痪**。改用 nodeOfPointer 兜底，
  //       圆圈 / 文字（foreignObject）/ 承托线 三类命中全部算数。
  const isUnderlineClick = (e, node) => {
    const t = e && e.target
    if (!t || !t.closest) return false
    if (t.closest('.mm-fold-btn, .mm-fold-wrap, g.markmap-node > circle, .mm-image, .mm-file-chip, a, code')) return false
    if (t.closest('line.mm-node-hit, g.markmap-node > line')) return true
    if (t.closest('.mm-text, .mm-branch, p, pre')) return false
    if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      const line = node && node.querySelector('line')
      if (line) {
        const lb = line.getBoundingClientRect()
        if (Math.abs((lb.top + lb.bottom) / 2 - e.clientY) <= 10 && e.clientX >= lb.left - 12 && e.clientX <= lb.right + 12) {
          return true
        }
      }
      if (typeof document.elementsFromPoint === 'function') {
        try {
          const stack = document.elementsFromPoint(e.clientX, e.clientY) || []
          for (const el of stack) {
            if (el && el.closest && el.closest('line.mm-node-hit, g.markmap-node > line')) return true
          }
        } catch { /* 忽略坐标超界异常 */ }
      }
    }
    return false
  }

  container.addEventListener('click', (e) => {
    const t = e.target
    const foldBtn = t && t.closest ? t.closest('.mm-fold-btn') : null
    if (foldBtn) {
      e.preventDefault()
      e.stopPropagation()
      const wrapEl = foldBtn.closest('.mm-fold-wrap')
      if (wrapEl) toggleMindmapNodeFold(container, wrapEl)
      return
    }
    const foldWrap = t && t.closest && !t.closest('.mm-image, .mm-file-chip, a, code') ? t.closest('.mm-fold-wrap') : null
    if (foldWrap) {
      const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        const node = nodeOfPointer(container, e)
        const path = node ? node.getAttribute('data-path') || '' : ''
        if (path) setActiveBranch(container, path)
        e.stopPropagation()
        toggleMindmapNodeFold(container, foldWrap)
        return
      }
    }
    const node = nodeOfPointer(container, e)
    if (!node) return
    const path = node.getAttribute('data-path') || ''
    if (!path) return
    setActiveBranch(container, path)
    // v76.66 靶点3：只有「点折叠圆圈 = 展开/收起」才动镜头，且**无条件**平滑居中。
    //   ⛔ 别给"点文字"也居中：那会和划选复制抢镜头（.mm-sel-lock 那套是划选用途）。
    const isFold = !!(t && t.closest && t.closest('g.markmap-node > circle'))
    if (!isFold) {
      if (e.button && e.button !== 0) return
      const st = panState.get(container)
      const lp = typeof lastPanGesture !== 'undefined' ? lastPanGesture.get(container) : null
      const wasPanning = Boolean((st && st.panning) || (lp && lp.panning && Date.now() - lp.ts < 250))
      const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
      const hasSel = Boolean(sel && !sel.isCollapsed && sel.toString().trim())
      if (!wasPanning && !hasSel && isUnderlineClick(e, node)) {
        const svg = container.querySelector('svg')
        const recId = svg ? resolveRecordIdFromPath(svg, path) : ''
        if (recId && typeof jumpHandler === 'function') {
          jumpHandler(recId, 'locate')
        }
      }
      return
    }
    userInteracted.add(container)
    const mmNow = instances.get(container)
    const rootNow = (mmNow && mmNow.state && mmNow.state.data) || currentRoots.get(container)
    // v1.0：仅手动点击分支折叠圆圈短暂开启 __allowManualAnim（150ms），绝不泄漏给 100ms _observer
    const foldAnimMs = rootNow && visibleNodeCount(rootNow) > 60 ? 0 : 150
    if (mmNow && mmNow.options) {
      const prevDur = mmNow.options.duration || MM_ANIM_MS
      mmNow.options.duration = foldAnimMs
      mmNow.__allowManualAnim = foldAnimMs > 0
      setTimeout(() => {
        if (mmNow) mmNow.__allowManualAnim = false
        if (mmNow && mmNow.options) mmNow.options.duration = prevDur
      }, 90)
    }
    scheduleDoubleRafFit(container, () => {
      syncNodeHitLanes(container)
      fitVisualCentroid(container, { durationMs: foldAnimMs })
    })
  }, true)

  container.addEventListener('wheel', () => {
    userInteracted.add(container)
    const activeSvg = container && typeof container.querySelector === 'function' ? container.querySelector('svg') : null
    if (activeSvg) lastZoomTargets.delete(activeSvg)
  }, { passive: true, capture: true })

  // ⑤ v76.68 靶点2：画布平移 vs 文字划选 精准解耦。
  //    病根：节点正文是 <foreignObject> 里的**真实文本**，按住左键拖动画布会顺手划出
  //    一大片蓝底选区，与 d3-zoom 的平移手势正面冲突。
  //    用**位移阈值**判定意图：≤ PAN_SLOP(4px) 视为"划词/点击"（放行原生选区，复制照旧）；
  //    一旦超过 4px 就判定为"平移画布"→ 立即清空已有选区，并在拖动期间持续抑制新建选区。
  //    ⛔ 用 **pointer 事件**而不是 mousedown：d3-zoom 在 svg 的 mousedown 上会
  //       stopImmediatePropagation（v76.47 实测），mousedown 会被它吞掉；pointerdown
  //       在 mousedown 之前派发，且是另一种事件类型，吞不到。
  //    ⛔⛔ v76.69 修复（v76.68 的回归）：**必须先判事件源**！
  //       v76.68 只看位移，于是"在正文里划词"（位移必然 > 4px）也被判成平移画布，
  //       每帧 removeAllRanges() 把刚划出的选区清掉 —— 正文彻底无法划选复制。
  //       现在按**起点落点**分流：
  //         起点在正文（isTextTarget）→ ① 本手势全程**永不碰选区**；
  //                                    ② capture 阶段 stopPropagation 把它拦在 <svg> 之前，
  //                                       不让 d3-zoom 抢先启动平移（**mousedown 也要拦** ——
  //                                       d3-zoom 监听的是 mousedown 而不是 pointerdown）。
  //         起点在空白 / 骨架 → 才走 4px 阈值 + 清选区那套（保持 v76.68 的防误选）。
  //    ⛔ 非文本起点时仍然只清选区、**绝不 preventDefault / stopPropagation** ——
  //       否则 d3-zoom 的平移也一起没了。
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; if (typeof lastPanGesture !== 'undefined') lastPanGesture.delete(container)
    const isTextTarget = isTextHit(e.target)
    const activeSvg = container && typeof container.querySelector === 'function' ? container.querySelector('svg') : null
    const z = activeSvg && activeSvg.__zoom
    panState.set(container, { x: e.clientX, y: e.clientY, zoomX: z ? z.x : 0, zoomY: z ? z.y : 0, panning: false, isTextTarget })
    if (isTextTarget) {
      // v76.70 靶点1：锁定"划选沙盒" = 本次手势所在的 foreignObject（折叠按钮不启沙盒）
      const t = e.target
      activeSelSandbox = (t && t.closest && !t.closest('.mm-fold-btn') && t.closest('foreignObject')) || null
      e.stopPropagation() // 交还给浏览器原生划选
    } else {
      activeSelSandbox = null
    }
  }, true)
  // d3-zoom 监听的是 mousedown（不是 pointerdown）→ 文本起点时补一道同款拦截
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return
    const st = panState.get(container)
    if (st && st.isTextTarget) e.stopPropagation()
  }, true)
  container.addEventListener('pointermove', (e) => {
    const st = panState.get(container)
    if (!st) return
    if (st.isTextTarget) return // ⛔ 起点在正文 → 本手势全程不干预选区
    if (!st.panning) {
      if (Math.abs(e.clientX - st.x) <= PAN_SLOP && Math.abs(e.clientY - st.y) <= PAN_SLOP) return
      st.panning = true // 跨过阈值：本次手势认定为平移画布
      if (typeof userInteracted !== 'undefined') userInteracted.add(container)
    }
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
    if (sel && !sel.isCollapsed && typeof sel.removeAllRanges === 'function') sel.removeAllRanges()
  }, true)
  const endPan = (ev) => {
    const st = panState.get(container)
    if (st) {
      const activeSvg = container && typeof container.querySelector === 'function' ? container.querySelector('svg') : null
      const z = activeSvg && activeSvg.__zoom
      const movedPointer = ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number'
        ? (Math.abs(ev.clientX - st.x) > PAN_SLOP || Math.abs(ev.clientY - st.y) > PAN_SLOP)
        : false
      const movedZoom = z ? (Math.abs((z.x || 0) - st.zoomX) > 1 || Math.abs((z.y || 0) - st.zoomY) > 1) : false
      if (typeof lastPanGesture !== 'undefined') lastPanGesture.set(container, { panning: Boolean(st.panning || (!st.isTextTarget && (movedPointer || movedZoom))), ts: Date.now() })
      panState.delete(container)
      activeSelSandbox = null
    } else if (activeSelSandbox && container.contains(activeSelSandbox)) {
      activeSelSandbox = null
    }
  }
  panEndHandlers.set(container, endPan)
  bindPanWindowListeners(container)

  // ③ 进图 / 移动时补同步（节流 200ms）：命中带几何落后一帧也能及时纠正
  container.addEventListener('mouseenter', () => syncNodeHitLanes(container))
  container.addEventListener('mousemove', () => {
    const t = laneSyncAt.get(container) || 0
    if (Date.now() - t < 200) return
    laneSyncAt.set(container, Date.now())
    syncNodeHitLanes(container)
  })
}

export function refitMindmap(container) {
  const markmap = container && instances.get(container)
  if (!markmap) return
  userInteracted.delete(container)
  const svgEl =
    (markmap && markmap.svg && typeof markmap.svg.node === 'function' ? markmap.svg.node() : null) ||
    container.querySelector('svg:not([data-mm-stale="1"])')
  if (!svgEl || !svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    pendingFitOnShow.add(container)
    return
  }
  const applyRefitNow = (curSvg) => {
    lastZoomTargets.delete(curSvg)
    const info = layoutInfo.get(container)
    if (fitVisualCentroid(container, { durationMs: 0 })) {
      return
    }
    if (info && info.expanded) {
      fitExpanded(markmap, info.preset, { durationMs: 0 })
    } else if (!fitExpanded(markmap, { marginRatio: 0.04, centerBias: 0.5, fitRatio: 0.92 }, { durationMs: 0 })) {
      try { markmap.fit() } catch (err) { /* 忽略异常 */ }
    }
  }
  const runRefit = () => {
    const curSvg = container.querySelector('svg')
    if (curSvg && curSvg.style && curSvg.style.opacity === '0') curSvg.style.opacity = '1'
    if (!curSvg || !curSvg.isConnected || curSvg.clientWidth <= 0 || curSvg.clientHeight <= 0) {
      pendingFitOnShow.add(container)
      return
    }
    if (hasDegenerateRects(curSvg, markmap) && typeof markmap.renderData === 'function') {
      const genNow = centerGenMap.get(container) || 0
      withStaticDuration(markmap, () => markmap.renderData())
        .then(() => {
          if (centerGenMap.get(container) !== genNow || userInteracted.has(container)) return
          scheduleLaneSync(container)
          scheduleDoubleRafFit(container, () => {
            if (centerGenMap.get(container) !== genNow || userInteracted.has(container)) return
            syncNodeHitLanes(container)
            applyRefitNow(curSvg)
            settledCenterGenMap.set(container, genNow)
          })
        })
        .catch(() => {})
      return
    }
    applyRefitNow(curSvg)
  }
  cancelPendingCenter(container)
  const centerGen = centerGenMap.get(container) || 0
  const waitMs = Math.max(0, (lastDataAnimEndMap.get(container) || 0) - Date.now())
  if (waitMs <= 0) {
    // v1.0：refitMindmap 首帧同步立即归位，消除额外双 rAF 延迟
    if (centerGenMap.get(container) === centerGen && !userInteracted.has(container)) {
      runRefit()
      settledCenterGenMap.set(container, centerGen)
    }
  } else {
    const tid = setTimeout(() => {
      if (centerGenMap.get(container) !== centerGen || userInteracted.has(container)) return
      scheduleDoubleRafFit(container, () => {
        if (centerGenMap.get(container) !== centerGen || userInteracted.has(container)) return
        runRefit()
        settledCenterGenMap.set(container, centerGen)
      })
    }, waitMs)
    pendingCenterTimerMap.set(container, tid)
  }
}

/** v76.65：按 markmap 的同一规则（先序自增 id，path = 父 path + '.' + id，根为 "1"）建 path→数据节点表 */
function buildPathIndex(root) {
  const map = new Map()
  let id = 0
  const walk = (node, parentPath) => {
    id += 1
    const path = parentPath ? parentPath + '.' + id : String(id)
    map.set(path, node)
    for (const ch of node.children || []) walk(ch, path)
  }
  walk(root, '')
  return map
}

/**
 * v76.65 靶点3：某节点子树「当前可见到第几层」（相对自身，0 = 自身折叠、子级全隐藏）。
 * 递推：自身被 fold → 0；否则 1 + 子级中的最大值（无子级 → 0）。
 * 刻意从**数据实况**推导、而不是记住一个数字 —— 这样用户先手点圆圈展开/收起过，
 * ＋/－ 的起点也不会错位（不会出现"刚展开又被它折叠回去"）。
 */
function visibleDepth(node) {
  if (!node || (node.payload && node.payload.fold)) return 0
  const kids = node.children || []
  if (!kids.length) return 0
  let best = 0
  for (const k of kids) best = Math.max(best, visibleDepth(k))
  return 1 + best
}

/** v76.65：子树最大相对深度（钳制 ＋ 的上限） */
function subtreeMaxDepth(node) {
  const kids = node.children || []
  if (!kids.length) return 0
  let best = 0
  for (const k of kids) best = Math.max(best, subtreeMaxDepth(k))
  return 1 + best
}

/** v76.65 靶点3：把「某节点子树」按相对深度 D 重设折叠（相对深度 >= D 的节点折叠） */
function applyBranchDepth(node, D) {
  const walk = (n, d) => {
    n.payload = { ...(n.payload || {}), fold: d >= D }
    for (const ch of n.children || []) walk(ch, d + 1)
  }
  walk(node, 0)
}

/** v76.65：取节点纯文本（供状态提示/按钮 title） */
function nodeLabel(node) {
  const rawTxt = String((node && node.content) || '').replace(/<[^>]*>/g, '')
  const plain = typeof decodeEntities === 'function' ? decodeEntities(rawTxt) : rawTxt
  return plain.replace(/\s+/g, ' ').trim().slice(0, 24) || tr('mindmap.defaultBranchLabel')
}

/** v76.65 靶点3：查询当前活跃分支状态（供按钮禁用态 / 提示文案） */
export function getActiveBranchState(container) {
  const root = container && currentRoots.get(container)
  if (!root) return null
  const act = container && activeBranches.get(container)
  const path = act && act.path
  if (!path) return { hasActive: false }
  const node = buildPathIndex(root).get(path)
  if (!node) return { hasActive: false }
  return { hasActive: true, label: nodeLabel(node), depth: visibleDepth(node), maxDepth: subtreeMaxDepth(node) }
}

/**
 * v76.65 靶点3：对「当前活跃分支」逐级展开 / 收起（**不再触发全树重置**）。
 * @param {HTMLElement} container
 * @param {number} dir 正数=向下展开一级，负数=收起一级
 * @returns {{ok:boolean, reason?:string, depth?:number, maxDepth?:number, label?:string}}
 */
export function expandActiveBranch(container, dir) {
  const markmap = container && instances.get(container)
  const root = container && currentRoots.get(container)
  if (!markmap || !root) return { ok: false, reason: 'no-map' }
  const act = container && activeBranches.get(container)
  const path = act && act.path
  if (!path) return { ok: false, reason: 'no-active' }
  const node = buildPathIndex(root).get(path)
  if (!node) return { ok: false, reason: 'no-node' }

  const maxD = subtreeMaxDepth(node)
  const cur = visibleDepth(node)
  const next = Math.max(0, Math.min(cur + (dir > 0 ? 1 : -1), maxD))
  const label = nodeLabel(node)
  if (next === cur) {
    return { ok: false, reason: dir > 0 ? 'max' : 'min', depth: cur, maxDepth: maxD, label }
  }

  applyBranchDepth(node, next)
  applyAnimMs(markmap, root)
  const op = (async () => {
    await withStaticDuration(markmap, () => markmap.setData(root)).catch((err) => {
      console.warn('[mindmap] 分支层级转场被中断，已忽略（不影响操作）:', (err && err.type) || err)
    })
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve() }
      const t = setTimeout(done, 60)
      requestAnimationFrame(() => requestAnimationFrame(done))
    })
    syncNodeHitLanes(container)
    const svgNow = container.querySelector('svg')
    if (svgNow) lastZoomTargets.delete(svgNow)
    if (!fitVisualCentroid(container, { durationMs: 0 })) centerOnSubtree(container, path)
  })()
  return { ok: true, depth: next, maxDepth: maxD, label, op }
}

/**
 * v76.67 靶点2：**只记录**活跃分支，不再往节点上挂任何 class。
 * 起因：v76.65/v76.66 给节点内容 div 挂 .mm-active 紫色外框做激活提示，但
 *   "重置分支 / 刷新视图 / 点「全部」"等路径上存在清理盲区 → 节点上常驻残留紫框。
 * 用户裁定：**激活状态只保留数据层记录，界面不做任何侵入式渲染**，
 *   彻底还原 markmap 原生的彩色线条与分支圆圈。
 * ⛔ 不要再往这里加任何改节点样式的 DOM 代码；＋/－ 只依赖 activeBranches 里的 path。
 */
function setActiveBranch(container, path) {
  activeBranches.set(container, { path })
}

/**
 * v76.66 靶点2：按「分支名」把某个节点注册为活跃分支（供顶部标签药丸联动）。
 * 起因：v76.65 只认"点折叠圆圈"，用户点标签药丸或在导图里点文字时 activeBranch 恒空，
 *   右上角 ＋/－ 因此静默瘫痪。药丸点击后调本函数，＋/－ 立刻可用。
 *
 * 匹配口径：只认「分支级」节点（有子节点），避免命中同名的叶子记录；
 *   节点纯文本 === label 优先（100），startsWith(70)，被包含(50)，取最高分。
 * @param {HTMLElement} container
 * @param {string} label 分支名（如 "MySQL"）
 * @returns {boolean} 是否找到并注册成功
 */
export function setActiveBranchByLabel(container, label) {
  const root = container && currentRoots.get(container)
  if (!root) return false
  const want = String(label || '').trim()
  if (!want) return false
  const wantVariants = [...new Set([want, tTag(want), tCategory(want)].filter(Boolean))]
  let bestPath = ''
  let bestScore = -1
  for (const [path, node] of buildPathIndex(root)) {
    if (!(node.children || []).length) continue // 只认分支级节点
    const txt = nodeLabel(node)
    if (!txt) continue
    let score = -1
    for (const w of wantVariants) {
      if (txt === w) score = Math.max(score, 100)
      else if (txt.startsWith(w)) score = Math.max(score, 70)
      else if (w.startsWith(txt)) score = Math.max(score, 50)
    }
    if (score > bestScore) {
      bestScore = score
      bestPath = path
    }
  }
  if (!bestPath) return false
  setActiveBranch(container, bestPath)
  return true
}

/**
 * v76.70 靶点2：把**整棵可视树**的包围盒自适应地摆到视口正中。
 *
 * 与 centerOnSubtree（面向"某个分支"的局部偏置平移）互补：这个面向
 *   · 节点不多的稀疏视图（如周视图），和
 *   · 点击顶部药丸筛选后的结果树。
 * 公式按实施规范：
 *   scale = min(vw*0.82 / bboxW, vh*0.80 / bboxH)，再**钳制**到 [FIT_SCALE_MIN, FIT_SCALE_MAX]；
 *   然后把包围盒中心推到视口物理中心 (vw/2, vh/2)，两侧留出均匀边距。
 * ⚠️ 坐标全走**屏幕坐标**（与 centerOnSubtree 同一套换算，避免 markmap 用户空间口径不一致）。
 * @returns {boolean} 是否成功应用
 */
/**
 * v1.0：「抓重点」分级包围盒静态居中。
 * - 稀疏树（<= MM_FULLFIT_MAX_NODES）且存在纯装饰性 depth=0 空根桩时：
 *   优先框选 depth>=2（实质内容）+ depth===1（分类/标签）的联合包围盒，
 *   允许左侧装饰根桩自然靠左甚至让出左边缘；若仍过宽，回退聚焦 B_content 确保 100% 不裁切。
 * - 密集树（> MM_FULLFIT_MAX_NODES）：框选全树可见节点留对称边距，并按 B_content 做右边缘防溢出夹紧。
 */
function fitSmartFocus(container, opts = {}) {
  const svgEl = container && container.querySelector('svg')
  const markmap = container && instances.get(container)
  if (!svgEl || !markmap) return false
  if (!svgEl.isConnected || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    return false
  }
  const svgRect = svgEl.getBoundingClientRect()
  const vw = svgEl.clientWidth || svgRect.width
  const vh = svgEl.clientHeight || svgRect.height
  if (!vw || !vh) return false

  const zoom = svgEl.__zoom
  const curK = (zoom && zoom.k) || 1
  const curX = (zoom && zoom.x) || 0
  const curY = (zoom && zoom.y) || 0

  const emptyBox = () => ({ x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity, count: 0 })
  const addBounds = (b, x1, y1, x2, y2) => {
    if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2) || x2 <= x1 || y2 <= y1) return
    if (x1 < b.x1) b.x1 = x1
    if (y1 < b.y1) b.y1 = y1
    if (x2 > b.x2) b.x2 = x2
    if (y2 > b.y2) b.y2 = y2
    b.count++
  }
  const validBox = (b) => b && b.count > 0 && isFinite(b.x1) && b.x2 > b.x1 && b.y2 > b.y1
  const unionBox = (a, b) => {
    if (!validBox(a)) return b
    if (!validBox(b)) return a
    return {
      x1: Math.min(a.x1, b.x1),
      y1: Math.min(a.y1, b.y1),
      x2: Math.max(a.x2, b.x2),
      y2: Math.max(a.y2, b.y2),
      count: a.count + b.count
    }
  }

  // 优先读取 markmap _relayout() 已算好的用户空间矩形 state.rect（不受 D3 异步帧影响），缺失时再退回屏幕矩形反算
  const nodes = [...svgEl.querySelectorAll('g.markmap-node[data-path]')]
  if (!nodes.length) return false
  let minDepth = Infinity
  const items = []
  for (const g of nodes) {
    const dAttr = g.getAttribute('data-depth')
    const stateDepth = g.__data__ && g.__data__.state && typeof g.__data__.state.depth === 'number'
      ? g.__data__.state.depth
      : null
    const depth = stateDepth != null ? stateDepth : (dAttr != null && dAttr !== '' ? Number(dAttr) : 1)
    if (depth < minDepth) minDepth = depth

    const fo = g.querySelector('foreignObject')
    const stRect = g.__data__ && g.__data__.state && g.__data__.state.rect
    let ux1, uy1, ux2, uy2
    if (stRect && isFinite(stRect.x) && isFinite(stRect.y) && stRect.width > 0 && stRect.height > 0) {
      ux1 = stRect.x
      uy1 = stRect.y
      ux2 = stRect.x + stRect.width
      uy2 = stRect.y + stRect.height
    } else {
      const box = fo || g
      const r = box.getBoundingClientRect()
      if (!r || (!r.width && !r.height)) continue
      ux1 = (r.left - svgRect.left - curX) / curK
      uy1 = (r.top - svgRect.top - curY) / curK
      ux2 = (r.right - svgRect.left - curX) / curK
      uy2 = (r.bottom - svgRect.top - curY) / curK
    }
    items.push({ g, fo, depth, ux1, uy1, ux2, uy2 })
  }
  if (!items.length) return false

  const bAll = emptyBox()
  const bDepth1 = emptyBox()
  const bDepth2Plus = emptyBox()
  let hasDecorativeRoot = false

  for (const it of items) {
    if (it.depth === minDepth) {
      const txt = String((it.fo && it.fo.textContent) || '').trim()
      if (!it.g.querySelector('.mm-branch') && !txt) hasDecorativeRoot = true
    }
    addBounds(bAll, it.ux1, it.uy1, it.ux2, it.uy2)
    if (it.depth === minDepth + 1) {
      addBounds(bDepth1, it.ux1, it.uy1, it.ux2, it.uy2)
    } else if (it.depth >= minDepth + 2) {
      addBounds(bDepth2Plus, it.ux1, it.uy1, it.ux2, it.uy2)
    }
  }
  if (!validBox(bAll)) return false

  const root = (markmap.state && markmap.state.data) || currentRoots.get(container)
  const isSparse = !root || visibleNodeCount(root) <= MM_FULLFIT_MAX_NODES
  const bContent = validBox(bDepth2Plus) ? bDepth2Plus : (validBox(bDepth1) ? bDepth1 : bAll)
  const bFocus = validBox(bDepth2Plus) ? unionBox(bDepth2Plus, bDepth1) : (validBox(bDepth1) ? bDepth1 : bAll)
  let targetBox = bAll
  if ((isSparse || hasDecorativeRoot) && hasDecorativeRoot && validBox(bFocus)) {
    targetBox = bFocus
  }

  const padX = Math.max(12, vw * 0.06)
  const padY = Math.max(12, vh * 0.08)
  const availW = Math.max(40, vw - padX * 2)
  const availH = Math.max(40, vh - padY * 2)

  const calcFit = (box) => {
    const wUser = box.x2 - box.x1
    const hUser = box.y2 - box.y1
    const rawScale = Math.min(availW / Math.max(1, wUser), availH / Math.max(1, hUser))
    const k = Math.max(SAFE_MIN_SCALE, Math.min(rawScale, FIT_SCALE_MAX))
    const cxUser = (box.x1 + box.x2) / 2
    const cyUser = (box.y1 + box.y2) / 2
    return { k, wUser, hUser, cxUser, cyUser }
  }

  let fit = calcFit(targetBox)
  if (targetBox !== bContent && validBox(bContent)) {
    const estTx = vw / 2 - fit.k * fit.cxUser
    const estLeft = fit.k * bContent.x1 + estTx
    const estRight = fit.k * bContent.x2 + estTx
    if (fit.k * fit.wUser > availW + 1 || estLeft < padX - 1 || estRight > vw - padX + 1) {
      fit = calcFit(bContent)
    }
  }

  let k = fit.k
  let cxRef = fit.cxUser
  if (validBox(bContent)) {
    const cWUser = bContent.x2 - bContent.x1
    if (k * cWUser > availW) {
      k = Math.max(0.24, Math.min(k, availW / Math.max(1, cWUser)))
      cxRef = (bContent.x1 + bContent.x2) / 2
    }
  }

  let tx = vw / 2 - k * cxRef
  let ty = vh / 2 - k * fit.cyUser

  if (validBox(bContent)) {
    const cW = k * (bContent.x2 - bContent.x1)
    const cH = k * (bContent.y2 - bContent.y1)
    if (cW <= availW) {
      if (k * bContent.x1 + tx < padX) tx = padX - k * bContent.x1
      if (k * bContent.x2 + tx > vw - padX) tx = vw - padX - k * bContent.x2
    } else {
      tx = Math.min(tx, vw - padX - k * bContent.x2)
    }
    if (cH <= availH) {
      if (k * bContent.y1 + ty < padY) ty = padY - k * bContent.y1
      if (k * bContent.y2 + ty > vh - padY) ty = vh - padY - k * bContent.y2
    } else {
      // 多分支高树（历史导图全展开等）：顶部标签与第一条分支锚定在 padY 附近，避免顶出画布上方
      const topBox = validBox(bFocus) ? bFocus : bContent
      const topY = Math.min(topBox.y1, bContent.y1)
      ty = padY - k * topY
    }
  }

  k = Math.round(k * 50) / 50
  tx = Math.round(tx)
  ty = Math.round(ty)
  const next = zoomIdentity.translate(tx, ty).scale(k)
  const durationMs = typeof opts.durationMs === 'number' ? opts.durationMs : 0
  return animateZoomTo(markmap, svgEl, next, durationMs)
}

/**
 * v1.0：鼠标悬停导图节点时，按方向键（dir > 0 展开 / dir < 0 折叠）幂等折叠或展开。
 * 优先级：① 节点内「展开全文」(.mm-fold-wrap) → ② 分支子节点折叠状态(payload.fold)。
 */
export function handleMindmapArrowFold(container, clientX, clientY, dir) {
  const svg = container && container.querySelector('svg')
  const markmap = container && instances.get(container)
  if (!svg || !markmap || !svg.isConnected) return false
  const hitEl = (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function')
    ? document.elementFromPoint(clientX, clientY)
    : null
  let node = nodeOfPointer(container, { target: hitEl, clientX, clientY })
  if (!node && typeof clientX === 'number' && typeof clientY === 'number') {
    const sr = svg.getBoundingClientRect()
    if (clientX >= sr.left && clientX <= sr.right && clientY >= sr.top && clientY <= sr.bottom) {
      let bestDist = 16
      for (const cand of svg.querySelectorAll('g.markmap-node[data-path]')) {
        const boxEl = cand.querySelector('foreignObject') || cand.querySelector('line') || cand
        const r = boxEl.getBoundingClientRect()
        if (!r || (!r.width && !r.height)) continue
        const dx = clientX < r.left ? r.left - clientX : (clientX > r.right ? clientX - r.right : 0)
        const dy = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0)
        const dist = Math.hypot(dx, dy)
        if (dist <= bestDist) {
          bestDist = dist
          node = cand
        }
      }
    }
  }
  if (!node) {
    const prev = hoveredNodes.get(container)
    if (prev && prev[0] && prev[0].isConnected) node = prev[0]
  }
  if (!node) return false
  lastZoomTargets.delete(svg)

  const wrapEl = node.querySelector('.mm-fold-wrap')
  if (wrapEl) {
    const collapsed = wrapEl.classList.contains('is-collapsed')
    if ((dir > 0 && collapsed) || (dir < 0 && !collapsed)) {
      toggleMindmapNodeFold(container, wrapEl)
      return true
    }
  }

  const path = node.getAttribute('data-path') || ''
  const root = (markmap.state && markmap.state.data) || currentRoots.get(container)
  const dataNode = path && root ? buildPathIndex(root).get(path) : null
  if (dataNode && Array.isArray(dataNode.children) && dataNode.children.length > 0) {
    const curFold = Boolean(dataNode.payload && dataNode.payload.fold)
    if ((dir > 0 && curFold) || (dir < 0 && !curFold)) {
      dataNode.payload = { ...(dataNode.payload || {}), fold: dir < 0 }
      setActiveBranch(container, path)
      userInteracted.add(container)
      withStaticDuration(markmap, () => markmap.setData(root))
        .then(() => {
          scheduleLaneSync(container)
          scheduleDoubleRafFit(container, () => {
            syncNodeHitLanes(container)
            fitSmartFocus(container, { durationMs: 0 })
          })
        })
        .catch(() => {})
      return true
    }
  }
  return false
}

function fitFullTree(container) {
  const opts = arguments[1] || {}
  const svgEl = container && container.querySelector('svg')
  const markmap = container && instances.get(container)
  if (!svgEl || !markmap) return false
  if (svgEl.isConnected === false || svgEl.clientWidth <= 0 || svgEl.clientHeight <= 0) {
    return false
  }
  const vw = svgEl.clientWidth
  const vh = svgEl.clientHeight
  if (!vw || !vh) return false
  const svgRect = svgEl.getBoundingClientRect()
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const g of svgEl.querySelectorAll('g.markmap-node[data-path]')) {
    const box = g.querySelector('foreignObject') || g
    const r = box.getBoundingClientRect()
    if (!r.width && !r.height) continue
    if (r.left < x1) x1 = r.left
    if (r.top < y1) y1 = r.top
    if (r.right > x2) x2 = r.right
    if (r.bottom > y2) y2 = r.bottom
  }
  if (!isFinite(x1) || x2 <= x1) return false
  const bx = x1 - svgRect.left
  const by = y1 - svgRect.top
  const bw = x2 - x1
  const bh = y2 - y1
  const zoom = svgEl.__zoom
  const curK = (zoom && zoom.k) || 1
  const rawScale = Math.min((vw * 0.82) / Math.max(1, bw / curK), (vh * 0.8) / Math.max(1, bh / curK))
  const k = Math.max(FIT_SCALE_MIN, Math.min(rawScale, FIT_SCALE_MAX)) // 安全克制钳制
  const curX = (zoom && zoom.x) || 0
  const curY = (zoom && zoom.y) || 0
  const cxUser = (bx + bw / 2 - curX) / curK
  const cyUser = (by + bh / 2 - curY) / curK
  const tx = vw / 2 - k * cxUser
  const ty = vh / 2 - k * cyUser
  const next = zoomIdentity.translate(tx, ty).scale(k)
  const defMs = typeof MM_FIT_TRANSITION_MS === 'number' ? MM_FIT_TRANSITION_MS : 320
  const durationMs = typeof opts.durationMs === 'number' ? opts.durationMs : defMs
  if (typeof animateZoomTo === 'function') return animateZoomTo(markmap, svgEl, next, durationMs)
  try {
    markmap.transition(markmap.svg).ease(easeCubicOut).call(markmap.zoom.transform, next)
  } catch {
    try { markmap.zoom.transform(select(svgEl), next) } catch { return false }
  }
  return true
}

/**
 * v76.65 靶点2：把「某节点及其子树」平滑推到视口中心（Auto-Center on Expand）。
 *
 * 坐标刻意取**屏幕坐标**而非 markmap 的用户空间：
 *   子树边界 = 该 path 及全部后代节点的 getBoundingClientRect() 并集；
 *   视口中心已知；"要平移多少" = 两者之差，直接加在当前 zoom 变换的平移分量上
 *   （d3-zoom 的 transform 即 translate(t).scale(k)，屏幕位移就是 t 的增量，与 k 无关）。
 *
 * v76.66 靶点3：**废除"已在视口内就不动"的保守判定** —— 真机验收发现展开大段笔记时画布
 *   原地装死、右侧新内容看不见。现在只要被调用就**无条件**平滑居中（调用方仅在
 *   "点折叠圆圈展开/收起"与"＋/－ 之后"调用，普通浏览不会触发，因此不会抢镜头）。
 *   仍然**只平移 + 只在装不下时温和缩小**，绝不放大。
 *
 * @param {HTMLElement} container
 * @param {string} path 目标节点 path
 * @param {{margin?:number}} [opts] 居中时四周预留的比例（默认 0.06）
 */
function centerOnSubtree(container, path, opts = {}) {
  const svgEl = container && container.querySelector('svg')
  const markmap = container && instances.get(container)
  if (!svgEl || !markmap || !path) return
  const vw = svgEl.clientWidth
  const vh = svgEl.clientHeight
  if (!vw || !vh) return
  const svgRect = svgEl.getBoundingClientRect()
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const g of svgEl.querySelectorAll('g.markmap-node[data-path]')) {
    const p = g.getAttribute('data-path') || ''
    if (p !== path && !p.startsWith(path + '.')) continue
    const box = g.querySelector('foreignObject') || g
    const r = box.getBoundingClientRect()
    if (!r.width && !r.height) continue
    if (r.left < x1) x1 = r.left
    if (r.top < y1) y1 = r.top
    if (r.right > x2) x2 = r.right
    if (r.bottom > y2) y2 = r.bottom
  }
  if (!isFinite(x1) || x2 <= x1) return
  const bx = x1 - svgRect.left
  const by = y1 - svgRect.top
  const bw = x2 - x1
  const bh = y2 - y1
  const margin = opts.margin == null ? 0.06 : opts.margin
  // v76.66 靶点3：**无条件居中**（原 v76.65 的 inside 早退会让展开长笔记时画布原地装死）
  const zoom = svgEl.__zoom
  if (!zoom || zoom.k == null) return
  let k = zoom.k
  const needW = vw * (1 - margin * 2)
  const needH = vh * (1 - margin * 2)
  if (bw > needW || bh > needH) {
    const target = Math.min(needW / Math.max(1, bw), needH / Math.max(1, bh))
    if (target < zoom.k) k = Math.max(target, 0.05) // 只在"装不下"时温和缩小，绝不放大抢镜
  }
  // 用户空间下的内容中心：pUser = (screenCenter - t) / k
  const puppx = (bx + bw / 2 - zoom.x) / zoom.k
  const puppY = (by + bh / 2 - zoom.y) / zoom.k
  const tx = vw / 2 - k * puppx
  const ty = vh / 2 - k * puppY
  const next = zoomIdentity.translate(tx, ty).scale(k)
  const defMs = typeof MM_FIT_TRANSITION_MS === 'number' ? MM_FIT_TRANSITION_MS : 320
  if (typeof animateZoomTo === 'function') {
    animateZoomTo(markmap, svgEl, next, defMs)
  } else {
    try {
      markmap.transition(markmap.svg).ease(easeCubicOut).call(markmap.zoom.transform, next)
    } catch {
      try { markmap.zoom.transform(select(svgEl), next) } catch { /* 忽略 */ }
    }
  }
}

/**
 * v54：递归计算树的最大「可展开层级」。
 * 根=0；返回值 = 最深节点的深度（如：有文字记录和图片时 = 4）。
 */
function computeMaxDepth(root) {
  let max = 0
  const walk = (node, depth) => {
    if (depth > max) max = depth
    for (const ch of node.children || []) walk(ch, depth + 1)
  }
  walk(root, 0)
  return max
}

/**
 * v54：按「展开至第 level 级」递归设置 payload.fold。
 * 深度 ≥ level 的节点折叠（其子节点隐藏）；< level 的展开。
 * level = Infinity → 全部展开；level = 1 → 只显示根+分类。
 * 每次全量重设（覆盖手动点击状态），这是全局层级控制的既定语义。
 */
function applyFoldLevel(root, level) {
  const walk = (node, depth) => {
    let fold = depth >= level
    // v1.0：「全部」默认折叠到分类/标签层（level === 2）时，若某一级分类不含二级标签、
    // 直接挂了 >= 4 条无标签裸记录，也默认折叠至分类层防裸记录铺满画布
    if (
      !fold &&
      level === 2 &&
      depth === 1 &&
      Array.isArray(node.children) &&
      node.children.length >= 4 &&
      !node.children.some((ch) => /mm-branch/.test(String((ch && ch.content) || '')) || (ch && ch.children && ch.children.length > 0))
    ) {
      fold = true
    }
    node.payload = { ...(node.payload || {}), fold }
    for (const ch of node.children || []) walk(ch, depth + 1)
  }
  walk(root, 0)
}

function hasAnyFoldedMarkmapBranch(node, depth = 0) {
  if (!node || !Array.isArray(node.children) || node.children.length === 0) return false
  if (depth >= 1 && node.payload && node.payload.fold) return true
  for (const ch of node.children) {
    if (hasAnyFoldedMarkmapBranch(ch, depth + 1)) return true
  }
  return false
}

/**
 * v54 + v1.0：查询容器当前的层级控制状态（以实际树中是否仍有折叠分支判定，与自定义布局 100% 对齐）。
 * @returns {{level:number, maxDepth:number, hasFolded:boolean}|null} 无渲染实例时返回 null
 */
export function getMindmapLevelState(container) {
  const root = container && currentRoots.get(container)
  if (!root) return null
  const maxDepth = Math.max(1, computeMaxDepth(root))
  const hasFolded = hasAnyFoldedMarkmapBranch(root, 0)
  const mem = foldLevels.get(container) ?? DEFAULT_FOLD_LEVEL
  const level = hasFolded ? Math.min(Number.isFinite(mem) ? mem : DEFAULT_FOLD_LEVEL, Math.max(1, maxDepth - 1)) : Infinity
  return { level, maxDepth, hasFolded }
}

/**
 * v54：设置展开层级并平滑重排（历史知识树层级控制器入口）。
 * level：1~maxDepth 的数字，或 Infinity=全部展开。foldLevels 是会话内记忆，
 * 切日期/重渲染后沿用该层级；单节点圆圈的手动展开由 markmap 原生处理。
 * setData 落定后自动 fitExpanded（带 transition，视图平滑重对齐不跳动）。
 *
 * v76.7 性能重构（三处，都是"上百节点同时转场"场景下实测出来的）：
 *   ① **预热一帧**：先等一个 requestAnimationFrame 再做重活。同步开跑的话浏览器
 *      还没机会绘制"按压反馈"就被 markmap 的 `_relayout()`（对每个节点读
 *      scrollWidth/scrollHeight，O(n) 次测量）占住主线程 —— 观感就是"点下去先卡
 *      一下、动画才姗姗来迟"。顺手做一次 `getBoundingClientRect()`，把此前累积的
 *      样式/布局写在一次读里刷干净，避免后面的测量与写入交替触发强制重排。
 *   ② **fit 推到节点转场之后**：原实现在 setData 的 then 里立刻 fit，于是
 *      "几百个节点的 transform 转场"和"视口缩放转场"**同帧起跑**，那一帧必然超预算；
 *      而缩放转场的每帧都要重算 rect。拆开后节点转场独占前段、镜头对齐放在后段，
 *      两段各自在预算内，观感也从"一起抖"变成"枝叶先舒展 → 镜头再跟上"。
 *   ③ **并发重入守卫**：见 levelOps 注释 —— 连点不再叠加全量转场。
 * @returns {Promise|null} 无实例时返回 null
 */
export function setMindmapLevel(container, level) {
  const markmap = container && instances.get(container)
  const root = container && currentRoots.get(container)
  if (!markmap || !root) return null
  // ③ 重入守卫：同一容器同一时刻只允许一次全量转场；在跑的期间再点直接并入那一次
  const inFlight = levelOps.get(container)
  if (inFlight) return inFlight

  const maxDepth = computeMaxDepth(root)
  const lv = level === Infinity ? Infinity : Math.max(1, Math.min(Number(level) || 1, maxDepth))
  foldLevels.set(container, lv)
  applyFoldLevel(root, lv)
  const info = layoutInfo.get(container)
  // v76.68 靶点3：时长改为**按规模自适应**（顺带覆盖"别处把它改回 500ms"的旧场景）
  applyAnimMs(markmap, root)

  const op = (async () => {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve() }
      const t = setTimeout(done, 100)
      requestAnimationFrame(done)
    })
    try {
      container.getBoundingClientRect()
    } catch {
      /* 容器已脱离文档时忽略 */
    }
    await withStaticDuration(markmap, () => markmap.setData(root)).catch((err) => {
      console.warn('[mindmap] 层级转场被中断，已忽略（不影响操作）:', (err && err.type) || err)
    })
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve() }
      const t = setTimeout(done, 60)
      requestAnimationFrame(() => requestAnimationFrame(done))
    })
    const svgNow = container.querySelector('svg')
    if (svgNow) lastZoomTargets.delete(svgNow)
    if (!fitVisualCentroid(container, { durationMs: 0 })) {
      if (info && info.expanded) fitExpanded(markmap, info.preset, { durationMs: 0 })
      else if (!fitExpanded(markmap, { marginRatio: 0.04, centerBias: 0.5, fitRatio: 0.92 }, { durationMs: 0 })) {
        try { markmap.fit() } catch (err) { /* 忽略异常 */ }
      }
    }
    syncNodeHitLanes(container) // v76.43：层级切换后连线形状已定稿，重铺命中带
  })().finally(() => {
    levelOps.delete(container)
  })
  levelOps.set(container, op)
  return op
}

/**
 * 按分类键集合筛选要点树。
 * 规则：命中键的节点保留；被保留节点的祖先链自动保留（保证层级上下文完整）。
 * 非 AI 记录（无要点）只要其手动分类/标签命中筛选键，也一并保留。
 */
function applyFilter(records, filterSet) {
  if (!filterSet || filterSet.size === 0) return records
  const out = []
  for (const record of records) {
    // v1.0：统一原文渲染后，若记录已有手动分类/标签（如 #53 manual_tag=Shell脚本），
    // 筛选优先对齐有效归属标签；仅未设手动标签时才走 points 多要点兜底。
    const manualTag = String(record.manual_tag || '').trim()
    const manualHit = nameInFilter(filterSet, record.manual_category) || nameInFilter(filterSet, manualTag)
    if (manualHit) {
      out.push(record)
      continue
    }
    if (manualTag) continue
    const allPoints = record.points || []
    if (allPoints.length > 0) {
      const points = allPoints.map((p) => filterNode(p, filterSet)).filter(Boolean)
      if (points.length > 0) out.push({ ...record, points })
    }
  }
  return out
}

/**
 * v76.68 靶点1：筛选键的**名字匹配**（这是本轮的核心修复）。
 *
 * ⛔ 上一版（v76.67）的真实病根**不是 AND，而是键空间不匹配**：
 *   药丸频次来自"分类兜底"（整条无标签的记录按分类名计数），所以药丸发出的键是
 *   `tag:<分类名>`；而"只选了主分类"的记录在过滤时算出来的键是 `cat:<分类名>` ——
 *   两套键永远对不上，于是多选后整片空白（实测 6 条只活下来 1 条）。
 *   （筛选判定本身一直是 OR：`applyFilter` / `filterNode` 里都是 `||`，从未是 AND。）
 *
 * ✅ 规则：**只看名字**，`tag:` / `cat:` 两种前缀都接受。于是选「日常复盘」这种
 *   由兜底产生的药丸时，既能命中带该 tag 的要点、也能命中 manual_category 等于它的记录。
 * ⚠️ 判定始终是 **并集（OR）**：多选任一命中即保留；**绝不改成 AND**。
 */
export function nameInFilter(set, name) {
  if (!set || set.size === 0) return false
  const n = String(name == null ? '' : name).trim()
  if (!n) return false
  if (set.has('tag:' + n) || set.has('cat:' + n)) return true
  const low = n.toLowerCase()
  for (const entry of set) {
    const s = String(entry || '')
    if (s.startsWith('tag:') && s.slice(4).trim().toLowerCase() === low) return true
    if (s.startsWith('cat:') && s.slice(4).trim().toLowerCase() === low) return true
  }
  return false
}

function filterNode(p, set) {
  // v76.65：旧实现是「有标签就只看标签、没标签才看分类」（二选一）——
  //   于是点「运维技术」这类**分类药丸**时，该分类下所有**带标签**的要点（如 MySQL/Shell脚本）
  //   会因为 key 取了 tag: 而全部落空，甚至直接把整棵树筛空。
  //   改为 tag / cat 两个键各自独立判定，任一命中即保留（向后兼容：只选标签时行为不变）。
  // v76.68 靶点1：改用名字匹配（tag/cat 两套前缀都认），修掉"选分类药丸筛空"的键空间错配
  const tagHit = nameInFilter(set, p.tag)
  const catHit = nameInFilter(set, p.category)
  const keptChildren = (p.children || []).map((c) => filterNode(c, set)).filter(Boolean)
  if (tagHit || catHit) {
    return { ...p, children: keptChildren } // 自身命中：子节点按各自命中情况保留
  }
  if (keptChildren.length > 0) {
    // 自身未命中但子孙命中：只作为层级上下文保留。
    // v55：打上 __ctx 标记——它的文字与所属记录的图片都不参与渲染，
    // 否则「选中 Shell脚本」时祖先要点（标签 Linux）的内容会连带漏进画面。
    return { ...p, __ctx: true, children: keptChildren }
  }
  return null
}

/**
 * 分类 + 标签 的合并展示：
 *  - 分类为空 → 未分类
 *  - 标签为空 / 与分类同名 → 只显示分类
 *  - 分类是「AI提示词」→ 只显示一层「AI提示词」（严禁拼成 AI提示词 · AI提示词）
 *  - 其余 → 分类 · 标签
 */
/**
 * 分支标签的「原始文本」计算（未转义）：分类 + 标签 的合并展示规则
 *  - 分类为空 → 未分类
 *  - 标签为空 / 与分类同名 → 只显示分类
 *  - 分类是「AI提示词」→ 只显示一层「AI提示词」（严禁拼成 AI提示词 · AI提示词）
 *  - 其余 → 分类 · 标签
 * 抽出来是为了让「导图分组键」能拿到未转义的原始标签（排序/去重要用原始值）。
 */
function rawCatTag(cat, tag) {
  const cRaw = String(cat || '').trim() || '未分类'
  const tRaw = String(tag || '').trim()
  const c = tCategory(cRaw)
  if (!tRaw) return c
  if (tRaw === cRaw) return c
  if (cRaw === 'AI提示词') return c
  return `${c} · ${tTag(tRaw)}`
}

export function formatCatTag(cat, tag) {
  return escapeHtml(rawCatTag(cat, tag))
}

/**
 * 【已退役】长文本手工换行（2026-09-07 起渲染管线不再调用，保留导出以防外部引用/测试脚本）：
 * v76.54 起导图不再自动折行：节点只在原始记录的真实回车处换行，宽度随内容自适应（见文件头说明）。
 * 本函数按「显示宽度贪心断行」，混排英文/标点时每行长短不一，是旧版参差感的根源。
 * ...
 */
export function wrapLongText(text, maxWidth = 56) {
  if (!text) return ''
  const t = String(text).replace(/\r\n?/g, '\n') // 统一换行
  if (displayWidth(t) <= maxWidth) return t // 整体未超宽，原样返回

  // 分词：CJK 字符单字成 token；英文/数字连续串合成一个 token（防止从中折断）；
  // 标点/空格/换行各自成 token，作为天然的断点。
  const tokens = []
  let buf = ''
  const flush = () => { if (buf) { tokens.push(buf); buf = '' } }
  for (const ch of t) {
    if (ch === '\n') {
      flush(); tokens.push('\n') // 保留用户手写的换行
    } else if (isCJK(ch)) {
      flush(); tokens.push(ch)
    } else if (/[a-zA-Z0-9]/.test(ch)) {
      buf += ch
    } else {
      flush(); tokens.push(ch)
    }
  }
  flush()

  // 按宽度贪心拼行；遇到用户手写 \n 强制换行；遇到超宽断行（不会拆词）
  const lines = []
  let line = ''
  let lineW = 0
  for (const tok of tokens) {
    if (tok === '\n') {
      lines.push(line); line = ''; lineW = 0; continue
    }
    const w = displayWidth(tok)
    if (lineW + w > maxWidth && line !== '') {
      // 单个 token 就比 maxWidth 宽：硬塞进当前行（不拆词），避免无限死循环
      lines.push(line); line = tok; lineW = w
    } else {
      line += tok; lineW += w
    }
  }
  if (line !== '') lines.push(line)
  return lines.join('\n')
}

/** 判断是否为 CJK 字符（含中日韩统一表意文字 + 平假名 + 片假名 + 韩文音节） */
function isCJK(ch) {
  return /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/.test(ch)
}

/** 字符串的显示宽度（CJK=2、英文/数字=1、其它=0.5） */
function displayWidth(str) {
  let w = 0
  for (const ch of str) {
    if (ch === '\n') continue // 换行不计宽度
    if (isCJK(ch)) w += 2
    else if (/[a-zA-Z0-9]/.test(ch)) w += 1
    else w += 0.5
  }
  return w
}

/** 把文本塞进 HTML 片段前做转义，避免内容里的 < > & 破坏节点结构 */
function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * v76.48c 全局直立引号：把「智能标点 / 中文弯引号」统一归一为 ASCII 直引号。
 *
 * 现场取证（2026-10-01）：弯引号**不是解析器产生的** —— markmap 内部的 markdown-it
 * 实例配置是 `MarkdownIt({ html: true, breaks: true })`（typographer 默认关闭），
 * 探针实测 `'` 只会被转成 `&apos;`，回读 DOM 仍是 ASCII 39，永远不会变 8217。
 * 真正的来源是**输入数据本身**：库里 #123 存的就是
 * `print(字符串.replace(‘旧内容’，‘新内容’，替换次数))`，导图照单渲染自然就是弯引号。
 *
 * 所以修法放在**渲染期唯一收口处**（导图走 escapeOutsideCode、卡片走 mmRenderRichText）：
 * 无论解析器怎么配，界面呈现的一律是直立引号，代码节点复制出去可直接执行。
 * 覆盖：U+2018/2019/201A/201B/2032 → '；U+201C/201D/201E/201F/2033 → "。
 * （刻意**不动**全角 ＇”。它们是用户手动输入的中文标点，不属于"智能替换"范畴。）
 */
export function straightenQuotes(text) {
  return String(text == null ? '' : text)
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
}

/**
 * v70：把节点文本转义成可安全嵌入 markdown 的片段 —— **行内代码段（反引号）豁免**。
 *
 * 为什么必须豁免（本次修的 bug）：
 *   导图节点文本会先经过这里的 escapeHtml，再被 markmap 内部的 markdown-it 解析。
 *   非代码上下文里 markdown-it 会「实体解码 → 重新转义」，`&quot;` 一来一回仍是 `&quot;`，
 *   最终渲染成 `"`，没问题。
 *   但行内代码段（code_inline）的渲染器是 escapeHtml(token.content)，**对原文再转义一次**，
 *   且不再做实体解码 —— 于是我们预先写下的 `&quot;` 变成 `&amp;quot;`，
 *   用户笔记里的 `if __name__ == "__main__"` 就在导图里显示成了
 *   `if __name__ == &quot;__main__&quot;`（左侧卡片是 textContent 纯文本，所以两边不一致）。
 *
 * 修法：代码段连同反引号原样交给 markdown-it —— 段内那一次转义由 markdown-it 自己做，
 *   正好是我们需要的唯一一次；段外文本照旧预转义，HTML 注入面不减（实测段内 <img onerror>
 *   仍被转义成文本，不会变成真标签）。
 *   顺带解决 `__name__` 的双下划线被 markdown 当成加粗：代码段内 markdown-it 不解析强调语法。
 */
function escapeOutsideCode(text) {
  // v76.48c：所有节点文字（分类/标签/叶子/子行）都从这里出去 —— 直立引号在此一次性归一
  const src = straightenQuotes(text)
  // v76.73 靶点3：**反斜杠保真**。
  //   真机现象：原文 `date +\%Y\%m` 在导图里被渲染成 `date +%Y%m` ——
  //   markmap 用 markdown-it 解析，`\%` 是合法的 Markdown 转义序列（反斜杠被"消费"掉）。
  //   修法：把字面量 `\` 再写一层（`\` → `\\`），markdown-it 解析后还原成单个 `\`。
  //   ⛔ 只处理**代码段之外**的文本：反引号里的内容走 code_inline，markdown-it 不做转义，
  //      若也一起加倍就会真渲染出两个反斜杠（二次转义）。
  const esc = (seg) => escapeHtml(seg).replace(/\\/g, '\\\\')
  let out = ''
  let last = 0
  const re = /```[^\n]*\r?\n([\s\S]*?)\r?\n```|``+`?([^`]+)``+`?|`[^`\n]+`/g
  let m
  while ((m = re.exec(src))) {
    out += esc(src.slice(last, m.index))
    if (m[1] !== undefined) {
      out += `<pre class="mm-codeblock"><code>${escapeHtml(m[1]).replace(/\r?\n/g, '<br>')}</code></pre>`
    } else {
      out += m[0] // 行内代码段原样保留，交给 markdown-it 走 code_inline
    }
    last = m.index + m[0].length
  }
  out += esc(src.slice(last))
  return out
}

/**
 * 把记录列表里的要点树拍平成「分类名称 → 具体复盘文字记录（含其图片）」的结构。
 * 叶子节点直接绑定到系统的「要点」数据结构；AI 总结与原文长文本完全不参与导图。
 * 每条记录的图片附件归属到该记录对应的文字节点之下（v53：不再平级挂在分类/标签上）。
 */
/** 分支标签归一化：去掉首尾空格、折叠中间空白、统一小写（中文不受影响）。
 *  目的是让「日常复盘」「日常复盘 」「Daily Review」「daily review」这类
 *  只是书写差异的标签归到同一根分支，杜绝同名/近名分支并列。 */
function normalizeBranchKey(label) {
  return String(label || '').trim().replace(/\s+/g, ' ').toLowerCase() || '未分类'
}

/**
 * 【导图分支唯一聚合】把「AI 要点」和「无要点的仅保存记录」合并成同一份
 * 「分类 → 标签 → 叶子内容」映射，作为导图的唯一数据来源。
 *
 * 之所以必须合一：历史上这两类内容各走各的分支生成逻辑（groupPointsByCategory /
 * appendFallbackRecords），互不感知，导致 N 条同类记录画出 N 根同名分支。
 * markmap 不会自动合并同名兄弟节点，所以必须在喂给 Transformer **之前**就并好。
 *
 * 分支标签来源（保持原命名规则不变，只做合并）：
 *  - 有要点的记录 → 按要点自身的 category / tag 归组
 *  - 无要点的「仅保存」记录 → 按 手动分类 / 手动标签 归组
 * 两边算出同一个分类时合并进同一根分支，叶子内容按记录顺序依次追加。
 *
 * v53 归属层级修正：图片不再挂在「分类/标签」桶上与文字平级，而是归属到
 * 产生它的那条「具体复盘文字记录」之下（分类/标签 → 文字记录 → 图片）。
 *
 * 最终层级固定为：[根节点] → [分类 branch] → [标签 branch] → [文字记录] → [该记录的图片…]
 *  - 标签为空（'' / null / undefined）时不建占位节点，记录直接挂在分类节点下；
 *  - 图片跟随它所属的那条文字记录：有文字时从文字末端向右引出专属连线；
 *  - 同一条记录在同桶（同一分类/标签）内只挂一次图（记录可能有多个要点，
 *    逐要点归组时用 imgSeen 去重，避免同一张图在桶内重复出现）；
 *  - 无文字但有图片的记录（图片-only）：图片以叶子节点直接挂在桶下，保证可见。
 * 纯展示层聚合，不读取也不修改 SQLite 里的任何原始数据。
 *
 * @returns {Array<{label:string, html:string, items:Array<{text:string, images:string[]}>,
 *                  tags:Array<{label:string, html:string, items:Array<{text:string, images:string[]}>}>}>}
 */
/**
 * v1.0：识别「多行脚本记录」（第 1 个非空行以「脚本」结尾，且有效非空行数 >= 2）。
 * 若仅为单行标题（即使带有图片附件，如 `资源阈值检测与企微告警——脚本` + 截图），isScript 为 false，绝不误折叠。
 */
export function parseScriptRecordContent(rawText) {
  const raw = String(rawText == null ? '' : rawText)
  const rawLines = raw.split(/\r?\n/)
  const nonEmpty = rawLines.map((l) => l.trim()).filter(Boolean)
  const firstNonEmpty = nonEmpty[0] || ''
  const isScript = nonEmpty.length >= 2 && /脚本$/.test(firstNonEmpty)
  return {
    isScript,
    title: firstNonEmpty,
    totalRawLines: rawLines.length,
    nonEmptyCount: nonEmpty.length
  }
}

/**
 * v1.0：思维导图节点文本净化 —— 剥离行首多余 Markdown 标题井号（如 `### 小结` → `小结`），
 * 避免与 Markmap 自身 `#` 层级冲突渲染出杂乱井号；保留正常 `**加粗**` 与 `行内代码` 排版。
 */
export function cleanMindmapMarkdown(text) {
  const src = String(text == null ? '' : text)
  let inFence = false
  return src
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (/^```/.test(trimmed)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      return line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#{1,6}\s*$/, '')
    })
    .filter((line, _i, arr) => arr.length === 1 || line.trim() !== '')
    .join('\n')
}

function groupByBranch(records) {
  const cats = new Map() // 归一化分类键 → 分类对象
  const ensureCat = (rawCat) => {
    const key = normalizeBranchKey(rawCat)
    let c = cats.get(key)
    if (!c) {
      const label = String(rawCat || '').trim() || '未分类'
      c = { label, html: escapeOutsideCode(tCategory(label)), items: [], tags: new Map() }
      cats.set(key, c)
    }
    return c
  }
  const ensureTag = (cat, rawTag) => {
    const key = normalizeBranchKey(rawTag)
    let t = cat.tags.get(key)
    if (!t) {
      const label = String(rawTag || '').trim() || '未分类'
      t = { label, html: escapeOutsideCode(tTag(label)), items: [] }
      cat.tags.set(key, t)
    }
    return t
  }
  /** 把一条文字/原文（连同其所属记录的图片与文件附件）挂到「分类 → 标签」下；
   *  标签为空时直接挂分类（不建占位节点）。recordRef 用于同记录多要点去重。 */
  const attach = (catLabel, tagLabel, content, images, recordRef, subitems, files = null) => {
    const cat = ensureCat(catLabel)
    const rawTag = String(tagLabel || '').trim()
    // 标签与分类同名（英语/英语、日常复盘/日常复盘）时不建重复层：
    // 旧的 rawCatTag 就是靠这条规则避免「分类 · 同名标签」的冗余，这里保持一致。
    const tag = rawTag && normalizeBranchKey(rawTag) !== normalizeBranchKey(cat.label) ? rawTag : ''
    const bucket = tag ? ensureTag(cat, tag) : cat
    const text = String(content || '').trim()
    // v53：图片归属到本条文字记录。同记录同桶只挂一次：
    // imgSeen 以记录对象为键记录该记录已在本桶挂过哪些图，多要点归组时不再重复。
    const seen = bucket.imgSeen || (bucket.imgSeen = new Map())
    let placed = recordRef ? seen.get(recordRef) : null
    if (!placed) {
      placed = new Set()
      if (recordRef) seen.set(recordRef, placed)
    }
    const own = []
    for (const f of images || []) {
      if (!placed.has(f)) {
        placed.add(f)
        own.push(f)
      }
    }
    // v1.0：文件附件同口径归属与去重（支持纯文件记录上树 + 正文下附极简文件胶囊）
    const fSeen = bucket.fileSeen || (bucket.fileSeen = new Map())
    let placedFiles = recordRef ? fSeen.get(recordRef) : null
    if (!placedFiles) {
      placedFiles = new Set()
      if (recordRef) fSeen.set(recordRef, placedFiles)
    }
    const ownFiles = []
    for (const f of files || []) {
      const fn = String((f && f.filename) || '').trim()
      if (!fn || placedFiles.has(fn)) continue
      placedFiles.add(fn)
      ownFiles.push({
        filename: fn,
        originalName: String((f && f.originalName) || fn).trim()
      })
    }
    if (!text && own.length === 0 && ownFiles.length === 0) return // 无文字且无图无文件 → 不画节点
    // v76.43：把「这条叶子属于哪条记录」带下去 —— 导图连线右键定位要用它。
    // recordRef 可能缺失（理论上不会：walk/仅保存都传了记录对象），此时留空串表示不可定位。
    bucket.items.push({
      text,
      images: own,
      files: ownFiles,
      recId: recordRef ? recordRef.id : '',
      recordDate: recordRef ? String(recordRef.record_date || recordRef.date || '') : '',
      createdAt: recordRef ? String(recordRef.created_at || '') : '',
      sortId: recordRef ? (Number(recordRef.id) || 0) : 0,
      subitems: Array.isArray(subitems) ? subitems : []
    })
  }

  // v1.0：所有记录（含历史 AI 总结/要点记录）导图统一基于原文 r.content 渲染，
  // 不再被旧 points 改写覆盖或拆成多条平级分支；归属分类/标签采用 manual_* || firstPoint 兜底。
  const firstPointMeta = (nodes) => {
    for (const p of nodes || []) {
      if (!p || typeof p !== 'object') continue
      const c = String(p.category || '').trim()
      const t = String(p.tag || '').trim()
      if (c || t) return { category: c, tag: t }
      const nested = firstPointMeta(p.children)
      if (nested.category || nested.tag) return nested
    }
    return { category: '', tag: '' }
  }

  for (const r of records || []) {
    if (!r) continue
    const firstPoint = firstPointMeta(r.points)
    const effCat = String(r.manual_category || firstPoint.category || '').trim()
    const effTag = String(r.manual_tag || firstPoint.tag || '').trim()
    const content = String(r.content || '').trim()
    const recFiles = Array.isArray(r.files) ? r.files.filter((f) => f && f.filename) : []
    if (!content && !(r.images && r.images.length) && recFiles.length === 0) continue // 空记录不画节点
    // v76.55：多行解析两场景（今日复盘 / 历史回顾双模块共用同一套规则）——
    //   场景① 首行是成对中/英文括号：剥掉最外层括号作主节点；后续所有行聚合进唯一子节点；
    //   场景② 首行无括号：整条记录全部行收敛在同一个节点内；
    //   v1.0：命中「多行脚本记录」时，导图同步收敛 —— 仅提取第 1 行脚本标题（及图片/文件）。
    const scriptMeta = parseScriptRecordContent(content)
    if (scriptMeta.isScript) {
      attach(effCat, effTag, cleanMindmapMarkdown(scriptMeta.title), r.images, r, [], recFiles)
      continue
    }
    const cleaned = cleanMindmapMarkdown(content)
    const rawLines = cleaned.split(/\r?\n/)
    const firstNonEmptyIdx = rawLines.findIndex((x) => String(x).trim().length > 0)
    if (firstNonEmptyIdx < 0) {
      attach(effCat, effTag, '', r.images, r, [], recFiles)
      continue
    }
    const rawParts = rawLines.map((x) => String(x).trim()).filter(Boolean)
    if (rawParts.length === 1) {
      attach(effCat, effTag, rawParts[0], r.images, r, [], recFiles)
      continue
    }
    const first = rawParts[0]
    const bracketed = (first.startsWith('(') && first.endsWith(')')) || (first.startsWith('（') && first.endsWith('）'))
    if (bracketed) {
      // 场景①：去壳 + 后续行保守合并碎换行后全量聚合进单一子节点（仅作用于显示副本，0 改原记录）
      const main = first.slice(1, -1).trim() || first
      const restRaw = rawLines.slice(firstNonEmptyIdx + 1).join('\n')
      const restMerged = mergeBrokenLines(restRaw).text
      const restParts = restMerged.split(/\r?\n/).map((x) => String(x).trim()).filter(Boolean)
      const rest = restParts.join('\n')
      attach(effCat, effTag, main, r.images, r, rest ? [rest] : [], recFiles)
    } else {
      // 场景②：仅对显示副本保守合并碎换行后单节点收敛（\n 由 appendBranches 转 <br>，0 改原记录）
      const mergedDisplay = mergeBrokenLines(cleaned).text
      const parts = mergedDisplay.split(/\r?\n/).map((x) => String(x).trim()).filter(Boolean)
      attach(effCat, effTag, parts.join('\n'), r.images, r, [], recFiles)
    }
  }

  // v1.0：全站思维导图统一顺时序（旧 → 新：record_date ASC → created_at ASC → id ASC），
  // 今日导图与左侧记录 1→2→3→4 严格同序，历史导图按时间轴顺滑回溯。
  const cmpItemChrono = (a, b) => {
    const da = String((a && a.recordDate) || '')
    const db = String((b && b.recordDate) || '')
    if (da !== db) return da < db ? -1 : 1
    const ca = String((a && a.createdAt) || '')
    const cb = String((b && b.createdAt) || '')
    if (ca !== cb) return ca < cb ? -1 : 1
    return (Number(a && a.sortId) || 0) - (Number(b && b.sortId) || 0)
  }
  const sortItemsChrono = (arr) => (arr || []).slice().sort(cmpItemChrono)
  const earliestOfBucket = (items, childBuckets = []) => {
    let best = null
    const consider = (it) => {
      if (!it) return
      if (!best || cmpItemChrono(it, best) < 0) best = it
    }
    for (const it of items || []) consider(it)
    for (const cb of childBuckets || []) {
      if (cb && cb._earliest) consider(cb._earliest)
    }
    return best
  }
  const cmpBranchChrono = (a, b) => {
    if (a._earliest && b._earliest) {
      const d = cmpItemChrono(a._earliest, b._earliest)
      if (d !== 0) return d
    }
    return a.label.localeCompare(b.label, 'zh')
  }

  return [...cats.values()]
    // v55：剔除空桶——仅作上下文保留的祖先节点会创建出「无任何叶子」的标签/分类分支，
    // 空节点画在图上既无信息也破坏「单标签聚焦」的纯粹感，这里统一剪掉。
    .map((c) => {
      const tags = [...c.tags.values()]
        .filter((t) => t.items.length > 0)
        .map((t) => {
          const items = sortItemsChrono(t.items)
          return { ...t, items, _earliest: earliestOfBucket(items) }
        })
        .sort(cmpBranchChrono)
      const items = sortItemsChrono(c.items)
      return { ...c, items, tags, _earliest: earliestOfBucket(items, tags) }
    })
    .filter((c) => c.items.length > 0 || c.tags.length > 0)
    .sort(cmpBranchChrono)
}

/**
 * v51：图片附件作为独立子分支挂载（对标 XMind）。
 * v53：图片不再与文字平级，而是作为「所属那条文字记录」的子节点——
 * 每张图独占一个列表节点（- <img>），markmap 为其单独引出一条贝塞尔连线、
 * 节点垂直居中坐在连线上，多张图从同一条文字末端依次向右分叉延伸。
 * indent 控制列表缩进：'' = 桶级叶子（图片-only 记录兜底），'  ' = 文字记录的子节点。
 * 点击仍走容器上的事件委托开灯箱。缩略图尺寸由 CSS 固定（92×68，object-fit: cover），
 * 图片未加载完布局也稳定不跳。
 */
function imageNodeMarkdown(filename, indent = '', group = null, recId = null) {
  // v73（P2）：补 loading="lazy" + decoding="async"（原审计的 lazy 缺项）。
  // 安全性依据：缩略图尺寸由 CSS 固定（92×68，object-fit: cover），图片未加载完布局也稳定，
  // 所以懒加载不会让 markmap 的测量/fit 拿到错误尺寸；一天 10 张大图不再一次性解码。
  // ⚠️ 与「📷 导出图片」的交互已单独实测（导出走 serializeToString → data:image/svg+xml →
  //    drawImage，而 SVG 以 <img> 载入时本就不加载外部资源，故 appimg:/// 照片属既有不出现）。
  // v76.37：data-group 携带「所属记录」全部图片文件名（JSON 数组），供节点级相册漫游。
  const grp = Array.isArray(group) && group.length
    ? ` data-group="${escapeHtml(JSON.stringify(group))}"`
    : ''
  // v76.43：图片节点同样携带所属记录 id（图片-only 的记录也能被连线右键定位到）
  const rec = recId != null && recId !== '' ? ` data-rec="${escapeHtml(String(recId))}"` : ''
  return `${indent}- ${imageInlineMarkdown(filename, group, recId)}`
}

/**
 * v76.78：只产出 `<img>` 本身（不带列表前缀）。
 * 用途：把图片塞进**文字节点内部**，配 `display:block` 让它下沉到文字正下方，
 * 而不是另起一个右侧子节点 —— 后者会把缩略图顶到画布最右缘（横向长蛇阵的元凶之一）。
 */
function truncateMindmapFileName(rawName, maxLen = 32) {
  const s = String(rawName == null ? '' : rawName).trim()
  if (!s || s.length <= maxLen) return s
  const lastDot = s.lastIndexOf('.')
  const hasExt = lastDot > 0 && lastDot < s.length - 1 && s.length - lastDot <= 10
  const ext = hasExt ? s.slice(lastDot) : ''
  const stem = hasExt ? s.slice(0, lastDot) : s
  const tailKeep = Math.min(3, Math.max(2, Math.floor((maxLen - ext.length - 1) * 0.25)))
  const headKeep = Math.max(4, maxLen - ext.length - 1 - tailKeep)
  if (stem.length <= headKeep + tailKeep + 1) return s
  return `${stem.slice(0, headKeep)}…${stem.slice(-tailKeep)}${ext}`
}

function mindmapFileIconName(ext) {
  const e = String(ext || '').toLowerCase()
  if (['js', 'ts', 'py', 'sh', 'json', 'sql', 'yaml', 'yml', 'css', 'html', 'xml', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php', 'toml'].includes(e)) {
    return 'file-code'
  }
  if (e === 'csv') return 'file-spreadsheet'
  return 'file-text'
}

/** v1.0（方案 A）：生成导图节点内的极简文件胶囊（严格 HTML 转义防 XSS，点击直开系统默认程序） */
function fileChipInlineMarkdown(fileObj, recId = null) {
  const fn = String((fileObj && fileObj.filename) || '').trim()
  if (!fn) return ''
  const fullName = String((fileObj && fileObj.originalName) || fn).trim()
  const ext = (fullName.split('.').pop() || fn.split('.').pop() || '').toLowerCase()
  const shortName = truncateMindmapFileName(fullName, 32)
  const rec = recId != null && recId !== '' ? ` data-rec="${escapeHtml(String(recId))}"` : ''
  return `<button type="button" class="mm-file-chip" data-file="${escapeHtml(fn)}"${rec} title="${escapeHtml(fullName)}"><span class="mm-file-chip-icon" aria-hidden="true">${icon(mindmapFileIconName(ext))}</span><span class="mm-file-name">${escapeHtml(shortName)}</span></button>`
}

function imageInlineMarkdown(filename, group = null, recId = null) {
  const grp = Array.isArray(group) && group.length
    ? ` data-group="${escapeHtml(JSON.stringify(group))}"`
    : ''
  const rec = recId != null && recId !== '' ? ` data-rec="${escapeHtml(String(recId))}"` : ''
  const thumbSrc = getMindmapThumbUrl(filename)
  return `<img class="mm-image" data-img="${escapeHtml(filename)}"${grp}${rec} src="${escapeHtml(thumbSrc)}" width="92" height="68" decoding="sync" alt="${escapeHtml(tr('mindmap.imageAlt'))}" />`
}

const MM_HIGH_DENSITY_NODE_THRESHOLD = 25

function countBranchRecordNodes(branches) {
  let n = 0
  for (const cat of branches || []) {
    if (Array.isArray(cat.items)) n += cat.items.length
    for (const tag of cat.tags || []) {
      if (Array.isArray(tag.items)) n += tag.items.length
    }
  }
  return n
}

function measureMindmapVisualLines(text) {
  const s = String(text || '')
  const rawLines = s.split(/\r?\n/)
  let visual = 0
  let totalUnits = 0
  for (const ln of rawLines) {
    let units = 0
    for (let i = 0; i < ln.length; i++) units += ln.charCodeAt(i) > 255 ? 2 : 1
    totalUnits += units
    visual += Math.max(1, Math.ceil(units / 52))
  }
  return { rawLines: rawLines.length, visual, charLen: s.length, totalUnits }
}

/**
 * v1.0 三档高门槛自动展开 + 密度自适应：
 *   · short        : visual <= 6 && charLen <= 220（无折展控件）
 *   · auto-expanded: 常规视图（<25 节点）visual <= 18 && charLen <= 560；
 *                    高密度视图（>=25 节点）visual <= 12 && charLen <= 380；
 *                    默认展开（不带 is-collapsed），悬停轻淡浮现「收起 ▴」，免聚焦 ↑/↓ 全兼容
 *   · collapsed    : 超过上述门槛 → 默认折叠（is-collapsed）+ 常驻「展开全文 ▾」
 */
function classifyMindmapTextTier(text, recordNodeCount = 0) {
  const m = measureMindmapVisualLines(text)
  if (m.visual <= 6 && m.charLen <= 220) return 'short'
  const highDensity = Number(recordNodeCount) >= MM_HIGH_DENSITY_NODE_THRESHOLD
  const maxVisual = highDensity ? 12 : 18
  const maxChars = highDensity ? 380 : 560
  if (m.visual > maxVisual || m.charLen > maxChars) return 'collapsed'
  return 'auto-expanded'
}

/** v76.78：把「桶内条目」渲染成 markdown 列表行。
 *  `opts.inlineImages === true` 时，图片**内联进文字节点**（块级下沉，见 CSS .mm-image）；
 *  否则维持旧行为（图片作为缩进子列表 = 右侧独立节点），历史回顾沿用旧行为。
 *  v76.54：换行只在原始记录的真实回车处发生，节点宽度随内容自适应；
 *  这里只负责转义（v70：行内代码段豁免，见 escapeOutsideCode）+ 把用户手写的换行转成 <br>。 */
function emitRecordItems(lines, items, opts = {}) {
  const shortFoldKey = (recId, text) => {
    let h = 2166136261
    const s = String(text || '')
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    return `${recId != null && recId !== '' ? recId : 'r'}_${(h >>> 0).toString(36)}`
  }
  const recordNodeCount = Number(opts && opts.recordNodeCount) || (Array.isArray(items) ? items.length : 0)
  const shouldFoldMindmapText = (text) => {
    return classifyMindmapTextTier(text, recordNodeCount) === 'collapsed'
  }
  const formatMindmapNodeSpan = (text, extraHtml, recAttr, foldKey) => {
    const html = escapeOutsideCode(text).replace(/\r?\n/g, '<br>')
    const tier = classifyMindmapTextTier(text, recordNodeCount)
    if (tier === 'short') {
      return `<span class="mm-text"${recAttr}>${html}${extraHtml || ''}</span>`
    }
    if (!shouldFoldMindmapText(text)) {
      return `<span class="mm-text mm-fold-wrap is-auto-expanded" data-fold-key="${escapeHtml(foldKey)}"${recAttr}><span class="mm-fold-body">${html}</span><button type="button" class="mm-fold-btn" aria-expanded="true">${escapeHtml(tr('mindmap.collapseText'))}</button>${extraHtml || ''}</span>`
    }
    return `<span class="mm-text mm-fold-wrap is-collapsed" data-fold-key="${escapeHtml(foldKey)}"${recAttr}><span class="mm-fold-body">${html}</span><button type="button" class="mm-fold-btn" aria-expanded="false">${escapeHtml(tr('mindmap.expandText'))}</button>${extraHtml || ''}</span>`
  }
  const hasCodeSegment = (text) =>
    /```[^\n]*\r?\n[\s\S]*?\r?\n```|``+`?[^`]+``+`?|`[^`\n]+`/.test(String(text || ''))
  const decorateFoldCode = (spanHtml, rawText) => {
    const hasCode = spanHtml.includes('<code') || hasCodeSegment(rawText)
    if (!hasCode) return spanHtml
    let out = spanHtml.replace(/^<span class="mm-text\b/, '<span class="mm-text mm-has-code')
    if (out.includes('<span class="mm-fold-body">')) {
      out = out.replace('<span class="mm-fold-body">', '<span class="mm-fold-body mm-has-code">')
    }
    return out
  }
  const inlineImages = opts.inlineImages === true
  for (const it of items) {
    // v76.43：data-rec 记录"这条叶子来自哪条记录"，供承托线右键定位（见 syncNodeHitLanes）
    const rec = it.recId != null && it.recId !== '' ? ` data-rec="${escapeHtml(String(it.recId))}"` : ''
    const rawImgs = inlineImages
      ? (it.images || []).map((f) => imageInlineMarkdown(f, it.images, it.recId)).join('')
      : ''
    const imgs = rawImgs ? `<span class="mm-image-row">${rawImgs}</span>` : ''
    const rawFiles = (it.files || []).map((f) => fileChipInlineMarkdown(f, it.recId)).join('')
    const filesRow = rawFiles ? `<span class="mm-file-row">${rawFiles}</span>` : ''
    const extraAttachments = imgs + filesRow
    if (it.text) {
      // v1.0 + v1.0：图片（.mm-image-row）与文件胶囊（.mm-file-row）均紧贴正文下方
      lines.push(`- ${decorateFoldCode(formatMindmapNodeSpan(it.text, extraAttachments, rec, shortFoldKey(it.recId, it.text)), it.text)}`)
      // v76.46：纯人工记录的「其余各行」作为子分支挂在首行之下（见 groupByBranch ②），
      //   同样带 data-rec —— 右键这些承托线也能直达该记录。
      for (const sub of it.subitems || []) {
        lines.push(`  - ${decorateFoldCode(formatMindmapNodeSpan(sub, '', rec, shortFoldKey(it.recId, 'sub:' + sub)), sub)}`)
      }
      // 旧行为（历史回顾）：图片作为缩进子列表 → 右侧独立节点
      if (!inlineImages) for (const f of it.images) lines.push(imageNodeMarkdown(f, '  ', it.images, it.recId))
    } else if (inlineImages) {
      // 纯图片 / 纯文件 / 图文附件无正文记录：装进同一叶子节点横向排布
      if (extraAttachments) lines.push(`- <span class="mm-text"${rec}>${extraAttachments}</span>`)
    } else {
      // 非内联模式兜底：图片或文件胶囊直接挂桶下，保证可见
      for (const f of it.images) lines.push(imageNodeMarkdown(f, '', it.images, it.recId))
      if (filesRow) lines.push(`- <span class="mm-text"${rec}>${filesRow}</span>`)
    }
  }
}

/** 把聚合结果渲染成完整分支段落（## 分类 → ### 标签 → - 记录）。历史回顾始终走这一套。 */
function appendBranchesFrom(lines, branches, opts = {}) {
  for (const cat of branches) {
    lines.push(`## <span class="mm-branch">${cat.html}</span>`)
    for (const tag of cat.tags) {
      lines.push(`### <span class="mm-branch">${tag.html}</span>`)
      emitRecordItems(lines, tag.items, opts)
    }
    // 没有标签的记录直接挂在分类节点下（不插占位节点）
    emitRecordItems(lines, cat.items, opts)
  }
}

/** 兼容旧入口：按记录现算分支再渲染 */
function appendBranches(lines, records) {
  appendBranchesFrom(lines, groupByBranch(records))
}

/**
 * v76.76 层级剪裁画像：只做**统计**，不做决定（决定交给 pickMindmapLayout）。
 * @param {Array} branches groupByBranch() 的结果
 * @returns {{cats:number, tags:number, hasUntagged:boolean}}
 *   cats        —— 不同一级分类个数（含「未分类」）
 *   tags        —— 所有分类下的**不同标签**总数
 *   hasUntagged —— 是否存在「没有标签、直接挂在分类下」的记录
 */
function branchProfile(branches) {
  let cats = 0
  let tags = 0
  let hasUntagged = false
  for (const cat of branches || []) {
    cats++
    // ⛔ groupByBranch 返回的 tags 是**数组**（它内部已 [...map.values()] 并过滤空桶），
    //    不是 Map —— 写 `.size` 会得到 undefined，`tags` 直接变 NaN。
    tags += Array.isArray(cat.tags) ? cat.tags.length : (cat.tags && cat.tags.size) || 0
    if (cat.items && cat.items.length) hasUntagged = true
  }
  return { cats, tags, hasUntagged }
}

/**
 * v76.76 选层级（纯函数，便于单测）：
 *   tagRoot —— 单分类 + 单标签 + 无裸露记录：直接拿标签当根，省掉根图标与分类层
 *   rootTags—— 单分类 + ≥2 标签：保留根图标，省掉分类层，标签并列
 *   full    —— 其余（含 ≥2 分类）：原生四级
 * @param {{cats:number, tags:number, hasUntagged:boolean}} p
 * @returns {'tagRoot'|'rootTags'|'full'}
 */
function pickMindmapLayout(p) {
  if (!p) return 'full'
  if (p.cats === 1 && p.tags === 1 && !p.hasUntagged) return 'tagRoot'
  if (p.cats === 1 && p.tags >= 2) return 'rootTags'
  return 'full'
}

/**
 * v1.0：无副作用统计思维导图的一级分类数与有效条目数，供「自动」布局模式决策。
 * @returns {{ topCategoryCount: number, totalItemCount: number }}
 */
export function inspectMindmapTreeMetrics(records, filterSet = null, opts = null) {
  const visible = applyFilter(records || [], filterSet)
  if (!visible.length) return { topCategoryCount: 0, totalItemCount: 0 }
  const branches = groupByBranch(visible)
  const drill = opts && opts.drillRoot
  if (drill && drill.value) {
    const targetKey = normalizeBranchKey(drill.value)
    if (drill.type === 'tag') {
      let total = 0
      for (const cat of branches) {
        if (normalizeBranchKey(cat.label) === targetKey && Array.isArray(cat.items)) total += cat.items.length
        for (const tag of cat.tags || []) {
          if (normalizeBranchKey(tag.label) === targetKey && Array.isArray(tag.items)) total += tag.items.length
        }
      }
      return { topCategoryCount: total > 0 ? 1 : 0, totalItemCount: total }
    }
    const matchedCat = branches.find((c) => normalizeBranchKey(c.label) === targetKey)
    if (matchedCat) {
      return { topCategoryCount: 1, totalItemCount: countBranchRecordNodes([matchedCat]) }
    }
  }
  return {
    topCategoryCount: branches.length,
    totalItemCount: countBranchRecordNodes(branches)
  }
}

export function buildMarkdown(date, records) {
  // v76.76：先聚合一次，再按「当天数据形态」决定层级深度（剪裁只影响今日复盘；
  //   历史回顾走 buildHistoryMarkdown → appendBranches，始终是完整四级）。
  return buildMarkdownFromBranches(groupByBranch(records))
}

/**
 * v76.76：由已聚合的分支生成 markdown（抽出来是为了能被无头单测直接喂假数据验证三种形态）。
 * @param {Array} branches groupByBranch() 的返回值
 * @returns {string}
 */
function buildMarkdownFromBranches(branches) {
  const layout = pickMindmapLayout(branchProfile(branches))
  const emitOpts = { inlineImages: true, recordNodeCount: countBranchRecordNodes(branches) }

  // 情境 1：单分类单标签 → 标签直接当根（省掉根图标 + 分类层，横向 4 级压成 2 级）
  if (layout === 'tagRoot') {
    const onlyTag = branches[0].tags[0]
    const lines = [`# <span class="mm-branch">${onlyTag.html}</span>`]
    emitRecordItems(lines, onlyTag.items, emitOpts)
    return lines.join('\n')
  }

  // 情境 2：单分类多标签 → 保留根图标，剔除分类层，标签并列挂在根下
  if (layout === 'rootTags') {
    const only = branches[0]
    const lines = ['# ' + icon('git-branch')]
    for (const tag of only.tags) {
      lines.push(`## <span class="mm-branch">${tag.html}</span>`)
      emitRecordItems(lines, tag.items, emitOpts)
    }
    // 同一分类下没有打标签的记录：直接挂根下（不凭空造一个分类节点）
    emitRecordItems(lines, only.items, emitOpts)
    return lines.join('\n')
  }

  // 情境 3：常规多分类 → 原生层级
  // 根节点统一使用 Lucide git-branch 线条图标（markdown 内联 SVG，markmap 支持 HTML 节点）
  const lines = ['# ' + icon('git-branch')]
  // 极简纯净：只绑定「要点」数据，彻底脱离 AI 总结与原文长文本；
  // v76.54：节点不自动折行，只在原始记录的真实回车处折行；宽度随内容自适应，两页行为一致。
  appendBranchesFrom(lines, branches, emitOpts)
  return lines.join('\n')
}

function emitSingleTagOrgColumns(lines, items, emitOpts) {
  const en = typeof isEnglish === 'function' && isEnglish()
  const EN_MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const sorted = (items || []).slice().sort((a, b) => {
    const da = String((a && a.recordDate) || '')
    const db = String((b && b.recordDate) || '')
    if (da !== db) return da < db ? -1 : 1
    const ca = String((a && a.createdAt) || '')
    const cb = String((b && b.createdAt) || '')
    if (ca !== cb) return ca < cb ? -1 : 1
    return (Number(a && a.sortId) || 0) - (Number(b && b.sortId) || 0)
  })
  const byMonth = new Map()
  const undated = []
  for (const it of sorted) {
    const d = String((it && it.recordDate) || '')
    if (/^\d{4}-\d{2}/.test(d)) {
      const ym = d.slice(0, 7)
      if (!byMonth.has(ym)) byMonth.set(ym, [])
      byMonth.get(ym).push(it)
    } else {
      undated.push(it)
    }
  }
  const months = [...byMonth.keys()].sort()
  if (months.length === 0) {
    emitRecordItems(lines, sorted, emitOpts)
    return
  }

  // 单年范围省略冗余年份 YYYY-；跨多年范围保留年份以便区分
  const uniqueYears = new Set(months.map((ym) => ym.slice(0, 4)))
  const isSingleYear = uniqueYears.size <= 1

  const formatMonthLabel = (ym) => {
    const mon = Number(ym.slice(5, 7)) || 1
    if (isSingleYear) return en ? (EN_MONTHS[mon] || ym) : `${mon}月`
    return ym
  }

  const splitMonthByDecade = (ym, list) => {
    const mon = Number(ym.slice(5, 7)) || 1
    const monEn = EN_MONTHS[mon] || ym
    const buckets = isSingleYear
      ? [
          { label: en ? `Early ${monEn}` : `${mon}月上旬`, items: [] },
          { label: en ? `Mid ${monEn}` : `${mon}月中旬`, items: [] },
          { label: en ? `Late ${monEn}` : `${mon}月下旬`, items: [] }
        ]
      : [
          { label: en ? `${ym} Early` : `${ym} 上旬`, items: [] },
          { label: en ? `${ym} Mid` : `${ym} 中旬`, items: [] },
          { label: en ? `${ym} Late` : `${ym} 下旬`, items: [] }
        ]
    for (const it of list) {
      const dStr = String((it && it.recordDate) || '')
      const day = Number(dStr.slice(8, 10)) || 1
      if (day <= 10) buckets[0].items.push(it)
      else if (day <= 20) buckets[1].items.push(it)
      else buckets[2].items.push(it)
    }
    return buckets.filter((b) => b.items.length > 0)
  }

  let columns = []
  if (months.length >= 7) {
    const byQuarter = new Map()
    for (const ym of months) {
      const yr = ym.slice(0, 4)
      const mon = Number(ym.slice(5, 7)) || 1
      const q = Math.floor((mon - 1) / 3) + 1
      const qSortKey = `${yr} Q${q}`
      const qLabel = isSingleYear ? `Q${q}` : `${yr} Q${q}`
      if (!byQuarter.has(qSortKey)) byQuarter.set(qSortKey, { label: qLabel, items: [] })
      byQuarter.get(qSortKey).items.push(...byMonth.get(ym))
    }
    for (const [, entry] of [...byQuarter.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      columns.push(entry)
    }
  } else if (months.length === 1) {
    const ym = months[0]
    columns = splitMonthByDecade(ym, byMonth.get(ym))
  } else {
    for (const ym of months) {
      const list = byMonth.get(ym)
      if (list.length > 16) {
        columns.push(...splitMonthByDecade(ym, list))
      } else {
        columns.push({ label: formatMonthLabel(ym), items: list })
      }
    }
  }
  if (undated.length > 0) {
    columns.push({ label: en ? 'Other' : '其他', items: undated })
  }

  for (const col of columns) {
    lines.push(`## <span class="mm-branch mm-month-col">${escapeOutsideCode(col.label)}</span>`)
    emitRecordItems(lines, col.items, emitOpts)
  }
}

export function buildHistoryMarkdown(title, records, opts = {}) {
  const branches = groupByBranch(records)
  const isOrgEffective = Boolean(opts && opts.effectiveLayout === 'org')
  // v76.83：历史回顾的图片也改成**节点内联、块级下沉**（与今日复盘一致），
  //   不再作为右侧独立子分支把缩略图顶到画布最右缘。
  const inline = { inlineImages: true, recordNodeCount: countBranchRecordNodes(branches) }

  // v1.0 + v1.0：仪表盘下钻专属「单根纯净视图」——
  //   直接以被点击的标签或分类名作为唯一 Root；单标签 >= 9 条且走向下组织图时自动按月/旬/季分列。
  const drill = opts && opts.drillRoot
  if (drill && drill.value) {
    const targetKey = normalizeBranchKey(drill.value)
    const rootDisplay = drill.type === 'cat' ? tCategory(drill.value) : tTag(drill.value)
    const rootHtml = escapeOutsideCode(rootDisplay)
    if (drill.type === 'tag') {
      const items = []
      for (const cat of branches) {
        if (normalizeBranchKey(cat.label) === targetKey && Array.isArray(cat.items)) {
          items.push(...cat.items)
        }
        for (const tag of cat.tags || []) {
          if (normalizeBranchKey(tag.label) === targetKey && Array.isArray(tag.items)) {
            items.push(...tag.items)
          }
        }
      }
      if (items.length > 0) {
        const lines = [`# <span class="mm-branch">${rootHtml}</span>`]
        const emitOpts = { inlineImages: true, recordNodeCount: items.length }
        if (isOrgEffective && items.length >= 9) {
          emitSingleTagOrgColumns(lines, items, emitOpts)
        } else {
          emitRecordItems(lines, items, emitOpts)
        }
        return lines.join('\n')
      }
    } else {
      const matchedCat = branches.find((c) => normalizeBranchKey(c.label) === targetKey)
      if (matchedCat) {
        const catInline = { inlineImages: true, recordNodeCount: countBranchRecordNodes([matchedCat]) }
        const lines = [`# <span class="mm-branch">${matchedCat.html}</span>`]
        for (const tag of matchedCat.tags || []) {
          lines.push(`## <span class="mm-branch">${tag.html}</span>`)
          emitRecordItems(lines, tag.items, catInline)
        }
        emitRecordItems(lines, matchedCat.items, catInline)
        return lines.join('\n')
      }
    }
  }

  // v76.83 + v1.0 + v1.0 根节点三级收敛：
  //   ① 任意范围下筛选结果仅剩单分类单标签（tagRoot）→ 直接拿该标签当根；
  //      若 >= 9 条且走向下组织图则自动按月/旬/季分列
  //   ② 非按年 + 多分类/多标签 → 去掉长字符串根，改极简中心图标，与今日复盘完全一致
  //   ③ 按年 + 多分类/多标签 → 保留「2026年」这类标题当根（跨年检索需要年份锚点）
  const isYear = opts && opts.historyMode === 'year'
  const layout = pickMindmapLayout(branchProfile(branches))
  if (layout === 'tagRoot') {
    const onlyTag = branches[0].tags[0]
    const lines = [`# <span class="mm-branch">${onlyTag.html}</span>`]
    if (isOrgEffective && onlyTag.items.length >= 9) {
      emitSingleTagOrgColumns(lines, onlyTag.items, inline)
    } else {
      emitRecordItems(lines, onlyTag.items, inline)
    }
    return lines.join('\n')
  }
  if (!isYear) {
    const lines = ['# ' + icon('git-branch')]
    appendBranchesFrom(lines, branches, inline)
    return lines.join('\n')
  }

  const lines = [`# ${title}`]
  // 历史回顾导图：同样只保留「分类名称 → 具体要点」两级；
  // 节点文本开头不再带【MM-DD】日期前缀，只显示纯粹的要点内容。
  // 换行与主界面导图走同一套机制（宽度自适应 + 仅原文回车折行），两页行为完全一致；
  appendBranchesFrom(lines, branches, inline)
  return lines.join('\n')
}

