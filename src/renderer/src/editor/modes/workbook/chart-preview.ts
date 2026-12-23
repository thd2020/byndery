// Quick Chart Preview Drawer/Modal — renders crisp, responsive SVG Bar, Line, and Pie charts
// directly from the selected spreadsheet range with zero heavy charting dependencies.

import { h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import { formatCellDisplay, formatMetricNumber } from './format.ts'
import {
  cellKey,
  colIndexToLetter,
  formatRangeA1,
  getEffectiveCellValue,
  getSheetUsedBounds,
  normalizeRange,
  type CellRange,
  type NormalizedRange,
  type SheetData
} from './types.ts'

export type QuickChartKind = 'bar' | 'line' | 'pie'

export interface ExtractedChartSeries {
  name: string
  color: string
  values: number[]
}

export interface ExtractedChartDataset {
  rangeLabel: string
  categories: string[]
  series: ExtractedChartSeries[]
}

const CHART_PALETTE = [
  '#1D9470',
  '#3B82F6',
  '#E69F24',
  '#8B5CF6',
  '#EC4899',
  '#06B6D4',
  '#F97316',
  '#10B981'
]

export function extractChartDataset(sheet: SheetData, rawRange: CellRange): ExtractedChartDataset {
  let norm: NormalizedRange = normalizeRange(rawRange)
  const { maxRow, maxCol } = getSheetUsedBounds(sheet)

  // If only 1 cell is selected, expand to the sheet's used data block (capped to 60 rows x 10 cols)
  if (norm.startRow === norm.endRow && norm.startCol === norm.endCol && maxRow >= 0 && maxCol >= 0) {
    norm = {
      startRow: 0,
      startCol: 0,
      endRow: Math.min(maxRow, 60),
      endCol: Math.min(maxCol, 9)
    }
  } else {
    norm = {
      startRow: norm.startRow,
      startCol: norm.startCol,
      endRow: Math.min(norm.endRow, norm.startRow + 80),
      endCol: Math.min(norm.endCol, norm.startCol + 12)
    }
  }

  const rowCount = norm.endRow - norm.startRow + 1
  const colCount = norm.endCol - norm.startCol + 1
  const rangeLabel = `${sheet.name}!${formatRangeA1(norm)}`

  if (rowCount === 1 && colCount >= 1) {
    const categories: string[] = []
    const values: number[] = []
    for (let c = norm.startCol; c <= norm.endCol; c++) {
      const cell = sheet.cells.get(cellKey(norm.startRow, c))
      const eff = getEffectiveCellValue(cell)
      if (typeof eff === 'number' && Number.isFinite(eff)) {
        categories.push(colIndexToLetter(c))
        values.push(eff)
      }
    }
    return {
      rangeLabel,
      categories,
      series: values.length ? [{ name: `Row ${norm.startRow + 1}`, color: CHART_PALETTE[0], values }] : []
    }
  }

  // Inspect whether first row is headers and whether first col is category labels
  let firstRowTextCount = 0
  let secondRowNumCount = 0
  for (let c = norm.startCol; c <= norm.endCol; c++) {
    const topVal = getEffectiveCellValue(sheet.cells.get(cellKey(norm.startRow, c)))
    const nextVal = getEffectiveCellValue(sheet.cells.get(cellKey(norm.startRow + 1, c)))
    if (typeof topVal === 'string' && topVal.trim() !== '') firstRowTextCount++
    if (typeof nextVal === 'number') secondRowNumCount++
  }
  const hasHeaderRow = rowCount >= 2 && firstRowTextCount >= 1 && secondRowNumCount >= 1

  const dataStartRow = hasHeaderRow ? norm.startRow + 1 : norm.startRow
  let firstColNonNumeric = 0
  let dataRowsChecked = 0
  for (let r = dataStartRow; r <= norm.endRow; r++) {
    const cell = sheet.cells.get(cellKey(r, norm.startCol))
    const val = getEffectiveCellValue(cell)
    if (val !== null && val !== '') {
      dataRowsChecked++
      if (typeof val !== 'number' || cell?.isDate) firstColNonNumeric++
    }
  }
  const hasCategoryCol = colCount >= 2 && dataRowsChecked > 0 && firstColNonNumeric >= Math.ceil(dataRowsChecked * 0.5)
  const seriesStartCol = hasCategoryCol ? norm.startCol + 1 : norm.startCol

  const categories: string[] = []
  for (let r = dataStartRow; r <= norm.endRow; r++) {
    if (hasCategoryCol) {
      const disp = formatCellDisplay(sheet.cells.get(cellKey(r, norm.startCol))).trim()
      categories.push(disp || `Row ${r + 1}`)
    } else {
      categories.push(`R${r + 1}`)
    }
  }

  const series: ExtractedChartSeries[] = []
  for (let c = seriesStartCol; c <= norm.endCol && series.length < 8; c++) {
    const values: number[] = []
    let hasAnyNumber = false
    for (let r = dataStartRow; r <= norm.endRow; r++) {
      const cell = sheet.cells.get(cellKey(r, c))
      const val = getEffectiveCellValue(cell)
      if (typeof val === 'number' && Number.isFinite(val) && !cell?.isDate) {
        values.push(val)
        hasAnyNumber = true
      } else {
        values.push(0)
      }
    }
    if (hasAnyNumber) {
      const hdr = hasHeaderRow
        ? formatCellDisplay(sheet.cells.get(cellKey(norm.startRow, c))).trim()
        : ''
      series.push({
        name: hdr || `Col ${colIndexToLetter(c)}`,
        color: CHART_PALETTE[series.length % CHART_PALETTE.length],
        values
      })
    }
  }

  return { rangeLabel, categories, series }
}

function escapeSvgText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderChartSvgMarkup(
  dataset: ExtractedChartDataset,
  kind: QuickChartKind,
  dark: boolean
): string {
  const W = 640
  const H = 310
  const fg = dark ? '#EEEEF0' : '#1C1B19'
  const fgMuted = dark ? '#9595A0' : '#65615A'
  const gridColor = dark ? '#2A2A32' : '#E4E0D8'
  const bg = dark ? '#18181C' : '#FFFFFF'

  if (dataset.series.length === 0 || dataset.categories.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" height="100%" stroke="none">
      <rect width="${W}" height="${H}" rx="8" fill="${bg}"/>
      <text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="13">Select a cell range containing numeric values to preview a chart.</text>
    </svg>`
  }

  if (kind === 'pie') {
    const s0 = dataset.series[0]
    const positives = s0.values.map((v, idx) => ({
      label: dataset.categories[idx] ?? `#${idx + 1}`,
      value: Math.max(0, v),
      color: CHART_PALETTE[idx % CHART_PALETTE.length]
    })).filter((d) => d.value > 0)

    const total = positives.reduce((acc, d) => acc + d.value, 0)
    if (total <= 0) {
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" height="100%" stroke="none">
        <rect width="${W}" height="${H}" rx="8" fill="${bg}"/>
        <text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="13">Pie chart requires positive numeric values.</text>
      </svg>`
    }

    const cx = 195
    const cy = 158
    const radius = 104
    let angle = -Math.PI / 2
    const slices: string[] = []

    for (const slice of positives) {
      const sweep = (slice.value / total) * Math.PI * 2
      if (sweep >= Math.PI * 2 - 1e-5) {
        slices.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${slice.color}"><title>${escapeSvgText(slice.label)}: ${formatMetricNumber(slice.value)} (100%)</title></circle>`)
      } else {
        const x1 = cx + radius * Math.cos(angle)
        const y1 = cy + radius * Math.sin(angle)
        const x2 = cx + radius * Math.cos(angle + sweep)
        const y2 = cy + radius * Math.sin(angle + sweep)
        const largeArc = sweep > Math.PI ? 1 : 0
        const pct = ((slice.value / total) * 100).toFixed(1)
        slices.push(
          `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${slice.color}" stroke="${bg}" stroke-width="1.5"><title>${escapeSvgText(slice.label)}: ${formatMetricNumber(slice.value)} (${pct}%)</title></path>`
        )
      }
      angle += sweep
    }
    // Crisp donut inner hole for modern editorial legibility
    slices.push(`<circle cx="${cx}" cy="${cy}" r="46" fill="${bg}"/>`)
    slices.push(
      `<text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="10.5">Total</text>`,
      `<text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="${fg}" font-weight="600" font-family="Segoe UI, system-ui, sans-serif" font-size="13">${escapeSvgText(formatMetricNumber(total))}</text>`
    )

    const legendItems = positives.slice(0, 10).map((item, idx) => {
      const ly = 44 + idx * 24
      const pct = ((item.value / total) * 100).toFixed(1)
      const label = item.label.length > 22 ? `${item.label.slice(0, 21)}…` : item.label
      return `<g transform="translate(348, ${ly})">
        <rect x="0" y="-9" width="10" height="10" rx="2.5" fill="${item.color}"/>
        <text x="16" y="0" fill="${fg}" font-family="Segoe UI, system-ui, sans-serif" font-size="12">${escapeSvgText(label)}</text>
        <text x="262" y="0" text-anchor="end" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="11.5">${escapeSvgText(formatMetricNumber(item.value))} (${pct}%)</text>
      </g>`
    })

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" height="100%" stroke="none">
      <rect width="${W}" height="${H}" rx="8" fill="${bg}"/>
      <text x="20" y="24" fill="${fg}" font-weight="600" font-family="Segoe UI, system-ui, sans-serif" font-size="12.5">${escapeSvgText(s0.name)}</text>
      ${slices.join('\n')}
      ${legendItems.join('\n')}
    </svg>`
  }

  // Bar or Line Cartesian plot
  const padL = 64
  const padR = 22
  const padT = 36
  const padB = 46
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  let minV = 0
  let maxV = 0
  for (const s of dataset.series) {
    for (const v of s.values) {
      if (v < minV) minV = v
      if (v > maxV) maxV = v
    }
  }
  if (minV === maxV) {
    maxV = minV + 10
  }
  const span = maxV - minV
  const niceMax = maxV + span * 0.08
  const niceMin = minV < 0 ? minV - span * 0.05 : 0
  const yRange = niceMax - niceMin || 1
  const yOf = (v: number): number => padT + plotH - ((v - niceMin) / yRange) * plotH
  const zeroY = yOf(0)

  const gridLines: string[] = []
  const ticks = 4
  for (let t = 0; t <= ticks; t++) {
    const val = niceMin + (yRange * t) / ticks
    const y = yOf(val)
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${gridColor}" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="10.5">${escapeSvgText(formatMetricNumber(val))}</text>`
    )
  }

  const catCount = dataset.categories.length
  const groupW = plotW / Math.max(1, catCount)
  const labelStride = Math.max(1, Math.ceil(catCount / 12))
  const xLabels: string[] = []
  for (let i = 0; i < catCount; i += labelStride) {
    const x = padL + i * groupW + groupW / 2
    const rawLbl = dataset.categories[i] ?? ''
    const lbl = rawLbl.length > 12 ? `${rawLbl.slice(0, 11)}…` : rawLbl
    xLabels.push(
      `<text x="${x.toFixed(1)}" y="${H - 16}" text-anchor="middle" fill="${fgMuted}" font-family="Segoe UI, system-ui, sans-serif" font-size="10.5">${escapeSvgText(lbl)}</text>`
    )
  }

  const marks: string[] = []
  if (kind === 'bar') {
    const sCount = dataset.series.length
    const innerW = groupW * 0.72
    const barW = Math.max(2, Math.min(38, innerW / sCount - 2))
    const totalBarsW = barW * sCount + Math.max(0, sCount - 1) * 2

    for (let i = 0; i < catCount; i++) {
      const startX = padL + i * groupW + (groupW - totalBarsW) / 2
      for (let sIdx = 0; sIdx < sCount; sIdx++) {
        const s = dataset.series[sIdx]
        const val = s.values[i] ?? 0
        const yVal = yOf(val)
        const top = Math.min(yVal, zeroY)
        const hBar = Math.max(1.5, Math.abs(zeroY - yVal))
        const bx = startX + sIdx * (barW + 2)
        marks.push(
          `<rect x="${bx.toFixed(2)}" y="${top.toFixed(2)}" width="${barW.toFixed(2)}" height="${hBar.toFixed(2)}" rx="2" fill="${s.color}"><title>${escapeSvgText(s.name)} (${escapeSvgText(dataset.categories[i] ?? '')}): ${formatMetricNumber(val)}</title></rect>`
        )
      }
    }
  } else {
    for (const s of dataset.series) {
      const pts: string[] = []
      const dots: string[] = []
      for (let i = 0; i < catCount; i++) {
        const x = padL + i * groupW + groupW / 2
        const val = s.values[i] ?? 0
        const y = yOf(val)
        pts.push(`${x.toFixed(2)},${y.toFixed(2)}`)
        if (catCount <= 40) {
          dots.push(
            `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="3.2" fill="${s.color}" stroke="${bg}" stroke-width="1.4"><title>${escapeSvgText(s.name)} (${escapeSvgText(dataset.categories[i] ?? '')}): ${formatMetricNumber(val)}</title></circle>`
          )
        }
      }
      if (pts.length > 0) {
        marks.push(
          `<polyline fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${pts.join(' ')}"/>`,
          ...dots
        )
      }
    }
  }

  // Top legend
  let lx = padL
  const legendSvg: string[] = []
  for (const s of dataset.series) {
    const lbl = s.name.length > 18 ? `${s.name.slice(0, 17)}…` : s.name
    legendSvg.push(
      `<g transform="translate(${lx}, 18)">
        <rect x="0" y="-8" width="9" height="9" rx="2" fill="${s.color}"/>
        <text x="13" y="0" fill="${fg}" font-family="Segoe UI, system-ui, sans-serif" font-size="11.5" font-weight="500">${escapeSvgText(lbl)}</text>
      </g>`
    )
    lx += 24 + lbl.length * 6.8
    if (lx > W - 90) break
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" height="100%" stroke="none">
    <rect width="${W}" height="${H}" rx="8" fill="${bg}"/>
    ${legendSvg.join('\n')}
    ${gridLines.join('\n')}
    ${marks.join('\n')}
    ${xLabels.join('\n')}
  </svg>`
}

export class QuickChartDrawer {
  readonly el: HTMLDivElement
  private kind: QuickChartKind = 'bar'
  private readonly titleRangeEl: HTMLSpanElement
  private readonly canvasEl: HTMLDivElement
  private readonly kindBtns = new Map<QuickChartKind, HTMLButtonElement>()
  private lastSvg = ''
  private openState = false
  private readonly onCopySvg: (svg: string) => void
  private readonly onExportSvg: (svg: string) => void

  constructor(opts: {
    onCopySvg: (svg: string) => void
    onExportSvg: (svg: string) => void
    onClose: () => void
  }) {
    this.onCopySvg = opts.onCopySvg
    this.onExportSvg = opts.onExportSvg

    this.el = h('div', 'wb-chart-drawer')
    this.el.hidden = true
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-label', 'Quick Chart Preview')
    this.el.dataset.ownKeys = '1'

    const head = h('div', 'wb-chart-head')
    const left = h('div', 'wb-chart-title-wrap')
    left.append(svgIcon('chart', 'ic-xs'), h('span', 'wb-chart-title', 'Quick Chart'))
    this.titleRangeEl = h('span', 'wb-chart-range-pill', '')
    left.append(this.titleRangeEl)

    const right = h('div', 'wb-chart-controls')
    const seg = h('div', 'wb-seg')
    for (const [k, label] of [
      ['bar', 'Bar'],
      ['line', 'Line'],
      ['pie', 'Pie']
    ] as const) {
      const btn = h('button', `wb-seg-btn${k === this.kind ? ' is-active' : ''}`, label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        this.kind = k
        for (const [id, b] of this.kindBtns) b.classList.toggle('is-active', id === k)
        this.onRefreshNeeded?.()
      })
      this.kindBtns.set(k, btn)
      seg.append(btn)
    }

    const copyBtn = h('button', 'wb-mini-btn')
    copyBtn.type = 'button'
    copyBtn.title = 'Copy SVG markup'
    copyBtn.append(svgIcon('copy', 'ic-xs'), h('span', '', 'Copy SVG'))
    copyBtn.addEventListener('click', () => {
      if (this.lastSvg) this.onCopySvg(this.lastSvg)
    })

    const expBtn = h('button', 'wb-mini-btn')
    expBtn.type = 'button'
    expBtn.title = 'Export SVG file'
    expBtn.append(svgIcon('download', 'ic-xs'), h('span', '', 'Save SVG'))
    expBtn.addEventListener('click', () => {
      if (this.lastSvg) this.onExportSvg(this.lastSvg)
    })

    const closeBtn = h('button', 'wb-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Close chart preview'
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => {
      this.hide()
      opts.onClose()
    })

    right.append(seg, copyBtn, expBtn, closeBtn)
    head.append(left, right)

    this.canvasEl = h('div', 'wb-chart-body')
    this.el.append(head, this.canvasEl)
  }

  onRefreshNeeded: (() => void) | null = null

  get isOpen(): boolean {
    return this.openState
  }

  show(): void {
    this.openState = true
    this.el.hidden = false
  }

  hide(): void {
    this.openState = false
    this.el.hidden = true
  }

  toggle(): boolean {
    if (this.openState) this.hide()
    else this.show()
    return this.openState
  }

  update(sheet: SheetData, range: CellRange, dark: boolean): void {
    if (!this.openState) return
    const ds = extractChartDataset(sheet, range)
    this.titleRangeEl.textContent = ds.rangeLabel
    this.lastSvg = renderChartSvgMarkup(ds, this.kind, dark)
    this.canvasEl.innerHTML = this.lastSvg
  }
}
