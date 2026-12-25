import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  BRIDGED_HOST_CHORDS,
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  buildOfficeIframeUrl,
  computeOfficeRpcTimeoutMs,
  createOfficeSessionId,
  extractTransferables,
  isBridgedHostChord,
  isOfficeBridgeEnvelope,
  isValidGuestMessage,
  parseOfficeIframeHash
} from '../src/shared/office-bridge.ts'
import {
  buildEmptyUniverWorkbook,
  formatComplexityStats,
  isNativeModernOfficeExt,
  isSafeDocxImageSrc,
  isSafeDocxLinkHref,
  isStyledDocxPreviewExt,
  legacyDocToHtml,
  officeSaveFilters,
  onlyOfficePreferredSaveExt,
  rtfToSimpleHtml,
  sanitizeDocxPreviewDom,
  selectOfficeEngine,
  shouldStreamViaBlobUrl,
  univerSnapshotToCsv,
  validateOfficeSaveExtension,
  type SanitizableElement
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
  assert.ok(src.includes('isNativeModernOfficeExt(family, currentExt()'))

  // Adaptive RPC timeout, load-progress watchdog reset, and late-loaded recovery
  assert.ok(src.includes('computeOfficeRpcTimeoutMs('))
  assert.ok(src.includes("case 'load-progress':"))
  assert.ok(src.includes('armRpcTimer(msg.reqId, pending)'))
  assert.ok(src.includes('timedOutLoadReqId'))
  assert.ok(src.includes("activePackId !== 'office-univer-sheets'"))

  // Lazy docx-preview fallback & CSS content-visibility virtualization
  const fallbackSrc = readFileSync(
    new URL('../src/renderer/src/editor/modes/office/office-fallback.ts', import.meta.url),
    'utf8'
  )
  assert.ok(fallbackSrc.includes("await import('docx-preview')"))
  assert.ok(fallbackSrc.includes('renderHeaders: true'))
  assert.ok(fallbackSrc.includes('renderChanges: true'))
  assert.ok(fallbackSrc.includes('Open in Umo Anyway'))

  const cssSrc = readFileSync(
    new URL('../src/renderer/src/editor/modes/office/office.css', import.meta.url),
    'utf8'
  )
  assert.ok(cssSrc.includes('content-visibility: auto'))
})

test('computeOfficeRpcTimeoutMs scales with file size and clamps between 90s and 240s', () => {
  const MB = 1024 * 1024
  assert.equal(computeOfficeRpcTimeoutMs(0), 90_000)
  assert.equal(computeOfficeRpcTimeoutMs(5 * MB), 90_000)
  assert.equal(computeOfficeRpcTimeoutMs(15 * MB), 120_000)
  assert.equal(computeOfficeRpcTimeoutMs(30 * MB), 180_000)
  assert.equal(computeOfficeRpcTimeoutMs(60 * MB), 240_000)
  assert.equal(computeOfficeRpcTimeoutMs(-10), 90_000)
  assert.equal(computeOfficeRpcTimeoutMs(Number.NaN), 90_000)

  // load-progress message passes strict session validation
  assert.equal(
    isValidGuestMessage(
      {
        protocol: OFFICE_BRIDGE_PROTOCOL,
        v: OFFICE_BRIDGE_VERSION,
        sessionId: 'sess-1',
        type: 'load-progress',
        reqId: 'r1',
        stage: 'Converting DOCX via x2t-wasm…',
        percent: 45
      },
      'sess-1'
    ),
    true
  )
})

