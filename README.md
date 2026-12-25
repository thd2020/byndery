<div align="center">

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery icon">

<h1>Byndery</h1>

<p>
  <strong>A fast native terminal, file explorer, IDE-grade Source Control panel, and multi-format Markdown &amp; Office workspace.</strong><br>
  Built to replace your default terminal and work beside coding agents and IDEs.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="Latest release">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI status">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT License">
  </a>
</p>

<p>
  <a href="#overview">Overview</a>
  &nbsp;&middot;&nbsp;
  <a href="#features">Features</a>
  &nbsp;&middot;&nbsp;
  <a href="#installation">Installation</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-and-coding-agents">CLI &amp; Agents</a>
  &nbsp;&middot;&nbsp;
  <a href="#keyboard-shortcuts">Shortcuts</a>
  &nbsp;&middot;&nbsp;
  <a href="#building-from-source">Build from Source</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

> **2026-12-25:** Added an opt-in **ONLYOFFICE Suite** 3-in-1 Optional Extension (`office-onlyoffice`, `AGPL-3.0-only` with Section 7 intact branding · 33.4 MiB) for 100%-offline high-fidelity Word, Excel, and PowerPoint editing via `x2t-wasm` and Byndery's local OS font server (with Chinese GB2312 aliases, No-Squares character fallback, and live toolbar multi-engine switching alongside **Univer Sheets** Apache-2.0 · 2.35 MiB, **Umo Editor** MIT · 2.87 MiB, and **PPTist** AGPL-3.0-only · 1.64 MiB). Also added a built-in lazy `docx-preview` (`Apache-2.0`) styled read-only Word fallback with a streaming DOCX complexity guard (protecting Umo Editor on massive multi-table documents), adaptive size-scaled Office RPC timeouts with `load-progress` heartbeats and late-load recovery, and token-scoped loopback file streaming—building on the authenticated local loopback Office runtime, Rust `umya-spreadsheet` surgical `.xlsx`/`.xlsm` round-trip, keep-alive Office tabs, built-in **PDF Studio**, **Delimited** (`.csv`/`.tsv`), **Google Workspace cloud shortcuts**, **Live Split SVG & Mermaid Studio**, and native **Jupyter Notebook** (`.ipynb`).
>
> **2026-12-23:** Added a direct `>_` terminal jump button (`Alt+Shift+G`) and breadcrumb terminal actions on the file tree's displayed root folder, plus zero-copy binary file I/O, Windows `~$` Office lock awareness, live external reload, and built-in **PDF Studio** (`.pdf`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery showing the file explorer, terminal, and editor in one window" width="960">
  </picture>
</p>

## Overview

Byndery brings a native multi-shell terminal, a synced file explorer, an IDE-grade Git Source Control panel, a lossless WYSIWYG Markdown and multi-format code editor, and in-place binary/media/data previews into one desktop window. It runs on Tauri v2 with a Rust backend, the operating system's native web view, and an xterm.js terminal renderer (WebGL2 on Windows and Linux, DOM on macOS). There is no account requirement, no telemetry, and no built-in AI lock-in: you run whatever shells, editors, and coding agents you already use.

The name comes from a *bindery*, the workshop where loose sheets are sewn into one book. Any folder opens as it is, while Byndery keeps its own settings and history outside your projects.

## Features

### Multi-shell native terminal

- **Side-by-side shells in one window.** Run tabs and binary-tree split panes across PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, Command Prompt, and WSL without switching apps.
- **Fast binary I/O and rich terminal protocols.** PTY output streams over binary Tauri channels with async Rust I/O, WebGL2 rendering on Windows/Linux (DOM renderer on macOS for WKWebView reliability), ligatures, floating regex search (`Ctrl+F`), and support for OSC 0, 2, 7, 8, 9, 52, 99, 133, 633, 777 and DECSET 1004.
- **In-place privilege control.** Open Administrator or root tabs inside a standard window (`Alt+Shift+T`, `Ctrl+click`, or the shield button), or open standard-privilege tabs inside an elevated Windows window through an authenticated ConPTY broker.
- **Windows 11 Default Terminal.** On Windows 11 22H2 and later, console programs started from Start, File Explorer, or Run can open directly in Byndery.

### File explorer and IDE-grade Source Control

