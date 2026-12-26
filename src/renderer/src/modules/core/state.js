// ============================================================================
// src/renderer/src/modules/core/state.js
// 渲染层统一共享状态容器（appState）+ 跨模块动作注册表（actions）+ 轻量事件总线（bus）
// ----------------------------------------------------------------------------
// 架构约束（Step 2A）：
//   - 严禁跨模块裸 export let（ESM 只读活绑定会导致跨模块赋值抛 TypeError）；
//   - 跨模块读写状态统一托管在 appState 属性上（单源实时同步）；
//   - 同级 features/* 之间严禁互相直接 import，跨模块协作一律经 registerAction / callAction 或 bus 解耦。
// ============================================================================

export const appState = {
  // 今日复盘核心态
  appInfo: null,
  currentDate: '',
  dayRecords: [],
  lastRenderedDate: '',
  draftDirty: false,

  // 历史回顾与下钻态
  historyView: 'timeline',
  lastRenderedHistoryView: '',
  historyHighlight: null,
  historyQueried: false,
  suppressHistoryAutoLoad: false,
  historyAutoQueryTimer: null,
  dashboardDrillState: null,
  pendingFoldLevel: null,
  suppressFsExitReturnToday: false,
  lastSeenDataVersion: 0,

  // 记忆复习与灯箱交互态
  mmQueue: [],
  mmInited: false,
  offlineImportPayload: null,
  lastLightboxCloseTime: 0,
  lbCoolingTimer: null,
  reviewTopbarHovering: false,
  hasHoverPointer: false,
  lastHoverPointerX: 0,
  lastHoverPointerY: 0,

  // 顶栏搜索态
  globalSearchTimer: null
}

const actionRegistry = new Map()

export function registerAction(name, fn) {
  if (!name || typeof fn !== 'function') return
  actionRegistry.set(name, fn)
}

export function registerActions(map) {
  if (!map || typeof map !== 'object') return
  for (const [name, fn] of Object.entries(map)) {
    if (typeof fn === 'function') actionRegistry.set(name, fn)
  }
}

export function hasAction(name) {
  return actionRegistry.has(name)
}

export function callAction(name, ...args) {
  const fn = actionRegistry.get(name)
  if (typeof fn !== 'function') return undefined
  return fn(...args)
}

export const actions = {
  register: registerAction,
  registerAll: registerActions,
  has: hasAction,
  call: callAction
}

const busListeners = new Map()

export const bus = {
  on(event, fn) {
    if (!event || typeof fn !== 'function') return () => {}
    let set = busListeners.get(event)
    if (!set) {
      set = new Set()
      busListeners.set(event, set)
    }
    set.add(fn)
    return () => set.delete(fn)
  },
  off(event, fn) {
    const set = busListeners.get(event)
    if (set) set.delete(fn)
  },
  emit(event, payload) {
    const set = busListeners.get(event)
    if (!set || set.size === 0) return
    for (const fn of [...set]) {
      try {
        fn(payload)
      } catch (err) {
        console.error(`[bus] listener error for "${event}":`, err)
      }
    }
  }
}
