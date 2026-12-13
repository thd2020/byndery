# Third-party software in Byndery

2026-12-04: MSYS2, Powerlevel10k, gitstatusd, and zsh plugins are no longer bundled inside core installers. They are now optional extensions installed on demand from Settings → Extensions; each extension displays its licence and homepage before install.

Byndery's own code is under the [MIT License](LICENSE). Core builds ship only the permissive libraries and bundled fonts listed below.

## Core libraries and fonts

| Component | Licence |
|---|---|
| Tauri v2 and its plugins (`dialog`, `opener`, `clipboard-manager`, `single-instance`) | MIT or Apache-2.0 |
| The system web view: WebView2 (Windows), WebKit (macOS), WebKitGTK (Linux) | Provided by the operating system; not bundled |
| Rust crates declared in `src-tauri/Cargo.toml` (`cargo tree` lists every crate and version), including `portable-pty` (MIT), `notify` (CC0-1.0 / Artistic-2.0), `rusqlite` (MIT) with SQLite (public domain), `fontdb` (MIT / Apache-2.0), `similar` (Apache-2.0), `tokio-tungstenite` (MIT), `zstd` (BSD-3-Clause), `flate2`, `tar`, `zip`, `reqwest`, `serde`, `tokio` | MIT, Apache-2.0, BSD-3-Clause, or CC0-1.0 |
| xterm.js 6 and its addons (`fit`, `search`, `unicode11`, `web-links`, `webgl`, `clipboard`, `ligatures`) | MIT |
| CodeMirror 6 (`view`, `state`, `language`, `language-data`, `lang-markdown`, `lint`, `merge`, `search`, `commands`, `autocomplete`) and Lezer | MIT |
| KaTeX (lazy-loaded for Markdown mathematics) | MIT |
| Mermaid (lazy-loaded for Markdown diagrams) | MIT |
| Marked (lazy-loaded for Markdown split preview and export) | MIT |
| DOMPurify (HTML and SVG sanitization) | Apache-2.0 or MPL-2.0 |
| `yaml` (frontmatter parsing) | ISC |
| Console handoff interfaces (`ITerminalHandoff`, `TERMINAL_STARTUP_INFO`) in `byndery-handoff.exe`, from Windows Terminal's `ITerminalHandoff.idl` (<https://github.com/microsoft/terminal>) | MIT |
| Source Serif 4 | SIL Open Font License 1.1 |
| MesloLGS NF, Copyright 2009, 2010, 2013 André Berg, with Nerd Fonts glyphs (<https://github.com/romkatv/powerlevel10k-media>) | Apache License 2.0 |

## Optional packs (not bundled in core installers)

Optional packs run as separate programs or load as declarative grammars and font assets in your user data directory and keep their own licences:

| Pack | Licence | Upstream |
|---|---|---|
| Language Extensions (declarative niche grammars and optional user-installed LSP binaries: `rust-analyzer`, `typescript-language-server`, `pyright`, `gopls`, `clangd`) | MIT (pack manifests/grammars) / upstream server licences | Individual upstream releases |
| MSYS2 + zsh (Windows x64) | Per package (mostly GPL-2.0 / GPL-3.0; zsh under the Zsh Licence) | <https://www.msys2.org> / <https://repo.msys2.org/msys/sources/> |
| Powerlevel10k & gitstatusd + zsh plugins | MIT (Powerlevel10k, plugins) / GPL-3.0 (gitstatusd) | <https://github.com/romkatv/powerlevel10k> / <https://github.com/romkatv/gitstatus> |
| Clink (Windows `cmd.exe` readline & OSC integration) | GPL-3.0 | <https://github.com/chrisant996/clink> |
| Starship prompt | ISC | <https://starship.rs> |
| Symbols Nerd Font Mono / JetBrains Mono NF / Maple Mono NF CN | MIT / SIL OFL 1.1 | <https://www.nerdfonts.com> |
| CLI Essentials (`ripgrep`, `fd`, `fzf`, `bat`, `jq`) | MIT / Apache-2.0 / Unlicense | Individual upstream releases |

All third-party product and project names belong to their respective owners.
