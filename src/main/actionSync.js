// ============================================================================
// actionSync.js —— 行动建议增量同步（运行在主进程）
// ----------------------------------------------------------------------------
// 「历史回顾 → 行动建议」的同步编排：差异计算 + 四分支（FULL / REVISE / 仅删除 / 无操作）。
// 只依赖 db.js / ai.js / node:crypto（不依赖 electron），便于在 Node 环境直接验证。
// index.js 的 IPC 处理器（action:sync）只是本模块的薄封装。
//
// 核心原则：
//   · 同步最小单位 = 日期（record_date），同一天多条记录聚合为一个单元（D1）
//   · 首次生成走 FULL（全周期一次 API），之后只有变化日期走 REVISE（D5/D6）
//   · 删除日期不调 API，本地按 sources 精确清理（D7）
//   · done 保留规则：module + 文本完全一致 → 沿用旧 done（D9）
//   · 周 / 月 / 年各自独立维护同步状态，互不共享（D4）
// ============================================================================

import crypto from 'node:crypto'
import {
  getRangeRecordRows,
  getActionSyncStates,
  writeActionSyncStates,
  deleteActionSyncStatesForDates,
  pruneActionItemsByDates,
  getActionSuggestion,
  saveActionSuggestion
} from './db.js'
import { generateActionSuggestions, generateActionSuggestionsRevise, ACTION_INPUT_FIELD } from './ai.js'

/** REVISE 单批最大日期数（D12：变化日期 > 15 个时分批顺序调用，每批成功即落库） */
const ACTION_REVISE_BATCH_DAYS = 15

/**
 * 把区间内记录按日期聚合：date → {hash 内容指纹, text AI输入块}
 * - hash：当天所有记录按 id 升序，拼接 content+summary 后的 SHA-256（D2，与 AI 输入字段选择无关）
 * - text：【YYYY-MM-DD】+ 当天内容（同天 \n 拼接），内容字段由 ACTION_INPUT_FIELD 决定（D3）
 * （export：Claude 手动通道的 action:prepareClaude 复用同一套内容组装）
 */
function isExcludedActionRecord(r) {
  if (!r) return false
  if (String(r.manual_category || r.category || '').trim() === 'AI提示词') return true
  if (String(r.manual_tag || r.tag || '').trim() === 'AI提示词') return true
  if (Array.isArray(r.points)) {
    for (const p of r.points) {
      if (p && (String(p.category || '').trim() === 'AI提示词' || String(p.tag || '').trim() === 'AI提示词')) {
        return true
      }
    }
  }
  return false
}

export function buildActionSourceData(rows) {
  const byDate = new Map()
  for (const r of rows) {
    if (isExcludedActionRecord(r)) continue
    if (!byDate.has(r.record_date)) byDate.set(r.record_date, { contents: [], hashParts: [] })
    const entry = byDate.get(r.record_date)
    const field = ACTION_INPUT_FIELD === 'summary_or_content'
      ? (String(r.summary || '').trim() || String(r.content || ''))
      : String(r.content || '')
    entry.contents.push(field)
    entry.hashParts.push(`${r.id}\u0001${String(r.content || '')}\u0001${String(r.summary || '')}`)
  }
  const map = new Map()
  for (const [date, e] of byDate) {
    map.set(date, {
      hash: crypto.createHash('sha256').update(e.hashParts.join('\n'), 'utf8').digest('hex'),
      text: `【${date}】\n${e.contents.join('\n')}`
    })
  }
  return map
}

/** FULL 模式输入：全周期聚合文本（日期升序 = 旧→新），格式与旧版 buildHistoryAggText 一致
 *  （export：Claude 手动通道复用） */
export function buildFullAggText(sourceData) {
  return [...sourceData.keys()].sort().map((d) => sourceData.get(d).text).join('\n\n')
}

/** 把已有建议拍平成 [{module, text, sources}]（REVISE 输入第一段 / 解析兜底用） */
function flattenActionItems(suggestion) {
  if (!suggestion) return []
  const out = []
  for (const mod of ['action', 'pitfall', 'question']) {
    for (const it of (suggestion.modules?.[mod] || [])) {
      out.push({ module: mod, text: it.text, sources: Array.isArray(it.sources) ? it.sources : [] })
    }
  }
  return out
}

