// Clean, self-contained RTF 1.9 importer (RTF -> HTML) and serializer (HTML -> RTF).
// Supports CJK `\uN` signed 16-bit & surrogate-pair Unicode escapes, CP1252 `\'hh`,
// font & color tables, bold/italic/underline/strike/sub/sup, headings, lists,
// hyperlinks, tables (`\trowd...\cell...\row`), page breaks, and embedded PNG/JPEG pictures.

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
  0x9f: 0x0178,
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
  16: '#E5E7EB',
}

interface CharStyle {
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  sub: boolean
  sup: boolean
  fontIndex: number | null
  fontSizeHalfPt: number | null
  colorIndex: number
  highlightIndex: number
  ucSkip: number
}

interface ParaStyle {
  align: 'left' | 'center' | 'right' | 'justify' | null
  outlineLevel: number | null
  inTable: boolean
}

type Dest = 'body' | 'ignore' | 'fonttbl' | 'colortbl' | 'fldinst' | 'pict'

interface GroupFrame {
  char: CharStyle
  para: ParaStyle
  dest: Dest
  linkHref: string | null
  fontNum: number | null
  fontBuf: string
  pictMime: string | null
  pictHex: string[]
}

const IGNORED_DESTS = new Set([
  'stylesheet',
  'info',
  'header',
  'footer',
  'headerl',
  'headerr',
  'headerf',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'generator',
  'mmathPr',
  'datastore',
  'themedata',
  'colorschememapping',
  'latentstyles',
  'xmlnstbl',
  'pnseclvl',
  'pntext',
  'listtext',
  'bkmkstart',
  'bkmkend',
  'object',
  'objdata',
  'shppict',
])

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function decodeCp1252(byte: number): string {
  const mapped = CP1252_80_9F[byte]
  return String.fromCharCode(mapped !== undefined ? mapped : byte)
}

function hexToBase64(hex: string): string {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '')
  const len = Math.floor(clean.length / 2)
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function defaultCharStyle(): CharStyle {
  return {
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    sub: false,
    sup: false,
    fontIndex: null,
    fontSizeHalfPt: null,
    colorIndex: 0,
    highlightIndex: 0,
    ucSkip: 1,
  }
}

function defaultParaStyle(): ParaStyle {
  return { align: null, outlineLevel: null, inTable: false }
}

