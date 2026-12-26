// ============================================================================
// server.js —— 主进程内置轻量 HTTP 服务（v76 移动端直连）
// ----------------------------------------------------------------------------
// 目标：让 iPhone / 平板无需第三方平台，通过浏览器 / PWA 直接连到电脑端的
// 同一份复盘数据（100% 同源双向打通、零外网中转、局域网内可访问、防未授权探测）。
//
// 设计要点：
//   1. 只用 Node 原生 http 模块，不引入 express 等新依赖。
//   2. 随 Electron 启动静默运行，默认端口 13145，冲突自动顺延 +1。
//   3. 托管前端静态资源（out/renderer 产物），手机浏览器直接打开即是完整界面。
//   4. 附件代理 /api/attachment/:filename —— 安全流式读取 data/images/ 图片，
//      文件名严格白名单，杜绝目录穿越。
//   5. 认证：手机端用 PIN 码换取长期 Token（Bearer），除静态资源与鉴权接口外
//      全局校验 Authorization: Bearer <token>，防公网未授权探测。
//   6. 业务路由：直接复用 db.js 现有方法（记录 CRUD / 复习卡 / 评分 / 统计），
//      统一返回 { ok, data } 信封，与桌面端 IPC 完全一致。
// ============================================================================

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeLangPref, resolveLocale } from '../shared/i18n/core.js'
import { buildOfflinePack } from './offlinePack.js'
import { extractOfflineLogs } from './offlineLogs.js'
import { generatePeriodSummaryText } from './ai.js'
import { inspectSnapshotDir, DEFAULT_SNAPSHOT_DIRS, DEFAULT_KEEP } from './quitSnapshot.js'
import {
  getSetting,
  setSetting,
  getDataVersion,
  getDayRecords,
  getRangeRecords,
  saveRecord,
  getRecordMetaById,
  deleteRecordById,
  deleteRecordsByDate,
  softDeleteRecord,
  softDeleteRecordsByDate,
  restoreRecord,
  getTrashRecords,
  getTrashAll,
  getTrashCount,
  hardDeleteRecord,
  emptyTrash,
  softDeleteRecordImage,
  recordRemovedImagesToTrash,
  restoreDeletedImage,
  hardDeleteImage,
  batchRestoreTrash,
  batchHardDeleteTrash,
  getImageFilenamesByDate,
  getImageFilenamesByRecord,
  listOfflineReviewCards,
  importOfflineReviewHistory,
  updateRecordContent,
  updateRecordCategory,
  updateRecordFull,
  updateRecordBody,
  updateRecordBodyAtomic,
  updateRecordImages,
  moveRecordToDate,
  moveDayToDate,
  updatePoint,
  deletePoint,
  bulkSetDayCategoryTag,
  getDueReviewCards,
  getReviewTagStats,
  getReviewCardsByTag,
  setReviewCardSuspended,
  listSuspendedReviewCards,
  reviewCard,
  getReviewStats,
  backfillReviewCards,
  getFreeReviewCards,
  seedTodayReviewOnce,
  getDashboardStats,
  getStreak,
  getRecordYearRange,
  listTags,
  listTagNames,
  listCategoryNames,
  addTag,
  deleteTag,
  mergeTags,
  renameCategoryCascade,
  renameTagCascade,
  listMemoryCards,
  saveMemoryCard,
  deleteMemoryCard,
  insertMemoryCards,
  searchAll,
  savePeriodSummary,
  listPeriodSummaries,
  deletePeriodSummary,
  getActionSuggestion,
  toggleActionItem
} from './db.js'
import { exportDayMarkdown, moveDayMarkdownToDeleted } from './markdown.js'
import { scheduleVaultSync } from './vaultSync.js'

// ============================================================================
// 运行状态（模块级，供 index.js 的「手机端连接」IPC 读取）
// ============================================================================
let server = null
let serverInfo = {
  running: false,
  port: 0,
  host: '',
  lanIPs: [],
  hasPin: false,
  tokenEpoch: 0,
  error: ''
}

// ============================================================================
// 小工具
// ============================================================================

/** 当天日期字符串（本地时区 YYYY-MM-DD） */
function todayString() {
  const d = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/** 图片文件名白名单（与 index.js 的 safeImageName 完全一致，防目录穿越） */
function safeImageName(name) {
  const clean = path.basename(String(name || ''))
  return /^[a-z0-9_]+\.(png|jpg|jpeg|gif|webp|svg)$/i.test(clean) ? clean : null
}

/** v1.0：与 index.js 同口径的轻量化 SVG 安全净化 */
function sanitizeSvgBuffer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('图片内容为空')
  if (buf.length > 15 * 1024 * 1024) throw new Error('单张图片不能超过 15MB')
  let svg = buf.toString('utf8').replace(/^\uFEFF/, '').trim()
  svg = svg
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')
  const svgStart = svg.search(/<svg(?:\s|>)/i)
  if (svgStart < 0) throw new Error('只支持 png / jpg / gif / webp / svg 格式的图片')
  if (svgStart > 0) svg = svg.slice(svgStart)
  const svgEnd = svg.toLowerCase().lastIndexOf('</svg>')
  if (svgEnd >= 0) svg = svg.slice(0, svgEnd + 6)
  svg = svg
    .replace(/<(script|iframe|object|embed|foreignObject)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed|foreignObject)\b[^>]*\/?>/gi, '')
  let prev = ''
  while (prev !== svg) {
    prev = svg
    svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  }
  svg = svg
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^"]*"|'\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^']*')/gi, '')
    .replace(/\s+src\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^"]*"|'\s*(?:https?:|\/\/|javascript:|vbscript:|data:\s*text\/html)[^']*')/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|\/\/|javascript:|vbscript:)[^)]*\)/gi, 'none')
    .replace(/@import\s+[^;]+;?/gi, '')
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
  if (!out.length) throw new Error('图片内容为空')
  if (out.length > 15 * 1024 * 1024) throw new Error('单张图片不能超过 15MB')
  return out
}

/** 文件附件名白名单（与 index.js 的 safeFileName 一致） */
function safeFileName(name) {
  const clean = path.basename(String(name || ''))
  return /^[a-z0-9_]+\.([a-z0-9]{1,8})$/i.test(clean) ? clean : null
}

// 本机局域网 IPv4 探测（含热点优先打分）已抽到零依赖模块 netpick.js，
// 让核验脚本能在独立 Node 进程里 import「生产代码同一个函数」做断言。
import { lanIPv4s } from './netpick.js'

// ============================================================================
// 认证（银行级）：PIN 只存 scrypt 哈希（随机盐）· Token 带 epoch 可熔断 · IP 限流
// ----------------------------------------------------------------------------
// · 明文 PIN **绝不落盘**：仅 scrypt 哈希进 settings；明文只留进程内存（供本次会话展示）
// · 校验一律 timingSafeEqual，防时间侧信道攻击
// · 改 PIN / 刷新二维码 → epoch+1 → 已签发 Token 瞬间全部失效（手机端下一次请求即 401）
// · 同一 IP 连续 5 次 PIN 错误 → 锁定 15 分钟（HTTP 429）
// ============================================================================

const SETTING_PIN_HASH = 'mobile_pin_hash'
// ============================================================================
// v76.9 保活铁律（手机端跨重启不掉线的根基，动这里前先读完）：
//   · Token 与 epoch 的唯一存储就是 settings 表（mobile_token / mobile_token_epoch），
//     **全持久化**——电脑完全退出再重启后原样读回，手机端旧 Token 依然合法。
//   · 启动路径（startWebServer / ensureMobilePin）**绝不**签发新 Token、绝不递增 epoch：
//     issueToken 只在 /api/auth/pin 登录成功时调用。
//   · 熔断（bumpTokenEpoch = epoch+1 + 清空 Token）有且仅有两个触发点：
//     ① setMobilePin（用户在设置里保存了新 PIN）；② mobile:refreshToken（用户点「刷新二维码」）。
//     其它任何代码路径调用 bumpTokenEpoch 都属于缺陷。
// ============================================================================
const SETTING_TOKEN = 'mobile_token'
const SETTING_PACK_TOKEN = 'mobile_pack_token'
const SETTING_EPOCH = 'mobile_token_epoch'

