# byndery

<img src="README.assets/byndery-icon.png" width="96" alt="The byndery icon: a forward-leaning lowercase b with a plum stem and a hollow mint bowl that stops short of the stem, the Holarky family letter">

byndery is a fast native terminal, file tree and WYSIWYG Markdown workspace built to replace your default terminal and sit beside coding agents and IDEs. Every window runs one shell profile cleanly—with binary PTY streaming, split panes, terminal search, full per-profile appearance settings, optional downloadable packs (including MSYS2, Starship, Clink, Nerd Fonts and CLI tools), deep Claude Code / MCP / IDE integration, and a lossless WYSIWYG Markdown editor.

The name comes from a bindery, the workshop where loose sheets are sewn into one book.

![Screenshot of byndery with the file tree and its path bar, a terminal, and an editor](docs/design.assets/overview-light.png)

## Recent changes

- **2026-12-08.** Windows installer, system integration, in-place admin tabs, and UX polish:
  - **Per-machine Windows installer & elevated updater.** Windows Setup now installs per-machine to `C:\Program Files\byndery` with Administrator permissions, a redesigned Install Location & Options wizard (replacing the legacy `SHAutoComplete` directory edit box that caused partial-edit / `Filesl` path corruption), custom branded artwork, clean migration from legacy per-user installs (`%LOCALAPPDATA%\Programs\byndery` and `%LOCALAPPDATA%\byndery`) while preserving user settings and packs, and elevated `ShellExecuteW` auto-updates.
  - **Windows Explorer & system shortcuts.** Registers "Open in byndery" for folders, folder backgrounds, and drives, "Open with byndery" for files, Windows "Open with" app support, `App Paths` (`Win+R` → `byndery`), `byndery://` protocol links, and optional Machine `PATH` for `byndery-cli`.
  - **In-place Administrator terminal tabs.** Open elevated tabs directly inside your normal window via `Alt+Shift+T`, the tab bar shield button, the profile popover, or right-click menus—powered by a Windows UAC ConPTY broker (and `sudo` on macOS/Linux) with an amber Admin badge and accent bar.
  - **Modern context menus & everywhere path copy.** Replaced native Win32 popup menus with modern themed custom context menus (with icons, shortcut labels, and keyboard navigation) and added window-wide `Ctrl+Shift+C` path copying across the File Tree, Editor, Terminal, and Path Bar.
  - **Optional Packs & workspace refinements.** Overhauled Settings → Optional Packs to show verified installed items, install folders (`Open Folder` / `Copy Path`), disk size, and direct "Use it now" actions, alongside Settings Studio, Terminal, Diff, and Markdown WYSIWYG refinements.
- **2026-12-04.** 0.1.0 overhauls byndery across six areas:
  - **One shell per window.** Prompt-level shell blending and the Commands router are gone. Each window is bound to one shell profile (with its own theme, background, accent and path dialect); choosing another profile opens a dedicated window in the same folder.
  - **Native terminal replacement.** PTY output streams over binary Tauri channels instead of JSON events, all backend I/O runs asynchronously off the UI thread, and terminals gain binary-tree split panes, floating regex search (`Ctrl+F`), ligatures, OSC 0/2/7/8/9;4/9;9/52/99/133/633/777 support, DECSET 1004 focus reporting, native OS drag-and-drop paths, and native Mica/Tabbed/Acrylic/Vibrancy window materials.
  - **Settings Studio.** A three-zone Settings window with instant search, a `@modified` filter, a live 60 fps Terminal and Markdown preview panel, system font enumeration (`fontdb`), per-profile background images/blur/opacity/9-point alignment, a 25-scheme Color Scheme Studio with live WCAG contrast ratings and Windows Terminal / iTerm2 / Ghostty import and export.
  - **IDE and agent integration.** Four layout modes (`Workspace`, `Terminal`, `Reader`, `Companion` down to 320 px wide with Always-on-Top pinning), a `Files | Changes` review panel with inline and side-by-side `@codemirror/merge` diffs, auto-detected IDE call-out (`VS Code`, `Cursor`, `Windsurf`, `Antigravity`, `Zed`, `JetBrains`, `Neovim`), a native Claude Code IDE WebSocket bridge (`~/.claude/ide/`), a universal authenticated local MCP server (`byndery-cli mcp`), and `byndery-cli --open / --diff / --wait` for `$EDITOR` and `git core.editor`.
  - **Optional packs.** MSYS2 + zsh, Powerlevel10k + zsh plugins, Clink for `cmd.exe`, Starship, Nerd Fonts (`Symbols Nerd Font Mono`, `JetBrains Mono NF`, `Maple Mono NF CN`), and CLI essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) install on demand from Settings → Optional Packs with SHA-256 verification and Global / China mirror selection, shrinking core installers dramatically.
  - **Flagship WYSIWYG Markdown mode.** Registered as the first mode in a pluggable Editor Mode Registry alongside Code and Diff Review. Features `<1 ms` Visual / Split / Source switching, lossless byte-exact git diffs, interactive in-place DOM tables, `/` slash block menu, floating selection toolbar, left-gutter drag-reorder handles, GitHub Alerts and foldable callouts, rich fenced code blocks with language picker and Copy, lazy KaTeX math, lazy Mermaid diagrams, drag-drop and clipboard image pasting, collapsible YAML/TOML frontmatter cards, Document Outline with scroll-spy, Auto-TOC, Typewriter and Focus modes, CJK-aware word count, and HTML / PDF export.
