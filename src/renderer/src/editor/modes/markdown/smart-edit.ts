import { foldService, syntaxTree } from '@codemirror/language'
import { EditorSelection, type EditorState, type Extension, type Text } from '@codemirror/state'
import { EditorView, keymap, type KeyBinding } from '@codemirror/view'
import { api } from '../../../bridge'
import { detectFrontmatter } from './rich-blocks'
import { formatTableAtCursor, serializeGfmTable, tsvOrCsvToMarkdownTable } from './table-widget'

/** Returns true if `pos` sits inside YAML/TOML frontmatter or a fenced/indented code block. */
export function isInsideCodeOrFrontmatter(state: EditorState, pos: number): boolean {
  const clamped = Math.max(0, Math.min(pos, state.doc.length))
  const fm = detectFrontmatter(state.doc)
  if (fm && clamped >= fm.from && clamped <= fm.to) return true

  const tree = syntaxTree(state)
  for (const side of [-1, 1] as const) {
    let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(clamped, side)
    while (node) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'CodeText') {
        return true
      }
      node = node.parent
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Inline & Block Formatting Commands (shared by keymap, bubble toolbar, block menu)
// ---------------------------------------------------------------------------

export function toggleInlineWrap(view: EditorView, open: string, close = open): boolean {
  const tr = view.state.changeByRange((range) => {
    const doc = view.state.doc
    const selected = doc.sliceString(range.from, range.to)

    // Case 1: markers sit just outside the selection -> unwrap
    const before = doc.sliceString(Math.max(0, range.from - open.length), range.from)
    const after = doc.sliceString(range.to, Math.min(doc.length, range.to + close.length))
    if (before === open && after === close) {
      return {
        changes: [
          { from: range.from - open.length, to: range.from, insert: '' },
          { from: range.to, to: range.to + close.length, insert: '' }
        ],
        range: EditorSelection.range(range.from - open.length, range.to - open.length)
      }
    }

    // Case 2: markers sit at edges inside the selection -> unwrap
    if (
      selected.length >= open.length + close.length &&
      selected.startsWith(open) &&
      selected.endsWith(close)
    ) {
      const inner = selected.slice(open.length, selected.length - close.length)
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: EditorSelection.range(range.from, range.from + inner.length)
      }
    }

    // Case 3: wrap selection (or insert pair with caret in the middle)
    const insert = open + selected + close
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(range.from + open.length, range.from + open.length + selected.length)
    }
  })

  view.dispatch(tr)
  view.focus()
  return true
}

export function wrapLink(view: EditorView, explicitUrl?: string): boolean {
  const { from, to } = view.state.selection.main
  const selected = view.state.doc.sliceString(from, to)
  const isUrl = /^https?:\/\/\S+$/i.test(selected.trim())

  if (explicitUrl !== undefined) {
    const label = selected || 'link'
    const insert = `[${label}](${explicitUrl})`
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length }
    })
    view.focus()
    return true
  }

  if (isUrl) {
    const insert = `[](${selected.trim()})`
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + 1 }
    })
    view.focus()
    return true
  }

  const label = selected || ''
  const insert = `[${label}](url)`
  const urlStart = from + label.length + 3
  view.dispatch({
    changes: { from, to, insert },
    selection: label ? EditorSelection.range(urlStart, urlStart + 3) : { anchor: from + 1 }
  })
  view.focus()
  return true
}

export type TurnIntoKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'callout'

export function setHeadingLevel(view: EditorView, level: number): boolean {
  const doc = view.state.doc
  const { from, to } = view.state.selection.main
  const startLine = doc.lineAt(from).number
  const endLine = doc.lineAt(to).number
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (let ln = startLine; ln <= endLine; ln++) {
    const line = doc.line(ln)
    const stripped = line.text.replace(/^\s{0,3}#{1,6}\s+/, '')
    const next = level > 0 ? `${'#'.repeat(Math.min(6, level))} ${stripped}` : stripped
    if (next !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: next })
    }
  }
  if (changes.length > 0) view.dispatch({ changes })
  view.focus()
  return true
}

