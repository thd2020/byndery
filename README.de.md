<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; **Deutsch** &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery-Symbol">

<h1>Byndery</h1>

<p>
  <strong>Ein natives Multi-Shell-Terminal, ein Datei-Explorer, ein Git-Arbeitsbereich und ein Multiformat-Editor in einem Fenster.</strong><br>
  Gebaut, um Ihr Standardterminal zu ersetzen und direkt neben Coding-Agenten und IDEs zu arbeiten.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="Neueste Version">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI-Status">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT-Lizenz">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="Community: LINUX DO">
  </a>
</p>

<p>
  <a href="#warum-byndery">Warum Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#was-byndery-auszeichnet">Funktionen</a>
  &nbsp;&middot;&nbsp;
  <a href="#installation">Installation</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-und-coding-agenten">CLI &amp; Agenten</a>
  &nbsp;&middot;&nbsp;
  <a href="#tastenkombinationen">Tastenkombinationen</a>
  &nbsp;&middot;&nbsp;
  <a href="#aus-dem-quellcode-erstellen">Erstellen</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery mit Datei-Explorer, Terminal und Editor in einem Fenster" width="960">
  </picture>
</p>

## Warum Byndery

Die meisten CLI-Coding-Agenten laufen im Terminal, doch die halbe Arbeitszeit verbringt man damit, Diffs zu prüfen, Markdown-Spezifikationen zu lesen, Protokolle, Tabellenkalkulationen, Word- oder PDF-Dateien zu öffnen und ständig zwischen Dateimanager, Terminal und Editor zu wechseln. Vollständige IDEs wirken träge, wenn man überwiegend in der Shell arbeitet, während reine Terminals keinen Überblick über die umliegenden Dateien bieten.

Byndery vereint ein schnelles Multi-Shell-Terminal, einen synchronisierten Dateibaum, eine vollwertige Git-Ansicht und einen Multiformat-Editor in einem einzigen Tauri-v2- und Rust-Fenster mit nativer System-WebView und xterm.js. Es gibt kein Konto, keine Telemetrie und keine erzwungene KI-Bindung. Nutzen Sie Claude Code, Codex, Gemini CLI oder klassische Shells genau so, wie Sie es gewohnt sind.

Der Name leitet sich von einer *Buchbinderei* (*bindery*) ab, in der lose Bögen zu einem Buch gebunden werden. Öffnen Sie einfach beliebige Ordner; Byndery speichert Einstellungen und Verlauf außerhalb Ihrer Projekte.

## Was Byndery auszeichnet

### Natives Multi-Shell-Terminal

- **Beliebige Shells nebeneinander.** Kombinieren Sie Registerkarten und flexibel geteilte Bereiche für PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, die Eingabeaufforderung und WSL im selben Fenster.
- **Geringe Latenz und echte Terminalsemantik.** Binäres PTY-Streaming über Tauri-Kanäle, WebGL2-Rendering unter Windows und Linux (DOM unter macOS), Ligaturen, Regex-Suche (`Strg+F`) sowie volle OSC-Unterstützung für Titel, Arbeitsverzeichnisse, Hyperlinks, Zwischenablage, Benachrichtigungen und Shell-Integration.
- **Administrator- und Root-Registerkarten im selben Fenster sowie Windows-11-Standardterminal.** Öffnen Sie Registerkarten mit erhöhten Rechten in einem regulären Fenster (`Alt+Umschalt+T`) oder Standard-Registerkarten in einem Administrator-Fenster und registrieren Sie Byndery auf Wunsch als Standardterminal unter Windows 11.
- **Durchsuchbarer Befehlsverlauf (`Strg+K`).** Zeichnet Befehle und Ausgaben lokal in SQLite FTS5 auf, sodass Sie sowohl nach Befehlen als auch nach Ausgaben suchen können — mit automatischer Schwärzung vertraulicher Daten, bevor etwas auf dem Datenträger landet.

### Datei-Explorer, Git und tägliche Dateiarbeit

