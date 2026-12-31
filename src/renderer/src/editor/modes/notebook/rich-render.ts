// Lazy rich-content renderers for Jupyter Notebook cells & MIME outputs.
// Reuses Byndery's already-installed `marked`, `katex`, `mermaid`, and `dompurify`
// (zero new npm dependencies).

import { t } from '../../../../../shared/i18n/index.ts'
import { dirname, isWindowsPath, join } from '../../../../../shared/paths'
import { api, h } from '../../../bridge'
import {
  MD_ALLOWED_URI_RE,
  OUTPUT_ALLOWED_URI_RE,
  SVG_ALLOWED_URI_RE,
  resolveAttachmentDataUri,
  type NotebookCell
} from './model'

type MarkedModule = typeof import('marked')
type DomPurifyLike = { sanitize(source: string, config?: Record<string, unknown>): string }
type KatexLike = { renderToString(tex: string, options?: Record<string, unknown>): string }
type MermaidLike = {
  initialize(config: Record<string, unknown>): void
  render(id: string, text: string): Promise<{ svg: string }>
}

let markedPromise: Promise<MarkedModule> | null = null
let purifyPromise: Promise<DomPurifyLike> | null = null
let katexPromise: Promise<KatexLike> | null = null
let mermaidPromise: Promise<MermaidLike> | null = null
let mermaidTheme: 'dark' | 'default' | null = null
let mermaidSeq = 0

function loadMarked(): Promise<MarkedModule> {
  if (!markedPromise) markedPromise = import('marked')
  return markedPromise
}

export function loadDomPurify(): Promise<DomPurifyLike> {
  if (!purifyPromise) {
    purifyPromise = import('dompurify').then((m) => (m.default ?? m) as unknown as DomPurifyLike)
  }
  return purifyPromise
}

function loadKatex(): Promise<KatexLike> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import('katex'),
      // @ts-ignore Vite lazy-loads KaTeX stylesheet chunk
      import('katex/dist/katex.min.css')
    ]).then(([m]) => (m.default ?? m) as unknown as KatexLike)
  }
  return katexPromise
}

async function loadMermaid(dark: boolean): Promise<MermaidLike> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => (m.default ?? m) as unknown as MermaidLike)
  }
  const mmd = await mermaidPromise
  const theme = dark ? 'dark' : 'default'
  if (mermaidTheme !== theme) {
    mermaidTheme = theme
    mmd.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      suppressErrorRendering: true,
      secure: ['securityLevel', 'startOnLoad', 'htmlLabels', 'themeCSS', 'maxTextSize'],
      theme
    })
  }
  return mmd
}

const MD_SANITIZE_CFG: Record<string, unknown> = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style', 'foreignObject'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
  ALLOWED_URI_REGEXP: MD_ALLOWED_URI_RE
}

const OUTPUT_HTML_SANITIZE_CFG: Record<string, unknown> = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  ADD_ATTR: ['border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'scope'],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'foreignObject', 'meta', 'link', 'base'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'oninput', 'onchange'],
  ALLOWED_URI_REGEXP: OUTPUT_ALLOWED_URI_RE
}

const SVG_SANITIZE_CFG: Record<string, unknown> = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
  FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover'],
  ALLOWED_URI_REGEXP: SVG_ALLOWED_URI_RE
}

function resolveNotebookAssetUrl(
  rawSrc: string,
  docPath: string,
  cell: NotebookCell,
  purify: DomPurifyLike
): string | null {
  const src = rawSrc.trim()
  if (src.toLowerCase().startsWith('attachment:')) {
    const key = src.slice('attachment:'.length)
    return resolveAttachmentDataUri(key, cell, (rawSvg) => purify.sanitize(rawSvg, SVG_SANITIZE_CFG))
  }
  if (/^(?:https?:|data:|blob:|byndery-file:)/i.test(src)) return src
  if (!docPath || docPath.startsWith('untitled:')) return src
  const abs = src.startsWith('/') || isWindowsPath(src) ? src : join(dirname(docPath), src)
  return api.fileUrl(abs)
}

