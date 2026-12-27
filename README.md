<div align="center">

# 学习复盘工具 · StudyReviewTool

**把随手记变成思维导图，再按记忆曲线帮你真正记住**

<p>
  <a href="https://github.com/Q952z/StudyReviewTool/releases/latest"><img src="https://img.shields.io/github/v/release/Q952z/StudyReviewTool?style=flat-square&color=4F46E5&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC" alt="最新版本" /></a>
  <a href="https://github.com/Q952z/StudyReviewTool/releases"><img src="https://img.shields.io/github/downloads/Q952z/StudyReviewTool/total?style=flat-square&color=10B981&label=%E7%B4%AF%E8%AE%A1%E4%B8%8B%E8%BD%BD" alt="累计下载" /></a>
  <a href="https://github.com/Q952z/StudyReviewTool/stargazers"><img src="https://img.shields.io/github/stars/Q952z/StudyReviewTool?style=flat-square&color=F59E0B&label=Star" alt="Star" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/%E5%BC%80%E6%BA%90%E5%8D%8F%E8%AE%AE-MIT-3B82F6?style=flat-square" alt="MIT 开源协议" /></a>
  <a href="https://github.com/Q952z/StudyReviewTool/releases/latest"><img src="https://img.shields.io/badge/%E6%94%AF%E6%8C%81%E7%B3%BB%E7%BB%9F-Windows%20%7C%20macOS-18181B?style=flat-square" alt="支持系统：Windows 与 macOS" /></a>
</p>

<p>
平时学技术、看书和做工作复盘，最头疼的就是笔记写完就躺在文件夹里吃灰，知识点串不起来，过两周再看跟新的一样。<br/>
试了一圈工具，要么太重必须联网登录，要么得自己折腾一堆插件，所以干脆做了这个免注册、纯本地、打开就能用的桌面小软件。<br/>
如果你用着觉得哪里不顺手，或者遇到 Bug，欢迎直接来提 Issue。
</p>

</div>

