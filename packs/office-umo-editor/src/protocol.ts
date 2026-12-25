// Exact mirror of BynderyOfficeBridge v1 protocol (`src/shared/office-bridge.ts`).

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

export type OfficeLoadPayload =
  | { format: 'bytes'; ext: string; buffer: ArrayBuffer }
  | { format: 'univer-json'; ext: string; workbook: unknown }
  | { format: 'html'; ext: string; html: string; title?: string }
  | { format: 'legacy-slides'; ext: string; payload: unknown }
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

export type OfficeHostMessage = OfficeBridgeEnvelope &
  (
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
        commandId:
          | 'find'
          | 'undo'
          | 'redo'
          | 'zoom-in'
          | 'zoom-out'
          | 'zoom-reset'
          | 'present'
          | 'print'
          | 'goto'
          | string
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

export type OfficeGuestPayload =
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

export type OfficeGuestMessage = OfficeBridgeEnvelope & OfficeGuestPayload

export function isOfficeBridgeEnvelope(data: unknown): data is OfficeBridgeEnvelope {
  if (!data || typeof data !== 'object') return false
  const rec = data as Record<string, unknown>
  return (
    rec.protocol === OFFICE_BRIDGE_PROTOCOL &&
    rec.v === OFFICE_BRIDGE_VERSION &&
    typeof rec.sessionId === 'string' &&
    typeof rec.type === 'string'
  )
}

const IS_MAC =
  typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/i.test(navigator.platform || '')

/**
 * Computes canonical Byndery shortcut chords matching `src/renderer/src/keymap.ts`
 * `chordOf()` notation. Returns null while IME composition is active.
 */
export function chordFromKeyboardEvent(e: KeyboardEvent): BridgedHostChord | null {
  if (e.isComposing || e.keyCode === 229) return null

  const mod = IS_MAC ? e.metaKey : e.ctrlKey
  const ctrlOnly = e.ctrlKey && !e.metaKey && !e.altKey

  if (e.code === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    return 'F1'
  }

  if (e.code === 'Tab' && ctrlOnly) {
    return e.shiftKey ? 'Ctrl+Shift+Tab' : 'Ctrl+Tab'
  }

  if (!mod || e.altKey) return null
  // Prevent accidental dual-modifier triggers on macOS when Ctrl is also held
  if (IS_MAC && e.ctrlKey) return null

  switch (e.code) {
    case 'KeyS':
      return e.shiftKey ? 'Mod+Shift+S' : 'Mod+S'
    case 'KeyW':
      return !e.shiftKey ? 'Mod+W' : null
    case 'KeyL':
      return !e.shiftKey ? 'Mod+L' : null
    case 'KeyP':
      return !e.shiftKey ? 'Mod+P' : null
    case 'Digit1':
      return e.shiftKey ? 'Mod+Shift+1' : null
    case 'Digit2':
      return e.shiftKey ? 'Mod+Shift+2' : null
    case 'Digit3':
      return e.shiftKey ? 'Mod+Shift+3' : null
    default:
      return null
  }
}
