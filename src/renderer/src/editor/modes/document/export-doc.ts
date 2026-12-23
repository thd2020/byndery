// Rich Document Exporters:
// - Export Markdown (.md) with embedded data-URL images saved via `ctx.saveAsset`
// - Export Standalone Portable HTML (sanitized with DOMPurify, self-contained CSS & images)
// - Print / Export PDF (dedicated print surface respecting A4/Letter, Portrait/Landscape,
//   headers/footers, and crisp page breaks)

import DOMPurify from 'dompurify'
import type { ModeHostContext } from '../../modes.ts'
import { richDocToMarkdown } from './markdown-conv.ts'
import {
  pageDimensionsPt,
  parseDataUrl,
  slugifyDocHeading,
  type DocJson,
  type RichDocument
} from './model.ts'

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderInlineHtml(nodes: DocJson[] | undefined): string {
  if (!nodes || nodes.length === 0) return ''
  const out: string[] = []
  for (const n of nodes) {
    if (n.type === 'hardBreak') {
      out.push('<br>')
      continue
    }
    if (n.type === 'image') {
      const src = escHtml(String(n.attrs?.src ?? ''))
      const alt = escHtml(String(n.attrs?.alt ?? ''))
      const w = Number(n.attrs?.width)
      const h = Number(n.attrs?.height)
      const style = `${w > 0 ? `width:${w}px;` : ''}${h > 0 ? `height:${h}px;` : ''}max-width:100%;`
      out.push(`<img src="${src}" alt="${alt}" style="${style}">`)
      continue
    }
    if (n.type !== 'text' || !n.text) continue
    const marks = n.marks ?? []
    // Hide deleted text in clean HTML/PDF export
    if (marks.some((m) => m.type === 'trackDeletion')) continue

    let html = escHtml(n.text)
    const styles: string[] = []
    let linkHref = ''

    for (const m of marks) {
      if (m.type === 'code') html = `<code>${html}</code>`
      else if (m.type === 'bold') html = `<strong>${html}</strong>`
      else if (m.type === 'italic') html = `<em>${html}</em>`
      else if (m.type === 'underline') html = `<u>${html}</u>`
      else if (m.type === 'strike') html = `<s>${html}</s>`
      else if (m.type === 'subscript') html = `<sub>${html}</sub>`
      else if (m.type === 'superscript') html = `<sup>${html}</sup>`
      else if (m.type === 'highlight') {
        const col = String(m.attrs?.color || '#FEF08A')
        html = `<mark style="background-color:${escHtml(col)};padding:0 2px;border-radius:2px;">${html}</mark>`
      } else if (m.type === 'textStyle' && m.attrs) {
        if (m.attrs.color) styles.push(`color:${String(m.attrs.color)}`)
        if (m.attrs.backgroundColor) styles.push(`background-color:${String(m.attrs.backgroundColor)}`)
        if (m.attrs.fontFamily) styles.push(`font-family:${String(m.attrs.fontFamily)}`)
        if (m.attrs.fontSize) styles.push(`font-size:${String(m.attrs.fontSize)}`)
      } else if (m.type === 'link' && m.attrs?.href) {
        linkHref = String(m.attrs.href)
      }
    }

    if (styles.length > 0) {
      html = `<span style="${escHtml(styles.join(';'))}">${html}</span>`
    }
    if (linkHref) {
      html = `<a href="${escHtml(linkHref)}" rel="noopener noreferrer">${html}</a>`
    }
    out.push(html)
  }
  return out.join('')
}

