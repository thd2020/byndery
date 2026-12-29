// Inline Cutting-Edge Editor UX Suite:
//   - Error Lens (`settings.inlineDiagnostics`) with 650ms active-line typing suppression
//   - `Mod+.` Lightbulb & Keyboard-Navigable Quick Fix Popover
//   - Signature Help (`Mod+Shift+Space` & automatic `(` / `,`) merging LSP + local + workspace
//   - Viewport Inlay Hints (`settings.inlayHints`) for call parameters & inferred types
//   - Inline Color Swatches + 2D HSV/Alpha Color Picker (`settings.colorDecorators`)
//   - Reference CodeLens (`settings.codeLens`) opening Inline Peek References
//   - Interactive Symbol Breadcrumbs & Sticky Scope Header (`settings.breadcrumbs`, `settings.stickyScroll`)

import { forEachDiagnostic, type Diagnostic } from '@codemirror/lint'
import {
  EditorSelection,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  showPanel,
  type DecorationSet,
  type Panel,
  type ViewUpdate
} from '@codemirror/view'
import { basename, dirname, relativeFrom } from '../../../../shared/paths.ts'
import type { EditorSettings } from '../../../../shared/settings.ts'
import { openPeekAt, type NavigationContextOptions } from './navigation-peek.ts'
import {
  analyzeDocumentScope,
  extractColorLiteralsInRange,
  findEnclosingCallAt,
  findEnclosingScopesAt,
  formatColorPreservingStyle,
  normalizeLangId,
  parseCssColorLiteral,
  parseDocCommentText,
  tokenizeSyntaxLine,
  type ColorLiteralSpan,
  type ScopeNode,
  type SymbolBinding,
  type SymbolKind,
  type SymbolParameter
} from './scope-analyzer.ts'

export interface InlineUxOptions extends NavigationContextOptions {
  getSettings: () => EditorSettings
  isDark: () => boolean
  compactCell?: boolean
}

function ui<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeMsSvg(size: number, cls: string, pathData: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('stroke', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', cls ? `ms-ic ${cls}` : 'ms-ic')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', pathData)
  svg.append(p)
  return svg
}

function makeLightbulbSvg(): SVGSVGElement {
  return makeMsSvg(
    15,
    'cm-lightbulb-ic',
    'M12 22q-.825 0-1.412-.587T10 20h4q0 .825-.587 1.413T12 22zm-3-3q-.425 0-.712-.288T8 18t.288-.712T9 17h6q.425 0 .713.288T16 18t-.288.713T15 19H9zm-.75-3q-1.725-1.025-2.738-2.75T4.5 9.5q0-3.125 2.188-5.312T12 2t5.313 2.188T19.5 9.5q0 2.025-1.012 3.75T15.75 16h-7.5zm.6-2h6.3q1.125-.8 1.738-1.975T17.5 9.5q0-2.3-1.6-3.9T12 4T8.1 5.6T6.5 9.5q0 1.35.613 2.525T8.85 14z'
  )
}

function makeSeveritySvg11(severity: 'error' | 'warning' | 'info'): SVGSVGElement {
  if (severity === 'error') {
    return makeMsSvg(
      13,
      'cm-error-lens-ic',
      'M12 22q-2.075 0-3.9-.788t-3.175-2.137T2.788 15.9T2 12t.788-3.9t2.137-3.175T8.1 2.788T12 2t3.9.788t3.175 2.137T21.213 8.1T22 12t-.788 3.9t-2.137 3.175t-3.175 2.138T12 22zm0-5q.425 0 .713-.288T13 16t-.288-.712T12 15t-.712.288T11 16t.288.713T12 17zm0-4q.425 0 .713-.288T13 12V8q0-.425-.288-.712T12 7t-.712.288T11 8v4q0 .425.288.713T12 13z'
    )
  }
  if (severity === 'warning') {
    return makeMsSvg(
      13,
      'cm-error-lens-ic',
      'M2.725 21q-.275 0-.5-.137t-.35-.363t-.137-.488t.137-.512l9.25-16q.15-.25.388-.375T12 3t.488.125t.387.375l9.25 16q.15.25.138.513t-.138.487t-.35.363t-.5.137H2.725zM12 18q.425 0 .713-.288T13 17t-.288-.712T12 16t-.712.288T11 17t.288.713T12 18zm0-3q.425 0 .713-.288T13 14v-3q0-.425-.288-.712T12 10t-.712.288T11 11v3q0 .425.288.713T12 15z'
    )
  }
  return makeMsSvg(
    13,
    'cm-error-lens-ic',
    'M12 22q-2.075 0-3.9-.788t-3.175-2.137T2.788 15.9T2 12t.788-3.9t2.137-3.175T8.1 2.788T12 2t3.9.788t3.175 2.137T21.213 8.1T22 12t-.788 3.9t-2.137 3.175t-3.175 2.138T12 22zm0-5q.425 0 .713-.288T13 16v-4q0-.425-.288-.712T12 11t-.712.288T11 12v4q0 .425.288.713T12 17zm0-8q.425 0 .713-.288T13 8t-.288-.712T12 7t-.712.288T11 8t.288.713T12 9z'
  )
}

function makeQuickFixItemSvg(isClipboard: boolean): SVGSVGElement {
  if (isClipboard) {
    return makeMsSvg(
      14,
      'ci-qf-icon',
      'M9 18q-.825 0-1.412-.587T7 16V4q0-.825.588-1.412T9 2h9q.825 0 1.413.588T20 4v12q0 .825-.587 1.413T18 18H9zm0-2h9V4H9v12zm-4 6q-.825 0-1.412-.587T3 20V7q0-.425.288-.712T4 6t.713.288T5 7v13h10q.425 0 .713.288T16 21t-.288.713T15 22H5z'
    )
  }
  return makeMsSvg(
    14,
    'ci-qf-icon',
    'M11 21h-1l1-7H7.5q-.875 0-1.212-.75t.187-1.45l6.6-9.225q.2-.275.538-.25t.512.3l-1 7H16.5q.875 0 1.213.75t-.188 1.45l-6.525 9.175z'
  )
}

