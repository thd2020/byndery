import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  BRIDGED_HOST_CHORDS,
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  buildOfficeIframeUrl,
  createOfficeSessionId,
  extractTransferables,
  isBridgedHostChord,
  isOfficeBridgeEnvelope,
  isValidGuestMessage,
  parseOfficeIframeHash
} from '../src/shared/office-bridge.ts'
import {
  buildEmptyUniverWorkbook,
  isNativeModernOfficeExt,
  legacyDocToHtml,
  rtfToSimpleHtml,
  univerSnapshotToCsv,
  validateOfficeSaveExtension
} from '../src/renderer/src/editor/modes/office/converters.ts'

test('BynderyOfficeBridge envelope and sessionId validation', () => {
  const sid = createOfficeSessionId()
  assert.ok(sid.length >= 8)

  const validReady = {
    protocol: OFFICE_BRIDGE_PROTOCOL,
    v: OFFICE_BRIDGE_VERSION,
    sessionId: sid,
    type: 'ready',
    engineId: 'univer-sheets',
    engineVersion: '1.7.0',
    capabilities: { canEdit: true, supportedSaveExts: ['xlsx', 'xlsm'] }
  }
  assert.equal(isOfficeBridgeEnvelope(validReady), true)
  assert.equal(isValidGuestMessage(validReady, sid), true)

  // Session mismatch must be rejected
  assert.equal(isValidGuestMessage(validReady, 'wrong-session'), false)

  // Wrong protocol or version must be rejected
  assert.equal(isOfficeBridgeEnvelope({ ...validReady, protocol: 'other' }), false)
  assert.equal(isOfficeBridgeEnvelope({ ...validReady, v: 2 }), false)
  assert.equal(isOfficeBridgeEnvelope({ ...validReady, sessionId: '' }), false)
  assert.equal(isOfficeBridgeEnvelope(null), false)
  assert.equal(isOfficeBridgeEnvelope('raw-string'), false)
})

test('BRIDGED_HOST_CHORDS allowlist accepts host chords and rejects editor-internal chords', () => {
  for (const chord of BRIDGED_HOST_CHORDS) {
    assert.equal(isBridgedHostChord(chord), true, `expected ${chord} to be allowed`)
  }
  assert.equal(isBridgedHostChord('Mod+S'), true)
  assert.equal(isBridgedHostChord('Mod+L'), true)
  assert.equal(isBridgedHostChord('Ctrl+Tab'), true)
  assert.equal(isBridgedHostChord('Ctrl+Shift+Tab'), true)

  // Editor-internal chords must NOT be forwarded out of the iframe
  for (const local of ['Mod+B', 'Mod+I', 'Mod+Z', 'Mod+Y', 'Mod+F', 'Mod+C', 'Mod+V', 'Escape']) {
    assert.equal(isBridgedHostChord(local), false, `expected ${local} to stay inside iframe`)
  }
})

test('buildOfficeIframeUrl and parseOfficeIframeHash round-trip cleanly', () => {
  const base = 'http://127.0.0.1:41902/p/tok123/office-univer-sheets/index.html'
  const url = buildOfficeIframeUrl(`${base}#stale`, 'http://tauri.localhost', 'sess-abc-123')
  assert.ok(url.startsWith(`${base}#`))
  assert.equal(url.includes('#stale'), false)

  const parsed = parseOfficeIframeHash(new URL(url).hash)
  assert.deepEqual(parsed, {
    hostOrigin: 'http://tauri.localhost',
    sessionId: 'sess-abc-123'
  })

  // Missing sessionId returns null
  assert.equal(parseOfficeIframeHash('#hostOrigin=http%3A%2F%2Ftauri.localhost'), null)
  assert.equal(parseOfficeIframeHash(''), null)
})

test('extractTransferables returns ArrayBuffer only for bytes payloads', () => {
  const ab = new ArrayBuffer(16)
  assert.deepEqual(extractTransferables({ format: 'bytes', ext: 'docx', buffer: ab }), [ab])
  assert.deepEqual(extractTransferables({ format: 'univer-json', ext: 'xlsx', workbook: {} }), [])
  assert.deepEqual(extractTransferables({ format: 'html', ext: 'rtf', html: '<p>Hi</p>' }), [])
  assert.deepEqual(extractTransferables({ format: 'url', ext: 'pptx', url: 'http://127.0.0.1/a' }), [])
})

test('legacyDocToHtml escapes HTML, renders tables/headings/page breaks, and blocks unsafe image URLs', () => {
  const html = legacyDocToHtml({
    warnings: [],
    blocks: [
      { type: 'paragraph', text: 'Title <script>alert(1)</script>', heading: 2 },
      { type: 'paragraph', text: 'Line 1\nLine 2' },
      { type: 'table', rows: [['A & B', 'C']] },
      { type: 'image', dataUrl: 'data:image/png;base64,AAAA' },
      { type: 'image', dataUrl: 'javascript:alert(1)' },
      { type: 'pageBreak' }
    ]
  })

  assert.ok(html.includes('<h2>Title &lt;script&gt;alert(1)&lt;/script&gt;</h2>'))
  assert.ok(html.includes('<p>Line 1<br/>Line 2</p>'))
  assert.ok(html.includes('<table><tbody><tr><td>A &amp; B</td><td>C</td></tr></tbody></table>'))
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'))
  assert.equal(html.includes('javascript:'), false)
  assert.ok(html.includes('<hr data-page-break="true"/>'))
})

