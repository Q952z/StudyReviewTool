// ============================================================================
// src/shared/textCleanup.js
// 保守碎换行整理纯函数（编辑弹窗手动整理 & 思维导图渲染层共用）
// ----------------------------------------------------------------------------
// 仅合并“外部复制粘贴带入的中文半句硬回车”，严格豁免：
//   - 空行分段、围栏代码块（``` / ~~~）
//   - 纯英文/代码/命令/YAML/JSON/SQL/URL/ASCII 表格（要求相邻两行均含汉字）
//   - 短标题与短条目（要求上一行去首尾空格后 >= 18 字符）
//   - 句末/结构标点结尾行（。！？；：.!?;:…—–）
//   - 缩进命令行、Markdown 标题/引用/表格、独立反引号行、各类列表编号项
// ============================================================================

const HAS_CJK_RE = /[\u4e00-\u9fff]/
const FENCE_RE = /^\s*(?:```|~~~)/
const END_PUNCT_RE = /[。！？；：.!?;:…—–]$/
const INDENT_CMD_RE = /^(?:\t| {2,})/
const STRUCT_LINE_RE =
  /^(?:#{1,6}\s|>|\||`[^`]+`\s*$|(?:[-*+•·]|\d+[.)、]|[（(]\d+[）)]|[a-zA-Z][.)]|[一二三四五六七八九十]+[、.])\s*)/

function isProtectedLine(rawLine) {
  if (INDENT_CMD_RE.test(rawLine)) return true
  const trimmed = rawLine.trim()
  if (!trimmed) return true
  if (STRUCT_LINE_RE.test(trimmed)) return true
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
  let prevRaw = null
  let prevWasFenced = false
  let mergedCount = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const isFence = FENCE_RE.test(line)
    if (isFence) {
      out.push(line)
      inFence = !inFence
      prevRaw = line
      prevWasFenced = true
      continue
    }
    if (inFence) {
      out.push(line)
      prevRaw = line
      prevWasFenced = true
      continue
    }

    const canTryMerge =
      out.length > 0 &&
      !prevWasFenced &&
      prevRaw !== null &&
      line.trim().length > 0 &&
      out[out.length - 1].trim().length > 0

    if (canTryMerge) {
      const prevCombined = out[out.length - 1]
      const prevTrim = prevCombined.trim()
      const nextTrim = line.trim()
      const shouldMerge =
        HAS_CJK_RE.test(prevTrim) &&
        HAS_CJK_RE.test(nextTrim) &&
        prevTrim.length >= 18 &&
        !END_PUNCT_RE.test(prevTrim) &&
        !isProtectedLine(prevRaw) &&
        !isProtectedLine(line)

      if (shouldMerge) {
        const left = prevCombined.trimEnd()
        const right = line.trimStart()
        const sep = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? ' ' : ''
        out[out.length - 1] = left + sep + right
        mergedCount++
        // 保持当前合并段的起始行特征（非结构行），并更新 prevRaw 供后续判断
        prevRaw = out[out.length - 1]
        prevWasFenced = false
        continue
      }
    }

    out.push(line)
    prevRaw = line
    prevWasFenced = false
  }

  if (mergedCount === 0) {
    return { text: raw, mergedCount: 0 }
  }
  return { text: out.join('\n'), mergedCount }
}
