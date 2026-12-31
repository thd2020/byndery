import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { EditorView, WidgetType } from '@codemirror/view'
import { t, uiLocale, type MessageKey } from '../../../../../shared/i18n/index.ts'
import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'

export type TableAlignment = 'none' | 'left' | 'center' | 'right'

export interface ParsedTable {
  headers: string[]
  alignments: TableAlignment[]
  rows: string[][]
  hasOuterPipes: boolean
}

export interface TableRange {
  from: number
  to: number
  text: string
  table: ParsedTable
}

/** Approximate display width of a Markdown cell string (counts CJK wide glyphs as 2). */
function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    w += wide ? 2 : 1
  }
  return w
}

function padCell(text: string, targetWidth: number, align: TableAlignment): string {
  const gap = Math.max(0, targetWidth - displayWidth(text))
  if (align === 'right') return ' '.repeat(gap) + text
  if (align === 'center') {
    const left = Math.floor(gap / 2)
    return ' '.repeat(left) + text + ' '.repeat(gap - left)
  }
  return text + ' '.repeat(gap)
}

/**
 * Splits a single GFM table row into cells while strictly preserving escaped
 * pipes (`\|`) and pipes inside inline backtick code spans.
 */
export function splitTableRow(rawLine: string): { cells: string[]; hasOuterPipes: boolean } {
  const trimmed = rawLine.trim()
  const hasLeading = trimmed.startsWith('|')
  const hasTrailing = trimmed.length > 1 && trimmed.endsWith('|') && !isEscaped(trimmed, trimmed.length - 1)
  const start = hasLeading ? 1 : 0
  const end = hasTrailing ? trimmed.length - 1 : trimmed.length

  const cells: string[] = []
  let cur = ''
  let codeFenceLen = 0

  for (let i = start; i < end; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && codeFenceLen === 0 && i + 1 < end) {
      cur += ch + trimmed[i + 1]
      i++
      continue
    }
    if (ch === '`') {
      let run = 1
      while (i + run < end && trimmed[i + run] === '`') run++
      if (codeFenceLen === 0) codeFenceLen = run
      else if (codeFenceLen === run) codeFenceLen = 0
      cur += '`'.repeat(run)
      i += run - 1
      continue
    }
    if (ch === '|' && codeFenceLen === 0) {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return { cells, hasOuterPipes: hasLeading && hasTrailing }
}

function isEscaped(s: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && s[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function parseDelimiterCell(cell: string): TableAlignment | null {
  const s = cell.trim()
  if (!/^:?-{1,}:?$/.test(s)) return null
  const left = s.startsWith(':')
  const right = s.endsWith(':')
  if (left && right) return 'center'
  if (left) return 'left'
  if (right) return 'right'
  return 'none'
}

/** Escapes all unescaped pipes inside a cell (including inside backtick code spans per GFM §4.10). */
export function sanitizeTableCell(cell: string): string {
  const clean = cell.replace(/\r?\n/g, '<br>').trim()
  let out = ''
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (ch === '\\' && i + 1 < clean.length) {
      const next = clean[i + 1]
      if (next === '\\' || next === '|') {
        out += ch + next
        i++
        continue
      }
    }
    if (ch === '|') {
      out += '\\|'
    } else {
      out += ch
    }
  }
  return out
}

export function parseGfmTable(rawText: string): ParsedTable | null {
  const lines = rawText.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length < 2) return null

  const headerSplit = splitTableRow(lines[0])
  const delimSplit = splitTableRow(lines[1])
  if (headerSplit.cells.length === 0 || delimSplit.cells.length === 0) return null

  const alignments: TableAlignment[] = []
  for (const d of delimSplit.cells) {
    const a = parseDelimiterCell(d)
    if (!a) return null
    alignments.push(a)
  }

  const colCount = Math.max(headerSplit.cells.length, alignments.length)
  const headers = [...headerSplit.cells]
  while (headers.length < colCount) headers.push('')
  while (alignments.length < colCount) alignments.push('none')

  const rows: string[][] = []
  for (let i = 2; i < lines.length; i++) {
    const rowSplit = splitTableRow(lines[i])
    const row = rowSplit.cells.slice(0, colCount)
    while (row.length < colCount) row.push('')
    rows.push(row)
  }

  return {
    headers,
    alignments,
    rows,
    hasOuterPipes: headerSplit.hasOuterPipes || delimSplit.hasOuterPipes
  }
}

export function serializeGfmTable(table: ParsedTable): string {
  const colCount = Math.max(1, table.headers.length, table.alignments.length)
  const headers = Array.from({ length: colCount }, (_, i) => sanitizeTableCell(table.headers[i] ?? ''))
  const alignments: TableAlignment[] = Array.from({ length: colCount }, (_, i) => table.alignments[i] ?? 'none')
  const rows = table.rows.map((r) => Array.from({ length: colCount }, (_, i) => sanitizeTableCell(r[i] ?? '')))

  const widths = Array.from({ length: colCount }, (_, col) => {
    let w = Math.max(3, displayWidth(headers[col]))
    if (alignments[col] === 'center') w = Math.max(w, 5)
    else if (alignments[col] !== 'none') w = Math.max(w, 4)
    for (const r of rows) w = Math.max(w, displayWidth(r[col]))
    return w
  })

  const formatRow = (cells: string[]): string => {
    const inner = cells.map((c, col) => padCell(c, widths[col], alignments[col])).join(' | ')
    return table.hasOuterPipes ? `| ${inner} |` : inner
  }

  const delimCells = alignments.map((a, col) => {
    const w = widths[col]
    if (a === 'center') return ':' + '-'.repeat(Math.max(1, w - 2)) + ':'
    if (a === 'left') return ':' + '-'.repeat(Math.max(2, w - 1))
    if (a === 'right') return '-'.repeat(Math.max(2, w - 1)) + ':'
    return '-'.repeat(Math.max(3, w))
  })
  const delimLine = table.hasOuterPipes ? `| ${delimCells.join(' | ')} |` : delimCells.join(' | ')

  return [formatRow(headers), delimLine, ...rows.map(formatRow)].join('\n')
}

/** Parses RFC-4180 CSV or spreadsheet TSV into a clean formatted GFM table, or null if not tabular. */
export function tsvOrCsvToMarkdownTable(raw: string): string | null {
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!text.includes('\n')) return null

  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length < 2 || lines.length > 500) return null

  // Prefer TSV (Excel / Google Sheets / Notion clipboard format).
  if (lines[0].includes('\t')) {
    const grid = lines.map((l) => l.split('\t').map((c) => c.trim()))
    const cols = Math.max(...grid.map((r) => r.length))
    if (cols < 2) return null
    const consistent = grid.every((r) => r.length >= Math.max(2, cols - 1))
    if (!consistent) return null
    return serializeGfmTable({
      headers: grid[0],
      alignments: Array.from({ length: cols }, () => 'none'),
      rows: grid.slice(1),
      hasOuterPipes: true
    })
  }

  // Fallback: strict CSV (every row parses to the exact same column count >= 2, no prose sentences).
  const parseCsvRow = (line: string): string[] | null => {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"'
          i++
        } else if (ch === '"') {
          inQuotes = false
        } else {
          cur += ch
        }
      } else if (ch === '"') {
        if (cur.trim().length > 0) return null
        inQuotes = true
      } else if (ch === ',') {
        out.push(cur.trim())
        cur = ''
      } else {
        cur += ch
      }
    }
    if (inQuotes) return null
    out.push(cur.trim())
    return out
  }

  const parsed: string[][] = []
  for (const l of lines) {
    if (!l.includes(',')) return null
    const row = parseCsvRow(l)
    if (!row || row.length < 2) return null
    parsed.push(row)
  }
  const cols = parsed[0].length
  if (!parsed.every((r) => r.length === cols)) return null
  // Guard against ordinary English prose with one comma per line: require short cells or >= 3 cols.
  const avgLen = parsed.flat().reduce((s, c) => s + c.length, 0) / (parsed.length * cols)
  if (cols === 2 && avgLen > 45) return null

  return serializeGfmTable({
    headers: parsed[0],
    alignments: Array.from({ length: cols }, () => 'none'),
    rows: parsed.slice(1),
    hasOuterPipes: true
  })
}

