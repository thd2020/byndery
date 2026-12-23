import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib'
import {
  displayedPageSizePt,
  effectivePageRotation,
  intrinsicToVisualPoint,
  intrinsicToVisualRect,
  mergeClientRectsOnLines,
  pdfRectToVisualNormalized,
  smoothInkSvgPath,
  visualToIntrinsicPoint,
  visualToIntrinsicRect
} from '../src/renderer/src/editor/modes/pdf/coords.ts'
import { PdfHistoryManager } from '../src/renderer/src/editor/modes/pdf/history.ts'
import {
  encodeRgbaPng,
  extractPagesToNewPdf,
  hasNonWinAnsiChars,
  serializePdfDocument
} from '../src/renderer/src/editor/modes/pdf/serializer.ts'
import {
  buildAgentReference,
  buildCitationSnippet,
  cleanPdfExtractedText,
  countPdfWords,
  findSearchMatchesInPageText,
  formatAnnotationsAsMarkdown,
  formatFullTextAsMarkdown,
  formatPageDimensionsLabel
} from '../src/renderer/src/editor/modes/pdf/text-utils.ts'
import type {
  PageRotation,
  PdfAnnotation,
  PdfPageDescriptor
} from '../src/renderer/src/editor/modes/pdf/types.ts'

async function buildSampleFormPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)

  const p1 = doc.addPage([595.28, 841.89]) // A4
  p1.drawText('Page 1 — Engineering Spec & Form', { x: 50, y: 780, size: 16, font })

  const p2 = doc.addPage([595.28, 841.89])
  p2.drawText('Page 2 — Removable Appendix', { x: 50, y: 780, size: 16, font })

  const p3 = doc.addPage([612, 792]) // Letter
  p3.drawText('Page 3 — Architecture Summary', { x: 50, y: 740, size: 16, font })

  const form = doc.getForm()
  const nameField = form.createTextField('engineer.name')
  nameField.setText('Unassigned')
  nameField.addToPage(p1, { x: 50, y: 700, width: 220, height: 24, font })

  const notesField = form.createTextField('engineer.notes')
  notesField.enableMultiline()
  notesField.setText('Initial draft')
  notesField.addToPage(p1, { x: 50, y: 620, width: 260, height: 60, font })

  const approvedBox = form.createCheckBox('review.approved')
  approvedBox.addToPage(p1, { x: 50, y: 580, width: 18, height: 18 })

  const deptDropdown = form.createDropdown('engineer.dept')
  deptDropdown.setOptions(['Process', 'Piping', 'Electrical', 'Instrumentation'])
  deptDropdown.select('Process')
  deptDropdown.addToPage(p1, { x: 50, y: 530, width: 180, height: 24, font })

  const priorityRadio = form.createRadioGroup('review.priority')
  priorityRadio.addOptionToPage('Standard', p1, { x: 50, y: 485, width: 18, height: 18 })
  priorityRadio.addOptionToPage('Critical', p1, { x: 110, y: 485, width: 18, height: 18 })
  priorityRadio.select('Standard')

  return new Uint8Array(await doc.save())
}

function makeTestStampPng(width = 32, height = 16): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const border = x < 2 || x >= width - 2 || y < 2 || y >= height - 2
      rgba[idx] = 29
      rgba[idx + 1] = 148
      rgba[idx + 2] = 112
      rgba[idx + 3] = border ? 240 : 60
    }
  }
  return encodeRgbaPng(width, height, rgba)
}

test('cleanPdfExtractedText joins end-of-line hyphenations while preserving compound hyphens and structure', () => {
  const raw = [
    'Modern terminal-first work- ',
    'spaces rely on virtual-',
    'ized page pipelines and high-',
    'performance incremental rendering for ﬁne-grained ﬂow.',
    '',
    '2.1 Key Requirements',
    '- Zero buffer detach-',
    '  ment when transferring to Web Workers',
    '- Lossless AcroForm serial\u00ad',
    '  ization on save'
  ].join('\n')

  const cleaned = cleanPdfExtractedText(raw)
  assert.ok(cleaned.includes('workspaces rely on virtualized page pipelines'), cleaned)
  assert.ok(cleaned.includes('high-performance incremental rendering'), cleaned)
  assert.ok(cleaned.includes('fine-grained flow.'), cleaned)
  assert.ok(cleaned.includes('\n\n2.1 Key Requirements\n- Zero buffer detachment'), cleaned)
  assert.ok(cleaned.includes('\n- Lossless AcroForm serialization on save'), cleaned)
})