export function turnBlockInto(view: EditorView, kind: TurnIntoKind, rangeFrom?: number, rangeTo?: number): boolean {
  const doc = view.state.doc
  const from = rangeFrom ?? view.state.selection.main.from
  const to = rangeTo ?? view.state.selection.main.to
  const firstLn = doc.lineAt(from).number
  const lastLn = doc.lineAt(to).number

  const stripBlockPrefix = (line: string): string =>
    line
      .replace(/^(\s*)#{1,6}\s+/, '$1')
      .replace(/^(\s*[-*+]\s+\[[ xX]\]\s+)/, '')
      .replace(/^(\s*[-*+]\s+)/, '')
      .replace(/^(\s*\d+[.)]\s+)/, '')
      .replace(/^(\s*>\s*)/, '')

  const changes: Array<{ from: number; to: number; insert: string }> = []

  if (kind === 'callout') {
    const lines: string[] = []
    for (let ln = firstLn; ln <= lastLn; ln++) {
      lines.push(`> ${stripBlockPrefix(doc.line(ln).text)}`)
    }
    const blockFrom = doc.line(firstLn).from
    const blockTo = doc.line(lastLn).to
    view.dispatch({
      changes: { from: blockFrom, to: blockTo, insert: `> [!NOTE]\n${lines.join('\n')}` }
    })
    view.focus()
    return true
  }

  let orderIdx = 1
  for (let ln = firstLn; ln <= lastLn; ln++) {
    const line = doc.line(ln)
    const clean = stripBlockPrefix(line.text)
    let next = clean
    switch (kind) {
      case 'paragraph':
        next = clean
        break
      case 'h1':
        next = `# ${clean}`
        break
      case 'h2':
        next = `## ${clean}`
        break
      case 'h3':
        next = `### ${clean}`
        break
      case 'bullet':
        next = `- ${clean}`
        break
      case 'ordered':
        next = `${orderIdx++}. ${clean}`
        break
      case 'task':
        next = `- [ ] ${clean}`
        break
      case 'quote':
        next = `> ${clean}`
        break
    }
    if (next !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: next })
    }
  }

  if (changes.length > 0) view.dispatch({ changes })
  view.focus()
  return true
}

// ---------------------------------------------------------------------------
// Smart List / Task / Blockquote Continuation & Auto-Renumbering
// ---------------------------------------------------------------------------

function buildRenumberChanges(doc: Text, aroundLine: number): Array<{ from: number; to: number; insert: string }> {
  const total = doc.lines
  if (aroundLine < 1 || aroundLine > total) return []

  // Scan contiguous list lines around `aroundLine`
  let top = aroundLine
  while (top > 1 && /^\s*(?:\d+[.)]\s|[-*+]\s|\s+\S)/.test(doc.line(top - 1).text)) top--
  let bot = aroundLine
  while (bot < total && /^\s*(?:\d+[.)]\s|[-*+]\s|\s+\S)/.test(doc.line(bot + 1).text)) bot++

  const counters = new Map<number, number>()
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (let ln = top; ln <= bot; ln++) {
    const line = doc.line(ln)
    const m = /^(\s*)(\d+)([.)])(\s+)/.exec(line.text)
    if (m) {
      const indent = m[1].length
      // Reset any deeper indent levels
      for (const k of [...counters.keys()]) {
        if (k > indent) counters.delete(k)
      }
      const expected = (counters.get(indent) ?? 0) + 1
      counters.set(indent, expected)
      const currentNum = parseInt(m[2], 10)
      if (currentNum !== expected) {
        const numFrom = line.from + m[1].length
        changes.push({ from: numFrom, to: numFrom + m[2].length, insert: String(expected) })
      }
    } else if (/^\s*[-*+]\s/.test(line.text)) {
      const indent = line.text.match(/^(\s*)/)?.[1].length ?? 0
      for (const k of [...counters.keys()]) {
        if (k >= indent) counters.delete(k)
      }
    }
  }
  return changes
}

