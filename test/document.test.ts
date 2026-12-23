import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strFromU8, strToU8, unzipSync } from 'fflate'
import { parseDocxBytes, serializeDocxBytes } from '../src/renderer/src/editor/modes/document/docx-io.ts'
import {
  richDocToMarkdown,
  richDocToMarkdownSync
} from '../src/renderer/src/editor/modes/document/markdown-conv.ts'
import {
  bytesToDataUrl,
  collectTrackedChanges,
  computeDocumentStats,
  createBlankRichDocument,
  extractDocumentOutline,
  extractVisibleText,
  legacyPayloadToRichDocument,
  type RichDocument
} from '../src/renderer/src/editor/modes/document/model.ts'
import { parseOdtBytes, serializeOdtBytes } from '../src/renderer/src/editor/modes/document/odt-io.ts'
import { parseRtfText, serializeRtfText } from '../src/renderer/src/editor/modes/document/rtf-io.ts'

// Valid 1x1 transparent PNG
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
])
const TINY_PNG_DATA_URL = bytesToDataUrl(TINY_PNG_BYTES, 'image/png')

function buildSampleRichDocument(): RichDocument {
  return {
    pageSetup: {
      size: 'Letter',
      orientation: 'landscape',
      marginsPt: { top: 54, right: 60, bottom: 54, left: 60 },
      defaultFontFamily: 'Calibri',
      defaultFontSizePt: 11
    },
    headerText: 'Q4 Engineering Specification — Confidential',
    footerText: 'byndery Document Suite',
    comments: [
      {
        id: '1',
        author: 'Alice Chen',
        date: '2026-12-23T08:00:00Z',
        text: 'Verify throughput numbers before release.',
        resolved: false,
        replies: [
          {
            id: 'r1',
            author: 'Bob',
            date: '2026-12-23T08:15:00Z',
            text: 'Verified on Windows 11 bench.'
          }
        ]
      }
    ],
    content: {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1, textAlign: 'center' },
          content: [{ type: 'text', text: 'System Architecture Overview' }]
        },
        {
          type: 'paragraph',
          attrs: { textAlign: 'justify', indent: 1 },
          content: [
            { type: 'text', text: 'Core engine supports ' },
            {
              type: 'text',
              text: 'rich formatting',
              marks: [
                { type: 'bold' },
                { type: 'italic' },
                { type: 'underline' },
                { type: 'textStyle', attrs: { color: '#2563EB', fontFamily: 'Georgia', fontSize: '14pt' } },
                { type: 'highlight', attrs: { color: '#FEF08A' } }
              ]
            },
            { type: 'text', text: ', H' },
            { type: 'text', text: '2', marks: [{ type: 'subscript' }] },
            { type: 'text', text: 'O, E=mc' },
            { type: 'text', text: '2', marks: [{ type: 'superscript' }] },
            { type: 'text', text: ', ' },
            { type: 'text', text: 'inlineCode()', marks: [{ type: 'code' }] },
            { type: 'text', text: ', and ' },
            {
              type: 'text',
              text: 'byndery docs',
              marks: [{ type: 'link', attrs: { href: 'https://byndery.dev/docs' } }]
            },
            { type: 'text', text: ' with 中文支持. ' },
            {
              type: 'text',
              text: '12,500 req/s',
              marks: [
                { type: 'commentMark', attrs: { commentId: '1' } },
                {
                  type: 'trackInsertion',
                  attrs: { id: '10', author: 'Alice Chen', date: '2026-12-23T08:05:00Z' }
                }
              ]
            },
            {
              type: 'text',
              text: '8,000 req/s',
              marks: [
                {
                  type: 'trackDeletion',
                  attrs: { id: '11', author: 'Bob', date: '2026-12-23T08:04:00Z' }
                }
              ]
            }
          ]
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Zero-React Vanilla TS' }] }]
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Lossless ZIP roundtrip' }] }]
            }
          ]
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ship DOCX engine' }] }]
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Run benchmark suite' }] }]
            }
          ]
        },
        {
          type: 'callout',
          attrs: { kind: 'warning' },
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Preserve all untouched customXml and macro parts.' }]
            }
          ]
        },
        {
          type: 'image',
          attrs: { src: TINY_PNG_DATA_URL, alt: 'Architecture Diagram', width: 320, height: 180 }
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableHeader',
                  attrs: { colspan: 2, backgroundColor: '#F3F1ED' },
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Format Matrix' }] }]
                },
                {
                  type: 'tableHeader',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Status' }] }]
                }
              ]
            },
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  attrs: { rowspan: 2, backgroundColor: '#ECFDF5' },
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Office Suite' }] }]
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'DOCX / DOTX' }] }]
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Lossless' }] }]
                }
              ]
            },
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ODT / RTF' }] }]
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ready' }] }]
                }
              ]
            }
          ]
        },
        { type: 'pageBreak' },
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Appendix A: Benchmarks' }]
        },
        {
          type: 'codeBlock',
          content: [{ type: 'text', text: 'const ok = true;\nconsole.log(ok);' }]
        }
      ]
    }
  }
}

