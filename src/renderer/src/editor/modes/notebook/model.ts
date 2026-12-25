// Pure lossless Jupyter Notebook (nbformat v4.x) parser, serializer,
// cell mutation helpers, MIME bundle resolver, and outline extractor.
// Zero DOM or CSS imports so `node --test` tests everything directly.

export type NotebookCellType = 'code' | 'markdown' | 'raw'
export type NotebookViewMode = 'notebook' | 'json'

export type NotebookOutput = Record<string, unknown> & {
  output_type: 'stream' | 'display_data' | 'execute_result' | 'error' | string
  name?: 'stdout' | 'stderr' | string
  text?: string | string[]
  data?: Record<string, unknown>
  metadata?: Record<string, unknown>
  execution_count?: number | null
  ename?: string
  evalue?: string
  traceback?: string[]
}

export interface NotebookCell {
  /** Internal UI identity (never serialized to JSON). */
  uid: string
  /** Optional nbformat 4.5+ cell id (preserved verbatim when present). */
  id?: string
  cell_type: NotebookCellType
  /** LF-normalized text of the cell source. */
  source: string
  execution_count?: number | null
  outputs?: NotebookOutput[]
  metadata: Record<string, unknown>
  /** Any extra cell fields (`attachments`, custom keys) preserved losslessly. */
  extra: Record<string, unknown>
  /** True if original JSON stored `source` as a single string instead of `string[]`. */
  sourceWasString: boolean
}

export interface NotebookFormatHints {
  indent: string | number
  trailingNewline: boolean
}

export interface NotebookDocument {
  nbformat: number
  nbformat_minor: number
  metadata: Record<string, unknown>
  cells: NotebookCell[]
  /** Any unknown top-level keys on the notebook JSON preserved losslessly. */
  extraRoot: Record<string, unknown>
  formatHints: NotebookFormatHints
}

export type ParseNotebookResult =
  | { ok: true; doc: NotebookDocument }
  | { ok: false; error: string }

export interface NotebookOutlineItem {
  cellUid: string
  cellIndex: number // 0-based
  cellType: NotebookCellType
  kind: 'heading' | 'cell'
  level: number // 1..6 for headings, 0 for cells
  label: string
}

let uidSeq = 1
function nextCellUid(): string {
  return `nb-cell-${uidSeq++}`
}

/** Generates a valid nbformat 4.5 cell id (`^[a-zA-Z0-9-_]{1,64}$`). */
function generateNbformatCellId(existingIds: Set<string>): string {
  let n = existingIds.size + 1
  for (let attempt = 0; attempt < 256; attempt++) {
    const rand = Math.floor(Math.random() * 0x1000000)
      .toString(16)
      .padStart(6, '0')
    const candidate = `cell-${n}-${rand}`
    if (!existingIds.has(candidate)) return candidate
    n++
  }
  return `cell-${Date.now().toString(36)}`
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function joinNotebookLines(val: unknown): string {
  if (typeof val === 'string') return val.replace(/\r\n?/g, '\n')
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item : String(item ?? '')))
      .join('')
      .replace(/\r\n?/g, '\n')
  }
  return ''
}

/**
 * Splits LF source text into standard Jupyter line-array format where every
 * line except a non-newline-terminated final line ends with `"\n"`.
 */
export function splitNotebookLines(source: string): string[] {
  if (source.length === 0) return []
  const norm = source.replace(/\r\n?/g, '\n')
  const out: string[] = []
  let start = 0
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] === '\n') {
      out.push(norm.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < norm.length) {
    out.push(norm.slice(start))
  }
  return out
}

/** Detects the JSON indentation convention (`1`, `2`, `4`, or `"\t"`) and trailing newline. */
export function detectJsonFormatHints(rawText: string): NotebookFormatHints {
  const trailingNewline = rawText.endsWith('\n')
  const lines = rawText.split(/\r?\n/)
  for (let i = 1; i < Math.min(lines.length, 40); i++) {
    const m = /^([ \t]+)"/.exec(lines[i])
    if (m) {
      const ws = m[1]
      if (ws.startsWith('\t')) return { indent: '\t', trailingNewline }
      const spaces = ws.length
      if (spaces >= 1 && spaces <= 8) return { indent: spaces, trailingNewline }
    }
  }
  // Standard Jupyter/nbformat default is 1 space + trailing newline.
  return { indent: 1, trailingNewline: rawText.length === 0 ? true : trailingNewline }
}

