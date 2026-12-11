# Changelog

## [0.1.2] - 2026-12-11

Standalone native Settings window, multi-shell tabs in one window, silent tree-to-terminal `cd`, first-launch stall fixes, slimmer work-area-clamped chrome, standard-privilege tabs inside Admin windows, WSL `-u root`, Master-Detail Extensions manager, and desktop UI polish.

- **Hover `cd` button, silent `cd`, and one-way Follow Terminal Folder:** Clicking a directory in the file tree now strictly expands/collapses it; jumping the terminal uses a dedicated hover/selected `>_` row button or context menu (*Go to Folder in Terminal*). PowerShell 5.1/7, Zsh, and Bash execute directory jumps silently via a per-session temp file + `Ctrl+Shift+F11` binding (`BYNDERY_CD_FILE`, `OSC 633;P;SilentCd=1`) that redraws the prompt in place, preserves any half-typed command line, and leaves zero history entries (falling back gracefully on `cmd.exe` and unintegrated shells). The sidebar link toggle (`Follow Terminal Folder`) is now strictly one-way (Terminal → Sidebar).
- **Home-folder default & first-launch stall elimination:** Flipped `general.restoreSession` default to `false` so fresh windows open in `~`. Fixed five Windows cold-launch stall root causes: early `xterm.onData` buffering so ConPTY CPR (`\x1b[6n` → `\x1b[1;1R`) replies are never dropped, lock-free `Slot::proc()` dispatch preventing ConPTY resize/write deadlocks, `Condvar`-coalesced shell detection with non-blocking timeout readers and UNC `%PATH%` skipping, `AppData`/`.cache` watcher exclusions, and parallel workspace/PTY startup.
- **Slimmer 34 px title bar & monitor work-area bounds clamping:** Reduced default chrome heights (`--titlebar: 34px`, `--pane-head: 34px`, `--statusbar: 24px`) and clamped saved and restored window bounds against the monitor's usable work area (`Monitor::work_area()`) so borderless windows never overlap third-party desktop top bars or DWM invisible frame offsets.
- **Standard tabs inside Admin windows, WSL `-u root`, and multi-shell privilege parity:** When byndery runs as Administrator on Windows, standard tab requests spawn a genuine Medium-Integrity unelevated broker via `CreateProcessWithTokenW` over an `S:(ML;;NW;;;ME)`-labeled, SID-restricted named pipe (and `sudo -u $SUDO_USER` on Unix). Elevating WSL profiles now injects `-u root` for genuine Linux `uid=0(root)` sessions; Unix elevation uses `sudo -- /usr/bin/env` instead of `sudo -E` for compatibility with `env_reset` sudoers; all Admin/Root menus, shortcuts, and status-bar indicators reflect the active shell profile with zero PowerShell bias; and detected profiles are clearly named **PowerShell 7** (`pwsh.exe`) and **Windows PowerShell 5.1** (`powershell.exe`).
- **Standalone native Settings OS window:** `Ctrl+,` now opens Settings in its own native OS window (zero workspace/terminal overhead, opaque surface, live cross-window settings sync, and direct navigation via window IPC) instead of an in-window overlay. Added selectable text and custom context menus inside Settings, lingering revert rows with inline `Undo` under `@modified`, and automatic pruning of settings that match defaults.
- **Multi-shell tabs & unified shell picker:** Removed the single-shell-per-window restriction so tabs and split panes from different shell profiles (PowerShell 7, Windows PowerShell 5.1, zsh, Git Bash, Command Prompt, WSL) can run side-by-side inside the same window. Consolidated shell launching into the terminal tab bar's `+ ▾` picker (`click` opens a standard tab in the current window, `Ctrl+click` or the shield icon opens an Admin/Root tab, `Shift+click` or the window icon opens a new window), and removed duplicate shell, Git branch, and layout controls between the title bar and status bar.
- **Per-shell Light/Dark palettes & translucency fixes:** Added 5 adaptive high-contrast per-shell schemes (`shell-powershell`, `shell-cmd`, `shell-gitbash`, `shell-wsl`, `shell-zsh`, bringing built-in schemes to 30), kept WebGL2 active with corrected premultiplied alpha blending so switching Solid ↔ Acrylic preserves identical terminal font sizing and opaque text, and collapsed Windows 10 SWCA shadow insets on Acrylic so the window keeps its exact bounds with zero frosted-border growth.
- **Split-pane ergonomics & paste safety:** Enforced a `220×120` px minimum split-pane size guard, added compact pane headers with direct Close and Zoom controls, and enabled trailing newline trimming on paste by default (`trimTrailingNewlineOnPaste`).
- **Master-Detail Extensions manager:** Replaced the Optional Packs card grid with a Master-Detail `Settings → Extensions` view (`Installed | Browse` switch, grouped list, compact Sources drawer, and detail inspector) and moved extension-specific configuration (zsh plugins, prompt style, Clink integration, PATH entries) into each extension's detail panel.
- **3-mode layout & desktop polish:** Removed the `Companion` layout mode in favor of three focused modes (`Workspace`, `Terminal`, `Reader`, `Ctrl+Shift+1..3`; legacy `--layout companion` maps to `workspace`), replaced native blocking confirm dialogs with an instant custom confirm modal, and upgraded desktop typography scale and `24×24` icon clarity.

