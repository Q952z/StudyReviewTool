// ============================================================================
// src/renderer/src/modules/features/navAndShell.js
// 顶部 4 枚页签磁吸弹簧排序、Tab 切换、全局搜索、启动锁屏与手机端 PIN 解锁
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { t } from '../../i18n.js'
import { unlock } from '../../api.js'
import { closeAllDropdowns, closeDatePicker, notifyFloatingOpen } from '../../ui.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'
import {
  $,
  show,
  hide,
  isImeCooling,
  confirmDialog,
  setStatus
} from '../core/domUtils.js'

export function createNavAndShellModule(ctx) {
  void appState; void callAction; void bus

let mobileUnlockResolver = null

function showMobileUnlock() {
  if (!$('#mobile-unlock-modal')) return // 桌面端无此元素
  $('#mobile-unlock-pin').value = ''
  $('#mobile-unlock-error').textContent = ''
  $('#mobile-unlock-submit').disabled = false
  // 骨架先退场（主视图仍被 body.app-booting 藏着），画面直接是"干净的白底 + 极简锁"
  hideBootSplash()
  show('#mobile-unlock-modal')
  setTimeout(() => $('#mobile-unlock-pin').focus(), 50)
}

function hideBootSplash() {
  const sp = $('#boot-splash')
  if (!sp) return
  sp.classList.add('done')
  setTimeout(() => sp.classList.add('hidden'), 260)
}

function revealApp() {
  document.body.classList.remove('app-booting')
  const sp = $('#boot-splash')
  if (!sp) return
  sp.classList.add('done')
  setTimeout(() => sp.classList.add('hidden'), 260)
}

function hideMobileUnlock() {
  hide('#mobile-unlock-modal')
}

async function onMobileUnlockSubmit() {
  const pin = $('#mobile-unlock-pin').value.trim()
  const errEl = $('#mobile-unlock-error')
  const btn = $('#mobile-unlock-submit')
  if (!pin) {
    errEl.textContent = t('mobileUnlock.errEmpty')
    return
  }
  btn.disabled = true
  errEl.textContent = ''
  try {
    await unlock(pin)
    hideMobileUnlock()
    const r = mobileUnlockResolver
    mobileUnlockResolver = null
    if (r) r()
  } catch (err) {
    errEl.textContent = err.message
  } finally {
    btn.disabled = false
  }
}

function waitForMobileUnlock() {
  showMobileUnlock()
  return new Promise((resolve) => {
    mobileUnlockResolver = resolve
  })
}

function bindMobileUnlock() {
  if (!$('#mobile-unlock-modal')) return // 桌面端无此元素
  $('#mobile-unlock-submit').addEventListener('click', onMobileUnlockSubmit)
  $('#mobile-unlock-pin').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (isImeCooling(e)) return
      onMobileUnlockSubmit()
    }
  })
  // api.js 在 401 / 无 token 时会派发 mobile:needAuth → 呼出弹窗
  window.addEventListener('mobile:needAuth', () => {
    if (!mobileUnlockResolver) waitForMobileUnlock()
  })
}

let lockMode = 'verify'

let lockContext = 'startup'

async function initLock() {
  bindLockEvents()
  const state = await ctx.invoke('authState')
  if (state === 'off') return // 密码保护未开启：直接进入，不显示锁屏
  showLock(state === 'set' ? 'set' : 'verify')
}

function showLock(mode, context = lockContext) {
  lockMode = mode
  lockContext = context
  const isSet = mode === 'set'
  const isDisable = mode === 'verify-disable'
  $('#lock-title').textContent = isSet ? t('lock.titleSet') : isDisable ? t('lock.titleDisable') : t('lock.titleUnlock')
  $('#lock-subtitle').textContent = isSet
    ? t('lock.subSet')
    : isDisable
      ? t('lock.subDisable')
      : t('lock.subUnlock')
  $('#lock-password2').classList.toggle('hidden', !isSet)
  $('#lock-password').value = ''
  $('#lock-password2').value = ''
  $('#lock-error').textContent = ''
  $('#lock-submit').textContent = isSet ? t('lock.submitSet') : isDisable ? t('lock.submitDisable') : t('lock.submitUnlock')
  $('#lock-forgot').classList.toggle('hidden', isSet || isDisable) // 关闭保护时不能走"忘记密码"绕过验证
  // v76.97：只有「在设置里主动点开启密码保护」才允许取消。
  //   ⛔ 启动流程的 set（首次设密）/ verify（解锁）绝不能露出逃逸，否则锁屏形同虚设。
  const escapable = lockContext === 'settings'
  $('#lock-close').classList.toggle('hidden', !escapable)
  $('#lock-cancel').classList.toggle('hidden', !escapable)
  show('#lock-screen')
  setTimeout(() => $('#lock-password').focus(), 50)
}

