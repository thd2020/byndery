// GeoJSON / KML / GPX Vector Map Preview Mode (`.geojson`, `.kml`, `.gpx`).
// Pure-TS parsers + aspect-corrected SVG vector map with pan/zoom, graticule grid,
// Haversine track distance, clickable feature inspection rail, and Raw Source toggle.

import { formatNumber, t } from '../../../../../shared/i18n/index.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import {
  extensionOf,
  type EditorDocument,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes.ts'
import {
  parseGeoData,
  type GeoCoord,
  type GeoFeatureItem,
  type ParsedGeoDataset
} from './format-parsers'

export { parseGeoData, type GeoCoord, type GeoFeatureItem, type ParsedGeoDataset }

export function createGeoPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let viewMode: 'map' | 'raw' = 'map'
  let selectedId: number | null = null
  let zoom = 1
  let panX = 0
  let panY = 0

  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null

  const ext = extensionOf(doc.path)
  const format: 'geojson' | 'kml' | 'gpx' = ext === 'kml' ? 'kml' : ext === 'gpx' ? 'gpx' : 'geojson'
  let dataset = parseGeoData(doc.text ?? '', format)

  function renderToolbar(): void {
    if (!slots) return
    slots.toolbar.replaceChildren()
    const seg = h('div', 'pv-seg')
    const mapBtn = h('button', 'pv-seg-btn')
    mapBtn.type = 'button'
    const vectorMapLabel = t('modes.preview.geo.vectorMap')
    mapBtn.title = vectorMapLabel
    mapBtn.setAttribute('aria-label', vectorMapLabel)
    mapBtn.setAttribute('aria-pressed', String(viewMode === 'map'))
    mapBtn.append(svgIcon('map', 'pv-ic-xs'), h('span', '', t('modes.preview.geo.mapTab')))
    mapBtn.addEventListener('click', () => {
      viewMode = 'map'
      render()
    })
    const rawBtn = h('button', 'pv-seg-btn')
    rawBtn.type = 'button'
    rawBtn.title = t('modes.preview.geo.rawSourceTooltip')
    rawBtn.setAttribute('aria-label', t('modes.preview.geo.rawSourceLabel'))
    rawBtn.setAttribute('aria-pressed', String(viewMode === 'raw'))
    rawBtn.append(svgIcon('code', 'pv-ic-xs'), h('span', '', t('modes.preview.geo.sourceTab')))
    rawBtn.addEventListener('click', () => {
      viewMode = 'raw'
      render()
    })
    seg.append(mapBtn, rawBtn)

    const zoomIn = h('button', 'ed-tb-btn ed-tb-icon')
    zoomIn.type = 'button'
    const zoomInLabel = t('modes.preview.geo.zoomIn')
    zoomIn.title = zoomInLabel
    zoomIn.setAttribute('aria-label', zoomInLabel)
    zoomIn.append(svgIcon('zoomIn', 'ed-tb-ic'))
    zoomIn.addEventListener('click', () => {
      zoom = Math.min(12, zoom * 1.35)
      render()
    })

    const zoomOut = h('button', 'ed-tb-btn ed-tb-icon')
    zoomOut.type = 'button'
    const zoomOutLabel = t('modes.preview.geo.zoomOut')
    zoomOut.title = zoomOutLabel
    zoomOut.setAttribute('aria-label', zoomOutLabel)
    zoomOut.append(svgIcon('zoomOut', 'ed-tb-ic'))
    zoomOut.addEventListener('click', () => {
      zoom = Math.max(0.5, zoom / 1.35)
      render()
    })

    const resetBtn = h('button', 'ed-tb-btn ed-tb-icon')
    resetBtn.type = 'button'
    const fitLabel = t('modes.preview.geo.fitToBounds')
    resetBtn.title = fitLabel
    resetBtn.setAttribute('aria-label', fitLabel)
    resetBtn.append(svgIcon('zoom', 'ed-tb-ic'))
    resetBtn.addEventListener('click', () => {
      zoom = 1
      panX = 0
      panY = 0
      render()
    })

    slots.toolbar.append(seg, zoomIn, zoomOut, resetBtn)
  }

  function renderRail(): void {
    if (!slots) return
    if (viewMode !== 'map' || dataset.features.length === 0) {
      slots.rail.hidden = true
      slots.rail.replaceChildren()
      return
    }
    const rail = h('div', 'pv-rail')
    const head = h('div', 'pv-rail-head')
    head.append(
      h('div', 'pv-rail-title', t('modes.preview.geo.featuresHeading')),
      h('span', 'pv-badge', formatNumber(dataset.features.length))
    )
    const body = h('div', 'pv-rail-body')

    const selected = dataset.features.find((f) => f.id === selectedId) ?? dataset.features[0]
    if (selected) {
      const sec = h('div', 'pv-rail-section')
      sec.append(
        h(
          'div',
          'pv-rail-section-title',
          t('modes.preview.geo.geometryProperties', { type: selected.geometryType })
        )
      )
      const kv = h('div', 'pv-kv-list')
      for (const [k, v] of Object.entries(selected.properties)) {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', String(v ?? 'null')))
        kv.append(r)
      }
      sec.append(kv)
      body.append(sec)
    }

    const listSec = h('div', 'pv-rail-section')
    listSec.append(h('div', 'pv-rail-section-title', t('modes.preview.geo.allFeaturesHeading')))
    for (const f of dataset.features.slice(0, 200)) {
      const btn = h('button', `code-outline-item${f.id === selected?.id ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.append(
        h('span', 'code-outline-kind', f.geometryType === 'Polygon' ? 'PLY' : f.geometryType === 'LineString' ? 'LIN' : 'PT'),
        h('span', 'code-outline-text', f.name)
      )
      btn.addEventListener('click', () => {
        selectedId = f.id
        render()
      })
      listSec.append(btn)
    }
    body.append(listSec)
    rail.append(head, body)
    slots.rail.replaceChildren(rail)
    slots.rail.hidden = false
  }

  function render(): void {
    if (!hostEl || !slots) return
    renderToolbar()
    renderRail()

    const root = h('div', 'pv-root pv-geo-root')
    if (viewMode === 'raw') {
      root.append(h('pre', 'pv-raw-source', doc.text ?? ''))
      hostEl.replaceChildren(root)
      return
    }

    if (dataset.error || !dataset.bounds || dataset.features.length === 0) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('diagram'),
        h(
          'div',
          'pv-center-title',
          dataset.error ? t('modes.preview.geo.parseErrorTitle') : t('modes.preview.geo.noGeometryTitle')
        ),
        h('div', 'pv-center-sub', dataset.error ?? t('modes.preview.geo.noGeometryHint'))
      )
      root.append(box)
      hostEl.replaceChildren(root)
      return
    }

    const { minLon, maxLon, minLat, maxLat } = dataset.bounds
    const midLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180
    const cosLat = Math.max(0.2, Math.cos(midLatRad))
    const rawSpanX = Math.max(0.0005, (maxLon - minLon) * cosLat)
    const rawSpanY = Math.max(0.0005, maxLat - minLat)

    const W = 800
    const H = 560
    const pad = 44
    const scale = Math.min((W - pad * 2) / rawSpanX, (H - pad * 2) / rawSpanY)
    const centerLon = (minLon + maxLon) / 2
    const centerLat = (minLat + maxLat) / 2

    const project = (pt: GeoCoord): [number, number] => {
      const x = W / 2 + (pt[0] - centerLon) * cosLat * scale
      const y = H / 2 - (pt[1] - centerLat) * scale
      return [x, y]
    }

    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'pv-geo-svg')
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)

    const viewportG = document.createElementNS(ns, 'g')
    viewportG.setAttribute(
      'transform',
      `translate(${W / 2 + panX}, ${H / 2 + panY}) scale(${zoom}) translate(${-W / 2}, ${-H / 2})`
    )

    // Subtle graticule grid
    for (let g = 1; g < 6; g++) {
      const gx = (W / 6) * g
      const gy = (H / 6) * g
      const vl = document.createElementNS(ns, 'line')
      vl.setAttribute('x1', String(gx))
      vl.setAttribute('y1', '0')
      vl.setAttribute('x2', String(gx))
      vl.setAttribute('y2', String(H))
      vl.setAttribute('class', 'pv-geo-grid')
      const hl = document.createElementNS(ns, 'line')
      hl.setAttribute('x1', '0')
      hl.setAttribute('y1', String(gy))
      hl.setAttribute('x2', String(W))
      hl.setAttribute('y2', String(gy))
      hl.setAttribute('class', 'pv-geo-grid')
      viewportG.append(vl, hl)
    }

    for (const f of dataset.features) {
      const isSel = f.id === (selectedId ?? dataset.features[0]?.id)
      if (f.geometryType === 'Polygon') {
        const dParts = f.coords
          .map((ring) =>
            ring
              .map((pt, idx) => {
                const [x, y] = project(pt)
                return `${idx === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`
              })
              .join(' ') + ' Z'
          )
          .join(' ')
        const pathEl = document.createElementNS(ns, 'path')
        pathEl.setAttribute('d', dParts)
        pathEl.setAttribute('class', `pv-geo-poly${isSel ? ' is-selected' : ''}`)
        pathEl.addEventListener('click', () => {
          selectedId = f.id
          render()
        })
        viewportG.append(pathEl)
      } else if (f.geometryType === 'LineString') {
        const pts = f.coords[0]
          .map((pt) => {
            const [x, y] = project(pt)
            return `${x.toFixed(2)},${y.toFixed(2)}`
          })
          .join(' ')
        const poly = document.createElementNS(ns, 'polyline')
        poly.setAttribute('points', pts)
        poly.setAttribute('class', `pv-geo-line${isSel ? ' is-selected' : ''}`)
        poly.addEventListener('click', () => {
          selectedId = f.id
          render()
        })
        viewportG.append(poly)
      } else {
        const [x, y] = project(f.coords[0][0])
        const c = document.createElementNS(ns, 'circle')
        c.setAttribute('cx', x.toFixed(2))
        c.setAttribute('cy', y.toFixed(2))
        c.setAttribute('r', String((isSel ? 6.5 : 4.5) / Math.sqrt(zoom)))
        c.setAttribute('class', `pv-geo-pt${isSel ? ' is-selected' : ''}`)
        c.addEventListener('click', () => {
          selectedId = f.id
          render()
        })
        viewportG.append(c)
      }
    }

    svg.append(viewportG)

    const stage = h('div', 'pv-geo-stage')
    let dragging = false
    let sx = 0
    let sy = 0
    stage.addEventListener('pointerdown', (ev) => {
      if ((ev.target as Element)?.tagName !== 'svg' && (ev.target as Element)?.tagName !== 'DIV') return
      dragging = true
      sx = ev.clientX - panX
      sy = ev.clientY - panY
    })
    stage.addEventListener('pointermove', (ev) => {
      if (!dragging) return
      panX = ev.clientX - sx
      panY = ev.clientY - sy
      viewportG.setAttribute(
        'transform',
        `translate(${W / 2 + panX}, ${H / 2 + panY}) scale(${zoom}) translate(${-W / 2}, ${-H / 2})`
      )
    })
    stage.addEventListener('pointerup', () => {
      dragging = false
    })
    stage.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault()
        zoom = Math.max(0.5, Math.min(12, zoom * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)))
        viewportG.setAttribute(
          'transform',
          `translate(${W / 2 + panX}, ${H / 2 + panY}) scale(${zoom}) translate(${-W / 2}, ${-H / 2})`
        )
      },
      { passive: false }
    )

    stage.append(svg)
    root.append(stage)
    hostEl.replaceChildren(root)

    const st = h('div', 'ed-status-items')
    st.append(
      h(
        'span',
        'ed-status-item ed-status-lang',
        t('modes.preview.geo.statusMapFormat', { format: format.toUpperCase() })
      ),
      h('span', 'ed-status-item', t('modes.preview.geo.featuresCount', { count: dataset.features.length })),
      ...(dataset.totalDistanceKm > 0
        ? [
            h(
              'span',
              'ed-status-item',
              t('modes.preview.geo.distanceKm', { distance: dataset.totalDistanceKm })
            )
          ]
        : []),
      h('span', 'ed-status-item', `[${minLat.toFixed(3)}, ${minLon.toFixed(3)}] → [${maxLat.toFixed(3)}, ${maxLon.toFixed(3)}]`)
    )
    slots.status.replaceChildren(st)
  }

  const instance: EditorModeInstance = {
    modeId: 'geo-preview',
    readOnly: true,
    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      render()
    },
    unmount(): void {
      hostEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },
    stashState: () => ({ viewMode, selectedId, zoom, panX, panY }),
    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as { viewMode?: 'map' | 'raw'; selectedId?: number | null; zoom?: number; panX?: number; panY?: number }
      if (s.viewMode) viewMode = s.viewMode
      if (s.selectedId !== undefined) selectedId = s.selectedId
      if (typeof s.zoom === 'number') zoom = s.zoom
      if (typeof s.panX === 'number') panX = s.panX
      if (typeof s.panY === 'number') panY = s.panY
    },
    getText: () => doc.text ?? '',
    applyExternalChange(text: string): void {
      doc.text = text
      dataset = parseGeoData(text, format)
      render()
    },
    markSaved: () => {},
    focus: () => {},
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => [
      {
        id: 'geo.toggleRaw',
        label: t('modes.preview.geo.cmdToggleRaw'),
        category: t('modes.preview.geo.commandCategory'),
        shortcut: 'Mod+E',
        run: () => {
          viewMode = viewMode === 'map' ? 'raw' : 'map'
          render()
        }
      }
    ],
    configure(_settings: EditorSettings, _dark: boolean): void {},
    refreshLocale(): void {
      render()
      if (slots) ctx.onCommandsChange()
    },
    handleAction(actionId: string): boolean {
      if (actionId === 'editor.toggleView') {
        viewMode = viewMode === 'map' ? 'raw' : 'map'
        render()
        return true
      }
      return false
    },
    dispose(): void {
      disposed = true
      instance.unmount()
    }
  }
  return instance
}
