// Lossless OpenDocument Text (.odt) ODF 1.2/1.3 ZIP reader & writer.
// Preserves untouched ODF entries (meta.xml, settings.xml, Thumbnails/*,
// untouched Pictures/*) while parsing & updating content.xml, styles.xml,
// mimetype (uncompressed first ZIP entry), and META-INF/manifest.xml.

import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import {
  bytesToDataUrl,
  createBlankRichDocument,
  createDefaultPageSetup,
  extToMime,
  lengthToPt,
  lengthToPx,
  normalizeHex6,
  pageDimensionsPt,
  parseDataUrl,
  sniffImageMime,
  type DocComment,
  type DocJson,
  type PageSetup,
  type RichDocument
} from './model.ts'
import {
  attr,
  childByLocal,
  childrenByLocal,
  descendantsByLocal,
  mkEl,
  mkText,
  parseXml,
  serializeXml,
  xmlTextContent,
  type XmlElement,
  type XmlNode
} from './xml-lite.ts'

const ODT_MIMETYPE = 'application/vnd.oasis.opendocument.text'

const NS = {
  office: 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
  style: 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
  text: 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
  table: 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
  draw: 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
  fo: 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',
  xlink: 'http://www.w3.org/1999/xlink',
  dc: 'http://purl.org/dc/elements/1.1/',
  svg: 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
  manifest: 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0',
  byndery: 'https://byndery.dev/ns/odt/1'
}

interface OdtTextProps {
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
  trackIns?: { id: string; author: string; date: string }
  trackDel?: { id: string; author: string; date: string }
}

interface OdtParaProps {
  align?: 'left' | 'center' | 'right' | 'justify'
  indent?: number
  pageBreakBefore?: boolean
  pageBreakAfter?: boolean
  shading?: string
  calloutKind?: string
  role?: 'title' | 'subtitle' | 'quote' | 'code'
  textProps?: OdtTextProps
}

interface OdtCellProps {
  backgroundColor?: string
}

function readXmlFromZip(zipMap: Record<string, Uint8Array>, path: string): XmlElement | null {
  const b = zipMap[path]
  return b ? parseXml(strFromU8(b)).root : null
}