test('cleanPdfExtractedText joins wrapped CJK prose without inserting artificial spaces', () => {
  const raw = '本规范规定了大型化工装置数字化交付的基\n础架构与数据校验要求。\n\n附录 A 列出了压力容器参数。'
  const cleaned = cleanPdfExtractedText(raw)
  assert.equal(
    cleaned,
    '本规范规定了大型化工装置数字化交付的基础架构与数据校验要求。\n\n附录 A 列出了压力容器参数。'
  )
  assert.ok(countPdfWords(cleaned) >= 30)
})

test('paper size formatter, agent references, and search indexer handle real PDF conventions', () => {
  assert.equal(formatPageDimensionsLabel(595.28, 841.89), 'A4 (210 × 297 mm)')
  assert.equal(formatPageDimensionsLabel(841.89, 595.28), 'A4 Landscape (297 × 210 mm)')
  assert.equal(formatPageDimensionsLabel(612, 792), 'Letter (8.5 × 11 in)')

  assert.equal(buildAgentReference('docs/spec.pdf', 4), '@docs/spec.pdf#p4')
  assert.equal(buildAgentReference('docs/spec.pdf', 4, 4), '@docs/spec.pdf#p4')
  assert.equal(buildAgentReference('Specs/P&ID Manual.pdf', 12, 15), '@"Specs/P&ID Manual.pdf"#p12-15')

  const cite = buildCitationSnippet('Spec.pdf', 9, 'Virtual-\nized canvas pipeline.')
  assert.equal(cite, '> Virtualized canvas pipeline.\n> — *Spec.pdf*, p. 9')

  const hits = findSearchMatchesInPageText(
    'Valve XV-101 feeds reactor R-201; check XV-101 bypass pressure.',
    'xv-101',
    3
  )
  assert.equal(hits.length, 2)
  assert.equal(hits[0].pageIndex, 3)
  assert.equal(hits[0].matchIndexOnPage, 0)
  assert.equal(hits[1].matchIndexOnPage, 1)
})

test('coordinate transforms round-trip accurately across 0, 90, 180, and 270 degree rotations', () => {
  const rotations: PageRotation[] = [0, 90, 180, 270]
  for (const rot of rotations) {
    const pt = visualToIntrinsicPoint(0.25, 0.4, rot)
    const back = intrinsicToVisualPoint(pt.x, pt.y, rot)
    assert.ok(Math.abs(back.x - 0.25) < 1e-9, `rot=${rot} point x`)
    assert.ok(Math.abs(back.y - 0.4) < 1e-9, `rot=${rot} point y`)

    const rect = { x: 0.15, y: 0.2, w: 0.35, h: 0.12 }
    const intr = visualToIntrinsicRect(rect, rot)
    const visBack = intrinsicToVisualRect(intr, rot)
    assert.ok(Math.abs(visBack.x - rect.x) < 1e-9, `rot=${rot} rect x`)
    assert.ok(Math.abs(visBack.y - rect.y) < 1e-9, `rot=${rot} rect y`)
    assert.ok(Math.abs(visBack.w - rect.w) < 1e-9, `rot=${rot} rect w`)
    assert.ok(Math.abs(visBack.h - rect.h) < 1e-9, `rot=${rot} rect h`)
  }

  const merged = mergeClientRectsOnLines([
    { left: 50, top: 100, width: 40, height: 14 },
    { left: 93, top: 100.5, width: 55, height: 14 },
    { left: 50, top: 122, width: 80, height: 14 }
  ])
  assert.equal(merged.length, 2)
  assert.equal(merged[0].left, 50)
  assert.equal(merged[0].width, 98)

  const visWidget = pdfRectToVisualNormalized(
    [50, 700, 250, 724],
    { x: 0, y: 0, width: 600, height: 800 },
    0
  )
  assert.ok(Math.abs(visWidget.x - 50 / 600) < 1e-6)
  assert.ok(Math.abs(visWidget.y - (800 - 724) / 800) < 1e-6)

  const svgD = smoothInkSvgPath([
    { x: 10, y: 20 },
    { x: 30, y: 40 },
    { x: 60, y: 25 }
  ])
  assert.ok(svgD.startsWith('M 10 20 Q 30 40 45 32.5 L 60 25'), svgD)
})

