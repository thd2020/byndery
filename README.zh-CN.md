<div align="center">

[English](README.md) &middot; **简体中文** &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery 图标">

<h1>Byndery</h1>

<p>
  <strong>把原生多 Shell 终端、文件树、Git 面板和多格式文档编辑器装进同一个窗口。</strong><br>
  用来替代系统默认终端，也适合放在命令行编程工具和 IDE 旁边一起用。
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="最新版本">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 状态">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT 许可证">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="LINUX DO 社区">
  </a>
</p>

<p>
  <a href="#为什么写-byndery">简介</a>
  &nbsp;&middot;&nbsp;
  <a href="#主要功能">主要功能</a>
  &nbsp;&middot;&nbsp;
  <a href="#下载安装">下载安装</a>
  &nbsp;&middot;&nbsp;
  <a href="#命令行与编程代理">命令行与代理</a>
  &nbsp;&middot;&nbsp;
  <a href="#常用快捷键">快捷键</a>
  &nbsp;&middot;&nbsp;
  <a href="#从源码构建">从源码构建</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">更新日志</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery 主界面：同屏显示文件树、终端与文档编辑器" width="960">
  </picture>
</p>

## 为什么写 Byndery

现在很多编程工具都跑在终端里，但日常有一大半时间其实在翻文件目录、看 Git 改动、改 Markdown 文档，或者随手打开日志、表格、Word 和 PDF。为了这些事在资源管理器、终端和编辑器之间来回切很烦人；开一个完整的重型 IDE 又太沉，只用纯终端则看不到手边的文件。

Byndery 用 Tauri v2 和 Rust 写了一个桌面窗口，底层走系统自带的 WebView 和 xterm.js，把多 Shell 终端、文件树、Git 面板和常用文件编辑器收在一处。不需要注册账号，没有遥测，也不绑定任何 AI 服务，你平时怎么用 Claude Code、Codex、Gemini CLI 或普通 Shell，放进来照常跑就行。

名字取自英语里的 *bindery*（装订厂），意思是把零散的纸页装订成一本。直接打开任意文件夹就能干活，配置和历史记录都存放在项目目录之外。

## 主要功能

### 原生多 Shell 终端

- **多种 Shell 同窗混用。** 可以在一个窗口里同时开标签页和任意方向分屏，混跑 PowerShell 7、Windows PowerShell 5.1、Zsh、Git Bash、命令提示符和 WSL。
- **低延迟渲染与完整终端特性。** PTY 数据通过 Tauri 二进制通道传输，Windows 和 Linux 使用 WebGL2 渲染（macOS 使用 DOM 渲染），支持连字、正则搜索（`Ctrl+F`）以及标题、工作目录、超链接、剪贴板、通知和 Shell 集成等常见 OSC 序列。
- **就地提权标签页与 Windows 11 默认终端。** 在普通窗口里可以按 `Alt+Shift+T` 单开一个管理员或 root 标签页，在管理员窗口里也能开普通权限标签页；Windows 11 上还可以直接注册为系统默认终端。
- **本地命令与输出检索（`Ctrl+K`）。** 把执行过的命令和输出存进本地 SQLite 全文索引，按命令或输出关键词都能查，落盘前会自动脱敏常见的密钥和口令。

### 文件树、Git 与日常文件操作

- **安静跳转目录。** 点文件夹只展开不打断终端；点目录旁的 `>_` 按钮（`Alt+Shift+G`）会把当前终端静默切换到该目录，不写入命令历史，也不冲掉敲了一半的命令。需要时也可以打开单向“跟随终端目录”。
- **接近原生资源管理器的拖拽与删除。** 树内拖拽移动文件或文件夹（按住 `Ctrl` 拖拽为复制），拖到编辑器打开，拖到终端粘贴转义后的路径；支持直接拖出到 Windows 资源管理器、桌面或浏览器，也支持把外部文件拖进任意目录。按 `Delete` 进回收站，按 `Shift+Delete` 确认后永久删除。
- **完整的 Git 面板（`Ctrl+Shift+G`）。** 支持按文件或按代码块暂存和取消暂存、安全丢弃改动、提交输入框（含修改上次提交和撤销）、合并冲突处理、多分支 SVG 提交图、分支与储藏管理、远程同步以及编辑器侧栏改动标记。
- **多标签与文本编码支持。** 支持按住 `Ctrl` 或 `Shift` 批量打开、预览标签和固定标签、顶部横向或侧边纵向标签栏、`Ctrl+Shift+T` 恢复已关闭标签，以及类似 VS Code 的**用指定编码重新打开**、**用指定编码保存**和 `LF`、`CRLF` 换行切换，覆盖 UTF-8、UTF-16、GB18030、GBK、Big5、Shift-JIS、EUC-JP、EUC-KR 等 16 种常用编码，Windows 常见的 UTF-16 `.ini`、`.reg`、`.ps1` 和 `.log` 文件会直接进文本编辑而不是十六进制视图。

