// Pure TypeScript Excel Formula Tokenizer, AST Parser, Reference Analyzer,
// Reference Shifter ($A$1-aware), and Reactive DAG Evaluator (100+ functions).

import { formatNumberWithNumFmt } from './format.ts'
import {
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  cellKey,
  colIndexToLetter,
  colLetterToIndex,
  dateToExcelSerial,
  excelSerialToDate,
  formatA1,
  getSheetUsedBounds,
  isExcelErrorString,
  normalizeRange,
  parseIsoDateString,
  quoteSheetName,
  type ExcelErrorCode,
  type NormalizedRange,
  type ScalarValue,
  type WorkbookModel
} from './types.ts'

// ── Public Reference Span & Autocomplete Catalog Types ───────────────────────

export interface FormulaReferenceSpan {
  /** Raw reference substring inside the formula (e.g. `B2:B12` or `'Q1 Sales'!$A$2:$D$20`). */
  raw: string
  /** Inclusive start character offset in the passed `formula` string. */
  startOffset: number
  /** Exclusive end character offset in the passed `formula` string. */
  endOffset: number
  /** Target sheet name if explicitly qualified (`Sheet2!B5`), else undefined (= active sheet). */
  sheetName?: string
  /** Normalized 0-based inclusive cell range. */
  range: NormalizedRange
  /** True when the reference spans a `:` range (`A1:B5`, `A:A`, `1:1`). */
  isRange: boolean
  /** Deterministic palette index (0..7) shared by identical `(sheet, range)` targets. */
  colorIndex: number
}

export interface FormulaFunctionMeta {
  name: string
  signature: string
  summary: string
}

export const FORMULA_CATALOG: readonly FormulaFunctionMeta[] = [
  { name: 'SUM', signature: 'SUM(number1, [number2], …)', summary: 'Adds all numbers in a range of cells.' },
  { name: 'AVERAGE', signature: 'AVERAGE(number1, [number2], …)', summary: 'Arithmetic mean of numeric arguments.' },
  { name: 'AVERAGEA', signature: 'AVERAGEA(value1, [value2], …)', summary: 'Average including logical values and text as 0.' },
  { name: 'COUNT', signature: 'COUNT(value1, [value2], …)', summary: 'Counts cells containing numbers.' },
  { name: 'COUNTA', signature: 'COUNTA(value1, [value2], …)', summary: 'Counts cells that are not empty.' },
  { name: 'COUNTBLANK', signature: 'COUNTBLANK(range)', summary: 'Counts empty cells in a specified range.' },
  { name: 'MIN', signature: 'MIN(number1, [number2], …)', summary: 'Returns the smallest number in a set.' },
  { name: 'MAX', signature: 'MAX(number1, [number2], …)', summary: 'Returns the largest number in a set.' },
  { name: 'MEDIAN', signature: 'MEDIAN(number1, [number2], …)', summary: 'Returns the median of the given numbers.' },
  { name: 'PRODUCT', signature: 'PRODUCT(number1, [number2], …)', summary: 'Multiplies all the numbers given as arguments.' },
  { name: 'SUMPRODUCT', signature: 'SUMPRODUCT(array1, [array2], …)', summary: 'Sum of element-wise products across ranges.' },
  { name: 'SUMIF', signature: 'SUMIF(range, criteria, [sum_range])', summary: 'Adds cells matching a given condition.' },
  { name: 'SUMIFS', signature: 'SUMIFS(sum_range, criteria_range1, criteria1, …)', summary: 'Adds cells matching multiple conditions.' },
  { name: 'COUNTIF', signature: 'COUNTIF(range, criteria)', summary: 'Counts cells in a range matching a condition.' },
  { name: 'COUNTIFS', signature: 'COUNTIFS(criteria_range1, criteria1, …)', summary: 'Counts cells matching multiple conditions.' },
  { name: 'AVERAGEIF', signature: 'AVERAGEIF(range, criteria, [average_range])', summary: 'Averages cells matching a given condition.' },
  { name: 'AVERAGEIFS', signature: 'AVERAGEIFS(avg_range, criteria_range1, criteria1, …)', summary: 'Averages cells matching multiple conditions.' },
  { name: 'MINIFS', signature: 'MINIFS(min_range, criteria_range1, criteria1, …)', summary: 'Minimum value among cells matching criteria.' },
  { name: 'MAXIFS', signature: 'MAXIFS(max_range, criteria_range1, criteria1, …)', summary: 'Maximum value among cells matching criteria.' },
  { name: 'IF', signature: 'IF(logical_test, value_if_true, [value_if_false])', summary: 'Returns one value if true and another if false.' },
  { name: 'IFS', signature: 'IFS(logical_test1, value1, …)', summary: 'Checks multiple conditions and returns the first match.' },
  { name: 'AND', signature: 'AND(logical1, [logical2], …)', summary: 'TRUE if all arguments evaluate to TRUE.' },
  { name: 'OR', signature: 'OR(logical1, [logical2], …)', summary: 'TRUE if any argument evaluates to TRUE.' },
  { name: 'NOT', signature: 'NOT(logical)', summary: 'Reverses the boolean value of its argument.' },
  { name: 'XOR', signature: 'XOR(logical1, [logical2], …)', summary: 'Logical exclusive OR of all arguments.' },
  { name: 'IFERROR', signature: 'IFERROR(value, value_if_error)', summary: 'Returns fallback value if expression is an error.' },
  { name: 'IFNA', signature: 'IFNA(value, value_if_na)', summary: 'Returns fallback value if expression evaluates to #N/A.' },
  { name: 'SWITCH', signature: 'SWITCH(expression, val1, res1, …, [default])', summary: 'Matches an expression against value/result pairs.' },
  { name: 'VLOOKUP', signature: 'VLOOKUP(lookup_val, table_array, col_index, [range_lookup])', summary: 'Vertical lookup in the leftmost column of a range.' },
  { name: 'HLOOKUP', signature: 'HLOOKUP(lookup_val, table_array, row_index, [range_lookup])', summary: 'Horizontal lookup in the top row of a range.' },
  { name: 'XLOOKUP', signature: 'XLOOKUP(lookup_val, lookup_arr, return_arr, [if_not_found], [match_mode], [search_mode])', summary: 'Modern lookup returning matching item from any range.' },
  { name: 'INDEX', signature: 'INDEX(array, row_num, [column_num])', summary: 'Returns value or reference at row and column intersection.' },
  { name: 'MATCH', signature: 'MATCH(lookup_value, lookup_array, [match_type])', summary: '1-based relative position of an item in a range.' },
  { name: 'CHOOSE', signature: 'CHOOSE(index_num, value1, [value2], …)', summary: 'Selects a value from a list by 1-based index.' },
  { name: 'ROW', signature: 'ROW([reference])', summary: 'Returns the 1-based row number of a reference.' },
  { name: 'ROWS', signature: 'ROWS(array)', summary: 'Returns the number of rows in a reference.' },
  { name: 'COLUMN', signature: 'COLUMN([reference])', summary: 'Returns the 1-based column number of a reference.' },
  { name: 'COLUMNS', signature: 'COLUMNS(array)', summary: 'Returns the number of columns in a reference.' },
  { name: 'OFFSET', signature: 'OFFSET(reference, rows, cols, [height], [width])', summary: 'Returns a shifted range reference.' },
  { name: 'INDIRECT', signature: 'INDIRECT(ref_text)', summary: 'Resolves a text string as a cell or range reference.' },
  { name: 'ABS', signature: 'ABS(number)', summary: 'Absolute value of a number.' },
  { name: 'ROUND', signature: 'ROUND(number, num_digits)', summary: 'Rounds a number to a specified number of digits.' },
  { name: 'ROUNDUP', signature: 'ROUNDUP(number, num_digits)', summary: 'Rounds a number away from zero.' },
  { name: 'ROUNDDOWN', signature: 'ROUNDDOWN(number, num_digits)', summary: 'Rounds a number toward zero.' },
  { name: 'INT', signature: 'INT(number)', summary: 'Rounds a number down to the nearest integer.' },
  { name: 'TRUNC', signature: 'TRUNC(number, [num_digits])', summary: 'Truncates a number to an integer or given precision.' },
  { name: 'MOD', signature: 'MOD(number, divisor)', summary: 'Remainder after number is divided by divisor.' },
  { name: 'POWER', signature: 'POWER(number, power)', summary: 'Returns the result of a number raised to a power.' },
  { name: 'SQRT', signature: 'SQRT(number)', summary: 'Positive square root of a number.' },
  { name: 'EXP', signature: 'EXP(number)', summary: 'Returns e raised to the power of number.' },
  { name: 'LN', signature: 'LN(number)', summary: 'Natural logarithm of a number.' },
  { name: 'LOG', signature: 'LOG(number, [base])', summary: 'Logarithm of a number to a specified base (default 10).' },
  { name: 'LOG10', signature: 'LOG10(number)', summary: 'Base-10 logarithm of a number.' },
  { name: 'PI', signature: 'PI()', summary: 'Mathematical constant pi (3.14159265358979).' },
  { name: 'CEILING', signature: 'CEILING(number, [significance])', summary: 'Rounds up to nearest multiple of significance.' },
  { name: 'FLOOR', signature: 'FLOOR(number, [significance])', summary: 'Rounds down to nearest multiple of significance.' },
  { name: 'SIGN', signature: 'SIGN(number)', summary: 'Sign of a number (1, 0, or -1).' },
  { name: 'SIN', signature: 'SIN(number)', summary: 'Sine of an angle in radians.' },
  { name: 'COS', signature: 'COS(number)', summary: 'Cosine of an angle in radians.' },
  { name: 'TAN', signature: 'TAN(number)', summary: 'Tangent of an angle in radians.' },
  { name: 'CONCAT', signature: 'CONCAT(text1, [text2], …)', summary: 'Combines text from multiple ranges or strings.' },
  { name: 'CONCATENATE', signature: 'CONCATENATE(text1, [text2], …)', summary: 'Joins several text items into one string.' },
  { name: 'TEXTJOIN', signature: 'TEXTJOIN(delimiter, ignore_empty, text1, …)', summary: 'Joins text across ranges with a delimiter.' },
  { name: 'LEFT', signature: 'LEFT(text, [num_chars])', summary: 'First character(s) in a text string.' },
  { name: 'RIGHT', signature: 'RIGHT(text, [num_chars])', summary: 'Last character(s) in a text string.' },
  { name: 'MID', signature: 'MID(text, start_num, num_chars)', summary: 'Substring starting at 1-based position.' },
  { name: 'LEN', signature: 'LEN(text)', summary: 'Number of characters in a text string.' },
  { name: 'TRIM', signature: 'TRIM(text)', summary: 'Removes extra spaces from text.' },
  { name: 'UPPER', signature: 'UPPER(text)', summary: 'Converts text to uppercase.' },
  { name: 'LOWER', signature: 'LOWER(text)', summary: 'Converts text to lowercase.' },
  { name: 'PROPER', signature: 'PROPER(text)', summary: 'Capitalizes the first letter in each word.' },
  { name: 'SUBSTITUTE', signature: 'SUBSTITUTE(text, old_text, new_text, [instance_num])', summary: 'Substitutes new text for old text in a string.' },
  { name: 'REPLACE', signature: 'REPLACE(old_text, start_num, num_chars, new_text)', summary: 'Replaces characters by 1-based position.' },
  { name: 'FIND', signature: 'FIND(find_text, within_text, [start_num])', summary: 'Case-sensitive 1-based position of substring.' },
  { name: 'SEARCH', signature: 'SEARCH(find_text, within_text, [start_num])', summary: 'Case-insensitive wildcard search position.' },
  { name: 'EXACT', signature: 'EXACT(text1, text2)', summary: 'Case-sensitive equality check between two strings.' },
  { name: 'REPT', signature: 'REPT(text, number_times)', summary: 'Repeats text a given number of times.' },
  { name: 'VALUE', signature: 'VALUE(text)', summary: 'Converts a text string that represents a number to a number.' },
  { name: 'TEXT', signature: 'TEXT(value, format_text)', summary: 'Formats a number with an Excel format code.' },
  { name: 'TODAY', signature: 'TODAY()', summary: 'Current date as an Excel serial number.' },
  { name: 'NOW', signature: 'NOW()', summary: 'Current date and time as an Excel serial number.' },
  { name: 'DATE', signature: 'DATE(year, month, day)', summary: 'Serial number of a particular date.' },
  { name: 'YEAR', signature: 'YEAR(serial_number)', summary: 'Year component of a date.' },
  { name: 'MONTH', signature: 'MONTH(serial_number)', summary: 'Month component of a date (1–12).' },
  { name: 'DAY', signature: 'DAY(serial_number)', summary: 'Day of the month (1–31).' },
  { name: 'DAYS', signature: 'DAYS(end_date, start_date)', summary: 'Number of days between two dates.' },
  { name: 'ISBLANK', signature: 'ISBLANK(value)', summary: 'TRUE if the referenced cell is empty.' },
  { name: 'ISNUMBER', signature: 'ISNUMBER(value)', summary: 'TRUE if value is a number.' },
  { name: 'ISTEXT', signature: 'ISTEXT(value)', summary: 'TRUE if value is text.' },
  { name: 'ISERROR', signature: 'ISERROR(value)', summary: 'TRUE if value is any error.' },
  { name: 'ISNA', signature: 'ISNA(value)', summary: 'TRUE if value is #N/A.' },
  { name: 'PMT', signature: 'PMT(rate, nper, pv, [fv], [type])', summary: 'Periodic payment for an annuity/loan.' },
  { name: 'PV', signature: 'PV(rate, nper, pmt, [fv], [type])', summary: 'Present value of a loan or investment.' },
  { name: 'FV', signature: 'FV(rate, nper, pmt, [pv], [type])', summary: 'Future value of an investment.' },
  { name: 'NPV', signature: 'NPV(rate, value1, [value2], …)', summary: 'Net present value of periodic cash flows.' }
]

// ── Tokenizer ────────────────────────────────────────────────────────────────

interface ParsedRefEndpoint {
  kind: 'cell' | 'col' | 'row'
  r: number
  c: number
  absRow: boolean
  absCol: boolean
  raw: string
}

interface RefTokenPayload {
  sheetName?: string
  sheetRaw?: string
  left: ParsedRefEndpoint
  right?: ParsedRefEndpoint
}

