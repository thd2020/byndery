# byndery

<img src="README.assets/byndery-icon.png" width="96" alt="The byndery icon: a forward-leaning lowercase b with a plum stem and a hollow mint bowl that stops short of the stem, the Holarky family letter">

byndery is a fast native terminal, file tree and WYSIWYG Markdown workspace built to replace your default terminal and sit beside coding agents and IDEs. Run tabs and split panes across PowerShell, zsh, Git Bash, Command Prompt, and WSL in the same window—with binary PTY streaming, terminal search, per-profile appearance settings, on-demand extensions (MSYS2, Starship, Clink, Nerd Fonts, and CLI tools), Claude Code / MCP / IDE integration, and a lossless WYSIWYG Markdown editor.

The name comes from a bindery, the workshop where loose sheets are sewn into one book.

![Screenshot of byndery with the file tree and its path bar, a terminal, and an editor](docs/design.assets/overview-light.png)

## Recent changes

- **2026-12-11 (v0.1.2 refresh).** Silent folder jump, launch-stall fixes, slimmer work-area-safe chrome, and full multi-shell privilege parity:
  - **Hover `cd` button, silent `cd`, and one-way Follow Terminal Folder.** Clicking a folder in the file tree now only expands or collapses it. To jump the active terminal into a folder, click the hover/selected `>_` button on the directory row (or right-click → *Go to Folder in Terminal*). In PowerShell 5.1/7, Zsh, and Bash, the directory change runs silently via a private temp file + keybinding—preserving any half-typed command, keeping command history clean, and never printing `Set-Location` or `cd`. The sidebar link button (`Follow Terminal Folder`) is now strictly one-way from Terminal → File Tree.
  - **Starts in `~` and eliminates first-launch terminal stalls.** New windows now start in your home folder (`~`) by default (`general.restoreSession: false`), and startup fixes eliminate ConPTY CPR races, ConPTY resize/write deadlocks, duplicate `wsl.exe` detection probes, UNC `%PATH%` stalls, and `AppData` file-watcher storms.
  - **Slimmer 34 px title bar & monitor work-area bounds clamping.** Tightened the title bar (`34 px`), pane headers (`34 px`), and status bar (`24 px`), and clamped saved/restored window bounds to the monitor's usable work area so borderless windows never overlap third-party desktop top bars (such as Seelen UI).
  - **Full multi-shell privilege parity & standard tabs inside Admin windows.** Running byndery as Administrator no longer traps every new tab in elevated mode: clicking `+` or any profile in `+ ▾` spawns a genuine standard-privilege (Medium Integrity) tab via an authenticated unelevated broker, while `Ctrl+click`, the shield icon, `Alt+Shift+T`, or the status-bar *Shell Privileges* menu opens any shell elevated. WSL elevated tabs now inject `-u root` so the Linux shell starts as `uid=0(root)`, Unix `sudo` uses `sudo -- /usr/bin/env` (safe under `env_reset` sudoers), and detected PowerShell profiles are labeled unmistakably as **PowerShell 7** (`pwsh.exe`) and **Windows PowerShell 5.1** (`powershell.exe`).
- **2026-12-09 (v0.1.2).** Standalone Settings window, multi-shell tabs, Master-Detail Extensions, and desktop polish:
  - **Standalone native Settings window.** `Ctrl+,` now opens Settings in its own native OS window instead of covering your terminal and editor, syncing changes live across open windows. Settings text is selectable with custom context menus, and reverting an item under `@modified` keeps the row visible with an inline `Undo` while pruning default values out of `settings.json`.
  - **Multi-shell tabs & single unified shell launcher.** Open tabs from any shell profile inside the same window from the terminal tab bar's `+ ▾` picker (`Ctrl+click` or the shield icon opens a shell as Administrator; `Shift+click` or the window icon opens it in a separate window). Removed duplicate shell, Git branch, and layout controls between the title bar and status bar so each bar has one clear job. PowerShell, Command Prompt, Git Bash, WSL, and Zsh each ship with an adaptive high-contrast Light/Dark palette.
  - **Master-Detail Extensions manager.** Settings → Extensions replaces the old Optional Packs card grid with an `Installed | Browse` list and detail inspector. Add-on settings (zsh plugins, prompt style, Clink, and PATH integration) now live inside each extension's detail view.
  - **Three layout modes.** Layouts are now `Workspace`, `Terminal`, and `Reader` (`Ctrl+Shift+1..3`). The `Companion` mode has been removed; use `Workspace` or `Terminal` with Always-on-Top (`Alt+Shift+P`) instead.
  - **Terminal & UI fixes.** Tree-to-terminal folder sync now uses a CSI clear-line binding across PowerShell, Bash, Zsh, and Clink; Acrylic keeps WebGL2 active with corrected premultiplied alpha blending and collapses Windows 10 SWCA resize borders so switching to Acrylic keeps identical font sizing and exact window bounds; split panes enforce a `220×120` minimum size and add compact Close/Zoom pane headers; pasting trims trailing newlines by default; native confirm popups are replaced by an instant custom modal; and desktop typography and `24×24` icons are sharper and more readable.
