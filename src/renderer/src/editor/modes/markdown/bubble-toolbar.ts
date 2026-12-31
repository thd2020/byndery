import { syntaxTree } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView, type ViewUpdate } from '@codemirror/view'
import { t, type MessageKey } from '../../../../../shared/i18n/index.ts'
import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import { toggleInlineWrap, turnBlockInto, wrapLink, type TurnIntoKind } from './smart-edit'

const TURN_INTO_OPTIONS: ReadonlyArray<{ kind: TurnIntoKind; labelKey: MessageKey }> = [
  { kind: 'paragraph', labelKey: 'modes.markdown.block.paragraph' },
  { kind: 'h1', labelKey: 'modes.markdown.block.heading1' },
  { kind: 'h2', labelKey: 'modes.markdown.block.heading2' },
  { kind: 'h3', labelKey: 'modes.markdown.block.heading3' },
  { kind: 'bullet', labelKey: 'modes.markdown.block.bulletList' },
  { kind: 'ordered', labelKey: 'modes.markdown.block.numberedList' },
  { kind: 'task', labelKey: 'modes.markdown.block.taskList' },
  { kind: 'quote', labelKey: 'modes.markdown.block.blockquote' },
  { kind: 'callout', labelKey: 'modes.markdown.block.callout' }
]

export class BubbleToolbarController {
  private barEl: HTMLElement | null = null
  private dropdownEl: HTMLElement | null = null
  private view: EditorView | null = null
  private linkMode = false
  private mouseDragging = false
  private attached = false
  private buttons = new Map<string, HTMLButtonElement>()
  private onDocMouseDown: (e: MouseEvent) => void
  private onWinMouseUp: () => void
  private onWinBlur: () => void
  private onKeyDown: (e: KeyboardEvent) => void

