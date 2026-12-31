<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; [Español](README.es.md) &middot; **Français** &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Icône Byndery">

<h1>Byndery</h1>

<p>
  <strong>Un terminal natif multi-shell, un explorateur de fichiers, un espace Git et un éditeur multiformat dans une seule fenêtre.</strong><br>
  Conçu pour remplacer votre terminal par défaut et travailler aux côtés des agents de codage et des IDE.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="Dernière version">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="État CI">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="Licence MIT">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="Communauté : LINUX DO">
  </a>
</p>

<p>
  <a href="#pourquoi-byndery">Pourquoi Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#points-forts">Points forts</a>
  &nbsp;&middot;&nbsp;
  <a href="#installation">Installation</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-et-agents-de-codage">CLI et agents</a>
  &nbsp;&middot;&nbsp;
  <a href="#raccourcis-clavier">Raccourcis</a>
  &nbsp;&middot;&nbsp;
  <a href="#compiler-depuis-les-sources">Compilation</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Journal des modifications</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery affichant l'explorateur de fichiers, le terminal et l'éditeur dans une seule fenêtre" width="960">
  </picture>
</p>

## Pourquoi Byndery

La plupart des agents de codage en ligne de commande vivent dans un terminal, mais vous passez la moitié de votre temps à relire des diffs, vérifier des spécifications Markdown, ouvrir des journaux, des feuilles de calcul ou des fichiers Word et PDF, et basculer entre votre gestionnaire de fichiers, un terminal et un éditeur. Les IDE complets paraissent lourds quand on travaille surtout dans le shell, tandis que les terminaux isolés vous laissent aveugle aux fichiers qui vous entourent.

Byndery réunit un terminal multi-shell rapide, une arborescence de fichiers synchronisée, un panneau Git complet et un éditeur multiformat dans une seule fenêtre Tauri v2 et Rust utilisant la WebView de votre système et xterm.js. Sans compte, sans télémétrie et sans dépendance IA imposée. Utilisez Claude Code, Codex, Gemini CLI ou vos shells habituels exactement comme vous travaillez déjà.

Son nom vient de *bindery* (atelier de reliure), là où des feuilles éparses sont assemblées en un seul livre. Ouvrez n'importe quel dossier directement : Byndery conserve ses paramètres et son historique en dehors de vos projets.

## Points forts

### Terminal natif multi-shell

- **Tous vos shells côte à côte.** Combinez onglets et volets fractionnés en arbre binaire avec PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, l'Invite de commandes et WSL dans la même fenêtre.
- **Rendu basse latence et vraie sémantique de terminal.** Flux PTY binaire via canaux Tauri, rendu WebGL2 sous Windows et Linux (DOM sous macOS), ligatures, recherche par expression régulière (`Ctrl+F`), et prise en charge complète des séquences OSC pour les titres, répertoires de travail, hyperliens, presse-papiers, notifications et intégration shell.
- **Onglets Administrateur et root sur place, plus Terminal par défaut de Windows 11.** Ouvrez des onglets élevés dans une fenêtre standard (`Alt+Maj+T`), ou des onglets à privilèges standard dans une fenêtre Windows élevée, et enregistrez si vous le souhaitez Byndery comme terminal par défaut de Windows 11.
- **Mémoire de commandes consultable (`Ctrl+K`).** Enregistre les commandes et leurs sorties en local dans SQLite FTS5 pour rechercher par texte de commande ou par sortie, avec masquage automatique des secrets avant toute écriture sur disque.

### Explorateur de fichiers, Git et travail quotidien sur les fichiers

- **Navigation silencieuse entre arborescence et terminal.** Cliquez sur un dossier pour le développer, cliquez sur `>_` (`Alt+Maj+G`) pour exécuter un `cd` propre dans le terminal actif sans polluer l'historique du shell ni perdre une saisie en cours, ou activez le suivi unidirectionnel *Suivre le dossier du terminal*.
- **Glisser-déposer complet et suppression définitive.** Déplacez fichiers et dossiers dans l'arborescence (`Ctrl+Glisser` pour copier), déposez-les dans l'éditeur pour les ouvrir ou dans un terminal pour coller leurs chemins échappés pour le shell, glissez-les directement vers l'Explorateur de fichiers Windows, le Bureau ou un navigateur via le glisser-déposer natif du système, ou déposez des fichiers externes dans n'importe quel dossier. Utilisez `Suppr` pour mettre à la corbeille et `Maj+Suppr` pour supprimer définitivement avec confirmation.
- **Contrôle de code source Git complet (`Ctrl+Maj+G`).** Indexation et désindexation par fichier ou par bloc, abandon sécurisé, zone de commit avec modification (*Amend*) et annulation, résolution de conflits de fusion (*Actuel* et *Entrant*), graphe de commits SVG multilignes, gestion des branches et des remises, synchronisation avant et arrière, et indicateurs dans la marge de l'éditeur.
- **Gestion avancée des onglets et des encodages.** Ouverture multiple via `Ctrl+clic` et `Maj+clic`, onglets d'aperçu et épinglés, onglets horizontaux ou verticaux NavigationView, `Ctrl+Maj+T` pour rouvrir les onglets fermés, ainsi que **Rouvrir avec l'encodage**, **Enregistrer avec l'encodage** et sélecteur `LF` ou `CRLF` façon VS Code sur 16 encodages (UTF-8, UTF-8 avec BOM, UTF-16 LE et BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1 et ISO-8859-2), afin que les fichiers Windows UTF-16 `.ini`, `.reg`, `.ps1` et `.log` s'ouvrent directement dans l'éditeur plutôt qu'en vue hexadécimale.

