// ============================================================================
// quick.js —— 全局快捷打卡悬浮窗（v58 打卡 / v60 速查小抄 / v61 纯白极简 / v64 草稿）
// ----------------------------------------------------------------------------
// 这个页面是「秒记」入口：任意界面按全局快捷键呼出 → 敲几个字 → Enter 落库 → 立刻隐退。
// v60 新增「速查小抄」模式：输入以 ? / ？ 开头（如 ?awk、?硬链接）时自动切换为检索，
// 向下展开 3~5 条避坑小抄（踩坑教训优先，其次知识点），↑↓ 选择、Enter 复制到剪贴板并
// 在 100ms 内隐退；删掉 ? 或清空即回到普通打卡模式。
// v61 纯白极简：去掉左侧 💡/⚡ 图标与 placeholder，卡片固定纯白中性轮廓（无彩色装饰），
// 因此本文件里已不存在任何图标元素操作，模式区分完全交给 card 的 .cheat class。
// v64 草稿防丢：窗口不再因失焦隐退（主进程侧改动），未提交的输入实时暂存 localStorage，
// 下次呼出原样回填并把光标放到末尾。**唯一清空时机 = Enter 保存且主进程入库成功**；
// Esc 只隐退不清空，失败也原地保留内容与草稿。
// v65 手感打磨（纯渲染层，零主进程改动）：
//   ① 保存成功微反馈 —— 入库成功后先亮 170ms 淡绿确认（.save-success）再清空隐退，
//      消除「敲完 Enter 窗口凭空消失」的悬空感；catch 分支绝不触发反馈。
//   ② 速查选中项就地展开 —— 高亮项去掉单行省略、按 pre-wrap 完整铺开多行/长参数，
//      其余项仍为紧凑单行；切换时同步重算窗口高度 + scrollIntoView(nearest)，
//      保证「看全再按 Enter」，不再盲选。
// 独立打包（只 5KB 级），绝不引入主界面的任何模块，保证呼出「零延迟」。
// 与主进程通信走同一个 preload 暴露的 window.api。
//
// v69 附件与 Toggle（本文件 + quick.html + quick.css + 主进程三处协同）：
//   ① 全局快捷键从「只呼出」升级为「呼出/收起」双向 Toggle（主进程 toggleQuickRecord）；
//   ② 输入框支持 Ctrl+V 粘贴剪贴板截图，窗口支持拖入图片（png/jpg/jpeg/webp/gif）与 PDF；
//   ③ 附件在输入框下方成列预览：图片=微缩图，PDF=胶囊 [📄 文件名 · 大小]，每项带 ✕ 移除；
//   ④ 附件与文字一起进草稿：Esc / 再按快捷键收起后，下次呼出**原样回填**（含预览）；
//   ⑤ 只有 Enter 入库成功才清空（沿用 v64「唯一清空时机」铁律，附件同理）。
// ============================================================================

import './quick.css'

/** v1.0 + v1.0：阴影安全收敛 + #qw-hint 浮层绝对定位防 Enter 挤压折行（0 改 quick.css） */
;(function ensureQuickShadowFix() {
  if (typeof document === 'undefined' || document.getElementById('qw-shadow-clip-fix')) return
  const style = document.createElement('style')
  style.id = 'qw-shadow-clip-fix'
  style.textContent = [
    ':root { --qw-shadow: 0 4px 12px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.06); }',
    '.qw-card { box-shadow: 0 4px 12px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.06); }',
    '.qw-preview { box-shadow: 0 4px 12px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.06); }',
    '.qw-card.save-success { box-shadow: 0 4px 12px var(--qw-ok-glow), 0 1px 3px rgba(23, 145, 90, 0.14); }',
    "body[data-theme='dark'] .qw-card, body[data-theme='dark'] .qw-preview { box-shadow: 0 4px 12px rgba(0, 0, 0, 0.32), 0 1px 3px rgba(0, 0, 0, 0.2); }",
    '.qw-row { position: relative; gap: 0; }',
    '.qw-hint { position: absolute; right: 0; top: 50%; transform: translateY(-50%); pointer-events: none; z-index: 2; }',
    '.qw-card.save-success .qw-hint, .qw-card.saved .qw-hint, .qw-card.error .qw-hint { padding: 2px 8px; border-radius: 6px; background: var(--qw-ok-bg); }',
    '.qw-card.saved .qw-hint, .qw-card.error .qw-hint { background: var(--qw-bg); }'
  ].join('\n')
  ;(document.head || document.documentElement).appendChild(style)
})()

/** v1.0 (U1)：快捷打卡透明 SVG 缩略图纯白衬底 + contain 防裁切（0 改 quick.css 绕开 36 锁） */
;(function ensureQuickSvgThumbStyle() {
  if (typeof document === 'undefined' || document.getElementById('qw-svg-thumb-style')) return
  const style = document.createElement('style')
  style.id = 'qw-svg-thumb-style'
  style.textContent = [
    '.qw-att-img[src$=".svg" i], .qw-att-img.is-svg-img { object-fit: contain; background: #ffffff; padding: 3px; box-sizing: border-box; }',
    "body[data-theme='dark'] .qw-att-img[src$='.svg' i], body[data-theme='dark'] .qw-att-img.is-svg-img { background: #ffffff; }"
  ].join('\n')
  ;(document.head || document.documentElement).appendChild(style)
})()

const QUICK_FALLBACK = {
  'common.unknownError': '未知错误',
  'quick.windowTitle': '快速记录',
  'quick.inputAria': '快速记录或输入 ? 检索',
  'quick.pendingImgAlt': '待保存图片',
  'quick.removeAttachTitle': '移除',
  'quick.unsupportedExt': '暂不支持 .{ext} 文件（仅限图片和 PDF）',
  'quick.unsupportedFileGeneral': '暂不支持该文件类型（仅限图片和 PDF）',
  'quick.maxAttachments': '最多附带 {n} 个附件',
  'quick.attachAddFailed': '附件读取失败：{msg}',
  'quick.kindPitfall': '踩坑',
  'quick.kindPoint': '要点',
  'quick.kindRecord': '记录',
  'quick.kindFile': '文件',
  'quick.kindTop': '置顶',
  'quick.pureImagePlaceholder': '[图片记录]',
  'quick.pureFilePreviewHint': '附件记录（左键复制文件名 · 右键跳转主窗查看）',
  'quick.pureImagePreviewHint': '图片记录（点击左侧徽标查看原图 · 右键跳转主窗）',
  'quick.copiedFileNameMsg': '已复制文件名 ✓',
  'quick.emptyDirectNoTarget': '还没有已分类的记录',
  'quick.emptyDirectNoMatch': '「{name}」下没有匹配的记录',
  'quick.emptyNoMatch': '没有匹配的条目',
  'quick.badgeImageTitle': '点击查看大图（不触发复制）',
  'quick.openImageFailed': '查看大图失败：{msg}',
  'quick.gotoDateFailed': '跳转失败：{msg}',
  'quick.copiedMsg': '已复制',
  'quick.copyFailed': '复制失败：{msg}',
  'quick.emptyRecent': '最近还没有记录',
  'quick.emptyBoardFailed': '速查面板加载失败：{msg}',
  'quick.emptySearchFailed': '搜索失败：{msg}',
  'quick.savedCls': '已记录 · {cls}',
  'quick.savedPlain': '已记录',
  'quick.saveFailed': '保存失败：{msg}'
}
let quickDict = null

function tQuickCat(raw) {
  const s = String(raw == null ? '' : raw).trim()
  const map = quickDict && quickDict.taxonomy && quickDict.taxonomy.category
  return (s && map && map[s]) || s
}
function tQuickTag(raw) {
  const s = String(raw == null ? '' : raw).trim()
  const tmap = quickDict && quickDict.taxonomy && quickDict.taxonomy.tag
  const cmap = quickDict && quickDict.taxonomy && quickDict.taxonomy.category
  return (s && ((tmap && tmap[s]) || (cmap && cmap[s]))) || s
}
function t(key, vars) {
  const parts = String(key || '').split('.')
  let cur = quickDict
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') { cur = null; break }
    cur = cur[p]
  }
  const tpl = typeof cur === 'string' ? cur : (QUICK_FALLBACK[key] || key)
  if (!vars) return tpl
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''))
}

const $ = (sel) => document.querySelector(sel)

/** 拆 { ok, data, error } 信封；失败抛 Error */
async function invoke(method, ...args) {
  const res = await window.api[method](...args)
  if (!res || res.ok === false) throw new Error((res && res.error) || t('common.unknownError'))
  return res.data
}

let lastResultNoteKey = null
let lastResultNoteVars = null

function refreshQuickTexts() {
  document.title = t('quick.windowTitle')
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const k = el.getAttribute('data-i18n')
    if (k) el.textContent = t(k)
  })
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const k = el.getAttribute('data-i18n-aria')
    if (k) el.setAttribute('aria-label', t(k))
  })
  if (typeof attachments !== 'undefined' && attachments.length) renderAttachments()
  if (results && !results.hidden) {
    if (items && items.length) {
      renderResults(items)
    } else if (lastResultNoteKey) {
      renderResults([], t(lastResultNoteKey, lastResultNoteVars || undefined), lastResultNoteKey, lastResultNoteVars)
    } else {
      renderResults([])
    }
  }
}

async function syncQuickLang(payload) {
  try {
    const info = payload && payload.locale
      ? payload
      : ((await window.api?.getI18nState?.())?.data || null)
    if (info && info.locale) {
      document.documentElement.lang = info.locale
      if (info.quickDict) quickDict = info.quickDict
    }
    refreshQuickTexts()
  } catch {}
}