## [0.1.1] - 2026-12-09

Windows installer modernization, system-wide Explorer shortcuts, in-place Administrator terminal tabs, modern themed context menus, and Optional Packs / workspace polish.

- **Per-machine Windows NSIS installer & elevated updater:** Switched Windows Setup to per-machine (`C:\Program Files\byndery`) with a modernized Install Location & Options wizard (eliminating the legacy `SHAutoComplete` / `Filesl` path-edit bug), custom branded sidebar and header artwork, clean migration from legacy per-user installs (`%LOCALAPPDATA%\Programs\byndery` and `%LOCALAPPDATA%\byndery`) preserving user settings and packs, proper CLI option parsing via `GetParameters`, and elevated `ShellExecuteW` auto-updates.
- **Windows Explorer & system shortcuts:** Added machine-wide "Open in byndery" for folders, folder backgrounds, and drives, "Open with byndery" for files, Windows "Open with" app registration, `App Paths` (`Win+R` → `byndery`), `byndery://` protocol handler, and optional Machine `PATH` registration for `byndery-cli`.
- **In-place Administrator terminal tabs:** Added elevated terminal tabs inside standard windows via `Alt+Shift+T`, the tab bar shield button, profile popover, and right-click menus—backed by a Windows UAC ConPTY broker (and Unix `sudo`), distinguished by an amber Admin badge and accent bar.
- **Modern custom context menus & `Ctrl+Shift+C` path copy:** Replaced native Win32 popup menus with modern themed custom context menus and added consistent `Ctrl+Shift+C` path copying across the File Tree, Editor, Terminal, and Path Bar.
- **Optional Packs & workspace refinements:** Overhauled Settings → Optional Packs to display verified installed items, install path (`Open Folder` / `Copy Path`), disk size, and direct "Use it now" actions, alongside Settings Studio, Integrations Hub, Terminal, Diff, and Markdown WYSIWYG refinements.

## [0.1.0] - 2026-12-04

Commercial overhaul across terminal architecture, settings, IDE/agent integration, optional packs, and Markdown editing.