export function createEmptyNotebook(language = 'python'): NotebookDocument {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: language === 'python' ? 'Python 3' : language,
        language,
        name: language === 'python' ? 'python3' : language
      },
      language_info: {
        name: language
      }
    },
    cells: [
      {
        uid: nextCellUid(),
        id: 'cell-1',
        cell_type: 'code',
        source: '',
        execution_count: null,
        outputs: [],
        metadata: {},
        extra: {},
        sourceWasString: false
      }
    ],
    extraRoot: {},
    formatHints: { indent: 1, trailingNewline: true }
  }
}

/** Losslessly parses a Jupyter `.ipynb` JSON string into a `NotebookDocument`. */
export function parseNotebookJson(rawText: string): ParseNotebookResult {
  if (!rawText.trim()) {
    return { ok: true, doc: createEmptyNotebook() }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    return {
      ok: false,
      error: `Invalid notebook JSON: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'Notebook root must be a JSON object.' }
  }

  if (!Array.isArray(parsed.cells)) {
    return { ok: false, error: 'Notebook JSON is missing a valid "cells" array.' }
  }

  const formatHints = detectJsonFormatHints(rawText)
  const nbformat = typeof parsed.nbformat === 'number' ? parsed.nbformat : 4
  const nbformat_minor = typeof parsed.nbformat_minor === 'number' ? parsed.nbformat_minor : 5
  const metadata = isPlainRecord(parsed.metadata) ? structuredClone(parsed.metadata) : {}

  const extraRoot: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'cells' || k === 'metadata' || k === 'nbformat' || k === 'nbformat_minor') continue
    extraRoot[k] = structuredClone(v)
  }

  const cells: NotebookCell[] = []
  for (const rawCell of parsed.cells) {
    if (!isPlainRecord(rawCell)) continue
    const rawType = rawCell.cell_type
    const cell_type: NotebookCellType =
      rawType === 'markdown' || rawType === 'raw' ? rawType : 'code'
    const sourceWasString = typeof rawCell.source === 'string'
    const source = joinNotebookLines(rawCell.source)
    const cellMeta = isPlainRecord(rawCell.metadata) ? structuredClone(rawCell.metadata) : {}
    const id = typeof rawCell.id === 'string' ? rawCell.id : undefined

    const extra: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rawCell)) {
      if (
        k === 'cell_type' ||
        k === 'source' ||
        k === 'metadata' ||
        k === 'id' ||
        k === 'execution_count' ||
        k === 'outputs'
      ) {
        continue
      }
      extra[k] = structuredClone(v)
    }

    const cell: NotebookCell = {
      uid: nextCellUid(),
      ...(id !== undefined ? { id } : {}),
      cell_type,
      source,
      metadata: cellMeta,
      extra,
      sourceWasString
    }

    if (cell_type === 'code') {
      cell.execution_count =
        typeof rawCell.execution_count === 'number' || rawCell.execution_count === null
          ? rawCell.execution_count
          : null
      cell.outputs = Array.isArray(rawCell.outputs)
        ? (structuredClone(rawCell.outputs) as NotebookOutput[])
        : []
    }

    cells.push(cell)
  }

  return {
    ok: true,
    doc: {
      nbformat,
      nbformat_minor,
      metadata,
      cells,
      extraRoot,
      formatHints
    }
  }
}

/** Losslessly serializes a `NotebookDocument` back into nbformat v4.x JSON. */
export function serializeNotebookJson(doc: NotebookDocument): string {
  const outCells = doc.cells.map((cell) => {
    const obj: Record<string, unknown> = {
      cell_type: cell.cell_type
    }
    if (cell.cell_type === 'code') {
      obj.execution_count = cell.execution_count ?? null
    }
    if (cell.id !== undefined) {
      obj.id = cell.id
    }
    obj.metadata = cell.metadata
    // Preserve extra keys (such as `attachments`) deterministically
    for (const [k, v] of Object.entries(cell.extra)) {
      if (!(k in obj)) obj[k] = v
    }
    if (cell.cell_type === 'code') {
      obj.outputs = cell.outputs ?? []
    }
    obj.source = cell.sourceWasString ? cell.source : splitNotebookLines(cell.source)
    return obj
  })

  const root: Record<string, unknown> = {
    cells: outCells,
    metadata: doc.metadata,
    nbformat: doc.nbformat,
    nbformat_minor: doc.nbformat_minor
  }
  for (const [k, v] of Object.entries(doc.extraRoot)) {
    if (!(k in root)) root[k] = v
  }

  const json = JSON.stringify(root, null, doc.formatHints.indent)
  return doc.formatHints.trailingNewline ? `${json}\n` : json
}

// ── Language & Kernel Detection ──────────────────────────────────────────────

export function detectNotebookLanguage(doc: NotebookDocument): string {
  const meta = doc.metadata
  const ks = isPlainRecord(meta.kernelspec) ? meta.kernelspec : null
  const li = isPlainRecord(meta.language_info) ? meta.language_info : null
  const raw =
    (typeof ks?.language === 'string' && ks.language.trim()) ||
    (typeof li?.name === 'string' && li.name.trim()) ||
    (typeof ks?.name === 'string' && ks.name.trim()) ||
    'python'
  const lower = raw.toLowerCase()
  if (lower.startsWith('python') || lower === 'py3') return 'python'
  if (lower === 'ir' || lower === 'r') return 'r'
  if (lower.startsWith('julia')) return 'julia'
  if (lower === 'ts' || lower.startsWith('typescript') || lower === 'deno') return 'typescript'
  if (lower === 'js' || lower.startsWith('javascript') || lower === 'node') return 'javascript'
  if (lower.startsWith('rust') || lower === 'evcxr') return 'rust'
  if (lower.startsWith('bash') || lower === 'sh' || lower === 'zsh') return 'shell'
  return lower
}

export function notebookKernelLabel(doc: NotebookDocument): string {
  const ks = isPlainRecord(doc.metadata.kernelspec) ? doc.metadata.kernelspec : null
  if (typeof ks?.display_name === 'string' && ks.display_name.trim()) {
    return ks.display_name.trim()
  }
  const lang = detectNotebookLanguage(doc)
  return lang[0].toUpperCase() + lang.slice(1)
}

// ── Pure Cell Mutation Helpers ───────────────────────────────────────────────

export function addCell(
  doc: NotebookDocument,
  insertIndex: number,
  cellType: NotebookCellType,
  initialSource = ''
): { doc: NotebookDocument; cell: NotebookCell } {
  const existingIds = new Set<string>()
  for (const c of doc.cells) {
    if (c.id) existingIds.add(c.id)
  }
  const needsId = doc.nbformat >= 4 && doc.nbformat_minor >= 5
  const cell: NotebookCell = {
    uid: nextCellUid(),
    ...(needsId ? { id: generateNbformatCellId(existingIds) } : {}),
    cell_type: cellType,
    source: initialSource,
    metadata: {},
    extra: {},
    sourceWasString: false,
    ...(cellType === 'code' ? { execution_count: null, outputs: [] } : {})
  }
  const idx = Math.max(0, Math.min(doc.cells.length, insertIndex))
  const nextCells = [...doc.cells.slice(0, idx), cell, ...doc.cells.slice(idx)]
  return { doc: { ...doc, cells: nextCells }, cell }
}

export function deleteCell(doc: NotebookDocument, cellUid: string): NotebookDocument {
  const nextCells = doc.cells.filter((c) => c.uid !== cellUid)
  return { ...doc, cells: nextCells }
}

export function moveCell(doc: NotebookDocument, cellUid: string, delta: -1 | 1): NotebookDocument {
  const idx = doc.cells.findIndex((c) => c.uid === cellUid)
  if (idx < 0) return doc
  const target = idx + delta
  if (target < 0 || target >= doc.cells.length) return doc
  const nextCells = doc.cells.slice()
  const [moved] = nextCells.splice(idx, 1)
  nextCells.splice(target, 0, moved)
  return { ...doc, cells: nextCells }
}

export function changeCellType(
  doc: NotebookDocument,
  cellUid: string,
  nextType: NotebookCellType
): NotebookDocument {
  const nextCells = doc.cells.map((c) => {
    if (c.uid !== cellUid || c.cell_type === nextType) return c
    if (nextType === 'code') {
      return {
        ...c,
        cell_type: 'code' as const,
        execution_count: c.execution_count ?? null,
        outputs: c.outputs ?? []
      }
    }
    const { execution_count: _ec, outputs: _out, ...rest } = c
    return { ...rest, cell_type: nextType }
  })
  return { ...doc, cells: nextCells }
}

export function updateCellSource(
  doc: NotebookDocument,
  cellUid: string,
  nextSource: string
): NotebookDocument {
  let changed = false
  const nextCells = doc.cells.map((c) => {
    if (c.uid !== cellUid) return c
    if (c.source === nextSource) return c
    changed = true
    return { ...c, source: nextSource }
  })
  return changed ? { ...doc, cells: nextCells } : doc
}

export function clearCellOutputs(doc: NotebookDocument, cellUid: string): NotebookDocument {
  const nextCells = doc.cells.map((c) => {
    if (c.uid !== cellUid || c.cell_type !== 'code') return c
    return { ...c, outputs: [], execution_count: null }
  })
  return { ...doc, cells: nextCells }
}

export function clearAllOutputs(doc: NotebookDocument): NotebookDocument {
  const nextCells = doc.cells.map((c) => {
    if (c.cell_type !== 'code') return c
    return { ...c, outputs: [], execution_count: null }
  })
  return { ...doc, cells: nextCells }
}

// ── MIME Output Resolution ───────────────────────────────────────────────────

export const PREFERRED_MIME_ORDER: readonly string[] = [
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/html',
  'text/markdown',
  'text/latex',
  'application/json',
  'text/plain'
]

export function selectPreferredMime(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null
  for (const mime of PREFERRED_MIME_ORDER) {
    if (mime in data && data[mime] !== undefined && data[mime] !== null) {
      return mime
    }
  }
  const keys = Object.keys(data)
  return keys.length > 0 ? keys[0] : null
}

export function readMimeString(data: Record<string, unknown>, mime: string): string {
  const raw = data[mime]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return joinNotebookLines(raw)
  if (raw == null) return ''
  try {
    return JSON.stringify(raw, null, 2)
  } catch {
    return String(raw)
  }
}

export function extractCellAttachments(cell: NotebookCell): Record<string, Record<string, string>> {
  const raw = cell.extra.attachments
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, Record<string, string>> = {}
  for (const [name, bundle] of Object.entries(raw)) {
    if (!isPlainRecord(bundle)) continue
    const map: Record<string, string> = {}
    for (const [mime, val] of Object.entries(bundle)) {
      if (typeof val === 'string') map[mime] = val
      else if (Array.isArray(val)) map[mime] = joinNotebookLines(val)
    }
    out[name] = map
  }
  return out
}

/**
 * Allowed URI pattern for sanitized cell Markdown. Explicitly permits `attachment:`
 * so DOMPurify preserves `<img src="attachment:...">` until immediately resolved
 * into validated `data:image/...` URIs (or stripped if unresolved).
 */
export const MD_ALLOWED_URI_RE =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|byndery-file|attachment):|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);|blob:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

/** Allowed URI pattern for sanitized `text/html` outputs (excludes `attachment:`). */
export const OUTPUT_ALLOWED_URI_RE =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|byndery-file):|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);|blob:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

/**
 * Allowed URI pattern for sanitized SVG & Mermaid notebook outputs.
 * Retains DOMPurify's non-URI attribute branches so `viewBox`, `width`, `height`,
 * `d`, `transform`, and `fill="url(#id)"` are preserved while blocking `http(s):`
 * and `javascript:`/`data:text/html`.
 */
export const SVG_ALLOWED_URI_RE =
  /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

const ATTACHMENT_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml'
] as const

/**
 * Resolves a Jupyter `attachment:<name>` reference against `cell.extra.attachments`
 * into a validated `data:image/...` URI, or `null` if missing/unsupported.
 */
export function resolveAttachmentDataUri(
  attachmentKey: string,
  cell: NotebookCell,
  sanitizeSvg?: (rawSvg: string) => string
): string | null {
  const key = attachmentKey.trim()
  if (!key) return null
  const attachments = extractCellAttachments(cell)
  const bundle = attachments[key]
  if (!bundle) return null
  for (const mime of ATTACHMENT_IMAGE_MIMES) {
    const payload = bundle[mime]
    if (!payload) continue
    if (mime === 'image/svg+xml') {
      const cleanSvg = sanitizeSvg ? sanitizeSvg(payload) : payload
      if (!cleanSvg.trim()) return null
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleanSvg)}`
    }
    const cleanB64 = payload.replace(/\s+/g, '')
    if (!cleanB64) continue
    return `data:${mime};base64,${cleanB64}`
  }
  return null
}

