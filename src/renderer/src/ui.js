/**
 * v39 现代轻量 UI 组件（零依赖，Apple/Claude 风格）：
 *  1. enhanceSelect —— 把原生 <select> 换成自定义下拉（原生控件保留为数据源与逻辑锚点，
 *     视觉与交互全部由组件接管，现有 change/value 逻辑零改动）。
 *  2. attachDatePicker —— 干掉原生尖角日历，改为圆角卡片日历（day）或月份选择（month）。
 *
 * 设计约定：
 *  - 下拉菜单/日历浮层只在打开时渲染，点击外部 / Esc 关闭。
 *  - 选中项加粗 + ✓；「＋ 新建…」选项（值为 __new__）自动放到底部并用细分割线隔开。
 *  - 不引入任何框架，样式全部在 style.css 的 v39 段落。
 */

import { t, formatYearMonth, formatYearLabel, formatMonthShort, onLocaleChange } from './i18n.js'
import { icon } from './icons.js'

const DD_NEW_VALUE = '__new__'

// ---------------------------------------------------------------------------
// 自定义 Dropdown
// ---------------------------------------------------------------------------

/** 所有已增强的下拉（document 点击关闭时遍历用） */
const ddInstances = []
/** select 元素 → 增强实例（支持 openSelectDropdown 编程展开） */
const ddBySelect = new WeakMap()
/** select → 业务层回调（点「＋ 新建…」原位输入并回车后调用；注册晚于 enhanceSelect 也生效） */
const ddCreateHandlers = new WeakMap()

/**
 * 注册「下拉里原位新建」的业务回调。
 * 回调拿到干净的名字即可，负责写配置字典 / 热同步 / 轻提示；
 * 本模块只保证：浮层不关、输入框原位、提交后自动选中并把值写回原生 select。
 * @param {HTMLSelectElement} select
 * @param {(name: string) => (void | Promise<void>)} fn
 */
export function setSelectCreateHandler(select, fn) {
  if (select) ddCreateHandlers.set(select, fn)
}

/**
 * 把一个原生 <select> 增强为自定义下拉。
 * 原生 select 仍保留在 DOM 内（视觉隐藏），所有既有 value/change 逻辑照常工作。
 * @param {HTMLSelectElement} select
 */