- **2026-11-13.** 0.0.2 moved byndery from Electron to Tauri (Rust backend and the system web view), added Windows 11 Default Terminal support, PowerShell shell integration, and WSL profiles.
- **2026-11-12.** First release with Windows x64/ARM64, macOS Intel/Apple Silicon, and Linux x64/ARM64 installers and SHA-256 verified updates.

## Downloads

[Download the latest installers from GitHub Releases](https://github.com/thd2020/byndery/releases/latest). The release includes Windows x64 and ARM64 Setup files, macOS Intel and Apple Silicon DMGs, and Linux AppImage, deb and rpm packages for x64 and ARM64.

## Running from source

You need Node.js 22 or later and Rust (stable, from rustup). On Linux, Tauri also needs WebKitGTK: `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`.

```bash
npm ci && npm run icons
```

```bash
npm run dev
```

`npm ci` fetches MesloLGS NF (Apache 2.0) for terminal icons. Core builds do not bundle MSYS2 or Powerlevel10k; install optional packs any time from Settings → Optional Packs (or build standalone pack archives with `npm run packs:build`).

`npm run dev` opens the folder you start it in. You can also pass a folder, a file (`path:line:col`), `--layout workspace|terminal|reader|companion`, `--profile <id>`, or `--diff <a> <b>`. For `$EDITOR` and `git core.editor`, use the companion CLI binary:

```bash
export EDITOR="byndery-cli --wait"
```

On Windows 11 22H2 and later, byndery can be the system default terminal: console programs started from Start, Explorer or Run open in a dedicated lightweight Terminal-mode window (or attach to an existing window running the exact same shell profile when configured under Settings → Appearance → Handoff Windowing). [`docs/RELEASE.md`](docs/RELEASE.md) explains how handoff works.

## Keys

| Keys | Does |
|---|---|
| `Ctrl+P` | Go to a file; `>` for commands, `:` for a line, or paste an absolute path |
| `F1` or `Ctrl+Shift+P` | Commands |
| `Ctrl+T` | New terminal tab in this window's shell; in the editor, a new file |
| `Alt+Shift+T` | New Administrator / elevated terminal tab inside the current window |
| `Ctrl+Shift+C` | Copy active path (Tree selection, Editor file, Terminal folder, or Workspace root) |
| `Ctrl+W` | Close the focused terminal pane/tab or the focused editor tab |
| `Ctrl+Shift+N` | Open a new window |
| `Alt+Shift+=` / `Alt+Shift+-` | Split active terminal pane horizontally or vertically |
| `Alt+Arrows` | Move focus between split terminal panes |
| `Ctrl+Shift+Z` | Zoom or unzoom the active split pane |
| `Ctrl+F` | Find in active terminal or editor |
| `Ctrl+K` | Search command memory (inside Markdown, inserts a link) |
| `Ctrl+Up`, `Ctrl+Down` | Jump to previous or next command block in the terminal |
| `Ctrl+click` / `Alt+click` | Open a terminal path link in byndery (`Ctrl`) or your default external IDE (`Alt`) |
| `Ctrl+L` in editor | Send file and selection to Claude Code (`at_mentioned`) or active terminal (`@path#L3-9`) |
| `Ctrl+E` / `Ctrl+\` in Markdown | Switch Visual / Source, or toggle Split live preview |
| `Ctrl+/` in Markdown | Open the `/` block menu |
| `Ctrl+Shift+1..4` | Switch layout mode: Workspace, Terminal, Reader, Companion |
| `Alt+Shift+P` | Toggle Always-on-Top window pin |
| `Ctrl+Shift+G` | Open the Sidebar Changes / Agent Review tab |
| `Ctrl+Shift+O` | Open the active file in your configured external IDE |
| `Ctrl+B` | Show or hide the sidebar (inside Markdown, toggles Bold) |
| `Ctrl+` ` | Move focus between terminal and editor |
| `Ctrl+S` | Save |
| `Ctrl+,` | Open Settings Studio |

(On macOS, `Ctrl` combinations marked `Mod` use `⌘`.)

## Tests

```bash
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

`npm test` runs the TypeScript test suite (paths, links, fuzzy search, command history redaction, settings migration, color scheme import/export) and the Rust test suite (PTY ring buffer, binary handoff, atomic lossless files, git stage/revert, FTS5 history migration/pruning, font discovery, pack extraction/security, IDE detection, Claude Code WebSocket bridge, universal MCP server, and `byndery-cli`).

## Licence

The code is released under the [MIT License](LICENSE). The byndery and Holarky names and logos are not covered by it; see [`TRADEMARKS.md`](TRADEMARKS.md). Third-party libraries, fonts, and optional packs keep their own licences; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
