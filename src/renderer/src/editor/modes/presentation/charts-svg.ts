// Pure vector SVG generator for Presentation & Slide Studio shapes, lines/arrows,
// and 5 chart kinds (Column, Bar, Line, Pie, Doughnut).
// Zero DOM requirement — produces crisp SVG strings for live stage, rail thumbnails,
// fullscreen Presenter mode, SVG/PNG/PDF exports, and Node 24 tests.

import type { ChartElement, ShapeElement, StrokeDash } from './model.ts'
import { escAttr, escXml } from './xml.ts'

export function dashArrayFor(dash: StrokeDash, strokeWidth: number): string {
  const sw = Math.max(1, strokeWidth)
  if (dash === 'dashed') return `${sw * 3.5} ${sw * 2.2}`
  if (dash === 'dotted') return `${sw * 0.9} ${sw * 2}`
  return ''
}

function colorWithAlpha(color: string, opacity = 1): { color: string; opacity: number } {
  if (!color || color === 'transparent' || color === 'none') {
    return { color: 'none', opacity: 0 }
  }
  return { color, opacity: Math.max(0, Math.min(1, opacity)) }
}

/**
 * Generates an inline `<svg>` string rendering any of the 10 vector `ShapeKind`s
 * (plus arbitrary imported `customSvgPath` geometries and line/arrow connectors).
 */
