import { dirname, isWindowsPath, join } from '../../../../../shared/paths'
import { h } from '../../../bridge'
import { slugifyHeading, stripInlineMarkdown } from './outline'
import {
  findInlineMathSpans,
  loadDomPurify,
  renderKatexHtml,
  renderMermaidSvg,
  resolveImageUrl
} from './rich-blocks'

type MarkedModule = typeof import('marked')
let markedPromise: Promise<MarkedModule> | null = null
function loadMarked(): Promise<MarkedModule> {
  if (!markedPromise) markedPromise = import('marked')
  return markedPromise
}

export interface RenderDocOptions {
  docPath: string
  dark: boolean
  proseFontCss: string
  proseSizePx: number
  proseLineHeight: number
  maxWidthCss: string
  alwaysDarkCode: boolean
  forExport?: boolean
  onWarning?: (message: string) => void
}

interface FrontmatterSplit {
  body: string
  startLine: number // 1-based line number where `body` begins in original doc
  rawFrontmatter: string | null
}

function splitFrontmatterText(raw: string): FrontmatterSplit {
  const lines = raw.split('\n')
  if (lines.length < 3) return { body: raw, startLine: 1, rawFrontmatter: null }
  const first = lines[0].trim()
  if (first !== '---' && first !== '+++') return { body: raw, startLine: 1, rawFrontmatter: null }
  const maxScan = Math.min(lines.length, 200)
  for (let i = 1; i < maxScan; i++) {
    const t = lines[i].trim()
    if ((first === '---' && (t === '---' || t === '...')) || (first === '+++' && t === '+++')) {
      return {
        body: lines.slice(i + 1).join('\n'),
        startLine: i + 2,
        rawFrontmatter: lines.slice(1, i).join('\n')
      }
    }
  }
  return { body: raw, startLine: 1, rawFrontmatter: null }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Extracts math blocks (`$$...$$`, ```` ```math ````) and currency-safe inline `$...$`
 * into unique placeholders BEFORE Marked parses the Markdown so LaTeX backslashes
 * and underscores are never mangled.
 */
function extractMathPlaceholders(body: string): {
  text: string
  mathItems: Array<{ id: string; tex: string; display: boolean }>
} {
  const mathItems: Array<{ id: string; tex: string; display: boolean }> = []
  const lines = body.split('\n')
  const outLines: string[] = []

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let inMathFence = false
  let mathBuf: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fm = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fm) {
      const ch = fm[1][0] as '`' | '~'
      const len = fm[1].length
      const info = fm[2].trim().split(/\s+/)[0]?.toLowerCase() ?? ''
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
        if (info === 'math' || info === 'latex' || info === 'tex') {
          inMathFence = true
          mathBuf = []
          continue
        }
        outLines.push(line)
        continue
      } else if (fenceChar === ch && len >= fenceLen && /^\s*$/.test(fm[2])) {
        fenceChar = null
        fenceLen = 0
        if (inMathFence) {
          const id = `BYNDERYMATHBLK${mathItems.length}END`
          mathItems.push({ id, tex: mathBuf.join('\n').trim(), display: true })
          outLines.push(`\n${id}\n`)
          inMathFence = false
          mathBuf = []
          continue
        }
        outLines.push(line)
        continue
      }
    }

    if (inMathFence) {
      mathBuf.push(line)
      continue
    }
    if (fenceChar) {
      outLines.push(line)
      continue
    }

    const trimmed = line.trim()
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        const id = `BYNDERYMATHBLK${mathItems.length}END`
        mathItems.push({ id, tex: trimmed.slice(2, -2).trim(), display: true })
        outLines.push(id)
        continue
      }
      if (trimmed === '$$') {
        let close = -1
        for (let j = i + 1; j < Math.min(lines.length, i + 120); j++) {
          if (lines[j].trim() === '$$') {
            close = j
            break
          }
        }
        if (close > i) {
          const id = `BYNDERYMATHBLK${mathItems.length}END`
          mathItems.push({ id, tex: lines.slice(i + 1, close).join('\n').trim(), display: true })
          outLines.push(id)
          // Preserve line count for accurate source-line anchors!
          for (let k = i + 1; k <= close; k++) outLines.push('')
          i = close
          continue
        }
      }
    }

    // Inline math $...$ outside backticks
    if (line.includes('$')) {
      const codeExcl: Array<[number, number]> = []
      const codeRe = /`+[^`]+`+/g
      let cm: RegExpExecArray | null
      while ((cm = codeRe.exec(line)) !== null) codeExcl.push([cm.index, cm.index + cm[0].length])
      const spans = findInlineMathSpans(line, codeExcl)
      if (spans.length > 0) {
        let rebuilt = ''
        let pos = 0
        for (const s of spans) {
          rebuilt += line.slice(pos, s.from)
          const id = `BYNDERYMATHINL${mathItems.length}END`
          mathItems.push({ id, tex: s.tex, display: false })
          rebuilt += id
          pos = s.to
        }
        rebuilt += line.slice(pos)
        outLines.push(rebuilt)
        continue
      }
    }

    outLines.push(line)
  }

  return { text: outLines.join('\n'), mathItems }
}

const PREVIEW_ALLOWED_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|byndery-file):|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);|blob:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

const PREVIEW_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  ADD_ATTR: ['data-source-line', 'open', 'role', 'aria-checked'],
  FORBID_TAGS: [
    'script',
    'iframe',
    'object',
    'embed',
    'form',
    'style',
    'foreignObject',
    'input',
    'button',
    'textarea',
    'select',
    'dialog'
  ],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
  ALLOWED_URI_REGEXP: PREVIEW_ALLOWED_URI_REGEXP
}

/** Transforms `==highlight==`, `~sub~`, `^sup^`, tables, callouts, and footnotes in non-code HTML DOM. */
function postProcessPreviewDom(
  container: HTMLElement,
  docPath: string,
  footnotes: Map<string, string>,
  forExport: boolean
): void {
  // 1. Rewrite relative images
  for (const img of container.querySelectorAll<HTMLImageElement>('img')) {
    const rawSrc = img.getAttribute('src') ?? ''
    if (rawSrc && !forExport) {
      img.src = resolveImageUrl(rawSrc, docPath)
    }
    img.loading = 'lazy'
  }

  // 1b. Wrap tables in horizontal-scroll containers so wide tables never clip in narrow panes
  for (const tbl of [...container.querySelectorAll('table')]) {
    if (tbl.parentElement?.classList.contains('md-pv-table-wrap')) continue
    const wrap = document.createElement('div')
    wrap.className = 'md-pv-table-wrap'
    const srcLine = tbl.getAttribute('data-source-line')
    if (srcLine) {
      wrap.setAttribute('data-source-line', srcLine)
      tbl.removeAttribute('data-source-line')
    }
    tbl.parentNode?.insertBefore(wrap, tbl)
    wrap.append(tbl)
  }

  // 2. Transform GitHub Alerts / Obsidian Callouts inside blockquotes
  for (const bq of [...container.querySelectorAll('blockquote')]) {
    const firstP = bq.firstElementChild
    if (!firstP || firstP.tagName !== 'P') continue
    const firstHtml = firstP.innerHTML
    const m = /^\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+([^<\n]*))?(?:<br\s*\/?>|\n)?([\s\S]*)$/i.exec(firstHtml.trim())
    if (!m) continue
    const rawType = m[1]
    const foldChar = m[2] ?? ''
    const customTitle = (m[3] ?? '').trim()
    const restFirstP = (m[4] ?? '').trim()
    const kind = rawType.toLowerCase()
    const semantic =
      kind === 'tip' || kind === 'hint' || kind === 'success'
        ? 'tip'
        : kind === 'important' || kind === 'abstract' || kind === 'summary'
          ? 'important'
          : kind === 'warning' || kind === 'attention' || kind === 'question'
            ? 'warning'
            : kind === 'caution' || kind === 'danger' || kind === 'error' || kind === 'bug'
              ? 'caution'
              : kind === 'quote'
                ? 'quote'
                : 'note'
    const title = customTitle || rawType[0].toUpperCase() + rawType.slice(1).toLowerCase()
    const srcLine = bq.getAttribute('data-source-line')

    const restNodes: Node[] = []
    if (restFirstP) {
      const p = document.createElement('p')
      p.innerHTML = restFirstP
      restNodes.push(p)
    }
    for (let i = 1; i < bq.children.length; i++) restNodes.push(bq.children[i].cloneNode(true))

    if (foldChar === '+' || foldChar === '-') {
      const det = document.createElement('details')
      det.className = `md-pv-callout md-pv-callout-${semantic}`
      if (foldChar === '+') det.open = true
      if (srcLine) det.setAttribute('data-source-line', srcLine)
      const sum = document.createElement('summary')
      sum.className = 'md-pv-callout-title'
      sum.textContent = title
      const body = document.createElement('div')
      body.className = 'md-pv-callout-body'
      for (const n of restNodes) body.append(n)
      det.append(sum, body)
      bq.replaceWith(det)
    } else {
      const box = document.createElement('div')
      box.className = `md-pv-callout md-pv-callout-${semantic}`
      if (srcLine) box.setAttribute('data-source-line', srcLine)
      const head = document.createElement('div')
      head.className = 'md-pv-callout-title'
      head.textContent = title
      const body = document.createElement('div')
      body.className = 'md-pv-callout-body'
      for (const n of restNodes) body.append(n)
      box.append(head, body)
      bq.replaceWith(box)
    }
  }

  // 3. Inline ==highlight== and [^fn] references in text nodes outside code/pre
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  let cur: Node | null
  while ((cur = walker.nextNode())) {
    const parent = cur.parentElement
    if (!parent || parent.closest('code, pre, script, style')) continue
    const v = cur.nodeValue ?? ''
    if (v.includes('==') || v.includes('[^')) textNodes.push(cur as Text)
  }

  for (const tn of textNodes) {
    const raw = tn.nodeValue ?? ''
    const re = /(==([^=\n]+?)==|\[\^([^\n\]]+)\])/g
    let last = 0
    let match: RegExpExecArray | null
    const frag = document.createDocumentFragment()
    let touched = false
    while ((match = re.exec(raw)) !== null) {
      touched = true
      if (match.index > last) frag.append(document.createTextNode(raw.slice(last, match.index)))
      if (match[2] !== undefined) {
        const mark = document.createElement('mark')
        mark.className = 'md-highlight'
        mark.textContent = match[2]
        frag.append(mark)
      } else if (match[3] !== undefined) {
        const id = match[3].trim()
        const sup = document.createElement('sup')
        const a = document.createElement('a')
        a.className = 'md-pv-fn-ref'
        a.href = `#fn-${encodeURIComponent(id)}`
        a.textContent = id
        if (footnotes.has(id)) a.title = footnotes.get(id)!
        sup.append(a)
        frag.append(sup)
      }
      last = match.index + match[0].length
    }
    if (touched) {
      if (last < raw.length) frag.append(document.createTextNode(raw.slice(last)))
      tn.replaceWith(frag)
    }
  }

  // 4. Append rendered footnote list at bottom if document had footnote definitions
  if (footnotes.size > 0) {
    const sec = document.createElement('section')
    sec.className = 'md-pv-footnotes'
    const hr = document.createElement('hr')
    const ol = document.createElement('ol')
    for (const [id, text] of footnotes) {
      const li = document.createElement('li')
      li.id = `fn-${encodeURIComponent(id)}`
      const badge = document.createElement('strong')
      badge.textContent = `[^${id}] `
      li.append(badge, document.createTextNode(text))
      ol.append(li)
    }
    sec.append(hr, ol)
    container.append(sec)
  }
}

