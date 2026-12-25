import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ansiToHtml, resolveCarriageReturns, stripAnsi } from '../src/renderer/src/editor/modes/notebook/ansi.ts'
import {
  addCell,
  buildNotebookAgentReference,
  changeCellType,
  clearAllOutputs,
  clearCellOutputs,
  deleteCell,
  detectNotebookLanguage,
  extractCellAttachments,
  extractNotebookOutline,
  findCellIndexForRawJsonLine,
  MD_ALLOWED_URI_RE,
  OUTPUT_ALLOWED_URI_RE,
  SVG_ALLOWED_URI_RE,
  moveCell,
  notebookKernelLabel,
  parseNotebookJson,
  readMimeString,
  resolveAttachmentDataUri,
  selectPreferredMime,
  serializeNotebookJson,
  splitNotebookLines,
  updateCellSource
} from '../src/renderer/src/editor/modes/notebook/model.ts'

test('ansiToHtml escapes HTML, renders 16/256/TrueColor SGR codes, and resolves tqdm carriage returns', () => {
  const escaped = ansiToHtml('\x1b[1;31m<script>alert(1)</script>\x1b[0m ok')
  assert.ok(!escaped.includes('<script>'), 'raw HTML tags in ANSI output must be escaped')
  assert.ok(escaped.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(escaped.includes('font-weight:600'))
  assert.ok(escaped.includes('color:#d9534f'))

  const trueColor = ansiToHtml('\x1b[38;2;12;34;56mhello\x1b[0m')
  assert.ok(trueColor.includes('color:rgb(12,34,56)'))

  const col256 = ansiToHtml('\x1b[38;5;196mred\x1b[0m')
  assert.ok(col256.includes('color:rgb(255,0,0)'))

  assert.equal(resolveCarriageReturns('10%\r50%\r100% done\nnext'), '100% done\nnext')
  assert.equal(stripAnsi('\x1b[32mPASS\x1b[0m'), 'PASS')
})

test('parseNotebookJson and serializeNotebookJson losslessly preserve unknown root/cell keys, attachments, cell IDs, indent, and outputs', () => {
  const raw = JSON.stringify(
    {
      cells: [
        {
          cell_type: 'markdown',
          id: 'intro-cell',
          metadata: { tags: ['intro'] },
          attachments: {
            'chart.png': { 'image/png': 'iVBORw0KGgo=' }
          },
          source: ['# Title\n', 'Some **bold** text']
        },
        {
          cell_type: 'code',
          execution_count: 7,
          id: 'code-1',
          metadata: { collapsed: false },
          outputs: [
            {
              output_type: 'stream',
              name: 'stdout',
              text: ['hello world\n']
            }
          ],
          source: ['x = 42\n', 'print(x)']
        }
      ],
      metadata: {
        kernelspec: { display_name: 'Python 3 (ipykernel)', language: 'python', name: 'python3' },
        custom_extension: { enabled: true }
      },
      nbformat: 4,
      nbformat_minor: 5,
      colab: { provenance: [] }
    },
    null,
    2
  ) + '\n'

  const parsed = parseNotebookJson(raw)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return

  assert.equal(parsed.doc.formatHints.indent, 2)
  assert.equal(parsed.doc.formatHints.trailingNewline, true)
  assert.equal(detectNotebookLanguage(parsed.doc), 'python')
  assert.equal(notebookKernelLabel(parsed.doc), 'Python 3 (ipykernel)')
  assert.equal(parsed.doc.cells.length, 2)
  assert.equal(parsed.doc.cells[0].id, 'intro-cell')
  assert.equal(parsed.doc.cells[1].execution_count, 7)

  const attachments = extractCellAttachments(parsed.doc.cells[0])
  assert.equal(attachments['chart.png']['image/png'], 'iVBORw0KGgo=')

  // Edit code cell source and round-trip serialize
  const updated = updateCellSource(parsed.doc, parsed.doc.cells[1].uid, 'x = 99\nprint(x)')
  const serialized = serializeNotebookJson(updated)
  assert.ok(serialized.endsWith('\n'))
  assert.ok(serialized.includes('  "cells": ['), '2-space indent convention must be preserved')

  const reparsed = JSON.parse(serialized)
  assert.deepEqual(reparsed.colab, { provenance: [] }, 'unknown top-level keys must survive round-trip')
  assert.deepEqual(reparsed.metadata.custom_extension, { enabled: true })
  assert.equal(reparsed.cells[0].id, 'intro-cell')
  assert.deepEqual(reparsed.cells[0].attachments, { 'chart.png': { 'image/png': 'iVBORw0KGgo=' } })
  assert.equal('outputs' in reparsed.cells[0], false, 'markdown cells must not gain outputs key')
  assert.deepEqual(reparsed.cells[1].source, ['x = 99\n', 'print(x)'])
  assert.equal(reparsed.cells[1].execution_count, 7)
  assert.equal(reparsed.cells[1].outputs.length, 1)
})

test('splitNotebookLines follows standard nbformat line-array rules', () => {
  assert.deepEqual(splitNotebookLines(''), [])
  assert.deepEqual(splitNotebookLines('single'), ['single'])
  assert.deepEqual(splitNotebookLines('a\nb'), ['a\n', 'b'])
  assert.deepEqual(splitNotebookLines('a\nb\n'), ['a\n', 'b\n'])
})

test('cell CRUD, reorder, type conversion, and output clearing maintain valid nbformat invariants', () => {
  const parsed = parseNotebookJson('')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return

  let doc = parsed.doc
  const c0 = doc.cells[0]
  doc = updateCellSource(doc, c0.uid, 'print(1)')
  const added = addCell(doc, 1, 'markdown', '# Section 1\nBody')
  doc = added.doc
  assert.equal(doc.cells.length, 2)
  assert.ok(added.cell.id && /^[a-zA-Z0-9-_]{1,64}$/.test(added.cell.id), 'nbformat 4.5 new cell must get valid id')

  // Move markdown cell to top
  doc = moveCell(doc, added.cell.uid, -1)
  assert.equal(doc.cells[0].uid, added.cell.uid)

  // Convert code cell -> raw -> code and verify outputs/execution_count handling
  doc = {
    ...doc,
    cells: doc.cells.map((c) =>
      c.uid === c0.uid
        ? { ...c, execution_count: 3, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }] }
        : c
    )
  }
  doc = clearCellOutputs(doc, c0.uid)
  assert.deepEqual(doc.cells[1].outputs, [])
  assert.equal(doc.cells[1].execution_count, null)

  doc = changeCellType(doc, c0.uid, 'raw')
  assert.equal(doc.cells[1].cell_type, 'raw')
  assert.equal(doc.cells[1].outputs, undefined)

  doc = changeCellType(doc, c0.uid, 'code')
  assert.equal(doc.cells[1].cell_type, 'code')
  assert.deepEqual(doc.cells[1].outputs, [])

  doc = clearAllOutputs(doc)
  assert.deepEqual(doc.cells[1].outputs, [])

  doc = deleteCell(doc, added.cell.uid)
  assert.equal(doc.cells.length, 1)
})

