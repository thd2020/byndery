import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import {
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Text
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import { t, uiLocale } from '../../../../../shared/i18n/index.ts'
import { dirname, isWindowsPath, join } from '../../../../../shared/paths'
import { h } from '../../../bridge'
import { svgIcon, type IconName } from '../../../icons'
import { extractHeadings, type OutlineHeading } from './outline'
import {
  BlockMathWidget,
  CodeBlockHeaderWidget,
  CollapsedCodePlaceholderWidget,
  DetailsBlockWidget,
  FrontmatterWidget,
  InlineMathWidget,
  MarkdownImageWidget,
  MermaidBlockWidget,
  MermaidSplitPreviewWidget,
  detectFrontmatter,
  findInlineMathSpans,
  localizeCalloutType,
  type FrontmatterBlock,
  type MermaidViewMode
} from './rich-blocks'
import { MarkdownTableWidget, parseGfmTable } from './table-widget'

// ---------------------------------------------------------------------------
// Per-Instance UI State Effects & Field (ZERO module-level globals!)
// ---------------------------------------------------------------------------

export const setMdFocusedEffect = StateEffect.define<boolean>()
export const setMdDragFreezeEffect = StateEffect.define<{
  frozen: boolean
  ranges?: Array<[number, number]>
}>()
export const setMdDarkEffect = StateEffect.define<boolean>()
export const setMdFocusModeEffect = StateEffect.define<boolean>()
export const toggleCalloutFoldEffect = StateEffect.define<number>() // start line number
export const toggleCodeCollapseEffect = StateEffect.define<number>() // start line number
export const setMermaidViewEffect = StateEffect.define<{ line: number; mode: MermaidViewMode }>()
export const setFrontmatterRawEffect = StateEffect.define<boolean>()
export const toggleFrontmatterCollapseEffect = StateEffect.define<void>()
export const setTableRawEffect = StateEffect.define<{ line: number; raw: boolean }>()
export const setBlockRawEffect = StateEffect.define<{ line: number; raw: boolean }>()
export const setMdViewportToEffect = StateEffect.define<number>()
export const setMdDocPathEffect = StateEffect.define<string>()
export const setMdLocaleEffect = StateEffect.define<string>()

export interface MdUiState {
  focused: boolean
  dragFrozen: boolean
  frozenRanges: Array<[number, number]>
  dark: boolean
  focusMode: boolean
  foldedCallouts: Set<number> // lines whose fold state is toggled away from default
  collapsedCode: Set<number>
  mermaidModes: Map<number, MermaidViewMode>
  rawFrontmatter: boolean
  frontmatterCollapsed: boolean
  rawTables: Set<number>
  rawBlocks: Set<number>
  viewportTo: number
  docPath: string
  locale: string
}

function remapLineSet(set: Set<number>, prevDoc: Text, nextDoc: Text, mapPos: (p: number) => number): Set<number> {
  if (set.size === 0) return set
  const out = new Set<number>()
  for (const lineNo of set) {
    if (lineNo < 1 || lineNo > prevDoc.lines) continue
    const pos = mapPos(prevDoc.line(lineNo).from)
    if (pos >= 0 && pos <= nextDoc.length) out.add(nextDoc.lineAt(pos).number)
  }
  return out
}

function remapLineMap<T>(
  map: Map<number, T>,
  prevDoc: Text,
  nextDoc: Text,
  mapPos: (p: number) => number
): Map<number, T> {
  if (map.size === 0) return map
  const out = new Map<number, T>()
  for (const [lineNo, val] of map) {
    if (lineNo < 1 || lineNo > prevDoc.lines) continue
    const pos = mapPos(prevDoc.line(lineNo).from)
    if (pos >= 0 && pos <= nextDoc.length) out.set(nextDoc.lineAt(pos).number, val)
  }
  return out
}

export function createMdUiStateField(
  initialDark: boolean,
  initialFocusMode: boolean,
  initialDocPath = ''
): StateField<MdUiState> {
  return StateField.define<MdUiState>({
    create: () => ({
      focused: false,
      dragFrozen: false,
      frozenRanges: [],
      dark: initialDark,
      focusMode: initialFocusMode,
      foldedCallouts: new Set(),
      collapsedCode: new Set(),
      mermaidModes: new Map(),
      rawFrontmatter: false,
      frontmatterCollapsed: false,
      rawTables: new Set(),
      rawBlocks: new Set(),
      viewportTo: 0,
      docPath: initialDocPath,
      locale: uiLocale()
    }),
    update(val, tr) {
      let next = val
      const ensureClone = (): MdUiState => {
        if (next === val) {
          next = {
            ...val,
            foldedCallouts: new Set(val.foldedCallouts),
            collapsedCode: new Set(val.collapsedCode),
            mermaidModes: new Map(val.mermaidModes),
            rawTables: new Set(val.rawTables),
            rawBlocks: new Set(val.rawBlocks)
          }
        }
        return next
      }

      if (tr.docChanged) {
        const mapPos = (p: number): number => tr.changes.mapPos(p, 1)
        const prevDoc = tr.startState.doc
        const nextDoc = tr.state.doc
        const c = ensureClone()
        c.foldedCallouts = remapLineSet(val.foldedCallouts, prevDoc, nextDoc, mapPos)
        c.collapsedCode = remapLineSet(val.collapsedCode, prevDoc, nextDoc, mapPos)
        c.mermaidModes = remapLineMap(val.mermaidModes, prevDoc, nextDoc, mapPos)
        c.rawTables = remapLineSet(val.rawTables, prevDoc, nextDoc, mapPos)
        c.rawBlocks = remapLineSet(val.rawBlocks, prevDoc, nextDoc, mapPos)
      }

      for (const eff of tr.effects) {
        if (eff.is(setMdFocusedEffect)) {
          ensureClone().focused = eff.value
        } else if (eff.is(setMdDragFreezeEffect)) {
          const c = ensureClone()
          c.dragFrozen = eff.value.frozen
          c.frozenRanges = eff.value.ranges ?? []
        } else if (eff.is(setMdDarkEffect)) {
          ensureClone().dark = eff.value
        } else if (eff.is(setMdFocusModeEffect)) {
          ensureClone().focusMode = eff.value
        } else if (eff.is(toggleCalloutFoldEffect)) {
          const c = ensureClone()
          if (c.foldedCallouts.has(eff.value)) c.foldedCallouts.delete(eff.value)
          else c.foldedCallouts.add(eff.value)
        } else if (eff.is(toggleCodeCollapseEffect)) {
          const c = ensureClone()
          if (c.collapsedCode.has(eff.value)) c.collapsedCode.delete(eff.value)
          else c.collapsedCode.add(eff.value)
        } else if (eff.is(setMermaidViewEffect)) {
          ensureClone().mermaidModes.set(eff.value.line, eff.value.mode)
        } else if (eff.is(setFrontmatterRawEffect)) {
          ensureClone().rawFrontmatter = eff.value
        } else if (eff.is(toggleFrontmatterCollapseEffect)) {
          const c = ensureClone()
          c.frontmatterCollapsed = !c.frontmatterCollapsed
        } else if (eff.is(setTableRawEffect)) {
          const c = ensureClone()
          if (eff.value.raw) c.rawTables.add(eff.value.line)
          else c.rawTables.delete(eff.value.line)
        } else if (eff.is(setBlockRawEffect)) {
          const c = ensureClone()
          if (eff.value.raw) c.rawBlocks.add(eff.value.line)
          else c.rawBlocks.delete(eff.value.line)
        } else if (eff.is(setMdViewportToEffect)) {
          if (eff.value > next.viewportTo) ensureClone().viewportTo = eff.value
        } else if (eff.is(setMdDocPathEffect)) {
          if (eff.value !== next.docPath) ensureClone().docPath = eff.value
        } else if (eff.is(setMdLocaleEffect)) {
          if (eff.value !== next.locale) ensureClone().locale = eff.value
        }
      }
      return next
    }
  })
}

// ---------------------------------------------------------------------------
// Document Index (frontmatter, link defs, footnotes, callouts, block math, details)
// ---------------------------------------------------------------------------

export type CalloutSemanticKind = 'note' | 'tip' | 'important' | 'warning' | 'caution' | 'quote'

export interface CalloutInfo {
  startLine: number
  endLine: number
  rawType: string
  kind: CalloutSemanticKind
  customTitle: string
  title: string
  foldChar: '+' | '-' | null
  defaultFolded: boolean
}

export interface BlockMathInfo {
  from: number
  to: number
  startLine: number
  endLine: number
  tex: string
  style: 'dollar' | 'fence'
}

export interface DetailsBlockInfo {
  from: number
  to: number
  startLine: number
  endLine: number
  rawHtml: string
}

export interface FootnoteDefInfo {
  label: string
  text: string
  pos: number
  line: number
}

export interface LinkDefInfo {
  url: string
  title: string
  line: number
}

export interface DocIndex {
  frontmatter: FrontmatterBlock | null
  linkDefs: Map<string, LinkDefInfo>
  footnotes: Map<string, FootnoteDefInfo>
  headingsBySlug: Map<string, OutlineHeading>
  callouts: Map<number, CalloutInfo>
  calloutLineOwner: Map<number, CalloutInfo>
  blockMath: BlockMathInfo[]
  detailsBlocks: DetailsBlockInfo[]
}

function classifyCalloutKind(rawType: string): CalloutSemanticKind {
  const t = rawType.toUpperCase()
  if (t === 'TIP' || t === 'HINT' || t === 'SUCCESS' || t === 'CHECK' || t === 'DONE') return 'tip'
  if (t === 'IMPORTANT' || t === 'ABSTRACT' || t === 'SUMMARY' || t === 'TLDR' || t === 'EXAMPLE') return 'important'
  if (t === 'WARNING' || t === 'ATTENTION' || t === 'QUESTION' || t === 'FAQ' || t === 'HELP') return 'warning'
  if (t === 'CAUTION' || t === 'DANGER' || t === 'ERROR' || t === 'FAILURE' || t === 'BUG') return 'caution'
  if (t === 'QUOTE' || t === 'CITE') return 'quote'
  return 'note'
}

function calloutIconName(kind: CalloutSemanticKind): IconName {
  switch (kind) {
    case 'tip':
      return 'sparkle'
    case 'important':
      return 'bell'
    case 'warning':
      return 'warning'
    case 'caution':
      return 'warning'
    case 'quote':
      return 'quote'
    default:
      return 'callout'
  }
}

function buildDocIndex(doc: Text): DocIndex {
  const frontmatter = detectFrontmatter(doc)
  const linkDefs = new Map<string, LinkDefInfo>()
  const footnotes = new Map<string, FootnoteDefInfo>()
  const callouts = new Map<number, CalloutInfo>()
  const calloutLineOwner = new Map<number, CalloutInfo>()
  const blockMath: BlockMathInfo[] = []
  const detailsBlocks: DetailsBlockInfo[] = []

  const fullText = doc.toString()
  const headingsBySlug = new Map<string, OutlineHeading>()
  for (const hd of extractHeadings(fullText)) headingsBySlug.set(hd.slug, hd)

  const startLine = frontmatter ? frontmatter.endLine + 1 : 1
  const total = doc.lines

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let fenceInfo = ''
  let fenceStartLine = 0

  for (let i = startLine; i <= total; i++) {
    const lineObj = doc.line(i)
    const text = lineObj.text

    // Track fenced code blocks (also captures ```math / ```latex / ```tex as BlockMath).
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(text)
    if (fenceMatch) {
      const ch = fenceMatch[1][0] as '`' | '~'
      const len = fenceMatch[1].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
        fenceInfo = fenceMatch[2].trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        fenceStartLine = i
        continue
      } else if (fenceChar === ch && len >= fenceLen && /^\s*$/.test(fenceMatch[2])) {
        if (fenceInfo === 'math' || fenceInfo === 'latex' || fenceInfo === 'tex') {
          const openLine = doc.line(fenceStartLine)
          const bodyFrom = fenceStartLine + 1 <= i - 1 ? doc.line(fenceStartLine + 1).from : openLine.to
          const bodyTo = fenceStartLine + 1 <= i - 1 ? doc.line(i - 1).to : bodyFrom
          blockMath.push({
            from: openLine.from,
            to: lineObj.to,
            startLine: fenceStartLine,
            endLine: i,
            tex: doc.sliceString(bodyFrom, bodyTo).trim(),
            style: 'fence'
          })
        }
        fenceChar = null
        fenceLen = 0
        fenceInfo = ''
        continue
      }
    }
    if (fenceChar) continue

    // Block math: $$ ... $$ (single-line or multi-line).
    const trimmed = text.trim()
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blockMath.push({
          from: lineObj.from,
          to: lineObj.to,
          startLine: i,
          endLine: i,
          tex: trimmed.slice(2, -2).trim(),
          style: 'dollar'
        })
        continue
      }
      if (trimmed === '$$') {
        let closeLine = -1
        for (let j = i + 1; j <= Math.min(total, i + 120); j++) {
          if (doc.line(j).text.trim() === '$$') {
            closeLine = j
            break
          }
        }
        if (closeLine > i) {
          const bodyFrom = i + 1 <= closeLine - 1 ? doc.line(i + 1).from : lineObj.to
          const bodyTo = i + 1 <= closeLine - 1 ? doc.line(closeLine - 1).to : bodyFrom
          blockMath.push({
            from: lineObj.from,
            to: doc.line(closeLine).to,
            startLine: i,
            endLine: closeLine,
            tex: doc.sliceString(bodyFrom, bodyTo).trim(),
            style: 'dollar'
          })
          i = closeLine
          continue
        }
      }
    }

    // Standalone <details>...</details> block.
    if (/^\s*<details\b[^>]*>/i.test(text)) {
      if (/<\/details>\s*$/i.test(text)) {
        detailsBlocks.push({
          from: lineObj.from,
          to: lineObj.to,
          startLine: i,
          endLine: i,
          rawHtml: text
        })
        continue
      }
      let closeLine = -1
      for (let j = i + 1; j <= Math.min(total, i + 80); j++) {
        if (/<\/details>/i.test(doc.line(j).text)) {
          closeLine = j
          break
        }
      }
      if (closeLine > i) {
        const endObj = doc.line(closeLine)
        detailsBlocks.push({
          from: lineObj.from,
          to: endObj.to,
          startLine: i,
          endLine: closeLine,
          rawHtml: doc.sliceString(lineObj.from, endObj.to)
        })
        i = closeLine
        continue
      }
    }

    // Footnote definition: [^label]: body
    const fnDef = /^\s{0,3}\[\^([^\n\]]+)\]:\s*(.*)$/.exec(text)
    if (fnDef) {
      const label = fnDef[1].trim()
      const parts = [fnDef[2].trim()]
      let j = i + 1
      while (j <= total) {
        const nextTxt = doc.line(j).text
        if (/^(?: {2,}|\t)\S/.test(nextTxt)) {
          parts.push(nextTxt.trim())
          j++
        } else break
      }
      footnotes.set(label, {
        label,
        text: parts.filter(Boolean).join(' '),
        pos: lineObj.from,
        line: i
      })
      continue
    }

    // Reference link definition: [id]: url "title"
    const refDef = /^\s{0,3}\[([^\^\n\]][^\n\]]*)\]:\s*<?([^>\s]+)>?(?:\s+["'(]([^"')]+)["')])?\s*$/.exec(text)
    if (refDef) {
      const key = refDef[1].trim().toLowerCase()
      linkDefs.set(key, {
        url: refDef[2],
        title: refDef[3] ?? '',
        line: i
      })
      continue
    }

    // GitHub Alerts & Obsidian Foldable Callouts: > [!NOTE]+ Title
    const calloutMatch = /^\s{0,3}>\s*\[!([A-Za-z0-9_-]+)\]([+-])?(?:\s+(.*))?$/.exec(text)
    if (calloutMatch && !calloutLineOwner.has(i)) {
      const rawType = calloutMatch[1]
      const foldChar = (calloutMatch[2] as '+' | '-' | undefined) ?? null
      const customTitle = (calloutMatch[3] ?? '').trim()
      const defaultTitle = rawType[0].toUpperCase() + rawType.slice(1).toLowerCase()
      let endLine = i
      while (endLine + 1 <= total && /^\s{0,3}>/.test(doc.line(endLine + 1).text)) {
        endLine++
      }
      const info: CalloutInfo = {
        startLine: i,
        endLine,
        rawType,
        kind: classifyCalloutKind(rawType),
        customTitle,
        title: customTitle || defaultTitle,
        foldChar,
        defaultFolded: foldChar === '-'
      }
      callouts.set(i, info)
      for (let ln = i; ln <= endLine; ln++) calloutLineOwner.set(ln, info)
    }
  }

  return {
    frontmatter,
    linkDefs,
    footnotes,
    headingsBySlug,
    callouts,
    calloutLineOwner,
    blockMath,
    detailsBlocks
  }
}

