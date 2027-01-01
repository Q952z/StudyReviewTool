// ============================================================================
// src/renderer/src/modules/features/categories.js
// 分类/标签管理、dictOverlay 自定义排序、#cat-popover 级联浮层与设置页主从双栏
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { setSelectCreateHandler, closeAllDropdowns, closeDatePicker, notifyFloatingOpen } from '../../ui.js'
import { t, tCategory, tTag, isEnglish, untranslateCategory, untranslateTag } from '../../i18n.js'
import { $, isImeCooling, escapeHtml, setStatus, showHud, confirmDialog, bindTwoStepConfirm } from '../core/domUtils.js'
import { icon } from '../../icons.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'

export function createCategoriesModule(ctx) {

// 开源版分类完全由数据库驱动（首次冷启动在 db.js 一次性写入 4 个通用大类，用户删改永不复生）
const PRESET_CATEGORY_TAGS = {}

const OPS_ROADMAP_CATEGORY = ''

const OPS_ROADMAP_DEFAULT_ORDER = []

let allSavedTags = []

let allTagRows = []

let allDbCategories = []

let categoryCandidates = []

let categoryBaseOrder = []

let lastTagBaseOrder = []

const metaUsage = { category: new Map(), tag: new Map() }

const metaUsageDetail = { category: new Map(), tag: new Map() }

const metaUsageDetailLow = { category: new Map(), tag: new Map() }

async function refreshMetaUsage(kind) {
  try {
    const rows = (await ctx.invoke('metaUsage', kind)) || []
    const m = new Map()
    const d = new Map()
    const dl = new Map()
    for (const r of rows) {
      const name = String(r.name || '').trim()
      if (!name) continue
      const useCount = Number(r.useCount) || 0
      const hasRec = r.recordCount !== undefined && r.recordCount !== null
      const recordCount = hasRec ? (Number(r.recordCount) || 0) : useCount
      const lastUsedAt = String(r.lastUsedAt || '').trim()
      const byCategory = r.byCategory && typeof r.byCategory === 'object' ? r.byCategory : null
      const score = Math.max(recordCount, useCount)
      const low = name.toLowerCase()
      const entry = { name, useCount, recordCount, lastUsedAt, byCategory }
      m.set(name, score)
      m.set(low, Math.max(m.get(low) || 0, score))
      d.set(name, entry)
      dl.set(low, entry)
    }
    metaUsage[kind] = m
    metaUsageDetail[kind] = d
    metaUsageDetailLow[kind] = dl
  } catch {
    /* 读不到频次 → 按原顺序展示 */
  }
}

function getDictUsageStat(kind, name, cat = '') {
  const mapKey = kind === 'cat' ? 'category' : 'tag'
  const clean = String(name || '').trim()
  const entry = metaUsageDetail[mapKey].get(clean) || metaUsageDetailLow[mapKey].get(clean.toLowerCase())
  if (!entry) return { recordCount: 0, useCount: 0, lastUsedAt: '' }
  if (kind === 'tag' && cat && entry.byCategory) {
    const catClean = String(cat).trim()
    let sub = entry.byCategory[catClean]
    if (!sub) {
      const catLow = catClean.toLowerCase()
      for (const [k, v] of Object.entries(entry.byCategory)) {
        if (String(k).trim().toLowerCase() === catLow) { sub = v; break }
      }
    }
    if (sub) {
      return {
        recordCount: Number(sub.recordCount) || 0,
        useCount: Number(entry.useCount) || 0,
        lastUsedAt: String(sub.lastUsedAt || entry.lastUsedAt || '')
      }
    }
  }
  return {
    recordCount: Number(entry.recordCount) || 0,
    useCount: Number(entry.useCount) || 0,
    lastUsedAt: String(entry.lastUsedAt || '')
  }
}

function sortDictByRealUsage(list, kind, activeCat = '') {
  return list
    .map((name, idx) => ({ name, idx, ...getDictUsageStat(kind, name, activeCat) }))
    .sort(
      (a, b) =>
        (b.recordCount - a.recordCount) ||
        String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')) ||
        (b.useCount - a.useCount) ||
        (a.idx - b.idx)
    )
}

function sortByUsage(list, map) {
  if (!map || map.size === 0) return list
  return list
    .map((name, i) => ({ name: name, i: i, c: map.get(name) || map.get(String(name || '').toLowerCase()) || 0 }))
    .sort((a, b) => (b.c - a.c) || (a.i - b.i))
    .map((x) => x.name)
}

async function bumpMeta(kind, name) {
  const n = String(name || '').trim()
  if (!n) return
  try {
    await ctx.invoke('bumpMetaUsage', kind, n)
    await refreshMetaUsage(kind)
  } catch {
    /* 忽略 */
  }
}

const NEW_OPTION = '__new__'

const NONE_OPTION = '__none__'

const manualMeta = { category: '', tag: '' }

async function refreshSaveTagSuggestions() {
  await refreshMetaUsage('tag')   // v76.51：标签频次（下拉自适应排序）
  try {
    const tags = (await ctx.invoke('listTags')) || []
    allTagRows = tags
    allSavedTags = tags.map((t) => t.tag).filter(Boolean)
  } catch {
    // 读不到标签不影响使用：分类没有历史标签时会直接跳过第二步
    allTagRows = []
    allSavedTags = []
  }
}

function bindDdCreateHandlers() {
  const isCat = (id) => /-cat-|-category/.test(id)
  const parentOf = (id) => {
    if (id === 'save-tag') return manualMeta.category
    if (id === 'edit-tag-select') return ctx.pendingCat.category
    if (id === 'batch-tag-select') return ctx.batchCatState.category
    return ''
  }
  for (const sel of document.querySelectorAll('select')) {
    const id = sel.id || ''
    if (!/^(save|edit|batch)-(cat|tag)/.test(id)) continue
    setSelectCreateHandler(sel, async (name) => {
      if (isCat(id)) {
        const r = dictAddCategory(name)
        if (r.ok) dictToast(t('dict.addedToast', { name: tCategory(name) }))
      } else {
        const cat = parentOf(id)
        if (!cat) {
          dictToast(t('dict.selectCatFirst'))
          return
        }
        const r = dictAddTag(cat, name)
        if (r.ok) dictToast(t('dict.addedToast', { name: tTag(name) }))
      }
      await refreshDictState()
    })
  }
}

async function refreshCategoryCandidates() {
  let dbCats = []
  try {
    dbCats = ((await ctx.invoke('listCategoryNames')) || []).map((c) => String(c || '').trim()).filter(Boolean)
  } catch {
    /* 拉不到就沿用上次的库中分类 */
  }
  if (dbCats.length) allDbCategories = dbCats
  ensureDictOverlay()
  // 基础顺序 = 默认顺序（预设大类 + 库中分类 + 字典新增，按中文排序；字典删除的已剔除）
  const base = dictMergeCategories(Object.keys(PRESET_CATEGORY_TAGS), allDbCategories, dictOverlay.cats, dictOverlay.hiddenCats)
  // v76.51：再按「被选频次降序」稳定重排 —— 常选的浮到最上面，没选过的保持上面的默认顺序
  await refreshMetaUsage('category')
  categoryBaseOrder = base
  const usageSorted = sortByUsage(base, metaUsage.category)
  categoryCandidates = applyCustomNameOrder(usageSorted, dictOverlay.catOrder || [])
}

const DICT_LS_KEY = 'srt_dict_overlay_v1'

const DICT_TOAST_MS = 1000

let dictOverlay = { cats: [], hiddenCats: [], tags: {}, hiddenTags: {}, catOrder: [], tagOrder: {}, updatedAt: 0 }

let dictOverlayLoaded = false

function ensureDictOverlay() {
  if (dictOverlayLoaded) return
  loadDictOverlay()
  dictOverlayLoaded = true
}

function normalizeDictOverlayShape(o) {
  const arr = (v) => {
    const out = []
    const seenLow = new Set()
    for (const item of Array.isArray(v) ? v : []) {
      const s = String(item || '').trim()
      if (!s) continue
      const low = s.toLowerCase()
      if (seenLow.has(low)) continue
      seenLow.add(low)
      out.push(s)
    }
    return out
  }
  const normMap = (v) => {
    const out = {}
    if (!v || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [k, list] of Object.entries(v)) {
      const ck = String(k || '').trim()
      if (!ck) continue
      const vals = arr(list)
      if (vals.length) out[ck] = vals
    }
    return out
  }
  return {
    cats: arr(o?.cats),
    hiddenCats: arr(o?.hiddenCats),
    tags: normMap(o?.tags),
    hiddenTags: normMap(o?.hiddenTags),
    catOrder: arr(o?.catOrder),
    tagOrder: normMap(o?.tagOrder),
    updatedAt: Number(o?.updatedAt) || 0
  }
}

function mergeDictOverlayInMemory(remoteRaw) {
  if (!remoteRaw) return false
  try {
    const parsed = typeof remoteRaw === 'string' ? JSON.parse(remoteRaw) : remoteRaw
    if (!parsed || typeof parsed !== 'object') return false
    const rem = normalizeDictOverlayShape(parsed)
    const cur = normalizeDictOverlayShape(dictOverlay)
    const curEmpty =
      !cur.cats.length &&
      !cur.hiddenCats.length &&
      !Object.keys(cur.tags).length &&
      !Object.keys(cur.hiddenTags).length &&
      !cur.catOrder.length &&
      !Object.keys(cur.tagOrder).length
    // v1.0：SQLite 端带更新时间戳（或本地为空）时，严格以 SQLite 为权威源覆盖本地缓存，防止旧 localStorage 反写
    const remHasOrder = rem.catOrder.length > 0 || Object.keys(rem.tagOrder).length > 0
    if (curEmpty || (rem.updatedAt > 0 && rem.updatedAt > cur.updatedAt) || (cur.updatedAt === 0 && remHasOrder)) {
      dictOverlay = rem
      dictOverlayLoaded = true
      try { localStorage.setItem(DICT_LS_KEY, JSON.stringify(dictOverlay)) } catch {}
      return true
    }
    const mergeArr = (a, b) => {
      const out = []
      const seenLow = new Set()
      for (const s of [...(a || []), ...(b || [])]) {
        const clean = String(s || '').trim()
        if (!clean) continue
        const low = clean.toLowerCase()
        if (seenLow.has(low)) continue
        seenLow.add(low)
        out.push(clean)
      }
      return out
    }
    const mergeMap = (a, b) => {
      const out = { ...a }
      for (const [k, v] of Object.entries(b || {})) out[k] = mergeArr(out[k], v)
      return out
    }
    dictOverlay = {
      cats: mergeArr(cur.cats, rem.cats),
      hiddenCats: mergeArr(cur.hiddenCats, rem.hiddenCats),
      tags: mergeMap(cur.tags, rem.tags),
      hiddenTags: mergeMap(cur.hiddenTags, rem.hiddenTags),
      catOrder: mergeArr(cur.catOrder, rem.catOrder),
      tagOrder: mergeMap(cur.tagOrder, rem.tagOrder),
      updatedAt: Math.max(cur.updatedAt, rem.updatedAt)
    }
    dictOverlayLoaded = true
    try { localStorage.setItem(DICT_LS_KEY, JSON.stringify(dictOverlay)) } catch {}
    return true
  } catch {
    return false
  }
}

async function syncDictOverlayFromSettings() {
  ensureDictOverlay()
  try {
    const remote = await ctx.invoke('getSetting', 'dict_overlay_v1')
    if (remote) {
      mergeDictOverlayInMemory(remote)
    } else if (
      dictOverlay.cats.length ||
      dictOverlay.hiddenCats.length ||
      Object.keys(dictOverlay.tags).length ||
      Object.keys(dictOverlay.hiddenTags).length ||
      (dictOverlay.catOrder && dictOverlay.catOrder.length) ||
      Object.keys(dictOverlay.tagOrder || {}).length
    ) {
      // 首次把本地已有字典叠加回写一份进 SQLite，避免重装/换端丢失
      ctx.invoke('setSetting', 'dict_overlay_v1', JSON.stringify(dictOverlay)).catch(() => {})
    }
  } catch { /* 无网络或设置暂不可读时不阻断 */ }
}

function loadDictOverlay() {
  try {
    const raw = localStorage.getItem(DICT_LS_KEY)
    if (raw) {
      dictOverlay = normalizeDictOverlayShape(JSON.parse(raw) || {})
    }
  } catch {
    /* 字典损坏不影响使用：退回纯数据库事实 */
  }
  return dictOverlay
}

function persistDictOverlayToDb() {
  try {
    if (typeof ctx.invoke === 'function') {
      ctx.invoke('setSetting', 'dict_overlay_v1', JSON.stringify(dictOverlay)).catch(() => {})
    }
  } catch { /* 忽略 */ }
}

function saveDictOverlay() {
  dictOverlay.updatedAt = Date.now()
  try {
    localStorage.setItem(DICT_LS_KEY, JSON.stringify(dictOverlay))
  } catch {
    /* 写不进就只在本次会话生效，不阻断操作 */
  }
  if (typeof persistDictOverlayToDb === 'function') persistDictOverlayToDb()
}

function pickCanonicalDictName(variants, kind, activeCat = '') {
  let best = ''
  let bestRec = -1
  let bestUse = -1
  let bestUpper = false
  for (const name of variants) {
    const st = getDictUsageStat(kind, name, activeCat)
    const hasUpper = /[A-Z]/.test(name)
    if (
      st.recordCount > bestRec ||
      (st.recordCount === bestRec && st.useCount > bestUse) ||
      (st.recordCount === bestRec && st.useCount === bestUse && hasUpper && !bestUpper) ||
      (st.recordCount === bestRec && st.useCount === bestUse && hasUpper === bestUpper && (!best || name.localeCompare(best, 'zh') < 0))
    ) {
      best = name
      bestRec = st.recordCount
      bestUse = st.useCount
      bestUpper = hasUpper
    }
  }
  return best
}

function dictMergeCategories(presetKeys, dbCats, added, hidden) {
  const dropLow = new Set((hidden || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
  const buckets = new Map()
  for (const c of [].concat(presetKeys || [], dbCats || [], added || [])) {
    const n = String(c || '').trim()
    if (!n) continue
    const low = n.toLowerCase()
    if (dropLow.has(low)) continue
    let list = buckets.get(low)
    if (!list) { list = []; buckets.set(low, list) }
    if (!list.includes(n)) list.push(n)
  }
  const out = []
  for (const list of buckets.values()) {
    const best = list.length === 1 ? list[0] : pickCanonicalDictName(list, 'cat')
    if (best) out.push(best)
  }
  return out.sort((a, b) => a.localeCompare(b, 'zh'))
}

function dictMergeTags(base, added, hidden, activeCat = '') {
  const dropLow = new Set((hidden || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
  const buckets = new Map()
  const orderLow = []
  for (const t of [].concat(base || [], added || [])) {
    const n = String(t || '').trim()
    if (!n) continue
    const low = n.toLowerCase()
    if (dropLow.has(low)) continue
    let list = buckets.get(low)
    if (!list) {
      list = []
      buckets.set(low, list)
      orderLow.push(low)
    }
    if (!list.includes(n)) list.push(n)
  }
  const out = []
  for (const low of orderLow) {
    const list = buckets.get(low)
    const best = list.length === 1 ? list[0] : pickCanonicalDictName(list, 'tag', activeCat)
    if (best) out.push(best)
  }
  return out
}

function applyCustomNameOrder(names, customOrder) {
  if (!Array.isArray(names) || names.length <= 1) return Array.isArray(names) ? names.slice() : []
  if (!Array.isArray(customOrder) || customOrder.length === 0) return names.slice()
  const rank = new Map()
  customOrder.forEach((n, idx) => {
    const low = String(n || '').trim().toLowerCase()
    if (low && !rank.has(low)) rank.set(low, idx)
  })
  return names
    .map((name, idx) => ({
      name,
      idx,
      rank: rank.has(String(name || '').trim().toLowerCase())
        ? rank.get(String(name || '').trim().toLowerCase())
        : Number.MAX_SAFE_INTEGER
    }))
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map((x) => x.name)
}

function dictCategories() {
  ensureDictOverlay()
  return dictMergeCategories(Object.keys(PRESET_CATEGORY_TAGS), allDbCategories, dictOverlay.cats, dictOverlay.hiddenCats)
}

function dictTagsOfCategory(cat) {
  const c = String(cat || '').trim()
  if (!c) return []
  ensureDictOverlay()
  const cLow = c.toLowerCase()
  const base = []
  const push = (t) => {
    const n = String(t || '').trim()
    if (n && n.toLowerCase() !== cLow) base.push(n)
  }
  for (const t of PRESET_CATEGORY_TAGS[c] || []) push(t)
  for (const r of allTagRows) {
    if (String(r.category || '').trim().toLowerCase() === cLow) push(r.tag)
  }
  return dictMergeTags(base, dictOverlay.tags[c] || [], dictOverlay.hiddenTags[c] || [], c)
}

function getCategoryCustomTagOrder(cat) {
  ensureDictOverlay()
  const c = String(cat || '').trim()
  if (!c) return []
  const custom = Array.isArray(dictOverlay.tagOrder && dictOverlay.tagOrder[c]) ? dictOverlay.tagOrder[c] : []
  const out = []
  const seenLow = new Set()
  const add = (t) => {
    const n = String(t || '').trim()
    if (!n) return
    const low = n.toLowerCase()
    if (seenLow.has(low)) return
    seenLow.add(low)
    out.push(n)
  }
  for (const t of custom) add(t)
  if (OPS_ROADMAP_CATEGORY && c === OPS_ROADMAP_CATEGORY) {
    for (const t of OPS_ROADMAP_DEFAULT_ORDER) add(t)
  }
  return out
}

function getOpsRoadmapOrder() {
  return getCategoryCustomTagOrder(OPS_ROADMAP_CATEGORY)
}

function getOpsTagSet(extraRecords = null) {
  const set = new Set()
  const add = (v) => {
    const low = String(v || '').trim().toLowerCase()
    if (low) set.add(low)
  }
  if (!OPS_ROADMAP_CATEGORY) return set
  for (const t of getOpsRoadmapOrder()) add(t)
  for (const t of dictTagsOfCategory(OPS_ROADMAP_CATEGORY)) add(t)
  for (const r of allTagRows || []) {
    if (String(r.category || '').trim() === OPS_ROADMAP_CATEGORY && r.tag) add(r.tag)
  }
  if (Array.isArray(extraRecords)) {
    const walkPts = (nodes) => {
      for (const n of nodes || []) {
        if (String(n.category || '').trim() === OPS_ROADMAP_CATEGORY && n.tag) add(n.tag)
        walkPts(n.children)
      }
    }
    for (const r of extraRecords) {
      if (String(r.manual_category || '').trim() === OPS_ROADMAP_CATEGORY && r.manual_tag) {
        add(r.manual_tag)
      }
      if (Array.isArray(r.points) && r.points.length) walkPts(r.points)
    }
  }
  return set
}

function sortOpsRoadmapFirst(items, mode = 'history', extraRecords = null, activeCat = '') {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items.slice() : []
  ensureDictOverlay()
  if (mode === 'cat') {
    const catOrder = Array.isArray(dictOverlay.catOrder) ? dictOverlay.catOrder : []
    const catRank = new Map()
    catOrder.forEach((n, idx) => {
      const low = String(n || '').trim().toLowerCase()
      if (low && !catRank.has(low)) catRank.set(low, idx)
    })
    return items.slice().sort((a, b) => {
      if (catRank.size > 0) {
        const ra = catRank.has(a.name.toLowerCase()) ? catRank.get(a.name.toLowerCase()) : Number.MAX_SAFE_INTEGER
        const rb = catRank.has(b.name.toLowerCase()) ? catRank.get(b.name.toLowerCase()) : Number.MAX_SAFE_INTEGER
        if (ra !== rb) return ra - rb
      }
      const aOps = OPS_ROADMAP_CATEGORY && a.name === OPS_ROADMAP_CATEGORY ? 0 : 1
      const bOps = OPS_ROADMAP_CATEGORY && b.name === OPS_ROADMAP_CATEGORY ? 0 : 1
      if (aOps !== bOps) return aOps - bOps
      return (
        (b.recordCount - a.recordCount) ||
        String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')) ||
        (b.useCount - a.useCount) ||
        (a.idx - b.idx)
      )
    })
  }

  if (mode === 'ops-tags' || mode === 'cat-tags') {
    const targetCat = activeCat || OPS_ROADMAP_CATEGORY
    const seq = getCategoryCustomTagOrder(targetCat)
    const rankMap = new Map()
    seq.forEach((name, idx) => rankMap.set(name.toLowerCase(), idx))
    return items.slice().sort((a, b) => {
      const ra = rankMap.has(a.name.toLowerCase()) ? rankMap.get(a.name.toLowerCase()) : Number.MAX_SAFE_INTEGER
      const rb = rankMap.has(b.name.toLowerCase()) ? rankMap.get(b.name.toLowerCase()) : Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return (
        (b.recordCount - a.recordCount) ||
        String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')) ||
        (b.useCount - a.useCount) ||
        (a.idx - b.idx)
      )
    })
  }

  // v1.0：历史回顾标签栏统一支持用户全部分类 catOrder + 类内 tagOrder（未拖拽时兼容默认路线置顶）
  const hasCustomCatOrder = Array.isArray(dictOverlay.catOrder) && dictOverlay.catOrder.length > 0
  const hasCustomTagOrders = dictOverlay.tagOrder && Object.keys(dictOverlay.tagOrder).length > 0
  if (hasCustomCatOrder || hasCustomTagOrders) {
    const orderedCats = sortOpsRoadmapFirst(sortDictByRealUsage(dictCategories(), 'cat'), 'cat').map((x) => x.name)
    const globalRank = new Map()
    let cursor = 0
    for (const c of orderedCats) {
      const customSeq = getCategoryCustomTagOrder(c)
      const isOpsCat = Boolean(OPS_ROADMAP_CATEGORY) && c === OPS_ROADMAP_CATEGORY
      const hasExplicitCatRank = hasCustomCatOrder && dictOverlay.catOrder.some((x) => x.toLowerCase() === c.toLowerCase())
      if (customSeq.length > 0 || isOpsCat || hasExplicitCatRank) {
        const catTags = dictTagsOfCategory(c)
        const orderedCatTags = customSeq.length > 0 ? applyCustomNameOrder(catTags, customSeq) : catTags
        for (const tName of customSeq) {
          const low = tName.toLowerCase()
          if (!globalRank.has(low)) globalRank.set(low, cursor++)
        }
        for (const tName of orderedCatTags) {
          const low = tName.toLowerCase()
          if (!globalRank.has(low)) globalRank.set(low, cursor++)
        }
        if (hasExplicitCatRank && !globalRank.has(c.toLowerCase())) {
          globalRank.set(c.toLowerCase(), cursor++)
        }
      }
    }
    if (globalRank.size > 0) {
      return items.slice().sort((a, b) => {
        const aName = String(a[0] || '').slice(String(a[0] || '').indexOf(':') + 1)
        const bName = String(b[0] || '').slice(String(b[0] || '').indexOf(':') + 1)
        const ra = globalRank.has(aName.toLowerCase()) ? globalRank.get(aName.toLowerCase()) : Number.MAX_SAFE_INTEGER
        const rb = globalRank.has(bName.toLowerCase()) ? globalRank.get(bName.toLowerCase()) : Number.MAX_SAFE_INTEGER
        if (ra !== rb) return ra - rb
        return (b[1] - a[1]) || aName.localeCompare(bName, 'zh')
      })
    }
  }

  const roadmap = getOpsRoadmapOrder()
  const rankMap = new Map()
  roadmap.forEach((name, idx) => rankMap.set(name.toLowerCase(), idx))
  const opsSet = getOpsTagSet(extraRecords)
  return items.slice().sort((a, b) => {
    const aName = String(a[0] || '').slice(String(a[0] || '').indexOf(':') + 1)
    const bName = String(b[0] || '').slice(String(b[0] || '').indexOf(':') + 1)
    const aLow = aName.toLowerCase()
    const bLow = bName.toLowerCase()
    const aIsOps = opsSet.has(aLow)
    const bIsOps = opsSet.has(bLow)
    if (aIsOps !== bIsOps) return aIsOps ? -1 : 1
    if (aIsOps && bIsOps) {
      const ra = rankMap.has(aLow) ? rankMap.get(aLow) : Number.MAX_SAFE_INTEGER
      const rb = rankMap.has(bLow) ? rankMap.get(bLow) : Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return (b[1] - a[1]) || aName.localeCompare(bName, 'zh')
    }
    return (b[1] - a[1]) || aName.localeCompare(bName, 'zh')
  })
}

function commitDictReorder(kind, newOrder, category = '') {
  if (!Array.isArray(newOrder) || newOrder.length === 0) return false
  ensureDictOverlay()
  if (kind === 'cat') {
    dictOverlay.catOrder = newOrder.slice()
  } else {
    const c = String(category || dictActiveCat || '').trim()
    if (!c) return false
    if (!dictOverlay.tagOrder || typeof dictOverlay.tagOrder !== 'object') dictOverlay.tagOrder = {}
    dictOverlay.tagOrder[c] = newOrder.slice()
  }
  saveDictOverlay()
  const base = dictMergeCategories(Object.keys(PRESET_CATEGORY_TAGS), allDbCategories, dictOverlay.cats, dictOverlay.hiddenCats)
  categoryBaseOrder = base
  categoryCandidates = applyCustomNameOrder(sortByUsage(base, metaUsage.category), dictOverlay.catOrder || [])
  applyDictUiSync()
  if (kind === 'cat' && typeof ctx.loadQuickDirectCategoryOptions === 'function') {
    void ctx.loadQuickDirectCategoryOptions().catch(() => {})
  }
  return true
}

function dictMoveTagOrder(cat, tagName, delta) {
  const c = String(cat || '').trim()
  const n = String(tagName || '').trim()
  if (!c || !n || !delta) return false
  ensureDictOverlay()
  const current = sortOpsRoadmapFirst(
    sortDictByRealUsage(dictTagsOfCategory(c), 'tag', c),
    'cat-tags',
    null,
    c
  ).map((x) => x.name)
  const idx = current.findIndex((x) => x.toLowerCase() === n.toLowerCase())
  const nextIdx = idx + delta
  if (idx < 0 || nextIdx < 0 || nextIdx >= current.length) return false
  const swapped = current.slice()
  const tmp = swapped[idx]
  swapped[idx] = swapped[nextIdx]
  swapped[nextIdx] = tmp
  return commitDictReorder('tag', swapped, c)
}

function dictAddCategory(name) {
  ensureDictOverlay()
  const n = String(name || '').trim()
  if (!n) return { ok: false, reason: 'empty' }
  const low = n.toLowerCase()
  if (dictCategories().some((x) => x.toLowerCase() === low)) return { ok: false, reason: 'exists' }
  dictOverlay.cats.push(n)
  dictOverlay.hiddenCats = dictOverlay.hiddenCats.filter((x) => x.toLowerCase() !== low)
  dictActiveCat = n
  saveDictOverlay()
  return { ok: true }
}

function dictAddTag(cat, name) {
  ensureDictOverlay()
  const c = String(cat || '').trim()
  const n = String(name || '').trim()
  if (!c) return { ok: false, reason: 'nocat' }
  if (!n) return { ok: false, reason: 'empty' }
  const low = n.toLowerCase()
  if (dictTagsOfCategory(c).some((x) => x.toLowerCase() === low)) return { ok: false, reason: 'exists' }
  dictOverlay.tags[c] = [...(dictOverlay.tags[c] || []).filter((x) => x.toLowerCase() !== low), n]
  dictOverlay.hiddenTags[c] = (dictOverlay.hiddenTags[c] || []).filter((x) => x.toLowerCase() !== low)
  saveDictOverlay()
  return { ok: true }
}

function dictRemoveCategory(name) {
  ensureDictOverlay()
  const n = String(name || '').trim()
  if (!n) return
  const low = n.toLowerCase()
  dictOverlay.cats = dictOverlay.cats.filter((x) => x.toLowerCase() !== low)
  dictOverlay.catOrder = (dictOverlay.catOrder || []).filter((x) => x.toLowerCase() !== low)
  if (!dictOverlay.hiddenCats.some((x) => x.toLowerCase() === low)) dictOverlay.hiddenCats.push(n)
  delete dictOverlay.tags[n]
  delete dictOverlay.hiddenTags[n]
  if (dictOverlay.tagOrder) delete dictOverlay.tagOrder[n]
  if (dictActiveCat.toLowerCase() === low) dictActiveCat = ''
  saveDictOverlay()
}

function dictRemoveTag(cat, name) {
  ensureDictOverlay()
  const c = String(cat || '').trim()
  const n = String(name || '').trim()
  if (!c || !n) return
  const low = n.toLowerCase()
  dictOverlay.tags[c] = (dictOverlay.tags[c] || []).filter((x) => x.toLowerCase() !== low)
  if (dictOverlay.tagOrder && Array.isArray(dictOverlay.tagOrder[c])) {
    dictOverlay.tagOrder[c] = dictOverlay.tagOrder[c].filter((x) => x.toLowerCase() !== low)
  }
  if (!(dictOverlay.hiddenTags[c] || []).some((x) => x.toLowerCase() === low)) {
    dictOverlay.hiddenTags[c] = [...(dictOverlay.hiddenTags[c] || []), n]
  }
  saveDictOverlay()
}

async function dictApplyRename(kind, oldName, rawNew) {
  const next = String(rawNew || '').trim()
  if (!next || next === oldName) {
    dictRender()
    return { ok: false, reason: 'noop' }
  }
  ensureDictOverlay()
  const oldLow = oldName.toLowerCase()
  const nextLow = next.toLowerCase()
  const isCaseOnlyRename = oldLow === nextLow
  try {
    if (kind === 'cat') {
      const r = await ctx.invoke('renameCategory', { oldName, newName: next })
      const carriedTags = dictOverlay.tags[oldName] || []
      const carriedHidden = dictOverlay.hiddenTags[oldName] || []
      const carriedOrder = (dictOverlay.tagOrder && dictOverlay.tagOrder[oldName]) || []
      if (carriedTags.length) {
        dictOverlay.tags[next] = [...new Set([...(dictOverlay.tags[next] || []), ...carriedTags])]
      }
      if (carriedHidden.length) {
        dictOverlay.hiddenTags[next] = [...new Set([...(dictOverlay.hiddenTags[next] || []), ...carriedHidden])]
      }
      if (carriedOrder.length) {
        if (!dictOverlay.tagOrder) dictOverlay.tagOrder = {}
        dictOverlay.tagOrder[next] = carriedOrder.slice()
      }
      if (oldName !== next) {
        delete dictOverlay.tags[oldName]
        delete dictOverlay.hiddenTags[oldName]
        if (dictOverlay.tagOrder) delete dictOverlay.tagOrder[oldName]
      }
      dictOverlay.cats = dictOverlay.cats.filter((x) => x.toLowerCase() !== oldLow && x.toLowerCase() !== nextLow)
      dictOverlay.hiddenCats = dictOverlay.hiddenCats.filter((x) => x.toLowerCase() !== oldLow && x.toLowerCase() !== nextLow)
      if (Array.isArray(dictOverlay.catOrder) && dictOverlay.catOrder.length) {
        const replaced = dictOverlay.catOrder.map((x) => (x.toLowerCase() === oldLow ? next : x))
        dictOverlay.catOrder = normalizeDictOverlayShape({ catOrder: replaced }).catOrder
      }
      if (!isCaseOnlyRename && !dictOverlay.hiddenCats.some((x) => x.toLowerCase() === oldLow)) {
        dictOverlay.hiddenCats.push(oldName)
      }
      dictActiveCat = next
      saveDictOverlay()
      dictToast(
        typeof t === 'function'
          ? t('dict.renamedCatToast', { old: typeof tCategory === 'function' ? tCategory(oldName) : oldName, next: typeof tCategory === 'function' ? tCategory(next) : next, records: r.records, points: r.points, tags: r.tags })
          : `✅ 已改名「${oldName}」→「${next}」（同步 ${r.records} 条记录 / ${r.points} 个知识点 / ${r.tags} 个标签）`
      )
    } else {
      const c = dictActiveCat
      if (!c) return { ok: false, reason: 'nocat' }
      const r = await ctx.invoke('renameTag', { category: c, oldTag: oldName, newTag: next })
      const add = (dictOverlay.tags[c] || []).filter((x) => x.toLowerCase() !== oldLow && x.toLowerCase() !== nextLow)
      const hide = (dictOverlay.hiddenTags[c] || []).filter((x) => x.toLowerCase() !== oldLow && x.toLowerCase() !== nextLow)
      if (!isCaseOnlyRename && !hide.some((x) => x.toLowerCase() === oldLow)) hide.push(oldName)
      dictOverlay.tags[c] = [...add, next]
      dictOverlay.hiddenTags[c] = hide
      if (dictOverlay.tagOrder && Array.isArray(dictOverlay.tagOrder[c])) {
        const replaced = dictOverlay.tagOrder[c].map((x) => (x.toLowerCase() === oldLow ? next : x))
        dictOverlay.tagOrder[c] = normalizeDictOverlayShape({ catOrder: replaced }).catOrder
      }
      saveDictOverlay()
      dictToast(
        typeof t === 'function'
          ? t('dict.renamedTagToast', { old: typeof tTag === 'function' ? tTag(oldName) : oldName, next: typeof tTag === 'function' ? tTag(next) : next, records: r.records, points: r.points })
          : `✅ 已改名「${oldName}」→「${next}」（同步 ${r.records} 条记录 / ${r.points} 个知识点）`
      )
    }
    await refreshAfterMetaRename()
    return { ok: true }
  } catch (err) {
    const errMsg = (err && err.message) || err
    dictToast(typeof t === 'function' ? t('dict.renameFailedToast', { msg: errMsg }) : `❌ 改名失败：${errMsg}`)
    dictRender()
    return { ok: false, reason: 'failed' }
  }
}

const DEVOPS_TAG_ROADMAP = []

function devopsTagRank(name) {
  const s = String(name || '').trim().toLowerCase().replace(/\s+/g, '')
  if (!s) return 999
  for (let i = 0; i < DEVOPS_TAG_ROADMAP.length; i++) {
    for (const key of DEVOPS_TAG_ROADMAP[i]) {
      if (s === key) return i + 1
    }
  }
  for (let i = 0; i < DEVOPS_TAG_ROADMAP.length; i++) {
    for (const key of DEVOPS_TAG_ROADMAP[i]) {
      if (key === 'java' && s.includes('javascript')) continue
      if (s.includes(key)) return i + 1
    }
  }
  return 999
}

function tagsOfCategory(cat) {
  const c = String(cat || '').trim()
  if (!c) return []
  // v76.72 + v1.0：统一走配置字典并优先遵循用户拖拽顺序（tagOrder），未自定义时沿用默认排序
  ensureDictOverlay()
  const tagBase = dictTagsOfCategory(c)
  lastTagBaseOrder = tagBase
  let fallbackSorted
  if (OPS_ROADMAP_CATEGORY && c === OPS_ROADMAP_CATEGORY) {
    fallbackSorted = tagBase.slice().sort((a, b) => {
      const ra = devopsTagRank(a)
      const rb = devopsTagRank(b)
      if (ra !== rb) return ra - rb
      return String(a).localeCompare(String(b), 'zh')
    })
  } else {
    fallbackSorted = sortByUsage(tagBase, metaUsage.tag)
  }
  const explicitCustom = Array.isArray(dictOverlay.tagOrder && dictOverlay.tagOrder[c]) ? dictOverlay.tagOrder[c] : []
  return explicitCustom.length > 0 ? applyCustomNameOrder(fallbackSorted, explicitCustom) : fallbackSorted
}

function fillStepSelect(selectEl, options, current, withNone = false, labelFn = (v) => v) {
  selectEl.innerHTML = ''
  const add = (value, label) => {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    selectEl.appendChild(o)
  }
  add('', t('common.selectPlaceholder'))
  for (const v of options) add(v, labelFn(v))
  if (withNone) add(NONE_OPTION, t('today.selectNoneTag'))
  add(NEW_OPTION, t('today.selectNewItem'))
  selectEl.value = options.includes(current) ? current : ''
  return selectEl.value
}

function toggleNewInput(inputSel, showIt) {
  const el = $(inputSel)
  el.classList.toggle('hidden', !showIt)
  if (showIt) {
    el.value = ''
    el.focus()
  }
}

function bindNewInput(inputSel, onDone) {
  const el = $(inputSel)
  const commit = () => {
    const v = el.value.trim()
    if (!v) return
    el.classList.add('hidden')
    onDone(v)
  }
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (isImeCooling(e)) return
      e.preventDefault()
      commit()
    } else if (e.key === 'Escape') {
      el.classList.add('hidden')
      el.value = ''
    }
  })
  el.addEventListener('blur', () => {
    if (el.value.trim()) commit()
  })
}

let catPopEl = null

let catSubPopEl = null

let catPopHoverTimer = null

let catPopSubCloseTimer = null

let catPopDrillCat = ''

let catPopBoundGlobal = false

let catPopCtx = null

function getCatPopAnchor() {
  return (catPopCtx && catPopCtx.anchorEl) || $('#btn-toggle-save-meta')
}

function getCatPopSelection() {
  if (catPopCtx) {
    return {
      category: String(catPopCtx.selectedCategory || '').trim(),
      tag: String(catPopCtx.selectedTag || '').trim()
    }
  }
  return {
    category: String(manualMeta.category || '').trim(),
    tag: String(manualMeta.tag || '').trim()
  }
}

function isComposerCatPopoverOpen() {
  return Boolean(isCatPopoverOpen() && (!catPopCtx || catPopCtx.mode === 'composer'))
}

function ensureCatPopovers() {
  if (!catPopEl) {
    catPopEl = document.createElement('div')
    catPopEl.id = 'cat-popover'
    catPopEl.className = 'cat-popover hidden'
    document.body.appendChild(catPopEl)
  }
  if (!catSubPopEl) {
    catSubPopEl = document.createElement('div')
    catSubPopEl.id = 'cat-sub-popover'
    catSubPopEl.className = 'cat-sub-popover hidden'
    catSubPopEl.addEventListener('mouseenter', () => {
      if (catPopSubCloseTimer) { clearTimeout(catPopSubCloseTimer); catPopSubCloseTimer = null }
    })
    catSubPopEl.addEventListener('mouseleave', () => {
      if (catSubPopEl && catSubPopEl.querySelector('.cat-pop-inline-input')) return
      scheduleCatSubClose()
    })
    document.body.appendChild(catSubPopEl)
  }
  if (!catPopBoundGlobal) {
    catPopBoundGlobal = true
    document.addEventListener('mousedown', (e) => {
      if (!isCatPopoverOpen()) return
      const anchor = getCatPopAnchor()
      if (catPopEl.contains(e.target) || catSubPopEl.contains(e.target) || (anchor && anchor.contains(e.target))) return
      closeCatPopover()
    }, true)
    window.addEventListener('resize', () => {
      if (isCatPopoverOpen()) closeCatPopover()
    })
    window.addEventListener('ui:floating-open', (e) => {
      const src = String((e && e.detail && e.detail.source) || '')
      if (src !== 'cat-popover' && isCatPopoverOpen()) closeCatPopover()
    })
    document.addEventListener(
      'scroll',
      (e) => {
        if (!isCatPopoverOpen()) return
        const t = e.target
        if (t && ((catPopEl && catPopEl.contains(t)) || (catSubPopEl && catSubPopEl.contains(t)))) return
        closeCatPopover()
      },
      true
    )
  }
}

let catPopPending = false

function isCatPopoverOpen() {
  return Boolean(catPopEl && !catPopEl.classList.contains('hidden'))
}

function hideCatSubPopover() {
  if (catPopHoverTimer) { clearTimeout(catPopHoverTimer); catPopHoverTimer = null }
  if (catPopSubCloseTimer) { clearTimeout(catPopSubCloseTimer); catPopSubCloseTimer = null }
  if (catSubPopEl) {
    catSubPopEl.classList.add('hidden')
    catSubPopEl.innerHTML = ''
  }
  if (catPopEl) {
    catPopEl.querySelectorAll('.cat-pop-item.is-hovered').forEach((el) => el.classList.remove('is-hovered'))
  }
}

function scheduleCatSubClose() {
  if (catSubPopEl && catSubPopEl.querySelector('.cat-pop-inline-input')) return
  if (catPopSubCloseTimer) clearTimeout(catPopSubCloseTimer)
  catPopSubCloseTimer = setTimeout(() => {
    if (catSubPopEl && catSubPopEl.querySelector('.cat-pop-inline-input')) return
    hideCatSubPopover()
  }, 220)
}

function closeCatPopover() {
  hideCatSubPopover()
  catPopDrillCat = ''
  catPopCtx = null
  if (catPopEl) {
    catPopEl.classList.add('hidden')
    catPopEl.classList.remove('is-batch-confirm')
    catPopEl.innerHTML = ''
  }
  ctx.syncInputEditingClass()
}

function positionFixedPopover(el, anchorRect, preferRight = false) {
  if (!el || !anchorRect || (anchorRect.width === 0 && anchorRect.height === 0)) {
    if (el) el.classList.add('hidden')
    return false
  }
  el.style.visibility = 'hidden'
  el.style.maxHeight = ''
  el.style.overflowY = ''
  el.classList.remove('hidden')
  const w = el.offsetWidth || 184
  const h = el.offsetHeight || 160
  let left
  let top
  if (preferRight) {
    left = anchorRect.right + 6
    if (left + w > window.innerWidth - 8) left = Math.max(8, anchorRect.left - w - 6)
    top = anchorRect.top - 6
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8)
  } else {
    left = anchorRect.left
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8)
    const spaceBelow = window.innerHeight - anchorRect.bottom - 14
    const spaceAbove = anchorRect.top - 14
    if (h > spaceBelow && spaceAbove >= Math.min(h, spaceBelow)) {
      const avail = Math.max(120, spaceAbove)
      if (h > avail) {
        el.style.maxHeight = `${avail}px`
        el.style.overflowY = 'auto'
      }
      const actualH = Math.min(h, avail)
      top = Math.max(8, anchorRect.top - actualH - 6)
    } else {
      top = anchorRect.bottom + 6
      if (top + h > window.innerHeight - 8) {
        const avail = Math.max(120, window.innerHeight - 16)
        if (h > avail) {
          el.style.maxHeight = `${avail}px`
          el.style.overflowY = 'auto'
        }
        top = Math.max(8, window.innerHeight - Math.min(h, avail) - 8)
      }
    }
  }
  el.style.left = `${left}px`
  el.style.top = `${top}px`
  el.style.visibility = ''
  el.scrollTop = 0
  return true
}