type Token =
  | { type: 'number'; value: number; start: number; end: number }
  | { type: 'string'; value: string; start: number; end: number }
  | { type: 'boolean'; value: boolean; start: number; end: number }
  | { type: 'error'; value: ExcelErrorCode; start: number; end: number }
  | { type: 'ref'; ref: RefTokenPayload; raw: string; start: number; end: number }
  | { type: 'ident'; name: string; start: number; end: number }
  | { type: 'op'; op: string; start: number; end: number }
  | { type: 'lparen'; start: number; end: number }
  | { type: 'rparen'; start: number; end: number }
  | { type: 'lbrace'; start: number; end: number }
  | { type: 'rbrace'; start: number; end: number }
  | { type: 'comma'; start: number; end: number }
  | { type: 'semi'; start: number; end: number }

const CELL_OR_COL_RE = /^(\$?)([A-Za-z]{1,3})(?:(\$?)([1-9]\d*))?$/
const ROW_ONLY_RE = /^(\$?)([1-9]\d*)$/

function parseEndpoint(raw: string, allowAxisOnly: boolean): ParsedRefEndpoint | null {
  const m = CELL_OR_COL_RE.exec(raw)
  if (m) {
    const col = colLetterToIndex(m[2])
    if (col < 0) return null
    if (m[4]) {
      const row = Number(m[4]) - 1
      if (row < 0 || row >= EXCEL_MAX_ROWS) return null
      return {
        kind: 'cell',
        r: row,
        c: col,
        absCol: m[1] === '$',
        absRow: m[3] === '$',
        raw
      }
    }
    if (allowAxisOnly) {
      return {
        kind: 'col',
        r: 0,
        c: col,
        absCol: m[1] === '$',
        absRow: false,
        raw
      }
    }
    return null
  }
  if (allowAxisOnly) {
    const rm = ROW_ONLY_RE.exec(raw)
    if (rm) {
      const row = Number(rm[2]) - 1
      if (row < 0 || row >= EXCEL_MAX_ROWS) return null
      return {
        kind: 'row',
        r: row,
        c: 0,
        absCol: false,
        absRow: rm[1] === '$',
        raw
      }
    }
  }
  return null
}

function scanRefEndpointToken(src: string, pos: number): { end: number; text: string } | null {
  let i = pos
  if (src[i] === '$') i++
  const startAlpha = i
  while (i < src.length && /[A-Za-z]/.test(src[i])) i++
  const hasAlpha = i > startAlpha
  if (hasAlpha) {
    if (src[i] === '$') {
      const afterDollar = i + 1
      if (afterDollar < src.length && /[0-9]/.test(src[afterDollar])) {
        i = afterDollar
        while (i < src.length && /[0-9]/.test(src[i])) i++
        return { end: i, text: src.slice(pos, i) }
      }
      return null
    }
    const startDigits = i
    while (i < src.length && /[0-9]/.test(src[i])) i++
    // Avoid swallowing function names like LOG10( or A1_foo
    if (i < src.length && /[A-Za-z0-9_.]/.test(src[i])) return null
    if (i === startDigits && src[i] === '(') return null
    return { end: i, text: src.slice(pos, i) }
  } else {
    const startDigits = i
    while (i < src.length && /[0-9]/.test(src[i])) i++
    if (i === startDigits) return null
    if (i < src.length && /[A-Za-z_.]/.test(src[i])) return null
    return { end: i, text: src.slice(pos, i) }
  }
}

