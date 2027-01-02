// ============================================================================
// db.js —— 数据库模块（运行在主进程）
// ----------------------------------------------------------------------------
// 职责：打开 SQLite 数据库、建表、提供所有数据的增删改查函数。
// 选型说明：better-sqlite3 是同步 API，写法直观、无需 async/await，
//           对于本地单机小工具是最省心的选择。
// 数据库文件位置由 index.js 决定：
//           开发模式 → 项目文件夹\data\study-review.db
//           打包后   → 用户应用数据目录\data\study-review.db（支持环境变量覆盖）
// ============================================================================

import Database from 'better-sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import { fsrs, createEmptyCard, Rating as FsrsRating, State as FsrsState } from 'ts-fsrs'
import {
  tokenizeKeyword,
  scoreMatch,
  isRelaxEligible,
  relaxNeed,
  compareHits,
  // v76.74：拼音兜底（仅纯字母查询启用，只作 tier 3 补充）
  isPinyinQuery,
  pinyinMatch
} from '../shared/searchTokens.js'

/** 数据库连接（整个应用生命周期共用一个连接）。
 *  ⚠️ 挂到 globalThis（v34 教训，勿删）：vite/rollup 在 Windows 上可能把 db.js
 *  打两份（Windows 盘符大小写不同导致的两种模块 id），每份副本的模块级变量互不相通——
 *  initDatabase 在 A 副本赋值、getSetting 在 B 副本读取 → db 为 null 报
 *  "Cannot read properties of null (reading 'prepare')"。
 *  挂全局后两份副本共享同一个连接，谁 init 都算数。 */
const __g = globalThis
let db = __g.__SR_DB_CONN || null

/** v76.28：主库文件绝对路径（initDatabase 时记下）。退出静默快照要靠它复制文件。 */
let dbFilePath = ''

// v76.34 数据版本号：任何记录写操作 +1。手机端每 2 秒轮询比对，版本变了就静默刷新
// 今日列表（m-memory 复习页不打断 —— 复习队列是进入时快照，切回时自然重查）。
// 挂在 db.js 数据层的原因：桌面 IPC / 手机 RPC / 快捷悬浮窗 / AI 通道全部经过这里，
// 一处挂钩全入口覆盖，绝不漏。
let dataVersion = 1
export function getDataVersion() {
  return dataVersion
}
let autoClassifyCache = null
let quickSearchCache = null

function bumpDataVersion() {
  dataVersion++
  autoClassifyCache = null
  quickSearchCache = null
}

/**
 * 主动失效本地零 API 自动分类词表缓存（写库/改分类/增删标签时也会自动跟随 dataVersion 失效）。
 */
export function invalidateAutoClassifyCache() {
  autoClassifyCache = null
}

/**
 * 主动失效快捷打卡内存检索缓存（供基准测试冷启动对比与库切换兜底使用）。
 */
export function invalidateQuickSearchCache() {
  quickSearchCache = null
}

const AUTO_CLASSIFY_MIN_SCORE = 1.35

const AUTO_CLASSIFY_STOPWORDS = new Set([
  '的', '了', '和', '是', '在', '我', '有', '就', '不', '人', '都', '一', '一个', '上', '也',
  '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '今天',
  '昨天', '明天', '记录', '复盘', '内容', '一下', '学习', '研究', '整理', '问题', '发现',
  '感觉', '其实', '还是', '应该', '需要', '然后', '因为', '所以', '但是', '如果', '这个',
  '那个', '什么', '怎么', '为什么', '可以', '已经', '现在', '时候', '进行', '使用', '通过',
  '主要', '比较', '一些', '东西', '事情', '日记', '笔记', '总结', '继续', '加油',
  '图片', '截图', '附件'
])

const AUTO_CLASSIFY_SHORT_ASCII = new Set([
  'ai', 'io', 'ip', 'db', 'os', 'go', 'py', 'sh', 'vi', 'ls', 'df', 'du', 'ps', 'ss', 'nc', 'jq',
  'ci', 'cd', 'mr', 'pr', 'vm', 'ha', 'lb', 'qa'
])

// 开源版默认不内置个人领域硬编码规则，本地分类仅基于用户自建分类/标签词表动态匹配
const AUTO_CLASSIFY_RULES = []

let zhSegmenter = null
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  }
} catch { /* 旧环境回退到双字切分 */ }

function tokenizeAutoClassify(text) {
  const src = String(text || '').toLowerCase()
  if (!src.trim()) return []
  const tokens = []
  const asciiMatches = src.match(/[a-z0-9][a-z0-9._+-]{0,31}/g) || []
  for (const raw of asciiMatches) {
    const clean = raw.replace(/^[._+-]+|[._+-]+$/g, '')
    if (!clean) continue
    if (/^\d+$/.test(clean)) continue
    if (clean.length >= 3 || AUTO_CLASSIFY_SHORT_ASCII.has(clean)) {
      tokens.push(clean)
    }
    if (/[._/-]/.test(clean)) {
      for (const part of clean.split(/[._/-]+/)) {
        if (part && !/^\d+$/.test(part) && (part.length >= 3 || AUTO_CLASSIFY_SHORT_ASCII.has(part))) {
          tokens.push(part)
        }
      }
    }
  }
  const cjkRuns = src.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const run of cjkRuns) {
    if (zhSegmenter) {
      for (const seg of zhSegmenter.segment(run)) {
        const w = seg.segment
        if (w.length >= 2 && !AUTO_CLASSIFY_STOPWORDS.has(w)) tokens.push(w)
      }
    } else {
      for (let i = 0; i <= run.length - 2; i++) {
        const w = run.slice(i, i + 2)
        if (!AUTO_CLASSIFY_STOPWORDS.has(w)) tokens.push(w)
      }
    }
  }
  return tokens
}

function buildAutoClassifyModel() {
  const tagCatVotes = new Map()
  const addVote = (tag, cat, weight = 1) => {
    const t = String(tag || '').trim()
    const c = String(cat || '').trim()
    if (!t || !c || t === c) return
    if (!tagCatVotes.has(t)) tagCatVotes.set(t, new Map())
    const m = tagCatVotes.get(t)
    m.set(c, (m.get(c) || 0) + weight)
  }

  const knownCategories = new Set()
  const hasSubTagsCats = new Set()

  const tagRows = db.prepare('SELECT name, category FROM tags').all()
  for (const r of tagRows) {
    const name = String(r.name || '').trim()
    const cat = String(r.category || '').trim()
    if (cat) knownCategories.add(cat)
    if (name && cat && name !== cat) {
      hasSubTagsCats.add(cat)
      addVote(name, cat, 3)
    }
  }

  // v1.0：同步纳入前端持久化到 settings('dict_overlay_v1') 的用户新增分类/标签，保证自动分类词表实时生效
  try {
    const ovRow = db.prepare("SELECT value FROM settings WHERE key = 'dict_overlay_v1'").get()
    if (ovRow && ovRow.value) {
      const ov = JSON.parse(ovRow.value)
      const hiddenCats = new Set(Array.isArray(ov?.hiddenCats) ? ov.hiddenCats.map((c) => String(c || '').trim()) : [])
      const rawCats = Array.isArray(ov?.cats) ? ov.cats : Array.isArray(ov?.extraCats) ? ov.extraCats : []
      for (const c of rawCats) {
        const cat = String(c || '').trim()
        if (cat && !hiddenCats.has(cat)) knownCategories.add(cat)
      }
      const rawTagsMap = (ov?.tags && typeof ov.tags === 'object' ? ov.tags : null) || (ov?.extraTags && typeof ov.extraTags === 'object' ? ov.extraTags : {})
      for (const [rawCat, list] of Object.entries(rawTagsMap)) {
        const cat = String(rawCat || '').trim()
        if (!cat || hiddenCats.has(cat)) continue
        knownCategories.add(cat)
        for (const t of Array.isArray(list) ? list : []) {
          const tag = String(t || '').trim()
          if (tag && tag !== cat) {
            hasSubTagsCats.add(cat)
            addVote(tag, cat, 3)
          }
        }
      }
    }
  } catch { /* ignore malformed dict_overlay_v1 */ }

  const recordRows = db.prepare(`
    SELECT content, summary, manual_category, manual_tag
    FROM records
    WHERE COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND COALESCE(manual_category, '') != ''
  `).all()
  for (const r of recordRows) {
    const cat = String(r.manual_category || '').trim()
    const tag = String(r.manual_tag || '').trim()
    if (cat) knownCategories.add(cat)
    if (cat && tag && tag !== cat) {
      hasSubTagsCats.add(cat)
      addVote(tag, cat, 2)
    }
  }

  const tagPrimaryCat = new Map()
  for (const [tag, votes] of tagCatVotes.entries()) {
    let bestCat = ''
    let bestW = -1
    for (const [cat, w] of votes.entries()) {
      if (w > bestW) { bestW = w; bestCat = cat }
    }
    if (bestCat) tagPrimaryCat.set(tag, bestCat)
  }

  // 构建文档词频：记录正文 + 显式标签锚点
  const docs = []
  for (const r of recordRows) {
    const cat = String(r.manual_category || '').trim()
    const tag = hasSubTagsCats.has(cat) ? String(r.manual_tag || '').trim() : ''
    const toks = tokenizeAutoClassify(`${r.content || ''}\n${r.summary || ''}`)
    if (toks.length) docs.push({ cat, tag, toks })
  }
  for (const [tag, cat] of tagPrimaryCat.entries()) {
    const toks = tokenizeAutoClassify(tag)
    if (toks.length) docs.push({ cat, tag, toks })
  }

  const totalDocs = Math.max(1, docs.length)
  const docFreq = new Map()
  const catDocCount = new Map()
  const tagDocCount = new Map()
  const catTokenCount = new Map()
  const tagTokenCount = new Map()

  for (const doc of docs) {
    catDocCount.set(doc.cat, (catDocCount.get(doc.cat) || 0) + 1)
    if (doc.tag) tagDocCount.set(doc.tag, (tagDocCount.get(doc.tag) || 0) + 1)
    const uniq = new Set(doc.toks)
    for (const t of uniq) docFreq.set(t, (docFreq.get(t) || 0) + 1)
    if (!catTokenCount.has(doc.cat)) catTokenCount.set(doc.cat, new Map())
    const cm = catTokenCount.get(doc.cat)
    for (const t of doc.toks) cm.set(t, (cm.get(t) || 0) + 1)
    if (doc.tag) {
      if (!tagTokenCount.has(doc.tag)) tagTokenCount.set(doc.tag, new Map())
      const tm = tagTokenCount.get(doc.tag)
      for (const t of doc.toks) tm.set(t, (tm.get(t) || 0) + 1)
    }
  }

  const catLookup = new Map()
  for (const cat of knownCategories) {
    const low = cat.toLowerCase()
    if (!catLookup.has(low)) catLookup.set(low, cat)
    const stripped = low.replace(/[\s/._-]+/g, '')
    if (stripped && !catLookup.has(stripped)) catLookup.set(stripped, cat)
  }

  const tagLookup = new Map()
  const tagStrippedDup = new Set()
  for (const tag of tagPrimaryCat.keys()) {
    const low = tag.toLowerCase()
    if (!tagLookup.has(low)) tagLookup.set(low, tag)
    const stripped = low.replace(/[\s/._-]+/g, '')
    if (stripped && stripped !== low) {
      if (tagLookup.has(stripped) && tagLookup.get(stripped) !== tag) tagStrippedDup.add(stripped)
      else tagLookup.set(stripped, tag)
    }
  }
  for (const dup of tagStrippedDup) tagLookup.delete(dup)

  // 剔除仅出现 1 次的纯中文噪声词（对样本 <= 3 条的新建/低频标签保留其 df=1 特征词并给温和降权）
  const prunedCjk = new Set()
  for (const [tok, df] of docFreq.entries()) {
    if (df <= 1 && /^[\u4e00-\u9fa5]+$/.test(tok)) prunedCjk.add(tok)
  }

  const catWeights = new Map()
  for (const [cat, counts] of catTokenCount.entries()) {
    const denom = (catDocCount.get(cat) || 0) + 6
    const wMap = new Map()
    for (const [tok, cnt] of counts.entries()) {
      if (prunedCjk.has(tok)) continue
      const idf = Math.log(1 + totalDocs / ((docFreq.get(tok) || 1) + 1))
      wMap.set(tok, Math.min(2.6, (cnt / denom) * idf))
    }
    catWeights.set(cat, wMap)
  }

  const tagWeights = new Map()
  for (const [tag, counts] of tagTokenCount.entries()) {
    const docCnt = tagDocCount.get(tag) || 0
    const isLowSample = docCnt <= 4 // 1 条锚点 + <=3 条记录
    const denom = docCnt + 6
    const wMap = new Map()
    for (const [tok, cnt] of counts.entries()) {
      const isPruned = prunedCjk.has(tok)
      if (isPruned && !isLowSample) continue
      const idf = Math.log(1 + totalDocs / ((docFreq.get(tok) || 1) + 1))
      const factor = isPruned ? 0.55 : 1
      wMap.set(tok, Math.min(2.6, (cnt / denom) * idf * factor))
    }
    tagWeights.set(tag, wMap)
  }

  return {
    version: dataVersion,
    knownCategories,
    hasSubTagsCats,
    tagPrimaryCat,
    catLookup,
    tagLookup,
    catWeights,
    tagWeights
  }
}

function getAutoClassifyModel() {
  if (!autoClassifyCache || autoClassifyCache.version !== dataVersion) {
    autoClassifyCache = buildAutoClassifyModel()
  }
  return autoClassifyCache
}

function resolveCategoryHint(model, hintCat) {
  const clean = String(hintCat || '').trim()
  if (!clean) return ''
  if (model.knownCategories.has(clean)) return clean
  const low = clean.toLowerCase()
  if (model.catLookup && model.catLookup.has(low)) return model.catLookup.get(low)
  const stripped = low.replace(/[\s/._-]+/g, '')
  if (stripped && model.catLookup && model.catLookup.has(stripped)) return model.catLookup.get(stripped)
  for (const cat of model.knownCategories) {
    if (cat.startsWith(clean) || clean.startsWith(cat)) return cat
  }
  return ''
}

function resolveLibraryTagName(model, rawTag) {
  const clean = String(rawTag || '').trim()
  if (!clean) return ''
  if (model.tagPrimaryCat.has(clean)) return clean
  const canon = canonicalTag(clean)
  if (canon && model.tagPrimaryCat.has(canon)) return canon
  const low = clean.toLowerCase()
  if (model.tagLookup && model.tagLookup.has(low)) return model.tagLookup.get(low)
  if (canon) {
    const cl = canon.toLowerCase()
    if (model.tagLookup && model.tagLookup.has(cl)) return model.tagLookup.get(cl)
  }
  const stripped = low.replace(/[\s/._-]+/g, '')
  if (stripped && model.tagLookup && model.tagLookup.has(stripped)) return model.tagLookup.get(stripped)
  return ''
}

/**
 * 严格按用户当前词库校验分类与标签（零库外自造词，含别名与大小写/符号归一）。
 * @returns {{ category: string, tag: string }}
 */
export function validateMetaAgainstLibrary(rawCat, rawTag) {
  const model = getAutoClassifyModel()
  const catText = String(rawCat || '').trim()
  const tagText = String(rawTag || '').trim()

  if (tagText) {
    const libTag = resolveLibraryTagName(model, tagText)
    if (libTag) {
      const libCat = model.tagPrimaryCat.get(libTag) || resolveCategoryHint(model, catText)
      if (libCat) {
        return {
          category: libCat,
          tag: model.hasSubTagsCats.has(libCat) ? libTag : ''
        }
      }
    }
  }
  if (catText) {
    // 兼容 AI 把具体标签误写到 category 字段的场景
    const asTag = resolveLibraryTagName(model, catText)
    if (asTag && !model.knownCategories.has(catText)) {
      const libCat = model.tagPrimaryCat.get(asTag) || ''
      if (libCat) return { category: libCat, tag: model.hasSubTagsCats.has(libCat) ? asTag : '' }
    }
    const libCat = resolveCategoryHint(model, catText)
    if (libCat) return { category: libCat, tag: '' }
  }
  return { category: '', tag: '' }
}

/**
 * 获取当日主导分类/标签及其有效词集合，供同日上下文温和加权与 AI Prompt 提示使用。
 */
function getDayContextProfile(date) {
  const d = String(date || '').trim()
  if (!d || !db) return null
  const rows = db.prepare(`
    SELECT content, summary, manual_category, manual_tag
    FROM records
    WHERE record_date = ?
      AND COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND TRIM(COALESCE(manual_category, '')) != ''
    ORDER BY id DESC
    LIMIT 16
  `).all(d)
  if (!rows.length) return null

  const catCounts = new Map()
  const pairCounts = new Map()
  for (const r of rows) {
    const c = String(r.manual_category || '').trim()
    const t = String(r.manual_tag || '').trim()
    if (!c) continue
    catCounts.set(c, (catCounts.get(c) || 0) + 1)
    const pk = c + '\u0000' + t
    pairCounts.set(pk, (pairCounts.get(pk) || 0) + 1)
  }
  let domCat = ''
  let domCatCnt = 0
  for (const [c, cnt] of catCounts.entries()) {
    if (cnt > domCatCnt) { domCatCnt = cnt; domCat = c }
  }
  if (!domCat || domCatCnt / rows.length < 0.6) return null

  let domTag = ''
  let domTagCnt = 0
  for (const [pk, cnt] of pairCounts.entries()) {
    const [c, t] = pk.split('\u0000')
    if (c === domCat && t && cnt > domTagCnt) {
      domTagCnt = cnt
      domTag = t
    }
  }
  // 若该大类下有标签但今日存在多种标签冲突且占比不足 60%，仅保留大类上下文
  if (domTag && domTagCnt / domCatCnt < 0.6) domTag = ''

  const contextTokens = new Set()
  for (const r of rows) {
    const c = String(r.manual_category || '').trim()
    const t = String(r.manual_tag || '').trim()
    if (c !== domCat || (domTag && t && t !== domTag)) continue
    for (const tok of tokenizeAutoClassify(`${r.content || ''}\n${r.summary || ''}`)) {
      contextTokens.add(tok)
    }
  }
  return { category: domCat, tag: domTag, count: domCatCnt, contextTokens }
}

/**
 * 组装紧凑的用户词库树与当日上下文，供 ai.js 单日总结 Prompt 注入（控制在 ~150-200 Token）。
 */
export function getTaxonomyContextForAI(date = '') {
  if (!db) return { categories: [], treeText: '', dayHint: '' }
  const model = getAutoClassifyModel()
  const grouped = new Map()
  for (const cat of model.knownCategories) grouped.set(cat, [])
  for (const [tag, cat] of model.tagPrimaryCat.entries()) {
    if (!grouped.has(cat)) grouped.set(cat, [])
    grouped.get(cat).push(tag)
  }
  const lines = []
  let charBudget = 560
  for (const [cat, tags] of grouped.entries()) {
    const line = tags.length > 0 ? `${cat}: ${tags.slice(0, 14).join(', ')}` : cat
    if (lines.length > 0 && line.length + 1 > charBudget) break
    lines.push(line)
    charBudget -= line.length + 1
  }
  let dayHint = ''
  const targetDate = String(date || '').trim() || new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const dayProf = getDayContextProfile(targetDate)
  if (dayProf && dayProf.category) {
    dayHint = dayProf.tag ? `${dayProf.category}/${dayProf.tag}` : dayProf.category
  }
  return {
    categories: [...model.knownCategories],
    treeText: lines.join('\n'),
    dayHint
  }
}

/**
 * 本地零 API 毫秒级自动分类（Scheme B：高置信匹配才回填，低置信留空不误归「日常复盘」）。
 * 1) 优先结合库内 tags / records 动态词表与核心技术规则；
 * 2) 若命中无子标签分类（如 日常复盘 / AI提示词 / 健身 等），强制 tag 为空串。
 * @param {string} text
 * @returns {{ category: string, tag: string, score: number }}
 */
const ANALOGY_CLAUSE_RE = /(?:^|[，。；,\s(（])(?:好比|类似(?:于)?|就像|犹如|如同|好似|相当于|不同于|区别于|对比|相较于|相比于|不像|而非|而不是|跟.{1,10}(?:类似|一样|差不多))[^，。；\n)）]*/gi

function splitAnalogyClauses(src) {
  const analogyParts = []
  const primary = src.replace(ANALOGY_CLAUSE_RE, (m) => {
    analogyParts.push(m)
    return ' '
  }).replace(/\s+/g, ' ').trim()
  return {
    primaryText: primary || src,
    analogyText: analogyParts.join(' ').trim()
  }
}

function compareScorePair(aScore, aKey, bScore, bKey) {
  if (Math.abs(aScore - bScore) > 1e-9) return aScore > bScore ? 1 : -1
  return String(aKey).localeCompare(String(bKey), 'zh-Hans-CN') < 0 ? 1 : -1
}

export function autoClassifyText(text, opts = {}) {
  const src = String(text || '').trim()
  if (!src || !/[a-zA-Z0-9\u4e00-\u9fa5]/.test(src)) return { category: '', tag: '', score: 0 }

  const model = getAutoClassifyModel()
  const catScores = new Map()
  const tagScores = new Map()
  const addCatScore = (cat, delta) => {
    if (!cat || !delta) return
    catScores.set(cat, (catScores.get(cat) || 0) + delta)
  }
  const addTagScore = (tag, delta, fallbackCat = '') => {
    if (!tag || !delta) return
    const libTag = resolveLibraryTagName(model, tag)
    if (!libTag) {
      const resolvedCat = resolveCategoryHint(model, fallbackCat)
      if (resolvedCat) addCatScore(resolvedCat, delta * 0.9)
      return
    }
    tagScores.set(libTag, (tagScores.get(libTag) || 0) + delta)
    const targetCat = model.tagPrimaryCat.get(libTag) || resolveCategoryHint(model, fallbackCat)
    if (targetCat) addCatScore(targetCat, delta * 0.9)
  }

  // v1.0 (BUG-A-P1-01)：拆分「类似/相当于/不同于…」等类比从句降权为 0.15x，防止类比词反客为主
  const { primaryText, analogyText } = splitAnalogyClauses(src)
  const matchedLayer1Tags = new Set()

  const applyLayer1 = (segment, weightScale, recordMatched) => {
    if (!segment) return
    for (const rule of AUTO_CLASSIFY_RULES) {
      let hits = 0
      for (const re of rule.patterns) {
        if (re.test(segment)) hits++
      }
      if (hits > 0) {
        const bonus = (1.6 + Math.min(2.4, (hits - 1) * 0.85)) * weightScale
        const ruleCandidates = [rule.tag, ...(Array.isArray(rule.aliases) ? rule.aliases : [])].filter(Boolean)
        let libTag = ''
        for (const cand of ruleCandidates) {
          libTag = resolveLibraryTagName(model, cand)
          if (libTag) break
        }
        if (libTag) {
          addTagScore(libTag, bonus, rule.category)
          if (recordMatched) matchedLayer1Tags.add(libTag)
        } else {
          const resolvedCat = resolveCategoryHint(model, rule.category)
          if (resolvedCat) addCatScore(resolvedCat, bonus)
        }
      }
    }
    const lowerSeg = segment.toLowerCase()
    for (const [tag, cat] of model.tagPrimaryCat.entries()) {
      // 消除 Layer1 规则与 tagPrimaryCat 字面匹配的双重叠加计数
      if (matchedLayer1Tags.has(tag)) continue
      const lt = tag.toLowerCase()
      if (lt.length < 2) continue
      let hitLiteral = false
      if (/^[a-z0-9_.+-]+$/.test(lt)) {
        const escaped = lt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'i')
        hitLiteral = re.test(lowerSeg)
      } else if (/[a-z0-9]/.test(lt) && /[/\s-]/.test(lt)) {
        // 支持 CI/CD → cicd / ci cd / ci/cd 等变体匹配
        const parts = lt.split(/[/\s-]+/).filter(Boolean).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        if (parts.length >= 2) {
          const re = new RegExp(`(?:^|[^a-z0-9_])${parts.join('[/\\s-]*')}(?=$|[^a-z0-9_])`, 'i')
          hitLiteral = re.test(lowerSeg)
        } else {
          hitLiteral = lowerSeg.includes(lt)
        }
      } else {
        hitLiteral = lowerSeg.includes(lt)
      }
      if (hitLiteral) addTagScore(tag, 1.45 * weightScale, cat)
    }
  }

  applyLayer1(primaryText, 1, true)
  if (analogyText) applyLayer1(analogyText, 0.15, false)

  // Layer 2：Laplace 平滑词频 + IDF 权重打分（主句 1.0x，仅出现于类比句的 token 0.15x）
  const primaryTokens = new Set(tokenizeAutoClassify(primaryText))
  const analogyTokens = new Set(tokenizeAutoClassify(analogyText))
  const scoreTokens = (tokSet, weightScale) => {
    for (const tok of tokSet) {
      for (const [cat, wMap] of model.catWeights.entries()) {
        const w = wMap.get(tok)
        if (w) addCatScore(cat, w * weightScale)
      }
      for (const [tag, wMap] of model.tagWeights.entries()) {
        const w = wMap.get(tok)
        if (w) addTagScore(tag, w * weightScale, model.tagPrimaryCat.get(tag) || '')
      }
    }
  }
  scoreTokens(primaryTokens, 1)
  if (analogyTokens.size > 0) {
    const onlyAnalogy = new Set([...analogyTokens].filter((t) => !primaryTokens.has(t)))
    scoreTokens(onlyAnalogy, 0.15)
  }

  const pickBest = () => {
    let bTag = ''
    let bTagScore = 0
    for (const [tag, sc] of tagScores.entries()) {
      if (sc > bTagScore || (bTag && Math.abs(sc - bTagScore) <= 1e-9 && compareScorePair(sc, tag, bTagScore, bTag) > 0)) {
        bTagScore = sc
        bTag = tag
      }
    }
    let bCat = ''
    let bCatScore = 0
    for (const [cat, sc] of catScores.entries()) {
      if (sc > bCatScore || (bCat && Math.abs(sc - bCatScore) <= 1e-9 && compareScorePair(sc, cat, bCatScore, bCat) > 0)) {
        bCatScore = sc
        bCat = cat
      }
    }
    return { bestTag: bTag, bestTagScore: bTagScore, bestCat: bCat, bestCatScore: bCatScore }
  }

  let { bestTag, bestTagScore, bestCat, bestCatScore } = pickBest()
  let effectiveScore = Math.max(bestTagScore, bestCatScore)

  // Layer 3（v1.0）：保守型同日上下文主题加权（仅在边缘分或存在同日主题词重叠时温和助推，闲聊/无关文本绝不强拉）
  const ctxDate = opts && typeof opts === 'object' ? String(opts.date || '').trim() : ''
  if (ctxDate && effectiveScore < AUTO_CLASSIFY_MIN_SCORE && primaryTokens.size >= 1) {
    const dayProf = getDayContextProfile(ctxDate)
    if (dayProf && dayProf.category) {
      let otherCatMax = 0
      for (const [cat, sc] of catScores.entries()) {
        if (cat !== dayProf.category && sc > otherCatMax) otherCatMax = sc
      }
      if (otherCatMax < 0.7) {
        const domCatSc = catScores.get(dayProf.category) || 0
        const domTagSc = dayProf.tag ? (tagScores.get(dayProf.tag) || 0) : 0
        let overlapCount = 0
        for (const tok of primaryTokens) {
          if (dayProf.contextTokens.has(tok)) overlapCount++
        }
        const hasMarginal = Math.max(domCatSc, domTagSc) >= 0.45
        const hasOverlap = overlapCount >= 1 && (dayProf.count >= 2 || overlapCount >= 2 || Math.max(domCatSc, domTagSc) >= 0.2)
        if (hasMarginal || hasOverlap) {
          const boost = overlapCount >= 2 ? 1.15 : 0.95
          if (dayProf.tag) addTagScore(dayProf.tag, boost, dayProf.category)
          else addCatScore(dayProf.category, boost)
          ;({ bestTag, bestTagScore, bestCat, bestCatScore } = pickBest())
          effectiveScore = Math.max(bestTagScore, bestCatScore)
        }
      }
    }
  }

  if (effectiveScore < AUTO_CLASSIFY_MIN_SCORE) {
    return { category: '', tag: '', score: effectiveScore }
  }

  let finalCat = bestCat
  let finalTag = ''
  if (bestTag && bestTagScore >= 1.25) {
    const tagCat = model.tagPrimaryCat.get(bestTag) || finalCat
    if (tagCat && (!finalCat || tagCat === finalCat || bestTagScore >= bestCatScore * 0.85)) {
      finalCat = tagCat
      finalTag = bestTag
    }
  }
  if (!finalCat && bestTag) {
    finalCat = model.tagPrimaryCat.get(bestTag) || ''
    finalTag = bestTag
  }
  if (finalCat && !model.hasSubTagsCats.has(finalCat)) {
    finalTag = ''
  } else if (finalCat && !finalTag) {
    let subTag = ''
    let subScore = 0
    for (const [tag, sc] of tagScores.entries()) {
      if (model.tagPrimaryCat.get(tag) === finalCat && sc > subScore) {
        subScore = sc
        subTag = tag
      }
    }
    if (subTag && subScore >= 0.9) finalTag = subTag
  }

  if (!finalCat) return { category: '', tag: '', score: effectiveScore }
  return { category: finalCat, tag: finalTag, score: effectiveScore }
}

export function getRecordMetaById(recordId) {
  const row = db.prepare('SELECT id, record_date, manual_category, manual_tag FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  return {
    id: row.id,
    recordDate: row.record_date || '',
    manualCategory: row.manual_category || '',
    manualTag: row.manual_tag || ''
  }
}

/**
 * 初始化数据库：创建目录、打开连接、建表
 * @param {string} dataDir 数据目录
 * @returns {string} 数据库文件的完整路径
 */
export function initDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true }) // 目录不存在就创建
  const dbPath = path.join(dataDir, 'study-review.db')
  db = new Database(dbPath)
  __g.__SR_DB_CONN = db
  dbFilePath = dbPath
  autoClassifyCache = null
  quickSearchCache = null
  db.pragma('journal_mode = WAL') // WAL 模式：读写更稳定，断电不易损坏
  db.pragma('foreign_keys = ON')  // 开启外键约束（删记录时子数据联动删除）
  // v76.92 模块 2：工业级 PRAGMA 性能调优（try/catch 包裹，兼容不同平台与沙盒环境）
  for (const p of [
    'synchronous = NORMAL',
    'temp_store = MEMORY',
    'cache_size = -16000',
    'mmap_size = 67108864'
  ]) {
    try {
      db.pragma(p)
    } catch {
      /* 单项 PRAGMA 不支持时静默跳过 */
    }
  }
  createTables()
  return dbPath
}

/**
 * v76.28：当前主库文件路径。未初始化时返回空串（调用方自行降级）。
 * @returns {string}
 */
export function getDatabaseFilePath() {
  return dbFilePath
}

/**
 * v76.28：把 WAL 内存日志全量刷进主库文件（`wal_checkpoint(TRUNCATE)`）。
 *
 * 为什么退出快照前必须做这一步：本库跑在 WAL 模式下，最近写入可能还躺在
 * `study-review.db-wal` 里没并入主库。此时直接复制 `study-review.db` 会拿到
 * **缺尾部数据**的旧状态 —— 用户会觉得"我刚记的那条丢了"。
 * TRUNCATE 档位在合并后还会把 WAL 文件截断为空，使主库文件自成一份完整快照。
 *
 * ⚠️ 时间预算（需求硬指标 0.1s）：better-sqlite3 默认 busy_timeout 是 5s，
 *    退出瞬间若恰有读事务未释放，checkpoint 会**干等 5 秒**把退出卡死。
 *    故这里临时把 busy_timeout 压到 150ms，做完立刻还原 —— 宁可这次少合并一点
 *    （WAL 里的数据仍在，下次启动自动并入），也绝不能让用户等窗口关闭。
 *
 * @returns {{ok:boolean, busy:number, log:number, checkpointed:number, ms:number, error:string}}
 */
export function checkpointWal() {
  const t0 = Date.now()
  const out = { ok: false, busy: -1, log: -1, checkpointed: -1, ms: 0, error: '' }
  if (!db) {
    out.error = 'db-not-open'
    out.ms = Date.now() - t0
    return out
  }
  let prev = 5000
  try {
    try { prev = Number(db.pragma('busy_timeout', { simple: true })) || 5000 } catch { /* 读不到就用默认值 */ }
    db.pragma('busy_timeout = 150')
    const row = db.pragma('wal_checkpoint(TRUNCATE)')
    const r = Array.isArray(row) ? row[0] : row
    if (r && typeof r === 'object') {
      out.busy = Number(r.busy) || 0
      out.log = Number(r.log) || 0
      out.checkpointed = Number(r.checkpointed) || 0
      out.ok = out.busy === 0
    } else {
      out.ok = true
    }
  } catch (err) {
    out.error = (err && err.message) || String(err)
  } finally {
    try { db.pragma(`busy_timeout = ${prev}`) } catch { /* 还原失败无副作用 */ }
    out.ms = Date.now() - t0
  }
  return out
}