export function enhanceSelect(select) {
  if (!select || select.dataset.ddEnhanced) return
  select.dataset.ddEnhanced = '1'

  const wrap = document.createElement('span')
  wrap.className = 'dd-wrap'
  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'dd-trigger'
  trigger.innerHTML = `<span class="dd-label"></span><span class="dd-arrow" aria-hidden="true">${icon('chevron-down')}</span>`
  // 菜单挂 body + fixed 定位：祖先链上的 overflow 裁剪/滚动容器都影响不到它
  const menu = document.createElement('div')
  menu.className = 'dd-menu hidden'
  if (select.id) menu.dataset.selectId = select.id
  document.body.appendChild(menu)
  wrap.append(trigger)

  // 原生 select 移入 wrap 并视觉隐藏（保留事件与取值能力）
  select.parentNode.insertBefore(wrap, select)
  wrap.appendChild(select)
  select.classList.add('dd-native')

  const label = trigger.querySelector('.dd-label')
  let activeItem = null

  const clearActiveItem = () => {
    for (const el of menu.querySelectorAll('.dd-item.is-active')) {
      el.classList.remove('is-active')
    }
    activeItem = null
  }

  const setActiveItem = (item) => {
    if (!item || item.classList.contains('dd-inline-row')) return
    if (activeItem === item && item.classList.contains('is-active')) return
    clearActiveItem()
    item.classList.add('is-active')
    activeItem = item
  }

  menu.addEventListener('mouseleave', clearActiveItem)

  /** 用当前 options 重建菜单项（打开时/选项变化时调用） */
  const renderMenu = () => {
    menu.innerHTML = ''
    activeItem = null
    const opts = [...select.options]
    // v1.0：弹出下拉列表不再把占位项（value === ''，即「请选择…」）渲染为可点击行；
    //   原生 <select> 里仍保留该空值 option，供未选态让外层 .dd-trigger 显示灰字「请选择…」。
    const normal = opts.filter((o) => o.value !== DD_NEW_VALUE && o.value !== '')
    const newItem = opts.find((o) => o.value === DD_NEW_VALUE)
    for (const o of normal) {
      menu.appendChild(buildItem(o))
    }
    if (newItem) {
      // 「＋ 新建…」用一条极淡分割线隔开，视觉上与普通候选区分
      const divider = document.createElement('div')
      divider.className = 'dd-divider'
      menu.appendChild(divider)
      menu.appendChild(buildItem(newItem, true))
    }
  }

  const buildItem = (option, isNew = false) => {
    const item = document.createElement('div')
    item.className = 'dd-item' + (isNew ? ' dd-item-new' : '')
    const selected = option.value === select.value
    const badge = option.dataset && option.dataset.badge
    if (badge) {
      const badgeState = (option.dataset && option.dataset.badgeState) || 'muted'
      item.innerHTML =
        `<span class="dd-item-text dd-item-has-badge"><span class="dd-item-name"></span><span class="dd-item-badge is-${badgeState}"></span></span>` +
        (selected ? `<span class="dd-check" aria-hidden="true">${icon('check')}</span>` : '')
      item.querySelector('.dd-item-name').textContent = (option.dataset && option.dataset.label) || option.textContent
      item.querySelector('.dd-item-badge').textContent = badge
    } else {
      item.innerHTML =
        `<span class="dd-item-text"></span>` + (selected ? `<span class="dd-check" aria-hidden="true">${icon('check')}</span>` : '')
      item.querySelector('.dd-item-text').textContent = option.textContent
    }
    if (selected) item.classList.add('dd-item-selected')
    // v1.0：零延迟实时追踪悬停/指针移动，立即切换 .is-active 精准框选高亮
    item.addEventListener('mouseenter', () => setActiveItem(item))
    item.addEventListener('mousemove', () => setActiveItem(item))
    item.addEventListener('click', (e) => {
      e.stopPropagation()
      if (isNew) {
        // v76.73 靶点1：不关浮层，直接把这一行变输入框
        clearActiveItem()
        startInlineCreate(item)
        return
      }
      if (select.value !== option.value) {
        select.value = option.value
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }
      // v1.0：无论值是否变化都派发 dd:pick。
      //   背景：原来只在值变化时派发 change，用户「重选当前已选中的标签」时零事件 →
      //   免保存改造后点了同一个标签会毫无反应。仅**新增**一个自定义事件，
      //   不改原有 change 语义，其余使用 enhanceSelect 的下拉框不受影响。
      select.dispatchEvent(new CustomEvent('dd:pick', { detail: { value: option.value } }))
      closeMenu()
      syncTrigger()
    })
    return item
  }

  /**
   * 把「＋ 新建…」那一行原位换成输入框。Enter 提交 → 建项 + 选中 + 关浮层；
   * Esc / 失焦 → 取消（只恢复菜单，不改任何状态）。
   * ⛔ 浮层是 position:fixed 挂在 body 上且已算好 left/top —— 只换内部节点，不动定位。
   */
  let inlineInput = null
  const startInlineCreate = (item) => {
    if (inlineInput) {
      inlineInput.focus()
      return
    }
    const isCat = /cat/i.test(select.id || '')
    item.classList.add('dd-inline-row')
    item.innerHTML = ''
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'dd-inline-input'
    input.maxLength = isCat ? 20 : 30
    input.placeholder = isCat ? t('dict.newCatSelectPlaceholder') : t('dict.newTagSelectPlaceholder')
    item.appendChild(input)
    inlineInput = input
    input.focus()
    let done = false
    const cancel = () => {
      if (done) return
      done = true
      inlineInput = null
      renderMenu()
    }
    const commit = async () => {
      if (done) return
      done = true
      const name = String(input.value || '').trim()
      inlineInput = null
      if (!name) {
        renderMenu()
        return
      }
      await commitCreate(name)
    }
    input.addEventListener('click', (e) => e.stopPropagation())
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Enter') {
        e.preventDefault()
        commit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      }
    })
    // 失焦 = 点击外部 / 点了别的菜单项 → 取消（按任务书口径，只有 Enter 才算提交）
    input.addEventListener('blur', () => setTimeout(cancel, 0))
  }

  /** 提交新建：先交给业务层（写字典 + 热同步 + 轻提示），再保证本 select 有这一项并选中 */
  const commitCreate = async (name) => {
    const handler = ddCreateHandlers.get(select)
    try {
      if (handler) await handler(name)
    } catch {
      /* 业务层失败不阻断选择：至少让用户能选中刚输入的名字 */
    }
    if (![...select.options].some((o) => o.value === name)) {
      const opt = document.createElement('option')
      opt.value = name
      opt.textContent = name
      const newOpt = [...select.options].find((x) => x.value === DD_NEW_VALUE)
      select.insertBefore(opt, newOpt || null)
    }
    select.value = name
    select.dispatchEvent(new Event('change', { bubbles: true }))
    closeMenu()
    syncTrigger()
  }

  /** 触发器文案 = 当前选中项文本；空值时用第一项（占位「请选择…」）的灰色样式 */
  const syncTrigger = () => {
    const opt = select.selectedOptions[0]
    const badge = opt && opt.dataset && opt.dataset.badge
    if (badge) {
      const badgeState = (opt.dataset && opt.dataset.badgeState) || 'muted'
      label.innerHTML = `<span class="dd-trigger-name"></span><span class="dd-item-badge is-${badgeState}"></span>`
      label.querySelector('.dd-trigger-name').textContent = (opt.dataset && opt.dataset.label) || opt.textContent
      label.querySelector('.dd-item-badge').textContent = badge
      label.classList.add('dd-label-has-badge')
    } else {
      label.classList.remove('dd-label-has-badge')
      const text = opt ? opt.textContent : ''
      label.textContent = text || t('common.selectPlaceholder')
    }
    trigger.classList.toggle('dd-placeholder', !select.value)
  }

  const openMenu = (anchorEl) => {
    // 先关掉其它已打开的下拉与日历浮层，保证全站同时只有一个浮层
    closeDatePicker()
    for (const inst of ddInstances) if (inst !== api) inst.close()
    notifyFloatingOpen('dd:' + (select.id || ''))
    try {
      window.dispatchEvent(new CustomEvent('dd:open', { detail: { selectId: select.id || '' } }))
    } catch {
      /* ignore */
    }
    renderMenu()
    syncTrigger()
    menu.classList.remove('hidden')
    trigger.classList.add('dd-open')
    // 定位：触发器（或自定义锚点）正下方左对齐；超出右缘则右对齐；下方放不下则向上翻
    // ⛔ v76.45：**同步量宽定位**（同 openPanel 的理由）。包在 requestAnimationFrame 里时，
    //   窗口被遮挡 / 最小化 / 后台会让 rAF 被节流甚至不触发 → 菜单永久停在
    //   visibility:hidden 且 left/top 未赋值，表现就是"点了没菜单"。
    //   读一次 offsetWidth/offsetHeight 会强制同步布局，本来就不需要等下一帧。
    const anchor = anchorEl && typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl : trigger
    const r = anchor.getBoundingClientRect()
    if (!r || (r.width === 0 && r.height === 0)) {
      closeMenu()
      return
    }
    menu.style.visibility = 'hidden'
    menu.style.maxHeight = ''
    menu.style.overflowY = ''
    if (r.width >= 140) menu.style.minWidth = Math.round(r.width) + 'px'
    else menu.style.minWidth = ''
    const mw = menu.offsetWidth || 160
    const mh = menu.offsetHeight || 0
    let left = r.left
    if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8)
    // v1.0 (B8)：上下空间双向评估 + 高度不足时动态 maxHeight/overflowY 钳制，避免「＋ 新建…」被底边截断
    const spaceBelow = Math.max(0, window.innerHeight - r.bottom - 14)
    const spaceAbove = Math.max(0, r.top - 14)
    let top = r.bottom + 6
    if (mh > spaceBelow) {
      if (spaceAbove >= spaceBelow) {
        const avail = Math.max(120, spaceAbove - 2)
        if (mh > avail) {
          menu.style.maxHeight = `${avail}px`
          menu.style.overflowY = 'auto'
        }
        const actualH = Math.min(mh, avail)
        top = Math.max(8, r.top - actualH - 6)
      } else {
        const avail = Math.max(120, spaceBelow - 2)
        if (mh > avail) {
          menu.style.maxHeight = `${avail}px`
          menu.style.overflowY = 'auto'
        }
        const actualH = Math.min(mh, avail)
        top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - actualH - 8))
      }
    }
    menu.style.left = left + 'px'
    menu.style.top = top + 'px'
    menu.style.visibility = ''
    menu.scrollTop = 0
    try {
      trigger.focus({ preventScroll: true })
    } catch {
      /* ignore focus error */
    }
  }
  const closeMenu = () => {
    clearActiveItem()
    menu.classList.add('hidden')
    trigger.classList.remove('dd-open')
  }

  const moveActiveByKey = (delta) => {
    const items = [...menu.querySelectorAll('.dd-item:not(.dd-inline-row)')]
    if (!items.length) return
    let idx = activeItem ? items.indexOf(activeItem) : items.findIndex((el) => el.classList.contains('dd-item-selected'))
    if (idx < 0) idx = delta > 0 ? 0 : items.length - 1
    else idx = (idx + delta + items.length) % items.length
    setActiveItem(items[idx])
    items[idx].scrollIntoView({ block: 'nearest' })
  }

  trigger.addEventListener('keydown', (e) => {
    if (inlineInput) return
    const isClosed = menu.classList.contains('hidden')
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (isClosed) openMenu()
      moveActiveByKey(e.key === 'ArrowDown' ? 1 : -1)
    } else if (e.key === 'Enter' && !isClosed && activeItem) {
      e.preventDefault()
      activeItem.click()
    }
  })

  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    menu.classList.contains('hidden') ? openMenu() : closeMenu()
  })

  // 选项被外部代码重建（fillStepSelect 等）→ 同步触发器文案
  const mo = new MutationObserver(() => syncTrigger())
  mo.observe(select, { childList: true, subtree: true })
  // 代码直接写 select.value（如 onCreateCatDone）→ 拦截 setter 同步文案
  try {
    const proto = Object.getPrototypeOf(select)
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && desc.set) {
      Object.defineProperty(select, 'value', {
        configurable: true,
        get() {
          return desc.get.call(select)
        },
        set(v) {
          desc.set.call(select, v)
          syncTrigger()
        }
      })
    }
  } catch {
    // 拦截失败不影响功能：文案在下一次交互时会同步
  }
  select.addEventListener('change', syncTrigger)

  const api = { close: closeMenu, sync: syncTrigger, open: openMenu, isOpen: () => !menu.classList.contains('hidden'), menu }
  ddInstances.push(api)
  ddBySelect.set(select, api)
  syncTrigger()
  return api
}

