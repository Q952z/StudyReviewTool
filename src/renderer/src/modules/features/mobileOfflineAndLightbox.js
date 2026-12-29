// ============================================================================
// src/renderer/src/modules/features/mobileOfflineAndLightbox.js
// 手机端离线草稿自动补发队列、内置灯箱手势/滚轮与展示区划选智能脱选
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { isHttpMode } from '../../api.js'
import { t, isEnglish } from '../../i18n.js'
import { straightenQuotes } from '../../mindmap.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'
import {
  $,
  showToast,
  hide
} from '../core/domUtils.js'

export function createMobileOfflineAndLightboxModule(ctx) {
  void appState; void callAction; void bus

function openLightbox(src, el) {
  const list = collectViewerGroup(src, el)
  const i = Math.max(0, list.indexOf(src))
  window.__lbViewer.open(list, i)
}

window.openLightbox = openLightbox

function collectViewerGroup(src, el) {
  const SINGLE = [src]
  if (!el || typeof el.closest !== 'function') return SINGLE
  const box =
    el.closest('.record-images') ||
    el.closest('#image-thumbs') ||
    el.closest('#edit-record-thumbs') ||
    el.closest('.offline-card') ||
    el.closest('.mm-card') ||
    // 离线暂存卡的图片是直接挂在卡片 div 上的（没有 .record-images 包裹层）
    el.closest('.ms-offline-item') ||
    null
  const root = box || (el.parentElement && el.parentElement.querySelectorAll('img').length > 1 ? el.parentElement : null)
  if (!root) return SINGLE
  const all = [...root.querySelectorAll('img')].map((x) => x.src).filter(Boolean)
  return all.length ? all : SINGLE
}

function initLightboxPointerGuard(boxEl) {
  const lbPointer = {
    hasDown: false,
    downTarget: null,
    downX: 0,
    downY: 0,
    movedDist: 0,
    startedOnBackdrop: false,
    hadSelectionOnDown: false,
    lastTextSelectAt: 0
  }
  const resetLbPointer = () => {
    lbPointer.hasDown = false
    lbPointer.downTarget = null
    lbPointer.downX = 0
    lbPointer.downY = 0
    lbPointer.movedDist = 0
    lbPointer.startedOnBackdrop = false
    lbPointer.hadSelectionOnDown = false
  }
  window.__lbResetPointerState = () => {
    resetLbPointer()
    lbPointer.lastTextSelectAt = 0
  }

  const isPureBackdropTarget = (target) => {
    const scrollerEl = document.getElementById('lb-scroller')
    const stageEl = document.getElementById('lb-stage')
    return target === boxEl || target === scrollerEl || target === stageEl
  }

  const hasLightboxActiveSelection = () => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !String(sel)) return false
    return (
      (sel.anchorNode && boxEl.contains(sel.anchorNode)) ||
      (sel.focusNode && boxEl.contains(sel.focusNode))
    )
  }

  boxEl.addEventListener('mousedown', (e) => {
    if (boxEl.classList.contains('hidden')) return
    lbPointer.hasDown = true
    lbPointer.downTarget = e.target
    lbPointer.downX = e.clientX
    lbPointer.downY = e.clientY
    lbPointer.movedDist = 0
    lbPointer.hadSelectionOnDown = hasLightboxActiveSelection()
    const inInteractive = Boolean(e.target && e.target.closest && e.target.closest('.lb-livetext, img, .lb-nav, .lb-hud'))
    lbPointer.startedOnBackdrop = isPureBackdropTarget(e.target) && !inInteractive
    if (e.target && e.target.closest && e.target.closest('.lb-livetext')) {
      lbPointer.lastTextSelectAt = Date.now()
    }
  }, true)

  window.addEventListener('mousemove', (e) => {
    if (!lbPointer.hasDown || boxEl.classList.contains('hidden')) return
    const dist = Math.hypot(e.clientX - lbPointer.downX, e.clientY - lbPointer.downY)
    if (dist > lbPointer.movedDist) lbPointer.movedDist = dist
  }, true)

  window.addEventListener('mouseup', (e) => {
    if (!lbPointer.hasDown || boxEl.classList.contains('hidden')) return
    const dist = Math.hypot(e.clientX - lbPointer.downX, e.clientY - lbPointer.downY)
    if (dist > lbPointer.movedDist) lbPointer.movedDist = dist
    const startedInLive = Boolean(lbPointer.downTarget && lbPointer.downTarget.closest && lbPointer.downTarget.closest('.lb-livetext'))
    if (startedInLive || hasLightboxActiveSelection()) {
      lbPointer.lastTextSelectAt = Date.now()
    }
  }, true)

  document.addEventListener('selectionchange', () => {
    if (boxEl.classList.contains('hidden')) return
    if (hasLightboxActiveSelection()) {
      lbPointer.lastTextSelectAt = Date.now()
    }
  })

  return {
    shouldCloseOnClick(e) {
      const snap = {
        hasDown: lbPointer.hasDown,
        movedDist: lbPointer.movedDist,
        startedOnBackdrop: lbPointer.startedOnBackdrop,
        hadSelectionOnDown: lbPointer.hadSelectionOnDown,
        lastTextSelectAt: lbPointer.lastTextSelectAt
      }
      resetLbPointer()
      if (e.target.closest && e.target.closest('.lb-nav, .lb-hud')) return false
      const startedOnBackdrop = snap.hasDown ? snap.startedOnBackdrop : isPureBackdropTarget(e.target)
      if (!startedOnBackdrop || snap.movedDist > 5) return false
      if (hasLightboxActiveSelection() || snap.hadSelectionOnDown) {
        try { window.getSelection().removeAllRanges() } catch {}
        lbPointer.lastTextSelectAt = 0
        return false
      }
      if (Date.now() - Math.max(window.__lbDragAt || 0, snap.lastTextSelectAt) < 280) return false
      return true
    }
  }
}

function bindLightbox() {
  if (bindLightbox.bound) return
  bindLightbox.bound = true
  const boxEl = document.getElementById('lightbox')
  if (!boxEl) return
  const lbGuard = initLightboxPointerGuard(boxEl)
  // ① 遮罩点击（v1.0 L1 + v1.0 零误关状态机）
  boxEl.addEventListener('click', (e) => {
    if (!lbGuard.shouldCloseOnClick(e)) return
    const scrollerEl = document.getElementById('lb-scroller')
    const stageEl = document.getElementById('lb-stage')
    if (e.target === boxEl || e.target === scrollerEl || e.target === stageEl) {
      window.__lbViewer.close()
    }
  })
  // ② 键盘兜底：Esc 关闭（主缩放/翻页/平移快捷键由 __lbViewer 捕获阶段统一接管）
  document.addEventListener('keydown', (e) => {
    const box = $('#lightbox')
    if (!box || box.classList.contains('hidden')) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      window.__lbViewer.close()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      e.stopPropagation()
      window.__lbViewer.prev()
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      window.__lbViewer.next()
    }
  })
}

const OFFLINE_Q_KEY = 'srt_offline_queue'

const OFFLINE_BLOB_DB = 'srt_offline_blobs'

const OFFLINE_BLOB_STORE = 'blobs'

const OFFLINE_DB = 'srt_offline'

const OFFLINE_STORE = 'offline_notes_queue'

let offlineMigrated = false

function offlineReadQueue() {
  try {
    const raw = localStorage.getItem(OFFLINE_Q_KEY)
    const arr = raw ? JSON.parse(raw) : []
    if (!Array.isArray(arr)) return []
    return arr.filter((x) => x && typeof x === 'object' && x.id)
  } catch {
    return [] // 隐私模式 / 内容损坏 → 当作空队列，绝不让读取异常打断主流程
  }
}

function offlineWriteQueue(list) {
  try {
    localStorage.setItem(OFFLINE_Q_KEY, JSON.stringify(list))
    return true
  } catch {
    try {
      const slim = list.map((n) => ({
        ...n,
        imageKeys: [],
        imageDropped: (n.imageKeys || []).length || n.imageDropped || 0
      }))
      localStorage.setItem(OFFLINE_Q_KEY, JSON.stringify(slim))
      return true
    } catch {
      return false
    }
  }
}

function offlineBlobDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no-idb'))
    const req = indexedDB.open(OFFLINE_BLOB_DB, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(OFFLINE_BLOB_STORE)) {
        req.result.createObjectStore(OFFLINE_BLOB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('blob-db-open-fail'))
  })
}

async function offlineBlobPut(key, dataUrl) {
  const db = await offlineBlobDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_BLOB_STORE, 'readwrite')
    tx.objectStore(OFFLINE_BLOB_STORE).put(dataUrl, key)
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => reject(tx.error)
  })
}

async function offlineBlobGet(key) {
  try {
    const db = await offlineBlobDb()
    return await new Promise((resolve) => {
      const req = db.transaction(OFFLINE_BLOB_STORE, 'readonly').objectStore(OFFLINE_BLOB_STORE).get(key)
      req.onsuccess = () => resolve(req.result || '')
      req.onerror = () => resolve('')
    })
  } catch {
    return ''
  }
}

async function offlineBlobDelete(keys) {
  if (!keys || !keys.length) return
  try {
    const db = await offlineBlobDb()
    await new Promise((resolve) => {
      const tx = db.transaction(OFFLINE_BLOB_STORE, 'readwrite')
      const store = tx.objectStore(OFFLINE_BLOB_STORE)
      for (const k of keys) store.delete(k)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    })
  } catch { /* 桶清理失败不影响队列本身（下次写入会覆盖同名 key） */ }
}

async function offlineNoteImages(note) {
  const keys = Array.isArray(note.imageKeys) ? note.imageKeys : []
  const out = []
  for (const k of keys) {
    const d = await offlineBlobGet(k)
    if (d) out.push(d)
  }
  return out
}

function legacyOfflineAll() {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve([])
      const req = indexedDB.open(OFFLINE_DB, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(OFFLINE_STORE)) {
          req.result.createObjectStore(OFFLINE_STORE, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => {
        try {
          const r = req.result.transaction(OFFLINE_STORE, 'readonly').objectStore(OFFLINE_STORE).getAll()
          r.onsuccess = () => resolve(r.result || [])
          r.onerror = () => resolve([])
        } catch { resolve([]) }
      }
      req.onerror = () => resolve([])
    } catch { resolve([]) }
  })
}

async function offlineMigrateLegacy() {
  if (offlineMigrated) return
  offlineMigrated = true
  let legacy = []
  try { legacy = await legacyOfflineAll() } catch { return }
  if (!legacy.length) return
  const list = offlineReadQueue()
  const existing = new Set(list.map((x) => x.id))
  let moved = 0
  for (const n of legacy) {
    if (!n || !n.id || existing.has(n.id)) continue
    const item = {
      id: n.id,
      created_at: n.created_at || new Date().toISOString(),
      date: n.date || '',
      title: n.title || '',
      content: n.content || '',
      category: n.category || '',
      tag: n.tag || '',
      imageCount: (n.images || []).length,
      imageKeys: []
    }
    if ((n.images || []).length) {
      item.imageKeys = n.images.map((_, i) => `${n.id}#${i}`)
      for (let i = 0; i < n.images.length; i++) {
        try { await offlineBlobPut(item.imageKeys[i], n.images[i]) } catch { /* 单图搬不过去就少张图 */ }
      }
    }
    list.push(item)
    existing.add(n.id)
    moved++
  }
  if (moved) {
    offlineWriteQueue(list)
    console.log(`[offline] 已从 v76.14 旧队列迁移 ${moved} 条未同步笔记`)
  }
}

async function offlineEnqueueNote(note) {
  try {
    await offlineMigrateLegacy()
    const id = crypto.randomUUID ? crypto.randomUUID() : `n_${Date.now()}_${Math.random().toString(36).slice(2)}`
    const imgs = (note.images || []).filter((d) => typeof d === 'string' && d)
    const item = {
      id,
      created_at: new Date().toISOString(),
      date: note.date || ctx.currentDate,
      title: String(note.title || ''),
      content: String(note.content || ''),
      category: String(note.category || ''),
      tag: String(note.tag || ''),
      imageCount: imgs.length,
      imageKeys: []
    }
    // 图片进 IDB 桶；桶不可用（隐私模式等）只是"这条没图"，文字照样入队
    if (imgs.length) {
      const stored = []
      for (let i = 0; i < imgs.length; i++) {
        const key = `${id}#${i}`
        try { await offlineBlobPut(key, imgs[i]); stored.push(key) } catch { /* 该图放弃 */ }
      }
      item.imageKeys = stored
      item.imageDropped = imgs.length - stored.length
    }
    const list = offlineReadQueue()
    // 幂等去重（v76.28）：失败时输入框是**保留**的，用户很可能因为"字还在"而再点一次保存
    // —— 同一日期 + 同一段正文不重复入队，避免联网后写进两条一模一样的记录。
    // （用户真想记两条相同内容，清空输入框重写即可 —— 那种情况极罕见，而手滑重复很常见。）
    if (list.some((n) => String(n.content || '') === item.content && String(n.date || '') === item.date)) {
      return true
    }
    list.push(item)
    const ok = offlineWriteQueue(list)
    if (ok) await renderOfflineCards()
    return ok
  } catch (err) {
    console.error('[offline] 入队失败：', err)
    return false
  }
}

async function offlineAllNotes() {
  await offlineMigrateLegacy()
  return offlineReadQueue().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
}

async function offlineDeleteNote(id) {
  const note = offlineReadQueue().find((n) => n.id === id) || null
  offlineWriteQueue(offlineReadQueue().filter((n) => n.id !== id))
  try { await offlineBlobDelete(note && note.imageKeys) } catch { /* 忽略 */ }
}

let offlineListOb = null

async function renderOfflineCards() {
  if (!isHttpMode) return
  const list = $('#records-list')
  if (!list) return
  let notes = []
  try { notes = await offlineAllNotes() } catch { return }
  offlineListOb?.disconnect()
  try {
    list.querySelectorAll('.offline-pending-card').forEach((el) => el.remove())
    for (const note of notes) {
      const item = document.createElement('div')
      item.className = 'record-item offline-pending-card'
      const head = document.createElement('div')
      head.className = 'record-head'
      const badge = document.createElement('span')
      badge.className = 'record-pending-badge'
      badge.textContent = t('today.pendingSyncBadge')
      head.appendChild(badge)
      const content = document.createElement('div')
      content.className = 'record-content'
      content.replaceChildren(ctx.richFragment(straightenQuotes(note.content), ''))
      item.appendChild(head)
      item.appendChild(content)
      // 图片是异步从 IDB 桶取的（localStorage 里只有引用 key，不放大对象）
      if (note.imageCount > 0) {
        const dataUrls = await offlineNoteImages(note)
        for (const d of dataUrls) {
          const img = document.createElement('img')
          img.className = 'record-image rec-img'
          img.src = d
          img.loading = 'lazy'
          img.decoding = 'async'
          img.addEventListener('click', () => openLightbox(d, img))
          item.appendChild(img)
        }
        if (!dataUrls.length && note.imageDropped) {
          const warn = document.createElement('div')
          warn.className = 'ms-note'
          warn.textContent = t('today.pendingSyncDropWarn', { n: note.imageDropped })
          item.appendChild(warn)
        }
      }
      const stamp = document.createElement('div')
      stamp.className = 'ms-note'
      stamp.textContent = t('today.pendingSyncStamp', { time: String(note.created_at || '').slice(0, 19).replace('T', ' ') })
      item.appendChild(stamp)
      list.insertBefore(item, list.firstChild)
    }
  } finally {
    if (offlineListOb && list.isConnected) {
      offlineListOb.observe(list, { childList: true })
    }
  }
}

let offlineSyncing = false