export function smartEnterCommand(view: EditorView): boolean {
  const { state } = view
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false
  const pos = state.selection.main.head
  if (isInsideCodeOrFrontmatter(state, pos)) return false
  const line = state.doc.lineAt(pos)
  const beforeCursor = line.text.slice(0, pos - line.from)
  const afterCursor = line.text.slice(pos - line.from)

  // Don't intercept if cursor is inside the prefix before the list marker
  // 1. Task list item: - [ ] / - [x]
  const taskM = /^(\s*)([-*+])(\s+)\[([ xX])\](\s+)(.*)$/.exec(beforeCursor)
  if (taskM) {
    const [, indent, bullet, sp1, , sp2, body] = taskM
    if (body.length === 0 && afterCursor.trim().length === 0) {
      if (indent.length >= 2) {
        const nextPrefix = `${indent.slice(2)}${bullet}${sp1}[ ]${sp2}`
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: nextPrefix },
          selection: { anchor: line.from + nextPrefix.length }
        })
      } else {
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: '' },
          selection: { anchor: line.from }
        })
      }
      return true
    }
    const cont = `\n${indent}${bullet}${sp1}[ ]${sp2}`
    view.dispatch({
      changes: { from: pos, to: pos, insert: cont },
      selection: { anchor: pos + cont.length }
    })
    return true
  }

  // 2. Bullet list item: -, *, +
  const bulletM = /^(\s*)([-*+])(\s+)(.*)$/.exec(beforeCursor)
  if (bulletM) {
    const [, indent, bullet, sp, body] = bulletM
    // Avoid matching horizontal rule `---` or `***`
    if (/^[-*_]{2,}$/.test(line.text.trim())) return false
    if (body.length === 0 && afterCursor.trim().length === 0) {
      if (indent.length >= 2) {
        const nextPrefix = `${indent.slice(2)}${bullet}${sp}`
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: nextPrefix },
          selection: { anchor: line.from + nextPrefix.length }
        })
      } else {
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: '' },
          selection: { anchor: line.from }
        })
      }
      return true
    }
    const cont = `\n${indent}${bullet}${sp}`
    view.dispatch({
      changes: { from: pos, to: pos, insert: cont },
      selection: { anchor: pos + cont.length }
    })
    return true
  }

  // 3. Ordered list item: 1. / 1)
  const ordM = /^(\s*)(\d+)([.)])(\s+)(.*)$/.exec(beforeCursor)
  if (ordM) {
    const [, indent, numStr, delim, sp, body] = ordM
    if (body.length === 0 && afterCursor.trim().length === 0) {
      if (indent.length >= 2) {
        const nextPrefix = `${indent.slice(2)}1${delim}${sp}`
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: nextPrefix },
          selection: { anchor: line.from + nextPrefix.length }
        })
      } else {
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: '' },
          selection: { anchor: line.from }
        })
      }
      const renum = buildRenumberChanges(view.state.doc, line.number)
      if (renum.length > 0) view.dispatch({ changes: renum })
      return true
    }
    const nextNum = parseInt(numStr, 10) + 1
    const cont = `\n${indent}${nextNum}${delim}${sp}`
    view.dispatch({
      changes: { from: pos, to: pos, insert: cont },
      selection: { anchor: pos + cont.length }
    })
    const renum = buildRenumberChanges(view.state.doc, line.number + 1)
    if (renum.length > 0) view.dispatch({ changes: renum })
    return true
  }

  // 4. Blockquote / Callout continuation
  const quoteM = /^(\s*(?:>\s*)+)(.*)$/.exec(beforeCursor)
  if (quoteM) {
    const [, prefix, body] = quoteM
    if (body.trim().length === 0 && afterCursor.trim().length === 0) {
      // Remove one quote nesting level
      const reduced = prefix.replace(/>\s*$/, '')
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: reduced },
        selection: { anchor: line.from + reduced.length }
      })
      return true
    }
    // Callout header line continues with plain `> `
    const contPrefix = /^\[![A-Za-z0-9_-]+\]/.test(body.trim()) ? `${prefix.match(/^\s*/)?.[0] ?? ''}> ` : prefix
    const cont = `\n${contPrefix}`
    view.dispatch({
      changes: { from: pos, to: pos, insert: cont },
      selection: { anchor: pos + cont.length }
    })
    return true
  }

  return false
}

export function smartTabCommand(view: EditorView): boolean {
  const { state } = view
  const { from, to } = state.selection.main
  if (isInsideCodeOrFrontmatter(state, from)) return false
  const firstLn = state.doc.lineAt(from).number
  const lastLn = state.doc.lineAt(to).number

  let isList = false
  for (let ln = firstLn; ln <= lastLn; ln++) {
    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(state.doc.line(ln).text)) {
      isList = true
      break
    }
  }
  if (!isList) return false

  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (let ln = firstLn; ln <= lastLn; ln++) {
    const line = state.doc.line(ln)
    changes.push({ from: line.from, to: line.from, insert: '  ' })
  }
  view.dispatch({ changes })
  const renum = buildRenumberChanges(view.state.doc, firstLn)
  if (renum.length > 0) view.dispatch({ changes: renum })
  return true
}

