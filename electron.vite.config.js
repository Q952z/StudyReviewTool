// ============================================================================
// electron.vite.config.js —— 构建配置
// ----------------------------------------------------------------------------
// electron-vite 把项目拆成三部分分别构建：
//   src/main     主进程（Node 环境，负责数据库、AI 调用等"后台"工作）→ out/main
//   src/preload  预加载脚本（主进程与界面之间的安全桥梁）           → out/preload
//   src/renderer 界面（HTML/CSS/JS，跑在 Chromium 里）              → out/renderer
// 详细文档：https://electron-vite.org
// ============================================================================
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'path'

// Windows 盘符大小写归一化（v34 教训，永久保留）：
// cwd 与 fs 返回的 Windows 盘符大小写可能不一致（小写与大写盘符混用）。
// vite ssr 环境两条链路解析出的模块 id 大小写不同时，rollup 会把
// 同一个文件（如 db.js / ai.js）当两个模块打两份，顶层 let db 随之
// 分裂成 db$1 与 db 两个变量，initDatabase 赋值的和 getSetting 读取的
// 不是同一个 → 运行时报 "Cannot read properties of null (reading 'prepare')"。
// 这里把所有解析结果统一成小写盘符，保证一个文件只实例化一次。
const normalizeWinDriveCase = () => ({
  name: 'normalize-win-drive-case',
  options(opts) {
    if (process.env.SR_DEBUG_INPUT) console.log('[INPUT]', JSON.stringify(opts.input))
    return null
  },
  moduleParsed(info) {
    if (process.env.SR_DEBUG_INPUT) console.log('[MODULE]', info.id)
  },
  resolveId: {
    order: 'post',
    async handler(source, importer, options) {
      const resolved = await this.resolve(source, importer, { skipSelf: true, ...options })
      if (resolved && /^[A-Z]:/.test(resolved.id)) {
        if (process.env.SR_DEBUG_INPUT) console.log('[NORMALIZE]', resolved.id, '->', resolved.id[0].toLowerCase() + resolved.id.slice(1))
        return { ...resolved, id: resolved.id[0].toLowerCase() + resolved.id.slice(1) }
      }
      return null
    }
  }
})

export default defineConfig({
  // ---- 主进程 ----
  main: {
    // externalizeDepsPlugin：node_modules 里的依赖不打包进产物，
    // 而是保留 require(...) 在运行时加载——better-sqlite3 这类
    // 含 C++ 原生二进制(.node 文件)的库必须这样处理，打包进去会坏。
    plugins: [externalizeDepsPlugin(), normalizeWinDriveCase()],
    build: {
      rollupOptions: {
        // PDF 结构化解析要直接用 pdf-parse 内部的 pdf.js（6MB 的 UMD 文件）。
        // externalizeDepsPlugin 只按「包名」精确匹配，子路径
        // 'pdf-parse/lib/pdf.js/v2.0.550/build/pdf.js' 匹配不到，
        // 会被 rollup 尝试内联打包（又慢又容易出错）。这里显式按前缀
        // 正则排除，保证运行时走真实 require，配合 electron-builder 的
        // asarUnpack 才能在打包后正常加载。
        // v76：qrcode 默认导入在 esbuild 下 externalize 丢失（产物里 QRCode 无定义），
        // 同样显式按前缀 external，保证运行时 require('qrcode')。
        external: [/^pdf-parse(\/|$)/, /^mammoth(\/|$)/, /^qrcode(\/|$)/]
      }
    }
  },
  // ---- 预加载脚本 ----
  preload: {
    plugins: [externalizeDepsPlugin(), normalizeWinDriveCase()]
  },
  // ---- 界面 ----
  renderer: {
    resolve: {
      alias: {
        // 让界面代码里可以用 @ 代替长长的相对路径，如 import ... from '@/style.css'
        '@': resolve('src/renderer/src')
      }
    },
    build: {
      rollupOptions: {
        // v58：多页面。除了主界面 index.html，还有全局快捷打卡悬浮窗 quick.html。
        // 两个页面各自独立成包（悬浮窗只加载 quick.js，绝不能把 200KB 的主界面逻辑拖进去，
        // 否则呼出会明显变慢）。不显式声明时 electron-vite 只认 src/renderer/index.html，
        // quick.html 会被整个忽略 → 打包后悬浮窗白屏。
        input: {
          index: resolve('src/renderer/index.html'),
          quick: resolve('src/renderer/quick.html'),
          // v76.86：顶层 Quick Look 灯箱（独立窗口，绝不与主界面共用）
          lightbox: resolve('src/renderer/lightbox.html')
        }
      }
    }
  }
})
