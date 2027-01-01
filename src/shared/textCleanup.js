// ============================================================================
// src/shared/textCleanup.js
// 保守碎换行整理纯函数（仅由编辑弹窗「整理碎换行」手动按钮调用）
// ----------------------------------------------------------------------------
// 仅合并“外部复制粘贴带入的中文半句硬回车”，严格豁免：
//   - 空行分段、围栏代码块（``` / ~~~）
//   - 纯英文/代码/命令/YAML/JSON/SQL/URL/ASCII 表格（要求相邻两行均含汉字）
//   - 短标题与短条目（按上一行合并前原始单行长度 >= 18 字符判定，切断滚雪球吞并）
//   - 句末/结构标点结尾行（。！？；：.!?;:…—–）
//   - 缩进命令行、Markdown 标题/引用/表格、独立反引号行、各类列表编号项
//   - 键值/概念定义要点行（前 24 字内含 `：` / `: `，或连续概念定义句）
// ============================================================================

const HAS_CJK_RE = /[\u4e00-\u9fff]/
const FENCE_RE = /^\s*(?:```|~~~)/
const END_PUNCT_RE = /[。！？；：.!?;:…—–]$/
const INDENT_CMD_RE = /^(?:\t| {2,})/
const STRUCT_LINE_RE =
  /^(?:#{1,6}\s|>|\||`[^`]+`\s*$|(?:[-*+•·]|\d+[.)、]|[（(]\d+[）)]|[a-zA-Z][.)]|[一二三四五六七八九十]+[、.])\s*)/
// 键值/概念要点行：如「快捷键：Ctrl+D」「{变量:.2f}：保留...」「input()：...」「Host: 127.0.0.1」
const KEY_VALUE_LINE_RE = /^[^，。！？；\n]{1,24}(?:：(?!["“「『])|:\s+)/
// 独立概念定义行：如「脚本是...」「shell是...」
const ASCII_TERM_DEF_RE = /^[A-Za-z][A-Za-z0-9_.+-]{1,20}(?:是指|是一种|是一个|就是|是)/
const TOPIC_DEF_LINE_RE = /^(?:[A-Za-z][A-Za-z0-9_.+-]{1,20}|[\u4e00-\u9fff]{2,8})(?:是指|是一种|是一个|就是|是)/

function isProtectedLine(rawLine) {
  if (INDENT_CMD_RE.test(rawLine)) return true
  const trimmed = rawLine.trim()
  if (!trimmed) return true
  if (STRUCT_LINE_RE.test(trimmed)) return true
  if (KEY_VALUE_LINE_RE.test(trimmed)) return true
  return false
}

/**
 * 保守合并外部粘贴带来的中文半句硬回车。
 * @param {string} input
 * @returns {{ text: string, mergedCount: number }}
 */
export function mergeBrokenLines(input) {
  const raw = String(input == null ? '' : input)
  if (!raw || (raw.indexOf('\n') < 0 && raw.indexOf('\r') < 0)) {
    return { text: raw, mergedCount: 0 }
  }

  const lines = raw.split(/\r?\n/)
  const out = []
  let inFence = false
  let prevOrigRaw = null
  let prevWasFenced = false
  let mergedCount = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const isFence = FENCE_RE.test(line)
    if (isFence) {
      out.push(line)
      inFence = !inFence
      prevOrigRaw = line
      prevWasFenced = true
      continue
    }
    if (inFence) {
      out.push(line)
      prevOrigRaw = line
      prevWasFenced = true
      continue
    }

    const canTryMerge =
      out.length > 0 &&
      !prevWasFenced &&
      prevOrigRaw !== null &&
      line.trim().length > 0 &&
      out[out.length - 1].trim().length > 0

    if (canTryMerge) {
      const prevOrigTrim = prevOrigRaw.trim()
      const nextTrim = line.trim()
      const isNewTopicDef =
        ASCII_TERM_DEF_RE.test(nextTrim) ||
        (TOPIC_DEF_LINE_RE.test(prevOrigTrim) && TOPIC_DEF_LINE_RE.test(nextTrim))
      const shouldMerge =
        HAS_CJK_RE.test(prevOrigTrim) &&
        HAS_CJK_RE.test(nextTrim) &&
        prevOrigTrim.length >= 18 &&
        !END_PUNCT_RE.test(prevOrigTrim) &&
        !isProtectedLine(prevOrigRaw) &&
        !isProtectedLine(line) &&
        !isNewTopicDef

      if (shouldMerge) {
        const left = out[out.length - 1].trimEnd()
        const right = line.trimStart()
        const sep = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? ' ' : ''
        out[out.length - 1] = left + sep + right
        mergedCount++
        // 严格记录本轮刚并入的原始单行，切断滚雪球长度累加误吞后续短要点
        prevOrigRaw = line
        prevWasFenced = false
        continue
      }
    }

    out.push(line)
    prevOrigRaw = line
    prevWasFenced = false
  }

  if (mergedCount === 0) {
    return { text: raw, mergedCount: 0 }
  }
  return { text: out.join('\n'), mergedCount }
}