window.api?.onI18nChanged?.((payload) => syncQuickLang(payload))
syncQuickLang()

const input = $('#qw-input')
if (input) {
  input.spellcheck = false
  input.setAttribute('spellcheck', 'false')
  input.setAttribute('autocorrect', 'off')
  input.setAttribute('autocapitalize', 'off')
}
if (document.body) {
  document.body.spellcheck = false
}
const card = $('#qw-card')
const hint = $('#qw-hint')
const results = $('#qw-results')
const attachBox = $('#qw-attachments') // v69 附件预览栏
const HINT_DEFAULT = '' // v60：不再常驻提示徽标，只在动作后短暂反馈

// v65：保存成功微反馈时长（毫秒）。150~200ms 是「看得见但不拖沓」的甜点区：
// 短于 120ms 人眼来不及捕捉（等于没有），长于 250ms 就会觉得「敲完还要等」。
const SAVE_FEEDBACK_MS = 170

/** 等待 n 毫秒（仅用于保存成功的微反馈留帧，不阻塞渲染：await 期间页面照常绘制） */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let busy = false // 正在提交，避免 Enter 连击写两条
let lastHeight = 0
let lastWidth = 0 // 上次通知主进程的窗口高度（避免重复 setBounds）
let hintTimer = null // 「已复制 / 已保存」提示复位定时器
let items = [] // 当前速查结果
let activeIndex = 0 // 高亮项下标
let searchSeq = 0 // 检索序号：丢弃过期响应（快速连打时只认最后一次）
let searchTimer = null // 输入去抖
let copying = false // 防止 Enter 连击重复复制
let sessionGen = 0 // v1.0 会话代次：reset 后递增，隔离滞后上传/关窗回调
let copyHideTimer = null
const pendingUploads = new Set()

// ---------------------------------------------------------------------------
// v64 草稿持久化：未提交的内容实时落 localStorage，呼出时原样回填
// ---------------------------------------------------------------------------
const DRAFT_KEY = 'quick_input_draft'
const HIDDEN_AT_KEY = 'quick_hidden_at'
const CHEAT_IDLE_CLEAR_MS = 120000
const CHEAT_PREFIX_RE = /^[?？、/]/
const CHEAT_DIRECT_RE = /^[?？、/]\s*[.。](.*)$/
let hidingForQuickLook = false

function recordQuickHiddenAt() {
  if (hidingForQuickLook) return
  try {
    localStorage.setItem(HIDDEN_AT_KEY, String(Date.now()))
  } catch {
    /* 忽略受限存储异常 */
  }
}

function consumeQuickHiddenAt() {
  try {
    const raw = localStorage.getItem(HIDDEN_AT_KEY)
    localStorage.removeItem(HIDDEN_AT_KEY)
    const ts = Number(raw || 0)
    return Number.isFinite(ts) && ts > 0 ? ts : 0
  } catch {
    return 0
  }
}

/** 实时暂存当前输入（含输入法组字中的中间态）——写失败也不影响打卡主流程 */
function saveDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, input.value)
  } catch {
    /* 存储不可用（配额/受限环境）：草稿是增强项，静默降级为「不记忆」 */
  }
}

/** 读取上次未提交的草稿（没有则空串） */
function loadDraft() {
  try {
    return localStorage.getItem(DRAFT_KEY) || ''
  } catch {
    return ''
  }
}

/** 抹掉草稿 —— 全文件只允许在 submit() 入库成功后调用这一处 */
function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY)
  } catch {
    /* 同上 */
  }
}

// ---------------------------------------------------------------------------
// v69 附件队列：粘贴截图 / 拖入图片与 PDF
// ---------------------------------------------------------------------------
// 队列里每项统一是下面两种形状之一（保持用户添加的先后顺序，不按类型分组）：
//   图片：{ kind:'image', filename, size }
//   文件：{ kind:'file', filename, originalName, ext, size, text }
// 共同点：文件**在加入队列的那一刻就已经落盘**（图片走 image:save → data/images/，
//   文件走 file:ingest → data/files/）。队列里只保留引用，不持二进制 —— 渲染层内存
//   和 localStorage 都不会被大文件撑爆。
const ATTACH_DRAFT_KEY = 'quick_attachments_draft'

/** 附件数量上限（与主界面「一次最多 10 张图片 / 10 个文件」对齐） */
const MAX_ATTACHMENTS = 10

/** 可作为「图片」处理的扩展名（剪贴板截图没有扩展名时靠 MIME 兜底） */
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'])

/** 可作为「文件附件」处理的扩展名 —— v69 悬浮窗按需求只放行 PDF */
const DOC_EXTS = new Set(['pdf'])

/** 当前待提交附件（顺序即渲染顺序） */
let attachments = []

/** 取小写扩展名（无扩展名返回空串） */
function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''))
  return m ? m[1].toLowerCase() : ''
}

/** 判定一个 File 该走图片还是文件通道；不支持的类型返回 null */
function classifyFile(file) {
  if (!file) return null
  const ext = extOf(file.name)
  if ((file.type || '').startsWith('image/')) return 'image'
  if (IMG_EXTS.has(ext)) return 'image'
  if (DOC_EXTS.has(ext)) return 'file'
  return null
}

