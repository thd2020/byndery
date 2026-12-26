// Built-in VS Code-style Standard Linting Engine, Lightweight Document Formatter,
// and Code Symbol Outline Extractor.
//
// Zero external processes — fast, local, single-file syntax & structural validation
// plus Lezer AST error walking, designed to compose cleanly with Extension LSPs.

import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { Diagnostic } from '@codemirror/lint'
import type { EditorState } from '@codemirror/state'
import { parseAllDocuments, parseDocument } from 'yaml'
import { basename } from '../../../shared/paths.ts'
import { stripComments } from '../../../shared/settings.ts'
import {
  lintMergeConflictsWithFixes,
  runSemanticLint
} from './intelligence/semantic-lint.ts'

const MAX_LINT_BYTES = 1_500_000
const MAX_LEZER_ERRORS = 50
const MAX_TOTAL_DIAGNOSTICS = 120
const MAX_SYMBOLS = 500

export type OutlineSymbolKind = 'function' | 'class' | 'interface' | 'type' | 'section' | 'key'

export interface OutlineSymbol {
  name: string
  kind: OutlineSymbolKind
  /** 1-based line number */
  line: number
  /** 1-based column number */
  col: number
  /** 0-based nesting depth */
  depth: number
  detail?: string
}

// ── Diagnostic Range Helpers ─────────────────────────────────────────────────

function clampRange(
  state: EditorState,
  from: number,
  to: number
): { from: number; to: number } {
  const len = state.doc.length
  const s = Math.max(0, Math.min(from, len))
  let e = Math.max(s, Math.min(to, len))
  if (e === s && len > 0) {
    if (s < len) e = s + 1
    else return { from: Math.max(0, s - 1), to: s }
  }
  return { from: s, to: e }
}

function lineColToOffset(state: EditorState, line: number, col: number): number {
  const doc = state.doc
  const clampedLine = Math.max(1, Math.min(line, doc.lines))
  const lineObj = doc.line(clampedLine)
  return Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
}

function makeDiag(
  state: EditorState,
  from: number,
  to: number,
  severity: Diagnostic['severity'],
  message: string,
  source: string
): Diagnostic {
  const r = clampRange(state, from, to)
  return { from: r.from, to: r.to, severity, message, source }
}

// ── 1. Universal Merge Conflict Marker Detection ─────────────────────────────

function lintMergeConflicts(state: EditorState, out: Diagnostic[]): void {
  lintMergeConflictsWithFixes(state, out)
}

// ── 2. JSON & JSONC Linter ───────────────────────────────────────────────────

const JSONC_SPECIAL_NAMES = new Set([
  'tsconfig.json',
  'jsconfig.json',
  'settings.json',
  'keybindings.json',
  'launch.json',
  'tasks.json',
  'extensions.json',
  '.eslintrc.json',
  '.prettierrc.json',
  'biome.json',
  'biome.jsonc',
  'deno.json',
  'deno.jsonc',
  'devcontainer.json'
])

function isJsoncFile(path: string, langId: string): boolean {
  if (langId === 'jsonc') return true
  const base = basename(path).toLowerCase()
  if (
    base.endsWith('.jsonc') ||
    base.endsWith('.json5') ||
    JSONC_SPECIAL_NAMES.has(base) ||
    /^tsconfig\..+\.json$/.test(base) ||
    /^jsconfig\..+\.json$/.test(base)
  ) {
    return true
  }
  return /\/\.vscode\/[^/]+\.json$/i.test(path.replace(/\\/g, '/'))
}

/**
 * Builds an offset map parallel to `stripComments(text)` so positions reported
 * by `JSON.parse(stripComments(text))` map back to exact original offsets.
 */
function buildStrippedOffsetMap(text: string): number[] {
  const noCommentChars: string[] = []
  const noCommentMap: number[] = []
  let inString = false

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      noCommentChars.push(c)
      noCommentMap.push(i)
      if (c === '\\') {
        i++
        if (i < text.length) {
          noCommentChars.push(text[i])
          noCommentMap.push(i)
        }
      } else if (c === '"') {
        inString = false
      }
    } else if (c === '"') {
      inString = true
      noCommentChars.push(c)
      noCommentMap.push(i)
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      noCommentChars.push('\n')
      noCommentMap.push(Math.min(i, text.length))
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') {
          noCommentChars.push('\n')
          noCommentMap.push(i)
        }
        i++
      }
      i++
    } else {
      noCommentChars.push(c)
      noCommentMap.push(i)
    }
  }

  const outMap: number[] = []
  inString = false
  for (let i = 0; i < noCommentChars.length; i++) {
    const c = noCommentChars[i]
    if (inString) {
      outMap.push(noCommentMap[i])
      if (c === '\\') {
        i++
        if (i < noCommentChars.length) outMap.push(noCommentMap[i])
      } else if (c === '"') {
        inString = false
      }
    } else if (c === '"') {
      inString = true
      outMap.push(noCommentMap[i])
    } else if (c === ',') {
      let j = i + 1
      while (j < noCommentChars.length && /\s/.test(noCommentChars[j])) j++
      if (noCommentChars[j] === '}' || noCommentChars[j] === ']') continue
      outMap.push(noCommentMap[i])
    } else {
      outMap.push(noCommentMap[i])
    }
  }
  return outMap
}

function scanJsonStructure(
  state: EditorState,
  text: string,
  allowJsonc: boolean,
  out: Diagnostic[]
): { firstSyntaxOffset: number | null; firstSyntaxMessage: string | null } {
  const source = allowJsonc ? 'jsonc' : 'json'
  const len = text.length
  let i = 0
  let firstSyntaxOffset: number | null = null
  let firstSyntaxMessage: string | null = null

  const recordSyntax = (offset: number, msg: string): void => {
    if (firstSyntaxOffset === null) {
      firstSyntaxOffset = offset
      firstSyntaxMessage = msg
    }
  }

  type Container =
    | { kind: 'object'; keys: Set<string>; expect: 'key-or-end' | 'colon' | 'value' | 'comma-or-end'; lastKey?: string; openPos: number }
    | { kind: 'array'; expect: 'value-or-end' | 'comma-or-end'; openPos: number }

  const stack: Container[] = []
  let rootDone = false

  const finishValue = (): void => {
    const top = stack[stack.length - 1]
    if (!top) {
      rootDone = true
    } else if (top.kind === 'object') {
      top.expect = 'comma-or-end'
    } else {
      top.expect = 'comma-or-end'
    }
  }

  while (i < len) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++
      continue
    }

    // Comments
    if (ch === '/' && text[i + 1] === '/') {
      const start = i
      while (i < len && text[i] !== '\n') i++
      if (!allowJsonc) {
        out.push(makeDiag(state, start, i, 'error', 'Comments are not allowed in standard JSON', source))
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const start = i
      i += 2
      let closed = false
      while (i < len) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        recordSyntax(start, 'Unclosed block comment')
        out.push(makeDiag(state, start, Math.min(start + 2, len), 'error', 'Unclosed block comment', source))
        break
      }
      if (!allowJsonc) {
        out.push(makeDiag(state, start, i, 'error', 'Comments are not allowed in standard JSON', source))
      }
      continue
    }

    const top = stack[stack.length - 1]

    if (ch === '{') {
      if (top && top.kind === 'object' && top.expect !== 'value') {
        recordSyntax(i, 'Unexpected "{"')
      }
      stack.push({ kind: 'object', keys: new Set(), expect: 'key-or-end', openPos: i })
      i++
      continue
    }

    if (ch === '[') {
      if (top && top.kind === 'object' && top.expect !== 'value') {
        recordSyntax(i, 'Unexpected "["')
      }
      stack.push({ kind: 'array', expect: 'value-or-end', openPos: i })
      i++
      continue
    }

    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? 'object' : 'array'
      if (!top || top.kind !== expected) {
        recordSyntax(i, `Unexpected "${ch}"`)
      } else {
        stack.pop()
        finishValue()
      }
      i++
      continue
    }

    if (ch === ':') {
      if (top && top.kind === 'object' && top.expect === 'colon') {
        top.expect = 'value'
      } else {
        recordSyntax(i, 'Unexpected ":"')
      }
      i++
      continue
    }

    if (ch === ',') {
      const commaPos = i
      i++
      // Look ahead past whitespace & comments for trailing comma
      let j = i
      while (j < len) {
        const c = text[j]
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
          j++
        } else if (c === '/' && text[j + 1] === '/') {
          while (j < len && text[j] !== '\n') j++
        } else if (c === '/' && text[j + 1] === '*') {
          j += 2
          while (j < len && !(text[j] === '*' && text[j + 1] === '/')) j++
          j += 2
        } else {
          break
        }
      }
      const nextCh = text[j]
      if (nextCh === '}' || nextCh === ']') {
        if (!allowJsonc) {
          out.push(makeDiag(state, commaPos, commaPos + 1, 'error', 'Trailing comma is not allowed in standard JSON', source))
        }
        continue
      }
      if (top && top.expect === 'comma-or-end') {
        top.expect = top.kind === 'object' ? 'key-or-end' : 'value-or-end'
      } else {
        recordSyntax(commaPos, 'Unexpected ","')
      }
      continue
    }

    // String literal
    if (ch === '"') {
      const start = i
      i++
      let closed = false
      while (i < len) {
        const c = text[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '"') {
          i++
          closed = true
          break
        }
        if (c === '\n' || c === '\r') {
          break
        }
        i++
      }
      if (!closed) {
        recordSyntax(start, 'Unterminated string literal')
        continue
      }
      if (top && top.kind === 'object' && top.expect === 'key-or-end') {
        let keyName = text.slice(start + 1, i - 1)
        try {
          keyName = JSON.parse(text.slice(start, i)) as string
        } catch {
          // Keep raw slice if escape was invalid
        }
        if (top.keys.has(keyName)) {
          const dupDiag = makeDiag(state, start, i, 'warning', `Duplicate object key "${keyName}"`, source)
          dupDiag.actions = [
            {
              name: 'Remove duplicate',
              apply(view, from) {
                const ln = view.state.doc.lineAt(Math.min(from, view.state.doc.length))
                view.dispatch({
                  changes: { from: ln.from, to: Math.min(view.state.doc.length, ln.to + 1), insert: '' }
                })
              }
            }
          ]
          out.push(dupDiag)
        } else {
          top.keys.add(keyName)
        }
        top.lastKey = keyName
        top.expect = 'colon'
      } else {
        finishValue()
      }
      continue
    }

    // Number / boolean / null literals
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i
      const rest = text.slice(i)
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest)
      if (m) {
        i += m[0].length
        if (top && top.kind === 'object' && top.expect === 'key-or-end') {
          recordSyntax(start, 'Object keys must be double-quoted strings')
        } else {
          finishValue()
        }
      } else {
        recordSyntax(start, 'Invalid number literal')
        i++
      }
      continue
    }

    if (text.startsWith('true', i) && !/[A-Za-z0-9_$]/.test(text[i + 4] ?? '')) {
      i += 4
      finishValue()
      continue
    }
    if (text.startsWith('false', i) && !/[A-Za-z0-9_$]/.test(text[i + 5] ?? '')) {
      i += 5
      finishValue()
      continue
    }
    if (text.startsWith('null', i) && !/[A-Za-z0-9_$]/.test(text[i + 4] ?? '')) {
      i += 4
      finishValue()
      continue
    }

    // Unrecognized token (e.g. single-quoted string or unquoted key)
    const start = i
    if (ch === "'") {
      recordSyntax(start, 'JSON strings must use double quotes (") instead of single quotes')
    } else if (rootDone && !top) {
      recordSyntax(start, `Unexpected token "${ch}" after JSON value`)
    } else {
      recordSyntax(start, `Unexpected token "${ch}"`)
    }
    while (i < len && !/[\s,:{}\[\]"]/.test(text[i])) i++
    if (i === start) i++
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]
    recordSyntax(
      unclosed.openPos,
      unclosed.kind === 'object' ? 'Unclosed object "{"' : 'Unclosed array "["'
    )
  }

  return { firstSyntaxOffset, firstSyntaxMessage }
}

