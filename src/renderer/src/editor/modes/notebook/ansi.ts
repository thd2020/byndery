// Zero-dependency, XSS-safe SGR ANSI escape sequence parser for Jupyter
// `stream` (stdout/stderr) and `error` traceback outputs.
// Supports 16 standard/bright colors, 256-color palette, 24-bit TrueColor,
// text styles (bold/dim/italic/underline/inverse/strike), and `\r` overwrites.

const ANSI_16: readonly string[] = [
  '#282828', // 0 black
  '#d9534f', // 1 red
  '#2ea06f', // 2 green
  '#c98a1a', // 3 yellow
  '#3b82f6', // 4 blue
  '#a855f7', // 5 magenta
  '#0891b2', // 6 cyan
  '#d4d4d8', // 7 white
  '#6b7280', // 8 bright black (gray)
  '#f87171', // 9 bright red
  '#4ade80', // 10 bright green
  '#facc15', // 11 bright yellow
  '#60a5fa', // 12 bright blue
  '#c084fc', // 13 bright magenta
  '#22d3ee', // 14 bright cyan
  '#f4f4f5'  // 15 bright white
]

function ansi256Color(code: number): string | null {
  if (!Number.isInteger(code) || code < 0 || code > 255) return null
  if (code < 16) return ANSI_16[code]
  if (code >= 232) {
    const v = 8 + (code - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  const idx = code - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const levels = [0, 95, 135, 175, 215, 255]
  return `rgb(${levels[r]},${levels[g]},${levels[b]})`
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Resolves `\r` carriage-return overwrites (e.g. tqdm progress bars) per line. */
export function resolveCarriageReturns(raw: string): string {
  if (!raw.includes('\r')) return raw
  const normalized = raw.replace(/\r\n/g, '\n')
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const segments = line.split('\r')
      // Keep the last non-empty overwrite segment, or empty if explicitly cleared.
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].length > 0) return segments[i]
      }
      return ''
    })
    .join('\n')
}

interface AnsiStyleState {
  fg: string | null
  bg: string | null
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  inverse: boolean
}

function emptyStyle(): AnsiStyleState {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strike: false,
    inverse: false
  }
}

function styleToCss(st: AnsiStyleState): string {
  const parts: string[] = []
  const fg = st.inverse ? (st.bg ?? 'var(--bg-pane)') : st.fg
  const bg = st.inverse ? (st.fg ?? 'var(--text)') : st.bg
  if (fg) parts.push(`color:${fg}`)
  if (bg) parts.push(`background:${bg}`)
  if (st.bold) parts.push('font-weight:600')
  if (st.dim) parts.push('opacity:0.65')
  if (st.italic) parts.push('font-style:italic')
  if (st.underline && st.strike) parts.push('text-decoration:underline line-through')
  else if (st.underline) parts.push('text-decoration:underline')
  else if (st.strike) parts.push('text-decoration:line-through')
  return parts.join(';')
}

function applySgrParams(st: AnsiStyleState, rawParams: string): void {
  const nums =
    rawParams.trim() === ''
      ? [0]
      : rawParams.split(';').map((p) => {
          const n = Number.parseInt(p, 10)
          return Number.isFinite(n) ? n : 0
        })

  let i = 0
  while (i < nums.length) {
    const code = nums[i]
    if (code === 0) {
      Object.assign(st, emptyStyle())
    } else if (code === 1) {
      st.bold = true
    } else if (code === 2) {
      st.dim = true
    } else if (code === 3) {
      st.italic = true
    } else if (code === 4) {
      st.underline = true
    } else if (code === 7) {
      st.inverse = true
    } else if (code === 9) {
      st.strike = true
    } else if (code === 22) {
      st.bold = false
      st.dim = false
    } else if (code === 23) {
      st.italic = false
    } else if (code === 24) {
      st.underline = false
    } else if (code === 27) {
      st.inverse = false
    } else if (code === 29) {
      st.strike = false
    } else if (code >= 30 && code <= 37) {
      st.fg = ANSI_16[code - 30]
    } else if (code === 39) {
      st.fg = null
    } else if (code >= 40 && code <= 47) {
      st.bg = ANSI_16[code - 40]
    } else if (code === 49) {
      st.bg = null
    } else if (code >= 90 && code <= 97) {
      st.fg = ANSI_16[8 + (code - 90)]
    } else if (code >= 100 && code <= 107) {
      st.bg = ANSI_16[8 + (code - 100)]
    } else if (code === 38 || code === 48) {
      const isFg = code === 38
      const mode = nums[i + 1]
      if (mode === 5 && i + 2 < nums.length) {
        const col = ansi256Color(nums[i + 2])
        if (col) {
          if (isFg) st.fg = col
          else st.bg = col
        }
        i += 2
      } else if (mode === 2 && i + 4 < nums.length) {
        const r = Math.max(0, Math.min(255, nums[i + 2]))
        const g = Math.max(0, Math.min(255, nums[i + 3]))
        const b = Math.max(0, Math.min(255, nums[i + 4]))
        const col = `rgb(${r},${g},${b})`
        if (isFg) st.fg = col
        else st.bg = col
        i += 4
      }
    }
    i++
  }
}

/** Strips all ANSI escape sequences, returning clean plain text. */
export function stripAnsi(raw: string): string {
  const text = resolveCarriageReturns(raw)
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

/** Converts an ANSI-escaped terminal/traceback string into safe escaped HTML. */
export function ansiToHtml(raw: string): string {
  const cleaned = resolveCarriageReturns(raw).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  if (!cleaned.includes('\x1b[')) {
    return escapeHtml(cleaned)
  }

  const st = emptyStyle()
  const escRe = /\x1b\[([0-9;?]*)([@-~])/g
  let out = ''
  let last = 0
  let match: RegExpExecArray | null

  const emitChunk = (chunk: string): void => {
    if (!chunk) return
    const css = styleToCss(st)
    const safe = escapeHtml(chunk)
    out += css ? `<span style="${css}">${safe}</span>` : safe
  }

  while ((match = escRe.exec(cleaned)) !== null) {
    if (match.index > last) {
      emitChunk(cleaned.slice(last, match.index))
    }
    if (match[2] === 'm') {
      applySgrParams(st, match[1])
    }
    last = match.index + match[0].length
  }
  if (last < cleaned.length) {
    emitChunk(cleaned.slice(last))
  }
  return out
}
