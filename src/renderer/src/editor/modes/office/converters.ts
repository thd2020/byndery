// Pure Office content converters (zero DOM/CSS dependencies so Node unit tests
// can import and verify them directly).

import type { LegacyDocPayload } from '../../../../../shared/api.ts'

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function legacyDocToHtml(payload: LegacyDocPayload): string {
  const parts: string[] = []
  for (const block of payload.blocks) {
    if (block.type === 'paragraph') {
      const body = escHtml(block.text).replace(/\n/g, '<br/>')
      if (block.heading && block.heading >= 1 && block.heading <= 6) {
        parts.push(`<h${block.heading}>${body}</h${block.heading}>`)
      } else {
        parts.push(`<p>${body || '<br/>'}</p>`)
      }
    } else if (block.type === 'table') {
      const rows = block.rows
        .map(
          (row) =>
            `<tr>${row.map((c) => `<td>${escHtml(c).replace(/\n/g, '<br/>')}</td>`).join('')}</tr>`
        )
        .join('')
      parts.push(`<table><tbody>${rows}</tbody></table>`)
    } else if (block.type === 'image') {
      if (block.dataUrl.startsWith('data:image/')) {
        parts.push(`<p><img src="${escHtml(block.dataUrl)}" alt="Embedded image"/></p>`)
      }
    } else if (block.type === 'pageBreak') {
      parts.push('<hr data-page-break="true"/>')
    }
  }
  return parts.join('\n') || '<p></p>'
}

/**
 * Compact pure-TS RTF -> HTML converter for loading `.rtf` files into Umo Editor
 * without bundling a heavyweight RTF parser in core.
 */
export function rtfToSimpleHtml(rtf: string): string {
  if (!rtf.trim()) return '<p></p>'
  if (!rtf.trimStart().startsWith('{\\rtf')) {
    return rtf
      .split(/\r?\n/)
      .map((line) => `<p>${escHtml(line) || '<br/>'}</p>`)
      .join('\n')
  }

  const skipDestinations = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'header',
    'footer',
    'listtable',
    'listoverridetable',
    'revtbl',
    'rsidtbl',
    'themedata',
    'colorschememapping',
    'datastore',
    'latentstyles'
  ])

  const paragraphs: string[] = []
  let cur = ''
  const groupStack: Array<{ skip: boolean; bold: boolean; italic: boolean; uc: number }> = [
    { skip: false, bold: false, italic: false, uc: 1 }
  ]

  let i = 0
  const n = rtf.length
  while (i < n) {
    const ch = rtf[i]
    const top = groupStack[groupStack.length - 1]
    if (ch === '{') {
      groupStack.push({ ...top })
      i++
      continue
    }
    if (ch === '}') {
      if (groupStack.length > 1) groupStack.pop()
      i++
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '\\') {
      i++
      if (i >= n) break
      const next = rtf[i]
      if (next === '\\' || next === '{' || next === '}') {
        if (!top.skip) cur += escHtml(next)
        i++
        continue
      }
      if (next === '*') {
        top.skip = true
        i++
        continue
      }
      if (next === '~') {
        if (!top.skip) cur += '&nbsp;'
        i++
        continue
      }
      if (next === "'") {
        const hex = rtf.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!top.skip) cur += escHtml(String.fromCharCode(parseInt(hex, 16)))
          i += 3
          continue
        }
      }
      // Control word
      const start = i
      while (i < n && /[a-zA-Z]/.test(rtf[i])) i++
      const word = rtf.slice(start, i)
      const numStart = i
      if (i < n && rtf[i] === '-') i++
      while (i < n && /[0-9]/.test(rtf[i])) i++
      const numStr = rtf.slice(numStart, i)
      const param = numStr ? parseInt(numStr, 10) : null
      if (i < n && rtf[i] === ' ') i++

      if (skipDestinations.has(word)) {
        top.skip = true
        continue
      }
      if (word === 'uc' && param !== null) {
        top.uc = Math.max(0, param)
        continue
      }
      if (top.skip) continue

      if (word === 'par' || word === 'pard') {
        if (word === 'par') {
          paragraphs.push(`<p>${cur || '<br/>'}</p>`)
          cur = ''
        }
      } else if (word === 'line') {
        cur += '<br/>'
      } else if (word === 'tab') {
        cur += '\t'
      } else if (word === 'u' && param !== null) {
        const code = param < 0 ? param + 65536 : param
        cur += escHtml(String.fromCodePoint(code))
        let toSkip = top.uc
        while (toSkip > 0 && i < n) {
          if (rtf[i] === '\\' && rtf[i + 1] === "'") {
            i += 4
          } else {
            i++
          }
          toSkip--
        }
      }
      continue
    }

    if (!top.skip) {
      cur += escHtml(ch)
    }
    i++
  }

  if (cur.trim()) {
    paragraphs.push(`<p>${cur}</p>`)
  }
  return paragraphs.join('\n') || '<p></p>'
}