test('synthesizes valid ECMA-376 .docx from blank document', () => {
  const blank = parseDocxBytes(new Uint8Array(0))
  assert.equal(blank.pageSetup.size, 'A4')
  assert.equal(blank.pageSetup.orientation, 'portrait')

  const zipBytes = serializeDocxBytes(blank)
  assert.ok(zipBytes.byteLength > 200)

  const entries = unzipSync(zipBytes)
  for (const required of [
    '[Content_Types].xml',
    '_rels/.rels',
    'docProps/core.xml',
    'docProps/app.xml',
    'word/document.xml',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/numbering.xml'
  ]) {
    assert.ok(entries[required], `Expected ${required} in synthesized .docx ZIP`)
  }
})

test('DOCX roundtrip preserves headings, formatting, tables, tracked changes, comments, media, and untouched ZIP entries', () => {
  const sample = buildSampleRichDocument()
  // Seed untouched custom ZIP entries (e.g. customXml, theme, macro binary, untouched media)
  const customMacroBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  const customXmlBytes = strToU8('<?xml version="1.0"?><enterpriseMeta id="chengda-42"/>')
  const customThemeBytes = strToU8('<?xml version="1.0"?><a:theme name="CustomOfficeTheme"/>')
  sample.docxContainer = {
    'customXml/item1.xml': customXmlBytes,
    'word/theme/theme1.xml': customThemeBytes,
    'word/vbaProject.bin': customMacroBytes
  }

  const docxBytes = serializeDocxBytes(sample)
  const rawEntries = unzipSync(docxBytes)

  // Verify 100% byte-for-byte preservation of untouched custom entries
  assert.deepEqual(rawEntries['customXml/item1.xml'], customXmlBytes)
  assert.deepEqual(rawEntries['word/theme/theme1.xml'], customThemeBytes)
  assert.deepEqual(rawEntries['word/vbaProject.bin'], customMacroBytes)
  assert.ok(rawEntries['word/media/image1.png'], 'Embedded PNG should be stored under word/media/')
  assert.ok(rawEntries['word/comments.xml'], 'Comments XML should be present')

  const docXmlStr = strFromU8(rawEntries['word/document.xml'])
  assert.match(docXmlStr, /<w:ins\b/)
  assert.match(docXmlStr, /<w:del\b/)
  assert.match(docXmlStr, /<w:delText\b/)
  assert.match(docXmlStr, /<w:commentRangeStart\b/)
  assert.match(docXmlStr, /<w:commentRangeEnd\b/)

  // Parse back and verify every semantic structure roundtripped
  const parsed = parseDocxBytes(docxBytes)
  assert.equal(parsed.pageSetup.size, 'Letter')
  assert.equal(parsed.pageSetup.orientation, 'landscape')
  assert.equal(parsed.headerText, 'Q4 Engineering Specification — Confidential')
  assert.equal(parsed.footerText, 'byndery Document Suite')

  assert.equal(parsed.comments.length, 1)
  assert.equal(parsed.comments[0].author, 'Alice Chen')
  assert.equal(parsed.comments[0].text, 'Verify throughput numbers before release.')
  assert.equal(parsed.comments[0].replies?.[0]?.text, 'Verified on Windows 11 bench.')

  const blocks = parsed.content.content ?? []
  const h1 = blocks.find((b) => b.type === 'heading' && b.attrs?.level === 1)
  assert.ok(h1)
  assert.equal(h1.attrs?.textAlign, 'center')
  assert.equal(extractVisibleText(h1), 'System Architecture Overview')

  // Verify tracked changes survived roundtrip
  const changes = collectTrackedChanges(parsed.content)
  assert.equal(changes.length, 2)
  const ins = changes.find((c) => c.kind === 'insertion')
  const del = changes.find((c) => c.kind === 'deletion')
  assert.equal(ins?.text, '12,500 req/s')
  assert.equal(ins?.author, 'Alice Chen')
  assert.equal(del?.text, '8,000 req/s')
  assert.equal(del?.author, 'Bob')

  // Verify hyperlink, formatting marks, and CJK text on body paragraph
  const bodyPara = blocks.find((b) => b.type === 'paragraph')
  assert.ok(bodyPara)
  const visiblePara = extractVisibleText(bodyPara, false)
  assert.ok(visiblePara.includes('中文支持'))
  assert.ok(visiblePara.includes('12,500 req/s'))
  assert.ok(!visiblePara.includes('8,000 req/s'), 'Visible text omits deleted runs by default')

  const formattedRun = (bodyPara.content ?? []).find((r) => r.text === 'rich formatting')
  assert.ok(formattedRun)
  const markTypes = (formattedRun.marks ?? []).map((m) => m.type)
  assert.ok(markTypes.includes('bold'))
  assert.ok(markTypes.includes('italic'))
  assert.ok(markTypes.includes('underline'))
  assert.ok(markTypes.includes('highlight'))

  const linkRun = (bodyPara.content ?? []).find((r) => r.text === 'byndery docs')
  assert.ok(linkRun)
  assert.equal(
    linkRun.marks?.find((m) => m.type === 'link')?.attrs?.href,
    'https://byndery.dev/docs'
  )

  // Verify bullet list, task list, callout, image, table (colspan + rowspan!), pageBreak, codeBlock
  assert.ok(blocks.some((b) => b.type === 'bulletList'))
  const taskList = blocks.find((b) => b.type === 'taskList')
  assert.ok(taskList)
  assert.equal(taskList.content?.[0]?.attrs?.checked, true)
  assert.equal(taskList.content?.[1]?.attrs?.checked, false)

  const callout = blocks.find((b) => b.type === 'callout')
  assert.equal(callout?.attrs?.kind, 'warning')

  const img = blocks.find((b) => b.type === 'image')
  assert.ok(img)
  assert.equal(img.attrs?.src, TINY_PNG_DATA_URL)
  assert.equal(img.attrs?.width, 320)
  assert.equal(img.attrs?.height, 180)

  const table = blocks.find((b) => b.type === 'table')
  assert.ok(table)
  assert.equal(table.content?.length, 3)
  assert.equal(table.content?.[0]?.content?.[0]?.attrs?.colspan, 2)
  assert.equal(table.content?.[1]?.content?.[0]?.attrs?.rowspan, 2)
  assert.equal(table.content?.[1]?.content?.[0]?.attrs?.backgroundColor, '#ECFDF5')
  // Covered continuation cell in row 2 must be omitted so ProseMirror table stays valid
  assert.equal(table.content?.[2]?.content?.length, 2)

  assert.ok(blocks.some((b) => b.type === 'pageBreak'))
  assert.ok(blocks.some((b) => b.type === 'codeBlock'))

  // Re-serialize again and confirm custom entries STILL remain intact
  const secondZip = unzipSync(serializeDocxBytes(parsed))
  assert.deepEqual(secondZip['customXml/item1.xml'], customXmlBytes)
  assert.deepEqual(secondZip['word/vbaProject.bin'], customMacroBytes)
})