function makeKindSvg(kind: SymbolKind | string): SVGSVGElement {
  let d = 'M12 20q-3.35 0-5.675-2.325T4 12t2.325-5.675T12 4t5.675 2.325T20 12t-2.325 5.675T12 20zm0-2q2.5 0 4.25-1.75T18 12t-1.75-4.25T12 6T7.75 7.75T6 12t1.75 4.25T12 18z'
  if (kind === 'class' || kind === 'struct' || kind === 'interface' || kind === 'trait') {
    d = 'M11 19.425v-6.85L5 9.1v6.85l6 3.475zm2 0l6-3.475V9.1l-6 3.475v6.85zm-1-8.575L17.925 7.4L12 4L6.075 7.4L12 10.85zm-8 6.275V8.875q0-.575.288-1.062t.787-.763l6-3.45q.45-.25.925-.25t.925.25l6 3.45q.5.275.788.763T20 8.875v8.25q0 .575-.288 1.063t-.787.762l-6 3.45q-.45.25-.925.25t-.925-.25l-6-3.45q-.5-.275-.787-.762T4 17.125z'
  } else if (kind === 'function' || kind === 'method' || kind === 'arrow') {
    d = 'M7 19q-.425 0-.712-.288T6 18t.288-.712T7 17h5.6l-4.25-4.35q-.3-.3-.3-.7t.3-.7L12.6 7H7q-.425 0-.712-.288T6 6t.288-.712T7 5h10q.425 0 .713.288T18 6t-.288.713T17 7h-2.1l-4.5 4.95L15 17h2q.425 0 .713.288T18 18t-.288.713T17 19H7z'
  } else if (kind === 'heading' || kind === 'section') {
    d = 'M6 19q-.425 0-.712-.288T5 18V6q0-.425.288-.712T6 5t.713.288T7 6v5h10V6q0-.425.288-.712T18 5t.713.288T19 6v12q0 .425-.288.713T18 19t-.712-.288T17 18v-5H7v5q0 .425-.288.713T6 19z'
  } else if (kind === 'namespace') {
    d = 'M4 20q-.825 0-1.412-.587T2 18V6q0-.825.588-1.412T4 4h5.175q.4 0 .763.15t.637.425L12 6h8q.825 0 1.413.588T22 8v10q0 .825-.587 1.413T20 20H4z'
  } else if (kind === 'macro' || kind === 'decorator') {
    d = 'M12 21q-.425 0-.712-.288T11 20v-6.25l-5.4 3.125q-.375.2-.75.088t-.575-.488t-.087-.75t.487-.575L10.05 12L4.675 8.85q-.375-.2-.487-.575t.087-.75t.575-.488t.75.088L11 10.25V4q0-.425.288-.712T12 3t.713.288T13 4v6.25l5.4-3.125q.375-.2.75-.088t.575.488t.088.75t-.488.575L13.95 12l5.375 3.15q.375.2.488.575t-.088.75t-.575.488t-.75-.088L13 13.75V20q0 .425-.288.713T12 21z'
  } else if (kind === 'enum' || kind === 'enum-member') {
    d = 'M4 18q-.425 0-.712-.288T3 17t.288-.712T4 16h16q.425 0 .713.288T21 17t-.288.713T20 18H4zm0-5q-.425 0-.712-.288T3 12t.288-.712T4 11h16q.425 0 .713.288T21 12t-.288.713T20 13H4zm0-5q-.425 0-.712-.288T3 7t.288-.712T4 6h16q.425 0 .713.288T21 7t-.288.713T20 8H4z'
  }
  return makeMsSvg(14, `ci-sym-ic is-${kind}`, d)
}

// ── 1. `Mod+.` Quick Fix Menu & Lightbulb ────────────────────────────────────

let activeQuickFixCleanup: (() => void) | null = null

export interface LineQuickFixEntry {
  label: string
  detail: string
  severity: Diagnostic['severity']
  run: () => void
}

export function collectQuickFixesForLine(
  view: EditorView,
  lineNum: number,
  opts: NavigationContextOptions
): LineQuickFixEntry[] {
  const doc = view.state.doc
  if (lineNum < 1 || lineNum > doc.lines) return []
  const lineObj = doc.line(lineNum)
  const entries: LineQuickFixEntry[] = []
  const copyMessages: Array<{ msg: string; sev: Diagnostic['severity'] }> = []

  forEachDiagnostic(view.state, (d, from, to) => {
    const overlapsLine =
      (from >= lineObj.from && from <= lineObj.to) ||
      (to >= lineObj.from && to <= lineObj.to) ||
      (from <= lineObj.from && to >= lineObj.to)
    if (!overlapsLine) return

    copyMessages.push({ msg: d.message, sev: d.severity })
    if (d.actions && d.actions.length > 0) {
      for (const act of d.actions) {
        entries.push({
          label: act.name,
          detail: d.source ?? d.severity,
          severity: d.severity,
          run: () => act.apply(view, from, to)
        })
      }
    }
  })

  for (const cm of copyMessages.slice(0, 2)) {
    entries.push({
      label: `Copy message: "${cm.msg.length > 44 ? `${cm.msg.slice(0, 41)}…` : cm.msg}"`,
      detail: 'clipboard',
      severity: cm.sev,
      run: () => {
        if (opts.bridge?.clipboard?.write) {
          opts.bridge.clipboard.write(cm.msg)
        }
        opts.notify?.('Copied diagnostic message', 'info')
      }
    })
  }

  return entries
}

