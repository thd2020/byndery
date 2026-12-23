// OpenDocument Presentation (.odp, ODF 1.2/1.3) Native Reader & Writer.
// Parses and serializes ODF ZIP archives (`mimetype`, `META-INF/manifest.xml`,
// `meta.xml`, `styles.xml`, `content.xml`, `Pictures/*`) so `.odp` decks open,
// edit, and save natively with Ctrl+S.

import { strFromU8, strToU8, unzipSync, zipSync, type AsyncZippable } from 'fflate'
import { renderChartSvgMarkup } from './charts-svg.ts'
import {
  createNewDefaultDeck,
  getDeckTheme,
  makeParagraph,
  makeShapeElement,
  makeTextElement,
  uid,
  type ChartElement,
  type ChartKind,
  type DeckThemeId,
  type ImageElement,
  type LineCapKind,
  type PresentationDeck,
  type RichParagraph,
  type RichTextRun,
  type ShapeKind,
  type SlideBackground,
  type SlideElement,
  type SlideModel,
  type StrokeDash,
  type TableCellModel,
  type TableElement,
  type TextAlign,
  type VerticalAlign
} from './model.ts'
import { bytesToBase64, parseDataUrl } from './pptx-io.ts'
import {
  attr,
  escAttr,
  escXml,
  findChild,
  findChildren,
  findDescendants,
  parseXml,
  textContent,
  type XmlElement
} from './xml.ts'

const ODP_MIMETYPE = 'application/vnd.oasis.opendocument.presentation'
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>'

// ---------------------------------------------------------------------------
// Unit Conversion (pt, cm, mm, in, px -> pt)
// ---------------------------------------------------------------------------

export function parseOdfLengthPt(raw: string | undefined, fallback = 0): number {
  if (!raw) return fallback
  const s = raw.trim().toLowerCase()
  const num = Number.parseFloat(s)
  if (!Number.isFinite(num)) return fallback
  if (s.endsWith('pt')) return Math.round(num * 100) / 100
  if (s.endsWith('in')) return Math.round(num * 72 * 100) / 100
  if (s.endsWith('cm')) return Math.round((num * 72) / 2.54 * 100) / 100
  if (s.endsWith('mm')) return Math.round((num * 72) / 25.4 * 100) / 100
  if (s.endsWith('px')) return Math.round((num * 72) / 96 * 100) / 100
  return Math.round(num * 100) / 100
}

function parseOdfTransform(raw: string | undefined): { x?: number; y?: number; rotationDeg: number } {
  if (!raw) return { rotationDeg: 0 }
  let rotationDeg = 0
  let x: number | undefined
  let y: number | undefined

  const rotMatch = /rotate\(\s*([+-]?[\d.]+)\s*\)/i.exec(raw)
  if (rotMatch) {
    // ODF draw:transform rotate(rad) uses counter-clockwise radians in ODF spec
    const rad = Number.parseFloat(rotMatch[1])
    if (Number.isFinite(rad)) {
      const deg = ((-rad * 180) / Math.PI) % 360
      rotationDeg = Math.round(((deg + 360) % 360) * 10) / 10
    }
  }
  const trMatch = /translate\(\s*([^\s,)]+)[\s,]+([^)]+)\)/i.exec(raw)
  if (trMatch) {
    x = parseOdfLengthPt(trMatch[1], 0)
    y = parseOdfLengthPt(trMatch[2], 0)
  }
  return { x, y, rotationDeg }
}

interface OdfResolvedStyle {
  fill?: string
  fillColor?: string
  fillOpacity?: number
  stroke?: string
  strokeColor?: string
  strokeWidth?: number
  vAlign?: VerticalAlign
  padding?: number
  textAlign?: TextAlign
  fontFamily?: string
  fontSize?: number
  fontWeight?: string
  fontStyle?: string
  textUnderline?: boolean
  textStrike?: boolean
  color?: string
  backgroundColor?: string
}

