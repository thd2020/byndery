<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; **Português (Brasil)**

<img src="README.assets/byndery-icon.png" width="96" alt="Ícone do Byndery">

<h1>Byndery</h1>

<p>
  <strong>Um terminal nativo com vários shells, explorador de arquivos, painel Git e editor multiformato em uma única janela.</strong><br>
  Feito para substituir seu terminal padrão e trabalhar lado a lado com agentes de código e IDEs.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="Última versão">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="Status do CI">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="Licença MIT">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="Comunidade: LINUX DO">
  </a>
</p>

<p>
  <a href="#por-que-o-byndery">Por que o Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#o-que-ele-faz-bem">O que ele faz bem</a>
  &nbsp;&middot;&nbsp;
  <a href="#instalação">Instalação</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-e-agentes-de-código">CLI e Agentes</a>
  &nbsp;&middot;&nbsp;
  <a href="#atalhos-de-teclado">Atalhos</a>
  &nbsp;&middot;&nbsp;
  <a href="#compilar-do-código-fonte">Compilar</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery exibindo o explorador de arquivos, terminal e editor em uma única janela" width="960">
  </picture>
</p>

## Por que o Byndery

A maioria dos agentes de código em linha de comando vive no terminal, mas metade do seu tempo vai para ler diffs, revisar especificações em Markdown, abrir logs, planilhas ou arquivos do Word e PDF, e alternar o tempo todo entre gerenciador de arquivos, terminal e editor. IDEs completas parecem pesadas quando você trabalha principalmente no shell, enquanto terminais isolados deixam você sem enxergar os arquivos ao redor.

O Byndery reúne um terminal rápido para múltiplos shells, uma árvore de arquivos sincronizada, um painel Git completo e um editor multiformato em uma única janela em Tauri v2 e Rust, usando o WebView nativo do sistema e o xterm.js. Não exige conta, não tem telemetria e não prende você a nenhuma IA embutida. Use Claude Code, Codex, Gemini CLI ou shells comuns do jeito que você já trabalha.

O nome vem de *bindery* (encadernadora), onde folhas soltas são reunidas em um único livro. Abra qualquer pasta diretamente; o Byndery mantém suas configurações e seu histórico fora dos seus projetos.

## O que ele faz bem

### Terminal nativo com vários shells

- **Qualquer shell lado a lado.** Misture abas e painéis divididos em árvore binária entre PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, Prompt de Comando e WSL na mesma janela.
- **Renderização de baixa latência e semântica real de terminal.** Streaming binário de PTY pelos canais do Tauri, renderização WebGL2 no Windows e Linux (DOM no macOS), ligaduras, busca com regex (`Ctrl+F`) e suporte completo a sequências OSC para títulos, diretórios de trabalho, hiperlinks, área de transferência, notificações e integração de shell.
- **Abas de Administrador e root no mesmo lugar, além de Terminal Padrão no Windows 11.** Abra abas elevadas dentro de uma janela comum (`Alt+Shift+T`), ou abas com privilégio padrão dentro de uma janela elevada no Windows, e opcionalmente registre o Byndery como o Terminal Padrão do Windows 11.
- **Memória pesquisável de comandos (`Ctrl+K`).** Captura comandos e saídas em um banco local SQLite FTS5 para pesquisar tanto pelo comando quanto pela saída, removendo segredos automaticamente antes de gravar no disco.

### Explorador de arquivos, Git e rotina diária

- **Navegação silenciosa entre árvore e terminal.** Clique em uma pasta para expandi-la, clique em `>_` (`Alt+Shift+G`) para executar `cd` no terminal ativo sem sujar o histórico do shell nem perder um comando pela metade, ou ative o acompanhamento unidirecional *Acompanhar pasta do terminal*.
- **Arrastar e soltar completo e exclusão permanente.** Arraste arquivos e pastas na árvore para mover (`Ctrl+Arrastar` para copiar), solte no editor para abrir ou no terminal para colar caminhos com aspas para o shell, arraste direto para fora para o Explorador de Arquivos do Windows, Área de Trabalho ou navegadores via arraste nativo do sistema, ou solte arquivos externos em qualquer pasta. Use `Delete` para a Lixeira (ou Lixo) e `Shift+Delete` para excluir permanentemente com confirmação.
- **Controle do Código-Fonte Git completo (`Ctrl+Shift+G`).** Preparação e remoção da preparação por arquivo ou por trecho, descarte seguro, compositor de commit com Emendar e Desfazer, resolução de conflitos de mesclagem (*Nossa* e *Recebida*), grafo de commits SVG em múltiplas pistas, gerenciamento de branches e stashes, sincronização de commits pendentes e recebidos, e indicadores na margem do editor.
- **Fluxos com várias abas e codificações.** Abertura múltipla com `Ctrl+clique` e `Shift+clique`, abas de pré-visualização e abas fixadas, abas horizontais ou verticais no estilo NavigationView, `Ctrl+Shift+T` para reabrir abas fechadas e seletores no estilo VS Code para **Reabrir com Codificação**, **Salvar com Codificação** e `LF` ou `CRLF` em 16 codificações (UTF-8, UTF-8 com BOM, UTF-16 LE e BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1 e ISO-8859-2), para que arquivos `.ini`, `.reg`, `.ps1` e `.log` em UTF-16 do Windows abram direto no editor em vez do modo hexadecimal.