test('serializePdfDocument performs page reorder, deletion, rotation, blank insert, PDF merge, and AcroForm filling', async () => {
  const origBytes = await buildSampleFormPdf()
  const origCopyBefore = origBytes.slice()

  // Build an external 1-page PDF to merge in
  const extDoc = await PDFDocument.create()
  extDoc.addPage([500, 700]).drawText('External Merged Datasheet')
  const extBytes = new Uint8Array(await extDoc.save())

  // Reorder: [Page 3 (rotated 90 CW), Inserted Blank, External Merged Page, Page 1 (rotated 180)]; delete Page 2!
  const pages: PdfPageDescriptor[] = [
    {
      id: 'orig-2',
      source: 'original',
      sourcePageIndex: 2,
      widthPt: 612,
      heightPt: 792,
      baseRotation: 0,
      deltaRotation: 90
    },
    {
      id: 'blank-1',
      source: 'blank',
      sourcePageIndex: 0,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 0
    },
    {
      id: 'merge-1-p0',
      source: 'merged',
      sourcePageIndex: 0,
      mergedSourceId: 'ext-1',
      widthPt: 500,
      heightPt: 700,
      baseRotation: 0,
      deltaRotation: 270
    },
    {
      id: 'orig-0',
      source: 'original',
      sourcePageIndex: 0,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 180
    }
  ]

  assert.equal(effectivePageRotation(pages[0]), 90)
  assert.deepEqual(displayedPageSizePt(pages[0]), { widthPt: 792, heightPt: 612 })

  const outBytes = await serializePdfDocument({
    originalBytes: origBytes,
    pages,
    mergedSources: new Map([['ext-1', extBytes]]),
    annotations: [],
    formValues: {
      'engineer.name': 'Dr. Lin Wei',
      'engineer.notes': 'Verified NPSHa margin.\nReady for issue.',
      'review.approved': true,
      'engineer.dept': 'Instrumentation',
      'review.priority': '1' // PDF.js index-style buttonValue for 'Critical'
    }
  })

  // Input buffer must never be detached or mutated
  assert.deepEqual(origBytes, origCopyBefore)

  const header = new TextDecoder().decode(outBytes.subarray(0, 5))
  assert.equal(header, '%PDF-')

  const reloaded = await PDFDocument.load(outBytes)
  assert.equal(reloaded.getPageCount(), 4)
  assert.equal(reloaded.getPage(0).getRotation().angle, 90)
  assert.equal(reloaded.getPage(1).getRotation().angle, 0)
  assert.equal(reloaded.getPage(2).getRotation().angle, 270)
  assert.equal(reloaded.getPage(2).getWidth(), 500)
  assert.equal(reloaded.getPage(3).getRotation().angle, 180)

  const rForm = reloaded.getForm()
  assert.equal(rForm.getTextField('engineer.name').getText(), 'Dr. Lin Wei')
  assert.equal(
    rForm.getTextField('engineer.notes').getText(),
    'Verified NPSHa margin.\nReady for issue.'
  )
  assert.equal(rForm.getCheckBox('review.approved').isChecked(), true)
  assert.deepEqual(rForm.getDropdown('engineer.dept').getSelected(), ['Instrumentation'])
  assert.equal(rForm.getRadioGroup('review.priority').getSelected(), 'Critical')

  // Verify Flatten Form Fields export option
  const flattenedBytes = await serializePdfDocument({
    originalBytes: outBytes,
    pages: pages.map((p, idx) => ({
      ...p,
      source: 'original',
      sourcePageIndex: idx,
      baseRotation: effectivePageRotation(p),
      deltaRotation: 0
    })),
    annotations: [],
    flattenForms: true
  })
  const reloadedFlat = await PDFDocument.load(flattenedBytes)
  assert.equal(reloadedFlat.getForm().getFields().length, 0)
})

