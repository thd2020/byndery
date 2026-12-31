// Editor Mode Registry contract.
//
// Hosts Markdown WYSIWYG, Office Suite (Workbook/CSV, Document, Presentation, PDF),
// CodeMirror 6 Source Code (with built-in lint + LSP), Diff Review, and in-place
// binary/media/structured preview modes under one priority-ordered registry contract.

import type { DetectedFileKind, FileProbe } from '../../../shared/api'
import type { EditorSettings } from '../../../shared/settings'

export type FileKind = 'text' | 'binary'

export interface ModeCommand {
  id: string
  label: string
  category?: string
  shortcut?: string
  run: () => void
}

export interface EditorDocument {
  path: string
  untitled?: string
  kind: FileKind
  /** Canonical LF-normalized text in memory; null for binary modes. */
  text: string | null
  savedText: string | null
  /** Raw file bytes in memory for binary modes; null/undefined for text modes. */
  bytes?: Uint8Array | null
  /** Monotonic revision counter bumped on load, save, and external reload for binary modes. */
  binaryRev?: number
  size?: number
  /** Detected text encoding (e.g. 'utf-8', 'utf-16le', 'utf-16be', 'gb18030'). */
  encoding?: string
  bom: boolean
  eol: '\n' | '\r\n' | '\r'
  mtime: number
  mime?: string
  detectedKind?: DetectedFileKind
  probe?: FileProbe | null
  /** Active MS Office / LibreOffice lock owner (`~$filename` / `.~lock.*#`) if detected. */
  lockedBy?: string | null
  /** True when another process currently holds an exclusive OS write lock on the file. */
  writeLocked?: boolean
  conflict?: string
  /** Populated when a binary file changed on disk while the tab has unsaved edits. */
  binaryConflict?: { mtime: number; size: number }
  unreadable?: 'binary' | 'too-large' | 'missing' | 'permission' | 'directory' | 'error'
  /** Optional diff payload when opened in diff mode. */
  diff?: {
    tabName: string
    originalText: string
    proposedText: string
    source: 'claude' | 'mcp' | 'cli' | 'git' | 'session' | 'conflict'
    filePath: string
    editable: boolean
    staged?: boolean
    gitRoot?: string
    gitRelPath?: string
    leftLabel?: string
    rightLabel?: string
  }
}

export interface ModeChromeSlots {
  /** Compact mode controls placed on the right side of the editor tab bar. */
  toolbar: HTMLElement
  /** Collapsible right rail inside the editor (e.g. Outline, Sheets, Slides, Pages, EXIF, SQLite schema). */
  rail: HTMLElement
  /** Compact bottom editor status strip (diagnostics, stats, aggregations, cursor/cell/page, mode). */
  status: HTMLElement
}

export interface SelectionRangeInfo {
  startLine: number
  endLine: number
  startCol: number
  endCol: number
  text: string
  isEmpty: boolean
}

export interface ModeHostContext {
  doc: EditorDocument
  root: () => string
  settings: () => EditorSettings
  isDark: () => boolean
  openFile: (path: string, opts?: { line?: number; col?: number; pin?: boolean }) => Promise<void>
  openExternal: (url: string) => void
  saveAsset: (bytes: Uint8Array, suggestedName: string) => Promise<string | null>
  exportHtml: (suggestedName: string, html: string) => Promise<string | null>
  exportBytes: (
    suggestedName: string,
    bytes: Uint8Array,
    filters?: { name: string; extensions: string[] }[]
  ) => Promise<string | null>
  requestSave: (opts?: { saveAs?: boolean; suggestedPath?: string }) => Promise<void>
  sendSelection?: () => void
  notify: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
  onDirtyChange: (dirty: boolean) => void
  onSelectionChange: () => void
  onCommandsChange: () => void
  /** For diff mode: notify host when user accepts or rejects a diff. */
  onDiffResolve?: (decision: 'accept' | 'reject', finalContents?: string) => void
  /** Optional callback to refresh Git state after in-diff hunk staging/unstaging. */
  onGitMutated?: () => void
}

