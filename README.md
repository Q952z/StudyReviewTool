<div align="center">

# StudyReviewTool

**面向每一个想认真记录学习、工作与生活的人——本地优先 AI 复盘日记、交互思维导图与 FSRS 科学记忆桌面端**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-10B981.svg)](https://github.com/Q952z/StudyReviewTool/releases)
[![Electron](https://img.shields.io/badge/Electron-43-47848F.svg)](https://www.electronjs.org/)
[![Vite](https://img.shields.io/badge/electron--vite-5-646CFF.svg)](https://electron-vite.org/)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57.svg)](https://github.com/WiseLibs/better-sqlite3)
[![FSRS](https://img.shields.io/badge/Spaced%20Repetition-ts--fsrs-10B981.svg)](https://github.com/open-spaced-repetition/ts-fsrs)

**简体中文** | [English](./README_EN.md)

</div>

---

## ✨ 为什么选择 StudyReviewTool？

**StudyReviewTool** 是一款 **100% 本地优先（Local-First）** 的个人复盘与生活记录桌面软件——无论是**学习笔记、职场工作复盘、读书摘录，还是日常情绪日记与睡前感悟**，都能在一个安静清爽的空间里自然沉淀。它把「随时记录 → 结构化提炼与思维导图 → FSRS 间隔重复记忆 → 年度复盘仪表盘 → Obsidian 同步」串成一条零摩擦的日常闭环：

- **🔒 100% 本地优先与数据主权**：所有笔记、图片附件、Markdown 备份与 FSRS 复习进度全部存在你自己的电脑上（本地 SQLite + 文件目录），断网可用、无云端账号、零遥测。**即使完全不配置 AI Key，也能完整当作本地复盘笔记、思维导图与闪卡记忆软件使用。**
- **⚡ 输入即沉淀的完整闭环**：内置全局快捷键唤醒的「快捷打卡浮窗」（随时记下生活感悟、读书摘录或会议灵感，不打断当下状态）+ 主页速记 + 多图与 PDF/Word 附件管理 + 一键 AI 结构化提炼，自动生成**向右树状图 / 左右平衡图 / 向下组织图**三种可交互思维导图并支持高清 PNG 导出。
- **🔁 科学抗遗忘（FSRS 记忆复习）**：复盘要点自动转化为记忆卡片，内置现代 `ts-fsrs` 间隔重复算法，支持按分类/标签筛选、3 档回忆自评、纯浏览刷题、每日到期提醒，并支持一键导出**单文件离线 HTML 随身复习包**到 iPad / iPhone，地铁飞机上无网刷卡、回家自动回导进度。
- **📊 可视化复盘仪表盘与历史回顾**：年度打卡贡献热力图（点日期即钻取）、连续复盘天数、知识点分类环形图、高频标签榜与「历史上的今天」回顾；历史页支持按周/月/年/全部维度切换时间线、思维导图、周期总结与行动建议。
- **🔗 无缝生态联动与安全迁移**：支持单向实时镜像同步到本地 **Obsidian 知识库**（严格保护锚点之后的手写笔记）；内置高速跨平台 `.zip` 全量备份导出与导入（导入前自动做损坏数据库校验并支持失败自动回滚）；支持局域网扫码手机双向录入。
- **🎨 极简桌面手感与双平台原生支持**：原生支持 **Windows（`x64`）与 macOS（Apple Silicon `arm64` / Intel `x64`）**，中英双语实时切换、内置 `Inter` 现代无衬线字体、浅/深色 × 3 套主题色共 6 套主题、统一圆润线性图标与右下展开的 `⋮` 极简行菜单；还内置了一只可爱的**顶部像素小恐龙解压彩蛋**（可在「设置 → 外观」一键自由开关，偏爱极简风随时关闭）。

---

## 🖼 界面预览

| 今日复盘与交互式思维导图 | FSRS 科学记忆复习 |
| :---: | :---: |
| ![今日复盘与思维导图](./docs/screenshots/today-mindmap.png) | ![FSRS 记忆复习](./docs/screenshots/memory-history.png) |

| 年度热力图与可视化仪表盘 | 深色模式与分类标签管理 |
| :---: | :---: |
| ![年度热力图仪表盘](./docs/screenshots/dashboard.png) | ![深色模式与设置面板](./docs/screenshots/dark-settings.png) |

---

## 🚀 小白 3 分钟上手指南

不需要懂编程，跟着下面 4 步就能直接用起来：

### 第 1 步 · 下载安装

前往本仓库右侧的 **[GitHub Releases](https://github.com/Q952z/StudyReviewTool/releases)** 下载对应系统的安装包：

- **Windows 用户**：
  - 推荐下载 **安装版** `StudyReviewTool-Setup-<版本>-x64.exe`，双击按向导安装，支持自定义目录并自带系统卸载入口（卸载默认**保留你的全部笔记数据**）；
  - 如果不想安装，也可以下载 **绿色便携版** `StudyReviewTool-Portable-<版本>-win-x64.zip`，解压后直接双击运行。
- **macOS 用户**：
  - M1 / M2 / M3 / M4 芯片选 `StudyReviewTool-<版本>-mac-arm64.dmg`；
  - 老款 Intel 芯片选 `StudyReviewTool-<版本>-mac-x64.dmg`；
  - 将应用拖进 `/Applications`（应用程序）文件夹。由于开源社区版本未附带付费 Apple 公证签名，**首次打开若提示“已损坏”或“无法验证开发者”**，打开「终端」粘贴运行下面这一行命令放行即可：
    ```bash
    xattr -cr /Applications/StudyReviewTool.app
    ```

### 第 2 步 · 首次打开怎么配

1. **零配置直接开写**：打开软件就能直接记录、打分类标签、生成导图和刷记忆卡片，**无需注册、无需填任何 Key**；
2. **可选 · 1 分钟配 AI 模型**：如果想用「AI 总结」自动提炼知识点和周/月报，点右上角 **「设置 → AI 模型」**，选择 DeepSeek 或其他 OpenAI 兼容服务商，粘贴 API Key 点一下「测试连接」保存即可；
3. **可选 · 开启 Obsidian 同步**：如果你同时在用 Obsidian，进入 **「设置 → 数据与标签」** 选定你的本地 Obsidian 文件夹，软件会把每日复盘与卡片自动单向镜像过去，绝不会覆盖你手写的笔记。

### 第 3 步 · 推荐日常 3 步复盘法

1. **白天随时记**：无论是开完一场跨部门周会的要点、读到一句触动你的书摘，还是下班散步时冒出的情绪感悟，按全局快捷键 **`Alt + Shift + Q`**（macOS 为 **`⌘ + Shift + Q`**）呼出快捷悬浮窗，或在主界面随手敲几句/贴一张图，直接点 **「仅保存」**，10 秒留住当下想法；
2. **晚上 5 分钟整理**：睡前回到「今日复盘」，对想长期沉淀的记录点 **「AI 总结」**（或手动整理要点），右侧自动长出清晰的思维导图并生成记忆卡片，按需打上生活随记、工作复盘、读书学习等分类与标签；
3. **碎片时间复习**：打开顶部 **「记忆复习」** 刷完今天到期的 FSRS 卡片（按「忘记 / 模糊 / 掌握」轻松自评）；周末或月底去 **「历史回顾」** 生成周期总结，在 **「仪表盘」** 看看自己的年度打卡热力图和连续记录天数。

### 第 4 步 · 换电脑怎么搬家

1. 旧电脑打开 **「设置 → 数据与标签」**，点击 **「导出全部数据」**，得到一个完整的 `.zip` 备份包（内含数据库、Markdown、全部图片与文档附件）；
2. 新电脑安装打开 StudyReviewTool，在同一位置点 **「导入数据」** 选中该 `.zip`，确认后即可一键无损还原（导入前会自动检测压缩包完整性，坏包会被安全拦截并自动回滚保护原数据）。

---

## 🏗 系统架构（开发者参考）

```mermaid
flowchart TB
  subgraph Renderer["Renderer Process (Chromium · 12-Module Architecture)"]
    MainEntry["src/renderer/src/main.js<br/>Thin Bootstrap &amp; Action Wiring"]
    subgraph Features["modules/features/ (10 Domain Modules · 0 Peer Imports)"]
      F1["today.js · history.js · memory.js"]
      F2["dashboard.js · categories.js · settings.js"]
      F3["mindmapBridge.js · navAndShell.js · aiMenuPortal.js · mobileOfflineAndLightbox.js"]
    end
    subgraph Core["modules/core/ (Shared Foundation)"]
      State["state.js (appState · actions · bus)"]
      Dom["domUtils.js (Theme · Modals · HUD)"]
    end
    MM["mindmap.js &amp; mindmapLayouts.js<br/>(Markmap + Balanced/Org Custom SVG)"]
    MainEntry --> Features
    MainEntry --> MM
    Features --> Core
  end

  Preload["Preload Bridge (src/preload/index.js)<br/>Context-Isolated IPC"]
  Renderer <--> Preload

  subgraph MainProc["Main Process (Electron / Node.js)"]
    IPC["src/main/index.js<br/>Window · Tray · Protocol appimg:// · JSZip · IPC"]
    DB["db.js<br/>SQLite (better-sqlite3) + ts-fsrs"]
    AI["ai.js<br/>OpenAI-Compatible Summarizer"]
    Vault["vaultSync.js<br/>One-Way Obsidian Markdown Sync"]
    Offline["offlinePack.js<br/>Self-Contained HTML Exporter"]
    Snap["quitSnapshot.js &amp; assetGuard.js"]
    IPC --> DB
    IPC --> AI
    IPC --> Vault
    IPC --> Offline
    IPC --> Snap
  end

  Preload <--> IPC
  DB --> LocalDisk[("Local App Data<br/>SQLite · Markdown · Attachments")]
  Vault --> ObsVault[("User Obsidian Vault<br/>(Optional One-Way Mirror)")]
```

---

## 📂 项目目录结构

```text
StudyReviewTool/
├── src/
│   ├── main/                         # Electron 主进程（SQLite、FSRS、AI、JSZip 备份、Obsidian 同步、离线包）
│   ├── preload/                      # contextBridge 白名单通信桥
│   ├── shared/                       # 共享双语 i18n、默认分类词表与检索分词
│   └── renderer/                     # 渲染层（index / quick / lightbox 三独立入口）
│       └── src/
│           ├── main.js               # 薄入口装配壳（静态 import + actions 接线）
│           ├── mindmap.js            # Markmap 渲染、视觉重心居中与交互控制
│           ├── mindmapLayouts.js     # 左右平衡图 / 向下组织图自定义 SVG 引擎
│           ├── style.css             # 6 套主题设计系统（内置 Inter 字体）
│           └── modules/
│               ├── core/             # 共享底座（state.js / domUtils.js）
│               └── features/         # 10 个高内聚业务模块（0 循环依赖、0 同级互引）
├── docs/screenshots/                 # README 脱敏实机预览图
├── resources/                        # 14 套应用图标集与发版说明
├── assets/                           # 扩展图标素材
├── .github/workflows/release.yml     # Windows + macOS 双平台自动构建发布工作流
├── electron.vite.config.js           # electron-vite 多入口构建配置
├── electron-builder.yml              # Windows (NSIS/ZIP) + macOS (DMG/ZIP) 打包配置
└── .env.example                      # AI 接口环境变量示例
```

---

## 🛠 源码本地开发与构建

### 环境要求
- **Node.js** >= 20 LTS（推荐 20 / 22）
- **npm** >= 10
- **操作系统**：Windows 10/11（`x64`）与 macOS（Apple Silicon `arm64` / Intel `x64`）

### 安装与命令
```bash
git clone https://github.com/Q952z/StudyReviewTool.git
cd StudyReviewTool
npm install

# 开发模式（热重载，自动按项目目录隔离本地会话）
npm run dev

# 仅构建主进程、预加载脚本与三入口渲染产物
npm run build

# 打包 Windows 双形态发行包（Setup.exe + Portable-win-x64.zip）
npm run dist:win

# 打包 macOS 双架构发行包（arm64 + x64 的 .dmg 与 Portable-mac-*.zip）
npm run dist:mac

# 仅打包免安装目录（输出至 release/win-unpacked/）
npm run pack:dir
```

> **数据目录说明**：开发态默认存储在项目根目录 `./data/`，打包态默认存储在系统标准 `app.getPath('userData')/data`；可通过环境变量 `STUDY_REVIEW_DATA_DIR` 自定义任意存储位置。

---

## 🔒 安全与隐私

- **100% 本地优先**：笔记、附件、个人记忆与 SQLite 主库仅保存在本地磁盘，不包含任何遥测或后台数据上报。
- **上下文隔离**：主进程与渲染进程严格通过 `preload/index.js` 的 `contextBridge` 通信，图片附件通过受限 `appimg://` 自定义协议加载并校验路径防穿越，ZIP 导入具备 Zip Slip 路径穿越拦截与坏库自动回滚保护。
- **密钥隔离**：`.env` 与 `data/` 均已纳入 `.gitignore`，请勿将个人 API Key 或数据库提交至公共仓库。

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源，欢迎自由使用、学习与二次开发。
