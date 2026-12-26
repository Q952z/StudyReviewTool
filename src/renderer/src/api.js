// ============================================================================
// api.js —— 前端通信双模适配器（v76）
// ----------------------------------------------------------------------------
// 运行时探测环境：
//   · 桌面端：preload 已通过 contextBridge 暴露 window.api（IPC 桥），直接用。
//   · 手机端：浏览器 / PWA 打开，没有 window.api —— 这里构造一个 fetch 版
//     window.api，走内置 HTTP 服务的 /api/rpc，返回与 IPC 完全一致的
//     { ok, data } 信封。业务逻辑（main.js 的 invoke()）零侵入。
//
// 同时导出：
//   · imgUrl(filename)     附件图片 URL（桌面端 appimg://，手机端 /api/attachment/）
//   · isHttpMode           是否运行在手机端 HTTP 模式
//   · unlock(pin)          PIN 换 Token
//   · mobileAuthToken()    当前 Token（无则 null）
// ============================================================================

// ---- 环境探测：window.api 已存在 = 桌面端（preload 注入的 IPC 桥）----
const isHttpMode = typeof window !== 'undefined' && !window.api

// ---- 手机端 method name → IPC 通道 映射（与 preload/index.js 逐字对应）----
const RPC_METHODS = {
  initApp: 'app:init',
  getSetting: 'settings:get',
  setSetting: 'settings:set',
  getI18nState: 'i18n:getState',
  setUiLang: 'i18n:setLang',
  getDayRecords: 'day:get',
  getRangeRecords: 'range:get',
  saveImage: 'image:save',
  saveRecord: 'record:save',
  deleteRecord: 'record:delete',
  deleteDay: 'day:delete',
  // v76.42 回收站（手机端同样可用：撤销 Toast + 设置页回收站）
  restoreRecord: 'record:restore',
  listTrashRecords: 'trash:list',
  hardDeleteTrashRecord: 'trash:hardDelete',
  emptyTrash: 'trash:empty',
  softDeleteRecordImage: 'image:softDelete',
  restoreTrashImage: 'trash:restoreImage',
  hardDeleteTrashImage: 'trash:hardDeleteImage',
  batchRestoreTrash: 'trash:batchRestore',
  batchHardDeleteTrash: 'trash:batchHardDelete',
  updateRecordContent: 'record:updateContent',
  updateRecordCategory: 'record:updateCategory',
  updateRecordFull: 'record:updateFull',
  updateRecordBody: 'record:updateBody',
  updateRecordImages: 'record:updateImages',
  // v76.43 跨天迁移（手机端也能把记录挪到别的日期）
  moveRecordDate: 'record:moveDate',
  moveDayDate: 'day:moveDate',
  updatePoint: 'point:update',
  deletePoint: 'point:delete',
  bulkSetDayCategoryTag: 'record:bulkSetCategoryTag',
  getDueReviewCards: 'review:getDue',
  getReviewTagStats: 'review:getTagStats',
  getReviewCardsByTag: 'review:getByTag',
  submitReview: 'review:submit',
  getReviewStats: 'review:getStats',
  backfillReviewCards: 'review:backfill',
  getFreeReviewCards: 'review:getFree',
  seedTodayReview: 'review:seedToday',
  exportOfflinePack: 'review:exportOfflinePack',
  importOfflineHistory: 'review:importOfflineHistory',
  // v76.28 卡片软挂起 / 恢复复习 + 已挂起列表（手机端也能挂起与恢复）
  suspendReviewCard: 'review:suspend',
  listSuspendedReviewCards: 'review:listSuspended',
  // v76.28 退出快照（手机端只读状态即可；手动触发留给电脑端/核验脚本）
  getSnapshotStatus: 'backup:snapshotStatus',
  dashboardStats: 'stats:dashboard',
  getStreak: 'stats:streak',
  recordYearRange: 'stats:yearRange',
  listTags: 'tags:list',
  listTagNames: 'tags:names',
  listCategoryNames: 'tags:categories',
  addTag: 'tags:add',
  deleteTag: 'tags:delete',
  renameCategory: 'meta:renameCategory',
  renameTag: 'meta:renameTag',
  mergeTags: 'tags:merge',
  listMemoryCards: 'memory:list',
  saveMemoryCard: 'memory:save',
  deleteMemoryCard: 'memory:delete',
  importMemoryCards: 'memory:importBatch',
  searchAll: 'search:query',
  listPeriodSummaries: 'summary:listPeriod',
  updatePeriodSummaryContent: 'summary:updatePeriodContent',
  // v76.31 周期总结「用DeepSeek总结」（与 preload 逐字对应）
  generatePeriodDeepseek: 'period:generateDeepseek',
  // v76.34 数据版本探针（与 preload 逐字对应）
  getDataVersion: 'sync:dataVersion',
  deletePeriodSummary: 'summary:deletePeriod',
  listActionSuggestion: 'action:list',
  toggleActionItem: 'action:toggle',
  // v76.43 即时知识库写盘（手机端由服务端返回 skipped，不会报错）
  flushVaultNow: 'vault:flushNow',
  applyTheme: 'theme:apply'
}

