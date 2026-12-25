import '@univerjs/preset-sheets-core/lib/index.css'
import '@univerjs/preset-sheets-filter/lib/index.css'
import '@univerjs/preset-sheets-sort/lib/index.css'
import '@univerjs/preset-sheets-conditional-formatting/lib/index.css'
import '@univerjs/preset-sheets-data-validation/lib/index.css'
import '@univerjs/preset-sheets-find-replace/lib/index.css'
import '@univerjs/preset-sheets-hyper-link/lib/index.css'
import '@univerjs/preset-sheets-note/lib/index.css'
import '@univerjs/preset-sheets-drawing/lib/index.css'
import '@univerjs/preset-sheets-table/lib/index.css'
import './styles.css'

import {
  createUniver,
  defaultTheme,
  LocaleType,
  mergeLocales,
  type IDisposable,
  type IWorkbookData,
  type Univer
} from '@univerjs/presets'
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import SheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import SheetsCoreZhCN from '@univerjs/preset-sheets-core/locales/zh-CN'

import { UniverSheetsFilterPreset } from '@univerjs/preset-sheets-filter'
import SheetsFilterEnUS from '@univerjs/preset-sheets-filter/locales/en-US'
import SheetsFilterZhCN from '@univerjs/preset-sheets-filter/locales/zh-CN'

import { UniverSheetsSortPreset } from '@univerjs/preset-sheets-sort'
import SheetsSortEnUS from '@univerjs/preset-sheets-sort/locales/en-US'
import SheetsSortZhCN from '@univerjs/preset-sheets-sort/locales/zh-CN'

import { UniverSheetsConditionalFormattingPreset } from '@univerjs/preset-sheets-conditional-formatting'
import SheetsCfEnUS from '@univerjs/preset-sheets-conditional-formatting/locales/en-US'
import SheetsCfZhCN from '@univerjs/preset-sheets-conditional-formatting/locales/zh-CN'

import { UniverSheetsDataValidationPreset } from '@univerjs/preset-sheets-data-validation'
import SheetsDvEnUS from '@univerjs/preset-sheets-data-validation/locales/en-US'
import SheetsDvZhCN from '@univerjs/preset-sheets-data-validation/locales/zh-CN'

import {
  OpenFindDialogOperation,
  UniverSheetsFindReplacePreset
} from '@univerjs/preset-sheets-find-replace'
import SheetsFindEnUS from '@univerjs/preset-sheets-find-replace/locales/en-US'
import SheetsFindZhCN from '@univerjs/preset-sheets-find-replace/locales/zh-CN'

import { UniverSheetsHyperLinkPreset } from '@univerjs/preset-sheets-hyper-link'
import SheetsHyperLinkEnUS from '@univerjs/preset-sheets-hyper-link/locales/en-US'
import SheetsHyperLinkZhCN from '@univerjs/preset-sheets-hyper-link/locales/zh-CN'

import { UniverSheetsNotePreset } from '@univerjs/preset-sheets-note'
import SheetsNoteEnUS from '@univerjs/preset-sheets-note/locales/en-US'
import SheetsNoteZhCN from '@univerjs/preset-sheets-note/locales/zh-CN'

import { UniverSheetsDrawingPreset } from '@univerjs/preset-sheets-drawing'
import SheetsDrawingEnUS from '@univerjs/preset-sheets-drawing/locales/en-US'
import SheetsDrawingZhCN from '@univerjs/preset-sheets-drawing/locales/zh-CN'

import { UniverSheetsTablePreset } from '@univerjs/preset-sheets-table'
import SheetsTableEnUS from '@univerjs/preset-sheets-table/locales/en-US'
import SheetsTableZhCN from '@univerjs/preset-sheets-table/locales/zh-CN'

import { applyHostThemeTokens, UniverGuestBridge } from './bridge'
import type {
  OfficeFileDescriptor,
  OfficeHostMessage,
  OfficeSelectionInfo,
  OfficeThemePayload
} from './protocol'

const ENGINE_VERSION = '1.7.0'
const MAX_PREVIEW_ROWS = 50
const MAX_PREVIEW_COLS = 20
const MAX_PREVIEW_CHARS = 8000

