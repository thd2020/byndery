# Byndery design route

2026-12-26 (VS Code workbench redesign, multi-tab controls, native all-language intelligence & Office CJK/watermark fixes):
1. **Desktop IDE workbench, 44 px Activity Bar & flat in-workbench Settings.** Replaced the standalone web-card Settings window, warm sepia light palette, pill switches/badges, and serif UI chrome option with a crisp neutral daylight-gray / obsidian-zinc desktop workbench (`#0078d4` / `#3794ff` default accent, `2 px`/`3 px` radii, `32 px` titlebar with 3 VS Code pane toggle icon buttons, flush `34 px` structural tabs, flat `22 px` status bar). Added a `44 px` left **Activity Bar** hosting **Explorer** (`Ctrl+Shift+E`), **Workspace Search & Replace** (`Ctrl+Shift+F`), **Source Control** (`Ctrl+Shift+G`), **Command History** (`Ctrl+K`), **Extensions** (`Ctrl+Shift+X`), and **Integrations**, plus bottom **Shell Profiles** and **Manage** menus. **Settings** (`byndery://settings`), **Keyboard Shortcuts** (`byndery://keybindings`), **Color Schemes** (`byndery://schemes`), **Extension Details** (`byndery://extension/<id>`), and **Command Output** (`byndery://history/<id>`) now open as in-workbench editor tabs, with Settings organized as a `188 px` category tree beside a flat single-column `.vs-setting-item` stream (`2 px` vertical left modified bar, `16×16 px` left checkboxes, hover gear reset menu, `@modified` filter, and `Open Settings (JSON)`).
2. **Multi-file `Ctrl+click` opening & full VS Code tab lifecycle.** `FileTree` now uses a multi-selection model (`Ctrl/Cmd+click` toggles selection and opens each clicked file as a separate kept-open tab while promoting any existing preview tab; `Shift+click` selects a range for batch `Enter` open, Git stage/unstage, copy, or delete; middle-click opens kept-open; `Ctrl+Enter` / `Right Arrow` in `Ctrl+P` opens background tabs without closing Quick Open). `EditorArea` distinguishes italic Preview, Kept-Open (`Ctrl+K Enter`), and sticky left-grouped **Pinned** tabs (`Ctrl+K Shift+Enter`, protected from `Close Others`, `Close to the Right/Left`, `Close Saved` `Ctrl+K U`, and `Close All` `Ctrl+K Ctrl+W`), adds a 30-entry `Reopen Closed Editor` (`Ctrl+Shift+T`) stack, zone-clamped drag reordering, horizontal wheel scrolling, and a full VS Code tab context menu.
3. **Native all-language expanded lint, hover cards, inline Peek & Rust cross-file symbol engine.** Added `src-tauri/src/symbols.rs` (incremental mtime-cached multi-language workspace symbol extractor, import-path resolver supporting `./`, `tsconfig.json` `paths`, Rust `crate::`, Python modules, and Markdown anchors, plus workspace regex search and atomic multi-file replace) and extended `src-tauri/src/lsp.rs` (`references`, `signatureHelp`, `rename`). On the renderer side, `src/renderer/src/editor/intelligence/` delivers zero-LSP-required intelligence across `code`, `markdown`, `vector-diagram`, `delimited` (`csv`/`tsv`/`psv`/`;`), and `notebook` modes: stacked **Pretty Diagnostic**, **Variable**, and **Definition** hover cards with `@lezer/highlight` syntax previews and one-click Quick Fix actions; expanded semantic lint (unused bindings/imports with `.cm-lint-unnecessary` dimming, `@deprecated` strikethrough, duplicate declarations/keys/CSS properties/HTML IDs, unreachable code, assignment-in-condition, `NaN`/self-comparisons, 3-way merge conflict actions, Trojan-Source bidirectional Unicode, hardcoded secrets, broken Markdown links/anchors/footnotes, undefined CSS `--vars`, and missing SVG `url(#id)` targets); `Ctrl+click` and 4-stage `F12` Go to Definition; embedded `Alt+F12` / `Shift+F12` split Peek widgets; Read/Write occurrence highlights; `F2` Inline Rename; Error Lens; `Ctrl+.` Lightbulb menu; Signature Help; Inlay Hints; Inline Color Swatches with a 2D HSV/alpha picker; Reference CodeLens; and interactive Symbol Breadcrumbs with Sticky Scroll.
4. **ONLYOFFICE HarfBuzz CJK glyph scale guard & non-destructive Office watermark hiding.** Root-caused overlapped Chinese characters in mixed Latin/CJK headings (such as `"周报2024/5/17"`) to ONLYOFFICE `sdkjs` + `fonts.wasm` caching a single `hb_font_t*` across `SetFace` (`1 pt`), Canvas (`22 pt`), and `TextMeasurer` (`576 pt`) without invalidating `m_pHBFont` (compounded by `fonts.js` looking up `Module["ASC_HB_FontFree"]` without its leading underscore). `installHarfBuzzFontScaleGuard` + `installFontsWasmExportSniffer` in `packs/office-onlyoffice/overlay/src/guards.ts` now captures `_ASC_HB_FontFree` from `fonts.wasm` instantiation and frees/re-syncs `m_pHBFont` + `FT_Set_Char_Size` whenever font scale or DPI changes, paired with expanded macOS/Feishu/Linux CJK font aliases (`PingFang SC`, `Source Han Sans/Serif`, `Noto Sans/Serif CJK`, `Songti SC`, `Heiti SC`) and `Microsoft YaHei`-first fallback ordering in `office_server.rs`. For embedded watermarks (such as Feishu `cli_*` IDs, Word `PowerPlusWaterMarkObject` / `WordPictureWatermark` / Watermarks gallery SDTs / rotated `behindDoc` header shapes, Excel `<picture>` backgrounds, and PPTX master/slide watermarks), `src-tauri/src/office.rs` detects and strips watermarks into in-memory loopback blobs (`editor.hideOfficeWatermarks: true` by default) without mutating disk files on open, exposing a `Watermark Hidden` / `Watermark Shown` toggle in the Office toolbar.

