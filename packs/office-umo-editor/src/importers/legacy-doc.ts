// Converts Rust `office.rs` LegacyDocPayload (`.doc` Word 97-2003 OLE2 binary)
// or pre-rendered HTML payloads into clean Umo Editor HTML.

export type LegacyDocBlock =
  | { type: 'paragraph'; text: string; heading?: number | null }
  | { type: 'table'; rows: string[][] }
  | { type: 'image'; dataUrl: string }
  | { type: 'pageBreak' }

export interface LegacyDocPayload {
  blocks: LegacyDocBlock[]
  warnings?: string[]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function textToHtmlLines(text: string): string {
  return escapeHtml(text).replace(/\r\n|\r|\n/g, '<br />')
}

export function legacyDocPayloadToHtml(payload: LegacyDocPayload): {
  html: string
  warnings: string[]
} {
  const parts: string[] = []
  for (const block of payload.blocks ?? []) {
    switch (block.type) {
      case 'paragraph': {
        const level = block.heading
        if (typeof level === 'number' && level >= 1 && level <= 6) {
          parts.push(`<h${level}>${textToHtmlLines(block.text)}</h${level}>`)
        } else {
          parts.push(`<p>${textToHtmlLines(block.text)}</p>`)
        }
        break
      }
      case 'table': {
        const rowsHtml = (block.rows ?? [])
          .map((row, rowIdx) => {
            const cellTag = rowIdx === 0 ? 'th' : 'td'
            const cells = row
              .map((cell) => `<${cellTag}><p>${textToHtmlLines(cell)}</p></${cellTag}>`)
              .join('')
            return `<tr>${cells}</tr>`
          })
          .join('')
        if (rowsHtml) {
          parts.push(`<table><tbody>${rowsHtml}</tbody></table>`)
        }
        break
      }
      case 'image': {
        if (block.dataUrl && block.dataUrl.startsWith('data:')) {
          parts.push(`<p><img src="${escapeHtml(block.dataUrl)}" alt="Embedded image" /></p>`)
        }
        break
      }
      case 'pageBreak': {
        parts.push('<div data-type="page-break" class="umo-page-break"></div>')
        break
      }
    }
  }

  return {
    html: parts.length > 0 ? parts.join('\n') : '<p></p>',
    warnings: payload.warnings ? [...payload.warnings] : [],
  }
}

export function isLegacyDocPayload(value: unknown): value is LegacyDocPayload {
  if (!value || typeof value !== 'object') return false
  return Array.isArray((value as LegacyDocPayload).blocks)
}