function bindLockEvents() {
  if (bindLockEvents.bound) return // 防止重复绑定
  bindLockEvents.bound = true

  const submit = () => onLockSubmit()
  $('#lock-submit').addEventListener('click', submit)

  // ---- v76.97 锁屏逃生出口 ----
  // 根因备忘：锁屏不是 .modal-mask → 全局 Esc 的 .modal-mask:not(.hidden) 查不到它；
  //   而它含 input，就算挂上 .modal-mask 也会被 isStaticMask() 拦下（防打字丢失的保护）。
  //   两条路都堵死 →「设置里点开启密码保护」曾经零出口。这里补三个显式出口。
  const closeLock = () => {
    if (lockContext !== 'settings') return // 启动流程不允许逃逸
    hide('#lock-screen')
    $('#lock-password').value = ''
    $('#lock-password2').value = ''
    $('#lock-error').textContent = ''
    lockContext = 'startup' // 复位，避免下次启动被误判成「设置态」
    lockMode = 'verify'
  }
  $('#lock-close').addEventListener('click', closeLock)
  $('#lock-cancel').addEventListener('click', closeLock)
  // ⛔ 必须 capture + stopPropagation：
  //   ① 捕获阶段抢在「全局 Esc」之前，否则 Esc 会继续去关搜索浮层/灯箱；
  //   ② 用 lock-screen 的 hidden 类判活，不能用 el.hidden（那是 DOM 属性，恒 false）。
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return
      if ($('#lock-screen').classList.contains('hidden')) return
      e.preventDefault()
      e.stopPropagation()
      if (lockContext === 'settings') closeLock()
    },
    true
  )
  // 两个输入框都支持回车提交
  for (const id of ['#lock-password', '#lock-password2']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeCooling(e)) return
        submit()
      }
    })
  }

  // 忘记密码：二次确认后清除密码哈希，回到设置模式（数据不受影响）
  $('#lock-forgot').addEventListener('click', async () => {
    const ok = await confirmDialog(
      t('lock.resetConfirmMsg'),
      { title: t('lock.resetConfirmTitle'), confirmText: t('lock.resetConfirmBtn'), isDanger: false }
    )
    if (!ok) return
    try {
      await ctx.invoke('authReset')
      showLock('set')
    } catch (err) {
      $('#lock-error').textContent = t('lock.errResetFailed', { msg: err.message })
    }
  })
}

async function onLockSubmit() {
  const pwd = $('#lock-password').value
  const err = $('#lock-error')
  err.textContent = ''

  if (lockMode === 'set') {
    const pwd2 = $('#lock-password2').value
    if (pwd.length < 1) {
      err.textContent = t('lock.errTooShort')
      return
    }
    if (pwd !== pwd2) {
      err.textContent = t('lock.errMismatch')
      $('#lock-password').value = ''
      $('#lock-password2').value = ''
      $('#lock-password').focus()
      return
    }
    try {
      await ctx.invoke('authSet', pwd) // setPassword 会同时把保护开关置为开启
      hide('#lock-screen')
      if (lockContext === 'settings') {
        await ctx.refreshPasswordSection()
        setStatus(t('lock.statusEnabled'), 'ok')
      } else {
        setStatus(t('lock.statusSet'), 'ok')
      }
    } catch (e) {
      err.textContent = t('lock.errSetFailed', { msg: e.message })
    }
    return
  }

  if (lockMode === 'verify-disable') {
    // 关闭密码保护前的身份确认（要求一4：防止被绕过关闭）
    try {
      const ok = await ctx.invoke('authVerify', pwd)
      if (!ok) {
        err.textContent = t('lock.errWrong')
        $('#lock-password').value = ''
        $('#lock-password').focus()
        return
      }
      await ctx.invoke('authDisable')
      hide('#lock-screen')
      if (lockContext === 'settings') {
        await ctx.refreshPasswordSection()
        setStatus(t('lock.statusDisabled'), 'ok')
      }
    } catch (e) {
      err.textContent = t('common.opFailed', { msg: e.message })
    }
    return
  }

  // 普通启动验证：不限制尝试次数（个人工具）
  try {
    const ok = await ctx.invoke('authVerify', pwd)
    if (ok) {
      hide('#lock-screen')
    } else {
      err.textContent = t('lock.errWrong')
      $('#lock-password').value = ''
      $('#lock-password').focus()
    }
  } catch (e) {
    err.textContent = t('lock.errVerifyFailed', { msg: e.message })
  }
}

const NAV_TAB_ORDER_LS_KEY = 'srt_nav_tab_order_v1'

const NAV_TAB_DEFAULT_ORDER = ['tab-main', 'tab-history', 'tab-dashboard', 'tab-memory']

const NAV_TAB_LEGACY_3_IDS = ['tab-history', 'tab-dashboard', 'tab-memory']

const NAV_TAB_HOLD_MS = 220

const NAV_TAB_MOVE_CANCEL_PX = 5

const NAV_TAB_SPRING_EASE = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)'

let topNavTabReorderInstalled = false

