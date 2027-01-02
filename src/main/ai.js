// ============================================================================
// ai.js —— AI 调用模块（运行在主进程）
// ----------------------------------------------------------------------------
// 支持多家 AI 服务商，在应用"设置"里切换。所有服务商都兼容 OpenAI 的
// chat/completions 接口格式，统一提示词模板、统一结果解析。
//
// 配置来源：
//   · API Key：设置弹窗里填写（存本地 SQLite settings 表，键名 aikey_xxx）；
//     DeepSeek 也兼容读取 .env 里的 DEEPSEEK_API_KEY（向后兼容）
//   · 当前选择的服务商：settings 表 ai_provider 键（默认 deepseek）
//   · 切换服务商只影响"以后新生成的总结"，历史数据在入库时已记录
//     当时使用的服务商（records.ai_provider 字段），互不影响。
// ============================================================================

import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import dotenv from 'dotenv'
import { getSetting, setSetting, deleteSetting, listTagNames, listCategoryNames, getTaxonomyContextForAI, validateMetaAgainstLibrary } from './db.js'

const periodPromptStore = new AsyncLocalStorage()

const ENC_KEY_PREFIX = 'enc:v1:'
let _safeStorage = null
let _safeStorageWarned = false

/** 注入 Electron safeStorage（由主进程启动时注册，单元测试可注入 mock） */
export function configureSafeStorage(storage) {
  _safeStorage = storage || null
  _safeStorageWarned = false
}

function isSafeStorageReady() {
  try {
    return Boolean(
      _safeStorage &&
      typeof _safeStorage.isEncryptionAvailable === 'function' &&
      typeof _safeStorage.encryptString === 'function' &&
      typeof _safeStorage.decryptString === 'function' &&
      _safeStorage.isEncryptionAvailable()
    )
  } catch {
    return false
  }
}

/** 生成用于界面提示的脱敏尾号（如 sk-••••a1b2 / ••••a1b2），绝不返回明文 */
export function maskApiKey(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const tail = s.length >= 4 ? s.slice(-4) : s
  if (s.length <= 6) return `••••${tail}`
  const prefixMatch = s.match(/^[a-z]{2,4}-/i)
  const prefix = prefixMatch ? prefixMatch[0] : ''
  return `${prefix}••••${tail}`
}

/** 使用系统凭据库加密 API Key；不可用时保守降级不崩溃 */
export function encryptSecret(plain) {
  const text = String(plain || '').trim()
  if (!text) return ''
  if (text.startsWith(ENC_KEY_PREFIX)) return text
  if (isSafeStorageReady()) {
    const buf = _safeStorage.encryptString(text)
    return `${ENC_KEY_PREFIX}${Buffer.from(buf).toString('base64')}`
  }
  if (!_safeStorageWarned) {
    _safeStorageWarned = true
    console.warn('[AI] safeStorage unavailable; falling back to local storage for API key')
  }
  return text
}

/** 解密已存储的 API Key；遇到跨机/损坏密文安全返回空串，遇到历史明文标记待升级 */
export function decryptSecret(stored) {
  const raw = String(stored || '').trim()
  if (!raw) return { value: '', wasPlaintext: false, failed: false }
  if (raw.startsWith(ENC_KEY_PREFIX)) {
    try {
      if (!_safeStorage || typeof _safeStorage.decryptString !== 'function') {
        return { value: '', wasPlaintext: false, failed: true }
      }
      const buf = Buffer.from(raw.slice(ENC_KEY_PREFIX.length), 'base64')
      const plain = String(_safeStorage.decryptString(buf) || '').trim()
      return { value: plain, wasPlaintext: false, failed: false }
    } catch {
      console.warn('[AI] Failed to decrypt stored API key (may belong to another machine or user)')
      return { value: '', wasPlaintext: false, failed: true }
    }
  }
  return { value: raw, wasPlaintext: true, failed: false }
}

/** 读取某服务商在数据库中保存的 Key；若为历史明文且加密可用，自动原地升级加密 */
function readStoredProviderKey(providerId) {
  if (!PROVIDERS[providerId]) return ''
  const keyName = `aikey_${providerId}`
  const raw = getSetting(keyName)
  if (!raw || !String(raw).trim()) return ''
  const { value, wasPlaintext } = decryptSecret(raw)
  if (wasPlaintext && value && isSafeStorageReady()) {
    try {
      setSetting(keyName, encryptSecret(value))
    } catch { /* ignore migration write error */ }
  }
  return value
}

/** 启动时扫描全部服务商密钥，将历史明文自动无感加密升级 */
export function migrateStoredProviderKeys() {
  let migrated = 0
  if (!isSafeStorageReady()) return migrated
  for (const id of Object.keys(PROVIDERS)) {
    const keyName = `aikey_${id}`
    const raw = getSetting(keyName)
    if (!raw || !String(raw).trim() || String(raw).trim().startsWith(ENC_KEY_PREFIX)) continue
    const { value, wasPlaintext } = decryptSecret(raw)
    if (wasPlaintext && value) {
      try {
        setSetting(keyName, encryptSecret(value))
        migrated += 1
      } catch { /* ignore */ }
    }
  }
  return migrated
}

// ============================================================================
// 服务商注册表：以后要新增服务商，在这里加一项即可（保持 OpenAI 兼容接口）
// ============================================================================

export const PROVIDERS = {
  deepseek: {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    fallbackModel: 'deepseek-chat',
    envKey: 'DEEPSEEK_API_KEY', // 兼容：设置里没填 Key 时回退读 .env
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    vision: false, // DeepSeek 官方 API 暂不提供图片输入端点
  },
  kimi: {
    name: 'Kimi（月之暗面）',
    baseUrl: 'https://api.moonshot.cn',
    defaultModel: 'kimi-k3.1-pro',
    fallbackModel: 'kimi-k3',
    envKey: 'KIMI_API_KEY',
    vision: true,
    visionModel: 'moonshot-v1-8k-vision-preview',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k3.2-flash']
  },
  glm: {
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas',
    defaultModel: 'glm-5.3-flash',
    fallbackModel: 'glm-5.2',
    envKey: 'GLM_API_KEY',
    vision: true,
    visionModel: 'glm-4v-plus',
    models: ['glm-5.3-flash', 'glm-5.4', 'glm-5.3', 'glm-5.2']
  },
  qwen: {
    name: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
    defaultModel: 'qwen3.7-plus',
    fallbackModel: 'qwen-plus',
    envKey: 'QWEN_API_KEY',
    vision: true,
    visionModel: 'qwen-vl-plus',
    models: ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-flash', 'qwen-plus', 'qwen-max']
  }
}

/**
 * v1.0：统一白话 AI 错误翻译（彻底告别直接吐出原始英文 JSON）
 * @param {number} status HTTP 状态码（0 表示网络/超时）
 * @param {string} rawBody 响应原文或底层异常文本
 * @param {string} modelName 请求模型名
 * @param {string} providerName 服务商展示名
 */
export function formatFriendlyAiError(status, rawBody = '', modelName = '', providerName = 'AI 服务') {
  const pName = String(providerName || 'AI 服务')
  const mName = String(modelName || '').trim()
  const body = String(rawBody || '')
  let innerMsg = body
  try {
    const parsed = JSON.parse(body)
    if (parsed && parsed.error) {
      innerMsg = [parsed.error.code, parsed.error.type, parsed.error.message].filter(Boolean).join(' ')
    } else if (parsed && parsed.message) {
      innerMsg = String(parsed.message)
    }
  } catch { /* 非 JSON 响应按原文本检测 */ }

  if (status === 401 || /invalid[_\s-]*api[_\s-]*key|unauthorized|authentication\s*fail/i.test(innerMsg)) {
    return `「${pName}」的 API Key 无效或已过期，请检查 Key 是否粘贴完整或重新生成`
  }
  if (status === 402 || /insufficient[_\s-]*(balance|quota|funds)|arrearage|余额不足/i.test(innerMsg)) {
    return `「${pName}」账户余额不足或已欠费，请前往服务商平台充值`
  }
  if (
    status === 404 ||
    /model[_\s-]*(not[_\s-]*exist|not[_\s-]*found|does[_\s-]*not[_\s-]*exist|invalid|unknown)|unknown\s*model|not\s*exist|not\s*found|不存在|无权访问该模型/i.test(innerMsg)
  ) {
    return mName
      ? `模型「${mName}」不存在或当前账号无权限，请检查模型名拼写或从下拉列表选择`
      : `请求的接口或模型在「${pName}」上不存在，请检查模型设置`
  }
  if (status === 403) {
    return mName
      ? `当前账号无权访问「${pName}」的模型「${mName}」，请检查账号权限或更换模型`
      : `当前账号无权访问「${pName}」接口，请检查权限设置`
  }
  if (status === 429) {
    return `「${pName}」请求过于频繁或额度受限，请稍候片刻再试`
  }
  if (status >= 500) {
    return `「${pName}」服务暂时繁忙或维护中（状态码 ${status}），请稍后再试`
  }
  if (status === 0) {
    if (/timeout|abort|超时/i.test(innerMsg)) return `连接「${pName}」超时，请检查网络连接后重试`
    return `无法连接「${pName}」服务，请检查网络或代理设置`
  }
  return mName
    ? `「${pName}」拒绝了当前请求（状态码 ${status}），请检查模型名「${mName}」与配置是否正确`
    : `「${pName}」请求未通过（状态码 ${status}），请检查设置后重试`
}

function isModelNotFoundPayload(status, rawBody = '') {
  if (status === 404) return true
  return /model[_\s-]*(not[_\s-]*exist|not[_\s-]*found|does[_\s-]*not[_\s-]*exist|invalid|unknown)|unknown\s*model|does\s*not\s*exist|不存在/i.test(String(rawBody || ''))
}

/** API 请求超时时间（毫秒） */
// v73（P3）：90s → 45s。异常挂起（DNS 卡死 / 服务端不回包）时少干等一半时间。
// ⚠️ 这是全局单点：294 / 579 两条请求路径共用，且外层还套着「429 退避重试 3 次」，
//    所以最坏等待 = 45s × 重试次数。多图 vision 或带思考链的模型若出现「明明在正常生成却报超时」，
//    优先怀疑这里，把它调回 60_000 即可（313 / 635 行的报错文案是插值，自动跟随，无需同步改）。
const REQUEST_TIMEOUT = 45_000

