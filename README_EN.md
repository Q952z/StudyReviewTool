<div align="center">

# StudyReviewTool

**Local-First Personal Review Journal, Interactive Mind Map & FSRS Memory Desktop App — Built for Study, Work & Everyday Life**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-10B981.svg)](https://github.com/Q952z/StudyReviewTool/releases)
[![Electron](https://img.shields.io/badge/Electron-43-47848F.svg)](https://www.electronjs.org/)
[![Vite](https://img.shields.io/badge/electron--vite-5-646CFF.svg)](https://electron-vite.org/)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57.svg)](https://github.com/WiseLibs/better-sqlite3)
[![FSRS](https://img.shields.io/badge/Spaced%20Repetition-ts--fsrs-10B981.svg)](https://github.com/open-spaced-repetition/ts-fsrs)

[简体中文](./README.md) | **English**

</div>

---

## ✨ Why StudyReviewTool?

**StudyReviewTool** is a **100% local-first** desktop space built for students, professionals, and anyone who enjoys capturing life and growth—whether it is **study notes, work reflections, book highlights, or quiet daily mood journals**. It connects **instant capture → structured AI summarization & mind maps → FSRS spaced repetition → visual progress dashboard → Obsidian Vault sync** in one calm, frictionless daily workflow:

- **🔒 100% Local-First & True Data Ownership**: Every note, image/document attachment, Markdown backup, and FSRS schedule lives strictly on your own disk (local SQLite + folders). Zero cloud accounts, zero telemetry, and works completely offline—**even without an AI API key, it functions as a full-featured local review journal, mind mapper, and flashcard app.**
- **⚡ Capture-to-Knowledge Closed Loop**: Summon the floating Quick-Capture bar anywhere via global shortcut (`Alt+Shift+Q` / `⌘+Shift+Q`) to jot down a meeting takeaway, book quote, or bedtime reflection, paste screenshots or attach PDF/Word files, and optionally run 1-click AI summarization to generate interactive **Right Tree / Balanced / Org-Chart** mind maps with high-DPI PNG export.
- **🔁 Scientific Memory Retention (FSRS Spaced Repetition)**: Review takeaways automatically become flashcards scheduled by modern `ts-fsrs`. Supports tag filtering, 3-level recall ratings, Free Browse mode, daily reminders, and 1-click **single-file offline HTML export** for Wi-Fi-free review on iPad/iPhone with progress re-import.
- **📊 Visual Review Dashboard & Multi-View History**: Track annual contribution heatmaps (click any day to drill down), review streaks, category donut charts, top tag rankings, and "On This Day" flashbacks—plus Weekly / Monthly / Yearly / All history views with Timeline, Mind Map, Period Summaries, and Action Items.
- **🔗 Ecosystem Sync & Safe Migration**: One-way real-time mirror sync into your local **Obsidian Vault** (strictly preserving your manual edits below protection anchors); fast built-in cross-platform `.zip` backup & restore (with corrupted-DB pre-check and automatic rollback on failure); and LAN QR-code mobile companion capture.
- **🎨 Crafted Desktop Polish on Windows & macOS**: Native builds for **Windows (`x64`)** and **macOS (`Apple Silicon arm64` & `Intel x64`)**, instant Chinese/English switching, bundled `Inter` variable typography, 6 themes (Light/Dark × 3 accents), unified rounded linear icons, minimalist bottom-right `⋮` row menus, and an optional **Top Pixel Dino Runner easter egg** (easily toggled on or off anytime in **Settings → Appearance** for a pure minimalist top bar).

---

## 🖼 Screenshots

| Daily Review & Interactive Mind Maps | FSRS Spaced-Repetition Review |
| :---: | :---: |
| ![Daily Review & Mindmap](./docs/screenshots/today-mindmap.png) | ![FSRS Memory Review](./docs/screenshots/memory-history.png) |

| Annual Heatmap Dashboard | Dark Mode & Category/Tag Manager |
| :---: | :---: |
| ![Dashboard Heatmap](./docs/screenshots/dashboard.png) | ![Dark Mode & Settings](./docs/screenshots/dark-settings.png) |

---

## 🚀 Quick Start for Beginners (3 Minutes)

No coding required—follow these 4 simple steps to get started:

### Step 1 · Download & Install

Head to **[GitHub Releases](https://github.com/Q952z/StudyReviewTool/releases)** and grab the package for your OS:

- **Windows**:
  - Recommended **Installer**: `StudyReviewTool-Setup-<version>-x64.exe` — wizard setup with custom install folder and standard Windows Uninstall entry (uninstalling **keeps your local notes intact by default**).
  - Or **Portable Archive**: `StudyReviewTool-Portable-<version>-win-x64.zip` — unzip and launch immediately with no installation.
- **macOS**:
  - Apple Silicon (M1 / M2 / M3 / M4): `StudyReviewTool-<version>-mac-arm64.dmg`
  - Intel Mac: `StudyReviewTool-<version>-mac-x64.dmg`
  - Drag the app into `/Applications`. Because community open-source builds are unsigned, if macOS Gatekeeper warns *"App is damaged"* or *"Unverified developer"* on first launch, run this single command once in Terminal:
    ```bash
    xattr -cr /Applications/StudyReviewTool.app
    ```

### Step 2 · First-Launch Setup

1. **Zero-Config Ready**: Launch and start writing notes, tagging topics, viewing mind maps, and reviewing flashcards immediately—**no account or API key required**.
2. **Optional · 1-Minute AI Setup**: To enable 1-click AI summarization and period reports, open **Settings → AI Model**, choose DeepSeek or any OpenAI-compatible provider, paste your API key, click **Test Connection**, and save.
3. **Optional · Obsidian Vault Sync**: If you use Obsidian, go to **Settings → Data & Tags** and pick your local Vault folder—StudyReviewTool mirrors your daily notes and cards one-way without ever overwriting your handwritten notes.

### Step 3 · Recommended 3-Step Daily Routine

1. **Capture Anytime**: Whenever a meeting takeaway, inspiring book quote, or bedtime reflection crosses your mind, press **`Alt + Shift + Q`** (macOS: **`⌘ + Shift + Q`**) for the floating Quick-Capture bar—or type/paste an image on the Home screen and click **Save Only** in seconds without breaking flow.
2. **5-Minute Evening Wrap-Up**: Before winding down, open **Today**, click **AI Summary** on notes you want distilled (or refine bullet points manually) to build an interactive mind map and auto-generate flashcards, then organize them under Life, Work, Reading, or Growth categories.
3. **Review in Spare Moments**: Visit **Memory Review** to clear today's due FSRS flashcards (*Forgot / Fuzzy / Mastered*); at the end of the week or month, generate a **Period Summary** in **History** and admire your full-year streak on the **Dashboard** heatmap.

### Step 4 · Moving to a New Computer

1. On your old machine, go to **Settings → Data & Tags** and click **Export All Data** to save a single `.zip` backup (includes SQLite DB, Markdown files, all images, and document attachments).
2. On your new Windows PC or Mac, install StudyReviewTool, click **Import Data** in the same panel, and select your `.zip` for a lossless 1-click restore (automatically checks database integrity beforehand and rolls back safely if an archive is corrupted).

---

## 🏗 Architecture (For Developers)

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

## 📂 Project Layout

```text
StudyReviewTool/
├── src/
│   ├── main/                         # Electron Main Process (SQLite, FSRS, AI, JSZip Backup, Obsidian Sync, Offline Pack)
│   ├── preload/                      # Context-isolated IPC bridge
│   ├── shared/                       # Shared i18n dictionaries, starter taxonomy & search tokenizer
│   └── renderer/                     # Multi-entry Renderer (index / quick / lightbox)
│       └── src/
│           ├── main.js               # Thin entry shell (static imports + action wiring)
│           ├── mindmap.js            # Markmap engine & visual-centroid centering
│           ├── mindmapLayouts.js     # Balanced & Org-Chart custom SVG layout engine
│           ├── style.css             # 6-theme design system with bundled Inter font
│           └── modules/
│               ├── core/             # state.js & domUtils.js
│               └── features/         # 10 decoupled feature modules (0 cycles, 0 peer imports)
├── docs/screenshots/                 # Sanitized desktop preview screenshots
├── resources/                        # 14 app icon themes & release notes
├── assets/                           # Additional icon assets
├── .github/workflows/release.yml     # Automated Windows + macOS GitHub Release workflow
├── electron.vite.config.js           # electron-vite build configuration
├── electron-builder.yml              # Dual-platform packaging configuration (NSIS/DMG/ZIP)
└── .env.example                      # AI provider environment template
```

---

## 🛠 Build From Source

### Prerequisites
- **Node.js** >= 20 LTS (20 / 22 recommended)
- **npm** >= 10
- **OS**: Windows 10/11 (`x64`) & macOS (Apple Silicon `arm64` / Intel `x64`)

### Install & Build
```bash
git clone https://github.com/Q952z/StudyReviewTool.git
cd StudyReviewTool
npm install

# Start development mode (auto-isolates dev userData so it runs cleanly alongside an installed build)
npm run dev

# Build production bundles (main, preload, 3 renderer entries)
npm run build

# Build Windows release artifacts (Setup.exe + Portable-win-x64.zip)
npm run dist:win

# Build dual-architecture macOS artifacts (arm64 & x64 .dmg + Portable-mac-*.zip)
npm run dist:mac

# Package unpacked desktop directory into release/win-unpacked/
npm run pack:dir
```

> **Data Location**: In development mode, data defaults to `./data/`. In packaged builds, data defaults to Electron's `app.getPath('userData')/data`. Override anytime via `STUDY_REVIEW_DATA_DIR`.

---

## 🔒 Privacy & Security

- **Local-First Storage**: All notes, SQLite files, personal memory cards, and attachments remain strictly on your device with zero telemetry.
- **Process Isolation**: Renderer communicates with Node/SQLite solely through `preload/index.js` (`contextBridge`), local images load via a path-validated `appimg://` custom protocol, and `.zip` imports guard against Zip Slip traversal plus corrupted-DB rollback.
- **Secret Hygiene**: `.env` and `data/` are ignored in `.gitignore` so API keys and personal notes are never committed.

---

## 📄 License

Released under the [MIT License](./LICENSE).