/** 建表。IF NOT EXISTS：表已存在就跳过，所以重复启动不会报错、不会丢数据 */
function createTables() {
  db.exec(`
    -- 记录表：每点一次"生成总结"就新增一条记录（同一天可以有多条）
    -- ai_provider：这条记录当时用哪家 AI 生成（deepseek/kimi/glm/qwen/claude-manual），仅作追溯
    -- period_type：总结周期（day=日 / week=周 / month=月 / year=年，Claude 手动通道可生成周期总结）
    -- period_range：周期的时间范围文字（如 "2026-08-24 ~ 2026-08-30"），仅周期总结有值
    -- deleted_at：v76.42 软删除时间。'' = 正常；非空 = 已在回收站，超过 30 天自动物理清理
    CREATE TABLE IF NOT EXISTS records (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      record_date  TEXT NOT NULL,                -- 归属日期，格式 YYYY-MM-DD
      content      TEXT NOT NULL,                -- 你输入的原始文字（周期总结=该周期内容汇总）
      summary      TEXT,                         -- AI 生成的小段总结
      ai_provider  TEXT DEFAULT '',              -- 生成时使用的 AI 服务商（追溯用）
      period_type  TEXT DEFAULT 'day',           -- 周期类型：day/week/month/year
      period_range TEXT DEFAULT '',              -- 周期时间范围描述
      raw_response TEXT,                         -- AI 返回的原始内容（排查问题用）
      created_at   TEXT DEFAULT (datetime('now','localtime')), -- 创建时间（本地时区）
      deleted_at   TEXT DEFAULT ''                -- v76.42 软删除时间（''=正常；有值=已在回收站）
    );

    -- 要点表：一条记录里 AI 提取出多个知识点/感悟，树状层级用 parent_id 表达
    CREATE TABLE IF NOT EXISTS points (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id  INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
      content    TEXT NOT NULL,                  -- 要点内容
      category   TEXT NOT NULL,                  -- 大类：运维技术 / 英语 / 日常复盘 …
      tag        TEXT DEFAULT '',                -- 具体标签（可由用户自定义）
      parent_id  INTEGER REFERENCES points(id) ON DELETE CASCADE, -- 父要点（思维导图连线用）
      sort_order INTEGER DEFAULT 0               -- 同级要点的排序
    );

    -- 要点关联表：记录任意两个要点之间的连线。
    -- 阶段 1 树状导图只用到 parent_id；阶段 3 的自由网状图会用这张表存自定义连线，
    -- 表结构先建好，以后升级不用改数据库。
    CREATE TABLE IF NOT EXISTS point_links (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      from_point_id INTEGER NOT NULL REFERENCES points(id) ON DELETE CASCADE,
      to_point_id   INTEGER NOT NULL REFERENCES points(id) ON DELETE CASCADE,
      link_type     TEXT DEFAULT 'tree'          -- tree=AI生成的父子关系 / custom=手动添加
    );

    -- 配置表：简单的键值对。存"隐私弹窗已确认"等标志；阶段 4 的提醒时间也放这里
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    -- 标签库表：预设标签 + 用户自定义 + AI 自动入库的新标签
    -- source: preset=系统预设 / custom=用户自定义 / ai=AI 提炼后自动入库
    CREATE TABLE IF NOT EXISTS tags (
      name       TEXT PRIMARY KEY,
      category   TEXT DEFAULT '',                  -- 归属大类（如 运维技术 / 日常复盘），可空
      source     TEXT DEFAULT 'custom',            -- preset / custom / ai
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 周期总结专表：每次生成周/月/年总结都追加保存，避免刷新或重启后丢失
    CREATE TABLE IF NOT EXISTS period_summaries (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      period_type  TEXT NOT NULL,                  -- week / month / year
      period_start TEXT NOT NULL,                  -- 周期开始日期 YYYY-MM-DD
      period_end   TEXT NOT NULL,                  -- 周期结束日期 YYYY-MM-DD
      period_label TEXT DEFAULT '',                -- 界面展示文字，如 2026-08-24 ~ 2026-08-30
      content      TEXT NOT NULL,                  -- 总结正文
      record_count INTEGER DEFAULT 0,              -- 生成时覆盖的记录数
      generated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 常用查询字段加索引，数据多了以后查询依然快
    -- 图片附件表：记录与图片文件的关联（文件本体在 data/images/，库里只存文件名）
    CREATE TABLE IF NOT EXISTS record_images (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id  INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
      filename   TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0
    );

    -- v1.0：单图软删除暂存表（保留 30 天；逾期/彻底删除后再移入 Windows 回收站）
    CREATE TABLE IF NOT EXISTS deleted_images (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id   INTEGER NOT NULL,
      record_date TEXT NOT NULL DEFAULT '',
      filename    TEXT NOT NULL,
      deleted_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_images_deleted_at ON deleted_images(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_deleted_images_filename ON deleted_images(filename);

    -- 文件附件表（非图片：文档/代码/PDF/DOCX）：文件本体在 data/files/，库里存文件名 + 原始名 + 解析出的纯文本
    -- text_content 用于：①生成总结时连同输入一起发给 AI ②补做总结时可复用，无需重读文件
    CREATE TABLE IF NOT EXISTS record_files (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id     INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
      filename      TEXT NOT NULL,                -- 落盘文件名（如 f_1693...py）
      original_name TEXT DEFAULT '',              -- 原始文件名（展示用，如 "脚本.py"）
      text_content  TEXT DEFAULT '',              -- 解析出的纯文本（供 AI 分析 / 补做复用）
      sort_order    INTEGER DEFAULT 0
    );

    -- 行动建议表（历史回顾「行动建议」视图）：一个周期一份
    CREATE TABLE IF NOT EXISTS action_suggestions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      period_type  TEXT NOT NULL,                 -- week / month / year
      period_start TEXT NOT NULL,
      period_end   TEXT NOT NULL,
      generated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 行动建议条目：三大模块（action=行动点 / pitfall=避坑反思 / question=待验证问题），可勾选完成
    -- sources：该条建议的来源日期 JSON 数组（如 ["2026-09-03","2026-09-05"]），增量同步用；
    --          "[]" 表示来源未知（老数据 / AI 未标注），删除日期时永不自动移除
    CREATE TABLE IF NOT EXISTS action_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      suggestion_id INTEGER NOT NULL REFERENCES action_suggestions(id) ON DELETE CASCADE,
      module        TEXT NOT NULL,                -- action | pitfall | question
      content       TEXT NOT NULL,
      done          INTEGER DEFAULT 0,
      sort_order    INTEGER DEFAULT 0,
      sources       TEXT DEFAULT '[]'
    );

    -- 行动建议同步状态表：以「日期」为最小单位记录某周期内每天的内容指纹（SHA-256），
    -- 用于「行动建议」增量同步（FULL / REVISE / 仅删除 / 无操作 四分支的差异检测）。
    -- 周 / 月 / 年各自独立维护（period_type + period_start + period_end + record_date 唯一），互不共享。
    -- sync_status：synced=该日期已同步进建议 / pending=上次同步失败，下次点击需重试
    CREATE TABLE IF NOT EXISTS action_sync_states (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      period_type    TEXT NOT NULL,               -- week / month / year
      period_start   TEXT NOT NULL,
      period_end     TEXT NOT NULL,
      record_date    TEXT NOT NULL,               -- 同步最小单位：日期（同一天多条记录聚合为一个单元）
      source_hash    TEXT NOT NULL,               -- 当天 content+summary 按 id 升序拼接后的 SHA-256
      sync_status    TEXT NOT NULL DEFAULT 'synced',
      last_synced_at TEXT,
      created_at     TEXT DEFAULT (datetime('now','localtime')),
      updated_at     TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 行动点「全局完成状态」注册表（v57）：以规范化文本为唯一标识，跨周期 / 跨生成共享。
    -- 解决两个痛点：
    --   ① 跨范围漫游一致：某一周勾选的行动点，切到月 / 年或其它包含同文本的视图时自动呈现已勾选；
    --   ② 重新生成不丢状态：重新生成（API / Claude 手动）后，文本匹配的历史已完成项自动继承勾选。
    -- item_key = 文本规范化后的键（去掉所有空白字符 + 去掉尾部标点）；text 保留原文便于展示与排查。
    -- completed_at 只在「完成」时写入；取消勾选清空，再次完成重新计时。
    CREATE TABLE IF NOT EXISTS action_item_states (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      item_key     TEXT NOT NULL,                  -- 文本唯一标识（规范化）
      text         TEXT NOT NULL DEFAULT '',       -- 原始文本（冗余保存，便于展示/排查）
      module       TEXT DEFAULT '',                -- 最近一次所属模块（action/pitfall/question）
      completed    INTEGER DEFAULT 0,              -- 0=未完成 / 1=已完成
      completed_at TEXT,                           -- 完成时间戳（本地时区）
      period_type  TEXT DEFAULT '',                -- 最近一次状态变更所在周期粒度
      period_key   TEXT DEFAULT '',                -- 最近一次状态变更所在周期范围（start~end）
      created_at   TEXT DEFAULT (datetime('now','localtime')),
      updated_at   TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 个人记忆卡片（设置页「个人记忆」）：仅本地存储与管理，
    -- 暂不注入任何 AI 调用（红线：绝不调用外部 API 解析记忆数据）
    CREATE TABLE IF NOT EXISTS memory_cards (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      category   TEXT NOT NULL DEFAULT '',        -- 分类（如「你」「主题」）
      title      TEXT NOT NULL DEFAULT '',        -- 卡片标题
      summary    TEXT DEFAULT '',                 -- 一句话摘要
      detail     TEXT DEFAULT '',                 -- 详情多行文本
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    -- 艾宾浩斯间隔复习卡（v75「记忆复习」页）：一条 day 记录 = 一张卡。
    -- ⚠️ 与上面的 memory_cards（设置页「个人记忆」，存的是知识库个人记忆）完全独立：
    --    memory_cards 没有 record_id 概念，语义是「关于我的事实」；
    --    review_cards 语义是「我写过的复盘要复习」，靠 record_id 与 records 一对一。
    --    两者绝不合并，避免污染个人记忆数据。
    CREATE TABLE IF NOT EXISTS review_cards (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id        INTEGER NOT NULL UNIQUE REFERENCES records(id) ON DELETE CASCADE,
      state            TEXT    NOT NULL DEFAULT 'new',   -- new 新卡 / review 复习中 / mastered 已掌握
      interval_days    INTEGER NOT NULL DEFAULT 0,       -- 当前复习间隔（天）
      repetition       INTEGER NOT NULL DEFAULT 0,       -- 连续「掌握」次数
      ease_factor      REAL    NOT NULL DEFAULT 2.5,     -- 难度因子（默认 2.5，本版仅记录）
      due_date         TEXT    NOT NULL DEFAULT '',      -- 下次复习日期 YYYY-MM-DD
      last_reviewed_at TEXT    DEFAULT '',               -- 上次复习时间
      review_count     INTEGER NOT NULL DEFAULT 0,       -- 累计复习次数
      created_at       TEXT    DEFAULT (datetime('now','localtime')),
      updated_at       TEXT    DEFAULT (datetime('now','localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_review_cards_due   ON review_cards(due_date);
    CREATE INDEX IF NOT EXISTS idx_review_cards_state ON review_cards(state);

    CREATE INDEX IF NOT EXISTS idx_records_date  ON records(record_date);
    CREATE INDEX IF NOT EXISTS idx_points_record ON points(record_id);
    CREATE INDEX IF NOT EXISTS idx_record_files_record ON record_files(record_id);
    CREATE INDEX IF NOT EXISTS idx_record_images_record ON record_images(record_id);
    CREATE INDEX IF NOT EXISTS idx_points_tag ON points(tag);
    CREATE INDEX IF NOT EXISTS idx_points_category ON points(category);
    CREATE INDEX IF NOT EXISTS idx_action_items_suggestion ON action_items(suggestion_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_period_summaries_unique
      ON period_summaries(period_type, period_start, period_end);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_suggestions_unique
      ON action_suggestions(period_type, period_start, period_end);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_sync_states_unique
      ON action_sync_states(period_type, period_start, period_end, record_date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_item_states_key
      ON action_item_states(item_key);

    -- v76.47 快捷打卡双模频次加权（Frecency）：query='' 表示「呼出时未输入」的全局模式，
    -- 其余存触发置顶时的原始关键词（trim + 小写归一）。PK 限定 (query, record_id)。
    CREATE TABLE IF NOT EXISTS search_frecency (
      query          TEXT    NOT NULL DEFAULT '',
      record_id      INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
      pick_count     INTEGER NOT NULL DEFAULT 0,
      last_picked_at TEXT    DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (query, record_id)
    );
    CREATE INDEX IF NOT EXISTS idx_search_frecency_query ON search_frecency(query, pick_count);

    -- v76.51 分类 / 标签的「被选频次」：用户在「修改分类」「统一设置」「仅保存」里
    -- 应用或保存某个分类（/标签）就 +1。下拉候选按它降序排列（没被选过的保持原有
    -- 默认顺序排在后面），**不显示任何次数**。kind: 'category' | 'tag'。
    CREATE TABLE IF NOT EXISTS meta_usage (
      kind           TEXT    NOT NULL,
      name           TEXT    NOT NULL,
      use_count      INTEGER NOT NULL DEFAULT 0,
      last_used_at   TEXT    DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (kind, name)
    );

    -- v76.95 离线随身复习包的「回传日志」（幂等去重表）。
    --   id = 客户端生成的唯一串（cardId|action|rating|studiedAt），同一份进度码
    --   反复导入只会被接受一次；studied_at 记录**旅途中的真实学习时刻**，
    --   回放时按它推算 due_date，避免 7 天记录在导入当天塌成同一天。
    CREATE TABLE IF NOT EXISTS offline_review_logs (
      id          TEXT PRIMARY KEY,
      card_id     INTEGER NOT NULL,
      rating      INTEGER NOT NULL DEFAULT 0,
      action      TEXT    NOT NULL DEFAULT 'rate',
      studied_at  TEXT    NOT NULL,
      imported_at TEXT    DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_offline_logs_card ON offline_review_logs(card_id);
  `)

  // ---- 轻量迁移：老版本建的表缺新列时自动补上 ----
  // （SQLite 没有 ADD COLUMN IF NOT EXISTS，所以先查表结构再决定）
  // ⚠️ 数据安全承诺：本应用对数据库只有两种操作——
  //   ① CREATE TABLE IF NOT EXISTS（只在表不存在时创建）
  //   ② ALTER TABLE ADD COLUMN（只加列，不加约束不重建）
  // 永远不会 DROP TABLE / DELETE 全表 / 重建已有结构，历史数据安全。
  const recordCols = new Map(db.prepare('PRAGMA table_info(records)').all().map((c) => [c.name, c]))
  if (!recordCols.has('ai_provider')) {
    db.exec("ALTER TABLE records ADD COLUMN ai_provider TEXT DEFAULT ''")
  }
  if (!recordCols.has('period_type')) {
    db.exec("ALTER TABLE records ADD COLUMN period_type TEXT DEFAULT 'day'")
  }
  if (!recordCols.has('period_range')) {
    db.exec("ALTER TABLE records ADD COLUMN period_range TEXT DEFAULT ''")
  }
  if (!recordCols.has('manual_category')) {
    // 仅保存时用户可手动选择分类（如：运维技术 / 日常复盘）
    db.exec("ALTER TABLE records ADD COLUMN manual_category TEXT DEFAULT ''")
  }
  if (!recordCols.has('manual_tag')) {
    db.exec("ALTER TABLE records ADD COLUMN manual_tag TEXT DEFAULT ''")
  }
  // v76.42：软删除标记。'' = 正常可见；非空 = 已进回收站（30 天后物理清理）。
  // ⚠️ 老库升级后既有记录全部为 ''（照常可见），与本版之前行为**完全一致**，零回归。
  if (!recordCols.has('deleted_at')) {
    db.exec("ALTER TABLE records ADD COLUMN deleted_at TEXT DEFAULT ''")
  }
  // 依赖迁移列（period_type / deleted_at）的索引必须在补列完成之后再建，避免老库升级启动报错
  db.exec('CREATE INDEX IF NOT EXISTS idx_records_day_active ON records(period_type, deleted_at, record_date DESC, created_at DESC)')
  // v76.50：打卡被选频次**落到记录本体**。为什么不再只用 search_frecency：
  //   那张表按 (query, record_id) 分桶，旧榜单只统计 query='' 的桶 —— 用户在「?关键词」态
  //   选中的每一次都记进了各自关键词的桶，永远不进榜单 → 用户看到「我天天用打卡，
  //   pick_count>0 却只有寥寥几条」。现在统一在 records 上累加，跨模式聚合，口径唯一。
  //   迁移时把历史频次一次性回填（只在列**首次**被创建的那一次执行，绝不重复累加）。
  if (!recordCols.has('pick_count')) {
    db.exec('ALTER TABLE records ADD COLUMN pick_count INTEGER NOT NULL DEFAULT 0')
    db.exec('ALTER TABLE records ADD COLUMN last_picked_at TEXT')
    recordCols.set('pick_count', { name: 'pick_count' })
    recordCols.set('last_picked_at', { name: 'last_picked_at' })
    db.exec(`UPDATE records SET
               pick_count = COALESCE((SELECT SUM(f.pick_count) FROM search_frecency f WHERE f.record_id = records.id), 0),
               last_picked_at = (SELECT MAX(f.last_picked_at) FROM search_frecency f WHERE f.record_id = records.id)
             WHERE EXISTS (SELECT 1 FROM search_frecency f WHERE f.record_id = records.id)`)
  }
  if (!recordCols.has('last_picked_at')) {
    db.exec('ALTER TABLE records ADD COLUMN last_picked_at TEXT')
    recordCols.set('last_picked_at', { name: 'last_picked_at' })
  }

  // 行动建议增量同步：老库的 action_items 补 sources 列（默认 "[]" = 来源未知）
  const actionItemCols = new Set(db.prepare('PRAGMA table_info(action_items)').all().map((c) => c.name))
  if (!actionItemCols.has('sources')) {
    db.exec("ALTER TABLE action_items ADD COLUMN sources TEXT DEFAULT '[]'")
  }

  // v76.28：复习卡「软挂起」标记。
  //   0 = 活跃（照常进每日复习流）；1 = 已挂起（用户点了「不再复习」，彻底移出复习流但**不删卡**）。
  // ⚠️ 为什么用软挂起而不是直接 DELETE 卡片：
  //   ① 卡片与 records 是一对一，删卡等于「这条复盘从此不能被复习」且丢失全部复习历史
  //      （review_count / interval / due_date 全没了），用户后悔时无法还原；
  //   ② 「不再复习」是**用户意图**，不是数据错误 —— 意图就该能被撤销（恢复复习按钮）。
  // ⚠️ ALTER TABLE ADD COLUMN 带 NOT NULL 时 SQLite 要求必须有非空 DEFAULT —— 这里是 DEFAULT 0，合法。
  //    老库升级后所有既有卡片自动为 0（活跃），行为与本版之前**完全一致**，零回归。
  const reviewCardCols = new Set(db.prepare('PRAGMA table_info(review_cards)').all().map((c) => c.name))
  if (!reviewCardCols.has('suspended')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('suspended_at')) {
    db.exec("ALTER TABLE review_cards ADD COLUMN suspended_at TEXT DEFAULT ''")
  }
  // v1.0：接入 ts-fsrs 记忆调度引擎 —— 仅幂等增量加列，绝不重建原表、绝不批量改写存量 due_date/state
  if (!reviewCardCols.has('fsrs_stability')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_stability REAL DEFAULT NULL')
  }
  if (!reviewCardCols.has('fsrs_difficulty')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_difficulty REAL DEFAULT NULL')
  }
  if (!reviewCardCols.has('fsrs_elapsed_days')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_elapsed_days INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('fsrs_scheduled_days')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_scheduled_days INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('fsrs_reps')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_reps INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('fsrs_lapses')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_lapses INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('fsrs_state')) {
    db.exec('ALTER TABLE review_cards ADD COLUMN fsrs_state INTEGER NOT NULL DEFAULT 0')
  }
  if (!reviewCardCols.has('fsrs_last_review')) {
    db.exec("ALTER TABLE review_cards ADD COLUMN fsrs_last_review TEXT DEFAULT ''")
  }

  // v57：把历史上已勾选的条目补种进「全局完成状态」注册表（幂等：INSERT OR IGNORE，已有状态不覆盖）
  // 这样升级前勾过的条目升级后依然是已完成，且立刻获得跨周期 / 重新生成的继承能力。
  const seedState = db.prepare(`INSERT OR IGNORE INTO action_item_states (item_key, text, module, completed, completed_at)
                                VALUES (?, ?, ?, 1, datetime('now','localtime'))`)
  const seedDone = db.transaction(() => {
    for (const r of db.prepare('SELECT module, content FROM action_items WHERE done = 1').all()) {
      const key = normalizeActionKey(r.content)
      if (key) seedState.run(key, String(r.content || ''), String(r.module || ''))
    }
  })
  seedDone()

  // ---- 开源版首次冷启动：幂等写入 4 个极简日常一级大类（0 预设二级标签，用户删改后重启绝不复生） ----
  const PRESET_CATEGORY_TAGS = {}
  const OSS_STARTER_CATS_KEY = 'oss_starter_cats_seeded_v1'
  const ossStarterSeeded = db.prepare('SELECT value FROM settings WHERE key = ?').get(OSS_STARTER_CATS_KEY)
  if (!ossStarterSeeded || ossStarterSeeded.value !== '1') {
    const OSS_STARTER_CATEGORIES = ['学习', '工作', '阅读', '生活']
    const insertStarterCat = db.prepare(
      'INSERT OR IGNORE INTO tags (name, category, source) VALUES (?, ?, ?)'
    )
    const seedStarterTx = db.transaction(() => {
      for (const cat of OSS_STARTER_CATEGORIES) {
        insertStarterCat.run(cat, cat, 'custom')
      }
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(OSS_STARTER_CATS_KEY, '1')
    })
    seedStarterTx()
  }

  // ---- 平滑迁移：旧「个人成长」体系 → 新顶层分类（独立函数 + try-catch + 事务）----
  migrateLegacyCategoryData()

  // ---- v1.0 幂等清理：已设无标签分类（manual_category 非空且 manual_tag 为空）的活跃记录，同步清空残留 points.tag 并对齐 category ----
  migrateClearTaglessPointsTag()

  // ---- v1.0 幂等回填：补齐活跃记录为空的 manual_category / manual_tag（绝不覆盖已有非空值）----
  migrateRecordManualMetaFromPoints()

  // 历史数据补全：把以前用过的标签也收进标签库（source=ai），覆盖 points.tag 与 records.manual_tag，避免仅保存/自动分类记录脱节
  db.exec(`
    UPDATE tags SET category = '运维' WHERE TRIM(COALESCE(category, '')) = '运维技术';
    UPDATE records SET manual_category = '运维' WHERE TRIM(COALESCE(manual_category, '')) = '运维技术';
    UPDATE points SET category = '运维' WHERE TRIM(COALESCE(category, '')) = '运维技术';
    INSERT OR IGNORE INTO tags (name, category, source)
    SELECT DISTINCT tag, category, 'ai' FROM points WHERE tag != '' AND tag IS NOT NULL
    UNION
    SELECT DISTINCT TRIM(manual_tag), TRIM(COALESCE(manual_category, '')), 'ai'
    FROM records
    WHERE COALESCE(deleted_at, '') = '' AND TRIM(COALESCE(manual_tag, '')) != ''
  `)
  db.prepare(`
    UPDATE tags SET category = COALESCE(
      NULLIF((SELECT TRIM(r.manual_category) FROM records r WHERE COALESCE(r.deleted_at, '') = '' AND TRIM(r.manual_tag) = tags.name AND TRIM(COALESCE(r.manual_category, '')) != '' LIMIT 1), ''),
      (SELECT TRIM(p.category) FROM points p WHERE p.tag = tags.name AND TRIM(COALESCE(p.category, '')) != '' LIMIT 1),
      ''
    ) WHERE TRIM(COALESCE(category, '')) = ''
  `).run()
}

/** v1.0：已分入无标签分类（manual_category 非空且 manual_tag 为空）的活跃记录，幂等清空 points.tag 并对齐 category */
function migrateClearTaglessPointsTag() {
  try {
    const info = db.prepare(`
      UPDATE points
      SET category = COALESCE((
            SELECT TRIM(r.manual_category) FROM records r WHERE r.id = points.record_id
          ), category),
          tag = ''
      WHERE EXISTS (
        SELECT 1 FROM records r
        WHERE r.id = points.record_id
          AND COALESCE(r.deleted_at, '') = ''
          AND TRIM(COALESCE(r.manual_category, '')) != ''
          AND TRIM(COALESCE(r.manual_tag, '')) = ''
          AND (
            TRIM(COALESCE(points.tag, '')) != ''
            OR TRIM(COALESCE(points.category, '')) != TRIM(r.manual_category)
          )
      )
    `).run()
    if (info.changes > 0) bumpDataVersion()
  } catch (err) {
    console.warn('[db] migrateClearTaglessPointsTag 失败（保留原数据）：', err && err.message)
  }
}

/**
 * 一次性平滑迁移：旧「个人成长」体系 → 新顶层分类。
 *
 * 安全纪律（强制）：
 * - 只做 UPDATE（改归类字段），绝不 DELETE / DROP / 重建表 —— 历史数据零丢失、零覆盖。
 * - 用事务保证原子性：要么三张表全部改完，要么全部回滚，不会出现"改了一半"的脏状态。
 * - 用 try-catch 兜底：万一迁移出错（如库被占用/字段异常），只记录日志、绝不阻断应用启动，
 *   数据原样保留，下次启动会自动重试。
 * - 幂等：每次启动重复执行安全，迁移完成后 `WHERE category='个人成长'` 匹配 0 行、无副作用。
 */
function migrateRecordManualMetaFromPoints() {
  try {
    const apply = db.transaction(() => {
      db.prepare(`
        UPDATE records
        SET manual_category = COALESCE((
          SELECT TRIM(p.category) FROM points p
          WHERE p.record_id = records.id AND TRIM(COALESCE(p.category, '')) <> ''
          ORDER BY p.sort_order ASC, p.id ASC LIMIT 1
        ), '')
        WHERE COALESCE(deleted_at, '') = ''
          AND TRIM(COALESCE(manual_category, '')) = ''
          AND EXISTS (
            SELECT 1 FROM points p
            WHERE p.record_id = records.id AND TRIM(COALESCE(p.category, '')) <> ''
          )
      `).run()
      db.prepare(`
        UPDATE records
        SET manual_tag = COALESCE((
          SELECT TRIM(p.tag) FROM points p
          WHERE p.record_id = records.id AND TRIM(COALESCE(p.tag, '')) <> ''
          ORDER BY p.sort_order ASC, p.id ASC LIMIT 1
        ), '')
        WHERE COALESCE(deleted_at, '') = ''
          AND TRIM(COALESCE(manual_tag, '')) = ''
          AND EXISTS (
            SELECT 1 FROM points p
            WHERE p.record_id = records.id AND TRIM(COALESCE(p.tag, '')) <> ''
          )
      `).run()
    })
    apply()
  } catch (err) {
    console.error('[学习复盘工具] 补齐记录手动分类/标签迁移失败（已安全回滚）：', err)
  }
}

function migrateLegacyCategoryData() {
  try {
    const migrate = db.transaction(() => {
      // ① 把原本挂在「个人成长」下的几个二级标签提升为顶层分类（category 改成自身名）
      db.prepare(`
        UPDATE tags SET category = name
        WHERE category = '个人成长'
          AND name IN ('英语', '健身', '读书笔记', '理财', '日常复盘')
      `).run()

      // ② 其余仍绑定「个人成长」的历史数据一律强制归入「日常复盘」
      //    （records.manual_category / points.category / tags.category 三处同步，只改字段不删记录）
      db.prepare(`UPDATE points  SET category = '日常复盘' WHERE category = '个人成长'`).run()
      db.prepare(`UPDATE records SET manual_category = '日常复盘' WHERE manual_category = '个人成长'`).run()
      db.prepare(`UPDATE tags    SET category = '日常复盘' WHERE category = '个人成长'`).run()
    })
    migrate()
  } catch (err) {
    // 迁移失败：只记录日志、不阻断启动。事务已自动回滚，用户数据原样未变。
    console.error('[学习复盘工具] 旧分类「个人成长」→「日常复盘」迁移失败（已安全回滚，数据未受影响）：', err)
  }
}

/** 启动时统计数据量并打印（让"数据还在"每次启动都可见、可确认） */
export function logDataStats() {
  try {
    const records = db.prepare('SELECT COUNT(*) AS c FROM records').get().c
    const points = db.prepare('SELECT COUNT(*) AS c FROM points').get().c
    console.log(`[学习复盘工具] 当前数据：${records} 条记录 / ${points} 个要点（历史数据完好）`)
  } catch (err) {
    console.error('[学习复盘工具] 数据统计失败：', err)
  }
}

// ============================================================================
// 记录（records）相关操作
// ============================================================================

/**
 * 保存一条记录：原始文字 + AI 分析结果（总结 + 要点树）
 * @param {object} p
 * @param {string} p.date        归属日期 YYYY-MM-DD
 * @param {string} p.content     原始文字
 * @param {string} p.summary     AI 总结
 * @param {Array}  p.points      AI 提取的要点树 [{content, category, tag, children:[…]}]
 * @param {string} p.rawResponse AI 返回的原始内容
 * @param {string} p.aiProvider  生成时使用的服务商 id（deepseek/kimi/glm/qwen/claude-manual）
 * @param {string} p.periodType  周期类型 day/week/month/year（默认 day）
 * @param {string} p.periodRange 周期时间范围描述（周期总结才有）
 * @param {string} p.manualCategory 仅保存时手动选择的分类（可空）
 * @param {string} p.manualTag      仅保存时手动选择的标签（可空）
 * @param {string[]} p.images    图片文件名列表（文件在 data/images/，库里只存引用）
 * @param {Array}  p.files      文件附件列表 [{filename, originalName, textContent}]（文件在 data/files/）
 * @returns {number} 新记录的 id
 */
export function saveRecord({ date, content, summary, points, rawResponse, aiProvider, periodType, periodRange, manualCategory, manualTag, images, files }) {
  const pType = periodType || 'day'
  const hasContent = String(content || '').trim().length > 0
  const hasImages = Array.isArray(images) && images.length > 0
  const hasFiles = Array.isArray(files) && files.length > 0
  const hasPoints = Array.isArray(points) && points.length > 0
  const hasSummary = String(summary || '').trim().length > 0
  if (pType === 'day' && !hasContent && !hasImages && !hasFiles && !hasPoints && !hasSummary) {
    throw new Error('记录内容与附件不能同时为空')
  }
  bumpDataVersion()
  let effCategory = String(manualCategory || '').trim()
  let effTag = String(manualTag || '').trim()
  // v1.0 / v1.0：仅日维度且用户未手动选择分类/标签时，触发本地零 API 自动分类（带同日上下文，低置信留空）
  if (pType === 'day' && !effCategory && !effTag && String(content || '').trim()) {
    const matched = autoClassifyText(content, { date })
    if (matched.category) {
      effCategory = matched.category
      effTag = matched.tag
    }
  }
  const insertRecord = db.prepare(`
    INSERT INTO records (record_date, content, summary, ai_provider, period_type, period_range, raw_response, manual_category, manual_tag)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertPoint = db.prepare(`
    INSERT INTO points (record_id, content, category, tag, parent_id, sort_order)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  // 事务：记录和所有要点要么全部写入成功，要么全部撤销，不会出现"半条记录"
  const saveAll = db.transaction(() => {
    const info = insertRecord.run(
      date,
      content,
      summary || '',
      aiProvider || '',
      pType,
      periodRange || '',
      rawResponse || '',
      effCategory,
      effTag
    )
    const recordId = Number(info.lastInsertRowid)

    // 递归写入要点树：children 挂在父要点下面
    const insertTree = (nodes, parentId) => {
      ;(nodes || []).forEach((node, index) => {
        const pointInfo = insertPoint.run(
          recordId,
          node.content,
          node.category,
          node.tag || '',
          parentId,
          index
        )
        if (node.children && node.children.length > 0) {
          insertTree(node.children, Number(pointInfo.lastInsertRowid))
        }
      })
    }
    insertTree(points, null)
    ensureTagsFromPoints(points) // AI 返回的新标签自动入库，方便后续复用与检索
    if (effTag) ensureTagEntry(effCategory, effTag, (manualCategory || manualTag) ? 'custom' : 'ai')
    // 图片附件（库里只存文件名引用，文件本体在 data/images/）
    const insertImage = db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)')
    ;(images || []).forEach((filename, i) => insertImage.run(recordId, filename, i))
    // 文件附件（文档/代码/PDF/DOCX）：存文件名 + 原始名 + 解析出的纯文本（文件本体在 data/files/）
    const insertFile = db.prepare('INSERT INTO record_files (record_id, filename, original_name, text_content, sort_order) VALUES (?, ?, ?, ?, ?)')
    ;(files || []).forEach((f, i) => {
      insertFile.run(recordId, String(f?.filename || ''), String(f?.originalName || ''), String(f?.textContent || ''), i)
    })
    // v75：保存即自动入池。主界面「保存」与悬浮窗「快捷打卡」最终都汇聚到本函数，
    // 所以钩子挂在这里一处即可覆盖两个入口；无论有没有 AI 总结都会建卡。
    // 幂等安全：非 day 记录（周期总结）自动跳过，已建卡的记录也不会重复插入。
    ensureReviewCardForRecord(recordId, date, periodType)
    return recordId
  })

  return saveAll()
}

/**
 * 读取某一天的全部记录（含各自的要点树）
 * @param {string} date YYYY-MM-DD
 * @returns {Array} [{id, record_date, content, summary, created_at, points:[…]}]
 */
/**
 * v76.74：批量取「每条记录有几张图」—— 只看数量，不取文件名。
 * 供快捷检索的预览胶囊判断「这条有没有图」，避免为每行单独查一次库。
 * @param {number[]} recordIds
 * @returns {Map<number, number>}
 */
function imageCountsFor(recordIds) {
  const ids = (recordIds || []).filter((x) => x != null)
  if (!ids.length) return new Map()
  const ph = ids.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT record_id, COUNT(*) AS c FROM record_images WHERE record_id IN (${ph}) GROUP BY record_id`)
    .all(...ids)
  return new Map(rows.map((r) => [r.record_id, r.c]))
}

/** 图片附件查询预编译（供两个读取函数复用） */
function imagesForRecords(recordIds) {
  const map = new Map()
  const ph = recordIds.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT record_id, filename FROM record_images WHERE record_id IN (${ph}) ORDER BY record_id, sort_order, id`)
    .all(...recordIds)
  for (const row of rows) {
    if (!map.has(row.record_id)) map.set(row.record_id, [])
    map.get(row.record_id).push(row.filename)
  }
  return map
}

