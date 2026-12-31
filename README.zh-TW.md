<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; **繁體中文** &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery 圖示">

<h1>Byndery</h1>

<p>
  <strong>將原生多 Shell 終端機、檔案總管、Git 工作區與多格式文件編輯器整合於單一視窗。</strong><br>
  專為取代系統預設終端機而生，並與命令列程式設計代理和 IDE 並肩運作。
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="最新版本">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 狀態">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT 授權條款">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="LINUX DO 社群">
  </a>
</p>

<p>
  <a href="#為什麼打造-byndery">為什麼打造 Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#核心特色">核心特色</a>
  &nbsp;&middot;&nbsp;
  <a href="#下載與安裝">下載與安裝</a>
  &nbsp;&middot;&nbsp;
  <a href="#命令列與程式設計代理">命令列與代理</a>
  &nbsp;&middot;&nbsp;
  <a href="#常用快速鍵">快速鍵</a>
  &nbsp;&middot;&nbsp;
  <a href="#從原始碼建置">建置方式</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">更新日誌</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery 在單一視窗中同時呈現檔案總管、終端機與編輯器" width="960">
  </picture>
</p>

## 為什麼打造 Byndery

多數命令列程式設計代理都運作在終端機裡，但日常開發有一半的時間其實花在檢視差異、翻閱 Markdown 規格書、打開記錄檔、試算表或 Word 與 PDF 文件，並在檔案管理員、終端機與編輯器之間反覆切換。當你主要在 Shell 中工作時，完整的重型 IDE 顯得笨重；只開獨立終端機，又看不見手邊的專案檔案。

Byndery 以 Tauri v2 與 Rust 打造單一原生視窗，底層使用作業系統內建 WebView 與 xterm.js，將高速多 Shell 終端機、即時同步的檔案樹、完整 Git 原始檔控制面板與多格式編輯器整合在一起。無需註冊帳號、沒有遙測回傳，也不綁定任何內建 AI 服務；無論你原本怎麼使用 Claude Code、Codex、Gemini CLI 或一般 Shell，都能照常流暢運作。

名稱源自英文的 *bindery*（裝訂廠），意指將散落的書頁裝訂成冊。直接開啟任意資料夾即可開始工作，Byndery 會將設定與歷程記錄保存在你的專案目錄之外。

## 核心特色

### 原生多 Shell 終端機

- **多種 Shell 並肩運作。** 在同一個視窗中自由混用分頁與二元樹分割窗格，同時執行 PowerShell 7、Windows PowerShell 5.1、Zsh、Git Bash、命令提示字元與 WSL。
- **低延遲算繪與完整終端機語意。** 透過 Tauri 二進位通道串流 PTY 資料，在 Windows 與 Linux 上使用 WebGL2 算繪（macOS 採用 DOM 算繪），支援程式設計連字、規則運算式搜尋（`Ctrl+F`），以及標題、工作目錄、超連結、剪貼簿、通知與 Shell 整合等完整 OSC 序列。
- **就地提權分頁與 Windows 11 預設終端機。** 可於標準視窗內直接開啟系統管理員或 root 分頁（`Alt+Shift+T`），也可於系統管理員視窗中開啟標準權限分頁，並可選擇將 Byndery 登錄為 Windows 11 系統預設終端機。
- **可搜尋的命令記憶（`Ctrl+K`）。** 將執行過的命令與輸出存入本機 SQLite FTS5 全文索引，無論依命令文字或輸出內容都能快速檢索，且資料寫入磁碟前會自動遮蔽常見機密資訊。

### 檔案總管、Git 與日常檔案作業