test('serializePdfDocument bakes highlights, underlines, strikeouts, ink, PNG stamps, sticky notes, and CJK FreeText without crashing', async () => {
  const origBytes = await buildSampleFormPdf()
  const stampPng = makeTestStampPng(40, 18)

  const pages: PdfPageDescriptor[] = [
    {
      id: 'orig-0',
      source: 'original',
      sourcePageIndex: 0,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 0
    },
    {
      id: 'orig-2',
      source: 'original',
      sourcePageIndex: 2,
      widthPt: 612,
      heightPt: 792,
      baseRotation: 0,
      deltaRotation: 90
    }
  ]

  assert.equal(hasNonWinAnsiChars('Standard WinAnsi 123!'), false)
  assert.equal(hasNonWinAnsiChars('中文工程批注 — CJK Safe'), true)

  const annotations: PdfAnnotation[] = [
    {
      id: 'hl-1',
      pageId: 'orig-0',
      kind: 'highlight',
      color: 'yellow',
      rects: [{ x: 0.1, y: 0.12, w: 0.5, h: 0.025 }],
      quadRotation: 0,
      quotedText: 'Engineering Spec & Form',
      comment: 'Confirm rev B title block',
      createdAt: 1000
    },
    {
      id: 'ul-1',
      pageId: 'orig-0',
      kind: 'underline',
      color: 'mint',
      rects: [{ x: 0.1, y: 0.18, w: 0.4, h: 0.02 }],
      quadRotation: 0,
      quotedText: 'Design pressure 4.2 MPaG',
      comment: '',
      createdAt: 1001
    },
    {
      id: 'st-1',
      pageId: 'orig-2',
      kind: 'strikeout',
      color: 'coral',
      rects: [{ x: 0.2, y: 0.25, w: 0.3, h: 0.022 }],
      quadRotation: 90,
      quotedText: 'Deprecated bypass line',
      comment: 'Removed in HAZOP action #4',
      createdAt: 1002
    },
    {
      id: 'ft-latin',
      pageId: 'orig-0',
      kind: 'freetext',
      rect: { x: 0.12, y: 0.3, w: 0.36, h: 0.06 },
      placedRotation: 0,
      text: 'IFC Approved - Check Flange Rating Class 600',
      fontSizePt: 13,
      color: 'ink',
      createdAt: 1003
    },
    {
      id: 'ft-cjk',
      pageId: 'orig-0',
      kind: 'freetext',
      rect: { x: 0.12, y: 0.4, w: 0.42, h: 0.08 },
      placedRotation: 0,
      text: '中文工程批注：请核对泵入口汽蚀余量（NPSHa ≥ 3.8 m）',
      fontSizePt: 14,
      color: 'coral',
      createdAt: 1004
    },
    {
      id: 'ink-1',
      pageId: 'orig-0',
      kind: 'ink',
      strokes: [
        [
          { x: 0.15, y: 0.52 },
          { x: 0.22, y: 0.5 },
          { x: 0.31, y: 0.54 },
          { x: 0.38, y: 0.51 }
        ]
      ],
      rect: { x: 0.14, y: 0.49, w: 0.25, h: 0.06 },
      strokeWidthPt: 2.4,
      color: 'sky',
      createdAt: 1005
    },
    {
      id: 'stamp-1',
      pageId: 'orig-2',
      kind: 'stamp',
      rect: { x: 0.55, y: 0.72, w: 0.24, h: 0.1 },
      placedRotation: 90,
      imageBytes: stampPng,
      mimeType: 'image/png',
      aspectRatio: 40 / 18,
      label: 'Chief Engineer Signature',
      createdAt: 1006
    },
    {
      id: 'note-1',
      pageId: 'orig-0',
      kind: 'note',
      point: { x: 0.82, y: 0.22 },
      color: 'violet',
      comment: 'Verify relief valve orifice area against API 526.',
      createdAt: 1007
    }
  ]

  const outBytes = await serializePdfDocument({
    originalBytes: origBytes,
    pages,
    annotations,
    // Also test non-WinAnsi CJK text inside an AcroForm text field!
    formValues: {
      'engineer.name': '张工 (Lead Process Engineer)'
    }
  })

  assert.equal(new TextDecoder().decode(outBytes.subarray(0, 5)), '%PDF-')
  const reloaded = await PDFDocument.load(outBytes)
  assert.equal(reloaded.getPageCount(), 2)

  // Verify semantic /Highlight and /Text annotations were registered on Page 1
  const p1Annots = reloaded.getPage(0).node.Annots()
  assert.ok(p1Annots && p1Annots.size() >= 2, 'Page 1 should contain widget + markup/note annotations')

  let foundHighlightAnnot = false
  let foundStickyTextAnnot = false
  for (let i = 0; i < p1Annots.size(); i++) {
    const dict = reloaded.context.lookup(p1Annots.get(i))
    if (dict && 'get' in dict && typeof dict.get === 'function') {
      const subtype = String(dict.get(PDFName.of('Subtype')) ?? '')
      if (subtype === '/Highlight') foundHighlightAnnot = true
      if (subtype === '/Text') foundStickyTextAnnot = true
    }
  }
  assert.equal(foundHighlightAnnot, true)
  assert.equal(foundStickyTextAnnot, true)

  // Test single-page extraction with baked rotation and stamp
  const extractedBytes = await extractPagesToNewPdf({
    originalBytes: origBytes,
    pages: [pages[1]],
    annotations: annotations.filter((a) => a.pageId === 'orig-2')
  })
  const extractedDoc = await PDFDocument.load(extractedBytes)
  assert.equal(extractedDoc.getPageCount(), 1)
  assert.equal(extractedDoc.getPage(0).getRotation().angle, 90)
})