/**
 * 行动建议的 AI 输入字段选择：
 *   'content'            → 只发 records.content（默认，与旧版 buildHistoryAggText 一致）
 *   'summary_or_content' → 有 summary 用 summary，否则用 content
 * 哈希检测始终基于 content+summary（见 index.js 的 action:sync），不受此项影响。
 */
export const ACTION_INPUT_FIELD = 'content'

/** 图片文件夹路径（index.js 初始化时注入） */
let imagesDir = ''
export function setImagesDir(dir) {
  imagesDir = dir
}

/** 当前正在进行的请求控制器集合（支持并发调用时的统一取消） */
const activeControllers = new Set()
let activeSleeps = new Set()
let generateGen = 0

function makeAbortError(reason) {
  if (reason === 'user-cancel') {
    const e = new Error('已取消生成')
    e.code = 'CANCELLED'
    return e
  }
  const e = new Error('AI 请求超时，正在重试…')
  e.code = 'TIMEOUT'
  return e
}

function isAbortSignalOrReason(err, controller) {
  if (controller && controller.signal && controller.signal.aborted) return true
  if (err === 'user-cancel' || err === 'timeout') return true
  if (err && typeof err === 'object' && err.name === 'AbortError') return true
  return false
}

function getAbortReason(err, controller) {
  if (controller && controller.signal && controller.signal.reason) return controller.signal.reason
  if (err === 'user-cancel' || err === 'timeout') return err
  return ''
}

function waitBackoff(ms, genSnapshot) {
  if (genSnapshot !== generateGen) return Promise.reject(makeAbortError('user-cancel'))
  return new Promise((resolve, reject) => {
    const entry = {
      timer: null,
      cancel: () => {
        clearTimeout(entry.timer)
        activeSleeps.delete(entry)
        reject(makeAbortError('user-cancel'))
      }
    }
    entry.timer = setTimeout(() => {
      activeSleeps.delete(entry)
      if (genSnapshot !== generateGen) reject(makeAbortError('user-cancel'))
      else resolve()
    }, ms)
    activeSleeps.add(entry)
  })
}

/** 取消当前正在进行的 AI 生成（由渲染层「取消」按钮经 IPC 调用） */
export function cancelCurrentGenerate() {
  generateGen += 1
  for (const c of activeControllers) {
    try { c.abort('user-cancel') } catch { /* 忽略已结束请求 */ }
  }
  for (const s of [...activeSleeps]) {
    try { s.cancel() } catch { /* 忽略 */ }
  }
}

// ============================================================================
// 配置读写
// ============================================================================

/**
 * 初始化 AI 配置（应用启动时调用一次）：加载应用根目录的 .env 文件。
 * 注意：.env 只作为 DeepSeek 的 Key 兜底来源之一；服务商选择存数据库。
 */
export function initAIConfig(appRoot) {
  // override: true → .env 里的值优先于系统环境变量（在这里改了就以这里为准）
  dotenv.config({ path: path.join(appRoot, '.env'), override: true, quiet: true })
  try { migrateStoredProviderKeys() } catch { /* ignore if db not ready */ }
  return { ok: true }
}

/** 某服务商是否已配置 Key（设置里填过，或 .env/环境变量里有） */
export function providerHasKey(providerId) {
  const provider = PROVIDERS[providerId]
  if (!provider) return false
  if (readStoredProviderKey(providerId)) return true
  return Boolean((process.env[provider.envKey] || '').trim())
}

/** 当前选中的服务商 id（没有配置过就默认 deepseek） */
export function getSelectedProvider() {
  const saved = getSetting('ai_provider')
  return PROVIDERS[saved] ? saved : 'deepseek'
}

/** 读取某服务商的 Key（设置表优先，其次 .env / 环境变量） */
function resolveApiKey(providerId) {
  const provider = PROVIDERS[providerId]
  if (!provider) return ''
  return readStoredProviderKey(providerId) || (process.env[provider.envKey] || '').trim()
}

// ============================================================================
// 提示词（System Prompt）：告诉 AI 它的任务和必须遵守的输出格式
// ============================================================================

/** 分类列表完全为空（新用户）时，强制 AI 使用的固定默认分类 */
const DEFAULT_CATEGORY = '日常复盘'

/**
 * v1.0：按用户实时词库组装单日 System Prompt（约 100~200 Token 精简树 + 同日主题），
 * 要求模型严格仅从个人词库挑选 topic（大类/标签），无关则留空字符串，绝不自造新词。
 */
function buildDailySystemPrompt() {
  let ctx = null
  try {
    ctx = getTaxonomyContextForAI()
  } catch {
    ctx = null
  }
  if (!ctx || !ctx.treeText) return SYSTEM_PROMPT
  const dayLine = ctx.dayHint ? `\n- 当日已有主题参考（仅在内容明显相关时才延续，无关则忽略）：${ctx.dayHint}` : ''
  return (
    SYSTEM_PROMPT +
    `\n\n5. 精准归类（可选字段 "topic"）：参考下方用户个人知识词库，仅在记录内容与词库中某项高度匹配时，在顶层 JSON 增加 "topic":"大类/标签"（无二级标签的大类只写 "大类"）；若完全不匹配或属于泛泛闲聊，必须输出 "topic":""，严禁自造词库外的名称。\n` +
    `个人知识词库：\n${ctx.treeText}${dayLine}`
  )
}

/**
 * 解析并严格校验 AI 返回的归类元信息（支持顶层 topic: "大类/标签" 或 category/tag），
 * 仅接受存在于用户实时词库中的真实项，任何库外幻觉词直接丢弃并返回空串以触发本地回退。
 */
export function resolveAiResponseMeta(parsed) {
  if (!parsed || typeof parsed !== 'object') return { category: '', tag: '' }
  let rawCat = typeof parsed.category === 'string' ? parsed.category.trim() : ''
  let rawTag = typeof parsed.tag === 'string' ? parsed.tag.trim() : ''
  if (!rawCat && !rawTag && typeof parsed.topic === 'string' && parsed.topic.trim()) {
    const topicStr = parsed.topic.trim()
    const sepIdx = topicStr.search(/[\/·>]/)
    if (sepIdx > 0) {
      rawCat = topicStr.slice(0, sepIdx).trim()
      rawTag = topicStr.slice(sepIdx + 1).trim()
    } else {
      rawCat = topicStr
    }
  }
  if (!rawCat && !rawTag) return { category: '', tag: '' }
  try {
    return validateMetaAgainstLibrary(rawCat, rawTag)
  } catch {
    return { category: '', tag: '' }
  }
}

const SYSTEM_PROMPT = `你是一名学习复盘助手，帮用户从每天随手写下的零散文字中，提取结构化的知识点和成长感悟。

用户会给你一段当天的文字记录（可能同时包含技术学习、阅读思考或日常复盘内容，格式不限、语句可能零散）。

请完成以下工作：

1. 提取要点：把文字里所有独立的知识点/感悟都提炼出来，合并重复的内容。每个要点不要刻意压缩字数，请根据内容复杂度自行决定长度，完整表达该知识点背后的原因、背景或教训，宁可多写几句也不要为了排版精简而牺牲信息量。
2. 组织层级：把有包含/从属关系的要点组织成父子结构（子要点写在父要点的 children 数组里），没有明显层级的作为顶层要点；整个层级最多 4 层，子要点必须和父要点语义相关。
3. 写总结：写一段 80~150 字的当日总结，口吻自然、具体、略有鼓励性，不要空话。
4. 生成一句"下次复盘引导问句"：根据今天的复盘内容，生成一句用于引导用户第二天继续思考的问句，帮助用户延续思路。要求：① 必须用「上次」或「之前」指代今天，绝不能出现「昨天」二字；② 自然、具体、有画面感，让用户一看就有想继续写的冲动；③ 只问一件事，控制在 20 字以内。示例：「上次你在研究 Docker，今天有进展吗？」

只输出一个 JSON 对象，不要输出任何其他文字、解释或代码块标记，格式如下：
{"summary":"当日总结文字","points":[{"content":"要点内容","children":[{"content":"子要点","children":[]}]}],"nextPrompt":"上次你在研究 Docker，今天有进展吗？"}`

// ============================================================================
// 对外的主函数
// ============================================================================

/**
 * 分析一段文字：用"当前选中的服务商"提取要点 + 分类 + 生成总结。
 * 所有服务商共用同一套提示词模板和结果解析，只是请求发往不同接口。
 * @param {string} text 用户输入的原始文字
 * @returns {Promise<{summary, points, raw, modelUsed, fellBack, provider, providerName}>}
 */
export async function generateSummary(text, images = [], onRetry = null) {
  const providerId = getSelectedProvider()
  const provider = PROVIDERS[providerId]
  const apiKey = resolveApiKey(providerId)

  if (!apiKey) {
    throw new Error(
      `还没有配置「${provider.name}」的 API Key：请点右上角 ⚙️ 设置，选择服务商并填入 API Key 后保存（设置里也可以切换成其他已配置的服务商）`
    )
  }

  // 模型名：允许在设置里给该服务商单独存一个模型名（aikey 里不存，单独存 aimodel_ 前缀）
  const model = (getSetting(`aimodel_${providerId}`) || '').trim() || provider.defaultModel
  const baseUrl = (getSetting(`aibaseurl_${providerId}`) || '').trim().replace(/\/+$/, '') || provider.baseUrl

  // 图片处理策略：有图片且勾选"AI辅助理解"时走多模态；
  // 服务商不支持视觉 → 抛出明确错误，由界面自动降级为"仅留存附件"（文字总结）
  const wantVision = Array.isArray(images) && images.length > 0
  let useVision = false
  if (wantVision) {
    if (provider.vision) {
      useVision = true
    } else {
      const e = new Error(`当前AI服务商「${provider.name}」不支持图片识别，图片将仅作为附件保存，不参与总结生成`)
      e.code = 'NO_VISION'
      throw e
    }
  }

  let result
  try {
    result = await callOpenAICompatible({ providerId, baseUrl, apiKey, model }, text, false, useVision ? images : [], onRetry)
  } catch (err) {
    // 指定的模型不存在 → 自动切换到该服务商的兜底模型再试一次（并在结果里标注）
    if (err.code === 'MODEL_NOT_FOUND' && model !== provider.fallbackModel) {
      result = await callOpenAICompatible({ providerId, baseUrl, apiKey, model: provider.fallbackModel }, text, false, useVision ? images : [], onRetry)
      result.fellBack = true
    } else {
      throw err
    }
  }
  return { ...result, provider: providerId, providerName: provider.name }
}