export function openQuickFixMenu(
  view: EditorView,
  opts: NavigationContextOptions,
  targetPos?: number,
  anchorRect?: { left: number; bottom: number }
): boolean {
  activeQuickFixCleanup?.()
  activeQuickFixCleanup = null

  const pos = targetPos ?? view.state.selection.main.head
  const lineNum = view.state.doc.lineAt(Math.max(0, Math.min(pos, view.state.doc.length))).number
  const items = collectQuickFixesForLine(view, lineNum, opts)

  if (items.length === 0) {
    opts.notify?.('No code actions available on this line', 'info')
    return false
  }

  const coords = anchorRect ?? view.coordsAtPos(pos)
  if (!coords) return false

  const menu = ui('div', 'ci-qf-menu')
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'Quick Fixes')
  menu.setAttribute('data-own-keys', '1')
  menu.tabIndex = -1

  const head = ui('div', 'ci-qf-head', 'Quick Fix & Actions')
  menu.append(head)

  let activeIdx = 0
  const buttons: HTMLButtonElement[] = []

  const close = (): void => {
    document.removeEventListener('mousedown', onOutside, true)
    document.removeEventListener('keydown', onKey, true)
    menu.remove()
    if (activeQuickFixCleanup === close) activeQuickFixCleanup = null
  }

  const execute = (idx: number): void => {
    const item = items[idx]
    close()
    if (item) {
      item.run()
      view.focus()
    }
  }

  const highlight = (idx: number): void => {
    activeIdx = (idx + items.length) % items.length
    buttons.forEach((b, i) => b.classList.toggle('is-active', i === activeIdx))
    buttons[activeIdx]?.scrollIntoView({ block: 'nearest' })
  }

  items.forEach((item, idx) => {
    const btn = ui('button', idx === 0 ? 'ci-qf-item is-active' : 'ci-qf-item')
    btn.type = 'button'
    btn.append(
      makeQuickFixItemSvg(item.detail === 'clipboard'),
      ui('span', 'ci-qf-label', item.label),
      ui('span', 'ci-qf-detail', item.detail)
    )
    btn.addEventListener('mouseenter', () => highlight(idx))
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      execute(idx)
    })
    buttons.push(btn)
    menu.append(btn)
  })

  document.body.append(menu)
  const left = Math.max(8, Math.min(coords.left, window.innerWidth - 340))
  const top = Math.min(window.innerHeight - (menu.offsetHeight || 180) - 8, coords.bottom + 4)
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(Math.max(8, top))}px`

  const onOutside = (e: MouseEvent): void => {
    if (!menu.contains(e.target as Node | null)) close()
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      highlight(activeIdx + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      highlight(activeIdx - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      execute(activeIdx)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      view.focus()
    }
  }

  document.addEventListener('mousedown', onOutside, true)
  document.addEventListener('keydown', onKey, true)
  activeQuickFixCleanup = close
  menu.focus()
  return true
}

class LightbulbWidget extends WidgetType {
  readonly linePos: number
  readonly opts: NavigationContextOptions

  constructor(
    linePos: number,
    opts: NavigationContextOptions
  ) {
    super()
    this.linePos = linePos
    this.opts = opts
  }

  override eq(other: WidgetType): boolean {
    return other instanceof LightbulbWidget && other.linePos === this.linePos
  }

  override toDOM(view: EditorView): HTMLElement {
    const btn = ui('button', 'cm-lightbulb-btn')
    btn.type = 'button'
    btn.title = 'Quick Fix available (Ctrl+.)'
    btn.setAttribute('aria-label', 'Quick Fix available')
    btn.append(makeLightbulbSvg())
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const r = btn.getBoundingClientRect()
      openQuickFixMenu(view, this.opts, this.linePos, { left: r.left, bottom: r.bottom })
    })
    return btn
  }
}

export function lightbulbExtension(opts: NavigationContextOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = this.build(view)
      }

      update(u: ViewUpdate): void {
        if (u.docChanged || u.selectionSet || u.transactions.length > 0) {
          this.decorations = this.build(u.view)
        }
      }

      private build(view: EditorView): DecorationSet {
        const head = view.state.selection.main.head
        const lineObj = view.state.doc.lineAt(head)
        let hasAction = false
        forEachDiagnostic(view.state, (d, from, to) => {
          if (hasAction || !d.actions || d.actions.length === 0) return
          if (
            (from >= lineObj.from && from <= lineObj.to) ||
            (to >= lineObj.from && to <= lineObj.to) ||
            (from <= lineObj.from && to >= lineObj.to)
          ) {
            hasAction = true
          }
        })
        if (!hasAction) return Decoration.none
        return Decoration.set([
          Decoration.widget({
            widget: new LightbulbWidget(head, opts),
            side: 1
          }).range(lineObj.to)
        ])
      }
    },
    { decorations: (v) => v.decorations }
  )

  return [
    plugin,
    keymap.of([
      {
        key: 'Mod-.',
        run: (v) => openQuickFixMenu(v, opts)
      }
    ])
  ]
}

// ── 2. Error Lens (`settings.inlineDiagnostics`) ─────────────────────────────

const ERROR_LENS_SUPPRESS_MS = 650

const SEV_WEIGHT: Record<Diagnostic['severity'], number> = {
  error: 3,
  warning: 2,
  info: 1,
  hint: 0
}

class ErrorLensWidget extends WidgetType {
  readonly severity: 'error' | 'warning' | 'info'
  readonly message: string
  readonly hasFixes: boolean
  readonly diagPos: number
  readonly opts: NavigationContextOptions

  constructor(
    severity: 'error' | 'warning' | 'info',
    message: string,
    hasFixes: boolean,
    diagPos: number,
    opts: NavigationContextOptions
  ) {
    super()
    this.severity = severity
    this.message = message
    this.hasFixes = hasFixes
    this.diagPos = diagPos
    this.opts = opts
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof ErrorLensWidget &&
      other.severity === this.severity &&
      other.message === this.message &&
      other.hasFixes === this.hasFixes
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const cleanMsg = this.message.replace(/\s+/g, ' ').trim()
    const displayMsg = cleanMsg.length > 120 ? `${cleanMsg.slice(0, 117)}…` : cleanMsg
    const pill = ui('span', `cm-error-lens is-${this.severity}`)
    pill.append(makeSeveritySvg11(this.severity), ui('span', 'cm-error-lens-msg', displayMsg))
    pill.title = this.hasFixes
      ? `${cleanMsg} — click for Quick Fix`
      : `${cleanMsg} — click for actions`
    pill.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const r = pill.getBoundingClientRect()
      openQuickFixMenu(view, this.opts, this.diagPos, { left: r.left, bottom: r.bottom })
    })
    return pill
  }
}

export function errorLensExtension(opts: InlineUxOptions): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none
      private readonly view: EditorView
      private lastEditedLine = -1
      private lastEditedAt = 0
      private unsuppressTimer: ReturnType<typeof setTimeout> | null = null

      constructor(view: EditorView) {
        this.view = view
        this.decorations = this.build(view)
      }

      update(u: ViewUpdate): void {
        if (u.docChanged) {
          this.lastEditedLine = u.state.doc.lineAt(u.state.selection.main.head).number
          this.lastEditedAt = Date.now()
          if (this.unsuppressTimer !== null) clearTimeout(this.unsuppressTimer)
          this.unsuppressTimer = setTimeout(() => {
            this.unsuppressTimer = null
            this.decorations = this.build(this.view)
            this.view.dispatch({})
          }, ERROR_LENS_SUPPRESS_MS + 20)
        }
        if (u.docChanged || u.viewportChanged || u.transactions.length > 0) {
          this.decorations = this.build(u.view)
        }
      }

      destroy(): void {
        if (this.unsuppressTimer !== null) clearTimeout(this.unsuppressTimer)
      }

      private build(view: EditorView): DecorationSet {
        const s = opts.getSettings()
        if (!s.inlineDiagnostics || !s.lintEnabled) return Decoration.none

        const now = Date.now()
        const suppressedLine =
          now - this.lastEditedAt < ERROR_LENS_SUPPRESS_MS ? this.lastEditedLine : -1

        const visRanges = view.visibleRanges
        if (visRanges.length === 0) return Decoration.none
        const minFrom = visRanges[0].from
        const maxTo = visRanges[visRanges.length - 1].to

        const bestByLine = new Map<
          number,
          { sev: 'error' | 'warning' | 'info'; weight: number; msg: string; hasFixes: boolean; pos: number }
        >()

        forEachDiagnostic(view.state, (d, from) => {
          if (from < minFrom || from > maxTo) return
          if (d.severity === 'hint') return
          const w = SEV_WEIGHT[d.severity]
          const lineNum = view.state.doc.lineAt(Math.max(0, Math.min(from, view.state.doc.length))).number
          if (lineNum === suppressedLine) return
          const prev = bestByLine.get(lineNum)
          const hasFixes = !!(d.actions && d.actions.length > 0)
          if (!prev || w > prev.weight || (w === prev.weight && hasFixes && !prev.hasFixes)) {
            bestByLine.set(lineNum, {
              sev: d.severity,
              weight: w,
              msg: d.message,
              hasFixes,
              pos: from
            })
          }
        })

        if (bestByLine.size === 0) return Decoration.none
        const sortedLines = [...bestByLine.keys()].sort((a, b) => a - b)
        const builder = new RangeSetBuilder<Decoration>()
        for (const ln of sortedLines) {
          const info = bestByLine.get(ln)!
          const lineTo = view.state.doc.line(ln).to
          builder.add(
            lineTo,
            lineTo,
            Decoration.widget({
              widget: new ErrorLensWidget(info.sev, info.msg, info.hasFixes, info.pos, opts),
              side: 1
            })
          )
        }
        return builder.finish()
      }
    },
    { decorations: (v) => v.decorations }
  )
}

// ── 3. Signature Help (`Mod+Shift+Space` & Automatic `(` / `,`) ──────────────

export interface SignatureHelpDisplay {
  calleeName: string
  openParenPos: number
  activeParamIndex: number
  parameters: SymbolParameter[]
  returnType: string | null
  docSummary: string | null
}

export async function resolveSignatureHelpData(
  state: EditorState,
  pos: number,
  opts: NavigationContextOptions
): Promise<SignatureHelpDisplay | null> {
  const docPath = opts.getPath()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)
  const call = findEnclosingCallAt(state, pos, langId)
  if (!call) return null

  // 1. Active LSP `signatureHelp`
  const useLsp =
    (opts.lspEnabled ? opts.lspEnabled() : true) &&
    !!docPath &&
    !!opts.bridge?.lsp?.signatureHelp &&
    (!opts.bridge.lsp.isActive || opts.bridge.lsp.isActive(docPath))

  if (useLsp) {
    const lnObj = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length)))
    try {
      const lspSig = await opts.bridge!.lsp!.signatureHelp!(
        docPath,
        lnObj.number,
        pos - lnObj.from + 1
      )
      if (lspSig && lspSig.signatures.length > 0) {
        const sig = lspSig.signatures[lspSig.activeSignature] ?? lspSig.signatures[0]
        const activeIdx = sig.activeParameter ?? lspSig.activeParameter ?? call.argIndex
        return {
          calleeName: call.calleeName,
          openParenPos: call.openParenPos,
          activeParamIndex: activeIdx,
          parameters: sig.parameters.map((p) => ({
            name: p.label,
            doc: p.documentation
          })),
          returnType: null,
          docSummary: sig.documentation ?? null
        }
      }
    } catch {
      // Fall through to local / workspace lookup
    }
  }

  // 2. Local `scope-analyzer` function / method binding
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const candidates = analysis.bindings.filter(
    (b) =>
      b.name === call.calleeName &&
      (b.kind === 'function' || b.kind === 'method' || b.kind === 'class')
  )
  if (candidates.length > 0) {
    const fn = candidates[candidates.length - 1]
    const visibleParams = fn.parameters.filter((p) => p.name !== 'self' && p.name !== 'cls')
    return {
      calleeName: fn.name,
      openParenPos: call.openParenPos,
      activeParamIndex: call.argIndex,
      parameters: visibleParams,
      returnType: fn.returnType ?? null,
      docSummary: fn.docComment
    }
  }

  // 3. Cross-file workspace `lookupDefinitions`
  const root = opts.getRoot()
  if (root && opts.bridge?.symbols?.lookupDefinitions) {
    try {
      const ws = await opts.bridge.symbols.lookupDefinitions(root, call.calleeName, docPath, 3)
      const match = ws?.find((m) => m.kind === 'function' || m.kind === 'method') ?? ws?.[0]
      if (match && match.signature) {
        const pOpen = match.signature.indexOf('(')
        const pClose = match.signature.lastIndexOf(')')
        const parsedDoc = match.doc ? parseDocCommentText(match.doc) : null
        const params: SymbolParameter[] = []
        if (pOpen >= 0 && pClose > pOpen) {
          for (const rawP of match.signature.slice(pOpen + 1, pClose).split(',')) {
            const clean = rawP.trim()
            if (!clean || clean === 'self' || clean === '&self' || clean === '&mut self') continue
            const [namePart, typePart] = clean.split(':').map((x) => x.trim())
            const pName = namePart.split('=')[0].trim()
            params.push({
              name: pName,
              type: typePart,
              doc: parsedDoc?.params[pName]
            })
          }
        }
        return {
          calleeName: match.name,
          openParenPos: call.openParenPos,
          activeParamIndex: call.argIndex,
          parameters: params,
          returnType: null,
          docSummary: parsedDoc?.summary ?? match.doc ?? null
        }
      }
    } catch {
      // Ignore
    }
  }

  return null
}

export function signatureHelpExtension(opts: NavigationContextOptions): Extension {
  let popEl: HTMLElement | null = null
  let activeSessionOpenParen = -1
  let reqSeq = 0

  const hide = (): void => {
    reqSeq++
    activeSessionOpenParen = -1
    popEl?.remove()
    popEl = null
  }

  const showAt = async (view: EditorView, pos: number): Promise<void> => {
    const seq = ++reqSeq
    const data = await resolveSignatureHelpData(view.state, pos, opts)
    if (seq !== reqSeq || !view.dom.isConnected) return
    if (!data) {
      hide()
      return
    }

    activeSessionOpenParen = data.openParenPos
    const coords = view.coordsAtPos(data.openParenPos)
    if (!coords) {
      hide()
      return
    }

    if (!popEl) {
      popEl = ui('div', 'ci-sig-pop')
      document.body.append(popEl)
    }
    popEl.replaceChildren()

    const sigLine = ui('div', 'ci-sig-code')
    sigLine.append(ui('span', 'ci-tok-fn', data.calleeName), document.createTextNode('('))

    data.parameters.forEach((p, idx) => {
      if (idx > 0) sigLine.append(document.createTextNode(', '))
      const label = `${p.name}${p.type ? `: ${p.type}` : ''}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`
      const pSpan = ui(
        'span',
        idx === data.activeParamIndex ? 'ci-sig-param is-active' : 'ci-sig-param',
        label
      )
      sigLine.append(pSpan)
    })

    sigLine.append(document.createTextNode(')'))
    if (data.returnType) {
      sigLine.append(ui('span', 'ci-tok-type', `: ${data.returnType}`))
    }
    popEl.append(sigLine)

    const activeParam = data.parameters[data.activeParamIndex]
    if (activeParam?.doc) {
      const pDoc = ui('div', 'ci-sig-pdoc')
      pDoc.append(ui('strong', '', `${activeParam.name}: `), document.createTextNode(activeParam.doc))
      popEl.append(pDoc)
    } else if (data.docSummary) {
      popEl.append(ui('div', 'ci-sig-doc', data.docSummary.split('\n')[0]))
    }

    const left = Math.max(8, Math.min(coords.left, window.innerWidth - 440))
    const popH = popEl.offsetHeight || 54
    const top = coords.top > popH + 14 ? coords.top - popH - 6 : coords.bottom + 6
    popEl.style.left = `${Math.round(left)}px`
    popEl.style.top = `${Math.round(Math.max(8, top))}px`
  }

  const plugin = ViewPlugin.fromClass(
    class {
      update(u: ViewUpdate): void {
        if (!u.view.hasFocus) {
          if (popEl) hide()
          return
        }
        if (u.docChanged) {
          // Check if user just typed `(` or `,`
          let triggered = false
          u.changes.iterChanges((_fA, _tA, _fB, _tB, inserted) => {
            const ins = inserted.toString()
            if (ins.includes('(') || ins.includes(',')) triggered = true
          })
          if (triggered || activeSessionOpenParen >= 0) {
            void showAt(u.view, u.state.selection.main.head)
            return
          }
        }
        if (u.selectionSet && activeSessionOpenParen >= 0) {
          const call = findEnclosingCallAt(u.state, u.state.selection.main.head)
          if (!call) hide()
          else void showAt(u.view, u.state.selection.main.head)
        }
      }

      destroy(): void {
        hide()
      }
    }
  )

  return [
    plugin,
    keymap.of([
      {
        key: 'Mod-Shift-Space',
        run: (v) => {
          void showAt(v, v.state.selection.main.head)
          return true
        }
      },
      {
        key: 'Escape',
        run: () => {
          if (!popEl) return false
          hide()
          return true
        }
      }
    ])
  ]
}

// ── 4. Viewport Inlay Hints (`settings.inlayHints`, max 60 per viewport) ─────

export interface InlayHintItem {
  pos: number
  label: string
  kind: 'param' | 'type'
}

const INLAY_TYPE_LANGS = new Set([
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
  'rust',
  'python'
])

const NON_TRIVIAL_INFERRED_TYPES = new Set([
  'Array',
  'Record',
  'RegExp',
  'Vec',
  'list',
  'dict',
  'bigint'
])

export function computeInlayHintsForRanges(
  state: EditorState,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  langId: string,
  path = ''
): InlayHintItem[] {
  if (ranges.length === 0 || state.doc.length === 0) return []
  const normLang = normalizeLangId(langId, path)
  const analysis = analyzeDocumentScope(state, normLang, path)
  const hints: InlayHintItem[] = []

  const inRanges = (pos: number): boolean =>
    ranges.some((r) => pos >= r.from && pos <= r.to)

  // 4a. Inferred type hints on non-trivial `const`/`let` bindings without explicit type annotation
  if (INLAY_TYPE_LANGS.has(normLang)) {
    for (const b of analysis.bindings) {
      if (hints.length >= 60) break
      if ((b.kind !== 'variable' && b.kind !== 'constant') || !b.inferredType || !b.typeAnnotation) {
        continue
      }
      if (!inRanges(b.declTo)) continue
      const isNonTrivial =
        NON_TRIVIAL_INFERRED_TYPES.has(b.typeAnnotation) ||
        /^[A-Z]/.test(b.typeAnnotation) && b.typeAnnotation !== 'Any'
      if (!isNonTrivial) continue
      hints.push({
        pos: b.declTo,
        label: `: ${b.typeAnnotation}`,
        kind: 'type'
      })
    }
  }

  // 4b. Parameter name hints at call sites in visible ranges
  const fnByName = new Map<string, SymbolBinding>()
  for (const b of analysis.bindings) {
    if ((b.kind === 'function' || b.kind === 'method') && b.parameters.length > 0) {
      fnByName.set(b.name, b)
    }
  }

  if (fnByName.size > 0 && hints.length < 60) {
    const fullText = state.doc.toString()
    for (const r of ranges) {
      const slice = fullText.slice(r.from, r.to)
      const callRe = /\b([A-Za-z_$][\w$]*)\s*\(/g
      let m: RegExpExecArray | null
      while ((m = callRe.exec(slice)) !== null) {
        if (hints.length >= 60) break
        const callee = fnByName.get(m[1])
        if (!callee) continue
        const absOpen = r.from + m.index + m[0].length - 1
        // Skip function declaration itself
        if (absOpen >= callee.declFrom && absOpen <= callee.declTo + 8) continue
        const callInfo = findEnclosingCallAt(state, absOpen + 1, normLang)
        if (!callInfo || callInfo.openParenPos !== absOpen) continue

        const effParams = callee.parameters.filter((p) => p.name !== 'self' && p.name !== 'cls')
        for (let idx = 0; idx < Math.min(effParams.length, callInfo.argSpans.length); idx++) {
          if (hints.length >= 60) break
          const param = effParams[idx]
          const arg = callInfo.argSpans[idx]
          if (!arg.text || arg.text.startsWith('...') || param.name.startsWith('_')) continue
          if (arg.text === param.name || arg.text.endsWith(`.${param.name}`)) continue
          // Skip Python keyword argument `foo(bar=1)`
          if (normLang === 'python' && /^[A-Za-z_]\w*\s*=/.test(arg.text)) continue

          const isLiteralArg =
            /^(?:true|false|True|False|null|undefined|None|-?\d[\d._]*|["'`])/.test(arg.text)
          if (effParams.length >= 2 || isLiteralArg) {
            hints.push({
              pos: arg.from,
              label: `${param.name}:`,
              kind: 'param'
            })
          }
        }
      }
    }
  }

  hints.sort((a, b) => a.pos - b.pos)
  return hints.slice(0, 60)
}