function syncSaveMetaBtnLabel() {
  const btn = $('#btn-toggle-save-meta')
  if (!btn) return
  const cat = String(manualMeta.category || '').trim()
  const tag = String(manualMeta.tag || '').trim()
  if (!cat) {
    btn.classList.remove('has-selection')
    btn.innerHTML = icon('tag') + ` <span data-i18n="today.catBtn">${escapeHtml(t('today.catBtn'))}</span>`
    ctx.syncInputEditingClass()
    return
  }
  const label = tag ? `${tCategory(cat)} · ${tTag(tag)}` : tCategory(cat)
  btn.classList.add('has-selection')
  btn.innerHTML =
    icon('tag') +
    ` <span class="cat-btn-label">${escapeHtml(label)}</span>` +
    `<span class="cat-btn-clear" role="button" tabindex="0" aria-label="${escapeHtml(t('today.catPopoverClearAria'))}">×</span>`
  const clearEl = btn.querySelector('.cat-btn-clear')
  if (clearEl) {
    const triggerClear = (e) => {
      e.stopPropagation()
      e.preventDefault()
      clearCategoryFromInput()
      closeCatPopover()
    }
    clearEl.addEventListener('click', triggerClear)
    clearEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') triggerClear(e)
    })
  }
  ctx.syncInputEditingClass()
}