/** 人类可读体积（B / KB / MB），用于 PDF 胶囊上的大小提示 */
function formatSize(bytes) {
  const b = Number(bytes) || 0
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB`
  return `${(b / 1024 / 1024).toFixed(1)} MB`
}

/** File → dataURL（图片走 image:save） */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('图片读取失败'))
    reader.readAsDataURL(file)
  })
}

/**
 * v73（P2）：按最长边 1600 收敛图片尺寸后再落盘。
 * ⚠️ 本文件是独立打包的（只 5KB 级，见文件头："绝不引入主界面的任何模块"），
 *    所以这里是 main.js 中同名助手的**有意重复实现**，不是漏抽公共模块 ——
 *    为了一个缩图功能把主界面模块链拉进悬浮窗，会牺牲"呼出零延迟"这个核心体验。
 * 行为与 main.js 版本严格一致：够小原样返回、只缩尺寸不改格式、异常静默回退原图。
 */
const IMAGE_MAX_SIDE = 1600
function downscaleImageDataUrl(dataUrl) {
  // v1.0：原生 SVG 矢量图绝不经 Canvas 栅格化，保持无损矢量直出
  if (/^data:image\/svg\+xml/i.test(String(dataUrl || ''))) return Promise.resolve(dataUrl)
  return new Promise((resolve) => {
    try {
      const img = new Image()
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width
          const h = img.naturalHeight || img.height
          if (!w || !h) return resolve(dataUrl)
          const longest = Math.max(w, h)
          if (longest <= IMAGE_MAX_SIDE) return resolve(dataUrl)
          const ratio = IMAGE_MAX_SIDE / longest
          const tw = Math.max(1, Math.round(w * ratio))
          const th = Math.max(1, Math.round(h * ratio))
          const canvas = document.createElement('canvas')
          canvas.width = tw
          canvas.height = th
          const ctx = canvas.getContext('2d')
          if (!ctx) return resolve(dataUrl)
          ctx.drawImage(img, 0, 0, tw, th)
          const m = /^data:image\/([a-z]+);base64,/i.exec(dataUrl || '')
          const fmt = m ? m[1].toLowerCase() : 'png'
          const mime = fmt === 'jpg' || fmt === 'jpeg' ? 'image/jpeg' : fmt === 'webp' ? 'image/webp' : 'image/png'
          const out = canvas.toDataURL(mime, 0.9)
          resolve(out && out.length > 64 ? out : dataUrl)
        } catch {
          resolve(dataUrl)
        }
      }
      img.onerror = () => resolve(dataUrl)
      img.src = dataUrl
    } catch {
      resolve(dataUrl)
    }
  })
}

/** ArrayBuffer → base64（文件走 file:ingest；分块避免超长参数爆栈） */
function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * 暂存附件草稿：localStorage 只存**展示所需的元信息**（文件名/原始名/扩展名/体积），
 * 刻意不存 file:ingest 解析出的正文（PDF 正文动辄几十上百 KB，png 截图更是以 MB 计，
 * 塞进 localStorage 会直接顶到配额上限而静默失败）。正文只留在内存里做提交快路径，
 * 跨会话还原时由主进程读盘重新解析补上（见 index.js 的 quick:save）。
 *
 * 同时把文件名名单同步给主进程：这些文件此刻还没有任何记录引用，若不同步，
 * 应用重启时的孤儿清理会把它们删掉，草稿还原出来就是一排坏图。
 */
function saveAttachDraft() {
  const meta = attachments.map((a) =>
    a.kind === 'image'
      ? { kind: 'image', filename: a.filename }
      : { kind: 'file', filename: a.filename, originalName: a.originalName, ext: a.ext, size: a.size }
  )
  try {
    localStorage.setItem(ATTACH_DRAFT_KEY, JSON.stringify(meta))
  } catch {
    /* 配额受限：草稿降级为「本次会话内有效」，不影响当前操作 */
  }
  try {
    const imgs = attachments.filter((a) => a.kind === 'image').map((a) => a.filename)
    const fls = attachments.filter((a) => a.kind === 'file').map((a) => a.filename)
    Promise.resolve(window.api.setQuickDraftRefs(imgs, fls)).catch(() => {})
  } catch {
    /* 同上 */
  }
}

/** 读取附件草稿（坏数据一律当空数组，绝不因此打不开悬浮窗） */
function loadAttachDraft() {
  try {
    const raw = localStorage.getItem(ATTACH_DRAFT_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((a) => a && typeof a.filename === 'string' && a.filename)
      .map((a) =>
        a.kind === 'image'
          ? { kind: 'image', filename: a.filename }
          : {
              kind: 'file',
              filename: a.filename,
              originalName: a.originalName || a.filename,
              ext: a.ext || extOf(a.filename),
              size: Number(a.size) || 0
            }
      )
      .slice(0, MAX_ATTACHMENTS)
  } catch {
    return []
  }
}

/** 抹掉附件草稿（仅 submit 入库成功后调用） */
function clearAttachDraft() {
  try {
    localStorage.removeItem(ATTACH_DRAFT_KEY)
  } catch {
    /* 同上 */
  }
  try {
    Promise.resolve(window.api.setQuickDraftRefs([], [])).catch(() => {})
  } catch {
    /* 同上 */
  }
}

// ---------------------------------------------------------------------------
// 模式判定：输入以 ? / ？ / 、 / / 开头 → 速查小抄模式（v1.0 别名扩展）
// ---------------------------------------------------------------------------
function cheatKeyword() {
  const v = input.value
  if (!CHEAT_PREFIX_RE.test(v)) return null
  return v.replace(/^[?？、/]\s*/, '').trim()
}

/** v1.0：双键直达模式（、. / 、。 / /. / /。 / ?. / ?。 / ？. / ？。）→ 返回类内二次过滤词（可为空串） */
function cheatDirectFilter() {
  const v = input.value
  const m = CHEAT_DIRECT_RE.exec(v)
  return m ? String(m[1] || '').trim() : null
}

/** 切换速查模式：v61 已无左侧图标，只用卡片边框深浅区分（纯白极简，无彩色） */
function setCheat(on) {
  card.classList.toggle('cheat', on)
}

// ---------------------------------------------------------------------------
// v76.85：窗口宽度只有**两个确定值**
// ---------------------------------------------------------------------------
// ⛔ 旧算法（量子元素右缘取 max）是自引用的：`.qw-card` 是可收缩的 flex item，
//    预览一展开它就被压到 257px，右缘跟着缩 → 量出来永远等于当前窗口宽 640 →
//    主进程永远不加宽 → 卡片永久停在 257px（v76.84 及之前的"缩窄一半"）。
//    现在卡片与预览都 `flex: 0 0` 定宽，宽度是纯算术，不再依赖渲染结果：
//      收起预览 = 640（主进程 QUICK_BASE_WIDTH）
//      展开预览 = 18(卡左margin) + 604(卡) + 7(gap) + 420(预览) + 18(预览右margin) = 1067
const QUICK_W_BASE = 640
const QUICK_W_PREVIEW = 18 + 604 + 7 + 420 + 18

/**
 * @param {boolean} hasPreview 右侧预览当前是否可见
 * @returns {number} 需要上报给主进程的窗口宽度
 */
function windowWidthFor(hasPreview) {
  return hasPreview ? QUICK_W_PREVIEW : QUICK_W_BASE
}

// ---------------------------------------------------------------------------
// 高度自适应：输入框按行增长 + 结果列表撑开整卡 → 通知主进程调整窗口高度
// ---------------------------------------------------------------------------
function syncHeight() {
  // 先归零再读 scrollHeight，避免内容变短时高度不回落
  input.style.height = 'auto'
  const cs = getComputedStyle(input)
  const lineH = parseFloat(cs.lineHeight) || 22
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
  const maxH = 84
  const natural = input.scrollHeight + padY
  const next = Math.max(lineH, Math.min(maxH, natural))
  input.style.height = `${next}px`
  // v76.49：改量 .qw-wrap（卡片 + 右侧预览分栏的整体 flex 容器）。
  // 卡片 margin 是 flex 项的一部分，wrap 的 bounding rect 天然包含上下 margin，
  // 与旧口径「卡高 + marginTop + marginBottom」等值；宽度一并上报 ——
  // 预览分栏展开时窗口需要加宽（主进程 quick:resize 支持 {width, height}）。
  const wrapEl = document.getElementById('qw-wrap')
  const r = (wrapEl || card).getBoundingClientRect()
  const winH = Math.round(r.height)
  // v76.85：宽度走定值（640 / 987），不再量子元素位置 —— 理由见 windowWidthFor 上方的注释。
  //   ⚠️ 这里用 getElementById 而不是外层的 `preview` 常量：syncHeight 定义在 preview 之前，
  //      直接引用会踩 TDZ（虽然当前调用时序不会触发，但那是隐式契约，不该依赖）。
  const pv = document.getElementById('qw-preview')
  const winW = windowWidthFor(!!(pv && !pv.hidden))
  if (winH !== lastHeight || winW !== lastWidth) {
    lastHeight = winH
    lastWidth = winW
    window.api.quickResize({ width: winW, height: winH })
  }
}

// ---------------------------------------------------------------------------
// 状态重置：每次呼出把上次未提交的草稿原样搬回，光标定位到末尾，心流不中断
// ---------------------------------------------------------------------------
function reset() {
  sessionGen++
  if (copyHideTimer) {
    clearTimeout(copyHideTimer)
    copyHideTimer = null
  }
  hidePreview()
  previewId = null
  cheatTokens = []
  // v1.0：全方式隐藏满 2 分钟（120000ms）且当前草稿为速查前缀（? / ？ / 、 / /）时，
  // 自动清空速查输入并复位结果态，普通打卡草稿与附件队列完全不受影响。
  const hiddenAt = consumeQuickHiddenAt()
  let draft = loadDraft()
  if (hiddenAt > 0 && Date.now() - hiddenAt >= CHEAT_IDLE_CLEAR_MS && CHEAT_PREFIX_RE.test(draft)) {
    draft = ''
    clearDraft()
  }
  if (input.value !== draft) input.value = draft
  // v69：附件草稿同样原样回填 —— 图片缩略图、PDF 胶囊与体积提示一并还原，
  // 随后 syncHeight() 会把窗口撑到恰好装下它们（含多排换行的情况）
  attachments = loadAttachDraft()
  renderAttachments()
  busy = false
  copying = false
  items = []
  activeIndex = 0
  searchSeq++
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  results.hidden = true
  results.innerHTML = ''
  setCheat(false)
  card.classList.remove('saved', 'error', 'save-success')
  hint.innerHTML = HINT_DEFAULT
  if (hintTimer) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  // 草稿以 ? 开头 → 说明上次停在速查模式，按同一规则恢复（onInput 会重新检索）
  onInput()
  // ⚠️ v69 关键修正：先把 lastHeight 归零，强制本次呼出必定上报一次高度。
  //    为什么必须这么做：主进程 showQuickRecord() 会把窗口高度先收回 QUICK_BASE_HEIGHT(84)
  //    再 show，而渲染层的 lastHeight 还停在上次的值（例如带附件时的 150）。
  //    syncHeight() 里那句 `if (winH !== lastHeight)` 于是判定「没变」而跳过上报 ——
  //    结果就是**带着附件草稿呼出时窗口仍是极简单条高度，附件预览被底边裁掉**。
  //    归零后每次呼出都精确对齐内容高度，代价只是多一次 quick:resize IPC。
  lastHeight = 0
  lastWidth = 0   // v76.50：宽度同样归零 —— 预览分栏收起后必须强制上报一次，窗口才回得去
  syncHeight()
  // 窗口刚 show 出来时聚焦偶发被系统抢走，补一帧再聚焦；两次都把光标放到末尾
  input.focus()
  setCaretToEnd()
  requestAnimationFrame(() => {
    input.focus()
    setCaretToEnd()
  })
}

/** 把光标移到文本末尾（草稿回填后接着往下敲） */
function setCaretToEnd() {
  const end = input.value.length
  try {
    input.setSelectionRange(end, end)
  } catch {
    /* 极端情况下（元素未聚焦）忽略 */
  }
}

/** 短暂提示后回到默认（默认是空，即无常驻徽标） */
function flash(html, kind) {
  hint.innerHTML = html
  card.classList.toggle('saved', kind === 'ok')
  card.classList.toggle('error', kind === 'err')
  if (hintTimer) clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    hint.innerHTML = HINT_DEFAULT
    card.classList.remove('saved', 'error')
    hintTimer = null
  }, 1600)
}

// ---------------------------------------------------------------------------
// v69 附件预览栏：渲染 / 添加 / 移除
// ---------------------------------------------------------------------------

/**
 * 重建附件预览栏。整块无附件时直接 `hidden`，卡片按内容自然回缩成极简单条。
 * 注意：每次都是**全量重建**而不是增量插删 —— 附件数量上限只有 10，重建成本可忽略，
 * 换来的是「DOM 与 attachments 数组永远一一对应」，不会出现删了 A 却把 B 的闭包
 * 下标带偏这类隐蔽 bug。
 */
function renderAttachments() {
  attachBox.innerHTML = ''
  if (attachments.length === 0) {
    attachBox.hidden = true
    return
  }
  attachBox.hidden = false
  attachments.forEach((att, i) => {
    const wrap = document.createElement('div')
    wrap.className = 'qw-att'

    if (att.kind === 'image') {
      // 微缩图：纯展示。悬浮窗是「秒记」入口，点图放大留给主界面记录卡片去承担，
      // 这里刻意不挂点击 —— 免得在 640px 的浮窗上再叠一层预览窗口打断心流。
      const img = document.createElement('img')
      img.className = 'qw-att-img' + (/\.svg$/i.test(att.filename) ? ' is-svg-img' : '')
      img.alt = t('quick.pendingImgAlt')
      img.src = `appimg:///${att.filename}`
      img.addEventListener('mousedown', (e) => e.stopPropagation())
      wrap.appendChild(img)
    } else {
      // 文件胶囊：[📄 文件名.pdf · 大小]
      const pill = document.createElement('div')
      pill.className = 'qw-att-file'
      const ico = document.createElement('span')
      ico.className = 'qw-att-ico'
      ico.textContent = '📄'
      const fullName = att.originalName || att.filename || ''
      const name = document.createElement('span')
      name.className = 'qw-att-name'
      name.textContent = middleEllipsisFileName(fullName, 28)
      name.setAttribute('aria-label', fullName)
      const size = document.createElement('span')
      size.className = 'qw-att-size'
      size.textContent = formatSize(att.size)
      pill.append(ico, name, size)
      wrap.appendChild(pill)
    }

    // 半透明 ✕：移除该附件（同时删掉已落盘的临时文件）
    const del = document.createElement('button')
    del.className = 'qw-att-del'
    del.type = 'button'
    del.textContent = '✕'
    del.setAttribute('aria-label', t('quick.removeAttachTitle'))
    // mousedown 先掐断：否则 document 上那个「点空白 → 聚焦输入框」的兜底会把焦点抢走
    del.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    del.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      removeAttachment(i)
    })
    wrap.appendChild(del)
    attachBox.appendChild(wrap)
  })
}

