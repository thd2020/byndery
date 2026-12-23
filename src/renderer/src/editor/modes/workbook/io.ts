// Multi-format Workbook & Delimited Data I/O:
// - .xlsx / .xlsm / .xlsb via @shbernal/ts-xlsx (+ fflate xl/vbaProject.bin preservation)
// - .ods ODF 1.2 content.xml reader & uncompressed-mimetype ZIP writer via fflate
// - .xls / fallback via Rust calamine ParsedWorkbook adapter
// - .csv / .tsv / .psv / .tab format-preserving auto-detecting parser & serializer

import {
  Workbook,
  isArrayFormulaValue,
  isBorderStyle,
  isDataTableFormulaValue,
  isErrorCode,
  isErrorValue,
  isFormulaValue,
  isRichTextValue,
  isSharedFormulaValue,
  readXlsb,
  readXlsx,
  richTextToPlain,
  writeXlsx,
  type Alignment,
  type Border,
  type BorderEdge,
  type BorderStyle,
  type CellValue,
  type Color,
  type Fill,
  type Font,
  type FormulaResult
} from '@shbernal/ts-xlsx'
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import type { ParsedWorkbook } from '../../../../../shared/api.ts'
import { escapeDelimitedField, formatCellDisplay } from './format.ts'
import { evaluateWorkbookFormulas, tokenizeFormula } from './formula-engine.ts'
import {
  DEFAULT_MIN_COLS,
  DEFAULT_MIN_ROWS,
  cellKey,
  createEmptySheet,
  createEmptyWorkbook,
  dateToExcelSerial,
  excelSerialToDate,
  formatDateUTC,
  formatRangeA1,
  getEffectiveCellValue,
  getSheetUsedBounds,
  hasCellStyle,
  isCellCompletelyBlank,
  isDateNumberFormat,
  isExcelErrorString,
  nextSheetId,
  normalizeHexColor,
  parseCellKey,
  parseIsoDateString,
  parseRangeOrCellA1,
  quoteSheetName,
  type BorderLineStyle,
  type CellBorderSide,
  type CellBorders,
  type CellData,
  type CellStyleData,
  type DelimiterChar,
  type MergeRegion,
  type ScalarValue,
  type SheetData,
  type WorkbookFormat,
  type WorkbookModel
} from './types.ts'

// ── Unit Conversions (Excel Character Widths / Points <-> CSS Pixels) ────────

function charWidthToPx(chars: number): number {
  return Math.max(24, Math.min(800, Math.round(chars * 7.5 + 10)))
}

function pxToCharWidth(px: number): number {
  return Math.max(2, Number(((px - 10) / 7.5).toFixed(2)))
}

function pointsToPx(pt: number): number {
  return Math.max(14, Math.min(500, Math.round((pt * 4) / 3)))
}

function pxToPoints(px: number): number {
  return Math.max(9, Number(((px * 3) / 4).toFixed(2)))
}

function hexToArgb(hex: string): string | undefined {
  const norm = normalizeHexColor(hex)
  if (!norm) return undefined
  return `FF${norm.slice(1)}`
}

function resolveTsColor(wb: Workbook, color?: Color): string | undefined {
  if (!color) return undefined
  if (color.argb) {
    return normalizeHexColor(color.argb)
  }
  const resolved = wb.resolveColor(color)
  return resolved ? normalizeHexColor(resolved) : undefined
}

// ── XLSX / XLSM / XLSB Reader & Writer (@shbernal/ts-xlsx) ───────────────────

function mapBorderEdgeFromTs(wb: Workbook, edge?: BorderEdge): CellBorderSide | undefined {
  if (!edge) return undefined
  const st = edge.style
  let mapped: BorderLineStyle = 'thin'
  if (st === 'medium' || st === 'mediumDashed' || st === 'mediumDashDot' || st === 'mediumDashDotDot') {
    mapped = st === 'medium' ? 'medium' : 'dashed'
  } else if (st === 'thick') {
    mapped = 'thick'
  } else if (st === 'dashed' || st === 'dashDot' || st === 'dashDotDot' || st === 'slantDashDot') {
    mapped = 'dashed'
  } else if (st === 'dotted' || st === 'hair') {
    mapped = 'dotted'
  } else if (st === 'double') {
    mapped = 'double'
  }
  const color = resolveTsColor(wb, edge.color)
  return color ? { style: mapped, color } : { style: mapped }
}

function mapBorderEdgeToTs(side?: CellBorderSide): BorderEdge | undefined {
  if (!side) return undefined
  const style: BorderStyle = isBorderStyle(side.style) ? side.style : 'thin'
  const argb = side.color ? hexToArgb(side.color) : undefined
  return argb ? { style, color: { argb } } : { style }
}

function formulaResultToScalar(res?: FormulaResult): { scalar: ScalarValue; isDate?: boolean } {
  if (res === undefined) return { scalar: null }
  if (typeof res === 'number' || typeof res === 'string' || typeof res === 'boolean') {
    return { scalar: res }
  }
  if (res instanceof Date) {
    return { scalar: dateToExcelSerial(res), isDate: true }
  }
  if (typeof res === 'object' && res !== null && 'error' in res) {
    return { scalar: res.error }
  }
  return { scalar: null }
}

export function parseXlsxOrXlsbBytes(
  bytes: Uint8Array,
  format: 'xlsx' | 'xlsm' | 'xlsb' = 'xlsx'
): WorkbookModel {
  if (!bytes || bytes.byteLength === 0) {
    return createEmptyWorkbook(format)
  }

  const tsWb = format === 'xlsb' ? readXlsb(bytes) : readXlsx(bytes)

  let vbaProjectBytes = tsWb.vbaProjectBytes
  if (!vbaProjectBytes && format === 'xlsm') {
    try {
      const entries = unzipSync(bytes)
      if (entries['xl/vbaProject.bin']) {
        vbaProjectBytes = entries['xl/vbaProject.bin']
      }
    } catch {
      // Non-zip or no macro entry
    }
  }

  const sheets: SheetData[] = []

  for (const ws of tsWb.worksheets) {
    const model = ws.model
    const merges: MergeRegion[] = []
    const coveredMap = new Set<string>()
    for (const mergeStr of model.merges) {
      const parsed = parseRangeOrCellA1(mergeStr)
      if (!parsed) continue
      const r = parsed.range
      merges.push({
        startRow: r.startRow,
        startCol: r.startCol,
        endRow: r.endRow,
        endCol: r.endCol
      })
      for (let rr = r.startRow; rr <= r.endRow; rr++) {
        for (let cc = r.startCol; cc <= r.endCol; cc++) {
          if (rr !== r.startRow || cc !== r.startCol) {
            coveredMap.add(cellKey(rr, cc))
          }
        }
      }
    }

    const colWidths = new Map<number, number>()
    for (const col of model.columns) {
      if (col.properties.width !== undefined && col.index >= 1) {
        colWidths.set(col.index - 1, charWidthToPx(col.properties.width))
      }
    }

    const rowHeights = new Map<number, number>()
    for (const row of model.rows) {
      if (row.properties.height !== undefined && row.number >= 1) {
        rowHeights.set(row.number - 1, pointsToPx(row.properties.height))
      }
    }

    const cells = new Map<string, CellData>()
    let maxR = 0
    let maxC = 0

    for (const cm of model.cells) {
      const r = cm.row - 1
      const c = cm.col - 1
      if (r < 0 || c < 0) continue
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c

      const isCovered = coveredMap.has(cellKey(r, c))

      // Extract style facets
      const style: CellStyleData = {}
      if (cm.font) {
        if (cm.font.bold) style.bold = true
        if (cm.font.italic) style.italic = true
        if (cm.font.underline && cm.font.underline !== 'none') style.underline = true
        if (cm.font.strike) style.strike = true
        if (cm.font.name) style.fontFamily = cm.font.name
        if (cm.font.size) style.fontSize = cm.font.size
        const tc = resolveTsColor(tsWb, cm.font.color)
        if (tc) style.textColor = tc
      }
      if (cm.fill) {
        if (cm.fill.type === 'pattern' && cm.fill.pattern !== 'none') {
          const fc = resolveTsColor(tsWb, cm.fill.fgColor ?? cm.fill.bgColor)
          if (fc) style.fillColor = fc
        } else if (cm.fill.type === 'gradient' && cm.fill.stops.length > 0) {
          const fc = resolveTsColor(tsWb, cm.fill.stops[0].color)
          if (fc) style.fillColor = fc
        }
      }
      if (cm.alignment) {
        const h = cm.alignment.horizontal
        if (h === 'left' || h === 'center' || h === 'right') style.hAlign = h
        else if (h === 'centerContinuous') style.hAlign = 'center'
        const v = cm.alignment.vertical
        if (v === 'top' || v === 'bottom') style.vAlign = v
        else if (v === 'center') style.vAlign = 'middle'
        if (cm.alignment.wrapText) style.wrap = true
      }
      if (cm.border) {
        const borders: CellBorders = {}
        const top = mapBorderEdgeFromTs(tsWb, cm.border.top)
        const right = mapBorderEdgeFromTs(tsWb, cm.border.right)
        const bottom = mapBorderEdgeFromTs(tsWb, cm.border.bottom)
        const left = mapBorderEdgeFromTs(tsWb, cm.border.left)
        if (top) borders.top = top
        if (right) borders.right = right
        if (bottom) borders.bottom = bottom
        if (left) borders.left = left
        if (top || right || bottom || left) style.borders = borders
      }
      if (cm.numFmt) {
        style.numFmt = cm.numFmt
      }

      let value: ScalarValue = null
      let formula: string | undefined
      let computed: ScalarValue | undefined
      let isDate: boolean | undefined

      if (!isCovered) {
        const cv = cm.value
        if (cv === null || cv === undefined) {
          value = null
        } else if (typeof cv === 'number') {
          value = cv
          if (isDateNumberFormat(cm.numFmt)) isDate = true
        } else if (typeof cv === 'string' || typeof cv === 'boolean') {
          value = cv
        } else if (cv instanceof Date) {
          value = dateToExcelSerial(cv)
          isDate = true
          if (!style.numFmt) style.numFmt = 'yyyy-mm-dd'
        } else if (isErrorValue(cv)) {
          value = cv.error
        } else if (isRichTextValue(cv)) {
          value = richTextToPlain(cv)
        } else if (isFormulaValue(cv) || isArrayFormulaValue(cv)) {
          formula = cv.formula.replace(/^=/, '')
          const cached = formulaResultToScalar(cv.result)
          computed = cached.scalar
          if (cached.isDate || isDateNumberFormat(cm.numFmt)) isDate = true
        } else if (isSharedFormulaValue(cv)) {
          if (cv.formula) {
            formula = cv.formula.replace(/^=/, '')
          }
          const cached = formulaResultToScalar(cv.result)
          if (formula !== undefined) computed = cached.scalar
          else value = cached.scalar
          if (cached.isDate || isDateNumberFormat(cm.numFmt)) isDate = true
        } else if (isDataTableFormulaValue(cv)) {
          const cached = formulaResultToScalar(cv.result)
          value = cached.scalar
        }
      }

      let note = cm.note
      if (!note) {
        try {
          const thread = ws.commentThreadAt(formatRangeA1({ startRow: r, startCol: c, endRow: r, endCol: c }))
          if (thread && thread.comments.length > 0) {
            note = thread.comments.map((m) => m.text).join('\n')
          }
        } catch {
          // ignore
        }
      }

      const cellObj: CellData = { value }
      if (formula !== undefined) cellObj.formula = formula
      if (computed !== undefined) cellObj.computed = computed
      if (isDate) cellObj.isDate = true
      if (cm.quotePrefix) cellObj.quotePrefix = true
      if (hasCellStyle(style)) cellObj.style = style
      if (note) cellObj.note = note

      if (!isCellCompletelyBlank(cellObj)) {
        cells.set(cellKey(r, c), cellObj)
      }
    }

    for (const m of merges) {
      if (m.endRow > maxR) maxR = m.endRow
      if (m.endCol > maxC) maxC = m.endCol
    }

    const freezeRow = ws.view.state === 'frozen' ? (ws.view.ySplit ?? 0) : 0
    const freezeCol = ws.view.state === 'frozen' ? (ws.view.xSplit ?? 0) : 0
    const tabColor = resolveTsColor(tsWb, ws.tabColor)

    let autoFilter: SheetData['autoFilter']
    if (ws.autoFilter) {
      const refStr = typeof ws.autoFilter === 'string' ? ws.autoFilter : ws.autoFilter.ref
      const parsed = parseRangeOrCellA1(refStr)
      if (parsed) {
        autoFilter = {
          range: parsed.range,
          allowedValues: new Map()
        }
      }
    }

    sheets.push({
      id: nextSheetId(),
      name: ws.name,
      cells,
      rowCount: Math.max(DEFAULT_MIN_ROWS, maxR + 40),
      colCount: Math.max(DEFAULT_MIN_COLS, maxC + 10),
      colWidths,
      rowHeights,
      freezeRow,
      freezeCol,
      merges,
      tabColor,
      hidden: ws.state !== 'visible',
      autoFilter
    })
  }

  if (sheets.length === 0) {
    sheets.push(createEmptySheet('Sheet1'))
  }

  const activeIdx = Math.max(0, Math.min(tsWb.activeTabIndex ?? 0, sheets.length - 1))

  const wbModel: WorkbookModel = {
    format,
    sheets,
    activeSheetIndex: activeIdx,
    delimiter: ',',
    quoteChar: '"',
    delimitedEol: '\n',
    delimitedTrailingNewline: false,
    vbaProjectBytes,
    isLegacyFormat: format === 'xlsb'
  }

  evaluateWorkbookFormulas(wbModel)
  return wbModel
}