export interface EditorModeInstance {
  readonly modeId: string
  /** True for non-editable preview/inspector modes so host never writes or marks dirty. */
  readonly readOnly?: boolean
  /** True for stateful modes (e.g. iframe Office editors) kept mounted & hidden across tab switches. */
  readonly keepAlive?: boolean
  mount(host: HTMLElement, slots: ModeChromeSlots): void
  unmount(): void
  /** Called instead of unmount() when switching away from a keepAlive tab. */
  deactivate?(): void
  /** Called instead of mount() when switching back to an already-mounted keepAlive tab. */
  reactivate?(slots: ModeChromeSlots): void
  stashState(): unknown
  restoreState(state: unknown): void
  getText(): string
  applyExternalChange(text: string, opts?: { flash?: boolean }): void
  /** Called by host when a binary/preview file changes on disk. */
  reloadExternal?(doc: EditorDocument): void
  markSaved(text: string): void
  /** For binary modes (`doc.kind === 'binary'`): serialize current state to raw file bytes. */
  serializeBytes?(targetExt?: string): Promise<Uint8Array> | Uint8Array
  /** Optional direct-to-disk save hook (e.g. Univer surgical .xlsx patch via Rust IPC).
   *  Return null to fall back to `serializeBytes` + `api.fs.writeBytes`. */
  saveToPath?(
    targetPath: string,
    targetExt: string
  ): Promise<{ mtime: number; size: number; bytes?: Uint8Array; sig?: string } | null>
  /** Optional target extension when saving a legacy read-only format (e.g. `doc` -> `docx`, `xls` -> `xlsx`, `ppt` -> `pptx`). */
  preferredSaveExtension?(): string | null
  /** Optional engine-aware Save As dialog file filters (overrides host extension defaults). */
  saveFilters?(): { name: string; extensions: string[] }[] | undefined
  /** For binary modes: reload when the file changes on disk while clean (preserving active sheet/slide/page). */
  applyExternalBytes?(bytes: Uint8Array, opts?: { flash?: boolean }): Promise<void> | void
  /** Optional semantic agent reference for Ctrl+L (e.g. `@sales.xlsx#Q4!B2:F18`, `@deck.pptx#slide4`). */
  getAgentReference?(relPath: string): string | null
  focus(): void
  goto(line: number, col?: number): void
  getSelectionRange(): SelectionRangeInfo | null
  getCommands(): ModeCommand[]
  configure(settings: EditorSettings, dark: boolean): void
  /** Optional hook for editor-scoped shortcuts like Ctrl+E (toggle visual/source). */
  handleAction?(actionId: string): boolean
  /** Optional hook called when the UI locale changes live so chrome refreshes without losing edits. */
  refreshLocale?(): void
  dispose(): void
}

export interface EditorModeContribution {
  id: string
  label: string
  /** Optional dynamic localized label resolver (overrides static `label` when present). */
  getLabel?(): string
  kind: FileKind | 'any'
  priority: number
  matches(path: string, ext: string, doc?: EditorDocument): boolean
  /** Refines whether a specific matched file uses text or binary host I/O (e.g. `.csv` vs `.xlsx`). */
  fileKindFor?(path: string, ext: string, doc?: EditorDocument): FileKind
  load(): Promise<(ctx: ModeHostContext) => EditorModeInstance>
}

export class EditorModeRegistry {
  private modes = new Map<string, EditorModeContribution>()

  register(mode: EditorModeContribution): void {
    this.modes.set(mode.id, mode)
  }

  get(id: string): EditorModeContribution | undefined {
    return this.modes.get(id)
  }

  list(): EditorModeContribution[] {
    return [...this.modes.values()].sort((a, b) => b.priority - a.priority)
  }

  resolve(path: string, doc?: EditorDocument): EditorModeContribution {
    const ext = extensionOf(path)
    const sorted = this.list()
    for (const m of sorted) {
      const mKind = m.fileKindFor ? m.fileKindFor(path, ext, doc) : m.kind
      if (doc?.kind === 'binary' && mKind === 'text') continue
      if (doc?.kind === 'text' && mKind === 'binary') continue
      if (m.matches(path, ext, doc)) return m
    }
    const fallback = doc?.kind === 'binary' ? this.modes.get('hex-preview') : this.modes.get('code')
    if (fallback) return fallback
    const code = this.modes.get('code')
    if (!code) throw new Error('No fallback editor mode registered')
    return code
  }

  resolveFileKind(mode: EditorModeContribution, path: string, doc?: EditorDocument): FileKind {
    const ext = extensionOf(path)
    if (mode.fileKindFor) return mode.fileKindFor(path, ext, doc)
    if (mode.kind === 'any') return doc?.kind ?? (doc?.probe && !doc.probe.isText ? 'binary' : 'text')
    return mode.kind
  }

  compatibleModes(path: string, doc?: EditorDocument): EditorModeContribution[] {
    const ext = extensionOf(path)
    const primary = this.resolve(path, doc)
    const kind = doc?.kind ?? this.resolveFileKind(primary, path, doc)
    const allowTextFallback =
      kind === 'binary' &&
      (!!doc?.probe?.isText ||
        (typeof doc?.probe?.metadata?.encoding === 'string' && doc.probe.metadata.encoding.length > 0))
    return this.list().filter((m) => {
      const mKind = m.fileKindFor ? m.fileKindFor(path, ext, doc) : m.kind
      if (kind === 'binary' && mKind === 'text' && !allowTextFallback) return false
      if (kind === 'text' && mKind === 'binary') return false
      return m.matches(path, ext, doc)
    })
  }
}

export function modeDisplayLabel(mode: EditorModeContribution): string {
  return mode.getLabel ? mode.getLabel() : mode.label
}

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export interface TabDirtyStateInput {
  closed: boolean
  readOnly: boolean
  kind: FileKind
  dirty: boolean
  preview: boolean
}

export interface TabDirtyTransition {
  ignored: boolean
  dirty: boolean
  changed: boolean
  shouldPin: boolean
}

/**
 * Pure dirty-state transition shared by `EditorArea.onDirtyChange` and unit tests.
 * Editable binary modes (`readOnly === false`, e.g. Office extensions & PDF studio)
 * MUST track dirty state, auto-pin preview tabs, and prompt on close/conflict.
 */
export function resolveTabDirtyChange(
  state: TabDirtyStateInput,
  nextDirty: boolean
): TabDirtyTransition {
  if (state.closed || state.readOnly) {
    return { ignored: true, dirty: state.dirty, changed: false, shouldPin: false }
  }
  return {
    ignored: false,
    dirty: nextDirty,
    changed: state.dirty !== nextDirty,
    shouldPin: nextDirty && state.preview
  }
}
