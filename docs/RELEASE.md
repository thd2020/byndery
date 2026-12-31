# Installers and updates

2026-12-31: `v0.3.2` adds full 10-language interface internationalization (**English**, **简体中文**, **繁體中文**, **日本語**, **한국어**, **Español**, **Français**, **Deutsch**, **Русский**, **Português (Brasil)**) with lazy code-split locale bundles, automatic system-language detection (`general.language: "system"`), a native-named **Language** selector at the top of Settings with live in-place switching (keeping running terminals intact), and synchronized 10-language READMEs.

2026-12-31: `v0.3.1` fixes a Windows UI-thread stack overflow (`0xc00000fd`) when running **Check for Updates** or installing/repairing optional extensions (by heap-allocating 64 KB async SHA-256 buffers and enabling `clippy::large_futures`), and adds an active top-right Notification Center toast with a direct **Restart & Update** / **Release Notes** action when a new version is ready.

2026-12-31: `v0.3.0` delivers the Fluent 2 × Acrylic Philosophy workbench redesign, permanent Win32 maximized work-area clamping and borderless drag/resize fixes, Permanent Delete (`Shift+Del`) and native OS Explorer-parity Drag-and-Drop, 16-encoding Reopen/Save pickers, formal IDE Quick Documentation with steady card clicks, Mouse 4/5 Back/Forward history navigation, multi-hop symbol chains and live PowerShell reflection, streaming custom XML and 35+ expanded language linters, 70+ built-in languages, 7 new lazy format modes (Log Studio, Config/Cert/PIM/EPUB/Geo/Patch), VS Code-style Extension Detail specification view, formal Command History and Integrations sidebars, frosted top-right Notification Center, `--isolated` / `--data-dir` CLI flags, and UTF-8/panic crash hardening.

2026-12-27: `v0.2.2` introduces the 44 px left Activity Bar workbench, VS Code multi-tab controls, Byndery's calmer grouped Settings UI, modernized Command History and 3-tab Extensions views, 4-zone all-language hover cards and script linters (PowerShell, CMD/Batch, VBScript/WSF, Shell), Command History 1970 timestamp / PowerShell Conda capture / CLI secret redaction fixes, non-destructive Office watermark hiding, and **ONLYOFFICE Suite `v1.0.1`** (`packs-v1`) fixing Bold CJK character overlap.

2026-12-25: `v0.2.1` introduces four 100%-offline **Optional Office Extensions** in **Settings → Extensions** (**ONLYOFFICE Suite** 3-in-1 AGPL-3.0-only + §7 intact branding via `x2t-wasm`, **Univer Sheets** Apache-2.0, **Umo Editor** MIT, and **PPTist** AGPL-3.0-only with explicit consent modal and Simplified Chinese upstream UI) served locally via an authenticated loopback runtime (`packs-v1`) with a local OS font server (`fontdb` + SFNT/TTC `g_fonts_selection_bin`, CJK GB2312 aliases, and No-Squares fallback), live toolbar multi-engine switching, lazy DOM-sanitized `docx-preview` fallback + streaming DOCX complexity guard, adaptive Office RPC timeouts & loopback blob streaming, Rust `umya-spreadsheet` surgical `.xlsx`/`.xlsm` round-trip, keep-alive Office tabs, binary dirty-state tracking, Windows `~$` Office lock awareness, built-in **PDF Studio**, **Delimited** (`.csv`/`.tsv`) mode, **Google Workspace Cloud Shortcuts**, **Live Split SVG & Mermaid Studio**, native **Jupyter Notebook** (`.ipynb`) editor, and path-bar `>_` terminal jump (`Alt+Shift+G`).

2026-12-18: macOS builds now use xterm's built-in DOM terminal renderer instead of WebGL2 to avoid blank terminal panes on transparent macOS `WKWebView` windows, and `release.yml` accepts an optional comma-separated `targets` input (`macos-x64,macos-arm64`, etc.) to rebuild and replace only specific platform installers on an existing release.

2026-12-13: `v0.2.0` adds 30+ built-in code/config formats with standard linting, 7 optional Language Extensions (declarative niche grammars + LSP integration) in **Settings → Extensions**, 9 built-in in-place preview modes (Images/SVG, Audio, Video, CSV/TSV, SQLite, Archives, Fonts, PDF, Hex/Binary Headers) with zero new external runtime dependencies, an IDE-grade Source Control panel, reorganized Settings (`Application`, `Terminal`, `Workspace`, `Extensions & Integrations`), and refined Glass Presets, Background Gradients, and Image tuning.

2026-12-11: Brand name capitalized to **Byndery** across window titles, macOS `.app` bundle (`Byndery.app`), Linux desktop entry (`Name=Byndery`), Windows installer/Explorer menus (`C:\Program Files\Byndery` on fresh installs, `Open in Byndery`, `Open with Byndery`, Add/Remove Programs `Byndery`), color scheme names, and docs. Binary names (`byndery`, `byndery-cli`), release asset filenames (`byndery-<version>-...`), config folders, and `byndery://` links stay lowercase for backward-compatible upgrades.

