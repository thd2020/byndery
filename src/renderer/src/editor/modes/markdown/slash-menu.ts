import { Prec, type Extension } from '@codemirror/state'
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view'
import { t, type MessageKey } from '../../../../../shared/i18n/index.ts'
import { h } from '../../../bridge'
import { svgIcon, type IconName } from '../../../icons'
import { setMermaidViewEffect } from './live-preview'
import { generateTocMarkdown } from './outline'
import { isInsideCodeOrFrontmatter } from './smart-edit'

export interface SlashItem {
  id: string
  label: string
  description: string
  category: string
  icon: IconName
  keywords: string[]
  apply: (view: EditorView, from: number, to: number) => void
}

interface SlashItemDef {
  id: string
  labelKey: MessageKey
  descriptionKey: MessageKey
  categoryKey: MessageKey
  icon: IconName
  keywords: string[]
  apply: (view: EditorView, from: number, to: number) => void
}

function nextFootnoteNumber(docText: string): number {
  let max = 0
  const re = /\[\^(\d+)\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(docText)) !== null) {
    const n = parseInt(m[1], 10)
    if (n > max) max = n
  }
  return max + 1
}

function replaceWithCursor(view: EditorView, from: number, to: number, text: string, cursorOffset: number): void {
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + cursorOffset }
  })
  view.focus()
}