export function serializeXlsxBytes(
  model: WorkbookModel,
  targetExt: 'xlsx' | 'xlsm' = 'xlsx'
): Uint8Array {
  evaluateWorkbookFormulas(model)
  const tsWb = new Workbook()

  const sheetsToWrite = model.sheets.length > 0 ? model.sheets : [createEmptySheet('Sheet1')]

  for (let sIdx = 0; sIdx < sheetsToWrite.length; sIdx++) {
    const sheet = sheetsToWrite[sIdx]
    const safeName = sanitizeExcelSheetName(sheet.name, sIdx, tsWb)
    const ws = tsWb.addWorksheet(safeName, {
      state: sheet.hidden ? 'hidden' : 'visible'
    })

    if (sheet.tabColor) {
      const argb = hexToArgb(sheet.tabColor)
      if (argb) ws.tabColor = { argb }
    }

    if (sheet.freezeRow > 0 || sheet.freezeCol > 0) {
      ws.freeze(sheet.freezeRow, sheet.freezeCol)
    }

    for (const [colIdx, px] of sheet.colWidths) {
      if (colIdx >= 0) {
        ws.getColumn(colIdx + 1).width = pxToCharWidth(px)
      }
    }

    for (const [rowIdx, px] of sheet.rowHeights) {
      if (rowIdx >= 0) {
        ws.getRow(rowIdx + 1).height = pxToPoints(px)
      }
    }

    // Track covered cells in merges so values are written only to master cells
    const covered = new Set<string>()
    for (const m of sheet.merges) {
      for (let r = m.startRow; r <= m.endRow; r++) {
        for (let c = m.startCol; c <= m.endCol; c++) {
          if (r !== m.startRow || c !== m.startCol) covered.add(cellKey(r, c))
        }
      }
    }

    for (const [key, cell] of sheet.cells) {
      if (isCellCompletelyBlank(cell)) continue
      const { r, c } = parseCellKey(key)
      if (r < 0 || c < 0) continue
      const tsCell = ws.getRow(r + 1).getCell(c + 1)

      if (!covered.has(key)) {
        tsCell.value = cellDataToTsValue(cell)
      }

      if (cell.quotePrefix) {
        tsCell.quotePrefix = true
      }

      if (cell.note) {
        tsCell.note = cell.note
      }

      const st = cell.style
      if (st) {
        if (
          st.bold ||
          st.italic ||
          st.underline ||
          st.strike ||
          st.fontFamily ||
          st.fontSize ||
          st.textColor
        ) {
          const colorArgb = st.textColor ? hexToArgb(st.textColor) : undefined
          const font: Font = {
            ...(st.bold ? { bold: true } : {}),
            ...(st.italic ? { italic: true } : {}),
            ...(st.underline ? { underline: true } : {}),
            ...(st.strike ? { strike: true } : {}),
            ...(st.fontFamily ? { name: st.fontFamily } : {}),
            ...(st.fontSize ? { size: st.fontSize } : {}),
            ...(colorArgb ? { color: { argb: colorArgb } } : {})
          }
          tsCell.font = font
        }

        if (st.fillColor) {
          const fillArgb = hexToArgb(st.fillColor)
          if (fillArgb) {
            const fill: Fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: fillArgb }
            }
            tsCell.fill = fill
          }
        }

        if (st.hAlign || st.vAlign || st.wrap) {
          const alignment: Alignment = {
            ...(st.hAlign ? { horizontal: st.hAlign } : {}),
            ...(st.vAlign
              ? { vertical: st.vAlign === 'middle' ? 'center' : st.vAlign }
              : {}),
            ...(st.wrap ? { wrapText: true } : {})
          }
          tsCell.alignment = alignment
        }

        if (st.borders) {
          const top = mapBorderEdgeToTs(st.borders.top)
          const right = mapBorderEdgeToTs(st.borders.right)
          const bottom = mapBorderEdgeToTs(st.borders.bottom)
          const left = mapBorderEdgeToTs(st.borders.left)
          if (top || right || bottom || left) {
            const border: Border = {
              ...(top ? { top } : {}),
              ...(right ? { right } : {}),
              ...(bottom ? { bottom } : {}),
              ...(left ? { left } : {})
            }
            tsCell.border = border
          }
        }

        if (st.numFmt) {
          tsCell.numFmt = st.numFmt
        }
      } else if (cell.isDate) {
        tsCell.numFmt = 'yyyy-mm-dd'
      }
    }

    for (const m of sheet.merges) {
      if (m.startRow === m.endRow && m.startCol === m.endCol) continue
      try {
        ws.mergeCells(formatRangeA1(m))
      } catch {
        // Skip overlapping merge
      }
    }

    if (sheet.autoFilter) {
      const r = sheet.autoFilter.range
      if (r.endRow > r.startRow || r.endCol > r.startCol) {
        try {
          ws.autoFilter = formatRangeA1(r)
        } catch {
          // ignore
        }
      }
    }
  }

  tsWb.view.activeTab = Math.max(0, Math.min(model.activeSheetIndex, tsWb.worksheets.length - 1))

  const preserveMacros = targetExt === 'xlsm' && model.vbaProjectBytes && model.vbaProjectBytes.byteLength > 0
  if (preserveMacros && model.vbaProjectBytes) {
    try {
      tsWb.vbaProjectBytes = model.vbaProjectBytes
      return writeXlsx(tsWb)
    } catch {
      // Fallback: splice raw xl/vbaProject.bin into the ZIP package via fflate
      const baseBytes = writeXlsx(tsWb)
      return spliceVbaProjectIntoZip(baseBytes, model.vbaProjectBytes)
    }
  }

  return writeXlsx(tsWb)
}

function sanitizeExcelSheetName(raw: string, idx: number, wb: Workbook): string {
  let clean = raw.replace(/[\\/?*[\]:]/g, '_').trim().slice(0, 31)
  if (!clean) clean = `Sheet${idx + 1}`
  let candidate = clean
  let suffix = 2
  while (wb.getWorksheet(candidate)) {
    const tag = `_${suffix++}`
    candidate = `${clean.slice(0, 31 - tag.length)}${tag}`
  }
  return candidate
}

