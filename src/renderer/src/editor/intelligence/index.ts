// Unified Reconfigurable Language Intelligence Bundle for CodeMirror 6 Modes.
//
// Wires Scope & Symbol Engine, Expanded Semantic Lint + Quick Fixes, Pretty Diagnostic /
// Variable / Definition Hover Cards, 4-Stage F12 / Ctrl+Click Navigation, Inline Peek,
// Read/Write Highlights, F2 Inline Rename, Error Lens, Lightbulb, Signature Help,
// Inlay Hints, Color Swatches + 2D Picker, Reference CodeLens, Breadcrumbs & Sticky Scroll.

import { forceLinting, lintGutter, linter, nextDiagnostic, type Diagnostic } from '@codemirror/lint'
import { Compartment, type Extension, type StateEffect } from '@codemirror/state'
import { ViewPlugin, tooltips, type EditorView } from '@codemirror/view'
import type { EditorSettings } from '../../../../shared/settings'
import { api } from '../../bridge'
import '../code-lint.css'
import { runStandardLint } from '../lint'
import {
  getLspServerForPath,
  isLspActiveForPath,
  requestLspDefinition,
  requestLspHover,
  requestLspReferences,
  requestLspRename,
  requestLspSignatureHelp
} from '../lsp-client'
import { intelligenceHoverExtension } from './hover-cards'
import {
  closeActiveInlineUxPopovers,
  codeLensExtension,
  colorSwatchesExtension,
  errorLensExtension,
  headerChromeExtension,
  inlayHintsExtension,
  lightbulbExtension,
  openQuickFixMenu,
  signatureHelpExtension,
  type InlineUxOptions
} from './inline-ux'
import './intelligence.css'
import {
  closeActiveRenamePopover,
  goToDefinitionAt,
  navigationAndPeekExtension,
  openInlineRenameAt,
  openPeekAt,
  type ExtendedIntelligenceBridge,
  type NavigationContextOptions
} from './navigation-peek'
import {
  lintMarkdownBrokenFileLinksAsync,
  semanticDecorationsExtension
} from './semantic-lint'

export type IntelligenceModeKind =
  | 'code'
  | 'markdown'
  | 'vector-diagram'
  | 'delimited'
  | 'notebook-cell'

export interface LanguageIntelligenceConfig {
  modeKind: IntelligenceModeKind
  getPath: () => string
  getLanguageId: () => string
  getRoot: () => string
  getSettings: () => EditorSettings
  isDark: () => boolean
  openFile?: (path: string, opts?: { line?: number; col?: number; pin?: boolean }) => Promise<void>
  openExternal?: (url: string) => void
  notify?: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
  /**
   * Set false when the host mode runs its own merged linter (e.g. `code.ts` combining
   * `runStandardLint` + `lspDiagnosticsToCodeMirror` + status bar counters).
   * Defaults to `true` for standalone CodeMirror views (`markdown`, `vector-diagram`, `delimited`, `notebook-cell`).
   */
  manageLinter?: boolean
  /**
   * Optional gate to disable source-level visual decorations when a mode switches
   * into a hidden-syntax WYSIWYG view (e.g. Markdown `'visual'` mode vs `'source'`/`'split'`).
   */
  isActive?: () => boolean
}

export interface LanguageIntelligenceController {
  /** Drop into `EditorState.create({ extensions: [..., intelligence.extension] })` */
  readonly extension: Extension
  /** Returns a `StateEffect` to batch inside an existing `view.dispatch({ effects })` */
  reconfigureEffect(): StateEffect<unknown>
  /** Immediately reconfigures the mounted `EditorView` when settings or mode view change */
  reconfigure(view: EditorView | null): void
  /** Programmatic triggers for command palette / toolbar integration */
  goToDefinition(view: EditorView): Promise<boolean>
  peekDefinition(view: EditorView): Promise<boolean>
  peekReferences(view: EditorView): Promise<boolean>
  renameSymbol(view: EditorView): boolean
  quickFix(view: EditorView): boolean
  nextProblem(view: EditorView): boolean
}

