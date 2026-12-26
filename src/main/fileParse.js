// ============================================================================
// fileParse.js —— 文件解析模块（运行在主进程）
// ----------------------------------------------------------------------------
// 把上传的文档 / 代码文件解析成文本，供「生成总结」时连同用户输入一起发给 AI，
// 以及存入 record_files 表供后续追溯与补做复用。
//
// v2（2026-09-08）：PDF / DOCX 升级为「结构化 Markdown」
//   - PDF：用 pdf-parse 自带的 pdf.js（v2.0.550）取 getTextContent() 的
//          坐标 / 字号 / 字体，按规则推断标题层级、段落、列表与简单表格。
//          ⚠️ 不引入新依赖：pdf.js 就躺在 node_modules/pdf-parse/lib/pdf.js 里。
//   - DOCX：mammoth.convertToMarkdown（同一个包自带，此前只用了 extractRawText）。
//   - 兜底：扫描件 / 无文字层 / 推断异常 → 静默降级为旧版纯文本抽取，
//          不抛错、不阻断上传流程。
// ============================================================================

import pdfParse from 'pdf-parse'
import mammoth from 'mammoth'

/** 允许上传的文件扩展名白名单（文档 + 常见代码/配置文本格式） */
export const ALLOWED_FILE_EXTS = [
  'txt', 'md', 'pdf', 'docx',
  'js', 'ts', 'py', 'sh', 'json', 'sql', 'yaml', 'yml',
  'css', 'html', 'xml', 'ini', 'conf', 'log', 'csv',
  'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php', 'toml'
]

/** 单文件最大体积（字节） */
const MAX_FILE_SIZE = 15 * 1024 * 1024

/** 解析出的文本最多保留多少字符（128KB，容纳结构化 Markdown 的语法符号） */
const MAX_TEXT = 128 * 1024

/** 超长截断时追加的提示 */
const TRUNCATE_NOTE = '\n\n*(注：内容过长，已截取前 128KB 结构化内容)*'

/** 结构化解析结果少于这个有效字符数，判定为「没抽出东西」→ 降级 */
const MIN_USEFUL_CHARS = 20

/** 单份 PDF 最多处理多少页，防止超大文档卡死 */
const MAX_PDF_PAGES = 300

/** 是否是需要二进制解析库的文档类型 */
export function isBinaryDoc(ext) {
  return ['pdf', 'docx'].includes(String(ext || '').toLowerCase())
}

/**
 * 把文件字节解析成文本（PDF/DOCX → 结构化 Markdown，其余按 UTF-8 读取）。
 * @param {Buffer} buf 文件字节
 * @param {string} ext 扩展名（不含点，小写）
 * @returns {Promise<{text:string, truncated:boolean, engine:string}>}
 */
export async function parseFileToText(buf, ext) {
  const e = String(ext || '').toLowerCase()
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new Error('文件内容为空或读取失败')
  }
  if (buf.length > MAX_FILE_SIZE) {
    throw new Error('文件超过 15MB，请压缩后再上传')
  }

  let text = ''
  let engine = 'text'
  try {
    if (e === 'pdf') {
      const r = await parsePdf(buf)
      text = r.text
      engine = r.engine
    } else if (e === 'docx') {
      const r = await parseDocx(buf)
      text = r.text
      engine = r.engine
    } else {
      // 文本类文件：按 UTF-8 读取（.md 原样保留，不做任何转换）
      text = buf.toString('utf8')
    }
  } catch (err) {
    // 解析失败：不阻断主流程，返回空文本并附提示（调用方决定是否继续）
    throw new Error(`文件解析失败（.${e}）：${err && err.message ? err.message : '未知错误'}`)
  }

  // 规范化：去 BOM、去 NUL、统一换行
  text = text.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n?/g, '\n')

  let truncated = false
  if (text.length > MAX_TEXT) {
    text = truncateAtParagraph(text, MAX_TEXT)
    truncated = true
  }
  return { text, truncated, engine }
}