/** 文件附件查询预编译（返回 [{filename, original_name, text_content}]，供时间线/导图/补做复用） */
function filesForRecords(recordIds) {
  const map = new Map()
  const ph = recordIds.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT record_id, filename, original_name, text_content FROM record_files WHERE record_id IN (${ph}) ORDER BY record_id, sort_order, id`)
    .all(...recordIds)
  for (const row of rows) {
    if (!map.has(row.record_id)) map.set(row.record_id, [])
    map.get(row.record_id).push({
      filename: row.filename,
      originalName: row.original_name,
      textContent: row.text_content
    })
  }
  return map
}

/**
 * 读取某一天的「日」记录（含要点树 / 图片 / 附件）。
 *
 * ⚠️ v76.4 数据隔离铁律：周期总结（周/月/年）虽然也落在 records 表里
 *    （period_type != 'day' 的镜像行，Claude 手动通道写入，供 vaultSync 生成知识库
 *    周期笔记与历史时间线使用），但它**绝不属于单日流** —— 必须在这里就物理过滤掉。
 *    否则它会带着几千字的正文混进「今日复盘」的记录列表与右侧思维导图，
 *    正是 v76.4 要根除的污染源。
 *    类型标识沿用既有的 period_type（不新增列 → 零 DDL，也不会多出一个会漂移的真相源）。
 */
/**
 * v76.92 模块 2：批量将多条记录的平铺要点组装成树（单条 WHERE record_id IN (...) ORDER BY sort_order ASC, id ASC 消灭 N+1 循环查询）。
 * 内联于 db.js 内部，严禁新增外部相对路径 import（确保沙盒单测复制 db.js 时 100% 兼容）。
 * @param {number[]} recordIds
 * @returns {Map<number, Array>}
 */
function pointTreesForRecords(recordIds) {
  const map = new Map()
  const ids = (recordIds || []).filter((x) => x != null)
  if (!ids.length) return map
  const ph = ids.map(() => '?').join(',')
  const rows = db
    .prepare(
      `SELECT id, record_id, content, category, tag, parent_id, sort_order FROM points WHERE record_id IN (${ph}) ORDER BY sort_order ASC, id ASC`
    )
    .all(...ids)
  const byRecord = new Map()
  for (const row of rows) {
    if (!byRecord.has(row.record_id)) byRecord.set(row.record_id, [])
    byRecord.get(row.record_id).push(row)
  }
  for (const [recId, recRows] of byRecord.entries()) {
    const nodeMap = new Map()
    const roots = []
    for (const row of recRows) {
      nodeMap.set(row.id, { ...row, children: [] })
    }
    for (const row of recRows) {
      const node = nodeMap.get(row.id)
      if (row.parent_id && nodeMap.has(row.parent_id)) {
        nodeMap.get(row.parent_id).children.push(node)
      } else {
        roots.push(node)
      }
    }
    map.set(recId, roots)
  }
  return map
}

/**
 * v1.0：取 `beforeDate` 之前（不含当天）**最近一个有记录的日子**。
 *
 * 用途：今天 0 条记录时，右侧导图默认回顾「上一次真正写过东西的那天」。
 *   · 只认当日复盘（period_type='day'），与 getDayRecords / dashboardStats 同口径；
 *   · 排除软删除；
 *   · 返回 { date, count }，没有任何历史记录时返回 null（调用方据此退化为空白导图框）。
 *
 * ⚠️ 为什么不在渲染层用 dashboardStats 的 heatmap 反查：
 *   ① heatmap 是「按自然年」切片的，1 月 1 日查上一年会跨年落空；
 *   ② 全量把 365 天灌进渲染层只为找一天，代价远大于这条 LIMIT 1 的索引查询。
 */
export function getLatestRecordDateBefore(beforeDate) {
  const row = db
    .prepare(`
      SELECT record_date AS date, COUNT(*) AS count
      FROM records
      WHERE record_date < ?
        AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      GROUP BY record_date
      ORDER BY record_date DESC
      LIMIT 1
    `)
    .get(String(beforeDate || ''))
  return row && row.date ? { date: row.date, count: Number(row.count) || 0 } : null
}

export function getDayRecords(date) {
  const records = db
    .prepare(`
      SELECT id, record_date, content, summary, ai_provider, period_type, period_range, manual_category, manual_tag, created_at
      FROM records WHERE record_date = ? AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = '' ORDER BY id
    `)
    .all(date)
  const ids = records.map((r) => r.id)
  const pointMap = ids.length ? pointTreesForRecords(ids) : new Map()
  const imgMap = ids.length ? imagesForRecords(ids) : new Map()
  const fileMap = ids.length ? filesForRecords(ids) : new Map()
  for (const record of records) {
    record.points = pointMap.get(record.id) || []
    record.images = imgMap.get(record.id) || []
    record.files = fileMap.get(record.id) || []
  }
  return records
}

/**
 * 读取一个日期区间内的全部「日」记录（含要点树）——供"历史回顾"按周/月/年查看。
 *
 * ⚠️ v76.4 数据隔离铁律：与 getDayRecords 同源，这里也必须**物理过滤掉周期总结**。
 *    该函数的产物同时喂给历史回顾的四个视图（行动建议 / 时间线 / 思维导图 / 周期总结）
 *    与顶部「汇总 N 条记录」统计，所以只要这里漏一条，右侧知识树就会把整篇周期总结
 *    当成叶子节点展开、右侧堆一大段长文 —— 这正是 v76.4 的核心痛点。
 *    周期总结的唯一展示宿主 = 「周期总结」视图（读 period_summaries 表）。
 * @param {string} startDate YYYY-MM-DD（含）
 * @param {string} endDate   YYYY-MM-DD（含）
 */
export function getRangeRecords(startDate, endDate) {
  const records = db
    .prepare(`
      SELECT id, record_date, content, summary, ai_provider, period_type, period_range, manual_category, manual_tag, created_at
      FROM records
      WHERE record_date >= ? AND record_date <= ? AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      ORDER BY record_date DESC, id
    `)
    .all(startDate, endDate)
  const ids = records.map((r) => r.id)
  const pointMap = ids.length ? pointTreesForRecords(ids) : new Map()
  const imgMap = ids.length ? imagesForRecords(ids) : new Map()
  const fileMap = ids.length ? filesForRecords(ids) : new Map()
  for (const record of records) {
    record.points = pointMap.get(record.id) || []
    record.images = imgMap.get(record.id) || []
    record.files = fileMap.get(record.id) || []
  }
  return records
}

// ============================================================================
// 周期总结（period_summaries）相关操作
// ============================================================================

export function savePeriodSummary({ periodType, startDate, endDate, periodLabel, content, recordCount }) {
  const type = String(periodType || '').trim()
  const start = String(startDate || '').trim()
  const end = String(endDate || '').trim()
  const body = String(content || '').trim()
  if (!['week', 'month', 'year'].includes(type)) throw new Error('周期类型不正确')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error('周期时间范围不正确')
  if (!body) throw new Error('总结正文不能为空')

  // 覆盖逻辑：单事务执行删除与写入，异常自动回滚，完成后递增数据版本
  const saved = db.transaction(() => {
    db.prepare(`
      DELETE FROM period_summaries
      WHERE period_type = ? AND period_start = ? AND period_end = ?
    `).run(type, start, end)

    const info = db.prepare(`
      INSERT INTO period_summaries (period_type, period_start, period_end, period_label, content, record_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(type, start, end, String(periodLabel || '').trim(), body, Number(recordCount) || 0)

    return db.prepare('SELECT * FROM period_summaries WHERE id = ?').get(Number(info.lastInsertRowid))
  })()
  bumpDataVersion()
  return saved
}

export function updatePeriodSummaryContent(id, content) {
  const sid = Number(id)
  const body = String(content || '').trim()
  if (!Number.isInteger(sid) || sid <= 0) throw new Error('周期总结 id 不正确')
  if (!body) throw new Error('总结正文不能为空')
  const info = db.prepare('UPDATE period_summaries SET content = ? WHERE id = ?').run(body, sid)
  if (!info || info.changes === 0) throw new Error('周期总结不存在')
  bumpDataVersion()
  return db.prepare('SELECT * FROM period_summaries WHERE id = ?').get(sid)
}

export function listPeriodSummaries(opts = {}) {
  const { periodType, startDate, endDate, limit } = opts && typeof opts === 'object' ? opts : {}
  const where = []
  const values = []
  if (periodType) {
    where.push('period_type = ?')
    values.push(String(periodType))
  }
  if (startDate) {
    where.push('period_start = ?')
    values.push(String(startDate))
  }
  if (endDate) {
    where.push('period_end = ?')
    values.push(String(endDate))
  }
  if (limit === null) {
    return db.prepare(`
      SELECT id, period_type, period_start, period_end, period_label, content, record_count, generated_at
      FROM period_summaries
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY generated_at DESC, id DESC
    `).all(...values)
  }
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200)
  return db.prepare(`
    SELECT id, period_type, period_start, period_end, period_label, content, record_count, generated_at
    FROM period_summaries
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY generated_at DESC, id DESC
    LIMIT ?
  `).all(...values, max)
}

/**
 * v76.7：删除一条周期总结 —— 连同 records 里那条「周期镜像行」一起清掉。
 *
 * 为什么要连镜像一起删：
 *   手动通道保存周期总结时会写**两份**数据（见 renderer 的 onClaudeSave）：
 *     ① period_summaries —— 「周期总结」视图的唯一展示宿主；
 *     ② records 里一行 period_type='week'/'month'/'year' 的镜像（record_date = 周期结束日、
 *        period_range = 周期范围文本），供 vaultSync 生成知识库 Markdown。
 *   只删 ① 会留下 ②：知识库同步下次仍会为它导出笔记，且这条镜像是"无主"的。
 *
 * ⚠️ 同一周期被反复保存时，savePeriodSummary 是覆盖（先 DELETE 再 INSERT），
 *    但 saveRecord 每次都**新插一行**镜像 —— 所以一个周期可能有多条镜像，这里全删。
 *
 * ⚠️ 刻意**不动** action_suggestions：行动建议是按 (period_type, start, end) 独立维护的
 *    另一套数据（还带用户的勾选完成状态），与"这篇总结文本"没有外键关系。
 *    顺手删掉会把用户已经勾过的行动清单一起抹掉。
 *
 * @param {number} id period_summaries.id
 * @returns {{deleted:number, id:number, mirrorDeleted:number}} 找不到时 deleted=0
 */
export function deletePeriodSummary(id) {
  const sid = Number(id)
  if (!Number.isInteger(sid) || sid <= 0) throw new Error('周期总结 id 不正确')
  const row = db.prepare('SELECT * FROM period_summaries WHERE id = ?').get(sid)
  if (!row) return { deleted: 0, id: sid, mirrorDeleted: 0 }

  const removeMirrors = db.transaction(() => {
    db.prepare('DELETE FROM period_summaries WHERE id = ?').run(sid)
    // 镜像定位：同粒度的周期行，且「范围文本一致」或「归属日期落在该周期内」。
    // 两者取或集 —— 覆盖 period_range 为空的历史行（那种行只能靠日期范围认领）。
    const mirrors = db
      .prepare(`
        SELECT id FROM records
        WHERE COALESCE(period_type, 'day') = ?
          AND (period_range = ? OR (record_date >= ? AND record_date <= ?))
      `)
      .all(row.period_type, row.period_label, row.period_start, row.period_end)
    const delImages = db.prepare('DELETE FROM record_images WHERE record_id = ?')
    const delFiles = db.prepare('DELETE FROM record_files WHERE record_id = ?')
    const delPoints = db.prepare('DELETE FROM points WHERE record_id = ?')
    const delRecord = db.prepare('DELETE FROM records WHERE id = ?')
    for (const m of mirrors) {
      // 表上已有 ON DELETE CASCADE，这里再显式删一次做双保险（不依赖 foreign_keys pragma 是否开启）
      delImages.run(m.id)
      delFiles.run(m.id)
      delPoints.run(m.id)
      delRecord.run(m.id)
    }
    return mirrors.length
  })

  const mirrorDeleted = removeMirrors()
  bumpDataVersion()
  return { deleted: 1, id: sid, mirrorDeleted }
}

// ============================================================================
// 行动建议（action_suggestions / action_items）：历史回顾「行动建议」视图
// ============================================================================

/**
 * 行动点文本 → 全局状态键（v57）。
 * 规范化规则：去掉所有空白字符（含全角空格）+ 去掉尾部标点。
 * 目的：同一行动点在周 / 月 / 年不同周期、以及重新生成前后的文本只要实质一致，
 *       就能命中同一条状态记录，实现「勾选状态跨范围漫游」。
 */
function normalizeActionKey(text) {
  return String(text ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。．.；;，,、！!？?~～:：]+$/g, '')
}

/** 批量读取全局完成状态：keys(string[]) → Map<item_key, {completed, completed_at}> */
function loadActionStateMap(keys) {
  const uniq = [...new Set((Array.isArray(keys) ? keys : []).map(normalizeActionKey).filter(Boolean))]
  const map = new Map()
  // SQLite 变量上限很多，但分批更稳妥（单次 400 个键）
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400)
    const ph = chunk.map(() => '?').join(',')
    for (const r of db
      .prepare(`SELECT item_key, completed, completed_at FROM action_item_states WHERE item_key IN (${ph})`)
      .all(...chunk)) {
      map.set(r.item_key, { completed: !!r.completed, completed_at: r.completed_at || null })
    }
  }
  return map
}

/**
 * 写入/更新一条全局完成状态（UPSERT）。
 * - 变为已完成：completed_at 记首次完成时间（若原本已完成则不重置）
 * - 取消完成：completed_at 清空
 * @param {{text:string, module?:string, completed:boolean, periodType?:string, periodKey?:string}} p
 */
function upsertActionState({ text, module = '', completed, periodType = '', periodKey = '' }) {
  const raw = String(text ?? '').trim()
  const key = normalizeActionKey(raw)
  if (!key) return null
  const flag = completed ? 1 : 0
  db.prepare(`
    INSERT INTO action_item_states (item_key, text, module, completed, completed_at, period_type, period_key)
    VALUES (?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now','localtime') ELSE NULL END, ?, ?)
    ON CONFLICT(item_key) DO UPDATE SET
      text         = excluded.text,
      module       = excluded.module,
      completed    = excluded.completed,
      completed_at = CASE
        WHEN excluded.completed = 0 THEN NULL
        WHEN action_item_states.completed = 1 AND action_item_states.completed_at IS NOT NULL
          THEN action_item_states.completed_at
        ELSE datetime('now','localtime')
      END,
      period_type  = excluded.period_type,
      period_key   = excluded.period_key,
      updated_at   = datetime('now','localtime')
  `).run(key, raw, String(module || ''), flag, flag, String(periodType || ''), String(periodKey || ''))
  const row = db.prepare('SELECT item_key, completed, completed_at FROM action_item_states WHERE item_key = ?').get(key)
  return row ? { item_key: row.item_key, completed: !!row.completed, completed_at: row.completed_at || null } : null
}

/** 解析条目的 sources JSON（容错：非法/缺失一律回退为空数组 = 来源未知） */
function parseItemSources(raw) {
  try {
    const arr = JSON.parse(raw || '[]')
    return Array.isArray(arr) ? arr.map(String) : []
  } catch {
    return []
  }
}

/** 规范化来源日期列表：仅保留 YYYY-MM-DD 格式、去重、升序 */
function normalizeSources(sources) {
  const list = (Array.isArray(sources) ? sources : [])
    .map((d) => String(d ?? '').trim())
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
  return [...new Set(list)].sort()
}

/**
 * 按 id 读取一份行动建议，并组装成 {id, period_type, ..., modules:{action[], pitfall[], question[]}}
 * v57：条目的 done 以「全局状态注册表」为准（跨周期 / 重新生成共享），
 *      状态表里没有记录的条目才回退用 action_items.done 自身（兼容升级前老数据）。
 */
function getActionSuggestionById(id) {
  const s = db
    .prepare('SELECT id, period_type, period_start, period_end, generated_at FROM action_suggestions WHERE id = ?')
    .get(id)
  if (!s) return null
  s.modules = { action: [], pitfall: [], question: [] }
  const items = db
    .prepare('SELECT id, module, content, done, sources, sort_order FROM action_items WHERE suggestion_id = ? ORDER BY sort_order, id')
    .all(id)
  const stateMap = loadActionStateMap(items.map((it) => it.content))
  for (const it of items) {
    if (s.modules[it.module]) {
      const st = stateMap.get(normalizeActionKey(it.content))
      s.modules[it.module].push({
        id: it.id,
        module: it.module,
        text: it.content,
        done: st ? st.completed : !!it.done,
        completed_at: st ? st.completed_at : null,
        sources: parseItemSources(it.sources)
      })
    }
  }
  return s
}

/**
 * 合并保存一份行动建议（不再 DELETE 全部）：
 * - 以 `${module}\u0000文本` 为匹配键：文本完全相同的旧条目沿用 done，sources 取新旧并集
 * - 新结果里不存在的旧条目 → 删除
 * - 存活条目的 id 原地保留（更新 done/sources/sort_order），新条目才 INSERT
 * - 全程一个事务
 * @param {{periodType:string, startDate:string, endDate:string, modules:{action:Array,pitfall:Array,question:Array}}} p
 *   modules 里每项可以是 {text, sources}（新格式）或纯字符串（兼容旧调用）
 */
export function saveActionSuggestion({ periodType, startDate, endDate, modules }) {
  const type = String(periodType || '').trim()
  const start = String(startDate || '').trim()
  const end = String(endDate || '').trim()
  if (!['week', 'month', 'year'].includes(type)) throw new Error('周期类型不正确')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error('周期时间范围不正确')

  const sid = db.transaction(() => {
    // 周期行存在则复用（只更新时间戳），不存在才新建 —— 保留 suggestion_id，避免外键级联误删
    const existing = db
      .prepare('SELECT id FROM action_suggestions WHERE period_type = ? AND period_start = ? AND period_end = ?')
      .get(type, start, end)
    let suggestionId
    if (existing) {
      suggestionId = existing.id
      db.prepare("UPDATE action_suggestions SET generated_at = datetime('now','localtime') WHERE id = ?").run(suggestionId)
    } else {
      const info = db
        .prepare('INSERT INTO action_suggestions (period_type, period_start, period_end) VALUES (?, ?, ?)')
        .run(type, start, end)
      suggestionId = Number(info.lastInsertRowid)
    }

    const oldItems = db
      .prepare('SELECT id, module, content, done, sources, sort_order FROM action_items WHERE suggestion_id = ?')
      .all(suggestionId)
    const oldMap = new Map(oldItems.map((it) => [`${it.module}\u0000${it.content}`, it]))
    const keepIds = new Set()

    const mods = {
      action: modules?.action || [],
      pitfall: modules?.pitfall || [],
      question: modules?.question || []
    }

    // v57：一次性把这些条目（新旧全算）的全局完成状态读出来。
    // 源 = 全局状态注册表；没有状态记录的条目回退用 action_items.done（升级前老数据）。
    const stateKeys = []
    for (const arr of Object.values(mods)) {
      for (const entry of (Array.isArray(arr) ? arr : [])) {
        const t = String(entry && typeof entry === 'object' ? entry.text : entry ?? '').trim()
        if (t) stateKeys.push(t)
      }
    }
    for (const it of oldItems) stateKeys.push(it.content)
    const stateMap = loadActionStateMap(stateKeys)
    /** 取某文本的完成态：状态表优先，其次回退条目自身的 done */
    const completedOf = (text, fallback = 0) => {
      const st = stateMap.get(normalizeActionKey(text))
      return st ? (st.completed ? 1 : 0) : (fallback ? 1 : 0)
    }

    const insert = db.prepare('INSERT INTO action_items (suggestion_id, module, content, done, sources, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
    const update = db.prepare('UPDATE action_items SET done = ?, sources = ?, sort_order = ? WHERE id = ?')
    const remove = db.prepare('DELETE FROM action_items WHERE id = ?')

    for (const [mod, arr] of Object.entries(mods)) {
      ;(Array.isArray(arr) ? arr : []).forEach((entry, i) => {
        const isObj = entry && typeof entry === 'object'
        const text = String(isObj ? entry.text : entry ?? '').trim().slice(0, 2000)
        if (!text) return
        const newSources = normalizeSources(isObj ? entry.sources : [])
        const key = `${mod}\u0000${text}`
        const old = oldMap.get(key)
        // v57：done 一律以全局状态为准 —— 重新生成的条目只要文本匹配历史已完成项，自动继承勾选
        const done = completedOf(text, old ? old.done : 0)
        if (old) {
          // 文本完全一致：sources 取新旧并集
          const merged = normalizeSources([...parseItemSources(old.sources), ...newSources])
          update.run(done, JSON.stringify(merged), i, old.id)
          keepIds.add(old.id)
        } else {
          const info = insert.run(suggestionId, mod, text, done, JSON.stringify(newSources), i)
          keepIds.add(Number(info.lastInsertRowid))
        }
      })
    }

    // v57（方案 B）：新结果里不存在的旧条目分两种处理 ——
    //   · 已完成（全局状态或条目 done 为 1）→ 严禁丢弃，原地保留并沉到列表末尾（前端归入「已完成项」折叠区）
    //   · 未完成 → 按原逻辑删除（重新生成时 AI 主动去掉的过时待办）
    let archivedOrder = 1000
    for (const it of oldItems) {
      if (keepIds.has(it.id)) continue
      const done = completedOf(it.content, it.done)
      if (done) {
        update.run(1, it.sources, archivedOrder++, it.id)
        keepIds.add(it.id)
        continue
      }
      remove.run(it.id)
    }
    return suggestionId
  })()
  bumpDataVersion()
  return getActionSuggestionById(sid)
}

/** 读取某周期的行动建议（没有则返回 null） */
export function getActionSuggestion(periodType, startDate, endDate) {
  const s = db
    .prepare('SELECT id FROM action_suggestions WHERE period_type = ? AND period_start = ? AND period_end = ?')
    .get(String(periodType || ''), String(startDate || ''), String(endDate || ''))
  return s ? getActionSuggestionById(s.id) : null
}

/**
 * 勾选 / 取消勾选某条行动建议（v57：即点即存，前端无需点保存）。
 * 一次调用做三件事：
 *   ① 更新条目的 action_items.done（保留旧字段，向后兼容）
 *   ② 写入全局完成状态注册表（按规范化文本，跨周期 / 跨生成共享）
 *   ③ 同步同一文本在其它周期的条目 done，保证旧字段与注册表一致
 * @returns {{id:number, module:string, content:string, done:boolean, completed_at:string|null}|null}
 */
export function toggleActionItem(itemId, done) {
  const id = Number(itemId)
  const row = db
    .prepare(`SELECT i.id, i.module, i.content, i.done, s.period_type, s.period_start, s.period_end
              FROM action_items i
              LEFT JOIN action_suggestions s ON s.id = i.suggestion_id
              WHERE i.id = ?`)
    .get(id)
  if (!row) return null
  const completed = done ? 1 : 0
  const key = normalizeActionKey(row.content)
  let state = null
  const apply = db.transaction(() => {
    db.prepare('UPDATE action_items SET done = ? WHERE id = ?').run(completed, id)
    state = upsertActionState({
      text: row.content,
      module: row.module,
      completed: !!completed,
      periodType: row.period_type || '',
      periodKey: row.period_start && row.period_end ? `${row.period_start}~${row.period_end}` : ''
    })
    // 同一文本的其它周期条目同步 done（注册表才是权威，这里只是让旧字段不落伍）
    if (key) {
      const sync = db.prepare('UPDATE action_items SET done = ? WHERE id = ?')
      for (const sib of db.prepare('SELECT id, content FROM action_items WHERE id <> ?').all(id)) {
        if (normalizeActionKey(sib.content) === key) sync.run(completed, sib.id)
      }
    }
  })
  apply()
  bumpDataVersion()
  return {
    id: row.id,
    module: row.module,
    content: row.content,
    done: !!completed,
    completed_at: state ? state.completed_at : null
  }
}

// ============================================================================
// 行动建议增量同步：同步状态（action_sync_states）+ 按来源日期清理条目
// ============================================================================

/** v1.0：行动建议 / 记忆复习严格排除「AI提示词」分类或标签记录 */
const NON_AI_PROMPT_RECORD_SQL = `
  TRIM(COALESCE(r.manual_category, '')) != 'AI提示词'
  AND TRIM(COALESCE(r.manual_tag, '')) != 'AI提示词'
  AND NOT EXISTS (
    SELECT 1 FROM points p
    WHERE p.record_id = r.id
      AND (TRIM(COALESCE(p.category, '')) = 'AI提示词' OR TRIM(COALESCE(p.tag, '')) = 'AI提示词')
  )
`

/** 轻量查询某日期区间的记录原文（不建要点树）：供行动建议同步计算哈希与 AI 输入 */
export function getRangeRecordRows(startDate, endDate) {
  return db
    .prepare(`SELECT r.id, r.record_date, r.content, COALESCE(r.summary, '') AS summary
              FROM records r
              WHERE r.record_date >= ? AND r.record_date <= ?
                AND COALESCE(r.deleted_at, '') = ''
                AND COALESCE(r.period_type, 'day') = 'day'
                AND ${NON_AI_PROMPT_RECORD_SQL}
              ORDER BY r.record_date, r.id`)
    .all(String(startDate || ''), String(endDate || ''))
}

/** 读取某周期已登记的同步状态行 [{record_date, source_hash, sync_status}] */
export function getActionSyncStates(periodType, startDate, endDate) {
  return db
    .prepare(`SELECT record_date, source_hash, sync_status FROM action_sync_states
              WHERE period_type = ? AND period_start = ? AND period_end = ?
              ORDER BY record_date`)
    .all(String(periodType || ''), String(startDate || ''), String(endDate || ''))
}

/**
 * 批量写入/更新某周期一组日期的同步状态（UPSERT）。
 * @param {Array<[string, string]>} dateHashes [日期, 内容哈希] 数组
 * @param {'synced'|'pending'} status
 */
export function writeActionSyncStates(periodType, startDate, endDate, dateHashes, status) {
  if (!Array.isArray(dateHashes) || dateHashes.length === 0) return
  const type = String(periodType || '')
  const start = String(startDate || '')
  const end = String(endDate || '')
  const upsert = db.prepare(`
    INSERT INTO action_sync_states (period_type, period_start, period_end, record_date, source_hash, sync_status, last_synced_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(period_type, period_start, period_end, record_date) DO UPDATE SET
      source_hash = excluded.source_hash,
      sync_status = excluded.sync_status,
      last_synced_at = excluded.last_synced_at,
      updated_at = datetime('now','localtime')
  `)
  const apply = db.transaction(() => {
    for (const [date, hash] of dateHashes) upsert.run(type, start, end, String(date), String(hash), status)
  })
  apply()
}

/** 删除某周期指定日期的同步状态行（日期被删除后调用） */
export function deleteActionSyncStatesForDates(periodType, startDate, endDate, dates) {
  const list = (Array.isArray(dates) ? dates : []).map(String).filter(Boolean)
  if (list.length === 0) return
  const ph = list.map(() => '?').join(',')
  db.prepare(`DELETE FROM action_sync_states
              WHERE period_type = ? AND period_start = ? AND period_end = ? AND record_date IN (${ph})`)
    .run(String(periodType || ''), String(startDate || ''), String(endDate || ''), ...list)
}

/**
 * 按来源日期精确清理某周期行动建议条目（删除日期时调用，不调 AI）：
 * - sources 恰好只含该日期        → 删除该条目
 * - sources 含该日期且还有其它日期 → 仅从 sources 里移除该日期，条目保留
 * - sources 为 "[]"（来源未知）    → 永不自动移除（只能被 REVISE / FULL 更新）
 * - v57：条目若已完成（全局状态或 done=1）→ 严禁丢弃，只把来源日期摘掉（方案 B）
 */
export function pruneActionItemsByDates(periodType, startDate, endDate, dates) {
  const list = (Array.isArray(dates) ? dates : []).map(String).filter(Boolean)
  if (list.length === 0) return 0
  const dateSet = new Set(list)
  let removed = 0
  const apply = db.transaction(() => {
    const s = db
      .prepare('SELECT id FROM action_suggestions WHERE period_type = ? AND period_start = ? AND period_end = ?')
      .get(String(periodType || ''), String(startDate || ''), String(endDate || ''))
    if (!s) return
    const items = db.prepare('SELECT id, content, done, sources FROM action_items WHERE suggestion_id = ?').all(s.id)
    const stateMap = loadActionStateMap(items.map((it) => it.content))
    const remove = db.prepare('DELETE FROM action_items WHERE id = ?')
    const update = db.prepare('UPDATE action_items SET sources = ? WHERE id = ?')
    for (const it of items) {
      const src = parseItemSources(it.sources)
      const hit = src.filter((d) => dateSet.has(d))
      if (hit.length === 0) continue // 来源未知或不含被删日期：不动
      const next = src.filter((d) => !dateSet.has(d))
      if (next.length === 0) {
        const st = stateMap.get(normalizeActionKey(it.content))
        const completed = st ? st.completed : !!it.done
        if (completed) {
          // v57：已完成项永久归档 —— 只摘来源，不删条目
          update.run(JSON.stringify([]), it.id)
          continue
        }
        remove.run(it.id)
        removed++
      } else {
        update.run(JSON.stringify(normalizeSources(next)), it.id)
      }
    }
    // 有清理动作时刷新该周期建议的更新时间戳
    db.prepare("UPDATE action_suggestions SET generated_at = datetime('now','localtime') WHERE id = ?").run(s.id)
  })
  apply()
  return removed
}

/**
 * 把某条记录的平铺要点行组装成树（parent_id → children 嵌套结构）
 */
function buildPointTree(recordId) {
  const rows = db
    .prepare('SELECT id, record_id, content, category, tag, parent_id, sort_order FROM points WHERE record_id = ? ORDER BY sort_order, id')
    .all(recordId)

  const nodeMap = new Map() // id → 节点对象
  const roots = []
  for (const row of rows) {
    nodeMap.set(row.id, { ...row, children: [] })
  }
  for (const row of rows) {
    const node = nodeMap.get(row.id)
    if (row.parent_id && nodeMap.has(row.parent_id)) {
      nodeMap.get(row.parent_id).children.push(node)
    } else {
      roots.push(node) // 没有有效父节点 → 顶层要点
    }
  }
  return roots
}

/**
 * 删除某一天的全部记录（外键级联删除会自动清掉对应的要点和连线）
 * @param {string} date YYYY-MM-DD
 * @returns {number} 删除的记录条数
 */
/**
 * v76.80：**只删「演示数据」**（`raw_response` 带 `{"demo": true}` 标记的行）。
 *
 * ⛔ 为什么必须单独一个函数：旧 `clearDemoData()` 直接调 `deleteRecordsByDate(date)`，
 *    而后者是**整日物理删除**（`DELETE FROM records WHERE record_date = ?`），
 *    根本不区分"演示数据"和用户真实复盘。
 *    2026-10-21 的事故形状与之完全吻合：5 条记录的 id 被消耗
 *    （sqlite_sequence=1837 > MAX(id)=1832）、表里无任何软删残留
 *    → 典型的整日 DELETE，而不是回收站软删。
 *    现在把它收窄成"带 demo 标记才删"，开发快捷键再怎么按也伤不到真实数据。
 * @param {string} date YYYY-MM-DD
 * @returns {number} 删除条数
 */
export function deleteDemoRecordsByDate(date) {
  const rows = db
    .prepare(`SELECT id FROM records WHERE record_date = ? AND COALESCE(raw_response, '') LIKE '%"demo": true%'`)
    .all(date)
  const ids = rows.map((r) => r.id)
  if (!ids.length) return 0
  const ph = ids.map(() => '?').join(',')
  const apply = db.transaction(() => {
    db.prepare(`DELETE FROM review_cards WHERE record_id IN (${ph})`).run(...ids)
    db.prepare(`DELETE FROM points WHERE record_id IN (${ph})`).run(...ids)
    db.prepare(`DELETE FROM record_images WHERE record_id IN (${ph})`).run(...ids)
    db.prepare(`DELETE FROM records WHERE id IN (${ph})`).run(...ids)
  })
  apply()
  bumpDataVersion()
  return ids.length
}

export function deleteRecordsByDate(date) {
  bumpDataVersion()
  // v75：先清掉这天所有记录对应的复习卡（双保险，不依赖外键 pragma 是否开启）
  db.prepare('DELETE FROM review_cards WHERE record_id IN (SELECT id FROM records WHERE record_date = ?)').run(date)
  const info = db.prepare('DELETE FROM records WHERE record_date = ?').run(date)
  return info.changes
}

/**
 * 修改某条记录的原始复盘文本（保留 AI 总结与要点不动）
 * @param {number} recordId 记录 id
 * @param {string} content 新的原始文本
 * @returns {string|null} 记录归属日期（供重新导出 Markdown），找不到返回 null
 */
export function updateRecordContent(recordId, content) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  db.prepare('UPDATE records SET content = ? WHERE id = ?').run(String(content ?? '').trim(), recordId)
  return row.record_date
}

/**
 * 修改某条记录的分类（左右界面双向联动：改完导图立即从原分支移动到新分支）。
 * - 仅保存记录：更新 manual_category（manual_tag 保持不变）
 * - AI 记录：同步更新其全部要点的 category，使整条记录（含要点子树）整体移动到新分类分支
 * @param {number} recordId 记录 id
 * @param {string} category 新分类（领域大类，不能为空）
 * @returns {string|null} 记录归属日期（供重新导出 Markdown），找不到返回 null
 */