test('MIME selection, outline extraction, raw-JSON line mapping, and Ctrl+L agent references work cleanly', () => {
  assert.equal(selectPreferredMime({ 'text/plain': 'x', 'image/png': 'abc', 'text/html': '<table></table>' }), 'image/png')
  assert.equal(selectPreferredMime({ 'text/plain': 'x', 'text/html': '<b>hi</b>' }), 'text/html')
  assert.equal(readMimeString({ 'text/plain': ['line1\n', 'line2'] }, 'text/plain'), 'line1\nline2')

  const sample = JSON.stringify(
    {
      cells: [
        { cell_type: 'markdown', metadata: {}, source: ['# Overview\n', '## Metrics\n', '```\n# not a heading\n```'] },
        { cell_type: 'code', execution_count: 1, metadata: {}, outputs: [], source: ['import pandas as pd\n', 'df.head()'] }
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    },
    null,
    2
  )
  const parsed = parseNotebookJson(sample)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return

  const outline = extractNotebookOutline(parsed.doc)
  const headings = outline.filter((o) => o.kind === 'heading')
  assert.equal(headings.length, 2, 'headings inside fenced code blocks must be ignored')
  assert.equal(headings[0].label, 'Overview')
  assert.equal(headings[1].level, 2)
  assert.equal(outline.some((o) => o.cellType === 'code' && o.label.includes('import pandas')), true)

  const secondCellLine = sample.split('\n').findIndex((l) => l.includes('"import pandas')) + 1
  assert.equal(findCellIndexForRawJsonLine(sample, secondCellLine), 1)

  assert.equal(buildNotebookAgentReference('notebooks\\eval.ipynb', 0), '@notebooks/eval.ipynb#cell-1')
  assert.equal(
    buildNotebookAgentReference('notebooks/eval.ipynb', 2, { startLine: 3, endLine: 7 }),
    '@notebooks/eval.ipynb#cell-3:L3-L7'
  )
})

test('parseNotebookJson rejects malformed JSON or missing cells array cleanly', () => {
  const badJson = parseNotebookJson('{ broken')
  assert.equal(badJson.ok, false)

  const missingCells = parseNotebookJson('{"nbformat": 4}')
  assert.equal(missingCells.ok, false)
})

test('MD_ALLOWED_URI_RE permits attachment: URIs while blocking XSS schemes, and resolveAttachmentDataUri resolves/sanitizes cleanly', () => {
  assert.equal(MD_ALLOWED_URI_RE.test('attachment:chart.png'), true)
  assert.equal(MD_ALLOWED_URI_RE.test('https://example.com/img.png'), true)
  assert.equal(MD_ALLOWED_URI_RE.test('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(MD_ALLOWED_URI_RE.test('javascript:alert(1)'), false)
  assert.equal(MD_ALLOWED_URI_RE.test('data:text/html,<script>alert(1)</script>'), false)

  // Output HTML sanitizer must NOT allow attachment: or javascript:
  assert.equal(OUTPUT_ALLOWED_URI_RE.test('attachment:chart.png'), false)
  assert.equal(OUTPUT_ALLOWED_URI_RE.test('javascript:alert(1)'), false)

  // SVG output sanitizer must preserve SVG attributes while blocking external & script URIs
  assert.equal(SVG_ALLOWED_URI_RE.test('00240120'), true)
  assert.equal(SVG_ALLOWED_URI_RE.test('url(#bg)'), true)
  assert.equal(SVG_ALLOWED_URI_RE.test('M1010L2020'), true)
  assert.equal(SVG_ALLOWED_URI_RE.test('javascript:alert(1)'), false)
  assert.equal(SVG_ALLOWED_URI_RE.test('https://evil.example/x.svg'), false)

  const parsed = parseNotebookJson(
    JSON.stringify({
      cells: [
        {
          cell_type: 'markdown',
          metadata: {},
          attachments: {
            'plot.png': { 'image/png': 'iVBORw0K\nGgo=' },
            'icon.svg': { 'image/svg+xml': '<svg><script>evil()</script><rect width="4" height="4"/></svg>' }
          },
          source: ['![plot](attachment:plot.png)\n![missing](attachment:nope.png)']
        }
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    })
  )
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  const cell = parsed.doc.cells[0]

  assert.equal(resolveAttachmentDataUri('plot.png', cell), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(resolveAttachmentDataUri('nope.png', cell), null)

  const svgUri = resolveAttachmentDataUri('icon.svg', cell, (s) =>
    s.replace(/<script[\s\S]*?<\/script>/gi, '')
  )
  assert.ok(svgUri && svgUri.startsWith('data:image/svg+xml;charset=utf-8,'))
  assert.ok(!decodeURIComponent(svgUri).includes('<script>'))
})