async function offlineSyncNow() {
  if ((!isHttpMode && !window.__offlineForceOnce) || offlineSyncing) return
  offlineSyncing = true
  try {
    // 连通性探测：手机 http 页面走同源 /api/health；
    // v76.14 修正：桌面 file:// 后门路径的跨源 fetch 会被 Chromium 直接阻断
    //（opaque origin，Failed to fetch）→ 改走 IPC getMobileStatus 探测。
    let alive = false
    if (isHttpMode) {
      const ping = await fetch('/api/health', { signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined })
      alive = ping.ok
    } else {
      try {
        const st = await window.api.getMobileStatus()
        alive = !!(st && st.ok && st.data && st.data.running)
      } catch { alive = false }
    }
    if (!alive) return
    const notes = await offlineAllNotes()
    if (!notes.length) return
    let synced = 0
    let lastContent = ''
    for (const note of notes) {
      try {
        // 图片先落盘换正式 filename（⚠️ invoke 返回 {ok,data} 信封 —— v76.14 首版
        // 直接读 r.filename 恒 undefined，图片全部静默丢失，核验抓到）
        const dataUrls = await offlineNoteImages(note)
        const filenames = []
        for (const dataUrl of dataUrls) {
          try {
            const r = await ctx.invoke('saveImage', dataUrl)
            const fn = r && r.data ? r.data.filename : r && r.filename
            if (fn) filenames.push(fn)
          } catch (e) { console.error('[offline] 单图同步失败:', e && e.message) }
        }
        const r = await ctx.invoke('saveRecord', {
          date: note.date || ctx.currentDate,
          content: note.content || '',
          summary: '', points: [], rawResponse: '', aiProvider: 'mobile-offline',
          // ⚠️ v76.28：补上离线期间一起保住的分类 / 标签。
          //    字段名必须是 camelCase —— `record:save` 读的是 payload.manualCategory / .manualTag，
          //    传 snake_case **不报错但静默落空串**（本项目已踩过这个坑）。
          manualCategory: note.category || '',
          manualTag: note.tag || '',
          images: filenames, files: []
        })
        if (r && r.ok !== false) {
          await offlineDeleteNote(note.id)
          synced++
          lastContent = String(note.content || '').trim()
        }
      } catch { /* 本条失败 → 留在队列下轮再试（升序保序） */ }
    }
    if (synced > 0) {
      // 补发成功 → 这时才清空输入框（记录已真入库，输入框里那份成了重复源）。
      // ⚠️ 只在「输入框内容 === 刚同步那条的正文」时才清 —— 否则会误清用户离线期间新写的草稿。
      const box = $('#input-text')
      if (box && lastContent && box.value.trim() === lastContent) {
        box.value = ''
        try { localStorage.removeItem(ctx.draftKey()) } catch { /* 忽略 */ }
        ctx.draftDirty = false
      }
      // v76.43：离线补发的记录已入库 → 主视图与导图必须跟着长出来
      //   （刻意见不调 loadDay：它会 restoreDraft，可能覆盖用户正在写的草稿，
      //    与手机端静默刷新同一套"只重绘、不碰输入区"的策略）
      await ctx.refreshDayViewsAfterExternalWrite()
      showToast(t('today.offlineSyncedToast', { count: synced > 1 ? t('today.offlineSyncedCount', { n: synced }) : '' }), 3200)
    }
    renderOfflineCards()
  } catch { /* 连不通 = 仍离线，静默 */ }
  finally { offlineSyncing = false }
}

let autoReloadedForSw = false

let offlinePingTimer = 0

function offlineStartPinger() {
  if (!isHttpMode) return
  clearInterval(offlinePingTimer)
  offlinePingTimer = setInterval(async () => {
    if (!isHttpMode || document.hidden) return
    if (offlineReadQueue().length === 0) return
    try {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = ctl ? setTimeout(() => ctl.abort(), 3000) : null
      const res = await fetch('/api/health', { signal: ctl ? ctl.signal : undefined })
      if (timer) clearTimeout(timer)
      if (res && res.ok) offlineSyncNow()
    } catch { /* 仍离线，静默等下一轮 */ }
  }, 5000)
}

if (isHttpMode) {
  // 注册离线 Service Worker：脱离电脑 Wi-Fi / 电脑关机时页面仍可秒开
  // v76.24 ⛔ `updateViaCache:'none'` —— 必须要求浏览器每次**绕过 HTTP 缓存**重新拉 sw.js，
  //   否则一个被 Safari 缓存住的旧 SW 会带着旧的 stale-while-revalidate 逻辑继续回旧副本，
  //   服务端改了 Cache-Control 也救不回来（这正是「无痕模式刷新仍是旧页面」的帮凶之一）。
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        // 只有已经被旧 SW 接管过才需要「接管 + 刷新一次」；
        // 首次安装时 controller 为空，此时 reload 毫无必要（会让人感觉页面闪一下）。
        if (!navigator.serviceWorker.controller) return
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing
          if (!worker) return
          worker.addEventListener('statechange', () => {
            if (worker.state !== 'installed') return
            if (!navigator.serviceWorker.controller) return
            worker.postMessage({ type: 'SKIP_WAITING' })
            if (!autoReloadedForSw) {
              autoReloadedForSw = true
              setTimeout(() => window.location.reload(), 200)
            }
          })
        })
        reg.update().catch(() => {})
      })
      .catch(() => { /* 非 https/离线首次注册失败时静默 */ })
  }
  // v76.28 多通道自动补发（需求指定的三重触发器 + 一个兜底轮询）：
  //   ① online           —— 网络恢复
  //   ② visibilitychange —— 切回前台
  //   ③ pageshow         —— 从 bfcache / 后台恢复（iOS Safari 切回来常常只发这个，不发 ②）
  //   ④ 5s 轻量 ping     —— 前台探活，探通即补发
  window.addEventListener('online', () => offlineSyncNow())
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) offlineSyncNow()
  })
  window.addEventListener('pageshow', () => offlineSyncNow())
  // 保留 15s 兜底轮询：三重事件在某些浏览器 / 系统省电模式下可能一个都不触发
  setInterval(() => offlineSyncNow(), 15000)
  offlineStartPinger()
  // 记录列表每次重绘后补挂「待同步」卡（v76.90：复用顶层 offlineListOb 句柄，配合防自激锁）
  offlineListOb = new MutationObserver(() => renderOfflineCards())
  const offlineListBox = document.getElementById('records-list')
  if (offlineListBox) {
    offlineListOb.observe(offlineListBox, { childList: true })
    offlineSyncNow()
  }
  // 复习卡图片（如代码截图）接入看图器
  const memView = document.getElementById('view-memory')
  memView?.addEventListener('click', (e) => {
    const img = e.target.closest('img')
    if (img && img.src) openLightbox(img.src, img)
  })
}

window.__offlineSyncNow = () => offlineSyncNow()

window.__offlineEnqueueNote = offlineEnqueueNote

window.__offlineAllNotes = offlineAllNotes

window.__offlineReadQueue = offlineReadQueue

// ---- v76.48 长图查看器（直接滚轮缩放 + 真可读视口 + 高对比切换钮 + 单键秒退）----
// v76.47 → v76.48 关键修正：
//   ① 滚轮**直接缩放**（废除 Ctrl+滚轮；0.5~5.0x，以指针为锚点）；
//   ② 超长竖图绝不被压条：废掉全部 max-height / flex 压缩，宽 = min(自然宽, 88% 视口)，
//      高按原图比例自然撑开；flex + margin:auto 让矮图正中、高图顶对齐可滚；
//   ③ 长图浏览靠**按住拖拽平移**（左键非选字区 / 中键，任意缩放级别可用）；
//   ④ 除 Ctrl 组合键外任意单键（A-Z/0-9/Space/Enter/Esc）或点黑边 = 秒退。
// 实况文本（Live Text）与 Ctrl+C 双模复制保持（划定文本复制后自动清选区，消除残留蓝框）。
;