/** PIN 合法性：4~16 位字母 / 数字（可混用，如 review2026） */
const PIN_RE = /^[A-Za-z0-9]{4,16}$/

let plainPinCache = '' // 明文 PIN 仅存内存，重启即失（前端据此决定「显示」还是「可重置」）

/** PIN → scrypt 哈希（随机盐），格式 scrypt$<salt>$<hash> */
function hashPin(plain) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(plain), salt, 32).toString('hex')
  return `scrypt$${salt}$${hash}`
}

/** 校验 PIN（timingSafeEqual，防时间侧信道） */
function verifyPin(plain) {
  const stored = String(getSetting(SETTING_PIN_HASH) || '')
  if (!stored) return false
  const [algo, salt, hash] = stored.split('$')
  if (algo !== 'scrypt' || !salt || !hash) return false
  const test = crypto.scryptSync(String(plain ?? ''), salt, 32)
  const expect = Buffer.from(hash, 'hex')
  return test.length === expect.length && crypto.timingSafeEqual(test, expect)
}

/** 兼容迁移：旧版把明文 PIN 存在 settings.mobile_pin → 转哈希后立刻抹掉明文 */
function migratePlainPin() {
  let plain = ''
  try { plain = String(getSetting('mobile_pin') || '') } catch { plain = '' }
  if (!plain) return
  try {
    if (!getSetting(SETTING_PIN_HASH)) setSetting(SETTING_PIN_HASH, hashPin(plain))
    setSetting('mobile_pin', '') // 明文立刻抹除，绝不留存
    plainPinCache = plain // 本次会话仍可展示
  } catch { /* 忽略 */ }
}

/** 确保已存在 PIN 哈希（首次随机生成 6 位数字；明文只留内存） */
function ensureMobilePin() {
  migratePlainPin()
  if (!getSetting(SETTING_PIN_HASH)) {
    const pin = String(crypto.randomInt(100000, 1000000))
    try { setSetting(SETTING_PIN_HASH, hashPin(pin)) } catch { /* 写失败下次再试 */ }
    plainPinCache = pin
  }
  serverInfo.hasPin = true
  return plainPinCache
}

/** 读取可展示的 PIN：仅本次进程内生成 / 设置过才有明文（重启后为空，前端提示可重置） */
/**
 * v76.95.3：给离线随身包固化的长效 token。
 * 已有就复用（不打断手机端已登录的会话）；没有才签一个新的。
 * 用户改 PIN 会 bump epoch 让旧 token 失效 —— 届时自动同步静默失败，
 * 只需重新导出一份随身包即可恢复，不影响本地记录。
 */
export function ensureOfflinePackToken() {
  try {
    const cur = String(getSetting(SETTING_PACK_TOKEN) || '')
    if (cur && cur.indexOf(':') > 0 && cur.slice(0, cur.indexOf(':')) === getEpoch()) return cur
  } catch { /* 读不到就签新的 */ }
  return issuePackToken()
}

export function getMobilePin() {
  ensureMobilePin()
  return { pin: plainPinCache, visible: !!plainPinCache, hasPin: true }
}

/** 设置 / 重置 PIN（4~16 位字母数字）；成功后立即熔断所有已签发 Token */
export function setMobilePin(pin) {
  const p = String(pin ?? '').trim()
  if (!PIN_RE.test(p)) throw new Error('PIN 码需为 4~16 位字母或数字')
  migratePlainPin()
  setSetting(SETTING_PIN_HASH, hashPin(p))
  plainPinCache = p
  bumpTokenEpoch() // 改 PIN = 强制所有手机端下线
  return true
}

// ---- Token 与 epoch 熔断 ----

function getEpoch() {
  return String(getSetting(SETTING_EPOCH) || '0')
}

/** 熔断：epoch+1 并清空已签发 Token → 所有旧 Bearer 立即失效 */
export function bumpTokenEpoch() {
  try {
    setSetting(SETTING_EPOCH, String(Number(getEpoch() || '0') + 1))
    setSetting(SETTING_TOKEN, '')
    setSetting(SETTING_PACK_TOKEN, '')
  } catch { /* 忽略 */ }
  serverInfo.tokenEpoch = Number(getEpoch() || '0')
  return true
}

/** 签发新 Token（内含当前 epoch；熔断后旧的自动失配） */
function issueToken() {
  const epoch = getEpoch()
  const token = `${epoch}:${crypto.randomBytes(24).toString('hex')}`
  try { setSetting(SETTING_TOKEN, token) } catch { /* 忽略 */ }
  return token
}

/** 签发随身复习包专用长效 Token（与手机网页端登录态 SETTING_TOKEN 物理隔离） */
function issuePackToken() {
  const epoch = getEpoch()
  const token = `${epoch}:${crypto.randomBytes(24).toString('hex')}`
  try { setSetting(SETTING_PACK_TOKEN, token) } catch { /* 忽略 */ }
  return token
}

function tokenEqualsConst(provided, stored) {
  if (!stored) return false
  const idx = stored.indexOf(':')
  if (idx < 0) return false
  if (stored.slice(0, idx) !== getEpoch()) return false // epoch 不符 = 已熔断
  const a = Buffer.from(String(provided || ''))
  const b = Buffer.from(stored)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/** 校验 Bearer / query token：先验 epoch（熔断路径），再 timingSafeEqual 防时序攻击 */
function tokenMatches(provided) {
  let webToken = ''
  let packToken = ''
  try { webToken = String(getSetting(SETTING_TOKEN) || '') } catch { webToken = '' }
  try { packToken = String(getSetting(SETTING_PACK_TOKEN) || '') } catch { packToken = '' }
  return tokenEqualsConst(provided, webToken) || tokenEqualsConst(provided, packToken)
}

// ---- 防暴力破解：按来源 IP 限流（连续 5 次错 → 锁 15 分钟 → HTTP 429）----

const MAX_PIN_FAILS = 5
const PIN_LOCK_MS = 15 * 60 * 1000
const PIN_FAIL_TTL_MS = 24 * 60 * 60 * 1000 // v76.8：失败记录 24h 无活动即过期
const pinFails = new Map() // ip → { fails, lockedUntil, updatedAt }

/** 取来源 IP：只认 socket 远端地址，不信任可伪造的 X-Forwarded-For，防绕过限流 */
function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || 'unknown'
}

// v76.8：定期清扫 —— 原实现只增不删，IP 条目永不回收（局域网扫段/多设备
// 长期运行下缓慢泄漏）；且错误计数无时间衰减，「隔天再错 1 次也累计」与
// 「连续 5 次」的语义不符。这里顺手在每次记录失败时惰性清扫过期条目。
function prunePinFails(now) {
  for (const [ip, rec] of pinFails) {
    if (now - (rec.updatedAt || 0) > PIN_FAIL_TTL_MS && !(rec.lockedUntil > now)) {
      pinFails.delete(ip)
    }
  }
}

function pinLockState(req) {
  const ip = clientIp(req)
  const rec = pinFails.get(ip)
  if (rec && rec.lockedUntil > Date.now()) {
    return { locked: true, retryAfter: Math.ceil((rec.lockedUntil - Date.now()) / 1000) }
  }
  return { locked: false, ip }
}

function recordPinFail(req) {
  const ip = clientIp(req)
  const now = Date.now()
  prunePinFails(now)
  const rec = pinFails.get(ip) || { fails: 0, lockedUntil: 0 }
  if (rec.lockedUntil && rec.lockedUntil <= now) { rec.fails = 0; rec.lockedUntil = 0 }
  // v76.8：24h 没有新的失败 → 计数归零重新累计（「连续」的正确语义）
  if (now - (rec.updatedAt || 0) > PIN_FAIL_TTL_MS) rec.fails = 0
  rec.fails += 1
  rec.updatedAt = now
  if (rec.fails >= MAX_PIN_FAILS) { rec.lockedUntil = now + PIN_LOCK_MS; rec.fails = 0 }
  pinFails.set(ip, rec)
  return rec
}

function clearPinFails(req) {
  pinFails.delete(clientIp(req))
}