2026-12-09: `v0.1.2` moves Settings into a standalone native OS window, supports multi-shell tabs inside one workspace window, redesigns pack management as Master-Detail `Settings → Extensions`, streamlines layouts to three modes (`Workspace`, `Terminal`, `Reader`), and fixes Windows 10 Acrylic/DWM rendering.

2026-12-08: Windows NSIS Setup now installs per-machine into `C:\Program Files\byndery` (capitalized to `C:\Program Files\Byndery` for fresh installs on 2026-12-11) with Administrator permissions, a modernized Install Location & Options wizard (eliminating the legacy `SHAutoComplete` / `Filesl` edit box bug) with branded sidebar and header artwork, clean migration from earlier per-user installs (`%LOCALAPPDATA%\Programs\byndery` and `%LOCALAPPDATA%\byndery`) without touching user data, system-wide Explorer shortcuts ("Open in byndery" for folders/backgrounds/drives, "Open with byndery" for files, Windows "Open with" registration, `App Paths` for `Win+R` → `byndery`, `byndery://` protocol, and optional Machine `PATH` for `byndery-cli`), and elevated `ShellExecuteW` automatic updates.

2026-12-04: 0.1.0 removes MSYS2 and Powerlevel10k from the core installers—reducing Windows x64 installer size dramatically—and ships them as optional SHA-256-verified packs under Settings → Extensions (`npm run packs:build` produces standalone pack archives). Core installers now also include the lightweight `byndery-cli` console binary for `$EDITOR --wait`, `--diff`, and `byndery-cli mcp`. Windows Default Terminal handoffs respect the configured Console Handoff Behavior (`newWindow` or `reuseSameShell`).

2026-11-13: Byndery 0.0.2 moved to Tauri with installers for six desktop platform and architecture pairs, verified updates on Windows NSIS and Linux AppImage, and Windows 11 Default Terminal support.

## Installers

| Platform | Architecture | Package |
|---|---|---|
| Windows | x64, ARM64 | Per-machine NSIS Setup.exe (`C:\Program Files\Byndery`) |
| macOS | Intel, Apple Silicon | DMG (`Byndery.app`) |
| Linux | x64, ARM64 | AppImage, deb and rpm |

Byndery is a Tauri app: a Rust backend with the page drawn by the system's own web view (WebView2 on Windows, WebKit on macOS, WebKitGTK on Linux). Core installers include the app, `byndery-cli`, bundled fonts (`Source Serif 4`, `MesloLGS NF`), lightweight shell integration scripts, Windows handoff helper (`byndery-handoff.exe` on Windows), and third-party notices.

## Optional extensions (languages, MSYS2, prompts, fonts and CLI tools)

Optional environments, language packs, and tools install on demand into `%LOCALAPPDATA%\com.holarky.byndery\packs` (Windows) or the local data directory (macOS/Linux) from the **Extensions** sidebar (`Ctrl+Shift+X`). Every download supports Global and China mirrors, resumable streaming progress, and mandatory SHA-256 verification before safe extraction. Installed extensions survive app updates; for the `msys2-zsh` pack on Windows x64, Repair restores base files while keeping user-added pacman packages.

The **Integrations** sidebar manages OS integrations and per-user overrides (cleaned up by the uninstaller): Explorer "Open in Byndery" (folders/backgrounds/drives) and "Open with Byndery" (files), Windows "Open with" registration, `App Paths` (`Win+R` → `byndery`), `byndery://` protocol, Machine `PATH` for `byndery-cli`, `CLAUDE_CODE_GIT_BASH_PATH` pointing at your installed MSYS2 pack or Git for Windows, and optional user PATH entries for installed packs.

## Updating from earlier per-user builds (0.0.1, 0.0.2, 0.1.0)

0.0.1 was an Electron build in `%LOCALAPPDATA%\Programs\byndery`, and earlier Tauri builds installed per-user in `%LOCALAPPDATA%\byndery`. Installing the per-machine Windows Setup removes any previous per-user copy and installs into `C:\Program Files\Byndery`. Settings, command history, window state (`%APPDATA%\byndery`), optional packs (`%LOCALAPPDATA%\com.holarky.byndery\packs`), and the default-terminal choice are preserved.

The Windows installer requests Administrator access via UAC so it can install into `C:\Program Files\Byndery` and register machine-wide Explorer menus, `App Paths`, `byndery://`, and optional Machine `PATH`. Normal Byndery windows still run unprivileged (`asInvoker`); individual tabs can be opened as Administrator in-place via the UAC ConPTY broker (`Alt+Shift+T`).

## Default terminal on Windows

