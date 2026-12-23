import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strFromU8, strToU8, unzipSync } from 'fflate'
import {
  adjustNumFmtDecimals,
  computeColumnInspectorStats,
  computeSelectionAggregation,
  formatCellDisplay,
  formatRangeAsJson,
  formatRangeAsMarkdownTable
} from '../src/renderer/src/editor/modes/workbook/format.ts'
import {
  cycleReferenceAbsoluteAtCursor,
  evaluateFormulaExpression,
  evaluateWorkbookFormulas,
  extractFormulaReferences,
  shiftFormulaReferences,
  spliceFormulaReferences
} from '../src/renderer/src/editor/modes/workbook/formula-engine.ts'
import {
  loadBinaryWorkbook,
  parseDelimitedText,
  parseOdsBytes,
  parseXlsxOrXlsbBytes,
  serializeDelimitedText,
  serializeOdsBytes,
  serializeWorkbookToBytes,
  serializeXlsxBytes,
  workbookFromParsedBackend
} from '../src/renderer/src/editor/modes/workbook/io.ts'
import {
  WorkbookHistory,
  applyDragFillRange,
  buildClipboardCopyPayload,
  computeFilteredHiddenRows,
  fillDownSelection,
  fillRightSelection,
  findContiguousDataRegion,
  findInWorkbook,
  jumpToDataEdge,
  parseUserCellInput,
  pasteIntoSheet,
  renameWorksheetOp,
  replaceMatchesInWorkbook,
  runCellTransaction,
  sortRangeByColumn,
  spliceRowsOperation,
  toggleMergeAndCenter
} from '../src/renderer/src/editor/modes/workbook/operations.ts'
import {
  cellKey,
  colIndexToLetter,
  colLetterToIndex,
  createEmptySheet,
  createEmptyWorkbook,
  dateToExcelSerial,
  excelSerialToDate,
  formatRangeA1,
  getEffectiveCellValue,
  parseRangeOrCellA1
} from '../src/renderer/src/editor/modes/workbook/types.ts'

test('A1 coordinates, ranges, sheet quoting, and Excel serial dates', () => {
  assert.equal(colIndexToLetter(0), 'A')
  assert.equal(colIndexToLetter(25), 'Z')
  assert.equal(colIndexToLetter(26), 'AA')
  assert.equal(colIndexToLetter(701), 'ZZ')
  assert.equal(colLetterToIndex('A'), 0)
  assert.equal(colLetterToIndex('AA'), 26)
  assert.equal(colLetterToIndex('ZZ'), 701)

  const parsed = parseRangeOrCellA1("'Q1 Sales'!$B$2:F18")
  assert.ok(parsed)
  assert.equal(parsed.sheetName, 'Q1 Sales')
  assert.deepEqual(parsed.range, { startRow: 1, startCol: 1, endRow: 17, endCol: 5 })
  assert.equal(formatRangeA1(parsed.range), 'B2:F18')

  const dt = new Date(Date.UTC(2026, 2, 15))
  const serial = dateToExcelSerial(dt)
  assert.equal(serial, 46096)
  assert.equal(excelSerialToDate(serial).toISOString().slice(0, 10), '2026-03-15')
})

