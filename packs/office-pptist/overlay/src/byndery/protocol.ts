// Shared BynderyOfficeBridge (postMessage v1) protocol contract for the
// standalone `office-pptist` optional extension pack.

export const OFFICE_BRIDGE_PROTOCOL = 'byndery-office-bridge' as const
export const OFFICE_BRIDGE_VERSION = 1 as const

export type OfficeEngineId = 'univer-sheets' | 'umo-editor' | 'pptist'

export interface OfficeBridgeEnvelope {
  protocol: typeof OFFICE_BRIDGE_PROTOCOL
  v: typeof OFFICE_BRIDGE_VERSION
  sessionId: string
}

export interface OfficeFileDescriptor {
  name: string
  ext: string
  size: number
  readOnly: boolean
  preferredSaveExt?: string
}

export interface OfficeThemePayload {
  dark: boolean
  fontFamily?: string
  fontSize?: number
  tokens: {
    bg: string
    surface: string
    surface2: string
    border: string
    text: string
    muted: string
    accent: string
  }
}

export interface LegacyPptSlide {
  title: string
  bullets: string[]
  notes: string
  imageDataUrl?: string
}

export interface LegacyPptPayload {
  widthPt: number
  heightPt: number
  slides: LegacyPptSlide[]
  warnings: string[]
}

export type OfficeLoadPayload =
  | { format: 'bytes'; ext: string; buffer: ArrayBuffer }
  | { format: 'univer-json'; ext: string; workbook: unknown }
  | { format: 'html'; ext: string; html: string; title?: string }
  | { format: 'legacy-slides'; ext: string; payload: LegacyPptPayload }
  | { format: 'url'; ext: string; url: string }

export type OfficeSavePayload =
  | { format: 'bytes'; ext: string; buffer: ArrayBuffer }
  | { format: 'univer-json'; ext: string; workbook: unknown }
  | { format: 'html'; ext: string; html: string; markdown?: string }

export interface OfficeSelectionInfo {
  kind: 'sheet-range' | 'doc-selection' | 'slide-selection'
  anchor: string
  label: string
  text: string
  startLine?: number
  endLine?: number
}

export interface OfficeEngineCapabilities {
  canEdit: boolean
  canExportPdf?: boolean
  canPresent?: boolean
  darkDocumentToggle?: boolean
  supportedSaveExts: string[]
}

export type BridgedHostChord =
  | 'Mod+S'
  | 'Mod+Shift+S'
  | 'Mod+W'
  | 'Mod+L'
  | 'Mod+P'
  | 'F1'
  | 'Ctrl+Tab'
  | 'Ctrl+Shift+Tab'
  | 'Mod+Shift+1'
  | 'Mod+Shift+2'
  | 'Mod+Shift+3'

export const BRIDGED_HOST_CHORDS = new Set<BridgedHostChord>([
  'Mod+S',
  'Mod+Shift+S',
  'Mod+W',
  'Mod+L',
  'Mod+P',
  'F1',
  'Ctrl+Tab',
  'Ctrl+Shift+Tab',
  'Mod+Shift+1',
  'Mod+Shift+2',
  'Mod+Shift+3',
])

export interface OfficeDocumentMeta {
  pageCount?: number
  slideCount?: number
  sheetNames?: string[]
  warnings?: string[]
}

export type OfficeHostMessage = OfficeBridgeEnvelope & (
  | {
      type: 'init'
      reqId: string
      file: OfficeFileDescriptor
      payload: OfficeLoadPayload
      theme: OfficeThemePayload
      locale: string
      viewState?: unknown
    }
  | {
      type: 'reload'
      reqId: string
      file: OfficeFileDescriptor
      payload: OfficeLoadPayload
      flash?: boolean
    }
  | {
      type: 'request-save'
      reqId: string
      targetExt: string
      saveAs?: boolean
    }
  | {
      type: 'mark-saved'
    }
  | {
      type: 'theme'
      theme: OfficeThemePayload
    }
  | {
      type: 'command'
      commandId: 'find' | 'undo' | 'redo' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'present' | 'print' | 'goto' | string
      args?: unknown
    }
  | {
      type: 'focus'
    }
  | {
      type: 'dispose'
      reqId: string
    }
)

export type OfficeGuestMessage = OfficeBridgeEnvelope & (
  | {
      type: 'ready'
      engineId: OfficeEngineId
      engineVersion: string
      capabilities: OfficeEngineCapabilities
    }
  | {
      type: 'loaded'
      reqId: string
      ok: true
      meta?: OfficeDocumentMeta
    }
  | {
      type: 'loaded'
      reqId: string
      ok: false
      error: string
    }
  | {
      type: 'dirty'
      dirty: boolean
    }
  | {
      type: 'save-result'
      reqId: string
      ok: true
      payload: OfficeSavePayload
    }
  | {
      type: 'save-result'
      reqId: string
      ok: false
      error: string
    }
  | {
      type: 'selection'
      selection: OfficeSelectionInfo | null
    }
  | {
      type: 'view-state'
      state: unknown
    }
  | {
      type: 'shortcut'
      chord: BridgedHostChord
    }
  | {
      type: 'focus'
    }
  | {
      type: 'notify'
      level: 'info' | 'success' | 'warn' | 'error'
      message: string
    }
  | {
      type: 'open-external'
      url: string
    }
  | {
      type: 'request-export'
      suggestedName: string
      ext: string
      buffer: ArrayBuffer
    }
  | {
      type: 'disposed'
      reqId: string
    }
)

export function isBridgeMessage(data: unknown): data is OfficeBridgeEnvelope & { type: string } {
  if (!data || typeof data !== 'object') return false
  const msg = data as Record<string, unknown>
  return (
    msg.protocol === OFFICE_BRIDGE_PROTOCOL &&
    msg.v === OFFICE_BRIDGE_VERSION &&
    typeof msg.sessionId === 'string' &&
    typeof msg.type === 'string'
  )
}

const isMacPlatform =
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

function physicalKeyName(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit\d$/.test(code)) return code.slice(5)
  if (/^Numpad\d$/.test(code)) return code.slice(6)
  if (/^F\d{1,2}$/.test(code)) return code
  if (code === 'Tab') return 'Tab'
  return null
}

/**
 * Computes a canonical Byndery chord matching `src/renderer/src/keymap.ts`
 * `chordOf()`, returning null during IME composition or for non-bridged keys.
 */
export function matchBridgedHostChord(e: KeyboardEvent): BridgedHostChord | null {
  if (e.isComposing || e.keyCode === 229) return null
  if (!isMacPlatform && e.metaKey) return null
  const key = physicalKeyName(e.code)
  if (!key) return null

  const parts: string[] = []
  if (isMacPlatform ? e.metaKey : e.ctrlKey) parts.push('Mod')
  if (isMacPlatform && e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(key)
  const chord = parts.join('+')

  // Handle Ctrl+Tab / Ctrl+Shift+Tab uniformly on Windows/Linux (where Ctrl -> Mod)
  // and macOS (where Ctrl -> Ctrl).
  if (!isMacPlatform && chord === 'Mod+Tab') return 'Ctrl+Tab'
  if (!isMacPlatform && chord === 'Mod+Shift+Tab') return 'Ctrl+Shift+Tab'

  return BRIDGED_HOST_CHORDS.has(chord as BridgedHostChord) ? (chord as BridgedHostChord) : null
}