function createRuntimeBridge(): ExtendedIntelligenceBridge {
  return {
    platform: api?.platform,
    onMouseNav:
      typeof api?.win?.onMouseNav === 'function'
        ? (cb) => api.win.onMouseNav!(cb)
        : undefined,
    clipboard: {
      write: (text: string) => {
        try {
          api?.clipboard?.write(text)
        } catch {
          // Ignore in headless environments
        }
      }
    },
    fs: {
      read: (path: string) => api.fs.read(path),
      write: (path: string, text: string) => api.fs.write(path, text)
    },
    lsp: {
      isActive: (path: string) => isLspActiveForPath(path),
      getServerInfo: (path: string) => {
        const info = getLspServerForPath(path)
        return info ? { label: info.label, command: info.command } : null
      },
      hover: (path: string, line1: number, col1: number) => requestLspHover(path, line1, col1),
      definition: (path: string, line1: number, col1: number) => requestLspDefinition(path, line1, col1),
      references: (path: string, line1: number, col1: number) => requestLspReferences(path, line1, col1),
      signatureHelp: (path: string, line1: number, col1: number) =>
        requestLspSignatureHelp(path, line1, col1),
      rename: (path: string, line1: number, col1: number, newName: string) =>
        requestLspRename(path, line1, col1, newName)
    },
    symbols: {
      lookupDefinitions: (root, symbol, fromPath, limit) =>
        typeof api?.symbols?.lookupDefinitions === 'function'
          ? api.symbols.lookupDefinitions(root, symbol, fromPath, limit)
          : Promise.resolve([]),
      findReferences: (root, symbol, limit) =>
        typeof api?.symbols?.findReferences === 'function'
          ? api.symbols.findReferences(root, symbol, limit)
          : Promise.resolve([]),
      resolveImport: (root, fromPath, specifier) =>
        typeof api?.symbols?.resolveImport === 'function'
          ? api.symbols.resolveImport(root, fromPath, specifier)
          : Promise.resolve(null),
      lookupExternal: (root, languageId, module, symbol, fromPath) =>
        typeof api?.symbols?.lookupExternal === 'function'
          ? api.symbols.lookupExternal(root, languageId, module, symbol, fromPath)
          : Promise.resolve(null)
    }
  }
}