class InlayHintWidget extends WidgetType {
  readonly label: string
  readonly kind: 'param' | 'type'

  constructor(
    label: string,
    kind: 'param' | 'type'
  ) {
    super()
    this.label = label
    this.kind = kind
  }

  override eq(other: WidgetType): boolean {
    return other instanceof InlayHintWidget && other.label === this.label && other.kind === this.kind
  }

  override toDOM(): HTMLElement {
    return ui('span', `cm-inlay-hint is-${this.kind}`, this.label)
  }
}

export function inlayHintsExtension(opts: InlineUxOptions): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = this.build(view)
      }

      update(u: ViewUpdate): void {
        if (u.docChanged || u.viewportChanged) {
          this.decorations = this.build(u.view)
        }
      }

      private build(view: EditorView): DecorationSet {
        if (!opts.getSettings().inlayHints) return Decoration.none
        const items = computeInlayHintsForRanges(
          view.state,
          view.visibleRanges,
          opts.getLanguageId(),
          opts.getPath()
        )
        if (items.length === 0) return Decoration.none
        const builder = new RangeSetBuilder<Decoration>()
        for (const it of items) {
          builder.add(
            it.pos,
            it.pos,
            Decoration.widget({
              widget: new InlayHintWidget(it.label, it.kind),
              side: it.kind === 'param' ? -1 : 1
            })
          )
        }
        return builder.finish()
      }
    },
    { decorations: (v) => v.decorations }
  )
}

