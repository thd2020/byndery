// Presentation & Slide Studio core data model, 6 curated editorial/studio themes,
// 7 slide layout templates, Markdown serialization for Claude Code / MCP (@file#slideN),
// deck-wide search, and undo/redo snapshot cloning.

export const EMU_PER_PT = 12700

export type PresentationFormat = 'pptx' | 'odp' | 'ppt'

export type SlideLayoutKind =
  | 'title'
  | 'section'
  | 'title-content'
  | 'two-column'
  | 'comparison'
  | 'title-visual'
  | 'blank'

export interface SlideLayoutMeta {
  id: SlideLayoutKind
  label: string
  description: string
}

export const SLIDE_LAYOUTS: readonly SlideLayoutMeta[] = [
  { id: 'title', label: 'Title Slide', description: 'Centered hero headline and subtitle' },
  { id: 'section', label: 'Section Header', description: 'Bold chapter divider with kicker' },
  { id: 'title-content', label: 'Title & Content', description: 'Headline with structured body points' },
  { id: 'two-column', label: 'Two Column', description: 'Balanced side-by-side content columns' },
  { id: 'comparison', label: 'Comparison', description: 'Contrasting cards with headers' },
  { id: 'title-visual', label: 'Title & Visual', description: 'Narrative column paired with visual frame' },
  { id: 'blank', label: 'Blank', description: 'Clean stage for freeform composition' }
]

export type DeckThemeId =
  | 'slate-light'
  | 'warm-editorial'
  | 'obsidian-mint'
  | 'nordic-blueprint'
  | 'sandstone'
  | 'high-contrast-dark'

export interface DeckTheme {
  id: DeckThemeId
  name: string
  dark: boolean
  background: string
  surface: string
  surfaceAlt: string
  titleColor: string
  bodyColor: string
  mutedColor: string
  accent: string
  accentSoft: string
  border: string
  headingFont: string
  bodyFont: string
  chartPalette: string[]
}

export const DECK_THEMES: readonly DeckTheme[] = [
  {
    id: 'slate-light',
    name: 'Slate Light',
    dark: false,
    background: '#FFFFFF',
    surface: '#F4F6F9',
    surfaceAlt: '#E9EEF5',
    titleColor: '#0F172A',
    bodyColor: '#334155',
    mutedColor: '#64748B',
    accent: '#0D9488',
    accentSoft: '#CCFBF1',
    border: '#CBD5E1',
    headingFont: 'Segoe UI',
    bodyFont: 'Segoe UI',
    chartPalette: ['#0D9488', '#2563EB', '#D97706', '#E11D48', '#475569', '#059669']
  },
  {
    id: 'warm-editorial',
    name: 'Warm Editorial',
    dark: false,
    background: '#FAF7F2',
    surface: '#F0EBE1',
    surfaceAlt: '#E6DFD1',
    titleColor: '#1C1917',
    bodyColor: '#44403C',
    mutedColor: '#78716C',
    accent: '#C2410C',
    accentSoft: '#FFEDD5',
    border: '#D6D0C4',
    headingFont: 'Georgia',
    bodyFont: 'Segoe UI',
    chartPalette: ['#C2410C', '#1D9470', '#B45309', '#334155', '#9F1239', '#4D7C0F']
  },
  {
    id: 'obsidian-mint',
    name: 'Obsidian Mint',
    dark: true,
    background: '#111317',
    surface: '#1A1E25',
    surfaceAlt: '#232933',
    titleColor: '#F1F5F9',
    bodyColor: '#CBD5E1',
    mutedColor: '#94A3B8',
    accent: '#2BB68B',
    accentSoft: '#15382E',
    border: '#2E3644',
    headingFont: 'Segoe UI',
    bodyFont: 'Segoe UI',
    chartPalette: ['#2BB68B', '#38BDF8', '#F59E0B', '#FB7185', '#A3E635', '#94A3B8']
  },
  {
    id: 'nordic-blueprint',
    name: 'Nordic Blueprint',
    dark: false,
    background: '#F3F6FA',
    surface: '#E6ECF5',
    surfaceAlt: '#D8E2F0',
    titleColor: '#0B192C',
    bodyColor: '#273B56',
    mutedColor: '#5B708B',
    accent: '#1D4ED8',
    accentSoft: '#DBEAFE',
    border: '#C3D0E3',
    headingFont: 'Segoe UI',
    bodyFont: 'Segoe UI',
    chartPalette: ['#1D4ED8', '#0EA5E9', '#0D9488', '#EA580C', '#334155', '#64748B']
  },
  {
    id: 'sandstone',
    name: 'Sandstone',
    dark: false,
    background: '#F4EFE6',
    surface: '#EAE2D5',
    surfaceAlt: '#DFD5C5',
    titleColor: '#231F1D',
    bodyColor: '#4A433E',
    mutedColor: '#786E65',
    accent: '#158058',
    accentSoft: '#D1FAE5',
    border: '#CFC4B2',
    headingFont: 'Georgia',
    bodyFont: 'Segoe UI',
    chartPalette: ['#158058', '#B45309', '#1E3A8A', '#BE123C', '#57534E', '#0F766E']
  },
  {
    id: 'high-contrast-dark',
    name: 'High-Contrast Dark',
    dark: true,
    background: '#090A0C',
    surface: '#15171C',
    surfaceAlt: '#20242C',
    titleColor: '#FFFFFF',
    bodyColor: '#E2E8F0',
    mutedColor: '#94A3B8',
    accent: '#10B981',
    accentSoft: '#064E3B',
    border: '#343A46',
    headingFont: 'Segoe UI',
    bodyFont: 'Segoe UI',
    chartPalette: ['#10B981', '#FACC15', '#38BDF8', '#F43F5E', '#FB923C', '#E2E8F0']
  }
]