function collectOdfStyles(docRoots: (XmlElement | null)[]): Map<string, OdfResolvedStyle> {
  const map = new Map<string, OdfResolvedStyle>()
  for (const root of docRoots) {
    if (!root) continue
    for (const st of findDescendants(root, 'style')) {
      const name = attr(st, 'style:name') ?? attr(st, 'name')
      if (!name) continue
      const parentName = attr(st, 'style:parent-style-name')
      const base: OdfResolvedStyle = parentName && map.has(parentName) ? { ...map.get(parentName)! } : {}

      const gp =
        findChild(st, 'graphic-properties') ??
        findChild(st, 'drawing-page-properties') ??
        findChild(st, 'table-cell-properties')
      if (gp) {
        const fill = attr(gp, 'draw:fill')
        const fillColor = attr(gp, 'draw:fill-color') ?? attr(gp, 'fo:background-color')
        const fillOp = attr(gp, 'draw:opacity')
        const stroke = attr(gp, 'draw:stroke')
        const strokeColor = attr(gp, 'svg:stroke-color')
        const strokeW = attr(gp, 'svg:stroke-width')
        const va = attr(gp, 'draw:textarea-vertical-align')
        const pad = attr(gp, 'fo:padding')
        if (fill) base.fill = fill
        if (fillColor) base.fillColor = fillColor
        if (fillOp) {
          const pct = Number.parseFloat(fillOp)
          if (Number.isFinite(pct)) base.fillOpacity = pct / 100
        }
        if (stroke) base.stroke = stroke
        if (strokeColor) base.strokeColor = strokeColor
        if (strokeW) base.strokeWidth = parseOdfLengthPt(strokeW, 1)
        if (va === 'middle') base.vAlign = 'middle'
        else if (va === 'bottom') base.vAlign = 'bottom'
        else if (va === 'top') base.vAlign = 'top'
        if (pad) base.padding = parseOdfLengthPt(pad, 6)
      }

      const pp = findChild(st, 'paragraph-properties')
      if (pp) {
        const ta = attr(pp, 'fo:text-align')
        if (ta === 'center') base.textAlign = 'center'
        else if (ta === 'end' || ta === 'right') base.textAlign = 'right'
        else if (ta === 'start' || ta === 'left') base.textAlign = 'left'
      }

      const tp = findChild(st, 'text-properties')
      if (tp) {
        const ff = attr(tp, 'fo:font-family') ?? attr(tp, 'style:font-name')
        const fs = attr(tp, 'fo:font-size')
        const fw = attr(tp, 'fo:font-weight')
        const fst = attr(tp, 'fo:font-style')
        const tu = attr(tp, 'style:text-underline-style')
        const ts = attr(tp, 'style:text-line-through-style')
        const col = attr(tp, 'fo:color')
        const bgc = attr(tp, 'fo:background-color')
        if (ff) base.fontFamily = ff.replace(/['"]/g, '')
        if (fs) base.fontSize = parseOdfLengthPt(fs, 18)
        if (fw) base.fontWeight = fw
        if (fst) base.fontStyle = fst
        if (tu && tu !== 'none') base.textUnderline = true
        if (ts && ts !== 'none') base.textStrike = true
        if (col) base.color = col
        if (bgc && bgc !== 'transparent') base.backgroundColor = bgc
      }

      map.set(name, base)
    }
  }
  return map
}

function parseOdfParagraphs(
  container: XmlElement,
  styles: Map<string, OdfResolvedStyle>,
  defaultColor = '#0F172A'
): RichParagraph[] {
  const paragraphs: RichParagraph[] = []

  const parseSingleP = (
    pEl: XmlElement,
    listType: 'none' | 'bullet' | 'number',
    level: number
  ): void => {
    const pStyleName = attr(pEl, 'text:style-name')
    const pStyle = (pStyleName && styles.get(pStyleName)) || {}
    const runs: RichTextRun[] = []

    const pushRun = (txt: string, st: OdfResolvedStyle): void => {
      runs.push({
        text: txt,
        fontFamily: st.fontFamily ?? pStyle.fontFamily ?? 'Segoe UI',
        fontSize: st.fontSize ?? pStyle.fontSize ?? 18,
        bold: (st.fontWeight ?? pStyle.fontWeight) === 'bold',
        italic: (st.fontStyle ?? pStyle.fontStyle) === 'italic',
        underline: st.textUnderline ?? pStyle.textUnderline ?? false,
        strike: st.textStrike ?? pStyle.textStrike ?? false,
        color: st.color ?? pStyle.color ?? defaultColor,
        highlight: st.backgroundColor ?? pStyle.backgroundColor
      })
    }

    for (const ch of pEl.children) {
      if (ch.kind === 'text') {
        if (ch.text) pushRun(ch.text, pStyle)
      } else if (ch.localName === 'span') {
        const sName = attr(ch, 'text:style-name')
        const sStyle: OdfResolvedStyle = {
          ...pStyle,
          ...((sName && styles.get(sName)) || {})
        }
        let spanText = ''
        for (const sub of ch.children) {
          if (sub.kind === 'text') spanText += sub.text
          else if (sub.localName === 'line-break') spanText += '\n'
          else if (sub.localName === 's') {
            const c = Number.parseInt(attr(sub, 'text:c') ?? '1', 10)
            spanText += ' '.repeat(Math.max(1, Number.isFinite(c) ? c : 1))
          } else if (sub.localName === 'tab') spanText += '\t'
          else spanText += textContent(sub)
        }
        if (spanText) pushRun(spanText, sStyle)
      } else if (ch.localName === 'line-break') {
        pushRun('\n', pStyle)
      } else if (ch.localName === 's') {
        const c = Number.parseInt(attr(ch, 'text:c') ?? '1', 10)
        pushRun(' '.repeat(Math.max(1, Number.isFinite(c) ? c : 1)), pStyle)
      } else {
        const t = textContent(ch)
        if (t) pushRun(t, pStyle)
      }
    }

    if (runs.length === 0) {
      pushRun('', pStyle)
    }

    paragraphs.push({
      align: pStyle.textAlign ?? 'left',
      listType,
      level,
      lineHeight: 1.25,
      runs
    })
  }

  const walk = (el: XmlElement, listType: 'none' | 'bullet' | 'number', level: number): void => {
    for (const ch of el.children) {
      if (ch.kind !== 'element') continue
      if (ch.localName === 'p') {
        parseSingleP(ch, listType, level)
      } else if (ch.localName === 'list') {
        const lStyle = attr(ch, 'text:style-name') ?? ''
        const kind: 'bullet' | 'number' = lStyle.toLowerCase().includes('num') ? 'number' : 'bullet'
        for (const item of findChildren(ch, 'list-item')) {
          for (const sub of item.children) {
            if (sub.kind !== 'element') continue
            if (sub.localName === 'p') parseSingleP(sub, kind, level)
            else if (sub.localName === 'list') walk(sub, kind, level + 1)
          }
        }
      }
    }
  }

  walk(container, 'none', 0)
  return paragraphs
}

function readGeometryOfOdfElement(el: XmlElement): {
  x: number
  y: number
  width: number
  height: number
  rotation: number
} {
  const tr = parseOdfTransform(attr(el, 'draw:transform'))
  const x = attr(el, 'svg:x') ? parseOdfLengthPt(attr(el, 'svg:x'), 0) : (tr.x ?? 40)
  const y = attr(el, 'svg:y') ? parseOdfLengthPt(attr(el, 'svg:y'), 0) : (tr.y ?? 40)
  const width = Math.max(16, parseOdfLengthPt(attr(el, 'svg:width'), 240))
  const height = Math.max(16, parseOdfLengthPt(attr(el, 'svg:height'), 80))
  return { x, y, width, height, rotation: tr.rotationDeg }
}

function mimeForExt(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? 'png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'svg') return 'image/svg+xml'
  return 'image/png'
}

// ---------------------------------------------------------------------------
// Public ODP Reader: parseOdpBytes
// ---------------------------------------------------------------------------

export function parseOdpBytes(bytes: Uint8Array | null | undefined): PresentationDeck {
  if (!bytes || bytes.byteLength === 0) {
    const fresh = createNewDefaultDeck('slate-light')
    fresh.format = 'odp'
    return fresh
  }

  const zip = unzipSync(bytes)
  const contentBytes = zip['content.xml']
  if (!contentBytes) {
    const fresh = createNewDefaultDeck('slate-light')
    fresh.format = 'odp'
    return fresh
  }

  const contentDoc = parseXml(strFromU8(contentBytes))
  const stylesDoc = zip['styles.xml'] ? parseXml(strFromU8(zip['styles.xml'])) : null

  let widthPt = 960
  let heightPt = 540
  if (stylesDoc) {
    const plProps = findDescendants(stylesDoc, 'page-layout-properties')[0]
    if (plProps) {
      const pw = parseOdfLengthPt(attr(plProps, 'fo:page-width'), 0)
      const ph = parseOdfLengthPt(attr(plProps, 'fo:page-height'), 0)
      if (pw > 100 && ph > 100) {
        widthPt = pw
        heightPt = ph
      }
    }
  }

  const styleMap = collectOdfStyles([stylesDoc, contentDoc])
  const theme = getDeckTheme('slate-light')
  const pages = findDescendants(contentDoc, 'page')
  const slides: SlideModel[] = []

  for (const page of pages) {
    const pageStyleName = attr(page, 'draw:style-name')
    const pageStyle = (pageStyleName && styleMap.get(pageStyleName)) || {}
    const visAttr = attr(page, 'presentation:visibility')
    const hidden = visAttr === 'hidden'

    let background: SlideBackground = { kind: 'solid', color: '#FFFFFF' }
    if (pageStyle.fill !== 'none' && pageStyle.fillColor) {
      background = { kind: 'solid', color: pageStyle.fillColor }
    }

    const elements: SlideElement[] = []
    let notes = ''

    const parseShapeOrFrame = (node: XmlElement, groupId?: string): void => {
      if (node.localName === 'notes') {
        const noteParas = findDescendants(node, 'p').map((p) => textContent(p))
        notes = noteParas.join('\n').trim()
        return
      }

      if (node.localName === 'g') {
        const gid = groupId ?? uid('grp')
        for (const sub of node.children) {
          if (sub.kind === 'element') parseShapeOrFrame(sub, gid)
        }
        return
      }

      const styleName = attr(node, 'draw:style-name') ?? attr(node, 'presentation:style-name')
      const st = (styleName && styleMap.get(styleName)) || {}

      // Preserved byndery chart metadata inside frame `<svg:desc>`
      const descNode = findChild(node, 'desc')
      if (descNode) {
        const descTxt = textContent(descNode).trim()
        if (descTxt.startsWith('byndery-chart:')) {
          try {
            const payload = JSON.parse(descTxt.slice('byndery-chart:'.length)) as Partial<ChartElement>
            const geom = readGeometryOfOdfElement(node)
            elements.push({
              id: uid('cht'),
              type: 'chart',
              x: geom.x,
              y: geom.y,
              width: geom.width,
              height: geom.height,
              rotation: geom.rotation,
              opacity: 1,
              groupId,
              chartKind: (payload.chartKind as ChartKind) || 'column',
              title: payload.title ?? '',
              categories: payload.categories ?? ['Q1', 'Q2'],
              series: payload.series ?? [{ name: 'Series 1', values: [10, 20] }],
              palette: payload.palette ?? [...theme.chartPalette],
              showLegend: payload.showLegend ?? true,
              showGrid: payload.showGrid ?? true,
              showValues: payload.showValues ?? false,
              backgroundColor: payload.backgroundColor ?? theme.surface,
              borderColor: payload.borderColor ?? theme.border,
              textColor: payload.textColor ?? theme.titleColor
            })
            return
          } catch {
            // Fall through to normal frame parsing
          }
        }
      }

      if (node.localName === 'frame') {
        const geom = readGeometryOfOdfElement(node)
        const presClass = attr(node, 'presentation:class')

        // 1. Table inside frame
        const tblNode = findChild(node, 'table')
        if (tblNode) {
          const rows: TableCellModel[][] = []
          for (const tr of findChildren(tblNode, 'table-row')) {
            const rowCells: TableCellModel[] = []
            for (const tc of findChildren(tr, 'table-cell')) {
              const tcStyleName = attr(tc, 'table:style-name')
              const tcStyle = (tcStyleName && styleMap.get(tcStyleName)) || {}
              const cellParas = parseOdfParagraphs(tc, styleMap)
              const txt = cellParas.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
              rowCells.push({
                text: txt,
                align: cellParas[0]?.align ?? 'left',
                bold: cellParas.some((p) => p.runs.some((r) => r.bold)),
                fill: tcStyle.fillColor
              })
            }
            if (rowCells.length > 0) rows.push(rowCells)
          }
          const colCount = Math.max(1, ...rows.map((r) => r.length))
          const tblEl: TableElement = {
            id: uid('tbl'),
            type: 'table',
            x: geom.x,
            y: geom.y,
            width: geom.width,
            height: geom.height,
            rotation: geom.rotation,
            opacity: 1,
            groupId,
            rows: rows.length ? rows : [[{ text: '' }]],
            colWidths: Array.from({ length: colCount }, () => geom.width / colCount),
            rowHeights: Array.from({ length: Math.max(1, rows.length) }, () => geom.height / Math.max(1, rows.length)),
            headerRow: true,
            stripedRows: true,
            borderColor: theme.border,
            headerFill: rows[0]?.[0]?.fill || theme.accent,
            headerColor: '#FFFFFF',
            cellFill: '#FFFFFF',
            stripeFill: theme.surface,
            textColor: theme.bodyColor,
            fontSize: 13
          }
          elements.push(tblEl)
          return
        }

        // 2. Image inside frame
        const imgNode = findChild(node, 'image')
        if (imgNode) {
          const href = attr(imgNode, 'xlink:href') ?? ''
          const cleanHref = href.replace(/^\.\//, '')
          const imgBytes = zip[cleanHref]
          if (imgBytes) {
            const mime = mimeForExt(cleanHref)
            const dataUrl = `data:${mime};base64,${bytesToBase64(imgBytes)}`
            const imgEl: ImageElement = {
              id: uid('img'),
              type: 'image',
              x: geom.x,
              y: geom.y,
              width: geom.width,
              height: geom.height,
              rotation: geom.rotation,
              opacity: st.fillOpacity ?? 1,
              groupId,
              dataUrl,
              mimeType: mime,
              mediaName: cleanHref.split('/').pop(),
              objectFit: 'contain',
              cornerRadius: 0,
              strokeColor: st.stroke && st.stroke !== 'none' ? (st.strokeColor ?? '#CBD5E1') : 'transparent',
              strokeWidth: st.stroke && st.stroke !== 'none' ? (st.strokeWidth ?? 1) : 0,
              strokeDash: 'solid'
            }
            elements.push(imgEl)
            return
          }
        }

        // 3. Text-box inside frame
        const tbNode = findChild(node, 'text-box')
        if (tbNode) {
          const paras = parseOdfParagraphs(tbNode, styleMap)
          const hasFill = st.fill && st.fill !== 'none' && st.fillColor
          const hasStroke = st.stroke && st.stroke !== 'none' && st.strokeColor
          elements.push(
            makeTextElement({
              x: geom.x,
              y: geom.y,
              width: geom.width,
              height: geom.height,
              rotation: geom.rotation,
              groupId,
              role: presClass === 'title' ? 'title' : presClass === 'subtitle' ? 'subtitle' : undefined,
              paragraphs: paras.length ? paras : [makeParagraph('')],
              fill: hasFill ? st.fillColor! : 'transparent',
              fillOpacity: st.fillOpacity ?? 1,
              strokeColor: hasStroke ? st.strokeColor! : 'transparent',
              strokeWidth: hasStroke ? (st.strokeWidth ?? 1) : 0,
              strokeDash: (st.stroke === 'dash' ? 'dashed' : 'solid') as StrokeDash,
              vAlign: st.vAlign ?? 'top',
              padding: st.padding ?? 8
            })
          )
        }
        return
      }

      // Line element `<draw:line svg:x1="..." svg:y1="..." svg:x2="..." svg:y2="...">`
      if (node.localName === 'line') {
        const x1 = parseOdfLengthPt(attr(node, 'svg:x1'), 0)
        const y1 = parseOdfLengthPt(attr(node, 'svg:y1'), 0)
        const x2 = parseOdfLengthPt(attr(node, 'svg:x2'), 120)
        const y2 = parseOdfLengthPt(attr(node, 'svg:y2'), 0)
        const dx = x2 - x1
        const dy = y2 - y1
        const len = Math.max(16, Math.hypot(dx, dy))
        const cx = (x1 + x2) / 2
        const cy = (y1 + y2) / 2
        const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360
        const desc = textContent(findChild(node, 'desc')).trim()
        let startCap: LineCapKind = 'none'
        let endCap: LineCapKind = 'none'
        if (desc.startsWith('caps:')) {
          const [sc, ec] = desc.slice(5).split(',')
          if (sc === 'arrow' || sc === 'dot') startCap = sc
          if (ec === 'arrow' || ec === 'dot') endCap = ec
        }
        elements.push(
          makeShapeElement(
            'line',
            {
              x: Math.round((cx - len / 2) * 100) / 100,
              y: Math.round((cy - 12) * 100) / 100,
              width: Math.round(len * 100) / 100,
              height: 24
            },
            theme,
            {
              rotation: Math.round(angle * 10) / 10,
              groupId,
              strokeColor: st.strokeColor ?? theme.accent,
              strokeWidth: st.strokeWidth ?? 2,
              strokeDash: st.stroke === 'dash' ? 'dashed' : 'solid',
              lineStartCap: startCap,
              lineEndCap: endCap
            }
          )
        )
        return
      }

      // Vector shapes: `<draw:custom-shape>`, `<draw:rect>`, `<draw:ellipse>`, `<draw:circle>`
      if (
        node.localName === 'custom-shape' ||
        node.localName === 'rect' ||
        node.localName === 'ellipse' ||
        node.localName === 'circle'
      ) {
        const geom = readGeometryOfOdfElement(node)
        const eg = findChild(node, 'enhanced-geometry')
        const egType = (attr(eg, 'draw:type') ?? '').toLowerCase()
        const descKind = textContent(findChild(node, 'desc')).trim()

        let shapeKind: ShapeKind = 'rect'
        if (
          descKind &&
          ['rect', 'roundRect', 'pill', 'ellipse', 'triangle', 'diamond', 'callout', 'rightArrow', 'star'].includes(
            descKind
          )
        ) {
          shapeKind = descKind as ShapeKind
        } else if (node.localName === 'ellipse' || node.localName === 'circle' || egType.includes('ellipse')) {
          shapeKind = 'ellipse'
        } else if (egType.includes('round-rectangle') || attr(node, 'draw:corner-radius')) {
          shapeKind = 'roundRect'
        } else if (egType.includes('triangle')) {
          shapeKind = 'triangle'
        } else if (egType.includes('diamond')) {
          shapeKind = 'diamond'
        } else if (egType.includes('callout')) {
          shapeKind = 'callout'
        } else if (egType.includes('right-arrow')) {
          shapeKind = 'rightArrow'
        } else if (egType.includes('star')) {
          shapeKind = 'star'
        }

        const paras = parseOdfParagraphs(node, styleMap, theme.titleColor)
        const hasFill = st.fill !== 'none' && !!st.fillColor
        const hasStroke = st.stroke !== 'none' && !!st.strokeColor

        elements.push(
          makeShapeElement(shapeKind, geom, theme, {
            rotation: geom.rotation,
            groupId,
            fill: hasFill ? st.fillColor! : 'transparent',
            fillOpacity: st.fillOpacity ?? 1,
            strokeColor: hasStroke ? st.strokeColor! : 'transparent',
            strokeWidth: hasStroke ? (st.strokeWidth ?? 1.5) : 0,
            strokeDash: st.stroke === 'dash' ? 'dashed' : 'solid',
            cornerRadius: parseOdfLengthPt(attr(node, 'draw:corner-radius'), shapeKind === 'roundRect' ? 12 : 0),
            paragraphs: paras,
            vAlign: st.vAlign ?? 'middle',
            padding: st.padding ?? 10
          })
        )
      }
    }

    for (const child of page.children) {
      if (child.kind === 'element') parseShapeOrFrame(child)
    }

    slides.push({
      id: uid('sld'),
      layout: 'blank',
      background,
      elements,
      notes,
      hidden,
      dirty: false
    })
  }

  if (slides.length === 0) {
    const fallback = createNewDefaultDeck('slate-light')
    fallback.format = 'odp'
    fallback.widthPt = widthPt
    fallback.heightPt = heightPt
    return fallback
  }

  let themeId: DeckThemeId = 'slate-light'
  const firstBg = slides[0].background
  if (firstBg.kind === 'solid' && firstBg.color.startsWith('#') && firstBg.color.length === 7) {
    const r = Number.parseInt(firstBg.color.slice(1, 3), 16)
    const g = Number.parseInt(firstBg.color.slice(3, 5), 16)
    const b = Number.parseInt(firstBg.color.slice(5, 7), 16)
    if (0.2126 * r + 0.7152 * g + 0.0722 * b < 75) themeId = 'obsidian-mint'
  }

  return {
    format: 'odp',
    widthPt,
    heightPt,
    themeId,
    slides
  }
}

// ---------------------------------------------------------------------------
// Public ODP Writer: serializeOdpBytes
// ---------------------------------------------------------------------------

function odfShapeTypeFor(kind: ShapeKind): string {
  switch (kind) {
    case 'roundRect':
    case 'pill':
      return 'round-rectangle'
    case 'ellipse':
      return 'ellipse'
    case 'triangle':
      return 'isosceles-triangle'
    case 'diamond':
      return 'diamond'
    case 'callout':
      return 'rectangular-callout'
    case 'rightArrow':
      return 'right-arrow'
    case 'star':
      return 'star5'
    default:
      return 'rectangle'
  }
}

export function serializeOdpBytes(deck: PresentationDeck): Uint8Array {
  const autoStyles: string[] = []
  const manifestFiles: { fullPath: string; mediaType: string }[] = [
    { fullPath: '/', mediaType: ODP_MIMETYPE },
    { fullPath: 'content.xml', mediaType: 'text/xml' },
    { fullPath: 'styles.xml', mediaType: 'text/xml' },
    { fullPath: 'meta.xml', mediaType: 'text/xml' }
  ]
  const pictures: { path: string; bytes: Uint8Array }[] = []

  let styleCounter = 1
  let picCounter = 1

  const addStyle = (family: string, innerPropsXml: string): string => {
    const name = `s${styleCounter++}`
    autoStyles.push(`<style:style style:name="${name}" style:family="${family}">${innerPropsXml}</style:style>`)
    return name
  }

  const serializeParagraphsOdf = (paragraphs: readonly RichParagraph[]): string => {
    const out: string[] = []
    for (const p of paragraphs) {
      const ta = p.align === 'center' ? 'center' : p.align === 'right' ? 'end' : 'start'
      const pStyle = addStyle('paragraph', `<style:paragraph-properties fo:text-align="${ta}"/>`)

      const runSpans = p.runs
        .map((r) => {
          const fw = r.bold ? ' fo:font-weight="bold"' : ''
          const fs = r.italic ? ' fo:font-style="italic"' : ''
          const tu = r.underline ? ' style:text-underline-style="solid"' : ''
          const ts = r.strike ? ' style:text-line-through-style="solid"' : ''
          const hl = r.highlight ? ` fo:background-color="${escAttr(r.highlight)}"` : ''
          const ff = r.fontFamily ? ` fo:font-family="${escAttr(r.fontFamily)}"` : ''
          const tStyle = addStyle(
            'text',
            `<style:text-properties fo:font-size="${r.fontSize || 18}pt" fo:color="${escAttr(r.color || '#0F172A')}"${ff}${fw}${fs}${tu}${ts}${hl}/>`
          )
          const textXml = escXml(r.text ?? '').replace(/\n/g, '<text:line-break/>')
          return `<text:span text:style-name="${tStyle}">${textXml}</text:span>`
        })
        .join('')

      const pTag = `<text:p text:style-name="${pStyle}">${runSpans}</text:p>`
      if (p.listType === 'bullet' || p.listType === 'number') {
        const lName = p.listType === 'number' ? 'LNum' : 'LBul'
        out.push(`<text:list text:style-name="${lName}"><text:list-item>${pTag}</text:list-item></text:list>`)
      } else {
        out.push(pTag)
      }
    }
    return out.join('')
  }

  const pagesXml: string[] = []

  deck.slides.forEach((slide, sIdx) => {
    const bgHex =
      slide.background.kind === 'solid'
        ? slide.background.color
        : slide.background.kind === 'gradient' && slide.background.stops[0]
          ? slide.background.stops[0].color
          : '#FFFFFF'

    const dpStyle = addStyle(
      'drawing-page',
      `<style:drawing-page-properties draw:background-size="full" draw:fill="solid" draw:fill-color="${escAttr(bgHex)}"/>`
    )
    const visAttr = slide.hidden ? ' presentation:visibility="hidden"' : ''
    const pageItems: string[] = []

    for (const el of slide.elements) {
      const geomAttrs = (x: number, y: number, w: number, h: number, rotDeg: number): string => {
        if (rotDeg) {
          const rad = (-rotDeg * Math.PI) / 180
          return `svg:width="${w}pt" svg:height="${h}pt" draw:transform="rotate (${rad.toFixed(5)}) translate (${x}pt ${y}pt)"`
        }
        return `svg:x="${x}pt" svg:y="${y}pt" svg:width="${w}pt" svg:height="${h}pt"`
      }

      if (el.type === 'text') {
        const hasFill = el.fill && el.fill !== 'transparent'
        const hasStroke = el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent'
        const gpStyle = addStyle(
          'graphic',
          `<style:graphic-properties draw:fill="${hasFill ? 'solid' : 'none'}"${hasFill ? ` draw:fill-color="${escAttr(el.fill)}"` : ''} draw:stroke="${hasStroke ? (el.strokeDash === 'dashed' ? 'dash' : 'solid') : 'none'}"${hasStroke ? ` svg:stroke-color="${escAttr(el.strokeColor)}" svg:stroke-width="${el.strokeWidth}pt"` : ''} draw:textarea-vertical-align="${el.vAlign}" fo:padding="${el.padding}pt"/>`
        )
        const presAttr = el.role === 'title' ? ' presentation:class="title"' : ''
        pageItems.push(
          `<draw:frame draw:style-name="${gpStyle}"${presAttr} ${geomAttrs(el.x, el.y, el.width, el.height, el.rotation)}>` +
            `<draw:text-box>${serializeParagraphsOdf(el.paragraphs)}</draw:text-box>` +
            `</draw:frame>`
        )
      } else if (el.type === 'shape') {
        if (el.shapeKind === 'line') {
          const cx = el.x + el.width / 2
          const cy = el.y + el.height / 2
          const rad = ((el.rotation || 0) * Math.PI) / 180
          const half = el.width / 2
          const x1 = Math.round((cx - Math.cos(rad) * half) * 100) / 100
          const y1 = Math.round((cy - Math.sin(rad) * half) * 100) / 100
          const x2 = Math.round((cx + Math.cos(rad) * half) * 100) / 100
          const y2 = Math.round((cy + Math.sin(rad) * half) * 100) / 100
          const gpStyle = addStyle(
            'graphic',
            `<style:graphic-properties draw:fill="none" draw:stroke="${el.strokeDash === 'dashed' ? 'dash' : 'solid'}" svg:stroke-color="${escAttr(el.strokeColor || '#0D9488')}" svg:stroke-width="${Math.max(1.5, el.strokeWidth)}pt"/>`
          )
          const capsDesc = `<svg:desc>caps:${el.lineStartCap ?? 'none'},${el.lineEndCap ?? 'none'}</svg:desc>`
          pageItems.push(
            `<draw:line draw:style-name="${gpStyle}" svg:x1="${x1}pt" svg:y1="${y1}pt" svg:x2="${x2}pt" svg:y2="${y2}pt">${capsDesc}</draw:line>`
          )
        } else {
          const hasFill = el.fill && el.fill !== 'transparent'
          const hasStroke = el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent'
          const gpStyle = addStyle(
            'graphic',
            `<style:graphic-properties draw:fill="${hasFill ? 'solid' : 'none'}"${hasFill ? ` draw:fill-color="${escAttr(el.fill)}"` : ''}${el.fillOpacity < 1 ? ` draw:opacity="${Math.round(el.fillOpacity * 100)}%"` : ''} draw:stroke="${hasStroke ? (el.strokeDash === 'dashed' ? 'dash' : 'solid') : 'none'}"${hasStroke ? ` svg:stroke-color="${escAttr(el.strokeColor)}" svg:stroke-width="${el.strokeWidth}pt"` : ''} draw:textarea-vertical-align="${el.vAlign}" fo:padding="${el.padding}pt"/>`
          )
          const radiusAttr = el.cornerRadius > 0 ? ` draw:corner-radius="${el.cornerRadius}pt"` : ''
          pageItems.push(
            `<draw:custom-shape draw:style-name="${gpStyle}"${radiusAttr} ${geomAttrs(el.x, el.y, el.width, el.height, el.rotation)}>` +
              `<svg:desc>${escXml(el.shapeKind)}</svg:desc>` +
              `${serializeParagraphsOdf(el.paragraphs)}` +
              `<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${odfShapeTypeFor(el.shapeKind)}"/>` +
              `</draw:custom-shape>`
          )
        }
      } else if (el.type === 'image') {
        const parsed = parseDataUrl(el.dataUrl)
        if (!parsed) continue
        const picName = `Pictures/image${picCounter++}.${parsed.ext}`
        pictures.push({ path: picName, bytes: parsed.bytes })
        manifestFiles.push({ fullPath: picName, mediaType: parsed.mime })
        const hasStroke = el.strokeWidth > 0 && el.strokeColor !== 'transparent'
        const gpStyle = addStyle(
          'graphic',
          `<style:graphic-properties draw:fill="none" draw:stroke="${hasStroke ? 'solid' : 'none'}"${hasStroke ? ` svg:stroke-color="${escAttr(el.strokeColor)}" svg:stroke-width="${el.strokeWidth}pt"` : ''}${el.opacity < 1 ? ` draw:opacity="${Math.round(el.opacity * 100)}%"` : ''}/>`
        )
        pageItems.push(
          `<draw:frame draw:style-name="${gpStyle}" ${geomAttrs(el.x, el.y, el.width, el.height, el.rotation)}>` +
            `<draw:image xlink:href="${escAttr(picName)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>` +
            `</draw:frame>`
        )
      } else if (el.type === 'table') {
        const colCount = Math.max(1, ...el.rows.map((r) => r.length))
        const colsXml = `<table:table-column table:number-columns-repeated="${colCount}"/>`
        const rowsXml = el.rows
          .map((row, rIdx) => {
            const isHdr = el.headerRow && rIdx === 0
            const rowBg = isHdr
              ? el.headerFill
              : el.stripedRows && rIdx % 2 === 1
                ? el.stripeFill
                : el.cellFill
            const rowText = isHdr ? el.headerColor : el.textColor

            const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
              const cell = row[cIdx] ?? { text: '' }
              const cellStyle = addStyle(
                'table-cell',
                `<style:table-cell-properties fo:background-color="${escAttr(cell.fill || rowBg)}" fo:border="0.75pt solid ${escAttr(el.borderColor)}"/>`
              )
              const paras: RichParagraph[] = [
                {
                  align: cell.align ?? 'left',
                  listType: 'none',
                  runs: [
                    {
                      text: cell.text ?? '',
                      fontSize: el.fontSize || 13,
                      bold: cell.bold || isHdr,
                      color: cell.color || rowText
                    }
                  ]
                }
              ]
              return `<table:table-cell table:style-name="${cellStyle}">${serializeParagraphsOdf(paras)}</table:table-cell>`
            }).join('')
            return `<table:table-row>${cellsXml}</table:table-row>`
          })
          .join('')

        const gpStyle = addStyle('graphic', '<style:graphic-properties draw:fill="none" draw:stroke="none"/>')
        pageItems.push(
          `<draw:frame draw:style-name="${gpStyle}" ${geomAttrs(el.x, el.y, el.width, el.height, el.rotation)}>` +
            `<table:table>${colsXml}${rowsXml}</table:table>` +
            `</draw:frame>`
        )
      } else if (el.type === 'chart') {
        // Embed crisp vector SVG preview in Pictures/* for LibreOffice Impress + structured metadata in <svg:desc> for native roundtrip
        const svgStr = renderChartSvgMarkup(el)
        const svgPath = `Pictures/chart${picCounter++}.svg`
        pictures.push({ path: svgPath, bytes: strToU8(svgStr) })
        manifestFiles.push({ fullPath: svgPath, mediaType: 'image/svg+xml' })
        const gpStyle = addStyle('graphic', '<style:graphic-properties draw:fill="none" draw:stroke="none"/>')
        const metaJson = JSON.stringify({
          chartKind: el.chartKind,
          title: el.title,
          categories: el.categories,
          series: el.series,
          palette: el.palette,
          showLegend: el.showLegend,
          showGrid: el.showGrid,
          showValues: el.showValues,
          backgroundColor: el.backgroundColor,
          borderColor: el.borderColor,
          textColor: el.textColor
        })
        pageItems.push(
          `<draw:frame draw:style-name="${gpStyle}" ${geomAttrs(el.x, el.y, el.width, el.height, el.rotation)}>` +
            `<draw:image xlink:href="${escAttr(svgPath)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>` +
            `<svg:desc>${escXml(`byndery-chart:${metaJson}`)}</svg:desc>` +
            `</draw:frame>`
        )
      }
    }

    if (slide.notes.trim()) {
      const noteParas = slide.notes
        .trim()
        .split(/\r?\n/)
        .map((ln) => `<text:p>${escXml(ln)}</text:p>`)
        .join('')
      pageItems.push(
        `<presentation:notes>` +
          `<draw:frame svg:x="54pt" svg:y="320pt" svg:width="500pt" svg:height="260pt">` +
          `<draw:text-box>${noteParas}</draw:text-box>` +
          `</draw:frame>` +
          `</presentation:notes>`
      )
    }

    pagesXml.push(
      `<draw:page draw:name="page${sIdx + 1}" draw:style-name="${dpStyle}" draw:master-page-name="Default"${visAttr}>${pageItems.join('')}</draw:page>`
    )
  })

  const odfNs =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
    'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
    'xmlns:xlink="http://www.w3.org/1999/xlink" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
    'office:version="1.2"'

  const listStylesXml =
    `<text:list-style style:name="LBul"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>` +
    `<text:list-style style:name="LNum"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>`

  const stylesXml =
    `${XML_HEADER}` +
    `<office:document-styles ${odfNs}>` +
    `<office:styles/>` +
    `<office:automatic-styles>` +
    `<style:page-layout style:name="PM1">` +
    `<style:page-layout-properties fo:page-width="${deck.widthPt}pt" fo:page-height="${deck.heightPt}pt" style:print-orientation="landscape"/>` +
    `</style:page-layout>` +
    `</office:automatic-styles>` +
    `<office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles>` +
    `</office:document-styles>`

  const contentXml =
    `${XML_HEADER}` +
    `<office:document-content ${odfNs}>` +
    `<office:automatic-styles>${listStylesXml}${autoStyles.join('')}</office:automatic-styles>` +
    `<office:body><office:presentation>${pagesXml.join('')}</office:presentation></office:body>` +
    `</office:document-content>`

  const metaXml =
    `${XML_HEADER}` +
    `<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.2">` +
    `<office:meta><meta:generator>byndery Presentation Studio</meta:generator></office:meta>` +
    `</office:document-meta>`

  const manifestXml =
    `${XML_HEADER}` +
    `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">` +
    manifestFiles
      .map(
        (f) =>
          `<manifest:file-entry manifest:full-path="${escAttr(f.fullPath)}" manifest:media-type="${escAttr(f.mediaType)}"/>`
      )
      .join('') +
    `</manifest:manifest>`

  // ODF spec: `mimetype` MUST be first entry in ZIP and stored uncompressed (`level: 0`)
  const zippable: AsyncZippable = {
    mimetype: [strToU8(ODP_MIMETYPE), { level: 0 }],
    'META-INF/manifest.xml': strToU8(manifestXml),
    'meta.xml': strToU8(metaXml),
    'styles.xml': strToU8(stylesXml),
    'content.xml': strToU8(contentXml)
  }
  for (const pic of pictures) {
    zippable[pic.path] = pic.bytes
  }

  return zipSync(zippable, { level: 6 })
}
