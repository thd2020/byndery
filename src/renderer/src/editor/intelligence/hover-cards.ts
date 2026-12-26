// Cutting-Edge Desktop Hover Cards:
//   1. Pretty Diagnostic Card (severity accent bar, rule code, Copy, 1-click Quick Fix actions)
//   2. Variable Card (kind chip, type badge, mutability & scope pill, read/write counter,
//      live value + color swatch, syntax-colored declaration preview, docstring, action bar)
//   3. Definition Card (symbol icon, origin pill, syntax-colored signature, @param table,
//      @returns, docstring, cross-file Rust workspace index + active LSP merge, action bar)

import { forEachDiagnostic, type Action, type Diagnostic } from '@codemirror/lint'
import type { EditorState, Extension } from '@codemirror/state'
import { EditorView, closeHoverTooltips, hoverTooltip, type Tooltip } from '@codemirror/view'
import type { WorkspaceSymbolMatch } from '../../../../shared/api.ts'
import { basename } from '../../../../shared/paths.ts'
import {
  goToDefinitionAt,
  openInlineRenameAt,
  openPeekAt,
  type NavigationContextOptions
} from './navigation-peek.ts'
import {
  analyzeDocumentScope,
  findEnclosingScopesAt,
  highlightCodeSnippet,
  normalizeLangId,
  parseCssColorLiteral,
  parseDocCommentText,
  resolveSymbolAt,
  type HighlightTokenSpan,
  type SymbolKind,
  type SymbolParameter
} from './scope-analyzer.ts'
import type { SemanticDiagnostic } from './semantic-lint.ts'

export interface DiagnosticCardItem {
  from: number
  to: number
  severity: Diagnostic['severity']
  sourceLabel: string
  message: string
  actions: readonly Action[]
}

export interface VariableCardData {
  cardType: 'variable'
  kindChip: string
  name: string
  typeBadge: string | null
  scopeLabel: string
  mutable: boolean
  readsCount: number
  writesCount: number
  valuePreview: string | null
  colorSwatch: string | null
  signature: string
  highlightedSignature: HighlightTokenSpan[]
  docSummary: string | null
  deprecated: boolean | string
}

export interface DefinitionCardData {
  cardType: 'definition'
  kindChip: string
  symbolKind: SymbolKind | string
  name: string
  originLabel: string
  originLocation?: { path: string; line: number; col: number }
  signature: string
  highlightedSignature: HighlightTokenSpan[]
  parameters: SymbolParameter[]
  returnsDoc: string | null
  docSummary: string | null
  deprecated: boolean | string
  lspExtraMarkdown?: string
}

export interface HoverCardBundle {
  from: number
  to: number
  diagnostics: DiagnosticCardItem[]
  card: VariableCardData | DefinitionCardData | null
}

export interface HoverCardsOptions extends NavigationContextOptions {
  enableHoverCards?: () => boolean
}

// ── Fast In-Memory Cross-File Symbol LRU Cache (0ms repeated hovers) ─────────

interface CachedCrossFileEntry {
  matches: WorkspaceSymbolMatch[]
  at: number
}

const crossFileCache = new Map<string, CachedCrossFileEntry>()
const CROSS_FILE_CACHE_TTL_MS = 15_000
const CROSS_FILE_CACHE_MAX = 200

async function lookupWorkspaceSymbolCached(
  opts: HoverCardsOptions,
  symbol: string
): Promise<WorkspaceSymbolMatch[]> {
  const root = opts.getRoot()
  const docPath = opts.getPath()
  if (!root || !symbol || !opts.bridge?.symbols?.lookupDefinitions) return []

  const cacheKey = `${root}::${docPath}::${symbol}`
  const now = Date.now()
  const hit = crossFileCache.get(cacheKey)
  if (hit && now - hit.at < CROSS_FILE_CACHE_TTL_MS) {
    return hit.matches
  }

  try {
    const res = await opts.bridge.symbols.lookupDefinitions(root, symbol, docPath, 6)
    const list = Array.isArray(res) ? res : []
    if (crossFileCache.size >= CROSS_FILE_CACHE_MAX) {
      const oldest = crossFileCache.keys().next().value
      if (oldest) crossFileCache.delete(oldest)
    }
    crossFileCache.set(cacheKey, { matches: list, at: Date.now() })
    return list
  } catch {
    return []
  }
}