- **Leise Navigation vom Dateibaum ins Terminal.** Klicken Sie auf einen Ordner, um ihn aufzuklappen, wechseln Sie per `>_` (`Alt+Umschalt+G`) sauber mit `cd` im aktiven Terminal ohne den Shell-Verlauf zu verschmutzen oder halb getippte Eingaben zu verlieren, oder aktivieren Sie die Option *Terminal-Ordner folgen*.
- **Drag-and-Drop auf Explorer-Niveau und endgültiges Löschen.** Ziehen Sie Dateien und Ordner im Baum zum Verschieben (`Strg+Ziehen` zum Kopieren), legen Sie sie im Editor zum Öffnen oder im Terminal zum Einfügen korrekt maskierter Pfade ab, ziehen Sie Objekte per nativem Drag-and-Drop in den Windows-Datei-Explorer, auf den Desktop oder in Browser, oder ziehen Sie externe Dateien in beliebige Ordner. Mit `Entf` verschieben Sie Elemente in den Papierkorb, mit `Umschalt+Entf` löschen Sie sie nach Bestätigung endgültig.
- **Vollständige Git-Quellcodeverwaltung (`Strg+Umschalt+G`).** Dateien und einzelne Änderungsabschnitte bereitstellen oder die Bereitstellung aufheben, Änderungen sicher verwerfen, Commit-Eingabe mit Ergänzen (Amend) und Rückgängigmachen, Aktionen für Mergekonflikte (*Aktuelle* und *Eingehende*), mehrspuriger SVG-Commit-Graph, Branch- und Stash-Verwaltung, Synchronisierung sowie Diff-Markierungen am Editorrand.
- **Mehrere Registerkarten und Codierungs-Workflows.** Mehrfachauswahl mit `Strg+Klick` und `Umschalt+Klick`, Vorschau- und angeheftete Registerkarten, horizontale oder vertikale Registerkarten, `Strg+Umschalt+T` zum Wiederöffnen geschlossener Registerkarten sowie **Mit Codierung erneut öffnen**, **Mit Codierung speichern** und Auswahl zwischen `LF` und `CRLF` für 16 Codierungen (UTF-8, UTF-8 mit BOM, UTF-16 LE und BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1 und ISO-8859-2). Dadurch öffnen sich auch Windows-UTF-16-Dateien (`.ini`, `.reg`, `.ps1`, `.log`) direkt im Texteditor statt im Hex-Inspektor.

### Code-Intelligenz, Markdown, Office und universelle Vorschauen