export function getDeckTheme(id?: DeckThemeId | string): DeckTheme {
  return DECK_THEMES.find((t) => t.id === id) ?? DECK_THEMES[0]
}

export type SlideBackground =
  | { kind: 'solid'; color: string }
  | { kind: 'gradient'; angleDeg: number; stops: { offset: number; color: string }[] }
  | { kind: 'image'; dataUrl: string; opacity?: number; mediaPath?: string }

export type TextAlign = 'left' | 'center' | 'right'
export type VerticalAlign = 'top' | 'middle' | 'bottom'
export type StrokeDash = 'solid' | 'dashed' | 'dotted'

export interface RichTextRun {
  text: string
  fontFamily?: string
  fontSize: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color: string
  highlight?: string
}

export interface RichParagraph {
  align: TextAlign
  listType?: 'none' | 'bullet' | 'number'
  level?: number
  lineHeight?: number
  spaceAfterPt?: number
  runs: RichTextRun[]
}

export type ShapeKind =
  | 'rect'
  | 'roundRect'
  | 'pill'
  | 'ellipse'
  | 'triangle'
  | 'diamond'
  | 'callout'
  | 'rightArrow'
  | 'star'
  | 'line'

export const SHAPE_KINDS: readonly { id: ShapeKind; label: string }[] = [
  { id: 'rect', label: 'Rectangle' },
  { id: 'roundRect', label: 'Rounded Rectangle' },
  { id: 'pill', label: 'Pill' },
  { id: 'ellipse', label: 'Ellipse / Circle' },
  { id: 'triangle', label: 'Triangle' },
  { id: 'diamond', label: 'Diamond' },
  { id: 'callout', label: 'Callout' },
  { id: 'rightArrow', label: 'Right Arrow' },
  { id: 'star', label: 'Star' },
  { id: 'line', label: 'Line / Arrow' }
]

export type LineCapKind = 'none' | 'arrow' | 'dot'

export interface SlideElementBase {
  id: string
  name?: string
  x: number
  y: number
  width: number
  height: number
  rotation: number
  opacity: number
  groupId?: string
  locked?: boolean
}

export interface TextElement extends SlideElementBase {
  type: 'text'
  role?: 'title' | 'subtitle' | 'body' | 'caption'
  paragraphs: RichParagraph[]
  fill: string
  fillOpacity: number
  strokeColor: string
  strokeWidth: number
  strokeDash: StrokeDash
  cornerRadius: number
  padding: number
  vAlign: VerticalAlign
}

export interface ShapeElement extends SlideElementBase {
  type: 'shape'
  shapeKind: ShapeKind
  fill: string
  fillOpacity: number
  strokeColor: string
  strokeWidth: number
  strokeDash: StrokeDash
  cornerRadius: number
  lineStartCap?: LineCapKind
  lineEndCap?: LineCapKind
  /** Preserves arbitrary imported preset/custom OOXML SVG paths cleanly. */
  customSvgPath?: string
  customViewBox?: { x: number; y: number; width: number; height: number }
  paragraphs: RichParagraph[]
  padding: number
  vAlign: VerticalAlign
}

export interface ImageElement extends SlideElementBase {
  type: 'image'
  dataUrl: string
  mimeType: string
  mediaName?: string
  naturalWidth?: number
  naturalHeight?: number
  objectFit: 'contain' | 'cover'
  cornerRadius: number
  strokeColor: string
  strokeWidth: number
  strokeDash: StrokeDash
  alt?: string
}

export interface TableCellModel {
  text: string
  align?: TextAlign
  bold?: boolean
  color?: string
  fill?: string
  rowSpan?: number
  colSpan?: number
}

export interface TableElement extends SlideElementBase {
  type: 'table'
  rows: TableCellModel[][]
  /** Relative column proportions (summing to ~1 or pt widths). */
  colWidths: number[]
  rowHeights: number[]
  headerRow: boolean
  stripedRows: boolean
  borderColor: string
  headerFill: string
  headerColor: string
  cellFill: string
  stripeFill: string
  textColor: string
  fontSize: number
}

export type ChartKind = 'column' | 'bar' | 'line' | 'pie' | 'doughnut'

export interface ChartSeriesModel {
  name: string
  values: number[]
  color?: string
}

export interface ChartElement extends SlideElementBase {
  type: 'chart'
  chartKind: ChartKind
  title: string
  categories: string[]
  series: ChartSeriesModel[]
  palette: string[]
  showLegend: boolean
  showGrid: boolean
  showValues: boolean
  backgroundColor: string
  borderColor: string
  textColor: string
}

