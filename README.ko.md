<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; **한국어** &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery 아이콘">

<h1>Byndery</h1>

<p>
  <strong>네이티브 멀티 셸 터미널, 파일 탐색기, Git 작업 공간, 다중 포맷 편집기를 한 창에 담았습니다.</strong><br>
  기본 터미널을 대체하고 코딩 에이전트 및 IDE와 함께 쓰도록 설계했습니다.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="최신 릴리스">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 상태">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT 라이선스">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="커뮤니티: LINUX DO">
  </a>
</p>

<p>
  <a href="#왜-byndery인가">왜 Byndery인가</a>
  &nbsp;&middot;&nbsp;
  <a href="#주요-기능">주요 기능</a>
  &nbsp;&middot;&nbsp;
  <a href="#설치">설치</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli와-코딩-에이전트">CLI와 에이전트</a>
  &nbsp;&middot;&nbsp;
  <a href="#바로-가기-키">바로 가기 키</a>
  &nbsp;&middot;&nbsp;
  <a href="#소스에서-빌드하기">빌드</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">변경 기록</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="파일 탐색기, 터미널, 편집기를 한 창에 표시한 Byndery 화면" width="960">
  </picture>
</p>

## 왜 Byndery인가

대부분의 CLI 코딩 에이전트는 터미널에서 실행되지만, 실제 작업 시간의 절반은 Diff를 검토하고, Markdown 문서를 확인하며, 로그나 스프레드시트, Word 및 PDF 파일을 열고, 파일 관리자와 터미널, 편집기 사이를 오가는 데 쓰입니다. 셸 위주로 작업할 때 대형 IDE는 무겁게 느껴지고, 단독 터미널은 주변 파일의 흐름을 보기 어렵습니다.

Byndery는 Tauri v2와 Rust, OS 네이티브 웹뷰, xterm.js를 기반으로 빠른 멀티 셸 터미널, 동기화된 파일 트리, 완전한 Git 패널, 다중 포맷 편집기를 하나의 창에 통합했습니다. 계정 가입도, 텔레메트리도, 특정 AI에 종속된 기능도 없습니다. Claude Code, Codex, Gemini CLI 또는 일반 셸을 기존 방식 그대로 실행하세요.

이름은 낱장을 모아 한 권의 책으로 묶는 제본소(*bindery*)에서 따왔습니다. 어떤 폴더든 바로 열면 되며, Byndery는 설정과 기록을 프로젝트 폴더 바깥에 보관합니다.

## 주요 기능

### 네이티브 멀티 셸 터미널

- **모든 셸을 나란히 실행.** PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, 명령 프롬프트, WSL을 한 창에서 탭과 이진 트리 분할 창으로 자유롭게 조합합니다.
- **저지연 렌더링과 완벽한 터미널 호환성.** Tauri 채널을 통한 바이너리 PTY 스트리밍, Windows 및 Linux의 WebGL2 렌더링(macOS는 DOM), 합자, 정규식 검색(`Ctrl+F`), 그리고 제목, 작업 디렉터리, 하이퍼링크, 클립보드, 알림, 셸 통합을 위한 전체 OSC 시퀀스를 지원합니다.
- **인플레이스 관리자 및 루트 탭과 Windows 11 기본 터미널.** 일반 창 안에서 관리자 권한 탭을 열거나(`Alt+Shift+T`), 관리자 권한의 Windows 창 안에서 표준 권한 탭을 열 수 있으며, 필요에 따라 Byndery를 Windows 11 기본 터미널로 등록할 수 있습니다.
- **검색 가능한 명령 기록 (`Ctrl+K`).** 명령과 출력을 로컬 SQLite FTS5에 저장해 명령어 텍스트와 출력 내용 모두로 검색할 수 있으며, 디스크에 저장되기 전에 민감한 비밀 값을 자동으로 가립니다.

### 파일 탐색기, Git 및 일상적인 파일 작업

