// ============================================================================
// v76.86 + v1.0 Quick Look 灯箱（独立顶层窗口）渲染层
// ----------------------------------------------------------------------------
// 职责：
//   ① 按主进程下发的 { images, index } 画大图（96% 极致视口 + 透明 SVG 纯白底）；
//   ② 多图时支持 ← → / 左右箭头翻页，并显示 1 / N；
//   ③ 平滑滚轮缩放（鼠标中心锚定）、左键拖拽平移、双击 1x↔2x 切换、+/- /0 快捷键；
//   ④ Ctrl+C 走主进程统一 2x~3x 超清 PNG 写入剪贴板（零 Tainted canvases 报错）；
//   ⑤ 退出动作将控制权交回主进程（隐藏灯箱 + 唤回打卡窗）。
// ============================================================================
import './lightbox.css'

;(function injectQuickLookEnhancedStyle() {
  if (typeof document === 'undefined' || document.getElementById('lb-ql-enhanced-style')) return
  const style = document.createElement('style')
  style.id = 'lb-ql-enhanced-style'
  style.textContent = [
    '.lb-stage { position: fixed; inset: 0; overflow: hidden; }',
    '.lb-img { position: absolute; left: 0; top: 0; max-width: none; max-height: none; transform-origin: 0 0; will-change: auto; animation: none; transition: none !important; }',
    ".lb-img.is-svg, .lb-img[src$='.svg'], .lb-img[src^='data:image/svg+xml'] { background: #ffffff; padding: 8px; border-radius: 8px; box-shadow: 0 18px 46px rgba(0, 0, 0, 0.48); }",
    '.lb-img.is-pannable { cursor: grab; }',
    '.lb-img.is-dragging { cursor: grabbing; }',
    '.lb-ql-toast { position: fixed; right: 24px; bottom: 24px; z-index: 20; padding: 8px 14px; border-radius: 10px; background: rgba(20, 22, 28, 0.88); border: 1px solid rgba(255, 255, 255, 0.14); color: rgba(255, 255, 255, 0.94); font-size: 12.5px; pointer-events: none; opacity: 0; transform: translateY(6px); transition: opacity 0.18s ease, transform 0.18s ease; }',
    '.lb-ql-toast.show { opacity: 1; transform: translateY(0); }'
  ].join('\n')
  ;(document.head || document.documentElement).appendChild(style)
})()

const LIGHTBOX_FALLBACK = {
  'lightbox.windowTitle': '看图',
  'lightbox.imgAlt': '大图预览',
  'lightbox.hintCloseMulti': '滚轮缩放 · 拖拽平移 · Ctrl+C 复制 · ← → 切换 · Esc 关闭',
  'lightbox.hintCloseSingle': '滚轮缩放 · 拖拽平移 · Ctrl+C 复制 · Esc 或点击空白关闭',
  'lightbox.loadFailedClose': '图片加载失败 · 点击或按 Esc 关闭'
}
let lightboxDict = null

function t(key) {
  const parts = String(key || '').split('.')
  let cur = lightboxDict
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') { cur = null; break }
    cur = cur[p]
  }
  return typeof cur === 'string' ? cur : (LIGHTBOX_FALLBACK[key] || key)
}

const stage = document.getElementById('lb-stage')
const imgEl = document.getElementById('lb-img')
const counterEl = document.getElementById('lb-counter')
const hintEl = document.getElementById('lb-hint')
const prevBtn = document.getElementById('lb-prev')
const nextBtn = document.getElementById('lb-next')

const toastEl = document.createElement('div')
toastEl.id = 'lb-ql-toast'
toastEl.className = 'lb-ql-toast'
document.body.appendChild(toastEl)

/** 当前这一组图片（文件名数组）与下标 */
let list = []
let idx = 0
let loadErrored = false
let closing = false

const MIN_SCALE = 1
const MAX_SCALE = 2.5
const AUTO_RESET_SNAP = 1.03
const WHEEL_ZOOM_SPEED = 0.00095
const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock'])
let scale = 1
let tx = 0
let ty = 0
let baseW = 0
let baseH = 0
let centerX = window.innerWidth / 2
let centerY = window.innerHeight / 2
let lastDragAt = 0
let toastTimer = 0

function cacheBaseSize() {
  const vw = window.innerWidth || 1100
  const vh = window.innerHeight || 760
  centerX = vw / 2
  centerY = vh / 2
  const maxW = Math.max(200, Math.round(vw * 0.96))
  const maxH = Math.max(160, Math.round(vh * 0.96))
  const natW = imgEl.naturalWidth || 0
  const natH = imgEl.naturalHeight || 0
  if (natW > 0 && natH > 0) {
    const ratio = Math.min(maxW / natW, maxH / natH, 1.6)
    baseW = Math.max(1, Math.round(natW * ratio))
    baseH = Math.max(1, Math.round(natH * ratio))
  } else {
    const r = imgEl.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      baseW = Math.round(r.width)
      baseH = Math.round(r.height)
    } else {
      baseW = Math.round(maxW * 0.8)
      baseH = Math.round(maxH * 0.8)
    }
  }
}

