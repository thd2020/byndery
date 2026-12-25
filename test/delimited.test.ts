import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  adjustNumFmtDecimals,
  computeColumnInspectorStats,
  computeSelectionAggregation,
  formatCellDisplay,
  formatRangeAsJson,
  formatRangeAsMarkdownTable
} from '../src/renderer/src/editor/modes/delimited/format.ts'
import {
  clearDelimitedRawTokens,
  detectDelimitedDialect,
  parseDelimitedText,
  serializeDelimitedText
} from '../src/renderer/src/editor/modes/delimited/io.ts'
import {
  WorkbookHistory,
  applyDragFillRange,
  buildClipboardCopyPayload,
  computeFilteredHiddenRows,
  fillDownSelection,
  fillRightSelection,
  findInWorkbook,
  parseUserCellInput,
  pasteIntoSheet,
  replaceMatchesInWorkbook,
  runCellTransaction,
  sortRangeByColumn,
  spliceColsOperation,
  spliceRowsOperation
} from '../src/renderer/src/editor/modes/delimited/operations.ts'
import {
  cellKey,
  colIndexToLetter,
  colLetterToIndex,
  formatRangeA1,
  parseRangeOrCellA1
} from '../src/renderer/src/editor/modes/delimited/types.ts'

test('A1 coordinates and range parsing', () => {
  assert.equal(colIndexToLetter(0), 'A')
  assert.equal(colIndexToLetter(25), 'Z')
  assert.equal(colIndexToLetter(26), 'AA')
  assert.equal(colLetterToIndex('AA'), 26)

  const parsed = parseRangeOrCellA1('Sheet1!$B$2:D10')
  assert.ok(parsed)
  assert.equal(parsed.sheetName, 'Sheet1')
  assert.deepEqual(parsed.range, { startRow: 1, startCol: 1, endRow: 9, endCol: 3 })
  assert.equal(formatRangeA1(parsed.range), 'B2:D10')
})

test('CSV format-preserving round-trip keeps untouched rawToken verbatim', () => {
  const original =
    'id,code,name,note\n' +
    '1,"0042","Widget, ""Pro""","spaced  text"\n' +
    '2,"0007",Beta,plain\n'

  const model = parseDelimitedText(original, 'csv', 'items')
  assert.equal(model.delimiter, ',')
  assert.equal(model.delimitedTrailingNewline, true)

  // Unmodified round-trip must be byte-for-byte identical
  assert.equal(serializeDelimitedText(model), original)

  // Leading-zero quoted token stays string "0042"
  const sheet = model.sheets[0]
  assert.equal(sheet.cells.get(cellKey(1, 1))?.value, '0042')
  assert.equal(sheet.cells.get(cellKey(1, 1))?.rawToken, '"0042"')

  // Editing ONE cell only rewrites that cell; every other cell keeps rawToken!
  const history = new WorkbookHistory()
  const sel = {
    sheetIndex: 0,
    active: { r: 2, c: 2 },
    range: { startRow: 2, startCol: 2, endRow: 2, endCol: 2 }
  }
  runCellTransaction(model, history, 'Edit cell', 0, sel, (_sheet, setCell) => {
    setCell(2, 2, parseUserCellInput('Beta, v2'))
  })

  const edited = serializeDelimitedText(model)
  assert.equal(
    edited,
    'id,code,name,note\n' +
      '1,"0042","Widget, ""Pro""","spaced  text"\n' +
      '2,"0007","Beta, v2",plain\n'
  )

  // Undo restores exact original text byte-for-byte
  history.undo(model)
  assert.equal(serializeDelimitedText(model), original)

  // Redo re-applies edit
  history.redo(model)
  assert.equal(serializeDelimitedText(model), edited)
})

