import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strFromU8, strToU8, unzipSync } from 'fflate'
import { renderChartSvgMarkup, renderShapeSvgMarkup } from '../src/renderer/src/editor/modes/presentation/charts-svg.ts'
import { exportDeckToPdfBytes, renderSlideToSvgString } from '../src/renderer/src/editor/modes/presentation/export-deck.ts'
import {
  alignBoxes,
  boxesIntersect,
  computeRotationAngle,
  computeSnapGuides,
  distributeBoxes,
  resizeBoxWithHandle
} from '../src/renderer/src/editor/modes/presentation/geometry.ts'
import {
  applyLayoutToSlide,
  applyThemeToSlide,
  createNewDefaultDeck,
  createSlideFromLayout,
  getDeckTheme,
  makeDefaultChartElement,
  makeDefaultTableElement,
  makeParagraph,
  makeShapeElement,
  makeTextElement,
  plainTextOfParagraphs,
  searchDeck,
  serializeDeckOutlineToMarkdown,
  serializeSlideToMarkdown,
  SHAPE_KINDS,
  type ImageElement
} from '../src/renderer/src/editor/modes/presentation/model.ts'
import { parseOdpBytes, serializeOdpBytes } from '../src/renderer/src/editor/modes/presentation/odp-io.ts'
import {
  deckFromLegacyPpt,
  parsePptxBytes,
  resolveZipRelPath,
  serializePptxBytes
} from '../src/renderer/src/editor/modes/presentation/pptx-io.ts'

// Minimal valid 1x1 transparent PNG data URL for image roundtrip testing
const ONE_PX_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('empty .pptx bytes initialize a crisp 16:9 (960x540) Title Slide', async () => {
  const deck = await parsePptxBytes(new Uint8Array(0))
  assert.equal(deck.format, 'pptx')
  assert.equal(deck.widthPt, 960)
  assert.equal(deck.heightPt, 540)
  assert.equal(deck.slides.length, 1)
  assert.equal(deck.slides[0].layout, 'title')
  assert.ok(deck.slides[0].elements.length >= 2)
})

