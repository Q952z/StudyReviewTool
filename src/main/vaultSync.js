// ============================================================================
// 复盘工具 → 本地 Obsidian 知识库单向同步（Obsidian Vault）
// v44 排版瘦身 + v45 主干骨架（分类 ↔ 标签）重构
// v49 对接卡帕西（Karpathy）自生长赛博大脑体系
// v62 覆盖保护：同步期绝不物理删除任何 .md；各文件的「保护锚点」之后内容一律原样搬回
// v63 双链与文件名对齐：凡由分类/标签生成的 [[...]] 一律过 wikiName(=safeName)，
//     与落盘 .md 文件名逐字一致（修 `[[TCP/IP]]` 被 Obsidian 当子目录解析的死链）；
//     主干页补空名防护，清洗后归一撞名只报告不静默覆盖。
// v65 同步韧性加固（针对审计报告_四项深层隐患去留论证的确定性瑕疵）：
//   ① 写入「逐文件容错隔离」——writeIfChanged 转 async，失败先 3 次退避重试
//      （200/350/500ms，专治 Windows EBUSY 外部独占），仍失败则只记 stats.errors
//      与控制台警告、绝不上抛。旧实现二次写入失败会把异常抛给外层大 try，
//      导致「一个文件被锁 → 本轮后续主干页 / 索引 / 审计日志全部不做」。
//   ② protectTail 语法级行扫描 —— 弃用 indexOf 纯子串匹配，改为逐行扫描 +
//      跳过 ``` / ~~~ 代码围栏 + 行首精确匹配（line.trim() === anchor）+ 取首个命中，
//      彻底杜绝「正文/代码块里出现锚点文字」导致的每轮 +34B 单调膨胀。
//
// 方向：复盘工具 → 知识库（单向、幂等）；库内为只读镜像，绝不回写数据库。
// 铁律（与库内 README 一致）：
//   1) 双链一律 [[文件名]]，全库文件名唯一；
//   2) 四步流闭环：①存原文（90 归档/原件）→ ②结构化笔记 → ③更新索引 → ④审计留痕（本地 logs/sync.log，不进知识库）；
//   3) 隐私红线：纯本地文件写入，零网络请求；本模块不读取、不外传任何记忆内容。
//   4) 单向同步永不删除已生成的 .md；保护锚点之后的用户手写区永不覆盖。
//
// 图谱设计（v45 定稿）：图谱只由「主干节点」构成——分类球 ↔ 标签球 ↔ 每日复盘。
//   严禁把要点长句做成节点（v44 的知识点碎片卡片已废弃；v62 起只报告不删除）。
//
// v49 输入(A)→概念(B)→方法(C)→产出回流(D) 闭环：
//   A 输入：00 收件箱（含 Edge/Web Clipper 剪藏）+ 90 归档/原件
//   B 概念：30 技术专题/<分类|标签>.md 主干节点（本工具自动维护）
//   C 方法：40 项目档案（预留给用户整理的可复用项目模板，只建目录不写）
//   D 产出：50 求职备战（预留用户真实跑通项目的代码与踩坑回流，只建目录不写）
//   同步时自动确保五大核心目录存在（缺失即 mkdir），不改动任何用户手写内容。
//
// 只写以下目录，其余（README.md / 我是谁.md / 00 收件箱 / 40/50 只扫不写）永不触碰：
//   20 学习复盘/每日复盘 · 20 学习复盘/周期总结 · 10 个人记忆/记忆卡片
//   30 技术专题/<分类|标签>.md（主干笔记，根目录；不碰手写笔记）
//   90 归档/原件 · _索引/全部笔记索引.md
//   同步审计（每日复盘篇数 / 安全归档 / 错误）自 v76.58 起**不进知识库**，只写本地 logs/sync.log。
// ============================================================================

import fs from 'node:fs'
import path from 'node:path'
import {
  getRangeRecords,
  listPeriodSummaries,
  listMemoryCards,
  getSetting,
  setSetting
} from './db.js'

// 注入的目录与回收站实现（index.js 启动时调用 initVaultSync；单测可注入 mock）
let dirs = { imagesDir: '', filesDir: '', logsDir: '' }
let trashFileImpl = null

export function setTrashFileImpl(fn) {
  trashFileImpl = typeof fn === 'function' ? fn : null
}

async function defaultTrashFile(absPath) {
  const { shell } = await import('electron')
  await shell.trashItem(absPath)
}

/** 严格校验目标文件位于配置的 Obsidian 仓库根目录内且为 .md 文件 */
export function resolveVaultMdTarget(vaultDir, targetPath) {
  const rootStr = String(vaultDir || '').trim()
  const targetStr = String(targetPath || '').trim()
  if (!rootStr || !targetStr) throw new Error('拒绝空仓库或空文件路径')
  const rootAbs = path.resolve(rootStr)
  const targetAbs = path.resolve(targetStr)
  const rel = path.relative(rootAbs, targetAbs)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`拒绝越界操作仓库外路径：${targetAbs}`)
  }
  if (!targetAbs.toLowerCase().endsWith('.md')) {
    throw new Error(`只允许清理 Markdown (.md) 文件：${targetAbs}`)
  }
  return targetAbs
}

/** 将仓库内已删除/孤立 .md 文件安全移入 Windows 回收站（文件不存在则静默跳过） */
export async function trashVaultFile(vaultDir, targetPath) {
  const targetAbs = resolveVaultMdTarget(vaultDir, targetPath)
  if (!fs.existsSync(targetAbs)) return { trashed: false, missing: true, path: targetAbs }
  const impl = trashFileImpl || defaultTrashFile
  await impl(targetAbs)
  return { trashed: true, missing: false, path: targetAbs }
}

export function initVaultSync({ imagesDir, filesDir, logsDir, trashFile } = {}) {
  dirs = { imagesDir, filesDir, logsDir }
  if (typeof trashFile === 'function') trashFileImpl = trashFile
}

export const VAULT_DEFAULT_PATH = ''

// 允许写入的子目录（相对库根；只在存在库根时按需创建）
const DIR = {
  cards: ['10 个人记忆', '记忆卡片'],
  daily: ['20 学习复盘', '每日复盘'],
  period: ['20 学习复盘', '周期总结'],
  topic: ['30 技术专题'], // v45：知识主干笔记（<分类>.md / <标签>.md）写在本区根目录；子目录是用户手写区，只读不写
  originals: ['90 归档', '原件'],
  index: ['_索引']
}

// ---------------------------------------------------------------------------
// v49 · 卡帕西自生长体系五大核心目录
//   A 输入（剪藏/原件） → B 概念（技术专题主干） → C 方法（套路模板） → D 产出（实战回流）
//   同步启动时自动 mkdir；已存在则跳过。不写文件，只保证目录在。
// ---------------------------------------------------------------------------
const CORE_DIRS = [
  ['00 收件箱'], // A 承接 Edge Web Clipper 剪藏与 AI 提炼（保留既有命名）
  ['20 学习复盘'], // 承接每日复盘与周期总结
  ['30 技术专题'], // B 细分技术标签的大球聚合（[[Shell脚本]] / [[运维技术]]）
  ['40 项目档案'], // C 预留给用户沉淀的可复用项目档案与模板
  ['50 求职备战'], // D 预留给用户真实跑通的项目代码与踩坑经验回流
  ['_索引'] // 总览索引与全局知识图谱目录
]

/** v49 闭环示意（写入索引页顶部，便于 Obsidian 里一眼看清体系） */
const CYCLE_BANNER =
  '> 🔄 **自生长闭环**：输入(A) `00 收件箱` → 概念(B) `30 技术专题` → 方法(C) `40 项目档案` → 产出回流(D) `50 求职备战`'

