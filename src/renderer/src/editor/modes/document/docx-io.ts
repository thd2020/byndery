// Lossless ECMA-376 (.docx / .dotx / .docm / .dotm) ZIP reader & writer.
// Preserves 100% of untouched ZIP entries (themes, customXml, macros, fonts,
// untouched media) while parsing & updating word/document.xml, word/comments.xml,
// headers/footers, embedded data-URL images, relationships, and [Content_Types].xml.

import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import {
  bytesToDataUrl,
  createBlankRichDocument,
  createDefaultPageSetup,
  emuToPx,
  extToMime,
  lengthToPx,
  normalizeHex6,
  pageDimensionsPt,
  parseDataUrl,
  ptToTwips,
  pxToEmu,
  sniffImageMime,
  twipsToPt,
  type DocComment,
  type DocCommentReply,
  type DocJson,
  type PageSetup,
  type RichDocument
} from './model.ts'
import {
  attr,
  childByLocal,
  childrenByLocal,
  descendantsByLocal,
  escXml,
  escXmlAttr,
  mkEl,
  mkText,
  parseXml,
  serializeXml,
  xmlTextContent,
  type XmlElement,
  type XmlNode
} from './xml-lite.ts'

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_OFFICE_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL_PKG_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const V_NS = 'urn:schemas-microsoft-com:vml'
const BYNDERY_NS = 'https://byndery.dev/ns/docx/1'

const REL_TYPE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
const REL_TYPE_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles'
const REL_TYPE_NUMBERING = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering'
const REL_TYPE_COMMENTS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const REL_TYPE_HEADER = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header'
const REL_TYPE_FOOTER = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer'
const REL_TYPE_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
const REL_TYPE_HYPERLINK = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
const REL_TYPE_CORE = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties'
const REL_TYPE_APP = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties'

const WORD_HIGHLIGHT_TO_HEX: Record<string, string> = {
  yellow: '#FEF08A',
  green: '#BBF7D0',
  cyan: '#A5F3FC',
  magenta: '#F5D0FE',
  blue: '#BFDBFE',
  red: '#FECACA',
  darkBlue: '#93C5FD',
  darkCyan: '#67E8F9',
  darkGreen: '#86EFAC',
  darkMagenta: '#E879F9',
  darkRed: '#FCA5A5',
  darkYellow: '#FDE047',
  darkGray: '#D1D5DB',
  lightGray: '#E5E7EB'
}

interface ParsedStyleInfo {
  id: string
  name: string
  basedOn?: string
  outlineLvl?: number
  numId?: string
  ilvl?: number
  align?: 'left' | 'center' | 'right' | 'justify'
  rPr?: RunFormat
}

interface RunFormat {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  subscript?: boolean
  superscript?: boolean
  code?: boolean
  color?: string
  highlight?: string
  fontFamily?: string
  fontSizePt?: number
}

interface RelEntry {
  id: string
  type: string
  target: string
  targetMode?: string
}

interface PendingListItem {
  isOrdered: boolean
  isTask?: boolean
  checked?: boolean
  level: number
  blocks: DocJson[]
}

function isOnVal(el: XmlElement | null): boolean {
  if (!el) return false
  const v = attr(el, 'val')?.toLowerCase()
  if (v === '0' || v === 'false' || v === 'none' || v === 'off') return false
  return true
}