test('detectDelimitedDialect handles TSV, PSV, semicolon CSV, and single quotes', () => {
  assert.equal(detectDelimitedDialect('a\tb\tc\n1\t2\t3\n', 'tsv').delimiter, '\t')
  assert.equal(detectDelimitedDialect('a|b|c\n1|2|3\n', 'psv').delimiter, '|')
  assert.equal(detectDelimitedDialect('a;b;c\n1;2;3\n', 'csv').delimiter, ';')
  assert.equal(detectDelimitedDialect("'a','b'\n'1','2'\n", 'csv').quoteChar, "'")

  const tsv = 'col1\tcol2\nalpha\t10\nbeta\t20'
  const model = parseDelimitedText(tsv, 'tsv', 'data')
  assert.equal(model.delimiter, '\t')
  assert.equal(model.delimitedTrailingNewline, false)
  assert.equal(serializeDelimitedText(model), tsv)

  // Clearing raw tokens re-serializes cleanly
  clearDelimitedRawTokens(model.sheets[0])
  assert.equal(serializeDelimitedText(model), 'col1\tcol2\nalpha\t10\nbeta\t20')
})

test('sort, auto-filter, drag-fill, fill down/right, and row/col splice work with undo/redo', () => {
  const csv = 'Item,Qty\nOrange,5\nApple,12\nBanana,2\n'
  const model = parseDelimitedText(csv, 'csv', 'stock')
  const sheet = model.sheets[0]
  const history = new WorkbookHistory()
  const sel = {
    sheetIndex: 0,
    active: { r: 1, c: 0 },
    range: { startRow: 1, startCol: 0, endRow: 3, endCol: 1 }
  }

  // Sort ascending by Item (col 0)
  sortRangeByColumn(model, history, 0, sel, 0, 'asc')
  assert.equal(sheet.cells.get(cellKey(1, 0))?.value, 'Apple')
  assert.equal(sheet.cells.get(cellKey(2, 0))?.value, 'Banana')
  assert.equal(sheet.cells.get(cellKey(3, 0))?.value, 'Orange')

  // Auto-filter hides non-matching rows
  sheet.autoFilter = {
    range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
    allowedValues: new Map([[0, new Set(['Apple', 'Orange'])]])
  }
  const hidden = computeFilteredHiddenRows(sheet)
  assert.equal(hidden.has(2), true) // Banana hidden
  assert.equal(hidden.has(1), false)
  assert.equal(hidden.has(3), false)

  // Undo restores original row order (note: undo clones sheetsBefore so re-fetch sheet ref)
  history.undo(model)
  assert.equal(model.sheets[0].cells.get(cellKey(1, 0))?.value, 'Orange')

  // Drag-fill linear numeric sequence (1, 2 -> 3, 4)
  const seqModel = parseDelimitedText('n\n1\n2\n', 'csv', 'seq')
  const seqHist = new WorkbookHistory()
  applyDragFillRange(
    seqModel,
    seqHist,
    0,
    { sheetIndex: 0, active: { r: 1, c: 0 }, range: { startRow: 1, startCol: 0, endRow: 2, endCol: 0 } },
    { startRow: 1, startCol: 0, endRow: 2, endCol: 0 },
    { startRow: 1, startCol: 0, endRow: 4, endCol: 0 }
  )
  assert.equal(seqModel.sheets[0].cells.get(cellKey(3, 0))?.value, 3)
  assert.equal(seqModel.sheets[0].cells.get(cellKey(4, 0))?.value, 4)

  // Fill down & fill right
  fillDownSelection(seqModel, seqHist, 0, {
    sheetIndex: 0,
    active: { r: 1, c: 0 },
    range: { startRow: 1, startCol: 0, endRow: 3, endCol: 0 }
  })
  assert.equal(seqModel.sheets[0].cells.get(cellKey(3, 0))?.value, 1)

  fillRightSelection(seqModel, seqHist, 0, {
    sheetIndex: 0,
    active: { r: 1, c: 0 },
    range: { startRow: 1, startCol: 0, endRow: 1, endCol: 2 }
  })
  assert.equal(seqModel.sheets[0].cells.get(cellKey(1, 2))?.value, 1)

  // Insert rows / cols
  spliceRowsOperation(
    seqModel,
    seqHist,
    0,
    { sheetIndex: 0, active: { r: 1, c: 0 }, range: { startRow: 1, startCol: 0, endRow: 1, endCol: 0 } },
    1,
    1
  )
  assert.equal(seqModel.sheets[0].cells.get(cellKey(2, 0))?.value, 1)
  spliceColsOperation(
    seqModel,
    seqHist,
    0,
    { sheetIndex: 0, active: { r: 0, c: 0 }, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } },
    0,
    1
  )
  assert.equal(seqModel.sheets[0].cells.get(cellKey(0, 1))?.value, 'n')
})