- **Synced navigation without shell noise.** Click a folder to expand it, click the row's `>_` button—or the path bar's own `>_` button (`Alt+Shift+G`) and breadcrumb context menu for the displayed root folder (such as `~`)—to jump the active terminal into that directory silently (preserving half-typed commands and keeping history clean in PowerShell, Zsh, and Bash), or enable one-way *Follow Terminal Folder*.
- **Dialect-aware path handling.** Dragging or pasting paths converts them to match the active shell (`C:\x`, `/c/x`, or `/mnt/c/x`).
- **Full Git workspace (`Ctrl+Shift+G`).** Stage or unstage individual files and diff hunks, discard working-tree edits safely without touching staged changes, compose commits with live subject-length hints, Amend, Commit & Push, and Undo Last Commit, resolve merge/rebase conflicts (`Ours`/`Theirs`), browse a multi-lane SVG commit graph with instant history search, switch/create/delete/merge branches from the panel or status bar switcher, push/pull/fetch with Ahead/Behind sync counts, manage stashes, and track Git gutter indicators right in the editor.
- **Built-in agent review.** Inspect working-tree and Agent Session baseline changes with inline and side-by-side diffs powered by `@codemirror/merge`.

### Multi-format editor, standard lint, and language extensions

- **Lossless WYSIWYG Markdown.** Switch between Visual, Split, and Source views in under a millisecond on top of CodeMirror 6 so Markdown edits remain byte-exact on disk. Includes in-place tables, `/` slash menu, floating selection toolbar, block drag handles, GitHub Alerts, foldable callouts, KaTeX math, Mermaid diagrams, collapsible YAML/TOML frontmatter cards, image drop/paste, Document Outline, and HTML/PDF export.
- **30+ built-in code and config formats with instant standard lint.** Open TypeScript, JavaScript, Rust, Python, Go, C/C++, Java, C#, PHP, HTML, CSS/SCSS/LESS, SQL, JSON/JSONC, YAML, TOML, XML, INI/dotenv, Shell, PowerShell, Dockerfile, Makefile, and more with syntax highlighting, live Code Outline (`Alt+Shift+O`), Problems panel (`Ctrl+Shift+M`, `F8`), safe built-in formatting (`Alt+Shift+F`, optional Format on Save), and instant standard diagnostics (syntax errors, duplicate keys, YAML tabs, TOML headers, CSV ragged rows, Makefile space recipes, merge conflict markers, and unclosed brackets/strings).
- **Language Extensions for heavy analysis and niche grammars.** Install optional packs from **Settings → Extensions** to add declarative syntax grammars (`Zig`, `Nix`, `HCL/Terraform`, `Protobuf`, `GraphQL`, `Solidity`, `GLSL`, `WGSL`, `Typst`, `LaTeX`, `R`, `Julia`) or connect per-language LSP servers (`rust-analyzer`, `typescript-language-server`, `pyright`, `gopls`, `clangd`) for cross-file type checking, hover docs, autocomplete, and Go to Definition (`F12`).
- **Focused layouts.** Switch between **Workspace**, **Terminal**, and **Reader** modes (`Ctrl+Shift+1..3`) and pin the window Always-on-Top (`Alt+Shift+P`). Terminal `path:line:col` links open directly in the editor (`Ctrl+click`), and open files reload with line highlights when edited on disk.

### Office extensions, PDF, data, notebooks, and binary/media previews

- **Full offline MS Office editing via Optional Extensions (`Settings → Extensions`).** Core installers stay lean and MIT-clean: opening `.xlsx`/`.xlsm`/`.xlsb`/`.xls`/`.ods`, `.docx`/`.docm`/`.dotx`/`.doc`/`.odt`/`.rtf`, or `.pptx`/`.pptm`/`.ppsx`/`.ppt`/`.odp` renders a fast built-in read-only preview—including a lazy-loaded, DOM-sanitized `docx-preview` (`Apache-2.0`) styled paginated preview for `.docx` files and a streaming DOCX complexity guard that protects lightweight HTML editors from timing out or flattening massive multi-table documents—with one-click install, live tab hot-upgrade, and a toolbar **Engine Switcher** across four isolated, 100%-offline loopback-served editor extensions:
  - **ONLYOFFICE Suite** (`AGPL-3.0-only` + Section 7 intact branding, 33.4 MiB; explicit consent modal before install) — 3-in-1 high-fidelity offline Word, Excel, and PowerPoint editor powered by client-side `x2t-wasm` plus Byndery's local OS font server (`fontdb` + SFNT/TTC `g_fonts_selection_bin`, Chinese GB2312 font aliases, and No-Squares glyph fallback), handling multi-megabyte engineering `.docx` files (including 40+ MB XML / 180+ tables, Track Changes, headers/footers, and landscape sections) alongside `.xlsx`/`.xlsm`/`.ods` and `.pptx`/`.odp`.
  - **Univer Sheets** (`Apache-2.0`, 2.35 MiB) — lightweight Excel workbooks with 400+ formulas, filtering, conditional formatting, dark/light theme sync, and Rust `umya-spreadsheet` surgical `.xlsx`/`.xlsm` round-trip (preserving charts, images, and `.xlsm` VBA macros while stripping VBA cleanly on Save As `.xlsx`).
  - **Umo Editor** (`MIT`, 2.87 MiB) — lightweight paginated Word documents with ribbon toolbar, tables, headers/footers, native `.rtf` import/export, `.docx`/`.doc`/`.odt` support, and Markdown/HTML export.
  - **PPTist** (`AGPL-3.0-only`, 1.64 MiB; explicit consent modal before install; upstream UI in Simplified Chinese) — lightweight PowerPoint presentations with vector shapes, charts, tables, dark chrome that preserves un-inverted slide artwork, `.pptx`/`.ppt`/`.odp` support, and fullscreen Presenter mode.
  - All Office tabs stay alive across tab switches so unsaved edits and undo history are never lost, stream large files over token-scoped loopback blobs with adaptive size-scaled RPC timeouts, `load-progress` heartbeats, and late-load recovery, and pair with OOXML fidelity warnings, Windows `~$` / `.~lock.*#` lock detection, live external reload, and semantic `Ctrl+L` coordinates.
