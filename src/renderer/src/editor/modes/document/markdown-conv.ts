// Rich Document AST -> Clean GitHub-Flavored Markdown (GFM) converter.
// Used synchronously for `getSelectionRange()` (Ctrl+L / Claude IDE Bridge)
// and asynchronously for `Export Markdown (.md)…` (saving embedded data-URL
// images via `ctx.saveAsset` into `markdownAssetDir`).

import { parseDataUrl, type DocJson } from './model.ts'

export interface MarkdownConvertOptions {
  /** When false (default), `trackDeletion` text is omitted cleanly. */
  includeDeletions?: boolean
}

export interface AsyncMarkdownConvertOptions extends MarkdownConvertOptions {
  /** Resolves an image `src` (e.g. saving a `data:image/...` asset to disk). */
  resolveImage?: (src: string, index: number, alt: string) => Promise<string> | string
}

function escapeMdInline(text: string, inTable: boolean): string {
  let out = text
  if (inTable) {
    out = out.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
  }
  return out
}

function wrapInlineMark(inner: string, open: string, close = open): string {
  if (!inner) return ''
  // Keep leading/trailing whitespace outside emphasis markers so GFM parses them reliably
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
  if (!m || !m[2]) return inner
  return `${m[1]}${open}${m[2]}${close}${m[3]}`
}

function renderInlineNodes(
  nodes: DocJson[] | undefined,
  opts: MarkdownConvertOptions,
  imageResolver: (src: string, alt: string) => string,
  inTable = false
): string {
  if (!nodes || nodes.length === 0) return ''
  const parts: string[] = []

  for (const n of nodes) {
    if (n.type === 'hardBreak') {
      parts.push(inTable ? '<br>' : '  \n')
      continue
    }
    if (n.type === 'image') {
      const alt = String(n.attrs?.alt ?? '').replace(/[\[\]\r\n]/g, '')
      const rawSrc = String(n.attrs?.src ?? '')
      const target = imageResolver(rawSrc, alt)
      parts.push(`![${alt}](${target})`)
      continue
    }
    if (n.type !== 'text') {
      if (n.content) {
        parts.push(renderInlineNodes(n.content, opts, imageResolver, inTable))
      }
      continue
    }

    const rawText = n.text ?? ''
    if (!rawText) continue
    const marks = n.marks ?? []
    const isDeleted = marks.some((m) => m.type === 'trackDeletion')
    if (isDeleted && !opts.includeDeletions) {
      continue
    }

    const isCode = marks.some((m) => m.type === 'code')
    let chunk: string
    if (isCode) {
      const safe = inTable ? rawText.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ') : rawText
      const tick = safe.includes('`') ? '`` ' : '`'
      const closeTick = safe.includes('`') ? ' ``' : '`'
      chunk = `${tick}${safe}${closeTick}`
    } else {
      chunk = escapeMdInline(rawText, inTable)
      if (marks.some((m) => m.type === 'subscript')) {
        chunk = wrapInlineMark(chunk, '<sub>', '</sub>')
      }
      if (marks.some((m) => m.type === 'superscript')) {
        chunk = wrapInlineMark(chunk, '<sup>', '</sup>')
      }
      if (marks.some((m) => m.type === 'bold')) {
        chunk = wrapInlineMark(chunk, '**')
      }
      if (marks.some((m) => m.type === 'italic')) {
        chunk = wrapInlineMark(chunk, '*')
      }
      if (marks.some((m) => m.type === 'strike') || (isDeleted && opts.includeDeletions)) {
        chunk = wrapInlineMark(chunk, '~~')
      }
    }

    const linkMark = marks.find((m) => m.type === 'link' && m.attrs?.href)
    if (linkMark) {
      const href = String(linkMark.attrs?.href ?? '').trim()
      const title = linkMark.attrs?.title ? ` "${String(linkMark.attrs.title).replace(/"/g, '\\"')}"` : ''
      chunk = `[${chunk}](${href}${title})`
    }

    parts.push(chunk)
  }

  return parts.join('')
}