function cellDataToTsValue(cell: CellData): CellValue {
  if (cell.formula !== undefined) {
    const eff = getEffectiveCellValue(cell)
    let result: FormulaResult | undefined
    if (eff !== null && eff !== undefined) {
      if (typeof eff === 'string' && isExcelErrorString(eff)) {
        result = isErrorCode(eff) ? { error: eff } : { error: '#VALUE!' }
      } else if (cell.isDate && typeof eff === 'number') {
        result = excelSerialToDate(eff)
      } else if (typeof eff === 'number' || typeof eff === 'string' || typeof eff === 'boolean') {
        result = eff
      }
    }
    return result !== undefined ? { formula: cell.formula, result } : { formula: cell.formula }
  }

  const v = cell.value
  if (v === null || v === undefined) return null
  if (cell.isDate && typeof v === 'number') {
    return excelSerialToDate(v)
  }
  if (typeof v === 'string' && !cell.quotePrefix && isExcelErrorString(v)) {
    return isErrorCode(v) ? { error: v } : v
  }
  return v
}

function spliceVbaProjectIntoZip(xlsxBytes: Uint8Array, vbaBytes: Uint8Array): Uint8Array {
  const entries = unzipSync(xlsxBytes)
  entries['xl/vbaProject.bin'] = new Uint8Array(vbaBytes)

  if (entries['[Content_Types].xml']) {
    let ct = strFromU8(entries['[Content_Types].xml'])
    ct = ct.replace(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      'application/vnd.ms-excel.sheet.macroEnabled.main+xml'
    )
    if (!ct.includes('vbaProject.bin')) {
      ct = ct.replace(
        '</Types>',
        '<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>'
      )
    }
    entries['[Content_Types].xml'] = strToU8(ct)
  }

  if (entries['xl/_rels/workbook.xml.rels']) {
    let rels = strFromU8(entries['xl/_rels/workbook.xml.rels'])
    if (!rels.includes('vbaProject.bin')) {
      rels = rels.replace(
        '</Relationships>',
        '<Relationship Id="rIdVba999" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>'
      )
    }
    entries['xl/_rels/workbook.xml.rels'] = strToU8(rels)
  }

  return zipSync(entries)
}

// ── Self-Contained Universal XML Parser (Node 24 + Browser Identical) ────────

interface MiniXmlNode {
  tag: string
  attrs: Record<string, string>
  children: Array<MiniXmlNode | string>
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, code: string) => {
    if (code === 'amp') return '&'
    if (code === 'lt') return '<'
    if (code === 'gt') return '>'
    if (code === 'quot') return '"'
    if (code === 'apos') return "'"
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = parseInt(code.slice(2), 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    }
    if (code.startsWith('#')) {
      const cp = parseInt(code.slice(1), 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    }
    return `&${code};`
  })
}

function encodeXmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function encodeXmlAttr(s: string): string {
  return encodeXmlText(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function parseXmlDocument(xml: string): MiniXmlNode {
  const root: MiniXmlNode = { tag: '#document', attrs: {}, children: [] }
  const stack: MiniXmlNode[] = [root]
  let i = 0
  const n = xml.length

  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) {
      const tail = xml.slice(i)
      if (tail) stack[stack.length - 1].children.push(decodeXmlEntities(tail))
      break
    }
    if (lt > i) {
      stack[stack.length - 1].children.push(decodeXmlEntities(xml.slice(i, lt)))
    }

    // Comment <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      i = end >= 0 ? end + 3 : n
      continue
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      const text = end >= 0 ? xml.slice(lt + 9, end) : xml.slice(lt + 9)
      stack[stack.length - 1].children.push(text)
      i = end >= 0 ? end + 3 : n
      continue
    }

    // Processing instruction <? ... ?> or <!DOCTYPE ...>
    if (xml[lt + 1] === '?' || xml[lt + 1] === '!') {
      const end = xml.indexOf('>', lt + 2)
      i = end >= 0 ? end + 1 : n
      continue
    }

    // Closing tag </tag>
    if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt + 2)
      if (stack.length > 1) stack.pop()
      i = end >= 0 ? end + 1 : n
      continue
    }

    // Opening or self-closing tag
    let p = lt + 1
    while (p < n && !/[\s/>]/.test(xml[p])) p++
    const tag = xml.slice(lt + 1, p)
    const attrs: Record<string, string> = {}
    let selfClosing = false

    while (p < n) {
      while (p < n && /\s/.test(xml[p])) p++
      if (p >= n) break
      if (xml[p] === '/') {
        selfClosing = true
        p++
        if (xml[p] === '>') p++
        break
      }
      if (xml[p] === '>') {
        p++
        break
      }
      const attrStart = p
      while (p < n && !/[\s=/>]/.test(xml[p])) p++
      const attrName = xml.slice(attrStart, p)
      while (p < n && /\s/.test(xml[p])) p++
      let attrVal = ''
      if (xml[p] === '=') {
        p++
        while (p < n && /\s/.test(xml[p])) p++
        const q = xml[p]
        if (q === '"' || q === "'") {
          p++
          const vStart = p
          const vEnd = xml.indexOf(q, p)
          if (vEnd >= 0) {
            attrVal = decodeXmlEntities(xml.slice(vStart, vEnd))
            p = vEnd + 1
          } else {
            attrVal = decodeXmlEntities(xml.slice(vStart))
            p = n
          }
        } else {
          const vStart = p
          while (p < n && !/[\s/>]/.test(xml[p])) p++
          attrVal = decodeXmlEntities(xml.slice(vStart, p))
        }
      }
      if (attrName) attrs[attrName] = attrVal
    }

    const node: MiniXmlNode = { tag, attrs, children: [] }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) {
      stack.push(node)
    }
    i = p
  }

  return root
}

function isElem(child: MiniXmlNode | string): child is MiniXmlNode {
  return typeof child !== 'string'
}

function localTag(tag: string): string {
  const colon = tag.indexOf(':')
  return colon >= 0 ? tag.slice(colon + 1) : tag
}

function getAttr(node: MiniXmlNode, fullName: string, localFallback?: string): string | undefined {
  if (node.attrs[fullName] !== undefined) return node.attrs[fullName]
  if (localFallback) {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (localTag(k) === localFallback) return v
    }
  }
  return undefined
}

function findDescendants(node: MiniXmlNode, targetLocalTag: string, out: MiniXmlNode[] = []): MiniXmlNode[] {
  for (const ch of node.children) {
    if (!isElem(ch)) continue
    if (localTag(ch.tag) === targetLocalTag) out.push(ch)
    findDescendants(ch, targetLocalTag, out)
  }
  return out
}

function extractOdfParagraphText(node: MiniXmlNode): string {
  let out = ''
  for (const ch of node.children) {
    if (typeof ch === 'string') {
      out += ch
      continue
    }
    const lt = localTag(ch.tag)
    if (lt === 'annotation') continue
    if (lt === 's') {
      const c = Number(getAttr(ch, 'text:c', 'c') ?? '1')
      out += ' '.repeat(Math.max(1, Number.isFinite(c) ? c : 1))
    } else if (lt === 'tab') {
      out += '\t'
    } else if (lt === 'line-break') {
      out += '\n'
    } else {
      out += extractOdfParagraphText(ch)
    }
  }
  return out
}

function extractOdfCellText(cellNode: MiniXmlNode): string {
  const paras: string[] = []
  for (const ch of cellNode.children) {
    if (!isElem(ch)) continue
    const lt = localTag(ch.tag)
    if (lt === 'annotation') continue
    if (lt === 'p' || lt === 'h') {
      paras.push(extractOdfParagraphText(ch))
    }
  }
  return paras.join('\n')
}

// ── ODS (OpenDocument Spreadsheet) Reader & Writer ───────────────────────────

interface OdfParsedStyle {
  cellStyle: CellStyleData
  colWidthPx?: number
  rowHeightPx?: number
}

function parseOdfLengthToPx(raw?: string): number | undefined {
  if (!raw) return undefined
  const m = /^([0-9.]+)\s*(px|pt|in|cm|mm)$/i.exec(raw.trim())
  if (!m) return undefined
  const val = Number(m[1])
  if (!Number.isFinite(val) || val <= 0) return undefined
  const unit = m[2].toLowerCase()
  if (unit === 'px') return Math.round(val)
  if (unit === 'pt') return Math.round((val * 4) / 3)
  if (unit === 'in') return Math.round(val * 96)
  if (unit === 'cm') return Math.round((val * 96) / 2.54)
  if (unit === 'mm') return Math.round((val * 96) / 25.4)
  return undefined
}

function parseOdfBorderSide(raw?: string): CellBorderSide | undefined {
  if (!raw || raw === 'none' || raw === 'hidden') return undefined
  const lower = raw.toLowerCase()
  const colorMatch = /#[0-9a-f]{3,8}/i.exec(raw)
  const color = colorMatch ? normalizeHexColor(colorMatch[0]) : undefined
  let style: BorderLineStyle = 'thin'
  if (lower.includes('double')) style = 'double'
  else if (lower.includes('dashed')) style = 'dashed'
  else if (lower.includes('dotted')) style = 'dotted'
  else {
    const ptMatch = /([0-9.]+)\s*(pt|px)/i.exec(raw)
    if (ptMatch) {
      const w = Number(ptMatch[1])
      if (w >= 2.2) style = 'thick'
      else if (w >= 1.3) style = 'medium'
    }
  }
  return color ? { style, color } : { style }
}

function decodeOdfFormula(raw: string): string {
  let f = raw.trim()
  if (/^[a-z]+:=/i.test(f)) {
    f = f.replace(/^[a-z]+:=/i, '')
  } else if (f.startsWith('=')) {
    f = f.slice(1)
  }

  // Convert ODF bracket references `[.B2:.B12]`, `[Sheet2.B5]`, `['Q1 Sales'.$A$2:.$D$20]` to Excel syntax
  let out = ''
  let i = 0
  let inString = false
  while (i < f.length) {
    const ch = f[i]
    if (ch === '"') {
      inString = !inString
      out += ch
      i++
      continue
    }
    if (!inString && ch === '[') {
      const close = f.indexOf(']', i + 1)
      if (close > i) {
        const inner = f.slice(i + 1, close)
        out += convertOdfBracketRef(inner)
        i = close + 1
        continue
      }
    }
    if (!inString && ch === ';') {
      out += ','
      i++
      continue
    }
    out += ch
    i++
  }
  return out
}

