// Reversible Workbook Operations & Undo/Redo Transaction Engine:
// Cell input parsing, rich + external clipboard paste, drag-fill, Mod+D / Mod+R,
// formatting & borders, merge & center, sorting, row/col splices, sheet management,
// auto-filter row visibility, and sheet/workbook find & replace.

import { computeAutoFillSeries, formatCellDisplay } from './format.ts'
import {
  evaluateWorkbookFormulas,
  renameSheetInFormula,
  shiftFormulaReferences,
  spliceFormulaReferences
} from './formula-engine.ts'
import {
  DEFAULT_MIN_COLS,
  DEFAULT_MIN_ROWS,
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  cellKey,
  cloneCell,
  cloneSheet,
  cloneStyle,
  createEmptySheet,
  dateToExcelSerial,
  findMergeAt,
  getEffectiveCellValue,
  getSheetUsedBounds,
  hasCellStyle,
  isCellCompletelyBlank,
  isExcelErrorString,
  nextSheetId,
  normalizeRange,
  parseCellKey,
  parseIsoDateString,
  type BorderLineStyle,
  type CellBorders,
  type CellCoord,
  type CellData,
  type CellRange,
  type CellStyleData,
  type MergeRegion,
  type NormalizedRange,
  type ScalarValue,
  type SheetData,
  type WorkbookModel
} from './types.ts'

// ── Undo / Redo History Stack ────────────────────────────────────────────────

export interface SelectionStateSnapshot {
  sheetIndex: number
  active: CellCoord
  range: NormalizedRange
}

type HistoryEntry =
  | {
      kind: 'cells'
      label: string
      sheetId: string
      before: Map<string, CellData | undefined>
      after: Map<string, CellData | undefined>
      selBefore: SelectionStateSnapshot
      selAfter: SelectionStateSnapshot
    }
  | {
      kind: 'structural'
      label: string
      sheetsBefore: SheetData[]
      sheetsAfter: SheetData[]
      activeSheetBefore: number
      activeSheetAfter: number
      selBefore: SelectionStateSnapshot
      selAfter: SelectionStateSnapshot
    }

export class WorkbookHistory {
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  private readonly maxDepth = 100

  clear(): void {
    this.undoStack.length = 0
    this.redoStack.length = 0
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  pushCellPatch(
    label: string,
    sheetId: string,
    before: Map<string, CellData | undefined>,
    after: Map<string, CellData | undefined>,
    selBefore: SelectionStateSnapshot,
    selAfter: SelectionStateSnapshot
  ): void {
    if (before.size === 0 && after.size === 0) return
    this.undoStack.push({
      kind: 'cells',
      label,
      sheetId,
      before,
      after,
      selBefore,
      selAfter
    })
    if (this.undoStack.length > this.maxDepth) this.undoStack.shift()
    this.redoStack.length = 0
  }

  pushStructural(
    label: string,
    sheetsBefore: SheetData[],
    sheetsAfter: SheetData[],
    activeSheetBefore: number,
    activeSheetAfter: number,
    selBefore: SelectionStateSnapshot,
    selAfter: SelectionStateSnapshot
  ): void {
    this.undoStack.push({
      kind: 'structural',
      label,
      sheetsBefore,
      sheetsAfter,
      activeSheetBefore,
      activeSheetAfter,
      selBefore,
      selAfter
    })
    if (this.undoStack.length > this.maxDepth) this.undoStack.shift()
    this.redoStack.length = 0
  }

  undo(wb: WorkbookModel): SelectionStateSnapshot | null {
    const entry = this.undoStack.pop()
    if (!entry) return null
    this.redoStack.push(entry)

    if (entry.kind === 'cells') {
      const sheet = wb.sheets.find((s) => s.id === entry.sheetId)
      if (sheet) {
        applyCellMapPatch(sheet, entry.before)
      }
      wb.activeSheetIndex = Math.max(0, Math.min(entry.selBefore.sheetIndex, wb.sheets.length - 1))
      evaluateWorkbookFormulas(wb)
      return entry.selBefore
    }

    wb.sheets = entry.sheetsBefore.map((s) => cloneSheet(s))
    wb.activeSheetIndex = Math.max(0, Math.min(entry.activeSheetBefore, wb.sheets.length - 1))
    evaluateWorkbookFormulas(wb)
    return entry.selBefore
  }

  redo(wb: WorkbookModel): SelectionStateSnapshot | null {
    const entry = this.redoStack.pop()
    if (!entry) return null
    this.undoStack.push(entry)

    if (entry.kind === 'cells') {
      const sheet = wb.sheets.find((s) => s.id === entry.sheetId)
      if (sheet) {
        applyCellMapPatch(sheet, entry.after)
      }
      wb.activeSheetIndex = Math.max(0, Math.min(entry.selAfter.sheetIndex, wb.sheets.length - 1))
      evaluateWorkbookFormulas(wb)
      return entry.selAfter
    }

    wb.sheets = entry.sheetsAfter.map((s) => cloneSheet(s))
    wb.activeSheetIndex = Math.max(0, Math.min(entry.activeSheetAfter, wb.sheets.length - 1))
    evaluateWorkbookFormulas(wb)
    return entry.selAfter
  }
}

function applyCellMapPatch(sheet: SheetData, patch: Map<string, CellData | undefined>): void {
  for (const [key, cell] of patch) {
    if (!cell || isCellCompletelyBlank(cell)) {
      sheet.cells.delete(key)
    } else {
      sheet.cells.set(key, cloneCell(cell)!)
    }
  }
}

export function runCellTransaction(
  wb: WorkbookModel,
  history: WorkbookHistory,
  label: string,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  mutate: (
    sheet: SheetData,
    setCell: (r: number, c: number, next: CellData | undefined) => void
  ) => SelectionStateSnapshot | void
): SelectionStateSnapshot {
  const sheet = wb.sheets[sheetIndex]
  if (!sheet) return selBefore

  const before = new Map<string, CellData | undefined>()
  const after = new Map<string, CellData | undefined>()

  const setCell = (r: number, c: number, next: CellData | undefined): void => {
    if (r < 0 || c < 0 || r >= EXCEL_MAX_ROWS || c >= EXCEL_MAX_COLS) return
    const key = cellKey(r, c)
    if (!before.has(key)) {
      before.set(key, cloneCell(sheet.cells.get(key)))
    }
    if (!next || isCellCompletelyBlank(next)) {
      sheet.cells.delete(key)
      after.set(key, undefined)
    } else {
      const cleaned = cloneCell(next)!
      delete cleaned.rawToken
      sheet.cells.set(key, cleaned)
      after.set(key, cloneCell(cleaned))
      if (r + 20 >= sheet.rowCount) sheet.rowCount = Math.min(EXCEL_MAX_ROWS, r + 60)
      if (c + 6 >= sheet.colCount) sheet.colCount = Math.min(EXCEL_MAX_COLS, c + 12)
    }
  }

  const customSelAfter = mutate(sheet, setCell)
  const selAfter = customSelAfter ?? selBefore
  evaluateWorkbookFormulas(wb)

  if (before.size > 0) {
    history.pushCellPatch(label, sheet.id, before, after, selBefore, selAfter)
  }
  return selAfter
}

export function runStructuralTransaction(
  wb: WorkbookModel,
  history: WorkbookHistory,
  label: string,
  selBefore: SelectionStateSnapshot,
  mutate: () => SelectionStateSnapshot | void
): SelectionStateSnapshot {
  const sheetsBefore = wb.sheets.map((s) => cloneSheet(s))
  const activeBefore = wb.activeSheetIndex

  const customSel = mutate()
  evaluateWorkbookFormulas(wb)

  const activeAfter = Math.max(0, Math.min(wb.activeSheetIndex, wb.sheets.length - 1))
  wb.activeSheetIndex = activeAfter
  const selAfter = customSel ?? {
    ...selBefore,
    sheetIndex: activeAfter
  }
  const sheetsAfter = wb.sheets.map((s) => cloneSheet(s))

  history.pushStructural(
    label,
    sheetsBefore,
    sheetsAfter,
    activeBefore,
    activeAfter,
    selBefore,
    selAfter
  )
  return selAfter
}

// ── User Cell Input Parser ───────────────────────────────────────────────────

function autoBalanceFormulaParens(body: string): string {
  let depth = 0
  let inQuotes = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes) {
      if (ch === '(') depth++
      else if (ch === ')') depth = Math.max(0, depth - 1)
    }
  }
  if (!inQuotes && depth > 0 && depth <= 4) {
    return body + ')'.repeat(depth)
  }
  return body
}

