import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SVG_ALLOWED_URI_RE,
  VECTOR_SVG_SANITIZE_CONFIG,
  buildVectorAgentReference,
  detectVectorDiagramKind,
  ensureSvgNamespaces,
  formatSvgSource,
  inspectMermaidMetadata,
  inspectSvgMetadata,
  isVectorDiagramExtension,
  parseSvgLengthPx,
  parseViewBox,
  sanitizeSvgMarkup
} from '../src/renderer/src/editor/modes/vector-diagram/model.ts'

test('detectVectorDiagramKind and isVectorDiagramExtension match .svg, .mmd, and .mermaid', () => {
  assert.equal(detectVectorDiagramKind('/repo/assets/logo.svg'), 'svg')
  assert.equal(detectVectorDiagramKind('C:\\docs\\flow.MMD'), 'mermaid')
  assert.equal(detectVectorDiagramKind('arch.mermaid'), 'mermaid')
  assert.equal(detectVectorDiagramKind('readme.md'), null)

  assert.equal(isVectorDiagramExtension('svg'), true)
  assert.equal(isVectorDiagramExtension('.mmd'), true)
  assert.equal(isVectorDiagramExtension('MERMAID'), true)
  assert.equal(isVectorDiagramExtension('png'), false)
})

test('parseSvgLengthPx and parseViewBox handle CSS units, commas, and invalid values', () => {
  assert.equal(parseSvgLengthPx('120'), 120)
  assert.equal(parseSvgLengthPx('240px'), 240)
  assert.equal(parseSvgLengthPx('1in'), 96)
  assert.equal(parseSvgLengthPx('100%'), null)
  assert.equal(parseSvgLengthPx('-10'), null)

  const vb = parseViewBox('0, 0, 640, 480')
  assert.deepEqual(vb, { minX: 0, minY: 0, width: 640, height: 480, raw: '0, 0, 640, 480' })
  assert.equal(parseViewBox('0 0 0 100'), null)
})

test('inspectSvgMetadata extracts dimensions, title, element counts, palette colors, and security warnings', () => {
  const sample = `
    <svg viewBox="0 0 200 100" width="400px" xmlns="http://www.w3.org/2000/svg">
      <title>Byndery Badge</title>
      <desc>Test graphic</desc>
      <rect x="0" y="0" width="200" height="100" fill="#1f8a6d" stroke="rgb(20, 20, 20)" />
      <path d="M10 10 L190 90" stroke="#ffffff" fill="none" />
      <script>alert(1)</script>
    </svg>
  `
  const meta = inspectSvgMetadata(sample)
  assert.equal(meta.hasRootSvg, true)
  assert.equal(meta.syntaxWarning, null)
  assert.equal(meta.resolvedWidth, 400)
  assert.equal(meta.resolvedHeight, 200) // inferred proportionally from viewBox!
  assert.equal(meta.title, 'Byndery Badge')
  assert.equal(meta.desc, 'Test graphic')
  assert.equal(meta.elementCounts.rect, 1)
  assert.equal(meta.elementCounts.path, 1)
  assert.ok(meta.colors.includes('#1F8A6D'))
  assert.ok(meta.colors.includes('#FFFFFF'))
  assert.ok(meta.colors.includes('rgb(20, 20, 20)'))
  assert.ok(meta.securityWarnings.some((w) => w.includes('<script>')))
})

test('inspectSvgMetadata catches missing or unclosed root <svg> without throwing', () => {
  const unclosed = inspectSvgMetadata('<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/>')
  assert.equal(unclosed.hasRootSvg, true)
  assert.ok(unclosed.syntaxWarning?.includes('Unclosed'))

  const notSvg = inspectSvgMetadata('<div>hello</div>')
  assert.equal(notSvg.hasRootSvg, false)
  assert.ok(notSvg.syntaxWarning?.includes('Missing root'))
})

test('inspectMermaidMetadata recognizes diagram types, comments, frontmatter, and edges', () => {
  const mmd = [
    '---',
    'title: Request Flow',
    '---',
    '%% comment line',
    'sequenceDiagram',
    '  Client->>API: POST /jobs',
    '  API-->>Client: 202 Accepted'
  ].join('\n')

  const meta = inspectMermaidMetadata(mmd)
  assert.equal(meta.diagramType, 'Sequence Diagram')
  assert.equal(meta.commentLines, 1)
  assert.equal(meta.estimatedEdges, 2)
  assert.equal(meta.lineCount, 7)

  assert.equal(inspectMermaidMetadata('flowchart LR\n  A --> B\n  B --> C').diagramType, 'Flowchart')
  assert.equal(inspectMermaidMetadata('erDiagram\n  USER ||--o{ ORDER : places').diagramType, 'ER Diagram')
})