// ── 5. Inline Color Swatches + Interactive 2D Color Picker (`colorDecorators`) ─

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = v - c
  let r1 = 0
  let g1 = 0
  let b1 = 0
  if (h < 60) [r1, g1, b1] = [c, x, 0]
  else if (h < 120) [r1, g1, b1] = [x, c, 0]
  else if (h < 180) [r1, g1, b1] = [0, c, x]
  else if (h < 240) [r1, g1, b1] = [0, x, c]
  else if (h < 300) [r1, g1, b1] = [x, 0, c]
  else [r1, g1, b1] = [c, 0, x]
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255)
  ]
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const d = max - min
  let h = 0
  if (d !== 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6)
    else if (max === gn) h = 60 * ((bn - rn) / d + 2)
    else h = 60 * ((rn - gn) / d + 4)
  }
  if (h < 0) h += 360
  const s = max === 0 ? 0 : d / max
  return [Math.round(h), s, max]
}

let activeColorPickerCleanup: (() => void) | null = null

function openColorPickerPopover(
  view: EditorView,
  span: ColorLiteralSpan,
  anchorEl: HTMLElement
): void {
  activeColorPickerCleanup?.()
  activeColorPickerCleanup = null

  let curFrom = span.from
  let curTo = span.to
  let curFormat = span.format
  let [hue, sat, val] = rgbToHsv(span.r, span.g, span.b)
  let alpha = span.a

  const pop = ui('div', 'ci-cp-pop')
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', 'Color Picker')
  pop.setAttribute('data-own-keys', '1')

  // 2D Saturation / Value square
  const svBox = ui('div', 'ci-cp-sv')
  const svWhite = ui('div', 'ci-cp-sv-white')
  const svBlack = ui('div', 'ci-cp-sv-black')
  const svKnob = ui('div', 'ci-cp-sv-knob')
  svBox.append(svWhite, svBlack, svKnob)

  // Hue & Alpha sliders
  const hueRow = ui('div', 'ci-cp-slider-row')
  const hueSlider = ui('input', 'ci-cp-hue')
  hueSlider.type = 'range'
  hueSlider.min = '0'
  hueSlider.max = '360'
  hueSlider.value = String(hue)
  hueRow.append(ui('span', 'ci-cp-lbl', 'H'), hueSlider)

  const alphaRow = ui('div', 'ci-cp-slider-row')
  const alphaSlider = ui('input', 'ci-cp-alpha')
  alphaSlider.type = 'range'
  alphaSlider.min = '0'
  alphaSlider.max = '100'
  alphaSlider.value = String(Math.round(alpha * 100))
  alphaRow.append(ui('span', 'ci-cp-lbl', 'A'), alphaSlider)

  // Preview swatch + Text input
  const inputRow = ui('div', 'ci-cp-input-row')
  const liveChip = ui('span', 'ci-cp-preview')
  const textInp = ui('input', 'ci-cp-text')
  textInp.type = 'text'
  textInp.spellcheck = false
  textInp.value = span.raw
  inputRow.append(liveChip, textInp)

  pop.append(svBox, hueRow, alphaRow, inputRow)
  document.body.append(pop)

  const rect = anchorEl.getBoundingClientRect()
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 236))
  const top = Math.min(window.innerHeight - 232, rect.bottom + 6)
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(Math.max(8, top))}px`

  const syncUiAndBuffer = (writeEditor: boolean): void => {
    const [r, g, b] = hsvToRgb(hue, sat, val)
    const pureHueRgb = hsvToRgb(hue, 1, 1)
    svBox.style.background = `rgb(${pureHueRgb[0]}, ${pureHueRgb[1]}, ${pureHueRgb[2]})`
    svKnob.style.left = `${(sat * 100).toFixed(1)}%`
    svKnob.style.top = `${((1 - val) * 100).toFixed(1)}%`
    liveChip.style.background = `rgba(${r}, ${g}, ${b}, ${alpha})`

    const formatted = formatColorPreservingStyle(r, g, b, alpha, curFormat)
    if (document.activeElement !== textInp) {
      textInp.value = formatted
    }

    if (writeEditor && view.dom.isConnected && curTo <= view.state.doc.length) {
      const existing = view.state.doc.sliceString(curFrom, curTo)
      if (existing !== formatted) {
        view.dispatch({
          changes: { from: curFrom, to: curTo, insert: formatted }
        })
        curTo = curFrom + formatted.length
      }
    }
  }

  // Drag handler for 2D SV square
  const updateSvFromPointer = (ev: PointerEvent): void => {
    const r = svBox.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return
    sat = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width))
    val = Math.max(0, Math.min(1, 1 - (ev.clientY - r.top) / r.height))
    syncUiAndBuffer(true)
  }

  svBox.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    svBox.setPointerCapture(e.pointerId)
    updateSvFromPointer(e)
    const onMove = (ev: PointerEvent): void => updateSvFromPointer(ev)
    const onUp = (): void => {
      svBox.removeEventListener('pointermove', onMove)
      svBox.removeEventListener('pointerup', onUp)
      svBox.removeEventListener('pointercancel', onUp)
    }
    svBox.addEventListener('pointermove', onMove)
    svBox.addEventListener('pointerup', onUp)
    svBox.addEventListener('pointercancel', onUp)
  })

  hueSlider.addEventListener('input', () => {
    hue = Number(hueSlider.value)
    syncUiAndBuffer(true)
  })

  alphaSlider.addEventListener('input', () => {
    alpha = Number(alphaSlider.value) / 100
    syncUiAndBuffer(true)
  })

  textInp.addEventListener('change', () => {
    const parsed = parseCssColorLiteral(textInp.value)
    if (!parsed) return
    curFormat = parsed.format
    ;[hue, sat, val] = rgbToHsv(parsed.r, parsed.g, parsed.b)
    alpha = parsed.a
    hueSlider.value = String(hue)
    alphaSlider.value = String(Math.round(alpha * 100))
    syncUiAndBuffer(true)
  })

  const close = (): void => {
    document.removeEventListener('mousedown', onOutside, true)
    document.removeEventListener('keydown', onEsc, true)
    pop.remove()
    if (activeColorPickerCleanup === close) activeColorPickerCleanup = null
  }
  const onOutside = (e: MouseEvent): void => {
    if (!pop.contains(e.target as Node | null) && e.target !== anchorEl) close()
  }
  const onEsc = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      close()
      view.focus()
    }
  }
  document.addEventListener('mousedown', onOutside, true)
  document.addEventListener('keydown', onEsc, true)
  activeColorPickerCleanup = close

  syncUiAndBuffer(false)
}

class ColorSwatchWidget extends WidgetType {
  readonly span: ColorLiteralSpan

  constructor(span: ColorLiteralSpan) {
    super()
    this.span = span
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof ColorSwatchWidget &&
      other.span.from === this.span.from &&
      other.span.raw === this.span.raw
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const btn = ui('button', 'cm-color-swatch')
    btn.type = 'button'
    btn.title = `${this.span.raw} — click to open color picker`
    const fill = ui('span', 'cm-color-swatch-fill')
    fill.style.background = this.span.cssColor
    btn.append(fill)
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openColorPickerPopover(view, this.span, btn)
    })
    return btn
  }
}

export function colorSwatchesExtension(opts: InlineUxOptions): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = this.build(view)
      }

      update(u: ViewUpdate): void {
        if (u.docChanged || u.viewportChanged) {
          this.decorations = this.build(u.view)
        }
      }

      private build(view: EditorView): DecorationSet {
        if (!opts.getSettings().colorDecorators) return Decoration.none
        const langId = normalizeLangId(opts.getLanguageId(), opts.getPath())
        const fullText = view.state.doc.toString()
        const spans: ColorLiteralSpan[] = []

        for (const r of view.visibleRanges) {
          const found = extractColorLiteralsInRange(fullText, r.from, r.to, langId)
          for (const c of found) {
            spans.push(c)
            if (spans.length >= 120) break
          }
          if (spans.length >= 120) break
        }
        if (spans.length === 0) return Decoration.none

        spans.sort((a, b) => a.from - b.from)
        const builder = new RangeSetBuilder<Decoration>()
        let lastPos = -1
        for (const sp of spans) {
          if (sp.from <= lastPos) continue
          builder.add(
            sp.from,
            sp.from,
            Decoration.widget({
              widget: new ColorSwatchWidget(sp),
              side: -1
            })
          )
          lastPos = sp.from
        }
        return builder.finish()
      }
    },
    { decorations: (v) => v.decorations }
  )
}

// ── 6. Reference CodeLens (`settings.codeLens`, StateField block widgets) ────

const CODELENS_KINDS = new Set<SymbolKind>([
  'function',
  'method',
  'class',
  'struct',
  'interface',
  'enum'
])

const NON_MODULE_SCRIPT_LANGS = new Set([
  'powershell',
  'shellscript',
  'bat',
  'batch',
  'cmd',
  'vbscript',
  'vbs'
])

function isCodeLensSymbolExported(
  binding: SymbolBinding,
  langId: string,
  docText: string
): boolean {
  if (!binding.exported) return false
  if (NON_MODULE_SCRIPT_LANGS.has(langId)) {
    if (langId === 'powershell') {
      return /\bExport-ModuleMember\b/i.test(docText)
    }
    return false
  }
  if (langId === 'python') {
    if (binding.name === 'main') return false
    const allMatch = /\b__all__\s*=\s*[\[(]([\s\S]*?)[\])]/.exec(docText)
    if (allMatch) {
      return new RegExp(`['"]${binding.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(
        allMatch[1]
      )
    }
    // In standalone Python scripts with `if __name__ == "__main__":`, top-level defs are script internals
    if (/if\s+__name__\s*==\s*['"]__main__['"]/.test(docText)) return false
  }
  return true
}