/**
 * Parses user-typed text into a `CellData` while preserving existing styling & notes.
 */
export function parseUserCellInput(
  rawInput: string,
  existing?: CellData
): CellData | undefined {
  const baseStyle = cloneStyle(existing?.style)
  const note = existing?.note

  if (rawInput === '') {
    const cleared: CellData = {
      value: null,
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
    return isCellCompletelyBlank(cleared) ? undefined : cleared
  }

  // Explicit leading apostrophe forces plain string
  if (rawInput.startsWith("'")) {
    return {
      value: rawInput.slice(1),
      quotePrefix: true,
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
  }

  // Formula
  if (rawInput.startsWith('=')) {
    const body = autoBalanceFormulaParens(rawInput.slice(1).trim())
    if (body === '') {
      return {
        value: '=',
        ...(baseStyle ? { style: baseStyle } : {}),
        ...(note ? { note } : {})
      }
    }
    return {
      value: null,
      formula: body,
      ...(existing?.isDate ? { isDate: true } : {}),
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
  }

  // Plain-text formatted cell (`@`) keeps raw text verbatim
  if (baseStyle?.numFmt === '@') {
    return {
      value: rawInput,
      style: baseStyle,
      ...(note ? { note } : {})
    }
  }

  const trimmed = rawInput.trim()

  // Boolean
  if (trimmed.toUpperCase() === 'TRUE') {
    return {
      value: true,
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
  }
  if (trimmed.toUpperCase() === 'FALSE') {
    return {
      value: false,
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
  }

  // Explicit error literal
  if (isExcelErrorString(trimmed.toUpperCase())) {
    return {
      value: trimmed.toUpperCase(),
      ...(baseStyle ? { style: baseStyle } : {}),
      ...(note ? { note } : {})
    }
  }

  // Percentage (`12.5%`, `-4%`)
  const pctMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*%$/.exec(trimmed)
  if (pctMatch) {
    const num = Number(pctMatch[1]) / 100
    const hasDec = pctMatch[1].includes('.')
    const style = baseStyle ?? {}
    if (!style.numFmt) style.numFmt = hasDec ? '0.00%' : '0%'
    return {
      value: num,
      style,
      ...(note ? { note } : {})
    }
  }

  // Currency (`$1,234.50`, `-$45`, `¥880`)
  const curMatch = /^([+-]?)\s*([$€£¥])\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/.exec(trimmed)
  if (curMatch) {
    const sign = curMatch[1] === '-' || curMatch[3].startsWith('-') ? -1 : 1
    const sym = curMatch[2]
    const rawDigits = curMatch[3].replace(/^[+-]/, '').replace(/,/g, '')
    const num = sign * Number(rawDigits)
    if (Number.isFinite(num)) {
      const hasDec = rawDigits.includes('.')
      const style = baseStyle ?? {}
      if (!style.numFmt) style.numFmt = hasDec ? `${sym}#,##0.00` : `${sym}#,##0`
      return {
        value: num,
        style,
        ...(note ? { note } : {})
      }
    }
  }

  // Comma-grouped number (`1,234.56`)
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed.replace(/,/g, ''))
    if (Number.isFinite(num)) {
      const hasDec = trimmed.includes('.')
      const style = baseStyle ?? {}
      if (!style.numFmt) style.numFmt = hasDec ? '#,##0.00' : '#,##0'
      return {
        value: num,
        style,
        ...(note ? { note } : {})
      }
    }
  }

  // Plain number without leading-zero string ambiguity (`0042` stays string!)
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) {
      return {
        value: num,
        ...(baseStyle ? { style: baseStyle } : {}),
        ...(note ? { note } : {})
      }
    }
  }

  // ISO Date (`2026-03-15`)
  const dt = parseIsoDateString(trimmed)
  if (dt) {
    const style = baseStyle ?? {}
    if (!style.numFmt) style.numFmt = trimmed.includes(':') ? 'yyyy-mm-dd hh:mm' : 'yyyy-mm-dd'
    return {
      value: dateToExcelSerial(dt),
      isDate: true,
      style,
      ...(note ? { note } : {})
    }
  }

  return {
    value: rawInput,
    ...(baseStyle ? { style: baseStyle } : {}),
    ...(note ? { note } : {})
  }
}

// ── Rich Internal + External Clipboard Operations ────────────────────────────

export interface InternalClipboardPayload {
  tsvText: string
  sheetId: string
  sheetName: string
  sourceRange: NormalizedRange
  cells: Array<Array<CellData | undefined>>
  isCut: boolean
}

export function buildClipboardCopyPayload(
  sheet: SheetData,
  range: CellRange,
  isCut = false
): InternalClipboardPayload {
  const norm = normalizeRange(range)
  const cells: Array<Array<CellData | undefined>> = []
  const tsvRows: string[] = []

  for (let r = norm.startRow; r <= norm.endRow; r++) {
    const rowCells: Array<CellData | undefined> = []
    const rowText: string[] = []
    for (let c = norm.startCol; c <= norm.endCol; c++) {
      const cell = sheet.cells.get(cellKey(r, c))
      rowCells.push(cloneCell(cell))
      const disp = formatCellDisplay(cell)
      // Quote TSV cell if it contains tabs or newlines
      if (disp.includes('\t') || disp.includes('\n') || disp.includes('\r')) {
        rowText.push(`"${disp.replace(/"/g, '""')}"`)
      } else {
        rowText.push(disp)
      }
    }
    cells.push(rowCells)
    tsvRows.push(rowText.join('\t'))
  }

  return {
    tsvText: tsvRows.join('\n'),
    sheetId: sheet.id,
    sheetName: sheet.name,
    sourceRange: norm,
    cells,
    isCut
  }
}

export function parseClipboardTsvMatrix(text: string): string[][] {
  if (!text) return []
  const trimmed = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const stripped = trimmed.endsWith('\n') ? trimmed.slice(0, -1) : trimmed
  const rows: string[][] = []
  let curRow: string[] = []
  let i = 0
  const n = stripped.length
  const delim = stripped.includes('\t') ? '\t' : stripped.includes(',') && !stripped.includes('\n') ? ',' : '\t'

  while (i <= n) {
    if (i === n) {
      if (curRow.length > 0) {
        curRow.push('')
        rows.push(curRow)
      }
      break
    }
    if (stripped[i] === '"') {
      i++
      let val = ''
      while (i < n) {
        if (stripped[i] === '"') {
          if (stripped[i + 1] === '"') {
            val += '"'
            i += 2
            continue
          }
          i++
          break
        }
        val += stripped[i++]
      }
      while (i < n && stripped[i] !== delim && stripped[i] !== '\n') i++
      curRow.push(val)
    } else {
      const start = i
      while (i < n && stripped[i] !== delim && stripped[i] !== '\n') i++
      curRow.push(stripped.slice(start, i))
    }

    if (i < n && stripped[i] === delim) {
      i++
      if (i === n) {
        curRow.push('')
        rows.push(curRow)
        break
      }
    } else if (i < n && stripped[i] === '\n') {
      i++
      rows.push(curRow)
      curRow = []
      if (i === n) {
        rows.push([''])
        break
      }
    } else if (i === n) {
      rows.push(curRow)
      break
    }
  }
  return rows
}

export function pasteIntoSheet(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  clipboardText: string,
  internalPayload: InternalClipboardPayload | null,
  valuesOnly: boolean
): SelectionStateSnapshot {
  const targetNorm = normalizeRange(selBefore.range)
  const useInternal =
    internalPayload !== null &&
    internalPayload.tsvText === clipboardText &&
    internalPayload.cells.length > 0

  if (useInternal && internalPayload) {
    const srcH = internalPayload.cells.length
    const srcW = internalPayload.cells[0]?.length ?? 1
    const selH = targetNorm.endRow - targetNorm.startRow + 1
    const selW = targetNorm.endCol - targetNorm.startCol + 1
    // Tile paste when target selection is an exact integer multiple of source block
    const tileR = !internalPayload.isCut && selH > srcH && selH % srcH === 0 ? selH / srcH : 1
    const tileC = !internalPayload.isCut && selW > srcW && selW % srcW === 0 ? selW / srcW : 1
    const destH = srcH * tileR
    const destW = srcW * tileC

    return runCellTransaction(
      wb,
      history,
      valuesOnly ? 'Paste Values' : 'Paste',
      sheetIndex,
      selBefore,
      (sheet, setCell) => {
        // If cutting within the same sheet, clear source cells first
        if (internalPayload.isCut && internalPayload.sheetId === sheet.id) {
          const sr = internalPayload.sourceRange
          for (let r = sr.startRow; r <= sr.endRow; r++) {
            for (let c = sr.startCol; c <= sr.endCol; c++) {
              setCell(r, c, undefined)
            }
          }
        }

        for (let tr = 0; tr < tileR; tr++) {
          for (let tc = 0; tc < tileC; tc++) {
            for (let rOff = 0; rOff < srcH; rOff++) {
              for (let cOff = 0; cOff < srcW; cOff++) {
                const destR = targetNorm.startRow + tr * srcH + rOff
                const destC = targetNorm.startCol + tc * srcW + cOff
                const srcCell = internalPayload.cells[rOff][cOff]
                const existing = sheet.cells.get(cellKey(destR, destC))

                if (!srcCell) {
                  if (valuesOnly) {
                    if (existing) {
                      setCell(destR, destC, {
                        value: null,
                        ...(existing.style ? { style: cloneStyle(existing.style) } : {}),
                        ...(existing.note ? { note: existing.note } : {})
                      })
                    }
                  } else {
                    setCell(destR, destC, undefined)
                  }
                  continue
                }

                if (valuesOnly) {
                  const eff = getEffectiveCellValue(srcCell)
                  setCell(destR, destC, {
                    value: eff,
                    ...(srcCell.isDate ? { isDate: true } : {}),
                    ...(existing?.style
                      ? { style: cloneStyle(existing.style) }
                      : srcCell.isDate
                        ? { style: { numFmt: 'yyyy-mm-dd' } }
                        : {}),
                    ...(existing?.note ? { note: existing.note } : {})
                  })
                } else {
                  const next = cloneCell(srcCell)!
                  if (next.formula !== undefined && !internalPayload.isCut) {
                    const dR = destR - (internalPayload.sourceRange.startRow + rOff)
                    const dC = destC - (internalPayload.sourceRange.startCol + cOff)
                    next.formula = shiftFormulaReferences(next.formula, dR, dC)
                  }
                  setCell(destR, destC, next)
                }
              }
            }
          }
        }

        // If cut came from another sheet, clear the source sheet too
        if (internalPayload.isCut && internalPayload.sheetId !== sheet.id) {
          const other = wb.sheets.find((s) => s.id === internalPayload.sheetId)
          if (other) {
            const sr = internalPayload.sourceRange
            for (let r = sr.startRow; r <= sr.endRow; r++) {
              for (let c = sr.startCol; c <= sr.endCol; c++) {
                other.cells.delete(cellKey(r, c))
              }
            }
          }
        }

        return {
          sheetIndex,
          active: { r: targetNorm.startRow, c: targetNorm.startCol },
          range: {
            startRow: targetNorm.startRow,
            startCol: targetNorm.startCol,
            endRow: targetNorm.startRow + destH - 1,
            endCol: targetNorm.startCol + destW - 1
          }
        }
      }
    )
  }

  // External TSV/text paste
  const matrix = parseClipboardTsvMatrix(clipboardText)
  if (matrix.length === 0) return selBefore
  const h = matrix.length
  const w = Math.max(1, ...matrix.map((r) => r.length))

  return runCellTransaction(wb, history, 'Paste', sheetIndex, selBefore, (sheet, setCell) => {
    for (let rOff = 0; rOff < h; rOff++) {
      for (let cOff = 0; cOff < w; cOff++) {
        const destR = targetNorm.startRow + rOff
        const destC = targetNorm.startCol + cOff
        const text = matrix[rOff][cOff] ?? ''
        const existing = sheet.cells.get(cellKey(destR, destC))
        if (valuesOnly && text.startsWith('=')) {
          setCell(destR, destC, {
            value: text,
            quotePrefix: true,
            ...(existing?.style ? { style: cloneStyle(existing.style) } : {}),
            ...(existing?.note ? { note: existing.note } : {})
          })
        } else {
          setCell(destR, destC, parseUserCellInput(text, existing))
        }
      }
    }
    return {
      sheetIndex,
      active: { r: targetNorm.startRow, c: targetNorm.startCol },
      range: {
        startRow: targetNorm.startRow,
        startCol: targetNorm.startCol,
        endRow: targetNorm.startRow + h - 1,
        endCol: targetNorm.startCol + w - 1
      }
    }
  })
}

// ── Drag-Fill Handle, Fill Down (Mod+D) & Fill Right (Mod+R) ─────────────────

export function applyDragFillRange(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  sourceRange: NormalizedRange,
  fullRange: NormalizedRange
): SelectionStateSnapshot {
  return runCellTransaction(wb, history, 'Auto Fill', sheetIndex, selBefore, (sheet, setCell) => {
    // Vertical drag-fill (downward or upward)
    if (fullRange.endRow > sourceRange.endRow || fullRange.startRow < sourceRange.startRow) {
      const isDown = fullRange.endRow > sourceRange.endRow
      const targetCount = isDown
        ? fullRange.endRow - sourceRange.endRow
        : sourceRange.startRow - fullRange.startRow
      const srcLen = sourceRange.endRow - sourceRange.startRow + 1

      for (let c = sourceRange.startCol; c <= sourceRange.endCol; c++) {
        const srcCol: Array<CellData | undefined> = []
        for (let r = sourceRange.startRow; r <= sourceRange.endRow; r++) {
          srcCol.push(cloneCell(sheet.cells.get(cellKey(r, c))))
        }
        const hasFormula = srcCol.some((cell) => cell?.formula !== undefined)
        if (hasFormula) {
          for (let k = 0; k < targetCount; k++) {
            const destR = isDown ? sourceRange.endRow + 1 + k : sourceRange.startRow - 1 - k
            const srcIdx = isDown ? k % srcLen : (((srcLen - 1 - (k % srcLen)) % srcLen) + srcLen) % srcLen
            const srcR = sourceRange.startRow + srcIdx
            const tpl = srcCol[srcIdx]
            if (!tpl) {
              setCell(destR, c, undefined)
            } else {
              const copy = cloneCell(tpl)!
              if (copy.formula !== undefined) {
                copy.formula = shiftFormulaReferences(copy.formula, destR - srcR, 0)
              }
              setCell(destR, c, copy)
            }
          }
        } else {
          const series = computeAutoFillSeries(srcCol, targetCount, isDown ? 1 : -1)
          for (let k = 0; k < series.length; k++) {
            const destR = isDown ? sourceRange.endRow + 1 + k : sourceRange.startRow - 1 - k
            const item = series[k]
            setCell(destR, c, {
              value: item.value,
              ...(item.isDate ? { isDate: true } : {}),
              ...(item.style ? { style: cloneStyle(item.style) } : {})
            })
          }
        }
      }
    } else if (fullRange.endCol > sourceRange.endCol || fullRange.startCol < sourceRange.startCol) {
      // Horizontal drag-fill (rightward or leftward)
      const isRight = fullRange.endCol > sourceRange.endCol
      const targetCount = isRight
        ? fullRange.endCol - sourceRange.endCol
        : sourceRange.startCol - fullRange.startCol
      const srcLen = sourceRange.endCol - sourceRange.startCol + 1

      for (let r = sourceRange.startRow; r <= sourceRange.endRow; r++) {
        const srcRow: Array<CellData | undefined> = []
        for (let c = sourceRange.startCol; c <= sourceRange.endCol; c++) {
          srcRow.push(cloneCell(sheet.cells.get(cellKey(r, c))))
        }
        const hasFormula = srcRow.some((cell) => cell?.formula !== undefined)
        if (hasFormula) {
          for (let k = 0; k < targetCount; k++) {
            const destC = isRight ? sourceRange.endCol + 1 + k : sourceRange.startCol - 1 - k
            const srcIdx = isRight ? k % srcLen : (((srcLen - 1 - (k % srcLen)) % srcLen) + srcLen) % srcLen
            const srcC = sourceRange.startCol + srcIdx
            const tpl = srcRow[srcIdx]
            if (!tpl) {
              setCell(r, destC, undefined)
            } else {
              const copy = cloneCell(tpl)!
              if (copy.formula !== undefined) {
                copy.formula = shiftFormulaReferences(copy.formula, 0, destC - srcC)
              }
              setCell(r, destC, copy)
            }
          }
        } else {
          const series = computeAutoFillSeries(srcRow, targetCount, isRight ? 1 : -1)
          for (let k = 0; k < series.length; k++) {
            const destC = isRight ? sourceRange.endCol + 1 + k : sourceRange.startCol - 1 - k
            const item = series[k]
            setCell(r, destC, {
              value: item.value,
              ...(item.isDate ? { isDate: true } : {}),
              ...(item.style ? { style: cloneStyle(item.style) } : {})
            })
          }
        }
      }
    }

    return {
      sheetIndex,
      active: selBefore.active,
      range: fullRange
    }
  })
}

export function fillDownSelection(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot
): SelectionStateSnapshot {
  const norm = normalizeRange(selBefore.range)
  if (norm.startRow === norm.endRow && norm.startRow === 0) return selBefore
  const srcRow = norm.startRow === norm.endRow ? norm.startRow - 1 : norm.startRow
  const startDestRow = norm.startRow === norm.endRow ? norm.startRow : norm.startRow + 1

  return runCellTransaction(wb, history, 'Fill Down', sheetIndex, selBefore, (sheet, setCell) => {
    for (let c = norm.startCol; c <= norm.endCol; c++) {
      const tpl = cloneCell(sheet.cells.get(cellKey(srcRow, c)))
      for (let r = startDestRow; r <= norm.endRow; r++) {
        if (!tpl) {
          setCell(r, c, undefined)
        } else {
          const copy = cloneCell(tpl)!
          if (copy.formula !== undefined) {
            copy.formula = shiftFormulaReferences(copy.formula, r - srcRow, 0)
          }
          setCell(r, c, copy)
        }
      }
    }
  })
}

export function fillRightSelection(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot
): SelectionStateSnapshot {
  const norm = normalizeRange(selBefore.range)
  if (norm.startCol === norm.endCol && norm.startCol === 0) return selBefore
  const srcCol = norm.startCol === norm.endCol ? norm.startCol - 1 : norm.startCol
  const startDestCol = norm.startCol === norm.endCol ? norm.startCol : norm.startCol + 1

  return runCellTransaction(wb, history, 'Fill Right', sheetIndex, selBefore, (sheet, setCell) => {
    for (let r = norm.startRow; r <= norm.endRow; r++) {
      const tpl = cloneCell(sheet.cells.get(cellKey(r, srcCol)))
      for (let c = startDestCol; c <= norm.endCol; c++) {
        if (!tpl) {
          setCell(r, c, undefined)
        } else {
          const copy = cloneCell(tpl)!
          if (copy.formula !== undefined) {
            copy.formula = shiftFormulaReferences(copy.formula, 0, c - srcCol)
          }
          setCell(r, c, copy)
        }
      }
    }
  })
}

// ── Styling, Borders & Merge Operations ──────────────────────────────────────

export function mutateRangeStyle(
  wb: WorkbookModel,
  history: WorkbookHistory,
  label: string,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  mutator: (style: CellStyleData, cell: CellData | undefined, r: number, c: number) => void
): SelectionStateSnapshot {
  const norm = normalizeRange(selBefore.range)
  // Guard huge whole-sheet selections by clamping to max(usedBounds, 200x50) so formatting doesn't allocate 1M empty cells
  const sheet = wb.sheets[sheetIndex]
  if (!sheet) return selBefore
  const { maxRow, maxCol } = getSheetUsedBounds(sheet)
  const endR =
    norm.endRow - norm.startRow > 5000 ? Math.max(norm.startRow, maxRow, 99) : norm.endRow
  const endC =
    norm.endCol - norm.startCol > 200 ? Math.max(norm.startCol, maxCol, 25) : norm.endCol

  return runCellTransaction(wb, history, label, sheetIndex, selBefore, (sh, setCell) => {
    for (let r = norm.startRow; r <= endR; r++) {
      for (let c = norm.startCol; c <= endC; c++) {
        const cur = sh.cells.get(cellKey(r, c))
        const nextStyle = cloneStyle(cur?.style) ?? {}
        mutator(nextStyle, cur, r, c)
        const next: CellData = {
          value: cur ? cur.value : null,
          ...(cur?.formula !== undefined ? { formula: cur.formula } : {}),
          ...(cur?.computed !== undefined ? { computed: cur.computed } : {}),
          ...(cur?.isDate ? { isDate: true } : {}),
          ...(cur?.quotePrefix ? { quotePrefix: true } : {}),
          ...(cur?.note ? { note: cur.note } : {}),
          ...(hasCellStyle(nextStyle) ? { style: nextStyle } : {})
        }
        setCell(r, c, next)
      }
    }
  })
}

export type BorderPreset =
  | 'all'
  | 'outside'
  | 'thick-box'
  | 'top'
  | 'bottom'
  | 'top-double-bottom'
  | 'none'

export function applyRangeBorders(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  preset: BorderPreset,
  color?: string
): SelectionStateSnapshot {
  const norm = normalizeRange(selBefore.range)
  const makeEdge = (style: BorderLineStyle) => (color ? { style, color } : { style })

  return mutateRangeStyle(wb, history, 'Format Borders', sheetIndex, selBefore, (st, _cell, r, c) => {
    if (preset === 'none') {
      delete st.borders
      return
    }
    const b: CellBorders = st.borders ? { ...st.borders } : {}
    if (preset === 'all') {
      b.top = makeEdge('thin')
      b.right = makeEdge('thin')
      b.bottom = makeEdge('thin')
      b.left = makeEdge('thin')
    } else if (preset === 'outside' || preset === 'thick-box') {
      const lineStyle: BorderLineStyle = preset === 'thick-box' ? 'medium' : 'thin'
      if (r === norm.startRow) b.top = makeEdge(lineStyle)
      if (r === norm.endRow) b.bottom = makeEdge(lineStyle)
      if (c === norm.startCol) b.left = makeEdge(lineStyle)
      if (c === norm.endCol) b.right = makeEdge(lineStyle)
    } else if (preset === 'top') {
      if (r === norm.startRow) b.top = makeEdge('thin')
    } else if (preset === 'bottom') {
      if (r === norm.endRow) b.bottom = makeEdge('thin')
    } else if (preset === 'top-double-bottom') {
      if (r === norm.startRow) b.top = makeEdge('thin')
      if (r === norm.endRow) b.bottom = makeEdge('double')
    }
    st.borders = b
  })
}

export function toggleMergeAndCenter(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot
): SelectionStateSnapshot {
  const sheet = wb.sheets[sheetIndex]
  if (!sheet) return selBefore
  const norm = normalizeRange(selBefore.range)

  return runStructuralTransaction(wb, history, 'Merge & Center', selBefore, () => {
    const overlapping = sheet.merges.filter(
      (m) =>
        !(
          m.endRow < norm.startRow ||
          m.startRow > norm.endRow ||
          m.endCol < norm.startCol ||
          m.startCol > norm.endCol
        )
    )
    if (overlapping.length > 0) {
      sheet.merges = sheet.merges.filter((m) => !overlapping.includes(m))
      return
    }
    if (norm.startRow === norm.endRow && norm.startCol === norm.endCol) return

    // Find first non-empty cell in range to preserve as the merged master value
    let keptValue: CellData | undefined
    for (let r = norm.startRow; r <= norm.endRow; r++) {
      for (let c = norm.startCol; c <= norm.endCol; c++) {
        const cell = sheet.cells.get(cellKey(r, c))
        if (!keptValue && cell && (cell.formula !== undefined || (cell.value !== null && cell.value !== ''))) {
          keptValue = cloneCell(cell)
        }
        if (r !== norm.startRow || c !== norm.startCol) {
          if (cell) {
            // Keep any border styling on covered cells, clear value/formula
            if (cell.style?.borders) {
              sheet.cells.set(cellKey(r, c), {
                value: null,
                style: { borders: cloneStyle(cell.style)?.borders }
              })
            } else {
              sheet.cells.delete(cellKey(r, c))
            }
          }
        }
      }
    }

    const masterKey = cellKey(norm.startRow, norm.startCol)
    const master = keptValue ?? cloneCell(sheet.cells.get(masterKey)) ?? { value: null }
    delete master.rawToken
    master.style = {
      ...(master.style ?? {}),
      hAlign: 'center',
      vAlign: 'middle'
    }
    sheet.cells.set(masterKey, master)
    sheet.merges.push({ ...norm })
  })
}

// ── Row & Column Structural Insert / Delete ──────────────────────────────────

export function spliceRowsOperation(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  startRow: number,
  delta: number
): SelectionStateSnapshot {
  if (delta === 0) return selBefore
  return runStructuralTransaction(
    wb,
    history,
    delta > 0 ? 'Insert Rows' : 'Delete Rows',
    selBefore,
    () => {
      const sheet = wb.sheets[sheetIndex]
      if (!sheet) return

      const nextCells = new Map<string, CellData>()
      const delCount = delta < 0 ? -delta : 0

      for (const [key, cell] of sheet.cells) {
        const { r, c } = parseCellKey(key)
        if (delta > 0) {
          const nr = r >= startRow ? r + delta : r
          const copy = cloneCell(cell)!
          delete copy.rawToken
          nextCells.set(cellKey(nr, c), copy)
        } else {
          if (r >= startRow && r < startRow + delCount) continue
          const nr = r >= startRow + delCount ? r + delta : r
          const copy = cloneCell(cell)!
          delete copy.rawToken
          nextCells.set(cellKey(nr, c), copy)
        }
      }
      sheet.cells = nextCells

      // Shift rowHeights
      const nextHeights = new Map<number, number>()
      for (const [r, h] of sheet.rowHeights) {
        if (delta > 0) {
          nextHeights.set(r >= startRow ? r + delta : r, h)
        } else if (r < startRow) {
          nextHeights.set(r, h)
        } else if (r >= startRow + delCount) {
          nextHeights.set(r + delta, h)
        }
      }
      sheet.rowHeights = nextHeights

      // Shift merges
      const nextMerges: MergeRegion[] = []
      for (const m of sheet.merges) {
        if (delta > 0) {
          nextMerges.push({
            startRow: m.startRow >= startRow ? m.startRow + delta : m.startRow,
            endRow: m.endRow >= startRow ? m.endRow + delta : m.endRow,
            startCol: m.startCol,
            endCol: m.endCol
          })
        } else {
          const delEnd = startRow + delCount - 1
          if (m.endRow < startRow) {
            nextMerges.push({ ...m })
          } else if (m.startRow > delEnd) {
            nextMerges.push({
              ...m,
              startRow: m.startRow + delta,
              endRow: m.endRow + delta
            })
          } else if (!(m.startRow >= startRow && m.endRow <= delEnd)) {
            const sr = m.startRow < startRow ? m.startRow : startRow
            const er = m.endRow > delEnd ? m.endRow + delta : startRow - 1
            if (sr <= er && (sr < er || m.startCol < m.endCol)) {
              nextMerges.push({ ...m, startRow: sr, endRow: er })
            }
          }
        }
      }
      sheet.merges = nextMerges

      if (sheet.freezeRow > startRow) {
        sheet.freezeRow = Math.max(0, sheet.freezeRow + delta)
      }

      sheet.rowCount = Math.max(DEFAULT_MIN_ROWS, sheet.rowCount + delta)

      // Splice formulas across all worksheets pointing to this sheet
      for (const sh of wb.sheets) {
        for (const cell of sh.cells.values()) {
          if (cell.formula !== undefined) {
            cell.formula = spliceFormulaReferences(
              cell.formula,
              sh.name,
              sheet.name,
              'row',
              startRow,
              delta
            )
          }
        }
      }
    }
  )
}

export function spliceColsOperation(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  startCol: number,
  delta: number
): SelectionStateSnapshot {
  if (delta === 0) return selBefore
  return runStructuralTransaction(
    wb,
    history,
    delta > 0 ? 'Insert Columns' : 'Delete Columns',
    selBefore,
    () => {
      const sheet = wb.sheets[sheetIndex]
      if (!sheet) return

      const nextCells = new Map<string, CellData>()
      const delCount = delta < 0 ? -delta : 0

      for (const [key, cell] of sheet.cells) {
        const { r, c } = parseCellKey(key)
        if (delta > 0) {
          const nc = c >= startCol ? c + delta : c
          const copy = cloneCell(cell)!
          delete copy.rawToken
          nextCells.set(cellKey(r, nc), copy)
        } else {
          if (c >= startCol && c < startCol + delCount) continue
          const nc = c >= startCol + delCount ? c + delta : c
          const copy = cloneCell(cell)!
          delete copy.rawToken
          nextCells.set(cellKey(r, nc), copy)
        }
      }
      sheet.cells = nextCells

      // Shift colWidths
      const nextWidths = new Map<number, number>()
      for (const [c, w] of sheet.colWidths) {
        if (delta > 0) {
          nextWidths.set(c >= startCol ? c + delta : c, w)
        } else if (c < startCol) {
          nextWidths.set(c, w)
        } else if (c >= startCol + delCount) {
          nextWidths.set(c + delta, w)
        }
      }
      sheet.colWidths = nextWidths

      // Shift merges
      const nextMerges: MergeRegion[] = []
      for (const m of sheet.merges) {
        if (delta > 0) {
          nextMerges.push({
            startRow: m.startRow,
            endRow: m.endRow,
            startCol: m.startCol >= startCol ? m.startCol + delta : m.startCol,
            endCol: m.endCol >= startCol ? m.endCol + delta : m.endCol
          })
        } else {
          const delEnd = startCol + delCount - 1
          if (m.endCol < startCol) {
            nextMerges.push({ ...m })
          } else if (m.startCol > delEnd) {
            nextMerges.push({
              ...m,
              startCol: m.startCol + delta,
              endCol: m.endCol + delta
            })
          } else if (!(m.startCol >= startCol && m.endCol <= delEnd)) {
            const sc = m.startCol < startCol ? m.startCol : startCol
            const ec = m.endCol > delEnd ? m.endCol + delta : startCol - 1
            if (sc <= ec && (m.startRow < m.endRow || sc < ec)) {
              nextMerges.push({ ...m, startCol: sc, endCol: ec })
            }
          }
        }
      }
      sheet.merges = nextMerges

      if (sheet.freezeCol > startCol) {
        sheet.freezeCol = Math.max(0, sheet.freezeCol + delta)
      }

      sheet.colCount = Math.max(DEFAULT_MIN_COLS, sheet.colCount + delta)

      // Splice formulas across all worksheets pointing to this sheet
      for (const sh of wb.sheets) {
        for (const cell of sh.cells.values()) {
          if (cell.formula !== undefined) {
            cell.formula = spliceFormulaReferences(
              cell.formula,
              sh.name,
              sheet.name,
              'col',
              startCol,
              delta
            )
          }
        }
      }
    }
  )
}

// ── Range & Table Sorting ────────────────────────────────────────────────────

export function sortRangeByColumn(
  wb: WorkbookModel,
  history: WorkbookHistory,
  sheetIndex: number,
  selBefore: SelectionStateSnapshot,
  sortCol: number,
  direction: 'asc' | 'desc'
): SelectionStateSnapshot {
  const sheet = wb.sheets[sheetIndex]
  if (!sheet) return selBefore

  return runStructuralTransaction(
    wb,
    history,
    direction === 'asc' ? 'Sort A → Z' : 'Sort Z → A',
    selBefore,
    () => {
      let region = normalizeRange(selBefore.range)
      const { maxRow, maxCol } = getSheetUsedBounds(sheet)
      if (maxRow < 0 || maxCol < 0) return

      // If single cell or single row selected, sort the used table region
      if (region.startRow === region.endRow) {
        region = {
          startRow: sheet.autoFilter ? sheet.autoFilter.range.startRow : 0,
          startCol: sheet.autoFilter ? sheet.autoFilter.range.startCol : 0,
          endRow: sheet.autoFilter ? Math.max(sheet.autoFilter.range.endRow, maxRow) : maxRow,
          endCol: sheet.autoFilter ? Math.max(sheet.autoFilter.range.endCol, maxCol) : maxCol
        }
      }

      // Detect header row at top of region so headers stay pinned!
      let dataStartRow = region.startRow
      if (region.endRow > region.startRow) {
        const topCell = sheet.cells.get(cellKey(region.startRow, sortCol))
        const belowCell = sheet.cells.get(cellKey(region.startRow + 1, sortCol))
        const topVal = getEffectiveCellValue(topCell)
        const belowVal = getEffectiveCellValue(belowCell)
        const hasAutoFilterHeader =
          sheet.autoFilter !== undefined && sheet.autoFilter.range.startRow === region.startRow
        const looksLikeHeader =
          hasAutoFilterHeader ||
          (region.startRow === 0 &&
            typeof topVal === 'string' &&
            topVal.trim() !== '' &&
            (!!topCell?.style?.bold || typeof belowVal === 'number' || !!belowCell?.isDate))
        if (looksLikeHeader) dataStartRow = region.startRow + 1
      }

      if (dataStartRow >= region.endRow) return

      const rowIndices: number[] = []
      for (let r = dataStartRow; r <= region.endRow; r++) rowIndices.push(r)

      // Snapshot row slices & effective sort keys
      const snapshots = rowIndices.map((origR) => {
        const sortCell = sheet.cells.get(cellKey(origR, sortCol))
        const keyVal = getEffectiveCellValue(sortCell)
        const rowMap = new Map<number, CellData>()
        for (let c = region.startCol; c <= region.endCol; c++) {
          const cell = sheet.cells.get(cellKey(origR, c))
          if (cell) rowMap.set(c, cloneCell(cell)!)
        }
        return { origR, keyVal, rowMap }
      })

      snapshots.sort((a, b) => {
        const aEmpty = a.keyVal === null || a.keyVal === ''
        const bEmpty = b.keyVal === null || b.keyVal === ''
        // Always keep blank rows at bottom in both asc and desc (Excel rule)
        if (aEmpty && bEmpty) return a.origR - b.origR
        if (aEmpty) return 1
        if (bEmpty) return -1

        let cmp = 0
        if (typeof a.keyVal === 'number' && typeof b.keyVal === 'number') {
          cmp = a.keyVal - b.keyVal
        } else if (typeof a.keyVal === 'string' && typeof b.keyVal === 'string') {
          cmp = a.keyVal.localeCompare(b.keyVal, undefined, { numeric: true, sensitivity: 'base' })
        } else if (typeof a.keyVal === 'boolean' && typeof b.keyVal === 'boolean') {
          cmp = a.keyVal === b.keyVal ? 0 : a.keyVal ? 1 : -1
        } else {
          const rank = (v: ScalarValue): number =>
            typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 3
          cmp = rank(a.keyVal) - rank(b.keyVal)
        }
        if (cmp === 0) return a.origR - b.origR
        return direction === 'asc' ? cmp : -cmp
      })

      for (let idx = 0; idx < snapshots.length; idx++) {
        const destR = dataStartRow + idx
        const snap = snapshots[idx]
        const dRow = destR - snap.origR
        for (let c = region.startCol; c <= region.endCol; c++) {
          const k = cellKey(destR, c)
          const srcCell = snap.rowMap.get(c)
          if (!srcCell) {
            sheet.cells.delete(k)
          } else {
            const moved = cloneCell(srcCell)!
            delete moved.rawToken
            if (moved.formula !== undefined && dRow !== 0) {
              moved.formula = shiftFormulaReferences(moved.formula, dRow, 0)
            }
            sheet.cells.set(k, moved)
          }
        }
      }
    }
  )
}

// ── Auto-Filter Row Visibility ───────────────────────────────────────────────

export function computeFilteredHiddenRows(sheet: SheetData): Set<number> {
  const hidden = new Set<number>()
  const af = sheet.autoFilter
  if (!af || af.allowedValues.size === 0) return hidden

  const startDataRow = af.range.startRow + 1
  const { maxRow } = getSheetUsedBounds(sheet)
  const endRow = Math.max(af.range.endRow, maxRow)

  for (let r = startDataRow; r <= endRow; r++) {
    for (const [col, allowed] of af.allowedValues) {
      const disp = formatCellDisplay(sheet.cells.get(cellKey(r, col)))
      if (!allowed.has(disp)) {
        hidden.add(r)
        break
      }
    }
  }
  return hidden
}

// ── Multi-Sheet Management ───────────────────────────────────────────────────

export function makeUniqueSheetName(wb: WorkbookModel, base = 'Sheet'): string {
  const existing = new Set(wb.sheets.map((s) => s.name.toLowerCase()))
  if (!existing.has(base.toLowerCase()) && base !== 'Sheet') return base
  let n = wb.sheets.length + 1
  while (existing.has(`${base}${n}`.toLowerCase())) n++
  return `${base}${n}`
}

export function addWorksheetOp(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  requestedName?: string
): SelectionStateSnapshot {
  return runStructuralTransaction(wb, history, 'Add Sheet', selBefore, () => {
    const name = requestedName?.trim() || makeUniqueSheetName(wb, 'Sheet')
    const newSheet = createEmptySheet(name)
    wb.sheets.push(newSheet)
    wb.activeSheetIndex = wb.sheets.length - 1
    return {
      sheetIndex: wb.activeSheetIndex,
      active: { r: 0, c: 0 },
      range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    }
  })
}

export function renameWorksheetOp(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  sheetIndex: number,
  nextNameRaw: string
): boolean {
  const sheet = wb.sheets[sheetIndex]
  const clean = nextNameRaw.replace(/[\\/?*[\]:]/g, '').trim().slice(0, 31)
  if (!sheet || !clean || clean === sheet.name) return false
  if (wb.sheets.some((s, idx) => idx !== sheetIndex && s.name.toLowerCase() === clean.toLowerCase())) {
    return false
  }
  const oldName = sheet.name
  runStructuralTransaction(wb, history, 'Rename Sheet', selBefore, () => {
    sheet.name = clean
    for (const sh of wb.sheets) {
      for (const cell of sh.cells.values()) {
        if (cell.formula !== undefined) {
          cell.formula = renameSheetInFormula(cell.formula, oldName, clean)
        }
      }
    }
  })
  return true
}

export function duplicateWorksheetOp(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  sheetIndex: number
): SelectionStateSnapshot {
  const src = wb.sheets[sheetIndex]
  if (!src) return selBefore
  return runStructuralTransaction(wb, history, 'Duplicate Sheet', selBefore, () => {
    const copy = cloneSheet(src)
    copy.id = nextSheetId()
    let n = 2
    let cand = `${src.name.slice(0, 26)} (${n})`
    const names = new Set(wb.sheets.map((s) => s.name.toLowerCase()))
    while (names.has(cand.toLowerCase())) {
      n++
      cand = `${src.name.slice(0, 26)} (${n})`
    }
    copy.name = cand
    copy.hidden = false
    wb.sheets.splice(sheetIndex + 1, 0, copy)
    wb.activeSheetIndex = sheetIndex + 1
    return {
      sheetIndex: sheetIndex + 1,
      active: { r: 0, c: 0 },
      range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    }
  })
}

export function moveWorksheetOp(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  fromIndex: number,
  toIndex: number
): SelectionStateSnapshot {
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= wb.sheets.length || toIndex >= wb.sheets.length || fromIndex === toIndex) {
    return selBefore
  }
  return runStructuralTransaction(wb, history, 'Reorder Sheet', selBefore, () => {
    const [moved] = wb.sheets.splice(fromIndex, 1)
    wb.sheets.splice(toIndex, 0, moved)
    wb.activeSheetIndex = toIndex
    return {
      ...selBefore,
      sheetIndex: toIndex
    }
  })
}