// ── Outline & Agent Citation Helpers ─────────────────────────────────────────

export function extractNotebookOutline(doc: NotebookDocument): NotebookOutlineItem[] {
  const items: NotebookOutlineItem[] = []
  for (let i = 0; i < doc.cells.length; i++) {
    const cell = doc.cells[i]
    if (cell.cell_type === 'markdown') {
      const lines = cell.source.split('\n')
      let inFence = false
      let foundHeading = false
      for (const line of lines) {
        if (/^\s*(?:```|~~~)/.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
        if (m) {
          foundHeading = true
          items.push({
            cellUid: cell.uid,
            cellIndex: i,
            cellType: 'markdown',
            kind: 'heading',
            level: m[1].length,
            label: m[2].replace(/[*_`~]/g, '').trim()
          })
        }
      }
      if (!foundHeading) {
        const preview = cell.source.trim().split('\n')[0]?.slice(0, 48) || '(Empty Markdown)'
        items.push({
          cellUid: cell.uid,
          cellIndex: i,
          cellType: 'markdown',
          kind: 'cell',
          level: 0,
          label: preview
        })
      }
    } else {
      const firstLine =
        cell.source
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? `(Empty ${cell.cell_type} cell)`
      items.push({
        cellUid: cell.uid,
        cellIndex: i,
        cellType: cell.cell_type,
        kind: 'cell',
        level: 0,
        label: firstLine.slice(0, 52)
      })
    }
  }
  return items
}

/** Maps a 1-based line number in the raw `.ipynb` JSON back to a 0-based cell index. */
export function findCellIndexForRawJsonLine(rawJson: string, line1Based: number): number {
  const lines = rawJson.split(/\r?\n/)
  const clamped = Math.max(1, Math.min(lines.length, Math.floor(line1Based)))
  let cellIdx = -1
  for (let i = 0; i < clamped; i++) {
    if (/"cell_type"\s*:/.test(lines[i])) {
      cellIdx++
    }
  }
  return Math.max(0, cellIdx)
}

export function buildNotebookAgentReference(
  relPath: string,
  cellIndex0: number,
  lineRange?: { startLine: number; endLine: number } | null
): string {
  const clean = relPath.replace(/\\/g, '/')
  const cellNum = Math.max(1, Math.floor(cellIndex0) + 1)
  if (lineRange && lineRange.startLine > 0) {
    return lineRange.startLine === lineRange.endLine
      ? `@${clean}#cell-${cellNum}:L${lineRange.startLine}`
      : `@${clean}#cell-${cellNum}:L${lineRange.startLine}-L${lineRange.endLine}`
  }
  return `@${clean}#cell-${cellNum}`
}
