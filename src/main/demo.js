// ============================================================================
// demo.js —— 开发模式演示数据模块（仅开发模式可用，不出现在打包后的应用里）
// ----------------------------------------------------------------------------
// 用途：不调用 AI、不消耗 API 额度，直接往数据库插入两条日常通用学习演示记录，
//       用于快速验证 存库 / Markdown 备份 / 思维导图渲染 整条链路。
// 触发方式：开发模式（npm run dev）下按 Ctrl+Shift+D 载入，Ctrl+Shift+C 清除。
// ============================================================================

import { saveRecord, deleteDemoRecordsByDate } from './db.js'

/**
 * 往指定日期插入两条日常通用演示记录
 * @param {string} date YYYY-MM-DD
 */
export function seedDemoData(date) {
  saveRecord({
    date,
    manualCategory: '学习',
    manualTag: '学习方法',
    content:
      '实践了费曼学习法：学完一个新概念后合上资料，试着用三句通俗大白话讲给外行听。' +
      '凡是讲卡壳的地方就是真正的理解盲区，记录下来隔天再回顾，记忆牢固度远胜反复划线。',
    summary:
      '通过脱稿费曼复述暴露理解盲区，并结合间隔重复巩固长期记忆。',
    points: [
      {
        content: '费曼学习法：以教代学检验真理解',
        category: '学习',
        tag: '学习方法',
        children: [
          { content: '合上笔记用大白话复述，卡壳处即核心薄弱点', category: '学习', tag: '学习方法', children: [] },
          { content: '把卡壳点拆成短小卡片，隔天用间隔重复巩固', category: '学习', tag: '学习方法', children: [] }
        ]
      }
    ],
    rawResponse: '{"demo": true}'
  })

  saveRecord({
    date,
    manualCategory: '阅读',
    manualTag: '精读笔记',
    content:
      '精读《深度工作》核心章节：把每天精力最好的 90 分钟留给高价值思考与阅读，' +
      '期间关闭消息弹窗，把零碎回复集中到固定时段统一处理，产出质量明显提升。',
    summary:
      '用固定 90 分钟深度专注块配合集中处理杂务，减少注意力切换损耗。',
    points: [
      {
        content: '深度工作：保护整块无干扰注意力',
        category: '阅读',
        tag: '精读笔记',
        children: [
          { content: '每天锁定 1~2 个 90 分钟免打扰时段攻克核心任务', category: '阅读', tag: '精读笔记', children: [] }
        ]
      }
    ],
    rawResponse: '{"demo": true}'
  })
}

/**
 * 清除指定日期的演示数据（仅删除带 {"demo": true} 标记的行），返回删除条数。
 * @param {string} date YYYY-MM-DD
 */
export function clearDemoData(date) {
  return deleteDemoRecordsByDate(date)
}