function extractJsonParseOffset(
  errMsg: string,
  state: EditorState,
  offsetMap: number[] | null
): number | null {
  // Chromium / V8 / Node: "... at position 42 (line 4 column 5)" or "at position 42"
  const posMatch = /\bposition\s+(\d+)\b/i.exec(errMsg)
  if (posMatch) {
    const pos = Number(posMatch[1])
    if (Number.isFinite(pos)) {
      if (offsetMap) {
        return offsetMap[Math.min(pos, Math.max(0, offsetMap.length - 1))] ?? state.doc.length
      }
      return pos
    }
  }
  const lineColMatch = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(errMsg)
  if (lineColMatch) {
    return lineColToOffset(state, Number(lineColMatch[1]), Number(lineColMatch[2]))
  }
  return null
}

function lintJson(state: EditorState, path: string, langId: string, out: Diagnostic[]): void {
  const text = state.doc.toString()
  if (!text.trim()) return
  const allowJsonc = isJsoncFile(path, langId)
  const source = allowJsonc ? 'jsonc' : 'json'

  const struct = scanJsonStructure(state, text, allowJsonc, out)

  const targetText = allowJsonc ? stripComments(text) : text
  try {
    JSON.parse(targetText)
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    const offsetMap = allowJsonc ? buildStrippedOffsetMap(text) : null
    const parsedOffset = extractJsonParseOffset(rawMsg, state, offsetMap)
    const offset = parsedOffset ?? struct.firstSyntaxOffset ?? Math.max(0, text.length - 1)
    const errLine = state.doc.lineAt(Math.max(0, Math.min(offset, state.doc.length))).number

    // Avoid duplicating a strict-JSON comment/trailing-comma error already reported on the same line
    const alreadyOnLine = out.some(
      (d) => d.source === source && d.severity === 'error' && state.doc.lineAt(d.from).number === errLine
    )
    if (!alreadyOnLine) {
      const cleanMsg =
        parsedOffset === null && struct.firstSyntaxMessage
          ? struct.firstSyntaxMessage
          : rawMsg.replace(/^JSON\.parse:\s*/i, '').replace(/^JSON Parse error:\s*/i, '')
      out.push(makeDiag(state, offset, offset + 1, 'error', cleanMsg, source))
    }
  }
}

// ── 3. YAML Linter ───────────────────────────────────────────────────────────

function lintYaml(state: EditorState, out: Diagnostic[]): void {
  const text = state.doc.toString()
  if (!text.trim()) return

  const first = parseDocument(text, { prettyErrors: false, uniqueKeys: true })
  const docs: ReadonlyArray<{ errors: typeof first.errors; warnings: typeof first.warnings }> =
    first.errors.some((e) => e.code === 'MULTIPLE_DOCS')
      ? parseAllDocuments(text, { prettyErrors: false, uniqueKeys: true })
      : [first]

  for (const doc of docs) {
    for (const err of doc.errors) {
      const [start, end] = err.pos ?? [0, 1]
      out.push(makeDiag(state, start, end, 'error', err.message.split('\n')[0] || err.message, 'yaml'))
      if (out.length >= MAX_TOTAL_DIAGNOSTICS) return
    }
    for (const warn of doc.warnings) {
      const [start, end] = warn.pos ?? [0, 1]
      out.push(makeDiag(state, start, end, 'warning', warn.message.split('\n')[0] || warn.message, 'yaml'))
      if (out.length >= MAX_TOTAL_DIAGNOSTICS) return
    }
  }
}

// ── 4. TOML Structural Validator ─────────────────────────────────────────────

function stripTomlCommentOutsideStrings(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote === '"') {
      if (c === '\\') {
        i++
        continue
      }
      if (c === '"') quote = null
    } else if (quote === "'") {
      if (c === "'") quote = null
    } else {
      if (c === '"' || c === "'") quote = c
      else if (c === '#') return line.slice(0, i)
    }
  }
  return line
}