test('find/replace, clipboard copy/paste, Markdown/JSON export, and column stats', () => {
  const csv = 'Region,Sales,Profit\nNorth,100,25\nSouth,200,50\nNorth,300,75\n'
  const model = parseDelimitedText(csv, 'csv', 'report')
  const sheet = model.sheets[0]
  const history = new WorkbookHistory()

  // Find & Replace
  const matches = findInWorkbook(model, 'North', { scope: 'sheet', activeSheetIndex: 0, matchCase: true })
  assert.equal(matches.length, 2)
  const replaced = replaceMatchesInWorkbook(
    model,
    history,
    { sheetIndex: 0, active: { r: 0, c: 0 }, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } },
    matches,
    'North',
    'EMEA',
    true
  )
  assert.equal(replaced, 2)
  assert.equal(sheet.cells.get(cellKey(1, 0))?.value, 'EMEA')
  assert.equal(sheet.cells.get(cellKey(3, 0))?.value, 'EMEA')

  // Selection aggregation
  const agg = computeSelectionAggregation(sheet, { startRow: 1, startCol: 1, endRow: 3, endCol: 1 })
  assert.equal(agg.nonEmptyCount, 3)
  assert.equal(agg.numericCount, 3)
  assert.equal(agg.sum, 600)
  assert.equal(agg.avg, 200)
  assert.equal(agg.min, 100)
  assert.equal(agg.max, 300)

  // Column inspector stats
  const stats = computeColumnInspectorStats(sheet, 1)
  assert.equal(stats.headerName, 'Sales')
  assert.equal(stats.nonEmptyCount, 3)
  assert.equal(stats.numeric?.count, 3)
  assert.equal(stats.numeric?.sum, 600)

  // Markdown GFM table & JSON export
  const fullRange = { startRow: 0, startCol: 0, endRow: 3, endCol: 2 }
  const md = formatRangeAsMarkdownTable(sheet, fullRange)
  assert.match(md, /\|\s*Region\s*\|\s*Sales\s*\|\s*Profit\s*\|/)
  assert.match(md, /\|\s*EMEA\s*\|\s*100\s*\|\s*25\s*\|/)

  const json = JSON.parse(formatRangeAsJson(sheet, fullRange)) as Array<Record<string, unknown>>
  assert.equal(json.length, 3)
  assert.equal(json[0].Region, 'EMEA')
  assert.equal(json[1].Sales, 200)

  // Clipboard round-trip
  const clip = buildClipboardCopyPayload(sheet, { startRow: 1, startCol: 0, endRow: 1, endCol: 2 })
  pasteIntoSheet(
    model,
    history,
    0,
    { sheetIndex: 0, active: { r: 4, c: 0 }, range: { startRow: 4, startCol: 0, endRow: 4, endCol: 0 } },
    clip.tsvText,
    clip,
    false
  )
  assert.equal(sheet.cells.get(cellKey(4, 0))?.value, 'EMEA')
  assert.equal(sheet.cells.get(cellKey(4, 1))?.value, 100)

  // Number formatting helpers
  assert.equal(adjustNumFmtDecimals('#,##0.00', 1234.5, 1), '#,##0.000')
  assert.equal(formatCellDisplay({ value: 1234.5, style: { numFmt: '#,##0.00' } }), '1,234.50')
})
