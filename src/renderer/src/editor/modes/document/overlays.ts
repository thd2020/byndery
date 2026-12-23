// Interactive overlays & toolbars for byndery's Rich Document Editor:
// 1. Collapsible 30px Top Format Strip (`DocFormatBar`)
// 2. Floating Selection Bubble Toolbar (`DocBubbleToolbar`) with inline Link & Comment inputs
// 3. `/` Slash Block Menu (`DocSlashMenu`)
// 4. Floating Interactive Table Pill (`DocTableToolbar`)
// 5. Floating In-Document Search & Replace Bar (`DocSearchBar`)

import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { h, icon } from '../../../bridge'
import { anchorFromElement, showContextMenu, type RichMenuItem } from '../../../context-menu'
import { svgIcon, type IconName } from '../../../icons'
import { docSearchPluginKey, updateDocSearch } from './extensions'
import type { DocumentWorkflowMode } from './model'

const TEXT_COLORS: Array<{ label: string; hex: string | null }> = [
  { label: 'Default', hex: null },
  { label: 'Charcoal', hex: '#1C1B19' },
  { label: 'Slate', hex: '#64748B' },
  { label: 'Emerald', hex: '#158058' },
  { label: 'Teal', hex: '#0F766E' },
  { label: 'Blue', hex: '#2563EB' },
  { label: 'Indigo', hex: '#4F46E5' },
  { label: 'Purple', hex: '#7E22CE' },
  { label: 'Rose', hex: '#BE123C' },
  { label: 'Crimson', hex: '#DC2626' },
  { label: 'Amber', hex: '#B45309' },
  { label: 'Brown', hex: '#78350F' }
]

const HIGHLIGHT_COLORS: Array<{ label: string; hex: string | null }> = [
  { label: 'None', hex: null },
  { label: 'Warm Yellow', hex: '#FEF08A' },
  { label: 'Soft Mint', hex: '#BBF7D0' },
  { label: 'Sky Cyan', hex: '#BAE6FD' },
  { label: 'Soft Lavender', hex: '#E9D5FF' },
  { label: 'Peach Amber', hex: '#FED7AA' },
  { label: 'Blush Rose', hex: '#FECDD3' },
  { label: 'Subtle Gray', hex: '#E5E7EB' }
]

const CELL_SHADING_COLORS: Array<{ label: string; hex: string | null }> = [
  { label: 'Clear Shading', hex: null },
  { label: 'Warm Header (#F3F1ED)', hex: '#F3F1ED' },
  { label: 'Soft Mint (#ECFDF5)', hex: '#ECFDF5' },
  { label: 'Soft Sky (#EFF6FF)', hex: '#EFF6FF' },
  { label: 'Soft Amber (#FFFBEB)', hex: '#FFFBEB' },
  { label: 'Soft Rose (#FFF1F2)', hex: '#FFF1F2' },
  { label: 'Soft Lavender (#FAF5FF)', hex: '#FAF5FF' }
]

const FONT_FAMILIES: Array<{ label: string; value: string | null }> = [
  { label: 'Default Font', value: null },
  { label: 'Source Serif 4', value: "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif" },
  { label: 'Calibri', value: 'Calibri, sans-serif' },
  { label: 'Cambria', value: 'Cambria, Georgia, serif' },
  { label: 'Segoe UI', value: "'Segoe UI Variable', 'Segoe UI', sans-serif" },
  { label: 'Georgia', value: 'Georgia, serif' },
  { label: 'Times New Roman', value: "'Times New Roman', Times, serif" },
  { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Cascadia Mono', value: "'Cascadia Mono', Consolas, monospace" },
  { label: 'Microsoft YaHei', value: "'Microsoft YaHei', 'PingFang SC', sans-serif" },
  { label: 'SimSun (宋体)', value: "SimSun, 'Songti SC', serif" }
]

const FONT_SIZES_PT = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72]

const CUSTOM_GLYPHS = {
  alignJustify:
    '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>',
  indent:
    '<line x1="4" y1="6" x2="20" y2="6"/><line x1="11" y1="12" x2="20" y2="12"/><line x1="11" y1="18" x2="20" y2="18"/><polyline points="4 10 8 14 4 18"/>',
  outdent:
    '<line x1="4" y1="6" x2="20" y2="6"/><line x1="11" y1="12" x2="20" y2="12"/><line x1="11" y1="18" x2="20" y2="18"/><polyline points="8 10 4 14 8 18"/>',
  lineSpacing:
    '<line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><polyline points="3 8 5.5 5 8 8"/><polyline points="3 16 5.5 19 8 16"/><line x1="5.5" y1="5" x2="5.5" y2="19"/>',
  clearFormat:
    '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M13 4 8 20"/><line x1="3" y1="3" x2="21" y2="21"/>'
}

function customSvg(paths: string, cls = 'ic-xs'): SVGSVGElement {
  const svg = icon(paths, '0 0 24 24')
  svg.setAttribute('class', cls)
  return svg
}

export function applyBlockStyleChoice(editor: Editor, choice: string): void {
  const chain = editor.chain().focus()
  switch (choice) {
    case 'normal':
      chain.setParagraph().updateAttributes('paragraph', { role: null }).run()
      break
    case 'title':
      chain.setParagraph().updateAttributes('paragraph', { role: 'title' }).run()
      break
    case 'subtitle':
      chain.setParagraph().updateAttributes('paragraph', { role: 'subtitle' }).run()
      break
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4': {
      const level = parseInt(choice.slice(1), 10) as 1 | 2 | 3 | 4
      chain.setHeading({ level }).run()
      break
    }
    case 'quote':
      chain.toggleBlockquote().run()
      break
    case 'code':
      chain.toggleCodeBlock().run()
      break
    case 'callout':
      if (editor.isActive('callout')) {
        chain.lift('callout').run()
      } else {
        chain.wrapIn('callout', { kind: 'info' }).run()
      }
      break
  }
}

export function currentBlockStyleLabel(editor: Editor): string {
  if (editor.isActive('heading', { level: 1 })) return 'Heading 1'
  if (editor.isActive('heading', { level: 2 })) return 'Heading 2'
  if (editor.isActive('heading', { level: 3 })) return 'Heading 3'
  if (editor.isActive('heading', { level: 4 })) return 'Heading 4'
  if (editor.isActive('heading', { level: 5 })) return 'Heading 5'
  if (editor.isActive('heading', { level: 6 })) return 'Heading 6'
  if (editor.isActive('codeBlock')) return 'Code Block'
  if (editor.isActive('blockquote')) return 'Quote'
  if (editor.isActive('callout')) return 'Callout'
  const role = editor.getAttributes('paragraph').role
  if (role === 'title') return 'Title'
  if (role === 'subtitle') return 'Subtitle'
  return 'Normal'
}

