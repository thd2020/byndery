// Virtualized 60fps 4-Quadrant Spreadsheet Grid View.
// Supports 100,000+ rows x 200+ cols via Float64Array prefix sums, frozen rows/columns,
// merged cells, drag-fill handle, color-coded live formula reference highlights,
// point-and-click/drag formula reference insertion, column/row resize + double-click auto-fit,
// header auto-filter dropdowns, cell note hover/edit popovers, and floating Find & Replace.

import { h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import { formatCellDisplay, getCellEditText } from './format.ts'
import {
  FORMULA_CATALOG,
  cycleReferenceAbsoluteAtCursor,
  extractFormulaReferences,
  type FormulaFunctionMeta,
  type FormulaReferenceSpan
} from './formula-engine.ts'
import {
  computeFilteredHiddenRows,
  findContiguousDataRegion,
  jumpToDataEdge,
  type WorkbookSearchMatch
} from './operations.ts'
import {
  DEFAULT_COL_WIDTH,
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  ROW_DENSITY_PX,
  cellKey,
  colIndexToLetter,
  findMergeAt,
  formatRangeA1,
  getEffectiveCellValue,
  getSheetUsedBounds,
  isExcelErrorString,
  normalizeRange,
  parseCellKey,
  quoteSheetName,
  rangesEqual,
  type CellBorderSide,
  type CellCoord,
  type CellData,
  type CellRange,
  type GridRowDensity,
  type MergeRegion,
  type NormalizedRange,
  type SheetData,
  type WorkbookModel
} from './types.ts'

export const FORMULA_REF_COLORS = [
  '#3B82F6',
  '#E69F24',
  '#9333EA',
  '#EC4899',
  '#06B6D4',
  '#F97316',
  '#10B981',
  '#6366F1'
] as const

const COL_HEADER_HEIGHT = 25

export interface GridViewCallbacks {
  getWorkbook: () => WorkbookModel
  getActiveSheetIndex: () => number
  getDensity: () => GridRowDensity
  getShowFormulas: () => boolean
  onSelectionChanged: () => void
  onCommitCellEdit: (sheetIndex: number, r: number, c: number, rawText: string) => void
  onClearRange: (contentsOnly: boolean) => void
  onDragFill: (sourceRange: NormalizedRange, fullRange: NormalizedRange) => void
  onResizeColumn: (col: number, widthPx: number) => void
  onResizeRow: (row: number, heightPx: number) => void
  onCopy: (isCut: boolean) => void
  onPaste: (valuesOnly: boolean) => void
  onUndo: () => void
  onRedo: () => void
  onFillDown: () => void
  onFillRight: () => void
  onToggleBold: () => void
  onToggleItalic: () => void
  onToggleUnderline: () => void
  onOpenFind: () => void
  onContextMenu: (anchor: { x: number; y: number }, target: { kind: 'cell' | 'row' | 'col'; r: number; c: number }) => void
  onSortColumn: (col: number, dir: 'asc' | 'desc') => void
  onUpdateColumnFilter: (col: number, allowed: Set<string> | null) => void
  onSaveCellNote: (r: number, c: number, note: string) => void
  onEditDraftChanged: (draft: string | null, editingFormula: boolean) => void
  onSwitchSheetForFormulaRef: (sheetIndex: number) => void
}

function lowerBoundOffset(offsets: Float64Array, count: number, target: number): number {
  if (count <= 0 || target <= 0) {
    let first = 0
    while (first < count - 1 && offsets[first + 1] === offsets[first]) first++
    return first
  }
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid + 1] <= target) lo = mid + 1
    else hi = mid
  }
  while (lo < count - 1 && offsets[lo + 1] === offsets[lo]) lo++
  return lo
}

function borderSideCss(side?: CellBorderSide): string | undefined {
  if (!side) return undefined
  const color = side.color ?? 'var(--wb-grid-text)'
  if (side.style === 'double') return `3px double ${color}`
  if (side.style === 'thick') return `2.5px solid ${color}`
  if (side.style === 'medium') return `1.75px solid ${color}`
  if (side.style === 'dashed') return `1px dashed ${color}`
  if (side.style === 'dotted') return `1px dotted ${color}`
  return `1px solid ${color}`
}

function listenWindowDrag(
  onMove: (ev: PointerEvent) => void,
  onEnd: (cancelled: boolean) => void
): void {
  let ended = false
  const finish = (cancelled: boolean): void => {
    if (ended) return
    ended = true
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', handleUp)
    window.removeEventListener('pointercancel', handleCancel)
    window.removeEventListener('blur', handleCancel)
    onEnd(cancelled)
  }
  const handleUp = (): void => finish(false)
  const handleCancel = (): void => finish(true)

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', handleUp)
  window.addEventListener('pointercancel', handleCancel)
  window.addEventListener('blur', handleCancel)
}

export class SpreadsheetGridView {
  readonly el: HTMLDivElement
  private readonly scrollerEl: HTMLDivElement
  private readonly viewportEl: HTMLDivElement
  private readonly sizerEl: HTMLDivElement

  private readonly cornerEl: HTMLDivElement
  private readonly colHdrFrozenEl: HTMLDivElement
  private readonly colHdrScrollEl: HTMLDivElement
  private readonly rowHdrFrozenEl: HTMLDivElement
  private readonly rowHdrScrollEl: HTMLDivElement

  private readonly quadTLEl: HTMLDivElement
  private readonly quadTREl: HTMLDivElement
  private readonly quadBLEl: HTMLDivElement
  private readonly quadBREl: HTMLDivElement

  private readonly freezeLineHEl: HTMLDivElement
  private readonly freezeLineVEl: HTMLDivElement
  private readonly resizeGuideEl: HTMLDivElement

  private readonly cellEditorEl: HTMLTextAreaElement
  private fnSuggestEl: HTMLDivElement | null = null
  private fnMatches: FormulaFunctionMeta[] = []
  private fnActiveIdx = 0
  private fnTokenRange: { start: number; end: number; targetInput: HTMLInputElement | HTMLTextAreaElement } | null = null

  private noteTooltipEl: HTMLDivElement | null = null
  private activePopoverCleanup: (() => void) | null = null

  private readonly cb: GridViewCallbacks
  private resizeObserver: ResizeObserver | null = null

  // Cached layout geometry
  private colOffsets = new Float64Array(1)
  private rowOffsets = new Float64Array(1)
  private hiddenRows = new Set<number>()
  private rowHdrW = 48
  private frozenW = 0
  private frozenH = 0
  private effFreezeCol = 0
  private effFreezeRow = 0
  private layoutDirty = true

  // Selection state (0-based)
  active: CellCoord = { r: 0, c: 0 }
  anchor: CellCoord = { r: 0, c: 0 }
  range: NormalizedRange = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

  // Edit & Formula Pointing state
  private editing = false
  private editOriginSheetIndex = 0
  private editCoord: CellCoord = { r: 0, c: 0 }
  private editDraft = ''
  private externalFormulaInput: HTMLInputElement | null = null
  private activeFormulaInputSource: 'cell' | 'bar' = 'cell'
  private pointRefSpan: { start: number; end: number; anchorCoord: CellCoord; sheetIndex: number } | null = null

  // Drag-Fill preview state
  private fillPreviewRange: NormalizedRange | null = null

  // Search match highlights
  private searchMatchesByCell = new Map<string, 'match' | 'current'>()

  constructor(callbacks: GridViewCallbacks) {
    this.cb = callbacks

    this.el = h('div', 'wb-grid-host')
    this.el.tabIndex = 0
    this.el.setAttribute('role', 'grid')
    this.el.setAttribute('aria-label', 'Spreadsheet grid')

    this.scrollerEl = h('div', 'wb-scroller')
    this.scrollerEl.tabIndex = -1
    this.viewportEl = h('div', 'wb-sticky-viewport')
    this.sizerEl = h('div', 'wb-scroll-sizer')

    this.cornerEl = h('div', 'wb-corner-all')
    this.cornerEl.title = 'Select entire sheet (Ctrl+A)'

    this.colHdrFrozenEl = h('div', 'wb-col-hdr-pane')
    this.colHdrScrollEl = h('div', 'wb-col-hdr-pane')
    this.rowHdrFrozenEl = h('div', 'wb-row-hdr-pane')
    this.rowHdrScrollEl = h('div', 'wb-row-hdr-pane')

    this.quadTLEl = h('div', 'wb-quad wb-quad-tl')
    this.quadTREl = h('div', 'wb-quad wb-quad-tr')
    this.quadBLEl = h('div', 'wb-quad wb-quad-bl')
    this.quadBREl = h('div', 'wb-quad wb-quad-br')

    this.freezeLineHEl = h('div', 'wb-freeze-line-h')
    this.freezeLineHEl.hidden = true
    this.freezeLineVEl = h('div', 'wb-freeze-line-v')
    this.freezeLineVEl.hidden = true

    this.resizeGuideEl = h('div', 'wb-resize-guide')
    this.resizeGuideEl.hidden = true

    this.cellEditorEl = h('textarea', 'wb-cell-editor')
    this.cellEditorEl.hidden = true
    this.cellEditorEl.spellcheck = false
    this.cellEditorEl.dataset.ownKeys = '1'

    this.viewportEl.append(
      this.quadBREl,
      this.quadBLEl,
      this.quadTREl,
      this.quadTLEl,
      this.colHdrScrollEl,
      this.colHdrFrozenEl,
      this.rowHdrScrollEl,
      this.rowHdrFrozenEl,
      this.cornerEl,
      this.freezeLineHEl,
      this.freezeLineVEl,
      this.resizeGuideEl,
      this.cellEditorEl
    )

    this.scrollerEl.append(this.viewportEl, this.sizerEl)
    this.el.append(this.scrollerEl)

    this.wireEvents()
  }

  bindFormulaBarInput(inputEl: HTMLInputElement): void {
    this.externalFormulaInput = inputEl

    inputEl.addEventListener('focus', () => {
      this.activeFormulaInputSource = 'bar'
      if (!this.editing) {
        const sheetIdx = this.cb.getActiveSheetIndex()
        const sheet = this.cb.getWorkbook().sheets[sheetIdx]
        const initial = getCellEditText(sheet?.cells.get(cellKey(this.active.r, this.active.c)))
        this.beginEditInternal(sheetIdx, this.active.r, this.active.c, initial, 'bar')
      }
    })

    inputEl.addEventListener('input', () => {
      this.activeFormulaInputSource = 'bar'
      this.pointRefSpan = null
      this.syncDraftFromInput(inputEl.value, 'bar')
      this.updateFunctionSuggest(inputEl)
    })

    inputEl.addEventListener('keydown', (e) => {
      this.handleEditorInputKeydown(e, inputEl, 'bar')
    })

    inputEl.addEventListener('click', () => {
      this.pointRefSpan = null
      this.updateFunctionSuggest(inputEl)
    })
  }