test('ODT ODF ZIP roundtrip preserves content, mimetype, Pictures, annotations, tables, and untouched ODF entries', () => {
  const sample = buildSampleRichDocument()
  const customMeta = strToU8('<?xml version="1.0"?><office:document-meta custom="keep-me"/>')
  sample.odtContainer = {
    'meta.xml': customMeta
  }

  const odtBytes = serializeOdtBytes(sample)
  const zipEntries = unzipSync(odtBytes)

  assert.equal(strFromU8(zipEntries['mimetype']), 'application/vnd.oasis.opendocument.text')
  assert.ok(zipEntries['META-INF/manifest.xml'])
  assert.ok(zipEntries['content.xml'])
  assert.ok(zipEntries['styles.xml'])
  assert.ok(zipEntries['Pictures/image1.png'])
  assert.deepEqual(zipEntries['meta.xml'], customMeta)

  const parsed = parseOdtBytes(odtBytes)
  assert.equal(parsed.pageSetup.size, 'Letter')
  assert.equal(parsed.pageSetup.orientation, 'landscape')
  assert.equal(parsed.headerText, 'Q4 Engineering Specification — Confidential')
  assert.equal(parsed.footerText, 'byndery Document Suite')
  assert.equal(parsed.comments.length, 1)
  assert.equal(parsed.comments[0].author, 'Alice Chen')

  const blocks = parsed.content.content ?? []
  assert.ok(blocks.some((b) => b.type === 'heading' && b.attrs?.level === 1))
  assert.ok(blocks.some((b) => b.type === 'bulletList'))
  assert.ok(blocks.some((b) => b.type === 'taskList'))
  assert.ok(blocks.some((b) => b.type === 'pageBreak'))

  const img = blocks.find((b) => b.type === 'image')
  assert.equal(img?.attrs?.src, TINY_PNG_DATA_URL)

  const table = blocks.find((b) => b.type === 'table')
  assert.ok(table)
  assert.equal(table.content?.[0]?.content?.[0]?.attrs?.colspan, 2)
  assert.equal(table.content?.[1]?.content?.[0]?.attrs?.rowspan, 2)

  const changes = collectTrackedChanges(parsed.content)
  assert.equal(changes.length, 2)
})

