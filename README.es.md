<div align="center">

[English](README.md) &middot; [简体中文](README.zh-CN.md) &middot; [繁體中文](README.zh-TW.md) &middot; [日本語](README.ja.md) &middot; [한국어](README.ko.md) &middot; **Español** &middot; [Français](README.fr.md) &middot; [Deutsch](README.de.md) &middot; [Русский](README.ru.md) &middot; [Português (Brasil)](README.pt-BR.md)

<img src="README.assets/byndery-icon.png" width="96" alt="Icono de Byndery">

<h1>Byndery</h1>

<p>
  <strong>Un terminal nativo multishell, explorador de archivos, espacio de trabajo Git y editor multiformato en una sola ventana.</strong><br>
  Diseñado para sustituir tu terminal predeterminado y trabajar junto a agentes de programación e IDE.
</p>

<p>
  <a href="https://github.com/thd2020/byndery/releases/latest">
    <img src="https://img.shields.io/github/v/release/thd2020/byndery?style=flat-square&label=release&color=1d9470" alt="Última versión">
  </a>
  <a href="https://github.com/thd2020/byndery/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/thd2020/byndery/ci.yml?branch=main&style=flat-square&label=CI" alt="Estado de CI">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-5b3593?style=flat-square" alt="Licencia MIT">
  </a>
  <a href="https://linux.do/">
    <img src="https://img.shields.io/badge/community-LINUX%20DO-ffb003?style=flat-square" alt="Comunidad: LINUX DO">
  </a>
</p>

<p>
  <a href="#por-qué-byndery">Por qué Byndery</a>
  &nbsp;&middot;&nbsp;
  <a href="#qué-hace-bien">Qué hace bien</a>
  &nbsp;&middot;&nbsp;
  <a href="#instalación">Instalación</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-y-agentes-de-programación">CLI y agentes</a>
  &nbsp;&middot;&nbsp;
  <a href="#atajos-de-teclado">Atajos</a>
  &nbsp;&middot;&nbsp;
  <a href="#compilar-desde-el-código-fuente">Compilación</a>
  &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Historial de cambios</a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design.assets/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/design.assets/overview-light.png">
    <img src="docs/design.assets/overview-light.png" alt="Byndery mostrando el explorador de archivos, el terminal y el editor en una sola ventana" width="960">
  </picture>
</p>

## Por qué Byndery

La mayoría de los agentes de programación por línea de comandos viven en un terminal, pero la mitad del tiempo lo pasas revisando diferencias, leyendo especificaciones en Markdown, abriendo registros, hojas de cálculo o documentos de Word y PDF, y saltando entre el gestor de archivos, el terminal y el editor. Un IDE completo resulta pesado cuando trabajas casi todo el día en el shell, mientras que un terminal aislado te deja sin visibilidad sobre los archivos que te rodean.

Byndery reúne un terminal multishell rápido, un árbol de archivos sincronizado, un panel completo de Git y un editor multiformato en una sola ventana construida con Tauri v2 y Rust, apoyada en el WebView nativo del sistema operativo y xterm.js. No requiere cuenta, no incluye telemetría ni te ata a ningún servicio de IA. Ejecuta Claude Code, Codex, Gemini CLI o shells convencionales tal como ya trabajas.

Su nombre viene de *bindery* (taller de encuadernación), el lugar donde hojas sueltas se encuadernan en un solo libro. Abre cualquier carpeta directamente; Byndery guarda su configuración y su historial fuera de tus proyectos.

## Qué hace bien

### Terminal nativo multishell

- **Cualquier shell lado a lado.** Combina pestañas y paneles divididos en árbol binario con PowerShell 7, Windows PowerShell 5.1, Zsh, Git Bash, Símbolo del sistema y WSL dentro de la misma ventana.
- **Renderizado de baja latencia y semántica real de terminal.** Transmisión binaria PTY sobre canales de Tauri, renderizado WebGL2 en Windows y Linux (DOM en macOS), ligaduras tipográficas, búsqueda con expresiones regulares (`Ctrl+F`) y compatibilidad completa con secuencias OSC para títulos, directorios de trabajo, hipervínculos, portapapeles, notificaciones e integración con el shell.
- **Pestañas elevadas en el sitio y Terminal predeterminado de Windows 11.** Abre pestañas de administrador o root dentro de una ventana estándar (`Alt+Shift+T`), o pestañas con privilegios estándar dentro de una ventana elevada de Windows, y registra opcionalmente Byndery como el Terminal predeterminado de Windows 11.
- **Memoria de comandos con búsqueda (`Ctrl+K`).** Captura comandos y sus salidas en una base SQLite FTS5 local para buscar tanto por el texto del comando como por su salida, con ocultación automática de secretos antes de escribir en disco.