// ============================================================================
// 行动建议（历史回顾「行动建议」视图）：从某周期的记录里提炼 3 大落地模块
// ============================================================================

/**
 * 行动建议 System Prompt（FULL 全量模式）：强制拒绝假大空，直奔技术细节 / 行为纠偏。
 * 输出三大模块，每条带来源日期（sources）：
 *   actions   = 可执行行动点（Next Actions）
 *   pitfalls  = 避坑/反思要点（Pitfalls & Lessons）
 *   questions = 待验证/深挖问题（Open Questions）
 *
 * ⚠️ 这段文本同时是「Claude 手动通道」复制到剪贴板的提示词（见 buildActionClaudeClipboardText），
 * 修改后两个通道会同步生效，不要为某一通道单独改一个副本。
 */
export const ACTION_SYSTEM_PROMPT = `你是一名学习复盘教练。用户会给你某个时间周期内的多条学习与工作复盘记录（按日期汇总）。

请提炼出「接下来能真正落地执行」的行动建议，按三个模块输出：
1. actions：明确、可落地、下一步马上能做的小动作
2. pitfalls：从踩过的坑里总结出的具体教训
3. questions：留给后续探究的核心疑问

硬性要求：
- 禁止宏观套话、鼓励式空话
- 每条控制在40字以内，中文，具体到技术细节或行为纠偏
- 每类最多8条，没有可写的返回空数组[]，不硬凑
- 纯个人生活类记录（情绪、日程、外貌打理等）不生成action/pitfall/question，除非其中包含可复用的技术操作或习惯性纠偏
- 若候选条目超过8条，按以下优先级取舍：
  ①与当前进行中项目直接相关 ②同一问题在多个日期反复出现 ③时间上更靠近周期末尾
- 同一知识点在多个日期重复出现，合并为一条，sources包含所有相关日期，不要重复列出
- sources填该条依据的日期，可多个，至少一个
- 只输出合法JSON字符串本身，不要markdown代码块包裹，不要任何前后缀说明

输出格式：
{"actions":[{"text":"...","sources":["YYYY-MM-DD"]}],"pitfalls":[...],"questions":[...]}`

/**
 * 行动建议 System Prompt（REVISE 增量模式）：
 * 用户补充/修改了周期内部分日期的记录，AI 基于「现有建议 + 变化日期内容」输出更新后的完整三类列表。
 * 第一条规则（逐字保留无关旧建议）放在最前面并强调——这是保留用户勾选状态的前提。
 */
const ACTION_REVISE_SYSTEM_PROMPT = `你是一名学习复盘教练。你之前已经为用户的某个时间周期生成过行动建议（分为「可执行行动点 actions / 避坑反思 pitfalls / 待验证问题 questions」三类）。现在用户补充或修改了该周期内部分日期的记录，需要你增量更新这份建议。

你会收到两段输入：
【当前已有行动建议】——现有三类的完整清单，每条带来源日期，形如：- 文本 (来源: 2026-09-03, 2026-09-05)；来源未知时写作 (来源: 未知)
【本次新增或修改的日期内容】——只有发生变化的日期，每段以【YYYY-MM-DD】开头

第一条、也是最重要的一条规则：**与变化日期无关的旧建议：原文逐字保留，不要改写、不要合并、不要润色**——这是保留用户勾选状态的前提，违反即视为失败。

其余规则：
- 来源包含变化日期的旧建议：结合新内容重新判断——仍然成立则逐字保留；不再成立则删除；需要修正则改写，并更新 sources（保留仍成立的旧日期，加上新日期）。
- 新内容产生的新建议：追加为新条目，sources 只写本次变化的日期。
- 完全相同文本只保留一条。
- 同一知识点在多个日期重复出现，合并为一条，sources 包含所有相关日期。
- 每类超过 8 条时，优先淘汰「来源日期最早、且与本次变化内容无关」的条目；其余取舍优先级：①与当前进行中项目直接相关 ②同一问题在多个日期反复出现 ③时间上更靠近周期末尾。

硬性要求（必须遵守）：
- 严禁任何宏观套话、鼓励式空话（如"保持学习""持续精进""再接再厉""相信自己"之类一律不要）。
- 每一条都必须具体到技术细节或行为纠偏，一句话说清"做什么 / 注意什么 / 查什么"。
- 每条控制在 40 字以内，用中文。
- 每类最多 8 条，宁缺毋滥；某类确实没有可写的内容就返回空数组 []，不要硬凑。
- 纯个人生活类记录（情绪、日程、外貌打理等）不生成 action/pitfall/question，除非其中包含可复用的技术操作或习惯性纠偏。
- sources 填写该条建议主要依据的日期，取自输入里的【YYYY-MM-DD】标记，可多个，至少一个；逐字保留的来源未知旧条目，sources 写空数组 []。

只输出合法 JSON 字符串本身，不要 markdown 代码块包裹，不要任何前后缀说明，格式如下：
{"actions":[{"text":"...","sources":["YYYY-MM-DD"]}],"pitfalls":[{"text":"...","sources":["YYYY-MM-DD"]}],"questions":[{"text":"...","sources":["YYYY-MM-DD"]}]}`

/**
 * 行动建议生成的公共实现：FULL / REVISE 两种模式只是 System Prompt 不同，
 * 服务商/Key/模型选择、取消机制、重试策略（tryOnce 内部兜底 + 外层指数退避）完全共用。
 * @param {string} systemPrompt ACTION_SYSTEM_PROMPT 或 ACTION_REVISE_SYSTEM_PROMPT
 * @param {string} text 按模式组装好的用户输入（FULL=全周期汇总 / REVISE=现有建议+变化日期）
 * @returns {Promise<{actions:{text,sources}[], pitfalls:{text,sources}[], questions:{text,sources}[], raw, modelUsed, fellBack, provider, providerName}>}
 */
async function callActionLLM(systemPrompt, text, onRetry = null) {
  const providerId = getSelectedProvider()
  const provider = PROVIDERS[providerId]
  const apiKey = resolveApiKey(providerId)

  if (!apiKey) {
    throw new Error(
      `还没有配置「${provider.name}」的 API Key：请点右上角 ⚙️ 设置，选择服务商并填入 API Key 后保存`
    )
  }

  const model = (getSetting(`aimodel_${providerId}`) || '').trim() || provider.defaultModel
  const baseUrl = (getSetting(`aibaseurl_${providerId}`) || '').trim().replace(/\/+$/, '') || provider.baseUrl

  const run = async (m, skipResponseFormat = false) => {
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: String(text || '') }
    ]
    const controller = new AbortController()
    activeControllers.add(controller)
    const timer = setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT)
    const bodyPayload = { model: m, messages, temperature: 0.3, stream: false }
    if (!skipResponseFormat) {
      bodyPayload.response_format = { type: 'json_object' }
    }

    let data
    try {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal
      })

      if (!res.ok) {
        const body = await res.text().catch(() => '')
        if (res.status === 401) throw new Error(formatFriendlyAiError(401, body, m, provider.name))
        if (res.status === 402) throw new Error(formatFriendlyAiError(402, body, m, provider.name))
        if (res.status === 429) {
          const e = new Error(formatFriendlyAiError(429, body, m, provider.name))
          e.code = 'RATE_LIMIT'
          throw e
        }
        if (isModelNotFoundPayload(res.status, body)) {
          const e = new Error(formatFriendlyAiError(res.status, body, m, provider.name))
          e.code = 'MODEL_NOT_FOUND'
          throw e
        }
        if (res.status === 400 && !skipResponseFormat && /response_format|json_object/i.test(body)) {
          clearTimeout(timer)
          activeControllers.delete(controller)
          return run(m, true)
        }
        throw new Error(formatFriendlyAiError(res.status, body, m, provider.name))
      }

      try {
        data = await res.json()
      } catch (parseErr) {
        if (isAbortSignalOrReason(parseErr, controller)) throw parseErr
        throw new Error(`${provider.name} 返回的数据格式异常（无法解析 JSON）`)
      }
    } catch (err) {
      if (isAbortSignalOrReason(err, controller)) {
        const reason = getAbortReason(err, controller)
        if (reason === 'user-cancel') throw makeAbortError('user-cancel')
        const e = new Error(`AI 请求超时（超过 ${REQUEST_TIMEOUT / 1000} 秒），正在重试…`)
        e.code = 'TIMEOUT'
        throw e
      }
      if (err && (err.code || /API Key|余额不足|返回错误|格式异常/.test(String(err.message || '')))) throw err
      const e = new Error(`无法连接 ${provider.name} 的服务（${(err && err.message) || err}）。请检查网络或服务商地址`)
      e.code = 'NETWORK'
      throw e
    } finally {
      clearTimeout(timer)
      activeControllers.delete(controller)
    }
    const content = data?.choices?.[0]?.message?.content
    if (!content) throw new Error('AI 返回的内容为空，请重试一次')
    const parsed = extractJSON(content)
    return {
      actions: sanitizeActionList(parsed.actions),
      pitfalls: sanitizeActionList(parsed.pitfalls),
      questions: sanitizeActionList(parsed.questions),
      raw: content,
      modelUsed: m,
      fellBack: false
    }
  }

  const genSnapshot = generateGen
  let attemptNo = 0
  let lastErr = null
  for (;;) {
    attemptNo++
    try {
      return { ...(await run(model)), provider: providerId, providerName: provider.name }
    } catch (err) {
      if (err && err.code === 'CANCELLED') throw err
      // 指定的模型不存在 → 自动切兜底模型重试一次（与 generateSummary 一致）
      if (err.code === 'MODEL_NOT_FOUND' && model !== provider.fallbackModel) {
        lastErr = err
        try {
          const r = await run(provider.fallbackModel)
          r.fellBack = true
          return { ...r, provider: providerId, providerName: provider.name }
        } catch (err2) {
          lastErr = err2
          break
        }
      }
      const retryable = err.code === 'RATE_LIMIT' || err.code === 'TIMEOUT' || err.code === 'NETWORK'
      if (!retryable || attemptNo >= MAX_RETRY) {
        if (err.code === 'RATE_LIMIT') throw new Error('请求太频繁（HTTP 429），请稍候再试')
        throw err
      }
      if (onRetry) {
        try { onRetry(attemptNo) } catch { /* 界面已关闭 */ }
      }
      await waitBackoff(Math.min(8000, 1000 * 2 ** (attemptNo - 1)), genSnapshot)
    }
  }
  throw lastErr
}