export function deleteWorksheetOp(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  sheetIndex: number
): SelectionStateSnapshot | null {
  const visibleSheets = wb.sheets.filter((s) => !s.hidden)
  const target = wb.sheets[sheetIndex]
  if (!target) return null
  if (!target.hidden && visibleSheets.length <= 1) return null

  return runStructuralTransaction(wb, history, 'Delete Sheet', selBefore, () => {
    wb.sheets.splice(sheetIndex, 1)
    let nextIdx = Math.min(sheetIndex, wb.sheets.length - 1)
    if (wb.sheets[nextIdx]?.hidden) {
      const vis = wb.sheets.findIndex((s) => !s.hidden)
      if (vis >= 0) nextIdx = vis
    }
    wb.activeSheetIndex = Math.max(0, nextIdx)
    return {
      sheetIndex: wb.activeSheetIndex,
      active: { r: 0, c: 0 },
      range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
    }
  })
}

// ── Jump to Data Edge (Ctrl+Arrows) & Smart Ctrl+A Region ────────────────────

export function jumpToDataEdge(
  sheet: SheetData,
  from: CellCoord,
  dr: -1 | 0 | 1,
  dc: -1 | 0 | 1
): CellCoord {
  const maxR = sheet.rowCount - 1
  const maxC = sheet.colCount - 1
  const hasVal = (r: number, c: number): boolean => {
    const merge = findMergeAt(sheet, r, c)
    const mr = merge ? merge.startRow : r
    const mc = merge ? merge.startCol : c
    const cell = sheet.cells.get(cellKey(mr, mc))
    if (!cell) return false
    const v = getEffectiveCellValue(cell)
    return v !== null && v !== ''
  }

  let r = from.r
  let c = from.c
  const nr = r + dr
  const nc = c + dc
  if (nr < 0 || nr > maxR || nc < 0 || nc > maxC) return from

  if (hasVal(r, c) && hasVal(nr, nc)) {
    // Walk while non-empty until last non-empty before gap/edge
    while (r + dr >= 0 && r + dr <= maxR && c + dc >= 0 && c + dc <= maxC && hasVal(r + dr, c + dc)) {
      r += dr
      c += dc
    }
    return { r, c }
  }

  // Otherwise jump across blank gap to first non-empty cell (or sheet boundary if none)
  const { maxRow: usedR, maxCol: usedC } = getSheetUsedBounds(sheet)
  const scanLimitR = dr > 0 ? Math.max(usedR, r) : maxR
  const scanLimitC = dc > 0 ? Math.max(usedC, c) : maxC

  let curR = nr
  let curC = nc
  while (curR >= 0 && curR <= scanLimitR && curC >= 0 && curC <= scanLimitC) {
    if (hasVal(curR, curC)) return { r: curR, c: curC }
    curR += dr
    curC += dc
  }

  if (dr > 0) return { r: usedR > from.r ? usedR : maxR, c }
  if (dr < 0) return { r: 0, c }
  if (dc > 0) return { r, c: usedC > from.c ? usedC : maxC }
  return { r, c: 0 }
}