- **無干擾的目錄切換。** 按一下資料夾僅展開樹狀結構而不中斷終端機；按一下 `>_`（`Alt+Shift+G`）即可將使用中的終端機靜默切換至該目錄，不汙染 Shell 歷程記錄，也不會洗掉打到一半的指令；需要時也可開啟單向*跟隨終端機資料夾*。
- **比擬檔案總管的拖曳與永久刪除。** 在樹狀檢視內拖曳即可移動檔案與資料夾（按住 `Ctrl` 拖曳為複製），拖放至編輯器開啟，或拖放至終端機貼上已跳脫的 Shell 路徑；支援透過作業系統原生拖曳直接拖出至 Windows 檔案總管、桌面或瀏覽器，也可將外部檔案拖入任意資料夾。按 `Delete` 移至資源回收筒（或垃圾桶），按 `Shift+Delete` 經確認後永久刪除。
- **完整的 Git 原始檔控制（`Ctrl+Shift+G`）。** 支援依檔案或變更區塊暫存與取消暫存、安全捨棄變更、含修改上次提交與復原功能的提交撰寫器、合併衝突處理（*我方*與*對方*）、多分支 SVG 提交圖、分支與貯藏管理、領先與落後遠端同步，以及編輯器裝訂邊差異指示。
- **多分頁與文字編碼工作流程。** 支援 `Ctrl+按一下` 與 `Shift+按一下` 批次開啟、預覽分頁與釘選分頁、水平或 NavigationView 垂直分頁列、`Ctrl+Shift+T` 重新開啟已關閉分頁，以及比照 VS Code 的**以其他編碼重新開啟**、**以其他編碼儲存**與 `LF` 或 `CRLF` 行尾字元選擇器，完整涵蓋 16 種編碼（UTF-8、UTF-8 含 BOM、UTF-16 LE 與 BE、GB18030、GBK、Big5、Shift-JIS、EUC-JP、EUC-KR、Windows-1252、Windows-1251、ISO-8859-1 與 ISO-8859-2），讓 Windows 常見的 UTF-16 `.ini`、`.reg`、`.ps1` 與 `.log` 檔案直接於文字編輯器開啟，不再誤判為十六進位檢視。

### 程式碼智慧、Markdown、Office 與全格式預覽

- **無損所見即所得 Markdown。** 建構於 CodeMirror 6 之上，可在視覺、分割與原始碼模式間即時切換，確保 Markdown 檔案在 Git 中維持位元組精確；內建互動表格、斜線命令選單、KaTeX 數學公式、Mermaid 圖表、標註區塊、前置中繼資料卡片、剪貼簿貼上與拖放圖片、文件大綱，以及 HTML 與 PDF 匯出。
- **免設定支援 70 種以上語言與正式 IDE 快速文件。** 內建語法突顯、靜態檢查（含自訂廠商 XML 驗證）、智慧摺疊、大綱、格式化與懸停快速文件，涵蓋 TypeScript、Python、Rust、Go、C、C++、Java、C#、PowerShell、Batch、Bash、SQL、INI、TOML、YAML、JSON、XML、Dockerfile、Terraform、Zig、Nix 等語言。懸停即可查詢區域符號、多層鏈式呼叫（`os.environ.pop`）、外部套件（Python 標準函式庫、`site-packages`、`node_modules`、Cargo、Go），以及 PowerShell、Batch 與 Bash 命令和旗標（`Start-Process "wt.exe" -Verb RunAs`）；可用滑鼠側鍵或 `Alt+向左鍵`、`Alt+向右鍵` 在成員之間前進後退，並自動探索本機已安裝的 LSP 伺服器（`pylsp`、`pyright`、`basedpyright`、`ruff`、`rust-analyzer`、`typescript-language-server`、`gopls`、`clangd` 等）。
- **透過選用擴充功能實現離線 MS Office 編輯（`Ctrl+Shift+X`）。** 核心安裝程式保持精簡且純 MIT 授權。開啟 Word、Excel 或 PowerPoint 檔案（`.docx`、`.xlsx`、`.pptx`、`.odt`、`.ods`、`.odp`、`.rtf`）時即刻顯示高速內建唯讀預覽（含 Word 排版 `docx-preview` 與非破壞性隱藏浮水印），需要編輯時可一鍵安裝經 SHA-256 驗證、透過權杖驗證本機迴路運作的 100% 離線隔離擴充功能：
  - **ONLYOFFICE Suite**（`AGPL-3.0-only`，33.4 MiB）— 透過 `x2t-wasm` 與 Byndery 本機系統字型伺服器（含中文 GB2312 字型別名）提供 Word、Excel 與 PowerPoint 三合一編輯，勝任版面複雜的工程文件。
  - **Univer Sheets**（`Apache-2.0`，2.35 MiB）— 輕量級 Excel 編輯器，搭配 Rust `umya-spreadsheet` 精準往返儲存 `.xlsx` 與 `.xlsm`。
  - **Umo Editor**（`MIT`，2.87 MiB）與 **PPTist**（`AGPL-3.0-only`，1.64 MiB）— 輕量級 Word 與 PowerPoint 編輯器，並提供工具列即時引擎切換器。