export function updateRecordCategory(recordId, category) {
  bumpDataVersion()
  const cat = String(category ?? '').trim()
  if (!cat) throw new Error('分类不能为空')
  const row = db.prepare('SELECT record_date, manual_tag FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const hasSubTags = !!db.prepare('SELECT 1 FROM tags WHERE category = ? AND name != ? LIMIT 1').get(cat, cat)
  const effectiveEmptyTag = !hasSubTags || String(row.manual_tag || '').trim() === ''
  const apply = db.transaction(() => {
    if (!hasSubTags) {
      db.prepare("UPDATE records SET manual_category = ?, manual_tag = '' WHERE id = ?").run(cat, recordId)
    } else {
      db.prepare('UPDATE records SET manual_category = ? WHERE id = ?').run(cat, recordId)
    }
    // AI 记录：整棵要点树的 category 同步更新；无标签分类或标签为空时同步清空残留 points.tag
    if (effectiveEmptyTag) {
      db.prepare("UPDATE points SET category = ?, tag = '' WHERE record_id = ?").run(cat, recordId)
    } else {
      db.prepare('UPDATE points SET category = ? WHERE record_id = ?').run(cat, recordId)
      if (String(row.manual_tag || '').trim()) ensureTagEntry(cat, row.manual_tag, 'custom')
    }
  })
  apply()
  return row.record_date
}

/**
 * v73：一键把某一天的全部「当日复盘」记录统一设成同一个分类 / 标签（零 DDL）。
 * v1.0：当设置为无标签分类（category 非空且 tag 为空）时，同步清空 points.tag 残留，
 * 避免历史 AI 标签尾巴继续留在导图 / 复习分类里。
 */
export function bulkSetDayCategoryTag(date, category, tag) {
  bumpDataVersion()
  const cat = String(category ?? '').trim()
  if (!cat) throw new Error('分类不能为空')
  const dateStr = String(date ?? '').trim()
  const newTag = String(tag ?? '').trim()

  const ids = db
    .prepare(`
      SELECT id FROM records
      WHERE record_date = ? AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      ORDER BY id
    `)
    .all(dateStr)
    .map((r) => r.id)

  const updateRecord = db.prepare('UPDATE records SET manual_category = ?, manual_tag = ? WHERE id = ?')
  const updatePoints = db.prepare('UPDATE points SET category = ?, tag = ? WHERE record_id = ?')
  const apply = db.transaction((recordIds) => {
    for (const id of recordIds) {
      updateRecord.run(cat, newTag, id)
      updatePoints.run(cat, newTag, id)
    }
    if (newTag) ensureTagEntry(cat, newTag, 'custom')
  })
  apply(ids)

  const skipped = db
    .prepare(`
      SELECT COUNT(*) c FROM records
      WHERE record_date = ? AND COALESCE(period_type, 'day') != 'day'
    `)
    .get(dateStr).c

  return { updated: ids.length, recordDate: dateStr, skipped }
}

/**
 * 一站式编辑单条记录（统一编辑弹窗 / 分类标签编辑专用）：
 * v1.0：当 manual_tag 为空时（无标签分类），同步清空 points.tag 并对齐 points.category。
 */
export function updateRecordFull(recordId, { content, category, tag, images } = {}) {
  const cat = String(category ?? '').trim()
  if (!cat) throw new Error('分类不能为空')
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const nextContent = String(content ?? '').trim()
  const nextImages = Array.isArray(images) ? images : []
  const fileCount = Number(db.prepare('SELECT COUNT(*) AS n FROM record_files WHERE record_id = ?').get(recordId).n) || 0
  if (!nextContent && nextImages.length === 0 && fileCount === 0) {
    throw new Error('记录内容与图片不能同时为空')
  }
  bumpDataVersion()
  const newTag = String(tag ?? '').trim()
  const apply = db.transaction(() => {
    db.prepare('UPDATE records SET content = ?, manual_category = ?, manual_tag = ? WHERE id = ?').run(
      nextContent,
      cat,
      newTag,
      recordId
    )
    db.prepare('UPDATE points SET category = ?, tag = ? WHERE record_id = ?').run(cat, newTag, recordId)
    db.prepare('DELETE FROM record_images WHERE record_id = ?').run(recordId)
    const insertImage = db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)')
    nextImages.forEach((filename, i) => insertImage.run(recordId, String(filename), i))
    if (newTag) ensureTagEntry(cat, newTag, 'custom')
  })
  apply()
  return row.record_date
}

/**
 * 只更新一条记录的「正文 + 图片」，完全不碰分类/标签（编辑记录弹窗专用）。
 * 与 updateRecordFull 的区别：不做分类非空校验，也不写 manual_category / manual_tag / points，
 * 因为分类与标签已收敛到「记录卡片右上角的分类徽章」单独维护。
 * @param {number} recordId 记录 id
 * @param {{content?: string, images?: string[]}} payload
 * @returns {string|null} 记录归属日期（供重新导出 Markdown），找不到返回 null
 */
export function updateRecordBody(recordId, { content, images } = {}) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const apply = db.transaction(() => {
    if (content != null) {
      db.prepare('UPDATE records SET content = ? WHERE id = ?').run(String(content ?? '').trim(), recordId)
    }
    if (Array.isArray(images)) {
      db.prepare('DELETE FROM record_images WHERE record_id = ?').run(recordId)
      const insertImage = db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)')
      images.forEach((filename, i) => insertImage.run(recordId, String(filename), i))
    }
  })
  apply()
  return row.record_date
}

/**
 * v76.62：**编辑记录弹窗的唯一落库入口** —— 「改正文/图片」与「是否清 AI 沉淀」在同一事务内完成。
 *
 * 为什么要把两者并进一个事务（v76.46 的教训）：
 *   旧实现是 `clearRecordAISummary(id)`（事务 A）→ `updateRecordBody(id)`（事务 B），
 *   两个事务之间有窗口。若 B 因任何原因失败（记录被并发软删 / SQLITE_BUSY / 磁盘异常），
 *   A 已提交、B 未提交 —— 结果就是**用户正文没改成功、AI 成果却被清空了**，且不可撤销。
 *   本函数用单个 `db.transaction()` 把两步捆成原子操作：要么都成，要么都不成。
 *
 * v76.62 行为反转（用户拍板）：**clearAI 默认 false = 保留现有 AI 成果**。
 *   理由：手动「改正文」绝大多数场景只是修缮措辞/补几个字，AI 提炼仍然有效；
 *   默认清空是「用便利性换数据安全」，代价不可逆。现在只有用户**显式勾选重做**时才清。
 *
 * @param {number} recordId 记录 id
 * @param {{content?: string, images?: string[], clearAI?: boolean}} payload
 * @returns {{date:string, clearAI:boolean, cleared:{points:number, hadSummary:boolean}|null}|null}
 *          记录不存在 → null；cleared 仅在 clearAI=true 时非空
 */
export function updateRecordBodyAtomic(recordId, { content, images, clearAI } = {}) {
  const row = db.prepare('SELECT record_date, content, summary, ai_provider FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const finalContent = content != null ? String(content ?? '').trim() : String(row.content || '').trim()
  const finalImgCount = Array.isArray(images)
    ? images.length
    : Number(db.prepare('SELECT COUNT(*) AS n FROM record_images WHERE record_id = ?').get(recordId).n) || 0
  const fileCount = Number(db.prepare('SELECT COUNT(*) AS n FROM record_files WHERE record_id = ?').get(recordId).n) || 0
  if (!finalContent && finalImgCount === 0 && fileCount === 0) {
    throw new Error('记录内容与图片不能同时为空')
  }
  const doClear = clearAI === true
  const hadSummary = !!(String(row.summary || '').trim() || String(row.ai_provider || '').trim())
  let removedPoints = 0
  const apply = db.transaction(() => {
    // ① 正文 + 图片（与 updateRecordBody 完全同语义：content 为 null 时不动，images 非数组时不动）
    if (content != null) {
      db.prepare('UPDATE records SET content = ? WHERE id = ?').run(String(content ?? '').trim(), recordId)
    }
    if (Array.isArray(images)) {
      db.prepare('DELETE FROM record_images WHERE record_id = ?').run(recordId)
      const insertImage = db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)')
      images.forEach((filename, i) => insertImage.run(recordId, String(filename), i))
    }
    // ② 仅当显式要求重做时才清 AI 沉淀（同一事务，不可能半完成）
    if (doClear) {
      removedPoints = db.prepare('DELETE FROM points WHERE record_id = ?').run(recordId).changes
      db.prepare("UPDATE records SET summary = '', raw_response = '', ai_provider = '' WHERE id = ?").run(recordId)
    }
  })
  apply()
  bumpDataVersion()
  return {
    date: row.record_date,
    clearAI: doClear,
    cleared: doClear ? { points: removedPoints, hadSummary } : null
  }
}

/**
 * v76.46：把一条记录**还原为纯人工记录** —— 清空 AI 总结 / 原始响应 / 来源标识，
 * 并删除该记录下所有 AI 提炼要点（points 整棵树）。
 *
 * 为什么必须有这个函数：用户手动「编辑」正文并保存后，旧的 AI 总结与要点**与正文已经
 * 不再对应**；只要它们还在库里，右侧导图就会继续按旧要点渲染（"左边改了、右边还是旧的"
 * 死锁，用户实测报的正是这个），卡片上的「· DeepSeek」来源标签也不会消失。
 *
 * 副作用边界（刻意如此）：
 *   - 只动 AI 派生数据（summary / raw_response / ai_provider / points），
 *     **不碰** content、record_images、record_files、created_at、分类标签手动值；
 *   - 复习卡（review_cards 按 record_id 建，无文本列）保留 —— 复习时读的是记录本体，
 *     清掉总结后它自然反映人工正文。
 * @param {number} recordId
 * @returns {{date:string, points:number, hadSummary:boolean}|null} 记录不存在 → null
 */
export function clearRecordAISummary(recordId) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date, summary, ai_provider FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const hadSummary = !!(String(row.summary || '').trim() || String(row.ai_provider || '').trim())
  let removed = 0
  const apply = db.transaction(() => {
    removed = db.prepare('DELETE FROM points WHERE record_id = ?').run(recordId).changes
    db.prepare("UPDATE records SET summary = '', raw_response = '', ai_provider = '' WHERE id = ?").run(recordId)
  })
  apply()
  bumpDataVersion()
  return { date: row.record_date, points: removed, hadSummary }
}

/**
 * 整组替换某条记录的图片附件引用（用于从界面删除其中一张图片）。
 * 只改 record_images 关联表；图片文件本体的删除由调用方通过 image:delete 完成。
 * @param {number} recordId 记录 id
 * @param {string[]} images 剩余的文件名列表（按新顺序排列）
 * @returns {string|null} 记录归属日期
 */
export function updateRecordImages(recordId, images) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const apply = db.transaction(() => {
    db.prepare('DELETE FROM record_images WHERE record_id = ?').run(recordId)
    const insertImage = db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)')
    ;(images || []).forEach((filename, i) => insertImage.run(recordId, filename, i))
  })
  apply()
  return row.record_date
}

/** 删除某条记录对单张图片的关联引用（不删物理文件，物理文件由调用方移入 Windows 回收站） */
export function removeRecordImage(recordId, filename) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  db.prepare('DELETE FROM record_images WHERE record_id = ? AND filename = ?').run(recordId, String(filename || ''))
  return row.record_date
}

let imageTrashImpl = null

export function setImageTrashImpl(fn) {
  imageTrashImpl = typeof fn === 'function' ? fn : null
}

/** 严格校验图片路径必须落在 imagesDir 目录内部，防目录穿越 */
export function resolveSafeImageTarget(imagesDir, filename) {
  const dirStr = String(imagesDir || '').trim()
  const raw = String(filename || '').trim()
  if (!dirStr || !raw || raw.includes('..') || /[\\/]/.test(raw)) {
    throw new Error('非法的图片文件名')
  }
  const dirAbs = path.resolve(dirStr)
  const targetAbs = path.resolve(dirAbs, raw)
  const rel = path.relative(dirAbs, targetAbs)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('拒绝操作图片目录之外的路径')
  }
  return targetAbs
}

/** 将本地单张截图安全移入 Windows 回收站（文件已不存在则静默跳过；单测可注入 trashImpl） */
export async function trashImageFileSafe(imagesDir, filename, trashImpl = null) {
  const targetAbs = resolveSafeImageTarget(imagesDir, filename)
  if (!fs.existsSync(targetAbs)) return { deleted: true, missing: true, trashed: false, path: targetAbs }
  const impl = typeof trashImpl === 'function'
    ? trashImpl
    : imageTrashImpl || (async (p) => {
        const { shell } = await import('electron')
        await shell.trashItem(p)
      })
  await impl(targetAbs)
  return { deleted: true, missing: false, trashed: true, path: targetAbs }
}

/**
 * v76.43：把单条记录整体迁移到另一个日期（跨天迁移 · 单条精准）。
 *
 * 为什么只改 record_date 就够：正文 / 总结 / 要点 / 图片 / 附件 / 复习卡的关联键
 *   全是 records.id（points.record_id、record_images.record_id、record_files.record_id、
 *   review_cards.record_id），一条日期副本都没有 —— 迁移不存在"搬到一半"的中间态，
 *   也不需要连着更新任何派生表。
 * created_at 刻意不动：它是用户那一刻真实写下的时间，迁走后卡片上的 HH:MM 保持一致，
 *   只有"归属哪一天"变了（需求里"保留原记录的具体时分秒时间戳"的落点就在这里）。
 * 只允许迁移「回收站之外」的记录：回收站里的记录保持原日期便于追溯，拒绝迁移。
 *
 * @param {number} recordId
 * @param {string} newDate YYYY-MM-DD
 * @returns {{moved:number, id:number, from:string|null, to:string}}
 */
export function moveRecordToDate(recordId, newDate) {
  const id = Number(recordId)
  const to = String(newDate || '').trim()
  if (!Number.isInteger(id) || id <= 0) throw new Error('记录 ID 无效')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error('目标日期格式不正确（应为 YYYY-MM-DD）')
  bumpDataVersion()
  const row = db
    .prepare("SELECT record_date FROM records WHERE id = ? AND COALESCE(deleted_at, '') = ''")
    .get(id)
  if (!row) throw new Error('记录不存在或已在回收站中，无法迁移')
  const from = row.record_date
  if (from === to) return { moved: 0, id, from, to }
  db.prepare('UPDATE records SET record_date = ? WHERE id = ?').run(to, id)
  return { moved: 1, id, from, to }
}

/**
 * v76.43：把某一天的全部（未删除）记录批量迁移到目标日期（跨天迁移 · 整天批量）。
 *
 * 语义就是「这一天的一切都属于这一天」：周期总结行（period_type != 'day'）一并搬走，
 *   所以只该由界面的"日视角"发起（主界面大标题点击）。
 * 目标日期已有记录时直接**合并**，不做冲突检查 —— 迁移是"搬家"不是"覆盖"。
 * @param {string} fromDate YYYY-MM-DD
 * @param {string} toDate   YYYY-MM-DD
 * @returns {{moved:number, from:string, to:string}}
 */
export function moveDayToDate(fromDate, toDate) {
  const from = String(fromDate || '').trim()
  const to = String(toDate || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error('日期格式不正确（应为 YYYY-MM-DD）')
  }
  if (from === to) return { moved: 0, from, to }
  bumpDataVersion()
  const info = db
    .prepare("UPDATE records SET record_date = ? WHERE record_date = ? AND COALESCE(deleted_at, '') = ''")
    .run(to, from)
  return { moved: info.changes, from, to }
}

/**
 * 删除单条记录（外键级联：要点/连线/图片关联一并删除）
 * @param {number} recordId 记录 id
 * @returns {string|null} 记录归属日期（供重新导出 Markdown），找不到返回 null
 */
export function deleteRecordById(recordId) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  // v75：先清掉这条记录对应的复习卡。
  // 表上已有 ON DELETE CASCADE，这里再显式删一次做双保险（不依赖 foreign_keys pragma 是否开启）。
  deleteReviewCardByRecord(recordId)
  db.prepare('DELETE FROM records WHERE id = ?').run(recordId)
  return row.record_date
}

// ============================================================================
// v76.42：软删除 / 回收站（records.deleted_at）
//
// 设计要点：
//   · 删除 = 软删除（只写 deleted_at），派生数据（points / review_cards /
//     record_images / record_files）**一概不动** —— 还原时全链路无损恢复；
//   · 所有主线查询统一 COALESCE(deleted_at,'') = '' 隔离：删除后立刻从
//     日列表 / 搜索 / 日历 / 导图 / 复习 / 统计 中消失（不是"看不见但还算数"）；
//   · 回收站保留 30 天，到期由 purgeExpiredTrash 物理清理。
// ============================================================================

/** 回收站保留天数 */
export const TRASH_RETENTION_DAYS = 30

/** 'YYYY-MM-DD HH:MM:SS'（本地时间）→ Date；解析失败返回 null */
function parseLocalStamp(s) {
  const t = String(s || '').trim()
  if (!t) return null
  const d = new Date(t.replace(' ', 'T'))
  return Number.isNaN(d.getTime()) ? null : d
}

/** 距物理清理还剩几天（0 = 已到期） */
export function trashDaysLeft(deletedAt, retentionDays = TRASH_RETENTION_DAYS) {
  const d = parseLocalStamp(deletedAt)
  if (!d) return retentionDays
  const passed = Math.floor((Date.now() - d.getTime()) / 86400000)
  return Math.max(0, retentionDays - passed)
}

/** 回收站摘要：正文前两行、压平换行与连续空白（多行代码也单行化展示） */
function trashExcerpt(content) {
  const lines = String(content || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)
  const out = lines.join(' ／ ')
  return out.length > 120 ? out.slice(0, 120) + '…' : out
}

/** 取出若干记录行引用的图片/附件文件名（物理清理前调用，供调用方搬文件） */
function trashPayload(rows) {
  const stmtImg = db.prepare('SELECT DISTINCT filename FROM record_images WHERE record_id = ?')
  const stmtFile = db.prepare('SELECT DISTINCT filename FROM record_files WHERE record_id = ?')
  return rows.map((r) => ({
    id: r.id,
    recordDate: r.record_date,
    images: stmtImg.all(r.id).map((x) => x.filename),
    files: stmtFile.all(r.id).map((x) => x.filename)
  }))
}

/** 物理删除若干记录 id（含派生数据；显式删做双保险，不依赖外键 pragma） */
function hardDeleteIds(ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  if (list.length === 0) return 0
  const ph = list.map(() => '?').join(',')
  const apply = db.transaction(() => {
    db.prepare(`DELETE FROM review_cards WHERE record_id IN (${ph})`).run(...list)
    db.prepare(`DELETE FROM points WHERE record_id IN (${ph})`).run(...list)
    db.prepare(`DELETE FROM record_images WHERE record_id IN (${ph})`).run(...list)
    db.prepare(`DELETE FROM record_files WHERE record_id IN (${ph})`).run(...list)
    db.prepare(`DELETE FROM records WHERE id IN (${ph})`).run(...list)
  })
  apply()
  return list.length
}

/**
 * 软删除单条记录（进回收站）。
 * @param {number} recordId
 * @returns {{id:number, recordDate:string}|null} 记录不存在返回 null
 */
export function softDeleteRecord(recordId) {
  const id = Number(recordId)
  if (!Number.isInteger(id) || id <= 0) return null
  const row = db.prepare('SELECT record_date FROM records WHERE id = ?').get(id)
  if (!row) return null
  bumpDataVersion()
  db.prepare("UPDATE records SET deleted_at = datetime('now','localtime') WHERE id = ?").run(id)
  return { id, recordDate: row.record_date }
}

/**
 * 批量软删除某一天的「日」记录（「删除当天记录」按钮用）。
 * ⚠️ 只作用于 COALESCE(period_type,'day')='day'：周期总结行（周/月/年）是对整周的聚合，
 *    不属于「当天的一次复盘」，与 bulkSetDayCategoryTag 的口径保持一致。
 * @param {string} date YYYY-MM-DD
 * @returns {{removed:number, recordDate:string}}
 */
export function softDeleteRecordsByDate(date) {
  const d = String(date || '').trim()
  if (!d) return { removed: 0, recordDate: d }
  bumpDataVersion()
  const info = db
    .prepare(`UPDATE records SET deleted_at = datetime('now','localtime')
              WHERE record_date = ? AND COALESCE(period_type, 'day') = 'day'
                AND COALESCE(deleted_at, '') = ''`)
    .run(d)
  return { removed: Number(info.changes) || 0, recordDate: d }
}

/**
 * 从回收站还原一条记录（deleted_at 置回 ''）。
 * @returns {{id:number, recordDate:string}|null} 不在回收站/不存在返回 null
 */
export function restoreRecord(recordId) {
  const id = Number(recordId)
  if (!Number.isInteger(id) || id <= 0) return null
  const row = db
    .prepare("SELECT record_date FROM records WHERE id = ? AND COALESCE(deleted_at, '') <> ''")
    .get(id)
  if (!row) return null
  bumpDataVersion()
  db.prepare("UPDATE records SET deleted_at = '' WHERE id = ?").run(id)
  return { id, recordDate: row.record_date }
}

/** 判断某图片文件是否仍被任何有效记录、软删记录或软删图片表引用 */
export function isImageFilenameReferenced(filename) {
  const fn = String(filename || '').trim()
  if (!fn) return false
  const hit1 = db.prepare('SELECT 1 FROM record_images WHERE filename = ? LIMIT 1').get(fn)
  if (hit1) return true
  const hit2 = db.prepare('SELECT 1 FROM deleted_images WHERE filename = ? LIMIT 1').get(fn)
  return Boolean(hit2)
}

/** 判断某附件文件是否仍被任何记录引用 */
export function isFileFilenameReferenced(filename) {
  const fn = String(filename || '').trim()
  if (!fn) return false
  return Boolean(db.prepare('SELECT 1 FROM record_files WHERE filename = ? LIMIT 1').get(fn))
}

/** 将编辑记录保存时移除的差集图片记入 deleted_images（保留物理文件在 imagesDir，30 天可恢复） */
export function recordRemovedImagesToTrash(recordId, recordDate, removedFilenames) {
  const id = Number(recordId)
  const list = Array.isArray(removedFilenames)
    ? [...new Set(removedFilenames.map((f) => String(f || '').trim()).filter(Boolean))]
    : []
  if (!Number.isInteger(id) || id <= 0 || list.length === 0) return []
  const dateStr = String(recordDate || '').trim()
  const inserted = []
  const apply = db.transaction(() => {
    const stmt = db.prepare(
      "INSERT INTO deleted_images (record_id, record_date, filename, deleted_at) VALUES (?, ?, ?, datetime('now','localtime'))"
    )
    for (const fn of list) {
      const info = stmt.run(id, dateStr, fn)
      inserted.push({ id: Number(info.lastInsertRowid), recordId: id, recordDate: dateStr, filename: fn })
    }
  })
  apply()
  bumpDataVersion()
  return inserted
}

/** 软删除记录中的单张图片：解除 record_images 关联并暂存到 deleted_images（保留 30 天，文件留在 imagesDir）；
 *  若纯图记录被删空且无正文/附件，则自动清理空壳记录行并在 deleted_images 记 record_id=0 供恢复重建。 */
export function softDeleteRecordImage(recordId, filename) {
  const id = Number(recordId)
  const fn = String(filename || '').trim()
  if (!Number.isInteger(id) || id <= 0) throw new Error('记录 ID 无效')
  if (!fn) throw new Error('图片文件名不能为空')
  const row = db
    .prepare("SELECT id, record_date, content, COALESCE(period_type, 'day') AS period_type FROM records WHERE id = ?")
    .get(id)
  if (!row) throw new Error('原记录不存在')
  bumpDataVersion()
  let deletedImageId = 0
  let autoCleanedRecord = false
  const apply = db.transaction(() => {
    db.prepare('DELETE FROM record_images WHERE record_id = ? AND filename = ?').run(id, fn)
    const remainImgs = Number(db.prepare('SELECT COUNT(*) AS n FROM record_images WHERE record_id = ?').get(id).n) || 0
    const remainFiles = Number(db.prepare('SELECT COUNT(*) AS n FROM record_files WHERE record_id = ?').get(id).n) || 0
    const hasText = String(row.content || '').trim().length > 0
    if (row.period_type === 'day' && !hasText && remainImgs === 0 && remainFiles === 0) {
      db.prepare('DELETE FROM review_cards WHERE record_id = ?').run(id)
      db.prepare('DELETE FROM points WHERE record_id = ?').run(id)
      db.prepare('DELETE FROM records WHERE id = ?').run(id)
      autoCleanedRecord = true
    }
    const info = db
      .prepare("INSERT INTO deleted_images (record_id, record_date, filename, deleted_at) VALUES (?, ?, ?, datetime('now','localtime'))")
      .run(autoCleanedRecord ? 0 : id, String(row.record_date || ''), fn)
    deletedImageId = Number(info.lastInsertRowid)
  })
  apply()
  bumpDataVersion()
  return {
    id: deletedImageId,
    recordId: id,
    recordDate: row.record_date || '',
    filename: fn,
    deleted: true,
    autoCleanedRecord
  }
}

/** 已软删除图片列表（倒序） */
export function getDeletedImages() {
  const rows = db
    .prepare('SELECT id, record_id, record_date, filename, deleted_at FROM deleted_images ORDER BY deleted_at DESC, id DESC')
    .all()
  return rows.map((r) => ({
    kind: 'image',
    id: r.id,
    recordId: r.record_id,
    recordDate: r.record_date || '',
    filename: r.filename,
    deletedAt: r.deleted_at || '',
    daysLeft: trashDaysLeft(r.deleted_at),
    excerpt: r.filename
  }))
}

/** 回收站列表（删除时间倒序，记录列表；附带关联图片供缩略图预览）。 */
export function getTrashRecords() {
  const rows = db
    .prepare(`SELECT id, record_date, content, deleted_at, COALESCE(period_type, 'day') AS period_type
              FROM records
              WHERE COALESCE(deleted_at, '') <> ''
              ORDER BY deleted_at DESC, id DESC`)
    .all()
  const imgsByRec = new Map()
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id)
    const ph = ids.map(() => '?').join(',')
    const imgRows = db
      .prepare(`SELECT record_id, filename FROM record_images WHERE record_id IN (${ph}) ORDER BY sort_order ASC, id ASC`)
      .all(...ids)
    for (const ir of imgRows) {
      if (!imgsByRec.has(ir.record_id)) imgsByRec.set(ir.record_id, [])
      imgsByRec.get(ir.record_id).push(ir.filename)
    }
  }
  return rows.map((r) => ({
    kind: 'record',
    id: r.id,
    recordDate: r.record_date,
    deletedAt: r.deleted_at || '',
    daysLeft: trashDaysLeft(r.deleted_at),
    excerpt: trashExcerpt(r.content),
    periodType: r.period_type || 'day',
    images: imgsByRec.get(r.id) || []
  }))
}

/** 统一回收站视图（已删记录 + 已删图片按删除时间倒序混排） */
export function getTrashAll() {
  const records = getTrashRecords()
  const images = getDeletedImages()
  const items = [...records, ...images].sort((a, b) => {
    if (a.deletedAt !== b.deletedAt) return a.deletedAt < b.deletedAt ? 1 : -1
    return Number(b.id) - Number(a.id)
  })
  return {
    items,
    records,
    images,
    recordCount: records.length,
    imageCount: images.length,
    count: items.length
  }
}

/** 回收站条数（含已删记录 + 已删图片） */
export function getTrashCount() {
  const recN = Number(db.prepare("SELECT COUNT(*) AS n FROM records WHERE COALESCE(deleted_at, '') <> ''").get().n) || 0
  const imgN = Number(db.prepare('SELECT COUNT(*) AS n FROM deleted_images').get().n) || 0
  return recN + imgN
}

/** 还原回收站中的单张图片：
 *  ① 原记录存活 → 直接挂回 record_images；
 *  ② 原记录处于软删除态 → 自动复活原记录（deleted_at = ''）并挂回图片；
 *  ③ 原记录已因纯图空壳被自动清理（record_id = 0）或调用方传 autoRecreate=true 且原记录不存在 →
 *     自动按 record_date 重建日记录、挂回图片并建复习卡。 */
export function restoreDeletedImage(deletedImageId, opts = {}) {
  const did = Number(deletedImageId)
  if (!Number.isInteger(did) || did <= 0) return null
  const row = db.prepare('SELECT id, record_id, record_date, filename FROM deleted_images WHERE id = ?').get(did)
  if (!row) return null
  const autoRecreate = Boolean(opts && opts.autoRecreate) || Number(row.record_id) <= 0
  const rec = Number(row.record_id) > 0
    ? db.prepare("SELECT id, record_date, COALESCE(deleted_at, '') AS deleted_at FROM records WHERE id = ?").get(row.record_id)
    : null
  if (!rec && !autoRecreate) {
    throw new Error('原所属记录已被彻底删除，无法还原回原记录')
  }
  bumpDataVersion()
  let targetRecordId = rec ? rec.id : 0
  let targetDate = (rec && rec.record_date) || row.record_date || reviewTodayStr()
  let recordRestored = false
  let recordRecreated = false
  const apply = db.transaction(() => {
    if (!rec) {
      const info = db
        .prepare(`INSERT INTO records (record_date, content, summary, ai_provider, period_type, period_range, raw_response, manual_category, manual_tag)
                  VALUES (?, '', '', '', 'day', '', '', '', '')`)
        .run(targetDate)
      targetRecordId = Number(info.lastInsertRowid)
      db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, 0)').run(targetRecordId, row.filename)
      ensureReviewCardForRecord(targetRecordId, targetDate, 'day')
      recordRecreated = true
    } else {
      if (rec.deleted_at) {
        db.prepare("UPDATE records SET deleted_at = '' WHERE id = ?").run(rec.id)
        recordRestored = true
      }
      const exists = db
        .prepare('SELECT 1 FROM record_images WHERE record_id = ? AND filename = ? LIMIT 1')
        .get(rec.id, row.filename)
      if (!exists) {
        const nextSort =
          Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS s FROM record_images WHERE record_id = ?').get(rec.id).s) || 0
        db.prepare('INSERT INTO record_images (record_id, filename, sort_order) VALUES (?, ?, ?)').run(rec.id, row.filename, nextSort)
      }
    }
    db.prepare('DELETE FROM deleted_images WHERE id = ?').run(did)
  })
  apply()
  bumpDataVersion()
  return {
    id: did,
    restored: true,
    recordId: targetRecordId,
    recordDate: targetDate,
    filename: row.filename,
    recordSoftDeleted: false,
    recordRestored,
    recordRecreated
  }
}

/** 彻底删除回收站中的单张图片记录（返回 shouldTrashFile 指示调用方移入 Windows 回收站） */
export function hardDeleteImage(deletedImageId) {
  const did = Number(deletedImageId)
  if (!Number.isInteger(did) || did <= 0) return null
  const row = db.prepare('SELECT id, record_id, record_date, filename FROM deleted_images WHERE id = ?').get(did)
  if (!row) return null
  bumpDataVersion()
  db.prepare('DELETE FROM deleted_images WHERE id = ?').run(did)
  const shouldTrashFile = !isImageFilenameReferenced(row.filename)
  return {
    id: did,
    recordId: row.record_id,
    recordDate: row.record_date || '',
    filename: row.filename,
    shouldTrashFile
  }
}

/** 批量还原回收站条目（支持记录与图片混选；单条异常收集而不中断其它可用条目） */
export function batchRestoreTrash(items) {
  const list = Array.isArray(items) ? items : []
  let restored = 0
  const recordDates = new Set()
  const restoredRecordIds = []
  const errors = []
  for (const it of list) {
    if (!it || it.id == null) continue
    try {
      if (it.kind === 'image') {
        const res = restoreDeletedImage(Number(it.id), { autoRecreate: true })
        if (res) {
          restored += 1
          if (res.recordDate && !res.recordSoftDeleted) recordDates.add(res.recordDate)
        }
      } else {
        const res = restoreRecord(Number(it.id))
        if (res) {
          restored += 1
          restoredRecordIds.push(res.id)
          if (res.recordDate) recordDates.add(res.recordDate)
        }
      }
    } catch (err) {
      errors.push(err && err.message ? err.message : String(err))
    }
  }
  return { restored, recordDates: [...recordDates], restoredRecordIds, errors }
}

/** 批量彻底删除回收站条目（支持记录与图片混选） */
export function batchHardDeleteTrash(items) {
  const list = Array.isArray(items) ? items : []
  const recIds = []
  const imgIds = []
  for (const it of list) {
    if (!it) continue
    const id = Number(it.id)
    if (!Number.isInteger(id) || id <= 0) continue
    if (it.kind === 'image') imgIds.push(id)
    else recIds.push(id)
  }
  let removed = 0
  const recordDates = new Set()
  const recordPayloadItems = []
  const imagesToTrash = []

  if (recIds.length > 0) {
    const ph = recIds.map(() => '?').join(',')
    const rows = db
      .prepare(`SELECT id, record_date FROM records WHERE id IN (${ph}) AND COALESCE(deleted_at, '') <> ''`)
      .all(...recIds)
    if (rows.length > 0) {
      const payload = trashPayload(rows)
      recordPayloadItems.push(...payload)
      for (const r of rows) if (r.record_date) recordDates.add(r.record_date)
      removed += hardDeleteIds(rows.map((r) => r.id))
    }
  }

  if (imgIds.length > 0) {
    const ph = imgIds.map(() => '?').join(',')
    const imgRows = db.prepare(`SELECT id, record_date, filename FROM deleted_images WHERE id IN (${ph})`).all(...imgIds)
    if (imgRows.length > 0) {
      db.prepare(`DELETE FROM deleted_images WHERE id IN (${ph})`).run(...imgIds)
      removed += imgRows.length
      const seenFn = new Set()
      for (const r of imgRows) {
        if (!seenFn.has(r.filename) && !isImageFilenameReferenced(r.filename)) {
          seenFn.add(r.filename)
          imagesToTrash.push(r.filename)
        }
      }
    }
  }

  for (const item of recordPayloadItems) {
    item.images = (item.images || []).filter((fn) => !isImageFilenameReferenced(fn))
    item.files = (item.files || []).filter((fn) => !isFileFilenameReferenced(fn))
  }

  if (removed > 0) bumpDataVersion()
  return {
    removed,
    recordPayloadItems,
    imagesToTrash,
    recordDates: [...recordDates]
  }
}

/**
 * 彻底物理删除回收站中的一条记录。
 * ⚠️ 只允许删「已在回收站」的记录 —— 正常记录必须走软删除，避免误调用直接抹掉数据。
 * @returns {{id, recordDate, images:string[], files:string[]}|null}
 */
export function hardDeleteRecord(recordId) {
  const id = Number(recordId)
  if (!Number.isInteger(id) || id <= 0) return null
  const row = db
    .prepare("SELECT id, record_date FROM records WHERE id = ? AND COALESCE(deleted_at, '') <> ''")
    .get(id)
  if (!row) return null
  const payload = trashPayload([row])[0]
  hardDeleteIds([id])
  payload.images = (payload.images || []).filter((fn) => !isImageFilenameReferenced(fn))
  payload.files = (payload.files || []).filter((fn) => !isFileFilenameReferenced(fn))
  bumpDataVersion()
  return payload
}

/**
 * 一键清空回收站（支持按分栏独立清空：scope = 'record' | 'image' | 'all'，默认 'all' 向后兼容）。
 * 物理搬移文件前统一做引用计数过滤，防止分栏清空或跨记录共享文件导致裂图。
 * @param {'all'|'record'|'image'} [scope]
 * @returns {{removed:number, scope:string, items:Array<{id,recordDate,images,files}>, trashedImages:string[]}}
 */
export function emptyTrash(scope = 'all') {
  const sc = scope === 'record' || scope === 'image' ? scope : 'all'
  const wantRec = sc === 'all' || sc === 'record'
  const wantImg = sc === 'all' || sc === 'image'
  const rows = wantRec ? db.prepare("SELECT id, record_date FROM records WHERE COALESCE(deleted_at, '') <> ''").all() : []
  const imgRows = wantImg ? db.prepare('SELECT id, filename FROM deleted_images').all() : []
  if (rows.length === 0 && imgRows.length === 0) return { removed: 0, scope: sc, items: [], trashedImages: [] }
  const items = rows.length ? trashPayload(rows) : []
  if (rows.length) hardDeleteIds(rows.map((r) => r.id))
  if (imgRows.length) db.prepare('DELETE FROM deleted_images').run()
  for (const item of items) {
    item.images = (item.images || []).filter((fn) => !isImageFilenameReferenced(fn))
    item.files = (item.files || []).filter((fn) => !isFileFilenameReferenced(fn))
  }
  const trashedImages = []
  const seen = new Set()
  for (const r of imgRows) {
    if (!seen.has(r.filename) && !isImageFilenameReferenced(r.filename)) {
      seen.add(r.filename)
      trashedImages.push(r.filename)
    }
  }
  bumpDataVersion()
  return { removed: rows.length + imgRows.length, scope: sc, items, trashedImages }
}