export interface RenderedMarkdownResult {
  html: string
  hasMath: boolean
  hasMermaid: boolean
}

export async function renderMarkdownDocument(
  rawText: string,
  opts: RenderDocOptions
): Promise<RenderedMarkdownResult> {
  const [{ Marked }, purify] = await Promise.all([loadMarked(), loadDomPurify()])
  const { body, startLine, rawFrontmatter } = splitFrontmatterText(rawText)

  // Extract footnote definitions (strip from body so they render cleanly at bottom)
  const footnotes = new Map<string, string>()
  const bodyLines = body.split('\n')
  const cleanedLines: string[] = []
  let inFence: string | null = null
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i]
    const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fm) inFence = inFence ? null : fm[1][0]
    if (!inFence) {
      const fn = /^\s{0,3}\[\^([^\n\]]+)\]:\s*(.*)$/.exec(line)
      if (fn) {
        const label = fn[1].trim()
        const parts = [fn[2].trim()]
        cleanedLines.push('') // keep line numbers aligned!
        while (i + 1 < bodyLines.length && /^(?: {2,}|\t)\S/.test(bodyLines[i + 1])) {
          i++
          parts.push(bodyLines[i].trim())
          cleanedLines.push('')
        }
        footnotes.set(label, parts.filter(Boolean).join(' '))
        continue
      }
    }
    cleanedLines.push(line)
  }

  const { text: mathSafeBody, mathItems } = extractMathPlaceholders(cleanedLines.join('\n'))

  const seenSlugs = new Map<string, number>()
  const md = new Marked({ gfm: true, breaks: false })
  md.use({
    renderer: {
      checkbox({ checked }: { checked: boolean }) {
        return `<span class="md-preview-check${checked ? ' is-checked' : ''}" role="checkbox" aria-checked="${checked ? 'true' : 'false'}">${checked ? '✓' : ''}</span> `
      }
    }
  })

  // Lex top-level tokens with exact source-line anchors
  const tokens = md.lexer(mathSafeBody)
  const htmlParts: string[] = []

  // Optional subtle frontmatter summary strip
  if (rawFrontmatter && rawFrontmatter.trim()) {
    const fmLines = rawFrontmatter
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes(':'))
      .slice(0, 8)
    if (fmLines.length > 0) {
      const chips = fmLines
        .map((l) => {
          const idx = l.indexOf(':')
          const k = escapeHtml(l.slice(0, idx).trim())
          const v = escapeHtml(l.slice(idx + 1).trim())
          return `<span class="md-pv-fm-item"><strong>${k}</strong>: ${v}</span>`
        })
        .join('')
      htmlParts.push(`<div class="md-pv-fm" data-source-line="1">${chips}</div>`)
    }
  }

  let curLine = startLine
  for (const tok of tokens) {
    const tokLine = curLine
    const rawTok = (tok as { raw?: string }).raw ?? ''
    const lineSpan = (rawTok.match(/\n/g) ?? []).length
    curLine += lineSpan

    if (tok.type === 'space') continue

    // Render single top-level token cleanly
    const singleList = Object.assign([tok], { links: tokens.links })
    let rendered = md.parser(singleList)

    // Inject GitHub slug id on headings
    if (tok.type === 'heading') {
      const headingText = stripInlineMarkdown((tok as { text?: string }).text ?? '')
      const slug = slugifyHeading(headingText, seenSlugs)
      rendered = rendered.replace(/^<(h[1-6])>/, `<$1 id="${escapeHtml(slug)}" data-source-line="${tokLine}">`)
    } else {
      rendered = rendered.replace(/^<([a-zA-Z0-9-]+)/, `<$1 data-source-line="${tokLine}"`)
    }
    htmlParts.push(rendered)
  }

  let combinedHtml = htmlParts.join('\n')

  // Replace Math placeholders with lazy-rendered sanitized KaTeX HTML (callback avoids `$&`/`$$` corruption)
  let hasMath = false
  if (mathItems.length > 0) {
    hasMath = true
    const renderedMath = await Promise.all(
      mathItems.map(async (item) => ({
        id: item.id,
        display: item.display,
        html: await renderKatexHtml(item.tex, item.display)
      }))
    )
    for (const m of renderedMath) {
      const wrapped = m.display
        ? `<div class="md-pv-math-block">${m.html}</div>`
        : `<span class="md-pv-math-inline">${m.html}</span>`
      combinedHtml = combinedHtml.replace(m.id, () => wrapped)
    }
  }

  // First sanitization pass before DOM post-processing
  const sanitized = purify.sanitize(combinedHtml, PREVIEW_SANITIZE_CONFIG)

  const temp = document.createElement('div')
  temp.innerHTML = sanitized

  // Lazy-render Mermaid code blocks inside preview/export!
  let hasMermaid = false
  const mermaidCodeEls = [...temp.querySelectorAll<HTMLElement>('pre > code.language-mermaid')]
  if (mermaidCodeEls.length > 0) {
    hasMermaid = true
    await Promise.all(
      mermaidCodeEls.map(async (codeEl) => {
        const pre = codeEl.parentElement
        if (!pre) return
        const code = codeEl.textContent ?? ''
        const res = await renderMermaidSvg(code, opts.dark)
        const box = document.createElement('div')
        box.className = 'md-pv-mermaid'
        const srcLine = pre.getAttribute('data-source-line')
        if (srcLine) box.setAttribute('data-source-line', srcLine)
        if (res.svg) {
          box.innerHTML = res.svg
        } else {
          const err = document.createElement('div')
          err.className = 'md-mermaid-error'
          err.textContent = res.error ?? 'Mermaid diagram error'
          box.append(err)
        }
        pre.replaceWith(box)
      })
    )
  }

  postProcessPreviewDom(temp, opts.docPath, footnotes, !!opts.forExport)

  // Final defense-in-depth sanitization pass
  const finalHtml = purify.sanitize(temp.innerHTML, PREVIEW_SANITIZE_CONFIG)

  return { html: finalHtml, hasMath, hasMermaid }
}