function renderCellContent(
  cell: DocJson,
  opts: MarkdownConvertOptions,
  imageResolver: (src: string, alt: string) => string
): string {
  const blocks = cell.content ?? []
  const segs: string[] = []
  for (const b of blocks) {
    if (b.type === 'paragraph' || b.type === 'heading') {
      const line = renderInlineNodes(b.content, opts, imageResolver, true).trim()
      if (line) segs.push(line)
    } else if (b.type === 'bulletList' || b.type === 'orderedList' || b.type === 'taskList') {
      const items = (b.content ?? []).map((li, idx) => {
        const prefix =
          b.type === 'orderedList'
            ? `${(Number(b.attrs?.start) || 1) + idx}. `
            : b.type === 'taskList'
              ? li.attrs?.checked
                ? '[x] '
                : '[ ] '
              : '• '
        const txt = (li.content ?? [])
          .map((p) => renderInlineNodes(p.content, opts, imageResolver, true).trim())
          .filter(Boolean)
          .join(' ')
        return `${prefix}${txt}`
      })
      if (items.length) segs.push(items.join('<br>'))
    } else {
      const txt = renderInlineNodes(b.content, opts, imageResolver, true).trim()
      if (txt) segs.push(txt)
    }
  }
  return segs.join('<br>').trim()
}

function renderTableGfm(
  table: DocJson,
  opts: MarkdownConvertOptions,
  imageResolver: (src: string, alt: string) => string
): string {
  const rows = table.content ?? []
  if (rows.length === 0) return ''

  // Expand colspan & rowspan into a clean rectangular grid for GFM
  const grid: string[][] = []
  const occupied: boolean[][] = []

  for (let r = 0; r < rows.length; r++) {
    if (!grid[r]) grid[r] = []
    if (!occupied[r]) occupied[r] = []
    let c = 0
    for (const cell of rows[r].content ?? []) {
      while (occupied[r][c]) c++
      const colspan = Math.max(1, Number(cell.attrs?.colspan) || 1)
      const rowspan = Math.max(1, Number(cell.attrs?.rowspan) || 1)
      const text = renderCellContent(cell, opts, imageResolver)
      for (let dr = 0; dr < rowspan; dr++) {
        const tr = r + dr
        if (!grid[tr]) grid[tr] = []
        if (!occupied[tr]) occupied[tr] = []
        for (let dc = 0; dc < colspan; dc++) {
          const tc = c + dc
          occupied[tr][tc] = true
          grid[tr][tc] = dr === 0 && dc === 0 ? text : ''
        }
      }
      c += colspan
    }
  }

  const colCount = Math.max(1, ...grid.map((r) => r.length))
  if (grid.length === 0) return ''

  for (const r of grid) {
    while (r.length < colCount) r.push('')
  }

  // Detect column alignments from first row paragraphs if available
  const alignments: Array<'left' | 'center' | 'right' | null> = new Array(colCount).fill(null)
  const firstRowCells = rows[0]?.content ?? []
  for (let i = 0; i < Math.min(colCount, firstRowCells.length); i++) {
    const firstBlock = firstRowCells[i]?.content?.[0]
    const align = firstBlock?.attrs?.textAlign
    if (align === 'center' || align === 'right' || align === 'left') {
      alignments[i] = align
    }
  }

  const formatRow = (cells: string[]): string => `| ${cells.map((v) => v || ' ').join(' | ')} |`
  const sepCells = alignments.map((a) =>
    a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'
  )

  const outLines = [formatRow(grid[0]), `| ${sepCells.join(' | ')} |`]
  for (let r = 1; r < grid.length; r++) {
    outLines.push(formatRow(grid[r]))
  }
  return outLines.join('\n')
}

function renderListBlocks(
  list: DocJson,
  depth: number,
  opts: MarkdownConvertOptions,
  imageResolver: (src: string, alt: string) => string
): string {
  const indent = '  '.repeat(depth)
  const items = list.content ?? []
  const lines: string[] = []
  const start = Number(list.attrs?.start) || 1

  items.forEach((item, idx) => {
    const marker =
      list.type === 'orderedList'
        ? `${start + idx}. `
        : list.type === 'taskList'
          ? item.attrs?.checked
            ? '- [x] '
            : '- [ ] '
          : '- '

    const children = item.content ?? []
    let firstWritten = false
    for (const child of children) {
      if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
        if (!firstWritten) {
          lines.push(`${indent}${marker.trimEnd()}`)
          firstWritten = true
        }
        lines.push(renderListBlocks(child, depth + 1, opts, imageResolver))
      } else {
        const rendered = renderBlock(child, opts, imageResolver)
        if (!firstWritten) {
          const split = rendered.split('\n')
          lines.push(`${indent}${marker}${split[0] ?? ''}`)
          for (let s = 1; s < split.length; s++) {
            lines.push(`${indent}  ${split[s]}`)
          }
          firstWritten = true
        } else if (rendered) {
          for (const sub of rendered.split('\n')) {
            lines.push(`${indent}  ${sub}`)
          }
        }
      }
    }
    if (!firstWritten) {
      lines.push(`${indent}${marker.trimEnd()}`)
    }
  })

  return lines.join('\n')
}