test('ECMA-376 .pptx generation & full roundtrip (size, multiple slides, formatted text, shapes, tables, charts, images, notes, hidden flag)', async () => {
  const theme = getDeckTheme('warm-editorial')
  const deck = createNewDefaultDeck('warm-editorial')
  deck.widthPt = 960
  deck.heightPt = 540

  // Slide 1: Title Slide + Speaker Notes
  const slide1 = deck.slides[0]
  slide1.notes = 'Welcome everyone.\nHighlight Q4 margin expansion.'
  const titleEl = slide1.elements[0]
  assert.equal(titleEl.type, 'text')
  titleEl.paragraphs = [
    {
      align: 'center',
      listType: 'none',
      runs: [
        {
          text: 'Byndery Studio ',
          fontSize: 42,
          bold: true,
          color: '#1C1917',
          fontFamily: 'Georgia'
        },
        {
          text: '2027',
          fontSize: 42,
          italic: true,
          underline: true,
          color: '#C2410C',
          fontFamily: 'Georgia'
        }
      ]
    }
  ]

  // Slide 2: Shapes, Bullets, Table, Image (marked hidden!)
  const slide2 = createSlideFromLayout('blank', theme, 960, 540)
  slide2.hidden = true
  slide2.notes = 'Backup appendix slide with detailed cohort table.'
  slide2.elements.push(
    makeTextElement({
      x: 60,
      y: 40,
      width: 400,
      height: 140,
      paragraphs: [
        makeParagraph('First bullet item', { listType: 'bullet', fontSize: 20, bold: true }),
        makeParagraph('Second bullet item', { listType: 'bullet', fontSize: 18 })
      ]
    }),
    makeShapeElement('diamond', { x: 520, y: 44, width: 160, height: 110 }, theme, {
      fill: '#FFEDD5',
      strokeColor: '#C2410C',
      strokeWidth: 2,
      paragraphs: [makeParagraph('Decision', { align: 'center', bold: true, fontSize: 16 })]
    }),
    makeShapeElement('line', { x: 700, y: 80, width: 160, height: 24 }, theme, {
      strokeColor: '#1D9470',
      strokeWidth: 3,
      lineStartCap: 'none',
      lineEndCap: 'arrow'
    }),
    makeDefaultTableElement({ x: 60, y: 210, width: 460, height: 220 }, theme, 3, 3)
  )
  const imgEl: ImageElement = {
    id: 'img-test-1',
    type: 'image',
    x: 560,
    y: 210,
    width: 240,
    height: 180,
    rotation: 0,
    opacity: 1,
    dataUrl: ONE_PX_PNG_DATA_URL,
    mimeType: 'image/png',
    mediaName: 'pixel.png',
    objectFit: 'contain',
    cornerRadius: 8,
    strokeColor: 'transparent',
    strokeWidth: 0,
    strokeDash: 'solid'
  }
  slide2.elements.push(imgEl)
  deck.slides.push(slide2)

  // Slide 3: Vector Chart Slide
  const slide3 = createSlideFromLayout('blank', theme, 960, 540)
  const chart = makeDefaultChartElement({ x: 100, y: 80, width: 760, height: 380 }, theme, 'column')
  chart.title = 'ARR Growth ($M)'
  chart.categories = ['2024', '2025', '2026']
  chart.series = [
    { name: 'Enterprise', values: [18, 34, 62] },
    { name: 'Self-Serve', values: [12, 21, 35] }
  ]
  slide3.elements.push(chart)
  deck.slides.push(slide3)

  // Serialize to ECMA-376 .pptx ZIP
  const pptxBytes = serializePptxBytes(deck)
  assert.ok(pptxBytes.byteLength > 2000)

  // Verify core ECMA-376 package entries exist
  const rawZip = unzipSync(pptxBytes)
  assert.ok(rawZip['[Content_Types].xml'])
  assert.ok(rawZip['_rels/.rels'])
  assert.ok(rawZip['ppt/presentation.xml'])
  assert.ok(rawZip['ppt/theme/theme1.xml'])
  assert.ok(rawZip['ppt/slideMasters/slideMaster1.xml'])
  assert.ok(rawZip['ppt/slideLayouts/slideLayout1.xml'])
  assert.ok(rawZip['ppt/slides/slide1.xml'])
  assert.ok(rawZip['ppt/slides/slide2.xml'])
  assert.ok(rawZip['ppt/slides/slide3.xml'])
  assert.ok(rawZip['ppt/notesSlides/notesSlide1.xml'])
  assert.ok(rawZip['ppt/charts/chart1.xml'])

  // Roundtrip parse via pptxtojson + zip metadata reader
  const reparsed = await parsePptxBytes(pptxBytes)
  assert.equal(reparsed.widthPt, 960)
  assert.equal(reparsed.heightPt, 540)
  assert.equal(reparsed.slides.length, 3)

  // Slide 1 verification
  assert.equal(reparsed.slides[0].hidden, false)
  assert.equal(reparsed.slides[0].notes, 'Welcome everyone.\nHighlight Q4 margin expansion.')
  const s1FirstText = reparsed.slides[0].elements.find((e) => e.type === 'text')
  assert.ok(s1FirstText && s1FirstText.type === 'text')
  assert.equal(plainTextOfParagraphs(s1FirstText.paragraphs), 'Byndery Studio 2027')
  assert.ok(s1FirstText.paragraphs[0].runs.some((r) => r.bold))
  assert.ok(s1FirstText.paragraphs[0].runs.some((r) => r.italic))

  // Slide 2 verification (hidden flag, notes, diamond shape, line arrow, table, image)
  const rs2 = reparsed.slides[1]
  assert.equal(rs2.hidden, true)
  assert.equal(rs2.notes, 'Backup appendix slide with detailed cohort table.')
  assert.ok(rs2.elements.some((e) => e.type === 'shape' && e.shapeKind === 'diamond'))
  assert.ok(rs2.elements.some((e) => e.type === 'shape' && e.shapeKind === 'line' && e.lineEndCap === 'arrow'))
  const rTable = rs2.elements.find((e) => e.type === 'table')
  assert.ok(rTable && rTable.type === 'table')
  assert.equal(rTable.rows.length, 3)
  assert.equal(rTable.rows[0][0].text, 'Header 1')
  assert.ok(rs2.elements.some((e) => e.type === 'image' && e.dataUrl.startsWith('data:image/png;base64,')))

  // Slide 3 verification (chart series & categories)
  const rs3 = reparsed.slides[2]
  const rChart = rs3.elements.find((e) => e.type === 'chart')
  assert.ok(rChart && rChart.type === 'chart')
  assert.equal(rChart.chartKind, 'column')
  assert.equal(rChart.title, 'ARR Growth ($M)')
  assert.deepEqual(rChart.categories, ['2024', '2025', '2026'])
  assert.equal(rChart.series.length, 2)
  assert.equal(rChart.series[0].name, 'Enterprise')
  assert.deepEqual(rChart.series[0].values, [18, 34, 62])
})