- **깔끔한 트리-터미널 이동.** 폴더를 클릭해 펼치고 `>_`(`Alt+Shift+G`)를 누르면 셸 기록을 어지럽히거나 입력 중이던 명령을 잃지 않고 활성 터미널을 해당 폴더로 깔끔하게 `cd`합니다. 단방향 *터미널 폴더 따라가기*도 켤 수 있습니다.
- **탐색기 수준의 끌어서 놓기와 영구 삭제.** 트리 안에서 파일과 폴더를 끌어 이동하거나(`Ctrl+끌기`로 복사), 편집기에 놓아 열거나, 터미널에 놓아 셸 인용 경로를 붙여넣을 수 있습니다. OS 네이티브 끌어서 놓기로 Windows 파일 탐색기, 바탕 화면, 브라우저로 바로 끌어내거나 외부 파일을 폴더 안으로 끌어넣을 수 있습니다. `Delete`로 휴지통에 보내고, `Shift+Delete`로 확인 후 영구 삭제합니다.
- **완전한 Git 소스 제어 (`Ctrl+Shift+G`).** 파일 및 변경 블록 단위의 스테이징과 스테이징 취소, 안전한 변경 내용 취소, 수정(Amend)과 실행 취소를 지원하는 커밋 작성기, 병합 충돌 해결(`현재 변경`과 `수신 변경`), 다중 레인 SVG 커밋 그래프, 브랜치 및 스태시 관리, 원격 앞섬 및 뒤처짐 동기화, 편집기 여백 표시기를 모두 제공합니다.
- **멀티 탭과 인코딩 워크플로.** `Ctrl+클릭`과 `Shift+클릭` 다중 열기, 미리 보기 및 고정 탭, 가로 탭 또는 세로 NavigationView 탭, 닫은 탭 다시 열기(`Ctrl+Shift+T`), 그리고 VS Code 스타일의 **인코딩하여 다시 열기**, **인코딩하여 저장**, `LF` 및 `CRLF` 선택기를 16개 인코딩(UTF-8, UTF-8 BOM, UTF-16 LE 및 BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1, ISO-8859-2)에서 지원합니다. 덕분에 Windows UTF-16 `.ini`, `.reg`, `.ps1`, `.log` 파일도 16진수 보기가 아닌 텍스트 편집기에서 바로 열립니다.

### 코드 인텔리전스, Markdown, 오피스 및 범용 미리 보기

- **무손실 WYSIWYG Markdown.** CodeMirror 6 위에서 시각적, 분할, 소스 모드를 즉시 전환하면서도 Git에서 Markdown 파일이 바이트 단위로 그대로 유지됩니다. 표, 슬래시 명령 메뉴, KaTeX 수식, Mermaid 다이어그램, 콜아웃, 프런트매터 카드, 붙여넣기 및 드롭 이미지, 문서 개요, HTML 및 PDF 내보내기를 지원합니다.
- **별도 설정 없이 바로 쓰는 70개 이상 언어 지원과 빠른 문서.** TypeScript, Python, Rust, Go, C, C++, Java, C#, PowerShell, Batch, Bash, SQL, INI, TOML, YAML, JSON, XML, Dockerfile, Terraform, Zig, Nix 등 70개 이상의 언어에서 구문 강조, 린트(사용자 지정 벤더 XML 포함), 스마트 접기, 개요, 서식 지정, 호버 빠른 문서를 기본 제공합니다. 로컬 기호, 다중 단계 체인(`os.environ.pop`), 외부 패키지(Python 표준 라이브러리, `site-packages`, `node_modules`, Cargo, Go), PowerShell, Batch, Bash 명령과 옵션(`Start-Process "wt.exe" -Verb RunAs`) 위에 마우스를 올려 정보를 확인하고, 마우스 뒤로 및 앞으로 버튼이나 `Alt+Left` 및 `Alt+Right`로 멤버를 탐색할 수 있습니다. `pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd` 등 자동 감지되는 LSP와도 자연스럽게 연동됩니다.
- **선택적 확장(`Ctrl+Shift+X`)을 통한 오프라인 MS Office 편집.** 기본 설치 프로그램은 가볍고 순수 MIT 라이선스를 유지합니다. Word, Excel, PowerPoint 파일(`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`)을 열면 빠른 내장 읽기 전용 미리 보기(Word용 서식 포함 `docx-preview` 및 비파괴 워터마크 숨기기 포함)가 즉시 표시되며, 인증된 로컬 루프백에서 완전히 오프라인으로 동작하는 격리 확장을 SHA-256 검증과 함께 클릭 한 번으로 설치할 수 있습니다.
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33.4 MiB) — `x2t-wasm`과 Byndery 로컬 OS 글꼴 서버(중국어 GB2312 별칭 포함)를 활용한 3-in-1 Word, Excel, PowerPoint 편집기로, 복잡한 엔지니어링 문서도 높은 충실도로 다룹니다.
  - **Univer Sheets** (`Apache-2.0`, 2.35 MiB) — Rust `umya-spreadsheet` 기반의 정밀한 `.xlsx` 및 `.xlsm` 왕복 저장을 지원하는 경량 Excel 편집기입니다.
  - **Umo Editor** (`MIT`, 2.87 MiB) 및 **PPTist** (`AGPL-3.0-only`, 1.64 MiB) — 도구 모음의 실시간 엔진 전환기와 함께 쓰는 경량 Word 및 PowerPoint 편집기입니다.