- **Verlustfreies WYSIWYG-Markdown.** Wechseln Sie auf Basis von CodeMirror 6 verzögerungsfrei zwischen Visuell, Geteilt und Quelltext, damit Markdown in Git bytegenau bleibt — inklusive Tabellen, Slash-Befehlsmenü, KaTeX-Mathematik, Mermaid-Diagrammen, Hinweisboxen, Frontmatter-Karten, eingefügten Bildern, Dokumentgliederung sowie HTML- und PDF-Export.
- **Über 70 Sprachen und Kurzdokumentation ohne Einrichtung.** Integrierte Syntaxhervorhebung, Linting (einschließlich benutzerdefinierter XML-Dialekte), intelligentes Falten, Gliederung, Formatierung und Kurzdokumentation beim Überfahren für TypeScript, Python, Rust, Go, C, C++, Java, C#, PowerShell, Batch, Bash, SQL, INI, TOML, YAML, JSON, XML, Dockerfile, Terraform, Zig, Nix und viele mehr. Prüfen Sie lokale Symbole, verkettete Aufrufe (`os.environ.pop`), externe Pakete (Python-Standardbibliothek, `site-packages`, `node_modules`, Cargo, Go) oder Befehle und Parameter von PowerShell, Batch und Bash (`Start-Process "wt.exe" -Verb RunAs`), navigieren Sie mit den Maustasten Zurück und Vorwärts oder `Alt+←` und `Alt+→` durch Mitglieder und verbinden Sie automatisch erkannte Sprachserver (`pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd` und weitere).
- **Offline-Bearbeitung von MS Office über optionale Erweiterungen (`Strg+Umschalt+X`).** Die Kern-Installationspakete bleiben schlank und rein MIT-lizenziert. Beim Öffnen von Word-, Excel- oder PowerPoint-Dateien (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`) erscheint sofort eine schnelle schreibgeschützte Vorschau (mit formatiertem `docx-preview` für Word und zerstörungsfreiem Ausblenden von Wasserzeichen). Per Klick installieren Sie isolierte, per SHA-256 geprüfte Offline-Erweiterungen über ein authentifiziertes lokales Loopback:
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33,4 MiB) — 3-in-1 für Word, Excel und PowerPoint über `x2t-wasm` samt lokalem Systemschriftarten-Server (einschließlich chinesischer GB2312-Aliase) für komplexe Dokumente.
  - **Univer Sheets** (`Apache-2.0`, 2,35 MiB) — leichtgewichtige Tabellenkalkulation mit präzisem `.xlsx`- und `.xlsm`-Roundtrip über Rust `umya-spreadsheet`.
  - **Umo Editor** (`MIT`, 2,87 MiB) und **PPTist** (`AGPL-3.0-only`, 1,64 MiB) — schlanke Editoren für Word und PowerPoint mit direktem Engine-Umschalter in der Symbolleiste.
- **Integrierte Studios und Betrachter für fast jede Datei im Projektordner.** Natives **PDF-Studio** (Ansicht, Ausfüllen von AcroForm-Formularen, Anmerkungen, Seitenbearbeitung), **Tabellen-Editor** (`.csv`, `.tsv`), **SVG- und Mermaid-Studio**, **Jupyter Notebook** (`.ipynb`), **Log-Studio** (Chromium, glog, Windows CBS und DISM, Serilog, Syslog, JSONL sowie Tail-Streaming ab 8 MiB), **Konfigurationsinspektor** (`.ini`, `.env`, `.toml`, `.yaml`, `.json`, `.xml`, `.reg`), **Zertifikatsinspektor** (`.pem`, `.crt`, `.der`), **Mail-, Kalender- und Kontaktbetrachter** (`.eml`, `.ics`, `.vcf`), **EPUB-Reader**, **Kartenansicht** (`.geojson`, `.kml`, `.gpx`), **Patch-Betrachter**, **SQLite-Inspektor**, **Archiv-Explorer**, **Schriftmuster-Ansicht**, Medienplayer sowie ein **Hex- und Binärinspektor** (ELF, PE, Mach-O, WebAssembly, DER, PNG, PDF und ZIP).

### Gebaut für die Zusammenarbeit mit Coding-Agenten

- **Native Claude Code IDE Bridge.** Betreibt einen lokalen `~/.claude/ide/`-WebSocket-Server, über den Claude Code automatisch aktuelle Editor-Auswahlen, semantische Referenzen per `Strg+L` (`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`) und interaktive Diff-Prüfungen zum Übernehmen oder Ablehnen erhält.
- **Universeller lokaler MCP-Server und Übergabe an externe IDEs.** Verbinden Sie Codex CLI, Gemini CLI, Cursor oder Windsurf über `byndery-cli mcp` oder Streamable HTTP direkt aus der Seitenleiste **Integrationen** und springen Sie jederzeit zu VS Code, Cursor, Zed, JetBrains oder Neovim (`Alt+Klick` oder `Strg+Umschalt+O`).

### Ruhige Oberfläche und ehrliche Kompromisse

- **Fluent-2-Workbench.** Standardmäßig mit klaren deckenden Flächen und sanft geschichteten Overlays, scharfen Symbolen, kompakten `24 px`-Listen, optionalem Windows-Acrylic oder Mica sowie macOS-Vibrancy (mit exakter Win32-Arbeitsbereichsbegrenzung im maximierten Zustand), integrierten Registerkarten für Einstellungen, Tastenkombinationen, Farbschemata und Erweiterungsdetails sowie einem **Benachrichtigungscenter** oben rechts.
- **Aktuelle Einschränkungen.** Die Installationsprogramme für Windows und macOS sind noch nicht codesigniert, weshalb Windows SmartScreen und macOS Gatekeeper beim ersten Start eine Rückfrage anzeigen. Optionale Office- und Shell-Pakete werden bei Bedarf heruntergeladen (über globale Spiegelserver oder Spiegelserver in China), um das Hauptpaket schlank zu halten.

## Installation

Laden Sie die aktuellen Installationspakete über [GitHub Releases](https://github.com/thd2020/byndery/releases/latest) herunter:

| Plattform | Architekturen | Pakete | Hinweise |
|---|---|---|---|
| **Windows** | x64, ARM64 | NSIS-Setup (`.exe`) | Systemweit (`C:\Program Files\Byndery`), Explorer-Kontextmenüs, `byndery-cli`, optionales Windows-11-Standardterminal |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Erfordert macOS 11 oder neuer |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Automatische Hintergrund-Updates für AppImage |

Jedes Release-Paket enthält eine `.sha256`-Prüfsumme und eine GitHub-Build-Attestierung. Windows-NSIS- und Linux-AppImage-Builds prüfen automatisch auf Updates und verifizieren vor der Installation die SHA-256-Prüfsumme. Weitere Details zu Installern, Updates und dem Windows-Standardterminal finden Sie in [`docs/RELEASE.md`](docs/RELEASE.md).

## CLI und Coding-Agenten

Jedes Installationspaket enthält `byndery-cli` zur Steuerung laufender Fenster, zum blockierenden Betrieb als `$EDITOR` und als MCP-Proxy über stdio.

```bash
byndery-cli .                                # aktuellen Ordner öffnen
byndery-cli src/main.ts:42:5                 # zu Datei, Zeile und Spalte springen
byndery-cli --diff old.ts new.ts --wait      # Nebeneinander-Diff öffnen und warten
byndery-cli --layout reader README.md        # Dokument im Lesemodus öffnen
byndery-cli --profile pwsh --new-window      # bestimmte Shell in neuem Fenster öffnen
byndery --isolated --data-dir /tmp/test      # isolierte Instanz parallel starten
```

Byndery als `$EDITOR` und `git difftool` verwenden:

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

Coding-Agenten verbinden:

- **Claude Code:** Verbindet sich in Byndery-Terminals automatisch, sobald **Claude Code IDE** in der Seitenleiste **Integrationen** aktiviert ist.
- **OpenAI Codex CLI:** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf und weitere MCP-Clients:** Kopieren Sie fertige Konfigurationen direkt aus **Integrationen**.

## Tastenkombinationen

Unter macOS wird `Strg` bei primären Tastenkombinationen durch `⌘` ersetzt. Jede Zuordnung lässt sich unter **Einstellungen → Tastenkombinationen** (`Strg+K Strg+S`) anpassen.

### Navigation und Fenster

| Tastenkombination | Aktion |
|---|---|
| `Strg+P` | Gehe zu Datei (`>` Befehle, `@` Symbole, `:` Zeile; `Strg+Eingabe` oder `→` öffnet im Hintergrund) |
| `F1` oder `Strg+Umschalt+P` | Alle Befehle anzeigen |
| `Strg+,` oder `Strg+K Strg+S` | Einstellungen oder Tastenkombinationen öffnen |
| `Strg+Umschalt+E`, `F`, `G`, `X` | Explorer, Suchen und Ersetzen, Quellcodeverwaltung oder Erweiterungen fokussieren |
| `Strg+Umschalt+T` | Geschlossene Editor-Registerkarte erneut öffnen |
| `Strg+K Eingabe` oder `Strg+K Umschalt+Eingabe` | Vorschau-Registerkarte geöffnet lassen oder aktive Registerkarte anheften |
| `Strg+Umschalt+C` | Aktiven Pfad kopieren |
| `Entf` oder `Umschalt+Entf` | In den Papierkorb verschieben oder endgültig löschen |
| `Strg+Umschalt+N` | Neues Fenster öffnen |
| `Strg+Umschalt+1`, `2`, `3` | Layout zwischen Arbeitsbereich, Terminal und Lesemodus wechseln |
| `Alt+Umschalt+P` | „Immer im Vordergrund“ umschalten |
| `Strg+B` | Seitenleiste ein- oder ausblenden (in Markdown: Fett umschalten) |
| `` Strg+` `` | Fokus zwischen Terminal und Editor wechseln |

### Terminal

| Tastenkombination | Aktion |
|---|---|
| `Strg+T` oder `Alt+Umschalt+T` | Neue Terminal-Registerkarte oder neue Administrator- und Root-Registerkarte |
| `Alt+Umschalt+=` oder `Alt+Umschalt+-` | Aktiven Terminalbereich nach rechts oder unten teilen |
| `Alt+Pfeiltasten` oder `Strg+Umschalt+Z` | Zwischen geteilten Bereichen wechseln oder aktiven Bereich vergrößern |
| `Strg+W` oder `Strg+F` | Fokussierten Bereich oder Registerkarte schließen oder im Terminal und Editor suchen |
| `Strg+K` | Befehlsverlauf durchsuchen (in Markdown: Link einfügen) |
| `Strg+Hoch` oder `Strg+Runter` | Zur vorherigen oder nächsten Eingabeaufforderung springen |
| `Strg+Klick` oder `Alt+Klick` | Terminal-Link in Byndery oder in externer IDE öffnen |
| `Alt+Umschalt+G` | Aktives Terminal in den im Explorer angezeigten Ordner wechseln |

### Editor, Markdown und Office

| Tastenkombination | Aktion |
|---|---|
| `Strg+S` oder `Strg+Umschalt+S` | Speichern oder Speichern unter |
| `Alt+Umschalt+F` | Dokument formatieren |
| `F8`, `Umschalt+F8`, `Strg+Umschalt+M` | Nächstes oder vorheriges Problem oder Problembereich ein- und ausblenden |
| `Alt+Umschalt+O` | Dokumentgliederung ein- oder ausblenden |
| `F12`, `Alt+F12`, `Umschalt+F12` | Gehe zu Definition, Definition einsehen oder Verweise einsehen |
| `Alt+Links`, `Alt+Rechts`, Maus 4, Maus 5 | Im Verlauf der Kurzdokumentation zurück- und vorwärtsnavigieren |
| `F2` oder `Strg+.` | Symbol umbenennen oder Schnellkorrektur |
| `Strg+E` oder `Strg+\` | Zwischen Visuell oder Inspektor und Quelltext wechseln oder geteilte Vorschau umschalten |
| `Strg+/` | Slash-Blockmenü in Markdown öffnen |
| `F5` oder `Strg+Eingabe` | Vollbild-Referentenmodus in PPTist |
| `Strg+L` | Aktive Datei und Auswahl an Claude Code oder das Terminal senden |
| `Strg+Umschalt+O` | Aktive Datei in externer IDE öffnen |

## Aus dem Quellcode erstellen

### Voraussetzungen

- **Node.js** 22.18+ (24 empfohlen) und **Rust** stable (1.89+)
- **Linux:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (zusätzlich `patchelf file rpm squashfs-tools` für `npm run package`)
- **Windows-Paketierung:** Visual Studio Build Tools mit C++-Workload (für `byndery-handoff.exe`)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

Tests, Prüfungen und lokale Paketierung:

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## Dokumentation

- [`CHANGELOG.md`](CHANGELOG.md) — Versionsverlauf und ausführliche Änderungshinweise
- [`docs/RELEASE.md`](docs/RELEASE.md) — Installationspakete, Windows-11-Standardterminal-Übergabe, automatische Updates und Release-Prozess
- [`docs/design.md`](docs/design.md) — Architektur, Designentscheidungen und Roadmap
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Lizenzen integrierter und optionaler Drittanbieterkomponenten
- [`TRADEMARKS.md`](TRADEMARKS.md) — Richtlinien zu Namen und Logos

## Lizenz

Der Quellcode von Byndery steht unter der [MIT-Lizenz](LICENSE). Die Namen und Logos **Byndery** und **Holarky** unterliegen [`TRADEMARKS.md`](TRADEMARKS.md); Drittanbieterbibliotheken, Schriftarten und optionale Erweiterungen behalten ihre jeweiligen Lizenzen gemäß [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Community-Austausch auf [LINUX DO](https://linux.do/).