function parseTextProperties(tp: XmlElement | null): OdtTextProps {
  if (!tp) return {}
  const out: OdtTextProps = {}
  const fw = attr(tp, 'font-weight')
  if (fw === 'bold' || (fw && Number(fw) >= 600)) out.bold = true
  const fs = attr(tp, 'font-style')
  if (fs === 'italic' || fs === 'oblique') out.italic = true
  const ul = attr(tp, 'text-underline-style')
  if (ul && ul !== 'none') out.underline = true
  const st = attr(tp, 'text-line-through-style')
  if (st && st !== 'none') out.strike = true
  const pos = attr(tp, 'text-position') ?? ''
  if (pos.startsWith('sub') || pos.startsWith('-')) out.subscript = true
  else if (pos.startsWith('super') || /^[1-9]/.test(pos)) out.superscript = true

  const col = normalizeHex6(attr(tp, 'color'))
  if (col) out.color = `#${col}`
  const bg = normalizeHex6(attr(tp, 'background-color'))
  if (bg) out.highlight = `#${bg}`

  const fam = attr(tp, 'font-name') || attr(tp, 'font-family')
  if (fam) {
    out.fontFamily = fam.replace(/^['"]|['"]$/g, '')
    if (/mono|consolas|courier|menlo/i.test(out.fontFamily) && attr(tp, 'code') === '1') {
      out.code = true
    }
  }
  if (attr(tp, 'code') === '1') out.code = true

  const sz = attr(tp, 'font-size')
  if (sz && !sz.endsWith('%')) {
    const pt = lengthToPt(sz, 0)
    if (pt > 0) out.fontSizePt = Math.round(pt * 10) / 10
  }

  const insId = attr(tp, 'ins-id')
  if (insId) {
    out.trackIns = {
      id: insId,
      author: attr(tp, 'ins-author') ?? 'Author',
      date: attr(tp, 'ins-date') ?? ''
    }
  }
  const delId = attr(tp, 'del-id')
  if (delId) {
    out.trackDel = {
      id: delId,
      author: attr(tp, 'del-author') ?? 'Author',
      date: attr(tp, 'del-date') ?? ''
    }
  }

  return out
}

function collectOdtStyles(
  root: XmlElement | null,
  textStyles: Map<string, OdtTextProps>,
  paraStyles: Map<string, OdtParaProps>,
  listOrdered: Map<string, boolean>,
  cellStyles: Map<string, OdtCellProps>
): void {
  if (!root) return
  for (const sEl of descendantsByLocal(root, 'style')) {
    const name = attr(sEl, 'name')
    if (!name) continue
    const family = attr(sEl, 'family') ?? ''
    const parent = attr(sEl, 'parent-style-name') ?? ''
    const tp = parseTextProperties(childByLocal(sEl, 'text-properties'))

    if (family === 'text') {
      const inherited = parent ? textStyles.get(parent) : undefined
      textStyles.set(name, { ...inherited, ...tp })
    } else if (family === 'paragraph') {
      const inherited = parent ? paraStyles.get(parent) : undefined
      const pp = childByLocal(sEl, 'paragraph-properties')
      const rawAlign = attr(pp, 'text-align')?.toLowerCase()
      const align =
        rawAlign === 'center'
          ? 'center'
          : rawAlign === 'end' || rawAlign === 'right'
            ? 'right'
            : rawAlign === 'justify'
              ? 'justify'
              : rawAlign === 'start' || rawAlign === 'left'
                ? 'left'
                : inherited?.align
      const marginLeftPt = lengthToPt(attr(pp, 'margin-left'), 0)
      const indent = marginLeftPt > 0 ? Math.min(8, Math.round(marginLeftPt / 36)) : inherited?.indent
      const brBefore = attr(pp, 'break-before') === 'page'
      const brAfter = attr(pp, 'break-after') === 'page'
      const bg = normalizeHex6(attr(pp, 'background-color'))
      const calloutKind = attr(sEl, 'callout') || inherited?.calloutKind
      let role = inherited?.role
      if (/^title$/i.test(name)) role = 'title'
      else if (/^subtitle$/i.test(name)) role = 'subtitle'
      else if (/quote|quotation/i.test(name)) role = 'quote'
      else if (/code|preformatted/i.test(name)) role = 'code'

      paraStyles.set(name, {
        align,
        indent,
        pageBreakBefore: brBefore,
        pageBreakAfter: brAfter,
        shading: bg ? `#${bg}` : inherited?.shading,
        calloutKind,
        role,
        textProps: { ...inherited?.textProps, ...tp }
      })
    } else if (family === 'table-cell') {
      const tcp = childByLocal(sEl, 'table-cell-properties')
      const bg = normalizeHex6(attr(tcp, 'background-color'))
      if (bg) cellStyles.set(name, { backgroundColor: `#${bg}` })
    }
  }

  for (const lsEl of descendantsByLocal(root, 'list-style')) {
    const name = attr(lsEl, 'name')
    if (!name) continue
    const hasNumber = childrenByLocal(lsEl, 'list-level-style-number').length > 0
    listOrdered.set(name, hasNumber)
  }
}

export function parseOdtBytes(bytes: Uint8Array): RichDocument {
  if (!bytes || bytes.byteLength === 0) {
    return createBlankRichDocument()
  }

  const zipMap = unzipSync(bytes)
  const contentRoot = readXmlFromZip(zipMap, 'content.xml')
  const stylesRoot = readXmlFromZip(zipMap, 'styles.xml')
  if (!contentRoot) {
    return {
      ...createBlankRichDocument(),
      odtContainer: zipMap,
      warnings: ['content.xml was missing in ODT archive']
    }
  }

  const textStyles = new Map<string, OdtTextProps>()
  const paraStyles = new Map<string, OdtParaProps>()
  const listOrdered = new Map<string, boolean>()
  const cellStyles = new Map<string, OdtCellProps>()

  collectOdtStyles(stylesRoot, textStyles, paraStyles, listOrdered, cellStyles)
  collectOdtStyles(contentRoot, textStyles, paraStyles, listOrdered, cellStyles)

  const pageSetup: PageSetup = createDefaultPageSetup()
  let headerText = ''
  let footerText = ''

  if (stylesRoot) {
    const plProps = descendantsByLocal(stylesRoot, 'page-layout-properties')[0]
    if (plProps) {
      const wPt = lengthToPt(attr(plProps, 'page-width'), 595.3)
      const hPt = lengthToPt(attr(plProps, 'page-height'), 841.9)
      const orient = attr(plProps, 'print-orientation')?.toLowerCase()
      pageSetup.orientation = orient === 'landscape' || wPt > hPt ? 'landscape' : 'portrait'
      const shortPt = Math.min(wPt, hPt)
      pageSetup.size = Math.abs(shortPt - 612) < Math.abs(shortPt - 595.3) ? 'Letter' : 'A4'
      pageSetup.marginsPt = {
        top: Math.max(18, lengthToPt(attr(plProps, 'margin-top'), 72)),
        right: Math.max(18, lengthToPt(attr(plProps, 'margin-right'), 72)),
        bottom: Math.max(18, lengthToPt(attr(plProps, 'margin-bottom'), 72)),
        left: Math.max(18, lengthToPt(attr(plProps, 'margin-left'), 72))
      }
    }
    const masterPage = descendantsByLocal(stylesRoot, 'master-page')[0]
    if (masterPage) {
      headerText = xmlTextContent(childByLocal(masterPage, 'header')).trim()
      footerText = xmlTextContent(childByLocal(masterPage, 'footer')).trim()
    }
  }

  const comments: DocComment[] = []
  const activeComments = new Set<string>()
  let autoCommentSeq = 1

  const resolvePictureUrl = (href: string): string | null => {
    if (!href) return null
    if (/^(data:|https?:)/i.test(href)) return href
    const clean = href.replace(/^\.\//, '').replace(/^\//, '')
    const imgBytes = zipMap[clean]
    if (!imgBytes) return null
    return bytesToDataUrl(imgBytes, sniffImageMime(imgBytes, clean), clean)
  }

  const toMarks = (
    fmt: OdtTextProps,
    linkHref: string | null
  ): Array<{ type: string; attrs?: Record<string, unknown> }> => {
    const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = []
    if (fmt.bold) marks.push({ type: 'bold' })
    if (fmt.italic) marks.push({ type: 'italic' })
    if (fmt.underline) marks.push({ type: 'underline' })
    if (fmt.strike) marks.push({ type: 'strike' })
    if (fmt.code) marks.push({ type: 'code' })
    if (fmt.subscript) marks.push({ type: 'subscript' })
    if (fmt.superscript) marks.push({ type: 'superscript' })

    const ts: Record<string, unknown> = {}
    if (fmt.color) ts.color = fmt.color
    if (fmt.fontFamily) ts.fontFamily = fmt.fontFamily
    if (fmt.fontSizePt) ts.fontSize = `${fmt.fontSizePt}pt`
    if (Object.keys(ts).length > 0) marks.push({ type: 'textStyle', attrs: ts })
    if (fmt.highlight) marks.push({ type: 'highlight', attrs: { color: fmt.highlight } })
    if (linkHref) marks.push({ type: 'link', attrs: { href: linkHref } })
    if (fmt.trackIns) marks.push({ type: 'trackInsertion', attrs: { ...fmt.trackIns } })
    if (fmt.trackDel) marks.push({ type: 'trackDeletion', attrs: { ...fmt.trackDel } })
    for (const cid of activeComments) {
      marks.push({ type: 'commentMark', attrs: { commentId: cid } })
    }
    return marks
  }

  const parseInlineInto = (
    children: XmlNode[],
    fmt: OdtTextProps,
    linkHref: string | null,
    inlineOut: DocJson[],
    imagesOut: DocJson[]
  ): void => {
    const appendText = (txt: string): void => {
      if (!txt) return
      const marks = toMarks(fmt, linkHref)
      const prev = inlineOut[inlineOut.length - 1]
      if (
        prev &&
        prev.type === 'text' &&
        JSON.stringify(prev.marks ?? []) === JSON.stringify(marks)
      ) {
        prev.text = (prev.text ?? '') + txt
      } else {
        inlineOut.push({
          type: 'text',
          text: txt,
          ...(marks.length > 0 ? { marks } : {})
        })
      }
    }

    for (const c of children) {
      if (c.kind === 'text') {
        appendText(c.text)
        continue
      }
      if (c.local === 's') {
        const count = Math.max(1, parseInt(attr(c, 'c') ?? '1', 10) || 1)
        appendText(' '.repeat(count))
      } else if (c.local === 'tab') {
        appendText('\t')
      } else if (c.local === 'line-break') {
        inlineOut.push({ type: 'hardBreak' })
      } else if (c.local === 'span') {
        const stName = attr(c, 'style-name') ?? ''
        const nextFmt: OdtTextProps = { ...fmt, ...(textStyles.get(stName) ?? {}) }
        parseInlineInto(c.children, nextFmt, linkHref, inlineOut, imagesOut)
      } else if (c.local === 'a') {
        const href = attr(c, 'href') ?? linkHref
        parseInlineInto(c.children, fmt, href, inlineOut, imagesOut)
      } else if (c.local === 'annotation') {
        const name = attr(c, 'name') || attr(c, 'id') || `c${autoCommentSeq++}`
        const author = xmlTextContent(childByLocal(c, 'creator')).trim() || 'Reviewer'
        const date = xmlTextContent(childByLocal(c, 'date')).trim()
        const bodyText = childrenByLocal(c, 'p')
          .map((p) => xmlTextContent(p).trim())
          .filter(Boolean)
          .join('\n')
        const resolved = attr(c, 'resolved') === '1'
        comments.push({ id: name, author, date, text: bodyText, ...(resolved ? { resolved: true } : {}) })
        // If paired with <office:annotation-end>, keep range open; if point annotation, leave closed
        if (attr(c, 'name')) activeComments.add(name)
      } else if (c.local === 'annotation-end') {
        const name = attr(c, 'name')
        if (name) activeComments.delete(name)
      } else if (c.local === 'frame') {
        const imgEl = childByLocal(c, 'image')
        const src = resolvePictureUrl(attr(imgEl, 'href') ?? '')
        if (src) {
          const width = lengthToPx(attr(c, 'width'), 0) || undefined
          const height = lengthToPx(attr(c, 'height'), 0) || undefined
          const title = xmlTextContent(childByLocal(c, 'title')).trim()
          imagesOut.push({
            type: 'image',
            attrs: {
              src,
              ...(title ? { alt: title } : {}),
              ...(width ? { width } : {}),
              ...(height ? { height } : {})
            }
          })
        }
      } else {
        parseInlineInto(c.children, fmt, linkHref, inlineOut, imagesOut)
      }
    }
  }

  const parseOdtBlocks = (nodes: XmlNode[], inheritedListOrdered = false): DocJson[] => {
    const out: DocJson[] = []
    let pendingCode: string[] = []
    let pendingQuote: DocJson[] = []

    const flushCode = (): void => {
      if (pendingCode.length > 0) {
        out.push({ type: 'codeBlock', content: [{ type: 'text', text: pendingCode.join('\n') }] })
        pendingCode = []
      }
    }
    const flushQuote = (): void => {
      if (pendingQuote.length > 0) {
        out.push({ type: 'blockquote', content: pendingQuote })
        pendingQuote = []
      }
    }

    for (const n of nodes) {
      if (n.kind !== 'element') continue

      if (n.local === 'soft-page-break') {
        continue
      }

      if (n.local === 'h' || n.local === 'p') {
        const stName = attr(n, 'style-name') ?? ''
        const pStyle = paraStyles.get(stName)
        if (pStyle?.pageBreakBefore) {
          flushCode()
          flushQuote()
          out.push({ type: 'pageBreak' })
        }

        if (attr(n, 'hr') === '1') {
          flushCode()
          flushQuote()
          out.push({ type: 'horizontalRule' })
          continue
        }

        const inlineNodes: DocJson[] = []
        const images: DocJson[] = []
        parseInlineInto(n.children, pStyle?.textProps ?? {}, null, inlineNodes, images)

        // Pure page-break empty paragraph
        if (pStyle?.pageBreakBefore && inlineNodes.length === 0 && images.length === 0) {
          continue
        }

        if (pStyle?.role === 'code') {
          flushQuote()
          const line = inlineNodes.map((x) => (x.type === 'hardBreak' ? '\n' : (x.text ?? ''))).join('')
          pendingCode.push(line)
          continue
        }
        flushCode()

        if (pStyle?.role === 'quote') {
          pendingQuote.push({
            type: 'paragraph',
            ...(inlineNodes.length > 0 ? { content: inlineNodes } : {})
          })
          continue
        }
        flushQuote()

        if (pStyle?.calloutKind) {
          out.push({
            type: 'callout',
            attrs: { kind: pStyle.calloutKind },
            content: [{ type: 'paragraph', ...(inlineNodes.length > 0 ? { content: inlineNodes } : {}) }]
          })
          out.push(...images)
          continue
        }

        if (n.local === 'h') {
          const level = Math.max(1, Math.min(6, parseInt(attr(n, 'outline-level') ?? '1', 10) || 1))
          const hAttrs: Record<string, unknown> = { level }
          if (pStyle?.align) hAttrs.textAlign = pStyle.align
          if (pStyle?.indent) hAttrs.indent = pStyle.indent
          if (inlineNodes.length > 0 || images.length === 0) {
            out.push({
              type: 'heading',
              attrs: hAttrs,
              ...(inlineNodes.length > 0 ? { content: inlineNodes } : {})
            })
          }
          out.push(...images)
        } else {
          const pAttrs: Record<string, unknown> = {}
          if (pStyle?.align) pAttrs.textAlign = pStyle.align
          if (pStyle?.indent) pAttrs.indent = pStyle.indent
          if (pStyle?.shading) pAttrs.shading = pStyle.shading
          if (pStyle?.role === 'title' || pStyle?.role === 'subtitle') pAttrs.role = pStyle.role

          if (inlineNodes.length > 0 || images.length === 0) {
            out.push({
              type: 'paragraph',
              ...(Object.keys(pAttrs).length > 0 ? { attrs: pAttrs } : {}),
              ...(inlineNodes.length > 0 ? { content: inlineNodes } : {})
            })
          }
          out.push(...images)
        }

        if (pStyle?.pageBreakAfter) {
          out.push({ type: 'pageBreak' })
        }
        continue
      }

      if (n.local === 'list') {
        flushCode()
        flushQuote()
        const lsName = attr(n, 'style-name') ?? ''
        const isTaskList = attr(n, 'task-list') === '1'
        const isOrdered = listOrdered.has(lsName) ? listOrdered.get(lsName)! : inheritedListOrdered

        if (isTaskList) {
          const items: DocJson[] = []
          for (const li of childrenByLocal(n, 'list-item')) {
            const checked = attr(li, 'checked') === '1'
            const inner = parseOdtBlocks(li.children, isOrdered)
            items.push({
              type: 'taskItem',
              attrs: { checked },
              content: inner.length > 0 ? inner : [{ type: 'paragraph' }]
            })
          }
          if (items.length > 0) out.push({ type: 'taskList', content: items })
        } else {
          const items: DocJson[] = []
          for (const li of childrenByLocal(n, 'list-item')) {
            const inner = parseOdtBlocks(li.children, isOrdered)
            items.push({
              type: 'listItem',
              content: inner.length > 0 ? inner : [{ type: 'paragraph' }]
            })
          }
          if (items.length > 0) {
            out.push({
              type: isOrdered ? 'orderedList' : 'bulletList',
              content: items
            })
          }
        }
        continue
      }

      if (n.local === 'table') {
        flushCode()
        flushQuote()
        const tableRows: DocJson[] = []

        const processRow = (rowEl: XmlElement, isHeader: boolean): void => {
          const cells: DocJson[] = []
          for (const tc of rowEl.children) {
            if (tc.kind !== 'element') continue
            if (tc.local === 'covered-table-cell') continue
            if (tc.local !== 'table-cell') continue
            const colspan = Math.max(1, parseInt(attr(tc, 'number-columns-spanned') ?? '1', 10) || 1)
            const rowspan = Math.max(1, parseInt(attr(tc, 'number-rows-spanned') ?? '1', 10) || 1)
            const repeat = Math.max(1, parseInt(attr(tc, 'number-columns-repeated') ?? '1', 10) || 1)
            const stName = attr(tc, 'style-name') ?? ''
            const bg = cellStyles.get(stName)?.backgroundColor

            const buildCell = (): DocJson => {
              const inner = parseOdtBlocks(tc.children)
              const cAttrs: Record<string, unknown> = {}
              if (colspan > 1) cAttrs.colspan = colspan
              if (rowspan > 1) cAttrs.rowspan = rowspan
              if (bg) cAttrs.backgroundColor = bg
              return {
                type: isHeader ? 'tableHeader' : 'tableCell',
                ...(Object.keys(cAttrs).length > 0 ? { attrs: cAttrs } : {}),
                content: inner.length > 0 ? inner : [{ type: 'paragraph' }]
              }
            }

            // Cap repeated trailing empty cells to a reasonable table width
            const actualRepeat = Math.min(repeat, 24)
            for (let r = 0; r < actualRepeat; r++) cells.push(buildCell())
          }
          if (cells.length > 0) tableRows.push({ type: 'tableRow', content: cells })
        }

        for (const child of n.children) {
          if (child.kind !== 'element') continue
          if (child.local === 'table-header-rows') {
            for (const r of childrenByLocal(child, 'table-row')) processRow(r, true)
          } else if (child.local === 'table-row') {
            processRow(child, false)
          }
        }

        if (tableRows.length > 0) out.push({ type: 'table', content: tableRows })
        continue
      }

      if (n.local === 'frame') {
        flushCode()
        flushQuote()
        const inlineTmp: DocJson[] = []
        const imgs: DocJson[] = []
        parseInlineInto([n], {}, null, inlineTmp, imgs)
        out.push(...imgs)
      }
    }

    flushCode()
    flushQuote()
    return out
  }

  const officeBody = childByLocal(contentRoot, 'body') ?? contentRoot
  const officeText = childByLocal(officeBody, 'text') ?? officeBody
  const blocks = parseOdtBlocks(officeText.children)
  if (blocks.length === 0) blocks.push({ type: 'paragraph' })

  return {
    content: { type: 'doc', content: blocks },
    pageSetup,
    headerText,
    footerText,
    comments,
    odtContainer: zipMap
  }
}

// ---------------------------------------------------------------------------
// ODF 1.2/1.3 Lossless ODT Serializer
// ---------------------------------------------------------------------------

export function serializeOdtBytes(doc: RichDocument): Uint8Array {
  // ODF requires `mimetype` to be the VERY FIRST ZIP entry, uncompressed (`level: 0`)!
  const zipOut: Zippable = {
    mimetype: [strToU8(ODT_MIMETYPE), { level: 0 }]
  }

  if (doc.odtContainer) {
    for (const [k, v] of Object.entries(doc.odtContainer)) {
      if (k === 'mimetype') continue
      zipOut[k] = v
    }
  }

  const autoStyles: XmlNode[] = [
    mkEl('style:list-style', { 'style:name': 'LBullet' }, [
      mkEl('text:list-level-style-bullet', { 'text:level': 1, 'text:bullet-char': '•' })
    ]),
    mkEl('style:list-style', { 'style:name': 'LOrdered' }, [
      mkEl('text:list-level-style-number', {
        'text:level': 1,
        'style:num-format': '1',
        'style:num-suffix': '.'
      })
    ]),
    mkEl('style:style', { 'style:name': 'PPageBreak', 'style:family': 'paragraph' }, [
      mkEl('style:paragraph-properties', { 'fo:break-before': 'page' })
    ])
  ]

  const textStyleMap = new Map<string, string>()
  const paraStyleMap = new Map<string, string>()
  const cellStyleMap = new Map<string, string>()
  let tSeq = 1
  let pSeq = 1
  let cSeq = 1

  const registerTextStyle = (marks: Array<{ type: string; attrs?: Record<string, unknown> }>): string | null => {
    const tpAttrs: Record<string, string> = {}
    for (const m of marks) {
      if (m.type === 'bold') tpAttrs['fo:font-weight'] = 'bold'
      else if (m.type === 'italic') tpAttrs['fo:font-style'] = 'italic'
      else if (m.type === 'underline') tpAttrs['style:text-underline-style'] = 'solid'
      else if (m.type === 'strike') tpAttrs['style:text-line-through-style'] = 'solid'
      else if (m.type === 'subscript') tpAttrs['style:text-position'] = 'sub 58%'
      else if (m.type === 'superscript') tpAttrs['style:text-position'] = 'super 58%'
      else if (m.type === 'code') {
        tpAttrs['style:font-name'] = 'Consolas'
        tpAttrs['fo:background-color'] = '#F3F1ED'
        tpAttrs['byndery:code'] = '1'
      } else if (m.type === 'highlight') {
        const h = normalizeHex6(String(m.attrs?.color ?? '')) ?? 'FEF08A'
        tpAttrs['fo:background-color'] = `#${h}`
      } else if (m.type === 'textStyle' && m.attrs) {
        const col = normalizeHex6(String(m.attrs.color ?? ''))
        if (col) tpAttrs['fo:color'] = `#${col}`
        const bg = normalizeHex6(String(m.attrs.backgroundColor ?? ''))
        if (bg) tpAttrs['fo:background-color'] = `#${bg}`
        if (m.attrs.fontFamily) {
          tpAttrs['style:font-name'] = String(m.attrs.fontFamily).replace(/['"]/g, '').split(',')[0].trim()
        }
        if (m.attrs.fontSize) {
          const pt = lengthToPt(String(m.attrs.fontSize), 0)
          if (pt > 0) tpAttrs['fo:font-size'] = `${Math.round(pt * 10) / 10}pt`
        }
      } else if (m.type === 'trackInsertion') {
        tpAttrs['byndery:ins-id'] = String(m.attrs?.id ?? 'ins-1')
        tpAttrs['byndery:ins-author'] = String(m.attrs?.author ?? 'Author')
        tpAttrs['byndery:ins-date'] = String(m.attrs?.date ?? '')
      } else if (m.type === 'trackDeletion') {
        tpAttrs['byndery:del-id'] = String(m.attrs?.id ?? 'del-1')
        tpAttrs['byndery:del-author'] = String(m.attrs?.author ?? 'Author')
        tpAttrs['byndery:del-date'] = String(m.attrs?.date ?? '')
      }
    }
    const keys = Object.keys(tpAttrs).sort()
    if (keys.length === 0) return null
    const sig = keys.map((k) => `${k}=${tpAttrs[k]}`).join(';')
    const existing = textStyleMap.get(sig)
    if (existing) return existing
    const name = `T${tSeq++}`
    textStyleMap.set(sig, name)
    autoStyles.push(
      mkEl('style:style', { 'style:name': name, 'style:family': 'text' }, [
        mkEl('style:text-properties', tpAttrs)
      ])
    )
    return name
  }

  const registerParaStyle = (opts: {
    parent?: string
    align?: string | null
    indent?: number
    shading?: string | null
    calloutKind?: string
  }): string | undefined => {
    const ppAttrs: Record<string, string> = {}
    if (opts.align === 'center') ppAttrs['fo:text-align'] = 'center'
    else if (opts.align === 'right') ppAttrs['fo:text-align'] = 'end'
    else if (opts.align === 'justify') ppAttrs['fo:text-align'] = 'justify'
    else if (opts.align === 'left') ppAttrs['fo:text-align'] = 'start'

    if (opts.indent && opts.indent > 0) {
      ppAttrs['fo:margin-left'] = `${opts.indent * 36}pt`
    }
    const bgHex = normalizeHex6(opts.shading)
    if (bgHex) ppAttrs['fo:background-color'] = `#${bgHex}`
    if (opts.calloutKind) {
      ppAttrs['fo:background-color'] =
        opts.calloutKind === 'warning'
          ? '#FEF3C7'
          : opts.calloutKind === 'caution'
            ? '#FEE2E2'
            : opts.calloutKind === 'tip'
              ? '#DCFCE7'
              : '#E0F2FE'
      ppAttrs['fo:padding'] = '8pt'
    }

    if (Object.keys(ppAttrs).length === 0 && !opts.calloutKind) {
      return opts.parent
    }

    const sig = JSON.stringify({ parent: opts.parent, ppAttrs, callout: opts.calloutKind })
    const hit = paraStyleMap.get(sig)
    if (hit) return hit
    const name = `P${pSeq++}`
    paraStyleMap.set(sig, name)
    autoStyles.push(
      mkEl(
        'style:style',
        {
          'style:name': name,
          'style:family': 'paragraph',
          ...(opts.parent ? { 'style:parent-style-name': opts.parent } : {}),
          ...(opts.calloutKind ? { 'byndery:callout': opts.calloutKind } : {})
        },
        [mkEl('style:paragraph-properties', ppAttrs)]
      )
    )
    return name
  }

  const registerCellStyle = (bgColor: string | null | undefined): string | undefined => {
    const hex = normalizeHex6(bgColor)
    if (!hex) return undefined
    const hit = cellStyleMap.get(hex)
    if (hit) return hit
    const name = `CE${cSeq++}`
    cellStyleMap.set(hex, name)
    autoStyles.push(
      mkEl('style:style', { 'style:name': name, 'style:family': 'table-cell' }, [
        mkEl('style:table-cell-properties', { 'fo:background-color': `#${hex}` })
      ])
    )
    return name
  }

  const pictureMap = new Map<string, { path: string; mime: string }>()
  let picSeq = 1
  while (zipOut[`Pictures/image${picSeq}.png`] || zipOut[`Pictures/image${picSeq}.jpeg`]) picSeq++

  const embedPicture = (src: string): string => {
    const cached = pictureMap.get(src)
    if (cached) return cached.path
    const parsed = parseDataUrl(src)
    if (!parsed) return src
    while (zipOut[`Pictures/image${picSeq}.${parsed.ext}`]) picSeq++
    const path = `Pictures/image${picSeq++}.${parsed.ext}`
    zipOut[path] = parsed.bytes
    pictureMap.set(src, { path, mime: extToMime(parsed.ext) })
    return path
  }

  const commentLookup = new Map<string, DocComment>(doc.comments.map((c) => [c.id, c]))
  const openAnnotations = new Set<string>()
  const emittedAnnotations = new Set<string>()

  const buildTextChildren = (raw: string): XmlNode[] => {
    const out: XmlNode[] = []
    let i = 0
    while (i < raw.length) {
      if (raw[i] === '\t') {
        out.push(mkEl('text:tab'))
        i++
      } else if (raw[i] === ' ' && raw[i + 1] === ' ') {
        let j = i
        while (j < raw.length && raw[j] === ' ') j++
        out.push(mkText(' '), mkEl('text:s', { 'text:c': j - i - 1 }))
        i = j
      } else {
        let j = i + 1
        while (j < raw.length && raw[j] !== '\t' && !(raw[j] === ' ' && raw[j + 1] === ' ')) j++
        out.push(mkText(raw.slice(i, j)))
        i = j
      }
    }
    return out
  }

  const buildFrameNode = (imgNode: DocJson): XmlElement => {
    const src = embedPicture(String(imgNode.attrs?.src ?? ''))
    const wPx = Number(imgNode.attrs?.width) || 420
    const hPx = Number(imgNode.attrs?.height) || Math.round(wPx * 0.65)
    const wPt = Math.round(((wPx * 72) / 96) * 10) / 10
    const hPt = Math.round(((hPx * 72) / 96) * 10) / 10
    const alt = String(imgNode.attrs?.alt ?? '')
    const kids: XmlNode[] = [
      mkEl('draw:image', {
        'xlink:href': src,
        'xlink:type': 'simple',
        'xlink:show': 'embed',
        'xlink:actuate': 'onLoad'
      })
    ]
    if (alt) kids.push(mkEl('svg:title', {}, [mkText(alt)]))
    return mkEl(
      'draw:frame',
      {
        'text:anchor-type': 'as-char',
        'svg:width': `${wPt}pt`,
        'svg:height': `${hPt}pt`
      },
      kids
    )
  }

  const serializeInline = (nodes: DocJson[] | undefined): XmlNode[] => {
    const out: XmlNode[] = []
    for (const n of nodes ?? []) {
      if (n.type === 'hardBreak') {
        out.push(mkEl('text:line-break'))
        continue
      }
      if (n.type === 'image') {
        out.push(buildFrameNode(n))
        continue
      }
      if (n.type !== 'text' || !n.text) continue

      const marks = (n.marks ?? []) as Array<{ type: string; attrs?: Record<string, unknown> }>
      const nextCommentIds = new Set<string>()
      for (const m of marks) {
        if (m.type === 'commentMark' && m.attrs?.commentId) {
          nextCommentIds.add(String(m.attrs.commentId))
        }
      }

      for (const cid of [...openAnnotations]) {
        if (!nextCommentIds.has(cid)) {
          openAnnotations.delete(cid)
          out.push(mkEl('office:annotation-end', { 'office:name': cid }))
        }
      }

      for (const cid of nextCommentIds) {
        if (!openAnnotations.has(cid) && !emittedAnnotations.has(cid)) {
          openAnnotations.add(cid)
          emittedAnnotations.add(cid)
          const cm = commentLookup.get(cid)
          if (cm) {
            const pKids = (cm.text || '')
              .split('\n')
              .map((l) => mkEl('text:p', {}, [mkText(l)]))
            out.push(
              mkEl(
                'office:annotation',
                {
                  'office:name': cid,
                  ...(cm.resolved ? { 'byndery:resolved': '1' } : {})
                },
                [
                  mkEl('dc:creator', {}, [mkText(cm.author || 'Reviewer')]),
                  mkEl('dc:date', {}, [mkText(cm.date || new Date().toISOString())]),
                  ...(pKids.length > 0 ? pKids : [mkEl('text:p')])
                ]
              )
            )
          }
        }
      }

      const stName = registerTextStyle(marks)
      const textKids = buildTextChildren(n.text)
      let inner: XmlNode[] = stName ? [mkEl('text:span', { 'text:style-name': stName }, textKids)] : textKids
      const linkMark = marks.find((m) => m.type === 'link' && m.attrs?.href)
      if (linkMark) {
        inner = [mkEl('text:a', { 'xlink:type': 'simple', 'xlink:href': String(linkMark.attrs?.href) }, inner)]
      }
      out.push(...inner)
    }
    return out
  }

  const closeOpenAnnotations = (target: XmlNode[]): void => {
    for (const cid of [...openAnnotations]) {
      openAnnotations.delete(cid)
      target.push(mkEl('office:annotation-end', { 'office:name': cid }))
    }
  }

  const serializeOdtBlocks = (blocks: DocJson[]): XmlNode[] => {
    const out: XmlNode[] = []
    for (const b of blocks) {
      if (b.type === 'heading') {
        const level = Math.max(1, Math.min(6, Number(b.attrs?.level) || 1))
        const stName = registerParaStyle({
          parent: `Heading_${level}`,
          align: b.attrs?.textAlign as string | null,
          indent: Number(b.attrs?.indent) || 0
        })
        out.push(
          mkEl(
            'text:h',
            {
              'text:outline-level': level,
              ...(stName ? { 'text:style-name': stName } : {})
            },
            serializeInline(b.content)
          )
        )
      } else if (b.type === 'paragraph') {
        const role = b.attrs?.role
        const parent =
          role === 'title' ? 'Title' : role === 'subtitle' ? 'Subtitle' : 'Standard'
        const stName = registerParaStyle({
          parent,
          align: b.attrs?.textAlign as string | null,
          indent: Number(b.attrs?.indent) || 0,
          shading: b.attrs?.shading as string | null
        })
        out.push(
          mkEl(
            'text:p',
            stName ? { 'text:style-name': stName } : {},
            serializeInline(b.content)
          )
        )
      } else if (b.type === 'bulletList' || b.type === 'orderedList' || b.type === 'taskList') {
        const isTask = b.type === 'taskList'
        const lsName = b.type === 'orderedList' ? 'LOrdered' : 'LBullet'
        const items = (b.content ?? []).map((li) =>
          mkEl(
            'text:list-item',
            isTask ? { 'byndery:checked': li.attrs?.checked ? '1' : '0' } : {},
            serializeOdtBlocks(li.content ?? [])
          )
        )
        out.push(
          mkEl(
            'text:list',
            {
              'text:style-name': lsName,
              ...(isTask ? { 'byndery:task-list': '1' } : {})
            },
            items
          )
        )
      } else if (b.type === 'blockquote') {
        for (const q of b.content ?? []) {
          if (q.type === 'paragraph') {
            out.push(mkEl('text:p', { 'text:style-name': 'Quotations' }, serializeInline(q.content)))
          } else {
            out.push(...serializeOdtBlocks([q]))
          }
        }
      } else if (b.type === 'callout') {
        const kind = String(b.attrs?.kind ?? 'info')
        const stName = registerParaStyle({ parent: 'Standard', calloutKind: kind })
        for (const c of b.content ?? []) {
          if (c.type === 'paragraph') {
            out.push(mkEl('text:p', stName ? { 'text:style-name': stName } : {}, serializeInline(c.content)))
          } else {
            out.push(...serializeOdtBlocks([c]))
          }
        }
      } else if (b.type === 'codeBlock') {
        const code = (b.content ?? []).map((x) => x.text ?? '').join('')
        for (const line of code.split('\n')) {
          out.push(mkEl('text:p', { 'text:style-name': 'Preformatted_Text' }, buildTextChildren(line)))
        }
      } else if (b.type === 'horizontalRule') {
        out.push(mkEl('text:p', { 'byndery:hr': '1' }))
      } else if (b.type === 'pageBreak') {
        out.push(mkEl('text:p', { 'text:style-name': 'PPageBreak' }))
      } else if (b.type === 'image') {
        out.push(mkEl('text:p', {}, [buildFrameNode(b)]))
      } else if (b.type === 'table') {
        const rows = b.content ?? []
        const activeSpans = new Map<number, { remaining: number; colspan: number }>()
        const headerRows: XmlNode[] = []
        const bodyRows: XmlNode[] = []

        rows.forEach((r, rowIdx) => {
          const cells = r.content ?? []
          const isHeader = rowIdx === 0 && cells.length > 0 && cells.every((c) => c.type === 'tableHeader')
          const cellEls: XmlNode[] = []
          let col = 0

          const flushCovered = (): void => {
            while (activeSpans.has(col)) {
              const sp = activeSpans.get(col)!
              for (let k = 0; k < sp.colspan; k++) {
                cellEls.push(mkEl('table:covered-table-cell'))
              }
              sp.remaining--
              const adv = sp.colspan
              if (sp.remaining <= 0) activeSpans.delete(col)
              col += adv
            }
          }

          for (const cell of cells) {
            flushCovered()
            const colspan = Math.max(1, Number(cell.attrs?.colspan) || 1)
            const rowspan = Math.max(1, Number(cell.attrs?.rowspan) || 1)
            const st = registerCellStyle(
              (cell.attrs?.backgroundColor as string | undefined) ??
                (cell.type === 'tableHeader' ? '#F3F1ED' : undefined)
            )
            const inner = serializeOdtBlocks(cell.content ?? [])
            cellEls.push(
              mkEl(
                'table:table-cell',
                {
                  'office:value-type': 'string',
                  ...(st ? { 'table:style-name': st } : {}),
                  ...(colspan > 1 ? { 'table:number-columns-spanned': colspan } : {}),
                  ...(rowspan > 1 ? { 'table:number-rows-spanned': rowspan } : {})
                },
                inner.length > 0 ? inner : [mkEl('text:p')]
              )
            )
            for (let k = 1; k < colspan; k++) {
              cellEls.push(mkEl('table:covered-table-cell'))
            }
            if (rowspan > 1) {
              activeSpans.set(col, { remaining: rowspan - 1, colspan })
            }
            col += colspan
          }
          flushCovered()

          const trEl = mkEl('table:table-row', {}, cellEls)
          if (isHeader) headerRows.push(trEl)
          else bodyRows.push(trEl)
        })

        const tblKids: XmlNode[] = []
        if (headerRows.length > 0) tblKids.push(mkEl('table:table-header-rows', {}, headerRows))
        tblKids.push(...bodyRows)
        out.push(mkEl('table:table', {}, tblKids))
      }
    }
    return out
  }

  const textBody = serializeOdtBlocks(doc.content.content ?? [])
  if (textBody.length === 0) textBody.push(mkEl('text:p'))
  if (openAnnotations.size > 0) {
    const last = textBody[textBody.length - 1]
    if (last && last.kind === 'element' && (last.local === 'p' || last.local === 'h')) {
      closeOpenAnnotations(last.children)
    }
  }

  const contentXml = mkEl(
    'office:document-content',
    {
      'xmlns:office': NS.office,
      'xmlns:style': NS.style,
      'xmlns:text': NS.text,
      'xmlns:table': NS.table,
      'xmlns:draw': NS.draw,
      'xmlns:fo': NS.fo,
      'xmlns:xlink': NS.xlink,
      'xmlns:dc': NS.dc,
      'xmlns:svg': NS.svg,
      'xmlns:byndery': NS.byndery,
      'office:version': '1.3'
    },
    [
      mkEl('office:automatic-styles', {}, autoStyles),
      mkEl('office:body', {}, [mkEl('office:text', {}, textBody)])
    ]
  )
  zipOut['content.xml'] = strToU8(serializeXml(contentXml))

  // styles.xml (page layout, headers/footers, and standard named styles)
  const { widthPt, heightPt } = pageDimensionsPt(doc.pageSetup)
  const m = doc.pageSetup.marginsPt
  const masterChildren: XmlNode[] = []
  if (doc.headerText.trim()) {
    masterChildren.push(
      mkEl(
        'style:header',
        {},
        doc.headerText.split('\n').map((l) => mkEl('text:p', {}, [mkText(l)]))
      )
    )
  }
  if (doc.footerText.trim()) {
    masterChildren.push(
      mkEl(
        'style:footer',
        {},
        doc.footerText.split('\n').map((l) => mkEl('text:p', {}, [mkText(l)]))
      )
    )
  }

  const stylesXml = mkEl(
    'office:document-styles',
    {
      'xmlns:office': NS.office,
      'xmlns:style': NS.style,
      'xmlns:text': NS.text,
      'xmlns:fo': NS.fo,
      'office:version': '1.3'
    },
    [
      mkEl('office:styles', {}, [
        mkEl('style:style', { 'style:name': 'Standard', 'style:family': 'paragraph' }),
        mkEl('style:style', {
          'style:name': 'Title',
          'style:family': 'paragraph',
          'style:parent-style-name': 'Standard'
        }, [mkEl('style:text-properties', { 'fo:font-size': '26pt', 'fo:font-weight': 'bold' })]),
        mkEl('style:style', {
          'style:name': 'Subtitle',
          'style:family': 'paragraph',
          'style:parent-style-name': 'Standard'
        }, [mkEl('style:text-properties', { 'fo:font-size': '15pt', 'fo:font-style': 'italic' })]),
        mkEl('style:style', {
          'style:name': 'Quotations',
          'style:family': 'paragraph',
          'style:parent-style-name': 'Standard'
        }, [mkEl('style:text-properties', { 'fo:font-style': 'italic' })]),
        mkEl('style:style', {
          'style:name': 'Preformatted_Text',
          'style:family': 'paragraph',
          'style:parent-style-name': 'Standard'
        }, [mkEl('style:text-properties', { 'style:font-name': 'Consolas', 'fo:font-size': '10pt' })])
      ]),
      mkEl('office:automatic-styles', {}, [
        mkEl('style:page-layout', { 'style:name': 'Mpm1' }, [
          mkEl('style:page-layout-properties', {
            'fo:page-width': `${widthPt}pt`,
            'fo:page-height': `${heightPt}pt`,
            'style:print-orientation': doc.pageSetup.orientation,
            'fo:margin-top': `${m.top}pt`,
            'fo:margin-right': `${m.right}pt`,
            'fo:margin-bottom': `${m.bottom}pt`,
            'fo:margin-left': `${m.left}pt`
          })
        ])
      ]),
      mkEl('office:master-styles', {}, [
        mkEl('style:master-page', { 'style:name': 'Standard', 'style:page-layout-name': 'Mpm1' }, masterChildren)
      ])
    ]
  )
  zipOut['styles.xml'] = strToU8(serializeXml(stylesXml))

  // META-INF/manifest.xml (preserve existing entries + ensure content.xml, styles.xml, Pictures/*)
  const manifestEntries = new Map<string, string>()
  const existingManifest = doc.odtContainer
    ? readXmlFromZip(doc.odtContainer, 'META-INF/manifest.xml')
    : null
  if (existingManifest) {
    for (const fe of childrenByLocal(existingManifest, 'file-entry')) {
      const fp = attr(fe, 'full-path')
      const mt = attr(fe, 'media-type')
      if (fp && mt) manifestEntries.set(fp, mt)
    }
  }
  manifestEntries.set('/', ODT_MIMETYPE)
  manifestEntries.set('content.xml', 'text/xml')
  manifestEntries.set('styles.xml', 'text/xml')
  for (const { path, mime } of pictureMap.values()) {
    manifestEntries.set(path, mime)
  }

  const manifestXml = mkEl(
    'manifest:manifest',
    { 'xmlns:manifest': NS.manifest, 'manifest:version': '1.3' },
    [...manifestEntries.entries()].map(([fp, mt]) =>
      mkEl('manifest:file-entry', { 'manifest:full-path': fp, 'manifest:media-type': mt })
    )
  )
  zipOut['META-INF/manifest.xml'] = strToU8(serializeXml(manifestXml))

  return zipSync(zipOut, { level: 6 })
}
