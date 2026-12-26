// ============================================================================
// v76.26 · 运行时资产指纹巡检 + 一键安全重启（终结幽灵进程）
// ----------------------------------------------------------------------------
// 要解决的痛点（用户原文）：
//   「软件常驻系统托盘，部署新 asar 补丁后常驻旧进程死锁句柄，
//     必须人肉查杀任务管理器。」
//
// 为什么 v76.24 的 auditAssetFreshness 不够：
//   它算的是 **rendererDir 里 index.html + assets** 的指纹，而 rendererDir =
//   path.join(__dirname, '../renderer') 落在 **app.asar 内部**。
//   关键陷阱：asar 在 Electron 里是**进程启动时建立的映射**，磁盘上的 app.asar
//   被 `cp -f` 覆盖后，**旧进程读到的仍是旧映射内容** ——
//   所以「进程内读 asar 内容来算指纹」永远算不出漂移（自己跟比自己）。
//
// 正确做法（本模块）：直接按**文件系统路径**读取磁盘上的 app.asar 本体，
//   算它的 md5。启动时记一次（runtime fingerprint），之后周期复核，
//   磁盘上的字节变了 → 一定是被新版替换了 → 本进程仍在跑旧内存 → 提示重启。
//
// 数据安全：本模块**只读**，不做任何写入、不碰数据库、不碰知识库。
// ============================================================================

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** 巡检周期：5 分钟（需求指定） */
export const FRESHNESS_INTERVAL_MS = 5 * 60 * 1000

// ---------------------------------------------------------------------------
// 绕过 Electron 的 asar 路径补丁
// ---------------------------------------------------------------------------
// ⛔ v76.26 最贵的一课（实测踩了两次）：
//   Electron 给 `fs` 打了 **asar 补丁** —— 任何路径只要以 `.asar` 结尾（或含
//   `.asar\`），`fs.statSync/readFileSync/openSync` 都被重定向到 **asar 内部的
//   虚拟文件系统** 去解析：
//     · `statSync('…/app.asar').isFile()` → **false**（asar 被当成一个"目录"）
//     · 于是守卫首次就拿到 `notafile`，**永远算不出指纹、永远检不出漂移**
//   实测对照：同一段代码，纯 Node 下 `isFile() === true`，Electron 里 === false。
//
//   试过但**无效**的方案（别再走一遍）：
//     · `\\?\` Win32 长路径前缀 —— Electron 的补丁照样命中（实测仍 notafile）
//
//   有效方案（按可靠性排序，逐个回退）：
//     ① `require('original-fs')` —— Electron 官方提供的**未打补丁的原始 fs**，
//        专为「我要读 asar 文件本体的真实字节」这种场景设计（打包后可用）
//     ② 临时置 `process.noAsar = true` 再调普通 fs —— 官方开关，
//        关掉后 `.asar` 路径就当普通文件走（finally 里务必恢复原值）
//     ③ 普通 fs —— dev 模式（非打包）下本来就没有 asar 补丁，这条兜底
// ---------------------------------------------------------------------------
let originalFs = null
try {
  // 只在 Electron（打包/未打包皆可）里存在；纯 Node 下 require 会抛，正常兜底
  originalFs = require('original-fs')
} catch {
  originalFs = null
}

/**
 * 在「未被 asar 补丁污染」的 fs 上执行一次操作。
 * @template T
 * @param {(fsImpl: typeof import('fs')) => T} fn
 * @returns {T}
 */
async function withRawFsAsync(fn) {
  // 方案 ①：original-fs（最干净，不动全局状态）
  if (originalFs) {
    try {
      return await fn(originalFs)
    } catch (err) {
      if (!isAsarPatchedError(err)) throw err
      // 落到方案 ②
    }
  }
  // 方案 ②：临时关闭 asar 补丁（必须恢复，否则影响同进程其他文件操作）
  const prev = process.noAsar
  try {
    process.noAsar = true
    return await fn(fs)
  } finally {
    process.noAsar = prev
  }
}

/** asar 补丁导致的典型症状：把 .asar 当目录 → ENOTDIR / 各种 isFile=false */
function isAsarPatchedError(err) {
  const code = String((err && err.code) || '')
  return code === 'ENOTDIR' || code === 'EISDIR' || code === 'ENOENT'
}

/** 用原始 fs 全异步流式计算文件 md5（1MB 分块，绝不阻塞主进程事件循环） */
async function hashWithAsync(fsImpl, file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('md5')
    const stream = fsImpl.createReadStream(file, { highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk) => h.update(chunk))
    stream.on('end', () => resolve(h.digest('hex').slice(0, 16)))
    stream.on('error', reject)
  })
}