function lintToml(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const definedTables = new Set<string>()
  const sectionKeys = new Map<string, Set<string>>()
  let currentSection = ''
  sectionKeys.set('', new Set())

  let multilineQuote: '"""' | "'''" | null = null
  let multilineStart = 0
  const bracketStack: Array<{ ch: '[' | '{'; pos: number }> = []

  const scanValueTokens = (
    raw: string,
    baseOffset: number,
    startIdx: number
  ): void => {
    let i = startIdx
    while (i < raw.length) {
      if (multilineQuote) {
        const closeIdx = raw.indexOf(multilineQuote, i)
        if (closeIdx === -1) return
        if (multilineQuote === '"""' && closeIdx > 0 && raw[closeIdx - 1] === '\\') {
          i = closeIdx + 1
          continue
        }
        i = closeIdx + 3
        multilineQuote = null
        continue
      }

      const c = raw[i]
      if (c === '#') return
      if (c === ' ' || c === '\t') {
        i++
        continue
      }
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
        const delim = raw.slice(i, i + 3) as '"""' | "'''"
        multilineQuote = delim
        multilineStart = baseOffset + i
        i += 3
        continue
      }
      if (c === '"' || c === "'") {
        const q = c
        const qStart = baseOffset + i
        i++
        let closed = false
        while (i < raw.length) {
          if (q === '"' && raw[i] === '\\') {
            i += 2
            continue
          }
          if (raw[i] === q) {
            i++
            closed = true
            break
          }
          i++
        }
        if (!closed) {
          out.push(makeDiag(state, qStart, baseOffset + raw.length, 'error', 'Unclosed string literal in TOML', 'toml'))
        }
        continue
      }
      if (c === '[' || c === '{') {
        bracketStack.push({ ch: c, pos: baseOffset + i })
        i++
        continue
      }
      if (c === ']' || c === '}') {
        const match = c === ']' ? '[' : '{'
        const last = bracketStack[bracketStack.length - 1]
        if (!last || last.ch !== match) {
          out.push(makeDiag(state, baseOffset + i, baseOffset + i + 1, 'error', `Unexpected "${c}" in TOML`, 'toml'))
        } else {
          bracketStack.pop()
        }
        i++
        continue
      }
      i++
    }
  }

  function splitTomlDottedKey(raw: string): string[] | null {
    const segs: string[] = []
    let cur = ''
    let inQ: '"' | "'" | null = null
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i]
      if (inQ) {
        cur += c
        if (inQ === '"' && c === '\\' && i + 1 < raw.length) {
          cur += raw[++i]
          continue
        }
        if (c === inQ) inQ = null
      } else if (c === '"' || c === "'") {
        inQ = c
        cur += c
      } else if (c === '.') {
        const trimmedSeg = cur.trim()
        if (!trimmedSeg) return null
        segs.push(trimmedSeg)
        cur = ''
      } else {
        cur += c
      }
    }
    if (inQ) return null
    const last = cur.trim()
    if (!last) return null
    segs.push(last)
    return segs
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text

    if (multilineQuote || bracketStack.length > 0) {
      scanValueTokens(text, lineObj.from, 0)
      continue
    }

    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const leadSpaces = text.length - text.trimStart().length

    // Table header `[a.b]` or array of tables `[[a.b]]`
    if (trimmed.startsWith('[')) {
      const noComment = stripTomlCommentOutsideStrings(trimmed).trim()
      const isArrayTable = noComment.startsWith('[[')
      const openLen = isArrayTable ? 2 : 1
      const closeStr = isArrayTable ? ']]' : ']'
      if (!noComment.endsWith(closeStr) || noComment.length <= openLen * 2) {
        out.push(
          makeDiag(
            state,
            lineObj.from + leadSpaces,
            lineObj.to,
            'error',
            `Invalid TOML table header (expected closing "${closeStr}")`,
            'toml'
          )
        )
        continue
      }
      const headerBody = noComment.slice(openLen, noComment.length - openLen).trim()
      const segs = splitTomlDottedKey(headerBody)
      const validHeader =
        headerBody.length > 0 &&
        segs !== null &&
        segs.every((s) => /^(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')$/.test(s))
      if (!validHeader || !segs) {
        out.push(
          makeDiag(
            state,
            lineObj.from + leadSpaces,
            lineObj.to,
            'error',
            `Malformed TOML table name "${headerBody}"`,
            'toml'
          )
        )
        continue
      }
      const normalizedTable = segs.map((s) => s.replace(/^["']|["']$/g, '')).join('.')
      if (!isArrayTable && definedTables.has(normalizedTable)) {
        out.push(
          makeDiag(
            state,
            lineObj.from + leadSpaces,
            lineObj.from + leadSpaces + noComment.length,
            'error',
            `Duplicate TOML table [${normalizedTable}]`,
            'toml'
          )
        )
      }
      if (!isArrayTable) definedTables.add(normalizedTable)
      currentSection = isArrayTable ? `${normalizedTable}#${ln}` : normalizedTable
      if (!sectionKeys.has(currentSection)) {
        sectionKeys.set(currentSection, new Set())
      }
      continue
    }

    // Key = value assignment
    let eqIdx = -1
    let inQuote: '"' | "'" | null = null
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (inQuote) {
        if (inQuote === '"' && c === '\\') {
          i++
          continue
        }
        if (c === inQuote) inQuote = null
      } else if (c === '"' || c === "'") {
        inQuote = c
      } else if (c === '#') {
        break
      } else if (c === '=') {
        eqIdx = i
        break
      }
    }

    if (eqIdx === -1) {
      out.push(
        makeDiag(
          state,
          lineObj.from + leadSpaces,
          lineObj.to,
          'error',
          'Expected "key = value" assignment or [table] header',
          'toml'
        )
      )
      continue
    }

    const rawKey = text.slice(0, eqIdx).trim()
    const rawVal = stripTomlCommentOutsideStrings(text.slice(eqIdx + 1)).trim()
    if (!rawKey) {
      out.push(makeDiag(state, lineObj.from + leadSpaces, lineObj.from + eqIdx + 1, 'error', 'Missing key before "="', 'toml'))
      continue
    }

    const keySegs = splitTomlDottedKey(rawKey)
    const validKey =
      keySegs !== null &&
      keySegs.every((s) => /^(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')$/.test(s))
    if (!validKey || !keySegs) {
      out.push(
        makeDiag(
          state,
          lineObj.from + leadSpaces,
          lineObj.from + eqIdx,
          'error',
          `Invalid TOML key "${rawKey}"`,
          'toml'
        )
      )
    } else {
      const normKey = keySegs.map((s) => s.replace(/^["']|["']$/g, '')).join('.')
      const seen = sectionKeys.get(currentSection)!
      if (seen.has(normKey)) {
        const dupToml = makeDiag(
          state,
          lineObj.from + leadSpaces,
          lineObj.from + eqIdx,
          'error',
          `Duplicate key "${normKey}" in section`,
          'toml'
        )
        dupToml.actions = [
          {
            name: 'Remove duplicate',
            apply(view, from) {
              const ln = view.state.doc.lineAt(Math.min(from, view.state.doc.length))
              view.dispatch({
                changes: { from: ln.from, to: Math.min(view.state.doc.length, ln.to + 1), insert: '' }
              })
            }
          }
        ]
        out.push(dupToml)
      } else {
        seen.add(normKey)
      }
    }

    if (!rawVal) {
      out.push(makeDiag(state, lineObj.from + eqIdx, lineObj.to, 'error', `Missing value for key "${rawKey}"`, 'toml'))
      continue
    }

    scanValueTokens(text, lineObj.from, eqIdx + 1)
    if (out.length >= MAX_TOTAL_DIAGNOSTICS) break
  }

  if (multilineQuote) {
    out.push(
      makeDiag(state, multilineStart, multilineStart + 3, 'error', `Unclosed multi-line string (${multilineQuote})`, 'toml')
    )
  }
  for (const unclosed of bracketStack) {
    out.push(
      makeDiag(
        state,
        unclosed.pos,
        unclosed.pos + 1,
        'error',
        unclosed.ch === '[' ? 'Unclosed array "[" in TOML' : 'Unclosed inline table "{" in TOML',
        'toml'
      )
    )
  }
}

// ── 5. XML / SVG Validator (DOMParser) ───────────────────────────────────────

function isXmlLikePath(path: string, langId: string): boolean {
  if (langId === 'xml' || langId === 'wsf') return true
  const lower = basename(path).toLowerCase()
  return /\.(xml|svg|plist|csproj|fsproj|vbproj|xaml|xsd|xsl|xslt|rss|atom|wsf|ps1xml|cdxml|psc1)$/.test(lower)
}

function lintXml(state: EditorState, out: Diagnostic[]): void {
  if (typeof DOMParser === 'undefined') return
  const text = state.doc.toString()
  if (!text.trim()) return

  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(text, 'application/xml')
    const errNode =
      doc.getElementsByTagName('parsererror')[0] ??
      doc.querySelector('parsererror')
    if (!errNode) return

    const raw = (errNode.textContent ?? 'Malformed XML').trim()
    // Extract line & col across Chromium/WebKit ("line 4 at column 12: ...") and Firefox ("Line Number 4, Column 12:")
    let line = 1
    let col = 1
    const webkitMatch = /line\s+(\d+)\s+at\s+column\s+(\d+)\s*:\s*([^\n]+)/i.exec(raw)
    const firefoxMatch = /Line Number\s+(\d+),\s*Column\s+(\d+)/i.exec(raw)
    let message = raw

    if (webkitMatch) {
      line = Number(webkitMatch[1])
      col = Number(webkitMatch[2])
      message = webkitMatch[3].trim()
    } else if (firefoxMatch) {
      line = Number(firefoxMatch[1])
      col = Number(firefoxMatch[2])
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
      message = lines.find((l) => !/^XML Parsing Error|^Location:|^Line Number/i.test(l)) ?? lines[0] ?? raw
    } else {
      const genericLine = /line\s+(\d+)/i.exec(raw)
      const genericCol = /col(?:umn)?\s+(\d+)/i.exec(raw)
      if (genericLine) line = Number(genericLine[1])
      if (genericCol) col = Number(genericCol[1])
      message = raw.replace(/^This page contains the following errors:\s*/i, '').split('\n')[0]?.trim() || 'Malformed XML'
    }

    const offset = lineColToOffset(state, line, col)
    out.push(makeDiag(state, offset, offset + 1, 'error', message, 'xml'))
  } catch {
    // Ignore DOMParser exceptions
  }
}

// ── 6. HTML Tag Balance Validator ────────────────────────────────────────────

const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title'])

const HTML_OPTIONAL_CLOSE_TAGS = new Set([
  'p',
  'li',
  'dt',
  'dd',
  'option',
  'optgroup',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'colgroup'
])

function lintHtml(state: EditorState, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  const stack: Array<{ tag: string; from: number; to: number }> = []
  let i = 0

  while (i < len) {
    const lt = text.indexOf('<', i)
    if (lt === -1) break
    i = lt

    // HTML comment `<!-- ... -->`
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      if (end === -1) {
        out.push(makeDiag(state, i, i + 4, 'error', 'Unclosed HTML comment "<!--"', 'html'))
        return
      }
      i = end + 3
      continue
    }

    // CDATA `<![CDATA[ ... ]]>`
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9)
      if (end === -1) {
        out.push(makeDiag(state, i, i + 9, 'error', 'Unclosed CDATA section', 'html'))
        return
      }
      i = end + 3
      continue
    }

    // DOCTYPE / processing instruction `<!...>` or `<?...>`
    if (text[i + 1] === '!' || text[i + 1] === '?') {
      const end = text.indexOf('>', i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }

    // Closing tag `</name>`
    if (text[i + 1] === '/') {
      const m = /^<\/([A-Za-z][A-Za-z0-9:_-]*)\s*>/.exec(text.slice(i, i + 128))
      if (!m) {
        i++
        continue
      }
      const tag = m[1].toLowerCase()
      const tagFrom = i
      const tagTo = i + m[0].length
      i = tagTo

      if (HTML_VOID_TAGS.has(tag)) continue

      // Find matching open tag in stack
      let matchIdx = -1
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === tag) {
          matchIdx = k
          break
        }
      }

      if (matchIdx === -1) {
        out.push(makeDiag(state, tagFrom, tagTo, 'error', `Unexpected closing tag </${tag}>`, 'html'))
      } else {
        // Check if any non-optional tags above matchIdx were left unclosed
        for (let k = stack.length - 1; k > matchIdx; k--) {
          const unclosed = stack[k]
          if (!HTML_OPTIONAL_CLOSE_TAGS.has(unclosed.tag)) {
            out.push(
              makeDiag(
                state,
                tagFrom,
                tagTo,
                'error',
                `Mismatched closing tag </${tag}>; expected </${unclosed.tag}>`,
                'html'
              )
            )
            break
          }
        }
        stack.length = matchIdx
      }
      if (out.length >= 60) return
      continue
    }

    // Opening tag `<name ...>`
    const openMatch = /^<([A-Za-z][A-Za-z0-9:_-]*)(?=[\s/>]|$)/.exec(text.slice(i, i + 128))
    if (!openMatch) {
      i++
      continue
    }
    const tag = openMatch[1].toLowerCase()
    const tagStart = i
    let j = i + openMatch[0].length
    let attrQuote: '"' | "'" | null = null
    let tagEnd = -1

    while (j < len) {
      const c = text[j]
      if (attrQuote) {
        if (c === attrQuote) attrQuote = null
      } else if (c === '"' || c === "'") {
        attrQuote = c
      } else if (c === '>') {
        tagEnd = j + 1
        break
      }
      j++
    }

    if (tagEnd === -1) {
      out.push(makeDiag(state, tagStart, Math.min(tagStart + openMatch[0].length, len), 'error', `Unclosed tag <${tag}>`, 'html'))
      return
    }

    const selfClosing = text[tagEnd - 2] === '/'
    i = tagEnd

    // Skip raw text bodies of <script>, <style>, <textarea>, <title>
    if (!selfClosing && HTML_RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'ig')
      closeRe.lastIndex = i
      const closeMatch = closeRe.exec(text)
      if (!closeMatch) {
        out.push(makeDiag(state, tagStart, tagEnd, 'error', `Unclosed <${tag}> tag`, 'html'))
        return
      }
      i = closeMatch.index + closeMatch[0].length
      continue
    }

    if (!selfClosing && !HTML_VOID_TAGS.has(tag)) {
      // Auto-close optional sibling tags (e.g. <li> inside <li>, <p> before block)
      const top = stack[stack.length - 1]
      if (top && top.tag === tag && HTML_OPTIONAL_CLOSE_TAGS.has(tag)) {
        stack.pop()
      }
      stack.push({ tag, from: tagStart, to: tagEnd })
    }
  }

  // Report remaining non-optional unclosed tags
  for (let k = stack.length - 1; k >= 0; k--) {
    const item = stack[k]
    if (HTML_OPTIONAL_CLOSE_TAGS.has(item.tag)) continue
    out.push(makeDiag(state, item.from, item.to, 'error', `Unclosed tag <${item.tag}>`, 'html'))
    if (out.length >= 60) break
  }
}

// ── 7. CSS / SCSS / Less Structural Validator ────────────────────────────────

function lintCssLike(state: EditorState, langId: string, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  const allowLineComments = langId === 'scss' || langId === 'less'
  const stack: Array<{ ch: '{' | '(' | '['; pos: number }> = []
  let i = 0

  while (i < len) {
    const ch = text[i]

    // Block comment `/* ... */`
    if (ch === '/' && text[i + 1] === '*') {
      const start = i
      const end = text.indexOf('*/', i + 2)
      if (end === -1) {
        out.push(makeDiag(state, start, start + 2, 'error', 'Unclosed block comment "/*"', langId))
        return
      }
      i = end + 2
      continue
    }

    // Line comment `// ...` (SCSS / Less)
    if (allowLineComments && ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl + 1
      continue
    }

    // Strings `"..."` or `'...'`
    if (ch === '"' || ch === "'") {
      const start = i
      const q = ch
      i++
      let closed = false
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === q) {
          i++
          closed = true
          break
        }
        if (text[i] === '\n') break
        i++
      }
      if (!closed) {
        out.push(makeDiag(state, start, Math.min(i, len), 'error', 'Unclosed string literal', langId))
      }
      continue
    }

    // Unquoted `url(...)`
    if (
      (ch === 'u' || ch === 'U') &&
      /^url\(\s*[^"'\s)]/i.test(text.slice(i, i + 16))
    ) {
      const closeParen = text.indexOf(')', i + 4)
      if (closeParen !== -1) {
        i = closeParen + 1
        continue
      }
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ ch, pos: i })
      i++
      continue
    }

    if (ch === '}' || ch === ')' || ch === ']') {
      const want = ch === '}' ? '{' : ch === ')' ? '(' : '['
      const top = stack[stack.length - 1]
      if (!top || top.ch !== want) {
        out.push(makeDiag(state, i, i + 1, 'error', `Unmatched closing "${ch}"`, langId))
      } else {
        stack.pop()
      }
      i++
      continue
    }

    i++
  }

  for (let k = stack.length - 1; k >= 0; k--) {
    const item = stack[k]
    const label = item.ch === '{' ? 'block "{"' : item.ch === '(' ? 'parenthesis "("' : 'bracket "["'
    out.push(makeDiag(state, item.pos, item.pos + 1, 'error', `Unclosed ${label}`, langId))
    if (out.length >= 60) break
  }
}