export function renderShapeSvgMarkup(el: ShapeElement): string {
  const w = Math.max(2, el.width)
  const h = Math.max(2, el.height)
  const sw = Math.max(0, el.strokeWidth)
  const pad = sw / 2
  const iw = Math.max(1, w - sw)
  const ih = Math.max(1, h - sw)

  const fillInfo = colorWithAlpha(el.fill, el.fillOpacity)
  const strokeColor = sw > 0 && el.strokeColor && el.strokeColor !== 'transparent' ? el.strokeColor : 'none'
  const dash = dashArrayFor(el.strokeDash, sw)
  const dashAttr = dash ? ` stroke-dasharray="${escAttr(dash)}"` : ''
  const commonAttrs =
    `fill="${escAttr(fillInfo.color)}"` +
    (fillInfo.opacity < 1 && fillInfo.color !== 'none' ? ` fill-opacity="${fillInfo.opacity.toFixed(3)}"` : '') +
    ` stroke="${escAttr(strokeColor)}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"${dashAttr}`

  // Line / Arrow Connector
  if (el.shapeKind === 'line') {
    const lineSw = Math.max(1.5, sw || 2)
    const lineColor =
      el.strokeColor && el.strokeColor !== 'transparent' ? el.strokeColor : '#0D9488'
    const lineDash = dashArrayFor(el.strokeDash, lineSw)
    const lineDashAttr = lineDash ? ` stroke-dasharray="${escAttr(lineDash)}"` : ''
    const cy = h / 2
    const headSize = Math.min(Math.max(8, lineSw * 3.8), w * 0.35)
    const startCap = el.lineStartCap ?? 'none'
    const endCap = el.lineEndCap ?? 'none'
    const x1 = startCap === 'arrow' ? headSize * 0.75 : startCap === 'dot' ? lineSw * 2 : lineSw
    const x2 = endCap === 'arrow' ? Math.max(x1, w - headSize * 0.75) : endCap === 'dot' ? Math.max(x1, w - lineSw * 2) : Math.max(x1, w - lineSw)

    const parts: string[] = [
      `<line x1="${x1.toFixed(2)}" y1="${cy.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${cy.toFixed(2)}" stroke="${escAttr(lineColor)}" stroke-width="${lineSw}" stroke-linecap="round"${lineDashAttr}/>`
    ]
    if (startCap === 'arrow') {
      const p1 = `${(headSize).toFixed(2)},${(cy - headSize * 0.55).toFixed(2)}`
      const p2 = `${(lineSw * 0.5).toFixed(2)},${cy.toFixed(2)}`
      const p3 = `${(headSize).toFixed(2)},${(cy + headSize * 0.55).toFixed(2)}`
      parts.push(`<polygon points="${p1} ${p2} ${p3}" fill="${escAttr(lineColor)}"/>`)
    } else if (startCap === 'dot') {
      parts.push(`<circle cx="${(lineSw * 2).toFixed(2)}" cy="${cy.toFixed(2)}" r="${(lineSw * 1.6).toFixed(2)}" fill="${escAttr(lineColor)}"/>`)
    }
    if (endCap === 'arrow') {
      const p1 = `${(w - headSize).toFixed(2)},${(cy - headSize * 0.55).toFixed(2)}`
      const p2 = `${(w - lineSw * 0.5).toFixed(2)},${cy.toFixed(2)}`
      const p3 = `${(w - headSize).toFixed(2)},${(cy + headSize * 0.55).toFixed(2)}`
      parts.push(`<polygon points="${p1} ${p2} ${p3}" fill="${escAttr(lineColor)}"/>`)
    } else if (endCap === 'dot') {
      parts.push(`<circle cx="${(w - lineSw * 2).toFixed(2)}" cy="${cy.toFixed(2)}" r="${(lineSw * 1.6).toFixed(2)}" fill="${escAttr(lineColor)}"/>`)
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="100%" stroke="none" overflow="visible">${parts.join('')}</svg>`
  }

  // Imported custom SVG path from OOXML
  if (el.customSvgPath && el.customViewBox && el.customViewBox.width > 0 && el.customViewBox.height > 0) {
    const vb = el.customViewBox
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.x} ${vb.y} ${vb.width} ${vb.height}" preserveAspectRatio="none" width="100%" height="100%"><path d="${escAttr(el.customSvgPath)}" vector-effect="non-scaling-stroke" ${commonAttrs}/></svg>`
  }

  let body = ''
  switch (el.shapeKind) {
    case 'rect': {
      const r = Math.max(0, Math.min(el.cornerRadius || 0, Math.min(iw, ih) / 2))
      body = `<rect x="${pad}" y="${pad}" width="${iw}" height="${ih}" rx="${r}" ry="${r}" ${commonAttrs}/>`
      break
    }
    case 'roundRect': {
      const r = Math.max(2, Math.min(el.cornerRadius || 12, Math.min(iw, ih) / 2))
      body = `<rect x="${pad}" y="${pad}" width="${iw}" height="${ih}" rx="${r}" ry="${r}" ${commonAttrs}/>`
      break
    }
    case 'pill': {
      const r = Math.min(iw, ih) / 2
      body = `<rect x="${pad}" y="${pad}" width="${iw}" height="${ih}" rx="${r}" ry="${r}" ${commonAttrs}/>`
      break
    }
    case 'ellipse': {
      body = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${iw / 2}" ry="${ih / 2}" ${commonAttrs}/>`
      break
    }
    case 'triangle': {
      const pts = `${(w / 2).toFixed(2)},${pad.toFixed(2)} ${(w - pad).toFixed(2)},${(h - pad).toFixed(2)} ${pad.toFixed(2)},${(h - pad).toFixed(2)}`
      body = `<polygon points="${pts}" ${commonAttrs}/>`
      break
    }
    case 'diamond': {
      const pts = `${(w / 2).toFixed(2)},${pad.toFixed(2)} ${(w - pad).toFixed(2)},${(h / 2).toFixed(2)} ${(w / 2).toFixed(2)},${(h - pad).toFixed(2)} ${pad.toFixed(2)},${(h / 2).toFixed(2)}`
      body = `<polygon points="${pts}" ${commonAttrs}/>`
      break
    }
    case 'callout': {
      const tailH = Math.min(20, ih * 0.22)
      const boxH = Math.max(12, ih - tailH)
      const r = Math.min(el.cornerRadius || 10, boxH / 2, iw / 2)
      const x0 = pad
      const y0 = pad
      const x1 = pad + iw
      const y1 = pad + boxH
      const tx0 = pad + iw * 0.22
      const txTip = pad + iw * 0.16
      const tx1 = pad + iw * 0.36
      const d = [
        `M ${x0 + r} ${y0}`,
        `H ${x1 - r}`,
        `Q ${x1} ${y0} ${x1} ${y0 + r}`,
        `V ${y1 - r}`,
        `Q ${x1} ${y1} ${x1 - r} ${y1}`,
        `H ${tx1}`,
        `L ${txTip} ${pad + ih}`,
        `L ${tx0} ${y1}`,
        `H ${x0 + r}`,
        `Q ${x0} ${y1} ${x0} ${y1 - r}`,
        `V ${y0 + r}`,
        `Q ${x0} ${y0} ${x0 + r} ${y0}`,
        'Z'
      ].join(' ')
      body = `<path d="${d}" ${commonAttrs}/>`
      break
    }
    case 'rightArrow': {
      const headW = Math.min(iw * 0.38, ih * 0.85)
      const shaftTop = pad + ih * 0.26
      const shaftBot = pad + ih * 0.74
      const neckX = pad + iw - headW
      const pts = [
        `${pad},${shaftTop}`,
        `${neckX},${shaftTop}`,
        `${neckX},${pad}`,
        `${pad + iw},${h / 2}`,
        `${neckX},${pad + ih}`,
        `${neckX},${shaftBot}`,
        `${pad},${shaftBot}`
      ]
        .map((p) => p)
        .join(' ')
      body = `<polygon points="${pts}" ${commonAttrs}/>`
      break
    }
    case 'star': {
      const cx = w / 2
      const cy = h / 2
      const outerRx = iw / 2
      const outerRy = ih / 2
      const innerRx = outerRx * 0.4
      const innerRy = outerRy * 0.4
      const pts: string[] = []
      for (let i = 0; i < 10; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI) / 5
        const rx = i % 2 === 0 ? outerRx : innerRx
        const ry = i % 2 === 0 ? outerRy : innerRy
        pts.push(`${(cx + Math.cos(ang) * rx).toFixed(2)},${(cy + Math.sin(ang) * ry).toFixed(2)}`)
      }
      body = `<polygon points="${pts.join(' ')}" ${commonAttrs}/>`
      break
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="100%">${body}</svg>`
}

function niceAxisTicks(maxVal: number, minVal = 0, targetTicks = 4): { min: number; max: number; step: number; ticks: number[] } {
  const hi = Math.max(maxVal, 1)
  const lo = Math.min(minVal, 0)
  const span = hi - lo || 1
  const rawStep = span / targetTicks
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)))
  const norm = rawStep / mag
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  const step = niceNorm * mag
  const niceMin = Math.floor(lo / step) * step
  const niceMax = Math.ceil(hi / step) * step
  const ticks: number[] = []
  for (let v = niceMin; v <= niceMax + step * 0.001; v += step) {
    ticks.push(Math.round(v * 1000) / 1000)
  }
  return { min: niceMin, max: niceMax, step, ticks }
}

function formatAxisNumber(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (Number.isInteger(n)) return String(n)
  return n.toFixed(1)
}

function describePieArc(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number
): string {
  // Handle full circle slice cleanly
  const span = Math.min(Math.PI * 2 - 0.0005, Math.max(0.0005, endAngle - startAngle))
  const eAng = startAngle + span
  const largeArc = span > Math.PI ? 1 : 0

  const x0 = cx + outerR * Math.cos(startAngle)
  const y0 = cy + outerR * Math.sin(startAngle)
  const x1 = cx + outerR * Math.cos(eAng)
  const y1 = cy + outerR * Math.sin(eAng)

  if (innerR <= 0.5) {
    return [
      `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
      `L ${x0.toFixed(2)} ${y0.toFixed(2)}`,
      `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`,
      'Z'
    ].join(' ')
  }

  const ix1 = cx + innerR * Math.cos(eAng)
  const iy1 = cy + innerR * Math.sin(eAng)
  const ix0 = cx + innerR * Math.cos(startAngle)
  const iy0 = cy + innerR * Math.sin(startAngle)
  return [
    `M ${x0.toFixed(2)} ${y0.toFixed(2)}`,
    `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`,
    `L ${ix1.toFixed(2)} ${iy1.toFixed(2)}`,
    `A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${ix0.toFixed(2)} ${iy0.toFixed(2)}`,
    'Z'
  ].join(' ')
}

