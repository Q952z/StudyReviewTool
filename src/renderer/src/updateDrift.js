// ============================================================================
// updateDrift.js —— v76.26 / v1.0「发现新版本白话弹窗 + 底部居中兜底胶囊 + 一键安全重启」
// ----------------------------------------------------------------------------
// 主进程（assetGuard.js）比对磁盘 app.asar 指纹发现漂移后，会通过
// `update:driftDetected` 推事件过来并附带同级 resources/update-notes.json 白话日志；本模块负责：
//   ① 弹出居中 Linear/Raycast 风格「发现新版本」白话更新弹窗（#update-release-modal）；
//   ② 支持「稍后提醒」（退回底部居中 #update-pill 兜底胶囊，点文案可重开弹窗）与
//      「跳过此版本」（持久化至 localStorage['studyreview_skipped_update_ver']）；
//   ③ 点击「立即重启更新」或胶囊按钮时先 **同步** 把草稿落盘，再调 app:relaunchSafely
//      走 relaunch + exit 安全退出链，新进程携带 --relaunch-by-update 自动弹出首页。
//
// ⚠️ 本模块的硬约束（写在最前面，改的人先读）：
//   · 绝不自动重启。用户可能正在长文录入 —— 重启的主动权必须在他手上。
//   · 草稿落盘必须是**同步**的（localStorage.setItem），不能用异步 IPC 兜底。
//   · 手机端不存在本模块（无 window.api.onUpdateDrift → 直接不装）。
// ============================================================================

import { t, isEnglish, onLocaleChange } from './i18n.js'

const SKIP_VERSION_KEY = 'studyreview_skipped_update_ver'
const LAST_SEEN_VERSION_KEY = 'studyreview_last_seen_ver'

const DEFAULT_NOTES = {
  zh: {
    headline: '新版本已准备就绪，重启后即可体验最新优化与修复',
    items: [
      {
        tag: 'improve',
        title: '体验优化与问题修复',
        desc: '点击下方「立即重启更新」会自动保存当前草稿，并重新打开软件首页。'
      }
    ]
  },
  en: {
    headline: 'A new update is ready. Restart to enjoy the latest improvements and fixes.',
    items: [
      {
        tag: 'improve',
        title: 'Improvements & Bug Fixes',
        desc: 'Click Restart & Update below to save your current draft and reopen the home window.'
      }
    ]
  }
}

let installed = false
let saving = false
let sessionPostponedVer = ''
let sessionDismissedPillVer = ''
let modalMode = 'drift'

const UPDATE_UPGRADE_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9"/>' +
  '<path d="M12 16V8.5"/>' +
  '<path d="M8.5 11.5 12 8l3.5 3.5"/>' +
  '</svg>'

const UPDATE_PILL_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9"/>' +
  '<path d="M12 16V8.5"/>' +
  '<path d="M8.5 11.5 12 8l3.5 3.5"/>' +
  '</svg>'

const UPDATE_CLOSE_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M18 6 6 18"/>' +
  '<path d="m6 6 12 12"/>' +
  '</svg>'

/** 待落盘的草稿暂存回调（由 main.js 注入，确保复用既有 saveDraftNow 而不是新写一套） */
let flushDraft = () => {}
/** 供核验脚本观察的状态 */
const state = {
  shown: false,
  modalOpen: false,
  modalMode: 'drift',
  drifting: false,
  lastInfo: null,
  relaunchClicks: 0,
  draftFlushed: 0,
  skippedVersion: '',
  lastSeenVersion: '',
  whatsNewShown: false
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0
    const vb = pb[i] || 0
    if (va !== vb) return va - vb
  }
  return 0
}

function unwrapIpcValue(res) {
  if (res && typeof res === 'object' && 'ok' in res) return res.ok ? res.data : ''
  return res
}

async function readLastSeenVersion() {
  let fromSetting = ''
  try {
    if (window.api && typeof window.api.getSetting === 'function') {
      const raw = await window.api.getSetting('last_seen_version')
      fromSetting = String(unwrapIpcValue(raw) || '').trim()
    }
  } catch {
    fromSetting = ''
  }
  if (fromSetting) {
    state.lastSeenVersion = fromSetting
    return fromSetting
  }
  try {
    const ls = String(localStorage.getItem(LAST_SEEN_VERSION_KEY) || '').trim()
    if (ls) {
      state.lastSeenVersion = ls
      return ls
    }
  } catch {}
  return ''
}

