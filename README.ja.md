<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; **日本語** &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Byndery アイコン">

<h1>Byndery</h1>

<p>
  <strong>ネイティブのマルチシェルターミナル、ファイルエクスプローラー、Git ワークスペース、多形式エディターをひとつのウィンドウに。</strong><br>
  標準ターミナルの置き換えとして、またコーディングエージェントや IDE の隣で使うために設計されました。
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="最新リリース">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="CI ステータス">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="MIT ライセンス">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="コミュニティ: LINUX DO">
  </a>
</p>

<p>
  <a href="#byndery-を作った理由">概要</a>
  &nbsp;&middot;&nbsp;
  <a href="#主な機能">主な機能</a>
  &nbsp;&middot;&nbsp;
  <a href="#インストール">インストール</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-とコーディングエージェント">CLI とエージェント</a>
  &nbsp;&middot;&nbsp;
  <a href="#キーボードショートカット">ショートカット</a>
  &nbsp;&middot;&nbsp;
  <a href="#ソースからビルド">ビルド</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">変更履歴</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="ファイルエクスプローラー、ターミナル、エディターをひとつのウィンドウに表示する Byndery" width="960">
  </picture>
</p>

## Byndery を作った理由

CLI ベースのコーディングエージェントはターミナルの中で動きますが、実際の作業時間の半分は差分の確認や Markdown 仕様書の閲覧、ログやスプレッドシート、Word・PDF ファイルを開く作業に費やされます。そのたびにファイルマネージャー、ターミナル、エディターを行き来するのは手間です。シェル中心の作業ではフル機能の IDE は重すぎますし、単体のターミナルでは手元のファイルが見えません。

Byndery は Tauri v2 と Rust をベースに、OS 標準の WebView と xterm.js を用いて、高速なマルチシェルターミナル、同期されたファイルツリー、充実した Git パネル、多形式エディターをひとつのウィンドウに統合しました。アカウント登録もテレメトリも特定の AI サービスへのロックインもありません。Claude Code、Codex、Gemini CLI、あるいは普段のシェルをそのまま動かせます。

名前の由来は、ばらばらの紙を一冊の本に綴じる「製本所（*bindery*）」です。任意のフォルダーをそのまま開くだけですぐに使え、設定や履歴はプロジェクトフォルダーの外に保存されます。

## 主な機能

### ネイティブのマルチシェルターミナル

- **あらゆるシェルを並べて利用。** PowerShell 7、Windows PowerShell 5.1、Zsh、Git Bash、コマンド プロンプト、WSL を同じウィンドウ内でタブや二分木ベースの分割ペインとして混在させられます。
- **低遅延レンダリングと本格的なターミナル仕様。** Tauri のバイナリチャネルによる PTY ストリーミング、Windows と Linux での WebGL2 レンダリング（macOS は DOM）、フォント合字、正規表現検索（`Ctrl+F`）に対応。タイトル、作業ディレクトリ、ハイパーリンク、クリップボード、通知、シェル統合などの OSC シーケンスも幅広くサポートします。
- **その場で開ける管理者・root タブと Windows 11 既定のターミナル対応。** 通常ウィンドウ内で権限昇格タブを開いたり（`Alt+Shift+T`）、管理者ウィンドウ内で標準権限タブを開いたりできます。Windows 11 ではシステムの既定のターミナルとして登録することも可能です。
- **検索可能なコマンド履歴（`Ctrl+K`）。** 実行したコマンドと出力をローカルの SQLite FTS5 に保存し、コマンド本文と出力内容のどちらからでも検索できます。ディスクへの書き込み前に認証情報などのシークレットは自動で伏せ字処理されます。

### ファイルエクスプローラー、Git、日々のファイル作業