/** REVISE 模式输入：两段式——【当前已有行动建议】+【本次新增或修改的日期内容】 */
function buildReviseInput(existingItems, batchDates, sourceData) {
  const lines = ['【当前已有行动建议】']
  const modKey = { action: 'actions', pitfall: 'pitfalls', question: 'questions' }
  for (const mod of ['action', 'pitfall', 'question']) {
    lines.push(`${modKey[mod]}:`)
    const items = existingItems.filter((it) => it.module === mod)
    if (items.length === 0) lines.push('（空）')
    for (const it of items) {
      const src = it.sources.length ? it.sources.join(', ') : '未知'
      lines.push(`- ${it.text} (来源: ${src})`)
    }
  }
  lines.push('', '【本次新增或修改的日期内容】')
  for (const d of batchDates) lines.push(sourceData.get(d).text)
  return lines.join('\n')
}

/**
 * REVISE 解析层兜底：AI 返回里找不到、且来源与本次变化日期无交集的旧条目 → 按原文保留
 * （防止 AI 擅自改写旧建议导致用户勾选状态丢失；来源未知的旧条目同样受保护）
 */
function applyReviseFallback(existingItems, batchDates, aiLists) {
  const batchSet = new Set(batchDates)
  const result = {}
  for (const mod of ['action', 'pitfall', 'question']) {
    const returned = Array.isArray(aiLists[mod]) ? aiLists[mod] : []
    const texts = new Set(returned.map((it) => it.text))
    const rescued = []
    for (const old of existingItems.filter((it) => it.module === mod)) {
      const oldSources = Array.isArray(old.sources) ? old.sources : []
      const unrelated = !oldSources.some((d) => batchSet.has(d))
      if (unrelated && !texts.has(old.text)) rescued.push({ text: old.text, sources: oldSources })
    }
    result[mod] = [...returned, ...rescued]
  }
  return result
}

/**
 * 行动建议增量同步主入口。
 * @param {{periodType:string, startDate:string, endDate:string, force?:boolean, onRetry?:(attempt:number)=>void}} p
 * @returns {Promise<{mode:'full'|'revise'|'delete_only'|'noop'|'bootstrap', changedDates:string[], failedDates:string[], suggestions:object, providerName?:string, fellBack?:boolean, modelUsed?:string}>}
 */