- **幾乎涵蓋資料夾內各種檔案的內建工作室與檢視器。** 原生 **PDF 工作室**（閱讀檢視、AcroForm 表單填寫、註解、頁面編輯）、**分隔資料表格**（`.csv`、`.tsv`）、**SVG 與 Mermaid 工作室**、**Jupyter Notebook**（`.ipynb`）、**記錄工作室**（支援 Chromium、glog、Windows CBS 與 DISM、Serilog、Syslog、JSONL，以及超過 8 MiB 的串流尾端讀取）、**組態檢查器**（`.ini`、`.env`、`.toml`、`.yaml`、`.json`、`.xml`、`.reg`）、**憑證檢查器**（`.pem`、`.crt`、`.der`）、**郵件與行事曆檢視器**（`.eml`、`.ics`、`.vcf`）、**EPUB 閱讀器**、**地理資料地圖**（`.geojson`、`.kml`、`.gpx`）、**修補檔檢視器**、**SQLite 檢查器**、**封存檔瀏覽器**、**字型樣本**、媒體播放器，以及**十六進位與二進位檢查器**（解析 ELF、PE、Mach-O、WebAssembly、DER、PNG、PDF 與 ZIP）。

### 專為與程式設計代理並肩運作打造

- **原生 Claude Code IDE 橋接器。** 於本機 `~/.claude/ide/` 啟動 WebSocket 伺服器，讓 Claude Code 自動取得即時編輯器選取範圍、透過 `Ctrl+L` 傳送語意參照（`@path#L3-9`、`@book.xlsx#Sheet1!A1:D10`、`@doc.pdf#p4`、`@nb.ipynb#cell-2`），並於編輯器內互動式接受或拒絕差異變更。
- **通用本機 MCP 伺服器與外部 IDE 交接。** 從**整合功能**側邊欄即可透過 `byndery-cli mcp` 或 Streamable HTTP 連線 Codex CLI、Gemini CLI、Cursor 或 Windsurf，並隨時按 `Alt+按一下` 或 `Ctrl+Shift+O` 切換至 VS Code、Cursor、Zed、JetBrains 或 Neovim。

### 沉靜克制的介面與誠實的取捨

- **Fluent 2 工作台。** 預設採用俐落純色表面搭配分層半透明浮層、銳利圖示與精簡 `24 px` 清單；可依需求啟用 Windows Acrylic、Mica 與 macOS Vibrancy（嚴格限制 Win32 最大化工作區邊界）；設定、鍵盤快速鍵、色彩配置與擴充功能詳細資料皆於工作台分頁中開啟，右上角並設有**通知中心**。
- **目前的未盡之處。** Windows 與 macOS 安裝程式尚未進行商業程式碼簽章，首次啟動時 Windows SmartScreen 或 macOS Gatekeeper 會顯示安全性提示。選用的 Office 與 Shell 擴充套件採按需下載（提供全球與中國大陸鏡像站），以維持核心安裝程式輕巧。

## 下載與安裝

