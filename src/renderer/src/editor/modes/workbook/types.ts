// Core data structures, A1 coordinate utilities, and date serial helpers
// for the byndery Workbook & Delimited Data Editor Mode.

export type WorkbookFormat =
  | 'xlsx'
  | 'xlsm'
  | 'xlsb'
  | 'xls'
  | 'ods'
  | 'csv'
  | 'tsv'
  | 'psv'
  | 'tab'

export type DelimiterChar = ',' | '\t' | '|' | ';'

export type WorkbookViewMode = 'grid' | 'split' | 'source'

export type GridRowDensity = 'compact' | 'default' | 'relaxed'

export type GridThemeMode = 'adaptive' | 'paper'

export type ScalarValue = null | number | string | boolean

export type ExcelErrorCode =
  | '#DIV/0!'
  | '#VALUE!'
  | '#REF!'
  | '#NAME?'
  | '#N/A'
  | '#NUM!'
  | '#NULL!'
  | '#CYCLE!'

export const EXCEL_ERROR_CODES = new Set<string>([
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#N/A',
  '#NUM!',
  '#NULL!',
  '#CYCLE!'
])

export function isExcelErrorString(val: unknown): val is ExcelErrorCode {
  return typeof val === 'string' && EXCEL_ERROR_CODES.has(val)
}

export type BorderLineStyle = 'thin' | 'medium' | 'thick' | 'dashed' | 'dotted' | 'double'

export interface CellBorderSide {
  style: BorderLineStyle
  color?: string
}

export interface CellBorders {
  top?: CellBorderSide
  right?: CellBorderSide
  bottom?: CellBorderSide
  left?: CellBorderSide
}

export interface CellStyleData {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  fontFamily?: string
  fontSize?: number
  /** Normalized CSS hex color (#RRGGBB). */
  textColor?: string
  /** Normalized CSS hex color (#RRGGBB). */
  fillColor?: string
  hAlign?: 'left' | 'center' | 'right'
  vAlign?: 'top' | 'middle' | 'bottom'
  wrap?: boolean
  borders?: CellBorders
  numFmt?: string
}

export interface CellData {
  /** Raw literal value when not a formula; null when empty. */
  value: ScalarValue
  /** Formula expression stored WITHOUT leading `=` (e.g. `SUM(B2:B12)`). */
  formula?: string
  /** Computed value produced by the reactive DAG formula engine. */
  computed?: ScalarValue
  /** True when the numeric value represents an Excel serial date/datetime. */
  isDate?: boolean
  /** True when the cell carries an explicit leading apostrophe text quote prefix. */
  quotePrefix?: boolean
  /** Optional cell style attributes. */
  style?: CellStyleData
  /** Optional plain-text cell note / comment. */
  note?: string
  /**
   * For delimited files (.csv/.tsv/.psv/.tab): original untouched token text
   * so unedited cells roundtrip byte-for-byte without losing padding or quotes.
   */
  rawToken?: string
}

export interface CellCoord {
  r: number
  c: number
}

