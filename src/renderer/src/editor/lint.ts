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
  hasBraceProfile,
  isXmlLikePath,
  lintBibtex,
  lintBraceLanguage,
  lintCmake,
  lintDiffPatch,
  lintHcl,
  lintKeywordBlockLanguage,
  lintLatex,
  lintLisp,
  lintNginx,
  lintPreprocessorBalance,
  lintProtobuf,
  lintTemplateExpressions,
  lintXmlDocument,
  looksLikeXmlContent
} from './lint-extended.ts'
import { analyzeDocumentScope, findClosestMatch } from './intelligence/scope-analyzer.ts'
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

// ── 5. XML / Custom XML / SVG Validator (Streaming + DOMParser) ──────────────

function lintXml(state: EditorState, out: Diagnostic[]): void {
  lintXmlDocument(state, out)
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

// ── 9. Dotenv / INI / REG / INF Validator ────────────────────────────────────

function lintEnvOrIni(state: EditorState, path: string, isDotenv: boolean, out: Diagnostic[]): void {
  const doc = state.doc
  const lowerBase = basename(path).toLowerCase()
  const isReg = !isDotenv && lowerBase.endsWith('.reg')
  const isProperties = !isDotenv && lowerBase.endsWith('.properties')
  const isSystemdUnit = !isDotenv && /\.(service|socket|timer|mount|target|path|slice|scope)$/.test(lowerBase)
  const source = isDotenv ? 'dotenv' : isReg ? 'reg' : isSystemdUnit ? 'systemd' : 'ini'
  let section = ''
  const seenBySection = new Map<string, Set<string>>()
  seenBySection.set('', new Set())

  let openQuote: '"' | "'" | '`' | null = null
  let openQuotePos = 0
  let inContinuation = false

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text

    if (inContinuation) {
      inContinuation = text.trimEnd().endsWith('\\')
      continue
    }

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

    // Windows `.reg` file banner (`Windows Registry Editor Version 5.00` or `REGEDIT4`)
    if (isReg && /^(?:Windows Registry Editor Version\s+[\d.]+|REGEDIT4)$/i.test(trimmed)) {
      continue
    }

    const lead = text.length - text.trimStart().length

    // INI / REG / INF section header `[section]` (or `[-HKEY_...]` deletion in `.reg`)
    if (!isDotenv && trimmed.startsWith('[')) {
      const noComment = trimmed.replace(/\s+[#;].*$/, '').trim()
      if (!noComment.endsWith(']') || noComment.length < 3) {
        out.push(makeDiag(state, lineObj.from + lead, lineObj.to, 'error', 'Unclosed INI section header (missing "]")', source))
      } else {
        section = noComment.slice(1, -1).trim().toLowerCase()
        if (!seenBySection.has(section)) seenBySection.set(section, new Set())
      }
      continue
    }

    const body = isDotenv ? trimmed.replace(/^export\s+/, '') : trimmed
    const eqIdx = isProperties
      ? (() => {
          const e = body.indexOf('=')
          const c = body.indexOf(':')
          if (e === -1) return c
          if (c === -1) return e
          return Math.min(e, c)
        })()
      : body.indexOf('=')

    if (eqIdx === -1) {
      // Allow bare section items inside `.inf` files (e.g. file lists under `[SourceDisksFiles]` / `[CopyFiles]`)
      if (!isDotenv && lowerBase.endsWith('.inf') && section) continue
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

    // Validate `.env` variable naming
    if (isDotenv && !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(rawKey)) {
      const keyStart = lineObj.from + text.indexOf(rawKey)
      out.push(
        makeDiag(
          state,
          keyStart,
          keyStart + rawKey.length,
          'warning',
          `Invalid .env variable name "${rawKey}" (use letters, digits, and underscores)`,
          source
        )
      )
    }

    const normKey = isDotenv ? rawKey : rawKey.toLowerCase()
    const allowRepeatedSystemdKey =
      isSystemdUnit &&
      /^(?:execstart(?:pre|post)?|execstop(?:post)?|execreload|environment|environmentfile|wants|requires|after|before|bindsto|partof|wantedby|requiredby|alias|condition|assert|bindpaths|readwritepaths|readonlypaths|listenstream|listendatagram|documentation|passenvironment|unsetenvironment)/.test(
        normKey
      )
    const seen = seenBySection.get(section)!
    if (seen.has(normKey) && !allowRepeatedSystemdKey) {
      const keyStart = lineObj.from + text.indexOf(rawKey)
      const dupIni = makeDiag(
        state,
        keyStart,
        keyStart + rawKey.length,
        'warning',
        `Duplicate key "${rawKey}"${section ? ` in [${section}]` : ''}`,
        source
      )
      dupIni.actions = [
        {
          name: 'Remove duplicate',
          apply(view, from) {
            const lnObj = view.state.doc.lineAt(Math.min(from, view.state.doc.length))
            view.dispatch({
              changes: { from: lnObj.from, to: Math.min(view.state.doc.length, lnObj.to + 1), insert: '' }
            })
          }
        }
      ]
      out.push(dupIni)
    } else {
      seen.add(normKey)
    }

    const rawVal = body.slice(eqIdx + 1).trimStart()

    // Windows `.reg` multi-line hex continuations ending with `\`
    if ((isReg || isProperties) && trimmed.endsWith('\\')) {
      inContinuation = true
      continue
    }

    // Track multi-line quoted value & unquoted spaces in .env
    if (isDotenv && rawVal) {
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
      } else {
        const valNoComment = rawVal.replace(/\s+#.*$/, '').trimEnd()
        if (/\s/.test(valNoComment)) {
          const valStart = lineObj.from + text.indexOf(rawVal, text.indexOf('=') + 1)
          const d = makeDiag(
            state,
            valStart,
            valStart + valNoComment.length,
            'info',
            `Unquoted .env value for "${rawKey}" contains spaces; quote it for portability`,
            source
          )
          d.actions = [
            {
              name: 'Wrap value in double quotes',
              apply(view, from, to) {
                const escaped = valNoComment.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
                view.dispatch({ changes: { from, to, insert: `"${escaped}"` } })
              }
            }
          ]
          out.push(d)
        }
      }
    }

    if (out.length >= MAX_TOTAL_DIAGNOSTICS) break
  }

  if (openQuote) {
    out.push(makeDiag(state, openQuotePos, openQuotePos + 1, 'error', `Unclosed quoted value (${openQuote})`, source))
  }
}

// ── 9b. Structured Log Anomaly & Error Linter ────────────────────────────────

const LOG_FATAL_RE =
  /(?:^|[\s\[(|])(?:FATAL|CRITICAL|CRIT|EMERG|ALERT|PANIC|SEGFAULT|Segmentation fault|SIGSEGV|OutOfMemoryError|JavaScript heap out of memory|OOMKilled)\b/i
const LOG_ERROR_RE =
  /(?:^|[\s\[(|])(?:ERROR|ERR|SEVERE|UnhandledException|UnhandledPromiseRejection|Traceback \(most recent call last\):)\b|^[A-Za-z_][\w.]*(?:Exception|Error):/i
const LOG_WARN_RE =
  /(?:^|[\s\[(|])(?:WARN(?:ING)?|DEPRECATED|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|timed?\s*out|rate\s*limit(?:ed)?|HTTP\/[\d.]+"\s*(?:429|500|502|503|504)\b)/i

function lintLog(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const maxLines = Math.min(doc.lines, 20_000)
  let count = 0
  const MAX_LOG_DIAGS = 80

  for (let ln = 1; ln <= maxLines && count < MAX_LOG_DIAGS; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed) continue

    // JSON log line support
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>
        const rawLvl = String(obj.level ?? obj.severity ?? obj.lvl ?? '').toLowerCase()
        const msg = String(obj.msg ?? obj.message ?? obj.error ?? obj.err ?? '').trim()
        if (rawLvl === 'fatal' || rawLvl === 'critical' || rawLvl === 'panic' || rawLvl === '60') {
          out.push(makeDiag(state, lineObj.from, lineObj.to, 'error', `FATAL: ${msg || trimmed.slice(0, 90)}`, 'log'))
          count++
          continue
        }
        if (rawLvl === 'error' || rawLvl === 'err' || rawLvl === '50') {
          out.push(makeDiag(state, lineObj.from, lineObj.to, 'error', `ERROR: ${msg || trimmed.slice(0, 90)}`, 'log'))
          count++
          continue
        }
        if (rawLvl === 'warn' || rawLvl === 'warning' || rawLvl === '40') {
          out.push(makeDiag(state, lineObj.from, lineObj.to, 'warning', `WARN: ${msg || trimmed.slice(0, 90)}`, 'log'))
          count++
          continue
        }
        continue
      } catch {
        // Fall through to plain text log detection
      }
    }

    const fatalM = LOG_FATAL_RE.exec(text)
    if (fatalM) {
      out.push(
        makeDiag(
          state,
          lineObj.from + fatalM.index,
          lineObj.to,
          'error',
          `Fatal log event: ${trimmed.slice(0, 110)}`,
          'log'
        )
      )
      count++
      continue
    }

    const errM = LOG_ERROR_RE.exec(text)
    if (errM) {
      out.push(
        makeDiag(
          state,
          lineObj.from + errM.index,
          lineObj.to,
          'error',
          `Log error: ${trimmed.slice(0, 110)}`,
          'log'
        )
      )
      count++
      continue
    }

    const warnM = LOG_WARN_RE.exec(text)
    if (warnM) {
      out.push(
        makeDiag(
          state,
          lineObj.from + warnM.index,
          lineObj.to,
          'warning',
          `Log warning / anomaly: ${trimmed.slice(0, 110)}`,
          'log'
        )
      )
      count++
    }
  }
}

// ── 9c. JSONL / NDJSON Line-by-Line Validator ────────────────────────────────

function lintJsonl(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const maxLines = Math.min(doc.lines, 10_000)
  for (let ln = 1; ln <= maxLines && out.length < MAX_TOTAL_DIAGNOSTICS; ln++) {
    const lineObj = doc.line(ln)
    const trimmed = lineObj.text.trim()
    if (!trimmed) continue
    try {
      JSON.parse(trimmed)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      out.push(
        makeDiag(
          state,
          lineObj.from,
          lineObj.to,
          'error',
          `Invalid JSON on line ${ln}: ${msg.replace(/^JSON\.parse:\s*/i, '')}`,
          'jsonl'
        )
      )
    }
  }
}

// ── 9d. Dockerfile Validator ─────────────────────────────────────────────────

const DOCKERFILE_INSTRUCTIONS = [
  'FROM', 'RUN', 'CMD', 'LABEL', 'MAINTAINER', 'EXPOSE', 'ENV', 'ADD', 'COPY',
  'ENTRYPOINT', 'VOLUME', 'USER', 'WORKDIR', 'ARG', 'ONBUILD', 'STOPSIGNAL',
  'HEALTHCHECK', 'SHELL'
] as const
const DOCKERFILE_INSTR_SET = new Set<string>(DOCKERFILE_INSTRUCTIONS)

function lintDockerfile(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  let sawFrom = false
  let stageCmdSeen = false
  let stageEntrySeen = false
  let continued = false

  for (let ln = 1; ln <= doc.lines && out.length < MAX_TOTAL_DIAGNOSTICS; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()

    if (continued) {
      continued = trimmed.endsWith('\\')
      continue
    }
    if (!trimmed || trimmed.startsWith('#')) continue

    continued = trimmed.endsWith('\\')
    const m = /^([A-Za-z]+)(?:\s+(.*))?$/.exec(trimmed)
    if (!m) {
      out.push(makeDiag(state, lineObj.from, lineObj.to, 'error', 'Expected a Dockerfile instruction', 'dockerfile'))
      continue
    }

    const rawInstr = m[1]
    const instr = rawInstr.toUpperCase()
    const rest = (m[2] ?? '').trim()
    const instrStart = lineObj.from + (text.length - text.trimStart().length)

    if (!DOCKERFILE_INSTR_SET.has(instr)) {
      const closest = findClosestMatch(instr, DOCKERFILE_INSTRUCTIONS, 3)
      const diag = makeDiag(
        state,
        instrStart,
        instrStart + rawInstr.length,
        'error',
        closest
          ? `Unknown Dockerfile instruction '${rawInstr}' (did you mean '${closest}'?)`
          : `Unknown Dockerfile instruction '${rawInstr}'`,
        'dockerfile'
      )
      if (closest) {
        diag.actions = [
          {
            name: `Change to '${closest}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: closest } })
            }
          }
        ]
      }
      out.push(diag)
      continue
    }

    if (!sawFrom && instr !== 'FROM' && instr !== 'ARG') {
      out.push(
        makeDiag(
          state,
          instrStart,
          instrStart + rawInstr.length,
          'error',
          `Dockerfile instruction '${instr}' appears before first 'FROM'`,
          'dockerfile'
        )
      )
    }

    if (instr === 'FROM') {
      sawFrom = true
      stageCmdSeen = false
      stageEntrySeen = false
      if (/:latest(?:\s|$)/i.test(rest)) {
        out.push(
          makeDiag(
            state,
            lineObj.from,
            lineObj.to,
            'warning',
            "Avoid unpinned ':latest' base image tag for reproducible builds",
            'dockerfile'
          )
        )
      }
    } else if (instr === 'MAINTAINER') {
      out.push(
        makeDiag(
          state,
          instrStart,
          instrStart + rawInstr.length,
          'warning',
          "'MAINTAINER' is deprecated; use 'LABEL org.opencontainers.image.authors=...' instead",
          'dockerfile'
        )
      )
    } else if (instr === 'RUN') {
      if (/^cd\s+[^&|;]+$/i.test(rest)) {
        const d = makeDiag(
          state,
          lineObj.from,
          lineObj.to,
          'warning',
          "'RUN cd ...' does not persist across layers; use 'WORKDIR' instead",
          'dockerfile'
        )
        d.actions = [
          {
            name: "Replace with 'WORKDIR'",
            apply(view) {
              view.dispatch({
                changes: { from: instrStart, to: lineObj.to, insert: `WORKDIR ${rest.replace(/^cd\s+/i, '')}` }
              })
            }
          }
        ]
        out.push(d)
      }
      if (/\bapt-get\s+install\b/i.test(rest) && !/\s-(?:[a-zA-Z]*y|--yes|--assume-yes)\b/.test(rest)) {
        out.push(
          makeDiag(
            state,
            lineObj.from,
            lineObj.to,
            'warning',
            "Use 'apt-get install -y' in Dockerfiles to avoid interactive prompts",
            'dockerfile'
          )
        )
      }
    } else if (instr === 'ADD') {
      if (rest && !/^https?:\/\//i.test(rest) && !/\.(?:tar|tgz|tar\.gz|tar\.bz2|tar\.xz|zip)\b/i.test(rest)) {
        const d = makeDiag(
          state,
          instrStart,
          instrStart + 3,
          'info',
          "Prefer 'COPY' over 'ADD' for local non-archive files",
          'dockerfile'
        )
        d.actions = [
          {
            name: "Replace with 'COPY'",
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: 'COPY' } })
            }
          }
        ]
        out.push(d)
      }
    } else if (instr === 'CMD') {
      if (stageCmdSeen) {
        out.push(
          makeDiag(
            state,
            instrStart,
            instrStart + 3,
            'warning',
            "Multiple 'CMD' instructions in the same stage; only the last one takes effect",
            'dockerfile'
          )
        )
      }
      stageCmdSeen = true
    } else if (instr === 'ENTRYPOINT') {
      if (stageEntrySeen) {
        out.push(
          makeDiag(
            state,
            instrStart,
            instrStart + rawInstr.length,
            'warning',
            "Multiple 'ENTRYPOINT' instructions in the same stage; only the last one takes effect",
            'dockerfile'
          )
        )
      }
      stageEntrySeen = true
    }
  }
}

// ── 9e. SQL Structural & Pitfall Validator ───────────────────────────────────

function lintSql(state: EditorState, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  const parenStack: number[] = []

  // Strip comments/strings while checking balance
  let codeMask = ''
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2)
      const end = nl === -1 ? len : nl
      codeMask += ' '.repeat(end - i)
      i = end
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) {
        out.push(makeDiag(state, i, i + 2, 'error', 'Unclosed SQL block comment "/*"', 'sql'))
        return
      }
      codeMask += ' '.repeat(end + 2 - i)
      i = end + 2
      continue
    }
    if (ch === "'") {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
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
        out.push(makeDiag(state, start, start + 1, 'error', "Unclosed SQL string literal (')", 'sql'))
        return
      }
      codeMask += ' '.repeat(i - start)
      continue
    }
    if (ch === '(') parenStack.push(i)
    else if (ch === ')') {
      if (parenStack.length === 0) {
        out.push(makeDiag(state, i, i + 1, 'error', 'Unmatched closing ")" in SQL', 'sql'))
      } else {
        parenStack.pop()
      }
    }
    codeMask += ch
    i++
  }

  for (let k = parenStack.length - 1; k >= 0; k--) {
    out.push(makeDiag(state, parenStack[k], parenStack[k] + 1, 'error', 'Unclosed "(" in SQL', 'sql'))
  }

  // `= NULL` / `!= NULL` / `<> NULL` -> must use `IS NULL` / `IS NOT NULL`
  const nullCmpRe = /(?<![A-Za-z0-9_])(!=|<>|=)\s*NULL\b/gi
  let nm: RegExpExecArray | null
  while ((nm = nullCmpRe.exec(codeMask)) !== null) {
    // Allow `SET col = NULL` or `DEFAULT NULL`
    const before = codeMask.slice(Math.max(0, nm.index - 40), nm.index)
    if (/\b(?:SET|DEFAULT)\b[^;]*$/i.test(before) && !/\bWHERE\b/i.test(before)) continue
    const isNe = nm[1] !== '='
    const replacement = isNe ? 'IS NOT NULL' : 'IS NULL'
    const d = makeDiag(
      state,
      nm.index,
      nm.index + nm[0].length,
      'warning',
      `SQL comparisons with NULL yield UNKNOWN; use '${replacement}' instead of '${nm[0]}'`,
      'sql'
    )
    d.actions = [
      {
        name: `Use '${replacement}'`,
        apply(view, from, to) {
          view.dispatch({ changes: { from, to, insert: replacement } })
        }
      }
    ]
    out.push(d)
  }

  // Unguarded `DELETE FROM table;` or `UPDATE table SET ...;` without `WHERE`
  let stmtStart = 0
  for (let k = 0; k <= codeMask.length; k++) {
    if (k === codeMask.length || codeMask[k] === ';') {
      const stmt = codeMask.slice(stmtStart, k)
      const trimStmt = stmt.trim()
      if (trimStmt) {
        const relLead = stmt.length - stmt.trimStart().length
        const absStart = stmtStart + relLead
        if (/^DELETE\s+FROM\s+[`"\[\]\w.]+/i.test(trimStmt) && !/\bWHERE\b/i.test(trimStmt)) {
          out.push(
            makeDiag(
              state,
              absStart,
              absStart + Math.min(trimStmt.length, 40),
              'warning',
              'DELETE statement without a WHERE clause removes every row in the table',
              'sql'
            )
          )
        } else if (/^UPDATE\s+[`"\[\]\w.]+\s+SET\b/i.test(trimStmt) && !/\bWHERE\b/i.test(trimStmt)) {
          out.push(
            makeDiag(
              state,
              absStart,
              absStart + Math.min(trimStmt.length, 40),
              'warning',
              'UPDATE statement without a WHERE clause modifies every row in the table',
              'sql'
            )
          )
        }
      }
      stmtStart = k + 1
    }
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
  } else if (langId === 'json5') {
    lintBraceLanguage(state, 'json5', out)
  } else if (langId === 'jsonl') {
    lintJsonl(state, out)
  } else if (langId === 'yaml') {
    lintYaml(state, out)
  } else if (langId === 'toml') {
    lintToml(state, out)
  } else if (isXmlLikePath(path, langId)) {
    lintXml(state, out)
  } else if (langId === 'html') {
    lintHtml(state, out)
    lintLezerTree(state, langId, out)
  } else if (
    langId === 'vue' ||
    langId === 'svelte' ||
    langId === 'astro' ||
    langId === 'handlebars' ||
    langId === 'jinja' ||
    langId === 'liquid'
  ) {
    lintTemplateExpressions(state, langId, out)
    if (langId === 'vue' || langId === 'astro') {
      lintHtml(state, out)
    }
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
    lintEnvOrIni(state, path, true, out)
  } else if (langId === 'ini') {
    // Some `.config` / `.conf` / `.cfg` files on Windows are actually XML documents!
    if (looksLikeXmlContent(state.doc.sliceString(0, Math.min(len, 16_384)))) {
      lintXml(state, out)
    } else {
      lintEnvOrIni(state, path, false, out)
    }
  } else if (langId === 'log') {
    lintLog(state, out)
  } else if (langId === 'dockerfile') {
    lintDockerfile(state, out)
  } else if (langId === 'sql') {
    lintSql(state, out)
    lintLezerTree(state, langId, out)
  } else if (langId === 'makefile') {
    lintMakefile(state, out)
  } else if (langId === 'protobuf') {
    lintProtobuf(state, out)
  } else if (langId === 'hcl' || langId === 'terraform') {
    lintHcl(state, langId, out)
  } else if (langId === 'nginx') {
    lintNginx(state, out)
  } else if (langId === 'cmake') {
    lintCmake(state, out)
  } else if (langId === 'ruby' || langId === 'lua' || langId === 'elixir' || langId === 'julia' || langId === 'crystal') {
    lintKeywordBlockLanguage(state, langId, out)
  } else if (langId === 'clojure' || langId === 'scheme' || langId === 'common lisp' || langId === 'edn') {
    lintLisp(state, langId, out)
  } else if (langId === 'latex') {
    lintLatex(state, out)
  } else if (langId === 'bibtex') {
    lintBibtex(state, out)
  } else if (langId === 'diff') {
    lintDiffPatch(state, out)
  } else if (hasBraceProfile(langId)) {
    lintBraceLanguage(state, langId, out)
    lintPreprocessorBalance(state, langId, out)
  } else if (
    (langId === 'plaintext' || langId === 'text' || !langId) &&
    looksLikeXmlContent(state.doc.sliceString(0, Math.min(len, 16_384)))
  ) {
    lintXml(state, out)
  } else {
    lintLezerTree(state, langId, out)
    lintPreprocessorBalance(state, langId, out)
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

const SQL_CLAUSE_BREAKS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN',
  'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'CROSS JOIN', 'GROUP BY', 'ORDER BY', 'HAVING',
  'LIMIT', 'OFFSET', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT', 'SET', 'VALUES', 'INTO',
  'RETURNING', 'ON', 'WITH'
])

const SQL_UPPER_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'BETWEEN', 'LIKE',
  'ILIKE', 'IS', 'NULL', 'AS', 'ON', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER',
  'CROSS', 'GROUP', 'ORDER', 'BY', 'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'ALL',
  'INTERSECT', 'EXCEPT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE',
  'ALTER', 'DROP', 'TABLE', 'VIEW', 'INDEX', 'TRIGGER', 'FUNCTION', 'PROCEDURE', 'IF', 'REPLACE',
  'TEMPORARY', 'TEMP', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'CHECK', 'DEFAULT',
  'CONSTRAINT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'WITH', 'RECURSIVE', 'RETURNING', 'CAST',
  'TRUE', 'FALSE', 'COALESCE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX'
])

function formatSql(
  text: string,
  indentStr: string
): { formatted: string; changed: boolean } | { error: string } {
  // Tokenize SQL preserving strings and comments
  const tokens: Array<{ kind: 'word' | 'string' | 'comment' | 'op' | 'punct'; value: string }> = []
  let i = 0
  const len = text.length
  while (i < len) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2)
      const end = nl === -1 ? len : nl
      tokens.push({ kind: 'comment', value: text.slice(i, end) })
      i = end
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) return { error: 'Cannot format SQL: unclosed block comment' }
      tokens.push({ kind: 'comment', value: text.slice(i, end + 2) })
      i = end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === q) {
          if (text[i + 1] === q) {
            i += 2
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) return { error: `Cannot format SQL: unclosed string (${q})` }
      tokens.push({ kind: 'string', value: text.slice(start, i) })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      while (i < len && /[A-Za-z0-9_.$]/.test(text[i])) i++
      const raw = text.slice(start, i)
      const upper = raw.toUpperCase()
      tokens.push({ kind: 'word', value: SQL_UPPER_KEYWORDS.has(upper) ? upper : raw })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      while (i < len && /[0-9.]/.test(text[i])) i++
      tokens.push({ kind: 'word', value: text.slice(start, i) })
      continue
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === ';') {
      tokens.push({ kind: 'punct', value: ch })
      i++
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '<=' || two === '>=' || two === '<>' || two === '!=' || two === '||' || two === '::') {
      tokens.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    tokens.push({ kind: 'op', value: ch })
    i++
  }

  let out = ''
  let depth = 0
  let atLineStart = true
  const newline = (extraIndent = 0): void => {
    out = out.replace(/[ \t]+$/, '') + '\n' + indentStr.repeat(Math.max(0, depth + extraIndent))
    atLineStart = true
  }

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]
    const next = tokens[idx + 1]
    const next2 = tokens[idx + 2]

    if (tok.kind === 'comment') {
      if (!atLineStart) out += ' '
      out += tok.value
      newline()
      continue
    }

    if (tok.kind === 'punct' && tok.value === ';') {
      out = out.replace(/[ \t]+$/, '') + ';'
      if (idx < tokens.length - 1) {
        out += '\n\n'
        atLineStart = true
      }
      continue
    }

    if (tok.kind === 'punct' && tok.value === '(') {
      if (!atLineStart && !/[(\s]$/.test(out)) {
        const prev = tokens[idx - 1]
        if (prev && SQL_UPPER_KEYWORDS.has(prev.value)) out += ' '
      }
      out += '('
      depth++
      atLineStart = false
      continue
    }

    if (tok.kind === 'punct' && tok.value === ')') {
      depth = Math.max(0, depth - 1)
      out = out.replace(/[ \t]+$/, '') + ')'
      atLineStart = false
      continue
    }

    if (tok.kind === 'punct' && tok.value === ',') {
      out = out.replace(/[ \t]+$/, '') + ', '
      atLineStart = false
      continue
    }

    // Check 3-word / 2-word / 1-word clause breaks at top level (depth === 0)
    if (tok.kind === 'word' && depth === 0) {
      const tri = next?.kind === 'word' && next2?.kind === 'word' ? `${tok.value} ${next.value} ${next2.value}` : ''
      const bi = next?.kind === 'word' ? `${tok.value} ${next.value}` : ''
      if (tri && SQL_CLAUSE_BREAKS.has(tri)) {
        if (!atLineStart) newline()
        out += tri
        atLineStart = false
        idx += 2
        continue
      }
      if (bi && SQL_CLAUSE_BREAKS.has(bi)) {
        if (!atLineStart) newline()
        out += bi
        atLineStart = false
        idx += 1
        continue
      }
      if (SQL_CLAUSE_BREAKS.has(tok.value)) {
        if (!atLineStart) newline()
        out += tok.value
        atLineStart = false
        continue
      }
      if (tok.value === 'AND' || tok.value === 'OR') {
        newline(1)
        out += tok.value
        atLineStart = false
        continue
      }
    }

    if (!atLineStart && !out.endsWith('(') && !out.endsWith(' ') && tok.value !== '::') {
      out += ' '
    }
    out += tok.value
    atLineStart = false
  }

  const formatted = out.trim().replace(/[ \t]+\n/g, '\n') + '\n'
  return { formatted, changed: formatted !== text }
}

function formatIni(text: string): { formatted: string; changed: boolean } {
  const lines = text.split('\n')
  const out: string[] = []
  const isReg = /^\s*(?:Windows Registry Editor Version|REGEDIT4)/i.test(lines[0] ?? '')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/[ \t]+$/, '')
    const trimmed = raw.trim()
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      continue
    }
    if (trimmed.startsWith(';') || trimmed.startsWith('#') || isReg) {
      if (trimmed.startsWith('[') && out.length > 0 && out[out.length - 1] !== '') out.push('')
      out.push(raw)
      continue
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      out.push(trimmed)
      continue
    }
    const eqIdx = raw.indexOf('=')
    if (eqIdx > 0) {
      const k = raw.slice(0, eqIdx).trim()
      const v = raw.slice(eqIdx + 1).trim()
      out.push(`${k} = ${v}`)
      continue
    }
    out.push(raw)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  const formatted = out.length > 0 ? out.join('\n') + '\n' : ''
  return { formatted, changed: formatted !== text }
}

function formatToml(text: string): { formatted: string; changed: boolean } {
  const lines = text.split('\n')
  const out: string[] = []
  let multilineDelim: '"""' | "'''" | null = null
  for (const rawLine of lines) {
    if (multilineDelim) {
      out.push(rawLine.replace(/[ \t]+$/, ''))
      if (rawLine.includes(multilineDelim)) multilineDelim = null
      continue
    }
    const raw = rawLine.replace(/[ \t]+$/, '')
    const trimmed = raw.trim()
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      continue
    }
    if (trimmed.startsWith('#')) {
      out.push(raw)
      continue
    }
    if (trimmed.startsWith('[')) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      out.push(trimmed)
      continue
    }
    // Normalize `key=value` to `key = value` outside strings
    let eqIdx = -1
    let q: '"' | "'" | null = null
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i]
      if (q) {
        if (q === '"' && c === '\\') { i++; continue }
        if (c === q) q = null
      } else if (c === '"' || c === "'") {
        q = c
      } else if (c === '#') {
        break
      } else if (c === '=') {
        eqIdx = i
        break
      }
    }
    if (eqIdx > 0) {
      const lead = raw.slice(0, raw.length - raw.trimStart().length)
      const k = raw.slice(0, eqIdx).trim()
      const v = raw.slice(eqIdx + 1).trim()
      out.push(`${lead}${k} = ${v}`)
      if ((v.startsWith('"""') && !v.slice(3).includes('"""')) || (v.startsWith("'''") && !v.slice(3).includes("'''"))) {
        multilineDelim = v.slice(0, 3) as '"""' | "'''"
      }
      continue
    }
    out.push(raw)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  const formatted = out.length > 0 ? out.join('\n') + '\n' : ''
  return { formatted, changed: formatted !== text }
}

function formatMarkdownTables(text: string): { formatted: string; changed: boolean } {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    // Detect pipe table block: header line + delimiter line `| --- | --- |`
    if (
      i + 1 < lines.length &&
      lines[i].includes('|') &&
      /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const tableLines: string[] = []
      let j = i
      while (j < lines.length && lines[j].trim().includes('|')) {
        tableLines.push(lines[j])
        j++
      }
      const splitRow = (line: string): string[] => {
        const t = line.trim().replace(/^\|/, '').replace(/\|$/, '')
        return t.split('|').map((c) => c.trim())
      }
      const rows = tableLines.map(splitRow)
      const colCount = Math.max(...rows.map((r) => r.length))
      const widths = new Array<number>(colCount).fill(3)
      for (let r = 0; r < rows.length; r++) {
        if (r === 1) continue // separator row
        for (let c = 0; c < colCount; c++) {
          widths[c] = Math.max(widths[c], (rows[r][c] ?? '').length)
        }
      }
      for (let r = 0; r < rows.length; r++) {
        const cells: string[] = []
        for (let c = 0; c < colCount; c++) {
          const val = rows[r][c] ?? ''
          if (r === 1) {
            const left = val.startsWith(':')
            const right = val.endsWith(':')
            const dashes = '-'.repeat(Math.max(3, widths[c] - (left ? 1 : 0) - (right ? 1 : 0)))
            cells.push(`${left ? ':' : ''}${dashes}${right ? ':' : ''}`)
          } else {
            cells.push(val.padEnd(widths[c], ' '))
          }
        }
        out.push(`| ${cells.join(' | ')} |`)
      }
      i = j
      continue
    }
    out.push(lines[i].replace(/[ \t]+$/, ''))
    i++
  }
  const formatted = out.join('\n').replace(/\n*$/, '\n')
  return { formatted, changed: formatted !== text }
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

  if (langId === 'jsonl') {
    const outLines: string[] = []
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed) continue
      try {
        outLines.push(JSON.stringify(JSON.parse(trimmed)))
      } catch (err) {
        return { error: `Invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    const formatted = outLines.join('\n') + '\n'
    return { formatted, changed: formatted !== text }
  }

  if (langId === 'yaml') {
    try {
      const doc = parseDocument(text, { prettyErrors: false })
      if (doc.errors.length > 0) {
        return { error: `Cannot format invalid YAML: ${doc.errors[0].message.split('\n')[0]}` }
      }
      const formatted = doc.toString({ indent: spaces })
      return { formatted, changed: formatted !== text }
    } catch (err) {
      return { error: `Cannot format invalid YAML: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (langId === 'toml') {
    return formatToml(text)
  }

  if (langId === 'ini') {
    return formatIni(text)
  }

  if (langId === 'sql') {
    return formatSql(text, indentStr)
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

  if (langId === 'markdown') {
    return formatMarkdownTables(text)
  }

  // Universal clean trailing-whitespace trim + final newline
  const lines = text.split('\n').map((line) => line.replace(/[ \t]+$/, ''))
  const formatted = lines.join('\n').replace(/\n*$/, '\n')
  return { formatted, changed: formatted !== text }
}

/**
 * Minifies structured text formats (JSON, JSONC, JSONL, XML, HTML, CSS, SQL) locally.
 * Refuses to corrupt invalid syntax.
 */
export function minifyDocumentText(
  text: string,
  langId: string
): { minified: string; changed: boolean } | { error: string } {
  if (!text.trim()) return { minified: text, changed: false }

  if (langId === 'json' || langId === 'jsonc') {
    try {
      const target = langId === 'jsonc' ? stripComments(text) : text
      const minified = JSON.stringify(JSON.parse(target))
      return { minified, changed: minified !== text }
    } catch (err) {
      return { error: `Cannot minify invalid JSON: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (langId === 'jsonl') {
    const res = formatDocumentText(text, 'jsonl', 2)
    if ('error' in res) return res
    return { minified: res.formatted.trimEnd(), changed: res.formatted.trimEnd() !== text }
  }

  if (langId === 'xml' || langId === 'html') {
    const minified = text
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/>\s+</g, '><')
      .trim()
    return { minified, changed: minified !== text }
  }

  if (langId === 'css' || langId === 'scss' || langId === 'less') {
    const minified = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*([{}:;,>+~])\s*/g, '$1')
      .replace(/;}/g, '}')
      .trim()
    return { minified, changed: minified !== text }
  }

  if (langId === 'sql') {
    const minified = text
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, ' ')
      .trim()
    return { minified, changed: minified !== text }
  }

  return { error: `Minification is not supported for '${langId}'` }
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
  let sectionDepth = 0
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = /^\s*(\[\[?)([^\]]+)(\]\]?)/.exec(text)
    if (m) {
      const name = m[2].trim()
      const depth = Math.min(2, name.split('.').length - 1)
      sectionDepth = depth + 1
      symbols.push({
        name: m[1] === '[[' ? `[${name}]` : name,
        kind: 'section',
        line: ln,
        col: text.indexOf('[') + 1,
        depth
      })
      continue
    }
    const km = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=/.exec(trimmed)
    if (km) {
      symbols.push({
        name: km[1].replace(/^["']|["']$/g, ''),
        kind: 'key',
        line: ln,
        col: text.length - text.trimStart().length + 1,
        depth: Math.min(3, sectionDepth)
      })
    }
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
  let inClass = false
  let classBraceDepth = 0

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
    const depth = inClass ? 1 : indent >= 2 ? 1 : 0

    let m: RegExpExecArray | null
    if ((m = /^#region(?:\s+(.*))?$/i.exec(trimmed))) {
      symbols.push({
        name: m[1]?.trim() || 'region',
        kind: 'section',
        line: ln,
        col: indent + 1,
        depth: 0
      })
    } else if ((m = /^(function|filter|workflow|configuration)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)/i.exec(trimmed))) {
      symbols.push({
        name: m[2],
        kind: 'function',
        line: ln,
        col: indent + 1,
        depth: indent >= 2 ? 1 : 0,
        detail: m[1].toLowerCase() !== 'function' ? m[1].toLowerCase() : undefined
      })
    } else if ((m = /^class\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      inClass = true
      classBraceDepth = (trimmed.match(/\{/g)?.length ?? 0) - (trimmed.match(/\}/g)?.length ?? 0)
      symbols.push({ name: m[1], kind: 'class', line: ln, col: indent + 1, depth: 0 })
      continue
    } else if ((m = /^enum\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth: 0 })
    } else if (/^param\s*\(/i.test(trimmed) && indent === 0) {
      symbols.push({ name: 'param (...)', kind: 'section', line: ln, col: 1, depth: 0, detail: 'Script Parameters' })
    } else if (
      inClass &&
      (m = /^(?:(?:hidden|static)\s+)*(?:\[[^\]]+\]\s*)?([A-Za-z_]\w*)\s*\([^)]*\)/.exec(trimmed)) &&
      !/^(?:if|elseif|while|for|foreach|switch|catch|param)$/i.test(m[1])
    ) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    }

    if (inClass) {
      classBraceDepth += (trimmed.match(/\{/g)?.length ?? 0) - (trimmed.match(/\}/g)?.length ?? 0)
      if (classBraceDepth <= 0 && trimmed.includes('}')) inClass = false
    }
  }
  return symbols
}

function extractBatchSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  const seenVars = new Set<string>()
  let hasLabel = false

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('::') || /^@?rem(?=$|\s|[/.,;:=])/i.test(trimmed)) continue

    const labelM = /^:([A-Za-z0-9_.-]+)(?:\s|$)/.exec(trimmed)
    if (labelM) {
      hasLabel = true
      symbols.push({
        name: `:${labelM[1]}`,
        kind: 'function',
        line: ln,
        col: text.indexOf(':') + 1,
        depth: 0,
        detail: 'label'
      })
      continue
    }

    // Also include `set` variable declarations and `call` targets so label-free Batch scripts get a full outline!
    const setM = /^@?set\s+(?:\/([apAP])\s+)?(?:"([A-Za-z_][A-Za-z0-9_.-]*)=|([A-Za-z_][A-Za-z0-9_.-]*)\s*[+\-*/%&|^]?=)/i.exec(trimmed)
    if (setM) {
      const vName = setM[2] || setM[3]
      if (vName && !seenVars.has(vName.toLowerCase())) {
        seenVars.add(vName.toLowerCase())
        symbols.push({
          name: `%${vName}%`,
          kind: 'key',
          line: ln,
          col: text.indexOf(vName) + 1,
          depth: hasLabel ? 1 : 0,
          detail: setM[1] ? `set /${setM[1].toLowerCase()}` : 'set'
        })
      }
      continue
    }

    const callM = /^@?call\s+(:[A-Za-z0-9_.-]+|"[^"]+\.(?:bat|cmd)"|[^\s&|<>()]+\.(?:bat|cmd))/i.exec(trimmed)
    if (callM) {
      symbols.push({
        name: `call ${callM[1]}`,
        kind: 'section',
        line: ln,
        col: text.search(/call/i) + 1,
        depth: hasLabel ? 1 : 0
      })
    }
  }
  return symbols
}

function extractIniSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let hasSection = false
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue
    const secM = /^\[([^\]]+)\]/.exec(trimmed)
    if (secM) {
      hasSection = true
      symbols.push({
        name: secM[1].trim(),
        kind: 'section',
        line: ln,
        col: text.indexOf('[') + 1,
        depth: 0
      })
      continue
    }
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim().replace(/^"|"$/g, '')
      if (key) {
        symbols.push({
          name: key,
          kind: 'key',
          line: ln,
          col: text.length - text.trimStart().length + 1,
          depth: hasSection ? 1 : 0
        })
      }
    }
  }
  return symbols
}

function extractXmlHtmlSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  const stack: string[] = []
  const STRUCTURAL_TAGS = new Set([
    'project', 'target', 'propertygroup', 'itemgroup', 'section', 'main', 'header', 'footer',
    'nav', 'article', 'aside', 'form', 'table', 'svg', 'defs', 'g', 'symbol', 'dict', 'key',
    'placemark', 'folder', 'document', 'trk', 'rte', 'wpt', 'schema', 'complextype', 'element',
    'application', 'activity', 'service', 'manifest', 'configuration', 'appsettings', 'bean'
  ])

  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('<!--') || trimmed.startsWith('<?')) continue

    const plistKeyM = /^<key>([^<]+)<\/key>/i.exec(trimmed)
    if (plistKeyM) {
      symbols.push({
        name: plistKeyM[1].trim(),
        kind: 'key',
        line: ln,
        col: text.indexOf('<') + 1,
        depth: Math.min(3, stack.length)
      })
      continue
    }

    const closeM = /^<\/([A-Za-z][\w:-]*)\s*>/.exec(trimmed)
    if (closeM) {
      if (stack.length > 0 && stack[stack.length - 1] === closeM[1].toLowerCase()) stack.pop()
      continue
    }

    const openM = /^<([A-Za-z][\w:-]*)([^>]*?)(\/?)>/.exec(trimmed)
    if (!openM) continue
    const tag = openM[1]
    const lowerTag = tag.toLowerCase()
    const attrs = openM[2]
    const selfClosing = openM[3] === '/' || trimmed.includes(`</${tag}>`)
    const idM = /\b(?:id|name|Name|key|Key|x:Name)\s*=\s*["']([^"']+)["']/.exec(attrs)

    if (idM || stack.length < 2 || STRUCTURAL_TAGS.has(lowerTag)) {
      symbols.push({
        name: idM ? `<${tag} ${idM[1]}>` : `<${tag}>`,
        kind: idM ? 'section' : 'key',
        line: ln,
        col: text.indexOf('<') + 1,
        depth: Math.min(3, stack.length)
      })
    }
    if (!selfClosing && !HTML_VOID_TAGS.has(lowerTag)) {
      stack.push(lowerTag)
    }
  }
  return symbols
}

function extractLogSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  const maxLines = Math.min(doc.lines, 15_000)
  for (let ln = 1; ln <= maxLines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed) continue
    if (LOG_FATAL_RE.test(text)) {
      symbols.push({ name: trimmed.slice(0, 64), kind: 'class', line: ln, col: 1, depth: 0, detail: 'FATAL' })
    } else if (LOG_ERROR_RE.test(text)) {
      symbols.push({ name: trimmed.slice(0, 64), kind: 'function', line: ln, col: 1, depth: 0, detail: 'ERROR' })
    } else if (/(?:^|\s)(?:===+|---+)\s*\S|\b(?:Starting|Started|Server listening|Application started|Build succeeded)\b/i.test(trimmed)) {
      symbols.push({ name: trimmed.slice(0, 64), kind: 'section', line: ln, col: 1, depth: 0, detail: 'EVENT' })
    }
  }
  return symbols
}

function extractDockerfileSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  let stageDepth = 0
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    let m: RegExpExecArray | null
    if ((m = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(trimmed))) {
      stageDepth = 1
      symbols.push({
        name: m[2] ? `stage ${m[2]} (${m[1]})` : `FROM ${m[1]}`,
        kind: 'section',
        line: ln,
        col: 1,
        depth: 0,
        detail: 'FROM'
      })
    } else if ((m = /^(ARG|ENV)\s+([A-Za-z_]\w*)/i.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'key', line: ln, col: 1, depth: stageDepth, detail: m[1].toUpperCase() })
    } else if ((m = /^(EXPOSE|WORKDIR|ENTRYPOINT|CMD)\s+(.+)$/i.exec(trimmed))) {
      symbols.push({
        name: `${m[1].toUpperCase()} ${m[2].slice(0, 36)}`,
        kind: 'function',
        line: ln,
        col: 1,
        depth: stageDepth
      })
    }
  }
  return symbols
}

