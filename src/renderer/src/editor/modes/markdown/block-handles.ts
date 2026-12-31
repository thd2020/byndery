import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { t, type MessageKey } from '../../../../../shared/i18n/index.ts'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import { detectFrontmatter } from './rich-blocks'
import { turnBlockInto, type TurnIntoKind } from './smart-edit'

export interface TopLevelBlock {
  from: number
  to: number
  startLine: number
  endLine: number
  name: string
  preview: string
}

function listTopLevelBlocks(state: EditorState): TopLevelBlock[] {
  const doc = state.doc
  const fm = detectFrontmatter(doc)
  const fmTo = fm ? fm.to : -1
  const tree = syntaxTree(state)
  const blocks: TopLevelBlock[] = []

  const cursor = tree.topNode.cursor()
  if (!cursor.firstChild()) return blocks
  do {
    if (cursor.from <= fmTo) continue
    const startLine = doc.lineAt(cursor.from).number
    const endLine = doc.lineAt(Math.max(cursor.from, cursor.to)).number
    const from = doc.line(startLine).from
    const to = doc.line(endLine).to
    const raw = doc.sliceString(from, Math.min(to, from + 80)).replace(/\s+/g, ' ').trim()
    if (!raw) continue
    blocks.push({
      from,
      to,
      startLine,
      endLine,
      name: cursor.name,
      preview: raw.slice(0, 48) + (raw.length > 48 ? '…' : '')
    })
  } while (cursor.nextSibling())

  return blocks
}

function findBlockAtPos(state: EditorState, pos: number): TopLevelBlock | null {
  const blocks = listTopLevelBlocks(state)
  for (const b of blocks) {
    if (pos >= b.from && pos <= b.to) return b
  }
  const lineNo = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length))).number
  for (const b of blocks) {
    if (lineNo >= b.startLine && lineNo <= b.endLine) return b
  }
  return null
}

/** Atomically moves `source` block before or after `target` block in a single CM6 transaction. */
function moveBlockAtomic(
  view: EditorView,
  source: TopLevelBlock,
  target: TopLevelBlock,
  place: 'before' | 'after'
): void {
  if (source.from === target.from && source.to === target.to) return
  const doc = view.state.doc
  const text = doc.sliceString(source.from, source.to)

  // Determine clean removal range (eat trailing blank lines belonging to source so we don't leave double gaps)
  let delFrom = source.from
  let delTo = source.to
  if (delTo < doc.length) {
    let probe = delTo
    while (probe < doc.length && doc.sliceString(probe, probe + 1) === '\n') {
      probe++
      if (probe - delTo >= 2) break
    }
    delTo = probe
  } else if (delFrom > 0) {
    let probe = delFrom
    while (probe > 0 && doc.sliceString(probe - 1, probe) === '\n') {
      probe--
      if (delFrom - probe >= 2) break
    }
    delFrom = probe
  }

  if (place === 'before') {
    const insertPos = target.from
    if (insertPos >= delFrom && insertPos <= delTo) return
    const insertText = `${text}\n\n`
    const changes =
      insertPos < delFrom
        ? [
            { from: insertPos, to: insertPos, insert: insertText },
            { from: delFrom, to: delTo, insert: '' }
          ]
        : [
            { from: delFrom, to: delTo, insert: '' },
            { from: insertPos, to: insertPos, insert: insertText }
          ]
    const finalAnchor = insertPos < delFrom ? insertPos : insertPos - (delTo - delFrom)
    view.dispatch({
      changes,
      selection: { anchor: Math.max(0, finalAnchor) }
    })
  } else {
    const insertPos = target.to
    if (insertPos >= delFrom && insertPos <= delTo) return
    const insertText = `\n\n${text}`
    const changes =
      insertPos < delFrom
        ? [
            { from: insertPos, to: insertPos, insert: insertText },
            { from: delFrom, to: delTo, insert: '' }
          ]
        : [
            { from: delFrom, to: delTo, insert: '' },
            { from: insertPos, to: insertPos, insert: insertText }
          ]
    const finalAnchor = insertPos < delFrom ? insertPos + 2 : insertPos - (delTo - delFrom) + 2
    view.dispatch({
      changes,
      selection: { anchor: Math.max(0, finalAnchor) }
    })
  }
  view.focus()
}