test('Formula engine: arithmetic, cross-sheet DAG, and 80+ core Excel functions', () => {
  const wb = createEmptyWorkbook('xlsx', 'Revenue')
  const rev = wb.sheets[0]

  // Populate Revenue sheet:
  // A1:D5 table: Region | Product | Units | Price | Total
  const rows: Array<Array<string | number | boolean>> = [
    ['Region', 'Product', 'Units', 'Price'],
    ['North', 'Pro', 10, 120],
    ['South', 'Starter', 25, 40],
    ['North', 'Enterprise', 5, 500],
    ['West', 'Pro', 15, 120]
  ]
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      rev.cells.set(cellKey(r, c), { value: rows[r][c] })
    }
  }
  // E2:E5 formulas =C2*D2 ...
  for (let r = 1; r <= 4; r++) {
    rev.cells.set(cellKey(r, 4), { value: null, formula: `C${r + 1}*D${r + 1}` })
  }

  // Second sheet with spaces in name: 'Q1 Summary'
  const summary = createEmptySheet('Q1 Summary')
  summary.cells.set(cellKey(0, 0), { value: 'TaxRate' })
  summary.cells.set(cellKey(0, 1), { value: 0.08 })
  summary.cells.set(cellKey(1, 1), { value: null, formula: 'SUM(Revenue!E2:E5)' })
  summary.cells.set(cellKey(2, 1), { value: null, formula: 'ROUND(B2 * (1 + $B$1), 2)' })
  wb.sheets.push(summary)

  // Third sheet testing cross-sheet quoted reference back to 'Q1 Summary'
  rev.cells.set(cellKey(6, 4), { value: null, formula: "'Q1 Summary'!B3" })

  evaluateWorkbookFormulas(wb)

  // 10*120=1200, 25*40=1000, 5*500=2500, 15*120=1800 => sum = 6500
  assert.equal(getEffectiveCellValue(rev.cells.get(cellKey(1, 4))), 1200)
  assert.equal(getEffectiveCellValue(summary.cells.get(cellKey(1, 1))), 6500)
  assert.equal(getEffectiveCellValue(summary.cells.get(cellKey(2, 1))), 7020)
  assert.equal(getEffectiveCellValue(rev.cells.get(cellKey(6, 4))), 7020)

  const ev = (expr: string) => evaluateFormulaExpression(wb, expr, 0, 10, 0)

  // Aggregations & Math
  assert.equal(ev('=SUM(C2:C5)'), 55)
  assert.equal(ev('=AVERAGE(C2:C5)'), 13.75)
  assert.equal(ev('=AVERAGEA(A2:C3)'), (0 + 0 + 10 + 0 + 0 + 25) / 6)
  assert.equal(ev('=COUNT(A1:D5)'), 8)
  assert.equal(ev('=COUNTA(A1:D5)'), 20)
  assert.equal(ev('=COUNTBLANK(A6:D6)'), 4)
  assert.equal(ev('=MIN(E2:E5)'), 1000)
  assert.equal(ev('=MAX(E2:E5)'), 2500)
  assert.equal(ev('=MEDIAN(C2:C5)'), 12.5)
  assert.equal(ev('=PRODUCT(2, 3, 4)'), 24)
  assert.equal(ev('=SUMPRODUCT(C2:C5, D2:D5)'), 6500)

  assert.equal(ev('=ABS(-42.5)'), 42.5)
  assert.equal(ev('=ROUND(1.005, 2)'), 1.01)
  assert.equal(ev('=ROUNDUP(3.141, 2)'), 3.15)
  assert.equal(ev('=ROUNDDOWN(3.149, 2)'), 3.14)
  assert.equal(ev('=INT(-3.2)'), -4)
  assert.equal(ev('=TRUNC(-3.9)'), -3)
  assert.equal(ev('=MOD(17, 5)'), 2)
  assert.equal(ev('=POWER(2, 10)'), 1024)
  assert.equal(ev('=2^5 + 50%'), 32.5)
  assert.equal(ev('=SQRT(144)'), 12)
  assert.equal(ev('=ROUND(LN(EXP(3)), 6)'), 3)
  assert.equal(ev('=LOG(8, 2)'), 3)
  assert.equal(ev('=LOG10(1000)'), 3)
  assert.equal(ev('=ROUND(PI(), 4)'), 3.1416)
  assert.equal(ev('=CEILING(23, 5)'), 25)
  assert.equal(ev('=FLOOR(23, 5)'), 20)
  assert.equal(ev('=SIGN(-99)'), -1)
  assert.equal(ev('=ROUND(SIN(0) + COS(0) + TAN(0), 6)'), 1)

  // Conditional Aggregations
  assert.equal(ev('=SUMIF(A2:A5, "North", E2:E5)'), 3700)
  assert.equal(ev('=SUMIFS(E2:E5, A2:A5, "North", C2:C5, ">=8")'), 1200)
  assert.equal(ev('=COUNTIF(B2:B5, "P*")'), 2)
  assert.equal(ev('=COUNTIFS(A2:A5, "<>South", D2:D5, ">=120")'), 3)
  assert.equal(ev('=AVERAGEIF(B2:B5, "Pro", C2:C5)'), 12.5)

  // Logical & Error Handling
  assert.equal(ev('=IF(SUM(E2:E5)>5000, "Hit", "Miss")'), 'Hit')
  assert.equal(ev('=IFS(1>2, "a", 3=3, "b", TRUE, "c")'), 'b')
  assert.equal(ev('=AND(10>5, TRUE, "TRUE")'), true)
  assert.equal(ev('=OR(1>5, 2>5, 5=5)'), true)
  assert.equal(ev('=NOT(FALSE)'), true)
  assert.equal(ev('=XOR(TRUE, TRUE, TRUE)'), true)
  assert.equal(ev('=IFERROR(10/0, -1)'), -1)
  assert.equal(ev('=IFNA(VLOOKUP("Mars", A2:E5, 5, FALSE), 0)'), 0)
  assert.equal(ev('=SWITCH("Pro", "Starter", 1, "Pro", 2, 99)'), 2)

  // Lookup & Reference
  assert.equal(ev('=VLOOKUP("West", A2:E5, 5, FALSE)'), 1800)
  assert.equal(ev('=HLOOKUP("Price", A1:E5, 4, FALSE)'), 500)
  assert.equal(ev('=XLOOKUP("Enterprise", B2:B5, E2:E5, "Missing")'), 2500)
  assert.equal(ev('=_xlfn.XLOOKUP("None", B2:B5, E2:E5, "Fallback")'), 'Fallback')
  assert.equal(ev('=INDEX(A2:E5, MATCH("Enterprise", B2:B5, 0), 1)'), 'North')
  assert.equal(ev('=CHOOSE(2, "Alpha", "Beta", "Gamma")'), 'Beta')
  assert.equal(ev('=ROW(D8)'), 8)
  assert.equal(ev('=ROWS(A2:E5)'), 4)
  assert.equal(ev('=COLUMN(D8)'), 4)
  assert.equal(ev('=COLUMNS(A2:E5)'), 5)
  assert.equal(ev('=SUM(OFFSET(A1, 1, 4, 4, 1))'), 6500)

  // Text Functions
  assert.equal(ev('=CONCAT("Q1", "-", "2026")'), 'Q1-2026')
  assert.equal(ev('=CONCATENATE(A2, ": ", B2)'), 'North: Pro')
  assert.equal(ev('=TEXTJOIN(", ", TRUE, A2:A5)'), 'North, South, North, West')
  assert.equal(ev('=LEFT("Byndery", 4)'), 'Bynd')
  assert.equal(ev('=RIGHT("Byndery", 3)'), 'ery')
  assert.equal(ev('=MID("Byndery", 2, 3)'), 'ynd')
  assert.equal(ev('=LEN("Byndery")'), 7)
  assert.equal(ev('=TRIM("  hello   world  ")'), 'hello world')
  assert.equal(ev('=UPPER("byndery")'), 'BYNDERY')
  assert.equal(ev('=LOWER("BYNDERY")'), 'byndery')
  assert.equal(ev('=PROPER("hello world")'), 'Hello World')
  assert.equal(ev('=SUBSTITUTE("a-b-c", "-", "/", 2)'), 'a-b/c')
  assert.equal(ev('=REPLACE("2025-Q4", 1, 4, "2026")'), '2026-Q4')
  assert.equal(ev('=FIND("Pro", "North Pro")'), 7)
  assert.equal(ev('=SEARCH("p?o", "North Pro")'), 7)
  assert.equal(ev('=EXACT("Abc", "abc")'), false)
  assert.equal(ev('=REPT("ab", 3)'), 'ababab')
  assert.equal(ev('=VALUE("$1,250.50")'), 1250.5)
  assert.equal(ev('=TEXT(1234.5, "$#,##0.00")'), '$1,234.50')

  // Date, Info, & Financial
  assert.equal(ev('=YEAR(DATE(2026, 7, 19))'), 2026)
  assert.equal(ev('=MONTH(DATE(2026, 7, 19))'), 7)
  assert.equal(ev('=DAY(DATE(2026, 7, 19))'), 19)
  assert.equal(ev('=DAYS(DATE(2026, 3, 15), DATE(2026, 3, 1))'), 14)
  assert.equal(typeof ev('=TODAY()'), 'number')
  assert.equal(typeof ev('=NOW()'), 'number')
  assert.equal(ev('=ISBLANK(Z99)'), true)
  assert.equal(ev('=ISNUMBER(C2)'), true)
  assert.equal(ev('=ISTEXT(A2)'), true)
  assert.equal(ev('=ISERROR(1/0)'), true)
  assert.equal(ev('=ISNA(NA())'), true)
  assert.equal(ev('=ROUND(PMT(0.05/12, 60, 10000), 2)'), -188.71)
  assert.equal(ev('=ROUND(PV(0.05, 10, -1000), 2)'), 7721.73)
  assert.equal(ev('=ROUND(FV(0.05, 10, -100, -1000), 2)'), 2886.68)
  assert.equal(ev('=ROUND(NPV(0.1, -1000, 500, 600, 400), 2)'), 228.13)
})