export type SlideElement =
  | TextElement
  | ShapeElement
  | ImageElement
  | TableElement
  | ChartElement

export interface SlideModel {
  id: string
  layout: SlideLayoutKind
  background: SlideBackground
  elements: SlideElement[]
  /** Inherited read-only master/layout decoration elements from imported .pptx. */
  layoutElements?: SlideElement[]
  notes: string
  hidden: boolean
  /** Tracks whether this slide was modified or newly created for lossless .pptx patching. */
  dirty: boolean
  /** Original ZIP path (e.g. `ppt/slides/slide1.xml`) when loaded from an existing .pptx. */
  sourceSlidePath?: string
  /** Original notesSlide ZIP path (e.g. `ppt/notesSlides/notesSlide1.xml`) if present. */
  sourceNotesPath?: string
  /** Original slide ID from `ppt/presentation.xml` `<p:sldId id="...">`. */
  sourceSlideId?: number
}

export interface PresentationDeck {
  format: PresentationFormat
  widthPt: number
  heightPt: number
  themeId: DeckThemeId
  slides: SlideModel[]
  /** Original ZIP entries kept in memory for lossless untouched-slide OOXML preservation. */
  originalZip?: Record<string, Uint8Array>
  warnings?: string[]
}

let idCounter = 1

export function uid(prefix = 'el'): string {
  idCounter = (idCounter + 1) % 1_000_000
  const rand = Math.random().toString(36).slice(2, 7)
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}${rand}`
}

export function cloneElement<T extends SlideElement>(el: T, newId = false): T {
  const copy = structuredClone(el)
  if (newId) copy.id = uid(el.type)
  return copy
}

export function cloneSlide(slide: SlideModel, asNew = false): SlideModel {
  const groupRemap = new Map<string, string>()
  const elements = slide.elements.map((el) => {
    const c = cloneElement(el, asNew)
    if (asNew && c.groupId) {
      let nextG = groupRemap.get(c.groupId)
      if (!nextG) {
        nextG = uid('grp')
        groupRemap.set(c.groupId, nextG)
      }
      c.groupId = nextG
    }
    return c
  })
  return {
    id: asNew ? uid('sld') : slide.id,
    layout: slide.layout,
    background: structuredClone(slide.background),
    elements,
    layoutElements: slide.layoutElements ? structuredClone(slide.layoutElements) : undefined,
    notes: slide.notes,
    hidden: slide.hidden,
    dirty: asNew ? true : slide.dirty,
    sourceSlidePath: asNew ? undefined : slide.sourceSlidePath,
    sourceNotesPath: asNew ? undefined : slide.sourceNotesPath,
    sourceSlideId: asNew ? undefined : slide.sourceSlideId
  }
}

export function cloneDeckState(deck: PresentationDeck): Omit<PresentationDeck, 'originalZip'> {
  return {
    format: deck.format,
    widthPt: deck.widthPt,
    heightPt: deck.heightPt,
    themeId: deck.themeId,
    slides: deck.slides.map((s) => cloneSlide(s, false)),
    warnings: deck.warnings ? [...deck.warnings] : undefined
  }
}

export function makeParagraph(
  text: string,
  opts: {
    fontSize?: number
    color?: string
    fontFamily?: string
    bold?: boolean
    italic?: boolean
    align?: TextAlign
    listType?: 'none' | 'bullet' | 'number'
    lineHeight?: number
  } = {}
): RichParagraph {
  return {
    align: opts.align ?? 'left',
    listType: opts.listType ?? 'none',
    lineHeight: opts.lineHeight ?? 1.25,
    runs: [
      {
        text,
        fontFamily: opts.fontFamily ?? 'Segoe UI',
        fontSize: opts.fontSize ?? 18,
        bold: opts.bold ?? false,
        italic: opts.italic ?? false,
        color: opts.color ?? '#0F172A'
      }
    ]
  }
}

export function plainTextOfParagraphs(paragraphs: readonly RichParagraph[]): string {
  return paragraphs
    .map((p) => p.runs.map((r) => r.text).join(''))
    .join('\n')
}

export function makeTextElement(
  partial: Partial<TextElement> & Pick<TextElement, 'x' | 'y' | 'width' | 'height'>
): TextElement {
  return {
    id: partial.id ?? uid('txt'),
    type: 'text',
    name: partial.name,
    role: partial.role,
    x: partial.x,
    y: partial.y,
    width: partial.width,
    height: partial.height,
    rotation: partial.rotation ?? 0,
    opacity: partial.opacity ?? 1,
    groupId: partial.groupId,
    paragraphs: partial.paragraphs ?? [makeParagraph('Double-click to edit text')],
    fill: partial.fill ?? 'transparent',
    fillOpacity: partial.fillOpacity ?? 1,
    strokeColor: partial.strokeColor ?? 'transparent',
    strokeWidth: partial.strokeWidth ?? 0,
    strokeDash: partial.strokeDash ?? 'solid',
    cornerRadius: partial.cornerRadius ?? 0,
    padding: partial.padding ?? 8,
    vAlign: partial.vAlign ?? 'top'
  }
}

export function makeShapeElement(
  shapeKind: ShapeKind,
  box: { x: number; y: number; width: number; height: number },
  theme: DeckTheme,
  opts: Partial<ShapeElement> = {}
): ShapeElement {
  const isLine = shapeKind === 'line'
  return {
    id: opts.id ?? uid('shp'),
    type: 'shape',
    name: opts.name,
    shapeKind,
    x: box.x,
    y: box.y,
    width: box.width,
    height: isLine ? Math.max(24, box.height) : box.height,
    rotation: opts.rotation ?? 0,
    opacity: opts.opacity ?? 1,
    groupId: opts.groupId,
    fill: isLine ? 'transparent' : (opts.fill ?? theme.accentSoft),
    fillOpacity: opts.fillOpacity ?? 1,
    strokeColor: opts.strokeColor ?? theme.accent,
    strokeWidth: opts.strokeWidth ?? (isLine ? 2.5 : 1.5),
    strokeDash: opts.strokeDash ?? 'solid',
    cornerRadius: opts.cornerRadius ?? (shapeKind === 'roundRect' || shapeKind === 'callout' ? 12 : 0),
    lineStartCap: opts.lineStartCap ?? 'none',
    lineEndCap: opts.lineEndCap ?? (isLine ? 'arrow' : 'none'),
    customSvgPath: opts.customSvgPath,
    customViewBox: opts.customViewBox,
    paragraphs:
      opts.paragraphs ??
      (isLine
        ? []
        : [
            makeParagraph('', {
              align: 'center',
              fontSize: 16,
              color: theme.titleColor,
              fontFamily: theme.bodyFont
            })
          ]),
    padding: opts.padding ?? 10,
    vAlign: opts.vAlign ?? 'middle'
  }
}

export function makeDefaultTableElement(
  box: { x: number; y: number; width: number; height: number },
  theme: DeckTheme,
  rowCount = 4,
  colCount = 3
): TableElement {
  const rows: TableCellModel[][] = []
  for (let r = 0; r < rowCount; r++) {
    const row: TableCellModel[] = []
    for (let c = 0; c < colCount; c++) {
      row.push({
        text: r === 0 ? `Header ${c + 1}` : r === 1 && c === 0 ? 'Metric A' : `${(r * 12 + c * 5)}`,
        align: c === 0 ? 'left' : 'right',
        bold: r === 0
      })
    }
    rows.push(row)
  }
  return {
    id: uid('tbl'),
    type: 'table',
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    rotation: 0,
    opacity: 1,
    rows,
    colWidths: Array.from({ length: colCount }, () => Math.round((box.width / colCount) * 100) / 100),
    rowHeights: Array.from({ length: rowCount }, () => Math.round((box.height / rowCount) * 100) / 100),
    headerRow: true,
    stripedRows: true,
    borderColor: theme.border,
    headerFill: theme.accent,
    headerColor: '#FFFFFF',
    cellFill: theme.background,
    stripeFill: theme.surface,
    textColor: theme.bodyColor,
    fontSize: 14
  }
}

export function makeDefaultChartElement(
  box: { x: number; y: number; width: number; height: number },
  theme: DeckTheme,
  chartKind: ChartKind = 'column'
): ChartElement {
  return {
    id: uid('cht'),
    type: 'chart',
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    rotation: 0,
    opacity: 1,
    chartKind,
    title: 'Quarterly Performance',
    categories: ['Q1', 'Q2', 'Q3', 'Q4'],
    series:
      chartKind === 'pie' || chartKind === 'doughnut'
        ? [{ name: 'Share', values: [38, 27, 21, 14] }]
        : [
            { name: 'Revenue', values: [42, 58, 74, 91] },
            { name: 'Target', values: [38, 52, 68, 82] }
          ],
    palette: [...theme.chartPalette],
    showLegend: true,
    showGrid: true,
    showValues: false,
    backgroundColor: theme.surface,
    borderColor: theme.border,
    textColor: theme.titleColor
  }
}

// ---------------------------------------------------------------------------
// 7 Built-in Slide Layout Templates
// ---------------------------------------------------------------------------

export function createSlideFromLayout(
  layout: SlideLayoutKind,
  theme: DeckTheme,
  widthPt = 960,
  heightPt = 540,
  seed?: { title?: string; subtitle?: string; bullets?: string[]; secondColumnBullets?: string[] }
): SlideModel {
  const padX = Math.round(widthPt * 0.075) // 72pt on 960
  const padY = Math.round(heightPt * 0.095) // ~51pt on 540
  const contentW = widthPt - padX * 2
  const elements: SlideElement[] = []

  const mkBullets = (items: string[], fontSize = 20): RichParagraph[] =>
    items.map((b) =>
      makeParagraph(b, {
        fontSize,
        color: theme.bodyColor,
        fontFamily: theme.bodyFont,
        listType: 'bullet',
        lineHeight: 1.38
      })
    )

  if (layout === 'title') {
    elements.push(
      makeTextElement({
        role: 'title',
        x: padX,
        y: Math.round(heightPt * 0.31),
        width: contentW,
        height: Math.round(heightPt * 0.22),
        vAlign: 'bottom',
        paragraphs: [
          makeParagraph(seed?.title ?? 'Presentation Title', {
            fontSize: 44,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont,
            align: 'center',
            lineHeight: 1.15
          })
        ]
      }),
      makeTextElement({
        role: 'subtitle',
        x: Math.round(widthPt * 0.16),
        y: Math.round(heightPt * 0.55),
        width: Math.round(widthPt * 0.68),
        height: Math.round(heightPt * 0.15),
        vAlign: 'top',
        paragraphs: [
          makeParagraph(seed?.subtitle ?? 'Subtitle, speaker, or executive summary', {
            fontSize: 20,
            color: theme.mutedColor,
            fontFamily: theme.bodyFont,
            align: 'center',
            lineHeight: 1.35
          })
        ]
      })
    )
  } else if (layout === 'section') {
    // Clean accent rule bar + kicker + large chapter heading
    elements.push(
      makeShapeElement(
        'rect',
        {
          x: padX,
          y: Math.round(heightPt * 0.36),
          width: 56,
          height: 5
        },
        theme,
        {
          fill: theme.accent,
          strokeWidth: 0,
          strokeColor: 'transparent',
          paragraphs: []
        }
      ),
      makeTextElement({
        role: 'caption',
        x: padX,
        y: Math.round(heightPt * 0.28),
        width: Math.round(contentW * 0.6),
        height: 34,
        paragraphs: [
          makeParagraph(seed?.subtitle ?? 'PART 01', {
            fontSize: 13,
            bold: true,
            color: theme.accent,
            fontFamily: theme.bodyFont
          })
        ]
      }),
      makeTextElement({
        role: 'title',
        x: padX,
        y: Math.round(heightPt * 0.4),
        width: contentW,
        height: Math.round(heightPt * 0.32),
        paragraphs: [
          makeParagraph(seed?.title ?? 'Section Header', {
            fontSize: 40,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont,
            lineHeight: 1.16
          })
        ]
      })
    )
  } else if (layout === 'title-content') {
    elements.push(
      makeTextElement({
        role: 'title',
        x: padX,
        y: padY,
        width: contentW,
        height: 68,
        paragraphs: [
          makeParagraph(seed?.title ?? 'Slide Headline', {
            fontSize: 32,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont,
            lineHeight: 1.2
          })
        ]
      }),
      makeTextElement({
        role: 'body',
        x: padX,
        y: padY + 84,
        width: contentW,
        height: heightPt - padY * 2 - 84,
        paragraphs: mkBullets(
          seed?.bullets ?? [
            'Lead with the clearest takeaway or decision point',
            'Support with concrete evidence, metrics, or examples',
            'Close with the next action or timeline'
          ],
          21
        )
      })
    )
  } else if (layout === 'two-column') {
    const gap = 28
    const colW = Math.round((contentW - gap) / 2)
    elements.push(
      makeTextElement({
        role: 'title',
        x: padX,
        y: padY,
        width: contentW,
        height: 64,
        paragraphs: [
          makeParagraph(seed?.title ?? 'Two-Column Overview', {
            fontSize: 32,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont
          })
        ]
      }),
      makeTextElement({
        role: 'body',
        x: padX,
        y: padY + 82,
        width: colW,
        height: heightPt - padY * 2 - 82,
        paragraphs: mkBullets(
          seed?.bullets ?? ['First pillar or context', 'Key observation and metric'],
          19
        )
      }),
      makeTextElement({
        role: 'body',
        x: padX + colW + gap,
        y: padY + 82,
        width: colW,
        height: heightPt - padY * 2 - 82,
        paragraphs: mkBullets(
          seed?.secondColumnBullets ?? ['Second pillar or recommendation', 'Expected outcome and impact'],
          19
        )
      })
    )
  } else if (layout === 'comparison') {
    const gap = 26
    const colW = Math.round((contentW - gap) / 2)
    const cardTop = padY + 80
    const cardH = heightPt - padY * 2 - 80
    elements.push(
      makeTextElement({
        role: 'title',
        x: padX,
        y: padY,
        width: contentW,
        height: 64,
        paragraphs: [
          makeParagraph(seed?.title ?? 'Approach Comparison', {
            fontSize: 32,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont
          })
        ]
      }),
      makeTextElement({
        role: 'body',
        x: padX,
        y: cardTop,
        width: colW,
        height: cardH,
        fill: theme.surface,
        strokeColor: theme.border,
        strokeWidth: 1,
        cornerRadius: 12,
        padding: 20,
        paragraphs: [
          makeParagraph('Current Baseline', {
            fontSize: 20,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont
          }),
          ...mkBullets(seed?.bullets ?? ['Manual handoffs across tools', 'Slower iteration cycles'], 17)
        ]
      }),
      makeTextElement({
        role: 'body',
        x: padX + colW + gap,
        y: cardTop,
        width: colW,
        height: cardH,
        fill: theme.surface,
        strokeColor: theme.accent,
        strokeWidth: 1.5,
        cornerRadius: 12,
        padding: 20,
        paragraphs: [
          makeParagraph('Proposed Architecture', {
            fontSize: 20,
            bold: true,
            color: theme.accent,
            fontFamily: theme.headingFont
          }),
          ...mkBullets(
            seed?.secondColumnBullets ?? ['Unified workspace & lossless I/O', 'Direct agent context in one shortcut'],
            17
          )
        ]
      })
    )
  } else if (layout === 'title-visual') {
    const gap = 28
    const leftW = Math.round(contentW * 0.44)
    const rightW = contentW - leftW - gap
    elements.push(
      makeTextElement({
        role: 'title',
        x: padX,
        y: padY,
        width: leftW,
        height: 110,
        paragraphs: [
          makeParagraph(seed?.title ?? 'Key Findings & Visual', {
            fontSize: 30,
            bold: true,
            color: theme.titleColor,
            fontFamily: theme.headingFont,
            lineHeight: 1.18
          })
        ]
      }),
      makeTextElement({
        role: 'body',
        x: padX,
        y: padY + 124,
        width: leftW,
        height: heightPt - padY * 2 - 124,
        paragraphs: mkBullets(
          seed?.bullets ?? [
            'Highlight the primary trend visible on the right',
            'Note threshold or inflection point'
          ],
          18
        )
      }),
      makeShapeElement(
        'roundRect',
        {
          x: padX + leftW + gap,
          y: padY,
          width: rightW,
          height: heightPt - padY * 2
        },
        theme,
        {
          fill: theme.surface,
          strokeColor: theme.border,
          strokeWidth: 1.25,
          cornerRadius: 14,
          paragraphs: [
            makeParagraph('Drop an image, chart, or diagram here', {
              align: 'center',
              fontSize: 15,
              color: theme.mutedColor,
              fontFamily: theme.bodyFont
            })
          ]
        }
      )
    )
  }

  return {
    id: uid('sld'),
    layout,
    background: {
      kind: 'solid',
      color: layout === 'section' ? theme.surface : theme.background
    },
    elements,
    notes: '',
    hidden: false,
    dirty: true
  }
}

export function applyLayoutToSlide(
  slide: SlideModel,
  layout: SlideLayoutKind,
  theme: DeckTheme,
  widthPt: number,
  heightPt: number
): void {
  // Preserve existing title, subtitle, and bullet points plus non-text visual objects (images, charts, tables)
  let titleText: string | undefined
  let subtitleText: string | undefined
  const bodyBuckets: string[][] = []
  const preservedVisuals: SlideElement[] = []

  for (const el of slide.elements) {
    if (el.type === 'text') {
      const txt = plainTextOfParagraphs(el.paragraphs).trim()
      if (!txt) continue
      const maxFs = Math.max(...el.paragraphs.flatMap((p) => p.runs.map((r) => r.fontSize || 18)), 18)
      if (!titleText && (el.role === 'title' || maxFs >= 28)) {
        titleText = txt
      } else if (!subtitleText && (el.role === 'subtitle' || el.role === 'caption')) {
        subtitleText = txt
      } else {
        const lines = txt
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        if (lines.length) bodyBuckets.push(lines)
      }
    } else if (el.type === 'image' || el.type === 'chart' || el.type === 'table') {
      preservedVisuals.push(cloneElement(el, false))
    }
  }

  const fresh = createSlideFromLayout(layout, theme, widthPt, heightPt, {
    title: titleText,
    subtitle: subtitleText,
    bullets: bodyBuckets[0],
    secondColumnBullets: bodyBuckets[1]
  })

  // If switching to title-visual and we already have a visual element, replace the placeholder shape with it
  if (layout === 'title-visual' && preservedVisuals.length > 0) {
    const placeholderIdx = fresh.elements.findIndex((e) => e.type === 'shape')
    if (placeholderIdx >= 0) {
      const frame = fresh.elements[placeholderIdx]
      const firstVisual = preservedVisuals.shift()!
      firstVisual.x = frame.x
      firstVisual.y = frame.y
      firstVisual.width = frame.width
      firstVisual.height = frame.height
      fresh.elements.splice(placeholderIdx, 1, firstVisual)
    }
  }

  slide.layout = layout
  slide.background = fresh.background
  slide.elements = [...fresh.elements, ...preservedVisuals]
  slide.dirty = true
}

export function applyThemeToSlide(slide: SlideModel, nextTheme: DeckTheme, prevTheme?: DeckTheme): void {
  const oldColors = prevTheme
    ? new Set([
        prevTheme.background.toLowerCase(),
        prevTheme.surface.toLowerCase(),
        prevTheme.surfaceAlt.toLowerCase()
      ])
    : null

  if (
    slide.background.kind === 'solid' &&
    (!oldColors || oldColors.has(slide.background.color.toLowerCase()) || slide.background.color)
  ) {
    slide.background = {
      kind: 'solid',
      color: slide.layout === 'section' ? nextTheme.surface : nextTheme.background
    }
  }

  for (const el of slide.elements) {
    if (el.type === 'text') {
      if (el.fill && el.fill !== 'transparent') {
        el.fill = nextTheme.surface
      }
      if (el.strokeWidth > 0 && el.strokeColor !== 'transparent') {
        el.strokeColor = el.strokeColor.toLowerCase() === prevTheme?.accent.toLowerCase() ? nextTheme.accent : nextTheme.border
      }
      for (const p of el.paragraphs) {
        for (const r of p.runs) {
          const isTitle = el.role === 'title' || r.fontSize >= 26
          const isMuted = el.role === 'subtitle'
          const isAccent = el.role === 'caption' || (prevTheme && r.color.toLowerCase() === prevTheme.accent.toLowerCase())
          r.color = isAccent
            ? nextTheme.accent
            : isTitle
              ? nextTheme.titleColor
              : isMuted
                ? nextTheme.mutedColor
                : nextTheme.bodyColor
          r.fontFamily = isTitle ? nextTheme.headingFont : nextTheme.bodyFont
        }
      }
    } else if (el.type === 'shape') {
      if (el.shapeKind === 'line') {
        el.strokeColor = nextTheme.accent
      } else {
        if (el.fill !== 'transparent') {
          el.fill =
            prevTheme && el.fill.toLowerCase() === prevTheme.accent.toLowerCase()
              ? nextTheme.accent
              : nextTheme.accentSoft
        }
        if (el.strokeWidth > 0) el.strokeColor = nextTheme.accent
      }
      for (const p of el.paragraphs) {
        for (const r of p.runs) {
          r.color = nextTheme.titleColor
          r.fontFamily = nextTheme.bodyFont
        }
      }
    } else if (el.type === 'table') {
      el.borderColor = nextTheme.border
      el.headerFill = nextTheme.accent
      el.headerColor = '#FFFFFF'
      el.cellFill = nextTheme.background
      el.stripeFill = nextTheme.surface
      el.textColor = nextTheme.bodyColor
    } else if (el.type === 'chart') {
      el.palette = [...nextTheme.chartPalette]
      el.backgroundColor = nextTheme.surface
      el.borderColor = nextTheme.border
      el.textColor = nextTheme.titleColor
    }
  }
  slide.dirty = true
}

export function createNewDefaultDeck(themeId: DeckThemeId = 'slate-light'): PresentationDeck {
  const theme = getDeckTheme(themeId)
  return {
    format: 'pptx',
    widthPt: 960,
    heightPt: 540,
    themeId: theme.id,
    slides: [createSlideFromLayout('title', theme, 960, 540)]
  }
}

// ---------------------------------------------------------------------------
// Slide Heading Inference, Deck Search & Markdown Serialization (Ctrl+L / Export)
// ---------------------------------------------------------------------------

export function getSlideTitle(slide: SlideModel, fallbackIndex?: number): string {
  // Prefer explicit title role, else largest/top-most text element
  let bestText = ''
  let bestScore = -Infinity

  for (const el of slide.elements) {
    if (el.type !== 'text' && el.type !== 'shape') continue
    const raw = plainTextOfParagraphs(el.paragraphs).trim()
    if (!raw) continue
    const firstLine = raw.split('\n')[0]?.trim() ?? ''
    if (!firstLine) continue
    const maxFs = Math.max(...el.paragraphs.flatMap((p) => p.runs.map((r) => r.fontSize || 16)), 16)
    const roleBonus = el.type === 'text' && el.role === 'title' ? 100 : 0
    const score = roleBonus + maxFs * 2 - el.y * 0.05
    if (score > bestScore) {
      bestScore = score
      bestText = firstLine
    }
  }

  if (bestText) return bestText
  return fallbackIndex !== undefined ? `Slide ${fallbackIndex + 1}` : 'Untitled Slide'
}

export function getSlideBullets(slide: SlideModel): string[] {
  const title = getSlideTitle(slide, -1)
  const out: string[] = []
  const sorted = [...slide.elements].sort((a, b) => a.y - b.y || a.x - b.x)
  for (const el of sorted) {
    if (el.type === 'text' || el.type === 'shape') {
      for (const p of el.paragraphs) {
        const line = p.runs.map((r) => r.text).join('').trim()
        if (!line || line === title) continue
        out.push(line)
      }
    } else if (el.type === 'chart' && el.title) {
      out.push(`[Chart] ${el.title}`)
    } else if (el.type === 'table' && el.rows.length > 0) {
      const hdr = el.rows[0].map((c) => c.text.trim()).filter(Boolean).join(' | ')
      if (hdr) out.push(`[Table] ${hdr}`)
    }
  }
  return out
}

function escapeGfmCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function formatRunMd(r: RichTextRun): string {
  const raw = r.text
  if (!raw.trim()) return raw
  const lead = /^\s*/.exec(raw)?.[0] ?? ''
  const trail = /\s*$/.exec(raw)?.[0] ?? ''
  let core = raw.slice(lead.length, raw.length - trail.length)
  if (r.strike) core = `~~${core}~~`
  if (r.bold && r.italic) core = `***${core}***`
  else if (r.bold) core = `**${core}**`
  else if (r.italic) core = `*${core}*`
  return `${lead}${core}${trail}`
}

export function serializeSlideToMarkdown(slide: SlideModel, slideIndex: number): string {
  const lines: string[] = []
  const title = getSlideTitle(slide, slideIndex)
  const hiddenTag = slide.hidden ? ' *(Hidden)*' : ''
  lines.push(`## Slide ${slideIndex + 1}: ${title}${hiddenTag}`)
  lines.push('')

  const sorted = [...slide.elements].sort((a, b) => a.y - b.y || a.x - b.x)
  let emittedTitle = false

  for (const el of sorted) {
    if (el.type === 'text' || el.type === 'shape') {
      let numIdx = 0
      const blockLines: string[] = []
      for (const p of el.paragraphs) {
        const plain = p.runs.map((r) => r.text).join('').trim()
        if (!plain) continue
        if (!emittedTitle && plain === title) {
          emittedTitle = true
          continue
        }
        const formatted = p.runs.map(formatRunMd).join('').trim()
        const indent = '  '.repeat(Math.max(0, p.level ?? 0))
        if (p.listType === 'bullet') {
          numIdx = 0
          blockLines.push(`${indent}- ${formatted}`)
        } else if (p.listType === 'number') {
          numIdx++
          blockLines.push(`${indent}${numIdx}. ${formatted}`)
        } else {
          numIdx = 0
          blockLines.push(formatted)
        }
      }
      if (blockLines.length > 0) {
        lines.push(...blockLines, '')
      }
    } else if (el.type === 'table' && el.rows.length > 0) {
      const colCount = Math.max(1, ...el.rows.map((r) => r.length))
      const header = Array.from({ length: colCount }, (_, c) => escapeGfmCell(el.rows[0]?.[c]?.text ?? ''))
      const alignRow = Array.from({ length: colCount }, (_, c) => {
        const al = el.rows[0]?.[c]?.align
        return al === 'center' ? ':---:' : al === 'right' ? '---:' : '---'
      })
      lines.push(`| ${header.join(' | ')} |`)
      lines.push(`| ${alignRow.join(' | ')} |`)
      for (let r = 1; r < el.rows.length; r++) {
        const cells = Array.from({ length: colCount }, (_, c) => escapeGfmCell(el.rows[r]?.[c]?.text ?? ''))
        lines.push(`| ${cells.join(' | ')} |`)
      }
      lines.push('')
    } else if (el.type === 'chart') {
      lines.push(`### Chart: ${el.title || el.chartKind} (${el.chartKind})`)
      const cats = el.categories.length > 0 ? el.categories : ['1']
      lines.push(`| Series | ${cats.map(escapeGfmCell).join(' | ')} |`)
      lines.push(`| --- | ${cats.map(() => '---:').join(' | ')} |`)
      for (const s of el.series) {
        const vals = cats.map((_, idx) => String(s.values[idx] ?? 0))
        lines.push(`| ${escapeGfmCell(s.name)} | ${vals.join(' | ')} |`)
      }
      lines.push('')
    } else if (el.type === 'image') {
      lines.push(`![${el.alt || el.mediaName || 'Slide Image'}](${el.mediaName || 'embedded-image'})`)
      lines.push('')
    }
  }

  if (slide.notes.trim()) {
    lines.push('> **Speaker Notes:**')
    for (const nl of slide.notes.trim().split(/\r?\n/)) {
      lines.push(`> ${nl}`)
    }
    lines.push('')
  }

  return lines.join('\n').trim()
}