export const docIndexField = StateField.define<DocIndex>({
  create: (state) => buildDocIndex(state.doc),
  update(val, tr) {
    return tr.docChanged ? buildDocIndex(tr.state.doc) : val
  }
})

// ---------------------------------------------------------------------------
// Selection Touch Helpers (respects per-instance focus + mouse-drag freeze!)
// ---------------------------------------------------------------------------

function effectiveRanges(state: EditorState, ui: MdUiState): Array<[number, number]> {
  if (!ui.focused) return []
  if (ui.dragFrozen) return ui.frozenRanges
  return state.selection.ranges.map((r) => [r.from, r.to])
}

function touchesRange(state: EditorState, ui: MdUiState, from: number, to: number): boolean {
  const ranges = effectiveRanges(state, ui)
  for (const [a, b] of ranges) {
    if (a <= to && b >= from) return true
  }
  return false
}

function lineTouches(state: EditorState, ui: MdUiState, from: number, to: number): boolean {
  const a = state.doc.lineAt(from).from
  const b = state.doc.lineAt(to).to
  return touchesRange(state, ui, a, b)
}

function isCalloutFolded(info: CalloutInfo, ui: MdUiState): boolean {
  const toggled = ui.foldedCallouts.has(info.startLine)
  return toggled ? !info.defaultFolded : info.defaultFolded
}

// ---------------------------------------------------------------------------
// Inline & Micro Widgets
// ---------------------------------------------------------------------------