function renderBlocksHtml(blocks: DocJson[] | undefined, seenSlugs: Map<string, number>): string {
  if (!blocks || blocks.length === 0) return ''
  const out: string[] = []

  for (const b of blocks) {
    const align = b.attrs?.textAlign ? `text-align:${escHtml(String(b.attrs.textAlign))};` : ''
    const indent = Number(b.attrs?.indent) > 0 ? `padding-left:${Number(b.attrs?.indent) * 2}em;` : ''
    const ls = b.attrs?.lineSpacing ? `line-height:${escHtml(String(b.attrs.lineSpacing))};` : ''
    const shd = b.attrs?.shading
      ? `background-color:${escHtml(String(b.attrs.shading))};padding:4px 8px;border-radius:4px;`
      : ''
    const blockStyle = `${align}${indent}${ls}${shd}`
    const styleAttr = blockStyle ? ` style="${blockStyle}"` : ''

    switch (b.type) {
      case 'heading': {
        const lvl = Math.max(1, Math.min(6, Number(b.attrs?.level) || 1))
        const inner = renderInlineHtml(b.content)
        const plain = (b.content ?? []).map((c) => c.text ?? '').join('')
        const id = escHtml(slugifyDocHeading(plain, seenSlugs))
        out.push(`<h${lvl} id="${id}"${styleAttr}>${inner}</h${lvl}>`)
        break
      }
      case 'paragraph': {
        const role = b.attrs?.role
        const cls = role ? ` class="doc-export-${escHtml(String(role))}"` : ''
        const inner = renderInlineHtml(b.content)
        out.push(`<p${cls}${styleAttr}>${inner || '<br>'}</p>`)
        break
      }
      case 'bulletList': {
        const items = (b.content ?? [])
          .map((li) => `<li>${renderBlocksHtml(li.content, seenSlugs)}</li>`)
          .join('')
        out.push(`<ul>${items}</ul>`)
        break
      }
      case 'orderedList': {
        const start = Number(b.attrs?.start) || 1
        const items = (b.content ?? [])
          .map((li) => `<li>${renderBlocksHtml(li.content, seenSlugs)}</li>`)
          .join('')
        out.push(`<ol${start !== 1 ? ` start="${start}"` : ''}>${items}</ol>`)
        break
      }
      case 'taskList': {
        const items = (b.content ?? [])
          .map((li) => {
            const checked = !!li.attrs?.checked
            return `<li class="doc-task-li"><span class="doc-task-box${checked ? ' is-checked' : ''}">${checked ? '✓' : ''}</span><div class="doc-task-body">${renderBlocksHtml(li.content, seenSlugs)}</div></li>`
          })
          .join('')
        out.push(`<ul class="doc-task-ul">${items}</ul>`)
        break
      }
      case 'blockquote':
        out.push(`<blockquote>${renderBlocksHtml(b.content, seenSlugs)}</blockquote>`)
        break
      case 'callout': {
        const kind = escHtml(String(b.attrs?.kind || 'info'))
        out.push(`<div class="doc-export-callout doc-export-callout-${kind}">${renderBlocksHtml(b.content, seenSlugs)}</div>`)
        break
      }
      case 'codeBlock': {
        const code = escHtml((b.content ?? []).map((c) => c.text ?? '').join(''))
        out.push(`<pre><code>${code}</code></pre>`)
        break
      }
      case 'horizontalRule':
        out.push('<hr>')
        break
      case 'pageBreak':
        out.push('<div class="doc-export-page-break"></div>')
        break
      case 'image':
        out.push(`<figure class="doc-export-figure">${renderInlineHtml([b])}</figure>`)
        break
      case 'table': {
        const rows = (b.content ?? [])
          .map((row) => {
            const cells = (row.content ?? [])
              .map((cell) => {
                const tag = cell.type === 'tableHeader' ? 'th' : 'td'
                const cs = Number(cell.attrs?.colspan) > 1 ? ` colspan="${Number(cell.attrs?.colspan)}"` : ''
                const rs = Number(cell.attrs?.rowspan) > 1 ? ` rowspan="${Number(cell.attrs?.rowspan)}"` : ''
                const bg = cell.attrs?.backgroundColor
                  ? ` style="background-color:${escHtml(String(cell.attrs.backgroundColor))}"`
                  : ''
                return `<${tag}${cs}${rs}${bg}>${renderBlocksHtml(cell.content, seenSlugs)}</${tag}>`
              })
              .join('')
            return `<tr>${cells}</tr>`
          })
          .join('')
        out.push(`<div class="doc-export-table-wrap"><table>${rows}</table></div>`)
        break
      }
      default:
        if (b.content) out.push(renderBlocksHtml(b.content, seenSlugs))
        break
    }
  }

  return out.join('\n')
}

