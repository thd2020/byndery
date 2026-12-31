import { EditorView } from '@codemirror/view'
import { t } from '../../../../../shared/i18n/index.ts'
import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import { commitSurgicalRange } from './table-widget'

export interface OutlineHeading {
  level: number
  text: string
  slug: string
  line: number // 1-based
  from: number
}

/** Strips inline Markdown syntax so outline titles and TOC labels stay clean. */
export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~|==)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trim()
}

/** GitHub-compatible heading slug (supports Unicode / CJK letters and numbers). */
export function slugifyHeading(title: string, seen?: Map<string, number>): string {
  const base = title
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section'

  if (!seen) return base
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

/** Extracts ATX and Setext headings while skipping frontmatter and fenced code blocks. */
export function extractHeadings(text: string): OutlineHeading[] {
  const lines = text.split('\n')
  const headings: OutlineHeading[] = []
  const seenSlugs = new Map<string, number>()

  let offset = 0
  let i = 0

  // Skip YAML (---) or TOML (+++) frontmatter at top of file.
  if (lines.length >= 3) {
    const first = lines[0].trim()
    if (first === '---' || first === '+++') {
      let fmEnd = -1
      for (let j = 1; j < Math.min(lines.length, 200); j++) {
        const t = lines[j].trim()
        if ((first === '---' && (t === '---' || t === '...')) || (first === '+++' && t === '+++')) {
          fmEnd = j
          break
        }
      }
      if (fmEnd > 0) {
        for (let j = 0; j <= fmEnd; j++) offset += lines[j].length + 1
        i = fmEnd + 1
      }
    }
  }

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (; i < lines.length; i++) {
    const lineText = lines[i]
    const lineStart = offset
    offset += lineText.length + 1

    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(lineText)
    if (fenceMatch) {
      const ch = fenceMatch[1][0] as '`' | '~'
      const len = fenceMatch[1].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
        continue
      } else if (fenceChar === ch && len >= fenceLen && /^\s*$/.test(lineText.slice(fenceMatch[0].length))) {
        fenceChar = null
        fenceLen = 0
        continue
      }
    }
    if (fenceChar) continue

    // ATX Heading
    const atx = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/.exec(lineText)
    if (atx && (atx[2] ?? '').trim().length > 0) {
      const level = atx[1].length
      const clean = stripInlineMarkdown(atx[2] ?? '')
      if (clean) {
        headings.push({
          level,
          text: clean,
          slug: slugifyHeading(clean, seenSlugs),
          line: i + 1,
          from: lineStart
        })
      }
      continue
    }

    // Setext Heading (H1 `===` or H2 `---`) — skip 4-space / tab indented code blocks
    if (
      i + 1 < lines.length &&
      lineText.trim().length > 0 &&
      !/^(?: {4}|\t)/.test(lineText) &&
      !/^\s{0,3}(?:>|[-*+] |\d+\. |\|)/.test(lineText)
    ) {
      const nextLine = lines[i + 1]
      const setext = /^\s{0,3}(=+|-+)\s*$/.exec(nextLine)
      if (setext) {
        const level = setext[1][0] === '=' ? 1 : 2
        const clean = stripInlineMarkdown(lineText)
        if (clean) {
          headings.push({
            level,
            text: clean,
            slug: slugifyHeading(clean, seenSlugs),
            line: i + 1,
            from: lineStart
          })
        }
        offset += nextLine.length + 1
        i++
      }
    }
  }

  return headings
}

/** Generates a nested Markdown list TOC from the document's headings. */
export function generateTocMarkdown(docText: string): string {
  const headings = extractHeadings(docText)
  if (headings.length === 0) return ''
  const minLevel = Math.min(...headings.map((hItem) => hItem.level))
  return headings
    .map((item) => {
      const indent = '  '.repeat(Math.max(0, item.level - minLevel))
      return `${indent}- [${item.text}](#${item.slug})`
    })
    .join('\n')
}

/**
 * Updates `<!-- toc --> ... <!-- /toc -->` in place if present, replaces `[TOC]`,
 * or (when `insertIfMissing` is true) inserts a new TOC block at the cursor.
 */