On Windows 11 22H2 and later, Byndery can take the place of the PowerShell and Command Prompt windows Windows opens for console programs started from Start, Explorer, Run or a shortcut. The Install Location & Options page offers to make Byndery the default; **Settings → Workbench → Window & Material → Windows Default Terminal** turns it on or off at any time.

Windows decides where a new console goes from two values in `HKCU\Console\%%Startup`. `DelegationConsole` names the console server, and Byndery uses the OpenConsole that comes with Windows Terminal (keeping Preview or Canary if one of those was chosen). `DelegationTerminal` names the terminal, a COM class that Byndery registers for the current user in `HKCU\Software\Classes\CLSID\{F4426754-7044-4E2A-A169-EA8A4D3E9DE5}`. Its server is `handoff\byndery-handoff.exe` in the install folder (`src/handoff`): OpenConsole calls its `ITerminalHandoff3::EstablishPtyHandoff`, or `ITerminalHandoff2` with an older Windows Terminal, with the console's pipes. The helper passes the console to Byndery over the named pipe `\\.\pipe\byndery-handoff-<user name>`, starting Byndery with `--handoff` when it is not running, and Byndery opens it as a tab. The helper only talks to a pipe owned by the same Windows account.

Turning it on saves the previous pair in `HKCU\Software\byndery\DefaultTerminal`; turning it off, or uninstalling, puts that pair back unless another terminal has taken over since. Updates keep the choice. The COM proxy for these calls is installed with Windows Terminal, which Windows 11 includes; Settings says so if it is missing. The Terminal choice in Windows' own Settings (For developers) only lists packaged apps, so Byndery is switched from its own installer and Settings instead.

A console that closes with exit code 0 closes its tab, and a window Byndery opened for a console closes with its last tab, as a console window does. A console started hidden runs without a tab.

The Windows and macOS packages are unsigned. Windows may show SmartScreen, and macOS may show Gatekeeper. macOS automatic installation needs an Apple-signed app, so Byndery checks for a newer version and opens its release page instead.

## Automatic updates

Byndery checks for updates 30 seconds after launch and every six hours after that. Automatic downloads are on by default for supported installer types. **Settings → Workbench → Tabs & Session** can turn them off or check manually.

Windows NSIS and Linux AppImage updates download in the background, verify the SHA-256 published by GitHub or the release's `.sha256` file, then install when Byndery closes (or immediately via "Install now"). On Windows, the updater launches the verified per-machine NSIS installer elevated via `ShellExecuteW("runas")` so upgrades into `C:\Program Files\Byndery` succeed cleanly and relaunch Byndery unprivileged. Linux deb and rpm packages need the system package manager to install, so Byndery opens the release page instead. macOS DMGs also use the release page because the app is unsigned.

Each installer and package release includes a SHA-256 sidecar and a GitHub build attestation. The updater refuses downloads without a matching checksum.

## Releasing

Keep `package.json` `version`, the `CHANGELOG.md` heading and the tag in sync. A version change pushed to `main` starts `tag-release.yml`, which creates `v<version>` and starts `release.yml` for that tag. A pushed `v*` tag starts the same six native builds directly.

2026-12-26: `macos-arm64` now cross-compiles on `macos-15-intel` (`aarch64-apple-darwin`) instead of using `macos-latest` (`macos-26` ARM64), which frequently drops queued jobs after 15 minutes under GitHub's ARM64 runner shortage.

The six builds live in `package.yml`, which runs on Windows x64 and ARM64, macOS Intel (building both `macos-x64` and cross-compiled `macos-arm64` with Mach-O arch verification), and Linux x64 and ARM64 runners. `ci.yml` runs it on every pull request and keeps the installers as workflow artifacts for a week, so a release is never the first time they build. If a build fails on a pull request, the end of its log is posted to the pull request. In `release.yml` each job uploads its installers and SHA-256 sidecars to a draft GitHub Release and attests them; the release is published only after all six succeed.

To rebuild an existing release from `main` and replace its files, as phevere does, commit a change to `.github/release-request.json` with the tag (`{"tag": "v0.0.1", "reason": "..."}`); `tag-release.yml` starts `release.yml` for it, and a release that is still a draft is published when the builds succeed. Actions → release with the tag under `attach_tag` does the same by hand, and accepts an optional comma-separated `targets` list (such as `macos-x64,macos-arm64`) to rebuild and replace only the affected installers.

## Local build

On a machine for one supported platform, install Node.js 24 or later and Rust, then run:

```bash
npm ci
npm run package
```

It prepares the bundled assets (`package:assets`), writes the resource list for this platform (`scripts/bundle-config.mjs`), builds with `tauri build`, and copies the installers into `dist/` under their release names (`scripts/collect-packages.mjs`).

On Windows, `npm run package:assets` also builds `byndery-handoff.exe` (`scripts/build-handoff.mjs`), which needs Visual Studio or its Build Tools with the C++ workload.