// ============================================================================
// RPC 业务路由（channel → 处理函数）
// ----------------------------------------------------------------------------
// 手机端 api.js 走 POST /api/rpc { channel, args }，channel 与桌面端 IPC 通道名
// 完全一致，因此复用 db.js 的同一批方法，保证两端数据与行为 100% 同源。
// 写操作同步补上 Markdown 重导 + 知识库去抖同步（与 index.js 的 handle 口径一致）。
// ============================================================================

function reexportDay(date) {
  if (!date) return
  try {
    exportDayMarkdown(markdownDir, date, getDayRecords(date))
  } catch (err) {
    console.warn('[学习复盘工具] 手机端重导当日 Markdown 失败（不影响主流程）：', err && err.message)
  }
}

/**
 * v76.42：软删除/还原后重算日镜像 —— 还有可见记录就重导出，一条不剩就移入 deleted/。
 * @returns {string|null} 移入 deleted 时的目标路径
 */
function reexportOrMoveDay(date) {
  if (!date) return null
  try {
    const dayRecords = getDayRecords(date)
    if (dayRecords.length === 0) return moveDayMarkdownToDeleted(markdownDir, date)
    exportDayMarkdown(markdownDir, date, dayRecords)
    return null
  } catch (err) {
    console.warn('[学习复盘工具] 手机端重导当日 Markdown 失败（不影响主流程）：', err && err.message)
    return null
  }
}

function sanitizeSafeNames(list, validator, limit = 10) {
  const out = []
  for (const rawName of Array.isArray(list) ? list : []) {
    const clean = validator(rawName)
    if (clean) out.push(clean)
    if (out.length >= limit) break
  }
  return out
}

function resolveContainedAsset(baseDir, filename, validator) {
  const clean = validator(filename)
  if (!clean) return null
  const baseAbs = path.resolve(baseDir)
  const targetAbs = path.resolve(baseAbs, clean)
  if (!targetAbs.startsWith(baseAbs + path.sep)) return null
  return { clean, targetAbs }
}

/** 文件附件移入 files/deleted/（v76.42：彻底删除/清空回收站时用，与桌面端同策略） */
function moveFilesToDeleted(filenames) {
  const deletedDir = path.join(filesDir, 'deleted')
  for (const filename of filenames || []) {
    const r = resolveContainedAsset(filesDir, filename, safeFileName)
    if (r && fs.existsSync(r.targetAbs)) {
      try {
        fs.mkdirSync(deletedDir, { recursive: true })
        fs.renameSync(r.targetAbs, path.join(deletedDir, r.clean))
      } catch {}
    }
  }
}

/** 图片文件移入 images/deleted/（不直接删，防误删可找回，与桌面端同策略） */
function moveImagesToDeleted(filenames) {
  const deletedImgDir = path.join(imagesDir, 'deleted')
  for (const filename of filenames || []) {
    const r = resolveContainedAsset(imagesDir, filename, safeImageName)
    if (r && fs.existsSync(r.targetAbs)) {
      try {
        fs.mkdirSync(deletedImgDir, { recursive: true })
        fs.renameSync(r.targetAbs, path.join(deletedImgDir, r.clean))
      } catch {}
    }
  }
}

// v76.8：手机端 RPC 禁访的 settings 键前缀 ——
//   aikey_*   明文 API Key（绝不能被 settings:get 读走）
//   mobile_*  PIN 哈希 / Token / epoch（覆写即可绕过认证与踢下线熔断）
//   backup_ / review_seed / vault_  内部状态键，手机端无权读写
const SENSITIVE_SETTING_RE = /^(aikey_|mobile_|backup_|review_seed|vault_)/
const SENSITIVE_EXTRA_SETTING_RE = /^(auth_|password_|aibaseurl_|aimodel_|ai_provider|claude_instructions)/

// 写操作通道：成功后排队一次去抖知识库同步（幂等，失败只打日志）
const VAULT_WRITE_CHANNELS = new Set([
  'record:save', 'record:delete', 'day:delete',
  'record:updateContent', 'record:updateCategory', 'record:updateImages',
  'record:updateFull', 'record:updateBody',
  'point:update', 'point:delete', 'record:bulkSetCategoryTag',
  'memory:save', 'memory:delete', 'memory:importBatch',
  // v76.42 / v1.0 回收站
  'record:restore', 'trash:hardDelete', 'trash:empty',
  'image:softDelete', 'trash:restoreImage', 'trash:hardDeleteImage', 'trash:batchRestore', 'trash:batchHardDelete',
  // v76.43 跨天迁移
  'record:moveDate', 'day:moveDate',
  // v76.43 / v1.0 写操作全链路审查补漏：改名、周期生成与随身包合流
  'tags:merge', 'tags:delete', 'meta:renameCategory', 'meta:renameTag',
  'summary:deletePeriod', 'period:generateDeepseek', 'review:importOfflineHistory'
])

/**
 * v76.21：桌面端联动 —— 手机端写入成功后，立刻通知电脑端渲染进程静默刷新。
 *
 * 为什么直接复用 VAULT_WRITE_CHANNELS 的判定：它就是「真的写进数据库了」的通道集合，
 * 此刻电脑端看到的当日列表 / 「共 X 条记录」/ 思维导图都已经过期。
 *
 * 通知只带 channel 与日期，**不带任何数据** —— 电脑端自己去重拉。
 * 这样不会出现"乐观更新猜错"的问题，也天然兼容以后新增的写入通道。
 */
let desktopNotifier = null

/**
 * 注册「手机端写入」通知器（由主进程注入，负责转发到主窗口的 webContents）。
 * @param {(info: {channel: string, date: string}) => void} fn
 */
export function setDesktopNotifier(fn) {
  desktopNotifier = typeof fn === 'function' ? fn : null
}