export function tokenizeFormula(src: string, baseOffset = 0): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = src.length

  while (i < n) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++
      continue
    }

    const start = i

    // String literal "..."
    if (ch === '"') {
      i++
      let val = ''
      while (i < n) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            val += '"'
            i += 2
            continue
          }
          i++
          break
        }
        val += src[i++]
      }
      tokens.push({ type: 'string', value: val, start: baseOffset + start, end: baseOffset + i })
      continue
    }

    // Error literal (#DIV/0!, #N/A, #REF!, #VALUE!, #NAME?, #NUM!, #NULL!, #CYCLE!)
    if (ch === '#') {
      const rest = src.slice(i)
      const errMatch = /^#(DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|NULL!|CYCLE!)/i.exec(rest)
      if (errMatch) {
        const code = `#${errMatch[1].toUpperCase()}` as ExcelErrorCode
        i += errMatch[0].length
        tokens.push({ type: 'error', value: code, start: baseOffset + start, end: baseOffset + i })
        continue
      }
      // Unrecognized # token -> #VALUE!
      i++
      while (i < n && /[A-Za-z0-9/!?_]/.test(src[i])) i++
      tokens.push({ type: 'error', value: '#VALUE!', start: baseOffset + start, end: baseOffset + i })
      continue
    }

    // Quoted sheet prefix: 'Q1 Sales'!B2:D10
    if (ch === "'") {
      let j = i + 1
      let sheetName = ''
      let closed = false
      while (j < n) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") {
            sheetName += "'"
            j += 2
            continue
          }
          closed = true
          j++
          break
        }
        sheetName += src[j++]
      }
      if (closed && src[j] === '!') {
        const sheetRaw = src.slice(i, j)
        const afterBang = j + 1
        // Check #REF! after sheet!
        if (/^#REF!/i.test(src.slice(afterBang))) {
          i = afterBang + 5
          tokens.push({ type: 'error', value: '#REF!', start: baseOffset + start, end: baseOffset + i })
          continue
        }
        const leftScan = scanRefEndpointToken(src, afterBang)
        if (leftScan) {
          let rightScan: { end: number; text: string } | null = null
          if (src[leftScan.end] === ':') {
            rightScan = scanRefEndpointToken(src, leftScan.end + 1)
          }
          const hasColon = rightScan !== null
          const leftEp = parseEndpoint(leftScan.text, hasColon)
          const rightEp = rightScan ? (parseEndpoint(rightScan.text, true) ?? undefined) : undefined
          if (leftEp && (!hasColon || (rightEp && rightEp.kind === leftEp.kind))) {
            const endPos = rightScan ? rightScan.end : leftScan.end
            tokens.push({
              type: 'ref',
              ref: { sheetName, sheetRaw, left: leftEp, right: rightEp },
              raw: src.slice(start, endPos),
              start: baseOffset + start,
              end: baseOffset + endPos
            })
            i = endPos
            continue
          }
        }
      }
      // Malformed single-quoted token -> #NAME?
      i = Math.max(i + 1, j)
      tokens.push({ type: 'error', value: '#NAME?', start: baseOffset + start, end: baseOffset + i })
      continue
    }

    // Punctuation & multi-char comparison operators
    if (ch === '(') {
      i++
      tokens.push({ type: 'lparen', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === ')') {
      i++
      tokens.push({ type: 'rparen', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === '{') {
      i++
      tokens.push({ type: 'lbrace', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === '}') {
      i++
      tokens.push({ type: 'rbrace', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === ',') {
      i++
      tokens.push({ type: 'comma', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === ';') {
      i++
      tokens.push({ type: 'semi', start: baseOffset + start, end: baseOffset + i })
      continue
    }
    if (ch === '<') {
      if (src[i + 1] === '>' || src[i + 1] === '=') {
        const op = src.slice(i, i + 2)
        i += 2
        tokens.push({ type: 'op', op, start: baseOffset + start, end: baseOffset + i })
      } else {
        i++
        tokens.push({ type: 'op', op: '<', start: baseOffset + start, end: baseOffset + i })
      }
      continue
    }
    if (ch === '>') {
      if (src[i + 1] === '=') {
        i += 2
        tokens.push({ type: 'op', op: '>=', start: baseOffset + start, end: baseOffset + i })
      } else {
        i++
        tokens.push({ type: 'op', op: '>', start: baseOffset + start, end: baseOffset + i })
      }
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' || ch === '&' || ch === '=' || ch === '%' || ch === ':') {
      i++
      tokens.push({ type: 'op', op: ch, start: baseOffset + start, end: baseOffset + i })
      continue
    }

    // Whole-row reference `1:5` or `$2:$4` BEFORE plain number literal!
    if (ch === '$' || (ch >= '0' && ch <= '9')) {
      const rowTry = scanRefEndpointToken(src, i)
      if (rowTry && src[rowTry.end] === ':') {
        const rightTry = scanRefEndpointToken(src, rowTry.end + 1)
        if (rightTry) {
          const leftEp = parseEndpoint(rowTry.text, true)
          const rightEp = parseEndpoint(rightTry.text, true)
          if (leftEp && rightEp && leftEp.kind === rightEp.kind) {
            tokens.push({
              type: 'ref',
              ref: { left: leftEp, right: rightEp },
              raw: src.slice(start, rightTry.end),
              start: baseOffset + start,
              end: baseOffset + rightTry.end
            })
            i = rightTry.end
            continue
          }
        }
      }
    }

    // Number literal (`123`, `45.67`, `.5`, `1.5e-3`)
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))
      if (numMatch) {
        i += numMatch[0].length
        tokens.push({
          type: 'number',
          value: Number(numMatch[0]),
          start: baseOffset + start,
          end: baseOffset + i
        })
        continue
      }
    }

    // Unquoted Sheet!Ref, Cell Ref ($A$1, B2:D10, A:A), Boolean (TRUE/FALSE), or Function/Ident
    if (ch === '$' || /[A-Za-z_]/.test(ch)) {
      // 1. Check unquoted `SheetName!...`
      if (ch !== '$') {
        const bangMatch = /^([A-Za-z_][A-Za-z0-9_.]*)!/.exec(src.slice(i))
        if (bangMatch) {
          const sheetName = bangMatch[1]
          const afterBang = i + bangMatch[0].length
          if (/^#REF!/i.test(src.slice(afterBang))) {
            i = afterBang + 5
            tokens.push({ type: 'error', value: '#REF!', start: baseOffset + start, end: baseOffset + i })
            continue
          }
          const leftScan = scanRefEndpointToken(src, afterBang)
          if (leftScan) {
            let rightScan: { end: number; text: string } | null = null
            if (src[leftScan.end] === ':') {
              rightScan = scanRefEndpointToken(src, leftScan.end + 1)
            }
            const hasColon = rightScan !== null
            const leftEp = parseEndpoint(leftScan.text, hasColon)
            const rightEp = rightScan ? (parseEndpoint(rightScan.text, true) ?? undefined) : undefined
            if (leftEp && (!hasColon || (rightEp && rightEp.kind === leftEp.kind))) {
              const endPos = rightScan ? rightScan.end : leftScan.end
              tokens.push({
                type: 'ref',
                ref: { sheetName, sheetRaw: sheetName, left: leftEp, right: rightEp },
                raw: src.slice(start, endPos),
                start: baseOffset + start,
                end: baseOffset + endPos
              })
              i = endPos
              continue
            }
          }
        }
      }

      // 2. Check cell or range reference (`$A$1`, `B2:D10`, `A:C`) — only when NOT followed by `(`
      const leftScan = scanRefEndpointToken(src, i)
      if (leftScan && src[leftScan.end] !== '(') {
        let rightScan: { end: number; text: string } | null = null
        if (src[leftScan.end] === ':') {
          rightScan = scanRefEndpointToken(src, leftScan.end + 1)
        }
        const hasColon = rightScan !== null
        const leftEp = parseEndpoint(leftScan.text, hasColon)
        const rightEp = rightScan ? (parseEndpoint(rightScan.text, true) ?? undefined) : undefined
        if (leftEp && (!hasColon || (rightEp && rightEp.kind === leftEp.kind))) {
          const endPos = rightScan ? rightScan.end : leftScan.end
          tokens.push({
            type: 'ref',
            ref: { left: leftEp, right: rightEp },
            raw: src.slice(start, endPos),
            start: baseOffset + start,
            end: baseOffset + endPos
          })
          i = endPos
          continue
        }
      }

      // 3. Identifier / Function name / Boolean literal
      const identMatch = /^[A-Za-z_$][A-Za-z0-9_$.]*/.exec(src.slice(i))
      if (identMatch) {
        const word = identMatch[0]
        i += word.length
        const upper = word.toUpperCase()
        if ((upper === 'TRUE' || upper === 'FALSE') && src[i] !== '(') {
          tokens.push({
            type: 'boolean',
            value: upper === 'TRUE',
            start: baseOffset + start,
            end: baseOffset + i
          })
        } else {
          tokens.push({
            type: 'ident',
            name: word,
            start: baseOffset + start,
            end: baseOffset + i
          })
        }
        continue
      }
    }

    // Unrecognized character
    i++
    tokens.push({ type: 'error', value: '#VALUE!', start: baseOffset + start, end: baseOffset + i })
  }

  return tokens
}

// ── AST Definitions & Recursive-Descent Parser ───────────────────────────────

type AstNode =
  | { kind: 'literal'; value: ScalarValue }
  | { kind: 'error'; code: ExcelErrorCode }
  | { kind: 'missing' }
  | { kind: 'ref'; ref: RefTokenPayload }
  | { kind: 'array'; rows: AstNode[][] }
  | { kind: 'unary'; op: '+' | '-'; arg: AstNode }
  | { kind: 'percent'; arg: AstNode }
  | { kind: 'binary'; op: string; left: AstNode; right: AstNode }
  | { kind: 'call'; name: string; args: AstNode[] }
  | { kind: 'ident'; name: string }

class FormulaParser {
  private pos = 0
  private readonly tokens: readonly Token[]

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++]
  }

  parse(): AstNode {
    if (this.tokens.length === 0) return { kind: 'literal', value: '' }
    const expr = this.parseComparison()
    if (this.pos < this.tokens.length) {
      return { kind: 'error', code: '#VALUE!' }
    }
    return expr
  }

  private parseComparison(): AstNode {
    let left = this.parseConcat()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && (t.op === '=' || t.op === '<>' || t.op === '<' || t.op === '<=' || t.op === '>' || t.op === '>=')) {
        this.next()
        const right = this.parseConcat()
        left = { kind: 'binary', op: t.op, left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseConcat(): AstNode {
    let left = this.parseAdditive()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && t.op === '&') {
        this.next()
        const right = this.parseAdditive()
        left = { kind: 'binary', op: '&', left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
        this.next()
        const right = this.parseMultiplicative()
        left = { kind: 'binary', op: t.op, left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseMultiplicative(): AstNode {
    let left = this.parsePower()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && (t.op === '*' || t.op === '/')) {
        this.next()
        const right = this.parsePower()
        left = { kind: 'binary', op: t.op, left, right }
      } else {
        break
      }
    }
    return left
  }

  private parsePower(): AstNode {
    let left = this.parseUnary()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && t.op === '^') {
        this.next()
        const right = this.parseUnary()
        left = { kind: 'binary', op: '^', left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseUnary(): AstNode {
    const t = this.peek()
    if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
      this.next()
      return { kind: 'unary', op: t.op, arg: this.parseUnary() }
    }
    return this.parsePercent()
  }

  private parsePercent(): AstNode {
    let node = this.parseRangeOp()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && t.op === '%') {
        this.next()
        node = { kind: 'percent', arg: node }
      } else {
        break
      }
    }
    return node
  }

  private parseRangeOp(): AstNode {
    let left = this.parsePrimary()
    while (true) {
      const t = this.peek()
      if (t?.type === 'op' && t.op === ':') {
        this.next()
        const right = this.parsePrimary()
        left = { kind: 'binary', op: ':', left, right }
      } else {
        break
      }
    }
    return left
  }

  private parsePrimary(): AstNode {
    const t = this.peek()
    if (!t) return { kind: 'error', code: '#VALUE!' }

    if (t.type === 'number' || t.type === 'string' || t.type === 'boolean') {
      this.next()
      return { kind: 'literal', value: t.value }
    }

    if (t.type === 'error') {
      this.next()
      return { kind: 'error', code: t.value }
    }

    if (t.type === 'ref') {
      this.next()
      return { kind: 'ref', ref: t.ref }
    }

    if (t.type === 'lparen') {
      this.next()
      const inner = this.parseComparison()
      if (this.peek()?.type === 'rparen') {
        this.next()
      }
      return inner
    }

    // Inline array constant `{1,2,3;4,5,6}`
    if (t.type === 'lbrace') {
      this.next()
      const rows: AstNode[][] = []
      let curRow: AstNode[] = []
      if (this.peek()?.type !== 'rbrace') {
        while (this.pos < this.tokens.length) {
          curRow.push(this.parseComparison())
          const sep = this.peek()
          if (sep?.type === 'comma') {
            this.next()
          } else if (sep?.type === 'semi') {
            this.next()
            rows.push(curRow)
            curRow = []
          } else {
            break
          }
        }
      }
      if (curRow.length > 0) rows.push(curRow)
      if (this.peek()?.type === 'rbrace') this.next()
      return { kind: 'array', rows }
    }

    if (t.type === 'ident') {
      this.next()
      if (this.peek()?.type === 'lparen') {
        this.next() // consume '('
        const args: AstNode[] = []
        if (this.peek()?.type === 'rparen') {
          this.next()
          return { kind: 'call', name: t.name, args }
        }
        while (this.pos < this.tokens.length) {
          const nxt = this.peek()
          if (!nxt) break
          if (nxt.type === 'comma' || nxt.type === 'semi') {
            args.push({ kind: 'missing' })
            this.next()
            if (this.peek()?.type === 'rparen') {
              args.push({ kind: 'missing' })
              this.next()
              break
            }
            continue
          }
          if (nxt.type === 'rparen') {
            this.next()
            break
          }
          args.push(this.parseComparison())
          const after = this.peek()
          if (after?.type === 'comma' || after?.type === 'semi') {
            this.next()
            if (this.peek()?.type === 'rparen') {
              args.push({ kind: 'missing' })
              this.next()
              break
            }
          } else if (after?.type === 'rparen') {
            this.next()
            break
          } else {
            break
          }
        }
        return { kind: 'call', name: t.name, args }
      }
      return { kind: 'ident', name: t.name }
    }

    this.next()
    return { kind: 'error', code: '#VALUE!' }
  }
}

const astCache = new Map<string, AstNode>()

function getParsedAst(formulaBody: string): AstNode {
  let cached = astCache.get(formulaBody)
  if (!cached) {
    if (astCache.size > 4000) astCache.clear()
    const tokens = tokenizeFormula(formulaBody)
    cached = new FormulaParser(tokens).parse()
    astCache.set(formulaBody, cached)
  }
  return cached
}

// ── Reference Extraction, Shifting ($A$1-aware), Splicing, & F4 Cycling ──────

function endpointRange(ref: RefTokenPayload, maxRowHint = 999, maxColHint = 25): NormalizedRange {
  const l = ref.left
  const r = ref.right ?? l
  if (l.kind === 'col') {
    return normalizeRange({ startRow: 0, startCol: l.c, endRow: maxRowHint, endCol: r.c })
  }
  if (l.kind === 'row') {
    return normalizeRange({ startRow: l.r, startCol: 0, endRow: r.r, endCol: maxColHint })
  }
  return normalizeRange({ startRow: l.r, startCol: l.c, endRow: r.r, endCol: r.c })
}

/**
 * Extracts every cell and range reference token from a formula string (with or without leading `=`),
 * assigning consistent color indices so identical references share the same highlight color.
 */
export function extractFormulaReferences(
  formula: string,
  activeSheetName?: string
): FormulaReferenceSpan[] {
  const hasEq = formula.startsWith('=')
  const body = hasEq ? formula.slice(1) : formula
  if (!body.trim()) return []

  const tokens = tokenizeFormula(body, hasEq ? 1 : 0)
  const spans: FormulaReferenceSpan[] = []
  const colorByTarget = new Map<string, number>()

  for (const tok of tokens) {
    if (tok.type !== 'ref') continue
    const range = endpointRange(tok.ref)
    const sheetKey = (tok.ref.sheetName ?? activeSheetName ?? '').toLowerCase()
    const targetSig = `${sheetKey}!${range.startRow}:${range.startCol}:${range.endRow}:${range.endCol}`
    let colorIndex = colorByTarget.get(targetSig)
    if (colorIndex === undefined) {
      colorIndex = colorByTarget.size % 8
      colorByTarget.set(targetSig, colorIndex)
    }
    spans.push({
      raw: tok.raw,
      startOffset: tok.start,
      endOffset: tok.end,
      sheetName: tok.ref.sheetName,
      range,
      isRange:
        tok.ref.right !== undefined ||
        tok.ref.left.kind === 'col' ||
        tok.ref.left.kind === 'row',
      colorIndex
    })
  }
  return spans
}

function formatShiftedEndpoint(ep: ParsedRefEndpoint, dRow: number, dCol: number): string | null {
  if (ep.kind === 'col') {
    const nextC = ep.absCol ? ep.c : ep.c + dCol
    if (nextC < 0 || nextC >= EXCEL_MAX_COLS) return null
    return `${ep.absCol ? '$' : ''}${colIndexToLetter(nextC)}`
  }
  if (ep.kind === 'row') {
    const nextR = ep.absRow ? ep.r : ep.r + dRow
    if (nextR < 0 || nextR >= EXCEL_MAX_ROWS) return null
    return `${ep.absRow ? '$' : ''}${nextR + 1}`
  }
  const nextR = ep.absRow ? ep.r : ep.r + dRow
  const nextC = ep.absCol ? ep.c : ep.c + dCol
  if (nextR < 0 || nextR >= EXCEL_MAX_ROWS || nextC < 0 || nextC >= EXCEL_MAX_COLS) return null
  return formatA1(nextR, nextC, ep.absRow, ep.absCol)
}

function formatSheetPrefix(ref: RefTokenPayload): string {
  if (ref.sheetName === undefined) return ''
  return `${quoteSheetName(ref.sheetName)}!`
}

/**
 * Shifts relative cell/range references by `(dRow, dCol)` while respecting `$A$1`, `A$1`, `$A1`, `A1`.
 * Preserves leading `=` if present, exact whitespace, and string literals.
 */
export function shiftFormulaReferences(formula: string, dRow: number, dCol: number): string {
  if (dRow === 0 && dCol === 0) return formula
  const hasEq = formula.startsWith('=')
  const body = hasEq ? formula.slice(1) : formula
  const tokens = tokenizeFormula(body, 0)
  const refTokens = tokens.filter((t): t is Extract<Token, { type: 'ref' }> => t.type === 'ref')
  if (refTokens.length === 0) return formula

  let out = ''
  let last = 0
  for (const tok of refTokens) {
    out += body.slice(last, tok.start)
    const leftStr = formatShiftedEndpoint(tok.ref.left, dRow, dCol)
    if (!leftStr) {
      out += '#REF!'
    } else if (tok.ref.right) {
      const rightStr = formatShiftedEndpoint(tok.ref.right, dRow, dCol)
      if (!rightStr) {
        out += '#REF!'
      } else {
        out += `${formatSheetPrefix(tok.ref)}${leftStr}:${rightStr}`
      }
    } else {
      out += `${formatSheetPrefix(tok.ref)}${leftStr}`
    }
    last = tok.end
  }
  out += body.slice(last)
  return hasEq ? `=${out}` : out
}

/**
 * Splices all references (including `$A$1` absolute references, matching Excel's row/col insert/delete rules)
 * pointing to `targetSheetName` when rows or columns are inserted (`delta > 0`) or deleted (`delta < 0`).
 */
export function spliceFormulaReferences(
  formula: string,
  formulaSheetName: string,
  targetSheetName: string,
  axis: 'row' | 'col',
  startIndex: number,
  delta: number
): string {
  if (delta === 0) return formula
  const hasEq = formula.startsWith('=')
  const body = hasEq ? formula.slice(1) : formula
  const tokens = tokenizeFormula(body, 0)
  const refTokens = tokens.filter((t): t is Extract<Token, { type: 'ref' }> => t.type === 'ref')
  if (refTokens.length === 0) return formula

  const targetLower = targetSheetName.toLowerCase()
  const ownerLower = formulaSheetName.toLowerCase()

  const spliceAxis = (idx: number): number | null => {
    if (delta > 0) {
      return idx >= startIndex ? idx + delta : idx
    }
    const delCount = -delta
    if (idx < startIndex) return idx
    if (idx < startIndex + delCount) return null // deleted!
    return idx - delCount
  }

  let out = ''
  let last = 0
  for (const tok of refTokens) {
    out += body.slice(last, tok.start)
    const refSheetLower = (tok.ref.sheetName ?? formulaSheetName).toLowerCase()
    if (refSheetLower !== targetLower && !(tok.ref.sheetName === undefined && ownerLower === targetLower)) {
      out += tok.raw
      last = tok.end
      continue
    }

    const l = tok.ref.left
    const r = tok.ref.right

    if (!r) {
      // Single cell reference
      let nextR: number | null = l.r
      let nextC: number | null = l.c
      if (axis === 'row' && l.kind !== 'col') nextR = spliceAxis(l.r)
      if (axis === 'col' && l.kind !== 'row') nextC = spliceAxis(l.c)
      if (nextR === null || nextC === null) {
        out += '#REF!'
      } else {
        out += `${formatSheetPrefix(tok.ref)}${formatA1(nextR, nextC, l.absRow, l.absCol)}`
      }
    } else {
      // Range reference: expand or shrink cleanly; only #REF! if entire span is deleted
      const spliceSpan = (s: number, e: number): [number, number] | null => {
        const lo = Math.min(s, e)
        const hi = Math.max(s, e)
        if (delta > 0) {
          const nLo = lo >= startIndex ? lo + delta : lo
          const nHi = hi >= startIndex ? hi + delta : hi
          return [nLo, nHi]
        }
        const delEnd = startIndex + -delta - 1
        if (hi < startIndex) return [lo, hi]
        if (lo > delEnd) return [lo + delta, hi + delta]
        if (lo >= startIndex && hi <= delEnd) return null // Entire range deleted
        const nLo = lo < startIndex ? lo : startIndex
        const nHi = hi > delEnd ? hi + delta : startIndex - 1
        return nLo <= nHi ? [nLo, nHi] : null
      }

      if (l.kind === 'col' && axis === 'col') {
        const sp = spliceSpan(l.c, r.c)
        if (!sp) out += '#REF!'
        else out += `${formatSheetPrefix(tok.ref)}${l.absCol ? '$' : ''}${colIndexToLetter(sp[0])}:${r.absCol ? '$' : ''}${colIndexToLetter(sp[1])}`
      } else if (l.kind === 'row' && axis === 'row') {
        const sp = spliceSpan(l.r, r.r)
        if (!sp) out += '#REF!'
        else out += `${formatSheetPrefix(tok.ref)}${l.absRow ? '$' : ''}${sp[0] + 1}:${r.absRow ? '$' : ''}${sp[1] + 1}`
      } else if (l.kind === 'cell' && r.kind === 'cell') {
        const rSpan = axis === 'row' ? spliceSpan(l.r, r.r) : [Math.min(l.r, r.r), Math.max(l.r, r.r)]
        const cSpan = axis === 'col' ? spliceSpan(l.c, r.c) : [Math.min(l.c, r.c), Math.max(l.c, r.c)]
        if (!rSpan || !cSpan) {
          out += '#REF!'
        } else {
          out += `${formatSheetPrefix(tok.ref)}${formatA1(rSpan[0], cSpan[0], l.absRow, l.absCol)}:${formatA1(rSpan[1], cSpan[1], r.absRow, r.absCol)}`
        }
      } else {
        out += tok.raw
      }
    }
    last = tok.end
  }
  out += body.slice(last)
  return hasEq ? `=${out}` : out
}

/**
 * Cycles `$A$1` absolute mode (`A1 -> $A$1 -> A$1 -> $A1 -> A1`) on the reference under `cursorOffset` (`F4`).
 */
export function cycleReferenceAbsoluteAtCursor(
  formula: string,
  cursorOffset: number
): { formula: string; cursorOffset: number } {
  if (!formula.startsWith('=')) return { formula, cursorOffset }
  const tokens = tokenizeFormula(formula.slice(1), 1)
  for (const tok of tokens) {
    if (tok.type !== 'ref') continue
    if (cursorOffset >= tok.start && cursorOffset <= tok.end) {
      const l = tok.ref.left
      if (l.kind !== 'cell') return { formula, cursorOffset }
      // Cycle: (!absCol,!absRow) -> (true,true) -> (false,true) -> (true,false) -> (false,false)
      let nextCol = true
      let nextRow = true
      if (l.absCol && l.absRow) {
        nextCol = false
        nextRow = true
      } else if (!l.absCol && l.absRow) {
        nextCol = true
        nextRow = false
      } else if (l.absCol && !l.absRow) {
        nextCol = false
        nextRow = false
      }
      const prefix = formatSheetPrefix(tok.ref)
      const leftPart = formatA1(l.r, l.c, nextRow, nextCol)
      const rightPart =
        tok.ref.right && tok.ref.right.kind === 'cell'
          ? `:${formatA1(tok.ref.right.r, tok.ref.right.c, nextRow, nextCol)}`
          : ''
      const replacement = `${prefix}${leftPart}${rightPart}`
      const nextFormula = formula.slice(0, tok.start) + replacement + formula.slice(tok.end)
      return {
        formula: nextFormula,
        cursorOffset: tok.start + replacement.length
      }
    }
  }
  return { formula, cursorOffset }
}

/**
 * Updates sheet references in all formulas when a worksheet is renamed.
 */
export function renameSheetInFormula(formula: string, oldName: string, newName: string): string {
  const hasEq = formula.startsWith('=')
  const body = hasEq ? formula.slice(1) : formula
  const tokens = tokenizeFormula(body, 0)
  const oldLower = oldName.toLowerCase()
  let changed = false
  let out = ''
  let last = 0
  for (const tok of tokens) {
    if (tok.type !== 'ref' || !tok.ref.sheetName || tok.ref.sheetName.toLowerCase() !== oldLower) {
      continue
    }
    changed = true
    out += body.slice(last, tok.start)
    const bangIdx = tok.raw.lastIndexOf('!')
    const addrPart = bangIdx >= 0 ? tok.raw.slice(bangIdx + 1) : tok.raw
    out += `${quoteSheetName(newName)}!${addrPart}`
    last = tok.end
  }
  if (!changed) return formula
  out += body.slice(last)
  return hasEq ? `=${out}` : out
}

// ── Runtime Value Domain & Reactive DAG Evaluator ────────────────────────────

interface EvalRangeRef {
  kind: 'range'
  sheetIndex: number
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

interface EvalMatrix {
  kind: 'matrix'
  rows: ScalarValue[][]
}

type EvalVal = ScalarValue | EvalRangeRef | EvalMatrix | { kind: 'missing' }

interface EvalContext {
  wb: WorkbookModel
  sheetIndex: number
  row: number
  col: number
  visiting: Set<string>
  memo: Map<string, ScalarValue>
  sheetUsedCache: Map<number, { maxRow: number; maxCol: number }>
}

function isRangeRef(v: EvalVal): v is EvalRangeRef {
  return typeof v === 'object' && v !== null && 'kind' in v && v.kind === 'range'
}

function isMatrix(v: EvalVal): v is EvalMatrix {
  return typeof v === 'object' && v !== null && 'kind' in v && v.kind === 'matrix'
}

function isMissing(v: EvalVal): v is { kind: 'missing' } {
  return typeof v === 'object' && v !== null && 'kind' in v && v.kind === 'missing'
}

function getCachedUsedBounds(ctx: EvalContext, sheetIndex: number): { maxRow: number; maxCol: number } {
  let b = ctx.sheetUsedCache.get(sheetIndex)
  if (!b) {
    const sh = ctx.wb.sheets[sheetIndex]
    b = sh ? getSheetUsedBounds(sh) : { maxRow: 0, maxCol: 0 }
    ctx.sheetUsedCache.set(sheetIndex, b)
  }
  return b
}

function evalSingleCell(ctx: EvalContext, sheetIndex: number, r: number, c: number): ScalarValue {
  const sheet = ctx.wb.sheets[sheetIndex]
  if (!sheet) return '#REF!'
  if (r < 0 || r >= EXCEL_MAX_ROWS || c < 0 || c >= EXCEL_MAX_COLS) return '#REF!'

  const globalKey = `${sheetIndex}:${r},${c}`
  if (ctx.memo.has(globalKey)) {
    return ctx.memo.get(globalKey)!
  }
  const cell = sheet.cells.get(cellKey(r, c))
  if (!cell) return null

  if (cell.formula === undefined) {
    return cell.value
  }

  if (ctx.visiting.has(globalKey)) {
    return '#CYCLE!'
  }

  ctx.visiting.add(globalKey)
  let result: ScalarValue
  try {
    const ast = getParsedAst(cell.formula)
    const raw = evaluateNode(ast, {
      ...ctx,
      sheetIndex,
      row: r,
      col: c
    })
    result = toScalar(ctx, raw)
  } catch {
    result = '#VALUE!'
  } finally {
    ctx.visiting.delete(globalKey)
  }

  // Do not cache transient `#CYCLE!` onto sibling nodes outside the cycle if re-entered cleanly,
  // except when visiting stack is empty (root cell).
  if (result !== '#CYCLE!' || ctx.visiting.size === 0) {
    ctx.memo.set(globalKey, result)
  }
  cell.computed = result
  return result
}

function toScalar(ctx: EvalContext, val: EvalVal): ScalarValue {
  if (isMissing(val)) return null
  if (isRangeRef(val)) {
    // Implicit intersection or single-cell dereference
    if (val.startRow === val.endRow && val.startCol === val.endCol) {
      return evalSingleCell(ctx, val.sheetIndex, val.startRow, val.startCol)
    }
    if (val.startCol === val.endCol && ctx.row >= val.startRow && ctx.row <= val.endRow) {
      return evalSingleCell(ctx, val.sheetIndex, ctx.row, val.startCol)
    }
    if (val.startRow === val.endRow && ctx.col >= val.startCol && ctx.col <= val.endCol) {
      return evalSingleCell(ctx, val.sheetIndex, val.startRow, ctx.col)
    }
    return evalSingleCell(ctx, val.sheetIndex, val.startRow, val.startCol)
  }
  if (isMatrix(val)) {
    return val.rows[0]?.[0] ?? null
  }
  return val
}

function materializeMatrix(ctx: EvalContext, val: EvalVal): ScalarValue[][] | ExcelErrorCode {
  if (isMissing(val)) return [[null]]
  if (isMatrix(val)) return val.rows
  if (isRangeRef(val)) {
    const sheet = ctx.wb.sheets[val.sheetIndex]
    if (!sheet) return '#REF!'
    const used = getCachedUsedBounds(ctx, val.sheetIndex)
    // Clamp whole-column / huge ranges to actual used extent (+1 blank row so COUNTBLANK/MATCH works sensibly without scanning 1M rows)
    const endR =
      val.endRow >= EXCEL_MAX_ROWS - 1
        ? Math.max(val.startRow, used.maxRow)
        : val.endRow
    const endC =
      val.endCol >= EXCEL_MAX_COLS - 1
        ? Math.max(val.startCol, used.maxCol)
        : val.endCol
    const rows: ScalarValue[][] = []
    for (let r = val.startRow; r <= endR; r++) {
      const row: ScalarValue[] = []
      for (let c = val.startCol; c <= endC; c++) {
        row.push(evalSingleCell(ctx, val.sheetIndex, r, c))
      }
      rows.push(row)
    }
    return rows.length > 0 ? rows : [[null]]
  }
  if (isExcelErrorString(val)) return val
  return [[val]]
}

/**
 * Iterates values inside an argument for fast aggregations (`SUM`, `COUNT`, `MIN`, `MAX`, etc.).
 * For huge ranges (like `A:A`), visits only populated cells in `sheet.cells` in O(non-empty) time!
 */
function forEachArgCell(
  ctx: EvalContext,
  arg: EvalVal,
  includeEmpty: boolean,
  visitor: (val: ScalarValue, fromRange: boolean) => ExcelErrorCode | void
): ExcelErrorCode | null {
  if (isMissing(arg)) {
    if (includeEmpty) {
      const err = visitor(null, false)
      if (err) return err
    }
    return null
  }
  if (isRangeRef(arg)) {
    const sheet = ctx.wb.sheets[arg.sheetIndex]
    if (!sheet) return '#REF!'
    const spanRows = arg.endRow - arg.startRow + 1
    const spanCols = arg.endCol - arg.startCol + 1
    const spanArea = spanRows * spanCols

    if (!includeEmpty && spanArea > sheet.cells.size * 3) {
      // Sparse fast path for whole-column `SUM(A:A)` or `COUNTA(A1:Z100000)`!
      for (const key of sheet.cells.keys()) {
        const comma = key.indexOf(',')
        const r = Number(key.slice(0, comma))
        const c = Number(key.slice(comma + 1))
        if (r < arg.startRow || r > arg.endRow || c < arg.startCol || c > arg.endCol) continue
        const v = evalSingleCell(ctx, arg.sheetIndex, r, c)
        if (v === null) continue
        const err = visitor(v, true)
        if (err) return err
      }
      return null
    }

    const used = getCachedUsedBounds(ctx, arg.sheetIndex)
    const endR =
      arg.endRow >= EXCEL_MAX_ROWS - 1 ? Math.max(arg.startRow, used.maxRow) : arg.endRow
    const endC =
      arg.endCol >= EXCEL_MAX_COLS - 1 ? Math.max(arg.startCol, used.maxCol) : arg.endCol
    for (let r = arg.startRow; r <= endR; r++) {
      for (let c = arg.startCol; c <= endC; c++) {
        const v = evalSingleCell(ctx, arg.sheetIndex, r, c)
        if (!includeEmpty && v === null) continue
        const err = visitor(v, true)
        if (err) return err
      }
    }
    return null
  }
  if (isMatrix(arg)) {
    for (const row of arg.rows) {
      for (const v of row) {
        if (!includeEmpty && v === null) continue
        const err = visitor(v, true)
        if (err) return err
      }
    }
    return null
  }
  const err = visitor(arg, false)
  return err ?? null
}

function coerceToNumber(val: ScalarValue): number | ExcelErrorCode {
  if (isExcelErrorString(val)) return val
  if (val === null || val === '') return 0
  if (typeof val === 'number') return Number.isFinite(val) ? val : '#NUM!'
  if (typeof val === 'boolean') return val ? 1 : 0
  const trimmed = val.trim()
  if (trimmed === '') return 0
  // Percent literal in string
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1).trim())
    if (!Number.isNaN(num)) return num / 100
  }
  // Currency / grouped numeric string
  const stripped = trimmed.replace(/^[$€£¥]/, '').replace(/,/g, '')
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(stripped)) {
    return Number(stripped)
  }
  const d = parseIsoDateString(trimmed)
  if (d) return dateToExcelSerial(d)
  return '#VALUE!'
}

function coerceToDateSerial(val: ScalarValue): number | ExcelErrorCode {
  if (isExcelErrorString(val)) return val
  if (typeof val === 'number') return val
  if (typeof val === 'string') {
    const d = parseIsoDateString(val)
    if (d) return dateToExcelSerial(d)
    const parsed = Date.parse(val)
    if (!Number.isNaN(parsed)) return dateToExcelSerial(new Date(parsed))
  }
  return '#VALUE!'
}

function coerceToString(val: ScalarValue): string | ExcelErrorCode {
  if (isExcelErrorString(val)) return val
  if (val === null) return ''
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE'
  return String(val)
}

function coerceToBoolean(val: ScalarValue): boolean | ExcelErrorCode {
  if (isExcelErrorString(val)) return val
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return val !== 0
  if (val === null || val === '') return false
  const upper = val.trim().toUpperCase()
  if (upper === 'TRUE') return true
  if (upper === 'FALSE') return false
  return '#VALUE!'
}

function compareExcelValues(a: ScalarValue, b: ScalarValue): number {
  const normA = a === null ? (typeof b === 'number' ? 0 : typeof b === 'boolean' ? false : '') : a
  const normB = b === null ? (typeof a === 'number' ? 0 : typeof a === 'boolean' ? false : '') : b

  if (typeof normA === 'number' && typeof normB === 'number') {
    if (Math.abs(normA - normB) < 1e-12) return 0
    return normA < normB ? -1 : 1
  }
  if (typeof normA === 'string' && typeof normB === 'string') {
    const la = normA.toLowerCase()
    const lb = normB.toLowerCase()
    return la < lb ? -1 : la > lb ? 1 : 0
  }
  if (typeof normA === 'boolean' && typeof normB === 'boolean') {
    return normA === normB ? 0 : normA ? 1 : -1
  }
  // Excel cross-type rank: Number < Text < Boolean
  const rank = (v: ScalarValue): number =>
    typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : typeof v === 'boolean' ? 3 : 0
  return rank(normA) - rank(normB)
}

function wildcardToRegExp(pattern: string): RegExp {
  let rx = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '~' && i + 1 < pattern.length) {
      rx += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '*') {
      rx += '[\\s\\S]*'
    } else if (ch === '?') {
      rx += '.'
    } else {
      rx += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  rx += '$'
  return new RegExp(rx, 'i')
}

function buildCriteriaPredicate(criteria: ScalarValue): (candidate: ScalarValue) => boolean {
  if (criteria === null || criteria === '') {
    return (v) => v === null || v === ''
  }
  if (typeof criteria === 'number') {
    return (v) => {
      if (typeof v === 'number') return Math.abs(v - criteria) < 1e-12
      if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v)
        return !Number.isNaN(n) && Math.abs(n - criteria) < 1e-12
      }
      return false
    }
  }
  if (typeof criteria === 'boolean') {
    return (v) => v === criteria
  }

  const str = String(criteria)
  const opMatch = /^(<>|<=|>=|=|<|>)(.*)$/s.exec(str)
  if (opMatch) {
    const op = opMatch[1]
    const rhsRaw = opMatch[2]
    if (rhsRaw === '') {
      if (op === '=') return (v) => v === null || v === ''
      if (op === '<>') return (v) => v !== null && v !== ''
    }
    const rhsTrim = rhsRaw.trim()
    const rhsNum =
      rhsTrim !== '' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rhsTrim)
        ? Number(rhsTrim)
        : null
    const rhsBool =
      rhsTrim.toUpperCase() === 'TRUE' ? true : rhsTrim.toUpperCase() === 'FALSE' ? false : null

    if ((op === '=' || op === '<>') && rhsNum === null && rhsBool === null && /[*?]/.test(rhsRaw)) {
      const rx = wildcardToRegExp(rhsRaw)
      return (v) => {
        const matched = v !== null && rx.test(String(v))
        return op === '=' ? matched : !matched
      }
    }

    const rhsVal: ScalarValue = rhsNum !== null ? rhsNum : rhsBool !== null ? rhsBool : rhsRaw
    return (v) => {
      if (isExcelErrorString(v)) return false
      if (rhsNum !== null) {
        if (typeof v !== 'number') {
          if (op === '<>') return true
          return false
        }
        const cmp = Math.abs(v - rhsNum) < 1e-12 ? 0 : v < rhsNum ? -1 : 1
        return evalCmpOp(op, cmp)
      }
      const cmp = compareExcelValues(v, rhsVal)
      return evalCmpOp(op, cmp)
    }
  }

  if (/[*?]/.test(str)) {
    const rx = wildcardToRegExp(str)
    return (v) => typeof v === 'string' && rx.test(v)
  }

  const numCrit =
    str.trim() !== '' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(str.trim())
      ? Number(str.trim())
      : null
  if (numCrit !== null) {
    return (v) =>
      (typeof v === 'number' && Math.abs(v - numCrit) < 1e-12) ||
      (typeof v === 'string' && v.trim().toLowerCase() === str.trim().toLowerCase())
  }

  const lower = str.toLowerCase()
  return (v) => typeof v === 'string' && v.toLowerCase() === lower
}

