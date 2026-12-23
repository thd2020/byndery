// Sleek Edit Chart Data Popover for Presentation & Slide Studio.
// Provides an editable Categories × Series grid, Chart Type switcher (Column, Bar,
// Line, Pie, Doughnut), curated palette picker, and Legend / Grid / Value toggles
// with instant live vector SVG re-rendering on the slide canvas.

import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import { DECK_THEMES, type ChartElement, type ChartKind } from './model'

export interface ChartDataEditorCallbacks {
  chart: ChartElement
  anchorEl?: HTMLElement | null
  onBeforeFirstChange: () => void
  onChange: () => void
  onClose?: () => void
}

const CHART_KINDS: readonly { id: ChartKind; label: string }[] = [
  { id: 'column', label: 'Column' },
  { id: 'bar', label: 'Bar' },
  { id: 'line', label: 'Line' },
  { id: 'pie', label: 'Pie' },
  { id: 'doughnut', label: 'Doughnut' }
]

export function openChartDataPopover(cb: ChartDataEditorCallbacks): () => void {
  let recordedHistory = false
  let closed = false

  const markWillMutate = (): void => {
    if (!recordedHistory) {
      recordedHistory = true
      cb.onBeforeFirstChange()
    }
  }

  const backdrop = h('div', 'pres-chart-modal-backdrop')
  backdrop.dataset.ownKeys = '1'

  const panel = h('div', 'pres-chart-modal')
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'Edit Chart Data')
  panel.tabIndex = -1

  // Header
  const head = h('div', 'pres-chart-modal-head')
  head.append(h('span', 'pres-chart-modal-title', 'Edit Chart Data'))
  const closeBtn = h('button', 'pres-icon-btn')
  closeBtn.type = 'button'
  closeBtn.title = 'Done (Esc)'
  closeBtn.append(svgIcon('close', 'ic'))
  head.append(closeBtn)

  // Chart Title + Chart Kind row
  const topControls = h('div', 'pres-chart-top-controls')

  const titleField = h('label', 'pres-chart-field')
  titleField.append(h('span', 'pres-chart-lbl', 'Chart title'))
  const titleInput = h('input', 'pres-input')
  titleInput.type = 'text'
  titleInput.placeholder = 'Optional chart title'
  titleInput.value = cb.chart.title
  titleInput.addEventListener('input', () => {
    markWillMutate()
    cb.chart.title = titleInput.value
    cb.onChange()
  })
  titleField.append(titleInput)

  const kindField = h('div', 'pres-chart-field')
  kindField.append(h('span', 'pres-chart-lbl', 'Chart type'))
  const kindSeg = h('div', 'pres-seg')
  for (const ck of CHART_KINDS) {
    const btn = h('button', `pres-seg-btn${cb.chart.chartKind === ck.id ? ' is-active' : ''}`, ck.label)
    btn.type = 'button'
    btn.addEventListener('click', () => {
      markWillMutate()
      cb.chart.chartKind = ck.id
      for (const child of kindSeg.children) child.classList.remove('is-active')
      btn.classList.add('is-active')
      cb.onChange()
    })
    kindSeg.append(btn)
  }
  kindField.append(kindSeg)
  topControls.append(titleField, kindField)

  // Palette & display toggles row
  const styleRow = h('div', 'pres-chart-style-row')
  const paletteGroup = h('div', 'pres-chart-palettes')
  paletteGroup.append(h('span', 'pres-chart-lbl', 'Palette'))
  const swatchesRow = h('div', 'pres-palette-pills')
  for (const t of DECK_THEMES) {
    const pBtn = h('button', 'pres-palette-pill')
    pBtn.type = 'button'
    pBtn.title = t.name
    for (const col of t.chartPalette.slice(0, 4)) {
      const dot = h('span', 'pres-palette-dot')
      dot.style.backgroundColor = col
      pBtn.append(dot)
    }
    pBtn.addEventListener('click', () => {
      markWillMutate()
      cb.chart.palette = [...t.chartPalette]
      for (const s of cb.chart.series) delete s.color
      cb.onChange()
      rebuildGrid()
    })
    swatchesRow.append(pBtn)
  }
  paletteGroup.append(swatchesRow)

  const togglesWrap = h('div', 'pres-chart-toggles')
  const mkCheck = (label: string, checked: boolean, onToggle: (v: boolean) => void): HTMLElement => {
    const lbl = h('label', 'pres-check-lbl')
    const inp = document.createElement('input')
    inp.type = 'checkbox'
    inp.checked = checked
    inp.addEventListener('change', () => {
      markWillMutate()
      onToggle(inp.checked)
      cb.onChange()
    })
    lbl.append(inp, h('span', '', label))
    return lbl
  }
  togglesWrap.append(
    mkCheck('Legend', cb.chart.showLegend, (v) => {
      cb.chart.showLegend = v
    }),
    mkCheck('Grid', cb.chart.showGrid, (v) => {
      cb.chart.showGrid = v
    }),
    mkCheck('Values', cb.chart.showValues, (v) => {
      cb.chart.showValues = v
    })
  )
  styleRow.append(paletteGroup, togglesWrap)

  // Editable Series x Categories Grid
  const gridHost = h('div', 'pres-chart-grid-host')

  const actionsRow = h('div', 'pres-chart-grid-actions')
  const addSeriesBtn = h('button', 'pres-btn', '+ Series')
  addSeriesBtn.type = 'button'
  addSeriesBtn.addEventListener('click', () => {
    markWillMutate()
    const n = cb.chart.series.length + 1
    cb.chart.series.push({
      name: `Series ${n}`,
      values: cb.chart.categories.map(() => 25)
    })
    cb.onChange()
    rebuildGrid()
  })

  const addCatBtn = h('button', 'pres-btn', '+ Category')
  addCatBtn.type = 'button'
  addCatBtn.addEventListener('click', () => {
    markWillMutate()
    const n = cb.chart.categories.length + 1
    cb.chart.categories.push(`Cat ${n}`)
    for (const s of cb.chart.series) s.values.push(30)
    cb.onChange()
    rebuildGrid()
  })

  const doneBtn = h('button', 'pres-btn pres-btn-primary', 'Done')
  doneBtn.type = 'button'
  actionsRow.append(addSeriesBtn, addCatBtn, h('span', 'pres-spacer'), doneBtn)

  function rebuildGrid(): void {
    const tbl = h('table', 'pres-chart-data-table')
    const thead = document.createElement('thead')
    const headTr = document.createElement('tr')
    headTr.append(h('th', 'pres-cd-corner', 'Series \\ Category'))

    cb.chart.categories.forEach((cat, cIdx) => {
      const th = document.createElement('th')
      const cellWrap = h('div', 'pres-cd-cat-head')
      const catInp = h('input', 'pres-cd-input pres-cd-cat-input')
      catInp.type = 'text'
      catInp.value = cat
      catInp.addEventListener('input', () => {
        markWillMutate()
        cb.chart.categories[cIdx] = catInp.value
        cb.onChange()
      })
      cellWrap.append(catInp)

      if (cb.chart.categories.length > 1) {
        const delCat = h('button', 'pres-cd-del', '×')
        delCat.type = 'button'
        delCat.title = 'Remove category'
        delCat.addEventListener('click', () => {
          markWillMutate()
          cb.chart.categories.splice(cIdx, 1)
          for (const s of cb.chart.series) s.values.splice(cIdx, 1)
          cb.onChange()
          rebuildGrid()
        })
        cellWrap.append(delCat)
      }
      th.append(cellWrap)
      headTr.append(th)
    })
    headTr.append(h('th', 'pres-cd-act-col', ''))
    thead.append(headTr)

    const tbody = document.createElement('tbody')
    cb.chart.series.forEach((ser, sIdx) => {
      const tr = document.createElement('tr')
      const nameTd = document.createElement('td')
      const nameWrap = h('div', 'pres-cd-ser-cell')
      const colorInp = document.createElement('input')
      colorInp.type = 'color'
      colorInp.className = 'pres-cd-color'
      const curCol = ser.color || cb.chart.palette[sIdx % cb.chart.palette.length] || '#0D9488'
      colorInp.value = curCol.startsWith('#') && curCol.length === 7 ? curCol : '#0D9488'
      colorInp.addEventListener('input', () => {
        markWillMutate()
        ser.color = colorInp.value
        cb.onChange()
      })

      const nameInp = h('input', 'pres-cd-input')
      nameInp.type = 'text'
      nameInp.value = ser.name
      nameInp.addEventListener('input', () => {
        markWillMutate()
        ser.name = nameInp.value
        cb.onChange()
      })
      nameWrap.append(colorInp, nameInp)
      nameTd.append(nameWrap)
      tr.append(nameTd)

      cb.chart.categories.forEach((_, cIdx) => {
        const valTd = document.createElement('td')
        const valInp = h('input', 'pres-cd-input pres-cd-num')
        valInp.type = 'number'
        valInp.step = 'any'
        valInp.value = String(ser.values[cIdx] ?? 0)
        valInp.addEventListener('input', () => {
          markWillMutate()
          const parsed = Number.parseFloat(valInp.value)
          ser.values[cIdx] = Number.isFinite(parsed) ? parsed : 0
          cb.onChange()
        })
        valTd.append(valInp)
        tr.append(valTd)
      })

      const actTd = document.createElement('td')
      actTd.className = 'pres-cd-act-col'
      if (cb.chart.series.length > 1) {
        const delSer = h('button', 'pres-cd-del', '×')
        delSer.type = 'button'
        delSer.title = 'Remove series'
        delSer.addEventListener('click', () => {
          markWillMutate()
          cb.chart.series.splice(sIdx, 1)
          cb.onChange()
          rebuildGrid()
        })
        actTd.append(delSer)
      }
      tr.append(actTd)
      tbody.append(tr)
    })

    tbl.append(thead, tbody)
    gridHost.replaceChildren(tbl)
  }

  rebuildGrid()

  panel.append(head, topControls, styleRow, gridHost, actionsRow)
  backdrop.append(panel)
  document.body.append(backdrop)

  const close = (): void => {
    if (closed) return
    closed = true
    window.removeEventListener('keydown', onKeyDown, true)
    backdrop.remove()
    cb.onClose?.()
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  }

  closeBtn.addEventListener('click', close)
  doneBtn.addEventListener('click', close)
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })
  window.addEventListener('keydown', onKeyDown, true)

  titleInput.focus({ preventScroll: true })
  return close
}
