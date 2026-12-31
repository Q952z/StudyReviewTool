// ============================================================================
// src/renderer/src/main.js —— 渲染层薄入口装配壳（12 模块单向架构，<= 800 行）
// ----------------------------------------------------------------------------
// 依赖方向：main.js -> modules/features/* (10 模块) -> modules/core/* (2 模块)
// 架构不变量：0 循环依赖、0 同级 features/* 互引、0 裸 export let、3 HTML === 3 JS
// ============================================================================
import './api.js'
import { t, formatMonthDayWeekday, formatYearLabel, getLangPref, setRendererLang, onLocaleChange } from './i18n.js'
import { $, setStatus, applyTheme, show } from './modules/core/domUtils.js'
import { isHttpMode, hydrateToken, verifyToken, mobileAuthToken } from './api.js'
import { installJellyToggles } from './micro.js'
import { installUpdateDrift, getUpdateDriftState } from './updateDrift.js'
import { hydrateIcons } from './icons.js'
import { appState, registerAction } from './modules/core/state.js'
import { createAiMenuPortalModule } from './modules/features/aiMenuPortal.js'
import { createNavAndShellModule } from './modules/features/navAndShell.js'
import { createMemoryModule } from './modules/features/memory.js'
import { createDashboardModule } from './modules/features/dashboard.js'
import { createMobileOfflineAndLightboxModule } from './modules/features/mobileOfflineAndLightbox.js'
import { createCategoriesModule } from './modules/features/categories.js'
import { createMindmapBridgeModule } from './modules/features/mindmapBridge.js'
import { createHistoryModule } from './modules/features/history.js'
import { createSettingsModule } from './modules/features/settings.js'
import { createTodayModule } from './modules/features/today.js'

let aiMenuMod = null, navMod = null, memoryMod = null, dashboardMod = null, offlineLbMod = null
let categoriesMod = null, mindmapBridgeMod = null, historyMod = null, settingsMod = null, todayMod = null

let appInfo = null

let currentDate = ''

let dayRecords = []

let editingPointId = null

let recordingShortcut = false

let recordingQuickShortcut = false

async function invoke(method, ...args) {
  const res = await window.api[method](...args)
  if (!res || res.ok === false) {
    const e = new Error((res && res.error) || t('common.unknownError'))
    if (res && res.code) e.code = res.code
    throw e
  }
  return res.data
}

let lastQuickShortcutInfo = null

