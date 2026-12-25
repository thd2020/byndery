import HTMLtoDOCX from '@turbodocx/html-to-docx'
import { strFromU8, unzipSync } from 'fflate'
import * as mammoth from 'mammoth'
import TurndownService from 'turndown'
import { gfm } from 'turndown-plugin-gfm'

export interface UmoPageMarginCm {
  top: number
  right: number
  bottom: number
  left: number
}

export interface DocxPageSetup {
  size: string
  orientation: 'portrait' | 'landscape'
  margin: UmoPageMarginCm
}

export interface UmoPageSnapshot {
  size?: { label?: string | Record<string, string>; width?: number; height?: number }
  orientation?: 'portrait' | 'landscape'
  margin?: Partial<UmoPageMarginCm>
  background?: string
}

export interface DocxImportResult {
  html: string
  pageSetup?: DocxPageSetup
  warnings: string[]
}

const TWIPS_PER_CM = 566.929133858

function twipsToCm(twips: number): number {
  return Math.round((twips / TWIPS_PER_CM) * 100) / 100
}

function cmToTwips(cm: number): number {
  return Math.max(0, Math.round(cm * TWIPS_PER_CM))
}

function matchPageSizeLabel(widthCm: number, heightCm: number): string {
  const minDim = Math.min(widthCm, heightCm)
  const maxDim = Math.max(widthCm, heightCm)
  const candidates: Array<{ label: string; w: number; h: number }> = [
    { label: 'A4', w: 21.0, h: 29.7 },
    { label: 'Letter', w: 21.59, h: 27.94 },
    { label: 'Legal', w: 21.59, h: 35.56 },
    { label: 'A3', w: 29.7, h: 42.0 },
    { label: 'A5', w: 14.8, h: 21.0 },
    { label: 'B5', w: 17.6, h: 25.0 },
  ]
  let best = 'A4'
  let bestDelta = Infinity
  for (const c of candidates) {
    const delta = Math.abs(minDim - c.w) + Math.abs(maxDim - c.h)
    if (delta < bestDelta) {
      bestDelta = delta
      best = c.label
    }
  }
  return bestDelta <= 2.5 ? best : 'A4'
}

/**
 * Peeks `word/document.xml` via `fflate` to recover `<w:pgSz>` and `<w:pgMar>`
 * so Umo's paginated view matches the source `.docx` page geometry.
 */
function extractDocxPageSetup(buffer: ArrayBuffer): DocxPageSetup | undefined {
  try {
    const zip = unzipSync(new Uint8Array(buffer))
    const docXmlBytes = zip['word/document.xml']
    if (!docXmlBytes) return undefined
    const xmlStr = strFromU8(docXmlBytes)
    const xmlDoc = new DOMParser().parseFromString(xmlStr, 'application/xml')

    const pgSz =
      xmlDoc.getElementsByTagName('w:pgSz')[0] ??
      xmlDoc.getElementsByTagNameNS('*', 'pgSz')[0]
    const pgMar =
      xmlDoc.getElementsByTagName('w:pgMar')[0] ??
      xmlDoc.getElementsByTagNameNS('*', 'pgMar')[0]

    if (!pgSz && !pgMar) return undefined

    const wTwips = Number(pgSz?.getAttribute('w:w') ?? pgSz?.getAttribute('w') ?? 11906)
    const hTwips = Number(pgSz?.getAttribute('w:h') ?? pgSz?.getAttribute('h') ?? 16838)
    const orientAttr = pgSz?.getAttribute('w:orient') ?? pgSz?.getAttribute('orient') ?? ''
    const orientation: 'portrait' | 'landscape' =
      orientAttr === 'landscape' || (Number.isFinite(wTwips) && Number.isFinite(hTwips) && wTwips > hTwips)
        ? 'landscape'
        : 'portrait'

    const size = matchPageSizeLabel(
      twipsToCm(Number.isFinite(wTwips) && wTwips > 0 ? wTwips : 11906),
      twipsToCm(Number.isFinite(hTwips) && hTwips > 0 ? hTwips : 16838)
    )

    const parseMar = (attrName: string, fallbackCm: number): number => {
      const raw = pgMar?.getAttribute(`w:${attrName}`) ?? pgMar?.getAttribute(attrName)
      const val = raw ? Number(raw) : NaN
      return Number.isFinite(val) && val >= 0 ? twipsToCm(val) : fallbackCm
    }

    return {
      size,
      orientation,
      margin: {
        top: parseMar('top', 2.54),
        right: parseMar('right', 3.18),
        bottom: parseMar('bottom', 2.54),
        left: parseMar('left', 3.18),
      },
    }
  } catch {
    return undefined
  }
}