2026-12-25 (ONLYOFFICE 3-in-1 & large-DOCX reliability): High-fidelity offline Office suite, local OS font server, styled `docx-preview` fallback, and Umo complexity guard:
1. **Opt-in ONLYOFFICE Suite 3-in-1 Optional Extension (`office-onlyoffice`).** While lightweight HTML/canvas editors (`Umo Editor`, `Univer Sheets`, `PPTist`) work great for typical files, massive engineering Word documents (e.g., 40+ MB `word/document.xml`, 180+ tables / 55k+ cells, landscape sections, headers/footers, Track Changes) overwhelm ProseMirror/HTML conversion and lose pagination fidelity. Byndery now offers an opt-in 33.4 MiB `office-onlyoffice` pack (`AGPL-3.0-only` + Section 7 intact upstream branding, explicit consent modal before install) running ONLYOFFICE's canvas editors + client-side `x2t-wasm` 100% offline inside the authenticated loopback iframe, with multi-engine routing (`family: "suite"`), a live toolbar Engine Switcher (`ONLYOFFICE Suite` ↔ `Univer Sheets` / `Umo Editor` / `PPTist`), engine-aware `Save As` filters, `AscCommon.History` post-save dirty tracking, `WeakSet`-scoped deferred `downloadAs` ownership, and automatic `x2t` worker teardown after >10 MiB conversions.
2. **Local OS font server (`fontdb` + SFNT/TTC `g_fonts_selection_bin` + No-Squares fallback).** Rather than inflating the pack with hundreds of megabytes of CJK/Office fonts, `src-tauri/src/office_server.rs` scans OS fonts lazily once via `OnceLock`, seeks only SFNT/TTC table headers (`head`, `hhea`, `OS/2`, `post`) in ~150 ms debug (~30 ms release) without loading full `.ttc` bodies, dynamically serves `/sys-fonts/sys_<N>` and `AllFonts.js` with bit-exact v2 `g_fonts_selection_bin` metrics + Chinese GB2312 / Latin Office aliases (`宋体`/`SimSun`, `黑体`/`SimHei`, `仿宋`/`仿宋_GB2312`, `楷体`/`楷体_GB2312`, `微软雅黑`, `Calibri`, `Arial`), and builds sorted disjoint `__fonts_ranges` character fallback triples ("No-Squares Mode") so mixed CJK, Latin, and engineering symbols never fall back to tofu boxes.
3. **Built-in lazy `docx-preview` fallback & streaming DOCX complexity guard.** Rust `inspect_docx_complexity` inspects `.docx` ZIP/XML structure in streaming fashion without loading full DOM trees, automatically guarding Umo Editor when a document exceeds safe HTML-editor complexity thresholds and presenting a lazy-loaded, DOM-sanitized `docx-preview` (`Apache-2.0`) paginated read-only view (stripping dangerous tags/attributes/`@import`/remote images and intercepting links via `ctx.openExternal`) with one-click **Install ONLYOFFICE Suite**, **Open in Desktop App**, and **Open in Umo Anyway**.
4. **Adaptive Office RPC timeouts, progress heartbeats & loopback blob streaming.** `office-frame.ts` scales RPC load/save deadlines by file size (`90s–240s`), resets the watchdog on iframe `load-progress` heartbeats, recovers cleanly if a late `loaded` frame arrives, runs `inspectFidelity()` asynchronously off the critical load path, and streams large binaries via token-scoped loopback URLs (`/blobs/<id>`) with deterministic `releaseActiveBlob()` cleanup.

2026-12-25: Optional offline MS Office extensions, loopback pack runtime, surgical Rust `.xlsx` engine, and built-in SVG/Mermaid, Jupyter Notebook, and Google Cloud Shortcut modes:
1. **Mature Office editors as isolated Optional Extensions (lean MIT core).** Rather than maintaining ~40k lines of hand-rolled Excel/Word/PowerPoint JS editors in core (and bundling 17 third-party npm packages into every installer), full MS Office editing now ships as three 100%-offline optional extensions installed on demand from **Settings → Extensions** (`kind: "office-editor"`): **Univer Sheets** (`Apache-2.0`, 2.35 MiB, `.xlsx`/`.xlsm`/`.xlsb`/`.xls`/`.ods`), **Umo Editor** (`MIT`, 2.87 MiB, `.docx`/`.docm`/`.dotx`/`.doc`/`.odt`/`.rtf`), and **PPTist** (`AGPL-3.0-only`, 1.64 MiB, explicit pre-install consent modal, upstream UI in Simplified Chinese, `.pptx`/`.pptm`/`.ppsx`/`.ppt`/`.odp`). When an Office extension is not installed, Byndery renders a fast built-in read-only preview (`office_preview_file`) with one-click SHA-256 install and automatic live tab hot-upgrade.
2. **Authenticated loopback runtime & `BynderyOfficeBridge` v1.** `src-tauri/src/office_server.rs` lazily binds an ephemeral `127.0.0.1` HTTP server guarded by a per-process 256-bit constant-time path token, `Host` header validation, `GET`/`HEAD`-only enforcement, traversal/symlink-escape checks, and a strict offline CSP (`default-src 'self' data: blob:; connect-src 'self' data: blob:; script-src 'self'`). The thin core host (`src/renderer/src/editor/modes/office/office-frame.ts`) communicates with each isolated iframe via a session-pinned `postMessage` contract (`src/shared/office-bridge.ts`) covering load/reload, dirty tracking, save/export, live theme sync, `Ctrl+L` semantic references, and bridged host shortcuts.
3. **Surgical Rust `.xlsx`/`.xlsm` round-trip, keep-alive tabs & binary dirty fix.** `src-tauri/src/office.rs` bridges Univer JSON snapshots to disk via `umya-spreadsheet`, surgically patching existing `.xlsx`/`.xlsm` workbooks in place so charts, embedded images, formulas, styles (`openpyxl` `00RRGGBB` colors, explicit underlines, ECMA-376 default gridlines), and `.xlsm` VBA macros survive round-trips—while automatically stripping `vbaProject.bin` when saving `.xlsm` as `.xlsx`—and returning a content signature (`sig`) for race-free self-save echo suppression. `EditorArea` (`host.ts`) fixes binary dirty-state tracking (`resolveTabDirtyChange`) and keeps stateful Office tab iframes alive in hidden `.ed-keepalive-slot` containers across tab switches so unsaved edits and undo stacks are never lost.
4. **Core built-in modes expanded with zero new core npm dependencies.** Built-in **PDF Studio** (`modes/pdf`) stays intact; CSV/TSV/PSV/TAB splits cleanly into **Delimited Data** (`modes/delimited`, `Grid | Split | Source` with byte-exact `rawToken` round-trip). Three new built-in zero-dep modes land alongside them: **Google Workspace Cloud Shortcuts** (`modes/office/cloud-shortcut.ts` for `.gdoc`/`.gsheet`/`.gslides`/`.gdraw`/`.gform`/`.gmap`/`.gsite`/`.gscript`), **Live Split SVG & Mermaid Studio** (`modes/vector-diagram`, priority 110, `.svg`/`.mmd`/`.mermaid` with DOMPurify-sanitized preview, pan/zoom, pixel eyedropper, inspector rail, and SVG/PNG export), and **Native Jupyter Notebook** (`modes/notebook`, priority 115, `.ipynb` with `Notebook | Raw JSON`, lossless nbformat v4.x serialization, lazy CodeMirror 6 cells, KaTeX/Mermaid Markdown, rich MIME + SGR ANSI outputs, Outline rail, and `@file.ipynb#cell-N` refs).