function applyManualCatTagFromPopover(category, tag) {
  manualMeta.category = String(category || '').trim()
  manualMeta.tag = String(tag || '').trim()
  renderSaveCategorySelect()
  const catSel = $('#save-category')
  if (catSel) catSel.value = manualMeta.category
  const tags = manualMeta.category ? tagsOfCategory(manualMeta.category) : []
  if (tags.length > 0) {
    showSaveTagStep(tags)
    const tagSel = $('#save-tag')
    if (tagSel) tagSel.value = manualMeta.tag || ''
  } else {
    hideSaveTagStep('')
  }
  syncSaveMetaBtnLabel()
  ctx.stashDateDraft(ctx.currentDate)
  closeCatPopover()
  // v1.0 T1-1：选完分类/标签关闭浮层后自动回焦输入框
  $('#input-text')?.focus()
}

async function commitSingleRecordCategoryPopover(record, category, tag) {
  if (ctx.isCommittingCategory || !record) return
  const cleanCat = String(category || '').trim()
  const cleanTag = String(tag || '').trim()
  if (!cleanCat) {
    setStatus(t('today.catNeedSelect'), 'warn')
    return
  }
  const prevCatMeta = ctx.recordCategoryLabel(record)
  ctx.isCommittingCategory = true
  try {
    await ctx.invoke('updateRecordFull', record.id, {
      content: record.content || '',
      category: cleanCat,
      tag: cleanTag,
      images: record.images || []
    })
    ctx.pushRecordCatUndo(record, prevCatMeta)
    closeCatPopover()
    // v1.0 T1-2：非阻塞刷新主列表/导图 + 合并 getStreak，bumpMeta 延后至首帧后静默执行
    await ctx.cascadeSyncAfterRecordChange({
      status: t('today.catUpdatedStatus', {
        label: cleanTag ? tCategory(cleanCat) + ' · ' + tTag(cleanTag) : tCategory(cleanCat)
      }),
      flashRecordId: record.id,
      silentStreak: true,
      noCountRoll: true,
      deferDerived: true,
      deferPrewarm: true,
      afterPaint: async () => {
        try { await bumpMeta('category', cleanCat) } catch {}
        if (cleanTag) {
          try { await bumpMeta('tag', cleanTag) } catch {}
        }
      }
    })
  } catch (err) {
    setStatus(t('today.catUpdateFailed', { msg: err.message }), 'error')
  } finally {
    ctx.isCommittingCategory = false
  }
}