/**
 * 自动老化：物理清理超过保留期（默认 30 天）的回收站记录与软删图片。
 * @param {number} [days] 保留天数
 * @returns {{removed:number, items:Array<{id,recordDate,images,files}>, trashedImages:string[]}}
 */
export function purgeExpiredTrash(days = TRASH_RETENTION_DAYS) {
  const n = Math.max(1, Number(days) || TRASH_RETENTION_DAYS)
  const cutoff = `-${n} days`
  const rows = db
    .prepare(`SELECT id, record_date FROM records
              WHERE COALESCE(deleted_at, '') <> ''
                AND deleted_at < datetime('now', ?, 'localtime')`)
    .all(cutoff)
  const imgRows = db
    .prepare("SELECT id, filename FROM deleted_images WHERE deleted_at < datetime('now', ?, 'localtime')")
    .all(cutoff)
  if (rows.length === 0 && imgRows.length === 0) return { removed: 0, items: [], trashedImages: [] }
  const items = rows.length ? trashPayload(rows) : []
  if (rows.length) hardDeleteIds(rows.map((r) => r.id))
  if (imgRows.length) {
    const ph = imgRows.map(() => '?').join(',')
    db.prepare(`DELETE FROM deleted_images WHERE id IN (${ph})`).run(...imgRows.map((r) => r.id))
  }
  for (const item of items) {
    item.images = (item.images || []).filter((fn) => !isImageFilenameReferenced(fn))
    item.files = (item.files || []).filter((fn) => !isFileFilenameReferenced(fn))
  }
  const trashedImages = []
  const seen = new Set()
  for (const r of imgRows) {
    if (!seen.has(r.filename) && !isImageFilenameReferenced(r.filename)) {
      seen.add(r.filename)
      trashedImages.push(r.filename)
    }
  }
  bumpDataVersion()
  return { removed: rows.length + imgRows.length, items, trashedImages }
}

/** 单条记录引用的图片文件名（删除单条记录时迁移图片文件用） */
export function getImageFilenamesByRecord(recordId) {
  return db
    .prepare('SELECT DISTINCT filename FROM record_images WHERE record_id = ?')
    .all(recordId)
    .map((row) => row.filename)
}

/** 库中所有仍被引用的图片文件名（含 record_images 与 30 天软删暂存 deleted_images，防启动孤儿清理误删） */
export function getAllReferencedImages() {
  return db
    .prepare(`
      SELECT DISTINCT filename FROM record_images
      UNION
      SELECT DISTINCT filename FROM deleted_images
    `)
    .all()
    .map((row) => row.filename)
}

/** 库中所有仍被引用的文件附件名（启动时清理孤儿文件用） */
export function getAllReferencedFiles() {
  return db
    .prepare('SELECT DISTINCT filename FROM record_files')
    .all()
    .map((row) => row.filename)
}

/** 单条记录引用的文件附件名（v76.8：删除单条记录时把文件移入 files/deleted/，与图片策略对齐） */
export function getFileFilenamesByRecord(recordId) {
  return db
    .prepare('SELECT DISTINCT filename FROM record_files WHERE record_id = ?')
    .all(recordId)
    .map((row) => row.filename)
}

/** 某天所有记录引用的文件附件名（v76.8：删除整天时迁移文件用，与图片策略对齐） */
export function getFileFilenamesByDate(date) {
  return db
    .prepare(`
      SELECT DISTINCT rf.filename FROM record_files rf
      JOIN records r ON rf.record_id = r.id
      WHERE r.record_date = ?
        AND COALESCE(r.deleted_at, '') = ''
    `)
    .all(date)
    .map((row) => row.filename)
}

/**
 * 删除单个知识点节点（外键级联：其子要点、point_links 里的关联连线一并删除）
 * @param {number} pointId 要点 id
 * @returns {string|null} 该要点所属记录的日期（供重新导出 Markdown），找不到返回 null
 */
export function deletePoint(pointId) {
  bumpDataVersion()
  const row = db
    .prepare('SELECT r.record_date FROM records r JOIN points p ON p.record_id = r.id WHERE p.id = ?')
    .get(pointId)
  if (!row) return null
  db.prepare('DELETE FROM points WHERE id = ?').run(pointId)
  return row.record_date
}

// ============================================================================
// AI 结果补写 / 全局搜索 / 标签管理 / 备份
// ============================================================================

/**
 * 把 AI 总结结果补写进一条已存在的记录（用于"先存原文、AI 失败后重试"的流程）。
 * 做法：更新记录的总结字段，删除旧要点后整棵重插。
 * @param {number} recordId 记录 id
 * @param {object} p { summary, points, rawResponse, aiProvider }
 * @returns {string|null} 记录归属日期
 */
const KNOWN_TAGLESS_SET = new Set(['日常复盘', 'AI提示词', '健身', '发型', '理财', '英语', '读书笔记'])

function collectPointTextList(nodes, out = []) {
  for (const n of nodes || []) {
    if (!n || typeof n !== 'object') continue
    if (n.content) out.push(String(n.content))
    if (n.children && n.children.length) collectPointTextList(n.children, out)
  }
  return out
}

function pickValidatedAiMeta(points) {
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (!n || typeof n !== 'object') continue
      const v = validateMetaAgainstLibrary(n.category, n.tag)
      if (v.category) return v
      if (n.children && n.children.length) {
        const sub = walk(n.children)
        if (sub.category) return sub
      }
    }
    return { category: '', tag: '' }
  }
  return walk(points)
}

function resolveRecordAiClassification(row, summary, points) {
  const aiMeta = pickValidatedAiMeta(points)
  if (aiMeta.category) return aiMeta
  const pointText = collectPointTextList(points).join('\n')
  return autoClassifyText([row.content || '', summary || '', pointText].filter(Boolean).join('\n'), { date: row.record_date })
}