### Intelligence de code, Markdown, bureautique et aperçus universels

- **Markdown WYSIWYG sans perte.** Passez instantanément entre les modes Visuel, Fractionné et Source sur CodeMirror 6 afin que le Markdown reste identique à l'octet près dans Git, avec tableaux, menu de blocs `/`, formules KaTeX, diagrammes Mermaid, encadrés, cartes d'en-tête frontmatter, images collées et déposées, plan du document, et exportation HTML ou PDF.
- **Plus de 70 langages et documentation rapide d'IDE sans configuration.** Coloration intégrée, analyse lint (y compris XML propriétaire personnalisé), pliage intelligent, plan, mise en forme et documentation rapide au survol pour TypeScript, Python, Rust, Go, C, C++, Java, C#, PowerShell, Batch, Bash, SQL, INI, TOML, YAML, JSON, XML, Dockerfile, Terraform, Zig, Nix et bien d'autres. Survolez des symboles locaux, des chaînes à plusieurs niveaux (`os.environ.pop`), des paquets externes (bibliothèque standard Python, `site-packages`, `node_modules`, Cargo, Go) ou des commandes et options PowerShell, Batch et Bash (`Start-Process "wt.exe" -Verb RunAs`), explorez les membres avec les boutons Précédent et Suivant de la souris ou `Alt+Gauche` et `Alt+Droite`, et combinez avec la détection automatique des serveurs LSP (`pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd`, etc.).
- **Édition MS Office hors ligne via extensions facultatives (`Ctrl+Maj+X`).** Les installateurs principaux restent légers et strictement sous licence MIT. L'ouverture de fichiers Word, Excel ou PowerPoint (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`) affiche un aperçu rapide en lecture seule intégré (incluant `docx-preview` mis en forme pour Word et le masquage non destructif des filigranes), avec installation en un clic vérifiée par SHA-256 d'extensions isolées 100 % hors ligne servies sur boucle locale authentifiée :
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33,4 Mio) — suite 3-en-1 Word, Excel et PowerPoint via `x2t-wasm` avec serveur local de polices système de Byndery (incluant les alias chinois GB2312) pour les documents techniques lourds.
  - **Univer Sheets** (`Apache-2.0`, 2,35 Mio) — tableur Excel léger avec aller-retour chirurgical `.xlsx` et `.xlsm` propulsé par Rust `umya-spreadsheet`.
  - **Umo Editor** (`MIT`, 2,87 Mio) et **PPTist** (`AGPL-3.0-only`, 1,64 Mio) — éditeurs Word et PowerPoint légers, avec sélecteur de moteur directement dans la barre d'outils.
- **Studios et visionneuses intégrés pour presque tout ce qui se trouve dans votre dossier.** **PDF Studio** natif (lecture, remplissage AcroForm, annotations, gestion des pages), **Tableaux délimités** (`.csv`, `.tsv`), **Studio SVG et Mermaid**, **Jupyter Notebook** (`.ipynb`), **Log Studio** (Chromium, glog, Windows CBS et DISM, Serilog, Syslog, JSONL et lecture en continu de fin de fichier au-delà de 8 Mio), **Inspecteur de configuration** (`.ini`, `.env`, `.toml`, `.yaml`, `.json`, `.xml`, `.reg`), **Inspecteur de certificats** (`.pem`, `.crt`, `.der`), **Visionneuse PIM** (`.eml`, `.ics`, `.vcf`), **Lecteur EPUB**, **Carte géographique** (`.geojson`, `.kml`, `.gpx`), **Visionneuse de correctifs**, **Inspecteur SQLite**, **Explorateur d'archives**, **Spécimen de police**, lecteurs multimédias, et **Inspecteur hexadécimal et binaire** (ELF, PE, Mach-O, WebAssembly, DER, PNG, PDF et ZIP).