async function commitBatchCatFromPopover(batchDate, category, tag) {
  if (ctx.isBatchSavingCat) return
  const cleanCat = String(category || '').trim()
  const cleanTag = String(tag || '').trim()
  if (!cleanCat) {
    setStatus(t('today.batchNeedCatWarn'), 'warn')
    return
  }
  const label = cleanTag
    ? tCategory(cleanCat) + ' · ' + tTag(cleanTag)
    : t('today.batchEmptyTagLabel', { cat: tCategory(cleanCat) })
  const applyBtn = catPopEl ? catPopEl.querySelector('.cat-pop-confirm-apply') : null
  ctx.isBatchSavingCat = true
  if (applyBtn) applyBtn.disabled = true
  const batchUndoSnapshots = ctx.batchTargetRecords().map((r) => {
    const m = ctx.recordCategoryLabel(r)
    return {
      id: r.id,
      content: r.content || '',
      images: Array.isArray(r.images) ? r.images.slice() : [],
      prevCat: m.category || '',
      prevTag: m.tag || ''
    }
  })
  try {
    const d = (await ctx.invoke('bulkSetDayCategoryTag', batchDate, cleanCat, cleanTag)) || {}
    if (batchUndoSnapshots.length > 0) {
      ctx.pushUndoAction({ type: 'batchUpdateCategory', date: batchDate, items: batchUndoSnapshots })
    }
    closeCatPopover()
    await bumpMeta('category', cleanCat)
    await bumpMeta('tag', cleanTag)
    const extra = d.skipped ? t('today.batchSkipSummary', { n: d.skipped }) : ''
    showHud(t('today.batchDoneHud', { n: d.updated || 0, label, extra }))
    await ctx.cascadeSyncAfterRecordChange({
      status: t('today.batchDoneStatus', { n: d.updated || 0, label, extra })
    })
  } catch (err) {
    const msg = t('today.batchFailed', { msg: err.message })
    setStatus(msg, 'error')
    showHud(msg, 'err')
  } finally {
    ctx.isBatchSavingCat = false
    if (applyBtn && applyBtn.isConnected) applyBtn.disabled = false
  }
}

