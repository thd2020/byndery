// Structured Config & Data Inspector Mode (`.ini`, `.cfg`, `.conf`, `.inf`, `.reg`,
// `.properties`, `.env`, `.toml`, `.yaml`, `.yml`, `.json`, `.jsonc`, `.json5`, `.xml`, `.plist`).
//
// Files default to crisp Source Code editing (`code.ts`), with a 1-click `Inspector`
// toggle in `code.ts` AND standalone registration in `PREVIEW_MODES` for fast
// hierarchical Tree / Table browsing, search, duplicate-key detection, and secret masking.

import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes.ts'
import {
  detectConfigFormat,
  parseStructuredConfig,
  type ConfigFormat,
  type ConfigTreeNode,
  type ParsedConfigData
} from './format-parsers'

export { detectConfigFormat, parseStructuredConfig, type ConfigFormat, type ConfigTreeNode, type ParsedConfigData }

export interface ConfigInspectorCallbacks {
  onRevealLine?: (line: number) => void
  notify?: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
}

/**
 * Mounts an interactive Tree / Table Config Inspector directly into any container
 * (used both by the standalone `config-inspector` mode AND by `code.ts`'s 1-click toggle!).
 */
export function mountConfigInspectorPanel(
  container: HTMLElement,
  text: string,
  format: ConfigFormat,
  callbacks: ConfigInspectorCallbacks = {}
): { update: (nextText: string) => void; destroy: () => void } {
  let viewKind: 'tree' | 'table' = 'tree'
  let filter = ''
  let maskSecrets = format === 'env'
  let collapsed = new Set<string>()
  let data = parseStructuredConfig(text, format)

  const root = h('div', 'pv-root pv-cfg-root')
  const bar = h('div', 'pv-bar')

  const seg = h('div', 'pv-seg')
  const treeBtn = h('button', 'pv-seg-btn')
  treeBtn.type = 'button'
  treeBtn.title = 'Hierarchical tree view'
  treeBtn.setAttribute('aria-pressed', 'true')
  treeBtn.append(svgIcon('outline', 'pv-ic-xs'), h('span', '', 'Tree'))
  const tableBtn = h('button', 'pv-seg-btn')
  tableBtn.type = 'button'
  tableBtn.title = 'Flat key-value table'
  tableBtn.setAttribute('aria-pressed', 'false')
  tableBtn.append(svgIcon('table', 'pv-ic-xs'), h('span', '', 'Table'))
  seg.append(treeBtn, tableBtn)

  const inpWrap = h('div', 'pv-input-wrap')
  inpWrap.style.flex = '1 1 200px'
  const searchInp = document.createElement('input')
  searchInp.type = 'search'
  searchInp.placeholder = 'Search keys, paths, or values…'
  searchInp.setAttribute('data-own-keys', '1')
  inpWrap.append(svgIcon('search', 'pv-ic-xs'), searchInp)

  const maskBtn = h('button', 'pv-icon-btn')
  maskBtn.type = 'button'
  maskBtn.title = maskSecrets ? 'Secrets masked — click to reveal' : 'Mask secret values'
  maskBtn.setAttribute('aria-label', 'Mask Secrets')
  maskBtn.setAttribute('aria-pressed', String(maskSecrets))
  maskBtn.append(svgIcon('shield', 'pv-ic'))

  const statsBadge = h('span', 'pv-log-count-readout', '')

  bar.append(seg, inpWrap, maskBtn, statsBadge)

  const errBanner = h('div', 'pv-error-banner')
  errBanner.hidden = true

  const dupBanner = h('div', 'pv-hex-banner')
  dupBanner.hidden = true

  const body = h('div', 'pv-cfg-body')
  root.append(bar, errBanner, dupBanner, body)
  container.replaceChildren(root)

  const formatDisplayVal = (node: ConfigTreeNode): string => {
    if (node.value == null) return ''
    if (maskSecrets && node.sensitive && node.value.length > 0 && !node.children) {
      return '••••••••'
    }
    return node.value
  }

  const flattenNodes = (list: ConfigTreeNode[], out: ConfigTreeNode[] = []): ConfigTreeNode[] => {
    for (const n of list) {
      if (n.children && n.children.length > 0) {
        flattenNodes(n.children, out)
      } else {
        out.push(n)
      }
    }
    return out
  }

  const matchesFilter = (node: ConfigTreeNode, q: string): boolean => {
    if (!q) return true
    if (node.key.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) return true
    if (node.value && node.value.toLowerCase().includes(q)) return true
    if (node.children) return node.children.some((c) => matchesFilter(c, q))
    return false
  }

  function render(): void {
    statsBadge.textContent = `${data.formatLabel} · ${data.sections} sections · ${data.totalKeys} keys`

    if (data.error) {
      errBanner.hidden = false
      errBanner.replaceChildren(svgIcon('alertCircle', 'pv-ic'), h('span', '', `Parse warning: ${data.error}`))
    } else {
      errBanner.hidden = true
    }

    if (data.duplicates.length > 0) {
      dupBanner.hidden = false
      dupBanner.textContent = `Duplicate keys detected (${data.duplicates.length}): ${data.duplicates.slice(0, 6).join(', ')}`
    } else {
      dupBanner.hidden = true
    }

    body.replaceChildren()
    const q = filter.trim().toLowerCase()

    if (data.nodes.length === 0) {
      const empty = h('div', 'pv-center-state')
      empty.append(svgIcon('fileConfig'), h('div', 'pv-center-title', 'No structured entries found'))
      body.append(empty)
      return
    }

    if (viewKind === 'table') {
      const flat = flattenNodes(data.nodes).filter((n) => matchesFilter(n, q))
      const tblWrap = h('div', 'pv-table-wrap')
      const tbl = h('table', 'pv-table')
      const thead = document.createElement('thead')
      const htr = document.createElement('tr')
      for (const col of ['Path', 'Type', 'Value', 'Line']) {
        htr.append(h('th', '', col))
      }
      thead.append(htr)
      const tbody = document.createElement('tbody')
      for (const n of flat.slice(0, 2000)) {
        const tr = document.createElement('tr')
        const pathTd = h('td', 'pv-cfg-path-cell is-copyable', n.path)
        pathTd.title = 'Click to copy path'
        pathTd.addEventListener('click', () => {
          api.clipboard.write(n.path)
          callbacks.notify?.(`Copied "${n.path}"`, 'info')
        })
        const typeTd = document.createElement('td')
        typeTd.append(h('span', `pv-cfg-type pv-cfg-type-${n.valueType}`, n.valueType))
        if (n.duplicate) typeTd.append(h('span', 'pv-badge pv-badge-warn', 'dup'))

        const valTd = h('td', 'pv-cfg-val-cell is-copyable', formatDisplayVal(n))
        valTd.title = 'Click to copy value'
        valTd.addEventListener('click', () => {
          api.clipboard.write(n.value ?? '')
          callbacks.notify?.(`Copied value for "${n.key}"`, 'info')
        })

        const lnTd = h('td', 'is-num', n.line ? String(n.line) : '—')
        if (n.line && callbacks.onRevealLine) {
          lnTd.style.cursor = 'pointer'
          lnTd.addEventListener('click', () => callbacks.onRevealLine?.(n.line!))
        }
        tr.append(pathTd, typeTd, valTd, lnTd)
        tbody.append(tr)
      }
      tbl.append(thead, tbody)
      tblWrap.append(tbl)
      body.append(tblWrap)
      return
    }

    // Tree view
    const treeList = h('div', 'pv-cfg-tree')
    const renderLevel = (list: ConfigTreeNode[], depth: number): void => {
      for (const node of list) {
        if (!matchesFilter(node, q)) continue
        const hasKids = !!(node.children && node.children.length > 0)
        const isClosed = hasKids && !q && collapsed.has(node.path)

        const row = h('div', `pv-cfg-row${node.duplicate ? ' is-dup' : ''}`)
        row.style.setProperty('--depth', String(Math.min(8, depth)))

        if (hasKids) {
          const tog = h('button', 'pv-cfg-toggle', isClosed ? '▸' : '▾')
          tog.type = 'button'
          tog.addEventListener('click', () => {
            if (collapsed.has(node.path)) collapsed.delete(node.path)
            else collapsed.add(node.path)
            render()
          })
          row.append(tog)
        } else {
          row.append(h('span', 'pv-cfg-leaf-dot'))
        }

        const keyEl = h('span', 'pv-cfg-key', node.key)
        keyEl.title = `${node.path} — click to copy path`
        keyEl.addEventListener('click', () => {
          api.clipboard.write(node.path)
          callbacks.notify?.(`Copied "${node.path}"`, 'info')
        })

        const typeBadge = h('span', `pv-cfg-type pv-cfg-type-${node.valueType}`, node.valueType)
        const valEl = h('span', `pv-cfg-val pv-cfg-val-${node.valueType}`, formatDisplayVal(node))
        valEl.title = 'Click to copy value'
        valEl.addEventListener('click', () => {
          if (node.value != null) {
            api.clipboard.write(node.value)
            callbacks.notify?.(`Copied "${node.key}" value`, 'info')
          }
        })

        row.append(keyEl, typeBadge, valEl)
        if (node.duplicate) row.append(h('span', 'pv-badge pv-badge-warn', 'duplicate'))
        if (node.line && callbacks.onRevealLine) {
          const goBtn = h('button', 'pv-cfg-ln', `:${node.line}`)
          goBtn.type = 'button'
          goBtn.title = `Reveal line ${node.line} in source`
          goBtn.addEventListener('click', () => callbacks.onRevealLine?.(node.line!))
          row.append(goBtn)
        }

        treeList.append(row)
        if (hasKids && !isClosed) {
          renderLevel(node.children!, depth + 1)
        }
      }
    }
    renderLevel(data.nodes, 0)
    body.append(treeList)
  }

  treeBtn.addEventListener('click', () => {
    viewKind = 'tree'
    treeBtn.setAttribute('aria-pressed', 'true')
    tableBtn.setAttribute('aria-pressed', 'false')
    render()
  })
  tableBtn.addEventListener('click', () => {
    viewKind = 'table'
    treeBtn.setAttribute('aria-pressed', 'false')
    tableBtn.setAttribute('aria-pressed', 'true')
    render()
  })
  searchInp.addEventListener('input', () => {
    filter = searchInp.value
    render()
  })
  maskBtn.addEventListener('click', () => {
    maskSecrets = !maskSecrets
    maskBtn.setAttribute('aria-pressed', String(maskSecrets))
    render()
  })

  render()

  return {
    update(nextText: string) {
      data = parseStructuredConfig(nextText, format)
      render()
    },
    destroy() {
      root.remove()
    }
  }
}

export function createConfigInspectorMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let panel: { update: (t: string) => void; destroy: () => void } | null = null
  let slots: ModeChromeSlots | null = null
  const format = detectConfigFormat(doc.path) ?? 'ini'

  const instance: EditorModeInstance = {
    modeId: 'config-inspector',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()
      nextSlots.toolbar.replaceChildren()
      panel = mountConfigInspectorPanel(host, doc.text ?? '', format, {
        notify: (msg, kind) => ctx.notify(msg, kind)
      })
      const items = h('div', 'ed-status-items')
      items.append(h('span', 'ed-status-item ed-status-lang', `Config Inspector (${format.toUpperCase()})`))
      nextSlots.status.replaceChildren(items)
    },

    unmount(): void {
      panel?.destroy()
      panel = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState: () => null,
    restoreState: () => {},
    getText: () => doc.text ?? '',
    applyExternalChange(text: string): void {
      doc.text = text
      panel?.update(text)
    },
    markSaved: () => {},
    focus: () => {},
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => [],
    configure(_settings: EditorSettings, _dark: boolean): void {},
    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
    }
  }
  return instance
}