export function createLanguageIntelligence(
  cfg: LanguageIntelligenceConfig
): LanguageIntelligenceController {
  const slot = new Compartment()
  const bridge = createRuntimeBridge()
  const isCompactCell = cfg.modeKind === 'notebook-cell'
  const isDelimited = cfg.modeKind === 'delimited'
  const manageLinter = cfg.manageLinter ?? cfg.modeKind !== 'code'

  const navOpts: NavigationContextOptions = {
    getPath: cfg.getPath,
    getLanguageId: cfg.getLanguageId,
    getRoot: cfg.getRoot,
    lspEnabled: () => cfg.modeKind !== 'notebook-cell' && cfg.getSettings().lspEnabled,
    openFile: cfg.openFile,
    openExternal: cfg.openExternal,
    notify: cfg.notify,
    bridge
  }

  const uxOpts: InlineUxOptions = {
    ...navOpts,
    getSettings: cfg.getSettings,
    isDark: cfg.isDark,
    compactCell: isCompactCell || isDelimited
  }

  function buildActiveExtensions(): Extension {
    if (cfg.isActive && !cfg.isActive()) {
      return []
    }
    const settings = cfg.getSettings()
    const exts: Extension[] = []

    // 0. Mount tooltips on document.body clamped to viewport so hover & signature cards never clip or stretch editor
    if (typeof document !== 'undefined' && document.body) {
      exts.push(
        tooltips({
          parent: document.body,
          tooltipSpace: () => ({
            top: 12,
            left: 12,
            bottom: Math.max(120, window.innerHeight - 12),
            right: Math.max(240, window.innerWidth - 12)
          })
        })
      )
    }

    // 1. Optional standalone linter (for Markdown, SVG/Diagram, CSV/TSV, Notebook cells)
    if (manageLinter && settings.lintEnabled) {
      exts.push(
        linter(
          async (view): Promise<readonly Diagnostic[]> => {
            const path = cfg.getPath()
            const langId = cfg.getLanguageId()
            const base = runStandardLint(view.state, path, langId)
            if (cfg.modeKind === 'markdown') {
              const brokenLinks = await lintMarkdownBrokenFileLinksAsync(
                view.state,
                path,
                cfg.getRoot(),
                bridge
              )
              if (brokenLinks.length > 0) {
                return [...base, ...brokenLinks].sort((a, b) => a.from - b.from || a.to - b.to)
              }
            }
            return base
          },
          {
            delay: settings.lintOnType ? 420 : 1100,
            // Suppress default plain tooltip because `intelligenceHoverExtension` renders Pretty Diagnostic Cards!
            tooltipFilter: () => []
          }
        )
      )
      if (!isCompactCell) {
        exts.push(lintGutter())
      }
    }

    // 2. Unnecessary (`opacity: 0.55`) & `@deprecated` (`line-through`) identifier decorations
    exts.push(semanticDecorationsExtension())

    // 3. Pretty Diagnostic + Variable + Definition Hover Cards
    exts.push(intelligenceHoverExtension(navOpts))

    // 4. Ctrl+Click, 4-Stage F12 Go-to-Definition, Alt+F12 / Shift+F12 Peek, Read/Write Highlight & F2 Rename
    exts.push(
      navigationAndPeekExtension(navOpts, {
        enablePeek: !isCompactCell,
        enableHighlight: !isDelimited,
        enableRename: !isDelimited
      })
    )

    // 5. Error Lens (`inlineDiagnostics`) & `Mod+.` Lightbulb Quick Fix Menu
    exts.push(errorLensExtension(uxOpts), lightbulbExtension(navOpts))

    // 6. Signature Help (`Mod+Shift+Space` & `(` / `,`)
    if (!isDelimited && cfg.modeKind !== 'markdown') {
      exts.push(signatureHelpExtension(navOpts))
    }

    // 7. Viewport Inlay Hints (`inlayHints`)
    if (!isDelimited && cfg.modeKind !== 'markdown' && cfg.modeKind !== 'vector-diagram') {
      exts.push(inlayHintsExtension(uxOpts))
    }

    // 8. Inline Color Swatches + 2D Interactive Color Picker (`colorDecorators`)
    exts.push(colorSwatchesExtension(uxOpts))

    // 9. Reference CodeLens (`codeLens`)
    if (!isCompactCell && !isDelimited && cfg.modeKind !== 'markdown') {
      exts.push(codeLensExtension(uxOpts))
    }

    // 10. Interactive Symbol Breadcrumbs & Sticky Scope Header (`breadcrumbs`, `stickyScroll`)
    if (!isCompactCell && !isDelimited) {
      exts.push(headerChromeExtension(uxOpts))
    }

    // 11. Tear down any floating body popovers when the EditorView unmounts or switches tabs
    exts.push(
      ViewPlugin.fromClass(
        class {
          destroy(): void {
            closeActiveRenamePopover()
            closeActiveInlineUxPopovers()
          }
        }
      )
    )

    return exts
  }

  return {
    extension: slot.of(buildActiveExtensions()),

    reconfigureEffect(): StateEffect<unknown> {
      return slot.reconfigure(buildActiveExtensions())
    },

    reconfigure(view: EditorView | null): void {
      if (!view) return
      view.dispatch({ effects: slot.reconfigure(buildActiveExtensions()) })
      if (manageLinter && cfg.getSettings().lintEnabled && (!cfg.isActive || cfg.isActive())) {
        forceLinting(view)
      }
    },

    goToDefinition(view: EditorView): Promise<boolean> {
      return goToDefinitionAt(view, view.state.selection.main.head, navOpts)
    },

    peekDefinition(view: EditorView): Promise<boolean> {
      return openPeekAt(view, view.state.selection.main.head, 'definition', navOpts)
    },

    peekReferences(view: EditorView): Promise<boolean> {
      return openPeekAt(view, view.state.selection.main.head, 'references', navOpts)
    },

    renameSymbol(view: EditorView): boolean {
      return openInlineRenameAt(view, view.state.selection.main.head, navOpts)
    },

    quickFix(view: EditorView): boolean {
      return openQuickFixMenu(view, navOpts)
    },

    nextProblem(view: EditorView): boolean {
      return nextDiagnostic(view)
    }
  }
}