function renderBatchCatConfirmInPopover() {
  if (!catPopCtx || catPopCtx.mode !== 'record-batch' || !catPopCtx.confirmPending) return
  ensureCatPopovers()
  hideCatSubPopover()
  const { category, tag } = catPopCtx.confirmPending
  const count = Number(catPopCtx.batchCount || 0)
  const en = isEnglish()
  const targetLabel = tag ? `${tCategory(category)} · ${tTag(tag)}` : tCategory(category)
  catPopEl.classList.add('is-batch-confirm')
  catPopEl.innerHTML = ''

  const titleEl = document.createElement('div')
  titleEl.className = 'cat-pop-confirm-title'
  titleEl.textContent = en ? `Apply to ${count} entries today:` : `将应用到本日 ${count} 条记录：`
  catPopEl.appendChild(titleEl)

  const targetEl = document.createElement('div')
  targetEl.className = 'cat-pop-confirm-target'
  targetEl.innerHTML = `${icon('tag')} <span>${escapeHtml(targetLabel)}</span>`
  catPopEl.appendChild(targetEl)

  const actionsEl = document.createElement('div')
  actionsEl.className = 'cat-pop-confirm-actions'

  const backBtn = document.createElement('button')
  backBtn.type = 'button'
  backBtn.className = 'cat-pop-confirm-back'
  backBtn.textContent = en ? 'Back' : '返回'
  backBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!catPopCtx) return
    catPopCtx.confirmPending = null
    catPopDrillCat = ''
    renderCatPopoverPrimary()
  })

  const applyBtn = document.createElement('button')
  applyBtn.type = 'button'
  applyBtn.className = 'cat-pop-confirm-apply'
  applyBtn.textContent = en ? 'Confirm' : '确认覆盖'
  applyBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!catPopCtx || !catPopCtx.confirmPending) return
    void commitBatchCatFromPopover(catPopCtx.batchDate, catPopCtx.confirmPending.category, catPopCtx.confirmPending.tag)
  })

  actionsEl.append(backBtn, applyBtn)
  catPopEl.appendChild(actionsEl)

  const anchor = getCatPopAnchor()
  if (anchor) positionFixedPopover(catPopEl, anchor.getBoundingClientRect(), false)
}

async function handleCatPopoverPick(category, tag) {
  const cleanCat = String(category || '').trim()
  const cleanTag = String(tag || '').trim()
  if (!catPopCtx || catPopCtx.mode === 'composer') {
    applyManualCatTagFromPopover(cleanCat, cleanTag)
    return
  }
  if (catPopCtx.mode === 'record-single') {
    await commitSingleRecordCategoryPopover(catPopCtx.record, cleanCat, cleanTag)
    return
  }
  if (catPopCtx.mode === 'record-batch') {
    catPopCtx.confirmPending = { category: cleanCat, tag: cleanTag }
    renderBatchCatConfirmInPopover()
    return
  }
  if (catPopCtx.mode === 'edit-modal') {
    ctx.editingRecordCat = cleanCat
    ctx.editingRecordTag = cleanTag
    ctx.syncEditRecordCatPill()
    closeCatPopover()
    // v1.0：编辑记录大弹窗选定分类或二级标签（含不设标签与新建确认）后自动保存修改并退出
    await ctx.onSaveRecordEdit()
  }
}

async function openRecordCategoryPopover(record, anchorEl) {
  ensureCatPopovers()
  if (isCatPopoverOpen() && catPopCtx && catPopCtx.mode === 'record-single' && catPopCtx.anchorEl === anchorEl) {
    closeCatPopover()
    return
  }
  if (isCatPopoverOpen()) closeCatPopover()
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('cat-popover')
  ctx.aiMenuMod.closeActiveAiMenu()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
  const cur = ctx.recordCategoryLabel(record)
  await refreshCategoryCandidates()
  await refreshSaveTagSuggestions()
  catPopCtx = {
    mode: 'record-single',
    anchorEl,
    selectedCategory: cur.category || '',
    selectedTag: cur.tag || '',
    record
  }
  catPopDrillCat = ''
  renderCatPopoverPrimary()
}

async function openBatchCategoryPopover(anchorEl) {
  ensureCatPopovers()
  if (isCatPopoverOpen() && catPopCtx && catPopCtx.mode === 'record-batch' && catPopCtx.anchorEl === anchorEl) {
    closeCatPopover()
    return
  }
  if (isCatPopoverOpen()) closeCatPopover()
  const targets = ctx.batchTargetRecords()
  if (targets.length === 0) {
    setStatus(t('today.batchModalNoRecords'), 'warn')
    return
  }
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('cat-popover')
  ctx.aiMenuMod.closeActiveAiMenu()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
  const cur = ctx.recordCategoryLabel(targets[0])
  await refreshCategoryCandidates()
  await refreshSaveTagSuggestions()
  catPopCtx = {
    mode: 'record-batch',
    anchorEl: anchorEl || $('#btn-batch-cat'),
    selectedCategory: cur.category || '',
    selectedTag: cur.tag || '',
    batchDate: ctx.currentDate,
    batchCount: targets.length,
    confirmPending: null
  }
  catPopDrillCat = ''
  renderCatPopoverPrimary()
}

async function openEditModalCategoryPopover(anchorEl) {
  ensureCatPopovers()
  if (isCatPopoverOpen() && catPopCtx && catPopCtx.mode === 'edit-modal' && catPopCtx.anchorEl === anchorEl) {
    closeCatPopover()
    return
  }
  if (isCatPopoverOpen()) closeCatPopover()
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('cat-popover')
  ctx.aiMenuMod.closeActiveAiMenu()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
  await refreshCategoryCandidates()
  await refreshSaveTagSuggestions()
  catPopCtx = {
    mode: 'edit-modal',
    anchorEl,
    selectedCategory: ctx.editingRecordCat || '',
    selectedTag: ctx.editingRecordTag || ''
  }
  catPopDrillCat = ''
  renderCatPopoverPrimary()
}

function mountCatPopoverInlineCreate(container, placeholder, onSubmit, onCancel) {
  container.innerHTML = ''
  const inp = document.createElement('input')
  inp.type = 'text'
  inp.className = 'cat-pop-inline-input'
  inp.placeholder = placeholder
  inp.maxLength = 30
  container.appendChild(inp)
  inp.focus()
  let done = false
  const finish = async (save) => {
    if (done) return
    done = true
    const val = save ? String(inp.value || '').trim() : ''
    if (val) await onSubmit(val)
    else if (typeof onCancel === 'function') onCancel()
    else renderCatPopoverPrimary()
  }
  inp.addEventListener('click', (e) => e.stopPropagation())
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (isImeCooling(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      finish(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      finish(false)
    }
  })
  inp.addEventListener('blur', () => setTimeout(() => finish(false), 80))
}

function buildTagMenuContent(targetEl, catName, showBackHeader) {
  targetEl.innerHTML = ''
  if (showBackHeader) {
    const back = document.createElement('div')
    back.className = 'cat-pop-back'
    back.textContent = `← ${t('today.catPopoverBack')} · ${tCategory(catName)}`
    back.addEventListener('click', (e) => {
      e.stopPropagation()
      catPopDrillCat = ''
      renderCatPopoverPrimary()
    })
    targetEl.appendChild(back)
  }
  const tags = tagsOfCategory(catName)
  const curSel = getCatPopSelection()

  for (const tg of tags) {
    const row = document.createElement('div')
    const isSel = curSel.category === catName && curSel.tag === tg
    row.className = 'cat-pop-item' + (isSel ? ' is-selected' : '')
    row.dataset.tagValue = tg
    row.innerHTML = `<span class="cat-pop-text">${escapeHtml(tTag(tg))}</span>` + (isSel ? `<span class="cat-pop-check" aria-hidden="true">${icon('check')}</span>` : '')
    row.addEventListener('click', (e) => {
      e.stopPropagation()
      void handleCatPopoverPick(catName, tg)
    })
    targetEl.appendChild(row)
  }

  // v1.0：全分类二级菜单底部吸底辅助同区（「(不设标签)」沉底紧挨「+ 新建标签」）
  const footer = document.createElement('div')
  footer.className = 'cat-pop-footer'

  const div = document.createElement('div')
  div.className = 'cat-pop-divider'
  footer.appendChild(div)

  const noneRow = document.createElement('div')
  const isNoneSel = curSel.category === catName && !curSel.tag
  noneRow.className = 'cat-pop-item' + (isNoneSel ? ' is-selected' : '')
  noneRow.dataset.tagValue = NONE_OPTION
  noneRow.innerHTML = `<span class="cat-pop-text">${escapeHtml(t('today.selectNoneTag'))}</span>` + (isNoneSel ? `<span class="cat-pop-check" aria-hidden="true">${icon('check')}</span>` : '')
  noneRow.addEventListener('click', (e) => {
    e.stopPropagation()
    void handleCatPopoverPick(catName, '')
  })
  footer.appendChild(noneRow)

  const newRow = document.createElement('div')
  newRow.className = 'cat-pop-item cat-pop-new'
  newRow.textContent = t('today.catPopoverNewTag')
  newRow.addEventListener('click', (e) => {
    e.stopPropagation()
    mountCatPopoverInlineCreate(
      newRow,
      t('dict.newTagSelectPlaceholder'),
      async (clean) => {
        dictAddTag(catName, clean)
        await refreshDictState({ skipDerived: true })
        await handleCatPopoverPick(catName, clean)
        if (!catPopCtx || catPopCtx.mode === 'composer') {
          setStatus(t('today.selectedTagStatus', { name: tTag(clean) }), 'ok')
        }
      },
      () => buildTagMenuContent(targetEl, catName, showBackHeader)
    )
  })
  footer.appendChild(newRow)
  targetEl.appendChild(footer)
}

function openCatSubPopover(catName, rowEl) {
  ensureCatPopovers()
  if (catPopSubCloseTimer) { clearTimeout(catPopSubCloseTimer); catPopSubCloseTimer = null }
  catPopEl.querySelectorAll('.cat-pop-item.is-hovered').forEach((el) => el.classList.remove('is-hovered'))
  if (rowEl) rowEl.classList.add('is-hovered')
  buildTagMenuContent(catSubPopEl, catName, false)
  positionFixedPopover(catSubPopEl, rowEl.getBoundingClientRect(), true)
}

function renderCatPopoverPrimary() {
  ensureCatPopovers()
  hideCatSubPopover()
  catPopEl.classList.remove('is-batch-confirm')
  if (catPopCtx && catPopCtx.mode === 'record-batch' && catPopCtx.confirmPending) {
    renderBatchCatConfirmInPopover()
    return
  }
  const anchor = getCatPopAnchor()
  const curSel = getCatPopSelection()
  if (catPopDrillCat) {
    buildTagMenuContent(catPopEl, catPopDrillCat, true)
    if (anchor) positionFixedPopover(catPopEl, anchor.getBoundingClientRect(), false)
    ctx.syncInputEditingClass()
    return
  }
  catPopEl.innerHTML = ''
  if (!categoryCandidates.length) {
    const empty = document.createElement('div')
    empty.className = 'cat-pop-empty'
    empty.textContent = t('today.catPopoverEmpty')
    catPopEl.appendChild(empty)
  } else {
    for (const c of categoryCandidates) {
      const tags = tagsOfCategory(c)
      const hasTags = tags.length > 0
      const isSel = curSel.category === c
      const row = document.createElement('div')
      row.className = 'cat-pop-item' + (isSel ? ' is-selected' : '')
      row.dataset.catValue = c
      row.dataset.hasTags = hasTags ? '1' : '0'
      row.innerHTML =
        `<span class="cat-pop-text">${escapeHtml(tCategory(c))}</span>` +
        (isSel ? `<span class="cat-pop-check" aria-hidden="true">${icon('check')}</span>` : '') +
        (hasTags ? `<span class="cat-pop-arrow" aria-hidden="true">${icon('chevron-right')}</span>` : '')
      row.addEventListener('mouseenter', () => {
        if (catSubPopEl && catSubPopEl.querySelector('.cat-pop-inline-input')) return
        if (catPopHoverTimer) { clearTimeout(catPopHoverTimer); catPopHoverTimer = null }
        if (catPopSubCloseTimer) { clearTimeout(catPopSubCloseTimer); catPopSubCloseTimer = null }
        if (hasTags) {
          catPopHoverTimer = setTimeout(() => {
            if (isCatPopoverOpen() && !catPopDrillCat && !(catPopCtx && catPopCtx.confirmPending)) openCatSubPopover(c, row)
          }, 120)
        } else {
          scheduleCatSubClose()
        }
      })
      row.addEventListener('click', (e) => {
        e.stopPropagation()
        if (!hasTags) {
          void handleCatPopoverPick(c, '')
          return
        }
        // A 模式：点击有标签分类原地钻取至标签列表
        catPopDrillCat = c
        renderCatPopoverPrimary()
      })
      catPopEl.appendChild(row)
    }
  }

  const div = document.createElement('div')
  div.className = 'cat-pop-divider'
  catPopEl.appendChild(div)

  const newRow = document.createElement('div')
  newRow.className = 'cat-pop-item cat-pop-new'
  newRow.textContent = t('today.catPopoverNewCat')
  newRow.addEventListener('click', (e) => {
    e.stopPropagation()
    hideCatSubPopover()
    mountCatPopoverInlineCreate(newRow, t('dict.newCatSelectPlaceholder'), async (clean) => {
      dictAddCategory(clean)
      await refreshDictState({ skipDerived: true })
      await handleCatPopoverPick(clean, '')
    })
  })
  catPopEl.appendChild(newRow)

  if (anchor) positionFixedPopover(catPopEl, anchor.getBoundingClientRect(), false)
  ctx.syncInputEditingClass()
}