/**
 * 生成某周期的行动建议（FULL 全量模式，与 generateSummary 共用同一家服务商/Key/模型与取消机制）。
 * @param {string} text 该周期内汇总后的记录文本
 */
export async function generateActionSuggestions(text, onRetry = null) {
  return callActionLLM(ACTION_SYSTEM_PROMPT, text, onRetry)
}

/**
 * 增量更新某周期的行动建议（REVISE 模式）。
 * @param {string} text 两段式输入：【当前已有行动建议】+【本次新增或修改的日期内容】
 */
export async function generateActionSuggestionsRevise(text, onRetry = null) {
  return callActionLLM(ACTION_REVISE_SYSTEM_PROMPT, text, onRetry)
}

/**
 * 清洗 AI 返回的行动建议条目列表：兼容新旧两种输出格式
 *   旧：纯字符串数组 ["..."]
 *   新：对象数组 [{"text":"...","sources":["YYYY-MM-DD"]}]
 * 统一为 {text, sources}；去空、截断 200 字、按文本去重、限 8 条；
 * sources 做日期格式校验，非法日期丢弃。
 */
function sanitizeActionList(arr) {
  if (!Array.isArray(arr)) return []
  const out = []
  const seen = new Set()
  for (const raw of arr) {
    const isObj = raw && typeof raw === 'object'
    const text = String(isObj ? raw.text : raw ?? '').trim().slice(0, 200)
    if (!text || seen.has(text)) continue
    const rawSources = isObj && Array.isArray(raw.sources) ? raw.sources : []
    const sources = [...new Set(rawSources.map((d) => String(d ?? '').trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))]
    seen.add(text)
    out.push({ text, sources })
    if (out.length >= 8) break
  }
  return out
}

/** 导出给 index.js：解析 Claude 手动粘贴的行动建议回复时复用同一套清洗规则 */
export { sanitizeActionList }

/**
 * 行动建议 Claude 手动通道：组装复制到剪贴板的完整文本（提示词规则 + 周期内容汇总）。
 * 与 API FULL 模式（ACTION_SYSTEM_PROMPT + buildFullAggText）用同一套规则与内容，
 * 保证 Claude 手动生成的结果能直接存进 action_suggestions 同一套表。
 * @param {string} aggText 全周期按日期聚合的内容（【YYYY-MM-DD】开头）
 * @param {string} rangeLabel 周期范围描述（如「2026-09-01 ~ 2026-09-07 · 周」）
 */
export function buildActionClaudeClipboardText(aggText, rangeLabel = '') {
  return (
    ACTION_SYSTEM_PROMPT.trim() +
    `\n\n【周期范围】${rangeLabel || '当前周期'}\n\n【记录内容汇总】\n${String(aggText || '').trim()}`
  )
}

/**
 * 解析粘贴回来的 Claude 行动建议回复（宽松模式，永不报错）：
 * ① 从回复里提取 JSON（容忍 ```json 代码块 / 前后缀文字）→ sanitizeActionList 清洗三栏
 * ② 提取不到 JSON → 返回 ok:false（渲染层提示让用户让 Claude 重发 JSON）
 * @returns {{ok: boolean, modules?: {action:Array,pitfall:Array,question:Array}, reason?: string}}
 */
export function parseActionClaudeReply(text) {
  const t = String(text || '').trim()
  if (!t) return { ok: false, reason: '回复内容为空' }
  let parsed = null
  try {
    parsed = extractJSON(t)
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: '回复里没有找到 JSON。请让 Claude「只输出 JSON，不要其他文字」后重新复制' }
  }
  const modules = {
    action: sanitizeActionList(parsed.actions),
    pitfall: sanitizeActionList(parsed.pitfalls),
    question: sanitizeActionList(parsed.questions)
  }
  const total = modules.action.length + modules.pitfall.length + modules.question.length
  if (total === 0) {
    return { ok: false, reason: 'JSON 里没有解析出任何条目（需要 actions/pitfalls/questions 三个数组）' }
  }
  return { ok: true, modules }
}

/**
 * 保存设置弹窗里配置的服务商选项（供 index.js 的 IPC 调用）
 * @param {string} providerId 选中的服务商
 * @param {Record<string,string>} keys 各服务商的 Key（键 = 服务商id；只更新传入的项）
 */
export function saveProviderSettings(providerId, keys) {
  if (!PROVIDERS[providerId]) throw new Error('未知的服务商')
  for (const [id, key] of Object.entries(keys || {})) {
    if (!PROVIDERS[id]) continue
    if (typeof key === 'string') {
      const trimmed = key.trim()
      if (!trimmed) deleteSetting(`aikey_${id}`)
      else setSetting(`aikey_${id}`, encryptSecret(trimmed))
    }
  }
  setSetting('ai_provider', providerId)
  return { selected: providerId }
}

/** 显式清除某服务商在数据库中保存的 API Key */
export function clearProviderKey(providerId) {
  if (!PROVIDERS[providerId]) throw new Error('未知的服务商')
  deleteSetting(`aikey_${providerId}`)
  const envFallback = (process.env[PROVIDERS[providerId].envKey] || '').trim()
  return {
    providerId,
    cleared: true,
    configured: Boolean(envFallback),
    maskedHint: envFallback ? maskApiKey(envFallback) : ''
  }
}

const AI_MODELS_CACHE_KEY = 'aimodels_cache_v1'
const NON_CHAT_MODEL_RE =
  /(embed|embedding|rerank|tts|stt|whisper|audio|speech|voice|realtime|moderation|dall-e|imagen|image|wanx|cogview|cogvideo|video|flux|sdxl|ocr|asr|mt-|paraformer|cosyvoice|sambert|sensevoice|vision-preview|vl-|omni-audio)/i

function readModelsCache() {
  try {
    const raw = getSetting(AI_MODELS_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeModelsCache(providerId, models) {
  if (!providerId || !Array.isArray(models) || !models.length) return 0
  const fetchedAt = Date.now()
  try {
    const all = readModelsCache()
    all[providerId] = { models: models.slice(0, 120), fetchedAt }
    setSetting(AI_MODELS_CACHE_KEY, JSON.stringify(all))
  } catch { /* ignore cache write failure */ }
  return fetchedAt
}

function extractModelVersionScore(id) {
  const s = String(id || '')
  const verMatch = s.match(/(?:^|[-_a-z])(\d+)(?:\.(\d+))?(?:\.(\d+))?/i)
  const major = verMatch ? Number(verMatch[1] || 0) : 0
  const minor = verMatch ? Number(verMatch[2] || 0) : 0
  const patch = verMatch ? Number(verMatch[3] || 0) : 0
  const dateMatch = s.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})|(\d{4})[-_]?(\d{2})/)
  const dateNum = dateMatch ? Number((dateMatch[1] || '') + (dateMatch[2] || '') + (dateMatch[3] || '')) || 0 : 0
  return major * 10000 + minor * 100 + patch + (dateNum > 0 ? dateNum / 1e8 : 0)
}

export function filterChatModels(ids, providerId = '') {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))]
  if (!unique.length) return []
  const chatOnly = unique.filter((id) => !NON_CHAT_MODEL_RE.test(id))
  const list = chatOnly.length > 0 ? chatOnly : unique
  const provider = PROVIDERS[providerId]
  const presetOrder = new Map()
  if (provider && Array.isArray(provider.models)) {
    provider.models.forEach((m, idx) => presetOrder.set(String(m).toLowerCase(), idx))
  }
  return list.sort((a, b) => {
    const aPre = presetOrder.has(a.toLowerCase()) ? presetOrder.get(a.toLowerCase()) : 9999
    const bPre = presetOrder.has(b.toLowerCase()) ? presetOrder.get(b.toLowerCase()) : 9999
    if (aPre !== bPre) return aPre - bPre
    const aVer = extractModelVersionScore(a)
    const bVer = extractModelVersionScore(b)
    if (aVer !== bVer) return bVer - aVer
    return a.localeCompare(b)
  })
}

function classifyAiErrorCode(status, rawBody = '') {
  const body = String(rawBody || '')
  if (status === 401 || /invalid[_\s-]*api[_\s-]*key|unauthorized|authentication\s*fail/i.test(body)) return 'AUTH'
  if (status === 402 || /insufficient[_\s-]*(balance|quota|funds)|arrearage|余额不足/i.test(body)) return 'BALANCE'
  if (isModelNotFoundPayload(status, body)) return 'MODEL_NOT_FOUND'
  if (status === 403) return 'FORBIDDEN'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  if (status === 0) return /timeout|abort|超时/i.test(body) ? 'TIMEOUT' : 'NETWORK'
  return `HTTP_${status}`
}

/** 给界面展示用的服务商列表（含配置状态与本地拉取缓存，不回传 Key 本身） */
export function listProviders() {
  const selected = getSelectedProvider()
  const cache = readModelsCache()
  return Object.entries(PROVIDERS).map(([id, p]) => {
    const entry = cache[id] && Array.isArray(cache[id].models) ? cache[id] : null
    return {
      id,
      name: p.name,
      models: p.models,
      defaultModel: p.defaultModel,
      hasKey: providerHasKey(id),
      customModel: (getSetting(`aimodel_${id}`) || '').trim(),
      cachedModels: entry ? entry.models : [],
      cachedAt: entry ? Number(entry.fetchedAt || 0) : 0,
      selected: id === selected
    }
  })
}

