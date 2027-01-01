// ============================================================================
// src/renderer/src/modules/features/today.js
// 今日复盘输入卡、AI 总结/仅保存、日期导航与跨天迁移、附件/草稿、记录列表/编辑/删改、分栏拖拽与圆形 SVG 回到最新
// 架构红线：仅静态依赖 core/* 与共享基础库，严禁直接 import 同级 features/*。
// ============================================================================
import { $, showHud, setStatus, isImeCooling, hide, bindTwoStepConfirm, showToast, applyTheme, reportRuntimeError, renderThemeSeg, themeMQ, updateAccentSwatches, resetAllTwoStepConfirms, show, escapeHtml, confirmDialog } from '../core/domUtils.js'
import { isEnglish, t, setRendererLang, formatMonthDayWeekday, formatShortDateBadge, tp, tTag, tCategory, untranslateTag } from '../../i18n.js'
import { attachDatePicker, enhanceSelect, invalidateCalMarks, closeAllDropdowns, closeDatePicker, notifyFloatingOpen, openSelectDropdown } from '../../ui.js'
import { rollTo, triggerBurstParticles } from '../../micro.js'
import { isHttpMode, imgUrl } from '../../api.js'
import { icon } from '../../icons.js'
import { formatCatTag, DEFAULT_FOLD_LEVEL, straightenQuotes, parseScriptRecordContent } from '../../mindmap.js'
import { mergeBrokenLines } from '../../../../shared/textCleanup.js'
import { appState, registerActions, callAction, bus } from '../core/state.js'

export function createTodayModule(ctx) {

let runSaveMorph = null

const GUIDE_FALLBACK = '记下今天的想法...'

const GUIDE_FALLBACK_PAST = '补记这一天的想法…'

const GUIDE_PROMPT_MAX_AGE_DAYS = 3

function syncRecordsTitleLocale() {
  const countEl = $('#records-title-count')
  if (!countEl) return
  const pre = isEnglish() ? 'Saved Entries (' : '已保存的记录（共 '
  const post = isEnglish() ? ')' : ' 条）'
  if (countEl.previousSibling && countEl.previousSibling.nodeType === 3 && countEl.previousSibling.nodeValue !== pre) {
    countEl.previousSibling.nodeValue = pre
  }
  if (countEl.nextSibling && countEl.nextSibling.nodeType === 3 && countEl.nextSibling.nodeValue !== post) {
    countEl.nextSibling.nodeValue = post
  }
  const titleEl = $('#records-title')
  if (titleEl) titleEl.title = t('today.recordsTitleTooltip')
}

const UNDO_STACK_MAX = 20

const undoStack = []

let isUndoingAction = false

function pushUndoAction(entry) {
  if (!entry || !entry.type) return
  undoStack.push(entry)
  if (undoStack.length > UNDO_STACK_MAX) undoStack.splice(0, undoStack.length - UNDO_STACK_MAX)
}

function pushRecordCatUndo(record, prevMeta) {
  if (!record) return
  pushUndoAction({
    type: 'updateCategory',
    id: record.id,
    date: record.record_date || ctx.currentDate,
    content: record.content || '',
    images: Array.isArray(record.images) ? record.images.slice() : [],
    prevCat: (prevMeta && prevMeta.category) || '',
    prevTag: (prevMeta && prevMeta.tag) || ''
  })
}

function purgeUndoForRecordIds(ids) {
  if (ids === null) {
    for (let i = undoStack.length - 1; i >= 0; i--) {
      if (undoStack[i] && undoStack[i].type === 'deleteRecord') undoStack.splice(i, 1)
    }
    return
  }
  const idSet = new Set((ids || []).map((x) => Number(x)).filter(Number.isFinite))
  if (!idSet.size) return
  for (let i = undoStack.length - 1; i >= 0; i--) {
    const it = undoStack[i]
    if (!it) continue
    if (it.type === 'deleteRecord' || it.type === 'updateCategory') {
      if (idSet.has(Number(it.id))) undoStack.splice(i, 1)
    } else if (it.type === 'batchUpdateCategory') {
      it.items = (it.items || []).filter((s) => !idSet.has(Number(s.id)))
      if (!it.items.length) undoStack.splice(i, 1)
    }
  }
}

async function performSilentUndo() {
  if (isUndoingAction || undoStack.length === 0) return false
  isUndoingAction = true
  try {
    while (undoStack.length > 0) {
      const entry = undoStack.pop()
      if (!entry) continue
      if (entry.type === 'deleteRecord') {
        const res = await ctx.invoke('restoreRecord', entry.id)
        if (!res || res.id == null) continue
        if (entry.date && entry.date !== ctx.currentDate) {
          ctx.currentDate = entry.date
          const dp = $('#date-picker'); if (dp) dp.value = ctx.currentDate
        }
        await cascadeSyncAfterRecordChange({ flashRecordId: entry.id })
        updateWindowTitle()
        showHud(isEnglish() ? 'Undone' : '已撤回', { type: 'success', duration: 1500 })
        return true
      }
      if (entry.type === 'updateCategory') {
        await ctx.invoke('updateRecordFull', entry.id, {
          content: entry.content || '',
          category: entry.prevCat || '',
          tag: entry.prevTag || '',
          images: entry.images || []
        })
        if (entry.date && entry.date !== ctx.currentDate) {
          ctx.currentDate = entry.date
          const dp = $('#date-picker'); if (dp) dp.value = ctx.currentDate
        }
        await cascadeSyncAfterRecordChange({ flashRecordId: entry.id })
        showHud(isEnglish() ? 'Undone' : '已撤回', { type: 'success', duration: 1500 })
        return true
      }
      if (entry.type === 'batchUpdateCategory') {
        for (const snap of entry.items || []) {
          await ctx.invoke('updateRecordFull', snap.id, {
            content: snap.content || '',
            category: snap.prevCat || '',
            tag: snap.prevTag || '',
            images: snap.images || []
          })
        }
        if (entry.date && entry.date !== ctx.currentDate) {
          ctx.currentDate = entry.date
          const dp = $('#date-picker'); if (dp) dp.value = ctx.currentDate
        }
        await cascadeSyncAfterRecordChange()
        showHud(isEnglish() ? 'Undone' : '已撤回', { type: 'success', duration: 1500 })
        return true
      }
    }
    return false
  } catch (err) {
    setStatus(isEnglish() ? `Undo failed: ${err.message}` : `撤回失败：${err.message}`, 'error')
    return false
  } finally {
    isUndoingAction = false
  }
}

const DEMO_SEED_IDS_KEY = 'studyreview_demo_seed_ids'

let isDemoSeedBusy = false

let demoSeedCheckSeq = 0

function getDemoSeedIds() {
  try {
    const raw = localStorage.getItem(DEMO_SEED_IDS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0) : []
  } catch {
    return []
  }
}

function setDemoSeedIds(ids) {
  try {
    const clean = (ids || []).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)
    if (clean.length) localStorage.setItem(DEMO_SEED_IDS_KEY, JSON.stringify(clean))
    else localStorage.removeItem(DEMO_SEED_IDS_KEY)
  } catch {}
}