export function serializeDeckOutlineToMarkdown(deck: PresentationDeck, deckTitle = 'Presentation'): string {
  const parts: string[] = [`# ${deckTitle}`, '']
  deck.slides.forEach((slide, idx) => {
    parts.push(serializeSlideToMarkdown(slide, idx), '')
  })
  return parts.join('\n').trim() + '\n'
}

export interface DeckSearchMatch {
  slideIndex: number
  elementId?: string
  source: 'text' | 'shape' | 'table' | 'chart' | 'notes'
  snippet: string
}

export function searchDeck(deck: PresentationDeck, query: string): DeckSearchMatch[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const matches: DeckSearchMatch[] = []

  const makeSnippet = (full: string): string => {
    const clean = full.replace(/\s+/g, ' ').trim()
    const idx = clean.toLowerCase().indexOf(q)
    if (idx < 0) return clean.slice(0, 72)
    const start = Math.max(0, idx - 24)
    const end = Math.min(clean.length, idx + q.length + 36)
    return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '')
  }

  deck.slides.forEach((slide, slideIndex) => {
    for (const el of slide.elements) {
      if (el.type === 'text' || el.type === 'shape') {
        const txt = plainTextOfParagraphs(el.paragraphs)
        if (txt.toLowerCase().includes(q)) {
          matches.push({
            slideIndex,
            elementId: el.id,
            source: el.type,
            snippet: makeSnippet(txt)
          })
        }
      } else if (el.type === 'table') {
        const txt = el.rows.map((r) => r.map((c) => c.text).join(' ')).join(' ')
        if (txt.toLowerCase().includes(q)) {
          matches.push({
            slideIndex,
            elementId: el.id,
            source: 'table',
            snippet: makeSnippet(txt)
          })
        }
      } else if (el.type === 'chart') {
        const txt = [el.title, ...el.categories, ...el.series.map((s) => s.name)].join(' ')
        if (txt.toLowerCase().includes(q)) {
          matches.push({
            slideIndex,
            elementId: el.id,
            source: 'chart',
            snippet: makeSnippet(txt)
          })
        }
      }
    }
    if (slide.notes && slide.notes.toLowerCase().includes(q)) {
      matches.push({
        slideIndex,
        source: 'notes',
        snippet: makeSnippet(slide.notes)
      })
    }
  })

  return matches
}
