// ============================================================================
// quitSnapshot.js —— 退出时核心数据库静默快照
// ----------------------------------------------------------------------------
// 目标：实现「零心智防灾」——
//   正常关闭软件时自动在本地安全快照目录留一份最新、自洽的 SQLite 快照，
//   配合滚动保留最近 N 份，降低异常退出或误操作带来的数据丢失风险。
//
// 执行链（按顺序，全部同步，受总时间预算约束）：
//   ① 主库 WAL checkpoint(TRUNCATE) —— 把内存日志全量落入主 db 文件
//      （否则复制的只是缺尾部数据的旧状态，用户会以为"刚记的那条丢了"）
//   ② fs.copyFileSync 主库 → 目标目录
//   ③ 滚动清理：按文件名倒序只保留最近 keep 份，其余删除
//
// ⛔ 时间预算红线（需求：≤0.1s，绝不阻碍窗口关闭）：
//   · 全部操作都是**同步**的 —— 异步任务会在进程退出时被直接杀掉，快照等于没做；
//   · 所以每一步都必须廉价：checkpoint 在 db.js 里已把 busy_timeout 压到 150ms
//     （避免默认 5s 干等），复制的是几百 KB 的本地文件，滚动清理只动本函数自己的
//     命名规范内的文件；
//   · 任何一步失败都**只记录、不抛出** —— 退出流程绝不允许被快照拖住或搞崩。
//
// ⛔ 绝不误删（数据安全红线）：
//   · 滚动清理只匹配严格正则 `^StudyReviewTool_DB_AutoBackup_\d{8}_\d{6}\.db$`，
//     目录里任何其他文件（用户手放的、别的工具的、老版本命名的）一律不碰；
//   · 目标目录只做 mkdir -p，绝不清理或重建目录本身。
// ============================================================================

import fs from 'node:fs'
import path from 'node:path'

/** 快照文件名前缀（滚动清理只认这个前缀 + 严格时间戳格式） */
export const SNAPSHOT_PREFIX = 'StudyReviewTool_DB_AutoBackup_'
const SNAPSHOT_RE = /^StudyReviewTool_DB_AutoBackup_\d{8}_\d{6}\.db$/
const SIDECAR_RE = /^(StudyReviewTool_DB_AutoBackup_\d{8}_\d{6}\.db)-(?:shm|wal)$/

/** 保留份数（v76.90 合规止血：严格遵循 N 与 N-1 双版本留存铁律，收敛为 2 份） */
export const DEFAULT_KEEP = 2

/**
 * 候选目标目录（按优先级）。
 * 默认写入本地安全快照目录 data/auto_snapshots，不越权写入外部磁盘。
 */
export const DEFAULT_SNAPSHOT_DIRS = [
  path.resolve(process.cwd(), 'data', 'auto_snapshots')
]

/** 本地时间戳 YYYYMMDD_HHMMSS（快照命名用；⚠️ 不能用 toISOString，那是 UTC，会差 8 小时） */
export function snapshotStamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  )
}

/**
 * 执行一次静默快照（同步，返回结果对象，永不抛错）。
 *
 * @param {object} opts
 * @param {string} opts.dbPath        主库绝对路径（db.js getDatabaseFilePath()）
 * @param {string[]} [opts.dirs]      候选目标目录（按优先级）
 * @param {number} [opts.keep]        保留份数，默认 10
 * @param {() => object} [opts.checkpoint] 可选的 checkpoint 函数（由调用方注入 db.checkpointWal）
 * @param {Date} [opts.now]           时间基准（核验脚本用它稳定命名；生产不传 = 当前时间）
 * @returns {{ok:boolean, dir:string, file:string, bytes:number, kept:number, pruned:string[],
 *            ms:number, checkpoint:object|null, error:string, tried:string[]}}
 */