test('formatAnnotationsAsMarkdown & formatFullTextAsMarkdown generate Zotero-style citable Markdown', () => {
  const pages: PdfPageDescriptor[] = [
    {
      id: 'p-cover',
      source: 'original',
      sourcePageIndex: 0,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 0
    },
    {
      id: 'p-arch',
      source: 'original',
      sourcePageIndex: 1,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 0
    }
  ]

  const annotations: PdfAnnotation[] = [
    {
      id: 'a2',
      pageId: 'p-arch',
      kind: 'highlight',
      color: 'mint',
      rects: [{ x: 0.1, y: 0.25, w: 0.7, h: 0.04 }],
      quadRotation: 0,
      quotedText: 'Every PDF ArrayBuffer passed to PDF.js must be sliced to prevent detach-\nment.',
      comment: 'Critical worker memory invariant.',
      createdAt: 20
    },
    {
      id: 'a1',
      pageId: 'p-cover',
      kind: 'note',
      point: { x: 0.3, y: 0.15 },
      color: 'yellow',
      comment: 'Review executive summary before client sign-off.',
      createdAt: 10
    },
    {
      id: 'a3',
      pageId: 'p-arch',
      kind: 'freetext',
      rect: { x: 0.1, y: 0.6, w: 0.4, h: 0.05 },
      placedRotation: 0,
      text: 'Approved by QA on 2026-12-23',
      fontSizePt: 12,
      color: 'ink',
      createdAt: 30
    }
  ]

  const md = formatAnnotationsAsMarkdown({
    docTitle: 'System Architecture',
    relPath: 'docs/system-arch.pdf',
    pages,
    annotations
  })

  assert.ok(md.includes('# Annotations — System Architecture'), md)
  assert.ok(md.includes('**3** annotations across **2** pages'), md)
  assert.ok(md.indexOf('## Page 1') < md.indexOf('## Page 2'), md)
  assert.ok(
    md.includes(
      '> "Every PDF ArrayBuffer passed to PDF.js must be sliced to prevent detachment." ([p. 2](@docs/system-arch.pdf#p2))'
    ),
    md
  )
  assert.ok(md.includes('- **Note** (Mint Green): Critical worker memory invariant.'), md)
  assert.ok(md.includes('- **Text** ([p. 2](@docs/system-arch.pdf#p2)): Approved by QA on 2026-12-23'), md)

  const fullMd = formatFullTextAsMarkdown({
    docTitle: 'System Architecture',
    pageTexts: [
      { pageNumber: 1, text: 'Execu-\ntive overview.' },
      { pageNumber: 2, text: '' }
    ]
  })
  assert.ok(fullMd.includes('## Page 1\n\nExecutive overview.'), fullMd)
  assert.ok(fullMd.includes('_(No extractable text on this page)_'), fullMd)
})