export function smartShiftTabCommand(view: EditorView): boolean {
  const { state } = view
  const { from, to } = state.selection.main
  if (isInsideCodeOrFrontmatter(state, from)) return false
  const firstLn = state.doc.lineAt(from).number
  const lastLn = state.doc.lineAt(to).number

  let isList = false
  for (let ln = firstLn; ln <= lastLn; ln++) {
    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(state.doc.line(ln).text)) {
      isList = true
      break
    }
  }
  if (!isList) return false

  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (let ln = firstLn; ln <= lastLn; ln++) {
    const line = state.doc.line(ln)
    const m = /^( {1,2}|\t)/.exec(line.text)
    if (m) changes.push({ from: line.from, to: line.from + m[1].length, insert: '' })
  }
  if (changes.length > 0) {
    view.dispatch({ changes })
    const renum = buildRenumberChanges(view.state.doc, firstLn)
    if (renum.length > 0) view.dispatch({ changes: renum })
  }
  return true
}

export function toggleTaskCommand(view: EditorView): boolean {
  const doc = view.state.doc
  const { from, to } = view.state.selection.main
  const firstLn = doc.lineAt(from).number
  const lastLn = doc.lineAt(to).number
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (let ln = firstLn; ln <= lastLn; ln++) {
    const line = doc.line(ln)
    const taskM = /^(\s*[-*+]\s+\[)([ xX])(\])/.exec(line.text)
    if (taskM) {
      const boxPos = line.from + taskM[1].length
      changes.push({ from: boxPos, to: boxPos + 1, insert: taskM[2] === ' ' ? 'x' : ' ' })
      continue
    }
    const bulletM = /^(\s*[-*+]\s+)(.*)$/.exec(line.text)
    if (bulletM) {
      changes.push({ from: line.from + bulletM[1].length, to: line.from + bulletM[1].length, insert: '[ ] ' })
      continue
    }
    const indent = line.text.match(/^(\s*)/)?.[1] ?? ''
    changes.push({ from: line.from + indent.length, to: line.from + indent.length, insert: '- [ ] ' })
  }

  if (changes.length > 0) view.dispatch({ changes })
  return true
}

// ---------------------------------------------------------------------------
// Auto-Pair Wrap on Selection
// ---------------------------------------------------------------------------

const SELECTION_PAIRS: Record<string, string> = {
  '*': '*',
  '_': '_',
  '`': '`',
  '~': '~',
  '=': '=',
  '$': '$',
  '[': ']',
  '(': ')',
  '"': '"'
}

const autoPairSelectionHandler = EditorView.inputHandler.of((view, from, to, text) => {
  if (from === to) return false
  const close = SELECTION_PAIRS[text]
  if (!close) return false
  const selected = view.state.doc.sliceString(from, to)
  view.dispatch({
    changes: { from, to, insert: text + selected + close },
    selection: EditorSelection.range(from + text.length, from + text.length + selected.length)
  })
  return true
})

// ---------------------------------------------------------------------------
// Smart HTML -> Markdown Converter (safe DOMParser walk, zero script execution)
// ---------------------------------------------------------------------------