const TODAY = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// 配置（settings 表：vault_path / vault_autosync）
// ---------------------------------------------------------------------------
// v76.60 物理硬隔离：测试环境强制重定向到沙盒（SR_TEST_VAULT），绝不落到真实知识库。
//   只要 isTestEnv() 成立且设了沙盒 → 返回值就是沙盒路径；没设沙盒则返回空串，
//   由写入口 vaultWriteGuard 统一拒绝（宁可不同步，也绝不写盘）。
function vaultRoot() {
  const sandbox = String(process.env[TEST_VAULT_ENV] || '').trim()
  if (isTestEnv() && sandbox) return sandbox
  if (isTestEnv()) return ''
  if (getSetting('vault_path_cleared') === '1') return ''
  const saved = (getSetting('vault_path') || '').trim()
  return saved || VAULT_DEFAULT_PATH
}
function autoSyncOn() {
  return getSetting('vault_autosync') === '1'
}
export function getVaultConfig() {
  const p = vaultRoot()
  const cleared = getSetting('vault_path_cleared') === '1'
  return { path: p, defaultPath: VAULT_DEFAULT_PATH, cleared, autoSync: autoSyncOn(), exists: Boolean(p) && fs.existsSync(p) }
}
export function setVaultConfig({ path: p, autoSync } = {}) {
  if (typeof p === 'string') {
    const clean = p.trim()
    if (clean) {
      setSetting('vault_path', clean)
      setSetting('vault_path_cleared', '')
    } else {
      setSetting('vault_path', '')
      setSetting('vault_path_cleared', '1')
    }
  }
  if (autoSync !== undefined) setSetting('vault_autosync', autoSync ? '1' : '0')
  return getVaultConfig()
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
/** Windows 文件名非法字符清洗（Obsidian 文件名同时避开 # ^ [ ] | 这类双链干扰字符） */
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * v77.2：`30 技术专题/` 已交还人工维护，同步引擎不再写该目录、也不再生成分类/标签双链。
 * 原 v63 的 `wikiName()`（双链名 = 文件名）随「专题页自动生成」一起下线。
 */

/** YAML frontmatter：数组用块列表（Obsidian 属性面板更清爽），空数组跳过 */
function frontmatter(fields) {
  const lines = ['---']
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) {
      if (!v.length) continue
      lines.push(`${k}:`)
      // v49：数组项统一加引号（Dataview / Obsidian 属性面板解析更稳，含特殊字符也不炸）
      for (const item of v) lines.push(`  - ${quoteYaml(item)}`)
    } else if (typeof v === 'string' && /[:#]/.test(v)) lines.push(`${k}: "${v.replace(/"/g, "'")}"`)
    else lines.push(`${k}: ${v}`)
  }
  lines.push('---')
  return lines.join('\n')
}

/** v49：YAML 标量安全化——含特殊字符或纯数字/布尔样式时加双引号，避免被 YAML 误解析 */
function quoteYaml(s) {
  const str = String(s == null ? '' : s)
  if (!str) return '""'
  if (/^[\s]|[\s]$|[:#\[\]{}",&*!|>%@`'"]/.test(str) || /^(true|false|null|yes|no|on|off)$/i.test(str)) {
    return `"${str.replace(/"/g, '\\"')}"`
  }
  return `"${str}"`
}

/** v49：ISO 风格本地时间戳 YYYY-MM-DD HH:mm:ss（FM created 字段用） */
function nowStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** v49：记录创建时间 → YYYY-MM-DD HH:mm:ss（缺失则回退当天零点） */
function stampFrom(value) {
  if (!value) return `${TODAY()} 00:00:00`
  const s = String(value).trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return s.replace('T', ' ').slice(0, 19) + (s.length < 19 ? ':00' : '')
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`
  return `${TODAY()} 00:00:00`
}

/** v49：自动确保五大核心目录存在（缺失即创建；已存在跳过，绝不改动其内容） */
function ensureCoreDirs(root, stats) {
  let created = 0
  for (const segs of CORE_DIRS) {
    const p = path.join(root, ...segs)
    if (!fs.existsSync(p)) {
      try {
        fs.mkdirSync(p, { recursive: true })
        created += 1
        stats.createdDirs.push(segs.join('/'))
      } catch (err) {
        stats.errors.push(`建目录 ${segs.join('/')}: ${err.message}`)
      }
    }
  }
  return created
}
/** v65：写入退避间隔（毫秒）—— 共 3 次重试，覆盖 Obsidian 渲染 / Git 自动提交 / 杀软扫描的瞬时独占 */
const WRITE_RETRY_DELAYS = [200, 350, 500]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 幂等写入：内容没变就跳过（不碰 mtime，Obsidian 不会无谓重载）。
 *
 * v65 两处加固（审计点 ①）：
 *   1) 写入失败先做 3 次轻量退避重试（200/350/500ms），专治 Windows 上
 *      外部程序（Obsidian 自身渲染、Git 自动提交、杀毒软件）短暂独占文件句柄；
 *   2) 重试仍失败时**只记 stats.errors + 控制台警告，绝不上抛**——
 *      旧实现的 catch 语义是「读不到就当新建」，二次写入若再失败会把异常抛给外层大 try，
 *      于是「一个文件被锁 → 本轮后续主干页 / 索引 / 审计日志全部不做」。
 *      现在单个文件被锁只波及它自己，其余文件照常落盘，下次同步自动补齐。
 *
 * 注意：本函数必须保持 async。重试间隔靠 await 实现；若退回同步函数，
 *      只能用 Atomics.wait / 忙等，会冻结整个主进程 UI（审计结论已明确此红线）。
 * @param {string} file    目标文件绝对路径
 * @param {string} content 期望写入的完整内容
 * @param {object} stats   统计对象（记 updated / created / skipped / errors）
 * @returns {Promise<boolean>} true = 已写入或无需写入；false = 写入失败（已记入 stats.errors）
 */
async function writeIfChanged(file, content, stats) {
  if (!vaultWriteGuard('writeIfChanged')) return false
  let old = null
  try {
    old = fs.readFileSync(file, 'utf8')
  } catch {
    old = null // 不存在或读不到 → 视为新建
  }
  const existed = old !== null
  if (old === content) {
    stats.skipped += 1
    return true
  }
  let lastErr = null
  for (let i = 0; i <= WRITE_RETRY_DELAYS.length; i += 1) {
    const tmpPath = `${file}.tmp.${process.pid}.${Date.now()}`
    try {
      // v76.90 原子写盘（Atomic Write-and-Rename）：先写同目录 .tmp 再 rename 原子替换，
      // 防止与 Obsidian 读取并发时读到半截文件；跨锁失败时清理 .tmp 并安全回退。
      fs.writeFileSync(tmpPath, content, 'utf8')
      try {
        fs.renameSync(tmpPath, file)
      } catch {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* 忽略清理异常 */ }
        fs.writeFileSync(file, content, 'utf8')
      }
      if (existed) stats.updated += 1
      else stats.created += 1
      return true
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* 忽略残留清理 */ }
      lastErr = err
      if (i < WRITE_RETRY_DELAYS.length) await sleep(WRITE_RETRY_DELAYS[i])
    }
  }
  // v65：单文件写入失败绝不中断整轮同步 —— 记入 stats.errors 后继续下一个文件
  const code = lastErr && lastErr.code ? ` [${lastErr.code}]` : ''
  stats.errors.push(`写入失败（本轮跳过，下次同步自动补齐）${path.basename(file)}${code}: ${lastErr && lastErr.message}`)
  console.warn(`[vaultSync] 文件被占用，已跳过：${file}${code}`)
  return false
}
// ---------------------------------------------------------------------------
// v62 · 保护锚点（Protected Anchors）—— 单向同步永不覆盖用户的领地
// ---------------------------------------------------------------------------
// 每次同步都会按数据库整篇重建 md 文件。凡是「锚点标题」及其之后的全部内容，
// 都视为用户手动维护的领地：重建时必须原样搬回，
// 绝不允许被覆盖。各文件的锚点如下：
//   每日复盘 → ## 实战回流与关联方法
//   知识主干 → ## 关联复盘
//   记忆卡片 → ## 关联
// ---------------------------------------------------------------------------
const PROTECT_ANCHORS = {
  // v77：日复盘已改为月度卷轴，保护锚点升级为「页尾手写区」。
  //   daily 保留给历史碎片文件（迁移期兼容），monthly 为现行月度卷轴锚点。
  daily: ['## 实战回流与关联方法'],
  monthly: ['## 手写与回流'],
  card: ['## 关联']
}

/**
 * 从已存在的文件里取回「保护锚点 → 文件末尾」的原文。
 *
 * v65 语法级行扫描（审计点 ②）：旧实现是 `old.indexOf(anchor)` 纯子串匹配，
 * 只要正文、摘要或 ``` 代码块里出现过这串文字就会被当成尾部起点 ——
 * body 每轮由数据库整篇重建、旧 tail 又原样追加，命中一次就
 * **每轮 +34B 单调膨胀且无自愈**（沙箱实测 109→143→177→211）。现在改为逐行扫描：
 *   · 维护 inCodeBlock 围栏状态（`​``` 或 ~~~ 开头的行切换），代码块内一律不参与匹配；
 *   · 仅在非代码块区域做**行首精确匹配**（line.trim() === anchor），
 *     行内引用（如「参考 ## 实战回流与关联方法 一节」）自然落空；
 *   · 仍取**第一个**命中 —— 取最靠前 = 保护范围最大、绝不截断已有正文。
 *     （倒序查找反而危险：用户在手写区再写一次同标题时会丢掉中间内容。）
 *   · 数据安全兜底：若整份文件**找不到**精确锚点（用户可能给标题加了后缀，
 *     如 `## 实战回流与关联方法（我的整理）`），才回退到「行以锚点开头」的宽松匹配，
 *     宁可多保留也不丢掉手写区 —— 精确命中存在时宽松匹配一律不参与。
 * @param {string} file   目标文件绝对路径
 * @param {string[]} anchors 锚点标题候选
 * @returns {string} 以锚点标题开头的原文（无前导空行）；文件不存在或无锚点时返回 ''
 */
function protectTail(file, anchors) {
  let old = ''
  try { old = fs.readFileSync(file, 'utf8') } catch { return '' }
  if (!old) return ''
  const wanted = new Set(anchors)
  const lines = old.split('\n')
  let inCodeBlock = false
  let offset = 0 // 当前行首字符在原文件中的索引（供 slice 精确切分）
  let exactAt = -1 // 行内容 === 锚点（主判据）
  let looseAt = -1 // 行以锚点开头（兜底判据，仅当无精确命中时启用）
  for (const line of lines) {
    const t = line.trim()
    if (/^(```|~~~)/.test(t)) {
      inCodeBlock = !inCodeBlock // 围栏行本身不参与匹配
    } else if (!inCodeBlock) {
      if (exactAt < 0 && wanted.has(t)) exactAt = offset
      if (looseAt < 0) {
        for (const a of anchors) {
          if (t.startsWith(a)) { looseAt = offset; break }
        }
      }
    }
    offset += line.length + 1 // +1 补回 split 掉的 '\n'（CRLF 时 line 含 '\r'，仍精确）
  }
  const at = exactAt >= 0 ? exactAt : looseAt
  if (at < 0) return ''
  return old.slice(at).trimEnd() + '\n'
}

/** 记忆卡片专用入口：抢救「## 关联」及以后的段落（保留人工织的链接） */
function preserveManualSections(file) {
  const tail = protectTail(file, PROTECT_ANCHORS.card)
  return tail ? '\n' + tail : ''
}

/**
 * 把「工具生成的头段」与「保护尾段」拼成最终文件内容。
 * 旧文件里已有锚点（含用户追加内容）→ 原样搬回；否则用默认空锚点骨架。
 */
function joinWithTail(head, prevTail, defaultTail) {
  const tail = (prevTail && prevTail.trim()) || defaultTail
  return head.replace(/\s+$/, '') + '\n\n' + tail.trimEnd() + '\n'
}
function subDir(root, key, extra = []) {
  const p = path.join(root, ...DIR[key], ...extra)
  fs.mkdirSync(p, { recursive: true })
  return p
}

// ---------------------------------------------------------------------------
// ② 每日复盘笔记：一天一篇《YYYY-MM-DD 复盘》
//    v44 排版瘦身：去掉正文重复大标题与机械 FM 字段
//    v45 去碎链化：要点恢复纯文本列表，双链只出现在记录标题（分类 / 标签 主干节点）
// ---------------------------------------------------------------------------

/** 要点树 → 纯文本 Markdown 列表（v45：绝不在要点内容上挂 [[ ]] 双链） */
function renderPointList(nodes, depth, lines) {
  for (const n of nodes) {
    const content = String(n.content || '').trim()
    if (content) lines.push(`${'  '.repeat(depth)}- ${content}`)
    if (n.children && n.children.length) renderPointList(n.children, depth + 1, lines)
  }
}

// ---------------------------------------------------------------------------
// v77 · 月度流水卷轴（取代按天单文件）
//   文件：20 学习复盘/每日复盘/YYYY-MM.md
//   分节：## MM-DD (周X)  —— 标题里不重复年份，年份已在文件名中
//   幂等：整篇按数据库重建（内容不变则 writeIfChanged 直接跳过），
//        同一天永远只会有一个 ## MM-DD 小节，绝无重复堆叠。
//   保护：页尾 `## 手写与回流` 及其后内容原样搬回。
// ---------------------------------------------------------------------------
const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/**
 * 月度卷轴「本月索引」的动态阈值（Q 2026-10-21 定稿）：
 *   当月有记录的天数 >= 15 时，在前言下方自动插入 `## 📑 本月索引`；
 *   少于 15 天则不插入，保持小月份版面极简。
 */
const MONTHLY_TOC_THRESHOLD = 15

/** 'YYYY-MM-DD' → 'YYYY-MM' */
function monthOf(dateStr) {
  return String(dateStr || '').slice(0, 7)
}

/** 'YYYY-MM-DD' → '周三'（用中午 12 点构造，规避时区把日期推前/推后一天） */
function weekdayCN(dateStr) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T12:00:00`)
  return Number.isNaN(d.valueOf()) ? '' : WEEK_CN[d.getDay()]
}

/**
 * 记录标题的分类 / 标签标注。
 *
 * v77.2：**不再生成双链**。`30 技术专题/` 已交还人工维护，同步引擎不再保证那些页面存在，
 * 若继续输出 `[[MySQL]]` 这类链接，删页后会立刻变成死链。
 * 分类与标签改为纯文本，检索交给软件「历史回顾」。
 */
function recordMeta(cat, tag) {
  const parts = []
  if (cat) parts.push(String(cat).trim())
  if (tag && String(tag).trim() !== String(cat || '').trim()) parts.push(String(tag).trim())
  return parts.filter(Boolean)
}

/** 单条打卡记录 → Markdown 行（正文/代码块原样保留，不做任何转义） */
function renderRecordBlocks(r, lines) {
  const cat = r.manual_category || (r.points[0] && r.points[0].category) || ''
  const tag = r.manual_tag || (r.points[0] && r.points[0].tag) || ''
  const time = (r.created_at || '').slice(11, 16)
  const links = recordMeta(cat, tag)
  lines.push(`#### ${time || '记录'}${links.length ? ` · ${links.join(' / ')}` : ''}`, '')
  const content = String(r.content || '').trim()
  if (content) lines.push(content, '')
  if (r.points && r.points.length) {
    const pts = []
    renderPointList(r.points, 0, pts)
    if (pts.length) {
      lines.push('**要点**', '', ...pts, '')
    }
  }
  const attach = []
  for (const img of r.images || []) attach.push(`![[${img}]]`)
  for (const f of r.files || []) {
    const alias = f.original_name ? `[[${f.filename}|${f.original_name}]]` : `[[${f.filename}]]`
    attach.push(alias)
  }
  if (attach.length) lines.push('**附件**', '', ...attach.map((a) => `- ${a}`), '')
}

/**
 * 生成某个月的卷轴全文。
 * @param {string} month 'YYYY-MM'
 * @param {{date: string, records: object[]}[]} days 该月有记录的日期（任意顺序）
 * @param {string} prevTail 旧文件中 `## 手写与回流` 之后的原文
 */
function buildMonthlyNote(month, days, prevTail = '') {
  const sorted = days.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const allRecords = sorted.flatMap((d) => d.records)

  const cats = new Set()
  const tags = new Set(['复盘'])
  for (const r of allRecords) {
    const cat = r.manual_category || (r.points[0] && r.points[0].category) || ''
    const tag = r.manual_tag || (r.points[0] && r.points[0].tag) || ''
    if (cat) cats.add(cat)
    if (tag) tags.add(tag)
  }

  const head = [
    frontmatter({
      type: 'monthly-review',
      period: month,
      created: `${month}-01 00:00:00`,
      // v77：updated 取「本月最后一条记录日期」而非当前时间 ——
      //   否则每次同步内容都变，writeIfChanged 永远无法跳过（假幂等）。
      updated: sorted.length ? sorted[sorted.length - 1].date : `${month}-01`,
      category: [...cats].sort().join(', '),
      tags: [...tags],
      status: 'raw'
    }),
    '',
    `# ${month} 复盘卷轴`,
    '',
    `> 📜 本月 **${sorted.length}** 天有记录、**${sorted.length ? allRecords.length : 0}** 条打卡。` +
      '按日期正序连续阅读。',
    '> ⚙️ 本页由复盘工具按数据库重建（内容不变时不会重复写入）；' +
      '**手写内容请写在页尾「## 手写与回流」一节**，该段不会被覆盖。',
    ''
  ]

  // 动态阈值目录：天数够多才插，避免小月份浪费版面
  if (sorted.length >= MONTHLY_TOC_THRESHOLD) {
    head.push('## 📑 本月索引', '')
    for (const day of sorted) {
      const md = day.date.slice(5)
      const wd = weekdayCN(day.date)
      // 锚点必须与下方分节标题逐字一致：`10-01 (周四)`
      head.push(`- [[${month} 复盘#${md} (${wd})|${md} ${wd}]] · ${day.records.length} 条`)
    }
    head.push('')
  }

  for (const day of sorted) {
    head.push(`## ${day.date.slice(5)} (${weekdayCN(day.date)})`, '')
    // ① 先给结论：当天所有记录的 AI 总结合并为「当日核心认知」
    const summaries = day.records.map((r) => String(r.summary || '').trim()).filter(Boolean)
    if (summaries.length) {
      head.push('### 🤖 当日核心认知', '')
      for (const s of summaries) head.push(`> ${s.replace(/\n/g, '\n> ')}`, '')
    }
    // ② 再给明细：打卡记录 / 代码块 / 要点 / 附件
    head.push('### 打卡记录', '')
    for (const r of day.records) renderRecordBlocks(r, head)
  }

  const defaultTail =
    '## 手写与回流\n\n' +
    '> ✍️ 这一节及其后内容由你维护，复盘工具**永不覆盖**。\n' +
    '> 适合放：本月额外反思、外部资料链接、导师点评、与项目档案的双链回流。'
  return joinWithTail(head.join('\n'), prevTail, defaultTail)
}

// ---------------------------------------------------------------------------
// ②' 知识主干笔记（v45）：分类与标签作为图谱的汇聚球
//    · 分类笔记《运维技术.md》：下辖标签双链清单
//    · 标签笔记《Shell脚本.md》：标注「属于分类: [[运维技术]]」
//    只写 30 技术专题/ 根目录下的这两类节点；用户手写笔记一律不碰。
//    幂等：全量按当前数据库重生成 + writeIfChanged；数据库里不再出现的分类/标签，
//    对应主干笔记 v62 起**不再自动删除**（改由 reportStaleTopics 报告，人工处置）。
//    保护：`## 关联复盘` 及之后的用户手写内容在重生成时原样搬回。
// ---------------------------------------------------------------------------
/** 移动文件（跨目录同盘用 rename；失败回退「复制 + 删源」以防跨盘/被占用） */
function moveFileSafe(from, to) {
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true })
  } catch {
    /* 已存在 */
  }
  let target = to
  if (fs.existsSync(target)) {
    const d = new Date()
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`
    const ext = path.extname(to)
    target = `${to.slice(0, -ext.length)} (${stamp})${ext}`
  }
  try {
    fs.renameSync(from, target)
    return target
  } catch (err) {
    // 跨盘 / 被外部进程短暂占用 → 复制后删源（内容先落地，再摘原路径）
    fs.copyFileSync(from, target)
    fs.unlinkSync(from)
    return target
  }
}


// ---------------------------------------------------------------------------
// v77 · 历史单日复盘碎片的收口（移动归档，绝不 delete）
//   前置条件：该月份的卷轴已成功落盘。否则保留原文件，宁可留碎片也不丢内容。
// ---------------------------------------------------------------------------
const LEGACY_DAILY_RE = /^(\d{4}-\d{2})-\d{2} 复盘\.md$/
// v77.3：归档落点必须放在**点目录**里 —— Obsidian 不索引以 `.` 开头的目录，
//   否则 54 个单日碎片会以真实节点身份重新爬回关系图谱（2026-10-22 实测踩坑）。
const LEGACY_DAILY_ARCHIVE = ['90 归档', '.archive', '05 旧日复盘碎片']

function archiveLegacyDaily(root, dailyDir, monthlyNameSet, stats) {
  let entries = []
  try { entries = fs.readdirSync(dailyDir, { withFileTypes: true }) } catch { return }
  const moved = []
  let archiveDir = null
  for (const e of entries) {
    if (!e.isFile()) continue
    const m = e.name.match(LEGACY_DAILY_RE)
    if (!m) continue
    if (!monthlyNameSet.has(`${m[1]} 复盘`)) continue // 对应月卷轴没写成 → 保留碎片
    const from = path.join(dailyDir, e.name)
    try {
      if (!archiveDir) {
        archiveDir = path.join(root, ...LEGACY_DAILY_ARCHIVE)
        fs.mkdirSync(archiveDir, { recursive: true })
      }
      const to = moveFileSafe(from, path.join(archiveDir, e.name))
      moved.push(path.relative(root, to).replace(/\\/g, '/'))
      stats.removed += 1
    } catch (err) {
      stats.errors.push(`旧日复盘归档失败（已保留）${e.name}: ${err && err.message}`)
    }
  }
  if (moved.length) {
    const line = `[安全归档] ${moved.length} 个单日复盘碎片已并入月度卷轴，原件移至 ${LEGACY_DAILY_ARCHIVE.join('/')}/`
    stats.archiveLog.push(line)
    console.log(`[学习复盘工具] ${line}`)
  }
}

// ---------------------------------------------------------------------------
// ② 周期总结笔记：双来源合并
//    · period_summaries 表（唯一真实来源；v76.62 起已移除 records 镜像行死代码）
//    命名：month《YYYY-MM 周期总结》/ week《YYYY 第W周 周期总结》/ year《YYYY 年度周期总结》
// ---------------------------------------------------------------------------
function isoWeek(dstr) {
  const d = new Date(dstr + 'T12:00:00')
  const target = new Date(d.valueOf())
  const dayNr = (d.getDay() + 6) % 7
  target.setDate(target.getDate() - dayNr + 3)
  const firstThursday = new Date(target.getFullYear(), 0, 4)
  const diff = target - firstThursday
  return 1 + Math.round((diff / 86400000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7)
}

function periodNameFor(type, dateStr) {
  const start = (dateStr || '').slice(0, 10)
  if (type === 'month') return `${start.slice(0, 7)} 周期总结`
  if (type === 'year') return `${start.slice(0, 4)} 年度周期总结`
  if (type === 'week') return `${start.slice(0, 4)} 第${isoWeek(start)}周 周期总结`
  return `${start} 周期总结`
}

/** 收集全库笔记名（不含 .md 后缀），用于判断一条双链是否还有落点 */
function collectVaultNoteNames(root) {
  const names = new Set()
  const walk = (d) => {
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.md')) names.add(e.name.slice(0, -3))
    }
  }
  walk(root)
  return names
}

/**
 * v77.2：把指向「已不存在笔记」的双链退化为纯文本。
 *   `30 技术专题/` 交还人工后，历史总结正文里仍可能写着 `[[Linux]]` 这类旧链接；
 *   直接删页会留下死链，因此在渲染期统一兜底。
 * 保护：代码围栏内的 `[[ ]]`（Shell 的 `if [[ ]]`、Python 二维列表）一律不动；图片/附件链接不动。
 */
function unwrapDeadLinks(text, names) {
  const src = String(text || '')
  if (!src.includes('[[')) return src
  const lines = src.split('\n')
  let inFence = false
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      return line.replace(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g, (m, target) => {
        const t = String(target).trim()
        if (!t) return m
        if (/\.[A-Za-z0-9]{2,5}$/.test(t)) return m // 附件 / 图片
        if (names.has(t)) return m
        const alias = m.match(/\[\[[^\]|#]+\|([^\]]+)\]\]/)
        return alias ? alias[1] : t
      })
    })
    .join('\n')
}

function buildPeriodNote(entry, dailyNamesByDate, knownNames = new Set()) {
  const start = entry.start
  const end = entry.end
  // 关联：区间内的月份卷轴（v77 起日复盘合并为月度卷轴，同一个月只列一次）
  const links = []
  const seenMonth = new Set()
  let dayCount = 0
  for (const [date, name] of dailyNamesByDate) {
    if (date >= start && date <= end) {
      dayCount += 1
      if (!seenMonth.has(name)) {
        seenMonth.add(name)
        links.push(name)
      }
    }
  }
  const label = entry.label ? `（${entry.label}）` : ''
  const parts = []
  entry.parts.forEach((p, i) => {
    if (entry.parts.length > 1) {
      parts.push(`## 部分 ${i + 1}${p.range ? `（${p.range}）` : ''}${p.time ? ` · ${String(p.time).slice(0, 10)}` : ''}`, '')
    }
    parts.push(unwrapDeadLinks(String(p.content || '').trim(), knownNames), '')
    if (p.summary) parts.push('> 🤖 ' + String(p.summary).replace(/\n/g, '\n> '), '')
  })
  // v76.62 靶点2 · 记录数口径修正：
  //   旧值取 `entry.parts.length` —— 而 parts 只装「周期总结正文」这一个元素，
  //   于是每篇周期总结的「记录数」永远显示 1，与 UI 上「共 N 条记录」严重不符。
  //   新口径与 UI **严格一致**：条数 = 生成时统计的打卡条数（period_summaries.record_count），
  //   天数 = 区间内实际有每日复盘的天数（links.length，与「## 关联」列出的篇数同源）。
  //   呈现为「X 条记录（共 Y 天）」；缺失（老数据 record_count=0）时回退按天数表达，绝不显示 0。
  const recCount = Number(entry.recordCount) || 0
  // v77：dayCount 仍是「有记录的天数」，links 现在是「涉及的月份卷轴」（去重后）
  const countText = recCount > 0
    ? (dayCount > 0 ? `${recCount} 条记录（共 ${dayCount} 天）` : `${recCount} 条记录`)
    : (dayCount > 0 ? `${dayCount} 天` : undefined)
  return [
    frontmatter({
      类型: '周期总结',
      周期: entry.type,
      范围: `${start}${end && end !== start ? ' ~ ' + end : ''}`,
      记录数: countText,
      标签: ['周期总结', entry.type],
      来源: `复盘工具 #${entry.ids.join(', #')}`,
      更新: TODAY()
    }),
    '',
    `# ${entry.name}${label}`,
    '',
    parts.join('\n'),
    links.length ? `## 关联\n\n${links.map((n) => `- [[${n}]]`).join('\n')}\n` : ''
  ].join('\n')
}

// ---------------------------------------------------------------------------
// ③ 全部笔记索引（唯一允许整页重写的索引页）
// ---------------------------------------------------------------------------
function scanManualNotes(root, skipPaths) {
  // 30 技术专题 / 40 项目档案 / 50 求职备战：用户手写区，只扫描列出，不写
  // （v45：30 区里由工具自动生成的主干笔记跳过——它们在索引「知识主干」分组里有专属树）
  const areas = [
    ['30 技术专题', 'topics'],
    ['40 项目档案', 'projects'],
    ['50 求职备战', 'career']
  ]
  const result = { topics: [], projects: [], career: [] }
  for (const [dir, key] of areas) {
    const abs = path.join(root, dir)
    const files = []
    const walk = (d) => {
      let entries = []
      try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.isDirectory()) walk(path.join(d, e.name))
        else if (e.name.endsWith('.md')) {
          const full = path.join(d, e.name)
          if (skipPaths && skipPaths.has(full)) continue
          files.push(e.name.replace(/\.md$/, ''))
        }
      }
    }
    walk(abs)
    result[key] = files.sort()
  }
  return result
}

