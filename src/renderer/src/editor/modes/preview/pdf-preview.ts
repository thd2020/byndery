// In-place PDF Preview Mode.
// Embeds the PDF via CSP-allowed byndery-file:// iframe paired with a compact
// metadata/action bar (PDF version, size, Reload, and Open Externally fallback).

import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'

function formatBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function mediaUrl(path: string, mtime: number, nonce = 0): string {
  const base = api.fileUrl(path)
  if (!base || base.startsWith('data:') || base.startsWith('blob:')) return base
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}t=${mtime || Date.now()}${nonce ? `&r=${nonce}` : ''}`
}

export function createPdfPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let reloadNonce = 0

  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let frameEl: HTMLIFrameElement | null = null
  let metaGroupEl: HTMLDivElement | null = null

  function pdfVersionLabel(): string {
    const meta = doc.probe?.metadata
    if (meta) {
      const ver = meta.version ?? meta.pdfVersion ?? meta.pdf_version
      if (ver != null && String(ver).trim() !== '') {
        const s = String(ver).trim()
        return /^pdf/i.test(s) ? s : `PDF ${s}`
      }
    }
    if (doc.probe?.magicLabel && /pdf/i.test(doc.probe.magicLabel)) {
      return doc.probe.magicLabel
    }
    return 'PDF'
  }

  function pdfPagesLabel(): string | null {
    const meta = doc.probe?.metadata
    if (!meta) return null
    const p = meta.pages ?? meta.pageCount ?? meta.page_count
    if (p == null) return null
    const n = Number(p)
    if (Number.isFinite(n) && n > 0) return `${n} ${n === 1 ? 'page' : 'pages'}`
    return null
  }

  function renderMetaGroup(): void {
    if (!metaGroupEl) return
    metaGroupEl.replaceChildren()
    metaGroupEl.append(
      svgIcon('filePdf', 'pv-ic'),
      h('span', 'pv-archive-preview-path', basename(doc.path)),
      h('span', 'pv-badge pv-badge-accent', pdfVersionLabel())
    )
    const pages = pdfPagesLabel()
    if (pages) metaGroupEl.append(h('span', 'pv-badge', pages))
    metaGroupEl.append(h('span', 'pv-badge', formatBytes(doc.size ?? doc.probe?.size)))
  }

  function reloadFrame(): void {
    if (!frameEl) return
    frameEl.src = mediaUrl(doc.path, doc.mtime, reloadNonce)
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const refBtn = h('button', 'ed-tb-btn ed-tb-icon')
    refBtn.type = 'button'
    refBtn.title = 'Reload PDF'
    refBtn.setAttribute('aria-label', 'Reload PDF')
    refBtn.append(svgIcon('refresh', 'ed-tb-ic'))
    refBtn.addEventListener('click', () => {
      reloadNonce++
      reloadFrame()
    })

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = 'Open PDF in External Viewer'
    extBtn.setAttribute('aria-label', 'Open Externally')
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(refBtn, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    items.append(h('span', 'ed-status-item ed-status-lang', pdfVersionLabel()))
    const pages = pdfPagesLabel()
    if (pages) items.append(h('span', 'ed-status-item', pages))
    items.append(h('span', 'ed-status-item', formatBytes(doc.size ?? doc.probe?.size)))
    slots.status.replaceChildren(items)
  }

  const instance: EditorModeInstance = {
    modeId: 'pdf-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()

      const root = h('div', 'pv-root pv-pdf-root')
      rootEl = root

      // Top metadata & action bar
      const bar = h('div', 'pv-bar')
      const metaGroup = h('div', 'pv-hex-banner-info')
      metaGroupEl = metaGroup
      renderMetaGroup()

      const refBtn = h('button', 'pv-btn')
      refBtn.type = 'button'
      refBtn.title = 'Reload PDF'
      refBtn.append(svgIcon('refresh', 'pv-ic-xs'), h('span', '', 'Reload'))
      refBtn.addEventListener('click', () => {
        reloadNonce++
        reloadFrame()
      })

      const extBtn = h('button', 'pv-btn pv-btn-primary')
      extBtn.type = 'button'
      extBtn.title = 'Open PDF in default system viewer'
      extBtn.append(svgIcon('external', 'pv-ic-xs'), h('span', '', 'Open Externally'))
      extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

      bar.append(metaGroup, h('span', 'pv-bar-spacer'), refBtn, extBtn)

      const MAX_INLINE_PDF_BYTES = 32 * 1024 * 1024
      const pdfBytes = doc.size ?? doc.probe?.size ?? 0
      if (pdfBytes > MAX_INLINE_PDF_BYTES) {
        const card = h('div', 'pv-state-box')
        card.append(
          svgIcon('filePdf', 'pv-ic-lg'),
          h('div', 'pv-state-title', 'PDF exceeds inline preview size limit'),
          h(
            'div',
            'pv-state-detail',
            `${basename(doc.path)} is ${formatBytes(pdfBytes)} (inline preview limit is 32 MB). Open it in your default system viewer instead.`
          )
        )
        const openBtn = h('button', 'pv-btn pv-btn-primary')
        openBtn.type = 'button'
        openBtn.append(svgIcon('external', 'pv-ic-xs'), h('span', '', 'Open Externally'))
        openBtn.addEventListener('click', () => ctx.openExternal(doc.path))
        card.append(openBtn)
        frameEl = null
        root.append(bar, card)
      } else {
        // Embedded iframe
        const frame = document.createElement('iframe')
        frame.className = 'pv-pdf-frame'
        frame.title = `PDF Preview: ${basename(doc.path)}`
        frame.src = mediaUrl(doc.path, doc.mtime, reloadNonce)
        frameEl = frame
        root.append(bar, frame)
      }
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      updateStatus()
    },

    unmount(): void {
      if (frameEl) {
        frameEl.src = 'about:blank'
        frameEl = null
      }
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      metaGroupEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState(): unknown {
      return null
    },

    restoreState(): void {},

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      reloadNonce++
      renderMetaGroup()
      reloadFrame()
      updateStatus()
    },

    markSaved(): void {},

    focus(): void {
      frameEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      return [
        {
          id: 'pdf.reload',
          label: 'PDF: Reload Document',
          category: 'Preview',
          run: () => {
            reloadNonce++
            reloadFrame()
          }
        },
        { id: 'pdf.openExternal', label: 'PDF: Open Externally', category: 'Preview', run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
    }
  }

  return instance
}