function htmlToMarkdown(html: string): string | null {
  // Only convert HTML that genuinely carries rich formatting (avoid mangling code/plain clipboard HTML).
  if (!/<(?:h[1-6]|strong|b|em|i|a|ul|ol|li|blockquote|table|pre|code|del|s|mark|hr|img)\b/i.test(html)) {
    return null
  }
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  if (!doc.body) return null

  // Skip IDE / editor syntax-colored code spans (VS Code / JetBrains wrap copied code in styled divs/spans).
  if (doc.body.querySelector('meta[name="generator"], [class*="monaco"], [style*="font-family: Consolas"], [style*="font-family: \'Cascadia"]')) {
    return null
  }

  const walkChildren = (el: Node): string => {
    let out = ''
    for (const child of el.childNodes) out += walk(child)
    return out
  }

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? '').replace(/\u00a0/g, ' ')
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()

    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'meta' || tag === 'link') return ''
    if (tag === 'br') return '\n'
    if (tag === 'hr') return '\n\n---\n\n'

    if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1])
      const text = walkChildren(el).trim().replace(/\s+/g, ' ')
      return text ? `\n\n${'#'.repeat(lvl)} ${text}\n\n` : ''
    }
    if (tag === 'strong' || tag === 'b') {
      const t = walkChildren(el).trim()
      return t ? `**${t}**` : ''
    }
    if (tag === 'em' || tag === 'i') {
      const t = walkChildren(el).trim()
      return t ? `*${t}*` : ''
    }
    if (tag === 'del' || tag === 's' || tag === 'strike') {
      const t = walkChildren(el).trim()
      return t ? `~~${t}~~` : ''
    }
    if (tag === 'mark') {
      const t = walkChildren(el).trim()
      return t ? `==${t}==` : ''
    }
    if (tag === 'kbd') {
      const t = (el.textContent ?? '').trim()
      return t ? `<kbd>${t}</kbd>` : ''
    }
    if (tag === 'code') {
      if (el.parentElement?.tagName.toLowerCase() === 'pre') return el.textContent ?? ''
      const t = el.textContent ?? ''
      return t.includes('`') ? `\`\` ${t} \`\`` : `\`${t}\``
    }
    if (tag === 'pre') {
      const codeEl = el.querySelector('code')
      const cls = codeEl?.className ?? ''
      const lang = /language-([a-z0-9_+-]+)/i.exec(cls)?.[1] ?? ''
      const raw = (codeEl?.textContent ?? el.textContent ?? '').replace(/\n+$/, '')
      return `\n\n\`\`\`${lang}\n${raw}\n\`\`\`\n\n`
    }
    if (tag === 'a') {
      const href = el.getAttribute('href')?.trim() ?? ''
      const text = walkChildren(el).trim()
      if (!href || /^javascript:/i.test(href)) return text
      return `[${text || href}](${href})`
    }
    if (tag === 'img') {
      const src = el.getAttribute('src')?.trim() ?? ''
      const alt = el.getAttribute('alt')?.trim() ?? ''
      return src ? `![${alt}](${src})` : ''
    }
    if (tag === 'blockquote') {
      const inner = walkChildren(el).trim()
      if (!inner) return ''
      return '\n\n' + inner.split('\n').map((l) => `> ${l}`).join('\n') + '\n\n'
    }
    if (tag === 'ul' || tag === 'ol') {
      let idx = 1
      const items: string[] = []
      for (const child of el.children) {
        if (child.tagName.toLowerCase() !== 'li') continue
        const prefix = tag === 'ol' ? `${idx++}. ` : '- '
        const body = walkChildren(child).trim().replace(/\n/g, '\n  ')
        if (body) items.push(`${prefix}${body}`)
      }
      return items.length ? `\n\n${items.join('\n')}\n\n` : ''
    }
    if (tag === 'table') {
      const trs = [...el.querySelectorAll('tr')]
      if (trs.length === 0) return ''
      const grid = trs.map((tr) =>
        [...tr.querySelectorAll('th, td')].map((cell) => walkChildren(cell).trim().replace(/\s+/g, ' '))
      )
      const cols = Math.max(...grid.map((r) => r.length))
      if (cols === 0) return ''
      const md = serializeGfmTable({
        headers: grid[0],
        alignments: Array.from({ length: cols }, () => 'none'),
        rows: grid.slice(1),
        hasOuterPipes: true
      })
      return `\n\n${md}\n\n`
    }
    if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
      const t = walkChildren(el).trim()
      return t ? `\n\n${t}\n\n` : ''
    }
    return walkChildren(el)
  }

  const md = walkChildren(doc.body)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return md || null
}

// ---------------------------------------------------------------------------
// Smart Paste & Image Drop Extension
// ---------------------------------------------------------------------------

export interface SmartEditHost {
  saveAsset: (bytes: Uint8Array, suggestedName: string) => Promise<string | null>
  notify: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
}