function buildIndexPage(root, dailyNames, periodNames, cards, skipPaths) {
  const manual = scanManualNotes(root, skipPaths)
  const sections = []

  // 1. 顶层 Callout：第二大脑闭环流向与快速入口
  sections.push(
    '> [!abstract] **第二大脑闭环流向 (Knowledge Life Cycle)**',
    '> ```',
    '> 📥 00 收件箱 (原料输入) ──> 🧠 30 技术专题 (概念体系) ──> 🛠 40 项目档案 (实操模板) ──> 💼 50 求职备战 (产出回流)',
    '> ```',
    '> 📌 **快捷入口**：[[首页]] · [[README|知识库说明]]',
    ''
  )

  // 2. 技术专题（v77.2：该目录已完全由人工维护，这里只做只读罗列，不再有「主干/标签」自动树）
  sections.push(
    '## 一、技术专题（人工维护）',
    '',
    '> [!tip] 💡 **说明**：`30 技术专题/` 由人手工沉淀，复盘流水请到软件「历史回顾」里查。',
    '',
    '| 专题页 | 属性 |',
    '|:---|:---:|'
  )
  if (manual.topics.length) {
    for (const f of manual.topics) {
      sections.push(`| [[${f}]] | 🟢 人工维护 |`)
    }
  } else {
    sections.push('| （暂无） | — |')
  }
  sections.push('')

  // 3. 自研工程与实操资产
  sections.push(
    '## 二、自研工程与实操资产 (Projects & Practices)',
    '',
    '> [!note] 🛠 **工程沉淀**：自研系统架构、环境配置模板与自动化巡检资产。',
    ''
  )
  if (manual.projects.length) {
    for (const f of manual.projects) {
      sections.push(`- [[${f}]]`)
    }
  } else {
    sections.push('- （暂无）')
  }
  sections.push('')

  // 4. 求职备战资产
  sections.push(
    '## 三、求职备战资产 (Career & Output)',
    '',
    '> [!quote] 💼 **目标岗位**：DevOps / 运维工程师实习 · 成果沉淀与面试素材。',
    ''
  )
  if (manual.career.length) {
    for (const f of manual.career) {
      sections.push(`- [[${f}]]`)
    }
  } else {
    sections.push('- （暂无）')
  }
  sections.push('')

  // 5. 复盘演进与周期归纳（可折叠 Callout）
  sections.push(
    '## 四、复盘演进与周期归纳 (Timeline)',
    '',
    `> [!example]- 📜 月度复盘卷轴（共 ${dailyNames.length} 个月 · 点击展开）`
  )
  if (dailyNames.length) {
    for (const n of dailyNames) {
      sections.push(`> - [[${n}]]`)
    }
  } else {
    sections.push('> - （暂无）')
  }
  sections.push('')

  sections.push(
    '> [!info] 📆 周期总结脉络 (周 / 月 / 年收敛)'
  )
  if (periodNames.length) {
    for (const n of periodNames) {
      sections.push(`> - [[${n}]]`)
    }
  } else {
    sections.push('> - （暂无）')
  }
  sections.push('')

  // 6. 个人记忆底座（隐私红线）
  const seenCards = new Set(['我是谁'])
  const cardLinks = ['[[我是谁]]']
  for (const c of cards) {
    if (seenCards.has(c)) continue
    seenCards.add(c)
    cardLinks.push(`[[${c}]]`)
  }
  sections.push(
    '## 五、个人记忆底座（隐私红线 · 仅本地只读镜像）',
    '',
    '> [!warning] **隐私边界提示**：本区域遵循库宪法第三铁律，严禁外部 API 读取或外发。',
    `> 包含画像与本地卡片：${cardLinks.join(' · ')}`,
    ''
  )

  return [
    frontmatter({
      type: 'index',
      created: nowStamp(),
      category: '索引',
      tags: ['MOC', '导航中枢', '自动生成'],
      status: 'managed'
    }),
    '',
    '# 🧭 全部笔记索引 · 全局知识中枢',
    '',
    '> ⚙️ 本页由复盘工具自动重建，请勿手动编辑。生成时间：' + TODAY(),
    '',
    sections.join('\n')
  ].join('\n')
}