function normalizeNavTabOrder(raw) {
  let arr = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      arr = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!Array.isArray(arr)) return null
  // 向下兼容旧版 3 项持久化数组（自动前置 tab-main 无缝升级为 4 项）
  if (arr.length === NAV_TAB_LEGACY_3_IDS.length) {
    const seen3 = new Set()
    const out3 = []
    for (const id of arr) {
      if (typeof id !== 'string' || !NAV_TAB_LEGACY_3_IDS.includes(id) || seen3.has(id)) return null
      seen3.add(id)
      out3.push(id)
    }
    if (out3.length === NAV_TAB_LEGACY_3_IDS.length) return ['tab-main', ...out3]
  }
  if (arr.length !== NAV_TAB_DEFAULT_ORDER.length) return null
  const seen = new Set()
  const out = []
  for (const id of arr) {
    if (typeof id !== 'string' || !NAV_TAB_DEFAULT_ORDER.includes(id) || seen.has(id)) return null
    seen.add(id)
    out.push(id)
  }
  return out.length === NAV_TAB_DEFAULT_ORDER.length ? out : null
}

function getDraggableNavTabs(navEl) {
  if (!navEl) return []
  return Array.from(navEl.querySelectorAll('.tab')).filter((el) => NAV_TAB_DEFAULT_ORDER.includes(el.id))
}

function getCurrentNavTabOrder(navEl) {
  const ids = getDraggableNavTabs(navEl).map((el) => el.id)
  return normalizeNavTabOrder(ids) || [...NAV_TAB_DEFAULT_ORDER]
}

function applyNavTabOrder(navEl, order) {
  if (!navEl) return
  const safeOrder = normalizeNavTabOrder(order) || [...NAV_TAB_DEFAULT_ORDER]
  for (const id of safeOrder) {
    const el = document.getElementById(id)
    if (el && el.parentElement === navEl) navEl.appendChild(el)
  }
}

function persistNavTabOrder(order) {
  const safeOrder = normalizeNavTabOrder(order)
  if (!safeOrder) return
  const json = JSON.stringify(safeOrder)
  try {
    localStorage.setItem(NAV_TAB_ORDER_LS_KEY, json)
  } catch {}
  try {
    if (window.api && typeof window.api.setSetting === 'function') {
      Promise.resolve(window.api.setSetting('nav_tab_order', json)).catch(() => {})
    }
  } catch {}
}