export function findContiguousDataRegion(sheet: SheetData, seed: CellCoord): NormalizedRange | null {
  const isPopulated = (r: number, c: number): boolean => {
    const cell = sheet.cells.get(cellKey(r, c))
    if (!cell) return false
    const v = getEffectiveCellValue(cell)
    return v !== null && v !== ''
  }

  // Check seed or immediate 8-neighborhood
  let hasAny = isPopulated(seed.r, seed.c)
  if (!hasAny) {
    for (let dr = -1; dr <= 1 && !hasAny; dr++) {
      for (let dc = -1; dc <= 1 && !hasAny; dc++) {
        if (seed.r + dr >= 0 && seed.c + dc >= 0 && isPopulated(seed.r + dr, seed.c + dc)) {
          hasAny = true
        }
      }
    }
  }
  if (!hasAny) return null

  const { maxRow, maxCol } = getSheetUsedBounds(sheet)
  let top = seed.r
  let bottom = seed.r
  let left = seed.c
  let right = seed.c

  let expanded = true
  let guard = 0
  while (expanded && guard++ < 500) {
    expanded = false
    if (top > 0) {
      for (let c = Math.max(0, left - 1); c <= Math.min(maxCol, right + 1); c++) {
        if (isPopulated(top - 1, c)) {
          top--
          expanded = true
          break
        }
      }
    }
    if (bottom < maxRow) {
      for (let c = Math.max(0, left - 1); c <= Math.min(maxCol, right + 1); c++) {
        if (isPopulated(bottom + 1, c)) {
          bottom++
          expanded = true
          break
        }
      }
    }
    if (left > 0) {
      for (let r = top; r <= bottom; r++) {
        if (isPopulated(r, left - 1)) {
          left--
          expanded = true
          break
        }
      }
    }
    if (right < maxCol) {
      for (let r = top; r <= bottom; r++) {
        if (isPopulated(r, right + 1)) {
          right++
          expanded = true
          break
        }
      }
    }
  }

  return { startRow: top, startCol: left, endRow: bottom, endCol: right }
}