/** Finds the GFM Table range containing `pos` (using Lezer AST with line-scan fallback). */
export function findTableAtPos(state: EditorState, pos: number): TableRange | null {
  const tree = syntaxTree(state)
  let node = tree.resolveInner(pos, -1)
  while (node && node.name !== 'Table') {
    if (!node.parent) break
    node = node.parent
  }
  if (node && node.name === 'Table') {
    let anc = node.parent
    while (anc) {
      if (anc.name === 'Blockquote') return null
      anc = anc.parent
    }
    const text = state.doc.sliceString(node.from, node.to)
    const table = parseGfmTable(text)
    if (table) return { from: node.from, to: node.to, text, table }
  }

  // Fallback line scan if syntax tree hasn't finished parsing far down a large doc.
  const curLine = state.doc.lineAt(pos)
  if (!curLine.text.includes('|') || /^\s{0,3}>/.test(curLine.text)) return null
  let first = curLine.number
  while (first > 1) {
    const prev = state.doc.line(first - 1).text
    if (!prev.includes('|') || /^\s{0,3}>/.test(prev)) break
    first--
  }
  let last = curLine.number
  while (last < state.doc.lines) {
    const next = state.doc.line(last + 1).text
    if (!next.includes('|') || /^\s{0,3}>/.test(next)) break
    last++
  }
  const from = state.doc.line(first).from
  const to = state.doc.line(last).to
  const text = state.doc.sliceString(from, to)
  const table = parseGfmTable(text)
  return table ? { from, to, text, table } : null
}

