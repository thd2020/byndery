<div align="center">

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery icon">

<h1>Byndery</h1>

<p>
  <strong>A native multi-shell terminal, file explorer, Git workspace, and multi-format editor in one window.</strong><br>
  Built to replace your default terminal and sit beside coding agents and IDEs.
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
  <a href="#why-byndery">Why Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#what-it-does-well">What It Does Well</a>
  &nbsp;&middot;&nbsp;
  <a href="#installation">Installation</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-and-coding-agents">CLI &amp; Agents</a>
  &nbsp;&middot;&nbsp;
  <a href="#keyboard-shortcuts">Shortcuts</a>
  &nbsp;&middot;&nbsp;
  <a href="#building-from-source">Build</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

> **2026-12-31 (`v0.3.0`):** Fluent 2 workbench redesign, Windows top-bar/dock maximize clamping and borderless drag/resize fixes, `Shift+Del` permanent delete, native Explorer-parity drag-and-drop, VS Code-style 16-encoding Reopen/Save pickers, formal Quick Documentation with multi-hop symbol chains and live PowerShell reflection, 70+ built-in languages, Log Studio and six other format viewers, VS Code-style Extension Details, and UTF-8 crash hardening. See [`CHANGELOG.md`](CHANGELOG.md) for the full notes.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery showing the file explorer, terminal, and editor in one window" width="960">
  </picture>
</p>

## Why Byndery

Most CLI coding agents live in a terminal, yet half your time goes to reading diffs, checking Markdown specs, opening logs, spreadsheets, or Word/PDF docs, and jumping back and forth between Windows Explorer, a terminal, and an editor. Full IDEs are heavy when you mostly live in the shell; standalone terminals leave you blind to the files around you.

Byndery puts a fast multi-shell terminal, a synced file tree, a full Git panel, and a multi-format editor into one Tauri v2 + Rust window using your OS web view and xterm.js. No account, no telemetry, and no bundled AI lock-in—run Claude Code, Codex, Gemini CLI, or plain shells however you already work.

The name comes from a *bindery*, where loose sheets are bound into one book. Open any folder directly; Byndery keeps its settings and history outside your projects.

## What It Does Well

### Native multi-shell terminal

- **Any shell side by side.** Mix tabs and binary-tree split panes across PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, Command Prompt, and WSL in the same window.
- **Fast I/O and real terminal semantics.** Binary PTY streaming over Tauri channels, WebGL2 rendering on Windows/Linux (DOM on macOS), ligatures, regex search (`Ctrl+F`), and OSC 0/2/7/8/9/52/99/133/633/777 support.
- **In-place Admin / root tabs & Windows 11 Default Terminal.** Open elevated tabs inside a standard window (`Alt+Shift+T`)—or standard-privilege tabs inside an elevated Windows window—and optionally register Byndery as the Windows 11 Default Terminal.
- **Searchable command memory (`Ctrl+K`).** Captures commands and output in local SQLite FTS5 so you can search by either command text or output, with automatic secret redaction before anything hits disk.

### File explorer, Git, and daily file work

- **Silent tree-to-terminal navigation.** Click a folder to expand it, click `>_` (`Alt+Shift+G`) to `cd` the active terminal cleanly without polluting shell history or losing half-typed input, or enable one-way *Follow Terminal Folder*.
- **Explorer-parity drag-and-drop & permanent delete.** Drag files/folders inside the tree to move (`Ctrl+Drag` to copy), drop onto the editor to open or onto a terminal to paste shell-quoted paths, drag directly out to Windows Explorer/Desktop/browsers via native OS drag-and-drop, or drop external files into any folder. Use `Delete` for Recycle Bin / Trash or `Shift+Delete` to delete permanently with confirmation.
- **Full Git Source Control (`Ctrl+Shift+G`).** File and hunk staging/unstaging, safe discard, commit composer with Amend / Undo, merge conflict actions (`Ours`/`Theirs`), multi-lane SVG commit graph, branch & stash management, Ahead/Behind sync, and editor gutter indicators.
- **Multi-tab & encoding workflows.** `Ctrl+click` / `Shift+click` multi-open, preview & pinned tabs, horizontal or NavigationView vertical tabs, `Ctrl+Shift+T` reopen closed, and VS Code-style **Reopen with Encoding**, **Save with Encoding**, and `LF`/`CRLF` pickers across 16 encodings (UTF-8/BOM, UTF-16 LE/BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP/KR, Windows-1252/1251, ISO-8859-1/2)—so Windows UTF-16 `.ini`/`.reg`/`.ps1`/`.log` files open straight in the editor instead of Hex.

### Code intelligence, Markdown, Office, and universal previews

