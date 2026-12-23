// Clean RTF 1.9 Lexer, Parser & Lossless Serializer (`ctx.doc.kind === 'text'`).
// Supports character & paragraph formatting, font & color tables, headings, lists,
// hyperlinks (`HYPERLINK`), tracked changes (`\revised` / `\deleted`), page breaks,
// embedded PNG/JPEG pictures, headers/footers, RTF tables (`\trowd...\cell...\row`),
// `\'hh` hex bytes, and `\uN` signed 16-bit & surrogate-pair Unicode escapes (including CJK!).

import {
  bytesToDataUrl,
  createBlankRichDocument,
  createDefaultPageSetup,
  normalizeHex6,
  pageDimensionsPt,
  parseDataUrl,
  ptToTwips,
  twipsToPt,
  type DocJson,
  type PageSetup,
  type RichDocument
} from './model.ts'

// Windows-1252 lookup for 0x80..0x9F single-byte hex escapes
const CP1252_80_9F: Record<number, number> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178
}

const RTF_HIGHLIGHT_PALETTE: Record<number, string> = {
  1: '#000000',
  2: '#BFDBFE',
  3: '#A5F3FC',
  4: '#BBF7D0',
  5: '#F5D0FE',
  6: '#FECACA',
  7: '#FEF08A',
  8: '#FFFFFF',
  9: '#93C5FD',
  10: '#67E8F9',
  11: '#86EFAC',
  12: '#E879F9',
  13: '#FCA5A5',
  14: '#FDE047',
  15: '#D1D5DB',
  16: '#E5E7EB'
}

interface RtfCharState {
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  subscript: boolean
  superscript: boolean
  fontIndex: number | null
  fontSizeHalfPt: number | null
  colorIndex: number
  highlightIndex: number
  revised: boolean
  deleted: boolean
  revAuthorIndex: number
  ucSkip: number
}

interface RtfParaState {
  align: 'left' | 'center' | 'right' | 'justify' | null
  indentTwips: number
  outlineLevel: number | null
  inTable: boolean
  isQuote: boolean
  isCode: boolean
  listKind: 'bullet' | 'ordered' | 'task-unchecked' | 'task-checked' | null
  shadingColorIndex: number
}

type RtfDest =
  | 'body'
  | 'ignore'
  | 'fonttbl'
  | 'colortbl'
  | 'revtbl'
  | 'header'
  | 'footer'
  | 'fldinst'
  | 'pict'

interface RtfGroupFrame {
  char: RtfCharState
  para: RtfParaState
  dest: RtfDest
  linkHref: string | null
  fontEntryNum: number | null
  fontEntryBuf: string
  pictMime: string | null
  pictWidthTwips: number
  pictHeightTwips: number
  pictHex: string[]
}

function defaultCharState(): RtfCharState {
  return {
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    subscript: false,
    superscript: false,
    fontIndex: null,
    fontSizeHalfPt: null,
    colorIndex: 0,
    highlightIndex: 0,
    revised: false,
    deleted: false,
    revAuthorIndex: 0,
    ucSkip: 1
  }
}

function defaultParaState(): RtfParaState {
  return {
    align: null,
    indentTwips: 0,
    outlineLevel: null,
    inTable: false,
    isQuote: false,
    isCode: false,
    listKind: null,
    shadingColorIndex: 0
  }
}

function decodeByteBuffer(bytes: number[], codepage: number): string {
  if (bytes.length === 0) return ''
  const u8 = new Uint8Array(bytes)
  if (codepage === 65001) {
    return new TextDecoder('utf-8', { fatal: false }).decode(u8)
  }
  if (codepage === 936) {
    try {
      return new TextDecoder('gbk', { fatal: false }).decode(u8)
    } catch {
      // fallback below
    }
  }
  let out = ''
  for (const b of u8) {
    if (b >= 0x80 && b <= 0x9f && CP1252_80_9F[b]) {
      out += String.fromCharCode(CP1252_80_9F[b])
    } else {
      out += String.fromCharCode(b)
    }
  }
  return out
}