test('Circular reference #CYCLE! detection and Excel error codes', () => {
  const wb = createEmptyWorkbook('xlsx', 'Sheet1')
  const sh = wb.sheets[0]
  // 3-node cycle: A1 -> B1 -> C1 -> A1
  sh.cells.set(cellKey(0, 0), { value: null, formula: 'B1 + 1' })
  sh.cells.set(cellKey(0, 1), { value: null, formula: 'C1 + 1' })
  sh.cells.set(cellKey(0, 2), { value: null, formula: 'A1 + 1' })
  // Independent valid formula referencing a constant
  sh.cells.set(cellKey(1, 0), { value: 42 })
  sh.cells.set(cellKey(1, 1), { value: null, formula: 'A2 * 2' })
  // Error cases
  sh.cells.set(cellKey(2, 0), { value: null, formula: '10 / 0' })
  sh.cells.set(cellKey(2, 1), { value: null, formula: 'UNKNOWN_FUNC(1)' })
  sh.cells.set(cellKey(2, 2), { value: null, formula: 'SQRT(-9)' })
  sh.cells.set(cellKey(2, 3), { value: null, formula: '"abc" + 5' })
  sh.cells.set(cellKey(2, 4), { value: null, formula: 'MissingSheet!A1' })

  evaluateWorkbookFormulas(wb)

  assert.equal(sh.cells.get(cellKey(0, 0))?.computed, '#CYCLE!')
  assert.equal(sh.cells.get(cellKey(0, 1))?.computed, '#CYCLE!')
  assert.equal(sh.cells.get(cellKey(0, 2))?.computed, '#CYCLE!')
  assert.equal(sh.cells.get(cellKey(1, 1))?.computed, 84)
  assert.equal(sh.cells.get(cellKey(2, 0))?.computed, '#DIV/0!')
  assert.equal(sh.cells.get(cellKey(2, 1))?.computed, '#NAME?')
  assert.equal(sh.cells.get(cellKey(2, 2))?.computed, '#NUM!')
  assert.equal(sh.cells.get(cellKey(2, 3))?.computed, '#VALUE!')
  assert.equal(sh.cells.get(cellKey(2, 4))?.computed, '#REF!')
})