/** v1.0：把 UTF-8 SVG 文本编码为 data:image/svg+xml;base64 */
function svgTextToDataUrl(svgText) {
  const bytes = new TextEncoder().encode(String(svgText || ''))
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return 'data:image/svg+xml;base64,' + btoa(bin)
}

/** v1.0：把 .svg 文件读取为标准 data:image/svg+xml;base64（兼容 Windows 空 MIME / text/xml） */
async function readImageFileAsDataUrl(file) {
  const isSvg = (file && String(file.type || '').toLowerCase() === 'image/svg+xml') || extOf(file && file.name) === 'svg'
  if (isSvg) {
    const text = await file.text()
    if (/<svg[\s>]/i.test(text)) return svgTextToDataUrl(text)
  }
  return await fileToDataUrl(file)
}

/** v1.0：同步快照剪贴板 SVG 候选（避免 await 后 DataTransfer 清空，且不误拦普通含 svg 字样的纯文本） */
function snapshotClipboardSvgCandidate(dt) {
  if (!dt || typeof dt.getData !== 'function') return null
  const html = String(dt.getData('text/html') || '')
  const plain = String(dt.getData('text/plain') || '').trim()
  const dataMatch = html.match(/src=["'](data:image\/svg\+xml[^"']+)["']/i)
  if (dataMatch && dataMatch[1]) return { kind: 'dataUrl', value: dataMatch[1] }
  const inlineHtmlSvg = html.match(/<svg\b[\s\S]*?<\/svg>/i)
  if (inlineHtmlSvg && inlineHtmlSvg[0]) return { kind: 'svgText', value: inlineHtmlSvg[0] }
  const urlMatch = html.match(/<img\b[^>]*\bsrc=["'](https:\/\/[^"']+)["']/i)
  if (urlMatch && urlMatch[1] && /\.svg(?:[?#]|$)/i.test(urlMatch[1])) {
    return { kind: 'url', value: urlMatch[1] }
  }
  if (/^(?:<\?xml[\s\S]*?)?<svg\b[\s\S]*<\/svg>$/i.test(plain)) {
    return { kind: 'svgText', value: plain }
  }
  return null
}

/** v1.0：解析剪贴板 SVG 候选为 data:image/svg+xml;base64 */
async function resolveClipboardSvgCandidate(cand) {
  if (!cand) return ''
  if (cand.kind === 'dataUrl') return cand.value
  if (cand.kind === 'svgText') return svgTextToDataUrl(cand.value)
  if (cand.kind === 'url' && window.api && typeof window.api.fetchSvgUrl === 'function') {
    try {
      const res = await window.api.fetchSvgUrl(cand.value)
      if (res && res.ok && res.data && res.data.dataUrl) return res.data.dataUrl
    } catch {}
  }
  return ''
}

/** 直接把 dataUrl 作为图片附件加入队列（供 SVG 剪贴板提取使用） */
async function addImageDataUrlToQueue(dataUrl, size = 0) {
  if (attachments.length + pendingUploads.size >= MAX_ATTACHMENTS) {
    flash(t('quick.maxAttachments', { n: MAX_ATTACHMENTS }), 'err')
    return
  }
  const gen = sessionGen
  const task = (async () => {
    try {
      const safeUrl = await downscaleImageDataUrl(dataUrl)
      const { filename } = await invoke('saveImage', safeUrl)
      if (gen !== sessionGen) {
        invoke('deleteImage', filename).catch(() => {})
        return
      }
      attachments.push({ kind: 'image', filename, size: Number(size) || 0 })
      renderAttachments()
      saveAttachDraft()
      syncHeight()
      input.focus()
    } catch (err) {
      if (gen === sessionGen) flash(t('quick.attachAddFailed', { msg: err.message }), 'err')
    }
  })()
  pendingUploads.add(task)
  try {
    await task
  } finally {
    pendingUploads.delete(task)
  }
}

/** 把一个 File 加入队列（图片 → image:save；PDF → file:ingest 落盘并解析正文） */
async function addFileToQueue(file) {
  const kind = classifyFile(file)
  if (kind === null) {
    const ext = extOf(file.name)
    flash(ext ? t('quick.unsupportedExt', { ext }) : t('quick.unsupportedFileGeneral'), 'err')
    return
  }
  if (attachments.length + pendingUploads.size >= MAX_ATTACHMENTS) {
    flash(t('quick.maxAttachments', { n: MAX_ATTACHMENTS }), 'err')
    return
  }
  const gen = sessionGen
  const task = (async () => {
    try {
      if (kind === 'image') {
        const rawUrl = await readImageFileAsDataUrl(file)
        // v73：按最长边收敛后再落盘（够小原样返回，SVG 原样透传，异常静默回退原图）
        const dataUrl = await downscaleImageDataUrl(rawUrl)
        const { filename } = await invoke('saveImage', dataUrl)
        if (gen !== sessionGen) {
          invoke('deleteImage', filename).catch(() => {})
          return
        }
        attachments.push({ kind: 'image', filename, size: Number(file.size) || 0 })
      } else {
        const buf = await file.arrayBuffer()
        const res = await invoke('ingestFile', {
          name: file.name || 'untitled.pdf',
          ext: extOf(file.name) || 'pdf',
          base64: arrayBufferToBase64(buf)
        })
        if (gen !== sessionGen) {
          invoke('deleteFile', res.filename).catch(() => {})
          return
        }
        attachments.push({
          kind: 'file',
          filename: res.filename,
          originalName: res.originalName || file.name || res.filename,
          ext: res.ext || extOf(file.name),
          size: Number(file.size) || 0,
          text: res.text || ''
        })
      }
      renderAttachments()
      saveAttachDraft()
      syncHeight()
      input.focus()
    } catch (err) {
      if (gen === sessionGen) flash(t('quick.attachAddFailed', { msg: err.message }), 'err')
    }
  })()
  pendingUploads.add(task)
  try {
    await task
  } finally {
    pendingUploads.delete(task)
  }
}

/** 从队列移除第 i 项，并删掉它的临时文件（删不掉也无妨：启动 GC 会收走孤儿文件） */
async function removeAttachment(i) {
  const att = attachments[i]
  if (!att) return
  attachments.splice(i, 1)
  renderAttachments()
  saveAttachDraft()
  syncHeight()
  try {
    if (att.kind === 'image') await invoke('deleteImage', att.filename)
    else await invoke('deleteFile', att.filename)
  } catch {
    /* 已落盘文件删除失败：留作孤儿，启动时统一清理，不影响用户操作 */
  }
}

/**
 * v69 剪贴板粘贴：截图（微信 / QQ / Snipaste / Win+Shift+S）直接进队列。
 * 关键设计：**只有剪贴板里真的存在合规文件时才 preventDefault**。
 * 纯文本必须放行给 textarea 的原生粘贴 —— 若一律拦下，用户复制一段命令再 Ctrl+V
 * 就会毫无反应（这是最容易踩的回归）。
 * 文件来源取两处：items（截图 / 复制的图片数据）优先，空则回退 files（资源管理器里复制的文件）。
 */
async function onPaste(e) {
  const dt = e.clipboardData
  if (!dt) return
  const files = []
  for (const item of dt.items || []) {
    if (item.kind !== 'file') continue
    const f = item.getAsFile()
    if (f) files.push(f)
  }
  if (files.length === 0) for (const f of dt.files || []) files.push(f)
  const hasNativeSvgFile = files.some((f) => String(f.type || '').toLowerCase() === 'image/svg+xml' || extOf(f.name) === 'svg')
  const accepted = files.filter((f) => classifyFile(f) !== null)
  const svgCand = !hasNativeSvgFile ? snapshotClipboardSvgCandidate(dt) : null
  if (accepted.length === 0 && !svgCand) return // 纯文本 / 不支持的格式：走原生粘贴，不干预
  e.preventDefault()
  if (svgCand) {
    const svgDataUrl = await resolveClipboardSvgCandidate(svgCand)
    if (svgDataUrl) {
      await addImageDataUrlToQueue(svgDataUrl, svgDataUrl.length)
      return
    }
  }
  for (const f of accepted) await addFileToQueue(f)
}

// ---------------------------------------------------------------------------
// 速查小抄：渲染结果列表 / 高亮切换 / 复制
// ---------------------------------------------------------------------------
function getKindLabel(kind) {
  if (kind === 'pitfall') return t('quick.kindPitfall')
  if (kind === 'point') return t('quick.kindPoint')
  return t('quick.kindRecord')
}

/** '2026-09-11' → '09-11'（列表里只要紧凑日期） */
function shortDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ''))
  return m ? `${m[2]}-${m[3]}` : String(d || '')
}