// ── In-Document Search & Replace (Sheet | Workbook Scope) ────────────────────

export interface WorkbookSearchMatch {
  sheetIndex: number
  r: number
  c: number
  display: string
}

export function findInWorkbook(
  wb: WorkbookModel,
  query: string,
  opts: {
    scope: 'sheet' | 'workbook'
    activeSheetIndex: number
    matchCase?: boolean
    showFormulas?: boolean
  }
): WorkbookSearchMatch[] {
  if (!query) return []
  const needle = opts.matchCase ? query : query.toLowerCase()
  const sheetIndices =
    opts.scope === 'workbook'
      ? wb.sheets.map((_, idx) => idx).filter((idx) => !wb.sheets[idx].hidden || idx === opts.activeSheetIndex)
      : [opts.activeSheetIndex]

  const matches: WorkbookSearchMatch[] = []
  for (const sIdx of sheetIndices) {
    const sheet = wb.sheets[sIdx]
    if (!sheet) continue
    const coords: Array<{ r: number; c: number; cell: CellData }> = []
    for (const [key, cell] of sheet.cells) {
      const { r, c } = parseCellKey(key)
      coords.push({ r, c, cell })
    }
    coords.sort((a, b) => (a.r !== b.r ? a.r - b.r : a.c - b.c))

    for (const { r, c, cell } of coords) {
      const disp = formatCellDisplay(cell, { showFormulas: opts.showFormulas })
      const formulaSrc = cell.formula !== undefined ? `=${cell.formula}` : ''
      const hayDisp = opts.matchCase ? disp : disp.toLowerCase()
      const hayForm = opts.matchCase ? formulaSrc : formulaSrc.toLowerCase()
      if ((disp && hayDisp.includes(needle)) || (formulaSrc && hayForm.includes(needle))) {
        matches.push({ sheetIndex: sIdx, r, c, display: disp })
      }
    }
  }
  return matches
}