### Conçu pour travailler aux côtés des agents de codage

- **Pont IDE natif pour Claude Code.** Exécute un serveur WebSocket local `~/.claude/ide/` afin que Claude Code reçoive automatiquement la sélection active de l'éditeur, les références sémantiques via `Ctrl+L` (`@path#L3-9`, `@book.xlsx#Sheet1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`) et la révision interactive des diffs avec acceptation ou rejet.
- **Serveur MCP local universel et relais vers votre IDE externe.** Connectez Codex CLI, Gemini CLI, Cursor ou Windsurf via `byndery-cli mcp` ou HTTP Streamable depuis la barre latérale **Intégrations**, et basculez à tout moment vers VS Code, Cursor, Zed, JetBrains ou Neovim (`Alt+clic` ou `Ctrl+Maj+O`).

### Interface sereine et compromis assumés

- **Plan de travail Fluent 2.** Privilégie par défaut des surfaces opaques propres avec surcouches translucides, icônes nettes, listes compactes de `24 px`, effets Windows Acrylic ou Mica et macOS Vibrancy activables à la demande (avec respect strict de la zone de travail maximisée Win32), onglets intégrés Paramètres, Raccourcis clavier, Jeux de couleurs et Détails d'extension, ainsi qu'un **Centre de notifications** en haut à droite.
- **Limites actuelles.** Les installateurs Windows et macOS ne sont pas encore signés numériquement ; SmartScreen sous Windows et Gatekeeper sous macOS affichent donc un avertissement au premier lancement. Les packs Office et shell facultatifs se téléchargent à la demande (avec miroirs mondiaux et Chine) afin de garder l'installateur principal léger.

## Installation