export function parseRtfText(rtf: string): RichDocument {
  if (!rtf || !rtf.trim()) {
    return createBlankRichDocument()
  }

  // If plain text (not RTF) was opened with .rtf extension, hydrate paragraphs gracefully
  if (!rtf.trimStart().startsWith('{\\rtf')) {
    const paras = rtf.split(/\r?\n/).map((line) => ({
      type: 'paragraph',
      ...(line ? { content: [{ type: 'text', text: line }] } : {})
    }))
    return {
      content: { type: 'doc', content: paras.length > 0 ? paras : [{ type: 'paragraph' }] },
      pageSetup: createDefaultPageSetup(),
      headerText: '',
      footerText: '',
      comments: []
    }
  }

  const pageSetup: PageSetup = createDefaultPageSetup()
  let paperWTwips = 11906
  let paperHTwips = 16838
  let isLandscape = false
  let codepage = 1252

  const fontTable = new Map<number, string>()
  const colorTable: Array<string | null> = []
  let curRed: number | null = null
  let curGreen: number | null = null
  let curBlue: number | null = null
  let colorSawComponent = false

  const revAuthors: string[] = ['Author']
  let revAuthorBuf = ''

  let headerBuf = ''
  let footerBuf = ''
  let fldInstBuf = ''
  let pendingFieldHref: string | null = null

  const topBlocks: DocJson[] = []
  let currentRuns: DocJson[] = []

  // Table accumulator
  let currentRowCells: Array<{ blocks: DocJson[]; bgHex: string | null }> = []
  let currentCellBlocks: DocJson[] = []
  let pendingCellBgs: Array<string | null> = []
  let cellBgCursor = 0
  let pendingTableRows: DocJson[] = []

  const flushPendingTable = (): void => {
    if (pendingTableRows.length > 0) {
      topBlocks.push({ type: 'table', content: pendingTableRows })
      pendingTableRows = []
    }
  }

  const stack: RtfGroupFrame[] = [
    {
      char: defaultCharState(),
      para: defaultParaState(),
      dest: 'body',
      linkHref: null,
      fontEntryNum: null,
      fontEntryBuf: '',
      pictMime: null,
      pictWidthTwips: 0,
      pictHeightTwips: 0,
      pictHex: []
    }
  ]

  const top = (): RtfGroupFrame => stack[stack.length - 1]

  const buildCurrentMarks = (frame: RtfGroupFrame): Array<{ type: string; attrs?: Record<string, unknown> }> => {
    const c = frame.char
    const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = []
    const fam = c.fontIndex !== null ? fontTable.get(c.fontIndex) : undefined
    const isMonoCode = !!fam && /consolas|courier|cascadia|mono|menlo/i.test(fam) && !frame.para.isCode

    if (c.bold) marks.push({ type: 'bold' })
    if (c.italic) marks.push({ type: 'italic' })
    if (c.underline) marks.push({ type: 'underline' })
    if (c.strike) marks.push({ type: 'strike' })
    if (isMonoCode) marks.push({ type: 'code' })
    if (c.subscript) marks.push({ type: 'subscript' })
    if (c.superscript) marks.push({ type: 'superscript' })

    const ts: Record<string, unknown> = {}
    if (c.colorIndex > 0 && colorTable[c.colorIndex]) {
      ts.color = colorTable[c.colorIndex]
    }
    if (fam && !isMonoCode) {
      ts.fontFamily = fam
    }
    if (c.fontSizeHalfPt && c.fontSizeHalfPt > 0) {
      const pt = Math.round((c.fontSizeHalfPt / 2) * 10) / 10
      ts.fontSize = `${pt}pt`
    }
    if (Object.keys(ts).length > 0) marks.push({ type: 'textStyle', attrs: ts })

    if (c.highlightIndex > 0) {
      const hiColor = colorTable[c.highlightIndex] || RTF_HIGHLIGHT_PALETTE[c.highlightIndex] || '#FEF08A'
      marks.push({ type: 'highlight', attrs: { color: hiColor } })
    }

    if (frame.linkHref) {
      marks.push({ type: 'link', attrs: { href: frame.linkHref } })
    }

    const author = revAuthors[c.revAuthorIndex] || 'Author'
    if (c.revised) {
      marks.push({ type: 'trackInsertion', attrs: { id: `rtf-ins-${topBlocks.length}`, author, date: '' } })
    }
    if (c.deleted) {
      marks.push({ type: 'trackDeletion', attrs: { id: `rtf-del-${topBlocks.length}`, author, date: '' } })
    }

    return marks
  }

  const emitBodyText = (txt: string): void => {
    if (!txt) return
    const f = top()
    if (f.dest === 'header') {
      headerBuf += txt
      return
    }
    if (f.dest === 'footer') {
      footerBuf += txt
      return
    }
    if (f.dest === 'fldinst') {
      fldInstBuf += txt
      return
    }
    if (f.dest === 'fonttbl') {
      f.fontEntryBuf += txt
      return
    }
    if (f.dest === 'colortbl') {
      for (const ch of txt) {
        if (ch === ';') {
          if (colorSawComponent || curRed !== null || curGreen !== null || curBlue !== null) {
            const to2 = (n: number | null): string => Math.max(0, Math.min(255, n ?? 0)).toString(16).padStart(2, '0')
            colorTable.push(`#${to2(curRed)}${to2(curGreen)}${to2(curBlue)}`.toUpperCase())
          } else {
            colorTable.push(null) // auto entry
          }
          curRed = null
          curGreen = null
          curBlue = null
          colorSawComponent = false
        }
      }
      return
    }
    if (f.dest === 'revtbl') {
      for (const ch of txt) {
        if (ch === ';') {
          const clean = revAuthorBuf.trim()
          if (clean) revAuthors.push(clean)
          revAuthorBuf = ''
        } else {
          revAuthorBuf += ch
        }
      }
      return
    }
    if (f.dest === 'pict') {
      const hexClean = txt.replace(/[^0-9a-fA-F]/g, '')
      if (hexClean) f.pictHex.push(hexClean)
      return
    }
    if (f.dest !== 'body') return

    const marks = buildCurrentMarks(f)
    const prev = currentRuns[currentRuns.length - 1]
    if (prev && prev.type === 'text' && JSON.stringify(prev.marks ?? []) === JSON.stringify(marks)) {
      prev.text = (prev.text ?? '') + txt
    } else {
      currentRuns.push({
        type: 'text',
        text: txt,
        ...(marks.length > 0 ? { marks } : {})
      })
    }
  }

  const buildParagraphFromCurrent = (): DocJson => {
    const p = top().para
    let runs = currentRuns
    currentRuns = []

    // Recognize list prefix markers emitted by our RTF serializer or Word RTF
    let listKind = p.listKind
    if (!listKind && runs.length > 0 && runs[0].type === 'text' && runs[0].text) {
      const t0 = runs[0].text
      if (/^•\s+/.test(t0)) {
        listKind = 'bullet'
        runs[0] = { ...runs[0], text: t0.replace(/^•\s+/, '') }
      } else if (/^☐\s+/.test(t0)) {
        listKind = 'task-unchecked'
        runs[0] = { ...runs[0], text: t0.replace(/^☐\s+/, '') }
      } else if (/^☑\s+/.test(t0)) {
        listKind = 'task-checked'
        runs[0] = { ...runs[0], text: t0.replace(/^☑\s+/, '') }
      }
      if (runs[0] && runs[0].type === 'text' && !runs[0].text) runs.shift()
    }

    if (p.outlineLevel !== null && p.outlineLevel >= 0 && p.outlineLevel <= 5) {
      const hAttrs: Record<string, unknown> = { level: p.outlineLevel + 1 }
      if (p.align) hAttrs.textAlign = p.align
      return {
        type: 'heading',
        attrs: hAttrs,
        ...(runs.length > 0 ? { content: runs } : {})
      }
    }

    const pAttrs: Record<string, unknown> = {}
    if (p.align) pAttrs.textAlign = p.align
    if (p.indentTwips > 0 && !listKind && !p.isQuote) {
      pAttrs.indent = Math.min(8, Math.round(p.indentTwips / 720))
    }
    if (p.shadingColorIndex > 0 && colorTable[p.shadingColorIndex]) {
      pAttrs.shading = colorTable[p.shadingColorIndex]
    }

    const basePara: DocJson = {
      type: 'paragraph',
      ...(Object.keys(pAttrs).length > 0 ? { attrs: pAttrs } : {}),
      ...(runs.length > 0 ? { content: runs } : {})
    }

    if (p.isCode) {
      const codeStr = runs.map((r) => (r.type === 'hardBreak' ? '\n' : (r.text ?? ''))).join('')
      return {
        type: 'codeBlock',
        content: codeStr ? [{ type: 'text', text: codeStr }] : []
      }
    }
    if (p.isQuote) {
      return { type: 'blockquote', content: [basePara] }
    }
    if (listKind === 'bullet' || listKind === 'ordered') {
      return {
        type: listKind === 'ordered' ? 'orderedList' : 'bulletList',
        content: [{ type: 'listItem', content: [basePara] }]
      }
    }
    if (listKind === 'task-checked' || listKind === 'task-unchecked') {
      return {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: listKind === 'task-checked' },
            content: [basePara]
          }
        ]
      }
    }
    return basePara
  }

  const pushBlockToTarget = (target: DocJson[], block: DocJson): void => {
    const prev = target[target.length - 1]
    // Coalesce adjacent lists, blockquotes, and code blocks
    if (
      prev &&
      (block.type === 'bulletList' || block.type === 'orderedList' || block.type === 'taskList') &&
      prev.type === block.type
    ) {
      prev.content = [...(prev.content ?? []), ...(block.content ?? [])]
      return
    }
    if (prev && block.type === 'blockquote' && prev.type === 'blockquote') {
      prev.content = [...(prev.content ?? []), ...(block.content ?? [])]
      return
    }
    if (prev && block.type === 'codeBlock' && prev.type === 'codeBlock') {
      const a = prev.content?.[0]?.text ?? ''
      const b = block.content?.[0]?.text ?? ''
      prev.content = [{ type: 'text', text: `${a}\n${b}` }]
      return
    }
    target.push(block)
  }

  const finishParagraph = (): void => {
    const f = top()
    if (f.dest === 'header') {
      headerBuf += '\n'
      return
    }
    if (f.dest === 'footer') {
      footerBuf += '\n'
      return
    }
    if (f.dest !== 'body') return

    const block = buildParagraphFromCurrent()
    if (f.para.inTable) {
      pushBlockToTarget(currentCellBlocks, block)
    } else {
      flushPendingTable()
      pushBlockToTarget(topBlocks, block)
    }
  }

  const finishTableCell = (): void => {
    if (currentRuns.length > 0 || currentCellBlocks.length === 0) {
      const block = buildParagraphFromCurrent()
      pushBlockToTarget(currentCellBlocks, block)
    }
    const bgHex = pendingCellBgs[cellBgCursor] ?? null
    cellBgCursor++
    currentRowCells.push({
      blocks: currentCellBlocks.length > 0 ? currentCellBlocks : [{ type: 'paragraph' }],
      bgHex
    })
    currentCellBlocks = []
  }

  const finishTableRow = (): void => {
    if (currentRuns.length > 0 || currentCellBlocks.length > 0) {
      finishTableCell()
    }
    if (currentRowCells.length > 0) {
      const isHeader = pendingTableRows.length === 0 && currentRowCells.every((c) => c.bgHex === '#F3F1ED')
      const cells: DocJson[] = currentRowCells.map((c) => ({
        type: isHeader ? 'tableHeader' : 'tableCell',
        ...(c.bgHex && !isHeader ? { attrs: { backgroundColor: c.bgHex } } : {}),
        content: c.blocks
      }))
      pendingTableRows.push({ type: 'tableRow', content: cells })
      currentRowCells = []
    }
    pendingCellBgs = []
    cellBgCursor = 0
  }

  // Main RTF Lexer Loop
  const len = rtf.length
  let i = 0
  let pendingHexBytes: number[] = []
  let starNextDest = false

  const flushHexBytes = (): void => {
    if (pendingHexBytes.length > 0) {
      const decoded = decodeByteBuffer(pendingHexBytes, codepage)
      pendingHexBytes = []
      emitBodyText(decoded)
    }
  }

  while (i < len) {
    const ch = rtf[i]

    if (ch !== '\\' || rtf[i + 1] !== "'") {
      flushHexBytes()
    }

    if (ch === '{') {
      const cur = top()
      stack.push({
        char: { ...cur.char },
        para: { ...cur.para },
        dest: cur.dest,
        linkHref: cur.linkHref,
        fontEntryNum: cur.fontEntryNum,
        fontEntryBuf: '',
        pictMime: null,
        pictWidthTwips: 0,
        pictHeightTwips: 0,
        pictHex: []
      })
      starNextDest = false
      i++
      continue
    }

    if (ch === '}') {
      const popped = stack.pop()
      if (stack.length === 0) {
        stack.push({
          char: defaultCharState(),
          para: defaultParaState(),
          dest: 'body',
          linkHref: null,
          fontEntryNum: null,
          fontEntryBuf: '',
          pictMime: null,
          pictWidthTwips: 0,
          pictHeightTwips: 0,
          pictHex: []
        })
        break
      }
      if (popped) {
        if (popped.dest === 'fonttbl' && popped.fontEntryNum !== null) {
          const cleanName = popped.fontEntryBuf.replace(/;+$/, '').trim()
          if (cleanName) fontTable.set(popped.fontEntryNum, cleanName)
        } else if (popped.dest === 'fldinst') {
          const hm = /HYPERLINK\s+"?([^"\s}]+)"?/i.exec(fldInstBuf)
          if (hm) pendingFieldHref = hm[1]
          fldInstBuf = ''
        } else if (popped.dest === 'pict' && popped.pictMime && popped.pictHex.length > 0) {
          const hexStr = popped.pictHex.join('')
          const byteLen = Math.floor(hexStr.length / 2)
          if (byteLen > 0) {
            const imgBytes = new Uint8Array(byteLen)
            for (let b = 0; b < byteLen; b++) {
              imgBytes[b] = parseInt(hexStr.slice(b * 2, b * 2 + 2), 16)
            }
            const dataUrl = bytesToDataUrl(imgBytes, popped.pictMime)
            const wPx =
              popped.pictWidthTwips > 0 ? Math.round((twipsToPt(popped.pictWidthTwips) * 96) / 72) : undefined
            const hPx =
              popped.pictHeightTwips > 0 ? Math.round((twipsToPt(popped.pictHeightTwips) * 96) / 72) : undefined
            if (currentRuns.length > 0) finishParagraph()
            flushPendingTable()
            topBlocks.push({
              type: 'image',
              attrs: {
                src: dataUrl,
                ...(wPx ? { width: wPx } : {}),
                ...(hPx ? { height: hPx } : {})
              }
            })
          }
        }
      }
      starNextDest = false
      i++
      continue
    }

    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }

    if (ch !== '\\') {
      emitBodyText(ch)
      i++
      continue
    }

    // Backslash control sequence
    i++
    if (i >= len) break
    const next = rtf[i]

    if (next === '\\' || next === '{' || next === '}') {
      emitBodyText(next)
      i++
      continue
    }
    if (next === '~') {
      emitBodyText('\u00a0')
      i++
      continue
    }
    if (next === '_') {
      emitBodyText('\u2011')
      i++
      continue
    }
    if (next === '-') {
      i++
      continue
    }
    if (next === '\r' || next === '\n') {
      finishParagraph()
      i++
      continue
    }
    if (next === '*') {
      starNextDest = true
      i++
      continue
    }
    if (next === "'") {
      const hex = rtf.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        pendingHexBytes.push(parseInt(hex, 16))
        i += 3
      } else {
        i++
      }
      continue
    }

    // Control word `\word[-]N[ ]`
    const wordStart = i
    while (i < len && ((rtf[i] >= 'a' && rtf[i] <= 'z') || (rtf[i] >= 'A' && rtf[i] <= 'Z'))) {
      i++
    }
    const word = rtf.slice(wordStart, i)
    if (!word) {
      i++
      continue
    }

    let param: number | null = null
    const numStart = i
    if (i < len && (rtf[i] === '-' || (rtf[i] >= '0' && rtf[i] <= '9'))) {
      if (rtf[i] === '-') i++
      while (i < len && rtf[i] >= '0' && rtf[i] <= '9') i++
      const parsed = parseInt(rtf.slice(numStart, i), 10)
      if (Number.isFinite(parsed)) param = parsed
    }

    // Optional single space delimiter belongs to the control word
    if (i < len && rtf[i] === ' ') i++

    const frame = top()

    // Destination switches
    if (word === 'fonttbl') {
      frame.dest = 'fonttbl'
      starNextDest = false
      continue
    }
    if (word === 'colortbl') {
      frame.dest = 'colortbl'
      starNextDest = false
      continue
    }
    if (word === 'revtbl') {
      frame.dest = 'revtbl'
      starNextDest = false
      continue
    }
    if (word === 'header' || word === 'headerl' || word === 'headerr') {
      frame.dest = 'header'
      headerBuf = ''
      starNextDest = false
      continue
    }
    if (word === 'footer' || word === 'footerl' || word === 'footerr') {
      frame.dest = 'footer'
      footerBuf = ''
      starNextDest = false
      continue
    }
    if (word === 'fldinst') {
      frame.dest = 'fldinst'
      fldInstBuf = ''
      starNextDest = false
      continue
    }
    if (word === 'fldrslt') {
      frame.dest = 'body'
      if (pendingFieldHref) {
        frame.linkHref = pendingFieldHref
        pendingFieldHref = null
      }
      starNextDest = false
      continue
    }
    if (word === 'pict') {
      frame.dest = 'pict'
      starNextDest = false
      continue
    }
    if (
      word === 'stylesheet' ||
      word === 'info' ||
      word === 'listtable' ||
      word === 'listoverridetable' ||
      word === 'generator' ||
      word === 'themedata' ||
      word === 'colorschememapping' ||
      word === 'datastore' ||
      word === 'latentstyles' ||
      word === 'pntext' ||
      word === 'listtext'
    ) {
      frame.dest = 'ignore'
      starNextDest = false
      continue
    }
    if (starNextDest) {
      frame.dest = 'ignore'
      starNextDest = false
      continue
    }

    // Unicode character escape `\uN` (+ skip `ucSkip` fallback bytes/chars)
    if (word === 'u' && param !== null) {
      let codeUnit = param < 0 ? param + 65536 : param
      let skip = frame.char.ucSkip
      const skipFallback = (): void => {
        for (let s = 0; s < skip && i < len; s++) {
          if (rtf[i] === '\\' && rtf[i + 1] === "'") {
            i += 4
          } else if (rtf[i] !== '{' && rtf[i] !== '}' && rtf[i] !== '\\') {
            i++
          } else {
            break
          }
        }
      }
      skipFallback()

      // Check for low surrogate immediately following (`\uN`) for astral emoji/CJK
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
        const m = /^\\u(-?\d+) ?/.exec(rtf.slice(i, i + 16))
        if (m) {
          let low = parseInt(m[1], 10)
          if (low < 0) low += 65536
          if (low >= 0xdc00 && low <= 0xdfff) {
            i += m[0].length
            skipFallback()
            const cp = (codeUnit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000
            emitBodyText(String.fromCodePoint(cp))
            continue
          }
        }
      }

      emitBodyText(String.fromCharCode(codeUnit))
      continue
    }

    if (word === 'uc' && param !== null) {
      frame.char.ucSkip = Math.max(0, param)
      continue
    }

    if (word === 'ansicpg' && param !== null) {
      codepage = param
      continue
    }

    // Destination-specific words
    if (frame.dest === 'fonttbl') {
      if (word === 'f' && param !== null) {
        frame.fontEntryNum = param
      }
      continue
    }
    if (frame.dest === 'colortbl') {
      if (word === 'red') {
        curRed = param ?? 0
        colorSawComponent = true
      } else if (word === 'green') {
        curGreen = param ?? 0
        colorSawComponent = true
      } else if (word === 'blue') {
        curBlue = param ?? 0
        colorSawComponent = true
      }
      continue
    }
    if (frame.dest === 'pict') {
      if (word === 'pngblip') frame.pictMime = 'image/png'
      else if (word === 'jpegblip') frame.pictMime = 'image/jpeg'
      else if (word === 'picwgoal' && param) frame.pictWidthTwips = param
      else if (word === 'pichgoal' && param) frame.pictHeightTwips = param
      continue
    }
    if (frame.dest === 'ignore') {
      continue
    }

    // Page setup controls
    if (word === 'paperw' && param) {
      paperWTwips = param
      continue
    }
    if (word === 'paperh' && param) {
      paperHTwips = param
      continue
    }
    if (word === 'landscape') {
      isLandscape = param !== 0
      continue
    }
    if (word === 'margt' && param !== null) {
      pageSetup.marginsPt.top = Math.max(18, twipsToPt(param))
      continue
    }
    if (word === 'margr' && param !== null) {
      pageSetup.marginsPt.right = Math.max(18, twipsToPt(param))
      continue
    }
    if (word === 'margb' && param !== null) {
      pageSetup.marginsPt.bottom = Math.max(18, twipsToPt(param))
      continue
    }
    if (word === 'margl' && param !== null) {
      pageSetup.marginsPt.left = Math.max(18, twipsToPt(param))
      continue
    }

    // Paragraph & break controls
    if (word === 'pard') {
      frame.para = defaultParaState()
      continue
    }
    if (word === 'plain') {
      const keepUc = frame.char.ucSkip
      frame.char = { ...defaultCharState(), ucSkip: keepUc }
      continue
    }
    if (word === 'par') {
      finishParagraph()
      continue
    }
    if (word === 'line') {
      if (frame.dest === 'body') currentRuns.push({ type: 'hardBreak' })
      continue
    }
    if (word === 'page') {
      if (frame.dest === 'body') {
        if (currentRuns.length > 0) finishParagraph()
        flushPendingTable()
        topBlocks.push({ type: 'pageBreak' })
      }
      continue
    }
    if (word === 'tab') {
      emitBodyText('\t')
      continue
    }
    if (word === 'bullet') {
      emitBodyText('•')
      continue
    }
    if (word === 'endash') {
      emitBodyText('\u2013')
      continue
    }
    if (word === 'emdash') {
      emitBodyText('\u2014')
      continue
    }
    if (word === 'lquote') {
      emitBodyText('\u2018')
      continue
    }
    if (word === 'rquote') {
      emitBodyText('\u2019')
      continue
    }
    if (word === 'ldblquote') {
      emitBodyText('\u201c')
      continue
    }
    if (word === 'rdblquote') {
      emitBodyText('\u201d')
      continue
    }

    // Alignment, indent, outline level, custom semantic hints
    if (word === 'ql') frame.para.align = 'left'
    else if (word === 'qc') frame.para.align = 'center'
    else if (word === 'qr') frame.para.align = 'right'
    else if (word === 'qj') frame.para.align = 'justify'
    else if (word === 'li' && param !== null) frame.para.indentTwips = Math.max(0, param)
    else if (word === 'outlinelevel' && param !== null) {
      frame.para.outlineLevel = param >= 0 && param <= 5 ? param : null
    } else if (word === 's' && param !== null && param >= 1 && param <= 6 && frame.para.outlineLevel === null) {
      // Standard RTF \s1..\s6 heading styles when outlinelevel wasn't explicitly set
      frame.para.outlineLevel = param - 1
    } else if (word === 'cbpat' && param !== null) {
      frame.para.shadingColorIndex = param
    } else if (word === 'bynderyquote') {
      frame.para.isQuote = param !== 0
    } else if (word === 'bynderycode') {
      frame.para.isCode = param !== 0
    } else if (word === 'bynderylist' && param !== null) {
      frame.para.listKind =
        param === 1
          ? 'bullet'
          : param === 2
            ? 'ordered'
            : param === 3
              ? 'task-unchecked'
              : param === 4
                ? 'task-checked'
                : null
    } else if (word === 'bynderyhr') {
      if (currentRuns.length > 0) finishParagraph()
      flushPendingTable()
      topBlocks.push({ type: 'horizontalRule' })
    }

    // Table controls
    else if (word === 'trowd') {
      if (currentRowCells.length === 0) {
        pendingCellBgs = []
        cellBgCursor = 0
      }
    } else if (word === 'clcbpat' && param !== null) {
      if (currentRowCells.length === 0) {
        const col = colorTable[param] ?? null
        pendingCellBgs.push(col)
      }
    } else if (word === 'cellx') {
      if (currentRowCells.length === 0 && pendingCellBgs.length <= cellBgCursor + currentRowCells.length) {
        pendingCellBgs.push(null)
      }
    } else if (word === 'intbl') {
      frame.para.inTable = true
    } else if (word === 'cell') {
      frame.para.inTable = true
      finishTableCell()
    } else if (word === 'row') {
      finishTableRow()
      frame.para.inTable = false
    }

    // Character formatting controls
    else if (word === 'b') frame.char.bold = param !== 0
    else if (word === 'i') frame.char.italic = param !== 0
    else if (word === 'ul') frame.char.underline = param !== 0
    else if (word === 'ulnone') frame.char.underline = false
    else if (word === 'strike' || word === 'striked') frame.char.strike = param !== 0
    else if (word === 'sub') {
      frame.char.subscript = param !== 0
      if (frame.char.subscript) frame.char.superscript = false
    } else if (word === 'super') {
      frame.char.superscript = param !== 0
      if (frame.char.superscript) frame.char.subscript = false
    } else if (word === 'nosupersub') {
      frame.char.subscript = false
      frame.char.superscript = false
    } else if (word === 'f' && param !== null) frame.char.fontIndex = param
    else if (word === 'fs' && param !== null) frame.char.fontSizeHalfPt = param
    else if (word === 'cf' && param !== null) frame.char.colorIndex = param
    else if ((word === 'highlight' || word === 'chcbpat') && param !== null) frame.char.highlightIndex = param
    else if (word === 'revised') frame.char.revised = param !== 0
    else if (word === 'deleted') frame.char.deleted = param !== 0
    else if ((word === 'revauth' || word === 'revauthdel') && param !== null) frame.char.revAuthorIndex = param
  }

  flushHexBytes()
  if (currentRuns.length > 0) {
    finishParagraph()
  }
  flushPendingTable()

  if (isLandscape || paperWTwips > paperHTwips) {
    pageSetup.orientation = 'landscape'
  }
  const shortSide = Math.min(paperWTwips, paperHTwips)
  pageSetup.size = Math.abs(shortSide - 12240) < Math.abs(shortSide - 11906) ? 'Letter' : 'A4'

  if (topBlocks.length === 0) {
    topBlocks.push({ type: 'paragraph' })
  }

  return {
    content: { type: 'doc', content: topBlocks },
    pageSetup,
    headerText: headerBuf.trim(),
    footerText: footerBuf.trim(),
    comments: []
  }
}