(() => {
  const box = document.getElementById('lightbox')
  const img = document.getElementById('lightbox-img')
  const scroller = document.getElementById('lb-scroller')
  const stage = document.getElementById('lb-stage')
  const live = document.getElementById('lb-livetext')
  const toastEl = document.getElementById('lb-toast')
  if (!box || !img || !scroller || !stage) return
  const prevBtn = document.getElementById('lb-prev')
  const nextBtn = document.getElementById('lb-next')
  const counter = document.getElementById('lb-counter')

  const MIN_SCALE = 1
  const MAX_SCALE = 2.5
  const AUTO_RESET_SNAP = 1.03 // 往回缩小至基准附近自动吸附复位回 1.0 并居中
  const PAN_PAD = 12
  const FIT_RATIO = 0.95   // v1.0：极致利用视口 95% 空间，四周仅留轻巧边缘关闭热区
  const LONG_ASPECT = 1.25 // v1.0：竖长图阈值下调至 1.25（精确覆盖 YAML/代码竖图），默认顶对齐适宽阅读
  const SMALL_UPSCALE_MAX = 1.6 // 小尺寸原图柔和等比放大上限（不超过可用视口 95%）
  const DBL_SCALE = 2
  const WHEEL_ZOOM_SPEED = 0.00095 // 归一化指数平滑缩放：普通鼠标单格约 10%~11.5%
  const OCR_DEBOUNCE = 150
  const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock'])

  let list = []
  let idx = 0
  let scale = 1
  let tx = 0
  let ty = 0
  let baseW = 0
  let baseH = 0
  let initialFitW = 0
  let stageLeft = 0
  let stageTop = 0
  let stageW = 0
  let stageH = 0
  let viewMode = 'fit-screen' // 'fit-width' | 'fit-screen' | 'custom'
  let activeBaseMode = 'fit-screen' // 最近一次选择的基准模式（用于自动复位与按钮高亮恢复）
  let defaultMode = 'fit-screen'
  let toastTimer = 0
  let toastHideTimer = 0
  let hudActiveTimer = 0
  let ocrSeq = 0
  let lastLiveLines = 0   // v76.49：最近一次 OCR 渲染的行数（核验钩子用）
  const ocrCache = new Map()
  const OCR_CACHE_VER = '::v2'
  // v1.0：本次运行期单图缩放倍率与视口位置内存记忆（重启归零，首帧零闪烁还原）
  const viewStateMap = new Map()
  const LB_HOVER_THUMB_SELECTOR = 'img.mm-image, .record-images img, #image-thumbs img, #edit-record-thumbs img, .mm-images img, .trash-thumb, .trash-record-thumbs img, .offline-card img'

  const getViewStateKey = (rawSrc) => {
    const s = String(rawSrc || '').trim()
    if (!s) return ''
    if (s.startsWith('data:')) return 'data:' + s.length + ':' + s.slice(0, 64) + ':' + s.slice(-32)
    if (/^appimg:/i.test(s)) {
      const cleaned = s.replace(/^appimg:\/+/i, '').split(/[?#]/)[0].replace(/\/+$/, '')
      try { return 'appimg:' + decodeURIComponent(cleaned) } catch { return 'appimg:' + cleaned }
    }
    try {
      const u = new URL(s, window.location.href)
      return u.origin + u.pathname + u.search
    } catch {
      return s
    }
  }

  const saveCurrentViewState = () => {
    const curSrc = img.getAttribute('src')
    if (!curSrc || !baseW || !baseH) return
    const key = getViewStateKey(curSrc)
    if (!key) return
    viewStateMap.set(key, {
      activeBaseMode,
      viewMode,
      scale,
      tx,
      ty
    })
  }

  const call = async (method, ...args) => {
    const res = await window.api[method](...args)
    if (!res || res.ok === false) throw new Error((res && res.error) || t('common.ipcFailed'))
    return res.data
  }

  const isSvgSrc = (s) => /\.svg(?:[?#]|$)|^data:image\/svg\+xml/i.test(String(s || ''))

  // ---------------- v1.0 + v1.0 右上角极简双钮切换（仅保留「适宽 / 整图」，0 改 index.html） ----------------
  let hudEl = document.getElementById('lb-hud')
  if (!hudEl) {
    hudEl = document.createElement('div')
    hudEl.id = 'lb-hud'
    hudEl.className = 'lb-hud'
    box.appendChild(hudEl)
  }
  hudEl.innerHTML =
    '<button type="button" class="lb-hud-btn" data-lb-mode="fit-width">适宽</button>' +
    '<button type="button" class="lb-hud-btn" data-lb-mode="fit-screen">整图</button>'
  const hudModeBtns = [...hudEl.querySelectorAll('[data-lb-mode]')]

  const refreshHudLocale = () => {
    const en = typeof isEnglish === 'function' && isEnglish()
    const labels = en
      ? { 'fit-width': 'Fit W', 'fit-screen': 'Fit' }
      : { 'fit-width': '适宽', 'fit-screen': '整图' }
    for (const btn of hudModeBtns) {
      const m = btn.dataset.lbMode
      if (labels[m]) btn.textContent = labels[m]
    }
  }

  const pulseHud = () => {
    if (!hudEl) return
    hudEl.classList.add('is-active-hud')
    clearTimeout(hudActiveTimer)
    hudActiveTimer = setTimeout(() => {
      hudEl.classList.remove('is-active-hud')
    }, 1000)
  }

  const syncHudState = () => {
    const active = viewMode === 'custom' ? '' : viewMode
    for (const btn of hudModeBtns) {
      btn.classList.toggle('is-on', btn.dataset.lbMode === active)
    }
  }

  const cacheStageMetrics = () => {
    const r = box.getBoundingClientRect()
    stageLeft = r.left
    stageTop = r.top
    stageW = r.width || box.clientWidth || window.innerWidth
    stageH = r.height || box.clientHeight || window.innerHeight
  }

  // v1.0 严格内容边界锁死：未溢出轴 100% 锁死正中禁止偏离，溢出轴严禁拖出画面边界外露出歪斜黑边
  const clampPan = (curW, curH) => {
    if (curW <= stageW) {
      tx = Math.round((stageW - curW) / 2)
    } else {
      const minX = stageW - curW - PAN_PAD
      const maxX = PAN_PAD
      tx = Math.round(Math.max(minX, Math.min(maxX, tx)))
    }
    if (curH <= stageH) {
      ty = Math.round((stageH - curH) / 2)
    } else {
      const minY = stageH - curH - PAN_PAD
      const maxY = PAN_PAD
      ty = Math.round(Math.max(minY, Math.min(maxY, ty)))
    }
  }

  // v1.0 原生清晰整数像素渲染引擎：全程 transform: none、无 GPU 糊化层、无 150ms 等待、热路径零 getBoundingClientRect
  const applyLayout = () => {
    if (!baseW || !baseH) return
    const curW = Math.max(1, Math.round(baseW * scale))
    const curH = Math.max(1, Math.round(baseH * scale))
    clampPan(curW, curH)
    img.style.width = curW + 'px'
    img.style.height = curH + 'px'
    img.style.left = tx + 'px'
    img.style.top = ty + 'px'
    img.style.transform = 'none'
    if (live && !live.hidden) {
      live.style.width = curW + 'px'
      live.style.height = curH + 'px'
      live.style.left = tx + 'px'
      live.style.top = ty + 'px'
      live.style.transform = 'none'
    }
    const canPan = curW > stageW + 2 || curH > stageH + 2
    img.classList.toggle('is-pannable', canPan)
  }

  const computeModeWidths = () => {
    const natW = img.naturalWidth || 0
    const natH = img.naturalHeight || 0
    const vw = stageW || box.clientWidth || window.innerWidth
    const vh = stageH || box.clientHeight || window.innerHeight
    const availW = Math.max(240, Math.round(vw * FIT_RATIO))
    const availH = Math.max(180, Math.round(vh * FIT_RATIO))
    if (!natW || !natH) {
      return { availW, availH, natW: availW, natH: availH, aspect: 1, fitScreenW: availW, fitWidthW: availW }
    }
    const aspect = natH / natW
    const svg = isSvgSrc(img.getAttribute('src'))
    const fitByH = Math.max(1, Math.round(availH * (natW / natH)))
    const fitScreenW = svg
      ? Math.min(availW, fitByH)
      : Math.min(Math.round(natW * SMALL_UPSCALE_MAX), availW, fitByH)
    const fitWidthW = svg || aspect >= 2.5
      ? availW
      : Math.min(availW, Math.round(natW * SMALL_UPSCALE_MAX), Math.max(Math.round(natW * 1.25), Math.min(availW, 960)))
    return { availW, availH, natW, natH, aspect, fitScreenW, fitWidthW }
  }

  const applyViewMode = (mode, opts = {}) => {
    cacheStageMetrics()
    const m = computeModeWidths()
    const nextMode = mode === 'fit-width' ? 'fit-width' : 'fit-screen'
    activeBaseMode = nextMode
    viewMode = nextMode
    baseW = nextMode === 'fit-width' ? m.fitWidthW : m.fitScreenW
    baseH = Math.max(1, Math.round(baseW * m.aspect))
    initialFitW = baseW
    scale = MIN_SCALE
    tx = Math.round((stageW - baseW) / 2)
    ty = nextMode === 'fit-width' && baseH > stageH ? PAN_PAD : Math.round((stageH - baseH) / 2)
    scroller.scrollTop = 0
    scroller.scrollLeft = 0
    applyLayout()
    syncHudState()
    if (opts.pulse) pulseHud()
  }

  const layoutBase = (opts = {}) => {
    cacheStageMetrics()
    const m = computeModeWidths()
    defaultMode = m.aspect >= LONG_ASPECT ? 'fit-width' : 'fit-screen'
    const key = !opts.ignoreSaved ? getViewStateKey(img.getAttribute('src')) : ''
    const saved = key ? viewStateMap.get(key) : null
    if (saved) {
      const nextMode = saved.activeBaseMode === 'fit-width' ? 'fit-width' : 'fit-screen'
      activeBaseMode = nextMode
      baseW = nextMode === 'fit-width' ? m.fitWidthW : m.fitScreenW
      baseH = Math.max(1, Math.round(baseW * m.aspect))
      initialFitW = baseW
      scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(saved.scale) || MIN_SCALE))
      viewMode = scale > MIN_SCALE
        ? 'custom'
        : (saved.viewMode === 'fit-width' || saved.viewMode === 'fit-screen' ? saved.viewMode : nextMode)
      tx = Number.isFinite(saved.tx) ? saved.tx : Math.round((stageW - baseW) / 2)
      ty = Number.isFinite(saved.ty)
        ? saved.ty
        : (nextMode === 'fit-width' && baseH > stageH ? PAN_PAD : Math.round((stageH - baseH) / 2))
      scroller.scrollTop = 0
      scroller.scrollLeft = 0
      applyLayout()
      syncHudState()
      return
    }
    applyViewMode(defaultMode, { pulse: false })
  }

  /** v1.0 克制区间（1.0x~2.5x）指针中心缩放 + 缩回自动吸附复位 + 全程原生清晰矢量 */
  const zoomAt = (clientX, clientY, nextScale) => {
    if (!baseW) return
    let nextS = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScale))
    if (nextS < scale && nextS <= AUTO_RESET_SNAP) nextS = MIN_SCALE
    if (Math.abs(nextS - scale) < 0.0004) {
      if (nextS === MIN_SCALE && scale === MIN_SCALE) applyLayout()
      return
    }
    const mx = clientX - stageLeft
    const my = clientY - stageTop
    const ratio = nextS / scale
    tx = mx - (mx - tx) * ratio
    ty = my - (my - ty) * ratio
    scale = nextS
    if (scale === MIN_SCALE) {
      viewMode = activeBaseMode
      tx = Math.round((stageW - baseW) / 2)
      ty = activeBaseMode === 'fit-width' && baseH > stageH ? PAN_PAD : Math.round((stageH - baseH) / 2)
    } else {
      viewMode = 'custom'
    }
    applyLayout()
    syncHudState()
  }

  const reset = () => {
    cacheStageMetrics()
    const m = computeModeWidths()
    defaultMode = m.aspect >= LONG_ASPECT ? 'fit-width' : 'fit-screen'
    applyViewMode(activeBaseMode || defaultMode, { pulse: true })
  }

  const renderChrome = () => {
    const multi = list.length > 1
    // 只有「当前记录 ≥2 张图」才出现切换按钮；单图时给容器挂 single（CSS 隐藏按钮与页码）
    box.classList.toggle('single', !multi)
    if (counter) counter.textContent = multi ? (idx + 1) + ' / ' + list.length : ''
  }

  const show = (i) => {
    if (!list.length) return
    saveCurrentViewState()
    resetFeedback()   // v76.50：换图 = 上一条提示立刻清场（含未执行完的定时器）
    ocrSeq++
    clearLive()
    baseW = 0
    baseH = 0
    initialFitW = 0
    tx = 0
    ty = 0
    scale = MIN_SCALE
    idx = (i + list.length) % list.length
    img.classList.toggle('is-svg', isSvgSrc(list[idx]))
    img.classList.remove('is-pannable', 'is-dragging')
    img.style.transform = 'none'
    img.style.left = ''
    img.style.top = ''
    img.src = list[idx]
    scroller.scrollTop = 0
    scroller.scrollLeft = 0
    renderChrome()
    refreshHudLocale()
  }

  const open = (arr, i) => {
    list = (arr || []).filter(Boolean)
    if (!list.length) return
    if (typeof window.__lbResetPointerState === 'function') window.__lbResetPointerState()
    resetFeedback()   // v76.50：打开查看器 = 强制全量清场（画面 100% 纯净无遮挡）
    show(i)
    box.classList.remove('hidden')
    cacheStageMetrics()
    renderChrome()
    refreshHudLocale()
  }

  const close = () => {
    saveCurrentViewState()
    if (typeof window.__lbResetPointerState === 'function') window.__lbResetPointerState()
    hide('#lightbox')
    img.removeAttribute('src')
    img.style.transform = 'none'
    img.style.left = ''
    img.style.top = ''
    img.classList.remove('is-pannable', 'is-dragging')
    scale = MIN_SCALE
    tx = 0
    ty = 0
    baseW = 0
    baseH = 0
    initialFitW = 0
    list = []
    ocrSeq++
    clearLive()
    resetFeedback()   // v76.50：关闭同样清场，绝不留任何提示节点给下一次打开
    // 防穿透冷却锁：退出瞬间底层评分按钮/卡片会被 Ghost Click 误触发
    ctx.lastLightboxCloseTime = Date.now()
    const targets = [
      document.querySelector('.mm-rating'),
      document.querySelector('.mm-aside'),
      document.querySelector('.mm-card')
    ]
    for (const el of targets) if (el) el.classList.add('lb-cooling')
    clearTimeout(ctx.lbCoolingTimer)
    ctx.lbCoolingTimer = setTimeout(() => {
      for (const el of targets) if (el) el.classList.remove('lb-cooling')
    }, 400)
  }

  const next = () => { if (list.length > 1) show(idx + 1) }
  const prev = () => { if (list.length > 1) show(idx - 1) }

  const copyCurrentImage = () => {
    const curSrc = img.getAttribute('src')
    if (!curSrc) return Promise.resolve()
    // v1.0 / v1.0：普通图片与 SVG 统一交由主进程输出高清晰度 PNG 位图；提示文案精简为「已复制图片」
    const okMsg = typeof isEnglish === 'function' && isEnglish() ? 'Copied image' : '已复制图片'
    return call('copyImageToClipboard', curSrc)
      .then(() => toast(okMsg))
      .catch((err) => toast(t('common.copyFailed', { msg: err.message })))
  }

  window.__lbViewer = {
    open,
    close,
    next,
    prev,
    reset,
    setMode: (mode) => applyViewMode(mode, { pulse: true }),
    copyCurrentImage,
    get index() { return idx },
    get count() { return list.length },
    get scale() { return initialFitW ? (baseW * scale) / initialFitW : scale },
    get tx() { return tx },
    get ty() { return ty },
    get mode() { return viewMode },
    justGesture() { return false },  // v76.48：保留接口防空引用
    // v76.49 取证钩子：实况文本层结构（OCR 行数 vs 实际 span 数），核验"整行无缝容器"断言
    liveInfo: () => ({ lines: lastLiveLines, spans: live ? live.querySelectorAll('span').length : 0 })
  }

  if (hudEl) {
    hudEl.addEventListener('click', (e) => e.stopPropagation())
    hudEl.addEventListener('mousedown', (e) => e.stopPropagation())
    hudEl.addEventListener('dblclick', (e) => e.stopPropagation())
  }
  for (const btn of hudModeBtns) {
    btn.addEventListener('click', () => applyViewMode(btn.dataset.lbMode, { pulse: true }))
  }

  // v76.48c 记忆复习核验后门（**只读语义，绝不写库**）：运行时脚本需要确定性地把
  //   某一张卡摆到前台才能对"正面反引号代码化"做硬断言。真实队列顺序由 due_date 决定，
  //   无法预知哪张卡带反引号 —— 提供一个只在内存里换位的入口，避免用虚拟卡片蒙混过关，
  //   也避免为了走到目标卡去调评分接口（那会真的改动用户的复习排期）。
  window.__mmReviewDebug = {
    queue: () => ctx.mmQueue.map((c) => ({ id: c.id, recordDate: c.recordDate, question: String(c.question || '') })),
    index: () => Number(ctx.mmIndex) || 0,
    currentId: () => {
      const cur = ctx.mmQueue[Number(ctx.mmIndex) || 0]
      return cur ? cur.id : null
    },
    showIndex: (i) => {
      if (!Number.isInteger(i) || i < 0 || i >= ctx.mmQueue.length) return -1
      ctx.mmQueue = ctx.mmQueue.slice(i).concat(ctx.mmQueue.slice(0, i))
      ctx.mmRenderCard()
      return ctx.mmQueue.length
    }
  }

  prevBtn && prevBtn.addEventListener('click', (e) => { e.stopPropagation(); prev() })
  nextBtn && nextBtn.addEventListener('click', (e) => { e.stopPropagation(); next() })

  // ---------------- v76.50 复制反馈：右下角极简 Toast（0.8s 平滑消隐） ----------------
  // ⛔ v76.49 的「居中 HUD」是彻底的错误设计，两个致命点：
  //   ① 它的 CSS 里写了 display:flex，而**类选择器的特异性高于 UA 的 [hidden] 规则** →
  //      el.hidden = true 形同虚设，每次打开图片画面正中央都杵着一个空的深色半透明方块；
  //   ② 生命周期缺失：open/show 时没人清它，换图/重开后依然常驻（用户实测「遮挡核心视线」）。
  // 现在：中央节点**整体删除**（HTML 里也没有了），只在用户主动 Ctrl+C 复制成功后于
  // 右下角弹一个紧凑浮层，0.8s 后由 CSS transition 平滑淡出、随即 hidden 收场。
  // 基础态写 `display:none`（而不是只靠 hidden 属性），杜绝同类特异性事故再次发生。
  const COPY_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'

  const resetFeedback = () => {
    clearTimeout(toastTimer)
    clearTimeout(toastHideTimer)
    if (!toastEl) return
    toastEl.classList.remove('show')
    toastEl.hidden = true
    toastEl.replaceChildren()
  }

  const toast = (msg) => {
    if (!toastEl) return
    clearTimeout(toastTimer)
    clearTimeout(toastHideTimer)
    toastEl.textContent = String(msg || '')
    toastEl.hidden = false
    toastEl.classList.remove('show')
    void toastEl.offsetWidth          // 强制一次回流：让 display:none → flex 的过渡真正跑起来
    toastEl.classList.add('show')
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show')          // 触发 opacity 过渡（视觉上仍在，正在淡出）
      toastHideTimer = setTimeout(() => {       // 过渡走完再真正收场 + 清空内容
        toastEl.hidden = true
        toastEl.replaceChildren()
      }, 260)
    }, 800)
  }

  // ---------------- 实况文本层（Windows 原生 OCR，失败静默降级） ----------------
  const clearLive = () => {
    if (!live) return
    live.hidden = true
    live.innerHTML = ''
  }
  const scheduleOcr = () => {
    const seq = ++ocrSeq
    clearLive()
    const src = img.getAttribute('src')
    if (!src || isSvgSrc(src)) return
    setTimeout(async () => {
      const cacheKey = src + OCR_CACHE_VER
      let data = ocrCache.get(cacheKey)
      if (!data) {
        try { data = await call('ocrRecognize', src) } catch { return }
        if (data && (data.supported || (data.reason !== 'ocr-timeout' && data.reason !== 'superseded' && !String(data.reason || '').startsWith('spawn-failed')))) {
          ocrCache.set(cacheKey, data)
        }
      }
      if (seq !== ocrSeq || !data || !data.supported) return
      const lines = (Array.isArray(data.segments) && data.segments.length ? data.segments : data.lines) || []
      const natW = data.width || img.naturalWidth
      const natH = data.height || img.naturalHeight
      if (!lines.length || !natW || !natH) return
      const cleanLineText = (rawText) => String(rawText || '')
        // WinRT OCR 会在**汉字之间**插空格（"内 连 接"）—— 那是识别噪声：既让复制出来的
        // 文本难读，又让隐形文字宽度直接翻倍（CJK 字形 + 空格 ≈ 2em/字，实测行宽超包围盒 50%）。
        // 只清理「CJK 字符之间的空格」，拉丁文 / 代码里的空格一律原样保留。
        .replace(/([\u3400-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef])/g, '$1')
      // v76.51 视觉阅读顺序（行主序）：
      //   ⛔ OCR 的返回顺序**不等于**视觉顺序 —— 代码截图里的「行号栏 / 右侧中文注释」常被识别在
      //      很靠后的位置（实测某行的注释在 DOM 里比它所在的代码行晚了 10 位）。按原序铺 DOM 时，
      //      自上而下拖拽划选会**跳到那些孤立行**上，选区碎片化、整段选不全
      //      （用户实测：只能选到右侧注释和个别片段 = 图 12 的核心 Bug）。
      //   统一按 (视觉行 → x) 排序：同一排（y 差 < 行长中位数 × 0.6）内按 x 升序，否则按 y 升序。
      //   排序后 DOM 顺序 == 视觉阅读顺序，跨行拖拽就是一条连贯的文本流。
      const hSorted = lines.map((l) => Number(l.h) || 0).filter((v) => v > 0).sort((a, b) => a - b)
      const medH = hSorted.length ? hSorted[Math.floor(hSorted.length / 2)] : 0
      const rowTol = Math.max(1, medH * 0.6)
      // ⛔ 不能只用"一体式比较器"（|Δy| < tol ? 比 x : 比 y）—— 那个比较**不满足传递性**，
      //    实测在 41 行的代码截图上仍会残留 3 对乱序（同一排的两块被拆到不同位置）。
      //    改两趟：先按 y 把行聚成"视觉排"（与前一块的 y 差 < rowTol 即同排），排间按 y、
      //    排内按 x —— 结果严格行主序，跨行拖拽的文本流顺序与眼睛看到的一致。
      const withIdx = lines.map((l, i) => ({ l: l, i: i }))
      withIdx.sort((a, b) => a.l.y - b.l.y)
      const rowGroups = []
      for (const it of withIdx) {
        const cur = rowGroups[rowGroups.length - 1]
        if (cur && Math.abs(it.l.y - cur.y) < rowTol) cur.items.push(it)
        else rowGroups.push({ y: it.l.y, items: [it] })
      }
      const boxes = []
      rowGroups.forEach((g, rowIdx) => {
        g.items.sort((a, b) => a.l.x - b.l.x)
        if (rowIdx > 0) live.appendChild(document.createTextNode('\n'))
        let renderedInRow = 0
        g.items.forEach((entry) => {
          const l = entry.l
          const text = cleanLineText(l.text)
          // 纯空白段不建容器：它会在图上铺出一条全宽隐形 span，把该区域的拖拽平移 / 双击全吃掉
          if (!text.trim()) return
          if (renderedInRow > 0) live.appendChild(document.createTextNode(' '))
          renderedInRow++
          const sp = document.createElement('span')
          sp.textContent = text
          sp.style.left = (l.x / natW) * 100 + '%'
          sp.style.width = (l.w / natW) * 100 + '%'
          const fsPct = (l.h / natH) * 100          // 该段字号（占图高百分比）→ cqh 1:1 贴合
          sp.style.top = (l.y / natH) * 100 + '%'
          sp.style.height = fsPct + '%'
          sp.style.fontSize = fsPct + 'cqh'
          sp.style.lineHeight = '1'
          sp.dataset.line = String(entry.i)
          sp.dataset.row = String(rowIdx)
          live.appendChild(sp)
          boxes.push({ sp: sp, fsPct: fsPct, wRatio: l.w / natW })
        })
      })
      lastLiveLines = lines.length
      // ⛔ 必须先开可见态再量尺寸 —— display:none 的容器 clientWidth/clientHeight 恒为 0；
      //    v76.50 首轮就是把测量放在 hidden 期间，导致每一行 fit 都算不出来（全 null）。
      live.hidden = false
      applyLayout()
      // 第二遍：字距贴合 —— 让整行隐形文字的实际宽度 == OCR 包围盒宽度。
      // 等宽字体在小字号下的字宽累计误差会让行尾偏移几十像素，光标落点错位、末尾漏选。
      // Range 实测不受 overflow:hidden 影响；letter-spacing 用 em（随缩放等比变化，不回退）。
      const liveW = live.clientWidth
      const liveH = live.clientHeight
      if (liveW > 0 && liveH > 0) {
        // v1.0：严格两趟读写分离（先纯读测量全部行宽，再集中写入样式，将 N 次强制同步重排压缩为 1 次）
        const rng = document.createRange()
        const pendingFits = []
        for (const b of boxes) {
          const targetW = b.wRatio * liveW
          let actualW = 0
          try {
            rng.selectNodeContents(b.sp)
            actualW = rng.getBoundingClientRect().width
          } catch { actualW = 0 }
          const chars = b.sp.textContent.length
          const fsPx = (liveH * b.fsPct) / 100
          if (targetW > 0 && actualW > 0 && chars > 1 && fsPx > 0) {
            // 上下限放宽到 ±1em：CJK 行需要把 OCR 插的空格压掉（约 -0.5em/字）才贴得住包围盒
            let lsEm = ((targetW - actualW) / (chars - 1)) / fsPx
            lsEm = Math.max(-1, Math.min(0.6, lsEm))
            pendingFits.push({ sp: b.sp, fit: lsEm.toFixed(4) })
          }
        }
        for (const fitItem of pendingFits) {
          fitItem.sp.style.letterSpacing = fitItem.fit + 'em'
          fitItem.sp.dataset.fit = fitItem.fit
        }
      }
    }, OCR_DEBOUNCE)
  }
  img.addEventListener('load', () => {
    layoutBase()
    scheduleOcr()
  })
  window.addEventListener('resize', () => {
    if (box.classList.contains('hidden')) return
    layoutBase()
  })

  // ---------------- Ctrl+C 双模复制（仅 #lb-livetext 内划选走文字复制；其余一律 2x~3x 超清 PNG 整图入剪贴板） ----------------
  document.addEventListener('keydown', (e) => {
    if (box.classList.contains('hidden')) return
    if (!((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C'))) return
    const sel = window.getSelection()
    const text = sel && !sel.isCollapsed ? String(sel) : ''
    const inLiveText = Boolean(
      text &&
      live &&
      !live.hidden &&
      sel.anchorNode &&
      live.contains(sel.anchorNode)
    )
    if (inLiveText) {
      // 放行原生复制；复制默认动作完成后立刻清除选区（消除残留蓝框）
      setTimeout(() => {
        try { window.getSelection().removeAllRanges() } catch { /* 忽略 */ }
        toast(t('common.copiedTextToast'))
      }, 60)
      return
    }
    e.preventDefault()
    e.stopPropagation()
    void copyCurrentImage()
  }, true)

  // ---------------- v1.0 恢复按任意普通键退出灯箱（豁免修饰键/组合键、多图左右翻页、溢出上下微滚；严防事件穿透） ----------------
  document.addEventListener('keydown', (e) => {
    if (box.classList.contains('hidden')) return
    if (e.isComposing || e.keyCode === 229) return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const k = e.key
    if (MODIFIER_ONLY_KEYS.has(k)) return
    if (list.length > 1 && (k === 'ArrowLeft' || k === 'ArrowRight')) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      if (k === 'ArrowLeft') prev()
      else next()
      return
    }
    if ((k === 'ArrowUp' || k === 'ArrowDown') && baseH * scale > stageH + 2) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      ty += k === 'ArrowUp' ? 80 : -80
      applyLayout()
      return
    }
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    close()
  }, true)

  // ---------------- v1.0 全站缩略图悬浮按 Space 秒开/秒关大图（对齐 macOS Quick Look） ----------------
  const isBlockingOverlayOpen = () => {
    if (
      document.querySelector(
        '.modal-mask:not(.hidden), #lock-screen:not(.hidden), #search-results:not(.hidden), .update-release-mask:not(.hidden), .day-drill-mask, .ac-mask'
      )
    ) {
      return true
    }
    if (document.querySelector('#mm-tagbar.is-open')) return true
    if (document.querySelector('.ai-menu-panel.is-open')) return true
    const catPop = document.getElementById('cat-popover')
    if (catPop && !catPop.hidden && !catPop.classList.contains('hidden') && getComputedStyle(catPop).display !== 'none') {
      return true
    }
    const ddMenu = document.querySelector('.dd-menu')
    if (ddMenu && !ddMenu.hidden && getComputedStyle(ddMenu).display !== 'none') return true
    const confirmModal = document.getElementById('confirm-modal')
    if (confirmModal && !confirmModal.hidden && !confirmModal.classList.contains('hidden') && getComputedStyle(confirmModal).display !== 'none') {
      return true
    }
    return false
  }

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' && e.key !== ' ') return
    if (e.isComposing || e.keyCode === 229) return
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
    const lbOpen = !box.classList.contains('hidden')
    if (lbOpen) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      close()
      return
    }
    if (e.repeat) return
    const ae = document.activeElement
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) {
      return
    }
    if (isBlockingOverlayOpen()) return
    if (!ctx.hasHoverPointer || ctx.lastHoverPointerX < 0 || ctx.lastHoverPointerY < 0) return
    const hit = document.elementFromPoint(ctx.lastHoverPointerX, ctx.lastHoverPointerY)
    const thumb = hit && hit.closest ? hit.closest(LB_HOVER_THUMB_SELECTOR) : null
    if (!thumb || thumb.getClientRects().length === 0) return
    const src = thumb.currentSrc || thumb.getAttribute('src') || thumb.src
    if (!src) return
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    if (thumb.matches('img.mm-image')) {
      let grp = []
      try {
        const raw = thumb.getAttribute('data-group')
        if (raw) grp = (JSON.parse(raw) || []).map((f) => `appimg:///${f}`)
      } catch {}
      const fn = thumb.getAttribute('data-img')
      const curSrc = fn ? `appimg:///${fn}` : src
      if (!grp.length && curSrc) grp = [curSrc]
      const startIdx = Math.max(0, grp.indexOf(curSrc))
      open(grp, startIdx)
      return
    }
    openLightbox(src, thumb)
  }, true)

  // ---------------- 滚轮：v1.0 克制区间（1.0x~2.5x）即时原生清晰矢量缩放 + 缩回自动复位 ----------------
  scroller.addEventListener('wheel', (e) => {
    if (box.classList.contains('hidden') || !baseW) return
    e.preventDefault()
    const normDelta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 320 : e.deltaY
    const clamped = Math.max(-600, Math.min(600, normDelta || 0))
    const factor = Math.exp(-clamped * WHEEL_ZOOM_SPEED)
    zoomAt(e.clientX, e.clientY, scale * factor)
  }, { passive: false })

  // ---------------- 拖拽平移：v1.0 仅在确实溢出视口时允许边界内受控浏览；未溢出完全锁死居中禁止拖偏 ----------------
  scroller.addEventListener('mousedown', (e) => {
    if (box.classList.contains('hidden') || !baseW || !baseH) return
    if (e.target.closest && e.target.closest('.lb-nav, .lb-hud')) return
    const curW = Math.round(baseW * scale)
    const curH = Math.round(baseH * scale)
    const canPanX = curW > stageW + 2
    const canPanY = curH > stageH + 2
    if (!canPanX && !canPanY) return
    const onLiveWord = e.target.closest && e.target.closest('.lb-livetext span')
    if (e.button === 1) {
      e.preventDefault()
    } else if (e.button === 0) {
      if (onLiveWord) return          // 实况文本行上：留给划选文字
    } else {
      return
    }
    let lx = e.clientX
    let ly = e.clientY
    let moved = 0
    let ended = false
    const btnMask = e.button === 1 ? 4 : 1
    const onMove = (ev) => {
      if (ev.isTrusted && typeof ev.buttons === 'number' && (ev.buttons & btnMask) === 0) {
        endPan()
        return
      }
      const dx = canPanX ? ev.clientX - lx : 0
      const dy = canPanY ? ev.clientY - ly : 0
      moved += Math.abs(dx) + Math.abs(dy)
      tx += dx
      ty += dy
      lx = ev.clientX
      ly = ev.clientY
      applyLayout()
    }
    const endPan = () => {
      if (ended) return
      ended = true
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', endPan)
      window.removeEventListener('blur', endPan)
      document.removeEventListener('visibilitychange', onVisEndPan)
      window.removeEventListener('pointercancel', endPan)
      stage.classList.remove('lb-panning')
      img.classList.remove('is-dragging')
      // 真的拖过（>6px）→ 记一笔，让随后的 click 别把图关掉
      if (moved > 6) window.__lbDragAt = Date.now()
    }
    const onVisEndPan = () => {
      if (document.hidden) endPan()
    }
    stage.classList.add('lb-panning')
    if (img.classList.contains('is-pannable')) img.classList.add('is-dragging')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', endPan)
    window.addEventListener('blur', endPan)
    document.addEventListener('visibilitychange', onVisEndPan)
    window.addEventListener('pointercancel', endPan)
  })

  // 双击智能切换（v1.0）：基准态双击放大至 2x，放大态双击自动复位居中
  scroller.addEventListener('dblclick', (e) => {
    if (box.classList.contains('hidden')) return
    if (e.target.closest && e.target.closest('.lb-nav, .lb-hud')) return
    e.preventDefault()
    if (scale <= 1.12) {
      zoomAt(e.clientX, e.clientY, DBL_SCALE)
    } else {
      reset()
    }
  })
})()