/** Extracts `$$...$$` display math and `$...$` inline math before Marked parses Markdown. */
function extractMathTokens(md: string): {
  text: string
  tokens: Array<{ id: string; tex: string; display: boolean }>
} {
  const tokens: Array<{ id: string; tex: string; display: boolean }> = []
  const lines = md.split('\n')
  const out: string[] = []
  let inFence = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }

    const trimmed = line.trim()
    if (trimmed === '$$') {
      let close = -1
      for (let j = i + 1; j < Math.min(lines.length, i + 100); j++) {
        if (lines[j].trim() === '$$') {
          close = j
          break
        }
      }
      if (close > i) {
        const id = `NBMATHBLK${tokens.length}END`
        tokens.push({ id, tex: lines.slice(i + 1, close).join('\n').trim(), display: true })
        out.push(id)
        i = close
        continue
      }
    } else if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      const id = `NBMATHBLK${tokens.length}END`
      tokens.push({ id, tex: trimmed.slice(2, -2).trim(), display: true })
      out.push(id)
      continue
    }

    // Inline $...$ outside backticks with simple currency guard
    if (line.includes('$')) {
      const replaced = line.replace(
        /(`+[^`]*`+)|(?<!\\)\$(?!\s|\$)([^$\n]+?)(?<!\s|\\)\$(?!\d)/g,
        (full, codeSpan: string | undefined, tex: string | undefined) => {
          if (codeSpan) return codeSpan
          if (!tex || /^\d[\d,.\s-]*$/.test(tex)) return full
          const id = `NBMATHINL${tokens.length}END`
          tokens.push({ id, tex, display: false })
          return id
        }
      )
      out.push(replaced)
      continue
    }

    out.push(line)
  }

  return { text: out.join('\n'), tokens }
}

/** Renders a Markdown notebook cell (GFM + KaTeX + Mermaid + attachments) into `container`. */
export async function renderMarkdownCellInto(
  container: HTMLElement,
  cell: NotebookCell,
  opts: { docPath: string; dark: boolean; openExternal: (url: string) => void }
): Promise<void> {
  const source = cell.source
  if (!source.trim()) {
    container.replaceChildren(h('div', 'nb-md-empty', t('modes.notebook.emptyMarkdownPrompt')))
    return
  }

  const [{ marked }, purify] = await Promise.all([loadMarked(), loadDomPurify()])
  const { text, tokens } = extractMathTokens(source)
  const rawHtml = await marked.parse(text, { gfm: true, breaks: false })
  let html = purify.sanitize(rawHtml, MD_SANITIZE_CFG)

  if (tokens.length > 0) {
    const katex = await loadKatex()
    for (const tok of tokens) {
      const rendered = katex.renderToString(tok.tex, {
        displayMode: tok.display,
        trust: false,
        throwOnError: false,
        strict: false,
        output: 'htmlAndMathml'
      })
      const cleanMath = purify.sanitize(rendered, {
        USE_PROFILES: { html: true, mathMl: true, svg: true }
      })
      const wrapped = tok.display ? `<div class="nb-math-block">${cleanMath}</div>` : cleanMath
      html = html.replace(tok.id, wrapped)
    }
  }

  const wrapper = h('div', 'nb-md-body')
  wrapper.innerHTML = html

  // Resolve attachment: and relative image paths; strip unresolved attachment: src
  for (const img of wrapper.querySelectorAll<HTMLImageElement>('img')) {
    const raw = img.getAttribute('src') ?? ''
    if (raw) {
      const resolved = resolveNotebookAssetUrl(raw, opts.docPath, cell, purify)
      if (resolved) {
        img.src = resolved
      } else if (raw.trim().toLowerCase().startsWith('attachment:')) {
        img.removeAttribute('src')
      }
    }
    img.loading = 'lazy'
  }

  // Open external links cleanly and never leave attachment: URIs on anchor tags
  for (const a of wrapper.querySelectorAll<HTMLAnchorElement>('a')) {
    const href = (a.getAttribute('href') ?? '').trim()
    if (href.toLowerCase().startsWith('attachment:')) {
      a.removeAttribute('href')
      continue
    }
    if (/^https?:|^mailto:/i.test(href)) {
      a.addEventListener('click', (e) => {
        e.preventDefault()
        opts.openExternal(href)
      })
    }
  }

  // Wrap tables so wide Markdown tables scroll cleanly
  for (const tbl of [...wrapper.querySelectorAll('table')]) {
    const scroll = h('div', 'nb-table-scroll')
    tbl.parentNode?.insertBefore(scroll, tbl)
    scroll.append(tbl)
  }

  // Upgrade fenced `mermaid` blocks into live SVG diagrams
  const mmdBlocks = [...wrapper.querySelectorAll<HTMLElement>('pre > code.language-mermaid')]
  if (mmdBlocks.length > 0) {
    try {
      const mermaid = await loadMermaid(opts.dark)
      for (const codeEl of mmdBlocks) {
        const pre = codeEl.parentElement
        if (!pre) continue
        const diagramSrc = codeEl.textContent ?? ''
        try {
          const { svg } = await mermaid.render(`byndery-nb-mmd-${++mermaidSeq}`, diagramSrc)
          const cleanSvg = purify.sanitize(svg, SVG_SANITIZE_CFG)
          const box = h('div', 'nb-mermaid-box')
          box.innerHTML = cleanSvg
          pre.replaceWith(box)
        } catch {
          // Leave raw code block if diagram has syntax errors
        }
      }
    } catch {
      // Ignore mermaid init failure
    }
  }

  container.replaceChildren(wrapper)
}

/** Sanitizes `text/html` MIME outputs (e.g. Pandas DataFrames) safely. */
export async function renderSanitizedHtmlOutput(rawHtml: string): Promise<HTMLElement> {
  const purify = await loadDomPurify()
  // Strip <style> blocks explicitly so untrusted notebook HTML cannot restyle Byndery chrome
  const noStyles = rawHtml.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  const clean = purify.sanitize(noStyles, OUTPUT_HTML_SANITIZE_CFG)
  const box = h('div', 'nb-out-html')
  box.innerHTML = clean
  for (const tbl of [...box.querySelectorAll('table')]) {
    if (tbl.parentElement?.classList.contains('nb-table-scroll')) continue
    const wrap = h('div', 'nb-table-scroll')
    tbl.parentNode?.insertBefore(wrap, tbl)
    wrap.append(tbl)
  }
  return box
}

/** Sanitizes `image/svg+xml` MIME output safely. */
export async function renderSanitizedSvgOutput(rawSvg: string): Promise<HTMLElement> {
  const purify = await loadDomPurify()
  const clean = purify.sanitize(rawSvg, SVG_SANITIZE_CFG)
  const box = h('div', 'nb-out-svg')
  box.innerHTML = clean
  return box
}

/** Renders `text/latex` MIME output via KaTeX. */
export async function renderLatexOutput(rawTex: string): Promise<HTMLElement> {
  const [katex, purify] = await Promise.all([loadKatex(), loadDomPurify()])
  const stripped = rawTex.trim().replace(/^\$\$|\$\$$/g, '').replace(/^\\\[|\\\]$/g, '')
  const html = katex.renderToString(stripped, {
    displayMode: true,
    trust: false,
    throwOnError: false,
    strict: false,
    output: 'htmlAndMathml'
  })
  const box = h('div', 'nb-out-latex')
  box.innerHTML = purify.sanitize(html, { USE_PROFILES: { html: true, mathMl: true, svg: true } })
  return box
}

/** Builds a lightweight collapsible interactive JSON tree for `application/json` outputs. */
export function renderJsonTree(value: unknown, depth = 0, keyLabel?: string): HTMLElement {
  const maxInitialOpenDepth = 1

  if (value === null || typeof value !== 'object') {
    const row = h('div', 'nb-json-leaf')
    if (keyLabel !== undefined) {
      row.append(h('span', 'nb-json-key', `${keyLabel}: `))
    }
    const cls =
      value === null
        ? 'nb-json-null'
        : typeof value === 'number'
          ? 'nb-json-num'
          : typeof value === 'boolean'
            ? 'nb-json-bool'
            : 'nb-json-str'
    const text = typeof value === 'string' ? JSON.stringify(value) : String(value)
    row.append(h('span', cls, text))
    return row
  }

  const isArr = Array.isArray(value)
  const entries = isArr
    ? value.map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>)

  const det = document.createElement('details')
  det.className = 'nb-json-node'
  if (depth < maxInitialOpenDepth) det.open = true

  const sum = document.createElement('summary')
  sum.className = 'nb-json-summary'
  if (keyLabel !== undefined) {
    sum.append(h('span', 'nb-json-key', `${keyLabel}: `))
  }
  const summaryLabel = isArr
    ? t('modes.notebook.jsonArraySummary', { count: entries.length })
    : t('modes.notebook.jsonObjectSummary', { count: entries.length })
  sum.append(h('span', 'nb-json-meta', summaryLabel))
  det.append(sum)

  const body = h('div', 'nb-json-children')
  const cap = Math.min(entries.length, 200)
  for (let i = 0; i < cap; i++) {
    const [k, v] = entries[i]
    body.append(renderJsonTree(v, depth + 1, isArr ? `[${k}]` : k))
  }
  if (entries.length > cap) {
    body.append(h('div', 'nb-json-meta', t('modes.notebook.jsonMoreItems', { count: entries.length - cap })))
  }
  det.append(body)
  return det
}
