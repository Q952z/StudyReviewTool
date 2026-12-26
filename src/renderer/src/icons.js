// ============================================================================
// icons.js —— Lucide 线条图标（本地打包，无 CDN、无运行时网络请求）
// ----------------------------------------------------------------------------
// 图标来自 lucide-static 的 SVG 文件，构建期由 vite 以 ?raw 内联为字符串：
//   - SVG 自带 stroke="currentColor"，颜色完全交给 CSS 继承/规则控制；
//   - SVG 自带 class="lucide lucide-<名>"，尺寸与配色统一在 style.css 的
//     svg.lucide 规则里调整（默认 1em、次级灰 var(--text-light)，主按钮白色）。
// 选 lucide-static 而不是 lucide(JS 包) 的原因：本项目大量界面靠 innerHTML
// 模板动态渲染，lucide 的 createIcons() 需要在每次渲染后重扫 DOM，调用点分散
// 极易遗漏；内联 SVG 字符串在模板里即插即用，无运行时开销、无刷新窗口期。
// ============================================================================

import sparkles from 'lucide-static/icons/sparkles.svg?raw'
import target from 'lucide-static/icons/target.svg?raw'
import clock from 'lucide-static/icons/clock.svg?raw'
import gitBranch from 'lucide-static/icons/git-branch.svg?raw'
import clipboardList from 'lucide-static/icons/clipboard-list.svg?raw'
import brain from 'lucide-static/icons/brain.svg?raw'
import globe from 'lucide-static/icons/globe.svg?raw'
import save from 'lucide-static/icons/save.svg?raw'
import tag from 'lucide-static/icons/tag.svg?raw'
import settings from 'lucide-static/icons/settings.svg?raw'
import search from 'lucide-static/icons/search.svg?raw'
import triangleAlert from 'lucide-static/icons/triangle-alert.svg?raw'
import circleHelp from 'lucide-static/icons/circle-help.svg?raw'
import trash2 from 'lucide-static/icons/trash-2.svg?raw'
import pencil from 'lucide-static/icons/pencil.svg?raw'
import paperclip from 'lucide-static/icons/paperclip.svg?raw'
import bookmark from 'lucide-static/icons/bookmark.svg?raw'
// v75 记忆复习页：翻卡提示 / 下一批卡片时间
import refreshCw from 'lucide-static/icons/refresh-cw.svg?raw'
import calendarDays from 'lucide-static/icons/calendar-days.svg?raw'
// v76.97：系统级 emoji → 线性矢量（🔥 / 🏆 是核心视觉，刻意保留，不进这里）
import camera from 'lucide-static/icons/camera.svg?raw'
import maximize from 'lucide-static/icons/maximize.svg?raw'
import minimize from 'lucide-static/icons/minimize.svg?raw'
import lock from 'lucide-static/icons/lock.svg?raw'
import fileText from 'lucide-static/icons/file-text.svg?raw'
// v1.0：统一圆角线性 SVG 图标基准（替代粗糙 Unicode 字符图标）
import check from 'lucide-static/icons/check.svg?raw'
import chevronDown from 'lucide-static/icons/chevron-down.svg?raw'
import chevronRight from 'lucide-static/icons/chevron-right.svg?raw'
import xIcon from 'lucide-static/icons/x.svg?raw'
import infoIcon from 'lucide-static/icons/info.svg?raw'
import eye from 'lucide-static/icons/eye.svg?raw'
import eyeOff from 'lucide-static/icons/eye-off.svg?raw'
// v1.0：补齐 + 附件按钮、仅保存极简向上箭头、导图代码/表格文件胶囊图标
import plus from 'lucide-static/icons/plus.svg?raw'
import arrowUp from 'lucide-static/icons/arrow-up.svg?raw'
import fileCode from 'lucide-static/icons/file-code.svg?raw'
import fileSpreadsheet from 'lucide-static/icons/file-spreadsheet.svg?raw'

/**
 * 把 lucide-static 的多行 SVG 压成单行（去 license 注释、合并换行）。
 * 必须单行：拼进 markdown 标题（如导图根节点 `# <svg…>`）时，换行会把标题截断，
 * SVG 变成独立 HTML 块，markmap 根节点布局直接塌掉。
 */
