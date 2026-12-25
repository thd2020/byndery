// Shared BynderyOfficeBridge (postMessage v1) protocol contract.
// Used by Byndery's host iframe wrapper (modes/office/office-frame.ts) and all
// optional Office extension packs (office-univer-sheets, office-umo-editor, office-pptist).

export const OFFICE_BRIDGE_PROTOCOL = 'byndery-office-bridge' as const
export const OFFICE_BRIDGE_VERSION = 1 as const

export type OfficeEngineId = 'onlyoffice' | 'univer-sheets' | 'umo-editor' | 'pptist'

export interface OfficeBridgeEnvelope {
  protocol: typeof OFFICE_BRIDGE_PROTOCOL
  v: typeof OFFICE_BRIDGE_VERSION
  sessionId: string
}

export interface OfficeFileDescriptor {
  /** Basename, e.g. "Q4-Plan.xlsx". */
  name: string
  /** Lowercase extension without dot, e.g. "xlsx", "docx", "pptx". */
  ext: string
  /** Byte size on disk. */
  size: number
  /** True for legacy formats requiring Save As or locked files. */
  readOnly: boolean
  /** Optional target extension when saving legacy/macro formats (e.g. "xlsx", "docx", "pptx"). */
  preferredSaveExt?: string
}

export interface OfficeThemePayload {
  dark: boolean
  fontFamily?: string
  fontSize?: number
  /** Byndery host CSS color tokens so iframe chrome blends seamlessly. */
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
  /** Fragment appended after `#` for Ctrl+L, e.g. "Q4!B2:F18", "sec:scope", "slide4". */
  anchor: string
  /** Compact status-bar readout, e.g. "Q4 · B2:F18 (48 cells)" or "Slide 4 / 12". */
  label: string
  /** Plain/TSV selected text for SelectionSnapshot / MCP / Claude Code. */
  text: string
  /** Optional 1-based line numbers for SelectionRangeInfo compatibility. */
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

/** Canonical Byndery chords (matching src/renderer/src/keymap.ts chordOf() notation). */
export const BRIDGED_HOST_CHORDS = [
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
] as const

export type BridgedHostChord = (typeof BRIDGED_HOST_CHORDS)[number]

const BRIDGED_CHORD_SET = new Set<string>(BRIDGED_HOST_CHORDS)

export function isBridgedHostChord(value: unknown): value is BridgedHostChord {
  return typeof value === 'string' && BRIDGED_CHORD_SET.has(value)
}

export interface OfficeDocumentMeta {
  pageCount?: number
  slideCount?: number
  sheetNames?: string[]
  warnings?: string[]
}

// ── Host → Guest ─────────────────────────────────────────────────────────────

export type OfficeHostMessage = OfficeBridgeEnvelope &
  (
    | {
        type: 'init'
        reqId: string
        file: OfficeFileDescriptor
        payload: OfficeLoadPayload
        theme: OfficeThemePayload
        locale: string
        /** Restored from host's synchronous stashState() cache on tab switch. */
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

// ── Guest → Host ─────────────────────────────────────────────────────────────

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
        /** Periodic load/conversion progress heartbeat that updates the loading banner and resets the RPC watchdog. */
        type: 'load-progress'
        reqId: string
        stage: string
        percent?: number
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
        /** Emitted (debounced) so host's synchronous stashState() always has fresh state. */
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
        /** Routes in-editor Export (PDF/PNG/MD/HTML) to Byndery's native Save dialog. */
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

// ── Runtime Helpers & Validation ─────────────────────────────────────────────

export function isOfficeBridgeEnvelope(data: unknown): data is OfficeBridgeEnvelope & { type: string } {
  if (!data || typeof data !== 'object') return false
  const rec = data as Record<string, unknown>
  return (
    rec.protocol === OFFICE_BRIDGE_PROTOCOL &&
    rec.v === OFFICE_BRIDGE_VERSION &&
    typeof rec.sessionId === 'string' &&
    rec.sessionId.length > 0 &&
    typeof rec.type === 'string'
  )
}

export function isValidGuestMessage(
  data: unknown,
  expectedSessionId: string
): data is OfficeGuestMessage {
  return isOfficeBridgeEnvelope(data) && data.sessionId === expectedSessionId
}

export function createOfficeSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Appends `hostOrigin` and `sessionId` in the URL `#hash` so they stay out of
 * loopback HTTP request logs while remaining readable by the guest page.
 */
export function buildOfficeIframeUrl(
  baseUrl: string,
  hostOrigin: string,
  sessionId: string
): string {
  const cleanBase = baseUrl.split('#')[0]
  return `${cleanBase}#hostOrigin=${encodeURIComponent(hostOrigin)}&sessionId=${encodeURIComponent(sessionId)}`
}

export function parseOfficeIframeHash(hash: string): { hostOrigin: string; sessionId: string } | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (!raw) return null
  const params = new URLSearchParams(raw)
  const hostOrigin = params.get('hostOrigin') ?? ''
  const sessionId = params.get('sessionId') ?? ''
  if (!sessionId) return null
  return { hostOrigin, sessionId }
}

/** Collects transferable ArrayBuffers from an outgoing bridge payload. */
export function extractTransferables(payload: OfficeLoadPayload | OfficeSavePayload): Transferable[] {
  if (payload.format === 'bytes' && payload.buffer instanceof ArrayBuffer) {
    return [payload.buffer]
  }
  return []
}

/**
 * Computes an adaptive RPC timeout (ms) scaled by document file size so large
 * 10–50 MB engineering documents never trip a premature 30s timeout.
 */
export function computeOfficeRpcTimeoutMs(fileSizeBytes: number): number {
  const safeBytes = Number.isFinite(fileSizeBytes) && fileSizeBytes > 0 ? fileSizeBytes : 0
  const fileMB = safeBytes / (1024 * 1024)
  return Math.round(Math.max(90_000, Math.min(240_000, 60_000 + fileMB * 4_000)))
}