export function updateTocInView(view: EditorView, insertIfMissing = true): boolean {
  const docText = view.state.doc.toString()
  const tocBody = generateTocMarkdown(docText)
  const block = tocBody ? `<!-- toc -->\n\n${tocBody}\n\n<!-- /toc -->` : `<!-- toc -->\n<!-- /toc -->`

  // Scan lines skipping frontmatter and fenced code blocks so TOC markers inside code fences are ignored.
  const lines = docText.split('\n')
  let offset = 0
  let i = 0
  if (lines.length >= 3) {
    const first = lines[0].trim()
    if (first === '---' || first === '+++') {
      let fmEnd = -1
      for (let j = 1; j < Math.min(lines.length, 200); j++) {
        const t = lines[j].trim()
        if ((first === '---' && (t === '---' || t === '...')) || (first === '+++' && t === '+++')) {
          fmEnd = j
          break
        }
      }
      if (fmEnd > 0) {
        for (let j = 0; j <= fmEnd; j++) offset += lines[j].length + 1
        i = fmEnd + 1
      }
    }
  }

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let openTocFrom = -1
  let pairedRange: [number, number] | null = null
  let markerRange: [number, number] | null = null

  for (; i < lines.length; i++) {
    const lineText = lines[i]
    const lineStart = offset
    offset += lineText.length + 1

    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(lineText)
    if (fenceMatch) {
      const ch = fenceMatch[1][0] as '`' | '~'
      const len = fenceMatch[1].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
        continue
      } else if (fenceChar === ch && len >= fenceLen && /^\s*$/.test(lineText.slice(fenceMatch[0].length))) {
        fenceChar = null
        fenceLen = 0
        continue
      }
    }
    if (fenceChar) continue

    if (!pairedRange) {
      if (openTocFrom < 0) {
        const openM = /<!--\s*toc\s*-->/i.exec(lineText)
        if (openM) {
          const openStart = lineStart + openM.index
          const afterOpen = lineText.slice(openM.index + openM[0].length)
          const sameLineClose = /<!--\s*\/toc\s*-->/i.exec(afterOpen)
          if (sameLineClose) {
            pairedRange = [
              openStart,
              openStart + openM[0].length + sameLineClose.index + sameLineClose[0].length
            ]
          } else {
            openTocFrom = openStart
          }
          continue
        }
      } else {
        const closeM = /<!--\s*\/toc\s*-->/i.exec(lineText)
        if (closeM) {
          pairedRange = [openTocFrom, lineStart + closeM.index + closeM[0].length]
          openTocFrom = -1
        }
        continue
      }
    }

    if (!markerRange && openTocFrom < 0 && /^[ \t]*\[TOC\][ \t]*$/i.test(lineText)) {
      markerRange = [lineStart, lineStart + lineText.length]
    }
  }

  if (pairedRange) {
    return commitSurgicalRange(view, pairedRange[0], pairedRange[1], block)
  }
  if (markerRange) {
    return commitSurgicalRange(view, markerRange[0], markerRange[1], block)
  }

  if (!insertIfMissing) return false
  const pos = view.state.selection.main.head
  const line = view.state.doc.lineAt(pos)
  const prefix = line.text.trim().length > 0 ? '\n\n' : ''
  view.dispatch({
    changes: { from: pos, to: pos, insert: `${prefix}${block}\n` },
    selection: { anchor: pos + prefix.length + block.length + 1 }
  })
  return true
}

// ---------------------------------------------------------------------------
// Collapsible Document Outline Right Rail with Live Scroll-Spy
// ---------------------------------------------------------------------------

export interface OutlinePanelOptions {
  onJump: (line: number) => void
  onUpdateToc: () => void
  onClose: () => void
}

export class OutlinePanel {
  readonly el: HTMLElement
  private titleEl: HTMLElement
  private tocBtn: HTMLButtonElement
  private closeBtn: HTMLButtonElement
  private listEl: HTMLElement
  private countEl: HTMLElement
  private filterInput: HTMLInputElement
  private headings: OutlineHeading[] = []
  private activeLine = -1
  private rowEls = new Map<number, HTMLButtonElement>()
  private filterQuery = ''