- **Built-in PDF Studio, Delimited tables, SVG/Mermaid, Jupyter Notebooks, and Google shortcuts.**
  - **PDF Studio (`.pdf`):** Virtualized HiDPI `pdfjs-dist` viewer + `@cantoo/pdf-lib` serializer with `Paper | Warm Sepia | Smart Dark`, AcroForm filling, highlights/CJK-safe FreeText/ink/signature stamps, page surgery, and Markdown export.
  - **Delimited Data (`.csv`, `.tsv`, `.psv`, `.tab`):** Fast `Grid | Split | Source` editor with format-preserving `rawToken` saving (clean Git diffs), sorting, auto-filter, drag-fill, column stats, and Markdown/JSON export.
  - **Live Split SVG & Mermaid Studio (`.svg`, `.mmd`, `.mermaid`):** `Visual | Split | Source` editing with sanitized live preview, pan/zoom, backdrop toggle, pixel color eyedropper, inspector rail, dark-theme sync, and SVG/PNG export.
  - **Native Jupyter Notebook Editor (`.ipynb`):** `Notebook | Raw JSON` toggle with lossless nbformat v4.x round-trip, lazy CodeMirror 6 code/Markdown cells, KaTeX/Mermaid rendering, rich MIME & ANSI outputs, Outline rail, and `@file.ipynb#cell-N` agent refs.
  - **Google Workspace Cloud Shortcuts (`.gdoc`, `.gsheet`, `.gslides`, `.gdraw`, `.gform`, `.gmap`, `.gsite`, `.gscript`):** Read-only native shortcut card with URL/account metadata, Open in Browser, Copy Link, and Raw JSON toggle.
- **Inspect non-text files without leaving the workspace.** Open raster images (pan/zoom, checkerboard backdrop, pixel/EXIF metadata), audio files (interactive canvas waveform, playback speed, loop, ID3/WAV/FLAC tags), video files, SQLite databases (schema browser, paginated tables, read-only SQL runner), ZIP/TAR/GZIP/ZSTD archives (entry tree with inline read-only file preview), fonts (live specimen waterfall, glyph grid, OpenType metrics), and a universal Hex & Binary Inspector with structured header decoding for ELF, PE/COFF, Mach-O, WebAssembly, PNG, PDF, SQLite, and ZIP files.

### Built for coding agents and IDEs

- **Native Claude Code IDE bridge.** Byndery starts a local WebSocket IDE server (`~/.claude/ide/`) so Claude Code sessions launched inside its terminals receive live selection updates, deferred diff reviews, and `Ctrl+L` `@path#L3-9` mentions automatically.
- **Universal local MCP server.** Enable the authenticated loopback MCP server or run `byndery-cli mcp` over stdio to let Codex CLI, Gemini CLI, Cursor, Windsurf, and other MCP clients open files, show diffs, read redacted terminal context, send notifications, and switch layouts.
- **External IDE handoff.** Jump from a terminal link (`Alt+click`) or open file (`Ctrl+Shift+O`) straight into VS Code, Cursor, Windsurf, Antigravity, Zed, JetBrains, or Neovim.

### Command memory, Settings, visual customization, and extensions