class BulletWidget extends WidgetType {
  constructor(readonly depth: number) {
    super()
  }
  eq(other: BulletWidget): boolean {
    return other.depth === this.depth
  }
  toDOM(): HTMLElement {
    const s = h('span', `md-bullet md-bullet-d${Math.min(this.depth, 3)}`)
    s.textContent = this.depth === 1 ? '◦' : this.depth >= 2 ? '▪' : '•'
    return s
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number,
    readonly locale: string
  ) {
    super()
  }
  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos && other.locale === this.locale
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'md-check'
    box.checked = this.checked
    box.setAttribute(
      'aria-label',
      this.checked ? t('modes.markdown.task.completed') : t('modes.markdown.task.incomplete')
    )
    box.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      view.dispatch({
        changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? ' ' : 'x' }
      })
    })
    return box
  }
  ignoreEvent(): boolean {
    return true
  }
}

class HorizontalRuleWidget extends WidgetType {
  eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    return h('span', 'md-hr')
  }
}

class EmptyInlineWidget extends WidgetType {
  eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    return h('span', 'md-empty-hide')
  }
}

class CalloutHeaderWidget extends WidgetType {
  constructor(
    readonly info: CalloutInfo,
    readonly folded: boolean,
    readonly locale: string
  ) {
    super()
  }
  eq(other: CalloutHeaderWidget): boolean {
    return (
      other.info.kind === this.info.kind &&
      other.info.rawType === this.info.rawType &&
      other.info.customTitle === this.info.customTitle &&
      other.info.foldChar === this.info.foldChar &&
      other.info.startLine === this.info.startLine &&
      other.folded === this.folded &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = h('span', `md-callout-head md-callout-head-${this.info.kind}`)
    wrap.append(svgIcon(calloutIconName(this.info.kind), 'ic-xs md-callout-icon'))
    const heading = this.info.customTitle || localizeCalloutType(this.info.rawType)
    wrap.append(h('span', 'md-callout-title', heading))

    if (this.info.foldChar !== null || this.info.endLine > this.info.startLine) {
      const btn = h('button', 'md-callout-fold-btn')
      btn.type = 'button'
      btn.title = this.folded ? t('modes.markdown.callout.expand') : t('modes.markdown.callout.collapse')
      btn.append(svgIcon(this.folded ? 'chevronRight' : 'chevronDown', 'ic-xs'))
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        view.dispatch({ effects: toggleCalloutFoldEffect.of(this.info.startLine) })
      })
      wrap.append(btn)
    }
    return wrap
  }
  ignoreEvent(): boolean {
    return true
  }
}

class CollapsedCalloutBodyWidget extends WidgetType {
  constructor(
    readonly hiddenLines: number,
    readonly startLine: number,
    readonly locale: string
  ) {
    super()
  }
  eq(other: CollapsedCalloutBodyWidget): boolean {
    return (
      other.hiddenLines === this.hiddenLines &&
      other.startLine === this.startLine &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const btn = h(
      'button',
      'md-callout-collapsed-pill',
      t('modes.markdown.callout.collapsedLines', { count: this.hiddenLines })
    )
    btn.type = 'button'
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      view.dispatch({ effects: toggleCalloutFoldEffect.of(this.startLine) })
    })
    return btn
  }
  ignoreEvent(): boolean {
    return true
  }
}

class ExitRawBlockPillWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly onDone: (view: EditorView) => void
  ) {
    super()
  }
  eq(other: ExitRawBlockPillWidget): boolean {
    return other.label === this.label
  }
  toDOM(view: EditorView): HTMLElement {
    const bar = h('div', 'md-raw-exit-bar')
    bar.setAttribute('contenteditable', 'false')
    const btn = h('button', 'md-block-tool-btn')
    btn.type = 'button'
    btn.append(svgIcon('eye', 'ic-xs'), h('span', '', this.label))
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.onDone(view)
    })
    bar.append(btn)
    return bar
  }
  ignoreEvent(): boolean {
    return true
  }
}