function refreshPhase1LocaleViews() {
  const summarySuffix = t('common.summaryWord')
  for (const sel of ['#btn-claude .btn-suffix', '#btn-generate .btn-suffix', '#claude-modal-title .btn-suffix']) {
    const el = document.querySelector(sel)
    if (el) el.textContent = summarySuffix
  }
  if (typeof aiMenuMod.refreshAllAiMenuLabels === 'function') aiMenuMod.refreshAllAiMenuLabels()
  if (appInfo && currentDate) {
    const isToday = currentDate === appInfo.today
    const w = ['日', '一', '二', '三', '四', '五', '六'][new Date(currentDate + 'T00:00:00').getDay()]
    todayMod.renderCurrentDateLabel(currentDate, w, isToday)
    const mDateEl = document.getElementById('mobile-date-label')
    if (mDateEl) {
      mDateEl.textContent = formatMonthDayWeekday(currentDate)
    }
    const mtbDate = $('#mtb-date-text')
    if (mtbDate) mtbDate.textContent = formatMonthDayWeekday(todayMod.formatDate(new Date()))
    const tEl = $('#input-card-title')
    if (tEl) tEl.textContent = isToday ? t('today.composerTitle') : t('today.composerTitlePast')
    if (isToday) todayMod.applyInputGuide()
    else {
      const inp = $('#input-text')
      if (inp) inp.placeholder = t('today.guideFallbackPast')
    }
  }
  todayMod.syncRecordsTitleLocale()
  if (Array.isArray(dayRecords) && $('#records-list')) todayMod.renderRecords({ keepScroll: true })
  if (mindmapBridgeMod.lastMindmapReviewDate) mindmapBridgeMod.showReviewBadge(mindmapBridgeMod.lastMindmapReviewDate)
  todayMod.updateWindowTitle({ noRoll: true })

  categoriesMod.renderSaveCategorySelect()
  const saveTagWrap = $('#save-tag-wrap')
  if (saveTagWrap && !saveTagWrap.classList.contains('hidden') && categoriesMod.manualMeta.category) {
    categoriesMod.showSaveTagStep(categoriesMod.tagsOfCategory(categoriesMod.manualMeta.category))
  }
  categoriesMod.syncOpenMetaModalSelects()
  categoriesMod.syncSaveMetaBtnLabel()
  if (categoriesMod.isCatPopoverOpen()) categoriesMod.renderCatPopoverPrimary()

  const batchModal = $('#batch-cat-modal')
  if (batchModal && !batchModal.classList.contains('hidden')) {
    $('#batch-cat-scope').textContent = t('today.batchScopeText', { n: todayMod.batchCatState.count || 0 })
    $('#batch-cat-hint').textContent = todayMod.batchCatState.category ? '' : t('today.batchNeedCatHint') || t('today.batchEmptyHint')
  }

  const lockEl = $('#lock-screen')
  if (lockEl && !lockEl.classList.contains('hidden')) {
    navMod.showLock(navMod.lockMode, navMod.lockContext)
  }

  // Refresh Today mindmap display headings if categories/tags changed language
  if (typeof todayMod.mindmapForceNext !== 'undefined') {
    todayMod.mindmapForceNext = true
    if (typeof mindmapBridgeMod.renderMindmapView === 'function') mindmapBridgeMod.renderMindmapView()
  }
  if (typeof todayMod.clampSplitWidth === 'function') todayMod.clampSplitWidth(true)

  // Refresh History year options, month/week display, sort btn & active view
  const hYear = $('#history-year')
  if (hYear && hYear.options.length) {
    for (const opt of hYear.options) opt.textContent = formatYearLabel(Number(opt.value))
  }
  if ($('#history-month') && typeof historyMod.historyMonthRaw === 'function') {
    const rawM = historyMod.historyMonthRaw()
    if (rawM) historyMod.setHistoryMonth(rawM)
  }
  if ($('#history-week-date') && typeof historyMod.weekAnchorDate === 'function') {
    const rawW = historyMod.weekAnchorDate()
    if (rawW) historyMod.setWeekAnchor(rawW)
  }
  const sortBtn = document.querySelector('#timeline-sort .tl-sort-btn')
  if (sortBtn) {
    const asc = sortBtn.dataset.sort === 'asc'
    const txtEl = sortBtn.querySelector('.tl-sort-text')
    if (txtEl) txtEl.textContent = asc ? t('history.sortOld') : t('history.sortNew')
    sortBtn.setAttribute('aria-label', asc ? t('history.sortAscAria') : t('history.sortDescAria'))
  }
  const histView = $('#view-history')
  if (histView && !histView.classList.contains('hidden')) {
    historyMod.historyRange = historyMod.computeHistoryRange()
    historyMod.renderHistoryTagCloud()
    historyMod.renderHistoryView()
  }

  // Refresh Dashboard year select & charts if visible
  const dYear = $('#dash-year')
  if (dYear && dYear.options.length) {
    for (const opt of dYear.options) opt.textContent = formatYearLabel(Number(opt.value))
  }
  const dashView = $('#view-dashboard')
  if (dashView && !dashView.classList.contains('hidden')) {
    dashboardMod.loadDashboard()
  }

  // Refresh Memory Review view
  const memView = $('#view-memory')
  if (memView && !memView.classList.contains('hidden')) {
    memoryMod.mmRenderTagbar()
    memoryMod.mmResetAside()
    memoryMod.mmSyncFreeUI()
    memoryMod.mmSyncSuspendEntry()
    if (memoryMod.mmQueue.length > 0) memoryMod.mmRenderCard()
    const suspPanel = $('#mm-suspended')
    if (suspPanel && !suspPanel.classList.contains('hidden')) memoryMod.mmRenderSuspendedList()
  }

  mindmapBridgeMod.refreshMindmapLayoutPickersLocale()
  historyMod.refreshHistoryAllModeLocale()
  todayMod.refreshPastSidebarToggleUI()
  if (typeof todayMod.syncAllScrollLatestPills === 'function') todayMod.syncAllScrollLatestPills()

  const settingsEl = $('#settings-modal')
  if (settingsEl && !settingsEl.classList.contains('hidden')) {
    const langSel = $('#lang-select')
    if (langSel) langSel.value = getLangPref()
    const activeTab = (document.querySelector('.settings-tab.active') || {}).dataset?.tab || 'appearance'
    settingsMod.syncFooterForPanel(activeTab)
    settingsMod.refreshDinoToggleLocale()
    settingsMod.refreshSettingsHeaderLocale()
    settingsMod.refreshMemoryHeaderLocale()
    settingsMod.refreshShortcutCheatsheetLocale()
    todayMod.refreshDemoSeedLocale()
    settingsMod.refreshAIModelPanelLocale()
    settingsMod.refreshPasswordSection()
    settingsMod.renderProviderSelectOptions()
    settingsMod.onProviderSelectChange()
    settingsMod.updateShortcutWarning()
    if (lastQuickShortcutInfo) settingsMod.renderQuickShortcutStatus(lastQuickShortcutInfo)
    settingsMod.updateQuickConflictWarning(window.__pendingQuickShortcut || $('#quick-shortcut-input')?.value || '')
    if ($('#dict-cat-list') && $('#dict-tag-list')) categoriesMod.dictRender()
    if (settingsMod.memoryViewMode === 'list') settingsMod.renderMemoryList()
    else if (settingsMod.memoryViewMode === 'detail' && settingsMod.memoryCurrentCard) settingsMod.openMemoryDetail(settingsMod.memoryCurrentCard)
    else if (settingsMod.memoryViewMode === 'edit' && settingsMod.memoryCurrentCard) settingsMod.openMemoryEdit(settingsMod.memoryCurrentCard, settingsMod.memoryEditOrigin)
    const qrRefreshBtn = $('#mobile-qr-refresh')
    if (qrRefreshBtn && qrRefreshBtn.__twoStepApi) qrRefreshBtn.__twoStepApi.syncIdle()
    const trashEmptyBtn = $('#trash-empty-btn')
    if (trashEmptyBtn && trashEmptyBtn.__twoStepApi) trashEmptyBtn.__twoStepApi.syncIdle()
    const delDayBtn = $('#btn-delete-day')
    if (delDayBtn && delDayBtn.__twoStepApi) delDayBtn.__twoStepApi.syncIdle()
    settingsMod.renderTrashVisibleList()
  }
}

