// ============================================================================
// src/shared/i18n/core.js —— Shared BCP-47 + Intl internationalization engine
// ============================================================================

export const SUPPORTED_LOCALES = ['zh-CN', 'en-US']
export const LOCALE_PREFS = ['system', 'zh-CN', 'en-US']
export const DEFAULT_LOCALE = 'zh-CN'

/**
 * Normalize a persisted UI language preference into one of
 * 'system' | 'zh-CN' | 'en-US'.
 */
export function normalizeLangPref(pref) {
  const s = String(pref || '').trim()
  if (s === 'zh-CN' || s === 'en-US' || s === 'system') return s
  const low = s.toLowerCase()
  if (!low || low === 'system' || low === 'auto') return 'system'
  if (low.startsWith('zh')) return 'zh-CN'
  if (low.startsWith('en')) return 'en-US'
  return 'system'
}

/**
 * Resolve effective BCP-47 locale ('zh-CN' | 'en-US') from preference + OS locale.
 */
export function resolveLocale(pref, systemLocale) {
  const p = normalizeLangPref(pref)
  if (p !== 'system') return p
  const sys = String(systemLocale || '').trim().toLowerCase()
  if (sys.startsWith('zh')) return 'zh-CN'
  if (!sys) return DEFAULT_LOCALE
  return 'en-US'
}

function lookupKey(dict, key) {
  if (!dict || !key) return undefined
  if (Object.prototype.hasOwnProperty.call(dict, key)) return dict[key]
  const parts = String(key).split('.')
  let cur = dict
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined
    }
    cur = cur[part]
  }
  return typeof cur === 'string' ? cur : undefined
}

function interpolate(template, vars) {
  if (typeof template !== 'string') return ''
  if (!vars || typeof vars !== 'object') return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return m
    const val = vars[name]
    return val == null ? '' : String(val)
  })
}

/**
 * Create an isolated i18n instance backed by bundled dictionaries and native Intl APIs.
 */