test('selectOfficeEngine prefers ONLYOFFICE suite, supports switching, and guards complex DOCX before Umo', () => {
  const complexReport = {
    ext: 'docx',
    warnings: [],
    hasMacros: false,
    lossyRoundTrip: true,
    docXmlBytes: Math.round(39.6 * 1024 * 1024),
    tableCount: 183,
    tableCellCount: 55_097,
    headerFooterCount: 84,
    sectionCount: 21,
    isComplexForHtmlEditor: true
  }

  // No installed packs -> fallback
  assert.deepEqual(
    selectOfficeEngine({ family: 'document', ext: 'docx', healthyPackIds: [] }),
    { kind: 'fallback', availablePackIds: [] }
  )

  // ONLYOFFICE installed alone handles all 3 families
  for (const [family, ext] of [
    ['workbook', 'xlsx'],
    ['document', 'docx'],
    ['presentation', 'pptx']
  ] as const) {
    assert.deepEqual(
      selectOfficeEngine({ family, ext, healthyPackIds: ['office-onlyoffice'], fidelity: complexReport }),
      { kind: 'engine', packId: 'office-onlyoffice', availablePackIds: ['office-onlyoffice'] }
    )
  }

  // Both ONLYOFFICE and Univer installed -> defaults to ONLYOFFICE, respects user override
  assert.deepEqual(
    selectOfficeEngine({
      family: 'workbook',
      ext: 'xlsx',
      healthyPackIds: ['office-univer-sheets', 'office-onlyoffice']
    }),
    {
      kind: 'engine',
      packId: 'office-onlyoffice',
      availablePackIds: ['office-onlyoffice', 'office-univer-sheets']
    }
  )
  assert.deepEqual(
    selectOfficeEngine({
      family: 'workbook',
      ext: 'xlsx',
      healthyPackIds: ['office-univer-sheets', 'office-onlyoffice'],
      preferredPackId: 'office-univer-sheets'
    }),
    {
      kind: 'engine',
      packId: 'office-univer-sheets',
      availablePackIds: ['office-onlyoffice', 'office-univer-sheets']
    }
  )

  // Umo complexity guard fires for complex engineering DOCX when ONLYOFFICE is not installed
  const guarded = selectOfficeEngine({
    family: 'document',
    ext: 'docx',
    healthyPackIds: ['office-umo-editor'],
    fidelity: complexReport
  })
  assert.equal(guarded.kind, 'complex-docx-guard')
  if (guarded.kind === 'complex-docx-guard') {
    assert.equal(guarded.recommendedPackId, 'office-onlyoffice')
    assert.equal(guarded.fallbackPackId, 'office-umo-editor')
    assert.ok(guarded.statsSummary.includes('39.6 MB XML'))
    assert.ok(guarded.statsSummary.includes('183 tables'))
    assert.ok(guarded.statsSummary.includes('55,097 cells'))
    assert.ok(guarded.statsSummary.includes('84 header/footer parts'))
    assert.ok(guarded.statsSummary.includes('21 sections'))
  }

  // Clicking "Open in Umo Anyway" (allowComplexUmo: true) bypasses guard
  assert.deepEqual(
    selectOfficeEngine({
      family: 'document',
      ext: 'docx',
      healthyPackIds: ['office-umo-editor'],
      allowComplexUmo: true,
      fidelity: complexReport
    }),
    { kind: 'engine', packId: 'office-umo-editor', availablePackIds: ['office-umo-editor'] }
  )

  // Simple DOCX with Umo opens directly
  assert.deepEqual(
    selectOfficeEngine({
      family: 'document',
      ext: 'docx',
      healthyPackIds: ['office-umo-editor'],
      fidelity: { ...complexReport, isComplexForHtmlEditor: false }
    }),
    { kind: 'engine', packId: 'office-umo-editor', availablePackIds: ['office-umo-editor'] }
  )

  assert.equal(formatComplexityStats(null), 'Complex Word layout detected')
})