async function saveAndInsertImage(
  view: EditorView,
  host: SmartEditHost,
  bytes: Uint8Array,
  suggestedName: string,
  atPos?: number
): Promise<void> {
  const relPath = await host.saveAsset(bytes, suggestedName)
  if (!relPath) {
    host.notify('Save the Markdown file first to attach images.', 'warn')
    return
  }
  if (!view.dom.isConnected) return
  const alt = suggestedName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')
  const docLen = view.state.doc.length
  const rawFrom = atPos ?? view.state.selection.main.from
  const rawTo = atPos ?? view.state.selection.main.to
  const pos = Math.max(0, Math.min(rawFrom, docLen))
  const to = Math.max(pos, Math.min(rawTo, docLen))
  const snippet = `![${alt}](${relPath})`
  view.dispatch({
    changes: { from: pos, to, insert: snippet },
    selection: { anchor: pos + snippet.length }
  })
  view.focus()
}

function smartPasteAndDropExtension(host: SmartEditHost): Extension {
  return EditorView.domEventHandlers({
    paste(e, view) {
      const cd = e.clipboardData
      if (!cd) return false

      const { from, to } = view.state.selection.main
      if (isInsideCodeOrFrontmatter(view.state, from)) return false

      // 1. Direct clipboard image blob
      for (const item of cd.items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) {
            e.preventDefault()
            const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
            const name = file.name && file.name !== 'image.png' ? file.name : `paste-${Date.now()}.${ext}`
            void file.arrayBuffer().then((buf) => saveAndInsertImage(view, host, new Uint8Array(buf), name))
            return true
          }
        }
      }

      const plain = cd.getData('text/plain')
      const html = cd.getData('text/html')

      // Fallback: OS clipboard image via Tauri clipboard plugin when clipboard has no text
      if (!plain && !html) {
        void api.clipboard.readImagePng().then((png) => {
          if (png && png.length > 0 && view.dom.isConnected) {
            void saveAndInsertImage(view, host, png, `paste-${Date.now()}.png`)
          }
        })
        return false
      }

      // 2. Paste URL over non-empty non-URL selection -> [selection](url)
      if (from !== to && /^https?:\/\/\S+$/i.test(plain.trim())) {
        const selected = view.state.doc.sliceString(from, to)
        if (!/^https?:\/\/\S+$/i.test(selected.trim()) && !selected.includes('\n')) {
          e.preventDefault()
          const url = plain.trim()
          const insert = `[${selected}](${url})`
          view.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length }
          })
          return true
        }
      }

      // 3. TSV / CSV spreadsheet paste -> formatted Markdown table
      if (plain && (plain.includes('\t') || plain.includes(','))) {
        const mdTable = tsvOrCsvToMarkdownTable(plain)
        if (mdTable) {
          e.preventDefault()
          view.dispatch({
            changes: { from, to, insert: mdTable },
            selection: { anchor: from + mdTable.length }
          })
          host.notify('Converted pasted data to Markdown table', 'info')
          return true
        }
      }

      // 4. Smart HTML -> Markdown conversion (skip if plain text already looks like Markdown)
      if (html && plain && !/^(?:#{1,6}\s|```|>\s|- \[[ x]\])/m.test(plain)) {
        const converted = htmlToMarkdown(html)
        if (converted && converted !== plain.trim()) {
          e.preventDefault()
          view.dispatch({
            changes: { from, to, insert: converted },
            selection: { anchor: from + converted.length }
          })
          return true
        }
      }

      return false
    },

    dragover(e) {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
      }
      return false
    },

    drop(e, view) {
      const files = e.dataTransfer?.files
      if (!files || files.length === 0) return false
      const images = [...files].filter((f) => f.type.startsWith('image/'))
      if (images.length === 0) return false

      e.preventDefault()
      const dropPos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head
      void (async () => {
        let cursor = dropPos
        for (const imgFile of images) {
          const buf = new Uint8Array(await imgFile.arrayBuffer())
          if (!view.dom.isConnected) return
          const rel = await host.saveAsset(buf, imgFile.name || `image-${Date.now()}.png`)
          if (!rel) {
            host.notify('Save the Markdown file first to drop images.', 'warn')
            return
          }
          if (!view.dom.isConnected) return
          cursor = Math.max(0, Math.min(cursor, view.state.doc.length))
          const alt = imgFile.name.replace(/\.[^.]+$/, '')
          const snippet = `![${alt}](${rel})\n`
          view.dispatch({
            changes: { from: cursor, to: cursor, insert: snippet },
            selection: { anchor: cursor + snippet.length }
          })
          cursor += snippet.length
        }
        if (view.dom.isConnected) view.focus()
      })()
      return true
    }
  })
}