/** v76.40：本次检索由主进程给出的分词（用于结果高亮，保证「高亮到的就是搜到的」） */
let cheatTokens = []

/**
 * v76.40：命中分词高亮 —— 分词来自主进程响应，与检索侧同口径。
 * 先做 HTML 转义再按分词逐个套 <mark>（分词与文本两侧都转义，口径与主界面一致）。
 * v76.41 ⚠️ 送进 RegExp 的分词必须转义（搜 c++ / arr[0] / *.sh / $PATH 不转义会抛 SyntaxError）+ try 兜底。
 */
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const esc = (v) =>
  String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** 关键词高亮（入参已转义，单次合并正则包裹 <mark>，避免多词命中破坏已插入标签） */
function highlightHtml(escaped, tokens) {
  const list = Array.isArray(tokens) ? tokens.filter(Boolean) : []
  if (!list.length) return escaped
  const escapedTokens = [...new Set(list.map((tk) => esc(tk).toLowerCase()).filter(Boolean))]
  const tokenSet = new Set(escapedTokens)
  const sorted = [...new Set(list.map((tk) => escapeRegExp(esc(tk))).filter(Boolean))].sort((a, b) => b.length - a.length)
  if (!sorted.length) return escaped
  try {
    const re = new RegExp(`(&(?:amp|lt|gt|quot);)|(?:${sorted.join('|')})`, 'gi')
    return escaped.replace(re, (m, ent) => {
      if (ent && !tokenSet.has(ent.toLowerCase())) return ent
      return '<mark>' + m + '</mark>'
    })
  } catch {
    /* 极端输入不拖垮整块渲染 */
    return escaped
  }
}

/**
 * v76.84：列表项 / 预览正文的行内富文本。
 *   `反引号` → <code class="inline-code">…</code>（隐藏反引号本身），其余照旧转义 + 关键词高亮。
 *
 * ⛔ 顺序：**先按反引号切段 → 每段各自转义 → 再包 <code>**。
 *    若先拼 <code> 再整体转义，标签自己会被转成 &lt;code&gt; 显示出来；
 *    若先整体转义再切反引号，内容里的 &lt; 已经安全，切段也不受影响 —— 两条路都行，
 *    但"切段 → 转义 → 包裹"最不容易踩坑，且能让 <mark> 只作用在纯文本段内。
 */