function renderBlock(
  block: DocJson,
  opts: MarkdownConvertOptions,
  imageResolver: (src: string, alt: string) => string
): string {
  switch (block.type) {
    case 'heading': {
      const level = Math.max(1, Math.min(6, Number(block.attrs?.level) || 1))
      const text = renderInlineNodes(block.content, opts, imageResolver).trim()
      return `${'#'.repeat(level)} ${text}`
    }
    case 'paragraph': {
      const text = renderInlineNodes(block.content, opts, imageResolver)
      if (block.attrs?.role === 'title' && text.trim()) {
        return `# ${text.trim()}`
      }
      if (block.attrs?.role === 'subtitle' && text.trim()) {
        return `*${text.trim()}*`
      }
      return text
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return renderListBlocks(block, 0, opts, imageResolver)
    case 'blockquote': {
      const inner = (block.content ?? [])
        .map((c) => renderBlock(c, opts, imageResolver))
        .join('\n\n')
      return inner
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n')
    }
    case 'callout': {
      const kindRaw = String(block.attrs?.kind ?? 'info').toLowerCase()
      const alertTag =
        kindRaw === 'tip'
          ? 'TIP'
          : kindRaw === 'warning'
            ? 'WARNING'
            : kindRaw === 'caution'
              ? 'CAUTION'
              : 'NOTE'
      const inner = (block.content ?? [])
        .map((c) => renderBlock(c, opts, imageResolver))
        .join('\n\n')
      const bodyLines = inner
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n')
      return `> [!${alertTag}]\n${bodyLines}`
    }
    case 'codeBlock': {
      const lang = String(block.attrs?.language ?? '').trim()
      const code = (block.content ?? []).map((c) => c.text ?? '').join('')
      const fence = code.includes('```') ? '~~~~' : '```'
      return `${fence}${lang}\n${code}\n${fence}`
    }
    case 'horizontalRule':
    case 'pageBreak':
      return '---'
    case 'image': {
      const alt = String(block.attrs?.alt ?? '').replace(/[\[\]\r\n]/g, '')
      const rawSrc = String(block.attrs?.src ?? '')
      const target = imageResolver(rawSrc, alt)
      return `![${alt}](${target})`
    }
    case 'table':
      return renderTableGfm(block, opts, imageResolver)
    default: {
      if (block.content) {
        return block.content.map((c) => renderBlock(c, opts, imageResolver)).join('\n\n')
      }
      return block.text ?? ''
    }
  }
}

export function richDocToMarkdownSync(doc: DocJson, opts: MarkdownConvertOptions = {}): string {
  let imgCounter = 0
  const imageResolver = (src: string, _alt: string): string => {
    imgCounter++
    const parsed = parseDataUrl(src)
    if (parsed) return `image-${imgCounter}.${parsed.ext}`
    return src
  }

  const blocks = doc.type === 'doc' ? (doc.content ?? []) : [doc]
  const out: string[] = []
  for (const b of blocks) {
    const rendered = renderBlock(b, opts, imageResolver)
    if (rendered !== '' || b.type === 'horizontalRule' || b.type === 'pageBreak') {
      out.push(rendered)
    }
  }
  return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

export async function richDocToMarkdown(
  doc: DocJson,
  opts: AsyncMarkdownConvertOptions = {}
): Promise<string> {
  // First collect all distinct image sources in document order so we can resolve them asynchronously
  const sources: Array<{ src: string; alt: string }> = []
  const collect = (n: DocJson): void => {
    if (n.type === 'image' && n.attrs?.src) {
      sources.push({ src: String(n.attrs.src), alt: String(n.attrs.alt ?? '') })
    }
    if (n.content) {
      for (const c of n.content) collect(c)
    }
  }
  collect(doc)

  const resolvedMap = new Map<string, string>()
  if (opts.resolveImage) {
    let idx = 0
    for (const item of sources) {
      if (resolvedMap.has(item.src)) continue
      idx++
      const target = await opts.resolveImage(item.src, idx, item.alt)
      resolvedMap.set(item.src, target)
    }
  }

  let fallbackCounter = 0
  const syncResolver = (src: string): string => {
    const hit = resolvedMap.get(src)
    if (hit !== undefined) return hit
    fallbackCounter++
    const parsed = parseDataUrl(src)
    if (parsed) return `image-${fallbackCounter}.${parsed.ext}`
    return src
  }

  const blocks = doc.type === 'doc' ? (doc.content ?? []) : [doc]
  const out: string[] = []
  for (const b of blocks) {
    const rendered = renderBlock(b, opts, syncResolver)
    if (rendered !== '' || b.type === 'horizontalRule' || b.type === 'pageBreak') {
      out.push(rendered)
    }
  }
  return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}