function persistLastSeenVersion(ver) {
  const clean = String(ver || '').trim()
  if (!clean) return
  state.lastSeenVersion = clean
  try {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, clean)
  } catch {}
  try {
    if (window.api && typeof window.api.setSetting === 'function') {
      Promise.resolve(window.api.setSetting('last_seen_version', clean)).catch(() => {})
    }
  } catch {}
}

function readSkippedVersion() {
  try {
    return String(localStorage.getItem(SKIP_VERSION_KEY) || '').trim()
  } catch {
    return ''
  }
}

function writeSkippedVersion(ver) {
  state.skippedVersion = ver
  try {
    if (ver) localStorage.setItem(SKIP_VERSION_KEY, ver)
    else localStorage.removeItem(SKIP_VERSION_KEY)
  } catch {
    /* ignore storage quota error */
  }
}

function resolveVersionToken(info) {
  if (!info || typeof info !== 'object') return ''
  const cur = String(info.currentVersion || '').trim()
  const v = String(info.nextVersion || (info.releaseNotes && info.releaseNotes.version) || '').trim()
  const disk = String(info.disk || '').trim()
  if (v) {
    // 当未递增版本号（cur === v）时拼入磁盘指纹，防止点「跳过此版本」永久吞掉后续真实补丁
    if (cur && cur === v && disk) return `${v}@${disk}`
    return v
  }
  return disk
}

function formatVerBadge(v) {
  const s = String(v || '').trim()
  if (!s) return ''
  return s.startsWith('v') || s.startsWith('V') ? s : `v${s}`
}

function getTagLabel(tag, en) {
  const k = String(tag || 'improve').toLowerCase()
  if (k === 'new') return en ? 'New' : '新增'
  if (k === 'fix') return en ? 'Fix' : '修复'
  return en ? 'Better' : '优化'
}

function resolveLocalizedNotes(info, en) {
  const notes = info && info.releaseNotes && typeof info.releaseNotes === 'object' ? info.releaseNotes : null
  const fallback = en ? DEFAULT_NOTES.en : DEFAULT_NOTES.zh
  const pick = notes ? (en ? notes.en || notes.zh : notes.zh || notes.en) : null
  if (!pick || typeof pick !== 'object') return fallback
  const headline = ''
  const rawItems = Array.isArray(pick.items) ? pick.items : []
  const items = rawItems
    .filter((it) => it && typeof it === 'object' && typeof it.title === 'string' && it.title.trim())
    .map((it) => ({
      tag: ['new', 'improve', 'fix'].includes(String(it.tag || '').toLowerCase())
        ? String(it.tag).toLowerCase()
        : 'improve',
      title: String(it.title).trim(),
      desc: typeof it.desc === 'string' ? it.desc.trim() : ''
    }))
  return {
    headline,
    items: items.length ? items : fallback.items
  }
}

/**
 * 安装漂移监听 + 「发现新版本」白话弹窗 + 底部居中兜底胶囊 + 一键重启绑定。
 * @param {{flushDraft?: () => void, toast?: (msg: string, kind?: string) => void}} opts
 */