function markTokens(raw) {
  const s = String(raw == null ? '' : raw)
  const tokens = cheatTokens
  const rich = (part) => (tokens.length ? highlightHtml(esc(part), tokens) : esc(part))
  return s
    .split(/(`[^`\n]+`)/g)
    .map((part) => {
      if (!part) return ''
      // 未闭合的反引号（奇数个）不会被这个正则切出来，天然按普通文本处理
      const isCode = part.length > 2 && part[0] === '`' && part[part.length - 1] === '`'
      // v76.84 契约锚点：'<code class="inline-code">'
      return isCode ? '<code class="inline-code" data-md-raw="' + esc(part) + '">' + rich(part.slice(1, -1)) + '</code>' : rich(part)
    })
    .join('')
}

function renderResults(list, note, noteKey, noteVars) {
  lastResultNoteKey = noteKey || null
  lastResultNoteVars = noteVars || null
  results.innerHTML = ''
  items = list || []
  activeIndex = 0
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'qw-empty'
    empty.textContent = note || t('quick.emptyNoMatch')
    results.appendChild(empty)
    // v76.85：列表空了就必须收预览（否则右侧还挂着上一条的正文，成了幽灵面板）
    hidePreview()
    results.hidden = false
    syncHeight()
    return
  }
  // v76.85：**不再在这里无条件 hidePreview()**。
  //   ⛔ 旧版每次重绘都先收预览 → 窗口 987→640，紧接着首项判定又 640→987，
  //      每敲一个字抖动两轮（宽度来回 347px，肉眼可见的"抽搐"）。
  //   现在由末尾的 updatePreview(items[0], …) 统一决定：需要就原地换内容（宽度不变），
  //   不需要才收（一次 640，不来回）。
  items.forEach((it, i) => {
    const row = document.createElement('div')
    row.className = 'qw-item' + (i === 0 ? ' on' : '')
    if (it.top) row.classList.add('top-frec')
    row.dataset.index = String(i)
    const badge = document.createElement('span')
    badge.className = `qw-badge qw-badge-${it.kind}`
    // v76.47：全局频次置顶项用「常选」徽标区分；v1.0：纯文件记录用「文件」徽标区分
    badge.textContent = it.top
      ? t('quick.kindTop')
      : it.isPureFile
        ? t('quick.kindFile')
        : getKindLabel(it.kind)
    // v76.86：有图片附件的记录 → 徽标升为 Apple 微透蓝，并成为**独立的看图入口**。
    //   ⛔ 开口子只开在徽标上：整行点击仍然是"复制这条记录"，看图不能把复制抢走。
    if (it.hasImage || Number(it.imageCount) > 0) {
      badge.classList.add('has-image')
      badge.setAttribute('aria-label', t('quick.badgeImageTitle'))
      // 行级监听的是 mousedown（复制）→ 徽标必须在 mousedown 阶段就拦住，
      // 只 stopPropagation 在 click 上没用（那时复制已经发生了）。
      badge.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      badge.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        openQuickLook(it)
      })
    }
    const text = document.createElement('span')
    text.className = 'qw-text'
    const rowDisplayText = it.isPureImage
      ? t('quick.pureImagePlaceholder')
      : it.isPureFile
        ? `📎 ${it.text || ''}`
        : (it.text || '')
    text.innerHTML = markTokens(rowDisplayText) // v76.40：命中分词高亮（已转义，无注入风险）
    const meta = document.createElement('span')
    meta.className = 'qw-meta'
    const catDisp = it.category ? tQuickCat(it.category) : ''
    const tagDisp = it.tag ? tQuickTag(it.tag) : ''
    const metaDisp = catDisp && tagDisp && catDisp !== tagDisp
      ? `${catDisp}·${tagDisp}`
      : (tagDisp || catDisp)
    const fileFlag = !it.isPureFile && it.hasFile ? '📎' : ''
    meta.textContent = [fileFlag, metaDisp, shortDate(it.date)].filter(Boolean).join(' · ')
    row.append(badge, text, meta)
    // 鼠标：悬停即高亮；左键复制（与 ↑↓ + Enter 等价）；右键跳到主窗口该记录所属日期
    // v76.49：悬停即联动右侧分栏预览（长文本才展开，单行自动收起）
    // v76.85：setActive 内部已按「这一行是否视觉溢出」决定预览，外面不再重复调一次
    //   （旧版一次悬停触发两次 syncHeight → 两次强制重排，滑过列表时明显发涩）
    row.addEventListener('mouseenter', () => setActive(i))
    row.addEventListener('mousedown', (e) => {
      if (e.button === 2) return // 右键交给 contextmenu 处理，别顺手复制
      e.preventDefault()
      e.stopPropagation()
      setActive(i)
      copyItem(items[i])
    })
    // v76.29：右键 = 「去主程序看这条」—— 关悬浮窗 + 唤出主窗口 + 定位到该条日期
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      setActive(i)
      gotoRecordDate(items[i])
    })
    results.appendChild(row)
  })
  results.hidden = false
  // v76.85：首项已经带 .on，必须**立即**用同一套规则决定预览显隐 ——
  //   旧版列表刚出来时"第一行高亮、右侧空着"，要等鼠标动一下才补上。
  //   ⚠️ 必须在 results.hidden = false 之后：隐藏状态下 clientWidth 恒为 0，
  //      视觉溢出判定会失效（scrollWidth > 0+1 恒真）。
  const firstRow = results.querySelector('.qw-item')
  updatePreview(items[0], firstRow ? firstRow.querySelector('.qw-text') : null)
  syncHeight()
}

/**
 * v76.86：调起**独立顶层 Quick Look 窗口**看这条记录的图片。
 *
 * ⛔ 绝不复用主界面的灯箱（window.__lbViewer）：那会把主程序大窗口一起带到前台，
 *    而用户此刻只想要"看一眼截图，然后接着打字"。
 *    这里的链路是：打卡窗 hide → 顶层透明灯箱 show → 关闭后打卡窗原样回来。
 */
async function openQuickLook(it) {
  const images = (it && Array.isArray(it.images) ? it.images : []).filter(Boolean)
  if (!images.length) return
  hidingForQuickLook = true
  try {
    await invoke('openQuickImages', images, 0)
  } catch (err) {
    hidingForQuickLook = false
    flash(t('quick.openImageFailed', { msg: err.message }), 'err')
  }
}

// ---------------------------------------------------------------------------
// v76.49 Apple 右侧分栏预览：悬停/方向键落到「多行或长文本」记录时，
//   在卡片右侧并排滑出独立磨砂预览面板展示完整正文；单行短记录自动收起。
//   ⛔ 彻底替代 v76.48 的「悬停 2s 气泡」——桌面端让人悬停等 2 秒完全不可用。
//   展开/收起直接改 hidden，无过渡动画：窗口尺寸靠 syncHeight 同步，
//   过渡会让量到的尺寸是动画中途值（v65 踩过）。条目高度恒定 30px 不受影响。
// ---------------------------------------------------------------------------
const preview = document.getElementById('qw-preview')
let previewId = null

/**
 * v76.85：**按需弹出** —— 彻底废除 `t.length > 60` 这个阈值。
 *
 * 旧阈值的致命错位：`.qw-text` 是 `text-overflow: ellipsis` 的单行省略，
 * 中文约 35 字、英文约 65 字符就会被打上 `…`，而阈值卡在 60 ——
 * 于是 36~60 字的「常选」记录**视觉上明明已经截断，逻辑上却不弹预览**。
 *
 * 现在三条并列，任一成立即弹：
 *   ① 有换行，或 full 比 text 长（数据层 160 字截断留下的残文）
 *   ② **真实视觉溢出**：textEl.scrollWidth > clientWidth（这一条才是"该不该弹"的真相，
 *     与字体、缩放、标签宽度全部自动对齐，不再靠字符数猜）
 *   ⛔ v76.86 起**不再**把"有图片"当作触发条件（图片走徽标 → Quick Look）。
 *
 * @param {object} it      结果项
 * @param {HTMLElement|null} textEl 该行的 .qw-text（拿不到就只靠 A/B 判）
 * @returns {boolean}
 */
function needsPreview(it, textEl) {
  if (!it) return false
  // ⛔ v76.86：**删除**「有图片就强制弹预览」。
  //   图片现在有独立入口（左侧徽标 → 顶层 Quick Look），右侧 340px 预览窗
  //   只服务"文字/脚本读不完"这一件事。短句即使带图也保持单窗口（窗口宽 640）。
  const full = String(it.full || it.text || '')
  const short = String(it.text || '')
  if (it.isPureFile || it.isPureImage) return false
  if (full.indexOf('\n') >= 0) return true
  if (it.full && String(it.full).length > short.length) return true
  // +1 容差：亚像素布局下 scrollWidth/clientWidth 会差 0.5~1px，不加会误弹
  if (textEl && textEl.scrollWidth > textEl.clientWidth + 1) return true
  return false
}

function hidePreview() {
  previewId = null
  if (!preview || preview.hidden) return
  preview.hidden = true
  preview.replaceChildren()
  // v76.84：两块独立圆角面板，收起预览不需要摘任何"合并标记"（v76.83 的 has-preview 已废弃）
  syncHeight()
}

const QW_HAS_CJK_RE = /[\u4e00-\u9fff]/
const QW_FENCE_RE = /^\s*(?:```|~~~)/
const QW_END_PUNCT_RE = /[。！？；：.!?;:…—–]$/
const QW_INDENT_CMD_RE = /^(?:\t| {2,})/
const QW_STRUCT_LINE_RE =
  /^(?:#{1,6}\s|>|\||`[^`]+`\s*$|(?:[-*+•·]|\d+[.)、]|[（(]\d+[）)]|[a-zA-Z][.)]|[一二三四五六七八九十]+[、.])\s*)/

function isQwProtectedLine(rawLine) {
  if (QW_INDENT_CMD_RE.test(rawLine)) return true
  const trimmed = rawLine.trim()
  if (!trimmed) return true
  return QW_STRUCT_LINE_RE.test(trimmed)
}

/** 与 src/shared/textCleanup.js 同源（quick.js 独立单包不引入共享 chunk，保证 3 HTML === 3 JS） */
function mergeBrokenLines(input) {
  const raw = String(input == null ? '' : input)
  if (!raw || (raw.indexOf('\n') < 0 && raw.indexOf('\r') < 0)) {
    return { text: raw, mergedCount: 0 }
  }
  const lines = raw.split(/\r?\n/)
  const out = []
  let inFence = false
  let prevRaw = null
  let prevWasFenced = false
  let mergedCount = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (QW_FENCE_RE.test(line)) {
      out.push(line)
      inFence = !inFence
      prevRaw = line
      prevWasFenced = true
      continue
    }
    if (inFence) {
      out.push(line)
      prevRaw = line
      prevWasFenced = true
      continue
    }
    if (
      out.length > 0 &&
      !prevWasFenced &&
      prevRaw !== null &&
      line.trim().length > 0 &&
      out[out.length - 1].trim().length > 0
    ) {
      const prevCombined = out[out.length - 1]
      const prevTrim = prevCombined.trim()
      const nextTrim = line.trim()
      if (
        QW_HAS_CJK_RE.test(prevTrim) &&
        QW_HAS_CJK_RE.test(nextTrim) &&
        prevTrim.length >= 18 &&
        !QW_END_PUNCT_RE.test(prevTrim) &&
        !isQwProtectedLine(prevRaw) &&
        !isQwProtectedLine(line)
      ) {
        const left = prevCombined.trimEnd()
        const right = line.trimStart()
        const sep = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? ' ' : ''
        out[out.length - 1] = left + sep + right
        mergedCount++
        prevRaw = out[out.length - 1]
        prevWasFenced = false
        continue
      }
    }
    out.push(line)
    prevRaw = line
    prevWasFenced = false
  }
  if (mergedCount === 0) return { text: raw, mergedCount: 0 }
  return { text: out.join('\n'), mergedCount }
}

function updatePreview(it, textEl) {
  if (!preview) return
  if (!it || !needsPreview(it, textEl)) { hidePreview(); return }
  const full = String(it.full || it.text || '')
  if (previewId !== it.id) {
    previewId = it.id
    // v76.86 + v1.1.1 结构：预览窗纯文字，渲染层温和合并碎换行（不改动原记录）
    preview.replaceChildren()
    const body = document.createElement('div')
    body.className = 'qw-preview-body'
    const text = document.createElement('div')
    text.className = 'qw-preview-text'
    // markTokens 内部先转义再包 <code>/<mark>，用户输入已实体化 → 无注入面
    const previewDisplay = mergeBrokenLines(full).text
    text.innerHTML = markTokens(previewDisplay)
    body.appendChild(text)
    preview.appendChild(body)
  }
  if (preview.hidden) {
    preview.hidden = false
    // 展开后窗口加宽（640 → 1067），量高/量宽都交给 syncHeight
    syncHeight()
  }
}

/** 高亮第 i 项（只改 class，不重建 DOM，避免抖动）
 *  v65：高亮项会就地展开成多行（见 quick.css 的 .qw-item.on），卡片因此变高，
 *  必须在切完 class 后立刻同步重算窗口高度，否则展开出来的下半截会被窗口底边裁掉。
 *  顺序刻意是「切 class → 量高 → 滚视图」：量高先做，滚动位置才是基于最终布局算的。 */
function setActive(i) {
  activeIndex = i
  const rows = results.querySelectorAll('.qw-item')
  rows.forEach((el, idx) => el.classList.toggle('on', idx === i))
  const cur = rows[i]
  // v76.85：把这一行的 .qw-text 交给判定 —— 「是否视觉溢出」只能在真实 DOM 上量
  const textEl = cur ? cur.querySelector('.qw-text') : null
  updatePreview(items[i], textEl)
  syncHeight()
  // block:'nearest' = 已经在视野内就一动不动，只有被裁到才滚最小距离 ——
  // 连续按 ↑↓ 时列表不会整屏抽搐，只做"刚好够看"的微调
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' })
}

/**
 * v76.29 无痕即时复位（关键防呆）。
 *
 * 左键复制 / 右键跳转都会在**触发的那一刻**调用它：
 *   ① 输入框清空  ② 结果列表清空并收起  ③ 草稿也清掉
 * —— ③ 是关键：只清 DOM 不清草稿的话，下次呼出时 reset() 会把旧草稿原样搬回输入框，
 *    于是"复位"只是障眼法。
 *
 * ⚠️ 刻意**不动附件栏**：那是用户主动拖入/粘贴的内容，属于"还没提交的工作"，
 *    清空它等于丢用户的东西，与「无痕」两回事。
 */
function clearTraces() {
  searchSeq++
  hidePreview()   // v76.49：复位时收起右侧预览分栏
  previewId = null
  input.value = ''
  items = []
  cheatTokens = []
  activeIndex = 0
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  results.hidden = true
  results.innerHTML = ''
  setCheat(false)
  try {
    localStorage.removeItem(DRAFT_KEY)
  } catch { /* 隐私模式 / 配额异常：DOM 已清，不影响使用 */ }
  syncHeight()
}

/**
 * v76.29：右键结果项 → 去主程序看这条。
 * 三步（收起悬浮窗 / 唤出并激活主窗口 / 定位到该日期）都由主进程 quick:gotoDate 完成，
 * 这里只负责发起 + 事后无痕复位。日期非法时静默返回，不打断用户。
 */
async function gotoRecordDate(it) {
  if (!it || !it.date) return
  reportPick(it) // v76.47：右键「去主程序看这条」同样算一次选中
  const d = String(it.date)
  try {
    await invoke('gotoQuickDate', d, it.id) // v76.39：带上记录 id，主界面跳过去后精准定位
  } catch (err) {
    flash(t('quick.gotoDateFailed', { msg: err.message }), 'err')
    return
  }
  clearTraces()
}

/** v76.47 选中上报：把这次选择计入频次表（query 归一口径与主进程一致：trim+小写；'' = 未输入）。
 *  ⛔ 必须在 clearTraces() 之前取关键词 —— 清空后 cheatKeyword() 返回 null，就永远记成全局了。 */
function reportPick(it) {
  if (!it || it.id == null) return
  const kw = cheatKeyword()
  if (kw === null) return // 非速查/榜单态（列表本就不会出现），防御
  Promise.resolve(window.api.frecencyPick(kw, it.id)).catch(() => {})
}

/** 复制选中项到系统剪贴板（走主进程），随后 100ms 内隐退不打断当前操作 */
async function copyItem(it) {
  if (copying || !it) return
  copying = true
  const gen = sessionGen
  reportPick(it)
  // v76.29：无痕复位——**触发的那一刻就清**，不等 90ms 后的隐退动画。
  // 否则用户手快的话，窗口隐退前的那一帧还能看见上次的关键词与结果列表。
  clearTraces()
  try {
    // v76.85：复制全文；v1.0：纯文件兜底复制原始文件名，纯图片兜底复制占位描述（零空复制）
    const copyPayload = it.full
      ? it.full
      : it.isPureFile
        ? (it.text || ((it.files && it.files[0] && (it.files[0].originalName || it.files[0].filename)) || ''))
        : it.isPureImage
          ? t('quick.pureImagePlaceholder')
          : (it.text || '')
    await invoke('copyToClipboard', copyPayload)
    if (gen !== sessionGen) {
      copying = false
      return
    }
    flash(it.isPureFile ? t('quick.copiedFileNameMsg') : t('quick.copiedMsg'), 'ok')
    // 极短延迟让"已复制"闪一帧，再隐退（要求：100ms 内隐藏）
    if (copyHideTimer) clearTimeout(copyHideTimer)
    copyHideTimer = setTimeout(() => {
      copyHideTimer = null
      if (gen === sessionGen) window.api.hideQuick()
      copying = false
    }, 90)
  } catch (err) {
    if (gen === sessionGen) flash(t('quick.copyFailed', { msg: err.message }), 'err')
    copying = false
  }
}

/** 输入变化 → 分支：速查模式则去抖检索，普通模式则收起结果 */
function onInput() {
  saveDraft() // v64：任何一次输入都先落草稿，保证切窗口/隐退都不丢字
  searchSeq++
  const kw = cheatKeyword()
  if (kw === null) {
    hidePreview()   // v76.50：退出速查态 = 主列表消失 → 右侧分栏必须同步收起，绝不悬空
    previewId = null
    setCheat(false)
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
    items = []
    cheatTokens = []
    results.hidden = true
    results.innerHTML = ''
    syncHeight()
    return
  }
  setCheat(true)
  const directFilter = cheatDirectFilter()
  if (directFilter !== null) {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(runDirectSearch, 50)
    return
  }
  if (!kw) {
    // v76.47 模式①（呼出打卡列表、搜索框尚为空）：全局频次加权榜单 ——
    // 严格只返回历史被选频次最高的前 3 条（绝不添加多余分类胶囊栏）
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(runBoard, 50)
    return
  }
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(runSearch, 50)
}

/** v1.0：双键直达指定分类（、. / 、。 / /. / ?.），按时间从新到旧，支持类内二次过滤 */
async function runDirectSearch() {
  const filterKw = cheatDirectFilter()
  if (filterKw === null) return
  const seq = ++searchSeq
  try {
    const data = await invoke('quickDirectSearch', filterKw, 50)
    if (seq !== searchSeq || cheatDirectFilter() === null) return
    cheatTokens = (data && data.tokens) || []
    const target = data && data.target
    if (!target) {
      renderResults([], t('quick.emptyDirectNoTarget'), 'quick.emptyDirectNoTarget')
      return
    }
    const dispName = target.kind === 'tag' ? tQuickTag(target.name) : tQuickCat(target.name)
    renderResults(
      (data && data.items) || [],
      t('quick.emptyDirectNoMatch', { name: dispName }),
      'quick.emptyDirectNoMatch',
      { name: dispName }
    )
  } catch (err) {
    if (seq !== searchSeq || cheatDirectFilter() === null) return
    renderResults([], t('quick.emptySearchFailed', { msg: err.message }), 'quick.emptySearchFailed', { msg: err.message })
  }
}

/** v76.47 模式①：拉全局频次榜单（丢弃过期响应，口径与 runSearch 一致） */
async function runBoard() {
  const seq = ++searchSeq
  try {
    // v76.48：严格前 3（由主进程只返回被选过的记录，前端不再补数）
    const data = await invoke('frecencyBoard', 3)
    if (seq !== searchSeq || cheatKeyword() !== '') return // 只在「? + 空关键词」态展示
    cheatTokens = []
    renderResults((data && data.items) || [], t('quick.emptyRecent'), 'quick.emptyRecent')
  } catch (err) {
    if (seq !== searchSeq || cheatKeyword() === null) return
    renderResults([], t('quick.emptyBoardFailed', { msg: err.message }), 'quick.emptyBoardFailed', { msg: err.message })
  }
}

/** 执行检索：丢弃过期响应（searchSeq），保证列表与输入框内容一致 */
async function runSearch() {
  const kw = cheatKeyword()
  if (!kw) return
  const seq = ++searchSeq
  try {
    // v76.74：5 → 30。可视区仍固定 5 行，其余靠滚轮/方向键往下看
    const data = await invoke('searchCheatSheet', kw, 30)
    if (seq !== searchSeq || cheatKeyword() === null) return
    // v76.40：分词由主进程给出（渲染层不再内置分词器，否则产物会被拆成多 chunk）
    cheatTokens = (data && data.tokens) || []
    renderResults((data && data.items) || [])
  } catch (err) {
    if (seq !== searchSeq || cheatKeyword() === null) return
    renderResults([], t('quick.emptySearchFailed', { msg: err.message }), 'quick.emptySearchFailed', { msg: err.message })
  }
}

// ---------------------------------------------------------------------------
// 提交：写库 → 成功先亮 170ms 微反馈、再「清空 + 隐退」；失败留原地显示原因
//       （失败时内容与草稿都保留，且不亮绿灯）
// ---------------------------------------------------------------------------
async function submit() {
  // v1.0 (B2)：入口即抢占 busy 互斥锁并用 try/finally 兜底，彻底阻断挂起上传期间连按 Enter 双发
  if (busy) return
  busy = true
  try {
    if (pendingUploads.size > 0) await Promise.allSettled([...pendingUploads])
    const text = input.value.trim()
    // v69：文字与附件都为空的纯 Enter 才隐退（只拖了附件不写字同样应该能存）
    if (!text && attachments.length === 0) {
      // 空输入：直接隐退。此时草稿本就是空串，无需额外清理
      window.api.hideQuick()
      return
    }
    const gen = sessionGen
    const images = attachments.filter((a) => a.kind === 'image').map((a) => a.filename)
    const files = attachments
      .filter((a) => a.kind === 'file')
      .map((a) => ({ filename: a.filename, originalName: a.originalName, ext: a.ext, text: a.text || '' }))
    const submittedIds = attachments.map((a) => a.filename)
    const res = await invoke('saveQuickRecord', text, images, files)

    // v1.0 (B2)：入库成功即刻原子清理持久化草稿与已提交附件队列，彻底杜绝 170ms 反馈期重唤导致重复入库
    const submitted = new Set(submittedIds)
    attachments = attachments.filter((a) => !submitted.has(a.filename))
    if (attachments.length === 0) clearAttachDraft()
    else saveAttachDraft()
    const textUnchangedNow = input.value.trim() === text
    if (textUnchangedNow) clearDraft()

    if (gen !== sessionGen) {
      // 170ms 内被用户再次呼出：绝不自动隐退抢走窗口，但确保已入库内容已清空且无残留绿框
      renderAttachments()
      if (input.value.trim() === text) input.value = ''
      syncHeight()
      hint.innerHTML = HINT_DEFAULT
      card.classList.remove('save-success')
      return
    }

    // ---- v65 保存成功微反馈 + v1.0 本地自动归类反馈 ----------------------
    const clsLabel = res && res.manualCategory
      ? (res.manualTag ? `${tQuickCat(res.manualCategory)}·${tQuickTag(res.manualTag)}` : tQuickCat(res.manualCategory))
      : ''
    hint.textContent = clsLabel ? t('quick.savedCls', { cls: clsLabel }) : t('quick.savedPlain')
    card.classList.add('save-success')
    await sleep(SAVE_FEEDBACK_MS)
    if (gen === sessionGen) {
      // v1.0：先立即隐退窗口，再清空输入框与附件并复位高度，彻底消除隐藏前 1 帧闪空塌缩
      window.api.hideQuick()
    }
    renderAttachments()
    const textUnchanged = input.value.trim() === text
    if (textUnchanged) {
      input.value = ''
      clearDraft()
    }
    syncHeight()
    hint.innerHTML = HINT_DEFAULT
    card.classList.remove('save-success')
  } catch (err) {
    // ❌ 保存失败：不碰 input.value、不碰草稿 —— 用户刚敲的内容一个字都不能丢。
    //    同时绝不触发 .save-success：绿灯只在真入库后亮，否则微反馈就成了误导。
    flash(t('quick.saveFailed', { msg: err.message }), 'err')
  } finally {
    busy = false
  }
}

// ---------------------------------------------------------------------------
// 键盘：Enter 提交/复制、↑↓ 选择、Shift+Enter 换行、Esc 退出
// ---------------------------------------------------------------------------
// v76.91 模块 1：【输入防误发】纯时间戳冷却守卫（严禁捕获阶段拦截，与 main.js 同源 450ms 窗口）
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

/**
 * v76.91 模块 6：长文件名智能中间省略（保留头部核心词 + … + 尾部 2~3 字符 + .ext 扩展名）
 */
function middleEllipsisFileName(rawName, maxLen = 28) {
  const s = String(rawName == null ? '' : rawName)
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

/**
 * v76.85：键盘逻辑抽成具名函数，输入框与「焦点临时在预览区」两处共用。
 * 抽出来的动机：预览允许划选复制后，焦点会离开 textarea，
 * 旧版只给 input 绑 keydown → 此时按 ↑↓/Enter/Esc 全部失效（用户以为"卡死"）。
 */
function handleQuickKey(e) {
  // 中文输入法组字中的 Enter 是"上屏"，以及 compositionend 后 450ms 冷却窗内绝不能当成提交
  if (isImeCooling(e)) return

  // v76.85：Tab 必须拦 —— 窗内没有第二个可聚焦元素，默认行为会把焦点甩出 textarea，
  //   之后打字就"没反应"了。速查态把它当 ↓（Shift+Tab 当 ↑），普通态只吞掉、焦点留在输入框。
  if (e.key === 'Tab') {
    e.preventDefault()
    if (items.length) {
      const delta = e.shiftKey ? -1 : 1
      setActive((activeIndex + delta + items.length) % items.length)
    }
    input.focus()
    return
  }

  // 速查模式下 ↑↓ 在候选项间切换高亮
  if (items.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault()
    const delta = e.key === 'ArrowDown' ? 1 : -1
    const next = (activeIndex + delta + items.length) % items.length
    setActive(next)
    return
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    // 速查模式：Enter 直接复制选中项（不再落库）
    if (cheatKeyword() !== null) {
      if (items.length) copyItem(items[activeIndex])
      return
    }
    submit()
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    // 速查模式：Esc 先退出搜索模式（回到打卡）—— 此时 ? 查询串是检索词而非草稿，
    // 清掉它才算真正退出；草稿同步清空以保持「草稿 === 输入框」的一致语义
    if (cheatKeyword() !== null) {
      input.value = ''
      saveDraft()
      onInput()
      input.focus()
      return
    }
    // v64：普通模式 Esc **只隐退、绝不清空** —— 输入已实时存进草稿，
    // 下次呼出原样回填，不会因为顺手按了 Esc 就白打一段字
    window.api.hideQuick()
  }
}

input.addEventListener('keydown', handleQuickKey)

// v76.85：焦点临时落在预览区（划选复制）时，键盘仍然全程可用。
//   · 方向键 / Enter / Esc / Tab → 直接走同一套逻辑（选行、复制、退出、下移）
//   · 普通字符 → 把焦点抢回输入框，并把这一下按键补进去（否则第一个字会丢）
//   ⛔ 这里不能再给预览区 preventDefault 掉 mousedown（见下方 document.mousedown 的豁免），
//      否则鼠标划选根本选不中。
document.addEventListener('keydown', (e) => {
  if (e.target === input) return // 已由上面的监听在 target 阶段处理
  if (isImeCooling(e)) return
  if (
    e.key === 'Tab' ||
    e.key === 'ArrowUp' ||
    e.key === 'ArrowDown' ||
    e.key === 'Enter' ||
    e.key === 'Escape'
  ) {
    handleQuickKey(e)
    return
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return // Ctrl+C 等组合键交给系统（划选复制要用）
  if (e.key && e.key.length === 1) {
    e.preventDefault()
    const pos = input.value.length
    input.value = input.value.slice(0, pos) + e.key
    input.focus()
    try {
      input.setSelectionRange(pos + 1, pos + 1)
    } catch {
      /* 极端情况（输入框被卸载）忽略 */
    }
    onInput()
  }
})

input.addEventListener('input', onInput)

// v76.85：**删除** `results.mouseleave → hidePreview()`。
//   ⛔ 旧行为：.qw-preview 是 .qw-card 的兄弟节点（quick.html:52），不在 results 内，
//      鼠标从列表移向预览面板必然离开 results → 预览当场消失 ——
//      "预览永远无法阅读/滚动"，而它偏偏写了 overflow-y:auto（自相矛盾）。
//   现在预览的显隐**只由当前激活项驱动**：切到不需要预览的项、退出搜索、复位时才收起。

// ===========================================================================
// v69：粘贴截图 / 拖拽注入
// ===========================================================================
// 粘贴挂在输入框上：截图时用户的手本来就在输入框里，Ctrl+V 是最短路径。
input.addEventListener('paste', onPaste)

// 拖拽挂在整个窗口（document）上 —— 卡片四周有 18px 透明外边距（给投影留位置），
// 只挂卡片的话拖到那圈透明区就毫无反馈，用户会以为「这窗口不支持拖拽」。
// ⚠️ dragover 与 drop **都必须 preventDefault**：否则 Electron 会走默认行为，
//    直接把拖入的文件当成导航目标加载，整个悬浮窗被替换成一张图片 / 一个 PDF。
document.addEventListener('dragover', (e) => {
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  card.classList.add('dragover')
})

document.addEventListener('dragleave', (e) => {
  // 只有真正离开窗口才撤高亮：在卡片内部子元素之间移动会连续触发
  // dragleave/dragenter，用 relatedTarget === null 判定「出界」，否则高亮会一直闪。
  if (e.relatedTarget === null) card.classList.remove('dragover')
})

document.addEventListener('drop', async (e) => {
  e.preventDefault()
  card.classList.remove('dragover')
  const dt = e.dataTransfer
  const files = []
  if (dt) {
    for (const item of dt.items || []) {
      if (item.kind !== 'file') continue
      const f = item.getAsFile()
      if (f) files.push(f)
    }
    if (files.length === 0) for (const f of dt.files || []) files.push(f)
  }
  if (files.length === 0) return
  // 串行摄入：file:ingest 会解析 PDF 正文，并发多个大文件不如排队稳
  for (const f of files) await addFileToQueue(f)
})

// 点击卡片 / 透明外圈任意空白处 → 重新聚焦输入框
// v61：把监听挂到 document 上，因为 .qw-card 现在有 18px 的外边距（用来给投影
// 留出空间），那块透明区被点中也会让 textarea 失焦；结果行的 mousedown 自行
// stopPropagation + preventDefault，会先于 document 兜底触发，不会被影响。
document.addEventListener('mousedown', (e) => {
  if (e.target === input) return
  if (e.target && e.target.closest && e.target.closest('.qw-item')) return
  // v76.85：预览区豁免 —— 允许鼠标划选复制局部命令。
  //   ⛔ 旧版对整窗 preventDefault，预览里的文字一拖就回到输入框，永远选不中。
  //   代价是点预览不会把焦点还给输入框 —— 由上面的 document.keydown 兜住（打字即回流）。
  if (e.target && e.target.closest && e.target.closest('#qw-preview')) return
  e.preventDefault()
  input.focus()
})

// v1.0：在快捷打卡预览区鼠标划选 Ctrl+C 复制时，把 <code data-md-raw> 还原为完整反引号 Markdown 源码
function serializeQuickSelectionToMd(node) {
  if (!node) return ''
  if (node.nodeType === 3) return node.nodeValue || ''
  if (node.nodeType !== 1 && node.nodeType !== 11) return ''
  if (node.nodeType === 1) {
    if (node.tagName === 'CODE' && node.dataset && node.dataset.mdRaw) return node.dataset.mdRaw
    if (node.tagName === 'BR') return '\n'
  }
  let out = ''
  for (const child of node.childNodes) out += serializeQuickSelectionToMd(child)
  return out
}
document.addEventListener('copy', (e) => {
  const sel = window.getSelection ? window.getSelection() : null
  if (!sel || sel.isCollapsed || !sel.rangeCount) return
  const range = sel.getRangeAt(0)
  const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement
  const endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement
  const inPreview = startEl && startEl.closest && startEl.closest('#qw-preview, #qw-results')
  if (!inPreview) return
  const c1 = startEl && startEl.closest ? startEl.closest('code.inline-code') : null
  const c2 = endEl && endEl.closest ? endEl.closest('code.inline-code') : null
  if (c1 && c1 === c2) return
  const mdText = serializeQuickSelectionToMd(range.cloneContents())
  if (mdText && e.clipboardData) {
    e.clipboardData.setData('text/plain', mdText)
    e.preventDefault()
  }
})

// 主进程每次 show 后都会推 quick:reset（含首次加载完成前的那一次）
window.api.onQuickReset(() => reset())

// v76.86：Quick Look 关闭后，主进程把打卡窗重新亮出来并推 quick:restore。
//   · 输入文本 / 结果列表 / activeIndex 全程没动过（窗口只是 hide，没销毁也没 reset）→ 天然保留；
//   · 若是"敲普通字符关灯箱"，该字符随 payload 一起回来，这里无损追加到末尾并重新检索，
//     打字搜索流程完全不断联。
window.api.onQuickRestore((payload) => {
  hidingForQuickLook = false
  const ch = payload && typeof payload.char === 'string' ? payload.char : ''
  if (ch) input.value = input.value + ch
  input.focus()
  setCaretToEnd()
  if (ch) onInput()
})

// v1.0：全方式隐藏记录时间戳（快捷键收起 / Esc / 失焦隐藏 / 退出重开统一归口）
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') recordQuickHiddenAt()
  })
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('pagehide', () => recordQuickHiddenAt())
}