// ---------------------------------------------------------------------------
// ① 原件归档：images / files 复制进 90 归档/原件（同名同大小则跳过）
// ---------------------------------------------------------------------------
function syncOriginals(root, stats) {
  const dest = subDir(root, 'originals')
  for (const srcDir of [dirs.imagesDir, dirs.filesDir]) {
    let entries = []
    try { entries = fs.readdirSync(srcDir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isFile()) continue // 跳过 images/deleted 等子目录
      const src = path.join(srcDir, e.name)
      const dst = path.join(dest, e.name)
      try {
        const s1 = fs.statSync(src)
        if (fs.existsSync(dst)) {
          const s2 = fs.statSync(dst)
          if (s2.size === s1.size) { stats.skipped += 1; continue }
        }
        fs.copyFileSync(src, dst)
        stats.copied += 1
      } catch (err) {
        stats.errors.push(`原件 ${e.name}: ${err.message}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// v76.58 · 同步审计：从知识库剥离，改投**软件本地日志**（logs/sync.log）
//   原「60 流水账/<年>/<年-月>.md」把机器计数（每日复盘 xx 篇 · 周期总结 xx 篇 …）与
//   [安全归档] 记录倒进知识库：没人读、没有双链，在关系图谱上就是**孤立悬空噪点**
//   （v76.58 全库体检：全库唯一孤立节点正是 60 流水账/2026/2026-10.md）。
//   现在同步状态 / 安全归档 / 错误一律只写本地文件，知识库只留真正给人读的笔记。
// ---------------------------------------------------------------------------
const SYNC_LOG_MAX_BYTES = 1024 * 1024 // 超过 1MB 轮转为 sync.old.log

/**
 * 同步审计写本地文件（同步 IO，失败绝不上抛 —— 审计不该拖垮同步本身）。
 * @param {string[]} lines 每行一条；自动加 ISO 时间戳前缀
 */
function appendSyncLog(lines) {
  const dir = dirs.logsDir
  if (!dir || !lines || !lines.length) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'sync.log')
    try {
      const st = fs.statSync(file)
      if (st.size > SYNC_LOG_MAX_BYTES) fs.renameSync(file, path.join(dir, 'sync.old.log'))
    } catch (_) {
      /* 首次写：文件还不存在，正常 */
    }
    const stamp = new Date().toISOString()
    fs.appendFileSync(file, lines.map((l) => `[${stamp}] ${l}`).join('\n') + '\n', 'utf8')
  } catch (err) {
    console.warn('[vaultSync] 同步日志写入失败（已忽略）:', err && err.message)
  }
}

/** 一轮同步的审计留痕：摘要一行 + 安全归档逐条 + 错误逐条 */
function writeSyncAudit(stats) {
  const lines = []
  lines.push(
    `同步完成：新建 ${stats.created || 0} · 更新 ${stats.updated || 0} · 未变 ${stats.skipped || 0} · 原件 +${stats.copied || 0}` +
      ` · 移除 ${stats.removed || 0} · 每日复盘 ${stats.daily || 0} · 周期总结 ${stats.period || 0}` +
      ` · 知识主干 ${stats.backbone || 0} · 记忆卡 ${stats.cards || 0}`
  )
  for (const l of stats.archiveLog || []) if (l) lines.push(l)
  for (const e of stats.errors || []) if (e) lines.push(`[错误] ${e}`)
  appendSyncLog(lines)
}

// ---------------------------------------------------------------------------
// 主流程：syncVaultNow
// 必须保持 async：renderer 侧走 IPC await，主进程自动同步走 .catch()，
// 若退回同步函数，scheduleVaultSync 里的 .catch 会抛
// 「syncVaultNow(...).catch is not a function」未捕获异常（主进程崩溃弹窗）。
// ---------------------------------------------------------------------------
// v76.57 防空保护①：测试实例严禁触发知识库同步。
//   核验脚本 spawn 的实例带 --remote-debugging-port / 临时 --user-data-dir —— 其中的测试造数
//   一旦被同步，会在知识库生成主干页/复盘 md；测试自愈删库后这些 md 因 v62「零硬删」保护残留，
//   空壳再被反复检出-归档-同名加时间戳堆积（v76.52~55 的 _archive 七副本与 2099 复盘残留即此根因）。
//   正式实例（用户双击启动）不带这些参数，不受影响。
//
// v76.60 防空保护②（物理硬隔离）：v76.57 只拦「带调试参数的实例」，但绕开它的测试
//   （.mjs 直调 syncVaultNow／NODE_ENV=test 的套件／其它脚本）**照样写真库** ——
//   附件副本一旦落进 90 归档/原件，而 teardown 只回滚 SQLite 却把物理文件遗弃，
//   就成永久幽灵（v76.60 因此从原件清出 76 个无主附件 / 12.36MB）。
//   本版加两道闸：
//     ① isTestEnv()：argv 调试参数 / NODE_ENV=test / 设了 SR_TEST_VAULT —— 任一命中即视为测试环境；
//     ② vaultRoot() 强制重定向沙盒 + vaultWriteGuard() 在**每个写入口**统一放行/拒绝。
//   沙盒路径必须显式给出；未给则一律不写。沙盒 == 真库路径时直接抛错（红线不可越）。
export const TEST_VAULT_ENV = 'SR_TEST_VAULT'

function isTestInstance() {
  return process.argv.some((a) => /^--remote-debugging-port=/.test(a) || /^--user-data-dir=/.test(a))
}

/** 是否为测试环境（argv 调试参数 / NODE_ENV=test / 显式设了沙盒路径） */
export function isTestEnv() {
  return isTestInstance() || process.env.NODE_ENV === 'test' || !!String(process.env[TEST_VAULT_ENV] || '').trim()
}

/**
 * 写入口统一闸门。返回 true = 允许继续；false = 拒绝本次写操作。
 * 测试环境且配了沙盒 → 放行（此时 vaultRoot() 已指向沙盒）；
 * 测试环境但没配沙盒 → 拒绝；沙盒 == 真实知识库 → 抛错。
 */
function vaultWriteGuard(entry) {
  if (!isTestEnv()) return true
  const sandbox = String(process.env[TEST_VAULT_ENV] || '').trim()
  if (!sandbox) {
    console.log(`[学习复盘工具] [vaultSync] 测试环境（${entry}）未配置 ${TEST_VAULT_ENV} 沙盒 —— 拒绝写入，防空保护生效`)
    return false
  }
  if (VAULT_DEFAULT_PATH && path.resolve(sandbox).toLowerCase() === path.resolve(VAULT_DEFAULT_PATH).toLowerCase()) {
    throw new Error(`[vaultSync] ${TEST_VAULT_ENV} 不得等于真实知识库路径（物理硬隔离红线）：${sandbox}`)
  }
  console.log(`[学习复盘工具] [vaultSync] 测试环境（${entry}）已重定向沙盒：${sandbox}`)
  return true
}

// v76.90 单飞互斥锁（Single-Flight Mutex）：防止本机防抖与手机端节流双调度器并发重入 syncVaultNow
let isSyncing = false
let pendingResync = false
let activeSyncPromise = null

export async function syncVaultNow() {
  if (!vaultWriteGuard('syncVaultNow')) return
  if (isSyncing && activeSyncPromise) {
    pendingResync = true
    return activeSyncPromise
  }
  isSyncing = true
  activeSyncPromise = (async () => {
    try {
      let lastRes
      do {
        pendingResync = false
        lastRes = await runSyncVaultCore()
      } while (pendingResync && vaultWriteGuard('syncVaultNow'))
      return lastRes
    } finally {
      isSyncing = false
      activeSyncPromise = null
    }
  })()
  return activeSyncPromise
}

async function scanDirAndTrashOrphans(root, targetDir, expectedNames, label, stats) {
  let entries = []
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue
    if (expectedNames.has(e.name)) continue
    const abs = path.join(targetDir, e.name)
    try {
      const res = await trashVaultFile(root, abs)
      if (res && res.trashed) {
        stats.removed += 1
        stats.archiveLog.push(`[回收站] ${label} → Windows 回收站：${e.name}`)
      }
    } catch (err) {
      stats.errors.push(`清理${label}(${e.name}): ${err.message}`)
    }
  }
}

export async function cleanupVaultOrphans(root, { expectedDaily = new Set(), expectedPeriod = new Set(), expectedCards = new Set() }, stats = { removed: 0, archiveLog: [], errors: [] }) {
  await scanDirAndTrashOrphans(root, subDir(root, 'daily'), expectedDaily, '已删日复盘/空月卷轴', stats)
  await scanDirAndTrashOrphans(root, subDir(root, 'period'), expectedPeriod, '已删周期总结', stats)
  await scanDirAndTrashOrphans(root, subDir(root, 'cards'), expectedCards, '已删记忆卡片', stats)
}

async function runSyncVaultCore() {
  const root = vaultRoot()
  if (!fs.existsSync(root)) throw new Error(`知识库目录不存在：${root}（请先在设置里填写正确路径）`)

  const stats = { created: 0, updated: 0, skipped: 0, copied: 0, removed: 0, daily: 0, period: 0, backbone: 0, cards: 0, createdDirs: [], stale: [], archived: [], archiveLog: [], errors: [] }

  // ---- 0) 卡帕西体系五大核心目录：缺失即自动初始化（不改动已有目录内容） ----
  try {
    ensureCoreDirs(root, stats)
  } catch (err) {
    stats.errors.push(`核心目录初始化: ${err.message}`)
  }

  // ---- 月度复盘卷轴（v77：彻底取代按天单文件） ----
  try {
    const dailyDir = subDir(root, 'daily')
    const all = getRangeRecords('2000-01-01', '2999-12-31')
    const byMonth = new Map() // 'YYYY-MM' -> Map('YYYY-MM-DD' -> records)
    for (const r of all) {
      const m = monthOf(r.record_date)
      if (!byMonth.has(m)) byMonth.set(m, new Map())
      const dm = byMonth.get(m)
      if (!dm.has(r.record_date)) dm.set(r.record_date, [])
      dm.get(r.record_date).push(r)
    }
    const dailyNames = [] // [name, month] 供周期总结关联 & 索引
    const writtenDailyNames = new Set()
    const expectedDailyFiles = new Set()
    for (const [month, dayMap] of [...byMonth.entries()].sort()) {
      const days = [...dayMap.entries()].map(([date, records]) => ({ date, records }))
      const name = `${month} 复盘`
      dailyNames.push([name, month])
      expectedDailyFiles.add(`${name}.md`)
      const file = path.join(dailyDir, `${name}.md`)
      const prevTail = protectTail(file, PROTECT_ANCHORS.monthly)
      const wrote = await writeIfChanged(file, buildMonthlyNote(month, days, prevTail), stats)
      if (wrote) {
        writtenDailyNames.add(name)
        stats.daily += 1
      }
    }
    dailyNames.sort((a, b) => (a[1] < b[1] ? 1 : -1))
    // v77：历史单日碎片仅在「对应月份卷轴已落盘（writeIfChanged 返回 true）」后归档（移动，绝不 delete）
    archiveLegacyDaily(root, dailyDir, writtenDailyNames, stats)

    // ---- 30 技术专题：v77.2 起彻底交还人工维护 ----
    //   同步引擎不再创建 / 更新 / 归档该目录下的任何文件。
    //   复盘流水与标签筛选由软件「历史回顾」承担；Obsidian 只保留月度卷轴与人工沉淀。
    const generatedPaths = new Set()

    // ---- 周期总结（唯一来源：period_summaries 表） ----
    const periodDir = subDir(root, 'period')
    const periodNames = []
    const dailyNamesByDate = new Map()
    for (const r of all) {
      if (r && r.record_date && !dailyNamesByDate.has(r.record_date)) {
        dailyNamesByDate.set(r.record_date, `${monthOf(r.record_date)} 复盘`)
      }
    }
    const periodMap = new Map()
    const expectedPeriodFiles = new Set()
    for (const s of listPeriodSummaries({ limit: null })) {
      const name = safeName(periodNameFor(s.period_type, s.period_start))
      if (!periodMap.has(name)) {
        periodMap.set(name, { name, type: s.period_type, start: s.period_start, end: s.period_end, label: s.period_label || '', ids: [], parts: [], recordCount: 0 })
      }
      const e = periodMap.get(name)
      e.ids.push(s.id)
      if (s.period_start < e.start) e.start = s.period_start
      if (s.period_end > e.end) e.end = s.period_end
      e.recordCount = Math.max(e.recordCount || 0, Number(s.record_count) || 0)
      e.parts.push({ range: s.period_label, time: s.generated_at, content: s.content, summary: '' })
      expectedPeriodFiles.add(`${name}.md`)
    }

    // ---- 记忆卡片集合计算 & 移入回收站清理（先清理孤立/已删笔记，再统计现存笔记名与重建索引） ----
    const cardsList = listMemoryCards()
    const expectedCardFiles = new Set()
    for (const card of cardsList) {
      const name = safeName(card.title)
      if (name) expectedCardFiles.add(`${name}.md`)
    }
    await cleanupVaultOrphans(root, {
      expectedDaily: expectedDailyFiles,
      expectedPeriod: expectedPeriodFiles,
      expectedCards: expectedCardFiles
    }, stats)

    // v77.2：全库笔记名快照 —— 供周期总结正文把「已不存在的双链」退化为纯文本
    const knownNames = collectVaultNoteNames(root)
    for (const e of periodMap.values()) {
      periodNames.push(e.name)
      await writeIfChanged(path.join(periodDir, `${e.name}.md`), buildPeriodNote(e, dailyNamesByDate, knownNames), stats)
      stats.period += 1
    }

    // ---- 记忆卡片（只读镜像；保留旧文件里手工写的「## 关联」段） ----
    const cardsDir = subDir(root, 'cards')
    const cardNames = []
    for (const card of cardsList) {
      const name = safeName(card.title)
      if (!name) continue
      cardNames.push(name)
      const file = path.join(cardsDir, `${name}.md`)
      const manual = preserveManualSections(file)
      const detail = String(card.detail || '').trim()
      const content = [
        frontmatter({
          类型: '个人记忆卡片',
          分类: card.category,
          排序: card.sort_order,
          标签: ['个人记忆'],
          来源: `复盘工具 memory_cards #${card.id}`,
          更新: String(card.updated_at || TODAY()).slice(0, 10)
        }),
        '',
        `# ${card.title}`,
        '',
        card.summary ? `> ${card.summary}` : '',
        '',
        detail,
        manual
      ].filter((x) => x !== '').join('\n').replace(/\n{3,}/g, '\n\n') + '\n'
      await writeIfChanged(file, content, stats)
      stats.cards += 1
    }

    // ---- 原件归档（四步流第①步） ----
    syncOriginals(root, stats)

    // ---- 索引重建（四步流第③步） ----
    const indexDir = subDir(root, 'index')
    await writeIfChanged(
      path.join(indexDir, '全部笔记索引.md'),
      buildIndexPage(root, dailyNames.map((n) => n[0]), periodNames, cardNames, generatedPaths),
      stats
    )

    // ---- 审计留痕（v76.58：改投本地 logs/sync.log；知识库不再出现机器流水账） ----
    writeSyncAudit(stats)
  } catch (err) {
    stats.errors.push(err.message)
  }

  return { ...stats, root }
}