  attachResizeObserver(): void {
    if (typeof ResizeObserver !== 'undefined' && !this.resizeObserver) {
      this.resizeObserver = new ResizeObserver(() => {
        this.render()
      })
      this.resizeObserver.observe(this.el)
    }
  }

  detachResizeObserver(): void {
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.closeFnSuggest()
    this.hideNoteTooltip()
    this.closeActivePopover()
  }

  focus(): void {
    if (this.editing) {
      if (this.activeFormulaInputSource === 'bar' && this.externalFormulaInput) {
        this.externalFormulaInput.focus({ preventScroll: true })
      } else {
        this.cellEditorEl.focus({ preventScroll: true })
      }
    } else {
      this.el.focus({ preventScroll: true })
    }
  }

  get isEditing(): boolean {
    return this.editing
  }

  get editingOriginSheetIndex(): number {
    return this.editOriginSheetIndex
  }

  get currentDraft(): string {
    return this.editDraft
  }

  get scrollPosition(): { top: number; left: number } {
    return {
      top: this.scrollerEl.scrollTop,
      left: this.scrollerEl.scrollLeft
    }
  }

  setScrollPosition(top: number, left: number): void {
    this.scrollerEl.scrollTop = top
    this.scrollerEl.scrollLeft = left
    this.render()
  }

  invalidateLayout(): void {
    this.layoutDirty = true
  }