### 代码辅助、Markdown、Office 与各类查看器

- **所见即所得的无损 Markdown。** 基于 CodeMirror 6，支持可视化、分栏和源码三种视图即时切换，落盘保持原始字节不乱改格式。内置表格编辑、斜杠快捷菜单、KaTeX 公式、Mermaid 图表、提示块、Frontmatter 卡片、剪贴板粘贴或拖入图片、大纲和导出 HTML 与 PDF。
- **开箱支持 70 多种语言和文档浮卡。** 内置高亮、静态检查（包含自定义 XML 校验）、智能折叠、大纲、格式化和悬停文档卡片，涵盖 TypeScript、Python、Rust、Go、C、C++、Java、C#、PowerShell、批处理、Bash、SQL、INI、TOML、YAML、JSON、XML、Dockerfile、Terraform、Zig、Nix 等。支持多层链式符号跳转（如 `os.environ.pop`）、第三方库查询，以及 PowerShell、批处理和 Bash 命令参数的实时反射查询；卡片内点击链接不会意外关闭，可用鼠标侧键或 `Alt+左`、`Alt+右` 前进后退，也能自动发现本机已安装的 LSP（如 `pylsp`、`pyright`、`ruff`、`rust-analyzer`、`typescript-language-server`、`gopls`、`clangd` 等）。
- **按需安装的离线 Office 扩展（`Ctrl+Shift+X`）。** 核心安装包保持小巧且纯 MIT 许可。打开 Word、Excel 或 PowerPoint 文件（`.docx`、`.xlsx`、`.pptx`、`.odt`、`.ods`、`.odp`、`.rtf`）时先提供内置只读预览（含 Word 排版预览与无损隐藏水印），需要编辑时可在扩展栏一键下载经 SHA-256 校验的本地离线扩展：
  - **ONLYOFFICE Suite**（`AGPL-3.0-only`，33.4 MiB）：基于 `x2t-wasm` 的三合一编辑器，配合本机字体服务（支持宋体、黑体、仿宋、楷体等中文别名），适合格式复杂的工程文档。
  - **Univer Sheets**（`Apache-2.0`，2.35 MiB）：轻量表格编辑，配合 Rust `umya-spreadsheet` 无损保留 `.xlsx` 和 `.xlsm` 原有结构。
  - **Umo Editor**（`MIT`，2.87 MiB）与 **PPTist**（`AGPL-3.0-only`，1.64 MiB）：轻量文档与演示文稿编辑，工具栏可随时切换引擎。
- **覆盖常见格式的内置工具。** 自带 **PDF 阅读与批注工具**（表单填写、高亮批注、页面增删）、**表格模式**（`.csv`、`.tsv`）、**SVG 与 Mermaid 预览**、**Jupyter Notebook**（`.ipynb`）、**日志工作室**（支持 Chromium、glog、Windows CBS 和 DISM、Serilog、Syslog、JSONL 及超过 8 MiB 的流式尾部读取）、**配置树检查器**（`.ini`、`.env`、`.toml`、`.yaml`、`.json`、`.xml`、`.reg`）、**证书查看器**（`.pem`、`.crt`、`.der`）、**邮件与日程查看器**（`.eml`、`.ics`、`.vcf`）、**EPUB 阅读器**、**地理数据地图**（`.geojson`、`.kml`、`.gpx`）、**补丁查看器**、**SQLite 数据库浏览器**、**压缩包浏览器**、**字体预览**、音视频播放以及**十六进制与二进制头解析**（ELF、PE、Mach-O、WebAssembly、DER、PNG、PDF、ZIP）。

### 与编程代理配合