- **Searchable command memory.** Press `Ctrl+K` to search both past commands and their captured output via SQLite FTS5 trigrams. Secrets and tokens are redacted before anything is written to disk.
- **Standardized native Settings window.** Press `Ctrl+,` to open Settings in its own OS window organized into four clear sections (**Application**, **Terminal**, **Workspace**, **Extensions & Integrations**), with instant fuzzy search, `@modified` filtering, live 60 fps Terminal and Markdown previews, and 30 built-in color schemes (with WCAG contrast ratings and Windows Terminal, iTerm2, and Ghostty import/export).
- **Refined glass, gradients, and terminal backgrounds.** Choose from **Solid**, **Tinted**, **Frosted**, and **Clear** glass presets across Windows Mica/Tabbed/Acrylic and macOS Vibrancy with strictly opaque glyphs, subtle specular edge sheen, built-in and custom background gradients, and background images with blur overscan, brightness/saturation tuning, and readability scrims.
- **On-demand extensions.** Core installers stay small. Install Office Editors (`ONLYOFFICE Suite`, `Univer Sheets`, `Umo Editor`, `PPTist`), Language Extensions, MSYS2 + Zsh, Powerlevel10k + Zsh plugins, Clink, Starship, Nerd Fonts, and CLI Essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) any time from **Settings → Extensions** with SHA-256 verification and Global or China mirrors.

## Installation