function convertOdfBracketRef(inner: string): string {
  const parts = inner.split(':')
  const convertOne = (seg: string, omitSheet: boolean): { sheet?: string; addr: string } => {
    const s = seg.trim()
    const dot = findOdfSheetDot(s)
    if (dot >= 0) {
      const rawSheet = s.slice(0, dot).replace(/^\$/, '')
      const addr = s.slice(dot + 1)
      if (!rawSheet || omitSheet) return { addr }
      const unquoted =
        rawSheet.startsWith("'") && rawSheet.endsWith("'")
          ? rawSheet.slice(1, -1).replace(/''/g, "'")
          : rawSheet
      return { sheet: quoteSheetName(unquoted), addr }
    }
    return { addr: s }
  }

  if (parts.length === 2) {
    const left = convertOne(parts[0], false)
    const right = convertOne(parts[1], true)
    const prefix = left.sheet ? `${left.sheet}!` : ''
    return `${prefix}${left.addr}:${right.addr}`
  }
  const single = convertOne(parts[0], false)
  return single.sheet ? `${single.sheet}!${single.addr}` : single.addr
}

function findOdfSheetDot(s: string): number {
  let inQuote = false
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "'") inQuote = !inQuote
    else if (!inQuote && s[i] === '.') return i
  }
  return -1
}

function encodeOdfFormula(formulaBody: string): string {
  const tokens = tokenizeFormula(formulaBody, 0)
  let out = ''
  let last = 0
  for (const tok of tokens) {
    if (tok.type === 'ref') {
      out += formulaBody.slice(last, tok.start)
      const bang = tok.raw.lastIndexOf('!')
      const sheetPart = tok.ref.sheetName ? quoteSheetName(tok.ref.sheetName) : ''
      const addrPart = bang >= 0 ? tok.raw.slice(bang + 1) : tok.raw
      const colon = addrPart.indexOf(':')
      if (colon >= 0) {
        const a = addrPart.slice(0, colon)
        const b = addrPart.slice(colon + 1)
        out += `[${sheetPart}.${a}:.${b}]`
      } else {
        out += `[${sheetPart}.${addrPart}]`
      }
      last = tok.end
    } else if (tok.type === 'comma') {
      out += formulaBody.slice(last, tok.start) + ';'
      last = tok.end
    }
  }
  out += formulaBody.slice(last)
  return `of:=${out}`
}

export function parseOdsBytes(bytes: Uint8Array): WorkbookModel {
  if (!bytes || bytes.byteLength === 0) {
    return createEmptyWorkbook('ods')
  }

  const entries = unzipSync(bytes)
  const contentEntry = entries['content.xml']
  if (!contentEntry) {
    throw new Error('Invalid .ods archive: missing content.xml')
  }

  const styleMap = new Map<string, OdfParsedStyle>()
  const dataStyleFmtMap = new Map<string, string>()

  const collectStylesFromDoc = (doc: MiniXmlNode): void => {
    // Collect data styles (<number:number-style>, <number:currency-style>, <number:percentage-style>, <number:date-style>)
    for (const node of findDescendants(doc, 'number-style')) {
      const name = getAttr(node, 'style:name', 'name')
      const customCode = getAttr(node, 'byndery:num-fmt')
      if (name) dataStyleFmtMap.set(name, customCode || '#,##0.00')
    }
    for (const node of findDescendants(doc, 'currency-style')) {
      const name = getAttr(node, 'style:name', 'name')
      const customCode = getAttr(node, 'byndery:num-fmt')
      if (name) dataStyleFmtMap.set(name, customCode || '$#,##0.00')
    }
    for (const node of findDescendants(doc, 'percentage-style')) {
      const name = getAttr(node, 'style:name', 'name')
      const customCode = getAttr(node, 'byndery:num-fmt')
      if (name) dataStyleFmtMap.set(name, customCode || '0.00%')
    }
    for (const node of findDescendants(doc, 'date-style')) {
      const name = getAttr(node, 'style:name', 'name')
      const customCode = getAttr(node, 'byndery:num-fmt')
      if (name) dataStyleFmtMap.set(name, customCode || 'yyyy-mm-dd')
    }

    for (const stNode of findDescendants(doc, 'style')) {
      const name = getAttr(stNode, 'style:name', 'name')
      if (!name) continue
      const parsed: OdfParsedStyle = { cellStyle: {} }
      const cs = parsed.cellStyle

      const dataStyleName = getAttr(stNode, 'style:data-style-name', 'data-style-name')
      const directFmt = getAttr(stNode, 'byndery:num-fmt')
      if (directFmt) cs.numFmt = directFmt
      else if (dataStyleName && dataStyleFmtMap.has(dataStyleName)) {
        cs.numFmt = dataStyleFmtMap.get(dataStyleName)
      }

      for (const prop of stNode.children) {
        if (!isElem(prop)) continue
        const lt = localTag(prop.tag)
        if (lt === 'text-properties') {
          if (getAttr(prop, 'fo:font-weight', 'font-weight') === 'bold') cs.bold = true
          if (getAttr(prop, 'fo:font-style', 'font-style') === 'italic') cs.italic = true
          const u = getAttr(prop, 'style:text-underline-style', 'text-underline-style')
          if (u && u !== 'none') cs.underline = true
          const s = getAttr(prop, 'style:text-line-through-style', 'text-line-through-style')
          if (s && s !== 'none') cs.strike = true
          const col = normalizeHexColor(getAttr(prop, 'fo:color', 'color'))
          if (col) cs.textColor = col
          const fn = getAttr(prop, 'style:font-name', 'font-name')
          if (fn) cs.fontFamily = fn
          const fs = getAttr(prop, 'fo:font-size', 'font-size')
          if (fs) {
            const pt = parseFloat(fs)
            if (Number.isFinite(pt) && pt > 0) cs.fontSize = pt
          }
        } else if (lt === 'table-cell-properties') {
          const bg = getAttr(prop, 'fo:background-color', 'background-color')
          if (bg && bg !== 'transparent') {
            const fc = normalizeHexColor(bg)
            if (fc) cs.fillColor = fc
          }
          if (getAttr(prop, 'fo:wrap-option', 'wrap-option') === 'wrap') cs.wrap = true
          const va = getAttr(prop, 'style:vertical-align', 'vertical-align')
          if (va === 'top' || va === 'middle' || va === 'bottom') cs.vAlign = va

          const allBorder = parseOdfBorderSide(getAttr(prop, 'fo:border', 'border'))
          const top = parseOdfBorderSide(getAttr(prop, 'fo:border-top', 'border-top')) ?? allBorder
          const right = parseOdfBorderSide(getAttr(prop, 'fo:border-right', 'border-right')) ?? allBorder
          const bottom = parseOdfBorderSide(getAttr(prop, 'fo:border-bottom', 'border-bottom')) ?? allBorder
          const left = parseOdfBorderSide(getAttr(prop, 'fo:border-left', 'border-left')) ?? allBorder
          if (top || right || bottom || left) {
            cs.borders = {
              ...(top ? { top } : {}),
              ...(right ? { right } : {}),
              ...(bottom ? { bottom } : {}),
              ...(left ? { left } : {})
            }
          }
        } else if (lt === 'paragraph-properties') {
          const ta = getAttr(prop, 'fo:text-align', 'text-align')
          if (ta === 'start' || ta === 'left') cs.hAlign = 'left'
          else if (ta === 'center') cs.hAlign = 'center'
          else if (ta === 'end' || ta === 'right') cs.hAlign = 'right'
        } else if (lt === 'table-column-properties') {
          parsed.colWidthPx = parseOdfLengthToPx(getAttr(prop, 'style:column-width', 'column-width'))
        } else if (lt === 'table-row-properties') {
          parsed.rowHeightPx = parseOdfLengthToPx(getAttr(prop, 'style:row-height', 'row-height'))
        }
      }

      styleMap.set(name, parsed)
    }
  }

  if (entries['styles.xml']) {
    collectStylesFromDoc(parseXmlDocument(strFromU8(entries['styles.xml'])))
  }
  const contentDoc = parseXmlDocument(strFromU8(contentEntry))
  collectStylesFromDoc(contentDoc)

  // Parse frozen panes & active sheet from settings.xml if present
  const freezeBySheet = new Map<string, { freezeRow: number; freezeCol: number; tabColor?: string }>()
  let activeSheetNameFromSettings: string | undefined
  if (entries['settings.xml']) {
    const settingsDoc = parseXmlDocument(strFromU8(entries['settings.xml']))
    for (const item of findDescendants(settingsDoc, 'config-item')) {
      if (getAttr(item, 'config:name', 'name') === 'ActiveTable') {
        activeSheetNameFromSettings = extractOdfParagraphText(item).trim()
      }
    }
    for (const mapEntry of findDescendants(settingsDoc, 'config-item-map-entry')) {
      const sName = getAttr(mapEntry, 'config:name', 'name')
      if (!sName) continue
      let hMode = 0
      let vMode = 0
      let hSplit = 0
      let vSplit = 0
      let tabColor: string | undefined
      for (const ch of mapEntry.children) {
        if (!isElem(ch) || localTag(ch.tag) !== 'config-item') continue
        const k = getAttr(ch, 'config:name', 'name')
        const val = extractOdfParagraphText(ch).trim()
        if (k === 'HorizontalSplitMode') hMode = Number(val) || 0
        else if (k === 'VerticalSplitMode') vMode = Number(val) || 0
        else if (k === 'HorizontalSplitPosition') hSplit = Number(val) || 0
        else if (k === 'VerticalSplitPosition') vSplit = Number(val) || 0
        else if (k === 'TabColor') tabColor = normalizeHexColor(val)
      }
      freezeBySheet.set(sName, {
        freezeCol: hMode === 2 ? Math.max(0, hSplit) : 0,
        freezeRow: vMode === 2 ? Math.max(0, vSplit) : 0,
        tabColor
      })
    }
  }

  const sheets: SheetData[] = []
  const tables = findDescendants(contentDoc, 'table')

  for (const tbl of tables) {
    const name = getAttr(tbl, 'table:name', 'name') || `Sheet${sheets.length + 1}`
    const cells = new Map<string, CellData>()
    const colWidths = new Map<number, number>()
    const rowHeights = new Map<number, number>()
    const merges: MergeRegion[] = []

    let colCursor = 0
    let rowCursor = 0
    let maxR = 0
    let maxC = 0

    const processRowNodes = (parent: MiniXmlNode): void => {
      for (const child of parent.children) {
        if (!isElem(child)) continue
        const lt = localTag(child.tag)
        if (lt === 'table-column') {
          const rep = Math.max(1, Number(getAttr(child, 'table:number-columns-repeated', 'number-columns-repeated') ?? '1'))
          const stName = getAttr(child, 'table:style-name', 'style-name')
          const wPx = stName ? styleMap.get(stName)?.colWidthPx : undefined
          if (wPx && rep < 512) {
            for (let k = 0; k < rep; k++) {
              colWidths.set(colCursor + k, wPx)
            }
          }
          colCursor += Math.min(rep, 16384)
        } else if (lt === 'table-column-group' || lt === 'table-header-columns') {
          processRowNodes(child)
        } else if (lt === 'table-row-group' || lt === 'table-header-rows') {
          processRowNodes(child)
        } else if (lt === 'table-row') {
          const rowRep = Math.max(1, Number(getAttr(child, 'table:number-rows-repeated', 'number-rows-repeated') ?? '1'))
          const rowStName = getAttr(child, 'table:style-name', 'style-name')
          const hPx = rowStName ? styleMap.get(rowStName)?.rowHeightPx : undefined

          // Parse cells in this row template first
          const rowCells: Array<{ cStart: number; rep: number; cell: CellData; spanR: number; spanC: number }> = []
          let cPos = 0
          for (const cNode of child.children) {
            if (!isElem(cNode)) continue
            const cTag = localTag(cNode.tag)
            if (cTag !== 'table-cell' && cTag !== 'covered-table-cell') continue
            const cRep = Math.max(
              1,
              Number(getAttr(cNode, 'table:number-columns-repeated', 'number-columns-repeated') ?? '1')
            )
            if (cTag === 'covered-table-cell') {
              const stName = getAttr(cNode, 'table:style-name', 'style-name')
              const st = stName ? styleMap.get(stName)?.cellStyle : undefined
              if (st && hasCellStyle(st) && cRep <= 256) {
                rowCells.push({
                  cStart: cPos,
                  rep: cRep,
                  cell: { value: null, style: { ...st } },
                  spanR: 1,
                  spanC: 1
                })
              }
              cPos += cRep
              continue
            }

            const parsedCell = parseOdfTableCell(cNode, styleMap)
            const spanC = Math.max(1, Number(getAttr(cNode, 'table:number-columns-spanned', 'number-columns-spanned') ?? '1'))
            const spanR = Math.max(1, Number(getAttr(cNode, 'table:number-rows-spanned', 'number-rows-spanned') ?? '1'))

            if (!isCellCompletelyBlank(parsedCell) || spanC > 1 || spanR > 1) {
              rowCells.push({
                cStart: cPos,
                rep: cRep,
                cell: parsedCell,
                spanR,
                spanC
              })
            }
            cPos += cRep
          }

          // Ignore massive trailing empty filler rows (e.g. LibreOffice 1,048,500 repeated empty rows)
          if (rowCells.length === 0 && !hPx && rowRep >= 1000) {
            rowCursor += rowRep
            continue
          }

          const effectiveRowRep = rowCells.length === 0 && rowRep > 5000 ? 1 : rowRep
          for (let rOff = 0; rOff < effectiveRowRep; rOff++) {
            const r = rowCursor + rOff
            if (hPx && effectiveRowRep <= 500) {
              rowHeights.set(r, hPx)
            }
            for (const item of rowCells) {
              // Clamp huge trailing empty styled columns (e.g. 1024 repeated empty cells)
              const effColRep =
                item.cell.value === null && item.cell.formula === undefined && item.rep > 256
                  ? 0
                  : item.rep
              for (let cOff = 0; cOff < effColRep; cOff++) {
                const c = item.cStart + cOff
                const cellCopy: CellData = {
                  ...item.cell,
                  ...(item.cell.style ? { style: { ...item.cell.style } } : {})
                }
                cells.set(cellKey(r, c), cellCopy)
                if (r > maxR) maxR = r
                if (c > maxC) maxC = c

                if ((item.spanR > 1 || item.spanC > 1) && rOff === 0 && cOff === 0) {
                  const endR = r + item.spanR - 1
                  const endC = c + item.spanC - 1
                  merges.push({ startRow: r, startCol: c, endRow: endR, endCol: endC })
                  if (endR > maxR) maxR = endR
                  if (endC > maxC) maxC = endC
                }
              }
            }
          }
          rowCursor += rowRep
        }
      }
    }

    processRowNodes(tbl)

    const freezeInfo = freezeBySheet.get(name)
    sheets.push({
      id: nextSheetId(),
      name,
      cells,
      rowCount: Math.max(DEFAULT_MIN_ROWS, maxR + 40),
      colCount: Math.max(DEFAULT_MIN_COLS, maxC + 10),
      colWidths,
      rowHeights,
      freezeRow: freezeInfo?.freezeRow ?? 0,
      freezeCol: freezeInfo?.freezeCol ?? 0,
      merges,
      tabColor: freezeInfo?.tabColor
    })
  }

  if (sheets.length === 0) {
    sheets.push(createEmptySheet('Sheet1'))
  }

  let activeSheetIndex = 0
  if (activeSheetNameFromSettings) {
    const found = sheets.findIndex((s) => s.name === activeSheetNameFromSettings)
    if (found >= 0) activeSheetIndex = found
  }

  const wbModel: WorkbookModel = {
    format: 'ods',
    sheets,
    activeSheetIndex,
    delimiter: ',',
    quoteChar: '"',
    delimitedEol: '\n',
    delimitedTrailingNewline: false,
    isLegacyFormat: false
  }
  evaluateWorkbookFormulas(wbModel)
  return wbModel
}