window.addEventListener('resize', () => {
  cacheBaseSize()
  resetTransform()
})

const isSvgSrc = (s) => /\.svg(?:[?#]|$)|^data:image\/svg\+xml/i.test(String(s || ''))
const imgUrl = (name) => {
  const raw = String(name || '')
  if (/^(?:appimg:|data:|file:|https?:)/i.test(raw)) return raw
  return `appimg:///${raw}`
}

function showQlToast(msg) {
  clearTimeout(toastTimer)
  toastEl.textContent = msg
  toastEl.classList.add('show')
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('show')
  }, 1000)
}

function clampQlPan() {
  const vw = window.innerWidth || 1100
  const vh = window.innerHeight || 760
  const curW = Math.max(1, Math.round((baseW || vw) * scale))
  const curH = Math.max(1, Math.round((baseH || vh) * scale))
  const pad = 12
  if (curW <= vw) {
    tx = Math.round((vw - curW) / 2)
  } else {
    tx = Math.round(Math.max(vw - curW - pad, Math.min(pad, tx)))
  }
  if (curH <= vh) {
    ty = Math.round((vh - curH) / 2)
  } else {
    ty = Math.round(Math.max(vh - curH - pad, Math.min(pad, ty)))
  }
  return { canPanX: curW > vw + 2, canPanY: curH > vh + 2, curW, curH }
}

// v1.0 (B3)：同步主灯箱原生整数像素清晰渲染，全程 transform: none，彻底消除 Quick Look SVG 放大发虚
function applyTransform() {
  if (!baseW || !baseH) cacheBaseSize()
  if (scale <= MIN_SCALE) {
    scale = MIN_SCALE
    const vw = window.innerWidth || 1100
    const vh = window.innerHeight || 760
    const curW = Math.max(1, Math.round(baseW))
    const curH = Math.max(1, Math.round(baseH))
    tx = Math.round((vw - curW) / 2)
    ty = Math.round((vh - curH) / 2)
    imgEl.style.width = `${curW}px`
    imgEl.style.height = `${curH}px`
    imgEl.style.left = `${tx}px`
    imgEl.style.top = `${ty}px`
    imgEl.style.transform = 'none'
    imgEl.classList.remove('is-pannable', 'is-dragging')
    return
  }
  const { canPanX, canPanY, curW, curH } = clampQlPan()
  imgEl.style.width = `${curW}px`
  imgEl.style.height = `${curH}px`
  imgEl.style.left = `${tx}px`
  imgEl.style.top = `${ty}px`
  imgEl.style.transform = 'none'
  imgEl.classList.toggle('is-pannable', canPanX || canPanY)
}

function resetTransform() {
  scale = MIN_SCALE
  tx = 0
  ty = 0
  applyTransform()
}

function zoomAt(clientX, clientY, nextScale) {
  if (!baseW) {
    cacheBaseSize()
    applyTransform()
  }
  let nextS = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScale))
  if (nextS < scale && nextS <= AUTO_RESET_SNAP) nextS = MIN_SCALE
  if (Math.abs(nextS - scale) < 0.0004) return
  if (nextS === MIN_SCALE) {
    resetTransform()
    return
  }
  const ratio = nextS / scale
  tx = clientX - (clientX - tx) * ratio
  ty = clientY - (clientY - ty) * ratio
  scale = nextS
  applyTransform()
}

function refreshLightboxTexts() {
  document.title = t('lightbox.windowTitle')
  imgEl.alt = t('lightbox.imgAlt')
  if (loadErrored) {
    hintEl.textContent = t('lightbox.loadFailedClose')
  } else if (list.length) {
    const multi = list.length > 1
    hintEl.textContent = multi ? t('lightbox.hintCloseMulti') : t('lightbox.hintCloseSingle')
  }
}

async function syncLightboxLang(payload) {
  try {
    const info = payload && payload.locale
      ? payload
      : ((await window.api?.getI18nState?.())?.data || null)
    if (info && info.locale) {
      document.documentElement.lang = info.locale
      if (info.lightboxDict) lightboxDict = info.lightboxDict
    }
    refreshLightboxTexts()
  } catch {}
}

window.api?.onI18nChanged?.((payload) => syncLightboxLang(payload))
syncLightboxLang()

imgEl.addEventListener('load', () => {
  baseW = 0
  baseH = 0
  cacheBaseSize()
  resetTransform()
})

imgEl.addEventListener('error', () => {
  loadErrored = true
  hintEl.textContent = t('lightbox.loadFailedClose')
})