async function onToggleSaveMeta() {
  ensureCatPopovers()
  if (isComposerCatPopoverOpen()) {
    closeCatPopover()
    return
  }
  if (isCatPopoverOpen()) closeCatPopover()
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('cat-popover')
  ctx.aiMenuMod.closeActiveAiMenu()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
  catPopPending = true
  ctx.syncInputEditingClass()
  try {
    await refreshCategoryCandidates()
    await refreshSaveTagSuggestions()
    renderSaveCategorySelect()
    // v1.0 CAT-BUG-01：保持同步隐藏原生下拉时不清空已选标签
    const reopenTags = manualMeta.category ? tagsOfCategory(manualMeta.category) : []
    if (reopenTags.length > 0) {
      showSaveTagStep(reopenTags)
    } else {
      hideSaveTagStep('')
    }
    catPopCtx = {
      mode: 'composer',
      anchorEl: $('#btn-toggle-save-meta'),
      selectedCategory: manualMeta.category || '',
      selectedTag: manualMeta.tag || ''
    }
    catPopDrillCat = ''
    renderCatPopoverPrimary()
  } finally {
    catPopPending = false
    ctx.syncInputEditingClass()
  }
}

function renderSaveCategorySelect() {
  const sel = $('#save-category')
  fillStepSelect(sel, categoryCandidates, manualMeta.category, false, (v) => tCategory(v))
  manualMeta.category = sel.value
  syncSaveMetaBtnLabel()
}

function onSaveCategoryPicked() {
  const sel = $('#save-category')
  const v = sel.value
  if (v === NEW_OPTION) {
    toggleNewInput('#save-category-new', true)
    return
  }
  toggleNewInput('#save-category-new', false)
  manualMeta.category = v
  if (!v) {
    hideSaveTagStep('')
    syncSaveMetaBtnLabel()
    return
  }
  const tags = tagsOfCategory(v)
  if (tags.length === 0) {
    // 该分类下没有任何已存在标签 → 跳过标签步骤（v1.0：不显示多余提示文字）
    hideSaveTagStep('')
    syncSaveMetaBtnLabel()
    return
  }
  showSaveTagStep(tags)
  syncSaveMetaBtnLabel()
}

async function onCreateCategoryDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  dictAddCategory(clean)
  manualMeta.category = clean
  await refreshDictState({ skipDerived: true })
  manualMeta.category = clean
  renderSaveCategorySelect()
  $('#save-category').value = clean
  hideSaveTagStep('')
  syncSaveMetaBtnLabel()
  ctx.stashDateDraft(ctx.currentDate)
}

function showSaveTagStep(tags) {
  $('#save-tag-wrap').classList.remove('hidden')
  const sel = $('#save-tag')
  fillStepSelect(sel, tags, manualMeta.tag, true, (v) => tTag(v))
  manualMeta.tag = sel.value === NONE_OPTION ? '' : sel.value
  $('#save-meta-hint').textContent = ''
  syncSaveMetaBtnLabel()
}

function hideSaveTagStep(hintText) {
  $('#save-tag-wrap').classList.add('hidden')
  $('#save-tag-new').classList.add('hidden')
  manualMeta.tag = ''
  const tagSel = $('#save-tag')
  if (tagSel) tagSel.value = ''
  $('#save-meta-hint').textContent = hintText || ''
  syncSaveMetaBtnLabel()
}

function onSaveTagPicked() {
  const sel = $('#save-tag')
  const v = sel.value
  if (v === NEW_OPTION) {
    toggleNewInput('#save-tag-new', true)
    return
  }
  toggleNewInput('#save-tag-new', false)
  if (v === NONE_OPTION) {
    manualMeta.tag = ''
    // v1.0：选「（不设标签）」后将 select.value 重置为空串，
    //   触发 enhanceSelect 的 value setter / syncTrigger 回到灰字「请选择…」占位态
    sel.value = ''
    syncSaveMetaBtnLabel()
    return
  }
  manualMeta.tag = v
  syncSaveMetaBtnLabel()
}

async function onCreateTagDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  if (manualMeta.category) dictAddTag(manualMeta.category, clean)
  manualMeta.tag = clean
  await refreshDictState({ skipDerived: true })
  if (manualMeta.category) {
    showSaveTagStep(tagsOfCategory(manualMeta.category))
    const sel = $('#save-tag')
    if (sel) sel.value = clean
    manualMeta.tag = clean
  }
  syncSaveMetaBtnLabel()
  ctx.stashDateDraft(ctx.currentDate)
  setStatus(t('today.selectedTagStatus', { name: tTag(clean) }), 'ok')
}

function clearCategoryFromInput() {
  clearManualMeta()
  const input = $('#input-text')
  const tagPattern = /^【[^】]*】\s*/
  if (tagPattern.test(input.value)) {
    input.value = input.value.replace(tagPattern, '')
  }
  ctx.stashDateDraft(ctx.currentDate)
}

function clearManualMeta() {
  manualMeta.category = ''
  manualMeta.tag = ''
  closeCatPopover()
  renderSaveCategorySelect()
  hideSaveTagStep('')
}

function closeOpenMask(mask) {
  if (!mask) return
  if (mask.id === 'edit-record-modal') {
    ctx.onCancelRecordEdit()
    return
  }
  mask.classList.add('hidden')
}

function isStaticMask(mask) {
  if (!mask || !mask.querySelector) return false
  return !!mask.querySelector('input:not([type="hidden"]), textarea, select, [contenteditable="true"]')
}

function isEditCatInlineEditing() {
  for (const id of ['edit-cat-new', 'edit-tag-new']) {
    const el = document.getElementById(id)
    if (el && !el.classList.contains('hidden') && document.activeElement === el) return true
  }
  return false
}

let dictActiveCat = ''

function dictToast(text) {
  // v76.75：走统一提示 API（1 秒 + 成功绿）；dictToast 只是"右下角 1 秒"的语义封装
  showHud(text, { type: 'success', duration: DICT_TOAST_MS })
}

const DICT_MORE_SVG =
  '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">' +
  '<circle cx="7" cy="3" r="1.25"/>' +
  '<circle cx="7" cy="7" r="1.25"/>' +
  '<circle cx="7" cy="11" r="1.25"/>' +
  '</svg>'

const DICT_MENU_RENAME_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M12 20h9"/>' +
  '<path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5Z"/>' +
  '</svg>'

const DICT_MENU_DELETE_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M3 6h18"/>' +
  '<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>' +
  '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
  '<path d="M10 11v6M14 11v6"/>' +
  '</svg>'

function getDictGrabbingCursor() {
  const isDark = document.body && document.body.dataset && document.body.dataset.theme === 'dark'
  const fill = isDark ? '#202024' : '#ffffff'
  const stroke = isDark ? '#e4e4e7' : '#111827'
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">` +
    `<path d="M8.5 11V8.8a1.4 1.4 0 0 1 2.8 0v1.2m0-1.6a1.4 1.4 0 0 1 2.8 0v1.8m0-1.2a1.4 1.4 0 0 1 2.8 0v2.1m0-.5a1.35 1.35 0 0 1 2.6.5v3.2c0 3.2-2.2 5.4-5.4 5.4h-2.1c-2.5 0-4.2-1.3-5.2-3.3l-1.5-2.8a1.4 1.4 0 0 1 2.3-1.5l1 .9V11Z" fill="${fill}" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, grabbing`
}

let activeDictDragCleanup = null
let activeDictMenuState = null

function closeDictRowMenu() {
  if (!activeDictMenuState) return
  const { menuEl, row, btn, onOutside, onKey, onScroll, onFloatingOpen } = activeDictMenuState
  activeDictMenuState = null
  if (menuEl) {
    menuEl.classList.add('hidden')
    menuEl.style.visibility = ''
  }
  if (row) row.classList.remove('is-menu-open')
  if (btn) btn.setAttribute('aria-expanded', 'false')
  document.removeEventListener('pointerdown', onOutside, true)
  document.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', onScroll)
  if (onFloatingOpen) window.removeEventListener('ui:floating-open', onFloatingOpen)
  const catList = $('#dict-cat-list')
  const tagList = $('#dict-tag-list')
  if (catList) catList.removeEventListener('scroll', onScroll)
  if (tagList) tagList.removeEventListener('scroll', onScroll)
}

function ensureDictRowMenuEl() {
  let menu = document.getElementById('dict-row-menu')
  if (menu) return menu
  menu = document.createElement('div')
  menu.id = 'dict-row-menu'
  menu.className = 'dict-row-menu hidden'
  menu.setAttribute('role', 'menu')
  document.body.appendChild(menu)
  return menu
}

function openDictRowMenu(kind, name, row, btn) {
  if (activeDictMenuState && activeDictMenuState.btn === btn) {
    closeDictRowMenu()
    return
  }
  closeDictRowMenu()
  closeAllDropdowns()
  closeDatePicker()
  notifyFloatingOpen('dict-row-menu')
  closeCatPopover()
  if (typeof ctx.closeActiveAiMenu === 'function') ctx.closeActiveAiMenu()
  if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
  if (typeof ctx.closeAllMindmapLayoutMenus === 'function') ctx.closeAllMindmapLayoutMenus()
  const rect = btn.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return
  const menuEl = ensureDictRowMenuEl()
  menuEl.innerHTML =
    `<button type="button" class="dict-row-menu-item" role="menuitem" data-action="rename">${DICT_MENU_RENAME_SVG}<span>${escapeHtml(t('common.rename'))}</span></button>` +
    `<button type="button" class="dict-row-menu-item is-danger" role="menuitem" data-action="delete">${DICT_MENU_DELETE_SVG}<span>${escapeHtml(t('common.delete'))}</span></button>`

  const renameBtn = menuEl.querySelector('[data-action="rename"]')
  const deleteBtn = menuEl.querySelector('[data-action="delete"]')
  if (renameBtn) {
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      closeDictRowMenu()
      dictStartEdit(kind, name, row)
    })
  }
  if (deleteBtn) {
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      closeDictRowMenu()
      dictAskDelete(kind, name)
    })
  }

  menuEl.style.left = '-9999px'
  menuEl.style.top = '-9999px'
  menuEl.style.visibility = 'hidden'
  menuEl.classList.remove('hidden')
  const mRect = menuEl.getBoundingClientRect()
  const mw = Math.ceil(mRect.width) || 128
  const mh = Math.ceil(mRect.height) || 78
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 800
  const margin = 8
  const gap = 4
  const flipLeft = rect.left + mw + margin > vw && rect.right - mw >= margin
  const rawLeft = flipLeft ? rect.right - mw : rect.left
  const left = Math.max(margin, Math.min(vw - mw - margin, Math.round(rawLeft)))
  const flipUp = rect.bottom + mh + margin > vh && rect.top - mh - gap >= margin
  const top = flipUp
    ? Math.max(margin, Math.round(rect.top - mh - gap))
    : Math.max(margin, Math.round(Math.min(vh - mh - margin, rect.bottom + gap)))
  menuEl.style.left = `${left}px`
  menuEl.style.top = `${top}px`
  menuEl.style.visibility = ''
  row.classList.add('is-menu-open')
  btn.setAttribute('aria-expanded', 'true')

  const onOutside = (ev) => {
    if (menuEl.contains(ev.target) || btn.contains(ev.target)) return
    closeDictRowMenu()
  }
  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      ev.stopImmediatePropagation()
      closeDictRowMenu()
    }
  }
  const onScroll = () => closeDictRowMenu()
  const onFloatingOpen = (ev) => {
    const src = String((ev && ev.detail && ev.detail.source) || '')
    if (src !== 'dict-row-menu') closeDictRowMenu()
  }
  activeDictMenuState = { menuEl, row, btn, onOutside, onKey, onScroll, onFloatingOpen }
  document.addEventListener('pointerdown', onOutside, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onScroll)
  window.addEventListener('ui:floating-open', onFloatingOpen)
  const catList = $('#dict-cat-list')
  const tagList = $('#dict-tag-list')
  if (catList) catList.addEventListener('scroll', onScroll, { passive: true })
  if (tagList) tagList.addEventListener('scroll', onScroll, { passive: true })
}