// ---------------------------------------------------------------------------
// Split Live Preview Pane with Bidirectional Line-Anchor Scroll Sync
// ---------------------------------------------------------------------------

export interface SplitPreviewCallbacks {
  getOptions: () => RenderDocOptions
  openFile: (path: string) => void
  openExternal: (url: string) => void
  onScrollToLine: (line: number) => void
}

export class SplitPreviewPane {
  readonly el: HTMLElement
  private contentEl: HTMLElement
  private renderSeq = 0
  private debounceTimer: number | null = null
  private syncingFromEditor = false
  private syncResetTimer: number | null = null
  private lastText = ''

  constructor(private cb: SplitPreviewCallbacks) {
    this.el = h('div', 'md-preview-scroll')
    this.contentEl = h('article', 'md-preview-article')
    this.el.append(this.contentEl)

    this.el.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).closest('a') as HTMLAnchorElement | null
      if (!a) return
      const href = a.getAttribute('href') ?? ''
      if (!href) return
      e.preventDefault()
      if (href.startsWith('#')) {
        const target = this.contentEl.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        return
      }
      if (/^(https?:|mailto:)/i.test(href) && !isWindowsPath(href)) {
        this.cb.openExternal(href)
        return
      }
      const docPath = this.cb.getOptions().docPath
      const [filePart] = href.split('#')
      if (!filePart) return
      const resolved =
        isWindowsPath(filePart) || filePart.startsWith('/')
          ? filePart
          : docPath && !docPath.startsWith('untitled:')
            ? join(dirname(docPath), decodeURI(filePart))
            : filePart
      this.cb.openFile(resolved)
    })

    this.el.addEventListener(
      'scroll',
      () => {
        if (this.syncingFromEditor) return
        const topLine = this.detectTopVisibleLine()
        if (topLine > 0) this.cb.onScrollToLine(topLine)
      },
      { passive: true }
    )
  }

  scheduleRender(text: string, immediate = false): void {
    this.lastText = text
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    if (immediate) {
      void this.renderNow(text)
    } else {
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null
        void this.renderNow(this.lastText)
      }, 120)
    }
  }

  async renderNow(text: string): Promise<void> {
    const seq = ++this.renderSeq
    const opts = this.cb.getOptions()
    const res = await renderMarkdownDocument(text, opts)
    if (seq !== this.renderSeq || !this.el.isConnected) return
    this.contentEl.innerHTML = res.html
  }

  /** Scrolls the preview smoothly to match the given 1-based editor source line. */
  syncFromEditorLine(line: number): void {
    const anchors = [...this.contentEl.querySelectorAll<HTMLElement>('[data-source-line]')]
    if (anchors.length === 0) return

    let prev: { line: number; top: number } | null = null
    let next: { line: number; top: number } | null = null
    const baseTop = this.el.getBoundingClientRect().top

    for (const el of anchors) {
      const ln = parseInt(el.getAttribute('data-source-line') ?? '0', 10)
      if (!ln) continue
      const top = el.getBoundingClientRect().top - baseTop + this.el.scrollTop
      if (ln <= line) prev = { line: ln, top }
      else {
        next = { line: ln, top }
        break
      }
    }

    let targetTop = 0
    if (prev && next && next.line > prev.line) {
      const ratio = (line - prev.line) / (next.line - prev.line)
      targetTop = prev.top + (next.top - prev.top) * ratio
    } else if (prev) {
      targetTop = prev.top
    } else if (next) {
      targetTop = next.top
    }

    this.syncingFromEditor = true
    this.el.scrollTop = Math.max(0, Math.round(targetTop - 16))
    if (this.syncResetTimer !== null) clearTimeout(this.syncResetTimer)
    this.syncResetTimer = window.setTimeout(() => {
      this.syncingFromEditor = false
    }, 80)
  }

  private detectTopVisibleLine(): number {
    const anchors = this.contentEl.querySelectorAll<HTMLElement>('[data-source-line]')
    const containerTop = this.el.getBoundingClientRect().top + 24
    let best = 1
    for (const el of anchors) {
      const ln = parseInt(el.getAttribute('data-source-line') ?? '0', 10)
      if (!ln) continue
      if (el.getBoundingClientRect().top <= containerTop) best = ln
      else break
    }
    return best
  }

  dispose(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    if (this.syncResetTimer !== null) clearTimeout(this.syncResetTimer)
    this.el.remove()
  }
}