function parseOdfTableCell(
  cNode: MiniXmlNode,
  styleMap: Map<string, OdfParsedStyle>
): CellData {
  const stName = getAttr(cNode, 'table:style-name', 'style-name')
  const baseStyle = stName ? styleMap.get(stName)?.cellStyle : undefined
  const style: CellStyleData | undefined = baseStyle && hasCellStyle(baseStyle) ? { ...baseStyle } : undefined

  const rawFormula = getAttr(cNode, 'table:formula', 'formula')
  const formula = rawFormula ? decodeOdfFormula(rawFormula) : undefined

  const valType = (getAttr(cNode, 'office:value-type', 'value-type') ?? '').toLowerCase()
  const textContent = extractOdfCellText(cNode)

  let value: ScalarValue = null
  let isDate = false

  if (valType === 'float' || valType === 'percentage' || valType === 'currency') {
    const rawNum = getAttr(cNode, 'office:value', 'value')
    const num = rawNum !== undefined ? Number(rawNum) : Number(textContent)
    value = Number.isFinite(num) ? num : textContent || null
    if (valType === 'percentage' && (!style || !style.numFmt)) {
      const s = style ?? {}
      s.numFmt = '0.00%'
      return finalizeOdfCell(cNode, value, formula, isDate, s)
    }
    if (valType === 'currency' && (!style || !style.numFmt)) {
      const s = style ?? {}
      s.numFmt = '$#,##0.00'
      return finalizeOdfCell(cNode, value, formula, isDate, s)
    }
  } else if (valType === 'boolean') {
    const bRaw = (getAttr(cNode, 'office:boolean-value', 'boolean-value') ?? textContent).toLowerCase()
    value = bRaw === 'true' || bRaw === '1'
  } else if (valType === 'date') {
    const dRaw = getAttr(cNode, 'office:date-value', 'date-value') ?? textContent
    const dt = parseIsoDateString(dRaw)
    if (dt) {
      value = dateToExcelSerial(dt)
      isDate = true
      const s = style ?? {}
      if (!s.numFmt) s.numFmt = 'yyyy-mm-dd'
      return finalizeOdfCell(cNode, value, formula, isDate, s)
    }
    value = dRaw || null
  } else if (valType === 'string') {
    const strAttr = getAttr(cNode, 'office:string-value', 'string-value')
    value = strAttr !== undefined ? strAttr : textContent
  } else if (textContent !== '') {
    value = textContent
  }

  return finalizeOdfCell(cNode, value, formula, isDate, style)
}

function finalizeOdfCell(
  cNode: MiniXmlNode,
  value: ScalarValue,
  formula: string | undefined,
  isDate: boolean,
  style: CellStyleData | undefined
): CellData {
  let note: string | undefined
  for (const ch of cNode.children) {
    if (isElem(ch) && localTag(ch.tag) === 'annotation') {
      const paras: string[] = []
      for (const p of ch.children) {
        if (isElem(p) && localTag(p.tag) === 'p') {
          paras.push(extractOdfParagraphText(p))
        }
      }
      if (paras.length > 0) note = paras.join('\n')
    }
  }

  const out: CellData = {
    value: formula !== undefined ? null : value
  }
  if (formula !== undefined) {
    out.formula = formula
    out.computed = value
  }
  if (isDate) out.isDate = true
  if (style && hasCellStyle(style)) out.style = style
  if (note) out.note = note
  return out
}

function formatOdfBorderAttr(side?: CellBorderSide): string | undefined {
  if (!side) return undefined
  const color = side.color ?? '#000000'
  const width = side.style === 'thick' ? '2.25pt' : side.style === 'medium' ? '1.5pt' : '0.75pt'
  const kind =
    side.style === 'double'
      ? 'double'
      : side.style === 'dashed'
        ? 'dashed'
        : side.style === 'dotted'
          ? 'dotted'
          : 'solid'
  return `${width} ${kind} ${color}`
}