test('shouldStreamViaBlobUrl and ONLYOFFICE ODF save/native extensions', () => {
  const MB = 1024 * 1024
  assert.equal(shouldStreamViaBlobUrl('onlyoffice', 'docx', 100 * 1024, false), true)
  assert.equal(shouldStreamViaBlobUrl('onlyoffice', 'docx', 0, true), false)
  assert.equal(shouldStreamViaBlobUrl('pptist', 'pptx', 8 * MB, false), true)
  assert.equal(shouldStreamViaBlobUrl('pptist', 'pptx', 2 * MB, false), false)
  assert.equal(shouldStreamViaBlobUrl('pptist', 'odp', 8 * MB, false), false)
  assert.equal(shouldStreamViaBlobUrl('umo-editor', 'docx', 8 * MB, false), false)
  assert.equal(shouldStreamViaBlobUrl('univer-sheets', 'xlsx', 8 * MB, false), false)

  assert.equal(isStyledDocxPreviewExt('docx'), true)
  assert.equal(isStyledDocxPreviewExt('.DOCM'), true)
  assert.equal(isStyledDocxPreviewExt('doc'), false)
  assert.equal(isStyledDocxPreviewExt('odt'), false)

  // ONLYOFFICE supports exact headless ODF/OOXML/RTF/TXT targets and rejects CSV/MD/HTML
  assert.equal(validateOfficeSaveExtension('workbook', 'ods', 'onlyoffice').ok, true)
  assert.equal(validateOfficeSaveExtension('workbook', 'csv', 'onlyoffice').ok, false)
  assert.equal(validateOfficeSaveExtension('document', 'odt', 'onlyoffice').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'txt', 'onlyoffice').ok, true)
  assert.equal(validateOfficeSaveExtension('document', 'md', 'onlyoffice').ok, false)
  assert.equal(validateOfficeSaveExtension('document', 'html', 'onlyoffice').ok, false)
  assert.equal(validateOfficeSaveExtension('presentation', 'odp', 'onlyoffice').ok, true)
  assert.equal(isNativeModernOfficeExt('document', 'odt', 'onlyoffice'), true)
  assert.equal(isNativeModernOfficeExt('document', 'txt', 'onlyoffice'), true)
  assert.equal(validateOfficeSaveExtension('document', 'odt', 'umo-editor').ok, false)

  // All 10 ONLYOFFICE upgrade-on-save formats map to modern OOXML; native formats return null
  for (const [fam, ext, expected] of [
    ['document', 'doc', 'docx'],
    ['document', 'docm', 'docx'],
    ['document', 'dotx', 'docx'],
    ['document', 'dotm', 'docx'],
    ['document', 'docx', null],
    ['document', 'odt', null],
    ['document', 'rtf', null],
    ['workbook', 'xls', 'xlsx'],
    ['workbook', 'xlsb', 'xlsx'],
    ['workbook', 'xlsx', null],
    ['workbook', 'xlsm', null],
    ['workbook', 'ods', null],
    ['presentation', 'ppt', 'pptx'],
    ['presentation', 'pptm', 'pptx'],
    ['presentation', 'ppsx', 'pptx'],
    ['presentation', 'potx', 'pptx'],
    ['presentation', 'pptx', null],
    ['presentation', 'odp', null]
  ] as const) {
    assert.equal(
      onlyOfficePreferredSaveExt(fam, ext),
      expected,
      `onlyOfficePreferredSaveExt(${fam}, ${ext})`
    )
  }

  // Engine-aware Save As filters expose ODF for ONLYOFFICE and hide ODF for single-family engines
  const ooDocExts = officeSaveFilters('document', 'onlyoffice').flatMap((f) => f.extensions)
  assert.deepEqual(ooDocExts, ['docx', 'odt', 'rtf', 'txt'])
  const umoDocExts = officeSaveFilters('document', 'umo-editor').flatMap((f) => f.extensions)
  assert.deepEqual(umoDocExts, ['docx', 'rtf', 'md', 'html'])
  const ooWbExts = officeSaveFilters('workbook', 'onlyoffice').flatMap((f) => f.extensions)
  assert.deepEqual(ooWbExts, ['xlsx', 'xlsm', 'ods'])
  const ooPresExts = officeSaveFilters('presentation', 'onlyoffice').flatMap((f) => f.extensions)
  assert.deepEqual(ooPresExts, ['pptx', 'odp'])
})