// ---- 事件订阅（手机端无主进程推送，返回 no-op 取消函数）----
const NOOP_EVENTS = new Set([
  'onAIProgress', 'onQuickRecordSaved', 'onGotoPeriodSummary', 'onOnThisDay', 'onQuickReset',
  'onRecordsChanged', // v76.21：手机端是「发起方」，不需要订阅自己触发的刷新事件
  // v76.26：版本指纹漂移 / 重启前广播 —— 手机端没有主进程，天然收不到
  'onUpdateDrift', 'onBeforeRelaunch',
  'onAppIconChanged', 'onQuickGotoDate', 'onOfflineLogsMerged', 'onResetToTodayReview',
  'onI18nChanged'
])

// ---- 手机端返回「安全默认值」的方法（避免业务代码崩）----
const DEFAULT_DATA = {
  // 手机端无桌面锁屏：initLock() 期望 'off' 字符串直接放行（返回对象会导致误弹锁屏）
  authState: () => 'off',
  getAutoLaunch: () => false,
  listAppIcons: () => [],
  getQuickShortcut: () => ({ accelerator: '', default: '', enabled: false, registered: false, error: '' })
}

// ---- Token 存储（v76.16：localStorage + IndexedDB 双持久化，永不重复输 PIN）----
// 为什么要两份：iOS Safari 在"无痕/存储受限/系统回收"场景会清掉 localStorage，
// 而 IndexedDB 更耐久；任一份还在 → 直接免密进入，绝不重新弹锁。
const TOKEN_KEY = 'srt_mobile_token'
const IDB_NAME = 'srt_auth'
const IDB_STORE = 'kv'
let tokenCache = null // null = 还没 hydrate（首次读取时才同步落盘缓存）

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no-idb'))
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => { try { req.result.createObjectStore(IDB_STORE) } catch { /* 已存在 */ } }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('idb-open-fail'))
  })
}

function idbGet(key) {
  return new Promise((resolve) => {
    idbOpen().then((db) => {
      try {
        const r = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key)
        r.onsuccess = () => resolve(r.result == null ? '' : String(r.result))
        r.onerror = () => resolve('')
      } catch { resolve('') }
    }).catch(() => resolve(''))
  })
}

function idbPut(key, value) {
  idbOpen().then((db) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(String(value), key)
    } catch { /* 忽略 */ }
  }).catch(() => {})
}

function mobileAuthToken() {
  if (tokenCache === null) {
    try { tokenCache = localStorage.getItem(TOKEN_KEY) || '' } catch { tokenCache = '' }
  }
  return tokenCache
}

function storeToken(token) {
  tokenCache = String(token || '')
  try { localStorage.setItem(TOKEN_KEY, tokenCache) } catch { /* 隐私模式 */ }
  idbPut(TOKEN_KEY, tokenCache) // 双写：任一份存活即可免密
}

/**
 * v76.16：启动期静默恢复 token。
 * localStorage 丢了就从 IndexedDB 找回并回填，保证"刷新/重开/杀后台"都免密。
 * @returns {Promise<string>} 恢复到的 token（可能为空串）
 */
async function hydrateToken() {
  let t = ''
  try { t = localStorage.getItem(TOKEN_KEY) || '' } catch { /* 隐私模式 */ }
  if (!t) {
    t = await idbGet(TOKEN_KEY)
    if (t) { try { localStorage.setItem(TOKEN_KEY, t) } catch { /* 忽略 */ } }
  }
  tokenCache = t || ''
  return tokenCache
}

/**
 * v76.16：静默校验本地 token（不发 PIN、不弹窗）。
 * @returns {Promise<true|false|null>} true=有效 / false=明确失效(已清理) / null=暂时无法确认(离线)
 * 离线返回 null 而不是 false —— 电脑关机时也要能进 App 用离线暂存，不能把人锁在门外。
 */