export function serializeOdsBytes(model: WorkbookModel): Uint8Array {
  evaluateWorkbookFormulas(model)

  const colStyleByPx = new Map<number, string>()
  const rowStyleByPx = new Map<number, string>()
  const cellStyleBySig = new Map<string, string>()
  const autoStyleXml: string[] = []

  const getColStyle = (px: number): string => {
    let name = colStyleByPx.get(px)
    if (!name) {
      name = `co${colStyleByPx.size + 1}`
      colStyleByPx.set(px, name)
      autoStyleXml.push(
        `<style:style style:name="${name}" style:family="table-column"><style:table-column-properties style:column-width="${px}px"/></style:style>`
      )
    }
    return name
  }

  const getRowStyle = (px: number): string => {
    let name = rowStyleByPx.get(px)
    if (!name) {
      name = `ro${rowStyleByPx.size + 1}`
      rowStyleByPx.set(px, name)
      autoStyleXml.push(
        `<style:style style:name="${name}" style:family="table-row"><style:table-row-properties style:row-height="${px}px"/></style:style>`
      )
    }
    return name
  }

  const getCellStyle = (st?: CellStyleData): string | undefined => {
    if (!st || !hasCellStyle(st)) return undefined
    const sig = JSON.stringify(st)
    let name = cellStyleBySig.get(sig)
    if (!name) {
      name = `ce${cellStyleBySig.size + 1}`
      cellStyleBySig.set(sig, name)

      const textAttrs: string[] = []
      if (st.bold) textAttrs.push('fo:font-weight="bold"')
      if (st.italic) textAttrs.push('fo:font-style="italic"')
      if (st.underline) textAttrs.push('style:text-underline-style="solid"')
      if (st.strike) textAttrs.push('style:text-line-through-style="solid"')
      if (st.textColor) textAttrs.push(`fo:color="${encodeXmlAttr(st.textColor)}"`)
      if (st.fontFamily) textAttrs.push(`style:font-name="${encodeXmlAttr(st.fontFamily)}"`)
      if (st.fontSize) textAttrs.push(`fo:font-size="${st.fontSize}pt"`)

      const cellAttrs: string[] = []
      if (st.fillColor) cellAttrs.push(`fo:background-color="${encodeXmlAttr(st.fillColor)}"`)
      if (st.wrap) cellAttrs.push('fo:wrap-option="wrap"')
      if (st.vAlign) cellAttrs.push(`style:vertical-align="${st.vAlign}"`)
      if (st.borders) {
        const bt = formatOdfBorderAttr(st.borders.top)
        const br = formatOdfBorderAttr(st.borders.right)
        const bb = formatOdfBorderAttr(st.borders.bottom)
        const bl = formatOdfBorderAttr(st.borders.left)
        if (bt) cellAttrs.push(`fo:border-top="${encodeXmlAttr(bt)}"`)
        if (br) cellAttrs.push(`fo:border-right="${encodeXmlAttr(br)}"`)
        if (bb) cellAttrs.push(`fo:border-bottom="${encodeXmlAttr(bb)}"`)
        if (bl) cellAttrs.push(`fo:border-left="${encodeXmlAttr(bl)}"`)
      }

      const paraAttrs: string[] = []
      if (st.hAlign) {
        const map = st.hAlign === 'left' ? 'start' : st.hAlign === 'right' ? 'end' : 'center'
        paraAttrs.push(`fo:text-align="${map}"`)
      }

      const styleExtraAttr = st.numFmt ? ` byndery:num-fmt="${encodeXmlAttr(st.numFmt)}"` : ''
      const children = [
        textAttrs.length ? `<style:text-properties ${textAttrs.join(' ')}/>` : '',
        cellAttrs.length ? `<style:table-cell-properties ${cellAttrs.join(' ')}/>` : '',
        paraAttrs.length ? `<style:paragraph-properties ${paraAttrs.join(' ')}/>` : ''
      ].join('')
      autoStyleXml.push(
        `<style:style style:name="${name}" style:family="table-cell"${styleExtraAttr}>${children}</style:style>`
      )
    }
    return name
  }

  const sheetsToWrite = model.sheets.length > 0 ? model.sheets : [createEmptySheet('Sheet1')]
  const tablesXml: string[] = []

  for (const sheet of sheetsToWrite) {
    const { maxRow, maxCol } = getSheetUsedBounds(sheet)
    let endCol = Math.max(0, maxCol)
    for (const cIdx of sheet.colWidths.keys()) {
      if (cIdx > endCol) endCol = cIdx
    }
    let endRow = Math.max(0, maxRow)
    for (const rIdx of sheet.rowHeights.keys()) {
      if (rIdx > endRow) endRow = rIdx
    }

    const spanMap = new Map<string, { rows: number; cols: number }>()
    const coveredSet = new Set<string>()
    for (const m of sheet.merges) {
      spanMap.set(cellKey(m.startRow, m.startCol), {
        rows: m.endRow - m.startRow + 1,
        cols: m.endCol - m.startCol + 1
      })
      for (let r = m.startRow; r <= m.endRow; r++) {
        for (let c = m.startCol; c <= m.endCol; c++) {
          if (r !== m.startRow || c !== m.startCol) coveredSet.add(cellKey(r, c))
        }
      }
    }

    // Emit column definitions
    const colXml: string[] = []
    for (let c = 0; c <= endCol; c++) {
      const wPx = sheet.colWidths.get(c)
      if (wPx !== undefined) {
        colXml.push(`<table:table-column table:style-name="${getColStyle(wPx)}"/>`)
      } else {
        colXml.push('<table:table-column/>')
      }
    }

    // Identify populated rows so empty gap rows collapse via table:number-rows-repeated
    const touchedRows = new Set<number>()
    for (const key of sheet.cells.keys()) {
      const { r } = parseCellKey(key)
      touchedRows.add(r)
    }
    for (const r of sheet.rowHeights.keys()) touchedRows.add(r)
    for (const m of sheet.merges) {
      for (let r = m.startRow; r <= m.endRow; r++) touchedRows.add(r)
    }

    const rowXml: string[] = []
    let r = 0
    while (r <= endRow) {
      if (!touchedRows.has(r)) {
        let emptySpan = 1
        while (r + emptySpan <= endRow && !touchedRows.has(r + emptySpan)) emptySpan++
        rowXml.push(
          emptySpan > 1
            ? `<table:table-row table:number-rows-repeated="${emptySpan}"><table:table-cell/></table:table-row>`
            : '<table:table-row><table:table-cell/></table:table-row>'
        )
        r += emptySpan
        continue
      }

      const hPx = sheet.rowHeights.get(r)
      const rowAttr = hPx !== undefined ? ` table:style-name="${getRowStyle(hPx)}"` : ''
      const cellTags: string[] = []

      // Determine rightmost used column on this row
      let rowMaxCol = -1
      for (let c = endCol; c >= 0; c--) {
        const k = cellKey(r, c)
        if (coveredSet.has(k) || spanMap.has(k) || !isCellCompletelyBlank(sheet.cells.get(k))) {
          rowMaxCol = c
          break
        }
      }

      if (rowMaxCol < 0) {
        cellTags.push('<table:table-cell/>')
      } else {
        for (let c = 0; c <= rowMaxCol; c++) {
          const k = cellKey(r, c)
          if (coveredSet.has(k)) {
            const covCell = sheet.cells.get(k)
            const covSt = getCellStyle(covCell?.style)
            cellTags.push(
              covSt
                ? `<table:covered-table-cell table:style-name="${covSt}"/>`
                : '<table:covered-table-cell/>'
            )
            continue
          }

          const cell = sheet.cells.get(k)
          const span = spanMap.get(k)
          const stName = getCellStyle(cell?.style)
          const attrs: string[] = []
          if (stName) attrs.push(`table:style-name="${stName}"`)
          if (span && span.cols > 1) attrs.push(`table:number-columns-spanned="${span.cols}"`)
          if (span && span.rows > 1) attrs.push(`table:number-rows-spanned="${span.rows}"`)

          if (cell?.formula !== undefined) {
            attrs.push(`table:formula="${encodeXmlAttr(encodeOdfFormula(cell.formula))}"`)
          }

          const eff = getEffectiveCellValue(cell)
          const innerXml: string[] = []

          if (cell?.note) {
            const noteParas = cell.note
              .split(/\r?\n/)
              .map((line) => `<text:p>${encodeXmlText(line)}</text:p>`)
              .join('')
            innerXml.push(`<office:annotation>${noteParas}</office:annotation>`)
          }

          if (eff !== null && eff !== undefined) {
            if (cell?.isDate && typeof eff === 'number') {
              const iso = formatDateUTC(excelSerialToDate(eff), 'yyyy-mm-dd')
              attrs.push('office:value-type="date"', `office:date-value="${iso}"`)
              innerXml.push(`<text:p>${encodeXmlText(formatCellDisplay(cell))}</text:p>`)
            } else if (typeof eff === 'number' && Number.isFinite(eff)) {
              const fmt = cell?.style?.numFmt ?? ''
              if (fmt.includes('%')) {
                attrs.push('office:value-type="percentage"', `office:value="${eff}"`)
              } else {
                attrs.push('office:value-type="float"', `office:value="${eff}"`)
              }
              innerXml.push(`<text:p>${encodeXmlText(formatCellDisplay(cell))}</text:p>`)
            } else if (typeof eff === 'boolean') {
              attrs.push('office:value-type="boolean"', `office:boolean-value="${eff ? 'true' : 'false'}"`)
              innerXml.push(`<text:p>${eff ? 'TRUE' : 'FALSE'}</text:p>`)
            } else {
              const str = String(eff)
              attrs.push('office:value-type="string"')
              for (const line of str.split(/\r?\n/)) {
                innerXml.push(`<text:p>${encodeXmlText(line)}</text:p>`)
              }
            }
          }

          const attrStr = attrs.length ? ' ' + attrs.join(' ') : ''
          cellTags.push(
            innerXml.length
              ? `<table:table-cell${attrStr}>${innerXml.join('')}</table:table-cell>`
              : `<table:table-cell${attrStr}/>`
          )
        }
      }

      rowXml.push(`<table:table-row${rowAttr}>${cellTags.join('')}</table:table-row>`)
      r++
    }

    tablesXml.push(
      `<table:table table:name="${encodeXmlAttr(sheet.name)}">${colXml.join('')}${rowXml.join('')}</table:table>`
    )
  }

  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"
  xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0"
  xmlns:byndery="urn:byndery:spreadsheet:1.0"
  office:version="1.2">
  <office:automatic-styles>${autoStyleXml.join('')}</office:automatic-styles>
  <office:body>
    <office:spreadsheet>${tablesXml.join('')}</office:spreadsheet>
  </office:body>
</office:document-content>`

  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
  xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"
  office:version="1.2">
  <office:styles/>
</office:document-styles>`

  const activeSheet = sheetsToWrite[Math.max(0, Math.min(model.activeSheetIndex, sheetsToWrite.length - 1))]
  const tableSettingsEntries = sheetsToWrite
    .map((sh) => {
      const hMode = sh.freezeCol > 0 ? 2 : 0
      const vMode = sh.freezeRow > 0 ? 2 : 0
      const tabColorXml = sh.tabColor
        ? `<config:config-item config:name="TabColor" config:type="string">${encodeXmlText(sh.tabColor)}</config:config-item>`
        : ''
      return `<config:config-item-map-entry config:name="${encodeXmlAttr(sh.name)}">
        <config:config-item config:name="HorizontalSplitMode" config:type="short">${hMode}</config:config-item>
        <config:config-item config:name="VerticalSplitMode" config:type="short">${vMode}</config:config-item>
        <config:config-item config:name="HorizontalSplitPosition" config:type="int">${sh.freezeCol}</config:config-item>
        <config:config-item config:name="VerticalSplitPosition" config:type="int">${sh.freezeRow}</config:config-item>
        ${tabColorXml}
      </config:config-item-map-entry>`
    })
    .join('')

  const settingsXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-settings
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"
  office:version="1.2">
  <office:settings>
    <config:config-item-set config:name="ooo:view-settings">
      <config:config-item-map-indexed config:name="Views">
        <config:config-item-map-entry>
          <config:config-item config:name="ActiveTable" config:type="string">${encodeXmlText(activeSheet.name)}</config:config-item>
          <config:config-item-map-named config:name="Tables">${tableSettingsEntries}</config:config-item-map-named>
        </config:config-item-map-entry>
      </config:config-item-map-indexed>
    </config:config-item-set>
  </office:settings>
</office:document-settings>`

  const manifestXml = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`

  // ODF 1.2 Part 3 §3.3: `mimetype` MUST be the first ZIP entry and stored uncompressed (level: 0).
  const archive: Zippable = {
    mimetype: [strToU8('application/vnd.oasis.opendocument.spreadsheet'), { level: 0 }],
    'META-INF/manifest.xml': strToU8(manifestXml),
    'styles.xml': strToU8(stylesXml),
    'settings.xml': strToU8(settingsXml),
    'content.xml': strToU8(contentXml)
  }

  return zipSync(archive)
}