/** 读取某服务商的密钥配置状态与脱敏尾号（永不向渲染层回传明文 Key） */
export function getProviderKey(providerId) {
  const provider = PROVIDERS[providerId]
  if (!provider) return { configured: false, maskedHint: '' }
  const val = readStoredProviderKey(providerId) || (process.env[provider.envKey] || '').trim()
  return {
    configured: Boolean(val),
    maskedHint: val ? maskApiKey(val) : ''
  }
}

/**
 * v1.0 / v1.0：联网拉取当前服务商可用对话模型列表（OpenAI 兼容 GET /v1/models，智谱兼容 /v4/models 回退），
 * 自动过滤非文本对话模型并按服务商写入本地缓存；失败时优雅回退缓存或内置常用列表。
 */
export async function fetchProviderModels({ providerId, apiKey } = {}) {
  const pid = PROVIDERS[providerId] ? providerId : getSelectedProvider()
  const provider = PROVIDERS[pid]
  const key = String(apiKey || '').trim() || resolveApiKey(pid)
  const cacheEntry = readModelsCache()[pid]
  const cached = cacheEntry && Array.isArray(cacheEntry.models) ? cacheEntry.models : []
  const fallbackList = cached.length > 0 ? cached : [...(provider.models || [])]
  if (!key) {
    return {
      ok: false,
      fetched: false,
      provider: pid,
      providerName: provider.name,
      models: fallbackList,
      errorCode: 'NO_KEY',
      httpStatus: 0,
      error: `请先填入「${provider.name}」的 API Key 再拉取可用模型`
    }
  }
  const baseUrl = (getSetting(`aibaseurl_${pid}`) || '').trim().replace(/\/+$/, '') || provider.baseUrl
  const urls = pid === 'glm'
    ? [`${baseUrl}/v1/models`, `${baseUrl}/v4/models`]
    : [`${baseUrl}/v1/models`]

  let lastStatus = 0
  let lastBody = ''
  for (const url of urls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort('timeout'), 10_000)
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal
      })
      clearTimeout(timer)
      if (!res.ok) {
        lastStatus = res.status
        lastBody = await res.text().catch(() => '')
        if (res.status === 401 || res.status === 402 || res.status === 403) break
        continue
      }
      const data = await res.json().catch(() => null)
      const arr = Array.isArray(data && data.data)
        ? data.data
        : Array.isArray(data && data.models)
          ? data.models
          : []
      const rawIds = [...new Set(arr.map((it) => String((it && (it.id || it.name)) || '').trim()).filter(Boolean))]
      const ids = filterChatModels(rawIds, pid)
      if (ids.length > 0) {
        const fetchedAt = writeModelsCache(pid, ids)
        return {
          ok: true,
          fetched: true,
          provider: pid,
          providerName: provider.name,
          models: ids,
          count: ids.length,
          rawCount: rawIds.length,
          fetchedAt
        }
      }
      lastStatus = 200
      lastBody = 'empty models list'
    } catch (err) {
      clearTimeout(timer)
      lastStatus = 0
      lastBody = (err && err.message) || String(err || 'network')
    }
  }
  const errorCode = lastStatus === 200 ? 'EMPTY' : classifyAiErrorCode(lastStatus, lastBody)
  return {
    ok: false,
    fetched: false,
    provider: pid,
    providerName: provider.name,
    models: fallbackList,
    errorCode,
    httpStatus: lastStatus,
    error: lastStatus === 200
      ? `「${provider.name}」未返回可用模型清单，已保留内置常用模型`
      : formatFriendlyAiError(lastStatus, lastBody, '', provider.name)
  }
}

/**
 * v1.0 / v1.0：一键测试连接（极轻量 max_tokens=1 探活，严格校验 Key 与所填模型名，不静默兜底）
 */
export async function testProviderConnection({ providerId, apiKey, model } = {}) {
  const pid = PROVIDERS[providerId] ? providerId : getSelectedProvider()
  const provider = PROVIDERS[pid]
  const key = String(apiKey || '').trim() || resolveApiKey(pid)
  const targetModel = String(model || '').trim() || provider.defaultModel
  if (!key) {
    return {
      ok: false,
      provider: pid,
      providerName: provider.name,
      model: targetModel,
      code: 'NO_KEY',
      httpStatus: 0,
      message: `请先填入「${provider.name}」的 API Key`
    }
  }
  const baseUrl = (getSetting(`aibaseurl_${pid}`) || '').trim().replace(/\/+$/, '') || provider.baseUrl
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort('timeout'), 12_000)
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        temperature: 0
      }),
      signal: controller.signal
    })
    clearTimeout(timer)
    const latencyMs = Math.max(1, Date.now() - startedAt)
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const code = classifyAiErrorCode(res.status, body)
      return {
        ok: false,
        provider: pid,
        providerName: provider.name,
        model: targetModel,
        latencyMs,
        code,
        httpStatus: res.status,
        message: formatFriendlyAiError(res.status, body, targetModel, provider.name)
      }
    }
    return {
      ok: true,
      provider: pid,
      providerName: provider.name,
      model: targetModel,
      latencyMs,
      httpStatus: 200,
      message: `连接成功 · ${targetModel} 可用（${latencyMs}ms）`
    }
  } catch (err) {
    clearTimeout(timer)
    const latencyMs = Math.max(1, Date.now() - startedAt)
    const isTimeout = isAbortSignalOrReason(err, controller)
    return {
      ok: false,
      provider: pid,
      providerName: provider.name,
      model: targetModel,
      latencyMs,
      code: isTimeout ? 'TIMEOUT' : 'NETWORK',
      httpStatus: 0,
      message: formatFriendlyAiError(0, isTimeout ? 'timeout' : ((err && err.message) || 'network'), targetModel, provider.name)
    }
  }
}

// ============================================================================
// 内部实现
// ============================================================================

/**
 * 调用一次 OpenAI 兼容的 chat/completions 接口
 * （DeepSeek / Kimi / 智谱GLM / 通义千问 都兼容这个格式）
 * 兼容处理：个别服务商的某些模型不支持 response_format 参数，
 * 遇到这类 400 报错时自动去掉该参数重试一次（提示词里本来就要求了 JSON 输出）。
 */
/**
 * 调用一次 OpenAI 兼容的 chat/completions 接口，带自动重试：
 *   · HTTP 429（请求太频繁）→ 指数退避重试（最多 3 次）
 *   · 请求超时（AbortError，reason='timeout'）→ 重试
 *   · 网络不可达（fetch 抛非 Abort 错误）→ 重试
 *   · 用户取消（AbortError，reason='user-cancel'）→ 不重试，以 CANCELLED 结束
 *   · 401/402/模型不存在/response_format 兜底 → 不重试（按原逻辑处理）
 * 兼容性：个别模型不支持 response_format 时遇到 400 自动去掉该参数重试一次，
 * 该兜底在 tryOnce 内部完成，不计入外层重试次数。
 */
const MAX_RETRY = 3

async function callOpenAICompatible(opts, text, skipResponseFormat = false, images = [], onRetry = null) {
  const genSnapshot = generateGen
  let attemptNo = 0
  for (;;) {
    attemptNo++
    try {
      return await tryOnce(opts, text, skipResponseFormat, images)
    } catch (err) {
      if (err && err.code === 'CANCELLED') throw err
      const retryable = err.code === 'RATE_LIMIT' || err.code === 'TIMEOUT' || err.code === 'NETWORK'
      if (!retryable || attemptNo >= MAX_RETRY) {
        if (err.code === 'RATE_LIMIT') {
          const e = new Error('请求太频繁（HTTP 429），请稍候再试')
          e.code = 'RATE_LIMIT'
          throw e
        }
        throw err
      }
      // 即将自动重试：通知界面更新状态，避免长等待看起来像卡死
      if (onRetry) {
        try { onRetry(attemptNo) } catch { /* 界面已关闭 */ }
      }
      const backoff = Math.min(8000, 1000 * 2 ** (attemptNo - 1)) // 1s, 2s, 4s 退避
      await waitBackoff(backoff, genSnapshot)
    }
  }
}