2026-12-23: Path-bar terminal jump, binary editor pipeline, and PDF Studio:
1. **Direct `>_` jump for the tree's displayed root folder.** Subfolder rows gained a hover `>_` button on 2026-12-11, but when a root like `~` fills the tree viewport there is no empty background to right-click and the breadcrumb bar had no terminal action. `#tree-head` now pairs a dedicated `#tree-cd` (`>_`, `Alt+Shift+G`) button with `Go to Folder in Terminal` and `Open New Terminal Here` on every breadcrumb segment in `PathBar`, disabling `Go to Folder in Terminal` with a clear reason only when a live shell-integrated terminal is already confirmed in that folder (so unintegrated shells like plain `cmd.exe` are never blocked by stale initial CWD state).
2. **Binary-first Editor Host & Windows Office lock awareness.** `EditorModeRegistry` now lets modes declare binary or per-extension file kinds (`fileKindFor`, e.g. binary `.xlsx` vs text `.csv`, binary `.docx` vs text `.rtf`) alongside `v0.2.0`'s read-only streaming preview modes. Editable binary files stream across Tauri v2 IPC via raw `tauri::ipc::Response` / `InvokeBody::Raw` buffers (up to 200 MB) without JSON byte-array bloat, support cross-kind `Save As` transitions (`.docx` ↔ `.md`/`.rtf`, `.xlsx` ↔ `.csv`), reload in place when external scripts or coding agents rewrite them on disk, and watch sibling `~$` (including Word's 2-char stem truncation) and `.~lock.*#` files plus Win32 sharing locks so users get calm live lock notices and one-click `Save Copy As…`.
3. **Built-in PDF Studio (`modes/pdf`).** Virtualized HiDPI `pdfjs-dist` v4 reader + `@cantoo/pdf-lib` serializer with `Paper | Warm Sepia | Smart Dark` themes, de-hyphenated text layer, internal link jump stack (`Alt+Left` / `Alt+Right`), AcroForm filling & flattening, highlights/FreeText (with automatic HiDPI PNG fallback for CJK glyphs)/ink/signature stamps, page rotate/reorder/delete/insert/merge/extract, and Zotero-style Markdown highlight export. *(Initial hand-rolled JS Workbook/Document/Presentation modes landed here and were replaced on 2026-12-25 by the isolated Optional Office Extensions and core `modes/delimited` above.)*

2026-12-18: macOS builds now keep xterm's built-in DOM terminal renderer instead of loading `@xterm/addon-webgl`, preventing blank terminal panes in transparent macOS `WKWebView` windows (such as macOS Tahoe on Intel Metal drivers) while Windows and Linux keep WebGL2 rendering.

2026-12-13: `v0.2.0` expands Byndery across five pillars while keeping the core binary lean and dependency-light:
1. **Multi-format editor, built-in standard lint, and Language Extensions.** Built-in CodeMirror language support covers 30+ common code and config formats with zero-process standard syntax/structural linting (`src/renderer/src/editor/lint.ts`), safe local formatting (`Alt+Shift+F`, optional `editor.formatOnSave`), and live Code Outline (`Alt+Shift+O`). Heavy cross-file intelligence (LSP via `src-tauri/src/lsp.rs` and `src/renderer/src/editor/lsp-client.ts`) and declarative niche grammars (`src/renderer/src/editor/languages.ts` with ReDoS guards) live in optional per-language extensions under **Settings → Extensions → Languages**, keeping core installs fast while matching VS Code's built-in vs. extension split.
2. **Standardized Settings architecture and textbook wording.** Settings is grouped into four macro sections (**Application**, **Terminal**, **Workspace**, **Extensions & Integrations**), with **Profile Defaults** nested inside **Terminal → Profiles**, **Files & Source Control** consolidated under **Workspace**, live active-profile forwarding into the standalone Settings OS window, and consistent textbook US English copy throughout.
3. **In-place binary, media, and data preview tools.** `src-tauri/src/inspect.rs` probes magic bytes and parses binary headers (ELF, PE/COFF, Mach-O, WASM, PNG, PDF, SQLite, ZIP), streams bounded hex/archive/SQLite/font data (with 256 MiB decompression caps and a 4-second `rusqlite` interrupt watchdog), and serves ranged media over `byndery-file://` (clamping all byte ranges to 8 MiB). Nine lazy-loaded preview modes (`src/renderer/src/editor/modes/preview/`) render images/SVG, audio waveforms, video, CSV/TSV tables, SQLite databases, archives, fonts, PDFs, and hex/structured headers read-only without risking accidental binary overwrites.
4. **IDE-grade Source Control.** Replaced the minimal `Changes` tab with a full **Source Control** panel (`src/renderer/src/git-panel.ts`, `src-tauri/src/git.rs`) featuring Merge Conflicts, Staged Changes, Changes, Agent Session, a multi-lane SVG Commit Graph with live search, Branches, Stashes, a Commit Composer (Amend, Commit & Push, Undo Last Commit), status-bar Branch Switcher and Ahead/Behind Sync pill, CRLF-safe hunk staging/unstaging in Diff Mode, editor Git gutter indicators, and index-preserving discard logic (`git ls-files` + `git checkout --` so staged hunks and renames are never lost).
5. **Visual tweaks & translucency parity.** Unified `resolveEffectiveMaterial`, `computeSurfaceAlpha`, `resolveBackgroundGradientCss`, and `resolveBackgroundImageUrl` in `src/renderer/src/theme.ts` so CSS chrome, WebGL2 terminals, and the Settings live preview share identical monotonic alpha curves and Win10/Win11 21H2 (`< 22523`) SWCA Acrylic rules. Added Glass Presets (`Solid`, `Tinted`, `Frosted`, `Clear`), specular glass sheen, Background Gradients, Image HSB/blur-overscan/scrim controls, and WCAG AA foreground tokens (`--accent-fg`, `--warn-fg`).