function resolveWordZipTarget(target: string): string {
  const clean = target.replace(/\\/g, '/')
  if (clean.startsWith('/')) return clean.slice(1)
  const parts = ['word', ...clean.split('/')]
  const out: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

function readXmlFromZip(zipMap: Record<string, Uint8Array>, path: string): XmlElement | null {
  const bytes = zipMap[path]
  if (!bytes) return null
  return parseXml(strFromU8(bytes)).root
}

function parseRunPr(rPr: XmlElement | null): RunFormat {
  if (!rPr) return {}
  const fmt: RunFormat = {}
  const bEl = childByLocal(rPr, 'b') ?? childByLocal(rPr, 'bCs')
  if (bEl) fmt.bold = isOnVal(bEl)
  const iEl = childByLocal(rPr, 'i') ?? childByLocal(rPr, 'iCs')
  if (iEl) fmt.italic = isOnVal(iEl)
  const uEl = childByLocal(rPr, 'u')
  if (uEl) {
    const uVal = attr(uEl, 'val')?.toLowerCase()
    fmt.underline = uVal !== 'none' && uVal !== '0' && uVal !== 'false'
  }
  const strikeEl = childByLocal(rPr, 'strike') ?? childByLocal(rPr, 'dstrike')
  if (strikeEl) fmt.strike = isOnVal(strikeEl)

  const vaEl = childByLocal(rPr, 'vertAlign')
  if (vaEl) {
    const va = attr(vaEl, 'val')?.toLowerCase()
    if (va === 'subscript') fmt.subscript = true
    else if (va === 'superscript') fmt.superscript = true
  }

  const colorEl = childByLocal(rPr, 'color')
  if (colorEl) {
    const hex = normalizeHex6(attr(colorEl, 'val'))
    if (hex) fmt.color = `#${hex}`
  }

  const hiEl = childByLocal(rPr, 'highlight')
  if (hiEl) {
    const hv = attr(hiEl, 'val') ?? ''
    if (hv && hv !== 'none') {
      fmt.highlight = WORD_HIGHLIGHT_TO_HEX[hv] ?? (normalizeHex6(hv) ? `#${normalizeHex6(hv)}` : '#FEF08A')
    }
  } else {
    const shdEl = childByLocal(rPr, 'shd')
    const fill = normalizeHex6(attr(shdEl, 'fill'))
    if (fill && fill !== 'FFFFFF') fmt.highlight = `#${fill}`
  }

  const fontsEl = childByLocal(rPr, 'rFonts')
  if (fontsEl) {
    const fam =
      attr(fontsEl, 'ascii') ||
      attr(fontsEl, 'hAnsi') ||
      attr(fontsEl, 'eastAsia') ||
      attr(fontsEl, 'cs')
    if (fam && !fam.startsWith('+')) {
      fmt.fontFamily = fam
      if (/consolas|courier|mono|menlo|fira code|cascadia/i.test(fam)) {
        // Check if explicit inline code style
        const rStyle = attr(childByLocal(rPr, 'rStyle'), 'val') ?? ''
        if (/code|verbatim|literal/i.test(rStyle)) fmt.code = true
      }
    }
  }

  const rStyleEl = childByLocal(rPr, 'rStyle')
  if (rStyleEl && /code|verbatim|literal/i.test(attr(rStyleEl, 'val') ?? '')) {
    fmt.code = true
  }

  const szEl = childByLocal(rPr, 'sz') ?? childByLocal(rPr, 'szCs')
  if (szEl) {
    const halfPts = Number(attr(szEl, 'val'))
    if (Number.isFinite(halfPts) && halfPts > 0) {
      fmt.fontSizePt = Math.round((halfPts / 2) * 10) / 10
    }
  }

  return fmt
}

function parseAlignVal(val: string | undefined): 'left' | 'center' | 'right' | 'justify' | undefined {
  if (!val) return undefined
  const v = val.toLowerCase()
  if (v === 'center') return 'center'
  if (v === 'right' || v === 'end') return 'right'
  if (v === 'both' || v === 'distribute' || v === 'justify') return 'justify'
  if (v === 'left' || v === 'start') return 'left'
  return undefined
}

function parseStylesXml(root: XmlElement | null): {
  styles: Map<string, ParsedStyleInfo>
  defaultFontFamily?: string
  defaultFontSizePt?: number
} {
  const styles = new Map<string, ParsedStyleInfo>()
  let defaultFontFamily: string | undefined
  let defaultFontSizePt: number | undefined
  if (!root) return { styles }

  const docDefaults = childByLocal(root, 'docDefaults')
  const rPrDefault = childByLocal(childByLocal(docDefaults, 'rPrDefault'), 'rPr')
  if (rPrDefault) {
    const defFmt = parseRunPr(rPrDefault)
    defaultFontFamily = defFmt.fontFamily
    defaultFontSizePt = defFmt.fontSizePt
  }

  for (const sEl of childrenByLocal(root, 'style')) {
    const id = attr(sEl, 'styleId')
    if (!id) continue
    const name = attr(childByLocal(sEl, 'name'), 'val') ?? id
    const basedOn = attr(childByLocal(sEl, 'basedOn'), 'val')
    const pPr = childByLocal(sEl, 'pPr')
    const rPr = childByLocal(sEl, 'rPr')
    const outlineVal = attr(childByLocal(pPr, 'outlineLvl'), 'val')
    const outlineLvl = outlineVal !== undefined ? parseInt(outlineVal, 10) : undefined
    const numPr = childByLocal(pPr, 'numPr')
    const numId = attr(childByLocal(numPr, 'numId'), 'val')
    const ilvlRaw = attr(childByLocal(numPr, 'ilvl'), 'val')
    const align = parseAlignVal(attr(childByLocal(pPr, 'jc'), 'val'))

    styles.set(id, {
      id,
      name,
      basedOn,
      outlineLvl: Number.isFinite(outlineLvl) ? outlineLvl : undefined,
      numId,
      ilvl: ilvlRaw !== undefined ? parseInt(ilvlRaw, 10) : undefined,
      align,
      rPr: rPr ? parseRunPr(rPr) : undefined
    })
  }

  return { styles, defaultFontFamily, defaultFontSizePt }
}

function classifyParagraphStyle(
  styleId: string | undefined,
  styles: Map<string, ParsedStyleInfo>
): {
  kind: 'normal' | 'heading' | 'title' | 'subtitle' | 'quote' | 'code' | 'list'
  headingLevel?: number
  numId?: string
  ilvl?: number
  align?: 'left' | 'center' | 'right' | 'justify'
} {
  if (!styleId) return { kind: 'normal' }

  const matchLabel = (label: string): ReturnType<typeof classifyParagraphStyle> | null => {
    const clean = label.trim()
    const hm = /^(?:heading|标题|überschrift|titre)\s*([1-6])$/i.exec(clean) || /^h([1-6])$/i.exec(clean)
    if (hm) return { kind: 'heading', headingLevel: parseInt(hm[1], 10) }
    if (/^title$/i.test(clean)) return { kind: 'title' }
    if (/^subtitle$/i.test(clean)) return { kind: 'subtitle' }
    if (/quote|citation|blockquote/i.test(clean)) return { kind: 'quote' }
    if (/^(?:code|codeblock|htmlpreformatted|preformatted|macro)/i.test(clean)) return { kind: 'code' }
    if (/^list/i.test(clean)) return { kind: 'list' }
    return null
  }

  const direct = matchLabel(styleId)
  let curId: string | undefined = styleId
  let hops = 0
  let numId: string | undefined
  let ilvl: number | undefined
  let align: 'left' | 'center' | 'right' | 'justify' | undefined

  while (curId && hops < 6) {
    hops++
    const info = styles.get(curId)
    if (!info) break
    if (!numId && info.numId) numId = info.numId
    if (ilvl === undefined && info.ilvl !== undefined) ilvl = info.ilvl
    if (!align && info.align) align = info.align
    const byId = matchLabel(info.id) ?? matchLabel(info.name)
    if (byId) return { ...byId, numId, ilvl, align }
    if (info.outlineLvl !== undefined && info.outlineLvl >= 0 && info.outlineLvl <= 5) {
      return { kind: 'heading', headingLevel: info.outlineLvl + 1, numId, ilvl, align }
    }
    curId = info.basedOn
  }

  if (direct) return { ...direct, numId, ilvl, align }
  return { kind: 'normal', numId, ilvl, align }
}

function parseNumberingXml(root: XmlElement | null): (numId: string, ilvl: number) => { isOrdered: boolean; start: number } {
  const abstractLevels = new Map<string, Map<number, { isOrdered: boolean; start: number }>>()
  const numMap = new Map<string, { abstractId: string; overrides: Map<number, { isOrdered: boolean; start: number }> }>()

  if (root) {
    for (const abs of childrenByLocal(root, 'abstractNum')) {
      const absId = attr(abs, 'abstractNumId')
      if (!absId) continue
      const lvls = new Map<number, { isOrdered: boolean; start: number }>()
      for (const lvl of childrenByLocal(abs, 'lvl')) {
        const ilvl = parseInt(attr(lvl, 'ilvl') ?? '0', 10)
        const fmt = (attr(childByLocal(lvl, 'numFmt'), 'val') ?? 'bullet').toLowerCase()
        const start = parseInt(attr(childByLocal(lvl, 'start'), 'val') ?? '1', 10)
        const isOrdered = fmt !== 'bullet' && fmt !== 'none'
        lvls.set(ilvl, { isOrdered, start: Number.isFinite(start) ? start : 1 })
      }
      abstractLevels.set(absId, lvls)
    }

    for (const num of childrenByLocal(root, 'num')) {
      const nId = attr(num, 'numId')
      const absId = attr(childByLocal(num, 'abstractNumId'), 'val')
      if (!nId || !absId) continue
      const overrides = new Map<number, { isOrdered: boolean; start: number }>()
      for (const ov of childrenByLocal(num, 'lvlOverride')) {
        const ilvl = parseInt(attr(ov, 'ilvl') ?? '0', 10)
        const lvl = childByLocal(ov, 'lvl')
        if (lvl) {
          const fmt = (attr(childByLocal(lvl, 'numFmt'), 'val') ?? 'bullet').toLowerCase()
          const start = parseInt(attr(childByLocal(lvl, 'start'), 'val') ?? '1', 10)
          overrides.set(ilvl, { isOrdered: fmt !== 'bullet' && fmt !== 'none', start: Number.isFinite(start) ? start : 1 })
        }
      }
      numMap.set(nId, { abstractId: absId, overrides })
    }
  }

  return (numId: string, ilvl: number) => {
    const entry = numMap.get(numId)
    if (entry) {
      const ov = entry.overrides.get(ilvl)
      if (ov) return ov
      const abs = abstractLevels.get(entry.abstractId)
      const hit = abs?.get(ilvl) ?? abs?.get(0)
      if (hit) return hit
    }
    // Convention in our synthesizer: numId '2' is ordered decimal, '1' is bullet
    return { isOrdered: numId === '2', start: 1 }
  }
}

function parseRelsXml(root: XmlElement | null): Map<string, RelEntry> {
  const map = new Map<string, RelEntry>()
  if (!root) return map
  for (const r of childrenByLocal(root, 'Relationship')) {
    const id = attr(r, 'Id')
    const type = attr(r, 'Type') ?? ''
    const target = attr(r, 'Target') ?? ''
    const targetMode = attr(r, 'TargetMode')
    if (id) map.set(id, { id, type, target, targetMode })
  }
  return map
}

function parseCommentsXml(root: XmlElement | null): DocComment[] {
  if (!root) return []
  const out: DocComment[] = []
  for (const c of childrenByLocal(root, 'comment')) {
    const id = attr(c, 'id')
    if (!id) continue
    const author = attr(c, 'author') ?? 'Reviewer'
    const date = attr(c, 'date') ?? ''
    const resolved = attr(c, 'resolved') === '1'
    let replies: DocCommentReply[] | undefined
    const repliesJson = attr(c, 'replies')
    if (repliesJson) {
      try {
        const parsed = JSON.parse(repliesJson)
        if (Array.isArray(parsed)) replies = parsed
      } catch {
        // ignore malformed custom replies
      }
    }
    const text = childrenByLocal(c, 'p')
      .map((p) => xmlTextContent(p).trim())
      .filter(Boolean)
      .join('\n')
    out.push({
      id,
      author,
      date,
      text,
      ...(resolved ? { resolved: true } : {}),
      ...(replies && replies.length > 0 ? { replies } : {})
    })
  }
  return out
}

function buildMarksFromContext(
  fmt: RunFormat,
  linkHref: string | null,
  trackIns: { id: string; author: string; date: string } | null,
  trackDel: { id: string; author: string; date: string } | null,
  commentIds: Set<string>
): Array<{ type: string; attrs?: Record<string, unknown> }> {
  const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = []

  if (fmt.bold) marks.push({ type: 'bold' })
  if (fmt.italic) marks.push({ type: 'italic' })
  if (fmt.underline) marks.push({ type: 'underline' })
  if (fmt.strike) marks.push({ type: 'strike' })
  if (fmt.code) marks.push({ type: 'code' })
  if (fmt.subscript) marks.push({ type: 'subscript' })
  if (fmt.superscript) marks.push({ type: 'superscript' })

  const tsAttrs: Record<string, unknown> = {}
  if (fmt.color) tsAttrs.color = fmt.color
  if (fmt.fontFamily) tsAttrs.fontFamily = fmt.fontFamily
  if (fmt.fontSizePt) tsAttrs.fontSize = `${fmt.fontSizePt}pt`
  if (Object.keys(tsAttrs).length > 0) {
    marks.push({ type: 'textStyle', attrs: tsAttrs })
  }

  if (fmt.highlight) {
    marks.push({ type: 'highlight', attrs: { color: fmt.highlight } })
  }

  if (linkHref) {
    marks.push({ type: 'link', attrs: { href: linkHref } })
  }

  if (trackIns) {
    marks.push({ type: 'trackInsertion', attrs: { ...trackIns } })
  }

  if (trackDel) {
    marks.push({ type: 'trackDeletion', attrs: { ...trackDel } })
  }

  for (const cid of commentIds) {
    marks.push({ type: 'commentMark', attrs: { commentId: cid } })
  }

  return marks
}

function marksEqual(
  a: Array<{ type: string; attrs?: Record<string, unknown> }> | undefined,
  b: Array<{ type: string; attrs?: Record<string, unknown> }> | undefined
): boolean {
  const la = a?.length ?? 0
  const lb = b?.length ?? 0
  if (la !== lb) return false
  if (la === 0) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

function pushTextRun(
  target: DocJson[],
  text: string,
  marks: Array<{ type: string; attrs?: Record<string, unknown> }>
): void {
  if (!text) return
  const prev = target[target.length - 1]
  const cleanMarks = marks.length > 0 ? marks : undefined
  if (prev && prev.type === 'text' && marksEqual(prev.marks as typeof cleanMarks, cleanMarks)) {
    prev.text = (prev.text ?? '') + text
    return
  }
  target.push({
    type: 'text',
    text,
    ...(cleanMarks ? { marks: cleanMarks } : {})
  })
}

function buildNestedListTree(items: PendingListItem[]): DocJson[] {
  if (items.length === 0) return []
  const result: DocJson[] = []

  // Group contiguous task items separately from bullet/ordered lists
  let idx = 0
  while (idx < items.length) {
    if (items[idx].isTask) {
      const taskItems: DocJson[] = []
      while (idx < items.length && items[idx].isTask) {
        taskItems.push({
          type: 'taskItem',
          attrs: { checked: !!items[idx].checked },
          content: items[idx].blocks.length > 0 ? items[idx].blocks : [{ type: 'paragraph' }]
        })
        idx++
      }
      result.push({ type: 'taskList', content: taskItems })
      continue
    }

    const baseLevel = items[idx].level
    const isOrdered = items[idx].isOrdered

    const consumeLevel = (minLevel: number, ordered: boolean): DocJson => {
      const listItems: DocJson[] = []
      while (idx < items.length && !items[idx].isTask) {
        const cur = items[idx]
        if (cur.level < minLevel) break
        if (cur.level === minLevel && cur.isOrdered !== ordered && listItems.length > 0) break
        if (cur.level > minLevel) {
          const nested = consumeLevel(cur.level, cur.isOrdered)
          if (listItems.length > 0) {
            listItems[listItems.length - 1].content!.push(nested)
          } else {
            listItems.push({
              type: 'listItem',
              content: [{ type: 'paragraph' }, nested]
            })
          }
          continue
        }
        listItems.push({
          type: 'listItem',
          content: cur.blocks.length > 0 ? [...cur.blocks] : [{ type: 'paragraph' }]
        })
        idx++
      }
      return {
        type: ordered ? 'orderedList' : 'bulletList',
        content: listItems
      }
    }

    result.push(consumeLevel(baseLevel, isOrdered))
  }

  return result
}

export function parseDocxBytes(bytes: Uint8Array): RichDocument {
  if (!bytes || bytes.byteLength === 0) {
    return createBlankRichDocument()
  }

  const zipMap = unzipSync(bytes)
  const docRoot = readXmlFromZip(zipMap, 'word/document.xml')
  if (!docRoot) {
    return {
      ...createBlankRichDocument(),
      docxContainer: zipMap,
      warnings: ['word/document.xml was missing in ZIP archive']
    }
  }

  const stylesRoot = readXmlFromZip(zipMap, 'word/styles.xml')
  const { styles, defaultFontFamily, defaultFontSizePt } = parseStylesXml(stylesRoot)
  const resolveNum = parseNumberingXml(readXmlFromZip(zipMap, 'word/numbering.xml'))
  const rels = parseRelsXml(readXmlFromZip(zipMap, 'word/_rels/document.xml.rels'))
  const comments = parseCommentsXml(readXmlFromZip(zipMap, 'word/comments.xml'))

  // Pre-cache media data URLs by relationship ID
  const imageByRelId = new Map<string, string>()
  for (const [rId, rel] of rels) {
    if (rel.type.endsWith('/image') || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(rel.target)) {
      if (rel.targetMode === 'External') {
        imageByRelId.set(rId, rel.target)
      } else {
        const zipPath = resolveWordZipTarget(rel.target)
        const imgBytes = zipMap[zipPath]
        if (imgBytes) {
          imageByRelId.set(rId, bytesToDataUrl(imgBytes, sniffImageMime(imgBytes, zipPath), zipPath))
        }
      }
    }
  }

  const body = childByLocal(docRoot, 'body') ?? docRoot
  const pageSetup: PageSetup = {
    ...createDefaultPageSetup(),
    ...(defaultFontFamily ? { defaultFontFamily } : {}),
    ...(defaultFontSizePt ? { defaultFontSizePt } : {})
  }

  // Locate sectPr (either direct child of body or inside last p/pPr/sectPr)
  let sectPr = childByLocal(body, 'sectPr')
  if (!sectPr) {
    const allSect = descendantsByLocal(body, 'sectPr')
    if (allSect.length > 0) sectPr = allSect[allSect.length - 1]
  }

  let headerText = ''
  let footerText = ''

  if (sectPr) {
    const pgSz = childByLocal(sectPr, 'pgSz')
    if (pgSz) {
      const wTw = Number(attr(pgSz, 'w')) || 11906
      const hTw = Number(attr(pgSz, 'h')) || 16838
      const orientAttr = attr(pgSz, 'orient')?.toLowerCase()
      const isLandscape = orientAttr === 'landscape' || wTw > hTw
      pageSetup.orientation = isLandscape ? 'landscape' : 'portrait'
      const shortSide = Math.min(wTw, hTw)
      // Letter short side = 12240 twips (8.5"), A4 short side = 11906 twips (210mm)
      pageSetup.size = Math.abs(shortSide - 12240) < Math.abs(shortSide - 11906) ? 'Letter' : 'A4'
    }
    const pgMar = childByLocal(sectPr, 'pgMar')
    if (pgMar) {
      const top = Number(attr(pgMar, 'top'))
      const right = Number(attr(pgMar, 'right'))
      const bottom = Number(attr(pgMar, 'bottom'))
      const left = Number(attr(pgMar, 'left'))
      if (Number.isFinite(top)) pageSetup.marginsPt.top = Math.max(18, twipsToPt(Math.abs(top)))
      if (Number.isFinite(right)) pageSetup.marginsPt.right = Math.max(18, twipsToPt(Math.abs(right)))
      if (Number.isFinite(bottom)) pageSetup.marginsPt.bottom = Math.max(18, twipsToPt(Math.abs(bottom)))
      if (Number.isFinite(left)) pageSetup.marginsPt.left = Math.max(18, twipsToPt(Math.abs(left)))
    }

    const hdrRefs = childrenByLocal(sectPr, 'headerReference')
    const chosenHdr = hdrRefs.find((h) => (attr(h, 'type') ?? 'default') === 'default') ?? hdrRefs[0]
    if (chosenHdr) {
      const rel = rels.get(attr(chosenHdr, 'id') ?? '')
      if (rel) {
        const hdrRoot = readXmlFromZip(zipMap, resolveWordZipTarget(rel.target))
        if (hdrRoot) headerText = xmlTextContent(hdrRoot).trim()
      }
    }

    const ftrRefs = childrenByLocal(sectPr, 'footerReference')
    const chosenFtr = ftrRefs.find((f) => (attr(f, 'type') ?? 'default') === 'default') ?? ftrRefs[0]
    if (chosenFtr) {
      const rel = rels.get(attr(chosenFtr, 'id') ?? '')
      if (rel) {
        const ftrRoot = readXmlFromZip(zipMap, resolveWordZipTarget(rel.target))
        if (ftrRoot) footerText = xmlTextContent(ftrRoot).trim()
      }
    }
  }

  if (!headerText && zipMap['word/header1.xml']) {
    headerText = xmlTextContent(readXmlFromZip(zipMap, 'word/header1.xml')).trim()
  }
  if (!footerText && zipMap['word/footer1.xml']) {
    footerText = xmlTextContent(readXmlFromZip(zipMap, 'word/footer1.xml')).trim()
  }

  const activeComments = new Set<string>()

  const extractDrawingOrPict = (el: XmlElement): DocJson | null => {
    if (el.local === 'drawing') {
      const extent = descendantsByLocal(el, 'extent')[0]
      const cx = Number(attr(extent, 'cx'))
      const cy = Number(attr(extent, 'cy'))
      const width = Number.isFinite(cx) && cx > 0 ? emuToPx(cx) : undefined
      const height = Number.isFinite(cy) && cy > 0 ? emuToPx(cy) : undefined
      const docPr = descendantsByLocal(el, 'docPr')[0]
      const alt = attr(docPr, 'descr') || attr(docPr, 'title') || attr(docPr, 'name') || ''
      const blip = descendantsByLocal(el, 'blip')[0]
      const rId = attr(blip, 'embed') || attr(blip, 'link') || ''
      const src = imageByRelId.get(rId)
      if (!src) return null
      return {
        type: 'image',
        attrs: {
          src,
          ...(alt ? { alt } : {}),
          ...(width ? { width } : {}),
          ...(height ? { height } : {})
        }
      }
    }
    if (el.local === 'pict') {
      const imgData = descendantsByLocal(el, 'imagedata')[0]
      const rId = attr(imgData, 'id') ?? ''
      const src = imageByRelId.get(rId)
      if (!src) return null
      const shape = descendantsByLocal(el, 'shape')[0]
      const styleStr = attr(shape, 'style') ?? ''
      let width: number | undefined
      let height: number | undefined
      const wm = /width\s*:\s*([^;]+)/i.exec(styleStr)
      const hm = /height\s*:\s*([^;]+)/i.exec(styleStr)
      if (wm) width = lengthToPx(wm[1], 0) || undefined
      if (hm) height = lengthToPx(hm[1], 0) || undefined
      return {
        type: 'image',
        attrs: {
          src,
          ...(width ? { width } : {}),
          ...(height ? { height } : {})
        }
      }
    }
    return null
  }

  type ParagraphSegment =
    | { kind: 'inline'; nodes: DocJson[] }
    | { kind: 'block'; node: DocJson }

  const parseParagraphSegments = (pEl: XmlElement, inheritedFmt?: RunFormat): ParagraphSegment[] => {
    const segments: ParagraphSegment[] = []
    let currentInline: DocJson[] = []

    const flushInline = (): void => {
      if (currentInline.length > 0) {
        segments.push({ kind: 'inline', nodes: currentInline })
        currentInline = []
      }
    }

    const walkChildren = (
      nodes: XmlNode[],
      linkHref: string | null,
      trackIns: { id: string; author: string; date: string } | null,
      trackDel: { id: string; author: string; date: string } | null
    ): void => {
      for (const n of nodes) {
        if (n.kind !== 'element') continue
        if (n.local === 'pPr' || n.local === 'bookmarkStart' || n.local === 'bookmarkEnd' || n.local === 'proofErr') {
          continue
        }
        if (n.local === 'commentRangeStart') {
          const cid = attr(n, 'id')
          if (cid) activeComments.add(cid)
          continue
        }
        if (n.local === 'commentRangeEnd') {
          const cid = attr(n, 'id')
          if (cid) activeComments.delete(cid)
          continue
        }
        if (n.local === 'hyperlink') {
          const rId = attr(n, 'id')
          const anchor = attr(n, 'anchor')
          let href = linkHref
          if (rId && rels.has(rId)) {
            href = rels.get(rId)!.target
          } else if (anchor) {
            href = `#${anchor}`
          }
          walkChildren(n.children, href, trackIns, trackDel)
          continue
        }
        if (n.local === 'ins') {
          const ins = {
            id: attr(n, 'id') ?? `ins-${Math.random().toString(36).slice(2, 7)}`,
            author: attr(n, 'author') ?? 'Author',
            date: attr(n, 'date') ?? ''
          }
          walkChildren(n.children, linkHref, ins, trackDel)
          continue
        }
        if (n.local === 'del') {
          const del = {
            id: attr(n, 'id') ?? `del-${Math.random().toString(36).slice(2, 7)}`,
            author: attr(n, 'author') ?? 'Author',
            date: attr(n, 'date') ?? ''
          }
          walkChildren(n.children, linkHref, trackIns, del)
          continue
        }
        if (n.local === 'smartTag' || n.local === 'sdt' || n.local === 'sdtContent' || n.local === 'fldSimple') {
          const instr = attr(n, 'instr') ?? ''
          let fldHref = linkHref
          const hm = /HYPERLINK\s+"([^"]+)"/i.exec(instr)
          if (hm) fldHref = hm[1]
          walkChildren(n.children, fldHref, trackIns, trackDel)
          continue
        }
        if (n.local === 'r') {
          const rFmt: RunFormat = { ...inheritedFmt, ...parseRunPr(childByLocal(n, 'rPr')) }
          const marks = buildMarksFromContext(rFmt, linkHref, trackIns, trackDel, activeComments)

          for (const rc of n.children) {
            if (rc.kind !== 'element') continue
            if (rc.local === 't') {
              const txt = rc.children.map((c) => (c.kind === 'text' ? c.text : '')).join('')
              pushTextRun(currentInline, txt, marks)
            } else if (rc.local === 'delText') {
              const txt = rc.children.map((c) => (c.kind === 'text' ? c.text : '')).join('')
              const delMarks = trackDel
                ? marks
                : buildMarksFromContext(
                    rFmt,
                    linkHref,
                    trackIns,
                    { id: 'del-0', author: 'Author', date: '' },
                    activeComments
                  )
              pushTextRun(currentInline, txt, delMarks)
            } else if (rc.local === 'tab') {
              pushTextRun(currentInline, '\t', marks)
            } else if (rc.local === 'br' || rc.local === 'cr') {
              const brType = attr(rc, 'type')?.toLowerCase()
              if (brType === 'page') {
                flushInline()
                segments.push({ kind: 'block', node: { type: 'pageBreak' } })
              } else {
                currentInline.push({ type: 'hardBreak' })
              }
            } else if (rc.local === 'drawing' || rc.local === 'pict') {
              const imgNode = extractDrawingOrPict(rc)
              if (imgNode) {
                flushInline()
                segments.push({ kind: 'block', node: imgNode })
              }
            }
          }
        }
      }
    }

    walkChildren(pEl.children, null, null, null)
    flushInline()
    return segments
  }

  const parseBlockSequence = (elements: XmlNode[]): DocJson[] => {
    const out: DocJson[] = []
    let pendingLists: PendingListItem[] = []
    let pendingCodeLines: string[] = []
    let pendingQuotes: DocJson[] = []

    const flushCode = (): void => {
      if (pendingCodeLines.length > 0) {
        out.push({
          type: 'codeBlock',
          content: [{ type: 'text', text: pendingCodeLines.join('\n') }]
        })
        pendingCodeLines = []
      }
    }

    const flushQuotes = (): void => {
      if (pendingQuotes.length > 0) {
        out.push({
          type: 'blockquote',
          content: pendingQuotes
        })
        pendingQuotes = []
      }
    }

    const flushLists = (): void => {
      if (pendingLists.length > 0) {
        out.push(...buildNestedListTree(pendingLists))
        pendingLists = []
      }
    }

    const flushAllPending = (): void => {
      flushLists()
      flushQuotes()
      flushCode()
    }

    for (const node of elements) {
      if (node.kind !== 'element') continue

      if (node.local === 'commentRangeStart') {
        const cid = attr(node, 'id')
        if (cid) activeComments.add(cid)
        continue
      }
      if (node.local === 'commentRangeEnd') {
        const cid = attr(node, 'id')
        if (cid) activeComments.delete(cid)
        continue
      }
      if (node.local === 'sdt') {
        const content = childByLocal(node, 'sdtContent')
        if (content) {
          flushAllPending()
          out.push(...parseBlockSequence(content.children))
        }
        continue
      }

      if (node.local === 'tbl') {
        flushAllPending()
        const tableNode = parseTableElement(node)
        if (tableNode) out.push(tableNode)
        continue
      }

      if (node.local !== 'p') continue

      const pPr = childByLocal(node, 'pPr')
      const styleId = attr(childByLocal(pPr, 'pStyle'), 'val')
      const styleInfo = classifyParagraphStyle(styleId, styles)
      const inheritedRunFmt = styleId ? styles.get(styleId)?.rPr : undefined

      if (isOnVal(childByLocal(pPr, 'pageBreakBefore'))) {
        flushAllPending()
        out.push({ type: 'pageBreak' })
      }

      // Horizontal rule detection (bottom paragraph border on empty paragraph)
      const pBdr = childByLocal(pPr, 'pBdr')
      const bottomBdr = childByLocal(pBdr, 'bottom')
      const leftBdr = childByLocal(pBdr, 'left')
      const shdFill = normalizeHex6(attr(childByLocal(pPr, 'shd'), 'fill'))
      const calloutKindAttr = attr(node, 'callout')

      const align = parseAlignVal(attr(childByLocal(pPr, 'jc'), 'val')) ?? styleInfo.align
      const indLeftTwips = Number(attr(childByLocal(pPr, 'ind'), 'left'))
      const indent =
        Number.isFinite(indLeftTwips) && indLeftTwips > 0
          ? Math.min(8, Math.round(indLeftTwips / 720))
          : 0
      const spacingEl = childByLocal(pPr, 'spacing')
      const lineTwips = Number(attr(spacingEl, 'line'))
      let lineSpacing: string | null = null
      if (Number.isFinite(lineTwips) && lineTwips > 0 && (attr(spacingEl, 'lineRule') ?? 'auto') === 'auto') {
        const ratio = Math.round((lineTwips / 240) * 100) / 100
        if (ratio !== 1 && ratio !== 1.15) lineSpacing = String(ratio)
        else if (ratio === 1.15) lineSpacing = '1.15'
      }

      const numPr = childByLocal(pPr, 'numPr')
      const numId = attr(childByLocal(numPr, 'numId'), 'val') ?? styleInfo.numId
      const ilvlRaw = attr(childByLocal(numPr, 'ilvl'), 'val')
      const ilvl = ilvlRaw !== undefined ? parseInt(ilvlRaw, 10) : (styleInfo.ilvl ?? 0)
      const isListPara = !!numId && numId !== '0'
      const taskAttr = attr(node, 'task')

      const segments = parseParagraphSegments(node, inheritedRunFmt)

      // Pure horizontal rule paragraph
      if (segments.length === 0 && bottomBdr && !leftBdr && !shdFill) {
        flushAllPending()
        out.push({ type: 'horizontalRule' })
        continue
      }

      // Code paragraph grouping
      if (styleInfo.kind === 'code') {
        flushLists()
        flushQuotes()
        const rawLine = segments
          .filter((s): s is { kind: 'inline'; nodes: DocJson[] } => s.kind === 'inline')
          .flatMap((s) => s.nodes)
          .map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? '')))
          .join('')
        pendingCodeLines.push(rawLine)
        continue
      }
      flushCode()

      // Task checkbox or list item
      if (taskAttr === '0' || taskAttr === '1' || isListPara) {
        flushQuotes()
        const inlineNodes = segments
          .filter((s): s is { kind: 'inline'; nodes: DocJson[] } => s.kind === 'inline')
          .flatMap((s) => s.nodes)

        let isTask = taskAttr === '0' || taskAttr === '1'
        let checked = taskAttr === '1'

        // Also recognize leading ☐ / ☑ checkbox glyphs in Word paragraphs
        if (!isTask && inlineNodes.length > 0 && inlineNodes[0].type === 'text' && inlineNodes[0].text) {
          const m = /^([☐☑])\s*/.exec(inlineNodes[0].text)
          if (m) {
            isTask = true
            checked = m[1] === '☑'
            inlineNodes[0] = { ...inlineNodes[0], text: inlineNodes[0].text.slice(m[0].length) }
            if (!inlineNodes[0].text) inlineNodes.shift()
          }
        }

        const numResolved = numId ? resolveNum(numId, ilvl) : { isOrdered: false, start: 1 }
        const itemBlocks: DocJson[] = [
          {
            type: 'paragraph',
            ...(align ? { attrs: { textAlign: align } } : {}),
            ...(inlineNodes.length > 0 ? { content: inlineNodes } : {})
          }
        ]
        for (const s of segments) {
          if (s.kind === 'block') itemBlocks.push(s.node)
        }

        pendingLists.push({
          isOrdered: numResolved.isOrdered,
          isTask,
          checked,
          level: Math.max(0, Number.isFinite(ilvl) ? ilvl : 0),
          blocks: itemBlocks
        })
        continue
      }

      // Check standalone task checkbox paragraph even without numPr
      if (
        segments.length === 1 &&
        segments[0].kind === 'inline' &&
        segments[0].nodes[0]?.type === 'text' &&
        /^[☐☑]\s+/.test(segments[0].nodes[0].text ?? '')
      ) {
        flushQuotes()
        const inlineNodes = [...segments[0].nodes]
        const firstText = inlineNodes[0].text!
        const checked = firstText.startsWith('☑')
        inlineNodes[0] = { ...inlineNodes[0], text: firstText.replace(/^[☐☑]\s+/, '') }
        if (!inlineNodes[0].text) inlineNodes.shift()
        pendingLists.push({
          isOrdered: false,
          isTask: true,
          checked,
          level: 0,
          blocks: [{ type: 'paragraph', ...(inlineNodes.length ? { content: inlineNodes } : {}) }]
        })
        continue
      }

      flushLists()

      // Quote paragraph grouping
      if (styleInfo.kind === 'quote') {
        const inlineNodes = segments
          .filter((s): s is { kind: 'inline'; nodes: DocJson[] } => s.kind === 'inline')
          .flatMap((s) => s.nodes)
        pendingQuotes.push({
          type: 'paragraph',
          ...(inlineNodes.length ? { content: inlineNodes } : {})
        })
        continue
      }
      flushQuotes()

      // Callout paragraph (custom attr or left border + non-white background fill)
      if (calloutKindAttr || (leftBdr && shdFill && shdFill !== 'FFFFFF')) {
        const inlineNodes = segments
          .filter((s): s is { kind: 'inline'; nodes: DocJson[] } => s.kind === 'inline')
          .flatMap((s) => s.nodes)
        const inferredKind =
          calloutKindAttr ||
          (shdFill === 'FEF3C7' || shdFill === 'FFFBEB'
            ? 'warning'
            : shdFill === 'FEE2E2' || shdFill === 'FEF2F2'
              ? 'caution'
              : shdFill === 'DCFCE7' || shdFill === 'ECFDF5'
                ? 'tip'
                : 'info')
        out.push({
          type: 'callout',
          attrs: { kind: inferredKind },
          content: [
            {
              type: 'paragraph',
              ...(inlineNodes.length ? { content: inlineNodes } : {})
            }
          ]
        })
        for (const s of segments) {
          if (s.kind === 'block') out.push(s.node)
        }
        continue
      }

      const buildTextParaOrHeading = (inlineNodes: DocJson[]): DocJson => {
        if (styleInfo.kind === 'heading') {
          const attrs: Record<string, unknown> = { level: styleInfo.headingLevel ?? 1 }
          if (align) attrs.textAlign = align
          if (indent > 0) attrs.indent = indent
          return {
            type: 'heading',
            attrs,
            ...(inlineNodes.length ? { content: inlineNodes } : {})
          }
        }
        const pAttrs: Record<string, unknown> = {}
        if (align) pAttrs.textAlign = align
        if (indent > 0) pAttrs.indent = indent
        if (lineSpacing) pAttrs.lineSpacing = lineSpacing
        if (shdFill && shdFill !== 'FFFFFF') pAttrs.shading = `#${shdFill}`
        if (styleInfo.kind === 'title') pAttrs.role = 'title'
        else if (styleInfo.kind === 'subtitle') pAttrs.role = 'subtitle'
        return {
          type: 'paragraph',
          ...(Object.keys(pAttrs).length > 0 ? { attrs: pAttrs } : {}),
          ...(inlineNodes.length ? { content: inlineNodes } : {})
        }
      }

      if (segments.length === 0) {
        out.push(buildTextParaOrHeading([]))
      } else {
        for (const seg of segments) {
          if (seg.kind === 'block') out.push(seg.node)
          else out.push(buildTextParaOrHeading(seg.nodes))
        }
      }
    }

    flushAllPending()
    return out
  }

  const parseTableElement = (tblEl: XmlElement): DocJson | null => {
    const trEls = childrenByLocal(tblEl, 'tr')
    if (trEls.length === 0) return null

    // Track active vertical merges by grid column index: col -> { cell: DocJson, colspan: number }
    const activeVMerge = new Map<number, { cell: DocJson; colspan: number }>()
    const tableRows: DocJson[] = []

    trEls.forEach((trEl, rowIdx) => {
      const trPr = childByLocal(trEl, 'trPr')
      const isHeaderRow = !!childByLocal(trPr, 'tblHeader')
      const tcEls = childrenByLocal(trEl, 'tc')
      const rowCells: DocJson[] = []
      let gridCol = 0

      for (const tcEl of tcEls) {
        const tcPr = childByLocal(tcEl, 'tcPr')
        const colspan = Math.max(1, parseInt(attr(childByLocal(tcPr, 'gridSpan'), 'val') ?? '1', 10) || 1)
        const vMergeEl = childByLocal(tcPr, 'vMerge')
        const vMergeVal = vMergeEl ? (attr(vMergeEl, 'val') ?? 'continue').toLowerCase() : null

        if (vMergeVal === 'continue') {
          const origin = activeVMerge.get(gridCol)
          if (origin) {
            origin.cell.attrs = {
              ...origin.cell.attrs,
              rowspan: (Number(origin.cell.attrs?.rowspan) || 1) + 1
            }
            gridCol += colspan
            continue
          }
        }

        // Clear any previous vMerge entries overlapped by this cell
        for (let c = gridCol; c < gridCol + colspan; c++) {
          activeVMerge.delete(c)
        }

        const shdFill = normalizeHex6(attr(childByLocal(tcPr, 'shd'), 'fill'))
        const tcW = Number(attr(childByLocal(tcPr, 'tcW'), 'w'))
        const tcWType = attr(childByLocal(tcPr, 'tcW'), 'type') ?? 'dxa'
        const colwidthPx =
          tcWType === 'dxa' && Number.isFinite(tcW) && tcW > 0
            ? Math.round((twipsToPt(tcW) * 96) / 72)
            : undefined

        const cellBlocks = parseBlockSequence(tcEl.children)
        if (cellBlocks.length === 0) {
          cellBlocks.push({ type: 'paragraph' })
        }

        const cellAttrs: Record<string, unknown> = {}
        if (colspan > 1) cellAttrs.colspan = colspan
        if (shdFill && shdFill !== 'FFFFFF') cellAttrs.backgroundColor = `#${shdFill}`
        if (colwidthPx && colspan === 1) cellAttrs.colwidth = [colwidthPx]

        const cellNode: DocJson = {
          type: isHeaderRow || (rowIdx === 0 && isHeaderRow) ? 'tableHeader' : 'tableCell',
          ...(Object.keys(cellAttrs).length > 0 ? { attrs: cellAttrs } : {}),
          content: cellBlocks
        }

        if (vMergeVal === 'restart') {
          activeVMerge.set(gridCol, { cell: cellNode, colspan })
        }

        rowCells.push(cellNode)
        gridCol += colspan
      }

      if (rowCells.length > 0) {
        tableRows.push({ type: 'tableRow', content: rowCells })
      }
    })

    return tableRows.length > 0 ? { type: 'table', content: tableRows } : null
  }

  const blocks = parseBlockSequence(body.children)
  if (blocks.length === 0) {
    blocks.push({ type: 'paragraph' })
  }

  return {
    content: { type: 'doc', content: blocks },
    pageSetup,
    headerText,
    footerText,
    comments,
    docxContainer: zipMap
  }
}

