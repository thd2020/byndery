/**
 * Shared BynderyOfficeBridge (postMessage v1) contract.
 * Kept 1:1 with src/shared/office-bridge.ts (isolated inside this pack so the
 * pack has zero compile-time imports from Byndery core).
 */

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

export const BRIDGED_HOST_CHORDS: ReadonlySet<BridgedHostChord> = new Set<BridgedHostChord>([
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
  'Mod+Shift+3'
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

export type OfficeGuestMessage = OfficeBridgeEnvelope &
  (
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

export function isBridgeEnvelope(data: unknown): data is OfficeBridgeEnvelope & { type: string } {
  if (!data || typeof data !== 'object') return false
  const candidate = data as Record<string, unknown>
  return (
    candidate.protocol === OFFICE_BRIDGE_PROTOCOL &&
    candidate.v === OFFICE_BRIDGE_VERSION &&
    typeof candidate.sessionId === 'string' &&
    typeof candidate.type === 'string'
  )
}