  constructor(private isVisualMode: () => boolean) {
    this.onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (this.barEl?.contains(target) || this.dropdownEl?.contains(target)) return
      this.closeDropdown()
      if (this.linkMode) {
        this.linkMode = false
        this.hide()
      }
    }
    this.onWinMouseUp = () => {
      if (!this.mouseDragging) return
      this.mouseDragging = false
      if (this.view && this.view.dom.isConnected) {
        queueMicrotask(() => {
          if (this.view) this.refresh(this.view)
        })
      }
    }
    this.onWinBlur = () => {
      this.mouseDragging = false
      if (!this.linkMode) this.hide()
    }
    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.barEl) {
        this.closeDropdown()
        this.linkMode = false
        this.hide()
      }
    }
  }

  attach(): void {
    if (this.attached) return
    this.attached = true
    document.addEventListener('mousedown', this.onDocMouseDown, true)
    window.addEventListener('mouseup', this.onWinMouseUp, true)
    window.addEventListener('blur', this.onWinBlur)
    document.addEventListener('keydown', this.onKeyDown, true)
  }

  detach(): void {
    this.hide()
    this.mouseDragging = false
    this.view = null
    if (!this.attached) return
    this.attached = false
    document.removeEventListener('mousedown', this.onDocMouseDown, true)
    window.removeEventListener('mouseup', this.onWinMouseUp, true)
    window.removeEventListener('blur', this.onWinBlur)
    document.removeEventListener('keydown', this.onKeyDown, true)
  }

  hide(): void {
    this.closeDropdown()
    this.linkMode = false
    this.barEl?.remove()
    this.barEl = null
    this.buttons.clear()
  }

  private closeDropdown(): void {
    this.dropdownEl?.remove()
    this.dropdownEl = null
  }

  private isWrapped(view: EditorView, marker: string): boolean {
    const { from, to } = view.state.selection.main
    const doc = view.state.doc
    const sel = doc.sliceString(from, to)
    if (sel.length >= marker.length * 2 && sel.startsWith(marker) && sel.endsWith(marker)) return true
    const before = doc.sliceString(Math.max(0, from - marker.length), from)
    const after = doc.sliceString(to, Math.min(doc.length, to + marker.length))
    return before === marker && after === marker
  }

  private inCodeBlock(view: EditorView, pos: number): boolean {
    let node = syntaxTree(view.state).resolveInner(pos, 1)
    while (node) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return true
      if (!node.parent) break
      node = node.parent
    }
    return false
  }

  private buildBar(view: EditorView): HTMLElement {
    const bar = h('div', 'md-bubble-toolbar')
    bar.setAttribute('role', 'toolbar')
    bar.setAttribute('aria-label', t('modes.markdown.bubble.toolbarAria'))

    if (this.linkMode) {
      bar.setAttribute('data-own-keys', '1')
      const form = h('div', 'md-bubble-link-row')
      const input = h('input', 'md-bubble-link-input')
      input.setAttribute('data-own-keys', '1')
      input.type = 'url'
      input.placeholder = t('modes.markdown.bubble.linkPlaceholder')

      const applyBtn = h('button', 'md-bubble-link-apply', t('common.apply'))
      applyBtn.type = 'button'
      const cancelBtn = h('button', 'md-bubble-btn')
      cancelBtn.type = 'button'
      cancelBtn.title = t('common.cancel')
      cancelBtn.append(svgIcon('close', 'ic-xs'))

      const commit = (): void => {
        const url = input.value.trim()
        this.linkMode = false
        this.hide()
        if (url) wrapLink(view, url)
        else view.focus()
      }

      applyBtn.addEventListener('click', commit)
      cancelBtn.addEventListener('click', () => {
        this.linkMode = false
        this.hide()
        view.focus()
      })
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          this.linkMode = false
          this.hide()
          view.focus()
        }
      })

      form.append(input, applyBtn, cancelBtn)
      bar.append(form)
      queueMicrotask(() => input.focus())
      return bar
    }

    // Turn Into dropdown trigger
    const turnBtn = h('button', 'md-bubble-btn md-bubble-turn')
    turnBtn.type = 'button'
    turnBtn.title = t('modes.markdown.bubble.turnIntoTip')
    turnBtn.append(h('span', '', t('modes.markdown.turnInto')), svgIcon('chevronDown', 'ic-xs'))
    turnBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.toggleTurnDropdown(turnBtn, view)
    })
    bar.append(turnBtn, h('span', 'md-bubble-sep'))

    const addFmtBtn = (
      id: string,
      title: string,
      content: HTMLElement | SVGSVGElement | string,
      onClick: () => void
    ): void => {
      const btn = h('button', 'md-bubble-btn')
      btn.type = 'button'
      btn.title = title
      if (typeof content === 'string') btn.textContent = content
      else btn.append(content)
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        onClick()
        if (!this.linkMode) this.updateActiveStates(view)
      })
      this.buttons.set(id, btn)
      bar.append(btn)
    }

    addFmtBtn('bold', t('modes.markdown.bubble.bold'), svgIcon('bold', 'ic-xs'), () => toggleInlineWrap(view, '**'))
    addFmtBtn('italic', t('modes.markdown.bubble.italic'), svgIcon('italic', 'ic-xs'), () => toggleInlineWrap(view, '*'))
    addFmtBtn('strike', t('modes.markdown.bubble.strike'), svgIcon('strike', 'ic-xs'), () => toggleInlineWrap(view, '~~'))
    addFmtBtn('code', t('modes.markdown.bubble.inlineCode'), svgIcon('code', 'ic-xs'), () => toggleInlineWrap(view, '`'))
    addFmtBtn('highlight', t('modes.markdown.bubble.highlight'), h('span', 'md-bubble-hi-glyph', 'H'), () => toggleInlineWrap(view, '=='))
    addFmtBtn('link', t('modes.markdown.bubble.insertLink'), svgIcon('link', 'ic-xs'), () => {
      this.linkMode = true
      this.closeDropdown()
      this.rebuildAndPosition(view)
    })
    addFmtBtn('math', t('modes.markdown.bubble.inlineMath'), svgIcon('math', 'ic-xs'), () => toggleInlineWrap(view, '$'))

    return bar
  }

  private toggleTurnDropdown(anchor: HTMLElement, view: EditorView): void {
    if (this.dropdownEl) {
      this.closeDropdown()
      return
    }
    const menu = h('div', 'md-bubble-dropdown')
    menu.setAttribute('data-own-keys', '1')
    for (const opt of TURN_INTO_OPTIONS) {
      const item = h('button', 'md-bubble-drop-item', t(opt.labelKey))
      item.type = 'button'
      item.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.closeDropdown()
        turnBlockInto(view, opt.kind)
        this.refresh(view)
      })
      menu.append(item)
    }
    document.body.append(menu)
    const r = anchor.getBoundingClientRect()
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 170))}px`
    menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 6)}px`
    this.dropdownEl = menu
  }

  private countEmphasisRun(view: EditorView, ch: '*' | '_'): number {
    const { from, to } = view.state.selection.main
    const doc = view.state.doc
    const sel = doc.sliceString(from, to)

    let outBefore = 0
    while (outBefore < 3 && from - outBefore > 0 && doc.sliceString(from - outBefore - 1, from - outBefore) === ch) {
      outBefore++
    }
    let outAfter = 0
    while (outAfter < 3 && to + outAfter < doc.length && doc.sliceString(to + outAfter, to + outAfter + 1) === ch) {
      outAfter++
    }
    const outer = Math.min(outBefore, outAfter)

    let inStart = 0
    while (inStart < 3 && inStart < sel.length && sel[inStart] === ch) inStart++
    let inEnd = 0
    while (inEnd < 3 && inEnd < sel.length && sel[sel.length - 1 - inEnd] === ch) inEnd++
    const inner = sel.length > inStart + inEnd ? Math.min(inStart, inEnd) : 0

    return outer + inner
  }

  private updateActiveStates(view: EditorView): void {
    const starRun = this.countEmphasisRun(view, '*')
    const underRun = this.countEmphasisRun(view, '_')
    const isBold = starRun >= 2 || underRun >= 2
    const isItalic = starRun % 2 === 1 || underRun % 2 === 1
    this.buttons.get('bold')?.classList.toggle('is-active', isBold)
    this.buttons.get('italic')?.classList.toggle('is-active', isItalic)
    this.buttons.get('strike')?.classList.toggle('is-active', this.isWrapped(view, '~~'))
    this.buttons.get('code')?.classList.toggle('is-active', this.isWrapped(view, '`'))
    this.buttons.get('highlight')?.classList.toggle('is-active', this.isWrapped(view, '=='))
    this.buttons.get('math')?.classList.toggle('is-active', this.isWrapped(view, '$'))
  }

  private rebuildAndPosition(view: EditorView): void {
    this.barEl?.remove()
    this.buttons.clear()
    this.barEl = this.buildBar(view)
    document.body.append(this.barEl)
    if (!this.linkMode) this.updateActiveStates(view)
    this.positionBar(view)
  }

  private positionBar(view: EditorView): void {
    if (!this.barEl) return
    const sel = view.state.selection.main
    const vp = view.viewport
    const clampedFrom = Math.max(sel.from, vp.from)
    const clampedTo = Math.min(sel.to, vp.to)
    const start = view.coordsAtPos(sel.from) ?? view.coordsAtPos(clampedFrom)
    const end = view.coordsAtPos(sel.to) ?? view.coordsAtPos(clampedTo)
    const head = view.coordsAtPos(sel.head)
    const anchor = start ?? end ?? head
    if (!anchor) {
      this.hide()
      return
    }

    const scrollRect = view.scrollDOM.getBoundingClientRect()
    const contentRect = view.contentDOM.getBoundingClientRect()
    const barW = this.barEl.offsetWidth || 320
    const barH = this.barEl.offsetHeight || 34

    const rawTop = start && end ? Math.min(start.top, end.top) : anchor.top
    const rawBottom = start && end ? Math.max(start.bottom, end.bottom) : anchor.bottom
    const visTop = Math.max(scrollRect.top, Math.min(rawTop, scrollRect.bottom))
    const visBottom = Math.max(scrollRect.top, Math.min(rawBottom, scrollRect.bottom))

    const isMultiLine = !!(start && end && Math.abs(end.top - start.top) > 8)
    const centerX = isMultiLine
      ? head && head.top >= scrollRect.top && head.bottom <= scrollRect.bottom
        ? (head.left + head.right) / 2
        : (Math.max(scrollRect.left, contentRect.left) + Math.min(scrollRect.right, contentRect.right)) / 2
      : start && end
        ? (start.left + end.right) / 2
        : (anchor.left + anchor.right) / 2

    const maxLeft = Math.max(10, window.innerWidth - barW - 10)
    const maxTop = Math.max(10, window.innerHeight - barH - 10)
    const left = Math.max(10, Math.min(centerX - barW / 2, maxLeft))
    const topAbove = visTop - barH - 8
    const preferredTop = topAbove >= 10 ? topAbove : visBottom + 8
    const top = Math.max(10, Math.min(preferredTop, maxTop))
    this.barEl.style.left = `${Math.round(left)}px`
    this.barEl.style.top = `${Math.round(top)}px`
  }

  private refresh(view: EditorView): void {
    this.view = view
    if (!this.attached && view.dom.isConnected) this.attach()
    if (!this.isVisualMode() || this.mouseDragging) {
      if (!this.linkMode) this.hide()
      return
    }
    if (this.linkMode) return

    const sel = view.state.selection.main
    if (sel.empty || !view.hasFocus || this.inCodeBlock(view, sel.from)) {
      this.hide()
      return
    }

    const selectedText = view.state.doc.sliceString(sel.from, sel.to)
    if (!selectedText.trim()) {
      this.hide()
      return
    }

    if (!this.barEl) {
      this.rebuildAndPosition(view)
    } else {
      this.updateActiveStates(view)
      this.positionBar(view)
    }
  }

  extension(): Extension {
    return [
      EditorView.updateListener.of((u: ViewUpdate) => {
        if (u.selectionSet || u.docChanged || u.focusChanged || u.geometryChanged) {
          this.refresh(u.view)
        }
      }),
      EditorView.domEventHandlers({
        mousedown: (e) => {
          if (e.button === 0) {
            this.mouseDragging = true
            if (!this.linkMode) this.hide()
          }
          return false
        },
        scroll: () => {
          if (this.barEl && !this.linkMode) this.hide()
          return false
        }
      })
    ]
  }

  dispose(): void {
    this.detach()
  }
}