export function adjustBlockIndent(editor: Editor, delta: 1 | -1): void {
  if (editor.isActive('listItem')) {
    if (delta > 0) editor.chain().focus().sinkListItem('listItem').run()
    else editor.chain().focus().liftListItem('listItem').run()
    return
  }
  if (editor.isActive('taskItem')) {
    if (delta > 0) editor.chain().focus().sinkListItem('taskItem').run()
    else editor.chain().focus().liftListItem('taskItem').run()
    return
  }
  const type = editor.isActive('heading') ? 'heading' : 'paragraph'
  const cur = Number(editor.getAttributes(type).indent) || 0
  const next = Math.max(0, Math.min(8, cur + delta))
  editor.chain().focus().updateAttributes(type, { indent: next }).run()
}

// ---------------------------------------------------------------------------
// 1. Collapsible 30px Top Format Strip
// ---------------------------------------------------------------------------

export interface FormatBarCallbacks {
  getEditor: () => Editor | null
  getWorkflowMode: () => DocumentWorkflowMode
  onPickImage: () => void
  onOpenLinkPrompt: () => void
  onAddComment: () => void
}

export class DocFormatBar {
  readonly el: HTMLElement
  private styleLabelEl: HTMLSpanElement
  private fontLabelEl: HTMLSpanElement
  private sizeLabelEl: HTMLSpanElement
  private colorDotEl: HTMLSpanElement
  private hiDotEl: HTMLSpanElement
  private swatchPopEl: HTMLElement | null = null
  private btns = new Map<string, HTMLButtonElement>()
  private onOutsideDown: (e: MouseEvent) => void