  constructor(private opts: OutlinePanelOptions) {
    this.el = h('aside', 'md-outline')
    this.el.setAttribute('aria-label', t('modes.markdown.outline.ariaLabel'))

    const head = h('div', 'md-outline-head')
    const titleWrap = h('div', 'md-outline-title-wrap')
    this.titleEl = h('span', 'md-outline-title', t('modes.markdown.outline.title'))
    titleWrap.append(svgIcon('outline', 'ic-xs'), this.titleEl)
    this.countEl = h('span', 'md-outline-count', '0')
    titleWrap.append(this.countEl)

    const actions = h('div', 'md-outline-actions')
    this.tocBtn = h('button', 'md-icon-btn')
    this.tocBtn.type = 'button'
    this.tocBtn.title = t('modes.markdown.outline.updateTocTip')
    this.tocBtn.append(svgIcon('list', 'ic-xs'))
    this.tocBtn.addEventListener('click', () => this.opts.onUpdateToc())

    this.closeBtn = h('button', 'md-icon-btn')
    this.closeBtn.type = 'button'
    this.closeBtn.title = t('modes.markdown.outline.hideTip')
    this.closeBtn.append(svgIcon('close', 'ic-xs'))
    this.closeBtn.addEventListener('click', () => this.opts.onClose())

    actions.append(this.tocBtn, this.closeBtn)
    head.append(titleWrap, actions)

    const searchWrap = h('div', 'md-outline-search')
    this.filterInput = h('input', 'md-outline-filter')
    this.filterInput.setAttribute('data-own-keys', '1')
    this.filterInput.type = 'search'
    this.filterInput.placeholder = t('modes.markdown.outline.filterPlaceholder')
    this.filterInput.addEventListener('input', () => {
      this.filterQuery = this.filterInput.value.trim().toLowerCase()
      this.renderList()
    })
    searchWrap.append(svgIcon('search', 'ic-xs'), this.filterInput)

    this.listEl = h('div', 'md-outline-list')
    this.listEl.setAttribute('role', 'navigation')

    this.el.append(head, searchWrap, this.listEl)
  }

  refreshLocale(): void {
    this.el.setAttribute('aria-label', t('modes.markdown.outline.ariaLabel'))
    this.titleEl.textContent = t('modes.markdown.outline.title')
    this.tocBtn.title = t('modes.markdown.outline.updateTocTip')
    this.closeBtn.title = t('modes.markdown.outline.hideTip')
    this.filterInput.placeholder = t('modes.markdown.outline.filterPlaceholder')
    this.renderList()
  }

  updateDocument(text: string): void {
    this.headings = extractHeadings(text)
    this.countEl.textContent = String(this.headings.length)
    this.renderList()
  }

  setActiveLine(topVisibleLine: number): void {
    let active = -1
    for (const item of this.headings) {
      if (item.line <= topVisibleLine + 1) active = item.line
      else break
    }
    if (active === -1 && this.headings.length > 0) active = this.headings[0].line
    if (active === this.activeLine) return

    const prev = this.rowEls.get(this.activeLine)
    if (prev) prev.classList.remove('is-active')
    this.activeLine = active
    const cur = this.rowEls.get(active)
    if (cur) {
      cur.classList.add('is-active')
      cur.scrollIntoView({ block: 'nearest' })
    }
  }

  private renderList(): void {
    this.listEl.textContent = ''
    this.rowEls.clear()

    const visible = this.filterQuery
      ? this.headings.filter((item) => item.text.toLowerCase().includes(this.filterQuery))
      : this.headings

    if (visible.length === 0) {
      this.listEl.append(
        h(
          'div',
          'md-outline-empty',
          this.headings.length === 0 ? t('modes.markdown.outline.empty') : t('modes.markdown.outline.noMatch')
        )
      )
      return
    }

    const minLevel = Math.min(...visible.map((v) => v.level))
    for (const item of visible) {
      const btn = h('button', `md-outline-item md-outline-l${item.level}`)
      btn.type = 'button'
      btn.style.setProperty('--indent', String(Math.max(0, item.level - minLevel)))
      if (item.line === this.activeLine) btn.classList.add('is-active')
      btn.title = t('modes.markdown.outline.headingTip', { line: String(item.line), text: item.text })

      const badge = h('span', 'md-outline-lvl', `H${item.level}`)
      const label = h('span', 'md-outline-text', item.text)
      btn.append(badge, label)

      btn.addEventListener('click', () => {
        this.opts.onJump(item.line)
      })
      this.rowEls.set(item.line, btn)
      this.listEl.append(btn)
    }
  }

  dispose(): void {
    this.el.remove()
  }
}