const MAMMOTH_STYLE_MAP = [
  "p[style-name='Title'] => h1.doc-title:fresh",
  "p[style-name='Subtitle'] => h2.doc-subtitle:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
  "p[style-name='Code'] => pre:fresh",
  "r[style-name='Code Char'] => code",
  'strike => s',
  'u => u',
]

export async function importDocxBuffer(buffer: ArrayBuffer): Promise<DocxImportResult> {
  if (!buffer || buffer.byteLength === 0) {
    return { html: '<p></p>', warnings: [] }
  }

  const pageSetup = extractDocxPageSetup(buffer)

  const result = await mammoth.convertToHtml(
    { arrayBuffer: buffer },
    {
      styleMap: MAMMOTH_STYLE_MAP,
      convertImage: mammoth.images.imgElement(async (image) => {
        const b64 = await image.read('base64')
        const mime = image.contentType || 'image/png'
        return { src: `data:${mime};base64,${b64}` }
      }),
    }
  )

  const warnings: string[] = []
  const seen = new Set<string>()
  for (const m of result.messages ?? []) {
    if (m.type === 'warning' && m.message && !seen.has(m.message)) {
      seen.add(m.message)
      warnings.push(m.message)
      if (warnings.length >= 6) break
    }
  }

  const html = result.value && result.value.trim().length > 0 ? result.value : '<p></p>'
  return { html, pageSetup, warnings }
}

interface EChartsGlobal {
  getInstanceByDom?: (dom: Element) => { getDataURL: (opts: Record<string, unknown>) => string } | undefined
}

async function svgElementToPngDataUrl(svg: SVGSVGElement): Promise<string | null> {
  try {
    const clone = svg.cloneNode(true) as SVGSVGElement
    const rect = svg.getBoundingClientRect()
    const width = Math.max(1, Math.round(rect.width || Number(svg.getAttribute('width')) || 480))
    const height = Math.max(1, Math.round(rect.height || Number(svg.getAttribute('height')) || 280))
    clone.setAttribute('width', String(width))
    clone.setAttribute('height', String(height))
    if (!clone.getAttribute('xmlns')) {
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    }
    const serialized = new XMLSerializer().serializeToString(clone)
    const svgBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' })
    const blobUrl = URL.createObjectURL(svgBlob)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('SVG rasterize failed'))
        el.src = blobUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = width * 2
      canvas.height = height * 2
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.scale(2, 2)
      ctx.drawImage(img, 0, 0, width, height)
      return canvas.toDataURL('image/png')
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  } catch {
    return null
  }
}

/**
 * Normalizes Umo Editor HTML before passing to `@turbodocx/html-to-docx`:
 * - Converts page breaks to CSS page-break-after divs
 * - Rasterizes live ECharts canvases & Mermaid/Flowchart SVGs into inline PNG data URLs
 * - Strips any external http(s) image URLs so `@turbodocx/html-to-docx` never triggers network I/O
 */
