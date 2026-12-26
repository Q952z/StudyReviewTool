// ============================================================================
// micro.js —— PC 端高质感微交互四件套（v76.87）
// ----------------------------------------------------------------------------
// ① triggerBurstParticles  图标弹跳（0.8 → 1.2 → 1.0）+ 8 颗粒子 45° 炸开
// ② rollNumber / rollTo    数字平滑向上滚动（数值插值 + 位移上浮）
// ③ setupSubmitMorph       提交按钮三连变：Loading 正圆 → 成功绿勾 → 复原
// ④ bindHoldToConfirm      1.5s 环形进度长按确认（仅不可逆重度危险操作）
// 另附 installJellyToggles 果冻开关（全站 .switch / .ms-toggle 统一接管）
//
// 设计约束（与项目既有约定一致）：
//   · 零依赖、纯 DOM + CSS，不引入任何框架；
//   · 只碰表现层，不改任何业务数据路径；
//   · 所有工具都挂在 window.__micro 上，核验脚本可直接驱动。
// ============================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)))

/** 粒子配色：橙红暖色系（与 🔥 连击徽标同色相） */
const BURST_COLORS = ['#FF6B35', '#FF9500', '#FF3B30', '#FFB300', '#FF5E3A', '#FF2D55', '#FF8A00', '#FFC400']

/**
 * v76.90 无障碍兜底：检测系统是否开启「减少动态效果」(prefers-reduced-motion: reduce)。
 * ⛔ 兼容 headless 单元测试（verify-pc-micro-interactions.mjs 中 globalThis.window = undefined）：
 *    只有真实浏览器 window.matchMedia 返回 matches === true 且未设 forceMotion 时才返回 true。
 */
