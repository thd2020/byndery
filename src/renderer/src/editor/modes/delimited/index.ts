// Delimited Data Editor Mode for byndery (`modeId: 'delimited'`).
// Covers .csv, .tsv, .psv, and .tab with format-preserving rawToken round-trip
// and Grid | Split | Source views.

import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history as cmHistory, historyKeymap, indentWithTab } from '@codemirror/commands'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import { formatNumber, formatPercent, t } from '../../../../../shared/i18n/index.ts'
import { basename } from '../../../../../shared/paths.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h } from '../../../bridge.ts'
import { anchorFromElement, showContextMenu, type RichMenuItem } from '../../../context-menu.ts'
import { svgIcon } from '../../../icons.ts'
import {
  applyMinimalDiff,
  applyMinimalDiffToState,
  baseThemeExtensions,
  clearFlashTimer,
  flashEffect,
  flashField
} from '../../cm-core.ts'
import { createLanguageIntelligence } from '../../intelligence/index.ts'
import {
  extensionOf,
  type EditorModeContribution,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes.ts'
import {
  NUMBER_FORMAT_PRESETS,
  adjustNumFmtDecimals,
  buildStandaloneSheetHtml,
  computeColumnInspectorStats,
  computeSelectionAggregation,
  formatCellDisplay,
  formatRangeAsDelimited,
  formatRangeAsJson,
  formatRangeAsMarkdownTable,
  getCellEditText
} from './format.ts'
import { SpreadsheetGridView } from './grid-view.ts'
import {
  clearDelimitedRawTokens,
  parseDelimitedText,
  serializeDelimitedText
} from './io.ts'
import {
  WorkbookHistory,
  addWorksheetOp,
  applyDragFillRange,
  applyRangeBorders,
  buildClipboardCopyPayload,
  deleteWorksheetOp,
  duplicateWorksheetOp,
  fillDownSelection,
  fillRightSelection,
  findInWorkbook,
  moveWorksheetOp,
  mutateRangeStyle,
  parseUserCellInput,
  pasteIntoSheet,
  renameWorksheetOp,
  replaceMatchesInWorkbook,
  runCellTransaction,
  runStructuralTransaction,
  sortRangeByColumn,
  spliceColsOperation,
  spliceRowsOperation,
  toggleMergeAndCenter,
  type BorderPreset,
  type InternalClipboardPayload,
  type SelectionStateSnapshot,
  type WorkbookSearchMatch
} from './operations.ts'
import {
  cellKey,
  findMergeAt,
  formatA1,
  formatFromExtension,
  formatRangeA1,
  getEffectiveCellValue,
  getSheetUsedBounds,
  hasCellStyle,
  isDelimitedFormat,
  normalizeHexColor,
  normalizeRange,
  parseRangeOrCellA1,
  type CellCoord,
  type DelimiterChar,
  type GridRowDensity,
  type GridThemeMode,
  type NormalizedRange,
  type WorkbookFormat,
  type WorkbookModel,
  type WorkbookViewMode
} from './types.ts'
import './delimited.css'

interface StashedWorkbookState {
  model: WorkbookModel
  viewMode: WorkbookViewMode
  formulaBarOpen: boolean
  railOpen: boolean
  gridTheme: GridThemeMode
  density: GridRowDensity
  showFormulas: boolean
  showGridlines: boolean
  splitRatio: number
  active: CellCoord
  range: NormalizedRange
  scrollTop: number
  scrollLeft: number
  cmState: EditorState | null
  dirtyBinary: boolean
}

const SWATCH_COLORS: readonly string[] = [
  '#1C1B19', '#65615A', '#BF392F', '#D97706', '#158058', '#1D9470',
  '#2563EB', '#7C3AED', '#DB2777', '#0891B2', '#4F46E5', '#FFFFFF',
  '#FEE2E2', '#FEF3C7', '#D1FAE5', '#DBEAFE', '#EDE9FE', '#FCE7F3'
]

const TAB_COLORS = [
  { id: 'none', labelKey: 'modes.delimited.tabColorNone', hex: undefined },
  { id: 'mint', labelKey: 'modes.delimited.tabColorMint', hex: '#1D9470' },
  { id: 'blue', labelKey: 'modes.delimited.tabColorBlue', hex: '#3B82F6' },
  { id: 'amber', labelKey: 'modes.delimited.tabColorAmber', hex: '#E69F24' },
  { id: 'purple', labelKey: 'modes.delimited.tabColorPurple', hex: '#8B5CF6' },
  { id: 'rose', labelKey: 'modes.delimited.tabColorRose', hex: '#EC4899' },
  { id: 'slate', labelKey: 'modes.delimited.tabColorSlate', hex: '#64748B' }
] as const

let sharedInternalClipboard: InternalClipboardPayload | null = null

function fmtMetric(n: number): string {
  if (!Number.isFinite(n)) return formatNumber(0)
  const rounded = Math.round(n * 100) / 100
  return formatNumber(rounded, { maximumFractionDigits: 2 })
}

function numFmtPresetLabel(id: string, fallback: string): string {
  switch (id) {
    case 'general':
      return t('modes.delimited.numFmtGeneral')
    case 'number':
      return t('modes.delimited.numFmtNumber')
    case 'integer':
      return t('modes.delimited.numFmtInteger')
    case 'currency':
      return t('modes.delimited.numFmtCurrency')
    case 'currency-cny':
      return t('modes.delimited.numFmtCurrencyCny')
    case 'percent':
      return t('modes.delimited.numFmtPercent')
    case 'percent-int':
      return t('modes.delimited.numFmtPercentInt')
    case 'date':
      return t('modes.delimited.numFmtDateIso')
    case 'scientific':
      return t('modes.delimited.numFmtScientific')
    case 'text':
      return t('modes.delimited.numFmtPlainText')
    default:
      return fallback
  }
}

function numFmtPresetSample(id: string, fallback: string): string {
  return id === 'general' ? t('modes.delimited.numFmtSampleAuto') : fallback
}

function sheetStemFromPath(filePath: string): string {
  const base = basename(filePath) || 'Sheet1'
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return stem.slice(0, 31) || 'Sheet1'
}

function formatBadgeLabel(model: WorkbookModel): string {
  if (isDelimitedFormat(model.format)) {
    const dLabel =
      model.delimiter === '\t'
        ? '⇥'
        : model.delimiter === '|'
          ? '|'
          : model.delimiter === ';'
            ? ';'
            : ','
    return `${model.format.toUpperCase()} (${dLabel})`
  }
  if (model.isLegacyFormat) {
    return t('modes.delimited.legacyBadge', { format: model.format.toUpperCase() })
  }
  return model.format.toUpperCase()
}

export function createDelimitedMode(ctx: ModeHostContext): EditorModeInstance {
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  const initialExt = extensionOf(ctx.doc.untitled ?? ctx.doc.path)
  const docFormat: WorkbookFormat = formatFromExtension(initialExt)
  const isTextDoc = true

  let viewMode: WorkbookViewMode = 'grid'
  let formulaBarOpen = true
  let railOpen = false
  let gridTheme: GridThemeMode = 'adaptive'
  let density: GridRowDensity = 'default'
  let showFormulas = false
  let showGridlines = true
  let splitRatio = 0.46

  let currentText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? currentText
  let savedEol = ctx.doc.eol
  let dirtyBinary = false

  const history = new WorkbookHistory()

  let model: WorkbookModel = parseDelimitedText(
    currentText,
    docFormat,
    sheetStemFromPath(ctx.doc.untitled ?? ctx.doc.path)
  )

  // CodeMirror 6 state for CSV/TSV Source & Split views
  const cmThemeSlot = new Compartment()
  const cmLineNumSlot = new Compartment()
  const cmWrapSlot = new Compartment()
  let cmView: EditorView | null = null

  const intelligence = createLanguageIntelligence({
    modeKind: 'delimited',
    getPath: () => ctx.doc.path,
    getLanguageId: () =>
      model.delimiter === '\t'
        ? 'tsv'
        : model.delimiter === '|'
          ? 'psv'
          : model.delimiter === ';'
            ? 'ssv'
            : 'csv',
    getRoot: () => ctx.root(),
    getSettings: () => settings,
    isDark: () => dark,
    openFile: (path, opts) => ctx.openFile(path, opts),
    openExternal: (url) => ctx.openExternal(url),
    notify: (msg, k) => ctx.notify(msg, k)
  })
  let stashedCmState: EditorState | null = null
  let syncingCmFromGrid = false
  let cmParseTimer: number | null = null

  // DOM & Component References
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let legacyBannerEl: HTMLDivElement | null = null
  let legacyMsgEl: HTMLSpanElement | null = null
  let legacySaveBtn: HTMLButtonElement | null = null
  let formulaStripEl: HTMLDivElement | null = null
  let nameBoxEl: HTMLInputElement | null = null
  let fxBadgeBtn: HTMLButtonElement | null = null
  let formulaInputEl: HTMLInputElement | null = null
  let sourcePaneEl: HTMLDivElement | null = null
  let splitSashEl: HTMLDivElement | null = null
  let sheetTabsEl: HTMLDivElement | null = null
  let railRootEl: HTMLDivElement | null = null

  // Quick-format buttons for active-state reflection & locale refresh
  let boldBtn: HTMLButtonElement | null = null
  let italicBtn: HTMLButtonElement | null = null
  let numFmtBtnEl: HTMLButtonElement | null = null
  let numFmtLabelEl: HTMLSpanElement | null = null
  let incDecBtnEl: HTMLButtonElement | null = null
  let decDecBtnEl: HTMLButtonElement | null = null
  let textColBtnEl: HTMLButtonElement | null = null
  let textColorBarEl: HTMLSpanElement | null = null
  let fillColBtnEl: HTMLButtonElement | null = null
  let fillColorBarEl: HTMLSpanElement | null = null
  let borderBtnEl: HTMLButtonElement | null = null
  let mergeBtn: HTMLButtonElement | null = null
  let alignLeftBtn: HTMLButtonElement | null = null
  let alignCenterBtn: HTMLButtonElement | null = null
  let alignRightBtn: HTMLButtonElement | null = null
  let wrapBtn: HTMLButtonElement | null = null
  let sortAscBtnEl: HTMLButtonElement | null = null
  let sortDescBtnEl: HTMLButtonElement | null = null
  let filterToggleBtn: HTMLButtonElement | null = null
  let freezeBtnEl: HTMLButtonElement | null = null

  let currentTextColor = '#1D9470'
  let currentFillColor = '#D1FAE5'

  // Top toolbar elements
  const viewSegBtns = new Map<WorkbookViewMode, HTMLButtonElement>()
  let fxToolbarBtn: HTMLButtonElement | null = null
  let railToolbarBtn: HTMLButtonElement | null = null
  let aaToolbarBtn: HTMLButtonElement | null = null
  let openPopoverCleanup: (() => void) | null = null

  // Status bar elements
  let statusLeftBtn: HTMLButtonElement | null = null
  let statusCellEl: HTMLSpanElement | null = null
  let statusBadgeEl: HTMLSpanElement | null = null
  let lastAggregationCopyText = ''

  // Find & Replace Bar state
  let findBarEl: HTMLDivElement | null = null
  let findToggleReplaceBtn: HTMLButtonElement | null = null
  let findInputEl: HTMLInputElement | null = null
  let findScopeSheetBtn: HTMLButtonElement | null = null
  let findScopeWbBtn: HTMLButtonElement | null = null
  let findPrevBtn: HTMLButtonElement | null = null
  let findNextBtn: HTMLButtonElement | null = null
  let findCloseBtn: HTMLButtonElement | null = null
  let replaceRowEl: HTMLDivElement | null = null
  let replaceInputEl: HTMLInputElement | null = null
  let replaceOneBtn: HTMLButtonElement | null = null
  let replaceAllBtn: HTMLButtonElement | null = null
  let findCountEl: HTMLSpanElement | null = null
  let findScope: 'sheet' | 'workbook' = 'sheet'
  let findMatches: WorkbookSearchMatch[] = []
  let findCurrentIdx = -1

  // Stashed scroll/selection across unmount/remount
  let savedScrollTop = 0
  let savedScrollLeft = 0
  let savedActive: CellCoord = { r: 0, c: 0 }
  let savedRange: NormalizedRange = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
  let pendingGoto: { line: number; col: number } | null = null

  // Grid instance
  let gridView: SpreadsheetGridView | null = null

  // ── Core State Helpers ─────────────────────────────────────────────────────

  function activeSheet() {
    return model.sheets[model.activeSheetIndex] ?? model.sheets[0]
  }

  function currentSelectionSnapshot(): SelectionStateSnapshot {
    return {
      sheetIndex: model.activeSheetIndex,
      active: gridView ? { ...gridView.active } : { r: 0, c: 0 },
      range: gridView ? { ...gridView.range } : { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    }
  }

  function applySelectionSnapshot(snap: SelectionStateSnapshot | null): void {
    if (!snap) return
    model.activeSheetIndex = Math.max(0, Math.min(snap.sheetIndex, model.sheets.length - 1))
    if (gridView) {
      gridView.invalidateLayout()
      gridView.selectRange(snap.range, snap.active, true)
    }
    refreshAllUi()
  }

  function markEditedFromGrid(): void {
    if (isTextDoc) {
      currentText = serializeDelimitedText(model)
      ctx.doc.text = currentText
      syncCodeMirrorFromText(currentText)
      ctx.onDirtyChange(currentText !== savedText || ctx.doc.eol !== savedEol)
    } else {
      dirtyBinary = true
      ctx.onDirtyChange(true)
    }
    if (findBarEl && !findBarEl.hidden) {
      recomputeSearchMatches(false)
    }
    refreshAllUi()
  }

  // ── CodeMirror 6 Source / Split View for Delimited Text ────────────────────

  function buildCmExtensions(): Extension[] {
    return [
      highlightSpecialChars(),
      cmHistory(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      flashField,
      cmThemeSlot.of(baseThemeExtensions(dark, settings)),
      cmLineNumSlot.of(settings.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
      cmWrapSlot.of(settings.wordWrap ? EditorView.lineWrapping : []),
      intelligence.extension,
      keymap.of([
        {
          key: 'Mod-e',
          run: () => {
            toggleGridSource()
            return true
          }
        },
        {
          key: 'Mod-\\',
          run: () => {
            toggleSplitView()
            return true
          }
        },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        indentWithTab
      ]),
      closeBrackets(),
      EditorView.updateListener.of((u) => {
        if (disposed || !u.docChanged || syncingCmFromGrid) return
        currentText = u.state.doc.toString()
        ctx.doc.text = currentText
        ctx.onDirtyChange(currentText !== savedText || ctx.doc.eol !== savedEol)
        scheduleParseFromCm()
      })
    ]
  }

  function ensureCmView(): void {
    if (!isTextDoc || !sourcePaneEl || cmView) return
    const state =
      stashedCmState ??
      EditorState.create({
        doc: currentText,
        extensions: buildCmExtensions()
      })
    stashedCmState = null
    cmView = new EditorView({ state, parent: sourcePaneEl })
    if (cmView.state.doc.toString() !== currentText) {
      syncCodeMirrorFromText(currentText)
    }
  }

  function syncCodeMirrorFromText(nextText: string): void {
    syncingCmFromGrid = true
    try {
      if (cmView) {
        applyMinimalDiff(cmView, nextText, false)
      } else if (stashedCmState) {
        stashedCmState = applyMinimalDiffToState(stashedCmState, nextText)
      }
    } finally {
      syncingCmFromGrid = false
    }
  }

  function scheduleParseFromCm(): void {
    if (cmParseTimer !== null) window.clearTimeout(cmParseTimer)
    cmParseTimer = window.setTimeout(() => {
      cmParseTimer = null
      if (disposed) return
      const prevScroll = gridView?.scrollPosition
      const prevActive = gridView ? { ...gridView.active } : { r: 0, c: 0 }
      const prevRange = gridView ? { ...gridView.range } : { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
      model = parseDelimitedText(
        currentText,
        docFormat,
        sheetStemFromPath(ctx.doc.untitled ?? ctx.doc.path)
      )
      history.clear()
      if (gridView) {
        gridView.invalidateLayout()
        gridView.selectRange(prevRange, prevActive, false)
        if (prevScroll) gridView.setScrollPosition(prevScroll.top, prevScroll.left)
      }
      refreshAllUi()
    }, 110)
  }

  // ── View Mode Switching (`Grid | Split | Source`) ──────────────────────────

  function setViewMode(next: WorkbookViewMode): void {
    if (!isTextDoc && next !== 'grid') return
    if (gridView?.isEditing) gridView.commitEdit()
    viewMode = next
    closeAnyPopover()

    if (rootEl) {
      rootEl.dataset.view = viewMode
    }
    if (sourcePaneEl && splitSashEl) {
      const showSource = isTextDoc && (viewMode === 'source' || viewMode === 'split')
      sourcePaneEl.hidden = !showSource
      splitSashEl.hidden = !(isTextDoc && viewMode === 'split')
      if (showSource) {
        ensureCmView()
        cmView?.requestMeasure()
      }
    }

    const gridCol = rootEl?.querySelector<HTMLElement>('.wb-grid-column')
    if (gridCol) {
      gridCol.hidden = isTextDoc && viewMode === 'source'
    }
    if (formulaStripEl) {
      formulaStripEl.hidden = !formulaBarOpen || (isTextDoc && viewMode === 'source')
    }

    for (const [m, btn] of viewSegBtns) {
      const active = m === viewMode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }

    gridView?.render()
    ctx.onCommandsChange()
  }

  function toggleGridSource(): void {
    if (!isTextDoc) return
    setViewMode(viewMode === 'grid' ? 'source' : 'grid')
  }

  function toggleSplitView(): void {
    if (!isTextDoc) return
    setViewMode(viewMode === 'split' ? 'grid' : 'split')
  }

  // ── Spreadsheet Actions & Formatting Handlers ──────────────────────────────

  function commitCellFromGrid(sheetIndex: number, r: number, c: number, rawText: string): void {
    const sheet = model.sheets[sheetIndex]
    if (!sheet) return
    const existing = sheet.cells.get(cellKey(r, c))
    if (getCellEditText(existing) === rawText) return

    const sel = currentSelectionSnapshot()
    runCellTransaction(model, history, 'Edit Cell', sheetIndex, sel, (sh, setCell) => {
      const parsed = parseUserCellInput(rawText, sh.cells.get(cellKey(r, c)))
      setCell(r, c, parsed)
    })
    markEditedFromGrid()
  }

  function clearSelectedRange(contentsOnly: boolean): void {
    if (!gridView) return
    const sel = currentSelectionSnapshot()
    const sheet = activeSheet()
    const { maxRow, maxCol } = getSheetUsedBounds(sheet)
    const endR = Math.min(sel.range.endRow, Math.max(sel.range.startRow, maxRow))
    const endC = Math.min(sel.range.endCol, Math.max(sel.range.startCol, maxCol))

    runCellTransaction(
      model,
      history,
      contentsOnly ? 'Clear Contents' : 'Clear Formatting',
      model.activeSheetIndex,
      sel,
      (sh, setCell) => {
        for (let r = sel.range.startRow; r <= endR; r++) {
          for (let c = sel.range.startCol; c <= endC; c++) {
            const cur = sh.cells.get(cellKey(r, c))
            if (!cur) continue
            if (contentsOnly) {
              setCell(r, c, {
                value: null,
                ...(cur.style ? { style: cur.style } : {}),
                ...(cur.note ? { note: cur.note } : {})
              })
            } else {
              setCell(r, c, {
                value: cur.value,
                ...(cur.formula !== undefined ? { formula: cur.formula } : {}),
                ...(cur.computed !== undefined ? { computed: cur.computed } : {}),
                ...(cur.isDate ? { isDate: true } : {}),
                ...(cur.note ? { note: cur.note } : {})
              })
            }
          }
        }
      }
    )
    gridView.render()
    markEditedFromGrid()
  }

  function toggleStyleFlag(flag: 'bold' | 'italic' | 'underline' | 'strike' | 'wrap'): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const activeCell = sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))
    const nextVal = !activeCell?.style?.[flag]
    const sel = currentSelectionSnapshot()
    mutateRangeStyle(model, history, `Toggle ${flag}`, model.activeSheetIndex, sel, (st) => {
      if (nextVal) st[flag] = true
      else delete st[flag]
    })
    gridView.invalidateLayout()
    gridView.render()
    markEditedFromGrid()
  }

  function setHorizontalAlign(align: 'left' | 'center' | 'right'): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const curAlign = sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))?.style?.hAlign
    const sel = currentSelectionSnapshot()
    mutateRangeStyle(model, history, 'Align Cells', model.activeSheetIndex, sel, (st) => {
      if (curAlign === align) delete st.hAlign
      else st.hAlign = align
    })
    gridView.render()
    markEditedFromGrid()
  }

  function applyColorToSelection(kind: 'textColor' | 'fillColor', hex: string | undefined): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    if (hex) {
      if (kind === 'textColor') currentTextColor = hex
      else currentFillColor = hex
    }
    const sel = currentSelectionSnapshot()
    mutateRangeStyle(model, history, kind === 'textColor' ? 'Text Color' : 'Fill Color', model.activeSheetIndex, sel, (st) => {
      if (hex) st[kind] = hex
      else delete st[kind]
    })
    gridView.render()
    markEditedFromGrid()
  }

  function applyNumFmtToSelection(numFmt: string | undefined): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sel = currentSelectionSnapshot()
    mutateRangeStyle(model, history, 'Number Format', model.activeSheetIndex, sel, (st) => {
      if (numFmt) st.numFmt = numFmt
      else delete st.numFmt
    })
    gridView.render()
    markEditedFromGrid()
  }

  function stepDecimals(delta: 1 | -1): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const cell = sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))
    const nextFmt = adjustNumFmtDecimals(cell?.style?.numFmt, getEffectiveCellValue(cell), delta)
    applyNumFmtToSelection(nextFmt)
  }

  function toggleAutoFilter(): void {
    if (!gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const sel = currentSelectionSnapshot()

    runStructuralTransaction(model, history, 'Toggle Auto-Filter', sel, () => {
      if (sheet.autoFilter) {
        sheet.autoFilter = undefined
        return
      }
      const { maxRow, maxCol } = getSheetUsedBounds(sheet)
      const isSingle = sel.range.startRow === sel.range.endRow && sel.range.startCol === sel.range.endCol
      const filterRange: NormalizedRange = isSingle
        ? {
            startRow: 0,
            startCol: 0,
            endRow: Math.max(1, maxRow),
            endCol: Math.max(0, maxCol)
          }
        : sel.range
      sheet.autoFilter = {
        range: filterRange,
        allowedValues: new Map()
      }
    })
    gridView.invalidateLayout()
    gridView.render()
    markEditedFromGrid()
  }

  function handleCopyOrCut(isCut: boolean): void {
    if (!gridView) return
    const sheet = activeSheet()
    const payload = buildClipboardCopyPayload(sheet, gridView.range, isCut)
    sharedInternalClipboard = payload
    api.clipboard.write(payload.tsvText)
    if (isCut) {
      ctx.notify(t('modes.delimited.cutRange', { range: formatRangeA1(gridView.range) }), 'info')
    }
  }

  async function handlePaste(valuesOnly: boolean): Promise<void> {
    if (!gridView) return
    const clipText = await api.clipboard.read().catch(() => '')
    const effectiveText = clipText || sharedInternalClipboard?.tsvText || ''
    if (!effectiveText) return
    const sel = currentSelectionSnapshot()
    const nextSel = pasteIntoSheet(
      model,
      history,
      model.activeSheetIndex,
      sel,
      effectiveText,
      sharedInternalClipboard,
      valuesOnly
    )
    if (sharedInternalClipboard?.isCut) {
      sharedInternalClipboard = null
    }
    applySelectionSnapshot(nextSel)
    markEditedFromGrid()
  }

  function runUndo(): void {
    if (gridView?.isEditing) gridView.cancelEdit()
    const snap = history.undo(model)
    if (snap) {
      applySelectionSnapshot(snap)
      markEditedFromGrid()
    }
  }

  function runRedo(): void {
    if (gridView?.isEditing) gridView.cancelEdit()
    const snap = history.redo(model)
    if (snap) {
      applySelectionSnapshot(snap)
      markEditedFromGrid()
    }
  }

  // ── Formula & Quick-Format Bar Builder ─────────────────────────────────────

  function applyFormulaStripLocale(): void {
    if (nameBoxEl) nameBoxEl.title = t('modes.delimited.nameBoxTitle')
    if (fxBadgeBtn) fxBadgeBtn.title = t('modes.delimited.insertFormula')
    if (formulaInputEl) formulaInputEl.placeholder = t('modes.delimited.formulaPlaceholder')
    if (boldBtn) boldBtn.title = t('modes.delimited.boldTip')
    if (italicBtn) italicBtn.title = t('modes.delimited.italicTip')
    if (numFmtBtnEl) numFmtBtnEl.title = t('modes.delimited.numberFormat')
    if (incDecBtnEl) incDecBtnEl.title = t('modes.delimited.increaseDecimals')
    if (decDecBtnEl) decDecBtnEl.title = t('modes.delimited.decreaseDecimals')
    if (textColBtnEl) textColBtnEl.title = t('modes.delimited.textColor')
    if (fillColBtnEl) fillColBtnEl.title = t('modes.delimited.cellFillColor')
    if (borderBtnEl) borderBtnEl.title = t('modes.delimited.cellBorders')
    if (mergeBtn) mergeBtn.title = t('modes.delimited.mergeAndCenter')
    if (alignLeftBtn) alignLeftBtn.title = t('modes.delimited.alignLeft')
    if (alignCenterBtn) alignCenterBtn.title = t('modes.delimited.alignCenter')
    if (alignRightBtn) alignRightBtn.title = t('modes.delimited.alignRight')
    if (wrapBtn) wrapBtn.title = t('modes.delimited.wrapText')
    if (sortAscBtnEl) sortAscBtnEl.title = t('modes.delimited.sortAscending')
    if (sortDescBtnEl) sortDescBtnEl.title = t('modes.delimited.sortDescending')
    if (filterToggleBtn) filterToggleBtn.title = t('modes.delimited.toggleAutoFilter')
    if (freezeBtnEl) freezeBtnEl.title = t('modes.delimited.freezePanes')
  }

  function applyLegacyBannerLocale(): void {
    const legExt = model.format === 'xlsb' ? '.xlsb' : '.xls'
    if (legacyMsgEl) legacyMsgEl.textContent = t('modes.delimited.legacyBannerMsg', { ext: legExt })
    if (legacySaveBtn) legacySaveBtn.textContent = t('modes.delimited.saveAsXlsx')
  }

  function applyFindBarLocale(): void {
    if (findToggleReplaceBtn) findToggleReplaceBtn.title = t('modes.delimited.toggleReplace')
    if (findInputEl) findInputEl.placeholder = t('modes.delimited.findPlaceholder')
    if (findScopeSheetBtn) {
      findScopeSheetBtn.textContent = t('modes.delimited.scopeSheet')
      findScopeSheetBtn.title = t('modes.delimited.scopeSheetTip')
    }
    if (findScopeWbBtn) {
      findScopeWbBtn.textContent = t('modes.delimited.scopeAll')
      findScopeWbBtn.title = t('modes.delimited.scopeAllTip')
    }
    if (findPrevBtn) findPrevBtn.title = t('modes.delimited.prevMatchTip')
    if (findNextBtn) findNextBtn.title = t('modes.delimited.nextMatchTip')
    if (findCloseBtn) findCloseBtn.title = t('modes.delimited.closeTip')
    if (replaceInputEl) replaceInputEl.placeholder = t('modes.delimited.replacePlaceholder')
    if (replaceOneBtn) replaceOneBtn.textContent = t('modes.delimited.replace')
    if (replaceAllBtn) {
      replaceAllBtn.textContent = t('modes.delimited.replaceAllShort')
      replaceAllBtn.title = t('modes.delimited.replaceAllTip')
    }
  }

  function buildFormulaAndFormatStrip(): HTMLDivElement {
    const strip = h('div', 'wb-formula-strip')
    strip.hidden = !formulaBarOpen || (isTextDoc && viewMode === 'source')

    const nameBox = h('input', 'wb-name-box')
    nameBox.type = 'text'
    nameBox.title = t('modes.delimited.nameBoxTitle')
    nameBox.spellcheck = false
    nameBox.dataset.ownKeys = '1'
    nameBox.addEventListener('focus', () => nameBox.select())
    nameBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        const target = parseRangeOrCellA1(nameBox.value)
        if (target) {
          if (target.sheetName) {
            const idx = model.sheets.findIndex(
              (s) => s.name.toLowerCase() === target.sheetName!.toLowerCase()
            )
            if (idx >= 0) {
              model.activeSheetIndex = idx
              gridView?.invalidateLayout()
            }
          }
          gridView?.selectRange(target.range, { r: target.range.startRow, c: target.range.startCol }, true)
          gridView?.focus()
        } else {
          ctx.notify(t('modes.delimited.invalidReference', { value: nameBox.value }), 'warn')
          syncFormulaBarDisplay()
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        syncFormulaBarDisplay()
        gridView?.focus()
      }
    })
    nameBoxEl = nameBox

    const fxBtn = h('button', 'wb-fx-badge')
    fxBtn.type = 'button'
    fxBtn.title = t('modes.delimited.insertFormula')
    fxBtn.append(svgIcon('fx', 'ic'))
    fxBtn.addEventListener('click', () => {
      if (!formulaInputEl || !gridView) return
      if (!gridView.isEditing) {
        const cur = getCellEditText(activeSheet().cells.get(cellKey(gridView.active.r, gridView.active.c)))
        const init = cur.startsWith('=') ? cur : `=${cur}`
        gridView.startEditing(init, 'bar')
      } else if (!formulaInputEl.value.startsWith('=')) {
        formulaInputEl.value = `=${formulaInputEl.value}`
        formulaInputEl.dispatchEvent(new Event('input'))
      }
      formulaInputEl.focus()
    })
    fxBadgeBtn = fxBtn

    const fWrap = h('div', 'wb-formula-input-wrap')
    const fInput = h('input', 'wb-formula-input')
    fInput.type = 'text'
    fInput.placeholder = t('modes.delimited.formulaPlaceholder')
    fInput.spellcheck = false
    fInput.dataset.ownKeys = '1'
    formulaInputEl = fInput
    fWrap.append(fInput)

    // Quick-Format Right Strip
    const tools = h('div', 'wb-quick-tools')

    const makeIconTool = (
      iconName: Parameters<typeof svgIcon>[0],
      tip: string,
      onClick: (btn: HTMLButtonElement) => void
    ): HTMLButtonElement => {
      const b = h('button', 'wb-fmt-btn')
      b.type = 'button'
      b.title = tip
      b.append(svgIcon(iconName, 'ic'))
      b.addEventListener('click', () => onClick(b))
      return b
    }

    boldBtn = makeIconTool('bold', t('modes.delimited.boldTip'), () => toggleStyleFlag('bold'))
    italicBtn = makeIconTool('italic', t('modes.delimited.italicTip'), () => toggleStyleFlag('italic'))

    // Number Format Picker + Decimal Step Buttons
    const numFmtBtn = h('button', 'wb-fmt-btn wb-fmt-num-btn')
    numFmtBtn.type = 'button'
    numFmtBtn.title = t('modes.delimited.numberFormat')
    numFmtLabelEl = h('span', 'wb-fmt-num-label', t('modes.delimited.numFmtGeneral'))
    numFmtBtn.append(numFmtLabelEl, svgIcon('chevronDown', 'ic'))
    numFmtBtn.addEventListener('click', () => void openNumberFormatMenu(numFmtBtn))
    numFmtBtnEl = numFmtBtn

    const incDecBtn = h('button', 'wb-fmt-btn')
    incDecBtn.type = 'button'
    incDecBtn.title = t('modes.delimited.increaseDecimals')
    incDecBtn.append(h('span', 'wb-fmt-text-glyph', '+.0'))
    incDecBtn.addEventListener('click', () => stepDecimals(1))
    incDecBtnEl = incDecBtn

    const decDecBtn = h('button', 'wb-fmt-btn')
    decDecBtn.type = 'button'
    decDecBtn.title = t('modes.delimited.decreaseDecimals')
    decDecBtn.append(h('span', 'wb-fmt-text-glyph', '-.0'))
    decDecBtn.addEventListener('click', () => stepDecimals(-1))
    decDecBtnEl = decDecBtn

    // Text & Fill Color Swatch Buttons
    const textColBtn = h('button', 'wb-fmt-btn')
    textColBtn.type = 'button'
    textColBtn.title = t('modes.delimited.textColor')
    textColorBarEl = h('span', 'wb-color-bar')
    textColorBarEl.style.background = currentTextColor
    textColBtn.append(svgIcon('font', 'ic'), textColorBarEl)
    textColBtn.addEventListener('click', () => openColorSwatchPopover('textColor', textColBtn))
    textColBtnEl = textColBtn

    const fillColBtn = h('button', 'wb-fmt-btn')
    fillColBtn.type = 'button'
    fillColBtn.title = t('modes.delimited.cellFillColor')
    fillColorBarEl = h('span', 'wb-color-bar')
    fillColorBarEl.style.background = currentFillColor
    fillColBtn.append(svgIcon('highlighter', 'ic'), fillColorBarEl)
    fillColBtn.addEventListener('click', () => openColorSwatchPopover('fillColor', fillColBtn))
    fillColBtnEl = fillColBtn

    // Borders Menu
    const borderBtn = makeIconTool('table', t('modes.delimited.cellBorders'), (btn) => void openBordersMenu(btn))
    borderBtnEl = borderBtn

    // Merge & Center
    mergeBtn = makeIconTool('columns', t('modes.delimited.mergeAndCenter'), () => {
      if (!gridView) return
      if (gridView.isEditing) gridView.commitEdit()
      const sel = currentSelectionSnapshot()
      const next = toggleMergeAndCenter(model, history, model.activeSheetIndex, sel)
      applySelectionSnapshot(next)
      markEditedFromGrid()
    })

    // Alignments & Wrap
    alignLeftBtn = makeIconTool('alignLeft', t('modes.delimited.alignLeft'), () => setHorizontalAlign('left'))
    alignCenterBtn = makeIconTool('alignCenter', t('modes.delimited.alignCenter'), () => setHorizontalAlign('center'))
    alignRightBtn = makeIconTool('alignRight', t('modes.delimited.alignRight'), () => setHorizontalAlign('right'))

    wrapBtn = h('button', 'wb-fmt-btn')
    wrapBtn.type = 'button'
    wrapBtn.title = t('modes.delimited.wrapText')
    wrapBtn.append(h('span', 'wb-fmt-text-glyph', '↵'))
    wrapBtn.addEventListener('click', () => toggleStyleFlag('wrap'))

    // Sort A->Z / Z->A
    const sortAscBtn = h('button', 'wb-fmt-btn')
    sortAscBtn.type = 'button'
    sortAscBtn.title = t('modes.delimited.sortAscending')
    sortAscBtn.append(h('span', 'wb-fmt-text-glyph', 'A↓Z'))
    sortAscBtn.addEventListener('click', () => {
      if (!gridView) return
      if (gridView.isEditing) gridView.commitEdit()
      const sel = currentSelectionSnapshot()
      sortRangeByColumn(model, history, model.activeSheetIndex, sel, gridView.active.c, 'asc')
      gridView.render()
      markEditedFromGrid()
    })
    sortAscBtnEl = sortAscBtn

    const sortDescBtn = h('button', 'wb-fmt-btn')
    sortDescBtn.type = 'button'
    sortDescBtn.title = t('modes.delimited.sortDescending')
    sortDescBtn.append(h('span', 'wb-fmt-text-glyph', 'Z↓A'))
    sortDescBtn.addEventListener('click', () => {
      if (!gridView) return
      if (gridView.isEditing) gridView.commitEdit()
      const sel = currentSelectionSnapshot()
      sortRangeByColumn(model, history, model.activeSheetIndex, sel, gridView.active.c, 'desc')
      gridView.render()
      markEditedFromGrid()
    })
    sortDescBtnEl = sortDescBtn

    // Auto-Filter, Freeze Panes
    filterToggleBtn = makeIconTool('filter', t('modes.delimited.toggleAutoFilter'), () => toggleAutoFilter())
    const freezeBtn = makeIconTool('freeze', t('modes.delimited.freezePanes'), (btn) => void openFreezeMenu(btn))
    freezeBtnEl = freezeBtn

    tools.append(
      boldBtn,
      italicBtn,
      h('span', 'wb-strip-divider'),
      numFmtBtn,
      incDecBtn,
      decDecBtn,
      h('span', 'wb-strip-divider'),
      textColBtn,
      fillColBtn,
      borderBtn,
      mergeBtn,
      h('span', 'wb-strip-divider'),
      alignLeftBtn,
      alignCenterBtn,
      alignRightBtn,
      wrapBtn,
      h('span', 'wb-strip-divider'),
      sortAscBtn,
      sortDescBtn,
      filterToggleBtn,
      freezeBtn
    )

    strip.append(nameBox, fxBtn, fWrap, h('span', 'wb-strip-divider'), tools)
    return strip
  }

  // ── Quick Menus & Popovers (Number Format, Color Swatches, Borders, Freeze, Aa) ──

  function closeAnyPopover(): void {
    if (openPopoverCleanup) {
      openPopoverCleanup()
      openPopoverCleanup = null
    }
    aaToolbarBtn?.setAttribute('aria-expanded', 'false')
  }

  async function openNumberFormatMenu(btn: HTMLElement): Promise<void> {
    const sheet = activeSheet()
    const curFmt = gridView
      ? sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))?.style?.numFmt
      : undefined

    const items: RichMenuItem[] = NUMBER_FORMAT_PRESETS.map((p) => ({
      id: p.id,
      label: numFmtPresetLabel(p.id, p.label),
      hint: numFmtPresetSample(p.id, p.sample),
      checked: (p.numFmt ?? undefined) === (curFmt ?? undefined)
    }))
    items.push(
      { separator: true },
      { id: 'inc-dec', label: t('modes.delimited.increaseDecimalsMenu') },
      { id: 'dec-dec', label: t('modes.delimited.decreaseDecimalsMenu') }
    )

    const picked = await showContextMenu(items, anchorFromElement(btn))
    if (!picked) return
    if (picked === 'inc-dec') {
      stepDecimals(1)
      return
    }
    if (picked === 'dec-dec') {
      stepDecimals(-1)
      return
    }
    const preset = NUMBER_FORMAT_PRESETS.find((p) => p.id === picked)
    if (preset) applyNumFmtToSelection(preset.numFmt)
  }

  async function openBordersMenu(btn: HTMLElement): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'all', label: t('modes.delimited.borderAll'), icon: 'table' },
      { id: 'outside', label: t('modes.delimited.borderOutside') },
      { id: 'thick-box', label: t('modes.delimited.borderThickBox') },
      { separator: true },
      { id: 'top', label: t('modes.delimited.borderTop') },
      { id: 'bottom', label: t('modes.delimited.borderBottom') },
      { id: 'top-double-bottom', label: t('modes.delimited.borderTopDoubleBottom') },
      { separator: true },
      { id: 'none', label: t('modes.delimited.borderClear'), icon: 'close' }
    ]
    const picked = await showContextMenu(items, anchorFromElement(btn))
    if (!picked || !gridView) return
    if (gridView.isEditing) gridView.commitEdit()
    const sel = currentSelectionSnapshot()
    applyRangeBorders(model, history, model.activeSheetIndex, sel, picked as BorderPreset)
    gridView.render()
    markEditedFromGrid()
  }

  async function openFreezeMenu(btn: HTMLElement): Promise<void> {
    const sheet = activeSheet()
    const act = gridView?.active ?? { r: 0, c: 0 }
    const cellLbl = formatA1(act.r, act.c)
    const items: RichMenuItem[] = [
      {
        id: 'top-row',
        label: t('modes.delimited.freezeTopRow'),
        checked: sheet.freezeRow === 1 && sheet.freezeCol === 0
      },
      {
        id: 'first-col',
        label: t('modes.delimited.freezeFirstCol'),
        checked: sheet.freezeRow === 0 && sheet.freezeCol === 1
      },
      {
        id: 'up-to-cell',
        label: t('modes.delimited.freezeUpToCell', { cell: cellLbl }),
        enabled: act.r > 0 || act.c > 0,
        checked: (act.r > 0 || act.c > 0) && sheet.freezeRow === act.r && sheet.freezeCol === act.c
      },
      { separator: true },
      {
        id: 'unfreeze',
        label: t('modes.delimited.unfreezePanes'),
        enabled: sheet.freezeRow > 0 || sheet.freezeCol > 0
      }
    ]
    const picked = await showContextMenu(items, anchorFromElement(btn))
    if (!picked) return
    const sel = currentSelectionSnapshot()
    runStructuralTransaction(model, history, 'Freeze Panes', sel, () => {
      if (picked === 'top-row') {
        sheet.freezeRow = 1
        sheet.freezeCol = 0
      } else if (picked === 'first-col') {
        sheet.freezeRow = 0
        sheet.freezeCol = 1
      } else if (picked === 'up-to-cell') {
        sheet.freezeRow = act.r
        sheet.freezeCol = act.c
      } else if (picked === 'unfreeze') {
        sheet.freezeRow = 0
        sheet.freezeCol = 0
      }
    })
    gridView?.invalidateLayout()
    gridView?.render()
    markEditedFromGrid()
  }

  function openColorSwatchPopover(kind: 'textColor' | 'fillColor', anchorBtn: HTMLElement): void {
    closeAnyPopover()
    const pop = h('div', 'wb-popover wb-color-popover')
    pop.dataset.ownKeys = '1'
    pop.append(h('div', 'wb-pop-label', kind === 'textColor' ? t('modes.delimited.textColor') : t('modes.delimited.fillColor')))

    const grid = h('div', 'wb-swatch-grid')
    for (const hex of SWATCH_COLORS) {
      const b = h('button', 'wb-swatch-btn')
      b.type = 'button'
      b.title = hex
      b.style.background = hex
      b.addEventListener('click', () => {
        closeAnyPopover()
        applyColorToSelection(kind, hex)
      })
      grid.append(b)
    }

    const customRow = h('div', 'wb-find-row')
    const hexInput = h('input', 'wb-find-input')
    hexInput.type = 'text'
    hexInput.placeholder = '#RRGGBB'
    hexInput.value = kind === 'textColor' ? currentTextColor : currentFillColor
    hexInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const parsed = normalizeHexColor(hexInput.value)
        if (parsed) {
          closeAnyPopover()
          applyColorToSelection(kind, parsed)
        }
      }
    })
    const clearBtn = h('button', 'wb-mini-btn', t('common.clear'))
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', () => {
      closeAnyPopover()
      applyColorToSelection(kind, undefined)
    })
    customRow.append(hexInput, clearBtn)

    pop.append(grid, customRow)
    document.body.append(pop)

    const r = anchorBtn.getBoundingClientRect()
    pop.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - 206)))}px`
    pop.style.top = `${Math.round(Math.min(window.innerHeight - 200, r.bottom + 5))}px`

    const onOutside = (ev: MouseEvent): void => {
      if (!pop.contains(ev.target as Node) && !anchorBtn.contains(ev.target as Node)) {
        closeAnyPopover()
      }
    }
    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') closeAnyPopover()
    }
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onEsc, true)
    openPopoverCleanup = () => {
      document.removeEventListener('mousedown', onOutside, true)
      document.removeEventListener('keydown', onEsc, true)
      pop.remove()
    }
  }

  function toggleAaPopover(): void {
    if (openPopoverCleanup) {
      closeAnyPopover()
      return
    }
    if (!aaToolbarBtn) return

    const pop = h('div', 'wb-popover wb-aa-popover')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', t('modes.delimited.displayAndExport'))
    pop.dataset.ownKeys = '1'

    // 1. Grid Theme (`Adaptive` vs `Paper White`)
    const themeGroup = h('div', 'wb-pop-group')
    themeGroup.append(h('div', 'wb-pop-label', t('modes.delimited.gridSurface')))
    const themeSeg = h('div', 'wb-pop-seg')
    for (const [id, lbl] of [
      ['adaptive', t('modes.delimited.themeAdaptive')],
      ['paper', t('modes.delimited.themePaper')]
    ] as const) {
      const b = h('button', `wb-pop-seg-btn${gridTheme === id ? ' is-active' : ''}`, lbl)
      b.type = 'button'
      b.addEventListener('click', () => {
        gridTheme = id
        for (const ch of themeSeg.children) ch.classList.remove('is-active')
        b.classList.add('is-active')
        applyRootAttributes()
      })
      themeSeg.append(b)
    }
    themeGroup.append(themeSeg)

    // 2. Row Density (`Compact 22px` / `Default 26px` / `Relaxed 32px`)
    const densGroup = h('div', 'wb-pop-group')
    densGroup.append(h('div', 'wb-pop-label', t('modes.delimited.rowDensity')))
    const densSeg = h('div', 'wb-pop-seg')
    for (const [id, lbl] of [
      ['compact', t('modes.delimited.densityCompact')],
      ['default', t('modes.delimited.densityDefault')],
      ['relaxed', t('modes.delimited.densityRelaxed')]
    ] as const) {
      const b = h('button', `wb-pop-seg-btn${density === id ? ' is-active' : ''}`, lbl)
      b.type = 'button'
      b.addEventListener('click', () => {
        density = id
        for (const ch of densSeg.children) ch.classList.remove('is-active')
        b.classList.add('is-active')
        gridView?.invalidateLayout()
        gridView?.render()
      })
      densSeg.append(b)
    }
    densGroup.append(densSeg)

    // 3. CSV Delimiter Selector (for delimited files)
    let delimGroup: HTMLElement | null = null
    if (isTextDoc) {
      delimGroup = h('div', 'wb-pop-group')
      delimGroup.append(h('div', 'wb-pop-label', t('modes.delimited.fieldDelimiter')))
      const dSeg = h('div', 'wb-pop-seg')
      const delims: Array<[DelimiterChar, string]> = [
        [',', t('modes.delimited.delimiterComma')],
        ['\t', t('modes.delimited.delimiterTab')],
        ['|', t('modes.delimited.delimiterPipe')],
        [';', t('modes.delimited.delimiterSemi')]
      ]
      for (const [d, lbl] of delims) {
        const b = h('button', `wb-pop-seg-btn${model.delimiter === d ? ' is-active' : ''}`, lbl)
        b.type = 'button'
        b.addEventListener('click', () => {
          if (model.delimiter === d) return
          model.delimiter = d
          clearDelimitedRawTokens(activeSheet())
          for (const ch of dSeg.children) ch.classList.remove('is-active')
          b.classList.add('is-active')
          markEditedFromGrid()
        })
        dSeg.append(b)
      }
      delimGroup.append(dSeg)
    }

    // 4. Toggles: Show Formulas & Show Gridlines
    const makeSwitch = (label: string, initial: boolean, onChange: (val: boolean) => void): HTMLElement => {
      const row = h('label', 'wb-pop-toggle')
      const sw = document.createElement('input')
      sw.type = 'checkbox'
      sw.className = 'wb-pop-switch'
      sw.checked = initial
      sw.addEventListener('change', () => onChange(sw.checked))
      row.append(h('span', '', label), sw)
      return row
    }

    const toggles = h('div', 'wb-pop-group')
    toggles.style.gap = '7px'
    toggles.append(
      makeSwitch(t('modes.delimited.showFormulas'), showFormulas, (next) => {
        showFormulas = next
        gridView?.render()
      }),
      makeSwitch(t('modes.delimited.showGridlines'), showGridlines, (next) => {
        showGridlines = next
        applyRootAttributes()
      })
    )

    // 5. Exports
    const actions = h('div', 'wb-pop-actions')
    const addAct = (label: string, icon: Parameters<typeof svgIcon>[0], fn: () => void): void => {
      const b = h('button', 'wb-pop-act-btn')
      b.type = 'button'
      b.append(svgIcon(icon, 'ic-xs'), h('span', '', label))
      b.addEventListener('click', () => {
        closeAnyPopover()
        fn()
      })
      actions.append(b)
    }

    addAct(t('modes.delimited.exportActiveCsv'), 'download', () => void runExportCsv())
    addAct(t('modes.delimited.exportMarkdownTable'), 'fileMd', () => void runExportMarkdown())
    addAct(t('modes.delimited.exportJson'), 'fileJson', () => void runExportJson())
    addAct(t('modes.delimited.exportHtml'), 'export', () => void runExportHtml())
    addAct(t('modes.delimited.printSavePdf'), 'printer', () => runPrintPdf())

    pop.append(
      themeGroup,
      densGroup,
      ...(delimGroup ? [delimGroup] : []),
      h('div', 'wb-pop-sep'),
      toggles,
      h('div', 'wb-pop-sep'),
      actions
    )
    document.body.append(pop)

    const r = aaToolbarBtn.getBoundingClientRect()
    const left = Math.max(8, Math.min(r.right - 268, window.innerWidth - 278))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 420) - 8, r.bottom + 6)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`
    aaToolbarBtn.setAttribute('aria-expanded', 'true')

    const onOutside = (ev: MouseEvent): void => {
      if (!pop.contains(ev.target as Node) && !aaToolbarBtn?.contains(ev.target as Node)) {
        closeAnyPopover()
      }
    }
    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') closeAnyPopover()
    }
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onEsc, true)
    openPopoverCleanup = () => {
      document.removeEventListener('mousedown', onOutside, true)
      document.removeEventListener('keydown', onEsc, true)
      pop.remove()
    }
  }

  // ── Exports ────────────────────────────────────────────────────────────────

  function docStem(): string {
    const raw = ctx.doc.untitled || basename(ctx.doc.path) || 'table'
    const dot = raw.lastIndexOf('.')
    return dot > 0 ? raw.slice(0, dot) : raw
  }

  async function runExportCsv(): Promise<void> {
    if (gridView?.isEditing) gridView.commitEdit()
    const csv = formatRangeAsDelimited(activeSheet(), undefined, ',')
    await ctx.exportBytes(`${docStem()}-${activeSheet().name}.csv`, new TextEncoder().encode(csv), [
      { name: t('modes.delimited.filterCsv'), extensions: ['csv'] }
    ])
  }

  async function runExportMarkdown(): Promise<void> {
    if (gridView?.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const range =
      gridView && (gridView.range.endRow > gridView.range.startRow || gridView.range.endCol > gridView.range.startCol)
        ? gridView.range
        : undefined
    const md = formatRangeAsMarkdownTable(sheet, range, { showFormulas })
    await ctx.exportBytes(`${docStem()}-${sheet.name}.md`, new TextEncoder().encode(md + '\n'), [
      { name: t('modes.delimited.filterMarkdown'), extensions: ['md'] }
    ])
  }

  async function runExportJson(): Promise<void> {
    if (gridView?.isEditing) gridView.commitEdit()
    const sheet = activeSheet()
    const range =
      gridView && (gridView.range.endRow > gridView.range.startRow || gridView.range.endCol > gridView.range.startCol)
        ? gridView.range
        : undefined
    const json = formatRangeAsJson(sheet, range)
    await ctx.exportBytes(`${docStem()}-${sheet.name}.json`, new TextEncoder().encode(json + '\n'), [
      { name: t('modes.delimited.filterJson'), extensions: ['json'] }
    ])
  }

  async function runExportHtml(): Promise<void> {
    if (gridView?.isEditing) gridView.commitEdit()
    const html = buildStandaloneSheetHtml(model, model.activeSheetIndex, docStem(), { showFormulas })
    await ctx.exportHtml(`${docStem()}.html`, html)
  }

  function runPrintPdf(): void {
    if (gridView?.isEditing) gridView.commitEdit()
    const html = buildStandaloneSheetHtml(model, model.activeSheetIndex, docStem(), { showFormulas })
    triggerSheetPrint(html)
  }

  function triggerSheetPrint(standaloneHtml: string): void {
    let surface = document.getElementById('wb-print-surface')
    if (!surface) {
      surface = h('div')
      surface.id = 'wb-print-surface'
      document.body.append(surface)
    }
    const bodyMatch = /<body>([\s\S]*)<\/body>/i.exec(standaloneHtml)
    surface.innerHTML = bodyMatch ? bodyMatch[1] : standaloneHtml
    document.body.classList.add('wb-printing')
    const cleanup = (): void => {
      document.body.classList.remove('wb-printing')
      surface?.replaceChildren()
      window.removeEventListener('afterprint', cleanup)
    }
    window.addEventListener('afterprint', cleanup)
    window.print()
    window.setTimeout(cleanup, 1200)
  }

  // ── Grid Context Menu (`showContextMenu`) ──────────────────────────────────

  async function openGridContextMenu(
    anchor: { x: number; y: number },
    target: { kind: 'cell' | 'row' | 'col'; r: number; c: number }
  ): Promise<void> {
    if (!gridView) return
    const sheet = activeSheet()
    const sel = currentSelectionSnapshot()
    const rowSpan = sel.range.endRow - sel.range.startRow + 1
    const colSpan = sel.range.endCol - sel.range.startCol + 1
    const activeNote = sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))?.note

    const items: RichMenuItem[] = [
      { id: 'cut', label: t('common.cut'), icon: 'scissors', accel: 'Mod+X' },
      { id: 'copy', label: t('common.copy'), icon: 'copy', accel: 'Mod+C' },
      { id: 'paste', label: t('common.paste'), icon: 'clipboard', accel: 'Mod+V' },
      { id: 'paste-values', label: t('modes.delimited.pasteValuesOnly'), icon: 'clipboard', accel: 'Mod+Shift+V' },
      { separator: true },
      { id: 'ins-row-above', label: t('modes.delimited.insertRowAbove'), icon: 'plus' },
      { id: 'ins-row-below', label: t('modes.delimited.insertRowBelow'), icon: 'plus' },
      { id: 'ins-col-left', label: t('modes.delimited.insertColLeft'), icon: 'plus' },
      { id: 'ins-col-right', label: t('modes.delimited.insertColRight'), icon: 'plus' },
      {
        id: 'del-rows',
        label: t('modes.delimited.deleteRows', { count: rowSpan }),
        icon: 'trash',
        danger: true
      },
      {
        id: 'del-cols',
        label: t('modes.delimited.deleteCols', { count: colSpan }),
        icon: 'trash',
        danger: true
      },
      { separator: true },
      { id: 'clear-contents', label: t('modes.delimited.clearContents'), accel: 'Delete' },
      { id: 'clear-formats', label: t('modes.delimited.clearFormatting') },
      {
        id: 'note',
        label: activeNote ? t('modes.delimited.editCellNote') : t('modes.delimited.addCellNote'),
        icon: 'comment'
      },
      { separator: true },
      { id: 'sort-asc', label: t('modes.delimited.sortAscending') },
      { id: 'sort-desc', label: t('modes.delimited.sortDescending') },
      { separator: true },
      { id: 'copy-md', label: t('modes.delimited.copyAsMarkdown'), icon: 'fileMd' },
      { id: 'copy-json', label: t('modes.delimited.copyAsJsonArray'), icon: 'fileJson' },
      { id: 'copy-csv', label: t('modes.delimited.copyAsCsv'), icon: 'fileSheet' },
      { id: 'copy-tsv', label: t('modes.delimited.copyAsTsv'), icon: 'table' },
      { separator: true },
      {
        id: 'send-agent',
        label: t('modes.delimited.sendRangeToTerminal'),
        icon: 'terminal',
        accel: 'Mod+L',
        enabled: !ctx.doc.untitled
      }
    ]

    const picked = await showContextMenu(items, anchor)
    if (!picked || !gridView) return

    switch (picked) {
      case 'cut':
        handleCopyOrCut(true)
        break
      case 'copy':
        handleCopyOrCut(false)
        break
      case 'paste':
        void handlePaste(false)
        break
      case 'paste-values':
        void handlePaste(true)
        break
      case 'ins-row-above':
        spliceRowsOperation(model, history, model.activeSheetIndex, sel, sel.range.startRow, 1)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'ins-row-below':
        spliceRowsOperation(model, history, model.activeSheetIndex, sel, sel.range.endRow + 1, 1)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'ins-col-left':
        spliceColsOperation(model, history, model.activeSheetIndex, sel, sel.range.startCol, 1)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'ins-col-right':
        spliceColsOperation(model, history, model.activeSheetIndex, sel, sel.range.endCol + 1, 1)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'del-rows':
        spliceRowsOperation(model, history, model.activeSheetIndex, sel, sel.range.startRow, -rowSpan)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'del-cols':
        spliceColsOperation(model, history, model.activeSheetIndex, sel, sel.range.startCol, -colSpan)
        gridView.invalidateLayout()
        gridView.render()
        markEditedFromGrid()
        break
      case 'clear-contents':
        clearSelectedRange(true)
        break
      case 'clear-formats':
        clearSelectedRange(false)
        break
      case 'note':
        gridView.openCellNoteEditor(gridView.active.r, gridView.active.c)
        break
      case 'sort-asc':
        sortRangeByColumn(
          model,
          history,
          model.activeSheetIndex,
          sel,
          target.kind === 'col' ? target.c : gridView.active.c,
          'asc'
        )
        gridView.render()
        markEditedFromGrid()
        break
      case 'sort-desc':
        sortRangeByColumn(
          model,
          history,
          model.activeSheetIndex,
          sel,
          target.kind === 'col' ? target.c : gridView.active.c,
          'desc'
        )
        gridView.render()
        markEditedFromGrid()
        break
      case 'copy-md': {
        const md = formatRangeAsMarkdownTable(sheet, gridView.range, { showFormulas })
        api.clipboard.write(md)
        ctx.notify(t('modes.delimited.copiedAsMarkdown', { range: formatRangeA1(gridView.range) }), 'success')
        break
      }
      case 'copy-json': {
        const json = formatRangeAsJson(sheet, gridView.range)
        api.clipboard.write(json)
        ctx.notify(t('modes.delimited.copiedAsJson', { range: formatRangeA1(gridView.range) }), 'success')
        break
      }
      case 'copy-csv': {
        const csv = formatRangeAsDelimited(sheet, gridView.range, ',')
        api.clipboard.write(csv)
        ctx.notify(t('modes.delimited.copiedAsCsv', { range: formatRangeA1(gridView.range) }), 'success')
        break
      }
      case 'copy-tsv': {
        const tsv = formatRangeAsDelimited(sheet, gridView.range, '\t')
        api.clipboard.write(tsv)
        ctx.notify(t('modes.delimited.copiedAsTsv', { range: formatRangeA1(gridView.range) }), 'success')
        break
      }
      case 'send-agent':
        ctx.sendSelection?.()
        break
    }
  }

  // ── Multi-Sheet Bottom Tab Strip ───────────────────────────────────────────

  function switchActiveSheet(nextIndex: number, forFormulaPointing = false): void {
    if (nextIndex < 0 || nextIndex >= model.sheets.length || nextIndex === model.activeSheetIndex) {
      return
    }
    if (!forFormulaPointing && gridView?.isEditing) {
      if (gridView.currentDraft.startsWith('=')) {
        // Switching sheet while editing a formula enters cross-sheet formula pointing!
        forFormulaPointing = true
      } else {
        gridView.commitEdit()
      }
    }

    model.activeSheetIndex = nextIndex
    if (gridView) {
      gridView.invalidateLayout()
      if (!forFormulaPointing) {
        gridView.selectCell(0, 0, false, true)
      } else {
        gridView.render()
      }
    }
    refreshAllUi()
  }

  function renderSheetTabStrip(): void {
    if (!sheetTabsEl) return
    sheetTabsEl.replaceChildren()

    model.sheets.forEach((sh, idx) => {
      if (sh.hidden) return
      const tab = h('button', `wb-sheet-tab${idx === model.activeSheetIndex ? ' is-active' : ''}`)
      tab.type = 'button'
      if (sh.tabColor) {
        const dot = h('span', 'wb-sheet-color-dot')
        dot.style.background = sh.tabColor
        tab.append(dot)
        if (idx === model.activeSheetIndex) {
          tab.style.boxShadow = `inset 0 -2px 0 ${sh.tabColor}`
        }
      }
      const lbl = h('span', '', sh.name)
      tab.append(lbl)

      tab.addEventListener('mousedown', (e) => {
        // Prevent focus loss when pointing formulas across sheets
        if (gridView?.isEditing && gridView.currentDraft.startsWith('=')) {
          e.preventDefault()
        }
      })
      tab.addEventListener('click', () => switchActiveSheet(idx))
      tab.addEventListener('dblclick', (e) => {
        e.stopPropagation()
        startInlineSheetRename(tab, idx)
      })
      tab.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        void openSheetTabContextMenu(idx, { x: e.clientX, y: e.clientY })
      })

      sheetTabsEl!.append(tab)
    })
  }

  function startInlineSheetRename(tabBtn: HTMLElement, sheetIndex: number): void {
    const sh = model.sheets[sheetIndex]
    if (!sh) return
    const inp = h('input', 'wb-sheet-rename-input')
    inp.type = 'text'
    inp.value = sh.name
    inp.dataset.ownKeys = '1'
    tabBtn.replaceChildren(inp)
    inp.focus()
    inp.select()

    let done = false
    const finish = (commit: boolean): void => {
      if (done) return
      done = true
      if (commit) {
        const ok = renameWorksheetOp(
          model,
          history,
          currentSelectionSnapshot(),
          sheetIndex,
          inp.value
        )
        if (ok) markEditedFromGrid()
      }
      renderSheetTabStrip()
      renderRail()
    }

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        finish(false)
      }
    })
    inp.addEventListener('blur', () => finish(true))
  }

  async function openSheetTabContextMenu(
    sheetIndex: number,
    anchor: { x: number; y: number }
  ): Promise<void> {
    const sh = model.sheets[sheetIndex]
    if (!sh) return
    const visibleCount = model.sheets.filter((s) => !s.hidden).length
    const hiddenSheets = model.sheets
      .map((s, idx) => ({ s, idx }))
      .filter((x) => x.s.hidden)

    const items: RichMenuItem[] = [
      { id: 'rename', label: t('modes.delimited.renameSheet'), icon: 'edit' },
      {
        id: 'duplicate',
        label: t('modes.delimited.duplicateSheet'),
        icon: 'copy',
        enabled: !isTextDoc
      },
      {
        id: 'move-left',
        label: t('modes.delimited.moveLeft'),
        icon: 'arrowLeft',
        enabled: sheetIndex > 0
      },
      {
        id: 'move-right',
        label: t('modes.delimited.moveRight'),
        icon: 'arrowRight',
        enabled: sheetIndex < model.sheets.length - 1
      },
      {
        label: t('modes.delimited.tabColor'),
        icon: 'palette',
        submenu: TAB_COLORS.map((tc) => ({
          id: `color:${tc.id}`,
          label: t(tc.labelKey),
          checked: (sh.tabColor ?? undefined) === tc.hex
        }))
      },
      { separator: true },
      {
        id: 'hide',
        label: t('modes.delimited.hideSheet'),
        enabled: visibleCount > 1 && !isTextDoc
      },
      ...(hiddenSheets.length > 0
        ? [
            {
              label: t('modes.delimited.unhideSheetCount', { count: hiddenSheets.length }),
              submenu: hiddenSheets.map((hItem) => ({
                id: `unhide:${hItem.idx}`,
                label: hItem.s.name
              }))
            }
          ]
        : []),
      { separator: true },
      {
        id: 'delete',
        label: t('modes.delimited.deleteSheet'),
        icon: 'trash',
        danger: true,
        enabled: visibleCount > 1 && !isTextDoc
      }
    ]

    const picked = await showContextMenu(items, anchor)
    if (!picked) return
    const sel = currentSelectionSnapshot()

    if (picked === 'rename') {
      const btn = sheetTabsEl?.children[
        model.sheets.slice(0, sheetIndex).filter((s) => !s.hidden).length
      ] as HTMLElement | undefined
      if (btn) startInlineSheetRename(btn, sheetIndex)
    } else if (picked === 'duplicate') {
      applySelectionSnapshot(duplicateWorksheetOp(model, history, sel, sheetIndex))
      markEditedFromGrid()
    } else if (picked === 'move-left') {
      applySelectionSnapshot(moveWorksheetOp(model, history, sel, sheetIndex, sheetIndex - 1))
      markEditedFromGrid()
    } else if (picked === 'move-right') {
      applySelectionSnapshot(moveWorksheetOp(model, history, sel, sheetIndex, sheetIndex + 1))
      markEditedFromGrid()
    } else if (picked.startsWith('color:')) {
      const cId = picked.slice(6)
      const entry = TAB_COLORS.find((tc) => tc.id === cId)
      runStructuralTransaction(model, history, 'Tab Color', sel, () => {
        sh.tabColor = entry?.hex
      })
      markEditedFromGrid()
    } else if (picked === 'hide') {
      runStructuralTransaction(model, history, 'Hide Sheet', sel, () => {
        sh.hidden = true
        if (model.activeSheetIndex === sheetIndex) {
          const nextVis = model.sheets.findIndex((s) => !s.hidden)
          if (nextVis >= 0) model.activeSheetIndex = nextVis
        }
      })
      gridView?.invalidateLayout()
      markEditedFromGrid()
    } else if (picked.startsWith('unhide:')) {
      const targetIdx = Number(picked.slice(7))
      runStructuralTransaction(model, history, 'Unhide Sheet', sel, () => {
        if (model.sheets[targetIdx]) {
          model.sheets[targetIdx].hidden = false
          model.activeSheetIndex = targetIdx
        }
      })
      gridView?.invalidateLayout()
      markEditedFromGrid()
    } else if (picked === 'delete') {
      const next = deleteWorksheetOp(model, history, sel, sheetIndex)
      if (next) {
        applySelectionSnapshot(next)
        markEditedFromGrid()
      }
    }
  }

  // ── Floating Find & Replace Bar (`Mod+F`) ──────────────────────────────────

  function buildFindBar(): HTMLDivElement {
    const bar = h('div', 'wb-find-bar')
    bar.hidden = true
    bar.dataset.ownKeys = '1'

    const row1 = h('div', 'wb-find-row')
    const toggleReplaceBtn = h('button', 'wb-icon-btn')
    toggleReplaceBtn.type = 'button'
    toggleReplaceBtn.title = t('modes.delimited.toggleReplace')
    toggleReplaceBtn.append(svgIcon('chevronRight', 'ic-xs'))
    findToggleReplaceBtn = toggleReplaceBtn

    const fInput = h('input', 'wb-find-input')
    fInput.type = 'text'
    fInput.placeholder = t('modes.delimited.findPlaceholder')
    findInputEl = fInput

    const scopeSeg = h('div', 'wb-seg')
    const sheetBtn = h('button', 'wb-seg-btn is-active', t('modes.delimited.scopeSheet'))
    sheetBtn.type = 'button'
    sheetBtn.title = t('modes.delimited.scopeSheetTip')
    findScopeSheetBtn = sheetBtn
    const wbBtn = h('button', 'wb-seg-btn', t('modes.delimited.scopeAll'))
    wbBtn.type = 'button'
    wbBtn.title = t('modes.delimited.scopeAllTip')
    findScopeWbBtn = wbBtn

    sheetBtn.addEventListener('click', () => {
      findScope = 'sheet'
      sheetBtn.classList.add('is-active')
      wbBtn.classList.remove('is-active')
      recomputeSearchMatches(true)
    })
    wbBtn.addEventListener('click', () => {
      findScope = 'workbook'
      wbBtn.classList.add('is-active')
      sheetBtn.classList.remove('is-active')
      recomputeSearchMatches(true)
    })
    scopeSeg.append(sheetBtn, wbBtn)

    findCountEl = h('span', 'wb-find-count', '0/0')

    const prevBtn = h('button', 'wb-icon-btn')
    prevBtn.type = 'button'
    prevBtn.title = t('modes.delimited.prevMatchTip')
    prevBtn.append(svgIcon('chevronUp', 'ic-xs'))
    prevBtn.addEventListener('click', () => stepFindMatch(-1))
    findPrevBtn = prevBtn

    const nextBtn = h('button', 'wb-icon-btn')
    nextBtn.type = 'button'
    nextBtn.title = t('modes.delimited.nextMatchTip')
    nextBtn.append(svgIcon('chevronDown', 'ic-xs'))
    nextBtn.addEventListener('click', () => stepFindMatch(1))
    findNextBtn = nextBtn

    const closeBtn = h('button', 'wb-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.delimited.closeTip')
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => closeFindBar())
    findCloseBtn = closeBtn

    row1.append(toggleReplaceBtn, fInput, scopeSeg, findCountEl, prevBtn, nextBtn, closeBtn)

    const row2 = h('div', 'wb-find-row')
    row2.hidden = true
    replaceRowEl = row2

    const rInput = h('input', 'wb-find-input')
    rInput.type = 'text'
    rInput.placeholder = t('modes.delimited.replacePlaceholder')
    replaceInputEl = rInput

    const repOneBtn = h('button', 'wb-mini-btn', t('modes.delimited.replace'))
    repOneBtn.type = 'button'
    repOneBtn.addEventListener('click', () => runReplace(false))
    replaceOneBtn = repOneBtn

    const repAllBtn = h('button', 'wb-mini-btn', t('modes.delimited.replaceAllShort'))
    repAllBtn.type = 'button'
    repAllBtn.title = t('modes.delimited.replaceAllTip')
    repAllBtn.addEventListener('click', () => runReplace(true))
    replaceAllBtn = repAllBtn

    row2.append(rInput, repOneBtn, repAllBtn)

    toggleReplaceBtn.addEventListener('click', () => {
      row2.hidden = !row2.hidden
      toggleReplaceBtn.replaceChildren(
        svgIcon(row2.hidden ? 'chevronRight' : 'chevronDown', 'ic-xs')
      )
    })

    fInput.addEventListener('input', () => recomputeSearchMatches(true))
    fInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        stepFindMatch(e.shiftKey ? -1 : 1)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        closeFindBar()
      }
    })
    rInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        runReplace(false)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        closeFindBar()
      }
    })

    bar.append(row1, row2)
    return bar
  }

  function openFindBar(withReplace = false): void {
    if (isTextDoc && viewMode === 'source' && cmView) {
      openSearchPanel(cmView)
      return
    }
    if (!findBarEl || !findInputEl) return
    findBarEl.hidden = false
    if (withReplace && replaceRowEl) {
      replaceRowEl.hidden = false
    }
    findInputEl.focus()
    findInputEl.select()
    recomputeSearchMatches(false)
  }

  function closeFindBar(): void {
    if (!findBarEl) return
    findBarEl.hidden = true
    findMatches = []
    findCurrentIdx = -1
    gridView?.setSearchHighlights([], -1, model.activeSheetIndex)
    gridView?.focus()
  }

  function recomputeSearchMatches(jumpToFirst: boolean): void {
    const q = findInputEl?.value ?? ''
    if (!q) {
      findMatches = []
      findCurrentIdx = -1
      if (findCountEl) findCountEl.textContent = '0/0'
      gridView?.setSearchHighlights([], -1, model.activeSheetIndex)
      return
    }
    findMatches = findInWorkbook(model, q, {
      scope: findScope,
      activeSheetIndex: model.activeSheetIndex,
      showFormulas
    })
    if (findMatches.length === 0) {
      findCurrentIdx = -1
      if (findCountEl) findCountEl.textContent = '0/0'
      gridView?.setSearchHighlights([], -1, model.activeSheetIndex)
      return
    }
    if (findCurrentIdx < 0 || findCurrentIdx >= findMatches.length || jumpToFirst) {
      findCurrentIdx = 0
    }
    if (findCountEl) {
      findCountEl.textContent = `${findCurrentIdx + 1}/${findMatches.length}`
    }
    if (jumpToFirst) {
      focusSearchMatch(findMatches[findCurrentIdx])
    }
    gridView?.setSearchHighlights(findMatches, findCurrentIdx, model.activeSheetIndex)
  }

  function stepFindMatch(dir: 1 | -1): void {
    if (findMatches.length === 0) {
      recomputeSearchMatches(true)
      return
    }
    findCurrentIdx = (findCurrentIdx + dir + findMatches.length) % findMatches.length
    if (findCountEl) {
      findCountEl.textContent = `${findCurrentIdx + 1}/${findMatches.length}`
    }
    focusSearchMatch(findMatches[findCurrentIdx])
    gridView?.setSearchHighlights(findMatches, findCurrentIdx, model.activeSheetIndex)
  }

  function focusSearchMatch(m: WorkbookSearchMatch): void {
    if (m.sheetIndex !== model.activeSheetIndex) {
      model.activeSheetIndex = m.sheetIndex
      gridView?.invalidateLayout()
      renderSheetTabStrip()
    }
    gridView?.selectCell(m.r, m.c, false, true)
  }

  function runReplace(all: boolean): void {
    const q = findInputEl?.value ?? ''
    const rep = replaceInputEl?.value ?? ''
    if (!q || findMatches.length === 0) return

    const targets = all
      ? findMatches
      : findCurrentIdx >= 0 && findMatches[findCurrentIdx]
        ? [findMatches[findCurrentIdx]]
        : []
    if (targets.length === 0) return

    const replaced = replaceMatchesInWorkbook(
      model,
      history,
      currentSelectionSnapshot(),
      targets,
      q,
      rep
    )
    if (replaced > 0) {
      markEditedFromGrid()
      recomputeSearchMatches(true)
      if (all) ctx.notify(t('modes.delimited.replacedOccurrences', { count: replaced }), 'info')
    }
  }

  // ── Chrome Slots Builders (`toolbar`, `rail`, `status`) ────────────────────

  function buildToolbar(toolbarSlot: HTMLElement): void {
    viewSegBtns.clear()
    const wrap = h('div', 'wb-toolbar')

    if (isTextDoc) {
      const seg = h('div', 'wb-seg')
      seg.setAttribute('role', 'group')
      seg.setAttribute('aria-label', t('modes.delimited.viewModeAria'))
      for (const [id, label, tip] of [
        ['grid', t('modes.delimited.viewGrid'), t('modes.delimited.viewGridTip')],
        ['split', t('modes.delimited.viewSplit'), t('modes.delimited.viewSplitTip')],
        ['source', t('modes.delimited.viewSource'), t('modes.delimited.viewSourceTip')]
      ] as const) {
        const b = h('button', `wb-seg-btn${viewMode === id ? ' is-active' : ''}`, label)
        b.type = 'button'
        b.title = tip
        b.setAttribute('aria-pressed', String(viewMode === id))
        b.addEventListener('click', () => setViewMode(id))
        viewSegBtns.set(id, b)
        seg.append(b)
      }
      wrap.append(seg)
    }

    const fxBtn = h('button', 'ed-tb-btn ed-tb-icon')
    fxBtn.type = 'button'
    fxBtn.title = t('modes.delimited.toggleFormulaBarTip')
    fxBtn.setAttribute('aria-label', t('modes.delimited.toggleFormulaBarAria'))
    fxBtn.setAttribute('aria-pressed', String(formulaBarOpen))
    fxBtn.append(svgIcon('fx', 'ed-tb-ic'))
    fxBtn.addEventListener('click', () => {
      formulaBarOpen = !formulaBarOpen
      fxBtn.setAttribute('aria-pressed', String(formulaBarOpen))
      if (formulaStripEl) {
        formulaStripEl.hidden = !formulaBarOpen || (isTextDoc && viewMode === 'source')
      }
      gridView?.render()
    })
    fxToolbarBtn = fxBtn

    const railBtn = h('button', 'ed-tb-btn ed-tb-icon')
    railBtn.type = 'button'
    railBtn.title = t('modes.delimited.toggleInspectorTip')
    railBtn.setAttribute('aria-label', t('modes.delimited.toggleInspectorAria'))
    railBtn.setAttribute('aria-pressed', String(railOpen))
    railBtn.append(svgIcon('table', 'ed-tb-ic'))
    railBtn.addEventListener('click', () => {
      railOpen = !railOpen
      syncRailVisibility()
    })
    railToolbarBtn = railBtn

    const aaBtn = h('button', 'ed-tb-btn wb-aa-btn', 'Aa')
    aaBtn.type = 'button'
    aaBtn.title = t('modes.delimited.displayOptionsTip')
    aaBtn.setAttribute('aria-haspopup', 'dialog')
    aaBtn.setAttribute('aria-expanded', 'false')
    aaBtn.addEventListener('click', () => toggleAaPopover())
    aaToolbarBtn = aaBtn

    wrap.append(fxBtn, railBtn, aaBtn)
    toolbarSlot.replaceChildren(wrap)
  }

  function buildStatusBar(statusSlot: HTMLElement): void {
    const bar = h('div', 'wb-status')
    const left = h('div', 'wb-status-left')
    const right = h('div', 'wb-status-right')

    statusLeftBtn = h('button', 'wb-status-agg', '')
    statusLeftBtn.type = 'button'
    statusLeftBtn.title = t('modes.delimited.copySummaryTip')
    statusLeftBtn.addEventListener('click', () => {
      if (lastAggregationCopyText) {
        api.clipboard.write(lastAggregationCopyText)
        ctx.notify(t('modes.delimited.copiedValue', { value: lastAggregationCopyText }), 'info')
      }
    })
    left.append(statusLeftBtn)

    statusCellEl = h('span', 'wb-status-cell', 'A1')
    statusBadgeEl = h('span', 'wb-status-badge', formatBadgeLabel(model))
    right.append(statusCellEl, statusBadgeEl)

    bar.append(left, right)
    statusSlot.replaceChildren(bar)
  }

  function syncRailVisibility(): void {
    if (!slots) return
    slots.rail.hidden = !railOpen
    railToolbarBtn?.setAttribute('aria-pressed', String(railOpen))
    if (railOpen) {
      if (!railRootEl) {
        railRootEl = h('div', 'wb-rail')
      }
      if (!railRootEl.isConnected) {
        slots.rail.replaceChildren(railRootEl)
      }
      renderRail()
    }
  }

  function renderRail(): void {
    if (!railOpen || !railRootEl) return
    railRootEl.replaceChildren()

    // Section 1: Sheets List
    const sheetsSec = h('div', 'wb-rail-sec')
    const sHead = h('div', 'wb-rail-head')
    sHead.append(h('span', 'wb-rail-title', t('modes.delimited.railSheetsTitle', { count: model.sheets.length })))
    if (!isTextDoc) {
      const addBtn = h('button', 'wb-icon-btn')
      addBtn.type = 'button'
      addBtn.title = t('modes.delimited.addWorksheet')
      addBtn.append(svgIcon('plus', 'ic-xs'))
      addBtn.addEventListener('click', () => {
        applySelectionSnapshot(addWorksheetOp(model, history, currentSelectionSnapshot()))
        markEditedFromGrid()
      })
      sHead.append(addBtn)
    }
    sheetsSec.append(sHead)

    const sList = h('div', 'wb-rail-sheet-list')
    model.sheets.forEach((sh, idx) => {
      const btn = h('button', `wb-rail-sheet-btn${idx === model.activeSheetIndex ? ' is-active' : ''}`)
      btn.type = 'button'
      const nameWrap = h('span', 'wb-rail-sheet-name')
      if (sh.tabColor) {
        const dot = h('span', 'wb-sheet-color-dot')
        dot.style.background = sh.tabColor
        nameWrap.append(dot)
      }
      nameWrap.append(
        h('span', '', sh.hidden ? t('modes.delimited.sheetHiddenName', { name: sh.name }) : sh.name)
      )
      const bounds = getSheetUsedBounds(sh)
      const dimText =
        bounds.maxRow >= 0 && bounds.maxCol >= 0
          ? `${bounds.maxRow + 1}×${bounds.maxCol + 1}`
          : t('modes.delimited.sheetEmpty')
      btn.append(nameWrap, h('span', 'wb-rail-sheet-dim', dimText))
      btn.addEventListener('click', () => {
        if (sh.hidden) sh.hidden = false
        switchActiveSheet(idx)
      })
      sList.append(btn)
    })
    sheetsSec.append(sList)

    // Section 2: Active Column Inspector
    const colSec = h('div', 'wb-rail-sec')
    const actCol = gridView?.active.c ?? 0
    const stats = computeColumnInspectorStats(activeSheet(), actCol)
    const rawHeaderCell = formatCellDisplay(activeSheet().cells.get(cellKey(0, actCol))).trim()
    const displayHeaderName =
      stats.headerName === `Column ${stats.colLetter}` && rawHeaderCell !== stats.headerName
        ? t('modes.delimited.columnFallbackName', { col: stats.colLetter })
        : stats.headerName

    colSec.append(h('div', 'wb-rail-title', t('modes.delimited.columnInspector')))
    const badgeRow = h('div', 'wb-col-badge-row')
    badgeRow.append(
      h('span', 'wb-col-pill', stats.colLetter),
      h('span', 'wb-col-name', displayHeaderName)
    )
    colSec.append(badgeRow)

    // Data Type Distribution Bar
    if (stats.nonEmptyCount > 0) {
      const bar = h('div', 'wb-type-bar')
      const segments: Array<[number, string, string]> = [
        [stats.typeCounts.number, '#1D9470', t('modes.delimited.typeNum')],
        [stats.typeCounts.text, '#3B82F6', t('modes.delimited.typeText')],
        [stats.typeCounts.date, '#8B5CF6', t('modes.delimited.typeDate')],
        [stats.typeCounts.boolean, '#E69F24', t('modes.delimited.typeBool')],
        [stats.typeCounts.error, '#BF392F', t('modes.delimited.typeErr')]
      ]
      const legend = h('div', 'wb-type-legend')
      for (const [cnt, color, lbl] of segments) {
        if (cnt <= 0) continue
        const seg = h('div')
        seg.style.width = `${((cnt / stats.nonEmptyCount) * 100).toFixed(1)}%`
        seg.style.background = color
        bar.append(seg)
        legend.append(
          h(
            'span',
            '',
            t('modes.delimited.typeLegendItem', {
              label: lbl,
              percent: formatPercent(cnt / stats.nonEmptyCount)
            })
          )
        )
      }
      if (stats.typeCounts.formula > 0) {
        legend.append(h('span', '', t('modes.delimited.typeLegendFormula', { count: stats.typeCounts.formula })))
      }
      colSec.append(bar, legend)
    }

    // Counts & Numeric Summary Grid
    const statGrid = h('div', 'wb-stat-grid')
    const addCard = (label: string, val: string): void => {
      const card = h('div', 'wb-stat-card')
      card.append(h('span', 'wb-stat-lbl', label), h('span', 'wb-stat-val', val))
      card.title = `${label}: ${val}`
      statGrid.append(card)
    }
    addCard(t('modes.delimited.statNonEmpty'), fmtMetric(stats.nonEmptyCount))
    addCard(t('modes.delimited.statEmpty'), fmtMetric(stats.emptyCount))
    addCard(t('modes.delimited.statUnique'), fmtMetric(stats.uniqueCount))
    if (stats.numeric) {
      addCard(t('modes.delimited.statSum'), fmtMetric(stats.numeric.sum))
      addCard(t('modes.delimited.statAverage'), fmtMetric(stats.numeric.avg))
      addCard(t('modes.delimited.statMedian'), fmtMetric(stats.numeric.median))
      addCard(t('modes.delimited.statMin'), fmtMetric(stats.numeric.min))
      addCard(t('modes.delimited.statMax'), fmtMetric(stats.numeric.max))
    }
    colSec.append(statGrid)

    // Top Values Frequency List
    if (stats.topValues.length > 0) {
      const topSec = h('div', 'wb-rail-sec')
      topSec.style.borderBottom = '0'
      topSec.append(h('div', 'wb-rail-title', t('modes.delimited.topValues')))
      const tList = h('div', 'wb-top-list')
      for (const item of stats.topValues) {
        const row = h('div', 'wb-top-item')
        const fill = h('div', 'wb-top-fill')
        fill.style.width = `${Math.max(4, Math.round(item.ratio * 100))}%`
        row.append(
          fill,
          h('span', 'wb-top-val', item.display || t('modes.delimited.emptyValue')),
          h('span', 'wb-top-cnt', formatNumber(item.count))
        )
        tList.append(row)
      }
      topSec.append(tList)
      railRootEl.append(sheetsSec, colSec, topSec)
      return
    }

    railRootEl.append(sheetsSec, colSec)
  }

  // ── Live Formula Bar, Toolbar & Status Bar Sync ────────────────────────────

  function syncFormulaBarDisplay(): void {
    if (!gridView) return
    const sheet = activeSheet()
    const rangeStr = formatRangeA1(gridView.range)

    if (nameBoxEl && document.activeElement !== nameBoxEl) {
      nameBoxEl.value = rangeStr
    }

    const activeCell = sheet.cells.get(cellKey(gridView.active.r, gridView.active.c))
    if (formulaInputEl && !gridView.isEditing) {
      formulaInputEl.value = getCellEditText(activeCell)
    }

    const isFormula =
      gridView.isEditing
        ? gridView.currentDraft.startsWith('=')
        : activeCell?.formula !== undefined
    fxBadgeBtn?.classList.toggle('is-active', isFormula)

    const st = activeCell?.style
    boldBtn?.classList.toggle('is-active', !!st?.bold)
    italicBtn?.classList.toggle('is-active', !!st?.italic)
    wrapBtn?.classList.toggle('is-active', !!st?.wrap)
    alignLeftBtn?.classList.toggle('is-active', st?.hAlign === 'left')
    alignCenterBtn?.classList.toggle('is-active', st?.hAlign === 'center')
    alignRightBtn?.classList.toggle('is-active', st?.hAlign === 'right')
    filterToggleBtn?.classList.toggle('is-active', !!sheet.autoFilter)

    const merge = findMergeAt(sheet, gridView.active.r, gridView.active.c)
    mergeBtn?.classList.toggle('is-active', merge !== null)

    if (numFmtLabelEl) {
      const preset = NUMBER_FORMAT_PRESETS.find((p) => (p.numFmt ?? undefined) === (st?.numFmt ?? undefined))
      numFmtLabelEl.textContent = preset
        ? numFmtPresetLabel(preset.id, preset.label)
        : (st?.numFmt || t('modes.delimited.numFmtGeneral'))
    }
  }

  function syncStatusBar(): void {
    if (!statusLeftBtn || !statusCellEl || !statusBadgeEl) return
    const sheet = activeSheet()
    statusBadgeEl.textContent = formatBadgeLabel(model)

    const selRange = gridView?.range ?? { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    statusCellEl.textContent = formatRangeA1(selRange)

    const isMultiCell = selRange.endRow > selRange.startRow || selRange.endCol > selRange.startCol
    if (isMultiCell) {
      const agg = computeSelectionAggregation(sheet, selRange)
      if (agg.nonEmptyCount >= 2) {
        if (agg.numericCount > 0) {
          const text = t('modes.delimited.statusAggNumeric', {
            sum: fmtMetric(agg.sum),
            avg: fmtMetric(agg.avg),
            count: fmtMetric(agg.nonEmptyCount),
            min: fmtMetric(agg.min),
            max: fmtMetric(agg.max)
          })
          statusLeftBtn.textContent = text
          lastAggregationCopyText = text
          return
        }
        const text = t('modes.delimited.statusAggNonNumeric', {
          count: fmtMetric(agg.nonEmptyCount),
          unique: fmtMetric(agg.uniqueCount)
        })
        statusLeftBtn.textContent = text
        lastAggregationCopyText = text
        return
      }
    }

    const { maxRow, maxCol } = getSheetUsedBounds(sheet)
    const rCnt = maxRow >= 0 ? maxRow + 1 : 0
    const cCnt = maxCol >= 0 ? maxCol + 1 : 0
    const summary =
      model.sheets.length > 1
        ? t('modes.delimited.statusDimensionsWithSheet', {
            rows: rCnt,
            cols: cCnt,
            current: String(model.activeSheetIndex + 1),
            total: String(model.sheets.length)
          })
        : t('modes.delimited.statusDimensions', { rows: rCnt, cols: cCnt })
    statusLeftBtn.textContent = summary
    lastAggregationCopyText = summary
  }

  function refreshAllUi(): void {
    syncFormulaBarDisplay()
    renderSheetTabStrip()
    syncStatusBar()
    if (railOpen) renderRail()
    if (legacyBannerEl) {
      legacyBannerEl.hidden = !model.isLegacyFormat
    }
  }

  function applyRootAttributes(): void {
    if (!rootEl) return
    rootEl.dataset.view = viewMode
    rootEl.dataset.gridTheme = gridTheme
    rootEl.dataset.gridlines = showGridlines ? '1' : '0'
    rootEl.style.setProperty('--wb-split-left', `${Math.round(splitRatio * 1000) / 10}%`)
  }

  function wireSplitSash(sash: HTMLElement): void {
    sash.addEventListener('pointerdown', (e) => {
      if (!rootEl) return
      e.preventDefault()
      sash.setPointerCapture(e.pointerId)
      sash.classList.add('is-dragging')
      const rect = rootEl.getBoundingClientRect()
      const move = (ev: PointerEvent): void => {
        if (rect.width <= 0) return
        splitRatio = Math.max(0.22, Math.min(0.78, (ev.clientX - rect.left) / rect.width))
        applyRootAttributes()
        gridView?.render()
      }
      const up = (): void => {
        sash.classList.remove('is-dragging')
        sash.removeEventListener('pointermove', move)
        sash.removeEventListener('pointerup', up)
        sash.removeEventListener('pointercancel', up)
        sash.removeEventListener('lostpointercapture', up)
      }
      sash.addEventListener('pointermove', move)
      sash.addEventListener('pointerup', up)
      sash.addEventListener('pointercancel', up)
      sash.addEventListener('lostpointercapture', up)
    })
    sash.addEventListener('dblclick', () => {
      splitRatio = 0.5
      applyRootAttributes()
      gridView?.render()
    })
  }

  // ── EditorModeInstance Lifecycle ───────────────────────────────────────────

  function mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
    unmount()
    slots = nextSlots

    const root = h('div', 'wb-root')
    rootEl = root

    // 1. Legacy .xls / .xlsb subtle non-intrusive conversion banner
    const legacyBanner = h('div', 'wb-legacy-banner')
    legacyBanner.hidden = !model.isLegacyFormat
    const legExt = model.format === 'xlsb' ? '.xlsb' : '.xls'
    const saveAsXlsxBtn = h('button', 'wb-legacy-save-btn', t('modes.delimited.saveAsXlsx'))
    saveAsXlsxBtn.type = 'button'
    saveAsXlsxBtn.addEventListener('click', () => {
      void ctx.requestSave({ saveAs: true })
    })
    const legacyMsg = h('span', 'wb-legacy-msg', t('modes.delimited.legacyBannerMsg', { ext: legExt }))
    legacyBanner.append(svgIcon('info', 'ic'), legacyMsg, saveAsXlsxBtn)
    legacyBannerEl = legacyBanner
    legacyMsgEl = legacyMsg
    legacySaveBtn = saveAsXlsxBtn

    // 2. 28px Formula & Quick-Format Bar
    const formulaStrip = buildFormulaAndFormatStrip()
    formulaStripEl = formulaStrip

    // 3. Workspace (optional CM6 Source pane + Split sash + Grid column)
    const workspace = h('div', 'wb-workspace')
    const sourcePane = h('div', 'wb-source-pane')
    sourcePane.hidden = !(isTextDoc && (viewMode === 'source' || viewMode === 'split'))
    sourcePaneEl = sourcePane

    const splitSash = h('div', 'wb-split-sash')
    splitSash.hidden = !(isTextDoc && viewMode === 'split')
    wireSplitSash(splitSash)
    splitSashEl = splitSash

    const gridColumn = h('div', 'wb-grid-column')
    gridColumn.hidden = isTextDoc && viewMode === 'source'

    gridView = new SpreadsheetGridView({
      getWorkbook: () => model,
      getActiveSheetIndex: () => model.activeSheetIndex,
      getDensity: () => density,
      getShowFormulas: () => showFormulas,
      onSelectionChanged: () => {
        syncFormulaBarDisplay()
        syncStatusBar()
        if (railOpen) renderRail()
        ctx.onSelectionChange()
      },
      onCommitCellEdit: (sIdx, r, c, text) => commitCellFromGrid(sIdx, r, c, text),
      onClearRange: (contentsOnly) => clearSelectedRange(contentsOnly),
      onDragFill: (src, full) => {
        const next = applyDragFillRange(
          model,
          history,
          model.activeSheetIndex,
          currentSelectionSnapshot(),
          src,
          full
        )
        applySelectionSnapshot(next)
        markEditedFromGrid()
      },
      onResizeColumn: (col, widthPx) => {
        runStructuralTransaction(model, history, 'Resize Column', currentSelectionSnapshot(), () => {
          activeSheet().colWidths.set(col, widthPx)
        })
        gridView?.invalidateLayout()
        gridView?.render()
        markEditedFromGrid()
      },
      onResizeRow: (row, heightPx) => {
        runStructuralTransaction(model, history, 'Resize Row', currentSelectionSnapshot(), () => {
          activeSheet().rowHeights.set(row, heightPx)
        })
        gridView?.invalidateLayout()
        gridView?.render()
        markEditedFromGrid()
      },
      onCopy: (isCut) => handleCopyOrCut(isCut),
      onPaste: (valuesOnly) => void handlePaste(valuesOnly),
      onUndo: runUndo,
      onRedo: runRedo,
      onFillDown: () => {
        applySelectionSnapshot(
          fillDownSelection(model, history, model.activeSheetIndex, currentSelectionSnapshot())
        )
        markEditedFromGrid()
      },
      onFillRight: () => {
        applySelectionSnapshot(
          fillRightSelection(model, history, model.activeSheetIndex, currentSelectionSnapshot())
        )
        markEditedFromGrid()
      },
      onToggleBold: () => toggleStyleFlag('bold'),
      onToggleItalic: () => toggleStyleFlag('italic'),
      onToggleUnderline: () => toggleStyleFlag('underline'),
      onOpenFind: () => openFindBar(false),
      onContextMenu: (anchor, target) => void openGridContextMenu(anchor, target),
      onSortColumn: (col, dir) => {
        sortRangeByColumn(model, history, model.activeSheetIndex, currentSelectionSnapshot(), col, dir)
        gridView?.render()
        markEditedFromGrid()
      },
      onUpdateColumnFilter: (col, allowed) => {
        runStructuralTransaction(model, history, 'Filter Column', currentSelectionSnapshot(), () => {
          const af = activeSheet().autoFilter
          if (!af) return
          if (!allowed) af.allowedValues.delete(col)
          else af.allowedValues.set(col, allowed)
        })
        gridView?.invalidateLayout()
        gridView?.render()
        markEditedFromGrid()
      },
      onSaveCellNote: (r, c, note) => {
        runCellTransaction(model, history, 'Edit Cell Note', model.activeSheetIndex, currentSelectionSnapshot(), (sh, setCell) => {
          const cur = sh.cells.get(cellKey(r, c))
          const next = {
            value: cur ? cur.value : null,
            ...(cur?.formula !== undefined ? { formula: cur.formula } : {}),
            ...(cur?.computed !== undefined ? { computed: cur.computed } : {}),
            ...(cur?.isDate ? { isDate: true } : {}),
            ...(cur?.quotePrefix ? { quotePrefix: true } : {}),
            ...(cur?.style && hasCellStyle(cur.style) ? { style: cur.style } : {}),
            ...(note ? { note } : {})
          }
          setCell(r, c, next)
        })
        gridView?.render()
        markEditedFromGrid()
      },
      onEditDraftChanged: (_draft, editingFormula) => {
        fxBadgeBtn?.classList.toggle('is-active', editingFormula)
      },
      onSwitchSheetForFormulaRef: (sIdx) => {
        model.activeSheetIndex = sIdx
        gridView?.invalidateLayout()
        renderSheetTabStrip()
      }
    })

    if (formulaInputEl) {
      gridView.bindFormulaBarInput(formulaInputEl)
    }

    findBarEl = buildFindBar()
    gridView.el.append(findBarEl)

    // 4. Bottom Tab Strip (hidden for single-sheet delimited data)
    const sheetBar = h('div', 'wb-sheet-bar')
    sheetBar.hidden = true
    sheetTabsEl = h('div', 'wb-sheet-tabs')
    sheetBar.append(sheetTabsEl)

    gridColumn.append(gridView.el, sheetBar)
    workspace.append(sourcePane, splitSash, gridColumn)
    root.append(legacyBanner, formulaStrip, workspace)

    host.replaceChildren(root)

    applyRootAttributes()
    buildToolbar(nextSlots.toolbar)
    buildStatusBar(nextSlots.status)
    syncRailVisibility()

    if (isTextDoc && (viewMode === 'source' || viewMode === 'split')) {
      ensureCmView()
    }

    gridView.attachResizeObserver()
    gridView.selectRange(savedRange, savedActive, false)
    refreshAllUi()

    requestAnimationFrame(() => {
      if (disposed || !gridView) return
      if (pendingGoto) {
        const g = pendingGoto
        pendingGoto = null
        goto(g.line, g.col)
      } else {
        if (savedScrollTop > 0 || savedScrollLeft > 0) {
          gridView.setScrollPosition(savedScrollTop, savedScrollLeft)
        } else {
          gridView.render()
        }
      }
    })
  }

  function unmount(): void {
    if (gridView?.isEditing) gridView.commitEdit()
    closeAnyPopover()

    if (cmParseTimer !== null) {
      window.clearTimeout(cmParseTimer)
      cmParseTimer = null
    }

    if (cmView) {
      clearFlashTimer(cmView)
      stashedCmState = cmView.state.update({ effects: flashEffect.of([]) }).state
      cmView.destroy()
      cmView = null
    }

    if (gridView) {
      const sp = gridView.scrollPosition
      savedScrollTop = sp.top
      savedScrollLeft = sp.left
      savedActive = { ...gridView.active }
      savedRange = { ...gridView.range }
      gridView.detachResizeObserver()
      gridView = null
    }

    if (slots) {
      slots.toolbar.replaceChildren()
      slots.rail.replaceChildren()
      slots.rail.hidden = true
      slots.status.replaceChildren()
      slots = null
    }

    rootEl?.remove()
    rootEl = null
    legacyBannerEl = null
    legacyMsgEl = null
    legacySaveBtn = null
    formulaStripEl = null
    nameBoxEl = null
    fxBadgeBtn = null
    formulaInputEl = null
    boldBtn = null
    italicBtn = null
    numFmtBtnEl = null
    numFmtLabelEl = null
    incDecBtnEl = null
    decDecBtnEl = null
    textColBtnEl = null
    textColorBarEl = null
    fillColBtnEl = null
    fillColorBarEl = null
    borderBtnEl = null
    mergeBtn = null
    alignLeftBtn = null
    alignCenterBtn = null
    alignRightBtn = null
    wrapBtn = null
    sortAscBtnEl = null
    sortDescBtnEl = null
    filterToggleBtn = null
    freezeBtnEl = null
    sourcePaneEl = null
    splitSashEl = null
    sheetTabsEl = null
    railRootEl = null
    findBarEl = null
    findToggleReplaceBtn = null
    findInputEl = null
    findScopeSheetBtn = null
    findScopeWbBtn = null
    findPrevBtn = null
    findNextBtn = null
    findCloseBtn = null
    replaceRowEl = null
    replaceInputEl = null
    replaceOneBtn = null
    replaceAllBtn = null
    findCountEl = null
    fxToolbarBtn = null
    railToolbarBtn = null
    aaToolbarBtn = null
    statusLeftBtn = null
    statusCellEl = null
    statusBadgeEl = null
    viewSegBtns.clear()
  }

  function stashState(): StashedWorkbookState {
    if (gridView?.isEditing) gridView.commitEdit()
    if (cmView) {
      stashedCmState = cmView.state
    }
    const sp = gridView?.scrollPosition ?? { top: savedScrollTop, left: savedScrollLeft }
    return {
      model,
      viewMode,
      formulaBarOpen,
      railOpen,
      gridTheme,
      density,
      showFormulas,
      showGridlines,
      splitRatio,
      active: gridView ? { ...gridView.active } : { ...savedActive },
      range: gridView ? { ...gridView.range } : { ...savedRange },
      scrollTop: sp.top,
      scrollLeft: sp.left,
      cmState: stashedCmState,
      dirtyBinary
    }
  }

  function restoreState(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Partial<StashedWorkbookState>
    if (s.model) model = s.model
    if (s.viewMode === 'grid' || s.viewMode === 'split' || s.viewMode === 'source') {
      viewMode = isTextDoc ? s.viewMode : 'grid'
    }
    if (typeof s.formulaBarOpen === 'boolean') formulaBarOpen = s.formulaBarOpen
    if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
    if (s.gridTheme === 'adaptive' || s.gridTheme === 'paper') gridTheme = s.gridTheme
    if (s.density === 'compact' || s.density === 'default' || s.density === 'relaxed') density = s.density
    if (typeof s.showFormulas === 'boolean') showFormulas = s.showFormulas
    if (typeof s.showGridlines === 'boolean') showGridlines = s.showGridlines
    if (typeof s.splitRatio === 'number') splitRatio = s.splitRatio
    if (typeof s.scrollTop === 'number') savedScrollTop = s.scrollTop
    if (typeof s.scrollLeft === 'number') savedScrollLeft = s.scrollLeft
    if (s.active) savedActive = { ...s.active }
    if (s.range) savedRange = { ...s.range }
    if (typeof s.dirtyBinary === 'boolean') dirtyBinary = s.dirtyBinary
    if (s.cmState instanceof EditorState) {
      stashedCmState = s.cmState
      currentText = s.cmState.doc.toString()
      if (cmView) cmView.setState(s.cmState)
    }

    if (gridView && s.range && s.active) {
      gridView.invalidateLayout()
      gridView.selectRange(s.range, s.active, false)
      gridView.setScrollPosition(savedScrollTop, savedScrollLeft)
    }
    applyRootAttributes()
    syncRailVisibility()
    refreshAllUi()
  }

  function getText(): string {
    if (!isTextDoc) return ''
    if (gridView?.isEditing) gridView.commitEdit()
    if ((viewMode === 'source' || viewMode === 'split') && cmView) {
      currentText = cmView.state.doc.toString()
    }
    return currentText
  }

  function applyExternalChange(text: string, opts?: { flash?: boolean }): void {
    currentText = text
    savedText = text
    savedEol = ctx.doc.eol
    ctx.doc.text = text
    ctx.doc.savedText = text

    syncingCmFromGrid = true
    try {
      if (cmView) {
        applyMinimalDiff(cmView, text, opts?.flash ?? true)
      } else if (stashedCmState) {
        stashedCmState = applyMinimalDiffToState(stashedCmState, text)
      }
    } finally {
      syncingCmFromGrid = false
    }

    const prevActive = gridView ? { ...gridView.active } : { r: 0, c: 0 }
    const prevRange = gridView ? { ...gridView.range } : { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    const prevScroll = gridView?.scrollPosition
    model = parseDelimitedText(text, docFormat, sheetStemFromPath(ctx.doc.untitled ?? ctx.doc.path))
    history.clear()

    if (gridView) {
      gridView.invalidateLayout()
      gridView.selectRange(prevRange, prevActive, false)
      if (prevScroll) gridView.setScrollPosition(prevScroll.top, prevScroll.left)
    }
    refreshAllUi()
    ctx.onDirtyChange(false)
  }

  function markSaved(text: string): void {
    const curExt = extensionOf(ctx.doc.path)
    if (curExt) {
      model.format = formatFromExtension(curExt)
      model.isLegacyFormat = false
    }
    savedText = text
    savedEol = ctx.doc.eol
    ctx.doc.savedText = text
    ctx.onDirtyChange(getText() !== savedText || ctx.doc.eol !== savedEol)
    refreshAllUi()
  }

  function getAgentReference(relPath: string): string | null {
    const quotedRel = relPath.includes(' ') ? `"${relPath}"` : relPath
    const selRange = gridView?.range ?? { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    const a1Range = formatRangeA1(selRange)
    return `@${quotedRel}#${a1Range}`
  }

  function getSelectionRange(): SelectionRangeInfo | null {
    if (isTextDoc && viewMode === 'source' && cmView) {
      const state = cmView.state
      const sel = state.selection.main
      const startL = state.doc.lineAt(sel.from)
      const endL = state.doc.lineAt(sel.to)
      if (!sel.empty) {
        return {
          startLine: startL.number,
          endLine: endL.number,
          startCol: sel.from - startL.from + 1,
          endCol: sel.to - endL.from + 1,
          text: state.doc.sliceString(sel.from, sel.to),
          isEmpty: false
        }
      }
    }

    const sheet = activeSheet()
    const norm = normalizeRange(
      gridView?.range ?? { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    )
    const isSingle = norm.startRow === norm.endRow && norm.startCol === norm.endCol
    const singleCell = isSingle ? sheet.cells.get(cellKey(norm.startRow, norm.startCol)) : undefined
    const singleEmpty =
      isSingle &&
      (!singleCell || (singleCell.formula === undefined && (singleCell.value === null || singleCell.value === '')))

    const mdTable = singleEmpty ? '' : formatRangeAsMarkdownTable(sheet, norm, { showFormulas })
    return {
      startLine: norm.startRow + 1,
      endLine: norm.endRow + 1,
      startCol: norm.startCol + 1,
      endCol: norm.endCol + 1,
      text: mdTable,
      isEmpty: singleEmpty
    }
  }

  function focus(): void {
    if (isTextDoc && viewMode === 'source' && cmView) {
      cmView.focus()
      return
    }
    gridView?.focus()
  }

  function goto(line: number, col = 1): void {
    if (isTextDoc && viewMode === 'source' && cmView) {
      const clampedLine = Math.max(1, Math.min(line, cmView.state.doc.lines))
      const lineObj = cmView.state.doc.line(clampedLine)
      const pos = lineObj.from + Math.max(0, Math.min(col - 1, lineObj.length))
      cmView.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: 'center' })
      })
      cmView.focus()
      return
    }
    if (!gridView) {
      pendingGoto = { line, col }
      return
    }
    gridView.selectCell(Math.max(0, line - 1), Math.max(0, col - 1), false, true)
    gridView.focus()
  }

  function configure(nextSettings: EditorSettings, nextDark: boolean): void {
    settings = { ...nextSettings }
    dark = nextDark

    const effects = [
      cmThemeSlot.reconfigure(baseThemeExtensions(dark, settings)),
      cmLineNumSlot.reconfigure(settings.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
      cmWrapSlot.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
      intelligence.reconfigureEffect()
    ]
    if (cmView) cmView.dispatch({ effects })
    else if (stashedCmState) stashedCmState = stashedCmState.update({ effects }).state

    gridView?.render()
  }

  function handleAction(actionId: string): boolean {
    switch (actionId) {
      case 'editor.find':
      case 'delimited.find':
      case 'workbook.find':
        openFindBar(false)
        return true
      case 'delimited.replace':
      case 'workbook.replace':
        openFindBar(true)
        return true
      case 'editor.toggleMarkdown':
      case 'editor.source':
      case 'delimited.toggleView':
      case 'workbook.toggleView':
        toggleGridSource()
        return true
      case 'editor.toggleSplit':
      case 'delimited.toggleSplit':
      case 'workbook.toggleSplit':
        toggleSplitView()
        return true
      case 'delimited.view.grid':
      case 'workbook.view.grid':
        setViewMode('grid')
        return true
      case 'delimited.view.split':
      case 'workbook.view.split':
        setViewMode('split')
        return true
      case 'delimited.view.source':
      case 'workbook.view.source':
        setViewMode('source')
        return true
      case 'delimited.toggleRail':
      case 'workbook.toggleRail':
        railOpen = !railOpen
        syncRailVisibility()
        return true
      case 'delimited.toggleFormulaBar':
      case 'workbook.toggleFormulaBar':
        formulaBarOpen = !formulaBarOpen
        fxToolbarBtn?.setAttribute('aria-pressed', String(formulaBarOpen))
        if (formulaStripEl) formulaStripEl.hidden = !formulaBarOpen || viewMode === 'source'
        gridView?.render()
        return true
      case 'editor.gotoDefinition':
        if (cmView && (viewMode === 'source' || viewMode === 'split')) {
          void intelligence.goToDefinition(cmView)
          return true
        }
        return false
      case 'editor.nextProblem':
        if (cmView && (viewMode === 'source' || viewMode === 'split')) {
          return intelligence.nextProblem(cmView)
        }
        return false
      default:
        return false
    }
  }

  function getCommands(): ModeCommand[] {
    const cat = t('modes.delimited.commandCategory')
    return [
      {
        id: 'delimited.toggleView',
        label: viewMode === 'grid' ? t('modes.delimited.cmdSwitchToSource') : t('modes.delimited.cmdSwitchToGrid'),
        category: cat,
        shortcut: 'Mod+E',
        run: toggleGridSource
      },
      {
        id: 'delimited.toggleSplit',
        label: viewMode === 'split' ? t('modes.delimited.cmdCloseSplit') : t('modes.delimited.cmdOpenSplit'),
        category: cat,
        shortcut: 'Mod+\\',
        run: toggleSplitView
      },
      {
        id: 'delimited.find',
        label: t('modes.delimited.cmdFindReplace'),
        category: cat,
        shortcut: 'Mod+F',
        run: () => openFindBar(false)
      },
      {
        id: 'delimited.toggleRail',
        label: railOpen ? t('modes.delimited.cmdHideInspector') : t('modes.delimited.cmdShowInspector'),
        category: cat,
        run: () => void handleAction('delimited.toggleRail')
      },
      {
        id: 'delimited.toggleFilter',
        label: activeSheet().autoFilter ? t('modes.delimited.cmdClearFilter') : t('modes.delimited.cmdEnableFilter'),
        category: cat,
        run: toggleAutoFilter
      },
      {
        id: 'delimited.copyMarkdown',
        label: t('modes.delimited.cmdCopyMarkdown'),
        category: cat,
        run: () => {
          if (!gridView) return
          const md = formatRangeAsMarkdownTable(activeSheet(), gridView.range, { showFormulas })
          api.clipboard.write(md)
          ctx.notify(t('modes.delimited.copiedAsMarkdown', { range: formatRangeA1(gridView.range) }), 'success')
        }
      },
      {
        id: 'delimited.copyJson',
        label: t('modes.delimited.cmdCopyJson'),
        category: cat,
        run: () => {
          if (!gridView) return
          const json = formatRangeAsJson(activeSheet(), gridView.range)
          api.clipboard.write(json)
          ctx.notify(t('modes.delimited.copiedAsJson', { range: formatRangeA1(gridView.range) }), 'success')
        }
      },
      {
        id: 'delimited.exportCsv',
        label: t('modes.delimited.cmdExportCsv'),
        category: cat,
        run: () => void runExportCsv()
      },
      {
        id: 'delimited.exportHtml',
        label: t('modes.delimited.cmdExportHtml'),
        category: cat,
        run: () => void runExportHtml()
      },
      {
        id: 'delimited.printPdf',
        label: t('modes.delimited.cmdPrintPdf'),
        category: cat,
        run: () => runPrintPdf()
      }
    ]
  }

  function refreshLocale(): void {
    if (disposed) return
    closeAnyPopover()
    applyLegacyBannerLocale()
    applyFormulaStripLocale()
    applyFindBarLocale()
    if (slots) {
      buildToolbar(slots.toolbar)
    }
    if (statusLeftBtn) {
      statusLeftBtn.title = t('modes.delimited.copySummaryTip')
    }
    gridView?.refreshLocale()
    refreshAllUi()
    ctx.onCommandsChange()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    unmount()
    stashedCmState = null
    history.clear()
  }

  return {
    modeId: 'delimited',
    mount,
    unmount,
    stashState,
    restoreState,
    getText,
    applyExternalChange,
    markSaved,
    getAgentReference,
    focus,
    goto,
    getSelectionRange,
    getCommands,
    configure,
    handleAction,
    refreshLocale,
    dispose
  }
}

export const delimitedMode: EditorModeContribution = {
  id: 'delimited',
  label: 'CSV / Delimited',
  getLabel: () => t('modes.delimited.modeLabel'),
  kind: 'text',
  priority: 120,
  matches: (_path, ext, doc) => doc?.kind !== 'binary' && /^(csv|tsv|psv|tab)$/i.test(ext),
  load: async () => createDelimitedMode
}
