// Clean, self-contained OpenDocument Text (`.odt`) ODF 1.2/1.3 ZIP -> HTML importer.
// Uses `fflate` + native browser `DOMParser` (zero custom XML parser bloat).

import { strFromU8, unzipSync } from 'fflate'
import type { DocxPageSetup } from '../docx-io'

interface OdtStyle {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  sup?: boolean
  sub?: boolean
  color?: string
  bg?: string
  fontSize?: string
  fontFamily?: string
  align?: string
  pageBreakBefore?: boolean
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function bytesToDataUrl(bytes: Uint8Array, path: string): string {
  const lower = path.toLowerCase()
  const mime = lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    ? 'image/jpeg'
    : lower.endsWith('.gif')
      ? 'image/gif'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : lower.endsWith('.svg')
          ? 'image/svg+xml'
          : 'image/png'
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return `data:${mime};base64,${btoa(binary)}`
}

function parseLengthCm(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback
  const m = raw.trim().match(/^([0-9.]+)\s*(cm|mm|in|pt)$/i)
  if (!m) return fallback
  const val = parseFloat(m[1])
  if (!Number.isFinite(val)) return fallback
  switch (m[2].toLowerCase()) {
    case 'cm':
      return Math.round(val * 100) / 100
    case 'mm':
      return Math.round((val / 10) * 100) / 100
    case 'in':
      return Math.round(val * 2.54 * 100) / 100
    case 'pt':
      return Math.round((val * 2.54 / 72) * 100) / 100
    default:
      return fallback
  }
}

function collectStyles(xmlDoc: Document, styles: Map<string, OdtStyle>): void {
  const styleNodes = xmlDoc.getElementsByTagNameNS('*', 'style')
  for (const el of Array.from(styleNodes)) {
    const name = el.getAttribute('style:name') ?? el.getAttribute('name')
    if (!name) continue
    const s: OdtStyle = { ...(styles.get(name) || {}) }

    const tp = el.getElementsByTagNameNS('*', 'text-properties')[0]
    if (tp) {
      const fw = tp.getAttribute('fo:font-weight')
      if (fw === 'bold' || (fw && Number(fw) >= 600)) s.bold = true
      const fs = tp.getAttribute('fo:font-style')
      if (fs === 'italic' || fs === 'oblique') s.italic = true
      const ul = tp.getAttribute('style:text-underline-style')
      if (ul && ul !== 'none') s.underline = true
      const st = tp.getAttribute('style:text-line-through-style')
      if (st && st !== 'none') s.strike = true
      const pos = tp.getAttribute('style:text-position') || ''
      if (pos.startsWith('sub') || pos.startsWith('-')) s.sub = true
      else if (pos.startsWith('super') || /^[1-9]/.test(pos)) s.sup = true
      const color = tp.getAttribute('fo:color')
      if (color && color !== 'transparent') s.color = color
      const bg = tp.getAttribute('fo:background-color')
      if (bg && bg !== 'transparent') s.bg = bg
      const fsize = tp.getAttribute('fo:font-size')
      if (fsize && !fsize.endsWith('%')) s.fontSize = fsize
      const ff = tp.getAttribute('style:font-name') || tp.getAttribute('fo:font-family')
      if (ff) s.fontFamily = ff.replace(/^['"]|['"]$/g, '')
    }

    const pp = el.getElementsByTagNameNS('*', 'paragraph-properties')[0]
    if (pp) {
      const align = pp.getAttribute('fo:text-align')
      if (align === 'center' || align === 'justify') s.align = align
      else if (align === 'end' || align === 'right') s.align = 'right'
      else if (align === 'start' || align === 'left') s.align = 'left'
      if (pp.getAttribute('fo:break-before') === 'page') s.pageBreakBefore = true
    }

    styles.set(name, s)
  }
}

function extractOdtPageSetup(stylesDoc: Document | null): DocxPageSetup | undefined {
  if (!stylesDoc) return undefined
  const plp = stylesDoc.getElementsByTagNameNS('*', 'page-layout-properties')[0]
  if (!plp) return undefined
  const w = parseLengthCm(plp.getAttribute('fo:page-width'), 21.0)
  const h = parseLengthCm(plp.getAttribute('fo:page-height'), 29.7)
  const orient =
    plp.getAttribute('style:print-orientation') === 'landscape' || w > h
      ? 'landscape'
      : 'portrait'
  const size = Math.abs(Math.min(w, h) - 21.59) < 0.8 && Math.abs(Math.max(w, h) - 27.94) < 0.8
    ? 'Letter'
    : 'A4'
  return {
    size,
    orientation: orient,
    margin: {
      top: parseLengthCm(plp.getAttribute('fo:margin-top'), 2.0),
      right: parseLengthCm(plp.getAttribute('fo:margin-right'), 2.0),
      bottom: parseLengthCm(plp.getAttribute('fo:margin-bottom'), 2.0),
      left: parseLengthCm(plp.getAttribute('fo:margin-left'), 2.0),
    },
  }
}

function applyInlineStyle(html: string, s?: OdtStyle): string {
  if (!s || !html) return html
  let out = html
  const css: string[] = []
  if (s.color) css.push(`color: ${escHtml(s.color)}`)
  if (s.bg) css.push(`background-color: ${escHtml(s.bg)}`)
  if (s.fontSize) css.push(`font-size: ${escHtml(s.fontSize)}`)
  if (s.fontFamily) css.push(`font-family: ${escHtml(s.fontFamily)}`)
  if (css.length > 0) out = `<span style="${css.join('; ')}">${out}</span>`
  if (s.bold) out = `<strong>${out}</strong>`
  if (s.italic) out = `<em>${out}</em>`
  if (s.underline) out = `<u>${out}</u>`
  if (s.strike) out = `<s>${out}</s>`
  if (s.sup) out = `<sup>${out}</sup>`
  if (s.sub) out = `<sub>${out}</sub>`
  return out
}

export function importOdtBuffer(buffer: ArrayBuffer): {
  html: string
  pageSetup?: DocxPageSetup
  warnings: string[]
} {
  if (!buffer || buffer.byteLength === 0) {
    return { html: '<p></p>', warnings: [] }
  }

  const zip = unzipSync(new Uint8Array(buffer))
  const contentBytes = zip['content.xml']
  if (!contentBytes) {
    return { html: '<p></p>', warnings: ['ODT archive is missing content.xml'] }
  }

  const parser = new DOMParser()
  const contentDoc = parser.parseFromString(strFromU8(contentBytes), 'application/xml')
  const stylesBytes = zip['styles.xml']
  const stylesDoc = stylesBytes
    ? parser.parseFromString(strFromU8(stylesBytes), 'application/xml')
    : null

  const styles = new Map<string, OdtStyle>()
  if (stylesDoc) collectStyles(stylesDoc, styles)
  collectStyles(contentDoc, styles)

  const pageSetup = extractOdtPageSetup(stylesDoc)

  const renderInline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return escHtml(node.textContent || '')
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const el = node as Element
    const local = el.localName

    if (local === 's') {
      const count = Math.max(1, Number(el.getAttribute('text:c') || '1'))
      return '&nbsp;'.repeat(Math.min(count, 32))
    }
    if (local === 'tab') return '&emsp;'
    if (local === 'line-break') return '<br />'
    if (local === 'span') {
      const st = styles.get(el.getAttribute('text:style-name') || '')
      const inner = Array.from(el.childNodes).map(renderInline).join('')
      return applyInlineStyle(inner, st)
    }
    if (local === 'a') {
      const href = el.getAttribute('xlink:href') || ''
      const inner = Array.from(el.childNodes).map(renderInline).join('')
      return href ? `<a href="${escHtml(href)}">${inner}</a>` : inner
    }
    if (local === 'frame') {
      const imgEl = el.getElementsByTagNameNS('*', 'image')[0]
      const href = imgEl?.getAttribute('xlink:href')
      if (href) {
        const key = href.replace(/^\.\//, '')
        const imgBytes = zip[key]
        if (imgBytes) {
          return `<img src="${bytesToDataUrl(imgBytes, key)}" alt="ODT image" />`
        }
      }
      return Array.from(el.childNodes).map(renderInline).join('')
    }
    return Array.from(el.childNodes).map(renderInline).join('')
  }

  const renderBlock = (el: Element): string => {
    const local = el.localName
    const st = styles.get(el.getAttribute('text:style-name') || '')
    const prefix = st?.pageBreakBefore
      ? '<div data-type="page-break" class="umo-page-break"></div>\n'
      : ''
    const alignAttr = st?.align ? ` style="text-align: ${st.align};"` : ''

    if (local === 'h') {
      const level = Math.max(
        1,
        Math.min(6, Number(el.getAttribute('text:outline-level') || '1') || 1)
      )
      const inner = applyInlineStyle(Array.from(el.childNodes).map(renderInline).join(''), st)
      return `${prefix}<h${level}${alignAttr}>${inner}</h${level}>`
    }

    if (local === 'p') {
      const inner = applyInlineStyle(Array.from(el.childNodes).map(renderInline).join(''), st)
      return `${prefix}<p${alignAttr}>${inner}</p>`
    }

    if (local === 'list') {
      const items = Array.from(el.children)
        .filter((c) => c.localName === 'list-item')
        .map((li) => `<li>${Array.from(li.children).map(renderBlock).join('')}</li>`)
        .join('')
      return `${prefix}<ul>${items}</ul>`
    }

    if (local === 'table') {
      const rows: string[] = []
      const walkRows = (container: Element, isHeader: boolean) => {
        for (const child of Array.from(container.children)) {
          if (child.localName === 'table-header-rows') {
            walkRows(child, true)
          } else if (child.localName === 'table-row') {
            const cells: string[] = []
            for (const cell of Array.from(child.children)) {
              if (cell.localName !== 'table-cell') continue
              const tag = isHeader ? 'th' : 'td'
              const colspan = Number(cell.getAttribute('table:number-columns-spanned') || '1')
              const rowspan = Number(cell.getAttribute('table:number-rows-spanned') || '1')
              const attrs =
                (colspan > 1 ? ` colspan="${colspan}"` : '') +
                (rowspan > 1 ? ` rowspan="${rowspan}"` : '')
              const inner = Array.from(cell.children).map(renderBlock).join('') || '<p></p>'
              cells.push(`<${tag}${attrs}>${inner}</${tag}>`)
            }
            if (cells.length > 0) rows.push(`<tr>${cells.join('')}</tr>`)
          }
        }
      }
      walkRows(el, false)
      return rows.length > 0 ? `${prefix}<table><tbody>${rows.join('')}</tbody></table>` : ''
    }

    if (local === 'section') {
      return `${prefix}${Array.from(el.children).map(renderBlock).join('\n')}`
    }

    return ''
  }

  const officeText = contentDoc.getElementsByTagNameNS('*', 'text')[0]
  if (!officeText) {
    return { html: '<p></p>', pageSetup, warnings: ['ODT content.xml contains no office:text node'] }
  }

  const parts = Array.from(officeText.children).map(renderBlock).filter(Boolean)
  return {
    html: parts.length > 0 ? parts.join('\n') : '<p></p>',
    pageSetup,
    warnings: [],
  }
}
