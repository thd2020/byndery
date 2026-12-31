# Third-party software in Byndery

2026-12-31 (`v0.3.0`): Added CrabNebula's `drag` crate (`2.2`, dual-licensed MIT / Apache-2.0) for cross-platform native OS file drag-and-drop (`CF_HDROP` / `DoDragDrop`, `NSDraggingSession`, GTK drag), reused `fflate` for the built-in EPUB reader alongside PDF Flate compression, and expanded automatic local discovery of user-installed language servers.

2026-12-25: Moved full MS Office editing (`ONLYOFFICE Suite`, `Univer Sheets`, `Umo Editor`, `PPTist`) into on-demand Optional Extensions (`Settings → Extensions`) served locally over authenticated loopback isolation, removing the 17 hand-rolled JS Office npm packages (`@shbernal/ts-xlsx`, `papaparse`, `@tiptap/*`, `pptxtojson`) from core while adding lazy-loaded `docx-preview` (`Apache-2.0`, with transitive `jszip` used under `MIT`) for styled read-only `.docx` fallback and keeping native PDF Studio, format-preserving CSV/TSV delimited mode, Google Cloud Shortcut viewer, Live Split SVG & Mermaid Studio, native Jupyter Notebook mode, and Rust `umya-spreadsheet`/`calamine`/`cfb` Office I/O in MIT core.

2026-12-23: Added permissive (`MIT` and `Apache-2.0`) local PDF editing and Rust Office binary inspection libraries (`calamine`, `cfb`, `encoding_rs`, `fflate`, `pdfjs-dist`, and `@cantoo/pdf-lib`), lazy-loaded on demand.

2026-12-04: MSYS2, Powerlevel10k, gitstatusd, and zsh plugins are no longer bundled inside core installers. They are now optional extensions installed on demand from Settings → Extensions; each extension displays its licence and homepage before install.

Byndery's own code is under the [MIT License](LICENSE). Core builds ship only the permissive libraries and bundled fonts listed below.

## Core libraries and fonts