/**
 * 超长时在「最近的段落换行处」截断，避免把一行字拦腰砍断。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncateAtParagraph(text, max) {
  const head = text.slice(0, max)
  const p = head.lastIndexOf('\n\n')
  const n = head.lastIndexOf('\n')
  const cut = p > max * 0.5 ? p : (n > max * 0.5 ? n : -1)
  return (cut > 0 ? head.slice(0, cut) : head) + TRUNCATE_NOTE
}

// ============================================================================
// DOCX：mammoth.convertToMarkdown（保留标题层级 / 列表 / 表格 / 加粗）
// ============================================================================

/**
 * @param {Buffer} buf
 * @returns {Promise<{text:string, engine:string}>}
 */
async function parseDocx(buf) {
  try {
    const r = await mammoth.convertToMarkdown({ buffer: buf })
    const md = r && typeof r.value === 'string' ? r.value : ''
    // 只要没抛错且抽出了内容就用 Markdown（convertToMarkdown 与 extractRawText 走同一套
    // 解析内核，只是输出渲染不同，所以不必按字符数设阈值，短文档也能保留结构）
    if (countUseful(md) >= 1) return { text: md.trim(), engine: 'docx-markdown' }
  } catch (err) {
    console.warn('[fileParse] DOCX 转 Markdown 失败，降级为纯文本：', err && err.message)
  }
  // 降级：旧版纯文本（同样兜住异常，不阻断上传）
  try {
    const r2 = await mammoth.extractRawText({ buffer: buf })
    return { text: String((r2 && r2.value) || ''), engine: 'docx-plain' }
  } catch (err) {
    console.warn('[fileParse] DOCX 纯文本降级也失败，按空内容处理：', err && err.message)
    return { text: '', engine: 'docx-none' }
  }
}

// ============================================================================
// PDF：pdf.js 坐标推断 → 结构化 Markdown
// ============================================================================

/** 去掉空白与控制字符后的有效字符数 */
function countUseful(text) {
  return String(text || '').replace(/[\s\u0000-\u001f]/g, '').length
}

