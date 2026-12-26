// ============================================================================
// src/shared/i18n/taxonomy.js —— Display-layer translation for categories & tags
// ----------------------------------------------------------------------------
// Canonical DB keys never change; unknown / custom user-created categories and
// tags pass through unchanged so users can freely build their own taxonomy.
// ============================================================================

export const CATEGORY_EN_MAP = Object.freeze({
  学习: 'Study',
  工作: 'Work',
  阅读: 'Reading',
  生活: 'Life',
  日常复盘: 'Daily Review',
  未分类: 'Uncategorized'
})

export const TAG_EN_MAP = Object.freeze({
  学习方法: 'Learning Methods',
  任务拆解: 'Task Breakdown',
  精读笔记: 'Deep Reading',
  作息节律: 'Sleep & Routine',
  知识管理: 'Knowledge Management',
  沟通表达: 'Communication',
  主题阅读: 'Syntopical Reading',
  习惯养成: 'Habit Building',
  未分类: 'Uncategorized'
})

/**
 * Translate a category name for display only.
 * @param {string} raw
 * @param {string} [locale='zh-CN']
 * @returns {string}
 */
export function tCategory(raw, locale = 'zh-CN') {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return ''
  if (locale !== 'en-US') return s
  return CATEGORY_EN_MAP[s] || s
}

/**
 * Translate a tag name (or category-fallback tag) for display only.
 * @param {string} raw
 * @param {string} [locale='zh-CN']
 * @returns {string}
 */
export function tTag(raw, locale = 'zh-CN') {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return ''
  if (locale !== 'en-US') return s
  return TAG_EN_MAP[s] || CATEGORY_EN_MAP[s] || s
}

/**
 * Restore canonical category key if user submits an English display label.
 * @param {string} displayOrRaw
 * @param {string} [origRaw='']
 * @returns {string}
 */
export function untranslateCategory(displayOrRaw, origRaw = '') {
  const s = String(displayOrRaw == null ? '' : displayOrRaw).trim()
  if (!s) return ''
  if (origRaw && CATEGORY_EN_MAP[origRaw] === s) return origRaw
  const low = s.toLowerCase()
  for (const [k, v] of Object.entries(CATEGORY_EN_MAP)) {
    if (v.toLowerCase() === low) return k
  }
  return s
}

/**
 * Restore canonical tag key if user submits an English display label.
 * @param {string} displayOrRaw
 * @param {string} [origRaw='']
 * @returns {string}
 */
export function untranslateTag(displayOrRaw, origRaw = '') {
  const s = String(displayOrRaw == null ? '' : displayOrRaw).trim()
  if (!s) return ''
  if (origRaw && (TAG_EN_MAP[origRaw] === s || CATEGORY_EN_MAP[origRaw] === s)) return origRaw
  const low = s.toLowerCase()
  for (const [k, v] of Object.entries(TAG_EN_MAP)) {
    if (v.toLowerCase() === low) return k
  }
  for (const [k, v] of Object.entries(CATEGORY_EN_MAP)) {
    if (v.toLowerCase() === low) return k
  }
  return s
}