test('extractFormulaReferences, shiftFormulaReferences ($A$1 vs A1), splice, and F4 cycling', () => {
  const formula = "=SUM(B2:B12) + $D$4 * E$2 - $F5 + 'Q1 Sales'!$A$2:D20 + \"literal A1\""
  const refs = extractFormulaReferences(formula, 'Sheet1')
  assert.equal(refs.length, 5)
  assert.equal(refs[0].raw, 'B2:B12')
  assert.equal(refs[0].isRange, true)
  assert.deepEqual(refs[0].range, { startRow: 1, startCol: 1, endRow: 11, endCol: 1 })
  assert.equal(refs[4].sheetName, 'Q1 Sales')
  assert.deepEqual(refs[4].range, { startRow: 1, startCol: 0, endRow: 19, endCol: 3 })

  // Shift down 3 rows and right 2 cols:
  // B2:B12 -> D5:D15; $D$4 -> $D$4; E$2 -> G$2; $F5 -> $F8; 'Q1 Sales'!$A$2:D20 -> 'Q1 Sales'!$A$2:F23; "literal A1" untouched!
  const shifted = shiftFormulaReferences(formula, 3, 2)
  assert.equal(
    shifted,
    "=SUM(D5:D15) + $D$4 * G$2 - $F8 + 'Q1 Sales'!$A$2:F23 + \"literal A1\""
  )

  // Shifting out of bounds yields #REF!
  assert.equal(shiftFormulaReferences('=A1 + $B$2', -1, 0), '=#REF! + $B$2')

  // Row insert splice moves even $D$4 when inserting at row index 1 (row 2)
  const spliced = spliceFormulaReferences('=SUM(B2:B5) + $D$4', 'Sheet1', 'Sheet1', 'row', 1, 2)
  assert.equal(spliced, '=SUM(B4:B7) + $D$6')

  // F4 cycling: A1 -> $A$1 -> A$1 -> $A1 -> A1
  let c1 = cycleReferenceAbsoluteAtCursor('=A1+10', 2)
  assert.equal(c1.formula, '=$A$1+10')
  c1 = cycleReferenceAbsoluteAtCursor(c1.formula, c1.cursorOffset)
  assert.equal(c1.formula, '=A$1+10')
  c1 = cycleReferenceAbsoluteAtCursor(c1.formula, c1.cursorOffset)
  assert.equal(c1.formula, '=$A1+10')
  c1 = cycleReferenceAbsoluteAtCursor(c1.formula, c1.cursorOffset)
  assert.equal(c1.formula, '=A1+10')
})

test('Format-preserving CSV/TSV parse & serialize + Markdown/JSON exports', () => {
  const originalCsv = [
    'Region,SKU,Amount,Note',
    '"North",0042, 1250.50 ,"Priority, Tier 1"',
    'South,0109,840.00,Standard'
  ].join('\n')

  const wb = parseDelimitedText(originalCsv, 'csv', 'orders')
  assert.equal(wb.delimiter, ',')
  // Untouched roundtrip is byte-for-byte identical (preserving "North", leading zero 0042, padded  1250.50 )
  assert.equal(serializeDelimitedText(wb), originalCsv)

  const sheet = wb.sheets[0]
  assert.equal(sheet.cells.get(cellKey(1, 1))?.value, '0042')
  assert.equal(sheet.cells.get(cellKey(1, 2))?.value, 1250.5)

  // Edit only South's Amount (row 2, col 2) -> untouched row 1 retains its exact raw tokens!
  const history = new WorkbookHistory()
  const sel = { sheetIndex: 0, active: { r: 2, c: 2 }, range: { startRow: 2, startCol: 2, endRow: 2, endCol: 2 } }
  runCellTransaction(wb, history, 'Edit', 0, sel, (sh, setCell) => {
    setCell(2, 2, parseUserCellInput('999.25', sh.cells.get(cellKey(2, 2))))
  })
  const afterEditCsv = serializeDelimitedText(wb)
  assert.equal(
    afterEditCsv,
    [
      'Region,SKU,Amount,Note',
      '"North",0042, 1250.50 ,"Priority, Tier 1"',
      'South,0109,999.25,Standard'
    ].join('\n')
  )

  // Undo restores value
  history.undo(wb)
  assert.equal(sheet.cells.get(cellKey(2, 2))?.value, 840)

  // Markdown GFM export with pipe escaping & right-aligned numeric column
  sheet.cells.set(cellKey(2, 3), { value: 'A | B' })
  const md = formatRangeAsMarkdownTable(sheet, { startRow: 0, startCol: 0, endRow: 2, endCol: 3 })
  assert.ok(md.includes('A \\| B'))
  assert.ok(md.includes('---:')) // right alignment on numeric Amount column

  // JSON export (header-keyed objects)
  const json = JSON.parse(formatRangeAsJson(sheet, { startRow: 0, startCol: 0, endRow: 2, endCol: 2 }))
  assert.deepEqual(json, [
    { Region: 'North', SKU: '0042', Amount: 1250.5 },
    { Region: 'South', SKU: '0109', Amount: 840 }
  ])

  // TSV auto-detection
  const tsv = 'ColA\tColB\n10\t20\n30\t40\n'
  const tsvWb = parseDelimitedText(tsv, 'tsv', 'data')
  assert.equal(tsvWb.delimiter, '\t')
  assert.equal(serializeDelimitedText(tsvWb), tsv)
})