請至 [GitHub Releases](https://github.com/thd2020/byndery/releases/latest) 下載最新版安裝程式：

| 平台 | 架構 | 安裝套件 | 說明 |
|---|---|---|---|
| **Windows** | x64、ARM64 | NSIS 安裝程式（`.exe`） | 全機安裝（`C:\Program Files\Byndery`）、檔案總管右鍵選單、`byndery-cli`、選用 Windows 11 預設終端機 |
| **macOS** | Apple Silicon、Intel | DMG（`Byndery.app`） | 需要 macOS 11 或更新版本 |
| **Linux** | x64、ARM64 | AppImage、`.deb`、`.rpm` | AppImage 支援背景自動更新 |

每一項發行產物皆隨附 `.sha256` 總和檢查碼與 GitHub 建置證明。Windows NSIS 與 Linux AppImage 版本會自動檢查更新，並在安裝前驗證 SHA-256 雜湊摘要。關於安裝程式、自動更新與 Windows 預設終端機的詳細說明，請參閱 [`docs/RELEASE.md`](docs/RELEASE.md)。

## 命令列與程式設計代理

所有安裝套件皆隨附 `byndery-cli`，用於控制執行中的視窗、作為 `$EDITOR` 阻塞等待編輯完成，以及透過 stdio 代理 MCP 連線。

```bash
byndery-cli .                                # 開啟目前資料夾
byndery-cli src/main.ts:42:5                 # 跳至指定檔案的第 42 行第 5 欄
byndery-cli --diff old.ts new.ts --wait      # 開啟並排差異並等待關閉
byndery-cli --layout reader README.md        # 以閱讀器版面配置開啟文件
byndery-cli --profile pwsh --new-window      # 以指定 Shell 開啟新視窗
byndery --isolated --data-dir /tmp/test      # 啟動獨立資料目錄的隔離執行個體
```

將 Byndery 設為 `$EDITOR` 與 `git difftool`：

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

連線程式設計代理：

- **Claude Code：** 在**整合功能**側邊欄啟用 **Claude Code IDE** 後，於 Byndery 終端機內執行即可自動連線。
- **OpenAI Codex CLI：** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI、Cursor、Windsurf 與其他 MCP 用戶端：** 直接從**整合功能**側邊欄複製現成組態並貼上。

## 常用快速鍵

在 macOS 上，主要的 `Ctrl` 快速鍵改用 `⌘`。所有按鍵繫結皆可在**設定 → 鍵盤快速鍵**（`Ctrl+K Ctrl+S`）中編輯。

### 導覽與視窗

| 快速鍵 | 動作 |
|---|---|
| `Ctrl+P` | 移至檔案（`>` 命令、`@` 符號、`:` 行號；按 `Ctrl+Enter` 或 `→` 於背景分頁開啟） |
| `F1` 或 `Ctrl+Shift+P` | 顯示所有命令 |
| `Ctrl+,` 或 `Ctrl+K Ctrl+S` | 開啟設定或鍵盤快速鍵分頁 |
| `Ctrl+Shift+E`、`F`、`G`、`X` | 聚焦檔案總管、搜尋與取代、原始檔控制或擴充功能 |
| `Ctrl+Shift+T` | 重新開啟已關閉的編輯器分頁 |
| `Ctrl+K Enter` 或 `Ctrl+K Shift+Enter` | 保持預覽分頁開啟，或釘選使用中的分頁 |
| `Ctrl+Shift+C` | 複製使用中的路徑 |
| `Delete` 或 `Shift+Delete` | 移至資源回收筒（垃圾桶），或永久刪除 |
| `Ctrl+Shift+N` | 開啟新視窗 |
| `Ctrl+Shift+1`、`2`、`3` | 在工作區、終端機與閱讀器版面配置之間切換 |
| `Alt+Shift+P` | 切換永遠在最上層 |
| `Ctrl+B` | 切換側邊欄（在 Markdown 內為切換粗體） |
| `` Ctrl+` `` | 在終端機與編輯器之間切換焦點 |

### 終端機

| 快速鍵 | 動作 |
|---|---|
| `Ctrl+T` 或 `Alt+Shift+T` | 新增終端機分頁，或新增系統管理員與 root 分頁 |
| `Alt+Shift+=` 或 `Alt+Shift+-` | 向右或向下分割使用中的終端機窗格 |
| `Alt+方向鍵` 或 `Ctrl+Shift+Z` | 在分割窗格之間移動焦點，或放大使用中的窗格 |
| `Ctrl+W` 或 `Ctrl+F` | 關閉聚焦的窗格或分頁，或在終端機與編輯器中尋找 |
| `Ctrl+K` | 搜尋命令記憶（在 Markdown 內為插入連結） |
| `Ctrl+Up` 或 `Ctrl+Down` | 跳至上一條或下一條命令提示字元 |
| `Ctrl+按一下` 或 `Alt+按一下` | 在 Byndery 或外部 IDE 中開啟終端機連結 |
| `Alt+Shift+G` | 將使用中的終端機切換至檔案總管顯示的資料夾 |

### 編輯器、Markdown 與 Office

| 快速鍵 | 動作 |
|---|---|
| `Ctrl+S` 或 `Ctrl+Shift+S` | 儲存，或另存新檔 |
| `Alt+Shift+F` | 格式化文件 |
| `F8`、`Shift+F8`、`Ctrl+Shift+M` | 移至下一個或上一個問題，或切換問題面板 |
| `Alt+Shift+O` | 切換文件大綱 |
| `F12`、`Alt+F12`、`Shift+F12` | 移至定義、預覽定義或預覽參考 |
| `Alt+向左鍵`、`Alt+向右鍵`、滑鼠第 4 鍵、滑鼠第 5 鍵 | 在快速文件歷程記錄中後退與前進 |
| `F2` 或 `Ctrl+.` | 重新命名符號，或快速修正 |
| `Ctrl+E` 或 `Ctrl+\` | 切換視覺或檢查器與原始碼檢視，或開啟分割預覽 |
| `Ctrl+/` | 在 Markdown 中開啟斜線區塊選單 |
| `F5` 或 `Ctrl+Enter` | 在 PPTist 中進入全螢幕簡報者模式 |
| `Ctrl+L` | 將使用中的檔案與選取範圍傳送至 Claude Code 或終端機 |
| `Ctrl+Shift+O` | 在外部 IDE 中開啟使用中的檔案 |

## 從原始碼建置

### 事前準備

- **Node.js** 22.18 以上（建議 24）與 **Rust** 穩定版（1.89 以上）
- **Linux：** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`（執行 `npm run package` 另需 `patchelf file rpm squashfs-tools`）
- **Windows 封裝：** 需安裝具備 C++ 工作負載的 Visual Studio Build Tools（用於編譯 `byndery-handoff.exe`）

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

測試、靜態檢查與本機封裝：

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## 相關文件

- [`CHANGELOG.md`](CHANGELOG.md) — 版本歷程記錄與詳細更新說明
- [`docs/RELEASE.md`](docs/RELEASE.md) — 安裝程式、Windows 11 預設終端機交接、自動更新與發行流程
- [`docs/design.md`](docs/design.md) — 架構、設計決策與發展藍圖
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — 核心與選用擴充功能的第三方授權條款
- [`TRADEMARKS.md`](TRADEMARKS.md) — 名稱與標誌使用規範

## 授權條款

Byndery 的原始碼依據 [MIT 授權條款](LICENSE) 釋出。**Byndery** 與 **Holarky** 名稱與標誌受 [`TRADEMARKS.md`](TRADEMARKS.md) 規範；第三方函式庫、字型與選用擴充功能各自保留其原有授權條款，詳見 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。

社群討論歡迎前往 [LINUX DO](https://linux.do/)。