export function importRtfText(rawRtf: string): { html: string; warnings: string[] } {
  const rtf = (rawRtf || '').replace(/^\uFEFF/, '')
  if (!rtf.trim()) return { html: '<p></p>', warnings: [] }
  if (!rtf.trimStart().startsWith('{\\rtf')) {
    const paras = rtf
      .split(/\r?\n/)
      .map((line) => `<p>${escHtml(line)}</p>`)
      .join('\n')
    return { html: paras || '<p></p>', warnings: [] }
  }

  const fontTable = new Map<number, string>()
  const colorTable: Array<string | null> = []
  let colorR = 0
  let colorG = 0
  let colorB = 0
  let colorSeen = false

  type HtmlRun = { prefix: string; suffix: string; text: string } | { raw: string }
  const blocks: string[] = []
  let currentRuns: HtmlRun[] = []
  let currentPara: ParaStyle = defaultParaStyle()
  let tableRows: string[][] = []
  let currentRow: string[] = []
  let skipFallbackChars = 0

  const stack: GroupFrame[] = [
    {
      char: defaultCharStyle(),
      para: defaultParaStyle(),
      dest: 'body',
      linkHref: null,
      fontNum: null,
      fontBuf: '',
      pictMime: null,
      pictHex: [],
    },
  ]

  const top = () => stack[stack.length - 1]

  const flushTable = () => {
    if (currentRow.length > 0) {
      tableRows.push(currentRow)
      currentRow = []
    }
    if (tableRows.length > 0) {
      const maxCols = Math.max(1, ...tableRows.map((r) => r.length))
      const rowsHtml = tableRows
        .map((row) => {
          const padded = [...row]
          while (padded.length < maxCols) padded.push('<p></p>')
          return `<tr>${padded.map((c) => `<td>${c}</td>`).join('')}</tr>`
        })
        .join('')
      blocks.push(`<table><tbody>${rowsHtml}</tbody></table>`)
      tableRows = []
    }
  }

  const formatParagraphHtml = (): string => {
    const inner = currentRuns
      .map((r) => ('raw' in r ? r.raw : `${r.prefix}${r.text}${r.suffix}`))
      .join('')
    const alignAttr = currentPara.align ? ` style="text-align: ${currentPara.align};"` : ''
    if (
      currentPara.outlineLevel !== null &&
      currentPara.outlineLevel >= 0 &&
      currentPara.outlineLevel <= 5
    ) {
      const level = currentPara.outlineLevel + 1
      return `<h${level}${alignAttr}>${inner}</h${level}>`
    }
    return `<p${alignAttr}>${inner}</p>`
  }

  const flushParagraph = () => {
    if (!currentPara.inTable) {
      flushTable()
    }
    const html = formatParagraphHtml()
    currentRuns = []
    if (currentPara.inTable) {
      if (currentRow.length === 0) currentRow.push(html)
      else currentRow[currentRow.length - 1] += html
    } else {
      blocks.push(html)
    }
  }

  const emitStyledText = (text: string) => {
    if (!text) return
    const frame = top()
    if (frame.dest === 'ignore') return
    if (frame.dest === 'fonttbl') {
      frame.fontBuf += text
      if (frame.fontBuf.includes(';')) {
        const clean = frame.fontBuf.replace(/;.*$/, '').trim()
        if (frame.fontNum !== null && clean) fontTable.set(frame.fontNum, clean)
        frame.fontBuf = ''
        frame.fontNum = null
      }
      return
    }
    if (frame.dest === 'colortbl') {
      for (const ch of text) {
        if (ch === ';') {
          if (colorSeen) {
            const hex = `#${[colorR, colorG, colorB]
              .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0'))
              .join('')}`
            colorTable.push(hex)
          } else {
            colorTable.push(null)
          }
          colorR = colorG = colorB = 0
          colorSeen = false
        }
      }
      return
    }
    if (frame.dest === 'fldinst') {
      const m = text.match(/HYPERLINK\s+"([^"]+)"/i)
      if (m && stack.length >= 2) {
        stack[stack.length - 2].linkHref = m[1]
      }
      return
    }
    if (frame.dest === 'pict') {
      frame.pictHex.push(text)
      return
    }

    const c = frame.char
    const openTags: string[] = []
    const closeTags: string[] = []
    const wrap = (open: string, close: string) => {
      openTags.push(open)
      closeTags.unshift(close)
    }
    if (frame.linkHref) wrap(`<a href="${escHtml(frame.linkHref)}">`, '</a>')
    if (c.sub) wrap('<sub>', '</sub>')
    if (c.sup) wrap('<sup>', '</sup>')
    if (c.strike) wrap('<s>', '</s>')
    if (c.underline) wrap('<u>', '</u>')
    if (c.italic) wrap('<em>', '</em>')
    if (c.bold) wrap('<strong>', '</strong>')
    const styles: string[] = []
    if (c.colorIndex > 0 && colorTable[c.colorIndex]) {
      styles.push(`color: ${colorTable[c.colorIndex]}`)
    }
    if (c.highlightIndex > 0 && RTF_HIGHLIGHT_PALETTE[c.highlightIndex]) {
      styles.push(`background-color: ${RTF_HIGHLIGHT_PALETTE[c.highlightIndex]}`)
    }
    if (c.fontIndex !== null && fontTable.has(c.fontIndex)) {
      styles.push(`font-family: ${escHtml(fontTable.get(c.fontIndex)!)}`)
    }
    if (c.fontSizeHalfPt && c.fontSizeHalfPt > 0) {
      styles.push(`font-size: ${Math.round(c.fontSizeHalfPt / 2)}pt`)
    }
    if (styles.length > 0) wrap(`<span style="${styles.join('; ')}">`, '</span>')

    const prefix = openTags.join('')
    const suffix = closeTags.join('')
    const escaped = escHtml(text)
    const prev = currentRuns[currentRuns.length - 1]
    if (prev && !('raw' in prev) && prev.prefix === prefix && prev.suffix === suffix) {
      prev.text += escaped
    } else {
      currentRuns.push({ prefix, suffix, text: escaped })
    }
  }

  let i = 0
  const len = rtf.length
  while (i < len) {
    const ch = rtf[i]

    if (ch === '{') {
      const parent = top()
      stack.push({
        char: { ...parent.char },
        para: { ...parent.para },
        dest: parent.dest,
        linkHref: parent.linkHref,
        fontNum: null,
        fontBuf: '',
        pictMime: null,
        pictHex: [],
      })
      i++
      continue
    }

    if (ch === '}') {
      if (stack.length > 1) {
        const popped = stack.pop()!
        if (popped.dest === 'pict' && popped.pictMime && popped.pictHex.length > 0) {
          const b64 = hexToBase64(popped.pictHex.join(''))
          if (b64) {
            currentRuns.push({ raw: `<img src="data:${popped.pictMime};base64,${b64}" alt="RTF image" />` })
          }
        }
        if (popped.dest === 'fonttbl' && popped.fontNum !== null && popped.fontBuf.trim()) {
          fontTable.set(popped.fontNum, popped.fontBuf.replace(/;.*$/, '').trim())
        }
      }
      i++
      continue
    }

    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }

    if (ch === '\\') {
      i++
      if (i >= len) break
      const next = rtf[i]

      // Escaped literal characters & special symbols
      if (next === '\\' || next === '{' || next === '}') {
        if (skipFallbackChars > 0) {
          skipFallbackChars--
        } else {
          emitStyledText(next)
        }
        i++
        continue
      }
      if (next === '~') {
        emitStyledText('\u00a0')
        i++
        continue
      }
      if (next === '_') {
        emitStyledText('\u2011')
        i++
        continue
      }
      if (next === '-') {
        i++
        continue
      }
      if (next === '*') {
        // Ignorable destination marker `\*`
        top().dest = 'ignore'
        i++
        continue
      }
      if (next === '\'') {
        const hex = rtf.slice(i + 1, i + 3)
        i += 3
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (skipFallbackChars > 0) {
            skipFallbackChars--
          } else {
            emitStyledText(decodeCp1252(parseInt(hex, 16)))
          }
        }
        continue
      }
      if (next === '\r' || next === '\n') {
        flushParagraph()
        i++
        continue
      }

      // Control word
      const wordStart = i
      while (i < len && /[a-zA-Z]/.test(rtf[i])) i++
      const word = rtf.slice(wordStart, i)

      let param: number | null = null
      if (i < len && (rtf[i] === '-' || /[0-9]/.test(rtf[i]))) {
        const numStart = i
        if (rtf[i] === '-') i++
        while (i < len && /[0-9]/.test(rtf[i])) i++
        param = parseInt(rtf.slice(numStart, i), 10)
      }
      if (i < len && rtf[i] === ' ') i++

      const frame = top()

      // Destinations
      if (word === 'fonttbl') {
        frame.dest = 'fonttbl'
        continue
      }
      if (word === 'colortbl') {
        frame.dest = 'colortbl'
        continue
      }
      if (word === 'fldinst') {
        frame.dest = 'fldinst'
        continue
      }
      if (word === 'pict') {
        frame.dest = 'pict'
        continue
      }
      if (word === 'fldrslt') {
        frame.dest = 'body'
        continue
      }
      if (IGNORED_DESTS.has(word)) {
        frame.dest = 'ignore'
        continue
      }

      if (frame.dest === 'colortbl') {
        if (word === 'red' && param !== null) {
          colorR = param
          colorSeen = true
        } else if (word === 'green' && param !== null) {
          colorG = param
          colorSeen = true
        } else if (word === 'blue' && param !== null) {
          colorB = param
          colorSeen = true
        }
        continue
      }

      if (frame.dest === 'fonttbl') {
        if (word === 'f' && param !== null) frame.fontNum = param
        continue
      }

      if (frame.dest === 'pict') {
        if (word === 'pngblip') frame.pictMime = 'image/png'
        else if (word === 'jpegblip') frame.pictMime = 'image/jpeg'
        continue
      }

      if (frame.dest === 'ignore') continue

      // Character & Unicode controls
      switch (word) {
        case 'uc':
          frame.char.ucSkip = param ?? 1
          break
        case 'u': {
          if (param !== null) {
            const codeUnit = param < 0 ? param + 65536 : param
            emitStyledText(String.fromCharCode(codeUnit))
            skipFallbackChars = frame.char.ucSkip
          }
          break
        }
        case 'plain':
          frame.char = defaultCharStyle()
          break
        case 'pard':
          currentPara = defaultParaStyle()
          frame.para = defaultParaStyle()
          break
        case 'b':
          frame.char.bold = param !== 0
          break
        case 'i':
          frame.char.italic = param !== 0
          break
        case 'ul':
          frame.char.underline = param !== 0
          break
        case 'ulnone':
          frame.char.underline = false
          break
        case 'strike':
          frame.char.strike = param !== 0
          break
        case 'super':
          frame.char.sup = true
          frame.char.sub = false
          break
        case 'sub':
          frame.char.sub = true
          frame.char.sup = false
          break
        case 'nosupersub':
          frame.char.sup = false
          frame.char.sub = false
          break
        case 'f':
          if (param !== null) frame.char.fontIndex = param
          break
        case 'fs':
          if (param !== null) frame.char.fontSizeHalfPt = param
          break
        case 'cf':
          if (param !== null) frame.char.colorIndex = param
          break
        case 'highlight':
          if (param !== null) frame.char.highlightIndex = param
          break
        case 'ql':
          currentPara.align = 'left'
          break
        case 'qc':
          currentPara.align = 'center'
          break
        case 'qr':
          currentPara.align = 'right'
          break
        case 'qj':
          currentPara.align = 'justify'
          break
        case 'outlinelevel':
          if (param !== null && param >= 0 && param <= 5) currentPara.outlineLevel = param
          break
        case 'intbl':
          currentPara.inTable = true
          break
        case 'cell': {
          const cellHtml = formatParagraphHtml()
          currentRuns = []
          currentRow.push(cellHtml)
          break
        }
        case 'row': {
          if (currentRow.length > 0) {
            tableRows.push(currentRow)
            currentRow = []
          }
          break
        }
        case 'par':
          flushParagraph()
          break
        case 'line':
          currentRuns.push({ raw: '<br />' })
          break
        case 'tab':
          emitStyledText('\t')
          break
        case 'page':
          flushParagraph()
          blocks.push('<div data-type="page-break" class="umo-page-break"></div>')
          break
        case 'emdash':
          emitStyledText('\u2014')
          break
        case 'endash':
          emitStyledText('\u2013')
          break
        case 'lquote':
          emitStyledText('\u2018')
          break
        case 'rquote':
          emitStyledText('\u2019')
          break
        case 'ldblquote':
          emitStyledText('\u201c')
          break
        case 'rdblquote':
          emitStyledText('\u201d')
          break
        case 'bullet':
          emitStyledText('\u2022 ')
          break
      }
      continue
    }

    // Plain character
    if (skipFallbackChars > 0) {
      skipFallbackChars--
      i++
      continue
    }

    const textStart = i
    while (
      i < len &&
      rtf[i] !== '{' &&
      rtf[i] !== '}' &&
      rtf[i] !== '\\' &&
      rtf[i] !== '\r' &&
      rtf[i] !== '\n'
    ) {
      i++
    }
    emitStyledText(rtf.slice(textStart, i))
  }

  if (currentRuns.length > 0) flushParagraph()
  flushTable()

  return {
    html: blocks.length > 0 ? blocks.join('\n') : '<p></p>',
    warnings: [],
  }
}