// ── Rust Backend `ParsedWorkbook` Adapter (.xls & fallback) ──────────────────

export function workbookFromParsedBackend(
  parsed: ParsedWorkbook,
  format: WorkbookFormat = 'xls'
): WorkbookModel {
  const sheets: SheetData[] = []

  for (const ps of parsed.sheets) {
    const cells = new Map<string, CellData>()
    let maxR = Math.max(0, ps.rows - 1)
    let maxC = Math.max(0, ps.cols - 1)

    for (const pc of ps.cells) {
      if (pc.r < 0 || pc.c < 0) continue
      if (pc.r > maxR) maxR = pc.r
      if (pc.c > maxC) maxC = pc.c

      const cell: CellData = { value: null }
      if (pc.formula) {
        cell.formula = pc.formula.replace(/^=/, '')
        if (pc.kind === 'number' && pc.num !== undefined) cell.computed = pc.num
        else if (pc.value !== '') cell.computed = pc.value
      } else if (pc.kind === 'number') {
        cell.value = pc.num !== undefined ? pc.num : Number(pc.value) || 0
      } else if (pc.kind === 'boolean') {
        cell.value = pc.value.toLowerCase() === 'true' || pc.value === '1'
      } else if (pc.kind === 'datetime') {
        const dt = parseIsoDateString(pc.value)
        if (dt) {
          cell.value = dateToExcelSerial(dt)
          cell.isDate = true
          cell.style = { numFmt: 'yyyy-mm-dd' }
        } else {
          cell.value = pc.value
        }
      } else {
        cell.value = pc.value
      }

      cells.set(cellKey(pc.r, pc.c), cell)
    }

    const merges: MergeRegion[] = ps.merges.map((m) => ({
      startRow: m.startRow,
      startCol: m.startCol,
      endRow: m.endRow,
      endCol: m.endCol
    }))

    sheets.push({
      id: nextSheetId(),
      name: ps.name || `Sheet${sheets.length + 1}`,
      cells,
      rowCount: Math.max(DEFAULT_MIN_ROWS, maxR + 40),
      colCount: Math.max(DEFAULT_MIN_COLS, maxC + 10),
      colWidths: new Map(),
      rowHeights: new Map(),
      freezeRow: 0,
      freezeCol: 0,
      merges
    })
  }

  if (sheets.length === 0) {
    sheets.push(createEmptySheet('Sheet1'))
  }

  const wb: WorkbookModel = {
    format,
    sheets,
    activeSheetIndex: 0,
    delimiter: ',',
    quoteChar: '"',
    delimitedEol: '\n',
    delimitedTrailingNewline: false,
    isLegacyFormat: format === 'xls' || format === 'xlsb'
  }
  evaluateWorkbookFormulas(wb)
  return wb
}

/**
 * Unified async binary workbook loader handling `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, and `.xls`
 * with automatic fallback to the Rust `calamine` parser when provided.
 */
export async function loadBinaryWorkbook(
  bytes: Uint8Array | null | undefined,
  format: WorkbookFormat,
  fallbackParse?: () => Promise<ParsedWorkbook>
): Promise<WorkbookModel> {
  if (!bytes || bytes.byteLength === 0) {
    return createEmptyWorkbook(format)
  }

  if (format === 'ods') {
    try {
      return parseOdsBytes(bytes)
    } catch (err) {
      if (fallbackParse) {
        const parsed = await fallbackParse()
        return workbookFromParsedBackend(parsed, 'ods')
      }
      throw err
    }
  }

  if (format === 'xls') {
    if (fallbackParse) {
      const parsed = await fallbackParse()
      return workbookFromParsedBackend(parsed, 'xls')
    }
    // Last-chance attempt in case an OOXML file was misnamed .xls
    const model = parseXlsxOrXlsbBytes(bytes, 'xlsx')
    model.format = 'xls'
    model.isLegacyFormat = true
    return model
  }

  if (format === 'xlsb') {
    try {
      return parseXlsxOrXlsbBytes(bytes, 'xlsb')
    } catch (err) {
      if (fallbackParse) {
        const parsed = await fallbackParse()
        return workbookFromParsedBackend(parsed, 'xlsb')
      }
      throw err
    }
  }

  // .xlsx or .xlsm
  try {
    return parseXlsxOrXlsbBytes(bytes, format === 'xlsm' ? 'xlsm' : 'xlsx')
  } catch (err) {
    if (fallbackParse) {
      const parsed = await fallbackParse()
      return workbookFromParsedBackend(parsed, format)
    }
    throw err
  }
}

export function serializeWorkbookToBytes(model: WorkbookModel, targetExt?: string): Uint8Array {
  const ext = (targetExt ?? model.format).replace(/^\./, '').toLowerCase()
  if (ext === 'ods') {
    return serializeOdsBytes(model)
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'psv' || ext === 'tab') {
    const delim: DelimiterChar =
      ext === 'tsv' || ext === 'tab' ? '\t' : ext === 'psv' ? '|' : ','
    const copy: WorkbookModel = { ...model, delimiter: delim }
    return strToU8(serializeDelimitedText(copy))
  }
  return serializeXlsxBytes(model, ext === 'xlsm' ? 'xlsm' : 'xlsx')
}

// ── Format-Preserving CSV / TSV / PSV / TAB Parser & Serializer ──────────────