function render() {
  loadErrored = false
  if (!list.length) {
    imgEl.hidden = true
    counterEl.hidden = true
    prevBtn.hidden = true
    nextBtn.hidden = true
    return
  }
  const src = imgUrl(list[idx])
  imgEl.hidden = false
  imgEl.classList.toggle('is-svg', isSvgSrc(src))
  imgEl.src = src
  resetTransform()
  const multi = list.length > 1
  counterEl.hidden = !multi
  counterEl.textContent = `${idx + 1} / ${list.length}`
  prevBtn.hidden = !multi
  nextBtn.hidden = !multi
  hintEl.textContent = multi ? t('lightbox.hintCloseMulti') : t('lightbox.hintCloseSingle')
}

function step(delta) {
  if (list.length < 2) return
  idx = (idx + delta + list.length) % list.length
  render()
}

async function copyCurrentImage() {
  if (!list.length || !window.api || typeof window.api.copyImageToClipboard !== 'function') return
  const src = imgUrl(list[idx])
  try {
    const res = await window.api.copyImageToClipboard(src)
    if (res && res.ok === false) throw new Error(res.error || '复制失败')
    showQlToast(document.documentElement.lang === 'en-US' ? 'Copied image' : '已复制图片')
  } catch (err) {
    showQlToast((document.documentElement.lang === 'en-US' ? 'Copy failed: ' : '复制失败：') + (err && err.message ? err.message : ''))
  }
}

async function close(char = '') {
  if (closing) return
  closing = true
  try {
    await window.api.closeLightbox(char)
  } catch {
    closing = false
  }
}

function applyPayload(payload) {
  const images = (payload && Array.isArray(payload.images) ? payload.images : []).filter(Boolean)
  const start = Math.trunc(Number(payload && payload.index))
  list = images
  idx = Number.isFinite(start) && images.length > 0 ? Math.max(0, Math.min(images.length - 1, start)) : 0
  closing = false
  render()
}

window.api?.onLightboxData?.((payload) => applyPayload(payload))

;(async () => {
  try {
    const res = await window.api?.getLightboxPayload?.()
    const data = res && res.ok ? res.data : null
    if (data && Array.isArray(data.images) && data.images.length && !list.length) {
      applyPayload(data)
    }
  } catch {}
})()

// ---------------------------------------------------------------------------
// v1.0 纯 GPU 0 延迟即时滚轮缩放 + 左键拖拽平移 + 双击切换 1x↔2x
// ---------------------------------------------------------------------------
stage.addEventListener('wheel', (e) => {
  e.preventDefault()
  const normDelta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 320 : e.deltaY
  const clamped = Math.max(-600, Math.min(600, normDelta || 0))
  zoomAt(e.clientX, e.clientY, scale * Math.exp(-clamped * WHEEL_ZOOM_SPEED))
}, { passive: false })

imgEl.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || scale <= MIN_SCALE) return
  const { canPanX, canPanY } = clampQlPan()
  if (!canPanX && !canPanY) return
  e.preventDefault()
  let lx = e.clientX
  let ly = e.clientY
  let moved = 0
  imgEl.classList.add('is-dragging')
  const onMove = (ev) => {
    const dx = canPanX ? ev.clientX - lx : 0
    const dy = canPanY ? ev.clientY - ly : 0
    moved += Math.abs(dx) + Math.abs(dy)
    tx += dx
    ty += dy
    lx = ev.clientX
    ly = ev.clientY
    applyTransform()
  }
  const onUp = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.removeEventListener('blur', onUp)
    imgEl.classList.remove('is-dragging')
    if (moved > 6) lastDragAt = Date.now()
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  window.addEventListener('blur', onUp)
})

imgEl.addEventListener('dblclick', (e) => {
  e.preventDefault()
  e.stopPropagation()
  if (scale <= 1.12) zoomAt(e.clientX, e.clientY, 2)
  else resetTransform()
})

// ---------------------------------------------------------------------------
// v1.0 键盘：Ctrl+C 复制超清图、多图 ← → 翻页，其余任意普通键立即关闭
// ---------------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
    e.preventDefault()
    void copyCurrentImage()
    return
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return
  if (MODIFIER_ONLY_KEYS.has(e.key)) return
  if (list.length > 1 && e.key === 'ArrowLeft') {
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    step(-1)
    return
  }
  if (list.length > 1 && e.key === 'ArrowRight') {
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    step(1)
    return
  }
  e.preventDefault()
  e.stopPropagation()
  e.stopImmediatePropagation()
  close('')
}, true)

stage.addEventListener('click', (e) => {
  if (Date.now() - lastDragAt < 260) return
  if (e.target === stage) close('')
})

prevBtn.addEventListener('click', (e) => {
  e.stopPropagation()
  step(-1)
})
nextBtn.addEventListener('click', (e) => {
  e.stopPropagation()
  step(1)
})

document.addEventListener('contextmenu', (e) => e.preventDefault())

window.__qlViewer = {
  get scale() { return scale },
  resetTransform,
  copyCurrentImage
}
