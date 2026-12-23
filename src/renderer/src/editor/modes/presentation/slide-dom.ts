// Shared high-precision DOM renderer for SlideModel.
// Powers the interactive vector stage, live mini-thumbnails in the Slides rail,
// and Fullscreen Presenter Mode so every surface stays 100% visually consistent.

import { h } from '../../../bridge'
import { renderChartSvgMarkup, renderShapeSvgMarkup } from './charts-svg'
import type {
  PresentationDeck,
  RichParagraph,
  SlideBackground,
  SlideElement,
  SlideModel,
  VerticalAlign
} from './model'

export interface RenderSlideDomOptions {
  interactive?: boolean
  selectedIds?: ReadonlySet<string>
  editingTextId?: string | null
  editingCell?: { elementId: string; row: number; col: number } | null
}

export function applySlideBackgroundCss(el: HTMLElement, bg: SlideBackground): void {
  el.style.backgroundImage = ''
  el.style.backgroundColor = '#FFFFFF'
  el.style.backgroundSize = ''
  el.style.backgroundPosition = ''

  if (bg.kind === 'solid') {
    el.style.backgroundColor = bg.color || '#FFFFFF'
  } else if (bg.kind === 'gradient' && bg.stops.length >= 2) {
    const stopsCss = bg.stops
      .map((s) => `${s.color} ${Math.round(Math.max(0, Math.min(1, s.offset)) * 100)}%`)
      .join(', ')
    el.style.backgroundImage = `linear-gradient(${bg.angleDeg}deg, ${stopsCss})`
  } else if (bg.kind === 'image' && bg.dataUrl) {
    const alpha = bg.opacity ?? 1
    if (alpha < 0.999) {
      const overlayAlpha = Math.max(0, Math.min(1, 1 - alpha))
      el.style.backgroundImage = `linear-gradient(rgba(255,255,255,${overlayAlpha.toFixed(3)}), rgba(255,255,255,${overlayAlpha.toFixed(3)})), url("${bg.dataUrl}")`
    } else {
      el.style.backgroundImage = `url("${bg.dataUrl}")`
    }
    el.style.backgroundSize = 'cover'
    el.style.backgroundPosition = 'center'
  }
}

export function buildParagraphsDom(
  container: HTMLElement,
  paragraphs: readonly RichParagraph[],
  vAlign: VerticalAlign,
  padding: number
): void {
  container.classList.add('pres-rich-text')
  container.style.padding = `${padding}px`
  container.style.justifyContent =
    vAlign === 'middle' ? 'center' : vAlign === 'bottom' ? 'flex-end' : 'flex-start'

  let numCounter = 0

  for (const p of paragraphs) {
    const pEl = document.createElement('div')
    pEl.className = 'pres-p'
    pEl.style.textAlign = p.align || 'left'
    pEl.style.lineHeight = String(p.lineHeight || 1.28)
    const lvl = Math.max(0, p.level ?? 0)
    if (lvl > 0) {
      pEl.style.paddingLeft = `${lvl * 20}px`
    }

    if (p.listType === 'bullet') {
      numCounter = 0
      pEl.dataset.list = 'bullet'
      const marker = h('span', 'pres-list-marker', '•')
      const firstRun = p.runs[0]
      if (firstRun) {
        marker.style.fontSize = `${firstRun.fontSize}px`
        marker.style.color = firstRun.color || 'inherit'
      }
      pEl.append(marker)
    } else if (p.listType === 'number') {
      numCounter++
      pEl.dataset.list = 'number'
      const marker = h('span', 'pres-list-marker', `${numCounter}.`)
      const firstRun = p.runs[0]
      if (firstRun) {
        marker.style.fontSize = `${firstRun.fontSize}px`
        marker.style.color = firstRun.color || 'inherit'
      }
      pEl.append(marker)
    } else {
      numCounter = 0
    }

    const contentWrap = h('span', 'pres-p-runs')
    let hasContent = false

    for (const r of p.runs) {
      const span = document.createElement('span')
      span.style.fontSize = `${r.fontSize || 18}px`
      if (r.fontFamily) {
        span.style.fontFamily = `"${r.fontFamily}", var(--font-ui)`
      }
      if (r.bold) span.style.fontWeight = '700'
      if (r.italic) span.style.fontStyle = 'italic'
      const deco = [r.underline ? 'underline' : '', r.strike ? 'line-through' : '']
        .filter(Boolean)
        .join(' ')
      if (deco) span.style.textDecoration = deco
      if (r.color) span.style.color = r.color
      if (r.highlight) {
        span.style.backgroundColor = r.highlight
        span.style.borderRadius = '2px'
        span.style.padding = '0 2px'
      }

      if (r.text) {
        hasContent = true
        const parts = r.text.split('\n')
        parts.forEach((seg, idx) => {
          if (idx > 0) span.append(document.createElement('br'))
          if (seg) span.append(document.createTextNode(seg))
        })
      }
      contentWrap.append(span)
    }

    if (!hasContent) {
      const spacer = document.createElement('span')
      spacer.style.fontSize = `${p.runs[0]?.fontSize ?? 18}px`
      spacer.textContent = '\u200B'
      contentWrap.append(spacer)
    }

    pEl.append(contentWrap)
    container.append(pEl)
  }
}