- **Lossless WYSIWYG Markdown.** Instant Visual / Split / Source switching on CodeMirror 6 so Markdown stays byte-exact in Git, with tables, `/` slash menu, KaTeX math, Mermaid diagrams, callouts, frontmatter cards, image paste/drop, Outline, and HTML/PDF export.
- **70+ languages & formal IDE Quick Docs without setup.** Built-in highlighting, linting, smart folding, outline, formatting, and hover Quick Docs across TypeScript, Python, Rust, Go, C/C++, Java, C#, PowerShell, Batch, Bash, SQL, INI/TOML/YAML/JSON/XML, Dockerfile, Terraform, Zig, Nix, and more. Hover local symbols, multi-hop chains (`os.environ.pop`), external packages (`Python stdlib`/`site-packages`, `node_modules`, Cargo, Go), or PowerShell/Batch/Bash commands and flags (`Start-Process "wt.exe" -Verb RunAs`), backed by live reflection and auto-discovered LSPs (`pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd`, etc.).
- **Offline MS Office editing via Optional Extensions (`Ctrl+Shift+X`).** Core installers stay small and MIT-clean. Opening `.docx`/`.xlsx`/`.pptx`/`.odt`/`.ods`/`.odp`/`.rtf` shows a fast built-in read-only preview (including styled `docx-preview` for Word and non-destructive watermark hiding), with one-click SHA-256 install of isolated 100%-offline extensions served over authenticated loopback:
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33.4 MiB) — 3-in-1 Word/Excel/PowerPoint via `x2t-wasm` + Byndery's local OS font server (including Chinese GB2312 aliases) for heavy engineering documents.
  - **Univer Sheets** (`Apache-2.0`, 2.35 MiB) — lightweight Excel with Rust `umya-spreadsheet` surgical `.xlsx`/`.xlsm` round-trip.
  - **Umo Editor** (`MIT`, 2.87 MiB) and **PPTist** (`AGPL-3.0-only`, 1.64 MiB) — lightweight Word and PowerPoint editors, with a live toolbar Engine Switcher.
- **Built-in studios & viewers for almost anything in your folder.** Native **PDF Studio** (viewer, AcroForm filling, annotations, page surgery), **Delimited Data** (`.csv`/`.tsv`), **SVG & Mermaid Studio**, **Jupyter Notebook** (`.ipynb`), **Log Studio** (Chromium/glog, Windows CBS/DISM, Serilog, Syslog, JSONL, >8 MiB tail streaming), **Config Inspector** (`.ini`/`.env`/`.toml`/`.yaml`/`.json`/`.xml`/`.reg`), **Certificate Inspector** (`.pem`/`.crt`/`.der`), **PIM Viewer** (`.eml`/`.ics`/`.vcf`), **EPUB Reader**, **Geo Map** (`.geojson`/`.kml`/`.gpx`), **Patch Viewer**, **SQLite Inspector**, **Archive Explorer**, **Font Specimen**, media players, and a **Hex & Binary Inspector** (ELF/PE/Mach-O/WASM/DER/PNG/PDF/ZIP).

### Built to sit beside coding agents

- **Native Claude Code IDE bridge.** Runs a local `~/.claude/ide/` WebSocket server so Claude Code gets live editor selections, `Ctrl+L` semantic references (`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`), and interactive accept/reject diffs automatically.
- **Universal local MCP server & external IDE handoff.** Connect Codex CLI, Gemini CLI, Cursor, or Windsurf via `byndery-cli mcp` or Streamable HTTP from the **Integrations** sidebar, and jump to VS Code, Cursor, Zed, JetBrains, or Neovim anytime (`Alt+click` / `Ctrl+Shift+O`).

### Calm UI & honest trade-offs

- **Fluent 2 workbench.** Defaults to clean Solid surfaces with layered translucent overlays, sharp icons, compact `24 px` lists, opt-in Windows Acrylic/Mica and macOS Vibrancy (with strict Win32 maximized work-area clamping), in-workbench Settings/Keybindings/Schemes/Extension Detail tabs, and a top-right **Notification Center**.
- **Current rough edges.** Windows and macOS installers are not yet code-signed (SmartScreen / Gatekeeper will prompt on first launch). Optional Office/shell packs download on demand (with Global and China mirrors) to keep the core installer lean.

## Installation