test('lossless partial .pptx edit preserves untouched slide XML byte-for-byte while patching edited & added slides', async () => {
  // Build an initial 2-slide deck and inject a custom XML comment / marker into slide1.xml
  const baseDeck = createNewDefaultDeck('slate-light')
  baseDeck.slides.push(createSlideFromLayout('title-content', getDeckTheme('slate-light'), 960, 540))
  const initialBytes = serializePptxBytes(baseDeck)

  // Inject a sentinel XML comment into ppt/slides/slide1.xml to simulate complex untouched OOXML (e.g. animations/3D)
  const tamperedZip = unzipSync(initialBytes)
  const sentinelComment = '<!-- PRESERVED_UNTOUCHED_OOXML_ANIMATION_TIMELINE -->'
  const origSlide1Xml = strFromU8(tamperedZip['ppt/slides/slide1.xml']) + sentinelComment
  tamperedZip['ppt/slides/slide1.xml'] = strToU8(origSlide1Xml)
  const { zipSync } = await import('fflate')
  const customBytes = zipSync(tamperedZip)

  // Parse the deck; both slides start clean (`dirty: false`)
  const loaded = await parsePptxBytes(customBytes)
  assert.equal(loaded.slides.length, 2)
  assert.equal(loaded.slides[0].dirty, false)
  assert.equal(loaded.slides[1].dirty, false)

  // Modify ONLY slide 2 and append a new slide 3, leaving slide 1 completely untouched!
  const s2Title = loaded.slides[1].elements.find((e) => e.type === 'text')
  assert.ok(s2Title && s2Title.type === 'text')
  s2Title.paragraphs = [makeParagraph('Updated Slide 2 Headline', { fontSize: 32, bold: true })]
  loaded.slides[1].dirty = true
  loaded.slides[1].notes = 'Added speaker note on slide 2'

  const slide3 = createSlideFromLayout('section', getDeckTheme('slate-light'), 960, 540, {
    title: 'Newly Appended Chapter'
  })
  loaded.slides.push(slide3)

  // Save partial edit
  const savedBytes = serializePptxBytes(loaded)
  const savedZip = unzipSync(savedBytes)

  // Slide 1 MUST be byte-for-byte identical to `origSlide1Xml` (including our sentinel comment!)
  assert.equal(strFromU8(savedZip['ppt/slides/slide1.xml']), origSlide1Xml)

  // And re-parsing the saved deck shows all 3 slides with slide 2's updated headline & notes!
  const reloaded = await parsePptxBytes(savedBytes)
  assert.equal(reloaded.slides.length, 3)
  assert.equal(reloaded.slides[1].notes, 'Added speaker note on slide 2')
  const reloadedS2Text = reloaded.slides[1].elements
    .filter((e) => e.type === 'text')
    .map((e) => plainTextOfParagraphs(e.paragraphs))
    .join(' ')
  assert.ok(reloadedS2Text.includes('Updated Slide 2 Headline'))
})