// ── 8. CSV / TSV Validator ───────────────────────────────────────────────────

function lintDelimited(state: EditorState, delimiter: ',' | '\t' | '|' | ';', out: Diagnostic[]): void {
  const text = state.doc.toString()
  const source = delimiter === '\t' ? 'tsv' : delimiter === '|' ? 'psv' : 'csv'
  const len = text.length
  if (len === 0) return

  let i = 0
  let expectedCols: number | null = null
  let warnings = 0

  while (i < len) {
    const rowStart = i
    // Skip pure empty lines
    if (text[i] === '\n') {
      i++
      continue
    }
    if (text[i] === '\r') {
      i += text[i + 1] === '\n' ? 2 : 1
      continue
    }

    let cols = 1
    let rowEnd = i

    while (i < len) {
      const c = text[i]
      if (c === '"') {
        const quoteStart = i
        i++
        let closed = false
        while (i < len) {
          if (text[i] === '"') {
            if (text[i + 1] === '"') {
              i += 2
              continue
            }
            i++
            closed = true
            break
          }
          i++
        }
        if (!closed) {
          out.push(makeDiag(state, quoteStart, Math.min(quoteStart + 1, len), 'error', 'Unclosed quoted field', source))
          return
        }
        continue
      }
      if (c === delimiter) {
        cols++
        i++
        continue
      }
      if (c === '\n' || c === '\r') {
        rowEnd = i
        i += c === '\r' && text[i + 1] === '\n' ? 2 : 1
        break
      }
      i++
      rowEnd = i
    }

    if (expectedCols === null) {
      expectedCols = cols
    } else if (cols !== expectedCols && warnings < 50) {
      warnings++
      const rowNum = state.doc.lineAt(Math.min(rowStart, state.doc.length)).number
      out.push(
        makeDiag(
          state,
          rowStart,
          Math.max(rowStart + 1, rowEnd),
          'warning',
          `Row ${rowNum} has ${cols} column${cols === 1 ? '' : 's'}, expected ${expectedCols}`,
          source
        )
      )
    }
  }
}

// ── 9. Dotenv / INI Validator ────────────────────────────────────────────────