// ---------------------------------------------------------------------------
// ECMA-376 Lossless DOCX Serializer
// ---------------------------------------------------------------------------

function buildDefaultStylesXml(setup: PageSetup): string {
  const font = escXmlAttr(setup.defaultFontFamily || 'Calibri')
  const halfPt = Math.round((setup.defaultFontSizePt || 11) * 2)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${WORD_NS}">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="Microsoft YaHei" w:cs="${font}"/>
        <w:sz w:val="${halfPt}"/>
        <w:szCs w:val="${halfPt}"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/><w:qFormat/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:spacing w:before="120" w:after="240"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="56"/><w:szCs w:val="56"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle">
    <w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:spacing w:after="200"/></w:pPr>
    <w:rPr><w:i/><w:color w:val="5A5A64"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="180" w:after="60"/><w:outlineLvl w:val="3"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading5">
    <w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="4"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="21"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading6">
    <w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="5"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="5A5A64"/><w:sz w:val="20"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:ind w:left="480"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="2BB68B"/></w:pBdr></w:pPr>
    <w:rPr><w:i/><w:color w:val="4B4843"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Code">
    <w:name w:val="Code"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:after="40" w:line="240" w:lineRule="auto"/><w:shd w:val="clear" w:color="auto" w:fill="F3F1ED"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="ListParagraph">
    <w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:ind w:left="720"/></w:pPr>
  </w:style>
  <w:style w:type="character" w:styleId="InlineCode">
    <w:name w:val="Inline Code"/>
    <w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F3F1ED"/></w:rPr>
  </w:style>
  <w:style w:type="character" w:styleId="Hyperlink">
    <w:name w:val="Hyperlink"/>
    <w:rPr><w:color w:val="1D9470"/><w:u w:val="single"/></w:rPr>
  </w:style>
</w:styles>`
}

function buildDefaultNumberingXml(): string {
  const bulletLevels: string[] = []
  const decimalLevels: string[] = []
  for (let lvl = 0; lvl <= 8; lvl++) {
    const left = (lvl + 1) * 720
    bulletLevels.push(
      `<w:lvl w:ilvl="${lvl}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${left}" w:hanging="360"/></w:pPr></w:lvl>`
    )
    decimalLevels.push(
      `<w:lvl w:ilvl="${lvl}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%${lvl + 1}."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${left}" w:hanging="360"/></w:pPr></w:lvl>`
    )
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${WORD_NS}">
  <w:abstractNum w:abstractNumId="0">${bulletLevels.join('')}</w:abstractNum>
  <w:abstractNum w:abstractNumId="1">${decimalLevels.join('')}</w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`
}

function buildSimpleHeaderOrFooterXml(kind: 'hdr' | 'ftr', text: string): string {
  const lines = text.split('\n')
  const paras = lines
    .map(
      (line) =>
        `<w:p><w:r><w:rPr><w:color w:val="65615A"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${escXml(line)}</w:t></w:r></w:p>`
    )
    .join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:${kind} xmlns:w="${WORD_NS}">${paras || '<w:p/>'}</w:${kind}>`
}

