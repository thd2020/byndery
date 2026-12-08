// Finds file references in a line of terminal output. Agents and compilers
// print paths in a handful of shapes, and each one here comes from a tool
// people run beside byndery:
//
//   src/app.ts:12:5          tsc, eslint, ripgrep, Claude Code
//   src/app.ts(12,5)         tsc on Windows, MSBuild
//   File "app.py", line 12   Python tracebacks
//   /c/Users/me/a.md         Git Bash
//   C:\Users\me\a.md         Windows tools
//   @src/app.ts#L12-20       Claude Code file mentions
//
// Trailing punctuation, including the full-width marks CJK text uses, is never
// part of the path.

export interface PathMatch {
  /** Start and end offsets in the line (end exclusive), covering path and position. */
  start: number
  end: number
  path: string
  line?: number
  col?: number
}

const PATH_CHAR = String.raw`[^\s"'\x60<>|*?(){}\[\]，。；：、！？）（」「』『】【]`
const TRAILING = /[.,;:!?'"\x60)\]}>，。；：、！？）」』】]+$/

// A candidate either has a directory separator or ends in a short extension,
// which keeps plain words like "done." from becoming links.
const CANDIDATE = new RegExp(
  String.raw`(?<![\w/\\.-])@?(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?${PATH_CHAR}+`,
  'g'
)

// Quoted paths that may contain spaces, e.g. "C:\Program Files\App\foo.ts":12:5 or './my notes/plan.md'.
const QUOTED_PATH = /(["'\x60])((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])[^"'\x60<>|*?\r\n]+?)\1/g

// Unquoted Windows paths containing spaces in directory or file names, e.g.
// C:\Program Files\byndery\app.ts:12:5 or C:\Program Files (x86)\Git\bin\bash.exe.
// Restricts space-containing segments so trailing prose ("C:\work\a.js is done") is not consumed.
const WIN_SEG_WORD = String.raw`[^\s"'\x60<>|*?(){}\[\]:;/\\，。；：、！？）（」「』『】【]+`
const WIN_DIR_SEG = String.raw`(?:${WIN_SEG_WORD}(?: (?:${WIN_SEG_WORD}|\(x86\)|\(64-bit\))){0,4})`
const WIN_SPACED_PATH = new RegExp(
  String.raw`(?<![\w/\\.-])[A-Za-z]:[\\/](?:${WIN_DIR_SEG}[\\/])+(?:${WIN_SEG_WORD}(?: ${WIN_SEG_WORD}){0,3}\.[A-Za-z][A-Za-z0-9]{0,9}|${WIN_SEG_WORD})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?`,
  'g'
)

function overlaps(out: PathMatch[], start: number, end: number): boolean {
  return out.some((o) => start < o.end && end > o.start)
}

function parsePositionSuffix(
  raw: string,
  text: string,
  start: number,
  extraPosOffset = 0
): { path: string; end: number; line?: number; col?: number } {
  let line: number | undefined
  let col: number | undefined
  let path = raw.replace(TRAILING, '')
  const pos = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$/.exec(path)
  if (pos) {
    line = Number(pos[1] ?? pos[3])
    col = pos[2] ? Number(pos[2]) : undefined
    path = path.slice(0, pos.index)
  }
  path = path.replace(TRAILING, '')
  let end = start + path.length + (pos ? pos[0].length : 0)
  if (!pos) {
    const afterOffset = start + path.length + extraPosOffset
    const tail = text.slice(afterOffset)
    const outsidePos = /^(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?|\((\d+)(?:,(\d+))?\))/.exec(tail)
    if (outsidePos) {
      if (outsidePos[1] || outsidePos[3]) {
        line = Number(outsidePos[1] ?? outsidePos[3])
        col = outsidePos[2] ? Number(outsidePos[2]) : undefined
      } else if (outsidePos[4]) {
        line = Number(outsidePos[4])
        col = outsidePos[5] ? Number(outsidePos[5]) : undefined
      }
      end = afterOffset + outsidePos[0].length
    }
  }
  return { path, end, line, col }
}

export function findPaths(text: string): PathMatch[] {
  const out: PathMatch[] = []

  const py = /File "([^"]+)", line (\d+)/g
  for (let m; (m = py.exec(text)); ) {
    const start = m.index + 6
    out.push({ start, end: m.index + m[0].length, path: m[1], line: Number(m[2]) })
  }

  // Pass 1: Quoted paths (supports spaces like "C:\Program Files\foo\bar.ts":12:5)
  QUOTED_PATH.lastIndex = 0
  for (let m; (m = QUOTED_PATH.exec(text)); ) {
    const inner = m[2]
    const innerStart = m.index + 1
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/i.test(inner)) continue
    const parsed = parsePositionSuffix(inner, text, innerStart, 1)
    if (!looksLikePath(parsed.path)) continue
    if (overlaps(out, innerStart, parsed.end)) continue
    out.push({ start: innerStart, end: parsed.end, path: parsed.path, line: parsed.line, col: parsed.col })
  }

  // Pass 2: Unquoted Windows paths containing spaces (e.g. C:\Program Files\...)
  WIN_SPACED_PATH.lastIndex = 0
  for (let m; (m = WIN_SPACED_PATH.exec(text)); ) {
    const raw = m[0]
    if (!raw.includes(' ')) continue
    const start = m.index
    const parsed = parsePositionSuffix(raw, text, start)
    // Reject accidental spanning across a prior file path like "C:\a\foo.ts and C:\b\bar.ts"
    if (/\.[A-Za-z][A-Za-z0-9]{0,9}\s/.test(parsed.path)) continue
    if (!looksLikePath(parsed.path)) continue
    if (overlaps(out, start, parsed.end)) continue
    out.push({ start, end: parsed.end, path: parsed.path, line: parsed.line, col: parsed.col })
  }

  // Pass 3: Standard unquoted paths
  CANDIDATE.lastIndex = 0
  for (let m; (m = CANDIDATE.exec(text)); ) {
    let raw = m[0]
    let start = m.index
    if (raw.startsWith('@')) {
      raw = raw.slice(1)
      start++
    }
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/i.test(raw)) continue

    // Position suffixes: :12, :12:5, #L12, #L12-20; MSBuild's (12,5) follows the match.
    const parsed = parsePositionSuffix(raw, text, start)
    if (!looksLikePath(parsed.path)) continue
    if (overlaps(out, start, parsed.end)) continue
    out.push({ start, end: parsed.end, path: parsed.path, line: parsed.line, col: parsed.col })
  }
  return out.sort((a, b) => a.start - b.start)
}

function looksLikePath(p: string): boolean {
  if (p.length < 2 || /^\d+$/.test(p) || /^[-=_.]+$/.test(p)) return false
  if (/[\\/]/.test(p)) return !/^[\\/]+$/.test(p)
  // Bare file name: needs an extension of letters, e.g. README.md, not 1.5 or v2.0.
  return /^[\w@+-][\w.@+-]*\.[A-Za-z][\w]{0,9}$/.test(p)
}