class CodeLensWidget extends WidgetType {
  readonly binding: SymbolBinding
  readonly indentSpaces: number
  readonly showExported: boolean
  readonly opts: NavigationContextOptions

  constructor(
    binding: SymbolBinding,
    indentSpaces: number,
    showExported: boolean,
    opts: NavigationContextOptions
  ) {
    super()
    this.binding = binding
    this.indentSpaces = indentSpaces
    this.showExported = showExported
    this.opts = opts
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof CodeLensWidget &&
      other.binding.name === this.binding.name &&
      other.binding.references.length === this.binding.references.length &&
      other.showExported === this.showExported &&
      other.indentSpaces === this.indentSpaces
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const row = ui('div', 'cm-codelens-row')
    if (this.indentSpaces > 0) {
      row.style.paddingLeft = `${Math.min(12, this.indentSpaces) * 0.55}rem`
    }

    const count = this.binding.references.length
    let label = `${count} ${count === 1 ? 'ref' : 'refs'}`
    if (this.showExported) label += ' · exported'

    const btn = ui(
      'button',
      count === 0 && !this.showExported ? 'cm-codelens-btn is-muted' : 'cm-codelens-btn',
      label
    )
    btn.type = 'button'
    btn.title = `Peek references to '${this.binding.name}' (Shift+F12)`
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void openPeekAt(view, this.binding.declFrom, 'references', this.opts, this.binding)
    })

    row.append(btn)
    return row
  }
}