export function runQuitSnapshot(opts = {}) {
  const t0 = Date.now()
  const out = {
    ok: false,
    dir: '',
    file: '',
    bytes: 0,
    kept: 0,
    pruned: [],
    ms: 0,
    checkpoint: null,
    error: '',
    tried: []
  }
  const dbPath = String(opts.dbPath || '')
  const keep = Math.max(1, Number(opts.keep) || DEFAULT_KEEP)
  const dirs = (Array.isArray(opts.dirs) && opts.dirs.length ? opts.dirs : DEFAULT_SNAPSHOT_DIRS)
    .map((d) => String(d))
    .filter(Boolean)

  try {
    // ① WAL checkpoint —— 由调用方注入（db.js 持有连接），失败也继续（快照可能缺尾部，但好过没有）
    if (typeof opts.checkpoint === 'function') {
      try { out.checkpoint = opts.checkpoint() } catch (err) { out.checkpoint = { ok: false, error: (err && err.message) || String(err) } }
    }

    if (!dbPath || !fs.existsSync(dbPath)) throw new Error(`主库文件不存在：${dbPath || '(空)'}`)

    const name = `${SNAPSHOT_PREFIX}${snapshotStamp(opts.now instanceof Date ? opts.now : new Date())}.db`

    // ② 选目录并复制（逐个候选尝试，第一个成功的就用）
    let destDir = ''
    let destFile = ''
    let lastErr = null
    for (const dir of dirs) {
      out.tried.push(dir)
      try {
        fs.mkdirSync(dir, { recursive: true }) // 不存在则创建（已存在无副作用）
        const f = path.join(dir, name)
        fs.copyFileSync(dbPath, f)
        destDir = dir
        destFile = f
        break
      } catch (err) {
        lastErr = err
      }
    }
    if (!destFile) {
      throw new Error(`没有可写入的快照目录：${(lastErr && lastErr.message) || '未知错误'}`)
    }
    out.dir = destDir
    out.file = destFile
    try { out.bytes = fs.statSync(destFile).size } catch { out.bytes = 0 }

    // ③ 滚动清理：只认本函数的严格命名规范，倒序保留最近 keep 份，并同步清理伴生与孤儿 -shm / -wal
    let names = []
    try {
      names = fs.readdirSync(destDir).filter((n) => SNAPSHOT_RE.test(n)).sort().reverse()
    } catch { names = [] }
    const newest = new Set(names.slice(0, keep))
    for (const n of names) {
      if (newest.has(n)) continue
      const oldFile = path.join(destDir, n)
      try {
        fs.unlinkSync(oldFile)
        out.pruned.push(n)
      } catch { /* 单份删不掉（被句柄占用等）不影响其余，也不影响本次快照成立 */ }
      for (const sfx of ['-shm', '-wal']) {
        try {
          if (fs.existsSync(`${oldFile}${sfx}`)) fs.unlinkSync(`${oldFile}${sfx}`)
        } catch { /* 伴生文件不存在或被占用时静默忽略 */ }
      }
    }
    try {
      for (const entry of fs.readdirSync(destDir)) {
        const m = SIDECAR_RE.exec(entry)
        if (m && !newest.has(m[1])) {
          try { fs.unlinkSync(path.join(destDir, entry)) } catch { /* 忽略 */ }
        }
      }
    } catch { /* 忽略 */ }
    out.kept = Math.min(names.length, keep)
    out.ok = true
  } catch (err) {
    out.error = (err && err.message) || String(err)
  }
  out.ms = Date.now() - t0
  return out
}

/**
 * 只读探测：当前会使用哪个快照目录、已有多少份、最新一份是什么（供设置页/核验展示）。
 * @param {string[]} [dirs]
 * @returns {{dir:string, count:number, newest:string, bytes:number}}
 */
export function inspectSnapshotDir(dirs) {
  const list = (Array.isArray(dirs) && dirs.length ? dirs : DEFAULT_SNAPSHOT_DIRS).map(String)
  for (const dir of list) {
    try {
      const names = fs.readdirSync(dir).filter((n) => SNAPSHOT_RE.test(n)).sort().reverse()
      if (names.length) {
        let bytes = 0
        try { bytes = fs.statSync(path.join(dir, names[0])).size } catch { bytes = 0 }
        return { dir, count: names.length, newest: names[0], bytes }
      }
    } catch { /* 目录不存在/不可读 → 试下一个 */ }
  }
  return { dir: list[0] || '', count: 0, newest: '', bytes: 0 }
}