// ── Classification & Formatting Helpers ──────────────────────────────────────

const VARIABLE_CARD_KINDS = new Set<SymbolKind>([
  'variable',
  'constant',
  'parameter',
  'property',
  'css-var',
  'config-key',
  'column'
])

function kindChipLabel(kind: SymbolKind | string, mutable: boolean): string {
  switch (kind) {
    case 'constant':
      return 'const'
    case 'variable':
      return mutable ? 'let' : 'const'
    case 'parameter':
      return 'param'
    case 'property':
      return 'prop'
    case 'css-var':
      return 'css var'
    case 'config-key':
      return 'key'
    case 'column':
      return 'column'
    case 'function':
      return 'fn'
    case 'method':
      return 'method'
    case 'class':
      return 'class'
    case 'struct':
      return 'struct'
    case 'interface':
      return 'interface'
    case 'type':
      return 'type'
    case 'enum':
      return 'enum'
    case 'import':
      return 'import'
    case 'selector':
      return 'selector'
    case 'html-id':
      return 'id'
    case 'heading':
      return 'heading'
    default:
      return String(kind)
  }
}

function parseLspHoverMarkdown(raw: string): { codeBlock: string | null; prose: string } {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const codeBlocks: string[] = []
  const proseLines: string[] = []
  let i = 0
  while (i < lines.length) {
    if (/^```/.test(lines[i].trim())) {
      i++
      const buf: string[] = []
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        buf.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      if (buf.length > 0) codeBlocks.push(buf.join('\n').trim())
      continue
    }
    if (!/^-{3,}$/.test(lines[i].trim())) {
      proseLines.push(lines[i])
    }
    i++
  }
  return {
    codeBlock: codeBlocks[0] ?? null,
    prose: proseLines.join('\n').trim()
  }
}

const SEVERITY_RANK: Record<Diagnostic['severity'], number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3
}

// ── Pure Testable Hover Card Data Builder ────────────────────────────────────

export async function buildHoverCardData(
  state: EditorState,
  pos: number,
  opts: HoverCardsOptions,
  explicitDiagnostics?: readonly Diagnostic[]
): Promise<HoverCardBundle | null> {
  const docPath = opts.getPath()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)

  // 1. Collect overlapping diagnostics at `pos`
  const diagnostics: DiagnosticCardItem[] = []
  let diagMinFrom = pos
  let diagMaxTo = pos

  const collectDiag = (d: Diagnostic, from: number, to: number): void => {
    if (pos >= from && pos <= to) {
      const sd = d as SemanticDiagnostic
      const sourceLabel = d.source
        ? d.source
        : sd.ruleId
          ? `byndery · ${sd.ruleId}`
          : 'byndery'
      diagnostics.push({
        from,
        to,
        severity: d.severity,
        sourceLabel,
        message: d.message,
        actions: d.actions ?? []
      })
      diagMinFrom = Math.min(diagMinFrom, from)
      diagMaxTo = Math.max(diagMaxTo, to)
    }
  }

  if (explicitDiagnostics) {
    for (const d of explicitDiagnostics) collectDiag(d, d.from, d.to)
  } else {
    forEachDiagnostic(state, collectDiag)
  }
  diagnostics.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])

  // 2. Analyze lexical scope & symbol at `pos`
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const resolved = resolveSymbolAt(analysis, state, pos)

  if (!resolved && diagnostics.length === 0) {
    return null
  }

  let spanFrom = resolved ? resolved.from : diagMinFrom
  let spanTo = resolved ? resolved.to : diagMaxTo
  if (diagnostics.length > 0 && !resolved) {
    spanFrom = diagMinFrom
    spanTo = diagMaxTo
  }

  if (!resolved) {
    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: null
    }
  }

  // 2a. CSV / TSV Cell & Column Variable Card
  if (resolved.csvCell) {
    const c = resolved.csvCell
    const color = parseCssColorLiteral(c.cellValue.trim())
    const sig = `Column ${c.colLetter} (#${c.col} of ${c.totalColumns}): ${c.headerName}`
    return {
      from: c.from,
      to: c.to,
      diagnostics,
      card: {
        cardType: 'variable',
        kindChip: c.row === 1 ? 'header' : 'cell',
        name: c.headerName,
        typeBadge: c.inferredType,
        scopeLabel: `Row ${c.row} · Col ${c.colLetter}`,
        mutable: true,
        readsCount: c.nonEmptySamples,
        writesCount: 0,
        valuePreview: c.cellValue || '(empty)',
        colorSwatch: color?.cssColor ?? null,
        signature: sig,
        highlightedSignature: highlightCodeSnippet(sig, langId),
        docSummary: null,
        deprecated: false
      }
    }
  }

  // 2b. Optional Active LSP Hover lookup
  let lspCode: string | null = null
  let lspProse: string | null = null
  const useLsp =
    (opts.lspEnabled ? opts.lspEnabled() : true) &&
    !!docPath &&
    !!opts.bridge?.lsp?.hover &&
    (!opts.bridge.lsp.isActive || opts.bridge.lsp.isActive(docPath))

  if (useLsp) {
    const lnObj = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length)))
    try {
      const lspRes = await opts.bridge!.lsp!.hover!(docPath, lnObj.number, pos - lnObj.from + 1)
      if (lspRes?.contents?.trim()) {
        const parsed = parseLspHoverMarkdown(lspRes.contents)
        lspCode = parsed.codeBlock
        lspProse = parsed.prose || null
      }
    } catch {
      // Ignore LSP hover errors
    }
  }

  // 2c. Local Variable Card
  if (resolved.binding && VARIABLE_CARD_KINDS.has(resolved.binding.kind)) {
    const b = resolved.binding
    let reads = 0
    let writes = 0
    for (const ref of b.references) {
      if (ref.kind === 'write') writes++
      else reads++
    }

    const scopeChain = findEnclosingScopesAt(analysis, b.declFrom)
    const ownerScope = scopeChain[scopeChain.length - 1]
    const scopeParts: string[] = []
    scopeParts.push(b.mutable ? 'mutable' : 'readonly')
    if (ownerScope && ownerScope.id !== 0) {
      const fnSuffix =
        ownerScope.kind === 'function' || ownerScope.kind === 'method' || ownerScope.kind === 'arrow'
          ? `${ownerScope.name}()`
          : ownerScope.name
      scopeParts.push(`local · ${fnSuffix}`)
    } else {
      scopeParts.push('module')
    }
    if (b.exported) scopeParts.push('exported')

    const rawVal = b.valuePreview ?? ''
    const parsedColor = rawVal ? parseCssColorLiteral(rawVal.replace(/^["'`]|["'`]$/g, '')) : null
    const sigText = lspCode || b.signature

    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: {
        cardType: 'variable',
        kindChip: kindChipLabel(b.kind, b.mutable),
        name: b.name,
        typeBadge: b.typeAnnotation,
        scopeLabel: scopeParts.join(' · '),
        mutable: b.mutable,
        readsCount: reads,
        writesCount: writes,
        valuePreview: b.valuePreview,
        colorSwatch: parsedColor?.cssColor ?? null,
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(
          sigText,
          langId,
          !lspCode ? state : undefined,
          !lspCode ? b.statementFrom : undefined,
          !lspCode ? Math.min(b.statementTo, b.statementFrom + sigText.length) : undefined
        ),
        docSummary: lspProse || b.docComment,
        deprecated: b.deprecated
      }
    }
  }

  // 2d. Local Definition Card (or Imported Binding enriched with Cross-File Workspace Lookup!)
  if (resolved.binding) {
    const b = resolved.binding

    // If imported binding, check cross-file workspace index for real signature & docstring!
    if (b.kind === 'import') {
      const targetSym =
        b.importedName && b.importedName !== 'default' && b.importedName !== '*'
          ? b.importedName
          : b.name
      const wsMatches = await lookupWorkspaceSymbolCached(opts, targetSym)
      const extMatch = wsMatches.find((m) => m.path !== docPath) ?? wsMatches[0]
      if (extMatch) {
        const parsedExtDoc = extMatch.doc ? parseDocCommentText(extMatch.doc) : null
        const sigText = lspCode || extMatch.signature || b.signature
        return {
          from: spanFrom,
          to: spanTo,
          diagnostics,
          card: {
            cardType: 'definition',
            kindChip: kindChipLabel(extMatch.kind, false),
            symbolKind: extMatch.kind,
            name: b.name,
            originLabel: `${extMatch.relPath || basename(extMatch.path)} · L${extMatch.line}`,
            originLocation: { path: extMatch.path, line: extMatch.line, col: extMatch.col },
            signature: sigText,
            highlightedSignature: highlightCodeSnippet(sigText, langId),
            parameters: parsedExtDoc
              ? Object.entries(parsedExtDoc.params).map(([name, doc]) => ({ name, doc }))
              : [],
            returnsDoc: parsedExtDoc?.returns ?? null,
            docSummary: lspProse || parsedExtDoc?.summary || extMatch.doc || `Imported from '${b.importSource}'`,
            deprecated: parsedExtDoc?.deprecated ?? false
          }
        }
      }
    }

    const sigText = lspCode || b.signature
    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: kindChipLabel(b.kind, b.mutable),
        symbolKind: b.kind,
        name: b.name,
        originLabel: `${basename(docPath) || 'current file'} · L${b.line}`,
        originLocation: { path: docPath, line: b.line, col: b.col },
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: b.parameters,
        returnsDoc: b.parsedDoc?.returns ?? (b.returnType ? `Returns ${b.returnType}` : null),
        docSummary: lspProse || b.docComment,
        deprecated: b.deprecated
      }
    }
  }

  // 2e. Document Link Card (Markdown `[label](./path.md)` / import path string)
  if (resolved.link) {
    const link = resolved.link
    return {
      from: link.from,
      to: link.to,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: link.kind === 'import' ? 'module' : 'link',
        symbolKind: 'import',
        name: link.label || link.target,
        originLabel: link.target,
        signature: link.target,
        highlightedSignature: highlightCodeSnippet(`"${link.target}"`, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: 'Ctrl+Click or press F12 to open target',
        deprecated: false
      }
    }
  }

  // 2f. Unresolved Local Word -> Query Cross-File Workspace Symbol Index + Active LSP Hover!
  const wsMatches = await lookupWorkspaceSymbolCached(opts, resolved.word)
  if (wsMatches.length > 0) {
    const m = wsMatches[0]
    const parsedDoc = m.doc ? parseDocCommentText(m.doc) : null
    const sigText = lspCode || m.signature || `${m.kind} ${m.name}`
    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: kindChipLabel(m.kind, false),
        symbolKind: m.kind,
        name: m.name,
        originLabel: `${m.relPath || basename(m.path)} · L${m.line}`,
        originLocation: { path: m.path, line: m.line, col: m.col },
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: parsedDoc
          ? Object.entries(parsedDoc.params).map(([name, doc]) => ({ name, doc }))
          : [],
        returnsDoc: parsedDoc?.returns ?? null,
        docSummary: lspProse || parsedDoc?.summary || m.doc || null,
        deprecated: parsedDoc?.deprecated ?? false
      }
    }
  }

  if (lspCode || lspProse) {
    const sigText = lspCode || resolved.word
    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: 'lsp',
        symbolKind: 'function',
        name: resolved.word,
        originLabel: 'Language Server',
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: lspProse,
        deprecated: false
      }
    }
  }

  if (diagnostics.length > 0) {
    return {
      from: spanFrom,
      to: spanTo,
      diagnostics,
      card: null
    }
  }

  return null
}

