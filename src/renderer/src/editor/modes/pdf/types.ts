// Core data structures for byndery PDF Viewer, Form-Filler, Annotator & Page Studio.

export type PdfReadingTheme = 'paper' | 'sepia' | 'dark'
export type PdfLayoutMode = 'continuous' | 'single' | 'spread'
export type PdfZoomMode = 'fit-width' | 'fit-page' | 'custom'
export type PageRotation = 0 | 90 | 180 | 270

export type AnnotationTool =
  | 'select'
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'freetext'
  | 'ink'
  | 'stamp'
  | 'note'

export type MarkupColorId = 'yellow' | 'mint' | 'sky' | 'coral' | 'violet'
export type InkColorId = MarkupColorId | 'ink'

export interface MarkupColorDef {
  id: InkColorId
  label: string
  hex: string
  rgb: [number, number, number]
  fillAlpha: number
}

export const PDF_MARKUP_COLORS: Record<MarkupColorId, MarkupColorDef> = {
  yellow: {
    id: 'yellow',
    label: 'Amber Yellow',
    hex: '#f4c542',
    rgb: [0.957, 0.773, 0.259],
    fillAlpha: 0.36
  },
  mint: {
    id: 'mint',
    label: 'Mint Green',
    hex: '#2bb68b',
    rgb: [0.169, 0.714, 0.545],
    fillAlpha: 0.3
  },
  sky: {
    id: 'sky',
    label: 'Sky Blue',
    hex: '#3b82f6',
    rgb: [0.231, 0.51, 0.965],
    fillAlpha: 0.28
  },
  coral: {
    id: 'coral',
    label: 'Coral Red',
    hex: '#ef5350',
    rgb: [0.937, 0.325, 0.314],
    fillAlpha: 0.28
  },
  violet: {
    id: 'violet',
    label: 'Soft Violet',
    hex: '#8b5cf6',
    rgb: [0.545, 0.361, 0.965],
    fillAlpha: 0.28
  }
}

export const PDF_INK_COLORS: Record<InkColorId, MarkupColorDef> = {
  ink: {
    id: 'ink',
    label: 'Charcoal Ink',
    hex: '#1c1b19',
    rgb: [0.11, 0.106, 0.098],
    fillAlpha: 0.95
  },
  ...PDF_MARKUP_COLORS
}

export const MARKUP_COLOR_ORDER: MarkupColorId[] = ['yellow', 'mint', 'sky', 'coral', 'violet']
export const INK_COLOR_ORDER: InkColorId[] = ['ink', 'coral', 'sky', 'mint', 'violet', 'yellow']

/** Normalized point in [0..1] x [0..1] (0,0 = top-left of 0-deg intrinsic page). */
export interface NormalizedPoint {
  x: number
  y: number
}

/** Normalized rectangle in [0..1] x [0..1] (0,0 = top-left of 0-deg intrinsic page). */
export interface NormalizedRect {
  x: number
  y: number
  w: number
  h: number
}

export interface PdfPageDescriptor {
  /** Stable session-unique page ID (survives reorder, insertion, deletion, and undo). */
  id: string
  /** Source of the page: original file, externally merged PDF, or inserted blank page. */
  source: 'original' | 'merged' | 'blank'
  /** 0-based page index inside the source PDF (`original` or `merged`). */
  sourcePageIndex: number
  /** Key into merged PDF byte sources map when `source === 'merged'`. */
  mergedSourceId?: string
  /** Unrotated (0 deg) page width in PDF points (1/72 inch). */
  widthPt: number
  /** Unrotated (0 deg) page height in PDF points (1/72 inch). */
  heightPt: number
  /** Intrinsic base rotation of the source PDF page (0, 90, 180, 270 CW). */
  baseRotation: PageRotation
  /** User-applied delta rotation (0, 90, 180, 270 CW). */
  deltaRotation: PageRotation
}

export interface PdfTextMarkupAnnotation {
  id: string
  pageId: string
  kind: 'highlight' | 'underline' | 'strikeout'
  color: MarkupColorId
  /** Rectangles stored in 0-deg intrinsic normalized page coordinates. */
  rects: NormalizedRect[]
  /** Effective page rotation when text quads were captured (determines baseline/midline axis). */
  quadRotation: PageRotation
  quotedText: string
  comment: string
  createdAt: number
}

export interface PdfFreeTextAnnotation {
  id: string
  pageId: string
  kind: 'freetext'
  /** Bounding box stored in 0-deg intrinsic normalized page coordinates. */
  rect: NormalizedRect
  /** Effective page rotation when placed so text renders upright in the viewer's frame. */
  placedRotation: PageRotation
  text: string
  fontSizePt: number
  color: InkColorId
  createdAt: number
}

export interface PdfInkAnnotation {
  id: string
  pageId: string
  kind: 'ink'
  /** Strokes stored as arrays of points in 0-deg intrinsic normalized page coordinates. */
  strokes: NormalizedPoint[][]
  /** Bounding box stored in 0-deg intrinsic normalized page coordinates. */
  rect: NormalizedRect
  strokeWidthPt: number
  color: InkColorId
  createdAt: number
}

export interface PdfStampAnnotation {
  id: string
  pageId: string
  kind: 'stamp'
  /** Bounding box stored in 0-deg intrinsic normalized page coordinates. */
  rect: NormalizedRect
  /** Effective page rotation when placed so stamp renders upright in the viewer's frame. */
  placedRotation: PageRotation
  imageBytes: Uint8Array
  mimeType: 'image/png' | 'image/jpeg'
  /** Natural width / height aspect ratio. */
  aspectRatio: number
  label?: string
  createdAt: number
}

export interface PdfStickyNoteAnnotation {
  id: string
  pageId: string
  kind: 'note'
  /** Pin anchor stored in 0-deg intrinsic normalized page coordinates. */
  point: NormalizedPoint
  color: MarkupColorId
  comment: string
  createdAt: number
}

export type PdfAnnotation =
  | PdfTextMarkupAnnotation
  | PdfFreeTextAnnotation
  | PdfInkAnnotation
  | PdfStampAnnotation
  | PdfStickyNoteAnnotation

export type AcroFieldValue = string | boolean | string[]

export interface PdfStudioSnapshot {
  pages: PdfPageDescriptor[]
  annotations: PdfAnnotation[]
  formValues: Record<string, AcroFieldValue>
}

export interface PdfOutlineNode {
  title: string
  bold: boolean
  italic: boolean
  dest: unknown
  url: string | null
  /** Resolved 0-based original page index if eagerly or lazily known. */
  resolvedOrigPageIndex?: number | null
  items: PdfOutlineNode[]
}

export interface PdfJumpLocation {
  /** 1-based current logical page number. */
  pageNumber: number
  /** Scroll top in the viewport scroller. */
  scrollTop: number
  /** Normalized Y offset within the target page (0..1). */
  yRatio: number
}

export interface PdfSearchMatch {
  /** 0-based logical page index. */
  pageIndex: number
  /** 0-based match index within this page. */
  matchIndexOnPage: number
  startOffset: number
  length: number
  snippet: string
}