/** 记录实际生效的绕过方案（便于事后排查；也是核验脚本的取证点） */
export let bypassStrategy = ''

/**
 * 磁盘 asar 的指纹。全异步流式读取，避免阻塞主进程消息循环。
 * @param {string} file
 * @returns {Promise<string>} 形如 `md5:<hex16>:<size>`；读不到时返回 `missing` / `unreadable`
 */
async function hashFileAsync(file) {
  try {
    // 先看文件在不在（用原始 fs，否则 .asar 会被当成目录而"不存在"）
    const st = await withRawFsAsync(
      (f) =>
        new Promise((resolve) => {
          f.stat(file, (err, s) => resolve(err ? null : s))
        })
    )
    if (!st) return 'missing'
    if (!st.isFile()) return 'notafile'
    // 判定哪条路真的能用（original-fs 存在即首选）
    bypassStrategy = originalFs ? 'original-fs' : 'process.noAsar'
    const hex = await withRawFsAsync((f) => hashWithAsync(f, file))
    return `md5:${hex}:${st.size}`
  } catch (err) {
    return `unreadable:${String((err && err.code) || err).slice(0, 24)}`
  }
}

let asarPath = ''
let runtimeFingerprint = ''
let runtimeVersion = ''
let coldStartNotes = null
let lastCheck = null
let driftHandlers = []
let initPromise = null

const FALLBACK_RELEASE_NOTES = {
  version: '',
  date: '',
  zh: {
    headline: '新版本补丁已准备就绪，重启后即可体验最新优化与修复',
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
        desc: 'Click Restart & Update below to save your current draft and reopen the app home window.'
      }
    ]
  }
}

function normalizeReleaseNotes(raw) {
  if (!raw || typeof raw !== 'object') return { ...FALLBACK_RELEASE_NOTES }
  const sanitizeLocale = (loc, fallbackLoc) => {
    const src = loc && typeof loc === 'object' ? loc : fallbackLoc
    const headline =
      typeof src.headline === 'string' && src.headline.trim()
        ? src.headline.trim()
        : fallbackLoc.headline
    const rawItems = Array.isArray(src.items) ? src.items : []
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
      items: items.length ? items : fallbackLoc.items
    }
  }
  return {
    version: typeof raw.version === 'string' ? raw.version.trim() : '',
    date: typeof raw.date === 'string' ? raw.date.trim() : '',
    zh: sanitizeLocale(raw.zh, FALLBACK_RELEASE_NOTES.zh),
    en: sanitizeLocale(raw.en, FALLBACK_RELEASE_NOTES.en)
  }
}

/**
 * 读取同级 resources/update-notes.json（位于 app.asar 之外，避免运行中读到旧 asar 映射缓存）。
 * 缺失或解析失败时优雅回退为友好默认白话文案，绝不抛错。
 */
async function readUpdateNotesAsync() {
  if (!asarPath) return { ...FALLBACK_RELEASE_NOTES }
  const notesPath = path.join(path.dirname(asarPath), 'update-notes.json')
  try {
    const raw = await new Promise((resolve, reject) => {
      fs.readFile(notesPath, 'utf8', (err, data) => (err ? reject(err) : resolve(data)))
    })
    return normalizeReleaseNotes(JSON.parse(raw))
  } catch {
    return { ...FALLBACK_RELEASE_NOTES }
  }
}

async function readBundledPackageVersionAsync() {
  const candidates = []
  if (asarPath) candidates.push(path.join(asarPath, 'package.json'))
  try {
    if (typeof __dirname === 'string') candidates.push(path.resolve(__dirname, '..', '..', 'package.json'))
  } catch {}
  try {
    if (import.meta && import.meta.url) {
      const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
      candidates.push(path.resolve(dir, '..', '..', 'package.json'))
    }
  } catch {}
  for (const p of candidates) {
    try {
      const raw = await fs.promises.readFile(p, 'utf8')
      const parsed = JSON.parse(raw)
      const ver = typeof parsed.version === 'string' ? parsed.version.trim() : ''
      if (ver && ver !== '1.0.0') return ver
    } catch {
      /* ignore candidate read error */
    }
  }
  return ''
}

/**
 * 初始化：定位磁盘 asar，异步记录运行时指纹。只在 app.isPackaged 时有意义。
 * @param {string} execPath process.execPath（<本体目录>/学习复盘工具.exe）
 * @param {boolean} isPackaged
 * @param {{currentVersion?: string}} [opts]
 * @returns {{tracked:boolean, path:string, fingerprint:string, reason?:string}}
 */
