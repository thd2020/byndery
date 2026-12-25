// Format-preserving CSV / TSV / PSV / TAB parser & serializer for Byndery's
// Delimited Data Mode (`modeId: 'delimited'`).
// Zero external dependencies; preserves untouched cell `rawToken` byte-for-byte
// (including quotes, leading zeros, and whitespace) for clean Git diffs.

import { escapeDelimitedField, formatCellDisplay } from './format.ts'
import {
  DEFAULT_MIN_COLS,
  DEFAULT_MIN_ROWS,
  cellKey,
  nextSheetId,
  parseCellKey,
  type CellData,
  type DelimiterChar,
  type SheetData,
  type WorkbookFormat,
  type WorkbookModel
} from './types.ts'

export function detectDelimitedDialect(
  text: string,
  formatHint: WorkbookFormat = 'csv'
): {
  delimiter: DelimiterChar
  quoteChar: '"' | "'"
  eol: '\n' | '\r\n' | '\r'
  trailingNewline: boolean
} {
  const eol: '\n' | '\r\n' | '\r' = text.includes('\r\n')
    ? '\r\n'
    : text.includes('\r') && !text.includes('\n')
      ? '\r'
      : '\n'
  const trailingNewline = text.endsWith('\n') || text.endsWith('\r')

  const defaultByExt: DelimiterChar =
    formatHint === 'tsv' || formatHint === 'tab'
      ? '\t'
      : formatHint === 'psv'
        ? '|'
        : ','

  if (!text.trim()) {
    return { delimiter: defaultByExt, quoteChar: '"', eol, trailingNewline }
  }

  const sample = text.slice(0, 16384)
  const doubleQuoteMatches = (sample.match(/(?:^|[,;\t|\r\n])\s*"[^"\r\n]*"/g) ?? []).length
  const singleQuoteMatches = (sample.match(/(?:^|[,;\t|\r\n])\s*'[^'\r\n]*'/g) ?? []).length
  const quoteChar: '"' | "'" =
    singleQuoteMatches > doubleQuoteMatches && doubleQuoteMatches === 0 ? "'" : '"'

  const candidates: DelimiterChar[] =
    formatHint === 'tsv' || formatHint === 'tab'
      ? ['\t', ',', '|', ';']
      : formatHint === 'psv'
        ? ['|', ',', '\t', ';']
        : [',', '\t', '|', ';']

  let bestDelim: DelimiterChar = defaultByExt
  let bestScore = -1

  for (const cand of candidates) {
    const counts = countFieldsPerSampleRow(sample, cand, quoteChar, 25)
    if (counts.length === 0) continue
    const multiColRows = counts.filter((c) => c > 1)
    if (multiColRows.length === 0) continue

    const modeMap = new Map<number, number>()
    let maxFreq = 0
    let modalCols = 1
    for (const c of counts) {
      const f = (modeMap.get(c) ?? 0) + 1
      modeMap.set(c, f)
      if (f > maxFreq) {
        maxFreq = f
        modalCols = c
      }
    }
    if (modalCols <= 1) continue
    const consistency = maxFreq / counts.length
    const extBonus = cand === defaultByExt ? 0.15 : 0
    const score = consistency * 10 + Math.min(modalCols, 20) * 0.35 + extBonus
    if (score > bestScore) {
      bestScore = score
      bestDelim = cand
    }
  }

  return { delimiter: bestDelim, quoteChar, eol, trailingNewline }
}

function countFieldsPerSampleRow(
  sample: string,
  delim: string,
  quoteChar: string,
  maxRows: number
): number[] {
  const counts: number[] = []
  let fields = 1
  let inQuotes = false
  let rowHasText = false

  for (let i = 0; i < sample.length && counts.length < maxRows; i++) {
    const ch = sample[i]
    if (inQuotes) {
      if (ch === quoteChar) {
        if (sample[i + 1] === quoteChar) i++
        else inQuotes = false
      }
      continue
    }
    if (ch === quoteChar) {
      inQuotes = true
      rowHasText = true
    } else if (ch === delim) {
      fields++
      rowHasText = true
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && sample[i + 1] === '\n') i++
      if (rowHasText) counts.push(fields)
      fields = 1
      rowHasText = false
    } else if (ch !== ' ') {
      rowHasText = true
    }
  }
  if (rowHasText && counts.length < maxRows) counts.push(fields)
  return counts
}

interface ScannedCsvField {
  value: string
  rawToken: string
  wasQuoted: boolean
}

function scanDelimitedRows(
  text: string,
  delimiter: string,
  quoteChar: string
): ScannedCsvField[][] {
  if (text.length === 0) return []
  const rows: ScannedCsvField[][] = []
  let curRow: ScannedCsvField[] = []
  let i = 0
  const n = text.length

  while (i <= n) {
    if (i === n) {
      if (curRow.length > 0) {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        rows.push(curRow)
      }
      break
    }

    if (curRow.length === 0 && (text[i] === '\n' || text[i] === '\r')) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2
      else i++
      if (i === n) break
      rows.push([{ value: '', rawToken: '', wasQuoted: false }])
      continue
    }

    const tokenStart = i
    let p = i
    while (p < n && text[p] === ' ' && delimiter !== ' ') p++

    if (p < n && text[p] === quoteChar) {
      p++
      let decoded = ''
      let closed = false
      while (p < n) {
        if (text[p] === quoteChar) {
          if (text[p + 1] === quoteChar) {
            decoded += quoteChar
            p += 2
            continue
          }
          p++
          closed = true
          break
        }
        decoded += text[p++]
      }
      while (p < n && text[p] !== delimiter && text[p] !== '\r' && text[p] !== '\n') {
        if (!closed) decoded += text[p]
        p++
      }
      const rawToken = text.slice(tokenStart, p)
      curRow.push({ value: decoded, rawToken, wasQuoted: true })
      i = p
    } else {
      let end = i
      while (end < n && text[end] !== delimiter && text[end] !== '\r' && text[end] !== '\n') {
        end++
      }
      const rawToken = text.slice(tokenStart, end)
      curRow.push({ value: rawToken, rawToken, wasQuoted: false })
      i = end
    }

    if (i < n && text[i] === delimiter) {
      i++
      if (i === n) {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        rows.push(curRow)
        curRow = []
        break
      }
      if (text[i] === '\r' || text[i] === '\n') {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        if (text[i] === '\r' && text[i + 1] === '\n') i += 2
        else i++
        rows.push(curRow)
        curRow = []
        if (i === n) break
      }
    } else if (i < n && (text[i] === '\r' || text[i] === '\n')) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2
      else i++
      rows.push(curRow)
      curRow = []
      if (i === n) break
    } else if (i === n) {
      rows.push(curRow)
      curRow = []
      break
    }
  }

  return rows
}

