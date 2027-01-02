// ============================================================================
// index.js —— 主进程入口
// ----------------------------------------------------------------------------
// Electron 应用分两层：
//   主进程（本文件所在的 src/main，Node 环境）：管窗口、数据库、AI 调用、文件读写
//   界面进程（src/renderer，浏览器环境）：管你看到和点击的一切
// 两层之间通过 preload（src/preload）+ IPC 消息通信。
// ============================================================================

import { app, BrowserWindow, ipcMain, clipboard, Notification, Tray, Menu, dialog, globalShortcut, nativeTheme, nativeImage, protocol, net, screen, powerMonitor, session, safeStorage, shell } from 'electron'
import { createI18n, normalizeLangPref } from '../shared/i18n/core.js'
import zhCN from '../shared/i18n/locales/zh-CN.js'
import enUS from '../shared/i18n/locales/en-US.js'
import { CATEGORY_EN_MAP, TAG_EN_MAP } from '../shared/i18n/taxonomy.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import Database from 'better-sqlite3'
import {
  initDatabase,
  logDataStats,
  saveRecord,
  getRecordMetaById,
  getDayRecords,
  // v1.0：今天 0 条记录时，右侧导图回顾「上一次真正写过东西的那天」
  getLatestRecordDateBefore,
  getRangeRecords,
  updatePoint,
  deleteRecordsByDate,
  getExportCounts,
  updateRecordContent,
  updateRecordCategory,
  bulkSetDayCategoryTag,
  getDataVersion,
  updateRecordFull,
  updateRecordBody,
  updateRecordBodyAtomic,
  clearRecordAISummary,
  updateRecordImages,
  moveRecordToDate,
  moveDayToDate,
  deleteRecordById,
  deletePoint,
  getImageFilenamesByRecord,
  getAllReferencedImages,
  getAllReferencedFiles,
  getFileFilenamesByRecord,
  getFileFilenamesByDate,
  getSetting,
  setSetting,
  updateRecordAI,
  searchAll,
  listTags,
  mergeTags,
  deleteTag,
  addTag,
  listTagNames,
  listCategoryNames,
  renameCategoryCascade,
  renameTagCascade,
  normalizeTagAliases,
  listOfflineReviewCards,
  importOfflineReviewHistory,
  getDashboardStats,
  getStreak,
  getOnThisDayRecords,
  getRecordYearRange,
  backupDatabase,
  scrubExportedDbSecrets,
  isSensitiveDesktopSettingKey,
  runRollingBackup,
  closeDatabase,
  hasAnyRecords,
  getImageFilenamesByDate,
  trashImageFileSafe,
  savePeriodSummary,
  updatePeriodSummaryContent,
  listPeriodSummaries,
  deletePeriodSummary,
  saveActionSuggestion,
  getActionSuggestion,
  toggleActionItem,
  seedMemoryCardsIfEmpty,
  seedClaudeInstructionsIfMissing,
  listMemoryCards,
  saveMemoryCard,
  deleteMemoryCard,
  insertMemoryCards,
  getRangeRecordRows,
  quickSearchCheatSheet,
  quickListActiveGroups,
  quickSearchDirectCategory,
  recordFrecencyPick,
  quickFrecencyBoard,
  // v76.51 分类/标签被选频次 + 最近一次 AI 总结日期（提示词 3 天有效期）
  bumpMetaUsage,
  listMetaUsage,
  getLastAISummaryDate,
  // v75 艾宾浩斯间隔复习（「记忆复习」页）
  getDueReviewCards,
  getReviewCardsByTag,
  reviewCard,
  getReviewStats,
  getReviewTagStats,
  backfillReviewCards,
  // v75.1 自由复习 + 一次性放卡
  getFreeReviewCards,
  seedTodayReviewOnce,
  // v76.28 卡片软挂起 / 恢复复习 + 退出快照所需的 WAL checkpoint 与主库路径
  setReviewCardSuspended,
  listSuspendedReviewCards,
  checkpointWal,
  getDatabaseFilePath,
  // v76.42 软删除 / 回收站（records.deleted_at）
  softDeleteRecord,
  softDeleteRecordsByDate,
  restoreRecord,
  getTrashRecords,
  getTrashAll,
  getTrashCount,
  hardDeleteRecord,
  emptyTrash,
  purgeExpiredTrash,
  softDeleteRecordImage,
  recordRemovedImagesToTrash,
  restoreDeletedImage,
  hardDeleteImage,
  batchRestoreTrash,
  batchHardDeleteTrash,
  TRASH_RETENTION_DAYS
} from './db.js' // 注意：必须带 .js —— v34 曾因 './db' 与 './db.js' 混用被 rollup 当作两个模块，db.js 双实例导致 db 变量分裂（app:init 全线报 null.prepare）
import { syncActionSuggestions, buildActionSourceData, buildFullAggText } from './actionSync.js'
import { configureSafeStorage, initAIConfig, generateSummary, cancelCurrentGenerate, buildClaudeClipboardText, parseClaudeReply, buildActionClaudeClipboardText, parseActionClaudeReply, listProviders, saveProviderSettings, getProviderKey, clearProviderKey, getSelectedProvider, PROVIDERS, setImagesDir, generatePeriodSummaryText, fetchProviderModels, testProviderConnection } from './ai.js'
import { parseFileToText, isBinaryDoc, ALLOWED_FILE_EXTS } from './fileParse.js'
import { getPasswordState, setPassword, verifyPassword, clearPassword, disablePassword } from './auth.js'
import { exportDayMarkdown, moveDayMarkdownToDeleted } from './markdown.js'
import { recognizeImage } from './ocr.js'
import { seedDemoData, clearDemoData } from './demo.js'
import { buildOfflinePack, DESKTOP_PACK_PATH } from './offlinePack.js'
import { lanIPv4s } from './netpick.js'
import { extractOfflineLogs } from './offlineLogs.js'
import { initVaultSync, getVaultConfig, setVaultConfig, syncVaultNow, scheduleVaultSync, scheduleMobileVaultSync, getMobileSyncStatus, VAULT_DEFAULT_PATH } from './vaultSync.js'
// v76 内置 HTTP 服务（手机端直连）：启动 / 停止 / 状态查询 / PIN 管理
import {
  startWebServer,
  stopWebServer,
  getWebServerInfo,
  ensureOfflinePackToken,
  getMobilePin,
  setMobilePin,
  bumpTokenEpoch,
  setDesktopNotifier,
  auditAssetFreshness
} from './server.js'
// v76 手机端连接面板：一键二维码（命名导入，避免默认导入在 esbuild 下 externalize 丢失）
import { toDataURL as qrToDataURL } from 'qrcode'
// v76.26 资产指纹守卫：磁盘 app.asar 指纹巡检 + 一键安全重启
import {
  initFreshnessGuard,
  waitFreshnessInit,
  checkAssetDrift,
  checkAssetDriftWithInjection,
  onAssetDrift,
  getFreshnessStatus,
  injectDiskFingerprint,
  performSafeRelaunch,
  FRESHNESS_INTERVAL_MS
} from './assetGuard.js'
// 退出静默快照（每次正常退出在本地安全快照目录留一份最新主库副本，默认滚动保留 2 份）
import { runQuitSnapshot, inspectSnapshotDir, DEFAULT_SNAPSHOT_DIRS, DEFAULT_KEEP } from './quitSnapshot.js'

// ============================================================================
// 数据目录（跨平台）：
//   可通过 STUDY_REVIEW_DATA_DIR / SR_DATA_DIR 覆盖；
//   打包态默认使用 app.getPath('userData')/data，开发态使用项目根目录下的 data/。
// ============================================================================

const appRoot = app.isPackaged ? path.dirname(process.execPath) : app.getAppPath()

// v1.0：开发态（!app.isPackaged）按项目根路径短哈希隔离 userData，
// 避免原版软件在后台运行时，开发态 npm run dev 撞单实例锁或共享会话。
// 正式打包态严格维持标准 userData 与单实例保护；若外部已通过 --user-data-dir、
// SRT_SKIP_DEV_USERDATA=1 或 os.tmpdir() 接管 userData，则原样尊重不覆盖。
if (!app.isPackaged && process.env.SRT_SKIP_DEV_USERDATA !== '1') {
  const hasExplicitUserDataArg = process.argv.some((a) => /^--user-data-dir(?:=|$)/i.test(String(a || '')))
  let curUserData = ''
  try { curUserData = app.getPath('userData') } catch {}
  const tmpRootNorm = path.resolve(os.tmpdir()).toLowerCase()
  const inTmpAlready = Boolean(curUserData && path.resolve(curUserData).toLowerCase().startsWith(tmpRootNorm))
  if (!hasExplicitUserDataArg && !inTmpAlready) {
    try {
      const hash8 = crypto.createHash('sha256').update(path.resolve(appRoot).toLowerCase()).digest('hex').slice(0, 8)
      const devUserData = path.join(app.getPath('appData'), `${app.getName()}-dev-${hash8}`)
      app.setPath('userData', devUserData)
    } catch {}
  }
}
// v76.9：AUMID 换新值。旧值 com.studyreview.app 的任务栏图标被 Windows 图标缓存
// 钉死成 Electron 灰色原子（exe 的 PE 资源 v76.7 已逐条验证是紫水晶，标题栏也正常，
// 唯独任务栏走「AUMID → 图标缓存」这条键控路径，换图标/换 exe 都刷不掉它）。
// 换一个从未用过的 AUMID = 换一个全新的缓存键，Windows 重新从 exe/窗口图标解析 → 紫水晶。
// 通知（Notification）读的是 app.getAppUserModelId()，跟随本常量，无回归。
// ⚠️ 用户若曾把旧实例固定到任务栏，需取消固定后重新固定一次（一次性动作）。
const APP_USER_MODEL_ID = 'com.studyreview.app.win'

let dbReady = false
function getSystemLocaleSafe() {
  try {
    return (app && typeof app.getLocale === 'function' && app.getLocale()) || 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}
const mainI18n = createI18n({
  dictionaries: { 'zh-CN': zhCN, 'en-US': enUS },
  defaultLocale: 'zh-CN',
  initialPref: 'system',
  getSystemLocale: getSystemLocaleSafe
})
const mt = (key, vars) => mainI18n.t(key, vars)

function syncMainLangFromDb() {
  let pref = mainI18n.getPref()
  if (dbReady) {
    try {
      pref = normalizeLangPref(getSetting('ui_lang') || 'system')
    } catch {}
  }
  return mainI18n.setLang(pref, getSystemLocaleSafe())
}

function getMainI18nState() {
  return syncMainLangFromDb()
}

function buildPopupI18nPayload(state) {
  const dict = state && state.locale === 'en-US' ? enUS : zhCN
  return {
    ...state,
    quickDict: {
      quick: dict.quick,
      common: { unknownError: dict.common.unknownError },
      taxonomy: state && state.locale === 'en-US' ? { category: CATEGORY_EN_MAP, tag: TAG_EN_MAP } : null
    },
    lightboxDict: {
      lightbox: dict.lightbox
    }
  }
}

function broadcastI18nState(state) {
  const payload = buildPopupI18nPayload(state)
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('i18n:changed', payload)
      } catch {}
    }
  }
}

function refreshNativeLocaleUi() {
  if (process.platform === 'darwin' && tray && !tray.isDestroyed()) {
    try { tray.setContextMenu(buildMacTrayMenu()) } catch {}
  }
  if (trayMenuWin && !trayMenuWin.isDestroyed()) {
    try {
      const quitLabel = JSON.stringify(mt('tray.quit'))
      trayMenuWin.webContents
        .executeJavaScript(`window.__setQuitLabel && window.__setQuitLabel(${quitLabel})`)
        .catch(() => {})
    } catch {}
  }
  if (quickWin && !quickWin.isDestroyed()) {
    try { quickWin.setTitle(mt('quick.windowTitle')) } catch {}
  }
  if (lightboxWin && !lightboxWin.isDestroyed()) {
    try { lightboxWin.setTitle(mt('lightbox.windowTitle')) } catch {}
  }
}

function applyMainLang(nextPref) {
  const pref = normalizeLangPref(nextPref)
  if (dbReady) {
    try {
      setSetting('ui_lang', pref)
    } catch {}
  }
  const state = mainI18n.setLang(pref, getSystemLocaleSafe())
  refreshNativeLocaleUi()
  broadcastI18nState(state)
  return state
}

// v76.18：把 setAppUserModelId 提前到模块顶层（比 whenReady 更早），
// 官方推荐的最早调用点 —— 任务栏图标分组 / 通知归类的 AUMID 在窗口创建前就锁定，
// 杜绝"首帧窗口被 Windows 按 exe 内嵌 appId 归类到旧缓存键"的窗口期。
// 与 whenReady 里的两处调用幂等，不冲突。
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID)
}

// ----------------------------------------------------------------------------
// v76.19：任务栏图标的**显式固化**（注册 AUMID + IconUri），以及旧 AUMID 的注册表清理
// ----------------------------------------------------------------------------
// 背景（必须写清楚，否则下一个人还会以为"exe 里没图标"）：
//   v76.7 逐条验证过 exe 的 PE 资源是紫水晶（16/32/48/64/128/256 六档哈希与源 .ico 一致），
//   窗口标题栏也正常；唯独**任务栏按钮**图标会退回 Electron 灰色原子。
//   原因不在二进制，而在 Windows 的解析路径：任务栏按 (AppUserModelID) 去解析图标，
//   AUMID 未在注册表登记时，它退回"exe 资源 + shell 图标缓存"这条键控路径 ——
//   缓存一旦在早期版本（原子图标时期）被写脏，换图标、换 exe、甚至重装都刷不掉。
//   解法：把 AUMID 显式登记进 HKCU，并用 IconUri 直接指定我们自己的 .ico，
//   让 Windows 不再走那条被污染的缓存路径。
/** 本程序历史上用过的 AUMID（换 AUMID = 换缓存键；旧键必须清掉，否则留下幽灵自启项） */
const LEGACY_AUMIDS = ['com.studyreview.app']
/** 开机自启注册项所在位置（Windows 上 Electron 的 Run 值名 = 当时的 AppUserModelID） */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
/** reg.exe 绝对路径：直接 execFileSync 调用，不经任何 shell */
const REG_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')

/** 执行一条 reg.exe 命令；成功返回 true。绝不抛错、绝不弹窗（图标/自启都不该挡住启动） */
function runReg(args) {
  try {
    execFileSync(REG_EXE, args, { stdio: 'ignore', windowsHide: true, timeout: 8000 })
    return true
  } catch {
    return false
  }
}

/** 注册项（键）是否存在 */
function regKeyExists(key) {
  return runReg(['query', key])
}

/**
 * 读一条注册表值的内容（v76.19 自检用）。
 * ⚠️ 只用于**纯 ASCII** 的值（如路径）—— reg.exe 按控制台代码页输出，中文值会乱码，
 *    所以这里刻意不读 DisplayName 之类的本地化字符串。
 * @returns {string} 值内容；不存在或读取失败返回 ''
 */
function regReadValue(key, value) {
  try {
    const out = execFileSync(REG_EXE, ['query', key, '/v', value], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    const line = String(out).split(/\r?\n/).find((l) => l.trim().startsWith(value))
    const m = line ? line.trim().match(/^\S+\s+REG_\w+\s+(.*)$/) : null
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

/**
 * v76.19：清理旧 AUMID 名下的开机自启注册项 —— 这是一条"关不掉"的真实缺陷。
 * Windows 上 `setLoginItemSettings` 写的 Run 值名 = **当时的 AppUserModelID**。
 * v76.9 把 AUMID 从 `com.studyreview.app` 改成 `com.studyreview.app.win` 之后：
 *   ① 系统仍按**旧值名**那条开机拉起本程序（带 --hidden，静默入托盘）；
 *   ② 设置页按**新值名**查询 → 永远显示"自启未开启"，开关拨到关也删不掉旧值名 →
 *      **用户以为关了，实际每次都开机自启**。
 * 只删值名恰好等于本程序历史 AUMID 的项（值名本身即唯一标识，不会误伤其它程序）。
 * @returns {number} 实际清理掉的条数
 */
function purgeLegacyLaunchEntry() {
  if (process.platform !== 'win32') return 0
  let removed = 0
  for (const old of LEGACY_AUMIDS) {
    if (runReg(['delete', RUN_KEY, '/v', old, '/f'])) removed += 1
  }
  if (removed) {
    console.log(`[学习复盘工具] 已清理 ${removed} 条旧 AUMID 的开机自启注册项（旧值名：${LEGACY_AUMIDS.join(', ')}）`)
  }
  return removed
}

/**
 * v76.19：判断路径是否落在**系统临时目录**里。
 * 为什么需要这道守卫：本程序只在 `--user-data-dir=<临时目录>` 的调试 / 核验实例下才会出现这种路径，
 * 而临时目录随时会被清理 —— 把它登记给 Windows 只会留下一条**失效的 IconUri**，
 * 让系统解析 AUMID 图标时扑空（进而退回 exe 资源 + 图标缓存那条老路）。
 * 策略：临时实例照样登记 DisplayName（通知身份需要），但**绝不让它覆盖正式的 IconUri**。
 */
function isTempPath(p) {
  try {
    const tmp = path.resolve(os.tmpdir()).toLowerCase()
    return path.resolve(p).toLowerCase().startsWith(tmp)
  } catch {
    return false
  }
}

/**
 * v76.19：把 AppUserModelID 显式注册进 HKCU，并用 IconUri 指定任务栏图标文件。
 * @param {string} [iconPath] 落盘后的真实 .ico 路径（见 materializeIcon）
 * @returns {boolean} 是否写入成功
 */
function registerAppUserModelId(iconPath) {
  if (process.platform !== 'win32') return false
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`
  try {
    // v76.43：通知弹窗顶部标题行由 AUMID 的 DisplayName 渲染，统一为 StudyReviewTool
    //（与窗口标题 / 任务栏 / 托盘同一口径；exe 名与 productName 仍是「学习复盘工具」）
    runReg(['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', 'StudyReviewTool', '/f'])
    if (iconPath && isTempPath(iconPath)) {
      // 临时实例：只登记身份，不动 IconUri（保住正式路径不被临时目录覆盖）
      console.log(`[学习复盘工具] IconUri 跳过登记（图标在临时目录，登记只会留下失效路径）：${iconPath}`)
    } else if (iconPath && fs.existsSync(iconPath)) {
      // 注册表里的路径统一用反斜杠（Windows 侧解释 IconUri 不做正斜杠兼容）
      runReg(['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', iconPath.replace(/\//g, '\\'), '/f'])
    }
    // 旧 AUMID 的注册项一并清掉：留着会让 shell 与通知分类产生歧义
    for (const old of LEGACY_AUMIDS) runReg(['delete', `HKCU\\Software\\Classes\\AppUserModelId\\${old}`, '/f'])
    console.log(`[学习复盘工具] 已注册 AppUserModelID ${APP_USER_MODEL_ID}（IconUri=${iconPath || '未指定'}）`)
    return true
  } catch (err) {
    console.warn('[学习复盘工具] 注册 AppUserModelID 失败（不影响启动）：', err && err.message)
    return false
  }
}

// ============================================================================
// 静默启动：开机自启时系统用 `--hidden` 参数拉起本程序，
// 此时不显示主窗口、只挂系统托盘在后台常驻；用户手动双击则不带该参数，正常弹窗。
// ----------------------------------------------------------------------------
// v74：判定改为**双重条件** ——
//   ① 命令行带 --hidden / --silent（两个都认）：
//      参数是我们自己在 setLoginItemSettings 里注入的，Windows 注册表 Run 项启动时
//      必定带上，是 Windows 上唯一可靠的判据。
//   ② app.getLoginItemSettings().wasOpenedAtLogin：
//      ⚠️ **仅 macOS 有效**（Electron 43 的 electron.d.ts 明确标注 @platform darwin），
//      Windows 上该字段不存在、恒为 undefined。所以必须做平台判断，
//      绝不能拿"注册表里存在自启项"当判据 —— 那样每次手动双击都会被误判成静默启动，
//      主窗口将永远不弹（比不静默严重得多）。
// ============================================================================
const START_HIDDEN_FLAGS = ['--hidden', '--silent']
const startHiddenByArg = process.argv.some((a) => START_HIDDEN_FLAGS.includes(String(a).toLowerCase()))

/** macOS：是否由系统登录项自动拉起（Windows/Linux 恒为 false，原因见上） */
function openedAtLogin() {
  if (process.platform !== 'darwin') return false
  try {
    return app.getLoginItemSettings().wasOpenedAtLogin === true
  } catch {
    return false
  }
}

/**
 * 是否「静默启动」= 桌面零弹窗、只挂托盘常驻。
 * ⚠️ 用 let 而非 const：macOS 的 wasOpenedAtLogin 要等 app ready 后才查得准，
 *    在 whenReady 开头赋值（见下方 ⓪），createWindow() 之前一定已完成。
 */
let isSilentStart = startHiddenByArg

// 跨平台数据目录解析：环境变量优先 → 打包态走标准 userData/data → 开发态走项目根 data/
const envDataDir = String(process.env.STUDY_REVIEW_DATA_DIR || process.env.SR_DATA_DIR || '').trim()
const dataDir = envDataDir
  ? path.resolve(envDataDir)
  : (app.isPackaged ? path.join(app.getPath('userData'), 'data') : path.join(appRoot, 'data'))
const markdownDir = path.join(dataDir, 'markdown')
const imagesDir = path.join(dataDir, 'images')
const filesDir = path.join(dataDir, 'files')
const logsDir = path.join(dataDir, 'logs')
// v62 数据库滚动备份目录（每天一份一致性快照，仅保留最近 7 份）
const backupsDir = path.join(dataDir, 'backups')
// 知识库同步：注入原件归档的来源目录（images/files → Obsidian Vault/90 归档/原件）
initVaultSync({ imagesDir, filesDir, logsDir })

// ============================================================================
// 图片附件：appimg:// 自定义协议（界面用它安全地读取 data/images/ 里的图片）
// ----------------------------------------------------------------------------

// 必须在 app ready 之前注册协议声明
protocol.registerSchemesAsPrivileged([
  { scheme: 'appimg', privileges: { standard: false, stream: true, supportFetchAPI: true, bypassCSP: false } }
])

/** 校验文件名安全（只允许生成的格式，防止目录穿越） */
function safeImageName(name) {
  const clean = path.basename(String(name || ''))
  return /^[a-z0-9_]+\.(png|jpg|jpeg|gif|webp|svg)$/i.test(clean) ? clean : null
}

/**
 * v1.0：轻量化 SVG 安全净化（保留全部矢量路径/样式/渐变/viewBox，剥离脚本与外链风险）
 * 若仅有 viewBox 缺显式正数 width/height（或为百分比），按 viewBox 宽高回填防渲染塌陷。
 */
function sanitizeSvgBuffer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error(mt('error.emptyImageContent'))
  if (buf.length > 15 * 1024 * 1024) throw new Error(mt('error.imageTooLarge'))
  let svg = buf.toString('utf8').replace(/^\uFEFF/, '').trim()
  svg = svg
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')
  const svgStart = svg.search(/<svg(?:\s|>)/i)
  if (svgStart < 0) throw new Error(mt('error.unsupportedImageFormat'))
  if (svgStart > 0) svg = svg.slice(svgStart)
  const svgEnd = svg.toLowerCase().lastIndexOf('</svg>')
  if (svgEnd >= 0) svg = svg.slice(0, svgEnd + 6)
  // 剥离危险可执行/嵌入元素
  svg = svg
    .replace(/<(script|iframe|object|embed|foreignObject)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed|foreignObject)\b[^>]*\/?>/gi, '')
  // 剥离所有 on* 事件属性（循环防嵌套绕过）
  let prev = ''
  while (prev !== svg) {
    prev = svg
    svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  }
  // 剥离危险伪协议与外部 href / @import / url(http...)
  svg = svg
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^"]*"|'\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^']*')/gi, '')
    .replace(/\s+src\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^"]*"|'\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^']*')/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|\/\/|javascript:|vbscript:)[^)]*\)/gi, 'none')
    .replace(/@import\s+[^;]+;?/gi, '')
  // 补齐 xmlns 与缺失的 width/height（仅从 viewBox 回填正数值）
  svg = svg.replace(/<svg\b([^>]*)>/i, (full, attrs) => {
    let next = attrs || ''
    if (!/\bxmlns\s*=/i.test(next)) next += ' xmlns="http://www.w3.org/2000/svg"'
    const vbMatch = next.match(/\bviewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i)
    if (vbMatch) {
      const vbW = parseFloat(vbMatch[3])
      const vbH = parseFloat(vbMatch[4])
      if (Number.isFinite(vbW) && vbW > 0 && Number.isFinite(vbH) && vbH > 0) {
        const wStr = String(Math.round(vbW * 100) / 100)
        const hStr = String(Math.round(vbH * 100) / 100)
        const wAttr = next.match(/\bwidth\s*=\s*["']([^"']*)["']/i)
        const hAttr = next.match(/\bheight\s*=\s*["']([^"']*)["']/i)
        const isPosPx = (v) => /^\s*\d+(?:\.\d+)?(?:px)?\s*$/i.test(String(v || '')) && parseFloat(v) > 0
        if (!wAttr) next += ` width="${wStr}"`
        else if (!isPosPx(wAttr[1])) next = next.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${wStr}"`)
        if (!hAttr) next += ` height="${hStr}"`
        else if (!isPosPx(hAttr[1])) next = next.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${hStr}"`)
      }
    }
    return `<svg${next}>`
  })
  const out = Buffer.from(svg, 'utf8')
  if (!out.length) throw new Error(mt('error.emptyImageContent'))
  if (out.length > 15 * 1024 * 1024) throw new Error(mt('error.imageTooLarge'))
  return out
}

function isPrivateOrBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.local') || h === '::1') return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true
  const m172 = h.match(/^172\.(\d+)\./)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
  return false
}

function sanitizeAttachmentNames(list, validator, maxCount = 10) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    const clean = validator(raw)
    if (clean) out.push(clean)
    if (out.length >= maxCount) break
  }
  return out
}

function resolveContainedPath(baseDir, filename, validator) {
  const clean = validator(filename)
  if (!clean) return null
  const baseAbs = path.resolve(baseDir)
  const targetAbs = path.resolve(baseAbs, clean)
  if (!targetAbs.startsWith(baseAbs + path.sep)) return null
  return { clean, targetAbs }
}

// ============================================================================
// 窗口
// ============================================================================

/** 主窗口引用（单实例聚焦时用到） */
let mainWindow = null
/** v1.0：记录主窗口渲染进程当前是否处于假死/未响应态（用于绕过托盘拦截强制关闭） */
let mainWindowUnresponsive = false
let unresponsivePromptOpen = false

/**
 * 图标的候选路径（开发 / 打包环境位置不同）。
 *
 * ⚠️ v76.7 顺序调整：打包环境**把 app.asar.unpacked 提到第一位**。
 * 原因：`resources/**` 被 asarUnpack 解到 app.asar.unpacked，那里是**真实文件**，
 * Chromium / nativeImage / Tray 这些原生接口百分百读得到；而排在后面的
 * `app.asar/resources/icon.ico` 是**档案内路径** —— Node 的 fs 能透明读到，
 * 但原生接口不一定，读不到时会「静默」落回 Electron 默认图标（灰色原子）。
 * 旧顺序把档案内路径排在最后仍可能命中（当前 asarUnpack 是开着的，所以线上一直是好的），
 * 但这是一条**隐式依赖**：哪天 asarUnpack 里去掉 resources/**，图标就会无声退化。
 * 现在改成「真实文件优先」，并且下面会校验签名 + 落盘，彻底掐掉这条隐式依赖。
 */