export function updateRecordAI(recordId, { summary, points, rawResponse, aiProvider }) {
  bumpDataVersion()
  const row = db.prepare('SELECT record_date, content, manual_category, manual_tag FROM records WHERE id = ?').get(recordId)
  if (!row) return null
  const apply = db.transaction(() => {
    db.prepare('UPDATE records SET summary = ?, raw_response = ?, ai_provider = ? WHERE id = ?')
      .run(summary || '', rawResponse || '', aiProvider || '', recordId)
    db.prepare('DELETE FROM points WHERE record_id = ?').run(recordId)

    let hostCat = String(row.manual_category || '').trim()
    let hostTag = String(row.manual_tag || '').trim()
    const hadManualCategory = Boolean(hostCat)
    if (!hadManualCategory) {
      const matched = resolveRecordAiClassification(row, summary, points)
      if (matched.category) {
        hostCat = matched.category
        hostTag = matched.tag || hostTag
      }
    }

    let firstCat = ''
    let firstTag = ''
    const pickMeta = (nodes) => {
      for (const n of nodes || []) {
        if (!n || typeof n !== 'object') continue
        if (!firstCat && String(n.category || '').trim()) firstCat = String(n.category).trim()
        if (!firstTag && String(n.tag || '').trim()) firstTag = String(n.tag).trim()
        if (firstCat && firstTag) return
        if (n.children && n.children.length) pickMeta(n.children)
        if (firstCat && firstTag) return
      }
    }
    if (!hadManualCategory) pickMeta(points)

    if (!hostCat && firstCat) hostCat = firstCat
    if (!hadManualCategory && !hostTag && firstTag && (!hostCat || hostCat === firstCat)) hostTag = firstTag

    const catInTags = hostCat && !!db.prepare('SELECT 1 FROM tags WHERE category = ? OR name = ? LIMIT 1').get(hostCat, hostCat)
    const hasSubTags = hostCat && !!db.prepare('SELECT 1 FROM tags WHERE category = ? AND name != ? LIMIT 1').get(hostCat, hostCat)
    if (hostCat && (KNOWN_TAGLESS_SET.has(hostCat) || (catInTags && !hasSubTags))) hostTag = ''

    const curMeta = db.prepare('SELECT manual_category, manual_tag FROM records WHERE id = ?').get(recordId)
    if (curMeta) {
      if (!String(curMeta.manual_category || '').trim() && hostCat) {
        db.prepare('UPDATE records SET manual_category = ? WHERE id = ?').run(hostCat, recordId)
      }
      if (!String(curMeta.manual_tag || '').trim() && hostTag && !hadManualCategory) {
        db.prepare('UPDATE records SET manual_tag = ? WHERE id = ?').run(hostTag, recordId)
      }
    }

    const insertPoint = db.prepare(`
      INSERT INTO points (record_id, content, category, tag, parent_id, sort_order)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const insertTree = (nodes, parentId) => {
      ;(nodes || []).forEach((node, index) => {
        const ptCat = hostCat || String(node.category || '').trim() || ''
        const ptTag = hostCat ? hostTag : String(node.tag || '').trim()
        const info = insertPoint.run(recordId, node.content, ptCat, ptTag, parentId, index)
        if (node.children && node.children.length > 0) insertTree(node.children, Number(info.lastInsertRowid))
      })
    }
    insertTree(points, null)
    if (hostTag) ensureTagEntry(hostCat, hostTag, hadManualCategory ? 'custom' : 'ai')
    if (!hadManualCategory) ensureTagsFromPoints(points)
  })
  apply()
  return row.record_date
}

/**
 * 全局关键词搜索：覆盖 原始文字 / AI 总结 / 要点内容 / 标签。
 * @param {string} keyword 关键词
 * @returns {Array} [{date, source, snippet}] source: 原文/总结/要点
 */
export function searchAll(keyword) {
  // v76.37 纯化：唯一匹配源 = records.content 原文。剔除标签/分类/要点/AI总结/周期总结/行动建议。
  // 多关键词按空格切分，全部 token 必须 AND 命中（不限先后顺序）；大小写不敏感。
  // v76.40：统一走共用智能分词器（免空格中英边界拆分 + Intl.Segmenter 中文分词 + 虚词过滤）。
  const { kw, full, tokens: allTokens } = tokenizeKeyword(keyword)
  if (!kw) return { tokens: [], items: [] }
  const tokens = allTokens.slice(0, 8)
  if (!tokens.length) return { tokens: [], items: [] }
  // v76.41 ③ 长词串连打容错：仅「纯中文连打且拆出 >= 3 个分词」才按比例放行，其余严格 AND
  const relax = isRelaxEligible(kw, tokens)
  const need = relaxNeed(tokens.length)

  // 时间倒序：date DESC, created_at DESC（最新记录在前）。
  const rows = db
    .prepare(
      `SELECT id, record_date AS date, content AS text, created_at
         FROM records
        WHERE content <> '' AND COALESCE(period_type, 'day') = 'day'
          AND COALESCE(deleted_at, '') = ''
        ORDER BY record_date DESC, created_at DESC`
    )
    .all()

  // v76.41 评分：matchCount（命中词数）+ tier（1=顺序/连续全中，2=乱序全中，3=部分命中）
  const out = []
  for (const row of rows) {
    const text = String(row.text || '')
    const lower = text.toLowerCase()
    const firstLine = (text.split('\n')[0] || '').toLowerCase()
    const { matchCount, tier } = scoreMatch(lower, firstLine, full, tokens)
    const fullHit = matchCount === tokens.length
    // 严格 AND 优先；只有纯中文连打（>=3 词）才允许按比例容错入围
    if (!(fullHit || (relax && matchCount >= need))) continue
    out.push({
      id: row.id, // v76.39：返回记录主键，供渲染层点击结果后精准定位到该条
      date: row.date,
      created_at: row.created_at || '',
      matchCount,
      tier,
      source: '原文',
      snippet: buildSearchSnippet(text, tokens)
    })
  }
  // v76.41 综合排序：matchCount 降序（全中优先）→ tier 升序 → date 降序 → created_at 降序
  out.sort(compareHits)
  // v76.40：连同「本次实际用于匹配的分词」一起返回。渲染层直接拿它做高亮，
  // 保证「高亮到的就是搜到的」；渲染层因此无需内置一份分词器 ——
  // 一旦内置，rollup 会把共用模块拆成独立 chunk，入口产物出现跨文件 import。
  return {
    tokens,
    items: out.slice(0, 100).map(({ id, date, source, snippet }) => ({ id, date, source, snippet }))
  }
}

// v76.40/v76.41：命中评分（scoreMatch）、容错判定（isRelaxEligible/relaxNeed）与排序比较器
// （compareHits）都在共用模块 src/shared/searchTokens.js 里，本文件顶部已 import。

/**
 * v76.37：生成命中上下文片段。多个分词命中时，取「最早命中 token」的位置作为锚点，
 * 前后各留 35 字；命中 token 由渲染层统一高亮。
 */
function buildSearchSnippet(text, tokens) {
  let anchor = -1
  for (const tk of tokens) {
    const i = text.toLowerCase().indexOf(tk)
    if (i >= 0 && (anchor < 0 || i < anchor)) anchor = i
  }
  if (anchor < 0) anchor = 0
  const start = Math.max(0, anchor - 35)
  const end = Math.min(text.length, anchor + tokens[0].length + 35)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

// ============================================================================
// v60：速查小抄检索（悬浮窗输入「?关键词」时调用）
// ----------------------------------------------------------------------------
// 检索范围与优先级（越靠前越"精炼可直接复用"）：
//   ① pitfalls —— action_items 里 module='pitfall' 的「避坑反思」结论：一句话一个坑，
//                  最符合"速查小抄"的定位，命中后加权最高、排在前面；
//   ② points   —— 知识点要点（带分类 / 标签，如「awk -F"分隔符" '条件{动作}' 文件」）；
//   ③ records  —— 原文 / AI 总结，仅当前两类不足 limit 条时补位，保证"总能查出点东西"。
// 排序：匹配权重（正文 > 标签 > 分类，连续整词命中额外加分）→ 时间新近 → id 大。
// 去重：按「去掉所有空白 + 尾部标点」的规范化文本，跨周期重复生成的同一条坑只留一条。
// 说明：数据量是个人级（几十~几百条），全表扫描 + JS 打分比复杂 SQL LIKE 更可靠。
// ============================================================================

/** 与行动建议同一套文本规范化：跨记录识别"同一个点"，用于去重 */
function cheatNormKey(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[。，,．.；;：:！!？?、~～\-\u2014]+$/, '')
}

/**
 * 给候选条目打分：所有关键词都必须命中（AND 语义），否则返回 0（丢弃）。
 * 正文命中 10 分 / 标签 6 分 / 分类 4 分；命中位置在开头 +3；整串连续命中 +8。
 */
function cheatScore(tokens, full, text, tag, category, kind) {
  const t = String(text || '').toLowerCase()
  const tg = String(tag || '').toLowerCase()
  const cg = String(category || '').toLowerCase()
  let score = 0
  for (const tk of tokens) {
    let hit = 0
    if (t.includes(tk)) hit = 10
    else if (tg.includes(tk)) hit = 6
    else if (cg.includes(tk)) hit = 4
    if (!hit) return 0
    if (hit >= 10 && t.startsWith(tk)) hit += 3
    score += hit
  }
  if (full.length > 1 && t.includes(full)) score += 8
  if (kind === 'pitfall') score += 5 // 踩坑结论优先
  else if (kind === 'point') score += 2
  return score
}

/** 取候选里"最新出现的日期"（用于新近度排序，越大越新） */
function cheatDateOf(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean).sort().pop() || ''
  return String(raw || '')
}

function buildQuickSearchIndex() {
  const recRows = db
    .prepare(
      `SELECT id, record_date AS date, content, manual_category, manual_tag, created_at, pick_count, last_picked_at
         FROM records
        WHERE COALESCE(period_type, 'day') = 'day'
          AND COALESCE(deleted_at, '') = ''
        ORDER BY record_date DESC, created_at DESC, id DESC`
    )
    .all()

  const ptRows = db
    .prepare(
      `SELECT p.record_id, p.category, p.tag
         FROM points p
         JOIN records r ON r.id = p.record_id
        WHERE COALESCE(r.period_type, 'day') = 'day'
          AND COALESCE(r.deleted_at, '') = ''
        ORDER BY p.sort_order ASC, p.id ASC`
    )
    .all()
  const ptByRec = new Map()
  for (const p of ptRows) {
    let arr = ptByRec.get(p.record_id)
    if (!arr) { arr = []; ptByRec.set(p.record_id, arr) }
    arr.push(p)
  }

  const fileRows = db
    .prepare(
      `SELECT rf.record_id, rf.filename, rf.original_name
         FROM record_files rf
         JOIN records r ON r.id = rf.record_id
        WHERE COALESCE(r.period_type, 'day') = 'day'
          AND COALESCE(r.deleted_at, '') = ''
        ORDER BY rf.sort_order ASC, rf.id ASC`
    )
    .all()
  const filesByRec = new Map()
  for (const f of fileRows) {
    let arr = filesByRec.get(f.record_id)
    if (!arr) { arr = []; filesByRec.set(f.record_id, arr) }
    arr.push({ filename: String(f.filename || ''), originalName: String(f.original_name || f.filename || '') })
  }

  const imgRows = db
    .prepare(
      `SELECT ri.record_id, ri.filename
         FROM record_images ri
         JOIN records r ON r.id = ri.record_id
        WHERE COALESCE(r.period_type, 'day') = 'day'
          AND COALESCE(r.deleted_at, '') = ''
        ORDER BY ri.sort_order ASC, ri.id ASC`
    )
    .all()
  const imgsByRec = new Map()
  for (const im of imgRows) {
    let arr = imgsByRec.get(im.record_id)
    if (!arr) { arr = []; imgsByRec.set(im.record_id, arr) }
    arr.push(String(im.filename || ''))
  }

  const entries = []
  const byId = new Map()
  const catBuckets = new Map()
  const tagCounts = new Map()

  for (const r of recRows) {
    const rawContent = String(r.content || '')
    const content = rawContent.trim()
    const files = filesByRec.get(r.id) || []
    const images = imgsByRec.get(r.id) || []
    if (!content && files.length === 0 && images.length === 0) continue

    const catByLower = new Map()
    const tagSet = new Set()
    const addCat = (raw) => {
      const s = String(raw || '').trim()
      if (!s) return
      const low = s.toLowerCase()
      if (!catByLower.has(low)) catByLower.set(low, s)
    }
    const mCat = String(r.manual_category || '').trim()
    const mTag = String(r.manual_tag || '').trim()
    addCat(mCat)
    if (mTag) tagSet.add(mTag)

    let firstPtCat = ''
    let firstPtTag = ''
    const pts = ptByRec.get(r.id) || []
    for (const p of pts) {
      const pc = String(p.category || '').trim()
      const pt = String(p.tag || '').trim()
      if (pc) {
        addCat(pc)
        if (!firstPtCat) firstPtCat = pc
      }
      if (pt) {
        tagSet.add(pt)
        if (!firstPtTag) firstPtTag = pt
      }
    }

    const category = mCat || firstPtCat || ''
    const tag = mTag || firstPtTag || ''
    const categories = [...catByLower.values()]
    const tags = [...tagSet]
    const categoriesLower = [...catByLower.keys()]
    const tagsLower = tags.map((x) => x.toLowerCase())
    for (const [cLow, cRaw] of catByLower.entries()) {
      let bucket = catBuckets.get(cLow)
      if (!bucket) {
        bucket = { total: 0, variants: new Map() }
        catBuckets.set(cLow, bucket)
      }
      bucket.total++
      bucket.variants.set(cRaw, (bucket.variants.get(cRaw) || 0) + 1)
    }
    for (const tg of tags) tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1)

    const contentLower = content.toLowerCase()
    const firstLine = (content.split('\n')[0] || '').toLowerCase()
    const filesLower = files.map((f) => `${f.originalName} ${f.filename}`).join(' ').toLowerCase()

    const entry = {
      id: r.id,
      date: String(r.date || ''),
      created_at: String(r.created_at || ''),
      content,
      rawContent,
      contentLower,
      firstLine,
      category,
      tag,
      categories,
      tags,
      categoriesLower,
      tagsLower,
      files,
      filesLower,
      images,
      imageCount: images.length,
      pickCount: Number(r.pick_count) || 0,
      lastPickedAt: String(r.last_picked_at || '')
    }
    entries.push(entry)
    byId.set(r.id, entry)
  }

  const catGroups = [...catBuckets.values()]
    .map((bucket) => {
      const sortedVariants = [...bucket.variants.entries()].sort(
        (a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'zh-CN')
      )
      const name = sortedVariants[0][0]
      return { key: `cat:${name}`, kind: 'cat', name, count: bucket.total }
    })
    .filter((g) => g.name && g.count > 0)
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'))
  const tagGroups = [...tagCounts.entries()]
    .map(([name, count]) => ({ key: `tag:${name}`, kind: 'tag', name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'))

  return {
    version: dataVersion,
    entries,
    byId,
    catGroups,
    tagGroups,
    activeGroups: catGroups
  }
}

function getQuickSearchIndex() {
  if (!quickSearchCache || quickSearchCache.version !== dataVersion) {
    quickSearchCache = buildQuickSearchIndex()
  }
  return quickSearchCache
}

function formatQuickEntryItem(entry, extra = {}) {
  const hasContent = entry.content.length > 0
  const isPureFile = !hasContent && entry.files.length > 0
  const isPureImage = !hasContent && entry.files.length === 0 && entry.images.length > 0
  const fileNamesText = entry.files.map((f) => f.originalName || f.filename).filter(Boolean).join(' · ')
  const displayText = hasContent
    ? (entry.content.length > 160 ? entry.content.slice(0, 160) + '…' : entry.content)
    : (isPureFile ? fileNamesText : '')
  return {
    id: entry.id,
    kind: 'record',
    text: displayText,
    full: hasContent ? entry.rawContent : '',
    category: entry.category,
    tag: entry.tag,
    date: entry.date,
    imageCount: entry.imageCount,
    hasImage: entry.imageCount > 0,
    images: entry.images,
    files: entry.files,
    hasFile: entry.files.length > 0,
    isPureFile,
    isPureImage,
    ...extra
  }
}

function matchEntryToken(entry, tk) {
  let hitTag = false
  let hitCat = false
  let hitFile = false
  let hitContent = false
  for (let i = 0; i < entry.tagsLower.length; i++) {
    if (entry.tagsLower[i].includes(tk)) { hitTag = true; break }
  }
  if (!hitTag && isPinyinQuery(tk)) {
    for (let i = 0; i < entry.tags.length; i++) {
      if (pinyinMatch(entry.tags[i], tk)) { hitTag = true; break }
    }
  }
  for (let i = 0; i < entry.categoriesLower.length; i++) {
    if (entry.categoriesLower[i].includes(tk)) { hitCat = true; break }
  }
  if (!hitCat && isPinyinQuery(tk)) {
    for (let i = 0; i < entry.categories.length; i++) {
      if (pinyinMatch(entry.categories[i], tk)) { hitCat = true; break }
    }
  }
  if (entry.filesLower && entry.filesLower.includes(tk)) hitFile = true
  if (entry.contentLower && entry.contentLower.includes(tk)) hitContent = true
  return { hit: hitTag || hitCat || hitFile || hitContent, hitTag, hitCat, hitFile, hitContent }
}

/**
 * 速查小抄检索（v1.0：基于 data_version 内存索引缓存，支持分类 / 标签 / 正文 / 文件名 + 多词组合 AND + 拼音首字母）。
 * @param {string} keyword 关键词（已由渲染层剥掉前导的 ? / ？ / 、 / /）
 * @param {number} limit   返回条数上限（默认 30）
 */
export function quickSearchCheatSheet(keyword, limit = 30) {
  const { kw, full, tokens: allTokens } = tokenizeKeyword(keyword)
  if (!kw) return { keyword: kw, tokens: [], items: [] }
  const max = Math.max(1, Math.min(50, Number(limit) || 30))
  const tokens = allTokens.slice(0, 6)
  if (!tokens.length) return { keyword: kw, tokens: [], items: [] }
  const relax = isRelaxEligible(kw, tokens)
  const need = relaxNeed(tokens.length)
  const index = getQuickSearchIndex()

  let items = []
  for (const entry of index.entries) {
    let hitCount = 0
    let anyTag = false
    let anyCat = false
    let anyFile = false
    let anyContent = false
    for (const tk of tokens) {
      const m = matchEntryToken(entry, tk)
      if (m.hit) {
        hitCount++
        if (m.hitTag) anyTag = true
        if (m.hitCat) anyCat = true
        if (m.hitFile) anyFile = true
        if (m.hitContent) anyContent = true
      }
    }

    let matchCount = hitCount
    let tier = 2
    if (hitCount === tokens.length) {
      const exactTag = entry.tagsLower.includes(full)
      const exactCat = entry.categoriesLower.includes(full)
      if (exactTag || exactCat) {
        tier = 0
      } else if (anyContent) {
        const cm = scoreMatch(entry.contentLower, entry.firstLine, full, tokens)
        tier = cm.tier
      } else {
        tier = 1
      }
    }

    let pinyinHit = false
    if (matchCount < tokens.length && isPinyinQuery(full)) {
      const pyMeta =
        entry.tags.some((t) => pinyinMatch(t, full)) ||
        entry.categories.some((c) => pinyinMatch(c, full))
      const pyText = entry.content ? pinyinMatch(entry.content, full) : false
      const pyFile = entry.files.some((f) => pinyinMatch(f.originalName, full))
      if (pyMeta || pyText || pyFile) {
        pinyinHit = true
        matchCount = pyMeta ? tokens.length : 0
        tier = pyMeta ? 1 : 3
        if (pyMeta) anyCat = true
        if (pyFile) anyFile = true
      }
    }

    const fullHit = matchCount === tokens.length
    if (!(fullHit || (relax && matchCount >= need) || pinyinHit)) continue

    const exactTag = entry.tagsLower.includes(full)
    const exactCat = entry.categoriesLower.includes(full)
    const matchSource = exactTag
      ? 'tag'
      : exactCat
        ? 'cat'
        : anyTag && !anyContent
          ? 'tag'
          : anyCat && !anyContent
            ? 'cat'
            : anyFile && !anyContent
              ? 'file'
              : 'content'

    items.push({
      entry,
      date: entry.date,
      created_at: entry.created_at,
      matchCount,
      tier,
      matchSource
    })
  }

  items.sort(compareHits)

  const fmap = new Map(
    db.prepare('SELECT record_id, pick_count AS c FROM search_frecency WHERE query = ?').all(kw.toLowerCase())
      .map((r) => [r.record_id, r.c])
  )
  if (fmap.size) {
    const withF = []
    const without = []
    for (const it of items) (fmap.has(it.entry.id) ? withF : without).push(it)
    withF.sort((a, b) => (fmap.get(b.entry.id) || 0) - (fmap.get(a.entry.id) || 0))
    items = withF.concat(without)
  }

  const picked = items.slice(0, max)
  return {
    keyword: kw,
    tokens,
    items: picked.map((it) => formatQuickEntryItem(it.entry, { matchSource: it.matchSource }))
  }
}

/**
 * v1.0：列出当前至少有 1 条活跃记录的一级分类（按大小写归一化去重，供设置页「双键直达分类」下拉框渲染）。
 */
export function quickListActiveGroups() {
  const index = getQuickSearchIndex()
  const groups = index.catGroups.map((g) => ({ ...g }))
  try {
    const raw = getSetting('dict_overlay_v1')
    const parsed = raw ? JSON.parse(raw) : null
    const catOrder = Array.isArray(parsed && parsed.catOrder) ? parsed.catOrder : []
    if (catOrder.length > 0) {
      const rank = new Map()
      catOrder.forEach((name, idx) => {
        const low = String(name || '').trim().toLowerCase()
        if (low && !rank.has(low)) rank.set(low, idx)
      })
      groups.sort((a, b) => {
        const ra = rank.has(String(a.name || '').trim().toLowerCase()) ? rank.get(String(a.name || '').trim().toLowerCase()) : Number.MAX_SAFE_INTEGER
        const rb = rank.has(String(b.name || '').trim().toLowerCase()) ? rank.get(String(b.name || '').trim().toLowerCase()) : Number.MAX_SAFE_INTEGER
        if (ra !== rb) return ra - rb
        return (b.count - a.count) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN')
      })
    }
  } catch { /* ignore malformed dict_overlay_v1 */ }
  return { groups }
}

/**
 * v1.0：快捷打卡双键直达指定一级分类（`、.` / `、。` / `/.` / `?.`）——
 * 严格按时间从新到旧排序（record_date DESC, created_at DESC, id DESC），支持类内二次过滤。
 * 未配置、旧版 `tag:` 配置或原分类已无活跃记录时，自动静默回落至记录数最多的活跃一级分类（零硬编码个人分类名）。
 */
export function quickSearchDirectCategory(filterKw = '', limit = 50) {
  const max = Math.max(1, Math.min(100, Number(limit) || 50))
  const index = getQuickSearchIndex()
  const rawSetting = String(getSetting('quick_direct_category') || '').trim()

  let requestedCat = ''
  let isFallback = false

  if (rawSetting.startsWith('cat:')) {
    requestedCat = rawSetting.slice(4).trim()
  } else if (rawSetting && !rawSetting.startsWith('tag:')) {
    requestedCat = rawSetting
  }

  const requestedLower = requestedCat.toLowerCase()
  const matchedGroup = requestedLower
    ? index.catGroups.find((g) => g.name.toLowerCase() === requestedLower && g.count > 0)
    : null

  let targetName = ''
  if (matchedGroup) {
    targetName = matchedGroup.name
  } else {
    const best = index.catGroups[0] || null
    if (best) {
      targetName = best.name
      isFallback = true
    } else {
      return {
        target: null,
        filterKw: String(filterKw || '').trim(),
        tokens: [],
        total: 0,
        items: []
      }
    }
  }

  const targetKind = 'cat'
  const targetLower = targetName.toLowerCase()
  const inGroup = index.entries.filter((e) => e.categoriesLower.includes(targetLower))

  const cleanKw = String(filterKw || '').trim()
  let tokens = []
  let matched = inGroup
  if (cleanKw) {
    const parsed = tokenizeKeyword(cleanKw)
    tokens = parsed.tokens.slice(0, 6)
    const full = parsed.full
    const relax = isRelaxEligible(cleanKw, tokens)
    const need = relaxNeed(tokens.length)
    matched = inGroup.filter((entry) => {
      let hitCount = 0
      for (const tk of tokens) {
        if (matchEntryToken(entry, tk).hit) hitCount++
      }
      if (hitCount === tokens.length) return true
      if (relax && hitCount >= need) return true
      if (isPinyinQuery(full)) {
        if (entry.content && pinyinMatch(entry.content, full)) return true
        if (entry.tags.some((t) => pinyinMatch(t, full))) return true
        if (entry.files.some((f) => pinyinMatch(f.originalName, full))) return true
      }
      return false
    })
  }

  // index.entries 已严格按 record_date DESC, created_at DESC, id DESC 排好序，直接保留时间序
  const picked = matched.slice(0, max)
  return {
    target: {
      key: `${targetKind}:${targetName}`,
      kind: targetKind,
      name: targetName,
      isFallback
    },
    filterKw: cleanKw,
    tokens,
    total: matched.length,
    items: picked.map((entry) => formatQuickEntryItem(entry, { matchSource: targetKind }))
  }
}

/**
 * v76.47 记录一次「打卡列表选中」：pick_count 自增 + 刷新时间戳。
 * @param {string} query    触发时的关键词（'' = 呼出后未输入的全局模式；已 trim + 小写归一）
 * @param {number} recordId 被选中的记录主键
 * @returns {{ query: string, recordId: number, pickCount: number }}
 */
export function recordFrecencyPick(query, recordId) {
  const q = String(query || '').trim().toLowerCase()
  const id = Number(recordId)
  if (!id || !db.prepare('SELECT id FROM records WHERE id = ?').get(id)) {
    return { query: q, recordId: id, pickCount: 0 }
  }
  let pickCount = 0
  const apply = db.transaction(() => {
    db.prepare(
      `INSERT INTO search_frecency (query, record_id, pick_count, last_picked_at)
       VALUES (?, ?, 1, datetime('now','localtime'))
       ON CONFLICT(query, record_id)
       DO UPDATE SET pick_count = pick_count + 1, last_picked_at = datetime('now','localtime')`
    ).run(q, id)
    // v76.50：**同一事务**内把总频次写进记录本体 —— 榜单/排序只认这一份，
    // 从结构上杜绝「明明选了却没记上」的漏加（search_frecency 继续保留给关键词加权用）。
    db.prepare(
      `UPDATE records SET pick_count = pick_count + 1, last_picked_at = datetime('now','localtime')
        WHERE id = ?`
    ).run(id)
    pickCount = db.prepare('SELECT pick_count AS c FROM records WHERE id = ?').get(id).c
  })
  apply()
  bumpDataVersion()
  return { query: q, recordId: id, pickCount }
}

/**
 * v76.48 模式①（呼出打卡列表、搜索框尚为空）：**严格只给历史被选频次最高的前 N 条**。
 * ⛔ 铁律：绝不拿"没被选过的普通记录"凑数 —— 历史上只有 1~2 条被选过就只显示 1~2 条；
 *   一条都没有就返回空列表（前端显示空态提示）。旧版(v76.47)会补齐到 limit，违背该铁律。
 * 频次口径：只统计「呼出未输入」模式（query=''）的选中；带关键词的计数归各自关键词。
 * @param {number} limit 上限（默认 3 —— 产品口径就是"前 3 名"）
 * @returns {{ items: Array<{id,kind,text,category,tag,date,top:boolean,count:number}> }}
 */
export function quickFrecencyBoard(limit = 3) {
  const max = Math.max(1, Math.min(20, Number(limit) || 3))
  const index = getQuickSearchIndex()
  const top = index.entries
    .filter((e) => e.pickCount > 0)
    .sort((a, b) => (b.pickCount - a.pickCount) || b.lastPickedAt.localeCompare(a.lastPickedAt))
    .slice(0, max)
  return {
    items: top.map((entry) => formatQuickEntryItem(entry, { top: true, count: entry.pickCount }))
  }
}

/** 标签库：预设 + 自定义 + AI 自动入库的标签，附带每个标签的关联要点数（标签管理用） */
export function listTags() {
  return db
    .prepare(`
      SELECT t.name AS tag, t.category, t.source,
             (SELECT COUNT(*) FROM points p WHERE p.tag = t.name) AS count
      FROM tags t
      ORDER BY
        CASE t.source WHEN 'preset' THEN 0 WHEN 'custom' THEN 1 ELSE 2 END,
        t.name
    `)
    .all()
}

/** 全部标签名（AI 选标时注入 Prompt 用） */
export function listTagNames() {
  return db.prepare('SELECT name FROM tags ORDER BY name').all().map((r) => r.name)
}

/**
 * 全部分类名（领域大类）：
 * 汇总 tags.category / records.manual_category / points.category 三处来源去重，
 * 供「AI 自动分类闭环」注入 Prompt，以及「修改记录分类」弹窗的下拉候选。
 */
export function listCategoryNames() {
  const rows = db
    .prepare(`
      SELECT category AS c FROM tags WHERE category != '' AND category IS NOT NULL
      UNION
      SELECT manual_category AS c FROM records WHERE manual_category != '' AND manual_category IS NOT NULL
        AND COALESCE(deleted_at, '') = ''
      UNION
      SELECT p.category AS c FROM points p
      JOIN records r ON r.id = p.record_id
      WHERE p.category != '' AND p.category IS NOT NULL AND COALESCE(r.deleted_at, '') = ''
    `)
    .all()
  const set = new Set()
  for (const r of rows) {
    const c = String(r.c).trim()
    if (c) set.add(c)
  }
  return [...set]
}

/**
 * v76.94：分类改名 **真级联**（单事务，四张表一起改）。
 *
 * 背景：v76.72 的「分类标签管理」只改前端 localStorage 字典（`srt_dict_overlay_v1`），
 *   一行 SQL 都不发 —— 于是改名后历史记录/知识点/标签表仍是旧名，界面靠"隐藏旧名"
 *   假装改成功了，换机/清缓存即失真。这里补上真正的数据层改名。
 *
 * @param {string} oldName 旧分类名
 * @param {string} newName 新分类名（与已有分类撞名 → 平滑合并，等价于把旧名并入新名）
 * @returns {{ok:boolean,noop:boolean,records:number,points:number,tags:number,usage:number,error:string}}
 */
export function renameCategoryCascade(oldName, newName) {
  const o = String(oldName || '').trim()
  const n = String(newName || '').trim()
  const out = { ok: false, noop: false, records: 0, points: 0, tags: 0, usage: 0, dates: [], error: '' }
  if (!o || !n) { out.error = '分类名不能为空'; return out }
  if (o === n) { out.ok = true; out.noop = true; return out }
  if (!db) { out.error = 'db-not-open'; return out }
  try {
    const apply = db.transaction(() => {
      const dateSet = new Set()
      for (const row of db.prepare('SELECT DISTINCT record_date FROM records WHERE TRIM(manual_category) = ?').all(o)) {
        if (row.record_date) dateSet.add(row.record_date)
      }
      for (const row of db.prepare('SELECT DISTINCT r.record_date FROM points p JOIN records r ON r.id = p.record_id WHERE TRIM(p.category) = ?').all(o)) {
        if (row.record_date) dateSet.add(row.record_date)
      }
      out.dates = [...dateSet]
      const r1 = db.prepare('UPDATE records SET manual_category = ? WHERE TRIM(manual_category) = ?').run(n, o)
      const r2 = db.prepare('UPDATE points SET category = ? WHERE TRIM(category) = ?').run(n, o)
      const r3 = db.prepare('UPDATE tags SET category = ? WHERE TRIM(category) = ?').run(n, o)
      let taglessChanges = 0
      const selfTagRow = db.prepare('SELECT name FROM tags WHERE TRIM(name) = ? AND TRIM(category) = ?').get(o, n)
      if (selfTagRow) {
        const targetExists = db.prepare('SELECT 1 FROM tags WHERE TRIM(name) = ?').get(n)
        if (targetExists) {
          taglessChanges = db.prepare('DELETE FROM tags WHERE name = ?').run(selfTagRow.name).changes
        } else {
          taglessChanges = db.prepare('UPDATE tags SET name = ?, category = ? WHERE name = ?').run(n, n, selfTagRow.name).changes
        }
      }
      // meta_usage 是 (kind,name) 复合主键：直接改名会撞键 → 先把频次并到新名，再删旧行
      const oldRow = db.prepare("SELECT use_count AS c FROM meta_usage WHERE kind = 'category' AND name = ?").get(o)
      let used = 0
      if (oldRow) {
        used = Number(oldRow.c) || 0
        db.prepare(
          `INSERT INTO meta_usage (kind, name, use_count, last_used_at)
           VALUES ('category', ?, ?, datetime('now','localtime'))
           ON CONFLICT(kind, name) DO UPDATE SET use_count = use_count + excluded.use_count,
             last_used_at = excluded.last_used_at`
        ).run(n, used)
        db.prepare("DELETE FROM meta_usage WHERE kind = 'category' AND name = ?").run(o)
      }
      // v1.0 P0-2：同步更新设置页「双键直达分类」指向（防止改名后配置指向旧名失效）
      const qdcRow = db.prepare("SELECT value FROM settings WHERE key = 'quick_direct_category'").get()
      const qdcVal = String((qdcRow && qdcRow.value) || '').trim()
      if (qdcVal) {
        const stripped = qdcVal.startsWith('cat:') ? qdcVal.slice(4).trim() : qdcVal
        if (stripped.toLowerCase() === o.toLowerCase()) {
          db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('quick_direct_category', ?)").run(`cat:${n}`)
        }
      }
      out.records = r1.changes
      out.points = r2.changes
      out.tags = taglessChanges + r3.changes
      out.usage = used
    })
    apply()
    out.ok = true
    bumpDataVersion()
  } catch (err) {
    out.error = (err && err.message) || String(err)
  }
  return out
}

/**
 * v76.94：标签改名 **真级联**（单事务）。
 * `category` 为空表示不限分类（全局改）；非空时只改该分类下的记录/知识点/字典行。
 * 目标名已在 `tags` 表里存在 → 视为合并：删掉旧行，保留已存在的那条，只把引用改过去。
 *
 * @param {string} category 所属分类（'' = 不限）
 * @param {string} oldTag 旧标签名
 * @param {string} newTag 新标签名
 * @returns {{ok:boolean,noop:boolean,records:number,points:number,tags:number,usage:number,error:string}}
 */
export function renameTagCascade(category, oldTag, newTag) {
  const c = String(category || '').trim()
  const o = String(oldTag || '').trim()
  const n = String(newTag || '').trim()
  const out = { ok: false, noop: false, records: 0, points: 0, tags: 0, usage: 0, dates: [], error: '' }
  if (!o || !n) { out.error = '标签名不能为空'; return out }
  if (o === n) { out.ok = true; out.noop = true; return out }
  if (!db) { out.error = 'db-not-open'; return out }
  try {
    const apply = db.transaction(() => {
      const dateSet = new Set()
      const qRec = c
        ? db.prepare('SELECT DISTINCT record_date FROM records WHERE TRIM(manual_tag) = ? AND TRIM(manual_category) = ?').all(o, c)
        : db.prepare('SELECT DISTINCT record_date FROM records WHERE TRIM(manual_tag) = ?').all(o)
      for (const row of qRec) if (row.record_date) dateSet.add(row.record_date)
      const qPt = c
        ? db.prepare('SELECT DISTINCT r.record_date FROM points p JOIN records r ON r.id = p.record_id WHERE TRIM(p.tag) = ? AND TRIM(p.category) = ?').all(o, c)
        : db.prepare('SELECT DISTINCT r.record_date FROM points p JOIN records r ON r.id = p.record_id WHERE TRIM(p.tag) = ?').all(o)
      for (const row of qPt) if (row.record_date) dateSet.add(row.record_date)
      out.dates = [...dateSet]
      const r1 = c
        ? db.prepare('UPDATE records SET manual_tag = ? WHERE TRIM(manual_tag) = ? AND TRIM(manual_category) = ?').run(n, o, c)
        : db.prepare('UPDATE records SET manual_tag = ? WHERE TRIM(manual_tag) = ?').run(n, o)
      const r2 = c
        ? db.prepare('UPDATE points SET tag = ? WHERE TRIM(tag) = ? AND TRIM(category) = ?').run(n, o, c)
        : db.prepare('UPDATE points SET tag = ? WHERE TRIM(tag) = ?').run(n, o)
      let changed = 0
      const exists = db.prepare('SELECT 1 AS x FROM tags WHERE name = ?').get(n)
      if (exists) {
        // 撞名合并：旧行直接删掉，引用全部指向已存在的新名
        changed = db.prepare('DELETE FROM tags WHERE name = ?').run(o).changes
      } else {
        changed = db.prepare('UPDATE tags SET name = ? WHERE name = ?').run(n, o).changes
      }
      const oldRow = db.prepare("SELECT use_count AS c FROM meta_usage WHERE kind = 'tag' AND name = ?").get(o)
      let used = 0
      if (oldRow) {
        used = Number(oldRow.c) || 0
        db.prepare(
          `INSERT INTO meta_usage (kind, name, use_count, last_used_at)
           VALUES ('tag', ?, ?, datetime('now','localtime'))
           ON CONFLICT(kind, name) DO UPDATE SET use_count = use_count + excluded.use_count,
             last_used_at = excluded.last_used_at`
        ).run(n, used)
        db.prepare("DELETE FROM meta_usage WHERE kind = 'tag' AND name = ?").run(o)
      }
      out.records = r1.changes
      out.points = r2.changes
      out.tags = changed
      out.usage = used
    })
    apply()
    out.ok = true
    bumpDataVersion()
  } catch (err) {
    out.error = (err && err.message) || String(err)
  }
  return out
}

/**
 * v76.51 记录一次「分类 / 标签被选中应用」：use_count + 1。
 * 与打卡频次（records.pick_count）同一套思路，但对象是元信息名而非记录。
 * @param {'category'|'tag'} kind
 * @param {string} name
 * @returns {{kind: string, name: string, useCount: number}}
 */
export function bumpMetaUsage(kind, name) {
  const k = kind === 'tag' ? 'tag' : 'category'
  const n = String(name || '').trim()
  if (!n) return { kind: k, name: '', useCount: 0 }
  const apply = db.transaction(() => {
    db.prepare(
      `INSERT INTO meta_usage (kind, name, use_count, last_used_at)
       VALUES (?, ?, 1, datetime('now','localtime'))
       ON CONFLICT(kind, name)
       DO UPDATE SET use_count = use_count + 1, last_used_at = datetime('now','localtime')`
    ).run(k, n)
  })
  apply()
  bumpDataVersion()
  return { kind: k, name: n, useCount: db.prepare('SELECT use_count AS c FROM meta_usage WHERE kind = ? AND name = ?').get(k, n).c }
}

/**
 * v76.51 取某一类（分类 / 标签）的全部频次，供下拉候选自适应排序。
 * @param {'category'|'tag'} kind
 * @returns {Array<{name: string, useCount: number, lastUsedAt: string}>}
 */
export function listMetaUsage(kind) {
  const k = kind === 'tag' ? 'tag' : 'category'
  const baseRows = db
    .prepare('SELECT name, use_count AS useCount, last_used_at AS lastUsedAt FROM meta_usage WHERE kind = ?')
    .all(k)
  // v1.0：按 lower(trim(name)) 大小写不敏感分桶归并，避免 java基础 / Java基础 分裂计数
  const buckets = new Map() // low -> { variants: Map<raw, { rec, use }>, useCount, recordCount, lastUsedAt, byCategory: Map<catLow, { catName, recordCount, lastUsedAt }> }
  const ensureBucket = (rawName) => {
    const clean = String(rawName || '').trim()
    const low = clean.toLowerCase()
    if (!buckets.has(low)) {
      buckets.set(low, { variants: new Map(), useCount: 0, recordCount: 0, lastUsedAt: '', byCategory: new Map() })
    }
    const b = buckets.get(low)
    if (!b.variants.has(clean)) b.variants.set(clean, { rec: 0, use: 0 })
    return { b, clean }
  }
  const newerTs = (a, b) => {
    const sa = String(a || '').trim()
    const sb = String(b || '').trim()
    if (!sa) return sb
    if (!sb) return sa
    return sa >= sb ? sa : sb
  }
  for (const r of baseRows) {
    const name = String(r.name || '').trim()
    if (!name) continue
    const { b, clean } = ensureBucket(name)
    const u = Number(r.useCount) || 0
    b.useCount += u
    b.variants.get(clean).use += u
    b.lastUsedAt = newerTs(b.lastUsedAt, r.lastUsedAt)
  }

  if (k === 'category') {
    const recRows = db.prepare(`
      SELECT cat AS name, COUNT(DISTINCT rec_id) AS recordCount, MAX(ts) AS lastRecAt
      FROM (
        SELECT id AS rec_id, TRIM(manual_category) AS cat, COALESCE(NULLIF(created_at, ''), record_date) AS ts
        FROM records
        WHERE COALESCE(deleted_at, '') = '' AND TRIM(COALESCE(manual_category, '')) != ''
        UNION
        SELECT p.record_id AS rec_id, TRIM(p.category) AS cat, COALESCE(NULLIF(r.created_at, ''), r.record_date) AS ts
        FROM points p
        JOIN records r ON r.id = p.record_id
        WHERE COALESCE(r.deleted_at, '') = '' AND TRIM(COALESCE(p.category, '')) != ''
      )
      GROUP BY cat
    `).all()
    for (const r of recRows) {
      const name = String(r.name || '').trim()
      if (!name) continue
      const { b, clean } = ensureBucket(name)
      const rc = Number(r.recordCount) || 0
      b.recordCount += rc
      b.variants.get(clean).rec += rc
      b.lastUsedAt = newerTs(b.lastUsedAt, r.lastRecAt)
    }
  } else {
    const tagTotalRows = db.prepare(`
      SELECT tag AS name, COUNT(DISTINCT rec_id) AS recordCount, MAX(ts) AS lastRecAt
      FROM (
        SELECT id AS rec_id, TRIM(manual_tag) AS tag, COALESCE(NULLIF(created_at, ''), record_date) AS ts
        FROM records
        WHERE COALESCE(deleted_at, '') = '' AND TRIM(COALESCE(manual_tag, '')) != ''
        UNION
        SELECT p.record_id AS rec_id, TRIM(p.tag) AS tag, COALESCE(NULLIF(r.created_at, ''), r.record_date) AS ts
        FROM points p
        JOIN records r ON r.id = p.record_id
        WHERE COALESCE(r.deleted_at, '') = '' AND TRIM(COALESCE(p.tag, '')) != ''
      )
      GROUP BY tag
    `).all()
    for (const r of tagTotalRows) {
      const name = String(r.name || '').trim()
      if (!name) continue
      const { b, clean } = ensureBucket(name)
      const rc = Number(r.recordCount) || 0
      b.recordCount += rc
      b.variants.get(clean).rec += rc
      b.lastUsedAt = newerTs(b.lastUsedAt, r.lastRecAt)
    }
    const tagByCatRows = db.prepare(`
      SELECT cat, tag AS name, COUNT(DISTINCT rec_id) AS recordCount, MAX(ts) AS lastRecAt
      FROM (
        SELECT id AS rec_id, TRIM(COALESCE(manual_category, '')) AS cat, TRIM(manual_tag) AS tag, COALESCE(NULLIF(created_at, ''), record_date) AS ts
        FROM records
        WHERE COALESCE(deleted_at, '') = '' AND TRIM(COALESCE(manual_tag, '')) != ''
        UNION
        SELECT p.record_id AS rec_id, TRIM(COALESCE(p.category, r.manual_category, '')) AS cat, TRIM(p.tag) AS tag, COALESCE(NULLIF(r.created_at, ''), r.record_date) AS ts
        FROM points p
        JOIN records r ON r.id = p.record_id
        WHERE COALESCE(r.deleted_at, '') = '' AND TRIM(COALESCE(p.tag, '')) != ''
      )
      WHERE cat != ''
      GROUP BY cat, tag
    `).all()
    for (const r of tagByCatRows) {
      const name = String(r.name || '').trim()
      const cat = String(r.cat || '').trim()
      if (!name || !cat) continue
      const { b } = ensureBucket(name)
      const catLow = cat.toLowerCase()
      const prev = b.byCategory.get(catLow) || { catName: cat, recordCount: 0, lastUsedAt: '' }
      prev.recordCount += Number(r.recordCount) || 0
      prev.lastUsedAt = newerTs(prev.lastUsedAt, r.lastRecAt)
      if (!/[A-Z]/.test(prev.catName) && /[A-Z]/.test(cat)) prev.catName = cat
      b.byCategory.set(catLow, prev)
    }
  }

  const pickCanonical = (variants) => {
    let best = ''
    let bestRec = -1
    let bestUse = -1
    let bestUpper = false
    for (const [name, st] of variants.entries()) {
      const hasUpper = /[A-Z]/.test(name)
      if (
        st.rec > bestRec ||
        (st.rec === bestRec && st.use > bestUse) ||
        (st.rec === bestRec && st.use === bestUse && hasUpper && !bestUpper) ||
        (st.rec === bestRec && st.use === bestUse && hasUpper === bestUpper && (!best || name.localeCompare(best, 'zh-Hans-CN') < 0))
      ) {
        best = name
        bestRec = st.rec
        bestUse = st.use
        bestUpper = hasUpper
      }
    }
    return best
  }

  const merged = []
  for (const b of buckets.values()) {
    const name = pickCanonical(b.variants)
    if (!name) continue
    const byCategory = {}
    for (const sub of b.byCategory.values()) {
      byCategory[sub.catName] = { recordCount: sub.recordCount, lastUsedAt: sub.lastUsedAt }
    }
    merged.push({ name, useCount: b.useCount, recordCount: b.recordCount, lastUsedAt: b.lastUsedAt, byCategory })
  }

  return merged.sort((a, b) =>
    (b.recordCount - a.recordCount) ||
    (b.useCount - a.useCount) ||
    String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')) ||
    a.name.localeCompare(b.name, 'zh-Hans-CN')
  )
}

/**
 * v76.51 最近一条「真正产生过 AI 总结」的记录日期（summary 或 ai_provider 非空）。
 * 今日想法框的提示词有 3 天有效期：距这条记录超过 3 天就强制回退默认文案。
 * @returns {{date: string|null}}
 */
export function getLastAISummaryDate() {
  const row = db
    .prepare(
      `SELECT MAX(record_date) AS d FROM records
        WHERE COALESCE(deleted_at, '') = ''
          AND (COALESCE(summary, '') <> '' OR COALESCE(ai_provider, '') <> '')`
    )
    .get()
  return { date: row && row.d ? String(row.d) : null }
}

/**
 * 新增自定义标签（或把已有标签改归到大类下）。
 * @param {string} name 标签名
 * @param {string} category 大类（可空）
 * @returns {{added: boolean, tag: string}}
 */
export function addTag(name, category = '') {
  const tag = String(name || '').trim()
  if (!tag) throw new Error('标签名不能为空')
  const cleanCat = String(category || '').trim()
  // v1.0：大小写不敏感查重，命中已有变体直接复用原规范名，杜绝 tags 表分裂
  const existing = db.prepare('SELECT name FROM tags WHERE lower(TRIM(name)) = lower(?) LIMIT 1').get(tag)
  if (existing && existing.name) {
    if (cleanCat) {
      db.prepare("UPDATE tags SET category = ? WHERE name = ? AND TRIM(COALESCE(category, '')) = ''").run(cleanCat, existing.name)
    }
    return { added: false, tag: existing.name }
  }
  const info = db
    .prepare('INSERT OR IGNORE INTO tags (name, category, source) VALUES (?, ?, ?)')
    .run(tag, cleanCat, 'custom')
  if (info.changes === 0 && cleanCat) {
    // 已存在：更新大类归属（不改变来源，避免把预设标签误标为自定义）
    db.prepare('UPDATE tags SET category = ? WHERE name = ? AND category = ?').run(cleanCat, tag, '')
  }
  bumpDataVersion()
  return { added: info.changes > 0, tag }
}

/** 确保单组 (category, tag) 已写入 tags 表并在 category 为空时补全大类（大小写不敏感防分裂） */
function ensureTagEntry(category, tag, source = 'ai') {
  const t = String(tag || '').trim()
  const c = String(category || '').trim()
  if (!t) return
  const existing = db.prepare('SELECT name FROM tags WHERE lower(TRIM(name)) = lower(?) LIMIT 1').get(t)
  const target = (existing && existing.name) ? existing.name : t
  if (!existing) {
    db.prepare('INSERT OR IGNORE INTO tags (name, category, source) VALUES (?, ?, ?)').run(target, c, source)
  }
  if (c) db.prepare("UPDATE tags SET category = ? WHERE name = ? AND TRIM(COALESCE(category, '')) = ''").run(c, target)
}

/** AI 返回的新标签自动入库（source=ai，方便后续复用与检索） */
export function ensureTagsFromPoints(points) {
  const seen = new Set()
  const walk = (nodes) => {
    for (const n of nodes || []) {
      const tag = String(n?.tag || '').trim()
      if (tag && !seen.has(tag)) {
        seen.add(tag)
        ensureTagEntry(n.category, tag, 'ai')
      }
      walk(n.children)
    }
  }
  walk(points)
}

/**
 * 合并标签：把 fromTags 里所有要点的 tag 改成 toTag。
 * @param {string[]} fromTags 被合并的标签列表
 * @param {string} toTag 目标标签
 * @returns {string[]} 受影响的记录日期列表（供重新导出这些天的 Markdown）
 */
export function mergeTags(fromTags, toTag) {
  if (!Array.isArray(fromTags) || fromTags.length === 0 || !toTag) return []
  const dates = db.transaction(() => {
    const ph = fromTags.map(() => '?').join(',')
    const dateSet = new Set()
    const affected = db
      .prepare(`SELECT DISTINCT r.record_date AS d FROM points p JOIN records r ON p.record_id = r.id WHERE p.tag IN (${ph})`)
      .all(...fromTags)
    for (const row of affected) if (row && row.d) dateSet.add(row.d)
    const manualAffected = db
      .prepare(`SELECT DISTINCT record_date AS d FROM records WHERE COALESCE(deleted_at, '') = '' AND manual_tag IN (${ph})`)
      .all(...fromTags)
    for (const row of manualAffected) if (row && row.d) dateSet.add(row.d)
    db.prepare(`UPDATE points SET tag = ? WHERE tag IN (${ph})`).run(toTag, ...fromTags)
    db.prepare(`UPDATE records SET manual_tag = ? WHERE COALESCE(deleted_at, '') = '' AND manual_tag IN (${ph})`).run(toTag, ...fromTags)
    // 目标标签确保入库（用户手动合并的标签视为自定义）
    const exists = db.prepare('SELECT 1 FROM tags WHERE name = ?').get(toTag)
    if (!exists) db.prepare('INSERT INTO tags (name, source) VALUES (?, ?)').run(toTag, 'custom')
    // 被合并的旧标签若不再被任何要点或记录引用，从库里移除（避免列表越滚越长）
    const stillUsedPt = db.prepare('SELECT 1 FROM points WHERE tag = ? LIMIT 1')
    const stillUsedRec = db.prepare("SELECT 1 FROM records WHERE COALESCE(deleted_at, '') = '' AND manual_tag = ? LIMIT 1")
    for (const from of fromTags) {
      if (!stillUsedPt.get(from) && !stillUsedRec.get(from)) {
        db.prepare('DELETE FROM tags WHERE name = ? AND source != ?').run(from, 'preset')
      }
    }
    return [...dateSet]
  })()
  // v76.43 修复（写操作全链路审查抓到）：上面只 const 赋值、**从未 return** ——
  //   调用方（index.js 的 tags:merge）拿到 undefined，紧接着 `for (const date of dates)`
  //   当场抛 TypeError：**合并其实已经落库，界面却弹"合并失败"，而且受影响日期的
  //   日镜像从未重导**（典型的"写进库了、别的模块全蒙在鼓里"）。
  //   JSDoc 一直写着要返回受影响日期列表，这里补齐，并补一次数据版本自增（手机端靠它感知变更）。
  bumpDataVersion()
  return dates
}

/**
 * 删除一个标签：从 tags 表移除，同时将关联的 points 的 tag 清空
 *
 * v76.43（写操作全链路审查补漏）：删标签会改写 **points.tag** 与 **records.manual_tag**
 *   —— 这是实打实的"记录内容变更"，所以必须把受影响的日期交回调用方，
 *   否则 `data/markdown/<date>.md` 镜像与 Obsidian 知识库都会停在旧标签上（断层）。
 * @param {string} name 要删除的标签名
 * @returns {{dates: string[]}} 受影响的记录日期列表（已去重；调用方负责重导日镜像 + 排队知识库同步）
 */
export function deleteTag(name) {
  if (!name) return { dates: [] }
  // 注意：better-sqlite3 的 db.transaction(fn) 返回的是一个函数，必须再调用一次才会执行
  const dates = db.transaction(() => {
    // 先取受影响日期（必须在 UPDATE 之前查，改完就查不到了）
    const affected = db
      .prepare(
        `SELECT DISTINCT r.record_date AS d FROM points p JOIN records r ON p.record_id = r.id
           WHERE p.tag = ? AND COALESCE(r.deleted_at, '') = ''
          UNION
         SELECT record_date AS d FROM records
           WHERE manual_tag = ? AND COALESCE(deleted_at, '') = ''`
      )
      .all(name, name)
    // 将该标签关联的要点 tag 清空（要点本身保留，不删内容）
    db.prepare('UPDATE points SET tag = ? WHERE tag = ?').run('', name)
    // 同步清理"手动保存记录"的 manual_tag（否则标签管理删了、历史回顾里仍会出现）
    db.prepare(`UPDATE records SET manual_tag = ? WHERE manual_tag = ? AND COALESCE(deleted_at, '') = ''`).run('', name)
    // 从 tags 表删除：无差别删除，预设标签（source='preset'）同样可删
    db.prepare('DELETE FROM tags WHERE name = ?').run(name)
    return affected.map((r) => r.d)
  })()
  bumpDataVersion() // 记录内容变了 → 让手机端的版本探针能感知
  return { dates }
}
/**
 * 仪表盘统计：4 大核心指标 + 近一年打卡热力图 + 分类/标签分布。
 * 纯本地计算，不修改任何数据。
 */
export function getDashboardStats(year) {
  const fmt = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const targetYear = year || today.getFullYear()

  // ---- 全部记录日期（去重、升序）----
  // v72 口径统一（BUG-005）：周期总结会以 records 的一行存在（period_type='week' 等，
  // record_date = 周期结束日），它不是"当天的一次复盘"。凡是按日期/天数统计的口径
  // 一律只认 COALESCE(period_type,'day')='day'，与 manualPointCount / bareCount /
  // 分类分布 / 标签分布保持一致，杜绝同一份数据在同一页面出现两种口径。
  const dateRows = db
    .prepare(`
      SELECT DISTINCT record_date FROM records
      WHERE COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      ORDER BY record_date
    `)
    .all()
  const dates = dateRows.map((r) => r.record_date)

  // ---- 总记录天数 ----
  const totalDays = dates.length

  // ---- 累计知识点数量 ----
  // 口径重构：手动选了分类/标签的「仅保存」每日记录也算 1 个知识点单位，
  // 与分类分布/标签分布口径一致，保证"数字统一、数据闭环"。
  // v72 口径统一（BUG-005）：points 里混有周期总结行挂的要点（它们是对整周的聚合，
  // 不是某一天的知识点）。这里 JOIN records 只数「当日复盘」的要点，
  // 与下面的 manualPointCount 口径对称 —— 否则"累计知识点"会比分类/标签分布合计多出一截。
  const aiPointCount = db
    .prepare(`
      SELECT COUNT(*) c FROM points p
      JOIN records r ON r.id = p.record_id
      WHERE COALESCE(r.period_type, 'day') = 'day'
        AND COALESCE(r.deleted_at, '') = ''
    `)
    .get().c
  const manualPointCount = db.prepare(`
    SELECT COUNT(*) c FROM records
    WHERE COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND (COALESCE(manual_category, '') != '' OR COALESCE(manual_tag, '') != '')
      AND NOT EXISTS (SELECT 1 FROM points p WHERE p.record_id = records.id)
  `).get().c
  const pointCount = aiPointCount + manualPointCount

  // ---- 本周复盘天数（周一为一周起点）----
  // v72：同口径 —— 周期总结行不算"本周的一次复盘"（若某周总结恰好落在本周，
  // 旧实现会把它 +1，用户看到的次数就凭空多了一次）。
  // v1.0：口径从「记录条数」改为「有记录的去重天数」——
  //   COUNT(*) 会把同一天写 3 条算成 3 次，仪表盘上「本周复盘 9 次」而一周只有 7 天，
  //   数字自相矛盾。改 COUNT(DISTINCT record_date) 后天然封顶 7。
  const dayOfWeek = (today.getDay() + 6) % 7 // 周一=0 … 周日=6
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dayOfWeek)
  const weekCount = db
    .prepare(`
      SELECT COUNT(DISTINCT record_date) c FROM records
      WHERE record_date >= ? AND record_date <= ?
        AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
    `)
    .get(fmt(monday), fmt(today)).c

  // ---- 连续打卡天数（从最近有记录的日期往前数）----
  const dateSet = new Set(dates)
  let cursor = new Date(today)
  if (!dateSet.has(fmt(cursor))) cursor.setDate(cursor.getDate() - 1) // 今天没打卡则从昨天起算
  let streak = 0
  while (dateSet.has(fmt(cursor))) {
    streak++
    cursor.setDate(cursor.getDate() - 1)
  }

  // ---- 完整自然年（1月1日 ~ 12月31日）每日记录数，用于热力图 ----
  // v72 修复 BUG-001：旧实现遍历的是**去重后的**日期列表（`SELECT DISTINCT record_date`），
  // 每个日期只会出现一次 → count 恒等于 1，5 级色阶退化成"有/无"两态，
  // tooltip 还会把 10 条记录的日子显示成「1 条记录」。
  // 改为按日期分组真计数；口径与上面统计侧一致：只数当日复盘，周期总结行不计入。
  const yearStart = new Date(targetYear, 0, 1)
  const yearEnd = new Date(targetYear, 11, 31)
  const yStartStr = fmt(yearStart)
  const yEndStr = fmt(yearEnd)
  const heatCounts = new Map()
  for (const r of db
    .prepare(`
      SELECT record_date, COUNT(*) c FROM records
      WHERE record_date >= ? AND record_date <= ?
        AND COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      GROUP BY record_date
    `)
    .all(yStartStr, yEndStr)) {
    heatCounts.set(r.record_date, r.c)
  }
  const daysInYear = (targetYear % 4 === 0 && targetYear % 100 !== 0) || targetYear % 400 === 0 ? 366 : 365
  const heatmap = []
  for (let i = 0; i < daysInYear; i++) {
    const day = new Date(targetYear, 0, 1 + i)
    const s = fmt(day)
    heatmap.push({ date: s, count: heatCounts.get(s) || 0 })
  }

  // ---- 分类分布：points.category + 手动分类（"仅保存"记录无要点，手动选分类也视为 1 个知识点单位）----
  const catMap = new Map()
  // v72 口径统一（BUG-005）：points 侧同样只取「当日复盘」的要点，与下方手动分类段对称 ——
  // 原实现只数 points（含挂在周期总结行下的聚合要点），与手动段口径不对称。
  for (const r of db
    .prepare(`
      SELECT p.category, COUNT(*) c FROM points p
      JOIN records r ON r.id = p.record_id
      WHERE p.category != '' AND COALESCE(r.period_type, 'day') = 'day'
        AND COALESCE(r.deleted_at, '') = ''
      GROUP BY p.category
    `)
    .all()) {
    catMap.set(r.category, (catMap.get(r.category) || 0) + r.c)
  }
  for (const r of db.prepare(`
    SELECT manual_category AS category, COUNT(*) c FROM records
    WHERE COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND COALESCE(manual_category, '') != ''
      AND NOT EXISTS (SELECT 1 FROM points p WHERE p.record_id = records.id)
    GROUP BY manual_category
  `).all()) {
    catMap.set(r.category, (catMap.get(r.category) || 0) + r.c)
  }
  const categoryDist = [...catMap.entries()]
    .map(([category, c]) => ({ category, c }))
    .sort((a, b) => b.c - a.c)

  // ---- 标签分布 Top 10：points.tag + 手动标签（大小写不敏感归并，同频优先含大写规范名）----
  const tagBuckets = new Map()
  const addTagStat = (rawTag, count) => {
    const clean = String(rawTag || '').trim()
    const c = Number(count) || 0
    if (!clean || c <= 0) return
    const low = clean.toLowerCase()
    let b = tagBuckets.get(low)
    if (!b) {
      b = { total: 0, variants: new Map() }
      tagBuckets.set(low, b)
    }
    b.total += c
    b.variants.set(clean, (b.variants.get(clean) || 0) + c)
  }
  // v72 口径统一（BUG-005）：同分类分布，points 侧只取「当日复盘」的要点。
  for (const r of db
    .prepare(`
      SELECT p.tag, COUNT(*) c FROM points p
      JOIN records r ON r.id = p.record_id
      WHERE p.tag != '' AND COALESCE(r.period_type, 'day') = 'day'
        AND COALESCE(r.deleted_at, '') = ''
      GROUP BY p.tag
    `)
    .all()) {
    addTagStat(r.tag, r.c)
  }
  for (const r of db.prepare(`
    SELECT manual_tag AS tag, COUNT(*) c FROM records
    WHERE COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND COALESCE(manual_tag, '') != ''
      AND NOT EXISTS (SELECT 1 FROM points p WHERE p.record_id = records.id)
    GROUP BY manual_tag
  `).all()) {
    addTagStat(r.tag, r.c)
  }
  const tagDist = [...tagBuckets.values()]
    .map((b) => {
      let best = ''
      let bestCount = -1
      let bestHasUpper = false
      for (const [name, c] of b.variants.entries()) {
        const hasUpper = /[A-Z]/.test(name)
        if (
          c > bestCount ||
          (c === bestCount && hasUpper && !bestHasUpper) ||
          (c === bestCount && hasUpper === bestHasUpper && (!best || name.localeCompare(best, 'zh-CN') < 0))
        ) {
          best = name
          bestCount = c
          bestHasUpper = hasUpper
        }
      }
      return { tag: best, c: b.total }
    })
    .filter((x) => x.tag)
    .sort((a, b) => b.c - a.c || a.tag.localeCompare(b.tag, 'zh-CN'))
    .slice(0, 10)

  // v76.92 模块 2：分类兜底统计下沉至 SQL 聚合（供 loadDashboard 直接合并，无需 getRangeRecords 全表拉取；
  //   同时保持 tagDist 原始返回值不变以 100% 兼容 verify-tag-fallback-v7667.mjs 的 before/after 断言）
  const categoryFallback = db
    .prepare(`
      SELECT COALESCE(
        NULLIF((SELECT TRIM(p.category) FROM points p WHERE p.record_id = r.id AND TRIM(COALESCE(p.category, '')) <> '' ORDER BY p.sort_order ASC, p.id ASC LIMIT 1), ''),
        TRIM(COALESCE(r.manual_category, ''))
      ) AS tag, COUNT(*) AS c
      FROM records r
      WHERE COALESCE(r.period_type, 'day') = 'day'
        AND COALESCE(r.deleted_at, '') = ''
        AND TRIM(COALESCE(r.manual_tag, '')) = ''
        AND NOT EXISTS (SELECT 1 FROM points p WHERE p.record_id = r.id AND TRIM(COALESCE(p.tag, '')) <> '')
      GROUP BY tag
      HAVING tag <> ''
    `)
    .all()

  // ---- 未提炼知识点（纯"裸文本"）记录数：既无 AI 总结、又无手动分类/标签 ----
  // 只要用户手动选了分类或标签（哪怕没走 AI），就视为"已完成"，绝不计入 N。
  const bareCount = db.prepare(`
    SELECT COUNT(*) c FROM records
    WHERE COALESCE(period_type, 'day') = 'day'
      AND COALESCE(deleted_at, '') = ''
      AND COALESCE(summary, '') = ''
      AND COALESCE(manual_category, '') = ''
      AND COALESCE(manual_tag, '') = ''
  `).get().c

  // v1.0：仪表盘首卡升级为「今日待复习」，与记忆复习页面及角标严格同源
  const dueCount = getReviewStats(fmt(today)).due

  return { streak, dueCount, totalDays, pointCount, weekCount, heatmap, categoryDist, tagDist, categoryFallback, bareCount, year: targetYear }
}

/**
 * 轻量查询：当前连续打卡天数（streak）+ 最后一条记录的日期（lastDate）。
 * streak 的计算逻辑与 getDashboardStats 里的完全一致（今天没打卡则从昨天起算，
 * 往前数连续有记录的天数），保证「标题栏连击数字」与「仪表盘连续天数」永不打架。
 * lastDate 用于「是否断更」判断（引导输入框：断更则回退固定三段式模板）。
 * @returns {{ streak: number, lastDate: string|null }}
 */
export function getStreak() {
  const fmt = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const today = new Date()
  today.setHours(0, 0, 0, 0)

  // v72：与 getDashboardStats 同口径 —— 只认当日复盘，周期总结行不算"打卡"，
  // 否则标题栏连击数与仪表盘连续天数会在周期总结落点那天打架。
  const dates = db
    .prepare(`
      SELECT DISTINCT record_date FROM records
      WHERE COALESCE(period_type, 'day') = 'day'
        AND COALESCE(deleted_at, '') = ''
      ORDER BY record_date
    `)
    .all()
    .map((r) => r.record_date)
  const dateSet = new Set(dates)

  // 连续打卡天数：从最近有记录的日期往前数
  let cursor = new Date(today)
  if (!dateSet.has(fmt(cursor))) cursor.setDate(cursor.getDate() - 1) // 今天没打卡则从昨天起算
  let streak = 0
  while (dateSet.has(fmt(cursor))) {
    streak++
    cursor.setDate(cursor.getDate() - 1)
  }

  // 升序去重列表的最后一个 = 最近一次有记录的日期
  const lastDate = dates.length > 0 ? dates[dates.length - 1] : null
  return { streak, lastDate }
}

/**
 * 「过往今日」每日回顾：查历史上「同月同日」的记录（排除今天本身，只看往年），
 * 随机取最多 3 条，用于每天主动推送一条"去年的今天你写了什么"的陪伴式提醒。
 * @param {string} todayStr 今天日期 YYYY-MM-DD
 * @returns {Array<{id, record_date, content, summary, manual_category, manual_tag}>}
 */
export function getOnThisDayRecords(todayStr) {
  const today = String(todayStr || '')
  const mmdd = today.slice(5) // 取 'MM-DD'
  if (!/^\d{2}-\d{2}$/.test(mmdd)) return []
  return db
    .prepare(
      `SELECT id, record_date, content, summary, manual_category, manual_tag
       FROM records
       WHERE record_date LIKE ? AND record_date < ? AND COALESCE(deleted_at, '') = ''
       ORDER BY RANDOM()
       LIMIT 3`
    )
    .all(`%-${mmdd}`, today)
}

/**
 * 数据库里最早的记录年份 + 当前系统年。
 * 仪表盘年份下拉框要"动态"：从用户最早有记录的那一年，一直列到系统今年。
 * 永远 0 硬编码：当前年直接读系统时间，最早年来自 DB，跨年 100% 自动跟上。
 * @returns {{earliest: number, current: number, hasData: boolean}}
 */
export function getRecordYearRange() {
  const row = db
    .prepare(`SELECT MIN(record_date) AS earliest_date FROM records WHERE COALESCE(deleted_at, '') = ''`)
    .get()
  const current = new Date().getFullYear()
  if (!row || !row.earliest_date) {
    return { earliest: current, current, hasData: false }
  }
  // record_date 形如 'YYYY-MM-DD'，前 4 位即年份；非法时兜底 current
  const y = Number(String(row.earliest_date).slice(0, 4))
  const earliest = Number.isFinite(y) && y >= 1970 && y <= current ? y : current
  return { earliest, current, hasData: true }
}

/** 关闭数据库连接（导入备份、替换数据库文件前调用） */
export function closeDatabase() {
  autoClassifyCache = null
  quickSearchCache = null
  if (db) {
    db.close()
    db = null
    __g.__SR_DB_CONN = null
  }
}

/** 数据库里是否已有任何记录（导入备份前的确认提示用） */
export function hasAnyRecords() {
  return db
    .prepare(`SELECT (SELECT COUNT(*) FROM records WHERE COALESCE(deleted_at, '') = '')
                     + (SELECT COUNT(*) FROM points p
                          JOIN records r ON r.id = p.record_id
                         WHERE COALESCE(r.deleted_at, '') = '') AS c`)
    .get().c > 0
}

/** 某天所有记录引用的图片文件名（删除整天时用于迁移图片文件） */
export function getImageFilenamesByDate(date) {
  return db
    .prepare(`
      SELECT DISTINCT ri.filename FROM record_images ri
      JOIN records r ON ri.record_id = r.id
      WHERE r.record_date = ?
        AND COALESCE(r.deleted_at, '') = ''
    `)
    .all(date)
    .map((row) => row.filename)
}

/**
 * v76.81：导出包 manifest 用的行数统计（任一表不存在时返回 0，绝不因此让导出失败）。
 * @returns {{records:number, points:number, images:number, files:number, cards:number}}
 */
export function getExportCounts() {
  const one = (t) => {
    try {
      return db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c
    } catch {
      return 0
    }
  }
  return {
    records: one('records'),
    points: one('points'),
    images: one('record_images'),
    files: one('record_files'),
    cards: one('memory_cards')
  }
}

/**
 * 创建数据库的一致性快照（better-sqlite3 自带的在线备份 API，
 * 能保证导出瞬间数据完整，不怕 WAL 未合并的问题）
 * @param {string} destPath 快照保存路径
 */
export function backupDatabase(destPath) {
  return db.backup(destPath)
}

/**
 * 脱敏导出的数据库副本：仅操作临时目录中的备份副本，绝不触碰运行期主库。
 * 清除所有 aikey_* 记录，避免导出 ZIP 泄漏密钥或换机恢复带入无法解密的坏密文。
 * @param {string} dbFilePath 临时副本库路径
 * @returns {number} 删除的密钥条数
 */
export function scrubExportedDbSecrets(dbFilePath) {
  const tmpDb = new Database(dbFilePath)
  try {
    const info = tmpDb.prepare("DELETE FROM settings WHERE key LIKE 'aikey_%'").run()
    try { tmpDb.pragma('wal_checkpoint(TRUNCATE)') } catch { /* ignore non-WAL copy */ }
    return Number(info?.changes || 0)
  } finally {
    tmpDb.close()
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbFilePath}${suffix}`
      if (fs.existsSync(sidecar)) {
        try { fs.rmSync(sidecar, { force: true }) } catch { /* ignore */ }
      }
    }
  }
}

/**
 * v62：启动期滚动备份 —— 每天一份一致性快照，最多保留最近 keepDays 天。
 *
 * 规则（对应安全审计点 ③）：
 *   ① 快照目录不存在 → 安全创建（mkdir -p）；
 *   ② 当天快照（study-review-YYYY-MM-DD.db.bak）已存在 → 直接跳过，重复启动不会重复生成；
 *   ③ 缺失 → 用 better-sqlite3 原生 backup() 导出当前一致性快照（在线备份，不怕 WAL 未合并）；
 *   ④ 备份后按文件名日期倒序保留最近 keepDays 个，更旧的自动清理
 *      （只清理本函数命名规范内的文件，绝不碰目录里其他任何东西）。
 *
 * 全程静默：任何一步失败都只记录进返回值，绝不抛异常打断应用启动。
 * @param {string} backupsDir 备份目录绝对路径
 * @param {string} todayStr   当天日期 YYYY-MM-DD
 * @param {number} keepDays   保留份数（默认 7）
 * @returns {Promise<{created:boolean,file:string,kept:number,pruned:string[],error:string}>}
 */
export async function runRollingBackup(backupsDir, todayStr, keepDays = 7) {
  const out = { created: false, file: '', kept: 0, pruned: [], error: '' }
  try {
    const day = String(todayStr || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`日期格式不正确：${todayStr}`)
    const keep = Math.max(1, Number(keepDays) || 7)

    fs.mkdirSync(backupsDir, { recursive: true })
    const file = path.join(backupsDir, `study-review-${day}.db.bak`)
    out.file = file

    // ② 当天已有快照 → **看是否过期**。
    // ⛔ 旧逻辑是"当天已存在就跳过"，而备份只在**应用当天首次启动**时触发 →
    //    早上 9 点启动拍下的快照，到晚上 23 点仍然是空的当天数据，
    //    10-21 事故排查时就因此误判成"备份里也没有 = 当时没数据"。
    //    现在：主库或 -wal 比快照新（>1s 容差）就重拍一次；先写 .tmp 再原子改名，
    //    任何时刻都不会留下半个损坏的快照文件。
    const exists = fs.existsSync(file)
    let stale = false
    if (exists) {
      const t = fs.statSync(file).mtimeMs
      const cand = [db.name, `${db.name}-wal`].filter((p) => p && fs.existsSync(p))
      stale = cand.some((p) => fs.statSync(p).mtimeMs > t + 1000)
    }
    if (!exists || stale) {
      const tmp = `${file}.tmp`
      try {
        await db.backup(tmp)
        fs.renameSync(tmp, file) // Windows 下 rename 覆盖已存在文件是允许的
        out.created = !exists
        out.refreshed = stale
      } finally {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* 临时文件清理失败不影响结果 */ }
      }
    }

    // ④ 滚动保留：文件名内含 YYYY-MM-DD，字典序即时间序
    const RE = /^study-review-\d{4}-\d{2}-\d{2}\.db\.bak$/
    const names = fs.readdirSync(backupsDir).filter((n) => RE.test(n)).sort().reverse()
    const newest = new Set(names.slice(0, keep))
    for (const n of names) {
      if (newest.has(n)) continue
      try {
        fs.unlinkSync(path.join(backupsDir, n))
        out.pruned.push(n)
      } catch { /* 单份清理失败不影响其余 */ }
    }
    out.kept = Math.min(names.length, keep)
    return out
  } catch (err) {
    out.error = (err && err.message) || String(err)
    return out
  }
}