function lintEnvOrIni(state: EditorState, isDotenv: boolean, out: Diagnostic[]): void {
  const doc = state.doc
  const source = isDotenv ? 'dotenv' : 'ini'
  let section = ''
  const seenBySection = new Map<string, Set<string>>()
  seenBySection.set('', new Set())

  let openQuote: '"' | "'" | '`' | null = null
  let openQuotePos = 0

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text

    if (openQuote) {
      // Scan for matching closing quote across multi-line .env values
      for (let i = 0; i < text.length; i++) {
        if (openQuote === '"' && text[i] === '\\') {
          i++
          continue
        }
        if (text[i] === openQuote) {
          openQuote = null
          break
        }
      }
      continue
    }

    const trimmed = text.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('#') || (!isDotenv && trimmed.startsWith(';'))) continue

    const lead = text.length - text.trimStart().length

    // INI section header `[section]`
    if (!isDotenv && trimmed.startsWith('[')) {
      const noComment = trimmed.replace(/\s+[#;].*$/, '').trim()
      if (!noComment.endsWith(']') || noComment.length < 3) {
        out.push(makeDiag(state, lineObj.from + lead, lineObj.to, 'warning', 'Unclosed INI section header', source))
      } else {
        section = noComment.slice(1, -1).trim().toLowerCase()
        if (!seenBySection.has(section)) seenBySection.set(section, new Set())
      }
      continue
    }

    const body = isDotenv ? trimmed.replace(/^export\s+/, '') : trimmed
    const eqIdx = body.indexOf('=')
    if (eqIdx === -1) {
      out.push(
        makeDiag(
          state,
          lineObj.from + lead,
          lineObj.to,
          'warning',
          isDotenv ? 'Malformed .env line: expected KEY=VALUE' : 'Malformed INI line: expected key = value',
          source
        )
      )
      continue
    }

    const rawKey = body.slice(0, eqIdx).trim()
    if (!rawKey) {
      out.push(makeDiag(state, lineObj.from + lead, lineObj.to, 'warning', 'Missing key before "="', source))
      continue
    }

    const normKey = isDotenv ? rawKey : rawKey.toLowerCase()
    const seen = seenBySection.get(section)!
    if (seen.has(normKey)) {
      const keyStart = lineObj.from + text.indexOf(rawKey)
      const dupIni = makeDiag(
        state,
        keyStart,
        keyStart + rawKey.length,
        'warning',
        `Duplicate key "${rawKey}"`,
        source
      )
      dupIni.actions = [
        {
          name: 'Remove duplicate',
          apply(view, from) {
            const ln = view.state.doc.lineAt(Math.min(from, view.state.doc.length))
            view.dispatch({
              changes: { from: ln.from, to: Math.min(view.state.doc.length, ln.to + 1), insert: '' }
            })
          }
        }
      ]
      out.push(dupIni)
    } else {
      seen.add(normKey)
    }

    // Track multi-line quoted value in .env
    if (isDotenv) {
      const rawVal = body.slice(eqIdx + 1).trimStart()
      const first = rawVal[0]
      if (first === '"' || first === "'" || first === '`') {
        let closed = false
        for (let i = 1; i < rawVal.length; i++) {
          if (first === '"' && rawVal[i] === '\\') {
            i++
            continue
          }
          if (rawVal[i] === first) {
            closed = true
            break
          }
        }
        if (!closed) {
          openQuote = first
          openQuotePos = lineObj.from + text.indexOf(first, text.indexOf('='))
        }
      }
    }

    if (out.length >= MAX_TOTAL_DIAGNOSTICS) break
  }

  if (openQuote) {
    out.push(makeDiag(state, openQuotePos, openQuotePos + 1, 'error', `Unclosed quoted value (${openQuote})`, source))
  }
}

// ── 10. Lezer AST Syntax Error Walker ────────────────────────────────────────

const LEZER_LINT_LANGS = new Set([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
  'python',
  'rust',
  'go',
  'c',
  'cpp',
  'java',
  'php',
  'sql',
  'vue',
  'angular',
  'wat',
  'css',
  'scss',
  'less',
  'html'
])

const HASH_COMMENT_LANGS = new Set([
  'python',
  'ruby',
  'shellscript',
  'yaml',
  'toml',
  'ini',
  'dotenv',
  'dockerfile',
  'makefile',
  'powershell'
])

function describeSyntaxError(state: EditorState, from: number, to: number, langId: string): string {
  const doc = state.doc
  const len = doc.length
  const safeFrom = Math.max(0, Math.min(from, len))
  const safeTo = Math.max(safeFrom, Math.min(to, len))
  const line = doc.lineAt(safeFrom)
  const lineText = line.text
  const relPos = safeFrom - line.from
  const usesHashComment = HASH_COMMENT_LANGS.has(langId)
  const isRust = langId === 'rust'

  // Check for unclosed quote on the same line
  let quote: string | null = null
  for (let i = 0; i < lineText.length; i++) {
    const c = lineText[i]
    if (quote) {
      if (c === '\\') {
        i++
        continue
      }
      if (c === quote) quote = null
    } else if (c === '"') {
      quote = c
    } else if (c === "'") {
      // Ignore Rust lifetime / label tokens like `'a`, `'static`, `'_` (not followed by closing `'`)
      if (isRust && /^[A-Za-z_]/.test(lineText[i + 1] ?? '') && lineText[i + 2] !== "'") {
        continue
      }
      quote = c
    } else if (c === '/' && lineText[i + 1] === '/') {
      break
    } else if (usesHashComment && c === '#') {
      break
    }
  }
  if (quote) {
    return `Unclosed string literal (${quote})`
  }

  const snippet = doc.sliceString(safeFrom, Math.min(safeTo, safeFrom + 24)).trim()
  if (snippet === ')' || snippet === ']' || snippet === '}') {
    return `Unexpected closing "${snippet}"`
  }
  if (snippet === '(' || snippet === '[' || snippet === '{') {
    return `Unclosed "${snippet}"`
  }

  const afterChar = lineText[relPos]
  if (afterChar === ')' || afterChar === ']' || afterChar === '}') {
    return `Unexpected closing "${afterChar}"`
  }

  if (snippet.length > 0 && snippet.length <= 20 && !snippet.includes('\n')) {
    return `Syntax error near "${snippet}"`
  }

  const beforeChar = relPos > 0 ? lineText[relPos - 1] : ''
  if (beforeChar === '(' || beforeChar === '[' || beforeChar === '{') {
    return `Unclosed "${beforeChar}" or missing expression`
  }

  return 'Syntax error'
}

function lintLezerTree(state: EditorState, langId: string, out: Diagnostic[]): void {
  if (!LEZER_LINT_LANGS.has(langId)) return
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, 250_000), 60) ?? syntaxTree(state)
  if (!tree || tree.length === 0) return

  const rawSpans: Array<{ from: number; to: number }> = []
  tree.iterate({
    enter(node) {
      if (node.type.isError) {
        rawSpans.push({ from: node.from, to: node.to })
        if (rawSpans.length >= MAX_LEZER_ERRORS * 3) return false
        return false // Don't descend inside error nodes
      }
      return undefined
    }
  })

  if (rawSpans.length === 0) return

  // Coalesce adjacent error spans within 2 chars
  const merged: Array<{ from: number; to: number }> = []
  for (const span of rawSpans) {
    const prev = merged[merged.length - 1]
    if (prev && span.from <= prev.to + 2) {
      prev.to = Math.max(prev.to, span.to)
    } else {
      merged.push({ from: span.from, to: span.to })
    }
  }

  // Track lines already reported by a dedicated structural checker (e.g. CSS/HTML)
  const existingErrorLines = new Set<number>()
  for (const d of out) {
    existingErrorLines.add(state.doc.lineAt(Math.min(d.from, state.doc.length)).number)
  }

  let added = 0
  for (const span of merged) {
    if (added >= MAX_LEZER_ERRORS) break
    const ln = state.doc.lineAt(Math.min(span.from, state.doc.length)).number
    if ((langId === 'css' || langId === 'scss' || langId === 'less' || langId === 'html') && existingErrorLines.has(ln)) {
      continue
    }
    const msg = describeSyntaxError(state, span.from, span.to, langId)
    out.push(makeDiag(state, span.from, span.to, 'error', msg, 'syntax'))
    added++
  }
}

// ── Public Built-in Standard Lint Entry Point ────────────────────────────────

function lintMakefile(state: EditorState, out: Diagnostic[]): void {
  let inTarget = false
  let prevContinued = false
  const totalLines = state.doc.lines
  for (let ln = 1; ln <= totalLines; ln++) {
    const line = state.doc.line(ln)
    const text = line.text
    const trimmed = text.trim()

    if (prevContinued) {
      prevContinued = trimmed.endsWith('\\')
      continue
    }

    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }

    // Directives and variable assignments end a recipe block
    if (/^(?:ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|define|endef|export|unexport|override|vpath)\b/.test(trimmed)) {
      inTarget = false
      prevContinued = trimmed.endsWith('\\')
      continue
    }

    if (/^[A-Za-z_][A-Za-z0-9_.-]*\s*(?:::?|\?|\+|!)?=/.test(text)) {
      inTarget = false
      prevContinued = trimmed.endsWith('\\')
      continue
    }

    // Rule target line (`target: deps`, not `:=` assignment)
    if (!/^[ \t]/.test(text) && /^[^:=\t#]+::?(?!=)/.test(text)) {
      inTarget = true
      prevContinued = trimmed.endsWith('\\')
      continue
    }

    if (text.startsWith('\t')) {
      prevContinued = trimmed.endsWith('\\')
      continue
    }

    if (inTarget && /^ +/.test(text)) {
      const leadLen = text.match(/^ +/)?.[0].length ?? 1
      const range = clampRange(state, line.from, line.from + leadLen)
      out.push({
        from: range.from,
        to: range.to,
        severity: 'error',
        source: 'Makefile',
        message: 'Makefile recipe lines must be indented with a tab character, not spaces'
      })
      if (out.length >= MAX_TOTAL_DIAGNOSTICS) return
    } else if (!/^[ \t]/.test(text)) {
      inTarget = false
    }
    prevContinued = trimmed.endsWith('\\')
  }
}