test('ODF .odp ZIP generation & full roundtrip (mimetype, dimensions, text, shapes, tables, charts, images, notes, hidden)', () => {
  const theme = getDeckTheme('nordic-blueprint')
  const deck = createNewDefaultDeck('nordic-blueprint')
  deck.format = 'odp'
  deck.widthPt = 720
  deck.heightPt = 540

  deck.slides[0].notes = 'ODF speaker notes line 1\nLine 2'

  const slide2 = createSlideFromLayout('blank', theme, 720, 540)
  slide2.hidden = true
  slide2.elements.push(
    makeShapeElement('callout', { x: 50, y: 40, width: 220, height: 110 }, theme, {
      paragraphs: [makeParagraph('ODF Callout Label', { align: 'center', bold: true })]
    }),
    makeShapeElement('line', { x: 300, y: 80, width: 140, height: 24 }, theme, {
      lineStartCap: 'dot',
      lineEndCap: 'arrow'
    }),
    makeDefaultTableElement({ x: 50, y: 180, width: 320, height: 160 }, theme, 3, 2),
    makeDefaultChartElement({ x: 390, y: 180, width: 290, height: 200 }, theme, 'doughnut'),
    {
      id: 'odp-img-1',
      type: 'image',
      x: 480,
      y: 40,
      width: 160,
      height: 110,
      rotation: 0,
      opacity: 1,
      dataUrl: ONE_PX_PNG_DATA_URL,
      mimeType: 'image/png',
      objectFit: 'contain',
      cornerRadius: 0,
      strokeColor: 'transparent',
      strokeWidth: 0,
      strokeDash: 'solid'
    }
  )
  deck.slides.push(slide2)

  const odpBytes = serializeOdpBytes(deck)
  const odpZip = unzipSync(odpBytes)
  assert.equal(strFromU8(odpZip['mimetype']), 'application/vnd.oasis.opendocument.presentation')
  assert.ok(odpZip['META-INF/manifest.xml'])
  assert.ok(odpZip['styles.xml'])
  assert.ok(odpZip['content.xml'])

  const parsed = parseOdpBytes(odpBytes)
  assert.equal(parsed.format, 'odp')
  assert.equal(parsed.widthPt, 720)
  assert.equal(parsed.heightPt, 540)
  assert.equal(parsed.slides.length, 2)
  assert.equal(parsed.slides[0].notes, 'ODF speaker notes line 1\nLine 2')
  assert.equal(parsed.slides[1].hidden, true)
  assert.ok(parsed.slides[1].elements.some((e) => e.type === 'shape' && e.shapeKind === 'callout'))
  assert.ok(parsed.slides[1].elements.some((e) => e.type === 'shape' && e.shapeKind === 'line' && e.lineEndCap === 'arrow'))
  assert.ok(parsed.slides[1].elements.some((e) => e.type === 'table'))
  assert.ok(parsed.slides[1].elements.some((e) => e.type === 'chart' && e.chartKind === 'doughnut'))
  assert.ok(parsed.slides[1].elements.some((e) => e.type === 'image'))
})

test('legacy .ppt payload converts cleanly to interactive slides and exports to .pptx & .pdf', async () => {
  const deck = deckFromLegacyPpt({
    widthPt: 720,
    heightPt: 540,
    warnings: [],
    slides: [
      { title: 'Legacy Title', bullets: ['1997 Deck Subtitle'], notes: 'Intro note' },
      {
        title: 'Architecture Points',
        bullets: ['Fast OLE2 extraction', 'Editable modern vector objects'],
        notes: 'Slide 2 note',
        imageDataUrl: ONE_PX_PNG_PNG_SAFE()
      }
    ]
  })
  assert.equal(deck.format, 'ppt')
  assert.equal(deck.slides.length, 2)
  assert.equal(deck.slides[1].notes, 'Slide 2 note')
  assert.ok(deck.slides[1].elements.some((e) => e.type === 'image'))

  const asPptx = serializePptxBytes(deck)
  const reparsed = await parsePptxBytes(asPptx)
  assert.equal(reparsed.slides.length, 2)

  const pdfBytes = await exportDeckToPdfBytes(deck)
  assert.ok(pdfBytes.byteLength > 500)
  assert.equal(strFromU8(pdfBytes.subarray(0, 5)), '%PDF-')
})

function ONE_PX_PNG_PNG_SAFE(): string {
  return ONE_PX_PNG_DATA_URL
}