// ============================================================================
// v76.54 展示区「划选智能脱选」—— 消除展示区残留的蓝色高亮框
//
// 作用域铁律：**只作用于展示浏览区**（思维导图 / 卡片正文 / 要点 / 标签 / 记忆卡等）。
//   任何 input / textarea / select / contenteditable 内部一律放行，
//   严格保持浏览器原生的编辑行为（选中文字后敲字母 = 替换输入，绝不能被清选区干扰）。
//
// 三个触发场景：
//   【局域网同步关系（v76.56 排查结论）】手机端 Web（server.js）托管的静态资源就是
//   app.asar 内的 out/renderer —— 与桌面端**共用同一份渲染层**，无独立移动端模板。
//   因此导图解析（v76.55 两场景）/ 提示词回退 / 分类频次排序与免二次确认，换 asar 即同步；
//   本模块是唯一需要「环境隔离」的桌面交互，已用下方 matchMedia 闸门与移动端彻底隔离。
//   ① 展示区单击（非拖拽划选）→ 撤销选区
//   ② 展示区敲字母键 A-Z/a-z（无 Ctrl）→ 撤销选区（不拦截按键本身，避免影响其它快捷键）
//   ③ Ctrl+C 复制完成后 → 撤销选区（延后 60ms，等原生复制动作把内容写进剪切板再清，
//      否则会出现"复制到空"——v76.48 在导图上已验证过这个时序）
// ============================================================================
// v76.56 【仅桌面键鼠】环境闸门：本模块三个场景全是桌面交互（鼠标单击 / 物理键盘 / Ctrl+C）。
//   手机 / 平板（pointer: coarse）上触屏 tap 也会派发合成 click、软键盘也会派发 keydown ——
//   不隔离的话桌面脱选逻辑会混进移动端、与原生触控选择冲突。非键鼠环境整个模块不绑定，
//   手机端保持移动设备原生的触控与文本选择交互（需求「严禁带入桌面冗余」）。
;

