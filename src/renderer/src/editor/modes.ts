// Editor Mode Registry contract.
//
// Markdown WYSIWYG is the flagship first editor mode; CodeMirror 6 Source Code
// is the universal fallback; Diff Review handles Agent Changes, --diff, and
// Claude Code openDiff. Future modes (CSV, JSON visual, Image, PDF) implement
// this same contract without changing the host.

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
  }
}

export interface ModeChromeSlots {
  /** Compact mode controls placed on the right side of the editor tab bar. */
  toolbar: HTMLElement
  /** Collapsible right rail inside the editor (e.g. Markdown Outline). */
  rail: HTMLElement
  /** Compact bottom editor status strip (word count, cursor, EOL, mode). */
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
}

export interface EditorModeInstance {
  readonly modeId: string
  mount(host: HTMLElement, slots: ModeChromeSlots): void
  unmount(): void
  stashState(): unknown
  restoreState(state: unknown): void
  getText(): string
  applyExternalChange(text: string, opts?: { flash?: boolean }): void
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
  kind: FileKind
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
      if (m.matches(path, ext, doc)) return m
    }
    const fallback = this.modes.get('code')
    if (!fallback) throw new Error('No fallback code editor mode registered')
    return fallback
  }

  compatibleModes(path: string, doc?: EditorDocument): EditorModeContribution[] {
    const ext = extensionOf(path)
    return this.list().filter((m) => m.id === 'code' || m.matches(path, ext, doc))
  }
}

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}
