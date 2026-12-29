// ============================================================================
// offlinePack.js —— 「iPad / iPhone 随身复习包」单文件 HTML 打包器
// ----------------------------------------------------------------------------
// 为什么是单文件：iOS / iPadOS 对局域网 http://192.168.x.x 禁用 Service Worker，
//   纯 PWA 离线在离开 Wi-Fi 后必然白屏。唯一稳的做法是**一个自包含 .html**：
//   双击/落地就能用，数据与图片全部内嵌，不依赖任何网络请求。
//
// 图片：v76.95.8 起**原图无损直出** —— 直接读文件二进制，按原始 MIME 转 Base64。
//   ⛔ 旧版用 Electron 内置图像模块做 resize + JPEG 重编码，会把代码截图压糊（文字边缘发灰、
//      100% 放大后糊成一片），iPad 视网膜屏上尤其明显 → 整段压缩逻辑已废弃。
//   代价是包体变大（≈ 原图总字节 × 1.33），单文件仍是「双击即用」的自包含形态。
//
// v76.95.1 起：离线页支持「把进度焊死进 HTML 本体」——
//   评分日志同时写 localStorage / IndexedDB / window.name / window.__SRT_STATE__，
//   并且可以把当前页面重新序列化成一份新的 .html（内嵌 <script id="srt-embedded-logs">），
//   用户在 iPad 上「存储到文件」覆盖原文件，即使系统清空所有浏览器缓存也不会丢进度。
// ============================================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractOfflineLogs } from './offlineLogs.js'

export { extractOfflineLogs }

const MIME_SAFE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i
// 扩展名 → MIME（原图按原格式内嵌，浏览器直接认）
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' }

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 读一张图 → dataURL（**原图无损**，v76.95.8）。
 * 失败（文件缺失 / 格式不支持）返回空串，绝不抛 —— 打包不能因为一张图挂掉。
 *
 * ⛔ 这里禁止再引入 resize / toJPEG：代码截图的价值全在像素，压一次就废。
 * @returns {{dataUrl:string, rawBytes:number, outBytes:number}}
 */
export function readImageDataUrl(absPath) {
  const empty = { dataUrl: '', rawBytes: 0, outBytes: 0 }
  try {
    if (!fs.existsSync(absPath) || !MIME_SAFE.test(absPath)) return empty
    const ext = String(path.extname(absPath) || '').slice(1).toLowerCase()
    const mime = MIME_BY_EXT[ext] || 'image/png'
    const buf = fs.readFileSync(absPath)
    if (!buf || !buf.length) return empty
    return {
      dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'),
      rawBytes: buf.length,
      outBytes: buf.length
    }
  } catch {
    return empty
  }
}

/** 兼容旧名字：历史门禁/脚本可能仍在 import compressImage */
export const compressImage = readImageDataUrl

/**
 * DevOps 学习进阶顺序（v76.95.8）：分类栏按「从基础到专业」排，而不是按数量排。
 * 命中规则：小写化后**包含**关键词即命中，序号小的优先；未命中的技术标签按数量降序；
 * 杂项（日常复盘 / AI提示词 / 未分类）固定压在末尾。
 */
const TAG_ORDER = []
const TAG_LIFE = []
const TAG_TAIL = ['未分类']
const RANK_MIDDLE = 100
const RANK_LIFE_BASE = 800
const RANK_TAIL_BASE = 900

/** 返回排序权重：1~10 = DevOps 进阶位，100 = 其他技术标签，800+ = 生活标签，900+ = 杂项尾巴 */
export function tagSortRank(tagName) {
  const s = String(tagName || '').toLowerCase()
  for (let i = 0; i < TAG_ORDER.length; i++) {
    for (const key of TAG_ORDER[i]) if (s.indexOf(key) >= 0) return i + 1
  }
  for (let l = 0; l < TAG_LIFE.length; l++) if (s.indexOf(TAG_LIFE[l]) >= 0) return RANK_LIFE_BASE + l
  for (let t = 0; t < TAG_TAIL.length; t++) if (s.indexOf(TAG_TAIL[t]) >= 0) return RANK_TAIL_BASE + t
  return RANK_MIDDLE
}

/** 统计标签分布：先按 DevOps 进阶权重，再按数量降序 */
function buildTagIndex(cards) {
  const m = new Map()
  for (const c of cards) {
    // v76.95.7：空分类归「未分类」（否则这几张卡不在任何标签里，永远刷不到）
    const key = (c.tag || c.category || '').trim() || '未分类'
    m.set(key, (m.get(key) || 0) + 1)
  }
  return [...m.entries()]
    .map(([name, count]) => ({ name, count, rank: tagSortRank(name) }))
    .sort((a, b) => a.rank - b.rank || b.count - a.count || a.name.localeCompare(b.name, 'zh'))
    .map(({ name, count }) => ({ name, count }))
}

