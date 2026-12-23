// Cell display formatting, Excel numFmt engine, tabular exporters (Markdown, JSON,
// CSV/TSV, standalone HTML), column inspector statistics, and live aggregations.

import {
  cellKey,
  colIndexToLetter,
  excelSerialToDate,
  findMergeAt,
  formatDateUTC,
  getEffectiveCellValue,
  getSheetUsedBounds,
  isDateNumberFormat,
  isExcelErrorString,
  normalizeRange,
  type CellData,
  type CellRange,
  type NormalizedRange,
  type ScalarValue,
  type SheetData,
  type WorkbookModel
} from './types.ts'

// ── Number & Value Display Formatting ────────────────────────────────────────

export const NUMBER_FORMAT_PRESETS: ReadonlyArray<{ id: string; label: string; sample: string; numFmt?: string }> = [
  { id: 'general', label: 'General', sample: 'Auto', numFmt: undefined },
  { id: 'number', label: 'Number', sample: '1,234.56', numFmt: '#,##0.00' },
  { id: 'integer', label: 'Integer', sample: '1,235', numFmt: '#,##0' },
  { id: 'currency', label: 'Currency', sample: '$1,234.56', numFmt: '$#,##0.00' },
  { id: 'currency-cny', label: 'Currency (¥)', sample: '¥1,234.56', numFmt: '¥#,##0.00' },
  { id: 'percent', label: 'Percent', sample: '12.34%', numFmt: '0.00%' },
  { id: 'percent-int', label: 'Percent (0%)', sample: '12%', numFmt: '0%' },
  { id: 'date', label: 'Date (ISO)', sample: '2026-03-15', numFmt: 'yyyy-mm-dd' },
  { id: 'scientific', label: 'Scientific', sample: '1.23E+03', numFmt: '0.00E+00' },
  { id: 'text', label: 'Plain Text', sample: 'Abc', numFmt: '@' }
]

function formatFixedWithThousands(num: number, decimals: number, useThousands: boolean): string {
  const abs = Math.abs(num)
  const fixed = abs.toFixed(Math.max(0, Math.min(20, decimals)))
  const [intPart, decPart] = fixed.split('.')
  const formattedInt = useThousands
    ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    : intPart
  return decPart !== undefined ? `${formattedInt}.${decPart}` : formattedInt
}

export function formatNumberWithNumFmt(num: number, numFmt?: string, isDate = false): string {
  if (!Number.isFinite(num)) return String(num)

  if (isDate || isDateNumberFormat(numFmt)) {
    return formatDateUTC(excelSerialToDate(num), numFmt || 'yyyy-mm-dd')
  }

  if (!numFmt || numFmt === 'General' || numFmt === 'general' || numFmt === '@') {
    if (Object.is(num, -0)) return '0'
    // Avoid floating-point noise like 0.30000000000000004 while preserving genuine precision
    if (Math.abs(num) >= 1e12 || (num !== 0 && Math.abs(num) < 1e-6)) {
      return num.toExponential(4).replace(/e([+-])(\d)$/, 'E$10$2').replace('e', 'E')
    }
    const clean = Number(num.toPrecision(12))
    return String(clean)
  }

  // Handle multi-section Excel format codes: positive;negative;zero;text
  const sections = splitFormatSections(numFmt)
  if (num === 0 && sections.length >= 3) {
    const zeroSec = stripFormatMeta(sections[2])
    if (!/[0#?]/.test(zeroSec)) {
      return zeroSec.replace(/"/g, '') || '0'
    }
    return applySingleNumericSection(0, sections[2], false)
  }
  if (num < 0 && sections.length >= 2) {
    return applySingleNumericSection(Math.abs(num), sections[1], false)
  }
  return applySingleNumericSection(num, sections[0], num < 0)
}

function splitFormatSections(fmt: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  let inBrackets = false
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i]
    if (ch === '\\') {
      cur += fmt.slice(i, i + 2)
      i++
      continue
    }
    if (ch === '"' && !inBrackets) inQuotes = !inQuotes
    else if (ch === '[' && !inQuotes) inBrackets = true
    else if (ch === ']' && !inQuotes) inBrackets = false
    else if (ch === ';' && !inQuotes && !inBrackets) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out
}

function stripFormatMeta(section: string): string {
  return section
    .replace(/\[(?:Red|Blue|Green|Yellow|Cyan|Magenta|White|Black|Color\s*\d+|\$-?[0-9A-Fa-f]+)\]/gi, '')
    .replace(/\[([€£¥₩₹$][^\]]*)\]/g, (_m, sym: string) => sym.split('-')[0] ?? '$')
    .replace(/_\S/g, '')
    .replace(/\*\S/g, '')
}