export interface CellRange {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

export interface NormalizedRange {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

export interface MergeRegion {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

export interface AutoFilterState {
  range: NormalizedRange
  /** Map from 0-based column index -> allowed display strings. Absent column = unfiltered. */
  allowedValues: Map<number, Set<string>>
}

export interface SheetData {
  id: string
  name: string
  /** Sparse cell storage keyed by `${r},${c}` (0-based coordinates). */
  cells: Map<string, CellData>
  /** Virtual grid row extent (minimum 100, expands dynamically up to 1,048,576). */
  rowCount: number
  /** Virtual grid column extent (minimum 26, expands dynamically up to 16,384). */
  colCount: number
  /** Custom column widths in pixels keyed by 0-based col index. */
  colWidths: Map<number, number>
  /** Custom row heights in pixels keyed by 0-based row index. */
  rowHeights: Map<number, number>
  /** Number of frozen top rows (0 = none). */
  freezeRow: number
  /** Number of frozen left columns (0 = none). */
  freezeCol: number
  /** Merged cell regions (0-based inclusive). */
  merges: MergeRegion[]
  /** Optional tab accent color (#RRGGBB). */
  tabColor?: string
  /** Hidden sheet state. */
  hidden?: boolean
  /** Optional Auto-Filter configuration. */
  autoFilter?: AutoFilterState
}

export interface WorkbookModel {
  format: WorkbookFormat
  sheets: SheetData[]
  activeSheetIndex: number
  /** Detected or selected delimiter for text delimited formats. */
  delimiter: DelimiterChar
  /** Detected quote character for text delimited formats. */
  quoteChar: '"' | "'"
  /** Line ending observed when parsing delimited text. */
  delimitedEol: '\n' | '\r\n' | '\r'
  /** Whether original delimited text ended with a trailing newline. */
  delimitedTrailingNewline: boolean
  /** Preserved raw `xl/vbaProject.bin` macro blob for `.xlsm` roundtrip. */
  vbaProjectBytes?: Uint8Array
  /** Original `.xlsx`/`.xlsm` bytes if needed for container preservation. */
  originalZipEntries?: Record<string, Uint8Array>
  /** True for legacy read-only containers (`.xls`, `.xlsb`) that save as `.xlsx`. */
  isLegacyFormat: boolean
}

export const DEFAULT_COL_WIDTH = 104
export const MIN_COL_WIDTH = 36
export const MAX_COL_WIDTH = 640
export const ROW_DENSITY_PX: Record<GridRowDensity, number> = {
  compact: 22,
  default: 26,
  relaxed: 32
}
export const DEFAULT_MIN_ROWS = 100
export const DEFAULT_MIN_COLS = 26
export const EXCEL_MAX_ROWS = 1_048_576
export const EXCEL_MAX_COLS = 16_384

let sheetIdSeq = 1

export function nextSheetId(): string {
  return `sheet_${sheetIdSeq++}`
}

export function cellKey(r: number, c: number): string {
  return `${r},${c}`
}

export function parseCellKey(key: string): CellCoord {
  const comma = key.indexOf(',')
  return {
    r: Number(key.slice(0, comma)),
    c: Number(key.slice(comma + 1))
  }
}

export function createEmptySheet(
  name = 'Sheet1',
  rowCount = DEFAULT_MIN_ROWS,
  colCount = DEFAULT_MIN_COLS
): SheetData {
  return {
    id: nextSheetId(),
    name,
    cells: new Map(),
    rowCount: Math.max(DEFAULT_MIN_ROWS, rowCount),
    colCount: Math.max(DEFAULT_MIN_COLS, colCount),
    colWidths: new Map(),
    rowHeights: new Map(),
    freezeRow: 0,
    freezeCol: 0,
    merges: []
  }
}

export function createEmptyWorkbook(format: WorkbookFormat = 'xlsx', sheetName = 'Sheet1'): WorkbookModel {
  const delimiter: DelimiterChar =
    format === 'tsv' || format === 'tab' ? '\t' : format === 'psv' ? '|' : ','
  return {
    format,
    sheets: [createEmptySheet(sheetName)],
    activeSheetIndex: 0,
    delimiter,
    quoteChar: '"',
    delimitedEol: '\n',
    delimitedTrailingNewline: false,
    isLegacyFormat: format === 'xls' || format === 'xlsb'
  }
}

export function isDelimitedFormat(format: WorkbookFormat): boolean {
  return format === 'csv' || format === 'tsv' || format === 'psv' || format === 'tab'
}

export function formatFromExtension(ext: string): WorkbookFormat {
  const clean = ext.replace(/^\./, '').toLowerCase()
  switch (clean) {
    case 'xlsx':
    case 'xlsm':
    case 'xlsb':
    case 'xls':
    case 'ods':
    case 'csv':
    case 'tsv':
    case 'psv':
    case 'tab':
      return clean
    default:
      return 'xlsx'
  }
}

// ── A1 Address & Range Utilities (0-based r, c <-> 1-based A1) ───────────────

/** Converts 0-based column index to Excel letters (`0 -> "A"`, `25 -> "Z"`, `26 -> "AA"`). */
export function colIndexToLetter(col: number): string {
  if (col < 0 || !Number.isFinite(col)) return 'A'
  let n = Math.floor(col) + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/** Converts Excel column letters to 0-based index (`"A" -> 0`, `"AA" -> 26`), or `-1` if invalid. */
export function colLetterToIndex(letters: string): number {
  const clean = letters.trim().toUpperCase()
  if (!clean || !/^[A-Z]{1,3}$/.test(clean)) return -1
  let n = 0
  for (let i = 0; i < clean.length; i++) {
    n = n * 26 + (clean.charCodeAt(i) - 64)
  }
  const idx = n - 1
  return idx >= 0 && idx < EXCEL_MAX_COLS ? idx : -1
}

export function formatA1(r: number, c: number, absRow = false, absCol = false): string {
  return `${absCol ? '$' : ''}${colIndexToLetter(c)}${absRow ? '$' : ''}${r + 1}`
}

export interface ParsedA1Cell {
  r: number
  c: number
  absRow: boolean
  absCol: boolean
}

const A1_CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)$/

export function parseA1(ref: string): ParsedA1Cell | null {
  const m = A1_CELL_RE.exec(ref.trim())
  if (!m) return null
  const c = colLetterToIndex(m[2])
  const r = Number(m[4]) - 1
  if (c < 0 || r < 0 || r >= EXCEL_MAX_ROWS) return null
  return {
    r,
    c,
    absCol: m[1] === '$',
    absRow: m[3] === '$'
  }
}

export function normalizeRange(range: CellRange): NormalizedRange {
  return {
    startRow: Math.max(0, Math.min(range.startRow, range.endRow)),
    startCol: Math.max(0, Math.min(range.startCol, range.endCol)),
    endRow: Math.max(0, Math.max(range.startRow, range.endRow)),
    endCol: Math.max(0, Math.max(range.startCol, range.endCol))
  }
}

export function rangesEqual(a: CellRange, b: CellRange): boolean {
  const na = normalizeRange(a)
  const nb = normalizeRange(b)
  return (
    na.startRow === nb.startRow &&
    na.startCol === nb.startCol &&
    na.endRow === nb.endRow &&
    na.endCol === nb.endCol
  )
}

export function formatRangeA1(range: CellRange): string {
  const n = normalizeRange(range)
  const start = formatA1(n.startRow, n.startCol)
  if (n.startRow === n.endRow && n.startCol === n.endCol) return start
  return `${start}:${formatA1(n.endRow, n.endCol)}`
}

/** Quotes a sheet name for Excel formula / agent reference syntax only when required. */
export function quoteSheetName(name: string): string {
  if (!name) return "''"
  const needsQuotes =
    !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ||
    A1_CELL_RE.test(name) ||
    /^(TRUE|FALSE)$/i.test(name)
  if (!needsQuotes) return name
  return `'${name.replace(/'/g, "''")}'`
}

export function unquoteSheetName(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/**
 * Parses a Name Box or Go-To target such as `B14`, `B2:F20`, `Sheet2!C5`,
 * or `'Q1 Sales'!$A$2:$D$20`.
 */
export function parseRangeOrCellA1(
  input: string
): { sheetName?: string; range: NormalizedRange } | null {
  let rest = input.trim()
  if (!rest) return null

  let sheetName: string | undefined
  if (rest.startsWith("'")) {
    let i = 1
    let name = ''
    let closed = false
    while (i < rest.length) {
      if (rest[i] === "'") {
        if (rest[i + 1] === "'") {
          name += "'"
          i += 2
          continue
        }
        closed = true
        i++
        break
      }
      name += rest[i++]
    }
    if (!closed || rest[i] !== '!') return null
    sheetName = name
    rest = rest.slice(i + 1).trim()
  } else {
    const bang = rest.indexOf('!')
    if (bang > 0) {
      sheetName = rest.slice(0, bang).trim()
      rest = rest.slice(bang + 1).trim()
    }
  }

  const parts = rest.split(':')
  if (parts.length === 1) {
    const single = parseA1(parts[0])
    if (!single) return null
    return {
      sheetName,
      range: { startRow: single.r, startCol: single.c, endRow: single.r, endCol: single.c }
    }
  }
  if (parts.length === 2) {
    const a = parseA1(parts[0])
    const b = parseA1(parts[1])
    if (a && b) {
      return {
        sheetName,
        range: normalizeRange({ startRow: a.r, startCol: a.c, endRow: b.r, endCol: b.c })
      }
    }
    // Whole-column range `A:C`
    const colA = colLetterToIndex(parts[0].replace(/^\$/, ''))
    const colB = colLetterToIndex(parts[1].replace(/^\$/, ''))
    if (colA >= 0 && colB >= 0) {
      return {
        sheetName,
        range: normalizeRange({ startRow: 0, startCol: colA, endRow: 999, endCol: colB })
      }
    }
    // Whole-row range `1:5`
    if (/^\$?[1-9]\d*$/.test(parts[0].trim()) && /^\$?[1-9]\d*$/.test(parts[1].trim())) {
      const rA = Number(parts[0].replace(/\$/g, '')) - 1
      const rB = Number(parts[1].replace(/\$/g, '')) - 1
      return {
        sheetName,
        range: normalizeRange({ startRow: rA, startCol: 0, endRow: rB, endCol: 25 })
      }
    }
  }
  return null
}

// ── Effective Cell Value & Used Bounds ───────────────────────────────────────

export function getEffectiveCellValue(cell: CellData | undefined): ScalarValue {
  if (!cell) return null
  if (cell.formula !== undefined) {
    return cell.computed !== undefined ? cell.computed : cell.value
  }
  return cell.value
}

export function isCellVisiblyEmpty(cell: CellData | undefined): boolean {
  if (!cell) return true
  if (cell.formula !== undefined) return false
  return cell.value === null || cell.value === ''
}

export function hasCellStyle(style: CellStyleData | undefined): boolean {
  if (!style) return false
  return !!(
    style.bold ||
    style.italic ||
    style.underline ||
    style.strike ||
    style.fontFamily ||
    style.fontSize ||
    style.textColor ||
    style.fillColor ||
    style.hAlign ||
    style.vAlign ||
    style.wrap ||
    style.numFmt ||
    (style.borders &&
      (style.borders.top || style.borders.right || style.borders.bottom || style.borders.left))
  )
}

export function isCellCompletelyBlank(cell: CellData | undefined): boolean {
  if (!cell) return true
  return (
    (cell.value === null || cell.value === '') &&
    cell.formula === undefined &&
    !cell.note &&
    !cell.quotePrefix &&
    !hasCellStyle(cell.style)
  )
}

/** Returns 0-based inclusive max used row and col (`-1` when completely empty). */
export function getSheetUsedBounds(sheet: SheetData): { maxRow: number; maxCol: number } {
  let maxRow = -1
  let maxCol = -1
  for (const [key, cell] of sheet.cells) {
    if (isCellCompletelyBlank(cell)) continue
    const { r, c } = parseCellKey(key)
    if (r > maxRow) maxRow = r
    if (c > maxCol) maxCol = c
  }
  for (const m of sheet.merges) {
    if (m.endRow > maxRow) maxRow = m.endRow
    if (m.endCol > maxCol) maxCol = m.endCol
  }
  return { maxRow, maxCol }
}

export function findMergeAt(sheet: SheetData, r: number, c: number): MergeRegion | null {
  for (const m of sheet.merges) {
    if (r >= m.startRow && r <= m.endRow && c >= m.startCol && c <= m.endCol) {
      return m
    }
  }
  return null
}

// ── Cloning Helpers (for History Snapshots) ──────────────────────────────────

export function cloneStyle(style: CellStyleData | undefined): CellStyleData | undefined {
  if (!style) return undefined
  const out: CellStyleData = { ...style }
  if (style.borders) {
    out.borders = {
      ...(style.borders.top ? { top: { ...style.borders.top } } : {}),
      ...(style.borders.right ? { right: { ...style.borders.right } } : {}),
      ...(style.borders.bottom ? { bottom: { ...style.borders.bottom } } : {}),
      ...(style.borders.left ? { left: { ...style.borders.left } } : {})
    }
  }
  return out
}

export function cloneCell(cell: CellData | undefined): CellData | undefined {
  if (!cell) return undefined
  return {
    ...cell,
    ...(cell.style ? { style: cloneStyle(cell.style) } : {})
  }
}

export function cloneSheet(sheet: SheetData): SheetData {
  const cells = new Map<string, CellData>()
  for (const [k, v] of sheet.cells) {
    cells.set(k, cloneCell(v)!)
  }
  let autoFilter: AutoFilterState | undefined
  if (sheet.autoFilter) {
    const allowedValues = new Map<number, Set<string>>()
    for (const [col, set] of sheet.autoFilter.allowedValues) {
      allowedValues.set(col, new Set(set))
    }
    autoFilter = {
      range: { ...sheet.autoFilter.range },
      allowedValues
    }
  }
  return {
    id: sheet.id,
    name: sheet.name,
    cells,
    rowCount: sheet.rowCount,
    colCount: sheet.colCount,
    colWidths: new Map(sheet.colWidths),
    rowHeights: new Map(sheet.rowHeights),
    freezeRow: sheet.freezeRow,
    freezeCol: sheet.freezeCol,
    merges: sheet.merges.map((m) => ({ ...m })),
    tabColor: sheet.tabColor,
    hidden: sheet.hidden,
    autoFilter
  }
}

// ── Excel 1900 Date Serial Helpers ───────────────────────────────────────────

const MS_PER_DAY = 86_400_000
// 1899-12-30T00:00:00Z accounts for Excel's 1900-02-29 leap year compatibility offset for dates >= 1900-03-01.
const EXCEL_EPOCH_1900_MS = Date.UTC(1899, 11, 30)

export function dateToExcelSerial(date: Date): number {
  const ms = date.getTime()
  if (Number.isNaN(ms)) return 0
  const days = (ms - EXCEL_EPOCH_1900_MS) / MS_PER_DAY
  return days < 60 ? days + 1 : days
}

export function excelSerialToDate(serial: number): Date {
  const adj = serial < 60 ? serial - 1 : serial
  const ms = Math.round(adj * MS_PER_DAY) + EXCEL_EPOCH_1900_MS
  return new Date(ms)
}

export function parseIsoDateString(text: string): Date | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = m[4] ? Number(m[4]) : 0
  const min = m[5] ? Number(m[5]) : 0
  const sec = m[6] ? Number(m[6]) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const d = new Date(Date.UTC(year, month - 1, day, hour, min, sec))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null
  }
  return d
}

export function formatDateUTC(date: Date, pattern = 'yyyy-mm-dd'): string {
  if (Number.isNaN(date.getTime())) return ''
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0')
  const yy = yyyy.slice(-2)
  const mNum = date.getUTCMonth() + 1
  const mm = String(mNum).padStart(2, '0')
  const dNum = date.getUTCDate()
  const dd = String(dNum).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mi = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mmm = monthsShort[mNum - 1] ?? mm

  const lower = pattern.toLowerCase()
  if (lower.includes('hh') || lower.includes('h:mm')) {
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}${lower.includes('ss') ? `:${ss}` : ''}`
  }
  if (lower === 'mm/dd/yyyy' || lower === 'm/d/yyyy') {
    return `${mm}/${dd}/${yyyy}`
  }
  if (lower === 'dd/mm/yyyy' || lower === 'd/m/yyyy') {
    return `${dd}/${mm}/${yyyy}`
  }
  if (lower.includes('mmm')) {
    if (lower.startsWith('d')) return `${dd}-${mmm}-${yyyy}`
    return `${mmm} ${dNum}, ${yyyy}`
  }
  if (lower === 'yy-mm-dd' || lower === 'mm/dd/yy') {
    return lower.includes('/') ? `${mm}/${dd}/${yy}` : `${yy}-${mm}-${dd}`
  }
  return `${yyyy}-${mm}-${dd}`
}

export function isDateNumberFormat(numFmt?: string): boolean {
  if (!numFmt) return false
  const stripped = numFmt
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .toLowerCase()
  if (!stripped || stripped === 'general' || stripped === '@') return false
  // Must include date/time tokens (y, d, h, s, or m adjacent to y/d/h/s) and not numeric 0/#
  if (/[0#?%]/.test(stripped)) return false
  return /[ydhs]/.test(stripped) || /m+[-/ ]/.test(stripped)
}

export function normalizeHexColor(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const clean = raw.trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `#${clean.toUpperCase()}`
  if (/^[0-9a-fA-F]{8}$/.test(clean)) {
    // 8-digit ARGB from OOXML (e.g. FF1D9470 -> #1D9470)
    return `#${clean.slice(2).toUpperCase()}`
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase()
  }
  return undefined
}