function buildCommentsXml(comments: DocComment[]): string {
  const items = comments.map((c) => {
    const repliesAttr =
      c.replies && c.replies.length > 0 ? ` byndery:replies="${escXmlAttr(JSON.stringify(c.replies))}"` : ''
    const resolvedAttr = c.resolved ? ' byndery:resolved="1"' : ''
    const paras = (c.text || '')
      .split('\n')
      .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escXml(line)}</w:t></w:r></w:p>`)
      .join('')
    return `<w:comment w:id="${escXmlAttr(c.id)}" w:author="${escXmlAttr(c.author || 'Reviewer')}" w:date="${escXmlAttr(c.date || new Date().toISOString())}"${resolvedAttr}${repliesAttr}>${paras || '<w:p/>'}</w:comment>`
  })
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${WORD_NS}" xmlns:byndery="${BYNDERY_NS}">${items.join('')}</w:comments>`
}

export function serializeDocxBytes(doc: RichDocument): Uint8Array {
  // Clone untouched ZIP entries from original container if any
  const zipOut: Zippable = {}
  if (doc.docxContainer) {
    for (const [k, v] of Object.entries(doc.docxContainer)) {
      zipOut[k] = v
    }
  }

  // Parse existing word/_rels/document.xml.rels so untouched parts stay linked
  const existingRels = doc.docxContainer
    ? parseRelsXml(readXmlFromZip(doc.docxContainer, 'word/_rels/document.xml.rels'))
    : new Map<string, RelEntry>()

  const outRels: RelEntry[] = []
  let maxRelNum = 0
  let existingHdrRel: RelEntry | null = null
  let existingFtrRel: RelEntry | null = null

  for (const rel of existingRels.values()) {
    const m = /^rId(\d+)$/i.exec(rel.id)
    if (m) maxRelNum = Math.max(maxRelNum, parseInt(m[1], 10))
    if (rel.type === REL_TYPE_HYPERLINK || rel.type === REL_TYPE_COMMENTS) {
      // Rebuilt dynamically from AST & comments
      continue
    }
    if (rel.type === REL_TYPE_HEADER && !existingHdrRel) existingHdrRel = rel
    if (rel.type === REL_TYPE_FOOTER && !existingFtrRel) existingFtrRel = rel
    outRels.push({ ...rel })
  }

  const allocRelId = (): string => {
    maxRelNum++
    return `rId${maxRelNum}`
  }

  const ensureRel = (type: string, target: string, targetMode?: string): string => {
    const hit = outRels.find((r) => r.type === type && r.target === target && r.targetMode === targetMode)
    if (hit) return hit.id
    const id = allocRelId()
    outRels.push({ id, type, target, ...(targetMode ? { targetMode } : {}) })
    return id
  }

  // Ensure core styles & numbering exist
  if (!zipOut['word/styles.xml']) {
    zipOut['word/styles.xml'] = strToU8(buildDefaultStylesXml(doc.pageSetup))
  }
  ensureRel(REL_TYPE_STYLES, 'styles.xml')

  if (!zipOut['word/numbering.xml']) {
    zipOut['word/numbering.xml'] = strToU8(buildDefaultNumberingXml())
  }
  ensureRel(REL_TYPE_NUMBERING, 'numbering.xml')

  // Media embedding deduplication map (dataUrl -> rId)
  const imageRelByDataUrl = new Map<string, string>()
  const addedImageExts = new Set<string>()
  let mediaCounter = 1
  while (zipOut[`word/media/image${mediaCounter}.png`] || zipOut[`word/media/image${mediaCounter}.jpeg`]) {
    mediaCounter++
  }

  const registerImageSrc = (src: string): string | null => {
    if (!src) return null
    const cached = imageRelByDataUrl.get(src)
    if (cached) return cached

    const parsed = parseDataUrl(src)
    if (parsed) {
      while (zipOut[`word/media/image${mediaCounter}.${parsed.ext}`]) mediaCounter++
      const fileName = `image${mediaCounter++}.${parsed.ext}`
      zipOut[`word/media/${fileName}`] = parsed.bytes
      addedImageExts.add(parsed.ext)
      const rId = ensureRel(REL_TYPE_IMAGE, `media/${fileName}`)
      imageRelByDataUrl.set(src, rId)
      return rId
    }

    if (/^https?:/i.test(src)) {
      const rId = ensureRel(REL_TYPE_IMAGE, src, 'External')
      imageRelByDataUrl.set(src, rId)
      return rId
    }
    return null
  }

  const registerHyperlink = (href: string): { rId?: string; anchor?: string } => {
    if (href.startsWith('#')) {
      return { anchor: href.slice(1) }
    }
    return { rId: ensureRel(REL_TYPE_HYPERLINK, href, 'External') }
  }

  // Comments part
  const hasComments = doc.comments.length > 0 || !!zipOut['word/comments.xml']
  if (hasComments) {
    zipOut['word/comments.xml'] = strToU8(buildCommentsXml(doc.comments))
    ensureRel(REL_TYPE_COMMENTS, 'comments.xml')
  }

  // Header & Footer parts
  let headerRelId: string | null = null
  if (doc.headerText.trim() || existingHdrRel) {
    const target = existingHdrRel ? existingHdrRel.target : 'header1.xml'
    const zipTarget = resolveWordZipTarget(target)
    zipOut[zipTarget] = strToU8(buildSimpleHeaderOrFooterXml('hdr', doc.headerText))
    headerRelId = existingHdrRel ? existingHdrRel.id : ensureRel(REL_TYPE_HEADER, target)
  }

  let footerRelId: string | null = null
  if (doc.footerText.trim() || existingFtrRel) {
    const target = existingFtrRel ? existingFtrRel.target : 'footer1.xml'
    const zipTarget = resolveWordZipTarget(target)
    zipOut[zipTarget] = strToU8(buildSimpleHeaderOrFooterXml('ftr', doc.footerText))
    footerRelId = existingFtrRel ? existingFtrRel.id : ensureRel(REL_TYPE_FOOTER, target)
  }

  // Build word/document.xml body elements
  let docPrIdCounter = 1
  let changeIdCounter = 100
  const openCommentRanges = new Set<string>()
  const closedCommentRanges = new Set<string>()

  const buildRunPrXml = (marks: Array<{ type: string; attrs?: Record<string, unknown> }>): XmlElement | null => {
    const children: XmlNode[] = []
    const has = (t: string): boolean => marks.some((m) => m.type === t)
    const get = (t: string) => marks.find((m) => m.type === t)

    if (has('code')) {
      children.push(mkEl('w:rStyle', { 'w:val': 'InlineCode' }))
      children.push(mkEl('w:rFonts', { 'w:ascii': 'Consolas', 'w:hAnsi': 'Consolas', 'w:cs': 'Consolas' }))
    } else if (has('link')) {
      children.push(mkEl('w:rStyle', { 'w:val': 'Hyperlink' }))
    }

    const ts = get('textStyle')?.attrs
    if (ts?.fontFamily && !has('code')) {
      const f = String(ts.fontFamily).replace(/['"]/g, '').split(',')[0].trim()
      if (f) children.push(mkEl('w:rFonts', { 'w:ascii': f, 'w:hAnsi': f, 'w:cs': f }))
    }

    if (has('bold')) children.push(mkEl('w:b'))
    if (has('italic')) children.push(mkEl('w:i'))
    if (has('underline') || has('link')) children.push(mkEl('w:u', { 'w:val': 'single' }))
    if (has('strike')) children.push(mkEl('w:strike'))
    if (has('subscript')) children.push(mkEl('w:vertAlign', { 'w:val': 'subscript' }))
    else if (has('superscript')) children.push(mkEl('w:vertAlign', { 'w:val': 'superscript' }))

    const colorHex = normalizeHex6(String(ts?.color ?? ''))
    if (colorHex) {
      children.push(mkEl('w:color', { 'w:val': colorHex }))
    } else if (has('link')) {
      children.push(mkEl('w:color', { 'w:val': '1D9470' }))
    }

    if (ts?.fontSize) {
      const ptMatch = /^(\d+(?:\.\d+)?)\s*(pt|px)?$/i.exec(String(ts.fontSize).trim())
      if (ptMatch) {
        const rawVal = parseFloat(ptMatch[1])
        const pt = (ptMatch[2] ?? 'pt').toLowerCase() === 'px' ? (rawVal * 72) / 96 : rawVal
        const halfPt = Math.max(4, Math.round(pt * 2))
        children.push(mkEl('w:sz', { 'w:val': halfPt }), mkEl('w:szCs', { 'w:val': halfPt }))
      }
    }

    const hi = get('highlight')
    const bgHex = normalizeHex6(String(hi?.attrs?.color ?? ts?.backgroundColor ?? ''))
    if (bgHex) {
      children.push(mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': bgHex }))
    } else if (hi) {
      children.push(mkEl('w:highlight', { 'w:val': 'yellow' }))
    }

    return children.length > 0 ? mkEl('w:rPr', {}, children) : null
  }

  const buildDrawingRun = (imgNode: DocJson): XmlElement | null => {
    const src = String(imgNode.attrs?.src ?? '')
    const rId = registerImageSrc(src)
    if (!rId) return null
    const wPx = Number(imgNode.attrs?.width) || 420
    const hPx = Number(imgNode.attrs?.height) || Math.round(wPx * 0.65)
    const cx = pxToEmu(wPx)
    const cy = pxToEmu(hPx)
    const alt = String(imgNode.attrs?.alt ?? '')
    const id = docPrIdCounter++

    return mkEl('w:r', {}, [
      mkEl('w:drawing', {}, [
        mkEl('wp:inline', { distT: 0, distB: 0, distL: 0, distR: 0 }, [
          mkEl('wp:extent', { cx, cy }),
          mkEl('wp:docPr', { id, name: `Picture ${id}`, descr: alt }),
          mkEl('a:graphic', {}, [
            mkEl('a:graphicData', { uri: PIC_NS }, [
              mkEl('pic:pic', {}, [
                mkEl('pic:nvPicPr', {}, [
                  mkEl('pic:cNvPr', { id, name: `Picture ${id}`, descr: alt }),
                  mkEl('pic:cNvPicPr')
                ]),
                mkEl('pic:blipFill', {}, [
                  mkEl('a:blip', { 'r:embed': rId }),
                  mkEl('a:stretch', {}, [mkEl('a:fillRect')])
                ]),
                mkEl('pic:spPr', {}, [
                  mkEl('a:xfrm', {}, [
                    mkEl('a:off', { x: 0, y: 0 }),
                    mkEl('a:ext', { cx, cy })
                  ]),
                  mkEl('a:prstGeom', { prst: 'rect' }, [mkEl('a:avLst')])
                ])
              ])
            ])
          ])
        ])
      ])
    ])
  }

  const serializeInlineNodes = (nodes: DocJson[] | undefined): XmlNode[] => {
    const out: XmlNode[] = []
    const list = nodes ?? []

    const syncCommentsForMarks = (marks: Array<{ type: string; attrs?: Record<string, unknown> }>): void => {
      const nextSet = new Set<string>()
      for (const m of marks) {
        if (m.type === 'commentMark' && m.attrs?.commentId) {
          nextSet.add(String(m.attrs.commentId))
        }
      }
      // Close comment ranges that ended before this run
      for (const cid of [...openCommentRanges]) {
        if (!nextSet.has(cid)) {
          openCommentRanges.delete(cid)
          closedCommentRanges.add(cid)
          out.push(
            mkEl('w:commentRangeEnd', { 'w:id': cid }),
            mkEl('w:r', {}, [mkEl('w:commentReference', { 'w:id': cid })])
          )
        }
      }
      // Open newly started comment ranges
      for (const cid of nextSet) {
        if (!openCommentRanges.has(cid) && !closedCommentRanges.has(cid)) {
          openCommentRanges.add(cid)
          out.push(mkEl('w:commentRangeStart', { 'w:id': cid }))
        }
      }
    }

    for (const n of list) {
      if (n.type === 'hardBreak') {
        out.push(mkEl('w:r', {}, [mkEl('w:br')]))
        continue
      }
      if (n.type === 'image') {
        const dr = buildDrawingRun(n)
        if (dr) out.push(dr)
        continue
      }
      if (n.type !== 'text' || !n.text) continue

      const marks = (n.marks ?? []) as Array<{ type: string; attrs?: Record<string, unknown> }>
      syncCommentsForMarks(marks)

      const rPr = buildRunPrXml(marks)
      const insMark = marks.find((m) => m.type === 'trackInsertion')
      const delMark = marks.find((m) => m.type === 'trackDeletion')
      const linkMark = marks.find((m) => m.type === 'link' && m.attrs?.href)

      const runChildren: XmlNode[] = []
      if (rPr) runChildren.push(rPr)

      // Split on tabs so `\t` becomes `<w:tab/>`
      const tabParts = n.text.split('\t')
      tabParts.forEach((seg, idx) => {
        if (idx > 0) runChildren.push(mkEl('w:tab'))
        if (seg.length > 0) {
          runChildren.push(
            mkEl(delMark ? 'w:delText' : 'w:t', { 'xml:space': 'preserve' }, [mkText(seg)])
          )
        }
      })

      let el: XmlElement = mkEl('w:r', {}, runChildren)

      if (linkMark) {
        const { rId, anchor } = registerHyperlink(String(linkMark.attrs?.href ?? ''))
        el = mkEl(
          'w:hyperlink',
          {
            ...(rId ? { 'r:id': rId } : {}),
            ...(anchor ? { 'w:anchor': anchor } : {})
          },
          [el]
        )
      }

      if (delMark) {
        const rawId = String(delMark.attrs?.id ?? '')
        const numId = /^\d+$/.test(rawId) ? rawId : String(changeIdCounter++)
        el = mkEl(
          'w:del',
          {
            'w:id': numId,
            'w:author': String(delMark.attrs?.author ?? 'Author'),
            'w:date': String(delMark.attrs?.date || new Date().toISOString())
          },
          [el]
        )
      } else if (insMark) {
        const rawId = String(insMark.attrs?.id ?? '')
        const numId = /^\d+$/.test(rawId) ? rawId : String(changeIdCounter++)
        el = mkEl(
          'w:ins',
          {
            'w:id': numId,
            'w:author': String(insMark.attrs?.author ?? 'Author'),
            'w:date': String(insMark.attrs?.date || new Date().toISOString())
          },
          [el]
        )
      }

      out.push(el)
    }

    return out
  }

  const closeRemainingCommentsInto = (target: XmlNode[]): void => {
    for (const cid of [...openCommentRanges]) {
      openCommentRanges.delete(cid)
      closedCommentRanges.add(cid)
      target.push(
        mkEl('w:commentRangeEnd', { 'w:id': cid }),
        mkEl('w:r', {}, [mkEl('w:commentReference', { 'w:id': cid })])
      )
    }
  }

  const buildParagraphXml = (
    pNode: DocJson,
    opts: {
      styleId?: string
      numId?: string
      ilvl?: number
      taskChecked?: boolean
      calloutKind?: string
    } = {}
  ): XmlElement => {
    const pPrChildren: XmlNode[] = []
    const role = pNode.attrs?.role
    const styleId =
      opts.styleId ||
      (pNode.type === 'heading'
        ? `Heading${Math.max(1, Math.min(6, Number(pNode.attrs?.level) || 1))}`
        : role === 'title'
          ? 'Title'
          : role === 'subtitle'
            ? 'Subtitle'
            : undefined)

    if (styleId) pPrChildren.push(mkEl('w:pStyle', { 'w:val': styleId }))

    if (opts.numId) {
      pPrChildren.push(
        mkEl('w:numPr', {}, [
          mkEl('w:ilvl', { 'w:val': opts.ilvl ?? 0 }),
          mkEl('w:numId', { 'w:val': opts.numId })
        ])
      )
    }

    const indent = Number(pNode.attrs?.indent) || 0
    if (indent > 0 && !opts.numId) {
      pPrChildren.push(mkEl('w:ind', { 'w:left': indent * 720 }))
    }

    const align = pNode.attrs?.textAlign
    if (align && align !== 'left') {
      pPrChildren.push(mkEl('w:jc', { 'w:val': align === 'justify' ? 'both' : String(align) }))
    }

    const ls = Number(pNode.attrs?.lineSpacing)
    if (Number.isFinite(ls) && ls > 0) {
      pPrChildren.push(mkEl('w:spacing', { 'w:line': Math.round(ls * 240), 'w:lineRule': 'auto' }))
    }

    if (opts.calloutKind) {
      const fill =
        opts.calloutKind === 'warning'
          ? 'FEF3C7'
          : opts.calloutKind === 'caution'
            ? 'FEE2E2'
            : opts.calloutKind === 'tip'
              ? 'DCFCE7'
              : 'E0F2FE'
      const border =
        opts.calloutKind === 'warning'
          ? 'D97706'
          : opts.calloutKind === 'caution'
            ? 'DC2626'
            : opts.calloutKind === 'tip'
              ? '16A34A'
              : '0284C7'
      pPrChildren.push(
        mkEl('w:pBdr', {}, [
          mkEl('w:left', { 'w:val': 'single', 'w:sz': 24, 'w:space': 10, 'w:color': border })
        ]),
        mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': fill })
      )
    } else if (pNode.attrs?.shading) {
      const fill = normalizeHex6(String(pNode.attrs.shading))
      if (fill) pPrChildren.push(mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': fill }))
    }

    const pChildren: XmlNode[] = []
    if (pPrChildren.length > 0) pChildren.push(mkEl('w:pPr', {}, pPrChildren))

    if (opts.taskChecked !== undefined) {
      pChildren.push(
        mkEl('w:r', {}, [mkEl('w:t', { 'xml:space': 'preserve' }, [mkText(opts.taskChecked ? '☑ ' : '☐ ')])])
      )
    }

    pChildren.push(...serializeInlineNodes(pNode.content))

    const pAttrs: Record<string, string> = {}
    if (opts.taskChecked !== undefined) pAttrs['byndery:task'] = opts.taskChecked ? '1' : '0'
    if (opts.calloutKind) pAttrs['byndery:callout'] = opts.calloutKind

    return mkEl('w:p', pAttrs, pChildren)
  }

  const serializeTableXml = (tblNode: DocJson): XmlElement => {
    const rows = tblNode.content ?? []
    // Track vertical merge spans remaining per grid column: col -> { remainingRows, colspan, bgHex }
    const vSpans = new Map<number, { remaining: number; colspan: number; bgHex: string | null }>()

    const trElements: XmlNode[] = []
    let maxCols = 1

    for (const row of rows) {
      const cells = row.content ?? []
      const isHeader = cells.length > 0 && cells.every((c) => c.type === 'tableHeader')
      const tcElements: XmlNode[] = []
      let gridCol = 0

      const emitCoveredIfNeeded = (): void => {
        while (vSpans.has(gridCol)) {
          const span = vSpans.get(gridCol)!
          const tcPrKids: XmlNode[] = [mkEl('w:vMerge')]
          if (span.colspan > 1) tcPrKids.unshift(mkEl('w:gridSpan', { 'w:val': span.colspan }))
          if (span.bgHex) tcPrKids.push(mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': span.bgHex }))
          tcElements.push(mkEl('w:tc', {}, [mkEl('w:tcPr', {}, tcPrKids), mkEl('w:p')]))
          span.remaining--
          const adv = span.colspan
          if (span.remaining <= 0) vSpans.delete(gridCol)
          gridCol += adv
        }
      }

      for (const cell of cells) {
        emitCoveredIfNeeded()
        const colspan = Math.max(1, Number(cell.attrs?.colspan) || 1)
        const rowspan = Math.max(1, Number(cell.attrs?.rowspan) || 1)
        const bgHex = normalizeHex6(String(cell.attrs?.backgroundColor ?? ''))
        const colW = Array.isArray(cell.attrs?.colwidth) ? Number(cell.attrs.colwidth[0]) : 0

        const tcPrKids: XmlNode[] = []
        if (colW > 0) {
          tcPrKids.push(mkEl('w:tcW', { 'w:w': ptToTwips((colW * 72) / 96), 'w:type': 'dxa' }))
        } else {
          tcPrKids.push(mkEl('w:tcW', { 'w:w': 2400 * colspan, 'w:type': 'dxa' }))
        }
        if (colspan > 1) tcPrKids.push(mkEl('w:gridSpan', { 'w:val': colspan }))
        if (rowspan > 1) {
          tcPrKids.push(mkEl('w:vMerge', { 'w:val': 'restart' }))
          vSpans.set(gridCol, { remaining: rowspan - 1, colspan, bgHex })
        }
        if (bgHex) {
          tcPrKids.push(mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': bgHex }))
        } else if (cell.type === 'tableHeader') {
          tcPrKids.push(mkEl('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': 'F3F1ED' }))
        }

        const cellBody = serializeBlocks(cell.content ?? [])
        if (cellBody.length === 0) cellBody.push(mkEl('w:p'))

        tcElements.push(mkEl('w:tc', {}, [mkEl('w:tcPr', {}, tcPrKids), ...cellBody]))
        gridCol += colspan
      }

      emitCoveredIfNeeded()
      maxCols = Math.max(maxCols, gridCol)

      const trKids: XmlNode[] = []
      if (isHeader) trKids.push(mkEl('w:trPr', {}, [mkEl('w:tblHeader')]))
      trKids.push(...tcElements)
      trElements.push(mkEl('w:tr', {}, trKids))
    }

    const tblPr = mkEl('w:tblPr', {}, [
      mkEl('w:tblW', { 'w:w': 5000, 'w:type': 'pct' }),
      mkEl('w:tblBorders', {}, [
        mkEl('w:top', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' }),
        mkEl('w:left', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' }),
        mkEl('w:bottom', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' }),
        mkEl('w:right', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' }),
        mkEl('w:insideH', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' }),
        mkEl('w:insideV', { 'w:val': 'single', 'w:sz': 6, 'w:space': 0, 'w:color': 'CFC9BE' })
      ])
    ])

    const gridCols = Array.from({ length: maxCols }, () => mkEl('w:gridCol', { 'w:w': 2400 }))
    return mkEl('w:tbl', {}, [tblPr, mkEl('w:tblGrid', {}, gridCols), ...trElements])
  }

  const serializeListInto = (listNode: DocJson, ilvl: number, target: XmlNode[]): void => {
    const isTask = listNode.type === 'taskList'
    const numId = isTask ? undefined : listNode.type === 'orderedList' ? '2' : '1'

    for (const item of listNode.content ?? []) {
      const checked = isTask ? !!item.attrs?.checked : undefined
      for (const child of item.content ?? []) {
        if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
          serializeListInto(child, Math.min(8, ilvl + 1), target)
        } else if (child.type === 'paragraph' || child.type === 'heading') {
          target.push(
            buildParagraphXml(child, {
              styleId: numId ? 'ListParagraph' : undefined,
              numId,
              ilvl,
              taskChecked: checked
            })
          )
        } else {
          target.push(...serializeBlocks([child]))
        }
      }
    }
  }

  const serializeBlocks = (blocks: DocJson[]): XmlNode[] => {
    const out: XmlNode[] = []
    for (const b of blocks) {
      switch (b.type) {
        case 'paragraph':
        case 'heading':
          out.push(buildParagraphXml(b))
          break
        case 'bulletList':
        case 'orderedList':
        case 'taskList':
          serializeListInto(b, 0, out)
          break
        case 'blockquote':
          for (const q of b.content ?? []) {
            if (q.type === 'paragraph' || q.type === 'heading') {
              out.push(buildParagraphXml(q, { styleId: 'Quote' }))
            } else {
              out.push(...serializeBlocks([q]))
            }
          }
          break
        case 'callout': {
          const kind = String(b.attrs?.kind ?? 'info')
          for (const c of b.content ?? []) {
            if (c.type === 'paragraph' || c.type === 'heading') {
              out.push(buildParagraphXml(c, { calloutKind: kind }))
            } else {
              out.push(...serializeBlocks([c]))
            }
          }
          break
        }
        case 'codeBlock': {
          const text = (b.content ?? []).map((c) => c.text ?? '').join('')
          for (const line of text.split('\n')) {
            out.push(
              buildParagraphXml(
                { type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] },
                { styleId: 'Code' }
              )
            )
          }
          break
        }
        case 'horizontalRule':
          out.push(
            mkEl('w:p', {}, [
              mkEl('w:pPr', {}, [
                mkEl('w:pBdr', {}, [
                  mkEl('w:bottom', { 'w:val': 'single', 'w:sz': 6, 'w:space': 1, 'w:color': 'CFC9BE' })
                ])
              ])
            ])
          )
          break
        case 'pageBreak':
          out.push(mkEl('w:p', {}, [mkEl('w:r', {}, [mkEl('w:br', { 'w:type': 'page' })])]))
          break
        case 'image': {
          const dr = buildDrawingRun(b)
          if (dr) out.push(mkEl('w:p', {}, [dr]))
          break
        }
        case 'table':
          out.push(serializeTableXml(b))
          break
        default:
          if (b.content) out.push(...serializeBlocks(b.content))
          break
      }
    }
    return out
  }

  const bodyNodes = serializeBlocks(doc.content.content ?? [])
  if (bodyNodes.length === 0) bodyNodes.push(mkEl('w:p'))
  if (openCommentRanges.size > 0) {
    const lastEl = bodyNodes[bodyNodes.length - 1]
    if (lastEl && lastEl.kind === 'element' && lastEl.local === 'p') {
      closeRemainingCommentsInto(lastEl.children)
    } else {
      const tailP = mkEl('w:p')
      closeRemainingCommentsInto(tailP.children)
      bodyNodes.push(tailP)
    }
  }

  // Section properties (<w:sectPr>)
  const { widthPt, heightPt } = pageDimensionsPt(doc.pageSetup)
  const sectChildren: XmlNode[] = []
  if (headerRelId) {
    sectChildren.push(mkEl('w:headerReference', { 'w:type': 'default', 'r:id': headerRelId }))
  }
  if (footerRelId) {
    sectChildren.push(mkEl('w:footerReference', { 'w:type': 'default', 'r:id': footerRelId }))
  }
  sectChildren.push(
    mkEl('w:pgSz', {
      'w:w': ptToTwips(widthPt),
      'w:h': ptToTwips(heightPt),
      ...(doc.pageSetup.orientation === 'landscape' ? { 'w:orient': 'landscape' } : {})
    }),
    mkEl('w:pgMar', {
      'w:top': ptToTwips(doc.pageSetup.marginsPt.top),
      'w:right': ptToTwips(doc.pageSetup.marginsPt.right),
      'w:bottom': ptToTwips(doc.pageSetup.marginsPt.bottom),
      'w:left': ptToTwips(doc.pageSetup.marginsPt.left),
      'w:header': 708,
      'w:footer': 708,
      'w:gutter': 0
    })
  )
  bodyNodes.push(mkEl('w:sectPr', {}, sectChildren))

  const documentEl = mkEl(
    'w:document',
    {
      'xmlns:w': WORD_NS,
      'xmlns:r': REL_OFFICE_NS,
      'xmlns:wp': WP_NS,
      'xmlns:a': A_NS,
      'xmlns:pic': PIC_NS,
      'xmlns:v': V_NS,
      'xmlns:byndery': BYNDERY_NS
    },
    [mkEl('w:body', {}, bodyNodes)]
  )
  zipOut['word/document.xml'] = strToU8(serializeXml(documentEl, { standalone: true }))

  // Write word/_rels/document.xml.rels
  const relsEl = mkEl(
    'Relationships',
    { xmlns: REL_PKG_NS },
    outRels.map((r) =>
      mkEl('Relationship', {
        Id: r.id,
        Type: r.type,
        Target: r.target,
        ...(r.targetMode ? { TargetMode: r.targetMode } : {})
      })
    )
  )
  zipOut['word/_rels/document.xml.rels'] = strToU8(serializeXml(relsEl, { standalone: true }))

  // Ensure package root _rels/.rels & docProps exist for newly synthesized documents
  if (!zipOut['_rels/.rels']) {
    const nowIso = new Date().toISOString()
    zipOut['docProps/core.xml'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:creator>byndery</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>
</cp:coreProperties>`
    )
    zipOut['docProps/app.xml'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>byndery</Application>
</Properties>`
    )
    const pkgRels = mkEl('Relationships', { xmlns: REL_PKG_NS }, [
      mkEl('Relationship', { Id: 'rId1', Type: REL_TYPE_DOC, Target: 'word/document.xml' }),
      mkEl('Relationship', { Id: 'rId2', Type: REL_TYPE_CORE, Target: 'docProps/core.xml' }),
      mkEl('Relationship', { Id: 'rId3', Type: REL_TYPE_APP, Target: 'docProps/app.xml' })
    ])
    zipOut['_rels/.rels'] = strToU8(serializeXml(pkgRels, { standalone: true }))
  }

  // Update or synthesize [Content_Types].xml while preserving untouched entries
  const existingCt = doc.docxContainer ? readXmlFromZip(doc.docxContainer, '[Content_Types].xml') : null
  const defaults = new Map<string, string>()
  const overrides = new Map<string, string>()

  if (existingCt) {
    for (const d of childrenByLocal(existingCt, 'Default')) {
      const ext = attr(d, 'Extension')?.toLowerCase()
      const ct = attr(d, 'ContentType')
      if (ext && ct) defaults.set(ext, ct)
    }
    for (const o of childrenByLocal(existingCt, 'Override')) {
      const pn = attr(o, 'PartName')
      const ct = attr(o, 'ContentType')
      if (pn && ct) overrides.set(pn, ct)
    }
  }

  defaults.set('rels', 'application/vnd.openxmlformats-package.relationships+xml')
  defaults.set('xml', 'application/xml')
  for (const ext of addedImageExts) {
    defaults.set(ext, extToMime(ext))
  }

  if (!overrides.has('/word/document.xml')) {
    overrides.set(
      '/word/document.xml',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
    )
  }
  overrides.set('/word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml')
  overrides.set('/word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml')
  if (zipOut['docProps/core.xml'] && !overrides.has('/docProps/core.xml')) {
    overrides.set('/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml')
  }
  if (zipOut['docProps/app.xml'] && !overrides.has('/docProps/app.xml')) {
    overrides.set('/docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml')
  }
  if (hasComments) {
    overrides.set('/word/comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml')
  }
  if (headerRelId) {
    const hdrTarget = outRels.find((r) => r.id === headerRelId)?.target ?? 'header1.xml'
    overrides.set(
      `/${resolveWordZipTarget(hdrTarget)}`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'
    )
  }
  if (footerRelId) {
    const ftrTarget = outRels.find((r) => r.id === footerRelId)?.target ?? 'footer1.xml'
    overrides.set(
      `/${resolveWordZipTarget(ftrTarget)}`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'
    )
  }

  const ctChildren: XmlNode[] = []
  for (const [ext, ct] of defaults) {
    ctChildren.push(mkEl('Default', { Extension: ext, ContentType: ct }))
  }
  for (const [pn, ct] of overrides) {
    ctChildren.push(mkEl('Override', { PartName: pn, ContentType: ct }))
  }
  zipOut['[Content_Types].xml'] = strToU8(
    serializeXml(mkEl('Types', { xmlns: CT_NS }, ctChildren), { standalone: true })
  )

  return zipSync(zipOut, { level: 6 })
}