// ---------------------------------------------------------------------------
// 离线页运行时（会被 toString() 内联进 HTML；因此这里**只能是自包含纯函数**）
// ---------------------------------------------------------------------------
function clientRuntime() {
  var D = window.__SRT_DATA__ || { cards: [], tags: [] }
  var LS_LOGS = 'srt_offline_review_logs_v1'
  var LS_DONE = 'srt_offline_review_done_v1'
  var LS_SYNC = 'srt_offline_review_sync_v1'
  var LS_CURSOR = 'srt_offline_cursor_v1'
  // v76.95.7：记住上次所选分类（「全部」已取消，这条键是唯一的分类记忆）
  var LS_TAG = 'srt_offline_tag_v1'
  var EMBED_ID = 'srt-embedded-logs'
  var EMBED_CURSOR = 'srt-embedded-cursor'

  var RATING_TEXT = { '1': '忘记', '2': '模糊', '3': '掌握', S: '不再复习' }
  // v76.95.3：主题完全交给 prefers-color-scheme，不再有手动切换
  var LAN = window.__SRT_LAN__ || { endpoints: [], token: '' }

  var S = {
    idx: 0, tag: '', queue: [], logs: [], done: {},
    // v76.96.1：纯浏览模式游标（该分类今日待复习 = 0 时翻全量卡片用）
    bidx: 0,
    rated: {}, reviewed: 0, undo: [], busy: false, cursor: null,
    syncState: 'idle', syncing: false, syncTimer: null, lastToastKey: ''
  }
  var toastTimer = null
  var restoreTimer = null

  function $(id) { return document.getElementById(id) }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n }
  function nowStr() {
    var d = new Date()
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
  }
  function b64(str) {
    var bytes = new TextEncoder().encode(str)
    var bin = ''
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
    return btoa(bin)
  }
  function fromB64(str) {
    var bin = atob(str)
    var bytes = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }

  // ---- 日志合并 / 读取 ----
  function mergeLogs(a, b) {
    var map = {}
    var order = []
    var push = function (l) {
      if (!l || l.cardId == null) return
      var k = l.clientSeq || (l.cardId + '|' + l.action + '|' + (l.rating || 0) + '|' + l.studiedAt)
      if (!map[k]) order.push(k)
      map[k] = { cardId: Number(l.cardId), rating: Number(l.rating) || 0, action: l.action || 'rate', studiedAt: String(l.studiedAt || ''), clientSeq: k }
    }
    ;(a || []).forEach(push)
    ;(b || []).forEach(push)
    return order.map(function (k) { return map[k] })
  }

  function loadEmbedded() {
    try {
      var el = $(EMBED_ID)
      var txt = el ? String(el.textContent || '').trim() : ''
      if (!txt || txt === '[]') return []
      var j = JSON.parse(txt)
      if (Array.isArray(j)) return j
      if (j && Array.isArray(j.logs)) return j.logs
    } catch (e) {}
    return []
  }
  /** 内嵌游标：点「更新保存本文件」时会一并焊进 HTML */
  function loadEmbeddedCursor() {
    try {
      var el = $(EMBED_CURSOR)
      var txt = el ? String(el.textContent || '').trim() : ''
      if (!txt || txt === 'null') return null
      var j = JSON.parse(txt)
      if (j && typeof j === 'object' && j.cardId != null) return j
    } catch (e) {}
    return null
  }

  /** window.name 兜底里同时塞了 logs 与 cursor */
  function loadWindowName() {
    try {
      var n = String(window.name || '')
      if (n.indexOf('SRT1:') !== 0) return { logs: [], cursor: null }
      var j = JSON.parse(fromB64(n.slice(5)))
      return { logs: (j && Array.isArray(j.logs)) ? j.logs : [], cursor: (j && j.cursor) || null }
    } catch (e) {}
    return { logs: [], cursor: null }
  }

  /** IndexedDB v2：logs 存全量日志，meta 存游标（v1 只有 logs） */
  function idbOpen(cb) {
    try {
      var r = indexedDB.open('srt_offline_review', 2)
      r.onupgradeneeded = function () {
        var db = r.result
        if (!db.objectStoreNames.contains('logs')) db.createObjectStore('logs')
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta')
      }
      r.onerror = function () { cb(null) }
      r.onsuccess = function () { cb(r.result) }
    } catch (e) { cb(null) }
  }

  function readIdbLogs(cb) {
    idbOpen(function (db) {
      if (!db) return cb([])
      try {
        var g = db.transaction('logs', 'readonly').objectStore('logs').get('all')
        g.onsuccess = function () { try { cb(JSON.parse(g.result || '[]') || []) } catch (e) { cb([]) } }
        g.onerror = function () { cb([]) }
      } catch (e) { cb([]) }
    })
  }

  function readIdbCursor(cb) {
    idbOpen(function (db) {
      if (!db) return cb(null)
      try {
        var g = db.transaction('meta', 'readonly').objectStore('meta').get('cursor')
        g.onsuccess = function () { try { cb(JSON.parse(g.result || 'null')) } catch (e) { cb(null) } }
        g.onerror = function () { cb(null) }
      } catch (e) { cb(null) }
    })
  }

  /** localStorage 里的游标（同步，启动时优先用） */
  function readLocalCursor() {
    try {
      var j = JSON.parse(localStorage.getItem(LS_CURSOR) || 'null')
      if (j && typeof j === 'object' && j.cardId != null) return j
    } catch (e) {}
    return null
  }

  /** 今天的 YYYY-MM-DD（本地时区，与卡片 dueDate 同一口径） */
  function todayKey() { return nowStr().slice(0, 10) }

  /** 卡片归属分类（与电脑端 canonicalTag / mmTagOf 同一口径） */
  function tagOf(c) { return ((c.tag || c.category || '').trim()) || '未分类' }

  /** 这张卡今天是否到期（无 dueDate 视为到期，兼容老包） */
  function dueToday(c) {
    if (!c || !c.dueDate) return true
    return String(c.dueDate).slice(0, 10) <= todayKey()
  }

  /**
   * v76.95.9：S.rated 只统计**今天**的日志。
   *   ⛔ 旧版把历史全部日志都算进 rated → 第二天打开所有卡片都被当成「已评」，
   *      待复习恒为 0、永远停在结算卡（P0-1）。
   */
  function recount() {
    S.reviewed = S.logs.length
    S.rated = {}
    S.suspended = {}
    var today = todayKey()
    S.logs.slice().sort(function (a, b) {
      return String(a.studiedAt) < String(b.studiedAt) ? -1 : String(a.studiedAt) > String(b.studiedAt) ? 1 : 0
    }).forEach(function (l) {
      if (l.action === 'suspend') S.suspended[l.cardId] = true
      if (String(l.studiedAt || '').slice(0, 10) !== today) return
      S.rated[l.cardId] = l.action === 'suspend' ? 'S' : String(l.rating)
    })
  }

  /**
   * 某个分类「今天还剩几张没评」。
   *   口径 = 今天到期 + 还没今天的评分日志（跨天已挂起/不在包里的不算）。
   */
  function remainingOf(tag) {
    var n = 0
    for (var i = 0; i < (D.cards || []).length; i++) {
      var c = D.cards[i]
      if (S.suspended && S.suspended[c.id]) continue
      if (tagOf(c) !== tag) continue
      if (!dueToday(c)) continue
      if (S.rated[c.id]) continue
      n++
    }
    return n
  }
  /** 当前游标：标签 + 卡片 id + 队列下标 + 时间戳 */
  function currentCursor() {
    var c = currentCard()
    return { tag: S.tag, cardId: c ? c.id : null, idx: S.idx, bidx: S.bidx | 0, browse: inBrowse(), ts: Date.now() }
  }

  function persist() {
    var cursor = currentCursor()
    S.cursor = cursor
    try { localStorage.setItem(LS_LOGS, JSON.stringify(S.logs)) } catch (e) {}
    try { localStorage.setItem(LS_DONE, JSON.stringify(S.done)) } catch (e) {}
    try { localStorage.setItem(LS_CURSOR, JSON.stringify(cursor)) } catch (e) {}
    try { localStorage.setItem(LS_TAG, S.tag || '') } catch (e) {}
    // window.name 兜底：Safari 有时会清 localStorage，但同标签页 window.name 还在
    try { window.name = 'SRT1:' + b64(JSON.stringify({ v: 2, logs: S.logs, cursor: cursor })) } catch (e) {}
    // IndexedDB 镜像（logs + meta 一次事务写完）
    idbOpen(function (db) {
      if (!db) return
      try {
        var tx = db.transaction(['logs', 'meta'], 'readwrite')
        tx.objectStore('logs').put(JSON.stringify(S.logs), 'all')
        tx.objectStore('meta').put(JSON.stringify(cursor), 'cursor')
      } catch (e) {}
    })
    // 内存快照（导出「保存本文件」时直接读这个）
    try {
      window.__SRT_STATE__ = { v: 2, logs: S.logs, done: S.done, cursor: cursor, reviewed: S.reviewed, updatedAt: nowStr() }
    } catch (e) {}
  }

  // ---- 队列 / 渲染 ----
  /**
   * 分类兜底（v76.95.7）：取消「全部」后，S.tag 必须落在某个真实分类上。
   * 首次进入 / 脏数据 / 上次记的分类已被删 → 一律回退到排在第 1 位的分类。
   */
  function ensureTag() {
    var names = (D.tags || []).map(function (t) { return t.name })
    if (S.tag && names.indexOf(S.tag) >= 0) return S.tag
    // v76.96.2：首次进入（没有历史选择）优先落在「今天还有待复习」的分类 ——
    //   否则一进来就是纯浏览模式，用户会以为「怎么没卡可刷」。
    //   ⚠️ 用户手动点过的分类一律尊重（这条只在 S.tag 为空/失效时生效）。
    var tags = D.tags || []
    for (var i = 0; i < tags.length; i++) {
      if (remainingOf(tags[i].name) > 0) { S.tag = tags[i].name; return S.tag }
    }
    S.tag = names.length ? names[0] : ''
    return S.tag
  }
  function buildQueue() {
    ensureTag()
    var all = D.cards || []
    // v76.95.9：队列 = 该分类里「今天到期」的卡（含今天已评的 —— 它们仍属于本轮，
    //   结算卡的「本次已刷 N 张」就是从这里数出来的）。跨天自然重排，不会残留昨天的状态。
    S.queue = (S.tag ? all.filter(function (c) { return tagOf(c) === S.tag }) : all.slice())
      .filter(function (c) { return !(S.suspended && S.suspended[c.id]) && dueToday(c) })
    if (S.idx >= S.queue.length) S.idx = 0
    if (S.idx < 0) S.idx = 0
  }
  function unratedCount() {
    var n = 0
    for (var i = 0; i < S.queue.length; i++) if (!S.rated[S.queue[i].id]) n++
    return n
  }
  function uniqueRated() { return Object.keys(S.rated).length }

  function renderTags() {
    var box = $('tagbar')
    var keep = box.scrollLeft
    box.innerHTML = ''
    var mk = function (label, tag, count) {
      var b = document.createElement('button')
      b.className = 'pill' + (S.tag === tag ? ' on' : '')
      b.textContent = label + ' (' + count + ')'
      b.onclick = function () {
        S.tag = tag
        S.idx = 0
        S.bidx = 0
        buildQueue()
        renderTags()
        renderCard()
        persist()
      }
      box.appendChild(b)
      return b
    }
    // v76.95.7：不再渲染「全部 (N)」—— 全库混刷是每日坚持最大的阻力，
    // 分类栏只留具体技术分类（点哪一个就只刷那一个）。
    // v76.95.9：括号里是**今天还剩几张**（不是总卡数），与进度条同一口径
    ;(D.tags || []).forEach(function (t) {
      var left = remainingOf(t.name)
      var b = mk(t.name, t.name, left)
      if (!left) b.className += ' is-done'
    })
    box.scrollLeft = keep
    var on = box.querySelector('.pill.on')
    if (on && on.scrollIntoView) { try { on.scrollIntoView({ block: 'nearest', inline: 'center' }) } catch (e) {} }
  }

  /**
   * 顶部进度条（v76.95.9）：**只有进度条 + 百分比**，三项文字指标已下线。
   *   口径 = 今日已评 / 今日到期总数（= 队列长度），与电脑端 ratedToday/(due+ratedToday) 同源。
   */
  function renderStats() {
    var total = S.queue.length
    var ratedN = 0
    for (var i = 0; i < total; i++) if (S.rated[S.queue[i].id]) ratedN++
    // v76.96.1：due=0 但该分类有卡 → 已完成，进度就是 100%（(0) 分类不能显示 0%）
    // v76.96.2：只要处于纯浏览模式，进度条口径一律锁 100%
    var pct = inBrowse() ? 100
      : (total ? Math.min(100, Math.round((ratedN / total) * 100)) : 0)
    var bar = $('prog')
    if (bar) bar.style.width = pct + '%'
    var pctEl = $('prog-pct')
    if (pctEl) pctEl.textContent = pct + '%'
  }

  /**
   * 只读统计钩子（v76.95.9）：给真机门禁/排障用。
   * 顶部三项文字指标已下线，但「待复习 / 已刷 / 本轮总数」仍是内部真实状态，
   * 这里只暴露读取，不提供任何写入入口。
   */
  window.__SRT_STATS__ = function () {
    var total = S.queue.length
    var due = unratedCount()
    return { due: due, done: Math.max(0, total - due), total: total, pct: ($('prog-pct') || {}).textContent || '',
             browse: inBrowse(), pool: allCardsOfTag().length, bidx: S.bidx | 0 }
  }

  /** 该分类的全量卡片（纯浏览模式的数据源；不过滤到期日） */
  function allCardsOfTag() {
    var all = D.cards || []
    return all.filter(function (c) {
      if (S.suspended && S.suspended[c.id]) return false
      return !S.tag || tagOf(c) === S.tag
    })
  }

  /**
   * 纯浏览模式（v76.96.1）：该分类今日待复习已清零，但分类里还有卡。
   *   ⛔ 结算页已下线 —— 这时不弹空白页，而是把这批卡铺出来只翻不评。
   */
  function inBrowse() { return unratedCount() === 0 && allCardsOfTag().length > 0 }

  function currentCard() {
    if (inBrowse()) {
      var list = allCardsOfTag()
      if (!list.length) return null
      var k = Math.min(Math.max(0, S.bidx | 0), list.length - 1)
      return list[k]
    }
    return S.queue[S.idx]
  }

  /**
   * 正反面分离渲染（v76.95.4）
   *   正面：只有题干文字（**不挂任何 <img>**，避免图片剧透答案），底部只留一枚全宽「翻面」CTA
   *   背面：文字 + 全部配图 + 总结要点，底部滑出三色评分 + 不再复习
   *   无背面（既没图也没要点）：直接当背面渲染，不给无效的翻面按钮
   */
  /**
   * 极简富文本（v76.95.9）：缩进 4 空格 / tab 起头的连续行 → 代码块；`反引号` → 行内代码。
   * ⛔ 先把整行 esc() 再插标签：任何 < > & 都已经被转义，不存在注入面。
   */
  function inlineCode(line) {
    return esc(line).replace(/`([^`\n]+)`/g, '<code class="code-in">$1</code>')
  }
  function richHtml(text) {
    var lines = String(text == null ? '' : text).split('\n')
    var out = []
    var buf = []
    var flush = function () {
      if (!buf.length) return
      out.push('<code class="code-blk">' + esc(buf.join('\n')) + '</code>')
      buf = []
    }
    for (var i = 0; i < lines.length; i++) {
      var ln = String(lines[i]).replace(/\r$/, '')
      if (/^(\t| {4,})\S/.test(ln)) { buf.push(ln.replace(/^(\t| {4})/, '')); continue }
      flush()
      out.push(inlineCode(ln))
    }
    flush()
    return out.join('\n')
  }

  /** 背面图片懒挂载：data-src 里有 base64，翻到背面才真正赋给 src（正面零图片数据） */
  function hydrateShots() {
    var imgs = document.querySelectorAll('#card-body img[data-src]')
    for (var i = 0; i < imgs.length; i++) {
      if (!imgs[i].getAttribute('src')) imgs[i].setAttribute('src', imgs[i].getAttribute('data-src'))
    }
  }

  /**
   * 卡内元信息（v76.95.9）：日期 / 复习次数行**整体下线**（顶部标签 + 进度条已给足信息）。
   * 只保留一张「本次已评：掌握」的小标记，翻回来还能看到自己刚打的分数。
   */
  function metaHtml(card) {
    var rated = S.rated[card.id]
    if (!rated) return ''
    return '<div class="ratedmark">本次已评：' + (RATING_TEXT[rated] || '') + '</div>'
  }

  /**
   * 单面渲染（v76.96.0）：**不再有正反面**。
   *   打开/切卡即完整展示：题干正文 + 代码块 + 要点总结 + 配图（≥900px 且有关图时左文右图）。
   *
   * v76.96.1：**结算页整体下线**。该分类今日待复习 = 0 时不再弹空白页，而是：
   *   · 有卡 → 进纯浏览模式，铺该分类全量卡片，底部换成「上一张 / 下一张」；
   *   · 一张卡都没有（极端）→ 卡片区给一句人话，绝不隐藏舞台。
   */
  function syncNavButtons() {
    var pv = $('btn-prev'), nx = $('btn-next')
    if (!pv && !nx) return
    var browse = inBrowse()
    var total = browse ? allCardsOfTag().length : S.queue.length
    var idx = browse ? Math.min(Math.max(0, S.bidx | 0), Math.max(0, total - 1)) : (S.idx | 0)
    if (pv) pv.disabled = total < 2 || idx <= 0
    if (nx) nx.disabled = total < 2 || idx >= total - 1
  }

  function renderCard() {
    var stage = $('card-stage')
    var body = $('card-body')
    var browse = inBrowse()
    var card = currentCard()

    // 底部操作区二选一：评分栏 / 浏览栏（CSS 用 body.browse 切）
    document.body.classList.toggle('browse', browse)

    if (!card) {
      stage.style.display = ''
      body.className = 'card-face card-body no-shots'
      body.innerHTML = '<div class="back-cols"><div class="back-left">' +
        '<div class="q">该分类暂时没有卡片</div></div></div>'
      renderStats()
      syncNavButtons()
      return
    }

    stage.style.display = ''

    var imgs = card.images || []
    var hasSummary = !!(card.summary && String(card.summary).trim())
    var hasShots = imgs.length > 0

    var head = metaHtml(card)
    var q = '<div class="q">' + richHtml(card.content || '') + '</div>'
    var shots = ''
    if (hasShots) {
      shots = '<div class="shots">'
      for (var i = 0; i < imgs.length; i++) {
        shots += '<img class="shot" data-i="' + i + '" data-src="' + imgs[i] + '" alt="截图 ' + (i + 1) + '">'
      }
      shots += '</div>'
    }
    var ans = hasSummary ? '<div class="a">' + richHtml(card.summary) + '</div>' : ''

    // 左文右图：有图才分栏（CSS 在 ≥900px 时生效），无图/窄屏走通栏
    body.className = 'card-face card-body' + (hasShots ? ' has-shots' : ' no-shots')
    body.innerHTML = head +
      '<div class="back-cols">' +
      '<div class="back-left">' + q + ans + '</div>' +
      (hasShots ? '<div class="back-right">' + shots + '</div>' : '') +
      '</div>'

    // 单面直出：进来就把原图挂上（点击仍可唤起灯箱）
    hydrateShots()
    var allShots = document.querySelectorAll('#card-body img')
    for (var k = 0; k < allShots.length; k++) {
      allShots[k].onclick = function (ev) { ev.stopPropagation(); openLightbox(this.getAttribute('src') || this.getAttribute('data-src')) }
    }
    if (body) body.scrollTop = 0

    renderStats()
    syncNavButtons()
  }

  // ---- 图片灯箱：单指拖动 + 双指捏合无级缩放 + 双击放大/还原 ----
  /**
   * 灯箱手势状态机（v76.95.6）
   *   gesture: '' | 'pinch' | 'pan' | 'tap'
   *   单指轻点（未捏合、位移 <8px、时长 <280ms）→ 任意位置都立即退出，
   *   这条规则对「点在图片本体上」同样成立（旧版只认背景，放大后根本退不出去）。
   *   捏合/拖拽结束会写 lbSuppressClick，避免随后补发的 click 把刚缩放的图关掉。
   */
  var lbv = {
    s: 1, x: 0, y: 0,
    d0: 0, s0: 1, x0: 0, y0: 0, mid0: null,
    gesture: '', pinched: false, moved: false,
    sx: 0, sy: 0, t0: 0, suppressUntil: 0
  }

  function lbImg() { return $('lb-img') }
  function lbApply() {
    var im = lbImg()
    if (!im) return
    if (lbv.s <= 1.02) { lbv.s = 1; lbv.x = 0; lbv.y = 0 }
    im.style.transform = 'translate(' + lbv.x + 'px,' + lbv.y + 'px) scale(' + lbv.s + ')'
  }
  function lbReset() {
    lbv.s = 1; lbv.x = 0; lbv.y = 0
    lbv.gesture = ''; lbv.pinched = false; lbv.moved = false
    lbApply()
  }
  function lbDist2(dx, dy) { return Math.sqrt(dx * dx + dy * dy) }
  function touchDist(t) {
    var dx = t[0].clientX - t[1].clientX
    var dy = t[0].clientY - t[1].clientY
    return Math.sqrt(dx * dx + dy * dy)
  }
  function touchMid(t) {
    return { x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 }
  }
  function openLightbox(src) {
    var lb = $('lightbox')
    lb.innerHTML = '<div class="lb-stage"><img id="lb-img" src="' + src + '" alt="截图"></div>' +
      '<button id="lb-close" class="lb-close" aria-label="关闭">×</button>'
    lb.classList.add('on')
    lbReset()
    var cl = $('lb-close')
    if (cl) cl.onclick = function (e) { e.stopPropagation(); closeLightbox() }
  }
  function closeLightbox() {
    var lb = $('lightbox')
    if (!lb) return
    lb.classList.remove('on')
    lb.innerHTML = ''
    lbReset()
  }

  function go(delta) {
    // 线性翻页：首尾止步，不环形回绕（与桌面端一致）
    if (inBrowse()) {
      var total = allCardsOfTag().length
      if (total < 2) return
      var nextB = S.bidx + delta
      if (nextB < 0 || nextB >= total) return
      S.bidx = nextB
      swapAnim(renderCard)
      persist()
      return
    }
    var n = S.queue.length
    if (n < 2) return
    var nextI = S.idx + delta
    if (nextI < 0 || nextI >= n) return
    S.idx = nextI
    swapAnim(renderCard)
    persist()
  }

  /**
   * 切卡动效（v76.95.9，与电脑端同一套参数）：
   *   旧卡 opacity→0 + translateX(-12px) 140ms  →  换内容  →  新卡从 +10px 淡入 180ms。
   *   ⛔ 换内容发生在卡片完全透明时，所以永远不会看到「旧背面自转成新正面」的硬跳。
   */
  function swapAnim(rerender) {
    var inner = $('card-inner')
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (!inner || reduce) { if (inner) inner.classList.remove('is-out'); rerender(); return }
    // 连按左右方向键时别叠动画：上一段还没走完就直接换内容
    if (S.swapping) { rerender(); return }
    S.swapping = true
    inner.classList.add('is-out')
    setTimeout(function () {
      inner.classList.remove('is-out')
      rerender()
      inner.classList.add('is-in')
      setTimeout(function () { inner.classList.remove('is-in'); S.swapping = false }, 220)
    }, 140)
  }

  /** 把游标落到队列上：标签 → 卡片定位（该卡已评则顺延到下一张待复习） */
  function applyCursor(cur) {
    if (!cur) return false
    if (typeof cur.tag === 'string' && cur.tag !== S.tag) {
      var known = (D.tags || []).some(function (t) { return t.name === cur.tag })
      S.tag = cur.tag && known ? cur.tag : ''
    }
    buildQueue()
    // v76.96.1：该分类今日待复习已清零 → 恢复到「全量卡片」里的位置
    if (!S.queue.length) {
      var pool = allCardsOfTag()
      if (!pool.length) return false
      var bi = -1
      if (cur.cardId != null) {
        for (var q = 0; q < pool.length; q++) if (pool[q].id === cur.cardId) { bi = q; break }
      }
      if (bi < 0) bi = Math.min(Math.max(0, Number(cur.bidx) || 0), pool.length - 1)
      S.bidx = bi
      return true
    }
    var idx = -1
    if (cur.cardId != null) {
      for (var i = 0; i < S.queue.length; i++) if (S.queue[i].id === cur.cardId) { idx = i; break }
    }
    if (idx < 0) idx = Math.min(Math.max(0, Number(cur.idx) || 0), Math.max(0, S.queue.length - 1))
    S.idx = idx
    if (S.rated[S.queue[S.idx].id]) {
      var nx = nextUnrated(S.idx)
      if (nx >= 0) S.idx = nx
    }
    return true
  }

  /** 顶部极简胶囊：已恢复进度 · 已刷 N（2 秒淡出） */
  function showRestoreTip(text) {
    var el = $('restoretip')
    if (!el) return
    el.textContent = text
    el.classList.add('on')
    if (restoreTimer) clearTimeout(restoreTimer)
    restoreTimer = setTimeout(function () { el.classList.remove('on') }, 2000)
  }

  function nextUnrated(from) {
    var n = S.queue.length
    for (var k = 1; k <= n; k++) {
      var i = (from + k) % n
      if (!S.rated[S.queue[i].id]) return i
    }
    return -1
  }

  function toast(msg, undoable) {
    var tb = $('toastbar')
    $('toast-text').textContent = msg
    $('toast-undo').style.display = undoable ? 'inline-flex' : 'none'
    tb.classList.add('on')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { tb.classList.remove('on') }, undoable ? 3200 : 2200)
  }

  function pushUndo(entry) {
    S.undo.push(entry)
    if (S.undo.length > 60) S.undo.shift()
  }

  function rate(rating) {
    // v76.96.1：纯浏览模式只翻不评 —— 数字键 1/2/3 在这里被挡掉，绝不写日志/改到期日
    if (inBrowse()) return
    var card = currentCard()
    if (!card) return
    var at = nowStr()
    var seq = card.id + '|rate|' + rating + '|' + at
    pushUndo({
      seq: seq, idx: S.idx, cardId: card.id, label: '评「' + (RATING_TEXT[String(rating)] || '') + '」',
      prev: {
        repetition: card.repetition || 0, intervalDays: card.intervalDays || 0,
        reviewCount: card.reviewCount || 0, dueDate: card.dueDate || '', done: S.done[card.id] || 0
      }
    })
    S.logs.push({ cardId: card.id, rating: rating, action: 'rate', studiedAt: at, clientSeq: seq })
    S.done[card.id] = (S.done[card.id] || 0) + 1
    S.rated[card.id] = String(rating)
    S.reviewed = S.logs.length
    // 本地 SM-2：让"下次到期"当场可见，不必等回传
    var rep = card.repetition || 0
    var itv = card.intervalDays || 0
    if (rating === 1) { rep = 0; itv = 1 } else if (rating === 2) { itv = itv > 0 ? itv + 1 : 1 } else {
      rep += 1
      itv = rep === 1 ? 1 : rep === 2 ? 3 : Math.min(Math.round(itv * 2.2), 365)
    }
    card.repetition = rep
    card.intervalDays = itv
    card.reviewCount = (card.reviewCount || 0) + 1
    persist()
    var nx = nextUnrated(S.idx)
    if (nx >= 0) { S.idx = nx } else { S.bidx = 0 } // 最后一张 → 浏览模式从头开始
    // v76.95.9：标签括号 = 今日待复习，评完一张立刻 −1（不等动画）
    renderTags()
    renderStats()
    swapAnim(renderCard)
    // 游标要在 idx 落到下一张之后写，否则刷新会回到刚评完的那张
    persist()
    scheduleAutoSync(700)
    // 常驻撤销按钮已下线：这里只报分数，不再指向一个不存在的入口
    toast('已记「' + (RATING_TEXT[String(rating)] || '') + '」')
  }

  function suspend() {
    // v76.96.1：纯浏览模式不允许挂起（它不是复习流的一部分）
    if (inBrowse()) return
    var card = currentCard()
    if (!card) return
    var at = nowStr()
    var seq = card.id + '|suspend|0|' + at
    pushUndo({
      seq: seq, idx: S.idx, cardId: card.id, label: '「不再复习」',
      prev: {
        repetition: card.repetition || 0, intervalDays: card.intervalDays || 0,
        reviewCount: card.reviewCount || 0, dueDate: card.dueDate || '', done: S.done[card.id] || 0
      }
    })
    S.logs.push({ cardId: card.id, rating: 0, action: 'suspend', studiedAt: at, clientSeq: seq })
    S.rated[card.id] = 'S'
    S.reviewed = S.logs.length
    persist()
    var nx = nextUnrated(S.idx)
    if (nx >= 0) { S.idx = nx } else { S.bidx = 0 }
    renderTags()
    renderStats()
    swapAnim(renderCard)
    persist()
    scheduleAutoSync(700)
    toast('已设「不再复习」，误点可 3 秒内撤销', true)
  }

  function doUndo() {
    var e = S.undo.pop()
    if (!e) { toast('没有可撤销的操作'); return }
    S.logs = S.logs.filter(function (l) { return l.clientSeq !== e.seq })
    var card = null
    for (var i = 0; i < (D.cards || []).length; i++) if (D.cards[i].id === e.cardId) { card = D.cards[i]; break }
    if (card) {
      card.repetition = e.prev.repetition
      card.intervalDays = e.prev.intervalDays
      card.reviewCount = e.prev.reviewCount
      card.dueDate = e.prev.dueDate
    }
    if (e.prev.done) S.done[e.cardId] = e.prev.done
    else delete S.done[e.cardId]
    recount()
    renderTags()
    S.idx = Math.min(Math.max(0, e.idx), Math.max(0, S.queue.length - 1))
    persist()
    renderStats()
    renderCard()
    toast('↩️ 已撤销 ' + e.label)
  }

  // ---- 同局域网静默同步（v76.95.3） ----
  function setSyncDot(state) {
    S.syncState = state
    var el = $('sync-dot')
    if (!el) return
    el.textContent = state === 'ok' ? '已同步' : (state === 'off' ? '离线就绪' : '离线就绪')
    el.className = 'dot' + (state === 'ok' ? ' ok' : state === 'off' ? ' off' : '')
  }

  function scheduleAutoSync(delay) {
    if (S.syncTimer) clearTimeout(S.syncTimer)
    S.syncTimer = setTimeout(function () { try { autoSync() } catch (e) {} }, delay == null ? 1200 : delay)
  }

  /** 1.6 秒超时的静默 POST：连不上就静默失败，绝不弹阻断提示 */
  function postLogs(url, body) {
    return new Promise(function (resolve) {
      var settled = false
      var ctrl = null
      try { ctrl = new AbortController() } catch (e) {}
      var timer = setTimeout(function () { settled = true; try { ctrl && ctrl.abort() } catch (e) {} ; resolve(null) }, 1600)
      try {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LAN.token },
          body: JSON.stringify(body),
          signal: ctrl ? ctrl.signal : undefined
        }).then(function (r) { return r.json() }).then(function (j) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(j)
        }).catch(function () {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(null)
        })
      } catch (e) { clearTimeout(timer); resolve(null) }
    })
  }

  /** 依次试内联的局域网地址；任一成功即停。失败保持本地增量，不打扰用户。 */
  function autoSync() {
    if (S.syncing) return
    if (!LAN.token || !LAN.endpoints || !LAN.endpoints.length) { setSyncDot('off'); return }
    if (!S.logs.length) { setSyncDot('idle'); return }
    S.syncing = true
    var i = 0
    var body = { logs: S.logs }
    function next() {
      if (i >= LAN.endpoints.length) { S.syncing = false; setSyncDot('idle'); return }
      var ep = LAN.endpoints[i++]
      postLogs('http://' + ep.host + ':' + ep.port + '/api/offline-review-sync', body).then(function (j) {
        if (j && j.ok) {
          S.syncing = false
          setSyncDot('ok')
          try {
            localStorage.setItem(LS_SYNC, JSON.stringify({ at: Date.now(), n: S.logs.length }))
          } catch (e) {}
          var key = 'sync' + S.logs.length
          if (S.lastToastKey !== key) { S.lastToastKey = key; toast('进度已自动同步回电脑') }
        } else {
          next()
        }
      })
    }
    next()
  }

  // ---- 手势 ----
  // ⚠️ 这个对象被 4 处引用（touchstart/move/end + 卡片 click 的防误触判断），
  //    删任何函数时别把它一起带走 —— 少了它会 ReferenceError，表现为「点卡片没反应」。
  var touch = { x: 0, y: 0, t: 0, moved: false }
  function bindSwipe(el) {
    el.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length !== 1) return
      touch.x = e.touches[0].clientX
      touch.y = e.touches[0].clientY
      touch.t = Date.now()
      touch.moved = false
    }, { passive: true })
    el.addEventListener('touchmove', function (e) {
      if (!e.touches || e.touches.length !== 1) return
      if (Math.abs(e.touches[0].clientX - touch.x) > 12) touch.moved = true
    }, { passive: true })
    el.addEventListener('touchend', function (e) {
      if (!e.changedTouches || !e.changedTouches.length) return
      var dx = e.changedTouches[0].clientX - touch.x
      var dy = e.changedTouches[0].clientY - touch.y
      if (Math.abs(dx) > 58 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        go(dx < 0 ? 1 : -1)
        touch.moved = true
      }
      setTimeout(function () { touch.moved = false }, 60)
    }, { passive: true })
  }

  document.addEventListener('DOMContentLoaded', function () {

    // 日志：内嵌 HTML > localStorage > window.name > IndexedDB（IDB 异步补）
    var embedded = loadEmbedded()
    var local = []
    try { local = JSON.parse(localStorage.getItem(LS_LOGS) || '[]') || [] } catch (e) {}
    try { S.done = JSON.parse(localStorage.getItem(LS_DONE) || '{}') || {} } catch (e) {}
    var winState = loadWindowName()
    S.logs = mergeLogs(embedded, mergeLogs(local, winState.logs))
    recount()
    // 游标：内嵌 HTML > localStorage > window.name > IndexedDB
    var cursor = loadEmbeddedCursor() || readLocalCursor() || winState.cursor || null
    try {
      var savedTag = localStorage.getItem(LS_TAG) || ''
      if (!cursor && savedTag) cursor = { tag: savedTag }
    } catch (e) {}
    try { S.lastIp = localStorage.getItem(LS_IP) || '' } catch (e) {}

    buildQueue()
    if (cursor) applyCursor(cursor)
    renderTags()
    renderCard()
    persist()

    readIdbLogs(function (rows) {
      if (!rows || !rows.length) return
      var before = S.logs.length
      S.logs = mergeLogs(S.logs, rows)
      if (S.logs.length !== before) { recount(); persist(); renderCard(); renderStats() }
    })
    readIdbCursor(function (cur) {
      if (cursor || !cur) return
      if (applyCursor(cur)) { renderTags(); renderCard(); persist() }
    })

    // 冻结法（Freeze）：防系统把缓存当垃圾回收
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist() } catch (e) {}

    // 定时巡检：每 10 秒静默刷盘一次
    setInterval(function () { try { persist() } catch (e) {} }, 10000)
    // 锁屏 / 划回桌面 / 关闭前：立刻强制落盘
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { try { persist() } catch (e) {} }
    })
    window.addEventListener('pagehide', function () { try { persist() } catch (e) {} })
    window.addEventListener('beforeunload', function () { try { persist() } catch (e) {} })
    window.addEventListener('blur', function () { try { persist() } catch (e) {} })

    // 同局域网静默回传：启动探一次、联网时补一次、切回前台再补一次
    setSyncDot(LAN.token && LAN.endpoints && LAN.endpoints.length ? 'idle' : 'off')
    scheduleAutoSync(1500)
    window.addEventListener('online', function () { scheduleAutoSync(400) })
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') scheduleAutoSync(800)
    })

    // v76.96.1：同步签已改为纯只读状态指示，不再绑定任何点击（自动回传照旧静默跑）
    // PC 上滚轮上下 → 标签栏横向滚动（iPad 上用触摸横滑）
    var tagbarEl = $('tagbar')
    tagbarEl.addEventListener('wheel', function (e) {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault()
        tagbarEl.scrollLeft += e.deltaY
      }
    }, { passive: false })
    var lbEl = $('lightbox')
    // PC：单击（未拖动、且不是刚做完捏合/拖拽）直接关闭
    lbEl.onclick = function (e) {
      if (Date.now() < lbv.suppressUntil) return
      if (lbv.moved) { lbv.moved = false; return }
      closeLightbox()
    }
    lbEl.addEventListener('touchstart', function (e) {
      if (!lbEl.classList.contains('on')) return
      if (e.touches.length === 2) {
        lbv.gesture = 'pinch'
        lbv.pinched = true
        lbv.moved = true
        lbv.d0 = touchDist(e.touches)
        lbv.s0 = lbv.s
        lbv.mid0 = touchMid(e.touches)
        lbv.x0 = lbv.x
        lbv.y0 = lbv.y
      } else if (e.touches.length === 1) {
        lbv.gesture = lbv.s > 1.02 ? 'pan' : 'tap'
        lbv.moved = false
        lbv.sx = e.touches[0].clientX
        lbv.sy = e.touches[0].clientY
        lbv.x0 = lbv.x
        lbv.y0 = lbv.y
        lbv.t0 = Date.now()
      }
    }, { passive: true })
    lbEl.addEventListener('touchmove', function (e) {
      if (!lbEl.classList.contains('on')) return
      if (e.touches.length === 2) {
        if (e.preventDefault) e.preventDefault()
        lbv.gesture = 'pinch'
        lbv.pinched = true
        lbv.moved = true
        var d = touchDist(e.touches)
        if (lbv.d0 > 6) lbv.s = Math.min(6, Math.max(1, lbv.s0 * (d / lbv.d0)))
        var m = touchMid(e.touches)
        if (lbv.mid0) { lbv.x = lbv.x0 + (m.x - lbv.mid0.x); lbv.y = lbv.y0 + (m.y - lbv.mid0.y) }
        lbApply()
      } else if (e.touches.length === 1) {
        var dx = e.touches[0].clientX - lbv.sx
        var dy = e.touches[0].clientY - lbv.sy
        if (lbDist2(dx, dy) > 8) { lbv.moved = true; lbv.gesture = 'pan' }
        if (lbv.s > 1.02) {
          if (e.preventDefault) e.preventDefault()
          lbv.x = lbv.x0 + dx
          lbv.y = lbv.y0 + dy
          lbApply()
        }
      }
    }, { passive: false })
    lbEl.addEventListener('touchend', function (e) {
      if (!lbEl.classList.contains('on')) return
      var now = Date.now()
      var tap = !lbv.pinched && !lbv.moved && now - lbv.t0 < 280 && (!e.touches || e.touches.length === 0)
      if (tap) { closeLightbox(); return }
      if (e.touches && e.touches.length === 0) {
        if (lbv.pinched || lbv.moved) lbv.suppressUntil = now + 400
        lbv.pinched = false
        lbv.moved = false
        lbv.gesture = ''
        if (lbv.s < 1.05) lbReset()
      }
    }, { passive: true })
    // v76.96.0：单面直出 —— 点卡片空白处不做任何事（图片走灯箱、代码可选中）
    $('toast-undo').onclick = function () { doUndo(); $('toastbar').classList.remove('on') }
    $('btn-suspend').onclick = function (e) { e.stopPropagation(); suspend() }
    // v76.96.1：纯浏览模式的翻页键（首尾循环）
    var pv = $('btn-prev'), nx2 = $('btn-next')
    if (pv) pv.onclick = function (e) { e.stopPropagation(); go(-1) }
    if (nx2) nx2.onclick = function (e) { e.stopPropagation(); go(1) }
    var rb = document.querySelectorAll('[data-rating]')
    for (var i = 0; i < rb.length; i++) {
      rb[i].onclick = function () { rate(Number(this.getAttribute('data-rating'))) }
    }
    bindSwipe($('card-stage'))

    document.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return
      var tgt = e.target
      if (tgt && (/INPUT|TEXTAREA|SELECT/.test(tgt.tagName) || tgt.isContentEditable)) return
      var lb = $('lightbox')
      if (lb && lb.classList.contains('on')) {
        if (e.key === 'Escape') { e.preventDefault(); closeLightbox() }
        return
      }
      // v76.96.0：空格键不再翻面/打分，只保留浏览器原生的滚动行为
      if (e.key === '1' || e.key === '2' || e.key === '3') rate(Number(e.key))
      else if (e.key === 'ArrowLeft') go(-1)
      else if (e.key === 'ArrowRight') go(1)
      else if (e.key === 'Backspace') { e.preventDefault(); doUndo() }
      else if (e.key === 'Escape') { closeLightbox() }
    })

    // 极简恢复提示：只有真的有进度时才出，2 秒淡出
    if (S.logs.length) {
      setTimeout(function () { showRestoreTip('已恢复进度 · 已刷 ' + S.logs.length) }, 260)
    } else {
      setTimeout(function () { toast('每次评分都会自动保存，不怕关掉') }, 800)
    }
  })
}

const HTML_HEAD = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="format-detection" content="telephone=no">
<title>StudyReviewTool · 随身复习</title>
<style>
:root{
  /* v76.95.9：色值 1:1 对齐电脑端（style.css :root）—— 冷白底 + 靛蓝主色 */
  --fs:18px;
  --bg:#f5f6fa;--card:#ffffff;--text:#111827;--sub:#6b7280;--line:#e5e7eb;
  --primary:#4f46e5;--brand:#4f46e5;--bar-bg:#e5e7eb;
  --soft:#fafafa;--surface-2:#f8f9fc;
  --shadow:0 10px 30px -5px rgba(0,0,0,.06),0 0 0 1px rgba(0,0,0,.04);
  /* 标签胶囊：未选中白底细灰边；选中浅紫底 + 蓝紫边 + 蓝紫字（与电脑端 .mm-tagpill 同款） */
  --pill-bg:#ffffff;--pill-bd:#e5e7eb;--pill-fg:#4b5563;
  --pill-on-bg:#eef2ff;--pill-on-bd:#6366f1;--pill-on-fg:#4f46e5;
  /* 三色评分：与电脑端 --mm-*-bg/fg 逐值一致 */
  --r1:#dc2626;--r1bg:#fee2e2;--r1bd:#fecaca;
  --r2:#ea580c;--r2bg:#ffedd5;--r2bd:#fed7aa;
  --r3:#16a34a;--r3bg:#dcfce7;--r3bd:#bbf7d0;
}
/* v76.95.3：完全跟随 iPadOS 系统外观，无手动开关 */
@media (prefers-color-scheme: dark){
  :root{
    --bg:#0f1117;--card:#161922;--text:#e4e4e7;--sub:#98a2b3;--line:#2a2e3d;--bar-bg:#1e2230;
    --soft:#1a1d29;--surface-2:#1e2230;
    --shadow:0 10px 30px -5px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.05);
    --pill-bg:#1e2230;--pill-bd:#2a2e3d;--pill-fg:#c7cdd9;
    --pill-on-bg:rgba(99,102,241,.18);--pill-on-bd:#818cf8;--pill-on-fg:#a5b4fc;
    --r1:#fca5a5;--r1bg:rgba(239,68,68,.16);--r1bd:rgba(239,68,68,.34);
    --r2:#fcd34d;--r2bg:rgba(245,158,11,.16);--r2bd:rgba(245,158,11,.34);
    --r3:#6ee7b7;--r3bg:rgba(16,185,129,.16);--r3bd:rgba(16,185,129,.34);
  }
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
/* v76.95.4：全局 manipulation —— 去掉 iOS 300ms 点击延迟，并禁掉双击缩放误触 */
body,.card,.shot,#tagbar,.pill,#ratebar button,.card-face{touch-action:manipulation}
html,body{height:100%;margin:0;overflow:hidden}
body{background:var(--bg);color:var(--text);overflow-x:hidden;
  font:16px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB",sans-serif;
  -webkit-font-smoothing:antialiased;transition:background .2s,color .2s}
/* v76.95.8：主体容器拓宽到 94vw / 1360px —— iPad 8 横屏（1080）左右只留 ~24px，
   顶部统计 + 标签栏 + 卡片 + 评分栏一屏装完，外层不出现滚动条 */
.wrap{height:100%;width:min(94vw,1360px);max-width:none;margin:0 auto;display:flex;flex-direction:column;gap:10px;
  padding:calc(8px + env(safe-area-inset-top)) 0 calc(8px + env(safe-area-inset-bottom))}
.stats{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
/* v76.96.1：状态签纯只读 —— 不可点、不可聚焦，只反映「已同步 / 离线就绪」 */
.dot{flex:0 0 auto;margin-left:auto;border:1px solid var(--line);background:transparent;color:var(--sub);
  font-size:11.5px;font-weight:600;padding:4px 9px;border-radius:999px;white-space:nowrap;
  pointer-events:none;cursor:default;user-select:none;-webkit-user-select:none;
  opacity:.75;transition:opacity .2s,color .2s}
.dot.ok{color:#0f766e;border-color:rgba(15,118,110,.3);background:rgba(16,185,129,.08);opacity:1}
.dot.off{opacity:.5}
@media (prefers-color-scheme: dark){.dot.ok{color:#6EE7B7;border-color:rgba(110,231,183,.34);background:rgba(16,185,129,.14)}}
.barwrap{flex:1;display:flex;align-items:center;gap:10px;min-width:120px}
/* v76.95.9：与电脑端 .mm-progress 同高（6px）+ 同圆角 */
.bar{flex:1;height:6px;background:var(--bar-bg);border-radius:999px;overflow:hidden}
.bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#7c3aed,#a855f7);transition:width .3s}
#prog-pct{font-size:12px;color:var(--sub);font-variant-numeric:tabular-nums;min-width:34px;text-align:right}
/* v76.95.8：标签栏改「紧凑多行平铺」—— 所有分类一眼看全，右侧不再被截断半截 */
#tagbar{
  display:flex;flex-wrap:wrap;gap:8px;
  padding:2px 0 2px;
  margin:0;
}
.pill{flex:0 0 auto;border:1px solid var(--pill-bd);background:var(--pill-bg);color:var(--pill-fg);
  font-size:13px;font-weight:500;padding:5px 14px;border-radius:999px;cursor:pointer;white-space:nowrap;line-height:1.5}
/* 选中：浅紫底 + 蓝紫边 + 蓝紫字（旧版是深蓝实心白字，视觉过重） */
.pill.on{background:var(--pill-on-bg);color:var(--pill-on-fg);border-color:var(--pill-on-bd);font-weight:600}
/* 今日待复习为 0：柔化，仍可点进去看 */
.pill.is-done{opacity:.45}
/* v76.96.2：已完成分类被选中时，选中框必须完整可见（不能被 .is-done 的半透明吞掉） */
.pill.is-done.on{opacity:1;background:var(--pill-on-bg);border-color:var(--pill-on-bd);color:var(--pill-on-fg)}
/* ===== 单面卡片（v76.96.0）：没有正反面，打开即完整图文 =====
   切卡仍保留「左滑淡出 140ms → 从右 10px 淡入 180ms」的单向推进。 */
.card-stage{flex:1;min-height:0}
.card-inner{position:relative;width:100%;height:100%;will-change:opacity;
  display:flex;flex-direction:column;background:var(--card);border-radius:20px;
  box-shadow:var(--shadow);overflow:hidden}
/* 打分切卡：旧卡左滑淡出 140ms → 换内容 → 新卡从右侧 10px 淡入 180ms */
.card-inner.is-out{opacity:0;transform:translateX(-12px) scale(.99);pointer-events:none;
  transition:opacity .14s ease-in,transform .14s ease-in}
.card-inner.is-in{animation:card-swap-in .18s cubic-bezier(.22,1,.36,1) both}
@keyframes card-swap-in{from{opacity:0;transform:translateX(10px) scale(.99)}to{opacity:1;transform:none}}
/* v76.96.2：内容区 = 卡片上半部（flex:1，自身不滚，交给 .back-cols 滚），
   圆角/阴影/背景上移到 .card-inner —— 底栏才能贴齐卡片内边。 */
.card-face{position:relative;flex:1 1 auto;min-height:0;width:100%;
  display:flex;flex-direction:column;
  overflow:hidden;-webkit-overflow-scrolling:touch;
  overscroll-behavior:contain;border-radius:0;box-sizing:border-box;
  background:var(--card);box-shadow:none;padding:20px 28px 8px}
/* 卡片本体：唯一一层，内部 .back-cols 负责滚动（≥900px 且有关图时左右分栏各自滚） */
.card-body{opacity:1}
.card-face::-webkit-scrollbar{display:none}
/* v76.96.2：卡片内嵌式底栏（与电脑端一体式卡片对齐） */
.card-foot{flex:0 0 auto;border-top:1px solid var(--line);padding:14px 28px;
  background:var(--card);border-radius:0 0 20px 20px;
  display:flex;flex-direction:column;gap:10px}
/* v76.96.1：纯浏览模式（该分类今日待复习 = 0）—— 结算页已下线，底部换成翻页栏 */
#browsebar{display:none;gap:10px}
body.browse #browsebar{display:flex}
body.browse #ratebar,body.browse .subbar{display:none}
#browsebar button{flex:1;height:52px;border-radius:12px;font-size:16px;font-weight:600;cursor:pointer;
  border:1px solid var(--line);background:var(--card);color:var(--text);
  transition:transform .16s cubic-bezier(.22,1,.36,1),background .16s ease}
#browsebar button:active{transform:scale(.97);background:var(--soft)}
#browsebar button:disabled{opacity:.42;cursor:not-allowed}
/* v76.95.9：卡内日期行整体删除（顶部标签 + 进度条已足够），这里换成代码排版 */
.q{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;
  font-size:var(--fs);line-height:1.75;letter-spacing:.01em}
.a{margin-top:16px;padding-top:14px;border-top:1px dashed var(--line);color:var(--sub);
  white-space:pre-wrap;overflow-wrap:anywhere;font-size:calc(var(--fs) - 1px);line-height:1.7;display:none}
.card-body .a{display:block}
/* 代码块 / 行内代码：移植电脑端 .mm-code / .mm-code-inline */
.code-blk{display:block;margin:10px 0;padding:14px 16px;border:1px solid var(--line);
  border-radius:8px;background:var(--soft);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:15px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--text)}
.code-in{padding:2px 7px;border:1px solid var(--line);border-radius:6px;background:var(--soft);
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:16px;letter-spacing:.01em}
.shots{display:flex;flex-direction:column;gap:10px;margin-top:14px}
/* v76.95.8 原图直出：不缩放、不模糊，走浏览器最高质量重采样 */
.shot{display:block;width:100%;max-width:100%;height:auto;border-radius:12px;border:1px solid var(--line);cursor:zoom-in;
  image-rendering:-webkit-optimize-contrast;image-rendering:auto}

/* ===== 背面「左文右图」（v76.95.8）=====
   有图且视口 ≥900px（iPad 8 横屏 1080 / PC 宽屏）→ 双栏：左文右图；
   无图或竖屏（<900px）→ 单栏通栏（文字在上、图在下），阅读节奏不变。 */
.back-cols{flex:1;min-height:0;display:flex;flex-direction:column;gap:14px;overflow-y:auto;
  -webkit-overflow-scrolling:touch;overscroll-behavior:contain}
.back-left{min-width:0}
.back-right{min-width:0}
.back-right .shots{margin-top:0}
@media (min-width:900px){
  .card-body.has-shots .back-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.08fr);
    gap:24px;align-items:start;overflow:hidden;flex:1;min-height:0}
  .card-body.has-shots .back-left,
  .card-body.has-shots .back-right{max-height:100%;overflow-y:auto;-webkit-overflow-scrolling:touch;
    overscroll-behavior:contain;padding-right:4px}
  .card-body.has-shots .back-left::-webkit-scrollbar,
  .card-body.has-shots .back-right::-webkit-scrollbar{width:0;display:none}
}
/* 正面不挂图；背面才出现，所以这里不用再处理「正面隐藏」 */
.ratedmark{display:inline-block;margin-bottom:10px;font-size:12px;font-weight:700;color:var(--pill-fg);
  background:var(--pill-bg);border:1px solid var(--pill-bd);border-radius:999px;padding:3px 10px}
/* v76.95.6：正面不再有底部提示条 —— 整块卡片舞台都可以点击翻面 */
.empty{margin:auto;text-align:center;color:var(--sub);font-size:18px;line-height:2;padding:40px 0}
.empty span{font-size:14px}
/* v76.96.0：不需要翻面 → 评分栏常驻；只有进纯浏览模式（body.browse）才让位给翻页栏 */
#ratebar{display:flex;gap:10px}
body.browse #ratebar{display:none}
#ratebar button{flex:1;height:54px;border-radius:14px;font-size:16px;font-weight:600;cursor:pointer;
  border:1px solid transparent;transition:transform .16s cubic-bezier(.22,1,.36,1),filter .16s ease}
#ratebar button:active{transform:scale(.97)}
.r1{background:var(--r1bg);color:var(--r1);border-color:var(--r1bd)!important}
.r2{background:var(--r2bg);color:var(--r2);border-color:var(--r2bd)!important}
.r3{background:var(--r3bg);color:var(--r3);border-color:var(--r3bd)!important}
.subbar{display:flex;align-items:center;justify-content:center;gap:12px}
body.browse .subbar{display:none}
.subbar>button{height:34px;padding:0 16px;border-radius:10px;font-size:12.5px;font-weight:600;cursor:pointer;
  border:1px solid var(--line);background:transparent;color:var(--sub);opacity:.85}
/* v76.95.8：底部 X / N 计数已删（顶部统计栏是唯一口径）*/
#lightbox{position:fixed;inset:0;background:rgba(0,0,0,.94);display:none;z-index:120;padding:0;touch-action:none}
#lightbox.on{display:block}
.lb-stage{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden}
#lb-img{max-width:100%;max-height:100%;object-fit:contain;transform-origin:center center;
  will-change:transform;touch-action:none;transition:none;user-select:none;-webkit-user-select:none}
.lb-close{position:absolute;top:calc(10px + env(safe-area-inset-top));right:12px;width:40px;height:40px;
  border-radius:50%;border:none;background:rgba(255,255,255,.16);color:#fff;font-size:17px;line-height:1;
  cursor:pointer;z-index:2}
#probe-hint{font-size:12.5px;color:var(--sub);min-height:18px;margin:-2px 0 8px}
#restoretip{position:fixed;left:50%;top:calc(10px + env(safe-area-inset-top));transform:translate(-50%,-160%);
  background:rgba(23,23,30,.86);color:#fff;font-size:13px;font-weight:600;letter-spacing:.01em;
  padding:7px 16px;border-radius:999px;z-index:210;pointer-events:none;white-space:nowrap;
  opacity:0;transition:transform .34s cubic-bezier(.2,.8,.2,1),opacity .34s ease;box-shadow:0 8px 22px rgba(0,0,0,.2)}
#restoretip.on{transform:translate(-50%,0);opacity:1}
@media (prefers-color-scheme: dark){#restoretip{background:rgba(232,236,244,.92);color:#12161F}}
#toastbar{position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom));transform:translate(-50%,160%);
  display:flex;align-items:center;gap:12px;background:rgba(23,23,30,.94);color:#fff;
  padding:11px 16px;border-radius:14px;font-size:13.5px;font-weight:600;z-index:200;
  transition:transform .28s cubic-bezier(.2,.8,.2,1);max-width:min(92vw,560px);box-shadow:0 10px 30px rgba(0,0,0,.3)}
#toastbar.on{transform:translate(-50%,0)}
#toast-undo{display:none;border:1px solid rgba(255,255,255,.4);background:transparent;color:#fff;
  font-size:13px;font-weight:700;padding:5px 12px;border-radius:9px;cursor:pointer;white-space:nowrap}
@media(max-width:560px){
  .wrap{padding-left:10px;padding-right:10px;gap:8px}
  .card{padding:16px 15px 6px;border-radius:15px}
  .fliphint{margin-left:-15px;margin-right:-15px;padding-left:15px;padding-right:15px}
  .nav{width:24px;font-size:22px}
  #ratebar button{height:52px;font-size:15px}
}
</style>
</head>
<body>
<div id="restoretip" role="status" aria-live="polite"></div>
<div class="wrap">
  <!-- v76.95.9：顶部只留一条进度条 + 百分比（三项文字指标已下线），最右保留同步状态签 -->
  <div class="stats">
    <div class="barwrap"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i id="prog"></i></div><span id="prog-pct">0%</span></div>
    <!-- v76.96.1：同步状态签纯只读（同 Wi-Fi 自动回传照旧静默跑），点击不再弹任何窗口 -->
    <span id="sync-dot" class="dot" role="status" aria-live="polite">离线就绪</span>
  </div>
  <div id="tagbar"></div>
  <!-- v76.96.0：单面直出 —— 打开即完整图文（有图左文右图 / 无图通栏），没有正反面 -->
  <!-- v76.96.2：卡片内嵌式底栏 —— 评分栏 / 不再复习 / 翻页栏都在白卡内部底边，
       与电脑端一体式大卡片 1:1 对齐；上方内容区独立滚动，底栏固定不滚 -->
  <div id="card-stage" class="card-stage">
    <div id="card-inner" class="card-inner">
      <div id="card-body" class="card-face card-body"></div>
      <div id="card-foot" class="card-foot">
        <div id="ratebar">
          <button class="r1" data-rating="1">忘记</button>
          <button class="r2" data-rating="2">模糊</button>
          <button class="r3" data-rating="3">掌握</button>
        </div>
        <div class="subbar">
          <button id="btn-suspend">不再复习</button>
        </div>
        <div id="browsebar">
          <button id="btn-prev" type="button">上一张</button>
          <button id="btn-next" type="button">下一张</button>
        </div>
      </div>
    </div>
  </div>
</div>
<div id="lightbox"></div>
<div id="toastbar"><span id="toast-text"></span><button id="toast-undo">撤销</button></div>
<script id="srt-embedded-logs" type="application/json">[]</script>
<script id="srt-embedded-cursor" type="application/json">null</script>
</body></html>`