| 快捷入口 | 说明与直达链接 |
| :--- | :--- |
| **直接下载** | [Windows 安装版（`Setup-...-x64.exe`）](https://github.com/Q952z/StudyReviewTool/releases/latest) · [Windows 绿色便携版（`Portable-...-win-x64.zip`）](https://github.com/Q952z/StudyReviewTool/releases/latest) · [macOS Apple 芯片（`mac-arm64.dmg`）](https://github.com/Q952z/StudyReviewTool/releases/latest) · [macOS Intel 芯片（`mac-x64.dmg`）](https://github.com/Q952z/StudyReviewTool/releases/latest)<br/><sub>点任意链接都会跳到最新版下载页，按上面括号里的文件名挑对应系统即可。</sub> |
| **快速了解** | [这软件想解决什么问题](#这软件想解决什么问题) · [界面实拍](#界面实拍) · [和其他笔记工具的区别](#和其他笔记工具的区别) · [3 分钟上手](#3-分钟上手) |
| **反馈交流** | [提建议或报 Bug（GitHub Issues）](https://github.com/Q952z/StudyReviewTool/issues) |
| **其他语言** | [English README](./README_EN.md) |

---

## 这软件想解决什么问题

| 常见困扰 | 这个软件怎么帮你解决 |
| :--- | :--- |
| **笔记写完就吃灰，两周后全忘怎么办？** | 写完的复盘要点会自动变成复习卡片，按遗忘曲线自动排期提醒你重看，不用自己手动制卡。 |
| **零散想法太多，理不清前后脉络怎么办？** | 左边随手记几句或贴截图，右边直接生成可以缩放、折叠、导出高清图片的思维导图。 |
| **不想把个人复盘和工作记录传到别人服务器？** | 全部笔记、图片和附件都存在你自己电脑里，断网也能正常用，不注册账号、也不强制配 AI。 |
| **已经在用 Obsidian 了，会不会互相打架？** | 支持单向同步到你本地的 Obsidian 目录，只更新同步区域，绝对不会覆盖你手写的内容。 |
| **想要清爽护眼的界面，又懒得折腾插件？** | 装好就能用，内置清爽浅色和中性石墨灰深色两套主题、6 套配色，常用功能开箱即齐。 |

---

## 界面实拍

### <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/mindmap-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/mindmap-light.svg" /><img src="./docs/assets/icons/mindmap-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> 今日复盘与思维导图 — 左边随手记，右边实时成图

日常开会、看书或下班想明白的事，直接在左边记几句或贴图；界面平时清清爽爽不堆杂乱按钮，右边会自动整理成可缩放、可导出的结构化思维导图。

<img src="./docs/screenshots/01-today-mindmap-light.png" width="100%" alt="今日复盘与思维导图（清爽浅色界面）" />

<br/>

### <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/memory-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/memory-light.svg" /><img src="./docs/assets/icons/memory-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> 间隔记忆复习 — 自动排期，专注刷卡防遗忘

记下来的要点会自动转成复习卡片，按科学记忆曲线安排下次复习时间；进入复习时顶栏自动收起减少分心，只需按「忘记 / 模糊 / 掌握」点一下，还可以导出单个 HTML 文件到 iPad 或手机上离线刷。

<img src="./docs/screenshots/02-memory-fsrs-light.png" width="100%" alt="间隔记忆复习专注界面（清爽浅色）" />

<br/>

### <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/mindmap-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/mindmap-light.svg" /><img src="./docs/assets/icons/mindmap-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> 历史回顾思维导图 — 按周、月、年回看整段积累

翻看一整年的记录时，系统会自动把密集的月份按「上旬 / 中旬 / 下旬」整齐摊开，不挤成一团；支持逻辑图、左右平衡图和向下组织图三种样式随时切换。

<img src="./docs/screenshots/03-history-mindmap-light.png" width="100%" alt="历史按年思维导图（清爽浅色）" />

<br/>

### <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/heatmap-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/heatmap-light.svg" /><img src="./docs/assets/icons/heatmap-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> 年度成长仪表盘 — 全年热力图与高频标签一目了然

点热力图上的任意一天就能直接跳回当时的笔记，配合分类占比、连续打卡天数和「历史上的今天」，能直观看到自己一年下来的持续积累。

<img src="./docs/screenshots/04-dashboard-light.png" width="100%" alt="年度打卡热力图与成长仪表盘" />

---

## 和其他笔记工具的区别

| 对比项 | **StudyReviewTool** | Notion | Obsidian | Anki |
| :--- | :---: | :---: | :---: | :---: |
| **纯本地离线 · 免注册登录** | **✓ 本地数据库** | 需联网登录 | ✓ 本地文件夹 | ✓ 本地 |
| **开箱即用交互思维导图（3 种布局）** | **✓ 内置直接用** | 需嵌入第三方 | 需装社区插件 | — |
| **间隔复习 + 导出 iPad 离线刷卡** | **✓ 自动转卡 + 离线包** | — | 需折腾插件 | 需手动制卡 |
| **不配 AI 也能用，想用再填自己 Key** | **✓ DeepSeek / OpenAI** | 需付费订阅 AI | 需配插件 | — |
| **和 Obsidian 一起用不冲突** | **✓ 单向同步保手写区** | 需手动导出 | 本体 | — |
| **免费开源 · 支持 Win & macOS** | **✓ MIT 开源** | 闭源订阅 | 闭源核心 | ✓ 开源（iOS 付费） |

### 实用特点一览

- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/privacy-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/privacy-light.svg" /><img src="./docs/assets/icons/privacy-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **全部数据只存本地**：笔记、图片、PDF/Word 附件和复习进度都存在本地硬盘里，断网照常使用，**不填任何 AI Key 也能完整使用全部基础功能**。
- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/mindmap-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/mindmap-light.svg" /><img src="./docs/assets/icons/mindmap-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **随时速记与一键导图**：在任何界面按 `Alt+Shift+Q`（macOS 为 `⌘+Shift+Q`）都能呼出快捷浮窗随手记一笔；导图支持逻辑图 / 平衡图 / 组织图三种布局，也能导出高清 PNG 图片。
- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/memory-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/memory-light.svg" /><img src="./docs/assets/icons/memory-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **自动转卡与离线随身刷**：写完复盘自动进复习队列，支持专注复习、自由翻看、定时提醒，还能一键导出**单个离线 HTML 文件**传到 iPad 或手机上，没网也能刷卡，刷完再把进度导回电脑。
- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/heatmap-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/heatmap-light.svg" /><img src="./docs/assets/icons/heatmap-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **全年热力图与周期总结**：仪表盘汇总全年打卡热力图、连续天数、分类占比和「历史上的今天」；历史页支持时间线、思维导图、周/月/年总结和待办行动清单。
- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/sync-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/sync-light.svg" /><img src="./docs/assets/icons/sync-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **兼容 Obsidian 与整包搬家**：支持单向实时同步到本地 Obsidian 目录，只写指定区域绝不覆盖手写笔记；换电脑时可一键导出 `.zip` 全量备份，在新电脑一键还原，异常文件会自动拦截并回滚。
- <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/icons/download-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="./docs/assets/icons/download-light.svg" /><img src="./docs/assets/icons/download-light.svg" width="18" height="18" align="absmiddle" alt="" /></picture> **双端原生质感与双主题切换**：提供 Windows（`x64`）与 macOS（Apple 芯片 / Intel）原生安装包，支持清爽浅色与中性石墨灰深色双主题切换、6 套配色、中英双语界面，还带有一个可以在「设置 → 外观」里自由开关的**顶部像素小恐龙彩蛋**。

---

## 3 分钟上手

### 1. 下载安装
打开 **[GitHub Releases 最新版页面](https://github.com/Q952z/StudyReviewTool/releases/latest)**，按系统选包：
- **Windows**：日常使用推荐安装版 `StudyReviewTool-Setup-<版本>-x64.exe`（卸载时默认保留你的笔记数据）；不想安装可选绿色便携版 `StudyReviewTool-Portable-<版本>-win-x64.zip`，解压就能打开。
- **macOS**：M 系列芯片选 `StudyReviewTool-<版本>-mac-arm64.dmg`，Intel 芯片选 `StudyReviewTool-<版本>-mac-x64.dmg`，拖进 `/Applications` 即可。因为开源版没有买苹果商业签名，首次打开若提示“已损坏”或“无法验证开发者”，在终端跑一行放行命令就行：
  ```bash
  xattr -cr /Applications/StudyReviewTool.app
  ```

### 2. 日常 3 步用起来
1. **白天随时记**：按 `Alt+Shift+Q`（macOS 为 `⌘+Shift+Q`）呼出快捷浮窗，或者在首页直接写几句话、贴张截图点 **「仅保存」**，不需要账号也不需要 AI Key。
2. **晚上 5 分钟整理**：把值得长期记住的记录整理成要点（或者点 **「AI 总结」** 帮你提炼），右边立刻长出思维导图并自动生成复习卡片。
3. **碎片时间刷卡与备份**：打开 **「记忆复习」** 过完今天到期的卡片；平时或换电脑前，在 **「设置 → 数据与标签」** 一键导出 `.zip` 备份包就行。

### 3. 可选功能（需要时 1 分钟配好）
- **AI 提炼总结**：打开 **「设置 → AI 模型」**，选 DeepSeek 或任意兼容 OpenAI 格式的接口，填入自己的 API Key，点一下测试连接并保存即可。
- **Obsidian 单向同步**：打开 **「设置 → 数据与标签」**，选中你的本地 Obsidian 目录即可开启单向镜像同步。

---

<details>
<summary><strong>开发者说明：架构、目录结构与本地源码构建（点击展开）</strong></summary>

<br/>

### 系统架构

```mermaid
flowchart TB
  subgraph Renderer["渲染界面进程（Chromium · 12 模块架构）"]
    MainEntry["src/renderer/src/main.js<br/>薄入口装配与动作接线"]
    subgraph Features["modules/features/（10 个业务模块 · 零同级互引）"]
      F1["today.js · history.js · memory.js"]
      F2["dashboard.js · categories.js · settings.js"]
      F3["mindmapBridge.js · navAndShell.js · aiMenuPortal.js · mobileOfflineAndLightbox.js"]
    end
    subgraph Core["modules/core/（共享底座）"]
      State["state.js（全局状态与事件总线）"]
      Dom["domUtils.js（主题、弹窗与提示条）"]
    end
    MM["mindmap.js &amp; mindmapLayouts.js<br/>（Markmap 与平衡图 / 组织图 SVG 引擎）"]
    MainEntry --> Features
    MainEntry --> MM
    Features --> Core
  end

  Preload["预加载安全桥（src/preload/index.js）<br/>上下文隔离 IPC 白名单"]
  Renderer <--> Preload

  subgraph MainProc["主进程（Electron / Node.js）"]
    IPC["src/main/index.js<br/>窗口 · 托盘 · 本地图片协议 · ZIP 备份 · IPC"]
    DB["db.js<br/>本地 SQLite 数据库 + FSRS 复习排期"]
    AI["ai.js<br/>OpenAI 兼容接口总结模块"]
    Vault["vaultSync.js<br/>Obsidian 单向 Markdown 同步"]
    Offline["offlinePack.js<br/>单文件离线 HTML 导出器"]
    Snap["quitSnapshot.js &amp; assetGuard.js"]
    IPC --> DB
    IPC --> AI
    IPC --> Vault
    IPC --> Offline
    IPC --> Snap
  end

  Preload <--> IPC
  DB --> LocalDisk[("本地应用数据目录<br/>SQLite · Markdown · 附件")]
  Vault --> ObsVault[("本地 Obsidian 知识库<br/>（可选单向镜像）")]
```

### 技术栈与目录结构

- **框架与构建**：Electron 43 · electron-vite 5 · Vite 7 · electron-builder 26
- **本地存储与引擎**：SQLite（`better-sqlite3`）· FSRS 间隔算法 · `jszip` · `markmap-lib` / `markmap-view`

```text
StudyReviewTool/
├── src/
│   ├── main/                         # Electron 主进程（SQLite、FSRS、AI、ZIP 备份、Obsidian 同步、离线包）
│   ├── preload/                      # contextBridge 白名单通信桥
│   ├── shared/                       # 共享中英界面词典、默认分类词表与检索分词
│   └── renderer/                     # 渲染界面（主窗口 / 快捷浮窗 / 看图灯箱三独立入口）
│       └── src/
│           ├── main.js               # 薄入口装配壳（静态 import + actions 接线）
│           ├── mindmap.js            # 思维导图渲染、视觉居中与按旬分组
│           ├── mindmapLayouts.js     # 左右平衡图 / 向下组织图自定义 SVG 引擎
│           ├── style.css             # 清爽浅色 & 中性石墨灰深色 + 6 套主题样式
│           └── modules/
│               ├── core/             # 共享底座（state.js / domUtils.js）
│               └── features/         # 10 个高内聚业务模块（0 循环依赖、0 同级互引）
├── docs/assets/icons/                # 浅/深色自适应线性 SVG 小图标
├── docs/screenshots/                 # 说明页高清脱敏实机截图
├── .github/workflows/release.yml     # Windows + macOS 双端自动打包与中文发版工作流
└── electron-builder.yml              # Windows (NSIS/ZIP) + macOS (DMG/ZIP) 打包配置
```

### 本地源码运行与打包（需 Node.js >= 20 / npm >= 10）

```bash
git clone https://github.com/Q952z/StudyReviewTool.git
cd StudyReviewTool
npm install

npm run dev        # 开发模式启动
npm run build      # 构建主进程、预加载脚本与三入口渲染产物
npm run dist:win   # 打包 Windows 安装版 (.exe) + 便携版 (.zip)
npm run dist:mac   # 打包 macOS arm64 & x64 (.dmg + .zip)
```

> 数据目录在开发模式下默认位于项目目录 `./data/`，打包后位于系统应用数据目录 `userData/data`，也可通过环境变量 `STUDY_REVIEW_DATA_DIR` 自定义。本地图片经路径校验的 `appimg://` 协议读取，ZIP 备份导入具备路径穿越防护与异常回滚机制。

</details>

---

## 开源协议

本项目采用 [MIT License](./LICENSE) 开源，欢迎自由使用、反馈与一起完善。