// Footnote hover tooltip singleton (appended to document.body, never inside .cm-content)
let footnoteTooltipEl: HTMLElement | null = null
function showFootnoteTooltip(anchor: HTMLElement, label: string, text: string): void {
  hideFootnoteTooltip()
  const tip = h('div', 'md-fn-tooltip')
  tip.append(
    h('span', 'md-fn-tooltip-id', `[^${label}]`),
    h('span', 'md-fn-tooltip-body', text || t('modes.markdown.footnote.noDefinition'))
  )
  document.body.append(tip)
  const r = anchor.getBoundingClientRect()
  const maxW = 340
  const left = Math.max(10, Math.min(r.left, window.innerWidth - maxW - 10))
  const top = r.top > 72 ? r.top - tip.offsetHeight - 8 : r.bottom + 8
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(Math.max(8, top))}px`
  footnoteTooltipEl = tip
}
export function hideFootnoteTooltip(): void {
  footnoteTooltipEl?.remove()
  footnoteTooltipEl = null
}

class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly def: FootnoteDefInfo | undefined
  ) {
    super()
  }
  eq(other: FootnoteRefWidget): boolean {
    return other.label === this.label && other.def?.text === this.def?.text && other.def?.pos === this.def?.pos
  }
  toDOM(view: EditorView): HTMLElement {
    const sup = h('sup', `md-fn-ref${this.def ? '' : ' is-missing'}`, this.label)
    sup.setAttribute('contenteditable', 'false')
    sup.addEventListener('mouseenter', () => {
      showFootnoteTooltip(sup, this.label, this.def?.text ?? '')
    })
    sup.addEventListener('mouseleave', hideFootnoteTooltip)
    sup.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      hideFootnoteTooltip()
      if (this.def) {
        view.dispatch({
          selection: { anchor: this.def.pos },
          effects: EditorView.scrollIntoView(this.def.pos, { y: 'center' })
        })
        view.focus()
      }
    })
    return sup
  }
  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Public Options & Live Preview Extension Builder
// ---------------------------------------------------------------------------

export interface LivePreviewOptions {
  docPath: () => string
  isDark: () => boolean
  isFocusMode: () => boolean
  openLink: (target: string, external: boolean) => void
  jumpToLine: (line: number) => void
}

const hideInline = Decoration.replace({})
const lineDeco = (cls: string): Decoration => Decoration.line({ class: cls })
const markDeco = (cls: string, attrs?: Record<string, string>): Decoration =>
  attrs ? Decoration.mark({ class: cls, attributes: attrs }) : Decoration.mark({ class: cls })

interface BlockReplacementSpan {
  from: number
  to: number
  deco: Decoration
  priority: number
}

function hasAncestor(node: ReturnType<typeof syntaxTree>['topNode'], name: string): boolean {
  let cur = node.parent
  while (cur) {
    if (cur.name === name) return true
    cur = cur.parent
  }
  return false
}

function buildBlockDecorations(
  state: EditorState,
  uiField: StateField<MdUiState>,
  opts: LivePreviewOptions
): { set: DecorationSet; replacedRanges: Array<[number, number]> } {
  const ui = state.field(uiField)
  const idx = state.field(docIndexField, false) ?? buildDocIndex(state.doc)
  const doc = state.doc

  const replacements: BlockReplacementSpan[] = []
  const pointWidgets: Range<Decoration>[] = []

  // 1. Frontmatter Properties Card (top of doc)
  if (idx.frontmatter) {
    const fm = idx.frontmatter
    if (ui.rawFrontmatter) {
      pointWidgets.push(
        Decoration.widget({
          block: true,
          side: -1,
          widget: new ExitRawBlockPillWidget(t('modes.markdown.rawExit.propertiesCard'), (view) => {
            view.dispatch({ effects: setFrontmatterRawEffect.of(false) })
          })
        }).range(0)
      )
    } else {
      replacements.push({
        from: fm.from,
        to: fm.to,
        priority: 100,
        deco: Decoration.replace({
          block: true,
          widget: new FrontmatterWidgetWithView(fm, ui.frontmatterCollapsed, ui.locale)
        })
      })
    }
  }

  const fmEnd = idx.frontmatter && !ui.rawFrontmatter ? idx.frontmatter.to : -1

  // 2. Folded Callout Bodies
  for (const info of idx.callouts.values()) {
    if (info.endLine <= info.startLine) continue
    if (!isCalloutFolded(info, ui)) continue
    const bodyFrom = doc.line(info.startLine + 1).from
    const bodyTo = doc.line(info.endLine).to
    if (bodyFrom <= fmEnd) continue
    replacements.push({
      from: bodyFrom,
      to: bodyTo,
      priority: 90,
      deco: Decoration.replace({
        block: true,
        widget: new CollapsedCalloutBodyWidget(info.endLine - info.startLine, info.startLine, ui.locale)
      })
    })
  }

  // 3. Block Math ($$...$$ and ```math)
  for (const m of idx.blockMath) {
    if (m.from <= fmEnd) continue
    const isRaw = ui.rawBlocks.has(m.startLine) || touchesRange(state, ui, m.from, m.to)
    if (isRaw) {
      if (ui.rawBlocks.has(m.startLine)) {
        pointWidgets.push(
          Decoration.widget({
            block: true,
            side: -1,
            widget: new ExitRawBlockPillWidget(t('modes.markdown.rawExit.renderEquation'), (view) => {
              view.dispatch({ effects: setBlockRawEffect.of({ line: m.startLine, raw: false }) })
            })
          }).range(m.from)
        )
      }
      continue
    }
    replacements.push({
      from: m.from,
      to: m.to,
      priority: 80,
      deco: Decoration.replace({
        block: true,
        widget: new BlockMathWidgetWithView(m.tex, m.from, m.to, m.startLine, m.style, ui.locale)
      })
    })
  }

  // 4. <details> Blocks
  for (const d of idx.detailsBlocks) {
    if (d.from <= fmEnd) continue
    const isRaw = ui.rawBlocks.has(d.startLine) || touchesRange(state, ui, d.from, d.to)
    if (isRaw) {
      if (ui.rawBlocks.has(d.startLine)) {
        pointWidgets.push(
          Decoration.widget({
            block: true,
            side: -1,
            widget: new ExitRawBlockPillWidget(t('modes.markdown.rawExit.renderDetails'), (view) => {
              view.dispatch({ effects: setBlockRawEffect.of({ line: d.startLine, raw: false }) })
            })
          }).range(d.from)
        )
      }
      continue
    }
    replacements.push({
      from: d.from,
      to: d.to,
      priority: 75,
      deco: Decoration.replace({
        block: true,
        widget: new DetailsBlockWidgetWithView(
          d.rawHtml,
          d.startLine,
          (href) => {
            handleHrefNavigation(href, state, opts)
          },
          ui.locale
        )
      })
    })
  }

  // 5. Tables & Fenced Code / Mermaid from Lezer syntaxTree
  const parseLimit = Math.min(doc.length, Math.max(48_000, ui.viewportTo + 4000))
  const tree = ensureSyntaxTree(state, parseLimit, 40) ?? syntaxTree(state)
  const blockMathStarts = new Set(idx.blockMath.map((b) => b.startLine))

  tree.iterate({
    enter: (n) => {
      if (n.name === 'Document') return undefined
      if (fmEnd >= 0 && n.to <= fmEnd) return false

      if (n.name === 'Table') {
        if (fmEnd >= 0 && n.from <= fmEnd) return false
        if (hasAncestor(n.node, 'Blockquote')) return false
        const startLine = doc.lineAt(n.from).number
        if (ui.rawTables.has(startLine)) {
          pointWidgets.push(
            Decoration.widget({
              block: true,
              side: -1,
              widget: new ExitRawBlockPillWidget(t('modes.markdown.rawExit.interactiveTable'), (view) => {
                view.dispatch({ effects: setTableRawEffect.of({ line: startLine, raw: false }) })
              })
            }).range(n.from)
          )
        } else {
          const rawText = doc.sliceString(n.from, n.to)
          if (!parseGfmTable(rawText)) return false
          replacements.push({
            from: n.from,
            to: n.to,
            priority: 70,
            deco: Decoration.replace({
              block: true,
              widget: new TableWidgetWithView(
                rawText,
                n.from,
                n.to,
                startLine,
                (href) => {
                  handleHrefNavigation(href, state, opts)
                },
                ui.locale
              )
            })
          })
        }
        return false
      }

      if (n.name === 'FencedCode') {
        if (fmEnd >= 0 && n.from <= fmEnd) return false
        const startLineObj = doc.lineAt(n.from)
        const endLineObj = doc.lineAt(n.to)
        const startLine = startLineObj.number
        const endLine = endLineObj.number

        if (blockMathStarts.has(startLine)) return false

        const infoNode = n.node.getChild('CodeInfo')
        const rawLang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : ''
        const langLower = rawLang.split(/\s+/)[0]?.toLowerCase() ?? ''

        const bodyStartLine = Math.min(startLine + 1, endLine)
        const closingLineText = endLineObj.text.trim()
        const hasClosingFence = endLine > startLine && /^(?:`{3,}|~{3,})\s*$/.test(closingLineText)
        const bodyEndLine = hasClosingFence ? Math.max(bodyStartLine - 1, endLine - 1) : endLine
        const codeText =
          bodyEndLine >= bodyStartLine
            ? doc.sliceString(doc.line(bodyStartLine).from, doc.line(bodyEndLine).to)
            : ''
        const codeLineCount = bodyEndLine >= bodyStartLine ? bodyEndLine - bodyStartLine + 1 : 0

        if (langLower === 'mermaid') {
          const mode: MermaidViewMode = ui.mermaidModes.get(startLine) ?? 'preview'
          if (mode === 'preview') {
            replacements.push({
              from: n.from,
              to: n.to,
              priority: 72,
              deco: Decoration.replace({
                block: true,
                widget: new MermaidWidgetWithView(codeText, ui.dark, 'preview', startLine, ui.locale)
              })
            })
          } else {
            pointWidgets.push(
              Decoration.widget({
                block: true,
                side: -1,
                widget: new MermaidWidgetWithView(codeText, ui.dark, mode, startLine, ui.locale)
              }).range(n.from)
            )
            if (mode === 'split') {
              pointWidgets.push(
                Decoration.widget({
                  block: true,
                  side: 1,
                  widget: new MermaidSplitPreviewWidget(codeText, ui.dark, ui.locale)
                }).range(n.to)
              )
            }
          }
          return false
        }

        // Standard Fenced Code Block: header bar with Language Picker, Copy & optional Collapse
        const marks = n.node.getChildren('CodeMark')
        const openMark = marks[0]
        const infoFrom = infoNode ? infoNode.from : openMark ? openMark.to : startLineObj.to
        const infoTo = infoNode ? infoNode.to : infoFrom
        const collapsed = ui.collapsedCode.has(startLine) && codeLineCount > 25

        pointWidgets.push(
          Decoration.widget({
            block: true,
            side: -1,
            widget: new CodeBlockHeaderWidgetWithView(
              rawLang,
              codeText,
              codeLineCount,
              collapsed,
              startLine,
              infoFrom,
              infoTo,
              ui.locale
            )
          }).range(n.from)
        )

        if (collapsed && bodyEndLine >= bodyStartLine) {
          replacements.push({
            from: doc.line(bodyStartLine).from,
            to: doc.line(bodyEndLine).to,
            priority: 65,
            deco: Decoration.replace({
              block: true,
              widget: new CollapsedCodePlaceholderWidgetWithView(codeLineCount, startLine, ui.locale)
            })
          })
        }
        return false
      }
      return undefined
    }
  })

  // Resolve non-overlapping replacement spans (higher priority wins).
  replacements.sort((a, b) => b.priority - a.priority || a.from - b.from)
  const accepted: BlockReplacementSpan[] = []
  for (const r of replacements) {
    if (r.from > r.to) continue
    const overlaps = accepted.some((k) => r.from <= k.to && r.to >= k.from)
    if (!overlaps) accepted.push(r)
  }

  const replacedRanges: Array<[number, number]> = accepted.map((a) => [a.from, a.to])
  const allDecos: Range<Decoration>[] = accepted.map((a) => a.deco.range(a.from, a.to))

  // Keep point widgets that don't sit strictly inside an accepted replacement range.
  for (const pw of pointWidgets) {
    const inside = accepted.some((a) => pw.from > a.from && pw.from < a.to)
    if (!inside) allDecos.push(pw)
  }

  return { set: Decoration.set(allDecos, true), replacedRanges }
}

// Thin WidgetType wrappers that dispatch CM6 StateEffects on the live `view` passed to `toDOM(view)`.
class FrontmatterWidgetWithView extends WidgetType {
  constructor(
    readonly fm: FrontmatterBlock,
    readonly collapsed: boolean,
    readonly locale: string
  ) {
    super()
  }
  eq(other: FrontmatterWidgetWithView): boolean {
    return (
      other.fm.rawBody === this.fm.rawBody &&
      other.fm.format === this.fm.format &&
      other.fm.to === this.fm.to &&
      other.collapsed === this.collapsed &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new FrontmatterWidget(
      this.fm,
      () => {
        view.dispatch({ effects: setFrontmatterRawEffect.of(true), selection: { anchor: 0 } })
        view.focus()
      },
      this.collapsed,
      () => {
        if (view.dom.isConnected) view.dispatch({ effects: toggleFrontmatterCollapseEffect.of() })
      },
      this.locale
    )
    return inner.toDOM(view)
  }
  ignoreEvent(): boolean {
    return true
  }
}

class BlockMathWidgetWithView extends WidgetType {
  constructor(
    readonly tex: string,
    readonly from: number,
    readonly to: number,
    readonly startLine: number,
    readonly style: 'dollar' | 'fence',
    readonly locale: string
  ) {
    super()
  }
  eq(other: BlockMathWidgetWithView): boolean {
    return (
      other.tex === this.tex &&
      other.from === this.from &&
      other.to === this.to &&
      other.style === this.style &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new BlockMathWidget(
      this.tex,
      this.from,
      this.to,
      this.startLine,
      this.style,
      (line) => {
        const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from
        view.dispatch({ effects: setBlockRawEffect.of({ line, raw: true }), selection: { anchor: pos } })
        view.focus()
      },
      this.locale
    )
    return inner.toDOM(view)
  }
  ignoreEvent(): boolean {
    return true
  }
}

class DetailsBlockWidgetWithView extends WidgetType {
  constructor(
    readonly rawHtml: string,
    readonly startLine: number,
    readonly onOpenLink: (href: string) => void,
    readonly locale: string
  ) {
    super()
  }
  eq(other: DetailsBlockWidgetWithView): boolean {
    return other.rawHtml === this.rawHtml && other.startLine === this.startLine && other.locale === this.locale
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new DetailsBlockWidget(
      this.rawHtml,
      this.startLine,
      (line) => {
        const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from
        view.dispatch({ effects: setBlockRawEffect.of({ line, raw: true }), selection: { anchor: pos } })
        view.focus()
      },
      this.onOpenLink,
      this.locale
    )
    return inner.toDOM()
  }
  ignoreEvent(): boolean {
    return true
  }
}

class TableWidgetWithView extends WidgetType {
  private inner: MarkdownTableWidget | null = null
  constructor(
    readonly rawText: string,
    readonly from: number,
    readonly to: number,
    readonly startLine: number,
    readonly onOpenLink: (href: string) => void,
    readonly locale: string
  ) {
    super()
  }
  eq(other: TableWidgetWithView): boolean {
    return (
      other.rawText === this.rawText &&
      other.from === this.from &&
      other.to === this.to &&
      other.locale === this.locale
    )
  }
  private getInner(view: EditorView): MarkdownTableWidget {
    if (!this.inner) {
      this.inner = new MarkdownTableWidget(
        this.rawText,
        this.from,
        this.to,
        this.startLine,
        {
          onEditRaw: (line) => {
            const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from
            view.dispatch({ effects: setTableRawEffect.of({ line, raw: true }), selection: { anchor: pos } })
            view.focus()
          },
          onOpenLink: this.onOpenLink
        },
        this.locale
      )
    }
    return this.inner
  }
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    return this.getInner(view).updateDOM(dom, view)
  }
  toDOM(view: EditorView): HTMLElement {
    return this.getInner(view).toDOM(view)
  }
  ignoreEvent(): boolean {
    return true
  }
}

class MermaidWidgetWithView extends WidgetType {
  constructor(
    readonly code: string,
    readonly dark: boolean,
    readonly mode: MermaidViewMode,
    readonly startLine: number,
    readonly locale: string
  ) {
    super()
  }
  eq(other: MermaidWidgetWithView): boolean {
    return (
      other.code === this.code &&
      other.dark === this.dark &&
      other.mode === this.mode &&
      other.startLine === this.startLine &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new MermaidBlockWidget(
      this.code,
      this.dark,
      this.mode,
      this.startLine,
      (line, nextMode) => {
        view.dispatch({ effects: setMermaidViewEffect.of({ line, mode: nextMode }) })
      },
      this.locale
    )
    return inner.toDOM()
  }
  ignoreEvent(): boolean {
    return true
  }
}

class CodeBlockHeaderWidgetWithView extends WidgetType {
  constructor(
    readonly lang: string,
    readonly code: string,
    readonly lineCount: number,
    readonly collapsed: boolean,
    readonly startLine: number,
    readonly infoFrom: number,
    readonly infoTo: number,
    readonly locale: string
  ) {
    super()
  }
  eq(other: CodeBlockHeaderWidgetWithView): boolean {
    return (
      other.lang === this.lang &&
      other.code === this.code &&
      other.lineCount === this.lineCount &&
      other.collapsed === this.collapsed &&
      other.startLine === this.startLine &&
      other.infoFrom === this.infoFrom &&
      other.infoTo === this.infoTo &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new CodeBlockHeaderWidget(
      this.lang,
      this.code,
      this.lineCount,
      this.collapsed,
      this.startLine,
      this.infoFrom,
      this.infoTo,
      (line) => {
        view.dispatch({ effects: toggleCodeCollapseEffect.of(line) })
      },
      this.locale
    )
    return inner.toDOM(view)
  }
  ignoreEvent(): boolean {
    return true
  }
}

class CollapsedCodePlaceholderWidgetWithView extends WidgetType {
  constructor(
    readonly hiddenLines: number,
    readonly startLine: number,
    readonly locale: string
  ) {
    super()
  }
  eq(other: CollapsedCodePlaceholderWidgetWithView): boolean {
    return (
      other.hiddenLines === this.hiddenLines &&
      other.startLine === this.startLine &&
      other.locale === this.locale
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const inner = new CollapsedCodePlaceholderWidget(
      this.hiddenLines,
      this.startLine,
      (line) => {
        view.dispatch({ effects: toggleCodeCollapseEffect.of(line) })
      },
      this.locale
    )
    return inner.toDOM()
  }
  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Link Navigation Helper (external, relative file, internal #heading anchor)
// ---------------------------------------------------------------------------

function handleHrefNavigation(href: string, state: EditorState, opts: LivePreviewOptions): void {
  const clean = href.trim()
  if (!clean) return
  if (clean.startsWith('#')) {
    const slug = decodeURIComponent(clean.slice(1)).toLowerCase()
    const idx = state.field(docIndexField, false)
    const found = idx?.headingsBySlug.get(slug)
    if (found) opts.jumpToLine(found.line)
    return
  }
  if (/^(https?:|mailto:)/i.test(clean) && !isWindowsPath(clean)) {
    opts.openLink(clean, true)
    return
  }
  const [filePart] = clean.split('#')
  if (!filePart) return
  let decoded = filePart
  try {
    decoded = decodeURI(filePart)
  } catch {
    decoded = filePart
  }
  const docPath = opts.docPath()
  const target =
    isWindowsPath(decoded) || decoded.startsWith('/')
      ? decoded
      : docPath && !docPath.startsWith('untitled:')
        ? join(dirname(docPath), decoded)
        : decoded
  opts.openLink(target, false)
}

// ---------------------------------------------------------------------------
// Viewport Inline & Line Decorations Builder (ViewPlugin)
// ---------------------------------------------------------------------------

function insideReplacedBlock(pos: number, replaced: Array<[number, number]>): boolean {
  for (const [a, b] of replaced) {
    if (pos >= a && pos <= b) return true
  }
  return false
}

function isContainedInReplacedBlock(from: number, to: number, replaced: Array<[number, number]>): boolean {
  for (const [a, b] of replaced) {
    if (from >= a && to <= b) return true
  }
  return false
}

function buildInlineDecorations(
  view: EditorView,
  uiField: StateField<MdUiState>,
  replacedRanges: Array<[number, number]>,
  opts: LivePreviewOptions
): DecorationSet {
  const { state } = view
  const ui = state.field(uiField)
  const idx = state.field(docIndexField, false) ?? buildDocIndex(state.doc)
  const doc = state.doc
  const parseTo = Math.min(doc.length, view.viewport.to + 4000)
  const tree = ensureSyntaxTree(state, parseTo, 40) ?? syntaxTree(state)
  const activeDocPath = ui.docPath || opts.docPath()
  const decos: Range<Decoration>[] = []

  const sameLine = (a: number, b: number): boolean =>
    a >= 0 && b >= a && b <= doc.length && doc.lineAt(a).number === doc.lineAt(b).number

  const pushReplace = (a: number, b: number, deco: Decoration): void => {
    if (a < b && sameLine(a, b)) decos.push(deco.range(a, b))
  }

  const excludedInlineLines = new Set<number>()
  const replacedInlineLines = new Set<number>()
  const lineExclusions = new Map<number, Array<[number, number]>>()
  const addLineExcl = (lineNo: number, relFrom: number, relTo: number): void => {
    if (relTo <= relFrom) return
    let arr = lineExclusions.get(lineNo)
    if (!arr) {
      arr = []
      lineExclusions.set(lineNo, arr)
    }
    arr.push([relFrom, relTo])
  }

  // Focus Mode: determine active top-level AST block around main cursor head
  let focusBlockFrom = -1
  let focusBlockTo = -1
  if (ui.focusMode) {
    const head = state.selection.main.head
    let node = tree.resolveInner(head, -1)
    while (node.parent && node.parent.name !== 'Document') node = node.parent
    if (node.name !== 'Document') {
      focusBlockFrom = doc.lineAt(node.from).number
      focusBlockTo = doc.lineAt(node.to).number
    } else {
      const ln = doc.lineAt(head).number
      focusBlockFrom = ln
      focusBlockTo = ln
    }
  }

  const decoratedCalloutLines = new Set<number>()
  const decoratedQuoteLines = new Set<number>()

  for (const { from, to } of view.visibleRanges) {
    // 1. Focus mode active block lines
    if (ui.focusMode && focusBlockFrom > 0) {
      const visStart = doc.lineAt(from).number
      const visEnd = doc.lineAt(to).number
      for (let ln = Math.max(visStart, focusBlockFrom); ln <= Math.min(visEnd, focusBlockTo); ln++) {
        decos.push(lineDeco('md-focus-active').range(doc.line(ln).from))
      }
    }

    // 2. Syntax tree pass
    tree.iterate({
      from,
      to,
      enter: (n) => {
        if (n.name === 'Document') return undefined
        if (isContainedInReplacedBlock(n.from, n.to, replacedRanges)) return false

        const name = n.name

        // Skip inline nodes wholly sitting on a line replaced by CalloutHeaderWidget
        if (replacedInlineLines.size > 0 && sameLine(n.from, n.to)) {
          const lineNo = doc.lineAt(n.from).number
          if (replacedInlineLines.has(lineNo) && name !== 'Blockquote' && name !== 'Paragraph') {
            return false
          }
        }

        // ATX Headings
        const atx = /^ATXHeading(\d)$/.exec(name)
        if (atx) {
          decos.push(lineDeco(`md-h md-h${atx[1]}`).range(doc.lineAt(n.from).from))
          return undefined
        }

        // Setext Headings
        const setext = /^SetextHeading(\d)$/.exec(name)
        if (setext) {
          const first = doc.lineAt(n.from).number
          const last = doc.lineAt(n.to).number
          for (let ln = first; ln < last; ln++) {
            decos.push(lineDeco(`md-h md-h${setext[1]}`).range(doc.line(ln).from))
          }
          return undefined
        }

        switch (name) {
          case 'HeaderMark': {
            const parent = n.node.parent
            if (parent?.name.startsWith('SetextHeading')) {
              const markLine = doc.lineAt(n.from)
              if (!touchesRange(state, ui, parent.from, parent.to) && sameLine(n.from, n.to)) {
                decos.push(lineDeco('md-setext-hidden').range(markLine.from))
                pushReplace(n.from, n.to, Decoration.replace({ widget: new EmptyInlineWidget() }))
              } else {
                decos.push(markDeco('md-syntax').range(n.from, n.to))
              }
              break
            }
            if (lineTouches(state, ui, n.from, n.to)) {
              decos.push(markDeco('md-syntax').range(n.from, n.to))
            } else {
              // Leading `# ` or trailing ` #`
              const lineObj = doc.lineAt(n.from)
              const atLineStart = n.from === lineObj.from
              const after =
                atLineStart && n.to < lineObj.to && doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to
              pushReplace(n.from, after, hideInline)
            }
            break
          }

          case 'StrongEmphasis':
            decos.push(markDeco('md-bold').range(n.from, n.to))
            break
          case 'Emphasis':
            decos.push(markDeco('md-italic').range(n.from, n.to))
            break
          case 'Strikethrough':
            decos.push(markDeco('md-strike').range(n.from, n.to))
            break
          case 'Subscript':
            decos.push(markDeco('md-sub').range(n.from, n.to))
            break
          case 'Superscript':
            decos.push(markDeco('md-sup').range(n.from, n.to))
            break

          case 'InlineCode': {
            decos.push(markDeco('md-code').range(n.from, n.to))
            const startLnObj = doc.lineAt(n.from)
            const endLnObj = doc.lineAt(n.to)
            for (let ln = startLnObj.number; ln <= endLnObj.number; ln++) {
              const l = doc.line(ln)
              const rf = ln === startLnObj.number ? n.from - l.from : 0
              const rt = ln === endLnObj.number ? n.to - l.from : l.length
              addLineExcl(ln, rf, rt)
            }
            break
          }

          case 'EmphasisMark':
          case 'CodeMark':
          case 'StrikethroughMark':
          case 'SubscriptMark':
          case 'SuperscriptMark': {
            const parent = n.node.parent
            if (!parent) break
            if (parent.name === 'FencedCode') {
              const lineObj = doc.lineAt(n.from)
              if (lineTouches(state, ui, lineObj.from, lineObj.to)) {
                decos.push(markDeco('md-fence').range(n.from, n.to))
              } else {
                decos.push(lineDeco('md-fence-line-hidden').range(lineObj.from))
                pushReplace(lineObj.from, lineObj.to, hideInline)
              }
              break
            }
            if (touchesRange(state, ui, parent.from, parent.to) || !sameLine(n.from, n.to)) {
              decos.push(markDeco('md-syntax').range(n.from, n.to))
            } else {
              pushReplace(n.from, n.to, hideInline)
            }
            break
          }

          case 'Link': {
            const node = n.node
            const rawSlice = doc.sliceString(n.from, n.to)
            const lnObj = doc.lineAt(n.from)

            // Skip callout marker `[!NOTE]` on callout header line.
            if (idx.callouts.has(lnObj.number) && /^\[![A-Za-z0-9_-]+\]$/.test(rawSlice)) {
              return false
            }

            // Footnote reference `[^label]` (single-line only; NOT footnote definition `[^label]: ...`).
            const fnRef = /^\[\^([^\n\]]+)\]$/.exec(rawSlice)
            if (fnRef && sameLine(n.from, n.to)) {
              const isDef = doc.sliceString(n.to, n.to + 1) === ':'
              if (isDef) {
                decos.push(markDeco('md-fn-def-label').range(n.from, n.to + 1))
                return false
              }
              addLineExcl(lnObj.number, n.from - lnObj.from, n.to - lnObj.from)
              if (!touchesRange(state, ui, n.from, n.to)) {
                const label = fnRef[1].trim()
                pushReplace(
                  n.from,
                  n.to,
                  Decoration.replace({
                    widget: new FootnoteRefWidget(label, idx.footnotes.get(label))
                  })
                )
              } else {
                decos.push(markDeco('md-syntax').range(n.from, n.to))
              }
              return false
            }

            const urlNode = node.getChild('URL')
            const marks = node.getChildren('LinkMark')

            // Standard inline link: [text](url)
            if (urlNode && marks.length >= 2) {
              const target = doc.sliceString(urlNode.from, urlNode.to)
              const textFrom = marks[0].to
              const textTo = marks[1].from
              const urlLn = doc.lineAt(urlNode.from)
              addLineExcl(urlLn.number, urlNode.from - urlLn.from, Math.min(urlLn.to, urlNode.to) - urlLn.from)
              if (textTo > textFrom) {
                decos.push(
                  markDeco('md-link', {
                    'data-href': target,
                    title: t('modes.markdown.link.openHint', {
                      target,
                      mod: navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'
                    })
                  }).range(textFrom, textTo)
                )
              }
              if (!touchesRange(state, ui, n.from, n.to) && sameLine(n.from, textFrom) && sameLine(textTo, n.to)) {
                pushReplace(n.from, textFrom, hideInline)
                pushReplace(textTo, n.to, hideInline)
              } else {
                if (textFrom > n.from) decos.push(markDeco('md-syntax').range(n.from, textFrom))
                if (n.to > textTo) decos.push(markDeco('md-syntax').range(textTo, n.to))
              }
              return undefined
            }

            // Reference link: [text][id] or [text][] or shortcut [text]
            const refLabelNode = node.getChild('LinkLabel')
            if (marks.length >= 2) {
              const textFrom = marks[0].to
              const textTo = marks[1].from
              const refKey = (
                refLabelNode
                  ? doc.sliceString(refLabelNode.from + 1, refLabelNode.to - 1) || doc.sliceString(textFrom, textTo)
                  : doc.sliceString(textFrom, textTo)
              )
                .trim()
                .toLowerCase()
              const def = idx.linkDefs.get(refKey)
              if (def && textTo > textFrom) {
                decos.push(
                  markDeco('md-link', {
                    'data-href': def.url,
                    title: def.title ? `${def.title} — ${def.url}` : def.url
                  }).range(textFrom, textTo)
                )
                if (!touchesRange(state, ui, n.from, n.to) && sameLine(n.from, textFrom) && sameLine(textTo, n.to)) {
                  pushReplace(n.from, textFrom, hideInline)
                  pushReplace(textTo, n.to, hideInline)
                } else {
                  if (textFrom > n.from) decos.push(markDeco('md-syntax').range(n.from, textFrom))
                  if (n.to > textTo) decos.push(markDeco('md-syntax').range(textTo, n.to))
                }
                return undefined
              }
            }
            break
          }

          case 'Autolink': {
            const urlNode = n.node.getChild('URL')
            if (!urlNode) break
            const target = doc.sliceString(urlNode.from, urlNode.to)
            const lnObj = doc.lineAt(n.from)
            addLineExcl(lnObj.number, n.from - lnObj.from, Math.min(lnObj.to, n.to) - lnObj.from)
            decos.push(markDeco('md-link', { 'data-href': target, title: target }).range(urlNode.from, urlNode.to))
            if (!touchesRange(state, ui, n.from, n.to) && sameLine(n.from, urlNode.from) && sameLine(urlNode.to, n.to)) {
              pushReplace(n.from, urlNode.from, hideInline)
              pushReplace(urlNode.to, n.to, hideInline)
            } else {
              if (urlNode.from > n.from) decos.push(markDeco('md-syntax').range(n.from, urlNode.from))
              if (n.to > urlNode.to) decos.push(markDeco('md-syntax').range(urlNode.to, n.to))
            }
            return false
          }

          case 'URL': {
            const pName = n.node.parent?.name
            if (pName !== 'Link' && pName !== 'Image' && pName !== 'Autolink' && pName !== 'LinkReference') {
              const target = doc.sliceString(n.from, n.to)
              const lnObj = doc.lineAt(n.from)
              addLineExcl(lnObj.number, n.from - lnObj.from, Math.min(lnObj.to, n.to) - lnObj.from)
              decos.push(markDeco('md-link', { 'data-href': target, title: target }).range(n.from, n.to))
            }
            break
          }

          case 'LinkReference': {
            decos.push(lineDeco('md-link-def').range(doc.lineAt(n.from).from))
            return false
          }

          case 'Image': {
            const urlNode = n.node.getChild('URL')
            if (!urlNode) break
            const src = doc.sliceString(urlNode.from, urlNode.to)
            const marks = n.node.getChildren('LinkMark')
            const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : ''
            const lnObj = doc.lineAt(n.from)
            addLineExcl(lnObj.number, n.from - lnObj.from, Math.min(lnObj.to, n.to) - lnObj.from)
            if (!touchesRange(state, ui, n.from, n.to) && sameLine(n.from, n.to)) {
              pushReplace(
                n.from,
                n.to,
                Decoration.replace({
                  widget: new MarkdownImageWidget(src, alt, null, activeDocPath, n.from, n.to, false, ui.locale)
                })
              )
            }
            return false
          }

          case 'ListMark': {
            const listItem = n.node.parent
            const listContainer = listItem?.parent
            const isBullet = listContainer?.name === 'BulletList'
            const task = listItem?.getChild('Task')
            if (task) {
              if (!lineTouches(state, ui, n.from, task.from) && sameLine(n.from, task.from)) {
                pushReplace(n.from, Math.min(n.to + 1, task.from), hideInline)
              } else {
                decos.push(markDeco('md-list-mark').range(n.from, n.to))
              }
              break
            }
            if (isBullet && !touchesRange(state, ui, n.from, n.to) && sameLine(n.from, n.to)) {
              // Compute bullet nesting depth
              let depth = 0
              let cur = listContainer?.parent
              while (cur) {
                if (cur.name === 'BulletList' || cur.name === 'OrderedList') depth++
                cur = cur.parent
              }
              pushReplace(n.from, n.to, Decoration.replace({ widget: new BulletWidget(depth) }))
            } else {
              decos.push(markDeco(isBullet ? 'md-list-mark' : 'md-ol-mark').range(n.from, n.to))
            }
            break
          }

          case 'TaskMarker': {
            const checked = /x/i.test(doc.sliceString(n.from, n.to))
            if (!touchesRange(state, ui, n.from, n.to) && sameLine(n.from, n.to)) {
              pushReplace(
                n.from,
                n.to,
                Decoration.replace({ widget: new TaskCheckboxWidget(checked, n.from, ui.locale) })
              )
            } else {
              decos.push(markDeco('md-syntax').range(n.from, n.to))
            }
            if (checked) {
              // Multi-line task strikethrough: strike through ALL continuation lines of this task item!
              const taskNode = n.node.parent
              const listItem = taskNode?.parent
              let strikeEnd = taskNode ? taskNode.to : doc.lineAt(n.from).to
              if (listItem) {
                // Stop before any nested BulletList / OrderedList inside the ListItem
                const nestedList = listItem.getChild('BulletList') ?? listItem.getChild('OrderedList')
                if (nestedList && nestedList.from > n.to) {
                  strikeEnd = Math.min(strikeEnd, nestedList.from - 1)
                }
              }
              const firstLine = doc.lineAt(n.from).number
              const lastLine = doc.lineAt(Math.max(n.to, strikeEnd)).number
              for (let ln = firstLine; ln <= lastLine; ln++) {
                const l = doc.line(ln)
                const segFrom = ln === firstLine ? Math.min(n.to + 1, l.to) : l.from + (l.text.match(/^\s*/)?.[0].length ?? 0)
                const segTo = ln === lastLine ? Math.min(strikeEnd, l.to) : l.to
                if (segTo > segFrom) decos.push(markDeco('md-done').range(segFrom, segTo))
              }
            }
            break
          }

          case 'Blockquote': {
            const first = doc.lineAt(n.from).number
            const last = doc.lineAt(n.to).number
            for (let ln = first; ln <= last; ln++) {
              const l = doc.line(ln)
              if (insideReplacedBlock(l.from, replacedRanges)) continue

              const callout = idx.calloutLineOwner.get(ln)
              if (callout) {
                if (!decoratedCalloutLines.has(ln)) {
                  decoratedCalloutLines.add(ln)
                  const folded = isCalloutFolded(callout, ui)
                  const cls = ['md-callout', `md-callout-${callout.kind}`]
                  if (ln === callout.startLine) cls.push('md-callout-first')
                  if (ln === callout.endLine || (folded && ln === callout.startLine)) cls.push('md-callout-last')
                  decos.push(lineDeco(cls.join(' ')).range(l.from))

                  if (ln === callout.startLine && !lineTouches(state, ui, l.from, l.to)) {
                    pushReplace(
                      l.from,
                      l.to,
                      Decoration.replace({
                        widget: new CalloutHeaderWidget(callout, folded, ui.locale)
                      })
                    )
                    excludedInlineLines.add(ln)
                    replacedInlineLines.add(ln)
                  }
                }
                continue
              }

              if (!decoratedQuoteLines.has(ln)) {
                decoratedQuoteLines.add(ln)
                // Count nested `>` depth for multi-level blockquote bars
                const m = /^\s*((?:>\s*)+)/.exec(l.text)
                const depth = m ? Math.min(4, (m[1].match(/>/g) ?? []).length) : 1
                decos.push(lineDeco(`md-quote md-quote-d${depth}`).range(l.from))
              }
            }
            break
          }

          case 'QuoteMark': {
            const l = doc.lineAt(n.from)
            if (excludedInlineLines.has(l.number)) break
            if (!lineTouches(state, ui, l.from, l.to) && sameLine(n.from, n.to)) {
              const after = n.to < l.to && doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to
              pushReplace(n.from, after, hideInline)
            } else {
              decos.push(markDeco('md-syntax').range(n.from, n.to))
            }
            break
          }

          case 'FencedCode':
          case 'CodeBlock': {
            const first = doc.lineAt(n.from).number
            const last = doc.lineAt(n.to).number
            for (let ln = first; ln <= last; ln++) {
              const l = doc.line(ln)
              if (insideReplacedBlock(l.from, replacedRanges)) continue
              excludedInlineLines.add(ln)
              const cls = ['md-codeblock']
              if (ln === first) cls.push('md-codeblock-first')
              if (ln === last) cls.push('md-codeblock-last')
              decos.push(lineDeco(cls.join(' ')).range(l.from))
            }
            break
          }

          case 'CodeInfo': {
            const l = doc.lineAt(n.from)
            if (lineTouches(state, ui, l.from, l.to)) {
              decos.push(markDeco('md-fence').range(n.from, n.to))
            }
            break
          }

          case 'HorizontalRule': {
            const l = doc.lineAt(n.from)
            if (!lineTouches(state, ui, l.from, l.to) && sameLine(n.from, n.to)) {
              pushReplace(n.from, n.to, Decoration.replace({ widget: new HorizontalRuleWidget() }))
            } else {
              decos.push(markDeco('md-syntax').range(n.from, n.to))
            }
            break
          }

          case 'Comment':
          case 'CommentBlock': {
            decos.push(markDeco('md-html-pill').range(n.from, n.to))
            const l = doc.lineAt(n.from)
            addLineExcl(l.number, n.from - l.from, Math.min(l.to, n.to) - l.from)
            break
          }
        }
        return undefined
      }
    })

    // 3. Per-line extended inline scan: ==highlight==, <kbd>...</kbd>, <img ...>, $math$, safe HTML pills
    const startLn = doc.lineAt(from).number
    const endLn = doc.lineAt(to).number
    for (let ln = startLn; ln <= endLn; ln++) {
      if (excludedInlineLines.has(ln)) continue
      const l = doc.line(ln)
      if (insideReplacedBlock(l.from, replacedRanges)) continue
      if (idx.frontmatter && !ui.rawFrontmatter && ln <= idx.frontmatter.endLine) continue

      const text = l.text
      if (!text) continue
      const excl = lineExclusions.get(ln) ?? []

      const isExcl = (a: number, b: number): boolean => excl.some(([ef, et]) => a < et && b > ef)

      // Inline <img src="..." alt="..." width="...">
      const imgRe = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi
      let im: RegExpExecArray | null
      while ((im = imgRe.exec(text)) !== null) {
        const rf = im.index
        const rt = rf + im[0].length
        if (isExcl(rf, rt)) continue
        const absFrom = l.from + rf
        const absTo = l.from + rt
        excl.push([rf, rt])
        if (!touchesRange(state, ui, absFrom, absTo)) {
          const src = im[1]
          const altM = /\balt\s*=\s*["']([^"']*)["']/i.exec(im[0])
          const widthM = /\bwidth\s*=\s*["']([^"']+)["']/i.exec(im[0])
          const widthVal = widthM ? (/^\d+$/.test(widthM[1]) ? `${widthM[1]}px` : widthM[1]) : null
          pushReplace(
            absFrom,
            absTo,
            Decoration.replace({
              widget: new MarkdownImageWidget(src, altM?.[1] ?? '', widthVal, activeDocPath, absFrom, absTo, true, ui.locale)
            })
          )
        }
      }

      // <kbd>...</kbd>
      const kbdRe = /<kbd>([^<\n]+)<\/kbd>/gi
      let km: RegExpExecArray | null
      while ((km = kbdRe.exec(text)) !== null) {
        const rf = km.index
        const rt = rf + km[0].length
        if (isExcl(rf, rt)) continue
        const absFrom = l.from + rf
        const absTo = l.from + rt
        excl.push([rf, rt])
        decos.push(markDeco('md-kbd').range(absFrom + 5, absTo - 6))
        if (!touchesRange(state, ui, absFrom, absTo)) {
          pushReplace(absFrom, absFrom + 5, hideInline)
          pushReplace(absTo - 6, absTo, hideInline)
        } else {
          decos.push(markDeco('md-syntax').range(absFrom, absFrom + 5))
          decos.push(markDeco('md-syntax').range(absTo - 6, absTo))
        }
      }

      // ==highlight==
      const hiRe = /==([^=\n]+?)==/g
      let hm: RegExpExecArray | null
      while ((hm = hiRe.exec(text)) !== null) {
        const rf = hm.index
        const rt = rf + hm[0].length
        if (isExcl(rf, rt)) continue
        if (rf > 0 && text[rf - 1] === '=') continue
        const absFrom = l.from + rf
        const absTo = l.from + rt
        excl.push([rf, rt])
        decos.push(markDeco('md-highlight').range(absFrom + 2, absTo - 2))
        if (!touchesRange(state, ui, absFrom, absTo)) {
          pushReplace(absFrom, absFrom + 2, hideInline)
          pushReplace(absTo - 2, absTo, hideInline)
        } else {
          decos.push(markDeco('md-syntax').range(absFrom, absFrom + 2))
          decos.push(markDeco('md-syntax').range(absTo - 2, absTo))
        }
      }

      // Multi-word footnote references `[^my note]` (single-word refs already handled & excluded in AST pass)
      if (text.includes('[^')) {
        const fnRe = /\[\^([^\n\]]+)\](?!:)/g
        let fm: RegExpExecArray | null
        while ((fm = fnRe.exec(text)) !== null) {
          const rf = fm.index
          const rt = rf + fm[0].length
          if (isExcl(rf, rt)) continue
          const absFrom = l.from + rf
          const absTo = l.from + rt
          excl.push([rf, rt])
          if (!touchesRange(state, ui, absFrom, absTo)) {
            const label = fm[1].trim()
            if (label) {
              pushReplace(
                absFrom,
                absTo,
                Decoration.replace({
                  widget: new FootnoteRefWidget(label, idx.footnotes.get(label))
                })
              )
            }
          } else {
            decos.push(markDeco('md-syntax').range(absFrom, absTo))
          }
        }
      }

      // Inline $...$ math (with currency guard!)
      if (text.includes('$')) {
        const mathSpans = findInlineMathSpans(text, excl)
        for (const ms of mathSpans) {
          const absFrom = l.from + ms.from
          const absTo = l.from + ms.to
          excl.push([ms.from, ms.to])
          if (!touchesRange(state, ui, absFrom, absTo)) {
            pushReplace(
              absFrom,
              absTo,
              Decoration.replace({
                widget: new InlineMathWidget(ms.tex, absFrom, absTo, ui.locale)
              })
            )
          } else {
            decos.push(markDeco('md-math-source').range(absFrom, absTo))
          }
        }
      }

      // Remaining raw HTML comments / tags rendered safely as muted pills (never executed!)
      const htmlCommentRe = /<!--[\s\S]*?-->/g
      let cm: RegExpExecArray | null
      while ((cm = htmlCommentRe.exec(text)) !== null) {
        const rf = cm.index
        const rt = rf + cm[0].length
        if (isExcl(rf, rt)) continue
        excl.push([rf, rt])
        decos.push(markDeco('md-html-pill').range(l.from + rf, l.from + rt))
      }
    }
  }

  return Decoration.set(decos, true)
}