test('rtfToSimpleHtml parses RTF paragraphs, skips header destinations, decodes escapes & unicode', () => {
  const rtf =
    '{\\rtf1\\ansi{\\fonttbl{\\f0 Calibri;}}{\\*\\generator Test;}' +
    'Hello \\\'e9 \\u20013?\\par Second\\line line\\par}'
  const html = rtfToSimpleHtml(rtf)
  assert.equal(html.includes('Calibri'), false)
  assert.equal(html.includes('Test'), false)
  assert.ok(html.includes('<p>Hello é 中</p>'))
  assert.ok(html.includes('<p>Second<br/>line</p>'))

  // Plain-text fallback if file does not start with {\rtf
  assert.equal(rtfToSimpleHtml('Plain <b>text</b>\nRow 2'), '<p>Plain &lt;b&gt;text&lt;/b&gt;</p>\n<p>Row 2</p>')
})

test('buildEmptyUniverWorkbook and univerSnapshotToCsv handle blank and populated snapshots', () => {
  const empty = buildEmptyUniverWorkbook('Book1.xlsx')
  assert.equal(empty.name, 'Book1.xlsx')
  assert.equal(univerSnapshotToCsv(empty), '')

  const snapshot = {
    sheetOrder: ['s1'],
    sheets: {
      s1: {
        cellData: {
          '0': { '0': { v: 'Name' }, '1': { v: 'Note' } },
          '1': { '0': { v: 'Acme, Inc.' }, '1': { v: 'Says "Hi"' } }
        }
      }
    }
  }
  assert.equal(
    univerSnapshotToCsv(snapshot, ','),
    'Name,Note\n"Acme, Inc.","Says ""Hi"""'
  )
  assert.equal(
    univerSnapshotToCsv(snapshot, '\t'),
    'Name\tNote\nAcme, Inc.\t"Says ""Hi"""'
  )
})

test('validateOfficeSaveExtension rejects unsupported ODF/legacy targets and accepts supported exports', () => {
  // Workbook (Univer)
  assert.equal(validateOfficeSaveExtension('workbook', 'xlsx').ok, true)
  assert.equal(validateOfficeSaveExtension('workbook', '.xlsm').ok, true)
  assert.equal(validateOfficeSaveExtension('workbook', 'csv').ok, true)
  assert.equal(validateOfficeSaveExtension('workbook', 'ods').ok, false)
  assert.equal(validateOfficeSaveExtension('workbook', 'xls').ok, false)

  // Document (Umo)
  assert.equal(validateOfficeSaveExtension('document', 'docx').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'rtf').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'md').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'html').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'odt').ok, false)
  assert.equal(validateOfficeSaveExtension('document', 'doc').ok, false)

  // Presentation (PPTist)
  assert.equal(validateOfficeSaveExtension('presentation', 'pptx').ok, true)
  assert.equal(validateOfficeSaveExtension('presentation', 'odp').ok, false)
  assert.equal(validateOfficeSaveExtension('presentation', 'ppt').ok, false)

  // Native modern format detection (used by markSaved() to clear legacy banners)
  assert.equal(isNativeModernOfficeExt('workbook', 'xlsx'), true)
  assert.equal(isNativeModernOfficeExt('workbook', 'xlsm'), true)
  assert.equal(isNativeModernOfficeExt('workbook', 'xls'), false)
  assert.equal(isNativeModernOfficeExt('document', 'docx'), true)
  assert.equal(isNativeModernOfficeExt('document', 'rtf'), true)
  assert.equal(isNativeModernOfficeExt('document', 'odt'), false)
  assert.equal(isNativeModernOfficeExt('presentation', 'pptx'), true)
  assert.equal(isNativeModernOfficeExt('presentation', 'odp'), false)
})

test('office-frame.ts keeps iframes alive across tab switches, passes raw RTF, routes .odp, syncs focus, and reconciles markSaved', () => {
  const src = readFileSync(
    new URL('../src/renderer/src/editor/modes/office/office-frame.ts', import.meta.url),
    'utf8'
  )

  // #1: Keep-alive hooks preserve unsaved iframe state
  assert.ok(src.includes('keepAlive: true'))
  assert.ok(src.includes('deactivate()'))
  assert.ok(src.includes('reactivate(nextSlots)'))

  // #2: Both .ppt and .odp route through parseLegacyPpt -> legacy-slides
  assert.ok(src.includes("if (ext === 'ppt' || ext === 'odp')"))

  // #3: Raw RTF text passed directly to Umo Editor (not pre-converted via rtfToSimpleHtml)
  assert.ok(src.includes("payload: { format: 'html', ext: 'rtf', html: rtfText, title: stem }"))
  assert.equal(src.includes('html: rtfToSimpleHtml(rtfText)'), false)

  // #6: Focus synchronization on guest focus and before bridged shortcut dispatch
  assert.ok(src.includes('iframe.tabIndex = 0'))
  assert.ok(src.includes('hasOpenHostOverlay()'))
  assert.ok(src.includes('iframeEl.focus({ preventScroll: true })'))

  // #8: markSaved reconciles legacy upgrade banner after Save As
  assert.ok(src.includes('isNativeModernOfficeExt(family, currentExt())'))
})