async function tryOnce({ providerId, baseUrl, apiKey, model }, text, skipResponseFormat, images) {
  const provider = PROVIDERS[providerId]
  const fs = await import('node:fs')
  const path = await import('node:path')
  // 把图片文件编码成 base64 data URL（异步读取，避免多张大图阻塞主进程）
  const baseImgDir = path.resolve(imagesDir)
  const imageParts = images && images.length > 0
    ? await Promise.all(images.map(async (filename) => {
        const clean = path.basename(String(filename || ''))
        if (!/^[a-z0-9_]+\.(png|jpg|jpeg|gif|webp)$/i.test(clean)) {
          throw new Error(`非法的图片文件名：${filename}`)
        }
        const targetAbs = path.resolve(baseImgDir, clean)
        if (!targetAbs.startsWith(baseImgDir + path.sep)) {
          throw new Error(`非法的图片路径：${filename}`)
        }
        const ext = path.extname(clean).toLowerCase().replace('.', '') || 'png'
        const mime = ext === 'jpg' ? 'jpeg' : ext
        const buf = await fs.promises.readFile(targetAbs)
        if (buf.length > 15 * 1024 * 1024) {
          throw new Error(`图片「${filename}」体积超过 15MB，请压缩后再上传，或改用"仅留存附件"模式（不参与 AI 总结）`)
        }
        const b64 = buf.toString('base64')
        return { type: 'image_url', image_url: { url: `data:image/${mime};base64,${b64}` } }
      }))
    : []
  const userText = (images || []).length > 0
    ? text + '\n\n（除文字外，我还附上了 ' + images.length + ' 张图片，请结合图片内容一起分析。）'
    : text
  const controller = new AbortController()
  activeControllers.add(controller)
  const timer = setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT)

  const userContent = imageParts.length > 0
    ? [{ type: 'text', text: userText }, ...imageParts]
    : userText
  const activeSystemPrompt = periodPromptStore.getStore() || buildDailySystemPrompt()
  const messages = [
    { role: 'system', content: activeSystemPrompt },
    { role: 'user', content: userContent }
  ]
  const bodyPayload = {
    model,
    messages,
    temperature: 0.3,
    stream: false
  }
  if (!skipResponseFormat) {
    bodyPayload.response_format = { type: 'json_object' }
  }

  let data
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(bodyPayload),
      signal: controller.signal
    })

    // ---- HTTP 状态码错误 → 统一翻译成清晰白话提示 ----
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      if (res.status === 401) throw new Error(formatFriendlyAiError(401, body, model, provider.name))
      if (res.status === 402) throw new Error(formatFriendlyAiError(402, body, model, provider.name))
      if (res.status === 429) {
        const e = new Error(formatFriendlyAiError(429, body, model, provider.name))
        e.code = 'RATE_LIMIT'
        throw e
      }
      if (isModelNotFoundPayload(res.status, body)) {
        const e = new Error(formatFriendlyAiError(res.status, body, model, provider.name))
        e.code = 'MODEL_NOT_FOUND'
        throw e
      }
      // 该服务商不支持 response_format 参数 → 去掉它重试一次（靠提示词保证 JSON 输出，第 4 参数保留 images 防止多模态丢图）
      if (res.status === 400 && !skipResponseFormat && /response_format|json_object/i.test(body)) {
        clearTimeout(timer)
        activeControllers.delete(controller)
        return tryOnce({ providerId, baseUrl, apiKey, model }, text, true, images)
      }
      throw new Error(formatFriendlyAiError(res.status, body, model, provider.name))
    }

    // ---- 解析返回内容 ----
    try {
      data = await res.json()
    } catch (parseErr) {
      if (isAbortSignalOrReason(parseErr, controller)) throw parseErr
      throw new Error(`${provider.name} 返回的数据格式异常（无法解析 JSON）`)
    }
  } catch (err) {
    if (isAbortSignalOrReason(err, controller)) {
      const reason = getAbortReason(err, controller)
      if (reason === 'user-cancel') throw makeAbortError('user-cancel')
      const e = new Error(`AI 请求超时（超过 ${REQUEST_TIMEOUT / 1000} 秒），正在重试…`)
      e.code = 'TIMEOUT'
      throw e
    }
    if (err && (err.code || /API Key|余额不足|返回错误|格式异常/.test(String(err.message || '')))) throw err
    const e = new Error(`无法连接 ${provider.name} 的服务（${(err && err.message) || err}）。请检查网络或服务商地址`)
    e.code = 'NETWORK'
    throw e
  } finally {
    clearTimeout(timer)
    activeControllers.delete(controller)
  }
  const content = data?.choices?.[0]?.message?.content
  if (!content) throw new Error('AI 返回的内容为空，请重试一次')

  const parsed = extractJSON(content)
  const validatedMeta = resolveAiResponseMeta(parsed)
  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
    points: sanitizePoints(parsed.points, 0, { count: 0 }, validatedMeta),
    // 下次复盘引导问句：AI 可能偶发漏掉该字段，容错为空串（引导输入框会回退固定模板）
    nextPrompt: typeof parsed.nextPrompt === 'string' ? parsed.nextPrompt.trim() : '',
    parsedJson: parsed,
    raw: content,
    modelUsed: model,
    fellBack: false
  }
}

/**
 * v76.92 模块 3：状态机级脏 JSON 修复器（repairDirtyJson）
 *   1. 双引号字符串字面量内部：
 *      - 未转义的裸换行 \n、\r、\t 自动替换为 \\n、\\r、\\t（其余 <0x20 控制字符转 \u00XX）；
 *      - 非法反斜杠转义（如 Windows 路径 C:\app\conf 或正则 \d+ 中后跟非 ["\\/bfnrtu] 的孤立 \，
 *        以及盘符 [A-Za-z]:\ 后的路径分隔符）自动补为 \\；
 *   2. 字符串字面量外部：
 *      - 安全剥离尾随逗号 /,\s*([}\]])/g -> '$1'（绝不误伤字符串内部的 ",}" 文本）；
 *   3. 截断闭合兜底：
 *      - 若因 max_tokens 截断导致末尾缺失引号或括号，根据栈状态自动补齐未闭合的 "、]、}。
 * @param {string} raw
 * @returns {string}
 */
export function repairDirtyJson(raw) {
  const s = String(raw ?? '')
  const firstBrace = s.indexOf('{')
  const src = firstBrace >= 0 ? s.slice(firstBrace) : s
  let out = ''
  let inString = false
  const stack = []

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (inString) {
      if (ch === '\\') {
        const next = src[i + 1]
        if (next === undefined) {
          out += '\\\\'
          continue
        }
        if (next === '\n') {
          out += '\\n'
          i++
          continue
        }
        if (next === '\r') {
          out += '\\r'
          i++
          continue
        }
        if (next === '\t') {
          out += '\\t'
          i++
          continue
        }
        if (next === '"' || next === '\\' || next === '/') {
          out += '\\' + next
          i++
          continue
        }
        // Windows 盘符路径保护（如 C:\app\conf\nginx.conf 中的 \n / \t / \r / \b / \f）：
        // 若当前反斜杠处于 [A-Za-z]: 引导的连续路径 token 内，视为路径分隔符而非控制字符转义
        const isWinPath = /[A-Za-z]:(?:\\[^\s"']*)*$/.test(src.slice(Math.max(0, i - 120), i))
        if (!isWinPath && (next === 'b' || next === 'f' || next === 'n' || next === 'r' || next === 't')) {
          out += '\\' + next
          i++
          continue
        }
        if (!isWinPath && next === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
          out += src.slice(i, i + 6)
          i += 5
          continue
        }
        // 后跟非 ["\\/bfnrtu] 的孤立 \（如 \c、\d、\s 等）或 Windows 路径反斜杠 → 自动补为 \\
        out += '\\\\'
        continue
      }
      if (ch === '"') {
        inString = false
        out += '"'
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      const code = ch.charCodeAt(0)
      if (code < 0x20) {
        out += '\\u' + code.toString(16).padStart(4, '0')
        continue
      }
      out += ch
    } else {
      if (ch === '"') {
        inString = true
        out += '"'
        continue
      }
      if (ch === ',') {
        // 向前看：若下一个非空白字符是 } 或 ] 或已到末尾（截断），跳过此尾随逗号
        let j = i + 1
        while (j < src.length && /\s/.test(src[j])) j++
        if (j >= src.length || src[j] === '}' || src[j] === ']') {
          continue
        }
        out += ','
        continue
      }
      if (ch === '{') {
        stack.push('}')
        out += '{'
        continue
      }
      if (ch === '[') {
        stack.push(']')
        out += '['
        continue
      }
      if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop()
          out += ch
          if (stack.length === 0) break
        }
        continue
      }
      out += ch
    }
  }

  // 截断闭合兜底：补齐未闭合引号与栈上残留的 ] / }
  if (inString) {
    out += '"'
  }
  if (stack.length > 0) {
    out = out.replace(/\s+$/, '')
    out = out.replace(/,\s*$/, '')
    if (/:\s*$/.test(out)) {
      out += '""'
    } else if (stack[stack.length - 1] === '}' && /([,{]\s*)"(?:[^"\\]|\\.)*"\s*$/.test(out)) {
      // 对象内部截断在孤立的 key（尚未出现冒号）→ 补齐空串值 ": \"\""
      out += ': ""'
    }
    while (stack.length > 0) {
      out += stack.pop()
    }
  }

  return out
}

/**
 * 从 AI 的回复文本里解析出 JSON 对象（v76.92 多阶段工业级容错）。
 * 1. 剥离 <think>...</think> 思考链块及未闭合的 <think> 前缀；
 * 2. 优先提取 ```json ... ``` 或 ``` ... ``` 代码块内容；
 * 3. 先尝试原生 JSON.parse，失败则交由状态机 repairDirtyJson 自愈后再次解析。
 */
export function extractJSON(text) {
  let raw = String(text ?? '').trim()
  // ① 剥离 <think>...</think> 思考链块（含多段）及未闭合的 <think> 前置思考文本
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  if (/<think>/i.test(raw)) {
    const braceAfterThink = raw.indexOf('{')
    if (braceAfterThink >= 0) raw = raw.slice(braceAfterThink)
    else raw = raw.replace(/<think>/gi, '').trim()
  }

  const candidates = []
  // ② 代码块精准提取优先：若存在完整 ```(?:json)? ... ``` 代码块，优先将其内部文本作为首选候选
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1] && fenceMatch[1].includes('{')) {
    candidates.push(fenceMatch[1].trim())
  }

  // 去掉首尾 ```json 包裹的候选（兼容截断未闭合 ``` 的情形）
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim()
  if (stripped && !candidates.includes(stripped)) {
    candidates.push(stripped)
  }

  // 截取第一个 { 到最后一个 } 之间的候选，以及从第一个 { 到末尾的候选（应对末尾截断丢了外层 } 的情形）
  for (const base of [...candidates]) {
    const start = base.indexOf('{')
    const end = base.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const sliced = base.slice(start, end + 1)
      if (!candidates.includes(sliced)) candidates.push(sliced)
    }
    if (start >= 0) {
      const fromBrace = base.slice(start)
      if (!candidates.includes(fromBrace)) candidates.push(fromBrace)
    }
  }

  // 第一轮：直接尝试原生 JSON.parse
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      /* 继续尝试下一候选或进入状态机修复 */
    }
  }

  // 第二轮：状态机级脏 JSON 自愈（repairDirtyJson）后再解析
  for (const c of candidates) {
    try {
      const repaired = repairDirtyJson(c)
      const parsed = JSON.parse(repaired)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      /* 继续尝试下一候选 */
    }
  }

  throw new Error('AI 返回的内容不是合法的 JSON 格式，请重试一次')
}

/**
 * 清洗 AI 返回的要点树：修正非法大类、截断过长内容、限制层级和总数。
 * 防御性编程——AI 偶尔输出奇怪结构时程序也不能崩。
 * @param {Array} nodes 要点节点数组
 * @param {number} depth 当前层级（0 起）
 * @param {{count:number}} counter 累计计数
 * @param {string[]} allowedCategories 分类闭环白名单（为空时用默认分类兜底）
 */