### Explorador de archivos, Git y trabajo diario con archivos

- **Navegación silenciosa del árbol al terminal.** Haz clic en una carpeta para expandirla, pulsa `>_` (`Alt+Shift+G`) para ejecutar `cd` en el terminal activo de forma limpia sin ensuciar el historial del shell ni perder lo que llevabas escrito, o activa el modo unidireccional *Seguir carpeta del terminal*.
- **Arrastrar y soltar al nivel del Explorador y eliminación permanente.** Arrastra archivos y carpetas dentro del árbol para moverlos (`Ctrl+arrastrar` para copiar), suéltalos en el editor para abrirlos o en un terminal para pegar sus rutas entrecomilladas para el shell, arrástralos directamente hacia el Explorador de archivos de Windows, el escritorio o el navegador mediante arrastre nativo del sistema, o suelta archivos externos dentro de cualquier carpeta. Usa `Delete` para mover a la papelera y `Shift+Delete` para eliminar permanentemente con confirmación.
- **Control de código fuente Git completo (`Ctrl+Shift+G`).** Preparación y cancelación de preparación por archivo o por fragmento, descarte seguro, editor de confirmaciones con Enmendar y Deshacer, acciones para conflictos de fusión (*Nuestros* y *Suyos*), gráfico SVG multilínea de confirmaciones, gestión de ramas y stashes, sincronización de cambios entrantes y salientes e indicadores en el margen del editor.
- **Flujos multipestaña y codificaciones de texto.** Apertura múltiple con `Ctrl+clic` y `Shift+clic`, pestañas de vista previa y fijadas, pestañas horizontales o verticales estilo NavigationView, `Ctrl+Shift+T` para reabrir pestañas cerradas y selectores estilo VS Code de **Volver a abrir con codificación**, **Guardar con codificación** y finales de línea `LF` o `CRLF` con 16 codificaciones (UTF-8, UTF-8 con BOM, UTF-16 LE y BE, GB18030, GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1 e ISO-8859-2), para que los archivos `.ini`, `.reg`, `.ps1` y `.log` en UTF-16 de Windows se abran directamente en el editor en lugar de la vista hexadecimal.

### Inteligencia de código, Markdown, Office y vistas previas universales