/** 分发一个 RPC 调用；返回 { ok, data } 或抛错 */
async function dispatchRpc(channel, args) {
  const a = Array.isArray(args) ? args : []

  switch (channel) {
    // ---- 应用初始化 / 设置 ----
    case 'app:init': {
      const langPref = normalizeLangPref(getSetting('ui_lang') || 'system')
      const systemLocale = Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN'
      return {
        isDev: false,
        today: todayString(),
        dbPath: '',
        markdownDir: '',
        yearRange: getRecordYearRange(),
        ai: null,
        langPref,
        systemLocale,
        locale: resolveLocale(langPref, systemLocale)
      }
    }
    case 'i18n:getState': {
      const pref = normalizeLangPref(getSetting('ui_lang') || 'system')
      const systemLocale = Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN'
      return { pref, systemLocale, locale: resolveLocale(pref, systemLocale) }
    }
    case 'i18n:setLang': {
      const pref = normalizeLangPref(a[0] || 'system')
      setSetting('ui_lang', pref)
      const systemLocale = Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN'
      return { pref, systemLocale, locale: resolveLocale(pref, systemLocale) }
    }
    case 'settings:get': {
      // v76.8：settings 键防护。手机端持有 token 后原来可读写任意键 ——
      // settings:get 能读走 aikey_* 明文 API Key，settings:set 能覆写
      // mobile_pin_hash / mobile_token_epoch（绕过改 PIN 的踢下线熔断）。
      // 渲染层（手机与桌面同源）实际使用的键都不带这些前缀，黑名单零误伤。
      const key = String(a[0] || '')
      if (SENSITIVE_SETTING_RE.test(key) || SENSITIVE_EXTRA_SETTING_RE.test(key)) throw new Error('该设置键不允许在手机端访问')
      return getSetting(key)
    }
    case 'settings:set': {
      const key = String(a[0] || '')
      if (SENSITIVE_SETTING_RE.test(key) || SENSITIVE_EXTRA_SETTING_RE.test(key)) throw new Error('该设置键不允许在手机端修改')
      return setSetting(key, a[1])
    }

    // ---- 记录 CRUD ----
    case 'sync:dataVersion':
      // v76.34 手机端静默同步的版本探针：轻量只读，无敏感数据
      return { version: getDataVersion() }
    case 'day:get':
      return getDayRecords(String(a[0] || ''))
    // v76.14：手机端图片落盘（dataUrl → data/images/）。桌面 image:save 同逻辑，
    // 文件名由服务端生成（绝不信任客户端文件名），限 15MB、仅限图片 dataUrl。
    case 'image:save': {
      const raw = String(a[0] || '').trim()
      let ext = ''
      let buf = null
      const match = raw.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,(.+)$/i)
      if (match) {
        ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()
        buf = Buffer.from(match[2], 'base64')
        if (!buf.length) throw new Error('图片内容为空')
        if (buf.length > 15 * 1024 * 1024) throw new Error('单张图片不能超过 15MB')
      } else {
        const svgB64 = raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?;base64,(.+)$/i)
        const svgRaw = !svgB64 ? raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?,(.+)$/i) : null
        if (!svgB64 && !svgRaw) throw new Error('只支持 png / jpg / gif / webp / svg 格式的图片')
        let decoded = null
        if (svgB64) {
          decoded = Buffer.from(svgB64[1], 'base64')
        } else {
          let text = svgRaw[1]
          try { text = decodeURIComponent(text) } catch {}
          decoded = Buffer.from(text, 'utf8')
        }
        ext = 'svg'
        buf = sanitizeSvgBuffer(decoded)
      }
      const filename = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`
      fs.writeFileSync(path.join(imagesDir, filename), buf)
      return { filename }
    }
    case 'range:get':
      return getRangeRecords(String(a[0] || ''), String(a[1] || ''))
    case 'record:save': {
      const p = a[0] || {}
      const recordId = saveRecord({
        date: p.date,
        content: p.content,
        summary: p.summary,
        points: p.points,
        rawResponse: p.rawResponse,
        aiProvider: p.aiProvider || '',
        periodType: p.periodType || 'day',
        periodRange: p.periodRange || '',
        manualCategory: p.manualCategory || '',
        manualTag: p.manualTag || '',
        images: sanitizeSafeNames(p.images, safeImageName, 10),
        files: (Array.isArray(p.files) ? p.files : [])
          .map((f) => {
            const clean = safeFileName(f && f.filename)
            return clean ? { ...f, filename: clean } : null
          })
          .filter(Boolean)
          .slice(0, 10)
      })
      reexportDay(p.date)
      const meta = getRecordMetaById(recordId)
      return {
        recordId,
        manualCategory: (meta && meta.manualCategory) || '',
        manualTag: (meta && meta.manualTag) || ''
      }
    }
    case 'record:delete': {
      // v76.42：手机端同样走软删除（入回收站），不搬图片/附件 —— 电脑端设置页可还原
      const res = softDeleteRecord(Number(a[0]))
      if (res) reexportOrMoveDay(res.recordDate)
      return { recordDate: res ? res.recordDate : null, id: res ? res.id : null }
    }
    case 'record:restore': {
      // v76.42：从回收站还原（手机端「撤销」按钮走这条）
      const res = restoreRecord(Number(a[0]))
      if (res) reexportOrMoveDay(res.recordDate)
      return { recordDate: res ? res.recordDate : null, id: res ? res.id : null }
    }
    case 'trash:list':
      return getTrashAll()
    case 'image:softDelete': {
      const clean = safeImageName(a[1])
      if (!clean) throw new Error('非法的图片文件名')
      const res = softDeleteRecordImage(Number(a[0]), clean)
      if (res && res.recordDate) reexportDay(res.recordDate)
      return res
    }
    case 'trash:restoreImage': {
      const res = restoreDeletedImage(Number(a[0]), { autoRecreate: true })
      if (res && res.recordDate) reexportOrMoveDay(res.recordDate)
      return res
    }
    case 'trash:hardDeleteImage': {
      const res = hardDeleteImage(Number(a[0]))
      if (!res) return { removed: 0 }
      if (res.shouldTrashFile) moveImagesToDeleted([res.filename])
      return { removed: 1, filename: res.filename }
    }
    case 'trash:batchRestore': {
      const res = batchRestoreTrash(a[0])
      for (const d of res.recordDates || []) reexportOrMoveDay(d)
      return res
    }
    case 'trash:batchHardDelete': {
      const res = batchHardDeleteTrash(a[0])
      for (const item of res.recordPayloadItems || []) {
        moveImagesToDeleted(item.images)
        moveFilesToDeleted(item.files)
      }
      if (res.imagesToTrash && res.imagesToTrash.length) moveImagesToDeleted(res.imagesToTrash)
      for (const d of res.recordDates || []) reexportOrMoveDay(d)
      return { removed: res.removed }
    }
    case 'trash:hardDelete': {
      const item = hardDeleteRecord(Number(a[0]))
      if (!item) return { removed: 0, recordDate: null }
      moveImagesToDeleted(item.images)
      moveFilesToDeleted(item.files)
      reexportOrMoveDay(item.recordDate)
      return { removed: 1, recordDate: item.recordDate }
    }
    case 'trash:empty': {
      const safeScope = a[0] === 'record' || a[0] === 'image' ? a[0] : 'all'
      const res = emptyTrash(safeScope)
      for (const item of res.items) {
        moveImagesToDeleted(item.images)
        moveFilesToDeleted(item.files)
      }
      if (Array.isArray(res.trashedImages) && res.trashedImages.length) {
        moveImagesToDeleted(res.trashedImages)
      }
      for (const d of new Set(res.items.map((i) => i.recordDate))) reexportOrMoveDay(d)
      return { removed: res.removed, scope: safeScope }
    }
    case 'day:delete': {
      const target = String(a[0] || '')
      // v76.42：改为软删除（进回收站），因此不搬图片/附件
      const { removed } = softDeleteRecordsByDate(target)
      const movedTo = removed > 0 ? reexportOrMoveDay(target) : null
      return { removed, movedTo }
    }
    case 'record:updateContent': {
      const recordDate = updateRecordContent(a[0], a[1])
      reexportDay(recordDate)
      return { recordDate }
    }
    case 'record:updateCategory': {
      const recordDate = updateRecordCategory(Number(a[0]), String(a[1] || ''))
      reexportDay(recordDate)
      return { recordDate }
    }
    case 'record:bulkSetCategoryTag': {
      const { updated, recordDate, skipped } = bulkSetDayCategoryTag(
        String(a[0] || ''), String(a[1] || ''), String(a[2] ?? '')
      )
      if (recordDate && updated > 0) reexportDay(recordDate)
      return { updated, recordDate, skipped }
    }
    case 'record:updateImages': {
      const safeImages = sanitizeSafeNames(a[1], safeImageName, 10)
      const recordDate = updateRecordImages(a[0], safeImages)
      return { recordDate }
    }
    case 'record:updateFull': {
      const id = Number(a[0])
      const p = a[1] || {}
      const newImages = sanitizeSafeNames(p.images, safeImageName, 10)
      const before = getImageFilenamesByRecord(id)
      const recordDate = updateRecordFull(id, {
        content: String(p.content ?? ''),
        category: String(p.category ?? ''),
        tag: String(p.tag ?? ''),
        images: newImages
      })
      if (recordDate) {
        const keep = new Set(newImages)
        const removedImages = before.filter((f) => !keep.has(f))
        if (removedImages.length > 0) recordRemovedImagesToTrash(id, recordDate, removedImages)
        reexportDay(recordDate)
      }
      return { recordDate }
    }
    // ---- v76.43 跨天迁移（手机端同样可用）----
    // v76.14 约定：手机端所有写操作都要 reexport* 重导当日镜像，迁移要处理**两个**日期。
    case 'record:moveDate': {
      const res = moveRecordToDate(Number(a[0]), a[1])
      if (res.moved > 0) {
        reexportOrMoveDay(res.from)
        reexportDay(res.to)
      }
      return res
    }
    case 'day:moveDate': {
      const res = moveDayToDate(a[0], a[1])
      if (res.moved > 0) {
        reexportOrMoveDay(res.from)
        reexportDay(res.to)
      }
      return res
    }
    // v76.43：手机端没有本地 Obsidian 库，即时写盘只对电脑端有意义；
    // 这里显式返回 skipped，避免渲染层拿到「未知通道」而走进错误分支。
    case 'vault:flushNow':
      return { skipped: true, reason: 'mobile-no-vault' }

    case 'record:updateBody': {
      const id = Number(a[0])
      const p = a[1] || {}
      const newImages = sanitizeSafeNames(p.images, safeImageName, 10)
      const before = getImageFilenamesByRecord(id)
      // v76.62：与电脑端同一语义 —— 默认**保留**现有 AI 成果，只有手机端显式
      //   传 clearAI=true 时才清（且清 AI + 改正文在同一事务内，杜绝半完成态）。
      const res = updateRecordBodyAtomic(id, { content: p.content, images: newImages, clearAI: p.clearAI === true })
      const recordDate = res ? res.date : null
      if (recordDate) {
        const keep = new Set(newImages)
        const removedImages = before.filter((f) => !keep.has(f))
        if (removedImages.length > 0) recordRemovedImagesToTrash(id, recordDate, removedImages)
        reexportDay(recordDate)
      }
      return { recordDate, clearAI: !!(res && res.clearAI), cleared: (res && res.cleared) || null }
    }
    case 'point:update': {
      const recordDate = updatePoint(a[0], a[1])
      reexportDay(recordDate)
      return { recordDate }
    }
    case 'point:delete': {
      const recordDate = deletePoint(a[0])
      reexportDay(recordDate)
      return { recordDate }
    }

    // ---- 记忆复习 ----
    case 'review:getDue':
      return getDueReviewCards(a[0] || todayString())
    case 'review:getTagStats':
      return getReviewTagStats(a[0] || todayString())
    case 'review:getByTag':
      return getReviewCardsByTag(a[0])
    case 'review:submit':
      return reviewCard(a[0], a[1], { free: a[2] === true })
    case 'review:getStats':
      return getReviewStats(a[0] || todayString())
    case 'review:backfill':
      return backfillReviewCards()
    case 'review:getFree':
      return getFreeReviewCards(a[0])
    case 'review:seedToday':
      return seedTodayReviewOnce(a[0])
    case 'review:suspend':
      return setReviewCardSuspended(a[0], a[1])
    case 'review:listSuspended':
      return listSuspendedReviewCards()

    // ---- 统计 / 标签 / 搜索 ----
    case 'stats:dashboard':
      return getDashboardStats(a[0])
    case 'stats:streak':
      return getStreak()
    case 'stats:yearRange':
      return getRecordYearRange()
    case 'tags:list':
      return listTags()
    case 'tags:names':
      return listTagNames()
    case 'tags:categories':
      return listCategoryNames()
    case 'tags:add':
      return addTag(a[0], a[1] || '')
    // v76.43：两个标签写操作都会改写 points.tag / records.manual_tag →
    //   受影响日期的日镜像必须当日重导（与桌面端同一策略），否则手机端改标签后镜像停在旧值。
    case 'tags:delete': {
      const res = deleteTag(a[0])
      for (const d of (res && res.dates) || []) reexportDay(d)
      return res
    }
    case 'tags:merge': {
      const dates = mergeTags(a[0], a[1])
      for (const d of dates || []) reexportDay(d)
      return { affectedDates: (dates || []).length }
    }
    case 'search:query':
      return searchAll(a[0])

    // ---- 个人记忆 / 周期总结 / 行动建议（只读为主）----
    case 'memory:list':
      return listMemoryCards()
    case 'memory:save':
      return saveMemoryCard(a[0])
    case 'memory:delete':
      return deleteMemoryCard(a[0])
    case 'memory:importBatch':
      return { inserted: insertMemoryCards(Array.isArray(a[0]) ? a[0] : []).length }
    case 'summary:listPeriod':
      return listPeriodSummaries(a[0] || {})
    // v76.7：手机端也能删周期总结 —— 卡片操作栏是同一套渲染代码，
    // 手机上同样会长出「删除」按钮；不接这条通道的话点了只会弹「暂不支持」。
    case 'summary:deletePeriod':
      return deletePeriodSummary(a[0])
    case 'action:list':
      return getActionSuggestion(a[0], a[1], a[2])
    case 'action:toggle':
      return toggleActionItem(a[0], a[1])

    // ---- v1.0：补齐同源 RPC（消除手机端「暂不支持」断层） ----
    case 'meta:renameCategory': {
      const p = a[0] || {}
      const oldName = String(p.oldName || '').trim()
      const newName = String(p.newName || '').trim()
      if (!oldName || !newName) throw new Error('分类名不能为空')
      if (newName.length > 20) throw new Error('分类名最长 20 个字')
      const r = renameCategoryCascade(oldName, newName)
      if (!r.ok) throw new Error(r.error || '分类改名失败')
      for (const d of (r.dates || [])) reexportDay(d)
      return r
    }
    case 'meta:renameTag': {
      const p = a[0] || {}
      const category = String(p.category || '').trim()
      const oldTag = String(p.oldTag || '').trim()
      const newTag = String(p.newTag || '').trim()
      if (!oldTag || !newTag) throw new Error('标签名不能为空')
      if (newTag.length > 30) throw new Error('标签名最长 30 个字')
      const r = renameTagCascade(category, oldTag, newTag)
      if (!r.ok) throw new Error(r.error || '标签改名失败')
      for (const d of (r.dates || [])) reexportDay(d)
      return r
    }
    case 'backup:snapshotStatus':
      return {
        ...inspectSnapshotDir(DEFAULT_SNAPSHOT_DIRS),
        keep: DEFAULT_KEEP,
        candidates: DEFAULT_SNAPSHOT_DIRS
      }
    case 'review:exportOfflinePack': {
      const pack = getOfflinePackCached()
      return {
        bytes: pack.bytes,
        stats: pack.stats,
        downloadUrl: '/api/review/offline-pack',
        desktopPath: '',
        savedTo: ''
      }
    }
    case 'review:importOfflineHistory': {
      const p = a[0] || {}
      const raw = p.logs || p.code || p.text
      const logs = extractOfflineLogs(raw)
      if (!logs.length) throw new Error('没读到复习记录：请选择随身包 .html、.json，或粘贴 SRT1: 进度码')
      return importOfflineReviewHistory(logs)
    }
    case 'period:generateDeepseek': {
      try {
        const p = a[0] || {}
        const periodType = String(p.periodType || 'week')
        if (!['week', 'month', 'year'].includes(periodType)) throw new Error('周期类型不正确')
        const periodWord = { week: '周', month: '月', year: '年' }[periodType]
        const aggText = String(p.aggText || '').trim()
        if (!aggText) throw new Error('周期内容汇总为空，无法生成总结')
        const ai = await generatePeriodSummaryText(aggText, periodWord, listCategoryNames(), listTagNames(), null)
        const saved = savePeriodSummary({
          periodType,
          startDate: String(p.startDate || ''),
          endDate: String(p.endDate || ''),
          periodLabel: String(p.periodLabel || ''),
          content: ai.text,
          recordCount: Number(p.recordCount) || 0
        })
        return { ok: true, data: Object.assign({}, saved, { providerName: ai.providerName, modelUsed: ai.modelUsed, fellBack: ai.fellBack }) }
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err), code: (err && err.code) || null }
      }
    }
    case 'theme:apply':
      return { applied: String(a[0] || 'light'), source: String(a[0] || 'light') }

    // ---- 桌面专属能力：手机端无对应实现，一律显式拒绝 ----
    default:
      throw new Error(`手机端暂不支持此操作（${channel}）`)
  }
}

// ============================================================================
// HTTP 响应工具
// ============================================================================

function sendJSON(res, status, payload, extraHeaders) {
  // v76.8：请求体超限路径会 req.destroy()，此后对已销毁 socket 调 writeHead
  // 会抛 ERR_STREAM_WRITE_AFTER_END 且无兜底 → unhandledRejection。统一在这守卫。
  if (!res || res.destroyed || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    // v76.24：响应头不再写死单个 'no-store'，统一套用 NO_STORE ——
    // 否则会**覆盖** handleRequest 里已设的三件套，导致 API 少了 Pragma/Expires 兜底。
    ...NO_STORE,
    ...(extraHeaders || {})
  })
  res.end(body)
}

function ok(res, data) {
  sendJSON(res, 200, { ok: true, data })
}

function fail(res, status, message) {
  sendJSON(res, status, { ok: false, error: message })
}

/** 读取请求体（JSON），限 22MB（兼容 15MB 原图 Base64 上传） */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooBig = false
    req.on('data', (c) => {
      if (tooBig) return
      size += c.length
      if (size > 22 * 1024 * 1024) {
        tooBig = true
        const err = new Error('请求体过大（超过 22MB 上限）')
        err.status = 413
        reject(err)
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (tooBig) return
      if (chunks.length === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', (err) => {
      if (!tooBig) reject(err)
    })
  })
}

// ============================================================================
// 静态资源托管（out/renderer 产物）
// ============================================================================

// v76.24：iOS Safari「电脑端改了代码、手机怎么刷新都是旧的」三重帮凶之一 ——
//   ① 浏览器 HTTP 缓存（旧策略给 js/css 发了 max-age=3600）；
//   ② Service Worker 的 stale-while-revalidate 直接回缓存；
//   ③ 常驻托盘的旧进程握着被替换前的 app.asar 句柄，吐的本来就是旧字节。
// 这里从服务端层面彻底击碎 ①：任何响应一律标记为不可存储，
// 并给 HTML 里的 js/css 引用追加构建戳。②③ 分别由 sw.js / index.js 的自检负责。
const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0'
}

/**
 * v76.24：renderer 产物的「构建指纹」= index.html + assets/* 的 md5 汇总。
 * 用途三重：HTTP 响应头 X-SRT-Build（让别的实例/核验脚本认得出我这版）、
 * HTML 里 ?v=<戳> 破缓存、以及用同一把尺子证明"静态文件物理路径 = 最新产物"。
 */
async function computeBuildStampAsync() {
  try {
    const h = crypto.createHash('md5')
    const idx = path.join(rendererDir, 'index.html')
    let idxBuf
    try {
      idxBuf = await fs.promises.readFile(idx)
    } catch {
      return 'no-index-html'
    }
    h.update(idxBuf)
    const assets = path.join(rendererDir, 'assets')
    let names = []
    try {
      names = (await fs.promises.readdir(assets)).sort()
    } catch {
      names = []
    }
    for (const name of names) {
      const p = path.join(assets, name)
      let st
      try {
        st = await fs.promises.stat(p)
      } catch {
        continue
      }
      if (!st.isFile()) continue
      h.update(name + '|')
      h.update(await fs.promises.readFile(p))
    }
    return h.digest('hex').slice(0, 16)
  } catch (e) {
    return 'err-' + String((e && e.message) || e || '').slice(0, 20)
  }
}

/** 给 HTML 里的 js/css 引用追加构建戳（已带 ? 参数时用 & 拼接） */
function stampHtml(html) {
  const v = buildStamp || '0'
  return String(html).replace(/(src|href)="([^"]+\.(?:js|css))"/g, (m, attr, url) => {
    return `${attr}="${url}${url.includes('?') ? '&' : '?'}v=${v}"`
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
}

/** 从 renderer 产物目录安全地解析静态文件（防 ../ 穿越） */
function serveStatic(req, res, pathname) {
  // v76.8：畸形编码（如 /%%zz）会让 decodeURIComponent 抛 URIError，
  // 异常冒出 http 处理器成为 uncaughtException —— 未认证的探测请求即可触发，
  // 主进程直接崩溃。这里必须兜住并回 400。
  let rel = ''
  try {
    rel = decodeURIComponent(pathname.replace(/^\/+/, ''))
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('bad request')
  }
  if (rel === '' || rel.endsWith('/')) rel += 'index.html'

  // 归一化并拒绝任何逃出根目录的路径
  const safeRel = path.posix.normalize(rel).replace(/^(\.\.(\/|$))+/, '')
  const full = path.join(rendererDir, safeRel)
  const rootPrefix = rendererDir.endsWith(path.sep) ? rendererDir : rendererDir + path.sep
  if (!full.startsWith(rootPrefix)) {
    res.writeHead(403)
    return res.end('forbidden')
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    // SPA 兜底：未知路径回 index.html（PWA 从任意入口直达）。
    // v76.12：只对「文档导航」请求兜底（Accept 含 text/html）—— 旧 hash 的 js/css/图片
    // 404 时绝不能把 HTML 当资源返回（正是手机端顶部二进制/错版乱码的污染源之一）。
    const wantsHtml = /text\/html/i.test(String(req.headers.accept || ''))
    const idx = path.join(rendererDir, 'index.html')
    if (wantsHtml && fs.existsSync(idx)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        ...NO_STORE
      })
      return res.end(stampHtml(fs.readFileSync(idx, 'utf8')))
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('not found')
  }
  const ext = path.extname(full).toLowerCase()
  const type = MIME[ext] || 'application/octet-stream'
  // v76.24：不可缓存 + 构建戳 x2（响应头给核验脚本、?v= 给浏览器离线层）
  res.writeHead(200, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'X-SRT-Build': buildStamp,
    ...NO_STORE
  })
  // HTML 需要把 ?v=<戳> 打进 js/css 引用里（流式返回的二进制资源无需处理）
  if (ext === '.html') {
    return res.end(stampHtml(fs.readFileSync(full, 'utf8')))
  }
  // 流式返回，大文件不占内存（挂 error 防止坏句柄击穿主进程）
  const rs = fs.createReadStream(full)
  rs.on('error', () => {
    try { if (!res.headersSent) res.writeHead(404); res.end() } catch { /* 忽略 */ }
  })
  rs.pipe(res)
}

// ============================================================================
// 附件代理：安全流式读取 data/images/ 里的图片
// ============================================================================

function serveAttachment(req, res, filename, tokenFromQuery) {
  // 附件属于 API，需鉴权（图片在 <img> 标签内加载带不了 header，用 query token）
  if (!tokenMatches(tokenFromQuery)) {
    return fail(res, 401, '未授权')
  }
  const clean = safeImageName(filename)
  if (!clean) return fail(res, 400, '非法的图片文件名')
  const file = path.join(imagesDir, clean)
  if (!fs.existsSync(file)) return fail(res, 404, '图片不存在')
  const ext = path.extname(clean).toLowerCase()
  let stat
  try {
    stat = fs.statSync(file)
    if (!stat.isFile()) return fail(res, 404, '图片不存在')
  } catch {
    return fail(res, 404, '图片不存在')
  }
  // v76.24：附件同样不可缓存（否则图片被替换后手机端仍看旧图 —— 与本次缺陷同源）。离线可用性由 Service Worker 的 cache-first fallback 兜底。
  const attHeaders = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    ...NO_STORE,
    'Content-Length': stat.size
  }
  if (ext === '.svg') {
    attHeaders['Content-Type'] = 'image/svg+xml; charset=utf-8'
    attHeaders['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;"
  }
  res.writeHead(200, attHeaders)
  const rs = fs.createReadStream(file)
  rs.on('error', () => {
    try { if (!res.headersSent) res.writeHead(500); res.end() } catch { /* 忽略 */ }
  })
  rs.pipe(res)
}

// ============================================================================
// 主路由
// ============================================================================

/**
 * v76.95：离线包按「数据版本 + 卡片数」缓存 —— 压 108 张图要几秒，
 * 反复点下载不该每次都重压；数据一变（任何写库都会 bumpDataVersion）就重打。
 */
let offlinePackCache = { key: '', pack: null }
function getOfflinePackCached() {
  const eps = lanIPv4s()
  const token = ensureOfflinePackToken()
  const key = String(getDataVersion()) + '|' + getEpoch() + '|' + eps.join(',') + '|' + (imagesDir || '') + '|' + serverInfo.port
  if (offlinePackCache.pack && offlinePackCache.key === key) return offlinePackCache.pack
  const data = listOfflineReviewCards()
  const pack = buildOfflinePack(data, {
    imagesDir,
    lanEndpoints: lanIPv4s().map((h) => ({ host: h, port: serverInfo.port })),
    lanToken: token
  })
  offlinePackCache = { key, pack }
  return pack
}

function handleRequest(req, res) {
  try {
    return handleRequestInner(req, res)
  } catch (err) {
    console.error('[server]', (err && err.message) || err)
    try {
      if (!res.headersSent) return fail(res, 500, (err && err.message) || '服务器内部错误')
      res.end()
    } catch { /* 忽略 */ }
  }
}

function handleRequestInner(req, res) {
  let u
  try {
    u = new URL(req.url, 'http://localhost')
  } catch {
    return fail(res, 400, '无效请求路径')
  }
  const pathname = u.pathname
  const method = req.method || 'GET'

  // ---- v76.24：全局响应层 ----
  // ① 任何响应一律不可被浏览器 / 代理 / 企业网关缓存（↑ credentialless all-in）
  // ② X-SRT-Build 让端口上跑的是"哪个构建"一目了然 —— 既供核验脚本自证身份，
  //    也让另一个实例启动时能识别出"队友是旧构建"（详见 probeSrtPeer）。
  for (const [k, v] of Object.entries(NO_STORE)) res.setHeader(k, v)
  res.setHeader('X-SRT-Build', buildStamp)

  // ---- CORS 预检（手机浏览器跨端口场景）----
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    })
    return res.end()
  }

  // ---- 鉴权接口（免 Bearer）----
  // ---- 鉴权接口（免 Bearer）：PIN 哈希比对 + IP 限流 ----
  if ((pathname === '/api/auth/pin' || pathname === '/api/auth/login') && method === 'POST') {
    const lock = pinLockState(req)
    if (lock.locked) {
      return sendJSON(
        res,
        429,
        { ok: false, error: `PIN 码错误次数过多，已锁定，请 ${Math.ceil(lock.retryAfter / 60)} 分钟后再试` },
        { 'Retry-After': String(lock.retryAfter) }
      )
    }
    return readBody(req)
      .then((body) => {
        const pin = String((body && body.pin) || '')
        ensureMobilePin()
        if (!verifyPin(pin)) {
          recordPinFail(req)
          return fail(res, 401, 'PIN 码不正确')
        }
        clearPinFails(req) // 成功即清零计数
        return ok(res, { token: issueToken() })
      })
      .catch((err) => fail(res, 400, err.message))
  }
  if (pathname === '/api/auth/status') {
    const auth = String(req.headers.authorization || '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    return ok(res, { valid: tokenMatches(bearer) })
  }
  // 健康检查（供手机端连接面板探测服务是否在线）
  if (pathname === '/api/health') {
    return ok(res, {
      running: true,
      port: serverInfo.port,
      name: 'StudyReviewTool',
      // v76.24：构建指纹 + 静态资源物理路径 —— 核验脚本据此断言
      // 「服务端读的就是最新产物」，也是检测旧进程是否被,hot-replace 过的关键证据。
      build: buildStamp,
      rendererDir,
      rendererSource: describeRendererSource()
    })
  }

  // ---- 附件代理（query token 鉴权）----
  if (pathname.startsWith('/api/attachment/')) {
    const filename = pathname.slice('/api/attachment/'.length)
    return serveAttachment(req, res, filename, u.searchParams.get('token') || '')
  }

  // ---- v76.95 离线随身复习包：下载（query token 或 Bearer 均可）----
  if (pathname === '/api/offline-review-pack' && method === 'GET') {
    const auth = String(req.headers.authorization || '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const qt = u.searchParams.get('token') || ''
    if (!tokenMatches(bearer) && !tokenMatches(qt)) return fail(res, 401, '未授权')
    try {
      const pack = getOfflinePackCached()
      res.writeHead(200, {
        ...NO_STORE,
        'Content-Type': 'text/html; charset=utf-8',
        // 中文文件名走 filename*（RFC 5987），同时给纯 ASCII 兜底，避免老浏览器乱码
        'Content-Disposition':
          "attachment; filename=\"StudyReview_iPad_pack.html\"; filename*=UTF-8''" +
          encodeURIComponent('StudyReview_iPad随身复习.html'),
        'Content-Length': Buffer.byteLength(pack.html, 'utf8'),
        'X-SRT-Pack-Bytes': String(pack.bytes)
      })
      return res.end(pack.html)
    } catch (err) {
      return fail(res, 500, '打包失败：' + ((err && err.message) || err))
    }
  }

  // ---- v76.95 离线进度回传：PIN 或 Bearer 任一即可（CORS 全开，见 OPTIONS 分支）----
  if (pathname === '/api/offline-review-sync' && method === 'POST') {
    return readBody(req)
      .then((body) => {
        const pin = String((body && body.pin) || '')
        const auth = String(req.headers.authorization || '')
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
        if (!tokenMatches(bearer)) {
          const lock = pinLockState(req)
          if (lock.locked) {
            return sendJSON(
              res,
              429,
              { ok: false, error: `PIN 码错误次数过多，已锁定，请 ${Math.ceil(lock.retryAfter / 60)} 分钟后再试` },
              { 'Retry-After': String(lock.retryAfter) }
            )
          }
          ensureMobilePin()
          if (!pin || !verifyPin(pin)) {
            recordPinFail(req)
            return fail(res, 401, 'PIN 码不正确')
          }
          clearPinFails(req)
        }
        const logs = Array.isArray(body && body.logs) ? body.logs : []
        if (!logs.length) return fail(res, 400, '没有可导入的复习记录')
        const r = importOfflineReviewHistory(logs)
        // v76.95.4：把「合流了几条 / 现在共刷多少」带给桌面端（渲染层据此刷新 + 弹 toast）
        let __totalDone = r.applied
        try { __totalDone = getReviewStats().reviewed || r.applied } catch { /* 统计失败不影响导入 */ }
        if (desktopNotifier) {
          try { desktopNotifier({ channel: 'review:offlineSync', date: '', count: r.applied, skipped: r.skipped, cards: r.cards, totalDone: __totalDone, timestamp: Date.now() }) } catch {}
        }
        return ok(res, r)
      })
      .catch((err) => fail(res, 400, err.message))
  }

  // ---- 显式 REST 业务路由（核心场景，供核验脚本 / 第三方直接调用）----
  if (pathname.startsWith('/api/')) {
    // 全局 API 鉴权（除上面白名单外）
    const auth = String(req.headers.authorization || '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!tokenMatches(bearer)) {
      return fail(res, 401, '未授权')
    }

    // REST：GET /api/records?date=
    if (pathname === '/api/records' && method === 'GET') {
      return ok(res, getDayRecords(u.searchParams.get('date') || todayString()))
    }
    // REST：GET /api/review/due?date=
    if (pathname === '/api/review/due' && method === 'GET') {
      return ok(res, getDueReviewCards(u.searchParams.get('date') || todayString()))
    }
    // REST：GET /api/review/stats?date=
    if (pathname === '/api/review/stats' && method === 'GET') {
      return ok(res, getReviewStats(u.searchParams.get('date') || todayString()))
    }
    // REST：POST /api/review/submit { cardId, rating, free }
    if (pathname === '/api/review/submit' && method === 'POST') {
      return readBody(req)
        .then((body) => ok(res, reviewCard(body.cardId, body.rating, { free: body.free === true })))
        .catch((err) => fail(res, 400, err.message))
    }
    // REST：GET /api/stats/dashboard?year=
    if (pathname === '/api/stats/dashboard' && method === 'GET') {
      return ok(res, getDashboardStats(Number(u.searchParams.get('year')) || new Date().getFullYear()))
    }
    // REST：GET /api/stats/streak
    if (pathname === '/api/stats/streak' && method === 'GET') {
      return ok(res, getStreak())
    }

    // ---- 通用 RPC（手机端 api.js 的零侵入通道）----
    if (pathname === '/api/rpc' && method === 'POST') {
      return readBody(req)
        .then(async (body) => {
          const channel = String(body && body.channel || '')
          if (!channel) return fail(res, 400, '缺少 channel')
          const data = await dispatchRpc(channel, body.args)
          if (VAULT_WRITE_CHANNELS.has(channel)) scheduleVaultSync()
          // v76.21：写入成功 → 通知电脑端静默重拉当日数据（用户抬头就看到了，不用手动切日期）
          if (VAULT_WRITE_CHANNELS.has(channel) && desktopNotifier) {
            try {
              const a0 = Array.isArray(body.args) ? body.args[0] : null
              const date = typeof a0 === 'string' ? a0 : (a0 && a0.date) || ''
              desktopNotifier({ channel, date: String(date || '') })
            } catch (err) {
              // 通知失败绝不能影响手机端的保存结果
              console.warn('[学习复盘工具] 通知桌面端刷新失败（手机端已保存成功）：', err && err.message)
            }
          }
          return ok(res, data)
        })
        .catch((err) => fail(res, (err && err.status) || 400, err.message))
    }

    return fail(res, 404, '未知接口')
  }

  // ---- 静态资源（免鉴权）----
  return serveStatic(req, res, pathname)
}

// ============================================================================
// 启动 / 停止
// ============================================================================

let imagesDir = ''
let filesDir = ''
let markdownDir = ''
let rendererDir = ''
// v76.24：本进程启动时算出的 renderer 产物指纹。使命：给 HTTP 响应与「检测队友实例」提供可比对身份。
let buildStamp = ''

/**
 * 读取当前 renderer 产出指纹（供核验脚本断言「静态文件物理路径与最新产物吻合」）。
 */
export function getBuildStamp() {
  return buildStamp
}

/**
 * v76.24：周期自检 —— 重新算一次指纹，与进程启动时的值比对。
 * ⚠️ 这是「换完 app.asar 却没重启应用」的兜底哨兵：Electron 常驻托盘，
 *    asar 被覆盖后旧进程仍握着旧句柄，会继续对外吐旧前端（v76.24 实证）。
 *    检测到漂移只告警不自动重启（避免打断用户正在录入的复盘）。
 * @returns {{boot:string, current:string, changed:boolean}}
 */
export async function auditAssetFreshness() {
  const current = await computeBuildStampAsync()
  const changed = current !== buildStamp
  if (changed) {
    console.warn(
      `[学习复盘工具] ⚠ 检测到前端静态资源已发生变更（启动指纹 ${buildStamp} → 当前 ${current}）。` +
        '多半是 app.asar 已被新版替换但本实例尚未重启 —— 手机端访问到的仍是旧页面，请退出托盘里的本应用后重新启动。'
    )
  }
  return { boot: buildStamp, current, changed }
}

/**
 * v76.24：静态文件到底是从哪儿读的？—— 这是「手机端代码不更新」排查的第一个问号。
 * 结论（已实测）：rendererDir = path.join(__dirname,'../renderer') 恒定落在 **app.asar 内部**
 * （app.asar/out/renderer），不在 app.asar.unpacked 里，所以换 asar 即换前端 ——
 * 前提是这个进程是新启的（旧进程握旧句柄）。这里把结论实时打出来，便于下次 5 秒定位。
 */
function describeRendererSource() {
  const p = String(rendererDir || '').replace(/\\/g, '/')
  let kind = 'unknown'
  if (p.includes('.asar.unpacked')) kind = 'asar-unpacked'
  else if (p.includes('.asar/')) kind = 'inside-asar'
  else kind = 'plain-dir'
  let hasIndex = false
  let indexMtime = 0
  try {
    const idx = path.join(rendererDir, 'index.html')
    if (fs.existsSync(idx)) {
      hasIndex = true
      indexMtime = fs.statSync(idx).mtimeMs
    }
  } catch {}
  return { path: p, kind, hasIndex, indexMtime, build: buildStamp }
}

/**
 * v76.24：探测某个端口上跑的是不是"我们自己的 Web 服务"，返回对方的构建指纹。
 * 命中依据 = 响应头带 X-SRT-Build（本版本起所有实例都带；更老的实例返回 null）。
 */
function probeSrtPeer(port) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 800 },
      (res) => {
        const stamp = res.headers['x-srt-build']
        res.resume()
        resolve(stamp ? String(stamp) : null)
      }
    )
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.end()
  })
}

/** 端口被占时把"对方是谁"讲清楚 —— 常驻实例恒占着默认端口是最隐蔽的坑 */
function warnPortOccupied(port, peerStamp) {
  if (peerStamp === null) {
    console.warn(
      `[学习复盘工具] 端口 ${port} 已被其它程序占用（未识别出 StudyReviewTool 指纹）→ 顺延到 ${port + 1}。` +
        '若手机端看到的仍是旧页面，请检查是否有旧安装目录里的副本正在后台运行。'
    )
  } else if (peerStamp === buildStamp) {
    console.log(`[学习复盘工具] 端口 ${port} 上已有同指纹实例（${peerStamp}）→ 顺延到 ${port + 1}`)
  } else {
    console.warn(
      `[学习复盘工具] ⚠ 端口 ${port} 上跑的是**另一个构建版本**的实例（对方 ${peerStamp} / 本进程 ${buildStamp}）。` +
        '典型成因：常驻托盘的旧进程未退出，它握着被替换前的 app.asar，对外吐的仍是旧版前端。' +
        '请在托盘菜单里「退出」旧实例后重新启动本应用。'
    )
  }
}

/**
 * 启动内置 HTTP 服务。
 * @param {{port?:number, imagesDir:string, filesDir:string, markdownDir:string, rendererDir:string}} opts
 */
export async function startWebServer(opts = {}) {
  imagesDir = opts.imagesDir || imagesDir
  filesDir = opts.filesDir || filesDir
  markdownDir = opts.markdownDir || markdownDir
  rendererDir = opts.rendererDir || rendererDir

  ensureMobilePin() // 确保 PIN 已生成

  // v76.24：先看清楚「静态资源究竟从哪读」，再算本次启动的构建指纹。
  // 这一步让「只换 asar 而解包目录仍是旧的」这类脱节在启动日志里立刻现形。
  const src = describeRendererSource()
  buildStamp = await computeBuildStampAsync()
  console.log(
    `[学习复盘工具] 静态资源托管目录: ${src.path}\n` +
      `  · 来源形态 = ${src.kind}（inside-asar = 随 app.asar 一起更新；asar-unpacked = 需额外同步解包目录）\n` +
      `  · index.html 存在 = ${src.hasIndex}，构建指纹 = ${buildStamp}`
  )
  if (!src.hasIndex) {
    console.error('[学习复盘工具] ⚠ 上述目录里找不到 index.html —— 手机端将彻底打不开，请检查打包产物或部署是否漏文件。')
  }

  // v76.3：允许用环境变量 SR_WEB_PORT 覆盖端口（核验脚本用独立端口，避免撞上常驻本体实例）
  const basePort = Number(process.env.SR_WEB_PORT || opts.port) || 13145
  const tryListen = (port, attemptsLeft) => {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(handleRequest)
      srv.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
          // v76.24：先问清楚占用者是不是"自己的另一个构建"，再顺延 —— 
          // 旧进程吐旧前端这类问题，日志里必须能一秒看懂。
          probeSrtPeer(port).then((peerStamp) => {
            warnPortOccupied(port, peerStamp)
            resolve(tryListen(port + 1, attemptsLeft - 1))
          })
          return
        }
        reject(err)
      })
      srv.listen(port, '0.0.0.0', () => {
        server = srv
        serverInfo = {
          running: true,
          port,
          host: lanIPv4s()[0],
          lanIPs: lanIPv4s(),
          hasPin: true,
          tokenEpoch: Number(getEpoch() || '0'),
          build: buildStamp,
          error: ''
        }
        resolve(serverInfo)
      })
    })
  }

  return tryListen(basePort, 20).then((info) => {
    console.log(`[学习复盘工具] 手机端 Web 服务已启动：http://${info.host}:${info.port}（局域网 IP ${info.lanIPs.join(', ')}）`)
    return info
  }).catch((err) => {
    serverInfo = { running: false, port: 0, host: '', lanIPs: [], hasPin: false, tokenEpoch: 0, error: err.message || String(err) }
    console.warn('[学习复盘工具] 手机端 Web 服务启动失败（不影响桌面端其它功能）：', err && err.message)
    return serverInfo
  })
}

/** 停止服务（退出时调用） */
export function stopWebServer() {
  if (server) {
    try {
      server.close()
    } catch {}
    server = null
  }
  serverInfo.running = false
}

/** 读取当前服务状态（供 index.js 的「手机端连接」IPC） */
export function getWebServerInfo() {
  const ips = serverInfo.running ? lanIPv4s() : []
  const host = ips[0] || serverInfo.host || ''
  return {
    ...serverInfo,
    host,
    lanIPs: ips,
    url: serverInfo.running && host ? `http://${host}:${serverInfo.port}` : ''
  }
}