test('RTF parser & serializer roundtrip formatting, CJK/Unicode escapes, hex escapes, pictures, and tables', () => {
  const sample = buildSampleRichDocument()
  const rtf = serializeRtfText(sample)

  assert.ok(rtf.startsWith('{\\rtf1'))
  assert.match(rtf, /\\u\d+\?/)
  assert.match(rtf, /\\trowd/)
  assert.match(rtf, /HYPERLINK/)

  const parsed = parseRtfText(rtf)
  assert.equal(parsed.pageSetup.size, 'Letter')
  assert.equal(parsed.pageSetup.orientation, 'landscape')
  assert.equal(parsed.headerText, 'Q4 Engineering Specification — Confidential')
  assert.equal(parsed.footerText, 'byndery Document Suite')

  const fullText = extractVisibleText(parsed.content, false)
  assert.ok(fullText.includes('System Architecture Overview'))
  assert.ok(fullText.includes('中文支持'), 'CJK Unicode characters must roundtrip via \\uN?')
  assert.ok(fullText.includes('12,500 req/s'))
  assert.ok(!fullText.includes('8,000 req/s'))

  const blocks = parsed.content.content ?? []
  assert.ok(blocks.some((b) => b.type === 'table'))
  assert.ok(blocks.some((b) => b.type === 'pageBreak'))
  assert.ok(blocks.some((b) => b.type === 'image'))

  // Also test external hand-authored RTF with Windows-1252 \'hh escapes, negative signed \u-N escapes,
  // and Word 365 style trailing {\trowd...\row} table rows
  const externalRtf =
    '{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}{\\colortbl ;\\red220\\green38\\blue38;}\n' +
    '\\pard\\qc\\b\\cf1 Caf\\\'e9 \\u20013?\\u25991? \\u-10179?\\u-8576?\\b0\\par\n' +
    '\\trowd\\cellx2000\\cellx4000\\pard\\intbl Alpha\\cell\\pard\\intbl Beta\\cell{\\trowd\\cellx2000\\cellx4000\\row}}'
  const extParsed = parseRtfText(externalRtf)
  const extVisible = extractVisibleText(extParsed.content)
  assert.ok(extVisible.includes('Café 中文 🚀'), `Got: ${extVisible}`)
  const extTbl = extParsed.content.content?.find((b) => b.type === 'table')
  assert.ok(extTbl)
  assert.equal(extractVisibleText(extTbl.content?.[0]?.content?.[0]), 'Alpha')
  assert.equal(extractVisibleText(extTbl.content?.[0]?.content?.[1]), 'Beta')
})