// ── Crisp Desktop DOM Hover Card Renderer ────────────────────────────────────

function dom<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parent.append(document.createTextNode(text.slice(last, m.index)))
    }
    const tok = m[0]
    if (tok.startsWith('`')) {
      parent.append(dom('code', 'ci-hover-inline-code', tok.slice(1, -1)))
    } else {
      parent.append(dom('strong', '', tok.slice(2, -2)))
    }
    last = m.index + tok.length
  }
  if (last < text.length) {
    parent.append(document.createTextNode(text.slice(last)))
  }
}

function renderHighlightedPre(spans: readonly HighlightTokenSpan[]): HTMLElement {
  const pre = dom('pre', 'ci-hover-code')
  const code = dom('code')
  for (const s of spans) {
    if (s.cls) code.append(dom('span', s.cls, s.text))
    else code.append(document.createTextNode(s.text))
  }
  pre.append(code)
  return pre
}

export function renderHoverBundleDom(
  bundle: HoverCardBundle,
  view: EditorView,
  opts: HoverCardsOptions
): HTMLElement {
  const root = dom('div', 'ci-hover-stack')

  // 1. Pretty Diagnostic Card(s) stacked on top
  if (bundle.diagnostics.length > 0) {
    const diagWrap = dom('div', 'ci-diag-list')
    for (const d of bundle.diagnostics) {
      const card = dom('div', `ci-diag-card is-${d.severity}`)

      const topRow = dom('div', 'ci-diag-head')
      const sevBadge = dom('span', `ci-diag-sev is-${d.severity}`, d.severity.toUpperCase())
      const srcCode = dom('span', 'ci-diag-src', d.sourceLabel)
      const copyBtn = dom('button', 'ci-diag-copy', 'Copy')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy diagnostic message'
      copyBtn.addEventListener('click', () => {
        if (opts.bridge?.clipboard?.write) {
          opts.bridge.clipboard.write(d.message)
        } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(d.message).catch(() => {})
        }
        copyBtn.textContent = 'Copied'
      })
      topRow.append(sevBadge, srcCode, copyBtn)

      const msgEl = dom('div', 'ci-diag-msg')
      appendInlineMarkdown(msgEl, d.message)
      card.append(topRow, msgEl)

      if (d.actions.length > 0) {
        const fixRow = dom('div', 'ci-diag-fixes')
        for (const act of d.actions) {
          const btn = dom('button', 'ci-diag-fix-btn', `⚡ ${act.name}`)
          btn.type = 'button'
          btn.addEventListener('click', (ev) => {
            ev.preventDefault()
            ev.stopPropagation()
            view.dispatch({ effects: closeHoverTooltips })
            act.apply(view, d.from, d.to)
            view.focus()
          })
          fixRow.append(btn)
        }
        card.append(fixRow)
      }

      diagWrap.append(card)
    }
    root.append(diagWrap)
  }

  // 2. Variable Card or Definition Card
  if (bundle.card) {
    const c = bundle.card
    const cardEl = dom('div', `ci-sym-card is-${c.cardType}`)

    if (c.cardType === 'variable') {
      // Variable Card Header
      const head = dom('div', 'ci-sym-head')
      head.append(
        dom('span', `ci-kind-chip is-${c.mutable ? 'mut' : 'const'}`, c.kindChip),
        dom('span', 'ci-sym-name', c.name)
      )
      if (c.typeBadge) {
        head.append(dom('span', 'ci-type-badge', c.typeBadge))
      }
      cardEl.append(head)

      // Sub-meta bar: scope/mutability pill + read/write counter
      const sub = dom('div', 'ci-sym-sub')
      sub.append(dom('span', 'ci-scope-pill', c.scopeLabel))
      const usageTxt = `${c.readsCount} read${c.readsCount === 1 ? '' : 's'} · ${c.writesCount} write${c.writesCount === 1 ? '' : 's'}`
      sub.append(dom('span', 'ci-usage-pill', usageTxt))
      cardEl.append(sub)

      // Value row (with live color swatch if color!)
      if (c.valuePreview) {
        const valRow = dom('div', 'ci-val-row')
        valRow.append(dom('span', 'ci-val-label', 'Value'))
        if (c.colorSwatch) {
          const sw = dom('span', 'ci-val-swatch')
          sw.style.background = c.colorSwatch
          valRow.append(sw)
        }
        valRow.append(dom('code', 'ci-val-code', c.valuePreview))
        cardEl.append(valRow)
      }

      // Syntax-highlighted declaration preview
      cardEl.append(renderHighlightedPre(c.highlightedSignature))

      if (c.deprecated) {
        const depReason = typeof c.deprecated === 'string' ? `: ${c.deprecated}` : ''
        cardEl.append(dom('div', 'ci-deprecated-banner', `Deprecated${depReason}`))
      }
      if (c.docSummary) {
        const docBox = dom('div', 'ci-doc-text')
        appendInlineMarkdown(docBox, c.docSummary)
        cardEl.append(docBox)
      }
    } else {
      // Definition Card Header
      const head = dom('div', 'ci-sym-head')
      head.append(
        dom('span', `ci-kind-chip is-def`, c.kindChip),
        dom('span', 'ci-sym-name', c.name)
      )

      const originBtn = dom(
        c.originLocation ? 'button' : 'span',
        c.originLocation ? 'ci-origin-pill is-clickable' : 'ci-origin-pill',
        c.originLabel
      )
      if (originBtn instanceof HTMLButtonElement && c.originLocation) {
        originBtn.type = 'button'
        originBtn.title = `Open ${c.originLocation.path}:${c.originLocation.line}`
        const loc = c.originLocation
        originBtn.addEventListener('click', () => {
          view.dispatch({ effects: closeHoverTooltips })
          if (loc.path === opts.getPath()) {
            void goToDefinitionAt(view, bundle.from, opts)
          } else {
            void opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
          }
        })
      }
      head.append(originBtn)
      cardEl.append(head)

      // Full syntax-highlighted signature
      cardEl.append(renderHighlightedPre(c.highlightedSignature))

      if (c.deprecated) {
        const depReason = typeof c.deprecated === 'string' ? `: ${c.deprecated}` : ''
        cardEl.append(dom('div', 'ci-deprecated-banner', `Deprecated${depReason}`))
      }

      if (c.docSummary) {
        const docBox = dom('div', 'ci-doc-text')
        appendInlineMarkdown(docBox, c.docSummary)
        cardEl.append(docBox)
      }

      // Parameter Breakdown List
      if (c.parameters.length > 0) {
        const paramSec = dom('div', 'ci-param-list')
        for (const p of c.parameters) {
          const row = dom('div', 'ci-param-row')
          const pHead = dom('span', 'ci-param-name', p.name)
          row.append(pHead)
          if (p.type) row.append(dom('span', 'ci-param-type', `: ${p.type}`))
          if (p.defaultValue) row.append(dom('span', 'ci-param-def', ` = ${p.defaultValue}`))
          if (p.doc) {
            const pDoc = dom('span', 'ci-param-doc', ` — `)
            appendInlineMarkdown(pDoc, p.doc)
            row.append(pDoc)
          }
          paramSec.append(row)
        }
        cardEl.append(paramSec)
      }

      if (c.returnsDoc) {
        const retRow = dom('div', 'ci-returns-row')
        retRow.append(dom('span', 'ci-returns-tag', '@returns'))
        const retTxt = dom('span', 'ci-returns-txt')
        appendInlineMarkdown(retTxt, c.returnsDoc)
        retRow.append(retTxt)
        cardEl.append(retRow)
      }
    }

    // Compact Action Footer Bar
    const footer = dom('div', 'ci-card-footer')
    const addAction = (label: string, shortcut: string, run: () => void): void => {
      const btn = dom('button', 'ci-footer-btn')
      btn.type = 'button'
      btn.append(dom('span', '', label), dom('kbd', 'ci-footer-kbd', shortcut))
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        run()
      })
      footer.append(btn)
    }

    const defLabel = c.cardType === 'definition' ? 'Open Def' : 'Go to Def'
    addAction(defLabel, 'F12', () => {
      void goToDefinitionAt(view, bundle.from, opts)
    })
    addAction('Peek', 'Alt+F12', () => {
      void openPeekAt(view, bundle.from, 'definition', opts)
    })
    addAction('References', 'Shift+F12', () => {
      void openPeekAt(view, bundle.from, 'references', opts)
    })
    addAction('Rename', 'F2', () => {
      openInlineRenameAt(view, bundle.from, opts)
    })

    cardEl.append(footer)
    root.append(cardEl)
  }

  return root
}

// ── CodeMirror 6 `hoverTooltip` Extension ────────────────────────────────────

export function intelligenceHoverExtension(opts: HoverCardsOptions): Extension {
  return hoverTooltip(
    async (view: EditorView, pos: number): Promise<Tooltip | null> => {
      if (opts.enableHoverCards && !opts.enableHoverCards()) return null
      const bundle = await buildHoverCardData(view.state, pos, opts)
      if (!bundle) return null
      return {
        pos: bundle.from,
        end: bundle.to > bundle.from ? bundle.to : undefined,
        above: true,
        create() {
          return { dom: renderHoverBundleDom(bundle, view, opts) }
        }
      }
    },
    {
      hoverTime: 260,
      hideOnChange: true
    }
  )
}