// ---------------------------------------------------------------------------
// 自动同步（去抖）：挂在你保存/总结/改卡之后，失败只打日志不惊扰界面
// ---------------------------------------------------------------------------
let timer = null
export function scheduleVaultSync(delay = 2500) {
  if (!vaultWriteGuard('scheduleVaultSync')) return // v76.57 防空① + v76.60 硬隔离②
  if (!autoSyncOn()) return
  clearTimeout(timer)
  // 防御性编码：无论 syncVaultNow 是 async 还是同步抛错，都在这里兜住，
  // 绝不让异常冒泡到定时器回调（会触发 Electron 主进程未捕获异常弹窗）。
  timer = setTimeout(async () => {
    try {
      if (typeof syncVaultNow === 'function') await syncVaultNow()
    } catch (err) {
      console.error('[vaultSync] 自动同步失败:', err && err.message ? err.message : err)
    }
  }, delay)
}

// ---------------------------------------------------------------------------
// v76.26 · 手机端联动增量同步
// ---------------------------------------------------------------------------
// 需求：手机端保存成功 → Server 广播 → 电脑端 0.5s 内静默刷新界面（v76.21 已做）
//      → **同一事件还要把刚才的变动落到 Obsidian 知识库**（本轮补齐的闭环）。
//
// 设计要点：
//   · 与 scheduleVaultSync 分开：那个挂在「本机用户操作」后（防抖 2.5s），
//     这个挂在「手机端推来的 records:changed」后（防抖 800ms，需求指定）；
//     两者共用同一个底层 syncVaultNow（全量幂等重建 + writeIfChanged，
//     未变的文件只统计 skipped 不落盘），所以重复触发不会产生写入风暴。
//   · 合并窗口：手机端连拍多条会连续推事件，800ms 防抖把它们合并成一次同步。
//   · 节流兜底：即使防抖被绕过（如长间隔连拍），也用 MIN_INTERVAL 保证
//     「两次真实同步之间至少隔 5s」，避免 Obsidian 侧被高频重建刷屏。
//   · 失败只打日志 —— 手机端保存的主流程已经成功返回，知识库同步不能反噬它。
let mobileTimer = null
let lastMobileSyncAt = 0
const MOBILE_SYNC_DEBOUNCE = 800
const MOBILE_SYNC_MIN_INTERVAL = 5000