async function boot() {
  try {
    // ---- v76.16 手机端静默鉴权（免密秒进，绝不先闪主界面再弹锁）----
    //   ① 先 hydrate：localStorage 丢了就从 IndexedDB 找回（双持久化）
    //   ② 再静默核验 /api/auth/status：
    //        true  → 直接进（99% 的日常场景，用户看不到任何锁）
    //        false → 只在此时才呼出极简解锁界面（首次访问 / PIN 被重置 / 刷过二维码）
    //        null  → 电脑关机或不在同一网络：也让他进（离线暂存），不锁人
    if (isHttpMode) {
      await hydrateToken()
      const authState = await verifyToken()
      if (authState === false) {
        await navMod.waitForMobileUnlock()
      } else if (authState === null && mobileAuthToken()) {
        setStatus(t('common.offlineModeStatus'), 'warn')
      }
    }
    appInfo = await invoke('initApp')
    setRendererLang(appInfo.langPref || 'system', appInfo.systemLocale || (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'))
    if (window.api && typeof window.api.onI18nChanged === 'function') {
      window.api.onI18nChanged((info) => {
        if (info && (info.pref || info.locale)) {
          setRendererLang(info.pref || info.locale, info.systemLocale)
        }
      })
    }
    onLocaleChange(() => refreshPhase1LocaleViews())
    currentDate = appInfo.today

    // ---- 跨午夜守护：每 60s 校准一次「今天」，避免长时间挂机后过 0 点 ----
    // 触发 loadDay 的入口（切今日/打开应用/切回主视图）也会再校准一次，
    // 空输入停在原「今日」时无痛滚动到新的一天；有未保存输入时只更新标题与日期标注，绝不打断编辑。
    if (!window.__midnightGuardInstalled) {
      window.__midnightGuardInstalled = true
      setInterval(() => {
        if (!appInfo) return
        const real = todayMod.formatDate(new Date())
        if (appInfo.today === real) return
        const prevToday = appInfo.today
        appInfo.today = real
        const w = ['日', '一', '二', '三', '四', '五', '六'][new Date(currentDate + 'T00:00:00').getDay()]
        if (currentDate === prevToday) {
          const ta = $('#input-text')
          const hasUnsaved = !!(ta && ta.value.trim()) || todayMod.pendingImages.length > 0 || todayMod.pendingFiles.length > 0 || todayMod.isSavingRecord
          if (!hasUnsaved) {
            currentDate = real
            todayMod.loadDay().catch(() => {})
          } else {
            todayMod.renderCurrentDateLabel(currentDate, w, false)
          }
        } else {
          todayMod.renderCurrentDateLabel(currentDate, w, currentDate === real)
        }
        todayMod.updateWindowTitle().catch(() => {})
        navMod.invalidateHistoryCache()
        if ($('#view-memory') && !$('#view-memory').classList.contains('hidden')) memoryMod.mmRefresh().catch(() => {})
        if ($('#view-history') && !$('#view-history').classList.contains('hidden')) historyMod.loadHistory().catch(() => {})
        const yearChanged = prevToday.slice(0, 4) !== real.slice(0, 4)
        const dashVisible = Boolean($('#view-dashboard') && !$('#view-dashboard').classList.contains('hidden'))
        if (yearChanged) {
          dashboardMod.initDashYearSelect().then(() => {
            if (dashVisible) dashboardMod.loadDashboard().catch(() => {})
          }).catch(() => {})
        } else if (dashVisible) {
          dashboardMod.loadDashboard().catch(() => {})
        }
      }, 60_000)
    }

    // ---- 主题最先应用（在锁屏出现之前，避免闪一下浅色）----
    const initThemePref = await invoke('getSetting', 'theme')
    const rawInitAccent = await invoke('getSetting', 'accent')
    applyTheme(initThemePref, rawInitAccent, false)
    // v1.0：历史残留非法主题色（如已下线的 'green'）启动时静默一次性写回 'purple'
    if (rawInitAccent && !['purple', 'blue', 'orange'].includes(rawInitAccent)) {
      invoke('setSetting', 'accent', 'purple').catch(() => {})
    }
  // v76.29：把当前生效的图标 key 挂到根节点（CSS 可用 / 核验可读）
  try {
    document.documentElement.dataset.appIcon = (await invoke('getSetting', 'app_icon')) || 'purple-gradient'
  } catch { /* 图标设置读不到不影响启动 */ }

    // ---- 启动锁屏：必须在进入主界面前完成（设置密码或验证密码）----
    await navMod.initLock()

    // v1.0 + v1.0：同步数据库持久化的 dict_overlay_v1，并初始化标签与分类候选（确保 OSS 空预设冷启动立即可见库内分类）
    await categoriesMod.syncDictOverlayFromSettings()
    await categoriesMod.refreshSaveTagSuggestions()
    await categoriesMod.refreshCategoryCandidates()
    categoriesMod.renderSaveCategorySelect()

    // 首次启动：显示隐私说明弹窗
    const ack = await invoke('getSetting', 'privacy_ack')
    if (!ack) {
      show('#privacy-modal')
    }

    todayMod.bindEvents()
    aiMenuMod.initStaticAiMenus()
    void aiMenuMod.refreshAiProviderKeyState(true)
    navMod.installTopNavTabReorder()
    try { await window.api?.notifyRendererReady?.() } catch { /* 手机端/旧预加载无此方法时静默忽略 */ }
    // v76.87：果冻开关只装一次（事件代理），动态生成的开关也自动生效
    installJellyToggles()
    // ---- v76.26：版本指纹漂移监听 + 一键安全重启（桌面端专属）----
    //   flushDraft 复用既有 saveDraftNow —— 它是同步写 localStorage，
    //   正好满足「app.exit(0) 之前必须已落盘」的硬要求（见 updateDrift.js 头注释）。
    if (!isHttpMode) {
      installUpdateDrift({
        flushDraft: todayMod.flushDraftForRelaunch,
        toast: (msg, kind) => setStatus(msg, kind)
      })
      // 供核验脚本读取胶囊状态（与方法名同源的显式挂载，不做 monkey-patch）
      window.__updateDriftState = getUpdateDriftState
      window.__flushDraftForRelaunch = todayMod.flushDraftForRelaunch
    }
    await todayMod.loadDay()
    navMod.revealApp() // 首次有意义渲染完成 → 淡出首屏骨架（0 闪烁）
  } catch (err) {
    // 手机端 token 失效（401）：解锁成功后重跑 boot，形成闭环
    if (err && err.code === 'UNAUTHORIZED') {
      navMod.waitForMobileUnlock().then(() => boot())
      return
    }
    setStatus(t('common.initFailed', { msg: err.message }), 'error')
    navMod.revealApp() // 出错也要揭开骨架，否则用户面对一片白
  }
}

// ============================================================================
// 统一装配 10 个业务模块并注册核心跨模块动作（所有顶层声明已初始化，零 TDZ）
// ============================================================================
registerAction('invoke', (...args) => invoke(...args))
const moduleCtx = {
  get NEW_OPTION() { return categoriesMod.NEW_OPTION },
  get NONE_OPTION() { return categoriesMod.NONE_OPTION },
  get RECORD_FOLD_LINE_LIMIT() { return todayMod.RECORD_FOLD_LINE_LIMIT },
  get RECORD_FOLD_VISUAL_LINES() { return todayMod.RECORD_FOLD_VISUAL_LINES },
  get REVIEW_TOPBAR_HIDE_MS() { return memoryMod.REVIEW_TOPBAR_HIDE_MS },
  get abortShortcutRecording() { return settingsMod.abortShortcutRecording },
  get actionClaudeParsed() { return historyMod.actionClaudeParsed }, set actionClaudeParsed(v) { historyMod.actionClaudeParsed = v },
  get aiMenuMod() { return aiMenuMod },
  get appInfo() { return appInfo }, set appInfo(v) { appInfo = v; appState.appInfo = v },
  get applyDictUiSync() { return categoriesMod.applyDictUiSync },
  get batchCatState() { return todayMod.batchCatState },
  get batchTargetRecords() { return todayMod.batchTargetRecords },
  get bindDdCreateHandlers() { return categoriesMod.bindDdCreateHandlers },
  get bindMemorySection() { return settingsMod.bindMemorySection },
  get bindNewInput() { return categoriesMod.bindNewInput },
  get bindTrashToolbar() { return settingsMod.bindTrashToolbar },
  get buildHistoryFiles() { return historyMod.buildHistoryFiles },
  get buildPeriodAggText() { return historyMod.buildPeriodAggText },
  get bumpMeta() { return categoriesMod.bumpMeta },
  get canQuickCloseSettingsModal() { return settingsMod.canQuickCloseSettingsModal },
  get cleanupSettingsModalClose() { return settingsMod.cleanupSettingsModalClose },
  get cascadeInvalidateViews() { return todayMod.cascadeInvalidateViews },
  get cascadeSyncAfterRecordChange() { return todayMod.cascadeSyncAfterRecordChange },
  get catPopPending() { return categoriesMod.catPopPending }, set catPopPending(v) { categoriesMod.catPopPending = v },
  get categoryBaseOrder() { return categoriesMod.categoryBaseOrder }, set categoryBaseOrder(v) { categoriesMod.categoryBaseOrder = v },
  get categoryCandidates() { return categoriesMod.categoryCandidates }, set categoryCandidates(v) { categoriesMod.categoryCandidates = v },
  get clearCategoryFromInput() { return categoriesMod.clearCategoryFromInput },
  get clampSplitWidth() { return todayMod.clampSplitWidth },
  get clampRowSplit() { return todayMod.clampRowSplit },
  get clearDashboardDrillState() { return historyMod.clearDashboardDrillState },
  get clearManualMeta() { return categoriesMod.clearManualMeta },
  get closeAIModelDropdown() { return settingsMod.closeAIModelDropdown },
  get closeActiveAiMenu() { return aiMenuMod.closeActiveAiMenu },
  get closeAllMindmapLayoutMenus() { return mindmapBridgeMod.closeAllMindmapLayoutMenus },
  get closeCatPopover() { return categoriesMod.closeCatPopover },
  get closeDictRowMenu() { return categoriesMod.closeDictRowMenu },
  get closeMmTagDropdown() { return memoryMod.closeMmTagDropdown },
  get closeOpenMask() { return categoriesMod.closeOpenMask },
  get condenseDataPanelNotes() { return categoriesMod.condenseDataPanelNotes },
  get copyPeriodSummaryById() { return historyMod.copyPeriodSummaryById },
  get currentDate() { return currentDate }, set currentDate(v) { currentDate = v; appState.currentDate = v },
  get dashboardDrillState() { return historyMod.dashboardDrillState }, set dashboardDrillState(v) { historyMod.dashboardDrillState = v; appState.dashboardDrillState = v },
  get dashboardMod() { return dashboardMod },
  get dayRecords() { return dayRecords }, set dayRecords(v) { dayRecords = v; appState.dayRecords = v },
  get deletePeriodSummaryById() { return historyMod.deletePeriodSummaryById },
  get devopsTagRank() { return categoriesMod.devopsTagRank },
  get dictAddCategory() { return categoriesMod.dictAddCategory },
  get dictAddTag() { return categoriesMod.dictAddTag },
  get dictBeginAdd() { return categoriesMod.dictBeginAdd },
  get dictRender() { return categoriesMod.dictRender },
  get dismissTodayReview() { return mindmapBridgeMod.dismissTodayReview },
  get draftDirty() { return todayMod.draftDirty }, set draftDirty(v) { todayMod.draftDirty = v; appState.draftDirty = v },
  get draftKey() { return todayMod.draftKey },
  get editingPointId() { return editingPointId }, set editingPointId(v) { editingPointId = v },
  get editingRecordCat() { return todayMod.editingRecordCat }, set editingRecordCat(v) { todayMod.editingRecordCat = v },
  get editingRecordTag() { return todayMod.editingRecordTag }, set editingRecordTag(v) { todayMod.editingRecordTag = v },
  get emptyTrashDirect() { return settingsMod.emptyTrashDirect },
  get ensureDictOverlay() { return categoriesMod.ensureDictOverlay },
  get invalidateHistoryCache() { return navMod.invalidateHistoryCache },
  get ensureHistoryAllModeOption() { return historyMod.ensureHistoryAllModeOption },
  get ensureMindmapLayoutPickers() { return mindmapBridgeMod.ensureMindmapLayoutPickers },
  get ensureMindmapUnderlineJumpCapture() { return mindmapBridgeMod.ensureMindmapUnderlineJumpCapture },
  get enterMemory() { return memoryMod.enterMemory },
  get executeDeleteDay() { return todayMod.executeDeleteDay },
  get expandActiveBranch() { return mindmapBridgeMod.expandActiveBranch },
  get exportMindmapPng() { return mindmapBridgeMod.exportMindmapPng },
  get exportPeriodSummaryById() { return historyMod.exportPeriodSummaryById },
  get fileIcon() { return todayMod.fileIcon },
  get fillStepSelect() { return categoriesMod.fillStepSelect },
  get flushActiveInlineEdit() { return todayMod.flushActiveInlineEdit },
  get flushVaultMirror() { return todayMod.flushVaultMirror },
  get focusRecordCard() { return todayMod.focusRecordCard },
  get formatDate() { return todayMod.formatDate },
  get getMindmapLevelState() { return mindmapBridgeMod.getMindmapLevelState },
  get getPeriodSummaryRecords() { return historyMod.getPeriodSummaryRecords },
  get gotoDayFromQuick() { return todayMod.gotoDayFromQuick },
  get handleMindmapArrowFold() { return mindmapBridgeMod.handleMindmapArrowFold },
  get hasHoverPointer() { return memoryMod.hasHoverPointer }, set hasHoverPointer(v) { memoryMod.hasHoverPointer = v },
  get hideReviewBadge() { return mindmapBridgeMod.hideReviewBadge },
  get hideSaveTagStep() { return categoriesMod.hideSaveTagStep },
  get historyAutoQueryTimer() { return historyMod.historyAutoQueryTimer }, set historyAutoQueryTimer(v) { historyMod.historyAutoQueryTimer = v; appState.historyAutoQueryTimer = v },
  get historyHighlight() { return historyMod.historyHighlight }, set historyHighlight(v) { historyMod.historyHighlight = v; appState.historyHighlight = v },
  get historyMindmapFullscreen() { return mindmapBridgeMod.historyMindmapFullscreen }, set historyMindmapFullscreen(v) { mindmapBridgeMod.historyMindmapFullscreen = v },
  get historyQueried() { return historyMod.historyQueried }, set historyQueried(v) { historyMod.historyQueried = v; appState.historyQueried = v },
  get historyRange() { return historyMod.historyRange }, set historyRange(v) { historyMod.historyRange = v },
  get historyRecords() { return historyMod.historyRecords }, set historyRecords(v) { historyMod.historyRecords = v },
  get historyTagFilter() { return historyMod.historyTagFilter }, set historyTagFilter(v) { historyMod.historyTagFilter = v },
  get historyView() { return historyMod.historyView }, set historyView(v) { historyMod.historyView = v; appState.historyView = v },
  get initDashYearSelect() { return dashboardMod.initDashYearSelect },
  get initHistoryControls() { return historyMod.initHistoryControls },
  get invoke() { return invoke },
  get isBatchSavingCat() { return todayMod.isBatchSavingCat }, set isBatchSavingCat(v) { todayMod.isBatchSavingCat = v },
  get isCatPopoverOpen() { return categoriesMod.isCatPopoverOpen },
  get isCommittingCategory() { return todayMod.isCommittingCategory }, set isCommittingCategory(v) { todayMod.isCommittingCategory = v },
  get isComposerCatPopoverOpen() { return categoriesMod.isComposerCatPopoverOpen },
  get isEditCatInlineEditing() { return categoriesMod.isEditCatInlineEditing },
  get isReviewTopbarLocked() { return memoryMod.isReviewTopbarLocked },
  get isStaticMask() { return categoriesMod.isStaticMask },
  get lastHoverPointerX() { return memoryMod.lastHoverPointerX }, set lastHoverPointerX(v) { memoryMod.lastHoverPointerX = v },
  get lastHoverPointerY() { return memoryMod.lastHoverPointerY }, set lastHoverPointerY(v) { memoryMod.lastHoverPointerY = v },
  get lastLightboxCloseTime() { return memoryMod.lastLightboxCloseTime }, set lastLightboxCloseTime(v) { memoryMod.lastLightboxCloseTime = v },
  get lastQuickShortcutInfo() { return lastQuickShortcutInfo }, set lastQuickShortcutInfo(v) { lastQuickShortcutInfo = v },
  get lastRenderedDate() { return todayMod.lastRenderedDate }, set lastRenderedDate(v) { todayMod.lastRenderedDate = v; appState.lastRenderedDate = v },
  get lastRenderedHistoryView() { return historyMod.lastRenderedHistoryView }, set lastRenderedHistoryView(v) { historyMod.lastRenderedHistoryView = v; appState.lastRenderedHistoryView = v },
  get lastSeenDataVersion() { return historyMod.lastSeenDataVersion }, set lastSeenDataVersion(v) { historyMod.lastSeenDataVersion = v; appState.lastSeenDataVersion = v },
  get lastTagBaseOrder() { return categoriesMod.lastTagBaseOrder }, set lastTagBaseOrder(v) { categoriesMod.lastTagBaseOrder = v },
  get lbCoolingTimer() { return memoryMod.lbCoolingTimer }, set lbCoolingTimer(v) { memoryMod.lbCoolingTimer = v },
  get loadDashboard() { return dashboardMod.loadDashboard },
  get loadDay() { return todayMod.loadDay },
  get loadDaySeq() { return todayMod.loadDaySeq }, set loadDaySeq(v) { todayMod.loadDaySeq = v },
  get loadHistory() { return historyMod.loadHistory },
  get loadQuickDirectCategoryOptions() { return settingsMod.loadQuickDirectCategoryOptions },
  get manualMeta() { return categoriesMod.manualMeta },
  get markMindmapDirty() { return todayMod.markMindmapDirty },
  get memoryMod() { return memoryMod },
  get metaUsage() { return categoriesMod.metaUsage },
  get middleEllipsisFileName() { return todayMod.middleEllipsisFileName },
  get mindmapForceNext() { return todayMod.mindmapForceNext }, set mindmapForceNext(v) { todayMod.mindmapForceNext = v },
  get mindmapFullscreen() { return mindmapBridgeMod.mindmapFullscreen }, set mindmapFullscreen(v) { mindmapBridgeMod.mindmapFullscreen = v },
  get mmQueue() { return memoryMod.mmQueue }, set mmQueue(v) { memoryMod.mmQueue = v },
  get mmIndex() { return memoryMod.mmIndex },
  get mmRenderCard() { return memoryMod.mmRenderCard },
  get monthDisplayOf() { return historyMod.monthDisplayOf },
  get navMod() { return navMod },
  get offlineLbMod() { return offlineLbMod },
  get onActionClaudePreview() { return historyMod.onActionClaudePreview },
  get onActionClaudeSave() { return historyMod.onActionClaudeSave },
  get onBackupExport() { return settingsMod.onBackupExport },
  get onBackupImport() { return settingsMod.onBackupImport },
  get onCancelRecordEdit() { return todayMod.onCancelRecordEdit },
  get onClearVaultPath() { return settingsMod.onClearVaultPath },
  get onCreateCategoryDone() { return categoriesMod.onCreateCategoryDone },
  get onCreateTagDone() { return categoriesMod.onCreateTagDone },
  get onGenerateCurrentPeriodSummary() { return historyMod.onGenerateCurrentPeriodSummary },
  get onGeneratePeriodDeepSeek() { return historyMod.onGeneratePeriodDeepSeek },
  get onHistoryModeChange() { return historyMod.onHistoryModeChange },
  get onPickVaultFolder() { return settingsMod.onPickVaultFolder },
  get onProviderSelectChange() { return settingsMod.onProviderSelectChange },
  get onRefreshMobileQR() { return settingsMod.onRefreshMobileQR },
  get onSaveCategoryPicked() { return categoriesMod.onSaveCategoryPicked },
  get onSaveRecordEdit() { return todayMod.onSaveRecordEdit },
  get onSaveSettings() { return settingsMod.onSaveSettings },
  get onSaveTagPicked() { return categoriesMod.onSaveTagPicked },
  get onToggleSaveMeta() { return categoriesMod.onToggleSaveMeta },
  get onVaultSyncNow() { return settingsMod.onVaultSyncNow },
  get openAttachment() { return todayMod.openAttachment },
  get openBatchCategoryPopover() { return categoriesMod.openBatchCategoryPopover },
  get openClaudeHistoryModal() { return todayMod.openClaudeHistoryModal },
  get openEditModalCategoryPopover() { return categoriesMod.openEditModalCategoryPopover },
  get openLightbox() { return offlineLbMod.openLightbox },
  get openRecordCategoryPopover() { return categoriesMod.openRecordCategoryPopover },
  get openSettingsModal() { return settingsMod.openSettingsModal },
  get pendingCat() { return todayMod.pendingCat },
  get pendingFoldLevel() { return historyMod.pendingFoldLevel }, set pendingFoldLevel(v) { historyMod.pendingFoldLevel = v; appState.pendingFoldLevel = v },
  get periodRangeInSync() { return historyMod.periodRangeInSync }, set periodRangeInSync(v) { historyMod.periodRangeInSync = v },
  get periodTypeText() { return historyMod.periodTypeText },
  get providerList() { return historyMod.providerList }, set providerList(v) { historyMod.providerList = v },
  get purgeUndoForRecordIds() { return todayMod.purgeUndoForRecordIds },
  get pushRecordCatUndo() { return todayMod.pushRecordCatUndo },
  get pushUndoAction() { return todayMod.pushUndoAction },
  get rebuildMindmapFilters() { return mindmapBridgeMod.rebuildMindmapFilters },
  get recordCategoryLabel() { return todayMod.recordCategoryLabel },
  get recordingQuickShortcut() { return recordingQuickShortcut }, set recordingQuickShortcut(v) { recordingQuickShortcut = v },
  get recordingShortcut() { return recordingShortcut }, set recordingShortcut(v) { recordingShortcut = v },
  get refitMindmap() { return mindmapBridgeMod.refitMindmap },
  get refreshCategoryCandidates() { return categoriesMod.refreshCategoryCandidates },
  get refreshDayViewsAfterExternalWrite() { return todayMod.refreshDayViewsAfterExternalWrite },
  get refreshDerivedViews() { return todayMod.refreshDerivedViews },
  get refreshDictState() { return categoriesMod.refreshDictState },
  get refreshMetaUsage() { return categoriesMod.refreshMetaUsage },
  get refreshMobileQR() { return settingsMod.refreshMobileQR },
  get refreshPasswordSection() { return settingsMod.refreshPasswordSection },
  get refreshSaveTagSuggestions() { return categoriesMod.refreshSaveTagSuggestions },
  get renderBatchCatSelect() { return todayMod.renderBatchCatSelect },
  get renderBatchTagSelect() { return todayMod.renderBatchTagSelect },
  get renderCatStep1() { return todayMod.renderCatStep1 },
  get renderCatTagSelect() { return todayMod.renderCatTagSelect },
  get renderDayViewsWithoutInput() { return todayMod.renderDayViewsWithoutInput },
  get renderHistoryTagCloud() { return historyMod.renderHistoryTagCloud },
  get renderHistoryView() { return historyMod.renderHistoryView },
  get renderMemoryList() { return settingsMod.renderMemoryList },
  get renderMindmap() { return mindmapBridgeMod.renderMindmap },
  get renderMindmapView() { return mindmapBridgeMod.renderMindmapView },
  get renderSaveCategorySelect() { return categoriesMod.renderSaveCategorySelect },
  get renderTrash() { return settingsMod.renderTrash },
  get renderVaultMobileCard() { return settingsMod.renderVaultMobileCard },
  get resetHistoryRangeToNow() { return historyMod.resetHistoryRangeToNow },
  get resetMindmap() { return mindmapBridgeMod.resetMindmap },
  get resolveMindmapReview() { return mindmapBridgeMod.resolveMindmapReview },
  get reviewSource() { return todayMod.reviewSource }, set reviewSource(v) { todayMod.reviewSource = v },
  get reviewTopbarHovering() { return memoryMod.reviewTopbarHovering }, set reviewTopbarHovering(v) { memoryMod.reviewTopbarHovering = v },
  get richFragment() { return historyMod.richFragment },
  get scheduleAdjacentMindmapThumbPrewarm() { return mindmapBridgeMod.scheduleAdjacentMindmapThumbPrewarm },
  get scheduleHistoryAutoQuery() { return historyMod.scheduleHistoryAutoQuery },
  get scheduleHistoryMindmapThumbPrewarm() { return mindmapBridgeMod.scheduleHistoryMindmapThumbPrewarm },
  get scheduleMindmapVerify() { return mindmapBridgeMod.scheduleMindmapVerify },
  get scheduleReviewTopbarHide() { return memoryMod.scheduleReviewTopbarHide },
  get setActiveBranchByLabel() { return mindmapBridgeMod.setActiveBranchByLabel },
  get setHistoryMonth() { return historyMod.setHistoryMonth },
  get setMindmapJumpHandler() { return mindmapBridgeMod.setMindmapJumpHandler },
  get setMindmapLevel() { return mindmapBridgeMod.setMindmapLevel },
  get setReviewFocusMode() { return memoryMod.setReviewFocusMode },
  get setWeekAnchor() { return historyMod.setWeekAnchor },
  get shiftMindmapFullscreenDay() { return mindmapBridgeMod.shiftMindmapFullscreenDay },
  get showSaveTagStep() { return categoriesMod.showSaveTagStep },
  get sortOpsRoadmapFirst() { return categoriesMod.sortOpsRoadmapFirst },
  get startQuickShortcutRecord() { return settingsMod.startQuickShortcutRecord },
  get startShortcutRecord() { return settingsMod.startShortcutRecord },
  get stashAndClearDraftFor() { return todayMod.stashAndClearDraftFor },
  get stashDateDraft() { return todayMod.stashDateDraft },
  get suppressFsExitReturnToday() { return mindmapBridgeMod.suppressFsExitReturnToday }, set suppressFsExitReturnToday(v) { mindmapBridgeMod.suppressFsExitReturnToday = v; appState.suppressFsExitReturnToday = v },
  get suppressHistoryAutoLoad() { return historyMod.suppressHistoryAutoLoad }, set suppressHistoryAutoLoad(v) { historyMod.suppressHistoryAutoLoad = v; appState.suppressHistoryAutoLoad = v },
  get switchTab() { return navMod.switchTab },
  get syncAllScrollLatestPills() { return todayMod.syncAllScrollLatestPills },
  get syncEditRecordCatPill() { return todayMod.syncEditRecordCatPill },
  get syncFooterForPanel() { return settingsMod.syncFooterForPanel },
  get syncVaultPathUiState() { return settingsMod.syncVaultPathUiState },
  get syncHistoryMindmapControlsPlacement() { return mindmapBridgeMod.syncHistoryMindmapControlsPlacement },
  get syncInputEditingClass() { return todayMod.syncInputEditingClass },
  get syncReviewTopbarBackdrop() { return memoryMod.syncReviewTopbarBackdrop },
  get syncSaveMetaBtnLabel() { return categoriesMod.syncSaveMetaBtnLabel },
  get syncToday() { return todayMod.syncToday },
  get tagsOfCategory() { return categoriesMod.tagsOfCategory },
  get timelineAsc() { return historyMod.timelineAsc }, set timelineAsc(v) { historyMod.timelineAsc = v },
  get todayReviewDismissed() { return todayMod.todayReviewDismissed }, set todayReviewDismissed(v) { todayMod.todayReviewDismissed = v },
  get toggleHistoryMindmapFullscreen() { return mindmapBridgeMod.toggleHistoryMindmapFullscreen },
  get toggleMindmapFullscreen() { return mindmapBridgeMod.toggleMindmapFullscreen },
  get toggleNewInput() { return categoriesMod.toggleNewInput },
  get updateMindmapFullscreenDatePill() { return mindmapBridgeMod.updateMindmapFullscreenDatePill },
  get updateMindmapLevelUI() { return mindmapBridgeMod.updateMindmapLevelUI },
  get updateShortcutWarning() { return settingsMod.updateShortcutWarning },
  get weekDisplayOf() { return historyMod.weekDisplayOf },
  get wrapRecordContentFold() { return todayMod.wrapRecordContentFold },
  get writeClipboardText() { return historyMod.writeClipboardText }
}
aiMenuMod = createAiMenuPortalModule(moduleCtx)
navMod = createNavAndShellModule(moduleCtx)
memoryMod = createMemoryModule(moduleCtx)
dashboardMod = createDashboardModule(moduleCtx)
offlineLbMod = createMobileOfflineAndLightboxModule(moduleCtx)
categoriesMod = createCategoriesModule(moduleCtx)
mindmapBridgeMod = createMindmapBridgeModule(moduleCtx)
historyMod = createHistoryModule(moduleCtx)
settingsMod = createSettingsModule(moduleCtx)
todayMod = createTodayModule(moduleCtx)
registerAction('redrawThemeCanvases', () => {
  const dash = document.getElementById('view-dashboard')
  if (!dash || dash.classList.contains('hidden')) return
  try { dashboardMod.redrawThemeCanvases() } catch {}
})

hydrateIcons()
categoriesMod.hydrateInfoIcons()
navMod.bindMobileUnlock()
boot()