- **폴더 안의 거의 모든 파일을 다루는 내장 스튜디오와 뷰어.** 네이티브 **PDF 스튜디오**(뷰어, AcroForm 작성, 주석, 페이지 편집), **구분된 데이터**(`.csv`, `.tsv`), **SVG 및 Mermaid 스튜디오**, **Jupyter Notebook**(`.ipynb`), **로그 스튜디오**(Chromium, glog, Windows CBS 및 DISM, Serilog, Syslog, JSONL 및 8 MiB 초과 파일 꼬리 스트리밍), **구성 검사기**(`.ini`, `.env`, `.toml`, `.yaml`, `.json`, `.xml`, `.reg`), **인증서 검사기**(`.pem`, `.crt`, `.der`), **메일, 일정, 연락처 뷰어**(`.eml`, `.ics`, `.vcf`), **EPUB 리더**, **지도 미리 보기**(`.geojson`, `.kml`, `.gpx`), **패치 뷰어**, **SQLite 검사기**, **아카이브 탐색기**, **글꼴 견본**, 미디어 플레이어, 그리고 **16진수 및 이진 검사기**(ELF, PE, Mach-O, WebAssembly, DER, PNG, PDF, ZIP)를 모두 내장했습니다.

### 코딩 에이전트와 함께 일하도록 설계

- **네이티브 Claude Code IDE 브리지.** 로컬 `~/.claude/ide/` WebSocket 서버를 실행해 Claude Code에 실시간 편집기 선택 영역, `Ctrl+L` 시맨틱 참조(`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`), 그리고 대화형 수락 및 거부 Diff 검토를 자동으로 제공합니다.
- **범용 로컬 MCP 서버와 외부 IDE 연동.** **통합** 사이드바에서 `byndery-cli mcp` 또는 Streamable HTTP로 Codex CLI, Gemini CLI, Cursor, Windsurf를 연결하고, 언제든 VS Code, Cursor, Zed, JetBrains, Neovim으로 바로 이동할 수 있습니다(`Alt+클릭` 또는 `Ctrl+Shift+O`).

### 차분한 UI와 솔직한 현재 제약

- **Fluent 2 워크벤치.** 기본값은 깔끔한 단색 표면과 계층적 반투명 오버레이, 선명한 아이콘, 밀도 높은 `24 px` 목록이며, 선택적으로 Windows Acrylic 또는 Mica와 macOS Vibrancy(최대화 시 Win32 작업 영역 엄격 준수)를 켤 수 있습니다. 워크벤치 내부의 설정, 바로 가기 키, 색 구성표, 확장 세부 정보 탭과 오른쪽 상단의 **알림 센터**를 제공합니다.
- **현재 다듬고 있는 부분.** Windows와 macOS 설치 프로그램은 아직 코드 서명이 적용되지 않아 최초 실행 시 Windows SmartScreen이나 macOS Gatekeeper 경고가 표시됩니다. 기본 설치 프로그램의 크기를 가볍게 유지하기 위해 선택적 오피스 및 셸 팩은 필요 시 다운로드되며 글로벌 및 중국 미러를 지원합니다.