async function verifyToken() {
  const token = mobileAuthToken()
  if (!token) return false
  try {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = ctl ? setTimeout(() => ctl.abort(), 6000) : null
    const res = await fetch('/api/auth/status', {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctl ? ctl.signal : undefined
    })
    if (timer) clearTimeout(timer)
    const payload = await res.json().catch(() => null)
    if (payload && payload.ok && payload.data && payload.data.valid === true) return true
    if (payload && payload.ok && payload.data && payload.data.valid === false) {
      storeToken('') // epoch 变了（用户改过 PIN / 刷过二维码）→ 清掉，走解锁
      return false
    }
    return null
  } catch {
    return null // 网络不可达（电脑关机 / 不在同一 Wi-Fi）→ 视为离线
  }
}

/** 触发「需要解锁」事件（main.js 监听后呼出 PIN 码毛玻璃弹窗） */
function emitNeedAuth() {
  try {
    window.dispatchEvent(new CustomEvent('mobile:needAuth'))
  } catch {}
}

/**
 * 手机端统一 RPC 调用。无 token 时触发解锁弹窗并抛错，让 boot 流程停在解锁前。
 * @returns {Promise<{ok:boolean, data?:any, error?:string}>}
 */
async function httpRpc(channel, args) {
  const token = mobileAuthToken()
  if (!token) {
    emitNeedAuth()
    const e = new Error('请先输入 PIN 码解锁')
    e.code = 'UNAUTHORIZED'
    throw e
  }
  let res
  try {
    res = await fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ channel, args })
    })
  } catch {
    const e = new Error('无法连接到电脑端服务，请确认电脑已开机且在同一网络')
    e.code = 'NETWORK'
    throw e
  }
  if (res.status === 401) {
    storeToken('') // 过期 / 失效，清掉重新解锁
    emitNeedAuth()
    const e = new Error('PIN 码已失效，请重新解锁')
    e.code = 'UNAUTHORIZED'
    throw e
  }
  let payload = null
  try {
    payload = await res.json()
  } catch {
    const e = new Error('服务返回异常')
    e.code = 'BADRESPONSE'
    throw e
  }
  return payload && typeof payload === 'object' ? payload : { ok: false, error: '服务返回异常' }
}

/** PIN 码换 Token；成功返回 true */
async function unlock(pin) {
  let res
  try {
    res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    })
  } catch {
    throw new Error('无法连接到电脑端服务，请确认电脑已开机且在同一网络')
  }
  let payload = null
  try {
    payload = await res.json()
  } catch {
    throw new Error('服务返回异常')
  }
  if (payload && payload.ok && payload.data && payload.data.token) {
    storeToken(payload.data.token)
    return true
  }
  throw new Error((payload && payload.error) || 'PIN 码不正确')
}

/**
 * 构造手机端 window.api（Proxy：覆盖 main.js 用到的全部方法名，未映射的优雅降级）。
 */
function buildHttpApi() {
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined

      // 事件订阅 → no-op
      if (NOOP_EVENTS.has(prop)) {
        return () => () => {}
      }

      // RPC 映射
      if (RPC_METHODS[prop]) {
        const channel = RPC_METHODS[prop]
        return (...args) => httpRpc(channel, args)
      }

      // 默认值方法
      if (DEFAULT_DATA[prop]) {
        return async () => ({ ok: true, data: DEFAULT_DATA[prop]() })
      }

      // 其余桌面专属方法：优雅降级（不抛 undefined，业务 catch 后显示提示）
      return async () => ({ ok: false, error: '手机端暂不支持此功能，请在电脑端操作' })
    }
  })
}

// ---- 手机端：注入 fetch 版 window.api（在 main.js import 本模块时执行）----
if (isHttpMode) {
  window.api = buildHttpApi()
}

// ============================================================================
// 图片附件 URL：桌面端走 appimg:// 自定义协议；手机端走 /api/attachment/ + query token
// ============================================================================
export function imgUrl(filename) {
  const name = String(filename || '')
  if (!name) return ''
  if (!isHttpMode) return `appimg:///${name}`
  const token = mobileAuthToken()
  return `/api/attachment/${encodeURIComponent(name)}${token ? `?token=${encodeURIComponent(token)}` : ''}`
}

export { isHttpMode, mobileAuthToken, unlock, hydrateToken, verifyToken }
export default { imgUrl, isHttpMode, mobileAuthToken, unlock, hydrateToken, verifyToken }