  setSearchHighlights(matches: readonly WorkbookSearchMatch[], currentIndex: number, activeSheetIndex: number): void {
    this.searchMatchesByCell.clear()
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      if (m.sheetIndex !== activeSheetIndex) continue
      this.searchMatchesByCell.set(cellKey(m.r, m.c), i === currentIndex ? 'current' : 'match')
    }
    this.render()
  }

  selectCell(r: number, c: number, extend = false, scrollIntoView = true): void {
    const sheet = this.activeSheet()
    if (!sheet) return

    if (r >= sheet.rowCount) {
      sheet.rowCount = Math.min(EXCEL_MAX_ROWS, r + 60)
      this.layoutDirty = true
    }
    if (c >= sheet.colCount) {
      sheet.colCount = Math.min(EXCEL_MAX_COLS, c + 12)
      this.layoutDirty = true
    }

    const clampedR = Math.max(0, Math.min(r, sheet.rowCount - 1))
    const clampedC = Math.max(0, Math.min(c, sheet.colCount - 1))

    if (!extend) {
      const merge = findMergeAt(sheet, clampedR, clampedC)
      if (merge) {
        this.active = { r: merge.startRow, c: merge.startCol }
        this.anchor = { r: merge.startRow, c: merge.startCol }
        this.range = { ...merge }
      } else {
        this.active = { r: clampedR, c: clampedC }
        this.anchor = { r: clampedR, c: clampedC }
        this.range = { startRow: clampedR, startCol: clampedC, endRow: clampedR, endCol: clampedC }
      }
    } else {
      this.range = this.expandRangeWithMerges(sheet, {
        startRow: this.anchor.r,
        startCol: this.anchor.c,
        endRow: clampedR,
        endCol: clampedC
      })
    }

    if (scrollIntoView) {
      this.scrollCellIntoView(extend ? clampedR : this.active.r, extend ? clampedC : this.active.c)
    }
    this.render()
    this.cb.onSelectionChanged()
  }

  selectRange(range: CellRange, active?: CellCoord, scrollIntoView = true): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    const norm = normalizeRange(range)
    if (norm.endRow >= sheet.rowCount) {
      sheet.rowCount = Math.min(EXCEL_MAX_ROWS, norm.endRow + 60)
      this.layoutDirty = true
    }
    if (norm.endCol >= sheet.colCount) {
      sheet.colCount = Math.min(EXCEL_MAX_COLS, norm.endCol + 12)
      this.layoutDirty = true
    }
    this.range = this.expandRangeWithMerges(sheet, norm)
    const act = active ?? { r: this.range.startRow, c: this.range.startCol }
    this.active = { r: act.r, c: act.c }
    this.anchor = { r: act.r, c: act.c }
    if (scrollIntoView) {
      this.scrollCellIntoView(this.active.r, this.active.c)
    }
    this.render()
    this.cb.onSelectionChanged()
  }

  private expandRangeWithMerges(sheet: SheetData, raw: CellRange): NormalizedRange {
    let norm = normalizeRange(raw)
    let changed = true
    let guard = 0
    while (changed && guard++ < 16) {
      changed = false
      for (const m of sheet.merges) {
        const intersects = !(
          m.endRow < norm.startRow ||
          m.startRow > norm.endRow ||
          m.endCol < norm.startCol ||
          m.startCol > norm.endCol
        )
        if (intersects) {
          const next = {
            startRow: Math.min(norm.startRow, m.startRow),
            startCol: Math.min(norm.startCol, m.startCol),
            endRow: Math.max(norm.endRow, m.endRow),
            endCol: Math.max(norm.endCol, m.endCol)
          }
          if (!rangesEqual(next, norm)) {
            norm = next
            changed = true
          }
        }
      }
    }
    return norm
  }

  // ── Editing & Formula Pointing ─────────────────────────────────────────────

  startEditing(initialOverride?: string, focusTarget: 'cell' | 'bar' = 'cell'): void {
    const sheetIdx = this.cb.getActiveSheetIndex()
    const sheet = this.cb.getWorkbook().sheets[sheetIdx]
    if (!sheet) return
    const existing = sheet.cells.get(cellKey(this.active.r, this.active.c))
    const init = initialOverride !== undefined ? initialOverride : getCellEditText(existing)
    this.beginEditInternal(sheetIdx, this.active.r, this.active.c, init, focusTarget)
  }

  private beginEditInternal(
    sheetIndex: number,
    r: number,
    c: number,
    initialText: string,
    source: 'cell' | 'bar'
  ): void {
    this.editing = true
    this.editOriginSheetIndex = sheetIndex
    this.editCoord = { r, c }
    this.editDraft = initialText
    this.activeFormulaInputSource = source
    this.pointRefSpan = null

    this.cellEditorEl.value = initialText
    this.cellEditorEl.classList.toggle('is-formula', initialText.startsWith('='))
    if (this.externalFormulaInput && this.externalFormulaInput.value !== initialText) {
      this.externalFormulaInput.value = initialText
    }

    this.positionInCellEditor()
    this.cellEditorEl.hidden = this.cb.getActiveSheetIndex() !== sheetIndex

    if (source === 'cell') {
      this.cellEditorEl.focus({ preventScroll: true })
      const len = initialText.length
      this.cellEditorEl.setSelectionRange(len, len)
      this.updateFunctionSuggest(this.cellEditorEl)
    } else if (this.externalFormulaInput) {
      this.updateFunctionSuggest(this.externalFormulaInput)
    }

    this.cb.onEditDraftChanged(this.editDraft, this.editDraft.startsWith('='))
    this.render()
  }

  private syncDraftFromInput(nextVal: string, source: 'cell' | 'bar'): void {
    this.editDraft = nextVal
    this.cellEditorEl.classList.toggle('is-formula', nextVal.startsWith('='))
    if (source === 'cell' && this.externalFormulaInput && this.externalFormulaInput.value !== nextVal) {
      this.externalFormulaInput.value = nextVal
    } else if (source === 'bar' && this.cellEditorEl.value !== nextVal) {
      this.cellEditorEl.value = nextVal
    }
    this.cb.onEditDraftChanged(this.editDraft, this.editDraft.startsWith('='))
    this.render()
  }

  commitEdit(moveDelta?: { dr: number; dc: number }): void {
    if (!this.editing) return
    const originSheet = this.editOriginSheetIndex
    const { r, c } = this.editCoord
    const draft = this.editDraft

    this.editing = false
    this.pointRefSpan = null
    this.cellEditorEl.hidden = true
    this.closeFnSuggest()

    if (this.cb.getActiveSheetIndex() !== originSheet) {
      this.cb.onSwitchSheetForFormulaRef(originSheet)
    }

    this.cb.onCommitCellEdit(originSheet, r, c, draft)
    this.cb.onEditDraftChanged(null, false)

    if (moveDelta) {
      this.moveActiveBy(moveDelta.dr, moveDelta.dc, false)
    } else {
      this.render()
    }
    this.el.focus({ preventScroll: true })
  }

  cancelEdit(): void {
    if (!this.editing) return
    const originSheet = this.editOriginSheetIndex
    this.editing = false
    this.pointRefSpan = null
    this.cellEditorEl.hidden = true
    this.closeFnSuggest()

    if (this.cb.getActiveSheetIndex() !== originSheet) {
      this.cb.onSwitchSheetForFormulaRef(originSheet)
    }

    this.cb.onEditDraftChanged(null, false)
    this.cb.onSelectionChanged()
    this.render()
    this.el.focus({ preventScroll: true })
  }

  private canInsertFormulaPointRef(): boolean {
    if (!this.editing || !this.editDraft.startsWith('=')) return false
    if (this.pointRefSpan !== null) return true
    const input =
      this.activeFormulaInputSource === 'bar' && this.externalFormulaInput
        ? this.externalFormulaInput
        : this.cellEditorEl
    const cursor = input.selectionStart ?? this.editDraft.length
    const before = this.editDraft.slice(0, cursor).trimEnd()
    if (!before) return false
    const lastChar = before[before.length - 1]
    return '=+(,;*/^&<>:-'.includes(lastChar)
  }

  private applyFormulaPointSelection(targetRange: NormalizedRange): void {
    const input =
      this.activeFormulaInputSource === 'bar' && this.externalFormulaInput
        ? this.externalFormulaInput
        : this.cellEditorEl
    const curSheetIdx = this.cb.getActiveSheetIndex()
    const wb = this.cb.getWorkbook()
    const sheetPrefix =
      curSheetIdx !== this.editOriginSheetIndex && wb.sheets[curSheetIdx]
        ? `${quoteSheetName(wb.sheets[curSheetIdx].name)}!`
        : ''
    const refText = `${sheetPrefix}${formatRangeA1(targetRange)}`

    let insertStart: number
    let insertEnd: number
    if (this.pointRefSpan) {
      insertStart = this.pointRefSpan.start
      insertEnd = this.pointRefSpan.end
    } else {
      insertStart = input.selectionStart ?? this.editDraft.length
      insertEnd = input.selectionEnd ?? insertStart
    }

    const nextDraft =
      this.editDraft.slice(0, insertStart) + refText + this.editDraft.slice(insertEnd)
    const nextCursor = insertStart + refText.length
    this.pointRefSpan = {
      start: insertStart,
      end: nextCursor,
      anchorCoord: this.pointRefSpan?.anchorCoord ?? { r: targetRange.startRow, c: targetRange.startCol },
      sheetIndex: curSheetIdx
    }

    input.value = nextDraft
    this.syncDraftFromInput(nextDraft, this.activeFormulaInputSource)
    input.focus({ preventScroll: true })
    input.setSelectionRange(nextCursor, nextCursor)
  }

  // ── Function Autocomplete (`=SU...`) ───────────────────────────────────────

  private closeFnSuggest(): void {
    this.fnSuggestEl?.remove()
    this.fnSuggestEl = null
    this.fnMatches = []
    this.fnTokenRange = null
  }

  private updateFunctionSuggest(input: HTMLInputElement | HTMLTextAreaElement): void {
    if (!this.editing || !input.value.startsWith('=')) {
      this.closeFnSuggest()
      return
    }
    const cursor = input.selectionStart ?? input.value.length
    const prefixSlice = input.value.slice(0, cursor)
    const m = /(?:^|[=+(,;*/^&<>:\s-])([A-Za-z_][A-Za-z0-9_.]*)$/.exec(prefixSlice)
    if (!m || m[1].length < 1) {
      this.closeFnSuggest()
      return
    }
    const word = m[1].toUpperCase()
    const tokenStart = cursor - m[1].length
    // Do not pop up if already followed immediately by '('
    if (input.value[cursor] === '(') {
      this.closeFnSuggest()
      return
    }

    const matches = FORMULA_CATALOG.filter((f) => f.name.startsWith(word)).slice(0, 8)
    if (matches.length === 0) {
      this.closeFnSuggest()
      return
    }

    this.fnMatches = matches
    this.fnActiveIdx = 0
    this.fnTokenRange = { start: tokenStart, end: cursor, targetInput: input }

    if (!this.fnSuggestEl) {
      this.fnSuggestEl = h('div', 'wb-fn-suggest')
      this.fnSuggestEl.dataset.ownKeys = '1'
      document.body.append(this.fnSuggestEl)
    }

    this.renderFnSuggestItems()
    const rect = input.getBoundingClientRect()
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 352))
    const top = Math.min(window.innerHeight - 250, rect.bottom + 4)
    this.fnSuggestEl.style.left = `${Math.round(left)}px`
    this.fnSuggestEl.style.top = `${Math.round(Math.max(8, top))}px`
  }

  private renderFnSuggestItems(): void {
    if (!this.fnSuggestEl) return
    this.fnSuggestEl.replaceChildren()
    this.fnMatches.forEach((fn, idx) => {
      const btn = h('button', `wb-fn-item${idx === this.fnActiveIdx ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.append(
        h('span', 'wb-fn-sig', fn.signature),
        h('span', 'wb-fn-desc', fn.summary)
      )
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        this.acceptFnSuggest(idx)
      })
      this.fnSuggestEl!.append(btn)
    })
  }

  private acceptFnSuggest(idx: number): void {
    const fn = this.fnMatches[idx]
    const tr = this.fnTokenRange
    if (!fn || !tr) return
    const input = tr.targetInput
    const insert = `${fn.name}(`
    const next = input.value.slice(0, tr.start) + insert + input.value.slice(tr.end)
    const nextPos = tr.start + insert.length
    input.value = next
    const source = input === this.externalFormulaInput ? 'bar' : 'cell'
    this.syncDraftFromInput(next, source)
    this.closeFnSuggest()
    input.focus({ preventScroll: true })
    input.setSelectionRange(nextPos, nextPos)
  }

  private handleEditorInputKeydown(
    e: KeyboardEvent,
    input: HTMLInputElement | HTMLTextAreaElement,
    source: 'cell' | 'bar'
  ): void {
    if (this.fnSuggestEl && this.fnMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        this.fnActiveIdx = (this.fnActiveIdx + 1) % this.fnMatches.length
        this.renderFnSuggestItems()
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        this.fnActiveIdx = (this.fnActiveIdx - 1 + this.fnMatches.length) % this.fnMatches.length
        this.renderFnSuggestItems()
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        this.acceptFnSuggest(this.fnActiveIdx)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        this.closeFnSuggest()
        return
      }
    }

    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.cancelEdit()
      return
    }

    // F4 cycles $A$1 absolute references
    if (e.key === 'F4') {
      e.preventDefault()
      const cur = input.selectionStart ?? input.value.length
      const cycled = cycleReferenceAbsoluteAtCursor(input.value, cur)
      if (cycled.formula !== input.value) {
        input.value = cycled.formula
        this.syncDraftFromInput(cycled.formula, source)
        input.setSelectionRange(cycled.cursorOffset, cycled.cursorOffset)
      }
      return
    }

    if (e.key === 'Enter') {
      if (e.altKey) {
        e.preventDefault()
        const s = input.selectionStart ?? input.value.length
        const en = input.selectionEnd ?? s
        const next = input.value.slice(0, s) + '\n' + input.value.slice(en)
        input.value = next
        this.syncDraftFromInput(next, source)
        input.setSelectionRange(s + 1, s + 1)
        return
      }
      e.preventDefault()
      this.commitEdit({ dr: e.shiftKey ? -1 : 1, dc: 0 })
      return
    }

    if (e.key === 'Tab') {
      e.preventDefault()
      this.commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 })
    }
  }

  // ── Layout Computation & Scroll Helpers ────────────────────────────────────

  private activeSheet(): SheetData | undefined {
    const wb = this.cb.getWorkbook()
    return wb.sheets[this.cb.getActiveSheetIndex()]
  }

  private ensureLayout(sheet: SheetData): void {
    const vpW = this.viewportEl.clientWidth || 800
    const vpH = this.viewportEl.clientHeight || 500
    const digits = String(sheet.rowCount).length
    this.rowHdrW = Math.max(44, 18 + digits * 7)

    if (this.layoutDirty || this.colOffsets.length !== sheet.colCount + 1 || this.rowOffsets.length !== sheet.rowCount + 1) {
      this.hiddenRows = computeFilteredHiddenRows(sheet)
      const colCount = sheet.colCount
      const rowCount = sheet.rowCount

      if (this.colOffsets.length !== colCount + 1) {
        this.colOffsets = new Float64Array(colCount + 1)
      }
      this.colOffsets[0] = 0
      for (let c = 0; c < colCount; c++) {
        this.colOffsets[c + 1] = this.colOffsets[c] + (sheet.colWidths.get(c) ?? DEFAULT_COL_WIDTH)
      }

      const defaultRowPx = ROW_DENSITY_PX[this.cb.getDensity()]
      if (this.rowOffsets.length !== rowCount + 1) {
        this.rowOffsets = new Float64Array(rowCount + 1)
      }
      this.rowOffsets[0] = 0
      for (let r = 0; r < rowCount; r++) {
        const h = this.hiddenRows.has(r) ? 0 : (sheet.rowHeights.get(r) ?? defaultRowPx)
        this.rowOffsets[r + 1] = this.rowOffsets[r] + h
      }

      this.sizerEl.style.width = `${Math.round(this.rowHdrW + this.colOffsets[colCount])}px`
      this.sizerEl.style.height = `${Math.round(COL_HEADER_HEIGHT + this.rowOffsets[rowCount])}px`
      this.layoutDirty = false
    }

    // Clamp frozen pane splits so scrollable area always retains at least 35% of viewport
    let fc = Math.max(0, Math.min(sheet.freezeCol, sheet.colCount - 1))
    while (fc > 0 && this.colOffsets[fc] > (vpW - this.rowHdrW) * 0.65) fc--
    this.effFreezeCol = fc
    this.frozenW = this.colOffsets[fc]

    let fr = Math.max(0, Math.min(sheet.freezeRow, sheet.rowCount - 1))
    while (fr > 0 && this.rowOffsets[fr] > (vpH - COL_HEADER_HEIGHT) * 0.65) fr--
    this.effFreezeRow = fr
    this.frozenH = this.rowOffsets[fr]
  }

  scrollCellIntoView(r: number, c: number): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    this.ensureLayout(sheet)

    const vpW = this.viewportEl.clientWidth
    const vpH = this.viewportEl.clientHeight
    if (vpW <= 0 || vpH <= 0) return

    if (c >= this.effFreezeCol) {
      const cellL = this.colOffsets[c] - this.frozenW
      const cellR = this.colOffsets[c + 1] - this.frozenW
      const paneW = Math.max(40, vpW - this.rowHdrW - this.frozenW)
      if (cellL < this.scrollerEl.scrollLeft) {
        this.scrollerEl.scrollLeft = cellL
      } else if (cellR > this.scrollerEl.scrollLeft + paneW) {
        this.scrollerEl.scrollLeft = cellR - paneW
      }
    }

    if (r >= this.effFreezeRow) {
      const cellT = this.rowOffsets[r] - this.frozenH
      const cellB = this.rowOffsets[r + 1] - this.frozenH
      const paneH = Math.max(30, vpH - COL_HEADER_HEIGHT - this.frozenH)
      if (cellT < this.scrollerEl.scrollTop) {
        this.scrollerEl.scrollTop = cellT
      } else if (cellB > this.scrollerEl.scrollTop + paneH) {
        this.scrollerEl.scrollTop = cellB - paneH
      }
    }
  }

  // ── 60fps 4-Quadrant Virtualized Render Pass ───────────────────────────────

  render(): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    this.ensureLayout(sheet)

    const vpW = this.viewportEl.clientWidth || 800
    const vpH = this.viewportEl.clientHeight || 500
    const scrollLeft = this.scrollerEl.scrollLeft
    const scrollTop = this.scrollerEl.scrollTop

    // Dynamically expand virtual grid when user scrolls close to edges
    let expanded = false
    if (
      sheet.rowCount < EXCEL_MAX_ROWS &&
      scrollTop + vpH >= this.rowOffsets[sheet.rowCount] - 400
    ) {
      sheet.rowCount = Math.min(EXCEL_MAX_ROWS, sheet.rowCount + 500)
      expanded = true
    }
    if (
      sheet.colCount < EXCEL_MAX_COLS &&
      scrollLeft + vpW >= this.colOffsets[sheet.colCount] - 320
    ) {
      sheet.colCount = Math.min(EXCEL_MAX_COLS, sheet.colCount + 26)
      expanded = true
    }
    if (expanded) {
      this.layoutDirty = true
      this.ensureLayout(sheet)
    }

    const rhw = this.rowHdrW
    const chh = COL_HEADER_HEIGHT
    const fw = this.frozenW
    const fh = this.frozenH
    const scrollPaneW = Math.max(0, vpW - rhw - fw)
    const scrollPaneH = Math.max(0, vpH - chh - fh)

    // Position static quadrant & header frames
    this.cornerEl.style.width = `${rhw}px`
    this.cornerEl.style.height = `${chh}px`
    const isWholeSheetSelected =
      this.range.startRow === 0 &&
      this.range.startCol === 0 &&
      this.range.endRow >= sheet.rowCount - 1 &&
      this.range.endCol >= sheet.colCount - 1
    this.cornerEl.classList.toggle('is-active', isWholeSheetSelected)

    this.colHdrFrozenEl.style.left = `${rhw}px`
    this.colHdrFrozenEl.style.width = `${fw}px`
    this.colHdrFrozenEl.style.height = `${chh}px`
    this.colHdrFrozenEl.hidden = fw <= 0

    this.colHdrScrollEl.style.left = `${rhw + fw}px`
    this.colHdrScrollEl.style.width = `${scrollPaneW}px`
    this.colHdrScrollEl.style.height = `${chh}px`

    this.rowHdrFrozenEl.style.top = `${chh}px`
    this.rowHdrFrozenEl.style.width = `${rhw}px`
    this.rowHdrFrozenEl.style.height = `${fh}px`
    this.rowHdrFrozenEl.hidden = fh <= 0

    this.rowHdrScrollEl.style.top = `${chh + fh}px`
    this.rowHdrScrollEl.style.width = `${rhw}px`
    this.rowHdrScrollEl.style.height = `${scrollPaneH}px`

    this.quadTLEl.style.left = `${rhw}px`
    this.quadTLEl.style.top = `${chh}px`
    this.quadTLEl.style.width = `${fw}px`
    this.quadTLEl.style.height = `${fh}px`
    this.quadTLEl.hidden = fw <= 0 || fh <= 0

    this.quadTREl.style.left = `${rhw + fw}px`
    this.quadTREl.style.top = `${chh}px`
    this.quadTREl.style.width = `${scrollPaneW}px`
    this.quadTREl.style.height = `${fh}px`
    this.quadTREl.hidden = fh <= 0

    this.quadBLEl.style.left = `${rhw}px`
    this.quadBLEl.style.top = `${chh + fh}px`
    this.quadBLEl.style.width = `${fw}px`
    this.quadBLEl.style.height = `${scrollPaneH}px`
    this.quadBLEl.hidden = fw <= 0

    this.quadBREl.style.left = `${rhw + fw}px`
    this.quadBREl.style.top = `${chh + fh}px`
    this.quadBREl.style.width = `${scrollPaneW}px`
    this.quadBREl.style.height = `${scrollPaneH}px`

    this.freezeLineHEl.hidden = fh <= 0
    if (fh > 0) this.freezeLineHEl.style.top = `${chh + fh - 1}px`
    this.freezeLineVEl.hidden = fw <= 0
    if (fw > 0) this.freezeLineVEl.style.left = `${rhw + fw - 1}px`

    // Determine visible scrollable row & column index ranges
    const visColStart = Math.max(
      this.effFreezeCol,
      lowerBoundOffset(this.colOffsets, sheet.colCount, fw + scrollLeft)
    )
    let visColEnd = visColStart
    const maxVisX = fw + scrollLeft + scrollPaneW
    while (visColEnd < sheet.colCount - 1 && this.colOffsets[visColEnd] < maxVisX) {
      visColEnd++
    }

    const visRowStart = Math.max(
      this.effFreezeRow,
      lowerBoundOffset(this.rowOffsets, sheet.rowCount, fh + scrollTop)
    )
    let visRowEnd = visRowStart
    const maxVisY = fh + scrollTop + scrollPaneH
    while (visRowEnd < sheet.rowCount - 1 && this.rowOffsets[visRowEnd] < maxVisY) {
      visRowEnd++
    }

    // Extract active formula references when editing a formula
    const activeSheetIdx = this.cb.getActiveSheetIndex()
    const wb = this.cb.getWorkbook()
    let formulaRefs: FormulaReferenceSpan[] = []
    if (this.editing && this.editDraft.startsWith('=')) {
      const originSheetName = wb.sheets[this.editOriginSheetIndex]?.name ?? sheet.name
      const allRefs = extractFormulaReferences(this.editDraft, originSheetName)
      formulaRefs = allRefs.filter((ref) => {
        const targetName = (ref.sheetName ?? originSheetName).toLowerCase()
        return targetName === sheet.name.toLowerCase()
      })
    }

    // Render Headers
    if (fw > 0) {
      this.renderColHeaders(this.colHdrFrozenEl, sheet, 0, this.effFreezeCol - 1, 0)
    }
    this.renderColHeaders(this.colHdrScrollEl, sheet, visColStart, visColEnd, fw + scrollLeft)

    if (fh > 0) {
      this.renderRowHeaders(this.rowHdrFrozenEl, sheet, 0, this.effFreezeRow - 1, 0)
    }
    this.renderRowHeaders(this.rowHdrScrollEl, sheet, visRowStart, visRowEnd, fh + scrollTop)

    // Render 4 Cell Quadrants
    const showFormulas = this.cb.getShowFormulas()
    if (fw > 0 && fh > 0) {
      this.renderQuadrant(
        this.quadTLEl,
        sheet,
        0,
        this.effFreezeRow - 1,
        0,
        this.effFreezeCol - 1,
        0,
        0,
        showFormulas,
        formulaRefs,
        activeSheetIdx
      )
    }
    if (fh > 0) {
      this.renderQuadrant(
        this.quadTREl,
        sheet,
        0,
        this.effFreezeRow - 1,
        visColStart,
        visColEnd,
        fw + scrollLeft,
        0,
        showFormulas,
        formulaRefs,
        activeSheetIdx
      )
    }
    if (fw > 0) {
      this.renderQuadrant(
        this.quadBLEl,
        sheet,
        visRowStart,
        visRowEnd,
        0,
        this.effFreezeCol - 1,
        0,
        fh + scrollTop,
        showFormulas,
        formulaRefs,
        activeSheetIdx
      )
    }
    this.renderQuadrant(
      this.quadBREl,
      sheet,
      visRowStart,
      visRowEnd,
      visColStart,
      visColEnd,
      fw + scrollLeft,
      fh + scrollTop,
      showFormulas,
      formulaRefs,
      activeSheetIdx
    )

    if (this.editing && !this.cellEditorEl.hidden) {
      this.positionInCellEditor()
    }
  }

  private renderColHeaders(
    container: HTMLElement,
    sheet: SheetData,
    startC: number,
    endC: number,
    offsetX: number
  ): void {
    const frag = document.createDocumentFragment()
    const af = sheet.autoFilter

    for (let c = startC; c <= endC && c < sheet.colCount; c++) {
      const x = this.colOffsets[c] - offsetX
      const w = this.colOffsets[c + 1] - this.colOffsets[c]
      if (w <= 0) continue

      const hdr = h('div', 'wb-col-hdr', colIndexToLetter(c))
      if (c >= this.range.startCol && c <= this.range.endCol) {
        hdr.classList.add('is-selected')
      }
      hdr.style.left = `${x}px`
      hdr.style.width = `${w}px`
      hdr.dataset.col = String(c)

      if (af && c >= af.range.startCol && c <= af.range.endCol) {
        const isFiltered = af.allowedValues.has(c)
        const fBtn = h('button', `wb-filter-btn${isFiltered ? ' is-filtered' : ''}`)
        fBtn.type = 'button'
        fBtn.title = isFiltered ? 'Edit active column filter' : 'Filter or sort column'
        fBtn.append(svgIcon('filter', 'ic'))
        fBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation())
        fBtn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          this.openFilterPopover(c, fBtn)
        })
        hdr.append(fBtn)
      }

      const resizer = h('div', 'wb-col-resizer')
      resizer.dataset.resizeCol = String(c)
      hdr.append(resizer)
      frag.append(hdr)
    }

    container.replaceChildren(frag)
  }

  private renderRowHeaders(
    container: HTMLElement,
    sheet: SheetData,
    startR: number,
    endR: number,
    offsetY: number
  ): void {
    const frag = document.createDocumentFragment()

    for (let r = startR; r <= endR && r < sheet.rowCount; r++) {
      const y = this.rowOffsets[r] - offsetY
      const hgt = this.rowOffsets[r + 1] - this.rowOffsets[r]
      if (hgt <= 0) continue

      const hdr = h('div', 'wb-row-hdr', String(r + 1))
      if (r >= this.range.startRow && r <= this.range.endRow) {
        hdr.classList.add('is-selected')
      }
      hdr.style.top = `${y}px`
      hdr.style.height = `${hgt}px`
      hdr.dataset.row = String(r)

      const resizer = h('div', 'wb-row-resizer')
      resizer.dataset.resizeRow = String(r)
      hdr.append(resizer)
      frag.append(hdr)
    }

    container.replaceChildren(frag)
  }

  private renderQuadrant(
    container: HTMLElement,
    sheet: SheetData,
    startR: number,
    endR: number,
    startC: number,
    endC: number,
    offsetX: number,
    offsetY: number,
    showFormulas: boolean,
    formulaRefs: readonly FormulaReferenceSpan[],
    activeSheetIdx: number
  ): void {
    const frag = document.createDocumentFragment()
    const renderedMerges = new Set<MergeRegion>()

    for (let r = startR; r <= endR && r < sheet.rowCount; r++) {
      const rowH = this.rowOffsets[r + 1] - this.rowOffsets[r]
      if (rowH <= 0) continue

      for (let c = startC; c <= endC && c < sheet.colCount; c++) {
        const merge = sheet.merges.length > 0 ? findMergeAt(sheet, r, c) : null
        if (merge) {
          if (renderedMerges.has(merge)) continue
          renderedMerges.add(merge)
          const cell = sheet.cells.get(cellKey(merge.startRow, merge.startCol))
          const left = this.colOffsets[merge.startCol] - offsetX
          const top = this.rowOffsets[merge.startRow] - offsetY
          const width = this.colOffsets[Math.min(sheet.colCount, merge.endCol + 1)] - this.colOffsets[merge.startCol]
          const height = this.rowOffsets[Math.min(sheet.rowCount, merge.endRow + 1)] - this.rowOffsets[merge.startRow]
          frag.append(this.buildCellDom(merge.startRow, merge.startCol, left, top, width, height, cell, true, showFormulas))
          continue
        }

        const colW = this.colOffsets[c + 1] - this.colOffsets[c]
        if (colW <= 0) continue
        const left = this.colOffsets[c] - offsetX
        const top = this.rowOffsets[r] - offsetY
        const cell = sheet.cells.get(cellKey(r, c))
        frag.append(this.buildCellDom(r, c, left, top, colW, rowH, cell, false, showFormulas))
      }
    }

    // Formula Reference Overlays (color-coded dashed borders!)
    for (const ref of formulaRefs) {
      const rr = ref.range
      if (rr.endRow < startR || rr.startRow > endR || rr.endCol < startC || rr.startCol > endC) {
        continue
      }
      const rx = this.colOffsets[Math.min(rr.startCol, sheet.colCount)] - offsetX
      const ry = this.rowOffsets[Math.min(rr.startRow, sheet.rowCount)] - offsetY
      const rw =
        this.colOffsets[Math.min(rr.endCol + 1, sheet.colCount)] -
        this.colOffsets[Math.min(rr.startCol, sheet.colCount)]
      const rh =
        this.rowOffsets[Math.min(rr.endRow + 1, sheet.rowCount)] -
        this.rowOffsets[Math.min(rr.startRow, sheet.rowCount)]
      if (rw > 0 && rh > 0) {
        const refBox = h('div', 'wb-formula-ref-rect')
        refBox.style.left = `${rx}px`
        refBox.style.top = `${ry}px`
        refBox.style.width = `${rw}px`
        refBox.style.height = `${rh}px`
        refBox.style.setProperty(
          '--ref-color',
          FORMULA_REF_COLORS[ref.colorIndex % FORMULA_REF_COLORS.length]
        )
        frag.append(refBox)
      }
    }

    // Selection Rectangle & Active Cell Outline (when not pointing to another sheet)
    const showNormalSel = !this.editing || activeSheetIdx === this.editOriginSheetIndex
    if (showNormalSel) {
      const sr = this.range
      if (!(sr.endRow < startR || sr.startRow > endR || sr.endCol < startC || sr.startCol > endC)) {
        const sx = this.colOffsets[Math.min(sr.startCol, sheet.colCount)] - offsetX
        const sy = this.rowOffsets[Math.min(sr.startRow, sheet.rowCount)] - offsetY
        const sw =
          this.colOffsets[Math.min(sr.endCol + 1, sheet.colCount)] -
          this.colOffsets[Math.min(sr.startCol, sheet.colCount)]
        const sh =
          this.rowOffsets[Math.min(sr.endRow + 1, sheet.rowCount)] -
          this.rowOffsets[Math.min(sr.startRow, sheet.rowCount)]

        const isSingle =
          sr.startRow === sr.endRow &&
          sr.startCol === sr.endCol
        const activeMerge = findMergeAt(sheet, this.active.r, this.active.c)
        const isSingleMerge =
          activeMerge !== null &&
          sr.startRow === activeMerge.startRow &&
          sr.endRow === activeMerge.endRow &&
          sr.startCol === activeMerge.startCol &&
          sr.endCol === activeMerge.endCol

        if (!isSingle && !isSingleMerge && sw > 0 && sh > 0) {
          const selEl = h('div', 'wb-sel-rect')
          selEl.style.left = `${sx}px`
          selEl.style.top = `${sy}px`
          selEl.style.width = `${sw}px`
          selEl.style.height = `${sh}px`
          frag.append(selEl)
        }

        // Active cell box
        const actStartR = activeMerge ? activeMerge.startRow : this.active.r
        const actEndR = activeMerge ? activeMerge.endRow : this.active.r
        const actStartC = activeMerge ? activeMerge.startCol : this.active.c
        const actEndC = activeMerge ? activeMerge.endCol : this.active.c

        if (!(actEndR < startR || actStartR > endR || actEndC < startC || actStartC > endC)) {
          const ax = this.colOffsets[actStartC] - offsetX
          const ay = this.rowOffsets[actStartR] - offsetY
          const aw = this.colOffsets[Math.min(actEndC + 1, sheet.colCount)] - this.colOffsets[actStartC]
          const ah = this.rowOffsets[Math.min(actEndR + 1, sheet.rowCount)] - this.rowOffsets[actStartR]
          if (aw > 0 && ah > 0) {
            const actEl = h('div', 'wb-active-rect')
            actEl.style.left = `${ax}px`
            actEl.style.top = `${ay}px`
            actEl.style.width = `${aw}px`
            actEl.style.height = `${ah}px`
            frag.append(actEl)
          }
        }

        // Drag-Fill Handle at bottom-right corner of selection
        if (
          !this.editing &&
          sr.endRow >= startR &&
          sr.endRow <= endR &&
          sr.endCol >= startC &&
          sr.endCol <= endC
        ) {
          const hx = this.colOffsets[Math.min(sr.endCol + 1, sheet.colCount)] - offsetX
          const hy = this.rowOffsets[Math.min(sr.endRow + 1, sheet.rowCount)] - offsetY
          const handle = h('div', 'wb-fill-handle')
          handle.title = 'Drag to autofill series or formulas'
          handle.style.left = `${hx}px`
          handle.style.top = `${hy}px`
          handle.dataset.fillHandle = '1'
          frag.append(handle)
        }
      }

      if (this.fillPreviewRange) {
        const fp = this.fillPreviewRange
        if (!(fp.endRow < startR || fp.startRow > endR || fp.endCol < startC || fp.startCol > endC)) {
          const fx = this.colOffsets[Math.min(fp.startCol, sheet.colCount)] - offsetX
          const fy = this.rowOffsets[Math.min(fp.startRow, sheet.rowCount)] - offsetY
          const fwRect =
            this.colOffsets[Math.min(fp.endCol + 1, sheet.colCount)] -
            this.colOffsets[Math.min(fp.startCol, sheet.colCount)]
          const fhRect =
            this.rowOffsets[Math.min(fp.endRow + 1, sheet.rowCount)] -
            this.rowOffsets[Math.min(fp.startRow, sheet.rowCount)]
          const pv = h('div', 'wb-fill-preview-rect')
          pv.style.left = `${fx}px`
          pv.style.top = `${fy}px`
          pv.style.width = `${fwRect}px`
          pv.style.height = `${fhRect}px`
          frag.append(pv)
        }
      }
    }

    container.replaceChildren(frag)
  }

  private buildCellDom(
    r: number,
    c: number,
    left: number,
    top: number,
    width: number,
    height: number,
    cell: CellData | undefined,
    isMerged: boolean,
    showFormulas: boolean
  ): HTMLDivElement {
    const el = document.createElement('div')
    el.className = 'wb-cell'
    if (isMerged) el.classList.add('is-merged')

    const key = cellKey(r, c)
    const searchMark = this.searchMatchesByCell.get(key)
    if (searchMark === 'current') el.classList.add('is-search-current')
    else if (searchMark === 'match') el.classList.add('is-search-match')

    el.style.left = `${left}px`
    el.style.top = `${top}px`
    el.style.width = `${width}px`
    el.style.height = `${height}px`

    if (!cell) return el

    const disp = formatCellDisplay(cell, { showFormulas })
    const eff = getEffectiveCellValue(cell)
    const st = cell.style

    if (showFormulas && cell.formula !== undefined) {
      el.classList.add('is-formula-mode')
    } else if (isExcelErrorString(eff)) {
      el.classList.add('is-error')
    }

    const hAlign =
      st?.hAlign ??
      (showFormulas && cell.formula !== undefined
        ? 'left'
        : isExcelErrorString(eff) || typeof eff === 'boolean'
          ? 'center'
          : typeof eff === 'number' && !cell.isDate
            ? 'right'
            : 'left')
    el.style.justifyContent =
      hAlign === 'right' ? 'flex-end' : hAlign === 'center' ? 'center' : 'flex-start'
    el.style.textAlign = hAlign

    if (st) {
      if (st.bold) el.style.fontWeight = '650'
      if (st.italic) el.style.fontStyle = 'italic'
      if (st.underline && st.strike) el.style.textDecoration = 'underline line-through'
      else if (st.underline) el.style.textDecoration = 'underline'
      else if (st.strike) el.style.textDecoration = 'line-through'
      if (st.fontFamily) el.style.fontFamily = st.fontFamily
      if (st.fontSize) el.style.fontSize = `${Math.max(9, Math.min(28, st.fontSize))}px`
      if (st.textColor && !isExcelErrorString(eff)) el.style.color = st.textColor
      if (st.fillColor && !searchMark) el.style.backgroundColor = st.fillColor
      if (st.vAlign) {
        el.style.alignItems =
          st.vAlign === 'top' ? 'flex-start' : st.vAlign === 'bottom' ? 'flex-end' : 'center'
      }
      if (st.wrap) el.classList.add('is-wrap')
      if (st.borders) {
        const bt = borderSideCss(st.borders.top)
        const br = borderSideCss(st.borders.right)
        const bb = borderSideCss(st.borders.bottom)
        const bl = borderSideCss(st.borders.left)
        if (bt) el.style.borderTop = bt
        if (br) el.style.borderRight = br
        if (bb) el.style.borderBottom = bb
        if (bl) el.style.borderLeft = bl
      }
    }

    if (disp) {
      el.textContent = disp
    }

    if (cell.note) {
      const flag = document.createElement('span')
      flag.className = 'wb-cell-note-flag'
      el.append(flag)
      el.dataset.note = cell.note
    }

    return el
  }

  private positionInCellEditor(): void {
    const sheet = this.activeSheet()
    if (!sheet || this.cb.getActiveSheetIndex() !== this.editOriginSheetIndex) {
      this.cellEditorEl.hidden = true
      return
    }
    this.ensureLayout(sheet)
    const { r, c } = this.editCoord
    const merge = findMergeAt(sheet, r, c)
    const sr = merge ? merge.startRow : r
    const er = merge ? merge.endRow : r
    const sc = merge ? merge.startCol : c
    const ec = merge ? merge.endCol : c

    const x =
      sc < this.effFreezeCol
        ? this.rowHdrW + this.colOffsets[sc]
        : this.rowHdrW + this.colOffsets[sc] - this.scrollerEl.scrollLeft
    const y =
      sr < this.effFreezeRow
        ? COL_HEADER_HEIGHT + this.rowOffsets[sr]
        : COL_HEADER_HEIGHT + this.rowOffsets[sr] - this.scrollerEl.scrollTop
    const w = Math.max(120, this.colOffsets[Math.min(ec + 1, sheet.colCount)] - this.colOffsets[sc])
    const hgt = Math.max(
      ROW_DENSITY_PX[this.cb.getDensity()] + 2,
      this.rowOffsets[Math.min(er + 1, sheet.rowCount)] - this.rowOffsets[sr]
    )

    this.cellEditorEl.style.left = `${Math.round(x)}px`
    this.cellEditorEl.style.top = `${Math.round(y)}px`
    this.cellEditorEl.style.width = `${Math.round(Math.min(w, Math.max(120, this.viewportEl.clientWidth - x - 4)))}px`
    this.cellEditorEl.style.minHeight = `${Math.round(hgt)}px`
    this.cellEditorEl.hidden = false
  }

  // ── Hit-Testing & Pointer / Keyboard Event Wiring ──────────────────────────

  private hitTestViewport(clientX: number, clientY: number): {
    area: 'corner' | 'col-header' | 'row-header' | 'cell'
    r: number
    c: number
  } | null {
    const sheet = this.activeSheet()
    if (!sheet) return null
    const rect = this.viewportEl.getBoundingClientRect()
    const vx = clientX - rect.left
    const vy = clientY - rect.top
    if (vx < 0 || vy < 0 || vx > rect.width || vy > rect.height) return null

    if (vx < this.rowHdrW && vy < COL_HEADER_HEIGHT) {
      return { area: 'corner', r: 0, c: 0 }
    }

    const colSheetX =
      vx < this.rowHdrW + this.frozenW && this.effFreezeCol > 0
        ? Math.max(0, vx - this.rowHdrW)
        : Math.max(0, vx - this.rowHdrW + this.scrollerEl.scrollLeft)
    const c = lowerBoundOffset(
      this.colOffsets,
      vx < this.rowHdrW + this.frozenW && this.effFreezeCol > 0 ? this.effFreezeCol : sheet.colCount,
      colSheetX
    )

    const rowSheetY =
      vy < COL_HEADER_HEIGHT + this.frozenH && this.effFreezeRow > 0
        ? Math.max(0, vy - COL_HEADER_HEIGHT)
        : Math.max(0, vy - COL_HEADER_HEIGHT + this.scrollerEl.scrollTop)
    const r = lowerBoundOffset(
      this.rowOffsets,
      vy < COL_HEADER_HEIGHT + this.frozenH && this.effFreezeRow > 0 ? this.effFreezeRow : sheet.rowCount,
      rowSheetY
    )

    if (vy < COL_HEADER_HEIGHT) return { area: 'col-header', r: 0, c }
    if (vx < this.rowHdrW) return { area: 'row-header', r, c: 0 }
    return { area: 'cell', r, c }
  }

  private wireEvents(): void {
    // Synchronous scroll render so cells & headers never lag behind scrollbars
    this.scrollerEl.addEventListener('scroll', () => {
      this.hideNoteTooltip()
      this.render()
    })

    // In-cell editor events
    this.cellEditorEl.addEventListener('focus', () => {
      this.activeFormulaInputSource = 'cell'
    })
    this.cellEditorEl.addEventListener('input', () => {
      this.activeFormulaInputSource = 'cell'
      this.pointRefSpan = null
      this.syncDraftFromInput(this.cellEditorEl.value, 'cell')
      this.updateFunctionSuggest(this.cellEditorEl)
    })
    this.cellEditorEl.addEventListener('keydown', (e) => {
      this.handleEditorInputKeydown(e, this.cellEditorEl, 'cell')
    })
    this.cellEditorEl.addEventListener('click', () => {
      this.pointRefSpan = null
      this.updateFunctionSuggest(this.cellEditorEl)
    })

    // Hover note tooltip
    this.viewportEl.addEventListener('pointermove', (e) => {
      const target = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('.wb-cell[data-note]') : null
      if (!target || !target.dataset.note) {
        this.hideNoteTooltip()
        return
      }
      this.showNoteTooltip(target.dataset.note, e.clientX + 12, e.clientY + 12)
    })
    this.viewportEl.addEventListener('pointerleave', () => this.hideNoteTooltip())

    // Double-click: column auto-fit OR begin in-cell edit
    this.viewportEl.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement | null
      if (target?.dataset.resizeCol !== undefined) {
        e.preventDefault()
        e.stopPropagation()
        this.autoFitColumnWidth(Number(target.dataset.resizeCol))
        return
      }
      const hit = this.hitTestViewport(e.clientX, e.clientY)
      if (hit?.area === 'cell') {
        e.preventDefault()
        this.selectCell(hit.r, hit.c, false, false)
        this.startEditing(undefined, 'cell')
      }
    })

    // Right-click themed context menu
    this.viewportEl.addEventListener('contextmenu', (e) => {
      if (e.target === this.cellEditorEl) return
      e.preventDefault()
      e.stopPropagation()
      if (this.editing) this.commitEdit()
      const hit = this.hitTestViewport(e.clientX, e.clientY)
      if (!hit) return

      if (hit.area === 'col-header') {
        if (hit.c < this.range.startCol || hit.c > this.range.endCol) {
          const sheet = this.activeSheet()
          if (sheet) {
            this.selectRange({ startRow: 0, startCol: hit.c, endRow: sheet.rowCount - 1, endCol: hit.c }, { r: 0, c: hit.c }, false)
          }
        }
        this.cb.onContextMenu({ x: e.clientX, y: e.clientY }, { kind: 'col', r: 0, c: hit.c })
        return
      }
      if (hit.area === 'row-header') {
        if (hit.r < this.range.startRow || hit.r > this.range.endRow) {
          const sheet = this.activeSheet()
          if (sheet) {
            this.selectRange({ startRow: hit.r, startCol: 0, endRow: hit.r, endCol: sheet.colCount - 1 }, { r: hit.r, c: 0 }, false)
          }
        }
        this.cb.onContextMenu({ x: e.clientX, y: e.clientY }, { kind: 'row', r: hit.r, c: 0 })
        return
      }
      if (hit.area === 'cell') {
        const inside =
          hit.r >= this.range.startRow &&
          hit.r <= this.range.endRow &&
          hit.c >= this.range.startCol &&
          hit.c <= this.range.endCol
        if (!inside) {
          this.selectCell(hit.r, hit.c, false, false)
        }
        this.cb.onContextMenu({ x: e.clientX, y: e.clientY }, { kind: 'cell', r: hit.r, c: hit.c })
      }
    })

    // Primary Pointer Interactions (Resize, Drag-Fill, Formula Pointing, Cell/Header Drag Selection)
    this.viewportEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement | null
      if (!target || target === this.cellEditorEl || target.closest('.wb-filter-btn')) return

      // 1. Column Resize Handle
      if (target.dataset.resizeCol !== undefined) {
        e.preventDefault()
        this.beginColumnResizeDrag(e, Number(target.dataset.resizeCol))
        return
      }

      // 2. Row Resize Handle
      if (target.dataset.resizeRow !== undefined) {
        e.preventDefault()
        this.beginRowResizeDrag(e, Number(target.dataset.resizeRow))
        return
      }

      // 3. Drag-Fill Handle
      if (target.dataset.fillHandle === '1') {
        e.preventDefault()
        this.beginFillHandleDrag(e)
        return
      }

      const hit = this.hitTestViewport(e.clientX, e.clientY)
      if (!hit) return

      // 4. Formula Point-and-Click / Drag Reference Insertion!
      if (hit.area === 'cell' && this.canInsertFormulaPointRef()) {
        e.preventDefault()
        const startCoord = { r: hit.r, c: hit.c }
        if (!e.shiftKey) {
          this.pointRefSpan = this.pointRefSpan
            ? { ...this.pointRefSpan, anchorCoord: startCoord }
            : null
          this.applyFormulaPointSelection({
            startRow: hit.r,
            startCol: hit.c,
            endRow: hit.r,
            endCol: hit.c
          })
        } else if (this.pointRefSpan) {
          this.applyFormulaPointSelection(
            normalizeRange({
              startRow: this.pointRefSpan.anchorCoord.r,
              startCol: this.pointRefSpan.anchorCoord.c,
              endRow: hit.r,
              endCol: hit.c
            })
          )
        }

        const onMove = (ev: PointerEvent): void => {
          const h2 = this.hitTestViewport(ev.clientX, ev.clientY)
          if (!h2 || h2.area !== 'cell' || !this.pointRefSpan) return
          const nr = normalizeRange({
            startRow: this.pointRefSpan.anchorCoord.r,
            startCol: this.pointRefSpan.anchorCoord.c,
            endRow: h2.r,
            endCol: h2.c
          })
          this.applyFormulaPointSelection(nr)
        }
        listenWindowDrag(onMove, () => {})
        return
      }

      if (this.editing) {
        this.commitEdit()
      }

      e.preventDefault()
      this.el.focus({ preventScroll: true })
      const sheet = this.activeSheet()
      if (!sheet) return

      if (hit.area === 'corner') {
        this.selectRange(
          { startRow: 0, startCol: 0, endRow: sheet.rowCount - 1, endCol: sheet.colCount - 1 },
          { r: 0, c: 0 },
          false
        )
        return
      }

      if (hit.area === 'col-header') {
        const anchorCol = e.shiftKey ? this.anchor.c : hit.c
        this.anchor = { r: 0, c: anchorCol }
        this.active = { r: 0, c: anchorCol }
        this.range = normalizeRange({
          startRow: 0,
          startCol: anchorCol,
          endRow: sheet.rowCount - 1,
          endCol: hit.c
        })
        this.render()
        this.cb.onSelectionChanged()

        const move = (ev: PointerEvent): void => {
          const h2 = this.hitTestViewport(ev.clientX, Math.max(ev.clientY, this.viewportEl.getBoundingClientRect().top + 4))
          if (!h2) return
          this.range = normalizeRange({
            startRow: 0,
            startCol: anchorCol,
            endRow: sheet.rowCount - 1,
            endCol: h2.c
          })
          this.render()
          this.cb.onSelectionChanged()
        }
        listenWindowDrag(move, () => {})
        return
      }

      if (hit.area === 'row-header') {
        const anchorRow = e.shiftKey ? this.anchor.r : hit.r
        this.anchor = { r: anchorRow, c: 0 }
        this.active = { r: anchorRow, c: 0 }
        this.range = normalizeRange({
          startRow: anchorRow,
          startCol: 0,
          endRow: hit.r,
          endCol: sheet.colCount - 1
        })
        this.render()
        this.cb.onSelectionChanged()

        const move = (ev: PointerEvent): void => {
          const h2 = this.hitTestViewport(Math.max(ev.clientX, this.viewportEl.getBoundingClientRect().left + 4), ev.clientY)
          if (!h2) return
          this.range = normalizeRange({
            startRow: anchorRow,
            startCol: 0,
            endRow: h2.r,
            endCol: sheet.colCount - 1
          })
          this.render()
          this.cb.onSelectionChanged()
        }
        listenWindowDrag(move, () => {})
        return
      }

      // 5. Cell click & drag range selection
      this.selectCell(hit.r, hit.c, e.shiftKey, false)

      const move = (ev: PointerEvent): void => {
        const vpRect = this.viewportEl.getBoundingClientRect()
        // Auto-scroll when dragging near viewport edges
        if (ev.clientY > vpRect.bottom - 18) this.scrollerEl.scrollTop += 26
        else if (ev.clientY < vpRect.top + COL_HEADER_HEIGHT + 12) this.scrollerEl.scrollTop -= 26
        if (ev.clientX > vpRect.right - 18) this.scrollerEl.scrollLeft += 48
        else if (ev.clientX < vpRect.left + this.rowHdrW + 12) this.scrollerEl.scrollLeft -= 48

        const clampedX = Math.max(vpRect.left + this.rowHdrW + 2, Math.min(ev.clientX, vpRect.right - 2))
        const clampedY = Math.max(vpRect.top + COL_HEADER_HEIGHT + 2, Math.min(ev.clientY, vpRect.bottom - 2))
        const h2 = this.hitTestViewport(clampedX, clampedY)
        if (h2 && h2.area === 'cell') {
          this.selectCell(h2.r, h2.c, true, false)
        }
      }
      listenWindowDrag(move, () => {})
    })

    // Grid Keyboard Navigation & Spreadsheet Shortcuts
    this.el.addEventListener('keydown', (e) => {
      if (this.editing) return
      const mod = e.ctrlKey || e.metaKey
      const sheet = this.activeSheet()
      if (!sheet) return

      if (mod && !e.altKey) {
        const k = e.key.toLowerCase()
        if (k === 'z') {
          e.preventDefault()
          if (e.shiftKey) this.cb.onRedo()
          else this.cb.onUndo()
          return
        }
        if (k === 'y') {
          e.preventDefault()
          this.cb.onRedo()
          return
        }
        if (k === 'c') {
          e.preventDefault()
          this.cb.onCopy(false)
          return
        }
        if (k === 'x') {
          e.preventDefault()
          this.cb.onCopy(true)
          return
        }
        if (k === 'v') {
          e.preventDefault()
          this.cb.onPaste(e.shiftKey)
          return
        }
        if (k === 'd') {
          e.preventDefault()
          this.cb.onFillDown()
          return
        }
        if (k === 'r') {
          e.preventDefault()
          this.cb.onFillRight()
          return
        }
        if (k === 'b') {
          e.preventDefault()
          this.cb.onToggleBold()
          return
        }
        if (k === 'i') {
          e.preventDefault()
          this.cb.onToggleItalic()
          return
        }
        if (k === 'u') {
          e.preventDefault()
          this.cb.onToggleUnderline()
          return
        }
        if (k === 'f') {
          e.preventDefault()
          this.cb.onOpenFind()
          return
        }
        if (k === 'a') {
          e.preventDefault()
          // Two-stage Ctrl+A: contiguous data region -> entire sheet!
          const region = findContiguousDataRegion(sheet, this.active)
          if (region && !rangesEqual(region, this.range)) {
            this.range = region
            this.render()
            this.cb.onSelectionChanged()
          } else {
            this.selectRange(
              { startRow: 0, startCol: 0, endRow: sheet.rowCount - 1, endCol: sheet.colCount - 1 },
              this.active,
              false
            )
          }
          return
        }
        if (e.key === 'Home') {
          e.preventDefault()
          this.selectCell(0, 0, e.shiftKey)
          return
        }
        if (e.key === 'End') {
          e.preventDefault()
          const { maxRow, maxCol } = getSheetUsedBounds(sheet)
          this.selectCell(Math.max(0, maxRow), Math.max(0, maxCol), e.shiftKey)
          return
        }
      }

      // Arrow keys (with Shift extend and Ctrl jump to data edge!)
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        const dr: -1 | 0 | 1 = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
        const dc: -1 | 0 | 1 = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0

        if (mod) {
          const from = e.shiftKey
            ? {
                r: dr > 0 ? this.range.endRow : dr < 0 ? this.range.startRow : this.active.r,
                c: dc > 0 ? this.range.endCol : dc < 0 ? this.range.startCol : this.active.c
              }
            : this.active
          const target = jumpToDataEdge(sheet, from, dr, dc)
          this.selectCell(target.r, target.c, e.shiftKey)
          return
        }

        if (e.shiftKey) {
          const curEndR =
            this.range.endRow !== this.anchor.r ? this.range.endRow : this.range.startRow !== this.anchor.r ? this.range.startRow : this.anchor.r
          const curEndC =
            this.range.endCol !== this.anchor.c ? this.range.endCol : this.range.startCol !== this.anchor.c ? this.range.startCol : this.anchor.c
          const nextR = this.nextVisibleRow(curEndR, dr)
          const nextC = Math.max(0, Math.min(sheet.colCount - 1, curEndC + dc))
          this.selectCell(nextR, nextC, true)
        } else {
          this.moveActiveBy(dr, dc, false)
        }
        return
      }

      if (e.key === 'Tab') {
        e.preventDefault()
        this.moveActiveBy(0, e.shiftKey ? -1 : 1, true)
        return
      }

      if (e.key === 'Enter') {
        e.preventDefault()
        this.moveActiveBy(e.shiftKey ? -1 : 1, 0, true)
        return
      }

      if (e.key === 'Home') {
        e.preventDefault()
        this.selectCell(this.active.r, 0, e.shiftKey)
        return
      }

      if (e.key === 'End') {
        e.preventDefault()
        const { maxCol } = getSheetUsedBounds(sheet)
        this.selectCell(this.active.r, Math.max(0, maxCol), e.shiftKey)
        return
      }

      if (e.key === 'PageDown' || e.key === 'PageUp') {
        e.preventDefault()
        const pageRows = Math.max(5, Math.floor((this.viewportEl.clientHeight - COL_HEADER_HEIGHT) / ROW_DENSITY_PX[this.cb.getDensity()]))
        const delta = e.key === 'PageDown' ? pageRows : -pageRows
        this.selectCell(Math.max(0, this.active.r + delta), this.active.c, e.shiftKey)
        return
      }

      if (e.key === 'F2') {
        e.preventDefault()
        this.startEditing(undefined, 'cell')
        return
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        if (e.key === 'Backspace') {
          this.cb.onClearRange(true)
        } else {
          this.cb.onClearRange(true)
        }
        return
      }

      // Direct typing starts in-cell editing immediately!
      if (!mod && !e.altKey && e.key.length === 1) {
        e.preventDefault()
        this.startEditing(e.key, 'cell')
      }
    })
  }

  private nextVisibleRow(fromR: number, dr: -1 | 0 | 1): number {
    if (dr === 0) return fromR
    const sheet = this.activeSheet()
    const maxR = (sheet?.rowCount ?? 100) - 1
    let r = Math.max(0, Math.min(maxR, fromR + dr))
    while (r > 0 && r < maxR && this.hiddenRows.has(r)) {
      r += dr
    }
    return r
  }

  private moveActiveBy(dr: number, dc: number, withinSelectionIfMulti: boolean): void {
    const sheet = this.activeSheet()
    if (!sheet) return

    const isMulti =
      this.range.endRow > this.range.startRow || this.range.endCol > this.range.startCol
    const activeMerge = findMergeAt(sheet, this.active.r, this.active.c)
    const isSingleMerge =
      activeMerge !== null &&
      this.range.startRow === activeMerge.startRow &&
      this.range.endRow === activeMerge.endRow &&
      this.range.startCol === activeMerge.startCol &&
      this.range.endCol === activeMerge.endCol

    if (withinSelectionIfMulti && isMulti && !isSingleMerge) {
      let nr = this.active.r + dr
      let nc = this.active.c + dc
      if (dr !== 0) {
        if (nr > this.range.endRow) {
          nr = this.range.startRow
          nc = nc + 1 > this.range.endCol ? this.range.startCol : nc + 1
        } else if (nr < this.range.startRow) {
          nr = this.range.endRow
          nc = nc - 1 < this.range.startCol ? this.range.endCol : nc - 1
        }
      } else if (dc !== 0) {
        if (nc > this.range.endCol) {
          nc = this.range.startCol
          nr = nr + 1 > this.range.endRow ? this.range.startRow : nr + 1
        } else if (nc < this.range.startCol) {
          nc = this.range.endCol
          nr = nr - 1 < this.range.startRow ? this.range.endRow : nr - 1
        }
      }
      this.active = { r: nr, c: nc }
      this.scrollCellIntoView(nr, nc)
      this.render()
      this.cb.onSelectionChanged()
      return
    }

    let stepR = this.active.r
    let stepC = this.active.c
    if (activeMerge) {
      if (dr > 0) stepR = activeMerge.endRow + 1
      else if (dr < 0) stepR = activeMerge.startRow - 1
      if (dc > 0) stepC = activeMerge.endCol + 1
      else if (dc < 0) stepC = activeMerge.startCol - 1
    } else {
      stepR = dr !== 0 ? this.nextVisibleRow(this.active.r, dr > 0 ? 1 : -1) : this.active.r
      stepC = this.active.c + dc
    }
    this.selectCell(Math.max(0, stepR), Math.max(0, stepC), false)
  }

  // ── Column / Row Resize & Auto-Fit + Drag-Fill Handle ──────────────────────

  private beginColumnResizeDrag(e: PointerEvent, col: number): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    const startX = e.clientX
    const startW = this.colOffsets[col + 1] - this.colOffsets[col]
    const vpRect = this.viewportEl.getBoundingClientRect()

    this.resizeGuideEl.style.top = '0'
    this.resizeGuideEl.style.bottom = '0'
    this.resizeGuideEl.style.height = '100%'
    this.resizeGuideEl.style.width = '2px'
    this.resizeGuideEl.hidden = false

    let nextW = startW
    const updateGuide = (cx: number): void => {
      nextW = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startW + (cx - startX))))
      const colLeft =
        col < this.effFreezeCol
          ? this.rowHdrW + this.colOffsets[col]
          : this.rowHdrW + this.colOffsets[col] - this.scrollerEl.scrollLeft
      this.resizeGuideEl.style.left = `${Math.max(this.rowHdrW, Math.min(vpRect.width - 2, colLeft + nextW))}px`
    }
    updateGuide(startX)

    const onMove = (ev: PointerEvent): void => updateGuide(ev.clientX)
    listenWindowDrag(onMove, (cancelled) => {
      this.resizeGuideEl.hidden = true
      if (!cancelled && nextW !== startW) {
        this.cb.onResizeColumn(col, nextW)
      }
    })
  }

  private beginRowResizeDrag(e: PointerEvent, row: number): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    const startY = e.clientY
    const startH = this.rowOffsets[row + 1] - this.rowOffsets[row]
    const vpRect = this.viewportEl.getBoundingClientRect()

    this.resizeGuideEl.style.left = '0'
    this.resizeGuideEl.style.right = '0'
    this.resizeGuideEl.style.width = '100%'
    this.resizeGuideEl.style.height = '2px'
    this.resizeGuideEl.hidden = false

    let nextH = startH
    const updateGuide = (cy: number): void => {
      nextH = Math.max(18, Math.min(360, Math.round(startH + (cy - startY))))
      const rowTop =
        row < this.effFreezeRow
          ? COL_HEADER_HEIGHT + this.rowOffsets[row]
          : COL_HEADER_HEIGHT + this.rowOffsets[row] - this.scrollerEl.scrollTop
      this.resizeGuideEl.style.top = `${Math.max(COL_HEADER_HEIGHT, Math.min(vpRect.height - 2, rowTop + nextH))}px`
    }
    updateGuide(startY)

    const onMove = (ev: PointerEvent): void => updateGuide(ev.clientY)
    listenWindowDrag(onMove, (cancelled) => {
      this.resizeGuideEl.hidden = true
      if (!cancelled && nextH !== startH) {
        this.cb.onResizeRow(row, nextH)
      }
    })
  }

  autoFitColumnWidth(col: number): void {
    const sheet = this.activeSheet()
    if (!sheet) return
    const showFormulas = this.cb.getShowFormulas()
    let maxChars = colIndexToLetter(col).length + 2
    let sampled = 0

    for (const [key, cell] of sheet.cells) {
      const { r, c } = parseCellKey(key)
      if (c !== col) continue
      const merge = sheet.merges.length > 0 ? findMergeAt(sheet, r, c) : null
      if (merge && merge.endCol > merge.startCol) continue
      const text = formatCellDisplay(cell, { showFormulas })
      if (!text) continue
      const longestLine = Math.max(...text.split('\n').map((l) => l.length))
      const boldBoost = cell.style?.bold ? 1.1 : 1
      maxChars = Math.max(maxChars, Math.ceil(longestLine * boldBoost))
      if (++sampled >= 600) break
    }

    const filterExtra =
      sheet.autoFilter && col >= sheet.autoFilter.range.startCol && col <= sheet.autoFilter.range.endCol
        ? 22
        : 0
    const px = Math.max(54, Math.min(420, Math.round(maxChars * 7.6 + 20 + filterExtra)))
    this.cb.onResizeColumn(col, px)
  }

  private beginFillHandleDrag(e: PointerEvent): void {
    const sourceRange = { ...this.range }
    let fullRange = { ...sourceRange }
    this.fillPreviewRange = fullRange

    const onMove = (ev: PointerEvent): void => {
      const vpRect = this.viewportEl.getBoundingClientRect()
      const cx = Math.max(vpRect.left + this.rowHdrW + 2, Math.min(ev.clientX, vpRect.right - 2))
      const cy = Math.max(vpRect.top + COL_HEADER_HEIGHT + 2, Math.min(ev.clientY, vpRect.bottom - 2))
      const hit = this.hitTestViewport(cx, cy)
      if (!hit || hit.area !== 'cell') return

      const dDown = Math.max(0, hit.r - sourceRange.endRow)
      const dUp = Math.max(0, sourceRange.startRow - hit.r)
      const dRight = Math.max(0, hit.c - sourceRange.endCol)
      const dLeft = Math.max(0, sourceRange.startCol - hit.c)
      const vDist = Math.max(dDown, dUp)
      const hDist = Math.max(dRight, dLeft)

      if (vDist === 0 && hDist === 0) {
        fullRange = { ...sourceRange }
      } else if (vDist >= hDist) {
        fullRange =
          dDown >= dUp
            ? { ...sourceRange, endRow: hit.r }
            : { ...sourceRange, startRow: hit.r }
      } else {
        fullRange =
          dRight >= dLeft
            ? { ...sourceRange, endCol: hit.c }
            : { ...sourceRange, startCol: hit.c }
      }
      this.fillPreviewRange = fullRange
      this.render()
    }

    listenWindowDrag(onMove, (cancelled) => {
      const target = this.fillPreviewRange
      this.fillPreviewRange = null
      if (!cancelled && target && !rangesEqual(target, sourceRange)) {
        this.cb.onDragFill(sourceRange, target)
      } else {
        this.render()
      }
    })
    void e
  }

  // ── Column Auto-Filter Popover & Cell Note Editor Popover ──────────────────

  private closeActivePopover(): void {
    if (this.activePopoverCleanup) {
      this.activePopoverCleanup()
      this.activePopoverCleanup = null
    }
  }

  private openFilterPopover(col: number, anchorBtn: HTMLElement): void {
    this.closeActivePopover()
    const sheet = this.activeSheet()
    const af = sheet?.autoFilter
    if (!sheet || !af) return

    const pop = h('div', 'wb-popover wb-filter-popover')
    pop.dataset.ownKeys = '1'

    // Quick Sort buttons
    const sortRow = h('div', 'wb-find-row')
    const ascBtn = h('button', 'wb-mini-btn', 'Sort A → Z')
    ascBtn.type = 'button'
    ascBtn.style.flex = '1'
    ascBtn.addEventListener('click', () => {
      this.closeActivePopover()
      this.cb.onSortColumn(col, 'asc')
    })
    const descBtn = h('button', 'wb-mini-btn', 'Sort Z → A')
    descBtn.type = 'button'
    descBtn.style.flex = '1'
    descBtn.addEventListener('click', () => {
      this.closeActivePopover()
      this.cb.onSortColumn(col, 'desc')
    })
    sortRow.append(ascBtn, descBtn)

    // Collect distinct display values in this column below header row
    const { maxRow } = getSheetUsedBounds(sheet)
    const endR = Math.max(af.range.endRow, maxRow)
    const counts = new Map<string, number>()
    for (let r = af.range.startRow + 1; r <= endR; r++) {
      const disp = formatCellDisplay(sheet.cells.get(cellKey(r, col)))
      counts.set(disp, (counts.get(disp) ?? 0) + 1)
    }

    const allValues = [...counts.entries()].sort((a, b) =>
      a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' })
    )
    const existingFilter = af.allowedValues.get(col)
    const checked = new Set<string>(
      existingFilter ? existingFilter : allValues.map(([v]) => v)
    )

    const searchInput = h('input', 'wb-find-input')
    searchInput.type = 'text'
    searchInput.placeholder = 'Filter values…'

    const bulkRow = h('div', 'wb-find-row')
    const selAllBtn = h('button', 'wb-mini-btn', 'Select All')
    selAllBtn.type = 'button'
    const clearBtn = h('button', 'wb-mini-btn', 'Clear')
    clearBtn.type = 'button'
    bulkRow.append(selAllBtn, clearBtn)

    const listEl = h('div', 'wb-filter-list')
    const renderList = (): void => {
      const q = searchInput.value.trim().toLowerCase()
      listEl.replaceChildren()
      for (const [val, cnt] of allValues) {
        const labelText = val === '' ? '(Blanks)' : val
        if (q && !labelText.toLowerCase().includes(q)) continue
        const row = h('label', 'wb-filter-row')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = checked.has(val)
        cb.addEventListener('change', () => {
          if (cb.checked) checked.add(val)
          else checked.delete(val)
        })
        row.append(cb, h('span', 'wb-filter-val', labelText), h('span', 'wb-filter-cnt', String(cnt)))
        listEl.append(row)
      }
    }

    selAllBtn.addEventListener('click', () => {
      for (const [v] of allValues) checked.add(v)
      renderList()
    })
    clearBtn.addEventListener('click', () => {
      checked.clear()
      renderList()
    })
    searchInput.addEventListener('input', renderList)
    renderList()

    const footRow = h('div', 'wb-find-row')
    footRow.style.justifyContent = 'flex-end'
    const resetBtn = h('button', 'wb-mini-btn', 'Reset')
    resetBtn.type = 'button'
    resetBtn.addEventListener('click', () => {
      this.closeActivePopover()
      this.cb.onUpdateColumnFilter(col, null)
    })
    const applyBtn = h('button', 'wb-legacy-save-btn', 'Apply')
    applyBtn.type = 'button'
    applyBtn.addEventListener('click', () => {
      this.closeActivePopover()
      const isAll = checked.size === allValues.length
      this.cb.onUpdateColumnFilter(col, isAll ? null : new Set(checked))
    })
    footRow.append(resetBtn, applyBtn)

    pop.append(sortRow, h('div', 'wb-pop-sep'), searchInput, bulkRow, listEl, h('div', 'wb-pop-sep'), footRow)
    document.body.append(pop)

    const r = anchorBtn.getBoundingClientRect()
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 248))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 300) - 8, r.bottom + 4)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`
    searchInput.focus({ preventScroll: true })

    const onOutside = (ev: MouseEvent): void => {
      if (!pop.contains(ev.target as Node) && !anchorBtn.contains(ev.target as Node)) {
        this.closeActivePopover()
      }
    }
    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') this.closeActivePopover()
    }
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onEsc, true)
    this.activePopoverCleanup = () => {
      document.removeEventListener('mousedown', onOutside, true)
      document.removeEventListener('keydown', onEsc, true)
      pop.remove()
    }
  }

  openCellNoteEditor(r: number, c: number): void {
    this.closeActivePopover()
    const sheet = this.activeSheet()
    if (!sheet) return
    const existing = sheet.cells.get(cellKey(r, c))?.note ?? ''

    const pop = h('div', 'wb-popover wb-note-popover')
    pop.dataset.ownKeys = '1'
    pop.append(h('div', 'wb-pop-label', `Note · ${colIndexToLetter(c)}${r + 1}`))

    const ta = h('textarea', 'wb-note-textarea')
    ta.value = existing
    ta.placeholder = 'Write a cell note…'

    const actions = h('div', 'wb-find-row')
    actions.style.justifyContent = 'flex-end'
    if (existing) {
      const delBtn = h('button', 'wb-mini-btn', 'Delete Note')
      delBtn.type = 'button'
      delBtn.addEventListener('click', () => {
        this.closeActivePopover()
        this.cb.onSaveCellNote(r, c, '')
      })
      actions.append(delBtn)
    }
    const saveBtn = h('button', 'wb-legacy-save-btn', 'Save')
    saveBtn.type = 'button'
    saveBtn.addEventListener('click', () => {
      const val = ta.value.trim()
      this.closeActivePopover()
      this.cb.onSaveCellNote(r, c, val)
    })
    actions.append(saveBtn)

    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault()
        saveBtn.click()
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        this.closeActivePopover()
      }
    })

    pop.append(ta, actions)
    document.body.append(pop)

    const vpRect = this.viewportEl.getBoundingClientRect()
    const cellX =
      vpRect.left +
      this.rowHdrW +
      (c < this.effFreezeCol ? this.colOffsets[c + 1] : this.colOffsets[c + 1] - this.scrollerEl.scrollLeft)
    const cellY =
      vpRect.top +
      COL_HEADER_HEIGHT +
      (r < this.effFreezeRow ? this.rowOffsets[r] : this.rowOffsets[r] - this.scrollerEl.scrollTop)

    pop.style.left = `${Math.round(Math.max(8, Math.min(cellX + 4, window.innerWidth - 260)))}px`
    pop.style.top = `${Math.round(Math.max(8, Math.min(cellY, window.innerHeight - 170)))}px`
    ta.focus({ preventScroll: true })

    const onOutside = (ev: MouseEvent): void => {
      if (!pop.contains(ev.target as Node)) this.closeActivePopover()
    }
    document.addEventListener('mousedown', onOutside, true)
    this.activePopoverCleanup = () => {
      document.removeEventListener('mousedown', onOutside, true)
      pop.remove()
    }
  }

  private showNoteTooltip(text: string, x: number, y: number): void {
    if (!this.noteTooltipEl) {
      this.noteTooltipEl = h('div', 'wb-note-tooltip')
      document.body.append(this.noteTooltipEl)
    }
    this.noteTooltipEl.textContent = text
    this.noteTooltipEl.style.left = `${Math.min(x, window.innerWidth - 270)}px`
    this.noteTooltipEl.style.top = `${Math.min(y, window.innerHeight - 120)}px`
  }

  private hideNoteTooltip(): void {
    this.noteTooltipEl?.remove()
    this.noteTooltipEl = null
  }
}