- **ターミナルを邪魔しないディレクトリ移動。** フォルダーをクリックするとツリー展開だけを行い、`>_` ボタン（`Alt+Shift+G`）を押すとシェル履歴を汚さず入力途中のコマンドも消さずにアクティブなターミナルを静かに `cd` できます。片方向の「ターミナルフォルダーを追跡」モードも用意しています。
- **エクスプローラー同等のドラッグ＆ドロップと完全削除。** ツリー内のドラッグでファイルやフォルダーを移動（`Ctrl` を押しながらでコピー）、エディターへドロップして開く、ターミナルへドロップしてシェル用にクォートされたパスを貼り付ける操作に対応。OS ネイティブのドラッグ＆ドロップで Windows エクスプローラーやデスクトップ、ブラウザーへ直接ドラッグしたり、外部ファイルを任意のフォルダーへ取り込んだりできます。`Delete` でゴミ箱に移動、`Shift+Delete` で確認のうえ完全に削除します。
- **充実した Git ソース管理（`Ctrl+Shift+G`）。** ファイル単位・ハンク単位のステージとステージ解除、安全な変更の破棄、Amend や取り消しを備えたコミット作成欄、マージ競合の解決（現在・受信の採用）、マルチレーン SVG コミットグラフ、ブランチとスタッシュ管理、リモートとの同期、エディターのガター差分表示を標準搭載しています。
- **マルチタブと文字エンコード対応。** `Ctrl+クリック` や `Shift+クリック` での複数ファイル同時オープン、プレビュータブとピン留めタブ、横タブまたは NavigationView 形式の縦タブ、`Ctrl+Shift+T` による閉じたタブの復元に対応。さらに VS Code スタイルの**エンコード付きで再度開く**・**エンコード付きで保存**および `LF` と `CRLF` の改行コード切り替えを 16 種類のエンコード（UTF-8、BOM 付き UTF-8、UTF-16 LE・BE、GB18030、GBK、Big5、Shift-JIS、EUC-JP、EUC-KR、Windows-1252、Windows-1251、ISO-8859-1、ISO-8859-2）でサポートしており、Windows の UTF-16 `.ini`、`.reg`、`.ps1`、`.log` ファイルも 16 進ビューではなくテキストエディターで直接開けます。

### コード支援、Markdown、Office、多形式プレビュー

- **ロスレスな WYSIWYG Markdown。** CodeMirror 6 上でビジュアル・分割・ソースの 3 モードを瞬時に切り替えられ、Git 上ではバイト単位で元の Markdown を維持します。表編集、スラッシュコマンドメニュー、KaTeX 数式、Mermaid ダイアグラム、コールアウト、フロントマターカード、画像の貼り付けとドロップ、ドキュメントアウトライン、HTML・PDF エクスポートを備えています。
- **セットアップ不要で使える 70 以上の言語とクイックドキュメント。** TypeScript、Python、Rust、Go、C、C++、Java、C#、PowerShell、バッチ、Bash、SQL、INI、TOML、YAML、JSON、XML、Dockerfile、Terraform、Zig、Nix などに対応し、構文ハイライト、Lint（カスタム XML 検証を含む）、スマート折りたたみ、アウトライン、フォーマット、ホバー時のクイックドキュメントを内蔵しています。ローカルシンボルや多段チェーン（`os.environ.pop`）、外部パッケージ（Python 標準ライブラリ、`site-packages`、`node_modules`、Cargo、Go）、さらに PowerShell・バッチ・Bash のコマンドやオプション（`Start-Process "wt.exe" -Verb RunAs`）もホバーで確認でき、マウスの戻る・進むボタンや `Alt+Left`・`Alt+Right` でメンバー定義をたどれます。環境にインストール済みの LSP（`pylsp`、`pyright`、`basedpyright`、`ruff`、`rust-analyzer`、`typescript-language-server`、`gopls`、`clangd` など）も自動検出して連携します。
- **オプション拡張機能によるオフライン MS Office 編集（`Ctrl+Shift+X`）。** 本体のインストーラーは軽量かつ純粋な MIT ライセンスに保っています。Word・Excel・PowerPoint ファイル（`.docx`、`.xlsx`、`.pptx`、`.odt`、`.ods`、`.odp`、`.rtf`）を開くと高速な内蔵読み取り専用プレビュー（Word 向けの書式付き `docx-preview` や非破壊の透かし非表示を含む）が表示され、必要に応じて SHA-256 検証済みの 100% オフライン拡張機能を認証付きループバック経由でワンクリック導入できます。
  - **ONLYOFFICE Suite**（`AGPL-3.0-only`、33.4 MiB）：`x2t-wasm` と Byndery のローカル OS フォントサーバー（中国語 GB2312 エイリアス含む）により、Word・Excel・PowerPoint の複雑な技術文書を高精度に編集できる 3-in-1 スイート。
  - **Univer Sheets**（`Apache-2.0`、2.35 MiB）：Rust の `umya-spreadsheet` により `.xlsx` と `.xlsm` の構造を損なわず保存できる軽量スプレッドシートエディター。
  - **Umo Editor**（`MIT`、2.87 MiB）および **PPTist**（`AGPL-3.0-only`、1.64 MiB）：軽快な Word・PowerPoint エディター。ツールバーからいつでもエンジンを切り替えられます。