async function normalizeHtmlForDocx(
  rawHtml: string,
  liveContainer?: Element | null
): Promise<string> {
  const parser = new DOMParser()
  const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`, 'text/html')

  // 1. Page breaks
  for (const br of Array.from(
    doc.body.querySelectorAll('.umo-page-break, [data-type="page-break"], hr.page-break')
  )) {
    const marker = doc.createElement('div')
    marker.setAttribute('style', 'page-break-after: always;')
    br.replaceWith(marker)
  }

  // 2. Rasterize live ECharts nodes from the active DOM
  const echartsGlobal = (window as unknown as { echarts?: EChartsGlobal }).echarts
  if (liveContainer && echartsGlobal?.getInstanceByDom) {
    const liveCharts = Array.from(liveContainer.querySelectorAll('.umo-node-echarts-body'))
    const parsedCharts = Array.from(doc.body.querySelectorAll('[data-type="echarts"], .umo-node-echarts-body'))
    liveCharts.forEach((liveEl, idx) => {
      const target = parsedCharts[idx]
      if (!target) return
      const inst = echartsGlobal.getInstanceByDom?.(liveEl)
      if (!inst) return
      try {
        const dataUrl = inst.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' })
        const img = doc.createElement('img')
        img.setAttribute('src', dataUrl)
        img.setAttribute('style', 'max-width: 100%; height: auto;')
        target.replaceWith(img)
      } catch {
        // leave fallback content
      }
    })
  }

  // 3. Rasterize live Mermaid / Flowchart SVGs into inline PNG images
  if (liveContainer) {
    const liveDiagramNodes = Array.from(
      liveContainer.querySelectorAll('.umo-node-diagrams svg, .umo-node-mermaid svg, .umo-node-flowchart svg')
    )
    const parsedDiagramNodes = Array.from(
      doc.body.querySelectorAll('[data-type="mermaid"], [data-type="flowchart"], .umo-node-mermaid, .umo-node-flowchart')
    )
    for (let i = 0; i < Math.min(liveDiagramNodes.length, parsedDiagramNodes.length); i++) {
      const svg = liveDiagramNodes[i]
      if (!(svg instanceof SVGSVGElement)) continue
      const png = await svgElementToPngDataUrl(svg)
      if (!png) continue
      const img = doc.createElement('img')
      img.setAttribute('src', png)
      img.setAttribute('style', 'max-width: 100%; height: auto;')
      parsedDiagramNodes[i].replaceWith(img)
    }
  }

  // 4. Convert Umo task lists into html-to-docx checklist attributes
  for (const ul of Array.from(doc.body.querySelectorAll('ul[data-type="taskList"], ul.umo-task-list'))) {
    ul.setAttribute('data-checklist', 'true')
    for (const li of Array.from(ul.querySelectorAll(':scope > li'))) {
      const checked =
        li.getAttribute('data-checked') === 'true' ||
        Boolean(li.querySelector('input[type="checkbox"]:checked'))
      li.setAttribute('data-checked', checked ? 'true' : 'false')
      li.querySelectorAll('label > input[type="checkbox"]').forEach((cb) => cb.remove())
    }
  }

  // 5. Flatten callout blocks into crisp single-cell shaded tables
  for (const callout of Array.from(doc.body.querySelectorAll('[data-type="callout"], .umo-node-callout'))) {
    const table = doc.createElement('table')
    table.setAttribute('style', 'width: 100%; border-collapse: collapse; margin: 8px 0;')
    const tr = doc.createElement('tr')
    const td = doc.createElement('td')
    td.setAttribute(
      'style',
      'background-color: #f4f6f9; border-left: 4px solid #3b82f6; padding: 10px 14px;'
    )
    td.innerHTML = callout.innerHTML
    tr.appendChild(td)
    table.appendChild(tr)
    callout.replaceWith(table)
  }

  // 6. Strict offline image sanitization: keep data: URIs only; strip remote http(s) URLs
  for (const img of Array.from(doc.body.querySelectorAll('img'))) {
    const src = (img.getAttribute('src') || '').trim()
    if (!src || src.startsWith('data:')) continue
    const alt = img.getAttribute('alt') || 'External image'
    const fallback = doc.createElement('span')
    fallback.textContent = `[${alt}]`
    img.replaceWith(fallback)
  }

  // Remove empty/interactive UI chrome wrappers if any leaked into getHTML()
  for (const el of Array.from(doc.body.querySelectorAll('script, style, iframe, button'))) {
    el.remove()
  }

  return doc.body.innerHTML || '<p></p>'
}

export async function exportDocxBuffer(
  rawHtml: string,
  page: UmoPageSnapshot | null | undefined,
  opts?: { title?: string; liveContainer?: Element | null }
): Promise<ArrayBuffer> {
  const normalized = await normalizeHtmlForDocx(rawHtml, opts?.liveContainer)

  const orientation: 'portrait' | 'landscape' =
    page?.orientation === 'landscape' ? 'landscape' : 'portrait'

  const widthCm = page?.size?.width ?? 21.0
  const heightCm = page?.size?.height ?? 29.7
  const margins = {
    top: cmToTwips(page?.margin?.top ?? 2.54),
    right: cmToTwips(page?.margin?.right ?? 3.18),
    bottom: cmToTwips(page?.margin?.bottom ?? 2.54),
    left: cmToTwips(page?.margin?.left ?? 3.18),
  }

  const out = await HTMLtoDOCX(normalized, null, {
    title: opts?.title || 'Document',
    orientation,
    pageSize: {
      width: cmToTwips(widthCm),
      height: cmToTwips(heightCm),
    },
    margins,
    browserLayout: true,
    table: { row: { cantSplit: true } },
  })

  if (out instanceof Blob) {
    return await out.arrayBuffer()
  }
  if (out instanceof ArrayBuffer) {
    return out
  }
  if (out instanceof Uint8Array) {
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer
  }
  throw new Error('Unexpected DOCX output type from @turbodocx/html-to-docx')
}

export function exportMarkdownBuffer(rawHtml: string): ArrayBuffer {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
  })
  service.use(gfm)
  service.addRule('umoPageBreak', {
    filter: (node) =>
      node.nodeName === 'DIV' &&
      ((node as HTMLElement).classList.contains('umo-page-break') ||
        (node as HTMLElement).getAttribute('data-type') === 'page-break'),
    replacement: () => '\n\n---\n\n',
  })

  const md = service.turndown(rawHtml || '')
  const bytes = new TextEncoder().encode(md.endsWith('\n') ? md : `${md}\n`)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

/**
 * CSP-compliant Print / Save-as-PDF helper (ZERO inline `<script>` inside `srcdoc`,
 * keeping loopback `script-src 'self'` strictly satisfied!).
 */
export function printDocumentCspSafe(
  liveContainer: Element | null,
  page: UmoPageSnapshot | null | undefined,
  title: string
): void {
  const pageContent = liveContainer?.querySelector('.umo-page-content')
  if (!pageContent) {
    window.print()
    return
  }

  const clone = pageContent.cloneNode(true) as HTMLElement

  // Rasterize live ECharts instances onto static PNGs inside the clone
  const echartsGlobal = (window as unknown as { echarts?: EChartsGlobal }).echarts
  if (echartsGlobal?.getInstanceByDom) {
    const liveCharts = Array.from(pageContent.querySelectorAll('.umo-node-echarts-body'))
    const cloneCharts = Array.from(clone.querySelectorAll('.umo-node-echarts-body'))
    liveCharts.forEach((liveEl, idx) => {
      const target = cloneCharts[idx]
      const inst = echartsGlobal.getInstanceByDom?.(liveEl)
      if (!target || !inst) return
      try {
        const img = document.createElement('img')
        img.src = inst.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' })
        img.style.width = '100%'
        target.replaceWith(img)
      } catch {
        // ignore chart rasterization error
      }
    })
  }

  const styles = Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))
    .map((el) => el.outerHTML)
    .join('\n')

  const orientation = page?.orientation === 'landscape' ? 'landscape' : 'portrait'
  const w = page?.size?.width ?? 21.0
  const h = page?.size?.height ?? 29.7
  const pageW = orientation === 'portrait' ? w : h
  const pageH = orientation === 'portrait' ? h : w
  const mTop = page?.margin?.top ?? 2.54
  const mBottom = page?.margin?.bottom ?? 2.54
  const bg = page?.background ?? '#ffffff'

  const safeTitle = title.replace(/[<>&"]/g, (ch) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch] || ch
  )

  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.style.visibility = 'hidden'
  iframe.setAttribute('aria-hidden', 'true')

  const cleanup = () => {
    try {
      iframe.remove()
    } catch {
      // already detached
    }
  }

  iframe.onload = () => {
    const win = iframe.contentWindow
    if (!win) {
      cleanup()
      return
    }
    const timer = window.setTimeout(cleanup, 60_000)
    win.addEventListener(
      'afterprint',
      () => {
        window.clearTimeout(timer)
        cleanup()
      },
      { once: true }
    )
    requestAnimationFrame(() => {
      win.focus()
      win.print()
    })
  }

  iframe.srcdoc = `<!DOCTYPE html>
<html lang="en" theme-mode="light">
<head>
  <meta charset="UTF-8" />
  <title>${safeTitle}</title>
  ${styles}
  <style>
    html, body { margin: 0; padding: 0; background: ${bg}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .umo-page-content { transform: none !important; overflow: visible !important; }
    @page { size: ${pageW}cm ${pageH}cm; margin: ${mTop}cm 0 ${mBottom}cm 0; }
  </style>
</head>
<body class="is-print">
  <div class="umo-editor-container">
    <div class="tiptap umo-editor">${clone.outerHTML}</div>
  </div>
</body>
</html>`

  document.body.appendChild(iframe)
}