(() => {
  // v76.56 【仅桌面键鼠】环境闸门：三场景全是桌面交互（鼠标单击 / 物理键盘 / Ctrl+C）。
  //   手机 / 平板（pointer: coarse）上触屏 tap 也会派发合成 click、软键盘也会派发 keydown，
  //   不隔离的话桌面脱选逻辑会混进移动端、与原生触控选择冲突 → 非键鼠环境整个模块不绑定，
  //   手机端保持移动设备原生的触控与文本选择交互（需求「严禁带入桌面冗余」）。
  //   ⚠️ 闸门必须在 IIFE 内部 return —— 模块顶层（ESM）不允许 return。
  if (typeof matchMedia !== 'function' ||
      !matchMedia('(hover: hover) and (pointer: fine)').matches) return
  /** 节点是否位于可编辑控件内（这些地方必须保持原生行为，绝不干预） */
  function inEditable(node) {
    let el = node && node.nodeType === 1 ? node : node && node.parentElement
    if (!el || !el.closest) return false
    return !!el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
  }

  /** 当前是否存在「展示区选区」：有非空选区，且锚点不在可编辑控件内 */
  function hasDisplaySelection() {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return false
    if (!String(sel)) return false          // 空选区（仅光标）不算
    return !inEditable(sel.anchorNode)
  }

  function dropSelection() {
    try { window.getSelection().removeAllRanges() } catch { /* 忽略 */ }
  }

  // ---- 场景②：展示区敲字母 → 撤销选区 ----
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (!/^[a-zA-Z]$/.test(e.key)) return
    if (inEditable(e.target) || inEditable(e.target && e.target.parentElement)) return
    if (!hasDisplaySelection()) return
    dropSelection()      // 不 preventDefault：只清高亮，不改变按键本身的行为
  }, true)

  // ---- 场景①：展示区单击（非拖拽划选）→ 撤销选区 ----
  // 用位移阈值区分"单击"与"拖拽划选"：拖拽过（位移 > 4px）的不算单击，避免刚选完就被清掉。
  // detail !== 1 的是双击/三击（用户正在选词/选段），一律跳过。
  let downX = 0, downY = 0
  document.addEventListener('mousedown', (e) => { downX = e.clientX; downY = e.clientY }, true)
  document.addEventListener('click', (e) => {
    if (e.detail !== 1) return
    if (inEditable(e.target)) return
    if (Math.abs(e.clientX - downX) > 4 || Math.abs(e.clientY - downY) > 4) return
    if (!hasDisplaySelection()) return
    dropSelection()
  }, true)

  // ---- 场景③：Ctrl+C 复制成功后 → 撤销选区 ----
  // 覆盖全部展示区（含导图、卡片、记忆卡…），替代原先只认 #mindmap-container 的版本。
  document.addEventListener('keydown', (e) => {
    if (!((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C'))) return
    if (inEditable(e.target)) return
    if (!hasDisplaySelection()) return
    // 复制是**同步**完成的：keydown → 浏览器默认动作 → copy 事件 → 写剪贴板，都在同一个任务里跑完。
    // 所以下一个宏任务（0ms）清选区即可 —— 剪切板内容不受影响，蓝框又能瞬间消失。
    setTimeout(dropSelection, 0)
  }, true)
})()


// v1.0：全局滚动状态柔和浮现辅助（滚动时挂 .is-scrolling，停止 850ms 后自动淡隐）
;

(() => {
  const scrollTimers = new WeakMap()
  document.addEventListener('scroll', (e) => {
    const el = e && e.target && e.target.nodeType === 1 ? e.target : null
    if (!el || !el.classList) return
    el.classList.add('is-scrolling')
    const prev = scrollTimers.get(el)
    if (prev) clearTimeout(prev)
    scrollTimers.set(el, setTimeout(() => {
      el.classList.remove('is-scrolling')
      scrollTimers.delete(el)
    }, 850))
  }, { capture: true, passive: true })
})()

  const api = {
    offlineEnqueueNote,
    openLightbox,
    bindLightbox
  }
  registerActions({
    offlineEnqueueNote: api.offlineEnqueueNote,
    openLightbox: api.openLightbox,
    bindLightbox: api.bindLightbox
  })
  return api
}