2026-12-11: Brand name capitalized to **Byndery** across the desktop app, window titles, macOS `.app` bundle, Linux desktop metadata, Windows installer and Explorer menus, color schemes, and documentation (technical identifiers, CLI binary names, config directories, and release asset filenames remain lowercase for compatibility).

2026-12-11: `v0.1.2` silent folder jump, launch-stall hardening, work-area bounds clamping, and full multi-shell privilege parity:
1. **Hover `cd` button + silent in-place `cd` + one-way Follow Terminal Folder.** Directory click in the file tree now strictly expands/collapses; moving the terminal uses a hover/selected `>_` directory button or context menu (*Go to Folder in Terminal*). Integrated shells (PowerShell 5.1/7, Zsh, Bash) bind `Ctrl+Shift+F11` (`\x1b[23;6~`) to read a private per-session path file (`BYNDERY_CD_FILE`), change directories silently, preserve any half-typed prompt input, redraw the prompt in place, and leave zero command-history traces. The sidebar link button (`Follow Terminal Folder`) is strictly one-way from Terminal → Sidebar.
2. **Home-folder default & ConPTY cold-launch reliability.** `general.restoreSession` defaults to `false` so new windows open in `~`. Eliminated cold-launch stalls by buffering early `xterm.onData` before `api.term.create` (preserving ConPTY `\x1b[6n` CPR replies), releasing `Slot` locks before blocking PTY I/O, coalescing concurrent `shell::detect()` probes with non-blocking timeout readers and UNC `%PATH%` skips, ignoring `AppData`/`.cache` in the recursive file watcher, and loading workspace files in parallel with PTY boot.
3. **Slimmer 34 px title bar & monitor work-area bounds clamping.** Tightened default chrome heights (`--titlebar: 34px`, `--pane-head: 34px`, `--statusbar: 24px`) and clamped saved and restored window bounds to `Monitor::work_area()` so borderless windows never overlap third-party desktop top bars or persist DWM invisible frame offsets.
4. **Standard-privilege tabs inside Admin windows, WSL `-u root`, and multi-shell privilege parity.** Reused the authenticated hidden ConPTY named-pipe broker at Medium Integrity (`CreateProcessWithTokenW` from the desktop shell token + `S:(ML;;NW;;;ME)` pipe label) so elevated Windows instances can still spawn genuine standard-privilege tabs (and `sudo -u $SUDO_USER` on Unix). WSL elevation injects `-u root` for genuine Linux `uid=0(root)` sessions; Unix elevation uses `sudo -- /usr/bin/env` instead of `sudo -E`; all Admin/Root menus and status-bar indicators reflect the active profile symmetrically without PowerShell bias; and detected profiles distinguish **PowerShell 7** (`pwsh.exe`) from **Windows PowerShell 5.1** (`powershell.exe`).

2026-12-09: `v0.1.2` desktop polish, standalone Settings window, multi-shell tabs, and Master-Detail Extensions:
1. **Standalone native Settings OS window.** Settings moves out of an in-window modal overlay into its own dedicated Tauri native OS window (`?view=settings`), syncing edits across open workspace windows in real time while keeping Settings opaque and responsive. Text inside Settings is selectable with custom context menus; reverting an item under `@modified` keeps a lingering row with inline `Undo`, and values equal to defaults are pruned from `settings.json`.
2. **Multi-shell tabs in one window.** Prompt-level shell blending (`windows.zsh` / Settings → Commands) remains removed, while the single-shell-per-window lock is lifted: each terminal tab and split pane runs its own native shell profile cleanly inside the same workspace window. The terminal tab bar's `+ ▾` picker is the single shell launcher (`click` opens a tab in the current window, `Ctrl+click` or the shield icon opens an Administrator tab, `Shift+click` or the window icon opens a separate window), and duplicate shell, Git branch, and layout controls between the title bar and status bar are removed.
3. **Master-Detail Extensions manager.** Settings → Extensions replaces the Optional Packs card grid with an `Installed | Browse` Master-Detail layout, compact Sources drawer, and extension-owned configuration (zsh plugins, prompt style, Clink, PATH options) right inside each extension's detail pane.
4. **Per-shell palettes, translucency, and terminal ergonomics.** Adds 5 adaptive high-contrast Light/Dark per-shell schemes (30 built-in schemes total), keeps WebGL2 active with corrected premultiplied alpha blending so Acrylic preserves exact terminal font metrics and opaque glyphs, collapses Windows 10 SWCA shadow insets on Acrylic so window bounds stay fixed with zero frosted-border growth, binds a CSI clear-line sequence across PowerShell/Bash/Zsh/Clink for clean folder sync, adds a `220×120` px split-pane minimum-size guard with compact Close/Zoom headers, and trims trailing newlines on paste by default.
5. **Focused 3-mode layout and crisp desktop chrome.** Removes `Companion` layout (`Workspace`, `Terminal`, `Reader` via `Ctrl+Shift+1..3`; `--layout companion` maps to `workspace`), replaces native blocking confirms with a custom instant confirm modal, and steps up desktop typography and `24×24` icons.