// ---------------------------------------------------------------------------
// Main Extension Factory (Per-Instance!)
// ---------------------------------------------------------------------------

// Ref-counted Ctrl/Cmd modifier tracker so `.md-link` shows pointer cursor only when mod key is held.
let mdModHeldRefs = 0
const syncMdModHeld = (e: KeyboardEvent): void => {
  const held = navigator.platform.includes('Mac') ? e.metaKey : e.ctrlKey
  document.body.classList.toggle('mod-held', held)
}
const clearMdModHeld = (): void => {
  document.body.classList.remove('mod-held')
}
function retainMdModHeld(): void {
  if (++mdModHeldRefs === 1) {
    window.addEventListener('keydown', syncMdModHeld, true)
    window.addEventListener('keyup', syncMdModHeld, true)
    window.addEventListener('blur', clearMdModHeld)
  }
}
function releaseMdModHeld(): void {
  if (mdModHeldRefs <= 0) return
  if (--mdModHeldRefs === 0) {
    window.removeEventListener('keydown', syncMdModHeld, true)
    window.removeEventListener('keyup', syncMdModHeld, true)
    window.removeEventListener('blur', clearMdModHeld)
  }
}

export function livePreviewExtension(opts: LivePreviewOptions): Extension {
  const uiField = createMdUiStateField(opts.isDark(), opts.isFocusMode(), opts.docPath())
  const dragCleanups = new WeakMap<EditorView, () => void>()

  const blockField = StateField.define<{ set: DecorationSet; replacedRanges: Array<[number, number]> }>({
    create: (state) => buildBlockDecorations(state, uiField, opts),
    update(val, tr) {
      const uiChanged = tr.state.field(uiField) !== tr.startState.field(uiField, false)
      const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState)
      if (tr.docChanged || tr.selection || uiChanged || treeChanged) {
        return buildBlockDecorations(tr.state, uiField, opts)
      }
      return val
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.set)
  })

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      private hadEmptyVisible: boolean
      private view: EditorView
      private pendingViewportSync = false
      constructor(view: EditorView) {
        this.view = view
        retainMdModHeld()
        this.hadEmptyVisible = view.visibleRanges.length === 0
        this.decorations = buildInlineDecorations(view, uiField, view.state.field(blockField).replacedRanges, opts)
        this.maybeSyncViewport(view)
      }
      private maybeSyncViewport(view: EditorView): void {
        if (this.pendingViewportSync) return
        const ui = view.state.field(uiField)
        const target = Math.min(view.state.doc.length, view.viewport.to)
        if (target > ui.viewportTo && (target > 40_000 || view.state.doc.length > 48_000)) {
          this.pendingViewportSync = true
          queueMicrotask(() => {
            this.pendingViewportSync = false
            if (!view.dom.isConnected) return
            const curUi = view.state.field(uiField, false)
            const curTarget = Math.min(view.state.doc.length, view.viewport.to)
            if (curUi && curTarget > curUi.viewportTo) {
              view.dispatch({ effects: setMdViewportToEffect.of(curTarget) })
            }
          })
        }
      }
      update(u: ViewUpdate): void {
        const uiChanged = u.state.field(uiField) !== u.startState.field(uiField, false)
        const blocksChanged = u.state.field(blockField) !== u.startState.field(blockField, false)
        if (u.viewportChanged || u.docChanged) {
          this.maybeSyncViewport(u.view)
        }
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.focusChanged ||
          (this.hadEmptyVisible && u.geometryChanged) ||
          uiChanged ||
          blocksChanged ||
          syntaxTree(u.state) !== syntaxTree(u.startState)
        ) {
          this.hadEmptyVisible = u.view.visibleRanges.length === 0
          this.decorations = buildInlineDecorations(
            u.view,
            uiField,
            u.state.field(blockField).replacedRanges,
            opts
          )
        }
      }
      destroy(): void {
        dragCleanups.get(this.view)?.()
        dragCleanups.delete(this.view)
        releaseMdModHeld()
        hideFootnoteTooltip()
      }
    },
    { decorations: (v) => v.decorations }
  )

  // Per-instance focus & mouse-drag freeze guard
  const interactionHandlers = EditorView.domEventHandlers({
    focus(_e, view) {
      if (!view.state.field(uiField).focused) {
        queueMicrotask(() => {
          if (view.dom.isConnected) view.dispatch({ effects: setMdFocusedEffect.of(true) })
        })
      }
      return false
    },
    blur(_e, view) {
      dragCleanups.get(view)?.()
      dragCleanups.delete(view)
      queueMicrotask(() => {
        if (!view.dom.isConnected) return
        if (!view.hasFocus) view.dispatch({ effects: setMdFocusedEffect.of(false) })
      })
      return false
    },
    mousedown(e, view) {
      const target = e.target as HTMLElement | null

      // Cmd/Ctrl+Click link handler
      const linkEl = target?.closest('[data-href]') as HTMLElement | null
      if (linkEl && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        const href = linkEl.dataset.href ?? ''
        handleHrefNavigation(href, view.state, opts)
        return true
      }

      // Freeze syntax reveal while dragging a mouse selection so lines never jump mid-drag!
      if (e.button === 0 && target && !target.closest('[contenteditable="false"]')) {
        dragCleanups.get(view)?.()
        const curRanges: Array<[number, number]> = view.state.selection.ranges.map((r) => [r.from, r.to])
        view.dispatch({ effects: setMdDragFreezeEffect.of({ frozen: true, ranges: curRanges }) })
        const cleanup = (): void => {
          window.removeEventListener('mouseup', onUp, true)
          window.removeEventListener('blur', onUp)
          if (dragCleanups.get(view) === cleanup) dragCleanups.delete(view)
        }
        const onUp = (): void => {
          cleanup()
          if (view.dom.isConnected && view.state.field(uiField, false)?.dragFrozen) {
            view.dispatch({ effects: setMdDragFreezeEffect.of({ frozen: false }) })
          }
        }
        dragCleanups.set(view, cleanup)
        window.addEventListener('mouseup', onUp, true)
        window.addEventListener('blur', onUp)
      }
      return false
    }
  })

  // Note: `docIndexField` is mounted permanently on the Markdown EditorState outside `modeSlot`.
  return [uiField, blockField, inlinePlugin, interactionHandlers]
}