/**
 * 生成单文件随身复习包。
 * @param {{cards:Array}} data listOfflineReviewCards() 的结果
 * @param {{imagesDir:string, lanEndpoints?:Array<{host:string,port:number}>, lanToken?:string}} opt
 * @returns {{html:string, bytes:number, stats:object}}
 */
export function buildOfflinePack(data, opt = {}) {
  const imagesDir = opt.imagesDir
  const cache = new Map()
  const stats = { cards: 0, images: 0, imagesMissing: 0, rawImageBytes: 0, outImageBytes: 0 }
  const cards = (data && data.cards ? data.cards : []).map((c) => {
    const imgs = []
    for (const name of c.images || []) {
      if (!cache.has(name)) {
        const r = readImageDataUrl(path.join(imagesDir, name))
        cache.set(name, r.dataUrl)
        if (r.dataUrl) { stats.images++; stats.rawImageBytes += r.rawBytes; stats.outImageBytes += r.outBytes }
        else stats.imagesMissing++
      }
      const hit = cache.get(name)
      if (hit) imgs.push(hit)
    }
    return {
      id: c.id, recordDate: c.recordDate, content: c.content, summary: c.summary,
      category: c.category, tag: c.tag, reviewCount: c.reviewCount,
      repetition: c.repetition, intervalDays: c.intervalDays, dueDate: c.dueDate,
      images: imgs
    }
  })
  stats.cards = cards.length
  const payload = {
    v: 2,
    app: 'StudyReviewTool',
    generatedAt: new Date().toISOString(),
    cards,
    tags: buildTagIndex(cards)
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c')
  // v76.95.3：把宿主机当前局域网地址 + 端口 + 长效 token 一起固化进包，
  // 页面打开/评分后就能静默回传，用户不用填 IP 也不用点按钮。
  const lan = {
    endpoints: Array.isArray(opt.lanEndpoints) ? opt.lanEndpoints.filter((e) => e && e.host) : [],
    token: String(opt.lanToken || '')
  }
  const lanJson = JSON.stringify(lan).replace(/</g, '\\u003c')
  const html =
    HTML_HEAD.replace('</body></html>', () =>
      '<script>window.__SRT_DATA__=' + json + ';window.__SRT_LAN__=' + lanJson + ';(' +
        clientRuntime.toString() + ')();</script></body></html>')
  return { html, bytes: Buffer.byteLength(html, 'utf8'), stats }
}

/** 默认落盘路径：当前用户桌面（跨平台） */
export const DESKTOP_PACK_PATH = path.join(os.homedir(), 'Desktop', 'StudyReview_Offline_Review.html')