function bindDictRowDrag(row, listEl, kind, category = '') {
  row.addEventListener('pointerdown', (startEv) => {
    if (startEv.button !== 0) return
    if (row.classList.contains('editing')) return
    if (startEv.target && startEv.target.closest && startEv.target.closest('.dict-more-btn, .dict-op, .dict-inline-input, button, input')) return
    try { window.getSelection && window.getSelection().removeAllRanges() } catch {}
    const allRows = [...listEl.querySelectorAll(':scope > .dict-row:not(.editing)')]
    if (allRows.length < 2) return
    const startIdx = allRows.indexOf(row)
    if (startIdx < 0) return

    const startX = startEv.clientX
    const startY = startEv.clientY
    const pointerId = startEv.pointerId
    let dragging = false
    let ghost = null
    let rowRects = []
    let rowHeight = 0
    let targetIdx = startIdx
    let scrollRaf = 0
    let lastClientY = startY
    let scrollDir = 0

    document.documentElement.style.setProperty('--dict-drag-cursor', getDictGrabbingCursor())
    document.body.classList.add('is-dict-pressing')

    const updateSiblingShifts = () => {
      for (let i = 0; i < allRows.length; i++) {
        const el = allRows[i]
        if (i === startIdx) continue
        let shiftY = 0
        if (startIdx < targetIdx && i > startIdx && i <= targetIdx) shiftY = -rowHeight
        else if (startIdx > targetIdx && i >= targetIdx && i < startIdx) shiftY = rowHeight
        el.style.transform = shiftY ? `translate3d(0, ${shiftY}px, 0)` : ''
      }
    }

    const computeTargetIdx = (clientY) => {
      const listRect = listEl.getBoundingClientRect()
      const scrollDelta = listEl.scrollTop - initScrollTop
      let next = startIdx
      for (let i = 0; i < rowRects.length; i++) {
        if (i === startIdx) continue
        const mid = rowRects[i].top - scrollDelta + rowRects[i].height / 2
        if (startIdx < i && clientY > mid) next = i
        else if (startIdx > i && clientY < mid) {
          next = Math.min(next, i)
        }
      }
      if (clientY < listRect.top) next = 0
      if (clientY > listRect.bottom) next = allRows.length - 1
      return Math.max(0, Math.min(allRows.length - 1, next))
    }

    let initScrollTop = listEl.scrollTop

    const runAutoScroll = () => {
      if (!dragging || !scrollDir) {
        scrollRaf = 0
        return
      }
      listEl.scrollTop += scrollDir * 6
      const nextIdx = computeTargetIdx(lastClientY)
      if (nextIdx !== targetIdx) {
        targetIdx = nextIdx
        updateSiblingShifts()
      }
      scrollRaf = requestAnimationFrame(runAutoScroll)
    }

    const cleanup = (commit) => {
      if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0 }
      document.removeEventListener('pointermove', onMove, true)
      document.removeEventListener('pointerup', onUp, true)
      document.removeEventListener('pointercancel', onCancel, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onCancel)
      if (activeDictDragCleanup === cancelDrag) activeDictDragCleanup = null
      try { if (row.hasPointerCapture && row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId) } catch {}
      document.body.classList.remove('is-dict-pressing')
      document.body.classList.remove('is-dict-dragging')
      document.documentElement.style.removeProperty('--dict-drag-cursor')

      if (dragging) {
        listEl.classList.remove('is-dict-reordering')
        row.classList.remove('is-drag-placeholder')
        for (const el of allRows) {
          el.classList.remove('is-drag-sibling')
          el.style.transform = ''
        }
        if (ghost && ghost.parentNode) ghost.remove()
        ghost = null
        if (commit && targetIdx !== startIdx) {
          const names = allRows.map((el) => el.dataset.name).filter(Boolean)
          const [moved] = names.splice(startIdx, 1)
          names.splice(targetIdx, 0, moved)
          commitDictReorder(kind, names, category)
        }
        // 阻止拖拽松手后误触 row 的 click 选中事件
        const swallowClick = (ev) => { ev.preventDefault(); ev.stopPropagation() }
        row.addEventListener('click', swallowClick, { capture: true, once: true })
        setTimeout(() => row.removeEventListener('click', swallowClick, true), 80)
      }
    }

    const cancelDrag = () => cleanup(false)
    activeDictDragCleanup = cancelDrag

    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        cleanup(false)
      }
    }

    const onMove = (ev) => {
      lastClientY = ev.clientY
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!dragging) {
        if (Math.hypot(dx, dy) < 4) return
        closeDictRowMenu()
        dragging = true
        initScrollTop = listEl.scrollTop
        rowRects = allRows.map((el) => el.getBoundingClientRect())
        const originRect = rowRects[startIdx]
        rowHeight = rowRects.length >= 2
          ? Math.max(originRect.height, Math.round(rowRects[1].top - rowRects[0].top))
          : originRect.height
        try { if (row.setPointerCapture) row.setPointerCapture(pointerId) } catch {}
        document.body.classList.add('is-dict-dragging')
        listEl.classList.add('is-dict-reordering')
        row.classList.add('is-drag-placeholder')
        for (let i = 0; i < allRows.length; i++) {
          if (i !== startIdx) allRows[i].classList.add('is-drag-sibling')
        }
        ghost = row.cloneNode(true)
        ghost.classList.remove('is-drag-placeholder', 'is-menu-open')
        ghost.classList.add('dict-drag-ghost')
        ghost.style.position = 'fixed'
        ghost.style.left = `${Math.round(originRect.left)}px`
        ghost.style.top = `${Math.round(originRect.top)}px`
        ghost.style.width = `${Math.round(originRect.width)}px`
        ghost.style.height = `${Math.round(originRect.height)}px`
        ghost.style.margin = '0'
        ghost.style.pointerEvents = 'none'
        ghost.style.zIndex = '10020'
        ghost.style.transform = 'translate3d(0, 0px, 0) scale(1.015)'
        document.body.appendChild(ghost)
      }
      if (ghost) {
        ghost.style.transform = `translate3d(0, ${Math.round(dy)}px, 0) scale(1.015)`
      }
      const nextIdx = computeTargetIdx(ev.clientY)
      if (nextIdx !== targetIdx) {
        targetIdx = nextIdx
        updateSiblingShifts()
      }
      const listRect = listEl.getBoundingClientRect()
      if (ev.clientY < listRect.top + 36 && listEl.scrollTop > 0) scrollDir = -1
      else if (ev.clientY > listRect.bottom - 36 && listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight) scrollDir = 1
      else scrollDir = 0
      if (scrollDir && !scrollRaf) scrollRaf = requestAnimationFrame(runAutoScroll)
    }

    const onUp = () => cleanup(true)
    const onCancel = () => cleanup(false)

    document.addEventListener('pointermove', onMove, true)
    document.addEventListener('pointerup', onUp, true)
    document.addEventListener('pointercancel', onCancel, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onCancel)
  })
}

function dictMakeRow(kind, name, _count = 0, opts = null) {
  const row = document.createElement('div')
  row.className = 'dict-row'
  row.dataset.name = name
  const label = document.createElement('span')
  label.className = 'dict-row-name'
  const displayLabel = kind === 'cat' ? tCategory(name) : tTag(name)
  label.textContent = displayLabel
  const moreBtn = document.createElement('button')
  moreBtn.type = 'button'
  moreBtn.className = 'dict-more-btn'
  moreBtn.innerHTML = DICT_MORE_SVG
  moreBtn.setAttribute('aria-label', t('dict.moreActionsAria'))
  moreBtn.setAttribute('aria-haspopup', 'menu')
  moreBtn.setAttribute('aria-expanded', 'false')
  row.appendChild(label)
  row.appendChild(moreBtn)
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    openDictRowMenu(kind, name, row, moreBtn)
  })
  label.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    closeDictRowMenu()
    dictStartEdit(kind, name, row)
  })
  if (kind === 'cat') {
    if (name === dictActiveCat) row.classList.add('active')
    row.addEventListener('click', () => {
      closeDictRowMenu()
      if (dictActiveCat === name) return
      dictActiveCat = name
      dictRender()
    })
  }
  if (opts && opts.listEl) {
    bindDictRowDrag(row, opts.listEl, kind, opts.category || '')
  }
  return row
}

function dictBindInline(input, onCommit) {
  let done = false
  const commit = () => {
    if (done) return
    done = true
    onCommit(input.value)
  }
  input.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      if (isImeCooling(e)) return
      e.preventDefault()
      commit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      done = true
      dictRender()
    }
  })
  input.addEventListener('blur', commit)
}

function dictStartEdit(kind, name, row) {
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'dict-inline-input'
  const disp = kind === 'cat' ? tCategory(name) : tTag(name)
  input.value = disp
  input.maxLength = kind === 'cat' ? 20 : 30
  row.classList.add('editing')
  row.innerHTML = ''
  row.appendChild(input)
  input.focus()
  input.select()
  dictBindInline(input, (v) => {
    const nv = String(v || '').trim()
    if (!nv || nv === name || nv === disp) {
      dictRender()
      return
    }
    const rev = kind === 'cat' ? untranslateCategory(nv, name) : untranslateTag(nv, name)
    if (isEnglish() && rev === name) {
      dictToast(t('dict.renameNoopEn'))
      dictRender()
      return
    }
    dictApplyRename(kind, name, nv)
  })
}

function dictBeginAdd(kind) {
  if (kind === 'tag' && !dictActiveCat) {
    dictToast(t('dict.selectCatFirst'))
    return
  }
  const listEl = kind === 'cat' ? $('#dict-cat-list') : $('#dict-tag-list')
  if (!listEl) return
  const pending = listEl.querySelector('.dict-inline-input')
  if (pending) {
    pending.focus()
    return
  }
  const row = document.createElement('div')
  row.className = 'dict-row editing'
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'dict-inline-input'
  input.placeholder = kind === 'cat' ? t('dict.newCatInputPlaceholder') : t('dict.newTagInputPlaceholder')
  input.maxLength = kind === 'cat' ? 20 : 30
  row.appendChild(input)
  listEl.appendChild(row)
  input.focus()
  dictBindInline(input, (v) => {
    const name = String(v || '').trim()
    row.remove()
    if (!name) {
      dictRender()
      return
    }
    const res = kind === 'cat' ? dictAddCategory(name) : dictAddTag(dictActiveCat, name)
    const dispName = kind === 'cat' ? tCategory(name) : tTag(name)
    if (!res.ok) {
      dictToast(res.reason === 'exists' ? t('dict.existsToast', { name: dispName }) : t('dict.emptyNameToast'))
      dictRender()
      return
    }
    dictToast(t('dict.addedToast', { name: dispName }))
    refreshDictState()
  })
}

async function dictAskDelete(kind, name, opts = {}) {
  const dispName = kind === 'cat' ? tCategory(name) : tTag(name)
  if (!opts.skipConfirm) {
    const tip =
      kind === 'cat'
        ? t('dict.confirmDeleteCat', { name: dispName })
        : t('dict.confirmDeleteTag', { cat: tCategory(dictActiveCat), name: dispName })
    const ok = await confirmDialog(tip)
    if (!ok) return
  }
  if (kind === 'cat') dictRemoveCategory(name)
  else dictRemoveTag(dictActiveCat, name)
  dictToast(t('dict.removedToast', { name: dispName }))
  refreshDictState()
}

