// Right Rail Panel for PDF Studio (`slots.rail`):
//   1. Outline — nested PDF bookmarks tree with instant filter & click-to-jump
//   2. Pages   — lazy IntersectionObserver page thumbnails, rotate/delete quick buttons,
//                drag-to-reorder, and rich context menu (Rotate, Insert Blank, Merge, Extract, Delete)
//   3. Notes   — chronological/page-sorted list of Highlights, FreeText, Sticky Notes, Stamps,
//                editable comments, and 1-click "Export Notes as Markdown"

import { t } from '../../../../../shared/i18n/index.ts'
import { h } from '../../../bridge'
import { showContextMenu, type RichMenuItem } from '../../../context-menu'
import { svgIcon } from '../../../icons'
import { displayedPageSizePt, effectivePageRotation } from './coords.ts'
import { cleanPdfExtractedText } from './text-utils.ts'
import {
  PDF_INK_COLORS,
  PDF_MARKUP_COLORS,
  type PdfAnnotation,
  type PdfOutlineNode,
  type PdfPageDescriptor
} from './types.ts'

export type PdfRailTab = 'outline' | 'pages' | 'notes'

export interface PdfRailCallbacks {
  onClose: () => void
  onTabChange: (tab: PdfRailTab) => void
  onJumpToPage: (pageIndex: number) => void
  onSelectOutline: (node: PdfOutlineNode) => void
  onRenderThumbnail: (pageDesc: PdfPageDescriptor, canvas: HTMLCanvasElement) => Promise<void>
  onRotatePage: (pageIndex: number, delta: 90 | -90) => void
  onReorderPage: (fromIndex: number, toIndex: number) => void
  onDeletePage: (pageIndex: number) => void
  onInsertBlankAfter: (pageIndex: number) => void
  onMergePdfAfter: (pageIndex: number) => void
  onExtractPage: (pageIndex: number) => void
  onSelectAnnotation: (annotId: string, pageIndex: number) => void
  onUpdateAnnotationComment: (annotId: string, comment: string) => void
  onDeleteAnnotation: (annotId: string) => void
  onExportNotesMarkdown: () => void
}

export class PdfRailPanel {
  readonly el: HTMLElement
  private activeTab: PdfRailTab = 'pages'
  private tabBtns = new Map<PdfRailTab, HTMLButtonElement>()
  private tabLabelEls = new Map<PdfRailTab, HTMLSpanElement>()
  private closeBtnEl: HTMLButtonElement
  private notesBadgeEl: HTMLSpanElement
  private bodyEl: HTMLDivElement

  private outline: PdfOutlineNode[] = []
  private outlineFilter = ''
  private collapsedNodes = new Set<PdfOutlineNode>()

  private pages: PdfPageDescriptor[] = []
  private annotations: PdfAnnotation[] = []
  private activePageIndex = 0
  private selectedAnnotId: string | null = null

  private thumbObserver: IntersectionObserver | null = null
  private renderedThumbKeys = new WeakMap<HTMLCanvasElement, string>()
  private pageCardEls: HTMLElement[] = []
  private dragFromIndex: number | null = null