test('ensureSvgNamespaces and sanitizeSvgMarkup inject xmlns and resolve viewBox/percentage dimensions', () => {
  const minimal = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" xlink:href="#a"/></svg>'
  const withNs = ensureSvgNamespaces(minimal, { explicitSize: { width: 64, height: 64 } })
  assert.ok(withNs.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(withNs.includes('xmlns:xlink="http://www.w3.org/1999/xlink"'))
  assert.ok(withNs.includes('width="64"'))
  assert.ok(withNs.includes('height="64"'))

  // Mermaid emits width="100%" without explicit pixel height; resolveViewBoxSize converts it for <img>
  const mermaidSvg = '<svg width="100%" viewBox="0 0 512 240"><g></g></svg>'
  const resolved = ensureSvgNamespaces(mermaidSvg, { resolveViewBoxSize: true })
  assert.ok(resolved.includes('width="512"'))
  assert.ok(resolved.includes('height="240"'))

  const fakePurify = {
    sanitize: (s: string) => s.replace(/<script[\s\S]*?<\/script>/gi, '')
  }
  const clean = sanitizeSvgMarkup('<svg viewBox="0 0 240 120"><script>evil()</script><rect width="10" height="10"/></svg>', fakePurify)
  assert.ok(!clean.includes('<script>'))
  assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(clean.includes('width="240"'))
  assert.ok(clean.includes('height="120"'))
})

test('VECTOR_SVG_SANITIZE_CONFIG ALLOWED_URI_REGEXP preserves SVG/Mermaid attributes while blocking external & script URIs', () => {
  const re = VECTOR_SVG_SANITIZE_CONFIG.ALLOWED_URI_REGEXP
  assert.ok(re instanceof RegExp)
  assert.equal(re, SVG_ALLOWED_URI_RE)

  // Mirror DOMPurify purify.es.mjs:2249 whitespace compaction before IS_ALLOWED_URI test
  const compact = (v: string): string =>
    v.replace(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g, '')

  const mustPreserve = [
    '0 0 240 120',                    // viewBox
    '240',                            // width
    '120px',                          // height
    '100%',                           // width="100%"
    'M10 10 L200 100 Z',              // path d
    'translate(10, 20) scale(1.25)',  // transform
    'url(#bg)',                       // fill="url(#bg)"
    'url(#arrowhead)',                // marker-end
    '#1f8a6d',                        // hex color
    'rgb(31, 138, 109)',              // rgb color
    'none',                           // paint keyword
    'middle',                         // text-anchor
    'xMidYMid meet',                  // preserveAspectRatio
    '14px',                           // font-size
    '#grad1',                         // local fragment href
    'data:image/png;base64,iVBORw0KGgo='
  ]
  for (const val of mustPreserve) {
    assert.equal(re.test(compact(val)), true, `SVG attribute value should be allowed: ${val}`)
  }

  const mustBlock = [
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example/tracker.png',
    'http://evil.example/payload.svg'
  ]
  for (const val of mustBlock) {
    assert.equal(re.test(compact(val)), false, `Unsafe/external URI must be blocked: ${val}`)
  }
})

test('formatSvgSource indents nested tags while preserving <text> content', () => {
  const raw = '<svg viewBox="0 0 100 100"><g><rect width="10" height="10"/><text x="5" y="15">Hello   World</text></g></svg>'
  const formatted = formatSvgSource(raw, 2)
  assert.ok(formatted.includes('  <g>\n    <rect'))
  assert.ok(formatted.includes('<text x="5" y="15">Hello   World</text>'))
  assert.ok(formatted.endsWith('\n'))
})

test('buildVectorAgentReference formats whole-file and line-range agent citations', () => {
  assert.equal(buildVectorAgentReference('docs/arch.mmd', 'mermaid', null), '@docs/arch.mmd')
  assert.equal(
    buildVectorAgentReference('docs\\arch.mmd', 'mermaid', {
      startLine: 4,
      endLine: 4,
      startCol: 1,
      endCol: 10,
      text: 'A --> B',
      isEmpty: false
    }),
    '@docs/arch.mmd#L4'
  )
  assert.equal(
    buildVectorAgentReference('assets/icon.svg', 'svg', {
      startLine: 2,
      endLine: 8,
      startCol: 1,
      endCol: 5,
      text: '<g>...</g>',
      isEmpty: false
    }),
    '@assets/icon.svg#L2-L8'
  )
})