2026-12-08: `v0.1.1` follow-up polish across Windows installation, system integration, elevated terminals, and workspace UX:
1. **Per-machine Windows NSIS setup & elevated updates.** Setup now installs into `C:\Program Files\byndery` (capitalized to `C:\Program Files\Byndery` on 2026-12-11) with a custom `nsDialogs` Install Location & Options page (using a plain Win32 Edit control without `SHAutoComplete` to eliminate the `Filesl` path-editing bug), branded sidebar/header artwork, legacy per-user migration (0.0.1 Electron + 0.0.2/0.1.0 per-user Tauri), and an elevated `ShellExecuteW("runas")` auto-updater.
2. **Complete Windows Explorer & shell integration.** Registers machine-wide "Open in byndery" (folders, folder backgrounds, drives), "Open with byndery" (files), Windows "Open with" `Applications\byndery.exe` supported types, `App Paths` (`Win+R` → `byndery`), `byndery://` protocol handler, and optional Machine `PATH` for `byndery-cli`.
3. **In-place Administrator terminal tabs.** Keeps normal windows unprivileged (`asInvoker`) while letting users open individual elevated tabs (`Alt+Shift+T`, tab bar shield button, profile popover, right-click menu) via an authenticated Windows UAC ConPTY broker (or `sudo` on Unix), clearly marked with an amber Admin badge and top accent bar.
4. **Modern themed custom context menus & ubiquitous path copying.** Replaces native Win32 popup menus with custom themed menus (icons, shortcut badges, full keyboard navigation) and binds `Ctrl+Shift+C` across the File Tree, Editor, Terminal, and Path Bar.
5. **Pack inventory & workspace refinements.** Added verified installed items, install location (`Open Folder` / `Copy Path`), disk size, and direct "Use it now" actions (later redesigned into the Master-Detail Extensions view in `0.1.2`), paired with Terminal, Diff, and Markdown WYSIWYG fixes.

2026-12-04: 0.1.0 overhauls Byndery around six decisions:
1. **Native unblended shells (no shell blending).** Prompt-level zsh/PowerShell/cmd command routing (`windows.zsh` and Settings → Commands) is removed so each shell runs natively with its own path dialect, appearance, and state. (0.1.0 initially locked each window to one profile; 0.1.2 lifted that to allow multi-shell tabs inside one window.)
2. **Native terminal performance on Tauri v2 + xterm.js 6.** Rather than rewriting a cross-platform GPU glyph renderer from scratch (since `libghostty-vt` is parser-only), Byndery stays on Tauri v2 + xterm.js 6 and replaces JSON PTY events with binary `tauri::ipc::Channel<Response>` streams, makes every backend I/O command async, restores native OS file drag-and-drop, and adds split panes, terminal search, ligatures, OSC 0/2/7/8/9;4/9;9/52/99/133/633/777, DECSET 1004, and native Mica/Tabbed/Acrylic/Vibrancy window effects.
3. **3-zone Settings Studio.** Instant fuzzy search, `@modified` filter, sticky 60 fps live Terminal/Markdown preview, Rust `fontdb` system font discovery, per-profile backgrounds/blur/9-point alignment, and a Color Scheme Studio (expanded to 30 built-in schemes in 0.1.2) with live WCAG contrast and Windows Terminal / iTerm2 / Ghostty import and export. Moved to a standalone native OS window in 0.1.2.
4. **Universal IDE & agent integration.** Layout presets (`Workspace`, `Terminal`, `Reader` with Always-on-Top; `Companion` was dropped in 0.1.2), `Files | Changes` review panel backed by `@codemirror/merge` + Git HEAD / Session Baselines, auto-detected IDE call-out (`VS Code`, `Cursor`, `Windsurf`, `Antigravity`, `Zed`, `JetBrains`, `Neovim`), native Claude Code WebSocket IDE bridge (`~/.claude/ide/`), authenticated local HTTP MCP server + `byndery-cli mcp` stdio proxy, and `byndery-cli --open / --diff / --wait`.
5. **Declarative optional extensions.** MSYS2 + zsh, Powerlevel10k + plugins, Clink, Starship, Nerd Fonts, and CLI tools (`rg`, `fd`, `fzf`, `bat`, `jq`) move out of core installers into an extensible SHA-256-verified Pack Manager (`Settings → Extensions` in 0.1.2) with Global and China mirror support.
6. **Lossless WYSIWYG Markdown as the first Editor Mode.** Built on a pluggable `EditorModeRegistry` (`markdown`, `diff`, `code`) using CodeMirror 6 live preview + interactive DOM widgets (instead of ProseMirror/Milkdown) so edits stay byte-exact in git alongside coding agents while delivering interactive tables, `/` slash menu, floating selection toolbar, drag-reorder handles, GitHub Alerts, rich code blocks, lazy KaTeX math, lazy Mermaid diagrams, clipboard/drag-drop images, YAML/TOML frontmatter cards, Document Outline, Split Preview, and HTML/PDF export.

2026-11-13: Byndery moved from Electron to Tauri: the backend is Rust (`src-tauri`) and the page is drawn by the system's own web view. Release installers cover Windows x64 and ARM64, macOS Intel and Apple Silicon, and Linux x64 and ARM64, and on Windows 11 22H2 and later Byndery can be the default terminal (see [`RELEASE.md`](RELEASE.md)).

Written 2026-11-09, when the first build of the terminal, the file tree and the editor landed. [`landscape.md`](landscape.md) has the market scan this builds on; older sections below describe the original 0.0.1–0.0.2 design where still relevant.

![Screenshot of Byndery in light mode with the file tree on the left, a zsh terminal with the rainbow prompt in the middle and a TypeScript file in the editor on the right](design.assets/overview-light.png)

*One window: the tree on the left, synced here with the terminal, the terminal in the middle, and the editor on the right only when a file is open.*

## The idea in one paragraph

The terminal is the centre of gravity, because that is where Claude Code and Codex run. The file tree and the editor are not separate tools beside it; they follow it. The editor is for whatever the agent touches, code, configuration or notes, with no file type treated as the main one. With sync on, the tree and the shell share one folder: a `cd` moves the tree, and a folder clicked in the tree becomes the shell's. When a command or an agent prints `src/app.ts:12:5`, Ctrl+click opens the editor on that line. When an agent rewrites a file, the open editor reloads it and the changed lines glow for two seconds. In the other direction, Ctrl+L sends the editor's selection to the terminal as `@src/app.ts#L12-20`, the form Claude Code reads, and dragging a file from the tree types its path at the prompt.