function iconCandidates(ext = 'png') {
  const filename = ext === 'png' ? 'icon.png' : 'icon.ico'
  return app.isPackaged
    ? [
        path.join(process.resourcesPath, 'app.asar.unpacked', 'resources', filename),
        path.join(process.resourcesPath, 'resources', filename),
        path.join(process.resourcesPath, filename),
        // 最后才考虑档案内路径（readIconBytes 用 readFileSync，能读到 asar 内文件）
        path.join(process.resourcesPath, 'app.asar', 'resources', filename)
      ]
    : [path.join(appRoot, 'resources', filename), path.join(appRoot, 'build', filename)]
}

/** 图标文件签名校验：ICO = 00 00 01 00，PNG = 89 50 4E 47。防"文件存在但是空壳/写坏" */
function isIconBytes(buf, ext) {
  if (!buf || buf.length < 8) return false
  return ext === 'ico'
    ? buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00
    : buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
}

/** 解析 ICO 目录里带哪些尺寸（16/32/48/64/128/256）。任务栏吃的是小尺寸，缺 16×16 会糊或被系统忽略 */
function icoSizes(buf) {
  try {
    if (!isIconBytes(buf, 'ico')) return []
    const count = buf.readUInt16LE(4)
    const out = []
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16
      if (off + 16 > buf.length) break
      const w = buf[off] || 256
      if (!out.includes(w)) out.push(w)
    }
    return out.sort((a, b) => a - b)
  } catch {
    return []
  }
}

/**
 * 取第一个「存在 + 非空 + 签名正确」的图标字节。
 * 用 readFileSync 而不是 copyFileSync —— Electron 给 fs 打了 asar 补丁，
 * readFileSync 能透明读到 app.asar 里的文件，copyFileSync 不保证能。
 * @returns {{buf:Buffer, path:string}|null}
 */
function readIconBytes(ext = 'png') {
  for (const p of iconCandidates(ext)) {
    try {
      if (!fs.existsSync(p)) continue
      if (fs.statSync(p).size <= 0) continue
      const buf = fs.readFileSync(p)
      if (isIconBytes(buf, ext)) return { buf, path: p }
    } catch {}
  }
  return null
}

/** 找到的第一个合法图标路径（找不到返回 null） */
function resolveIconFile(ext = 'png') {
  const found = readIconBytes(ext)
  return found ? found.path : null
}

/**
 * 把图标落成 userData 下的**真实文件**后再用。
 * 打包后图标若只在 app.asar 里，Node 的 fs 读得到，但 Tray / nativeImage / 窗口图标
 * 这类原生接口不一定读得到 asar 内的路径 —— 会"静默不显示"或落回默认图标。
 * 所以统一拷成真实文件。每次启动都从源覆盖，保证图标升级后同步刷新。
 * @param {'png'|'ico'} ext dest 的扩展名由它决定（托盘用 png，Windows 窗口用 ico）
 * @param {string} [key] v76.19：指定图标套（resources/icons/<key>/icon.<ext>）。
 *        传了就优先用它 —— 这样「窗口图标 / 任务栏 IconUri」与 exe 内嵌的 win.icon 同源，
 *        不会再出现"exe 一套紫水晶、窗口另一套"的不一致。
 * @returns {string|null} 落盘后的路径
 */
function materializeIcon(ext = 'png', key = '') {
  const dest = path.join(app.getPath('userData'), ext === 'png' ? 'tray-icon.png' : 'window-icon.ico')
  let found = null
  if (key) {
    try {
      const buf = readAppIconFile(key, ext === 'png' ? 'icon.png' : 'icon.ico')
      if (buf && isIconBytes(buf, ext)) found = { buf, path: `resources/icons/${key}/icon.${ext}` }
    } catch {}
  }
  if (!found) found = readIconBytes(ext)
  try {
    if (!found) {
      // 源找不到时若 dest 已有历史副本仍可兜底（升级期的过渡场景）
      return fs.existsSync(dest) && fs.statSync(dest).size > 0 ? dest : null
    }
    fs.writeFileSync(dest, found.buf)
    return dest
  } catch (err) {
    console.error(`[学习复盘工具] 图标准备失败（${ext}）：`, err)
    return fs.existsSync(dest) ? dest : null
  }
}

/**
 * 窗口 / 任务栏图标路径（Windows 优先 ico —— 任务栏小尺寸需要 ico 里的多尺寸条目，
 * PNG 缩放在 16×16 下会糊）。先落成真实文件再返回，杜绝 asar 内路径带来的原生读取失败。
 */
function windowIconPath() {
  const prefer = process.platform === 'win32' ? ['ico', 'png'] : ['png', 'ico']
  // v76.19：先按「当前选中的图标套」取（与 exe 内嵌 win.icon 同源），再退回通用候选。
  const key = activeIconKey()
  for (const ext of prefer) {
    const p = materializeIcon(ext, key)
    if (p) return p
  }
  for (const ext of prefer) {
    const p = materializeIcon(ext)
    if (p) return p
  }
  return undefined // 找不到就交给 Electron 用默认图标，不能因为图标挡住启动
}

/**
 * v76.19：BrowserWindow.icon 的最终入参。
 * Windows 上**必须给 .ico 路径字符串**，不能换成 nativeImage：
 * Electron 的 nativeImage 只解码 PNG/JPEG，喂 .ico 会得到空图（isEmpty()===true）→
 * Chromium 反而落回默认图标。官方文档也是"Windows 推荐用 ICO 图标"（路径交由系统装载，
 * 这样 16/24/32 等小尺寸条目才会被原样取用，而不是从大图缩放）。
 * 非 Windows 才走 nativeImage（那边没有 .ico 这回事）。
 */
function windowIconOption() {
  const p = windowIconPath()
  if (!p) return undefined
  if (process.platform === 'win32') return p
  try {
    const img = nativeImage.createFromPath(p)
    if (img && !img.isEmpty()) return img
  } catch {}
  return p
}

// ============================================================================
// 应用图标切换（设置页「应用图标」）：精选 4 大类，选择后立即生效并持久化
// ----------------------------------------------------------------------------

/** 可选图标 key 白名单（与 resources/icons/<key>/ 目录一一对应；
 *  图形由 scripts/gen-4gems.mjs 产出，.ico 尺寸阶梯由 scripts/regen-icons-v7619.mjs 重建） */
const APP_ICON_KEYS = ['purple-gradient', 'gray-gradient', 'purple-outline']
const APP_ICON_DEFAULT = 'purple-gradient'

/** v76.19：当前生效的图标 key（settings 里存的值不在白名单时回退默认） */
function activeIconKey() {
  const k = getSetting('app_icon')
  return APP_ICON_KEYS.includes(k) ? k : APP_ICON_DEFAULT
}

/**
 * 读取某套图标目录下的文件字节（打包环境兼容 asar 内 / asar.unpacked 两种位置）。
 * v76.7：候选顺序改成 **app.asar.unpacked 优先** —— 那是 asarUnpack 解出来的真实文件，
 * 原生接口（nativeImage / Tray）读它最稳；档案内路径排最后（fs 能读，原生接口不一定）。
 */
function readAppIconFile(key, filename = 'icon.png') {
  const rel = path.join('resources', 'icons', key, filename)
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'app.asar.unpacked', rel),
        path.join(process.resourcesPath, rel),
        path.join(process.resourcesPath, 'app.asar', rel)
      ]
    : [path.join(appRoot, rel)]
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return fs.readFileSync(p)
    } catch {}
  }
  return null
}

/** 兼容旧调用名（预览图 / 托盘仍按「取 png」语义使用） */
function readAppIconPng(key, filename = 'icon.png') {
  return readAppIconFile(key, filename)
}

/** v1.0：优先加载小尺寸光学补偿托盘图（tray-16/24/32.png 按 scaleFactor 组合），缺失时无缝回退 icon.png */
function buildTrayNativeImage(key) {
  const safeKey = APP_ICON_KEYS.includes(key) ? key : APP_ICON_DEFAULT
  const specs = [
    { file: 'tray-16.png', size: 16, scaleFactor: 1 },
    { file: 'tray-24.png', size: 24, scaleFactor: 1.5 },
    { file: 'tray-32.png', size: 32, scaleFactor: 2 }
  ]
  const reps = []
  for (const sp of specs) {
    const buf = readAppIconFile(safeKey, sp.file)
    if (buf && isIconBytes(buf, 'png')) reps.push({ ...sp, buf })
  }
  if (reps.length > 0) {
    const img = nativeImage.createEmpty()
    for (const r of reps) {
      img.addRepresentation({ scaleFactor: r.scaleFactor, width: r.size, height: r.size, buffer: r.buf })
    }
    if (!img.isEmpty()) return img
  }
  const fallbackBuf = readAppIconPng(safeKey)
  if (!fallbackBuf) return null
  const fallbackImg = nativeImage.createFromBuffer(fallbackBuf)
  if (!fallbackImg || fallbackImg.isEmpty()) return null
  if (process.platform === 'darwin') {
    try {
      const img1x = fallbackImg.resize({ width: 18, height: 18 })
      const img2x = fallbackImg.resize({ width: 36, height: 36 })
      const retinaImg = nativeImage.createEmpty()
      const buf1x = img1x && !img1x.isEmpty() ? img1x.toPNG() : null
      const buf2x = img2x && !img2x.isEmpty() ? img2x.toPNG() : null
      if (buf1x && buf1x.length > 0) {
        retinaImg.addRepresentation({ scaleFactor: 1, width: 18, height: 18, buffer: buf1x })
      }
      if (buf2x && buf2x.length > 0) {
        retinaImg.addRepresentation({ scaleFactor: 2, width: 36, height: 36, buffer: buf2x })
      }
      if (!retinaImg.isEmpty()) return retinaImg
    } catch {
      /* 回退至单倍率缩放 */
    }
  }
  const targetSize = process.platform === 'darwin' ? 18 : 32
  try {
    return fallbackImg.resize({ width: targetSize, height: targetSize })
  } catch {
    return fallbackImg
  }
}

/**
 * 把指定 key 的图标应用到主窗口（标题栏/任务栏）与托盘。
 * 失败时回退默认图标并 console.warn，绝不能因图标问题崩掉应用。
 * @param {string} key 图标 key（白名单外一律回退默认）
 * @param {{persist?: boolean}} opts persist=true 时写入 settings（键 app_icon）
 * @returns {string} 实际生效的 key
 */
/**
 * v76.29：最近一次图标应用的事实记录。
 * 为什么要有它：图标"看起来换没换"是纯视觉判断，核验脚本无法断言；
 *   而 setIcon 到底有没有被调用、用的是 ico 还是 png、托盘/任务栏各自成功与否 ——
 *   这些是**可断言的事实**。故在这里落一份结构化记录，由 `appicon:lastApplied` 暴露。
 */
let lastIconApply = { key: '', setIcon: false, taskbar: false, tray: false, src: '', at: '', error: '' }

function applyAppIcon(key, { persist = false } = {}) {
  const safeKey = APP_ICON_KEYS.includes(key) ? key : APP_ICON_DEFAULT
  if (safeKey !== key) {
    console.warn(`[学习复盘工具] 未知的图标 key「${key}」，已回退默认 ${APP_ICON_DEFAULT}`)
  }
  try {
    // v76.7：窗口图标优先用该套的 ico（含 16×16 等多尺寸条目，标题栏 / Alt-Tab 各取所需），
    // 没有 ico 才退回 png；托盘仍用 png（Tray 对 ico 的支持不如 png 稳）。
    const winExt = process.platform === 'win32' ? 'ico' : 'png'
    const winBuf = readAppIconFile(safeKey, `icon.${winExt}`) || readAppIconPng(safeKey)
    const trayImg = buildTrayNativeImage(safeKey)
    if (!winBuf && !trayImg) throw new Error(mt('error.iconMissing', { key: safeKey }))
    const winImg = winBuf ? nativeImage.createFromBuffer(winBuf) : null
    const winOk = !!winImg && !winImg.isEmpty()
    const trayOk = !!trayImg && !trayImg.isEmpty()
    if (!winOk && !trayOk) throw new Error(mt('error.iconDecodeFailed'))
    let windowIconApplied = false
    let taskbarApplied = false
    let trayApplied = false
    // setIcon 只作用于窗口标题栏 / Alt-Tab。
    // 任务栏按钮图标走的是 Windows 自己的解析路径：**已登记的 AUMID → IconUri**，
    // 未登记则退回"exe 资源 + shell 图标缓存"。所以这里除了 setIcon，还要把 IconUri
    // 重新指向新图标（见下方 v76.19 块）—— 否则设置页换了图标、任务栏却纹丝不动。
    // （历史实测：hide+show / min+restore / skipTaskbar / SetClassLongPtr(GCLP_HICON)
    //  这几种"运行时换任务栏图标"的手段在 Win11 上都不生效，别再去试。）
    // v76.29：窗口左上角图标 —— **任何一份能解码的图都拿来 setIcon**。
    //   原实现只在 winOk（ico 解码成功）时才 setIcon；一旦 ico 缺失/解码失败，
    //   托盘靠 png 照样换了，窗口左上角却纹丝不动 —— 正是"只有托盘更新"的成因。
    //   兜底后：ico 优先（含 16/24/32 多尺寸，标题栏取小尺寸更清晰），没有就用 png。
    const finalImg = winOk ? winImg : trayOk ? trayImg : null
    if (finalImg && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setIcon(finalImg)
      windowIconApplied = true
    }
    if (process.platform === 'darwin' && finalImg && app.dock && typeof app.dock.setIcon === 'function') {
      try { app.dock.setIcon(finalImg) } catch {}
    }
    // 前端热替换：把新图标的预览图广播给渲染层，任何带 [data-appicon] 的节点就地换 src，
    // 无需重启软件（需求：双端实时生效）。
    const previewBuf = readAppIconPng(safeKey, 'preview.png') || readAppIconPng(safeKey)
    broadcastAppIconChanged(safeKey, previewBuf)
    // v76.19：同步任务栏（AUMID → IconUri）。单独 try/catch —— 失败不能影响图标切换本身。
    if (process.platform === 'win32' && winOk) {
      try {
        const materialized = materializeIcon(winExt, safeKey)
        if (materialized) { registerAppUserModelId(materialized); taskbarApplied = true }
      } catch (err) {
        console.warn('[学习复盘工具] 同步任务栏图标失败（不影响窗口图标）：', err && err.message)
      }
    }
    if (trayOk && tray && !tray.isDestroyed()) {
      // v1.0：优先使用多 DPI 光学补偿 trayImg（含 1x/1.5x/2x 表征）；普通图标已在 buildTrayNativeImage 中 32px 重采样
      tray.setImage(trayImg)
      trayApplied = true
    }
    lastIconApply = {
      key: safeKey,
      setIcon: windowIconApplied,
      taskbar: taskbarApplied,
      tray: trayApplied,
      src: winOk ? 'ico' : trayOk ? 'png' : '',
      at: new Date().toISOString(),
      error: ''
    }
    if (persist) setSetting('app_icon', safeKey)
    return safeKey
  } catch (err) {
    console.warn('[学习复盘工具] 应用图标切换失败，保持原图标：', err.message)
    lastIconApply = {
      key: APP_ICON_DEFAULT,
      setIcon: false,
      taskbar: false,
      tray: false,
      src: '',
      at: new Date().toISOString(),
      error: String((err && err.message) || err)
    }
    if (persist) {
      try { setSetting('app_icon', APP_ICON_DEFAULT) } catch {}
    }
    return APP_ICON_DEFAULT
  }
}

/**
 * v76.29：把「图标已切换」广播给所有渲染层，前端有 [data-appicon] 的节点就地换 src。
 * 主窗口与快捷窗口都发；任一发失败都不影响图标本身（单独 try/catch）。
 */
function broadcastAppIconChanged(key, pngBuf) {
  try {
    const dataUrl = pngBuf ? `data:image/png;base64,${pngBuf.toString('base64')}` : ''
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (!w.isDestroyed()) w.webContents.send('appicon:changed', { key, dataUrl })
      } catch { /* 单窗口发送失败不影响其余 */ }
    }
  } catch { /* 广播失败不影响图标切换本身 */ }
}

/**
 * v76.31：读取上次记忆的非全屏窗口尺寸（settings.window_size = JSON {"width","height"}）。
 * 缺失 / 脏数据一律返回 null（回落 1280x840 默认）；数值 clamp 到窗口 min 尺寸内，
 * 防止历史脏值（如小于 minWidth:1000）导致窗口创建异常。
 */
function readSavedWindowSize() {
  try {
    const o = JSON.parse(getSetting('window_size') || 'null')
    if (!o || typeof o !== 'object') return null
    const width = Math.min(Math.max(Number(o.width) || 0, 800), 3840)
    const height = Math.min(Math.max(Number(o.height) || 0, 620), 2160)
    if (!width || !height) return null
    return { width: width, height: height }
  } catch { return null }
}

/** v1.0 + v1.0：彻底销毁隐藏辅助子窗口（quickWin / lightboxWin / trayMenuWin），防止 window-all-closed 无法触发 */
function destroyAuxiliaryWindows() {
  for (const w of [lightboxWin, quickWin, trayMenuWin]) {
    if (w && !w.isDestroyed()) {
      try {
        w.destroy()
      } catch {}
    }
  }
  lightboxWin = null
  quickWin = null
  trayMenuWin = null
  trayMenuReady = false
}

let lastFocusDriftCheckAt = 0
function triggerThrottledAssetDriftCheck() {
  const now = Date.now()
  if (now - lastFocusDriftCheckAt < 15000) return
  lastFocusDriftCheckAt = now
  Promise.resolve(checkAssetDrift()).catch(() => {})
}

let mainWindowRendererReady = false
const pendingMainEvents = []
let lastResetNotifyAt = 0

function isAllowedRendererUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    const devOrigin = process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL).origin : ''
    if (devOrigin && parsed.origin === devOrigin) return true
    if (parsed.protocol === 'file:') {
      const rendererDir = path.resolve(__dirname, '../renderer')
      const targetPath = path.resolve(fileURLToPath(parsed))
      const rel = path.relative(rendererDir, targetPath)
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
    }
  } catch {
    return false
  }
  return false
}

function attachWindowNavigationGuard(win) {
  if (!win || win.isDestroyed()) return
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(String(url || ''))
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(parsed.toString())
      }
    } catch { /* ignore invalid url */ }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedRendererUrl(url)) return
    event.preventDefault()
    try {
      const parsed = new URL(String(url || ''))
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(parsed.toString())
      }
    } catch { /* ignore invalid url */ }
  })
}

function createWindow({ forceShow = false } = {}) {
  mainWindowUnresponsive = false
  unresponsivePromptOpen = false
  mainWindowRendererReady = false
  pendingMainEvents.length = 0
  // v76.31：冷启动恢复用户上次手动调整的非全屏尺寸（无记录时保持 1280x840 原默认）。
  // 只记 width/height，不记位置（需求边界）；读取时 clamp 到 min 尺寸内防脏数据。
  const savedWinSize = readSavedWindowSize()
  mainWindow = new BrowserWindow({
    width: savedWinSize ? savedWinSize.width : 1280,
    height: savedWinSize ? savedWinSize.height : 840,
    minWidth: 800,
    minHeight: 620,
    title: 'StudyReviewTool', // 窗口/任务栏标题用英文代号；不影响 exe 文件名（那是打包配置 productName）
    // 开机自启（--hidden / --silent）时不显示窗口，静默后台常驻；手动双击则正常显示。
    // 窗口对象照常创建并加载页面，托盘点击 showMainWindow() 时再 show 出来，
    // 保证"点击托盘瞬间丝滑呼出"（页面已在后台渲染好，无需冷启动）。
    // forceShow：窗口被意外销毁后重建时必须无条件显示，不能继承 --hidden 的静默语义。
    show: forceShow || !isSilentStart,
    // 窗口底色跟随三态解析结果（含 system），与 style.css 深色 --bg(#111113) 严格对齐，彻底消除首帧闪白
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111113' : '#f5f6fa',
    // Windows 任务栏/Alt-Tab 使用窗口图标；打包后也显式指定，避免落回 Electron 默认图标。
    // v76.7：改为把图标落成 userData 下的真实文件（资源在 asar 里时原生接口读不到）。
    // v76.19：统一走 windowIconOption() —— Windows 交给 .ico 路径（系统按需取 16/24/32 小尺寸
    //   条目，而不是从大图缩放），其他平台给 nativeImage；并固定用「当前选中图标套」，
    //   使窗口图标与 exe 内嵌的 win.icon 同源。
    icon: windowIconOption(),
    webPreferences: {
      // preload：界面与主进程之间的安全桥梁
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,  // 安全默认：界面进程隔离，不能直接碰 Node
      nodeIntegration: false,  // 安全默认：界面里不能用 require
      sandbox: true,           // 开启 Chromium 沙箱隔离渲染进程
      spellcheck: false        // v76.92.4：彻底关闭英文拼写检查红色波浪线
    }
  })
  attachWindowNavigationGuard(mainWindow)

  // ---------------------------------------------------------------------------
  // v76.45 临时排障通道：F12 / Ctrl+Shift+I 打开（或收起）开发者工具。
  // 用 webContents 的 before-input-event 而不是 globalShortcut：
  //   ① 只在窗口聚焦时生效，不抢系统级热键；
  //   ② 先于页面里的快捷键处理，不会被录入类输入框吞掉。
  // 目的：让"点了没反应"这类问题能当场在 Console 里看到真实堆栈 ——
  //   渲染进程的 window.onerror / unhandledrejection 也已接上提示条（见 renderer/main.js）。
  // ---------------------------------------------------------------------------
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!input || input.type !== 'keyDown') return
    const key = String(input.key || '')
    const isF12 = key === 'F12'
    const isInspect = (input.control || input.meta) && input.shift && key.toLowerCase() === 'i'
    if (!isF12 && !isInspect) return
    event.preventDefault()
    const wc = mainWindow && mainWindow.webContents
    if (!wc || wc.isDestroyed()) return
    if (wc.isDevToolsOpened()) wc.closeDevTools()
    else wc.openDevTools({ mode: 'detach' })
  })

  mainWindow.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      mainWindowRendererReady = false
      pendingMainEvents.length = 0
    }
  })

  // 开发模式加载 vite 开发服务器（改代码即时刷新）；
  // 打包后加载本地构建产物
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // v76.31：手动拖拽调整尺寸后记忆（防抖 600ms）。最大化 / 全屏状态不记录 ——
  // 从最大化点「还原」时 Windows 会先 unmaximize 再触发 resize，此时 isMaximized()
  // 已为 false，保存到的正是还原后的浮动尺寸，下次冷启动即还原它。
  let winSizeSaveTimer = null
  mainWindow.on('resize', () => {
    clearTimeout(winSizeSaveTimer)
    winSizeSaveTimer = setTimeout(() => {
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return
        if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return
        const size = mainWindow.getBounds()
        setSetting('window_size', JSON.stringify({ width: size.width, height: size.height }))
      } catch { /* 设置写入失败不影响窗口运行 */ }
    }, 600)
  })
  // v1.0：主窗获焦时做 O(1) 快捷键健康探活，若被系统静默回收则自动重挂
  // v1.0 + v1.0：同时挂接 15 秒节流的磁盘补丁轻量补检（复用模块级 triggerThrottledAssetDriftCheck）
  mainWindow.on('focus', () => {
    try { ensureQuickShortcutAlive('主窗聚焦') } catch { /* 探活失败不影响窗口聚焦 */ }
    triggerThrottledAssetDriftCheck()
  })
  mainWindow.on('show', () => {
    triggerThrottledAssetDriftCheck()
  })

  // ---- v74：显示时机与「静默启动」严格对齐（消除开机视觉打扰）----
  //  ★ 静默启动：这里**绝对不调用 show()** —— 主窗口全程保持隐藏，只留托盘常驻，
  //    用户按快捷键 / 点托盘 / 再次双击 exe 时，再由 showMainWindow() 唤出。
  //  ★ 常规启动：窗口在构造时已 show（见上方 show: 选项），这里再补一次 show+focus
  //    作为兜底（个别环境下构造期显示可能被系统吞掉），保证"双击必有窗口"。
  //  顺带把主进程的真实可见性打进日志：isVisible() 才是可信判据——
  //  渲染层的 document.visibilityState 在无 GPU 的虚拟机里会给出相反结果（v74 实测）。
  mainWindow.once('ready-to-show', () => {
    const alive = mainWindow && !mainWindow.isDestroyed()
    if (isSilentStart && !forceShow) {
      console.log(
        `[学习复盘工具] 静默启动：主窗口保持隐藏（isVisible=${alive ? mainWindow.isVisible() : 'n/a'}），仅托盘常驻`
      )
      return
    }
    if (alive) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      if (forceShow && typeof mainWindow.moveTop === 'function') mainWindow.moveTop()
    }
    console.log(`[学习复盘工具] 常规启动：主窗口已显示（isVisible=${alive ? mainWindow.isVisible() : 'n/a'}）`)
  })

  // ---- v1.0：渲染线程假死监测与崩溃救援 ----
  mainWindow.on('unresponsive', () => {
    mainWindowUnresponsive = true
    console.warn('[学习复盘工具] 主窗口渲染进程失去响应（unresponsive）')
    if (isQuitting || unresponsivePromptOpen || !mainWindow || mainWindow.isDestroyed()) return
    unresponsivePromptOpen = true
    dialog
      .showMessageBox(mainWindow, {
        type: 'warning',
        title: mt('dialog.unresponsiveTitle'),
        message: mt('dialog.unresponsiveMsg'),
        buttons: [mt('dialog.forceQuit'), mt('dialog.keepWaiting')],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      })
      .then(({ response }) => {
        unresponsivePromptOpen = false
        if (response === 0) {
          isQuitting = true
          destroyAuxiliaryWindows()
          if (mainWindow && !mainWindow.isDestroyed()) {
            try {
              mainWindow.destroy()
            } catch {}
          }
          app.quit()
        }
      })
      .catch(() => {
        unresponsivePromptOpen = false
      })
  })
  mainWindow.on('responsive', () => {
    mainWindowUnresponsive = false
    console.log('[学习复盘工具] 主窗口已恢复响应（responsive）')
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    mainWindowUnresponsive = true
    const reason = (details && details.reason) || 'unknown'
    console.error('[学习复盘工具] 渲染进程异常退出（render-process-gone）：', reason)
    if (isQuitting || reason === 'clean-exit') return
    if (!mainWindow || mainWindow.isDestroyed()) return
    dialog
      .showMessageBox(mainWindow, {
        type: 'error',
        title: mt('dialog.crashedTitle'),
        message: mt('dialog.crashedMsg', { reason }),
        buttons: [mt('dialog.reloadBtn'), mt('dialog.closeAppBtn')],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      })
      .then(({ response }) => {
        if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
          mainWindowUnresponsive = false
          mainWindow.webContents.reload()
        } else {
          isQuitting = true
          destroyAuxiliaryWindows()
          if (mainWindow && !mainWindow.isDestroyed()) {
            try {
              mainWindow.destroy()
            } catch {}
          }
          app.quit()
        }
      })
      .catch(() => {})
  })

  // ---- 关闭按钮行为（每次关闭都重新读设置，改完设置立即生效）----
  //   'tray' = 最小化到系统托盘：拦下关闭、隐藏窗口，进程保留，可从托盘还原
  //   'exit' = 真正退出：不拦截，交给 Electron 正常关闭 → window-all-closed → app.quit()
  // 窗口右上角 ✖、Alt+F4、任务栏右键「关闭窗口」都会走到这里，三种入口行为一致。
  mainWindow.on('close', (e) => {
    // 托盘菜单「退出」触发或渲染线程已假死/崩溃时：直接放行并销毁子窗口，绝不把卡死窗口藏进托盘
    const wcGone = !mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()
    if (isQuitting || mainWindowUnresponsive || wcGone) {
      isQuitting = true
      destroyAuxiliaryWindows()
      return
    }

    const behavior = getSetting('close_behavior') || 'tray'
    if (behavior === 'exit') {
      destroyAuxiliaryWindows()
      if (process.platform === 'darwin') {
        isQuitting = true
        app.quit()
      }
      return // 不拦截：正常关闭并结束进程
    }

    // 最小化到托盘（v1.0：完全静默收起，移除右下角 tray.displayBalloon 打扰弹窗）
    e.preventDefault()
    if (!tray) createTray() // 万一启动时创建失败，这里补一次，尽量不留"隐形"进程
    if (tray) {
      mainWindow.hide()
      // v76.95.7：仅当真正隐藏进托盘时通知一次复位 —— 下次唤回是干净界面
      notifyResetToToday()
    } else {
      // 托盘最终也没建起来：只最小化、保留任务栏按钮，避免窗口消失后彻底找不回来
      mainWindow.minimize()
    }
  })

  mainWindow.on('closed', () => {
    mainWindowUnresponsive = false
    mainWindow = null
    destroyAuxiliaryWindows()
  })
}