function sanitizePoints(nodes, depth, counter, allowedCategories) {
  if (!Array.isArray(nodes) || depth > 4) return []
  const result = []
  const hasDefaultMeta = Boolean(allowedCategories && !Array.isArray(allowedCategories) && typeof allowedCategories === 'object')
  const defCategory = hasDefaultMeta ? String(allowedCategories.category ?? '').trim() : ''
  const defTag = hasDefaultMeta ? String(allowedCategories.tag ?? '').trim().slice(0, 60) : ''
  // v76.8：本次清洗内的去重（content+tag 相同视为重复）。
  // AI 偶发返回重复要点，原样入库会让标签云/导图计数虚高。
  const seen = new Set()
  for (const node of nodes) {
    if (counter.count >= 80) break // 最多 80 个要点，防止异常输出塞爆界面
    if (!node || typeof node !== 'object') continue
    const content = (typeof node.content === 'string' || typeof node.content === 'number')
      ? String(node.content).trim().slice(0, 2000)
      : ''
    if (!content) continue
    const rawCat = typeof node.category === 'string' ? node.category.trim() : ''
    const category = hasDefaultMeta
      ? (rawCat || defCategory)
      : convergeCategory(rawCat, allowedCategories)
    const rawTag = typeof node.tag === 'string' ? node.tag.trim().slice(0, 60) : ''
    const tag = hasDefaultMeta ? (rawTag || defTag) : rawTag
    const dedupKey = category + '\u0000' + tag + '\u0000' + content
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    counter.count++
    result.push({
      content,
      category,
      tag,
      children: sanitizePoints(node.children, depth + 1, counter, allowedCategories)
    })
  }
  return result
}

/**
 * 分类闭环收敛：把 AI 给出的分类强制收敛到白名单内。
 * - 白名单非空：命中则原样保留，未命中/空值则归入白名单第一项；
 * - 白名单为空（新用户）：一律使用固定默认分类「日常复盘」。
 * 这样无论 AI 怎么"不听话"，都不会产生分类列表之外的自由造词。
 */
function convergeCategory(raw, allowed) {
  const s = String(raw ?? '').trim()
  const list = Array.isArray(allowed) && allowed.length > 0 ? allowed : [DEFAULT_CATEGORY]
  if (s && list.includes(s)) return s
  return list[0]
}

/** 取得闭环分类白名单：数据库已有分类；完全为空时用固定默认分类兜底 */
function getAllowedCategories(categoryNames) {
  const list = Array.isArray(categoryNames) ? categoryNames : listCategoryNames()
  return list.length > 0 ? list : [DEFAULT_CATEGORY]
}

// ============================================================================
// Claude 手动粘贴回复的解析（宽松模式）
// ----------------------------------------------------------------------------
// 流程：你把 Claude 网页的回复复制回来，这里尽量解析成和 DeepSeek 一样的
// 结构化数据。三层策略，保证永远不报错：
//   ① 回复里带 JSON → 直接解析（在提示词里引导过 Claude 用 JSON 回复）
//   ② 没有JSON但是列表格式 → 按行提取要点，关键词猜测分类
//   ③ 都不行 → 整段文字当作"总结"保存，要点留空（保存后可继续补）
// ============================================================================

/**
 * 单日维度（今日复盘）提取规则：
 * 适用于「输入区下方的全天总结」与「单条记录卡片补写总结」两处入口，
 * 二者共用同一套规则，只是【我的内容】里插入的正文不同。
 * 周/月/年周期模板（历史回顾）保持旧版措辞，见下方分支。
 */
const DAY_EXTRACT_RULES = [
  '1. 如果一天的记录中涉及多个互不相关的主题，拆成多条独立的 points，不要强行合并成一条。',
  '2. content 提取时尽量保留我原话的措辞和细节，只去掉重复啰嗦的部分，不要改写成书面化概括。',
  '3. children 表示"总-分"层级关系：仅当某个要点下确实存在从属于它、对它做进一步展开说明的子要点时才使用（比如父要点是"学会了 Shell 函数封装"，子要点是它的具体语法、具体用法细节这类真正的下位信息）。不要把互相独立、只是恰好同类的几件事硬塞进 children——这种情况应拆成平级的多条 points。没有从属关系时 children 留空数组。层级最多不超过 3 层，子要点内容必须和父要点语义直接相关。',
  '4. 如果某天记录内容比较空洞、没有明确的学习知识点，也不要返回空 points——把这种情况本身作为一条"状态记录"提取出来，content 简要描述记录的状态即可。'
].join('\n')

/**
 * 单日维度提示词：「日」全天总结 / 单条记录补写总结共用。
 * @param {string} content 当天复盘正文，或单条记录的正文（由调用方决定）
 */
function buildDayClaudePrompt(content) {
  let ctx = null
  try {
    ctx = getTaxonomyContextForAI()
  } catch {
    ctx = null
  }
  const taxonomyBlock = ctx && ctx.treeText
    ? `\n5. 归属主题（可选）：仅在内容与下方个人词库高度匹配时，在顶层 JSON 增加 "topic":"大类/子项"（无子项只写大类）；无关或闲聊时输出 "topic":""，严禁自造词库外的名称。\n个人词库：\n${ctx.treeText}${ctx.dayHint ? `\n当日已有主题参考（仅相关时延续）：${ctx.dayHint}` : ''}\n`
    : '\n'
  return (
    `请帮我从以下「日」的记录内容中提取知识点/感悟要点：\n` +
    `提取规则：\n` +
    `${DAY_EXTRACT_RULES}${taxonomyBlock}` +
    `最后生成一段总结：\n\n` +
    `【我的内容】\n${content}\n\n` +
    `【输出格式】请直接输出一个纯 JSON 对象，不要用 \`\`\`json 代码块包裹，不要输出任何其他文字，格式：\n` +
    `{"summary":"简短总结","topic":"","points":[{"content":"要点内容","children":[]}]}`
  )
}

/**
 * v76.6：周期总结的三段式小标题（顺序即输出顺序）。
 *
 * ⚠️ 上一版（v76.4）走的是另一个极端：要求 5 个带 Emoji 的二级标题 + 600~1200 字长文。
 *    实测结果沦为「单日详细笔记的大串联」—— 满篇具体日期流水账（09-14 学了…、09-15 学了…）、
 *    成段的代码语法与参数清单、以及装饰性 Emoji，把「宏观复盘与提炼」这个本质丢掉了。
 *    v76.6 推翻重来：三段通俗小标题 + 硬字数上限 + 四条内容红线。
 *
 * 核验脚本既断言「包含这三个标题」，也断言「仅包含这三个」（不得多出第四段）。
 */
export const PERIOD_REPORT_SECTIONS = ['一、本期学了什么', '二、核心收获', '三、注意事项']

/**
 * v76.6：周期总结的写作规范（三段式结构 + 各段写法 + 四条红线），周 / 月 / 年三种粒度共用。
 *
 * ⛔ 本字符串内**不允许出现任何 Emoji / 图形符号 / 箭头**（含原来用过的 📊🗺️📋⚠️🚀），
 *    核验脚本会直接扫装配结果；要强调就用纯中文（如「注意：」）。
 */
const PERIOD_REPORT_SPEC = [
  '【正文结构】正文只写下面三个小标题，标题文字照抄，一个字都不要改；不要增删、不要调整顺序、也不要用 # 号做成 Markdown 标题（就写成这三个短行本身）：',
  '一、本期学了什么',
  '二、核心收获',
  '三、注意事项',
  '【各段写法】',
  '- 一、本期学了什么：2~3 句话，高度概括本周期接触或深入的核心技术方向与知识框架。不要列举具体日期，不要堆砌细碎命令。',
  '- 二、核心收获：2~3 条，提炼对关键技术概念、运转逻辑或工具组合的本质认知与核心心得。重在理解与逻辑，不要抄具体代码。',
  '- 三、注意事项：1~2 条，归纳在实战、设计或语法应用中需要留意的关键细节、避坑经验或容易混淆的要点。',
  '【四条硬性红线，违反任何一条即视为不合格输出】',
  '1. 禁止出现任何表情符号、Emoji 或图形符号；正文只用中文与中英文标点。',
  '2. 禁止出现任何具体日期或时间流水账（例如 09-14、09-15 学了、周三、上周）；必须从全局视角提炼知识，不要写成按日期排列的日志清单。',
  '3. 禁止照搬具体代码段、参数清单，禁止原封不动复制笔记原文；只提炼技术框架与核心概念。',
  '4. 严格控字数：周总结正文 200~300 字；月总结、年总结正文 300~500 字。宁可精炼，绝不许可篇幅膨胀。'
].join('\n')

/**
 * 周期维度（周 / 月 / 年）各自的专属规则 —— 只管 points（知识树数据）的合并粒度。
 * 正文的字数上限与四条红线统一由 PERIOD_REPORT_SPEC 约束，这里不再重复写长度目标
 * （v76.4 曾在两处各写一遍长度指引，改一处漏一处，v76.6 收敛为单一口径）。
 */
const PERIOD_EXTRACT_RULES = {
  周: [
    '一周内条目少，除非是完全相同的知识点重复出现，否则不强行合并，保留每条的独立细节',
    '若同一天内有多条同主题内容，可合并为一条，但跨天默认不合并（除非确认是同一知识点）'
  ],
  月: [
    '同一主题下跨日期的知识点要合并去重、重组为知识脉络，避免逐日流水账',
    '若同一主题下的内容明显分属不同子领域（如“变量”和“正则”是两块），可拆成多条独立 point，而不是硬合成一条'
  ],
  年: [
    '跨月/跨日期属于同一主题的要点，深度合并去重，重组为一条完整的知识脉络（而非罗列多条碎片）',
    '若同一主题内容明显体现"从不会到会"或"从基础到进阶"的递进关系，在 content 里用一句话体现这个进展，而不只是罗列知识点',
    '日常或非技术类记录若全年有多次重复出现的模式（如反复提到的作息或习惯问题），合并为一条并指出这是反复出现的模式'
  ]
}

/**
 * 周期维度提示词（周 / 月 / 年）：按粒度动态装配专属规则（分类与标签由本地规则兜底，不再向 AI 注入清单）。
 * @param {'周'|'月'|'年'} periodWord 周期粒度
 * @param {string} content 该周期内容汇总（按日期聚合）
 */