/**
 * Generates a sharp, self-contained vector `<svg>` string for any `ChartElement`
 * (`column`, `bar`, `line`, `pie`, `doughnut`).
 */
export function renderChartSvgMarkup(chart: ChartElement): string {
  const w = Math.max(120, chart.width)
  const h = Math.max(90, chart.height)
  const bg = chart.backgroundColor || 'transparent'
  const border = chart.borderColor || 'transparent'
  const ink = chart.textColor || '#0F172A'
  const palette =
    chart.palette && chart.palette.length > 0
      ? chart.palette
      : ['#0D9488', '#2563EB', '#D97706', '#E11D48', '#475569', '#059669']

  const parts: string[] = []
  if (bg && bg !== 'transparent') {
    parts.push(
      `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="10" ry="10" fill="${escAttr(bg)}" stroke="${escAttr(border !== 'transparent' ? border : 'none')}" stroke-width="1"/>`
    )
  }

  const fontAttr = `font-family="'Segoe UI Variable','Segoe UI',system-ui,sans-serif"`
  const titleH = chart.title.trim() ? 32 : 10
  if (chart.title.trim()) {
    parts.push(
      `<text x="18" y="24" ${fontAttr} font-size="14" font-weight="600" fill="${escAttr(ink)}">${escXml(chart.title)}</text>`
    )
  }

  const legendH = chart.showLegend ? 26 : 6
  const categories = chart.categories.length > 0 ? chart.categories : ['1']
  const series = chart.series.length > 0 ? chart.series : [{ name: 'Series 1', values: [0] }]

  // Pie & Doughnut Charts
  if (chart.chartKind === 'pie' || chart.chartKind === 'doughnut') {
    const firstSeries = series[0]
    const values = categories.map((_, idx) => Math.max(0, Number(firstSeries.values[idx]) || 0))
    const total = values.reduce((a, b) => a + b, 0) || 1
    const plotTop = titleH + 6
    const plotBottom = h - 12
    const plotH = Math.max(40, plotBottom - plotTop)
    const legendW = chart.showLegend ? Math.min(150, w * 0.36) : 0
    const plotW = Math.max(50, w - legendW - 24)
    const cx = 14 + plotW / 2
    const cy = plotTop + plotH / 2
    const outerR = Math.max(18, Math.min(plotW, plotH) * 0.42)
    const innerR = chart.chartKind === 'doughnut' ? outerR * 0.56 : 0

    let curAngle = -Math.PI / 2
    categories.forEach((_cat, idx) => {
      const val = values[idx]
      const frac = val / total
      const span = frac * Math.PI * 2
      const color = palette[idx % palette.length]
      if (val > 0 || values.every((v) => v === 0)) {
        const effSpan = values.every((v) => v === 0) ? (Math.PI * 2) / categories.length : span
        const d = describePieArc(cx, cy, outerR, innerR, curAngle, curAngle + effSpan)
        parts.push(
          `<path d="${d}" fill="${escAttr(color)}" stroke="${escAttr(bg !== 'transparent' ? bg : '#FFFFFF')}" stroke-width="1.5"/>`
        )
        if (chart.showValues && frac >= 0.06) {
          const midAng = curAngle + effSpan / 2
          const labelR = innerR > 0 ? (outerR + innerR) / 2 : outerR * 0.66
          const lx = cx + Math.cos(midAng) * labelR
          const ly = cy + Math.sin(midAng) * labelR
          parts.push(
            `<text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle" ${fontAttr} font-size="10.5" font-weight="600" fill="#FFFFFF">${Math.round(frac * 100)}%</text>`
          )
        }
        curAngle += effSpan
      }
    })

    if (chart.chartKind === 'doughnut') {
      const sumStr = formatAxisNumber(values.reduce((a, b) => a + b, 0))
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${(cy + 5).toFixed(1)}" text-anchor="middle" ${fontAttr} font-size="15" font-weight="700" fill="${escAttr(ink)}">${escXml(sumStr)}</text>`
      )
    }

    if (chart.showLegend) {
      const lx = w - legendW
      const rowH = 19
      const startY = Math.max(plotTop + 10, cy - (categories.length * rowH) / 2 + 8)
      categories.forEach((cat, idx) => {
        const y = startY + idx * rowH
        if (y > h - 8) return
        const color = palette[idx % palette.length]
        const pct = Math.round(((values[idx] || 0) / total) * 100)
        parts.push(
          `<rect x="${lx.toFixed(1)}" y="${(y - 8).toFixed(1)}" width="9" height="9" rx="2.5" fill="${escAttr(color)}"/>`,
          `<text x="${(lx + 14).toFixed(1)}" y="${y.toFixed(1)}" ${fontAttr} font-size="11" fill="${escAttr(ink)}" fill-opacity="0.88">${escXml(cat.slice(0, 14))} (${pct}%)</text>`
        )
      })
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="100%" stroke="none">${parts.join('')}</svg>`
  }

  // Cartesian Charts: Column, Bar, Line
  const allVals = series.flatMap((s) => categories.map((_, i) => Number(s.values[i]) || 0))
  const maxVal = Math.max(0, ...allVals)
  const minVal = Math.min(0, ...allVals)
  const axis = niceAxisTicks(maxVal, minVal, 4)
  const valSpan = axis.max - axis.min || 1

  if (chart.chartKind === 'bar') {
    // Horizontal bar chart
    const leftPad = Math.min(92, Math.max(48, Math.max(...categories.map((c) => c.length)) * 6.5 + 16))
    const rightPad = 24
    const topPad = titleH + 10
    const bottomPad = legendH + 22
    const plotW = Math.max(40, w - leftPad - rightPad)
    const plotH = Math.max(36, h - topPad - bottomPad)

    for (const tick of axis.ticks) {
      const ratio = (tick - axis.min) / valSpan
      const tx = leftPad + ratio * plotW
      if (chart.showGrid) {
        parts.push(
          `<line x1="${tx.toFixed(1)}" y1="${topPad}" x2="${tx.toFixed(1)}" y2="${topPad + plotH}" stroke="${escAttr(ink)}" stroke-opacity="0.12" stroke-width="1"/>`
        )
      }
      parts.push(
        `<text x="${tx.toFixed(1)}" y="${topPad + plotH + 15}" text-anchor="middle" ${fontAttr} font-size="10" fill="${escAttr(ink)}" fill-opacity="0.62">${escXml(formatAxisNumber(tick))}</text>`
      )
    }

    const zeroX = leftPad + ((0 - axis.min) / valSpan) * plotW
    const groupH = plotH / categories.length
    const innerH = groupH * 0.72
    const barH = Math.max(3, innerH / series.length - 2)

    categories.forEach((cat, cIdx) => {
      const gy = topPad + cIdx * groupH
      parts.push(
        `<text x="${(leftPad - 8).toFixed(1)}" y="${(gy + groupH / 2 + 3.5).toFixed(1)}" text-anchor="end" ${fontAttr} font-size="10.5" fill="${escAttr(ink)}" fill-opacity="0.82">${escXml(cat.slice(0, 14))}</text>`
      )
      series.forEach((s, sIdx) => {
        const val = Number(s.values[cIdx]) || 0
        const vx = leftPad + ((val - axis.min) / valSpan) * plotW
        const bx = Math.min(zeroX, vx)
        const bw = Math.max(1.5, Math.abs(vx - zeroX))
        const by = gy + (groupH - innerH) / 2 + sIdx * (barH + 2)
        const color = s.color || palette[sIdx % palette.length]
        parts.push(
          `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${barH.toFixed(1)}" rx="2.5" fill="${escAttr(color)}"/>`
        )
        if (chart.showValues) {
          parts.push(
            `<text x="${(bx + bw + 5).toFixed(1)}" y="${(by + barH * 0.78).toFixed(1)}" ${fontAttr} font-size="9.5" fill="${escAttr(ink)}" fill-opacity="0.78">${escXml(formatAxisNumber(val))}</text>`
          )
        }
      })
    })
  } else {
    // Column & Line charts
    const leftPad = 46
    const rightPad = 18
    const topPad = titleH + 10
    const bottomPad = legendH + 24
    const plotW = Math.max(40, w - leftPad - rightPad)
    const plotH = Math.max(36, h - topPad - bottomPad)

    for (const tick of axis.ticks) {
      const ratio = (tick - axis.min) / valSpan
      const ty = topPad + plotH - ratio * plotH
      if (chart.showGrid) {
        parts.push(
          `<line x1="${leftPad}" y1="${ty.toFixed(1)}" x2="${leftPad + plotW}" y2="${ty.toFixed(1)}" stroke="${escAttr(ink)}" stroke-opacity="${tick === 0 ? '0.26' : '0.11'}" stroke-width="1"/>`
        )
      }
      parts.push(
        `<text x="${leftPad - 8}" y="${(ty + 3.5).toFixed(1)}" text-anchor="end" ${fontAttr} font-size="10" fill="${escAttr(ink)}" fill-opacity="0.62">${escXml(formatAxisNumber(tick))}</text>`
      )
    }

    const zeroY = topPad + plotH - ((0 - axis.min) / valSpan) * plotH
    const groupW = plotW / categories.length

    categories.forEach((cat, cIdx) => {
      const cx = leftPad + cIdx * groupW + groupW / 2
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${topPad + plotH + 16}" text-anchor="middle" ${fontAttr} font-size="10.5" fill="${escAttr(ink)}" fill-opacity="0.82">${escXml(cat.slice(0, 12))}</text>`
      )
    })

    if (chart.chartKind === 'column') {
      const innerW = groupW * 0.68
      const barW = Math.max(4, innerW / series.length - 2.5)
      categories.forEach((_, cIdx) => {
        const gx = leftPad + cIdx * groupW + (groupW - innerW) / 2
        series.forEach((s, sIdx) => {
          const val = Number(s.values[cIdx]) || 0
          const vy = topPad + plotH - ((val - axis.min) / valSpan) * plotH
          const by = Math.min(zeroY, vy)
          const bh = Math.max(1.5, Math.abs(zeroY - vy))
          const bx = gx + sIdx * (barW + 2.5)
          const color = s.color || palette[sIdx % palette.length]
          parts.push(
            `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${escAttr(color)}"/>`
          )
          if (chart.showValues) {
            parts.push(
              `<text x="${(bx + barW / 2).toFixed(1)}" y="${(by - 4).toFixed(1)}" text-anchor="middle" ${fontAttr} font-size="9.5" fill="${escAttr(ink)}" fill-opacity="0.78">${escXml(formatAxisNumber(val))}</text>`
            )
          }
        })
      })
    } else {
      // Line chart
      series.forEach((s, sIdx) => {
        const color = s.color || palette[sIdx % palette.length]
        const pts: { x: number; y: number; val: number }[] = categories.map((_, cIdx) => {
          const val = Number(s.values[cIdx]) || 0
          const x =
            categories.length === 1
              ? leftPad + plotW / 2
              : leftPad + groupW / 2 + cIdx * groupW
          const y = topPad + plotH - ((val - axis.min) / valSpan) * plotH
          return { x, y, val }
        })
        if (pts.length > 1) {
          const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
          parts.push(
            `<polyline points="${poly}" fill="none" stroke="${escAttr(color)}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`
          )
        }
        for (const p of pts) {
          parts.push(
            `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.8" fill="${escAttr(bg !== 'transparent' ? bg : '#FFFFFF')}" stroke="${escAttr(color)}" stroke-width="2.2"/>`
          )
          if (chart.showValues) {
            parts.push(
              `<text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" ${fontAttr} font-size="9.5" fill="${escAttr(ink)}" fill-opacity="0.8">${escXml(formatAxisNumber(p.val))}</text>`
            )
          }
        }
      })
    }
  }

  // Legend row along bottom for Cartesian charts
  if (chart.showLegend) {
    const itemGap = 16
    const items = series.map((s, idx) => ({
      name: s.name || `Series ${idx + 1}`,
      color: s.color || palette[idx % palette.length]
    }))
    const approxTotalW = items.reduce((acc, it) => acc + it.name.length * 6.4 + 18, 0) + (items.length - 1) * itemGap
    let curX = Math.max(16, (w - approxTotalW) / 2)
    const ly = h - 10
    for (const it of items) {
      parts.push(
        `<rect x="${curX.toFixed(1)}" y="${(ly - 8).toFixed(1)}" width="9" height="9" rx="2.5" fill="${escAttr(it.color)}"/>`,
        `<text x="${(curX + 13).toFixed(1)}" y="${ly.toFixed(1)}" ${fontAttr} font-size="10.5" fill="${escAttr(ink)}" fill-opacity="0.84">${escXml(it.name.slice(0, 18))}</text>`
      )
      curX += it.name.length * 6.4 + 18 + itemGap
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="100%" stroke="none">${parts.join('')}</svg>`
}