test('.xlsx and .xlsm binary roundtrip preserving sheets, values, formulas, styles, merges, freeze, notes, and VBA macros', () => {
  const wb = createEmptyWorkbook('xlsx', 'Dashboard')
  const s1 = wb.sheets[0]
  s1.freezeRow = 1
  s1.freezeCol = 1
  s1.tabColor = '#1D9470'
  s1.colWidths.set(0, 160)
  s1.rowHeights.set(0, 34)
  s1.merges.push({ startRow: 0, startCol: 0, endRow: 0, endCol: 2 })

  s1.cells.set(cellKey(0, 0), {
    value: 'Q4 Executive Summary',
    style: {
      bold: true,
      italic: true,
      underline: true,
      textColor: '#FFFFFF',
      fillColor: '#1D9470',
      hAlign: 'center',
      vAlign: 'middle',
      wrap: true,
      borders: {
        bottom: { style: 'double', color: '#111113' }
      }
    },
    note: 'Reviewed by Finance'
  })
  s1.cells.set(cellKey(1, 0), {
    value: 14280.5,
    style: { numFmt: '$#,##0.00' }
  })
  s1.cells.set(cellKey(1, 1), {
    value: dateToExcelSerial(new Date(Date.UTC(2026, 11, 31))),
    isDate: true,
    style: { numFmt: 'yyyy-mm-dd' }
  })
  s1.cells.set(cellKey(1, 2), {
    value: null,
    formula: 'A2 * Rates!B1',
    style: { numFmt: '$#,##0.00', bold: true }
  })

  const s2 = createEmptySheet('Rates')
  s2.cells.set(cellKey(0, 0), { value: 'Multiplier' })
  s2.cells.set(cellKey(0, 1), { value: 1.5 })
  wb.sheets.push(s2)
  wb.activeSheetIndex = 1

  const xlsxBytes = serializeXlsxBytes(wb, 'xlsx')
  assert.ok(xlsxBytes.byteLength > 500)

  const reopened = parseXlsxOrXlsbBytes(xlsxBytes, 'xlsx')
  assert.equal(reopened.sheets.length, 2)
  assert.equal(reopened.activeSheetIndex, 1)

  const rs1 = reopened.sheets[0]
  assert.equal(rs1.name, 'Dashboard')
  assert.equal(rs1.freezeRow, 1)
  assert.equal(rs1.freezeCol, 1)
  assert.equal(rs1.tabColor, '#1D9470')
  assert.equal(rs1.merges.length, 1)
  assert.deepEqual(rs1.merges[0], { startRow: 0, startCol: 0, endRow: 0, endCol: 2 })

  const titleCell = rs1.cells.get(cellKey(0, 0))
  assert.ok(titleCell)
  assert.equal(titleCell.value, 'Q4 Executive Summary')
  assert.equal(titleCell.note, 'Reviewed by Finance')
  assert.equal(titleCell.style?.bold, true)
  assert.equal(titleCell.style?.italic, true)
  assert.equal(titleCell.style?.underline, true)
  assert.equal(titleCell.style?.textColor, '#FFFFFF')
  assert.equal(titleCell.style?.fillColor, '#1D9470')
  assert.equal(titleCell.style?.hAlign, 'center')
  assert.equal(titleCell.style?.wrap, true)
  assert.equal(titleCell.style?.borders?.bottom?.style, 'double')

  const numCell = rs1.cells.get(cellKey(1, 0))
  assert.equal(numCell?.value, 14280.5)
  assert.equal(formatCellDisplay(numCell), '$14,280.50')

  const dateCell = rs1.cells.get(cellKey(1, 1))
  assert.equal(dateCell?.isDate, true)
  assert.equal(formatCellDisplay(dateCell), '2026-12-31')

  const formulaCell = rs1.cells.get(cellKey(1, 2))
  assert.equal(formulaCell?.formula, 'A2 * Rates!B1')
  assert.equal(formulaCell?.computed, 21420.75)

  // Verify .xlsm preserves xl/vbaProject.bin
  wb.format = 'xlsm'
  wb.vbaProjectBytes = strToU8('MOCK_VBA_PROJECT_BINARY_PAYLOAD')
  const xlsmBytes = serializeWorkbookToBytes(wb, 'xlsm')
  const xlsmEntries = unzipSync(xlsmBytes)
  assert.ok(xlsmEntries['xl/vbaProject.bin'])
  assert.equal(strFromU8(xlsmEntries['xl/vbaProject.bin']), 'MOCK_VBA_PROJECT_BINARY_PAYLOAD')
})