- **内置 Claude Code IDE 桥接。** 在本地 `~/.claude/ide/` 启动 WebSocket 服务，在 Byndery 终端里跑 Claude Code 时会自动同步当前选区，按 `Ctrl+L` 可直接发送带行号、表格区域、PDF 页码或 Notebook 单元格的语义引用，并在编辑器里交互式审阅改动。
- **本地 MCP 服务与外部 IDE 联动。** 在**集成**侧栏里可以直接复制 Codex CLI、Gemini CLI、Cursor 或 Windsurf 的配置，通过 `byndery-cli mcp` 或 Streamable HTTP 接入；随时可以按 `Alt+点击` 或 `Ctrl+Shift+O` 跳到 VS Code、Cursor、Zed、JetBrains 或 Neovim。

### 界面风格与当前不足

- **Fluent 2 界面。** 默认采用干净的实底色配分层半透明浮层，图标利落，列表紧凑；支持按需开启 Windows Acrylic、Mica 和 macOS 磨砂透明，修复了 Windows 最大化侵入第三方顶栏的问题；设置、快捷键、配色和扩展详情都在工作台标签页里打开，右上角带有通知中心。
- **目前还不够完善的地方。** Windows 和 macOS 安装包暂未购买商业代码签名，首次打开会触发系统 SmartScreen 或 Gatekeeper 提示。Office 和 Shell 扩展包放在扩展市场按需下载（提供全球与国内镜像），以控制主安装包体积。

## 下载安装