// ============================================================================
// 要点（points）相关操作
// ============================================================================

/**
 * 手动修改某个要点（改分类/标签/文字后，界面与导图都会跟着变）
 * @param {number} pointId 要点 id
 * @param {object} changes { content?, category?, tag? }
 * @returns {string} 该要点所属记录的日期（供调用方重新导出 Markdown 用）
 */
export function updatePoint(pointId, changes) {
  const allowed = ['content', 'category', 'tag'] // 白名单：只允许改这三项
  const fields = []
  const values = []
  for (const key of allowed) {
    if (changes && changes[key] !== undefined) {
      fields.push(`${key} = ?`)
      values.push(String(changes[key]).trim())
    }
  }
  if (fields.length === 0) throw new Error('没有需要修改的内容')

  values.push(pointId)
  db.prepare(`UPDATE points SET ${fields.join(', ')} WHERE id = ?`).run(...values)
  const updatedPt = db.prepare('SELECT category, tag FROM points WHERE id = ?').get(pointId)
  if (updatedPt && String(updatedPt.tag || '').trim()) {
    ensureTagEntry(updatedPt.category, updatedPt.tag, 'custom')
  }
  bumpDataVersion()

  // 找到这条要点所属记录的日期，方便重新生成当天的 Markdown 备份
  const row = db
    .prepare('SELECT r.record_date FROM records r JOIN points p ON p.record_id = r.id WHERE p.id = ?')
    .get(pointId)
  return row ? row.record_date : null
}

// ============================================================================
// 配置（settings）相关操作
// ============================================================================

/** 读取一项配置，不存在返回 null */
export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : null
}

/** 桌面端通用 settings:get / settings:set 禁止读写的敏感键正则 */
export const SENSITIVE_DESKTOP_SETTING_RE = /^(aikey_|password_hash|auth_|mobile_pin|mobile_token)/i

export function isSensitiveDesktopSettingKey(key) {
  return SENSITIVE_DESKTOP_SETTING_RE.test(String(key || '').trim())
}

/** 写入一项配置（存在则覆盖） */
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
  if (/dict|cat|tag/i.test(String(key || ''))) bumpDataVersion()
}

/** 删除一项配置（用于显式清除已保存的 API Key 等） */
export function deleteSetting(key) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(String(key))
}

// ============================================================================
// 个人记忆卡片（设置页「个人记忆」）：仅本地存储与管理，暂不注入任何 AI 调用
// ============================================================================

/** 列出全部记忆卡片：按分类 → sort_order → id 排序（供设置页分组展示） */
export function listMemoryCards() {
  return db
    .prepare('SELECT id, category, title, summary, detail, sort_order, created_at, updated_at FROM memory_cards ORDER BY category, sort_order, id')
    .all()
}

/**
 * 新建或更新一张记忆卡片（有 id 走 UPDATE，无 id 走 INSERT）
 * @param {{id?:number, category:string, title:string, summary:string, detail:string, sortOrder?:number}} p
 */