function extractSqlSymbols(state: EditorState): OutlineSymbol[] {
  const doc = state.doc
  const symbols: OutlineSymbol[] = []
  for (let ln = 1; ln <= doc.lines && symbols.length < MAX_SYMBOLS; ln++) {
    const text = doc.line(ln).text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('--') || trimmed.startsWith('/*')) continue
    const indent = text.length - text.trimStart().length
    let m: RegExpExecArray | null
    if (
      (m =
        /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:materialized\s+)?(table|view|function|procedure|index|trigger|type|schema|database)\s+(?:if\s+not\s+exists\s+)?([`"\[\]\w.]+)/i.exec(
          trimmed
        ))
    ) {
      symbols.push({
        name: m[2].replace(/[`"\[\]]/g, ''),
        kind: /function|procedure|trigger/i.test(m[1]) ? 'function' : /type/i.test(m[1]) ? 'type' : 'section',
        line: ln,
        col: indent + 1,
        depth: 0,
        detail: m[1].toUpperCase()
      })
    } else if ((m = /^with\s+(?:recursive\s+)?([A-Za-z_]\w*)\s+as\s*\(/i.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'type', line: ln, col: indent + 1, depth: 0, detail: 'CTE' })
    } else if ((m = /^alter\s+table\s+([`"\[\]\w.]+)/i.exec(trimmed))) {
      symbols.push({ name: m[1].replace(/[`"\[\]]/g, ''), kind: 'section', line: ln, col: indent + 1, depth: 0, detail: 'ALTER' })
    } else if (indent === 0 && (m = /^(select|insert\s+into|update|delete\s+from)\s+([^\s;(,]+)/i.exec(trimmed))) {
      symbols.push({
        name: `${m[1].toUpperCase()} ${m[2].slice(0, 32)}`,
        kind: 'key',
        line: ln,
        col: 1,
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
    if (langId === 'dotenv') {
      if ((m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'key', line: ln, col: indent + 1, depth: 0 })
      }
      continue
    }
    if (langId === 'shellscript') {
      if ((m = /^#\s*region\s+(.*)$/i.exec(trimmed))) {
        symbols.push({ name: m[1].trim(), kind: 'section', line: ln, col: indent + 1, depth: 0 })
      } else if ((m = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 0 })
      } else if ((m = /^function\s+([A-Za-z_][\w-]*)/i.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 0 })
      } else if ((m = /^export\s+([A-Za-z_]\w*)=/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'key', line: ln, col: indent + 1, depth: 0, detail: 'export' })
      }
      continue
    }
    if (langId === 'nginx' || langId === 'caddy' || langId === 'haproxy') {
      if ((m = /^(http|events|stream|server|upstream|location\s+[^{]+|frontend\s+\S+|backend\s+\S+|listen\s+\S+|global|defaults)\s*\{?/i.exec(trimmed))) {
        symbols.push({ name: m[1].trim(), kind: 'section', line: ln, col: indent + 1, depth })
      }
      continue
    }
    if (langId === 'latex') {
      if ((m = /^\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\{([^}]+)\}/.exec(trimmed))) {
        const lvl = m[1] === 'chapter' || m[1] === 'part' ? 0 : m[1] === 'section' ? 0 : m[1] === 'subsection' ? 1 : 2
        symbols.push({ name: m[2].trim(), kind: 'section', line: ln, col: indent + 1, depth: lvl })
      }
      continue
    }
    if (langId === 'typst') {
      if ((m = /^(=+)\s+(.+)$/.exec(trimmed))) {
        symbols.push({ name: m[2].trim(), kind: 'section', line: ln, col: 1, depth: Math.min(3, m[1].length - 1) })
      } else if ((m = /^#let\s+([A-Za-z_][\w-]*)/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: 1, depth: 0 })
      }
      continue
    }
    if (langId === 'diff') {
      if ((m = /^diff --git a\/(\S+)\s+b\/(\S+)/.exec(trimmed)) || (m = /^\+\+\+\s+(?:b\/)?(\S+)/.exec(trimmed))) {
        symbols.push({ name: m[2] ?? m[1], kind: 'section', line: ln, col: 1, depth: 0 })
      }
      continue
    }
    if (langId === 'asm') {
      if ((m = /^([A-Za-z_.$][\w.$]*):(?:\s|$)/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: 1, depth: 0 })
      } else if ((m = /^(?:section|\.(?:text|data|bss|rodata))\b.*$/i.exec(trimmed))) {
        symbols.push({ name: trimmed, kind: 'section', line: ln, col: 1, depth: 0 })
      }
      continue
    }
    if (langId === 'protobuf') {
      if ((m = /^(message|service|enum)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({ name: m[2], kind: m[1] === 'enum' ? 'type' : 'class', line: ln, col: indent + 1, depth })
      } else if ((m = /^rpc\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth: 1, detail: 'rpc' })
      }
      continue
    }
    if (langId === 'graphql') {
      if ((m = /^(?:extend\s+)?(type|interface|input|enum|union|scalar|query|mutation|subscription|fragment)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        const k = m[1]
        symbols.push({
          name: m[2],
          kind: k === 'interface' ? 'interface' : k === 'query' || k === 'mutation' || k === 'subscription' ? 'function' : 'type',
          line: ln,
          col: indent + 1,
          depth: 0,
          detail: k
        })
      }
      continue
    }
    if (langId === 'asciidoc' || langId === 'org') {
      if ((m = /^([=*]+)\s+(.+)$/.exec(trimmed))) {
        symbols.push({ name: m[2].trim(), kind: 'section', line: ln, col: 1, depth: Math.min(3, m[1].length - 1) })
      }
      continue
    }

    // Generic declarations (Ruby, PHP, Kotlin, Swift, Dart, Zig, Nim, Elixir, Lua, Solidity, Move, HCL, Verilog, VHDL, etc.)
    if ((m = /^(?:pub\s+|export\s+|abstract\s+|final\s+|open\s+|data\s+|sealed\s+)?(class|struct|contract|model|message|service|module|defmodule|entity|architecture|object|actor)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'class', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+)?(interface|trait|protocol|defprotocol)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'interface', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+)?(type|enum|union|input|scalar)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
      symbols.push({ name: m[2], kind: 'type', line: ln, col: indent + 1, depth })
    } else if ((m = /^(?:pub\s+|export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|suspend\s+|override\s+|local\s+|inline\s+)*(?:fn|fun|def|defp|defmacro|func|function|proc|sub|method)\s+([A-Za-z_][\w.!?]*)/.exec(trimmed))) {
      symbols.push({ name: m[1], kind: 'function', line: ln, col: indent + 1, depth })
    } else if ((m = /^(resource|data|variable|output|module|provider|locals)\s+"([^"]+)"(?:\s+"([^"]+)")?/.exec(trimmed))) {
      const label = m[3] ? `${m[1]} ${m[2]}.${m[3]}` : `${m[1]} ${m[2]}`
      symbols.push({ name: label, kind: 'section', line: ln, col: indent + 1, depth: 0 })
    }
  }
  return symbols
}

/**
 * Extracts navigable outline symbols from the current `EditorState` for 35+
 * code, script, config, log, query, markup, and data languages.
 */
export function extractCodeSymbols(state: EditorState, langId: string): OutlineSymbol[] {
  if (state.doc.length === 0 || state.doc.length > MAX_LINT_BYTES) return []

  if (langId === 'json' || langId === 'jsonc') return extractJsonSymbols(state)
  if (langId === 'yaml') return extractYamlSymbols(state)
  if (langId === 'toml') return extractTomlSymbols(state)
  if (langId === 'ini') return extractIniSymbols(state)
  if (langId === 'xml' || langId === 'html' || langId === 'svg') return extractXmlHtmlSymbols(state)
  if (langId === 'log') return extractLogSymbols(state)
  if (langId === 'dockerfile') return extractDockerfileSymbols(state)
  if (langId === 'sql') return extractSqlSymbols(state)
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

// ── Smart Folding Service for StreamLanguage & Structured Text Formats ───────

/**
 * Computes a fold range `{ from, to }` starting on the line covering `[lineStart, lineEnd]`
 * for StreamLanguage / structured formats (`#region`, `{...}`, `(...)`, `[section]`,
 * `:label`, `FROM` stages, Makefile targets, Log stack traces, and indented blocks).
 */
export function computeSmartFoldRange(
  state: EditorState,
  lineStart: number,
  lineEnd: number,
  langId: string
): { from: number; to: number } | null {
  const doc = state.doc
  const line = doc.lineAt(lineStart)
  const text = line.text
  const trimmed = text.trim()
  if (!trimmed) return null

  // 1. `#region` .. `#endregion` (PowerShell, C#, TS/JS `// #region`, Python `# region`)
  if (/^(?:\/\/\s*)?#\s*region\b/i.test(trimmed)) {
    let depth = 1
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text.trim()
      if (/^(?:\/\/\s*)?#\s*region\b/i.test(t)) depth++
      else if (/^(?:\/\/\s*)?#\s*endregion\b/i.test(t)) {
        depth--
        if (depth === 0) return { from: lineEnd, to: doc.line(ln).to }
      }
    }
    return null
  }

  // 2. INI / TOML `[section]` / `[[table]]` blocks
  if ((langId === 'ini' || langId === 'toml') && trimmed.startsWith('[') && trimmed.endsWith(']')) {
    let lastContent = line.number
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text.trim()
      if (t.startsWith('[') && t.endsWith(']')) break
      if (t) lastContent = ln
    }
    if (lastContent > line.number) {
      return { from: lineEnd, to: doc.line(lastContent).to }
    }
    return null
  }

  // 3. Batch `:label` subroutine blocks
  if (langId === 'bat' && /^:[A-Za-z0-9_.-]+(?:\s|$)/.test(trimmed) && !trimmed.startsWith('::')) {
    let lastContent = line.number
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text.trim()
      if (/^:[A-Za-z0-9_.-]+(?:\s|$)/.test(t) && !t.startsWith('::')) break
      if (t) lastContent = ln
    }
    if (lastContent > line.number) {
      return { from: lineEnd, to: doc.line(lastContent).to }
    }
    return null
  }

  // 4. Dockerfile `FROM` stages
  if (langId === 'dockerfile' && /^FROM\s+/i.test(trimmed)) {
    let lastContent = line.number
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const t = doc.line(ln).text.trim()
      if (/^FROM\s+/i.test(t)) break
      if (t) lastContent = ln
    }
    if (lastContent > line.number) {
      return { from: lineEnd, to: doc.line(lastContent).to }
    }
    return null
  }

  // 5. Log stack traces (error header followed by indented `at ...` / `File "..."` lines)
  if (langId === 'log' && line.number < doc.lines) {
    let lastFrame = line.number
    for (let ln = line.number + 1; ln <= Math.min(doc.lines, line.number + 120); ln++) {
      const nextText = doc.line(ln).text
      if (/^(?:\s+(?:at\s+|in\s+|File\s+"|\.\.\.\s+\d+)|Caused by:)/i.test(nextText)) {
        lastFrame = ln
      } else {
        break
      }
    }
    if (lastFrame > line.number) {
      return { from: lineEnd, to: doc.line(lastFrame).to }
    }
  }

  // 6. Multi-line `{ ... }` or `( ... )` brace/paren blocks (PowerShell, Batch, HCL, Nginx, Zig, etc.)
  const lastNonComment = trimmed.replace(/(?:#|\/\/).*$/, '').trimEnd()
  const openChar = lastNonComment.endsWith('{') ? '{' : lastNonComment.endsWith('(') ? '(' : null
  if (openChar) {
    const closeChar = openChar === '{' ? '}' : ')'
    let depth = 0
    for (let ln = line.number; ln <= Math.min(doc.lines, line.number + 500); ln++) {
      const lt = doc.line(ln).text
      for (let i = 0; i < lt.length; i++) {
        if (lt[i] === openChar) depth++
        else if (lt[i] === closeChar) {
          depth--
          if (depth === 0 && ln > line.number) {
            return { from: lineEnd, to: doc.line(ln).from + i }
          }
        }
      }
    }
  }

  // 7. Makefile target recipes (tab-indented lines following a `target:` line)
  if (langId === 'makefile' && !text.startsWith('\t') && /^[^:=\t#]+::?(?!=)/.test(text)) {
    let lastRecipe = line.number
    for (let ln = line.number + 1; ln <= doc.lines; ln++) {
      const lt = doc.line(ln).text
      if (lt.startsWith('\t')) lastRecipe = ln
      else if (lt.trim()) break
    }
    if (lastRecipe > line.number) {
      return { from: lineEnd, to: doc.line(lastRecipe).to }
    }
  }

  return null
}

// ── Deep Structural Analysis (Imports, Call Hints, Log & Config Stats, Metrics) ─

export interface DocumentStructureReport {
  langId: string
  totalLines: number
  codeLines: number
  commentLines: number
  blankLines: number
  symbols: OutlineSymbol[]
  imports: Array<{ target: string; line: number; kind: string }>
  callHints: Array<{ name: string; calls: number; line: number }>
  logStats?: {
    fatal: number
    error: number
    warn: number
    info: number
    debug: number
    trace: number
    other: number
    stackTraces: number
  }
  configStats?: {
    sections: number
    keys: number
    duplicateKeys: string[]
  }
}

/**
 * Performs fast local structural analysis beyond grammar/lint:
 * extracts dependencies/imports, call-graph hints, line metrics, log severity
 * breakdowns, and config section/duplicate-key statistics.
 */
export function analyzeDocumentStructure(
  state: EditorState,
  path: string,
  langId: string
): DocumentStructureReport {
  const doc = state.doc
  const totalLines = doc.lines
  let blankLines = 0
  let commentLines = 0

  for (let ln = 1; ln <= Math.min(totalLines, 25_000); ln++) {
    const tr = doc.line(ln).text.trim()
    if (!tr) blankLines++
    else if (
      tr.startsWith('//') ||
      tr.startsWith('#') ||
      tr.startsWith(';') ||
      tr.startsWith('--') ||
      tr.startsWith('/*') ||
      tr.startsWith('*') ||
      tr.startsWith('::') ||
      /^@?rem(?=$|\s)/i.test(tr)
    ) {
      commentLines++
    }
  }
  const codeLines = Math.max(0, totalLines - blankLines - commentLines)
  const symbols = extractCodeSymbols(state, langId)
  const scope = analyzeDocumentScope(state, langId, path)

  // Imports / Dependencies
  const imports: DocumentStructureReport['imports'] = []
  const seenImports = new Set<string>()
  const pushImp = (target: string, line: number, kind: string): void => {
    const k = `${target}@${line}`
    if (seenImports.has(k)) return
    seenImports.add(k)
    imports.push({ target, line, kind })
  }

  for (const link of scope.links) {
    if (link.kind === 'import') {
      pushImp(link.target, doc.lineAt(Math.min(link.from, doc.length)).number, 'import')
    }
  }

  // Script & build dependencies (`Import-Module`, `using module`, `source`, `FROM`, `include`)
  for (let ln = 1; ln <= Math.min(totalLines, 5000); ln++) {
    const tr = doc.line(ln).text.trim()
    let m: RegExpExecArray | null
    if (langId === 'powershell') {
      if ((m = /^(?:Import-Module|using\s+module|using\s+namespace)\s+['"]?([^\s'"#;]+)/i.exec(tr))) {
        pushImp(m[1], ln, 'module')
      } else if ((m = /^\.\s+['"]?([^'"\s#;]+\.ps1)['"]?/i.exec(tr))) {
        pushImp(m[1], ln, 'dot-source')
      }
    } else if (langId === 'shellscript') {
      if ((m = /^(?:source|\.)\s+['"]?([^'"\s#;]+)/.exec(tr))) {
        pushImp(m[1], ln, 'source')
      }
    } else if (langId === 'bat') {
      if ((m = /^@?call\s+("[^"]+\.(?:bat|cmd)"|[^\s&|<>()]+\.(?:bat|cmd))/i.exec(tr))) {
        pushImp(m[1].replace(/^"|"$/g, ''), ln, 'call')
      }
    } else if (langId === 'dockerfile') {
      if ((m = /^FROM\s+(\S+)/i.exec(tr))) pushImp(m[1], ln, 'base-image')
    } else if (langId === 'makefile') {
      if ((m = /^-?include\s+(.+)$/.exec(tr))) pushImp(m[1].trim(), ln, 'include')
    }
  }

  // Call-graph hints from resolved lexical references
  const callHints: DocumentStructureReport['callHints'] = []
  for (const b of scope.bindings) {
    if (b.kind === 'function' || b.kind === 'method' || b.kind === 'label') {
      const calls = b.references.filter((r) => r.kind === 'call' || r.kind === 'read').length
      callHints.push({ name: b.name, calls, line: b.line })
    }
  }
  callHints.sort((a, b) => b.calls - a.calls || a.line - b.line)

  const report: DocumentStructureReport = {
    langId,
    totalLines,
    codeLines,
    commentLines,
    blankLines,
    symbols,
    imports,
    callHints: callHints.slice(0, 60)
  }

  if (langId === 'log' || langId === 'jsonl') {
    const logStats = { fatal: 0, error: 0, warn: 0, info: 0, debug: 0, trace: 0, other: 0, stackTraces: 0 }
    for (let ln = 1; ln <= Math.min(totalLines, 25_000); ln++) {
      const t = doc.line(ln).text
      const tr = t.trim()
      if (!tr) continue
      if (/^\s+(?:at\s+|File\s+"|in\s+)|^Caused by:|^Traceback/i.test(t)) {
        logStats.stackTraces++
      }
      if (LOG_FATAL_RE.test(t)) logStats.fatal++
      else if (LOG_ERROR_RE.test(t)) logStats.error++
      else if (LOG_WARN_RE.test(t)) logStats.warn++
      else if (/(?:^|[\s\[(|])(?:INFO|NOTICE|OK|SUCCESS)\b/i.test(t)) logStats.info++
      else if (/(?:^|[\s\[(|])(?:DEBUG|DBG)\b/i.test(t)) logStats.debug++
      else if (/(?:^|[\s\[(|])(?:TRACE|TRC|VERBOSE)\b/i.test(t)) logStats.trace++
      else logStats.other++
    }
    report.logStats = logStats
  }

  if (langId === 'ini' || langId === 'dotenv' || langId === 'toml' || langId === 'yaml' || langId === 'json' || langId === 'jsonc') {
    const sections = symbols.filter((s) => s.kind === 'section').length
    const keys = symbols.filter((s) => s.kind === 'key').length
    const diags = runStandardLint(state, path, langId)
    const duplicateKeys = diags
      .filter((d) => /duplicate/i.test(d.message))
      .map((d) => d.message)
    report.configStats = { sections, keys, duplicateKeys }
  }

  return report
}