export function initFreshnessGuard(execPath, isPackaged, opts = {}) {
  const fallbackVer = typeof opts === 'string' ? opts : (opts && opts.currentVersion) || ''
  if (!isPackaged) {
    asarPath = ''
    runtimeFingerprint = ''
    runtimeVersion = fallbackVer
    coldStartNotes = null
    initPromise = null
    return { tracked: false, path: '', fingerprint: '', reason: 'dev-mode' }
  }
  // 打包态优先使用 process.resourcesPath（Win=<exeDir>/resources，macOS=Contents/Resources）
  const resourcesDir = process.resourcesPath || path.join(path.dirname(execPath), 'resources')
  asarPath = path.join(resourcesDir, 'app.asar')
  runtimeVersion = fallbackVer
  coldStartNotes = null
  initPromise = Promise.all([
    hashFileAsync(asarPath),
    readBundledPackageVersionAsync(),
    readUpdateNotesAsync()
  ]).then(([fp, pkgVer, notes]) => {
    runtimeFingerprint = fp
    // v1.0：优先锁定运行中 app.asar 内部 package.json 的真实版本，避免外部 update-notes.json 或硬编码滞后
    if (pkgVer) runtimeVersion = pkgVer
    else if (fallbackVer && fallbackVer !== '1.0.0') runtimeVersion = fallbackVer
    else if (notes && notes.version) runtimeVersion = notes.version
    // v1.0：仅打包态且 update-notes.json 版本与当前运行版本精确一致时提供冷启动更新说明
    coldStartNotes = notes && notes.version && runtimeVersion && notes.version === runtimeVersion ? notes : null
    console.log(
      `[学习复盘工具] 资产指纹守卫已就绪：${asarPath} → ${runtimeFingerprint}` +
        '（之后每 5 分钟复核一次磁盘字节，漂移即提示一键重启）'
    )
    return fp
  })
  return { tracked: true, path: asarPath, fingerprint: runtimeFingerprint }
}

/** 等待启动期异步指纹初始化完成（供 IPC 查询/巡检调用） */
export async function waitFreshnessInit() {
  if (initPromise) await initPromise
}

/**
 * 复核磁盘指纹是否漂移（Agent 已在线替换 app.asar，而本进程仍读旧内存）。
 * @returns {Promise<{tracked:boolean, path:string, runtime:string, disk:string, drifted:boolean, checkedAt:number}>}
 */
export async function checkAssetDrift() {
  if (!asarPath) {
    return { tracked: false, path: '', runtime: '', disk: '', drifted: false, checkedAt: Date.now() }
  }
  if (initPromise) await initPromise
  let disk = runtimeFingerprint
  try {
    disk = await hashFileAsync(asarPath)
  } catch {
    disk = 'unreadable'
  }
  const hasValidRuntimeFp = typeof runtimeFingerprint === 'string' && runtimeFingerprint.startsWith('md5:')
  const isTransientDiskError =
    !disk || disk === 'missing' || disk === 'notafile' || disk.startsWith('unreadable:')
  const drifted = hasValidRuntimeFp && !isTransientDiskError && disk !== runtimeFingerprint
  let releaseNotes = null
  let nextVersion = ''
  if (drifted) {
    releaseNotes = await readUpdateNotesAsync()
    nextVersion = (releaseNotes && releaseNotes.version) || ''
  }
  lastCheck = {
    tracked: true,
    path: asarPath,
    runtime: runtimeFingerprint,
    disk,
    drifted,
    checkedAt: Date.now(),
    currentVersion: runtimeVersion || '',
    nextVersion,
    releaseNotes
  }
  if (drifted) {
    console.warn(
      `[学习复盘工具] ⚠ 检测到 app.asar 已被替换（运行时 ${runtimeFingerprint} → 磁盘 ${disk}）。` +
        '本进程仍在运行旧代码，可在界面点击「一键重启生效」平滑切换到新版本。'
    )
    for (const fn of driftHandlers) {
      try {
        fn(lastCheck)
      } catch (err) {
        console.warn('[学习复盘工具] 漂移回调异常：', err && err.message)
      }
    }
  }
  return lastCheck
}

/**
 * 注册漂移回调（主进程用它把通知推给渲染层）。
 * @param {(info:object)=>void} fn
 */
export function onAssetDrift(fn) {
  if (typeof fn === 'function') driftHandlers.push(fn)
}

