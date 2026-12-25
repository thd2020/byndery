// Pure Office content converters (zero DOM/CSS dependencies so Node unit tests
// can import and verify them directly).

import type { LegacyDocPayload, OfficeFidelityReport } from '../../../../../shared/api.ts'
import type { OfficeEngineId } from '../../../../../shared/office-bridge.ts'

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

export type OfficePackId =
  | 'office-onlyoffice'
  | 'office-univer-sheets'
  | 'office-umo-editor'
  | 'office-pptist'

export const OFFICE_SUITE_PACK_ID: OfficePackId = 'office-onlyoffice'

export const FAMILY_PACK_ID: Record<OfficeFamily, Exclude<OfficePackId, 'office-onlyoffice'>> = {
  workbook: 'office-univer-sheets',
  document: 'office-umo-editor',
  presentation: 'office-pptist'
}

const SUPPORTED_SAVE_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm', 'csv', 'tsv', 'psv', 'tab'],
  document: ['docx', 'rtf', 'md', 'html', 'htm'],
  presentation: ['pptx']
}

const ONLYOFFICE_SAVE_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm', 'ods'],
  document: ['docx', 'odt', 'rtf', 'txt'],
  presentation: ['pptx', 'odp']
}

const NATIVE_MODERN_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm'],
  document: ['docx', 'rtf'],
  presentation: ['pptx']
}

const ONLYOFFICE_NATIVE_EXTS: Record<OfficeFamily, readonly string[]> = {
  workbook: ['xlsx', 'xlsm', 'ods'],
  document: ['docx', 'odt', 'rtf', 'txt'],
  presentation: ['pptx', 'odp']
}

/**
 * Returns the upgrade target extension when saving a legacy/macro/template file
 * in ONLYOFFICE (`doc`/`docm`/`dotx`/`dotm` -> `docx`, `xls`/`xlsb` -> `xlsx`,
 * `ppt`/`pptm`/`ppsx`/`potx` -> `pptx`), or `null` when natively saveable in place.
 */
export function onlyOfficePreferredSaveExt(family: OfficeFamily, rawExt: string): string | null {
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  if (ONLYOFFICE_SAVE_EXTS[family].includes(ext)) return null
  if (family === 'document' && /^(doc|docm|dotx|dotm)$/.test(ext)) return 'docx'
  if (family === 'workbook' && /^(xls|xlsb)$/.test(ext)) return 'xlsx'
  if (family === 'presentation' && /^(ppt|pptm|ppsx|potx)$/.test(ext)) return 'pptx'
  return null
}

/** Engine-aware Save As file filters matching exactly what the active Office engine exports headlessly. */
export function officeSaveFilters(
  family: OfficeFamily,
  engineId?: OfficeEngineId | null
): { name: string; extensions: string[] }[] {
  if (engineId === 'onlyoffice') {
    if (family === 'workbook') {
      return [
        { name: 'Excel Workbook', extensions: ['xlsx'] },
        { name: 'Excel Macro-Enabled Workbook', extensions: ['xlsm'] },
        { name: 'OpenDocument Spreadsheet', extensions: ['ods'] }
      ]
    }
    if (family === 'document') {
      return [
        { name: 'Word Document', extensions: ['docx'] },
        { name: 'OpenDocument Text', extensions: ['odt'] },
        { name: 'Rich Text Format', extensions: ['rtf'] },
        { name: 'Plain Text', extensions: ['txt'] }
      ]
    }
    return [
      { name: 'PowerPoint Presentation', extensions: ['pptx'] },
      { name: 'OpenDocument Presentation', extensions: ['odp'] }
    ]
  }
  if (family === 'workbook') {
    return [
      { name: 'Excel Workbook', extensions: ['xlsx'] },
      { name: 'Excel Macro-Enabled Workbook', extensions: ['xlsm'] },
      { name: 'CSV', extensions: ['csv'] }
    ]
  }
  if (family === 'document') {
    return [
      { name: 'Word Document', extensions: ['docx'] },
      { name: 'Rich Text Format', extensions: ['rtf'] },
      { name: 'Markdown', extensions: ['md'] },
      { name: 'HTML', extensions: ['html'] }
    ]
  }
  return [{ name: 'PowerPoint Presentation', extensions: ['pptx'] }]
}

/**
 * Validates that a target Save / Save As extension is genuinely producible by the
 * active Office extension pack (prevents writing CSV/OOXML bytes into `.ods`/`.odt`/`.odp`
 * when using Univer/Umo/PPTist while permitting ODF saves in ONLYOFFICE).
 */