| Component | Licence |
|---|---|
| Tauri v2 and its plugins (`dialog`, `opener`, `clipboard-manager`, `single-instance`) | MIT or Apache-2.0 |
| The system web view: WebView2 (Windows), WebKit (macOS), WebKitGTK (Linux) | Provided by the operating system; not bundled |
| Rust crates declared in `src-tauri/Cargo.toml` (`cargo tree` lists every crate and version), including `portable-pty` (MIT), `drag` (MIT / Apache-2.0), `notify` (CC0-1.0 / Artistic-2.0), `rusqlite` (MIT) with SQLite (public domain), `fontdb` (MIT / Apache-2.0), `similar` (Apache-2.0), `umya-spreadsheet` (MIT), `calamine` (MIT), `cfb` (MIT), `encoding_rs` (Apache-2.0 or MIT), `tokio-tungstenite` (MIT), `zstd` (BSD-3-Clause), `flate2`, `tar`, `zip`, `reqwest`, `serde`, `tokio` | MIT, Apache-2.0, BSD-3-Clause, or CC0-1.0 |
| xterm.js 6 and its addons (`fit`, `search`, `unicode11`, `web-links`, `webgl`, `clipboard`, `ligatures`) | MIT |
| CodeMirror 6 (`view`, `state`, `language`, `language-data`, `lang-markdown`, `lint`, `merge`, `search`, `commands`, `autocomplete`) and Lezer | MIT |
| KaTeX (lazy-loaded for Markdown mathematics) | MIT |
| Mermaid (lazy-loaded for Markdown diagrams) | MIT |
| Marked (lazy-loaded for Markdown split preview and export) | MIT |
| DOMPurify (HTML and SVG sanitization) | Apache-2.0 or MPL-2.0 |
| `yaml` (frontmatter parsing) | ISC |
| `fflate` (lazy-loaded PDF Flate compression and EPUB reader) | MIT |
| `docx-preview` (lazy-loaded read-only styled `.docx` fallback viewer) | Apache License 2.0 |
| `jszip` (transitive dependency of `docx-preview`, dual-licensed MIT / GPL-3.0, used under MIT) | MIT |
| `pdfjs-dist` (lazy-loaded PDF rendering and text layer) | Apache License 2.0 |
| `@cantoo/pdf-lib` (lazy-loaded PDF form, annotation, and page serialization) | MIT |
| Console handoff interfaces (`ITerminalHandoff`, `TERMINAL_STARTUP_INFO`) in `byndery-handoff.exe`, from Windows Terminal's `ITerminalHandoff.idl` (<https://github.com/microsoft/terminal>) | MIT |
| Source Serif 4 | SIL Open Font License 1.1 |
| MesloLGS NF, Copyright 2009, 2010, 2013 André Berg, with Nerd Fonts glyphs (<https://github.com/romkatv/powerlevel10k-media>) | Apache License 2.0 |

## Optional packs (not bundled in core installers)

Optional packs run as separate programs, isolated loopback-served web extensions, or declarative grammars and font assets in your user data directory and keep their own licences:

| Pack | Licence | Upstream |
|---|---|---|
| ONLYOFFICE Suite (`office-onlyoffice` — 33.4 MiB, 3-in-1 offline Word, Excel, PowerPoint editor via `x2t-wasm` + local OS fonts) | GNU AGPL-3.0-only + Section 7 additional terms (unmodified upstream branding & notices; explicit consent before install) | <https://github.com/ONLYOFFICE> |
| Univer Sheets (`office-univer-sheets` — 2.35 MiB, Excel `.xlsx`/`.xlsm`/`.xlsb`/`.xls`/`.ods` editor) | Apache-2.0 | <https://github.com/dream-num/univer> |
| Umo Editor (`office-umo-editor` — 2.87 MiB, Word `.docx`/`.docm`/`.dotx`/`.doc`/`.odt`/`.rtf` editor) | MIT | <https://github.com/umodoc/editor> |
| PPTist (`office-pptist` — 1.64 MiB, PowerPoint `.pptx`/`.pptm`/`.ppsx`/`.ppt`/`.odp` editor; upstream UI in Simplified Chinese) | GNU AGPL-3.0-only (explicit consent before install; full licence & source notice bundled in pack) | <https://github.com/pipipi-pikachu/PPTist> |
| Language Extensions (declarative niche grammars and auto-discovered / optional user-installed LSP binaries: `rust-analyzer`, `typescript-language-server`, `basedpyright`, `pyright`, `pylsp`, `jedi-language-server`, `ruff`, `gopls`, `clangd`, `bash-language-server`, `powershell-editor-services`, `yaml-language-server`, `vscode-json-language-server`, `taplo`) | MIT (pack manifests/grammars) / upstream server licences | Individual upstream releases |
| MSYS2 + zsh (Windows x64) | Per package (mostly GPL-2.0 / GPL-3.0; zsh under the Zsh Licence) | <https://www.msys2.org> / <https://repo.msys2.org/msys/sources/> |
| Powerlevel10k & gitstatusd + zsh plugins | MIT (Powerlevel10k, plugins) / GPL-3.0 (gitstatusd) | <https://github.com/romkatv/powerlevel10k> / <https://github.com/romkatv/gitstatus> |
| Clink (Windows `cmd.exe` readline & OSC integration) | GPL-3.0 | <https://github.com/chrisant996/clink> |
| Starship prompt | ISC | <https://starship.rs> |
| Symbols Nerd Font Mono / JetBrains Mono NF / Maple Mono NF CN | MIT / SIL OFL 1.1 | <https://www.nerdfonts.com> |
| CLI Essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) | MIT / Apache-2.0 / Unlicense | Individual upstream releases |

All third-party product and project names belong to their respective owners.