function shiftDateOffsetStr(baseStr, offsetDays) {
  const parts = String(baseStr || '').split('-').map(Number)
  const d = parts.length === 3 && parts.every(Number.isFinite) ? new Date(parts[0], parts[1] - 1, parts[2]) : new Date()
  d.setDate(d.getDate() + offsetDays)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const DEMO_ACTION_PERIODS_KEY = 'srt_demo_seed_action_periods_v1'
const DEMO_SEED_TAGS_KEY = 'srt_demo_seed_tags_v1'
const OSS_PROTECTED_BASE_CATS = new Set(['学习', '工作', '阅读', '生活'])

function getDemoActionPeriods() {
  try {
    const raw = JSON.parse(localStorage.getItem(DEMO_ACTION_PERIODS_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((p) => p && p.type && p.start && p.end) : []
  } catch {
    return []
  }
}

function setDemoActionPeriods(list) {
  try {
    if (Array.isArray(list) && list.length) localStorage.setItem(DEMO_ACTION_PERIODS_KEY, JSON.stringify(list))
    else localStorage.removeItem(DEMO_ACTION_PERIODS_KEY)
  } catch {}
}

function getDemoSeedTags() {
  try {
    const raw = JSON.parse(localStorage.getItem(DEMO_SEED_TAGS_KEY) || '[]')
    return Array.isArray(raw) ? raw.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function setDemoSeedTags(tags) {
  try {
    const clean = [...new Set((tags || []).map((x) => String(x || '').trim()).filter(Boolean))]
    if (clean.length) localStorage.setItem(DEMO_SEED_TAGS_KEY, JSON.stringify(clean))
    else localStorage.removeItem(DEMO_SEED_TAGS_KEY)
  } catch {}
}

function computeDemoWeekMonthRanges(baseDateStr) {
  const parts = String(baseDateStr || '').split('-').map(Number)
  const d = parts.length === 3 && parts.every(Number.isFinite) ? new Date(parts[0], parts[1] - 1, parts[2]) : new Date()
  const fmt = (dt) => {
    const p = (n) => String(n).padStart(2, '0')
    return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`
  }
  const day = (d.getDay() + 6) % 7
  const weekStart = fmt(new Date(d.getFullYear(), d.getMonth(), d.getDate() - day))
  const weekEnd = fmt(new Date(d.getFullYear(), d.getMonth(), d.getDate() - day + 6))
  const monthStart = fmt(new Date(d.getFullYear(), d.getMonth(), 1))
  const monthEnd = fmt(new Date(d.getFullYear(), d.getMonth() + 1, 0))
  return [
    { type: 'week', start: weekStart, end: weekEnd },
    { type: 'month', start: monthStart, end: monthEnd }
  ]
}

function buildDemoActionModules(baseDateStr, en) {
  const d0 = shiftDateOffsetStr(baseDateStr, 0)
  const d1 = shiftDateOffsetStr(baseDateStr, -1)
  const d2 = shiftDateOffsetStr(baseDateStr, -2)
  const d4 = shiftDateOffsetStr(baseDateStr, -4)
  const d6 = shiftDateOffsetStr(baseDateStr, -6)
  const d9 = shiftDateOffsetStr(baseDateStr, -9)
  const d13 = shiftDateOffsetStr(baseDateStr, -13)
  if (en) {
    return {
      action: [
        { text: 'Pick one topic you studied this week and explain it in 3 plain sentences without looking at notes', sources: [d0] },
        { text: 'Block one distraction-free 90-minute focus window tomorrow morning and mute chat alerts during it', sources: [d1] },
        { text: 'Start tonight with a 2-minute micro-habit before bed: write 3 daily takeaways and put the phone away', sources: [d2, d13] }
      ],
      pitfall: [
        { text: 'Avoid leaving weekly meetings with vague goals; every action needs a concrete deliverable, owner, and deadline', sources: [d0] },
        { text: 'Stop saving raw bookmarks without rewriting 2-3 takeaways in your own words, or they become digital clutter', sources: [d4] }
      ],
      question: [
        { text: 'When sending an important work message, does the very first sentence state your conclusion and expected reply time?', sources: [d6] },
        { text: 'For your current reading topic, which two authors disagree most and what assumptions explain their different conclusions?', sources: [d9] }
      ]
    }
  }
  return {
    action: [
      { text: '挑本周刚学完的一个核心概念，合上笔记用 3 句大白话讲清楚，卡壳处单独补记卡片', sources: [d0] },
      { text: '明天上午锁定 1 个 90 分钟免打扰深度工作块，期间关闭消息弹窗专心推进头号任务', sources: [d1] },
      { text: '今晚尝试「微习惯 + 晚间复盘」：睡前 45 分钟放远手机，花 5 分钟写下今日 3 条收获', sources: [d2, d13] }
    ],
    pitfall: [
      { text: '周会不要只留「跟进一下」等模糊待办，每项任务务必落清交付物、责任人与截止时间', sources: [d0] },
      { text: '告别「只收藏不看」的囤积错觉，收藏文章时顺手用自己的话提炼 2~3 条要点才算真正吸收', sources: [d4] }
    ],
    question: [
      { text: '发送重要工作消息或邮件前，第一句话是否直接给清了结论、所需配合与期望反馈时间？', sources: [d6] },
      { text: '针对最近正在读的主题，不同作者观点分歧的底层前提分别是什么？哪种场景更适合自己？', sources: [d9] }
    ]
  }
}

function buildDemoSeedPayloads(baseDateStr, en) {
  const d0 = shiftDateOffsetStr(baseDateStr, 0)
  const d1 = shiftDateOffsetStr(baseDateStr, -1)
  const d2 = shiftDateOffsetStr(baseDateStr, -2)
  const d4 = shiftDateOffsetStr(baseDateStr, -4)
  const d6 = shiftDateOffsetStr(baseDateStr, -6)
  const d9 = shiftDateOffsetStr(baseDateStr, -9)
  const d13 = shiftDateOffsetStr(baseDateStr, -13)
  if (en) {
    return [
      {
        date: d0,
        content: 'Practiced the Feynman technique after studying a new chapter: closed the notes and explained the core idea in three plain sentences. Every hesitation revealed a genuine blind spot to revisit with spaced repetition.',
        summary: 'Used closed-book Feynman explanations to uncover hidden gaps and turn them into concise review cards.',
        manualCategory: '学习',
        manualTag: '学习方法',
        points: [
          {
            content: 'Feynman Technique: Teach to Verify True Understanding',
            category: '学习',
            tag: '学习方法',
            children: [
              { content: 'Re-reading creates an illusion of fluency; explaining without notes exposes weak links immediately', category: '学习', tag: '学习方法', children: [] },
              { content: 'Turn each stumbling point into a concrete analogy and schedule FSRS review', category: '学习', tag: '学习方法', children: [] }
            ]
          },
          {
            content: 'Active Recall Beats Passive Highlighting',
            category: '学习',
            tag: '学习方法',
            children: [
              { content: 'Spend 3 minutes summarizing in your own words right after finishing a section', category: '学习', tag: '学习方法', children: [] }
            ]
          }
        ]
      },
      {
        date: d0,
        content: 'Improved our weekly meeting task breakdown: replaced vague items like "follow up on launch" with clear deliverables, single owners, and realistic due dates, cutting mid-week back-and-forth noticeably.',
        summary: 'Turned vague weekly meeting goals into actionable tasks with explicit deliverables, owners, and deadlines.',
        manualCategory: '工作',
        manualTag: '任务拆解',
        points: [
          {
            content: 'Weekly Meeting Task Breakdown Checklist',
            category: '工作',
            tag: '任务拆解',
            children: [
              { content: 'Define the concrete deliverable ("what done looks like") before leaving the room', category: '工作', tag: '任务拆解', children: [] },
              { content: 'Assign one clear owner and a specific check-in date for every sub-task', category: '工作', tag: '任务拆解', children: [] }
            ]
          },
          {
            content: 'Split Big Goals Into Half-Day Milestones',
            category: '工作',
            tag: '任务拆解',
            children: [
              { content: 'Smaller milestones surface blockers early instead of right before the final deadline', category: '工作', tag: '任务拆解', children: [] }
            ]
          }
        ]
      },
      {
        date: d1,
        content: 'Finished a close reading of Deep Work: protecting one 90-minute uninterrupted focus block each morning and batching routine chat replies twice a day dramatically reduced mental fatigue.',
        summary: 'Applied Deep Work focus blocks and batched messaging to minimize attention residue.',
        manualCategory: '阅读',
        manualTag: '精读笔记',
        points: [
          {
            content: 'Deep Work: Guarding Uninterrupted Focus Windows',
            category: '阅读',
            tag: '精读笔记',
            children: [
              { content: 'Frequent context switching leaves attention residue that lowers thinking quality', category: '阅读', tag: '精读笔记', children: [] },
              { content: 'Schedule 90-minute focus blocks on the calendar like non-negotiable meetings', category: '阅读', tag: '精读笔记', children: [] }
            ]
          },
          {
            content: 'Batch Shallow Tasks Into Fixed Windows',
            category: '阅读',
            tag: '精读笔记',
            children: [
              { content: 'Handle routine messages at noon and late afternoon instead of reacting every 5 minutes', category: '阅读', tag: '精读笔记', children: [] }
            ]
          }
        ]
      },
      {
        date: d2,
        content: 'Built a calming 10-minute evening review and sleep rhythm: jot down three small wins and tomorrow top priority, then put the phone outside arm reach 45 minutes before bed for noticeably deeper sleep.',
        summary: 'Paired a 10-minute evening review with a screen-off wind-down routine for steadier sleep.',
        manualCategory: '生活',
        manualTag: '作息节律',
        points: [
          {
            content: 'Evening Shutdown Clears Mental Clutter',
            category: '生活',
            tag: '作息节律',
            children: [
              { content: 'Writing down tomorrow top 1-2 priorities stops midnight overthinking', category: '生活', tag: '作息节律', children: [] },
              { content: 'Reviewing small daily wins builds steady momentum without burnout', category: '生活', tag: '作息节律', children: [] }
            ]
          },
          {
            content: 'Protect a Consistent Sleep Wind-Down',
            category: '生活',
            tag: '作息节律',
            children: [
              { content: 'Dim screens 45 minutes before sleep and keep wake-up times consistent', category: '生活', tag: '作息节律', children: [] }
            ]
          }
        ]
      },
      {
        date: d4,
        content: 'Stopped hoarding unread bookmarks: whenever saving a useful article, immediately write 2-3 takeaways in my own words and one place I can actually apply it. Fewer notes, much higher reuse.',
        summary: 'Replaced passive bookmark hoarding with immediate 3-bullet digestion and periodic review.',
        manualCategory: '学习',
        manualTag: '知识管理',
        points: [
          {
            content: 'Cure the "Bookmark = Learned" Illusion',
            category: '学习',
            tag: '知识管理',
            children: [
              { content: 'Unsummarized links pile up as guilt; keep only ideas worth rewriting in your own words', category: '学习', tag: '知识管理', children: [] },
              { content: 'Attach one concrete use case so future-you knows why the note matters', category: '学习', tag: '知识管理', children: [] }
            ]
          },
          {
            content: 'Keep Notes Short, Atomic, and Reviewable',
            category: '学习',
            tag: '知识管理',
            children: [
              { content: 'Short atomic cards feed naturally into mind maps and spaced-repetition sessions', category: '学习', tag: '知识管理', children: [] }
            ]
          }
        ]
      },
      {
        date: d6,
        content: 'Practiced 3-part structured written communication for work updates: lead with the conclusion, give concise context and options, and end with a clear ask plus expected response time.',
        summary: 'Adopted Conclusion -> Context -> Clear Ask formatting to make written collaboration faster.',
        manualCategory: '工作',
        manualTag: '沟通表达',
        points: [
          {
            content: 'Three-Part Written Communication Structure',
            category: '工作',
            tag: '沟通表达',
            children: [
              { content: '1. Conclusion first: state the recommendation or status in the opening line', category: '工作', tag: '沟通表达', children: [] },
              { content: '2. Context & options: summarize key facts and trade-offs in scannable bullets', category: '工作', tag: '沟通表达', children: [] },
              { content: '3. Explicit ask: clarify what decision is needed and by when', category: '工作', tag: '沟通表达', children: [] }
            ]
          }
        ]
      },
      {
        date: d9,
        content: 'Tried syntopical comparative reading around one topic: instead of reading one book cover-to-cover passively, compared chapters from three books on habit formation to map where they agree and differ.',
        summary: 'Used question-driven comparative reading across multiple books to build a balanced mental model.',
        manualCategory: '阅读',
        manualTag: '主题阅读',
        points: [
          {
            content: 'Syntopical Reading: Read With a Guiding Question',
            category: '阅读',
            tag: '主题阅读',
            children: [
              { content: 'Compare 2-3 authors on the same question to spot hidden assumptions', category: '阅读', tag: '主题阅读', children: [] },
              { content: 'Synthesize shared principles and edge cases into one structured mind map', category: '阅读', tag: '主题阅读', children: [] }
            ]
          }
        ]
      },
      {
        date: d13,
        content: 'Applied the tiny habits starter rule: lowered the bar from "exercise 1 hour" to "put on walking shoes for 10 minutes". Removing startup friction made showing up every day effortless.',
        summary: 'Used 2-minute micro-habits to overcome procrastination and build daily consistency.',
        manualCategory: '生活',
        manualTag: '习惯养成',
        points: [
          {
            content: 'Tiny Habits: Shrink Startup Friction First',
            category: '生活',
            tag: '习惯养成',
            children: [
              { content: 'Scale a new habit down until it takes under 2 minutes to begin even on tired days', category: '生活', tag: '习惯养成', children: [] },
              { content: 'Anchor the habit to an existing cue (e.g., right after morning coffee or dinner)', category: '生活', tag: '习惯养成', children: [] }
            ]
          },
          {
            content: 'Consistency Beats Occasional Intensity',
            category: '生活',
            tag: '习惯养成',
            children: [
              { content: 'Never miss twice in a row; gentle daily streaks compound faster than sporadic sprints', category: '生活', tag: '习惯养成', children: [] }
            ]
          }
        ]
      }
    ]
  }
  return [
    {
      date: d0,
      content: '今天实践了费曼学习法：学完一个新知识点后合上资料，试着用三句通俗大白话讲给外行听。凡是讲卡壳或含糊的地方，正是自己的理解盲区；单独记成精简卡片，隔天复习牢固度远胜反复划线。',
      summary: '通过脱稿费曼复述精准定位理解盲区，并转化为可复习的精简卡片。',
      manualCategory: '学习',
      manualTag: '学习方法',
      points: [
        {
          content: '费曼学习法：以教代学检验真实掌握',
          category: '学习',
          tag: '学习方法',
          children: [
            { content: '反复通读容易产生「看懂了」的错觉，合上笔记复述才能暴露断层', category: '学习', tag: '学习方法', children: [] },
            { content: '把讲卡壳的概念用生活类比改写，加入间隔重复定期巩固', category: '学习', tag: '学习方法', children: [] }
          ]
        },
        {
          content: '主动回忆远胜被动划线',
          category: '学习',
          tag: '学习方法',
          children: [
            { content: '每学完一小节花 3 分钟用自己的话写 2~3 条核心结论', category: '学习', tag: '学习方法', children: [] }
          ]
        }
      ]
    },
    {
      date: d0,
      content: '优化了周会任务拆解方式：不再只写「推进某某事项」这类模糊待办，而是会前先拆清具体交付物、唯一负责人与节点日期，把大目标切分为半天可验证的小里程碑，周中返工沟通明显减少。',
      summary: '将模糊周会目标拆解为明确交付物、负责人与小里程碑，减少协作返工。',
      manualCategory: '工作',
      manualTag: '任务拆解',
      points: [
        {
          content: '周会任务拆解三要素',
          category: '工作',
          tag: '任务拆解',
          children: [
            { content: '明确「做到什么样算完成」的具体交付物，拒绝含糊动词', category: '工作', tag: '任务拆解', children: [] },
            { content: '每项子任务只落一位直接责任人，并约定明确的检查节点', category: '工作', tag: '任务拆解', children: [] }
          ]
        },
        {
          content: '用短周期里程碑提前暴露风险',
          category: '工作',
          tag: '任务拆解',
          children: [
            { content: '把长周期任务切小，卡点能在中途及时对齐而不拖到截止前夜', category: '工作', tag: '任务拆解', children: [] }
          ]
        }
      ]
    },
    {
      date: d1,
      content: '精读《深度工作》核心章节并落地实测：每天上午锁定一个 90 分钟免打扰深度专注块，期间关闭消息弹窗，把零碎沟通集中到午间和傍晚两次统一处理，思维连贯度和产出质量提升很明显。',
      summary: '用固定 90 分钟深度专注块与定时批处理消息，大幅减少注意力切换损耗。',
      manualCategory: '阅读',
      manualTag: '精读笔记',
      points: [
        {
          content: '《深度工作》：守住整块无干扰注意力',
          category: '阅读',
          tag: '精读笔记',
          children: [
            { content: '频繁切换消息会留下「注意力残留」，显著拉低深度思考效率', category: '阅读', tag: '精读笔记', children: [] },
            { content: '把每天最重要的 90 分钟像重要会议一样提前写进日程表', category: '阅读', tag: '精读笔记', children: [] }
          ]
        },
        {
          content: '浅层杂务集中批处理',
          category: '阅读',
          tag: '精读笔记',
          children: [
            { content: '在固定窗口集中回复消息与邮件，避免每 5 分钟被打断一次', category: '阅读', tag: '精读笔记', children: [] }
          ]
        }
      ]
    },
    {
      date: d2,
      content: '坚持了一周「10 分钟晚间复盘 + 固定睡眠节律」：晚上花几分钟写下今天做得不错的 3 件小事和明天头号重点，睡前 45 分钟把手机放远不再刷短视频，入睡速度和次日清醒度明显变好。',
      summary: '以 10 分钟晚间复盘清空大脑杂念，配合睡前远离屏幕稳定作息节律。',
      manualCategory: '生活',
      manualTag: '作息节律',
      points: [
        {
          content: '晚间复盘：给大脑一个温柔的收尾',
          category: '生活',
          tag: '作息节律',
          children: [
            { content: '提前写下明天最重要的 1~2 件事，减少躺在床上反复惦记', category: '生活', tag: '作息节律', children: [] },
            { content: '记录微小进展积累正向反馈，告别一天结束时的空虚焦虑', category: '生活', tag: '作息节律', children: [] }
          ]
        },
        {
          content: '建立可坚持的睡前减压仪式',
          category: '生活',
          tag: '作息节律',
          children: [
            { content: '睡前 45 分钟减少蓝光刺激，保持相对固定的起床时间锚定生物钟', category: '生活', tag: '作息节律', children: [] }
          ]
        }
      ]
    },
    {
      date: d4,
      content: '彻底告别「收藏即学会」的囤积焦虑：以后遇到好文章不再顺手丢进收藏夹吃灰，而是当场用自己的话提炼 2~3 条启发，并顺手写一句「我准备用在哪里」；宁可少存几篇，每篇都真正消化可复用。',
      summary: '打破「只收藏不看」怪圈，改为即时提炼要点并绑定个人应用场景。',
      manualCategory: '学习',
      manualTag: '知识管理',
      points: [
        {
          content: '告别只收藏不看：用消化替代囤积',
          category: '学习',
          tag: '知识管理',
          children: [
            { content: '未经消化的链接堆成待办压力，值得留下的内容一定能用三句话讲清', category: '学习', tag: '知识管理', children: [] },
            { content: '给每条笔记补一句具体使用场景，未来翻阅时才能立刻派上用场', category: '学习', tag: '知识管理', children: [] }
          ]
        },
        {
          content: '短小原子化笔记更适合长期复盘',
          category: '学习',
          tag: '知识管理',
          children: [
            { content: '把长文拆成独立要点，既方便导图浏览也方便 FSRS 定时巩固', category: '学习', tag: '知识管理', children: [] }
          ]
        }
      ]
    },
    {
      date: d6,
      content: '在跨部门同步中练习了「三段式书面沟通」：第一句先亮明结论或状态，第二段用短条目列清背景与备选方案，最后明确需要对方协助确认什么以及期望回复时间，对方几乎一次就能秒懂拍板。',
      summary: '采用「结论先行 → 背景方案 → 明确诉求」三段式写法，显著提升书面协作效率。',
      manualCategory: '工作',
      manualTag: '沟通表达',
      points: [
        {
          content: '三段式书面沟通模板',
          category: '工作',
          tag: '沟通表达',
          children: [
            { content: '第一段结论先行：首句直接交代结果、建议或当前进展', category: '工作', tag: '沟通表达', children: [] },
            { content: '第二段精简依据：用 2~3 条分点说明背景与方案利弊，方便扫读', category: '工作', tag: '沟通表达', children: [] },
            { content: '第三段明确诉求：写清需要谁做什么决定、截止时间是何时', category: '工作', tag: '沟通表达', children: [] }
          ]
        }
      ]
    },
    {
      date: d9,
      content: '尝试了「主题式对比阅读」：围绕习惯养成这一主题，不再闷头按顺序啃完一整本书，而是同时翻阅两三本不同作者的相关章节，对比他们观点一致与分歧的地方，很快拼出了立体可落地的认知框架。',
      summary: '带着具体问题横向对比多本好书，快速建立立体且不偏信单一观点的知识框架。',
      manualCategory: '阅读',
      manualTag: '主题阅读',
      points: [
        {
          content: '主题式对比阅读：带着问题横向翻阅',
          category: '阅读',
          tag: '主题阅读',
          children: [
            { content: '同时对照 2~3 位作者对同一问题的解法，看清各自适用前提', category: '阅读', tag: '主题阅读', children: [] },
            { content: '将共识原则与差异取舍整理到同一张思维导图，吸收速度翻倍', category: '阅读', tag: '主题阅读', children: [] }
          ]
        }
      ]
    },
    {
      date: d13,
      content: '实践「微习惯启动法」克服拖延：把目标从「每天运动 1 小时 / 读书 30 页」降成「换鞋出门走 10 分钟 / 睡前翻开读 1 页」。把起步阻力降到几乎为零后，一旦开始往往会自然多做不少，连续打卡轻松很多。',
      summary: '通过「两分钟微习惯」消除起步心理阻力，用细水长流的连续性替代三分钟热度。',
      manualCategory: '生活',
      manualTag: '习惯养成',
      points: [
        {
          content: '微习惯启动法：先消灭起步阻力',
          category: '生活',
          tag: '习惯养成',
          children: [
            { content: '把新习惯缩小到疲惫时也能 2 分钟完成的极低门槛，先做到再做好', category: '生活', tag: '习惯养成', children: [] },
            { content: '把微习惯绑定到已有固定动作后（如晚饭后散步、早起喝水后翻书）', category: '生活', tag: '习惯养成', children: [] }
          ]
        },
        {
          content: '细水长流胜过偶尔突击',
          category: '生活',
          tag: '习惯养成',
          children: [
            { content: '允许偶尔中断一天但绝不连续停两天，轻松把好习惯跑成日常本能', category: '生活', tag: '习惯养成', children: [] }
          ]
        }
      ]
    }
  ]
}

async function seedDemoExperience() {
  if (isDemoSeedBusy) return
  isDemoSeedBusy = true
  const btn = $('#demo-seed-load-btn')
  if (btn) btn.disabled = true
  try {
    const baseDate = (ctx.appInfo && ctx.appInfo.today) || ctx.currentDate || syncToday()
    const en = isEnglish()
    const items = buildDemoSeedPayloads(baseDate, en)
    // 记录导入前用户已有的标签与分类，避免清空示例时误删基础大类或用户自建标签
    let preExistingTags = new Set()
    try {
      const existingRows = (await ctx.invoke('listTags')) || []
      preExistingTags = new Set(existingRows.map((r) => String(r && r.tag || '').trim()).filter(Boolean))
    } catch {}
    const demoTagsAdded = []
    const createdIds = []
    for (const item of items) {
      const res = await ctx.invoke('saveRecord', {
        ...item,
        rawResponse: '{"demoSeed":true}',
        aiProvider: 'demo',
        periodType: 'day',
        periodRange: '',
        images: [],
        files: []
      })
      if (res && Number.isFinite(Number(res.recordId)) && Number(res.recordId) > 0) {
        createdIds.push(Number(res.recordId))
      }
      const mt = String(item.manualTag || '').trim()
      if (mt && !preExistingTags.has(mt) && !OSS_PROTECTED_BASE_CATS.has(mt)) demoTagsAdded.push(mt)
    }
    setDemoSeedIds(createdIds)
    setDemoSeedTags(demoTagsAdded)
    // 同步点亮历史回顾「行动建议」页签（当前周 + 当前月），清空示例时一并清理
    const demoPeriods = computeDemoWeekMonthRanges(baseDate)
    const demoActions = buildDemoActionModules(baseDate, en)
    const savedPeriods = []
    for (const pr of demoPeriods) {
      try {
        await ctx.invoke('saveActionManual', pr.type, pr.start, pr.end, demoActions)
        savedPeriods.push(pr)
      } catch {}
    }
    setDemoActionPeriods(savedPeriods)
    if (ctx.appInfo && ctx.appInfo.yearRange) ctx.appInfo.yearRange.hasData = true
    ctx.currentDate = baseDate
    const dp = $('#date-picker'); if (dp) dp.value = ctx.currentDate
    invalidateRecordCaches()
    markMindmapDirty()
    ctx.memoryMod.mmInited = false
    try { await ctx.refreshDictState() } catch {}
    await loadDay()
    updateWindowTitle({ noRoll: true })
    showHud(en ? 'Demo data loaded (8 everyday notes across 2 weeks)' : '已载入 8 条跨两周日常示例数据', { type: 'success', duration: 2200 })
  } catch (err) {
    setStatus(isEnglish() ? `Load demo failed: ${err.message}` : `载入示例失败：${err.message}`, 'error')
  } finally {
    isDemoSeedBusy = false
    if (btn) btn.disabled = false
  }
}

async function clearDemoExperience() {
  if (isDemoSeedBusy) return
  const ids = getDemoSeedIds()
  const actionPeriods = getDemoActionPeriods()
  const demoTags = getDemoSeedTags()
  if (!ids.length && !actionPeriods.length && !demoTags.length) return
  isDemoSeedBusy = true
  const btn = $('#demo-seed-clear-btn')
  if (btn) btn.disabled = true
  try {
    for (const id of ids) {
      try { await ctx.invoke('deleteRecord', id) } catch {}
      try { await ctx.invoke('hardDeleteTrashRecord', id) } catch {}
    }
    for (const pr of actionPeriods) {
      try { await ctx.invoke('saveActionManual', pr.type, pr.start, pr.end, { action: [], pitfall: [], question: [] }) } catch {}
    }
    // 仅清理未被用户自建记录引用的示例临时二级标签，完整保留 4 个基础大类与用户自建分类
    if (demoTags.length) {
      try {
        const latestTags = (await ctx.invoke('listTags')) || []
        const tagMeta = new Map(latestTags.map((r) => [String(r && r.tag || '').trim(), r]))
        for (const tg of demoTags) {
          if (OSS_PROTECTED_BASE_CATS.has(tg)) continue
          const row = tagMeta.get(tg)
          if (!row) continue
          const isCategoryPlaceholder = String(row.category || '').trim() === tg
          if (!isCategoryPlaceholder && (Number(row.count) || 0) === 0) {
            try { await ctx.invoke('deleteTag', tg) } catch {}
          }
        }
      } catch {}
    }
    setDemoSeedIds([])
    setDemoActionPeriods([])
    setDemoSeedTags([])
    purgeUndoForRecordIds(ids)
    try {
      const yr = await ctx.invoke('recordYearRange')
      if (yr && ctx.appInfo) ctx.appInfo.yearRange = yr
    } catch {}
    invalidateRecordCaches()
    markMindmapDirty()
    ctx.memoryMod.mmInited = false
    try { await ctx.refreshDictState() } catch {}
    await loadDay()
    cascadeInvalidateViews()
    updateWindowTitle({ noRoll: true })
    showHud(isEnglish() ? 'Demo data cleared (starter & custom categories preserved)' : '示例记录与临时示例标签已清空（基础与自建分类已保留）', { type: 'success', duration: 1800 })
  } catch (err) {
    setStatus(isEnglish() ? `Clear demo failed: ${err.message}` : `清空示例失败：${err.message}`, 'error')
  } finally {
    isDemoSeedBusy = false
    if (btn) btn.disabled = false
  }
}

function buildDemoSeedBannerEl() {
  const en = isEnglish()
  const bar = document.createElement('div')
  bar.id = 'demo-seed-banner'
  bar.className = 'demo-seed-banner'
  const txt = document.createElement('span')
  txt.className = 'demo-seed-banner-text'
  txt.textContent = en ? 'Demo data active — your own notes are kept safe' : '当前含示例体验数据，清空时不会影响你自建的记录'
  const btn = document.createElement('button')
  btn.id = 'demo-seed-clear-btn'
  btn.type = 'button'
  btn.className = 'demo-seed-clear-btn'
  btn.textContent = en ? 'Clear Demo Data' : '一键清空示例'
  btn.addEventListener('click', () => { void clearDemoExperience() })
  bar.append(txt, btn)
  return bar
}

function buildDemoSeedEmptyCardEl() {
  const en = isEnglish()
  const card = document.createElement('div')
  card.id = 'demo-seed-empty-card'
  card.className = 'demo-seed-empty-card'
  const title = document.createElement('div')
  title.className = 'demo-seed-empty-title'
  title.textContent = en ? 'Welcome to StudyReviewTool' : '欢迎开始你的学习复盘'
  const desc = document.createElement('p')
  desc.className = 'demo-seed-empty-desc'
  desc.textContent = en
    ? 'Load 8 everyday sample notes across 2 weeks to explore heatmaps, 3-layout mind maps, action items, and FSRS review cards — clear anytime with one click.'
    : '一键注入 8 条跨两周日常示例记录，即刻体验热力图、三布局思维导图、行动建议与 FSRS 记忆复习卡；体验完可一键清空示例。'
  const btn = document.createElement('button')
  btn.id = 'demo-seed-load-btn'
  btn.type = 'button'
  btn.className = 'demo-seed-empty-btn'
  btn.textContent = en ? 'Load Demo Data' : '载入示例数据体验'
  btn.addEventListener('click', () => { void seedDemoExperience() })
  card.append(title, desc, btn)
  return card
}

function mountDemoSeedEmptyCardIfEmpty(list) {
  if (!list || ctx.dayRecords.length > 0 || getDemoSeedIds().length > 0) return
  const yr = ctx.appInfo && ctx.appInfo.yearRange
  // 严格三等 hasData === false：老用户(true) 与全部现役实窗 Stub(undefined) 绝不触发
  if (!yr || yr.hasData !== false) return
  const seq = ++demoSeedCheckSeq
  Promise.all([
    ctx.invoke('recordYearRange').catch(() => yr),
    ctx.invoke('listTrashRecords').catch(() => ({ recordCount: 0 }))
  ]).then(([freshYr, trashRes]) => {
    if (seq !== demoSeedCheckSeq) return
    if (ctx.dayRecords.length > 0 || getDemoSeedIds().length > 0) return
    const trCount = Number(trashRes && trashRes.recordCount) || 0
    if (!freshYr || freshYr.hasData !== false || trCount !== 0) return
    if (!list.isConnected || list.querySelector('#demo-seed-empty-card')) return
    list.appendChild(buildDemoSeedEmptyCardEl())
    const rc = document.getElementById('records-card')
    if (rc) rc.classList.remove('hidden')
  })
}

function refreshDemoSeedLocale() {
  const banner = $('#demo-seed-banner')
  if (banner && banner.parentNode) banner.replaceWith(buildDemoSeedBannerEl())
  const emptyCard = $('#demo-seed-empty-card')
  if (emptyCard && emptyCard.parentNode) emptyCard.replaceWith(buildDemoSeedEmptyCardEl())
}

function bindEvents() {
  // 生成总结
  $('#btn-generate').addEventListener('click', onGenerate)
  // 取消生成：中断主进程正在进行的 AI 请求
  $('#btn-cancel-generate').addEventListener('click', onCancelGenerate)
  // 监听 AI 自动重试进度，更新状态栏（避免长等待看起来像卡死）
  window.api.onAIProgress((info) => {
    const n = info && info.attempt
    if (n) setStatus(t('today.aiRetryingStatus', { n }), 'loading')
  })
  // ---- 图片附件（要求一）：粘贴 / 拖拽 / 缩略图管理 ----
  bindImageFeatures()
  // v1.0：今天 0 记录时右侧默认回顾昨日导图 —— 一聚焦/一输入就切回今天自己的空白框
  $('#input-text').addEventListener('focus', () => {
    ctx.dismissTodayReview()
    syncInputAutoHeight()
  })
  $('#input-text').addEventListener('blur', () => {
    syncInputEditingClass()
    syncInputAutoHeight()
  })
  $('#input-text').addEventListener('input', () => {
    syncInputEditingClass()
    ctx.dismissTodayReview()
  })
  // Ctrl+Enter 触发仅保存（v1.0：直连 onSaveOnly，由 isSavingRecord + 按钮 disabled 互斥防重入）
  $('#input-text').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      if (isImeCooling(e)) return
      e.preventDefault()
      e.stopPropagation()
      void onSaveOnly({ refocus: true })
    }
  })

  // 日期导航
  $('#btn-prev-day').addEventListener('click', (e) => { if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur(); shiftDay(-1) })
  $('#btn-next-day').addEventListener('click', (e) => { if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur(); shiftDay(1) })
  $('#btn-today').addEventListener('click', (e) => {
    if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
    // 先校准"今天"（跨午夜后 appInfo.today 已过期），再切到真实当前日
    const next = syncToday()
    if (next !== ctx.currentDate) stashAndClearDraftFor(ctx.currentDate)
    ctx.currentDate = next
    loadDay()
  })

  // 隐私弹窗确认
  $('#privacy-confirm').addEventListener('click', async () => {
    hide('#privacy-modal')
    try {
      await ctx.invoke('setSetting', 'privacy_ack', '1')
    } catch (err) {
      setStatus(t('common.saveFailed', { msg: err.message }), 'error')
    }
    mountDemoSeedEmptyCardIfEmpty($('#records-list'))
  })

  // 要点编辑弹窗
  $('#tag-cancel').addEventListener('click', () => hide('#tag-modal'))
  $('#tag-save').addEventListener('click', onSavePointEdit)

  // 记录编辑弹窗（一站式：分类/标签/图片/正文）
  $('#edit-record-cancel').addEventListener('click', onCancelRecordEdit)
  $('#edit-record-save').addEventListener('click', onSaveRecordEdit)
  const editFixBreaksBtn = $('#edit-record-fix-breaks')
  if (editFixBreaksBtn) {
    editFixBreaksBtn.addEventListener('click', (e) => {
      if (e.detail > 0) e.currentTarget.blur()
      const textarea = $('#edit-record-content')
      if (!textarea) return
      const res = mergeBrokenLines(textarea.value)
      if (res.mergedCount > 0) {
        textarea.value = res.text
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
        const msg = t('today.editFixBreaksDone', { count: res.mergedCount })
        showToast(msg, 2200)
        setStatus(msg, 'ok')
      } else {
        showToast(t('today.editFixBreaksNone'), 1600)
      }
    })
  }
  const editRecContent = $('#edit-record-content')
  if (editRecContent) editRecContent.addEventListener('input', syncEditRecordSaveState)
  const editRecFileInput = $('#edit-record-file')
  if (editRecFileInput) {
    editRecFileInput.accept = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml'
    editRecFileInput.addEventListener('change', onEditRecordFilePicked)
  }
  // 「+ 添加图片」按钮随缩略图列表动态渲染（保证始终在列表末尾），点击时打开文件选择器
  // 图片管理区支持拖拽追加图片（只绑一次）
  const editDropBox = $('#edit-record-thumbs')
  editDropBox.addEventListener('dragover', (e) => {
    e.preventDefault()
    editDropBox.classList.add('dragover')
  })
  editDropBox.addEventListener('dragleave', () => editDropBox.classList.remove('dragover'))
  editDropBox.addEventListener('drop', async (e) => {
    e.preventDefault()
    editDropBox.classList.remove('dragover')
    for (const file of e.dataTransfer?.files || []) {
      await addEditRecordImage(file)
    }
  })
  // Ctrl+V 粘贴剪贴板图片：绑在整个弹窗上，剪贴板里有图片才拦截，纯文字放行给 textarea
  $('#edit-record-modal').addEventListener('paste', onEditModalPaste)

  // 修改记录分类/标签弹窗（分步：先分类，有历史标签才选标签）
  $('#edit-category-cancel').addEventListener('click', closeCategoryModal)
  // v1.0：弹窗已无「保存」按钮 —— 选完标签即自动落库并关窗（见 onCatStep2Change）
  $('#edit-cat-select').addEventListener('change', onCatStep1Change)
  $('#edit-cat-select').addEventListener('dd:pick', onEditCatPicked)
  $('#edit-tag-select').addEventListener('change', onCatStep2Change)
  // v1.0：点击「当前已选中的同一个标签」不会触发 change，靠 dd:pick 兜住
  $('#edit-tag-select').addEventListener('dd:pick', onCatTagPicked)
  ctx.bindNewInput('#edit-cat-new', onCreateCatDone)
  ctx.bindNewInput('#edit-tag-new', onCreateCatTagDone)

  // ---- v73 / v1.0：一键统一设置「本日」分类/标签（就近级联浮层 + 原位轻确认）----
  $('#btn-batch-cat').addEventListener('click', (e) => {
    e.stopPropagation()
    void ctx.openBatchCategoryPopover(e.currentTarget)
  })
  $('#batch-cat-select').addEventListener('change', onBatchCatChange)
  $('#batch-cat-select').addEventListener('dd:pick', onBatchCatPicked)
  $('#batch-tag-select').addEventListener('change', onBatchTagChange)
  ctx.bindNewInput('#batch-cat-new', onBatchNewCatDone)
  ctx.bindNewInput('#batch-tag-new', onBatchNewTagDone)
  $('#batch-cat-cancel').addEventListener('click', () => closeBatchCategoryModal())
  $('#batch-cat-save').addEventListener('click', () => onBatchCatSave())

  // ---- Claude 手动总结弹窗（v1.0：粘贴即自动解析并折叠原文） ----
  $('#btn-claude').addEventListener('click', openClaudeModal)
  $('#claude-cancel').addEventListener('click', () => hide('#claude-modal'))
  $('#claude-save').addEventListener('click', onClaudeSave)
  let claudeAutoParseTimer = null
  const scheduleClaudeAutoParse = (delayMs = 0) => {
    if (claudeAutoParseTimer) clearTimeout(claudeAutoParseTimer)
    claudeAutoParseTimer = setTimeout(() => {
      claudeAutoParseTimer = null
      const val = ($('#claude-paste')?.value || '').trim()
      if (!val) {
        claudeParsed = null
        $('#claude-preview')?.classList.add('hidden')
        $('#claude-parsed-bar')?.classList.add('hidden')
        $('#claude-paste-wrap')?.classList.remove('hidden')
        const saveBtn = $('#claude-save')
        if (saveBtn) saveBtn.disabled = true
        return
      }
      void onClaudePreview()
    }, delayMs)
  }
  $('#claude-paste')?.addEventListener('paste', () => scheduleClaudeAutoParse(0))
  $('#claude-paste')?.addEventListener('input', () => scheduleClaudeAutoParse(260))
  $('#claude-repaste-btn')?.addEventListener('click', () => {
    const wrap = $('#claude-paste-wrap')
    const btn = $('#claude-repaste-btn')
    if (!wrap) return
    const willShow = wrap.classList.contains('hidden')
    wrap.classList.toggle('hidden', !willShow)
    if (btn) btn.textContent = willShow ? t('today.claudeCollapseRawBtn') : t('today.claudeRepasteBtn')
    if (willShow) requestAnimationFrame(() => $('#claude-paste')?.focus())
  })

  // ---- 行动建议 Claude 手动弹窗（v1.0：打开自动复制 + 粘贴自动解析并折叠原文） ----
  $('#action-claude-cancel').addEventListener('click', () => hide('#action-claude-modal'))
  $('#action-claude-save').addEventListener('click', ctx.onActionClaudeSave)
  let actionClaudeAutoParseTimer = null
  const scheduleActionClaudeAutoParse = (delayMs = 0) => {
    if (actionClaudeAutoParseTimer) clearTimeout(actionClaudeAutoParseTimer)
    actionClaudeAutoParseTimer = setTimeout(() => {
      actionClaudeAutoParseTimer = null
      const val = ($('#action-claude-paste')?.value || '').trim()
      if (!val) {
        ctx.actionClaudeParsed = null
        $('#action-claude-preview')?.classList.add('hidden')
        $('#action-claude-parsed-bar')?.classList.add('hidden')
        $('#action-claude-paste-wrap')?.classList.remove('hidden')
        const saveBtn = $('#action-claude-save')
        if (saveBtn) saveBtn.disabled = true
        return
      }
      void ctx.onActionClaudePreview()
    }, delayMs)
  }
  $('#action-claude-paste')?.addEventListener('paste', () => scheduleActionClaudeAutoParse(0))
  $('#action-claude-paste')?.addEventListener('input', () => scheduleActionClaudeAutoParse(260))
  $('#action-claude-repaste-btn')?.addEventListener('click', () => {
    const wrap = $('#action-claude-paste-wrap')
    const btn = $('#action-claude-repaste-btn')
    if (!wrap) return
    const willShow = wrap.classList.contains('hidden')
    wrap.classList.toggle('hidden', !willShow)
    if (btn) btn.textContent = willShow ? t('today.claudeCollapseRawBtn') : t('today.claudeRepasteBtn')
    if (willShow) requestAnimationFrame(() => $('#action-claude-paste')?.focus())
  })

  // ---- 顶部页签切换：今日复盘 / 历史回顾 / 仪表盘 / 记忆复习 ----
  $('#tab-main').addEventListener('click', () => ctx.navMod.switchTab('main'))
  $('#tab-history').addEventListener('click', () => ctx.navMod.switchTab('history'))
  $('#tab-dashboard').addEventListener('click', () => ctx.navMod.switchTab('dashboard'))
  $('#tab-memory').addEventListener('click', () => ctx.navMod.switchTab('memory'))
  const dueCard = $('#dash-due-card')
  if (dueCard) {
    dueCard.addEventListener('click', () => ctx.navMod.switchTab('review'))
    dueCard.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        ctx.navMod.switchTab('review')
      }
    })
  }

  // ---- 历史回顾筛选 ----
  // v72 修复 BUG-003：切换「查看方式 / 周起始日 / 月份 / 年份」后自动重查。
  // 旧实现只给「查看方式」绑了 onHistoryModeChange（而它只切控件显隐、不查数据），
  // 于是出现「下拉框已切到『年』、行动建议却仍写着本周 2026-09-14 ~ 2026-09-20」的上下脱节。
  //
  // 为什么绑在 change 事件上、而不是塞进 onHistoryModeChange() 内部：
  //   gotoHistoryDate()（热力图下钻）会**程序化**调用 onHistoryModeChange() 切控件；
  //   若函数内部直接发起查询，就会与它随后的显式查询并发抢数据（正是它原注释在防的事）。
  //   `.value = 'x'` 赋值不触发 change → 绑事件天然只对"用户真实操作"生效。
  // 250ms 防抖：日期面板连续翻页/连点不会打出多次查询。
  $('#history-mode').addEventListener('change', () => {
    ctx.periodRangeInSync = false
    ctx.clearDashboardDrillState({ restoreRange: false })
    ctx.onHistoryModeChange()
    // v76.5：切模式 = 从「当前周 / 当前月 / 当年」开始看。控件与数据一起复位，
    // 不再沿用上一个模式残留的旧范围（否则会出现「控件写着 8 月、数据是上周」的错位观感）。
    ctx.resetHistoryRangeToNow()
    ctx.scheduleHistoryAutoQuery()
  })
  $('#history-week-date').addEventListener('change', () => {
    ctx.periodRangeInSync = false
    ctx.clearDashboardDrillState({ restoreRange: false })
    ctx.scheduleHistoryAutoQuery()
  })
  $('#history-month').addEventListener('change', () => {
    ctx.periodRangeInSync = false
    ctx.clearDashboardDrillState({ restoreRange: false })
    ctx.scheduleHistoryAutoQuery()
  })
  $('#history-year').addEventListener('change', () => {
    ctx.periodRangeInSync = false
    ctx.clearDashboardDrillState({ restoreRange: false })
    ctx.scheduleHistoryAutoQuery()
  })
  // v76.7：原 `$('#history-query').addEventListener('click', () => loadHistory())` 已删除 ——
  // 按钮本身也从 index.html 移除了（理由见那里的注释）。
  // v39：干掉原生日期弹窗——历史回顾的周起始日 / 月份选择换自研圆角面板
  // v76.7：周模式加 displayValue —— 输入框显示整周区间「YYYY-MM-DD ~ YYYY-MM-DD」，
  // 内部锚点仍是用户点的那一天（区间首日），computeHistoryRange() 按它算周界。
  attachDatePicker($('#history-week-date'), {
    mode: 'day',
    displayValue: ctx.weekDisplayOf,
    markedDates: ctx.dashboardMod.loadRecordDatesForYear
  })
  // v76.84：月份也加 displayValue —— 当年显示「10月」，原始 YYYY-MM 由 dataset.rawValue 承接
  attachDatePicker($('#history-month'), { mode: 'month', displayValue: ctx.monthDisplayOf })
  // v39：干掉 Windows 原生 <select>——全部替换为自定义下拉（原生 select 仅作数据源隐藏保留）
  document.querySelectorAll('select').forEach((s) => enhanceSelect(s))
  ctx.bindDdCreateHandlers() // v76.73 靶点1：下拉「＋ 新建…」→ 原位输入 + 写配置字典
  // 周期版 Claude 总结（周/月/年）——v67 起按钮移入「周期总结」pane 右上角操作组。
  // 改绑 onGenerateCurrentPeriodSummary：与同区空态 CTA 同源，范围与下拉框不一致时先自动重查，
  // 保证弹窗里的汇总范围 === 用户眼前看到的周期（内部仍是 openClaudeHistoryModal，弹窗逻辑未变）。
  $('#history-claude').addEventListener('click', ctx.onGenerateCurrentPeriodSummary)
  // v76.31 周期总结页右上角新增「用DeepSeek总结」：API 直调 + 保存，跳过复制弹窗
  $('#history-deepseek').addEventListener('click', ctx.onGeneratePeriodDeepSeek)
  // 三视图切换（大纲/时间线/导图）与时间线排序
  document.querySelectorAll('#history-view-switch .seg-btn').forEach((b) => {
    b.addEventListener('click', () => {
      closeDatePicker()
      closeAllDropdowns()
      notifyFloatingOpen('history-view-switch')
      ctx.historyView = b.dataset.view
      ctx.renderHistoryView()
      if (typeof syncAllScrollLatestPills === 'function') syncAllScrollLatestPills()
    })
  })
  // v76.83：两个独立按钮 → 单按钮上下箭头翻转
  document.querySelectorAll('#timeline-sort .tl-sort-btn').forEach((b) => {
    b.addEventListener('click', () => {
      ctx.timelineAsc = !ctx.timelineAsc
      b.dataset.sort = ctx.timelineAsc ? 'asc' : 'desc'
      b.classList.toggle('asc', ctx.timelineAsc)
      const txtEl = b.querySelector('.tl-sort-text')
      if (txtEl) txtEl.textContent = ctx.timelineAsc ? t('history.sortOld') : t('history.sortNew')
      b.setAttribute('aria-label', ctx.timelineAsc ? t('history.sortAscAria') : t('history.sortDescAria'))
      // v76.8 修复：这里原来调 renderTimelineView() 无参 —— 该函数签名是
      // renderTimelineView(records)，无参时 !records 成立，会把整页时间线
      // 刷成「这个时间范围内还没有记录」。排序只改方向，走 renderHistoryView()
      // 用当前已加载的数据整体重渲染即可（含筛选联动）。
      ctx.renderHistoryView()
      if (typeof syncAllScrollLatestPills === 'function') syncAllScrollLatestPills()
    })
  })
  // v68：头部「复制最新 / 导出 Markdown」已删除（与卡片内自带操作重复），
  // 复制/导出统一走下面的委托监听（data-summary-copy / data-summary-export）
  $('#history-period-summaries').addEventListener('click', (e) => {
    const copyBtn = e.target.closest('[data-summary-copy]')
    if (copyBtn) ctx.copyPeriodSummaryById(Number(copyBtn.dataset.summaryCopy))
    const exportBtn = e.target.closest('[data-summary-export]')
    if (exportBtn) ctx.exportPeriodSummaryById(Number(exportBtn.dataset.summaryExport))
  })

  // ---- 设置弹窗 ----
  $('#btn-settings').addEventListener('click', ctx.openSettingsModal)
  $('#settings-cancel').addEventListener('click', () => {
    ctx.cleanupSettingsModalClose?.()
    hide('#settings-modal')
  })
  // v76.2 移动端设置全屏页「‹ 返回」（桌面端该元素被 CSS 隐藏，绑定无副作用）
  const sMobileBack = document.getElementById('settings-mobile-back')
  if (sMobileBack) {
    sMobileBack.addEventListener('click', () => {
      ctx.cleanupSettingsModalClose?.()
      hide('#settings-modal')
    })
  }
  $('#settings-save').addEventListener('click', ctx.onSaveSettings)
  $('#provider-select').addEventListener('change', ctx.onProviderSelectChange)

  // ---- 知识库同步（v42）：路径/自动同步即改即存；立即同步反馈统计 ----
  const langSel = $('#lang-select')
  if (langSel) {
    langSel.addEventListener('change', async () => {
      const pref = langSel.value || 'system'
      try {
        const state = await ctx.invoke('setUiLang', pref)
        setRendererLang(state.pref || pref, state.systemLocale)
      } catch (err) {
        setRendererLang(pref)
        setStatus(t('settings.saveFailed', { msg: err.message }), 'error')
      }
    })
  }
  const vaultPathEl = $('#vault-path')
  if (vaultPathEl) {
    vaultPathEl.addEventListener('input', () => {
      if (typeof ctx.syncVaultPathUiState === 'function') ctx.syncVaultPathUiState(null, { keepStatus: true })
    })
    vaultPathEl.addEventListener('change', async () => {
      try {
        const cfg = await ctx.invoke('setVaultConfig', { path: vaultPathEl.value })
        if (typeof ctx.syncVaultPathUiState === 'function') {
          ctx.syncVaultPathUiState(cfg, {
            statusText: !cfg.path
              ? t('settings.vaultPathCleared')
              : (cfg.exists ? t('settings.vaultPathSavedOk') : t('settings.vaultPathSavedWarn'))
          })
        } else {
          vaultPathEl.value = cfg.path || ''
          $('#vault-status').textContent = !cfg.path
            ? t('settings.vaultPathCleared')
            : (cfg.exists ? t('settings.vaultPathSavedOk') : t('settings.vaultPathSavedWarn'))
        }
      } catch (err) {
        $('#vault-status').textContent = t('common.saveFailed', { msg: err.message })
      }
    })
  }
  $('#vault-path-browse')?.addEventListener('click', (e) => {
    if (e.detail > 0) e.currentTarget.blur()
    ctx.onPickVaultFolder()
  })
  $('#vault-path-clear')?.addEventListener('click', (e) => {
    if (e.detail > 0) e.currentTarget.blur()
    ctx.onClearVaultPath()
  })
  $('#vault-autosync').addEventListener('change', async () => {
    try { await ctx.invoke('setVaultConfig', { autoSync: $('#vault-autosync').checked }) } catch (err) {
      $('#vault-status').textContent = t('common.saveFailed', { msg: err.message })
    }
    // v76.27：开关一变，手机联动状态卡跟着切文案/配色（纯展示，不动同步逻辑）
    ctx.renderVaultMobileCard()
  })
  ctx.renderVaultMobileCard()
  // v1.0：「立即同步」移除缩圆球重动效，改走零形变稳宽轻反馈
  $('#vault-sync-btn')?.addEventListener('click', (e) => {
    if (e.detail > 0) e.currentTarget.blur()
    ctx.onVaultSyncNow()
  })
  $('#vault-open-btn')?.addEventListener('click', (e) => {
    if (e.detail > 0) e.currentTarget.blur()
    ctx.invoke('openVaultFolder')
  })

  // ---- 设置弹窗左右分栏：Tab 切换（只切面板显隐，不动任何表单值）----
  for (const tab of document.querySelectorAll('.settings-tab')) {
    tab.addEventListener('click', () => {
      if (typeof ctx.closeDictRowMenu === 'function') ctx.closeDictRowMenu()
      if (typeof ctx.closeAIModelDropdown === 'function') ctx.closeAIModelDropdown()
      for (const t of document.querySelectorAll('.settings-tab')) {
        t.classList.toggle('active', t === tab)
      }
      const name = tab.dataset.tab
      for (const p of document.querySelectorAll('.settings-panel')) {
        p.classList.toggle('active', p.dataset.panel === name)
      }
      // v1.0 SET-02：切 Tab 自动滚动回顶
      const sb = $('#settings-modal .settings-body')
      if (sb) sb.scrollTop = 0
      // v76.97：底栏语义跟着 Tab 走（外观=即改即存 → 只有「完成」）
      ctx.syncFooterForPanel(name)
      // v76.42：切到回收站时才拉列表（懒加载，省掉一次无谓查询）
      if (name === 'trash') ctx.renderTrash()
    })
  }
  // v1.0 POL-01：侧栏 Tab 键盘 ArrowUp / ArrowDown 导航
  const settingsTabsBox = $('#settings-modal .settings-tabs')
  if (settingsTabsBox) {
    settingsTabsBox.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      const cur = e.target.closest('.settings-tab')
      const tabs = [...document.querySelectorAll('.settings-tab')]
      if (!cur || !tabs.length) return
      e.preventDefault()
      const idx = tabs.indexOf(cur)
      const nextIdx = e.key === 'ArrowDown' ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length
      const nextTab = tabs[nextIdx]
      if (nextTab) {
        nextTab.click()
        nextTab.focus()
      }
    })
  }
  // v1.0 SET-04：整行点击 .switch-row 触发开关切换（严格放行控件本身防双触发）
  const settingsModalEl = $('#settings-modal')
  if (settingsModalEl) {
    settingsModalEl.addEventListener('click', (e) => {
      const row = e.target.closest('.switch-row')
      if (!row) return
      if (e.target.closest('label.switch, input, button, a, .info-icon')) return
      const cb = row.querySelector('input[type="checkbox"]:not(:disabled)')
      if (cb) cb.click()
    })
  }

  // ---- v1.0 回收站：当前分栏独立清空（原地 3 秒两段轻确认，取消长按等待）----
  const trashEmptyBtn = $('#trash-empty-btn')
  if (trashEmptyBtn) {
    bindTwoStepConfirm(trashEmptyBtn, {
      timeout: 3000,
      getIdleLabel: () => (isEnglish() ? 'Empty' : '清空'),
      getArmedLabel: () => (isEnglish() ? 'Confirm empty?' : '确认清空？'),
      onConfirm: ctx.emptyTrashDirect
    })
  }
  ctx.bindTrashToolbar()

  if (!isHttpMode) {
    $('#mobile-pin-save').addEventListener('click', async () => {
      const pin = $('#mobile-pin-input').value.trim()
      const msg = $('#mobile-pin-msg')
      if (!/^[A-Za-z0-9]{4,16}$/.test(pin)) {
        msg.textContent = t('mobile.pinInvalid')
        return
      }
      try {
        await ctx.invoke('setMobilePin', pin) // 主进程内部已熔断：所有已连设备立即下线
        $('#mobile-pin-input').value = ''
        $('#mobile-pin-display').textContent = '••••••'
        msg.textContent = t('mobile.pinSaved')
        const status = await ctx.invoke('getMobileStatus')
        window.__mobileStatus = status
        await ctx.refreshMobileQR() // epoch 已变 → 二维码同步重绘
        showToast(t('mobile.pinSaved'))
      } catch (err) {
        msg.textContent = t('common.saveFailed', { msg: err.message })
      }
    })
    bindTwoStepConfirm($('#mobile-qr-refresh'), {
      timeout: 3000,
      getIdleHTML: () => icon('refresh-cw') + ' ' + t('mobile.qrRefreshBtn'),
      getArmedLabel: () => (isEnglish() ? 'Confirm reset?' : '确认重置？'),
      onConfirm: ctx.onRefreshMobileQR
    })
    $('#mobile-addr-copy').addEventListener('click', async () => {
      const text = ($('#mobile-addr-text') || {}).textContent || ''
      if (!text) return showToast(t('mobile.addrEmptyToast'))
      try {
        await ctx.invoke('copyToClipboard', text)
        showToast(t('mobile.addrCopiedToast', { addr: text }))
      } catch (err) {
        showToast(t('common.copyFailed', { msg: err.message }))
      }
    })
  }

  const mtabbar = $('#mobile-tabbar')
  if (mtabbar) {
    const mqMobile = matchMedia('(max-width: 768px)')
    const fillMobileDate = () => {
      const box = $('#mobile-topbar-date')
      if (!box) return
      const text = formatMonthDayWeekday(formatDate(new Date()))
      const span = $('#mtb-date-text')
      if (span) span.textContent = text
      else box.textContent = text
    }
    fillMobileDate()
    const openMobileSettings = async () => {
      const drawer = $('#mobile-settings')
      if (!drawer) return
      drawer.hidden = false
      requestAnimationFrame(() => drawer.classList.add('open'))
      const dark = $('#ms-dark-toggle')
      if (dark) dark.checked = document.body.dataset.theme === 'dark'
      try {
        const st = await ctx.invoke('getMobileStatus')
        const lan = $('#ms-lan-status')
        if (lan && st) lan.innerHTML = st.running ? `<span class="ms-dot"></span>${t('mobileUnlock.lanRunning')}` : `<span class="ms-dot" style="background:#999"></span>${t('mobileUnlock.lanStopped')}`
      } catch { /* 手机未开服务时静默 */ }
    }
    const closeMobileSettings = () => {
      const drawer = $('#mobile-settings')
      if (!drawer) return
      drawer.classList.remove('open')
      setTimeout(() => { drawer.hidden = true }, 320)
    }
    $('#mobile-gear')?.addEventListener('click', openMobileSettings)
    $('#mobile-settings-back')?.addEventListener('click', closeMobileSettings)
    $('#ms-dark-toggle')?.addEventListener('change', (e) => {
      const theme = e.target.checked ? 'dark' : 'light'
      applyTheme(theme, document.body.dataset.accent || 'purple', true)
    })
    $('#ms-pin-save')?.addEventListener('click', async () => {
      const pin = ($('#ms-pin-input') || {}).value?.trim() || ''
      const msg = $('#ms-pin-msg')
      if (!/^[A-Za-z0-9]{4,16}$/.test(pin)) {
        if (msg) msg.textContent = t('mobile.pinInvalid')
        return
      }
      try {
        await ctx.invoke('setMobilePin', pin) // 主进程内部已熔断：旧设备全部下线
        $('#ms-pin-input').value = ''
        if (msg) msg.textContent = t('mobile.pinSaved')
      } catch (err) {
        if (msg) msg.textContent = t('common.saveFailed', { msg: err.message })
      }
    })

    // 底部 2 Tab：今日复盘（输入+记录一体流）/ 记忆复习（沉浸刷卡）
    const setMobileView = (v) => {
      if (!mqMobile.matches) return
      document.body.classList.remove('m-home', 'm-memory')
      document.body.classList.add(v === 'memory' ? 'm-memory' : 'm-home')
      mtabbar.querySelectorAll('.mtab').forEach((b) => b.classList.toggle('on', b.dataset.mview === v))
      if (v === 'home') loadDay() // 回主页拉最新（手机/电脑混用同库）
      window.scrollTo(0, 0)
      // v76.23：视图状态持久化 —— 用户在复习页下拉刷新 reload 后，必须直接恢复复习页，不得跳回主页
      try { localStorage.setItem('srt_mobile_view', v) } catch {}
    }
    window.__setMobileView = setMobileView // 供复习页「✕ 退出复习」恢复底栏（见 mm-mobile-back）

    // v76.33 移动端全局左右滑动手势：主页（今日复盘）↔ 记忆复习 切换，卡片页右滑返回。
    // 判定：水平位移 > 50px 且垂直位移 < 30px 才算滑动（避免干扰页面正常上下滚动）；
    // 防误触：textarea / 可编辑区 / 图片灯箱 / 弹层内不触发。
    let swipeStartX = null
    let swipeStartY = null
    document.addEventListener('touchstart', (e) => {
      if (!mqMobile.matches) return
      const t = e.changedTouches && e.changedTouches[0]
      if (!t) return
      const el = e.target
      // v76.35 终验加固：代码块(pre/code)、图片缩略图(.mm-thumb)内的横向滑动不触发切页
      if (el && el.closest && el.closest('textarea, input, [contenteditable], #lightbox, .modal-mask, pre, code, .mm-thumb')) return
      swipeStartX = t.clientX
      swipeStartY = t.clientY
    }, { passive: true })
    document.addEventListener('touchend', (e) => {
      if (!mqMobile.matches || swipeStartX == null) return
      const t = e.changedTouches && e.changedTouches[0]
      const ex = t ? t.clientX : swipeStartX
      const ey = t ? t.clientY : swipeStartY
      const dx = ex - swipeStartX
      const dy = ey - swipeStartY
      swipeStartX = null
      swipeStartY = null
      if (Math.abs(dx) < 50 || Math.abs(dy) > 30) return
      const inMemory = document.body.classList.contains('m-memory')
      if (dx < 0) {
        // 左滑：今日复盘 → 记忆复习
        if (!inMemory) { ctx.navMod.switchTab('memory'); window.__setMobileView('memory') }
      } else {
        // 右滑：记忆复习 → 今日复盘（含卡片页右滑返回，等同左上角返回按钮）
        if (inMemory) { ctx.navMod.switchTab('main'); window.__setMobileView('home') }
      }
    }, { passive: true })

    // v76.34 电脑端数据变更 → 手机端静默秒级同步：
    // 每 2 秒向本机服务探一次数据版本号（局域网内几字节开销），版本变了就静默重拉今日数据。
    // 复习页刻意不打断（复习队列是进入时快照，切回主页 / 重进复习页时自然重查）；
    // 电脑休眠时请求失败静默吞掉，唤醒后下一轮自动恢复 —— 免重连。
    if (isHttpMode) {
      let lastDataVersion = null
      const pollDataVersion = async () => {
        // v76.35 终验加固：锁屏/切后台时 document.hidden=true，直接返回不发请求；
        // v76.90 智能轮询门控：用户正在划选文本时不打断（防重绘冲掉选区），visibilitychange 回前台立即补探一次。
        if (document.hidden) return
        if (window.getSelection && window.getSelection().toString().length > 0) return
        try {
          const r = await ctx.invoke('getDataVersion')
          const v = Number(r && typeof r === 'object' ? r.version : r) || 0
          if (lastDataVersion == null) { lastDataVersion = v; return }
          if (v !== lastDataVersion) {
            lastDataVersion = v
            if (!document.body.classList.contains('m-memory')) await loadDay()
          }
        } catch { /* 电脑离线 / 休眠：静默等下一轮 */ }
      }
      setInterval(pollDataVersion, 2000)
      document.addEventListener('visibilitychange', () => { if (!document.hidden) pollDataVersion() })
    }
    mtabbar.addEventListener('click', (e) => {
      const b = e.target.closest('.mtab')
      if (!b) return
      const v = b.dataset.mview
      ctx.navMod.switchTab(v === 'memory' ? 'memory' : 'main')
      setMobileView(v)
    })
    if (mqMobile.matches) {
      // v76.23：恢复上次停留的视图（review / home），而非恒回 home
      let restore = 'home'
      try { restore = localStorage.getItem('srt_mobile_view') === 'memory' ? 'memory' : 'home' } catch {}
      ctx.navMod.switchTab(restore === 'memory' ? 'memory' : 'main')
      setMobileView(restore)
    }
    mqMobile.addEventListener?.('change', (ev) => {
      document.body.classList.remove('m-home', 'm-memory')
      if (ev.matches) setMobileView('home')
    })
  }

  // ---- 个人记忆卡片（设置页第 6 个 Tab）----
  ctx.bindMemorySection()

  // ---- 删除功能（v1.0：整天批量软删改原地 3 秒两段轻确认）----
  bindTwoStepConfirm($('#btn-delete-day'), {
    timeout: 3000,
    getIdleHTML: () => icon('trash-2') + ' ' + t('today.btnDeleteDay'),
    getArmedLabel: () => (isEnglish() ? 'Confirm delete?' : '确认删除？'),
    onConfirm: () => executeDeleteDay(ctx.currentDate, ctx.dayRecords.length)
  })

  // ---- 草稿自动保存：输入即标记脏 + 实时防抖落盘（600ms），另有 10 秒定时器 + beforeunload 兜底 ----
  $('#input-text').addEventListener('input', () => {
    draftDirty = true
    $('#input-text').dataset.boundDate = ctx.currentDate // 输入内容归属当前查看的日期
    updateCharCounter()
    // v76.23：实时防抖暂存 —— 旧版只靠 10s 定时器，输入后立刻杀进程（无 beforeunload）会丢草稿；
    // 现在输入停顿 600ms 即落盘，彻底堵住「打字中途被杀/刷新丢草稿」的红线。
    clearTimeout(saveDraftNow._debounce)
    saveDraftNow._debounce = setTimeout(() => saveDraftNow(), 600)
  })

  // ---- 仅保存（要求二）：跳过 AI，直接保存原始记录 ----
  // v1.0（2A）：移除 1.6s Morph 缩圆变绿勾重排锁死动效，直连 onSaveOnly；
  //   保留原 ID / 静态文案配色与 isSavingRecord + disabled 防重入锁，完成即刻恢复可点。
  runSaveMorph = null
  const saveOnlyBtnEl = $('#btn-save-only')
  if (saveOnlyBtnEl) {
    saveOnlyBtnEl.addEventListener('click', () => {
      void onSaveOnly()
    })
  }
  // ---- 仅保存分类行：分步选择（第 1 步分类 → 该分类有历史标签才进第 2 步标签）----
  const toggleSaveMetaBtn = $('#btn-toggle-save-meta')
  toggleSaveMetaBtn.addEventListener('mousedown', (e) => {
    if (e.target && e.target.closest && e.target.closest('.cat-btn-clear')) return
    e.preventDefault()
  })
  toggleSaveMetaBtn.addEventListener('click', ctx.onToggleSaveMeta)

  // v76.95.7 随身离线复习包：导出 / 导入只保留「设置 → 手机端连接」一个入口
  // （记忆复习顶部那两个按钮已下线 —— 它们把统计条挤窄，功能并未消失）
  $('#settings-export-pack').addEventListener('click', ctx.memoryMod.onExportOfflinePack)
  $('#settings-import-pack').addEventListener('click', ctx.memoryMod.openOfflineImport)
  $('#offline-import-cancel').addEventListener('click', () => hide('#offline-import-modal'))
  $('#offline-import-ok').addEventListener('click', ctx.memoryMod.onConfirmOfflineImport)
  $('#offline-import-file').addEventListener('click', () => $('#offline-import-fileinput').click())
  $('#offline-import-fileinput').addEventListener('change', ctx.memoryMod.onPickOfflineJson)
  $('#offline-import-text').addEventListener('input', () => {
    ctx.memoryMod.offlineImportPayload = ''
  })
  ctx.memoryMod.bindOfflineDrop()
  $('#save-category').addEventListener('change', ctx.onSaveCategoryPicked)
  ctx.bindNewInput('#save-category-new', ctx.onCreateCategoryDone)
  $('#save-tag').addEventListener('change', ctx.onSaveTagPicked)
  ctx.bindNewInput('#save-tag-new', ctx.onCreateTagDone)
  // ✖ 一键双清：同时清空「分类」和「标签」
  $('#btn-clear-category').addEventListener('click', ctx.clearCategoryFromInput)

  // ---- 日历跳转（要求七）：v39 起用自研圆角日历面板，原生尖角日历彻底退役 ----
  // 先绑定值同步（注册顺序在前，先于 ui.js 里注册的「打开面板」监听执行），
  // 这样面板渲染时高亮的就是当前查看日期，而不是上次日历选过的旧日期
  $('#btn-pick-date').addEventListener('click', () => {
    $('#date-picker').value = ctx.currentDate
  })
  attachDatePicker($('#date-picker'), {
    mode: 'day',
    trigger: $('#btn-pick-date'),
    markedDates: ctx.dashboardMod.loadRecordDatesForYear
  })
  $('#date-picker').addEventListener('change', () => {
    const next = $('#date-picker').value
    if (!next) return
    if (next !== ctx.currentDate) stashAndClearDraftFor(ctx.currentDate)
    ctx.currentDate = next
    loadDay()
  })

  // ---- v76.43/v76.45 日期跨天迁移入口：**静态容器上的事件委托** ----
  // 大标题的日期 = 整天批量迁移（选中后自动切到目标日期）；单条走卡片上的时间胶囊。
  //
  // ⛔ 为什么必须用委托、且必须绑在 #records-card 上：
  //   ① #records-list 每次 loadDay/筛选都会 innerHTML='' 重建，绑在内部元素上的监听器
  //      有失联风险；#records-card 是 index.html 里的静态节点，整个页面生命周期不销毁。
  //   ② stopPropagation 是**必需**的，不是保险：ui.js 挂了一个 document 级
  //      "点外部收起浮层"监听（!target.closest('.cal-panel') && !.cal-input → closeDatePicker），
  //      我们是在自己的 click 回调里**主动** cal.open()，事件继续冒泡到 document 就会
  //      把刚弹出的面板顺手关掉。既有日期选择器没事，是 ui.js 自己 stop 了。
  const migrateCard = document.getElementById('records-card')
  if (migrateCard) {
    const triggerRecordMoveFromEl = (moveEl) => {
      const item = moveEl && moveEl.closest ? moveEl.closest('.record-item') : null
      const id = item ? Number(item.dataset.recordId) : NaN
      const rec = (ctx.dayRecords || []).find((r) => Number(r.id) === id)
      if (rec) moveSingleRecordToDate(rec, moveEl)
    }
    migrateCard.addEventListener('click', (e) => {
      const t = e.target
      if (!t || !t.closest) return
      if (t.closest('#records-title')) {
        e.stopPropagation()
        moveDayRecordsToDate()
        return
      }
      const moveTrigger = t.closest('.record-title-move, .record-time-move')
      if (moveTrigger) {
        e.stopPropagation()
        triggerRecordMoveFromEl(moveTrigger)
      }
    })
    migrateCard.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key !== 'Enter' && e.key !== ' ') return
      const t = e.target
      const moveTrigger = t && t.closest ? t.closest('.record-title-move') : null
      if (!moveTrigger) return
      e.preventDefault()
      e.stopPropagation()
      triggerRecordMoveFromEl(moveTrigger)
    })
  } else {
    reportRuntimeError(t('today.errorCardMissing'))
  }
  // 导图承托线的定位：v1.0 永久屏蔽单条记录左键 locate 定位，仅保留右键 edit 编辑跳转
  ctx.setMindmapJumpHandler((recordId, mode) => {
    if (mode === 'locate') return
    return jumpToRecordFromMindmap(recordId, mode)
  })
  ctx.ensureMindmapUnderlineJumpCapture()
  ctx.ensureHistoryAllModeOption()

  // ---- 分栏拖拽（要求一1）：拖动调整左列宽度与上下高度，右列自动扩展 ----
  initDividerDrag()
  initRowDividerDrag()
  initScrollLatestPills()

  // ---- 思维导图全屏（要求一2）----
  // 注意：不能把 toggleMindmapFullscreen 直接作为监听器，否则事件对象会被当成 force 参数，
  // 导致 force 恒为真值、永远无法从全屏切回（ESC 不受影响）。用箭头函数显式不传参。
  ctx.ensureMindmapLayoutPickers()
  ensurePastSidebarToggle()
  $('#btn-mindmap-fullscreen').addEventListener('click', () => ctx.toggleMindmapFullscreen())

  // ---- 思维导图导出为 PNG（高清 2x、白色纯净背景）——今日复盘与历史回顾共用同一实现 ----
  $('#btn-export-mindmap').addEventListener('click', () => ctx.exportMindmapPng($('#mindmap-container'), t('history.exportFilenameDay')))
  $('#btn-history-export-mindmap').addEventListener('click', () => ctx.exportMindmapPng($('#history-mindmap-container'), t('history.exportFilenameHistory')))
  $('#btn-history-mindmap-fullscreen').addEventListener('click', () => ctx.toggleHistoryMindmapFullscreen())

  // ---- v54 知识树层级折叠控制（胶囊按钮组：全部展开/折叠 + 逐级步进）----
  // v76.7：三个按钮都是「先 setMindmapLevel（不 await 就返回 promise）→ 立刻刷按钮状态 → 再 await」。
  // 层级记忆（foldLevels）在 setMindmapLevel 里是**同步**写入的，所以按钮文案/禁用态能立刻跟上；
  // 而全量转场动画要跑几百毫秒（setMindmapLevel 内部把 fit 推到了转场之后）。
  // 若先 await 再刷 UI，用户会看到"点了按钮没反应" —— 现在按压反馈是即时的。
  $('#btn-mm-expand-all').addEventListener('click', async () => {
    const st = ctx.getMindmapLevelState($('#history-mindmap-container'))
    if (!st) return
    // 状态感知：已全部展开 → 收拢到主干（只到分类）；否则一键全开
    const op = ctx.setMindmapLevel($('#history-mindmap-container'), st.level >= st.maxDepth ? 1 : Infinity)
    ctx.updateMindmapLevelUI()
    await op
  })
  // v76.65 靶点3：＋/－ 从「全树层级步进器」改为**分支专属展开器** ——
  //   只作用于当前活跃分支（最近点过折叠圆圈的节点），其余分支纹丝不动。
  //   根除"深入某个分支时点一下 ＋，整棵树被重新分层、当前分支反被收掉"的老毛病。
  const runBranchStep = (dir) => {
    const res = ctx.expandActiveBranch($('#history-mindmap-container'), dir)
    ctx.updateMindmapLevelUI()
    if (res && res.ok) {
      if (res.op) res.op.then(() => ctx.updateMindmapLevelUI())
      return
    }
    if (!res) return
    if (res.reason === 'no-active') setStatus(t('history.branchNeedClick'), 'warn')
    else if (res.reason === 'max') setStatus(t('history.branchMax', { label: res.label }), 'warn')
    else if (res.reason === 'min') setStatus(t('history.branchMin', { label: res.label }), 'warn')
  }
  $('#btn-mm-level-plus').addEventListener('click', () => runBranchStep(1))
  $('#btn-mm-level-minus').addEventListener('click', () => runBranchStep(-1))

  // ---- 全局搜索（含窄窗 🔍 渐进折叠切换 + v1.0/87 极简无残留自动清空）----
  const searchBox = $('#search-box') || document.querySelector('.search-box')
  const searchToggleBtn = $('#btn-search-toggle')
  const searchInput = $('#global-search')
  if (searchToggleBtn && searchBox) {
    searchToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const open = searchBox.classList.toggle('is-expanded')
      searchToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
      if (open) {
        searchInput.focus()
        if (searchInput.value.trim()) ctx.navMod.runSearch()
      } else {
        ctx.navMod.resetGlobalSearch({ keepFocus: false })
      }
    })
  }
  searchInput.addEventListener('input', () => {
    clearTimeout(ctx.navMod.globalSearchTimer)
    ctx.navMod.globalSearchTimer = setTimeout(ctx.navMod.runSearch, 250) // 输入防抖
  })
  searchInput.addEventListener('focus', () => {
    if (searchInput.value.trim()) ctx.navMod.runSearch()
  })
  // v1.0 (U2) + v1.0：↑/↓ 高亮切换、Enter 直达跳转、Esc 彻底清空重置并失焦
  searchInput.addEventListener('keydown', (e) => {
    if (isImeCooling(e)) return
    const box = $('#search-results')
    const open = Boolean(box && !box.classList.contains('hidden'))
    if (e.key === 'Escape') {
      if (open || searchInput.value || (searchBox && searchBox.classList.contains('is-expanded'))) {
        e.preventDefault()
        e.stopPropagation()
      }
      ctx.navMod.resetGlobalSearch({ keepFocus: false })
      return
    }
    if (!open) return
    const items = [...box.querySelectorAll('.search-item.search-result-item')]
    if (!items.length) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      const delta = e.key === 'ArrowDown' ? 1 : -1
      const next = ctx.navMod.searchActiveIndex < 0
        ? (delta > 0 ? 0 : items.length - 1)
        : (ctx.navMod.searchActiveIndex + delta + items.length) % items.length
      ctx.navMod.setSearchActiveIndex(next)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      const target = items[ctx.navMod.searchActiveIndex >= 0 && ctx.navMod.searchActiveIndex < items.length ? ctx.navMod.searchActiveIndex : 0]
      if (target) target.click()
    }
  })
  document.addEventListener('click', (e) => {
    // 点击搜索框以外的区域：彻底清空搜索词、收起结果并折叠窄窗 🔍 浮层
    if (!e.target.closest('.search-box')) {
      const box = $('#search-results')
      const hasSearchState = Boolean(
        (searchInput && searchInput.value) ||
        (box && !box.classList.contains('hidden')) ||
        (searchBox && searchBox.classList.contains('is-expanded')) ||
        ctx.navMod.globalSearchTimer
      )
      if (hasSearchState) ctx.navMod.resetGlobalSearch({ keepFocus: false })
    }

    // v76.90 / v76.92.3 / v1.0 (B7) / v1.0：左键单击行内代码 <code> 与导图多行代码块 pre.mm-codeblock 整块区域一键复制
    const rawCodeTarget =
      e.target.closest('.record-content code, .record-summary code, .point-tree code, .tl-record code, .mm-card-body code') ||
      e.target.closest(
        'svg.markmap .markmap-foreign code, svg.markmap .markmap-foreign pre.mm-codeblock, #mindmap-container code, #mindmap-container pre.mm-codeblock, #history-mindmap-container code, #history-mindmap-container pre.mm-codeblock'
      )
    const codeEl = rawCodeTarget && rawCodeTarget.tagName === 'PRE' ? rawCodeTarget.querySelector('code') || rawCodeTarget : rawCodeTarget
    if (codeEl && (e.button === 0 || e.button === undefined)) {
      const sel = window.getSelection ? window.getSelection().toString() : ''
      if (!sel) {
        e.stopPropagation()
        const rawCode = String(codeEl.textContent || '').trim()
        if (rawCode) {
          void ctx.writeClipboardText(rawCode)
            .then(() => {
              showHud(isEnglish() ? 'Copied code' : '已复制代码', { type: 'success', duration: 1100 })
            })
            .catch((err) => {
              setStatus(isEnglish() ? `Copy failed: ${err && err.message ? err.message : ''}` : `复制失败：${err && err.message ? err.message : ''}`, 'error')
            })
        }
      }
    }
  })
  // ---- 设置：关闭行为 / 快捷键 / 周期提醒 / 标签合并 / 备份 / 主题 ----
  // v76.97：原生 <select id="theme-select"> 已下线 → 横向分段胶囊，点击即生效即落盘。
  const themeSeg = $('#theme-seg')
  if (themeSeg) {
    themeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn')
      if (!btn) return
      const pref = btn.dataset.themePref
      if (!pref) return
      renderThemeSeg(pref) // 先回显，再应用（避免慢一帧）
      applyTheme(pref, document.body.dataset.accent || 'purple', true)
      hide('#settings-modal')
    })
  }
  // 系统主题变化：仅当用户选的是「跟随系统」才跟随切换
  themeMQ.addEventListener('change', () => {
    if ((document.body.dataset.themePref || 'light') === 'system') {
      applyTheme('system', document.body.dataset.accent || 'purple', false)
    }
  })
  // 主题色 swatch：点击即刻生效 + 持久化 + 自动关闭设置弹窗（v1.0）
  $('#accent-row').addEventListener('click', (e) => {
    const sw = e.target.closest('.accent-swatch')
    if (!sw) return
    updateAccentSwatches(sw.dataset.accent)
    applyTheme(document.body.dataset.themePref || 'light', sw.dataset.accent, true)
    hide('#settings-modal')
  })
  $('#shortcut-input').addEventListener('click', ctx.startShortcutRecord)
  // v58：快捷打卡呼出键录入 + 立即体验
  $('#quick-shortcut-input').addEventListener('click', ctx.startQuickShortcutRecord)
  $('#quick-shortcut-test').addEventListener('click', async () => {
    try {
      await ctx.invoke('openQuickRecord')
    } catch (err) {
      setStatus(t('today.btnQuickFailed', { msg: err.message }), 'error')
    }
  })
  document.querySelectorAll('input[name="close-behavior"]').forEach((radio) => {
    radio.addEventListener('change', ctx.updateShortcutWarning)
  })
  // ---- 开机自启动：切换开关即时通知主进程更新系统自启（不走「保存」按钮）----
  $('#auto-launch').addEventListener('change', async (e) => {
    const wanted = e.target.checked
    try {
      const applied = await ctx.invoke('setAutoLaunch', wanted)
      e.target.checked = applied
      setStatus(applied ? t('settings.autoLaunchOnStatus') : t('settings.autoLaunchOffStatus'), applied ? 'ok' : '')
    } catch (err) {
      e.target.checked = !wanted
      setStatus(t('settings.autoLaunchFailed', { msg: err.message }), 'error')
    }
  })
  // v76.72：旧「合并面板 / 新增自定义标签面板」已物理移除 -> 双栏原位交互
  $('#dict-add-cat').addEventListener('click', () => ctx.dictBeginAdd('cat'))
  $('#dict-add-tag').addEventListener('click', () => ctx.dictBeginAdd('tag'))
  // v1.0：「导出全部数据」移除缩圆球重动效，改走零形变稳宽轻反馈
  $('#backup-export')?.addEventListener('click', (e) => {
    if (e.detail > 0) e.currentTarget.blur()
    ctx.onBackupExport()
  })
  $('#backup-import').addEventListener('click', ctx.onBackupImport)

  // ---- 主进程通知：周期总结提醒点击后跳转（要求十一3）----
  window.api.onGotoPeriodSummary((type) => ctx.navMod.gotoPeriodSummary(type))
  // v76.29：图标切换双端联动（主进程 setIcon 后广播，前端节点就地热替换，无需重启）
  window.api.onAppIconChanged((info) => applyAppIconToDom(info))
  // v76.29：速查小抄结果项右键 → 跳到主窗口「今日复盘」并定位到该记录所属日期
  window.api.onQuickGotoDate((date, id) => gotoDayFromQuick(date, id))

  // ---- v58：悬浮窗秒存成功 → 无论停留在哪个页面都静默同步字典/缓存/可见视图 ----
  window.api.onQuickRecordSaved(async (info) => {
    if (!info || !info.date) return
    try { await ctx.refreshDictState() } catch { /* 刷新顶部分类筛选失败不阻断 */ }
    invalidateRecordCaches()
    notifyHistoryIfVisible()
    const dashView = $('#view-dashboard')
    if (dashView && !dashView.classList.contains('hidden')) ctx.dashboardMod.loadDashboard().catch(() => {})
    const memView = $('#view-memory')
    if (memView && !memView.classList.contains('hidden')) ctx.memoryMod.mmRefresh().catch(() => {})
    if (ctx.currentDate === info.date) {
      await refreshDayViewsAfterExternalWrite()
      const cat = String(info.manualCategory || '').trim()
      const tag = String(info.manualTag || '').trim()
      const clsLabel = cat ? formatCatTag(cat, tag) : ''
      setStatus(t('today.quickSavedStatus', { date: info.date, cls: clsLabel ? t('today.quickSavedCls', { cls: clsLabel }) : '' }), 'ok')
    }
  })
  // ---- 主进程通知：过往今日回顾（点击通知 → 弹回顾弹窗）----
  window.api.onOnThisDay((records) => renderOnThisDayModal(records))
  // ---- v76.21：手机端保存 → 电脑端静默刷新（只看「今天」时生效，不打断正在打字的内容）----
  window.api.onRecordsChanged((info) => scheduleMobileSyncRefresh(info))
  // ---- v76.95.4：iPad 随身包在同 Wi-Fi 静默回传后，主进程广播「已合流」----
  window.api.onOfflineLogsMerged?.((info) => ctx.memoryMod.onOfflineLogsMerged(info))
  // ---- v76.95.7：从托盘/后台唤回 → 关掉残留弹窗、切回「今日复盘」、日期回到今天 ----
  window.api.onResetToTodayReview?.((info) => ctx.memoryMod.onResetToTodayReview(info))
  $('#onthisday-close').addEventListener('click', () => hide('#onthisday-modal'))

  // ---- 弹窗通用关闭：Esc 键 = 取消/关闭；点击遮罩空白处 = 取消/关闭 ----
  // 确认弹窗的两种关闭方式都走"取消"分支，避免误触确认
  window.addEventListener('keydown', (e) => {
    // 快捷键：Ctrl+Enter 仅保存；Ctrl+S 仅保存（仅「今日复盘」主视图、无锁屏、无弹窗时生效）
    const lockVisible = $('#lock-screen') && !$('#lock-screen').classList.contains('hidden')
    const hasBlockingOverlay = () => {
      const lbVisible = Boolean($('#lightbox') && !$('#lightbox').classList.contains('hidden'))
      return Boolean(
        lockVisible ||
          lbVisible ||
          ctx.mindmapFullscreen ||
          ctx.historyMindmapFullscreen ||
          document.querySelector('.modal-mask:not(.hidden), .update-release-mask:not(.hidden), .day-drill-mask, .ac-mask, .ai-menu-panel.is-open')
      )
    }
    const mainActive = !$('#view-main').classList.contains('hidden')
    const hasInputPayload = () =>
      Boolean($('#input-text').value.trim() || pendingFiles.length > 0 || pendingImages.length > 0)
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      if (e.defaultPrevented) return
      if (isImeCooling(e)) return
      if (!hasBlockingOverlay() && mainActive && hasInputPayload()) {
        e.preventDefault()
        void onSaveOnly({ refocus: true })
        return
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (isImeCooling(e)) return
      if (!hasBlockingOverlay() && mainActive && hasInputPayload()) {
        e.preventDefault()
        void onSaveOnly({ refocus: true })
        return
      }
    }
    // v76.90 极客键盘流：非输入态、非全屏导图且无打开弹窗时，按 j / k 在左侧记录卡片间上下游走
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && (e.key === 'j' || e.key === 'k')) {
      const active = document.activeElement
      const tag = active && active.tagName ? active.tagName.toUpperCase() : ''
      const inEditable =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(active && active.isContentEditable)
      const hasOpenModal =
        !!document.querySelector('.modal-mask:not(.hidden), #lock-screen:not(.hidden), #lightbox:not(.hidden)') ||
        !!document.querySelector('.update-release-mask:not(.hidden), .day-drill-mask:not(.hidden), .ac-mask:not(.hidden), #cat-popover:not(.hidden), .ai-menu-panel.is-open, .cal-panel:not(.hidden), .dd-menu:not(.hidden), #search-results:not(.hidden)')
      if (!inEditable && !hasOpenModal && mainActive && !ctx.mindmapFullscreen) {
        const items = [...document.querySelectorAll('#records-list .record-item')]
        if (items.length > 0) {
          e.preventDefault()
          const curIdx = items.indexOf(active)
          const nextIdx =
            e.key === 'j'
              ? curIdx < 0
                ? 0
                : Math.min(items.length - 1, curIdx + 1)
              : curIdx <= 0
                ? 0
                : curIdx - 1
          const targetItem = items[nextIdx]
          if (targetItem) {
            targetItem.focus()
            targetItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
          }
          return
        }
      }
    }
    // v1.0 SET-01：Ctrl+, / Cmd+, 桌面标准快捷键开关设置弹窗
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === ',') {
      if (lockVisible || ctx.recordingShortcut || ctx.recordingQuickShortcut) return
      const sm = $('#settings-modal')
      if (!sm) return
      if (sm.classList.contains('hidden')) {
        e.preventDefault()
        ctx.openSettingsModal()
      } else if (ctx.canQuickCloseSettingsModal(false)) {
        e.preventDefault()
        hide('#settings-modal')
      }
      return
    }
    // v1.0：无浮条 Ctrl+Z / Cmd+Z 静默撤回（仅输入框外、无弹窗/录键/拖拽态生效）
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'z') {
      const act = document.activeElement
      const tag = act && act.tagName ? act.tagName.toUpperCase() : ''
      const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(act && act.isContentEditable)
      const hasOverlay = Boolean(
        lockVisible ||
        ctx.recordingShortcut ||
        ctx.recordingQuickShortcut ||
        isDraggingDivider ||
        document.querySelector('.modal-mask:not(.hidden), .update-release-mask:not(.hidden), .day-drill-mask, .ac-mask, #lightbox:not(.hidden), .ai-menu-panel.is-open')
      )
      if (!inEditable && !hasOverlay && undoStack.length > 0 && !isUndoingAction) {
        e.preventDefault()
        void performSilentUndo()
      }
      return
    }
    if (e.key !== 'Escape') return
    if (lockVisible) return
    if (ctx.isCatPopoverOpen()) {
      e.preventDefault()
      e.stopPropagation()
      ctx.closeCatPopover()
      return
    }
    if (typeof ctx.memoryMod.isMmTagDropdownOpen === 'function' && ctx.memoryMod.isMmTagDropdownOpen()) {
      e.preventDefault()
      e.stopPropagation()
      ctx.memoryMod.closeMmTagDropdown()
      return
    }
    // v76.91 模块 5：若正在拖拽分栏分割条，Esc 优先取消当前拖拽并回弹初始宽度/折叠态
    if (isDraggingDivider && typeof cancelActiveDividerDrag === 'function') {
      cancelActiveDividerDrag(e)
      return
    }
    // 全屏导图优先：Esc 先退出导图全屏（今日复盘 / 历史回顾两处）
    if (ctx.mindmapFullscreen) {
      ctx.toggleMindmapFullscreen(false)
      return
    }
    if (ctx.historyMindmapFullscreen) {
      ctx.toggleHistoryMindmapFullscreen(false)
      return
    }
    // v1.0：灯箱（z-index: 9999）层级高于所有 .modal-mask，Esc 必须优先关闭灯箱，
    //   避免在设置弹窗（如回收站看图）打开灯箱后按 Esc 误关背后的设置弹窗。
    const lbEl = $('#lightbox')
    if (lbEl && !lbEl.classList.contains('hidden')) {
      e.preventDefault()
      e.stopImmediatePropagation()
      window.__lbViewer.close()
      return
    }
    // 其次是最上层遮罩式弹窗（优先关闭最后弹出的高层级弹窗，如「过往今日」）
    const openMasks = [...document.querySelectorAll('.modal-mask:not(.hidden)')]
    const openMask = openMasks.length ? openMasks[openMasks.length - 1] : null
    if (openMask) {
      // v1.0 CAT-UX-01：单条分类弹窗去掉了「保存」按钮，只剩「取消」一个出口太窄。
      //   它含 <select> → 会被 isStaticMask 拦下，故在此单独放行（仅当没在行内新建输入时）。
      if (openMask.id === 'edit-category-modal' && !ctx.isEditCatInlineEditing()) {
        closeCategoryModal()
        return
      }
      if (openMask.id === 'batch-cat-modal' && !isBatchCatInlineEditing()) {
        closeBatchCategoryModal()
        return
      }
      if (openMask.id === 'offline-import-modal' && isOfflineImportClean()) {
        hide('#offline-import-modal')
        return
      }
      // v1.0 UI-02：空内容 Claude 弹窗放行 Esc 关窗，有内容时继续防误关
      if (openMask.id === 'claude-modal' && isClaudeModalClean()) {
        hide('#claude-modal')
        return
      }
      // v1.0：编辑弹窗无文本时放行 Esc 走 onCancelRecordEdit 清理本次新上传临时图；有文本时保留防丢稿保护（v1.0 BUG-27-07）
      if (openMask.id === 'edit-record-modal' && !String($('#edit-record-content').value || '').trim()) {
        onCancelRecordEdit()
        return
      }
      // v1.0 SET-06：自存面板（外观/回收站）放行 Esc 关窗，表单页继续防误关
      if (openMask.id === 'settings-modal') {
        resetAllTwoStepConfirms()
        if (ctx.canQuickCloseSettingsModal(true)) hide('#settings-modal')
        return
      }
      // v76.75：含输入控件的弹窗**不响应 Esc**（只能点「取消 / 关闭」）。
      //   ⛔ 这里必须 return：静默吞掉本次 Esc，否则会继续往下走把灯箱/搜索浮层关掉。
      if (!ctx.isStaticMask(openMask)) ctx.closeOpenMask(openMask)
      return
    }
    // v76.5：锚定式浮层也要能 Esc 收掉。此前只有自定义下拉(.dd-menu)与日历面板
    // (.cal-panel) 有 Esc（在 ui.js 里），搜索结果浮层与图片灯箱没有 ——
    // 于是"按 Esc 有的关、有的不关"，恰好是最容易被用户记住的那种不一致。
    const expSearchBox = document.querySelector('.search-box.is-expanded')
    const gsEl = $('#global-search')
    if (!$('#search-results').classList.contains('hidden') || expSearchBox || (gsEl && gsEl.value)) {
      ctx.navMod.resetGlobalSearch({ keepFocus: false })
      return
    }
  })
  // v76.5：遮罩点击关闭从「初始化时逐个 addEventListener」改成 document 委托。
  // 原写法只覆盖 bindEvents() 那一刻已存在的 .modal-mask；之后动态创建的遮罩、
  // 或将来新加的弹窗，都得自己再补一遍"点空白关闭"，漏一个就是一个关不掉的幽灵浮层。
  // 委托后新增弹窗自动获得该行为（点弹窗内容仍不关，判据 e.target === mask 不变）。
  document.addEventListener('mousedown', (e) => {
    const mask = e.target.closest('.modal-mask')
    if (!mask || e.target !== mask) return // 只响应点击遮罩本身（点弹窗内容不关）
    if (mask.classList.contains('hidden')) return
    // v1.0 CAT-UX-01：单条分类弹窗允许点遮罩退出（等同「取消」，绝不触发保存）
    if (mask.id === 'edit-category-modal' && !ctx.isEditCatInlineEditing()) {
      closeCategoryModal()
      return
    }
    if (mask.id === 'batch-cat-modal' && !isBatchCatInlineEditing()) {
      closeBatchCategoryModal()
      return
    }
    if (mask.id === 'offline-import-modal' && isOfflineImportClean()) {
      hide('#offline-import-modal')
      return
    }
    // v1.0 T2-1：编辑记录大窗未做任何修改（clean）时，允许点击遮罩瞬关；
    // 有修改则继续拦截防丢稿（Esc 键仍严格保留 v769727 BUG-27-07 防丢稿契约）
    if (mask.id === 'edit-record-modal' && isEditRecordClean()) {
      onCancelRecordEdit()
      return
    }
    // v1.0 SET-06：自存面板（外观/回收站）放行蒙层点击关窗，表单页继续防误关
    if (mask.id === 'settings-modal') {
      resetAllTwoStepConfirms()
      if (ctx.canQuickCloseSettingsModal(false)) hide('#settings-modal')
      return
    }
    // v76.75：含输入的弹窗点蒙层不关 —— 防止"打了一半字手滑点到外面就全丢"
    if (ctx.isStaticMask(mask)) return
    ctx.closeOpenMask(mask)
  })

  // v1.0 T1-5：全局搜索展开或显示结果时，点击搜索框与结果浮层外部空白自动收起
  document.addEventListener('mousedown', (e) => {
    const searchBox = $('#search-box') || document.querySelector('.search-box')
    const resultsBox = $('#search-results')
    const isExpanded = Boolean(searchBox && searchBox.classList.contains('is-expanded'))
    const isResultsOpen = Boolean(resultsBox && !resultsBox.classList.contains('hidden'))
    if (!isExpanded && !isResultsOpen) return
    const target = e.target
    if (searchBox && target && searchBox.contains(target)) return
    if (resultsBox && target && resultsBox.contains(target)) return
    ctx.navMod.resetGlobalSearch({ keepFocus: false })
  }, true)

  // v1.0：左右双区鼠标悬停路由 ArrowUp / ArrowDown 折叠与展开（输入/弹窗严格隔离）
  {
    const lastPointer = { x: 0, y: 0, has: false }
    const updateLastPointer = (ev) => {
      if (!ev || typeof ev.clientX !== 'number' || typeof ev.clientY !== 'number') return
      if (ev.pointerType === 'touch') return
      lastPointer.x = ev.clientX
      lastPointer.y = ev.clientY
      lastPointer.has = true
    }
    document.addEventListener('pointermove', updateLastPointer, { passive: true, capture: true })
    document.addEventListener('mousemove', updateLastPointer, { passive: true, capture: true })
    document.addEventListener('pointerdown', updateLastPointer, { passive: true, capture: true })
    document.addEventListener('wheel', updateLastPointer, { passive: true, capture: true })

    const isEditableTarget = (node) => {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement
      if (!el || !el.closest) return false
      return !!el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
    }

    const runGlobalMindmapArrowToggle = (container, expand, isHistory) => {
      if (!container || !container.querySelector('svg')) return false
      const clickFoldBtns = (sel) => {
        let count = 0
        const seen = new Set()
        while (count < 200) {
          const btns = container.querySelectorAll(sel)
          let nextBtn = null
          for (const b of btns) {
            const w = b.closest('.mm-fold-wrap')
            const k = (w && w.getAttribute('data-fold-key')) || ''
            if (k && seen.has(k)) continue
            if (k) seen.add(k)
            nextBtn = b
            break
          }
          if (!nextBtn) break
          nextBtn.click()
          count++
        }
        return count
      }
      if (expand) {
        const op = ctx.setMindmapLevel(container, Infinity)
        if (isHistory) ctx.updateMindmapLevelUI()
        const expandTexts = () => {
          clickFoldBtns('.mm-fold-wrap.is-collapsed .mm-fold-btn')
          setTimeout(() => ctx.refitMindmap(container), 120)
        }
        if (op && typeof op.then === 'function') op.then(expandTexts).catch(expandTexts)
        else expandTexts()
        return true
      }
      const collapsedTexts = clickFoldBtns('.mm-fold-wrap:not(.is-collapsed) .mm-fold-btn')
      if (isHistory) {
        const st = ctx.getMindmapLevelState(container)
        const nextLv = st && st.level <= DEFAULT_FOLD_LEVEL ? 1 : DEFAULT_FOLD_LEVEL
        const op = ctx.setMindmapLevel(container, nextLv)
        ctx.updateMindmapLevelUI()
        if (op && typeof op.then === 'function') op.then(() => setTimeout(() => ctx.refitMindmap(container), 120)).catch(() => {})
        else setTimeout(() => ctx.refitMindmap(container), 120)
        return true
      }
      if (collapsedTexts > 0) {
        setTimeout(() => ctx.refitMindmap(container), 120)
        return true
      }
      const op = ctx.setMindmapLevel(container, 1)
      if (op && typeof op.then === 'function') op.then(() => setTimeout(() => ctx.refitMindmap(container), 120)).catch(() => {})
      else setTimeout(() => ctx.refitMindmap(container), 120)
      return true
    }

    const handleTimelineArrowFold = (paneEl, hit, wantExpand) => {
      if (!paneEl) return false
      const toggleCard = (card) => {
        if (!card) return false
        let changed = false
        card.querySelectorAll('.record-fold-wrap').forEach((wrap) => {
          const btn = wrap.querySelector('.record-fold-btn')
          if (!btn) return
          const collapsed = wrap.classList.contains('is-collapsed')
          if ((wantExpand && collapsed) || (!wantExpand && !collapsed)) {
            btn.click()
            changed = true
          }
        })
        card.querySelectorAll('details.raw-record-entry').forEach((det) => {
          if (Boolean(det.open) !== wantExpand) {
            det.open = wantExpand
            changed = true
          }
        })
        return changed
      }
      const hoveredCard = hit && hit.closest ? hit.closest('#history-timeline .tl-record') : null
      if (hoveredCard && hoveredCard.querySelector('.record-fold-wrap, details.raw-record-entry')) {
        const acted = toggleCard(hoveredCard)
        if (acted && !wantExpand) {
          const cardRect = hoveredCard.getBoundingClientRect()
          const paneRect = paneEl.getBoundingClientRect()
          if (cardRect.top < paneRect.top + 8) {
            paneEl.scrollTo({
              top: Math.max(0, paneEl.scrollTop + cardRect.top - paneRect.top - 12),
              behavior: 'smooth'
            })
          }
        }
        return acted
      }
      let anyChanged = false
      paneEl.querySelectorAll('.tl-record').forEach((card) => {
        if (toggleCard(card)) anyChanged = true
      })
      return anyChanged
    }

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return
      if (
        document.querySelector(
          '#lightbox:not(.hidden), .modal-mask:not(.hidden), .update-release-mask:not(.hidden), .day-drill-mask, .ac-mask, #lock-screen:not(.hidden), #search-results:not(.hidden), .cal-panel:not(.hidden), .dd-menu:not(.hidden), #cat-popover:not(.hidden), .ai-menu-panel.is-open'
        )
      ) {
        return
      }
      const viewMain = $('#view-main')
      const mainActive = Boolean(viewMain && !viewMain.classList.contains('hidden'))
      if (!mainActive) return
      const delta = e.key === 'ArrowRight' ? 1 : -1
      e.preventDefault()
      if (ctx.mindmapFullscreen) {
        ctx.shiftMindmapFullscreenDay(delta)
      } else {
        shiftDay(delta)
      }
    })

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return
      if (
        document.querySelector(
          '.modal-mask:not(.hidden), .update-release-mask:not(.hidden), .day-drill-mask, .ac-mask, #cat-popover:not(.hidden), #lock-screen:not(.hidden), #lightbox:not(.hidden), #search-results:not(.hidden), .cal-panel:not(.hidden), .dd-menu:not(.hidden), .ai-menu-panel.is-open'
        )
      ) {
        return
      }
      const dir = e.key === 'ArrowDown' ? 1 : -1
      const viewMain = $('#view-main')
      const mainActive = Boolean(viewMain && !viewMain.classList.contains('hidden'))
      const viewHist = $('#view-history')
      const histPane = $('#history-mindmap-pane')
      const histMmActive = Boolean(
        viewHist && !viewHist.classList.contains('hidden') && histPane && !histPane.classList.contains('hidden')
      )
      const histTlPane = $('#history-timeline')
      const histTlActive = Boolean(
        viewHist && !viewHist.classList.contains('hidden') && histTlPane && !histTlPane.classList.contains('hidden')
      )

      const hit = lastPointer.has ? document.elementFromPoint(lastPointer.x, lastPointer.y) : null

      // v1.0：历史回顾「时间线」方向键分层展开/收起（悬停单卡优先 + 收起回顶 / 空白处全局一键）
      if (histTlActive) {
        if (handleTimelineArrowFold(histTlPane, hit, dir > 0)) {
          e.preventDefault()
        }
        return
      }

      // 第一优先：沿用 v1.0 左右悬停精准路由（保障单卡片/单节点折叠全兼容）
      if (mainActive && !ctx.mindmapFullscreen && hit && hit.closest && hit.closest('#records-card')) {
        const toggleRecordWrap = (wrap, wantExpand) => {
          if (!wrap) return false
          const btn = wrap.querySelector('.record-fold-btn')
          if (!btn) return false
          const collapsed = wrap.classList.contains('is-collapsed')
          if ((wantExpand && collapsed) || (!wantExpand && !collapsed)) {
            btn.click()
            return true
          }
          return false
        }
        const hoveredItem = hit.closest('.record-item')
        const hoveredWrap = hoveredItem ? hoveredItem.querySelector('.record-fold-wrap') : null
        let acted = false
        if (hoveredWrap) {
          acted = toggleRecordWrap(hoveredWrap, dir > 0)
        } else {
          const listEl = $('#records-list')
          const listRect = listEl ? listEl.getBoundingClientRect() : null
          if (listEl && listRect) {
            for (const w of listEl.querySelectorAll('.record-fold-wrap')) {
              const r = w.getBoundingClientRect()
              if (!r.height || r.bottom <= listRect.top || r.top >= listRect.bottom) continue
              if (toggleRecordWrap(w, dir > 0)) {
                acted = true
                break
              }
            }
          }
        }
        if (acted) e.preventDefault()
        return
      }

      if (hit && hit.closest) {
        let mmContainer = null
        if (mainActive && hit.closest('#mindmap-container, #mindmap-card')) {
          mmContainer = $('#mindmap-container')
        } else if (histMmActive && hit.closest('#history-mindmap-container, #history-mindmap-card')) {
          mmContainer = $('#history-mindmap-container')
        }
        if (mmContainer && ctx.handleMindmapArrowFold(mmContainer, lastPointer.x, lastPointer.y, dir)) {
          e.preventDefault()
          return
        }
      }

      // 焦点正停留在左侧记录列表项时不抢键盘滚动
      if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#records-list')) {
        return
      }

      // 第二优先（v1.0）：无需点击聚焦导图，直接一键展开 / 一键收起当前可见思维导图
      const globalMm = mainActive ? $('#mindmap-container') : histMmActive ? $('#history-mindmap-container') : null
      if (globalMm && runGlobalMindmapArrowToggle(globalMm, dir > 0, histMmActive)) {
        e.preventDefault()
      }
    })
  }

  // 开发模式专用：Ctrl+Shift+D 载入演示数据 / Ctrl+Shift+C 清除当天数据
  if (ctx.appInfo.isDev) {
    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return
      const key = e.key.toLowerCase()
      if (key === 'd') {
        e.preventDefault()
        ctx.invoke('seedDemo', ctx.currentDate)
          .then(() => loadDay())
          .then(() => setStatus(t('today.seedDemoStatus'), 'ok'))
          .catch((err) => setStatus(err.message, 'error'))
      }
      if (key === 'c') {
        e.preventDefault()
        ctx.invoke('clearDemo', ctx.currentDate)
          .then(() => loadDay())
          .then(() => setStatus(t('today.clearDemoStatus'), 'ok'))
          .catch((err) => setStatus(err.message, 'error'))
      }
    })
  }
}

function buildAIContext() {
  const text = $('#input-text').value.trim()
  const parts = [text]
  for (const f of pendingFiles) {
    const t = (f.text || '').trim()
    if (t) parts.push(`【附件：${f.originalName}】\n${t}`)
  }
  return parts.filter(Boolean).join('\n\n')
}

function buildRecordAIContext(record) {
  const parts = [String(record.content || '')]
  for (const f of record.files || []) {
    const t = (f.textContent || '').trim()
    if (t) parts.push(`【附件：${f.originalName}】\n${t}`)
  }
  return parts.filter(Boolean).join('\n\n')
}

async function onGenerate() {
  const text = $('#input-text').value.trim()
  if (!text && pendingFiles.length === 0 && pendingImages.length === 0) {
    setStatus(t('today.needInputToGen'), 'warn')
    $('#input-text').focus()
    return
  }
  const genDate = ctx.currentDate
  const btn = $('#btn-generate')
  if (btn.disabled) {
    setStatus(t('today.aiAnalyzingShort'), 'loading')
    return
  }
  if (!(await ctx.aiMenuMod.ensureActiveAiKeyReady())) return
  // v1.0 (BUG-A-P0-01)：先于 await saveRecord 完整快照附件/分类/上下文，防止切日期后错读或误清他人草稿
  const snapImages = pendingImages.slice()
  const snapFiles = pendingFiles.map((f) => ({ filename: f.filename, originalName: f.originalName, textContent: f.text }))
  const snapManualCategory = String(ctx.manualMeta.category || '').trim()
  const snapManualTag = String(ctx.manualMeta.tag || '').trim()
  const wantVision = snapImages.length > 0 && getImageMode() === 'vision'
  const aiText = buildAIContext()

  btn.disabled = true
  btn.textContent = t('today.aiAnalyzingBtn')
  ctx.aiMenuMod.setAiMenuBusy('composer', true, t('today.aiAnalyzingBtn'))
  setStatus(t('today.aiAnalyzingStatus'), 'loading')
  $('#btn-cancel-generate').hidden = false

  let recordId = null
  try {
    const saved = await ctx.invoke('saveRecord', {
      date: genDate,
      content: text,
      summary: '',
      points: [],
      rawResponse: '',
      aiProvider: 'pending',
      manualCategory: snapManualCategory,
      manualTag: snapManualTag,
      images: snapImages,
      files: snapFiles
    })
    recordId = saved.recordId
  } catch (err) {
    setStatus(t('today.aiSaveRawFailed', { msg: err.message }), 'error')
    btn.disabled = false
    btn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
    ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn(btn)
    ctx.aiMenuMod.setAiMenuBusy('composer', false)
    $('#btn-cancel-generate').hidden = true
    return
  }

  let attachedImages = snapImages
  if (ctx.currentDate === genDate && !attachedImages.length) attachedImages = pendingImages.slice()
  // v1.0 + v1.0：saveRecord 已安全落库后清除 genDate 的草稿/待提交通道；
  // 仅当用户仍停留在 genDate 时才清空当前输入框与待提交数组，避免跨日期切换时误清目标新日期的数据。
  pendingDraftStateByDate.delete(genDate)
  try { localStorage.removeItem(draftKey(genDate)) } catch {}
  if (ctx.currentDate === genDate) {
    clearPendingImages()
    clearPendingFiles()
    ctx.clearManualMeta()
    $('#input-text').value = ''
    draftDirty = false
    if (typeof resetRowSplitRef === 'function') resetRowSplitRef()
    updateCharCounter()
    syncInputEditingClass()
  }

  try {
    // ① 调 AI（当前选中的服务商）：提取要点 + 分类 + 生成总结
    let ai
    try {
      ai = await ctx.invoke('generateSummary', aiText, wantVision ? attachedImages : [])
    } catch (err) {
      // 服务商不支持图片识别 → 明确提示并自动降级为"仅留存附件"（文字总结）
      if (err.code === 'NO_VISION') {
        setStatus(err.message, 'warn', 'triangle-alert')
        ai = await ctx.invoke('generateSummary', aiText, [])
      } else {
        throw err
      }
    }

    // ② 把 AI 结果补写进刚才那条记录（主进程同步更新 Markdown 备份）
    await ctx.invoke('updateRecordAI', recordId, {
      summary: ai.summary,
      points: ai.points,
      rawResponse: ai.raw,
      aiProvider: ai.provider
    })

    // ②½ 顺手保存「下次复盘引导问句」（AI 生成，含则更新；下次打开输入框时引导续写）
    if (ai.nextPrompt) {
      try {
        await ctx.invoke('setSetting', 'next_prompt', ai.nextPrompt)
      } catch {
        /* 引导句保存失败不影响主流程 */
      }
    }

    // ③ 原文与待提交附件已在 saveRecord 成功后立即清理，此处直接进入全链路级联同步
    // v76.43 + v1.0：AI 总结落库 → 全链路级联同步；若生成期间用户已切到其它日期，仅静默刷新缓存，不污染新日期状态栏
    const fallbackNote = ai.fellBack ? t('today.aiFallbackNote', { model: ai.modelUsed }) : ''
    if (ctx.currentDate === genDate) {
      await cascadeSyncAfterRecordChange({
        status: t('today.aiSavedOk', { provider: ai.providerName, fallback: fallbackNote }),
        flashRecordId: recordId,
        silentStreak: true,
        noCountRoll: true
      })
    } else {
      invalidateRecordCaches()
      notifyHistoryIfVisible()
    }
  } catch (err) {
    if (ctx.currentDate === genDate) {
      await cascadeSyncAfterRecordChange({
        status:
          err.code === 'CANCELLED'
            ? t('today.canceledAi')
            : t('today.aiGenFailed', { msg: err.message }),
        statusType: err.code === 'CANCELLED' ? 'warn' : 'error'
      })
    } else {
      invalidateRecordCaches()
      notifyHistoryIfVisible()
    }
  } finally {
    btn.disabled = false
    btn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
    ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn(btn)
    ctx.aiMenuMod.setAiMenuBusy('composer', false)
    $('#btn-cancel-generate').hidden = true
  }
}

const regeneratingRecordIds = new Set()

async function onRegenerateSummary(record, btn) {
  if (!record || !record.id || regeneratingRecordIds.has(record.id)) return
  if (!(await ctx.aiMenuMod.ensureActiveAiKeyReady())) return
  if (regeneratingRecordIds.has(record.id)) return
  regeneratingRecordIds.add(record.id)
  const regenDate = ctx.currentDate
  const scope = `record-${record.id}`
  btn.disabled = true
  btn.textContent = t('today.aiRetryingBtn')
  ctx.aiMenuMod.setAiMenuBusy(scope, true, t('today.aiRetryingBtn'))
  setStatus(t('today.aiRegenStatus'), 'loading')
  try {
    const ai = await ctx.invoke('generateSummary', buildRecordAIContext(record))
    await ctx.invoke('updateRecordAI', record.id, {
      summary: ai.summary,
      points: ai.points,
      rawResponse: ai.raw,
      aiProvider: ai.provider
    })
    if (ctx.currentDate === regenDate) {
      await cascadeSyncAfterRecordChange({
        status: t('today.aiSummaryOk', { provider: ai.providerName }),
        flashRecordId: record.id
      })
    } else {
      invalidateRecordCaches()
      notifyHistoryIfVisible()
    }
  } catch (err) {
    if (ctx.currentDate === regenDate) {
      setStatus(t('today.aiStillFailed', { msg: err.message }), 'error')
    }
  } finally {
    regeneratingRecordIds.delete(record.id)
    if (btn && btn.isConnected) {
      btn.disabled = false
      btn.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
      ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn(btn)
    }
    ctx.aiMenuMod.setAiMenuBusy(scope, false)
  }
}

async function onCancelGenerate() {
  try { window.api.cancelGenerate() } catch { /* 忽略 */ }
  setStatus(t('today.cancelingAi'), 'loading')
}

function scheduleAfterPaint(fn) {
  let ran = false
  const run = () => {
    if (ran) return
    ran = true
    try {
      const ret = fn()
      if (ret && typeof ret.catch === 'function') ret.catch(() => {})
    } catch { /* 后台任务异常不阻断主流程 */ }
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => setTimeout(run, 0))
    setTimeout(run, 50)
  } else {
    setTimeout(run, 0)
  }
}

let isSavingRecord = false

async function onSaveOnly(opts = {}) {
  if (isSavingRecord) return false
  const inputEl = $('#input-text')
  const text = inputEl.value.trim()
  if (!text && pendingFiles.length === 0 && pendingImages.length === 0) {
    setStatus(t('today.needInputToSave'), 'warn')
    inputEl.focus()
    return false
  }
  const shouldRefocus = Boolean((opts && opts.refocus) || document.activeElement === inputEl)
  isSavingRecord = true
  const saveBtn = $('#btn-save-only')
  if (saveBtn) saveBtn.disabled = true
  const targetDate = ctx.currentDate
  const manualCategory = String(ctx.manualMeta.category || '').trim()
  const manualTag = String(ctx.manualMeta.tag || '').trim()
  const snapImages = pendingImages.slice()
  const snapFiles = pendingFiles.map((f) => ({ filename: f.filename, originalName: f.originalName, textContent: f.text }))
  try {
    const saved = await ctx.invoke('saveRecord', {
      date: targetDate,
      content: text,
      summary: '',
      points: [],
      rawResponse: '',
      aiProvider: '',
      manualCategory,
      manualTag,
      // v76.14：pendingImages 可能含离线暂存对象 { offlineDataUrl }（尚未落盘）——
      // 直接入库只认 filename 字符串，离线图不入此参数（随离线队列走）
      images: snapImages.filter((f) => typeof f === 'string'),
      files: snapFiles
    })
    pendingDraftStateByDate.delete(targetDate)
    try { localStorage.removeItem(draftKey(targetDate)) } catch {}
    if (ctx.currentDate === targetDate) {
      $('#input-text').value = ''
      draftDirty = false
      ctx.clearManualMeta()
      clearPendingImages()
      clearPendingFiles()
      if (typeof resetRowSplitRef === 'function') resetRowSplitRef()
      updateCharCounter()
      syncInputEditingClass()
    }
    const autoCat = !manualCategory && saved && saved.manualCategory ? saved.manualCategory : ''
    const autoTag = autoCat && saved.manualTag ? saved.manualTag : ''
    const saveStatusText = autoCat
      ? t('today.savedAutoClassified', { label: formatCatTag(autoCat, autoTag) })
      : t('today.savedUnclassified')
    // v1.0（2A + P1）：
    //   - 首帧直出列表与导图 + 右下角轻量 status 胶囊 + 顶栏连续天数单次静默更新（无火焰/粒子/数字滚动）；
    //   - bumpMeta（仅选了分类/标签时）与 refreshDerivedViews / 缩略图预热延后到首帧之后后台调度。
    await cascadeSyncAfterRecordChange({
      status: saveStatusText,
      silentStreak: true,
      noCountRoll: true,
      deferDerived: true,
      deferPrewarm: true,
      afterPaint: async () => {
        if (manualCategory) {
          try { await ctx.bumpMeta('category', manualCategory) } catch {}
        }
        if (manualTag) {
          try { await ctx.bumpMeta('tag', manualTag) } catch {}
        }
      }
    })
    // v1.0 T1-1：键盘快捷保存或保存前焦点在输入框内时，清空后自动回焦便于连续记录
    if (
      shouldRefocus &&
      ctx.currentDate === targetDate &&
      !document.querySelector('.modal-mask:not(.hidden), #cat-popover:not(.hidden)')
    ) {
      $('#input-text')?.focus()
    }
    return true
  } catch (err) {
    // v76.28 手机端保存失败兜底（网络超时 / 断连 / 5xx）：
    //   ① 入离线队列 —— 文字进 localStorage `srt_offline_queue`（权威），图片进 IndexedDB 桶；
    //   ② ⛔ **绝不清空输入框**（需求红线：断网时绝不丢任何输入的文字）。用户的字原样留在眼前，
    //      他可以继续写、也可以再点一次保存 —— 队列里那份保证不丢，眼前这份保证可控；
    //   ③ 温和 Toast 告知去向，不弹模态、不打断。
    if (isHttpMode) {
      const offlineImgs = snapImages.filter((f) => typeof f !== 'string').map((f) => f.offlineDataUrl)
      const queued = await ctx.offlineLbMod.offlineEnqueueNote({
        date: targetDate,
        // 本项目的记录没有独立"标题"字段（正文即主体），这里留空占位；
        // 分类 / 标签才是真正的元信息，必须一起保住，否则补发回去的记录会丢失分类。
        title: '',
        content: text,
        category: manualCategory,
        tag: manualTag,
        images: offlineImgs
      })
      if (queued) {
        setStatus(t('today.savedOfflineQueue'), 'warn')
        showToast(t('today.savedOfflineQueue'), 3400)
        return false
      }
    }
    setStatus(t('common.saveFailed', { msg: err.message }), 'error')
    return false // 失败也不打绿勾
  } finally {
    isSavingRecord = false
    if (saveBtn) saveBtn.disabled = false
  }
}

let claudePeriod = { type: 'day', word: '日', date: '', start: '', end: '', rangeLabel: '', aggText: '' }

let claudeRecordTarget = null

let claudeParsed = null

function openClaudeModal() {
  claudePeriod = { type: 'day', word: '日', date: ctx.currentDate, start: ctx.currentDate, end: ctx.currentDate, rangeLabel: '', aggText: '' }
  claudeRecordTarget = null
  if (!$('#input-text').value.trim() && pendingFiles.length === 0 && pendingImages.length === 0) {
    setStatus(t('today.needInputForClaude'), 'warn')
    $('#input-text').focus()
    return
  }
  resetClaudeModal(t('today.claudeModalSubtitle', { date: ctx.currentDate }), icon('save') + ' ' + t('today.claudeSaveDay'))
  show('#claude-modal')
  void onClaudeCopyOpen()
}

function openClaudeForRecord(record) {
  claudePeriod = { type: 'day', word: '日', date: ctx.currentDate, start: ctx.currentDate, end: ctx.currentDate, rangeLabel: '', aggText: '' }
  claudeRecordTarget = { id: record.id, content: record.content }
  const brief = record.content.replace(/\s+/g, ' ')
  resetClaudeModal(
    t('today.claudeModalSubtitleRecord', { snippet: `${brief.slice(0, 30)}${brief.length > 30 ? '…' : ''}` }),
    icon('save') + ' ' + t('today.claudeSaveRecord')
  )
  show('#claude-modal')
  void onClaudeCopyOpen()
}

function openClaudeHistoryModal() {
  claudeRecordTarget = null
  const summarySource = ctx.getPeriodSummaryRecords()
  if (summarySource.length === 0) {
    setStatus(t('history.periodClaudeNoRecords'), 'warn')
    return
  }
  // v76.31：聚合逻辑抽成 buildPeriodAggText()（「用DeepSeek总结」直调通道共用同一份汇总）
  const aggText = ctx.buildPeriodAggText()

  const mode = ctx.historyRange.mode
  const type = mode === 'week' ? 'week' : mode === 'month' ? 'month' : 'year'
  const word = mode === 'week' ? '周' : mode === 'month' ? '月' : '年'
  claudePeriod = {
    type,
    word,
    date: ctx.historyRange.end, // 归属日期 = 周期结束日（在时间线/导图上落在周期末尾）
    start: ctx.historyRange.start,
    end: ctx.historyRange.end,
    rangeLabel: ctx.historyRange.label.replace(/^[^：]*：/, ''), // 去掉"本周："前缀，留纯范围
    aggText
  }
  const periodTitle = ctx.periodTypeText(type)
  resetClaudeModal(
    t('history.periodClaudeSubtitle', { type: periodTitle, range: claudePeriod.rangeLabel, n: summarySource.length }),
    icon('save') + ' ' + t('history.periodClaudeSaveBtn')
  )
  show('#claude-modal')
  void onClaudeCopyOpen()
}

function resetClaudeModal(_periodInfoText, saveButtonText) {
  claudeParsed = null
  $('#claude-modal-title').innerHTML = `<span class="claude-word">Claude</span><span class="btn-suffix">${escapeHtml(t('common.summaryWord'))}</span>`
  const periodInfoEl = $('#claude-period-info')
  if (periodInfoEl) periodInfoEl.textContent = _periodInfoText ? t('today.claudeTargetPrefix') + _periodInfoText : ''
  $('#claude-paste').value = ''
  $('#claude-paste-wrap')?.classList.remove('hidden')
  $('#claude-parsed-bar')?.classList.add('hidden')
  const repasteBtn = $('#claude-repaste-btn')
  if (repasteBtn) repasteBtn.textContent = t('today.claudeRepasteBtn')
  $('#claude-summary').value = ''
  $('#claude-points-preview').innerHTML = ''
  $('#claude-hint').textContent = t('today.claudeAutoCopyingHint')
  $('#claude-hint').className = 'status'
  $('#claude-preview').classList.add('hidden')
  $('#claude-save').innerHTML = saveButtonText
  $('#claude-save').disabled = true
  requestAnimationFrame(() => $('#claude-paste').focus())
}

async function onClaudeCopyOpen() {
  // 每日模式用输入框内容（含附件解析/纯图占位兜底）；周期模式用汇总好的内容
  const dayFallbackCtx = buildAIContext() || (pendingImages.length ? t('today.claudeImageCtxFallback', { n: pendingImages.length }) : '')
  const text = claudeRecordTarget ? claudeRecordTarget.content : claudePeriod.type === 'day' ? dayFallbackCtx : claudePeriod.aggText
  try {
    await ctx.invoke('prepareClaude', text, claudePeriod.word)
    $('#claude-hint').textContent = t('today.claudeAutoCopiedHint')
    $('#claude-hint').className = 'status ok'
    setStatus(t('today.claudeAutoCopiedStatus'), 'ok')
    requestAnimationFrame(() => $('#claude-paste').focus())
  } catch (err) {
    $('#claude-hint').textContent = t('today.claudeAutoCopyFailed', { msg: err.message })
    $('#claude-hint').className = 'status error'
    requestAnimationFrame(() => $('#claude-paste').focus())
  }
}

async function onClaudePreview() {
  const pasted = $('#claude-paste').value.trim()
  if (!pasted) {
    $('#claude-hint').textContent = t('today.claudePasteFirstWarn')
    $('#claude-hint').className = 'status warn'
    return
  }
  try {
    claudeParsed = await ctx.invoke('parseClaudeReply', pasted)
  } catch (err) {
    $('#claude-hint').textContent = t('today.claudeParseFailed', { msg: err.message })
    $('#claude-hint').className = 'status error'
    return
  }

  // 填充可编辑的总结
  $('#claude-summary').value = claudeParsed.summary || pasted.slice(0, 300)

  // 渲染要点预览（只读展示，保存后可点徽章继续修改）
  const box = $('#claude-points-preview')
  box.innerHTML = ''
  if (claudeParsed.points.length === 0) {
    box.innerHTML = `<p class="empty">${escapeHtml(t('today.claudeNoStructuredPoints'))}</p>`
  } else {
    const hostCat = (claudeRecordTarget && claudeRecordTarget.manual_category) || ctx.manualMeta.category || ''
    const hostTag = hostCat ? ((claudeRecordTarget && claudeRecordTarget.manual_tag) || (claudeRecordTarget ? '' : ctx.manualMeta.tag) || '') : ''
    for (const p of claudeParsed.points) {
      const row = document.createElement('div')
      const effCat = p.category || hostCat
      const effTag = p.category ? p.tag : hostTag
      if (effCat) {
        const badge = document.createElement('span')
        badge.className = 'badge tech'
        badge.textContent = formatCatTag(effCat, effTag)
        row.appendChild(badge)
        row.appendChild(document.createTextNode(' ' + p.content))
      } else {
        row.appendChild(document.createTextNode('• ' + p.content))
      }
      box.appendChild(row)
    }
  }

  // 根据解析方式给不同的提示
  const modeHint = {
    json: t('today.claudeModeJson'),
    list: t('today.claudeModeList'),
    raw: t('today.claudeModeRaw')
  }[claudeParsed.mode]
  $('#claude-hint').innerHTML =
    (claudeParsed.mode === 'json' ? '' : icon('triangle-alert') + ' ') + modeHint
  $('#claude-hint').className = `status ${claudeParsed.mode === 'json' ? 'ok' : 'warn'}`
  $('#claude-preview').classList.remove('hidden')
  $('#claude-paste-wrap')?.classList.add('hidden')
  $('#claude-parsed-bar')?.classList.remove('hidden')
  const repasteBtn = $('#claude-repaste-btn')
  if (repasteBtn) repasteBtn.textContent = t('today.claudeRepasteBtn')
  $('#claude-save').disabled = false
}

let isSavingClaude = false

async function onClaudeSave() {
  if (isSavingClaude) return
  const summary = $('#claude-summary').value.trim()
  if (!summary && (!claudeParsed || claudeParsed.points.length === 0)) {
    $('#claude-hint').textContent = t('today.claudeEmptySaveWarn')
    $('#claude-hint').className = 'status warn'
    return
  }

  isSavingClaude = true
  // 三种目标：新记录（每日）/ 已有记录补写（要求二3）/ 周期总结
  const isDay = claudePeriod.type === 'day' && !claudeRecordTarget
  const isRecord = Boolean(claudeRecordTarget)
  const content = isRecord ? claudeRecordTarget.content : isDay ? $('#input-text').value.trim() : claudePeriod.aggText
  const date = isRecord ? ctx.currentDate : claudePeriod.date || ctx.currentDate

  try {
    const rawResponse = `【Claude 手动粘贴 · ${claudePeriod.word}】\n${$('#claude-paste').value.trim()}`
    if (isRecord) {
      // 补写到已有记录（不新建）——"仅保存"的记录事后用 Claude 补做总结
      await ctx.invoke('updateRecordAI', claudeRecordTarget.id, {
        summary: summary || t('today.claudeReplyEmpty'),
        points: claudeParsed ? claudeParsed.points : [],
        rawResponse,
        aiProvider: 'claude-manual'
      })
    } else {
      await ctx.invoke('saveRecord', {
        date,
        content,
        summary: summary || t('today.claudeReplyEmpty'),
        points: claudeParsed ? claudeParsed.points : [],
        rawResponse,
        aiProvider: 'claude-manual',
        periodType: claudePeriod.type,
        periodRange: claudePeriod.rangeLabel,
        manualCategory: isDay ? String(ctx.manualMeta.category || '').trim() : '',
        manualTag: isDay ? String(ctx.manualMeta.tag || '').trim() : '',
        // 每日新建一并带上待提交的图片与文件附件（与 AI 服务商链路一致）
        images: isDay ? pendingImages.slice() : [],
        files: isDay
          ? pendingFiles.map((f) => ({ filename: f.filename, originalName: f.originalName, textContent: f.text }))
          : []
      })
      if (claudePeriod.type !== 'day') {
        await ctx.invoke('savePeriodSummary', {
          periodType: claudePeriod.type,
          startDate: claudePeriod.start,
          endDate: claudePeriod.end,
          periodLabel: claudePeriod.rangeLabel,
          content: summary || t('today.claudeReplyEmpty'),
          recordCount: ctx.getPeriodSummaryRecords().length
        })
      }
    }
    if (isDay) {
      pendingDraftStateByDate.delete(date)
      try { localStorage.removeItem(draftKey(date)) } catch {}
      if (ctx.currentDate === date) {
        $('#input-text').value = ''
        draftDirty = false
        ctx.clearManualMeta()
        clearPendingImages()
        clearPendingFiles()
        if (typeof resetRowSplitRef === 'function') resetRowSplitRef()
        updateCharCounter()
        syncInputEditingClass()
      }
    }
    hide('#claude-modal')
    claudeRecordTarget = null
    // v76.43：Claude/API 总结落库 → 全链路级联同步
    //（周期总结落在周期结束日，若当前查的是当天就会同步出现；导图随新要点重画）
    await cascadeSyncAfterRecordChange({
      status: t('today.claudePeriodSaved', { word: claudePeriod.word, range: claudePeriod.rangeLabel || date }),
      silentStreak: isDay,
      noCountRoll: isDay
    })
  } catch (err) {
    $('#claude-hint').textContent = t('today.claudeSaveFailed', { msg: err.message })
    $('#claude-hint').className = 'status error'
  } finally {
    isSavingClaude = false
  }
}

function shiftDay(delta) {
  const today = syncToday()
  if (delta > 0 && ctx.currentDate >= today) return
  stashAndClearDraftFor(ctx.currentDate)
  const [y, m, d] = ctx.currentDate.split('-').map(Number)
  const dt = new Date(y, m - 1, d + delta)
  const next = formatDate(dt)
  ctx.currentDate = delta > 0 && next > today ? today : next
  loadDay()
}

function formatDate(dt) {
  const mm = String(dt.getMonth() + 1).padStart(2, '0')
  const dd = String(dt.getDate()).padStart(2, '0')
  return `${dt.getFullYear()}-${mm}-${dd}`
}

function syncToday() {
  const now = formatDate(new Date())
  if (ctx.appInfo && ctx.appInfo.today !== now) ctx.appInfo.today = now
  return now
}

let loadDaySeq = 0

let lastRenderedDate = ''

let todayReviewDismissed = false

let reviewSource = null

let mobileSyncTimer = null

function scheduleMobileSyncRefresh(info) {
  if (!info) return
  if ($('#view-main').classList.contains('hidden')) return // 不在主界面：不打扰
  if (ctx.currentDate !== ctx.appInfo.today) return                // 看的不是今天：不打扰
  clearTimeout(mobileSyncTimer)
  mobileSyncTimer = setTimeout(async () => {
    mobileSyncTimer = null
    const seq = ++loadDaySeq                              // 作废可能仍在飞的旧响应
    try {
      ctx.dayRecords = await ctx.invoke('getDayRecords', ctx.currentDate)
    } catch {
      return // 拉取失败就静默放弃：下次手机保存还会再推一次
    }
    if (seq !== loadDaySeq) return
    // v76.43：统一走「四节点原语」—— 顺手补上了此前缺的历史回顾刷新与镜像即时写盘
    renderDayViewsWithoutInput()
    setStatus(t('today.mobileSyncedStatus'), 'ok')
  }, 250)
}

async function loadDay(opts = {}) {
  ctx.aiMenuMod.closeActiveAiMenu()
  const seq = ++loadDaySeq
  // 跨午夜守护：永远以系统当前真实日期为「今天」。
  // 即便用户在不重启软件的情况下跨过 0 点，appInfo.today 也会自动滚到新一天。
  // 注意：currentDate 本身不动——用户在「今日复盘」之外的视图可能正在看历史/补记录，
  // 不能因为过了 0 点就强行把他正在编辑的日期改成「今天」。
  syncToday()
  // v76.38：本次是「切日期」还是「同日期内刷新」——决定是否回顶滚动 / 丢弃待提交附件。
  const dateChanged = lastRenderedDate !== ctx.currentDate
  lastRenderedDate = ctx.currentDate
  // 同日期内刷新（删除/编辑/批量后）先记录滚动位置，渲染完再还原，避免视野跳回顶部。
  const scrollSnap = dateChanged ? null : captureMainScroll()
  // v1.0：纯切换日期并未增删记录，仅同日刷新时清理日历打卡标记缓存
  if (!dateChanged) {
    ctx.dashboardMod.recordDateCache.clear()
    invalidateCalMarks()
  }
  try {
    ctx.dayRecords = await ctx.invoke('getDayRecords', ctx.currentDate)
  } catch (err) {
    setStatus(t('nav.loadDayFailed', { msg: err.message }), 'error')
    return
  }
  // v76.8：等待期间用户又翻了天 → 本次响应已过期，丢弃（防止旧日期数据盖到新日期上）
  if (seq !== loadDaySeq) return

  // [Bug修复] 输入框只允许保留"当前查看日期"的内容：
  // 从其它日期切换过来时，若输入框仍残留上一日期的文字就清空，
  // 避免上一天的内容/草稿串到新日期。
  // （残留文字在切日期前已由 saveDraftNow/10s自动保存 归到上一日期名下，不会丢。）
  const inputEl = $('#input-text')
  // v1.0 (BUG-P2-06)：兜底按原绑定日期静默暂存草稿与待提交附件，清空当前输入展示以防跨日污染，绝不删盘。
  if (dateChanged && inputEl && inputEl.dataset.boundDate && inputEl.dataset.boundDate !== ctx.currentDate) {
    stashAndClearDraftFor(inputEl.dataset.boundDate)
  }

  const isToday = ctx.currentDate === ctx.appInfo.today
  // v1.0：从别的日期切回「今天」且输入框是空的 → 允许重新展示昨日回顾。
  //   ⛔ 只在 dateChanged 时重置：同日期内的保存/删除刷新不能把回顾态又拉回来。
  if (isToday && dateChanged && !inputEl.value.trim()) todayReviewDismissed = false
  syncInputEditingClass()
  const week = ['日', '一', '二', '三', '四', '五', '六'][new Date(ctx.currentDate + 'T00:00:00').getDay()]
  // v76.76 + v1.0：左上角紧凑「MM-DD（周X）」，当天隐 ▶ 与「今天」不占位，非今天去「· 非今天」
  renderCurrentDateLabel(ctx.currentDate, week, isToday)
  ctx.updateMindmapFullscreenDatePill()
  // v76.2 移动端极简顶栏：大字「9月20日 周日」（桌面端该元素由 CSS 隐藏，赋值无副作用）
  const mDateEl = document.getElementById('mobile-date-label')
  if (mDateEl) {
    mDateEl.textContent = formatMonthDayWeekday(ctx.currentDate)
  }
  $('#btn-generate').innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
  ctx.aiMenuMod.syncAiMenuKeyBadgeForBtn($('#btn-generate'))

  const viewMainEl = document.getElementById('view-main')
  const wasPastDay = Boolean(viewMainEl && viewMainEl.classList.contains('is-past-day'))
  const wasSidebarCollapsed = Boolean(viewMainEl && viewMainEl.classList.contains('is-sidebar-collapsed'))
  if (viewMainEl) {
    viewMainEl.classList.toggle('is-past-day', !isToday)
    if (isToday) {
      if (viewMainEl.classList.contains('is-sidebar-collapsed')) {
        setPastSidebarCollapsed(false, { refit: false, persist: false })
      } else {
        refreshPastSidebarToggleUI()
      }
    } else {
      const wantCollapsed = readPastSidebarCollapsedPref()
      if (viewMainEl.classList.contains('is-sidebar-collapsed') !== wantCollapsed) {
        setPastSidebarCollapsed(wantCollapsed, { refit: false, persist: false })
      } else {
        refreshPastSidebarToggleUI()
      }
    }
  }

  renderRecords({ resetScroll: dateChanged, noCountRoll: Boolean(opts && opts.noCountRoll) })
  await ctx.resolveMindmapReview(isToday)
  ctx.rebuildMindmapFilters()
  const nowSidebarCollapsed = Boolean(viewMainEl && viewMainEl.classList.contains('is-sidebar-collapsed'))
  // v1.0：跨今日/非今日宽度变化先同步刷布局再渲染导图，实现 0 延迟首帧精准落位
  if (viewMainEl && (wasPastDay !== !isToday || wasSidebarCollapsed !== nowSidebarCollapsed)) {
    void viewMainEl.offsetWidth
  }
  ctx.renderMindmapView()
  if (opts && opts.deferPrewarm) {
    const prewarmDate = ctx.currentDate
    const prewarmRecords = ctx.dayRecords
    scheduleAfterPaint(() => {
      ctx.scheduleAdjacentMindmapThumbPrewarm(prewarmDate, prewarmRecords)
    })
  } else {
    ctx.scheduleAdjacentMindmapThumbPrewarm(ctx.currentDate, ctx.dayRecords)
  }
  restoreDraft(dateChanged)
  syncInputEditingClass()
  if (isToday) {
    const tEl = document.getElementById('input-card-title')
    if (tEl) tEl.textContent = t('today.composerTitle')
    applyInputGuide()
  } else {
    const tEl = document.getElementById('input-card-title')
    if (tEl) tEl.textContent = t('today.composerTitlePast')
    if (inputEl) inputEl.placeholder = ''
  }
  updateWindowTitle({ noRoll: Boolean(opts && opts.silentStreak) }).catch(() => {}) // 打卡状态可能已变，单次非阻塞同步连击
  inputEl.dataset.boundDate = ctx.currentDate // 输入框现归属于本日期
  updateCharCounter()
  if (scrollSnap) restoreMainScroll(scrollSnap) // v76.38：同日期内刷新还原滚动位置
}

function syncInputAutoHeight() {
  const ta = $('#input-text')
  if (!ta) return
  const card = document.querySelector('#view-main .input-card')
  const leftCol = document.querySelector('#view-main .left-col')
  const viewMain = document.getElementById('view-main')
  const rowDiv = document.getElementById('row-divider')
  const hasAtt = pendingImages.length > 0 || pendingFiles.length > 0
  const rawVal = String(ta.value || '')
  const hasText = rawVal.length > 0
  const isTodaySplitFill =
    Boolean(leftCol && leftCol.classList.contains('has-row-split')) &&
    !(viewMain && viewMain.classList.contains('is-past-day'))
  if (isTodaySplitFill) {
    if (ta.style.height) ta.style.height = ''
    if (ta.style.overflowY) ta.style.overflowY = ''
    if (card) card.classList.toggle('is-multiline-input', hasText && rawVal.includes('\n'))
    return
  }
  const colH = leftCol ? leftCol.clientHeight : 0
  const divH = (rowDiv && rowDiv.offsetHeight) || 10
  const availH = colH > 0 ? Math.max(0, colH - divH) : 0
  const maxCardH = availH > 0
    ? Math.max(168, Math.min(Math.floor(availH * 0.62), availH - 180))
    : 320
  const rawChrome =
    card && card.offsetHeight > 0 && ta.offsetHeight > 0
      ? card.offsetHeight - ta.offsetHeight
      : (hasAtt ? 186 : 112)
  const chromeH = Math.max(hasAtt ? 148 : 96, rawChrome)
  const dynMaxH = Math.max(120, maxCardH - chromeH)
  ta.dataset.maxComfortHeight = String(dynMaxH)
  if (!hasText) {
    if (ta.style.height) ta.style.height = ''
    if (ta.style.overflowY) ta.style.overflowY = ''
    if (card) card.classList.remove('is-multiline-input')
    return
  }
  ta.style.height = '40px'
  const needed = Math.ceil(ta.scrollHeight || 40)
  const nextH = Math.max(40, Math.min(dynMaxH, needed))
  if (nextH <= 42) {
    ta.style.height = ''
    ta.style.overflowY = 'hidden'
    if (card) card.classList.remove('is-multiline-input')
  } else {
    ta.style.height = `${nextH}px`
    ta.style.overflowY = needed > dynMaxH ? 'auto' : 'hidden'
    if (card) card.classList.add('is-multiline-input')
  }
}

function syncComposerAttachmentState() {
  const composer = $('#unified-composer')
  const card = document.querySelector('#view-main .input-card')
  const hasAtt = pendingImages.length > 0 || pendingFiles.length > 0
  if (composer) composer.classList.toggle('has-attachments', hasAtt)
  if (card) card.classList.toggle('has-attachments', hasAtt)
  syncInputEditingClass()
}

function syncInputEditingClass() {
  const card = document.querySelector('#view-main .input-card')
  const ta = $('#input-text')
  if (!card) return
  const hasAtt = pendingImages.length > 0 || pendingFiles.length > 0
  const hasText = Boolean(ta && String(ta.value || '').trim())
  const popOpen = ctx.isComposerCatPopoverOpen()
  const hasCat = Boolean(String(ctx.manualMeta.category || '').trim())
  const aiMenuOpen = typeof ctx.aiMenuMod.isComposerAiMenuOpen === 'function' && ctx.aiMenuMod.isComposerAiMenuOpen()
  const catPending = Boolean(ctx.catPopPending)
  const hasContent = hasText || hasAtt || popOpen || hasCat || aiMenuOpen || catPending
  card.classList.toggle('is-editing', hasContent)
  card.classList.toggle('has-text', hasText)
  card.classList.toggle('has-attachments', hasAtt)
  card.classList.toggle('has-cat-popover', popOpen || hasCat)
  card.classList.toggle('has-ai-menu', aiMenuOpen)
  const leftCol = document.querySelector('#view-main .left-col')
  if (leftCol) {
    const focused = typeof card.matches === 'function' && card.matches(':focus-within')
    leftCol.classList.toggle('past-composer-open', hasContent || focused || aiMenuOpen || catPending)
  }
  syncInputAutoHeight()
}

let mindmapForceNext = false

let vaultFlushBusy = false

function flushVaultMirror() {
  if (vaultFlushBusy) return
  vaultFlushBusy = true
  ctx.invoke('flushVaultNow')
    .catch(() => {})
    .then(() => { vaultFlushBusy = false })
}

async function refreshDerivedViews(opts = {}) {
  if (!opts.skipDict) {
    try {
      await ctx.refreshSaveTagSuggestions()
    } catch { /* 同上 */ }
    try {
      await ctx.refreshCategoryCandidates()
    } catch { /* 分类候选拉取失败不影响主流程 */ }
    try {
      ctx.applyDictUiSync()
    } catch { /* 字典界面重绘失败不阻断后续 */ }
  }
  if (!$('#view-dashboard').classList.contains('hidden')) {
    ctx.dashboardMod.loadDashboard().catch((err) => console.error('[学习复盘工具] 仪表盘刷新失败：', err))
  }
  if (!$('#view-memory').classList.contains('hidden')) {
    try {
      Promise.resolve(ctx.memoryMod.mmRefresh()).catch(() => {})
    } catch { /* 记忆复习刷新失败不影响主流程 */ }
  }
  if (!$('#settings-modal').classList.contains('hidden')) {
    try {
      Promise.resolve(ctx.renderMemoryList()).catch(() => {})
    } catch { /* 设置页记忆卡刷新失败不影响主流程 */ }
  }
}

function markMindmapDirty() {
  mindmapForceNext = true
}

function invalidateRecordCaches() {
  ctx.dashboardMod.recordDateCache.clear()
  invalidateCalMarks()
}

function notifyHistoryIfVisible() {
  if ($('#view-history').classList.contains('hidden')) return
  ctx.loadHistory().catch((err) => console.error('[学习复盘工具] 历史回顾刷新失败：', err))
}

async function cascadeSyncAfterRecordChange(opts = {}) {
  markMindmapDirty() // ② 本次 loadDay 里的导图渲染强制全量重解析
  await loadDay({
    silentStreak: Boolean(opts.silentStreak),
    noCountRoll: Boolean(opts.noCountRoll),
    deferPrewarm: Boolean(opts.deferPrewarm)
  }) // ① 卡片 + ② 导图 + ⑤ 筛选胶囊（loadDay 内部也会清日历缓存）
  invalidateRecordCaches() // ① 幂等再清一次，保证"四节点"逐条可核对
  notifyHistoryIfVisible() // ③
  if (!opts.skipVault) flushVaultMirror() // ④-b 知识库镜像即时写盘
  if (opts.deferDerived) {
    scheduleAfterPaint(async () => {
      if (typeof opts.afterPaint === 'function') {
        try { await opts.afterPaint() } catch {}
      }
      await refreshDerivedViews()
    })
  } else {
    refreshDerivedViews() // ⑤
  }
  if (opts.flashRecordId != null) focusRecordCard(opts.flashRecordId)
  if (opts.status) setStatus(opts.status, opts.statusType || 'ok')
  ctx.scheduleMindmapVerify() // ④ 转场落定后给「导图 DOM ↔ 最新数据」对账（见 verifyMindmapFreshness）
}

function cascadeInvalidateViews(opts = {}) {
  markMindmapDirty() // ②
  invalidateRecordCaches() // ① 日历维度
  if (!$('#view-main').classList.contains('hidden')) {
    try { ctx.renderMindmapView() } catch { /* 忽略导图即刻重绘异常 */ }
  }
  updateWindowTitle().catch(() => {})
  notifyHistoryIfVisible() // ③
  if (!opts.skipVault) flushVaultMirror() // ④-b
  refreshDerivedViews() // ⑤
  ctx.scheduleMindmapVerify() // ④ 自检
}

function renderDayViewsWithoutInput() {
  // v1.0：手机端刚写进来的记录会让「今天」不再为空 —— 回顾态必须立刻撤掉
  if (reviewSource && Array.isArray(ctx.dayRecords) && ctx.dayRecords.length > 0) {
    reviewSource = null
    ctx.hideReviewBadge()
  }
  renderRecords() // ① 左列卡片 + 「共 N 条」汇总数
  markMindmapDirty()
  ctx.rebuildMindmapFilters() // ⑤ 筛选胶囊
  ctx.renderMindmapView() // ② 右侧导图
  updateWindowTitle() // 连击天数可能已变
  invalidateRecordCaches() // ① 日历维度
  notifyHistoryIfVisible() // ③
  flushVaultMirror() // ④-b
  refreshDerivedViews() // ⑤
  ctx.scheduleMindmapVerify() // ④ 自检
}

function refreshDayViewsAfterExternalWrite() {
  return ctx.invoke('getDayRecords', ctx.currentDate)
    .then((rows) => {
      ctx.dayRecords = rows
      renderDayViewsWithoutInput()
    })
    .catch(() => {})
}

function shortDate(d) {
  const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  return m ? `${Number(m[2])}-${Number(m[3])}` : String(d || '')
}

let moveDateCal = null

let moveDateInput = null

let moveDateResolve = null

function ensureMoveDateInput() {
  if (moveDateInput && document.body.contains(moveDateInput)) return moveDateInput
  const el = document.createElement('input')
  el.type = 'date'
  el.id = 'date-transfer-input'
  el.className = 'date-transfer-input'
  el.tabIndex = -1
  el.setAttribute('aria-hidden', 'true')
  document.body.appendChild(el)
  moveDateInput = el
  return el
}

function ensureMoveDateCal() {
  if (moveDateCal) return moveDateCal
  const anchor = document.createElement('input')
  anchor.type = 'text'
  anchor.className = 'move-date-anchor'
  anchor.setAttribute('aria-hidden', 'true')
  anchor.tabIndex = -1
  // 内联样式优先级高于 .cal-input 类规则，确保这个代理锚点不可见、不占位
  anchor.style.cssText =
    'position:fixed;left:0;top:0;width:1px;height:1px;padding:0;border:0;margin:0;opacity:0;pointer-events:none;'
  document.body.appendChild(anchor)
  moveDateCal = attachDatePicker(anchor, {
    trigger: anchor,
    onChange: (value) => {
      // commit 只回调一次；把结果交给当前这次会话的 Promise
      if (moveDateResolve) {
        const r = moveDateResolve
        moveDateResolve = null
        r(value)
      }
    }
  })
  return moveDateCal
}

function pickMoveDate(anchorEl, defaultValue) {
  const r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null
  if (!r || (r.width === 0 && r.height === 0)) return Promise.resolve(null)
  const cal = ensureMoveDateCal()
  const anchor = document.querySelector('.move-date-anchor')
  const left = Math.max(0, r.left || 0)
  const bottom = Math.max(0, r.bottom || 0)
  anchor.style.left = `${left}px`
  anchor.style.top = `${bottom}px`
  anchor.value = String(defaultValue || '')

  const native = ensureMoveDateInput()
  native.style.left = `${left}px`
  native.style.top = `${bottom + 4}px`
  native.value = String(defaultValue || '')

  return new Promise((resolve) => {
    let done = false
    let fallbackTimer = null
    const finish = (v) => {
      if (done) return
      done = true
      moveDateResolve = null
      clearTimeout(fallbackTimer)
      document.removeEventListener('mousedown', onOutside, true)
      document.removeEventListener('keydown', onKey, true)
      native.removeEventListener('change', onNativePick)
      native.removeEventListener('cancel', onNativeCancel)
      try { cal.close() } catch { /* 面板可能已关闭 */ }
      resolve(v || null)
    }
    const onOutside = (e) => {
      const t = e.target
      if (t && t.closest && (t.closest('.cal-panel') || t === anchor || t === native)) return
      // 点到外面时，若原生兜底通道已经选好了值，就认它
      finish(native.value && native.value !== defaultValue ? native.value : null)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') finish(null)
    }
    const onNativePick = () => finish(native.value || null)
    const onNativeCancel = () => finish(null)
    moveDateResolve = (v) => finish(v)
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onKey, true)
    native.addEventListener('change', onNativePick)
    native.addEventListener('cancel', onNativeCancel)

    try {
      cal.open()
    } catch (err) {
      reportRuntimeError(t('nav.datePickerError'), String((err && err.message) || err))
    }

    fallbackTimer = setTimeout(() => {
      if (done) return
      let shown = false
      try {
        const panel = document.querySelector('.cal-panel:not(.hidden)')
        shown = !!panel && panel.getBoundingClientRect().width > 0
      } catch {}
      if (shown) return
      try {
        native.showPicker()
      } catch (err) {
        reportRuntimeError(t('nav.dateInputError'), String((err && err.message) || err))
        finish(null)
      }
    }, 280)
  })
}

async function moveDayRecordsToDate() {
  const from = ctx.currentDate
  if (!ctx.dayRecords || ctx.dayRecords.length === 0) {
    setStatus(t('today.moveDayEmpty'), 'warn')
    return
  }
  const to = await pickMoveDate($('#records-title'), from)
  if (!to || to === from) return
  try {
    const res = await ctx.invoke('moveDayDate', from, to)
    if (!res.moved) {
      setStatus(t('today.moveNone'), 'warn')
      return
    }
    ctx.currentDate = to
    lastRenderedDate = null
    await cascadeSyncAfterRecordChange({
      status: t('today.moveDayDone', { from: shortDate(from), n: res.moved, to: shortDate(to) })
    })
    updateWindowTitle()
  } catch (err) {
    setStatus(t('today.moveFailed', { msg: err.message }), 'error')
  }
}

async function moveSingleRecordToDate(record, anchorEl) {
  if (!record || record.id == null) return
  const from = record.record_date || ctx.currentDate
  const to = await pickMoveDate(anchorEl, from)
  if (!to || to === from) return
  try {
    await ctx.invoke('moveRecordDate', record.id, to)
    ctx.dayRecords = ctx.dayRecords.filter((r) => Number(r.id) !== Number(record.id))
    const item = document.querySelector(`#records-list .record-item[data-record-id="${record.id}"]`)
    if (item) item.remove()
    updateRecordsHeaderCount()
    await cascadeSyncAfterRecordChange({
      status: t('today.moveOneDone', { from: shortDate(from), to: shortDate(to) })
    })
  } catch (err) {
    await loadDay()
    setStatus(t('today.moveFailed', { msg: err.message }), 'error')
  }
}

function formatDateCompact(ymd) {
  const fmt = formatShortDateBadge(ymd)
  if (!fmt || !fmt.label) return { label: '—', year: '—', mmdd: '--' }
  return fmt
}

function renderCurrentDateLabel(ymd, week, isToday) {
  const el = $('#current-date')
  if (el) {
    const fmt = formatDateCompact(ymd)
    el.textContent = ''
    const wrap = document.createElement('span')
    wrap.className = 'date-md-wrap'
    const md = document.createElement('span')
    md.className = 'date-md'
    md.textContent = fmt.label
    const tip = document.createElement('span')
    tip.className = 'date-year-tip'
    tip.setAttribute('aria-hidden', 'true')
    tip.textContent = fmt.year
    wrap.append(md, tip)
    el.append(wrap)
  }
  // v1.0：当天同步隐藏 ▶ 与「今天」（display: none 不占位），非今天显示；跨午夜/切语言同步生效
  const nextNavBtn = $('#btn-next-day')
  if (nextNavBtn) nextNavBtn.classList.toggle('hidden', Boolean(isToday))
  const todayNavBtn = $('#btn-today')
  if (todayNavBtn) todayNavBtn.classList.toggle('hidden', Boolean(isToday))
}

async function updateWindowTitle(opts = {}) {
  document.title = 'StudyReviewTool'
  let streak = 0
  if (opts && Number.isFinite(opts.streak)) {
    streak = Number(opts.streak) || 0
  } else {
    try {
      const res = await ctx.invoke('getStreak')
      streak = Number(res && res.streak) || 0
    } catch {
      /* 读不到连击也不阻塞主流程 */
    }
  }
  const badge = $('#streak-badge')
  const count = $('#streak-count')
  const pre = $('#streak-pre')
  const post = $('#streak-post')
  if (pre) pre.textContent = isEnglish() ? '' : '连续 '
  if (post) post.textContent = isEnglish() ? '-day streak' : ' 天'
  if (badge) {
    if (streak > 0) {
      badge.classList.remove('hidden')
      if (count) {
        if (opts && opts.noRoll) count.textContent = String(streak)
        else rollTo(count, streak, 420)
      }
    } else {
      badge.classList.add('hidden')
    }
  }
  const mBox = $('#mtb-streak')
  const mNum = $('#mtb-streak-count')
  if (mBox) {
    if (streak > 0) {
      mBox.classList.remove('hidden')
      if (mNum) mNum.textContent = String(streak)
    } else {
      mBox.classList.add('hidden')
    }
  }
}

function showComboPopup(streak) {
  if (!streak || streak <= 0) return
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches) {
    showMobileSaveToast(streak)
    return
  }
  const layer = $('#combo-popup-layer')
  if (!layer) return
  const el = document.createElement('span')
  el.className = 'combo-popup'
  el.innerHTML =
      `<span class="combo-flame">🔥</span>` +
      `<span>${tp('nav.streakGain', streak)}</span>`
  layer.appendChild(el)
  // 动画结束后从 DOM 移除（避免 layer 越积越多）
  el.addEventListener('animationend', () => {
    if (el.parentNode) el.parentNode.removeChild(el)
  }, { once: true })
  // 兜底：万一 animationend 没触发，1.9s 后强制移除
  setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el)
  }, 1900)
}

function showMobileSaveToast(streak) {
  // 顶栏连击数先就地更新成 +1 之后的新值（用户看到的数字与徽标同步）
  const mBox = $('#mtb-streak')
  const mNum = $('#mtb-streak-count')
  if (mBox && streak > 0) {
    mBox.classList.remove('hidden')
    if (mNum) mNum.textContent = String(streak)
  }
  const el = $('#mtb-plus')
  if (!el) return
  el.classList.remove('on')
  void el.offsetWidth // 强制重排 → 让动画可以重复触发
  el.classList.add('on')
  clearTimeout(el.__hideTimer)
  el.__hideTimer = setTimeout(() => {
    el.classList.remove('on')
  }, 950)
}

window.__showMobileSaveToast = showMobileSaveToast

async function triggerSaveSuccessEffects() {
  // v1.0（P1-2）：全站统一克制反馈，移除飘浮火焰气泡与 8 颗烟花粒子，仅静默刷新连击数
  await updateWindowTitle({ noRoll: true })
}

async function applyInputGuide() {
  const input = $('#input-text')
  if (input) input.placeholder = ''
}

window.__applyInputGuide = applyInputGuide

window.__metaOrderDebug = {
  categoryBase: () => ctx.categoryBaseOrder.slice(),
  categoryShown: () => ctx.categoryCandidates.slice(),
  tagBase: () => ctx.lastTagBaseOrder.slice(),
  usage: () => ({ category: [...ctx.metaUsage.category.entries()], tag: [...ctx.metaUsage.tag.entries()] })
}

function daysSince(dateStr) {
  const d = new Date(String(dateStr) + 'T00:00:00')
  const t = new Date(ctx.appInfo.today + 'T00:00:00')
  return Math.round((t - d) / 86400000)
}

let pendingImages = []

let pendingFiles = []

const ALLOWED_FILE_EXTS = new Set([
  'txt', 'md', 'pdf', 'docx',
  'js', 'ts', 'py', 'sh', 'json', 'sql', 'yaml', 'yml',
  'css', 'html', 'xml', 'ini', 'conf', 'log', 'csv',
  'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php', 'toml'
])

function fileIcon(ext) {
  const e = String(ext || '').toLowerCase()
  if (e === 'pdf') return '📄'
  if (e === 'docx') return '📘'
  if (e === 'md' || e === 'txt') return '📄'
  if (['js', 'ts', 'py', 'sh', 'go', 'rs', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'hpp'].includes(e)) return '💻'
  if (['json', 'yaml', 'yml', 'sql', 'ini', 'conf', 'toml'].includes(e)) return icon('settings')
  if (['css', 'html', 'xml'].includes(e)) return '🎨'
  return icon('paperclip')
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function openAttachment(filename) {
  if (!filename) return
  try {
    await ctx.invoke('openAttachment', filename)
  } catch (err) {
    setStatus(t('today.attachOpenErr', { msg: err.message }), 'error')
  }
}

function renderPendingThumbs() {
  const box = $('#image-thumbs')
  const modeRow = $('#image-mode-row')
  if (modeRow) modeRow.classList.add('hidden')
  box.innerHTML = ''
  if (pendingImages.length === 0) {
    box.classList.add('hidden')
    syncComposerAttachmentState()
    return
  }
  box.classList.remove('hidden')
  syncComposerAttachmentState()

  for (const item of pendingImages) {
    const thumb = document.createElement('div')
    thumb.className = 'thumb'
    const img = document.createElement('img')
    // v76.14：元素是 filename 字符串（已落盘）或 { offlineDataUrl }（离线暂存）
    const offline = typeof item !== 'string'
    img.src = offline ? item.offlineDataUrl : imgUrl(item)
    img.addEventListener('click', () => ctx.offlineLbMod.openLightbox(img.src, img))
    const del = document.createElement('button')
    del.className = 'thumb-del'
    del.innerHTML = icon('x')
    del.addEventListener('click', async (e) => {
      e.stopPropagation()
      pendingImages = pendingImages.filter((f) => f !== item)
      stashDateDraft(ctx.currentDate)
      if (offline) { renderPendingThumbs(); return } // 离线图未落盘，无服务器文件可删
      try {
        await ctx.invoke('deleteImage', item) // 已落盘的同步删除
      } catch (err) {
        setStatus(t('today.imageDelRemovedErr', { msg: err.message }), 'warn')
      }
      renderPendingThumbs()
    })
    thumb.appendChild(img)
    thumb.appendChild(del)
    box.appendChild(thumb)
  }
}

function isSvgFile(file) {
  if (!file) return false
  const mime = String(file.type || '').toLowerCase()
  const name = String(file.name || '')
  return mime === 'image/svg+xml' || /\.svg$/i.test(name)
}

function svgTextToDataUrl(svgText) {
  const bytes = new TextEncoder().encode(String(svgText || ''))
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return 'data:image/svg+xml;base64,' + btoa(bin)
}

async function imageFileToDataUrl(file) {
  if (isSvgFile(file)) {
    const text = await file.text()
    if (/<svg(?:\s|>)/i.test(text)) return svgTextToDataUrl(text)
  }
  return await fileToDataUrl(file)
}

function snapshotClipboardSvgCandidate(dt) {
  if (!dt || typeof dt.getData !== 'function') return null
  const html = String(dt.getData('text/html') || '')
  const plain = String(dt.getData('text/plain') || '').trim()
  const dataMatch = html.match(/src=["'](data:image\/svg\+xml[^"']+)["']/i)
  if (dataMatch && dataMatch[1]) return { kind: 'dataUrl', value: dataMatch[1] }
  const inlineHtmlSvg = html.match(/<svg\b[\s\S]*?<\/svg>/i)
  if (inlineHtmlSvg && inlineHtmlSvg[0]) return { kind: 'svgText', value: inlineHtmlSvg[0] }
  const urlMatch = html.match(/<img\b[^>]*\bsrc=["'](https:\/\/[^"']+)["']/i)
  if (urlMatch && urlMatch[1] && /\.svg(?:[?#]|$)/i.test(urlMatch[1])) {
    return { kind: 'url', value: urlMatch[1] }
  }
  if (/^(?:<\?xml[\s\S]*?)?<svg\b[\s\S]*<\/svg>$/i.test(plain)) {
    return { kind: 'svgText', value: plain }
  }
  return null
}

async function resolveClipboardSvgCandidate(cand) {
  if (!cand) return ''
  if (cand.kind === 'dataUrl') return cand.value
  if (cand.kind === 'svgText') return svgTextToDataUrl(cand.value)
  if (cand.kind === 'url' && window.api && typeof window.api.fetchSvgUrl === 'function') {
    try {
      const res = await window.api.fetchSvgUrl(cand.value)
      if (res && res.ok && res.data && res.data.dataUrl) return res.data.dataUrl
    } catch {}
  }
  return ''
}

async function resolveClipboardImageUrls(e) {
  const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter((f) => f && (f.type?.startsWith('image/') || isSvgFile(f)))
  const svgCand = !files.some(isSvgFile) ? snapshotClipboardSvgCandidate(e.clipboardData) : null
  if (!files.length && !svgCand) return null
  e.preventDefault()
  const svgUrl = svgCand ? await resolveClipboardSvgCandidate(svgCand) : ''
  return svgUrl ? [svgUrl] : await Promise.all(files.map(imageFileToDataUrl))
}

async function addImageFromFile(file) {
  try {
    const dataUrl = await imageFileToDataUrl(file)
    await addImageFromDataUrl(dataUrl)
  } catch (err) {
    setStatus(t('today.imageReadErr', { msg: err.message }), 'error')
  }
}

async function addImageFromDataUrl(dataUrl) {
  if (pendingImages.length >= 10) {
    setStatus(t('today.maxImages'), 'warn')
    return
  }
  try {
    const { filename } = await ctx.invoke('saveImage', dataUrl)
    pendingImages.push(filename)
    renderPendingThumbs()
  } catch (err) {
    if (isHttpMode) {
      pendingImages.push({ offlineDataUrl: dataUrl })
      renderPendingThumbs()
      setStatus(t('today.imageOfflineSaved'), 'warn')
      return
    }
    setStatus(t('today.imageSaveErr', { msg: err.message }), 'error')
  }
}

async function extractImageFromClipboard(e) {
  const dt = e.clipboardData
  const items = [...(dt?.items || [])]
  const picked = []
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) picked.push({ kind: 'image', file })
    } else if (item.kind === 'file') {
      const file = item.getAsFile()
      if (file) picked.push({ kind: isSvgFile(file) ? 'image' : 'file', file })
    }
  }
  const hasNativeSvgFile = picked.some((p) => p.kind === 'image' && isSvgFile(p.file))
  const svgCand = !hasNativeSvgFile ? snapshotClipboardSvgCandidate(dt) : null
  if (picked.length > 0 || svgCand) e.preventDefault()
  let usedSvgFallback = false
  if (svgCand) {
    try {
      const svgUrl = await resolveClipboardSvgCandidate(svgCand)
      if (svgUrl) {
        await addImageFromDataUrl(svgUrl)
        usedSvgFallback = true
      }
    } catch (err) {
      setStatus(t('today.attachReadFailed', { msg: (err && err.message) || err }), 'error')
    }
  }
  for (const entry of picked) {
    if (usedSvgFallback && entry.kind === 'image') continue
    try {
      if (entry.kind === 'image') {
        const dataUrl = await imageFileToDataUrl(entry.file)
        await addImageFromDataUrl(dataUrl)
      } else {
        await addFile(entry.file)
      }
    } catch (err) {
      setStatus(t('today.attachReadFailed', { msg: (err && err.message) || err }), 'error')
    }
  }
  if (picked.length > 0 || usedSvgFallback) {
    syncComposerAttachmentState()
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error || new Error(t('today.imageReadFailed')))
    reader.readAsDataURL(file)
  })
}