// ---------------------------------------------------------------------------
// Heading & Code-Fence Fold Service
// ---------------------------------------------------------------------------

export const markdownFoldService: Extension = foldService.of((state, lineStart, lineEnd) => {
  const doc = state.doc
  const line = doc.lineAt(lineStart)
  const text = line.text

  // 1. ATX Heading fold: fold through end of section before next heading of <= level
  const atx = /^\s{0,3}(#{1,6})\s+\S/.exec(text)
  if (atx) {
    const level = atx[1].length
    let endLine = doc.lines
    let fence: '`' | '~' | null = null
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text
      const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(t)
      if (fm) {
        const ch = fm[1][0] as '`' | '~'
        fence = fence === ch ? null : fence ?? ch
        continue
      }
      if (fence) continue
      const nextAtx = /^\s{0,3}(#{1,6})\s+\S/.exec(t)
      if (nextAtx && nextAtx[1].length <= level) {
        endLine = ln - 1
        break
      }
    }
    while (endLine > line.number && doc.line(endLine).text.trim() === '') endLine--
    if (endLine > line.number) {
      return { from: lineEnd, to: doc.line(endLine).to }
    }
    return null
  }

  // 2. Fenced code block fold
  const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/.exec(text)
  if (fenceOpen) {
    const ch = fenceOpen[1][0]
    const len = fenceOpen[1].length
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text.trim()
      if (t.startsWith(ch.repeat(len)) && new RegExp(`^${ch}{${len},}$`).test(t)) {
        if (ln > line.number) return { from: lineEnd, to: doc.line(ln).to }
        break
      }
    }
  }

  return null
})

// ---------------------------------------------------------------------------
// CJK-Aware Word Count, Char Count & Reading Time
// ---------------------------------------------------------------------------

export interface DocStats {
  words: number
  chars: number
  cjkChars: number
  readingMinutes: number
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g

export function computeTextStats(text: string): DocStats {
  if (!text) return { words: 0, chars: 0, cjkChars: 0, readingMinutes: 0 }
  const cjkMatches = text.match(CJK_RE)
  const cjkChars = cjkMatches ? cjkMatches.length : 0
  const latinMatches = text.match(LATIN_WORD_RE)
  const latinWords = latinMatches ? latinMatches.length : 0
  const words = cjkChars + latinWords
  const chars = text.replace(/\r?\n/g, '').length
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(cjkChars / 350 + latinWords / 220))
  return { words, chars, cjkChars, readingMinutes }
}

export function computeDocStats(doc: Text): DocStats {
  const fm = detectFrontmatter(doc)
  const body = fm ? doc.sliceString(fm.to) : doc.toString()
  return computeTextStats(body)
}

// ---------------------------------------------------------------------------
// Combined Smart Editing Extension
// ---------------------------------------------------------------------------

export function smartEditExtension(host: SmartEditHost): Extension {
  const bindings: KeyBinding[] = [
    { key: 'Enter', run: smartEnterCommand },
    { key: 'Tab', run: smartTabCommand },
    { key: 'Shift-Tab', run: smartShiftTabCommand },
    { key: 'Alt-c', run: toggleTaskCommand },
    { key: 'Mod-b', run: (v) => toggleInlineWrap(v, '**') },
    { key: 'Mod-i', run: (v) => toggleInlineWrap(v, '*') },
    { key: 'Mod-Shift-x', run: (v) => toggleInlineWrap(v, '~~') },
    { key: 'Mod-Shift-h', run: (v) => toggleInlineWrap(v, '==') },
    { key: 'Mod-Shift-c', run: (v) => toggleInlineWrap(v, '`') },
    { key: 'Mod-k', run: (v) => wrapLink(v) },
    { key: 'Mod-1', run: (v) => setHeadingLevel(v, 1) },
    { key: 'Mod-2', run: (v) => setHeadingLevel(v, 2) },
    { key: 'Mod-3', run: (v) => setHeadingLevel(v, 3) },
    { key: 'Mod-4', run: (v) => setHeadingLevel(v, 4) },
    { key: 'Mod-0', run: (v) => setHeadingLevel(v, 0) },
    { key: 'Alt-Shift-f', run: formatTableAtCursor }
  ]

  return [
    keymap.of(bindings),
    autoPairSelectionHandler,
    smartPasteAndDropExtension(host),
    markdownFoldService
  ]
}