// v76.29 测试后门（与 window.__offlineSyncNow 同款惯例，只服务核验脚本）：
// 核验时需要「一条确定存在的速查结果」才能对其派发真实右键事件，
// 而实际小抄结果取决于库里有没有匹配关键词 —— 那样测不稳定。
// 这里开放 renderResults / clearTraces，让脚本能确定性地构造场景，
// 之后再走**真实的 contextmenu 事件**（不是直接调函数），链路与用户操作一致。
window.__v7629 = {
  renderResults,
  clearTraces,
  gotoRecordDate,
  itemCount: () => items.length
}

// v64：原先这里有个「窗口隐藏就把输入框清空」的兜底 —— 已删除。
// 它正是「切窗口丢字」的元凶之一（隐退时会连带抹掉未提交内容）。
// 现在隐藏只是隐藏，内容与草稿都留在原地，由 reset() 在下次呼出时回填。

// ---------------------------------------------------------------------------
// 启动：回填草稿（若有）并聚焦
// ---------------------------------------------------------------------------
// v61：卡片固定纯白（不再跟随主界面深/浅主题，也不再读 theme 设置）——
// 悬浮窗只承载「敲一句话就隐退」这一个动作，纯白在浅色/深色壁纸前都最清晰。
// v64：reset() 已从「清空」改为「回填草稿」，启动时同样能把上次没提交的字捡回来。
reset()