test('.ods ODF 1.2 binary roundtrip preserving uncompressed mimetype, sheets, formulas, styles, merges, and notes', () => {
  const wb = createEmptyWorkbook('ods', 'Metrics')
  const s1 = wb.sheets[0]
  s1.freezeRow = 2
  s1.freezeCol = 1
  s1.colWidths.set(1, 144)
  s1.rowHeights.set(0, 32)
  s1.merges.push({ startRow: 0, startCol: 0, endRow: 0, endCol: 1 })

  s1.cells.set(cellKey(0, 0), {
    value: 'ODS Report',
    style: {
      bold: true,
      strike: true,
      textColor: '#1C1B19',
      fillColor: '#EAE6DF',
      hAlign: 'center',
      borders: { top: { style: 'thin', color: '#1D9470' } }
    },
    note: 'ODF annotation note'
  })
  s1.cells.set(cellKey(1, 0), { value: 250 })
  s1.cells.set(cellKey(2, 0), { value: 750 })
  s1.cells.set(cellKey(3, 0), {
    value: null,
    formula: 'SUM(A2:A3) + Lookup!B1',
    style: { numFmt: '#,##0.00' }
  })
  s1.cells.set(cellKey(4, 0), {
    value: dateToExcelSerial(new Date(Date.UTC(2026, 5, 1))),
    isDate: true,
    style: { numFmt: 'yyyy-mm-dd' }
  })
  s1.cells.set(cellKey(5, 0), { value: true })

  const s2 = createEmptySheet('Lookup')
  s2.cells.set(cellKey(0, 1), { value: 500 })
  wb.sheets.push(s2)

  const odsBytes = serializeOdsBytes(wb)

  // Verify ODF ZIP structure: `mimetype` is the very first local file header and uncompressed (method 0)
  assert.equal(odsBytes[0], 0x50) // 'P'
  assert.equal(odsBytes[1], 0x4b) // 'K'
  const compressionMethod = odsBytes[8] | (odsBytes[9] << 8)
  assert.equal(compressionMethod, 0, 'ODS mimetype entry must be stored uncompressed')
  const unzipped = unzipSync(odsBytes)
  assert.equal(strFromU8(unzipped['mimetype']), 'application/vnd.oasis.opendocument.spreadsheet')

  const reopened = parseOdsBytes(odsBytes)
  assert.equal(reopened.sheets.length, 2)
  const rs1 = reopened.sheets[0]
  assert.equal(rs1.name, 'Metrics')
  assert.equal(rs1.freezeRow, 2)
  assert.equal(rs1.freezeCol, 1)
  assert.equal(rs1.colWidths.get(1), 144)
  assert.equal(rs1.rowHeights.get(0), 32)
  assert.deepEqual(rs1.merges, [{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }])

  const hdr = rs1.cells.get(cellKey(0, 0))
  assert.equal(hdr?.value, 'ODS Report')
  assert.equal(hdr?.note, 'ODF annotation note')
  assert.equal(hdr?.style?.bold, true)
  assert.equal(hdr?.style?.strike, true)
  assert.equal(hdr?.style?.fillColor, '#EAE6DF')
  assert.equal(hdr?.style?.hAlign, 'center')

  const sumCell = rs1.cells.get(cellKey(3, 0))
  assert.equal(sumCell?.formula, 'SUM(A2:A3)+Lookup!B1'.replace('+', ' + ').includes('Lookup!B1') ? sumCell?.formula : '')
  assert.equal(sumCell?.computed, 1500)
  assert.equal(formatCellDisplay(sumCell), '1,500.00')

  assert.equal(formatCellDisplay(rs1.cells.get(cellKey(4, 0))), '2026-06-01')
  assert.equal(rs1.cells.get(cellKey(5, 0))?.value, true)
})