/** 供核验/状态面板读取：手机端联动的开启状态与最近一次结果 */
let lastMobileSyncResult = null
export function getMobileSyncStatus() {
  return {
    enabled: autoSyncOn(),
    debounceMs: MOBILE_SYNC_DEBOUNCE,
    minIntervalMs: MOBILE_SYNC_MIN_INTERVAL,
    pending: mobileTimer !== null,
    last: lastMobileSyncResult
  }
}

/**
 * 手机端变更 → 知识库增量同步（防抖 800ms + 最小间隔 5s）。
 * @param {{silent?: boolean}} [opts]
 * @returns {boolean} 是否已排入队列（false = 未开启自动同步，调用方可据此跳过）
 */
export function scheduleMobileVaultSync(opts = {}) {
  if (!vaultWriteGuard('scheduleMobileVaultSync')) return // v76.57 防空① + v76.60 硬隔离②
  if (!autoSyncOn()) {
    lastMobileSyncResult = { at: Date.now(), ok: false, reason: 'autoSyncOff' }
    return false
  }
  clearTimeout(mobileTimer)
  mobileTimer = setTimeout(async () => {
    mobileTimer = null
    const wait = MOBILE_SYNC_MIN_INTERVAL - (Date.now() - lastMobileSyncAt)
    if (wait > 0) await sleep(wait)
    try {
      const r = await syncVaultNow()
      lastMobileSyncAt = Date.now()
      lastMobileSyncResult = {
        at: lastMobileSyncAt,
        ok: true,
        trigger: 'mobile',
        created: r.created,
        updated: r.updated,
        skipped: r.skipped,
        archived: (r.archived || []).length,
        errors: (r.errors || []).length
      }
      console.log(
        `[学习复盘工具] 手机端联动同步完成：新建 ${r.created} · 更新 ${r.updated} · 未变 ${r.skipped}` +
          ((r.archived || []).length ? ` · 安全归档 ${r.archived.length}` : '')
      )
    } catch (err) {
      lastMobileSyncAt = Date.now()
      lastMobileSyncResult = { at: lastMobileSyncAt, ok: false, reason: 'error', message: err && err.message }
      console.error('[vaultSync] 手机端联动同步失败:', err && err.message ? err.message : err)
    }
  }, MOBILE_SYNC_DEBOUNCE)
  return true
}