// ---------------------------------------------------------------------------
// Standalone Portable HTML Export & Clean Print / PDF Export
// ---------------------------------------------------------------------------

function extractLoadedKatexCss(): string {
  const rules: string[] = []
  for (const sheet of document.styleSheets) {
    try {
      const list = sheet.cssRules
      for (const r of list) {
        const txt = r.cssText
        if (txt.includes('.katex') || (/^@font-face\b/i.test(txt) && /KaTeX/i.test(txt))) {
          rules.push(txt)
        }
      }
    } catch {
      // Cross-origin stylesheet ignored
    }
  }
  return rules.join('\n')
}

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'))
    reader.readAsDataURL(blob)
  })
}

async function inlineLocalImagesForExport(
  html: string,
  docPath: string
): Promise<{ html: string; failedCount: number }> {
  const temp = document.createElement('div')
  temp.innerHTML = html
  const imgs = [...temp.querySelectorAll<HTMLImageElement>('img[src]')]
  if (imgs.length === 0) return { html, failedCount: 0 }

  let failedCount = 0
  await Promise.all(
    imgs.map(async (img) => {
      const rawSrc = (img.getAttribute('src') ?? '').trim()
      if (!rawSrc || /^(?:https?:|data:|blob:)/i.test(rawSrc)) return
      const resolvedUrl = resolveImageUrl(rawSrc, docPath)
      if (!resolvedUrl || !/^(?:byndery-file:|asset:|https?:|blob:)/i.test(resolvedUrl)) {
        failedCount++
        return
      }
      try {
        const res = await fetch(resolvedUrl)
        if (!res.ok) {
          failedCount++
          return
        }
        const blob = await res.blob()
        if (blob.size > MAX_INLINE_IMAGE_BYTES) {
          failedCount++
          return
        }
        const dataUrl = await blobToDataUrl(blob)
        if (/^data:image\//i.test(dataUrl)) {
          img.setAttribute('src', dataUrl)
        } else {
          failedCount++
        }
      } catch {
        failedCount++
      }
    })
  )

  return { html: temp.innerHTML, failedCount }
}