// ============================================================================
// 系统托盘
// ----------------------------------------------------------------------------

let tray = null
/** 标记"正在真正退出"，让 close 事件放行（托盘菜单的"退出"会设置它） */
let isQuitting = false

/** v76.28：退出快照只做一次（before-quit 在「关闭窗口后又 app.quit()」等路径下可能被重复触发） */
let quitSnapshotDone = false

/**
 * 退出瞬间的「本地核心数据库静默快照」（零心智防灾）。
 *
 * 为什么挂在 before-quit：此刻数据库连接**仍然活着**（closeDatabase 只在「导入备份」时调用），
 * 所以能执行 wal_checkpoint(TRUNCATE) 把 WAL 里最新写入并进主库 —— 这是快照数据完整的前提。
 *
 * ⛔ 三条硬约束（都对应用户红线）：
 *   ① ≤0.1s：全程同步但只做廉价操作（checkpoint 在 db.js 里已把 busy_timeout 压到 150ms，
 *      复制的是几百 KB 本地文件）。**绝不 preventDefault**，退出流程一秒都不等它。
 *   ② 绝不抛错：整块 try/catch 兜住 —— 快照失败是"少一份备份"，让退出崩掉是"数据灾难"。
 *   ③ 绝不阻塞：失败/目录不可写都只是日志一行，继续退出。
 *
 * @param {string} reason 触发来源（写进日志便于排查）
 */
function doQuitSnapshot(reason) {
  if (quitSnapshotDone) return
  quitSnapshotDone = true
  const t0 = Date.now()
  try {
    const dbPath = getDatabaseFilePath()
    if (!dbPath) {
      console.log(`[退出快照] 跳过：数据库尚未初始化（${reason}）`)
      return
    }
    const r = runQuitSnapshot({
      dbPath,
      dirs: DEFAULT_SNAPSHOT_DIRS,
      keep: DEFAULT_KEEP,
      checkpoint: checkpointWal
    })
    const total = Date.now() - t0
    const cp = r.checkpoint ? `${r.checkpoint.ms}ms/busy=${r.checkpoint.busy}` : 'n/a'
    if (r.ok) {
      console.log(
        `[退出快照] ✅ 已生成 ${r.file}` +
        `（${r.bytes} 字节 · 保留 ${r.kept}/${DEFAULT_KEEP} 份 · 淘汰 ${r.pruned.length} 份 · ` +
        `checkpoint ${cp} · 总计 ${total}ms）`
      )
    } else {
      console.log(`[退出快照] ⚠️ 未生成：${r.error}（已尝试 ${r.tried.join(' , ') || '无候选'} · ${total}ms）`)
    }
  } catch (err) {
    console.log('[退出快照] ⚠️ 异常（已忽略，不影响退出）：', (err && err.message) || String(err))
  }
}

// v1.0（P0-1）：将退出钩子与辅助窗口引用的 8 个 let 变量统一前置到 before-quit / will-quit 之前，
// 彻底杜绝单实例冲突提前 app.quit() 等路径触发 TDZ ReferenceError。
let trayMenuWin = null
let trayMenuReady = false
let quickWin = null
let lightboxWin = null
let quickHealthTimer = null
let reminderTimer = null
let freshnessAuditTimer = null
let freshnessGuardTimer = null

app.on('before-quit', () => {
  isQuitting = true
  destroyAuxiliaryWindows()
  // v76.93（方案 B）：关闭「退出自动快照」。
  //   停止原因：快照落点（app/data/auto_snapshots，因 process.cwd() 在打包态指向 app/）
  //   与主库同在本地数据目录这一棵树下，主库被误删时它可能一并受影响，
  //   防不了它本来要防的灾难；DB 层已有 data/backups 每日 7 份 better-sqlite3 原生
  //   在线备份（runRollingBackup）+ 设置页「导出全部数据」zip 兜底，退出快照纯属重复占位。
  //   ⚠️ 刻意**保留** doQuitSnapshot / runQuitSnapshot 的函数体与 backup:snapshotNow /
  //   backup:snapshotStatus 两个 IPC —— verify-architect-v7690.mjs 直接 import 该模块跑
  //   真实轮转、verify-v7628.cjs 经 CDP 调 window.api.snapshotQuitDb 造 11 份验淘汰、
  //   verify-full-backup-v7628/7629.cjs 断言模块文件存在。删掉它们会打崩 4 个门禁脚本。
  //   需要临时取证时仍可手动触发：window.api.snapshotQuitDb({ dirs: ['...'] })
})
/** 退出前释放全局快捷键（不留系统级幽灵绑定，重装/重启后不会互相抢键） */
app.on('will-quit', () => {
  if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null }
  if (freshnessAuditTimer) { clearInterval(freshnessAuditTimer); freshnessAuditTimer = null }
  if (freshnessGuardTimer) { clearInterval(freshnessGuardTimer); freshnessGuardTimer = null }
  if (quickHealthTimer) { clearInterval(quickHealthTimer); quickHealthTimer = null }
  try {
    globalShortcut.unregisterAll()
  } catch {}
  // v76：退出前关停内置 HTTP 服务
  stopWebServer()
})

// 说明：旧的 trayIconPath() 已由 resolveIconFile() / materializeIcon() 取代并删除。
// 托盘图标改为「先落成 userData 下的真实文件」再交给 Tray，
// 避免 asar 内路径原生接口读不到导致托盘图标静默丢失。

/**
 * v76.95.7：通知渲染层「回到今日复盘 + 今天」。
 * 只在窗口显示/隐藏时发，冷启动不发（启动本就是今天，无需多一次 loadDay）。
 */
function notifyResetToToday() {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindowRendererReady) return
    const now = Date.now()
    if (now - lastResetNotifyAt < 150) return
    lastResetNotifyAt = now
    mainWindow.webContents.send('app:resetToTodayReview', {
      at: now,
      today: todayString()
    })
  } catch { /* 广播失败不影响窗口显示 */ }
}

/** 显示并聚焦主窗口（托盘单击 / 通知点击 / 快捷键 / 二次启动 共用） */
function showMainWindow() {
  const opts = arguments[0] || {}
  // v76.95.7：唤回窗口 = 用户想「今天」继续写，先把渲染层复位到今日复盘 + 今天，
  // 顺手关掉上次残留的弹窗/灯箱（否则会挂着历史日期的图片详情，像没关干净）。
  // v1.0：指定历史日期跳转（quick:gotoDate）跳过多余复位，防止双连击重渲染
  if (!opts.skipReset) notifyResetToToday()
  // v76.26 + v1.0：用户主动唤出界面的这一刻，顺手异步复核一次磁盘 asar 指纹（由 onAssetDrift 单点广播，不重复推送）。
  try {
    Promise.resolve(checkAssetDrift()).catch(() => {})
  } catch (err) {
    /* 复核绝不允许阻断唤窗 */
  }
  // 窗口若已不存在（页面脚本 window.close()、系统强制销毁等），就地重建。
  // 否则 mainWindow 为 null 时这里直接 return，进程会变成「托盘点不动、快捷键没反应」
  // 的僵尸——v58 强化：后台驻留（托盘 + 全局快捷键）必须永远能把界面叫回来。
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ forceShow: true })
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  // v74：留痕便于排查"为什么窗口自己弹出来了"。isVisible() 是主进程的权威判据。
  console.log(`[学习复盘工具] 主窗口已唤出（isVisible=${mainWindow.isVisible()}）`)
}

/**
 * 创建系统托盘图标。
 * 注意：tray 必须是模块级变量（已在下面用 `let tray = null` 声明），
 * 若写成函数内的局部变量，会被 JS 垃圾回收掉，托盘图标就会时有时无甚至直接消失。
 * 这里做成幂等：已存在且未销毁就直接复用，避免重复创建出多个托盘图标。
 */
const TRAY_MENU_SHADOW_PAD = 12
const TRAY_MENU_CARD_W = 140
const TRAY_MENU_CARD_H = 42
const TRAY_MENU_WIN_W = TRAY_MENU_CARD_W + TRAY_MENU_SHADOW_PAD * 2
const TRAY_MENU_WIN_H = TRAY_MENU_CARD_H + TRAY_MENU_SHADOW_PAD * 2
// trayMenuWin / trayMenuReady 已前置至 before-quit 之前（P0-1 防 TDZ）
let trayMenuLastActionToken = ''

function computeTrayPopupBounds(cursor, displayBounds, workArea, metrics = {}) {
  const cardW = Number(metrics.cardW) || TRAY_MENU_CARD_W
  const cardH = Number(metrics.cardH) || TRAY_MENU_CARD_H
  const shadowPad = Number(metrics.shadowPad != null ? metrics.shadowPad : TRAY_MENU_SHADOW_PAD)
  const gap = Number(metrics.gap != null ? metrics.gap : 2)
  const edgeMargin = Number(metrics.edgeMargin != null ? metrics.edgeMargin : 4)
  const db = displayBounds || { x: 0, y: 0, width: 1920, height: 1080 }
  const wa = workArea || db
  const cx = Number(cursor && cursor.x) || 0
  const cy = Number(cursor && cursor.y) || 0

  // 水平方向（默认朝右展开）：可见白底卡片左边缘紧贴鼠标点（cardLeft = cx + 2）；
  // 仅当右侧放不下整张可见卡片时向左翻转，使卡片右边缘贴合点击点
  const minLeft = db.x + edgeMargin
  const maxLeft = db.x + db.width - cardW - edgeMargin
  let cardLeft = cx + gap
  if (cardLeft + cardW > db.x + db.width - edgeMargin) {
    cardLeft = cx - cardW - gap
  }
  cardLeft = Math.max(minLeft, Math.min(cardLeft, maxLeft))

  // 垂直方向（默认朝上展开）：可见白底卡片底边缘紧贴鼠标点（cardBottom = cy - 2）；
  // 仅当上方放不下时（如顶部任务栏）向下翻转（cardTop = cy + 2）
  const minTop = db.y + edgeMargin
  const maxTop = db.y + db.height - cardH - edgeMargin
  let cardTop = cy - gap - cardH
  if (cardTop < wa.y + edgeMargin) {
    cardTop = cy + gap
  }
  cardTop = Math.max(minTop, Math.min(cardTop, maxTop))

  const winW = cardW + shadowPad * 2
  const winH = cardH + shadowPad * 2
  return {
    x: Math.round(cardLeft - shadowPad),
    y: Math.round(cardTop - shadowPad),
    width: winW,
    height: winH,
    cardLeft: Math.round(cardLeft),
    cardTop: Math.round(cardTop),
    cardRight: Math.round(cardLeft + cardW),
    cardBottom: Math.round(cardTop + cardH)
  }
}