- **2026-12-08 (v0.1.1).** Windows installer, system integration, in-place admin tabs, and UX polish:
  - **Per-machine Windows installer & elevated updater.** Windows Setup now installs per-machine to `C:\Program Files\byndery` with Administrator permissions, a redesigned Install Location & Options wizard (replacing the legacy `SHAutoComplete` directory edit box that caused partial-edit / `Filesl` path corruption), custom branded artwork, clean migration from legacy per-user installs (`%LOCALAPPDATA%\Programs\byndery` and `%LOCALAPPDATA%\byndery`) while preserving user settings and packs, and elevated `ShellExecuteW` auto-updates.
  - **Windows Explorer & system shortcuts.** Registers "Open in byndery" for folders, folder backgrounds, and drives, "Open with byndery" for files, Windows "Open with" app support, `App Paths` (`Win+R` → `byndery`), `byndery://` protocol links, and optional Machine `PATH` for `byndery-cli`.
  - **In-place Administrator terminal tabs.** Open elevated tabs directly inside your normal window via `Alt+Shift+T`, the tab bar shield button, the profile popover, or right-click menus—powered by a Windows UAC ConPTY broker (and `sudo` on macOS/Linux) with an amber Admin badge and accent bar.
  - **Modern context menus & everywhere path copy.** Replaced native Win32 popup menus with modern themed custom context menus (with icons, shortcut labels, and keyboard navigation) and added window-wide `Ctrl+Shift+C` path copying across the File Tree, Editor, Terminal, and Path Bar.
  - **Pack inventory & workspace refinements.** Added verified installed-item inspection, install folder links (`Open Folder` / `Copy Path`), disk size reporting, and direct "Use it now" actions for installed packs, alongside Terminal, Diff, and Markdown WYSIWYG fixes.
- **2026-12-04 (v0.1.0).** Overhauled byndery across six areas:
  - **Native unblended shells.** Removed prompt-level shell blending and the Commands router so every shell profile runs directly with its own path dialect, theme, and state.
  - **Native terminal replacement.** PTY output streams over binary Tauri channels instead of JSON events, all backend I/O runs asynchronously off the UI thread, and terminals gain binary-tree split panes, floating regex search (`Ctrl+F`), ligatures, OSC 0/2/7/8/9;4/9;9/52/99/133/633/777 support, DECSET 1004 focus reporting, native OS drag-and-drop paths, and native Mica/Tabbed/Acrylic/Vibrancy window materials.
  - **Settings & Color Scheme Studio.** Instant search, `@modified` filter, live 60 fps Terminal and Markdown preview panel, system font enumeration (`fontdb`), per-profile background images/blur/opacity/9-point alignment, and a Color Scheme Studio (now 30 built-in schemes) with live WCAG contrast ratings and Windows Terminal / iTerm2 / Ghostty import and export.
  - **IDE and agent integration.** Layout presets with Always-on-Top pinning, a `Files | Changes` review panel with inline and side-by-side `@codemirror/merge` diffs, auto-detected IDE call-out (`VS Code`, `Cursor`, `Windsurf`, `Antigravity`, `Zed`, `JetBrains`, `Neovim`), a native Claude Code IDE WebSocket bridge (`~/.claude/ide/`), a universal authenticated local MCP server (`byndery-cli mcp`), and `byndery-cli --open / --diff / --wait` for `$EDITOR` and `git core.editor`.
  - **On-demand extensions.** Moved MSYS2 + zsh, Powerlevel10k + zsh plugins, Clink for `cmd.exe`, Starship, Nerd Fonts (`Symbols Nerd Font Mono`, `JetBrains Mono NF`, `Maple Mono NF CN`), and CLI essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) out of the core installers into SHA-256-verified downloads with Global / China mirror selection.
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

`npm ci` fetches MesloLGS NF (Apache 2.0) for terminal icons. Core builds do not bundle MSYS2 or Powerlevel10k; install optional extensions any time from Settings → Extensions (or build standalone pack archives with `npm run packs:build`).

`npm run dev` opens the folder you start it in. You can also pass a folder, a file (`path:line:col`), `--layout workspace|terminal|reader`, `--profile <id>`, or `--diff <a> <b>`. For `$EDITOR` and `git core.editor`, use the companion CLI binary:

```bash
export EDITOR="byndery-cli --wait"
```

On Windows 11 22H2 and later, byndery can be the system default terminal: console programs started from Start, Explorer or Run open in a dedicated lightweight Terminal-mode window (or attach to an existing window when configured under Settings → Appearance → Console Handoff Behavior). [`docs/RELEASE.md`](docs/RELEASE.md) explains how handoff works.

## Keys

| Keys | Does |
|---|---|
| `Ctrl+P` | Go to a file; `>` for commands, `:` for a line, or paste an absolute path |
| `F1` or `Ctrl+Shift+P` | Commands |
| `Ctrl+T` | New terminal tab (use `+ ▾` to pick any shell profile in this window); in the editor, a new file |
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
| `Ctrl+Shift+1..3` | Switch layout mode: Workspace, Terminal, Reader |
| `Alt+Shift+P` | Toggle Always-on-Top window pin |
| `Ctrl+Shift+G` | Open the Sidebar Changes / Agent Review tab |
| `Ctrl+Shift+O` | Open the active file in your configured external IDE |
| `Ctrl+B` | Show or hide the sidebar (inside Markdown, toggles Bold) |
| `Ctrl+` ` | Move focus between terminal and editor |
| `Ctrl+S` | Save |
| `Ctrl+,` | Open Settings (standalone window) |

(On macOS, `Ctrl` combinations marked `Mod` use `⌘`.)

## Tests

```bash
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

`npm test` runs the TypeScript test suite (paths, links, fuzzy search, command history redaction, settings migration, color scheme import/export) and the Rust test suite (PTY ring buffer, binary handoff, atomic lossless files, git stage/revert, FTS5 history migration/pruning, font discovery, pack extraction/security, IDE detection, Claude Code WebSocket bridge, universal MCP server, and `byndery-cli`).

## Licence

The code is released under the [MIT License](LICENSE). The byndery and Holarky names and logos are not covered by it; see [`TRADEMARKS.md`](TRADEMARKS.md). Third-party libraries, fonts, and optional packs keep their own licences; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