/** v1.0：编程展开已增强的下拉菜单（支持传入自定义锚点元素） */
export function openSelectDropdown(selectEl, anchorEl) {
  const inst = selectEl && ddBySelect.get(selectEl)
  if (inst && typeof inst.open === 'function') inst.open(anchorEl)
}

/** 关闭所有打开中的下拉（点击外部 / Esc 时调用） */
export function closeAllDropdowns() {
  for (const inst of ddInstances) inst.close()
}

/** 统一广播「某浮层即将展开」，用于全站各模块（下拉/日历/AI菜单/布局/分类/复习标签/模型列表）双向互斥 */
export function notifyFloatingOpen(source = '') {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new CustomEvent('ui:floating-open', { detail: { source: String(source || '') } }))
  } catch {
    /* ignore */
  }
}

/** 统一关闭 ui.js 托管的全部下拉与日历浮层 */
export function closeUiFloating() {
  closeAllDropdowns()
  closeDatePicker()
}

onLocaleChange(() => {
  for (const inst of ddInstances) {
    if (inst && typeof inst.sync === 'function') inst.sync()
  }
})

// ---------------------------------------------------------------------------
// 日历 / 月份选择器
// ---------------------------------------------------------------------------

const WEEKDAY_KEYS = ['common.wkMon', 'common.wkTue', 'common.wkWed', 'common.wkThu', 'common.wkFri', 'common.wkSat', 'common.wkSun'] // 周一起始，与热力图算法一致
let openCalPanel = null // 全局同时只开一个日历浮层

