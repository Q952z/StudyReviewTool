// ============================================================================
// offlineLogs.js —— 随身包复习日志的「反向解析」（纯函数，零 Electron 依赖）
// ----------------------------------------------------------------------------
// 用户从 iPad 上能拿到的进度有四种形态，电脑端必须全都吃得下：
//   ① SRT1:<base64> 进度码（常常夹在一整段微信聊天记录里）
//   ② 随身包 .html 本体 —— 直接拖进来，读 <script id="srt-embedded-logs">
//   ③ .json 文件（{logs:[...]} 或裸数组）
//   ④ 兜底：任意文本里夹着的 "logs":[...]
// 单独成文件是为了能在纯 Node 环境下被门禁脚本直接 import 真跑（offlinePack.js
// 顶部依赖 electron 的 nativeImage，在 node 里 import 会失败）。
// ============================================================================

/**
 * @param {string|Array} raw
 * @returns {Array<object>} 归一化后的日志数组（失败返回空数组，绝不抛）
 */
export function extractOfflineLogs(raw) {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw
  const text = String(raw)
  if (!text.trim()) return []

  // ① 进度码
  const hit = text.match(/SRT1:([A-Za-z0-9+/=\s]{8,})/)
  if (hit) {
    try {
      const j = JSON.parse(Buffer.from(hit[1].replace(/\s+/g, ''), 'base64').toString('utf8'))
      if (Array.isArray(j)) return j
      if (j && Array.isArray(j.logs)) return j.logs
    } catch {
      /* 不是合法进度码，继续往下试 */
    }
  }

  // ② 随身包 HTML 里「焊死」的日志
  const emb = text.match(/<script[^>]*\bid=["']srt-embedded-logs["'][^>]*>([\s\S]*?)<\/script>/i)
  if (emb) {
    try {
      const j = JSON.parse((emb[1] || '').trim() || '[]')
      if (Array.isArray(j)) return j
      if (j && Array.isArray(j.logs)) return j.logs
    } catch {
      /* 继续 */
    }
  }

  // ③ 整份 JSON
  try {
    const j = JSON.parse(text)
    if (Array.isArray(j)) return j
    if (j && Array.isArray(j.logs)) return j.logs
  } catch {
    /* 继续 */
  }

  // ④ 兜底
  const m = text.match(/"logs"\s*:\s*(\[[\s\S]*?\])\s*[,}]/)
  if (m) {
    try {
      const j = JSON.parse(m[1])
      if (Array.isArray(j)) return j
    } catch {
      /* ignore */
    }
  }
  return []
}