export function validateOfficeSaveExtension(
  family: OfficeFamily,
  rawExt: string,
  engineId?: OfficeEngineId | null
): { ok: true; ext: string } | { ok: false; ext: string; error: string } {
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  const isOnlyOffice = engineId === 'onlyoffice'
  const allowed = isOnlyOffice ? ONLYOFFICE_SAVE_EXTS[family] : SUPPORTED_SAVE_EXTS[family]
  if (allowed.includes(ext)) {
    return { ok: true, ext }
  }
  const engineLabel = isOnlyOffice
    ? 'ONLYOFFICE Suite'
    : family === 'workbook'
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
export function isNativeModernOfficeExt(
  family: OfficeFamily,
  rawExt: string,
  engineId?: OfficeEngineId | null
): boolean {
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  const table = engineId === 'onlyoffice' ? ONLYOFFICE_NATIVE_EXTS : NATIVE_MODERN_EXTS
  return table[family].includes(ext)
}

/** True when `.docx`/`.docm`/`.dotx`/`.dotm` can render via lazy `docx-preview` styled fallback. */
export function isStyledDocxPreviewExt(rawExt: string): boolean {
  return /^(docx|docm|dotx|dotm)$/i.test(rawExt.replace(/^\./, ''))
}

/** True when `office-frame.ts` should stream the file via loopback blob URL (`format: 'url'`). */
export function shouldStreamViaBlobUrl(
  engineId: OfficeEngineId,
  rawExt: string,
  fileSizeBytes: number,
  isUntitled: boolean
): boolean {
  if (isUntitled) return false
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  if (engineId === 'onlyoffice') return true
  if (engineId === 'pptist' && fileSizeBytes > 5 * 1024 * 1024 && ext !== 'ppt' && ext !== 'odp') {
    return true
  }
  return false
}

/** Formats concise complexity telemetry from `OfficeFidelityReport` for the Umo complexity guard banner. */
export function formatComplexityStats(report?: OfficeFidelityReport | null): string {
  if (!report) return 'Complex Word layout detected'
  const parts: string[] = []
  if (report.docXmlBytes && report.docXmlBytes > 0) {
    const mb = report.docXmlBytes / (1024 * 1024)
    parts.push(mb >= 1 ? `${mb.toFixed(1)} MB XML` : `${Math.round(report.docXmlBytes / 1024)} KB XML`)
  }
  if (report.tableCount && report.tableCount > 0) {
    const cells =
      report.tableCellCount && report.tableCellCount > 0
        ? ` (${report.tableCellCount.toLocaleString('en-US')} cells)`
        : ''
    parts.push(`${report.tableCount.toLocaleString('en-US')} table${report.tableCount === 1 ? '' : 's'}${cells}`)
  }
  if (report.headerFooterCount && report.headerFooterCount > 0) {
    parts.push(`${report.headerFooterCount} header/footer part${report.headerFooterCount === 1 ? '' : 's'}`)
  }
  if (report.sectionCount && report.sectionCount > 1) {
    parts.push(`${report.sectionCount} sections`)
  }
  return parts.join(' · ') || 'Complex Word layout detected'
}

export type OfficeEngineSelection =
  | {
      kind: 'engine'
      packId: OfficePackId
      availablePackIds: OfficePackId[]
    }
  | {
      kind: 'complex-docx-guard'
      fallbackPackId: 'office-umo-editor'
      recommendedPackId: 'office-onlyoffice'
      availablePackIds: OfficePackId[]
      statsSummary: string
    }
  | {
      kind: 'fallback'
      availablePackIds: OfficePackId[]
    }

/**
 * Pure multi-engine selection logic:
 * 1. Prefer `office-onlyoffice` (`family: 'suite'`) whenever installed and healthy unless user switched.
 * 2. Guard Umo Editor on complex `.docx`/`.docm`/`.dotx`/`.dotm` when `office-onlyoffice` is not installed
 *    unless the user explicitly clicked "Open in Umo Anyway" (`allowComplexUmo`).
 * 3. Fall back to styled read-only preview when no engine is installed.
 */
export function selectOfficeEngine(opts: {
  family: OfficeFamily
  ext: string
  healthyPackIds: readonly string[]
  preferredPackId?: OfficePackId | null
  allowComplexUmo?: boolean
  fidelity?: OfficeFidelityReport | null
}): OfficeEngineSelection {
  const healthy = new Set(opts.healthyPackIds)
  const familyPack = FAMILY_PACK_ID[opts.family]
  const availablePackIds: OfficePackId[] = []
  if (healthy.has(OFFICE_SUITE_PACK_ID)) availablePackIds.push(OFFICE_SUITE_PACK_ID)
  if (healthy.has(familyPack)) availablePackIds.push(familyPack)

  if (availablePackIds.length === 0) {
    return { kind: 'fallback', availablePackIds: [] }
  }

  const chosenPack: OfficePackId =
    opts.preferredPackId && availablePackIds.includes(opts.preferredPackId)
      ? opts.preferredPackId
      : availablePackIds[0]

  if (
    chosenPack === 'office-umo-editor' &&
    opts.family === 'document' &&
    isStyledDocxPreviewExt(opts.ext) &&
    !opts.allowComplexUmo &&
    opts.fidelity?.isComplexForHtmlEditor
  ) {
    return {
      kind: 'complex-docx-guard',
      fallbackPackId: 'office-umo-editor',
      recommendedPackId: 'office-onlyoffice',
      availablePackIds,
      statsSummary: formatComplexityStats(opts.fidelity)
    }
  }

  return {
    kind: 'engine',
    packId: chosenPack,
    availablePackIds
  }
}

// ── Security Sanitization for Privileged Renderer `docx-preview` Output ──────

export const DANGEROUS_DOCX_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'form',
  'base',
  'meta'
] as const