export function replaceMatchesInWorkbook(
  wb: WorkbookModel,
  history: WorkbookHistory,
  selBefore: SelectionStateSnapshot,
  targets: readonly WorkbookSearchMatch[],
  query: string,
  replacement: string,
  matchCase = false
): number {
  if (!query || targets.length === 0) return 0
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const rx = new RegExp(escaped, matchCase ? 'g' : 'gi')

  let count = 0
  const touchesMultiSheets = new Set(targets.map((t) => t.sheetIndex)).size > 1

  if (!touchesMultiSheets) {
    const sIdx = targets[0].sheetIndex
    runCellTransaction(wb, history, 'Replace', sIdx, selBefore, (sheet, setCell) => {
      for (const m of targets) {
        const cell = sheet.cells.get(cellKey(m.r, m.c))
        if (!cell) continue
        if (cell.formula !== undefined) {
          const src = `=${cell.formula}`
          if (rx.test(src)) {
            rx.lastIndex = 0
            const nextSrc = src.replace(rx, replacement)
            setCell(m.r, m.c, parseUserCellInput(nextSrc, cell))
            count++
          }
        } else {
          const disp = formatCellDisplay(cell)
          if (rx.test(disp)) {
            rx.lastIndex = 0
            const nextStr = disp.replace(rx, replacement)
            setCell(m.r, m.c, parseUserCellInput(nextStr, cell))
            count++
          }
        }
      }
    })
    return count
  }

  runStructuralTransaction(wb, history, 'Replace All in Workbook', selBefore, () => {
    for (const m of targets) {
      const sheet = wb.sheets[m.sheetIndex]
      const cell = sheet?.cells.get(cellKey(m.r, m.c))
      if (!sheet || !cell) continue
      const rawSrc = cell.formula !== undefined ? `=${cell.formula}` : formatCellDisplay(cell)
      if (rx.test(rawSrc)) {
        rx.lastIndex = 0
        const nextStr = rawSrc.replace(rx, replacement)
        const parsed = parseUserCellInput(nextStr, cell)
        if (!parsed) sheet.cells.delete(cellKey(m.r, m.c))
        else {
          delete parsed.rawToken
          sheet.cells.set(cellKey(m.r, m.c), parsed)
        }
        count++
      }
    }
  })
  return count
}