- **Markdown WYSIWYG sin pérdida.** Alterna al instante entre los modos Visual, Dividida y Código sobre CodeMirror 6 para que tus archivos Markdown permanezcan exactos byte a byte en Git, con tablas interactivas, menú de bloques con barra diagonal, matemáticas KaTeX, diagramas Mermaid, bloques destacados, tarjetas de frontmatter, imágenes pegadas o arrastradas, esquema del documento y exportación a HTML o PDF.
- **Más de 70 lenguajes y documentación rápida formal sin configuración.** Resaltado integrado, análisis estático (incluido XML personalizado de proveedores), plegado inteligente, esquema, formateo y tarjetas flotantes de documentación rápida para TypeScript, Python, Rust, Go, C, C++, Java, C#, PowerShell, Batch, Bash, SQL, INI, TOML, YAML, JSON, XML, Dockerfile, Terraform, Zig, Nix y más. Pasa el cursor sobre símbolos locales, cadenas de varios niveles (`os.environ.pop`), paquetes externos (biblioteca estándar de Python, `site-packages`, `node_modules`, Cargo, Go) o comandos y parámetros de PowerShell, Batch y Bash (`Start-Process "wt.exe" -Verb RunAs`), navega por sus miembros con los botones Atrás y Adelante del ratón o con `Alt+Izquierda` y `Alt+Derecha`, y combínalo con servidores LSP detectados automáticamente (`pylsp`, `pyright`, `basedpyright`, `ruff`, `rust-analyzer`, `typescript-language-server`, `gopls`, `clangd` y otros).
- **Edición sin conexión de MS Office mediante extensiones opcionales (`Ctrl+Shift+X`).** Los instaladores principales se mantienen ligeros y bajo licencia MIT. Al abrir archivos de Word, Excel o PowerPoint (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`) se muestra una vista previa rápida de solo lectura (incluida una vista con estilos mediante `docx-preview` para Word y ocultación no destructiva de marcas de agua), con instalación en un clic verificada con SHA-256 de extensiones aisladas 100 % sin conexión servidas sobre loopback autenticado:
  - **ONLYOFFICE Suite** (`AGPL-3.0-only`, 33,4 MiB): editor 3 en 1 de Word, Excel y PowerPoint basado en `x2t-wasm` junto al servidor local de fuentes del sistema operativo de Byndery (con alias chinos GB2312) para documentos de ingeniería complejos.
  - **Univer Sheets** (`Apache-2.0`, 2,35 MiB): editor ligero de Excel con guardado preciso de `.xlsx` y `.xlsm` mediante `umya-spreadsheet` en Rust.
  - **Umo Editor** (`MIT`, 2,87 MiB) y **PPTist** (`AGPL-3.0-only`, 1,64 MiB): editores ligeros de Word y PowerPoint, con selector de motor en vivo en la barra de herramientas.
- **Estudios y visores integrados para casi cualquier archivo de tu carpeta.** **Estudio PDF** nativo (visor, rellenado de formularios AcroForm, anotaciones y edición de páginas), **Tabla delimitada** (`.csv`, `.tsv`), **Estudio SVG y Mermaid**, **Cuaderno de Jupyter** (`.ipynb`), **Estudio de registros** (Chromium, glog, Windows CBS y DISM, Serilog, Syslog, JSONL y lectura continua del final en archivos mayores de 8 MiB), **Inspector de configuración** (`.ini`, `.env`, `.toml`, `.yaml`, `.json`, `.xml`, `.reg`), **Inspector de certificados** (`.pem`, `.crt`, `.der`), **Visor PIM** (`.eml`, `.ics`, `.vcf`), **Lector EPUB**, **Mapa geográfico** (`.geojson`, `.kml`, `.gpx`), **Visor de parches**, **Inspector de SQLite**, **Explorador de archivos comprimidos**, **Muestra tipográfica**, reproductores multimedia e **Inspector hexadecimal y binario** (ELF, PE, Mach-O, WebAssembly, DER, PNG, PDF y ZIP).

### Diseñado para acompañar a agentes de programación

- **Puente IDE nativo para Claude Code.** Ejecuta un servidor WebSocket local en `~/.claude/ide/` para que Claude Code reciba selecciones en vivo del editor, referencias semánticas con `Ctrl+L` (`@ruta#L3-9`, `@libro.xlsx#Hoja1!A1:D10`, `@doc.pdf#p4`, `@nb.ipynb#cell-2`) y revisión interactiva de diferencias para aceptar o rechazar cambios de forma automática.
- **Servidor MCP local universal y salto a IDE externos.** Conecta Codex CLI, Gemini CLI, Cursor o Windsurf mediante `byndery-cli mcp` o Streamable HTTP desde la barra lateral **Integraciones**, y salta a VS Code, Cursor, Zed, JetBrains o Neovim en cualquier momento (`Alt+clic` o `Ctrl+Shift+O`).

### Interfaz serena y transparencia sobre sus límites

- **Entorno Fluent 2.** Usa por defecto superficies sólidas limpias con capas superpuestas translúcidas, iconos nítidos, listas compactas de `24 px`, soporte opcional para Acrílico y Mica en Windows y Vibrancy en macOS (con ajuste estricto del área útil maximizada en Win32), pestañas integradas de Configuración, Atajos de teclado, Esquemas de color y Detalles de extensión, y un **Centro de notificaciones** en la esquina superior derecha.
- **Aspectos aún en mejora.** Los instaladores de Windows y macOS todavía no cuentan con firma comercial de código, por lo que SmartScreen en Windows y Gatekeeper en macOS mostrarán un aviso en el primer inicio. Los paquetes opcionales de Office y shells se descargan bajo demanda (con réplicas globales y en China) para mantener ligero el instalador principal.

## Instalación

Descarga los instaladores más recientes desde [GitHub Releases](https://github.com/thd2020/byndery/releases/latest):

| Plataforma | Arquitecturas | Paquetes | Notas |
|---|---|---|---|
| **Windows** | x64, ARM64 | Instalador NSIS (`.exe`) | Por equipo (`C:\Program Files\Byndery`), menús contextuales del Explorador, `byndery-cli` y Terminal predeterminado opcional de Windows 11 |
| **macOS** | Apple Silicon, Intel | DMG (`Byndery.app`) | Requiere macOS 11 o posterior |
| **Linux** | x64, ARM64 | AppImage, `.deb`, `.rpm` | Actualizaciones automáticas en segundo plano en AppImage |

Cada archivo publicado incluye una suma de comprobación `.sha256` y una atestación de compilación de GitHub. Las versiones NSIS de Windows y AppImage de Linux buscan actualizaciones automáticamente y verifican el resumen SHA-256 antes de instalar. Consulta [`docs/RELEASE.md`](docs/RELEASE.md) para más detalles sobre instaladores, actualizaciones y el Terminal predeterminado de Windows.

## CLI y agentes de programación

Cada instalador incluye `byndery-cli` para controlar una ventana en ejecución, bloquear como `$EDITOR` y actuar como puente MCP por stdio.

```bash
byndery-cli .                                # abrir la carpeta actual
byndery-cli src/main.ts:42:5                 # saltar a un archivo, línea y columna
byndery-cli --diff old.ts new.ts --wait      # abrir diferencias en paralelo y esperar
byndery-cli --layout reader README.md        # abrir un documento en diseño de Lectura
byndery-cli --profile pwsh --new-window      # abrir un shell específico en una nueva ventana
byndery --isolated --data-dir /tmp/test      # iniciar una instancia aislada en paralelo
```

Usa Byndery como `$EDITOR` y `git difftool`:

```bash
export EDITOR="byndery-cli --wait"
git config --global core.editor "byndery-cli --wait"
git config --global diff.tool byndery
git config --global difftool.byndery.cmd 'byndery-cli --diff "$LOCAL" "$REMOTE" --wait'
```

Conecta agentes de programación:

- **Claude Code:** se conecta automáticamente dentro de los terminales de Byndery cuando **Claude Code IDE** está activado en la barra lateral **Integraciones**.
- **OpenAI Codex CLI:** `codex mcp add byndery -- byndery-cli mcp`
- **Gemini CLI, Cursor, Windsurf y otros clientes MCP:** copia las configuraciones listas para pegar desde **Integraciones**.

## Atajos de teclado

En macOS, los atajos principales con `Ctrl` usan `⌘`. Todas las combinaciones se pueden editar en **Configuración → Atajos de teclado** (`Ctrl+K Ctrl+S`).

### Navegación y ventana

| Atajo | Acción |
|---|---|
| `Ctrl+P` | Ir al archivo (`>` comandos, `@` símbolos, `:` línea; `Ctrl+Enter` o `→` abre en una pestaña en segundo plano) |
| `F1` o `Ctrl+Shift+P` | Mostrar todos los comandos |
| `Ctrl+,` o `Ctrl+K Ctrl+S` | Abrir pestaña de Configuración o Atajos de teclado |
| `Ctrl+Shift+E`, `F`, `G`, `X` | Enfocar Explorador, Buscar y reemplazar, Control de código fuente o Extensiones |
| `Ctrl+Shift+T` | Volver a abrir pestaña de editor cerrada |
| `Ctrl+K Enter` o `Ctrl+K Shift+Enter` | Mantener abierta la pestaña de vista previa o fijar la pestaña activa |
| `Ctrl+Shift+C` | Copiar la ruta activa |
| `Delete` o `Shift+Delete` | Mover a la papelera o eliminar permanentemente |
| `Ctrl+Shift+N` | Abrir una nueva ventana |
| `Ctrl+Shift+1`, `2`, `3` | Cambiar diseño entre Área de trabajo, Terminal y Lectura |
| `Alt+Shift+P` | Alternar Siempre visible |
| `Ctrl+B` | Alternar barra lateral (en Markdown aplica negrita) |
| `` Ctrl+` `` | Cambiar el foco entre el terminal y el editor |

### Terminal

| Atajo | Acción |
|---|---|
| `Ctrl+T` o `Alt+Shift+T` | Nueva pestaña de terminal o nueva pestaña de administrador y root |
| `Alt+Shift+=` o `Alt+Shift+-` | Dividir el panel de terminal activo a la derecha o hacia abajo |
| `Alt+Flechas` o `Ctrl+Shift+Z` | Moverse entre paneles divididos o ampliar el panel activo |
| `Ctrl+W` o `Ctrl+F` | Cerrar panel o pestaña enfocada, o buscar en el terminal y el editor |
| `Ctrl+K` | Buscar en la memoria de comandos (en Markdown inserta un enlace) |
| `Ctrl+Arriba` o `Ctrl+Abajo` | Saltar al indicador de comando anterior o siguiente |
| `Ctrl+clic` o `Alt+clic` | Abrir enlace del terminal en Byndery o en un IDE externo |
| `Alt+Shift+G` | Llevar el terminal activo a la carpeta mostrada en el Explorador |

### Editor, Markdown y Office

| Atajo | Acción |
|---|---|
| `Ctrl+S` o `Ctrl+Shift+S` | Guardar o Guardar como |
| `Alt+Shift+F` | Dar formato al documento |
| `F8`, `Shift+F8`, `Ctrl+Shift+M` | Siguiente o anterior problema, o alternar el panel de Problemas |
| `Alt+Shift+O` | Alternar el esquema del documento |
| `F12`, `Alt+F12`, `Shift+F12` | Ir a la definición, Ver definición o Ver referencias |
| `Alt+Izquierda`, `Alt+Derecha`, Botón 4 y 5 del ratón | Retroceder y avanzar en el historial de documentación rápida |
| `F2` o `Ctrl+.` | Cambiar el nombre del símbolo o Corrección rápida |
| `Ctrl+E` o `Ctrl+\` | Alternar entre Visual o Inspector y Código fuente, o vista dividida |
| `Ctrl+/` | Abrir menú de bloques con barra diagonal en Markdown |
| `F5` o `Ctrl+Enter` | Modo presentador a pantalla completa en PPTist |
| `Ctrl+L` | Enviar archivo activo y selección a Claude Code o al terminal |
| `Ctrl+Shift+O` | Abrir archivo activo en el IDE externo |

## Compilar desde el código fuente

### Requisitos previos

- **Node.js** 22.18 o superior (se recomienda 24) y **Rust** estable (1.89 o superior)
- **Linux:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev` (además de `patchelf file rpm squashfs-tools` para `npm run package`)
- **Empaquetado en Windows:** Visual Studio Build Tools con la carga de trabajo de C++ (para `byndery-handoff.exe`)

```bash
git clone https://github.com/thd2020/byndery.git
cd byndery
npm ci && npm run icons
npm run dev
```

Pruebas, comprobaciones y empaquetado local:

```bash
npm run typecheck
npm run build && npm run icons
npm test
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run package
```

## Documentación

- [`CHANGELOG.md`](CHANGELOG.md) — Historial de versiones y notas detalladas de cada lanzamiento
- [`docs/RELEASE.md`](docs/RELEASE.md) — Instaladores, integración con el Terminal predeterminado de Windows 11, actualizaciones automáticas y publicación
- [`docs/design.md`](docs/design.md) — Arquitectura, decisiones de diseño y hoja de ruta
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — Licencias de terceros principales y opcionales
- [`TRADEMARKS.md`](TRADEMARKS.md) — Normas de uso de nombres y logotipos

## Licencia

El código fuente de Byndery está disponible bajo la [Licencia MIT](LICENSE). Los nombres y logotipos de **Byndery** y **Holarky** están cubiertos por [`TRADEMARKS.md`](TRADEMARKS.md); las bibliotecas de terceros, fuentes y extensiones opcionales conservan sus propias licencias en [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Debate de la comunidad en [LINUX DO](https://linux.do/).