## 설치

[GitHub Releases](https://github.com/thd2020/byndery/releases/latest)에서 최신 설치 프로그램을 다운로드하세요.

| 플랫폼 | 아키텍처 | 패키지 | 비고 |
|---|---|---|---|
| **Windows** | x64, ARM64 | NSIS 설치 프로그램 (`.exe`) | 시스템 전체 설치(`C:\Program Files\Byndery`), 파일 탐색기 컨텍스트 메뉴, `byndery-cli`, 선택적 Windows 11 기본 터미널 |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | macOS 11 이상 필요 |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | AppImage 자동 백그라운드 업데이트 지원 |

모든 릴리스 파일에는 `.sha256` 체크섬과 GitHub 빌드 증명이 포함됩니다. Windows NSIS와 Linux AppImage 빌드는 업데이트를 자동으로 확인하고 설치 전에 SHA-256 다이제스트를 검증합니다. 설치 프로그램, 업데이트, Windows 기본 터미널 세부 사항은 [`docs/RELEASE.md`](docs/RELEASE.md)를 참고하세요.

## CLI와 코딩 에이전트

모든 설치 프로그램에는 실행 중인 창을 제어하고 `$EDITOR`로 대기하며 stdio로 MCP를 프록시하는 `byndery-cli`가 포함되어 있습니다.

```bash
byndery-cli .                                # 현재 폴더 열기
byndery-cli src/main.ts:42:5                 # 파일의 특정 줄과 열로 이동
byndery-cli --diff old.ts new.ts --wait      # 나란히 Diff를 열고 닫힐 때까지 대기
byndery-cli --layout reader README.md        # 읽기 레이아웃으로 문서 열기
byndery-cli --profile pwsh --new-window      # 새 창에서 특정 셸 열기
byndery --isolated --data-dir /tmp/test      # 격리된 별도 인스턴스 실행
```

Byndery를 `$EDITOR`와 `git difftool`로 설정하기:

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

코딩 에이전트 연결하기:

- **Claude Code:** **통합** 사이드바에서 **Claude Code IDE**를 켜면 Byndery 터미널 내부에서 자동으로 연결됩니다.
- **OpenAI Codex CLI:** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf 및 기타 MCP 클라이언트:** **통합** 사이드바에서 바로 붙여넣을 수 있는 구성을 복사하세요.

## 바로 가기 키

macOS에서는 기본 `Ctrl` 바로 가기 대신 `⌘`를 사용합니다. 모든 키 바인딩은 **설정 → 바로 가기 키**(`Ctrl+K Ctrl+S`)에서 수정할 수 있습니다.

### 탐색 및 창

| 바로 가기 키 | 동작 |
|---|---|
| `Ctrl+P` | 파일로 이동 (`>` 명령, `@` 기호, `:` 줄 이동, `Ctrl+Enter` 또는 `→`로 백그라운드 탭에서 열기) |
| `F1` 또는 `Ctrl+Shift+P` | 모든 명령 표시 |
| `Ctrl+,` 또는 `Ctrl+K Ctrl+S` | 설정 또는 바로 가기 키 탭 열기 |
| `Ctrl+Shift+E`, `F`, `G`, `X` | 탐색기, 검색 및 바꾸기, 소스 제어, 확장에 포커스 |
| `Ctrl+Shift+T` | 닫은 편집기 탭 다시 열기 |
| `Ctrl+K Enter` 또는 `Ctrl+K Shift+Enter` | 미리 보기 탭 열어 두기, 또는 활성 탭 고정 |
| `Ctrl+Shift+C` | 활성 경로 복사 |
| `Delete` 또는 `Shift+Delete` | 휴지통으로 이동, 또는 영구 삭제 |
| `Ctrl+Shift+N` | 새 창 열기 |
| `Ctrl+Shift+1`, `2`, `3` | 작업 영역, 터미널, 읽기 레이아웃 전환 |
| `Alt+Shift+P` | 항상 위에 표시 전환 |
| `Ctrl+B` | 사이드바 전환 (Markdown 편집 중에는 굵게 전환) |
| `` Ctrl+` `` | 터미널과 편집기 간 포커스 전환 |

### 터미널

| 바로 가기 키 | 동작 |
|---|---|
| `Ctrl+T` 또는 `Alt+Shift+T` | 새 터미널 탭, 또는 새 관리자 및 루트 탭 |
| `Alt+Shift+=` 또는 `Alt+Shift+-` | 활성 터미널 창 오른쪽 또는 아래로 분할 |
| `Alt+방향키` 또는 `Ctrl+Shift+Z` | 분할 창 간 이동, 또는 활성 창 확대 |
| `Ctrl+W` 또는 `Ctrl+F` | 포커스된 창 또는 탭 닫기, 또는 터미널과 편집기에서 찾기 |
| `Ctrl+K` | 명령 기록 검색 (Markdown 편집 중에는 링크 삽입) |
| `Ctrl+Up` 또는 `Ctrl+Down` | 이전 또는 다음 명령 프롬프트로 이동 |
| `Ctrl+클릭` 또는 `Alt+클릭` | Byndery 또는 외부 IDE에서 터미널 링크 열기 |
| `Alt+Shift+G` | 탐색기에 표시된 폴더로 활성 터미널 이동 |

### 편집기, Markdown 및 오피스

| 바로 가기 키 | 동작 |
|---|---|
| `Ctrl+S` 또는 `Ctrl+Shift+S` | 저장, 또는 다른 이름으로 저장 |
| `Alt+Shift+F` | 문서 서식 지정 |
| `F8`, `Shift+F8`, `Ctrl+Shift+M` | 다음 또는 이전 문제로 이동, 또는 문제 패널 전환 |
| `Alt+Shift+O` | 문서 개요 전환 |
| `F12`, `Alt+F12`, `Shift+F12` | 정의로 이동, 정의 미리 보기, 참조 미리 보기 |
| `Alt+Left`, `Alt+Right`, 마우스 4, 마우스 5 | 빠른 문서 기록에서 뒤로 및 앞으로 이동 |
| `F2` 또는 `Ctrl+.` | 기호 이름 바꾸기, 또는 빠른 수정 |
| `Ctrl+E` 또는 `Ctrl+\` | 시각적 또는 검사기와 소스 전환, 또는 분할 미리 보기 |
| `Ctrl+/` | Markdown에서 슬래시 블록 메뉴 열기 |
| `F5` 또는 `Ctrl+Enter` | PPTist에서 전체 화면 발표자 모드 |
| `Ctrl+L` | 활성 파일과 선택 영역을 Claude Code 또는 터미널로 보내기 |
| `Ctrl+Shift+O` | 외부 IDE에서 활성 파일 열기 |

## 소스에서 빌드하기

### 사전 요구 사항

- **Node.js** 22.18+ (24 권장) 및 **Rust** stable (1.89+)
- **Linux:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (`npm run package` 실행 시 `patchelf file rpm squashfs-tools` 추가 필요)
- **Windows 패키징:** C++ 워크로드가 포함된 Visual Studio Build Tools (`byndery-handoff.exe` 빌드용)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

테스트, 검사 및 로컬 패키징:

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## 문서

- [`CHANGELOG.md`](CHANGELOG.md) — 릴리스 이력 및 상세 버전 노트
- [`docs/RELEASE.md`](docs/RELEASE.md) — 설치 프로그램, Windows 11 기본 터미널 인계, 자동 업데이트 및 릴리스 절차
- [`docs/design.md`](docs/design.md) — 아키텍처, 설계 결정 및 로드맵
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — 코어 및 선택적 타사 라이선스 고지
- [`TRADEMARKS.md`](TRADEMARKS.md) — 이름 및 로고 사용 가이드라인

## 라이선스

Byndery의 소스 코드는 [MIT 라이선스](LICENSE)를 따릅니다. **Byndery** 및 **Holarky** 이름과 로고는 [`TRADEMARKS.md`](TRADEMARKS.md)의 적용을 받으며, 타사 라이브러리, 글꼴 및 선택적 확장은 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)에 명시된 각자의 라이선스를 유지합니다.

커뮤니티 토론: [LINUX DO](https://linux.do/)