前往 [GitHub Releases](https://github.com/thd2020/byndery/releases/latest) 下载对应平台的安装包：

| 平台 | 架构 | 安装包 | 说明 |
|---|---|---|---|
| **Windows** | x64、ARM64 | NSIS 安装程序（`.exe`） | 系统级安装至 `C:\Program Files\Byndery`，带资源管理器右键菜单、`byndery-cli` 与可选 Windows 11 默认终端 |
| **macOS** | Apple Silicon、Intel | DMG（`Byndery.app`） | 需要 macOS 11 及以上版本 |
| **Linux** | x64、ARM64 | AppImage、`.deb`、`.rpm` | AppImage 支持后台自动更新 |

所有安装包均附带 `.sha256` 校验文件和 GitHub 构建证明。Windows NSIS 和 Linux AppImage 版本会自动检查更新并在安装前核对校验和。更多安装、更新与 Windows 默认终端机制说明见 [`docs/RELEASE.md`](docs/RELEASE.md)。

## 命令行与编程代理

安装包自带 `byndery-cli`，用来控制已打开的窗口、作为 `$EDITOR` 阻塞等待，或转发 stdio MCP 请求。

```bash
byndery-cli .                                # 打开当前目录
byndery-cli src/main.ts:42:5                 # 跳到指定文件的第 42 行第 5 列
byndery-cli --diff old.ts new.ts --wait      # 打开并排对比并等待关闭
byndery-cli --layout reader README.md        # 用阅读布局打开文档
byndery-cli --profile pwsh --new-window      # 用指定 Shell 打开新窗口
byndery --isolated --data-dir /tmp/test      # 启动独立配置目录的隔离实例
```

设为 `$EDITOR` 和 `git difftool`：

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

接入常见编程代理：

- **Claude Code：** 在**集成**侧栏开启 **Claude Code IDE** 后，在 Byndery 终端里直接启动即可自动连接。
- **OpenAI Codex CLI：** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI、Cursor、Windsurf 等 MCP 客户端：** 在**集成**侧栏直接复制对应配置。

## 常用快捷键

macOS 上主要的 `Ctrl` 快捷键对应 `⌘`。所有键位都可以在**设置 → 键盘快捷键**（`Ctrl+K Ctrl+S`）里修改。

### 导航与窗口

| 快捷键 | 功能 |
|---|---|
| `Ctrl+P` | 快速打开文件（`>` 命令、`@` 符号、`:` 行号；`Ctrl+Enter` 或 `→` 在后台标签打开） |
| `F1` 或 `Ctrl+Shift+P` | 打开命令面板 |
| `Ctrl+,` 或 `Ctrl+K Ctrl+S` | 打开设置或快捷键标签页 |
| `Ctrl+Shift+E`、`F`、`G`、`X` | 聚焦文件树、全局搜索、Git 面板或扩展市场 |
| `Ctrl+Shift+T` | 重新打开刚关闭的标签页 |
| `Ctrl+K Enter` 或 `Ctrl+K Shift+Enter` | 固定预览标签页，或置顶当前标签页 |
| `Ctrl+Shift+C` | 复制当前路径 |
| `Delete` 或 `Shift+Delete` | 移到回收站，或永久删除 |
| `Ctrl+Shift+N` | 打开新窗口 |
| `Ctrl+Shift+1`、`2`、`3` | 在工作区、终端和阅读三种布局之间切换 |
| `Alt+Shift+P` | 切换窗口置顶 |
| `Ctrl+B` | 收起或展开侧栏（在 Markdown 内为加粗） |
| `` Ctrl+` `` | 在终端与编辑器之间切换焦点 |

### 终端

| 快捷键 | 功能 |
|---|---|
| `Ctrl+T` 或 `Alt+Shift+T` | 新建终端标签，或新建管理员与 root 标签 |
| `Alt+Shift+=` 或 `Alt+Shift+-` | 向右或向下拆分终端窗格 |
| `Alt+方向键` 或 `Ctrl+Shift+Z` | 在分屏间移动焦点，或放大当前窗格 |
| `Ctrl+W` 或 `Ctrl+F` | 关闭当前窗格或标签，或在终端与编辑器内查找 |
| `Ctrl+K` | 搜索命令历史与输出（在 Markdown 内为插入链接） |
| `Ctrl+Up` 或 `Ctrl+Down` | 跳到上一条或下一条命令提示符 |
| `Ctrl+点击` 或 `Alt+点击` | 在 Byndery 或外部 IDE 中打开终端链接 |
| `Alt+Shift+G` | 将当前终端切换到文件树显示的目录 |

### 编辑器、Markdown 与 Office

| 快捷键 | 功能 |
|---|---|
| `Ctrl+S` 或 `Ctrl+Shift+S` | 保存，或另存为 |
| `Alt+Shift+F` | 格式化文档 |
| `F8`、`Shift+F8`、`Ctrl+Shift+M` | 跳到下一个或上一个问题，或切换问题面板 |
| `Alt+Shift+O` | 切换文档大纲 |
| `F12`、`Alt+F12`、`Shift+F12` | 转到定义、速览定义或速览引用 |
| `Alt+左`、`Alt+右`、鼠标侧键 | 在文档浮卡的历史记录中后退和前进 |
| `F2` 或 `Ctrl+.` | 重命名符号，或快速修复 |
| `Ctrl+E` 或 `Ctrl+\` | 切换可视化与源码视图，或开启分栏预览 |
| `Ctrl+/` | 在 Markdown 中打开斜杠块菜单 |
| `F5` 或 `Ctrl+Enter` | 在 PPTist 中全屏放映 |
| `Ctrl+L` | 将当前文件与选区发送到 Claude Code 或终端 |
| `Ctrl+Shift+O` | 在外部 IDE 中打开当前文件 |

## 从源码构建

### 环境要求

- **Node.js** 22.18 及以上（推荐 24）和 **Rust** 稳定版（1.89 及以上）
- **Linux：** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`（运行 `npm run package` 还需 `patchelf file rpm squashfs-tools`）
- **Windows 打包：** 需要 Visual Studio Build Tools 的 C++ 工作负载（用于编译 `byndery-handoff.exe`）

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

测试、检查与本地打包：

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## 相关文档

- [`CHANGELOG.md`](CHANGELOG.md) — 版本历史与详细更新说明
- [`docs/RELEASE.md`](docs/RELEASE.md) — 安装包、Windows 11 默认终端、自动更新与发布流程
- [`docs/design.md`](docs/design.md) — 架构、设计取舍与路线图
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — 核心与可选扩展的第三方许可证
- [`TRADEMARKS.md`](TRADEMARKS.md) — 名称与图标使用规范

## 许可证与鸣谢

Byndery 的源码采用 [MIT 许可证](LICENSE)。**Byndery** 与 **Holarky** 的名称和图标受 [`TRADEMARKS.md`](TRADEMARKS.md) 约束；第三方库、字体和可选扩展各自保留原有许可证，详见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。

感谢 [LINUX DO](https://linux.do/) 社区提供的技术交流与反馈环境。