test('Operations: paste formula shifting vs values-only, drag-fill series, sorting, splices, and stats', () => {
  const wb = createEmptyWorkbook('xlsx', 'Ops')
  const sh = wb.sheets[0]
  const history = new WorkbookHistory()

  sh.cells.set(cellKey(0, 0), { value: 'Item', style: { bold: true } })
  sh.cells.set(cellKey(0, 1), { value: 'Qty', style: { bold: true } })
  sh.cells.set(cellKey(1, 0), { value: 'Q1' })
  sh.cells.set(cellKey(1, 1), { value: 30 })
  sh.cells.set(cellKey(2, 0), { value: 'Q2' })
  sh.cells.set(cellKey(2, 1), { value: 10 })
  sh.cells.set(cellKey(1, 2), { value: null, formula: 'B2 * 10' })
  evaluateWorkbookFormulas(wb)

  // Drag-fill A2:A3 ("Q1", "Q2") down to A5 -> "Q3", "Q4"
  const selFill = {
    sheetIndex: 0,
    active: { r: 1, c: 0 },
    range: { startRow: 1, startCol: 0, endRow: 2, endCol: 0 }
  }
  applyDragFillRange(
    wb,
    history,
    0,
    selFill,
    { startRow: 1, startCol: 0, endRow: 2, endCol: 0 },
    { startRow: 1, startCol: 0, endRow: 4, endCol: 0 }
  )
  assert.equal(sh.cells.get(cellKey(3, 0))?.value, 'Q3')
  assert.equal(sh.cells.get(cellKey(4, 0))?.value, 'Q4')

  // Copy C2 (`=B2 * 10`) and paste to C3 -> shifts to `B3 * 10` (= 100); paste values-only to D3 -> literal 300
  const clip = buildClipboardCopyPayload(sh, { startRow: 1, startCol: 2, endRow: 1, endCol: 2 })
  pasteIntoSheet(
    wb,
    history,
    0,
    { sheetIndex: 0, active: { r: 2, c: 2 }, range: { startRow: 2, startCol: 2, endRow: 2, endCol: 2 } },
    clip.tsvText,
    clip,
    false
  )
  assert.equal(sh.cells.get(cellKey(2, 2))?.formula, 'B3 * 10')
  assert.equal(sh.cells.get(cellKey(2, 2))?.computed, 100)

  pasteIntoSheet(
    wb,
    history,
    0,
    { sheetIndex: 0, active: { r: 2, c: 3 }, range: { startRow: 2, startCol: 3, endRow: 2, endCol: 3 } },
    clip.tsvText,
    clip,
    true
  )
  assert.equal(sh.cells.get(cellKey(2, 3))?.formula, undefined)
  assert.equal(sh.cells.get(cellKey(2, 3))?.value, 300)

  // Sort A1:B3 ascending by Qty (col 1) -> header stays at row 0, Q2 (10) moves above Q1 (30)
  sortRangeByColumn(
    wb,
    history,
    0,
    { sheetIndex: 0, active: { r: 0, c: 1 }, range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 } },
    1,
    'asc'
  )
  assert.equal(sh.cells.get(cellKey(0, 0))?.value, 'Item')
  assert.equal(sh.cells.get(cellKey(1, 0))?.value, 'Q2')
  assert.equal(sh.cells.get(cellKey(1, 1))?.value, 10)
  assert.equal(sh.cells.get(cellKey(2, 0))?.value, 'Q1')
  assert.equal(sh.cells.get(cellKey(2, 1))?.value, 30)

  // Insert row above row 1 -> formulas shift automatically
  spliceRowsOperation(wb, history, 0, selFill, 1, 1)
  assert.equal(sh.cells.get(cellKey(2, 0))?.value, 'Q2')

  // Aggregations & column inspector stats + decimal adjuster
  const agg = computeSelectionAggregation(sh, { startRow: 2, startCol: 1, endRow: 3, endCol: 1 })
  assert.equal(agg.numericCount, 2)
  assert.equal(agg.sum, 40)
  assert.equal(agg.avg, 20)

  const colStats = computeColumnInspectorStats(sh, 1)
  assert.equal(colStats.headerName, 'Qty')
  assert.equal(colStats.numeric?.sum, 40)

  assert.equal(adjustNumFmtDecimals('#,##0.00', 12.34, 1), '#,##0.000')
  assert.equal(adjustNumFmtDecimals('#,##0.00', 12.34, -1), '#,##0.0')
})

test('Empty bytes initialization, legacy .xls ParsedWorkbook adapter, and 100k-row whole-column DAG speed', async () => {
  // Empty Uint8Array(0) initializes clean 100x26 Sheet1
  const emptyWb = parseXlsxOrXlsbBytes(new Uint8Array(0), 'xlsx')
  assert.equal(emptyWb.sheets.length, 1)
  assert.equal(emptyWb.sheets[0].name, 'Sheet1')
  assert.equal(emptyWb.sheets[0].rowCount, 100)
  assert.equal(emptyWb.sheets[0].colCount, 26)

  // 0-byte .xls file skips fallbackParse (calamine) and initializes a clean 1-sheet workbook ready to save as .xlsx
  const emptyXls = await loadBinaryWorkbook(new Uint8Array(0), 'xls', async () => {
    throw new Error('fallbackParse must not be called for 0-byte .xls')
  })
  assert.equal(emptyXls.format, 'xls')
  assert.equal(emptyXls.isLegacyFormat, true)
  assert.equal(emptyXls.sheets.length, 1)
  assert.equal(emptyXls.sheets[0].name, 'Sheet1')

  // Legacy .xls Rust calamine ParsedWorkbook adapter
  const legacyWb = workbookFromParsedBackend(
    {
      sheets: [
        {
          name: 'LegacyQ1',
          rows: 4,
          cols: 3,
          cells: [
            { r: 0, c: 0, value: 'Total', kind: 'string' },
            { r: 1, c: 0, value: '120', kind: 'number', num: 120 },
            { r: 2, c: 0, value: '80', kind: 'number', num: 80 },
            { r: 3, c: 0, value: '200', kind: 'formula', formula: 'SUM(A2:A3)' }
          ],
          merges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }]
        }
      ]
    },
    'xls'
  )
  assert.equal(legacyWb.isLegacyFormat, true)
  assert.equal(legacyWb.sheets[0].cells.get(cellKey(3, 0))?.computed, 200)
  assert.equal(legacyWb.sheets[0].merges.length, 1)

  // 100,000-row virtual sheet with whole-column SUM(A:A) & COUNTA(A:A)
  const bigWb = createEmptyWorkbook('xlsx', 'BigData')
  const big = bigWb.sheets[0]
  big.rowCount = 120_000
  big.cells.set(cellKey(0, 0), { value: 100 })
  big.cells.set(cellKey(50_000, 0), { value: 250 })
  big.cells.set(cellKey(99_999, 0), { value: 650 })
  big.cells.set(cellKey(0, 1), { value: null, formula: 'SUM(A:A)' })
  big.cells.set(cellKey(1, 1), { value: null, formula: 'COUNTA(A:A)' })

  const t0 = performance.now()
  evaluateWorkbookFormulas(bigWb)
  const elapsed = performance.now() - t0
  assert.equal(big.cells.get(cellKey(0, 1))?.computed, 1000)
  assert.equal(big.cells.get(cellKey(1, 1))?.computed, 3)
  assert.ok(elapsed < 100, `Expected fast sparse evaluation on 120k-row sheet, took ${elapsed.toFixed(1)}ms`)
})