function condenseDataPanelNotes() {
  const specs = [
    { cardId: 'settings-card-backup', noteSel: '.settings-note[data-i18n="settings.backupNoteMain"]' },
    { cardId: 'settings-card-vault', noteSel: '.settings-note[data-i18n="settings.vaultBottomNote"]' }
  ]
  for (const spec of specs) {
    const card = document.getElementById(spec.cardId)
    if (!card) continue
    const note = card.querySelector(spec.noteSel)
    const titleEl = card.querySelector('.settings-card-title')
    if (!note || !titleEl) continue
    const tipText = String(note.textContent || '').replace(/\s+/g, ' ').trim()
    if (!tipText) continue
    note.classList.add('data-note-condensed')
    let infoBtn = titleEl.querySelector(':scope > .info-icon.data-card-info-tip')
    if (!infoBtn) {
      infoBtn = document.createElement('span')
      infoBtn.className = 'info-icon data-card-info-tip'
      infoBtn.tabIndex = 0
      infoBtn.innerHTML = icon('info')
      titleEl.appendChild(infoBtn)
    }
    infoBtn.setAttribute('data-tip', tipText)
  }
  hydrateInfoIcons($('#settings-modal') || document)
}

function hydrateInfoIcons(root = document) {
  for (const el of root.querySelectorAll('.info-icon')) {
    if (!el.querySelector('svg')) el.innerHTML = icon('info')
  }
}

function dictRender() {
  closeDictRowMenu()
  if (typeof activeDictDragCleanup === 'function') activeDictDragCleanup()
  const catBox = $('#dict-cat-list')
  const tagBox = $('#dict-tag-list')
  if (!catBox || !tagBox) return
  ensureDictOverlay()
  // v1.0：左右双栏全面支持用户自定义排序（catOrder / tagOrder）与全行 Pointer-Events 拖拽调序
  const sortedCats = sortOpsRoadmapFirst(sortDictByRealUsage(dictCategories(), 'cat'), 'cat')
  const cats = sortedCats.map((x) => x.name)
  if (!dictActiveCat || !cats.includes(dictActiveCat)) dictActiveCat = cats[0] || ''
  catBox.innerHTML = cats.length ? '' : `<p class="dict-empty">${t('dict.emptyCats')}</p>`
  for (const item of sortedCats) {
    catBox.appendChild(dictMakeRow('cat', item.name, item.recordCount, { listEl: catBox }))
  }
  const head = $('#dict-tag-head')
  if (head) head.textContent = dictActiveCat ? t('dict.catTagsHead', { cat: tCategory(dictActiveCat) }) : t('dict.selectCatHeadPlaceholder')
  const rawSortedTags = dictActiveCat ? sortDictByRealUsage(dictTagsOfCategory(dictActiveCat), 'tag', dictActiveCat) : []
  const sortedTags = dictActiveCat ? sortOpsRoadmapFirst(rawSortedTags, 'cat-tags', null, dictActiveCat) : []
  tagBox.innerHTML = sortedTags.length ? '' : '<p class="dict-empty">' + (dictActiveCat ? t('dict.emptyTags') : t('dict.emptyNoCat')) + '</p>'
  sortedTags.forEach((item) => {
    tagBox.appendChild(
      dictMakeRow('tag', item.name, item.recordCount, {
        listEl: tagBox,
        category: dictActiveCat
      })
    )
  })
}

function syncOpenMetaModalSelects() {
  if ($('#edit-category-modal') && !$('#edit-category-modal').classList.contains('hidden')) {
    ctx.renderCatStep1()
    if (ctx.pendingCat.category) ctx.renderCatTagSelect(ctx.pendingCat.tag)
  }
  if ($('#batch-cat-modal') && !$('#batch-cat-modal').classList.contains('hidden')) {
    ctx.renderBatchCatSelect()
    if (ctx.batchCatState.category) ctx.renderBatchTagSelect()
  }
}

function applyDictUiSync() {
  const prevSaveCat = manualMeta.category
  const prevSaveTag = manualMeta.tag
  renderSaveCategorySelect()
  if (prevSaveCat && $('#save-category') && categoryCandidates.includes(prevSaveCat)) {
    $('#save-category').value = prevSaveCat
    manualMeta.category = prevSaveCat
  }
  const tagWrap = $('#save-tag-wrap')
  if (tagWrap && !tagWrap.classList.contains('hidden') && manualMeta.category) {
    const tList = tagsOfCategory(manualMeta.category)
    if (tList.length > 0) {
      manualMeta.tag = prevSaveTag
      showSaveTagStep(tList)
    } else {
      hideSaveTagStep('')
    }
  }
  syncOpenMetaModalSelects()
  if ($('#dict-cat-list') && $('#dict-tag-list')) dictRender()
  try { ctx.renderHistoryTagCloud() } catch {}
}

async function refreshDictState(opts) {
  opts = opts || {}
  await syncDictOverlayFromSettings() // 合并 SQLite settings 里的 dict_overlay_v1
  await refreshSaveTagSuggestions() // 重载标签事实表 allTagRows
  await refreshCategoryCandidates() // 重算分类候选（含字典叠加）
  const prevSaveCat = manualMeta.category
  const prevSaveTag = manualMeta.tag
  renderSaveCategorySelect() // ① 首页「分类」下拉立即重建
  if (prevSaveCat && $('#save-category') && categoryCandidates.includes(prevSaveCat)) {
    $('#save-category').value = prevSaveCat
    manualMeta.category = prevSaveCat
  }
  const tagWrap = $('#save-tag-wrap')
  if (tagWrap && !tagWrap.classList.contains('hidden') && manualMeta.category) {
    manualMeta.tag = prevSaveTag
    const tList = tagsOfCategory(manualMeta.category)
    if (tList.length > 0) showSaveTagStep(tagsOfCategory(manualMeta.category)) // ② 首页「标签」下拉按当前分类重建
    else hideSaveTagStep('')
  }
  syncOpenMetaModalSelects()
  if ($('#dict-cat-list') && $('#dict-tag-list')) dictRender()
  try {
    ctx.renderHistoryTagCloud() // ③ 历史回顾顶部药丸
  } catch {
    /* 历史页尚未加载过数据时跳过 */
  }
  if (!opts.skipDerived) {
    try {
      await ctx.refreshDerivedViews({ skipDict: true }) // ④ 其它可见派生视图（仪表盘/记忆/记忆卡）
    } catch {
      /* 无副作用地忽略 */
    }
  }
}

async function refreshAfterMetaRename() {
  try { await refreshDictState() } catch { /* 字典刷新失败不阻断后续 */ }
  try { if (typeof ctx.invalidateHistoryCache === 'function') ctx.invalidateHistoryCache() } catch {}
  try { if (typeof ctx.loadQuickDirectCategoryOptions === 'function') await ctx.loadQuickDirectCategoryOptions() } catch {}
  const seq = ++ctx.loadDaySeq
  try {
    const fresh = await ctx.invoke('getDayRecords', ctx.currentDate)
    if (seq === ctx.loadDaySeq) {
      ctx.dayRecords = fresh
      ctx.renderDayViewsWithoutInput()
    }
  } catch { /* 列表尚未就绪 */ }
  const dashView = $('#view-dashboard')
  if (dashView && !dashView.classList.contains('hidden')) {
    try { await ctx.dashboardMod.loadDashboard() } catch { /* 仪表盘尚未就绪 */ }
  }
  const memView = $('#view-memory')
  if (memView && !memView.classList.contains('hidden')) {
    try { await ctx.memoryMod.mmRefresh() } catch { /* 记忆复习尚未就绪 */ }
  }
}

  const api = {
    NEW_OPTION,
    NONE_OPTION,
    applyDictUiSync,
    bindDdCreateHandlers,
    bindNewInput,
    bumpMeta,
    get catPopPending() { return catPopPending },
    set catPopPending(v) { catPopPending = v },
    get categoryBaseOrder() { return categoryBaseOrder },
    set categoryBaseOrder(v) { categoryBaseOrder = v },
    get categoryCandidates() { return categoryCandidates },
    set categoryCandidates(v) { categoryCandidates = v },
    clearCategoryFromInput,
    clearManualMeta,
    closeCatPopover,
    closeDictRowMenu,
    closeOpenMask,
    condenseDataPanelNotes,
    devopsTagRank,
    dictAddCategory,
    dictAddTag,
    dictBeginAdd,
    dictRender,
    ensureDictOverlay,
    fillStepSelect,
    hideSaveTagStep,
    hydrateInfoIcons,
    isCatPopoverOpen,
    isComposerCatPopoverOpen,
    isEditCatInlineEditing,
    isStaticMask,
    get lastTagBaseOrder() { return lastTagBaseOrder },
    set lastTagBaseOrder(v) { lastTagBaseOrder = v },
    manualMeta,
    metaUsage,
    onCreateCategoryDone,
    onCreateTagDone,
    onSaveCategoryPicked,
    onSaveTagPicked,
    onToggleSaveMeta,
    openBatchCategoryPopover,
    openEditModalCategoryPopover,
    openRecordCategoryPopover,
    refreshCategoryCandidates,
    refreshDictState,
    refreshMetaUsage,
    refreshSaveTagSuggestions,
    renderCatPopoverPrimary,
    renderSaveCategorySelect,
    showSaveTagStep,
    sortOpsRoadmapFirst,
    syncDictOverlayFromSettings,
    syncOpenMetaModalSelects,
    syncSaveMetaBtnLabel,
    tagsOfCategory,
    toggleNewInput
  }
  registerActions({
    applyDictUiSync: api.applyDictUiSync,
    bindDdCreateHandlers: api.bindDdCreateHandlers,
    bindNewInput: api.bindNewInput,
    bumpMeta: api.bumpMeta,
    clearCategoryFromInput: api.clearCategoryFromInput,
    clearManualMeta: api.clearManualMeta,
    closeCatPopover: api.closeCatPopover,
    closeDictRowMenu: api.closeDictRowMenu,
    closeOpenMask: api.closeOpenMask,
    condenseDataPanelNotes: api.condenseDataPanelNotes,
    devopsTagRank: api.devopsTagRank,
    dictAddCategory: api.dictAddCategory,
    dictAddTag: api.dictAddTag,
    dictBeginAdd: api.dictBeginAdd,
    dictRender: api.dictRender,
    ensureDictOverlay: api.ensureDictOverlay,
    fillStepSelect: api.fillStepSelect,
    hideSaveTagStep: api.hideSaveTagStep,
    hydrateInfoIcons: api.hydrateInfoIcons,
    isCatPopoverOpen: api.isCatPopoverOpen,
    isComposerCatPopoverOpen: api.isComposerCatPopoverOpen,
    isEditCatInlineEditing: api.isEditCatInlineEditing,
    isStaticMask: api.isStaticMask,
    onCreateCategoryDone: api.onCreateCategoryDone,
    onCreateTagDone: api.onCreateTagDone,
    onSaveCategoryPicked: api.onSaveCategoryPicked,
    onSaveTagPicked: api.onSaveTagPicked,
    onToggleSaveMeta: api.onToggleSaveMeta,
    openBatchCategoryPopover: api.openBatchCategoryPopover,
    openEditModalCategoryPopover: api.openEditModalCategoryPopover,
    openRecordCategoryPopover: api.openRecordCategoryPopover,
    refreshCategoryCandidates: api.refreshCategoryCandidates,
    refreshDictState: api.refreshDictState,
    refreshMetaUsage: api.refreshMetaUsage,
    refreshSaveTagSuggestions: api.refreshSaveTagSuggestions,
    renderCatPopoverPrimary: api.renderCatPopoverPrimary,
    renderSaveCategorySelect: api.renderSaveCategorySelect,
    showSaveTagStep: api.showSaveTagStep,
    sortOpsRoadmapFirst: api.sortOpsRoadmapFirst,
    syncDictOverlayFromSettings: api.syncDictOverlayFromSettings,
    syncOpenMetaModalSelects: api.syncOpenMetaModalSelects,
    syncSaveMetaBtnLabel: api.syncSaveMetaBtnLabel,
    tagsOfCategory: api.tagsOfCategory,
    toggleNewInput: api.toggleNewInput
  })
  return api
}