test('Slide-to-Markdown serialization, deck search, layouts, themes & vector SVG rendering', () => {
  const theme = getDeckTheme('obsidian-mint')
  const slide = createSlideFromLayout('title-content', theme, 960, 540, {
    title: 'Quarterly Review',
    bullets: ['Revenue grew 48% YoY', 'Net retention reached 124%']
  })
  slide.elements.push(
    makeDefaultTableElement({ x: 72, y: 280, width: 400, height: 180 }, theme, 2, 2),
    makeDefaultChartElement({ x: 500, y: 280, width: 380, height: 180 }, theme, 'line')
  )
  slide.notes = 'Emphasize enterprise expansion.'

  const md = serializeSlideToMarkdown(slide, 0)
  assert.ok(md.includes('## Slide 1: Quarterly Review'))
  assert.ok(md.includes('- Revenue grew 48% YoY'))
  assert.ok(md.includes('| Header 1 | Header 2 |'))
  assert.ok(md.includes('### Chart: Quarterly Performance (line)'))
  assert.ok(md.includes('> **Speaker Notes:**'))
  assert.ok(md.includes('> Emphasize enterprise expansion.'))

  // All 10 vector shape kinds & 5 chart kinds render valid SVG
  for (const sk of SHAPE_KINDS) {
    const shp = makeShapeElement(sk.id, { x: 10, y: 10, width: 120, height: 80 }, theme)
    const svg = renderShapeSvgMarkup(shp)
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'))
  }
  for (const ck of ['column', 'bar', 'line', 'pie', 'doughnut'] as const) {
    const cht = makeDefaultChartElement({ x: 0, y: 0, width: 320, height: 220 }, theme, ck)
    const svg = renderChartSvgMarkup(cht)
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'))
  }

  const deck = {
    format: 'pptx' as const,
    widthPt: 960,
    heightPt: 540,
    themeId: theme.id,
    slides: [slide]
  }
  const slideSvg = renderSlideToSvgString(slide, deck)
  assert.ok(slideSvg.includes('<svg ') && slideSvg.includes('Quarterly Review'))

  const outlineMd = serializeDeckOutlineToMarkdown(deck, 'Q4 Deck')
  assert.ok(outlineMd.startsWith('# Q4 Deck'))

  const hits = searchDeck(deck, 'retention')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].slideIndex, 0)

  const noteHits = searchDeck(deck, 'enterprise')
  assert.equal(noteHits.length, 1)
  assert.equal(noteHits[0].source, 'notes')

  // Switching layouts preserves headline and visual objects
  applyLayoutToSlide(slide, 'two-column', theme, 960, 540)
  assert.equal(slide.layout, 'two-column')
  assert.ok(serializeSlideToMarkdown(slide, 0).includes('Quarterly Review'))

  applyThemeToSlide(slide, getDeckTheme('sandstone'), theme)
  assert.equal(slide.background.kind, 'solid')
})

test('snap-guide, resize, rotation, alignment & distribution geometry math', () => {
  // 1. Snap to slide center (480, 270 on 960x540)
  const snapCenter = computeSnapGuides(
    { x: 378, y: 218, width: 200, height: 100 }, // center is (478, 268), within 5pt of (480, 270)
    [],
    960,
    540,
    5
  )
  assert.equal(snapCenter.snappedX, true)
  assert.equal(snapCenter.snappedY, true)
  assert.equal(snapCenter.x, 380)
  assert.equal(snapCenter.y, 220)
  assert.ok(snapCenter.guides.some((g) => g.orientation === 'vertical' && g.source === 'slide-center' && g.position === 480))
  assert.ok(snapCenter.guides.some((g) => g.orientation === 'horizontal' && g.source === 'slide-center' && g.position === 270))

  // 2. Snap to peer element left edge
  const snapPeer = computeSnapGuides(
    { x: 103, y: 300, width: 140, height: 60 },
    [{ x: 100, y: 80, width: 220, height: 90 }],
    960,
    540,
    5
  )
  assert.equal(snapPeer.x, 100)
  assert.ok(snapPeer.guides.some((g) => g.source === 'object' && g.position === 100))

  // 3. Resize handles with aspect lock
  const resized = resizeBoxWithHandle(
    { x: 100, y: 100, width: 200, height: 100 },
    'se',
    100,
    20,
    { lockAspect: true }
  )
  assert.equal(resized.width, 300)
  assert.equal(resized.height, 150)

  // 4. Rotation handle snapping to 15 deg increments
  assert.equal(computeRotationAngle(100, 100, 200, 100, true), 90)
  assert.equal(computeRotationAngle(100, 100, 152, 48, true), 45)

  // 5. Multi-object align & distribute
  const boxes = [
    { id: 'a', x: 50, y: 40, width: 100, height: 60 },
    { id: 'b', x: 210, y: 120, width: 100, height: 60 },
    { id: 'c', x: 550, y: 80, width: 100, height: 60 }
  ]
  const topAligned = alignBoxes(boxes, 'top', 960, 540)
  assert.equal(topAligned.get('a')?.y, 40)
  assert.equal(topAligned.get('b')?.y, 40)
  assert.equal(topAligned.get('c')?.y, 40)

  const distributed = distributeBoxes(boxes, 'horizontal')
  // Span is 50..(550+100=650) = 600; total widths = 300; remaining 300 / 2 gaps = 150 gap -> x = 50, 300, 550
  assert.equal(distributed.get('a')?.x, 50)
  assert.equal(distributed.get('b')?.x, 300)
  assert.equal(distributed.get('c')?.x, 550)

  assert.equal(
    boxesIntersect({ x: 10, y: 10, width: 100, height: 100 }, { x: 80, y: 80, width: 50, height: 50 }),
    true
  )
  assert.equal(
    boxesIntersect({ x: 10, y: 10, width: 40, height: 40 }, { x: 80, y: 80, width: 50, height: 50 }),
    false
  )
})