function escapeHtmlAttr(raw) {
  return String(raw == null ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildTrayMenuHtml(quitLabel) {
  const safeLabel = escapeHtmlAttr(quitLabel || '退出')
  return `<!doctype html>
<html>
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
    font-family: "Segoe UI", "Microsoft YaHei UI", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .tray-menu-stage {
    width: 100%;
    height: 100%;
    padding: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .tray-menu-card {
    width: 140px;
    background: #ffffff;
    border: 1px solid rgba(15, 23, 42, 0.14);
    border-radius: 7px;
    padding: 4px;
    box-shadow: 0 4px 16px rgba(15, 23, 42, 0.11), 0 1px 3px rgba(15, 23, 42, 0.06);
  }
  .tray-menu-item {
    width: 100%;
    height: 32px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: #1f2937;
    font-size: 13px;
    font-weight: 400;
    letter-spacing: 0.01em;
    line-height: 32px;
    text-align: left;
    padding: 0 12px;
    cursor: pointer;
    outline: none;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .tray-menu-item:hover {
    background: #7B7EE8;
    color: #ffffff;
  }
  .tray-menu-item:active {
    background: #6C6FD8;
    color: #ffffff;
  }
</style>
</head>
<body>
  <div class="tray-menu-stage">
    <div class="tray-menu-card" role="menu">
      <button id="tray-quit-btn" class="tray-menu-item" type="button" role="menuitem">${safeLabel}</button>
    </div>
  </div>
  <script>
    const btn = document.getElementById('tray-quit-btn');
    btn.addEventListener('click', () => {
      document.title = 'TRAY_ACTION:quit:' + Date.now();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        document.title = 'TRAY_ACTION:close:' + Date.now();
      }
    });
    window.__setQuitLabel = (txt) => {
      if (btn && typeof txt === 'string' && txt.trim()) btn.textContent = txt.trim();
    };
  </script>
</body>
</html>`
}

function hideTrayMenuPopup() {
  if (trayMenuWin && !trayMenuWin.isDestroyed() && trayMenuWin.isVisible()) {
    try { trayMenuWin.hide() } catch {}
  }
}

function ensureTrayMenuWindow() {
  if (trayMenuWin && !trayMenuWin.isDestroyed()) return trayMenuWin
  trayMenuReady = false
  trayMenuWin = new BrowserWindow({
    width: TRAY_MENU_WIN_W,
    height: TRAY_MENU_WIN_H,
    frame: false,
    transparent: true,
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    thickFrame: false,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  try { trayMenuWin.setMenu(null) } catch {}
  try { trayMenuWin.setAlwaysOnTop(true, 'pop-up-menu') } catch {
    try { trayMenuWin.setAlwaysOnTop(true, 'screen-saver') } catch {}
  }
  trayMenuWin.on('blur', () => hideTrayMenuPopup())
  trayMenuWin.on('closed', () => {
    trayMenuWin = null
    trayMenuReady = false
  })
  trayMenuWin.webContents.on('page-title-updated', (e, title) => {
    e.preventDefault()
    const raw = String(title || '')
    if (!raw.startsWith('TRAY_ACTION:') || raw === trayMenuLastActionToken) return
    trayMenuLastActionToken = raw
    hideTrayMenuPopup()
    if (raw.startsWith('TRAY_ACTION:quit:')) {
      isQuitting = true
      app.quit()
    }
  })
  trayMenuWin.webContents.once('did-finish-load', () => {
    trayMenuReady = true
  })
  trayMenuWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildTrayMenuHtml(mt('tray.quit')))}`)
  return trayMenuWin
}

function showTrayMenuPopup() {
  const win = ensureTrayMenuWindow()
  const reveal = () => {
    if (!win || win.isDestroyed()) return
    try {
      const pt = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(pt)
      const bounds = computeTrayPopupBounds(pt, display.bounds, display.workArea, {
        cardW: TRAY_MENU_CARD_W,
        cardH: TRAY_MENU_CARD_H,
        shadowPad: TRAY_MENU_SHADOW_PAD
      })
      win.setBounds({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height
      })
    } catch {}
    try { win.setAlwaysOnTop(true, 'pop-up-menu') } catch {}
    win.show()
    win.focus()
  }
  if (!trayMenuReady && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', reveal)
  } else {
    reveal()
  }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: mt('tray.quit'),
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
}

function buildMacTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: mt('tray.openApp'),
      click: () => showMainWindow()
    },
    {
      label: mt('tray.quickCapture'),
      click: () => showQuickRecord()
    },
    { type: 'separator' },
    {
      label: mt('tray.quit'),
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
}

function createTray() {
  try {
    if (tray && !tray.isDestroyed()) return tray

    const activeTrayImg = buildTrayNativeImage(activeIconKey())
    const iconFile = activeTrayImg ? '' : materializeIcon()
    if (!activeTrayImg && !iconFile) throw new Error(mt('error.trayIconMissing'))

    tray = new Tray(activeTrayImg || iconFile)
    // 悬停提示用英文代号，与窗口/任务栏标题（createWindow 的 title）保持一致
    tray.setToolTip('StudyReviewTool')
    if (process.platform === 'darwin') {
      tray.setContextMenu(buildMacTrayMenu())
      console.log('[学习复盘工具] macOS 原生托盘菜单已创建')
      return tray
    }
    // 左键单击/双击图标本身就是打开主界面，右键弹出极简微信风淡紫「退出」悬浮卡片
    tray.on('click', () => {
      hideTrayMenuPopup()
      showMainWindow()
    })
    tray.on('double-click', () => {
      hideTrayMenuPopup()
      showMainWindow()
    })
    ensureTrayMenuWindow()
    tray.on('right-click', () => showTrayMenuPopup())
    console.log(`[学习复盘工具] 托盘图标已创建：${iconFile}`)
    return tray
  } catch (err) {
    console.error('托盘创建失败（不影响其他功能）：', err)
    tray = null
    return null
  }
}

// ============================================================================
// v58：全局轻量快捷打卡悬浮窗（Raycast / Spotlight 风格）
// ----------------------------------------------------------------------------
// 目标：不打断终端（VMware / Xshell）、编辑器、浏览器的心流 —— 任意界面按下
// 全局快捷键，屏幕中央偏上弹出一条极简输入条，敲完 Enter 秒存今日复盘并隐退。
// 与主窗口解耦：独立 BrowserWindow + 独立页面（quick.html），呼出时只做
// show/focus/清空，不涉及任何重渲染。
// ============================================================================

/** 默认呼出键（设置页录制后以 settings.quick_shortcut 为准） */
const QUICK_DEFAULT_SHORTCUT = 'Alt+Shift+R'
/** 悬浮窗基准尺寸（高度随内容由 quick:resize 微调） */
const QUICK_BASE_WIDTH = 640
const QUICK_BASE_HEIGHT = 84
const QUICK_MIN_HEIGHT = 60
// v60：速查小抄模式要向下展开 3~5 条结果卡，上限放宽到 460（普通打卡仍只用 60~140）
// v69：悬浮窗新增「附件预览栏」（图片缩略图 / PDF 胶囊，可换行成多排），
//      再加上速查结果列表（≤320px），460 会在「多附件 + 小抄」时截断内容，
//      故上限抬到 620。注意这只是**天花板**，不是固定高度：实际高度照旧由
//      渲染层 syncHeight() 量出来再经 quick:resize 上报，没有附件时仍是极简单条。
const QUICK_MAX_HEIGHT = 620

// quickWin 已前置至 before-quit 之前（P0-1 防 TDZ）
let quickWinLoadFailed = false
let quickRevealPending = false
let quickRevealWatchdog = null
let quickPostFocusTimer = null

/** 归一化快捷键加速器字符串（修剪空格、Control→Ctrl、单字母大写） */
function normalizeQuickAccelerator(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  return s
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const low = p.toLowerCase()
      if (low === 'commandorcontrol' || low === 'cmdorctrl') return 'CommandOrControl'
      if (low === 'control' || low === 'ctrl') return 'Ctrl'
      if (low === 'alt' || low === 'option' || low === '⌥') return 'Alt'
      if (low === 'shift' || low === '⇧') return 'Shift'
      if (low === 'super' || low === 'meta' || low === 'cmd' || low === 'command' || low === '⌘') {
        return process.platform === 'darwin' ? 'Command' : 'Super'
      }
      if (low === 'space' || low === ' ') return 'Space'
      if (/^[a-z0-9]$/i.test(p)) return p.toUpperCase()
      if (/^f\d{1,2}$/i.test(p)) return p.toUpperCase()
      return p
    })
    .join('+')
}

/** 读取当前生效的呼出键（空值回退默认） */
function getQuickShortcut() {
  const acc = normalizeQuickAccelerator(getSetting('quick_shortcut') || '')
  return acc || QUICK_DEFAULT_SHORTCUT
}

/** 是否启用悬浮窗快捷键（默认开启；显式关掉才为 false） */
function quickShortcutEnabled() {
  return getSetting('quick_shortcut_enabled') !== '0'
}

function clearQuickRevealPending() {
  quickRevealPending = false
  if (quickRevealWatchdog) {
    clearTimeout(quickRevealWatchdog)
    quickRevealWatchdog = null
  }
}

function resetBrokenQuickWindow(reason) {
  console.warn(`[学习复盘工具] 快捷打卡窗异常（${reason}），立即销毁以便下次呼出自动重建`)
  clearQuickRevealPending()
  quickWinLoadFailed = false
  if (quickWin && !quickWin.isDestroyed()) {
    try {
      quickWin.destroy()
    } catch {}
  }
  quickWin = null
}

function ensureHealthyQuickWindow() {
  if (quickWin && !quickWin.isDestroyed()) {
    let crashed = false
    try {
      crashed = quickWin.webContents.isCrashed() === true
    } catch {
      crashed = true
    }
    if (crashed || quickWinLoadFailed) {
      resetBrokenQuickWindow(crashed ? 'webContents-crashed' : 'load-failed')
    }
  }
  return createQuickWindow()
}

function scheduleQuickPostFocus(win) {
  if (quickPostFocusTimer) clearTimeout(quickPostFocusTimer)
  quickPostFocusTimer = setTimeout(() => {
    quickPostFocusTimer = null
    if (!win || win.isDestroyed() || !win.isVisible() || win.isFocused()) return
    try {
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop()
      win.focus()
      win.webContents.focus()
    } catch {}
  }, 60)
}

function createQuickWindow() {
  if (quickWin && !quickWin.isDestroyed()) return quickWin
  quickWinLoadFailed = false
  quickWin = new BrowserWindow({
    width: QUICK_BASE_WIDTH,
    height: QUICK_BASE_HEIGHT,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    show: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false, // 阴影交给 CSS，避免透明窗口出现方形黑边
    roundedCorners: false, // v1.0：关闭 Win11 DWM 透明窗合成圆角框（与灯箱窗对齐），根除四周淡灰残影
    thickFrame: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
      // 刻意不开 backgroundThrottling:false —— 那样会让 Electron 不再向页面传播
      // 「窗口已隐藏」状态（document.visibilityState 永远停在 visible）。这个页面
      // 隐藏时本就无事可做，保持默认让系统正常节流，同时也让可见性语义正确。
    }
  })
  attachWindowNavigationGuard(quickWin)

  try {
    quickWin.setMenu(null)
  } catch {}
  // 盖在最大化甚至全屏的应用之上（VMware / Xshell 全屏时也要能看见）
  try {
    quickWin.setAlwaysOnTop(true, 'screen-saver')
  } catch {}
  if (process.platform === 'darwin') {
    try { quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch {}
  }

  // v1.0：补齐渲染崩溃 / 首载失败 / 假死监听，杜绝透明空壳占坑导致 Alt+E 无响应
  quickWin.on('unresponsive', () => resetBrokenQuickWindow('unresponsive'))
  quickWin.webContents.on('render-process-gone', (_e, details) => {
    const reason = (details && details.reason) || 'unknown'
    if (reason !== 'clean-exit') resetBrokenQuickWindow(`render-process-gone:${reason}`)
  })
  quickWin.webContents.on('did-fail-load', (_e, code, desc) => {
    quickWinLoadFailed = true
    resetBrokenQuickWindow(`did-fail-load:${code}:${desc || ''}`)
  })

  // v64：刻意**不**监听 blur —— 悬浮窗改为「强制置顶 + 失焦保持」。
  quickWin.on('closed', () => {
    clearQuickRevealPending()
    quickWinLoadFailed = false
    quickWin = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    quickWin.loadURL(`${process.env.ELECTRON_RENDERER_URL}/quick.html`)
  } else {
    quickWin.loadFile(path.join(__dirname, '../renderer/quick.html'))
  }
  return quickWin
}

/** 把悬浮窗摆到「当前鼠标所在显示器」的中央偏上（单次 setBounds + workArea 严格钳制，防跨屏/DPI 漂移） */
function positionQuickWindow(win, targetW, targetH) {
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const wa = display.workArea
    const cur = win.getBounds()
    const width = Math.min(Math.round(targetW || cur.width || QUICK_BASE_WIDTH), Math.max(320, wa.width))
    const height = Math.min(Math.round(targetH || cur.height || QUICK_BASE_HEIGHT), Math.max(QUICK_MIN_HEIGHT, wa.height))
    const rawX = Math.round(wa.x + (wa.width - width) / 2)
    const rawY = Math.round(wa.y + wa.height * 0.18)
    const maxX = Math.max(wa.x, wa.x + wa.width - width)
    const maxY = Math.max(wa.y, wa.y + wa.height - height)
    const x = Math.max(wa.x, Math.min(rawX, maxX))
    const y = Math.max(wa.y, Math.min(rawY, maxY))
    win.setBounds({ x, y, width, height })
  } catch (err) {
    console.warn('[学习复盘工具] 悬浮窗定位失败（沿用默认位置）：', err && err.message)
  }
}

/**
 * 呼出悬浮窗：健康校验 → 定位钳制 → 强置顶 → 聚焦 + 60ms 补焦 → 通知页面恢复草稿。
 */
function showQuickRecord() {
  const win = ensureHealthyQuickWindow()
  const reveal = () => {
    clearQuickRevealPending()
    if (!win || win.isDestroyed()) return
    if (lightboxWin && !lightboxWin.isDestroyed() && lightboxWin.isVisible()) lightboxWin.hide()
    try {
      if (win.isMinimized()) win.restore()
    } catch {}
    positionQuickWindow(win, QUICK_BASE_WIDTH, QUICK_BASE_HEIGHT)
    if (process.platform === 'darwin') {
      try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch {}
    }
    try {
      win.setAlwaysOnTop(false)
      win.setAlwaysOnTop(true, 'screen-saver')
    } catch {}
    win.show()
    try {
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop()
    } catch {}
    win.focus()
    try {
      win.webContents.focus()
    } catch {}
    scheduleQuickPostFocus(win)
    win.webContents.send('quick:reset')
  }
  if (win.webContents.isLoading()) {
    if (!quickRevealPending) {
      quickRevealPending = true
      if (quickRevealWatchdog) clearTimeout(quickRevealWatchdog)
      quickRevealWatchdog = setTimeout(() => clearQuickRevealPending(), 2500)
      win.webContents.once('did-finish-load', reveal)
    }
  } else {
    reveal()
  }
  return win
}

/** 隐退悬浮窗（Enter 保存成功 / Esc / 托盘切换 / 主界面刷新后都会走这里） */
function hideQuickRecord() {
  if (quickPostFocusTimer) {
    clearTimeout(quickPostFocusTimer)
    quickPostFocusTimer = null
  }
  if (quickWin && !quickWin.isDestroyed() && quickWin.isVisible()) quickWin.hide()
}

/** v69 + v1.0：全局快捷键双向 Toggle + 轻量诊断日志 */
function toggleQuickRecord() {
  const alive = Boolean(quickWin && !quickWin.isDestroyed())
  console.log(`[学习复盘工具] toggleQuickRecord(alive=${alive}, vis=${alive ? quickWin.isVisible() : false}, foc=${alive ? quickWin.isFocused() : false})`)
  if (
    quickWin &&
    !quickWin.isDestroyed() &&
    quickWin.isVisible() &&
    !quickWin.isMinimized() &&
    quickWin.isFocused()
  ) {
    hideQuickRecord()
  } else {
    showQuickRecord()
  }
}

// ============================================================================
// v76.86 Quick Look：独立顶层看图灯箱
// ----------------------------------------------------------------------------
// 为什么另开一个 BrowserWindow，而不是复用主界面灯箱（window.__lbViewer）：
//   ① 主界面灯箱活在 mainWindow 里，调它必然把主程序大窗口带到前台 —— 这正是任务书禁止的；
//   ② 打卡窗只有 640 / 987 宽，塞不下「90vw 大图」；
//   ③ 灯箱要吃掉**所有**按键（Esc / 空格 / 任意字符都关闭），
//      独立窗口的键盘边界最干净，不会和打卡窗的输入/检索逻辑互相抢。
// ============================================================================
// lightboxWin 已前置至 before-quit 之前（P0-1 防 TDZ）
let lightboxPayload = { images: [], index: 0 }

function resetBrokenLightboxWindow(reason) {
  console.warn(`[学习复盘工具] 看图灯箱异常（${reason}），立即销毁并回唤速记窗`)
  const win = lightboxWin
  lightboxWin = null
  if (win && !win.isDestroyed()) {
    try {
      win.destroy()
    } catch {}
  }
  if (!isQuitting) restoreQuickAfterLook('')
}

function createLightboxWindow() {
  if (lightboxWin && !lightboxWin.isDestroyed()) return lightboxWin
  lightboxWin = new BrowserWindow({
    width: 900,
    height: 700,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    hasShadow: false, // 阴影由 CSS 给图片，窗口本身不能有不透明边
    roundedCorners: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })
  attachWindowNavigationGuard(lightboxWin)
  try {
    // 与打卡窗同级：盖在最大化/全屏应用之上
    lightboxWin.setAlwaysOnTop(true, 'screen-saver')
  } catch {}
  lightboxWin.on('unresponsive', () => resetBrokenLightboxWindow('unresponsive'))
  lightboxWin.webContents.on('render-process-gone', (_e, details) => {
    const reason = (details && details.reason) || 'unknown'
    if (reason !== 'clean-exit') resetBrokenLightboxWindow(`render-process-gone:${reason}`)
  })
  lightboxWin.webContents.on('did-fail-load', (_e, code, desc) => {
    resetBrokenLightboxWindow(`did-fail-load:${code}:${desc || ''}`)
  })
  lightboxWin.on('closed', () => {
    lightboxWin = null
    // 兜底：灯箱被异常销毁时，别把用户晾在「打卡窗也不见了」的状态（退出流程时不回唤）
    if (!isQuitting) restoreQuickAfterLook('')
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    lightboxWin.loadURL(`${process.env.ELECTRON_RENDERER_URL}/lightbox.html`)
  } else {
    lightboxWin.loadFile(path.join(__dirname, '../renderer/lightbox.html'))
  }
  return lightboxWin
}

/**
 * 把打卡窗原样亮回来，并通知渲染层恢复焦点。
 * @param {string} char 触发关闭的普通字符（Esc / 空格 / 点遮罩传 ''）
 */
function restoreQuickAfterLook(char) {
  const ch = typeof char === 'string' ? char.slice(0, 1) : ''
  const win = quickWin && !quickWin.isDestroyed() ? quickWin : null
  if (!win) return false
  // ⛔ 绝不走 showQuickRecord()：那会 setBounds 回 84px 高并推 quick:reset，
  //    把输入内容、结果列表、选中行全部清空。这里要的是"原样回来"。
  win.show()
  win.focus()
  win.webContents.send('quick:restore', { char: ch })
  return true
}

function openQuickLookWindow(images, index) {
  const list = (Array.isArray(images) ? images : []).filter((x) => typeof x === 'string' && x)
  if (!list.length) return { shown: false, count: 0 }
  const start = Math.max(0, Math.min(list.length - 1, Number(index) || 0))
  lightboxPayload = { images: list, index: start }
  if (lightboxWin && !lightboxWin.isDestroyed()) {
    let crashed = false
    try { crashed = lightboxWin.webContents.isCrashed() === true } catch { crashed = true }
    if (crashed) {
      const dead = lightboxWin
      lightboxWin = null
      try { dead.destroy() } catch {}
    }
  }
  const win = createLightboxWindow()
  // 覆盖「打卡窗所在那块屏幕」的工作区 —— 多屏时跟着用户，而不是死磕主屏
  try {
    const ref = quickWin && !quickWin.isDestroyed() ? quickWin.getBounds() : null
    const display = ref
      ? screen.getDisplayMatching(ref)
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const wa = display.workArea
    win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height })
  } catch {
    /* 显示器异常：沿用窗口默认尺寸，至少能看 */
  }
  // 先隐打卡窗，避免小窗在灯箱下方露出一角
  if (quickWin && !quickWin.isDestroyed()) quickWin.hide()
  const reveal = () => {
    if (!win || win.isDestroyed()) return
    win.webContents.send('lightbox:data', lightboxPayload)
    win.show()
    win.focus()
  }
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', reveal)
  else reveal()
  return { shown: true, count: list.length }
}

function closeQuickLookWindow(char) {
  if (lightboxWin && !lightboxWin.isDestroyed()) lightboxWin.hide()
  return { restored: restoreQuickAfterLook(char) }
}

/** 主界面若正停在「今日复盘」页且在看今天，就通知它刷新当天列表 */
function notifyQuickRecordSaved(info) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('quick:recordSaved', info)
  }
}

// ============================================================================
// 开机自启动（app.setLoginItemSettings）
// ----------------------------------------------------------------------------
// Windows 下通过注册表 Run 键实现；macOS 下通过登录项实现。开机自启时附带
// `--hidden` 参数，配合上面的 isSilentStart 判定实现"静默启动、只挂托盘"（v74 起也认 --silent）。
// 说明：开发模式（未打包）下 execPath 指向 electron.exe，注册自启无实际意义，
// 但 setLoginItemSettings 调用本身无害；真正生效的是打包后的 exe。
// ============================================================================

/** 读取系统真实的自启状态（以系统为准，读取失败时回退到本地配置） */
function readAutoLaunch() {
  try {
    if (process.platform === 'darwin') {
      return app.getLoginItemSettings().openAtLogin === true
    }
    return app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] }).openAtLogin === true
  } catch {
    return getSetting('auto_launch') === '1'
  }
}

/** 设置开机自启开关：同步系统 + 持久化到本地配置，返回设置后的真实状态 */
function applyAutoLaunch(on) {
  const enabled = !!on
  // v76.19：先清掉旧 AUMID 值名的残留项。否则"关闭"只删得掉新值名那条，
  // 旧的那条会永远留在 Run 里继续开机拉起本程序（开关看着关了，实际没关）。
  purgeLegacyLaunchEntry()
  if (process.platform === 'darwin') {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: true
    })
  } else if (process.platform === 'win32') {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: enabled ? ['--hidden'] : [] // 开机自启时静默启动，关闭时清掉参数
    })
  }
  setSetting('auto_launch', enabled ? '1' : '0')
  return readAutoLaunch()
}

/**
 * v74：启动时校正 Windows 自启注册项（状态判定加固）。
 * 背景 —— `readAutoLaunch()` 是按 (path + args:['--hidden']) **精确匹配**查询的。
 * 若注册表 Run 项是"老版本写下的、不带 --hidden 的"（或被系统工具改写），就会出现最糟
 * 的组合：系统**照样会开机拉起本程序**，但本程序因命令行没有 --hidden 而当成"用户手动启动"
 * → **开机弹主窗口**（正是要根治的现象）；同时设置页还显示"自启未开启"，用户无从下手。
 * 处理原则：只在"注册表里确实存在本程序的自启项"且"本地配置记着用户开过自启"时，
 * 才按当前参数重写一遍；配置说没开就绝不擅自动系统（不替用户打开自启）。
 */
function reconcileAutoLaunch() {
  if (process.platform !== 'win32') return
  // v76.19：无条件清掉旧 AUMID 值名的自启项（幂等、不存在则什么都不做）。
  // 必须放在下面的提前 return 之前 —— 老代码在"用户没开过自启"时直接返回，
  // 那条旧残留项就永远没人清理，系统会一直按它开机拉起本程序。
  purgeLegacyLaunchEntry()
  try {
    const s = app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] })
    if (s.openAtLogin) return // 参数完全匹配，无需处理
    if (getSetting('auto_launch') !== '1') return // 用户没开过自启 → 不碰系统
    if (!s.executableWillLaunchAtLogin) return // 注册表里根本没有本程序 → 不是"陈旧项"，不动
    app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--hidden'] })
    console.log('[学习复盘工具] 已修正开机自启注册项：补回缺失的 --hidden（否则开机会弹主窗口）')
  } catch (err) {
    console.warn('[学习复盘工具] 校正开机自启注册项失败（不影响其它功能）：', err && err.message)
  }
}

// ============================================================================
// 全局快捷键（设置里开启；依赖"关闭行为=最小化到托盘"才有效）
// ----------------------------------------------------------------------------
// 两个互相独立的全局键，统一在这里注册/注销：
//   ① 呼出主窗口 —— 由「启用全局快捷键打开应用」开关控制（历史功能）
//   ② 呼出快捷打卡悬浮窗 —— v58 新增，默认 Alt+Shift+R，默认开启
// 注意：绝不能用 globalShortcut.unregisterAll() 之后再只挂一个，
// 那样另一个键会被静默清掉（这正是改造前 applyGlobalShortcut 的隐患）。
// ============================================================================

let mainShortcutCurrent = '' // 已注册的主窗口呼出键（用于定向注销）
let quickShortcutCurrent = '' // 已注册的打卡呼出键
/** v1.0：串行互斥队列，杜绝多次 registerQuickShortcut 并发注销/注册竞态 */
let quickShortcutChain = Promise.resolve()
// quickHealthTimer 已前置至 before-quit 之前（P0-1 防 TDZ）
/** 打卡键的注册结果（设置页读取它来提示"已被其它程序占用"） */
let quickShortcutInfo = { accelerator: '', registered: false, error: '' }

/** 安全注销单个快捷键（注销未注册的键会抛错，这里全部吞掉） */
function unregisterShortcut(acc) {
  if (!acc) return
  try {
    globalShortcut.unregister(acc)
  } catch (err) {
    console.warn('[学习复盘工具] 注销快捷键失败：', acc, err && err.message)
  }
}

/** 注册/重注册「呼出主窗口」快捷键（读 settings.shortcut_enabled + global_shortcut） */
function registerMainShortcut() {
  unregisterShortcut(mainShortcutCurrent)
  mainShortcutCurrent = ''
  if (getSetting('shortcut_enabled') !== '1') return
  const acc = (getSetting('global_shortcut') || '').trim()
  if (!acc) return
  if (quickShortcutEnabled() && acc.toLowerCase() === getQuickShortcut().toLowerCase()) {
    console.warn(`[学习复盘工具] 主窗快捷键 ${acc} 与快捷打卡键冲突，已优先保留快捷打卡键`)
    return
  }
  try {
    if (globalShortcut.register(acc, showMainWindow)) mainShortcutCurrent = acc
  } catch (err) {
    console.error('全局快捷键注册失败：', acc, err)
  }
}

/**
 * 注册/重注册「快捷打卡」快捷键。
 * 先 unregister(old) 再 register(new)，保证改完即时生效、不留幽灵绑定。
 * ⚠️ Chromium 的注销是「投递到 UI 线程」的异步动作：同一 tick 里 unregister 完
 *    立刻 register 同一个键，会被判成「已被占用」而失败（表现为改回原键注册不上）。
 *    所以这里让出一个事件循环再注册，并给一次短延迟重试兜底。
 * 失败（被别的程序占用 / 系统保留）不抛错，只把原因记进 quickShortcutInfo —— 硬性铁律：
 * 冲突一律「只提醒不拦截」，用户仍可保存该设置。
 */
function registerQuickShortcut(accInput) {
  const doRegister = async () => {
    unregisterShortcut(quickShortcutCurrent)
    quickShortcutCurrent = ''
    const acc = normalizeQuickAccelerator(accInput ?? getQuickShortcut()) || QUICK_DEFAULT_SHORTCUT
    if (!quickShortcutEnabled()) {
      quickShortcutInfo = { accelerator: acc, registered: false, error: '', disabled: true }
      return quickShortcutInfo
    }
    if (mainShortcutCurrent && mainShortcutCurrent.toLowerCase() === acc.toLowerCase()) {
      unregisterShortcut(mainShortcutCurrent)
      mainShortcutCurrent = ''
    }

  const attempt = () => {
    try {
      return globalShortcut.register(acc, toggleQuickRecord) === true
    } catch (err) {
      lastError = (err && err.message) || String(err)
      return false
    }
  }

  let lastError = ''
  let registered = false
  // 让出事件循环，等 Chromium 的异步注销真正落地
  await new Promise((r) => setImmediate(r))
  registered = attempt()
  for (const waitMs of [220, 600, 1500]) {
    if (registered) break
    await new Promise((r) => setTimeout(r, waitMs))
    registered = attempt()
  }
  let error = lastError
  if (!registered && !error) {
    error = '系统未授予该组合键（可能已被其它程序占用，或被 Windows 保留）'
  }
  if (registered) quickShortcutCurrent = acc
  quickShortcutInfo = { accelerator: acc, registered, error: registered ? '' : error, disabled: false }
  if (registered) {
    console.log(`[学习复盘工具] 快捷打卡呼出键已注册：${acc}`)
  } else {
    console.warn(`[学习复盘工具] 快捷打卡呼出键注册失败：${acc} —— ${error}`)
  }
  return quickShortcutInfo
  }

  const run = quickShortcutChain.then(doRegister, doRegister)
  quickShortcutChain = run.catch(() => {})
  return run
}

/** v1.0 + v1.0：轻量探活 + 可选 forceRehook 破除 Windows isRegistered 假阳性 */
let lastForceQuickRehookAt = Date.now()
function ensureQuickShortcutAlive(trigger, opts = {}) {
  if (!quickShortcutEnabled()) return
  const acc = getQuickShortcut()
  if (!acc) return
  let alive = false
  try {
    alive = globalShortcut.isRegistered(acc) === true
  } catch {
    alive = false
  }
  if (!alive || quickShortcutCurrent !== acc) {
    console.warn(`[学习复盘工具] 探活发现快捷打卡键 ${acc} 失联（${trigger}），正在自动重挂…`)
    void registerQuickShortcut(acc)
    return
  }
  if (opts && opts.forceRehook) {
    const winVisible = Boolean(quickWin && !quickWin.isDestroyed() && quickWin.isVisible())
    if (!winVisible) {
      console.log(`[学习复盘工具] 周期无感强重挂快捷打卡键 ${acc}（${trigger}）`)
      void registerQuickShortcut(acc)
    }
  }
}

/** 启动时／设置保存后统一重挂两个全局快捷键 */
let lastExplicitQuickSetAt = 0

async function applyGlobalShortcut(opts = {}) {
  registerMainShortcut()
  // v1.0 + v1.0: 显式 skipQuick 或 3s 内已由 quick:setShortcut 完成注册则跳过重复重挂
  if ((opts && opts.skipQuick) || Date.now() - lastExplicitQuickSetAt < 3000) {
    return quickShortcutInfo
  }
  return await registerQuickShortcut()
}

// ============================================================================
// v63：睡眠/休眠唤醒与屏幕解锁后重挂全局快捷键
// ----------------------------------------------------------------------------
// 为什么需要：Windows 下全局热键底层走系统 RegisterHotKey，休眠 / 混合睡眠 /
//   快速启动 / 远程桌面会话重连 / 锁屏解锁之后，热键可能被系统回收，而 Electron
//   侧仍认为已注册 —— 表现就是"快捷键按下去毫无反应"，且没有任何自愈路径
//   （此前唯一的重挂入口是用户自己去设置页点一次保存）。
// 做法：powerMonitor 的 resume / unlock-screen 事件 → 重跑一次注册。
//   · applyGlobalShortcut() = registerMainShortcut() + registerQuickShortcut()，两者
//     都是「先注销再注册」的**幂等**实现，重跑安全；registerQuickShortcut 内部还带
//     220ms 单次重试，且任何失败只记 quickShortcutInfo + 打日志，绝不抛错。
//   · 需求要求显式再确认打卡键，因此串行补一次 await registerQuickShortcut()；
//     串行执行，不会与上面的内部调用并发踩踏（并发注销-注册会互相抢键）。
// 防抖：resume 与 unlock-screen 常常前后脚一起触发，这里用 1.5s 定时器合并，
//   并用 rehookBusy 串行化，避免同一个键被两条链同时注销/注册。
// ============================================================================
let shortcutRehookTimer = null
let shortcutRehookBusy = false
let shortcutRehookPending = ''
function scheduleShortcutRehook(trigger) {
  if (shortcutRehookBusy) { shortcutRehookPending = trigger || 'pending'; return }
  if (shortcutRehookTimer) clearTimeout(shortcutRehookTimer)
  shortcutRehookTimer = setTimeout(async () => {
    shortcutRehookTimer = null
    if (shortcutRehookBusy) { shortcutRehookPending = trigger || 'pending'; return }
    shortcutRehookBusy = true
    try {
      registerMainShortcut()
      const info = await registerQuickShortcut()
      console.log(
        `[学习复盘工具] ${trigger} 后已重挂全局快捷键：` +
        `${info && info.registered ? `打卡键 ${info.accelerator} 正常` : '打卡键未启用或未注册'}`
      )
    } catch (err) {
      console.warn('[学习复盘工具] 唤醒后重挂快捷键失败（不影响其它功能）：', err && err.message)
    } finally {
      shortcutRehookBusy = false
      if (shortcutRehookPending) {
        const nextTrigger = shortcutRehookPending
        shortcutRehookPending = ''
        scheduleShortcutRehook(nextTrigger)
      }
    }
  }, 1500)
}

// 只允许运行一个实例：重复打开时聚焦到已有窗口，而不是再开一个
// v76.95：交付工具 —— `electron . --build-offline-pack` 直接产出桌面随身包并退出。
//   放在单实例锁**之前**：这样即使主应用正在托盘常驻，也能独立跑一次打包。
if (process.argv.includes('--build-offline-pack')) {
  app.whenReady().then(async () => {
    try {
      initDatabase(dataDir)
      const pack = buildOfflinePack(listOfflineReviewCards(), { imagesDir, ...offlinePackNet() })
      fs.mkdirSync(path.dirname(DESKTOP_PACK_PATH), { recursive: true })
      fs.writeFileSync(DESKTOP_PACK_PATH, pack.html, 'utf8')
      console.log(`[离线包] ${pack.bytes} bytes → ${DESKTOP_PACK_PATH} ${JSON.stringify(pack.stats)}`)
    } catch (err) {
      console.error('[离线包] 生成失败：', (err && err.message) || err)
    }
    app.exit(0)
  })
}

const isOfflinePackCli = process.argv.includes('--build-offline-pack')
const gotLock = isOfflinePackCli ? false : app.requestSingleInstanceLock()
if (!isOfflinePackCli && !gotLock) {
  app.quit()
} else if (!isOfflinePackCli) {
  app.on('second-instance', (_event, commandLine) => {
    // 再次启动时：如果窗口被隐藏到了托盘/最小化，必须把它显示出来，
    // 否则用户双击桌面图标会感觉"程序打不开"
    // v74：**带 --hidden/--silent 的二次启动不算"用户想看窗口"**（例如自启注册项被
    //   重复触发、或系统在会话切换时又拉了一次）。这种情况只保持托盘常驻、绝不弹窗，
    //   否则等于把"开机零弹窗"重新破坏掉。
    const silentRelaunch = Array.isArray(commandLine)
      ? commandLine.some((a) => START_HIDDEN_FLAGS.includes(String(a).toLowerCase()))
      : false
    if (silentRelaunch) {
      console.log('[学习复盘工具] 收到静默二次启动：保持托盘常驻、不弹主窗口')
      return
    }
    showMainWindow()
  })

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId(APP_USER_MODEL_ID)
    }
    try {
      session.defaultSession.setSpellCheckerEnabled(false)
    } catch {}
    // ⓪ v74：定稿「是否静默启动」（macOS 的 wasOpenedAtLogin 要 ready 后才查得准）。
    //   必须在 createWindow() **之前**完成 —— 窗口的 show 选项依赖它。
    //   v1.0：若为「立即重启更新」拉起（--relaunch-by-update），强制常规前景启动，绝不藏进托盘。
    const isRelaunchByUpdate = process.argv.includes('--relaunch-by-update')
    isSilentStart = isRelaunchByUpdate ? false : (startHiddenByArg || openedAtLogin())
    // ⓪½ v76.7：图标自检 —— 把解析结果写进日志。
    //   图标一旦退化成 Electron 默认的灰色原子，界面上完全看不出病因（exe 资源没打进？
    //   resources 没解包？路径解析失败？三种表现一模一样）。启动时明确报一次，
    //   排查时对着日志就能定位，不用猜。解析失败时顺便列出试过哪些路径。
    {
      const ext = process.platform === 'win32' ? 'ico' : 'png'
      const found = readIconBytes(ext)
      if (found) {
        console.log(
          `[学习复盘工具] 窗口图标：${found.path}（${found.buf.length} 字节${
            ext === 'ico' ? `，含尺寸 ${icoSizes(found.buf).join('/')}` : ''
          }）`
        )
      } else {
        console.warn(
          `[学习复盘工具] ⚠️ 未解析到合法应用图标（${ext}），窗口将回退 Electron 默认图标。` +
            `已尝试：${iconCandidates(ext).join(' | ')}`
        )
      }
    }
    console.log(
      `[学习复盘工具] 启动模式：${
        isSilentStart ? '静默（开机自启 → 只挂托盘、桌面零弹窗）' : '常规（显示主窗口）'
      }｜命令行：${process.argv.slice(1).join(' ') || '(无参数)'}`
    )
    let dbPath
    try {
      dbPath = initDatabase(dataDir) // ① 打开数据库
      dbReady = true
      syncMainLangFromDb()
      console.log(`[学习复盘工具] 数据库：${dbPath}`)

      // v76.94：一次性幂等迁移 —— 把历史「运维技术」统一改名为「运维」。
      //   背景：v76.72 的分类重命名只改前端 localStorage，库里 138 条记录 / 93 个知识点 /
      //   8 条标签字典仍叫「运维技术」，导致字典显示新名、卡片徽章与导图显示旧名。
      //   flag 只在上一次的迁移真正执行（或被确认无需执行）后落库，失败则下次启动重试。
      try {
        if (getSetting('migrated_category_yunwei_v7694') !== '1') {
          const mig = renameCategoryCascade('运维技术', '运维')
          if (mig.ok) {
            setSetting('migrated_category_yunwei_v7694', '1')
            if (!mig.noop && (mig.records || mig.points || mig.tags)) {
              console.log(
                `[迁移 v76.94] 分类「运维技术」→「运维」：records ${mig.records} / points ${mig.points} / tags ${mig.tags} / usage ${mig.usage}`
              )
            }
          } else {
            console.warn('[迁移 v76.94] 分类改名失败（下次启动重试）：', mig.error)
          }
        }
      } catch (err) {
        console.warn('[迁移 v76.94] 异常（已忽略，不影响启动）：', (err && err.message) || String(err))
      }

      // v76.95.9：一次性幂等标签归一 —— Shell / Shell脚本 这类同义碎片合流。
      //   ⛔ 只改「与规范名不同」的行，重复启动零副作用；失败不落 flag，下次启动自动重试。
      try {
        if (getSetting('migrated_tag_alias_v76959') !== '1') {
          const mig = normalizeTagAliases()
          if (mig.changed) {
            for (const d of mig.dates) {
              try { exportDayMarkdown(markdownDir, d, getDayRecords(d)) } catch { /* 单日镜像失败不阻断 */ }
            }
            console.log(
              `[迁移 v76.95.9] 同义标签归一：records ${mig.records} / points ${mig.points} / tags ${mig.tags} / 受影响日期 ${mig.dates.length}`
            )
            try { scheduleVaultSync() } catch { /* 未配置知识库时直接跳过 */ }
          }
          setSetting('migrated_tag_alias_v76959', '1')
        }
      } catch (err) {
        console.warn('[迁移 v76.95.9] 同义标签归一失败（下次启动重试）：', (err && err.message) || String(err))
      }
    } catch (err) {
      // 数据库初始化失败（权限/磁盘/文件损坏）→ 直接弹窗报错并退出，
      // 避免 db 仍为 null、后续 db.prepare() 抛 "Cannot read properties of null" 导致界面卡死
      console.error('[学习复盘工具] 数据库初始化失败：', err)
      dialog.showErrorBox(
        mt('dialog.dbInitErrorTitle'),
        mt('dialog.dbInitErrorBody', { dir: dataDir, err: err && err.message ? err.message : err })
      )
      app.quit()
      return
    }
    configureSafeStorage(safeStorage)
    initAIConfig(appRoot)                // ② 读取 AI 配置（.env / 环境变量）并无感升级历史明文 Key
    setImagesDir(imagesDir)              // ②½ 告知 AI 模块图片文件夹位置
    fs.mkdirSync(imagesDir, { recursive: true })
    fs.mkdirSync(filesDir, { recursive: true })
    // v76.42：回收站自动老化 —— 物理清理超过保留期（30 天）的软删记录。
    // ⚠️ 必须排在 gcOrphan* 之前：先让这些记录彻底消失，再把它们的图片/附件搬进
    //    deleted/ 子目录；否则孤儿清理会先发现"不再被引用"而直接把文件物理删掉。
    try {
      const purged = purgeExpiredTrash(TRASH_RETENTION_DAYS)
      if (purged.removed > 0) {
        for (const item of purged.items) moveRecordFilesToDeleted(item.images, item.files)
        if (Array.isArray(purged.trashedImages) && purged.trashedImages.length > 0) {
          Promise.allSettled(purged.trashedImages.map((fn) => trashImageFileSafe(imagesDir, fn).catch(() => {})))
        }
        console.log(`[学习复盘工具] 回收站自动清理 ${purged.removed} 条（超过 ${TRASH_RETENTION_DAYS} 天）`)
      }
    } catch (err) {
      console.warn(`[学习复盘工具] 回收站自动清理失败（不影响启动）：${err.message}`)
    }
    gcOrphanImages(imagesDir) // 启动清理孤儿图片（粘贴后未保存/崩溃残留的无引用文件）
    gcOrphanFiles(filesDir)   // 启动清理孤儿文件附件（拖入后未保存/崩溃残留的无引用文件）

    // 注册 appimg:// 协议：把 data/images/ 里的图片安全地提供给界面显示
    // v1.0：主目录找不到时回退检查 data/images/deleted/（修复回收站/已移出图片 404 空白）
    protocol.handle('appimg', async (request) => {
      try {
        const name = safeImageName(decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, '')))
        if (!name) return new Response('bad request', { status: 400 })
        const safeName = path.basename(name)
        const primaryFile = path.join(imagesDir, safeName)
        const deletedFile = path.join(imagesDir, 'deleted', safeName)
        const file = fs.existsSync(primaryFile) ? primaryFile : (fs.existsSync(deletedFile) ? deletedFile : '')
        if (!file) return new Response('not found', { status: 404 })
        if (/\.svg$/i.test(safeName)) {
          const buf = await fs.promises.readFile(file)
          return new Response(buf, {
            status: 200,
            headers: {
              'Content-Type': 'image/svg+xml; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:;"
            }
          })
        }
        return await net.fetch(pathToFileURL(file).href)
      } catch (err) {
        return new Response('error', { status: 500 })
      }
    })

    // 移除 Windows 默认菜单栏；macOS 必须保留最小 App/Edit/Window 原生菜单，确保 Cmd+C/V/A/Z 等快捷键生效
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        {
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' }
          ]
        },
        {
          label: 'Edit',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' }
          ]
        },
        {
          label: 'Window',
          submenu: [
            { role: 'minimize' },
            { role: 'close' }
          ]
        }
      ]))
    } else {
      Menu.setApplicationMenu(null)
    }

    // 同步主题到系统标题栏（在窗口创建前，避免标题栏颜色跳变）
    // v76.97：支持 'system' —— 原来的二元判断会把它压成 light，标题栏与页面主题打架
    nativeTheme.themeSource = themeToSource(getSetting('theme'))
    // ②¾ v76.19：窗口创建**之前**把 AUMID 与任务栏图标登记进注册表。
    //   任务栏按钮图标由 Windows 按 AUMID 解析，登记必须早于窗口被 shell 接收，
    //   否则首帧那一小段时间仍按"未登记"的路径走（exe 资源 + 可能已污染的图标缓存）。
    if (process.platform === 'win32') {
      try {
        const icoForTaskbar = materializeIcon('ico', activeIconKey())
        registerAppUserModelId(icoForTaskbar)
      } catch (err) {
        console.warn('[学习复盘工具] 任务栏图标登记失败（不影响启动）：', err && err.message)
      }
    }
    createWindow({ forceShow: isRelaunchByUpdate }) // ③ 创建主窗口（更新重启时强制前置显示首页）
    createTray()                         // ④ 创建系统托盘图标
    // ④.2 v58：预创建快捷打卡悬浮窗（保持隐藏）。提前建好并加载完页面，
    //     呼出时只剩 show/focus，做到"按下即出现"；不预建则首次呼出要等页面冷启动。
    createQuickWindow()
    // ④.3 v1.0：移动同步与随身离线复习包已下线，彻底停止内置局域网服务（零端口 13145 监听、零后台定时轮询）
    // ④.3¼' v76.26：**磁盘 asar 指纹**守卫（终结「人肉查杀任务管理器」）。
    //   ⚠️ 仅保留磁盘 app.asar 本体指纹巡检（与已移除的局域网静态漂移定时哨兵无关）。
    try {
      initFreshnessGuard(process.execPath, app.isPackaged, { currentVersion: app.getVersion() })
      onAssetDrift((info) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update:driftDetected', info)
          }
        } catch (err) {
          console.warn('[学习复盘工具] 推送资产漂移事件失败：', err && err.message)
        }
      })
      if (freshnessGuardTimer) clearInterval(freshnessGuardTimer)
      freshnessGuardTimer = setInterval(() => {
        Promise.resolve(checkAssetDrift()).catch(() => {
          /* 巡检绝不允许把主进程打挂 */
        })
      }, FRESHNESS_INTERVAL_MS)
    } catch (err) {
      console.warn('[学习复盘工具] 启动资产指纹守卫失败（不影响使用）：', err && err.message)
    }
    // ④.4 v76.16：**不启动任何外部隧道**。手机端一律走局域网直连（http://<内网IP>:<port>），
    //   毫秒级响应、不经境外节点、地址固定（PIN 只需输一次）。
    //   v76.15 曾引入境外临时隧道，实测带来高延迟丢包 + 地址每次都变 → 已物理拆除。
    // ④.5 应用自定义图标：已保存的 key 不在当前可选列表（比如旧版 4 套的残留值）时
    //     回退默认并写回 settings，下次启动不再重复回退
    const storedIcon = getSetting('app_icon')
    if (!APP_ICON_KEYS.includes(storedIcon)) {
      if (storedIcon) {
        console.warn(`[学习复盘工具] 已保存的图标「${storedIcon}」不在可选列表中，回退默认 ${APP_ICON_DEFAULT}`)
      }
      setSetting('app_icon', APP_ICON_DEFAULT)
      applyAppIcon(APP_ICON_DEFAULT)
    } else {
      applyAppIcon(storedIcon)
    }
    startReminderScheduler()             // ⑤ 启动每日/周期提醒调度器
    applyGlobalShortcut()                // ⑥ 注册全局快捷键（设置里开启才生效）
    // ⑥.5 v63：睡眠唤醒 / 屏幕解锁后自动重挂快捷键（修休眠后热键假死）
    try {
      powerMonitor.on('resume', () => {
        scheduleShortcutRehook('系统唤醒')
        triggerThrottledAssetDriftCheck()
      })
      powerMonitor.on('unlock-screen', () => {
        scheduleShortcutRehook('屏幕解锁')
        triggerThrottledAssetDriftCheck()
      })
      powerMonitor.on('user-did-become-active', () => scheduleShortcutRehook('会话激活'))
      try {
        screen.on('display-added', () => scheduleShortcutRehook('显示器接入'))
        screen.on('display-removed', () => scheduleShortcutRehook('显示器移除'))
        screen.on('display-metrics-changed', () => scheduleShortcutRehook('显示器参数变更'))
      } catch { /* screen 事件监听失败不影响主流程 */ }
      if (quickHealthTimer) clearInterval(quickHealthTimer)
      lastForceQuickRehookAt = Date.now()
      quickHealthTimer = setInterval(() => {
        try {
          const now = Date.now()
          const forceRehook = now - lastForceQuickRehookAt >= 10 * 60 * 1000
          if (forceRehook) lastForceQuickRehookAt = now
          ensureQuickShortcutAlive(forceRehook ? '10分钟强重挂' : '定时探活', { forceRehook })
        } catch { /* 探活失败静默 */ }
      }, 60 * 1000)
      console.log('[学习复盘工具] 已监听系统唤醒/解锁/会话激活/显示器变更事件，用于自动重挂全局快捷键')
    } catch (err) {
      console.warn('[学习复盘工具] 注册电源事件监听失败（快捷键仍可用，仅无自动重挂）：', err && err.message)
    }
    // ⑦ 开机自启状态：先校正注册项（修「有自启项但缺 --hidden」的陈旧状态），
    //   再以系统真实状态回写本地配置，保证开关回显与系统一致
    //   （用户在系统设置里手动关闭自启后，下次打开软件时开关会正确显示为"关"）
    reconcileAutoLaunch()
    setSetting('auto_launch', readAutoLaunch() ? '1' : '0')
    console.log(`[学习复盘工具] 数据目录：${dataDir}`)
    console.log(`[学习复盘工具] 数据库：${dbPath}`)
    console.log(`[学习复盘工具] Markdown 备份目录：${markdownDir}`)
    logDataStats() // 启动即报告数据量，让"数据还在"每次可见
    const seeded = seedMemoryCardsIfEmpty() // 个人记忆卡片：空表时导入内置 8 张记忆卡片（仅一次）
    seedClaudeInstructionsIfMissing() // 「给克劳德的说明」：settings 无 claude_instructions 时填入默认长记忆原文（仅一次）
    if (seeded > 0) console.log(`[学习复盘工具] 已导入内置个人记忆卡片 ${seeded} 张`)

    // v75.1：记忆复习「一次性放卡」—— 修「卡片总数 N 但今日待复习 0」的断层（v75 上线时
    // 被测试脚本把当天到期卡全部消费掉，用户点进去无卡可翻）。settings flag 上锁 → 只生效
    // 一次；此后完全依赖艾宾浩斯周期自然到期，绝不每轮启动都塞卡（那会架空间隔算法）。
    // getSetting/setSetting 都是同步 SQLite，这里无需 await；失败也不该影响启动。
    try {
      const seed = seedTodayReviewOnce(15)
      if (seed.seeded > 0) {
        console.log(`[学习复盘工具] 记忆复习：一次性放出 ${seed.seeded} 张卡片至 ${seed.today}（${seed.reason}）`)
      }
    } catch (err) {
      console.warn(`[学习复盘工具] 记忆复习放卡失败（忽略，不影响启动）：${err.message}`)
    }

    // ⑧ v62：启动期滚动备份（静默、非阻塞）。
    //   每天一份一致性快照 → data/backups/study-review-YYYY-MM-DD.db.bak，仅保留最近 7 份。
    //   刻意不 await：备份是纯 IO，绝不能让"主库是单点"的兜底拖慢应用启动；
    //   失败也只打日志，不影响任何已就绪的界面功能。
    //   v76.8：改为「成功才标记 backup_last_date」—— 原来启动先标记再备份，
    //   备份当天失败（磁盘满/占用）后当日不再重试，最坏丢 1 天备份窗口；
    //   现在失败后心跳会按 10 分钟节流自动重试（runRollingBackup 幂等，
    //   心跳 20s 后重复触发也只会"当天已存在则跳过"，无副作用）。
    const bootDay = todayString()
    runRollingBackup(backupsDir, bootDay)
      .then((r) => {
        if (r.error) {
          // v76.8：失败不再预写 backup_last_date —— 心跳会按节流重试，
          // 否则当天备份失败后要等到第二天才有下一次快照，最坏丢 1 天备份窗口。
          console.warn(`[学习复盘工具] 数据库自动备份失败：${r.error}（稍后自动重试）`)
        } else {
          setSetting('backup_last_date', bootDay)
          const pruned = r.pruned.length ? `，清理旧快照 ${r.pruned.length} 份` : ''
          console.log(`[学习复盘工具] 数据库快照${r.created ? '已生成' : '当天已存在'}：${r.file}（保留 ${r.kept} 份${pruned}）`)
        }
      })
      .catch(() => { /* runRollingBackup 内部已兜底，这里只防极端情况 */ })
  }).catch((err) => {
    console.error('[学习复盘工具] 启动阶段未捕获异常：', err)
  })

  app.on('activate', () => {
    showMainWindow()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      destroyAuxiliaryWindows()
      // 托盘模式下窗口只是隐藏，真正全部关闭才退出
      app.quit()
    }
  })
}

// ============================================================================
// IPC 接口：界面通过 preload 里的白名单方法调用这里
// 统一返回 { ok: true, data } 或 { ok: false, error: 中文错误信息 }，
// 界面只要检查 ok 字段就能拿到干净的错误提示，不会看到一堆英文堆栈。
// ============================================================================

/** 注册 IPC 接口的小工具：自动包上 try/catch 和统一返回结构。
 *  注意：ipcMain.handle 的回调第一个参数是 event 对象，
 *  这里把它剥掉，让各个处理器直接接收业务参数。 */
// v42：这些通道会改动已同步进知识库的数据（记录/要点/周期总结/记忆卡/原件），
// 成功后排队一次去抖同步（幂等，失败只打日志，绝不影响主流程与界面）
const VAULT_SYNC_CHANNELS = new Set([
  'record:save', 'record:delete', 'day:delete',
  'record:updateContent', 'record:updateCategory', 'record:updateImages',
  'record:updateFull', 'record:updateBody', 'record:updateAI',
  'point:update', 'point:delete',
  'image:delete', 'file:delete',
  'summary:savePeriod',
  'memory:save', 'memory:delete', 'memory:importBatch',
  // v76.42 / v1.0 回收站：记录与单图软删/还原/彻底删除/批量管理同样同步知识库镜像
  'record:restore', 'trash:hardDelete', 'trash:empty',
  'image:softDelete', 'trash:restoreImage', 'trash:hardDeleteImage', 'trash:batchRestore', 'trash:batchHardDelete',
  // v76.43 跨天迁移：迁出日与迁入日的镜像都要重算
  'record:moveDate', 'day:moveDate',
  // v76.43 写操作全链路审查补漏（这三个通道都会改写记录内容 / 标签归属 → 知识主干必须重建）：
  //   record:bulkSetCategoryTag —— 桌面端此前漏登记（手机端 server.js 里本来就有，属双端不一致）
  //   tags:merge / tags:delete  —— 会改写 points.tag 与 records.manual_tag
  'record:bulkSetCategoryTag', 'tags:merge', 'tags:delete', 'summary:deletePeriod'
])
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const data = await fn(...args)
      if (VAULT_SYNC_CHANNELS.has(channel)) scheduleVaultSync()
      return { ok: true, data }
    } catch (err) {
      console.error(`[IPC:${channel}]`, err)
      return { ok: false, error: err.message || String(err), code: err.code || null }
    }
  })
}

/** 当天日期字符串（本地时区，格式 YYYY-MM-DD） */
function todayString() {
  const d = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

// ---- 应用初始化信息 & 语言切换 ----
handle('i18n:getState', () => buildPopupI18nPayload(getMainI18nState()))
handle('i18n:setLang', (pref) => applyMainLang(pref))

handle('app:init', () => ({
  isDev: !app.isPackaged,
  today: todayString(),
  dbPath: path.join(dataDir, 'study-review.db'),
  markdownDir,
  // 年份下拉动态化：前端用 earliest 起步、current 收尾，0 硬编码
  yearRange: getRecordYearRange(),
  // 刷新一次 .env 读取；顺带告诉界面当前选中的服务商
  ai: { ...initAIConfig(appRoot), selectedProvider: getSelectedProvider() },
  ...getMainI18nState()
}))

// ---- AI 分析（只分析，不保存；使用当前选中的服务商）----
// 直接走原生 ipcMain.handle 以拿到 event，在自动重试时向界面推送进度（信封与 handle() 一致）
ipcMain.handle('ai:generate', async (event, text, images) => {
  try {
    const safeImages = (Array.isArray(images) ? images : []).map((fn) => {
      const clean = safeImageName(fn)
      if (!clean) throw new Error(mt('error.invalidImageName'))
      return clean
    })
    const data = await generateSummary(String(text || ''), safeImages, (attempt) => {
      try { event.sender.send('ai:retry', { attempt }) } catch { /* 窗口已关闭 */ }
    })
    return { ok: true, data }
  } catch (err) {
    console.error('[IPC:ai:generate]', err)
    return { ok: false, error: err.message || String(err), code: err.code || null }
  }
})
// 渲染层「取消」按钮触发：中止当前正在进行的 AI 请求（不返回结果）
ipcMain.on('ai:cancel', () => cancelCurrentGenerate())

// ---- AI 服务商管理：列表 / 保存选择与各家的 Key ----
handle('ai:listProviders', () => listProviders())
handle('ai:getProviderKey', (providerId) => getProviderKey(providerId))
handle('ai:clearProviderKey', (providerId) => clearProviderKey(providerId))
handle('ai:saveProviderSettings', (providerId, keys, model) => {
  const result = saveProviderSettings(providerId, keys)
  // 可选：给某家服务商单独指定模型（留空则清空自定义模型，回退默认）
  if (typeof model === 'string') {
    setSetting(`aimodel_${providerId}`, model.trim())
  }
  return result
})
handle('ai:fetchModels', (payload) => fetchProviderModels(payload || {}))
handle('ai:testConnection', (payload) => testProviderConnection(payload || {}))

// ---- Claude 手动流程（纯剪贴板，无任何内嵌窗口 / 外链浏览器）----
// ① 把"提示词模板+内容"复制到剪贴板（periodWord：日/周/月/年，决定模板措辞）
handle('claude:prepare', (text, periodWord) => {
  const clipText = buildClaudeClipboardText(String(text || ''), String(periodWord || '日'))
  clipboard.writeText(clipText)
  return { copiedChars: clipText.length }
})

// ② 解析粘贴回来的 Claude 回复（宽松模式，永不报错）
handle('claude:parse', (text) => parseClaudeReply(String(text || '')))

// ③ 行动建议 Claude 手动通道：组装「提示词规则+全周期内容」写剪贴板（无窗口创建）
// ---- 周期总结「用DeepSeek总结」（v76.31）：与手动通道同源的 prompt，API 直调一步到位 ----
// 渲染层已按日期聚合好周期内容（aggText，与手动复制弹窗共享同一份汇总），
// 这里构建周期 prompt → AI 直出三段式文本 → 直接存为周期总结（跳过一切中间弹窗）。
// 保存沿用 savePeriodSummary 的破坏性 upsert（同周期覆盖旧总结 = 「重新生成」语义）。
// 用原生 ipcMain.handle：要拿 event.sender 推送自动重试进度（与 ai:generate 一致）。
ipcMain.handle('period:generateDeepseek', async (event, payload) => {
  try {
    const p = payload || {}
    const periodType = String(p.periodType || 'week')
    if (!['week', 'month', 'year'].includes(periodType)) throw new Error(mt('error.invalidPeriodType'))
    const periodWord = { week: '周', month: '月', year: '年' }[periodType]
    const aggText = String(p.aggText || '').trim()
    if (!aggText) throw new Error(mt('error.emptyPeriodContent'))
    const ai = await generatePeriodSummaryText(
      aggText, periodWord, listCategoryNames(), listTagNames(),
      (attempt) => {
        try { event.sender.send('ai:retry', { attempt }) } catch { /* 窗口已关闭 */ }
      }
    )
    const saved = savePeriodSummary({
      periodType,
      startDate: String(p.startDate || ''),
      endDate: String(p.endDate || ''),
      periodLabel: String(p.periodLabel || ''),
      content: ai.text,
      recordCount: Number(p.recordCount) || 0
    })
    try { scheduleVaultSync() } catch { /* 未配置知识库不影响返回 */ }
    return { ok: true, data: Object.assign({}, saved, { providerName: ai.providerName, modelUsed: ai.modelUsed, fellBack: ai.fellBack }) }
  } catch (err) {
    console.error('[IPC:period:generateDeepseek]', err)
    return { ok: false, error: err.message || String(err), code: err.code || null }
  }
})

// ---- v76.34 数据版本探针：手机端每 2 秒轮询比对，电脑端写库后手机静默秒级刷新 ----
handle('sync:dataVersion', () => ({ version: getDataVersion() }))

handle('action:prepareClaude', (periodType, startDate, endDate) => {
  const type = String(periodType || '').trim()
  const start = String(startDate || '').trim()
  const end = String(endDate || '').trim()
  if (!['week', 'month', 'year'].includes(type)) throw new Error(mt('error.invalidPeriodType'))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error(mt('error.invalidDateRange'))
  const rows = getRangeRecordRows(start, end)
  if (rows.length === 0) throw new Error(mt('error.emptyPeriodRecords'))
  const sourceData = buildActionSourceData(rows)
  const dates = [...sourceData.keys()].sort()
  const aggText = buildFullAggText(sourceData)
  const word = { week: '周', month: '月', year: '年' }[type] || '周期'
  const rangeLabel = `${start} ~ ${end} · ${word}（共 ${dates.length} 天有记录）`
  const clipText = buildActionClaudeClipboardText(aggText, rangeLabel)
  clipboard.writeText(clipText)
  return { copiedChars: clipText.length, dates: dates.length, rangeLabel }
})

// ④ 行动建议 Claude 手动通道：解析粘贴回来的三栏 JSON 回复（宽松模式）
handle('claude:parseActions', (text) => parseActionClaudeReply(String(text || '')))

// ⑤ 保存 Claude 手动生成的行动建议（saveActionSuggestion 内建覆盖合并语义：
//    v57 —— 文本一致的条目从「全局状态注册表」继承勾选状态（跨周期/跨生成共享）；
//    新结果里没有的旧条目：已完成的永久保留（沉底归档），未完成的才删除），返回保存后的完整建议
handle('action:saveManual', (periodType, startDate, endDate, modules) => {
  const saved = saveActionSuggestion({
    periodType: String(periodType || ''),
    startDate: String(startDate || ''),
    endDate: String(endDate || ''),
    modules: {
      action: modules?.action || [],
      pitfall: modules?.pitfall || [],
      question: modules?.question || []
    }
  })
  return saved
})

// ⑥ 通用剪贴板写入（记忆模板复制等纯本地场景用；Electron file:// 下 navigator.clipboard 不可靠）
handle('clipboard:writeText', (text) => {
  clipboard.writeText(String(text ?? ''))
  return { copiedChars: String(text ?? '').length }
})

// ---- v76.47 + v1.0 图片源解析：appimg:///name → data/images/name（含 deleted/ 回退）----
// 只接受三种来源：appimg 协议 URL / dataURL（临时落盘）/ data/images 目录内的绝对路径。
// 刻意不放行任意绝对路径 —— OCR 与写剪贴板都不该变成「任意文件读取」。
function resolveImageSource(src) {
  const raw = String(src || '')
  if (/^data:image\//i.test(raw)) return raw // ocr.js / nativeImage 各自消费
  if (/^appimg:\/\//i.test(raw)) {
    const name = safeImageName(decodeURIComponent(new URL(raw).pathname.replace(/^\/+/, '')))
    if (!name) throw new Error(mt('error.invalidImageName'))
    const primary = path.join(imagesDir, name)
    if (fs.existsSync(primary)) return primary
    const deleted = path.join(imagesDir, 'deleted', name)
    if (fs.existsSync(deleted)) return deleted
    return primary
  }
  const norm = path.normalize(raw)
  if (norm.startsWith(imagesDir + path.sep) && fs.existsSync(norm)) return norm
  throw new Error(mt('error.unsupportedImageSource'))
}

function parseSvgIntrinsicSize(svgText) {
  const openTag = (String(svgText || '').match(/<svg\b[^>]*>/i) || [''])[0]
  const vbM = openTag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)
  if (vbM) {
    const parts = vbM[1].trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { w: Math.round(parts[2]), h: Math.round(parts[3]) }
    }
  }
  const wM = openTag.match(/\bwidth\s*=\s*["']([^"'%]+)["']/i)
  const hM = openTag.match(/\bheight\s*=\s*["']([^"'%]+)["']/i)
  const pw = wM ? Math.round(parseFloat(wM[1]) || 0) : 0
  const ph = hM ? Math.round(parseFloat(hM[1]) || 0) : 0
  if (pw > 0 && ph > 0) return { w: pw, h: ph }
  return { w: 1200, h: 800 }
}

function normalizeSvgForHdRender(svgText, natW, natH, targetW, targetH) {
  const src = String(svgText || '')
  return src.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs) => {
    let attrs = String(rawAttrs || '')
    if (!/\bxmlns\s*=/i.test(attrs)) attrs += ' xmlns="http://www.w3.org/2000/svg"'
    if (!/\bviewBox\s*=/i.test(attrs)) attrs += ` viewBox="0 0 ${natW} ${natH}"`
    attrs = attrs.replace(/\s+\b(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    return `<svg${attrs} width="${targetW}" height="${targetH}">`
  })
}

/**
 * v1.0：主进程 3x~4x 真正无截断超锐利 PNG 合成（100% 免疫屏幕分辨率截断、HiDPI 二次缩放发虚与 Canvas 污染）。
 * - 优先路径（纯矢量 SVG）：重写根 <svg width/height> 为真实 3x~4x 物理像素，在离屏同源页用 <canvas> 直出无损 PNG → nativeImage.createFromBuffer（scaleFactor=1.0）；
 * - 兜底强路径（含 <foreignObject> 或 Canvas 异常）：离屏窗 + CDP Emulation.setDeviceMetricsOverride(deviceScaleFactor=scale) + Page.captureScreenshot 直出全物理像素 PNG。
 */
async function renderSvgOrImageToHdNativeImage({ svgText = '', dataUrl = '', filePath = '' } = {}) {
  let rawSvg = String(svgText || '')
  let imgDataUrl = dataUrl
  let natW = 1200
  let natH = 800
  if (rawSvg) {
    const dim = parseSvgIntrinsicSize(rawSvg)
    natW = dim.w
    natH = dim.h
  } else if (!imgDataUrl && filePath) {
    const buf = await fs.promises.readFile(filePath)
    const ext = path.extname(filePath).slice(1).toLowerCase()
    if (ext === 'svg') {
      rawSvg = buf.toString('utf8')
      const dim = parseSvgIntrinsicSize(rawSvg)
      natW = dim.w
      natH = dim.h
    } else {
      const mime =
        ext === 'webp' ? 'image/webp' :
        ext === 'gif' ? 'image/gif' :
        ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png'
      imgDataUrl = `data:${mime};base64,${buf.toString('base64')}`
    }
  }
  if (!rawSvg && !imgDataUrl) throw new Error(mt('error.imageDecodeFailed'))

  const longest = Math.max(1, natW, natH)
  const desiredScale = rawSvg ? Math.min(4, Math.max(3, Math.round((3600 / longest) * 10) / 10)) : 2
  const rawW = Math.max(1, Math.round(natW * desiredScale))
  const rawH = Math.max(1, Math.round(natH * desiredScale))
  const maxEdge = 4096
  const cap = Math.max(rawW, rawH) > maxEdge ? maxEdge / Math.max(rawW, rawH) : 1
  const outW = Math.max(1, Math.round(rawW * cap))
  const outH = Math.max(1, Math.round(rawH * cap))
  const effectiveScale = Math.max(1, Number((outW / Math.max(1, natW)).toFixed(4)))
  const hasForeignObject = rawSvg ? /<foreignObject\b/i.test(rawSvg) : false

  const makeWaitLoadHtml = (targetWin) => async (htmlStr) => {
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('HD image render timeout')), 8000)
      targetWin.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve() })
      targetWin.webContents.once('did-fail-load', (_e, _c, desc) => { clearTimeout(timer); reject(new Error(desc || 'HD image load failed')) })
    })
    await targetWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlStr))
    await done
  }

  let offWin = null
  let cdpWin = null
  let dbgAttached = false
  try {
    // 路径 1：纯矢量 SVG 或非 SVG 位图 → 离屏无限制 Canvas 直接按 outW × outH 真物理像素栅格化
    if (!hasForeignObject) {
      offWin = new BrowserWindow({
        show: false,
        width: 64,
        height: 64,
        useContentSize: true,
        enableLargerThanScreen: true,
        frame: false,
        backgroundColor: '#ffffff',
        webPreferences: {
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      })
      try {
        const canvasSrc = rawSvg
          ? 'data:image/svg+xml;base64,' + Buffer.from(normalizeSvgForHdRender(rawSvg, natW, natH, outW, outH), 'utf8').toString('base64')
          : imgDataUrl
        const html = '<!doctype html><html><head><meta charset="UTF-8"></head><body style="margin:0;background:#fff;"></body></html>'
        await makeWaitLoadHtml(offWin)(html)
        const pngDataUrl = await offWin.webContents.executeJavaScript(`(async () => {
          const src = ${JSON.stringify(canvasSrc)};
          const targetW = ${outW};
          const targetH = ${outH};
          const isSvg = ${JSON.stringify(Boolean(rawSvg))};
          const im = new Image();
          im.decoding = 'sync';
          await new Promise((res, rej) => {
            im.onload = res;
            im.onerror = () => rej(new Error('svg/img decode error'));
            im.src = src;
          });
          if (typeof im.decode === 'function') { try { await im.decode(); } catch {} }
          const w = isSvg ? targetW : Math.max(1, im.naturalWidth || targetW);
          const h = isSvg ? targetH : Math.max(1, im.naturalHeight || targetH);
          const cv = document.createElement('canvas');
          cv.width = w;
          cv.height = h;
          const ctx = cv.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(im, 0, 0, w, h);
          return cv.toDataURL('image/png');
        })()`)
        const m = typeof pngDataUrl === 'string' && pngDataUrl.match(/^data:image\/png;base64,(.+)$/)
        if (m) {
          const pngBuf = Buffer.from(m[1], 'base64')
          const nativeImg = nativeImage.createFromBuffer(pngBuf)
          if (nativeImg && !nativeImg.isEmpty()) return { image: nativeImg, scale: effectiveScale, width: outW, height: outH }
        }
      } catch {
        // 静默回落至 CDP 超清光栅化路径
      }
    }

    // 路径 2：含 <foreignObject> 或 Canvas 回落 → 离屏窗加载轻壳 + JS 注入图片 + CDP Page.captureScreenshot(clip.scale=effectiveScale) 全物理像素直出（100% 免疫 Canvas 污染与屏幕截断）
    cdpWin = new BrowserWindow({
      show: false,
      width: Math.max(64, Math.ceil(natW)),
      height: Math.max(64, Math.ceil(natH)),
      useContentSize: true,
      enableLargerThanScreen: true,
      frame: false,
      backgroundColor: '#ffffff',
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    const cdpSrc = rawSvg
      ? 'data:image/svg+xml;base64,' + Buffer.from(normalizeSvgForHdRender(rawSvg, natW, natH, natW, natH), 'utf8').toString('base64')
      : imgDataUrl
    const shellHtml = '<!doctype html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;overflow:hidden;background:#ffffff;"></body></html>'
    try {
      await makeWaitLoadHtml(cdpWin)(shellHtml)
      await cdpWin.webContents.executeJavaScript(`(async () => {
        const im = document.createElement('img');
        im.id = 'hd-img';
        im.style.cssText = 'display:block;width:${natW}px;height:${natH}px;';
        document.body.appendChild(im);
        await new Promise((res, rej) => {
          im.onload = res;
          im.onerror = () => rej(new Error('cdp img load error'));
          im.src = ${JSON.stringify(cdpSrc)};
        });
        if (typeof im.decode === 'function') { try { await im.decode(); } catch {} }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`)
      cdpWin.webContents.debugger.attach('1.3')
      dbgAttached = true
      const shot = await Promise.race([
        cdpWin.webContents.debugger.sendCommand('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          clip: { x: 0, y: 0, width: natW, height: natH, scale: effectiveScale }
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('CDP screenshot timeout')), 8000))
      ])
      if (shot && shot.data) {
        const pngBuf = Buffer.from(shot.data, 'base64')
        const nativeImg = nativeImage.createFromBuffer(pngBuf)
        if (nativeImg && !nativeImg.isEmpty()) {
          const sz = nativeImg.getSize()
          return { image: nativeImg, scale: effectiveScale, width: sz.width, height: sz.height }
        }
      }
    } catch {
      // 最终保底：capturePage()
    }

    const fallbackImg = await cdpWin.webContents.capturePage()
    if (!fallbackImg || fallbackImg.isEmpty()) throw new Error(mt('error.imageDecodeFailed'))
    const fsz = fallbackImg.getSize()
    return { image: fallbackImg, scale: effectiveScale, width: fsz.width, height: fsz.height }
  } finally {
    if (dbgAttached && cdpWin && !cdpWin.isDestroyed()) {
      try { cdpWin.webContents.debugger.detach() } catch {}
    }
    try {
      if (cdpWin && !cdpWin.isDestroyed()) cdpWin.destroy()
    } catch {}
    try {
      if (offWin && !offWin.isDestroyed()) offWin.destroy()
    } catch {}
  }
}

// ---- v76.47 Windows 原生实况文本（Windows.Media.Ocr，离线、零三方依赖）----
handle('ocr:recognize', async (src) => {
  const target = resolveImageSource(src)
  const result = await recognizeImage(target)
  // dataURL 通道的临时文件由 ocr.js 内部清理；这里只回传结果
  return { supported: !!result.supported, reason: result.reason || null, width: result.width || 0, height: result.height || 0, lines: result.lines || [] }
})

// ---- v76.47 + v1.0 整图写入系统剪贴板（3x~4x 真正无截断超清 PNG 位图，根治模糊、Tainted canvases 与源码误复制）----
handle('clipboard:writeImage', async (src) => {
  const target = resolveImageSource(src)
  const isSvgData = /^data:image\/svg\+xml/i.test(target)
  const isSvgFile = !/^data:/i.test(target) && /\.svg$/i.test(target)
  let image = null
  let usedScale = 1
  if (isSvgData || isSvgFile) {
    let svgText = ''
    if (isSvgFile) {
      svgText = await fs.promises.readFile(target, 'utf8')
    } else {
      const b64 = target.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?;base64,(.+)$/i)
      if (b64) svgText = Buffer.from(b64[1], 'base64').toString('utf8')
      else {
        const comma = target.indexOf(',')
        const body = comma >= 0 ? target.slice(comma + 1) : ''
        try { svgText = decodeURIComponent(body) } catch { svgText = body }
      }
    }
    const rendered = await renderSvgOrImageToHdNativeImage({ svgText })
    image = rendered.image
    usedScale = rendered.scale
  } else {
    if (/^data:image\//i.test(target)) {
      const m = target.match(/^data:image\/[^;]+;base64,(.+)$/i)
      image = m ? nativeImage.createFromBuffer(Buffer.from(m[1], 'base64')) : nativeImage.createFromDataURL(target)
    } else {
      const fileBuf = await fs.promises.readFile(target)
      image = nativeImage.createFromBuffer(fileBuf)
    }
    if (!image || image.isEmpty()) {
      const rendered = await renderSvgOrImageToHdNativeImage(
        /^data:image\//i.test(target) ? { dataUrl: target } : { filePath: target }
      )
      image = rendered.image
      usedScale = rendered.scale
    }
  }
  if (!image || image.isEmpty()) throw new Error(mt('error.imageDecodeFailed'))
  clipboard.writeImage(image)
  const size = image.getSize()
  return { ok: true, copied: true, width: size.width, height: size.height, scale: usedScale, format: 'png' }
})

// ---- v76.47 快捷打卡双模频次加权 ----
handle('frecency:pick', (query, recordId) => recordFrecencyPick(query, recordId))
handle('frecency:board', (limit) => quickFrecencyBoard(limit))

// ---- 个人记忆卡片（设置页「个人记忆」）：仅本地存储与管理，不注入任何 AI 调用 ----
handle('memory:list', () => listMemoryCards())
handle('memory:save', (payload) => saveMemoryCard(payload))
handle('memory:delete', (id) => deleteMemoryCard(id))
handle('memory:importBatch', (cards) => {
  const ids = insertMemoryCards(Array.isArray(cards) ? cards : [])
  return { inserted: ids.length }
})

// ---- v75 艾宾浩斯间隔复习（顶栏「记忆复习」页）----
// ⚠️ 前缀刻意用 review: 而不是 memory: —— memory: 已被上面的「个人记忆卡片」占用，
//    两者是完全不同的东西：个人记忆 = 关于「我」的事实卡；复习卡 = 我写过的复盘要复习。
// 复习评分只改本地调度状态（review_cards），不写知识库，所以不登记进 VAULT_SYNC_CHANNELS。
handle('review:getDue', (date) => getDueReviewCards(date || todayString()))
// v76.96.1：某分类的全量卡片（纯浏览模式用；不过滤 due_date / state，仍排除已挂起）
handle('review:getByTag', (tag) => getReviewCardsByTag(tag))
// 第三参 free=true 时评分只留痕、不改艾宾浩斯排期（自由复习模式）
handle('review:submit', (cardId, rating, free) => reviewCard(cardId, rating, { free: free === true }))
handle('review:getStats', (date) => getReviewStats(date || todayString()))
// v76.95.7：分类聚合（记忆复习顶部数字 / 进度条随分类联动）
handle('review:getTagStats', (date) => getReviewTagStats(date || todayString()))
// 历史全量补全：幂等，首次进入「记忆复习」页时调用一次即可（启动时也会兜一次）
handle('review:backfill', () => backfillReviewCards())
// v75.1 自由复习：随机取一批卡片，不看 due_date（今天没到期也能温习）
handle('review:getFree', (limit) => getFreeReviewCards(limit))
// v75.1 一次性放卡：settings 里 flag 上锁，真正只执行一次（重复调用安全、不改数据）
handle('review:seedToday', (limit) => seedTodayReviewOnce(limit))

// ---- v76.28 卡片「不再复习 / 挂起」闭环 ----
// 挂起 = 软标记（suspended=1），卡片与全部复习历史原样保留 ⇒ 「恢复复习」是原样复活而非重开。
// 门禁加在 db.js 的 SQL 里（getDueReviewCards / getFreeReviewCards / getReviewStats / seedTodayReviewOnce），
// 所以**任何调用方**（含手机端 RPC）都拿不到挂起卡，不只是电脑端界面过滤。
handle('review:suspend', (cardId, suspend) => setReviewCardSuspended(cardId, suspend !== false))
/** 「已挂起」管理列表（含恢复入口） */
handle('review:listSuspended', () => listSuspendedReviewCards())

// ---- v76.28 退出快照的「手动触发 / 状态查询」----
// 用途有两个，都是白名单内的：
//   ① 核验脚本经 CDP 驱动**真实代码路径**（与 before-quit 调的是同一个 runQuitSnapshot），
//      而不是另写一份逻辑去"模拟"快照 —— 那样测不到真实行为；
//   ② 用户在设置页可看到「上次退出快照」的位置与份数（只读探测）。
// ⚠️ 可选参数 `now`（毫秒时间戳）只影响**快照文件名里的时间**，用于核验脚本造多份快照验滚动淘汰；
//    渲染层的正常调用永远不传它。
handle('backup:snapshotNow', (payload) => {
  const dbPath = getDatabaseFilePath()
  if (!dbPath) throw new Error('数据库尚未初始化')
  const now = payload && Number(payload.now) ? new Date(Number(payload.now)) : undefined
  // 可选 dirs：核验脚本用它把测试快照写进**隔离目录**，绝不污染用户真实备份仓；生产不传 = 默认目录
  const dirs = payload && Array.isArray(payload.dirs) && payload.dirs.length ? payload.dirs : DEFAULT_SNAPSHOT_DIRS
  return runQuitSnapshot({
    dbPath,
    dirs,
    keep: DEFAULT_KEEP,
    checkpoint: checkpointWal,
    now
  })
})
/** 只读探测快照目录状态（不生成任何文件） */
handle('backup:snapshotStatus', () => ({
  ...inspectSnapshotDir(DEFAULT_SNAPSHOT_DIRS),
  keep: DEFAULT_KEEP,
  candidates: DEFAULT_SNAPSHOT_DIRS
}))

// ---- v42 知识库（Obsidian Vault）单向同步：配置 / 立即同步 / 打开库文件夹 ----
handle('vault:getConfig', () => getVaultConfig())
handle('vault:setConfig', (cfg) => setVaultConfig(cfg || {}))
handle('vault:syncNow', () => syncVaultNow())
// v76.43：记录正文/总结变更后的「即时镜像写盘」。
//   主进程 handle() 包装器只做 2.5s 去抖排队（scheduleVaultSync）——对"用户正盯着卡片看"
//   的编辑/重新总结来说太慢，渲染层的级联同步要立刻踢一脚。
//   尊重自动同步开关：关掉时返回 skipped，绝不偷偷写用户的库。
handle('vault:flushNow', () => {
  const cfg = getVaultConfig()
  if (!cfg.autoSync) return { skipped: true, reason: 'autoSync-off' }
  return syncVaultNow()
})
// v76.26：手机端联动同步的状态查询（供设置页展示最近一次结果 & 核验脚本断言链路）
handle('vault:mobileSyncStatus', () => getMobileSyncStatus())
// v76.26：显式触发一次「手机端联动」同步（核验脚本用它验证 800ms 防抖 + 5s 间隔链路）
handle('vault:mobileSyncTrigger', () => ({ scheduled: scheduleMobileVaultSync() }))
handle('vault:pickFolder', async (currentPath) => {
  const candidate = String(currentPath || '').trim() || getVaultConfig().path || ''
  const opts = {
    title: mt('settings.vaultBrowseTitle'),
    properties: ['openDirectory']
  }
  if (candidate) {
    try {
      if (fs.existsSync(candidate)) opts.defaultPath = candidate
    } catch { /* ignore invalid path */ }
  }
  const { canceled, filePaths } = await dialog.showOpenDialog(activeDialogWin(), opts)
  if (canceled || !Array.isArray(filePaths) || !filePaths[0]) return { canceled: true, path: '' }
  return { canceled: false, path: filePaths[0] }
})
handle('vault:openFolder', async () => {
  const cfg = getVaultConfig()
  const target = cfg.exists ? cfg.path : (cfg.cleared ? '' : VAULT_DEFAULT_PATH)
  if (!target) return { opened: false, error: 'Vault path is not configured' }
  const { shell } = await import('electron')
  const err = await shell.openPath(target)
  return { opened: !err, error: err || null }
})

// ---- v76.26 版本指纹自检 + 一键安全重启（终结幽灵进程）----
// 只读巡检：比对「进程启动时的磁盘 asar 指纹」与「此刻磁盘 asar 指纹」。
handle('update:freshnessStatus', async () => {
  await waitFreshnessInit()
  return getFreshnessStatus()
})
// 供核验脚本主动触发一次复核（生产环境由 5 分钟定时器 + 唤窗时自动触发，无需手动）
handle('update:checkNow', () => checkAssetDrift())
// ⚠️ 仅供自动化核验：注入伪造的磁盘指纹以构造「漂移」场景，
//    避免测试为了验断言去真的替换线上 app.asar（那是破坏性操作）。
//    生产渲染层不会调用它；注入值只影响 checkAssetDriftWithInjection。
handle('update:injectDiskFingerprint', async (fp) => {
  await waitFreshnessInit()
  const r = injectDiskFingerprint(typeof fp === 'string' ? fp : '')
  return { ...r, status: await checkAssetDriftWithInjection() }
})
handle('update:driftCheckInjected', () => checkAssetDriftWithInjection())
/**
 * 一键重启（需求第三部分「安全退出链」）：
 *   ① 草稿落盘 —— 由渲染层在调用本通道**之前**同步执行（saveDraftNow 是同步写 localStorage），
 *      主进程这里再用 beforeExit 钩子兜一次：把「重启前草稿已处理」这件事写进日志，
 *      使 ①②③ 三步在核验时可逐条取证。
 *   ② app.relaunch()  ③ app.exit(0)
 */
handle('app:relaunchSafely', (_payload, e) => {
  // 通知所有窗口「准备重启」（渲染层可据此再补救一次草稿）
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('update:beforeRelaunch')
    }
  } catch (err) {
    console.warn('[学习复盘工具] 广播重启前事件失败（继续重启）：', err && err.message)
  }
  console.log('[学习复盘工具] 用户触发「一键重启生效」：草稿已落盘 → app.relaunch() → app.exit(0)')
  // 给渲染层一点时间处理 beforeRelaunch（同步 flush 草稿），再执行退出链
  setTimeout(() => {
    // v76.28：app.exit(0) **不会**触发 before-quit —— 一键重启这条路径必须显式补一次退出快照，
    // 否则「重启生效」这个高频操作会让本地快照长期停留在旧状态。
    doQuitSnapshot('relaunchSafely')
    const r = performSafeRelaunch(app, {
      beforeExit: () => console.log('[学习复盘工具] 重启前钩子：草稿暂存确认完成')
    })
    if (!r.ok) console.error('[学习复盘工具] 一键重启失败：', r.error, r.steps.join(' → '))
  }, 120)
  return { accepted: true, steps: ['draft-flush', 'snapshot', 'app.relaunch()', 'app.exit(0)'] }
})

// ---- v1.0：移动同步与局域网服务已下线，以下 IPC 仅保留静默降级返回，绝不启动局域网服务 ----
handle('mobile:getStatus', () => ({ ok: false, disabled: true, running: false, port: 0, lanIPs: [], hasPin: false, tokenEpoch: 0 }))
handle('mobile:getPin', () => ({ ok: false, disabled: true, pin: '', visible: false, hasPin: false }))
handle('mobile:setPin', () => ({ ok: false, disabled: true }))
handle('mobile:refreshToken', () => ({ ok: false, disabled: true }))
handle('mobile:qrcode', async () => ({ ok: false, disabled: true }))

// v76.16：外部隧道相关 IPC 已物理移除（手机端只走局域网直连）。
//   手机端只走局域网直连，因此不再需要任何"建立外部通道"的通道。

/** v1.0（P0-2）：全站高频写操作每日 Markdown 备份统一后台异步落盘，不阻塞 IPC 首帧返回（异常打日志不吞错） */
function scheduleExportDayMarkdown(date) {
  const targetDate = String(date || '').trim()
  if (!targetDate) return
  setImmediate(() => {
    try {
      exportDayMarkdown(markdownDir, targetDate, getDayRecords(targetDate))
    } catch (err) {
      console.error('[学习复盘工具] 后台导出每日 Markdown 失败：', targetDate, err)
    }
  })
}

// ---- 保存记录：写数据库 + 后台异步导出当天 Markdown 备份 ----
handle('record:save', (payload) => {
  const recordId = saveRecord({
    date: payload.date,
    content: payload.content,
    summary: payload.summary,
    points: payload.points,
    rawResponse: payload.rawResponse,
    // 记录"当时用的是哪家 AI"，仅作追溯；历史数据不随切换服务商而变
    aiProvider: payload.aiProvider || '',
    // 周期总结（Claude 手动通道）：day/week/month/year + 时间范围描述
    periodType: payload.periodType || 'day',
    periodRange: payload.periodRange || '',
    // 仅保存时手动选择的分类/标签（导图显示"日期 → 手动分类 → 原文"）
    manualCategory: payload.manualCategory || '',
    manualTag: payload.manualTag || '',
    // 图片附件（库里只存文件名，文件在 data/images/）
    images: sanitizeAttachmentNames(payload.images, safeImageName, 10),
    // 文件附件（文档/代码/PDF/DOCX：存文件名 + 原始名 + 解析文本，文件在 data/files/）
    files: (Array.isArray(payload.files) ? payload.files : [])
      .map((f) => {
        const clean = safeFileName(f && f.filename)
        return clean ? { ...f, filename: clean } : null
      })
      .filter(Boolean)
      .slice(0, 10)
  })
  scheduleExportDayMarkdown(payload.date)
  const meta = getRecordMetaById(recordId)
  return {
    recordId,
    manualCategory: (meta && meta.manualCategory) || '',
    manualTag: (meta && meta.manualTag) || ''
  }
})

// ============================================================================
// v58：快捷打卡悬浮窗 IPC
// ============================================================================

// 悬浮窗提交：秒存今日复盘（原始文本，无 AI 总结/要点，事后可在主界面补生成）
// v69：入参扩展为 (text, images, files) —— 悬浮窗现在支持粘贴截图 / 拖入图片 / 拖入 PDF。
//   · images：已落盘到 data/images/ 的文件名数组（渲染层经 image:save 存好）
//   · files ：[{ filename, originalName, ext, text }]，文件已在 data/files/
//   · 文字与附件都为空的纯 Enter 才视为 empty（只拖了附件不写字同样应该能存）
handle('quick:save', async (text, images, files) => {
  const content = String(text ?? '').trim()
  const imageList = (Array.isArray(images) ? images : [])
    .map((n) => safeImageName(n))
    .filter(Boolean)
    .slice(0, 10)
  const rawFiles = (Array.isArray(files) ? files : []).slice(0, 10)
  if (!content && imageList.length === 0 && rawFiles.length === 0) {
    return { saved: false, reason: 'empty' }
  }
  // 重建文件附件载荷（{filename, originalName, textContent}，与 record:save 同规格）。
  // 为什么要「重建」而不是直接透传：渲染层的附件草稿为了不撑爆 localStorage 只存
  //   展示所需的元信息（文件名/原始名/扩展名），不含解析出的正文。这里按需补：
  //   渲染层同会话内存里还留着 text 就直接用（快路径），否则读盘重新解析（慢路径，
  //   覆盖「收起悬浮窗后再呼出 / 重启应用」的还原场景）。
  const filePayload = []
  for (const f of rawFiles) {
    const name = safeFileName(f && f.filename)
    if (!name) continue
    const ext = (name.split('.').pop() || '').toLowerCase()
    let body = String((f && f.text) || '')
    if (!body) {
      try {
        const buf = fs.readFileSync(path.join(filesDir, name))
        const parsed = await parseFileToText(buf, ext)
        body = (parsed && parsed.text) || ''
      } catch (err) {
        // 解析失败不阻断入库：附件本身仍会落库（文件名/原始名），只是少了可注入 AI 的正文
        console.warn('[学习复盘工具] 快捷打卡附件正文重建失败（附件仍会入库）：', name, err && err.message)
      }
    }
    filePayload.push({
      filename: name,
      originalName: String((f && f.originalName) || name),
      textContent: body
    })
  }
  const date = todayString()
  const recordId = saveRecord({
    date,
    content: content.slice(0, 20000),
    summary: '',
    points: [],
    rawResponse: '',
    aiProvider: '',
    periodType: 'day',
    periodRange: '',
    images: imageList,
    files: filePayload
  })
  // 附件已被记录引用，草稿引用同时失效 —— 避免它们被当成「草稿保留文件」长期豁免 GC
  clearQuickDraftRefs()
  // 与主界面「保存」同规格：后台异步重导当天 Markdown 备份 + 排队知识库同步（内部按开关去抖 3s）
  scheduleExportDayMarkdown(date)
  scheduleVaultSync(3000)
  const meta = getRecordMetaById(recordId)
  // 主界面若正在看今天，通知它刷新列表与分类筛选（不在今日页也同步分类词表）
  notifyQuickRecordSaved({
    date,
    recordId,
    manualCategory: (meta && meta.manualCategory) || '',
    manualTag: (meta && meta.manualTag) || ''
  })
  console.log(
    `[学习复盘工具] 快捷打卡已保存：${date} #${recordId}` +
      (imageList.length || filePayload.length ? `（附件 ${imageList.length} 图 / ${filePayload.length} 文件）` : '')
  )
  return {
    saved: true,
    date,
    recordId,
    manualCategory: (meta && meta.manualCategory) || '',
    manualTag: (meta && meta.manualTag) || ''
  }
})

// 悬浮窗隐退（Enter 保存成功 / Esc / 再按一次全局快捷键 时由页面或主进程调用；失焦不再隐退）
handle('quick:hide', () => {
  hideQuickRecord()
  return { hidden: true }
})

/**
 * v76.29：速查小抄结果项**右键** → 跳到主窗口的「今日复盘」并定位到该条记录所属日期。
 *
 * 三步 strictly 按需求顺序：① 先收起悬浮窗 ② 唤出并激活主窗口 ③ 让主界面路由到该日期。
 * ⚠️ 日期必须由主进程校验：渲染层传来的字符串会一路走到 `currentDate`，
 *    非法值会让 loadDay() 查出一个空日、用户看到"记录不见了"的假象。
 * @param {string} date YYYY-MM-DD
 */
handle('sync:rendererReady', () => {
  mainWindowRendererReady = true
  if (!mainWindow || mainWindow.isDestroyed()) return { flushed: 0 }
  const queued = pendingMainEvents.splice(0)
  for (const ev of queued) {
    try {
      mainWindow.webContents.send(ev.channel, ...ev.args)
    } catch { /* 忽略已关闭窗口 */ }
  }
  return { flushed: queued.length }
})

function sendToMainWindow(channel, ...args) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const wc = mainWindow.webContents
  if (!mainWindowRendererReady || wc.isLoadingMainFrame()) {
    if (pendingMainEvents.length < 32) pendingMainEvents.push({ channel, args })
    return
  }
  wc.send(channel, ...args)
}

handle('quick:gotoDate', (date, recordId) => {
  const d = String(date || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(mt('error.invalidDateFormat', { date }))
  hideQuickRecord()
  showMainWindow({ skipReset: true })
  // v76.39：把记录 id 一并广播给渲染层，跳过去后定位高亮该条
  sendToMainWindow('quick:gotoDate', d, recordId == null ? null : recordId)
  return { goto: d }
})

// ============================================================================
// v69：悬浮窗草稿附件引用（防止「未提交的附件」被启动 GC 误删）
// ----------------------------------------------------------------------------
// 问题：附件在拖入/粘贴的那一刻就已落盘（image:save / file:ingest），但此刻还没有任何
//   记录引用它。app 启动时的 gcOrphanImages / gcOrphanFiles 会把「无引用文件」清掉 ——
//   于是「关掉应用 → 重开 → 悬浮窗草稿里的附件还原出来却是坏图」。
// 做法：渲染层在每次附件队列变化时，把当前待提交的文件名列表同步过来，存进 settings。
//   GC 时把这两份名单并进「已引用集合」，草稿期内一律豁免；成功入库或用户手动移除后
//   名单清空，这些文件重新回到正常的 GC 管辖。绕开了 localStorage 存不下二进制的问题。
// ============================================================================
const DRAFT_IMG_KEY = 'quick_draft_images'
const DRAFT_FILE_KEY = 'quick_draft_files'

/** 读一份草稿引用名单（解析失败一律当空数组，绝不阻断 GC） */
function readQuickDraftRefs(key) {
  try {
    const raw = getSetting(key)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : []
  } catch {
    return []
  }
}

/** 待提交附件名单落库（渲染层每次增删附件都会调用） */
handle('quick:setDraftRefs', (images, files) => {
  const imgs = (Array.isArray(images) ? images : []).filter((x) => typeof x === 'string' && x).slice(0, 40)
  const fls = (Array.isArray(files) ? files : []).filter((x) => typeof x === 'string' && x).slice(0, 40)
  setSetting(DRAFT_IMG_KEY, JSON.stringify(imgs))
  setSetting(DRAFT_FILE_KEY, JSON.stringify(fls))
  return { images: imgs.length, files: fls.length }
})

/** 清空草稿引用名单（附件成功入库后调用） */
function clearQuickDraftRefs() {
  try {
    setSetting(DRAFT_IMG_KEY, '[]')
    setSetting(DRAFT_FILE_KEY, '[]')
  } catch {
    /* 清理失败无副作用：最多让草稿附件多豁免一轮 GC */
  }
}

// v69：用系统默认程序打开一个文件附件（主界面点 PDF 胶囊 → 唤起 Adobe/Edge/WPS 等）
// 只接受 data/files/ 下符合安全命名规则的文件名，防目录穿越。
handle('file:open', async (filename) => {
  const clean = safeFileName(filename)
  if (!clean) throw new Error(mt('error.invalidFileName'))
  const file = path.join(filesDir, clean)
  if (!fs.existsSync(file)) throw new Error(mt('error.fileNotFound'))
  const { shell } = await import('electron')
  const err = await shell.openPath(file)
  // openPath 不抛错，失败时以字符串返回原因（如「没有关联的应用程序」）
  if (err) throw new Error(err)
  return { opened: true }
})

// ============================================================================
// v60：悬浮窗「速查小抄」模式（输入 ?关键词 时）
// ============================================================================

/**
 * 速查检索：关键词已在渲染层剥掉前导的 ? / ？。
 * 返回 { keyword, items:[{kind,text,category,tag,date,score}] }，最多 5 条，
 * 踩坑结论（pitfall）优先，其次知识点（point），不足时用记录原文兜底。
 */
handle('quick:search', (keyword, limit) => quickSearchCheatSheet(keyword, limit))
handle('quick:directSearch', (filterKw, limit) => quickSearchDirectCategory(filterKw, limit))
handle('quick:listActiveGroups', () => quickListActiveGroups())

/**
 * 复制小抄到系统剪贴板。
 * 走主进程 clipboard 而不是渲染层 navigator.clipboard：悬浮窗随时可能失焦，
 * 渲染层 API 会因 "Document is not focused" 失败，主进程写入永远可靠。
 */
handle('quick:copy', (text) => {
  const content = String(text == null ? '' : text)
  if (!content.trim()) return { copied: false, reason: 'empty' }
  clipboard.writeText(content)
  return { copied: true, length: content.length }
})

// 悬浮窗尺寸自适应：内容变多时撑高；v76.49 起支持 {width, height} ——
// 快捷窗右侧预览分栏展开时窗口同步加宽（payload 兼容纯数字高度的旧调用）。
handle('quick:resize', (payload) => {
  const o = (typeof payload === 'object' && payload) ? payload : { height: payload }
  const h = Math.round(Number(o.height) || 0)
  if (!h || !quickWin || quickWin.isDestroyed()) return { height: 0 }
  const next = Math.max(QUICK_MIN_HEIGHT, Math.min(QUICK_MAX_HEIGHT, h))
  const w = Math.round(Number(o.width) || QUICK_BASE_WIDTH)
  const nextW = Math.max(QUICK_BASE_WIDTH, Math.min(QUICK_BASE_WIDTH + 460, w))
  try {
    const b = quickWin.getBounds()
    // v76.85：**左缘锚定** —— 宽度在 640 ↔ 987 之间切换时，主搜索框的屏幕 X 坐标不动，
    //   视觉上是"原地向右展开 / 向右收起"。旧版虽然也写 b.x，但一旦加宽就越过屏幕右缘
    //   （640→987 多出 347px，靠右摆放时整块面板会被推出屏幕），所以这里补一层越界左移。
    let x = b.x
    let y = b.y
    if (b.height !== next || b.width !== nextW) {
      try {
        const display = screen.getDisplayMatching({ x, y, width: nextW, height: next })
        const wa = display.workArea
        const maxRight = wa.x + wa.width
        const maxBottom = wa.y + wa.height
        if (x + nextW > maxRight) x = Math.max(wa.x, maxRight - nextW)
        if (x < wa.x) x = wa.x
        if (y + next > maxBottom) y = Math.max(wa.y, maxBottom - next)
        if (y < wa.y) y = wa.y
      } catch {
        /* 显示器热插拔 / 无匹配屏幕时保持原坐标，宁可越界也别把窗口甩走 */
      }
      quickWin.setBounds({ x, y, width: nextW, height: next })
    }
    return { height: next, width: nextW, x, y }
  } catch {
    return { height: 0 }
  }
})

// ---- v76.86 Quick Look 灯箱 ----
// 打卡窗徽标点击 → 隐打卡窗 + 开灯箱；灯箱关闭 → 隐灯箱 + 唤回打卡窗。
handle('quick:openImages', (images, index) => openQuickLookWindow(images, index))
handle('lightbox:payload', () => lightboxPayload)
handle('lightbox:close', (char) => closeQuickLookWindow(char))

// 手动呼出（设置页「立即体验」共用）—— 语义是「给我看一眼」，永远显示
handle('quick:open', () => {
  showQuickRecord()
  return { shown: true }
})

// v69：呼出/收起双向切换。全局快捷键、托盘「快捷打卡」都走这里，
// 同时也是「按一次键就收起」这条链路的可控入口（便于自动化验证）。
handle('quick:toggle', () => {
  toggleQuickRecord()
  const visible = !!(quickWin && !quickWin.isDestroyed() && quickWin.isVisible())
  return { visible }
})

// 读取打卡键当前配置与注册状态（设置页回显 + 占用提示）
handle('quick:getShortcut', () => ({
  accelerator: getQuickShortcut(),
  default: QUICK_DEFAULT_SHORTCUT,
  enabled: quickShortcutEnabled(),
  registered: quickShortcutInfo.registered,
  error: quickShortcutInfo.error
}))

/**
 * 保存打卡快捷键：持久化 + 立即注销旧键、注册新键，返回注册结果。
 * 铁律：无论组合键多么"高危"，都只做提醒、绝不拦截保存。
 */
handle('quick:setShortcut', (accelerator, enabled) => {
  const acc = String(accelerator || '').trim() || QUICK_DEFAULT_SHORTCUT
  setSetting('quick_shortcut', acc)
  setSetting('quick_shortcut_enabled', enabled ? '1' : '0')
  lastExplicitQuickSetAt = Date.now()
  return registerQuickShortcut(acc)
})

// ---- 读取某天的记录（含要点树）----
handle('day:get', (date) => getDayRecords(String(date || '')))
// v1.0：按记录 id 读取所属日期与完整记录对象（昨日回顾/历史导图跨日跳转兜底）
handle('record:getById', (recordId) => {
  const id = Number(recordId)
  if (!Number.isFinite(id)) return null
  const meta = getRecordMetaById(id)
  if (!meta || !meta.recordDate) return null
  const recs = getDayRecords(meta.recordDate) || []
  return recs.find((r) => Number(r.id) === id) || null
})
// v1.0：某个日期之前最近一个有记录的日子（不含当天）
handle('day:latestBefore', (date) => getLatestRecordDateBefore(String(date || '')))
// ---- 读取日期区间的记录（历史回顾：按周/月/年查看）----
handle('range:get', (startDate, endDate) => getRangeRecords(String(startDate || ''), String(endDate || '')))

// ---- 手动修改要点（分类/标签/文字），改完后台异步重新导出当天 Markdown ----
handle('point:update', (pointId, changes) => {
  const recordDate = updatePoint(pointId, changes)
  if (recordDate) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- 删除单个知识点节点（子要点与关联连线随外键级联删除）----
handle('point:delete', (pointId) => {
  const recordDate = deletePoint(pointId)
  if (recordDate) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- 删除某一天的全部记录（Markdown 备份移入 deleted 子文件夹，不直接删文件）----
handle('day:delete', (date) => {
  const target = String(date || '')
  // v76.42：改为软删除（进回收站，可在设置页还原），因此**不搬图片/附件**
  const { removed } = softDeleteRecordsByDate(target)
  let movedTo = null
  if (removed > 0) {
    // 当天已无可见记录 → 旧日镜像移入 deleted/（还原后会重新生成）
    movedTo = reexportOrMoveDay(target)
  }
  return { removed, movedTo }
})

// ---- 编辑单条记录：修改原始复盘文本，保留 AI 总结与要点；改完后台异步重新导出当天 Markdown ----
handle('record:updateContent', (recordId, content) => {
  const recordDate = updateRecordContent(recordId, content)
  if (recordDate) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- 修改单条记录的分类（左右联动：改完后台异步重新导出当天 Markdown）----
handle('record:updateCategory', (recordId, category) => {
  const recordDate = updateRecordCategory(Number(recordId), String(category || ''))
  if (recordDate) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- v73：一键把某一天的全部「当日复盘」记录统一设成同一分类 / 标签 ----
// 收尾动作必须与上面的单条路径一致：改完重导当天 Markdown。
// 漏了这一步，知识库里的每日复盘笔记会仍是旧分类，与库静默不一致（v62 的"零物理删除"策略下，
// 这种不一致不会被同步自动纠正）。
handle('record:bulkSetCategoryTag', (date, category, tag) => {
  const { updated, recordDate, skipped } = bulkSetDayCategoryTag(
    String(date || ''),
    String(category || ''),
    String(tag ?? '')
  )
  if (recordDate && updated > 0) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { updated, recordDate, skipped }
})

// ---- 编辑单条记录：删除其中某张图片后，整组替换图片附件引用 ----
handle('record:updateImages', (recordId, images) => {
  const safeImages = sanitizeAttachmentNames(images, safeImageName, 10)
  const recordDate = updateRecordImages(recordId, safeImages)
  return { recordDate }
})

// ---- 一站式编辑单条记录：正文 + 分类 + 标签 + 图片列表（统一编辑弹窗专用）----
handle('record:updateFull', (recordId, payload) => {
  const id = Number(recordId)
  const p = payload || {}
  const newImages = sanitizeAttachmentNames(p.images, safeImageName, 10)
  const before = getImageFilenamesByRecord(id)
  const recordDate = updateRecordFull(id, {
    content: String(p.content ?? ''),
    category: String(p.category ?? ''),
    tag: String(p.tag ?? ''),
    images: newImages,
  })
  if (recordDate) {
    // v1.0：编辑态移除的差集图片统一记入 deleted_images（保留物理文件供回收站「已删图片」预览与 30 天还原）
    const keep = new Set(newImages)
    const removedImages = before.filter((f) => !keep.has(f))
    if (removedImages.length > 0) recordRemovedImagesToTrash(id, recordDate, removedImages)
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- 编辑记录弹窗：只改正文 + 图片（分类/标签保持原样，由卡片上的分类徽章单独维护）----
// v76.62 行为反转（用户拍板）：**默认保留现有 AI 成果**。
//   旧行为（v76.46）：手动改正文 = 这条记录还原为纯人工记录，顺带清掉 AI 总结/原始响应/
//   来源标识/全部要点。实测代价太大 —— 用户多数只是修缮措辞，一保存就把 AI 提炼全清了，
//   且不可撤销（P2 级数据风险）。现在改为：
//     · 默认 clearAI=false → 只更新正文/图片，AI 总结、要点、来源标识**原样保留**；
//     · 渲染层显式传 clearAI=true（用户在弹窗里勾选「重新生成 AI 提炼」）→ 才清 AI 沉淀。
//   同时把「清 AI + 改正文」并进同一个事务（db.updateRecordBodyAtomic），杜绝
//   「正文没改成、AI 反被清空」的半完成态。
handle('record:updateBody', (recordId, payload) => {
  const id = Number(recordId)
  const p = payload || {}
  const newImages = sanitizeAttachmentNames(p.images, safeImageName, 10)
  const before = getImageFilenamesByRecord(id)
  const res = updateRecordBodyAtomic(id, { content: p.content, images: newImages, clearAI: p.clearAI === true })
  const recordDate = res ? res.date : null
  if (recordDate) {
    // v1.0：编辑态移除的差集图片统一记入 deleted_images（保留物理文件供回收站「已删图片」预览与 30 天还原）
    const keep = new Set(newImages)
    const removedImages = before.filter((f) => !keep.has(f))
    if (removedImages.length > 0) recordRemovedImagesToTrash(id, recordDate, removedImages)
    scheduleExportDayMarkdown(recordDate)
  }
  // 回传渲染层：clearAI=true 且确有内容被清时，界面才会提示「已清除 AI 提炼」；
  //   默认路径 cleared=null，界面提示为「记录已更新（AI 提炼已保留）」。
  return { recordDate, clearAI: !!(res && res.clearAI), cleared: (res && res.cleared) || null }
})

// ---- v76.42 回收站公共助手 ----
// 彻底删除（物理）与自动老化才会调用：把该记录引用的图片/附件移入对应的 deleted/ 子目录。
// 软删除**绝不**调用它 —— 还原要靠这些文件。
function moveRecordFilesToDeleted(imageFilenames, fileFilenames) {
  const jobs = [
    { dir: imagesDir, names: imageFilenames, label: '图片', validator: safeImageName },
    { dir: filesDir, names: fileFilenames, label: '附件', validator: safeFileName }
  ]
  for (const job of jobs) {
    for (const filename of job.names || []) {
      const r = resolveContainedPath(job.dir, filename, job.validator)
      if (!r || !fs.existsSync(r.targetAbs)) continue
      try {
        const dest = path.join(job.dir, 'deleted')
        fs.mkdirSync(dest, { recursive: true })
        fs.renameSync(r.targetAbs, path.join(dest, r.clean))
      } catch (err) {
        console.warn(`[学习复盘工具] ${job.label}移入 deleted 失败（保留原位）：${filename} — ${err.message}`)
      }
    }
  }
}

// 某天还有可见记录 → 重导出日镜像；一条都没有 → 把旧镜像移入 deleted/
function reexportOrMoveDay(date) {
  if (!date) return null
  const dayRecords = getDayRecords(date)
  if (dayRecords.length === 0) return moveDayMarkdownToDeleted(markdownDir, date)
  exportDayMarkdown(markdownDir, date, dayRecords)
  return null
}

// ---- 删除单条记录：外键级联删要点/连线；图片移入 images/deleted/；当天无记录时 Markdown 移入 deleted ----
// ---- 删除单条记录（v76.42）：改为**软删除**入回收站，不搬任何文件、不删任何派生数据 ----
// 5 秒内可一键撤销；设置页「回收站」可还原或彻底删除；超过 30 天由启动时的自动老化物理清理。
handle('record:delete', (recordId) => {
  const res = softDeleteRecord(recordId)
  if (!res) return { recordDate: null, id: null }
  // 日镜像按「剩余可见记录」重算：还有记录就重生成，一条不剩就把旧镜像移入 deleted/
  reexportOrMoveDay(res.recordDate)
  return { recordDate: res.recordDate, id: res.id }
})

// ---- 从回收站还原一条记录（撤销 Toast / 回收站「还原」按钮）----
handle('record:restore', (recordId) => {
  const res = restoreRecord(recordId)
  if (!res) return { recordDate: null, id: null }
  reexportOrMoveDay(res.recordDate)
  return { recordDate: res.recordDate, id: res.id }
})

// ---- v76.43 跨天迁移：单条精准 / 整天批量 ----
// 数据层只改 records.record_date（派生数据全挂 record_id，无日期副本）。
// 关键点：**迁出日与迁入日两边**的日镜像都要重算 ——
//   迁出日空了要把旧镜像移入 deleted/，迁入日要按新内容重导出（否则会出现两份镜像内容重叠）。
handle('record:moveDate', (recordId, newDate) => {
  const res = moveRecordToDate(recordId, newDate)
  if (res.moved > 0) {
    reexportOrMoveDay(res.from)
    scheduleExportDayMarkdown(res.to)
  }
  return res
})

handle('day:moveDate', (fromDate, toDate) => {
  const res = moveDayToDate(fromDate, toDate)
  if (res.moved > 0) {
    reexportOrMoveDay(res.from)
    scheduleExportDayMarkdown(res.to)
  }
  return res
})

// ---- 回收站：统一列表 / 记录与图片还原 / 彻底删除 / 批量操作 / 一键清空 ----
handle('trash:list', () => getTrashAll())

handle('trash:hardDelete', (recordId) => {
  const item = hardDeleteRecord(recordId) // 先取文件名再物理删
  if (!item) return { removed: 0, recordDate: null }
  moveRecordFilesToDeleted(item.images, item.files)
  reexportOrMoveDay(item.recordDate)
  return { removed: 1, recordDate: item.recordDate }
})

handle('trash:empty', async (scope = 'all') => {
  const safeScope = scope === 'record' || scope === 'image' ? scope : 'all'
  const res = emptyTrash(safeScope)
  for (const item of res.items) moveRecordFilesToDeleted(item.images, item.files)
  for (const fn of res.trashedImages || []) {
    try { await trashImageFileSafe(imagesDir, fn) } catch {}
  }
  for (const date of new Set(res.items.map((i) => i.recordDate))) reexportOrMoveDay(date)
  return { removed: res.removed, scope: safeScope }
})

handle('image:softDelete', (recordId, filename) => {
  const clean = safeImageName(filename)
  if (!clean) throw new Error(mt('error.invalidImageName'))
  const res = softDeleteRecordImage(Number(recordId), clean)
  if (res && res.recordDate) reexportOrMoveDay(res.recordDate)
  return res
})

handle('trash:restoreImage', (deletedImageId) => {
  const res = restoreDeletedImage(Number(deletedImageId), { autoRecreate: true })
  if (res && res.recordDate) {
    reexportOrMoveDay(res.recordDate)
  }
  return res
})

handle('trash:hardDeleteImage', async (deletedImageId) => {
  const res = hardDeleteImage(Number(deletedImageId))
  if (!res) return { removed: 0 }
  if (res.shouldTrashFile) {
    try { await trashImageFileSafe(imagesDir, res.filename) } catch {}
  }
  return { removed: 1, filename: res.filename, trashed: Boolean(res.shouldTrashFile) }
})

handle('trash:batchRestore', (items) => {
  const res = batchRestoreTrash(items)
  for (const d of res.recordDates || []) reexportOrMoveDay(d)
  return res
})

handle('trash:batchHardDelete', async (items) => {
  const res = batchHardDeleteTrash(items)
  for (const item of res.recordPayloadItems || []) moveRecordFilesToDeleted(item.images, item.files)
  for (const fn of res.imagesToTrash || []) {
    try { await trashImageFileSafe(imagesDir, fn) } catch {}
  }
  for (const d of res.recordDates || []) reexportOrMoveDay(d)
  return { removed: res.removed }
})

// ---- 图片附件：保存（粘贴/拖拽进来时先落盘）与删除（用户移除缩略图时）----
handle('image:save', (dataUrl) => {
  const raw = String(dataUrl || '').trim()
  let ext = ''
  let buf = null
  const rasterMatch = raw.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,(.+)$/i)
  if (rasterMatch) {
    const rawExt = rasterMatch[1].toLowerCase()
    ext = rawExt === 'jpeg' ? 'jpg' : rawExt
    buf = Buffer.from(rasterMatch[2], 'base64')
    if (!buf.length) throw new Error(mt('error.emptyImageContent'))
    if (buf.length > 15 * 1024 * 1024) throw new Error(mt('error.imageTooLarge'))
  } else {
    const svgB64Match = raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?;base64,(.+)$/i)
    const svgRawMatch = !svgB64Match ? raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?,(.+)$/i) : null
    if (!svgB64Match && !svgRawMatch) throw new Error(mt('error.unsupportedImageFormat'))
    let decoded = null
    if (svgB64Match) {
      decoded = Buffer.from(svgB64Match[1], 'base64')
    } else {
      let text = svgRawMatch[1]
      try { text = decodeURIComponent(text) } catch {}
      decoded = Buffer.from(text, 'utf8')
    }
    ext = 'svg'
    buf = sanitizeSvgBuffer(decoded)
  }
  fs.mkdirSync(imagesDir, { recursive: true })
  const filename = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`
  fs.writeFileSync(path.join(imagesDir, filename), buf)
  return { filename }
})

// v1.0：读取单张已落盘图片为 dataURL（供导图导出内联节点缩略图，避免 renderer fetch 触碰 connect-src CSP）
handle('image:readDataUrl', async (filename) => {
  const clean = safeImageName(filename)
  if (!clean) throw new Error(mt('error.invalidImageName'))
  const primaryFile = path.join(imagesDir, clean)
  const deletedFile = path.join(imagesDir, 'deleted', clean)
  const file = fs.existsSync(primaryFile) ? primaryFile : (fs.existsSync(deletedFile) ? deletedFile : '')
  if (!file) throw new Error(mt('error.unsupportedImageSource'))
  const buf = await fs.promises.readFile(file)
  const ext = path.extname(clean).slice(1).toLowerCase()
  const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png'
  return { dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
})

// v1.0：受限 SVG 矢量直链拉取（仅 https、Content-Type 含 svg、<=5MB、3s 超时、同口径净化）
handle('image:fetchSvgUrl', async (rawUrl) => {
  const urlStr = String(rawUrl || '').trim()
  let parsed = null
  try { parsed = new URL(urlStr) } catch { throw new Error(mt('error.unsupportedImageSource')) }
  if (parsed.protocol !== 'https:' || isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error(mt('error.unsupportedImageSource'))
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 3000)
  try {
    const res = await net.fetch(parsed.toString(), { signal: ac.signal, redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const ctype = String(res.headers.get('content-type') || '').toLowerCase()
    if (!ctype.includes('svg')) throw new Error(mt('error.unsupportedImageFormat'))
    const clen = Number(res.headers.get('content-length') || 0)
    const MAX_SVG_FETCH = 5 * 1024 * 1024
    if (clen > MAX_SVG_FETCH) throw new Error(mt('error.imageTooLarge'))
    const chunks = []
    let total = 0
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.length
        if (total > MAX_SVG_FETCH) {
          try { reader.cancel() } catch {}
          throw new Error(mt('error.imageTooLarge'))
        }
        chunks.push(chunk)
      }
    } else {
      const ab = await res.arrayBuffer()
      if (ab.byteLength > MAX_SVG_FETCH) throw new Error(mt('error.imageTooLarge'))
      chunks.push(Buffer.from(ab))
    }
    const cleanBuf = sanitizeSvgBuffer(Buffer.concat(chunks))
    return { dataUrl: 'data:image/svg+xml;base64,' + cleanBuf.toString('base64') }
  } finally {
    clearTimeout(timer)
  }
})

handle('image:delete', async (filename) => {
  const clean = safeImageName(filename)
  if (!clean) throw new Error(mt('error.invalidImageName'))
  return await trashImageFileSafe(imagesDir, clean)
})

// ---- 文件附件（非图片：文档/代码/PDF/DOCX）----
// 校验落盘文件名安全（只允许 f_xxx.扩展名，防目录穿越）
function safeFileName(name) {
  const clean = path.basename(String(name || ''))
  return /^[a-z0-9_]+\.([a-z0-9]{1,8})$/i.test(clean) ? clean : null
}

/**
 * 文件摄入：把渲染进程传来的 base64 文件字节落盘到 data/files/，并按扩展名解析出纯文本。
 * 解析在主进程做（Node 环境 + pdf-parse/mammoth），避免大文件阻塞渲染进程；异常已 try-catch 兜底。
 */
handle('file:ingest', async (payload) => {
  const name = String(payload?.name || '').trim()
  const ext = String(payload?.ext || '').toLowerCase().replace(/^\./, '')
  const base64 = String(payload?.base64 || '')
  if (!name) throw new Error(mt('error.missingFileName'))
  if (!ALLOWED_FILE_EXTS.includes(ext)) throw new Error(mt('error.unsupportedFileExt', { ext }))
  const buf = Buffer.from(base64, 'base64')
  if (buf.length === 0) throw new Error(mt('error.emptyFileContent'))
  if (buf.length > 15 * 1024 * 1024) throw new Error(mt('error.fileTooLarge'))
  // 解析纯文本（PDF/DOCX 走对应解析库；其余按 UTF-8 文本读取）
  const { text, truncated } = await parseFileToText(buf, ext)
  // 落盘（保留原扩展名，供后续打开/追溯）
  const filename = `f_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`
  fs.writeFileSync(path.join(filesDir, filename), buf)
  return { filename, originalName: name, ext, text, truncated }
})

// 删除未提交的文件附件（用户从待提交列表里移除时）
handle('file:delete', (filename) => {
  const clean = safeFileName(filename)
  if (!clean) throw new Error(mt('error.invalidFileName'))
  const file = path.join(filesDir, clean)
  if (fs.existsSync(file)) fs.rmSync(file, { force: true })
  return { deleted: true }
})

/** 删除 data/images 下未被任何记录引用的孤儿图片（排除 deleted/ 子目录），防长期堆积 */
function gcOrphanImages(dir) {
  try {
    if (!fs.existsSync(dir)) return
    // v69：并上「悬浮窗草稿里尚未提交的附件」——它们此刻确实没有记录引用，
    //      但用户收起悬浮窗后还要还原回来，不能在这里被清掉。
    const referenced = new Set([...getAllReferencedImages(), ...readQuickDraftRefs(DRAFT_IMG_KEY)])
    const imgExt = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'])
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      // 跳过子目录（如 deleted/，保留防误删）与非图片文件
      if (fs.statSync(full).isDirectory()) continue
      if (!imgExt.has(path.extname(name).toLowerCase())) continue
      if (!referenced.has(name)) {
        try { fs.rmSync(full, { force: true }) } catch {}
      }
    }
  } catch (err) {
    console.error('孤儿图片清理失败（不影响其他功能）：', err)
  }
}

/** 删除 data/files 下未被任何记录引用的孤儿文件附件（排除子目录），防未提交/已删记录残留 */
function gcOrphanFiles(dir) {
  try {
    if (!fs.existsSync(dir)) return
    // v69：同 gcOrphanImages，草稿引用同样豁免
    const referenced = new Set([...getAllReferencedFiles(), ...readQuickDraftRefs(DRAFT_FILE_KEY)])
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      // 跳过子目录（如 deleted/，保留防误删）
      if (fs.statSync(full).isDirectory()) continue
      if (!referenced.has(name)) {
        try { fs.rmSync(full, { force: true }) } catch {}
      }
    }
  } catch (err) {
    console.error('孤儿文件清理失败（不影响其他功能）：', err)
  }
}

// ---- 配置读写（拦截敏感键，防止渲染层借通用接口绕过读取或覆写）----
handle('settings:get', (key) => {
  const k = String(key || '').trim()
  if (isSensitiveDesktopSettingKey(k)) return null
  return getSetting(k)
})
handle('settings:set', (key, value) => {
  const k = String(key || '').trim()
  if (isSensitiveDesktopSettingKey(k)) throw new Error('禁止通过通用设置接口写入敏感键')
  return setSetting(k, value)
})

// ---- 应用图标切换（设置页「应用图标」）：立即生效 + 持久化到 settings.app_icon ----
handle('appicon:set', (key) => applyAppIcon(String(key || ''), { persist: true }))
// 预览图列表：96×96 preview.png 转 data URL（渲染进程无法直接读本地资源文件）
// v76.29：最近一次图标应用的事实（供设置页排障 / 核验脚本断言「setIcon 确实被调用过」）
handle('appicon:lastApplied', () => lastIconApply)
handle('appicon:list', () => APP_ICON_KEYS.map((key) => {
  const buf = readAppIconPng(key, 'preview.png') || readAppIconPng(key, 'icon.png')
  return { key, dataUrl: buf ? `data:image/png;base64,${buf.toString('base64')}` : '' }
}))

/**
 * v76.7：图标自检 —— 把"图标到底从哪个文件解析出来的、那个文件是否合法"变成可断言的事实。
 *
 * 起因：任务栏图标一旦退化成 Electron 默认的灰色原子，从界面侧完全看不出原因 ——
 * 是 exe 资源没打进去？是 resources 没解包？还是路径解析失败？三种病因表现一模一样。
 * 这里一次性把三条线索都给出来：
 *   ① 每个候选路径是否存在 / 大小 / 签名是否合法（定位"解析不出来"的病因）；
 *   ② 最终选中的路径 + 字节数 + ico 内含的尺寸（16×16 缺了任务栏就会糊）；
 *   ③ exe 资源与 AppUserModelID 的口径说明（任务栏按钮的那份是 exe 资源固化的）。
 */
handle('appicon:diagnose', () => {
  const ext = process.platform === 'win32' ? 'ico' : 'png'
  const found = readIconBytes(ext)
  const candidates = iconCandidates(ext).map((p) => {
    let exists = false
    let size = 0
    let valid = false
    try {
      exists = fs.existsSync(p)
      if (exists) size = fs.statSync(p).size
      if (size > 0) valid = isIconBytes(fs.readFileSync(p), ext)
    } catch {}
    return { path: p, exists, size, valid }
  })
  // v76.19：任务栏图标的完整证据链 —— PE 内嵌图标 → 运行时候选 → AUMID 登记 → IconUri 落盘。
  //   这样"任务栏为什么显示原子"不再靠猜：四条线索一次给全，逐条可断言。
  const key = activeIconKey()
  const winIconFile = process.platform === 'win32' ? materializeIcon('ico', key) : materializeIcon('png', key)
  const aumidKey = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`
  const iconUri = process.platform === 'win32' ? regReadValue(aumidKey, 'IconUri') : ''
  const legacyRun = process.platform === 'win32' ? LEGACY_AUMIDS.filter((n) => regReadValue(RUN_KEY, n) !== '') : []
  const iconOpt = windowIconOption()
  return {
    packaged: app.isPackaged,
    ext,
    chosen: found ? found.path : '',
    bytes: found ? found.buf.length : 0,
    icoSizes: ext === 'ico' && found ? icoSizes(found.buf) : [],
    candidates,
    materialized: materializeIcon(ext) || '',
    appUserModelId: process.platform === 'win32' ? APP_USER_MODEL_ID : '',
    // ---- v76.19：任务栏图标专项 ----
    activeIconKey: key,
    windowIconPath: winIconFile || '',
    windowIconExists: !!winIconFile && fs.existsSync(winIconFile),
    windowIconOptionType: iconOpt === undefined ? 'none' : typeof iconOpt === 'string' ? 'path' : 'nativeImage',
    windowIconSizes: winIconFile && fs.existsSync(winIconFile) ? icoSizes(fs.readFileSync(winIconFile)) : [],
    aumidRegistered: process.platform === 'win32' ? regKeyExists(aumidKey) : false,
    aumidIconUri: iconUri,
    legacyRunEntries: legacyRun,
    // 任务栏按钮图标由 Windows 按 AUMID 解析：登记了就走 IconUri，没登记才退回 exe 资源 + 图标缓存
    taskbarFromExeResource: process.platform === 'win32'
  }
})

// ---- 开机自启动：读取系统真实状态 / 设置（设置页开关切换时实时调用，不走「保存」）----
handle('autoLaunch:get', () => readAutoLaunch())
handle('autoLaunch:set', (enabled) => applyAutoLaunch(!!enabled))

// ---- 密码保护（可选功能，默认关闭）----
handle('auth:state', () => getPasswordState())
handle('auth:set', (plain) => setPassword(plain))
handle('auth:verify', (plain) => verifyPassword(plain))
handle('auth:disable', () => disablePassword()) // 界面必须先 auth:verify 成功才允许调用
handle('auth:reset', () => clearPassword())

// ============================================================================
// 每日提醒调度器
// ----------------------------------------------------------------------------
// 每天到设定时间（默认 23:00，可在设置里改）弹一条 Windows 系统通知：
//   - 位置：系统通知默认就在屏幕右下角（代码不做任何位置干预）
//   - 提示音：系统通知默认自带（代码不设置 silent，即不禁用）
//   - 点击通知：唤起/聚焦主窗口
// 判断逻辑：每 20 秒检查一次；当"当前时间 >= 提醒时间 且 今天还没提醒过"时触发。
// ============================================================================

// reminderTimer / freshnessAuditTimer / freshnessGuardTimer 已前置至 before-quit 之前（P0-1 防 TDZ）

/** 读取提醒配置（缺省：启用，23:00） */
function getReminderConfig() {
  return {
    enabled: getSetting('reminder_enabled') !== '0', // 只有显式存了 '0' 才算关闭
    time: getSetting('reminder_time') || '23:00'
  }
}

/** 启动定时检查（应用启动时调用一次） */
function startReminderScheduler() {
  // Windows 通知需要设置 AppUserModelId 才能可靠弹出
  if (process.platform === 'win32') {
    app.setAppUserModelId(APP_USER_MODEL_ID)
  }
  if (reminderTimer) clearInterval(reminderTimer)
  reminderTimer = setInterval(() => {
    // v63：统一 try/catch 兜底。这三个检查内部都直连同步 SQLite（getSetting/setSetting、
    //   getOnThisDayRecords）并会 new Notification()，任一环节抛错都会冒泡成主进程
    //   未捕获异常 —— Electron 的默认处理是弹一个「A JavaScript error occurred in the
    //   main process」模态框，在托盘后台状态下半夜弹框非常糟糕。
    //   scheduleVaultSync 早已用同样思路防住了自己的定时器回调（vaultSync.js），这里补齐。
    try {
      checkReminder()
      checkPeriodicReminder()
      checkOnThisDay()
      checkDailyBackup() // v63：跨天则补一份当天快照（托盘常驻不重启也能天天沉淀）
    } catch (err) {
      console.error('[学习提醒] 心跳检查失败（已忽略，不影响其它功能）：', err && err.message)
    }
  }, 20_000)
  checkReminder() // 启动时也查一次（应对"打开应用时已经过了提醒时间"的情况）
}

/**
 * v63：跨天自动备份（修复"长期不关机备份停滞"）。
 *
 * 背景：v62 的滚动备份只在 whenReady 里跑一次。托盘常驻是本应用的设计目标（v58），
 *   若用户一周不退出应用，data/backups/ 就会永远停在"上次启动那天"那一份，
 *   之后每天的新增内容都不在任何快照里。
 * 做法：挂到 20 秒心跳上，照抄 checkOnThisDay 的「当天标记」模式做跨天检测 ——
 *   当天未处理过就标记 + 触发一次备份；已处理过直接返回，心跳再频繁也只跑一次。
 * 幂等：runRollingBackup 内部保证"当天快照已存在则跳过"，绝不重复生成或覆盖已有快照。
 * 安全：全程静默，失败只打日志，绝不抛错（否则会连累心跳的 try/catch 之外）。
 */
// v76.8：备份失败后的重试节流（10 分钟），避免磁盘满等持续故障时每 20s 硬重试
let backupRetryNotBefore = 0
const BACKUP_RETRY_INTERVAL_MS = 10 * 60 * 1000

function checkDailyBackup() {
  const today = todayString()
  if (getSetting('backup_last_date') === today) return
  // v76.8：不再「先标记再备份」—— 标记成功才写；失败则节流重试，
  // 当天始终保留重试机会直到成功。
  if (Date.now() < backupRetryNotBefore) return
  runRollingBackup(backupsDir, today)
    .then((r) => {
      if (r.error) {
        backupRetryNotBefore = Date.now() + BACKUP_RETRY_INTERVAL_MS
        console.warn(`[学习复盘工具] 跨天自动备份失败：${r.error}（10 分钟后重试）`)
      } else {
        setSetting('backup_last_date', today)
        if (r.created) console.log(`[学习复盘工具] 跨天快照已生成：${r.file}（保留 ${r.kept} 份）`)
      }
    })
    .catch(() => { backupRetryNotBefore = Date.now() + BACKUP_RETRY_INTERVAL_MS })
}

/** 执行一次每日提醒检查 */
function checkReminder() {
  const { enabled, time } = getReminderConfig()
  if (!enabled) return

  const now = new Date()
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  if (hhmm < time) return // 还没到提醒时间

  const today = todayString()
  if (getSetting('reminder_last_date') === today) return // 今天已经提醒过

  setSetting('reminder_last_date', today) // 先标记再弹，避免重复弹

  // v76.43 极简重构：**刻意不传 title** ——
  //   Windows 通知弹窗的顶部那一行由 AUMID 的 DisplayName 渲染（见 registerAppUserModelId，
  //   已统一成 StudyReviewTool），再传 title 就会多出一整行冗余标题（旧版是「📘 学习复盘提醒」）。
  //   去掉后弹窗结构只剩两层：[StudyReviewTool ✕] + 正文一行。
  //   正文严格只保留这一句，不带任何附加句子或后缀（用户 2026-09-30 明确要求：
  //   "必须且仅保留单句"，时间在设置页看就够了）。
  const notification = new Notification({
    body: mt('notify.dailyBody'),
    // 不设置 silent → 使用系统通知默认提示音
    // 不指定位置 → Windows 通知默认显示在屏幕右下角
  })
  notification.on('click', showMainWindow)
  notification.show()
}

/**
 * 周期总结自动提醒（设置里分别开关）：
 *   周总结 → 每周日；月总结 → 每月最后一天；年总结 → 12月31日。
 * 到设定时刻弹通知，点击通知跳转到对应周期的总结生成界面。
 */
function checkPeriodicReminder() {
  const now = new Date()
  const time = getSetting('period_remind_time') || '21:00'
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  if (hhmm < time) return

  const today = todayString()
  const isSunday = now.getDay() === 0
  const isLastDayOfMonth = now.getDate() === new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const isLastDayOfYear = now.getMonth() === 11 && now.getDate() === 31

  const items = [
    { key: 'weekly', type: 'week', cond: isSunday, body: mt('notify.periodWeekly') },
    { key: 'monthly', type: 'month', cond: isLastDayOfMonth, body: mt('notify.periodMonthly') },
    { key: 'yearly', type: 'year', cond: isLastDayOfYear, body: mt('notify.periodYearly') }
  ]
  for (const item of items) {
    if (getSetting(`period_remind_${item.key}`) !== '1') continue
    if (!item.cond) continue
    const lastKey = `period_remind_last_${item.key}`
    if (getSetting(lastKey) === today) continue
    setSetting(lastKey, today) // 先标记再弹，避免重复

    const n = new Notification({ title: mt('notify.periodTitle'), body: item.body })
    n.on('click', () => {
      showMainWindow()
      // 通知界面跳转到对应周期的总结生成界面
      sendToMainWindow('goto:period-summary', item.type)
    })
    n.show()
  }
}

/**
 * 「过往今日」每日回顾提醒（可选，设置里 onthisday_enabled 开关，默认开启）：
 * 每天查一次历史上「同月同日」的记录（往年，随机 3 条），若存在则弹一条系统通知，
 * 点击通知打开主窗口并推送这些记录给界面，弹出「过往今日」回顾弹窗。
 * 这是"软件从仓库变成陪伴"的核心钩子：主动把过去的自己送到用户面前，制造情感连接。
 */
function checkOnThisDay() {
  if (getSetting('onthisday_enabled') === '0') return
  const today = todayString()
  if (getSetting('onthisday_last_date') === today) return // 今天已经推过

  const records = getOnThisDayRecords(today)
  if (!records || records.length === 0) {
    setSetting('onthisday_last_date', today) // 今天没内容也标记，避免重复查询
    return
  }
  setSetting('onthisday_last_date', today) // 先标记再弹，避免重复弹

  const years = [...new Set(records.map((r) => r.record_date.slice(0, 4)))]
  const sep = mainI18n.getLocale() === 'zh-CN' ? '、' : ', '
  const notification = new Notification({
    title: mt('notify.onThisDayTitle'),
    body: mt('notify.onThisDayBody', { years: years.join(sep), count: records.length })
  })
  notification.on('click', () => {
    showMainWindow()
    sendToMainWindow('onthisday:show', records)
  })
  notification.show()
}

// 设置保存后：立即按新配置工作（提醒 + 全局快捷键），返回当前提醒配置
handle('reminder:refresh', async (opts) => {
  await applyGlobalShortcut(opts && typeof opts === 'object' ? opts : {})
  checkReminder()
  checkPeriodicReminder()
  return getReminderConfig()
})

// 主题切换时同步 Windows 原生标题栏颜色
/**
 * v76.97：用户主题偏好 → Electron themeSource。
 * ⛔ 必须是三态：'system' 是合法值，不能和 'light' 混为一谈
 *    （原来 theme === 'dark' ? 'dark' : 'light' 会把它直接吞成 light）。
 * 未知值保守回退 'light'，与渲染层 applyTheme 的归一规则保持一致。
 */
function themeToSource(pref) {
  if (pref === 'dark') return 'dark'
  if (pref === 'system') return 'system'
  return 'light'
}

handle('theme:apply', (theme) => {
  nativeTheme.themeSource = themeToSource(theme)
  return { applied: theme, source: nativeTheme.themeSource }
})

// ---- 周期总结专表：保存 / 查询 / 删除 / 导出 Markdown ----
handle('summary:savePeriod', (payload) => savePeriodSummary(payload || {}))
handle('summary:updatePeriodContent', (id, content) => {
  const updated = updatePeriodSummaryContent(id, content)
  try { scheduleVaultSync() } catch { /* 未配置知识库不影响返回 */ }
  return updated
})
handle('summary:listPeriod', (filters) => listPeriodSummaries(filters || {}))
// v76.7：删除一条周期总结（连同 records 里的周期镜像行）—— 详见 db.js deletePeriodSummary 注释
handle('summary:deletePeriod', (id) => deletePeriodSummary(id))
handle('summary:exportMarkdown', async (payload) => {
  const title = String(payload?.title || '周期总结').trim()
  const content = String(payload?.content || '').trim()
  if (!content) throw new Error(mt('error.emptySummaryExport'))
  const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 80) || 'summary'
  const { canceled, filePath } = await dialog.showSaveDialog(activeDialogWin(), {
    title: mt('dialog.exportPeriodTitle'),
    defaultPath: `${safeTitle}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  if (canceled || !filePath) return { canceled: true }
  fs.writeFileSync(filePath, content, 'utf8')
  return { saved: filePath }
})

// ---- AI 结果补写（"先存原文，AI 失败后重试"流程）----
handle('record:updateAI', (recordId, payload) => {
  const recordDate = updateRecordAI(recordId, payload)
  if (recordDate) {
    scheduleExportDayMarkdown(recordDate)
  }
  return { recordDate }
})

// ---- 全局搜索（原文/总结/要点/标签）----
handle('search:query', (keyword) => searchAll(keyword))

// ---- 标签管理：列表 / 合并 ----
handle('tags:list', () => listTags())
handle('tags:add', (name, category) => addTag(String(name || ''), String(category || '')))
handle('tags:names', () => listTagNames())
handle('tags:categories', () => listCategoryNames())

// ---- v76.95 离线随身复习包：导出（自动落一份到桌面）+ 进度导入 ----
/**
 * v76.95.3：导出随身包时把「当前局域网地址 + 端口 + 长效 token」一起写进去。
 * 端口可能是 13145 顺延后的实际值，所以优先取运行中的 serverInfo。
 */
function offlinePackNet() {
  let port = 13145
  let hosts = []
  try {
    const info = getWebServerInfo()
    if (info && info.port) port = info.port
    if (info && Array.isArray(info.lanIPs)) hosts = info.lanIPs
  } catch { /* 服务未启动时退回默认端口 */ }
  if (!hosts.length) {
    try { hosts = lanIPv4s() } catch { hosts = [] }
  }
  let token = ''
  try { token = ensureOfflinePackToken() } catch { token = '' }
  return { lanEndpoints: hosts.map((h) => ({ host: h, port })), lanToken: token }
}

// ---- v1.0：随身离线复习包已下线，安全静默降级返回 ----
handle('review:exportOfflinePack', async () => ({ ok: false, disabled: true }))

handle('review:importOfflineHistory', (payload) => {
  const raw = payload && (payload.logs || payload.code || payload.text)
  // v76.95.1：直接支持把「随身包 .html 本体」拖进来 —— 从内嵌的
  //   <script id="srt-embedded-logs"> 里抠日志，用户不用再导出 json / 复制进度码。
  const logs = extractOfflineLogs(raw)
  if (!logs.length) {
    throw new Error(mt('error.offlineHistoryNotFound'))
  }
  const r = importOfflineReviewHistory(logs)
  try { scheduleVaultSync() } catch {}
  return r
})

// ---- v76.94 分类 / 标签 **真级联改名**（设置页字典的重命名走这里，不再是纯前端 overlay）----
handle('meta:renameCategory', (payload) => {
  const oldName = String((payload && payload.oldName) || '').trim()
  const newName = String((payload && payload.newName) || '').trim()
  if (!oldName || !newName) throw new Error(mt('error.categoryEmpty'))
  if (newName.length > 20) throw new Error(mt('error.categoryTooLong'))
  const r = renameCategoryCascade(oldName, newName)
  if (!r.ok) throw new Error(r.error || mt('error.categoryRenameFailed'))
  for (const date of (r.dates || [])) {
    scheduleExportDayMarkdown(date)
  }
  try { scheduleVaultSync() } catch { /* 知识库同步排队失败不影响改名结果 */ }
  return r
})
handle('meta:renameTag', (payload) => {
  const category = String((payload && payload.category) || '').trim()
  const oldTag = String((payload && payload.oldTag) || '').trim()
  const newTag = String((payload && payload.newTag) || '').trim()
  if (!oldTag || !newTag) throw new Error(mt('error.tagEmpty'))
  if (newTag.length > 30) throw new Error(mt('error.tagTooLong'))
  const r = renameTagCascade(category, oldTag, newTag)
  if (!r.ok) throw new Error(r.error || mt('error.tagRenameFailed'))
  for (const date of (r.dates || [])) {
    scheduleExportDayMarkdown(date)
  }
  try { scheduleVaultSync() } catch { /* 同上 */ }
  return r
})
// v76.51 分类/标签频次（下拉自适应排序）+ 最近一次 AI 总结日期（想法框提示词 3 天有效期）
handle('meta:bumpUsage', (kind, name) => bumpMetaUsage(kind, name))
handle('meta:usage', (kind) => listMetaUsage(kind))
handle('records:lastAiSummaryDate', () => getLastAISummaryDate())
handle('tags:merge', (fromTags, toTag) => {
  const dates = mergeTags(fromTags, toTag)
  // 受影响的日子后台异步重新导出 Markdown，保证备份文件与合并后的标签一致
  for (const date of dates) {
    scheduleExportDayMarkdown(date)
  }
  return { affectedDates: dates.length }
})


handle('tags:delete', (name) => {
  const res = deleteTag(String(name || ''))
  // v76.43：删标签改写了 points.tag / records.manual_tag → 受影响日期的日镜像后台异步重导
  for (const date of (res && res.dates) || []) {
    scheduleExportDayMarkdown(date)
  }
  return res
})
// ---- 仪表盘统计（连续打卡/总天数/知识点/周复盘 + 热力图 + 分类分布）----
handle('stats:dashboard', (year) => getDashboardStats(Number(year) || undefined))

// ---- 数据库里"最早记录年份" + 系统当前年（年份下拉动态生成用）----
handle('stats:yearRange', () => getRecordYearRange())

// ---- 连击天数 + 最后记录日期（标题栏火焰连击 / 引导输入框断更判断）----
handle('stats:streak', () => getStreak())

// ---- 行动建议（历史回顾「行动建议」视图）：增量同步 ----
// 四个分支：FULL（首次/强制全量）/ REVISE（只发变化日期）/ delete_only（仅本地清理）/ noop（无操作）。
// 编排逻辑在 actionSync.js（不依赖 electron，便于独立验证）；本处理器只做 IPC 包装，
// 走原生 ipcMain.handle 以拿到 event，向界面推送自动重试进度（与 ai:generate 一致）。
ipcMain.handle('action:sync', async (event, payload) => {
  try {
    const data = await syncActionSuggestions({
      periodType: payload?.periodType,
      startDate: payload?.startDate,
      endDate: payload?.endDate,
      force: !!payload?.force,
      onRetry: (attempt) => {
        try { event.sender.send('ai:retry', { attempt }) } catch { /* 窗口已关闭 */ }
      }
    })
    return { ok: true, data }
  } catch (err) {
    console.error('[IPC:action:sync]', err)
    return { ok: false, error: err.message || String(err), code: err.code || null }
  }
})
handle('action:list', (periodType, startDate, endDate) =>
  getActionSuggestion(periodType, startDate, endDate))
// v57：勾选即存 —— 同时更新条目 done 与全局状态注册表（按规范化文本，跨周期/跨生成共享）
// 返回 {id, module, content, done, completed_at}，渲染层用它就地重渲染卡片（勾选沉底 / 取消回迁）
handle('action:toggle', (itemId, done) => toggleActionItem(itemId, done))

async function zipDirectoryToFile(srcDir, destZipPath) {
  const zip = new JSZip()
  const addDir = async (absDir, relPrefix) => {
    const entries = await fs.promises.readdir(absDir, { withFileTypes: true })
    for (const ent of entries) {
      const absPath = path.join(absDir, ent.name)
      const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        zip.folder(relPosix)
        await addDir(absPath, relPosix)
      } else if (ent.isFile()) {
        const data = await fs.promises.readFile(absPath)
        zip.file(relPosix, data)
      }
    }
  }
  await addDir(srcDir, '')
  const zipBuf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  })
  await fs.promises.writeFile(destZipPath, zipBuf)
}

async function unzipFileSafelyToDir(zipPath, destDir) {
  const raw = await fs.promises.readFile(zipPath)
  const zip = await JSZip.loadAsync(raw)
  const rootResolved = path.resolve(destDir)
  for (const [entryName, entry] of Object.entries(zip.files)) {
    const normalized = String(entryName || '').replace(/\\/g, '/')
    if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      throw new Error(`Unsafe zip entry path: ${entryName}`)
    }
    const segments = normalized.split('/').filter((s) => s.length > 0)
    if (segments.some((s) => s === '..')) {
      throw new Error(`Unsafe zip entry traversal: ${entryName}`)
    }
    if (segments.length === 0) continue
    const targetPath = path.resolve(rootResolved, ...segments)
    if (targetPath !== rootResolved && !targetPath.startsWith(rootResolved + path.sep)) {
      throw new Error(`Zip entry escapes target dir: ${entryName}`)
    }
    if (entry.dir) {
      await fs.promises.mkdir(targetPath, { recursive: true })
    } else {
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })
      const content = await entry.async('nodebuffer')
      await fs.promises.writeFile(targetPath, content)
    }
  }
}

function validateSqliteBackupFile(dbFilePath) {
  try {
    const st = fs.statSync(dbFilePath)
    if (!st.isFile() || st.size < 100) return false
    const header = Buffer.alloc(16)
    const fd = fs.openSync(dbFilePath, 'r')
    try {
      const bytesRead = fs.readSync(fd, header, 0, 16, 0)
      if (bytesRead < 16 || header.toString('ascii') !== 'SQLite format 3\0') return false
    } finally {
      fs.closeSync(fd)
    }
    const probe = new Database(dbFilePath, { readonly: true, fileMustExist: true })
    try {
      const res = probe.pragma('quick_check')
      if (Array.isArray(res)) {
        return res.length > 0 && res.every((row) => String(row && row.quick_check).toLowerCase() === 'ok')
      }
      return String(res || '').toLowerCase() === 'ok'
    } finally {
      probe.close()
    }
  } catch {
    return false
  }
}

const activeDialogWin = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined)

// ---- 数据备份：导出全部数据为 zip ----
handle('backup:export', async () => {
  const backupPrefix = mainI18n.getLocale() === 'zh-CN' ? '学习复盘备份' : 'StudyReviewBackup'
  const { canceled, filePath } = await dialog.showSaveDialog(activeDialogWin(), {
    title: mt('dialog.saveBackupTitle'),
    defaultPath: `${backupPrefix}_${todayString()}.zip`,
    filters: [{ name: 'Zip', extensions: ['zip'] }]
  })
  if (canceled || !filePath) return { canceled: true }

  // ① 在临时目录准备快照：数据库一致性备份 + Markdown + 图片 + 文件附件
  //   ⛔ v76.81：旧版只拷 markdown 目录，**图片与 PDF 附件根本没进包** ——
  //      换机恢复后正文在、图全丢。这里把 data/images、data/files 一并带上。
  const stage = path.join(os.tmpdir(), `study-review-backup-${Date.now()}`)
  fs.mkdirSync(stage, { recursive: true })
  try {
    const stagedDbPath = path.join(stage, 'study-review.db')
    await backupDatabase(stagedDbPath)
    // 导出包脱敏：仅在临时副本库中清除 aikey_*，严禁触碰运行期主库
    scrubExportedDbSecrets(stagedDbPath)
    if (fs.existsSync(markdownDir)) {
      fs.cpSync(markdownDir, path.join(stage, 'markdown'), { recursive: true })
    }
    for (const [srcDir, name] of [
      [path.join(dataDir, 'images'), 'images'],
      [path.join(dataDir, 'files'), 'files']
    ]) {
      if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(stage, name), { recursive: true })
    }
    // 元数据清单：版本 / 导出时间 / 各表条数 / 库文件 sha256 —— 便于恢复时核对完整性
    try {
      const dbFile = path.join(stage, 'study-review.db')
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(dbFile)).digest('hex')
      const manifest = {
        app: 'StudyReviewTool',
        version: app.getVersion(),
        exportedAt: new Date().toISOString(),
        schema: 'v1',
        includes: ['study-review.db', 'markdown/', 'images/', 'files/'],
        counts: getExportCounts(),
        db: { file: 'study-review.db', bytes: fs.statSync(dbFile).size, sha256 }
      }
      fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    } catch (err) {
      console.warn('[备份] manifest 生成失败（不影响 zip 本体）：', err && err.message)
    }

    // ② 使用内置 JSZip 跨平台异步压缩（Win/macOS 通用、UTF-8 中文文件名零乱码、不阻塞主线程）
    await zipDirectoryToFile(stage, filePath)
    return { saved: filePath }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})

// ---- 数据备份：从 zip 导入（含原生确认对话框）----
handle('backup:import', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(activeDialogWin(), {
    title: mt('dialog.openBackupTitle'),
    properties: ['openFile'],
    filters: [{ name: 'Zip', extensions: ['zip'] }]
  })
  if (canceled || filePaths.length === 0) return { canceled: true }
  const zipPath = filePaths[0]

  // ① 解压到临时目录并校验格式（含 Zip Slip 路径穿越安全拦截）
  const stage = path.join(os.tmpdir(), `study-review-import-${Date.now()}`)
  fs.mkdirSync(stage, { recursive: true })
  try {
    try {
      await unzipFileSafelyToDir(zipPath, stage)
    } catch {
      throw new Error(mt('error.unzipFailed'))
    }
    // 兼容压缩包根目录多包一层文件夹的情况
    let stageBase = stage
    if (!fs.existsSync(path.join(stageBase, 'study-review.db'))) {
      const sub = fs.readdirSync(stage).find((n) => fs.existsSync(path.join(stage, n, 'study-review.db')))
      if (!sub) {
        throw new Error(mt('error.backupMissingDb'))
      }
      stageBase = path.join(stage, sub)
    }
    const dbSrc = path.join(stageBase, 'study-review.db')
    const mdSrc = path.join(stageBase, 'markdown')

    if (!validateSqliteBackupFile(dbSrc)) {
      throw new Error(mt('error.backupCorruptDb'))
    }

    // ② 确认提示（已有数据时明确警告覆盖）
    const hasData = hasAnyRecords()
    const { response } = await dialog.showMessageBox(activeDialogWin(), {
      type: 'warning',
      message: hasData ? mt('dialog.importWarnHasData') : mt('dialog.importWarnEmpty'),
      buttons: [mt('common.cancel'), mt('dialog.importConfirmBtn')],
      defaultId: 0,
      cancelId: 0
    })
    if (response !== 1) return { canceled: true }

    // ③ 关闭数据库 → 替换文件 → 重新打开（异常时自动重连防止 db 悬空为 null）
    const dbDest = path.join(dataDir, 'study-review.db')
    const dbPreBackup = path.join(stage, 'pre-import-backup.db')
    try { await backupDatabase(dbPreBackup) } catch { /* 忽略预备失败 */ }
    closeDatabase()
    let dbReopened = false
    try {
      try {
        for (const suffix of ['', '-wal', '-shm']) {
          const target = path.join(dataDir, `study-review.db${suffix}`)
          if (fs.existsSync(target)) fs.rmSync(target, { force: true })
        }
        fs.copyFileSync(dbSrc, dbDest)
      } catch (copyErr) {
        if (fs.existsSync(dbPreBackup) && !fs.existsSync(dbDest)) {
          try { fs.copyFileSync(dbPreBackup, dbDest) } catch { /* 回滚兜底 */ }
        }
        throw copyErr
      }
      if (fs.existsSync(mdSrc)) {
        fs.rmSync(markdownDir, { recursive: true, force: true })
        fs.cpSync(mdSrc, markdownDir, { recursive: true })
      }
      // v76.93：图片与文件附件必须一并回写
      const restored = { images: 0, files: 0 }
      for (const [srcDir, destDir, key] of [
        [path.join(stageBase, 'images'), imagesDir, 'images'],
        [path.join(stageBase, 'files'), filesDir, 'files']
      ]) {
        if (!fs.existsSync(srcDir)) continue
        fs.mkdirSync(destDir, { recursive: true })
        const entries = fs.readdirSync(srcDir)
        for (const entry of entries) {
          fs.cpSync(path.join(srcDir, entry), path.join(destDir, entry), { recursive: true, force: true })
        }
        restored[key] = entries.length
      }
      console.log(`[导入备份] 已回写 data/images（${restored.images} 项）与 data/files（${restored.files} 项）`)
      try {
        initDatabase(dataDir)
        dbReopened = true
      } catch (initErr) {
        if (fs.existsSync(dbPreBackup)) {
          try {
            closeDatabase()
            for (const suffix of ['', '-wal', '-shm']) {
              const target = path.join(dataDir, `study-review.db${suffix}`)
              if (fs.existsSync(target)) fs.rmSync(target, { force: true })
            }
            fs.copyFileSync(dbPreBackup, dbDest)
          } catch { /* 回滚兜底 */ }
        }
        throw initErr
      }
      try { scheduleVaultSync() } catch { /* 未配置知识库不影响导入 */ }
      return { imported: true, restored }
    } finally {
      if (!dbReopened) {
        try { initDatabase(dataDir) } catch { /* 确保任何阶段失败都不留悬空 null 连接 */ }
      }
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})

// ---- 开发模式专用：演示数据（打包后的应用里不存在这些接口）----
if (!app.isPackaged) {
  handle('dev:seedDemo', (date) => {
    seedDemoData(String(date || todayString()))
    return { seeded: true }
  })
  handle('dev:clearDemo', (date) => {
    const removed = clearDemoData(String(date || todayString()))
    return { removed }
  })
}