export async function buildStandaloneHtml(
  title: string,
  rawText: string,
  opts: RenderDocOptions
): Promise<string> {
  const rendered = await renderMarkdownDocument(rawText, { ...opts, forExport: true })
  const inlined = await inlineLocalImagesForExport(rendered.html, opts.docPath)
  if (inlined.failedCount > 0) {
    opts.onWarning?.(
      `${inlined.failedCount} local ${inlined.failedCount === 1 ? 'image' : 'images'} could not be embedded in the exported HTML.`
    )
  }
  const katexCss = rendered.hasMath ? extractLoadedKatexCss() : ''
  const dark = opts.dark

  const css = `
:root {
  color-scheme: ${dark ? 'dark' : 'light'};
  --bg: ${dark ? '#1b1a18' : '#faf9f7'};
  --surface: ${dark ? '#242220' : '#f2efea'};
  --text: ${dark ? '#e8e4dd' : '#24221f'};
  --text-2: ${dark ? '#aaa49b' : '#5f5a53'};
  --line: ${dark ? '#2b2926' : '#e2ddd5'};
  --accent: ${dark ? '#3dbf98' : '#1f8a6d'};
  --accent-fg: #0c1412;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 48px 24px 80px;
  background: var(--bg);
  color: var(--text);
  font-family: ${opts.proseFontCss};
  font-size: ${opts.proseSizePx}px;
  line-height: ${opts.proseLineHeight};
  -webkit-font-smoothing: antialiased;
}
main {
  max-width: ${opts.maxWidthCss === '100%' ? '960px' : opts.maxWidthCss};
  margin: 0 auto;
}
h1, h2, h3, h4, h5, h6 { line-height: 1.28; font-weight: 650; letter-spacing: -0.015em; margin: 1.5em 0 0.55em; }
h1 { font-size: 2em; padding-bottom: 0.25em; border-bottom: 1px solid var(--line); }
h2 { font-size: 1.48em; }
h3 { font-size: 1.2em; }
a { color: var(--accent); text-underline-offset: 3px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; background: var(--surface); padding: 1px 5px; border-radius: 4px; }
pre { background: ${opts.alwaysDarkCode || dark ? '#16161a' : 'var(--surface)'}; color: ${opts.alwaysDarkCode || dark ? '#e8e4dd' : 'var(--text)'}; padding: 14px 16px; border-radius: 8px; overflow-x: auto; border: 1px solid var(--line); }
pre code { background: none; padding: 0; color: inherit; }
blockquote { margin: 1em 0; padding: 2px 16px; border-left: 3px solid var(--accent); color: var(--text-2); }
.md-pv-table-wrap { width: 100%; overflow-x: auto; margin: 1.2em 0; }
.md-pv-table-wrap > table { margin: 0; min-width: 100%; }
table { border-collapse: collapse; width: 100%; margin: 1.2em 0; font-size: 0.92em; }
th, td { border: 1px solid var(--line); padding: 8px 12px; text-align: left; }
th { background: var(--surface); font-weight: 600; }
img { max-width: 100%; border-radius: 6px; }
hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
mark { background: rgba(245, 197, 66, 0.32); color: inherit; padding: 0 2px; border-radius: 3px; }
kbd { font-family: ui-monospace, monospace; font-size: 0.82em; padding: 1px 5px; border: 1px solid var(--line); border-radius: 4px; box-shadow: inset 0 -1px 0 var(--line); }
.md-preview-check { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; margin-right: 6px; vertical-align: -2px; border-radius: 3px; border: 1.5px solid var(--line); font-size: 10px; font-weight: 700; line-height: 1; }
.md-preview-check.is-checked { background: var(--accent); border-color: var(--accent); color: var(--accent-fg, #0c1412); }
.md-pv-callout { margin: 1.1em 0; padding: 12px 16px; border-radius: 8px; border-left: 3.5px solid var(--accent); background: var(--surface); }
.md-pv-callout-title { font-weight: 650; margin-bottom: 4px; }
.md-pv-callout-warning { border-left-color: #d99b26; }
.md-pv-callout-caution { border-left-color: #d94c4c; }
.md-pv-callout-tip { border-left-color: #2da47a; }
.md-pv-callout-important { border-left-color: #8256d0; }
.md-pv-mermaid, .md-pv-math-block { margin: 1.2em 0; text-align: center; overflow-x: auto; }
.md-pv-fm { display: flex; flex-wrap: wrap; gap: 6px 14px; padding: 10px 14px; margin-bottom: 24px; border-radius: 8px; background: var(--surface); border: 1px solid var(--line); font-size: 0.85em; color: var(--text-2); }
@media print {
  body { background: #fff; color: #111; padding: 0; }
  pre, blockquote, .md-pv-callout, table, .md-pv-mermaid { break-inside: avoid; }
}
${katexCss}
`.trim()

  const safeCss = css.replace(/<\/style/gi, '<\\/style')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: https: http: blob:; style-src 'unsafe-inline'; font-src 'self' data: https:;">
  <title>${escapeHtml(title)}</title>
  <style>${safeCss}</style>
</head>
<body>
  <main>
${inlined.html}
  </main>
</body>
</html>`
}

export async function triggerPrintPdf(rawText: string, opts: RenderDocOptions): Promise<void> {
  const rendered = await renderMarkdownDocument(rawText, { ...opts, dark: false })

  const existing = document.getElementById('md-print-surface')
  existing?.remove()

  const surface = h('article', 'md-preview-article')
  surface.id = 'md-print-surface'
  surface.style.setProperty('--md-prose-font', opts.proseFontCss)
  surface.style.setProperty('--md-prose-size', `${opts.proseSizePx}px`)
  surface.style.setProperty('--md-prose-lh', String(opts.proseLineHeight))
  surface.innerHTML = rendered.html
  document.body.append(surface)
  document.body.classList.add('md-printing')

  let cleaned = false
  let fallbackTimer: number | null = null
  const printMql = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null
  const onPrintMediaChange = (ev: MediaQueryListEvent): void => {
    if (!ev.matches) cleanup()
  }
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    window.removeEventListener('afterprint', cleanup)
    printMql?.removeEventListener?.('change', onPrintMediaChange)
    document.body.classList.remove('md-printing')
    surface.remove()
  }
  window.addEventListener('afterprint', cleanup)
  printMql?.addEventListener?.('change', onPrintMediaChange)
  window.setTimeout(() => {
    window.print()
    // Generous 60s fallback cleanup only if WebView fails to fire afterprint
    fallbackTimer = window.setTimeout(cleanup, 60_000)
  }, 60)
}