export function createSlideElementDom(
  el: SlideElement,
  opts: RenderSlideDomOptions & { readOnlyBackdrop?: boolean } = {}
): HTMLElement {
  const wrap = h('div', `pres-el pres-el-${el.type}`)
  wrap.dataset.elId = el.id
  if (el.groupId) wrap.dataset.groupId = el.groupId
  if (opts.readOnlyBackdrop) wrap.classList.add('is-backdrop')
  if (opts.selectedIds?.has(el.id)) wrap.classList.add('is-selected')
  if (opts.editingTextId === el.id) wrap.classList.add('is-editing')

  wrap.style.left = `${el.x}px`
  wrap.style.top = `${el.y}px`
  wrap.style.width = `${el.width}px`
  wrap.style.height = `${el.height}px`
  if (el.rotation) {
    wrap.style.transform = `rotate(${el.rotation}deg)`
  }
  if (el.opacity < 0.999) {
    wrap.style.opacity = String(el.opacity)
  }

  if (el.type === 'text') {
    const box = h('div', 'pres-text-box')
    if (el.fill && el.fill !== 'transparent') {
      box.style.backgroundColor = el.fill
    }
    if (el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent') {
      box.style.border = `${el.strokeWidth}px ${el.strokeDash} ${el.strokeColor}`
    }
    if (el.cornerRadius > 0) {
      box.style.borderRadius = `${el.cornerRadius}px`
    }
    buildParagraphsDom(box, el.paragraphs, el.vAlign, el.padding)
    wrap.append(box)
  } else if (el.type === 'shape') {
    const svgHost = h('div', 'pres-shape-svg')
    svgHost.innerHTML = renderShapeSvgMarkup(el)
    wrap.append(svgHost)

    if (el.shapeKind !== 'line') {
      const hasAnyText =
        opts.editingTextId === el.id ||
        el.paragraphs.some((p) => p.runs.some((r) => r.text.length > 0))
      if (hasAnyText) {
        const labelBox = h('div', 'pres-shape-label')
        buildParagraphsDom(labelBox, el.paragraphs, el.vAlign, el.padding)
        wrap.append(labelBox)
      }
    }
  } else if (el.type === 'image') {
    const imgWrap = h('div', 'pres-image-box')
    if (el.cornerRadius > 0) {
      imgWrap.style.borderRadius = `${el.cornerRadius}px`
    }
    if (el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent') {
      imgWrap.style.border = `${el.strokeWidth}px ${el.strokeDash} ${el.strokeColor}`
    }
    const img = document.createElement('img')
    img.src = el.dataUrl
    img.alt = el.alt || el.mediaName || ''
    img.draggable = false
    img.style.objectFit = el.objectFit || 'contain'
    imgWrap.append(img)
    wrap.append(imgWrap)
  } else if (el.type === 'table') {
    const tbl = document.createElement('table')
    tbl.className = 'pres-table'
    const rowCount = Math.max(1, el.rows.length)
    const colCount = Math.max(1, ...el.rows.map((r) => r.length))
    const colSum = el.colWidths.reduce((a, b) => a + (b || 0), 0)

    const colgroup = document.createElement('colgroup')
    for (let c = 0; c < colCount; c++) {
      const col = document.createElement('col')
      const pct =
        colSum > 0 && el.colWidths[c]
          ? (el.colWidths[c] / colSum) * 100
          : 100 / colCount
      col.style.width = `${pct.toFixed(2)}%`
      colgroup.append(col)
    }
    tbl.append(colgroup)

    const tbody = document.createElement('tbody')
    for (let r = 0; r < rowCount; r++) {
      const tr = document.createElement('tr')
      const isHdr = el.headerRow && r === 0
      const rowBg = isHdr
        ? el.headerFill
        : el.stripedRows && r % 2 === 1
          ? el.stripeFill
          : el.cellFill
      const rowInk = isHdr ? el.headerColor : el.textColor

      for (let c = 0; c < colCount; c++) {
        const cell = el.rows[r]?.[c] ?? { text: '' }
        const td = document.createElement(isHdr ? 'th' : 'td')
        td.dataset.row = String(r)
        td.dataset.col = String(c)
        if (cell.rowSpan && cell.rowSpan > 1) td.rowSpan = cell.rowSpan
        if (cell.colSpan && cell.colSpan > 1) td.colSpan = cell.colSpan
        td.style.backgroundColor = cell.fill || rowBg || '#FFFFFF'
        td.style.color = cell.color || rowInk || '#0F172A'
        td.style.borderColor = el.borderColor || '#CBD5E1'
        td.style.fontSize = `${el.fontSize || 13}px`
        td.style.fontWeight = cell.bold || isHdr ? '600' : '400'
        td.style.textAlign = cell.align || 'left'

        const isEditingThisCell =
          opts.editingCell &&
          opts.editingCell.elementId === el.id &&
          opts.editingCell.row === r &&
          opts.editingCell.col === c
        if (!isEditingThisCell) {
          td.textContent = cell.text ?? ''
        } else {
          td.classList.add('is-editing-cell')
        }
        tr.append(td)
      }
      tbody.append(tr)
    }
    tbl.append(tbody)
    wrap.append(tbl)
  } else if (el.type === 'chart') {
    const chartBox = h('div', 'pres-chart-box')
    chartBox.innerHTML = renderChartSvgMarkup(el)
    wrap.append(chartBox)
  }

  return wrap
}

export function populateSlideSurface(
  surface: HTMLElement,
  slide: SlideModel,
  deck: PresentationDeck,
  opts: RenderSlideDomOptions = {}
): void {
  surface.style.width = `${deck.widthPt}px`
  surface.style.height = `${deck.heightPt}px`
  applySlideBackgroundCss(surface, slide.background)

  const frag = document.createDocumentFragment()
  if (slide.layoutElements) {
    for (const le of slide.layoutElements) {
      frag.append(createSlideElementDom(le, { readOnlyBackdrop: true }))
    }
  }
  for (const el of slide.elements) {
    frag.append(createSlideElementDom(el, opts))
  }
  surface.replaceChildren(frag)
}
