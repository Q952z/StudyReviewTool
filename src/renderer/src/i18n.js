// ============================================================================
// src/renderer/src/i18n.js —— Renderer singleton wrapper around shared i18n
// ============================================================================

import { createI18n, normalizeLangPref, resolveLocale, SUPPORTED_LOCALES } from '../../shared/i18n/core.js'
import {
  tCategory as rawTCategory,
  tTag as rawTTag,
  untranslateCategory,
  untranslateTag
} from '../../shared/i18n/taxonomy.js'
import zhCN from '../../shared/i18n/locales/zh-CN.js'
import enUS from '../../shared/i18n/locales/en-US.js'

const DICTIONARIES = {
  'zh-CN': zhCN,
  'en-US': enUS
}

const i18n = createI18n({
  dictionaries: DICTIONARIES,
  defaultLocale: 'zh-CN',
  initialPref: 'system',
  getSystemLocale: () => (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN'
})

const listeners = new Set()

export { SUPPORTED_LOCALES, normalizeLangPref, resolveLocale, untranslateCategory, untranslateTag }

export function t(key, vars) {
  return i18n.t(key, vars)
}

export function tp(baseKey, count, vars) {
  return i18n.tp(baseKey, count, vars)
}

export function getLangPref() {
  return i18n.getPref()
}

export function getLocale() {
  return i18n.getLocale()
}

export function isEnglish() {
  return i18n.getLocale() === 'en-US'
}

export function tCategory(raw) {
  return rawTCategory(raw, i18n.getLocale())
}

export function tTag(raw) {
  return rawTTag(raw, i18n.getLocale())
}

export function formatNumber(n, opts) {
  return i18n.formatNumber(n, opts)
}

export function formatMonthDayWeekday(iso) {
  return i18n.formatMonthDayWeekday(iso)
}

export function formatYearMonth(y, m) {
  return i18n.formatYearMonth(y, m)
}

export function formatYearLabel(y) {
  return i18n.formatYearLabel(y)
}

export function formatMonthShort(m) {
  return i18n.formatMonthShort(m)
}

export function formatShortDateBadge(iso) {
  return i18n.formatShortDateBadge(iso)
}

export function formatRelativeTime(isoOrDate) {
  return i18n.formatRelativeTime(isoOrDate)
}

export function setRendererLang(pref, systemLocale) {
  const prevLocale = i18n.getLocale()
  const state = i18n.setLang(pref, systemLocale)
  applyLocaleAttributes(state.locale, state.pref)
  if (typeof document !== 'undefined') {
    applyDomI18n(document)
  }
  if (prevLocale !== state.locale || true) {
    for (const cb of [...listeners]) {
      try {
        cb(state)
      } catch {
        /* ignore subscriber error */
      }
    }
  }
  return state
}

export function onLocaleChange(cb) {
  if (typeof cb === 'function') listeners.add(cb)
  return () => listeners.delete(cb)
}

export function applyLocaleAttributes(locale = i18n.getLocale(), pref = i18n.getPref()) {
  if (typeof document === 'undefined') return
  const docEl = document.documentElement
  if (docEl) {
    docEl.lang = locale
    docEl.dataset.lang = locale
    docEl.dataset.langPref = pref
  }
  if (document.body) {
    document.body.dataset.lang = locale
    document.body.dataset.langPref = pref
  }
}

export function applyDomI18n(root = document) {
  if (!root || !root.querySelectorAll) return
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n
    if (!key) return
    el.textContent = t(key)
  })
  root.querySelectorAll('[data-i18n-html]').forEach((el) => {
    const key = el.dataset.i18nHtml
    if (!key) return
    el.innerHTML = t(key)
  })
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder
    if (!key) return
    el.setAttribute('placeholder', t(key))
  })
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle
    if (!key) return
    el.setAttribute('title', t(key))
  })
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const key = el.dataset.i18nAria
    if (!key) return
    el.setAttribute('aria-label', t(key))
  })
  root.querySelectorAll('[data-i18n-tip]').forEach((el) => {
    const key = el.dataset.i18nTip
    if (!key) return
    el.setAttribute('data-tip', t(key))
  })
}

export default i18n