function escapeRtfText(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x5c || code === 0x7b || code === 0x7d) {
      out += `\\${text[i]}`
    } else if (code === 0x09) {
      out += '\\tab '
    } else if (code === 0x0a) {
      out += '\\line '
    } else if (code >= 0x20 && code <= 0x7e) {
      out += text[i]
    } else {
      const signed = code > 32767 ? code - 65536 : code
      out += `\\u${signed}?`
    }
  }
  return out
}

function serializeInlineNodeToRtf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeRtfText(node.textContent || '')
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'br') return '\\line '
  const inner = Array.from(el.childNodes).map(serializeInlineNodeToRtf).join('')
  switch (tag) {
    case 'strong':
    case 'b':
      return `{\\b ${inner}}`
    case 'em':
    case 'i':
      return `{\\i ${inner}}`
    case 'u':
      return `{\\ul ${inner}}`
    case 's':
    case 'del':
    case 'strike':
      return `{\\strike ${inner}}`
    case 'sup':
      return `{\\super ${inner}}`
    case 'sub':
      return `{\\sub ${inner}}`
    case 'code':
      return `{\\f1 ${inner}}`
    case 'a': {
      const href = el.getAttribute('href') || ''
      if (href) {
        return `{\\field{\\*\\fldinst HYPERLINK "${escapeRtfText(href)}"}{\\fldrslt {\\ul ${inner}}}}`
      }
      return inner
    }
    default:
      return inner
  }
}