/** Buffer → Uint8Array（pdf.js 要 Uint8Array，直接传 Buffer 在部分版本会出问题） */
function toUint8(buf) {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * 加载 pdf.js（pdf-parse 自带）。失败会抛错，由调用方降级。
 * @returns {Promise<any>}
 */
async function loadPdfJs() {
  // ⚠️ 这里必须用「字面量」路径：写死成字符串，打包工具（rollup / esbuild）才会把它
  // 当成外部依赖保留成运行时 require(...)。若改成变量拼接，静态分析不了，
  // 打包后 node_modules 里 6MB 的 pdf.js 就丢了，生产环境会报模块找不到。
  const mod = await import('pdf-parse/lib/pdf.js/v2.0.550/build/pdf.js')
  const lib = mod && mod.default ? mod.default : mod
  if (!lib || typeof lib.getDocument !== 'function') {
    throw new Error('pdf.js 接口异常')
  }
  // Node 环境：禁用 worker（避免去加载 worker 脚本），走同步解析
  if (lib.GlobalWorkerOptions) lib.GlobalWorkerOptions.workerSrc = ''
  lib.disableWorker = true
  return lib
}

/**
 * PDF 解析主入口：先试结构化 Markdown，抽不出东西就降级为纯文本。
 * @param {Buffer} buf
 * @returns {Promise<{text:string, engine:string}>}
 */
async function parsePdf(buf) {
  try {
    const md = await parsePdfToMarkdown(buf)
    if (countUseful(md) >= MIN_USEFUL_CHARS) return { text: md, engine: 'pdf-markdown' }
    console.warn('[fileParse] PDF 结构化解析内容过少（可能是扫描件），降级为纯文本')
  } catch (err) {
    console.warn('[fileParse] PDF 结构化解析失败，降级为纯文本：', err && err.message)
  }
  // 降级：旧版 pdf-parse 纯文本。这里同样兜住异常——扫描件、损坏文件都不阻断上传，
  // 最多拿到空文本，绝不向界面抛错误。
  try {
    const r = await pdfParse(buf)
    return { text: String((r && r.text) || ''), engine: 'pdf-plain' }
  } catch (err) {
    console.warn('[fileParse] PDF 纯文本降级也失败，按空内容处理：', err && err.message)
    return { text: '', engine: 'pdf-none' }
  }
}

/**
 * 结构化解析：逐页 getTextContent() → 行聚类 → 标题/列表/表格推断 → Markdown
 * @param {Buffer} buf
 * @returns {Promise<string>}
 */
async function parsePdfToMarkdown(buf) {
  const pdfjs = await loadPdfJs()
  const task = pdfjs.getDocument({ data: toUint8(buf) })
  const doc = task && task.promise ? await task.promise : await task
  if (!doc || !doc.numPages) throw new Error('PDF 无有效页面')

  const total = Math.min(doc.numPages, MAX_PDF_PAGES)
  const pageBlocks = []
  let allItems = []

  for (let p = 1; p <= total; p++) {
    const page = await doc.getPage(p)
    const tc = await page.getTextContent({ normalizeWhitespace: true })
    const items = []
    for (const it of tc.items || []) {
      const str = String((it && it.str) || '')
      if (!str.trim()) continue
      const t = it.transform || []
      items.push({
        str,
        x: typeof t[4] === 'number' ? t[4] : 0,
        y: typeof t[5] === 'number' ? t[5] : 0,
        height: typeof it.height === 'number' && it.height > 0 ? it.height : 10,
        width: typeof it.width === 'number' ? it.width : 0,
        fontName: String(it.fontName || '')
      })
    }
    if (items.length) {
      pageBlocks.push(items)
      allItems = allItems.concat(items)
    }
  }

  // 释放 PDF 文档资源（v2 提供 destroy）
  if (typeof doc.destroy === 'function') {
    try { doc.destroy() } catch (_) { /* 忽略 */ }
  }

  if (!pageBlocks.length) throw new Error('PDF 无文本层')

  // 正文基准字号：全篇按字符数加权的众数
  const base = computeBaseFontSize(allItems)

  const blocks = []
  pageBlocks.forEach((items, idx) => {
    const lines = buildLines(items)
    const rendered = renderLines(lines, base)
    if (!rendered.length) return
    if (idx > 0) blocks.push(`<!-- 第 ${idx + 1} 页 -->`)
    blocks.push(rendered.join('\n'))
  })

  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 正文基准字号：按「字符数加权」的出现频次最高的字号。
 * @param {Array<{height:number,str:string}>} items
 * @returns {number}
 */
function computeBaseFontSize(items) {
  const freq = new Map()
  for (const it of items) {
    const k = Math.round(it.height * 2) / 2
    const w = Math.max(1, it.str.replace(/\s/g, '').length)
    freq.set(k, (freq.get(k) || 0) + w)
  }
  let best = 0
  let bestW = 0
  for (const [k, w] of freq) {
    if (w > bestW) { bestW = w; best = k }
  }
  return best || 10
}

/**
 * 行聚类：|y1-y2| <= 2px 视为同一物理行，行内按 x 升序。
 * @param {Array} items
 * @returns {Array<{y:number,x:number,height:number,items:Array,text:string}>}
 */
function buildLines(items) {
  const sorted = [...items].sort((a, b) => (b.y - a.y) || (a.x - b.x))
  const lines = []
  let cur = null
  for (const it of sorted) {
    if (!cur || Math.abs(it.y - cur.y) > 2) {
      cur = { y: it.y, items: [it] }
      lines.push(cur)
    } else {
      cur.items.push(it)
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x)
    line.height = Math.max.apply(null, line.items.map((i) => i.height))
    line.x = Math.min.apply(null, line.items.map((i) => i.x))
    line.text = joinItems(line.items)
  }
  // 丢掉空行
  return lines.filter((l) => l.text)
}

const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

/**
 * 把一行的多个文本块拼成字符串：间距过大补空格，CJK 之间不补。
 * @param {Array} items
 * @returns {string}
 */
function joinItems(items) {
  let out = ''
  let prev = null
  for (const it of items) {
    const s = String(it.str || '')
    if (!out) { out = s; prev = it; continue }
    const prevEnd = prev.x + (prev.width || prev.str.length * prev.height * 0.55)
    const gap = it.x - prevEnd
    const needSpace = gap > Math.max(1.2, prev.height * 0.22)
    const left = out[out.length - 1]
    const right = s[0]
    const bothCjk = CJK_RE.test(left) && CJK_RE.test(right)
    if (needSpace && !bothCjk && !/\s$/.test(out) && !/^\s/.test(s)) out += ' '
    out += s
    prev = it
  }
  return out.replace(/[ \t]+/g, ' ').trim()
}

/**
 * 把一行按 X 间隙切成若干「单元格」（用于表格识别）。
 * @param {{items:Array,height:number}} line
 * @returns {Array<{x:number,text:string}>}
 */
function splitCells(line) {
  const items = line.items
  const cells = []
  let cur = null
  let prev = null
  const gapThreshold = Math.max(6, line.height * 0.9)
  for (const it of items) {
    if (!cur) {
      cur = { x: it.x, items: [it] }
      cells.push(cur)
      prev = it
      continue
    }
    const prevEnd = prev.x + (prev.width || prev.str.length * prev.height * 0.55)
    if (it.x - prevEnd > gapThreshold) {
      cur = { x: it.x, items: [it] }
      cells.push(cur)
    } else {
      cur.items.push(it)
    }
    prev = it
  }
  return cells.map((c) => ({ x: c.x, text: joinItems(c.items) }))
}

/**
 * 简单表格识别：连续 >= 3 行拥有相同列数且各列 X 对齐（误差 <= 6px）。
 * @param {Array} lines
 * @returns {Array<{start:number,end:number}>}
 */
function detectTables(lines) {
  const cache = lines.map((l) => splitCells(l))
  const ranges = []
  let i = 0
  while (i < lines.length) {
    if (cache[i].length < 2) { i++; continue }
    const colCount = cache[i].length
    const xs = cache[i].map((c) => c.x)
    let j = i + 1
    while (j < lines.length && cache[j].length === colCount) {
      const aligned = cache[j].every((c, k) => Math.abs(c.x - xs[k]) <= 6)
      if (!aligned) break
      j++
    }
    if (j - i >= 3) {
      ranges.push({ start: i, end: j - 1 })
      i = j
    } else {
      i++
    }
  }
  return ranges
}

/**
 * 把若干行渲染成 Markdown 表格。
 * @param {Array} lines
 * @returns {string}
 */
function renderTable(lines) {
  const rows = lines.map((l) => splitCells(l).map((c) => c.text.replace(/\|/g, '\\|')))
  const colCount = Math.max.apply(null, rows.map((r) => r.length))
  const norm = rows.map((r) => {
    const c = [...r]
    while (c.length < colCount) c.push('')
    return c
  })
  const head = norm[0]
  const out = ['| ' + head.join(' | ') + ' |', '| ' + head.map(() => '---').join(' | ') + ' |']
  for (let i = 1; i < norm.length; i++) out.push('| ' + norm[i].join(' | ') + ' |')
  return out.join('\n')
}

// 列表前缀：• · ▪ ‣ ◦ ⁃ / - * + / 1. 1) 1、/（1）/ ① ② ③
const LIST_RE = /^(?:([•·▪‣◦⁃])|([-*+])|(\d{1,2}[.)、])|([（(]\s*\d{1,2}\s*[)）])|([\u2460-\u2473]))\s+(.+)$/

/**
 * 列表识别：把各种项目符号规范成 Markdown 的 "- " 或 "1. "。
 * @param {string} text
 * @returns {string|null}
 */
function matchList(text) {
  const m = LIST_RE.exec(text)
  if (!m) return null
  const rest = m[6]
  const num = m[3] || m[4]
  if (num) {
    const n = String(num).replace(/\D/g, '')
    return `${n}. ${rest}`
  }
  return `- ${rest}`
}

/** 行内是否含有「真内容」：至少一个字母 / 数字 / CJK 字符 */
const HAS_WORD_RE = /[0-9A-Za-z\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** Markdown 标题行，用于合并被 PDF 折行的标题 */
const HEAD_RE = /^(#{1,3}) (.+)$/

/**
 * 单行 → Markdown（标题层级 / 列表 / 加粗段落 / 普通段落）。
 * @param {string} text
 * @param {{height:number}} line
 * @param {number} base 正文基准字号
 * @returns {string}
 */
function formatLine(text, line, base) {
  const list = matchList(text)
  if (list) return list

  const ratio = base > 0 ? line.height / base : 1
  const plain = text.replace(/[#*`>\-]/g, '').trim()
  const isLong = plain.length > 60 // 孤行过滤：长句不判为标题
  // 纯符号行（论文里的 ∗ + # 角标、页眉页码等）不配当标题
  const hasWord = HAS_WORD_RE.test(text)

  if (!isLong && hasWord) {
    if (ratio >= 1.5) return '# ' + text
    if (ratio >= 1.25) return '## ' + text
    if (ratio >= 1.1) return '### ' + text
  } else if (ratio >= 1.25 && hasWord) {
    // 字号偏大但太长 → 当作加粗段落，避免误判标题
    return '**' + text + '**'
  }
  return text
}

/**
 * 渲染一页：段落分隔 + 表格 + 逐行格式化。
 * @param {Array} lines
 * @param {number} base
 * @returns {string[]}
 */
function renderLines(lines, base) {
  if (!lines.length) return []

  // 行间距中位数 → 段落分隔阈值
  const deltas = []
  for (let k = 1; k < lines.length; k++) {
    const d = lines[k - 1].y - lines[k].y
    if (d > 0.5) deltas.push(d)
  }
  deltas.sort((a, b) => a - b)
  const medDelta = deltas.length ? deltas[Math.floor(deltas.length / 2)] : base * 1.3
  const paraGap = Math.max(medDelta * 1.6, base * 0.9)

  const tableRanges = detectTables(lines)
  const tableAt = new Map()
  tableRanges.forEach((r, id) => {
    for (let k = r.start; k <= r.end; k++) tableAt.set(k, id)
  })

  const out = []
  let i = 0
  let prevY = null
  while (i < lines.length) {
    if (tableAt.has(i)) {
      const r = tableRanges[tableAt.get(i)]
      out.push(renderTable(lines.slice(r.start, r.end + 1)))
      i = r.end + 1
      prevY = null
      continue
    }
    const line = lines[i]
    if (prevY != null && prevY - line.y > paraGap) out.push('')
    const cur = formatLine(line.text, line, base)
    // 同一级标题被 PDF 折成两行时合并成一行（如论文主标题跨行）
    const last = out.length ? out[out.length - 1] : ''
    const pm = HEAD_RE.exec(last)
    const cm = HEAD_RE.exec(cur)
    if (pm && cm && pm[1] === cm[1] && prevY != null &&
        prevY - line.y <= Math.max(medDelta * 1.4, line.height * 1.8)) {
      out[out.length - 1] = `${pm[1]} ${pm[2]} ${cm[2]}`
    } else {
      out.push(cur)
    }
    prevY = line.y
    i++
  }
  return out
}