function installTopNavTabReorder() {
  if (topNavTabReorderInstalled) return
  const nav = document.querySelector('nav.tabs')
  if (!nav) return
  topNavTabReorderInstalled = true

  // 1. 首帧同步恢复 localStorage 顺序（0 闪烁），再异步核对 DB 设置
  let lsOrder = null
  try {
    lsOrder = normalizeNavTabOrder(localStorage.getItem(NAV_TAB_ORDER_LS_KEY))
  } catch {
    lsOrder = null
  }
  if (lsOrder) applyNavTabOrder(nav, lsOrder)

  if (window.api && typeof window.api.getSetting === 'function') {
    Promise.resolve(window.api.getSetting('nav_tab_order'))
      .then((res) => {
        const val = res && typeof res === 'object' && 'ok' in res ? (res.ok ? res.data : '') : res
        const dbOrder = normalizeNavTabOrder(val)
        if (!dbOrder) return
        if (!lsOrder || dbOrder.join(',') !== lsOrder.join(',')) {
          applyNavTabOrder(nav, dbOrder)
          try { localStorage.setItem(NAV_TAB_ORDER_LS_KEY, JSON.stringify(dbOrder)) } catch {}
        }
      })
      .catch(() => {})
  }

  // 2. 拖拽后拦截紧随的一次 click，防止松手误切换页面；短按零延迟放行
  let suppressClickUntil = 0
  nav.addEventListener(
    'click',
    (e) => {
      if (Date.now() < suppressClickUntil) {
        suppressClickUntil = 0
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    },
    true
  )

  let activeDrag = null

  const clearTabStyles = (tabs) => {
    for (const el of tabs) {
      el.style.transition = ''
      el.style.transform = ''
      el.classList.remove('is-tab-dragging', 'is-tab-settling')
    }
  }

  const startLongPress = (tab, downEvent) => {
    if (activeDrag) return
    const pointerId = downEvent.pointerId
    const startX = downEvent.clientX
    const startY = downEvent.clientY
    let lastX = startX
    let holdTimer = null
    let dragging = false
    let settleTimer = null

    // 静态槽位快照（拖拽全程不动真实 DOM，杜绝 layout thrash 与弹簧中断）
    let snapTabs = []
    let virtualOrder = []
    let origLeftMap = new Map()
    let origWidthMap = new Map()
    let trackLeft = 0
    let trackGap = 0
    let originLeft = 0
    let dragWidth = 0
    let pointerOffsetX = 0
    let minVisualLeft = 0
    let maxVisualLeft = 0

    const computeVirtualLefts = (orderArr) => {
      const map = new Map()
      let x = trackLeft
      for (let i = 0; i < orderArr.length; i++) {
        const el = orderArr[i]
        map.set(el, x)
        x += (origWidthMap.get(el) || 0) + trackGap
      }
      return map
    }

    const applySiblingShifts = () => {
      const vLefts = computeVirtualLefts(virtualOrder)
      for (const el of snapTabs) {
        if (el === tab) continue
        const shiftX = Math.round(((vLefts.get(el) || 0) - (origLeftMap.get(el) || 0)) * 100) / 100
        el.style.transition = NAV_TAB_SPRING_EASE
        el.style.transform = `translate3d(${shiftX}px, 0, 0)`
      }
    }

    const cleanupListeners = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onCancel)
    }

    const releasePointerSafe = () => {
      try {
        if (tab.hasPointerCapture && tab.hasPointerCapture(pointerId)) {
          tab.releasePointerCapture(pointerId)
        }
      } catch {}
    }

    const enterDrag = () => {
      holdTimer = null
      dragging = true
      snapTabs = getDraggableNavTabs(nav)
      virtualOrder = snapTabs.slice()
      origLeftMap = new Map()
      origWidthMap = new Map()
      const rects = snapTabs.map((el) => el.getBoundingClientRect())
      for (let i = 0; i < snapTabs.length; i++) {
        origLeftMap.set(snapTabs[i], rects[i].left)
        origWidthMap.set(snapTabs[i], rects[i].width)
      }
      trackLeft = rects.length > 0 ? rects[0].left : nav.getBoundingClientRect().left
      const trackRight = rects.length > 0 ? rects[rects.length - 1].right : nav.getBoundingClientRect().right
      trackGap = rects.length >= 2 ? Math.max(0, rects[1].left - rects[0].right) : 0
      originLeft = origLeftMap.get(tab) || tab.getBoundingClientRect().left
      dragWidth = origWidthMap.get(tab) || tab.getBoundingClientRect().width
      pointerOffsetX = lastX - originLeft
      // v1.0：允许 6px 克制边界弹性余量，消除贴边硬锁感并确保首尾槽位 100% 可达
      const NAV_TAB_EDGE_OVERSHOOT = 6
      minVisualLeft = trackLeft - NAV_TAB_EDGE_OVERSHOOT
      maxVisualLeft = Math.max(minVisualLeft, trackRight - dragWidth + NAV_TAB_EDGE_OVERSHOOT)

      nav.classList.add('is-tab-reordering')
      tab.classList.add('is-tab-dragging')
      tab.style.transition = 'none'
      tab.style.transform = 'translate3d(0px, 0, 0)'
      for (const el of snapTabs) {
        if (el === tab) continue
        el.style.transition = NAV_TAB_SPRING_EASE
        el.style.transform = 'translate3d(0px, 0, 0)'
      }
      try {
        if (tab.setPointerCapture) tab.setPointerCapture(pointerId)
      } catch {}
    }

    // 55% / 45% 过阈磁吸交换 + 前沿覆盖/窄槽端点兼容（v1.0 根治任意宽窄组合首尾死锁 + 单向防抽搐）
    const updateMagneticSlots = (clampedVisualLeft) => {
      let curIdx = virtualOrder.indexOf(tab)
      if (curIdx < 0) return
      const dragLeft = clampedVisualLeft
      const dragRight = clampedVisualLeft + dragWidth
      const dragCenterX = clampedVisualLeft + dragWidth / 2
      let changed = false
      let movedRight = false

      while (curIdx < virtualOrder.length - 1) {
        const vLefts = computeVirtualLefts(virtualOrder)
        const rightEl = virtualOrder[curIdx + 1]
        const rLeft = vLefts.get(rightEl) || 0
        const rW = origWidthMap.get(rightEl) || 0
        const rRight = rLeft + rW
        const rightThreshold = Math.min(rLeft + rW * 0.55, rLeft + dragWidth * 0.42)
        const hitRightEdge = dragRight >= rRight - Math.min(10, rW * 0.15)
        if (dragCenterX > rightThreshold || hitRightEdge) {
          virtualOrder[curIdx] = rightEl
          virtualOrder[curIdx + 1] = tab
          curIdx += 1
          changed = true
          movedRight = true
        } else {
          break
        }
      }

      if (!movedRight) {
        while (curIdx > 0) {
          const vLefts = computeVirtualLefts(virtualOrder)
          const leftEl = virtualOrder[curIdx - 1]
          const lLeft = vLefts.get(leftEl) || 0
          const lW = origWidthMap.get(leftEl) || 0
          const lRight = lLeft + lW
          const leftThreshold = Math.max(lLeft + lW * 0.45, lRight - dragWidth * 0.42)
          const hitLeftEdge = dragLeft <= lLeft + Math.min(10, lW * 0.15)
          if (dragCenterX < leftThreshold || hitLeftEdge) {
            virtualOrder[curIdx] = leftEl
            virtualOrder[curIdx - 1] = tab
            curIdx -= 1
            changed = true
          } else {
            break
          }
        }
      }

      if (changed) applySiblingShifts()
    }

    const onMove = (e) => {
      if (e.pointerId !== pointerId) return
      lastX = e.clientX
      if (!dragging) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > NAV_TAB_MOVE_CANCEL_PX) {
          if (holdTimer) {
            clearTimeout(holdTimer)
            holdTimer = null
          }
          cleanupListeners()
          activeDrag = null
        }
        return
      }
      const rawVisualLeft = lastX - pointerOffsetX
      const clampedVisualLeft = Math.max(minVisualLeft, Math.min(rawVisualLeft, maxVisualLeft))
      const dx = Math.round((clampedVisualLeft - originLeft) * 100) / 100
      tab.style.transform = `translate3d(${dx}px, 0, 0)`
      updateMagneticSlots(clampedVisualLeft)
    }

    const finishDrag = (commit) => {
      if (holdTimer) {
        clearTimeout(holdTimer)
        holdTimer = null
      }
      cleanupListeners()
      releasePointerSafe()
      if (!dragging) {
        activeDrag = null
        return
      }
      dragging = false
      suppressClickUntil = Date.now() + 260

      if (!commit) {
        // Esc / 失焦取消：全员弹簧平滑回弹原位，落定后清理样式（DOM 未曾变更）
        tab.classList.remove('is-tab-dragging')
        tab.classList.add('is-tab-settling')
        for (const el of snapTabs) {
          el.style.transition = NAV_TAB_SPRING_EASE
          el.style.transform = 'translate3d(0px, 0, 0)'
        }
        if (settleTimer) clearTimeout(settleTimer)
        settleTimer = setTimeout(() => {
          clearTabStyles(snapTabs)
          nav.classList.remove('is-tab-reordering')
          activeDrag = null
          if (document.body.classList.contains('is-review-focus')) ctx.syncReviewTopbarBackdrop()
        }, 225)
        return
      }

      // 松手磁吸落槽（Snap-to-Slot）：沿弹簧吸附到目标槽位后再原子提交真实 DOM
      const finalLefts = computeVirtualLefts(virtualOrder)
      const targetDx = Math.round(((finalLefts.get(tab) || originLeft) - originLeft) * 100) / 100
      const finalOrder = virtualOrder.map((el) => el.id)
      persistNavTabOrder(finalOrder)

      tab.classList.remove('is-tab-dragging')
      tab.classList.add('is-tab-settling')
      tab.style.transition = NAV_TAB_SPRING_EASE
      tab.style.transform = `translate3d(${targetDx}px, 0, 0)`

      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = setTimeout(() => {
        applyNavTabOrder(nav, finalOrder)
        clearTabStyles(snapTabs)
        nav.classList.remove('is-tab-reordering')
        activeDrag = null
        if (document.body.classList.contains('is-review-focus')) ctx.syncReviewTopbarBackdrop()
      }, 225)
    }

    const onUp = (e) => {
      if (e.pointerId !== pointerId) return
      finishDrag(true)
    }

    const onCancel = () => {
      finishDrag(false)
    }

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && dragging) {
        e.preventDefault()
        e.stopImmediatePropagation()
        finishDrag(false)
      }
    }

    activeDrag = { cancel: onCancel }
    holdTimer = setTimeout(enterDrag, NAV_TAB_HOLD_MS)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onCancel)
  }

  for (const id of NAV_TAB_DEFAULT_ORDER) {
    const tabEl = document.getElementById(id)
    if (!tabEl) continue
    tabEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      startLongPress(tabEl, e)
    })
  }
}

