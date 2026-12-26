// ============================================================================
// markdown.js —— Markdown 备份导出模块（运行在主进程）
// ----------------------------------------------------------------------------
// 职责：每次数据写入 SQLite 后，同步把"当天"的完整内容导出成一份
//       Markdown 文件（data\markdown\YYYY-MM-DD.md）。
// 实现方式：每次都从数据库读出当天数据重新生成整个文件（而不是追加），
//           这样无论是新增记录还是事后修改标签，文件永远和数据库一致。
// ============================================================================

import fs from 'node:fs'
import path from 'node:path'

/** 周期类型 → Markdown 标题用的中文 */
const PERIOD_LABELS = { day: '记录', week: '周总结', month: '月总结', year: '年总结' }

/**
 * 导出某一天的 Markdown 备份
 * @param {string} markdownDir 备份文件夹（data\markdown）
 * @param {string} date        日期 YYYY-MM-DD
 * @param {Array}  records     当天的记录列表（getDayRecords 的返回值，含要点树）
 */
export function exportDayMarkdown(markdownDir, date, records) {
  if (!records || records.length === 0) return // 没有记录就不生成文件

  const lines = []
  lines.push(`# ${date} 学习复盘`, '')

  records.forEach((record, index) => {
    // 周期总结（周/月/年）显示专门的标题和范围；普通记录显示"记录 N"
    let heading
    if (record.period_type && record.period_type !== 'day') {
      const label = PERIOD_LABELS[record.period_type] || '总结'
      heading = record.period_range ? `${label}（${record.period_range}）` : label
    } else {
      heading = `记录 ${index + 1}（${record.created_at || ''}）`
    }
    lines.push(`## ${heading}`, '')

    // 原始文字
    lines.push('### 原始记录', '')
    lines.push(record.content.trim(), '')

    // AI 总结
    if (record.summary) {
      lines.push('### AI 总结', '')
      lines.push(record.summary.trim(), '')
    }

    // 要点树（缩进列表表达层级，【大类|标签】做前缀，方便肉眼检索）
    if (record.points && record.points.length > 0) {
      lines.push('### 要点', '')
      writePoints(lines, record.points, 0)
      lines.push('')
    }
  })

  fs.mkdirSync(markdownDir, { recursive: true }) // 文件夹不存在则创建
  fs.writeFileSync(path.join(markdownDir, `${date}.md`), lines.join('\n') + '\n', 'utf8')
}

/** 递归写要点：每层缩进两格，子要点挂在父要点下面 */
function writePoints(lines, points, depth) {
  for (const p of points) {
    const badge = p.tag ? `【${p.category}｜${p.tag}】` : `【${p.category}】`
    lines.push(`${'  '.repeat(depth)}- ${badge} ${p.content}`)
    if (p.children && p.children.length > 0) {
      writePoints(lines, p.children, depth + 1)
    }
  }
}

/**
 * 删除某天记录后，把对应的 Markdown 备份移进 markdown\deleted\ 子文件夹。
 * 不直接删文件——万一误删了数据库记录，备份还能找回来。
 * 文件名带时间戳后缀，同一天多次删除也不会互相覆盖。
 * @returns {string|null} 移动后的文件路径（文件本来就不存在时返回 null）
 */
export function moveDayMarkdownToDeleted(markdownDir, date) {
  const src = path.join(markdownDir, `${date}.md`)
  if (!fs.existsSync(src)) return null
  const deletedDir = path.join(markdownDir, 'deleted')
  fs.mkdirSync(deletedDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19) // 精确到秒，避免覆盖
  const dest = path.join(deletedDir, `${date}_${stamp}.md`)
  fs.renameSync(src, dest)
  return dest
}