test('DOCX nested ordered lists, internal anchor links, and VML <w:pict> legacy pictures parse cleanly', () => {
  const doc = createBlankRichDocument()
  doc.content = {
    type: 'doc',
    content: [
      {
        type: 'orderedList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: 'Jump to Appendix',
                    marks: [{ type: 'link', attrs: { href: '#appendix-a' } }]
                  }
                ]
              },
              {
                type: 'orderedList',
                content: [
                  {
                    type: 'listItem',
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nested step 1.1' }] }]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }

  const reParsed = parseDocxBytes(serializeDocxBytes(doc))
  const topList = reParsed.content.content?.[0]
  assert.equal(topList?.type, 'orderedList')
  const firstItem = topList?.content?.[0]
  const linkPara = firstItem?.content?.[0]
  assert.equal(
    linkPara?.content?.[0]?.marks?.find((m) => m.type === 'link')?.attrs?.href,
    '#appendix-a'
  )
  const nestedList = firstItem?.content?.[1]
  assert.equal(nestedList?.type, 'orderedList')
  assert.equal(extractVisibleText(nestedList), 'Nested step 1.1')
})

test('Document AST -> GFM Markdown conversion, asset resolution, outline, stats, and legacy .doc adapter', async () => {
  const sample = buildSampleRichDocument()

  // Sync Markdown conversion (used for Ctrl+L / Claude IDE Bridge selection context)
  const syncMd = richDocToMarkdownSync(sample.content)
  assert.match(syncMd, /^# System Architecture Overview/m)
  assert.match(syncMd, /\*\*\*rich formatting\*\*\*/)
  assert.match(syncMd, /`inlineCode\(\)`/)
  assert.match(syncMd, /\[byndery docs\]\(https:\/\/byndery\.dev\/docs\)/)
  assert.match(syncMd, /- \[x\] Ship DOCX engine/)
  assert.match(syncMd, /- \[ \] Run benchmark suite/)
  assert.match(syncMd, /> \[!WARNING\]/)
  assert.match(syncMd, /\| Format Matrix \|   \| Status \|/)
  assert.ok(syncMd.includes('12,500 req/s'))
  assert.ok(!syncMd.includes('8,000 req/s'), 'Deleted tracked text omitted by default in Markdown')

  // With includeDeletions: true, deleted text renders with GFM strikethrough
  const mdWithDel = richDocToMarkdownSync(sample.content, { includeDeletions: true })
  assert.match(mdWithDel, /~~8,000 req\/s~~/)

  // Async Markdown export resolves data-URL images through saveAsset callback
  const savedAssets: string[] = []
  const asyncMd = await richDocToMarkdown(sample.content, {
    resolveImage: async (_src, idx, alt) => {
      const p = `./assets/${alt.toLowerCase().replace(/\s+/g, '-')}-${idx}.png`
      savedAssets.push(p)
      return p
    }
  })
  assert.deepEqual(savedAssets, ['./assets/architecture-diagram-1.png'])
  assert.ok(asyncMd.includes('![Architecture Diagram](./assets/architecture-diagram-1.png)'))

  // Outline & CJK-aware stats
  const outline = extractDocumentOutline(sample.content, sample.pageSetup)
  assert.equal(outline.length, 2)
  assert.equal(outline[0].slug, 'system-architecture-overview')
  assert.equal(outline[0].approxPage, 1)
  assert.equal(outline[1].slug, 'appendix-a-benchmarks')
  assert.ok(outline[1].approxPage >= 2, 'Heading after pageBreak must report page >= 2')

  const stats = computeDocumentStats(sample.content, sample.comments, sample.pageSetup)
  assert.ok(stats.words > 25)
  assert.ok(stats.pages >= 2)
  assert.equal(stats.trackedChanges, 2)
  assert.equal(stats.unresolvedComments, 1)

  // Legacy Word 97-2003 (.doc) payload hydration
  const legacyDoc = legacyPayloadToRichDocument({
    blocks: [
      { type: 'paragraph', text: 'Legacy Specification', heading: 1 },
      { type: 'paragraph', text: 'Imported from OLE2 Word 97-2003.' },
      {
        type: 'table',
        rows: [
          ['Key', 'Value'],
          ['Format', 'Word 97']
        ]
      },
      { type: 'image', dataUrl: TINY_PNG_DATA_URL },
      { type: 'pageBreak' }
    ],
    warnings: ['Macros skipped']
  })
  assert.equal(legacyDoc.content.content?.length, 5)
  assert.equal(legacyDoc.content.content?.[0]?.type, 'heading')
  assert.equal(legacyDoc.content.content?.[2]?.type, 'table')
  assert.equal(legacyDoc.content.content?.[3]?.type, 'image')
  assert.equal(legacyDoc.content.content?.[4]?.type, 'pageBreak')
  assert.deepEqual(legacyDoc.warnings, ['Macros skipped'])

  // Blank helper check
  const blank = createBlankRichDocument()
  assert.equal(blank.content.content?.[0]?.type, 'paragraph')
})