- **フォルダー内のあらゆるファイルを扱う内蔵スタジオ＆ビューアー。** ネイティブの **PDF スタジオ**（閲覧、AcroForm 入力、注釈、ページ編集）、**区切りテキスト表**（`.csv`、`.tsv`）、**SVG・Mermaid スタジオ**、**Jupyter Notebook**（`.ipynb`）、**ログスタジオ**（Chromium、glog、Windows CBS と DISM、Serilog、Syslog、JSONL、8 MiB 超の末尾ストリーミング）、**設定インスペクター**（`.ini`、`.env`、`.toml`、`.yaml`、`.json`、`.xml`、`.reg`）、**証明書インスペクター**（`.pem`、`.crt`、`.der`）、**メール・カレンダー・連絡先ビューアー**（`.eml`、`.ics`、`.vcf`）、**EPUB リーダー**、**ジオマップ**（`.geojson`、`.kml`、`.gpx`）、**パッチビューアー**、**SQLite インスペクター**、**アーカイブエクスプローラー**、**フォント見本**、メディアプレーヤー、そして **16進・バイナリインスペクター**（ELF、PE、Mach-O、WebAssembly、DER、PNG、PDF、ZIP）を搭載しています。

### コーディングエージェントとの連携

- **ネイティブの Claude Code IDE ブリッジ。** ローカルに `~/.claude/ide/` WebSocket サーバーを起動し、エディターの選択範囲、セマンティック参照（`Ctrl+L` で `@path#L3-9`、`@book.xlsx#Sheet1!A1:D10`、`@doc.pdf#p4`、`@nb.ipynb#cell-2` などを送信）、対話的な差分の適用・却下を Claude Code へ自動連携します。
- **汎用ローカル MCP サーバーと外部 IDE ハンドオフ。** **連携**サイドバーから `byndery-cli mcp` または Streamable HTTP の設定をコピーするだけで Codex CLI、Gemini CLI、Cursor、Windsurf に接続でき、`Alt+クリック` や `Ctrl+Shift+O` でいつでも VS Code、Cursor、Zed、JetBrains、Neovim へジャンプできます。

### 落ち着いた UI と現状の制約

- **Fluent 2 ワークベンチ。** 既定では視認性の高いソリッドサーフェスと半透明の階層オーバーレイ、シャープなアイコン、コンパクトな `24 px` リストを採用しています。設定から Windows の Acrylic・Mica や macOS の Vibrancy を有効化でき（Win32 最大化時の作業領域クランプにも対応）、設定・キーボードショートカット・配色・拡張機能詳細はワークベンチのタブ内で開きます。右上には**通知センター**を備えています。
- **現状の未整備点。** Windows および macOS のインストーラーはまだ商用コード署名を行っていないため、初回起動時に Windows では SmartScreen、macOS では Gatekeeper の警告が表示されます。また、本体インストーラーを軽量に保つため、Office およびシェル拡張パックはオンデマンドでダウンロードする仕組みです（グローバルミラーおよび中国ミラーに対応）。