async function routeDroppedFile(file) {
  if (file.type.startsWith('image/') || isSvgFile(file)) {
    const dataUrl = await imageFileToDataUrl(file)
    await addImageFromDataUrl(dataUrl)
  } else {
    await addFile(file)
  }
}

function bindImageFeatures() {
  if (bindImageFeatures.bound) return
  bindImageFeatures.bound = true
  ctx.offlineLbMod.bindLightbox()
  // v1.0（方案 A）：供思维导图三布局点击 .mm-file-chip 直开附件（复用既有 file:open 白名单安全链路）
  window.__openMindmapAttachment = (filename) => {
    if (filename) void openAttachment(filename)
  }

  // v1.0（方案 A）：一体化输入盒底栏极简 `+` 原生文件选择器（100% 复用 routeDroppedFile）
  const attachBtn = document.getElementById('btn-composer-attach')
  const attachInput = document.getElementById('composer-file-input')
  if (attachBtn && attachInput) {
    attachBtn.addEventListener('click', () => attachInput.click())
    attachInput.addEventListener('change', async () => {
      for (const file of Array.from(attachInput.files || [])) {
        if (file) await routeDroppedFile(file)
      }
      attachInput.value = ''
    })
  }

  // v76.2 移动端「📎 从相册选图」：只收本地相册图片，复用既有落盘 + 缩略图链路
  const pickBtn = document.getElementById('btn-pick-photo')
  const pickInput = document.getElementById('mobile-photo-input')
  if (pickBtn && pickInput) {
    pickBtn.addEventListener('click', () => pickInput.click())
    pickInput.addEventListener('change', async () => {
      for (const file of Array.from(pickInput.files || [])) {
        if (file && (String(file.type || '').startsWith('image/') || isSvgFile(file))) await addImageFromFile(file)
      }
      pickInput.value = '' // 清空 allow 重复选同一张
    })
  }

  const composer = $('#unified-composer')
  const dropArea = $('#image-drop-area')
  // 粘贴：在输入框里 Ctrl+V 图片/文件
  $('#input-text').addEventListener('paste', extractImageFromClipboard)
  if (dropArea) dropArea.addEventListener('paste', extractImageFromClipboard)

  // 拖拽：拖到一体化输入框任意区域均可（外层统一淡紫高亮反馈）
  const dragHost = composer || dropArea
  if (dragHost) {
    let dragDepth = 0
    dragHost.addEventListener('dragenter', (e) => {
      e.preventDefault()
      dragDepth++
      dragHost.classList.add('is-dragover')
      if (dropArea) dropArea.classList.add('dragover')
    })
    dragHost.addEventListener('dragover', (e) => {
      e.preventDefault()
      dragHost.classList.add('is-dragover')
      if (dropArea) dropArea.classList.add('dragover')
    })
    dragHost.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) {
        dragHost.classList.remove('is-dragover')
        if (dropArea) dropArea.classList.remove('dragover')
      }
    })
    dragHost.addEventListener('drop', async (e) => {
      e.preventDefault()
      dragDepth = 0
      dragHost.classList.remove('is-dragover')
      if (dropArea) dropArea.classList.remove('dragover')
      for (const file of e.dataTransfer?.files || []) {
        await routeDroppedFile(file)
      }
    })
  }
}