Téléchargez les derniers installateurs depuis [GitHub Releases](https://github.com/thd2020/byndery/releases/latest) :

| Plateforme | Architectures | Paquets | Remarques |
|---|---|---|---|
| **Windows** | x64, ARM64 | Installateur NSIS (`.exe`) | Par machine (`C:\Program Files\Byndery`), menus contextuels de l'Explorateur, `byndery-cli`, Terminal par défaut Windows 11 facultatif |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Nécessite macOS 11 ou version ultérieure |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Mises à jour automatiques en arrière-plan sur AppImage |

Chaque fichier publié inclut une somme de contrôle `.sha256` et une attestation de build GitHub. Les versions Windows NSIS et Linux AppImage vérifient automatiquement les mises à jour et contrôlent les empreintes SHA-256 avant installation. Consultez [`docs/RELEASE.md`](docs/RELEASE.md) pour plus de détails sur les installateurs, les mises à jour et le terminal par défaut de Windows.

## CLI et agents de codage

Chaque installateur inclut `byndery-cli` pour piloter une fenêtre en cours d'exécution, servir de `$EDITOR` bloquant et relayer MCP sur stdio.

```bash
byndery-cli .                                # ouvrir le dossier courant
byndery-cli src/main.ts:42:5                 # ouvrir un fichier à une ligne et une colonne
byndery-cli --diff old.ts new.ts --wait      # ouvrir un diff côte à côte et attendre
byndery-cli --layout reader README.md        # ouvrir un document en disposition Lecture
byndery-cli --profile pwsh --new-window      # ouvrir un shell précis dans une nouvelle fenêtre
byndery --isolated --data-dir /tmp/test      # lancer une instance isolée en parallèle
```

Utiliser Byndery comme `$EDITOR` et `git difftool` :

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

Connecter des agents de codage :

- **Claude Code :** se connecte automatiquement dans les terminaux Byndery lorsque **Claude Code IDE** est activé dans la barre latérale **Intégrations**.
- **OpenAI Codex CLI :** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf et autres clients MCP :** copiez les configurations prêtes à coller depuis **Intégrations**.

## Raccourcis clavier

Sous macOS, les raccourcis principaux avec `Ctrl` utilisent `⌘`. Chaque raccourci est personnalisable dans **Paramètres → Raccourcis clavier** (`Ctrl+K Ctrl+S`).

### Navigation et fenêtre

| Raccourci | Action |
|---|---|
| `Ctrl+P` | Atteindre le fichier (`>` commandes, `@` symboles, `:` ligne ; `Ctrl+Entrée` ou `→` ouvre dans un onglet en arrière-plan) |
| `F1` ou `Ctrl+Maj+P` | Afficher toutes les commandes |
| `Ctrl+,` ou `Ctrl+K Ctrl+S` | Ouvrir l'onglet Paramètres ou Raccourcis clavier |
| `Ctrl+Maj+E`, `F`, `G`, `X` | Activer l'Explorateur, Rechercher et remplacer, le Contrôle de code source ou les Extensions |
| `Ctrl+Maj+T` | Rouvrir l'onglet d'éditeur fermé |
| `Ctrl+K Entrée` ou `Ctrl+K Maj+Entrée` | Garder l'onglet d'aperçu ouvert ou épingler l'onglet actif |
| `Ctrl+Maj+C` | Copier le chemin actif |
| `Suppr` ou `Maj+Suppr` | Mettre à la corbeille ou supprimer définitivement |
| `Ctrl+Maj+N` | Ouvrir une nouvelle fenêtre |
| `Ctrl+Maj+1`, `2`, `3` | Basculer entre les dispositions Espace de travail, Terminal et Lecture |
| `Alt+Maj+P` | Activer ou désactiver Toujours au premier plan |
| `Ctrl+B` | Afficher ou masquer la barre latérale (dans Markdown, bascule le gras) |
| `` Ctrl+` `` | Basculer le focus entre le terminal et l'éditeur |

### Terminal

| Raccourci | Action |
|---|---|
| `Ctrl+T` ou `Alt+Maj+T` | Nouvel onglet de terminal, ou nouvel onglet Administrateur et root |
| `Alt+Maj+=` ou `Alt+Maj+-` | Fractionner le volet de terminal actif à droite ou vers le bas |
| `Alt+Flèches` ou `Ctrl+Maj+Z` | Se déplacer entre les volets fractionnés ou agrandir le volet actif |
| `Ctrl+W` ou `Ctrl+F` | Fermer le volet ou l'onglet actif, ou rechercher dans le terminal et l'éditeur |
| `Ctrl+K` | Rechercher dans la mémoire de commandes (dans Markdown, insère un lien) |
| `Ctrl+Haut` ou `Ctrl+Bas` | Aller à l'invite de commande précédente ou suivante |
| `Ctrl+clic` ou `Alt+clic` | Ouvrir un lien du terminal dans Byndery ou dans l'IDE externe |
| `Alt+Maj+G` | Aller dans le terminal actif au dossier affiché dans l'Explorateur |

### Éditeur, Markdown et bureautique

| Raccourci | Action |
|---|---|
| `Ctrl+S` ou `Ctrl+Maj+S` | Enregistrer ou Enregistrer sous |
| `Alt+Maj+F` | Mettre en forme le document |
| `F8`, `Maj+F8`, `Ctrl+Maj+M` | Problème suivant ou précédent, ou afficher ou masquer le panneau Problèmes |
| `Alt+Maj+O` | Afficher ou masquer le plan du document |
| `F12`, `Alt+F12`, `Maj+F12` | Atteindre la définition, Aperçu de la définition ou Aperçu des références |
| `Alt+Gauche`, `Alt+Droite`, Bouton 4, Bouton 5 | Reculer et avancer dans l'historique de la documentation rapide |
| `F2` ou `Ctrl+.` | Renommer le symbole ou Correction rapide |
| `Ctrl+E` ou `Ctrl+\` | Basculer Visuel ou Inspecteur et Source, ou aperçu fractionné |
| `Ctrl+/` | Ouvrir le menu de blocs `/` dans Markdown |
| `F5` ou `Ctrl+Entrée` | Mode Présentateur plein écran dans PPTist |
| `Ctrl+L` | Envoyer le fichier actif et la sélection à Claude Code ou au terminal |
| `Ctrl+Maj+O` | Ouvrir le fichier actif dans l'IDE externe |

## Compiler depuis les sources

### Prérequis

- **Node.js** 22.18+ (24 recommandé) et **Rust** stable (1.89+)
- **Linux :** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (plus `patchelf file rpm squashfs-tools` pour `npm run package`)
- **Empaquetage Windows :** Visual Studio Build Tools avec la charge de travail C++ (pour `byndery-handoff.exe`)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

Tests, vérifications et empaquetage local :

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## Documentation

- [`CHANGELOG.md`](CHANGELOG.md) — Historique des versions et notes détaillées
- [`docs/RELEASE.md`](docs/RELEASE.md) — Installateurs, transfert Terminal par défaut Windows 11, mises à jour automatiques et publication
- [`docs/design.md`](docs/design.md) — Architecture, choix de conception et feuille de route
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Licences tierces principales et facultatives
- [`TRADEMARKS.md`](TRADEMARKS.md) — Règles d'utilisation des noms et logos

## Licence

Le code source de Byndery est publié sous [licence MIT](LICENSE). Les noms et logos **Byndery** et **Holarky** sont régis par [`TRADEMARKS.md`](TRADEMARKS.md) ; les bibliothèques tierces, polices et extensions facultatives conservent leurs propres licences détaillées dans [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Discussions communautaires sur [LINUX DO](https://linux.do/).