test('all 7 slide layouts, all 6 curated themes, gradient backgrounds, and pie/bar/line chart OOXML roundtrips', async () => {
  const layoutIds = [
    'title',
    'section',
    'title-content',
    'two-column',
    'comparison',
    'title-visual',
    'blank'
  ] as const
  const themeIds = [
    'slate-light',
    'warm-editorial',
    'obsidian-mint',
    'nordic-blueprint',
    'sandstone',
    'high-contrast-dark'
  ] as const

  const deck = createNewDefaultDeck('obsidian-mint')
  deck.slides = []

  layoutIds.forEach((lid, i) => {
    const th = getDeckTheme(themeIds[i % themeIds.length])
    const s = createSlideFromLayout(lid, th, 960, 540)
    if (i === 0) {
      s.background = {
        kind: 'gradient',
        angleDeg: 135,
        stops: [
          { offset: 0, color: '#111317' },
          { offset: 1, color: '#1A2634' }
        ]
      }
    }
    deck.slides.push(s)
  })

  // Append a slide with horizontal Bar, Line, and Doughnut charts
  const chartSlide = createSlideFromLayout('blank', getDeckTheme('slate-light'), 960, 540)
  chartSlide.elements.push(
    makeDefaultChartElement({ x: 40, y: 40, width: 280, height: 220 }, getDeckTheme('slate-light'), 'bar'),
    makeDefaultChartElement({ x: 340, y: 40, width: 280, height: 220 }, getDeckTheme('slate-light'), 'line'),
    makeDefaultChartElement({ x: 640, y: 40, width: 280, height: 220 }, getDeckTheme('slate-light'), 'doughnut')
  )
  deck.slides.push(chartSlide)

  const bytes = serializePptxBytes(deck)
  const parsed = await parsePptxBytes(bytes)
  assert.equal(parsed.slides.length, 8)
  assert.equal(parsed.slides[0].background.kind, 'gradient')

  const parsedCharts = parsed.slides[7].elements.filter((e) => e.type === 'chart')
  assert.equal(parsedCharts.length, 3)
  assert.deepEqual(
    parsedCharts.map((c) => c.chartKind),
    ['bar', 'line', 'doughnut']
  )

  // Reorder slides (swap slide 2 and slide 3) and delete slide 7 while keeping untouched slides intact
  const reordered = [parsed.slides[0], parsed.slides[2], parsed.slides[1], ...parsed.slides.slice(3, 6), parsed.slides[7]]
  parsed.slides = reordered
  const reSaved = serializePptxBytes(parsed)
  const reParsed = await parsePptxBytes(reSaved)
  assert.equal(reParsed.slides.length, 7)

  // Verify rooted and relative OPC relationship targets resolve cleanly
  assert.equal(resolveZipRelPath('ppt/presentation.xml', '/ppt/slides/slide1.xml'), 'ppt/slides/slide1.xml')
  assert.equal(resolveZipRelPath('ppt/presentation.xml', 'slides/slide1.xml'), 'ppt/slides/slide1.xml')
  assert.equal(resolveZipRelPath('ppt/presentation.xml', './slides/slide1.xml'), 'ppt/slides/slide1.xml')
  assert.equal(resolveZipRelPath('ppt/slides/slide1.xml', '../notesSlides/notesSlide1.xml'), 'ppt/notesSlides/notesSlide1.xml')
})

