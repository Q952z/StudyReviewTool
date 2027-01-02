// ============================================================================
// preload/index.js —— 安全桥梁（预加载脚本）
// ----------------------------------------------------------------------------
// Electron 的安全模型：界面进程（renderer）默认碰不到 Node、文件系统这些
// 敏感能力。preload 运行在两者之间，用 contextBridge 把主进程的功能
// 以"白名单方法"的形式暴露给界面——界面只能调用下面列出的这些方法，
// 传参收参都是普通数据，没法绕过边界干别的事。
// ============================================================================

import { contextBridge, ipcRenderer } from 'electron'

const api = {
  // 应用初始化信息（是否开发模式、今天日期、数据目录、AI 配置状态）
  initApp: () => ipcRenderer.invoke('app:init'),

  // 把一段文字交给 AI 分析（使用当前选中的服务商）
  generateSummary: (text, images) => ipcRenderer.invoke('ai:generate', text, images),
  // 中止当前正在进行的 AI 生成（经 IPC 通知主进程 abort 当前请求，无需返回）
  cancelGenerate: () => ipcRenderer.send('ai:cancel'),
  // AI 生成进度（自动重试提示）：主进程在重试时推送，界面据此更新状态栏
  onAIProgress: (cb) => ipcRenderer.on('ai:retry', (_e, info) => cb(info)),

  // AI 服务商管理：列表（含各家配置状态）/ 脱敏状态 / 显式清除 / 保存选择与 Key
  listAIProviders: () => ipcRenderer.invoke('ai:listProviders'),
  getAIProviderKey: (providerId) => ipcRenderer.invoke('ai:getProviderKey', providerId),
  clearAIProviderKey: (providerId) => ipcRenderer.invoke('ai:clearProviderKey', providerId),
  saveAIProviderSettings: (providerId, keys, model) =>
    ipcRenderer.invoke('ai:saveProviderSettings', providerId, keys, model),
  fetchAIModels: (payload) => ipcRenderer.invoke('ai:fetchModels', payload),
  testAIConnection: (payload) => ipcRenderer.invoke('ai:testConnection', payload),

  // Claude 手动流程：复制提示词+内容到剪贴板（periodWord：日/周/月/年；纯剪贴板，无内嵌窗口）
  prepareClaude: (text, periodWord) => ipcRenderer.invoke('claude:prepare', text, periodWord),
  // v76.31 周期总结「用DeepSeek总结」：API 直调 + 保存一步到位
  generatePeriodDeepseek: (payload) => ipcRenderer.invoke('period:generateDeepseek', payload),
  // v76.34 数据版本探针（手机端轮询比对实现静默同步；桌面端对称注册但默认不用）
  getDataVersion: () => ipcRenderer.invoke('sync:dataVersion'),
  notifyRendererReady: () => ipcRenderer.invoke('sync:rendererReady'),
  // Claude 手动流程：解析粘贴回来的回复（宽松模式）
  parseClaudeReply: (text) => ipcRenderer.invoke('claude:parse', text),
  // 通用剪贴板写入（模板复制等纯本地场景）
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:writeText', text),

  // v76.47 Windows 原生实况文本：识别图片文字 + 像素包围盒（离线 OCR，引擎缺失返回 supported:false）
  ocrRecognize: (src) => ipcRenderer.invoke('ocr:recognize', src),
  // v76.47 整图写入系统剪贴板（灯箱 Ctrl+C 无选区时）
  copyImageToClipboard: (src) => ipcRenderer.invoke('clipboard:writeImage', src),
  // v76.47 快捷打卡双模频次加权：选中上报 / 全局置顶榜单
  frecencyPick: (query, recordId) => ipcRenderer.invoke('frecency:pick', query, recordId),
  frecencyBoard: (limit) => ipcRenderer.invoke('frecency:board', limit),

  // 保存一条记录（写数据库 + 自动导出 Markdown 备份）
  saveRecord: (payload) => ipcRenderer.invoke('record:save', payload),

  // 读取某天的全部记录
  getDayRecords: (date) => ipcRenderer.invoke('day:get', date),
  // v1.0：按 id 查询单条完整记录（含 record_date）
  getRecordById: (recordId) => ipcRenderer.invoke('record:getById', recordId),
  // v1.0：< date 之前最近一个有记录的日子 → { date, count } | null
  getLatestRecordDateBefore: (date) => ipcRenderer.invoke('day:latestBefore', date),

  // 读取日期区间内的全部记录（历史回顾：按周/月/年）
  getRangeRecords: (startDate, endDate) => ipcRenderer.invoke('range:get', startDate, endDate),

  // 手动修改某个要点的分类/标签/文字
  updatePoint: (pointId, changes) => ipcRenderer.invoke('point:update', pointId, changes),

  // 删除单个知识点节点（子要点/连线级联删除）
  deletePoint: (pointId) => ipcRenderer.invoke('point:delete', pointId),

  // 删除某一天的全部记录（Markdown 备份移入 deleted 子文件夹）
  deleteDay: (date) => ipcRenderer.invoke('day:delete', date),

  // 编辑单条记录的原始复盘文本（保留 AI 总结与要点）
  updateRecordContent: (recordId, content) => ipcRenderer.invoke('record:updateContent', recordId, content),

  // 修改单条记录的分类（左右界面双向联动：思维导图同步移动分支）
  updateRecordCategory: (recordId, category) => ipcRenderer.invoke('record:updateCategory', recordId, category),

  // v73：一键把某一天的全部「当日复盘」记录统一设成同一分类 / 标签（周期总结行不参与）
  bulkSetDayCategoryTag: (date, category, tag) =>
    ipcRenderer.invoke('record:bulkSetCategoryTag', date, category, tag),

  // 删除某条记录里的单张图片后，整组替换其图片附件引用
  updateRecordImages: (recordId, images) => ipcRenderer.invoke('record:updateImages', recordId, images),

  // 一站式编辑单条记录：正文 + 分类 + 标签 + 图片列表（分类弹窗专用，总结状态保持不变）
  updateRecordFull: (recordId, payload) => ipcRenderer.invoke('record:updateFull', recordId, payload),

  // 编辑记录弹窗专用：只改正文 + 图片，分类/标签保持原样不动
  updateRecordBody: (id, payload) => ipcRenderer.invoke('record:updateBody', id, payload),
  // v76.43 跨天迁移：单条记录 / 整天批量把 record_date 改到目标日期
  moveRecordDate: (recordId, newDate) => ipcRenderer.invoke('record:moveDate', recordId, newDate),
  moveDayDate: (fromDate, toDate) => ipcRenderer.invoke('day:moveDate', fromDate, toDate),

  // 删除单条记录（v76.42：软删除入回收站，5 秒内可撤销；30 天后自动物理清理）
  deleteRecord: (recordId) => ipcRenderer.invoke('record:delete', recordId),
  // v76.42 回收站：还原 / 列表 / 彻底删除 / 一键清空
  restoreRecord: (recordId) => ipcRenderer.invoke('record:restore', recordId),
  listTrashRecords: () => ipcRenderer.invoke('trash:list'),
  hardDeleteTrashRecord: (recordId) => ipcRenderer.invoke('trash:hardDelete', recordId),
  emptyTrash: (scope) => ipcRenderer.invoke('trash:empty', scope),
  softDeleteRecordImage: (recordId, filename) => ipcRenderer.invoke('image:softDelete', recordId, filename),
  restoreTrashImage: (deletedImageId) => ipcRenderer.invoke('trash:restoreImage', deletedImageId),
  hardDeleteTrashImage: (deletedImageId) => ipcRenderer.invoke('trash:hardDeleteImage', deletedImageId),
  batchRestoreTrash: (items) => ipcRenderer.invoke('trash:batchRestore', items),
  batchHardDeleteTrash: (items) => ipcRenderer.invoke('trash:batchHardDelete', items),

  // 读/写配置项（键值对）
  getSetting: (key) => ipcRenderer.invoke('settings:get', key),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  getI18nState: () => ipcRenderer.invoke('i18n:getState'),
  setUiLang: (pref) => ipcRenderer.invoke('i18n:setLang', pref),
  onI18nChanged: (cb) => ipcRenderer.on('i18n:changed', (_e, info) => cb(info || {})),
  applyTheme: (t) => ipcRenderer.invoke('theme:apply', t),
  // 应用图标切换（设置页「应用图标」）：选择后立即生效，主进程持久化到 settings.app_icon
  setAppIcon: (key) => ipcRenderer.invoke('appicon:set', key),
  listAppIcons: () => ipcRenderer.invoke('appicon:list'),
  // v76.29：图标切换的双端联动
  //   · onAppIconChanged —— 主进程换完图标后广播，前端 [data-appicon] 节点就地热替换（无需重启）
  //   · getLastAppIconApply —— 上一次「setIcon / 托盘 / 任务栏各自是否真的生效」的事实记录（排障 + 核验断言）
  onAppIconChanged: (cb) => ipcRenderer.on('appicon:changed', (_e, info) => cb(info || {})),
  getLastAppIconApply: () => ipcRenderer.invoke('appicon:lastApplied'),
  // v76.29：快捷窗口右键跳转（带日期）→ 主窗口切到「今日复盘」并定位到该日期
  gotoQuickDate: (date, recordId) => ipcRenderer.invoke('quick:gotoDate', date, recordId),
  onQuickGotoDate: (cb) => ipcRenderer.on('quick:gotoDate', (_e, date, recordId) => cb(date, recordId)),
  // v76.7：图标自检（托盘/窗口图标到底从哪个文件解析出来的、该文件是否合法）
  diagnoseAppIcon: () => ipcRenderer.invoke('appicon:diagnose'),

  // 开机自启动：读取系统真实状态 / 设置（设置页开关切换时实时生效）
  getAutoLaunch: () => ipcRenderer.invoke('autoLaunch:get'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('autoLaunch:set', enabled),

  // 提醒配置改动后，让主进程立即按新配置工作，返回当前提醒配置
  refreshReminder: (opts) => ipcRenderer.invoke('reminder:refresh', opts),

  // ---- v58 全局快捷打卡悬浮窗 ----
  // 悬浮窗侧：提交内容（秒存今日复盘）/ 提交后隐退 / 高度自适应 / 每次呼出重置
  // v69：提交可携带附件 —— images（已落盘图片文件名数组）、files（[{filename,originalName,ext,text}]）
  saveQuickRecord: (text, images, files) => ipcRenderer.invoke('quick:save', text, images, files),
  hideQuick: () => ipcRenderer.invoke('quick:hide'),
  quickResize: (height) => ipcRenderer.invoke('quick:resize', height),
  onQuickReset: (cb) => ipcRenderer.on('quick:reset', () => cb()),
  // v69：把「待提交附件」文件名名单同步给主进程，启动 GC 时豁免它们，防止草稿附件被误删
  setQuickDraftRefs: (images, files) => ipcRenderer.invoke('quick:setDraftRefs', images, files),
  // 主界面侧：呼出/收起悬浮窗（toggle 与全局快捷键同一实现）/ 读改快捷键
  openQuickRecord: () => ipcRenderer.invoke('quick:open'),
  toggleQuickRecord: () => ipcRenderer.invoke('quick:toggle'),
  getQuickShortcut: () => ipcRenderer.invoke('quick:getShortcut'),
  setQuickShortcut: (accelerator, enabled) => ipcRenderer.invoke('quick:setShortcut', accelerator, enabled),
  // 悬浮窗写入成功 → 主界面若正在看「今日复盘」就刷新当天列表
  onQuickRecordSaved: (cb) => ipcRenderer.on('quick:recordSaved', (_e, info) => cb(info)),
  // ---- v60 速查小抄（悬浮窗输入 ?关键词）----
  searchCheatSheet: (keyword, limit) => ipcRenderer.invoke('quick:search', keyword, limit),
  quickDirectSearch: (filterKw, limit) => ipcRenderer.invoke('quick:directSearch', filterKw, limit),
  quickListActiveGroups: () => ipcRenderer.invoke('quick:listActiveGroups'),
  copyToClipboard: (text) => ipcRenderer.invoke('quick:copy', text),

  // ---- v76.86 Quick Look（独立顶层看图灯箱）----
  // 链路：打卡窗徽标点击 → openQuickImages → 主进程隐打卡窗 + 开灯箱
  //      → 灯箱关闭 → closeLightbox(char) → 主进程隐灯箱 + 唤回打卡窗 + quick:restore
  // ⛔ 全程不碰主窗口：这里没有任何 openMainWindow / focusMain 之类的调用。
  openQuickImages: (images, index) => ipcRenderer.invoke('quick:openImages', images, index),
  getLightboxPayload: () => ipcRenderer.invoke('lightbox:payload'),
  closeLightbox: (char) => ipcRenderer.invoke('lightbox:close', char),
  onLightboxData: (cb) => ipcRenderer.on('lightbox:data', (_e, payload) => cb(payload)),
  // 灯箱关闭后主进程推这个事件：打卡窗恢复焦点；若带 char 则把它补进输入框
  onQuickRestore: (cb) => ipcRenderer.on('quick:restore', (_e, payload) => cb(payload)),

  // 密码保护（可选功能）：状态 / 设置 / 校验 / 关闭（需先验证）/ 忘记密码重置
  authState: () => ipcRenderer.invoke('auth:state'),
  authSet: (plain) => ipcRenderer.invoke('auth:set', plain),
  authVerify: (plain) => ipcRenderer.invoke('auth:verify', plain),
  authDisable: () => ipcRenderer.invoke('auth:disable'),
  authReset: () => ipcRenderer.invoke('auth:reset'),

  // ---- 综合升级新增 ----
  // 全局搜索（原文/总结/要点/标签）
  searchAll: (keyword) => ipcRenderer.invoke('search:query', keyword),
  // AI 失败重试：给已有记录补写总结和要点
  updateRecordAI: (recordId, payload) => ipcRenderer.invoke('record:updateAI', recordId, payload),
  // 标签管理：列表 / 合并
  listTags: () => ipcRenderer.invoke('tags:list'),
  // 新增自定义标签（source=custom，可指定归属大类）
  addTag: (name, category) => ipcRenderer.invoke('tags:add', name, category),
  // 全部标签名（AI 选标注入 Prompt / 设置页展示用）
  listTagNames: () => ipcRenderer.invoke('tags:names'),
  // 全部分类名（领域大类；修改记录分类下拉候选 / AI 分类闭环用）
  listCategoryNames: () => ipcRenderer.invoke('tags:categories'),
  // v76.51 分类/标签频次 + 最近一次 AI 总结日期
  bumpMetaUsage: (kind, name) => ipcRenderer.invoke('meta:bumpUsage', kind, name),
  metaUsage: (kind) => ipcRenderer.invoke('meta:usage', kind),
  lastAiSummaryDate: () => ipcRenderer.invoke('records:lastAiSummaryDate'),
  // v76.95：离线随身复习包（导出单文件 HTML / 导入旅途进度）
  exportOfflinePack: () => ipcRenderer.invoke('review:exportOfflinePack'),
  importOfflineHistory: (payload) => ipcRenderer.invoke('review:importOfflineHistory', payload),
  // v76.94：分类 / 标签真级联改名（四表同事务；撞名自动合并）
  renameCategory: (payload) => ipcRenderer.invoke('meta:renameCategory', payload),
  renameTag: (payload) => ipcRenderer.invoke('meta:renameTag', payload),
  mergeTags: (fromTags, toTag) => ipcRenderer.invoke('tags:merge', fromTags, toTag),
  deleteTag: (name) => ipcRenderer.invoke('tags:delete', name),
  // 仪表盘统计（4 大指标 + 热力图 + 分类/标签分布）
  dashboardStats: (year) => ipcRenderer.invoke('stats:dashboard', year),
  // 数据库里"最早记录年份" + 系统当前年（年份下拉动态生成用，0 硬编码）
  recordYearRange: () => ipcRenderer.invoke('stats:yearRange'),
  // 连击天数 + 最后记录日期（标题栏火焰连击 / 引导输入框断更判断）
  getStreak: () => ipcRenderer.invoke('stats:streak'),
  // 数据备份：导出 zip / 导入 zip（导入含原生确认对话框）
  backupExport: () => ipcRenderer.invoke('backup:export'),
  backupImport: () => ipcRenderer.invoke('backup:import'),
  // 主进程通知：点击周期总结提醒通知后跳转（type: week/month/year）
  onGotoPeriodSummary: (cb) => ipcRenderer.on('goto:period-summary', (_e, type) => cb(type)),
  // 主进程通知：点击「过往今日」回顾通知后，推送历史同月同日记录（弹回顾弹窗）
  onOnThisDay: (cb) => ipcRenderer.on('onthisday:show', (_e, records) => cb(records)),
  // v76.21：手机端写入成功后，主进程广播「记录已变」→ 电脑端静默重拉当日数据
  onRecordsChanged: (cb) => ipcRenderer.on('records:changed', (_e, info) => cb(info)),
  // v76.95.7：主窗口从托盘 / 后台重新唤出 → 渲染层复位到「今天 + 今日复盘」
  onResetToTodayReview: (cb) => ipcRenderer.on('app:resetToTodayReview', (_e, info) => cb(info || {})),
  // v76.95.4：iPad 随身包静默回传合流完成（携带 count / totalDone / timestamp）
  onOfflineLogsMerged: (cb) => ipcRenderer.on('review:offlineLogsMerged', (_e, info) => cb(info || {})),
  // 周期总结专表：保存 / 查询 / 删除 / 导出 Markdown
  savePeriodSummary: (payload) => ipcRenderer.invoke('summary:savePeriod', payload),
  updatePeriodSummaryContent: (id, content) => ipcRenderer.invoke('summary:updatePeriodContent', id, content),
  listPeriodSummaries: (filters) => ipcRenderer.invoke('summary:listPeriod', filters),
  // v76.7：删除一条周期总结（连同 records 里的周期镜像行）
  deletePeriodSummary: (id) => ipcRenderer.invoke('summary:deletePeriod', id),
  exportPeriodSummaryMarkdown: (payload) => ipcRenderer.invoke('summary:exportMarkdown', payload),

  // 图片附件：保存（返回生成的文件名）/ 删除 / 读取内联 / 受限 SVG 矢量拉取
  saveImage: (dataUrl) => ipcRenderer.invoke('image:save', dataUrl),
  deleteImage: (filename) => ipcRenderer.invoke('image:delete', filename),
  readImageDataUrl: (filename) => ipcRenderer.invoke('image:readDataUrl', filename),
  fetchSvgUrl: (url) => ipcRenderer.invoke('image:fetchSvgUrl', url),

  // 文件附件（非图片：文档/代码/PDF/DOCX）：摄入（落盘 + 解析纯文本）/ 删除
  ingestFile: (payload) => ipcRenderer.invoke('file:ingest', payload),
  deleteFile: (filename) => ipcRenderer.invoke('file:delete', filename),
  // v69：用系统默认程序打开附件（主界面点 PDF/文件胶囊 → shell.openPath）
  openAttachment: (filename) => ipcRenderer.invoke('file:open', filename),

  // 行动建议（历史回顾「行动建议」视图）：增量同步（FULL/REVISE/仅删除/无操作） / 读取 / 勾选完成
  syncActionSuggestions: (payload) => ipcRenderer.invoke('action:sync', payload),
  listActionSuggestion: (periodType, startDate, endDate) => ipcRenderer.invoke('action:list', periodType, startDate, endDate),
  toggleActionItem: (itemId, done) => ipcRenderer.invoke('action:toggle', itemId, done),
  // 行动建议 Claude 手动通道：组装周期 Prompt 写剪贴板 / 解析回复 / 覆盖保存
  prepareActionClaude: (periodType, startDate, endDate) => ipcRenderer.invoke('action:prepareClaude', periodType, startDate, endDate),
  parseActionClaudeReply: (text) => ipcRenderer.invoke('claude:parseActions', text),
  saveActionManual: (periodType, startDate, endDate, modules) => ipcRenderer.invoke('action:saveManual', periodType, startDate, endDate, modules),

  // 个人记忆卡片（设置页「个人记忆」）：列表 / 保存 / 删除 / 批量导入（仅本地，无 AI）
  listMemoryCards: () => ipcRenderer.invoke('memory:list'),
  saveMemoryCard: (payload) => ipcRenderer.invoke('memory:save', payload),
  deleteMemoryCard: (id) => ipcRenderer.invoke('memory:delete', id),
  importMemoryCards: (cards) => ipcRenderer.invoke('memory:importBatch', cards),

  // v75 艾宾浩斯间隔复习（顶栏「记忆复习」页）
  getDueReviewCards: (date) => ipcRenderer.invoke('review:getDue', date),
  // v76.96.1：某分类全量卡片（纯浏览模式；不过滤到期日）
  getReviewCardsByTag: (tag) => ipcRenderer.invoke('review:getByTag', tag),
  // free=true 走自由复习：只留痕、不改艾宾浩斯排期
  submitReview: (cardId, rating, free) => ipcRenderer.invoke('review:submit', cardId, rating, free),
  getReviewStats: (date) => ipcRenderer.invoke('review:getStats', date),
  // v76.95.7：按分类聚合（记忆复习顶部数字随分类联动）
  getReviewTagStats: (date) => ipcRenderer.invoke('review:getTagStats', date),
  backfillReviewCards: () => ipcRenderer.invoke('review:backfill'),
  // v75.1 自由复习 + 一次性放卡
  getFreeReviewCards: (limit) => ipcRenderer.invoke('review:getFree', limit),
  seedTodayReview: (limit) => ipcRenderer.invoke('review:seedToday', limit),
  // v76.28 卡片「不再复习 / 挂起」：suspend=false 即恢复复习（软标记，卡片与复习历史原样保留）
  suspendReviewCard: (cardId, suspend) => ipcRenderer.invoke('review:suspend', cardId, suspend),
  listSuspendedReviewCards: () => ipcRenderer.invoke('review:listSuspended'),
  // v76.28 退出快照：手动触发（核验脚本走真实代码路径）+ 只读状态探测
  snapshotQuitDb: (payload) => ipcRenderer.invoke('backup:snapshotNow', payload),
  getSnapshotStatus: () => ipcRenderer.invoke('backup:snapshotStatus'),

  // 知识库（Obsidian Vault）单向同步：配置读取/保存 / 选取目录 / 立即同步 / 打开库文件夹
  getVaultConfig: () => ipcRenderer.invoke('vault:getConfig'),
  setVaultConfig: (cfg) => ipcRenderer.invoke('vault:setConfig', cfg),
  pickVaultFolder: (currentPath) => ipcRenderer.invoke('vault:pickFolder', currentPath),
  syncVaultNow: () => ipcRenderer.invoke('vault:syncNow'),
  // v76.43：记录正文/总结变更后的即时写盘（尊重自动同步开关）
  flushVaultNow: () => ipcRenderer.invoke('vault:flushNow'),
  openVaultFolder: () => ipcRenderer.invoke('vault:openFolder'),
  // v76.26 手机端联动：状态查询 / 显式触发（手机端保存后由主进程自动调，这里仅备用与核验）
  getMobileSyncStatus: () => ipcRenderer.invoke('vault:mobileSyncStatus'),
  triggerMobileSync: () => ipcRenderer.invoke('vault:mobileSyncTrigger'),

  // v76.26 版本指纹自检 + 一键安全重启
  getFreshnessStatus: () => ipcRenderer.invoke('update:freshnessStatus'),
  checkAssetDrift: () => ipcRenderer.invoke('update:checkNow'),
  injectDiskFingerprint: (fp) => ipcRenderer.invoke('update:injectDiskFingerprint', fp),
  driftCheckInjected: () => ipcRenderer.invoke('update:driftCheckInjected'),
  relaunchSafely: () => ipcRenderer.invoke('app:relaunchSafely'),
  onUpdateDrift: (cb) => ipcRenderer.on('update:driftDetected', (_e, info) => cb(info)),
  onBeforeRelaunch: (cb) => ipcRenderer.on('update:beforeRelaunch', () => cb()),

  // v76 手机端连接：服务状态 / PIN 查看与自定义修改 / 一键二维码
  getMobileStatus: () => ipcRenderer.invoke('mobile:getStatus'),
  getMobilePin: () => ipcRenderer.invoke('mobile:getPin'),
  setMobilePin: (pin) => ipcRenderer.invoke('mobile:setPin', pin),
  refreshMobileToken: () => ipcRenderer.invoke('mobile:refreshToken'),
  mobileQrcode: (text) => ipcRenderer.invoke('mobile:qrcode', text),

  // 平台只读标识（'win32' / 'darwin' / 'linux'）
  platform: process.platform,

  // 开发模式专用：载入/清除演示数据（不消耗 API 额度；打包后的应用里无效）
  seedDemo: (date) => ipcRenderer.invoke('dev:seedDemo', date),
  clearDemo: (date) => ipcRenderer.invoke('dev:clearDemo', date)
}

// 暴露给界面进程：界面里用 window.api.xxx(...) 调用
contextBridge.exposeInMainWorld('api', api)