export function saveMemoryCard(p) {
  const category = String(p?.category || '').trim().slice(0, 50)
  const title = String(p?.title || '').trim().slice(0, 200)
  if (!title) throw new Error('卡片标题不能为空')
  const summary = String(p?.summary || '').trim().slice(0, 500)
  const detail = String(p?.detail || '').slice(0, 20000)
  if (p?.id != null) {
    db.prepare("UPDATE memory_cards SET category = ?, title = ?, summary = ?, detail = ?, updated_at = datetime('now','localtime') WHERE id = ?")
      .run(category, title, summary, detail, Number(p.id))
    bumpDataVersion()
    return Number(p.id)
  }
  const info = db
    .prepare('INSERT INTO memory_cards (category, title, summary, detail, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(category, title, summary, detail, Number(p?.sortOrder) || 0)
  bumpDataVersion()
  return Number(info.lastInsertRowid)
}

/** 删除一张记忆卡片（物理删除，仅此表单行，不涉及其它数据） */
export function deleteMemoryCard(id) {
  db.prepare('DELETE FROM memory_cards WHERE id = ?').run(Number(id))
  bumpDataVersion()
}

/** 批量导入记忆卡片（一个事务，供「批量导入预览确认后」调用） */
export function insertMemoryCards(cards) {
  const ids = db.transaction((list) => {
    const out = []
    const insert = db.prepare('INSERT INTO memory_cards (category, title, summary, detail, sort_order) VALUES (?, ?, ?, ?, ?)')
    list.forEach((c, i) => {
      const info = insert.run(
        String(c.category || '').trim().slice(0, 50),
        String(c.title || '').trim().slice(0, 200),
        String(c.summary || '').trim().slice(0, 500),
        String(c.detail || '').slice(0, 20000),
        Number(c.sortOrder) || i
      )
      out.push(Number(info.lastInsertRowid))
    })
    return out
  })(Array.isArray(cards) ? cards : [])
  bumpDataVersion()
  return ids
}

// ============================================================================
// 艾宾浩斯间隔复习（v75「记忆复习」页）
// ----------------------------------------------------------------------------
// 设计要点：
//  · 单位是「一条 day 记录 = 一张卡」，卡片内容全部来自 records / points / 附件，
//    本表只存「调度状态」，不复制正文，所以正文永远与复盘侧一致。
//  · 三档评分：1 忘记 / 2 模糊 / 3 掌握（算法见 reviewCard）。
//  · 历史补全靠 backfillReviewCards()：所有 day 记录一律进池，分批错峰解锁。
//  · 用 record_id UNIQUE 做幂等锚点，任何路径重复建卡都不会产生第二张。
// ============================================================================

/** 是否开启间隔复习调试日志（正常静默，排查时置 true） */
const REVIEW_DEBUG = false
function reviewLog(...args) {
  if (REVIEW_DEBUG) console.log('[review]', ...args)
}

/** 本地日期 YYYY-MM-DD（不吃时区：与全库 record_date 口径一致） */
function reviewTodayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** YYYY-MM-DD 加减天数 → YYYY-MM-DD（用 Date 自带进位，天然处理跨月跨年） */
function reviewAddDays(dateStr, days) {
  const [y, m, d] = String(dateStr || '').split('-').map(Number)
  const dt = new Date(y || 1970, (m || 1) - 1, d || 1)
  dt.setDate(dt.getDate() + Number(days || 0))
  return reviewTodayStr(dt)
}

/**
 * 从记录正文提取卡片正面（提问面）的文本。
 * 规则：取第一个非空行；若它过短（疑似小标题），带上第二行补足语义；压平空白后截断。
 * 刻意不调用任何 AI —— 纯规则，保证离线可用、零成本。
 * @param {string} content 记录正文
 * @returns {string} 提问文本（最长 160 字符）
 */
export function buildReviewQuestion(content) {
  const lines = String(content || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (lines.length === 0) return ''
  let q = lines[0]
  if (q.length < 10 && lines.length > 1) q = `${q} ${lines[1]}`
  return q.replace(/\s+/g, ' ').trim().slice(0, 160)
}

/**
 * 给单条记录建卡（幂等）。供 saveRecord 钩子与历史补全共用。
 * @param {number} recordId
 * @param {string} recordDate YYYY-MM-DD
 * @param {string} periodType day/week/month/year
 * @param {string} [dueDate] 指定首次到期日；缺省 = 记录日期（新写的记录立刻可复习）
 * @returns {number|null} 新建卡 id；已存在 / 非 day 记录返回 null
 */
export function ensureReviewCardForRecord(recordId, recordDate, periodType, dueDate) {
  const id = Number(recordId)
  if (!Number.isFinite(id) || id <= 0) return null
  // 只有日记录进复习池：周期总结（周/月/年）是回顾性文本，不适合当记忆卡
  if (String(periodType || 'day') !== 'day') return null
  const exists = db.prepare('SELECT id FROM review_cards WHERE record_id = ?').get(id)
  if (exists) return null
  const due = String(dueDate || recordDate || reviewTodayStr()).slice(0, 10)
  const info = db
    .prepare(`INSERT INTO review_cards (record_id, state, interval_days, repetition, ease_factor, due_date)
              VALUES (?, 'new', 0, 0, 2.5, ?)`)
    .run(id, due)
  reviewLog('新建卡片', id, '→ due', due)
  return Number(info.lastInsertRowid)
}

/**
 * 历史全量补全：把库里所有 day 记录中「还没建卡的」批量初始化为复习卡。
 *
 * 错峰策略（关键体验设计）：
 *   按记录日期「由新到旧」排序后分批解锁 —— 最新 8 条今天到期，之后每 8 条顺延 1 天。
 *   这样既保证上线立刻有卡可刷，又不会把上百张卡一次性堆在「今日待复习」里。
 *   之所以按「由新到旧」而不是由旧到新：新写的记录才是用户当下最关注的内容；
 *   老记录也不会丢，它们只是排在后面逐日解锁。
 *
 * 幂等：已建卡的在 SQL 里就被 LEFT JOIN 排除，可反复调用（启动时每次都跑也安全）。
 * @returns {{created:number, already:number, todayCount:number, total:number}}
 */
export function backfillReviewCards() {
  const today = reviewTodayStr()
  const BATCH = 8
  const pending = db
    .prepare(`SELECT r.id
              FROM records r
              LEFT JOIN review_cards c ON c.record_id = r.id
              WHERE r.period_type = 'day' AND c.id IS NULL
                AND COALESCE(r.deleted_at, '') = ''
                AND ${NON_AI_PROMPT_RECORD_SQL}
              ORDER BY r.record_date DESC, r.id DESC`)
    .all()
  const insert = db.prepare(`INSERT INTO review_cards (record_id, state, interval_days, repetition, ease_factor, due_date)
                             VALUES (?, 'new', 0, 0, 2.5, ?)`)
  const run = db.transaction((list) => {
    let created = 0
    let todayCount = 0
    list.forEach((r, i) => {
      const due = reviewAddDays(today, Math.floor(i / BATCH))
      insert.run(r.id, due)
      created += 1
      if (due === today) todayCount += 1
    })
    return { created, todayCount }
  })
  const { created, todayCount } = run(pending)
  if (created > 0) bumpDataVersion()
  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM records WHERE period_type = 'day' AND COALESCE(deleted_at, '') = ''`)
    .get().n
  const result = { created, already: Number(total) - created, todayCount, total: Number(total) }
  reviewLog('历史补全', result)
  return result
}

/**
 * 取「指定日期之前（含当天）」到期的待复习卡片，联表带出正文 / 分类 / 标签 / 要点 / 图片 / 附件。
 * 已掌握（mastered）的卡不再进入队列 —— 它们已「毕业」，只计入总卡片数。
 * @param {string} [targetDate] YYYY-MM-DD，缺省今天
 * @returns {Array<object>} 卡片数组（渲染层直接消费）
 */
/**
 * v76.96.1：取某个分类下的**全量卡片**（不看到期、不看 state），供「纯浏览模式」使用。
 *
 * 场景：某分类今日待复习为 0 时，界面不再显示空白结算页，而是直接把这批卡铺出来给人翻看。
 *   ⛔ 与 getDueReviewCards 的唯一差别是**没有 due_date / state 过滤**；
 *      返回字段契约完全一致（同一套 mapReviewRows），渲染层无需分支。
 *   ⛔ 仍排除 suspended（「不再复习」= 我不想再看到它），与 getReviewTagStats 的 total 口径一致。
 *
 * 分类归并规则与 getReviewTagStats 完全对齐：先按 SQL 取原始 tag，再走 canonicalTag 合流，
 * 否则同义标签别名可能会取到半截卡片。
 */
/** v1.0：记忆复习分桶标签统一回退 points（manual_tag -> points.tag -> manual_category -> points.category -> 未分类） */
const REVIEW_RESOLVED_TAG_SQL = `COALESCE(
  NULLIF(TRIM(r.manual_tag), ''),
  NULLIF(TRIM((SELECT p.tag FROM points p WHERE p.record_id = r.id AND TRIM(COALESCE(p.tag, '')) <> '' ORDER BY p.sort_order ASC, p.id ASC LIMIT 1)), ''),
  NULLIF(TRIM(r.manual_category), ''),
  NULLIF(TRIM((SELECT p.category FROM points p WHERE p.record_id = r.id AND TRIM(COALESCE(p.category, '')) <> '' ORDER BY p.sort_order ASC, p.id ASC LIMIT 1)), ''),
  '未分类'
)`

export function getReviewCardsByTag(tagName) {
  const wantLow = (canonicalTag(tagName) || '未分类').toLowerCase()
  const TAG = REVIEW_RESOLVED_TAG_SQL
  const rows = db
    .prepare(`SELECT ${REVIEW_CARD_COLUMNS}, ${TAG} AS resolved_tag
              FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = '' AND c.suspended = 0
                AND ${NON_AI_PROMPT_RECORD_SQL}
              ORDER BY c.due_date ASC, c.id ASC`)
    .all()
  const hit = rows.filter((r) => (canonicalTag(r.resolved_tag) || '未分类').toLowerCase() === wantLow)
  return mapReviewRows(hit)
}

export function getDueReviewCards(targetDate) {
  const day = String(targetDate || reviewTodayStr()).slice(0, 10)
  const rows = db
    .prepare(`SELECT ${REVIEW_CARD_COLUMNS}
              FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = ''
                AND ${NON_AI_PROMPT_RECORD_SQL}
                AND c.state != 'mastered' AND c.suspended = 0 AND c.due_date <= ?
              ORDER BY c.due_date ASC, c.id ASC`)
    .all(day)
  return mapReviewRows(rows)
}

/**
 * 复习卡联表查询的字段清单 + 行 → 卡片对象装配。
 *
 * getDueReviewCards（严格按艾宾浩斯到期）与 getFreeReviewCards（自由复习随机批）共用这一份，
 * 保证两条链路吐给渲染层的字段契约**完全一致** —— 前端 mmRenderCard 只认这一种形状。
 */
const REVIEW_CARD_COLUMNS = `c.id, c.record_id, c.state, c.interval_days, c.repetition, c.ease_factor,
                             c.due_date, c.last_reviewed_at, c.review_count, c.suspended, c.suspended_at,
                             c.fsrs_stability, c.fsrs_difficulty, c.fsrs_elapsed_days, c.fsrs_scheduled_days,
                             c.fsrs_reps, c.fsrs_lapses, c.fsrs_state, c.fsrs_last_review,
                             r.record_date, r.content, r.summary, r.created_at,
                             r.manual_category, r.manual_tag`

function mapReviewRows(rows) {
  if (!rows || !rows.length) return []
  const ids = [...new Set(rows.map((r) => r.record_id).filter((id) => id != null))]
  const pointMap = ids.length ? pointTreesForRecords(ids) : new Map()
  const imgMap = ids.length ? imagesForRecords(ids) : new Map()
  const fileMap = ids.length ? filesForRecords(ids) : new Map()
  const flattenPoints = (nodes, out = []) => {
    for (const n of nodes || []) {
      out.push({ content: n.content, category: n.category, tag: n.tag || '' })
      if (n.children && n.children.length) flattenPoints(n.children, out)
    }
    return out
  }
  return rows.map((r) => {
    const points = flattenPoints(pointMap.get(r.record_id) || [])
    const ptCat = (points.find((p) => p && String(p.category || '').trim()) || {}).category || ''
    const ptTag = (points.find((p) => p && String(p.tag || '').trim()) || {}).tag || ''
    return {
      id: r.id,
      recordId: r.record_id,
      state: r.state,
      intervalDays: Number(r.interval_days) || 0,
      repetition: Number(r.repetition) || 0,
      easeFactor: Number(r.ease_factor) || 2.5,
      dueDate: r.due_date,
      reviewCount: Number(r.review_count) || 0,
      previewIntervals: previewCardIntervals(r),
      // v76.28：软挂起状态（0 活跃 / 1 已挂起）。渲染层据此在卡片管理列表打「已挂起」灰色徽标。
      suspended: Number(r.suspended) === 1,
      suspendedAt: String(r.suspended_at || ''),
      recordDate: r.record_date,
      question: buildReviewQuestion(r.content) || '（这条记录没有正文）',
      content: String(r.content || ''),
      summary: String(r.summary || ''),
      // 分类/标签优先取记录级手动值（v73 起可批量设置），回退到首个非空要点上的值并规范别名
      category: String(r.manual_category || ptCat || ''),
      tag: canonicalTag(String(r.manual_tag || ptTag || '')),
      points,
      images: imgMap.get(r.record_id) || [],
      files: (fileMap.get(r.record_id) || []).map((x) => ({
        filename: x.filename,
        originalName: x.originalName || x.filename
      }))
    }
  })
}

/**
 * 自由复习（「提前复习 / 随便刷刷」）：随机取一批卡片，完全不看 due_date。
 *
 * 用途：今天没有到期卡片时，用户仍想温习。取卡范围是**全部卡片**（含已掌握），
 * 因为「已掌握」只代表按艾宾浩斯周期毕业，并不代表不值得再瞄一眼。
 * 随机顺序由 SQLite 的 ORDER BY RANDOM() 给出，每次点击都是新的一批。
 *
 * ⚠️ 与 getDueReviewCards 的差异只在 WHERE / ORDER BY；返回字段契约完全一致。
 * v76.28：自由复习同样排除已挂起卡片 —— 「不再复习」的语义是「我不想再看到它」，
 *         若只在每日队列里过滤而自由复习仍能刷到，等于没挂起（用户点「随便刷刷」就会撞见）。
 * @param {number} [limit] 取几张，缺省 10，硬上限 50（防手滑传大数字把 DOM 撑爆）
 * @returns {Array<object>} 卡片数组（渲染层直接消费）
 */
export function getFreeReviewCards(limit) {
  const n = Math.min(50, Math.max(1, Number(limit) || 10))
  const rows = db
    .prepare(`SELECT ${REVIEW_CARD_COLUMNS}
              FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = '' AND c.suspended = 0
                AND ${NON_AI_PROMPT_RECORD_SQL}
              ORDER BY RANDOM()
              LIMIT ?`)
    .all(n)
  return mapReviewRows(rows)
}

/**
 * 一次性修复：让「有卡片但今天一张都不到期」的断层状态立刻有卡可刷。
 *
 * 背景（v75.1）：v75 上线时，测试脚本把当天到期的卡片全部评分消费掉了，
 * 于是页面变成「卡片总数 58 / 今日待复习 0」，用户点进去没有卡可翻 —— 观感是功能坏了。
 *
 * 做法：挑 due_date 最早的若干张未掌握卡片，把 due_date 直接改成今天。
 *   · 只在「有卡片 且 今天零到期」时才动手 —— 也就是说它修的是断层，不是替用户排期；
 *   · ⚠️ 用 settings 里的 flag 锁成**真正的一次性**：若不加锁，用户每天刷完卡后
 *     它都会再拉 15 张老卡到「今天」，把艾宾浩斯周期彻底架空。这是本函数最关键的约束。
 *   · 幂等：flag 已置位 / 没有卡片 / 今天已有到期卡 → 一律原样返回，绝不改数据。
 *
 * @param {number} [limit] 一次性放出多少张，缺省 15
 * @returns {{seeded:number, reason:string, today:string}}
 */
export function seedTodayReviewOnce(limit) {
  const FLAG = 'review_seed_v751'
  const today = reviewTodayStr()
  const n = Math.max(1, Number(limit) || 15)

  if (getSetting(FLAG) === '1') return { seeded: 0, reason: 'done', today }

  const total = db
    .prepare("SELECT COUNT(*) AS n FROM review_cards c JOIN records r ON r.id = c.record_id WHERE COALESCE(r.deleted_at, '') = ''")
    .get().n
  if (Number(total) === 0) {
    // 一张卡都没有（新装用户）→ 什么都不做，也**不置 flag**：等有卡以后再来修断层
    return { seeded: 0, reason: 'empty', today }
  }
  const due = db
    .prepare(`SELECT COUNT(*) AS n FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = ''
                AND ${NON_AI_PROMPT_RECORD_SQL}
                AND c.state != 'mastered' AND c.suspended = 0 AND c.due_date <= ?`)
    .get(today).n
  if (Number(due) > 0) {
    setSetting(FLAG, '1')
    return { seeded: 0, reason: 'already', today }
  }

  const picked = db
    .prepare(`SELECT c.id FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = ''
                AND ${NON_AI_PROMPT_RECORD_SQL}
                AND c.state != 'mastered' AND c.suspended = 0
              ORDER BY c.due_date ASC, c.id ASC
              LIMIT ?`)
    .all(n)
  if (picked.length === 0) {
    // 有卡片但全部已掌握 → 没有可提前的对象，标记完成即可
    setSetting(FLAG, '1')
    return { seeded: 0, reason: 'allMastered', today }
  }

  const update = db.prepare('UPDATE review_cards SET due_date = ?, updated_at = datetime(\'now\',\'localtime\') WHERE id = ?')
  const run = db.transaction((list) => {
    for (const row of list) update.run(today, row.id)
  })
  run(picked)
  bumpDataVersion()
  setSetting(FLAG, '1')
  reviewLog('一次性放卡', picked.length, '张 →', today)
  return { seeded: picked.length, reason: 'seeded', today }
}

/**
 * 提交一次复习评分（艾宾浩斯三档）。
 *
 * 算法（严格按需求）：
 *   1 忘记：repetition=0，interval=1，明天再见
 *   2 模糊：repetition 不变，interval = 原间隔 + 1（首次为 1）
 *   3 掌握：repetition+1；第 1 次 interval=1，第 2 次 =3，之后 = round(interval × 2.2)
 *   统一：due_date = 今天 + interval；repetition ≥ 4 判定为 mastered（脱离复习队列）
 *
 * ease_factor 本版不参与间隔计算（间隔走固定阶梯），只做「难度因子」留痕：
 * 忘记 −0.2、模糊 −0.05、掌握 +0.1，夹在 [1.3, 3.0]。将来若要接 SM-2 可直接启用。
 *
 * ⚠️ 自由复习模式（options.free，v75.1）：只累计 review_count 与 last_reviewed_at，
 *    **绝不**改写 state / interval_days / repetition / ease_factor / due_date。
 *    理由：自由复习是"今天没到期，我想随便温习一下"，若照常推进周期，
 *    用户刷一轮自由复习就会把整批卡片的艾宾浩斯排期全部打乱（等于架空算法）。
 *    返回值里的排期字段直接回读库中原值，前端据此显示"评分不计入周期"。
 *
 * @param {number} cardId
 * @param {1|2|3} rating
 * @param {{free?:boolean}} [options] free=true 时评分不计入艾宾浩斯周期
 * @returns {{id:number, rating:number, state:string, intervalDays:number, repetition:number, easeFactor:number, dueDate:string, free:boolean}}
 */
// ============================================================================
// v1.0：ts-fsrs 记忆调度引擎 + 老卡无损懒迁移（保持 3 档评分与 mastered 规则）
// ============================================================================
const FSRS_SCHEDULER = fsrs({
  enable_short_term: false,
  maximum_interval: 365,
  request_retention: 0.9
})

const FSRS_RATING_MAP = {
  1: FsrsRating.Again,
  2: FsrsRating.Hard,
  3: FsrsRating.Good
}

/** 将 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss 解析为本地 Date；非法时回退 fallback */
export function parseFsrsDate(raw, fallback = null) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw
  const s = String(raw || '').trim()
  if (!s) return fallback
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/)
  if (m) {
    const dt = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      m[4] != null ? Number(m[4]) : 0,
      m[5] != null ? Number(m[5]) : 0,
      m[6] != null ? Number(m[6]) : 0
    )
    if (!Number.isNaN(dt.getTime())) return dt
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? fallback : d
}

/** Date → YYYY-MM-DD HH:mm:ss 本地时间戳字符串 */
function formatFsrsStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 从 review_cards 表行构造 ts-fsrs Card 对象（支持 160+ 存量老卡无损懒迁移）：
 *   ① 已有 fsrs_stability → 直接还原 FSRS 8 列状态；
 *   ② 新卡（state==='new' 或 review_count===0）→ createEmptyCard(nowDate)；
 *   ③ 存量老卡（fsrs_stability == null 且 review_count > 0）→ 平滑映射为 State.Review，绝不清零、绝不集中到期。
 */
export function buildFsrsCardFromRow(card, nowDate = new Date()) {
  const now = parseFsrsDate(nowDate, new Date())
  if (card && card.fsrs_stability != null && card.fsrs_stability !== '' && Number.isFinite(Number(card.fsrs_stability))) {
    const due = parseFsrsDate(card.due_date, now)
    const scheduledDays = Math.max(0, Number(card.fsrs_scheduled_days) || Number(card.interval_days) || 0)
    const lastReview = parseFsrsDate(card.fsrs_last_review || card.last_reviewed_at, null) || undefined
    return {
      due,
      stability: Math.max(0, Number(card.fsrs_stability) || 0),
      difficulty: Math.min(10, Math.max(0, Number(card.fsrs_difficulty) || 0)),
      elapsed_days: Math.max(0, Number(card.fsrs_elapsed_days) || 0),
      scheduled_days: scheduledDays,
      learning_steps: 0,
      reps: Math.max(0, Number(card.fsrs_reps) || 0),
      lapses: Math.max(0, Number(card.fsrs_lapses) || 0),
      state: Number(card.fsrs_state) || 0,
      last_review: lastReview
    }
  }
  if (!card || card.state === 'new' || (Number(card.review_count) || 0) === 0) {
    return createEmptyCard(now)
  }
  const scheduledDays = Math.max(1, Number(card.interval_days) || 1)
  const stability = Math.max(0.5, Number(card.interval_days) || 1)
  const ease = Number(card.ease_factor) || 2.5
  const difficulty = Math.min(10, Math.max(1, 10 - (ease - 1.3) * (8 / 1.7)))
  const rep = Math.max(0, Number(card.repetition) || 0)
  const rc = Math.max(0, Number(card.review_count) || 0)
  const reps = Math.max(rep, rc)
  const lapses = Math.max(0, rc - rep)
  const due = parseFsrsDate(card.due_date, now)
  const lastReview =
    parseFsrsDate(card.last_reviewed_at, null) || new Date(due.getTime() - scheduledDays * 86400000)
  const elapsedDays = Math.max(0, Math.round((now.getTime() - lastReview.getTime()) / 86400000))
  return {
    due,
    stability,
    difficulty,
    elapsed_days: elapsedDays,
    scheduled_days: scheduledDays,
    learning_steps: 0,
    reps,
    lapses,
    state: FsrsState.Review,
    last_review: lastReview
  }
}

/** 预览某张卡在 1(忘记)/2(模糊)/3(掌握) 三档评分下的下次复习间隔天数 */
export function previewCardIntervals(card, nowDate = new Date()) {
  try {
    const now = parseFsrsDate(nowDate, new Date())
    const fsrsCard = buildFsrsCardFromRow(card, now)
    const out = FSRS_SCHEDULER.repeat(fsrsCard, now)
    return {
      1: Math.min(365, Math.max(1, Math.round(Number(out[FsrsRating.Again]?.card?.scheduled_days) || 1))),
      2: Math.min(365, Math.max(1, Math.round(Number(out[FsrsRating.Hard]?.card?.scheduled_days) || 1))),
      3: Math.min(365, Math.max(1, Math.round(Number(out[FsrsRating.Good]?.card?.scheduled_days) || 1)))
    }
  } catch {
    return { 1: 1, 2: 2, 3: 3 }
  }
}

/**
 * FSRS 统一状态推进纯函数（到期评分与 iPad 离线日志回放共用）：
 *   - 容错归一 rating ∈ {1, 2, 3}
 *   - 调用 ts-fsrs 计算下一次 stability / difficulty / scheduled_days / reps / lapses / state
 *   - 同步产出兼容列（interval_days [1,365]、due_date、repetition、repetition>=4→mastered、ease_factor 留痕）
 */
function computeFsrsNextState(card, rating, nowDate = new Date(), baseDateStr = '') {
  const r = Math.min(3, Math.max(1, Number(rating) || 1))
  const now = parseFsrsDate(nowDate, new Date())
  const baseDay = String(baseDateStr || reviewTodayStr(now)).slice(0, 10)
  const fsrsCard = buildFsrsCardFromRow(card, now)
  const rec = FSRS_SCHEDULER.repeat(fsrsCard, now)[FSRS_RATING_MAP[r]]
  const nextCard = rec.card
  const interval = Math.min(365, Math.max(1, Math.round(Number(nextCard.scheduled_days) || 1)))
  const due = reviewAddDays(baseDay, interval)

  let repetition = Number(card.repetition) || 0
  let ease = Number(card.ease_factor) || 2.5
  if (r === 1) {
    repetition = 0
    ease = Math.max(1.3, ease - 0.2)
  } else if (r === 2) {
    ease = Math.max(1.3, ease - 0.05)
  } else {
    repetition += 1
    ease = Math.min(3.0, ease + 0.1)
  }
  const state = repetition >= 4 ? 'mastered' : 'review'
  const rawElapsed =
    rec.log && rec.log.elapsed_days != null
      ? Number(rec.log.elapsed_days)
      : fsrsCard.last_review
        ? (now.getTime() - fsrsCard.last_review.getTime()) / 86400000
        : 0
  const fsrsElapsedDays = Math.max(0, Math.round(rawElapsed || 0))
  return {
    rating: r,
    interval,
    repetition,
    ease,
    state,
    due,
    fsrsStability: Number(nextCard.stability) || 0,
    fsrsDifficulty: Number(nextCard.difficulty) || 0,
    fsrsElapsedDays,
    fsrsScheduledDays: interval,
    fsrsReps: Math.max(0, Number(nextCard.reps) || 0),
    fsrsLapses: Math.max(0, Number(nextCard.lapses) || 0),
    fsrsState: Number(nextCard.state) || 0,
    fsrsLastReview: formatFsrsStamp(now)
  }
}

export function reviewCard(cardId, rating, options = {}) {
  const id = Number(cardId)
  const r = Math.min(3, Math.max(1, Number(rating) || 1))
  const free = options && options.free === true
  const card = db.prepare('SELECT * FROM review_cards WHERE id = ?').get(id)
  if (!card) throw new Error('复习卡片不存在（可能记录已被删除）')

  // 自由复习：只留痕，绝不改写任何排期或 fsrs_* 列
  if (free) {
    db.prepare(`UPDATE review_cards
                SET last_reviewed_at = datetime('now','localtime'),
                    review_count = review_count + 1,
                    updated_at = datetime('now','localtime')
                WHERE id = ?`)
      .run(id)
    bumpDataVersion()
    reviewLog('自由复习', id, 'rating=' + r, '（不改排期）')
    return {
      id,
      rating: r,
      state: card.state,
      intervalDays: Number(card.interval_days) || 0,
      repetition: Number(card.repetition) || 0,
      easeFactor: Number(card.ease_factor) || 2.5,
      dueDate: card.due_date,
      free: true
    }
  }

  const today = options && options.today ? String(options.today).slice(0, 10) : reviewTodayStr()
  const nowDate = options && options.today ? parseFsrsDate(today, new Date()) : new Date()
  const st = computeFsrsNextState(card, r, nowDate, today)

  db.prepare(`UPDATE review_cards
              SET state = ?, interval_days = ?, repetition = ?, ease_factor = ?,
                  due_date = ?, last_reviewed_at = datetime('now','localtime'),
                  review_count = review_count + 1, updated_at = datetime('now','localtime'),
                  fsrs_stability = ?, fsrs_difficulty = ?, fsrs_elapsed_days = ?,
                  fsrs_scheduled_days = ?, fsrs_reps = ?, fsrs_lapses = ?,
                  fsrs_state = ?, fsrs_last_review = ?
              WHERE id = ?`)
    .run(
      st.state, st.interval, st.repetition, st.ease, st.due,
      st.fsrsStability, st.fsrsDifficulty, st.fsrsElapsedDays,
      st.fsrsScheduledDays, st.fsrsReps, st.fsrsLapses,
      st.fsrsState, st.fsrsLastReview, id
    )

  bumpDataVersion()
  reviewLog('FSRS评分', id, 'rating=' + r, '→ rep=' + st.repetition, 'S=' + st.fsrsStability.toFixed(2), 'interval=' + st.interval, 'due=' + st.due)
  return {
    id,
    rating: st.rating,
    state: st.state,
    intervalDays: st.interval,
    repetition: st.repetition,
    easeFactor: st.ease,
    dueDate: st.due,
    fsrsStability: st.fsrsStability,
    fsrsDifficulty: st.fsrsDifficulty,
    free: false
  }
}

/**
 * v76.95：离线随身复习包的数据源 —— 一次性取出「可复习卡片 + 关联图片文件名」。
 *
 * 与 getDueReviewCards 的区别：**不按 due_date 过滤**，把全部未掌握、未挂起的卡片
 * 都带上（出游 7 天里每天都要能把同一批卡再刷一遍），并把 category / tag / 图片清单
 * 一并返回，主进程据此压图并内嵌成单文件 HTML。
 *
 * @returns {{cards:Array, generatedAt:string}}
 */
export function listOfflineReviewCards() {
  const rows = db
    .prepare(`SELECT c.id, c.record_id, c.state, c.interval_days, c.repetition, c.ease_factor,
                     c.due_date, c.review_count, r.record_date, r.content, r.summary,
                     r.manual_category, r.manual_tag
              FROM review_cards c JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = ''
                AND ${NON_AI_PROMPT_RECORD_SQL}
                AND c.state != 'mastered' AND c.suspended = 0
              ORDER BY c.due_date ASC, c.id ASC`)
    .all()

  const ids = [...new Set(rows.map((r) => r.record_id).filter((id) => id != null))]
  const ptMetaStmt = db.prepare(
    'SELECT category, tag FROM points WHERE record_id = ? ORDER BY sort_order ASC, id ASC'
  )
  const ptMetaMap = new Map()
  for (const rid of ids) {
    let ptCat = ''
    let ptTag = ''
    for (const p of ptMetaStmt.all(rid)) {
      if (!ptCat && String(p.category || '').trim()) ptCat = String(p.category).trim()
      if (!ptTag && String(p.tag || '').trim()) ptTag = String(p.tag).trim()
      if (ptCat && ptTag) break
    }
    ptMetaMap.set(rid, { ptCat, ptTag })
  }
  const imgStmt = db.prepare('SELECT filename FROM record_images WHERE record_id = ? ORDER BY sort_order, id')
  const cards = rows.map((r) => {
    const pt = ptMetaMap.get(r.record_id) || { ptCat: '', ptTag: '' }
    return {
      id: r.id,
      recordId: r.record_id,
      recordDate: r.record_date || '',
      content: String(r.content || ''),
      summary: String(r.summary || ''),
      category: String(r.manual_category || pt.ptCat || '').trim(),
      // v76.95.9：同义标签归一到规范名；v1.0 同步兜底 points.tag 与桌面记忆复习对齐
      tag: canonicalTag(r.manual_tag || pt.ptTag),
    reviewCount: Number(r.review_count) || 0,
    intervalDays: Number(r.interval_days) || 0,
    repetition: Number(r.repetition) || 0,
    easeFactor: Number(r.ease_factor) || 2.5,
      dueDate: r.due_date || '',
      images: imgStmt.all(r.record_id).map((x) => x.filename)
    }
  })
  return { cards, generatedAt: new Date().toISOString() }
}

/** 离线回放兼容包装：直接委托给 ts-fsrs 的 computeFsrsNextState */
function applyRatingToState(card, rating, nowDate = new Date(), baseDateStr = '') {
  return computeFsrsNextState(card, rating, nowDate, baseDateStr)
}

/** 把 'YYYY-MM-DD HH:mm:ss' / ISO 串统一成 { dateStr, stamp }；非法返回 null */
function normalizeStudiedAt(v) {
  const raw = String(v || '').trim()
  if (!raw) return null
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/)
  if (!m) return null
  const dateStr = `${m[1]}-${m[2]}-${m[3]}`
  const stamp = `${dateStr} ${m[4] || '12'}:${m[5] || '00'}:${m[6] || '00'}`
  return { dateStr, stamp }
}

/**
 * v76.95：导入离线随身复习包的进度（跨天真实日期回放 + 幂等）。
 *
 * ⛔ 为什么不能直接调 reviewCard()：它固定用 `reviewTodayStr()` 当基准日，
 *    7 天的评分一次性补录会全部按"归来当天"重算，interval 被反复 ×2.2 撑爆，
 *    且中间几天的「忘记」被压缩成一天 —— 排期彻底失真。
 *    这里按 studiedAt 排序，逐条以**当时那天**为基准推进状态机。
 *
 * @param {Array<{cardId:number,rating:number,action?:string,studiedAt:string,clientSeq?:string}>} logs
 * @returns {{applied:number,skipped:number,unknown:number,suspended:number,cards:number,firstDate:string,lastDate:string}}
 */
export function importOfflineReviewHistory(logs) {
  const list = Array.isArray(logs) ? logs.slice() : []
  const out = { applied: 0, skipped: 0, unknown: 0, suspended: 0, cards: 0, firstDate: '', lastDate: '' }
  if (!list.length) return out

  const norm = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') { out.skipped++; continue }
    const cardId = Number(raw.cardId || raw.id || 0)
    const when = normalizeStudiedAt(raw.studiedAt || raw.studied_at || raw.at)
    if (!cardId || !when) { out.skipped++; continue }
    const action = String(raw.action || 'rate') === 'suspend' ? 'suspend' : 'rate'
    const rating = action === 'suspend' ? 0 : Math.min(3, Math.max(1, Number(raw.rating) || 1))
    const seq = String(raw.clientSeq || raw.seq || `${cardId}|${action}|${rating}|${when.stamp}`)
    norm.push({ cardId, action, rating, when, seq })
  }
  // 按真实学习时间升序回放（乱序上传也必须得到同一条时间线）
  norm.sort((a, b) => (a.when.stamp < b.when.stamp ? -1 : a.when.stamp > b.when.stamp ? 1 : 0))

  const touched = new Set()
  const apply = db.transaction(() => {
    for (const it of norm) {
      if (db.prepare('SELECT 1 AS x FROM offline_review_logs WHERE id = ?').get(it.seq)) { out.skipped++; continue }
      const card = db.prepare('SELECT * FROM review_cards WHERE id = ?').get(it.cardId)
      if (!card) { out.unknown++; continue }

      if (it.action === 'suspend') {
        db.prepare(`UPDATE review_cards SET suspended = 1, suspended_at = ?,
                    last_reviewed_at = ?, updated_at = datetime('now','localtime') WHERE id = ?`)
          .run(it.when.stamp, it.when.stamp, it.cardId)
        out.suspended++
      } else {
        const studiedDate = parseFsrsDate(it.when.stamp, new Date())
        const st = computeFsrsNextState(card, it.rating, studiedDate, it.when.dateStr)
        db.prepare(`UPDATE review_cards
                    SET state = ?, interval_days = ?, repetition = ?, ease_factor = ?,
                        due_date = ?, last_reviewed_at = ?,
                        review_count = review_count + 1, updated_at = datetime('now','localtime'),
                        fsrs_stability = ?, fsrs_difficulty = ?, fsrs_elapsed_days = ?,
                        fsrs_scheduled_days = ?, fsrs_reps = ?, fsrs_lapses = ?,
                        fsrs_state = ?, fsrs_last_review = ?
                    WHERE id = ?`)
          .run(
            st.state, st.interval, st.repetition, st.ease, st.due, it.when.stamp,
            st.fsrsStability, st.fsrsDifficulty, st.fsrsElapsedDays,
            st.fsrsScheduledDays, st.fsrsReps, st.fsrsLapses,
            st.fsrsState, it.when.stamp, it.cardId
          )
      }

      db.prepare('INSERT INTO offline_review_logs (id, card_id, rating, action, studied_at) VALUES (?,?,?,?,?)')
        .run(it.seq, it.cardId, it.rating, it.action, it.when.stamp)
      out.applied++
      touched.add(it.cardId)
      if (!out.firstDate || it.when.dateStr < out.firstDate) out.firstDate = it.when.dateStr
      if (!out.lastDate || it.when.dateStr > out.lastDate) out.lastDate = it.when.dateStr
    }
  })
  apply()
  out.cards = touched.size
  bumpDataVersion()
  return out
}

/**
 * 顶部极简状态条用的统计。
 * v76.28：due / nextDueDate 排除已挂起卡片（挂起 = 不进复习流，自然也不该出现在「待复习」与「下一批」里）；
 *         total 仍是**全表总数**（含挂起与已掌握），另单独返回 suspended 计数供管理列表显示。
 * @param {string} [targetDate] YYYY-MM-DD，缺省今天
 * @returns {{today:string, due:number, mastered:number, total:number, reviewed:number, nextDueDate:string, suspended:number}}
 */
export function getReviewStats(targetDate) {
  const today = String(targetDate || reviewTodayStr()).slice(0, 10)
  // v76.42：复习统计全部 JOIN records 并排除软删除记录 —— 否则「今日待复习」
  // 会继续把已在回收站的卡片算进去，与列表里根本看不到它自相矛盾。
  const LIVE_CARD = `FROM review_cards c JOIN records r ON r.id = c.record_id
                     WHERE COALESCE(r.deleted_at, '') = ''
                       AND ${NON_AI_PROMPT_RECORD_SQL}`
  const due = db
    .prepare(`SELECT COUNT(*) AS n ${LIVE_CARD} AND c.state != 'mastered' AND c.suspended = 0 AND c.due_date <= ?`)
    .get(today).n
  const mastered = db.prepare(`SELECT COUNT(*) AS n ${LIVE_CARD} AND c.state = 'mastered'`).get().n
  const total = db.prepare(`SELECT COUNT(*) AS n ${LIVE_CARD}`).get().n
  const suspended = db.prepare(`SELECT COUNT(*) AS n ${LIVE_CARD} AND c.suspended = 1`).get().n
  // v76.8 修正「reviewed」口径：原来是 total - due，把「未到期但从未复习过」的
  // 新卡也算成已复习。改成「至少复习过一次」的卡数（last_reviewed_at 非空）。
  const reviewedOnce = db
    .prepare(`SELECT COUNT(*) AS n ${LIVE_CARD} AND c.last_reviewed_at IS NOT NULL`)
    .get().n
  const next = db
    .prepare(`SELECT MIN(c.due_date) AS d ${LIVE_CARD} AND c.state != 'mastered' AND c.suspended = 0 AND c.due_date > ?`)
    .get(today).d
  return {
    today,
    due: Number(due) || 0,
    mastered: Number(mastered) || 0,
    total: Number(total) || 0,
    reviewed: Number(reviewedOnce) || 0,
    nextDueDate: next || '',
    suspended: Number(suspended) || 0
  }
}

/**
 * v76.95.9：同义标签别名表（小写精确匹配 → 规范名）。
 *
 * ⛔ 只用「完全相等」匹配，绝不做包含匹配 —— 否则 `Linux运维` 会被并进 `Linux`。
 * ⛔ 刻意不并 `数据库`/`容器`/`运维技术` 这类上位概念：它们混着多个主题，并了会串味。
 */
const TAG_ALIAS = new Map()

/** 把任意写法归一到规范标签名；空值原样返回空串（调用方自行兜「未分类」） */
export function canonicalTag(name) {
  const s = String(name == null ? '' : name).trim()
  if (!s) return ''
  return TAG_ALIAS.get(s.toLowerCase()) || s
}

/**
 * v76.95.9：存量标签归一（幂等）。
 *
 * 只改「与规范名不同」的行：records.manual_tag / points.tag；
 * tags 字典里若规范名不存在则把别名行改名过去，存在则**保留**别名行（preset 不乱删）。
 * 返回受影响日期，调用方负责把这些日子的 Markdown 镜像重导。
 *
 * @returns {{dates:string[], records:number, points:number, tags:number, changed:boolean}}
 */
export function normalizeTagAliases() {
  const dates = new Set()
  const stat = { records: 0, points: 0, tags: 0 }
  const tx = db.transaction(() => {
    const recs = db
      .prepare(`SELECT id, record_date, manual_tag FROM records
                WHERE COALESCE(deleted_at, '') = '' AND COALESCE(TRIM(manual_tag), '') <> ''`)
      .all()
    // ⛔ records 表没有 updated_at 列（只有 created_at）—— 写了会整段抛错、迁移永远不落库
    const updRec = db.prepare('UPDATE records SET manual_tag = ? WHERE id = ?')
    for (const r of recs) {
      const to = canonicalTag(r.manual_tag)
      if (!to || to === String(r.manual_tag).trim()) continue
      updRec.run(to, r.id)
      stat.records++
      if (r.record_date) dates.add(String(r.record_date).slice(0, 10))
    }

    const pts = db
      .prepare(`SELECT p.id, p.tag, r.record_date
                FROM points p JOIN records r ON r.id = p.record_id
                WHERE COALESCE(r.deleted_at, '') = '' AND COALESCE(TRIM(p.tag), '') <> ''`)
      .all()
    const updPt = db.prepare('UPDATE points SET tag = ? WHERE id = ?')
    for (const p of pts) {
      const to = canonicalTag(p.tag)
      if (!to || to === String(p.tag).trim()) continue
      updPt.run(to, p.id)
      stat.points++
      if (p.record_date) dates.add(String(p.record_date).slice(0, 10))
    }

    for (const [from, to] of TAG_ALIAS) {
      const row = db.prepare('SELECT name FROM tags WHERE lower(name) = ?').get(from)
      if (!row) continue
      if (row.name === to) continue
      const exists = db.prepare('SELECT 1 FROM tags WHERE name = ?').get(to)
      if (exists) {
        // v1.0：目标规范名已存在且旧别名已无任何活跃/历史记录引用时，清理 0 引用空壳标签
        const refRec = db.prepare('SELECT 1 FROM records WHERE TRIM(manual_tag) = ? LIMIT 1').get(row.name)
        const refPt = db.prepare('SELECT 1 FROM points WHERE TRIM(tag) = ? LIMIT 1').get(row.name)
        if (!refRec && !refPt) {
          db.prepare('DELETE FROM tags WHERE name = ?').run(row.name)
          db.prepare("DELETE FROM meta_usage WHERE kind = 'tag' AND name = ?").run(row.name)
          stat.tags++
        }
        continue
      }
      db.prepare('UPDATE tags SET name = ? WHERE name = ?').run(to, row.name)
      stat.tags++
    }
  })
  tx()
  const changed = stat.records + stat.points + stat.tags > 0
  if (changed) bumpDataVersion()
  return { dates: [...dates], records: stat.records, points: stat.points, tags: stat.tags, changed }
}

/**
 * 按分类聚合的复习统计（v76.95.9：标签先归一再合并；新增 ratedToday）。
 *
 * · `due`        = 今天到期且未掌握的活跃卡（标签括号里显示的就是它）
 * · `ratedToday` = 今天已经评过的卡（用于进度条 `ratedToday / (due + ratedToday)`）
 * · `total`      = 该分类全部活跃卡（含已掌握）
 *
 * ⛔ 同日重复评同一张卡只会记 1 次（last_reviewed_at 是覆盖式），这正是进度条要的口径。
 *
 * @param {string} [targetDate] 目标日期（缺省今天）
 * @returns {Array<{tag:string,total:number,due:number,mastered:number,ratedToday:number}>}
 */
export function getReviewTagStats(targetDate) {
  const today = String(targetDate || reviewTodayStr()).slice(0, 10)
  const TAG = REVIEW_RESOLVED_TAG_SQL
  const rows = db
    .prepare(`SELECT ${TAG} AS tag,
                     COUNT(*) AS total,
                     SUM(CASE WHEN c.state != 'mastered' AND c.due_date <= ? THEN 1 ELSE 0 END) AS due,
                     SUM(CASE WHEN c.state = 'mastered' THEN 1 ELSE 0 END) AS mastered,
                     SUM(CASE WHEN COALESCE(c.last_reviewed_at, '') <> '' AND date(c.last_reviewed_at) = ? THEN 1 ELSE 0 END) AS ratedToday
              FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = '' AND c.suspended = 0
                AND ${NON_AI_PROMPT_RECORD_SQL}
              GROUP BY tag
              ORDER BY total DESC, tag ASC`)
    .all(today, today)
  // 别名合流 + v1.0 大小写不敏感归并：覆盖所有自定义混写标签，展示名优先高频且含大写写法
  const byLow = new Map()
  for (const r of rows) {
    const tag = canonicalTag(r.tag) || '未分类'
    const low = tag.toLowerCase()
    let cur = byLow.get(low)
    if (!cur) {
      cur = { tag, total: 0, due: 0, mastered: 0, ratedToday: 0, variants: new Map() }
      byLow.set(low, cur)
    }
    const tot = Number(r.total) || 0
    cur.total += tot
    cur.due += Number(r.due) || 0
    cur.mastered += Number(r.mastered) || 0
    cur.ratedToday += Number(r.ratedToday) || 0
    cur.variants.set(tag, (cur.variants.get(tag) || 0) + tot)
  }
  const result = []
  for (const cur of byLow.values()) {
    let best = cur.tag
    let bestC = -1
    let bestUpper = false
    for (const [name, c] of cur.variants.entries()) {
      const hasUpper = /[A-Z]/.test(name)
      if (
        c > bestC ||
        (c === bestC && hasUpper && !bestUpper) ||
        (c === bestC && hasUpper === bestUpper && name.localeCompare(best, 'zh-Hans-CN') < 0)
      ) {
        best = name
        bestC = c
        bestUpper = hasUpper
      }
    }
    result.push({ tag: best, total: cur.total, due: cur.due, mastered: cur.mastered, ratedToday: cur.ratedToday })
  }
  return result.sort((a, b) => (b.total - a.total) || a.tag.localeCompare(b.tag, 'zh-Hans-CN'))
}

/**
 * v76.28：复习卡「软挂起 / 恢复复习」。
 *
 * 「不再复习」（suspend=true）把卡片标记为 suspended=1：立即从每日队列与自由复习中消失，
 * 但**卡片与全部复习历史原样保留**（interval / repetition / due_date / review_count 都不动），
 * 所以「恢复复习」是一次真正的原样复活，而不是重新开始。
 *
 * 幂等：重复挂起 / 重复恢复都只是覆盖同一个值，不会产生副作用（可安全重放）。
 * 已挂起的卡片重新评分不会发生 —— 它已经不在任何队列里了。
 *
 * @param {number} cardId
 * @param {boolean} [suspend] true=挂起（缺省），false=恢复复习
 * @returns {{id:number, suspended:boolean, suspendedAt:string}}
 * @throws 卡片不存在时抛错（与 reviewCard 一致，便于渲染层提示「记录可能已被删除」）
 */
export function setReviewCardSuspended(cardId, suspend = true) {
  const id = Number(cardId)
  const card = db.prepare('SELECT id, suspended, suspended_at FROM review_cards WHERE id = ?').get(id)
  if (!card) throw new Error('复习卡片不存在（可能记录已被删除）')
  const on = suspend !== false
  const at = on ? new Date().toISOString() : ''
  db.prepare(`UPDATE review_cards
              SET suspended = ?, suspended_at = ?, updated_at = datetime('now','localtime')
              WHERE id = ?`)
    .run(on ? 1 : 0, at, id)
  bumpDataVersion()
  reviewLog(on ? '挂起卡片' : '恢复复习', id)
  return { id, suspended: on, suspendedAt: at }
}

/**
 * v76.28：列出已挂起的卡片（供「已挂起」管理列表展示 + 提供「恢复复习」入口）。
 *
 * 只返回挂起卡，且**按挂起时间倒序**（最近挂起的在最上面，符合「我刚点了不再复习，想撤回」的心理）。
 * 复用与复习队列相同的字段契约（REVIEW_CARD_COLUMNS / mapReviewRows），
 * 前端可以拿同一套渲染函数画卡片摘要，无需第二套数据形状。
 *
 * @returns {Array<object>} 卡片数组
 */
export function listSuspendedReviewCards() {
  const rows = db
    .prepare(`SELECT ${REVIEW_CARD_COLUMNS}
              FROM review_cards c
              JOIN records r ON r.id = c.record_id
              WHERE COALESCE(r.deleted_at, '') = '' AND c.suspended = 1
                AND ${NON_AI_PROMPT_RECORD_SQL}
              ORDER BY c.suspended_at DESC, c.id DESC`)
    .all()
  return mapReviewRows(rows)
}

/**
 * 显式清理某条记录对应的复习卡。
 * 表上已经有 ON DELETE CASCADE，正常删除记录时数据库会自动级联；
 * 这里额外提供显式入口，用于「不依赖外键 pragma 也能保证一致」的双保险场景。
 * @returns {number} 清理掉的卡片数
 */
export function deleteReviewCardByRecord(recordId) {
  const info = db.prepare('DELETE FROM review_cards WHERE record_id = ?').run(Number(recordId))
  return Number(info.changes) || 0
}

/**
 * 解析批量导入文本（纯规则字符串解析，无任何 AI/网络参与）：
 * 以 ---CARD--- 开行分卡，---END--- 结行（可省略）；字段行前缀：分类: / 标题: / 摘要: / 详情:
 * 详情: 后的同段多行文本（到下一个字段行或卡尾）都算详情。
 * @returns {{category,title,summary,detail,warns:string[]}[]} 每张卡带 warns 缺字段提示
 */
export function parseMemoryImportText(text) {
  const src = String(text || '').replace(/\r\n/g, '\n')
  const chunks = src.split(/^\s*---CARD---\s*$/m).slice(1)
  const out = []
  for (const chunk of chunks) {
    const body = chunk.split(/^\s*---END---\s*$/m)[0]
    const lines = body.split('\n')
    const card = { category: '', title: '', summary: '', detail: '', warns: [] }
    let detailLines = null
    for (const line of lines) {
      const m = line.match(/^\s*(分类|标题|摘要|详情)\s*[:：]\s*(.*)$/)
      if (m) {
        detailLines = null
        const key = m[1]
        const val = m[2].trim()
        if (key === '分类') card.category = val
        else if (key === '标题') card.title = val
        else if (key === '摘要') card.summary = val
        else if (key === '详情') {
          detailLines = [val]
          card.detail = val // 起始行内容（后续行在循环末尾合并）
        }
      } else if (detailLines && line.trim()) {
        detailLines.push(line)
      }
    }
    // 详情多行合并（详情: 后续行）
    if (detailLines && detailLines.length > 1) card.detail = detailLines.join('\n')
    card.category = card.category.slice(0, 50)
    card.title = card.title.slice(0, 200)
    card.summary = card.summary.slice(0, 500)
    card.detail = card.detail.slice(0, 20000)
    if (!card.title) card.warns.push('缺少标题')
    if (!card.summary) card.warns.push('缺少摘要（允许空值导入）')
    if (!card.detail) card.warns.push('缺少详情（允许空值导入）')
    out.push(card)
  }
  return out
}

// ---- 默认演示记忆卡片（空表时自动导入一次，用户可自由编辑或删除） ----
const MEMORY_SEED_TEXT = `---CARD---
分类: 主题
标题: 学习与复盘偏好
摘要: 可在「设置 → 个人记忆」中自由编辑或导入你的学习背景
详情: 偏好结构化要点与清晰的图文/代码示例
遇到抽象概念时，结合思维导图与费曼输出加深理解
通过 FSRS 间隔重复定期巩固核心知识点
---END---
---CARD---
分类: 主题
标题: 工具使用提示
摘要: StudyReviewTool 核心工作流速览
详情: 每日复盘支持自由记录、AI 自动提炼与三布局思维导图可视化
记忆复习内置 FSRS 调度算法，并支持导出单文件随身离线复习包
支持单向增量同步至本地 Obsidian 知识库，全部数据本地优先存储
---END---`

/**
 * 空表时把内置测试卡片正式导入（走与手动导入完全相同的解析逻辑）。
 * 只在 memory_cards 为空时执行一次，之后用户增删改都不再触碰。
 */
export function seedMemoryCardsIfEmpty() {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM memory_cards').get()
  if (n > 0) return 0
  const cards = parseMemoryImportText(MEMORY_SEED_TEXT).filter((c) => c.title)
  if (cards.length === 0) return 0
  insertMemoryCards(cards)
  return cards.length
}

// ---- 「给克劳德的说明」长文本记忆（settings.claude_instructions）----
// v36：Claude 原生「Instructions for Claude」区的持久化内容。仅本地存储，
// 绝不注入任何 AI 调用（红线）。settings 里没有该 key 时（首次启动/换库）填入默认原文。
const CLAUDE_INSTRUCTIONS_DEFAULT = `**Learning & Review Preferences**

- Prefer concise, structured explanations with clear headings and bullet points.
- Use concrete examples, diagrams, or code snippets when explaining concepts.
- Highlight key takeaways, common pitfalls, and actionable next steps during daily/weekly reviews.
- Feel free to customize this profile in Settings -> Personal Memory (stored locally only).`

/** settings 无 claude_instructions 时填入默认长记忆原文（已有则绝不覆盖用户编辑） */
export function seedClaudeInstructionsIfMissing() {
  const existing = getSetting('claude_instructions')
  if (existing != null && existing !== '') return 0
  setSetting('claude_instructions', CLAUDE_INSTRUCTIONS_DEFAULT)
  return 1
}
