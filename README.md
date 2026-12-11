<div align="center">

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery icon">

<h1>Byndery</h1>

<p>
  <strong>A fast native terminal, file explorer, and lossless WYSIWYG Markdown workspace.</strong><br>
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

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery showing the file explorer, terminal, and editor in one window" width="960">
  </picture>
</p>

## Overview

Byndery brings a native multi-shell terminal, a synced file explorer, a Git diff reviewer, and a lossless WYSIWYG Markdown and code editor into one desktop window. It runs on Tauri v2 with a Rust backend, the operating system's native web view, and a WebGL2 terminal renderer. There is no account requirement, no telemetry, and no built-in AI lock-in: you run whatever shells, editors, and coding agents you already use.

The name comes from a *bindery*, the workshop where loose sheets are sewn into one book. Any folder opens as it is, while Byndery keeps its own settings and history outside your projects.

## Features

### Multi-shell native terminal

- **Side-by-side shells in one window.** Run tabs and binary-tree split panes across PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, Command Prompt, and WSL without switching apps.
- **Fast binary I/O and rich terminal protocols.** PTY output streams over binary Tauri channels with async Rust I/O, WebGL2 rendering, ligatures, floating regex search (`Ctrl+F`), and support for OSC 0, 2, 7, 8, 9, 52, 99, 133, 633, 777 and DECSET 1004.
- **In-place privilege control.** Open Administrator or root tabs inside a standard window (`Alt+Shift+T`, `Ctrl+click`, or the shield button), or open standard-privilege tabs inside an elevated Windows window through an authenticated ConPTY broker.
- **Windows 11 Default Terminal.** On Windows 11 22H2 and later, console programs started from Start, File Explorer, or Run can open directly in Byndery.

### File explorer and changes review

- **Synced navigation without shell noise.** Click a folder to expand it, click the row's `>_` button to jump the active terminal into that directory silently (preserving half-typed commands and keeping history clean in PowerShell, Zsh, and Bash), or enable one-way *Follow Terminal Folder*.
- **Dialect-aware path handling.** Dragging or pasting paths converts them to match the active shell (`C:\x`, `/c/x`, or `/mnt/c/x`).
- **Built-in agent review.** Inspect working-tree and session changes in the **Changes** tab with inline and side-by-side diffs powered by `@codemirror/merge`.

### Lossless WYSIWYG Markdown and code editor

- **Instant mode switching with exact Git diffs.** Switch between Visual, Split, and Source views in under a millisecond on top of CodeMirror 6 so Markdown edits remain byte-exact on disk.
- **Rich writing tools.** Edit tables in place, insert blocks from the `/` slash menu, format from a floating selection toolbar, reorder blocks from left-gutter handles, render GitHub Alerts, foldable callouts, KaTeX math, Mermaid diagrams, and collapsible YAML/TOML frontmatter cards, paste or drop images, browse the Document Outline, and export to HTML or PDF.
- **Focused layouts.** Switch between **Workspace**, **Terminal**, and **Reader** modes (`Ctrl+Shift+1..3`) and pin the window Always-on-Top (`Alt+Shift+P`). Terminal `path:line:col` links open directly in the editor (`Ctrl+click`), and open files reload with line highlights when edited on disk.

### Built for coding agents and IDEs

- **Native Claude Code IDE bridge.** Byndery starts a local WebSocket IDE server (`~/.claude/ide/`) so Claude Code sessions launched inside its terminals receive live selection updates, deferred diff reviews, and `Ctrl+L` `@path#L3-9` mentions automatically.
- **Universal local MCP server.** Enable the authenticated loopback MCP server or run `byndery-cli mcp` over stdio to let Codex CLI, Gemini CLI, Cursor, Windsurf, and other MCP clients open files, show diffs, read redacted terminal context, send notifications, and switch layouts.
- **External IDE handoff.** Jump from a terminal link (`Alt+click`) or open file (`Ctrl+Shift+O`) straight into VS Code, Cursor, Windsurf, Antigravity, Zed, JetBrains, or Neovim.

### Command memory, settings, and extensions

- **Searchable command memory.** Press `Ctrl+K` to search both past commands and their captured output via SQLite FTS5 trigrams. Secrets and tokens are redacted before anything is written to disk.
- **Standalone native Settings window.** Press `Ctrl+,` to adjust preferences in a dedicated OS window with instant search, `@modified` filtering, live 60 fps Terminal and Markdown previews, 30 built-in color schemes (with WCAG contrast ratings and Windows Terminal, iTerm2, and Ghostty import/export), and native Mica, Tabbed, Acrylic, and Vibrancy window materials.
- **On-demand extensions.** Core installers stay small. Install MSYS2 + Zsh, Powerlevel10k + Zsh plugins, Clink, Starship, Nerd Fonts, and CLI Essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) any time from **Settings → Extensions** with SHA-256 verification and Global or China mirrors.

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

On macOS, `Ctrl` combinations marked as primary shortcuts use `⌘`. Every binding can be customized in **Settings → Keyboard**.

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
| `Ctrl+Shift+G` | Open the Changes / Agent Review tab |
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

### Editor and Markdown

| Shortcut | Action |
|---|---|
| `Ctrl+S` | Save active file |
| `Ctrl+E` / `Ctrl+\` | Toggle Markdown Visual / Source, or toggle Split preview |
| `Ctrl+/` | Open the Markdown `/` block menu |
| `Ctrl+L` | Send active file and selection to Claude Code or the terminal (`@path#L3-9`) |
| `Ctrl+Shift+O` | Open the active file in your configured external IDE |

## Building from source

### Prerequisites

- **Node.js** 22.18 or later (Node.js 24 recommended)
- **Rust** stable toolchain (1.80 or later via `rustup`)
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

`npm ci` downloads MesloLGS NF (Apache 2.0) for terminal icons. Core builds stay lightweight and do not bundle MSYS2 or Powerlevel10k; install optional extensions any time from **Settings → Extensions** (or build standalone pack archives with `npm run packs:build`).

### Tests and checks

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

`npm test` runs both the TypeScript suite (paths, terminal links, fuzzy search, history redaction, settings migration, color scheme import/export) and the Rust backend suite (PTY streaming, binary handoff, atomic lossless file writes, Git stage/revert, SQLite FTS5 history, font discovery, extension extraction security, IDE detection, Claude Code WebSocket bridge, MCP server, and `byndery-cli`).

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