/**
 * Fast, zero-subprocess built-in syntax & structural linter for all common
 * text, config, data, markup, and Lezer-parsed programming languages.
 */
export function runStandardLint(
  state: EditorState,
  path: string,
  langId: string
): Diagnostic[] {
  const out: Diagnostic[] = []
  const len = state.doc.length

  // Always check merge conflicts (fast line scan)
  lintMergeConflicts(state, out)

  if (len === 0 || len > MAX_LINT_BYTES) {
    return out
  }

  if (langId === 'json' || langId === 'jsonc') {
    lintJson(state, path, langId, out)
  } else if (langId === 'yaml') {
    lintYaml(state, out)
  } else if (langId === 'toml') {
    lintToml(state, out)
  } else if (isXmlLikePath(path, langId)) {
    lintXml(state, out)
  } else if (langId === 'html') {
    lintHtml(state, out)
    lintLezerTree(state, langId, out)
  } else if (langId === 'css' || langId === 'scss' || langId === 'less') {
    lintCssLike(state, langId, out)
    lintLezerTree(state, langId, out)
  } else if (langId === 'csv') {
    lintDelimited(state, ',', out)
  } else if (langId === 'tsv') {
    lintDelimited(state, '\t', out)
  } else if (langId === 'psv') {
    lintDelimited(state, '|', out)
  } else if (langId === 'ssv') {
    lintDelimited(state, ';', out)
  } else if (langId === 'dotenv') {
    lintEnvOrIni(state, true, out)
  } else if (langId === 'ini') {
    lintEnvOrIni(state, false, out)
  } else if (langId === 'makefile') {
    lintMakefile(state, out)
  } else {
    lintLezerTree(state, langId, out)
  }

  // Run universal & language-specific semantic lint checks (unused vars/imports, @deprecated,
  // duplicate CSS props/HTML IDs/JS keys, control-flow bugs, Trojan-Source Unicode, secrets,
  // Markdown anchors/footnotes, CSS undefined vars/units, SVG broken url(#id), etc.)
  const semantic = runSemanticLint(state, path, langId)
  for (const d of semantic) {
    const duplicateSameSpan = out.some(
      (existing) => existing.from === d.from && existing.to === d.to && existing.message === d.message
    )
    if (!duplicateSameSpan) {
      out.push(d)
    }
  }

  out.sort((a, b) => a.from - b.from || a.to - b.to)
  return out.slice(0, MAX_TOTAL_DIAGNOSTICS)
}

// ── Built-in Lightweight Document Formatter ──────────────────────────────────

function formatXmlOrHtml(
  text: string,
  indentStr: string,
  isHtml: boolean
): { formatted: string; changed: boolean } | { error: string } {
  if (!isHtml && typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(text, 'application/xml')
    if (doc.getElementsByTagName('parsererror')[0]) {
      return { error: 'Cannot format invalid XML: fix syntax errors first' }
    }
  }

  // Tokenize preserving comments, CDATA, processing instructions, raw tags, and text
  const tokens: Array<{ type: 'open' | 'close' | 'self' | 'raw' | 'text'; tag?: string; content: string }> = []
  let i = 0
  const len = text.length

  while (i < len) {
    const lt = text.indexOf('<', i)
    if (lt === -1) {
      const tail = text.slice(i).trim()
      if (tail) tokens.push({ type: 'text', content: tail })
      break
    }
    if (lt > i) {
      const txt = text.slice(i, lt).trim()
      if (txt) tokens.push({ type: 'text', content: txt })
    }

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4)
      if (end === -1) return { error: 'Cannot format: unclosed comment' }
      tokens.push({ type: 'self', content: text.slice(lt, end + 3) })
      i = end + 3
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9)
      if (end === -1) return { error: 'Cannot format: unclosed CDATA section' }
      tokens.push({ type: 'raw', content: text.slice(lt, end + 3) })
      i = end + 3
      continue
    }
    if (text[lt + 1] === '!' || text[lt + 1] === '?') {
      const end = text.indexOf('>', lt + 2)
      if (end === -1) return { error: 'Cannot format: unclosed declaration' }
      tokens.push({ type: 'self', content: text.slice(lt, end + 1) })
      i = end + 1
      continue
    }

    // Find end of tag respecting attribute quotes
    let j = lt + 1
    let q: '"' | "'" | null = null
    while (j < len) {
      const c = text[j]
      if (q) {
        if (c === q) q = null
      } else if (c === '"' || c === "'") {
        q = c
      } else if (c === '>') {
        break
      }
      j++
    }
    if (j >= len) return { error: 'Cannot format: unclosed tag' }

    const rawTag = text.slice(lt, j + 1)
    i = j + 1

    if (rawTag.startsWith('</')) {
      const name = /^<\/([A-Za-z0-9:_-]+)/.exec(rawTag)?.[1]?.toLowerCase() ?? ''
      tokens.push({ type: 'close', tag: name, content: rawTag })
      continue
    }

    const name = /^<([A-Za-z0-9:_-]+)/.exec(rawTag)?.[1]?.toLowerCase() ?? ''
    const isSelf = rawTag.endsWith('/>') || (isHtml && HTML_VOID_TAGS.has(name))

    if (!isSelf && (name === 'pre' || name === 'code' || (isHtml && HTML_RAW_TEXT_TAGS.has(name)))) {
      const closeRe = new RegExp(`</${name}\\s*>`, 'ig')
      closeRe.lastIndex = i
      const m = closeRe.exec(text)
      if (m) {
        const end = m.index + m[0].length
        tokens.push({ type: 'raw', content: text.slice(lt, end) })
        i = end
        continue
      }
    }

    tokens.push({ type: isSelf ? 'self' : 'open', tag: name, content: rawTag })
  }

  const lines: string[] = []
  let depth = 0
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]
    const next = tokens[idx + 1]
    const after = tokens[idx + 2]

    // Keep short `<tag>text</tag>` inline on one line
    if (
      tok.type === 'open' &&
      next?.type === 'text' &&
      !next.content.includes('\n') &&
      next.content.length <= 80 &&
      after?.type === 'close' &&
      after.tag === tok.tag
    ) {
      lines.push(`${indentStr.repeat(depth)}${tok.content}${next.content}${after.content}`)
      idx += 2
      continue
    }

    // Keep empty `<tag></tag>` inline on one line
    if (tok.type === 'open' && next?.type === 'close' && next.tag === tok.tag) {
      lines.push(`${indentStr.repeat(depth)}${tok.content}${next.content}`)
      idx += 1
      continue
    }

    if (tok.type === 'close') {
      depth = Math.max(0, depth - 1)
      lines.push(`${indentStr.repeat(depth)}${tok.content}`)
    } else if (tok.type === 'open') {
      lines.push(`${indentStr.repeat(depth)}${tok.content}`)
      depth++
    } else if (tok.type === 'raw') {
      lines.push(`${indentStr.repeat(depth)}${tok.content}`)
    } else {
      lines.push(`${indentStr.repeat(depth)}${tok.content}`)
    }
  }

  const formatted = lines.map((l) => l.replace(/[ \t]+$/, '')).join('\n') + '\n'
  return { formatted, changed: formatted !== text }
}