export function exportRtfBuffer(rawHtml: string): ArrayBuffer {
  const doc = new DOMParser().parseFromString(
    `<!DOCTYPE html><html><body>${rawHtml || ''}</body></html>`,
    'text/html'
  )
  const out: string[] = [
    '{\\rtf1\\ansi\\deff0\\uc1',
    '{\\fonttbl{\\f0\\fnil\\fcharset0 Segoe UI;}{\\f1\\fmodern\\fcharset0 Consolas;}}',
  ]

  const walkBlock = (el: HTMLElement) => {
    const tag = el.tagName.toLowerCase()
    if (el.classList.contains('umo-page-break') || el.getAttribute('data-type') === 'page-break') {
      out.push('\\page ')
      return
    }
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1])
      const fs = [44, 36, 30, 26, 24, 22][level - 1] ?? 24
      const inner = Array.from(el.childNodes).map(serializeInlineNodeToRtf).join('')
      out.push(`\\pard\\outlinelevel${level - 1}\\sa120{\\b\\fs${fs} ${inner}}\\par`)
      return
    }
    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === 'li')
      items.forEach((li, idx) => {
        const prefix = tag === 'ol' ? `${idx + 1}. ` : '\\bullet  '
        const inner = Array.from(li.childNodes).map(serializeInlineNodeToRtf).join('')
        out.push(`\\pard\\li360\\sa60 ${prefix}${inner}\\par`)
      })
      return
    }
    if (tag === 'table') {
      const rows = Array.from(el.querySelectorAll('tr'))
      for (const tr of rows) {
        const cells = Array.from(tr.children)
        const colW = Math.max(1200, Math.floor(9000 / Math.max(1, cells.length)))
        let def = '\\trowd\\trgaph108'
        cells.forEach((_, idx) => {
          def += `\\cellx${(idx + 1) * colW}`
        })
        const content = cells
          .map((td) => `\\pard\\intbl ${Array.from(td.childNodes).map(serializeInlineNodeToRtf).join('')}\\cell`)
          .join('')
        out.push(`${def}${content}\\row`)
      }
      return
    }
    if (tag === 'pre') {
      out.push(`\\pard\\sa120{\\f1 ${escapeRtfText(el.textContent || '')}}\\par`)
      return
    }
    const align =
      el.style.textAlign === 'center'
        ? '\\qc'
        : el.style.textAlign === 'right'
          ? '\\qr'
          : el.style.textAlign === 'justify'
            ? '\\qj'
            : ''
    const inner = Array.from(el.childNodes).map(serializeInlineNodeToRtf).join('')
    out.push(`\\pard${align}\\sa100 ${inner}\\par`)
  }

  for (const child of Array.from(doc.body.children)) {
    walkBlock(child as HTMLElement)
  }
  out.push('}')

  const bytes = new TextEncoder().encode(out.join('\n'))
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}