/** 最近一次巡检结果（渲染层首帧可主动拉一次，避免等到下一次 5 分钟巡检） */
export function getFreshnessStatus() {
  return {
    tracked: !!asarPath,
    path: asarPath,
    runtime: runtimeFingerprint,
    currentVersion: runtimeVersion || '',
    coldStartNotes: coldStartNotes && coldStartNotes.version === runtimeVersion ? coldStartNotes : null,
    last: lastCheck,
    /** 实际生效的「绕过 asar 补丁」方案：original-fs / process.noAsar / ''（未生效） */
    bypass: bypassStrategy,
    /** 核验用：允许测试注入一个伪造的「磁盘指纹」来构造漂移场景 */
    injected: injectedDiskFingerprint || null
  }
}

// ---------------------------------------------------------------------------
// 核验支持：允许测试进程注入一个伪造的磁盘指纹，从而在**不改动真实 asar**
// 的前提下构造「运行时 vs 磁盘不一致」场景（需求第四部分断言 3）。
// ---------------------------------------------------------------------------
let injectedDiskFingerprint = ''

/**
 * 注入伪造的磁盘指纹（仅用于自动化核验；返回是否生效）。
 * 传空串 = 取消注入，恢复真实比对。
 */
export function injectDiskFingerprint(fp) {
  injectedDiskFingerprint = typeof fp === 'string' ? fp : ''
  return { injected: injectedDiskFingerprint }
}

/**
 * 带注入的漂移复核 —— 与 checkAssetDrift 同逻辑，但磁盘侧取注入值（若有）。
 * 生产路径（5 分钟定时器）永远走 checkAssetDrift，不碰注入值。
 */
export async function checkAssetDriftWithInjection() {
  if (!injectedDiskFingerprint) return checkAssetDrift()
  const drifted = injectedDiskFingerprint !== runtimeFingerprint
  const releaseNotes = drifted ? await readUpdateNotesAsync() : null
  const nextVersion = (releaseNotes && releaseNotes.version) || ''
  lastCheck = {
    tracked: true,
    path: asarPath,
    runtime: runtimeFingerprint,
    disk: injectedDiskFingerprint,
    drifted,
    checkedAt: Date.now(),
    injected: true,
    currentVersion: runtimeVersion || '',
    nextVersion,
    releaseNotes
  }
  if (drifted) {
    for (const fn of driftHandlers) {
      try {
        fn(lastCheck)
      } catch (err) {
        console.warn('[学习复盘工具] 漂移回调异常：', err && err.message)
      }
    }
  }
  return lastCheck
}

// ---------------------------------------------------------------------------
// 一键安全重启
// ---------------------------------------------------------------------------
/**
 * 执行「安全退出链」重启（需求第三部分）：
 *   ① 草稿落盘（由调用方在渲染层先做完，主进程此处只负责重启）
 *   ② app.relaunch()
 *   ③ app.exit(0)
 *
 * ⚠️ 为什么必须 relaunch + exit 成对：
 *   - 只 exit 不 relaunch = 应用直接消失，用户得自己去开始菜单找；
 *   - 只 relaunch 不 exit = 旧进程继续活着占着端口与托盘图标，
 *     会出现「两个实例」，而且旧进程依旧拿着旧 asar 句柄 —— 等于没修。
 *
 * @param {object} app Electron app 模块（注入以便单测/核验）
 * @param {{beforeExit?: () => void}} [opts]
 * @returns {{ok:boolean, steps:string[], error?:string}}
 */
export function performSafeRelaunch(app, opts = {}) {
  const steps = []
  try {
    if (typeof opts.beforeExit === 'function') {
      opts.beforeExit()
      steps.push('beforeExit-hook')
    }
    // v1.0：一键重启更新后应自动弹出软件首页，故剥离 --hidden / --silent 与重复的 --relaunch-by-update，
    // 防止开机自启启动的实例在更新重启后继续静默藏进托盘。
    app.relaunch({
      args: process.argv
        .slice(1)
        .filter((a) => !['--hidden', '--silent', '--relaunch-by-update'].includes(String(a).toLowerCase()))
        .concat(['--relaunch-by-update'])
    })
    steps.push('app.relaunch')
  } catch (err) {
    return { ok: false, steps, error: `relaunch 失败：${err && err.message}` }
  }
  try {
    app.exit(0)
    steps.push('app.exit(0)')
  } catch (err) {
    return { ok: false, steps, error: `exit 失败：${err && err.message}` }
  }
  return { ok: true, steps }
}
