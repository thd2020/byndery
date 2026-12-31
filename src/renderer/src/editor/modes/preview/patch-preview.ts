// Unified Diff / Patch Viewer Mode (`.diff`, `.patch`).
// Pure-TS unified diff parser rendering collapsible per-file diff cards with
// +/- stats, hunk headers, file jump rail, and a `Patch View | Raw Source` toggle.

import { formatNumber, t } from '../../../../../shared/i18n/index.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes.ts'
import { parseUnifiedPatch, type PatchFileEntry, type PatchLine } from './format-parsers'

export { parseUnifiedPatch, type PatchFileEntry, type PatchLine }

export function createPatchPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let viewMode: 'patch' | 'raw' = 'patch'
  let collapsed = new Set<number>()
  let files = parseUnifiedPatch(doc.text ?? '')
  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let cardEls = new Map<number, HTMLElement>()

  function renderToolbar(): void {
    if (!slots) return
    slots.toolbar.replaceChildren()
    const seg = h('div', 'pv-seg')
    const pBtn = h('button', 'pv-seg-btn')
    pBtn.type = 'button'
    const patchViewLabel = t('modes.preview.patch.patchView')
    pBtn.title = patchViewLabel
    pBtn.setAttribute('aria-label', patchViewLabel)
    pBtn.setAttribute('aria-pressed', String(viewMode === 'patch'))
    pBtn.append(svgIcon('diff', 'pv-ic-xs'), h('span', '', t('modes.preview.patch.patchTab')))
    pBtn.addEventListener('click', () => {
      viewMode = 'patch'
      render()
    })
    const rBtn = h('button', 'pv-seg-btn')
    rBtn.type = 'button'
    rBtn.title = t('modes.preview.patch.rawSourceTooltip')
    rBtn.setAttribute('aria-label', t('modes.preview.patch.rawSourceLabel'))
    rBtn.setAttribute('aria-pressed', String(viewMode === 'raw'))
    rBtn.append(svgIcon('code', 'pv-ic-xs'), h('span', '', t('modes.preview.patch.sourceTab')))
    rBtn.addEventListener('click', () => {
      viewMode = 'raw'
      render()
    })
    seg.append(pBtn, rBtn)
    slots.toolbar.append(seg)
  }

  function render(): void {
    if (!hostEl || !slots) return
    renderToolbar()
    cardEls.clear()

    const root = h('div', 'pv-root pv-patch-root')

    if (viewMode === 'raw') {
      slots.rail.hidden = true
      slots.rail.replaceChildren()
      root.append(h('pre', 'pv-raw-source', doc.text ?? ''))
      hostEl.replaceChildren(root)
      return
    }

    const totalAdd = files.reduce((s, f) => s + f.added, 0)
    const totalDel = files.reduce((s, f) => s + f.removed, 0)

    if (files.length === 0) {
      slots.rail.hidden = true
      slots.rail.replaceChildren()
      const box = h('div', 'pv-center-state')
      box.append(svgIcon('diff'), h('div', 'pv-center-title', t('modes.preview.patch.noHunks')))
      root.append(box)
      hostEl.replaceChildren(root)
      return
    }

    // File jump rail
    const rail = h('div', 'pv-rail')
    const rHead = h('div', 'pv-rail-head')
    rHead.append(
      h('div', 'pv-rail-title', t('modes.preview.patch.changedFiles')),
      h('span', 'pv-badge', formatNumber(files.length))
    )
    const rBody = h('div', 'pv-rail-body')
    files.forEach((f, idx) => {
      const btn = h('button', 'code-outline-item')
      btn.type = 'button'
      btn.append(
        h('span', 'code-outline-text', f.displayPath),
        h('span', 'pv-patch-stat-add', `+${formatNumber(f.added)}`),
        h('span', 'pv-patch-stat-del', `-${formatNumber(f.removed)}`)
      )
      btn.addEventListener('click', () => {
        collapsed.delete(idx)
        cardEls.get(idx)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
      rBody.append(btn)
    })
    rail.append(rHead, rBody)
    slots.rail.replaceChildren(rail)
    slots.rail.hidden = false

    const scroll = h('div', 'pv-struct-scroll')
    files.forEach((f, idx) => {
      const isClosed = collapsed.has(idx)
      const card = h('div', 'pv-struct-card pv-patch-card')
      cardEls.set(idx, card)

      const head = h('button', 'pv-patch-head')
      head.type = 'button'
      head.append(
        h('span', 'pv-cfg-toggle', isClosed ? '▸' : '▾'),
        h('span', 'pv-patch-file', f.displayPath),
        h('span', 'pv-patch-stat-add', `+${formatNumber(f.added)}`),
        h('span', 'pv-patch-stat-del', `-${formatNumber(f.removed)}`)
      )
      head.addEventListener('click', () => {
        if (collapsed.has(idx)) collapsed.delete(idx)
        else collapsed.add(idx)
        render()
      })
      card.append(head)

      if (!isClosed) {
        const body = h('div', 'pv-patch-body')
        for (const ln of f.lines) {
          const row = h('div', `pv-patch-line pv-patch-line-${ln.kind}`)
          row.append(
            h('span', 'pv-patch-ln', ln.oldLine != null ? String(ln.oldLine) : ''),
            h('span', 'pv-patch-ln', ln.newLine != null ? String(ln.newLine) : ''),
            h('span', 'pv-patch-sigil', ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '),
            h('span', 'pv-patch-code', ln.text)
          )
          body.append(row)
        }
        card.append(body)
      }
      scroll.append(card)
    })

    root.append(scroll)
    hostEl.replaceChildren(root)

    const st = h('div', 'ed-status-items')
    st.append(
      h('span', 'ed-status-item ed-status-lang', t('modes.preview.patch.statusLabel')),
      h('span', 'ed-status-item', t('modes.preview.patch.filesCount', { count: files.length })),
      h('span', 'ed-status-item pv-patch-stat-add', `+${formatNumber(totalAdd)}`),
      h('span', 'ed-status-item pv-patch-stat-del', `-${formatNumber(totalDel)}`)
    )
    slots.status.replaceChildren(st)
  }

  const instance: EditorModeInstance = {
    modeId: 'patch-preview',
    readOnly: true,
    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      render()
    },
    unmount(): void {
      hostEl = null
      cardEls.clear()
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },
    stashState: () => ({ viewMode }),
    restoreState(raw: unknown): void {
      if (raw && typeof raw === 'object' && ((raw as { viewMode?: string }).viewMode === 'patch' || (raw as { viewMode?: string }).viewMode === 'raw')) {
        viewMode = (raw as { viewMode: 'patch' | 'raw' }).viewMode
      }
    },
    getText: () => doc.text ?? '',
    applyExternalChange(text: string): void {
      doc.text = text
      files = parseUnifiedPatch(text)
      render()
    },
    markSaved: () => {},
    focus: () => {},
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => [
      {
        id: 'patch.toggleRaw',
        label: t('modes.preview.patch.cmdToggleRaw'),
        category: t('modes.preview.patch.commandCategory'),
        shortcut: 'Mod+E',
        run: () => {
          viewMode = viewMode === 'patch' ? 'raw' : 'patch'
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
        viewMode = viewMode === 'patch' ? 'raw' : 'patch'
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
