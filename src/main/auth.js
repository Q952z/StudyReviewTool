// ============================================================================
// auth.js —— 密码保护模块（运行在主进程）
// ----------------------------------------------------------------------------
// 【密码保护是可选功能，默认关闭】
//   · settings 表 password_enabled = '1' 且密码哈希存在 → 开启（启动时锁屏验证）
//   · 其余情况 → 关闭（打开应用直接进入，不要求任何密码）
//   · 关闭密码保护前必须先验证当前密码（防止被绕过关闭），见 disablePassword
//
// 存储方式：绝不保存密码本身，保存"加盐 scrypt 哈希"（单向不可逆）。
//   auth_password_hash 键格式：scrypt$<随机盐>$<哈希十六进制>
// ============================================================================

import crypto from 'node:crypto'
import { getSetting, setSetting } from './db.js'

const HASH_KEY = 'auth_password_hash'

/** 密码保护是否处于开启状态（开关打开 且 哈希存在） */
export function isPasswordEnabled() {
  return getSetting('password_enabled') === '1' && Boolean(getSetting(HASH_KEY))
}

/**
 * 当前密码状态：
 *   'off'    = 未开启（启动不锁屏；设置里显示"开启密码保护"按钮）
 *   'verify' = 已开启（启动需要验证；设置里显示"关闭密码保护"）
 *   'set'    = 开关已打开但还没设置密码（启动时直接进入设置界面）
 */
export function getPasswordState() {
  if (getSetting('password_enabled') !== '1') return 'off'
  return getSetting(HASH_KEY) ? 'verify' : 'set'
}

/**
 * 设置密码（开启保护 / 重置后重设）。设置即视为开启保护。
 * @param {string} plain 明文密码，最少 1 个字符
 */
export function setPassword(plain) {
  const p = String(plain ?? '')
  if (p.length < 1) throw new Error('密码至少需要 1 个字符')
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(p, salt, 32).toString('hex')
  setSetting(HASH_KEY, `scrypt$${salt}$${hash}`)
  setSetting('password_enabled', '1')
  return { ok: true }
}

/**
 * 校验密码（启动解锁 / 关闭保护前的身份确认）。
 * 使用 timingSafeEqual 防止时序攻击。
 */
export function verifyPassword(plain) {
  const stored = getSetting(HASH_KEY)
  if (!stored) return false // 没有密码可验证
  const [algo, salt, hash] = stored.split('$')
  if (algo !== 'scrypt' || !salt || !hash) return false
  const test = crypto.scryptSync(String(plain ?? ''), salt, 32)
  const expect = Buffer.from(hash, 'hex')
  return test.length === expect.length && crypto.timingSafeEqual(test, expect)
}

/**
 * 关闭密码保护（调用前必须已通过 verifyPassword 验证当前密码，见界面流程）。
 * 同时清除哈希和开关，回到"从未设置"状态。
 */
export function disablePassword() {
  setSetting(HASH_KEY, '')
  setSetting('password_enabled', '0')
  return { ok: true }
}

/**
 * 忘记密码重置：清除密码（开关也复位），数据不受影响。
 * 重置后会进入"重新设置密码"流程。
 */
export function clearPassword() {
  setSetting(HASH_KEY, '')
  setSetting('password_enabled', '0')
  return { ok: true }
}