function switchTab(which) {
  ctx.closeCatPopover()
  ctx.closeActiveAiMenu()
  closeDatePicker()
  closeAllDropdowns()
  notifyFloatingOpen('tab-switch')
  if (which !== 'main') ctx.flushActiveInlineEdit()
  if (typeof ctx.closeMmTagDropdown === 'function') ctx.closeMmTagDropdown()
  if (typeof resetGlobalSearch === 'function') {
    const gsEl = $('#global-search')
    const srEl = $('#search-results')
    const sbEl = $('#search-box') || document.querySelector('.search-box')
    if (
      (gsEl && gsEl.value) ||
      (srEl && !srEl.classList.contains('hidden')) ||
      (sbEl && sbEl.classList.contains('is-expanded')) ||
      globalSearchTimer
    ) {
      resetGlobalSearch({ keepFocus: false })
    }
  }
  if (which === 'review') which = 'memory'
  const historyViewEl = $('#view-history')
  const leavingHistory = historyViewEl && !historyViewEl.classList.contains('hidden') && which !== 'history'
  if (leavingHistory && ctx.dashboardDrillState) {
    ctx.clearDashboardDrillState({ restoreRange: true })
  }
  $('#tab-main').classList.toggle('active', which === 'main')
  $('#tab-history').classList.toggle('active', which === 'history')
  $('#tab-dashboard').classList.toggle('active', which === 'dashboard')
  $('#tab-memory').classList.toggle('active', which === 'memory')
  $('#view-main').classList.toggle('hidden', which !== 'main')
  $('#view-history').classList.toggle('hidden', which !== 'history')
  $('#view-dashboard').classList.toggle('hidden', which !== 'dashboard')
  $('#view-memory').classList.toggle('hidden', which !== 'memory')
  // v76.1 移动端沉浸式 + v1.0 桌面端记忆复习纯净沉浸态
  document.body.classList.toggle('immersive-review', which === 'memory')
  if (typeof ctx.setReviewFocusMode === 'function') ctx.setReviewFocusMode(which === 'memory')
  // 日期切换区仅「今日复盘」显示；其它页用 visibility:hidden 隐身但保留占位，
  // 保证右侧搜索框 / 页签位置全站固定、不左移。
  const dateNav = $('.date-nav')
  if (dateNav) dateNav.classList.toggle('date-nav-hidden', which !== 'main')
  const switchSeq = ++tabSwitchSeq
  if (which === 'main') {
    const syncMainSplits = () => {
      if (typeof ctx.clampSplitWidth === 'function') ctx.clampSplitWidth(false)
      if (typeof ctx.clampRowSplit === 'function') ctx.clampRowSplit()
      if (typeof ctx.syncInputAutoHeight === 'function') ctx.syncInputAutoHeight()
    }
    syncMainSplits()
    setTimeout(syncMainSplits, 60)
    setTimeout(() => ctx.refitMindmap($('#mindmap-container')), 80)
    setTimeout(() => ctx.refitMindmap($('#mindmap-container')), 160)
  } else if (which === 'history') {
    const suppressAuto = Boolean(ctx.suppressHistoryAutoLoad)
    ctx.initHistoryControls()
    if (suppressAuto) {
      ctx.lastRenderedHistoryView = null
      cachedHistoryVer = 0
      cachedHistoryKey = ''
      return
    }
    const histKey = [
      $('#history-mode')?.value || '',
      $('#history-week-date')?.value || '',
      $('#history-month')?.value || '',
      $('#history-year')?.value || '',
      typeof ctx.syncToday === 'function' ? ctx.syncToday() : '',
      document.documentElement.lang || ''
    ].join('|')
    // v1.0 T1-4：同 data_version 且筛选/日期/语言未变且 DOM 已就绪时 0ms 跳过重复拉库重绘；
    // 若版本号变化、首次进入或测试 Stub 未返回合法正整数则按原逻辑完整重拉。
    ctx.invoke('getDataVersion')
      .then((v) => {
        const ver = Number(v && typeof v === 'object' ? v.version : v) || 0
        const validVer = Number.isInteger(ver) && ver > 0
        if (ctx.lastSeenDataVersion !== null && ver !== ctx.lastSeenDataVersion) {
          console.log('[学习复盘工具] 数据版本已变更（' + ctx.lastSeenDataVersion + ' → ' + ver + '），历史回顾强制失效刷新')
        }
        ctx.lastSeenDataVersion = ver
        if (switchSeq !== tabSwitchSeq || $('#view-history').classList.contains('hidden')) return
        const domReady = Boolean(ctx.historyQueried) && (
          ($('#history-timeline') && $('#history-timeline').children.length > 0) ||
          ($('#history-mindmap-container') && $('#history-mindmap-container').children.length > 0)
        )
        if (validVer && domReady && ver === cachedHistoryVer && histKey === cachedHistoryKey) {
          if ($('#history-mindmap-container') && !$('#history-mindmap-container').classList.contains('hidden')) {
            setTimeout(() => ctx.refitMindmap($('#history-mindmap-container')), 80)
          }
          return
        }
        ctx.lastRenderedHistoryView = null
        Promise.resolve(ctx.loadHistory()).then(() => {
          if (validVer) {
            cachedHistoryVer = ver
            cachedHistoryKey = histKey
          }
        }).catch(() => {})
      })
      .catch(() => {
        if (switchSeq !== tabSwitchSeq || $('#view-history').classList.contains('hidden')) return
        ctx.lastRenderedHistoryView = null
        ctx.loadHistory()
      })
  } else if (which === 'dashboard') {
    const todayStr = typeof ctx.syncToday === 'function' ? ctx.syncToday() : ''
    const langKey = document.documentElement.lang || ''
    ctx.invoke('getDataVersion')
      .then((v) => {
        const ver = Number(v && typeof v === 'object' ? v.version : v) || 0
        const validVer = Number.isInteger(ver) && ver > 0
        if (switchSeq !== tabSwitchSeq || $('#view-dashboard').classList.contains('hidden')) return
        const yearVal = ($('#dash-year') && $('#dash-year').value) || ''
        const themeKey = document.body.dataset.theme || 'light'
        const accentKey = document.body.dataset.accent || 'purple'
        const dashKey = `${yearVal}|${todayStr}|${langKey}|${themeKey}|${accentKey}`
        const hm = $('#dash-heatmap')
        const domReady = Boolean(yearVal && hm && hm.width > 0)
        if (validVer && domReady && ver === cachedDashVer && dashKey === cachedDashKey) {
          return
        }
        ctx.initDashYearSelect()
          .then(() => ctx.loadDashboard())
          .then(() => {
            if (validVer) {
              const finalYear = ($('#dash-year') && $('#dash-year').value) || ''
              const finalTheme = document.body.dataset.theme || 'light'
              const finalAccent = document.body.dataset.accent || 'purple'
              cachedDashVer = ver
              cachedDashKey = `${finalYear}|${todayStr}|${langKey}|${finalTheme}|${finalAccent}`
            }
          })
          .catch((err) => console.error('[学习复盘工具] 仪表盘初始化失败：', err))
      })
      .catch(() => {
        if (switchSeq !== tabSwitchSeq || $('#view-dashboard').classList.contains('hidden')) return
        ctx.initDashYearSelect()
          .then(() => ctx.loadDashboard())
          .catch((err) => console.error('[学习复盘工具] 仪表盘初始化失败：', err))
      })
  } else if (which === 'memory') {
    ctx.enterMemory()
  }
}