function stripControlAndSpace(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code > 0x20 && code !== 0x7f) out += raw[i]
  }
  return out
}

/** Allows only in-doc `#anchor`, `http(s):`, or `mailto:` links (blocks `javascript:`, `file:`, `data:`, etc.). */
export function isSafeDocxLinkHref(rawHref: string): boolean {
  const compact = stripControlAndSpace(rawHref)
  if (!compact) return false
  if (compact.startsWith('#')) return true
  return /^(?:https?:|mailto:)/i.test(compact)
}

/** Allows only local embedded `data:image/*` or `blob:` image sources (blocks external URLs & scripts). */
export function isSafeDocxImageSrc(rawSrc: string): boolean {
  const compact = stripControlAndSpace(rawSrc)
  if (!compact) return false
  return /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico|svg\+xml);|blob:)/i.test(compact)
}

/** Minimal DOM-like node interface so `sanitizeDocxPreviewDom` is directly unit-testable in headless Node. */
export interface SanitizableAttr {
  name: string
  value: string
}

export interface SanitizableElement {
  tagName: string
  attributes: Iterable<SanitizableAttr> | ArrayLike<SanitizableAttr>
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  remove(): void
  querySelectorAll(selector: string): Iterable<SanitizableElement> | ArrayLike<SanitizableElement>
}

/**
 * Strips dangerous elements, inline `on*` event handlers, unsafe `href`/`xlink:href`/`formaction`,
 * and remote/unsafe `img[src]` from `docx-preview` output before attaching to the privileged Tauri DOM.
 */
export function sanitizeDocxPreviewDom(root: SanitizableElement): void {
  const dangerous = Array.from(root.querySelectorAll(DANGEROUS_DOCX_TAGS.join(',')))
  for (const el of dangerous) {
    el.remove()
  }

  const all = Array.from(root.querySelectorAll('*'))
  for (const el of all) {
    const attrNames = Array.from(el.attributes, (a) => a.name)
    for (const attrName of attrNames) {
      const lower = attrName.toLowerCase()
      if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'formaction') {
        el.removeAttribute(attrName)
        continue
      }
      if (lower === 'xlink:href') {
        const val = el.getAttribute(attrName) ?? ''
        if (!isSafeDocxLinkHref(val)) el.removeAttribute(attrName)
      }
    }

    const tag = el.tagName.toLowerCase()
    if (tag === 'img') {
      const src = el.getAttribute('src')
      if (src != null && !isSafeDocxImageSrc(src)) {
        el.removeAttribute('src')
      }
    } else if (tag === 'a') {
      const href = el.getAttribute('href')
      if (href != null) {
        if (!isSafeDocxLinkHref(href)) {
          el.removeAttribute('href')
        } else if (/^(?:https?:|mailto:)/i.test(href.trim())) {
          el.setAttribute('rel', 'noopener noreferrer')
        }
      }
    }
  }
}