export function installUpdateDrift(opts = {}) {
  if (installed) return
  installed = true
  if (typeof opts.flushDraft === 'function') flushDraft = opts.flushDraft
  const toast = typeof opts.toast === 'function' ? opts.toast : () => {}

  const pill = document.getElementById('update-pill')
  const btn = document.getElementById('update-pill-relaunch')
  const later = document.getElementById('update-pill-later')
  if (!pill || !btn) return

  const pillIcon = pill.querySelector('.update-pill-icon')
  if (pillIcon) pillIcon.innerHTML = UPDATE_PILL_SVG

  state.skippedVersion = readSkippedVersion()

  let modalEl = null

  const showPill = () => {
    state.shown = true
    pill.classList.remove('hidden')
    try {
      pill.style.animation = 'none'
      void pill.offsetHeight
      pill.style.animation = ''
    } catch {
      /* 动画重播失败不影响显示（CSS 的静态 opacity:1 已兜底） */
    }
  }

  const hidePill = () => {
    state.shown = false
    pill.classList.add('hidden')
  }

  const closeModalToPill = (showFallbackPill = true) => {
    if (modalEl) modalEl.classList.add('hidden')
    state.modalOpen = false
    if (modalMode === 'whatsnew') {
      const seenVer = String(
        (state.lastInfo && (state.lastInfo.currentVersion || state.lastInfo.nextVersion)) || ''
      ).trim()
      if (seenVer) persistLastSeenVersion(seenVer)
      hidePill()
      return
    }
    const ver = resolveVersionToken(state.lastInfo)
    if (ver) sessionPostponedVer = ver
    if (showFallbackPill && state.drifting) {
      showPill()
    }
  }

  const triggerSafeRelaunch = async (actionBtn, restoreLabel) => {
    if (saving) return
    saving = true
    if (actionBtn) {
      actionBtn.disabled = true
      actionBtn.classList.add('is-loading')
      actionBtn.textContent = t('update.savingDraftBtn')
    }
    try {
      // ① 草稿强制落盘（同步：localStorage 是同步 API，写完才继续）
      flushDraft()
      state.draftFlushed += 1
      if (actionBtn) actionBtn.textContent = t('update.relaunchingBtn')
      // ②③ 交给主进程：app.relaunch() → app.exit(0)
      state.relaunchClicks += 1
      const r = await window.api.relaunchSafely()
      if (!r || r.ok === false) {
        if (actionBtn) {
          actionBtn.disabled = false
          actionBtn.classList.remove('is-loading')
          actionBtn.textContent = restoreLabel()
        }
        saving = false
        toast(t('update.relaunchFailed', { msg: (r && r.error) || t('common.unknownError') }), 'error')
      }
    } catch (err) {
      if (actionBtn) {
        actionBtn.disabled = false
        actionBtn.classList.remove('is-loading')
        actionBtn.textContent = restoreLabel()
      }
      saving = false
      toast(t('update.relaunchFailed', { msg: (err && err.message) || t('common.unknownError') }), 'error')
    }
  }

  const ensureReleaseModal = () => {
    if (modalEl && document.body.contains(modalEl)) return modalEl
    const existing = document.getElementById('update-release-modal')
    if (existing) {
      modalEl = existing
      return modalEl
    }
    const mask = document.createElement('div')
    mask.id = 'update-release-modal'
    mask.className = 'update-release-mask hidden'
    mask.setAttribute('role', 'dialog')
    mask.setAttribute('aria-modal', 'true')
    mask.setAttribute('aria-labelledby', 'update-release-title')

    const card = document.createElement('div')
    card.className = 'update-release-card'

    const header = document.createElement('div')
    header.className = 'update-release-header'

    const headerLeft = document.createElement('div')
    headerLeft.className = 'update-release-header-left'

    const iconBadge = document.createElement('div')
    iconBadge.className = 'update-release-badge-icon'
    iconBadge.setAttribute('aria-hidden', 'true')
    iconBadge.innerHTML = UPDATE_UPGRADE_SVG

    const titleWrap = document.createElement('div')
    titleWrap.className = 'update-release-title-wrap'

    const titleEl = document.createElement('h3')
    titleEl.id = 'update-release-title'
    titleEl.className = 'update-release-title'

    const verRow = document.createElement('div')
    verRow.id = 'update-release-ver-row'
    verRow.className = 'update-release-ver-row'

    titleWrap.appendChild(titleEl)
    titleWrap.appendChild(verRow)
    headerLeft.appendChild(iconBadge)
    headerLeft.appendChild(titleWrap)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.id = 'update-release-close'
    closeBtn.className = 'update-release-close'
    closeBtn.innerHTML = UPDATE_CLOSE_SVG
    closeBtn.addEventListener('click', () => closeModalToPill(true))

    header.appendChild(headerLeft)
    header.appendChild(closeBtn)

    const headlineEl = document.createElement('p')
    headlineEl.id = 'update-release-headline'
    headlineEl.className = 'update-release-headline'
    headlineEl.hidden = true

    const bodyEl = document.createElement('div')
    bodyEl.id = 'update-release-body'
    bodyEl.className = 'update-release-body'

    const footer = document.createElement('div')
    footer.className = 'update-release-footer'

    const skipBtn = document.createElement('button')
    skipBtn.type = 'button'
    skipBtn.id = 'update-release-skip'
    skipBtn.className = 'update-release-btn-skip'
    skipBtn.addEventListener('click', () => {
      const ver = resolveVersionToken(state.lastInfo)
      if (ver) writeSkippedVersion(ver)
      if (modalEl) modalEl.classList.add('hidden')
      state.modalOpen = false
      hidePill()
    })

    const footerRight = document.createElement('div')
    footerRight.className = 'update-release-footer-right'

    const laterBtn = document.createElement('button')
    laterBtn.type = 'button'
    laterBtn.id = 'update-release-later'
    laterBtn.className = 'update-release-btn-later'
    laterBtn.addEventListener('click', () => closeModalToPill(true))

    const restartBtn = document.createElement('button')
    restartBtn.type = 'button'
    restartBtn.id = 'update-release-restart'
    restartBtn.className = 'update-release-btn-primary'
    restartBtn.addEventListener('click', () => {
      if (modalMode === 'whatsnew') {
        closeModalToPill(false)
        return
      }
      triggerSafeRelaunch(restartBtn, () => (isEnglish() ? 'Restart & Update' : '立即重启更新'))
    })

    footerRight.appendChild(laterBtn)
    footerRight.appendChild(restartBtn)
    footer.appendChild(skipBtn)
    footer.appendChild(footerRight)

    card.appendChild(header)
    card.appendChild(headlineEl)
    card.appendChild(bodyEl)
    card.appendChild(footer)
    mask.appendChild(card)

    mask.addEventListener('click', (e) => {
      if (e.target === mask) closeModalToPill(true)
    })

    document.body.appendChild(mask)
    modalEl = mask
    return modalEl
  }

  const renderReleaseModal = (info, mode = modalMode) => {
    const mask = ensureReleaseModal()
    const en = isEnglish()
    const isWhatsNew = mode === 'whatsnew'
    const notes = resolveLocalizedNotes(info, en)
    mask.classList.toggle('is-whatsnew', isWhatsNew)
    mask.dataset.modalMode = isWhatsNew ? 'whatsnew' : 'drift'

    const titleEl = mask.querySelector('#update-release-title')
    const verRow = mask.querySelector('#update-release-ver-row')
    const closeBtn = mask.querySelector('#update-release-close')
    const headlineEl = mask.querySelector('#update-release-headline')
    const bodyEl = mask.querySelector('#update-release-body')
    const skipBtn = mask.querySelector('#update-release-skip')
    const laterBtn = mask.querySelector('#update-release-later')
    const restartBtn = mask.querySelector('#update-release-restart')

    const curVer = formatVerBadge(info && info.currentVersion)
    const nextVer = formatVerBadge(
      (info && (info.nextVersion || (info.releaseNotes && info.releaseNotes.version))) || ''
    )

    if (titleEl) {
      if (isWhatsNew) {
        const badgeVer = curVer || nextVer
        titleEl.textContent = en
          ? (badgeVer ? `Updated to ${badgeVer}` : "What's New")
          : (badgeVer ? `已更新至 ${badgeVer}` : '本次更新说明')
      } else {
        titleEl.textContent = en ? 'New Version Available' : '发现新版本'
      }
    }
    if (closeBtn) closeBtn.setAttribute('aria-label', en ? 'Close' : '关闭')

    if (verRow) {
      verRow.innerHTML = ''
      if (isWhatsNew) {
        // v1.0：whatsnew 模式标题已含版本号，副行不再重复插版本胶囊，仅展示轻量日期
      } else if (curVer && nextVer && curVer !== nextVer) {
        const curPill = document.createElement('span')
        curPill.className = 'update-ver-pill'
        curPill.textContent = curVer
        const arrow = document.createElement('span')
        arrow.className = 'update-ver-arrow'
        arrow.textContent = '→'
        const nextPill = document.createElement('span')
        nextPill.className = 'update-ver-pill is-next'
        nextPill.textContent = nextVer
        verRow.appendChild(curPill)
        verRow.appendChild(arrow)
        verRow.appendChild(nextPill)
      } else if (nextVer) {
        const nextPill = document.createElement('span')
        nextPill.className = 'update-ver-pill is-next'
        nextPill.textContent =
          curVer && curVer === nextVer
            ? `${nextVer} · ${en ? 'Patch Ready' : '新补丁就绪'}`
            : nextVer
        verRow.appendChild(nextPill)
      } else {
        const patchPill = document.createElement('span')
        patchPill.className = 'update-ver-pill is-next'
        patchPill.textContent = en ? 'Latest Update' : '最新更新'
        verRow.appendChild(patchPill)
      }
      const dateStr = info && info.releaseNotes && typeof info.releaseNotes.date === 'string'
        ? info.releaseNotes.date.trim()
        : ''
      if (dateStr) {
        const dateBadge = document.createElement('span')
        dateBadge.className = 'update-ver-date'
        dateBadge.textContent = dateStr
        verRow.appendChild(dateBadge)
      }
      verRow.hidden = verRow.childElementCount === 0
    }

    if (headlineEl) {
      headlineEl.textContent = ''
      headlineEl.hidden = true
    }

    if (bodyEl) {
      bodyEl.innerHTML = ''
      for (const item of notes.items) {
        const row = document.createElement('div')
        row.className = 'update-release-item'

        const tagEl = document.createElement('span')
        tagEl.className = `update-tag is-${item.tag}`
        tagEl.textContent = getTagLabel(item.tag, en)

        const contentWrap = document.createElement('div')
        contentWrap.className = 'update-item-content'

        const itemTitle = document.createElement('div')
        itemTitle.className = 'update-item-title'
        itemTitle.textContent = item.title

        contentWrap.appendChild(itemTitle)
        if (item.desc) {
          const itemDesc = document.createElement('div')
          itemDesc.className = 'update-item-desc'
          itemDesc.textContent = item.desc
          contentWrap.appendChild(itemDesc)
        }

        row.appendChild(tagEl)
        row.appendChild(contentWrap)
        bodyEl.appendChild(row)
      }
    }

    if (skipBtn) {
      skipBtn.textContent = en ? 'Skip This Version' : '跳过此版本'
      skipBtn.classList.toggle('hidden', isWhatsNew)
    }
    if (laterBtn) {
      laterBtn.textContent = en ? 'Remind Me Later' : '稍后提醒'
      laterBtn.classList.toggle('hidden', isWhatsNew)
    }
    if (restartBtn && !saving) {
      restartBtn.disabled = false
      restartBtn.classList.remove('is-loading')
      restartBtn.textContent = isWhatsNew
        ? (en ? 'Got it' : '知道了')
        : (en ? 'Restart & Update' : '立即重启更新')
    }
  }

  const openReleaseModal = (info, mode = 'drift') => {
    modalMode = mode === 'whatsnew' ? 'whatsnew' : 'drift'
    state.modalMode = modalMode
    renderReleaseModal(info || state.lastInfo, modalMode)
    if (modalEl) modalEl.classList.remove('hidden')
    state.modalOpen = true
    if (modalMode === 'whatsnew') state.whatsNewShown = true
    hidePill()
  }

  const handleDriftEvent = (info) => {
    state.drifting = true
    state.lastInfo = info || null
    const verToken = resolveVersionToken(info)
    const skipped = readSkippedVersion()
    state.skippedVersion = skipped
    if (verToken && skipped && skipped === verToken) {
      // 用户已明确跳过此版本：静默不弹窗、不打扰
      return
    }
    if (verToken && sessionDismissedPillVer && sessionDismissedPillVer === verToken) {
      // 本次会话已点底部胶囊「稍后再说」：静默不复燃，直到出现更新的 verToken
      return
    }
    if (verToken && sessionPostponedVer && sessionPostponedVer === verToken) {
      // 本次会话已点过「稍后提醒」：保持底部居中兜底胶囊，不反复弹大窗
      if (!state.modalOpen) showPill()
      return
    }
    openReleaseModal(info, 'drift')
  }

  const maybeOpenColdStartWhatsNew = async (statusData) => {
    if (!statusData || typeof statusData !== 'object' || state.drifting || state.modalOpen) return
    const curVer = String(statusData.currentVersion || '').trim()
    const notes = statusData.coldStartNotes
    if (!curVer || !notes || typeof notes !== 'object') return
    if (String(notes.version || '').trim() !== curVer) return

    let privacyAck = ''
    try {
      if (window.api && typeof window.api.getSetting === 'function') {
        privacyAck = String(unwrapIpcValue(await window.api.getSetting('privacy_ack')) || '').trim()
      }
    } catch {
      privacyAck = ''
    }
    const privacyEl = document.getElementById('privacy-modal')
    const privacyOpen = Boolean(privacyEl && !privacyEl.classList.contains('hidden'))
    if (privacyOpen || privacyAck !== '1') {
      // 方案 B1：全新空库首次安装（正展示 #privacy-modal）静默初始化版本，绝不双弹窗重叠
      persistLastSeenVersion(curVer)
      return
    }

    const lastSeen = await readLastSeenVersion()
    if (lastSeen && compareSemver(curVer, lastSeen) <= 0) return
    if (state.drifting || state.modalOpen) return

    const info = {
      drifted: false,
      currentVersion: curVer,
      nextVersion: curVer,
      releaseNotes: notes
    }
    state.lastInfo = info
    openReleaseModal(info, 'whatsnew')
  }

  // ---- Esc 捕获关闭「发现新版本」弹窗（不抢占更高层级的 #lightbox） ----
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !state.modalOpen) return
      const lb = document.getElementById('lightbox')
      if (lb && !lb.classList.contains('hidden')) return
      e.preventDefault()
      e.stopImmediatePropagation()
      closeModalToPill(true)
    },
    true
  )

  onLocaleChange(() => {
    if (state.modalOpen && state.lastInfo) {
      renderReleaseModal(state.lastInfo, modalMode)
    }
  })

  // ---- 主进程漂移事件 ----
  if (window.api && typeof window.api.onUpdateDrift === 'function') {
    window.api.onUpdateDrift((info) => {
      handleDriftEvent(info)
    })
  }

  // ---- 重启前兜底：主进程广播时再抢救一次草稿 ----
  if (window.api && typeof window.api.onBeforeRelaunch === 'function') {
    window.api.onBeforeRelaunch(() => {
      try {
        flushDraft()
      } catch {
        /* 落盘失败也不能挡住重启 */
      }
    })
  }

  // ---- 点击底部居中兜底胶囊文案区 → 重新呼出「发现新版本」白话弹窗 ----
  pill.addEventListener('click', (e) => {
    if (e.target && e.target.closest('#update-pill-relaunch, #update-pill-later')) return
    openReleaseModal(state.lastInfo)
  })

  // ---- 「稍后再说」：本次会话内收起底部胶囊且不再因轮询/聚焦复燃 ----
  if (later) {
    later.addEventListener('click', (e) => {
      e.stopPropagation()
      const ver = resolveVersionToken(state.lastInfo)
      if (ver) sessionDismissedPillVer = ver
      hidePill()
      toast(t('update.postponedToast'), 'warn')
    })
  }

  // ---- 胶囊一键重启 ----
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    void triggerSafeRelaunch(btn, () => t('update.relaunchBtn'))
  })

  // ---- 首帧主动拉一次状态：兼顾运行态漂移兜底 + 冷启动新版「更新说明」（方案 1C + B1）----
  if (window.api && typeof window.api.getFreshnessStatus === 'function') {
    window.api
      .getFreshnessStatus()
      .then((s) => {
        const d = s && s.data ? s.data : s
        const last = d && d.last
        if (last && last.drifted) {
          handleDriftEvent(last)
          return
        }
        if (d) {
          void maybeOpenColdStartWhatsNew(d)
        }
      })
      .catch(() => {})
  }
}

/** 供核验脚本读取 UI 状态（挂了 window.__updateDriftState，仅桌面端有本模块） */
export function getUpdateDriftState() {
  return { ...state }
}