function evalCmpOp(op: string, cmp: number): boolean {
  switch (op) {
    case '=':
      return cmp === 0
    case '<>':
      return cmp !== 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    default:
      return false
  }
}

function resolveRefNode(ctx: EvalContext, ref: RefTokenPayload): EvalVal {
  let targetSheetIdx = ctx.sheetIndex
  if (ref.sheetName !== undefined) {
    const lower = ref.sheetName.toLowerCase()
    targetSheetIdx = ctx.wb.sheets.findIndex((s) => s.name.toLowerCase() === lower)
    if (targetSheetIdx < 0) return '#REF!'
  }

  const l = ref.left
  const r = ref.right ?? l

  if (l.kind === 'col') {
    return {
      kind: 'range',
      sheetIndex: targetSheetIdx,
      startRow: 0,
      startCol: Math.min(l.c, r.c),
      endRow: EXCEL_MAX_ROWS - 1,
      endCol: Math.max(l.c, r.c)
    }
  }
  if (l.kind === 'row') {
    return {
      kind: 'range',
      sheetIndex: targetSheetIdx,
      startRow: Math.min(l.r, r.r),
      startCol: 0,
      endRow: Math.max(l.r, r.r),
      endCol: EXCEL_MAX_COLS - 1
    }
  }
  return {
    kind: 'range',
    sheetIndex: targetSheetIdx,
    startRow: Math.min(l.r, r.r),
    startCol: Math.min(l.c, r.c),
    endRow: Math.max(l.r, r.r),
    endCol: Math.max(l.c, r.c)
  }
}