Download the latest installers from [GitHub Releases](https://github.com/thd2020/byndery/releases/latest):

| Platform | Architectures | Packages | Notes |
|---|---|---|---|
| **Windows** | x64, ARM64 | NSIS Setup (`.exe`) | Per-machine (`C:\Program Files\Byndery`), Explorer context menus, `byndery-cli`, optional Windows 11 Default Terminal |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Requires macOS 11 or later |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Automatic background updates on AppImage |

Every release asset includes a `.sha256` checksum and a GitHub build attestation. Windows NSIS and Linux AppImage builds check for updates automatically and verify SHA-256 digests before installing. Because Windows and macOS packages are currently unsigned, Windows SmartScreen or macOS Gatekeeper may ask you to confirm on first launch. See [`docs/RELEASE.md`](docs/RELEASE.md) for installer, update, and Windows Default Terminal details.

## CLI and coding agents

Every installer bundles `byndery-cli`, a lightweight console binary for controlling a running Byndery window, blocking as `$EDITOR`, and proxying MCP over stdio.

### Opening files, diffs, and layouts

```bash
byndery-cli .                                # open the current folder
byndery-cli src/main.ts:42:5                 # jump to a file, line, and column
byndery-cli --diff old.ts new.ts --wait      # open a side-by-side diff and wait
byndery-cli --layout reader README.md        # open a document in Reader layout
byndery-cli --profile pwsh --new-window      # open a specific shell in a new window
```

### Setting Byndery as `$EDITOR` and `git difftool`

```bash
export EDITOR="byndery-cli --wait"
export VISUAL="$EDITOR"

git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

### Connecting coding agents

- **Claude Code:** Connects automatically inside Byndery terminals via `CLAUDE_CODE_SSE_PORT` when the Claude Code IDE Bridge is enabled in **Settings → Integrations**.
- **OpenAI Codex CLI:** Register the stdio MCP proxy once:
  ```bash
  codex mcp add byndery -- byndery-cli mcp
  ```
- **Gemini CLI, Cursor, Windsurf, and other MCP clients:** Copy ready-to-paste stdio or Streamable HTTP configuration snippets from **Settings → Integrations**.

## Keyboard shortcuts

On macOS, `Ctrl` combinations marked as primary shortcuts use `⌘`. Every binding can be customized in **Settings → Keyboard Shortcuts**.

### Navigation and window

| Shortcut | Action |
|---|---|
| `Ctrl+P` | Go to file (`>` for commands, `:` for line, or paste an absolute path) |
| `F1` / `Ctrl+Shift+P` | Show all commands |
| `Ctrl+,` | Open Settings (standalone window) |
| `Ctrl+Shift+C` | Copy active path (tree selection, open file, terminal folder, or workspace) |
| `Ctrl+Shift+N` | Open a new window |
| `Ctrl+Shift+1` / `2` / `3` | Switch layout: Workspace, Terminal, Reader |
| `Alt+Shift+P` | Toggle Always-on-Top window pin |
| `Ctrl+B` | Show or hide sidebar (inside Markdown, toggles bold) |
| `Ctrl+Shift+G` | Open the Source Control panel |
| `` Ctrl+` `` | Switch focus between terminal and editor |

### Terminal

| Shortcut | Action |
|---|---|
| `Ctrl+T` | New terminal tab (use `+ ▾` to pick any shell profile in this window) |
| `Alt+Shift+T` | New Administrator / root terminal tab in the current window |
| `Alt+Shift+=` / `Alt+Shift+-` | Split active terminal pane right or down |
| `Alt+Arrows` | Move focus between split terminal panes |
| `Ctrl+Shift+Z` | Zoom or unzoom the active split pane |
| `Ctrl+W` | Close the focused terminal pane/tab or editor tab |
| `Ctrl+F` | Find in the active terminal or editor |
| `Ctrl+K` | Search command memory (inside Markdown, inserts a link) |
| `Ctrl+Up` / `Ctrl+Down` | Jump to previous or next command prompt |
| `Ctrl+click` / `Alt+click` | Open a terminal link in Byndery (`Ctrl`) or your external IDE (`Alt`) |
| `Alt+Shift+G` | Move the active terminal to the folder currently displayed in the file tree header |

### Editor, Markdown, and Office

| Shortcut | Action |
|---|---|
| `Ctrl+S` / `Ctrl+Shift+S` | Save active file / Save As (supports cross-format Office & Markdown conversion) |
| `Alt+Shift+F` | Format active document |
| `F8` / `Shift+F8` | Jump to next or previous problem |
| `Ctrl+Shift+M` | Toggle Problems panel |
| `Alt+Shift+O` | Toggle Document Outline |
| `F12` | Go to definition (with an active Language Server extension) |
| `Ctrl+E` / `Ctrl+\` | Toggle Visual / Source (Markdown, CSV Grid, SVG/Mermaid, Jupyter Notebook), or toggle Split preview |
| `Ctrl+/` | Open the `/` block menu in Markdown |
| `F5` / `Ctrl+Enter` | Start fullscreen Presenter mode in PPTist Presentation |
| `Ctrl+L` | Send active file and semantic selection to Claude Code or the terminal (`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@deck.pptx#slide3`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`) |
| `Ctrl+Shift+O` | Open the active file in your configured external IDE |

## Building from source

### Prerequisites

- **Node.js** 22.18 or later (Node.js 24 recommended)
- **Rust** stable toolchain (1.89 or later via `rustup`)
- **Linux only:** WebKitGTK and GTK 3 development libraries:
  ```bash
  sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev
  ```
  Building Linux packages (`npm run package`) also requires `patchelf file rpm squashfs-tools`.
- **Windows packaging only:** Visual Studio Build Tools with the C++ workload (to compile `byndery-handoff.exe`)

### Development

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

`npm ci` downloads MesloLGS NF (Apache 2.0) for terminal icons. Core builds stay lightweight and do not bundle MSYS2, Powerlevel10k, or language servers; install optional extensions any time from **Settings → Extensions** (or build standalone pack archives with `npm run packs:build`).

### Tests and checks

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

`npm test` runs both the TypeScript suite (paths, terminal links, fuzzy search, history redaction, settings migration, color scheme import/export, built-in standard lint and formatters, PDF studio, delimited data, Office bridge protocol, Google cloud shortcuts, SVG/Mermaid studio, and Jupyter Notebook) and the Rust backend suite (PTY streaming, binary handoff, atomic lossless file writes, `umya-spreadsheet` surgical `.xlsx`/`.xlsm` round-trip, authenticated loopback Office pack server, file probing, SQLite/archive/font/binary header inspection, LSP framing and routing, Git porcelain/commit/branch/stash/hunk workflows, SQLite FTS5 history, font discovery, extension extraction security, IDE detection, Claude Code WebSocket bridge, MCP server, and `byndery-cli`).

### Building installers locally

```bash
npm run package
```

This prepares assets, builds the frontend and `byndery-cli`, bundles the native installer for the current platform with Tauri, and copies release-named packages into `dist/`.

## Documentation

- [`CHANGELOG.md`](CHANGELOG.md) — Release history and detailed version notes
- [`docs/RELEASE.md`](docs/RELEASE.md) — Installers, Windows 11 Default Terminal handoff, automatic updates, and releasing
- [`docs/design.md`](docs/design.md) — Architecture, design decisions, and product notes
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Core and optional third-party software licenses
- [`TRADEMARKS.md`](TRADEMARKS.md) — Naming and logo guidelines

## License

Byndery's source code is licensed under the [MIT License](LICENSE).

The **Byndery** and **Holarky** names and logos are not covered by the MIT License; see [`TRADEMARKS.md`](TRADEMARKS.md). Third-party libraries, fonts, and optional extensions keep their own licenses; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