/**
 * Mutations that update transient UI/viewport/calculation cache state rather
 * than user-authored workbook data. Filtered out so opening, selecting,
 * scrolling, zooming, or formula recalculation never falsely marks dirty.
 */
const NON_DIRTY_MUTATION_RE =
  /(?:^|[.-])(selection|selections|scroll|zoom|active-sheet|set-worksheet-activate|viewport|cursor|hover|highlight|resize-canvas|cell-edit-visible|formula-calculation|set-formula-calculation|formula-data-model|register-function|set-range-theme|sidebar|dialog|popup|menu|focus|blur)(?:$|[.-])|^doc\.mutation\.|^formula\.mutation\.|^ui\./i

interface UniverViewState {
  activeSheetName?: string
  a1?: string
  zoom?: number
}

interface UniverRuntime {
  univer: Univer
  univerAPI: ReturnType<typeof createUniver>['univerAPI']
  mountEl: HTMLDivElement
  disposables: IDisposable[]
}

const appRoot = document.getElementById('app') as HTMLDivElement
const bridge = new UniverGuestBridge()

let runtime: UniverRuntime | null = null
let currentUnitId: string | null = null
let currentFile: OfficeFileDescriptor | null = null
let loading = false
let dirty = false
let selectionTimer: number | null = null
let viewStateTimer: number | null = null
let loadSettleTimer: number | null = null

const enUSLocales = mergeLocales(
  SheetsCoreEnUS,
  SheetsFilterEnUS,
  SheetsSortEnUS,
  SheetsCfEnUS,
  SheetsDvEnUS,
  SheetsFindEnUS,
  SheetsHyperLinkEnUS,
  SheetsNoteEnUS,
  SheetsDrawingEnUS,
  SheetsTableEnUS
)

const zhCNLocales = mergeLocales(
  SheetsCoreZhCN,
  SheetsFilterZhCN,
  SheetsSortZhCN,
  SheetsCfZhCN,
  SheetsDvZhCN,
  SheetsFindZhCN,
  SheetsHyperLinkZhCN,
  SheetsNoteZhCN,
  SheetsDrawingZhCN,
  SheetsTableZhCN
)

function resolveLocale(raw: string | undefined): LocaleType {
  if (raw && /^zh\b/i.test(raw)) return LocaleType.ZH_CN
  return LocaleType.EN_US
}

function setDirty(next: boolean): void {
  if (dirty === next) return
  dirty = next
  bridge.sendDirty(next)
}

function clearTimers(): void {
  if (selectionTimer !== null) {
    window.clearTimeout(selectionTimer)
    selectionTimer = null
  }
  if (viewStateTimer !== null) {
    window.clearTimeout(viewStateTimer)
    viewStateTimer = null
  }
  if (loadSettleTimer !== null) {
    window.clearTimeout(loadSettleTimer)
    loadSettleTimer = null
  }
}