Download the latest installers from [GitHub Releases](https://github.com/thd2020/byndery/releases/latest):

| Platform | Architectures | Packages | Notes |
|---|---|---|---|
| **Windows** | x64, ARM64 | NSIS Setup (`.exe`) | Per-machine (`C:\Program Files\Byndery`), Explorer context menus, `byndery-cli`, optional Windows 11 Default Terminal |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Requires macOS 11 or later |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Automatic background updates on AppImage |

Every release asset includes a `.sha256` checksum and a GitHub build attestation. Windows NSIS and Linux AppImage builds check for updates automatically and verify SHA-256 digests before installing. See [`docs/RELEASE.md`](docs/RELEASE.md) for installer, update, and Windows Default Terminal details.

## CLI and coding agents

Every installer bundles `byndery-cli` for controlling a running window, blocking as `$EDITOR`, and proxying MCP over stdio.

```bash
byndery-cli .                                # open the current folder
byndery-cli src/main.ts:42:5                 # jump to a file, line, and column
byndery-cli --diff old.ts new.ts --wait      # open a side-by-side diff and wait
byndery-cli --layout reader README.md        # open a document in Reader layout
byndery-cli --profile pwsh --new-window      # open a specific shell in a new window
byndery --isolated --data-dir /tmp/test      # launch an isolated side-by-side instance
```

Use Byndery as `$EDITOR` / `git difftool`:

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

Connect coding agents:

- **Claude Code:** Auto-connects inside Byndery terminals when **Claude Code IDE** is enabled in the **Integrations** sidebar.
- **OpenAI Codex CLI:** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf & other MCP clients:** Copy ready-to-paste configs from **Integrations**.

## Keyboard shortcuts

On macOS, primary `Ctrl` shortcuts use `⌘`. Every binding can be edited in **Settings → Keyboard Shortcuts** (`Ctrl+K Ctrl+S`).

### Navigation and window

| Shortcut | Action |
|---|---|
| `Ctrl+P` | Go to file (`>` commands, `@` symbols, `:` line; `Ctrl+Enter` / `→` opens in background tab) |
| `F1` / `Ctrl+Shift+P` | Show all commands |
| `Ctrl+,` / `Ctrl+K Ctrl+S` | Open Settings / Keyboard Shortcuts tab |
| `Ctrl+Shift+E` / `F` / `G` / `X` | Focus Explorer, Search & Replace, Source Control, or Extensions |
| `Ctrl+Shift+T` | Reopen closed editor tab |
| `Ctrl+K Enter` / `Ctrl+K Shift+Enter` | Keep preview tab open / Pin active tab |
| `Ctrl+Shift+C` | Copy active path |
| `Delete` / `Shift+Delete` | Move to Recycle Bin (Trash) / Delete permanently |
| `Ctrl+Shift+N` | Open a new window |
| `Ctrl+Shift+1` / `2` / `3` | Switch layout: Workspace, Terminal, Reader |
| `Alt+Shift+P` | Toggle Always-on-Top |
| `Ctrl+B` | Toggle sidebar (inside Markdown, toggles bold) |
| `` Ctrl+` `` | Switch focus between terminal and editor |

### Terminal

| Shortcut | Action |
|---|---|
| `Ctrl+T` / `Alt+Shift+T` | New terminal tab / New Administrator or root tab |
| `Alt+Shift+=` / `Alt+Shift+-` | Split active terminal pane right or down |
| `Alt+Arrows` / `Ctrl+Shift+Z` | Move between split panes / Zoom active pane |
| `Ctrl+W` / `Ctrl+F` | Close focused pane or tab / Find in terminal or editor |
| `Ctrl+K` | Search command memory (inside Markdown, inserts a link) |
| `Ctrl+Up` / `Ctrl+Down` | Jump to previous or next command prompt |
| `Ctrl+click` / `Alt+click` | Open terminal link in Byndery / external IDE |
| `Alt+Shift+G` | Jump active terminal to the folder displayed in Explorer |

### Editor, Markdown, and Office

| Shortcut | Action |
|---|---|
| `Ctrl+S` / `Ctrl+Shift+S` | Save / Save As |
| `Alt+Shift+F` | Format document |
| `F8` / `Shift+F8` / `Ctrl+Shift+M` | Next or previous problem / Toggle Problems panel |
| `Alt+Shift+O` | Toggle Document Outline |
| `F12` / `Alt+F12` / `Shift+F12` | Go to Definition / Peek Definition / Peek References |
| `F2` / `Ctrl+.` | Rename Symbol / Quick Fix |
| `Ctrl+E` / `Ctrl+\` | Toggle Visual or Inspector / Source, or Split preview |
| `Ctrl+/` | Open `/` block menu in Markdown |
| `F5` / `Ctrl+Enter` | Fullscreen Presenter mode in PPTist |
| `Ctrl+L` | Send active file & selection to Claude Code or terminal |
| `Ctrl+Shift+O` | Open active file in external IDE |

## Building from source

### Prerequisites

- **Node.js** 22.18+ (24 recommended) and **Rust** stable (1.89+)
- **Linux:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (plus `patchelf file rpm squashfs-tools` for `npm run package`)
- **Windows packaging:** Visual Studio Build Tools with the C++ workload (for `byndery-handoff.exe`)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

Tests, checks, and local packaging:

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## Documentation

- [`CHANGELOG.md`](CHANGELOG.md) — Release history and detailed version notes
- [`docs/RELEASE.md`](docs/RELEASE.md) — Installers, Windows 11 Default Terminal handoff, automatic updates, and releasing
- [`docs/design.md`](docs/design.md) — Architecture, design decisions, and roadmap
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Core and optional third-party licenses
- [`TRADEMARKS.md`](TRADEMARKS.md) — Naming and logo guidelines

## License

Byndery's source code is under the [MIT License](LICENSE). The **Byndery** and **Holarky** names and logos are covered by [`TRADEMARKS.md`](TRADEMARKS.md); third-party libraries, fonts, and optional extensions keep their own licenses in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Community discussion on [LINUX DO](https://linux.do).