let tabSwitchSeq = 0
let cachedHistoryVer = 0
let cachedHistoryKey = ''
let cachedDashVer = 0
let cachedDashKey = ''

function invalidateHistoryCache() {
  cachedHistoryVer = 0
  cachedHistoryKey = ''
}

let searchActiveIndex = -1

function setSearchActiveIndex(nextIdx) {
  const box = $('#search-results')
  const items = box ? [...box.querySelectorAll('.search-item.search-result-item')] : []
  if (!items.length || nextIdx < 0 || nextIdx >= items.length) {
    searchActiveIndex = -1
    for (const el of items) el.classList.remove('is-active')
    return
  }
  searchActiveIndex = nextIdx
  items.forEach((el, idx) => {
    const active = idx === nextIdx
    el.classList.toggle('is-active', active)
    if (active) el.scrollIntoView({ block: 'nearest' })
  })
}

let globalSearchTimer = null

function resetGlobalSearch({ keepFocus = false } = {}) {
  if (globalSearchTimer) {
    clearTimeout(globalSearchTimer)
    globalSearchTimer = null
  }
  ++searchRunSeq
  setSearchActiveIndex(-1)
  const searchInput = $('#global-search')
  const searchBox = $('#search-box') || document.querySelector('.search-box')
  const searchToggleBtn = $('#btn-search-toggle')
  const box = $('#search-results')
  if (searchInput) searchInput.value = ''
  if (box) {
    box.classList.add('hidden')
    box.innerHTML = ''
    box.scrollTop = 0
  }
  if (ctx.historyHighlight) {
    ctx.historyHighlight = ''
    const hv = $('#view-history')
    if (hv && !hv.classList.contains('hidden') && ctx.historyQueried) ctx.renderHistoryView()
  }
  if (keepFocus) {
    if (searchInput && typeof searchInput.focus === 'function') searchInput.focus()
  } else {
    if (searchBox && searchBox.classList.contains('is-expanded')) {
      searchBox.classList.remove('is-expanded')
      if (searchToggleBtn) searchToggleBtn.setAttribute('aria-expanded', 'false')
    }
    if (searchInput && document.activeElement === searchInput && typeof searchInput.blur === 'function') {
      searchInput.blur()
    }
    if (
      document.body.classList.contains('is-review-focus') &&
      document.body.classList.contains('is-review-topbar-open') &&
      !ctx.reviewTopbarHovering &&
      !ctx.isReviewTopbarLocked()
    ) {
      ctx.scheduleReviewTopbarHide(ctx.REVIEW_TOPBAR_HIDE_MS)
    }
  }
}