/** Commits a surgical minimal prefix/suffix edit replacing `[from, to]` with `nextText`. */
export function commitSurgicalRange(view: EditorView, from: number, to: number, nextText: string): boolean {
  const prevText = view.state.doc.sliceString(from, to)
  if (prevText === nextText) return false

  let prefix = 0
  const minLen = Math.min(prevText.length, nextText.length)
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) === nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++
  }

  view.dispatch({
    changes: {
      from: from + prefix,
      to: to - suffix,
      insert: nextText.slice(prefix, nextText.length - suffix)
    }
  })
  return true
}

/** Formats the GFM table at the main cursor (`Alt+Shift+F`). */
export function formatTableAtCursor(view: EditorView): boolean {
  const found = findTableAtPos(view.state, view.state.selection.main.head)
  if (!found) return false
  const formatted = serializeGfmTable(found.table)
  return commitSurgicalRange(view, found.from, found.to, formatted)
}

/**
 * Safely renders inline Markdown inside a blurred table cell using pure DOM nodes
 * (bold, italic, strikethrough, inline code, highlight, link, `<br>`). Zero innerHTML!
 */
function renderCellPreview(container: HTMLElement, raw: string, onOpenLink?: (href: string) => void): void {
  container.textContent = ''
  if (!raw) {
    const empty = h('span', 'md-tbl-placeholder', '\u00a0')
    container.append(empty)
    return
  }

  const unescaped = raw.replace(/\\\|/g, '|')
  const tokenRe =
    /(<br\s*\/?>|`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|==[^=]+==|\*[^*\s][^*]*\*|_[^_\s][^_]*_|\[([^\]]+)\]\(([^)\s]+)\))/gi

  let last = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(unescaped)) !== null) {
    if (m.index > last) container.append(document.createTextNode(unescaped.slice(last, m.index)))
    const tok = m[0]
    if (/^<br/i.test(tok)) {
      container.append(document.createElement('br'))
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      container.append(h('code', 'md-code', tok.slice(1, -1)))
    } else if ((tok.startsWith('**') && tok.endsWith('**')) || (tok.startsWith('__') && tok.endsWith('__'))) {
      container.append(h('strong', '', tok.slice(2, -2)))
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      container.append(h('del', 'md-strike', tok.slice(2, -2)))
    } else if (tok.startsWith('==') && tok.endsWith('==')) {
      container.append(h('mark', 'md-highlight', tok.slice(2, -2)))
    } else if ((tok.startsWith('*') && tok.endsWith('*')) || (tok.startsWith('_') && tok.endsWith('_'))) {
      container.append(h('em', '', tok.slice(1, -1)))
    } else if (tok.startsWith('[')) {
      const label = m[2] ?? ''
      const href = m[3] ?? ''
      const a = h('a', 'md-link', label)
      a.dataset.href = href
      a.title = href
      a.addEventListener('click', (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault()
          e.stopPropagation()
          onOpenLink?.(href)
        }
      })
      container.append(a)
    }
    last = m.index + tok.length
  }
  if (last < unescaped.length) container.append(document.createTextNode(unescaped.slice(last)))
}

export interface TableWidgetCallbacks {
  onEditRaw: (startLine: number) => void
  onOpenLink: (href: string) => void
}

interface PendingCellFocus {
  row: number // -1 = header row, 0..N-1 = body row
  col: number
}

interface TableDomState {
  table: ParsedTable
  from: number
  to: number
  startLine: number
  rawText: string
  locale: string
  view: EditorView
  activeCell: PendingCellFocus | null
  pendingFocus: PendingCellFocus | null
  callbacks: TableWidgetCallbacks
  rebuild: () => void
  flushActiveEdit: (commitToView: boolean, preserveInput?: boolean) => void
}

const domStateMap = new WeakMap<HTMLElement, TableDomState>()

/** Flushes any active cell `<input>` edit in mounted table widgets inside `root`. */
export function flushActiveTableWidgets(
  root: ParentNode | null,
  opts?: { preserveInput?: boolean }
): void {
  if (!root) return
  const widgets = root.querySelectorAll<HTMLElement>('.md-table-widget')
  for (const el of widgets) {
    const st = domStateMap.get(el)
    if (st?.activeCell) {
      st.flushActiveEdit(true, !!opts?.preserveInput)
    }
  }
}

const NEXT_ALIGN: Record<TableAlignment, TableAlignment> = {
  none: 'left',
  left: 'center',
  center: 'right',
  right: 'none'
}

const ALIGN_LABEL_KEY: Record<TableAlignment, MessageKey> = {
  none: 'modes.markdown.table.alignDefault',
  left: 'modes.markdown.table.alignLeft',
  center: 'modes.markdown.table.alignCenter',
  right: 'modes.markdown.table.alignRight'
}

export class MarkdownTableWidget extends WidgetType {
  constructor(
    readonly rawText: string,
    readonly from: number,
    readonly to: number,
    readonly startLine: number,
    readonly callbacks: TableWidgetCallbacks,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: MarkdownTableWidget): boolean {
    return (
      other.rawText === this.rawText &&
      other.from === this.from &&
      other.to === this.to &&
      other.locale === this.locale
    )
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const st = domStateMap.get(dom)
    const parsed = parseGfmTable(this.rawText)
    if (!st || !parsed) return false
    if (st.locale !== this.locale) return false

    const changed = st.rawText !== this.rawText
    st.from = this.from
    st.to = this.to
    st.startLine = this.startLine
    st.view = view
    st.callbacks = this.callbacks
    dom.dataset.from = String(this.from)

    if (changed) {
      st.rawText = this.rawText
      st.table = parsed
      st.rebuild()
    }
    return true
  }

  toDOM(view: EditorView): HTMLElement {
    const parsed = parseGfmTable(this.rawText) ?? {
      headers: [''],
      alignments: ['none' as TableAlignment],
      rows: [['']],
      hasOuterPipes: true
    }

    const wrap = h('div', 'md-table-widget')
    wrap.setAttribute('contenteditable', 'false')
    wrap.dataset.from = String(this.from)

    const st: TableDomState = {
      table: parsed,
      from: this.from,
      to: this.to,
      startLine: this.startLine,
      rawText: this.rawText,
      locale: this.locale,
      view,
      activeCell: null,
      pendingFocus: null,
      callbacks: this.callbacks,
      rebuild: () => {},
      flushActiveEdit: () => {}
    }
    domStateMap.set(wrap, st)

    let activeEdit: {
      row: number
      col: number
      input: HTMLInputElement
      cellEl: HTMLElement
      markFinished: () => void
    } | null = null

    const commit = (nextTable: ParsedTable, nextFocus?: PendingCellFocus | null): void => {
      st.table = nextTable
      if (nextFocus !== undefined) st.pendingFocus = nextFocus
      const serialized = serializeGfmTable(nextTable)
      if (serialized === st.rawText) {
        if (st.pendingFocus) {
          const target = st.pendingFocus
          st.pendingFocus = null
          focusCell(target.row, target.col)
        }
        return
      }
      st.rawText = serialized
      if (st.view.dom.isConnected) {
        commitSurgicalRange(st.view, st.from, st.to, serialized)
      }
      st.rebuild()
    }

    const flushActiveEdit = (commitToView: boolean, preserveInput = false): void => {
      if (!activeEdit) return
      const { row, col, input, cellEl, markFinished } = activeEdit
      const val = input.value

      const inBounds =
        row === -1
          ? col >= 0 && col < st.table.headers.length
          : row >= 0 && row < st.table.rows.length && col >= 0 && col < (st.table.rows[row]?.length ?? 0)

      let changed = false
      if (inBounds) {
        if (row === -1) {
          changed = st.table.headers[col] !== val
          st.table.headers[col] = val
        } else {
          changed = st.table.rows[row][col] !== val
          st.table.rows[row][col] = val
        }
      }

      if (!preserveInput) {
        markFinished()
        activeEdit = null
        st.activeCell = null
        cellEl.classList.remove('is-editing')
        renderCellPreview(cellEl, val, st.callbacks.onOpenLink)
      }

      if (commitToView && changed) {
        const serialized = serializeGfmTable(st.table)
        if (serialized !== st.rawText && st.view.dom.isConnected) {
          st.rawText = serialized
          commitSurgicalRange(st.view, st.from, st.to, serialized)
          if (!preserveInput) st.rebuild()
        }
      }
    }
    st.flushActiveEdit = flushActiveEdit

    const toolbar = h('div', 'md-tbl-bar')
    const btnAddRow = h('button', 'md-tbl-btn')
    btnAddRow.type = 'button'
    btnAddRow.append(svgIcon('plus', 'ic-xs'), h('span', '', t('modes.markdown.table.row')))
    btnAddRow.title = t('modes.markdown.table.addRowTip')
    btnAddRow.addEventListener('mousedown', (e) => {
      e.preventDefault()
      flushActiveEdit(false)
      const tbl = cloneTable(st.table)
      tbl.rows.push(Array.from({ length: tbl.headers.length }, () => ''))
      commit(tbl, { row: tbl.rows.length - 1, col: 0 })
    })

    const btnAddCol = h('button', 'md-tbl-btn')
    btnAddCol.type = 'button'
    btnAddCol.append(svgIcon('plus', 'ic-xs'), h('span', '', t('modes.markdown.table.column')))
    btnAddCol.title = t('modes.markdown.table.addColumnTip')
    btnAddCol.addEventListener('mousedown', (e) => {
      e.preventDefault()
      flushActiveEdit(false)
      const tbl = cloneTable(st.table)
      tbl.headers.push(t('modes.markdown.table.columnDefault', { index: String(tbl.headers.length + 1) }))
      tbl.alignments.push('none')
      for (const r of tbl.rows) r.push('')
      commit(tbl, { row: -1, col: tbl.headers.length - 1 })
    })

    const btnFormat = h('button', 'md-tbl-btn', t('modes.markdown.table.format'))
    btnFormat.type = 'button'
    btnFormat.title = t('modes.markdown.table.formatTip')
    btnFormat.addEventListener('mousedown', (e) => {
      e.preventDefault()
      flushActiveEdit(false)
      commit(cloneTable(st.table), null)
    })

    const btnRaw = h('button', 'md-tbl-btn md-tbl-btn-muted')
    btnRaw.type = 'button'
    btnRaw.append(svgIcon('code', 'ic-xs'), h('span', '', t('modes.markdown.block.source')))
    btnRaw.title = t('modes.markdown.table.editRawTip')
    btnRaw.addEventListener('mousedown', (e) => {
      e.preventDefault()
      flushActiveEdit(true)
      st.callbacks.onEditRaw(st.startLine)
    })

    const spacer = h('span', 'md-tbl-spacer')
    const dims = h('span', 'md-tbl-dims')
    toolbar.append(btnAddRow, btnAddCol, btnFormat, spacer, dims, btnRaw)

    const scroll = h('div', 'md-tbl-scroll')
    const tableEl = h('table', 'md-tbl')
    scroll.append(tableEl)
    wrap.append(toolbar, scroll)

    const cellButtons = new Map<string, HTMLElement>()
    const cellKey = (row: number, col: number): string => `${row}:${col}`

    const focusCell = (row: number, col: number): void => {
      const cellEl = cellButtons.get(cellKey(row, col))
      if (!cellEl) return
      cellEl.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }

    const startEditingCell = (cellEl: HTMLElement, row: number, col: number): void => {
      if (cellEl.classList.contains('is-editing')) return
      if (activeEdit) flushActiveEdit(true)
      cellEl.classList.add('is-editing')
      st.activeCell = { row, col }

      const initialVal = row === -1 ? (st.table.headers[col] ?? '') : (st.table.rows[row]?.[col] ?? '')
      const input = h('input', 'md-tbl-input')
      input.setAttribute('data-own-keys', '1')
      input.type = 'text'
      input.value = initialVal
      input.spellcheck = true
      cellEl.textContent = ''
      cellEl.append(input)
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)

      let finished = false
      activeEdit = {
        row,
        col,
        input,
        cellEl,
        markFinished: () => {
          finished = true
        }
      }

      const finish = (nextFocus?: PendingCellFocus | null, returnToEditor = false): void => {
        if (finished) return
        finished = true
        if (activeEdit?.input === input) activeEdit = null
        const val = input.value
        cellEl.classList.remove('is-editing')
        st.activeCell = null

        const t = cloneTable(st.table)
        const changed = row === -1 ? t.headers[col] !== val : t.rows[row][col] !== val
        if (row === -1) t.headers[col] = val
        else t.rows[row][col] = val

        renderCellPreview(cellEl, val, st.callbacks.onOpenLink)
        if (changed) {
          commit(t, nextFocus ?? null)
        } else if (nextFocus) {
          focusCell(nextFocus.row, nextFocus.col)
        }
        if (returnToEditor && st.view.dom.isConnected) {
          const afterPos = Math.min(st.view.state.doc.length, st.to)
          st.view.dispatch({ selection: { anchor: afterPos } })
          st.view.focus()
        }
      }

      const cancel = (): void => {
        if (finished) return
        finished = true
        if (activeEdit?.input === input) activeEdit = null
        cellEl.classList.remove('is-editing')
        st.activeCell = null
        renderCellPreview(cellEl, initialVal, st.callbacks.onOpenLink)
        if (st.view.dom.isConnected) {
          const afterPos = Math.min(st.view.state.doc.length, st.to)
          st.view.dispatch({ selection: { anchor: afterPos } })
          st.view.focus()
        }
      }

      input.addEventListener('blur', () => finish(null))
      input.addEventListener('keydown', (e) => {
        const cols = st.table.headers.length
        const rowCount = st.table.rows.length
        if (e.key === 'Tab') {
          e.preventDefault()
          e.stopPropagation()
          if (e.shiftKey) {
            if (col > 0) finish({ row, col: col - 1 })
            else if (row > -1) finish({ row: row - 1, col: cols - 1 })
            else finish(null, true)
          } else {
            if (col + 1 < cols) finish({ row, col: col + 1 })
            else if (row + 1 < rowCount) finish({ row: row + 1, col: 0 })
            else {
              // Tab on last cell auto-appends a new row!
              finished = true
              if (activeEdit?.input === input) activeEdit = null
              cellEl.classList.remove('is-editing')
              st.activeCell = null
              const t = cloneTable(st.table)
              if (row === -1) t.headers[col] = input.value
              else t.rows[row][col] = input.value
              t.rows.push(Array.from({ length: cols }, () => ''))
              commit(t, { row: t.rows.length - 1, col: 0 })
            }
          }
        } else if (e.key === 'Enter') {
          e.preventDefault()
          e.stopPropagation()
          if (e.shiftKey) {
            const s = input.selectionStart ?? input.value.length
            const end = input.selectionEnd ?? s
            input.value = input.value.slice(0, s) + '<br>' + input.value.slice(end)
            input.setSelectionRange(s + 4, s + 4)
            return
          }
          if (row + 1 < rowCount) finish({ row: row + 1, col })
          else {
            finished = true
            if (activeEdit?.input === input) activeEdit = null
            cellEl.classList.remove('is-editing')
            st.activeCell = null
            const t = cloneTable(st.table)
            if (row === -1) t.headers[col] = input.value
            else t.rows[row][col] = input.value
            t.rows.push(Array.from({ length: cols }, () => ''))
            commit(t, { row: t.rows.length - 1, col })
          }
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancel()
        }
      })
    }

    const rebuild = (): void => {
      activeEdit = null
      st.activeCell = null
      cellButtons.clear()
      tableEl.textContent = ''
      const tbl = st.table
      const cols = tbl.headers.length
      dims.textContent = `${tbl.rows.length + 1} × ${cols}`

      const thead = h('thead')
      const headTr = h('tr')
      headTr.append(h('th', 'md-tbl-gutter-head'))

      for (let col = 0; col < cols; col++) {
        const align = tbl.alignments[col] ?? 'none'
        const th = h('th', `md-tbl-th md-align-${align}`)

        const colCtrl = h('div', 'md-tbl-col-ctrl')
        const alignBtn = h('button', 'md-tbl-mini', align === 'center' ? 'C' : align === 'right' ? 'R' : align === 'left' ? 'L' : '—')
        alignBtn.type = 'button'
        alignBtn.title = t('modes.markdown.table.alignTip', { alignment: t(ALIGN_LABEL_KEY[align]) })
        alignBtn.addEventListener('mousedown', (e) => {
          e.preventDefault()
          e.stopPropagation()
          flushActiveEdit(false)
          const next = cloneTable(st.table)
          next.alignments[col] = NEXT_ALIGN[next.alignments[col] ?? 'none']
          commit(next, null)
        })

        const delColBtn = h('button', 'md-tbl-mini md-tbl-mini-danger', '×')
        delColBtn.type = 'button'
        delColBtn.title = t('modes.markdown.table.deleteColumnTip')
        delColBtn.disabled = cols <= 1
        delColBtn.addEventListener('mousedown', (e) => {
          e.preventDefault()
          e.stopPropagation()
        })
        delColBtn.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          if (st.table.headers.length <= 1) return
          flushActiveEdit(false)
          const next = cloneTable(st.table)
          next.headers.splice(col, 1)
          next.alignments.splice(col, 1)
          for (const r of next.rows) r.splice(col, 1)
          commit(next, null)
        })

        colCtrl.append(alignBtn, delColBtn)

        const cellBody = h('div', 'md-tbl-cell')
        renderCellPreview(cellBody, tbl.headers[col] ?? '', st.callbacks.onOpenLink)
        cellBody.addEventListener('click', () => startEditingCell(cellBody, -1, col))
        cellButtons.set(cellKey(-1, col), cellBody)

        th.append(colCtrl, cellBody)
        headTr.append(th)
      }
      thead.append(headTr)
      tableEl.append(thead)

      const tbody = h('tbody')
      for (let row = 0; row < tbl.rows.length; row++) {
        const tr = h('tr')
        const gutter = h('td', 'md-tbl-row-ctrl')

        const upBtn = h('button', 'md-tbl-mini', '↑')
        upBtn.type = 'button'
        upBtn.title = t('modes.markdown.table.moveRowUpTip')
        upBtn.disabled = row === 0
        upBtn.addEventListener('mousedown', (e) => {
          e.preventDefault()
          if (row === 0) return
          flushActiveEdit(false)
          const next = cloneTable(st.table)
          ;[next.rows[row - 1], next.rows[row]] = [next.rows[row], next.rows[row - 1]]
          commit(next, null)
        })

        const downBtn = h('button', 'md-tbl-mini', '↓')
        downBtn.type = 'button'
        downBtn.title = t('modes.markdown.table.moveRowDownTip')
        downBtn.disabled = row === tbl.rows.length - 1
        downBtn.addEventListener('mousedown', (e) => {
          e.preventDefault()
          if (row >= st.table.rows.length - 1) return
          flushActiveEdit(false)
          const next = cloneTable(st.table)
          ;[next.rows[row], next.rows[row + 1]] = [next.rows[row + 1], next.rows[row]]
          commit(next, null)
        })

        const delRowBtn = h('button', 'md-tbl-mini md-tbl-mini-danger', '×')
        delRowBtn.type = 'button'
        delRowBtn.title = t('modes.markdown.table.deleteRowTip')
        delRowBtn.addEventListener('mousedown', (e) => {
          e.preventDefault()
          e.stopPropagation()
        })
        delRowBtn.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          flushActiveEdit(false)
          const next = cloneTable(st.table)
          next.rows.splice(row, 1)
          commit(next, null)
        })

        gutter.append(upBtn, downBtn, delRowBtn)
        tr.append(gutter)

        for (let col = 0; col < cols; col++) {
          const align = tbl.alignments[col] ?? 'none'
          const td = h('td', `md-tbl-td md-align-${align}`)
          const cellBody = h('div', 'md-tbl-cell')
          renderCellPreview(cellBody, tbl.rows[row][col] ?? '', st.callbacks.onOpenLink)
          cellBody.addEventListener('click', () => startEditingCell(cellBody, row, col))
          cellButtons.set(cellKey(row, col), cellBody)
          td.append(cellBody)
          tr.append(td)
        }
        tbody.append(tr)
      }
      tableEl.append(tbody)

      if (st.pendingFocus) {
        const target = st.pendingFocus
        st.pendingFocus = null
        queueMicrotask(() => focusCell(target.row, target.col))
      }
    }

    st.rebuild = rebuild
    rebuild()
    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

function cloneTable(t: ParsedTable): ParsedTable {
  return {
    headers: [...t.headers],
    alignments: [...t.alignments],
    rows: t.rows.map((r) => [...r]),
    hasOuterPipes: t.hasOuterPipes
  }
}