export function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window) return false
  if (window.__micro && window.__micro.forceMotion === true) return false
  try {
    return !!(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// ① 图标弹跳 + 粒子炸开
// ---------------------------------------------------------------------------

/** 粒子浮层：挂 body、position:fixed、pointer-events:none，绝不参与布局 */
let burstLayer = null

function ensureBurstLayer() {
  if (burstLayer && burstLayer.isConnected) return burstLayer
  burstLayer = document.createElement('div')
  burstLayer.className = 'mi-burst-layer'
  document.body.appendChild(burstLayer)
  return burstLayer
}

/**
 * 以 anchorEl 的几何中心为原点向外炸开 N 颗粒子，同时给 anchorEl 加一次弹跳。
 *
 * @param {HTMLElement} anchorEl 触发源（图标 / 数字 / 徽标）
 * @param {{count?:number, distance?:number, duration?:number, colors?:string[]}} opts
 * @returns {number} 实际生成的粒子数（0 = 未触发，例如元素隐藏）
 */
export function triggerBurstParticles(anchorEl, opts = {}) {
  if (!anchorEl || !anchorEl.isConnected) return 0
  if (prefersReducedMotion() && !opts.forceMotion) return 0
  const count = Math.max(1, Number(opts.count) || 8)
  const distance = Number(opts.distance) || 27 // 规范区间 24~30px
  const duration = Number(opts.duration) || 600
  const colors = Array.isArray(opts.colors) && opts.colors.length ? opts.colors : BURST_COLORS

  const rect = anchorEl.getBoundingClientRect()
  if (!rect.width && !rect.height) return 0 // 隐藏元素不炸
  const cx = rect.left + rect.width / 2
  const cy = rect.top + rect.height / 2

  // ---- 图标弹性缩放：0.8 → 1.2 → 1.0 ----
  anchorEl.classList.remove('mi-icon-bounce')
  void anchorEl.offsetWidth // 强制重排 → 连续触发也能重放
  anchorEl.classList.add('mi-icon-bounce')
  clearTimeout(anchorEl.__miBounceTimer)
  anchorEl.__miBounceTimer = setTimeout(() => anchorEl.classList.remove('mi-icon-bounce'), duration + 80)

  // ---- N 颗粒子：45° 间隔径向扩散 ----
  const layer = ensureBurstLayer()
  let made = 0
  for (let i = 0; i < count; i++) {
    const angleDeg = (360 / count) * i - 90 // 从正上方起顺时针均分
    const rad = (angleDeg * Math.PI) / 180
    const p = document.createElement('span')
    p.className = 'mi-burst-particle'
    p.style.left = cx + 'px'
    p.style.top = cy + 'px'
    p.style.background = colors[i % colors.length]
    p.style.setProperty('--mi-dx', (Math.cos(rad) * distance).toFixed(2) + 'px')
    p.style.setProperty('--mi-dy', (Math.sin(rad) * distance).toFixed(2) + 'px')
    p.style.setProperty('--mi-dur', duration + 'ms')
    layer.appendChild(p)
    made++
    const drop = () => {
      if (p.parentNode) p.parentNode.removeChild(p)
    }
    p.addEventListener('animationend', drop, { once: true })
    // 兜底：animationend 万一没触发，也必须清干净（600ms 后不许留 DOM）
    setTimeout(drop, duration + 150)
  }
  return made
}

/** 取当前粒子浮层（核验脚本 / 调试用；正常业务不需要） */
export function getBurstLayer() {
  return burstLayer
}

// ---------------------------------------------------------------------------
// ② 数字平滑向上滚动
// ---------------------------------------------------------------------------

/**
 * 把 el 的数字从 fromVal 滚到 toVal。
 *
 * 两层叠加：
 *   · 数值层：rAF + easeOutCubic 逐帧递增（不是一次性跳变）；
 *   · 位移层：CSS 关键帧把文本从下方 0.55em 上浮归位（时长与本次对齐）。
 *
 * @param {HTMLElement} el
 * @param {number|string} fromVal 非数字 → 直接赋值，不做动画
 * @param {number|string} toVal
 * @param {number} duration 毫秒，默认 400
 */
export function rollNumber(el, fromVal, toVal, duration = 400) {
  if (!el) return
  const to = Number(toVal)
  const from = Number(fromVal)
  const dur = Math.max(120, Number(duration) || 400)

  if (el.__miRollRaf) {
    cancelAnimationFrame(el.__miRollRaf)
    el.__miRollRaf = 0
  }

  // 非数字 / 首尾相同 / 无 rAF → 直接落值（与旧行为 100% 兼容）
  if (!Number.isFinite(to)) {
    el.textContent = String(toVal == null ? '' : toVal)
    return
  }
  if (!Number.isFinite(from) || from === to || typeof requestAnimationFrame !== 'function' || prefersReducedMotion()) {
    el.textContent = String(to)
    return
  }

  el.textContent = String(from)
  el.style.setProperty('--mi-num-dur', dur + 'ms')
  el.classList.remove('mi-num-roll')
  void el.offsetWidth // 强制重排 → 连点也能逐次重放
  el.classList.add('mi-num-roll')

  const t0 = performance.now()
  const tick = (now) => {
    const p = Math.min(1, (now - t0) / dur)
    const eased = 1 - Math.pow(1 - p, 3) // easeOutCubic
    if (p < 1) {
      el.textContent = String(Math.round(from + (to - from) * eased))
      el.__miRollRaf = requestAnimationFrame(tick)
    } else {
      el.__miRollRaf = 0
      el.textContent = String(to)
      el.classList.remove('mi-num-roll')
    }
  }
  el.__miRollRaf = requestAnimationFrame(tick)
}

/**
 * 便捷版：读元素当前数字 → 滚到新值。非数字内容（"—" / "今天"）直接赋值。
 * @returns {boolean} 是否走了动画
 */
export function rollTo(el, nextVal, duration = 400) {
  if (!el) return false
  const prevRaw = String(el.textContent || '').trim()
  const prev = Number(prevRaw)
  const next = Number(nextVal)
  if (!Number.isFinite(next)) {
    el.textContent = String(nextVal == null ? '' : nextVal)
    return false
  }
  if (!Number.isFinite(prev) || prevRaw === '' || prev === next) {
    el.textContent = String(next)
    return false
  }
  rollNumber(el, prev, next, duration)
  return true
}

// ---------------------------------------------------------------------------
// ③ 提交按钮三连变（Submit Morph）
// ---------------------------------------------------------------------------

/**
 * 把 btnEl 接管为 Morph 按钮，返回可直接调用的 run()（供 Ctrl+S 等快捷键复用）。
 *
 * 状态机：idle → loading（正圆 38px + 旋转环）→ success（#34C759 + 白勾，停留 1s）→ idle
 * 业务回调返回 false 视为「取消」（例如保存对话框被关）→ 直接复原，不打绿勾。
 *
 * @param {HTMLElement} btnEl
 * @param {(...a:any[]) => any} asyncAction
 * @param {{successHold?:number, circle?:number, restoreDur?:number}} opts
 * @returns {(...a:any[]) => Promise<any>}
 */
export function setupSubmitMorph(btnEl, asyncAction, opts = {}) {
  if (!btnEl || typeof asyncAction !== 'function') return async () => undefined
  // 幂等：同一按钮重复 setup 直接返回既有运行器，绝不叠加 click 监听
  if (btnEl.__miMorphRun) return btnEl.__miMorphRun
  const successHold = Number(opts.successHold) || 1000
  const circle = Number(opts.circle) || 38
  const restoreDur = Number(opts.restoreDur) || 300
  let busy = false

  /** 展开回原尺寸 → 还原内联样式 → 解禁。三步必须分开，否则没有过渡 */
  async function restore(snap) {
    btnEl.classList.remove('mi-morph-loading', 'mi-morph-success')
    if (btnEl.innerHTML !== snap.html) btnEl.innerHTML = snap.html
    btnEl.style.width = snap.width
    btnEl.style.height = snap.height
    btnEl.removeAttribute('aria-busy')
    await sleep(restoreDur)
    // ⚠️ 必须还原**原始内联值**（可能是 '120px'，也可能是 ''），
    //    直接清空会把按钮自带的 style 一起抹掉。
    // ⚠️ 用 || '' 兜底：元素原本没有内联 width 时 snap.inlineW 是 undefined，
    //    直接赋值在部分实现下会写成字符串 "undefined"（样式表里变成非法值）。
    btnEl.style.width = snap.inlineW || ''
    btnEl.style.height = snap.inlineH || ''
    btnEl.classList.remove('mi-morph')
    btnEl.disabled = snap.disabled
  }

  async function run(...args) {
    // 防重复点击：busy 覆盖异步全过程，disabled 覆盖外部主动禁用
    if (busy || btnEl.disabled) return undefined
    const rect = btnEl.getBoundingClientRect()
    // 不可见（隐藏面板）时降级为普通调用，绝不卡住业务流程
    if (!rect.width || !rect.height) return asyncAction(...args)

    busy = true
    const snap = {
      width: rect.width + 'px',
      height: rect.height + 'px',
      inlineW: btnEl.style.width,
      inlineH: btnEl.style.height,
      html: btnEl.innerHTML,
      disabled: btnEl.disabled
    }

    btnEl.classList.add('mi-morph')
    btnEl.style.width = snap.width
    btnEl.style.height = snap.height
    void btnEl.offsetWidth
    btnEl.disabled = true
    btnEl.setAttribute('aria-busy', 'true')
    btnEl.classList.add('mi-morph-loading')
    btnEl.style.width = circle + 'px' // 向中心收缩成正圆
    btnEl.style.height = circle + 'px'

    let result
    try {
      result = await asyncAction(...args)
    } catch (err) {
      await restore(snap)
      busy = false
      throw err
    }

    if (result === false) {
      // 用户取消（保存对话框关闭 / 转离线队列等）→ 不算成功
      await restore(snap)
      busy = false
      return result
    }

    btnEl.classList.remove('mi-morph-loading')
    btnEl.classList.add('mi-morph-success')
    await sleep(successHold)
    await restore(snap)
    busy = false
    return result
  }

  // ⛔ 关键一步：把「图标 + 文本」整体包进 .mi-morph-label。
  //   按钮里通常有裸文本节点（如「仅保存」三个字直接是 textNode），
  //   裸文本不受 opacity 影响 —— 不包起来的话收缩成正圆后还挂着半截文字。
  if (!btnEl.querySelector(':scope > .mi-morph-label')) {
    const label = document.createElement('span')
    label.className = 'mi-morph-label'
    while (btnEl.firstChild) label.appendChild(btnEl.firstChild)
    btnEl.appendChild(label)
  }

  btnEl.classList.add('mi-morph-ready')
  btnEl.addEventListener('click', (e) => {
    e.preventDefault()
    // 业务侧异常已在内部 try/catch 里处理过；这里再兜一层，避免未捕获的 rejection
    run().catch(() => {})
  })
  btnEl.__miMorphRun = run
  return run
}

// ---------------------------------------------------------------------------
// ④ 1.5s 环形进度长按确认
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg'
const RING_LEN = 100 // 配合 pathLength="100"，与真实周长解耦

/**
 * 给按钮装「长按确认」：按下 → 外圈环形进度 1.5s 走满 → 振颤 + 绿勾 → 执行业务回调。
 * 中途松开 / 移出 → 进度迅速平滑倒退归零，操作自动取消（安全防误触）。
 *
 * ⛔ 形状说明：按钮是胶囊形，所以环形用**等半径圆角矩形描边**（rx/ry 按真实长宽比换算），
 *    仍然是 stroke-dasharray / stroke-dashoffset 驱动的一整圈闭合进度；
 *    真圆环在 28px 高的按钮上会溢出到按钮外面。
 *
 * @param {HTMLElement} btnEl
 * @param {{duration?:number, label?:string, confirmLabel?:string, onConfirm?:Function}} opts
 * @returns {{destroy:Function, setLabel:Function, _state:Function}|null}
 */
export function bindHoldToConfirm(btnEl, opts = {}) {
  if (!btnEl) return null
  if (btnEl.__miHold) return btnEl.__miHold.api // 幂等：同一按钮只装一次

  const duration = Number(opts.duration) || 1500
  const getConfirmLabel = () =>
    typeof opts.confirmLabel === 'function' ? String(opts.confirmLabel()) : String(opts.confirmLabel || '已删除')
  const onConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : () => undefined
  const fallbackLabel = String(btnEl.textContent || '').trim()
  let customLabel = opts.label
  const getIdleLabel = () =>
    typeof customLabel === 'function'
      ? String(customLabel())
      : customLabel != null
        ? String(customLabel)
        : fallbackLabel
  const originalHTML = btnEl.innerHTML

  // ---- 结构：标签 + 环形进度 SVG（一次性重建，后续只改文本）----
  btnEl.classList.add('mi-hold')
  btnEl.textContent = ''

  const labelEl = document.createElement('span')
  labelEl.className = 'mi-hold-label'
  labelEl.textContent = getIdleLabel()

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'mi-hold-ring')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.setAttribute('preserveAspectRatio', 'none') // 跟随按钮任意长宽比拉伸
  svg.setAttribute('aria-hidden', 'true')

  const mkRect = (cls) => {
    const r = document.createElementNS(SVG_NS, 'rect')
    r.setAttribute('class', cls)
    r.setAttribute('x', '0.5')
    r.setAttribute('y', '0.5')
    r.setAttribute('width', '99')
    r.setAttribute('height', '99')
    r.setAttribute('pathLength', String(RING_LEN))
    r.setAttribute('fill', 'none')
    return r
  }
  const trackRect = mkRect('mi-hold-track')
  const barRect = mkRect('mi-hold-bar')
  svg.appendChild(trackRect)
  svg.appendChild(barRect)

  btnEl.appendChild(labelEl)
  btnEl.appendChild(svg)

  let raf = 0
  let startedAt = 0
  let phase = 'idle' // idle | arming | done
  let resetTimer = 0

  /** 按按钮当前长宽比把视觉圆角换算成 viewBox 单位（rx/ry 分开 → 任意比例都是等圆角） */
  function syncCorners() {
    const r = btnEl.getBoundingClientRect()
    if (!r.width || !r.height) return
    const radiusPx = Math.min(r.height / 2, 10)
    const rx = ((radiusPx / r.width) * 100).toFixed(2)
    const ry = ((radiusPx / r.height) * 100).toFixed(2)
    trackRect.setAttribute('rx', rx)
    trackRect.setAttribute('ry', ry)
    barRect.setAttribute('rx', rx)
    barRect.setAttribute('ry', ry)
  }

  function setProgress(p) {
    barRect.style.strokeDashoffset = String(RING_LEN * (1 - p))
  }

  function clearTimer() {
    if (resetTimer) {
      clearTimeout(resetTimer)
      resetTimer = 0
    }
  }

  const onWindowBlur = () => cancel()
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.hidden) cancel()
  }
  const detachGlobalCancel = () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', onWindowBlur)
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }

  /** 中途取消：环形进度迅速平滑倒退回 0 */
  function cancel() {
    detachGlobalCancel()
    if (phase !== 'arming') return
    phase = 'idle'
    if (raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
    btnEl.classList.remove('mi-hold-arming')
    barRect.classList.add('mi-hold-retreat')
    setProgress(0)
    clearTimeout(btnEl.__miRetreatTimer)
    btnEl.__miRetreatTimer = setTimeout(() => barRect.classList.remove('mi-hold-retreat'), 260)
  }

  function finish() {
    detachGlobalCancel()
    phase = 'done'
    btnEl.classList.remove('mi-hold-arming')
    btnEl.classList.add('mi-hold-done')
    labelEl.textContent = getConfirmLabel()
    setProgress(1)
    // 停留 800ms → 执行业务回调 → 复原
    resetTimer = setTimeout(async () => {
      resetTimer = 0
      try {
        await onConfirm()
      } catch {
        /* 业务自己会提示；这里保证按钮一定能复原 */
      } finally {
        btnEl.classList.remove('mi-hold-done')
        barRect.classList.add('mi-hold-retreat')
        setProgress(0)
        labelEl.textContent = getIdleLabel()
        setTimeout(() => barRect.classList.remove('mi-hold-retreat'), 260)
        phase = 'idle'
      }
    }, 800)
  }

  function onDown(e) {
    if (btnEl.disabled || phase === 'arming' || phase === 'done') return
    // 只认左键 / 触摸 / 笔；右键与中键不参与
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.preventDefault()
    syncCorners()
    phase = 'arming'
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('blur', onWindowBlur)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    btnEl.classList.add('mi-hold-arming')
    barRect.classList.remove('mi-hold-retreat')
    setProgress(0)
    startedAt = performance.now()
    const tick = (now) => {
      if (phase !== 'arming') return
      const p = Math.min(1, (now - startedAt) / duration)
      setProgress(p)
      if (p < 1) raf = requestAnimationFrame(tick)
      else {
        raf = 0
        finish()
      }
    }
    raf = requestAnimationFrame(tick)
  }

  const onClick = (e) => {
    e.preventDefault()
    e.stopPropagation()
  }

  btnEl.addEventListener('pointerdown', onDown)
  btnEl.addEventListener('pointerup', cancel)
  btnEl.addEventListener('pointerleave', cancel)
  btnEl.addEventListener('pointercancel', cancel)
  // 长按走完后浏览器仍会补发一次 click —— 吞掉，避免业务被触发两遍
  btnEl.addEventListener('click', onClick)

  const api = {
    destroy() {
      detachGlobalCancel()
      if (raf) cancelAnimationFrame(raf)
      clearTimer()
      clearTimeout(btnEl.__miRetreatTimer)
      btnEl.removeEventListener('pointerdown', onDown)
      btnEl.removeEventListener('pointerup', cancel)
      btnEl.removeEventListener('pointerleave', cancel)
      btnEl.removeEventListener('pointercancel', cancel)
      btnEl.removeEventListener('click', onClick)
      btnEl.classList.remove('mi-hold', 'mi-hold-arming', 'mi-hold-done')
      if (originalHTML) btnEl.innerHTML = originalHTML
      btnEl.__miHold = null
    },
    setLabel(next) {
      customLabel = next
      if (phase === 'idle') labelEl.textContent = getIdleLabel()
    },
    _state: () => ({
      phase,
      offset: Number(barRect.style.strokeDashoffset || RING_LEN),
      label: labelEl.textContent,
      duration
    })
  }
  btnEl.__miHold = { api, opts: { duration, confirmLabel: opts.confirmLabel, label: opts.label } }
  return api
}