function getImageMode() {
  return 'keep'
}

function clearPendingImages() {
  pendingImages = []
  renderPendingThumbs()
}

function middleEllipsisFileName(rawName, maxLen = 24) {
  const s = String(rawName == null ? '' : rawName)
  if (!s || s.length <= maxLen) return s
  const lastDot = s.lastIndexOf('.')
  const hasExt = lastDot > 0 && lastDot < s.length - 1 && s.length - lastDot <= 10
  const ext = hasExt ? s.slice(lastDot) : ''
  const stem = hasExt ? s.slice(0, lastDot) : s
  const tailKeep = Math.min(3, Math.max(2, Math.floor((maxLen - ext.length - 1) * 0.25)))
  const headKeep = Math.max(4, maxLen - ext.length - 1 - tailKeep)
  if (stem.length <= headKeep + tailKeep + 1) return s
  return `${stem.slice(0, headKeep)}…${stem.slice(-tailKeep)}${ext}`
}

function renderPendingFiles() {
  const box = $('#file-chips')
  if (!box) return
  box.innerHTML = ''
  box.classList.toggle('hidden', pendingFiles.length === 0)
  for (const f of pendingFiles) {
    const chip = document.createElement('span')
    chip.className = 'file-chip file-chip-open'
    chip.setAttribute('role', 'button')
    chip.tabIndex = 0
    const iconEl = document.createElement('span')
    iconEl.className = 'file-chip-icon'
    iconEl.innerHTML = fileIcon(f.ext)
    const fullName = f.originalName || f.filename || ''
    chip.title = fullName
    const name = document.createElement('span')
    name.className = 'file-chip-name'
    name.textContent = middleEllipsisFileName(fullName, 24)
    name.title = fullName
    const del = document.createElement('button')
    del.className = 'file-chip-del'
    del.innerHTML = icon('x')
    del.addEventListener('click', async (e) => {
      e.stopPropagation()
      pendingFiles = pendingFiles.filter((x) => x.filename !== f.filename)
      stashDateDraft(ctx.currentDate)
      try { await ctx.invoke('deleteFile', f.filename) } catch { /* 忽略 */ }
      renderPendingFiles()
    })
    // v1.0 T1-3：待发区文件胶囊统一可点击直开预览（排除删除按钮）
    chip.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('.file-chip-del')) return
      if (f.filename) void openAttachment(f.filename)
    })
    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target && e.target.closest && e.target.closest('.file-chip-del')) return
        e.preventDefault()
        if (f.filename) void openAttachment(f.filename)
      }
    })
    chip.append(iconEl, name, del)
    box.appendChild(chip)
  }
  syncComposerAttachmentState()
}