// ---------------------------------------------------------------------------
// v50：日历「有复盘」打卡标记
//   markedDates provider（main.js 传入）按年拉取有记录的日期集合，模块级缓存共享；
//   首次打开某年面板时异步加载，到达后就地重渲染补上标记，失败静默不影响日历本职。
// ---------------------------------------------------------------------------
const calMarkCache = new Map() // year -> Set('YYYY-MM-DD') | null（null = 加载中占位）

async function loadCalMarks(year, provider) {
  if (!provider || calMarkCache.has(year)) return calMarkCache.get(year)
  calMarkCache.set(year, null) // 占位：同一年并发请求只发一次
  try {
    const set = (await provider(year)) || new Set()
    calMarkCache.set(year, set)
    return set
  } catch {
    calMarkCache.delete(year) // 失败清占位，下次打开重试
    return null
  }
}

/** v50：复盘记录发生增删后由 main.js 调用 —— 清空标记缓存，下次打开日历自动重拉 */
export function invalidateCalMarks() {
  calMarkCache.clear()
}

/**
 * 给日期/月份输入框挂上自定义选择面板，干掉原生日历弹窗。
 * 输入框改为只读文本框（值格式不变 YYYY-MM-DD / YYYY-MM），点击弹出圆角卡片面板。
 * @param {HTMLInputElement} input 值容器（type 会被改成 text 以杜绝原生弹窗）
 * @param {{mode?:'day'|'month', trigger?:HTMLElement, onChange?:Function}} opts
 */