export const PERIOD_JSON_SYSTEM_PROMPT =
  '你是一个严谨的学习与工作周期复盘总结助手。只输出一个严格合法的纯 JSON 对象，不要输出 ```json 代码块，也不要输出 JSON 之外的任何文字。' +
  '标准 JSON 字段契约：' +
  '{"title":"简明周期标题","summary":"按一、本期学了什么 / 二、核心收获 / 三、注意事项 组织的正文（内部换行写成 \\n）","highlights":["核心亮点1","核心亮点2"],"next_actions":["下一步行动1","下一步行动2"],"points":[{"content":"要点内容","children":[]}]}。' +
  '严格遵守：正文与所有字段禁止出现任何表情符号或图形符号，禁止出现具体日期或时间流水账。'

/** 剥离首尾思考标签 / ```json 代码围栏并确定性提取周期总结 JSON，再格式化为标准展示文本 */
export function formatPeriodJsonToText(parsed) {
  if (!parsed || typeof parsed !== 'object') return ''
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : ''
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
  const highlights = Array.isArray(parsed.highlights)
    ? parsed.highlights.map((x) => String(x ?? '').trim()).filter(Boolean)
    : []
  const nextActions = Array.isArray(parsed.next_actions)
    ? parsed.next_actions.map((x) => String(x ?? '').trim()).filter(Boolean)
    : []

  const blocks = []
  if (title && (!summary || !summary.startsWith(title))) {
    blocks.push(title)
  }
  if (summary) {
    blocks.push(summary.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n'))
  }
  if (highlights.length > 0 && !/核心亮点/.test(summary)) {
    blocks.push('核心亮点：\n' + highlights.map((h) => `- ${h}`).join('\n'))
  }
  if (nextActions.length > 0 && !/下一步行动/.test(summary)) {
    blocks.push('下一步行动：\n' + nextActions.map((a) => `- ${a}`).join('\n'))
  }
  return blocks.join('\n\n').trim()
}

export function parsePeriodSummaryResponse(rawText) {
  const raw = String(rawText ?? '').trim()
  if (!raw) return { text: '', parsed: null, mode: 'raw' }
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()

  const hasPeriodFields = (obj) =>
    Boolean(
      obj &&
      typeof obj === 'object' &&
      (typeof obj.summary === 'string' && obj.summary.trim() ||
       typeof obj.title === 'string' && obj.title.trim() ||
       Array.isArray(obj.highlights) && obj.highlights.length > 0 ||
       Array.isArray(obj.next_actions) && obj.next_actions.length > 0)
    )

  // ① 先尝试剥离首尾围栏后的原生 JSON.parse（确定性通道）
  try {
    const direct = JSON.parse(cleaned)
    if (hasPeriodFields(direct)) {
      return { text: formatPeriodJsonToText(direct), parsed: direct, mode: 'json' }
    }
  } catch {
    /* 退回多阶段容错 JSON 提取器 */
  }

  // ② 容错提取（支持文本前后夹杂解释、脏转义与截断闭合）
  try {
    const recovered = extractJSON(raw)
    if (hasPeriodFields(recovered)) {
      return { text: formatPeriodJsonToText(recovered), parsed: recovered, mode: 'json' }
    }
  } catch {
    /* 纯文本兜底 */
  }

  return { text: cleaned, parsed: null, mode: 'raw' }
}

export function buildPeriodClaudePrompt(periodWord, content) {
  const rules = PERIOD_EXTRACT_RULES[periodWord] || PERIOD_EXTRACT_RULES.周
  // v76.6：字数上限按粒度给出（周 200~300，月/年 300~500），在开头的任务句与末尾的
  // 输出格式里各点一次 —— 模型对"紧邻输出格式的约束"遵守度最高，只写在前面容易被长内容冲淡。
  const lenHint = periodWord === '周' ? '200~300 字' : '300~500 字'
  return (
    `请基于以下「${periodWord}」的全部记录，产出一份**简明的${periodWord}总结**（正文 ${lenHint}），并同时输出严格结构化 JSON：\n\n` +
    `【正文规范】\n${PERIOD_REPORT_SPEC}\n\n` +
    `【知识点的其它要求】\n` +
    rules.map((r) => `- ${r}`).join('\n') + '\n' +
    `- 注意：上面四条红线只约束「正文」（summary）；points 必须逐条覆盖本周期记录到的知识点（供知识树使用），不要因为正文精简就把 points 一起砍掉。\n\n` +
    `【我的内容】\n${content}\n\n` +
    `【输出格式】只输出一个纯 JSON 对象，不要用 \`\`\`json 代码块包裹，不要输出任何其他文字：\n` +
    `{"title":"本${periodWord}总结标题","summary":"<上面那篇三段式正文全文，约 ${lenHint}，内部换行写成 \\n>","highlights":["核心亮点1"],"next_actions":["下一步行动1"],"points":[{"content":"要点内容","children":[]}]}\n` +
    `注意：summary 是 JSON 字符串，内部换行必须写成 \\n、双引号必须写成 \\"，不要输出真实换行符。`
  )
}

/**
 * v1.0：周期总结强 JSON 结构化通道。
 * 显式开启 response_format: { type: 'json_object' } 并使用 PERIOD_JSON_SYSTEM_PROMPT，
 * 经 parsePeriodSummaryResponse 剥离围栏与确定性解析后，再渲染为标准展示文本。
 */
export async function generatePeriodSummaryText(aggText, periodWord, catNames, tagNames, onRetry = null) {
  const providerId = getSelectedProvider()
  const provider = PROVIDERS[providerId]
  const apiKey = resolveApiKey(providerId)
  if (!apiKey) {
    throw new Error(
      '还没有配置「' + provider.name + '」的 API Key：请点右上角 ⚙️ 设置，选择服务商并填入 API Key 后保存'
    )
  }
  const model = (getSetting('aimodel_' + providerId) || '').trim() || provider.defaultModel
  const baseUrl = (getSetting('aibaseurl_' + providerId) || '').trim().replace(/\/+$/, '') || provider.baseUrl
  const prompt = buildPeriodClaudePrompt(periodWord, aggText, catNames, tagNames)

  let result
  await periodPromptStore.run(PERIOD_JSON_SYSTEM_PROMPT, async () => {
    try {
      result = await callOpenAICompatible({ providerId, baseUrl, apiKey, model }, prompt, false, [], onRetry)
    } catch (err) {
      if (err.code === 'MODEL_NOT_FOUND' && model !== provider.fallbackModel) {
        result = await callOpenAICompatible({ providerId, baseUrl, apiKey, model: provider.fallbackModel }, prompt, false, [], onRetry)
        result.fellBack = true
      } else {
        throw err
      }
    }
  })
  const parsedRes = parsePeriodSummaryResponse(result.raw || '')
  const text = (parsedRes.text || String(result.summary || result.raw || '')).trim()
  if (!text) throw new Error('AI 返回的内容为空，请重试一次')
  return {
    text,
    parsed: parsedRes.parsed,
    mode: parsedRes.mode,
    providerName: provider.name,
    modelUsed: result.modelUsed || model,
    fellBack: !!result.fellBack
  }
}

export function buildClaudeClipboardText(rawText, periodWord = '日') {
  const content = String(rawText || '').trim()

  // 单日维度（今日复盘：输入框内容 / 单条记录补写总结）
  if (periodWord === '日') {
    return buildDayClaudePrompt(content)
  }

  // 周期维度（周 / 月 / 年，历史回顾）→ 按粒度分流到各自专属模板
  const word = PERIOD_EXTRACT_RULES[periodWord] ? periodWord : '周'
  return buildPeriodClaudePrompt(word, content)
}

/**
 * 解析粘贴回来的 Claude 回复
 * @returns {{summary: string, points: Array, mode: 'json'|'list'|'raw'}}
 */
export function parseClaudeReply(text) {
  const t = String(text || '').trim()
  if (!t) return { summary: '', points: [], mode: 'raw' }

  // ---- ① 尝试按 JSON 解析（复用 DeepSeek 的解析与清洗逻辑，兼容周期总结强 JSON 字段）----
  try {
    const parsed = extractJSON(t)
    const hasPeriodExtra = Boolean(
      parsed &&
      (typeof parsed.title === 'string' && parsed.title.trim() ||
       Array.isArray(parsed.highlights) && parsed.highlights.length > 0 ||
       Array.isArray(parsed.next_actions) && parsed.next_actions.length > 0)
    )
    if (parsed && (parsed.summary || hasPeriodExtra || Array.isArray(parsed.points))) {
      const formattedSummary = hasPeriodExtra
        ? formatPeriodJsonToText(parsed)
        : (typeof parsed.summary === 'string' ? parsed.summary.trim() : '')
      const validatedMeta = resolveAiResponseMeta(parsed)
      return {
        summary: formattedSummary,
        points: sanitizePoints(parsed.points, 0, { count: 0 }, validatedMeta),
        mode: 'json'
      }
    }
  } catch {
    /* 没有 JSON，继续尝试列表解析 */
  }

  // ---- ② 列表格式启发式解析：提取所有 - / * / • / 数字. 开头的行当要点 ----
  const lines = t.split(/\r?\n/)
  const points = []
  const proseLines = []
  const allowed = getAllowedCategories()
  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*•]|\d+[.、)])\s+(.+)$/)
    if (m) {
      let content = m[1].trim()
      // 提取行内标签：【运维技术|Linux】 或 [运维技术·Linux] 这类写法；无显式徽章时不强塞默认分类，由落库时继承/本地归类
      let category = ''
      let tag = ''
      const badge = content.match(/[【\[](?=[^【】\[\]]*[A-Za-z\u4e00-\u9fff\u3400-\u4dbf])([^【】\[\]]{1,20})[】\]]/)
      if (badge) {
        const parts = badge[1].split(/[|｜·:：,，]/).map((s) => s.trim()).filter(Boolean)
        if (parts.length >= 1) category = allowed.includes(parts[0]) ? parts[0] : ''
        if (parts.length >= 2) tag = parts[1]
        content = content.replace(badge[0], '').trim()
      }
      if (content) points.push({ content: content.slice(0, 2000), category, tag, children: [] })
    } else if (line.trim()) {
      proseLines.push(line.trim())
    }
  }
  if (points.length > 0) {
    return { summary: proseLines.join(' ').slice(0, 500), points, mode: 'list' }
  }

  // ---- ③ 兜底：整段当总结 ----
  return { summary: t.slice(0, 500), points: [], mode: 'raw' }
}