async function addFile(file) {
  const name = file.name || t('common.untitled')
  const ext = (name.split('.').pop() || '').toLowerCase()
  if (!ALLOWED_FILE_EXTS.has(ext)) {
    setStatus(t('today.unsupportedFileExt', { ext }), 'warn')
    return
  }
  if (pendingFiles.length >= 10) {
    setStatus(t('today.maxFiles'), 'warn')
    return
  }
  try {
    const buf = await file.arrayBuffer()
    const base64 = arrayBufferToBase64(buf)
    const res = await ctx.invoke('ingestFile', { name, ext, base64 })
    pendingFiles.push(res)
    renderPendingFiles()
  } catch (err) {
    setStatus(t('today.fileParseFailed', { msg: err.message }), 'error')
  }
}

function clearPendingFiles() {
  pendingFiles = []
  renderPendingFiles()
}

function discardPendingFiles() {
  const orphans = pendingFiles
  pendingFiles = []
  renderPendingFiles()
  for (const f of orphans) {
    ctx.invoke('deleteFile', f.filename).catch(() => {})
  }
}

function discardPendingImages() {
  const orphans = pendingImages
  pendingImages = []
  renderPendingThumbs()
  for (const f of orphans) {
    ctx.invoke('deleteImage', f).catch(() => {})
  }
}