// ---------------------------------------------------------------------------
// 附：果冻开关（全站 .switch / .ms-toggle 统一接管）
// ---------------------------------------------------------------------------

/**
 * 用事件代理接管全站开关的 change，给滑块挂一次 350ms 的果冻关键帧。
 * 代理的好处：动态生成的开关（设置面板重渲染 / 手机抽屉）无需二次注册。
 * @returns {boolean} true = 本次真正安装
 */
export function installJellyToggles() {
  if (window.__miJellyInstalled) return false
  window.__miJellyInstalled = true
  document.addEventListener(
    'change',
    (e) => {
      const input = e.target
      if (!input || input.type !== 'checkbox') return
      const lab = input.closest('.switch, .ms-toggle')
      if (!lab) return
      const knob = lab.querySelector('.slider') || lab.querySelector('.ms-toggle-slider')
      if (!knob) return
      const cls = input.checked ? 'mi-jelly-on' : 'mi-jelly-off'
      knob.classList.remove('mi-jelly-on', 'mi-jelly-off')
      void knob.offsetWidth // 强制重排 → 连续切换也能重放
      knob.classList.add(cls)
      // 兜底清类放在动画结束后 60ms（v76.88：动画 350→180ms，这里同步从 400 收紧到 240）。
      // ⛔ 只清类、不改时长 —— 真正的观感完全由 CSS 的 animation 决定，这个定时器只防类名堆积。
      clearTimeout(knob.__miJellyTimer)
      knob.__miJellyTimer = setTimeout(() => knob.classList.remove('mi-jelly-on', 'mi-jelly-off'), 240)
    },
    true // capture：即便业务侧 stopPropagation 也能拿到
  )
  return true
}

// ---------------------------------------------------------------------------
// 核验后门：供 scripts/verify/verify-pc-micro-interactions.mjs 直接驱动
// ---------------------------------------------------------------------------
if (typeof window !== 'undefined') {
  window.__micro = {
    triggerBurstParticles,
    rollNumber,
    rollTo,
    setupSubmitMorph,
    bindHoldToConfirm,
    installJellyToggles,
    prefersReducedMotion,
    burstLayer: getBurstLayer
  }
}