function evaluateNode(node: AstNode, ctx: EvalContext): EvalVal {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'error':
      return node.code
    case 'missing':
      return { kind: 'missing' }
    case 'ref':
      return resolveRefNode(ctx, node.ref)
    case 'array':
      return {
        kind: 'matrix',
        rows: node.rows.map((row) => row.map((cell) => toScalar(ctx, evaluateNode(cell, ctx))))
      }
    case 'ident':
      return '#NAME?'
    case 'unary': {
      const val = toScalar(ctx, evaluateNode(node.arg, ctx))
      const num = coerceToNumber(val)
      if (typeof num === 'string') return num
      return node.op === '-' ? (num === 0 ? 0 : -num) : num
    }
    case 'percent': {
      const val = toScalar(ctx, evaluateNode(node.arg, ctx))
      const num = coerceToNumber(val)
      if (typeof num === 'string') return num
      return num / 100
    }
    case 'binary': {
      if (node.op === ':') {
        const l = evaluateNode(node.left, ctx)
        const r = evaluateNode(node.right, ctx)
        if (isRangeRef(l) && isRangeRef(r) && l.sheetIndex === r.sheetIndex) {
          return {
            kind: 'range',
            sheetIndex: l.sheetIndex,
            startRow: Math.min(l.startRow, r.startRow),
            startCol: Math.min(l.startCol, r.startCol),
            endRow: Math.max(l.endRow, r.endRow),
            endCol: Math.max(l.endCol, r.endCol)
          }
        }
        return '#REF!'
      }

      const lv = toScalar(ctx, evaluateNode(node.left, ctx))
      if (isExcelErrorString(lv)) return lv
      const rv = toScalar(ctx, evaluateNode(node.right, ctx))
      if (isExcelErrorString(rv)) return rv

      if (node.op === '&') {
        const ls = coerceToString(lv)
        if (isExcelErrorString(ls)) return ls
        const rs = coerceToString(rv)
        if (isExcelErrorString(rs)) return rs
        return ls + rs
      }

      if (node.op === '=' || node.op === '<>' || node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=') {
        const cmp = compareExcelValues(lv, rv)
        return evalCmpOp(node.op, cmp)
      }

      const ln = coerceToNumber(lv)
      if (typeof ln === 'string') return ln
      const rn = coerceToNumber(rv)
      if (typeof rn === 'string') return rn

      switch (node.op) {
        case '+':
          return Number((ln + rn).toPrecision(15))
        case '-':
          return Number((ln - rn).toPrecision(15))
        case '*':
          return Number((ln * rn).toPrecision(15))
        case '/':
          if (rn === 0) return '#DIV/0!'
          return ln / rn
        case '^': {
          const res = Math.pow(ln, rn)
          return Number.isFinite(res) ? res : '#NUM!'
        }
        default:
          return '#VALUE!'
      }
    }
    case 'call':
      return evaluateFunctionCall(node.name, node.args, ctx)
  }
}

// ── Built-in Excel Function Implementations (100+ Functions) ─────────────────

function normalizeFnName(raw: string): string {
  let upper = raw.toUpperCase()
  if (upper.startsWith('_XLFN.')) upper = upper.slice(6)
  if (upper.startsWith('_XLWS.')) upper = upper.slice(6)
  return upper
}