// ---------------------------------------------------------------------------
// Lossless RTF 1.9 Serializer (with `\uN?` Unicode & CJK / Surrogate support)
// ---------------------------------------------------------------------------

function escapeRtfText(text: string): string {
  const out: string[] = []
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x5c /* \ */) out.push('\\\\')
    else if (code === 0x7b /* { */) out.push('\\{')
    else if (code === 0x7d /* } */) out.push('\\}')
    else if (code === 0x09 /* \t */) out.push('\\tab ')
    else if (code === 0x0a /* \n */) out.push('\\line ')
    else if (code >= 0x20 && code <= 0x7e) out.push(text[i])
    else {
      // Signed 16-bit integer per RTF \uN specification (surrogate pairs emit two \uN? sequences)
      const signed = code > 32767 ? code - 65536 : code
      out.push(`\\u${signed}?`)
    }
  }
  return out.join('')
}

function bytesToHex(bytes: Uint8Array): string {
  const hex = new Array<string>(bytes.length)
  for (let i = 0; i < bytes.length; i++) {
    hex[i] = bytes[i].toString(16).padStart(2, '0')
  }
  return hex.join('')
}

export function serializeRtfText(doc: RichDocument): string {
  const fonts: string[] = [doc.pageSetup.defaultFontFamily || 'Calibri', 'Consolas']
  const fontIdxMap = new Map<string, number>([
    [fonts[0].toLowerCase(), 0],
    ['consolas', 1]
  ])

  const registerFont = (raw: string | null | undefined): number | null => {
    if (!raw) return null
    const clean = raw.replace(/['"]/g, '').split(',')[0].trim()
    if (!clean) return null
    const key = clean.toLowerCase()
    const hit = fontIdxMap.get(key)
    if (hit !== undefined) return hit
    const idx = fonts.length
    fonts.push(clean)
    fontIdxMap.set(key, idx)
    return idx
  }

  // Index 0 in RTF color table is auto (`;`)
  const colors: string[] = [] // 1-based (`colors[0]` -> `\cf1`)
  const colorIdxMap = new Map<string, number>()

  const registerColor = (raw: string | null | undefined): number => {
    const hex = normalizeHex6(raw)
    if (!hex) return 0
    const hit = colorIdxMap.get(hex)
    if (hit !== undefined) return hit
    colors.push(hex)
    const idx = colors.length
    colorIdxMap.set(hex, idx)
    return idx
  }

  // Pre-register standard colors used by links, highlights, and table headers
  const linkColorIdx = registerColor('#1D9470')
  const defaultHiIdx = registerColor('#FEF08A')
  const headerCellBgIdx = registerColor('#F3F1ED')

  const revAuthors: string[] = ['Author']
  const revAuthorMap = new Map<string, number>([['Author', 0]])
  const registerAuthor = (name: string | undefined): number => {
    const clean = (name || 'Author').trim() || 'Author'
    const hit = revAuthorMap.get(clean)
    if (hit !== undefined) return hit
    const idx = revAuthors.length
    revAuthors.push(clean)
    revAuthorMap.set(clean, idx)
    return idx
  }

  // Pre-scan AST to populate font, color, and revision author tables before writing RTF header
  const prescan = (node: DocJson): void => {
    if (node.attrs) {
      if (node.attrs.shading) registerColor(String(node.attrs.shading))
      if (node.attrs.backgroundColor) registerColor(String(node.attrs.backgroundColor))
    }
    if (node.marks) {
      for (const m of node.marks) {
        if (m.type === 'textStyle' && m.attrs) {
          if (m.attrs.fontFamily) registerFont(String(m.attrs.fontFamily))
          if (m.attrs.color) registerColor(String(m.attrs.color))
          if (m.attrs.backgroundColor) registerColor(String(m.attrs.backgroundColor))
        } else if (m.type === 'highlight' && m.attrs?.color) {
          registerColor(String(m.attrs.color))
        } else if (m.type === 'trackInsertion' || m.type === 'trackDeletion') {
          registerAuthor(m.attrs?.author as string | undefined)
        }
      }
    }
    if (node.content) {
      for (const c of node.content) prescan(c)
    }
  }
  prescan(doc.content)

  const renderInlineRtf = (nodes: DocJson[] | undefined): string => {
    if (!nodes || nodes.length === 0) return ''
    const out: string[] = []

    for (const n of nodes) {
      if (n.type === 'hardBreak') {
        out.push('\\line ')
        continue
      }
      if (n.type === 'image') {
        const parsed = parseDataUrl(String(n.attrs?.src ?? ''))
        if (parsed && (parsed.ext === 'png' || parsed.ext === 'jpeg')) {
          const blip = parsed.ext === 'jpeg' ? '\\jpegblip' : '\\pngblip'
          const wTw = ptToTwips(((Number(n.attrs?.width) || 320) * 72) / 96)
          const hTw = ptToTwips(((Number(n.attrs?.height) || 200) * 72) / 96)
          out.push(`{\\pict${blip}\\picwgoal${wTw}\\pichgoal${hTw} ${bytesToHex(parsed.bytes)}}`)
        }
        continue
      }
      if (n.type !== 'text' || !n.text) continue

      const marks = n.marks ?? []
      const cmds: string[] = []
      const has = (t: string): boolean => marks.some((m) => m.type === t)
      const get = (t: string) => marks.find((m) => m.type === t)

      if (has('bold')) cmds.push('\\b')
      if (has('italic')) cmds.push('\\i')
      if (has('underline') || has('link')) cmds.push('\\ul')
      if (has('strike')) cmds.push('\\strike')
      if (has('subscript')) cmds.push('\\sub')
      else if (has('superscript')) cmds.push('\\super')

      if (has('code')) {
        cmds.push('\\f1')
      } else {
        const ts = get('textStyle')?.attrs
        if (ts?.fontFamily) {
          const fi = registerFont(String(ts.fontFamily))
          if (fi !== null) cmds.push(`\\f${fi}`)
        }
      }

      const ts = get('textStyle')?.attrs
      if (ts?.fontSize) {
        const m = /^(\d+(?:\.\d+)?)\s*(pt|px)?$/i.exec(String(ts.fontSize).trim())
        if (m) {
          const raw = parseFloat(m[1])
          const pt = (m[2] ?? 'pt').toLowerCase() === 'px' ? (raw * 72) / 96 : raw
          cmds.push(`\\fs${Math.max(4, Math.round(pt * 2))}`)
        }
      }

      const colIdx = ts?.color ? registerColor(String(ts.color)) : has('link') ? linkColorIdx : 0
      if (colIdx > 0) cmds.push(`\\cf${colIdx}`)

      const hi = get('highlight')
      const hiIdx = hi
        ? hi.attrs?.color
          ? registerColor(String(hi.attrs.color))
          : defaultHiIdx
        : ts?.backgroundColor
          ? registerColor(String(ts.backgroundColor))
          : 0
      if (hiIdx > 0) cmds.push(`\\chcbpat${hiIdx}\\highlight${hiIdx}`)

      const ins = get('trackInsertion')
      if (ins) {
        cmds.push(`\\revised\\revauth${registerAuthor(ins.attrs?.author as string | undefined)}`)
      }
      const del = get('trackDeletion')
      if (del) {
        cmds.push(`\\deleted\\revauthdel${registerAuthor(del.attrs?.author as string | undefined)}`)
      }

      const escaped = escapeRtfText(n.text)
      const formatted = cmds.length > 0 ? `{${cmds.join('')} ${escaped}}` : escaped
      const link = get('link')
      if (link && link.attrs?.href) {
        const href = escapeRtfText(String(link.attrs.href))
        out.push(`{\\field{\\*\\fldinst{HYPERLINK "${href}"}}{\\fldrslt{${formatted}}}}`)
      } else {
        out.push(formatted)
      }
    }

    return out.join('')
  }

  const bodyChunks: string[] = []

  const emitPara = (
    pNode: DocJson,
    opts: {
      inTable?: boolean
      isCellEnd?: boolean
      listCode?: number
      prefixText?: string
      isQuote?: boolean
      isCode?: boolean
      overrideText?: string
    } = {}
  ): void => {
    const pCmds: string[] = ['\\pard']
    if (opts.inTable) pCmds.push('\\intbl')
    if (opts.isQuote) pCmds.push('\\bynderyquote1\\li480')
    if (opts.isCode) pCmds.push('\\bynderycode1\\f1\\fs20')
    if (opts.listCode) pCmds.push(`\\bynderylist${opts.listCode}\\li360`)

    if (pNode.type === 'heading') {
      const lvl = Math.max(1, Math.min(6, Number(pNode.attrs?.level) || 1))
      const sizes = [40, 32, 26, 23, 21, 20]
      pCmds.push(`\\outlinelevel${lvl - 1}\\b\\fs${sizes[lvl - 1]}`)
    }

    const align = pNode.attrs?.textAlign
    if (align === 'center') pCmds.push('\\qc')
    else if (align === 'right') pCmds.push('\\qr')
    else if (align === 'justify') pCmds.push('\\qj')
    else if (align === 'left') pCmds.push('\\ql')

    const indent = Number(pNode.attrs?.indent) || 0
    if (indent > 0 && !opts.listCode && !opts.isQuote) {
      pCmds.push(`\\li${indent * 720}`)
    }

    if (pNode.attrs?.shading) {
      const sIdx = registerColor(String(pNode.attrs.shading))
      if (sIdx > 0) pCmds.push(`\\cbpat${sIdx}`)
    }

    const inline =
      opts.overrideText !== undefined
        ? escapeRtfText(opts.overrideText)
        : (opts.prefixText ? escapeRtfText(opts.prefixText) : '') + renderInlineRtf(pNode.content)
    const term = opts.isCellEnd ? '\\cell' : '\\par'
    bodyChunks.push(`{${pCmds.join('')} ${inline}${term}}\n`)
  }

  const emitBlocks = (blocks: DocJson[], inTable = false): void => {
    for (const b of blocks) {
      if (b.type === 'paragraph' || b.type === 'heading') {
        emitPara(b, { inTable })
      } else if (b.type === 'bulletList' || b.type === 'orderedList' || b.type === 'taskList') {
        const listCode = b.type === 'orderedList' ? 2 : 1
        ;(b.content ?? []).forEach((item, idx) => {
          const code =
            b.type === 'taskList'
              ? item.attrs?.checked
                ? 4
                : 3
              : b.type === 'orderedList'
                ? 2
                : listCode
          const prefix =
            b.type === 'taskList'
              ? item.attrs?.checked
                ? '☑ '
                : '☐ '
              : b.type === 'orderedList'
                ? `${idx + 1}. `
                : '• '
          const kids = item.content ?? [{ type: 'paragraph' }]
          kids.forEach((k, kIdx) => {
            if (k.type === 'paragraph' || k.type === 'heading') {
              emitPara(k, { inTable, listCode: code, prefixText: kIdx === 0 ? prefix : '' })
            } else {
              emitBlocks([k], inTable)
            }
          })
        })
      } else if (b.type === 'blockquote' || b.type === 'callout') {
        for (const c of b.content ?? []) {
          if (c.type === 'paragraph' || c.type === 'heading') {
            emitPara(c, { inTable, isQuote: true })
          } else {
            emitBlocks([c], inTable)
          }
        }
      } else if (b.type === 'codeBlock') {
        const text = (b.content ?? []).map((x) => x.text ?? '').join('')
        for (const line of text.split('\n')) {
          emitPara({ type: 'paragraph' }, { inTable, isCode: true, overrideText: line })
        }
      } else if (b.type === 'horizontalRule') {
        bodyChunks.push('{\\pard\\bynderyhr\\par}\n')
      } else if (b.type === 'pageBreak') {
        bodyChunks.push('\\page\n')
      } else if (b.type === 'image') {
        bodyChunks.push(`{\\pard ${renderInlineRtf([b])}\\par}\n`)
      } else if (b.type === 'table') {
        const rows = b.content ?? []
        const { widthPt } = pageDimensionsPt(doc.pageSetup)
        const availTwips = Math.max(
          2880,
          ptToTwips(widthPt - doc.pageSetup.marginsPt.left - doc.pageSetup.marginsPt.right)
        )

        for (const row of rows) {
          const cells = row.content ?? []
          if (cells.length === 0) continue
          const colTwips = Math.floor(availTwips / cells.length)
          const rowHeaderCmds: string[] = ['\\trowd\\trgaph108']
          cells.forEach((cell, cIdx) => {
            const bgIdx = cell.attrs?.backgroundColor
              ? registerColor(String(cell.attrs.backgroundColor))
              : cell.type === 'tableHeader'
                ? headerCellBgIdx
                : 0
            if (bgIdx > 0) rowHeaderCmds.push(`\\clcbpat${bgIdx}`)
            rowHeaderCmds.push(`\\cellx${colTwips * (cIdx + 1)}`)
          })
          bodyChunks.push(`${rowHeaderCmds.join('')}\n`)

          for (const cell of cells) {
            const cellKids = cell.content && cell.content.length > 0 ? cell.content : [{ type: 'paragraph' }]
            cellKids.forEach((ck, ckIdx) => {
              const isLast = ckIdx === cellKids.length - 1
              if (ck.type === 'paragraph' || ck.type === 'heading') {
                emitPara(ck, { inTable: true, isCellEnd: isLast })
              } else {
                emitBlocks([ck], true)
                if (isLast) bodyChunks.push('{\\pard\\intbl\\cell}\n')
              }
            })
          }
          bodyChunks.push('\\row\n')
        }
      }
    }
  }

  emitBlocks(doc.content.content ?? [])

  const fontTblRtf = `{\\fonttbl${fonts.map((f, idx) => `{\\f${idx}\\fnil ${escapeRtfText(f)};}`).join('')}}`
  const colorEntries = colors.map((hex) => {
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    return `\\red${r}\\green${g}\\blue${b};`
  })
  const colorTblRtf = `{\\colortbl ;${colorEntries.join('')}}`
  const revTblRtf =
    revAuthors.length > 1
      ? `{\\*\\revtbl ${revAuthors.map((a) => `{${escapeRtfText(a)};}`).join('')}}`
      : ''

  const { widthPt, heightPt } = pageDimensionsPt(doc.pageSetup)
  const m = doc.pageSetup.marginsPt
  const pageRtf = `\\paperw${ptToTwips(widthPt)}\\paperh${ptToTwips(heightPt)}${doc.pageSetup.orientation === 'landscape' ? '\\landscape' : ''}\\margt${ptToTwips(m.top)}\\margr${ptToTwips(m.right)}\\margb${ptToTwips(m.bottom)}\\margl${ptToTwips(m.left)}`

  const hdrRtf = doc.headerText.trim() ? `{\\header \\pard ${escapeRtfText(doc.headerText)}\\par}\n` : ''
  const ftrRtf = doc.footerText.trim() ? `{\\footer \\pard ${escapeRtfText(doc.footerText)}\\par}\n` : ''

  return `{\\rtf1\\ansi\\ansicpg1252\\deff0\\nouicompat\\uc1\n${fontTblRtf}\n${colorTblRtf}\n${revTblRtf ? revTblRtf + '\n' : ''}${pageRtf}\n${hdrRtf}${ftrRtf}${bodyChunks.join('')}}`
}