const setCodeLensDecoEffect = StateEffect.define<DecorationSet>()

const codeLensStateField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    if (tr.docChanged) decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setCodeLensDecoEffect)) return e.value
    }
    return decos
  },
  provide: (f) => EditorView.decorations.from(f)
})

function buildCodeLensDecorations(
  state: EditorState,
  opts: InlineUxOptions
): DecorationSet {
  if (!opts.getSettings().codeLens || opts.compactCell) return Decoration.none
  if (state.doc.length === 0 || state.doc.length > 150_000) return Decoration.none

  const langId = normalizeLangId(opts.getLanguageId(), opts.getPath())
  if (
    langId === 'json' ||
    langId === 'jsonc' ||
    langId === 'yaml' ||
    langId === 'toml' ||
    langId === 'ini' ||
    langId === 'dotenv' ||
    langId === 'csv' ||
    langId === 'tsv' ||
    langId === 'markdown'
  ) {
    return Decoration.none
  }

  const analysis = analyzeDocumentScope(state, langId, opts.getPath())
  const scopeById = new Map<number, ScopeNode>(analysis.scopes.map((s) => [s.id, s]))

  const targets: Array<{ lineFrom: number; binding: SymbolBinding; indent: number }> = []
  const usedLines = new Set<number>()

  for (const b of analysis.bindings) {
    if (targets.length >= 40) break
    if (!CODELENS_KINDS.has(b.kind)) continue
    const parentScope = scopeById.get(b.scopeId)
    const isTopOrClass =
      b.scopeId === 0 ||
      parentScope?.kind === 'class' ||
      parentScope?.kind === 'struct' ||
      parentScope?.kind === 'impl' ||
      parentScope?.kind === 'interface' ||
      parentScope?.kind === 'namespace'
    if (!isTopOrClass) continue

    const lineObj = state.doc.lineAt(Math.max(0, Math.min(b.statementFrom, state.doc.length)))
    if (usedLines.has(lineObj.number)) continue
    usedLines.add(lineObj.number)

    const indent = lineObj.text.length - lineObj.text.trimStart().length
    targets.push({ lineFrom: lineObj.from, binding: b, indent })
  }

  if (targets.length === 0) return Decoration.none
  targets.sort((a, b) => a.lineFrom - b.lineFrom)

  const docText = state.doc.toString()
  const builder = new RangeSetBuilder<Decoration>()
  for (const t of targets) {
    const showExported = isCodeLensSymbolExported(t.binding, langId, docText)
    builder.add(
      t.lineFrom,
      t.lineFrom,
      Decoration.widget({
        widget: new CodeLensWidget(t.binding, t.indent, showExported, opts),
        block: true,
        side: -1
      })
    )
  }
  return builder.finish()
}

export function codeLensExtension(opts: InlineUxOptions): Extension {
  if (opts.compactCell) return []

  const runner = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView
      private timer: ReturnType<typeof setTimeout> | null = null

      constructor(view: EditorView) {
        this.view = view
        this.schedule(20)
      }

      update(u: ViewUpdate): void {
        if (u.docChanged) {
          this.schedule(180)
        }
      }

      destroy(): void {
        if (this.timer !== null) clearTimeout(this.timer)
      }

      private schedule(delayMs: number): void {
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = null
          if (!this.view.dom.isConnected) return
          const next = buildCodeLensDecorations(this.view.state, opts)
          this.view.dispatch({ effects: setCodeLensDecoEffect.of(next) })
        }, delayMs)
      }
    }
  )

  return [codeLensStateField, runner]
}

// ── 7. Interactive Symbol Breadcrumbs + Sticky Scope Header (`showPanel`) ────

const STICKY_SCOPE_KINDS = new Set<ScopeKind>([
  'class',
  'struct',
  'interface',
  'impl',
  'namespace',
  'function',
  'method',
  'section',
  'rule'
])

type ScopeKind = ScopeNode['kind']

let activeBreadcrumbMenuCleanup: (() => void) | null = null