function evaluateFunctionCall(rawName: string, args: readonly AstNode[], ctx: EvalContext): EvalVal {
  const fn = normalizeFnName(rawName)
  const evalArg = (idx: number): EvalVal =>
    idx < args.length ? evaluateNode(args[idx], ctx) : { kind: 'missing' }
  const evalScalar = (idx: number): ScalarValue =>
    idx < args.length ? toScalar(ctx, evaluateNode(args[idx], ctx)) : null

  // ── Lazy / Short-circuiting Logical & Error Handling Functions ──
  switch (fn) {
    case 'TRUE':
      return true
    case 'FALSE':
      return false
    case 'NA':
      return '#N/A'
    case 'IF': {
      if (args.length < 2) return '#VALUE!'
      const cond = coerceToBoolean(evalScalar(0))
      if (typeof cond === 'string') return cond
      if (cond) {
        if (args[1].kind === 'missing') return 0
        return evaluateNode(args[1], ctx)
      }
      if (args.length < 3 || args[2].kind === 'missing') return false
      return evaluateNode(args[2], ctx)
    }
    case 'IFS': {
      if (args.length < 2 || args.length % 2 !== 0) return '#VALUE!'
      for (let i = 0; i < args.length; i += 2) {
        const cond = coerceToBoolean(evalScalar(i))
        if (typeof cond === 'string') return cond
        if (cond) return evaluateNode(args[i + 1], ctx)
      }
      return '#N/A'
    }
    case 'IFERROR': {
      if (args.length < 2) return '#VALUE!'
      const v = evalArg(0)
      const s = toScalar(ctx, v)
      return isExcelErrorString(s) ? evalArg(1) : v
    }
    case 'IFNA': {
      if (args.length < 2) return '#VALUE!'
      const v = evalArg(0)
      const s = toScalar(ctx, v)
      return s === '#N/A' ? evalArg(1) : v
    }
    case 'SWITCH': {
      if (args.length < 3) return '#VALUE!'
      const expr = evalScalar(0)
      if (isExcelErrorString(expr)) return expr
      const pairEnd = args.length % 2 === 0 ? args.length - 1 : args.length
      for (let i = 1; i + 1 < pairEnd + 1; i += 2) {
        const candidate = evalScalar(i)
        if (isExcelErrorString(candidate)) return candidate
        if (compareExcelValues(expr, candidate) === 0) {
          return evaluateNode(args[i + 1], ctx)
        }
      }
      if (args.length % 2 === 0) {
        return evaluateNode(args[args.length - 1], ctx)
      }
      return '#N/A'
    }
    case 'CHOOSE': {
      if (args.length < 2) return '#VALUE!'
      const idx = coerceToNumber(evalScalar(0))
      if (typeof idx === 'string') return idx
      const k = Math.trunc(idx)
      if (k < 1 || k >= args.length) return '#VALUE!'
      return evaluateNode(args[k], ctx)
    }
    case 'AND':
    case 'OR':
    case 'XOR': {
      if (args.length === 0) return '#VALUE!'
      let foundAny = false
      let trueCount = 0
      for (let i = 0; i < args.length; i++) {
        const argVal = evalArg(i)
        const err = forEachArgCell(ctx, argVal, false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'boolean') {
            foundAny = true
            if (val) trueCount++
          } else if (typeof val === 'number') {
            foundAny = true
            if (val !== 0) trueCount++
          } else if (!fromRange && typeof val === 'string') {
            const b = coerceToBoolean(val)
            if (typeof b === 'string') return b
            foundAny = true
            if (b) trueCount++
          }
        })
        if (err) return err
      }
      if (!foundAny) return '#VALUE!'
      if (fn === 'AND') {
        // Re-check all visited booleans were true
        let allTrue = true
        for (let i = 0; i < args.length; i++) {
          const argVal = evalArg(i)
          forEachArgCell(ctx, argVal, false, (val, fromRange) => {
            if (typeof val === 'boolean' && !val) allTrue = false
            else if (typeof val === 'number' && val === 0) allTrue = false
            else if (!fromRange && typeof val === 'string' && coerceToBoolean(val) === false) allTrue = false
          })
        }
        return allTrue
      }
      if (fn === 'OR') return trueCount > 0
      return trueCount % 2 === 1
    }
    case 'NOT': {
      if (args.length !== 1) return '#VALUE!'
      const b = coerceToBoolean(evalScalar(0))
      return typeof b === 'string' ? b : !b
    }

    // ── Information Functions ──
    case 'ISBLANK': {
      if (args.length !== 1) return '#VALUE!'
      const a = evalArg(0)
      if (isRangeRef(a)) {
        const sheet = ctx.wb.sheets[a.sheetIndex]
        const cell = sheet?.cells.get(cellKey(a.startRow, a.startCol))
        if (!cell) return true
        if (cell.formula !== undefined) {
          const v = evalSingleCell(ctx, a.sheetIndex, a.startRow, a.startCol)
          return v === null
        }
        return cell.value === null
      }
      return toScalar(ctx, a) === null
    }
    case 'ISNUMBER': {
      const v = evalScalar(0)
      return typeof v === 'number' && Number.isFinite(v)
    }
    case 'ISTEXT': {
      const v = evalScalar(0)
      return typeof v === 'string' && !isExcelErrorString(v)
    }
    case 'ISLOGICAL': {
      const v = evalScalar(0)
      return typeof v === 'boolean'
    }
    case 'ISERROR': {
      const v = evalScalar(0)
      return isExcelErrorString(v)
    }
    case 'ISERR': {
      const v = evalScalar(0)
      return isExcelErrorString(v) && v !== '#N/A'
    }
    case 'ISNA': {
      const v = evalScalar(0)
      return v === '#N/A'
    }
    case 'N': {
      const v = evalScalar(0)
      if (isExcelErrorString(v)) return v
      if (typeof v === 'number') return v
      if (typeof v === 'boolean') return v ? 1 : 0
      return 0
    }

    // ── Reference & Lookup Introspection ──
    case 'ROW': {
      if (args.length === 0 || args[0].kind === 'missing') return ctx.row + 1
      const a = evalArg(0)
      if (isRangeRef(a)) return a.startRow + 1
      return '#VALUE!'
    }
    case 'COLUMN': {
      if (args.length === 0 || args[0].kind === 'missing') return ctx.col + 1
      const a = evalArg(0)
      if (isRangeRef(a)) return a.startCol + 1
      return '#VALUE!'
    }
    case 'ROWS': {
      if (args.length !== 1) return '#VALUE!'
      const a = evalArg(0)
      if (isRangeRef(a)) return a.endRow - a.startRow + 1
      if (isMatrix(a)) return a.rows.length
      return 1
    }
    case 'COLUMNS': {
      if (args.length !== 1) return '#VALUE!'
      const a = evalArg(0)
      if (isRangeRef(a)) return a.endCol - a.startCol + 1
      if (isMatrix(a)) return a.rows[0]?.length ?? 1
      return 1
    }
    case 'OFFSET': {
      if (args.length < 3) return '#VALUE!'
      const base = evalArg(0)
      if (!isRangeRef(base)) return '#VALUE!'
      const dRows = coerceToNumber(evalScalar(1))
      if (typeof dRows === 'string') return dRows
      const dCols = coerceToNumber(evalScalar(2))
      if (typeof dCols === 'string') return dCols

      const baseH = base.endRow - base.startRow + 1
      const baseW = base.endCol - base.startCol + 1
      let h = baseH
      let w = baseW
      if (args.length >= 4 && args[3].kind !== 'missing') {
        const hn = coerceToNumber(evalScalar(3))
        if (typeof hn === 'string') return hn
        h = Math.trunc(hn)
      }
      if (args.length >= 5 && args[4].kind !== 'missing') {
        const wn = coerceToNumber(evalScalar(4))
        if (typeof wn === 'string') return wn
        w = Math.trunc(wn)
      }
      if (h < 1 || w < 1) return '#REF!'
      const sr = base.startRow + Math.trunc(dRows)
      const sc = base.startCol + Math.trunc(dCols)
      const er = sr + h - 1
      const ec = sc + w - 1
      if (sr < 0 || sc < 0 || er >= EXCEL_MAX_ROWS || ec >= EXCEL_MAX_COLS) return '#REF!'
      return {
        kind: 'range',
        sheetIndex: base.sheetIndex,
        startRow: sr,
        startCol: sc,
        endRow: er,
        endCol: ec
      }
    }
    case 'INDIRECT': {
      if (args.length < 1) return '#VALUE!'
      const text = coerceToString(evalScalar(0))
      if (isExcelErrorString(text)) return text
      const toks = tokenizeFormula(text.trim())
      if (toks.length === 1 && toks[0].type === 'ref') {
        return resolveRefNode(ctx, toks[0].ref)
      }
      return '#REF!'
    }
    case 'ADDRESS': {
      if (args.length < 2) return '#VALUE!'
      const r = coerceToNumber(evalScalar(0))
      const c = coerceToNumber(evalScalar(1))
      if (typeof r === 'string') return r
      if (typeof c === 'string') return c
      const ri = Math.trunc(r) - 1
      const ci = Math.trunc(c) - 1
      if (ri < 0 || ri >= EXCEL_MAX_ROWS || ci < 0 || ci >= EXCEL_MAX_COLS) return '#VALUE!'
      let absNum = 1
      if (args.length >= 3 && args[2].kind !== 'missing') {
        const an = coerceToNumber(evalScalar(2))
        if (typeof an === 'string') return an
        absNum = Math.trunc(an)
      }
      const absRow = absNum === 1 || absNum === 2
      const absCol = absNum === 1 || absNum === 3
      const addr = formatA1(ri, ci, absRow, absCol)
      if (args.length >= 5 && args[4].kind !== 'missing') {
        const sh = coerceToString(evalScalar(4))
        if (isExcelErrorString(sh)) return sh
        if (sh) return `${quoteSheetName(sh)}!${addr}`
      }
      return addr
    }
    case 'INDEX': {
      if (args.length < 2) return '#VALUE!'
      const arr = evalArg(0)
      const rowNumRaw = args[1].kind === 'missing' ? 0 : coerceToNumber(evalScalar(1))
      if (typeof rowNumRaw === 'string') return rowNumRaw
      const colNumRaw =
        args.length >= 3 && args[2].kind !== 'missing' ? coerceToNumber(evalScalar(2)) : 0
      if (typeof colNumRaw === 'string') return colNumRaw

      let rIdx = Math.trunc(rowNumRaw)
      let cIdx = Math.trunc(colNumRaw)
      if (rIdx < 0 || cIdx < 0) return '#VALUE!'

      if (isRangeRef(arr)) {
        const h = arr.endRow - arr.startRow + 1
        const w = arr.endCol - arr.startCol + 1
        // 1D horizontal vector convenience: INDEX(B1:F1, 3) selects 3rd element
        if (h === 1 && w > 1 && args.length === 2 && rIdx > 0) {
          cIdx = rIdx
          rIdx = 1
        }
        if (rIdx > h || cIdx > w) return '#REF!'
        const sr = rIdx === 0 ? arr.startRow : arr.startRow + rIdx - 1
        const er = rIdx === 0 ? arr.endRow : sr
        const sc = cIdx === 0 ? arr.startCol : arr.startCol + cIdx - 1
        const ec = cIdx === 0 ? arr.endCol : sc
        return {
          kind: 'range',
          sheetIndex: arr.sheetIndex,
          startRow: sr,
          startCol: sc,
          endRow: er,
          endCol: ec
        }
      }

      const mat = materializeMatrix(ctx, arr)
      if (typeof mat === 'string') return mat
      const h = mat.length
      const w = mat[0]?.length ?? 0
      if (h === 1 && w > 1 && args.length === 2 && rIdx > 0) {
        cIdx = rIdx
        rIdx = 1
      }
      const rr = Math.max(1, rIdx) - 1
      const cc = Math.max(1, cIdx) - 1
      if (rr >= h || cc >= w) return '#REF!'
      return mat[rr][cc]
    }
    case 'MATCH': {
      if (args.length < 2) return '#VALUE!'
      const needle = evalScalar(0)
      if (isExcelErrorString(needle)) return needle
      const mat = materializeMatrix(ctx, evalArg(1))
      if (typeof mat === 'string') return mat
      if (mat.length > 1 && (mat[0]?.length ?? 0) > 1) return '#N/A'

      let matchType = 1
      if (args.length >= 3 && args[2].kind !== 'missing') {
        const mt = coerceToNumber(evalScalar(2))
        if (typeof mt === 'string') return mt
        matchType = Math.sign(Math.trunc(mt))
      }

      const vec: ScalarValue[] =
        mat.length === 1 ? mat[0] : mat.map((r) => r[0] ?? null)

      if (matchType === 0) {
        const pred =
          typeof needle === 'string' && /[*?]/.test(needle)
            ? (v: ScalarValue) => typeof v === 'string' && wildcardToRegExp(needle).test(v)
            : (v: ScalarValue) =>
                v !== null &&
                typeof v === typeof needle &&
                compareExcelValues(v, needle) === 0
        for (let i = 0; i < vec.length; i++) {
          if (pred(vec[i])) return i + 1
        }
        return '#N/A'
      }

      if (matchType > 0) {
        let best = -1
        for (let i = 0; i < vec.length; i++) {
          const v = vec[i]
          if (v === null || typeof v !== typeof needle) continue
          const cmp = compareExcelValues(v, needle)
          if (cmp <= 0) best = i
          else break
        }
        return best >= 0 ? best + 1 : '#N/A'
      }

      // matchType < 0 (descending list: smallest value >= needle)
      let best = -1
      for (let i = 0; i < vec.length; i++) {
        const v = vec[i]
        if (v === null || typeof v !== typeof needle) continue
        const cmp = compareExcelValues(v, needle)
        if (cmp >= 0) best = i
        else break
      }
      return best >= 0 ? best + 1 : '#N/A'
    }
    case 'VLOOKUP':
    case 'HLOOKUP': {
      if (args.length < 3) return '#VALUE!'
      const needle = evalScalar(0)
      if (isExcelErrorString(needle)) return needle
      const mat = materializeMatrix(ctx, evalArg(1))
      if (typeof mat === 'string') return mat
      const idxRaw = coerceToNumber(evalScalar(2))
      if (typeof idxRaw === 'string') return idxRaw
      const targetIdx = Math.trunc(idxRaw) - 1
      if (targetIdx < 0) return '#VALUE!'

      let approx = true
      if (args.length >= 4 && args[3].kind !== 'missing') {
        const b = coerceToBoolean(evalScalar(3))
        if (typeof b === 'string') return b
        approx = b
      }

      const isVert = fn === 'VLOOKUP'
      const h = mat.length
      const w = mat[0]?.length ?? 0
      if ((isVert && targetIdx >= w) || (!isVert && targetIdx >= h)) return '#REF!'

      const len = isVert ? h : w
      const getKey = (i: number): ScalarValue => (isVert ? mat[i][0] : mat[0][i])
      const getRes = (i: number): ScalarValue => (isVert ? mat[i][targetIdx] : mat[targetIdx][i])

      if (!approx) {
        const isWild = typeof needle === 'string' && /[*?]/.test(needle)
        const rx = isWild ? wildcardToRegExp(needle) : null
        for (let i = 0; i < len; i++) {
          const kv = getKey(i)
          if (kv === null) continue
          if (rx ? typeof kv === 'string' && rx.test(kv) : typeof kv === typeof needle && compareExcelValues(kv, needle) === 0) {
            return getRes(i) ?? 0
          }
        }
        return '#N/A'
      }

      let best = -1
      for (let i = 0; i < len; i++) {
        const kv = getKey(i)
        if (kv === null || typeof kv !== typeof needle) continue
        if (compareExcelValues(kv, needle) <= 0) best = i
        else break
      }
      return best >= 0 ? (getRes(best) ?? 0) : '#N/A'
    }
    case 'XLOOKUP': {
      if (args.length < 3) return '#VALUE!'
      const needle = evalScalar(0)
      if (isExcelErrorString(needle)) return needle
      const lookMat = materializeMatrix(ctx, evalArg(1))
      if (typeof lookMat === 'string') return lookMat
      const retMat = materializeMatrix(ctx, evalArg(2))
      if (typeof retMat === 'string') return retMat

      const hasNotFound = args.length >= 4 && args[3].kind !== 'missing'
      let matchMode = 0
      if (args.length >= 5 && args[4].kind !== 'missing') {
        const mm = coerceToNumber(evalScalar(4))
        if (typeof mm === 'string') return mm
        matchMode = Math.trunc(mm)
      }
      let searchMode = 1
      if (args.length >= 6 && args[5].kind !== 'missing') {
        const sm = coerceToNumber(evalScalar(5))
        if (typeof sm === 'string') return sm
        searchMode = Math.trunc(sm)
      }

      const lookIsRow = lookMat.length === 1 && (lookMat[0]?.length ?? 0) >= 1
      const lookVec: ScalarValue[] = lookIsRow ? lookMat[0] : lookMat.map((r) => r[0] ?? null)
      const retLen = lookIsRow ? (retMat[0]?.length ?? 0) : retMat.length
      if (lookVec.length !== retLen) return '#VALUE!'

      const indices: number[] = []
      if (searchMode === -1 || searchMode === -2) {
        for (let i = lookVec.length - 1; i >= 0; i--) indices.push(i)
      } else {
        for (let i = 0; i < lookVec.length; i++) indices.push(i)
      }

      let foundIdx = -1
      const rx = matchMode === 2 && typeof needle === 'string' ? wildcardToRegExp(needle) : null
      for (const i of indices) {
        const kv = lookVec[i]
        if (rx) {
          if (typeof kv === 'string' && rx.test(kv)) {
            foundIdx = i
            break
          }
        } else if (kv !== null && typeof kv === typeof needle && compareExcelValues(kv, needle) === 0) {
          foundIdx = i
          break
        }
      }

      if (foundIdx < 0 && (matchMode === -1 || matchMode === 1)) {
        let bestVal: ScalarValue = null
        for (const i of indices) {
          const kv = lookVec[i]
          if (kv === null || typeof kv !== typeof needle) continue
          const cmp = compareExcelValues(kv, needle)
          if (matchMode === -1 && cmp < 0) {
            if (bestVal === null || compareExcelValues(kv, bestVal) > 0) {
              bestVal = kv
              foundIdx = i
            }
          } else if (matchMode === 1 && cmp > 0) {
            if (bestVal === null || compareExcelValues(kv, bestVal) < 0) {
              bestVal = kv
              foundIdx = i
            }
          }
        }
      }

      if (foundIdx < 0) {
        return hasNotFound ? evaluateNode(args[3], ctx) : '#N/A'
      }

      if (lookIsRow) {
        if (retMat.length === 1) return retMat[0][foundIdx] ?? 0
        return { kind: 'matrix', rows: retMat.map((r) => [r[foundIdx] ?? 0]) }
      }
      if ((retMat[0]?.length ?? 0) === 1) return retMat[foundIdx][0] ?? 0
      return { kind: 'matrix', rows: [retMat[foundIdx]] }
    }
  }

  // ── Math & Statistical Aggregations ──
  switch (fn) {
    case 'SUM': {
      let sum = 0
      for (let i = 0; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'number') sum += val
          else if (!fromRange) {
            const n = coerceToNumber(val)
            if (typeof n === 'string') return n
            sum += n
          }
        })
        if (err) return err
      }
      return Number(sum.toPrecision(15))
    }
    case 'AVERAGE':
    case 'AVERAGEA': {
      let sum = 0
      let count = 0
      const includeLogicText = fn === 'AVERAGEA'
      for (let i = 0; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'number') {
            sum += val
            count++
          } else if (includeLogicText && fromRange) {
            if (typeof val === 'boolean') {
              sum += val ? 1 : 0
              count++
            } else if (typeof val === 'string') {
              count++ // text counts as 0 in AVERAGEA
            }
          } else if (!fromRange) {
            const n = coerceToNumber(val)
            if (typeof n === 'string') return n
            sum += n
            count++
          }
        })
        if (err) return err
      }
      return count === 0 ? '#DIV/0!' : sum / count
    }
    case 'COUNT': {
      let count = 0
      for (let i = 0; i < args.length; i++) {
        forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (typeof val === 'number' && Number.isFinite(val)) count++
          else if (!fromRange && val !== null && !isExcelErrorString(val)) {
            const n = coerceToNumber(val)
            if (typeof n === 'number') count++
          }
        })
      }
      return count
    }
    case 'COUNTA': {
      let count = 0
      for (let i = 0; i < args.length; i++) {
        if (args[i].kind === 'missing') continue
        forEachArgCell(ctx, evalArg(i), false, (val) => {
          if (val !== null) count++
        })
      }
      return count
    }
    case 'COUNTBLANK': {
      if (args.length !== 1) return '#VALUE!'
      const a = evalArg(0)
      if (!isRangeRef(a)) {
        const s = toScalar(ctx, a)
        return s === null || s === '' ? 1 : 0
      }
      const sheet = ctx.wb.sheets[a.sheetIndex]
      if (!sheet) return '#REF!'
      const total = (a.endRow - a.startRow + 1) * (a.endCol - a.startCol + 1)
      let nonBlank = 0
      if (total > sheet.cells.size * 2) {
        for (const key of sheet.cells.keys()) {
          const comma = key.indexOf(',')
          const r = Number(key.slice(0, comma))
          const c = Number(key.slice(comma + 1))
          if (r < a.startRow || r > a.endRow || c < a.startCol || c > a.endCol) continue
          const v = evalSingleCell(ctx, a.sheetIndex, r, c)
          if (v !== null && v !== '') nonBlank++
        }
        return total - nonBlank
      }
      let blanks = 0
      for (let r = a.startRow; r <= a.endRow; r++) {
        for (let c = a.startCol; c <= a.endCol; c++) {
          const v = evalSingleCell(ctx, a.sheetIndex, r, c)
          if (v === null || v === '') blanks++
        }
      }
      return blanks
    }
    case 'MIN':
    case 'MAX': {
      let best = fn === 'MIN' ? Infinity : -Infinity
      let hasVal = false
      for (let i = 0; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          let num: number | null = null
          if (typeof val === 'number') num = val
          else if (!fromRange) {
            const c = coerceToNumber(val)
            if (typeof c === 'string') return c
            num = c
          }
          if (num !== null) {
            hasVal = true
            if (fn === 'MIN' ? num < best : num > best) best = num
          }
        })
        if (err) return err
      }
      return hasVal ? best : 0
    }
    case 'MEDIAN':
    case 'LARGE':
    case 'SMALL':
    case 'STDEV':
    case 'STDEVP':
    case 'VAR':
    case 'VARP': {
      const argEnd = fn === 'LARGE' || fn === 'SMALL' ? 1 : args.length
      const nums: number[] = []
      for (let i = 0; i < argEnd; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'number') nums.push(val)
          else if (!fromRange) {
            const n = coerceToNumber(val)
            if (typeof n === 'string') return n
            nums.push(n)
          }
        })
        if (err) return err
      }
      if (fn === 'LARGE' || fn === 'SMALL') {
        const kRaw = coerceToNumber(evalScalar(1))
        if (typeof kRaw === 'string') return kRaw
        const k = Math.trunc(kRaw)
        if (k < 1 || k > nums.length) return '#NUM!'
        nums.sort((a, b) => a - b)
        return fn === 'SMALL' ? nums[k - 1] : nums[nums.length - k]
      }
      if (nums.length === 0) return fn === 'MEDIAN' ? '#NUM!' : '#DIV/0!'
      if (fn === 'MEDIAN') {
        nums.sort((a, b) => a - b)
        const mid = Math.floor(nums.length / 2)
        return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
      }
      const isSample = fn === 'STDEV' || fn === 'VAR'
      if (isSample && nums.length < 2) return '#DIV/0!'
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length
      let sq = 0
      for (const x of nums) sq += (x - mean) * (x - mean)
      const variance = sq / (isSample ? nums.length - 1 : nums.length)
      return fn.startsWith('STDEV') ? Math.sqrt(variance) : variance
    }
    case 'PRODUCT': {
      let prod = 1
      let count = 0
      for (let i = 0; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'number') {
            prod *= val
            count++
          } else if (!fromRange) {
            const n = coerceToNumber(val)
            if (typeof n === 'string') return n
            prod *= n
            count++
          }
        })
        if (err) return err
      }
      return count === 0 ? 0 : prod
    }
    case 'SUMPRODUCT': {
      if (args.length === 0) return '#VALUE!'
      const mats: ScalarValue[][][] = []
      for (let i = 0; i < args.length; i++) {
        const m = materializeMatrix(ctx, evalArg(i))
        if (typeof m === 'string') return m
        mats.push(m)
      }
      const h = mats[0].length
      const w = mats[0][0]?.length ?? 0
      for (const m of mats) {
        if (m.length !== h || (m[0]?.length ?? 0) !== w) return '#VALUE!'
      }
      let total = 0
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          let rowProd = 1
          for (const m of mats) {
            const v = m[r][c]
            if (isExcelErrorString(v)) return v
            rowProd *= typeof v === 'number' ? v : 0
          }
          total += rowProd
        }
      }
      return Number(total.toPrecision(15))
    }

    // ── Conditional Aggregations (SUMIF, SUMIFS, COUNTIF, COUNTIFS, AVERAGEIF, AVERAGEIFS, MINIFS, MAXIFS) ──
    case 'COUNTIF': {
      if (args.length < 2) return '#VALUE!'
      const mat = materializeMatrix(ctx, evalArg(0))
      if (typeof mat === 'string') return mat
      const crit = evalScalar(1)
      if (isExcelErrorString(crit)) return crit
      const pred = buildCriteriaPredicate(crit)
      let count = 0
      for (const row of mat) {
        for (const v of row) {
          if (pred(v)) count++
        }
      }
      return count
    }
    case 'COUNTIFS': {
      if (args.length < 2 || args.length % 2 !== 0) return '#VALUE!'
      const pairs: Array<{ mat: ScalarValue[][]; pred: (v: ScalarValue) => boolean }> = []
      for (let i = 0; i < args.length; i += 2) {
        const mat = materializeMatrix(ctx, evalArg(i))
        if (typeof mat === 'string') return mat
        const crit = evalScalar(i + 1)
        if (isExcelErrorString(crit)) return crit
        pairs.push({ mat, pred: buildCriteriaPredicate(crit) })
      }
      const h = pairs[0].mat.length
      const w = pairs[0].mat[0]?.length ?? 0
      for (const p of pairs) {
        if (p.mat.length !== h || (p.mat[0]?.length ?? 0) !== w) return '#VALUE!'
      }
      let count = 0
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          if (pairs.every((p) => p.pred(p.mat[r][c]))) count++
        }
      }
      return count
    }
    case 'SUMIF':
    case 'AVERAGEIF': {
      if (args.length < 2) return '#VALUE!'
      const critRange = evalArg(0)
      const critMat = materializeMatrix(ctx, critRange)
      if (typeof critMat === 'string') return critMat
      const crit = evalScalar(1)
      if (isExcelErrorString(crit)) return crit
      const pred = buildCriteriaPredicate(crit)

      let valMat = critMat
      if (args.length >= 3 && args[2].kind !== 'missing') {
        const valArg = evalArg(2)
        // Excel rule: sum_range uses top-left of sum_range with dimensions of range!
        if (isRangeRef(critRange) && isRangeRef(valArg)) {
          const sized: EvalRangeRef = {
            kind: 'range',
            sheetIndex: valArg.sheetIndex,
            startRow: valArg.startRow,
            startCol: valArg.startCol,
            endRow: valArg.startRow + (critMat.length - 1),
            endCol: valArg.startCol + ((critMat[0]?.length ?? 1) - 1)
          }
          const m = materializeMatrix(ctx, sized)
          if (typeof m === 'string') return m
          valMat = m
        } else {
          const m = materializeMatrix(ctx, valArg)
          if (typeof m === 'string') return m
          valMat = m
        }
      }

      let sum = 0
      let count = 0
      for (let r = 0; r < critMat.length; r++) {
        for (let c = 0; c < (critMat[r]?.length ?? 0); c++) {
          if (pred(critMat[r][c])) {
            const tv = valMat[r]?.[c] ?? null
            if (isExcelErrorString(tv)) return tv
            if (typeof tv === 'number') {
              sum += tv
              count++
            }
          }
        }
      }
      if (fn === 'AVERAGEIF') return count === 0 ? '#DIV/0!' : sum / count
      return Number(sum.toPrecision(15))
    }
    case 'SUMIFS':
    case 'AVERAGEIFS':
    case 'MINIFS':
    case 'MAXIFS': {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) return '#VALUE!'
      const targetMat = materializeMatrix(ctx, evalArg(0))
      if (typeof targetMat === 'string') return targetMat
      const h = targetMat.length
      const w = targetMat[0]?.length ?? 0
      const pairs: Array<{ mat: ScalarValue[][]; pred: (v: ScalarValue) => boolean }> = []
      for (let i = 1; i < args.length; i += 2) {
        const mat = materializeMatrix(ctx, evalArg(i))
        if (typeof mat === 'string') return mat
        if (mat.length !== h || (mat[0]?.length ?? 0) !== w) return '#VALUE!'
        const crit = evalScalar(i + 1)
        if (isExcelErrorString(crit)) return crit
        pairs.push({ mat, pred: buildCriteriaPredicate(crit) })
      }

      let sum = 0
      let count = 0
      let min = Infinity
      let max = -Infinity
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          if (pairs.every((p) => p.pred(p.mat[r][c]))) {
            const tv = targetMat[r][c]
            if (isExcelErrorString(tv)) return tv
            if (typeof tv === 'number') {
              sum += tv
              count++
              if (tv < min) min = tv
              if (tv > max) max = tv
            }
          }
        }
      }
      if (fn === 'SUMIFS') return Number(sum.toPrecision(15))
      if (fn === 'AVERAGEIFS') return count === 0 ? '#DIV/0!' : sum / count
      if (fn === 'MINIFS') return count === 0 ? 0 : min
      return count === 0 ? 0 : max
    }

    // ── Scalar Math Functions ──
    case 'PI':
      return Math.PI
    case 'RAND':
      return Math.random()
    case 'RANDBETWEEN': {
      const lo = coerceToNumber(evalScalar(0))
      const hi = coerceToNumber(evalScalar(1))
      if (typeof lo === 'string') return lo
      if (typeof hi === 'string') return hi
      const a = Math.ceil(lo)
      const b = Math.floor(hi)
      if (a > b) return '#NUM!'
      return Math.floor(Math.random() * (b - a + 1)) + a
    }
    case 'ABS':
    case 'INT':
    case 'SQRT':
    case 'EXP':
    case 'LN':
    case 'LOG10':
    case 'SIGN':
    case 'SIN':
    case 'COS':
    case 'TAN': {
      if (args.length < 1) return '#VALUE!'
      const x = coerceToNumber(evalScalar(0))
      if (typeof x === 'string') return x
      switch (fn) {
        case 'ABS':
          return Math.abs(x)
        case 'INT':
          return Math.floor(x)
        case 'SQRT':
          return x < 0 ? '#NUM!' : Math.sqrt(x)
        case 'EXP':
          return Math.exp(x)
        case 'LN':
          return x <= 0 ? '#NUM!' : Math.log(x)
        case 'LOG10':
          return x <= 0 ? '#NUM!' : Math.log10(x)
        case 'SIGN':
          return x > 0 ? 1 : x < 0 ? -1 : 0
        case 'SIN':
          return Math.sin(x)
        case 'COS':
          return Math.cos(x)
        case 'TAN':
          return Math.tan(x)
      }
      return '#VALUE!'
    }
    case 'ROUND':
    case 'ROUNDUP':
    case 'ROUNDDOWN':
    case 'TRUNC': {
      if (args.length < (fn === 'TRUNC' ? 1 : 2)) return '#VALUE!'
      const x = coerceToNumber(evalScalar(0))
      if (typeof x === 'string') return x
      let digits = 0
      if (args.length >= 2 && args[1].kind !== 'missing') {
        const d = coerceToNumber(evalScalar(1))
        if (typeof d === 'string') return d
        digits = Math.trunc(d)
      }
      const factor = Math.pow(10, digits)
      if (!Number.isFinite(factor) || factor === 0) return 0
      const sign = x < 0 ? -1 : 1
      const scaled = Math.abs(x) * factor
      // Tiny epsilon nudge prevents binary float 1.005 * 100 = 100.49999999999999 from rounding down
      let rounded: number
      if (fn === 'ROUND') rounded = Math.round(scaled + 1e-12)
      else if (fn === 'ROUNDUP') rounded = Math.ceil(scaled - 1e-12)
      else rounded = Math.floor(scaled + 1e-12)
      return sign * (rounded / factor)
    }
    case 'MOD': {
      if (args.length < 2) return '#VALUE!'
      const n = coerceToNumber(evalScalar(0))
      const d = coerceToNumber(evalScalar(1))
      if (typeof n === 'string') return n
      if (typeof d === 'string') return d
      if (d === 0) return '#DIV/0!'
      // Excel's MOD: n - d * INT(n / d) (sign always matches divisor d)
      return Number((n - d * Math.floor(n / d)).toPrecision(15))
    }
    case 'POWER': {
      if (args.length < 2) return '#VALUE!'
      const n = coerceToNumber(evalScalar(0))
      const p = coerceToNumber(evalScalar(1))
      if (typeof n === 'string') return n
      if (typeof p === 'string') return p
      const res = Math.pow(n, p)
      return Number.isFinite(res) ? res : '#NUM!'
    }
    case 'LOG': {
      if (args.length < 1) return '#VALUE!'
      const n = coerceToNumber(evalScalar(0))
      if (typeof n === 'string') return n
      let base = 10
      if (args.length >= 2 && args[1].kind !== 'missing') {
        const b = coerceToNumber(evalScalar(1))
        if (typeof b === 'string') return b
        base = b
      }
      if (n <= 0 || base <= 0 || base === 1) return '#NUM!'
      return Math.log(n) / Math.log(base)
    }
    case 'CEILING':
    case 'FLOOR': {
      if (args.length < 1) return '#VALUE!'
      const n = coerceToNumber(evalScalar(0))
      if (typeof n === 'string') return n
      let sig = n < 0 ? -1 : 1
      if (args.length >= 2 && args[1].kind !== 'missing') {
        const s = coerceToNumber(evalScalar(1))
        if (typeof s === 'string') return s
        sig = s
      }
      if (n === 0 || sig === 0) return 0
      if (n > 0 && sig < 0) return '#NUM!'
      const q = n / sig
      const mult = fn === 'CEILING' ? Math.ceil(q - 1e-12) : Math.floor(q + 1e-12)
      return Number((mult * sig).toPrecision(15))
    }

    // ── Text Functions ──
    case 'CONCAT':
    case 'CONCATENATE': {
      let out = ''
      for (let i = 0; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val) => {
          const s = coerceToString(val)
          if (isExcelErrorString(s)) return s
          out += s
        })
        if (err) return err
      }
      return out
    }
    case 'TEXTJOIN': {
      if (args.length < 3) return '#VALUE!'
      const delim = coerceToString(evalScalar(0))
      if (isExcelErrorString(delim)) return delim
      const ignoreEmpty = coerceToBoolean(evalScalar(1))
      if (typeof ignoreEmpty === 'string') return ignoreEmpty
      const parts: string[] = []
      for (let i = 2; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), !ignoreEmpty, (val) => {
          const s = coerceToString(val)
          if (isExcelErrorString(s)) return s
          if (ignoreEmpty && s === '') return
          parts.push(s)
        })
        if (err) return err
      }
      return parts.join(delim)
    }
    case 'LEFT':
    case 'RIGHT': {
      if (args.length < 1) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      if (isExcelErrorString(s)) return s
      let k = 1
      if (args.length >= 2 && args[1].kind !== 'missing') {
        const n = coerceToNumber(evalScalar(1))
        if (typeof n === 'string') return n
        k = Math.trunc(n)
      }
      if (k < 0) return '#VALUE!'
      if (k === 0) return ''
      return fn === 'LEFT' ? s.slice(0, k) : s.slice(Math.max(0, s.length - k))
    }
    case 'MID': {
      if (args.length < 3) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      if (isExcelErrorString(s)) return s
      const startNum = coerceToNumber(evalScalar(1))
      const countNum = coerceToNumber(evalScalar(2))
      if (typeof startNum === 'string') return startNum
      if (typeof countNum === 'string') return countNum
      const st = Math.trunc(startNum)
      const cnt = Math.trunc(countNum)
      if (st < 1 || cnt < 0) return '#VALUE!'
      return s.slice(st - 1, st - 1 + cnt)
    }
    case 'LEN': {
      if (args.length < 1) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      return isExcelErrorString(s) ? s : s.length
    }
    case 'TRIM': {
      if (args.length < 1) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      return isExcelErrorString(s) ? s : s.trim().replace(/ +/g, ' ')
    }
    case 'CLEAN': {
      if (args.length < 1) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      return isExcelErrorString(s) ? s : s.replace(/[\x00-\x1F]/g, '')
    }
    case 'UPPER':
    case 'LOWER':
    case 'PROPER': {
      if (args.length < 1) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      if (isExcelErrorString(s)) return s
      if (fn === 'UPPER') return s.toUpperCase()
      if (fn === 'LOWER') return s.toLowerCase()
      return s.toLowerCase().replace(/(^|[^A-Za-z])([A-Za-z])/g, (_m, p1: string, p2: string) => p1 + p2.toUpperCase())
    }
    case 'SUBSTITUTE': {
      if (args.length < 3) return '#VALUE!'
      const text = coerceToString(evalScalar(0))
      const oldText = coerceToString(evalScalar(1))
      const newText = coerceToString(evalScalar(2))
      if (isExcelErrorString(text)) return text
      if (isExcelErrorString(oldText)) return oldText
      if (isExcelErrorString(newText)) return newText
      if (oldText === '') return text

      if (args.length >= 4 && args[3].kind !== 'missing') {
        const instRaw = coerceToNumber(evalScalar(3))
        if (typeof instRaw === 'string') return instRaw
        const inst = Math.trunc(instRaw)
        if (inst < 1) return '#VALUE!'
        let occ = 0
        let pos = 0
        while (pos <= text.length) {
          const found = text.indexOf(oldText, pos)
          if (found < 0) break
          occ++
          if (occ === inst) {
            return text.slice(0, found) + newText + text.slice(found + oldText.length)
          }
          pos = found + oldText.length
        }
        return text
      }
      return text.split(oldText).join(newText)
    }
    case 'REPLACE': {
      if (args.length < 4) return '#VALUE!'
      const oldText = coerceToString(evalScalar(0))
      if (isExcelErrorString(oldText)) return oldText
      const startNum = coerceToNumber(evalScalar(1))
      const numChars = coerceToNumber(evalScalar(2))
      if (typeof startNum === 'string') return startNum
      if (typeof numChars === 'string') return numChars
      const newText = coerceToString(evalScalar(3))
      if (isExcelErrorString(newText)) return newText
      const st = Math.trunc(startNum)
      const cnt = Math.trunc(numChars)
      if (st < 1 || cnt < 0) return '#VALUE!'
      return oldText.slice(0, st - 1) + newText + oldText.slice(st - 1 + cnt)
    }
    case 'FIND':
    case 'SEARCH': {
      if (args.length < 2) return '#VALUE!'
      const needle = coerceToString(evalScalar(0))
      const hay = coerceToString(evalScalar(1))
      if (isExcelErrorString(needle)) return needle
      if (isExcelErrorString(hay)) return hay
      let startPos = 1
      if (args.length >= 3 && args[2].kind !== 'missing') {
        const sp = coerceToNumber(evalScalar(2))
        if (typeof sp === 'string') return sp
        startPos = Math.trunc(sp)
      }
      if (startPos < 1 || startPos > hay.length + 1) return '#VALUE!'
      if (needle === '') return startPos
      if (fn === 'FIND') {
        const idx = hay.indexOf(needle, startPos - 1)
        return idx >= 0 ? idx + 1 : '#VALUE!'
      }
      // Case-insensitive + wildcard SEARCH
      const sub = hay.slice(startPos - 1)
      let rxSrc = ''
      for (let i = 0; i < needle.length; i++) {
        const ch = needle[i]
        if (ch === '~' && i + 1 < needle.length) {
          rxSrc += needle[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        } else if (ch === '*') {
          rxSrc += '[\\s\\S]*?'
        } else if (ch === '?') {
          rxSrc += '.'
        } else {
          rxSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        }
      }
      const m = new RegExp(rxSrc, 'i').exec(sub)
      return m ? startPos + m.index : '#VALUE!'
    }
    case 'EXACT': {
      if (args.length < 2) return '#VALUE!'
      const a = coerceToString(evalScalar(0))
      const b = coerceToString(evalScalar(1))
      if (isExcelErrorString(a)) return a
      if (isExcelErrorString(b)) return b
      return a === b
    }
    case 'REPT': {
      if (args.length < 2) return '#VALUE!'
      const s = coerceToString(evalScalar(0))
      if (isExcelErrorString(s)) return s
      const times = coerceToNumber(evalScalar(1))
      if (typeof times === 'string') return times
      const n = Math.trunc(times)
      if (n < 0 || s.length * n > 32767) return '#VALUE!'
      return s.repeat(n)
    }
    case 'VALUE': {
      if (args.length < 1) return '#VALUE!'
      const v = evalScalar(0)
      if (v === null || v === '') return 0
      return coerceToNumber(v)
    }
    case 'TEXT': {
      if (args.length < 2) return '#VALUE!'
      const v = evalScalar(0)
      if (isExcelErrorString(v)) return v
      const fmt = coerceToString(evalScalar(1))
      if (isExcelErrorString(fmt)) return fmt
      if (typeof v === 'number') {
        return formatNumberWithNumFmt(v, fmt)
      }
      const num = coerceToNumber(v)
      if (typeof num === 'number') return formatNumberWithNumFmt(num, fmt)
      return coerceToString(v)
    }
    case 'CHAR': {
      const n = coerceToNumber(evalScalar(0))
      if (typeof n === 'string') return n
      const code = Math.trunc(n)
      if (code < 1 || code > 65535) return '#VALUE!'
      return String.fromCharCode(code)
    }
    case 'CODE': {
      const s = coerceToString(evalScalar(0))
      if (isExcelErrorString(s)) return s
      return s.length === 0 ? '#VALUE!' : s.charCodeAt(0)
    }

    // ── Date & Time Functions ──
    case 'TODAY': {
      const now = new Date()
      const utcMidnight = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
      return Math.round(dateToExcelSerial(utcMidnight))
    }
    case 'NOW': {
      const now = new Date()
      const utcLikeLocal = new Date(
        Date.UTC(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          now.getHours(),
          now.getMinutes(),
          now.getSeconds()
        )
      )
      return dateToExcelSerial(utcLikeLocal)
    }
    case 'DATE': {
      if (args.length < 3) return '#VALUE!'
      const y = coerceToNumber(evalScalar(0))
      const m = coerceToNumber(evalScalar(1))
      const d = coerceToNumber(evalScalar(2))
      if (typeof y === 'string') return y
      if (typeof m === 'string') return m
      if (typeof d === 'string') return d
      let yr = Math.trunc(y)
      if (yr >= 0 && yr < 1900) yr += 1900
      if (yr < 1900 || yr > 9999) return '#NUM!'
      const dt = new Date(Date.UTC(yr, Math.trunc(m) - 1, Math.trunc(d)))
      return Math.round(dateToExcelSerial(dt))
    }
    case 'YEAR':
    case 'MONTH':
    case 'DAY':
    case 'WEEKDAY': {
      if (args.length < 1) return '#VALUE!'
      const serial = coerceToDateSerial(evalScalar(0))
      if (typeof serial === 'string') return serial
      if (serial < 0) return '#NUM!'
      const dt = excelSerialToDate(serial)
      if (fn === 'YEAR') return dt.getUTCFullYear()
      if (fn === 'MONTH') return dt.getUTCMonth() + 1
      if (fn === 'DAY') return dt.getUTCDate()
      // WEEKDAY: return_type 1 (default) 1=Sun..7=Sat; 2 -> 1=Mon..7=Sun; 3 -> 0=Mon..6=Sun
      let retType = 1
      if (args.length >= 2 && args[1].kind !== 'missing') {
        const rt = coerceToNumber(evalScalar(1))
        if (typeof rt === 'string') return rt
        retType = Math.trunc(rt)
      }
      const dow = dt.getUTCDay() // 0=Sun..6=Sat
      if (retType === 2) return dow === 0 ? 7 : dow
      if (retType === 3) return dow === 0 ? 6 : dow - 1
      return dow + 1
    }
    case 'DAYS': {
      if (args.length < 2) return '#VALUE!'
      const endS = coerceToDateSerial(evalScalar(0))
      const startS = coerceToDateSerial(evalScalar(1))
      if (typeof endS === 'string') return endS
      if (typeof startS === 'string') return startS
      return Math.trunc(endS) - Math.trunc(startS)
    }
    case 'EDATE':
    case 'EOMONTH': {
      if (args.length < 2) return '#VALUE!'
      const startS = coerceToDateSerial(evalScalar(0))
      const monthsRaw = coerceToNumber(evalScalar(1))
      if (typeof startS === 'string') return startS
      if (typeof monthsRaw === 'string') return monthsRaw
      const dt = excelSerialToDate(startS)
      const months = Math.trunc(monthsRaw)
      if (fn === 'EOMONTH') {
        const res = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + months + 1, 0))
        return Math.round(dateToExcelSerial(res))
      }
      const targetMonth = dt.getUTCMonth() + months
      const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate()
      const clampedDay = Math.min(dt.getUTCDate(), lastDay)
      const res = new Date(Date.UTC(dt.getUTCFullYear(), targetMonth, clampedDay))
      return Math.round(dateToExcelSerial(res))
    }

    // ── Financial Functions (PMT, PV, FV, NPV, IRR) ──
    case 'PMT': {
      if (args.length < 3) return '#VALUE!'
      const rate = coerceToNumber(evalScalar(0))
      const nper = coerceToNumber(evalScalar(1))
      const pv = coerceToNumber(evalScalar(2))
      const fv = args.length >= 4 && args[3].kind !== 'missing' ? coerceToNumber(evalScalar(3)) : 0
      const type = args.length >= 5 && args[4].kind !== 'missing' ? coerceToNumber(evalScalar(4)) : 0
      if (typeof rate === 'string') return rate
      if (typeof nper === 'string') return nper
      if (typeof pv === 'string') return pv
      if (typeof fv === 'string') return fv
      if (typeof type === 'string') return type
      if (nper === 0) return '#NUM!'
      const t = type !== 0 ? 1 : 0
      if (rate === 0) return -(pv + fv) / nper
      const pvif = Math.pow(1 + rate, nper)
      return (-rate * (pv * pvif + fv)) / ((1 + rate * t) * (pvif - 1))
    }
    case 'PV': {
      if (args.length < 3) return '#VALUE!'
      const rate = coerceToNumber(evalScalar(0))
      const nper = coerceToNumber(evalScalar(1))
      const pmt = coerceToNumber(evalScalar(2))
      const fv = args.length >= 4 && args[3].kind !== 'missing' ? coerceToNumber(evalScalar(3)) : 0
      const type = args.length >= 5 && args[4].kind !== 'missing' ? coerceToNumber(evalScalar(4)) : 0
      if (typeof rate === 'string') return rate
      if (typeof nper === 'string') return nper
      if (typeof pmt === 'string') return pmt
      if (typeof fv === 'string') return fv
      if (typeof type === 'string') return type
      const t = type !== 0 ? 1 : 0
      if (rate === 0) return -pmt * nper - fv
      const pvif = Math.pow(1 + rate, nper)
      return (-(pmt * (1 + rate * t) * ((pvif - 1) / rate)) - fv) / pvif
    }
    case 'FV': {
      if (args.length < 3) return '#VALUE!'
      const rate = coerceToNumber(evalScalar(0))
      const nper = coerceToNumber(evalScalar(1))
      const pmt = coerceToNumber(evalScalar(2))
      const pv = args.length >= 4 && args[3].kind !== 'missing' ? coerceToNumber(evalScalar(3)) : 0
      const type = args.length >= 5 && args[4].kind !== 'missing' ? coerceToNumber(evalScalar(4)) : 0
      if (typeof rate === 'string') return rate
      if (typeof nper === 'string') return nper
      if (typeof pmt === 'string') return pmt
      if (typeof pv === 'string') return pv
      if (typeof type === 'string') return type
      const t = type !== 0 ? 1 : 0
      if (rate === 0) return -pv - pmt * nper
      const pvif = Math.pow(1 + rate, nper)
      return -pv * pvif - pmt * (1 + rate * t) * ((pvif - 1) / rate)
    }
    case 'NPV': {
      if (args.length < 2) return '#VALUE!'
      const rate = coerceToNumber(evalScalar(0))
      if (typeof rate === 'string') return rate
      if (rate <= -1) return '#DIV/0!'
      const flows: number[] = []
      for (let i = 1; i < args.length; i++) {
        const err = forEachArgCell(ctx, evalArg(i), false, (val, fromRange) => {
          if (isExcelErrorString(val)) return val
          if (typeof val === 'number') flows.push(val)
          else if (!fromRange) {
            const n = coerceToNumber(val)
            if (typeof n === 'string') return n
            flows.push(n)
          }
        })
        if (err) return err
      }
      let npv = 0
      for (let t = 0; t < flows.length; t++) {
        npv += flows[t] / Math.pow(1 + rate, t + 1)
      }
      return npv
    }
    case 'IRR': {
      if (args.length < 1) return '#VALUE!'
      const flows: number[] = []
      const err = forEachArgCell(ctx, evalArg(0), false, (val) => {
        if (isExcelErrorString(val)) return val
        if (typeof val === 'number') flows.push(val)
      })
      if (err) return err
      if (flows.length < 2) return '#NUM!'
      let r = args.length >= 2 && args[1].kind !== 'missing' ? Number(evalScalar(1)) || 0.1 : 0.1
      for (let iter = 0; iter < 50; iter++) {
        let f = 0
        let df = 0
        for (let t = 0; t < flows.length; t++) {
          const denom = Math.pow(1 + r, t)
          f += flows[t] / denom
          if (t > 0) df -= (t * flows[t]) / Math.pow(1 + r, t + 1)
        }
        if (Math.abs(f) < 1e-8) return r
        if (df === 0) break
        r -= f / df
        if (r <= -1 || !Number.isFinite(r)) return '#NUM!'
      }
      return '#NUM!'
    }

    default:
      return '#NAME?'
  }
}