function formatCss(
  text: string,
  langId: string,
  indentStr: string
): { formatted: string; changed: boolean } | { error: string } {
  // Quick structural validity check before touching formatting
  const allowLineComments = langId === 'scss' || langId === 'less'
  let braceDepth = 0
  let parenDepth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) return { error: 'Cannot format CSS: unclosed block comment' }
      i = end + 1
      continue
    }
    if (allowLineComments && c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? text.length : nl
      continue
    }
    if (c === '"' || c === "'") {
      const q = c
      i++
      while (i < text.length && text[i] !== q) {
        if (text[i] === '\\') i++
        if (text[i] === '\n') return { error: 'Cannot format CSS: unclosed string literal' }
        i++
      }
      if (i >= text.length) return { error: 'Cannot format CSS: unclosed string literal' }
      continue
    }
    if (c === '{') braceDepth++
    else if (c === '}') {
      braceDepth--
      if (braceDepth < 0) return { error: 'Cannot format CSS: unmatched "}"' }
    } else if (c === '(') parenDepth++
    else if (c === ')') {
      parenDepth--
      if (parenDepth < 0) return { error: 'Cannot format CSS: unmatched ")"' }
    }
  }
  if (braceDepth !== 0 || parenDepth !== 0) {
    return { error: 'Cannot format CSS: unclosed brace or parenthesis' }
  }

  // Clean line-preserving brace-indentation formatter
  const rawLines = text.split('\n')
  const outLines: string[] = []
  let depth = 0
  let inBlockComment = false

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('')
      }
      continue
    }

    if (inBlockComment) {
      outLines.push(`${indentStr.repeat(depth)}${trimmed}`)
      if (trimmed.includes('*/')) inBlockComment = false
      continue
    }

    const leadingCloses = /^}+/.exec(trimmed)?.[0].length ?? 0
    if (leadingCloses > 0) {
      depth = Math.max(0, depth - leadingCloses)
    }

    outLines.push(`${indentStr.repeat(depth)}${trimmed}`)

    // Count net brace delta outside strings and comments
    let opens = 0
    let closes = 0
    let q: '"' | "'" | null = null
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i]
      if (q) {
        if (c === '\\') {
          i++
          continue
        }
        if (c === q) q = null
      } else if (c === '"' || c === "'") {
        q = c
      } else if (c === '/' && trimmed[i + 1] === '*') {
        const end = trimmed.indexOf('*/', i + 2)
        if (end === -1) {
          inBlockComment = true
          break
        }
        i = end + 1
      } else if (allowLineComments && c === '/' && trimmed[i + 1] === '/') {
        break
      } else if (c === '{') {
        opens++
      } else if (c === '}') {
        closes++
      }
    }
    depth = Math.max(0, depth + opens - Math.max(0, closes - leadingCloses))
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === '') outLines.pop()
  const formatted = outLines.length > 0 ? outLines.join('\n') + '\n' : ''
  return { formatted, changed: formatted !== text }
}

function hasJsonComments(text: string): boolean {
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') {
        i++
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      return true
    }
  }
  return false
}

/**
 * Formats document text locally without external processes.
 * Returns `{ error }` if syntax is invalid so formatting never corrupts broken files.
 */
