// Editor Mode Registry contract.
//
// Hosts Markdown WYSIWYG, CodeMirror 6 Source Code (with built-in lint + LSP),
// Diff Review, and in-place binary/media/structured preview modes under one
// priority-ordered registry contract.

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
  bom: boolean
  eol: '\n' | '\r\n' | '\r'
  mtime: number
  size?: number
  mime?: string
  detectedKind?: DetectedFileKind
  probe?: FileProbe | null
  conflict?: string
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
  /** Collapsible right rail inside the editor (e.g. Outline, EXIF, SQLite schema). */
  rail: HTMLElement
  /** Compact bottom editor status strip (diagnostics, cursor, dimensions, mode). */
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
  mount(host: HTMLElement, slots: ModeChromeSlots): void
  unmount(): void
  stashState(): unknown
  restoreState(state: unknown): void
  getText(): string
  applyExternalChange(text: string, opts?: { flash?: boolean }): void
  /** Called by host when a binary/preview file changes on disk. */
  reloadExternal?(doc: EditorDocument): void
  markSaved(text: string): void
  focus(): void
  goto(line: number, col?: number): void
  getSelectionRange(): SelectionRangeInfo | null
  getCommands(): ModeCommand[]
  configure(settings: EditorSettings, dark: boolean): void
  /** Optional hook for editor-scoped shortcuts like Ctrl+E (toggle visual/source). */
  handleAction?(actionId: string): boolean
  dispose(): void
}

export interface EditorModeContribution {
  id: string
  label: string
  kind: FileKind | 'any'
  priority: number
  matches(path: string, ext: string, doc?: EditorDocument): boolean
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
      if (doc?.kind === 'binary' && m.kind === 'text') continue
      if (doc?.kind === 'text' && m.kind === 'binary') continue
      if (m.matches(path, ext, doc)) return m
    }
    const fallback = doc?.kind === 'binary' ? this.modes.get('hex-preview') : this.modes.get('code')
    if (fallback) return fallback
    const code = this.modes.get('code')
    if (!code) throw new Error('No fallback editor mode registered')
    return code
  }

  compatibleModes(path: string, doc?: EditorDocument): EditorModeContribution[] {
    const ext = extensionOf(path)
    return this.list().filter((m) => {
      if (doc?.kind === 'binary' && m.kind === 'text') return false
      if (doc?.kind === 'text' && m.kind === 'binary') return false
      return m.matches(path, ext, doc)
    })
  }
}

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}