// ── Public Workbook DAG Evaluation Entrypoints ───────────────────────────────

/**
 * Evaluates all formula cells across all sheets in `wb` in topological demand order,
 * memoizing every visited node (O(V + E)) and detecting any circular reference as `#CYCLE!`.
 */
export function evaluateWorkbookFormulas(wb: WorkbookModel): void {
  const memo = new Map<string, ScalarValue>()
  const visiting = new Set<string>()
  const sheetUsedCache = new Map<number, { maxRow: number; maxCol: number }>()

  for (let sIdx = 0; sIdx < wb.sheets.length; sIdx++) {
    const sheet = wb.sheets[sIdx]
    for (const [key, cell] of sheet.cells) {
      if (cell.formula === undefined) continue
      const comma = key.indexOf(',')
      const r = Number(key.slice(0, comma))
      const c = Number(key.slice(comma + 1))
      visiting.clear()
      const res = evalSingleCell(
        {
          wb,
          sheetIndex: sIdx,
          row: r,
          col: c,
          visiting,
          memo,
          sheetUsedCache
        },
        sIdx,
        r,
        c
      )
      cell.computed = res
    }
  }
}

/**
 * Evaluates a single ad-hoc formula string (e.g. `"=SUM(B2:B10)"` or `"SUM(B2:B10)"`)
 * in the context of `(sheetIndex, row, col)` without mutating the workbook.
 */
export function evaluateFormulaExpression(
  wb: WorkbookModel,
  formula: string,
  sheetIndex = 0,
  row = 0,
  col = 0
): ScalarValue {
  const body = formula.startsWith('=') ? formula.slice(1) : formula
  const ast = getParsedAst(body)
  const ctx: EvalContext = {
    wb,
    sheetIndex,
    row,
    col,
    visiting: new Set([`${sheetIndex}:${row},${col}`]),
    memo: new Map(),
    sheetUsedCache: new Map()
  }
  return toScalar(ctx, evaluateNode(ast, ctx))
}