let draftDirty = false

const draftKey = (date) => `draft_${date || ctx.currentDate}`

const pendingDraftStateByDate = new Map()

function stashDateDraft(targetDate) {
  const dt = String(targetDate || '').trim()
  if (!dt) return
  const inputEl = $('#input-text')
  const rawText = inputEl ? inputEl.value : ''
  try {
    if (rawText.trim()) localStorage.setItem(draftKey(dt), rawText)
    else localStorage.removeItem(draftKey(dt))
  } catch { /* 配额受限时静默降级 */ }
  draftDirty = false
  const hasAtt = pendingImages.length > 0 || pendingFiles.length > 0
  const hasMeta = !!(ctx.manualMeta && (String(ctx.manualMeta.category || '').trim() || String(ctx.manualMeta.tag || '').trim()))
  if (hasAtt || hasMeta) {
    pendingDraftStateByDate.set(dt, {
      images: pendingImages.slice(),
      files: pendingFiles.map((f) => ({ ...f })),
      category: String((ctx.manualMeta && ctx.manualMeta.category) || '').trim(),
      tag: String((ctx.manualMeta && ctx.manualMeta.tag) || '').trim()
    })
  } else {
    pendingDraftStateByDate.delete(dt)
  }
}

function stashAndClearDraftFor(prevDate) {
  const dt = String(prevDate || '').trim()
  if (!dt) return
  stashDateDraft(dt)
  const inputEl = $('#input-text')
  if (inputEl) {
    inputEl.value = ''
    delete inputEl.dataset.boundDate
  }
  draftDirty = false
  clearPendingImages()
  clearPendingFiles()
  ctx.clearManualMeta()
  const metaRow = $('#save-meta-row')
  if (metaRow) metaRow.classList.add('hidden')
  const catNew = $('#save-category-new')
  if (catNew) catNew.classList.add('hidden')
  const tagNew = $('#save-tag-new')
  if (tagNew) tagNew.classList.add('hidden')
  const inputCard = document.querySelector('#view-main .input-card')
  if (inputCard) inputCard.classList.remove('is-editing')
  if (typeof resetRowSplitRef === 'function') resetRowSplitRef()
  syncInputEditingClass()
}

function updateCharCounter() {
  const counter = $('#char-counter')
  if (!counter) return
  const len = ($('#input-text') && $('#input-text').value.length) || 0
  counter.textContent = `${len} / 8000`
  counter.classList.toggle('is-near-limit', len >= 7500)
  counter.classList.toggle('is-at-limit', len >= 8000)
  counter.classList.remove('has-text')
}

function saveDraftNow() {
  if (!draftDirty) return
  const text = $('#input-text').value
  try {
    if (text.trim()) {
      localStorage.setItem(draftKey(), text)
    } else {
      localStorage.removeItem(draftKey())
    }
  } catch {
    // 草稿过长超出 localStorage 配额时静默跳过，不影响正常保存
  }
  draftDirty = false
}

function flushDraftForRelaunch() {
  const el = $('#input-text')
  if (!el) return { flushed: false, chars: 0, reason: 'no-input' }
  const text = el.value
  try {
    if (text.trim()) {
      localStorage.setItem(draftKey(), text)
    } else {
      localStorage.removeItem(draftKey())
    }
    draftDirty = false
    return { flushed: true, chars: text.length }
  } catch (err) {
    return { flushed: false, chars: text.length, reason: (err && err.name) || 'write-failed' }
  }
}

function restoreDraft(isDateSwitch = false) {
  const draft = localStorage.getItem(draftKey())
  const restoredText = Boolean(draft && !$('#input-text').value.trim())
  if (restoredText) {
    $('#input-text').value = draft
  }
  let restoredAttachments = false
  if (isDateSwitch) {
    const st = pendingDraftStateByDate.get(ctx.currentDate)
    if (st) {
      pendingImages = Array.isArray(st.images) ? st.images.slice() : []
      pendingFiles = Array.isArray(st.files) ? st.files.map((f) => ({ ...f })) : []
      renderPendingThumbs()
      renderPendingFiles()
      restoredAttachments = pendingImages.length > 0 || pendingFiles.length > 0
      if (st.category || st.tag) {
        ctx.manualMeta.category = st.category || ''
        ctx.manualMeta.tag = st.tag || ''
        ctx.renderSaveCategorySelect()
        if (ctx.manualMeta.category) {
          const tags = ctx.tagsOfCategory(ctx.manualMeta.category)
          if (tags.length > 0) {
            ctx.showSaveTagStep(tags)
            const tagSel = $('#save-tag')
            if (tagSel && ctx.manualMeta.tag) tagSel.value = ctx.manualMeta.tag
          } else {
            ctx.hideSaveTagStep('')
          }
        }
        ctx.syncSaveMetaBtnLabel()
      }
    }
  }
  if (restoredText || restoredAttachments) {
    setStatus(t('today.draftRestored'), 'warn')
    syncInputEditingClass()
    syncInputAutoHeight()
    requestAnimationFrame(() => syncInputAutoHeight())
  }
}

setInterval(() => saveDraftNow(), 10_000)

document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveDraftNow()
})

window.addEventListener('pagehide', saveDraftNow)

function mainScrollContainers() {
  const out = []
  for (const sel of ['#records-list', '.left-col', '#view-main .layout']) {
    const el = document.querySelector(sel)
    if (el && (el.scrollHeight > el.clientHeight + 1 || el.scrollTop > 0)) out.push(el)
  }
  return out
}

function captureMainScroll() {
  return mainScrollContainers().map((el) => ({ el, top: el.scrollTop }))
}

function restoreMainScroll(snap) {
  for (const { el, top } of snap || []) {
    if (el && el.isConnected && top > 0) el.scrollTop = top
  }
}

const SCROLL_LATEST_UP_SVG =
  '<svg class="scroll-latest-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h14"/><path d="M12 20V8"/><path d="m7 13 5-5 5 5"/></svg>'

const SCROLL_LATEST_DOWN_SVG =
  '<svg class="scroll-latest-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 20h14"/><path d="M12 4v12"/><path d="m7 11 5 5 5-5"/></svg>'

const scrollLatestSyncers = []

function getScrollLatestLabel() {
  const raw = String(t('today.scrollLatest') || '回到最新')
  return raw.replace(/^[↑↓]\s*/, '').trim() || '回到最新'
}

function syncAllScrollLatestPills() {
  for (const fn of scrollLatestSyncers) {
    try { fn() } catch {}
  }
}

function bindScrollLatestPill(scrollEl, mountEl = scrollEl) {
  if (!scrollEl || !mountEl || scrollEl.__latestPillBound) return
  scrollEl.__latestPillBound = true
  let pill = mountEl.querySelector(':scope > .scroll-latest-pill')
  if (!pill) {
    pill = document.createElement('button')
    pill.type = 'button'
    pill.className = 'scroll-latest-pill'
    pill.hidden = true
    mountEl.appendChild(pill)
  }
  const applyIconAndMeta = (dir) => {
    const label = getScrollLatestLabel()
    pill.removeAttribute('data-i18n')
    pill.title = label
    pill.setAttribute('aria-label', label)
    if (pill.dataset.dir !== dir || !pill.querySelector('svg.scroll-latest-svg')) {
      pill.dataset.dir = dir
      pill.innerHTML = dir === 'down' ? SCROLL_LATEST_DOWN_SVG : SCROLL_LATEST_UP_SVG
    }
  }
  const isBottomLatest = () => scrollEl.id === 'history-timeline' && Boolean(ctx.timelineAsc)
  const syncVisibility = () => {
    if (!pill.isConnected && mountEl.isConnected) {
      mountEl.appendChild(pill)
    }
    const down = isBottomLatest()
    applyIconAndMeta(down ? 'down' : 'up')
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
    const dist = down ? Math.max(0, maxScroll - scrollEl.scrollTop) : scrollEl.scrollTop
    if (dist > 120) {
      pill.hidden = false
    } else if (dist <= 32) {
      pill.hidden = true
    }
  }
  applyIconAndMeta(isBottomLatest() ? 'down' : 'up')
  scrollLatestSyncers.push(syncVisibility)
  pill.addEventListener('click', (e) => {
    e.stopPropagation()
    const targetTop = isBottomLatest() ? scrollEl.scrollHeight : 0
    if (typeof scrollEl.scrollTo === 'function') {
      scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' })
    } else {
      scrollEl.scrollTop = targetTop
    }
    pill.hidden = true
  })
  scrollEl.addEventListener('scroll', syncVisibility, { passive: true })
  return pill
}

function initScrollLatestPills() {
  const leftCol = document.querySelector('.left-col')
  const recordsCard = document.querySelector('.records-card') || leftCol
  const recordsList = document.getElementById('records-list')
  if (leftCol && recordsCard) bindScrollLatestPill(leftCol, recordsCard)
  if (recordsList && recordsCard) bindScrollLatestPill(recordsList, recordsCard)
  document.querySelectorAll('.history-body-pane').forEach((pane) => {
    if (pane.id === 'history-mindmap-pane') return
    bindScrollLatestPill(pane, pane)
  })
}

function updateRecordsHeaderCount(opts = {}) {
  // v76.43：大标题日期由 `2026-09-29` 精简成 `9-29`（今天也统一走同一格式，同一位置不再
  //   出现「今天 / 2026-09-29」两种写法）。点它会弹出「整天批量迁移」的日期选择器。
  // v76.97：#records-title-label（日期）已从 DOM 移除 —— 它与顶栏「11-07（周六）」重复。
  //   ⛔ 现在只剩 count 一个子节点，但仍不能整体写 textContent：
  //      rollTo 要的是「节点引用不变、只改内部数字」，重建节点会让滚动动画失效。
  const titleCountEl = $('#records-title-count')
  if (titleCountEl) {
    if (opts && opts.noRoll) titleCountEl.textContent = String(ctx.dayRecords.length)
    else rollTo(titleCountEl, ctx.dayRecords.length, 420)
  }
  syncRecordsTitleLocale()
  const recordsCard = document.getElementById('records-card')
  const hasDemoEmptyOrBanner = getDemoSeedIds().length > 0 || Boolean(document.getElementById('demo-seed-empty-card'))
  if (recordsCard) recordsCard.classList.toggle('hidden', ctx.dayRecords.length === 0 && !hasDemoEmptyOrBanner)
  const viewMain = document.getElementById('view-main')
  if (viewMain) viewMain.classList.toggle('is-empty-day', ctx.dayRecords.length === 0)
  $('#records-title').title = t('today.recordsTitleTooltip')
  $('#btn-delete-day').classList.toggle('hidden', ctx.dayRecords.length === 0)
  // v73：只在「确实有当日复盘记录」时露出批量归类入口。
  // 用日维度计数而不是 dayRecords.length —— 周期总结行（周/月/年）不参与批量更新，
  // 若某天只有一条周期总结行，按钮露出来点进去会是空操作。
  const dayOnlyCount = ctx.dayRecords.filter((r) => (r.period_type || 'day') === 'day').length
  const batchBtn = $('#btn-batch-cat')
  if (batchBtn) batchBtn.classList.toggle('hidden', dayOnlyCount === 0)
  refreshPastSidebarToggleUI()
}

const expandedRecordIds = new Set()

let recordCopyListenerBound = false

function serializeFragmentToMd(node) {
  if (!node) return ''
  if (node.nodeType === 3) return node.nodeValue || ''
  if (node.nodeType !== 1 && node.nodeType !== 11) return ''
  if (node.nodeType === 1) {
    if (node.tagName === 'CODE' && node.dataset && node.dataset.mdRaw) {
      return node.dataset.mdRaw
    }
    if (node.tagName === 'BR') return '\n'
  }
  let out = ''
  for (const child of node.childNodes) {
    out += serializeFragmentToMd(child)
  }
  return out
}

function bindRecordMarkdownCopy(listEl) {
  if (recordCopyListenerBound || !listEl) return
  recordCopyListenerBound = true
  listEl.addEventListener('copy', (e) => {
    const sel = window.getSelection ? window.getSelection() : null
    if (!sel || sel.isCollapsed || !sel.rangeCount) return
    const range = sel.getRangeAt(0)
    const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement
    const endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement
    const recBox = startEl && startEl.closest ? startEl.closest('.record-content') : null
    if (!recBox) return
    // 若选区完全落在同一个行内 <code> 内，保留默认纯命令复制（不带反引号）
    const c1 = startEl && startEl.closest ? startEl.closest('code.inline-code') : null
    const c2 = endEl && endEl.closest ? endEl.closest('code.inline-code') : null
    if (c1 && c1 === c2) return
    const mdText = serializeFragmentToMd(range.cloneContents())
    if (mdText && e.clipboardData) {
      e.clipboardData.setData('text/plain', mdText)
      e.preventDefault()
    }
  })
}

function makeFoldToggleButton(mode, collapsed) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'record-fold-btn'
  btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
  const lbl = document.createElement('span')
  lbl.className = 'record-fold-label'
  lbl.textContent = mode === 'script' ? (collapsed ? t('today.pointExpandScript') : t('today.pointCollapseScript')) : (collapsed ? t('today.pointExpandMore') : t('today.pointCollapseMore'))
  btn.appendChild(lbl)
  btn.insertAdjacentHTML(
    'beforeend',
    '<svg class="record-fold-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>'
  )
  return btn
}

function wrapRecordContentFold(recordId, contentEl, mode) {
  const recKey = String(recordId != null ? recordId : '')
  const collapsed = !expandedRecordIds.has(recKey)
  const wrap = document.createElement('div')
  wrap.className = 'record-fold-wrap is-' + mode + (collapsed ? ' is-collapsed' : '')
  const stage = document.createElement('div')
  stage.className = 'record-fold-stage'
  const fade = document.createElement('div')
  fade.className = 'record-fold-fade'
  fade.setAttribute('aria-hidden', 'true')
  stage.append(contentEl, fade)
  const bar = document.createElement('div')
  bar.className = 'record-fold-bar'
  const btn = makeFoldToggleButton(mode, collapsed)
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    const nowCollapsed = wrap.classList.toggle('is-collapsed')
    if (recKey) {
      if (nowCollapsed) expandedRecordIds.delete(recKey)
      else expandedRecordIds.add(recKey)
    }
    btn.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true')
    const lbl = btn.querySelector('.record-fold-label')
    if (lbl) lbl.textContent = mode === 'script' ? (nowCollapsed ? t('today.pointExpandScript') : t('today.pointCollapseScript')) : (nowCollapsed ? t('today.pointExpandMore') : t('today.pointCollapseMore'))
  })
  bar.appendChild(btn)
  wrap.append(stage, bar)
  return wrap
}

const RECORD_FOLD_LINE_LIMIT = 10

const RECORD_FOLD_VISUAL_LINES = 10.5

function upgradeTallLongRecords(listEl) {
  if (!listEl || !listEl.isConnected) return
  listEl.querySelectorAll('.record-item').forEach((card) => {
    const item = card.querySelector('.record-editable-body') || card
    const contentEl = item.querySelector(':scope > .record-content'); if (!contentEl) return
    const cs = getComputedStyle(contentEl), lh = parseFloat(cs.lineHeight) || 22.3
    if (contentEl.clientWidth > 0 && contentEl.scrollHeight > Math.round(lh * RECORD_FOLD_VISUAL_LINES + 8)) {
      const nextSibling = contentEl.nextSibling
      const wrap = wrapRecordContentFold(card.dataset.recordId, contentEl, 'long')
      const refNode = nextSibling && nextSibling.parentNode === item ? nextSibling : null
      item.insertBefore(wrap, refNode)
      // wrapRecordContentFold 已将 contentEl 放入 stage；仅在未移入时兜底补入
      const stage = wrap.querySelector('.record-fold-stage')
      const fade = stage && stage.querySelector('.record-fold-fade')
      if (stage && contentEl.parentNode !== stage) {
        stage.insertBefore(contentEl, fade && fade.parentNode === stage ? fade : null)
      }
    }
  })
}