export function buildDocumentStandaloneHtml(doc: RichDocument, title: string, dark: boolean): string {
  const seenSlugs = new Map<string, number>()
  const rawBody = renderBlocksHtml(doc.content.content, seenSlugs)
  const sanitizedBody = DOMPurify.sanitize(rawBody, {
    ADD_ATTR: ['target', 'rel', 'colspan', 'rowspan'],
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp|svg\+xml|bmp);base64,|#)/i
  })

  const { widthPt } = pageDimensionsPt(doc.pageSetup)
  const maxWidthPx = Math.round((widthPt * 96) / 72)
  const m = doc.pageSetup.marginsPt
  const font = doc.pageSetup.defaultFontFamily || "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif"
  const sizePt = doc.pageSetup.defaultFontSizePt || 11.5

  const headerHtml = doc.headerText.trim()
    ? `<header class="doc-export-hdr">${escHtml(doc.headerText)}</header>`
    : ''
  const footerHtml = doc.footerText.trim()
    ? `<footer class="doc-export-ftr">${escHtml(doc.footerText)}</footer>`
    : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(title)}</title>
<style>
  :root {
    color-scheme: ${dark ? 'dark' : 'light'};
    --bg: ${dark ? '#141417' : '#f3f1ed'};
    --sheet: ${dark ? '#1a1a1e' : '#ffffff'};
    --text: ${dark ? '#ececf0' : '#1c1b19'};
    --muted: ${dark ? '#9d9da8' : '#65615a'};
    --line: ${dark ? '#2d2d35' : '#dfd9ce'};
    --surface: ${dark ? '#232329' : '#f5f3ef'};
    --accent: ${dark ? '#3dbf98' : '#1d9470'};
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 36px 20px 64px;
    background: var(--bg);
    color: var(--text);
    font-family: ${font};
    font-size: ${sizePt}pt;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  main {
    max-width: ${maxWidthPx}px;
    margin: 0 auto;
    background: var(--sheet);
    padding: ${m.top}pt ${m.right}pt ${m.bottom}pt ${m.left}pt;
    border-radius: 6px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.12), 0 0 0 1px var(--line);
  }
  .doc-export-hdr, .doc-export-ftr {
    font-size: 9.5pt;
    color: var(--muted);
    white-space: pre-wrap;
  }
  .doc-export-hdr { padding-bottom: 14pt; margin-bottom: 18pt; border-bottom: 1px solid var(--line); }
  .doc-export-ftr { padding-top: 14pt; margin-top: 24pt; border-top: 1px solid var(--line); }
  .doc-export-title { font-size: 2.1em; font-weight: 700; line-height: 1.2; margin: 0 0 0.4em; }
  .doc-export-subtitle { font-size: 1.2em; color: var(--muted); font-style: italic; margin: 0 0 1.2em; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.28; font-weight: 660; margin: 1.35em 0 0.5em; }
  h1 { font-size: 1.75em; }
  h2 { font-size: 1.4em; }
  h3 { font-size: 1.18em; }
  p { margin: 0 0 0.75em; }
  a { color: var(--accent); text-underline-offset: 3px; }
  code { font-family: Consolas, ui-monospace, monospace; font-size: 0.88em; background: var(--surface); padding: 1px 5px; border-radius: 4px; }
  pre { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 12px 14px; overflow-x: auto; }
  pre code { background: none; padding: 0; }
  blockquote { margin: 1em 0; padding: 4px 14px; border-left: 3px solid var(--accent); color: var(--muted); font-style: italic; }
  .doc-export-callout { margin: 1em 0; padding: 10px 14px; border-radius: 6px; border-left: 3.5px solid #0284c7; background: rgba(2, 132, 199, 0.09); }
  .doc-export-callout-tip { border-left-color: #16a34a; background: rgba(22, 163, 74, 0.09); }
  .doc-export-callout-warning { border-left-color: #d97706; background: rgba(217, 119, 6, 0.1); }
  .doc-export-callout-caution { border-left-color: #dc2626; background: rgba(220, 38, 38, 0.1); }
  .doc-export-table-wrap { overflow-x: auto; margin: 1.1em 0; }
  table { width: 100%; border-collapse: collapse; font-size: 0.94em; }
  th, td { border: 1px solid var(--line); padding: 7px 10px; text-align: left; vertical-align: top; }
  th { background: var(--surface); font-weight: 640; }
  .doc-export-figure { margin: 1em 0; text-align: center; }
  .doc-task-ul { list-style: none; padding-left: 4px; }
  .doc-task-li { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 4px; }
  .doc-task-box { width: 15px; height: 15px; margin-top: 4px; border-radius: 3px; border: 1.5px solid var(--muted); display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; flex: 0 0 15px; }
  .doc-task-box.is-checked { background: var(--accent); border-color: var(--accent); color: #fff; }
  .doc-task-body > p { margin: 0; }
  hr { border: 0; border-top: 1px solid var(--line); margin: 1.6em 0; }
  .doc-export-page-break { border-top: 1px dashed var(--line); margin: 2em 0; page-break-after: always; break-after: page; }
  @page { size: ${doc.pageSetup.size} ${doc.pageSetup.orientation}; margin: ${m.top}pt ${m.right}pt ${m.bottom}pt ${m.left}pt; }
  @media print {
    body { background: #fff; color: #111; padding: 0; }
    main { max-width: none; box-shadow: none; padding: 0; background: #fff; }
    .doc-export-page-break { border: 0; margin: 0; }
  }
</style>
</head>
<body>
<main>
${headerHtml}
${sanitizedBody}
${footerHtml}
</main>
</body>
</html>`
}

export async function triggerDocumentPrintPdf(doc: RichDocument, title: string): Promise<void> {
  const html = buildDocumentStandaloneHtml(doc, title, false)
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.setAttribute('aria-hidden', 'true')
  document.body.append(iframe)

  const cleanup = (): void => {
    window.setTimeout(() => iframe.remove(), 800)
  }

  const win = iframe.contentWindow
  const idoc = iframe.contentDocument
  if (!win || !idoc) {
    cleanup()
    window.print()
    return
  }

  idoc.open()
  idoc.write(html)
  idoc.close()

  // Wait for embedded images to decode before triggering native OS Print / Save as PDF
  const imgs = [...idoc.querySelectorAll('img')]
  await Promise.all(
    imgs.map((img) =>
      img.complete
        ? Promise.resolve()
        : new Promise<void>((res) => {
            img.onload = () => res()
            img.onerror = () => res()
          })
    )
  )

  win.focus()
  win.print()
  cleanup()
}

export async function exportDocumentToMarkdown(
  doc: RichDocument,
  baseName: string,
  saveAsset: ModeHostContext['saveAsset']
): Promise<string> {
  const safeStem = baseName.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'document'
  return richDocToMarkdown(doc.content, {
    includeDeletions: false,
    resolveImage: async (src, index, alt) => {
      const parsed = parseDataUrl(src)
      if (!parsed) return src
      const cleanAlt = alt
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-|-$/g, '')
      const suggested = `${cleanAlt || `${safeStem}-img-${index}`}.${parsed.ext}`
      const savedRel = await saveAsset(parsed.bytes, suggested)
      return savedRel || `${safeStem}-img-${index}.${parsed.ext}`
    }
  })
}