export function buildEmptyUniverWorkbook(name: string): Record<string, unknown> {
  return {
    id: `wb-${Date.now().toString(36)}`,
    name,
    appVersion: '0.1.0',
    locale: 'enUS',
    styles: {},
    sheetOrder: ['sheet-1'],
    sheets: {
      'sheet-1': {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 200,
        columnCount: 26,
        cellData: {}
      }
    }
  }
}

export function univerSnapshotToCsv(workbook: unknown, delimiter = ','): string {
  if (!workbook || typeof workbook !== 'object') return ''
  const wb = workbook as {
    sheetOrder?: string[]
    sheets?: Record<string, { cellData?: Record<string, Record<string, { v?: unknown }>> }>
  }
  const firstId = wb.sheetOrder?.[0] ?? Object.keys(wb.sheets ?? {})[0]
  const sheet = firstId ? wb.sheets?.[firstId] : undefined
  const cellData = sheet?.cellData
  if (!cellData) return ''

  let maxR = -1
  let maxC = -1
  for (const [rStr, cols] of Object.entries(cellData)) {
    const r = Number(rStr)
    if (!Number.isFinite(r) || !cols) continue
    for (const cStr of Object.keys(cols)) {
      const c = Number(cStr)
      if (!Number.isFinite(c)) continue
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c
    }
  }
  if (maxR < 0 || maxC < 0) return ''

  const lines: string[] = []
  for (let r = 0; r <= maxR; r++) {
    const row = cellData[String(r)] ?? {}
    const fields: string[] = []
    for (let c = 0; c <= maxC; c++) {
      const v = row[String(c)]?.v
      const s = v == null ? '' : String(v)
      if (s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        fields.push(`"${s.replace(/"/g, '""')}"`)
      } else {
        fields.push(s)
      }
    }
    lines.push(fields.join(delimiter))
  }
  return lines.join('\n')
}

export type OfficeFamily = 'workbook' | 'document' | 'presentation'

const SUPPORTED_SAVE_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm', 'csv', 'tsv', 'psv', 'tab'],
  document: ['docx', 'rtf', 'md', 'html', 'htm'],
  presentation: ['pptx']
}

const NATIVE_MODERN_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm'],
  document: ['docx', 'rtf'],
  presentation: ['pptx']
}

/**
 * Validates that a target Save / Save As extension is genuinely producible by the
 * Office extension pack for `family` (prevents writing CSV/OOXML bytes into `.ods`/`.odt`/`.odp`).
 */
export function validateOfficeSaveExtension(
  family: OfficeFamily,
  rawExt: string
): { ok: true; ext: string } | { ok: false; ext: string; error: string } {
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  const allowed = SUPPORTED_SAVE_EXTS[family]
  if (allowed.includes(ext)) {
    return { ok: true, ext }
  }
  const engineLabel =
    family === 'workbook'
      ? 'Univer Sheets'
      : family === 'document'
        ? 'Umo Editor'
        : 'PPTist'
  const allowedList = allowed.map((e) => `.${e}`).join(', ')
  return {
    ok: false,
    ext,
    error: `Saving as .${ext || '(unknown)'} is not supported by ${engineLabel}. Choose ${allowedList}.`
  }
}

/** True when `ext` is a first-class lossless save target for `family` (no legacy upgrade banner needed). */
export function isNativeModernOfficeExt(family: OfficeFamily, rawExt: string): boolean {
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  return NATIVE_MODERN_EXTS[family].includes(ext)
}