## インストール

[GitHub Releases](https://github.com/thd2020/byndery/releases/latest) からお使いのプラットフォーム向けインストーラーをダウンロードしてください。

| プラットフォーム | アーキテクチャ | パッケージ | 備考 |
|---|---|---|---|
| **Windows** | x64、ARM64 | NSIS セットアップ（`.exe`） | マシン全体へインストール（`C:\Program Files\Byndery`）、エクスプローラーのコンテキストメニュー、`byndery-cli`、オプションの Windows 11 既定のターミナル |
| **macOS** | Apple Silicon、Intel | DMG（`Byndery.app`） | macOS 11 以降が必要 |
| **Linux** | x64、ARM64 | AppImage、`.deb`、`.rpm` | AppImage はバックグラウンド自動更新に対応 |

すべてのリリースアセットには `.sha256` チェックサムと GitHub ビルド構成証明（attestation）が付属します。Windows NSIS 版と Linux AppImage 版は更新を自動確認し、インストール前に SHA-256 ダイジェストを検証します。インストーラー、自動更新、Windows 既定のターミナルの詳細は [`docs/RELEASE.md`](docs/RELEASE.md) を参照してください。

## CLI とコーディングエージェント

各インストーラーには、起動中のウィンドウ制御、`$EDITOR` としてのブロッキング待機、stdio 経由の MCP プロキシを行う `byndery-cli` が同梱されています。

```bash
byndery-cli .                                # 現在のフォルダーを開く
byndery-cli src/main.ts:42:5                 # 指定ファイルの 42 行目 5 列目へ移動
byndery-cli --diff old.ts new.ts --wait      # 並べて差分比較を開いて終了を待機
byndery-cli --layout reader README.md        # リーダーレイアウトでドキュメントを開く
byndery-cli --profile pwsh --new-window      # 指定シェルを新しいウィンドウで開く
byndery --isolated --data-dir /tmp/test      # 独立データディレクトリで分離インスタンスを起動
```

`$EDITOR` や `git difftool` として設定する例：

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

コーディングエージェントとの接続方法：

- **Claude Code：** **連携**サイドバーで **Claude Code IDE** を有効にすると、Byndery 内のターミナルから自動接続されます。
- **OpenAI Codex CLI：** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI、Cursor、Windsurf などの MCP クライアント：** **連携**サイドバーから貼り付け用の設定をそのままコピーできます。

## キーボードショートカット

macOS では主な `Ctrl` ショートカットが `⌘` になります。すべてのキー割り当ては**設定 → キーボードショートカット**（`Ctrl+K Ctrl+S`）で変更できます。

### ナビゲーションとウィンドウ

| ショートカット | 操作 |
|---|---|
| `Ctrl+P` | ファイルへ移動（`>` コマンド、`@` シンボル、`:` 行番号。`Ctrl+Enter` または `→` でバックグラウンドタブに開く） |
| `F1` または `Ctrl+Shift+P` | コマンドパレットを表示 |
| `Ctrl+,` または `Ctrl+K Ctrl+S` | 設定またはキーボードショートカットタブを開く |
| `Ctrl+Shift+E`、`F`、`G`、`X` | エクスプローラー、検索と置換、ソース管理、拡張機能にフォーカス |
| `Ctrl+Shift+T` | 閉じたエディタータブを再度開く |
| `Ctrl+K Enter` または `Ctrl+K Shift+Enter` | プレビュータブを開いたままにする、またはアクティブタブをピン留め |
| `Ctrl+Shift+C` | アクティブなパスをコピー |
| `Delete` または `Shift+Delete` | ゴミ箱に移動、または完全に削除 |
| `Ctrl+Shift+N` | 新しいウィンドウを開く |
| `Ctrl+Shift+1`、`2`、`3` | ワークスペース、ターミナル、リーダーの各レイアウトを切り替え |
| `Alt+Shift+P` | 常に手前に表示を切り替え |
| `Ctrl+B` | サイドバーの表示切り替え（Markdown 編集中は太字の切り替え） |
| `` Ctrl+` `` | ターミナルとエディターのフォーカスを切り替え |

### ターミナル

| ショートカット | 操作 |
|---|---|
| `Ctrl+T` または `Alt+Shift+T` | 新しいターミナルタブ、または管理者・root タブを作成 |
| `Alt+Shift+=` または `Alt+Shift+-` | アクティブなターミナルペインを右または下に分割 |
| `Alt+矢印キー` または `Ctrl+Shift+Z` | 分割ペイン間を移動、またはアクティブペインを拡大 |
| `Ctrl+W` または `Ctrl+F` | フォーカス中のペインやタブを閉じる、またはターミナルとエディター内を検索 |
| `Ctrl+K` | コマンド履歴を検索（Markdown 編集中はリンクを挿入） |
| `Ctrl+Up` または `Ctrl+Down` | 前または次のコマンドプロンプトへ移動 |
| `Ctrl+クリック` または `Alt+クリック` | ターミナル内のリンクを Byndery または外部 IDE で開く |
| `Alt+Shift+G` | アクティブなターミナルをエクスプローラー表示中のフォルダーへ移動 |

### エディター、Markdown、Office

| ショートカット | 操作 |
|---|---|
| `Ctrl+S` または `Ctrl+Shift+S` | 保存、または名前を付けて保存 |
| `Alt+Shift+F` | ドキュメントのフォーマット |
| `F8`、`Shift+F8`、`Ctrl+Shift+M` | 次または前の問題へ移動、または問題パネルを切り替え |
| `Alt+Shift+O` | ドキュメントアウトラインを切り替え |
| `F12`、`Alt+F12`、`Shift+F12` | 定義へ移動、定義をピーク、参照をピーク |
| `Alt+Left`、`Alt+Right`、マウス 4・5 ボタン | クイックドキュメント履歴の戻る・進む |
| `F2` または `Ctrl+.` | シンボルの名前を変更、またはクイックフィックス |
| `Ctrl+E` または `Ctrl+\` | ビジュアル・インスペクターとソースを切り替え、または分割プレビュー |
| `Ctrl+/` | Markdown でスラッシュブロックメニューを開く |
| `F5` または `Ctrl+Enter` | PPTist で全画面の発表者モードを開始 |
| `Ctrl+L` | アクティブなファイルと選択範囲を Claude Code またはターミナルへ送信 |
| `Ctrl+Shift+O` | アクティブなファイルを外部 IDE で開く |

## ソースからビルド

### 必要環境

- **Node.js** 22.18 以降（24 推奨）および **Rust** 安定版（1.89 以降）
- **Linux：** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`（`npm run package` を行う場合はさらに `patchelf file rpm squashfs-tools`）
- **Windows パッケージング：** C++ ワークロードを含む Visual Studio Build Tools（`byndery-handoff.exe` のビルドに必要）

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

テスト、チェック、ローカルパッケージ作成：

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## ドキュメント

- [`CHANGELOG.md`](CHANGELOG.md) — リリース履歴と詳細な変更内容
- [`docs/RELEASE.md`](docs/RELEASE.md) — インストーラー、Windows 11 既定のターミナル引き継ぎ、自動更新、リリース手順
- [`docs/design.md`](docs/design.md) — アーキテクチャ、設計判断、ロードマップ
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — コアおよびオプション拡張機能のサードパーティライセンス
- [`TRADEMARKS.md`](TRADEMARKS.md) — 名称とロゴの利用ガイドライン

## ライセンス

Byndery のソースコードは [MIT ライセンス](LICENSE) の下で公開されています。**Byndery** および **Holarky** の名称とロゴは [`TRADEMARKS.md`](TRADEMARKS.md) の規定に従います。サードパーティのライブラリ、フォント、オプション拡張機能には [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) に記載されたそれぞれのライセンスが適用されます。

コミュニティでの議論は [LINUX DO](https://linux.do/) で行われています。