export function detectDelimitedDialect(
  text: string,
  formatHint: WorkbookFormat = 'csv'
): {
  delimiter: DelimiterChar
  quoteChar: '"' | "'"
  eol: '\n' | '\r\n' | '\r'
  trailingNewline: boolean
} {
  const eol: '\n' | '\r\n' | '\r' = text.includes('\r\n')
    ? '\r\n'
    : text.includes('\r') && !text.includes('\n')
      ? '\r'
      : '\n'
  const trailingNewline = text.endsWith('\n') || text.endsWith('\r')

  const defaultByExt: DelimiterChar =
    formatHint === 'tsv' || formatHint === 'tab'
      ? '\t'
      : formatHint === 'psv'
        ? '|'
        : ','

  if (!text.trim()) {
    return { delimiter: defaultByExt, quoteChar: '"', eol, trailingNewline }
  }

  // Detect quote style (`"` vs `'`) on sample lines
  const sample = text.slice(0, 16384)
  const doubleQuoteMatches = (sample.match(/(?:^|[,;\t|\r\n])\s*"[^"\r\n]*"/g) ?? []).length
  const singleQuoteMatches = (sample.match(/(?:^|[,;\t|\r\n])\s*'[^'\r\n]*'/g) ?? []).length
  const quoteChar: '"' | "'" =
    singleQuoteMatches > doubleQuoteMatches && doubleQuoteMatches === 0 ? "'" : '"'

  // Score candidate delimiters across first 25 non-empty logical lines
  const candidates: DelimiterChar[] =
    formatHint === 'tsv' || formatHint === 'tab'
      ? ['\t', ',', '|', ';']
      : formatHint === 'psv'
        ? ['|', ',', '\t', ';']
        : [',', '\t', '|', ';']

  let bestDelim: DelimiterChar = defaultByExt
  let bestScore = -1

  for (const cand of candidates) {
    const counts = countFieldsPerSampleRow(sample, cand, quoteChar, 25)
    if (counts.length === 0) continue
    const multiColRows = counts.filter((c) => c > 1)
    if (multiColRows.length === 0) continue

    // Frequency of the modal column count (>1) rewards consistent tabular alignment
    const modeMap = new Map<number, number>()
    let maxFreq = 0
    let modalCols = 1
    for (const c of counts) {
      const f = (modeMap.get(c) ?? 0) + 1
      modeMap.set(c, f)
      if (f > maxFreq) {
        maxFreq = f
        modalCols = c
      }
    }
    if (modalCols <= 1) continue
    const consistency = maxFreq / counts.length
    const extBonus = cand === defaultByExt ? 0.15 : 0
    const score = consistency * 10 + Math.min(modalCols, 20) * 0.35 + extBonus
    if (score > bestScore) {
      bestScore = score
      bestDelim = cand
    }
  }

  return { delimiter: bestDelim, quoteChar, eol, trailingNewline }
}

function countFieldsPerSampleRow(
  sample: string,
  delim: string,
  quoteChar: string,
  maxRows: number
): number[] {
  const counts: number[] = []
  let fields = 1
  let inQuotes = false
  let rowHasText = false

  for (let i = 0; i < sample.length && counts.length < maxRows; i++) {
    const ch = sample[i]
    if (inQuotes) {
      if (ch === quoteChar) {
        if (sample[i + 1] === quoteChar) i++
        else inQuotes = false
      }
      continue
    }
    if (ch === quoteChar) {
      inQuotes = true
      rowHasText = true
    } else if (ch === delim) {
      fields++
      rowHasText = true
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && sample[i + 1] === '\n') i++
      if (rowHasText) counts.push(fields)
      fields = 1
      rowHasText = false
    } else if (ch !== ' ') {
      rowHasText = true
    }
  }
  if (rowHasText && counts.length < maxRows) counts.push(fields)
  return counts
}

interface ScannedCsvField {
  value: string
  rawToken: string
  wasQuoted: boolean
}

function scanDelimitedRows(
  text: string,
  delimiter: string,
  quoteChar: string
): ScannedCsvField[][] {
  if (text.length === 0) return []
  const rows: ScannedCsvField[][] = []
  let curRow: ScannedCsvField[] = []
  let i = 0
  const n = text.length

  while (i <= n) {
    if (i === n) {
      // Only push trailing empty field if preceded by a delimiter on this row
      if (curRow.length > 0) {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        rows.push(curRow)
      }
      break
    }

    // Check immediate empty newline at start of line
    if (curRow.length === 0 && (text[i] === '\n' || text[i] === '\r')) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2
      else i++
      // If this was the very final trailing newline of the file, don't append a bogus blank row
      if (i === n) break
      rows.push([{ value: '', rawToken: '', wasQuoted: false }])
      continue
    }

    const tokenStart = i
    // Look ahead past optional leading spaces to see if field is quoted
    let p = i
    while (p < n && text[p] === ' ' && delimiter !== ' ') p++

    if (p < n && text[p] === quoteChar) {
      p++
      let decoded = ''
      let closed = false
      while (p < n) {
        if (text[p] === quoteChar) {
          if (text[p + 1] === quoteChar) {
            decoded += quoteChar
            p += 2
            continue
          }
          p++
          closed = true
          break
        }
        decoded += text[p++]
      }
      // Consume any trailing spaces before delimiter/EOL
      while (p < n && text[p] !== delimiter && text[p] !== '\r' && text[p] !== '\n') {
        if (!closed) decoded += text[p]
        p++
      }
      const rawToken = text.slice(tokenStart, p)
      curRow.push({ value: decoded, rawToken, wasQuoted: true })
      i = p
    } else {
      let end = i
      while (end < n && text[end] !== delimiter && text[end] !== '\r' && text[end] !== '\n') {
        end++
      }
      const rawToken = text.slice(tokenStart, end)
      curRow.push({ value: rawToken, rawToken, wasQuoted: false })
      i = end
    }

    if (i < n && text[i] === delimiter) {
      i++
      if (i === n) {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        rows.push(curRow)
        curRow = []
        break
      }
      if (text[i] === '\r' || text[i] === '\n') {
        curRow.push({ value: '', rawToken: '', wasQuoted: false })
        if (text[i] === '\r' && text[i + 1] === '\n') i += 2
        else i++
        rows.push(curRow)
        curRow = []
        if (i === n) break
      }
    } else if (i < n && (text[i] === '\r' || text[i] === '\n')) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2
      else i++
      rows.push(curRow)
      curRow = []
      if (i === n) break
    } else if (i === n) {
      rows.push(curRow)
      curRow = []
      break
    }
  }

  return rows
}

const STRICT_CSV_NUM_RE = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

function classifyCsvField(field: ScannedCsvField): CellData | null {
  const { value, rawToken, wasQuoted } = field
  if (!wasQuoted && value === '') {
    return null
  }
  if (wasQuoted) {
    // Quoted fields stay strings (preserving leading zeros, IDs, or empty quoted strings)
    return { value, rawToken }
  }

  const trimmed = value.trim()
  if (trimmed === '') {
    return { value, rawToken }
  }

  if (trimmed.startsWith('=') && trimmed.length > 1) {
    return {
      value: null,
      formula: trimmed.slice(1),
      rawToken
    }
  }

  if (trimmed.toLowerCase() === 'true') {
    return { value: true, rawToken }
  }
  if (trimmed.toLowerCase() === 'false') {
    return { value: false, rawToken }
  }

  // Strict number check: never turn leading-zero strings like "0042" or "0123" into numbers!
  if (STRICT_CSV_NUM_RE.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) {
      return { value: n, rawToken }
    }
  }

  return { value, rawToken }
}

export function parseDelimitedText(
  text: string,
  format: WorkbookFormat = 'csv',
  sheetName = 'Sheet1',
  explicitDelimiter?: DelimiterChar
): WorkbookModel {
  const dialect = detectDelimitedDialect(text, format)
  const delimiter = explicitDelimiter ?? dialect.delimiter
  const scanned = scanDelimitedRows(text, delimiter, dialect.quoteChar)

  const cells = new Map<string, CellData>()
  let maxR = Math.max(0, scanned.length - 1)
  let maxC = 0

  for (let r = 0; r < scanned.length; r++) {
    const row = scanned[r]
    if (row.length - 1 > maxC) maxC = row.length - 1
    for (let c = 0; c < row.length; c++) {
      const cell = classifyCsvField(row[c])
      if (cell) {
        cells.set(cellKey(r, c), cell)
      }
    }
  }

  const sheet: SheetData = {
    id: nextSheetId(),
    name: sheetName,
    cells,
    rowCount: Math.max(DEFAULT_MIN_ROWS, maxR + 40),
    colCount: Math.max(DEFAULT_MIN_COLS, maxC + 10),
    colWidths: new Map(),
    rowHeights: new Map(),
    freezeRow: 0,
    freezeCol: 0,
    merges: []
  }

  const wb: WorkbookModel = {
    format,
    sheets: [sheet],
    activeSheetIndex: 0,
    delimiter,
    quoteChar: dialect.quoteChar,
    delimitedEol: '\n', // EditorDocument canonicalizes in-memory text to LF ('\n')
    delimitedTrailingNewline: dialect.trailingNewline,
    isLegacyFormat: false
  }
  evaluateWorkbookFormulas(wb)
  return wb
}

/**
 * Serializes the active sheet of `model` to delimited text, preserving `cell.rawToken`
 * verbatim on every untouched cell and cleanly quoting/formatting modified cells.
 */
export function serializeDelimitedText(model: WorkbookModel): string {
  const sheet = model.sheets[model.activeSheetIndex] ?? model.sheets[0]
  if (!sheet) return ''

  let maxRow = -1
  let maxCol = -1
  const rowMaxCol = new Map<number, number>()

  for (const [key, cell] of sheet.cells) {
    const hasRaw = cell.rawToken !== undefined
    if (!hasRaw && (cell.value === null || cell.value === '') && cell.formula === undefined) {
      continue
    }
    const { r, c } = parseCellKey(key)
    if (r > maxRow) maxRow = r
    if (c > maxCol) maxCol = c
    const prev = rowMaxCol.get(r) ?? -1
    if (c > prev) rowMaxCol.set(r, c)
  }

  if (maxRow < 0 || maxCol < 0) return ''

  const delim = model.delimiter
  const quote = model.quoteChar
  const lines: string[] = []

  // Determine uniform table column count from row 0 / modal width while preserving jagged untouched rows
  const headerCols = (rowMaxCol.get(0) ?? -1) + 1
  const minCols = Math.max(headerCols, maxCol + 1)

  for (let r = 0; r <= maxRow; r++) {
    const rMax = rowMaxCol.get(r)
    // If an untouched row originally had a specific width, keep its width unless cells were added right of it
    const rowEndCol = rMax !== undefined ? Math.max(rMax, minCols - 1) : minCols - 1
    if (rMax === undefined && lines.length > 0) {
      // Completely blank interior line
      lines.push(delim.repeat(Math.max(0, minCols - 1)))
      continue
    }
    const fields: string[] = []
    for (let c = 0; c <= rowEndCol; c++) {
      const cell = sheet.cells.get(cellKey(r, c))
      if (!cell) {
        fields.push('')
        continue
      }
      if (cell.rawToken !== undefined) {
        fields.push(cell.rawToken)
        continue
      }
      if (cell.formula !== undefined) {
        // Formula cells in CSV serialize their computed value unless user explicitly prefixed quote
        const text = formatCellDisplay(cell)
        fields.push(escapeDelimitedField(text, delim, quote))
        continue
      }
      const text = formatCellDisplay(cell)
      fields.push(escapeDelimitedField(text, delim, quote))
    }
    lines.push(fields.join(delim))
  }

  const joined = lines.join('\n')
  return model.delimitedTrailingNewline && joined.length > 0 ? `${joined}\n` : joined
}

/**
 * Drops cached `rawToken` on all cells when the user deliberately changes the CSV delimiter
 * (e.g. converting Comma `,` -> Tab `\t` in the `Aa` menu).
 */
export function clearDelimitedRawTokens(sheet: SheetData): void {
  for (const cell of sheet.cells.values()) {
    delete cell.rawToken
  }
}