export function attachDatePicker(input, opts = {}) {
  if (!input || input.dataset.calEnhanced) return
  input.dataset.calEnhanced = '1'
  const mode = opts.mode === 'month' ? 'month' : 'day'
  const trigger = opts.trigger || input

  /**
   * v76.7：可选 —— 把「内部原始值」格式化成输入框的**显示文本**。
   * 典型用例 = 历史回顾「按周」：内部锚点仍是单日（供 computeHistoryRange 解析），
   * 但用户看到的是整周区间「2026-09-07 ~ 2026-09-13」。
   * 约定：消费方要知道"选的是哪天"时，从显示文本里取第一个 YYYY-MM-DD 即可
   * （见 main.js 的 weekAnchorDate()），所以格式化只允许在**前面**加内容、不改变首个日期。
   * 缺省（未传）时行为与旧版完全一致：显示值 === 原始值。
   */
  const formatDisplay = (v) => {
    if (typeof opts.displayValue !== 'function') return v
    try {
      return String(opts.displayValue(v) ?? v)
    } catch {
      return v
    }
  }

  // 杜绝原生弹窗：换成纯文本只读框（值格式与 change 事件完全兼容）
  input.type = 'text'
  input.readOnly = true
  input.classList.add('cal-input')

  const panel = document.createElement('div')
  panel.className = 'cal-panel hidden'
  document.body.appendChild(panel)

  // v40 修复「点翻月箭头面板被误关」：renderPanel() 用 innerHTML='' 整体重建面板内容，
  // 点击箭头后旧 target 瞬间脱离 DOM，document 上的 click 关闭监听里
  // target.closest('.cal-panel') 返回 null → 被误判为「点击面板外部」而关闭。
  // 根治：面板内部所有 click/mousedown 一律不冒泡到 document。
  panel.addEventListener('click', (e) => e.stopPropagation())
  panel.addEventListener('mousedown', (e) => e.stopPropagation())

  let view = { y: 0, m: 0 } // 面板正在浏览的年月（day 模式用 m；month 模式只用 y）

  const currentValue = () => String(input.value || '').trim()

  /**
   * v76.84：**原始值**读取器。
   * 引入 displayValue 之后，输入框里显示的可能只是「10-19 ~ 10-25」或「10月」——
   * 这些文本仍能被人读懂，但已经丢了年份，没法再当日期解析。
   * 所以 commit 时把未格式化的 value 同时写进 dataset.rawValue，
   * 面板定位（openPanel）、选中态（renderPanel）、外部反解全部读这个。
   */
  const rawValue = () => String(input.dataset.rawValue || input.value || '').trim()

  // 初次挂载：把已有值记进 dataset.rawValue（外部可能已把 .value 写成区间文本）
  if (input.value && !input.dataset.rawValue) {
    const m0 = String(input.value).match(/\d{4}-\d{2}-\d{2}|\d{4}-\d{2}/)
    if (m0) input.dataset.rawValue = m0[0]
  }

  const openPanel = () => {
    closeAllDropdowns()
    if (openCalPanel && openCalPanel !== api) openCalPanel.close()
    notifyFloatingOpen('cal:' + (input.id || ''))
    // 浏览起点：当前值，无值则今天。
    // day 模式取显示文本里的首个日期 —— 区间显示「A ~ B」时锚点 = A，切片 (0,4)/(5,7) 仍成立
    const now = new Date()
    const v = mode === 'day' ? firstDateOf(rawValue()) : rawValue().slice(0, 7)
    if (/^\d{4}-\d{2}/.test(v)) {
      view = { y: Number(v.slice(0, 4)), m: Number(v.slice(5, 7)) - 1 }
    } else {
      view = { y: now.getFullYear(), m: now.getMonth() }
    }
    renderPanel()
    // 定位：触发器正下方，超出右缘则右对齐
    panel.classList.remove('hidden')
    const r = trigger.getBoundingClientRect()
    if (!r || (r.width === 0 && r.height === 0)) {
      closePanel()
      return
    }
    // ⛔ v76.45：**同步量宽定位**，不要包回 requestAnimationFrame。
    //   实测（运行时探针）：窗口被遮挡 / 最小化 / 后台时 rAF 会被节流甚至完全不触发，
    //   定位回调不跑 → 面板永久停在 visibility:hidden + left/top 未赋值（0,0），
    //   用户看到的就是"点了没反应"。读一次 offsetWidth 会强制同步布局，
    //   拿到的就是真实宽度，根本不需要等下一帧。
    panel.style.visibility = 'hidden'
    const pw = panel.offsetWidth || 240
    const ph = panel.offsetHeight || 290
    let left = r.left
    if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8)
    // v1.0 (B8)：日历面板同步垂直翻转与视口边界钳制，避免窗口偏矮时底部日期与「今天」被裁切
    const spaceBelow = Math.max(0, window.innerHeight - r.bottom - 14)
    const spaceAbove = Math.max(0, r.top - 14)
    let top = r.bottom + 6
    if (ph > spaceBelow && spaceAbove >= Math.min(ph, spaceBelow)) {
      top = r.top - ph - 6
    }
    top = Math.max(8, Math.min(top, Math.max(8, window.innerHeight - ph - 8)))
    panel.style.left = left + 'px'
    panel.style.top = top + 'px'
    panel.style.visibility = ''
    input.classList.add('cal-open')
    if (trigger && trigger !== input) trigger.classList.add('cal-open')
    openCalPanel = api
  }
  const closePanel = () => {
    panel.classList.add('hidden')
    input.classList.remove('cal-open')
    if (trigger && trigger !== input) trigger.classList.remove('cal-open')
    if (openCalPanel === api) openCalPanel = null
  }

  const commit = (value) => {
    // 写入的是「显示值」（可能被 displayValue 格式化过），原始值经 change 事件与
    // onChange 回调外传；消费方按需从显示值里取首个日期（见 formatDisplay 注释）
    // v76.84：显示值给人看，原始值给代码算 —— 两者同时写，杜绝"显示变了范围算错"
    input.dataset.rawValue = String(value == null ? '' : value)
    input.value = formatDisplay(value)
    closePanel()
    input.dispatchEvent(new Event('change', { bubbles: true }))
    if (opts.onChange) opts.onChange(value)
  }

  const renderPanel = () => {
    panel.innerHTML = ''
    const now = new Date()
    const todayStr = formatDate(now)
    // 选中态基准：day 模式取显示文本里的首个日期（区间「A ~ B」时取 A）；
    // month 模式的显示值就是 YYYY-MM，直接用
    const cur = mode === 'day' ? firstDateOf(rawValue()) : rawValue().slice(0, 7)

    if (mode === 'day') {
      // ---- 头部：‹ 2026年9月 › ----
      const head = document.createElement('div')
      head.className = 'cal-head'
      head.innerHTML =
        '<button type="button" class="cal-nav" data-nav="-1">‹</button>' +
        `<span class="cal-title">${formatYearMonth(view.y, view.m + 1)}</span>` +
        '<button type="button" class="cal-nav" data-nav="1">›</button>'
      // 翻月箭头：preventDefault+stopPropagation 双保险，仅更新内部状态，面板保持原位
      head.querySelector('[data-nav="-1"]').addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        view.m -= 1
        if (view.m < 0) { view.m = 11; view.y -= 1 }
        renderPanel()
      })
      head.querySelector('[data-nav="1"]').addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        view.m += 1
        if (view.m > 11) { view.m = 0; view.y += 1 }
        renderPanel()
      })
      panel.appendChild(head)

      // ---- 星期表头（浅灰）----
      const weekRow = document.createElement('div')
      weekRow.className = 'cal-weekrow'
      for (const wkKey of WEEKDAY_KEYS) {
        const c = document.createElement('span')
        c.textContent = t(wkKey)
        weekRow.appendChild(c)
      }
      panel.appendChild(weekRow)

      // ---- 日期网格：周一起始，前置空位补齐 ----
      const first = new Date(view.y, view.m, 1)
      const lead = (first.getDay() + 6) % 7 // (getDay()+6)%7 = 周一为 0
      const daysInMonth = new Date(view.y, view.m + 1, 0).getDate()
      const marks = calMarkCache.get(view.y) // v50：该年有复盘记录的日期集合（可能尚未加载）
      const grid = document.createElement('div')
      grid.className = 'cal-grid'
      for (let i = 0; i < lead; i++) grid.appendChild(document.createElement('span'))
      for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = formatDate(new Date(view.y, view.m, d))
        const cell = document.createElement('button')
        cell.type = 'button'
        cell.className = 'cal-day'
        cell.textContent = String(d)
        if (marks && marks.has(dateStr)) cell.classList.add('cal-has-record')
        if (dateStr === todayStr) cell.classList.add('cal-today')
        if (dateStr === cur) cell.classList.add('cal-selected')
        cell.addEventListener('click', () => commit(dateStr))
        grid.appendChild(cell)
      }
      panel.appendChild(grid)

      // v50：标记数据未就绪时后台拉取，到达后面板仍开着且同年份 → 就地重渲染补上
      if (!marks && opts.markedDates) {
        const reqYear = view.y
        loadCalMarks(reqYear, opts.markedDates).then((set) => {
          if (set && set.size > 0 && calMarkCache.has(reqYear) && view.y === reqYear && !panel.classList.contains('hidden') && mode === 'day') {
            renderPanel()
          }
        })
      }

      // ---- 底部快捷键：极简文字链接 ----
      const foot = document.createElement('div')
      foot.className = 'cal-foot'
      const todayLink = document.createElement('button')
      todayLink.type = 'button'
      todayLink.className = 'cal-today-link'
      todayLink.textContent = t('common.today')
      todayLink.addEventListener('click', () => commit(todayStr))
      foot.appendChild(todayLink)
      panel.appendChild(foot)
    } else {
      // ---- 月份模式：‹ 2026年 › + 12 个月格 ----
      const head = document.createElement('div')
      head.className = 'cal-head'
      head.innerHTML =
        '<button type="button" class="cal-nav" data-nav="-1">‹</button>' +
        `<span class="cal-title">${formatYearLabel(view.y)}</span>` +
        '<button type="button" class="cal-nav" data-nav="1">›</button>'
      // 翻年箭头：同上，双保险阻止冒泡与默认行为
      head.querySelector('[data-nav="-1"]').addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        view.y -= 1
        renderPanel()
      })
      head.querySelector('[data-nav="1"]').addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        view.y += 1
        renderPanel()
      })
      panel.appendChild(head)

      const grid = document.createElement('div')
      grid.className = 'cal-grid cal-grid-month'
      for (let m = 0; m < 12; m++) {
        const value = `${view.y}-${String(m + 1).padStart(2, '0')}`
        const cell = document.createElement('button')
        cell.type = 'button'
        cell.className = 'cal-day cal-month-cell'
        cell.textContent = formatMonthShort(m + 1)
        if (value === `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`) {
          cell.classList.add('cal-today')
        }
        if (value === cur) cell.classList.add('cal-selected')
        cell.addEventListener('click', () => commit(value))
        grid.appendChild(cell)
      }
      panel.appendChild(grid)

      const foot = document.createElement('div')
      foot.className = 'cal-foot'
      const thisMonth = document.createElement('button')
      thisMonth.type = 'button'
      thisMonth.className = 'cal-today-link'
      thisMonth.textContent = t('common.thisMonth')
      thisMonth.addEventListener('click', () => {
        commit(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`)
      })
      foot.appendChild(thisMonth)
      panel.appendChild(foot)
    }
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.detail > 0 && trigger === input) input.blur()
    panel.classList.contains('hidden') ? openPanel() : closePanel()
  })

  // v76.43：把 open 也暴露出去 —— 「跨天迁移」要在任意元素（大标题 / 单条记录的时间胶囊）
  // 上呼出日期面板，触发点与面板都不止一个，靠 trigger 的 click 监听自动打开并不成立，
  // 只能由调用方按需显式打开（见 main.js 的 pickMoveDate）。
  const api = { close: closePanel, open: openPanel }
  return api
}

/** 关闭打开中的日历面板（点击外部 / Esc 时调用） */
export function closeDatePicker() {
  if (openCalPanel) openCalPanel.close()
}

function formatDate(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 取显示文本里的**第一个** YYYY-MM-DD。
 * v76.7：周模式输入框显示的是整周区间「YYYY-MM-DD ~ YYYY-MM-DD」，
 * 锚点日就是区间里的第一天 —— 面板的「选中态高亮」与「打开时的浏览起点」都按它算，
 * 否则区间文本与任何格子都不相等，会出现"明明选了却一个格子都没高亮"。
 */
function firstDateOf(v) {
  const m = String(v || '').match(/\d{4}-\d{2}-\d{2}/)
  return m ? m[0] : ''
}

// ---------------------------------------------------------------------------
// Apple / macOS 风格确认弹窗（v40：彻底替代原生 window.confirm）
// ---------------------------------------------------------------------------

/**
 * 轻量异步确认弹窗，返回 Promise<boolean>（true=确认，false=取消）。
 * 毛玻璃全屏遮罩 + 居中白色圆角卡片；Esc / 点击遮罩 = 取消并平滑淡出。
 * @param {{title?:string, message?:string, confirmText?:string, cancelText?:string, isDanger?:boolean}} opts
 */
export function showConfirmDialog(opts = {}) {
  const {
    title = t('dialog.confirmTitle'),
    message = '',
    confirmText = t('common.confirm'),
    cancelText = t('common.cancel'),
    isDanger = false
  } = opts

  return new Promise((resolve) => {
    const mask = document.createElement('div')
    mask.className = 'apple-confirm-mask'
    mask.innerHTML =
      '<div class="apple-confirm-card" role="alertdialog" aria-modal="true">' +
      '  <div class="apple-confirm-title"></div>' +
      '  <div class="apple-confirm-msg"></div>' +
      '  <div class="apple-confirm-btns">' +
      '    <button type="button" class="apple-confirm-btn ac-cancel"></button>' +
      '    <button type="button" class="apple-confirm-btn ac-ok"></button>' +
      '  </div>' +
      '</div>'
    mask.querySelector('.apple-confirm-title').textContent = title
    mask.querySelector('.apple-confirm-msg').textContent = message
    const btnCancel = mask.querySelector('.ac-cancel')
    const btnOk = mask.querySelector('.ac-ok')
    btnCancel.textContent = cancelText
    btnOk.textContent = confirmText
    if (isDanger) btnOk.classList.add('ac-danger')

    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      document.removeEventListener('keydown', onKey, true)
      // 平滑淡出后再移除 DOM
      mask.classList.add('ac-closing')
      setTimeout(() => mask.remove(), 170)
      resolve(result)
    }
    // 捕获阶段拦截 Esc：弹窗打开期间优先级最高，阻止其它 Esc 逻辑（关浮层/退全屏）同时响应
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        finish(false)
      }
    }

    btnCancel.addEventListener('click', () => finish(false))
    btnOk.addEventListener('click', () => finish(true))
    // 只有点在遮罩本身（而非卡片）才算外部点击
    mask.addEventListener('click', (e) => {
      if (e.target === mask) finish(false)
    })
    document.addEventListener('keydown', onKey, true)

    document.body.appendChild(mask)
    // v76.45：ac-open 负责淡入。原来只靠 rAF —— 窗口被遮挡 / 后台时 rAF 不跑，
    // 类名加不上，弹窗就永远停在初始透明态（"点了确认没反应"）。
    // 补一条 setTimeout 兜底，保证类名一定会被加上（重复加无副作用）。
    requestAnimationFrame(() => mask.classList.add('ac-open'))
    setTimeout(() => mask.classList.add('ac-open'), 60)
    // 焦点给「取消」：连按 Enter 也不会误触发危险操作
    btnCancel.focus()
  })
}

// ---------------------------------------------------------------------------
// 全局关闭行为：点击组件外部 / 按 Esc 收起一切浮层
// ---------------------------------------------------------------------------

if (typeof document !== 'undefined') {
  window.addEventListener('ui:floating-open', (e) => {
    const src = String((e && e.detail && e.detail.source) || '')
    if (!src.startsWith('dd:')) closeAllDropdowns()
    if (!src.startsWith('cal:')) closeDatePicker()
  })
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dd-wrap') && !e.target.closest('.dd-menu')) closeAllDropdowns()
    if (!e.target.closest('.cal-panel') && !e.target.closest('.cal-input')) closeDatePicker()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    const hadOpen = Boolean(document.querySelector('.dd-menu:not(.hidden), .cal-panel:not(.hidden)'))
    closeAllDropdowns()
    closeDatePicker()
    // v1.0：自动串联展开下拉的分类弹窗（#edit-category-modal / #batch-cat-modal），
    //   单次 Esc 应一并关掉下拉与弹窗（行内新建输入框已在 input.keydown stopPropagation，不受影响）
    const inAutoChainModal = Boolean(document.querySelector('#edit-category-modal:not(.hidden), #batch-cat-modal:not(.hidden)'))
    if (hadOpen && !inAutoChainModal) e.stopImmediatePropagation()
  })
}