## What we took, and from whom

The research pass looked at Warp, Wave, Zed, Ghostty, cmux, Conductor, Nimbalyst, Paseo, Paradev, Cursor 3, VS Code, Kitty, WezTerm, yazi, broot and Obsidian. These are the ideas that made it into the first build.

| Idea | Taken from | Where it lives in Byndery |
|---|---|---|
| Shell integration through OSC 133 and OSC 7 | VS Code, Ghostty, WezTerm | `resources/shell/` scripts; marks beside each prompt |
| Ctrl+Up and Ctrl+Down select a command and its output | VS Code, iTerm2 | terminal |
| `path:line:col` links, including tsc's `(12,5)` and Python tracebacks | VS Code, Zed, Warp | `src/shared/links.ts` |
| Single click opens a preview tab, double click keeps it | VS Code, Warp | editor tabs |
| Markdown can render in place, showing its syntax only under the cursor; Ctrl+E switches to source | Obsidian, Warp | `src/renderer/src/markdown-live.ts` |
| Drag a file onto the terminal to type its path | Warp, Wave | tree and terminal |
| Git state in the tree, rolled up to folders | VS Code, broot | `src/renderer/src/tree.ts` |
| One input for files, commands (`>`) and lines (`:`) | VS Code | Ctrl+P |
| The editor follows what the agent touches | Zed | reload with highlight on disk change |
| The tree and the terminal share a folder both ways | Dolphin's terminal panel | `src/renderer/src/main.ts`, `pathbar.ts` |
| Profiles that inherit from defaults, a reset per value, a JSON file under the window | Windows Terminal, Konsole | `src/shared/settings.ts`, `src/renderer/src/settings.ts` |
| Key bindings as data, editable and checked for clashes | VS Code, Windows Terminal | `src/renderer/src/keymap.ts` |

## What users complained about, and the rule we took from it

| Complaint | Product | Rule in Byndery |
|---|---|---|
| Forced sign-in, telemetry, AI pushed into the terminal | Warp | No account, no telemetry, no built-in AI. The agents are whatever you run in the terminal. |
| The prompt and line editor replaced by the app's own | Warp | Raw pty bytes in both directions. Integration only adds escape sequences. |
| The file tree hidden or reset by layout changes | Cursor 3, Codex app | The tree is always there unless you hide it, and the layout persists. |
| Markdown shown raw; relative images resolved against the wrong folder | Claude Code desktop, Codex app | Rendered when you want it; images resolve against the file's own folder. |
| Electron terminals that feel slow and heavy | Hyper, Wave | Tauri with the system's web view, a Rust backend, WebGL2 renderer (DOM renderer on macOS), batched and flow-controlled pty output, a virtualised tree, no UI framework. |
| Output repeated after a resize on Windows | VS Code, Zed | ConPTY build number passed to xterm.js; resizes debounced. |
| Git Bash not found | Claude Code, Cursor | Byndery brings its own shell environment, and finds Git Bash the way VS Code does as a fallback. |
| Background events stealing focus | VS Code with agents | Nothing but your own action moves focus. |
| Notes locked into one app's folder format | Obsidian | Any folder opens as it is; app state lives in Byndery's own data folder. |

## Native feel and speed

On macOS the window keeps the system's traffic lights over Byndery's title bar. On Windows and Linux Byndery draws its own caption buttons at the right of the title bar, which moves the window and maximises on double-click. Context menus are custom themed menus with icons, shortcut labels, and keyboard navigation. The interface follows the system's light or dark setting.

The renderer is plain TypeScript with no UI framework. The terminal draws with WebGL2 on Windows and Linux and xterm's DOM renderer on macOS. Pty output crosses IPC in batches every five milliseconds, and the pty pauses while the renderer has more than 512 KB unparsed, which is the watermark scheme from the xterm.js flow-control guide. Only the visible rows of the tree exist in the DOM. Editor languages load on first use. The prompt runs without forking except for git, because each fork costs tens of milliseconds under MSYS2.

## Type and colour

![Screenshot of Byndery in dark mode with the same three panes](design.assets/overview-dark.png)

*Dark mode follows the system setting, and the caption buttons follow it.*

Source Serif 4 for the interface and for prose, bundled so every platform gets the same face. Its optical-size axis switches to the caption design at 12 to 13 px, which keeps small labels sturdy. Cascadia Mono for code in the editor, and MesloLGS NF in the terminal, because the prompt is drawn for it. Warm neutrals with one accent, the mint of the icon's bowl; amber marks modified files and red marks failures and conflicts.

## Keys

Every shortcut is an entry in one table (`src/renderer/src/keymap.ts`): an action, its default keys and the pane where they work. A key goes to the focused pane's action first and to the window's otherwise, so Ctrl+T opens a terminal from the terminal or the tree and an untitled file from the editor, and Ctrl+W closes whichever of the two has focus. The Keyboard page in Settings edits the same table and warns when two actions share keys.

![Screenshot of the Keyboard page in Settings: a search box and a list of actions with their keys, the pane each works in, and a reset arrow](design.assets/settings-keys.png)

*Settings, Keyboard: click a binding and press the new keys; Backspace removes it.*

| Keys | Why these |
|---|---|
| Ctrl+T, Ctrl+W | What browsers and Windows Terminal use for tabs. In the terminal they shadow readline's transpose and delete-word; Alt+Backspace still deletes a word. |
| Ctrl+K | Opens the command memory. Ctrl+R stays with the shell's own reverse search, which people already know. |
| Ctrl+Up, Ctrl+Down | VS Code's keys for moving between commands. The selected command is outlined with its output even when it is already on screen. |
| F1 and Ctrl+Shift+P | VS Code's pair for the command list. A global hotkey in another program takes a key before any window sees it; Phevere uses Ctrl+Shift+P for its now-playing lookup, so F1 is always there. |

Ctrl+C copies when terminal text is selected and leaves the selection in place, as VS Code does. Tools that read selected text, Phevere among them, send their own Ctrl+C half a second after a mouse selection; clearing on copy, as Windows Terminal does, made every selection vanish.