test('docx-preview DOM sanitizer blocks javascript: links, remote images, dangerous tags, and inline on* handlers', () => {
  assert.equal(isSafeDocxLinkHref('https://example.com/spec'), true)
  assert.equal(isSafeDocxLinkHref('mailto:qa@example.com'), true)
  assert.equal(isSafeDocxLinkHref('#section-2'), true)
  assert.equal(isSafeDocxLinkHref('javascript:alert(1)'), false)
  assert.equal(isSafeDocxLinkHref('  java\tscript:alert(1)'), false)
  assert.equal(isSafeDocxLinkHref('file:///C:/Windows/win.ini'), false)
  assert.equal(isSafeDocxLinkHref('data:text/html,<script>alert(1)</script>'), false)

  assert.equal(isSafeDocxImageSrc('data:image/png;base64,AAAA'), true)
  assert.equal(isSafeDocxImageSrc('blob:http://tauri.localhost/123'), true)
  assert.equal(isSafeDocxImageSrc('https://tracker.evil.example/pixel.png'), false)
  assert.equal(isSafeDocxImageSrc('javascript:alert(1)'), false)

  // Minimal mock element tree verifying sanitizeDocxPreviewDom strips all unsafe nodes & attributes
  const makeMockEl = (tag: string, attrs: Record<string, string>) => {
    const map = new Map<string, string>(Object.entries(attrs))
    let removed = false
    const el: SanitizableElement & { isRemoved: () => boolean } = {
      tagName: tag.toUpperCase(),
      get attributes() {
        return [...map.entries()].map(([name, value]) => ({ name, value }))
      },
      getAttribute: (n) => map.get(n) ?? null,
      setAttribute: (n, v) => {
        map.set(n, v)
      },
      removeAttribute: (n) => {
        map.delete(n)
      },
      remove: () => {
        removed = true
      },
      querySelectorAll: () => [],
      isRemoved: () => removed
    }
    return el
  }

  const scriptEl = makeMockEl('script', {})
  const iframeEl = makeMockEl('iframe', { srcdoc: '<script>x</script>' })
  const evilLink = makeMockEl('a', { href: 'javascript:alert(1)', onclick: 'pwn()' })
  const safeLink = makeMockEl('a', { href: 'https://example.com', onmouseover: 'x()' })
  const anchorLink = makeMockEl('a', { href: '#toc' })
  const remoteImg = makeMockEl('img', { src: 'https://evil.example/a.png', onerror: 'x()' })
  const dataImg = makeMockEl('img', { src: 'data:image/png;base64,AAAA' })
  const children = [scriptEl, iframeEl, evilLink, safeLink, anchorLink, remoteImg, dataImg]

  const root: SanitizableElement = {
    tagName: 'DIV',
    attributes: [],
    getAttribute: () => null,
    setAttribute: () => {},
    removeAttribute: () => {},
    remove: () => {},
    querySelectorAll: (sel: string) => {
      if (sel === '*') return children.filter((c) => !c.isRemoved())
      const tags = new Set(sel.split(',').map((s) => s.trim().toLowerCase()))
      return children.filter((c) => tags.has(c.tagName.toLowerCase()))
    }
  }

  sanitizeDocxPreviewDom(root)

  assert.equal(scriptEl.isRemoved(), true)
  assert.equal(iframeEl.isRemoved(), true)
  assert.equal(evilLink.getAttribute('href'), null)
  assert.equal(evilLink.getAttribute('onclick'), null)
  assert.equal(safeLink.getAttribute('href'), 'https://example.com')
  assert.equal(safeLink.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(safeLink.getAttribute('onmouseover'), null)
  assert.equal(anchorLink.getAttribute('href'), '#toc')
  assert.equal(remoteImg.getAttribute('src'), null)
  assert.equal(remoteImg.getAttribute('onerror'), null)
  assert.equal(dataImg.getAttribute('src'), 'data:image/png;base64,AAAA')

  // Verify office-fallback.ts calls sanitizeDocxPreviewDom and intercepts external link clicks
  const fbSrc = readFileSync(
    new URL('../src/renderer/src/editor/modes/office/office-fallback.ts', import.meta.url),
    'utf8'
  )
  assert.ok(fbSrc.includes('sanitizeDocxPreviewDom(bodyHost)'))
  assert.ok(fbSrc.includes('ctx.openExternal(href)'))

  // Verify P1 #5 (empty text RTF) & P1 #6 (unconditional releaseActiveBlob) in office-frame.ts
  const frameSrc = readFileSync(
    new URL('../src/renderer/src/editor/modes/office/office-frame.ts', import.meta.url),
    'utf8'
  )
  assert.ok(frameSrc.includes("ctx.doc.kind === 'text' && (overrideText ?? ctx.doc.text ?? '').length === 0"))
  assert.ok(frameSrc.includes('saveFilters()'))
})