function renderRecords(opts = {}) {
  ctx.aiMenuMod.cleanupAiMenusByScopePrefix('record-')
  const list = $('#records-list')
  bindRecordMarkdownCopy(list)
  if (opts && opts.resetScroll) expandedRecordIds.clear()
  // v76.91 模块 2：滚动保护内聚至 renderRecords 本体（非切换日期刷新时自动快照并恢复 .left-col 的 scrollTop）
  const innerScrollSnap = opts && opts.resetScroll ? null : captureMainScroll()
  // 板块标题（要求六）：今天/该日 + 实际条数
  updateRecordsHeaderCount({ noRoll: Boolean(opts && opts.noCountRoll) })

  if (ctx.dayRecords.length === 0) {
    // v41 极简：标题下方自然留白，不再放大虚线空状态卡片（v1.0：仅严格空库态挂载 Demo Seed 入口）
    list.innerHTML = ''
    if (getDemoSeedIds().length > 0) {
      list.appendChild(buildDemoSeedBannerEl())
    } else {
      mountDemoSeedEmptyCardIfEmpty(list)
    }
    return
  }

  // 收集所有出现过的标签，供编辑弹窗的 datalist 提示
  const tagSet = new Set()

  list.innerHTML = ''
  if (getDemoSeedIds().length > 0) {
    list.appendChild(buildDemoSeedBannerEl())
  }
  // v1.0 (1A)：当天 >= 2 条记录且全部归属同一个非空大类（不含未分类）时，胶囊隐藏重复大类只显示具体标签
  const effCatList = ctx.dayRecords.map((r) => recordCategoryLabel(r))
  let sharedDayCat = ''
  if (ctx.dayRecords.length >= 2) {
    const uniqueCats = new Set()
    let hasUncat = false
    for (const ec of effCatList) {
      if (!ec.category) {
        hasUncat = true
        break
      }
      uniqueCats.add(ec.category)
    }
    if (!hasUncat && uniqueCats.size === 1) sharedDayCat = [...uniqueCats][0]
  }
  ctx.dayRecords.forEach((record, index) => {
    const item = document.createElement('div')
    item.className = 'record-item'
    item.tabIndex = 0 // v76.90：赋予键盘焦点能力，支持 Tab 与 J/K 快捷键游走
    item.dataset.recordId = String(record.id) // v76.39：供搜索结果点击后精准定位

    // ---- 头部：周期标识 + 记录编号（点击修改日期热区，v1.0 彻底移除时间与来源后缀）----
    // 全部用 textContent 构建，避免任何动态内容被当作 HTML 解析
    const head = document.createElement('div')
    head.className = 'record-head'
    const titleWrap = document.createElement('span')
    titleWrap.className = 'record-title'
    const periodNames = { week: t('today.periodWeek'), month: t('today.periodMonth'), year: t('today.periodYear') }
    if (periodNames[record.period_type]) {
      const periodBadge = document.createElement('span')
      periodBadge.className = 'record-period-badge'
      periodBadge.textContent =
        periodNames[record.period_type] + (record.period_range ? ' ' + record.period_range : '')
      titleWrap.appendChild(periodBadge)
    }
    const titleMove = document.createElement('span')
    titleMove.className = 'record-title-move'
    titleMove.textContent = t('today.recordItemTitle', { n: index + 1 })
    titleMove.title = isEnglish() ? 'Click to change date' : '点击修改日期'
    titleMove.dataset.recordId = String(record.id)
    titleMove.setAttribute('role', 'button')
    titleMove.tabIndex = 0
    titleWrap.appendChild(titleMove)
    head.appendChild(titleWrap)
    item.appendChild(head)

    // v76.46：**移除**「未生成总结」黄色胶囊（用户要求界面纯净、不留占位）。
    //   补做入口仍在记录内容下方的操作栏里（「生成总结」/「用Claude总结」），功能不受影响。

    // ---- 分类徽章（每条记录都有，点击可修改分类，实现左右双向联动）----
    const effCat = effCatList[index] || recordCategoryLabel(record)
    const fullCatLabel = formatCatTag(effCat.category || t('common.uncategorized'), effCat.tag)
    const displayCatLabel = sharedDayCat && effCat.tag ? tTag(effCat.tag) : fullCatLabel
    const catBadge = document.createElement('span')
    catBadge.className = 'record-manual-badge record-cat-badge'
    catBadge.textContent = displayCatLabel
    catBadge.title = fullCatLabel
    catBadge.insertAdjacentHTML('afterbegin', icon('tag') + ' ')
    catBadge.addEventListener('click', (e) => {
      e.stopPropagation()
      void ctx.openRecordCategoryPopover(record, catBadge)
    })
    head.appendChild(catBadge)

    // ---- 原始文字 + 图片附件统一包裹为连续悬停与内联编辑区（v1.0）----
    const bodyWrap = document.createElement('div')
    bodyWrap.className = 'record-editable-body'
    const rawDisplay = straightenQuotes(record.content)
    const content = document.createElement('div')
    content.className = 'record-content is-editable-body'
    content.dataset.rawContent = String(record.content || '')
    content.title = t('today.clickToEditTitle')
    const scriptMeta = parseScriptRecordContent(rawDisplay)
    const isLongText = scriptMeta.isScript || scriptMeta.totalRawLines > RECORD_FOLD_LINE_LIMIT
    if (scriptMeta.isScript) {
      const rawLines = rawDisplay.split(/\r?\n/)
      const firstIdx = rawLines.findIndex((l) => l.trim().length > 0)
      const headText = rawLines.slice(0, firstIdx + 1).join('\n')
      const tailText = '\n' + rawLines.slice(firstIdx + 1).join('\n')
      const headSpan = document.createElement('span')
      headSpan.className = 'record-fold-head'
      headSpan.appendChild(ctx.richFragment(headText, ''))
      const tailSpan = document.createElement('span')
      tailSpan.className = 'record-fold-tail'
      tailSpan.appendChild(ctx.richFragment(tailText, ''))
      content.replaceChildren(headSpan, tailSpan)
      bodyWrap.appendChild(wrapRecordContentFold(record.id, content, 'script'))
    } else if (scriptMeta.totalRawLines > RECORD_FOLD_LINE_LIMIT) {
      content.replaceChildren(ctx.richFragment(straightenQuotes(record.content)))
      bodyWrap.appendChild(wrapRecordContentFold(record.id, content, 'long'))
    } else {
      content.replaceChildren(ctx.richFragment(straightenQuotes(record.content)))
      bodyWrap.appendChild(content)
    }

    // ---- 图片附件（要求一5）：缩略图展示，点击放大，支持单张删除 ----
    if (record.images && record.images.length > 0) {
      const imgBox = document.createElement('div')
      imgBox.className = 'record-images'
      if (!isLongText) imgBox.classList.add('is-editable-images')
      for (const filename of record.images) {
        const thumb = document.createElement('div')
        thumb.className = 'thumb'
        const img = document.createElement('img')
        img.className = 'rec-img'
        img.src = imgUrl(filename)
        img.loading = 'lazy'
        img.decoding = 'async'
        img.addEventListener('click', () => ctx.offlineLbMod.openLightbox(img.src, img))
        const del = document.createElement('button')
        del.className = 'thumb-del'
        del.innerHTML = icon('x')
        // v1.0 (U3)：单图删除升级为轻量两步确认（首点进入 .is-confirming，2.5s 自动复位，再点防重入执行软删；严禁调用 bindHoldToConfirm）
        del.addEventListener('click', async (e) => {
          e.stopPropagation()
          if (del.dataset.deleting === '1') return
          if (!del.classList.contains('is-confirming')) {
            armThumbDelConfirm(del)
            return
          }
          clearThumbDelConfirm(del)
          del.dataset.deleting = '1'
          del.disabled = true
          try {
            await ctx.invoke('softDeleteRecordImage', record.id, filename)
            await cascadeSyncAfterRecordChange({ status: t('today.deletedOneImageStatus') })
          } catch (err) {
            delete del.dataset.deleting
            del.disabled = false
            setStatus(t('today.imageDelErr', { msg: err.message }), 'error')
          }
        })
        thumb.appendChild(img)
        thumb.appendChild(del)
        imgBox.appendChild(thumb)
      }
      bodyWrap.appendChild(imgBox)
    }

    bodyWrap.addEventListener('click', (e) => {
      if (isRecordClickGuarded(e)) return
      const hasFold = Boolean(item.querySelector('.record-fold-wrap'))
      if (isLongText || hasFold) {
        openRecordEdit(record)
        return
      }
      const clickedContent = Boolean(e.target && e.target.closest && e.target.closest('.record-content'))
      if (!String(record.content || '').trim() && clickedContent) {
        openRecordEdit(record)
        return
      }
      enterInlineRecordEdit(record, item, content)
    })
    item.appendChild(bodyWrap)

    const fileBox = ctx.buildHistoryFiles(record)
    if (fileBox) item.appendChild(fileBox)

    const recordActions = document.createElement('div')
    recordActions.className = 'record-actions'

    if (!isHttpMode) {
      const claudeBtn = document.createElement('button')
      claudeBtn.className = 'record-regen-btn claude'
      claudeBtn.innerHTML = `<span class="claude-word">Claude</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
      claudeBtn.addEventListener('click', () => openClaudeForRecord(record))

      const regen = document.createElement('button')
      regen.className = 'record-regen-btn deepseek'
      regen.innerHTML = `<span class="ds-word">DeepSeek</span><span class="btn-suffix">${t('common.summaryWord')}</span>`
      regen.addEventListener('click', () => onRegenerateSummary(record, regen))

      ctx.aiMenuMod.wrapAiMenuPair({
        scope: `record-${record.id}`,
        kind: 'summary',
        variant: 'record',
        claudeBtn,
        deepseekBtn: regen,
        container: recordActions
      })
    }

    const delBtn = document.createElement('button')
    delBtn.className = 'record-regen-btn danger'
    delBtn.innerHTML = icon('trash-2') + ' ' + t('today.btnDelete')
    delBtn.addEventListener('click', () => onDeleteRecord(record))
    recordActions.appendChild(delBtn)

    item.appendChild(recordActions)

    list.appendChild(item)
  })

  // 把出现过的标签填进编辑弹窗的候选列表
  const datalist = $('#tag-suggestions')
  datalist.innerHTML = ''
  for (const tag of tagSet) {
    const opt = document.createElement('option')
    opt.value = tag
    datalist.appendChild(opt)
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => upgradeTallLongRecords(list))
  }
  if (innerScrollSnap) restoreMainScroll(innerScrollSnap)
}

function buildPointList(listEl, points, tagSet, depth = 0) {
  for (const p of points) {
    if (p.tag) tagSet.add(p.tag)

    const li = document.createElement('li')
    li.className = depth === 0 ? 'point-item tl-point-l1' : 'point-item tl-point-l2'

    // 要点文字（v1.0 P1-1：去除左侧重复分类胶囊，改为与时间线同款纯大纲一级提亮排版）
    const text = document.createElement('span')
    text.className = 'point-text'
    text.textContent = p.content
    li.appendChild(text)

    // 行尾悬停编辑按钮（保留单点编辑弹窗能力，聚焦/悬停温和显隐）
    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'point-edit'
    editBtn.textContent = '✎'
    editBtn.title = isEnglish() ? 'Edit point & tag' : '编辑要点与标签'
    editBtn.setAttribute('aria-label', editBtn.title)
    editBtn.dataset.pointId = p.id
    editBtn.addEventListener('click', () => openTagModal(p))
    li.appendChild(editBtn)

    // 删除按钮（悬停变红；带二次确认）
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'point-delete'
    del.innerHTML = icon('x')
    del.addEventListener('click', () => onDeletePoint(p.id, p.content))
    li.appendChild(del)

    listEl.appendChild(li)

    // 子要点
    if (p.children && p.children.length > 0) {
      const childList = document.createElement('ul')
      buildPointList(childList, p.children, tagSet, depth + 1)
      listEl.appendChild(childList)
    }
  }
}

async function openTagModal(point) {
  ctx.editingPointId = point.id
  $('#edit-content').value = point.content
  await fillCategoryOptions($('#edit-category'), point.category)
  const rawTag = String(point.tag || '').trim()
  const dispTag = rawTag ? tTag(rawTag) : ''
  const tagEl = $('#edit-tag')
  tagEl.value = dispTag
  tagEl.dataset.origRaw = rawTag
  tagEl.dataset.origDisplay = dispTag
  show('#tag-modal')
}

async function fillCategoryOptions(selectEl, current) {
  const keep = new Set([String(current || '').trim()].filter(Boolean))
  try {
    const cats = await ctx.invoke('listCategoryNames')
    for (const c of cats) keep.add(String(c || '').trim())
  } catch {
    /* 拉不到候选不影响使用 */
  }
  const sorted = [...keep].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'))
  selectEl.innerHTML = ''
  for (const c of sorted) {
    const opt = document.createElement('option')
    opt.value = c
    opt.textContent = tCategory(c)
    selectEl.appendChild(opt)
  }
  selectEl.value = String(current || '').trim()
}

let isSavingPointEdit = false

async function onSavePointEdit() {
  if (isSavingPointEdit || ctx.editingPointId == null) return
  const tagEl = $('#edit-tag')
  const typedTag = tagEl.value.trim()
  const origRaw = (tagEl.dataset.origRaw || '').trim()
  const origDisplay = (tagEl.dataset.origDisplay || '').trim()
  const finalTag =
    typedTag && origDisplay && typedTag === origDisplay
      ? origRaw
      : untranslateTag(typedTag, origRaw)
  const changes = {
    content: $('#edit-content').value.trim(),
    category: $('#edit-category').value,
    tag: finalTag
  }
  if (!changes.content) {
    setStatus(t('today.pointUpdateEmpty'), 'warn')
    return
  }
  isSavingPointEdit = true
  const saveBtn = $('#tag-save')
  if (saveBtn) saveBtn.disabled = true
  try {
    await ctx.invoke('updatePoint', ctx.editingPointId, changes)
    hide('#tag-modal')
    await cascadeSyncAfterRecordChange({ status: t('today.pointUpdated') })
  } catch (err) {
    setStatus(t('today.editPointFailed', { msg: err.message }), 'error')
  } finally {
    isSavingPointEdit = false
    if (saveBtn) saveBtn.disabled = false
  }
}

let editingRecordId = null

let editingCategoryRecord = null

function recordCategoryLabel(record) {
  const first = (record.points || [])[0]
  return {
    category: String(record.manual_category || (first && first.category) || '').trim(),
    tag: String(record.manual_tag || (first && first.tag) || '').trim()
  }
}

const pendingCat = { category: '', tag: '' }

async function openRecordCategoryModal(record) {
  editingCategoryRecord = record
  const cur = recordCategoryLabel(record)
  pendingCat.category = cur.category || ''
  pendingCat.tag = cur.tag || ''
  await ctx.refreshCategoryCandidates()
  await ctx.refreshSaveTagSuggestions()
  renderCatStep1()
  // v76.94.3：不再"选一步走一步"，直接把标签下拉也铺出来
  renderCatTagSelect(pendingCat.tag)
  $('#edit-cat-hint').textContent = ''
  show('#edit-category-modal')
  requestAnimationFrame(() => {
    if (!$('#edit-category-modal').classList.contains('hidden')) {
      const hasPresetCat = Boolean(pendingCat.category) && ctx.tagsOfCategory(pendingCat.category).length > 0
      const targetSel = hasPresetCat ? $('#edit-tag-select') : $('#edit-cat-select')
      const trigger = targetSel && targetSel.closest('.dd-wrap') ? targetSel.closest('.dd-wrap').querySelector('.dd-trigger') : null
      if (trigger && typeof trigger.focus === 'function') trigger.focus()
      closeAllDropdowns()
      if (hasPresetCat) openSelectDropdown($('#edit-tag-select'))
      else openSelectDropdown($('#edit-cat-select'))
    }
  })
}

function renderCatTagSelect(keep = '') {
  const tags = ctx.tagsOfCategory(pendingCat.category)
  const sel = $('#edit-tag-select')
  ctx.fillStepSelect(sel, tags, keep, true, (v) => tTag(v))
  pendingCat.tag = sel.value === ctx.NONE_OPTION ? '' : sel.value
  $('#edit-cat-hint').textContent = pendingCat.category
    ? t('today.catHintWithTags', { cat: tCategory(pendingCat.category), n: tags.length })
    : ''
  return tags
}

function renderCatStep1() {
  const sel = $('#edit-cat-select')
  ctx.fillStepSelect(sel, ctx.categoryCandidates, pendingCat.category, false, (v) => tCategory(v))
  pendingCat.category = sel.value
}

let editCatChangedThisTick = false

async function onCatStep1Change() {
  editCatChangedThisTick = true
  Promise.resolve().then(() => { editCatChangedThisTick = false })
  const v = $('#edit-cat-select').value
  if (v === ctx.NEW_OPTION) {
    ctx.toggleNewInput('#edit-cat-new', true)
    return
  }
  ctx.toggleNewInput('#edit-cat-new', false)
  pendingCat.category = v
  const prevTag = pendingCat.tag
  const tags = ctx.tagsOfCategory(v)
  // v1.0：选中无子标签的分类（如 读书笔记、日常复盘），立即清空标签、落库关窗并刷新导图与卡片
  if (v && tags.length === 0) {
    pendingCat.tag = ''
    await commitCategory()
    return
  }
  renderCatTagSelect(tags.includes(prevTag) ? prevTag : '')
  if (v && tags.length > 0) {
    requestAnimationFrame(() => {
      if (!$('#edit-category-modal').classList.contains('hidden')) {
        closeAllDropdowns()
        openSelectDropdown($('#edit-tag-select'))
      }
    })
  }
}

async function onEditCatPicked(e) {
  if (editCatChangedThisTick) return
  const modal = $('#edit-category-modal')
  if (!modal || modal.classList.contains('hidden')) return
  const v = String((e && e.detail && e.detail.value) || '')
  if (!v || v === ctx.NEW_OPTION) return
  pendingCat.category = v
  const tags = ctx.tagsOfCategory(v)
  if (tags.length === 0) {
    pendingCat.tag = ''
    await commitCategory()
    return
  }
  requestAnimationFrame(() => {
    if (!$('#edit-category-modal').classList.contains('hidden')) {
      closeAllDropdowns()
      openSelectDropdown($('#edit-tag-select'))
    }
  })
}

async function onCreateCatDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  ctx.dictAddCategory(clean)
  pendingCat.category = clean
  pendingCat.tag = ''
  await ctx.refreshDictState({ skipDerived: true })
  pendingCat.category = clean
  renderCatStep1()
  $('#edit-cat-select').value = clean
  const tags = ctx.tagsOfCategory(clean)
  if (tags.length === 0) {
    pendingCat.tag = ''
    await commitCategory()
    return
  }
  renderCatTagSelect('')
  $('#edit-cat-hint').textContent = t('today.catHintNew', { cat: tCategory(clean) })
}

function resetCatTagStep(keep = '') {
  $('#edit-tag-new').classList.add('hidden')
  renderCatTagSelect(keep)
}

async function onCatStep2Change() {
  const v = $('#edit-tag-select').value
  if (v === ctx.NEW_OPTION) {
    ctx.toggleNewInput('#edit-tag-new', true)
    return
  }
  ctx.toggleNewInput('#edit-tag-new', false)
  if (v === '') return
  pendingCat.tag = v === ctx.NONE_OPTION ? '' : v
  await commitCategory()
}

async function onCatTagPicked(e) {
  const modal = $('#edit-category-modal')
  if (!modal || modal.classList.contains('hidden')) return
  const v = String((e && e.detail && e.detail.value) || '')
  if (v === '' || v === ctx.NEW_OPTION) return
  pendingCat.tag = v === ctx.NONE_OPTION ? '' : v
  await commitCategory()
}

async function onCreateCatTagDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  if (pendingCat.category) ctx.dictAddTag(pendingCat.category, clean)
  pendingCat.tag = clean
  await ctx.refreshDictState({ skipDerived: true })
  renderCatTagSelect(clean)
  const sel = $('#edit-tag-select')
  if (sel) sel.value = clean
}

function isBatchCatInlineEditing() {
  const cn = $('#batch-cat-new')
  const tn = $('#batch-tag-new')
  if ((cn && !cn.classList.contains('hidden')) || (tn && !tn.classList.contains('hidden'))) return true
  return Boolean(document.querySelector('.dd-menu:not(.hidden) .dd-inline-input'))
}

function isOfflineImportClean() {
  const ta = $('#offline-import-text')
  const txt = ta ? String(ta.value || '').trim() : ''
  return !txt && !ctx.memoryMod.offlineImportPayload
}

function isClaudeModalClean() {
  const ta = $('#claude-paste')
  const txt = ta ? String(ta.value || '').trim() : ''
  return !txt && !claudeParsed
}

function closeCategoryModal() {
  closeAllDropdowns()
  hide('#edit-category-modal')
  resetCatTagStep('')
  ctx.toggleNewInput('#edit-cat-new', false)
  $('#edit-cat-new').classList.add('hidden')
  $('#edit-tag-new').classList.add('hidden')
  editingCategoryRecord = null
}

let isCommittingCategory = false

async function commitCategory() {
  if (isCommittingCategory) return
  const record = editingCategoryRecord
  if (!record) return
  const category = String(pendingCat.category || '').trim()
  const tag = String(pendingCat.tag || '').trim()
  if (!category) {
    setStatus(t('today.catNeedSelect'), 'warn')
    return
  }
  const prevCatMeta = recordCategoryLabel(record)
  isCommittingCategory = true
  try {
    await ctx.invoke('updateRecordFull', record.id, {
      content: record.content || '',
      category,
      tag,
      images: record.images || []
    })
    pushRecordCatUndo(record, prevCatMeta)
    closeCategoryModal()
    await ctx.bumpMeta('category', category)
    await ctx.bumpMeta('tag', tag)
    await cascadeSyncAfterRecordChange({
      // v1.0 CAT-BUG-02：提示文案走显示层翻译，en-US 下不再泄漏原始中文 canonical key。
      //   ⛔ 落库的 category / tag 仍是原始 canonical key，只有拼给人看的文案才翻译。
      status: t('today.catUpdatedStatus', {
        label: tag ? tCategory(category) + ' · ' + tTag(tag) : tCategory(category)
      }),
      flashRecordId: record.id
    })
  } catch (err) {
    setStatus(t('today.catUpdateFailed', { msg: err.message }), 'error')
  } finally {
    // 异常也必须复位，否则一次失败会把弹窗永久锁死
    isCommittingCategory = false
  }
}

const batchCatState = { date: '', category: '', tag: '', count: 0 }

function batchTargetRecords() {
  return ctx.dayRecords.filter((r) => (r.period_type || 'day') === 'day')
}

async function openBatchCategoryModal() {
  const targets = batchTargetRecords()
  if (targets.length === 0) {
    setStatus(t('today.batchModalNoRecords'), 'warn')
    return
  }
  batchCatState.date = ctx.currentDate
  batchCatState.count = targets.length
  const cur = recordCategoryLabel(targets[0])
  batchCatState.category = cur.category || ''
  batchCatState.tag = cur.tag || ''
  $('#batch-cat-scope').textContent = t('today.batchScopeText', { n: targets.length })
  await ctx.refreshCategoryCandidates()
  await ctx.refreshSaveTagSuggestions()
  renderBatchCatSelect()
  renderBatchTagSelect()
  ctx.toggleNewInput('#batch-cat-new', false)
  ctx.toggleNewInput('#batch-tag-new', false)
  show('#batch-cat-modal')
  requestAnimationFrame(() => {
    if (!$('#batch-cat-modal').classList.contains('hidden')) {
      const hasPresetCat = Boolean(batchCatState.category) && ctx.tagsOfCategory(batchCatState.category).length > 0
      const targetSel = hasPresetCat ? $('#batch-tag-select') : $('#batch-cat-select')
      const trigger = targetSel && targetSel.closest('.dd-wrap') ? targetSel.closest('.dd-wrap').querySelector('.dd-trigger') : null
      if (trigger && typeof trigger.focus === 'function') trigger.focus()
      closeAllDropdowns()
      if (hasPresetCat) openSelectDropdown($('#batch-tag-select'))
      else openSelectDropdown($('#batch-cat-select'))
    }
  })
}

function renderBatchCatSelect() {
  const sel = $('#batch-cat-select')
  ctx.fillStepSelect(sel, ctx.categoryCandidates, batchCatState.category, false, (v) => tCategory(v))
  batchCatState.category = sel.value
  // v76.29：不再回显「已选分类「X」」—— 下拉框里已经写明选中值，回声属冗余噪点。
  // hint 只在**没选分类**时才出声（那是真正需要提醒用户的状态）。
  $('#batch-cat-hint').textContent = batchCatState.category ? '' : t('today.batchEmptyHint')
}

let batchCatChangedThisTick = false

function onBatchCatChange() {
  batchCatChangedThisTick = true
  Promise.resolve().then(() => { batchCatChangedThisTick = false })
  const v = $('#batch-cat-select').value
  if (v === ctx.NEW_OPTION) {
    ctx.toggleNewInput('#batch-cat-new', true)
    return
  }
  ctx.toggleNewInput('#batch-cat-new', false)
  batchCatState.category = v
  // 换分类时把标签清掉：避免把 A 分类的标签带到 B 分类下
  batchCatState.tag = ''
  renderBatchTagSelect()
  $('#batch-cat-hint').textContent = v ? '' : t('today.batchEmptyHint')
  if (v) {
    const tags = ctx.tagsOfCategory(v)
    requestAnimationFrame(() => {
      if ($('#batch-cat-modal').classList.contains('hidden')) return
      if (tags.length > 0) {
        openSelectDropdown($('#batch-tag-select'))
      } else {
        const saveBtn = $('#batch-cat-save')
        if (saveBtn) saveBtn.focus()
      }
    })
  }
}

function onBatchCatPicked(e) {
  if (batchCatChangedThisTick) return
  const modal = $('#batch-cat-modal')
  if (!modal || modal.classList.contains('hidden')) return
  const v = String((e && e.detail && e.detail.value) || '')
  if (!v || v === ctx.NEW_OPTION) return
  batchCatState.category = v
  const tags = ctx.tagsOfCategory(v)
  requestAnimationFrame(() => {
    if ($('#batch-cat-modal').classList.contains('hidden')) return
    if (tags.length > 0) {
      openSelectDropdown($('#batch-tag-select'))
    } else {
      const saveBtn = $('#batch-cat-save')
      if (saveBtn) saveBtn.focus()
    }
  })
}

function renderBatchTagSelect() {
  const sel = $('#batch-tag-select')
  ctx.fillStepSelect(sel, ctx.tagsOfCategory(batchCatState.category), batchCatState.tag, true, (v) => tTag(v))
  batchCatState.tag = sel.value === ctx.NONE_OPTION ? '' : sel.value
}

function onBatchTagChange() {
  const v = $('#batch-tag-select').value
  if (v === ctx.NEW_OPTION) {
    ctx.toggleNewInput('#batch-tag-new', true)
    return
  }
  ctx.toggleNewInput('#batch-tag-new', false)
  batchCatState.tag = v === ctx.NONE_OPTION ? '' : v
  if (v) {
    const saveBtn = $('#batch-cat-save')
    if (saveBtn) saveBtn.focus()
  }
}

async function onBatchNewCatDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  ctx.dictAddCategory(clean)
  batchCatState.category = clean
  batchCatState.tag = ''
  await ctx.refreshDictState({ skipDerived: true })
  batchCatState.category = clean
  renderBatchCatSelect()
  renderBatchTagSelect()
  $('#batch-cat-hint').textContent = t('today.batchNewCat', { name: clean })
}

async function onBatchNewTagDone(name) {
  const clean = String(name || '').trim()
  if (!clean) return
  if (batchCatState.category) ctx.dictAddTag(batchCatState.category, clean)
  batchCatState.tag = clean
  await ctx.refreshDictState({ skipDerived: true })
  renderBatchTagSelect()
  const sel = $('#batch-tag-select')
  if (sel) sel.value = clean
  $('#batch-cat-hint').textContent = t('today.batchNewTag', { name: clean })
}

let isBatchSavingCat = false

async function onBatchCatSave() {
  if (isBatchSavingCat) return
  const category = String(batchCatState.category || '').trim()
  const tag = String(batchCatState.tag || '').trim()
  if (!category) {
    setStatus(t('today.batchNeedCatWarn'), 'warn')
    return
  }
  // v1.0 CAT-BUG-02：展示层翻译；落库仍是 canonical key
  const label = tag
    ? tCategory(category) + ' · ' + tTag(tag)
    : t('today.batchEmptyTagLabel', { cat: tCategory(category) })
  const btn = $('#batch-cat-save')
  isBatchSavingCat = true
  if (btn) btn.disabled = true
  const batchUndoSnapshots = batchTargetRecords().map((r) => {
    const m = recordCategoryLabel(r)
    return {
      id: r.id,
      content: r.content || '',
      images: Array.isArray(r.images) ? r.images.slice() : [],
      prevCat: m.category || '',
      prevTag: m.tag || ''
    }
  })
  try {
    const d = (await ctx.invoke('bulkSetDayCategoryTag', batchCatState.date, category, tag)) || {}
    if (batchUndoSnapshots.length > 0) {
      pushUndoAction({ type: 'batchUpdateCategory', date: batchCatState.date, items: batchUndoSnapshots })
    }
    closeBatchCategoryModal()
    await ctx.bumpMeta('category', category)
    await ctx.bumpMeta('tag', tag)
    const extra = d.skipped ? t('today.batchSkipSummary', { n: d.skipped }) : ''
    showHud(t('today.batchDoneHud', { n: d.updated || 0, label, extra }))
    await cascadeSyncAfterRecordChange({
      status: t('today.batchDoneStatus', { n: d.updated || 0, label, extra })
    })
  } catch (err) {
    const msg = t('today.batchFailed', { msg: err.message })
    showHud(msg)
    setStatus(msg, 'error')
  } finally {
    isBatchSavingCat = false
    if (btn) btn.disabled = false
  }
}

function closeBatchCategoryModal() {
  closeAllDropdowns()
  hide('#batch-cat-modal')
  ctx.toggleNewInput('#batch-cat-new', false)
  ctx.toggleNewInput('#batch-tag-new', false)
  $('#batch-cat-hint').textContent = ''
  batchCatState.count = 0
}

let editingRecordImages = []

let editingOriginalImages = []

function isRecordClickGuarded(e) {
  const sel = window.getSelection ? String(window.getSelection().toString() || '').trim() : ''
  if (sel.length > 0) return true
  const target = e && e.target
  if (target && target.closest && target.closest('a, code, button, img, .thumb, .record-fold-btn, textarea, .record-inline-wrap')) {
    return true
  }
  return false
}

let activeInlineCloser = null

function flushActiveInlineEdit() {
  if (typeof activeInlineCloser === 'function') {
    const fn = activeInlineCloser
    activeInlineCloser = null
    fn()
  }
}

function enterInlineRecordEdit(record, item, contentEl) {
  if (!record || !item || !contentEl || item.classList.contains('is-inline-editing') || isSavingRecordEdit) return
  flushActiveInlineEdit()
  item.classList.add('is-inline-editing')
  const bodyWrap = item.querySelector(':scope > .record-editable-body')
  const origImgBox = bodyWrap ? null : item.querySelector(':scope > .record-images')
  if (bodyWrap) bodyWrap.classList.add('hidden')
  else { contentEl.classList.add('hidden'); if (origImgBox) origImgBox.classList.add('hidden') }

  const origImages = [...(record.images || [])]
  let draftImages = [...origImages]
  const newlyAddedImages = []
  let dragFrom = -1, isDraggingThumb = false, isPastingImage = false, closed = false, blurTimer = null, closeSelf = null

  const wrap = document.createElement('div')
  wrap.className = 'record-inline-wrap'
  const box = document.createElement('div')
  box.className = 'record-inline-box'
  const ta = document.createElement('textarea')
  ta.className = 'record-inline-editor'
  ta.rows = 1
  ta.spellcheck = false
  ta.setAttribute('autocorrect', 'off')
  ta.setAttribute('autocapitalize', 'off')
  ta.value = String(record.content || '')
  const thumbsBox = document.createElement('div')
  thumbsBox.className = 'record-inline-thumbs'
  box.append(ta, thumbsBox)
  box.addEventListener('click', (e) => { if (!e.target?.closest?.('.thumb, button, textarea')) ta.focus() })

  const origActions = item.querySelector(':scope > .record-actions')
  const bar = document.createElement('div')
  bar.className = 'record-inline-bar'
  const right = document.createElement('div')
  right.className = 'record-inline-right'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'record-inline-btn record-inline-cancel'
  cancelBtn.textContent = t('common.cancel')
  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'record-inline-btn primary record-inline-save'
  saveBtn.textContent = t('today.inlineSaveBtn')
  right.append(cancelBtn, saveBtn)
  bar.append(right)
  if (origActions) {
    wrap.append(box)
    ;(bodyWrap || contentEl).insertAdjacentElement('afterend', wrap)
    origActions.classList.add('is-inline-swapped')
    bar.classList.add('is-swapped-bar')
    origActions.insertAdjacentElement('afterend', bar)
  } else {
    wrap.append(box, bar)
    ;(bodyWrap || contentEl).insertAdjacentElement('afterend', wrap)
  }

  const autoResize = () => {
    ta.style.height = '0px'
    ta.style.height = Math.min(280, Math.max(22, ta.scrollHeight)) + 'px'
    ta.style.overflowY = ta.scrollHeight > 280 ? 'auto' : 'hidden'
  }
  autoResize()
  ta.addEventListener('input', autoResize)

  const preventBlur = (e) => e.preventDefault()
  const renderInlineThumbs = () => {
    thumbsBox.innerHTML = ''
    thumbsBox.classList.toggle('hidden', draftImages.length === 0)
    box.classList.toggle('has-inline-thumbs', draftImages.length > 0)
    draftImages.forEach((filename, i) => {
      const thumb = document.createElement('div')
      thumb.className = 'thumb'
      thumb.draggable = true
      thumb.dataset.idx = String(i)
      const img = document.createElement('img')
      img.src = imgUrl(filename)
      img.draggable = false
      img.addEventListener('click', (e) => { e.stopPropagation(); ctx.offlineLbMod.openLightbox(img.src, img) })
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'thumb-del'
      del.innerHTML = icon('x')
      del.addEventListener('mousedown', preventBlur)
      del.addEventListener('click', (e) => {
        e.stopPropagation()
        draftImages = draftImages.filter((f) => f !== filename)
        const ni = newlyAddedImages.indexOf(filename)
        if (ni >= 0) { newlyAddedImages.splice(ni, 1); ctx.invoke('deleteImage', filename).catch(() => {}) }
        renderInlineThumbs()
        if (!closed) ta.focus()
      })
      thumb.append(img, del)
      thumb.addEventListener('dragstart', (e) => {
        isDraggingThumb = true; dragFrom = i; thumb.classList.add('dragging')
        try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)) } catch {}
      })
      thumb.addEventListener('dragend', () => {
        dragFrom = -1
        thumbsBox.querySelectorAll('.thumb').forEach((tEl) => tEl.classList.remove('dragging', 'drop-target'))
        setTimeout(() => { isDraggingThumb = false; if (!closed) ta.focus() }, 0)
      })
      thumb.addEventListener('dragover', (e) => {
        if (dragFrom < 0 || dragFrom === i) return
        e.preventDefault(); e.dataTransfer.dropEffect = 'move'; thumb.classList.add('drop-target')
      })
      thumb.addEventListener('dragleave', () => thumb.classList.remove('drop-target'))
      thumb.addEventListener('drop', (e) => {
        e.preventDefault(); e.stopPropagation(); thumb.classList.remove('drop-target')
        const from = dragFrom; dragFrom = -1
        if (from < 0 || from === i) return
        const [moved] = draftImages.splice(from, 1)
        draftImages.splice(i, 0, moved)
        renderInlineThumbs()
        setTimeout(() => { isDraggingThumb = false; if (!closed) ta.focus() }, 0)
      })
      thumbsBox.appendChild(thumb)
    })
  }
  renderInlineThumbs()

  const exitInline = (discardOrphans = false) => {
    if (closed) return
    closed = true
    if (activeInlineCloser === closeSelf) activeInlineCloser = null
    if (blurTimer) { clearTimeout(blurTimer); blurTimer = null }
    if (discardOrphans && newlyAddedImages.length > 0) {
      for (const f of newlyAddedImages) ctx.invoke('deleteImage', f).catch(() => {})
      newlyAddedImages.length = 0
    }
    bar.remove()
    wrap.remove()
    if (origActions) origActions.classList.remove('is-inline-swapped')
    if (bodyWrap) bodyWrap.classList.remove('hidden')
    else { contentEl.classList.remove('hidden'); if (origImgBox) origImgBox.classList.remove('hidden') }
    item.classList.remove('is-inline-editing')
  }

  const commitInline = async (fromBlur = false) => {
    if (closed || isSavingRecordEdit) return
    const nextText = ta.value.trim()
    const origText = String(record.content || '').trim()
    const imagesChanged = draftImages.length !== origImages.length || draftImages.some((f, idx) => f !== origImages[idx])
    if (nextText === origText && !imagesChanged) { exitInline(false); return }
    if (!nextText && draftImages.length === 0) {
      setStatus(isEnglish() ? 'Content cannot be empty; delete the record instead' : '内容不能为空，如需移除请删除记录', 'warn')
      if (fromBlur) { exitInline(true); return }
      ta.focus()
      return
    }
    isSavingRecordEdit = true; saveBtn.disabled = true; cancelBtn.disabled = true
    try {
      const res = await ctx.invoke('updateRecordBody', record.id, { content: nextText, images: [...draftImages], clearAI: true })
      newlyAddedImages.length = 0
      exitInline(false)
      const cleared = res && res.cleared
      await cascadeSyncAfterRecordChange({
        status: cleared && cleared.hadSummary ? t('today.editClearedSummary', { n: cleared.points }) : t('today.editUpdatedPure'),
        flashRecordId: record.id
      })
    } catch (err) {
      setStatus(t('today.editPointFailed', { msg: err.message }), 'error')
      saveBtn.disabled = false; cancelBtn.disabled = false
    } finally { isSavingRecordEdit = false }
  }

  closeSelf = () => { commitInline(true) }; activeInlineCloser = closeSelf
  cancelBtn.addEventListener('mousedown', preventBlur)
  saveBtn.addEventListener('mousedown', preventBlur)
  cancelBtn.addEventListener('click', (e) => { e.stopPropagation(); exitInline(true) })
  saveBtn.addEventListener('click', (e) => { e.stopPropagation(); commitInline() })

  ta.addEventListener('paste', async (e) => {
    const urls = await resolveClipboardImageUrls(e)
    if (!urls) return
    isPastingImage = true
    let added = 0
    try {
      for (const u of urls) {
        if (draftImages.length >= 10) { setStatus(t('today.maxRecordImages'), 'warn'); break }
        const { filename } = await ctx.invoke('saveImage', u)
        draftImages.push(filename); newlyAddedImages.push(filename); added++
      }
      if (added > 0) { renderInlineThumbs(); setStatus(t('today.editImagesPasted', { n: added }), 'ok') }
    } catch (err) { setStatus(t('today.imageSaveErr', { msg: err.message }), 'error') }
    finally { isPastingImage = false; if (!closed) ta.focus() }
  })

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); exitInline(true) }
    else if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault(); e.stopPropagation()
        ta.setRangeText('\n', ta.selectionStart ?? ta.value.length, ta.selectionEnd ?? ta.value.length, 'end')
        autoResize()
      } else if (!e.shiftKey && !e.altKey) { e.preventDefault(); e.stopPropagation(); commitInline() }
    }
  })

  ta.addEventListener('blur', () => {
    if (closed || isSavingRecordEdit || isDraggingThumb || isPastingImage) return
    blurTimer = setTimeout(() => {
      blurTimer = null
      if (closed || isSavingRecordEdit || isDraggingThumb || isPastingImage || wrap.contains(document.activeElement)) return
      commitInline(true)
    }, 120)
  })

  ta.focus()
  ta.setSelectionRange(ta.value.length, ta.value.length)
}

function syncEditRecordSaveState() {
  const saveBtn = $('#edit-record-save')
  const ta = $('#edit-record-content')
  if (!saveBtn || !ta) return
  const empty = !String(ta.value || '').trim() && editingRecordImages.length === 0
  saveBtn.disabled = empty
  const tipText = isEnglish() ? 'Content cannot be empty; delete the record instead' : '内容不能为空，如需移除请删除记录'
  saveBtn.title = empty ? tipText : ''
  const modal = $('#edit-record-modal')
  if (!modal) return
  let hintEl = modal.querySelector('.edit-empty-guard-hint')
  if (empty) {
    if (!hintEl) {
      hintEl = document.createElement('div')
      hintEl.className = 'edit-empty-guard-hint'
      const bodyEl = modal.querySelector('.modal-body')
      if (bodyEl) bodyEl.appendChild(hintEl)
    }
    if (hintEl) hintEl.textContent = tipText
  } else if (hintEl) {
    hintEl.remove()
  }
}

let editingRecordObj = null

let editingRecordCat = ''

let editingRecordTag = ''

let editingOriginalCat = ''

let editingOriginalTag = ''

function syncEditRecordCatPill() {
  const pill = $('#edit-record-cat-pill')
  if (!pill) return
  const en = isEnglish()
  const cat = String(editingRecordCat || '').trim()
  const tag = String(editingRecordTag || '').trim()
  const label = cat ? formatCatTag(cat, tag) : (en ? 'Uncategorized' : '未分类')
  pill.classList.toggle('has-selection', Boolean(cat))
  pill.innerHTML =
    `${icon('tag')} <span class="edit-record-cat-pill-text">${escapeHtml(label)}</span>` +
    `<span class="edit-record-cat-caret" aria-hidden="true">${icon('chevron-down')}</span>`
  pill.title = en ? 'Click to change category / tag' : '点击修改分类或标签'
}

function ensureEditRecordModalControls() {
  const modal = $('#edit-record-modal')
  if (!modal) return
  const box = modal.querySelector('.modal')
  if (!box) return
  // 1. 头部标题行右侧注入轻量「分类 · 标签」胶囊（幂等）
  if (!box.querySelector('.edit-record-head')) {
    const h2 = box.querySelector('h2')
    if (h2) {
      const head = document.createElement('div')
      head.className = 'edit-record-head'
      h2.parentNode.insertBefore(head, h2)
      head.appendChild(h2)
      const pill = document.createElement('button')
      pill.type = 'button'
      pill.id = 'edit-record-cat-pill'
      pill.className = 'edit-record-cat-pill'
      pill.addEventListener('click', (e) => {
        e.stopPropagation()
        void ctx.openEditModalCategoryPopover(pill)
      })
      head.appendChild(pill)
    }
  }
  // 2. 底栏左侧注入克制红字「删除记录」二次确认按钮（幂等）
  const footer = box.querySelector('.modal-footer')
  if (footer && !$('#edit-record-delete')) {
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.id = 'edit-record-delete'
    delBtn.className = 'edit-record-delete-btn'
    footer.insertBefore(delBtn, footer.firstChild)
    bindTwoStepConfirm(delBtn, {
      timeout: 3000,
      getIdleLabel: () => (isEnglish() ? 'Delete record' : '删除记录'),
      getArmedLabel: () => (isEnglish() ? 'Confirm delete?' : '确认删除？'),
      onConfirm: async () => {
        const rec = editingRecordObj || ctx.dayRecords.find((r) => Number(r.id) === Number(editingRecordId))
        onCancelRecordEdit()
        if (rec) await onDeleteRecord(rec)
      }
    })
  }
}

async function openRecordEdit(record) {
  ctx.closeCatPopover()
  ensureEditRecordModalControls()
  const delBtn = $('#edit-record-delete')
  if (delBtn && delBtn.__twoStepApi) delBtn.__twoStepApi.reset()
  editingRecordId = record.id
  editingRecordObj = record
  const curCat = recordCategoryLabel(record)
  editingRecordCat = curCat.category || ''
  editingRecordTag = curCat.tag || ''
  editingOriginalCat = editingRecordCat
  editingOriginalTag = editingRecordTag
  syncEditRecordCatPill()
  const fixBreaksBtn = $('#edit-record-fix-breaks')
  if (fixBreaksBtn) {
    fixBreaksBtn.textContent = t('today.editFixBreaksBtn')
    fixBreaksBtn.title = t('today.editFixBreaksTitle')
  }
  $('#edit-record-content').value = record.content || ''
  editingRecordImages = [...(record.images || [])]
  editingOriginalImages = [...(record.images || [])]
  renderEditRecordThumbs()
  syncEditRecordSaveState()
  show('#edit-record-modal')
  $('#edit-record-content').focus()
}

function renderEditRecordThumbs() {
  const box = $('#edit-record-thumbs')
  box.innerHTML = ''
  // v76.15：拖拽排序（HTML5 DnD）。拖拽中的下标存在闭包变量里，
  // drop 时把该元素移到目标位置 → 重渲染 → 保存时按新顺序写 record_images.sort_order。
  let dragFrom = -1
  editingRecordImages.forEach((filename, i) => {
    const thumb = document.createElement('div')
    thumb.className = 'thumb'
    thumb.draggable = true
    thumb.dataset.idx = String(i)
    const img = document.createElement('img')
    img.src = imgUrl(filename)
    img.draggable = false // v76.15：拖拽排序由容器统一处理，禁止浏览器原生图片拖拽抢事件
    img.addEventListener('click', () => ctx.offlineLbMod.openLightbox(img.src, img))
    const del = document.createElement('button')
    del.className = 'thumb-del'
    del.innerHTML = icon('x')
    del.addEventListener('click', async (e) => {
      e.stopPropagation()
      editingRecordImages = editingRecordImages.filter((f) => f !== filename)
      // 新加还没入库的图片：直接删文件，不留孤儿
      if (!editingOriginalImages.includes(filename)) {
        try {
          await ctx.invoke('deleteImage', filename)
        } catch (err) {
          // v76.8：失败不再静默（缩略图已移除但文件残留，给用户一句提示）
          setStatus(t('today.imageDelRemovedErr', { msg: err.message }), 'warn')
        }
      }
      renderEditRecordThumbs()
      syncEditRecordSaveState()
    })
    thumb.appendChild(img)
    thumb.appendChild(del)

    // ---- 拖拽排序 ----
    thumb.addEventListener('dragstart', (e) => {
      dragFrom = i
      thumb.classList.add('dragging')
      try {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', String(i)) // Firefox 需要 setData 才肯起拖
      } catch { /* 某些环境只读 */ }
    })
    thumb.addEventListener('dragend', () => {
      dragFrom = -1
      box.querySelectorAll('.thumb').forEach((t) => t.classList.remove('dragging', 'drop-target'))
    })
    thumb.addEventListener('dragover', (e) => {
      if (dragFrom < 0 || dragFrom === i) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      thumb.classList.add('drop-target')
    })
    thumb.addEventListener('dragleave', () => thumb.classList.remove('drop-target'))
    thumb.addEventListener('drop', (e) => {
      e.preventDefault()
      e.stopPropagation()
      thumb.classList.remove('drop-target')
      const from = dragFrom
      dragFrom = -1
      if (from < 0 || from === i) return
      const [moved] = editingRecordImages.splice(from, 1)
      editingRecordImages.splice(i, 0, moved)
      renderEditRecordThumbs()
      syncEditRecordSaveState()
      setStatus(t('today.editImagesReordered'), 'ok')
    })

    box.appendChild(thumb)
  })
  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'edit-thumb-add'
  add.textContent = t('today.editAddImage')
  add.disabled = editingRecordImages.length >= 10
  add.addEventListener('click', () => $('#edit-record-file').click())
  box.appendChild(add)
}

async function onEditModalPaste(e) {
  const items = e.clipboardData?.items || []
  const images = []
  for (const item of items) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file && (String(file.type || '').startsWith('image/') || isSvgFile(file))) images.push(file)
  }
  const svgCand = !images.some(isSvgFile) ? snapshotClipboardSvgCandidate(e.clipboardData) : null
  if (images.length === 0 && !svgCand) return
  e.preventDefault()
  let pasted = 0
  if (svgCand) {
    const svgUrl = await resolveClipboardSvgCandidate(svgCand)
    if (svgUrl) {
      if (editingRecordImages.length >= 10) {
        setStatus(t('today.maxRecordImages'), 'warn')
        return
      }
      try {
        const { filename } = await ctx.invoke('saveImage', svgUrl)
        editingRecordImages.push(filename)
        renderEditRecordThumbs()
        syncEditRecordSaveState()
        pasted++
      } catch (err) {
        setStatus(t('today.imageSaveErr', { msg: err.message }), 'error')
      }
    }
  }
  if (pasted === 0) {
    for (const file of images) {
      await addEditRecordImage(file)
      pasted++
    }
  }
  if (pasted > 0) setStatus(t('today.editImagesPasted', { n: pasted }), 'ok')
}

async function addEditRecordImage(file) {
  if (!file || (!String(file.type || '').startsWith('image/') && !isSvgFile(file))) return
  if (editingRecordImages.length >= 10) {
    setStatus(t('today.maxRecordImages'), 'warn')
    return
  }
  try {
    const rawUrl = await imageFileToDataUrl(file)
    const { filename } = await ctx.invoke('saveImage', rawUrl)
    editingRecordImages.push(filename)
    renderEditRecordThumbs()
    syncEditRecordSaveState()
  } catch (err) {
    setStatus(t('today.imageSaveErr', { msg: err.message }), 'error')
  }
}

async function onEditRecordFilePicked() {
  const input = $('#edit-record-file')
  for (const file of input.files || []) {
    await addEditRecordImage(file)
  }
  input.value = ''
}

function isEditRecordClean() {
  const curContent = String(($('#edit-record-content') && $('#edit-record-content').value) || '').trim()
  const origContent = String((editingRecordObj && editingRecordObj.content) || '').trim()
  if (curContent !== origContent) return false
  if (String(editingRecordCat || '').trim() !== String(editingOriginalCat || '').trim()) return false
  if (String(editingRecordTag || '').trim() !== String(editingOriginalTag || '').trim()) return false
  const origImgs = Array.isArray(editingOriginalImages) ? editingOriginalImages : []
  if (editingRecordImages.length !== origImgs.length) return false
  return editingRecordImages.every((f, idx) => f === origImgs[idx])
}

function onCancelRecordEdit() {
  ctx.closeCatPopover()
  const delBtn = $('#edit-record-delete')
  if (delBtn && delBtn.__twoStepApi) delBtn.__twoStepApi.reset()
  for (const f of editingRecordImages) {
    if (!editingOriginalImages.includes(f)) {
      ctx.invoke('deleteImage', f).catch(() => {})
    }
  }
  editingRecordImages = []
  editingOriginalImages = []
  editingRecordId = null
  editingRecordObj = null
  editingRecordCat = ''
  editingRecordTag = ''
  editingOriginalCat = ''
  editingOriginalTag = ''
  hide('#edit-record-modal')
}

let isSavingRecordEdit = false

async function onSaveRecordEdit() {
  if (isSavingRecordEdit || editingRecordId == null) return
  const content = $('#edit-record-content').value.trim()
  if (!content && editingRecordImages.length === 0) {
    setStatus(t('today.editBodyEmptyWarn'), 'warn')
    return
  }
  ctx.closeCatPopover()
  const savedId = editingRecordId
  const nextCat = String(editingRecordCat || '').trim()
  const nextTag = String(editingRecordTag || '').trim()
  const catChanged = (nextCat !== editingOriginalCat || nextTag !== editingOriginalTag) && Boolean(nextCat)
  const origContent = String((editingRecordObj && editingRecordObj.content) || '').trim()
  const origImgs = Array.isArray(editingOriginalImages) ? editingOriginalImages : []
  const imgsChanged =
    editingRecordImages.length !== origImgs.length ||
    editingRecordImages.some((f, idx) => f !== origImgs[idx])
  const bodyOrImgChanged = content !== origContent || imgsChanged
  isSavingRecordEdit = true
  try {
    let res = null
    // v1.0 (F2)：仅当正文或图片发生实际变更时才调 updateRecordBody(clearAI:true)；
    // 纯改分类/标签只走 updateRecordFull，100% 保活既有 AI 总结与要点；
    // 未修改正文/图片/分类直接点保存时走 clearAI:false，兼顾 AI 保活与纯图片确认保存链路
    if (bodyOrImgChanged) {
      res = await ctx.invoke('updateRecordBody', savedId, {
        content,
        images: editingRecordImages,
        clearAI: true
      })
    } else if (!catChanged) {
      res = await ctx.invoke('updateRecordBody', savedId, {
        content,
        images: editingRecordImages,
        clearAI: false
      })
    }
    if (catChanged) {
      await ctx.invoke('updateRecordFull', savedId, {
        content,
        category: nextCat,
        tag: nextTag,
        images: editingRecordImages
      })
      await ctx.bumpMeta('category', nextCat)
      await ctx.bumpMeta('tag', nextTag)
    }
    const delBtn = $('#edit-record-delete')
    if (delBtn && delBtn.__twoStepApi) delBtn.__twoStepApi.reset()
    hide('#edit-record-modal')
    editingRecordId = null
    editingRecordObj = null
    editingRecordCat = ''
    editingRecordTag = ''
    editingOriginalCat = ''
    editingOriginalTag = ''
    const cleared = res && res.cleared
    await cascadeSyncAfterRecordChange({
      status: cleared && cleared.hadSummary
        ? t('today.editClearedSummary', { n: cleared.points })
        : catChanged && !bodyOrImgChanged
          ? t('today.catUpdatedStatus', {
              label: nextTag ? tCategory(nextCat) + ' · ' + tTag(nextTag) : tCategory(nextCat)
            })
          : t('today.editUpdatedPure'),
      flashRecordId: savedId
    })
  } catch (err) {
    setStatus(t('today.editPointFailed', { msg: err.message }), 'error')
  } finally {
    isSavingRecordEdit = false
  }
}

const deletingRecordIds = new Set()

async function onDeleteRecord(record) {
  const id = Number(record.id)
  if (!Number.isFinite(id) || deletingRecordIds.has(id)) return
  deletingRecordIds.add(id)
  const item = document.querySelector(`#records-list .record-item[data-record-id="${id}"]`)
  if (item) item.remove()

  ctx.dayRecords = ctx.dayRecords.filter((r) => Number(r.id) !== id)
  updateRecordsHeaderCount()

  try {
    try {
      await ctx.invoke('deleteRecord', id)
    } catch (err) {
      await loadDay()
      setStatus(t('common.deleteFailed', { msg: err.message }), 'error')
      return
    }
    pushUndoAction({ type: 'deleteRecord', id, date: record.record_date || ctx.currentDate })

    await cascadeSyncAfterRecordChange({
      status: t('today.deletedOneRecordStatus'),
      silentStreak: true,
      noCountRoll: true,
      deferDerived: true,
      deferPrewarm: true
    })
  } finally {
    deletingRecordIds.delete(id)
  }
}

function applyAppIconToDom(info) {
  const key = String((info && info.key) || '')
  const dataUrl = String((info && info.dataUrl) || '')
  if (!key && !dataUrl) return
  if (dataUrl) {
    for (const el of document.querySelectorAll('[data-appicon]')) {
      if (el.tagName === 'IMG') el.src = dataUrl
      else el.style.setProperty('--app-icon', `url("${dataUrl}")`)
    }
    document.documentElement.style.setProperty('--app-icon', `url("${dataUrl}")`)
  }
  document.documentElement.dataset.appIcon = key
}

function gotoDayFromQuick(date, recordId) {
  const d = String(date || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return
  if (d !== ctx.currentDate) stashAndClearDraftFor(ctx.currentDate)
  ctx.currentDate = d
  const dp = $('#date-picker')
  if (dp) dp.value = d
  ctx.navMod.switchTab('main')
  // v76.39：带 id 时（快捷小抄右键）跳过去后定位高亮该条
  loadDay().then(() => focusRecordCard(recordId))
}

function focusRecordCard(recordId) {
  const id = String(recordId == null ? '' : recordId).trim()
  if (!id || id === 'undefined' || id === 'null') return false
  // v76.43：主列表卡片优先，找不到再退到历史回顾时间线里的同一条 ——
  //   导图连线的右键定位可以在任意页面触发，目标卡片未必在主视图。
  const el =
    document.querySelector(`#records-list .record-item[data-record-id="${id}"]`) ||
    document.querySelector(`.tl-record[data-record-id="${id}"]`)
  if (!el) return false
  el.scrollIntoView({ behavior: 'auto', block: 'center' })
  el.classList.remove('flash-highlight')
  void el.offsetWidth // 强制 reflow：连点同一条也能重播动画
  el.classList.add('flash-highlight')
  // v76.92.2：Apple 原生 Focus Ring 双层呼吸光环（2200ms 双脉冲呼吸后无痕融入卡片边框，内部保持 var(--card-bg) 纯净底色）
  clearTimeout(el.__flashTimer)
  el.__flashTimer = setTimeout(() => el.classList.remove('flash-highlight'), 2200)
  return true
}

async function jumpToRecordFromMindmap(recordId, mode = 'locate') {
  const id = Number(recordId)
  if (!Number.isFinite(id)) return false
  ctx.suppressFsExitReturnToday = true
  try {
    if (ctx.mindmapFullscreen) ctx.toggleMindmapFullscreen(false)
    if (ctx.historyMindmapFullscreen) ctx.toggleHistoryMindmapFullscreen(false)
  } finally {
    ctx.suppressFsExitReturnToday = false
  }
  const editMode = mode === 'edit'

  // 依次从今日记录、昨日回顾缓存（reviewSource）、历史回顾缓存与主进程库表查找记录及所属日期
  let rec = (ctx.dayRecords || []).find((r) => Number(r.id) === id)
  let targetDate = (rec && rec.record_date) || (rec ? ctx.currentDate : '')
  if (!rec && reviewSource && Array.isArray(reviewSource.records)) {
    rec = reviewSource.records.find((r) => Number(r.id) === id)
    if (rec) targetDate = rec.record_date || reviewSource.date || ''
  }
  if (!rec && Array.isArray(ctx.historyRecords)) {
    rec = ctx.historyRecords.find((r) => Number(r.id) === id)
    if (rec) targetDate = rec.record_date || ''
  }
  const needsFullFetch = !rec || !targetDate || !Array.isArray(rec.images) || typeof rec.content !== 'string'
  if (needsFullFetch && window.api && typeof window.api.getRecordById === 'function') {
    try {
      const res = await ctx.invoke('getRecordById', id)
      if (res && res.id) {
        rec = res
        targetDate = res.record_date || targetDate || ''
      }
    } catch {
      /* 忽略兜底查询失败 */
    }
  }

  const historyEl = $('#view-history')
  const mainEl = $('#view-main')
  const inHistory = Boolean(historyEl && !historyEl.classList.contains('hidden'))
  const onMain = Boolean(mainEl && !mainEl.classList.contains('hidden'))
  const inCurrentDayList = Boolean(
    (ctx.dayRecords || []).some((r) => Number(r.id) === id) && (!targetDate || targetDate === ctx.currentDate)
  )

  if (onMain && inCurrentDayList && document.querySelector(`#records-list .record-item[data-record-id="${id}"]`)) {
    if (editMode) {
      focusRecordCard(id)
      await openRecordEdit(rec)
      return true
    }
    return focusRecordCard(id)
  }

  if (!targetDate) return false
  if (!onMain || inHistory) ctx.navMod.switchTab('main')

  if (targetDate !== ctx.currentDate) {
    stashAndClearDraftFor(ctx.currentDate) // 切日期前静默暂存原日草稿与待传附件
    ctx.currentDate = targetDate
    lastRenderedDate = '' // 强制走"切日期"路径：重置输入并按目标日恢复草稿
    syncToday()
    await loadDay()
  } else if (!inCurrentDayList) {
    await loadDay()
  }

  let loadedRec = (ctx.dayRecords || []).find((r) => Number(r.id) === id) || rec
  if (editMode && loadedRec && (!Array.isArray(loadedRec.images) || typeof loadedRec.content !== 'string') && window.api && typeof window.api.getRecordById === 'function') {
    try {
      const fullRec = await ctx.invoke('getRecordById', id)
      if (fullRec && fullRec.id) loadedRec = fullRec
    } catch {
      /* 忽略兜底查询失败 */
    }
  }
  if (editMode) {
    if (!loadedRec) return false
    requestAnimationFrame(() => focusRecordCard(id))
    await openRecordEdit(loadedRec)
    return true
  }
  requestAnimationFrame(() => focusRecordCard(id))
  return true
}

const MIN_LEFT_WIDTH = 372
const MIN_LEFT_WIDTH_NARROW = 356
const MIN_LEFT_WIDTH_EN = 404
const MIN_LEFT_WIDTH_EN_NARROW = 384

function isEnglishUiDoc() {
  return typeof document !== 'undefined' && /^en/i.test(document.documentElement.lang || '')
}

function getMinLeftWidth(layoutWidth) {
  const lw = Number(layoutWidth) || 0
  if (isEnglishUiDoc()) {
    return lw > 0 && lw < 960 ? MIN_LEFT_WIDTH_EN_NARROW : MIN_LEFT_WIDTH_EN
  }
  return lw > 0 && lw < 960 ? MIN_LEFT_WIDTH_NARROW : MIN_LEFT_WIDTH
}

let isDraggingDivider = false

let cancelActiveDividerDrag = null

let clampSplitWidthRef = null
let clampRowSplitRef = null
let resetRowSplitRef = null

function initDividerDrag() {
  const divider = $('#col-divider')
  const leftCol = document.querySelector('.left-col')
  const layout = document.querySelector('#view-main .layout') || document.querySelector('.layout')
  if (!divider || !leftCol) return

  divider.addEventListener('mousedown', (e) => {
    if (e.button !== 0 && e.button !== undefined) return
    flushActiveInlineEdit()
    e.preventDefault()
    isDraggingDivider = true
    divider.classList.add('dragging')
    document.body.classList.add('is-resizing-x')

    const startX = e.clientX
    const startFlex = leftCol.style.flex || ''
    const startWidth = leftCol.getBoundingClientRect().width
    const startCollapsed = Boolean(layout && layout.classList.contains('right-collapsed'))
    const prevUserSelect = document.body.style.userSelect || ''
    document.body.style.userSelect = 'none'

    const shield = document.createElement('div')
    shield.className = 'split-drag-shield'
    document.body.appendChild(shield)

    let lastValidWidth = startWidth
    let currentCollapsed = startCollapsed
    let settled = false

    const cleanup = () => {
      isDraggingDivider = false
      cancelActiveDividerDrag = null
      divider.classList.remove('dragging')
      document.body.classList.remove('is-resizing-x')
      document.body.style.userSelect = prevUserSelect
      if (shield.parentNode) shield.remove()
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', commitDrag)
      window.removeEventListener('blur', commitDrag)
      document.removeEventListener('visibilitychange', onVisCommit)
      window.removeEventListener('pointercancel', commitDrag)
      window.removeEventListener('keydown', onEscCancel, true)
    }

    const onMove = (ev) => {
      if (ev.isTrusted && typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
        commitDrag()
        return
      }
      const layoutRect = layout ? layout.getBoundingClientRect() : { width: window.innerWidth }
      const layoutWidth = Math.max(1, layoutRect.width || window.innerWidth)
      const minLeft = getMinLeftWidth(layoutWidth)
      const newLeftWidth = Math.max(minLeft, startWidth + ev.clientX - startX)
      const ratio = newLeftWidth / layoutWidth
      if (ratio > 0.80) {
        currentCollapsed = true
        if (layout) layout.classList.add('right-collapsed')
      } else {
        currentCollapsed = false
        if (layout) layout.classList.remove('right-collapsed')
        const maxLeft = Math.max(minLeft, layoutWidth - 260)
        const w = Math.min(maxLeft, Math.max(minLeft, newLeftWidth))
        lastValidWidth = w
        leftCol.style.flex = `0 0 ${w}px`
      }
    }

    const commitDrag = () => {
      if (settled) return
      settled = true
      cleanup()
      try {
        if (currentCollapsed) {
          localStorage.setItem('layout_right_collapsed', '1')
        } else {
          localStorage.removeItem('layout_right_collapsed')
          localStorage.setItem('layout_left_width', String(Math.round(lastValidWidth)))
          const lw = Math.max(1, (layout ? layout.getBoundingClientRect().width : window.innerWidth) || window.innerWidth)
          const ratio = Math.min(0.75, Math.max(0.28, lastValidWidth / lw))
          localStorage.setItem('layout_left_ratio', ratio.toFixed(4))
        }
      } catch {}
      if (!currentCollapsed) {
        ctx.refitMindmap($('#mindmap-container')) // 容器变了，导图重新适配
        setTimeout(() => ctx.refitMindmap($('#mindmap-container')), 160)
      }
    }

    const onVisCommit = () => {
      if (document.hidden) commitDrag()
    }

    const onEscCancel = (ev) => {
      if (!isDraggingDivider || ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
      if (settled) return
      settled = true
      cleanup()
      leftCol.style.flex = startFlex
      if (layout) layout.classList.toggle('right-collapsed', startCollapsed)
      try {
        if (startCollapsed) {
          localStorage.setItem('layout_right_collapsed', '1')
        } else {
          localStorage.removeItem('layout_right_collapsed')
        }
      } catch {}
      ctx.refitMindmap($('#mindmap-container'))
    }

    cancelActiveDividerDrag = onEscCancel
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', commitDrag)
    window.addEventListener('blur', commitDrag)
    document.addEventListener('visibilitychange', onVisCommit)
    window.addEventListener('pointercancel', commitDrag)
    window.addEventListener('keydown', onEscCancel, true)
  })

  // 双击分割条（dblclick）：恢复 50:50 对半分屏并补 160ms 重居中
  divider.addEventListener('dblclick', () => {
    if (layout) layout.classList.remove('right-collapsed')
    leftCol.style.flex = ''
    try {
      localStorage.removeItem('layout_right_collapsed')
      localStorage.removeItem('layout_left_width')
      localStorage.removeItem('layout_left_ratio')
    } catch {}
    ctx.refitMindmap($('#mindmap-container'))
    setTimeout(() => ctx.refitMindmap($('#mindmap-container')), 160)
  })

  const clampSplitWidthOnResize = (shouldRefit = false) => {
    try {
      if (layout && layout.classList.contains('right-collapsed')) return
      const savedRatio = Number(localStorage.getItem('layout_left_ratio') || 0)
      const savedPx = Number(localStorage.getItem('layout_left_width') || 0)
      if (!savedRatio && !savedPx) return
      const lw = (layout && layout.getBoundingClientRect().width) || window.innerWidth
      if (!lw || lw <= 0) return
      const minLeft = getMinLeftWidth(lw)
      const maxLeft = Math.max(minLeft, lw - (lw < 960 ? Math.max(240, Math.round(lw * 0.34)) : 260))
      const rawTarget = savedRatio > 0 ? lw * savedRatio : savedPx
      const clamped = Math.round(Math.min(maxLeft, Math.max(minLeft, rawTarget)))
      leftCol.style.flex = `0 0 ${clamped}px`
      if (savedPx > 0 && savedPx < minLeft && clamped >= minLeft) {
        try { localStorage.setItem('layout_left_width', String(clamped)) } catch {}
      }
      if (shouldRefit && $('#view-main') && !$('#view-main').classList.contains('hidden')) {
        ctx.refitMindmap($('#mindmap-container'))
      }
    } catch {}
  }

  clampSplitWidthRef = clampSplitWidthOnResize

  let resizeSplitTimer = null
  window.addEventListener('resize', () => {
    clearTimeout(resizeSplitTimer)
    resizeSplitTimer = setTimeout(() => clampSplitWidthOnResize(true), 60)
  })

  // 恢复上次拖拽的宽度与右栏折叠态（独立 key，互不污染）
  try {
    if (localStorage.getItem('layout_right_collapsed') === '1' && layout) {
      layout.classList.add('right-collapsed')
    } else {
      clampSplitWidthOnResize(false)
    }
  } catch {}
}

function initRowDividerDrag() {
  const leftCol = document.querySelector('#view-main .left-col')
  if (!leftCol) return
  const inputCard = leftCol.querySelector('.input-card')
  const recordsCard = leftCol.querySelector('#records-card')
  if (!inputCard || !recordsCard) return

  let rowDiv = document.getElementById('row-divider')
  if (!rowDiv) {
    rowDiv = document.createElement('div')
    rowDiv.id = 'row-divider'
    rowDiv.className = 'row-divider'
    rowDiv.setAttribute('role', 'separator')
    rowDiv.setAttribute('aria-orientation', 'horizontal')
    recordsCard.insertAdjacentElement('beforebegin', rowDiv)
  }
  leftCol.classList.add('has-row-divider')

  const MIN_INPUT_H = 168
  const MIN_RECORDS_H = 180
  const MIN_ROW_RATIO = 0.22
  const MAX_ROW_RATIO = 0.62
  const ROW_RATIO_KEY = 'layout_input_ratio'

  const getAvailHeight = () => {
    const colRect = leftCol.getBoundingClientRect()
    const divH = rowDiv.getBoundingClientRect().height || 10
    return Math.max(0, (colRect.height || 0) - divH)
  }

  const applyRowRatio = (rawRatio) => {
    const viewMain = document.getElementById('view-main')
    if (viewMain && viewMain.classList.contains('hidden')) return
    const avail = getAvailHeight()
    if (avail <= 0) return
    if (avail < MIN_INPUT_H + MIN_RECORDS_H) {
      leftCol.classList.remove('has-row-split')
      inputCard.style.flex = ''
      syncInputAutoHeight()
      return
    }
    const clampedRatio = Math.min(MAX_ROW_RATIO, Math.max(MIN_ROW_RATIO, rawRatio))
    const maxH = Math.max(MIN_INPUT_H, Math.min(Math.round(avail * MAX_ROW_RATIO), avail - MIN_RECORDS_H))
    const targetH = Math.round(Math.min(maxH, Math.max(MIN_INPUT_H, avail * clampedRatio)))
    leftCol.classList.add('has-row-split')
    inputCard.style.flex = `0 0 ${targetH}px`
    syncInputAutoHeight()
  }

  const resetRowSplitToAuto = ({ clearStorage = true } = {}) => {
    leftCol.classList.remove('has-row-split')
    inputCard.style.flex = ''
    if (clearStorage) {
      try {
        localStorage.removeItem(ROW_RATIO_KEY)
      } catch {}
    }
    syncInputAutoHeight()
  }

  resetRowSplitRef = resetRowSplitToAuto

  const clampRowSplitOnResize = () => {
    try {
      if (window.innerWidth <= 768) return
      if (!leftCol.classList.contains('has-row-split')) {
        syncInputAutoHeight()
        return
      }
      const savedRatio = Number(localStorage.getItem(ROW_RATIO_KEY) || 0)
      if (!savedRatio || !Number.isFinite(savedRatio)) {
        syncInputAutoHeight()
        return
      }
      applyRowRatio(savedRatio)
    } catch {}
  }

  clampRowSplitRef = clampRowSplitOnResize

  rowDiv.addEventListener('mousedown', (e) => {
    if (e.button !== 0 && e.button !== undefined) return
    const avail = getAvailHeight()
    if (avail < MIN_INPUT_H + MIN_RECORDS_H) return
    flushActiveInlineEdit()
    e.preventDefault()

    isDraggingDivider = true
    rowDiv.classList.add('dragging')
    document.body.classList.add('is-resizing-y')
    const startY = e.clientY
    const startH = inputCard.getBoundingClientRect().height
    const startFlex = inputCard.style.flex || ''
    const startHasSplit = leftCol.classList.contains('has-row-split')
    const prevUserSelect = document.body.style.userSelect || ''
    document.body.style.userSelect = 'none'

    const shield = document.createElement('div')
    shield.className = 'split-drag-shield is-row'
    document.body.appendChild(shield)

    let lastValidH = startH
    let moved = false
    let settled = false

    const cleanup = () => {
      isDraggingDivider = false
      cancelActiveDividerDrag = null
      rowDiv.classList.remove('dragging')
      document.body.classList.remove('is-resizing-y')
      document.body.style.userSelect = prevUserSelect
      if (shield.parentNode) shield.remove()
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', commitDrag)
      window.removeEventListener('blur', commitDrag)
      document.removeEventListener('visibilitychange', onVisCommit)
      window.removeEventListener('pointercancel', commitDrag)
      window.removeEventListener('keydown', onEscCancel, true)
    }

    const onMove = (ev) => {
      if (ev.isTrusted && typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
        commitDrag()
        return
      }
      const curAvail = getAvailHeight()
      if (curAvail < MIN_INPUT_H + MIN_RECORDS_H) return
      const maxH = Math.max(MIN_INPUT_H, Math.min(Math.round(curAvail * MAX_ROW_RATIO), curAvail - MIN_RECORDS_H))
      const nextH = Math.round(Math.min(maxH, Math.max(MIN_INPUT_H, startH + ev.clientY - startY)))
      moved = true
      lastValidH = nextH
      leftCol.classList.add('has-row-split')
      inputCard.style.flex = `0 0 ${nextH}px`
      syncInputAutoHeight()
    }

    const commitDrag = () => {
      if (settled) return
      settled = true
      cleanup()
      if (!moved) return
      try {
        const curAvail = Math.max(1, getAvailHeight())
        const ratio = Math.min(MAX_ROW_RATIO, Math.max(MIN_ROW_RATIO, lastValidH / curAvail))
        localStorage.setItem(ROW_RATIO_KEY, ratio.toFixed(4))
      } catch {}
    }

    const onVisCommit = () => {
      if (document.hidden) commitDrag()
    }

    const onEscCancel = (ev) => {
      if (!isDraggingDivider || ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
      if (settled) return
      settled = true
      cleanup()
      inputCard.style.flex = startFlex
      leftCol.classList.toggle('has-row-split', startHasSplit)
    }

    cancelActiveDividerDrag = onEscCancel
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', commitDrag)
    window.addEventListener('blur', commitDrag)
    document.addEventListener('visibilitychange', onVisCommit)
    window.addEventListener('pointercancel', commitDrag)
    window.addEventListener('keydown', onEscCancel, true)
  })

  rowDiv.addEventListener('dblclick', () => {
    resetRowSplitToAuto({ clearStorage: true })
  })

  let rowResizeTimer = null
  window.addEventListener('resize', () => {
    clearTimeout(rowResizeTimer)
    rowResizeTimer = setTimeout(clampRowSplitOnResize, 60)
  })

  // 启动始终默认走按内容自动伸缩（不再自动恢复历史 layout_input_ratio 锁死外框）
  requestAnimationFrame(() => syncInputAutoHeight())
}

const PAST_SIDEBAR_CLOSE_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" />' +
  '<line x1="6" y1="2.25" x2="6" y2="13.75" />' +
  '<path d="M10.75 6.25L8.75 8l2 1.75" />' +
  '</svg>'

const PAST_SIDEBAR_OPEN_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" />' +
  '<line x1="6" y1="2.25" x2="6" y2="13.75" />' +
  '<path d="M9.25 6.25L11.25 8l-2 1.75" />' +
  '</svg>'

const PAST_SIDEBAR_COLLAPSED_KEY = 'studyreview_past_sidebar_collapsed'

let pastSidebarGlobalBound = false

function readPastSidebarCollapsedPref() {
  try {
    return localStorage.getItem(PAST_SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function writePastSidebarCollapsedPref(collapsed) {
  try {
    localStorage.setItem(PAST_SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {}
}

function refreshPastSidebarToggleUI() {
  const btn = document.getElementById('btn-past-sidebar-toggle')
  if (!btn) return
  const viewMain = document.getElementById('view-main')
  const hasRecords = Array.isArray(ctx.dayRecords) && ctx.dayRecords.length > 0
  btn.classList.toggle('hidden', !hasRecords)
  const collapsed = Boolean(viewMain && viewMain.classList.contains('is-sidebar-collapsed'))
  const en = isEnglish()
  const label = collapsed
    ? (en ? 'Show notes' : '展开左侧记录')
    : (en ? 'Hide notes' : '收起左侧记录')
  btn.setAttribute('aria-pressed', collapsed ? 'true' : 'false')
  btn.setAttribute('aria-label', label)
  btn.removeAttribute('title')
  btn.classList.toggle('is-collapsed', collapsed)
  const iconWrap = btn.querySelector('.past-sidebar-toggle-icon')
  const textWrap = btn.querySelector('.past-sidebar-toggle-label')
  if (iconWrap) iconWrap.innerHTML = collapsed ? PAST_SIDEBAR_OPEN_SVG : PAST_SIDEBAR_CLOSE_SVG
  if (textWrap) textWrap.textContent = label
}

function setPastSidebarCollapsed(collapsed, opts = { refit: true, persist: true }) {
  const viewMain = document.getElementById('view-main')
  if (!viewMain) return
  const isPast = viewMain.classList.contains('is-past-day')
  const next = Boolean(collapsed) && isPast
  viewMain.classList.toggle('is-sidebar-collapsed', next)
  if ((!opts || opts.persist !== false) && isPast) {
    writePastSidebarCollapsedPref(next)
  }
  refreshPastSidebarToggleUI()
  if (opts && opts.refit !== false) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        ctx.refitMindmap($('#mindmap-container'))
      })
    })
    setTimeout(() => {
      if ($('#view-main') && !$('#view-main').classList.contains('hidden')) {
        ctx.refitMindmap($('#mindmap-container'))
      }
    }, 150)
  }
}

function ensurePastSidebarToggle() {
  const header = document.querySelector('#mindmap-card > h2.mindmap-header')
  if (header && !document.getElementById('btn-past-sidebar-toggle')) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = 'btn-past-sidebar-toggle'
    btn.className = 'btn-ghost past-sidebar-toggle-btn'
    btn.innerHTML =
      `<span class="past-sidebar-toggle-icon">${PAST_SIDEBAR_CLOSE_SVG}</span>` +
      '<span class="past-sidebar-toggle-label"></span>'
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (e.detail > 0) btn.blur()
      const viewMain = document.getElementById('view-main')
      const collapsed = Boolean(viewMain && viewMain.classList.contains('is-sidebar-collapsed'))
      setPastSidebarCollapsed(!collapsed, { refit: true })
    })
    // 挂载于标题 span 之后（保持 span:first-child 兼容全屏日期胶囊，且不在 .mindmap-header-btns 内保住 2 按钮门禁）
    const titleSpan = header.querySelector(':scope > span:first-child')
    if (titleSpan) titleSpan.insertAdjacentElement('afterend', btn)
    else header.appendChild(btn)
  }

  const inputCard = document.querySelector('#view-main .input-card')
  if (inputCard && !inputCard.dataset.pastFocusBound) {
    inputCard.dataset.pastFocusBound = '1'
    inputCard.addEventListener('focusin', () => {
      const leftCol = document.querySelector('#view-main .left-col')
      if (leftCol) leftCol.classList.add('past-composer-open')
    })
    inputCard.addEventListener('focusout', () => {
      setTimeout(() => syncInputEditingClass(), 0)
    })
  }

  if (!pastSidebarGlobalBound) {
    pastSidebarGlobalBound = true
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return
      const viewMain = document.getElementById('view-main')
      if (!viewMain || viewMain.classList.contains('hidden')) return
      if (!viewMain.classList.contains('is-past-day') || !viewMain.classList.contains('is-sidebar-collapsed')) return
      if (ctx.mindmapFullscreen) return
      const active = document.activeElement
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return
      const hasOverlay = Boolean(
        document.querySelector(
          '#lightbox:not(.hidden), .modal-mask:not(.hidden), .day-drill-mask, .ac-mask, #lock-screen:not(.hidden), #search-results:not(.hidden), .cal-panel:not(.hidden), .dd-menu:not(.hidden), #cat-popover:not(.hidden), #dict-row-menu:not(.hidden), .mm-layout-picker.is-open, .ai-menu-panel.is-open'
        )
      )
      if (hasOverlay) return
      setPastSidebarCollapsed(false, { refit: true })
    })
  }
  refreshPastSidebarToggleUI()
}

let activeThumbDelState = null

let thumbDelOutsideBound = false

function clearThumbDelConfirm(btn) {
  if (!activeThumbDelState) return
  if (btn && activeThumbDelState.btn !== btn) return
  const st = activeThumbDelState
  activeThumbDelState = null
  if (st.timer) clearTimeout(st.timer)
  if (st.btn) {
    st.btn.classList.remove('is-confirming')
    st.btn.innerHTML = icon('x')
  }
}

function armThumbDelConfirm(btn) {
  if (!btn) return
  if (activeThumbDelState && activeThumbDelState.btn !== btn) clearThumbDelConfirm()
  if (!thumbDelOutsideBound) {
    thumbDelOutsideBound = true
    document.addEventListener('click', (ev) => {
      if (!activeThumbDelState) return
      if (ev.target && activeThumbDelState.btn && activeThumbDelState.btn.contains(ev.target)) return
      clearThumbDelConfirm()
    }, true)
  }
  btn.classList.add('is-confirming')
  btn.textContent = isEnglish() ? 'Sure?' : '确认?'
  const timer = setTimeout(() => clearThumbDelConfirm(btn), 2500)
  activeThumbDelState = { btn, timer }
}

function renderOnThisDayModal(records) {
  if (!Array.isArray(records) || records.length === 0) return
  const list = $('#onthisday-list')
  list.innerHTML = ''
  for (const r of records) {
    const raw = String(r.content || r.summary || '').trim()
    if (!raw) continue
    const item = document.createElement('div')
    item.className = 'otd-item'

    const dateEl = document.createElement('div')
    dateEl.className = 'otd-date'
    const d = String(r.record_date || '')
    dateEl.textContent = isEnglish()
      ? d
      : `${d.slice(0, 4)} 年 ${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`

    const textEl = document.createElement('div')
    textEl.className = 'otd-text'
    textEl.textContent = raw.length > 300 ? raw.slice(0, 300) + '…' : raw

    item.appendChild(dateEl)
    item.appendChild(textEl)
    list.appendChild(item)
  }
  if (list.children.length === 0) return
  show('#onthisday-modal')
}

async function executeDeleteDay(date, countHint) {
  const target = date || ctx.currentDate
  const count = countHint != null ? countHint : ctx.dayRecords.length
  if (!count) return
  try {
    await ctx.invoke('deleteDay', target)
    await cascadeSyncAfterRecordChange({
      status: t('today.deletedDayStatus', { date: target, n: count })
    })
  } catch (err) {
    setStatus(t('common.deleteFailed', { msg: err.message }), 'error')
  }
}

async function onDeleteDay(date, countHint) {
  return executeDeleteDay(date, countHint)
}

async function onDeletePoint(pointId, content) {
  const snippet = `${content.slice(0, 40)}${content.length > 40 ? '…' : ''}`
  const ok = await confirmDialog(t('today.confirmDeletePoint', { snippet }))
  if (!ok) return
  try {
    await ctx.invoke('deletePoint', pointId)
    await cascadeSyncAfterRecordChange({ status: t('today.deletedPointStatus') })
  } catch (err) {
    setStatus(t('common.deleteFailed', { msg: err.message }), 'error')
  }
}

  const api = {
    RECORD_FOLD_LINE_LIMIT,
    RECORD_FOLD_VISUAL_LINES,
    applyInputGuide,
    batchCatState,
    batchTargetRecords,
    bindEvents,
    cascadeInvalidateViews,
    cascadeSyncAfterRecordChange,
    clampSplitWidth: (shouldRefit = false) => { if (typeof clampSplitWidthRef === 'function') clampSplitWidthRef(shouldRefit) },
    clampRowSplit: () => { if (typeof clampRowSplitRef === 'function') clampRowSplitRef() },
    syncInputAutoHeight,
    get draftDirty() { return draftDirty },
    set draftDirty(v) { draftDirty = v },
    draftKey,
    get editingRecordCat() { return editingRecordCat },
    set editingRecordCat(v) { editingRecordCat = v },
    get editingRecordTag() { return editingRecordTag },
    set editingRecordTag(v) { editingRecordTag = v },
    executeDeleteDay,
    fileIcon,
    flushActiveInlineEdit,
    flushDraftForRelaunch,
    flushVaultMirror,
    focusRecordCard,
    formatDate,
    gotoDayFromQuick,
    get isBatchSavingCat() { return isBatchSavingCat },
    set isBatchSavingCat(v) { isBatchSavingCat = v },
    get isCommittingCategory() { return isCommittingCategory },
    set isCommittingCategory(v) { isCommittingCategory = v },
    get isSavingRecord() { return isSavingRecord },
    set isSavingRecord(v) { isSavingRecord = v },
    get lastRenderedDate() { return lastRenderedDate },
    set lastRenderedDate(v) { lastRenderedDate = v },
    loadDay,
    get loadDaySeq() { return loadDaySeq },
    set loadDaySeq(v) { loadDaySeq = v },
    markMindmapDirty,
    middleEllipsisFileName,
    get mindmapForceNext() { return mindmapForceNext },
    set mindmapForceNext(v) { mindmapForceNext = v },
    onCancelRecordEdit,
    onSaveRecordEdit,
    openAttachment,
    openClaudeHistoryModal,
    pendingCat,
    get pendingFiles() { return pendingFiles },
    set pendingFiles(v) { pendingFiles = v },
    get pendingImages() { return pendingImages },
    set pendingImages(v) { pendingImages = v },
    purgeUndoForRecordIds,
    pushRecordCatUndo,
    pushUndoAction,
    recordCategoryLabel,
    refreshDayViewsAfterExternalWrite,
    refreshDemoSeedLocale,
    refreshDerivedViews,
    refreshPastSidebarToggleUI,
    renderBatchCatSelect,
    renderBatchTagSelect,
    renderCatStep1,
    renderCatTagSelect,
    renderCurrentDateLabel,
    renderDayViewsWithoutInput,
    renderRecords,
    get reviewSource() { return reviewSource },
    set reviewSource(v) { reviewSource = v },
    stashAndClearDraftFor,
    stashDateDraft,
    syncAllScrollLatestPills,
    syncEditRecordCatPill,
    syncInputEditingClass,
    syncRecordsTitleLocale,
    syncToday,
    get todayReviewDismissed() { return todayReviewDismissed },
    set todayReviewDismissed(v) { todayReviewDismissed = v },
    updateWindowTitle,
    wrapRecordContentFold
  }
  registerActions({
    applyInputGuide: api.applyInputGuide,
    batchTargetRecords: api.batchTargetRecords,
    bindEvents: api.bindEvents,
    cascadeInvalidateViews: api.cascadeInvalidateViews,
    cascadeSyncAfterRecordChange: api.cascadeSyncAfterRecordChange,
    executeDeleteDay: api.executeDeleteDay,
    fileIcon: api.fileIcon,
    flushActiveInlineEdit: api.flushActiveInlineEdit,
    flushDraftForRelaunch: api.flushDraftForRelaunch,
    flushVaultMirror: api.flushVaultMirror,
    focusRecordCard: api.focusRecordCard,
    formatDate: api.formatDate,
    gotoDayFromQuick: api.gotoDayFromQuick,
    loadDay: api.loadDay,
    markMindmapDirty: api.markMindmapDirty,
    middleEllipsisFileName: api.middleEllipsisFileName,
    onCancelRecordEdit: api.onCancelRecordEdit,
    onSaveRecordEdit: api.onSaveRecordEdit,
    openAttachment: api.openAttachment,
    openClaudeHistoryModal: api.openClaudeHistoryModal,
    purgeUndoForRecordIds: api.purgeUndoForRecordIds,
    pushRecordCatUndo: api.pushRecordCatUndo,
    pushUndoAction: api.pushUndoAction,
    recordCategoryLabel: api.recordCategoryLabel,
    refreshDayViewsAfterExternalWrite: api.refreshDayViewsAfterExternalWrite,
    refreshDemoSeedLocale: api.refreshDemoSeedLocale,
    refreshDerivedViews: api.refreshDerivedViews,
    refreshPastSidebarToggleUI: api.refreshPastSidebarToggleUI,
    renderBatchCatSelect: api.renderBatchCatSelect,
    renderBatchTagSelect: api.renderBatchTagSelect,
    renderCatStep1: api.renderCatStep1,
    renderCatTagSelect: api.renderCatTagSelect,
    renderCurrentDateLabel: api.renderCurrentDateLabel,
    renderDayViewsWithoutInput: api.renderDayViewsWithoutInput,
    renderRecords: api.renderRecords,
    stashAndClearDraftFor: api.stashAndClearDraftFor,
    stashDateDraft: api.stashDateDraft,
    syncAllScrollLatestPills: api.syncAllScrollLatestPills,
    syncEditRecordCatPill: api.syncEditRecordCatPill,
    syncInputEditingClass: api.syncInputEditingClass,
    syncRecordsTitleLocale: api.syncRecordsTitleLocale,
    syncToday: api.syncToday,
    updateWindowTitle: api.updateWindowTitle,
    wrapRecordContentFold: api.wrapRecordContentFold
  })
  return api
}