export function formatDocumentText(
  text: string,
  langId: string,
  tabSize: number
): { formatted: string; changed: boolean } | { error: string } {
  const spaces = Math.max(1, Math.min(8, Math.round(tabSize || 2)))
  const indentStr = ' '.repeat(spaces)

  if (!text.trim()) {
    return { formatted: text, changed: false }
  }

  if (langId === 'json') {
    try {
      const parsed = JSON.parse(text)
      const formatted = JSON.stringify(parsed, null, indentStr) + '\n'
      return { formatted, changed: formatted !== text }
    } catch (err) {
      return { error: `Cannot format invalid JSON: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (langId === 'jsonc') {
    // Validate JSONC first using stripComments so broken files are never altered.
    try {
      const parsed = JSON.parse(stripComments(text))
      // If there are no comments outside strings, use canonical JSON pretty-print.
      if (!hasJsonComments(text)) {
        const formatted = JSON.stringify(parsed, null, indentStr) + '\n'
        return { formatted, changed: formatted !== text }
      }
    } catch (err) {
      return { error: `Cannot format invalid JSONC: ${err instanceof Error ? err.message : String(err)}` }
    }
    // Comment-preserving whitespace cleanup for commented JSONC
    const formatted =
      text
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/, ''))
        .join('\n')
        .replace(/\n*$/, '\n')
    return { formatted, changed: formatted !== text }
  }

  if (langId === 'xml') {
    return formatXmlOrHtml(text, indentStr, false)
  }

  if (langId === 'html') {
    return formatXmlOrHtml(text, indentStr, true)
  }

  if (langId === 'css' || langId === 'scss' || langId === 'less') {
    return formatCss(text, langId, indentStr)
  }

  // Universal clean trailing-whitespace trim + final newline
  const lines = text.split('\n').map((line) => line.replace(/[ \t]+$/, ''))
  const formatted = lines.join('\n').replace(/\n*$/, '\n')
  return { formatted, changed: formatted !== text }
}

// ── Built-in Lightweight Code Outline Extractor ──────────────────────────────

function extractJsonSymbols(state: EditorState): OutlineSymbol[] {
  const text = state.doc.toString()
  const symbols: OutlineSymbol[] = []
  let depth = 0
  let i = 0
  const len = text.length

  while (i < len && symbols.length < MAX_SYMBOLS) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl + 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? len : end + 2
      continue
    }
    if (ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1)
      i++
      continue
    }
    if (ch === '"') {
      const start = i
      i++
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === '"') {
          i++
          break
        }
        i++
      }
      // Look ahead for `:` to identify object keys at top two object levels
      if (depth >= 1 && depth <= 2) {
        let j = i
        while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
        if (text[j] === ':') {
          const name = text.slice(start + 1, i - 1)
          const lineObj = state.doc.lineAt(start)
          symbols.push({
            name,
            kind: 'key',
            line: lineObj.number,
            col: start - lineObj.from + 1,
            depth: depth - 1
          })
        }
      }
      continue
    }
    i++
  }
  return symbols
}

function extractYamlSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let blockScalarIndent = -1

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    const indent = text.length - text.trimStart().length

    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue
      blockScalarIndent = -1
    }

    if (indent > 4) continue
    const m = /^(\s*)(?:-\s+)?("[^"]+"|'[^']+'|[A-Za-z0-9_./@-]+)\s*:(?:\s+(.*))?$/.exec(text)
    if (!m) continue
    const rawKey = m[2].replace(/^["']|["']$/g, '')
    const rest = (m[3] ?? '').trim()
    if (/^[|>][+-]?\d*$/.test(rest)) {
      blockScalarIndent = indent
    }
    symbols.push({
      name: rawKey,
      kind: indent === 0 ? 'section' : 'key',
      line: ln,
      col: indent + 1,
      depth: indent === 0 ? 0 : 1
    })
  }
  return symbols
}

function extractTomlSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const m = /^\s*(\[\[?)([^\]]+)(\]\]?)/.exec(text)
    if (!m) continue
    const name = m[2].trim()
    const depth = Math.min(3, name.split('.').length - 1)
    symbols.push({
      name: m[1] === '[[' ? `[${name}]` : name,
      kind: 'section',
      line: ln,
      col: text.indexOf('[') + 1,
      depth
    })
  }
  return symbols
}

function extractCssSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let depth = 0
  let inComment = false

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed) continue
    if (inComment) {
      if (trimmed.includes('*/')) inComment = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inComment = true
      continue
    }
    if (trimmed.startsWith('//')) continue

    if (trimmed.startsWith('@') && trimmed.includes('{')) {
      const label = trimmed.slice(0, trimmed.indexOf('{')).trim()
      symbols.push({
        name: label,
        kind: 'section',
        line: ln,
        col: text.indexOf('@') + 1,
        depth: Math.min(2, depth)
      })
    } else if (depth <= 1 && trimmed.includes('{') && !trimmed.startsWith('--')) {
      const sel = trimmed.slice(0, trimmed.indexOf('{')).trim()
      if (sel && !sel.includes(': ') && sel.length <= 80) {
        symbols.push({
          name: sel,
          kind: 'key',
          line: ln,
          col: text.length - text.trimStart().length + 1,
          depth: Math.min(2, depth)
        })
      }
    }

    for (const c of trimmed) {
      if (c === '{') depth++
      else if (c === '}') depth = Math.max(0, depth - 1)
    }
  }
  return symbols
}

function extractJsTsSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    const indent = text.length - text.trimStart().length
    const depth = indent >= 2 ? 1 : 0

    let m: RegExpExecArray | null
    if ((m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'class', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'interface', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth })
    } else if (
      (m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(trimmed))
    ) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    } else if (
      indent === 0 &&
      (m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(trimmed))
    ) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 0 })
    } else if (
      indent >= 2 &&
      indent <= 4 &&
      (m = /^(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/.exec(trimmed)) &&
      !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(m[1])
    ) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 1 })
    }
  }
  return symbols
}

function extractRustSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#[')) continue
    const indent = text.length - text.trimStart().length
    const depth = indent >= 4 ? 1 : 0

    let m: RegExpExecArray | null
    if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'class', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'interface', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+([^{]+)/.exec(trimmed))) {
      symbols.push({ name: `impl ${m[1].trim()}`, kind: 'section', line: ln, col: indent + 1, depth: 0 })
    } else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'section', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^macro_rules!\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: `${m[1]}!`, kind: 'function', line: ln, col: indent + 1, depth: 0 })
    }
  }
  return symbols
}

function extractPythonSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const m = /^(\s*)(?:(class)|(?:async\s+)?def)\s+([A-Za-z_]\w*)/.exec(text)
    if (!m) continue
    const indent = m[1].replace(/\t/g, '    ').length
    symbols.push({
      name: m[3],
      kind: m[2] ? 'class' : 'function',
      line: ln,
      col: m[1].length + 1,
      depth: Math.min(3, Math.floor(indent / 4))
    })
  }
  return symbols
}

function extractGoSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    let m: RegExpExecArray | null
    if ((m = /^func\s+\(([^)]+)\)\s+([A-Za-z_]\w*)/.exec(text))) {
      const recv = m[1].trim().split(/\s+/).pop() ?? ''
      symbols.push({ name: `${recv}.${m[2]}`, kind: 'function', line: ln, col: 1, depth: 0 })
    } else if ((m = /^func\s+([A-Za-z_]\w*)/.exec(text))) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: 1, depth: 0 })
    } else if ((m = /^type\s+([A-Za-z_]\w*)\s+(interface|struct)\b/.exec(text))) {
      symbols.push({
        name: m[1],
        kind: m[2] === 'interface' ? 'interface' : 'class',
        line: ln,
        col: 1,
        depth: 0
      })
    } else if ((m = /^type\s+([A-Za-z_]\w*)\b/.exec(text))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: 1, depth: 0 })
    }
  }
  return symbols
}

function extractCFamilySymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  const skipWords = new Set(['if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'delete'])

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#')) {
      continue
    }
    const indent = text.length - text.trimStart().length
    const depth = indent >= 2 ? 1 : 0

    let m: RegExpExecArray | null
    if ((m = /^(?:(?:public|private|protected|internal|abstract|sealed|static|final|partial)\s+)*(class|struct|record)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'class', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:(?:public|private|protected|internal)\s+)*interface\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'interface', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:(?:public|private|protected|internal)\s+)*enum\s+(?:class\s+)?([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^namespace\s+([A-Za-z_][\w.:]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'section', line: ln, col: indent + 1, depth: 0 })
    } else if (
      indent <= 4 &&
      (m = /^(?:[\w:<>*&\[\],?\s]+?\s+)?([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:where\s+[^{]+)?\{/.exec(trimmed)) &&
      !skipWords.has(m[1])
    ) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    }
  }
  return symbols
}

function extractPowerShellSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let inBlockComment = false

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed) continue

    if (inBlockComment) {
      if (trimmed.includes('#>')) inBlockComment = false
      continue
    }
    if (trimmed.startsWith('<#')) {
      if (!trimmed.includes('#>')) inBlockComment = true
      continue
    }

    const indent = text.length - text.trimStart().length
    const depth = indent >= 2 ? 1 : 0

    let m: RegExpExecArray | null
    if ((m = /^#region(?:\s+(.*))?$/i.exec(trimmed))) {
      symbols.push({
        name: m[1]?.trim() || 'region',
        kind: 'section',
        line: ln,
        col: indent + 1,
        depth: 0
      })
    } else if ((m = /^(function|filter)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)/i.exec(trimmed))) {
      symbols.push({
        name: m[2],
        kind: 'function',
        line: ln,
        col: indent + 1,
        depth,
        detail: m[1].toLowerCase() === 'filter' ? 'filter' : undefined
      })
    } else if ((m = /^class\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'class', line: ln, col: indent + 1, depth: 0 })
    } else if ((m = /^enum\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth: 0 })
    }
  }
  return symbols
}

function extractBatchSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('::') || /^@?rem(?=$|\s|[/.,;:=])/i.test(trimmed)) continue
    const m = /^:([A-Za-z0-9_.-]+)(?:\s|$)/.exec(trimmed)
    if (m) {
      symbols.push({
        name: `:${m[1]}`,
        kind: 'function',
        line: ln,
        col: text.indexOf(':') + 1,
        depth: 0
      })
    }
  }
  return symbols
}

function extractVBScriptSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let inClass = false

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith("'") || /^rem(?=$|\s|:)/i.test(trimmed)) continue
    const indent = text.length - text.trimStart().length

    if (/^end\s+class\b/i.test(trimmed)) {
      inClass = false
      continue
    }

    let m: RegExpExecArray | null
    if ((m = /^class\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      inClass = true
      symbols.push({ name: m[1], kind: 'class', line: ln, col: indent + 1, depth: 0 })
    } else if ((m = /^(?:(?:public|private)\s+)?(?:default\s+)?(sub|function)\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({
        name: m[2],
        kind: 'function',
        line: ln,
        col: indent + 1,
        depth: inClass ? 1 : 0,
        detail: m[1]
      })
    } else if ((m = /^(?:(?:public|private)\s+)?(?:default\s+)?property\s+(get|let|set)\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({
        name: m[2],
        kind: 'function',
        line: ln,
        col: indent + 1,
        depth: inClass ? 1 : 0,
        detail: `Property ${m[1]}`
      })
    } else if (!inClass && indent === 0 && (m = /^(?:(?:public|private)\s+)?const\s+([A-Za-z_]\w*)\s*=/i.exec(trimmed))) {
      symbols.push({
        name: m[1],
        kind: 'key',
        line: ln,
        col: indent + 1,
        depth: 0,
        detail: 'Const'
      })
    }
  }
  return symbols
}

function extractMakefileSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    if (!text || text[0] === '\t' || text[0] === '#' || text[0] === ' ') continue
    const targetMatch = /^([A-Za-z0-9_./%-]+)\s*::?(?!=)/.exec(text)
    if (targetMatch && !targetMatch[1].startsWith('.')) {
      symbols.push({ name: targetMatch[1], kind: 'section', line: ln, col: 1, depth: 0 })
      continue
    }
    const varMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:::?|\?|\+|!)?=/.exec(text)
    if (varMatch) {
      symbols.push({ name: varMatch[1], kind: 'key', line: ln, col: 1, depth: 0 })
    }
  }
  return symbols
}

function extractGenericSymbols(state: EditorState, langId: string): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('--')) continue
    const indent = text.length - text.trimStart().length
    const depth = indent >= 2 ? 1 : 0

    let m: RegExpExecArray | null
    if (langId === 'ini') {
      if ((m = /^\[([^\]]+)\]/.exec(trimmed))) {
        symbols.push({ name: m[1].trim(), kind: 'section', line: ln, col: indent + 1, depth: 0 })
      }
      continue
    }
    if (langId === 'dotenv') {
      if ((m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'key', line: ln, col: indent + 1, depth: 0 })
      }
      continue
    }
    if (langId === 'sql') {
      if ((m = /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([`"\[\]\w.]+)/i.exec(trimmed))) {
        symbols.push({
          name: m[2].replace(/[`"\[\]]/g, ''),
          kind: /function|procedure|trigger/i.test(m[1]) ? 'function' : 'section',
          line: ln,
          col: indent + 1,
          depth: 0,
          detail: m[1].toUpperCase()
        })
      }
      continue
    }
    if (langId === 'shellscript' || langId === 'powershell') {
      if ((m = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 0 })
      } else if ((m = /^function\s+([A-Za-z_][\w:-]*)/i.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 0 })
      }
      continue
    }

    // Generic declarations (Ruby, PHP, Zig, GraphQL, Prisma, Protobuf, Solidity, HCL, etc.)
    if ((m = /^(?:pub\s+|export\s+|abstract\s+)?(class|struct|contract|model|message|service|module)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'class', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+)?(interface|trait|protocol)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'interface', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+)?(type|enum|union|input|scalar)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+)*(?:fn|def|func|function)\s+([A-Za-z_][\w.!?]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    } else if ((m = /^(resource|data|variable|output|module|provider|locals)\s+"([^"]+)"(?:\s+"([^"]+)")?/.exec(trimmed))) {
      const label = m[3] ? `${m[1]} ${m[2]}.${m[3]}` : `${m[1]} ${m[2]}`
      symbols.push({ name: label, kind: 'section', line: ln, col: indent + 1, depth: 0 })
    }
  }
  return symbols
}

/**
 * Extracts navigable outline symbols from the current `EditorState` for all
 * major code, config, markup, and data languages.
 */
export function extractCodeSymbols(state: EditorState, langId: string): OutlineSymbol[] {
  if (state.doc.length === 0 || state.doc.length > MAX_LINT_BYTES) return []

  if (langId === 'json' || langId === 'jsonc') return extractJsonSymbols(state)
  if (langId === 'yaml') return extractYamlSymbols(state)
  if (langId === 'toml') return extractTomlSymbols(state)
  if (langId === 'css' || langId === 'scss' || langId === 'less') return extractCssSymbols(state)
  if (
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  ) {
    return extractJsTsSymbols(state)
  }
  if (langId === 'rust') return extractRustSymbols(state)
  if (langId === 'python') return extractPythonSymbols(state)
  if (langId === 'go') return extractGoSymbols(state)
  if (langId === 'c' || langId === 'cpp' || langId === 'java' || langId === 'csharp') {
    return extractCFamilySymbols(state)
  }
  if (langId === 'makefile') return extractMakefileSymbols(state)
  if (langId === 'powershell') return extractPowerShellSymbols(state)
  if (langId === 'bat') return extractBatchSymbols(state)
  if (langId === 'vbscript' || langId === 'wsf') return extractVBScriptSymbols(state)
  return extractGenericSymbols(state, langId)
}