### Inteligência de código, Markdown, Office e visualizadores universais

- **Markdown WYSIWYG sem perdas.** Alterne instantaneamente entre os modos Visual, Dividido e Código-Fonte sobre o CodeMirror 6 para que o Markdown permaneça exato byte a byte no Git, com tabelas, menu de comandos por barra, matemática em KaTeX, diagramas Mermaid, caixas de destaque, cartões de frontmatter, imagens coladas ou arrastadas, Estrutura do Documento e exportação para HTML ou PDF.
- **Mais de 70 linguagens e Documentação Rápida de IDE sem configuração.** Realce integrado, lint (incluindo XML personalizado de fornecedores), dobramento inteligente, estrutura de símbolos, formatação e Documentação Rápida ao passar o mouse em TypeScript, Python, Rust, Go, C, C++, Java, C#, PowerShell, Batch, Bash, SQL, INI, TOML, YAML, JSON, XML, Dockerfile, Terraform, Zig, Nix e muito mais. Passe o mouse sobre símbolos locais, cadeias com vários níveis (`os.environ.pop`), pacotes externos (biblioteca padrão Python, `site-packages`, `node_modules`, Cargo, Go) ou comandos e opções do PowerShell, Batch e Bash (`Start-Process "wt.exe" -Verb RunAs`), navegue pelos membros com os botões Voltar e Avançar do mouse ou `Alt+Seta Esquerda` e `Alt+Seta Direita`, e combine com servidores LSP detectados automaticamente (`pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd` e outros).
- **Edição offline do Microsoft Office por Extensões Opcionais (`Ctrl+Shift+X`).** Os instaladores principais continuam enxutos e limpos sob a licença MIT. Ao abrir arquivos do Word, Excel ou PowerPoint (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`), o Byndery exibe uma pré-visualização rápida somente leitura (incluindo `docx-preview` estilizado para Word e ocultação não destrutiva de marcas d’água), com instalação em um clique verificada por SHA-256 de extensões isoladas e 100% offline servidas em loopback autenticado:
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33,4 MiB) — Word, Excel e PowerPoint 3 em 1 via `x2t-wasm` com o servidor local de fontes do sistema do Byndery (incluindo aliases chineses GB2312) para documentos técnicos complexos.
  - **Univer Sheets** (`Apache-2.0`, 2,35 MiB) — Excel leve com gravação cirúrgica de `.xlsx` e `.xlsm` em Rust via `umya-spreadsheet`.
  - **Umo Editor** (`MIT`, 2,87 MiB) e **PPTist** (`AGPL-3.0-only`, 1,64 MiB) — editores leves para Word e PowerPoint, com seletor de motor na barra de ferramentas.
- **Estúdios e visualizadores integrados para quase tudo na sua pasta.** **Estúdio PDF** nativo (leitor, preenchimento de formulários AcroForm, anotações e manipulação de páginas), **Tabela Delimitada** (`.csv`, `.tsv`), **Estúdio SVG e Mermaid**, **Jupyter Notebook** (`.ipynb`), **Log Studio** (Chromium, glog, Windows CBS e DISM, Serilog, Syslog, JSONL e streaming de cauda acima de 8 MiB), **Inspetor de Configuração** (`.ini`, `.env`, `.toml`, `.yaml`, `.json`, `.xml`, `.reg`), **Inspetor de Certificados** (`.pem`, `.crt`, `.der`), **Visualizador PIM** (`.eml`, `.ics`, `.vcf`), **Leitor EPUB**, **Mapa Geográfico** (`.geojson`, `.kml`, `.gpx`), **Visualizador de Patches**, **Inspetor SQLite**, **Explorador de Arquivos Compactados**, **Amostra de Fontes**, reprodutores de mídia e **Inspetor Hexadecimal e Binário** (ELF, PE, Mach-O, WebAssembly, DER, PNG, PDF e ZIP).

### Feito para trabalhar lado a lado com agentes de código

- **Ponte nativa para o Claude Code IDE.** Executa um servidor WebSocket local em `~/.claude/ide/` para que o Claude Code receba automaticamente seleções do editor ao vivo, referências semânticas com `Ctrl+L` (`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`) e diffs interativos para aceitar ou rejeitar.
- **Servidor MCP local universal e abertura em IDEs externas.** Conecte Codex CLI, Gemini CLI, Cursor ou Windsurf por `byndery-cli mcp` ou HTTP com streaming na barra lateral **Integrações**, e salte para o VS Code, Cursor, Zed, JetBrains ou Neovim quando quiser (`Alt+clique` ou `Ctrl+Shift+O`).

### Interface calma e escolhas transparentes

- **Bancada Fluent 2.** Começa com superfícies sólidas limpas e camadas translúcidas sobrepostas, ícones nítidos, listas compactas de `24 px`, Acrílico ou Mica opcionais no Windows e Vibrância no macOS (com ajuste rigoroso da área útil maximizada no Win32), abas internas de Configurações, Atalhos de Teclado, Esquemas de Cores e Detalhes de Extensões, além de uma **Central de Notificações** no canto superior direito.
- **Limitações atuais.** Os instaladores do Windows e do macOS ainda não possuem assinatura de código, portanto o SmartScreen no Windows e o Gatekeeper no macOS exibirão um aviso na primeira execução. Os pacotes opcionais de Office e shell são baixados sob demanda (com espelhos Global e China) para manter o instalador principal leve.

## Instalação

Baixe os instaladores mais recentes em [GitHub Releases](https://github.com/thd2020/byndery/releases/latest):

| Plataforma | Arquiteturas | Pacotes | Observações |
|---|---|---|---|
| **Windows** | x64, ARM64 | Instalador NSIS (`.exe`) | Por máquina (`C:\Program Files\Byndery`), menus de contexto do Explorador, `byndery-cli`, Terminal Padrão opcional do Windows 11 |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Requer macOS 11 ou posterior |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Atualizações automáticas em segundo plano no AppImage |

Cada arquivo publicado inclui soma de verificação `.sha256` e atestado de compilação do GitHub. As compilações NSIS para Windows e AppImage para Linux verificam atualizações automaticamente e validam os hashes SHA-256 antes de instalar. Veja [`docs/RELEASE.md`](docs/RELEASE.md) para detalhes sobre instaladores, atualizações e Terminal Padrão do Windows.

## CLI e agentes de código

Todo instalador inclui o `byndery-cli` para controlar uma janela em execução, atuar como `$EDITOR` aguardando o fechamento e servir como proxy MCP via stdio.

```bash
byndery-cli .                                # abre a pasta atual
byndery-cli src/main.ts:42:5                 # vai direto para arquivo, linha e coluna
byndery-cli --diff old.ts new.ts --wait      # abre diff lado a lado e aguarda
byndery-cli --layout reader README.md        # abre um documento no layout de Leitura
byndery-cli --profile pwsh --new-window      # abre um shell específico em nova janela
byndery --isolated --data-dir /tmp/test      # inicia uma instância isolada em paralelo
```

Use o Byndery como `$EDITOR` e `git difftool`:

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

Conecte agentes de código:

- **Claude Code:** Conecta-se automaticamente dentro dos terminais do Byndery quando **Claude Code IDE** está ativado na barra lateral **Integrações**.
- **OpenAI Codex CLI:** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf e outros clientes MCP:** Copie configurações prontas para colar em **Integrações**.

## Atalhos de teclado

No macOS, os atalhos principais com `Ctrl` usam `⌘`. Todos os atalhos podem ser editados em **Configurações → Atalhos de Teclado** (`Ctrl+K Ctrl+S`).

### Navegação e janela

| Atalho | Ação |
|---|---|
| `Ctrl+P` | Ir para arquivo (`>` comandos, `@` símbolos, `:` linha; `Ctrl+Enter` ou `→` abre em aba em segundo plano) |
| `F1` ou `Ctrl+Shift+P` | Mostrar todos os comandos |
| `Ctrl+,` ou `Ctrl+K Ctrl+S` | Abrir aba de Configurações ou Atalhos de Teclado |
| `Ctrl+Shift+E`, `F`, `G`, `X` | Focar Explorador, Pesquisar e Substituir, Controle do Código-Fonte ou Extensões |
| `Ctrl+Shift+T` | Reabrir aba fechada do editor |
| `Ctrl+K Enter` ou `Ctrl+K Shift+Enter` | Manter aba de pré-visualização aberta ou fixar aba ativa |
| `Ctrl+Shift+C` | Copiar caminho ativo |
| `Delete` ou `Shift+Delete` | Mover para a Lixeira (ou Lixo), ou excluir permanentemente |
| `Ctrl+Shift+N` | Abrir nova janela |
| `Ctrl+Shift+1`, `2`, `3` | Alternar layout entre Espaço de Trabalho, Terminal e Leitura |
| `Alt+Shift+P` | Alternar Sempre no Topo |
| `Ctrl+B` | Alternar barra lateral (no Markdown, alterna negrito) |
| `` Ctrl+` `` | Alternar foco entre terminal e editor |

### Terminal

| Atalho | Ação |
|---|---|
| `Ctrl+T` ou `Alt+Shift+T` | Nova aba do terminal, ou nova aba de Administrador e root |
| `Alt+Shift+=` ou `Alt+Shift+-` | Dividir painel ativo do terminal à direita ou abaixo |
| `Alt+Setas` ou `Ctrl+Shift+Z` | Mover entre painéis divididos ou ampliar painel ativo |
| `Ctrl+W` ou `Ctrl+F` | Fechar painel ou aba em foco, ou localizar no terminal e no editor |
| `Ctrl+K` | Pesquisar memória de comandos (no Markdown, insere um link) |
| `Ctrl+Cima` ou `Ctrl+Baixo` | Ir para o prompt de comando anterior ou próximo |
| `Ctrl+clique` ou `Alt+clique` | Abrir link do terminal no Byndery ou em IDE externa |
| `Alt+Shift+G` | Levar o terminal ativo para a pasta exibida no Explorador |

### Editor, Markdown e Office

| Atalho | Ação |
|---|---|
| `Ctrl+S` ou `Ctrl+Shift+S` | Salvar ou Salvar Como |
| `Alt+Shift+F` | Formatar documento |
| `F8`, `Shift+F8`, `Ctrl+Shift+M` | Próximo ou anterior problema, ou alternar painel de Problemas |
| `Alt+Shift+O` | Alternar Estrutura do Documento |
| `F12`, `Alt+F12`, `Shift+F12` | Ir para Definição, Espiar Definição ou Espiar Referências |
| `Alt+Esquerda`, `Alt+Direita`, Botão 4, Botão 5 | Voltar e Avançar no histórico da Documentação Rápida |
| `F2` ou `Ctrl+.` | Renomear Símbolo ou Correção Rápida |
| `Ctrl+E` ou `Ctrl+\` | Alternar Visual ou Inspetor e Código-Fonte, ou pré-visualização Dividida |
| `Ctrl+/` | Abrir menu de blocos por barra no Markdown |
| `F5` ou `Ctrl+Enter` | Modo Apresentador em tela cheia no PPTist |
| `Ctrl+L` | Enviar arquivo ativo e seleção para o Claude Code ou terminal |
| `Ctrl+Shift+O` | Abrir arquivo ativo em IDE externa |

## Compilar do código-fonte

### Pré-requisitos

- **Node.js** 22.18+ (24 recomendado) e **Rust** estável (1.89+)
- **Linux:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (além de `patchelf file rpm squashfs-tools` para `npm run package`)
- **Empacotamento no Windows:** Visual Studio Build Tools com a carga de trabalho C++ (para o `byndery-handoff.exe`)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

Testes, verificações e empacotamento local:

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## Documentação

- [`CHANGELOG.md`](CHANGELOG.md) — Histórico de versões e notas detalhadas
- [`docs/RELEASE.md`](docs/RELEASE.md) — Instaladores, integração com o Terminal Padrão do Windows 11, atualizações automáticas e publicação
- [`docs/design.md`](docs/design.md) — Arquitetura, decisões de design e roteiro
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Licenças principais e opcionais de terceiros
- [`TRADEMARKS.md`](TRADEMARKS.md) — Diretrizes de uso de nomes e logotipos

## Licença

O código-fonte do Byndery está sob a [Licença MIT](LICENSE). Os nomes e logotipos **Byndery** e **Holarky** são regidos por [`TRADEMARKS.md`](TRADEMARKS.md); bibliotecas de terceiros, fontes e extensões opcionais mantêm suas próprias licenças em [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Discussões da comunidade em [LINUX DO](https://linux.do/).