  constructor(
    initialTab: PdfRailTab,
    private readonly cb: PdfRailCallbacks
  ) {
    this.activeTab = initialTab
    this.el = h('div', 'pdf-rail')
    this.el.setAttribute('aria-label', t('modes.pdf.rail.panelAria'))

    const head = h('div', 'pdf-rail-head')
    const tabsWrap = h('div', 'pdf-rail-tabs')
    tabsWrap.setAttribute('role', 'tablist')

    const mkTab = (id: PdfRailTab, label: string): HTMLButtonElement => {
      const btn = h('button', `pdf-rail-tab${this.activeTab === id ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.setAttribute('role', 'tab')
      btn.setAttribute('aria-selected', String(this.activeTab === id))
      const lbl = h('span', '', label)
      btn.append(lbl)
      btn.addEventListener('click', () => this.setTab(id))
      this.tabBtns.set(id, btn)
      this.tabLabelEls.set(id, lbl)
      return btn
    }

    const outBtn = mkTab('outline', t('modes.pdf.rail.tabOutline'))
    const pagesBtn = mkTab('pages', t('modes.pdf.rail.tabPages'))
    const notesBtn = mkTab('notes', t('modes.pdf.rail.tabNotes'))
    this.notesBadgeEl = h('span', 'pdf-rail-badge', '0')
    this.notesBadgeEl.hidden = true
    notesBtn.append(this.notesBadgeEl)

    tabsWrap.append(outBtn, pagesBtn, notesBtn)

    const closeBtn = h('button', 'pdf-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.pdf.rail.hidePanel')
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => this.cb.onClose())
    this.closeBtnEl = closeBtn

    head.append(tabsWrap, closeBtn)

    this.bodyEl = h('div', 'pdf-rail-body')
    this.el.append(head, this.bodyEl)
    this.renderBody()
  }

  refreshLocale(): void {
    this.el.setAttribute('aria-label', t('modes.pdf.rail.panelAria'))
    const outlineLbl = this.tabLabelEls.get('outline')
    if (outlineLbl) outlineLbl.textContent = t('modes.pdf.rail.tabOutline')
    const pagesLbl = this.tabLabelEls.get('pages')
    if (pagesLbl) pagesLbl.textContent = t('modes.pdf.rail.tabPages')
    const notesLbl = this.tabLabelEls.get('notes')
    if (notesLbl) notesLbl.textContent = t('modes.pdf.rail.tabNotes')
    this.closeBtnEl.title = t('modes.pdf.rail.hidePanel')
    this.renderBody()
  }

  get currentTab(): PdfRailTab {
    return this.activeTab
  }

  setTab(tab: PdfRailTab): void {
    if (this.activeTab === tab) return
    this.activeTab = tab
    for (const [id, btn] of this.tabBtns) {
      const active = id === tab
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', String(active))
    }
    this.cb.onTabChange(tab)
    this.renderBody()
  }

  setOutline(nodes: PdfOutlineNode[]): void {
    this.outline = nodes
    // Auto-default to Outline tab on first load only if user hasn't picked another and outline exists
    if (this.activeTab === 'outline') {
      this.renderBody()
    }
  }

  updateState(opts: {
    pages: PdfPageDescriptor[]
    annotations: PdfAnnotation[]
    activePageIndex: number
    selectedAnnotId: string | null
  }): void {
    const pagesStructChanged =
      opts.pages.length !== this.pages.length ||
      opts.pages.some(
        (p, i) =>
          p.id !== this.pages[i]?.id ||
          p.deltaRotation !== this.pages[i]?.deltaRotation ||
          p.baseRotation !== this.pages[i]?.baseRotation
      )
    const annotsChanged = opts.annotations !== this.annotations
    const prevActive = this.activePageIndex

    this.pages = opts.pages
    this.annotations = opts.annotations
    this.activePageIndex = opts.activePageIndex
    this.selectedAnnotId = opts.selectedAnnotId

    // Update Notes badge count
    const validPageIds = new Set(this.pages.map((p) => p.id))
    const activeCount = this.annotations.filter((a) => validPageIds.has(a.pageId)).length
    this.notesBadgeEl.textContent = String(activeCount)
    this.notesBadgeEl.hidden = activeCount === 0

    if (this.activeTab === 'pages') {
      if (pagesStructChanged || this.pageCardEls.length !== this.pages.length) {
        this.renderBody()
      } else if (prevActive !== this.activePageIndex) {
        this.syncActiveThumbnailClass(true)
      }
    } else if (this.activeTab === 'notes' && (annotsChanged || pagesStructChanged)) {
      this.renderBody()
    }
  }

  setActivePage(pageIndex: number, scrollIntoView = true): void {
    if (this.activePageIndex === pageIndex) return
    this.activePageIndex = pageIndex
    if (this.activeTab === 'pages') {
      this.syncActiveThumbnailClass(scrollIntoView)
    }
  }

  private syncActiveThumbnailClass(scrollIntoView: boolean): void {
    this.pageCardEls.forEach((el, idx) => {
      const isAct = idx === this.activePageIndex
      el.classList.toggle('is-active', isAct)
      if (isAct && scrollIntoView) {
        el.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  private disconnectThumbObserver(): void {
    this.thumbObserver?.disconnect()
    this.thumbObserver = null
  }

  private renderBody(): void {
    this.disconnectThumbObserver()
    this.pageCardEls = []

    if (this.activeTab === 'outline') {
      this.renderOutlineTab()
    } else if (this.activeTab === 'pages') {
      this.renderPagesTab()
    } else {
      this.renderNotesTab()
    }
  }

  // ---------------------------------------------------------------------------
  // Tab 1: Document Outline (Bookmarks)
  // ---------------------------------------------------------------------------

  private renderOutlineTab(): void {
    const wrap = h('div', 'pdf-rail-pane')

    const searchBox = h('div', 'pdf-rail-search')
    const inp = h('input', 'pdf-rail-filter')
    inp.type = 'search'
    inp.placeholder = t('modes.pdf.rail.filterOutline')
    inp.value = this.outlineFilter
    inp.setAttribute('data-own-keys', '1')
    searchBox.append(svgIcon('search', 'ic-xs'), inp)

    const list = h('div', 'pdf-outline-list')

    const rebuildTree = (): void => {
      list.replaceChildren()
      if (this.outline.length === 0) {
        list.append(h('div', 'pdf-rail-empty', t('modes.pdf.rail.noBookmarks')))
        return
      }
      const q = this.outlineFilter.trim().toLowerCase()
      let count = 0
      const matchesSubtree = (node: PdfOutlineNode): boolean => {
        if (!q) return true
        if (node.title.toLowerCase().includes(q)) return true
        return node.items.some(matchesSubtree)
      }

      const appendNodes = (nodes: PdfOutlineNode[], depth: number): void => {
        for (const node of nodes) {
          if (!matchesSubtree(node)) continue
          count++
          const row = h('div', 'pdf-outline-row')
          row.style.setProperty('--depth', String(Math.min(6, depth)))

          const hasKids = node.items.length > 0
          const collapsed = !q && this.collapsedNodes.has(node)

          if (hasKids) {
            const twisty = h('button', 'pdf-outline-twisty')
            twisty.type = 'button'
            twisty.setAttribute(
              'aria-label',
              collapsed ? t('modes.pdf.rail.expandSection') : t('modes.pdf.rail.collapseSection')
            )
            twisty.append(svgIcon(collapsed ? 'chevronRight' : 'chevronDown', 'ic-xs'))
            twisty.addEventListener('click', (e) => {
              e.stopPropagation()
              if (this.collapsedNodes.has(node)) this.collapsedNodes.delete(node)
              else this.collapsedNodes.add(node)
              rebuildTree()
            })
            row.append(twisty)
          } else {
            row.append(h('span', 'pdf-outline-spacer'))
          }

          const labelBtn = h('button', 'pdf-outline-btn', node.title || t('modes.pdf.rail.untitledSection'))
          labelBtn.type = 'button'
          labelBtn.title = node.title
          if (node.bold) labelBtn.classList.add('is-bold')
          if (node.italic) labelBtn.classList.add('is-italic')
          labelBtn.addEventListener('click', () => this.cb.onSelectOutline(node))
          row.append(labelBtn)
          list.append(row)

          if (hasKids && !collapsed) {
            appendNodes(node.items, depth + 1)
          }
        }
      }

      appendNodes(this.outline, 0)
      if (count === 0) {
        list.append(h('div', 'pdf-rail-empty', t('modes.pdf.rail.noMatchingBookmarks')))
      }
    }

    inp.addEventListener('input', () => {
      this.outlineFilter = inp.value
      rebuildTree()
    })

    rebuildTree()
    wrap.append(searchBox, list)
    this.bodyEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------------------
  // Tab 2: Page Thumbnails & Structural Surgery
  // ---------------------------------------------------------------------------

  private renderPagesTab(): void {
    const wrap = h('div', 'pdf-rail-pane')

    const bar = h('div', 'pdf-pages-bar')
    const addBlankBtn = h('button', 'pdf-rail-act-btn')
    addBlankBtn.type = 'button'
    addBlankBtn.title = t('modes.pdf.rail.insertBlankTitle')
    addBlankBtn.append(svgIcon('plus', 'ic-xs'), h('span', '', t('modes.pdf.rail.blankShort')))
    addBlankBtn.addEventListener('click', () => this.cb.onInsertBlankAfter(this.activePageIndex))

    const mergeBtn = h('button', 'pdf-rail-act-btn')
    mergeBtn.type = 'button'
    mergeBtn.title = t('modes.pdf.rail.mergePdfTitle')
    mergeBtn.append(svgIcon('filePdf', 'ic-xs'), h('span', '', t('modes.pdf.rail.mergePdfShort')))
    mergeBtn.addEventListener('click', () => this.cb.onMergePdfAfter(this.activePageIndex))

    bar.append(addBlankBtn, mergeBtn)

    const scroller = h('div', 'pdf-thumbs-list')

    if (typeof IntersectionObserver !== 'undefined') {
      this.thumbObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue
            const card = entry.target as HTMLElement
            const idx = Number(card.dataset.pageIndex ?? -1)
            const desc = this.pages[idx]
            const canvas = card.querySelector('canvas')
            if (desc && canvas) {
              const key = `${desc.id}:${effectivePageRotation(desc)}`
              if (this.renderedThumbKeys.get(canvas) !== key) {
                this.renderedThumbKeys.set(canvas, key)
                void this.cb.onRenderThumbnail(desc, canvas).catch(() => {})
              }
            }
          }
        },
        { root: scroller, rootMargin: '220px 0px' }
      )
    }

    this.pages.forEach((desc, idx) => {
      const card = h('div', `pdf-thumb-card${idx === this.activePageIndex ? ' is-active' : ''}`)
      card.dataset.pageIndex = String(idx)
      card.draggable = true

      const previewWrap = h('div', 'pdf-thumb-preview')
      const dims = displayedPageSizePt(desc)
      const maxThumbW = 132
      const maxThumbH = 176
      const scale = Math.min(maxThumbW / (dims.widthPt || 595), maxThumbH / (dims.heightPt || 842))
      const cssW = Math.max(44, Math.round(dims.widthPt * scale))
      const cssH = Math.max(44, Math.round(dims.heightPt * scale))

      const canvas = document.createElement('canvas')
      canvas.className = 'pdf-thumb-canvas'
      canvas.style.width = `${cssW}px`
      canvas.style.height = `${cssH}px`
      previewWrap.style.width = `${cssW}px`
      previewWrap.style.height = `${cssH}px`
      previewWrap.append(canvas)

      if (desc.source === 'blank') {
        previewWrap.append(h('span', 'pdf-thumb-blank-tag', t('modes.pdf.rail.blankShort')))
      }

      // Quick hover buttons (Rotate CW & Delete)
      const quickBar = h('div', 'pdf-thumb-quick')
      const rotBtn = h('button', 'pdf-thumb-qbtn')
      rotBtn.type = 'button'
      rotBtn.title = t('modes.pdf.rail.rotateCwTitle')
      rotBtn.append(svgIcon('rotateCw', 'ic-xs'))
      rotBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onRotatePage(idx, 90)
      })

      const delBtn = h('button', 'pdf-thumb-qbtn is-danger')
      delBtn.type = 'button'
      delBtn.title =
        this.pages.length > 1
          ? t('modes.pdf.rail.deletePageTitle')
          : t('modes.pdf.rail.cannotDeleteOnlyPage')
      delBtn.disabled = this.pages.length <= 1
      delBtn.append(svgIcon('trash', 'ic-xs'))
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (this.pages.length > 1) this.cb.onDeletePage(idx)
      })

      quickBar.append(rotBtn, delBtn)
      previewWrap.append(quickBar)

      const meta = h('div', 'pdf-thumb-meta')
      meta.append(h('span', 'pdf-thumb-num', String(idx + 1)))
      const effRot = effectivePageRotation(desc)
      if (desc.deltaRotation !== 0) {
        meta.append(h('span', 'pdf-thumb-rot', t('modes.pdf.degrees', { deg: String(effRot) })))
      }

      card.append(previewWrap, meta)

      card.addEventListener('click', () => {
        this.cb.onJumpToPage(idx)
      })

      card.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        void this.openThumbnailContextMenu(idx, { x: e.clientX, y: e.clientY })
      })

      // Drag-and-drop reordering
      card.addEventListener('dragstart', (e) => {
        this.dragFromIndex = idx
        card.classList.add('is-dragging')
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', String(idx))
        }
      })

      card.addEventListener('dragend', () => {
        this.dragFromIndex = null
        card.classList.remove('is-dragging')
        for (const el of this.pageCardEls) {
          el.classList.remove('drop-above', 'drop-below')
        }
      })

      card.addEventListener('dragover', (e) => {
        if (this.dragFromIndex === null || this.dragFromIndex === idx) return
        e.preventDefault()
        const rect = card.getBoundingClientRect()
        const above = e.clientY < rect.top + rect.height / 2
        card.classList.toggle('drop-above', above)
        card.classList.toggle('drop-below', !above)
      })

      card.addEventListener('dragleave', () => {
        card.classList.remove('drop-above', 'drop-below')
      })

      card.addEventListener('drop', (e) => {
        e.preventDefault()
        card.classList.remove('drop-above', 'drop-below')
        const from = this.dragFromIndex
        this.dragFromIndex = null
        if (from === null || from === idx) return
        const rect = card.getBoundingClientRect()
        const above = e.clientY < rect.top + rect.height / 2
        let target = above ? idx : idx + 1
        if (from < target) target -= 1
        if (target !== from) {
          this.cb.onReorderPage(from, Math.max(0, Math.min(this.pages.length - 1, target)))
        }
      })

      this.pageCardEls.push(card)
      scroller.append(card)
      this.thumbObserver?.observe(card)
    })

    wrap.append(bar, scroller)
    this.bodyEl.replaceChildren(wrap)

    requestAnimationFrame(() => {
      const activeEl = this.pageCardEls[this.activePageIndex]
      activeEl?.scrollIntoView({ block: 'nearest' })
    })
  }

  private async openThumbnailContextMenu(
    pageIndex: number,
    anchor: { x: number; y: number }
  ): Promise<void> {
    const canDelete = this.pages.length > 1
    const items: RichMenuItem[] = [
      { id: 'rot-cw', label: t('modes.pdf.menu.rotateCw90'), icon: 'rotateCw', accel: 'R' },
      { id: 'rot-ccw', label: t('modes.pdf.menu.rotateCcw'), icon: 'rotateCcw', accel: 'Shift+R' },
      { separator: true },
      { id: 'move-up', label: t('modes.pdf.rail.movePageUp'), icon: 'arrowUp', enabled: pageIndex > 0 },
      {
        id: 'move-down',
        label: t('modes.pdf.rail.movePageDown'),
        icon: 'chevronDown',
        enabled: pageIndex < this.pages.length - 1
      },
      { id: 'insert-blank', label: t('modes.pdf.menu.insertBlankAfter'), icon: 'plus' },
      { id: 'merge-pdf', label: t('modes.pdf.rail.mergeAfterPage'), icon: 'filePdf' },
      { id: 'extract', label: t('modes.pdf.rail.extractPage'), icon: 'export' },
      { separator: true },
      { id: 'delete', label: t('modes.pdf.rail.deletePage'), icon: 'trash', danger: true, enabled: canDelete }
    ]

    const picked = await showContextMenu(items, anchor)
    if (!picked) return
    if (picked === 'rot-cw') this.cb.onRotatePage(pageIndex, 90)
    else if (picked === 'rot-ccw') this.cb.onRotatePage(pageIndex, -90)
    else if (picked === 'move-up' && pageIndex > 0) this.cb.onReorderPage(pageIndex, pageIndex - 1)
    else if (picked === 'move-down' && pageIndex < this.pages.length - 1)
      this.cb.onReorderPage(pageIndex, pageIndex + 1)
    else if (picked === 'insert-blank') this.cb.onInsertBlankAfter(pageIndex)
    else if (picked === 'merge-pdf') this.cb.onMergePdfAfter(pageIndex)
    else if (picked === 'extract') this.cb.onExtractPage(pageIndex)
    else if (picked === 'delete' && canDelete) this.cb.onDeletePage(pageIndex)
  }

  // ---------------------------------------------------------------------------
  // Tab 3: Notes & Highlights List
  // ---------------------------------------------------------------------------

  private renderNotesTab(): void {
    const wrap = h('div', 'pdf-rail-pane')

    const pageIndexMap = new Map<string, number>()
    this.pages.forEach((p, i) => pageIndexMap.set(p.id, i))

    const visibleAnnots = this.annotations
      .filter((a) => pageIndexMap.has(a.pageId))
      .sort((a, b) => {
        const pa = pageIndexMap.get(a.pageId)!
        const pb = pageIndexMap.get(b.pageId)!
        if (pa !== pb) return pa - pb
        return a.createdAt - b.createdAt
      })

    const topBar = h('div', 'pdf-notes-bar')
    const exportBtn = h('button', 'pdf-notes-export-btn')
    exportBtn.type = 'button'
    exportBtn.disabled = visibleAnnots.length === 0
    exportBtn.append(svgIcon('fileMd', 'ic-xs'), h('span', '', t('modes.pdf.rail.exportNotesMd')))
    exportBtn.addEventListener('click', () => this.cb.onExportNotesMarkdown())
    topBar.append(exportBtn)

    const list = h('div', 'pdf-notes-list')

    if (visibleAnnots.length === 0) {
      list.append(h('div', 'pdf-rail-empty', t('modes.pdf.rail.notesEmpty')))
    } else {
      for (const annot of visibleAnnots) {
        const pIdx = pageIndexMap.get(annot.pageId)!
        const card = h(
          'div',
          `pdf-note-card${annot.id === this.selectedAnnotId ? ' is-selected' : ''}`
        )

        const cardHead = h('div', 'pdf-note-head')
        const leftMeta = h('div', 'pdf-note-meta')
        const dot = h('span', 'pdf-note-dot')
        const colorHex =
          annot.kind === 'stamp'
            ? 'var(--accent)'
            : (PDF_INK_COLORS[annot.color]?.hex ?? PDF_MARKUP_COLORS.yellow.hex)
        dot.style.background = colorHex

        const kindLabel =
          annot.kind === 'highlight'
            ? t('modes.pdf.annot.kind.highlight')
            : annot.kind === 'underline'
              ? t('modes.pdf.annot.kind.underline')
              : annot.kind === 'strikeout'
                ? t('modes.pdf.annot.kind.strikeout')
                : annot.kind === 'freetext'
                  ? t('modes.pdf.annot.kind.freetext')
                  : annot.kind === 'note'
                    ? t('modes.pdf.annot.kind.note')
                    : annot.kind === 'ink'
                      ? t('modes.pdf.annot.kind.ink')
                      : annot.kind === 'stamp'
                        ? annot.label || t('modes.pdf.annot.kind.stamp')
                        : t('modes.pdf.annot.kind.stamp')

        leftMeta.append(dot, h('span', 'pdf-note-kind', kindLabel))

        const rightMeta = h('div', 'pdf-note-right')
        rightMeta.append(
          h('span', 'pdf-note-page', t('modes.pdf.pageAbbrev', { page: String(pIdx + 1) }))
        )

        const delBtn = h('button', 'pdf-note-del')
        delBtn.type = 'button'
        delBtn.title = t('modes.pdf.annot.deleteTitle')
        delBtn.append(svgIcon('trash', 'ic-xs'))
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          this.cb.onDeleteAnnotation(annot.id)
        })
        rightMeta.append(delBtn)

        cardHead.append(leftMeta, rightMeta)
        card.append(cardHead)

        if (
          (annot.kind === 'highlight' || annot.kind === 'underline' || annot.kind === 'strikeout') &&
          annot.quotedText.trim()
        ) {
          const quoteEl = h('blockquote', 'pdf-note-quote', cleanPdfExtractedText(annot.quotedText))
          card.append(quoteEl)
        } else if (annot.kind === 'freetext' && annot.text.trim()) {
          card.append(h('div', 'pdf-note-text', annot.text.trim()))
        }

        if (
          annot.kind === 'highlight' ||
          annot.kind === 'underline' ||
          annot.kind === 'strikeout' ||
          annot.kind === 'note'
        ) {
          const noteInp = h('textarea', 'pdf-note-input')
          noteInp.rows = annot.comment.trim() ? 2 : 1
          noteInp.placeholder = t('modes.pdf.rail.addCommentPlaceholder')
          noteInp.value = annot.comment
          noteInp.setAttribute('data-own-keys', '1')
          noteInp.addEventListener('click', (e) => e.stopPropagation())
          noteInp.addEventListener('change', () => {
            this.cb.onUpdateAnnotationComment(annot.id, noteInp.value)
          })
          card.append(noteInp)
        }

        card.addEventListener('click', () => {
          this.cb.onSelectAnnotation(annot.id, pIdx)
        })

        list.append(card)
      }
    }

    wrap.append(topBar, list)
    this.bodyEl.replaceChildren(wrap)
  }

  dispose(): void {
    this.disconnectThumbObserver()
    this.el.remove()
  }
}