function formatSheetAnchor(sheetName: string, a1: string): string {
  const needsQuote = /[\s!'",]/.test(sheetName)
  const safeSheet = needsQuote ? `'${sheetName.replace(/'/g, "''")}'` : sheetName
  return `${safeSheet}!${a1}`
}

function formatSelectionPreview(values: string[][]): string {
  const lines: string[] = []
  let totalChars = 0
  for (const row of values) {
    const line = row.map((v) => String(v ?? '').replace(/\r?\n/g, ' ')).join('\t')
    if (totalChars + line.length + 1 > MAX_PREVIEW_CHARS) {
      const remaining = Math.max(0, MAX_PREVIEW_CHARS - totalChars)
      if (remaining > 0) lines.push(line.slice(0, remaining) + '…')
      break
    }
    lines.push(line)
    totalChars += line.length + 1
  }
  return lines.join('\n')
}

function readCurrentSelection(): { info: OfficeSelectionInfo; viewState: UniverViewState } | null {
  if (!runtime) return null
  const wb = runtime.univerAPI.getActiveWorkbook()
  const sheet = wb?.getActiveSheet()
  if (!wb || !sheet) return null

  const sheetName = sheet.getSheetName()
  const zoom = typeof sheet.getZoom === 'function' ? sheet.getZoom() : 1
  const range = sheet.getSelection()?.getActiveRange() ?? wb.getActiveRange()
  if (!range) {
    return {
      info: {
        kind: 'sheet-range',
        anchor: formatSheetAnchor(sheetName, 'A1'),
        label: sheetName,
        text: ''
      },
      viewState: { activeSheetName: sheetName, zoom }
    }
  }

  const a1 = range.getA1Notation()
  const rect = range.getRange()
  const numRows = Math.max(1, rect.endRow - rect.startRow + 1)
  const numCols = Math.max(1, rect.endColumn - rect.startColumn + 1)
  const cellCount = numRows * numCols

  // Cap materialized display values so selecting whole columns/sheets stays instantaneous
  let text = ''
  try {
    const startRow = rect.startRow
    const startCol = rect.startColumn
    const cappedRows = Math.min(numRows, MAX_PREVIEW_ROWS)
    const cappedCols = Math.min(numCols, MAX_PREVIEW_COLS)
    const sampleRange =
      cappedRows === numRows && cappedCols === numCols
        ? range
        : sheet.getRange(startRow, startCol, cappedRows, cappedCols)
    const displayValues = sampleRange.getDisplayValues()
    text = formatSelectionPreview(displayValues)
  } catch {
    text = ''
  }

  const label = cellCount > 1 ? `${sheetName} · ${a1} (${cellCount} cells)` : `${sheetName} · ${a1}`
  return {
    info: {
      kind: 'sheet-range',
      anchor: formatSheetAnchor(sheetName, a1),
      label,
      text
    },
    viewState: { activeSheetName: sheetName, a1, zoom }
  }
}

function scheduleSelectionAndViewState(): void {
  if (selectionTimer !== null) window.clearTimeout(selectionTimer)
  selectionTimer = window.setTimeout(() => {
    selectionTimer = null
    const snap = readCurrentSelection()
    if (!snap) return
    bridge.sendSelection(snap.info)
    if (viewStateTimer !== null) window.clearTimeout(viewStateTimer)
    viewStateTimer = window.setTimeout(() => {
      viewStateTimer = null
      bridge.sendViewState(snap.viewState)
    }, 120)
  }, 60)
}

function createRuntime(localeStr: string, theme: OfficeThemePayload): UniverRuntime {
  const mountEl = document.createElement('div')
  mountEl.className = 'byndery-univer-mount'
  appRoot.replaceChildren(mountEl)

  const ribbonType = window.innerWidth < 720 ? 'simple' : 'classic'

  const { univer, univerAPI } = createUniver({
    locale: resolveLocale(localeStr),
    locales: {
      [LocaleType.EN_US]: enUSLocales,
      [LocaleType.ZH_CN]: zhCNLocales
    },
    theme: defaultTheme,
    darkMode: theme.dark,
    presets: [
      UniverSheetsCorePreset({
        container: mountEl,
        ribbonType
      }),
      UniverSheetsFilterPreset(),
      UniverSheetsSortPreset(),
      UniverSheetsConditionalFormattingPreset(),
      UniverSheetsDataValidationPreset(),
      UniverSheetsFindReplacePreset(),
      UniverSheetsHyperLinkPreset({
        urlHandler: {
          navigateToOtherWebsite: (url: string) => {
            bridge.openExternal(url)
          }
        }
      }),
      UniverSheetsNotePreset(),
      UniverSheetsDrawingPreset({
        allowImageSize: 10 * 1024 * 1024
      }),
      UniverSheetsTablePreset()
    ]
  })

  const disposables: IDisposable[] = []

  // Dirty-state detection: track real data/structure mutations while filtering view/calc noise
  disposables.push(
    univerAPI.addEvent(univerAPI.Event.CommandExecuted, (event) => {
      if (loading) return
      if (currentFile?.readOnly) return
      if (event.type !== univerAPI.Enum.CommandType.MUTATION) return
      const opts = event.options as { onlyLocal?: boolean; fromCollab?: boolean } | undefined
      if (opts?.onlyLocal || opts?.fromCollab) return
      if (NON_DIRTY_MUTATION_RE.test(event.id)) return
      setDirty(true)
    })
  )

  // Track active cell / range selection for Byndery Ctrl+L & status bar
  disposables.push(
    univerAPI.addEvent(univerAPI.Event.SelectionChanged, () => {
      scheduleSelectionAndViewState()
    })
  )

  // Also refresh selection when switching sheet tabs
  disposables.push(
    univerAPI.addEvent(univerAPI.Event.ActiveSheetChanged, () => {
      scheduleSelectionAndViewState()
    })
  )

  return { univer, univerAPI, mountEl, disposables }
}

function normalizeWorkbookData(raw: unknown, file: OfficeFileDescriptor): Partial<IWorkbookData> {
  if (raw && typeof raw === 'object') {
    const data = raw as Partial<IWorkbookData>
    if (data.sheets && Object.keys(data.sheets).length > 0) {
      return {
        ...data,
        name: data.name || file.name
      }
    }
  }
  return {
    id: `byndery-wb-${Date.now()}`,
    name: file.name || 'Workbook',
    sheetOrder: ['sheet_0'],
    sheets: {
      sheet_0: {
        id: 'sheet_0',
        name: 'Sheet1',
        rowCount: 1000,
        columnCount: 26,
        cellData: {}
      }
    }
  }
}

function applyViewState(viewState: unknown): void {
  if (!runtime || !viewState || typeof viewState !== 'object') return
  const vs = viewState as UniverViewState
  const wb = runtime.univerAPI.getActiveWorkbook()
  if (!wb) return

  if (vs.activeSheetName) {
    const targetSheet = wb.getSheetByName(vs.activeSheetName)
    if (targetSheet) {
      wb.setActiveSheet(targetSheet)
    }
  }

  const activeSheet = wb.getActiveSheet()
  if (!activeSheet) return

  if (typeof vs.zoom === 'number' && vs.zoom >= 0.25 && vs.zoom <= 4) {
    try {
      activeSheet.zoom(vs.zoom)
    } catch {
      // ignore if zoom cannot apply during initial render
    }
  }

  if (vs.a1) {
    try {
      const range = activeSheet.getRange(vs.a1)
      wb.setActiveRange(range)
      activeSheet.scrollToCell(range.getRow(), range.getColumn())
    } catch {
      // ignore invalid range reference
    }
  }
}

function loadWorkbookIntoRuntime(
  workbookRaw: unknown,
  file: OfficeFileDescriptor,
  viewState?: unknown
): { sheetNames: string[] } {
  if (!runtime) throw new Error('Univer runtime is not initialized')

  if (loadSettleTimer !== null) {
    window.clearTimeout(loadSettleTimer)
    loadSettleTimer = null
  }
  loading = true
  currentFile = file

  if (currentUnitId) {
    try {
      runtime.univerAPI.disposeUnit(currentUnitId)
    } catch {
      // ignore already-disposed unit
    }
    currentUnitId = null
  }

  const normalized = normalizeWorkbookData(workbookRaw, file)
  const fWorkbook = runtime.univerAPI.createWorkbook(normalized)
  currentUnitId = fWorkbook.getId()

  if (file.readOnly) {
    try {
      fWorkbook.setEditable(false)
    } catch {
      // ignore if permission facade unavailable
    }
  }

  if (viewState) {
    applyViewState(viewState)
  }

  const sheetNames = fWorkbook.getSheets().map((s) => s.getSheetName())

  // Allow initial layout & formula-engine startup mutations to settle before enabling dirty tracking
  loadSettleTimer = window.setTimeout(() => {
    loadSettleTimer = null
    loading = false
    const snap = readCurrentSelection()
    if (snap) {
      bridge.sendSelection(snap.info)
      bridge.sendViewState(snap.viewState)
    }
  }, 150)

  return { sheetNames }
}

async function handleRequestSave(reqId: string, targetExt: string): Promise<void> {
  if (!runtime) {
    bridge.sendSaveError(reqId, 'Univer Sheets runtime is not initialized')
    return
  }
  try {
    const wb = runtime.univerAPI.getActiveWorkbook()
    if (!wb) {
      bridge.sendSaveError(reqId, 'No active workbook to save')
      return
    }

    // Commit any active in-cell editing before taking snapshot so unsaved typing is preserved
    if (typeof wb.isCellEditing === 'function' && wb.isCellEditing()) {
      await wb.endEditingAsync(true)
    } else if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }

    const snapshot = wb.save()
    const ext = (targetExt || currentFile?.preferredSaveExt || currentFile?.ext || 'xlsx').replace(/^\./, '')
    bridge.sendSaveOk(reqId, {
      format: 'univer-json',
      ext,
      workbook: snapshot
    })
  } catch (err) {
    bridge.sendSaveError(reqId, err instanceof Error ? err.message : String(err))
  }
}