function openBreadcrumbSymbolDropdown(
  view: EditorView,
  bindings: readonly SymbolBinding[],
  anchorEl: HTMLElement,
  initialScopeId?: number
): void {
  activeBreadcrumbMenuCleanup?.()
  activeBreadcrumbMenuCleanup = null

  if (bindings.length === 0) return

  const pop = ui('div', 'ci-bc-dropdown')
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', 'Go to Symbol in File')
  pop.setAttribute('data-own-keys', '1')

  const filterInp = ui('input', 'ci-bc-filter')
  filterInp.type = 'search'
  filterInp.placeholder = 'Go to symbol…'
  filterInp.spellcheck = false

  const listEl = ui('div', 'ci-bc-list')
  pop.append(filterInp, listEl)
  document.body.append(pop)

  const rect = anchorEl.getBoundingClientRect()
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 280))
  const top = Math.min(window.innerHeight - 280, rect.bottom + 4)
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(Math.max(8, top))}px`

  const close = (): void => {
    document.removeEventListener('mousedown', onOutside, true)
    pop.remove()
    if (activeBreadcrumbMenuCleanup === close) activeBreadcrumbMenuCleanup = null
  }
  const onOutside = (e: MouseEvent): void => {
    if (!pop.contains(e.target as Node | null) && e.target !== anchorEl) close()
  }
  document.addEventListener('mousedown', onOutside, true)
  activeBreadcrumbMenuCleanup = close

  // Prioritize navigable outline-level symbols (functions, classes, headings, sections, keys, etc.)
  const navigable = bindings.filter((b) => b.kind !== 'parameter')
  const sourceList = navigable.length > 0 ? navigable : bindings

  let activeIdx = 0
  let currentFiltered: SymbolBinding[] = []

  const jumpTo = (b: SymbolBinding): void => {
    close()
    view.dispatch({
      selection: EditorSelection.cursor(b.declFrom),
      effects: EditorView.scrollIntoView(b.declFrom, { y: 'center' })
    })
    view.focus()
  }

  const renderRows = (): void => {
    const q = filterInp.value.trim().toLowerCase()
    currentFiltered = sourceList.filter((b) => {
      if (q) return b.name.toLowerCase().includes(q)
      if (initialScopeId !== undefined && initialScopeId > 0) {
        const sameScope = sourceList.filter((x) => x.scopeId === initialScopeId)
        if (sameScope.length > 0) return b.scopeId === initialScopeId
      }
      return true
    })

    listEl.replaceChildren()
    activeIdx = 0

    if (currentFiltered.length === 0) {
      listEl.append(ui('div', 'ci-bc-empty', 'No matching symbols'))
      return
    }

    currentFiltered.slice(0, 80).forEach((b, idx) => {
      const btn = ui('button', idx === 0 ? 'ci-bc-item is-active' : 'ci-bc-item')
      btn.type = 'button'
      btn.append(
        makeKindSvg(b.kind),
        ui('span', 'ci-bc-item-name', b.name),
        ui('span', 'ci-bc-item-ln', `L${b.line}`)
      )
      btn.addEventListener('click', () => jumpTo(b))
      listEl.append(btn)
    })
  }

  filterInp.addEventListener('input', () => renderRows())
  filterInp.addEventListener('keydown', (e) => {
    const rows = Array.from(listEl.querySelectorAll<HTMLButtonElement>('.ci-bc-item'))
    if (e.key === 'ArrowDown' && rows.length > 0) {
      e.preventDefault()
      activeIdx = (activeIdx + 1) % rows.length
      rows.forEach((r, i) => r.classList.toggle('is-active', i === activeIdx))
      rows[activeIdx]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'ArrowUp' && rows.length > 0) {
      e.preventDefault()
      activeIdx = (activeIdx - 1 + rows.length) % rows.length
      rows.forEach((r, i) => r.classList.toggle('is-active', i === activeIdx))
      rows[activeIdx]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = currentFiltered[activeIdx]
      if (target) jumpTo(target)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
      view.focus()
    }
  })

  renderRows()
  filterInp.focus()
}

function createHeaderChromePanel(view: EditorView, opts: InlineUxOptions): Panel {
  const dom = ui('div', 'ci-header-chrome')
  const bcRow = ui('div', 'ci-breadcrumbs')
  const stickyRow = ui('div', 'ci-sticky-scroll')
  dom.append(bcRow, stickyRow)

  let scrollRaf: number | null = null
  let lastBcKey = ''
  let lastStickyKey = ''

  const renderBreadcrumbs = (): void => {
    const settings = opts.getSettings()
    if (!settings.breadcrumbs) {
      bcRow.hidden = true
      return
    }
    bcRow.hidden = false

    const docPath = opts.getPath()
    const root = opts.getRoot()
    const langId = normalizeLangId(opts.getLanguageId(), docPath)
    const analysis = analyzeDocumentScope(view.state, langId, docPath)
    const head = view.state.selection.main.head
    const enclosing = findEnclosingScopesAt(analysis, head).filter(
      (s) => s.id !== 0 && s.kind !== 'block'
    )

    const key = `${docPath}::${enclosing.map((s) => `${s.id}:${s.name}`).join('/')}`
    if (key === lastBcKey) return
    lastBcKey = key

    bcRow.replaceChildren()

    // Folder + File crumbs
    const rel =
      root && docPath && !docPath.startsWith('untitled:')
        ? relativeFrom(root, docPath)
        : null
    const cleanPath = (rel || docPath || 'Untitled').replace(/\\/g, '/')
    const dirPart = dirname(cleanPath)
    const filePart = basename(cleanPath) || 'Untitled'

    if (
      cleanPath.includes('/') &&
      dirPart &&
      dirPart !== '.' &&
      dirPart !== '/' &&
      dirPart !== cleanPath &&
      dirPart !== filePart
    ) {
      const folderSeg = dirPart.split('/').filter(Boolean).slice(-2).join(' › ')
      if (folderSeg && folderSeg !== filePart) {
        bcRow.append(ui('span', 'ci-bc-folder', folderSeg), ui('span', 'ci-bc-sep', '›'))
      }
    }

    const fileBtn = ui('button', 'ci-bc-crumb is-file', filePart)
    fileBtn.type = 'button'
    fileBtn.title = 'Click to browse symbols in file'
    fileBtn.addEventListener('click', () => {
      const latest = analyzeDocumentScope(
        view.state,
        normalizeLangId(opts.getLanguageId(), opts.getPath()),
        opts.getPath()
      )
      openBreadcrumbSymbolDropdown(view, latest.bindings, fileBtn, 0)
    })
    bcRow.append(fileBtn)

    for (const sc of enclosing) {
      bcRow.append(ui('span', 'ci-bc-sep', '›'))
      const symBtn = ui('button', 'ci-bc-crumb')
      symBtn.type = 'button'
      symBtn.append(makeKindSvg(sc.kind), ui('span', '', sc.name))
      symBtn.title = `Line ${sc.headerLine} — click to browse sibling symbols`
      symBtn.addEventListener('click', () => {
        const latest = analyzeDocumentScope(
          view.state,
          normalizeLangId(opts.getLanguageId(), opts.getPath()),
          opts.getPath()
        )
        openBreadcrumbSymbolDropdown(view, latest.bindings, symBtn, sc.parentId ?? 0)
      })
      bcRow.append(symBtn)
    }
  }

  const renderStickyScroll = (): void => {
    const settings = opts.getSettings()
    if (!settings.stickyScroll) {
      stickyRow.hidden = true
      return
    }

    const scrollTop = view.scrollDOM.scrollTop
    if (scrollTop <= 4) {
      stickyRow.hidden = true
      lastStickyKey = ''
      return
    }

    const topBlock = view.lineBlockAtHeight(scrollTop + 4)
    const topLine = view.state.doc.lineAt(topBlock.from).number
    const docPath = opts.getPath()
    const langId = normalizeLangId(opts.getLanguageId(), docPath)
    const analysis = analyzeDocumentScope(view.state, langId, docPath)

    const candidates = analysis.scopes.filter((sc) => {
      if (sc.id === 0 || !STICKY_SCOPE_KINDS.has(sc.kind)) return false
      const endLine = view.state.doc.lineAt(Math.max(0, Math.min(sc.to, view.state.doc.length))).number
      return sc.headerLine < topLine && endLine > topLine + 1
    })

    candidates.sort((a, b) => a.headerLine - b.headerLine)
    const pinned = candidates.slice(-2)

    if (pinned.length === 0) {
      stickyRow.hidden = true
      lastStickyKey = ''
      return
    }

    const key = pinned.map((p) => `${p.headerLine}:${p.headerText}`).join('|')
    if (key === lastStickyKey && !stickyRow.hidden) return
    lastStickyKey = key

    stickyRow.hidden = false
    stickyRow.replaceChildren()

    for (const sc of pinned) {
      const lineBtn = ui('button', 'ci-sticky-line')
      lineBtn.type = 'button'
      lineBtn.title = `Jump to ${sc.name} (Line ${sc.headerLine})`
      lineBtn.append(ui('span', 'ci-sticky-ln', String(sc.headerLine)))

      const codeSpan = ui('span', 'ci-sticky-code')
      for (const tok of tokenizeSyntaxLine(sc.headerText, langId)) {
        if (tok.cls) codeSpan.append(ui('span', tok.cls, tok.text))
        else codeSpan.append(document.createTextNode(tok.text))
      }
      lineBtn.append(codeSpan)

      lineBtn.addEventListener('click', () => {
        const linePos = view.state.doc.line(Math.min(sc.headerLine, view.state.doc.lines)).from
        view.dispatch({
          selection: EditorSelection.cursor(linePos),
          effects: EditorView.scrollIntoView(linePos, { y: 'start', yMargin: 8 })
        })
        view.focus()
      })
      stickyRow.append(lineBtn)
    }
  }

  const onScroll = (): void => {
    if (scrollRaf !== null) return
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null
      if (view.dom.isConnected) renderStickyScroll()
    })
  }

  view.scrollDOM.addEventListener('scroll', onScroll, { passive: true })
  renderBreadcrumbs()
  renderStickyScroll()

  return {
    dom,
    top: true,
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet) {
        renderBreadcrumbs()
      }
      if (u.docChanged || u.viewportChanged) {
        renderStickyScroll()
      }
    },
    destroy() {
      view.scrollDOM.removeEventListener('scroll', onScroll)
      if (scrollRaf !== null) cancelAnimationFrame(scrollRaf)
    }
  }
}

export function headerChromeExtension(opts: InlineUxOptions): Extension {
  if (opts.compactCell) return []
  const s = opts.getSettings()
  if (!s.breadcrumbs && !s.stickyScroll) return []
  return showPanel.of((v) => createHeaderChromePanel(v, opts))
}

export function closeActiveInlineUxPopovers(): void {
  activeQuickFixCleanup?.()
  activeQuickFixCleanup = null
  activeColorPickerCleanup?.()
  activeColorPickerCleanup = null
  activeBreadcrumbMenuCleanup?.()
  activeBreadcrumbMenuCleanup = null
}