const STRICT_CSV_NUM_RE = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

function classifyCsvField(field: ScannedCsvField): CellData | null {
  const { value, rawToken, wasQuoted } = field
  if (!wasQuoted && value === '') {
    return null
  }
  if (wasQuoted) {
    return { value, rawToken }
  }

  const trimmed = value.trim()
  if (trimmed === '') {
    return { value, rawToken }
  }

  if (trimmed.toLowerCase() === 'true') {
    return { value: true, rawToken }
  }
  if (trimmed.toLowerCase() === 'false') {
    return { value: false, rawToken }
  }

  // Never turn leading-zero strings like "0042" into numbers.
  if (STRICT_CSV_NUM_RE.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) {
      return { value: n, rawToken }
    }
  }

  return { value, rawToken }
}

export function parseDelimitedText(
  text: string,
  format: WorkbookFormat = 'csv',
  sheetName = 'Sheet1',
  explicitDelimiter?: DelimiterChar
): WorkbookModel {
  const dialect = detectDelimitedDialect(text, format)
  const delimiter = explicitDelimiter ?? dialect.delimiter
  const scanned = scanDelimitedRows(text, delimiter, dialect.quoteChar)

  const cells = new Map<string, CellData>()
  const maxR = Math.max(0, scanned.length - 1)
  let maxC = 0

  for (let r = 0; r < scanned.length; r++) {
    const row = scanned[r]
    if (row.length - 1 > maxC) maxC = row.length - 1
    for (let c = 0; c < row.length; c++) {
      const cell = classifyCsvField(row[c])
      if (cell) {
        cells.set(cellKey(r, c), cell)
      }
    }
  }

  const sheet: SheetData = {
    id: nextSheetId(),
    name: sheetName,
    cells,
    rowCount: Math.max(DEFAULT_MIN_ROWS, maxR + 40),
    colCount: Math.max(DEFAULT_MIN_COLS, maxC + 10),
    colWidths: new Map(),
    rowHeights: new Map(),
    freezeRow: 0,
    freezeCol: 0,
    merges: []
  }

  return {
    format,
    sheets: [sheet],
    activeSheetIndex: 0,
    delimiter,
    quoteChar: dialect.quoteChar,
    delimitedEol: '\n',
    delimitedTrailingNewline: dialect.trailingNewline,
    isLegacyFormat: false
  }
}

/**
 * Serializes the active sheet of `model` to delimited text, preserving `cell.rawToken`
 * verbatim on every untouched cell and cleanly quoting/formatting modified cells.
 */
export function serializeDelimitedText(model: WorkbookModel): string {
  const sheet = model.sheets[model.activeSheetIndex] ?? model.sheets[0]
  if (!sheet) return ''

  let maxRow = -1
  let maxCol = -1
  const rowMaxCol = new Map<number, number>()

  for (const [key, cell] of sheet.cells) {
    const hasRaw = cell.rawToken !== undefined
    if (!hasRaw && (cell.value === null || cell.value === '') && cell.formula === undefined) {
      continue
    }
    const { r, c } = parseCellKey(key)
    if (r > maxRow) maxRow = r
    if (c > maxCol) maxCol = c
    const prev = rowMaxCol.get(r) ?? -1
    if (c > prev) rowMaxCol.set(r, c)
  }

  if (maxRow < 0 || maxCol < 0) return ''

  const delim = model.delimiter
  const quote = model.quoteChar
  const lines: string[] = []

  const headerCols = (rowMaxCol.get(0) ?? -1) + 1
  const minCols = Math.max(headerCols, maxCol + 1)

  for (let r = 0; r <= maxRow; r++) {
    const rMax = rowMaxCol.get(r)
    const rowEndCol = rMax !== undefined ? Math.max(rMax, minCols - 1) : minCols - 1
    if (rMax === undefined && lines.length > 0) {
      lines.push(delim.repeat(Math.max(0, minCols - 1)))
      continue
    }
    const fields: string[] = []
    for (let c = 0; c <= rowEndCol; c++) {
      const cell = sheet.cells.get(cellKey(r, c))
      if (!cell) {
        fields.push('')
        continue
      }
      if (cell.rawToken !== undefined) {
        fields.push(cell.rawToken)
        continue
      }
      const text = formatCellDisplay(cell)
      fields.push(escapeDelimitedField(text, delim, quote))
    }
    lines.push(fields.join(delim))
  }

  const joined = lines.join('\n')
  return model.delimitedTrailingNewline && joined.length > 0 ? `${joined}\n` : joined
}

export function clearDelimitedRawTokens(sheet: SheetData): void {
  for (const cell of sheet.cells.values()) {
    delete cell.rawToken
  }
}