const SLASH_ITEM_DEFS: ReadonlyArray<SlashItemDef> = [
  {
    id: 'h1',
    labelKey: 'modes.markdown.block.heading1',
    descriptionKey: 'modes.markdown.slash.h1Desc',
    categoryKey: 'modes.markdown.slash.category.headings',
    icon: 'font',
    keywords: ['h1', 'title', 'header', '#'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '# ', 2)
  },
  {
    id: 'h2',
    labelKey: 'modes.markdown.block.heading2',
    descriptionKey: 'modes.markdown.slash.h2Desc',
    categoryKey: 'modes.markdown.slash.category.headings',
    icon: 'font',
    keywords: ['h2', 'subtitle', 'header', '##'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '## ', 3)
  },
  {
    id: 'h3',
    labelKey: 'modes.markdown.block.heading3',
    descriptionKey: 'modes.markdown.slash.h3Desc',
    categoryKey: 'modes.markdown.slash.category.headings',
    icon: 'font',
    keywords: ['h3', 'subheading', 'header', '###'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '### ', 4)
  },
  {
    id: 'bullet',
    labelKey: 'modes.markdown.block.bulletList',
    descriptionKey: 'modes.markdown.slash.bulletDesc',
    categoryKey: 'modes.markdown.slash.category.lists',
    icon: 'list',
    keywords: ['ul', 'bullet', 'list', 'item', '-'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '- ', 2)
  },
  {
    id: 'ordered',
    labelKey: 'modes.markdown.block.numberedList',
    descriptionKey: 'modes.markdown.slash.orderedDesc',
    categoryKey: 'modes.markdown.slash.category.lists',
    icon: 'list',
    keywords: ['ol', 'ordered', 'number', '1.'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '1. ', 3)
  },
  {
    id: 'task',
    labelKey: 'modes.markdown.block.taskList',
    descriptionKey: 'modes.markdown.slash.taskDesc',
    categoryKey: 'modes.markdown.slash.category.lists',
    icon: 'checklist',
    keywords: ['todo', 'task', 'check', 'checkbox'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '- [ ] ', 6)
  },
  {
    id: 'table',
    labelKey: 'modes.markdown.slash.tableLabel',
    descriptionKey: 'modes.markdown.slash.tableDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'table',
    keywords: ['table', 'grid', 'spreadsheet', 'columns'],
    apply: (v, from, to) => {
      const tpl =
        '| Column 1 | Column 2 | Column 3 |\n' +
        '| :------- | :------- | :------- |\n' +
        '| Cell 1   | Cell 2   | Cell 3   |\n' +
        '| Cell 4   | Cell 5   | Cell 6   |\n'
      replaceWithCursor(v, from, to, tpl, 2)
      // Enter the first header cell of the newly rendered interactive table widget cleanly.
      requestAnimationFrame(() => {
        if (!v.dom.isConnected) return
        const cell = v.dom.querySelector<HTMLElement>(`.md-table-widget[data-from="${from}"] .md-tbl-cell`)
        cell?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
    }
  },
  {
    id: 'callout-note',
    labelKey: 'modes.markdown.slash.calloutNoteLabel',
    descriptionKey: 'modes.markdown.slash.calloutNoteDesc',
    categoryKey: 'modes.markdown.slash.category.blocks',
    icon: 'callout',
    keywords: ['callout', 'note', 'info', 'alert', 'admonition'],
    apply: (v, from, to) => {
      const tpl = '> [!NOTE]\n> '
      replaceWithCursor(v, from, to, tpl, tpl.length)
    }
  },
  {
    id: 'callout-tip',
    labelKey: 'modes.markdown.slash.calloutTipLabel',
    descriptionKey: 'modes.markdown.slash.calloutTipDesc',
    categoryKey: 'modes.markdown.slash.category.blocks',
    icon: 'sparkle',
    keywords: ['callout', 'tip', 'hint', 'success', 'alert'],
    apply: (v, from, to) => {
      const tpl = '> [!TIP]\n> '
      replaceWithCursor(v, from, to, tpl, tpl.length)
    }
  },
  {
    id: 'callout-warning',
    labelKey: 'modes.markdown.slash.calloutWarningLabel',
    descriptionKey: 'modes.markdown.slash.calloutWarningDesc',
    categoryKey: 'modes.markdown.slash.category.blocks',
    icon: 'warning',
    keywords: ['callout', 'warning', 'caution', 'danger', 'alert'],
    apply: (v, from, to) => {
      const tpl = '> [!WARNING]\n> '
      replaceWithCursor(v, from, to, tpl, tpl.length)
    }
  },
  {
    id: 'code',
    labelKey: 'modes.markdown.slash.codeLabel',
    descriptionKey: 'modes.markdown.slash.codeDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'code',
    keywords: ['code', 'fence', 'snippet', 'pre', '```'],
    apply: (v, from, to) => {
      const tpl = '```typescript\n\n```'
      replaceWithCursor(v, from, to, tpl, 14)
    }
  },
  {
    id: 'math',
    labelKey: 'modes.markdown.slash.mathLabel',
    descriptionKey: 'modes.markdown.slash.mathDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'math',
    keywords: ['math', 'latex', 'katex', 'equation', 'formula', '$$'],
    apply: (v, from, to) => {
      const tpl = '$$\nE = mc^2\n$$'
      replaceWithCursor(v, from, to, tpl, 3)
    }
  },
  {
    id: 'mermaid',
    labelKey: 'modes.markdown.slash.mermaidLabel',
    descriptionKey: 'modes.markdown.slash.mermaidDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'diagram',
    keywords: ['mermaid', 'diagram', 'flowchart', 'chart', 'graph'],
    apply: (v, from, to) => {
      const tpl = '```mermaid\nflowchart LR\n  A[Start] --> B[Process] --> C[Done]\n```'
      replaceWithCursor(v, from, to, tpl, 11)
      const startLine = v.state.doc.lineAt(Math.min(from, v.state.doc.length)).number
      v.dispatch({ effects: setMermaidViewEffect.of({ line: startLine, mode: 'split' }) })
    }
  },
  {
    id: 'quote',
    labelKey: 'modes.markdown.block.blockquote',
    descriptionKey: 'modes.markdown.slash.quoteDesc',
    categoryKey: 'modes.markdown.slash.category.blocks',
    icon: 'quote',
    keywords: ['quote', 'blockquote', 'citation', '>'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '> ', 2)
  },
  {
    id: 'hr',
    labelKey: 'modes.markdown.slash.dividerLabel',
    descriptionKey: 'modes.markdown.slash.dividerDesc',
    categoryKey: 'modes.markdown.slash.category.blocks',
    icon: 'minimize',
    keywords: ['divider', 'hr', 'rule', 'line', 'separator', '---'],
    apply: (v, from, to) => replaceWithCursor(v, from, to, '---\n\n', 5)
  },
  {
    id: 'footnote',
    labelKey: 'modes.markdown.slash.footnoteLabel',
    descriptionKey: 'modes.markdown.slash.footnoteDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'link',
    keywords: ['footnote', 'ref', 'citation', '[^'],
    apply: (v, from, to) => {
      const docText = v.state.doc.toString()
      const num = nextFootnoteNumber(docText)
      const ref = `[^${num}]`
      const docLen = v.state.doc.length
      const suffixPrefix = docText.endsWith('\n\n') ? '' : docText.endsWith('\n') ? '\n' : '\n\n'
      const def = `${suffixPrefix}[^${num}]: `
      const targetAnchor = docLen - (to - from) + ref.length + def.length
      v.dispatch({
        changes: [
          { from, to, insert: ref },
          { from: docLen, to: docLen, insert: def }
        ],
        selection: { anchor: targetAnchor },
        effects: EditorView.scrollIntoView(targetAnchor, { y: 'center' })
      })
      v.focus()
    }
  },
  {
    id: 'toc',
    labelKey: 'modes.markdown.slash.tocLabel',
    descriptionKey: 'modes.markdown.slash.tocDesc',
    categoryKey: 'modes.markdown.slash.category.rich',
    icon: 'outline',
    keywords: ['toc', 'contents', 'index', 'outline'],
    apply: (v, from, to) => {
      const tocBody = generateTocMarkdown(v.state.doc.toString())
      const block = tocBody ? `<!-- toc -->\n\n${tocBody}\n\n<!-- /toc -->\n` : `<!-- toc -->\n<!-- /toc -->\n`
      replaceWithCursor(v, from, to, block, block.length)
    }
  }
]

export function getSlashItems(): SlashItem[] {
  return SLASH_ITEM_DEFS.map((def) => ({
    id: def.id,
    label: t(def.labelKey),
    description: t(def.descriptionKey),
    category: t(def.categoryKey),
    icon: def.icon,
    keywords: def.keywords,
    apply: def.apply
  }))
}

function fuzzyScore(query: string, item: SlashItem): number {
  if (!query) return 1
  const q = query.toLowerCase()
  const label = item.label.toLowerCase()
  if (label.startsWith(q)) return 100
  if (item.keywords.some((k) => k.startsWith(q))) return 90
  if (label.includes(q)) return 70
  if (item.keywords.some((k) => k.includes(q)) || item.description.toLowerCase().includes(q)) return 50
  // Subsequence fuzzy match
  let qi = 0
  for (let i = 0; i < label.length && qi < q.length; i++) {
    if (label[i] === q[qi]) qi++
  }
  return qi === q.length ? 25 : 0
}

export class SlashMenuController {
  private menuEl: HTMLElement | null = null
  private listEl: HTMLElement | null = null
  private view: EditorView | null = null
  private active = false
  private programmatic = false
  private slashFrom = -1
  private slashTo = -1
  private dismissedSlashFrom = -1
  private filtered: SlashItem[] = []
  private selectedIndex = 0
  private posRaf: number | null = null
  private onOutsideDown: (e: MouseEvent) => void

  constructor(private isVisualMode: () => boolean) {
    this.onOutsideDown = (e: MouseEvent) => {
      if (this.menuEl && !this.menuEl.contains(e.target as Node)) {
        this.close(true)
      }
    }
  }

  isOpen(): boolean {
    return this.active
  }

  /** Programmatically opens the slash menu at the current cursor (e.g. Ctrl+/ or `+` block handle). */
  openAtCursor(view: EditorView): void {
    if (!view.dom.isConnected) return
    const sel = view.state.selection.main
    const pos = sel.head
    if (isInsideCodeOrFrontmatter(view.state, pos)) return
    if (!sel.empty) {
      view.dispatch({ selection: { anchor: pos } })
    }
    if (!view.hasFocus) view.focus()
    this.view = view
    this.programmatic = true
    this.dismissedSlashFrom = -1
    this.selectedIndex = 0
    this.slashFrom = pos
    this.slashTo = pos
    this.showWithQuery(view, pos, '')
  }

  close(markDismissed = false): void {
    if (this.posRaf !== null) {
      cancelAnimationFrame(this.posRaf)
      this.posRaf = null
    }
    if (!this.active) return
    if (markDismissed && !this.programmatic && this.slashFrom >= 0) {
      this.dismissedSlashFrom = this.slashFrom
    }
    this.active = false
    this.programmatic = false
    this.slashFrom = -1
    this.slashTo = -1
    document.removeEventListener('mousedown', this.onOutsideDown, true)
    this.menuEl?.remove()
    this.menuEl = null
    this.listEl = null
  }

  private showWithQuery(view: EditorView, anchorPos: number, query: string): void {
    const scored = getSlashItems()
      .map((item) => ({ item, score: fuzzyScore(query, item) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)

    if (scored.length === 0) {
      this.close()
      return
    }

    this.filtered = scored.map((x) => x.item)
    if (this.selectedIndex >= this.filtered.length) this.selectedIndex = 0

    if (!this.menuEl) {
      const menu = h('div', 'md-slash-menu')
      menu.setAttribute('role', 'listbox')
      menu.setAttribute('aria-label', t('modes.markdown.slash.menuAria'))
      menu.setAttribute('data-own-keys', '1')
      const list = h('div', 'md-slash-list')
      menu.append(list)
      document.body.append(menu)
      this.menuEl = menu
      this.listEl = list
      document.addEventListener('mousedown', this.onOutsideDown, true)
    } else {
      this.menuEl.setAttribute('aria-label', t('modes.markdown.slash.menuAria'))
    }

    this.active = true
    this.view = view
    this.renderItems()
    this.positionMenu(view, anchorPos)
    if (this.posRaf !== null) cancelAnimationFrame(this.posRaf)
    this.posRaf = requestAnimationFrame(() => {
      this.posRaf = null
      if (this.active && this.view === view && view.dom.isConnected) {
        this.positionMenu(view, anchorPos)
      }
    })
  }

  private renderItems(): void {
    if (!this.listEl) return
    this.listEl.textContent = ''
    this.filtered.forEach((item, idx) => {
      const row = h('button', `md-slash-item${idx === this.selectedIndex ? ' is-selected' : ''}`)
      row.type = 'button'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(idx === this.selectedIndex))

      const iconWrap = h('span', 'md-slash-icon')
      iconWrap.append(svgIcon(item.icon, 'ic-xs'))

      const textWrap = h('span', 'md-slash-text')
      textWrap.append(h('span', 'md-slash-label', item.label), h('span', 'md-slash-desc', item.description))

      row.append(iconWrap, textWrap)
      row.addEventListener('mouseenter', () => {
        if (this.selectedIndex === idx) return
        this.selectedIndex = idx
        this.updateSelectionHighlight()
      })
      row.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.executeSelected(idx)
      })
      this.listEl!.append(row)
    })
  }

  private updateSelectionHighlight(): void {
    if (!this.listEl) return
    const rows = this.listEl.children
    for (let i = 0; i < rows.length; i++) {
      const sel = i === this.selectedIndex
      rows[i].classList.toggle('is-selected', sel)
      rows[i].setAttribute('aria-selected', String(sel))
      if (sel) (rows[i] as HTMLElement).scrollIntoView({ block: 'nearest' })
    }
  }

  private positionMenu(view: EditorView, pos: number): void {
    if (!this.menuEl || !view.dom.isConnected) return
    const clamped = Math.max(0, Math.min(pos, view.state.doc.length))
    const coords =
      view.coordsAtPos(clamped) ??
      (clamped > 0 ? view.coordsAtPos(clamped - 1) : null) ??
      (() => {
        const r = view.contentDOM.getBoundingClientRect()
        return { left: r.left + 48, top: r.top + 32, bottom: r.top + 54 }
      })()
    const menuW = 280
    const menuH = Math.min(340, this.menuEl.offsetHeight || 300)
    const left = Math.max(10, Math.min(coords.left, window.innerWidth - menuW - 10))
    const spaceBelow = window.innerHeight - coords.bottom
    const top = spaceBelow >= menuH + 10 ? coords.bottom + 6 : Math.max(10, coords.top - menuH - 6)
    this.menuEl.style.left = `${Math.round(left)}px`
    this.menuEl.style.top = `${Math.round(top)}px`
  }

  private executeSelected(overrideIndex?: number): boolean {
    const idx = overrideIndex ?? this.selectedIndex
    const item = this.filtered[idx]
    const view = this.view
    const from = this.slashFrom
    const to = this.slashTo
    this.dismissedSlashFrom = -1
    this.close()
    if (!item || !view || !view.dom.isConnected || from < 0) return false
    const docLen = view.state.doc.length
    const safeFrom = Math.max(0, Math.min(from, docLen))
    const safeTo = Math.max(safeFrom, Math.min(to, docLen))
    item.apply(view, safeFrom, safeTo)
    return true
  }

  private handleUpdate(u: ViewUpdate): void {
    if (!this.isVisualMode()) {
      this.close()
      return
    }
    const sel = u.state.selection.main
    if (!sel.empty || !u.view.hasFocus) {
      this.close()
      return
    }

    const pos = sel.head
    if (isInsideCodeOrFrontmatter(u.state, pos)) {
      if (this.active) this.close()
      return
    }

    // Keep programmatic menu (Ctrl+/ or `+` button) open and allow live typing to filter!
    if (this.active && this.programmatic) {
      if (pos >= this.slashFrom && this.slashFrom <= u.state.doc.length) {
        const anchorLine = u.state.doc.lineAt(this.slashFrom).number
        const curLine = u.state.doc.lineAt(pos).number
        if (curLine === anchorLine) {
          const typed = u.state.doc.sliceString(this.slashFrom, pos)
          if (/^[a-zA-Z0-9_-]{0,20}$/.test(typed)) {
            if (u.docChanged || pos !== this.slashTo) {
              this.slashTo = pos
              this.selectedIndex = 0
              this.showWithQuery(u.view, this.slashFrom, typed)
            }
            return
          }
        }
      }
      this.close()
      return
    }

    const line = u.state.doc.lineAt(pos)
    const before = line.text.slice(0, pos - line.from)

    // Only trigger `/query` at line start or immediately after a block prefix (quote/list/task), never mid-sentence prose.
    const m = /^(?:\s*(?:(?:>\s*)+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?))?\/([a-zA-Z0-9_-]{0,20})$/.exec(before)
    if (m) {
      const query = m[1]
      const slashPos = pos - query.length - 1
      if (slashPos === this.dismissedSlashFrom) {
        if (this.active) this.close()
        return
      }
      this.dismissedSlashFrom = -1
      // Only auto-open on doc changes (typing) or keep open while updating query
      if (u.docChanged || this.active) {
        this.programmatic = false
        this.slashFrom = slashPos
        this.slashTo = pos
        this.selectedIndex = 0
        this.showWithQuery(u.view, slashPos, query)
        return
      }
    } else {
      this.dismissedSlashFrom = -1
    }

    if (this.active) this.close()
  }

  extension(): Extension {
    return [
      EditorView.updateListener.of((u) => this.handleUpdate(u)),
      Prec.highest(
        keymap.of([
          {
            key: 'Mod-/',
            run: (view) => {
              if (!this.isVisualMode()) return false
              if (isInsideCodeOrFrontmatter(view.state, view.state.selection.main.head)) return false
              this.openAtCursor(view)
              return true
            }
          },
          {
            key: 'ArrowDown',
            run: () => {
              if (!this.active) return false
              this.selectedIndex = (this.selectedIndex + 1) % this.filtered.length
              this.updateSelectionHighlight()
              return true
            }
          },
          {
            key: 'ArrowUp',
            run: () => {
              if (!this.active) return false
              this.selectedIndex = (this.selectedIndex - 1 + this.filtered.length) % this.filtered.length
              this.updateSelectionHighlight()
              return true
            }
          },
          {
            key: 'Enter',
            run: () => {
              if (!this.active) return false
              return this.executeSelected()
            }
          },
          {
            key: 'Tab',
            run: () => {
              if (!this.active) return false
              return this.executeSelected()
            }
          },
          {
            key: 'Escape',
            run: () => {
              if (!this.active) return false
              this.close(true)
              return true
            }
          }
        ])
      )
    ]
  }

  dispose(): void {
    this.close()
    this.view = null
  }
}