export function createI18n(options = {}) {
  const dictionaries = options.dictionaries || {}
  const fallbackLocale = options.fallbackLocale || DEFAULT_LOCALE
  let getSystemLocale =
    typeof options.getSystemLocale === 'function'
      ? options.getSystemLocale
      : () => (typeof navigator !== 'undefined' ? navigator.language : fallbackLocale)

  let pref = normalizeLangPref(options.initialPref || 'system')
  let systemLocale = String(options.systemLocale || getSystemLocale() || fallbackLocale)
  let locale = resolveLocale(pref, systemLocale)

  const pluralCache = new Map()
  const numberCache = new Map()

  function getPluralRules(loc) {
    if (!pluralCache.has(loc)) {
      try {
        pluralCache.set(loc, new Intl.PluralRules(loc))
      } catch {
        pluralCache.set(loc, null)
      }
    }
    return pluralCache.get(loc)
  }

  function getNumberFormatter(loc) {
    if (!numberCache.has(loc)) {
      try {
        numberCache.set(loc, new Intl.NumberFormat(loc))
      } catch {
        numberCache.set(loc, null)
      }
    }
    return numberCache.get(loc)
  }

  function t(key, vars) {
    const activeDict = dictionaries[locale]
    const fallbackDict = dictionaries[fallbackLocale]
    let raw = lookupKey(activeDict, key)
    if (raw === undefined) raw = lookupKey(fallbackDict, key)
    if (raw === undefined) return String(key)
    return interpolate(raw, vars)
  }

  function tp(baseKey, count, vars = {}) {
    const n = Number(count) || 0
    const pr = getPluralRules(locale)
    const cat = pr ? pr.select(n) : n === 1 ? 'one' : 'other'
    const mergedVars = Object.assign({}, vars, { n, count: n })
    const exactZero = n === 0 ? lookupKey(dictionaries[locale], `${baseKey}.zero`) : undefined
    if (exactZero !== undefined) return interpolate(exactZero, mergedVars)
    const catStr = lookupKey(dictionaries[locale], `${baseKey}.${cat}`)
    if (catStr !== undefined) return interpolate(catStr, mergedVars)
    const otherStr = lookupKey(dictionaries[locale], `${baseKey}.other`)
    if (otherStr !== undefined) return interpolate(otherStr, mergedVars)
    return t(baseKey, mergedVars)
  }

  function setLang(nextPref, nextSystemLocale) {
    if (nextSystemLocale) systemLocale = String(nextSystemLocale)
    else systemLocale = String(getSystemLocale() || systemLocale || fallbackLocale)
    pref = normalizeLangPref(nextPref)
    locale = resolveLocale(pref, systemLocale)
    return { pref, locale, systemLocale }
  }

  function setSystemLocale(nextSystemLocale) {
    if (!nextSystemLocale) return { pref, locale, systemLocale }
    systemLocale = String(nextSystemLocale)
    locale = resolveLocale(pref, systemLocale)
    return { pref, locale, systemLocale }
  }

  function formatNumber(n, fmtOpts) {
    const val = Number(n)
    if (!Number.isFinite(val)) return String(n ?? '')
    if (!fmtOpts) {
      const nf = getNumberFormatter(locale)
      return nf ? nf.format(val) : String(val)
    }
    try {
      return new Intl.NumberFormat(locale, fmtOpts).format(val)
    } catch {
      return String(val)
    }
  }

  function formatWeekdayShort(dateObj) {
    try {
      return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(dateObj)
    } catch {
      return ''
    }
  }

  function formatMonthDayWeekday(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''))
    if (!m) return String(isoDate || '')
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    if (locale === 'zh-CN') {
      const wks = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
      return `${Number(m[2])}月${Number(m[3])}日 ${wks[d.getDay()]}`
    }
    try {
      return new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        weekday: 'short'
      }).format(d)
    } catch {
      return isoDate
    }
  }

  function formatYearMonth(year, month1Based) {
    if (locale === 'zh-CN') return `${year}年 ${month1Based}月`
    try {
      const d = new Date(year, month1Based - 1, 1)
      return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(d)
    } catch {
      return `${year}-${String(month1Based).padStart(2, '0')}`
    }
  }

  function formatYearLabel(year) {
    if (locale === 'zh-CN') return `${year} 年`
    return String(year)
  }

  function formatMonthShort(month1Based) {
    if (locale === 'zh-CN') return `${month1Based}月`
    try {
      const d = new Date(2024, month1Based - 1, 1)
      return new Intl.DateTimeFormat(locale, { month: 'short' }).format(d)
    } catch {
      return String(month1Based)
    }
  }

  function formatShortDateBadge(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''))
    if (!m) return { label: String(isoDate || ''), year: '', mmdd: String(isoDate || '') }
    const y = Number(m[1])
    const mo = Number(m[2])
    const da = Number(m[3])
    const d = new Date(y, mo - 1, da)
    const mm = m[2]
    const dd = m[3]
    if (locale === 'zh-CN') {
      const wk = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()]
      return {
        label: `${mm}-${dd}（周${wk}）`,
        year: `${y} 年`,
        mmdd: `${mm}-${dd}`
      }
    }
    try {
      const md = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(d)
      const wk = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d)
      return {
        label: `${md} (${wk})`,
        year: String(y),
        mmdd: `${mm}-${dd}`
      }
    } catch {
      return { label: `${mm}-${dd}`, year: String(y), mmdd: `${mm}-${dd}` }
    }
  }

  function formatRelativeTime(isoOrDate) {
    if (!isoOrDate) return ''
    const ts = Date.parse(String(isoOrDate).replace(' ', 'T'))
    if (Number.isNaN(ts)) return String(isoOrDate).slice(0, 10)
    const diff = Date.now() - ts
    if (diff < 60 * 1000) return t('common.justNow')
    try {
      const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
      if (diff < 3600 * 1000) return rtf.format(-Math.floor(diff / 60000), 'minute')
      if (diff < 86400 * 1000) return rtf.format(-Math.floor(diff / 3600000), 'hour')
      if (diff < 7 * 86400 * 1000) return rtf.format(-Math.floor(diff / 86400000), 'day')
    } catch {
      /* fallback below */
    }
    return String(isoOrDate).slice(0, 10)
  }

  return {
    get pref() {
      return pref
    },
    get locale() {
      return locale
    },
    get systemLocale() {
      return systemLocale
    },
    getPref: () => pref,
    getLocale: () => locale,
    setLang,
    setSystemLocale,
    t,
    tp,
    formatNumber,
    formatWeekdayShort,
    formatMonthDayWeekday,
    formatYearMonth,
    formatYearLabel,
    formatMonthShort,
    formatShortDateBadge,
    formatRelativeTime
  }
}