- **Strict single-shell windows:** Removed prompt-level shell blending (`windows.zsh` and Settings → Commands). Every window runs one shell profile cleanly across all tabs and splits; selecting another profile opens a dedicated window. Windows Default Terminal handoffs respect per-shell window routing (`newWindow` or `reuseSameShell`).
- **Native terminal replacement:** Upgraded PTY IPC to binary Tauri channels, moved all backend I/O off the UI thread, restored native OS file drag-and-drop, and added binary-tree split panes, floating terminal regex search (`Ctrl+F`), ligatures, OSC 0/2/7/8/9;4/9;9/52/99/133/633/777 support, DECSET 1004 focus reporting, and native Mica/Tabbed/Acrylic/Vibrancy window materials.
- **3-zone Settings Studio:** Added instant fuzzy search, `@modified` filtering, a live 60 fps Terminal and Markdown preview panel, system font enumeration (`fontdb`), per-profile background images with opacity/blur/stretch/9-point alignment, and a 25-scheme Color Scheme Studio with live WCAG contrast badges and Windows Terminal / iTerm2 / Ghostty import and export.
- **IDE and coding agent integration:** Added four layout modes (`Workspace`, `Terminal`, `Reader`, `Companion` with Always-on-Top pin), a `Files | Changes` review panel with `@codemirror/merge` diffs and session baselines, auto-detected IDE call-out (`VS Code`, `Cursor`, `Windsurf`, `Antigravity`, `Zed`, `JetBrains`, `Neovim`), native Claude Code WebSocket IDE bridge, universal authenticated local MCP server, and `byndery-cli` (`--open`, `--diff`, `--wait`, `mcp`).
- **Optional extensible packs:** Moved MSYS2 + zsh, Powerlevel10k + plugins, Clink, Starship, Nerd Fonts, and CLI tools into a declarative, SHA-256-verified Pack Manager with Global and China mirror support and custom manifest support.
- **Flagship WYSIWYG Markdown mode:** Introduced a pluggable Editor Mode Registry with a full-featured, lossless WYSIWYG Markdown mode (Visual / Split / Source switching, interactive DOM tables, `/` slash menu, floating formatting toolbar, block drag handles, GitHub Alerts and foldable callouts, rich fenced code blocks, lazy KaTeX math, lazy Mermaid diagrams, drag-drop/paste image assets, collapsible YAML/TOML frontmatter cards, Document Outline with scroll-spy, Auto-TOC, Typewriter/Focus modes, CJK-aware stats, and HTML/PDF export).
- **Reliability and security hardening:** Fixed SQLite FTS5 update-trigger desync on history pruning, server-side secret redaction, atomic lossless BOM/EOL file writes, symlink-safe pack extraction, and SemVer pre-release update checks.

## [0.0.2] - 2026-11-13

byndery is now a Tauri app: a Rust backend and the system's own web view instead of Electron's bundled Chromium.

- Smaller: the Windows x64 installer drops Chromium and carries its Linux tools as one archive. git's 149 duplicate command files and MSYS2's translations, man pages and docs are left out.
- Your Linux tools (MSYS2) now live in your user folder, `%LOCALAPPDATA%\com.holarky.byndery\msys64`. Updates keep them, and any packages you add with pacman.
- A command that no system knows offers to install itself with pacman.
- Settings > Shell: switch each zsh plugin on or off, and set aliases, environment variables and extra PATH folders for zsh and bash.
- Settings > Tools (Windows): see and repair byndery's Linux tools, install or remove packages, and update them all. Explorer gets "Open in byndery"; Claude Code can use byndery's bash; the Linux tools can go on your PATH.
- PowerShell terminals report their commands, exit codes and folder, so command marks, the command memory and folder sync work there too.
- WSL distributions appear as profiles. Paths dropped or pasted into a terminal take that terminal's form: `C:\x`, `/c/x` or `/mnt/c/x`.
- Installing over 0.0.1 removes the Electron build and keeps your settings, command history and default-terminal choice.

## [0.0.1] - 2026-11-13

The first release brings a terminal, file tree, editor, command history and settings together in one desktop app.

- Windows: per-user installers for x64 and ARM64; PowerShell and Command Prompt run with the signed-in user's permissions.
- macOS: DMG installers for Intel and Apple Silicon.
- Linux: AppImage, deb and rpm packages for x64 and ARM64.
- Windows x64 bundles MSYS2 with zsh, git and the prompt tools; other builds use shells provided by their operating system.
- Automatic update checks and SHA-256 verification; updates install on close for Windows NSIS and Linux AppImage builds. "Install now" reopens byndery after the Windows installer finishes.
- Windows 11 22H2 and later: byndery can be the default terminal, so PowerShell, Command Prompt and other console programs started from Start, Explorer or Run open as byndery tabs. The installer's finish page offers it, Settings → General switches it, and uninstalling restores the previous choice.