  constructor(private cb: FormatBarCallbacks) {
    this.el = h('div', 'doc-format-bar')
    this.el.setAttribute('role', 'toolbar')
    this.el.setAttribute('aria-label', 'Document Formatting')

    this.onOutsideDown = (e: MouseEvent) => {
      if (this.swatchPopEl && !this.swatchPopEl.contains(e.target as Node)) {
        this.closeSwatchPopover()
      }
    }

    // Style dropdown
    const styleBtn = h('button', 'doc-fb-select doc-fb-style-select')
    styleBtn.type = 'button'
    styleBtn.title = 'Paragraph style'
    this.styleLabelEl = h('span', 'doc-fb-select-label', 'Normal')
    styleBtn.append(this.styleLabelEl, svgIcon('chevronDown', 'ic-xs'))
    styleBtn.addEventListener('click', () => void this.openStyleMenu(styleBtn))

    // Font family dropdown
    const fontBtn = h('button', 'doc-fb-select doc-fb-font-select')
    fontBtn.type = 'button'
    fontBtn.title = 'Font family'
    this.fontLabelEl = h('span', 'doc-fb-select-label', 'Default')
    fontBtn.append(this.fontLabelEl, svgIcon('chevronDown', 'ic-xs'))
    fontBtn.addEventListener('click', () => void this.openFontMenu(fontBtn))

    // Font size dropdown
    const sizeBtn = h('button', 'doc-fb-select doc-fb-size-select')
    sizeBtn.type = 'button'
    sizeBtn.title = 'Font size (pt)'
    this.sizeLabelEl = h('span', 'doc-fb-select-label', '11')
    sizeBtn.append(this.sizeLabelEl, svgIcon('chevronDown', 'ic-xs'))
    sizeBtn.addEventListener('click', () => void this.openSizeMenu(sizeBtn))

    this.el.append(styleBtn, fontBtn, sizeBtn, h('span', 'doc-fb-sep'))

    // Inline formatting buttons
    this.addBtn('bold', 'Bold (Ctrl+B)', svgIcon('bold', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleBold().run()
    )
    this.addBtn('italic', 'Italic (Ctrl+I)', svgIcon('italic', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleItalic().run()
    )
    this.addBtn('underline', 'Underline (Ctrl+U)', svgIcon('underline', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleUnderline().run()
    )
    this.addBtn('strike', 'Strikethrough', svgIcon('strike', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleStrike().run()
    )
    this.addBtn('subscript', 'Subscript', h('span', 'doc-fb-glyph', 'x₂'), (ed) =>
      ed.chain().focus().toggleSubscript().run()
    )
    this.addBtn('superscript', 'Superscript', h('span', 'doc-fb-glyph', 'x²'), (ed) =>
      ed.chain().focus().toggleSuperscript().run()
    )

    // Text Color & Highlight swatch triggers
    const colorBtn = h('button', 'doc-fb-btn doc-fb-color-btn')
    colorBtn.type = 'button'
    colorBtn.title = 'Text color'
    this.colorDotEl = h('span', 'doc-fb-color-bar')
    colorBtn.append(h('span', 'doc-fb-a-glyph', 'A'), this.colorDotEl)
    colorBtn.addEventListener('click', () => this.toggleColorPopover(colorBtn, 'text'))

    const hiBtn = h('button', 'doc-fb-btn doc-fb-color-btn')
    hiBtn.type = 'button'
    hiBtn.title = 'Highlight color'
    this.hiDotEl = h('span', 'doc-fb-color-bar doc-fb-hi-bar')
    hiBtn.append(svgIcon('highlighter', 'ic-xs'), this.hiDotEl)
    hiBtn.addEventListener('click', () => this.toggleColorPopover(hiBtn, 'highlight'))

    this.el.append(colorBtn, hiBtn, h('span', 'doc-fb-sep'))

    // Alignment
    this.addBtn('alignLeft', 'Align left', svgIcon('alignLeft', 'ic-xs'), (ed) =>
      ed.chain().focus().setTextAlign('left').run()
    )
    this.addBtn('alignCenter', 'Align center', svgIcon('alignCenter', 'ic-xs'), (ed) =>
      ed.chain().focus().setTextAlign('center').run()
    )
    this.addBtn('alignRight', 'Align right', svgIcon('alignRight', 'ic-xs'), (ed) =>
      ed.chain().focus().setTextAlign('right').run()
    )
    this.addBtn('alignJustify', 'Justify', customSvg(CUSTOM_GLYPHS.alignJustify), (ed) =>
      ed.chain().focus().setTextAlign('justify').run()
    )

    this.el.append(h('span', 'doc-fb-sep'))

    // Lists, Indent/Outdent, Line Spacing
    this.addBtn('bulletList', 'Bullet list', svgIcon('list', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleBulletList().run()
    )
    this.addBtn('orderedList', 'Numbered list', h('span', 'doc-fb-glyph', '1.'), (ed) =>
      ed.chain().focus().toggleOrderedList().run()
    )
    this.addBtn('taskList', 'Checklist', svgIcon('checklist', 'ic-xs'), (ed) =>
      ed.chain().focus().toggleTaskList().run()
    )
    this.addBtn('outdent', 'Decrease indent', customSvg(CUSTOM_GLYPHS.outdent), (ed) =>
      adjustBlockIndent(ed, -1)
    )
    this.addBtn('indent', 'Increase indent', customSvg(CUSTOM_GLYPHS.indent), (ed) =>
      adjustBlockIndent(ed, 1)
    )

    const spacingBtn = h('button', 'doc-fb-btn')
    spacingBtn.type = 'button'
    spacingBtn.title = 'Line spacing'
    spacingBtn.append(customSvg(CUSTOM_GLYPHS.lineSpacing))
    spacingBtn.addEventListener('click', () => void this.openLineSpacingMenu(spacingBtn))
    this.el.append(spacingBtn, h('span', 'doc-fb-sep'))

    // Insert actions
    this.addBtn('table', 'Insert 3×3 Table', svgIcon('table', 'ic-xs'), (ed) =>
      ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    )
    this.addBtn('image', 'Insert Image…', svgIcon('image', 'ic-xs'), () => this.cb.onPickImage())
    this.addBtn('link', 'Insert Link (Ctrl+K)', svgIcon('link', 'ic-xs'), () =>
      this.cb.onOpenLinkPrompt()
    )
    this.addBtn('pageBreak', 'Insert Page Break', svgIcon('pageBreak', 'ic-xs'), (ed) =>
      ed.chain().focus().insertContent({ type: 'pageBreak' }).run()
    )
    this.addBtn('comment', 'Add Comment (Ctrl+Alt+M)', svgIcon('comment', 'ic-xs'), () =>
      this.cb.onAddComment()
    )

    this.el.append(h('span', 'doc-fb-sep'))

    this.addBtn('clear', 'Clear formatting', customSvg(CUSTOM_GLYPHS.clearFormat), (ed) => {
      const type = ed.isActive('heading') ? 'heading' : 'paragraph'
      ed.chain()
        .focus()
        .unsetAllMarks()
        .unsetTextAlign()
        .updateAttributes(type, { indent: 0, shading: null, lineSpacing: null })
        .run()
    })
  }

  private addBtn(
    id: string,
    title: string,
    iconNode: HTMLElement | SVGSVGElement,
    action: (ed: Editor) => void
  ): void {
    const btn = h('button', 'doc-fb-btn')
    btn.type = 'button'
    btn.title = title
    btn.append(iconNode)
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    btn.addEventListener('click', () => {
      if (this.cb.getWorkflowMode() === 'read') return
      const ed = this.cb.getEditor()
      if (ed) {
        action(ed)
        this.refresh()
      }
    })
    this.btns.set(id, btn)
    this.el.append(btn)
  }

  private async openStyleMenu(btn: HTMLElement): Promise<void> {
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read') return
    const cur = currentBlockStyleLabel(ed)
    const items: RichMenuItem[] = [
      { id: 'normal', label: 'Normal', checked: cur === 'Normal' },
      { id: 'title', label: 'Title', checked: cur === 'Title' },
      { id: 'subtitle', label: 'Subtitle', checked: cur === 'Subtitle' },
      { separator: true },
      { id: 'h1', label: 'Heading 1', accel: 'Mod+Alt+1', checked: cur === 'Heading 1' },
      { id: 'h2', label: 'Heading 2', accel: 'Mod+Alt+2', checked: cur === 'Heading 2' },
      { id: 'h3', label: 'Heading 3', accel: 'Mod+Alt+3', checked: cur === 'Heading 3' },
      { id: 'h4', label: 'Heading 4', accel: 'Mod+Alt+4', checked: cur === 'Heading 4' },
      { separator: true },
      { id: 'quote', label: 'Quote', checked: cur === 'Quote' },
      { id: 'callout', label: 'Callout Box', checked: cur === 'Callout' },
      { id: 'code', label: 'Code Block', checked: cur === 'Code Block' }
    ]
    const chosen = await showContextMenu(items, anchorFromElement(btn))
    if (chosen) {
      applyBlockStyleChoice(ed, chosen)
      this.refresh()
    }
  }

  private async openFontMenu(btn: HTMLElement): Promise<void> {
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read') return
    const curFam = String(ed.getAttributes('textStyle').fontFamily ?? '')
    const items: RichMenuItem[] = FONT_FAMILIES.map((f, i) => ({
      id: String(i),
      label: f.label,
      checked: f.value ? curFam.includes(f.label.split(' ')[0]) : !curFam
    }))
    const chosen = await showContextMenu(items, anchorFromElement(btn))
    if (chosen !== null) {
      const entry = FONT_FAMILIES[parseInt(chosen, 10)]
      if (entry) {
        if (entry.value) ed.chain().focus().setFontFamily(entry.value).run()
        else ed.chain().focus().unsetFontFamily().run()
        this.refresh()
      }
    }
  }

  private async openSizeMenu(btn: HTMLElement): Promise<void> {
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read') return
    const curSz = String(ed.getAttributes('textStyle').fontSize ?? '').replace(/pt$/i, '')
    const items: RichMenuItem[] = [
      { id: 'default', label: 'Default', checked: !curSz },
      { separator: true },
      ...FONT_SIZES_PT.map((sz) => ({
        id: String(sz),
        label: `${sz} pt`,
        checked: curSz === String(sz)
      }))
    ]
    const chosen = await showContextMenu(items, anchorFromElement(btn))
    if (chosen) {
      if (chosen === 'default') ed.chain().focus().unsetFontSize().run()
      else ed.chain().focus().setFontSize(`${chosen}pt`).run()
      this.refresh()
    }
  }

  private async openLineSpacingMenu(btn: HTMLElement): Promise<void> {
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read') return
    const type = ed.isActive('heading') ? 'heading' : 'paragraph'
    const cur = String(ed.getAttributes(type).lineSpacing ?? '1.5')
    const items: RichMenuItem[] = ['1.0', '1.15', '1.5', '2.0'].map((v) => ({
      id: v,
      label: `${v}× Line spacing`,
      checked: cur === v
    }))
    const chosen = await showContextMenu(items, anchorFromElement(btn))
    if (chosen) {
      ed.chain().focus().updateAttributes(type, { lineSpacing: chosen }).run()
    }
  }

  private closeSwatchPopover(): void {
    document.removeEventListener('mousedown', this.onOutsideDown, true)
    this.swatchPopEl?.remove()
    this.swatchPopEl = null
  }

  private toggleColorPopover(anchor: HTMLElement, mode: 'text' | 'highlight'): void {
    if (this.swatchPopEl) {
      this.closeSwatchPopover()
      return
    }
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read') return

    const pop = h('div', 'doc-swatch-popover')
    pop.setAttribute('data-own-keys', '1')
    pop.append(h('div', 'doc-swatch-title', mode === 'text' ? 'Text Color' : 'Highlight'))
    const grid = h('div', 'doc-swatch-grid')

    const palette = mode === 'text' ? TEXT_COLORS : HIGHLIGHT_COLORS
    for (const item of palette) {
      const btn = h('button', `doc-swatch-btn${!item.hex ? ' is-clear' : ''}`)
      btn.type = 'button'
      btn.title = item.label
      if (item.hex) {
        btn.style.backgroundColor = item.hex
      } else {
        btn.textContent = '×'
      }
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        if (mode === 'text') {
          if (item.hex) ed.chain().focus().setColor(item.hex).run()
          else ed.chain().focus().unsetColor().run()
        } else {
          if (item.hex) ed.chain().focus().setHighlight({ color: item.hex }).run()
          else ed.chain().focus().unsetHighlight().run()
        }
        this.closeSwatchPopover()
        this.refresh()
      })
      grid.append(btn)
    }

    pop.append(grid)
    document.body.append(pop)
    const r = anchor.getBoundingClientRect()
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 188))}px`
    pop.style.top = `${Math.min(window.innerHeight - 160, r.bottom + 5)}px`
    this.swatchPopEl = pop
    document.addEventListener('mousedown', this.onOutsideDown, true)
  }

  refresh(): void {
    const ed = this.cb.getEditor()
    const readOnly = this.cb.getWorkflowMode() === 'read'
    this.el.classList.toggle('is-readonly', readOnly)
    if (!ed) return

    this.styleLabelEl.textContent = currentBlockStyleLabel(ed)
    const ts = ed.getAttributes('textStyle')
    const rawFam = String(ts.fontFamily ?? '').replace(/['"]/g, '').split(',')[0].trim()
    this.fontLabelEl.textContent = rawFam || 'Default'
    const rawSz = String(ts.fontSize ?? '').replace(/pt$/i, '')
    this.sizeLabelEl.textContent = rawSz || '11'

    this.colorDotEl.style.backgroundColor = ts.color ? String(ts.color) : 'var(--text)'
    const hiAttr = ed.getAttributes('highlight')
    this.hiDotEl.style.backgroundColor = hiAttr.color ? String(hiAttr.color) : '#FEF08A'

    const setActive = (id: string, active: boolean): void => {
      const b = this.btns.get(id)
      if (b) {
        b.classList.toggle('is-active', active)
        b.setAttribute('aria-pressed', String(active))
      }
    }

    setActive('bold', ed.isActive('bold'))
    setActive('italic', ed.isActive('italic'))
    setActive('underline', ed.isActive('underline'))
    setActive('strike', ed.isActive('strike'))
    setActive('subscript', ed.isActive('subscript'))
    setActive('superscript', ed.isActive('superscript'))
    setActive('alignLeft', ed.isActive({ textAlign: 'left' }))
    setActive('alignCenter', ed.isActive({ textAlign: 'center' }))
    setActive('alignRight', ed.isActive({ textAlign: 'right' }))
    setActive('alignJustify', ed.isActive({ textAlign: 'justify' }))
    setActive('bulletList', ed.isActive('bulletList'))
    setActive('orderedList', ed.isActive('orderedList'))
    setActive('taskList', ed.isActive('taskList'))
    setActive('link', ed.isActive('link'))
  }

  dispose(): void {
    this.closeSwatchPopover()
    this.el.remove()
  }
}

// ---------------------------------------------------------------------------
// 2. Floating Selection Bubble Toolbar (`Style ▾ | B I U S | Highlight | Link | + Comment`)
// ---------------------------------------------------------------------------

export interface BubbleCallbacks {
  getEditor: () => Editor | null
  getWorkflowMode: () => DocumentWorkflowMode
  onSubmitComment: (text: string) => void
}

export class DocBubbleToolbar {
  private barEl: HTMLElement | null = null
  private inputMode: 'none' | 'link' | 'comment' = 'none'
  private mouseDragging = false
  private attached = false
  private btns = new Map<string, HTMLButtonElement>()
  private styleLabelEl: HTMLSpanElement | null = null
  private onDocMouseDown: (e: MouseEvent) => void
  private onWinMouseUp: () => void
  private onKeyDown: (e: KeyboardEvent) => void

  constructor(private cb: BubbleCallbacks) {
    this.onDocMouseDown = (e: MouseEvent) => {
      if (!this.barEl) return
      if (this.barEl.contains(e.target as Node)) return
      if (this.inputMode !== 'none') {
        this.inputMode = 'none'
        this.hide()
      }
    }
    this.onWinMouseUp = () => {
      if (!this.mouseDragging) return
      this.mouseDragging = false
      queueMicrotask(() => this.refresh())
    }
    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.barEl) {
        this.inputMode = 'none'
        this.hide()
      }
    }
  }

  attach(scrollHost: HTMLElement): void {
    if (this.attached) return
    this.attached = true
    document.addEventListener('mousedown', this.onDocMouseDown, true)
    window.addEventListener('mouseup', this.onWinMouseUp, true)
    document.addEventListener('keydown', this.onKeyDown, true)
    scrollHost.addEventListener('mousedown', (e) => {
      if (e.button === 0 && !this.barEl?.contains(e.target as Node)) {
        this.mouseDragging = true
        if (this.inputMode === 'none') this.hide()
      }
    })
    scrollHost.addEventListener(
      'scroll',
      () => {
        if (this.barEl && this.inputMode === 'none') this.positionBar()
      },
      { passive: true }
    )
  }

  hide(): void {
    this.inputMode = 'none'
    this.barEl?.remove()
    this.barEl = null
    this.btns.clear()
    this.styleLabelEl = null
  }

  openLinkPrompt(): void {
    if (this.cb.getWorkflowMode() === 'read') return
    const ed = this.cb.getEditor()
    if (!ed) return
    this.inputMode = 'link'
    this.rebuildBar(ed)
  }

  openCommentPrompt(): void {
    if (this.cb.getWorkflowMode() === 'read') return
    const ed = this.cb.getEditor()
    if (!ed) return
    this.inputMode = 'comment'
    this.rebuildBar(ed)
  }

  refresh(): void {
    const ed = this.cb.getEditor()
    if (!ed || this.cb.getWorkflowMode() === 'read' || this.mouseDragging) {
      if (this.inputMode === 'none') this.hide()
      return
    }
    if (this.inputMode !== 'none') {
      this.positionBar()
      return
    }
    const { selection } = ed.state
    if (selection.empty || !ed.view.hasFocus() || ed.isActive('codeBlock')) {
      this.hide()
      return
    }
    const selectedText = ed.state.doc.textBetween(selection.from, selection.to, ' ')
    if (!selectedText.trim()) {
      this.hide()
      return
    }

    if (!this.barEl) {
      this.rebuildBar(ed)
    } else {
      this.syncActiveButtons(ed)
      this.positionBar()
    }
  }

  private rebuildBar(ed: Editor): void {
    this.barEl?.remove()
    this.btns.clear()

    const bar = h('div', 'md-bubble-toolbar doc-bubble-toolbar')
    bar.setAttribute('role', 'toolbar')

    if (this.inputMode === 'link' || this.inputMode === 'comment') {
      bar.setAttribute('data-own-keys', '1')
      const row = h('div', 'md-bubble-link-row')
      const input = h('input', 'md-bubble-link-input')
      input.setAttribute('data-own-keys', '1')

      if (this.inputMode === 'link') {
        input.type = 'url'
        input.placeholder = 'https://…'
        input.value = String(ed.getAttributes('link').href ?? '')
      } else {
        input.type = 'text'
        input.placeholder = 'Add a comment…'
      }

      const submitBtn = h('button', 'md-bubble-link-apply', this.inputMode === 'link' ? 'Apply' : 'Comment')
      submitBtn.type = 'button'

      const commit = (): void => {
        const val = input.value.trim()
        const mode = this.inputMode
        this.hide()
        if (mode === 'link') {
          if (val) ed.chain().focus().extendMarkRange('link').setLink({ href: val }).run()
          else ed.chain().focus().extendMarkRange('link').unsetLink().run()
        } else if (val) {
          this.cb.onSubmitComment(val)
        } else {
          ed.commands.focus()
        }
      }

      submitBtn.addEventListener('click', commit)
      row.append(input, submitBtn)

      if (this.inputMode === 'link' && ed.isActive('link')) {
        const unlinkBtn = h('button', 'md-bubble-btn')
        unlinkBtn.type = 'button'
        unlinkBtn.title = 'Remove link'
        unlinkBtn.append(svgIcon('trash', 'ic-xs'))
        unlinkBtn.addEventListener('click', () => {
          this.hide()
          ed.chain().focus().extendMarkRange('link').unsetLink().run()
        })
        row.append(unlinkBtn)
      }

      const cancelBtn = h('button', 'md-bubble-btn')
      cancelBtn.type = 'button'
      cancelBtn.title = 'Cancel'
      cancelBtn.append(svgIcon('close', 'ic-xs'))
      cancelBtn.addEventListener('click', () => {
        this.hide()
        ed.commands.focus()
      })
      row.append(cancelBtn)

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          this.hide()
          ed.commands.focus()
        }
      })

      bar.append(row)
      document.body.append(bar)
      this.barEl = bar
      this.positionBar()
      queueMicrotask(() => {
        input.focus()
        input.select()
      })
      return
    }

    const styleBtn = h('button', 'md-bubble-btn md-bubble-turn')
    styleBtn.type = 'button'
    styleBtn.title = 'Change paragraph style'
    this.styleLabelEl = h('span', '', currentBlockStyleLabel(ed))
    styleBtn.append(this.styleLabelEl, svgIcon('chevronDown', 'ic-xs'))
    styleBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void showContextMenu(
        [
          { id: 'normal', label: 'Normal' },
          { id: 'h1', label: 'Heading 1' },
          { id: 'h2', label: 'Heading 2' },
          { id: 'h3', label: 'Heading 3' },
          { id: 'quote', label: 'Quote' },
          { id: 'callout', label: 'Callout' },
          { id: 'code', label: 'Code Block' }
        ],
        anchorFromElement(styleBtn)
      ).then((chosen) => {
        if (chosen) {
          applyBlockStyleChoice(ed, chosen)
          this.refresh()
        }
      })
    })
    bar.append(styleBtn, h('span', 'md-bubble-sep'))

    const addAct = (id: string, title: string, ic: IconName, fn: () => void): void => {
      const b = h('button', 'md-bubble-btn')
      b.type = 'button'
      b.title = title
      b.append(svgIcon(ic, 'ic-xs'))
      b.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        fn()
        if (this.inputMode === 'none') this.syncActiveButtons(ed)
      })
      this.btns.set(id, b)
      bar.append(b)
    }

    addAct('bold', 'Bold (Ctrl+B)', 'bold', () => ed.chain().focus().toggleBold().run())
    addAct('italic', 'Italic (Ctrl+I)', 'italic', () => ed.chain().focus().toggleItalic().run())
    addAct('underline', 'Underline (Ctrl+U)', 'underline', () => ed.chain().focus().toggleUnderline().run())
    addAct('strike', 'Strikethrough', 'strike', () => ed.chain().focus().toggleStrike().run())
    addAct('highlight', 'Highlight', 'highlighter', () =>
      ed.chain().focus().toggleHighlight({ color: '#FEF08A' }).run()
    )
    addAct('link', 'Link (Ctrl+K)', 'link', () => this.openLinkPrompt())

    bar.append(h('span', 'md-bubble-sep'))

    const commentBtn = h('button', 'md-bubble-btn doc-bubble-comment-btn')
    commentBtn.type = 'button'
    commentBtn.title = 'Add Comment (Ctrl+Alt+M)'
    commentBtn.append(svgIcon('comment', 'ic-xs'), h('span', '', 'Comment'))
    commentBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.openCommentPrompt()
    })
    bar.append(commentBtn)

    document.body.append(bar)
    this.barEl = bar
    this.syncActiveButtons(ed)
    this.positionBar()
  }

  private syncActiveButtons(ed: Editor): void {
    if (this.styleLabelEl) this.styleLabelEl.textContent = currentBlockStyleLabel(ed)
    this.btns.get('bold')?.classList.toggle('is-active', ed.isActive('bold'))
    this.btns.get('italic')?.classList.toggle('is-active', ed.isActive('italic'))
    this.btns.get('underline')?.classList.toggle('is-active', ed.isActive('underline'))
    this.btns.get('strike')?.classList.toggle('is-active', ed.isActive('strike'))
    this.btns.get('highlight')?.classList.toggle('is-active', ed.isActive('highlight'))
    this.btns.get('link')?.classList.toggle('is-active', ed.isActive('link'))
  }

  private positionBar(): void {
    const ed = this.cb.getEditor()
    if (!this.barEl || !ed || !ed.view.dom.isConnected) return
    const { from, to } = ed.state.selection
    let start: { left: number; right: number; top: number; bottom: number }
    let end: { left: number; right: number; top: number; bottom: number }
    try {
      start = ed.view.coordsAtPos(from)
      end = ed.view.coordsAtPos(to)
    } catch {
      return
    }
    const barW = this.barEl.offsetWidth || 340
    const barH = this.barEl.offsetHeight || 34
    const centerX = (start.left + end.right) / 2
    const topY = Math.min(start.top, end.top)
    const botY = Math.max(start.bottom, end.bottom)
    const left = Math.max(10, Math.min(centerX - barW / 2, window.innerWidth - barW - 10))
    const top = topY - barH - 8 >= 10 ? topY - barH - 8 : Math.min(window.innerHeight - barH - 10, botY + 8)
    this.barEl.style.left = `${Math.round(left)}px`
    this.barEl.style.top = `${Math.round(top)}px`
  }

  dispose(): void {
    this.hide()
    if (this.attached) {
      this.attached = false
      document.removeEventListener('mousedown', this.onDocMouseDown, true)
      window.removeEventListener('mouseup', this.onWinMouseUp, true)
      document.removeEventListener('keydown', this.onKeyDown, true)
    }
  }
}

// ---------------------------------------------------------------------------
// 3. `/` Slash Block Menu
// ---------------------------------------------------------------------------

interface DocSlashItem {
  id: string
  label: string
  description: string
  icon: IconName
  keywords: string[]
  run: (ed: Editor, onPickImage: () => void) => void
}

const DOC_SLASH_ITEMS: DocSlashItem[] = [
  {
    id: 'h1',
    label: 'Heading 1',
    description: 'Large section heading',
    icon: 'font',
    keywords: ['h1', 'heading', 'title'],
    run: (ed) => ed.chain().focus().setHeading({ level: 1 }).run()
  },
  {
    id: 'h2',
    label: 'Heading 2',
    description: 'Medium section heading',
    icon: 'font',
    keywords: ['h2', 'heading', 'subtitle'],
    run: (ed) => ed.chain().focus().setHeading({ level: 2 }).run()
  },
  {
    id: 'h3',
    label: 'Heading 3',
    description: 'Subsection heading',
    icon: 'font',
    keywords: ['h3', 'heading'],
    run: (ed) => ed.chain().focus().setHeading({ level: 3 }).run()
  },
  {
    id: 'bullet',
    label: 'Bullet List',
    description: 'Unordered bulleted list',
    icon: 'list',
    keywords: ['ul', 'bullet', 'list'],
    run: (ed) => ed.chain().focus().toggleBulletList().run()
  },
  {
    id: 'ordered',
    label: 'Numbered List',
    description: 'Ordered numbered list',
    icon: 'list',
    keywords: ['ol', 'number', 'ordered', 'list'],
    run: (ed) => ed.chain().focus().toggleOrderedList().run()
  },
  {
    id: 'checklist',
    label: 'Checklist',
    description: 'Interactive task list',
    icon: 'checklist',
    keywords: ['todo', 'task', 'check', 'checklist'],
    run: (ed) => ed.chain().focus().toggleTaskList().run()
  },
  {
    id: 'table',
    label: 'Table 3×3',
    description: 'Resizable grid table with header row',
    icon: 'table',
    keywords: ['table', 'grid', 'columns'],
    run: (ed) => ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
  },
  {
    id: 'image',
    label: 'Image…',
    description: 'Embed image from disk',
    icon: 'image',
    keywords: ['image', 'picture', 'photo', 'png'],
    run: (_ed, onPickImage) => onPickImage()
  },
  {
    id: 'callout',
    label: 'Callout Box',
    description: 'Highlighted editorial callout card',
    icon: 'callout',
    keywords: ['callout', 'note', 'alert', 'box', 'info'],
    run: (ed) => ed.chain().focus().wrapIn('callout', { kind: 'info' }).run()
  },
  {
    id: 'code',
    label: 'Code Block',
    description: 'Monospace code block',
    icon: 'code',
    keywords: ['code', 'pre', 'snippet'],
    run: (ed) => ed.chain().focus().toggleCodeBlock().run()
  },
  {
    id: 'quote',
    label: 'Blockquote',
    description: 'Quoted text block',
    icon: 'quote',
    keywords: ['quote', 'blockquote', 'citation'],
    run: (ed) => ed.chain().focus().toggleBlockquote().run()
  },
  {
    id: 'divider',
    label: 'Divider',
    description: 'Horizontal rule separator',
    icon: 'minimize',
    keywords: ['hr', 'divider', 'line', 'rule'],
    run: (ed) => ed.chain().focus().setHorizontalRule().run()
  },
  {
    id: 'pagebreak',
    label: 'Page Break',
    description: 'Start content on a new page',
    icon: 'pageBreak',
    keywords: ['page', 'break', 'next'],
    run: (ed) => ed.chain().focus().insertContent({ type: 'pageBreak' }).run()
  }
]

export class DocSlashMenu {
  private menuEl: HTMLElement | null = null
  private listEl: HTMLElement | null = null
  private active = false
  private slashPos = -1
  private dismissedPos = -1
  private filtered: DocSlashItem[] = [...DOC_SLASH_ITEMS]
  private selectedIndex = 0
  private onOutsideDown: (e: MouseEvent) => void

  constructor(
    private getEditor: () => Editor | null,
    private getWorkflowMode: () => DocumentWorkflowMode,
    private onPickImage: () => void
  ) {
    this.onOutsideDown = (e: MouseEvent) => {
      if (this.menuEl && !this.menuEl.contains(e.target as Node)) {
        this.close(true)
      }
    }
  }

  isOpen(): boolean {
    return this.active
  }

  openProgrammatic(): void {
    const ed = this.getEditor()
    if (!ed || this.getWorkflowMode() === 'read') return
    this.dismissedPos = -1
    this.slashPos = ed.state.selection.from
    this.selectedIndex = 0
    this.showWithQuery(ed, '')
  }

  close(markDismissed = false): void {
    if (!this.active) return
    if (markDismissed && this.slashPos >= 0) this.dismissedPos = this.slashPos
    this.active = false
    this.slashPos = -1
    document.removeEventListener('mousedown', this.onOutsideDown, true)
    this.menuEl?.remove()
    this.menuEl = null
    this.listEl = null
  }

  handleEditorUpdate(): void {
    const ed = this.getEditor()
    if (!ed || this.getWorkflowMode() === 'read' || !ed.view.hasFocus()) {
      this.close()
      return
    }
    const { selection } = ed.state
    if (!selection.empty || ed.isActive('codeBlock')) {
      this.close()
      return
    }
    const $from = selection.$from
    if ($from.parent.type.name !== 'paragraph') {
      this.close()
      return
    }
    const paraStart = $from.start()
    const textBefore = $from.parent.textBetween(0, $from.parentOffset, '')
    const m = /^\/([a-zA-Z0-9_-]{0,20})$/.exec(textBefore)
    if (!m) {
      this.dismissedPos = -1
      if (this.active) this.close()
      return
    }
    if (paraStart === this.dismissedPos) {
      this.close()
      return
    }
    this.slashPos = paraStart
    this.showWithQuery(ed, m[1].toLowerCase())
  }

  handleKeyDown(e: KeyboardEvent): boolean {
    if (!this.active) return false
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      this.selectedIndex = (this.selectedIndex + 1) % this.filtered.length
      this.syncHighlight()
      return true
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      this.selectedIndex = (this.selectedIndex - 1 + this.filtered.length) % this.filtered.length
      this.syncHighlight()
      return true
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      this.executeItem(this.selectedIndex)
      return true
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      this.close(true)
      return true
    }
    return false
  }

  private showWithQuery(ed: Editor, q: string): void {
    const items = !q
      ? [...DOC_SLASH_ITEMS]
      : DOC_SLASH_ITEMS.filter(
          (it) =>
            it.label.toLowerCase().includes(q) ||
            it.keywords.some((k) => k.includes(q)) ||
            it.description.toLowerCase().includes(q)
        )
    if (items.length === 0) {
      this.close()
      return
    }
    this.filtered = items
    if (this.selectedIndex >= items.length) this.selectedIndex = 0

    if (!this.menuEl) {
      const menu = h('div', 'md-slash-menu doc-slash-menu')
      menu.setAttribute('role', 'listbox')
      menu.setAttribute('data-own-keys', '1')
      const list = h('div', 'md-slash-list')
      menu.append(list)
      document.body.append(menu)
      this.menuEl = menu
      this.listEl = list
      document.addEventListener('mousedown', this.onOutsideDown, true)
    }

    this.active = true
    this.renderList()
    try {
      const coords = ed.view.coordsAtPos(ed.state.selection.from)
      const menuW = 280
      const menuH = Math.min(340, this.menuEl.offsetHeight || 300)
      const left = Math.max(10, Math.min(coords.left, window.innerWidth - menuW - 10))
      const top =
        window.innerHeight - coords.bottom >= menuH + 10
          ? coords.bottom + 6
          : Math.max(10, coords.top - menuH - 6)
      this.menuEl.style.left = `${Math.round(left)}px`
      this.menuEl.style.top = `${Math.round(top)}px`
    } catch {
      // ignore if unmounted
    }
  }

  private renderList(): void {
    if (!this.listEl) return
    this.listEl.replaceChildren()
    this.filtered.forEach((item, idx) => {
      const row = h('button', `md-slash-item${idx === this.selectedIndex ? ' is-selected' : ''}`)
      row.type = 'button'
      const icWrap = h('span', 'md-slash-icon')
      icWrap.append(svgIcon(item.icon, 'ic-xs'))
      const txtWrap = h('span', 'md-slash-text')
      txtWrap.append(h('span', 'md-slash-label', item.label), h('span', 'md-slash-desc', item.description))
      row.append(icWrap, txtWrap)
      row.addEventListener('mouseenter', () => {
        this.selectedIndex = idx
        this.syncHighlight()
      })
      row.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.executeItem(idx)
      })
      this.listEl!.append(row)
    })
  }

  private syncHighlight(): void {
    if (!this.listEl) return
    for (let i = 0; i < this.listEl.children.length; i++) {
      const sel = i === this.selectedIndex
      this.listEl.children[i].classList.toggle('is-selected', sel)
      if (sel) (this.listEl.children[i] as HTMLElement).scrollIntoView({ block: 'nearest' })
    }
  }

  private executeItem(index: number): void {
    const item = this.filtered[index]
    const ed = this.getEditor()
    const slashStart = this.slashPos
    this.dismissedPos = -1
    this.close()
    if (!item || !ed) return

    // Remove `/query` from the current paragraph before inserting the chosen block
    const { selection } = ed.state
    const $from = selection.$from
    if ($from.parent.type.name === 'paragraph' && slashStart >= 0) {
      const text = $from.parent.textBetween(0, $from.parentOffset, '')
      if (text.startsWith('/')) {
        ed.view.dispatch(ed.state.tr.delete($from.start(), selection.from))
      }
    }
    item.run(ed, this.onPickImage)
  }

  dispose(): void {
    this.close()
  }
}

// ---------------------------------------------------------------------------
// 4. Floating Interactive Table Bar
// ---------------------------------------------------------------------------

export class DocTableToolbar {
  private pillEl: HTMLElement | null = null

  constructor(
    private getEditor: () => Editor | null,
    private getWorkflowMode: () => DocumentWorkflowMode
  ) {}

  refresh(): void {
    const ed = this.getEditor()
    if (!ed || this.getWorkflowMode() === 'read' || !ed.isActive('table') || !ed.view.dom.isConnected) {
      this.hide()
      return
    }
    if (!this.pillEl) {
      this.buildPill(ed)
    }
    this.positionPill(ed)
  }

  hide(): void {
    this.pillEl?.remove()
    this.pillEl = null
  }

  private buildPill(ed: Editor): void {
    const pill = h('div', 'doc-table-pill')
    pill.setAttribute('role', 'toolbar')
    pill.setAttribute('aria-label', 'Table controls')

    const addBtn = (label: string, title: string, danger: boolean, fn: () => void): void => {
      const b = h('button', `doc-tbl-btn${danger ? ' is-danger' : ''}`, label)
      b.type = 'button'
      b.title = title
      b.addEventListener('mousedown', (e) => {
        e.preventDefault()
        fn()
        this.refresh()
      })
      pill.append(b)
    }

    addBtn('+ Row Below', 'Insert row below', false, () => ed.chain().focus().addRowAfter().run())
    addBtn('+ Row Above', 'Insert row above', false, () => ed.chain().focus().addRowBefore().run())
    addBtn('+ Col Right', 'Insert column right', false, () => ed.chain().focus().addColumnAfter().run())
    pill.append(h('span', 'doc-fb-sep'))
    addBtn('− Row', 'Delete current row', false, () => ed.chain().focus().deleteRow().run())
    addBtn('− Col', 'Delete current column', false, () => ed.chain().focus().deleteColumn().run())
    pill.append(h('span', 'doc-fb-sep'))
    addBtn('Merge / Split', 'Merge selected cells or split merged cell', false, () =>
      ed.chain().focus().mergeOrSplit().run()
    )

    const shadeBtn = h('button', 'doc-tbl-btn')
    shadeBtn.type = 'button'
    shadeBtn.title = 'Cell background shading'
    shadeBtn.append(h('span', '', 'Shading'), svgIcon('chevronDown', 'ic-xs'))
    shadeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      void showContextMenu(
        CELL_SHADING_COLORS.map((c, idx) => ({
          id: String(idx),
          label: c.label
        })),
        anchorFromElement(shadeBtn)
      ).then((chosen) => {
        if (chosen !== null) {
          const item = CELL_SHADING_COLORS[parseInt(chosen, 10)]
          if (item) {
            ed.chain().focus().setCellAttribute('backgroundColor', item.hex).run()
          }
        }
      })
    })
    pill.append(shadeBtn, h('span', 'doc-fb-sep'))

    const delBtn = h('button', 'doc-tbl-btn is-danger')
    delBtn.type = 'button'
    delBtn.title = 'Delete entire table'
    delBtn.append(svgIcon('trash', 'ic-xs'))
    delBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      ed.chain().focus().deleteTable().run()
      this.hide()
    })
    pill.append(delBtn)

    document.body.append(pill)
    this.pillEl = pill
  }

  private positionPill(ed: Editor): void {
    if (!this.pillEl) return
    const { from } = ed.state.selection
    const domAt = ed.view.domAtPos(from)
    const startEl =
      domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement
    const tableEl = startEl?.closest('table')
    if (!tableEl) {
      this.hide()
      return
    }
    const r = tableEl.getBoundingClientRect()
    const pillW = this.pillEl.offsetWidth || 440
    const pillH = this.pillEl.offsetHeight || 30
    const left = Math.max(10, Math.min(r.left, window.innerWidth - pillW - 10))
    const top = r.top - pillH - 6 >= 42 ? r.top - pillH - 6 : Math.min(window.innerHeight - pillH - 10, r.bottom + 6)
    this.pillEl.style.left = `${Math.round(left)}px`
    this.pillEl.style.top = `${Math.round(top)}px`
  }

  dispose(): void {
    this.hide()
  }
}

// ---------------------------------------------------------------------------
// 5. Floating In-Document Search & Replace Bar (`Mod+F` / `Mod+H`)
// ---------------------------------------------------------------------------

export class DocSearchBar {
  readonly el: HTMLElement
  private findInput: HTMLInputElement
  private replaceInput: HTMLInputElement
  private replaceRow: HTMLElement
  private toggleReplaceBtn: HTMLButtonElement
  private counterEl: HTMLSpanElement
  private isOpen = false

  constructor(
    private getEditor: () => Editor | null,
    private getWorkflowMode: () => DocumentWorkflowMode,
    private onRestoreFocus?: () => void
  ) {
    this.el = h('div', 'doc-search-bar')
    this.el.hidden = true
    this.el.setAttribute('data-own-keys', '1')

    const findRow = h('div', 'doc-search-row')
    this.findInput = h('input', 'doc-search-input')
    this.findInput.setAttribute('data-own-keys', '1')
    this.findInput.type = 'text'
    this.findInput.placeholder = 'Find in document…'

    this.counterEl = h('span', 'doc-search-count', '0 / 0')

    const prevBtn = h('button', 'doc-fb-btn')
    prevBtn.type = 'button'
    prevBtn.title = 'Previous match (Shift+Enter)'
    prevBtn.append(svgIcon('chevronUp', 'ic-xs'))
    prevBtn.addEventListener('click', () => this.stepMatch(-1))

    const nextBtn = h('button', 'doc-fb-btn')
    nextBtn.type = 'button'
    nextBtn.title = 'Next match (Enter)'
    nextBtn.append(svgIcon('chevronDown', 'ic-xs'))
    nextBtn.addEventListener('click', () => this.stepMatch(1))

    const toggleReplaceBtn = h('button', 'doc-fb-btn')
    toggleReplaceBtn.type = 'button'
    toggleReplaceBtn.title = 'Toggle Replace (Ctrl+H)'
    toggleReplaceBtn.append(svgIcon('edit', 'ic-xs'))
    toggleReplaceBtn.addEventListener('click', () => {
      if (this.getWorkflowMode() === 'read') return
      this.replaceRow.hidden = !this.replaceRow.hidden
      if (!this.replaceRow.hidden) this.replaceInput.focus()
    })
    this.toggleReplaceBtn = toggleReplaceBtn

    const closeBtn = h('button', 'doc-fb-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Close (Escape)'
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => this.close())

    findRow.append(
      svgIcon('search', 'ic-xs'),
      this.findInput,
      this.counterEl,
      prevBtn,
      nextBtn,
      toggleReplaceBtn,
      closeBtn
    )

    this.replaceRow = h('div', 'doc-search-row doc-replace-row')
    this.replaceRow.hidden = true
    this.replaceInput = h('input', 'doc-search-input')
    this.replaceInput.setAttribute('data-own-keys', '1')
    this.replaceInput.type = 'text'
    this.replaceInput.placeholder = 'Replace with…'

    const repOneBtn = h('button', 'doc-search-act-btn', 'Replace')
    repOneBtn.type = 'button'
    repOneBtn.addEventListener('click', () => this.replaceCurrent())

    const repAllBtn = h('button', 'doc-search-act-btn', 'All')
    repAllBtn.type = 'button'
    repAllBtn.addEventListener('click', () => this.replaceAll())

    this.replaceRow.append(this.replaceInput, repOneBtn, repAllBtn)
    this.el.append(findRow, this.replaceRow)

    this.findInput.addEventListener('input', () => this.runSearch(0, true))
    this.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.stepMatch(e.shiftKey ? -1 : 1)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.close()
      }
    })
    this.replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.replaceCurrent()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.close()
      }
    })
  }

  syncReadMode(isRead: boolean): void {
    this.toggleReplaceBtn.hidden = isRead
    if (isRead) this.replaceRow.hidden = true
  }

  open(withReplace = false): void {
    const ed = this.getEditor()
    const isRead = this.getWorkflowMode() === 'read'
    this.isOpen = true
    this.el.hidden = false
    this.toggleReplaceBtn.hidden = isRead
    this.replaceRow.hidden = !withReplace || isRead

    if (ed && !ed.state.selection.empty) {
      const sel = ed.state.doc.textBetween(ed.state.selection.from, ed.state.selection.to, ' ').trim()
      if (sel && sel.length <= 80 && !sel.includes('\n')) {
        this.findInput.value = sel
      }
    }
    this.runSearch(0, false)
    if (withReplace && this.findInput.value && !this.replaceRow.hidden) {
      this.replaceInput.focus()
      this.replaceInput.select()
    } else {
      this.findInput.focus()
      this.findInput.select()
    }
  }

  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    this.el.hidden = true
    const ed = this.getEditor()
    if (ed) {
      updateDocSearch(ed, '', 0, false)
    }
    if (this.onRestoreFocus) this.onRestoreFocus()
    else ed?.commands.focus()
  }

  syncOnDocChange(): void {
    if (!this.isOpen) return
    const ed = this.getEditor()
    if (!ed) return
    const st = docSearchPluginKey.getState(ed.state)
    this.updateCounter(st?.matches.length ?? 0, st?.activeIndex ?? 0)
  }

  private runSearch(index: number, scroll: boolean): void {
    const ed = this.getEditor()
    if (!ed) return
    const st = updateDocSearch(ed, this.findInput.value, index, scroll)
    this.updateCounter(st.matches.length, st.activeIndex)
  }

  private stepMatch(delta: 1 | -1): void {
    const ed = this.getEditor()
    if (!ed) return
    const cur = docSearchPluginKey.getState(ed.state)
    const nextIdx = (cur?.activeIndex ?? 0) + delta
    this.runSearch(nextIdx, true)
  }

  private replaceCurrent(): void {
    const ed = this.getEditor()
    if (!ed || this.getWorkflowMode() === 'read') return
    const st = docSearchPluginKey.getState(ed.state)
    if (!st || st.matches.length === 0) return
    const target = st.matches[st.activeIndex]
    if (!target) return
    const replacement = this.replaceInput.value
    const tr = ed.state.tr.insertText(replacement, target.from, target.to)
    tr.setSelection(TextSelection.create(tr.doc, target.from + replacement.length))
    ed.view.dispatch(tr.scrollIntoView())
    this.runSearch(st.activeIndex, true)
  }

  private replaceAll(): void {
    const ed = this.getEditor()
    if (!ed || this.getWorkflowMode() === 'read') return
    const st = docSearchPluginKey.getState(ed.state)
    if (!st || st.matches.length === 0) return
    const replacement = this.replaceInput.value
    const tr = ed.state.tr
    for (let i = st.matches.length - 1; i >= 0; i--) {
      const m = st.matches[i]
      tr.insertText(replacement, m.from, m.to)
    }
    ed.view.dispatch(tr)
    this.runSearch(0, false)
  }

  private updateCounter(total: number, activeIdx: number): void {
    this.counterEl.textContent = total === 0 ? '0 / 0' : `${activeIdx + 1} / ${total}`
  }

  dispose(): void {
    this.el.remove()
  }
}