let searchRunSeq = 0

async function runSearch() {
  const seq = ++searchRunSeq
  searchActiveIndex = -1
  const kw = $('#global-search').value.trim()
  const box = $('#search-results')
  if (!kw) {
    box.classList.add('hidden')
    // 清空关键词时，历史视图同步取消高亮展开
    if (!$('#view-history').classList.contains('hidden')) {
      ctx.historyHighlight = ''
      ctx.renderHistoryView()
    }
    return
  }
  let results
  let tokens = []
  try {
    // v76.40：searchAll 现在返回 { tokens, items } —— tokens 是主进程实际用于匹配的分词，
    // 渲染层直接拿它高亮，保证「高亮到的就是搜到的」，也避免渲染层内置分词器导致产物被拆成多 chunk。
    const res = await ctx.invoke('searchAll', kw)
    if (seq !== searchRunSeq) return
    results = (res && res.items) || []
    tokens = (res && res.tokens) || []
  } catch (err) {
    if (seq !== searchRunSeq) return
    box.innerHTML = `<div class="search-item">${t('nav.searchFailed', { msg: err.message })}</div>`
    box.classList.remove('hidden')
    box.scrollTop = 0
    return
  }

  // 历史回顾页处于激活状态时：在当前视图（大纲/时间线）内高亮并展开命中项，
  // 思维导图模式数据本身已包含全部要点（要求三3）
  if (!$('#view-history').classList.contains('hidden') && ctx.historyQueried) {
    ctx.historyHighlight = kw
    ctx.renderHistoryView()
    // 滚动到第一个命中的展开项
    setTimeout(() => {
      const first = document.querySelector('#history-body details.hl-match, #history-body .tl-record.hl-match')
      if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 120)
  }

  box.innerHTML = ''
  if (results.length === 0) {
    box.innerHTML = `<div class="search-item">${t('nav.searchNoResults')}</div>`
  } else {
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    // v76.40 多关键词高亮：直接用主进程返回的分词（免空格拆分 + 中文分词 + 虚词过滤）
    // v76.41 ⚠️ 送进 RegExp 的分词必须转义：搜 c++ / arr[0] / *.sh / $PATH 这类含正则保留字符的输入，
    // 不转义会抛 SyntaxError 把整块结果区渲染带崩（白屏级）；再包一层 try 兜底。
    const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const mark = (s) => {
      const escaped = esc(s)
      const sorted = [...new Set(tokens.filter(Boolean).map((tk) => escapeRegExp(esc(tk))))].sort(
        (a, b) => b.length - a.length
      )
      if (!sorted.length) return escaped
      try {
        const re = new RegExp(`(&(?:amp|lt|gt|quot|#39);)|(${sorted.join('|')})`, 'gi')
        return escaped.replace(re, (m, ent) => (ent ? ent : `<mark>${m}</mark>`))
      } catch {
        /* 极端输入不拖垮整块渲染 */
        return escaped
      }
    }
    results.slice(0, 30).forEach((r, idx) => {
      const item = document.createElement('div')
      item.className = 'search-item search-result-item'
      item.innerHTML =
        `<span class="s-date">${r.date}</span>` +
        `<div class="s-snippet">${mark(r.snippet)}</div>`
      item.addEventListener('mouseenter', () => setSearchActiveIndex(idx))
      item.addEventListener('click', () => {
        resetGlobalSearch({ keepFocus: false })
        if (r.date !== ctx.currentDate) ctx.stashAndClearDraftFor(ctx.currentDate)
        ctx.currentDate = r.date
        switchTab('main')
        // v76.39：跳到该日期后，滚动居中并闪烁高亮那条记录
        ctx.loadDay().then(() => ctx.focusRecordCard(r.id))
      })
      box.appendChild(item)
    })
    if (results.length > 30) {
      const more = document.createElement('div')
      more.className = 'search-more'
      more.textContent = t('nav.searchMore', { n: results.length - 30 })
      box.appendChild(more)
    }
  }
  box.classList.remove('hidden')
  box.scrollTop = 0
}

async function gotoPeriodSummary(type) {
  // v72 + v1.0：切入前清下钻态并失效历史缓存，再按目标周期单次拉取
  if (typeof ctx.clearDashboardDrillState === 'function') ctx.clearDashboardDrillState({ restoreRange: false })
  invalidateHistoryCache()
  $('#history-mode').value = type
  // v76.7：周模式的控件值是「整周区间」文本，程序化赋值必须走 setWeekAnchor
  if (type === 'week') ctx.setWeekAnchor(ctx.currentDate)
  if (type === 'month') ctx.setHistoryMonth(ctx.currentDate)
  ctx.suppressHistoryAutoLoad = true
  switchTab('history')
  ctx.suppressHistoryAutoLoad = false
  ctx.onHistoryModeChange()
  await ctx.loadHistory()
  ctx.openClaudeHistoryModal()
}

  const api = {
    showLock,
    get lockMode() { return lockMode },
    set lockMode(v) { lockMode = v },
    get lockContext() { return lockContext },
    set lockContext(v) { lockContext = v },
    waitForMobileUnlock,
    initLock,
    installTopNavTabReorder,
    revealApp,
    switchTab,
    runSearch,
    resetGlobalSearch,
    get globalSearchTimer() { return globalSearchTimer },
    set globalSearchTimer(v) { globalSearchTimer = v },
    get searchActiveIndex() { return searchActiveIndex },
    set searchActiveIndex(v) { searchActiveIndex = v },
    setSearchActiveIndex,
    gotoPeriodSummary,
    invalidateHistoryCache,
    bindMobileUnlock
  }
  registerActions({
    showLock: api.showLock,
    waitForMobileUnlock: api.waitForMobileUnlock,
    initLock: api.initLock,
    installTopNavTabReorder: api.installTopNavTabReorder,
    revealApp: api.revealApp,
    switchTab: api.switchTab,
    runSearch: api.runSearch,
    resetGlobalSearch: api.resetGlobalSearch,
    setSearchActiveIndex: api.setSearchActiveIndex,
    gotoPeriodSummary: api.gotoPeriodSummary,
    invalidateHistoryCache: api.invalidateHistoryCache,
    bindMobileUnlock: api.bindMobileUnlock
  })
  return api
}