## The tree goes anywhere and can follow the shell

![Screenshot of the file tree with its path bar, the sync button switched on, and the terminal's folder open and selected](design.assets/tree.png)

*The path bar above the tree, with sync on: the folder the terminal is in is open and selected.*

The tree's root is a path bar. A part of the path goes to that folder, a click on the empty part takes a typed path in either form (`C:\x` or `/c/x`, `~` or relative), Alt+Up goes to the parent and Alt+Left and Alt+Right go back and forward, the way a file manager works. At a drive's root, Up offers the other drives. Double-click goes into a folder.

The sync button ties the tree and the active terminal together. It copies Dolphin's terminal panel, which has done this for years: a folder clicked in the tree is sent to the shell, and the shell's `cd` moves the tree, revealing the folder or re-rooting the tree when the shell leaves it. Like Dolphin, Byndery sends the `cd` only when the shell is at an idle prompt, clears what is typed first, and starts the line with a space so zsh and bash keep it out of history; a running program is never sent keystrokes. Sync starts off.

## The shell on Windows

On Windows x64, Byndery's default shell is zsh with Powerlevel10k in its full rainbow style, running on the MSYS2 bundle. Windows ARM64 uses native PowerShell and Command Prompt profiles, plus Git Bash when installed. macOS and Linux use the system shell; zsh gets the bundled Powerlevel10k prompt when it is available. On Windows x64, if the bundle is missing, Byndery uses a system MSYS2 with zsh, then Git Bash, then PowerShell.

![Screenshot of the rainbow Powerlevel10k prompt in Byndery: Windows icon, folder and git segments with solid arrow heads, and a frame joining the two prompt lines](design.assets/prompt.png)

*Rainbow layout: OS icon, folder and git status in coloured segments, failures, slow commands and the time on the right, and a frame around the two lines.*

The prompt is Powerlevel10k's own rainbow template, as its configuration wizard writes it for two lines, a full frame, sharp heads and many icons, with the OS icon on. Byndery changes three things on top: the template's eight theme colours become fixed 256-colour ones, because a light theme darkens those colours for text and black on a darkened yellow is unreadable; the git segment stays empty until gitstatus answers, instead of showing "loading"; and the icons use the Nerd Fonts v3 code points of MesloLGS NF, the font Powerlevel10k recommends, which `npm install` fetches with pinned hashes. The lean layout stays available as a profile setting, and a `~/.p10k.zsh` of your own replaces both.

The Windows x64 MSYS2 bundle starts in its UCRT64 environment, inherits the Windows PATH so `node`, `claude` and `codex` work, mounts `/tmp` on your Windows temp folder, and uses your Windows profile folder as `~`, so `~/.ssh`, `~/.gitconfig` and `~/.zshrc` are the ones every other tool uses. Your own `.zshrc` runs first; Byndery adds its hooks afterwards and applies its prompt only if you have not chosen one.

The plugins most people add by hand come with it: zsh-autosuggestions (grey suggestions from history), zsh-syntax-highlighting, zsh-completions, zsh-history-substring-search on the arrow keys, and Oh My Zsh's git aliases. Each is skipped when your own config already loads it. Under MSYS2 every new process costs tens of milliseconds, so suggestions run synchronously and from history only; with all plugins loaded a typed character reaches the screen in 1.3 ms on the build machine, against 25 ms with the plugins' default settings.

`scripts/vendor-shell.mjs` builds the bundle: it downloads a pinned MSYS2 archive and checks its SHA-256, unpacks it, installs zsh and git with pacman, adds Powerlevel10k, gitstatusd and the plugins, and writes the list of packages with their licences, so nothing is downloaded when Byndery runs.

### One prompt for Linux, PowerShell and cmd

You type at one zsh prompt, and each line goes to the system that understands it. Windows programs run from zsh as they are. The rules work the way a shell already resolves a name. PowerShell tries alias, function, cmdlet, then program, and lets a module-qualified name or `&` reach a shadowed one; zsh tries alias, keyword, function, builtin, then PATH, with `command` and `builtin` to force a choice; Nushell sends `^name` to the program on PATH. All of them have the same four parts, and Byndery uses the same four: a fixed lookup order, a prefix that forces one choice for a line, a way to pin a name, and a command that explains the decision, as `type -a` and `Get-Command -All` do.

![Screenshot of the Commands page in Settings: three systems in priority order with switches and prefixes, the PowerShell syntax switch, names pinned to a system, and a line tested against the router](design.assets/settings.png)

*Settings, Commands: the systems in the order they are asked, each with a switch and a prefix; names pinned to one system; and a box that asks the router where a line would run.*

A line goes to the first rule that matches:

1. A prefix: `zsh:`, `pwsh:` or `cmd:` by default, each one editable. A prefix works even for a system that is switched off.
2. A name pinned to a system in Settings. `dir` is pinned to cmd by default, because Windows users expect `dir /s /b` and Linux users type `ls`.
3. Syntax only one system parses. PowerShell gets `$env:`, `$name = …`, `[Type]::` and an approved Verb-Noun first word that zsh does not know (checked against PowerShell's verb list, so a typo such as `docker-compos` stays in zsh); this rule can be switched off. cmd gets `cd /d`.
4. The systems in their order, Linux, PowerShell and cmd by default. The first that knows the first word runs the line: zsh by its own lookup, PowerShell by Verb-Noun, cmd by its built-in commands (`copy`, `del`, `ren`, `md`, `rd`, `move`, `mklink`, `ver`, `vol`, `assoc`).
5. Nothing knows it: the first system that is on reports the error.

The router records which rule decided. The Commands page asks the router itself, so it never guesses differently from the shell, and `byndery-route <line>` prints the same answer in the terminal, for example `PowerShell (PowerShell cmdlet)` or `Linux (program /usr/bin/find)`. Settings writes the rules to a small file that zsh reads on every Enter without starting a process, so a change reaches terminals that are already open.

A whole line goes to one system, so `Get-Process | Where-Object CPU -gt 100` keeps its PowerShell meaning, and later stages of a pipeline are programs found on that system's PATH. After a PowerShell or cmd line, its folder, exit code and environment changes come back to zsh: `cd /d D:\x` moves the zsh prompt, `$env:X = 1` is visible to the next command, and the prompt shows the right exit code. The line on screen and in history is what you typed, with a grey `PS` or `cmd` in front when another system ran it.

With the default order, the names that exist in more than one system go here:

| Name | Runs in | Because |
|---|---|---|
| `ls`, `cat`, `rm`, `cp`, `mv`, `mkdir`, `sort`, `find`, `where` | zsh | Pipelines need the Unix tools; Git for Windows orders PATH the same way |
| `dir` | cmd | Pinned by default |
| `echo`, `set`, `type`, `cd` | zsh | zsh owns the working folder; cmd's forms of these are rare at a prompt |
| `cd /d C:\x` | cmd, folder handed back | Windows users type it; zsh would reject `/d` |
| `md`, `rd`, `del`, `copy`, `move`, `ren`, `mklink` | cmd | zsh has no such names |
| `curl`, `wget` | the real programs | PowerShell 5.1's aliases for them are removed in routed lines |
| `ipconfig`, `winget`, `whoami.exe` | Windows | Programs on PATH, run directly |

Unquoted Windows paths in zsh lines are read as paths: `cd C:\Users\me` works, as does `/c/Users/me`. Both forms also work in terminal links and in Ctrl+P.

Every line in PowerShell or cmd starts a fresh process for now, so PowerShell's own variables (`$x = 1`) do not carry to the next line, and each line pays PowerShell's start-up time of about half a second. One PowerShell process per terminal tab fixes both and is the next step for this part.

### Known limit

Powerlevel10k's git segment does not appear inside worktrees whose `.git` file records a Windows path (`gitdir: C:/…`), which is what Git for Windows writes by default. gitstatusd, built for MSYS2, cannot follow that path. Running `git config --global worktree.useRelativePaths true` before creating worktrees avoids it.

## Settings

Settings work the way Windows Terminal and Konsole work, because people who live in terminals already know those two. `settings.json` holds only what you changed; the defaults live in the code, as in VS Code and Windows Terminal, so a new version can improve a default you never touched. The file may have comments and trailing commas. Open settings.json in Settings opens it in Byndery's editor, and a saved edit applies at once; a file that cannot be read is reported at the top of Settings while the last good settings stay in force.

Terminal settings live in profiles. Byndery makes one for each shell it finds (the bundled zsh, Git Bash, PowerShell, Windows PowerShell, Command Prompt and each WSL distribution on Windows; the shells in `/etc/shells` elsewhere), and you can add your own or duplicate one. Every profile inherits font, size, line height, weight, colour scheme, cursor, scrollback, copy on select, right-click paste and the zsh prompt style from Profile defaults, and can override any of them. A reset arrow appears beside every value the page overrides, as in Windows Terminal's settings. Changes apply to terminals that are already open. The menu beside + starts any profile.

![Screenshot of the zsh profile page in Settings: name, command, arguments and start folder, then text, cursor and behaviour settings](design.assets/settings-profile.png)

*A profile page. The command shows the detected program until you change it; every other value comes from Profile defaults until set here.*

The other pages hold the theme and default profile, the Commands rules above, folder sync, the editor's font size, tab size, wrapping and Markdown preview, the key bindings, and the command memory.

## Command memory

Byndery remembers every command with its output, folder, exit code, duration and time, and Ctrl+K searches all of it. Shell history keeps only the command; Byndery has the output too, because shell integration already marks where each command's output starts and ends on screen.

![Screenshot of the command history panel: a search for a Chinese word lists the PowerShell command whose output contained it, with that output on the right](design.assets/history.png)

*Searching 十一月 finds the `Get-Date` command by its output. Ctrl+K again cycles the scope; Enter runs the command again and Tab puts it on the prompt to edit.*

The model is Atuin, which keeps shell history in SQLite and added output capture of its own in 2026. Byndery follows its choices where they apply:

- Ctrl+K opens the search and, pressed again, cycles its scope: everything, this workspace, this folder, this terminal. Enter runs the selected command and Tab puts it on the prompt, as in Atuin's shipped config. Atuin itself takes Ctrl+R; Byndery leaves that key to the shell.
- Search matches any part of a command or its output, three characters or longer, in any script. It is SQLite's FTS5 index with the trigram tokenizer, built into the SQLite the Rust backend carries.
- A command typed with a leading space is not kept. Credentials in commands and output (provider tokens, private keys, JWTs, `password=` values) are replaced with ‹redacted› before anything is written. The output of commands that exist to print secrets, such as `printenv`, `gh auth token` and `cat .env`, is never kept.
- Each output keeps its first and last half megabyte, and the oldest outputs are dropped once all of them pass 512 MB; the commands stay.
- On first start, earlier commands come in from `$HISTFILE` or `~/.zsh_history` and `~/.bash_history`, without output.
- Settings has a switch to stop remembering and a button to clear everything.

Every row carries a UUID, so a later sync can merge the histories of several machines without collisions. Sync and sharing a command with its output are the next steps for this part.

## Licences of the bundled parts

MesloLGS NF is under the Apache License 2.0. MSYS2's packages, zsh, Powerlevel10k and gitstatusd run as separate programs that Byndery starts, so their licences do not extend to Byndery's own MIT code. Shipping them requires keeping their notices and making the source of the GPL parts available; [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md) does both.

## Next

The order below follows what the research ranked most valuable and what the first build did not reach.

1. One PowerShell process per terminal tab, so PowerShell variables persist between lines and routed lines start instantly.
2. Review agent edits as hunks you keep or revert, collected in one review view.
3. Register as Claude Code's IDE (the `~/.claude/ide/` lock file), so the agent sees the editor's selection and can open diffs.
4. Sync the command memory across devices with end-to-end encryption on the Holarky account, and share a command with its output as a link, choosing which parts go, as Warp's shared blocks do.
5. Attention marks: a badge on a terminal tab when its command finishes or an agent waits for input.
6. Split terminals, and a terminal search bar.
7. Paths for files dropped onto a terminal from Explorer or Finder. The move to Tauri lost them: while the tree's own drag and drop works, the web view gives a dropped file no path.