export interface BlockHandlesOptions {
  isVisualMode: () => boolean
  onInsertBelow: (view: EditorView) => void
  notify: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
}

export class BlockHandlesController {
  private handleEl: HTMLElement
  private addBtn: HTMLButtonElement
  private gripBtn: HTMLButtonElement
  private menuEl: HTMLElement | null = null
  private dropLineEl: HTMLElement | null = null
  private ghostEl: HTMLElement | null = null

  private hoveredBlock: TopLevelBlock | null = null
  private menuOpen = false
  private dragging = false
  private activeDragCleanup: (() => void) | null = null
  private paneEl: HTMLElement | null = null
  private view: EditorView | null = null

  private onMouseMove: (e: MouseEvent) => void
  private onMouseLeave: () => void
  private onScroll: () => void
  private onDocDown: (e: MouseEvent) => void

  constructor(private opts: BlockHandlesOptions) {
    this.handleEl = h('div', 'md-block-handles')
    this.handleEl.hidden = true

    this.addBtn = h('button', 'md-bh-btn')
    this.addBtn.type = 'button'
    this.addBtn.title = t('modes.markdown.blockHandles.insertBelow')
    this.addBtn.append(svgIcon('plus', 'ic-xs'))

    this.gripBtn = h('button', 'md-bh-btn md-bh-grip')
    this.gripBtn.type = 'button'
    this.gripBtn.title = t('modes.markdown.blockHandles.gripTip')
    this.gripBtn.append(svgIcon('grip', 'ic-xs'))

    this.handleEl.append(this.addBtn, this.gripBtn)

    this.addBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!this.view || !this.hoveredBlock) return
      const live = this.resolveLiveBlock(this.view, this.hoveredBlock)
      if (!live) {
        this.hideHandle()
        return
      }
      const insertAt = Math.min(live.to, this.view.state.doc.length)
      this.view.dispatch({
        changes: { from: insertAt, to: insertAt, insert: '\n\n' },
        selection: { anchor: insertAt + 2 }
      })
      this.view.focus()
      this.opts.onInsertBelow(this.view)
    })

    this.gripBtn.addEventListener('pointerdown', (e) => this.onGripPointerDown(e))

    this.onMouseMove = (e: MouseEvent) => this.handlePointerHover(e)
    this.onMouseLeave = () => {
      if (!this.menuOpen && !this.dragging) this.hideHandle()
    }
    this.onScroll = () => {
      if (!this.menuOpen && !this.dragging) this.hideHandle()
    }
    this.onDocDown = (e: MouseEvent) => {
      if (this.menuEl && !this.menuEl.contains(e.target as Node) && !this.handleEl.contains(e.target as Node)) {
        this.closeMenu()
      }
    }
  }

  attach(paneEl: HTMLElement, view: EditorView): void {
    this.detach()
    this.paneEl = paneEl
    this.view = view
    this.refreshLocale()
    paneEl.append(this.handleEl)
    paneEl.addEventListener('mousemove', this.onMouseMove)
    paneEl.addEventListener('mouseleave', this.onMouseLeave)
    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
    document.addEventListener('mousedown', this.onDocDown, true)
  }

  refreshLocale(): void {
    this.addBtn.title = t('modes.markdown.blockHandles.insertBelow')
    this.gripBtn.title = t('modes.markdown.blockHandles.gripTip')
    if (this.menuOpen) this.closeMenu()
  }

  detach(): void {
    this.closeMenu()
    this.cleanupDrag()
    if (this.paneEl) {
      this.paneEl.removeEventListener('mousemove', this.onMouseMove)
      this.paneEl.removeEventListener('mouseleave', this.onMouseLeave)
    }
    if (this.view) {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
    }
    document.removeEventListener('mousedown', this.onDocDown, true)
    this.handleEl.remove()
    this.paneEl = null
    this.view = null
  }

  private resolveLiveBlock(view: EditorView, snap: TopLevelBlock): TopLevelBlock | null {
    const docLen = view.state.doc.length
    if (docLen === 0) return null
    const clampedFrom = Math.max(0, Math.min(snap.from, docLen))
    return findBlockAtPos(view.state, clampedFrom)
  }

  private hideHandle(): void {
    this.handleEl.hidden = true
    this.hoveredBlock = null
  }

  private handlePointerHover(e: MouseEvent): void {
    if (!this.view || !this.paneEl || !this.opts.isVisualMode()) {
      this.hideHandle()
      return
    }
    if (this.menuOpen || this.dragging) return
    if (this.handleEl.contains(e.target as Node)) return

    const contentEl = this.view.contentDOM
    const contentRect = contentEl.getBoundingClientRect()
    const paneRect = this.paneEl.getBoundingClientRect()

    if (e.clientY < paneRect.top || e.clientY > paneRect.bottom) {
      this.hideHandle()
      return
    }

    const padLeft = parseFloat(getComputedStyle(contentEl).paddingLeft) || 0
    const textLeftInPane = contentRect.left - paneRect.left + padLeft
    // Never overlap content text when the editor pane is too narrow to afford a left gutter.
    if (textLeftInPane < 44) {
      this.hideHandle()
      return
    }

    // Probe a point inside the content column at the cursor's Y coordinate
    const probeX = Math.max(contentRect.left + padLeft + 4, Math.min(e.clientX, contentRect.right - 32))
    const pos = this.view.posAtCoords({ x: probeX, y: e.clientY })
    if (pos == null) {
      this.hideHandle()
      return
    }

    const block = findBlockAtPos(this.view.state, pos)
    if (!block) {
      this.hideHandle()
      return
    }

    const lineCoords = this.view.coordsAtPos(block.from)
    if (!lineCoords) {
      this.hideHandle()
      return
    }

    this.hoveredBlock = block
    const handleLeft = Math.max(4, textLeftInPane - 44)
    const handleTop = Math.max(4, lineCoords.top - paneRect.top + 1)
    this.handleEl.style.left = `${Math.round(handleLeft)}px`
    this.handleEl.style.top = `${Math.round(handleTop)}px`
    this.handleEl.hidden = false
  }

  private onGripPointerDown(e: PointerEvent): void {
    if (e.button !== 0 || !this.view || !this.paneEl || !this.hoveredBlock) return
    e.preventDefault()
    e.stopPropagation()

    const view = this.view
    const paneEl = this.paneEl
    const sourceBlock = this.hoveredBlock
    const startX = e.clientX
    const startY = e.clientY
    let startedDrag = false
    let dropTarget: { block: TopLevelBlock; place: 'before' | 'after' } | null = null

    const onMove = (ev: PointerEvent): void => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY)
      if (!startedDrag && dist > 4) {
        startedDrag = true
        this.dragging = true
        this.closeMenu()
        this.ghostEl = h('div', 'md-drag-ghost', sourceBlock.preview)
        document.body.append(this.ghostEl)
        this.dropLineEl = h('div', 'md-drop-indicator')
        paneEl.append(this.dropLineEl)
      }
      if (!startedDrag) return

      if (this.ghostEl) {
        this.ghostEl.style.left = `${ev.clientX + 14}px`
        this.ghostEl.style.top = `${ev.clientY - 12}px`
      }

      // Compute nearest top-level block boundary
      const blocks = listTopLevelBlocks(view.state)
      const paneRect = paneEl.getBoundingClientRect()
      const contentRect = view.contentDOM.getBoundingClientRect()

      let bestDist = Infinity
      let best: { block: TopLevelBlock; place: 'before' | 'after'; y: number } | null = null

      for (const b of blocks) {
        if (b.from === sourceBlock.from && b.to === sourceBlock.to) continue
        const topC = view.coordsAtPos(b.from)
        const botC = view.coordsAtPos(b.to)
        if (!topC || !botC) continue
        const dTop = Math.abs(ev.clientY - topC.top)
        if (dTop < bestDist) {
          bestDist = dTop
          best = { block: b, place: 'before', y: topC.top }
        }
        const dBot = Math.abs(ev.clientY - botC.bottom)
        if (dBot < bestDist) {
          bestDist = dBot
          best = { block: b, place: 'after', y: botC.bottom }
        }
      }

      if (best && this.dropLineEl) {
        dropTarget = { block: best.block, place: best.place }
        this.dropLineEl.style.top = `${Math.round(best.y - paneRect.top)}px`
        this.dropLineEl.style.left = `${Math.round(Math.max(16, contentRect.left - paneRect.left + 20))}px`
        this.dropLineEl.style.width = `${Math.round(Math.max(120, contentRect.width - 40))}px`
        this.dropLineEl.hidden = false
      } else if (this.dropLineEl) {
        dropTarget = null
        this.dropLineEl.hidden = true
      }
    }

    const removeDragListeners = (): void => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('blur', onCancel)
      if (this.activeDragCleanup === removeDragListeners) this.activeDragCleanup = null
    }

    const onCancel = (): void => {
      removeDragListeners()
      this.cleanupDrag()
    }

    const onUp = (): void => {
      removeDragListeners()
      this.cleanupDrag()

      if (!view.dom.isConnected) return
      const liveSource = this.resolveLiveBlock(view, sourceBlock)
      if (!liveSource) return

      if (startedDrag) {
        if (dropTarget) {
          const liveTarget = this.resolveLiveBlock(view, dropTarget.block)
          if (liveTarget) moveBlockAtomic(view, liveSource, liveTarget, dropTarget.place)
        }
      } else {
        this.openBlockMenu(liveSource)
      }
    }

    this.activeDragCleanup?.()
    this.activeDragCleanup = removeDragListeners
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('blur', onCancel)
  }

  private cleanupDrag(): void {
    this.activeDragCleanup?.()
    this.activeDragCleanup = null
    this.dragging = false
    this.ghostEl?.remove()
    this.ghostEl = null
    this.dropLineEl?.remove()
    this.dropLineEl = null
  }

  private closeMenu(): void {
    this.menuOpen = false
    this.menuEl?.remove()
    this.menuEl = null
  }

  private openBlockMenu(block: TopLevelBlock): void {
    if (!this.view) return
    const view = this.view
    this.closeMenu()
    this.menuOpen = true

    const menu = h('div', 'md-block-menu')
    menu.setAttribute('data-own-keys', '1')
    const addAction = (label: string, iconName: Parameters<typeof svgIcon>[0], fn: () => void, danger = false): void => {
      const btn = h('button', `md-bm-item${danger ? ' is-danger' : ''}`)
      btn.type = 'button'
      btn.append(svgIcon(iconName, 'ic-xs'), h('span', '', label))
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.closeMenu()
        fn()
      })
      menu.append(btn)
    }

    // Turn Into quick strip
    const turnHead = h('div', 'md-bm-section', t('modes.markdown.turnInto'))
    const turnGrid = h('div', 'md-bm-turn-grid')
    const quickTurns: ReadonlyArray<[TurnIntoKind, MessageKey]> = [
      ['paragraph', 'modes.markdown.blockHandles.turnText'],
      ['h1', 'modes.markdown.blockHandles.turnH1'],
      ['h2', 'modes.markdown.blockHandles.turnH2'],
      ['h3', 'modes.markdown.blockHandles.turnH3'],
      ['bullet', 'modes.markdown.blockHandles.turnList'],
      ['task', 'modes.markdown.blockHandles.turnTask'],
      ['quote', 'modes.markdown.blockHandles.turnQuote'],
      ['callout', 'modes.markdown.block.callout']
    ]
    for (const [kind, lblKey] of quickTurns) {
      const b = h('button', 'md-bm-chip', t(lblKey))
      b.type = 'button'
      b.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.closeMenu()
        const live = this.resolveLiveBlock(view, block)
        if (live) turnBlockInto(view, kind, live.from, live.to)
      })
      turnGrid.append(b)
    }
    menu.append(turnHead, turnGrid, h('div', 'md-bm-sep'))

    addAction(t('modes.markdown.blockHandles.duplicate'), 'copy', () => {
      const live = this.resolveLiveBlock(view, block)
      if (!live) return
      const text = view.state.doc.sliceString(live.from, live.to)
      view.dispatch({
        changes: { from: live.to, to: live.to, insert: `\n\n${text}` },
        selection: { anchor: live.to + 2 }
      })
      view.focus()
    })

    addAction(t('modes.markdown.blockHandles.copyMarkdown'), 'code', () => {
      const live = this.resolveLiveBlock(view, block)
      if (!live) return
      api.clipboard.write(view.state.doc.sliceString(live.from, live.to))
      this.opts.notify(t('modes.markdown.blockHandles.copiedMarkdown'), 'info')
    })

    const allBlocks = listTopLevelBlocks(view.state)
    const idx = allBlocks.findIndex((b) => b.from === block.from && b.to === block.to)
    if (idx > 0) {
      addAction(t('modes.markdown.blockHandles.moveUp'), 'arrowUp', () => {
        const curBlocks = listTopLevelBlocks(view.state)
        const live = this.resolveLiveBlock(view, block)
        if (!live) return
        const curIdx = curBlocks.findIndex((b) => b.from === live.from && b.to === live.to)
        if (curIdx > 0) moveBlockAtomic(view, live, curBlocks[curIdx - 1], 'before')
      })
    }
    if (idx >= 0 && idx < allBlocks.length - 1) {
      addAction(t('modes.markdown.blockHandles.moveDown'), 'chevronDown', () => {
        const curBlocks = listTopLevelBlocks(view.state)
        const live = this.resolveLiveBlock(view, block)
        if (!live) return
        const curIdx = curBlocks.findIndex((b) => b.from === live.from && b.to === live.to)
        if (curIdx >= 0 && curIdx < curBlocks.length - 1) moveBlockAtomic(view, live, curBlocks[curIdx + 1], 'after')
      })
    }

    menu.append(h('div', 'md-bm-sep'))

    addAction(
      t('modes.markdown.blockHandles.deleteBlock'),
      'trash',
      () => {
        const live = this.resolveLiveBlock(view, block)
        if (!live) return
        const doc = view.state.doc
        let delFrom = live.from
        let delTo = live.to
        if (delTo < doc.length) {
          let p = delTo
          while (p < doc.length && doc.sliceString(p, p + 1) === '\n' && p - delTo < 2) p++
          delTo = p
        } else if (delFrom > 0) {
          let p = delFrom
          while (p > 0 && doc.sliceString(p - 1, p) === '\n' && delFrom - p < 2) p--
          delFrom = p
        }
        view.dispatch({ changes: { from: delFrom, to: delTo, insert: '' } })
        view.focus()
      },
      true
    )

    document.body.append(menu)
    const r = this.gripBtn.getBoundingClientRect()
    const left = Math.max(8, Math.min(r.right + 6, window.innerWidth - 220))
    const top = Math.max(8, Math.min(r.top, window.innerHeight - (menu.offsetHeight || 260) - 8))
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
    this.menuEl = menu
  }

  dispose(): void {
    this.detach()
  }
}