function applySingleNumericSection(val: number, rawSection: string, needsMinus: boolean): string {
  const sec = stripFormatMeta(rawSection)

  // Scientific notation (e.g. 0.00E+00)
  const sciMatch = /([0#]+(?:\.[0#]+)?)E[+-][0#]+/i.exec(sec)
  if (sciMatch) {
    const dotIdx = sciMatch[1].indexOf('.')
    const decimals = dotIdx >= 0 ? sciMatch[1].length - dotIdx - 1 : 0
    const exp = val.toExponential(decimals).toUpperCase()
    return exp.replace(/E([+-])(\d)$/, 'E$10$2')
  }

  const isPercent = /%/.test(sec.replace(/"[^"]*"/g, ''))
  const scaled = isPercent ? val * 100 : val

  const unquoted = sec.replace(/"[^"]*"/g, '')
  const useThousands = /[,][0#?]/.test(unquoted) || /[0#?][,]/.test(unquoted)

  // Extract decimal count
  const dotMatch = /\.([0#?]+)/.exec(unquoted)
  const maxDecimals = dotMatch ? dotMatch[1].length : 0
  const minDecimals = dotMatch ? (dotMatch[1].match(/0/g)?.length ?? 0) : 0

  let numStr = formatFixedWithThousands(scaled, maxDecimals, useThousands)
  if (maxDecimals > minDecimals && numStr.includes('.')) {
    while (numStr.endsWith('0')) {
      const decLen = numStr.length - numStr.indexOf('.') - 1
      if (decLen <= minDecimals) break
      numStr = numStr.slice(0, -1)
    }
    if (numStr.endsWith('.')) numStr = numStr.slice(0, -1)
  }

  // Extract currency / literal prefix & suffix
  const firstPlaceholder = sec.search(/[0#?]/)
  const lastPlaceholder = findLastPlaceholderIndex(sec)
  if (firstPlaceholder < 0 || lastPlaceholder < 0) {
    return `${needsMinus ? '-' : ''}${numStr}${isPercent ? '%' : ''}`
  }

  const prefix = cleanLiteralPart(sec.slice(0, firstPlaceholder))
  const suffix = cleanLiteralPart(sec.slice(lastPlaceholder + 1))

  if (needsMinus) {
    return `-${prefix}${numStr}${suffix}`
  }
  return `${prefix}${numStr}${suffix}`
}

function findLastPlaceholderIndex(s: string): number {
  let inQ = false
  let last = -1
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"') inQ = !inQ
    else if (!inQ && /[0#?]/.test(s[i])) last = i
  }
  return last
}

function cleanLiteralPart(part: string): string {
  return part.replace(/"/g, '').replace(/\\(.)/g, '$1')
}

export function adjustNumFmtDecimals(currentFmt: string | undefined, sampleValue: ScalarValue, delta: 1 | -1): string {
  const baseFmt = currentFmt && currentFmt !== 'General' ? currentFmt : inferBaseFmt(sampleValue)
  const isPercent = baseFmt.includes('%')
  const currencyMatch = /^([$€£¥₩₹])/.exec(stripFormatMeta(baseFmt).trim())
  const currency = currencyMatch ? currencyMatch[1] : ''
  const useThousands = baseFmt.includes(',') || (!isPercent && currency !== '')

  const dotMatch = /\.([0#]+)/.exec(baseFmt)
  let decimals = dotMatch ? dotMatch[1].length : inferInitialDecimals(sampleValue, isPercent)
  decimals = Math.max(0, Math.min(10, decimals + delta))

  const intPattern = useThousands ? '#,##0' : '0'
  const decPattern = decimals > 0 ? `.${'0'.repeat(decimals)}` : ''
  return `${currency}${intPattern}${decPattern}${isPercent ? '%' : ''}`
}

function inferBaseFmt(val: ScalarValue): string {
  if (typeof val === 'number') {
    if (!Number.isInteger(val)) {
      const dec = String(Number(val.toPrecision(10))).split('.')[1]?.length ?? 2
      return `0.${'0'.repeat(Math.min(6, dec))}`
    }
    return '0'
  }
  return '0.00'
}

function inferInitialDecimals(val: ScalarValue, isPercent: boolean): number {
  if (typeof val === 'number') {
    const scaled = isPercent ? val * 100 : val
    if (Number.isInteger(scaled)) return 0
    return Math.min(6, String(Number(scaled.toPrecision(10))).split('.')[1]?.length ?? 2)
  }
  return 2
}

/**
 * Formats a `CellData` for display in the grid, markdown exports, and filter lists.
 */
export function formatCellDisplay(
  cell: CellData | undefined,
  opts?: { showFormulas?: boolean }
): string {
  if (!cell) return ''
  if (opts?.showFormulas && cell.formula !== undefined) {
    return `=${cell.formula}`
  }
  const val = getEffectiveCellValue(cell)
  if (val === null || val === undefined) return ''
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE'
  if (typeof val === 'number') {
    return formatNumberWithNumFmt(val, cell.style?.numFmt, !!cell.isDate)
  }
  return String(val)
}

/**
 * Returns the raw editable string shown in the Formula Bar or In-Cell Editor when editing begins.
 */
export function getCellEditText(cell: CellData | undefined): string {
  if (!cell) return ''
  if (cell.formula !== undefined) return `=${cell.formula}`
  if (cell.value === null || cell.value === undefined) return ''
  if (cell.quotePrefix && typeof cell.value === 'string') return `'${cell.value}`
  if (cell.isDate && typeof cell.value === 'number') {
    return formatDateUTC(excelSerialToDate(cell.value), cell.style?.numFmt || 'yyyy-mm-dd')
  }
  if (typeof cell.value === 'boolean') return cell.value ? 'TRUE' : 'FALSE'
  return String(cell.value)
}

// ── Structured Exporters (Markdown GFM, JSON, CSV/TSV, Standalone HTML) ──────

function clampExportRange(sheet: SheetData, range?: CellRange): NormalizedRange {
  if (range) return normalizeRange(range)
  const { maxRow, maxCol } = getSheetUsedBounds(sheet)
  if (maxRow < 0 || maxCol < 0) {
    return { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
  }
  return { startRow: 0, startCol: 0, endRow: maxRow, endCol: maxCol }
}

function escapeMdCell(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
    .trim()
}

/**
 * Formats a sheet range as a clean, aligned GitHub-Flavored Markdown table.
 */
export function formatRangeAsMarkdownTable(
  sheet: SheetData,
  range?: CellRange,
  opts?: { showFormulas?: boolean }
): string {
  const norm = clampExportRange(sheet, range)
  const rowCount = norm.endRow - norm.startRow + 1
  const colCount = norm.endCol - norm.startCol + 1

  const matrix: string[][] = []
  const colAligns: Array<'left' | 'center' | 'right'> = new Array(colCount).fill('left')

  for (let rOff = 0; rOff < rowCount; rOff++) {
    const r = norm.startRow + rOff
    const rowArr: string[] = []
    for (let cOff = 0; cOff < colCount; cOff++) {
      const c = norm.startCol + cOff
      const merge = findMergeAt(sheet, r, c)
      let cell = sheet.cells.get(cellKey(r, c))
      if (merge && (merge.startRow !== r || merge.startCol !== c)) {
        cell = undefined
      }
      rowArr.push(escapeMdCell(formatCellDisplay(cell, opts)))
    }
    matrix.push(rowArr)
  }

  // Detect column alignment from explicit cell alignment or numeric majority in data rows
  for (let cOff = 0; cOff < colCount; cOff++) {
    const c = norm.startCol + cOff
    let numCount = 0
    let nonEmptyCount = 0
    let explicitAlign: 'left' | 'center' | 'right' | undefined
    const dataStart = rowCount > 1 ? 1 : 0
    for (let rOff = dataStart; rOff < rowCount; rOff++) {
      const cell = sheet.cells.get(cellKey(norm.startRow + rOff, c))
      if (!cell) continue
      const eff = getEffectiveCellValue(cell)
      if (eff === null || eff === '') continue
      nonEmptyCount++
      if (!explicitAlign && cell.style?.hAlign) explicitAlign = cell.style.hAlign
      if (typeof eff === 'number' && !cell.isDate) numCount++
    }
    if (explicitAlign) {
      colAligns[cOff] = explicitAlign
    } else if (nonEmptyCount > 0 && numCount === nonEmptyCount) {
      colAligns[cOff] = 'right'
    }
  }

  // If single row selected, synthesize column letter header so output is always a valid GFM table
  let headerRow: string[]
  let bodyRows: string[][]
  if (matrix.length === 1) {
    headerRow = []
    for (let cOff = 0; cOff < colCount; cOff++) {
      headerRow.push(colIndexToLetter(norm.startCol + cOff))
    }
    bodyRows = matrix
  } else {
    headerRow = matrix[0].map((v, idx) => (v !== '' ? v : colIndexToLetter(norm.startCol + idx)))
    bodyRows = matrix.slice(1)
  }

  const widths = new Array<number>(colCount).fill(3)
  for (let c = 0; c < colCount; c++) {
    widths[c] = Math.max(3, headerRow[c].length)
    for (const row of bodyRows) {
      widths[c] = Math.max(widths[c], row[c].length)
    }
  }

  const padCell = (text: string, w: number, align: 'left' | 'center' | 'right'): string => {
    const diff = Math.max(0, w - text.length)
    if (align === 'right') return ' '.repeat(diff) + text
    if (align === 'center') {
      const left = Math.floor(diff / 2)
      return ' '.repeat(left) + text + ' '.repeat(diff - left)
    }
    return text + ' '.repeat(diff)
  }

  const sepRow = widths.map((w, idx) => {
    const align = colAligns[idx]
    if (align === 'right') return `${'-'.repeat(Math.max(2, w - 1))}:`
    if (align === 'center') return `:${'-'.repeat(Math.max(1, w - 2))}:`
    return '-'.repeat(Math.max(3, w))
  })

  const lines: string[] = []
  lines.push(`| ${headerRow.map((h, i) => padCell(h, widths[i], colAligns[i])).join(' | ')} |`)
  lines.push(`| ${sepRow.join(' | ')} |`)
  for (const row of bodyRows) {
    lines.push(`| ${row.map((v, i) => padCell(v, widths[i], colAligns[i])).join(' | ')} |`)
  }
  return lines.join('\n')
}

function cellToJsonValue(cell: CellData | undefined): ScalarValue {
  if (!cell) return null
  const val = getEffectiveCellValue(cell)
  if (val === null || val === undefined) return null
  if (cell.isDate && typeof val === 'number') {
    return formatDateUTC(excelSerialToDate(val), cell.style?.numFmt || 'yyyy-mm-dd')
  }
  return val
}

/**
 * Formats a range as JSON. When >= 2 rows are selected and the first row contains
 * distinct string headers, outputs an array of objects; otherwise outputs a 2D array.
 */
export function formatRangeAsJson(
  sheet: SheetData,
  range?: CellRange,
  opts?: { mode?: 'auto' | 'objects' | 'array' }
): string {
  const norm = clampExportRange(sheet, range)
  const rowCount = norm.endRow - norm.startRow + 1
  const colCount = norm.endCol - norm.startCol + 1
  const mode = opts?.mode ?? 'auto'

  const firstRowStrings: string[] = []
  let firstRowLooksLikeHeaders = rowCount >= 2
  const seenHeaders = new Set<string>()

  for (let cOff = 0; cOff < colCount; cOff++) {
    const cell = sheet.cells.get(cellKey(norm.startRow, norm.startCol + cOff))
    const val = getEffectiveCellValue(cell)
    if (typeof val === 'string' && val.trim() !== '' && !isExcelErrorString(val)) {
      const trimmed = val.trim()
      if (seenHeaders.has(trimmed)) firstRowLooksLikeHeaders = false
      seenHeaders.add(trimmed)
      firstRowStrings.push(trimmed)
    } else {
      firstRowLooksLikeHeaders = false
      firstRowStrings.push(
        val !== null && val !== '' ? String(val) : colIndexToLetter(norm.startCol + cOff)
      )
    }
  }

  const useObjects = mode === 'objects' || (mode === 'auto' && firstRowLooksLikeHeaders)
  if (useObjects && rowCount >= 2) {
    const records: Array<Record<string, ScalarValue>> = []
    for (let rOff = 1; rOff < rowCount; rOff++) {
      const r = norm.startRow + rOff
      const obj: Record<string, ScalarValue> = {}
      for (let cOff = 0; cOff < colCount; cOff++) {
        const key = firstRowStrings[cOff] || colIndexToLetter(norm.startCol + cOff)
        obj[key] = cellToJsonValue(sheet.cells.get(cellKey(r, norm.startCol + cOff)))
      }
      records.push(obj)
    }
    return JSON.stringify(records, null, 2)
  }

  const rows: ScalarValue[][] = []
  for (let rOff = 0; rOff < rowCount; rOff++) {
    const r = norm.startRow + rOff
    const arr: ScalarValue[] = []
    for (let cOff = 0; cOff < colCount; cOff++) {
      arr.push(cellToJsonValue(sheet.cells.get(cellKey(r, norm.startCol + cOff))))
    }
    rows.push(arr)
  }
  return JSON.stringify(rows, null, 2)
}

export function escapeDelimitedField(text: string, delimiter: string, quoteChar = '"'): string {
  const needsQuote =
    text.includes(delimiter) ||
    text.includes(quoteChar) ||
    text.includes('\n') ||
    text.includes('\r') ||
    /^\s|\s$/.test(text)
  if (!needsQuote) return text
  const escaped = text.split(quoteChar).join(quoteChar + quoteChar)
  return `${quoteChar}${escaped}${quoteChar}`
}

export function formatRangeAsDelimited(
  sheet: SheetData,
  range?: CellRange,
  delimiter = ',',
  quoteChar = '"'
): string {
  const norm = clampExportRange(sheet, range)
  const lines: string[] = []
  for (let r = norm.startRow; r <= norm.endRow; r++) {
    const fields: string[] = []
    for (let c = norm.startCol; c <= norm.endCol; c++) {
      const cell = sheet.cells.get(cellKey(r, c))
      const text = formatCellDisplay(cell)
      fields.push(escapeDelimitedField(text, delimiter, quoteChar))
    }
    lines.push(fields.join(delimiter))
  }
  return lines.join('\n')
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Builds a clean standalone HTML table document for HTML export or PDF printing.
 */
export function buildStandaloneSheetHtml(
  wb: WorkbookModel,
  sheetIndex: number,
  title: string,
  opts?: { showFormulas?: boolean }
): string {
  const sheet = wb.sheets[sheetIndex] ?? wb.sheets[0]
  if (!sheet) return '<!doctype html><html><body></body></html>'
  const { maxRow, maxCol } = getSheetUsedBounds(sheet)
  const endR = Math.max(0, maxRow)
  const endC = Math.max(0, maxCol)

  const covered = new Set<string>()
  const spanMap = new Map<string, { rows: number; cols: number }>()
  for (const m of sheet.merges) {
    spanMap.set(cellKey(m.startRow, m.startCol), {
      rows: m.endRow - m.startRow + 1,
      cols: m.endCol - m.startCol + 1
    })
    for (let r = m.startRow; r <= m.endRow; r++) {
      for (let c = m.startCol; c <= m.endCol; c++) {
        if (r !== m.startRow || c !== m.startCol) covered.add(cellKey(r, c))
      }
    }
  }

  let rowsHtml = ''
  for (let r = 0; r <= endR; r++) {
    let tds = ''
    for (let c = 0; c <= endC; c++) {
      const k = cellKey(r, c)
      if (covered.has(k)) continue
      const cell = sheet.cells.get(k)
      const span = spanMap.get(k)
      const display = formatCellDisplay(cell, opts)
      const st = cell?.style
      const css: string[] = []
      if (st?.bold) css.push('font-weight:600')
      if (st?.italic) css.push('font-style:italic')
      const dec: string[] = []
      if (st?.underline) dec.push('underline')
      if (st?.strike) dec.push('line-through')
      if (dec.length) css.push(`text-decoration:${dec.join(' ')}`)
      if (st?.textColor) css.push(`color:${st.textColor}`)
      if (st?.fillColor) css.push(`background:${st.fillColor}`)
      const eff = getEffectiveCellValue(cell)
      const align =
        st?.hAlign ??
        (typeof eff === 'number' && !cell?.isDate ? 'right' : typeof eff === 'boolean' ? 'center' : 'left')
      css.push(`text-align:${align}`)
      if (st?.wrap) css.push('white-space:pre-wrap')

      const attrs: string[] = []
      if (span && span.rows > 1) attrs.push(`rowspan="${span.rows}"`)
      if (span && span.cols > 1) attrs.push(`colspan="${span.cols}"`)
      if (css.length) attrs.push(`style="${css.join(';')}"`)

      const tag = r === 0 && st?.bold ? 'th' : 'td'
      tds += `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${escapeHtml(display).replace(/\n/g, '<br>')}</${tag}>`
    }
    rowsHtml += `<tr>${tds}</tr>\n`
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} — ${escapeHtml(sheet.name)}</title>
<style>
  body { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif; margin: 24px; color: #1c1b19; background: #fff; }
  h1 { font-size: 16px; font-weight: 600; margin: 0 0 12px; color: #1c1b19; }
  table { border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
  th, td { border: 1px solid #d6d2c9; padding: 5px 10px; min-width: 56px; vertical-align: middle; }
  th { background: #f3f1ed; }
  @media print { body { margin: 8mm; } tr { break-inside: avoid; } }
</style>
</head>
<body>
<h1>${escapeHtml(title)} · ${escapeHtml(sheet.name)}</h1>
<table>
${rowsHtml}</table>
</body>
</html>`
}

// ── Live Selection Aggregations (Status Bar) & Active Column Inspector ───────

export interface SelectionAggregation {
  nonEmptyCount: number
  numericCount: number
  uniqueCount: number
  sum: number
  avg: number
  min: number
  max: number
}

export function computeSelectionAggregation(
  sheet: SheetData,
  range: CellRange
): SelectionAggregation {
  const norm = normalizeRange(range)
  let nonEmptyCount = 0
  let numericCount = 0
  let sum = 0
  let min = Infinity
  let max = -Infinity
  const unique = new Set<string>()

  // Guard against scanning empty trailing space in massive Select-All ranges
  const { maxRow, maxCol } = getSheetUsedBounds(sheet)
  const endR = Math.min(norm.endRow, Math.max(norm.startRow, maxRow))
  const endC = Math.min(norm.endCol, Math.max(norm.startCol, maxCol))

  const totalCells = (endR - norm.startRow + 1) * (endC - norm.startCol + 1)
  if (totalCells > sheet.cells.size * 2 && sheet.cells.size > 0) {
    // Sparse iteration when range is huge (e.g. Select All 100k rows)
    for (const [key, cell] of sheet.cells) {
      const comma = key.indexOf(',')
      const r = Number(key.slice(0, comma))
      const c = Number(key.slice(comma + 1))
      if (r < norm.startRow || r > norm.endRow || c < norm.startCol || c > norm.endCol) continue
      const val = getEffectiveCellValue(cell)
      if (val === null || val === '') continue
      nonEmptyCount++
      unique.add(formatCellDisplay(cell))
      if (typeof val === 'number' && Number.isFinite(val) && !cell.isDate) {
        numericCount++
        sum += val
        if (val < min) min = val
        if (val > max) max = val
      }
    }
  } else {
    for (let r = norm.startRow; r <= endR; r++) {
      for (let c = norm.startCol; c <= endC; c++) {
        const cell = sheet.cells.get(cellKey(r, c))
        if (!cell) continue
        const val = getEffectiveCellValue(cell)
        if (val === null || val === '') continue
        nonEmptyCount++
        unique.add(formatCellDisplay(cell))
        if (typeof val === 'number' && Number.isFinite(val) && !cell.isDate) {
          numericCount++
          sum += val
          if (val < min) min = val
          if (val > max) max = val
        }
      }
    }
  }

  return {
    nonEmptyCount,
    numericCount,
    uniqueCount: unique.size,
    sum,
    avg: numericCount > 0 ? sum / numericCount : 0,
    min: numericCount > 0 ? min : 0,
    max: numericCount > 0 ? max : 0
  }
}

export function formatMetricNumber(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const rounded = Math.round(n * 100) / 100
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export interface ColumnInspectorStats {
  colIndex: number
  colLetter: string
  headerName: string
  totalRows: number
  nonEmptyCount: number
  emptyCount: number
  uniqueCount: number
  typeCounts: {
    number: number
    text: number
    date: number
    boolean: number
    formula: number
    error: number
  }
  numeric: {
    count: number
    sum: number
    avg: number
    median: number
    min: number
    max: number
  } | null
  topValues: Array<{ display: string; count: number; ratio: number }>
}

export function computeColumnInspectorStats(
  sheet: SheetData,
  colIndex: number
): ColumnInspectorStats {
  const colLetter = colIndexToLetter(colIndex)
  const { maxRow } = getSheetUsedBounds(sheet)
  const headerCell = sheet.cells.get(cellKey(0, colIndex))
  const headerDisplay = formatCellDisplay(headerCell).trim()
  const hasHeader =
    maxRow >= 1 &&
    headerDisplay !== '' &&
    (typeof getEffectiveCellValue(headerCell) === 'string' || !!headerCell?.style?.bold)
  const headerName = hasHeader ? headerDisplay : `Column ${colLetter}`
  const startRow = hasHeader ? 1 : 0
  const totalRows = maxRow >= startRow ? maxRow - startRow + 1 : 0

  let nonEmptyCount = 0
  const typeCounts = { number: 0, text: 0, date: 0, boolean: 0, formula: 0, error: 0 }
  const nums: number[] = []
  const freq = new Map<string, number>()

  for (const [key, cell] of sheet.cells) {
    const comma = key.indexOf(',')
    const c = Number(key.slice(comma + 1))
    if (c !== colIndex) continue
    const r = Number(key.slice(0, comma))
    if (r < startRow || r > maxRow) continue

    const val = getEffectiveCellValue(cell)
    if (val === null || val === '') continue

    nonEmptyCount++
    if (cell.formula !== undefined) typeCounts.formula++

    if (isExcelErrorString(val)) {
      typeCounts.error++
    } else if (cell.isDate && typeof val === 'number') {
      typeCounts.date++
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      typeCounts.number++
      nums.push(val)
    } else if (typeof val === 'boolean') {
      typeCounts.boolean++
    } else {
      typeCounts.text++
    }

    const disp = formatCellDisplay(cell)
    freq.set(disp, (freq.get(disp) ?? 0) + 1)
  }

  let numeric: ColumnInspectorStats['numeric'] = null
  if (nums.length > 0) {
    nums.sort((a, b) => a - b)
    let sum = 0
    for (const v of nums) sum += v
    const mid = Math.floor(nums.length / 2)
    const median =
      nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
    numeric = {
      count: nums.length,
      sum,
      avg: sum / nums.length,
      median,
      min: nums[0],
      max: nums[nums.length - 1]
    }
  }

  const topValues = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([display, count]) => ({
      display,
      count,
      ratio: nonEmptyCount > 0 ? count / nonEmptyCount : 0
    }))

  return {
    colIndex,
    colLetter,
    headerName,
    totalRows,
    nonEmptyCount,
    emptyCount: Math.max(0, totalRows - nonEmptyCount),
    uniqueCount: freq.size,
    typeCounts,
    numeric,
    topValues
  }
}

// ── Smart Autofill Series Generator (Numbers, Dates, Text+Digit, Cycling) ───

/**
 * Given a 1D list of source values and `targetCount` cells to fill (with `direction`: `1` forward, `-1` backward),
 * computes linear numeric progressions, date progressions, or text-number suffixes (`Q1 -> Q2`, `Item 1 -> Item 2`).
 */
export function computeAutoFillSeries(
  sourceCells: ReadonlyArray<CellData | undefined>,
  targetCount: number,
  direction: 1 | -1 = 1
): Array<{ value: ScalarValue; isDate?: boolean; style?: CellData['style'] }> {
  const n = sourceCells.length
  if (n === 0 || targetCount <= 0) return []

  // Check if all source cells are numbers (or all dates)
  const allNumeric = sourceCells.every((c) => c && c.formula === undefined && typeof c.value === 'number')
  if (allNumeric) {
    const allDates = sourceCells.every((c) => !!c?.isDate)
    const ys = sourceCells.map((c) => c!.value as number)
    let step = 0
    let intercept = ys[0]
    if (n === 1) {
      // Single date increments by 1 day; single plain number copies verbatim (Excel standard, unless series of >=2)
      step = allDates ? 1 : 0
    } else {
      // Ordinary least squares linear trend across ys[0..n-1]
      const meanX = (n - 1) / 2
      const meanY = ys.reduce((a, b) => a + b, 0) / n
      let num = 0
      let den = 0
      for (let i = 0; i < n; i++) {
        num += (i - meanX) * (ys[i] - meanY)
        den += (i - meanX) * (i - meanX)
      }
      step = den !== 0 ? num / den : 0
      intercept = meanY - step * meanX
    }

    const out: Array<{ value: ScalarValue; isDate?: boolean; style?: CellData['style'] }> = []
    for (let k = 0; k < targetCount; k++) {
      const x = direction === 1 ? n + k : -(k + 1)
      const template = sourceCells[((k % n) + n) % n]
      const rawVal = n === 1 && step === 0 ? ys[0] : Number((intercept + step * x).toPrecision(12))
      out.push({
        value: allDates ? Math.round(rawVal) : rawVal,
        isDate: allDates || undefined,
        style: template?.style
      })
    }
    return out
  }

  // Check text+trailing-number pattern (e.g. "Week 1", "Item 01", "Q1")
  const textMatches = sourceCells.map((c) => {
    if (!c || c.formula !== undefined || typeof c.value !== 'string') return null
    const m = /^(.*?)(\d+)$/.exec(c.value)
    return m ? { prefix: m[1], digits: m[2], num: Number(m[2]) } : null
  })
  if (
    textMatches.every((m) => m !== null && m.prefix === textMatches[0]!.prefix)
  ) {
    const prefix = textMatches[0]!.prefix
    const padLen = textMatches[0]!.digits.startsWith('0') ? textMatches[0]!.digits.length : 0
    const step =
      n >= 2 ? textMatches[1]!.num - textMatches[0]!.num : 1
    const base = direction === 1 ? textMatches[n - 1]!.num : textMatches[0]!.num
    const out: Array<{ value: ScalarValue; isDate?: boolean; style?: CellData['style'] }> = []
    for (let k = 0; k < targetCount; k++) {
      const nextNum = Math.max(0, base + direction * step * (k + 1))
      const numStr = padLen > 0 ? String(nextNum).padStart(padLen, '0') : String(nextNum)
      const template = sourceCells[((k % n) + n) % n]
      out.push({ value: `${prefix}${numStr}`, style: template?.style })
    }
    return out
  }

  // Month / Weekday names recognition (Jan, Feb... / Monday, Tuesday...)
  const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
  const MONTHS_LONG = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
  ]
  const DAYS_SHORT = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
  const DAYS_LONG = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
  for (const [cycle, labels] of [
    [MONTHS_SHORT, ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']],
    [MONTHS_LONG, ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']],
    [DAYS_SHORT, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']],
    [DAYS_LONG, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']]
  ] as const) {
    const idxs = sourceCells.map((c) =>
      c && typeof c.value === 'string' ? cycle.indexOf(c.value.trim().toLowerCase()) : -1
    )
    if (idxs.every((i) => i >= 0)) {
      const step = n >= 2 ? idxs[1] - idxs[0] : 1
      const base = direction === 1 ? idxs[n - 1] : idxs[0]
      const len = labels.length
      const out: Array<{ value: ScalarValue; isDate?: boolean; style?: CellData['style'] }> = []
      for (let k = 0; k < targetCount; k++) {
        const nextIdx = (((base + direction * step * (k + 1)) % len) + len) % len
        out.push({ value: labels[nextIdx], style: sourceCells[k % n]?.style })
      }
      return out
    }
  }

  // Fallback: cycle through source values
  const out: Array<{ value: ScalarValue; isDate?: boolean; style?: CellData['style'] }> = []
  for (let k = 0; k < targetCount; k++) {
    const idx = direction === 1 ? k % n : (((n - 1 - (k % n)) % n) + n) % n
    const src = sourceCells[idx]
    out.push({
      value: src ? src.value : null,
      isDate: src?.isDate,
      style: src?.style
    })
  }
  return out
}