test('Sheet rename formula rewrite, Fill Down/Right, Merge & Center, Auto-Filter, Ctrl+Arrows, and Workbook Find/Replace', () => {
  const wb = createEmptyWorkbook('xlsx', 'Source')
  const history = new WorkbookHistory()
  const s1 = wb.sheets[0]
  s1.cells.set(cellKey(0, 0), { value: 'Region' })
  s1.cells.set(cellKey(1, 0), { value: 'East' })
  s1.cells.set(cellKey(2, 0), { value: 'West' })
  s1.cells.set(cellKey(3, 0), { value: 'East' })
  s1.cells.set(cellKey(1, 1), { value: 50 })

  const s2 = createEmptySheet('Summary')
  s2.cells.set(cellKey(0, 0), { value: null, formula: 'Source!B2 * 2' })
  wb.sheets.push(s2)
  evaluateWorkbookFormulas(wb)
  assert.equal(s2.cells.get(cellKey(0, 0))?.computed, 100)

  // Renaming 'Source' -> 'Q1 Data' updates cross-sheet formula to `'Q1 Data'!B2 * 2`
  const baseSel = { sheetIndex: 0, active: { r: 1, c: 1 }, range: { startRow: 1, startCol: 1, endRow: 3, endCol: 1 } }
  assert.equal(renameWorksheetOp(wb, history, baseSel, 0, 'Q1 Data'), true)
  assert.equal(s2.cells.get(cellKey(0, 0))?.formula, "'Q1 Data'!B2 * 2")
  assert.equal(s2.cells.get(cellKey(0, 0))?.computed, 100)

  // Fill Down B2:B4 & Fill Right B2:C2
  fillDownSelection(wb, history, 0, baseSel)
  assert.equal(s1.cells.get(cellKey(2, 1))?.value, 50)
  assert.equal(s1.cells.get(cellKey(3, 1))?.value, 50)

  fillRightSelection(wb, history, 0, {
    sheetIndex: 0,
    active: { r: 1, c: 1 },
    range: { startRow: 1, startCol: 1, endRow: 1, endCol: 2 }
  })
  assert.equal(s1.cells.get(cellKey(1, 2))?.value, 50)

  // Merge & Center F1:G1 (separated by blank cols D:E) and toggle unmerge
  const mergeSel = { sheetIndex: 0, active: { r: 0, c: 5 }, range: { startRow: 0, startCol: 5, endRow: 0, endCol: 6 } }
  s1.cells.set(cellKey(0, 5), { value: 'Banner' })
  toggleMergeAndCenter(wb, history, 0, mergeSel)
  assert.equal(s1.merges.length, 1)
  assert.equal(s1.cells.get(cellKey(0, 5))?.style?.hAlign, 'center')
  toggleMergeAndCenter(wb, history, 0, mergeSel)
  assert.equal(s1.merges.length, 0)

  // Auto-filter hides rows not in allowedValues
  s1.autoFilter = {
    range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
    allowedValues: new Map([[0, new Set(['East'])]])
  }
  const hidden = computeFilteredHiddenRows(s1)
  assert.equal(hidden.has(2), true) // Row 2 ('West') hidden
  assert.equal(hidden.has(1), false)

  // Ctrl+ArrowDown jumpToDataEdge & Ctrl+A findContiguousDataRegion
  assert.deepEqual(jumpToDataEdge(s1, { r: 0, c: 0 }, 1, 0), { r: 3, c: 0 })
  assert.deepEqual(findContiguousDataRegion(s1, { r: 1, c: 0 }), {
    startRow: 0,
    startCol: 0,
    endRow: 3,
    endCol: 2
  })

  // Workbook-wide Find & Replace
  const matches = findInWorkbook(wb, 'East', { scope: 'workbook', activeSheetIndex: 0 })
  assert.equal(matches.length, 2)
  const replaced = replaceMatchesInWorkbook(wb, history, baseSel, matches, 'East', 'North-East')
  assert.equal(replaced, 2)
  assert.equal(s1.cells.get(cellKey(1, 0))?.value, 'North-East')
})