export async function syncActionSuggestions({ periodType, startDate, endDate, force = false, onRetry = null }) {
  const type = String(periodType || '').trim()
  const start = String(startDate || '').trim()
  const end = String(endDate || '').trim()
  if (!['week', 'month', 'year'].includes(type)) throw new Error('周期类型不正确')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error('周期时间范围不正确')

  const rows = getRangeRecordRows(start, end)
  const sourceData = buildActionSourceData(rows)
  const currentDates = [...sourceData.keys()].sort()
  if (currentDates.length === 0) throw new Error('该周期内还没有可分析的内容')

  const suggestion = getActionSuggestion(type, start, end)
  let storedRows = getActionSyncStates(type, start, end)
  const log = (msg) => console.log(`[action:sync] ${msg}`)
  const statePairs = (dates) => dates.map((d) => [d, sourceData.get(d).hash])

  // ---- 分支 a：强制全量（Shift+点击），或该周期还没有任何建议 → FULL，全周期一次 API ----
  if (force || !suggestion) {
    const text = buildFullAggText(sourceData)
    log(`FULL period=${type} ${start}~${end} dates=${currentDates.length} chars=${text.length} force=${force}`)
    const ai = await generateActionSuggestions(text, onRetry)
    const saved = saveActionSuggestion({
      periodType: type, startDate: start, endDate: end,
      modules: { action: ai.actions, pitfall: ai.pitfalls, question: ai.questions }
    })
    writeActionSyncStates(type, start, end, statePairs(currentDates), 'synced')
    return { mode: 'full', changedDates: currentDates, failedDates: [], suggestions: saved, providerName: ai.providerName, fellBack: ai.fellBack, modelUsed: ai.modelUsed }
  }

  // ---- 分支 b：有建议但无同步状态（升级前的老数据）→ 引导 bootstrap：
  //      按当前数据为所有日期建立基线（status=synced），零 API；已有 items 的 sources 保持 "[]" ----
  let bootstrapped = false
  if (storedRows.length === 0) {
    writeActionSyncStates(type, start, end, statePairs(currentDates), 'synced')
    storedRows = getActionSyncStates(type, start, end)
    bootstrapped = true
    log(`BOOTSTRAP period=${type} ${start}~${end} dates=${currentDates.length} api=0`)
    // 引导后继续走差异判断：基线哈希=当前哈希 → 必然落到 NOOP
  }

  // ---- 差异计算：单位 = 日期 ----
  const storedMap = new Map(storedRows.map((r) => [r.record_date, r]))
  const added = []
  const modified = []
  const deleted = []
  for (const d of currentDates) {
    const s = storedMap.get(d)
    if (!s) added.push(d)
    else if (s.sync_status === 'pending' || s.source_hash !== sourceData.get(d).hash) modified.push(d)
  }
  for (const r of storedRows) {
    if (!sourceData.has(r.record_date)) deleted.push(r.record_date)
  }
  deleted.sort()

  // ---- 分支 c：无任何变化 → NOOP（不调 API、渲染层不提示）----
  if (added.length === 0 && modified.length === 0 && deleted.length === 0) {
    log(`${bootstrapped ? 'BOOTSTRAP done' : 'NOOP'} period=${type} ${start}~${end} api=0`)
    return { mode: bootstrapped ? 'bootstrap' : 'noop', changedDates: [], failedDates: [], suggestions: suggestion }
  }

  // ---- 分支 d：只有删除 → 本地按来源精确清理，不调 API ----
  if (added.length === 0 && modified.length === 0) {
    const removedCount = pruneActionItemsByDates(type, start, end, deleted)
    deleteActionSyncStatesForDates(type, start, end, deleted)
    log(`DELETE_ONLY period=${type} ${start}~${end} deletedDates=${deleted.length} removedItems=${removedCount} api=0`)
    return { mode: 'delete_only', changedDates: [], failedDates: [], suggestions: getActionSuggestion(type, start, end) }
  }

  // ---- 分支 e：有新增/修改 → 先清理被删日期，再 REVISE（分批 ≤15 天，每批成功即落库）----
  if (deleted.length > 0) {
    const removedCount = pruneActionItemsByDates(type, start, end, deleted)
    deleteActionSyncStatesForDates(type, start, end, deleted)
    log(`REVISE 前置清理 deletedDates=${deleted.length} removedItems=${removedCount}`)
  }

  const changedDates = [...added, ...modified].sort()
  const failedDates = []
  let lastMeta = null
  let cancelledErr = null
  // REVISE 前的条目快照（删除清理之后取）：用于判断 AI 输出是否与之前完全一致（渲染层区分文案）
  const snapshot = (sug) =>
    flattenActionItems(sug).map((it) => `${it.module}\u0000${it.text}`).sort().join('\n')
  const beforeSnapshot = snapshot(getActionSuggestion(type, start, end))
  for (let i = 0; i < changedDates.length; i += ACTION_REVISE_BATCH_DAYS) {
    const batch = changedDates.slice(i, i + ACTION_REVISE_BATCH_DAYS)
    const latest = getActionSuggestion(type, start, end) // 每批用上一批落库后的最新结果
    const existingItems = flattenActionItems(latest)
    const input = buildReviseInput(existingItems, batch, sourceData)
    log(`REVISE period=${type} ${start}~${end} batch=${batch[0]}..${batch[batch.length - 1]} dates=${batch.length} chars=${input.length}`)
    try {
      const ai = await generateActionSuggestionsRevise(input, onRetry)
      const merged = applyReviseFallback(existingItems, batch, { action: ai.actions, pitfall: ai.pitfalls, question: ai.questions })
      saveActionSuggestion({ periodType: type, startDate: start, endDate: end, modules: merged })
      writeActionSyncStates(type, start, end, statePairs(batch), 'synced')
      lastMeta = { providerName: ai.providerName, fellBack: ai.fellBack, modelUsed: ai.modelUsed }
    } catch (err) {
      // 失败批次：日期标记 pending（带当前哈希），下次点击只重试它们；其余批次继续
      writeActionSyncStates(type, start, end, statePairs(batch), 'pending')
      failedDates.push(...batch)
      if (err.code === 'CANCELLED') { cancelledErr = err; break }
      console.error(`[action:sync] REVISE 批次失败（${batch.join(', ')}）：`, err.message)
    }
  }
  // 用户取消：已落库的批次保留，取消的批次已标 pending，异常上抛让界面提示「已取消」
  if (cancelledErr) throw cancelledErr

  const finalSuggestion = getActionSuggestion(type, start, end)
  const contentChanged = snapshot(finalSuggestion) !== beforeSnapshot
  log(`REVISE done period=${type} ${start}~${end} changed=${changedDates.length} failed=${failedDates.length} contentChanged=${contentChanged}`)
  return { mode: 'revise', changedDates, failedDates, contentChanged, suggestions: finalSuggestion, ...(lastMeta || {}) }
}