function handleGotoAnchor(anchorRaw: string): void {
  if (!runtime || !anchorRaw) return
  const wb = runtime.univerAPI.getActiveWorkbook()
  if (!wb) return

  const trimmed = anchorRaw.trim().replace(/^#/, '')
  let sheetPart: string | null = null
  let rangePart = trimmed

  const bang = trimmed.lastIndexOf('!')
  if (bang !== -1) {
    sheetPart = trimmed.slice(0, bang).trim()
    if (sheetPart.startsWith("'") && sheetPart.endsWith("'")) {
      sheetPart = sheetPart.slice(1, -1).replace(/''/g, "'")
    }
    rangePart = trimmed.slice(bang + 1).trim()
  }

  let sheet = wb.getActiveSheet()
  if (sheetPart) {
    const matched = wb.getSheetByName(sheetPart)
    if (matched) {
      wb.setActiveSheet(matched)
      sheet = matched
    }
  }

  if (sheet && rangePart) {
    try {
      const range = sheet.getRange(rangePart)
      wb.setActiveRange(range)
      sheet.scrollToCell(range.getRow(), range.getColumn())
      scheduleSelectionAndViewState()
    } catch {
      // ignore malformed range anchor
    }
  }
}

async function handleCommand(commandId: string, args?: unknown): Promise<void> {
  if (!runtime) return
  const { univerAPI } = runtime
  const wb = univerAPI.getActiveWorkbook()
  const sheet = wb?.getActiveSheet()

  switch (commandId) {
    case 'find':
      await univerAPI.executeCommand(OpenFindDialogOperation.id)
      break
    case 'undo':
      await univerAPI.undo()
      break
    case 'redo':
      await univerAPI.redo()
      break
    case 'zoom-in':
      if (sheet) {
        const next = Math.min(4, Math.round((sheet.getZoom() + 0.1) * 100) / 100)
        sheet.zoom(next)
        scheduleSelectionAndViewState()
      }
      break
    case 'zoom-out':
      if (sheet) {
        const next = Math.max(0.25, Math.round((sheet.getZoom() - 0.1) * 100) / 100)
        sheet.zoom(next)
        scheduleSelectionAndViewState()
      }
      break
    case 'zoom-reset':
      if (sheet) {
        sheet.zoom(1)
        scheduleSelectionAndViewState()
      }
      break
    case 'goto': {
      if (typeof args === 'string') {
        if (args.trim()) handleGotoAnchor(args)
      } else if (args && typeof args === 'object') {
        const g = args as { anchor?: unknown; line?: unknown; col?: unknown }
        if (typeof g.anchor === 'string' && g.anchor.trim()) {
          handleGotoAnchor(g.anchor)
        } else if (sheet && typeof g.line === 'number' && Number.isFinite(g.line)) {
          const row = Math.max(0, Math.floor(g.line) - 1)
          const col =
            typeof g.col === 'number' && Number.isFinite(g.col)
              ? Math.max(0, Math.floor(g.col) - 1)
              : 0
          try {
            const range = sheet.getRange(row, col, 1, 1)
            wb?.setActiveRange(range)
            sheet.scrollToCell(row, col)
            scheduleSelectionAndViewState()
          } catch {
            // ignore out-of-bounds line/col target
          }
        }
      }
      break
    }
    default:
      break
  }
}

function triggerReloadFlash(): void {
  appRoot.classList.remove('reload-flash')
  void appRoot.offsetWidth
  appRoot.classList.add('reload-flash')
  window.setTimeout(() => appRoot.classList.remove('reload-flash'), 700)
}

function disposeRuntime(): void {
  clearTimers()
  if (!runtime) return
  const r = runtime
  runtime = null
  currentUnitId = null
  for (const d of r.disposables) {
    try {
      d.dispose()
    } catch {
      // ignore disposal errors
    }
  }
  try {
    r.univer.dispose()
  } catch {
    // ignore disposal errors
  }
  r.mountEl.remove()
}

async function handleHostMessage(msg: OfficeHostMessage): Promise<void> {
  switch (msg.type) {
    case 'init': {
      try {
        applyHostThemeTokens(msg.theme)
        if (!runtime) {
          runtime = createRuntime(msg.locale, msg.theme)
        } else {
          runtime.univerAPI.toggleDarkMode(msg.theme.dark)
        }

        if (msg.payload.format !== 'univer-json') {
          bridge.sendLoadedError(msg.reqId, `Unsupported payload format for Univer Sheets: ${msg.payload.format}`)
          return
        }

        dirty = false
        const { sheetNames } = loadWorkbookIntoRuntime(msg.payload.workbook, msg.file, msg.viewState)
        bridge.sendLoadedOk(msg.reqId, { sheetNames })
      } catch (err) {
        loading = false
        bridge.sendLoadedError(msg.reqId, err instanceof Error ? err.message : String(err))
      }
      break
    }

    case 'reload': {
      try {
        if (!runtime) {
          bridge.sendLoadedError(msg.reqId, 'Univer runtime not initialized before reload')
          return
        }
        if (msg.payload.format !== 'univer-json') {
          bridge.sendLoadedError(msg.reqId, `Unsupported reload payload format: ${msg.payload.format}`)
          return
        }
        const prevSheetName = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetName()
        const prevZoom = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getZoom()
        const { sheetNames } = loadWorkbookIntoRuntime(msg.payload.workbook, msg.file, {
          activeSheetName: prevSheetName,
          zoom: prevZoom
        })
        setDirty(false)
        if (msg.flash) triggerReloadFlash()
        bridge.sendLoadedOk(msg.reqId, { sheetNames })
      } catch (err) {
        loading = false
        bridge.sendLoadedError(msg.reqId, err instanceof Error ? err.message : String(err))
      }
      break
    }

    case 'request-save': {
      await handleRequestSave(msg.reqId, msg.targetExt)
      break
    }

    case 'mark-saved': {
      setDirty(false)
      break
    }

    case 'theme': {
      applyHostThemeTokens(msg.theme)
      if (runtime) {
        runtime.univerAPI.toggleDarkMode(msg.theme.dark)
      }
      break
    }

    case 'command': {
      await handleCommand(msg.commandId, msg.args)
      break
    }

    case 'focus': {
      window.focus()
      const canvas = runtime?.mountEl.querySelector('canvas')
      if (canvas instanceof HTMLElement) canvas.focus()
      break
    }

    case 'dispose': {
      disposeRuntime()
      bridge.sendDisposed(msg.reqId)
      bridge.destroy()
      break
    }
  }
}

bridge.onHostMessage((msg) => {
  void handleHostMessage(msg)
})

// Route any external <a href="http(s)://..."> click (e.g. formula help links) safely via Byndery host
document.addEventListener(
  'click',
  (e) => {
    if (!bridge.embedded) return
    const target = e.target instanceof Element ? e.target.closest('a[href]') : null
    if (!target) return
    const href = target.getAttribute('href')
    if (href && /^https?:\/\//i.test(href)) {
      e.preventDefault()
      e.stopPropagation()
      bridge.openExternal(href)
    }
  },
  true
)

if (bridge.embedded) {
  bridge.sendReady(ENGINE_VERSION, {
    canEdit: true,
    canExportPdf: false,
    canPresent: false,
    darkDocumentToggle: false,
    supportedSaveExts: ['xlsx', 'xlsm']
  })
} else {
  // Standalone local dev preview when opened directly via `npm run dev`
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true
  const devTheme: OfficeThemePayload = {
    dark: prefersDark,
    tokens: {
      bg: prefersDark ? '#1e1e1e' : '#ffffff',
      surface: prefersDark ? '#252526' : '#f5f5f5',
      surface2: prefersDark ? '#2d2d30' : '#ebebeb',
      border: prefersDark ? '#3c3c3c' : '#d4d4d4',
      text: prefersDark ? '#cccccc' : '#1f1f1f',
      muted: prefersDark ? '#8c8c8c' : '#666666',
      accent: '#4f8ff7'
    }
  }
  applyHostThemeTokens(devTheme)
  runtime = createRuntime(navigator.language || 'en-US', devTheme)
  loadWorkbookIntoRuntime(null, {
    name: 'DevPreview.xlsx',
    ext: 'xlsx',
    size: 0,
    readOnly: false
  })
}