test('PdfHistoryManager tracks undo, redo, and dirty state across save boundaries', () => {
  const basePage: PdfPageDescriptor = {
    id: 'orig-0',
    source: 'original',
    sourcePageIndex: 0,
    widthPt: 600,
    heightPt: 800,
    baseRotation: 0,
    deltaRotation: 0
  }

  const hist = new PdfHistoryManager({
    pages: [basePage],
    annotations: [],
    formValues: {}
  })

  assert.equal(hist.isDirty(), false)
  assert.equal(hist.canUndo(), false)

  hist.push({
    pages: [{ ...basePage, deltaRotation: 90 }],
    annotations: [],
    formValues: { 'user.name': 'Alice' }
  })

  assert.equal(hist.isDirty(), true)
  assert.equal(hist.canUndo(), true)

  hist.markSaved()
  assert.equal(hist.isDirty(), false)

  // Undo across save boundary marks dirty again; redo back to saved state restores clean!
  const undone = hist.undo()
  assert.ok(undone)
  assert.equal(undone.pages[0].deltaRotation, 0)
  assert.equal(hist.isDirty(), true)

  const redone = hist.redo()
  assert.ok(redone)
  assert.equal(redone.pages[0].deltaRotation, 90)
  assert.equal(hist.isDirty(), false)
})

test('serialized PDFs round-trip cleanly into PDF.js (viewport rotation, text extraction, and AcroForm widgets)', async () => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const origBytes = await buildSampleFormPdf()

  const pages: PdfPageDescriptor[] = [
    {
      id: 'orig-0',
      source: 'original',
      sourcePageIndex: 0,
      widthPt: 595.28,
      heightPt: 841.89,
      baseRotation: 0,
      deltaRotation: 90
    }
  ]

  const outBytes = await serializePdfDocument({
    originalBytes: origBytes,
    pages,
    annotations: [
      {
        id: 'ft-roundtrip',
        pageId: 'orig-0',
        kind: 'freetext',
        rect: { x: 0.1, y: 0.5, w: 0.5, h: 0.08 },
        placedRotation: 0,
        text: 'Roundtrip FreeText Verification',
        fontSizePt: 14,
        color: 'ink',
        createdAt: 1
      }
    ],
    formValues: {
      'engineer.name': ' Ada Lovelace ',
      'review.approved': true
    }
  })

  const doc = await pdfjs.getDocument({
    data: outBytes.slice(),
    verbosity: pdfjs.VerbosityLevel.ERRORS
  }).promise

  try {
    assert.equal(doc.numPages, 1)
    const p1 = await doc.getPage(1)
    assert.equal(p1.rotate, 90)

    const tc = await p1.getTextContent()
    const fullText = tc.items
      .map((it) => ('str' in it ? it.str : ''))
      .join(' ')
    assert.ok(fullText.includes('Roundtrip FreeText Verification'), fullText)

    const widgets = await p1.getAnnotations()
    const nameWidget = widgets.find((w: { fieldName?: string }) => w.fieldName === 'engineer.name')
    const checkWidget = widgets.find((w: { fieldName?: string }) => w.fieldName === 'review.approved')
    assert.equal(nameWidget?.fieldValue, ' Ada Lovelace ')
    assert.equal(checkWidget?.fieldValue, 'Yes')
  } finally {
    await doc.destroy()
  }
})