function minify(raw) {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim()
}

// DeepSeek 小鲸鱼：内置轻量矢量（官方蓝 #4D6BFE），不走 lucide-static
const whale =
  '<svg xmlns="http://www.w3.org/2000/svg" class="lucide" viewBox="0 0 24 24"><path fill="#4D6BFE" d="M2.5 13C2.5 9.4 6.2 6.5 10.7 6.5c4.5 0 8.1 2.5 8.9 5.9.3-1.2 1-2.3 2-3 .4-.3.9 0 .8.5-.1.8.2 1.6.8 2.2.3.3.3.7 0 1-.6.6-.9 1.4-.8 2.2.1.5-.4.8-.8.5-1-.7-1.7-1.8-2-3-.8 3.4-4.4 5.9-8.9 5.9-.9 0-1.8-.1-2.6-.4l-3.3 1.5c-.5.2-1-.3-.8-.8l.9-2.4C3.7 15.9 2.5 14.5 2.5 13Z"/><circle cx="6.1" cy="11.3" r=".9" fill="#fff"/></svg>'

// Claude 星芒徽标：官方珊瑚橙 #D97757，8 道圆头光芒（不走 lucide-static，避免线条风格与品牌不符）
const claude =
  '<svg xmlns="http://www.w3.org/2000/svg" class="lucide" viewBox="0 0 24 24" aria-hidden="true"><g fill="#D97757"><circle cx="12" cy="12" r="2.7"/><g><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g><g transform="rotate(30 12 12)"><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g><g transform="rotate(60 12 12)"><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g><g transform="rotate(90 12 12)"><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g><g transform="rotate(120 12 12)"><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g><g transform="rotate(150 12 12)"><rect x="11.05" y="1.5" width="1.9" height="6.6" rx="0.95"/><rect x="11.05" y="15.9" width="1.9" height="6.6" rx="0.95"/></g></g></svg>'

const ICONS = {
  sparkles: minify(sparkles),
  target: minify(target),
  clock: minify(clock),
  'git-branch': minify(gitBranch),
  'clipboard-list': minify(clipboardList),
  brain: minify(brain),
  globe: minify(globe),
  save: minify(save),
  tag: minify(tag),
  settings: minify(settings),
  search: minify(search),
  'triangle-alert': minify(triangleAlert),
  'circle-help': minify(circleHelp),
  'trash-2': minify(trash2),
  pencil: minify(pencil),
  paperclip: minify(paperclip),
  bookmark: minify(bookmark),
  // v75：ICONS 是白名单，漏登记就静默返回空串（不报错），新增图标务必同步加在这里
  'refresh-cw': minify(refreshCw),
  'calendar-days': minify(calendarDays),
  // v76.97 新增：导出图片 / 全屏 / 隐私说明 / 随身包文件
  camera: minify(camera),
  maximize: minify(maximize),
  minimize: minify(minimize),
  lock: minify(lock),
  'file-text': minify(fileText),
  check: minify(check),
  'chevron-down': minify(chevronDown),
  'chevron-right': minify(chevronRight),
  x: minify(xIcon),
  info: minify(infoIcon),
  eye: minify(eye),
  'eye-off': minify(eyeOff),
  plus: minify(plus),
  'arrow-up': minify(arrowUp),
  'file-code': minify(fileCode),
  'file-spreadsheet': minify(fileSpreadsheet),
  claude,
  whale
}

/**
 * 取一个图标的内联 SVG 字符串。
 * @param {string} name 图标名（见 ICONS 的键）
 * @returns {string} SVG 字符串；未知名字返回空串（不抛错，避免打破模板）
 */
export function icon(name) {
  return ICONS[name] || ''
}

/**
 * 启动时把静态 HTML 里的 <span data-icon="名字"> 占位符替换为真实 SVG。
 * 动态渲染的界面不要依赖这里，直接在模板里写 ${icon('名字')}。
 */
export function hydrateIcons(root = document) {
  root.querySelectorAll('span[data-icon]').forEach((el) => {
    el.innerHTML = icon(el.dataset.icon)
  })
}
