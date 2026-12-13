// Built-in common format grammars (Makefile, CSV/TSV, .env) plus CSP-safe
// compiler and live registry for extension-provided declarative JSON grammars.

import { LanguageSupport, StreamLanguage, type StreamParser, type StringStream } from '@codemirror/language'
import type { DeclarativeGrammar } from '../../../shared/api'
import { basename } from '../../../shared/paths'
import { api } from '../bridge'

// ── Built-in Makefile grammar ────────────────────────────────────────────────

const MAKE_DIRECTIVES = new Set([
  'include',
  '-include',
  'sinclude',
  'define',
  'endef',
  'undefine',
  'ifdef',
  'ifndef',
  'ifeq',
  'ifneq',
  'else',
  'endif',
  'export',
  'unexport',
  'override',
  'private',
  'vpath'
])

const MAKE_SPECIAL_TARGETS = new Set([
  '.PHONY',
  '.SUFFIXES',
  '.DEFAULT',
  '.PRECIOUS',
  '.INTERMEDIATE',
  '.SECONDARY',
  '.SECONDEXPANSION',
  '.DELETE_ON_ERROR',
  '.IGNORE',
  '.LOW_RESOLUTION_TIME',
  '.SILENT',
  '.EXPORT_ALL_VARIABLES',
  '.NOTPARALLEL',
  '.ONESHELL',
  '.POSIX',
  '.NOEXPORT',
  '.MAKE'
])

const MAKE_FUNCTIONS = new Set([
  'subst',
  'patsubst',
  'strip',
  'findstring',
  'filter',
  'filter-out',
  'sort',
  'word',
  'wordlist',
  'words',
  'firstword',
  'lastword',
  'dir',
  'notdir',
  'suffix',
  'basename',
  'addsuffix',
  'addprefix',
  'join',
  'wildcard',
  'realpath',
  'abspath',
  'if',
  'or',
  'and',
  'intcmp',
  'foreach',
  'file',
  'call',
  'value',
  'eval',
  'origin',
  'flavor',
  'shell',
  'error',
  'warning',
  'info'
])

interface MakefileState {
  inRecipe: boolean
  varDepth: number
  varClose: string
}

function readMakeVar(stream: StringStream, state: MakefileState): string {
  // Consumes `$` and either `$$`, `$@`/`$<`/etc., or opens `$(` / `${`.
  stream.next() // consume '$'
  if (stream.eol()) return 'variableName.special'
  const ch = stream.peek()
  if (ch === '$') {
    stream.next()
    return 'escape'
  }
  if (ch === '(' || ch === '{') {
    stream.next()
    state.varDepth++
    state.varClose = ch === '(' ? ')' : '}'
    return 'variableName.special'
  }
  stream.next()
  return 'variableName.special'
}

const makefileParser: StreamParser<MakefileState> = {
  name: 'makefile',
  startState: () => ({ inRecipe: false, varDepth: 0, varClose: ')' }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) {
      state.varDepth = 0
      state.inRecipe = stream.peek() === '\t'
      if (state.inRecipe) {
        stream.eatWhile('\t')
        return null
      }
      if (stream.eatSpace()) return null

      // Line comment
      if (stream.peek() === '#') {
        stream.skipToEnd()
        return 'comment'
      }

      // Directives (e.g. ifeq, include, export, define)
      const dirMatch = stream.match(/^(-?[a-zA-Z_][\w-]*)(?=\s|$)/, false) as RegExpMatchArray | null
      if (dirMatch && MAKE_DIRECTIVES.has(dirMatch[1])) {
        stream.match(/^(-?[a-zA-Z_][\w-]*)/)
        return 'keyword'
      }

      // Special dot-targets (.PHONY, .DEFAULT, ...)
      const specialMatch = stream.match(/^(\.[A-Z_]+)(?=\s*:)/, false) as RegExpMatchArray | null
      if (specialMatch && MAKE_SPECIAL_TARGETS.has(specialMatch[1])) {
        stream.match(/^\.[A-Z_]+/)
        return 'atom'
      }

      // Variable assignment: `FOO =`, `FOO :=`, `FOO ?=`, `FOO +=`, `FOO !=`, `FOO ::=`
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?=\s*(?:::?|\?|\+|!)?=)/)) {
        return 'propertyName'
      }

      // Target rule: `target: deps` (not `:=` assignment)
      if (stream.match(/^[^:=\t#\n]+(?=\s*::?(?!=))/)) {
        return 'labelName'
      }
    }

    // Inside `$(...)` or `${...}` expansion
    if (state.varDepth > 0) {
      if (stream.peek() === state.varClose) {
        stream.next()
        state.varDepth--
        return 'variableName.special'
      }
      if (stream.peek() === '$') {
        return readMakeVar(stream, state)
      }
      const fnMatch = stream.match(/^([a-zA-Z_-]+)(?=\s)/, false) as RegExpMatchArray | null
      if (fnMatch && MAKE_FUNCTIONS.has(fnMatch[1])) {
        stream.match(/^[a-zA-Z_-]+/)
        return 'macroName'
      }
      if (stream.match(/^[^$)}\s,]+/)) {
        return 'variableName.special'
      }
      stream.next()
      return 'variableName.special'
    }

    if (stream.eatSpace()) return null

    const ch = stream.peek()
    if (ch === '#') {
      stream.skipToEnd()
      return 'comment'
    }

    if (ch === '$') {
      return readMakeVar(stream, state)
    }

    // Recipe silent/ignore prefixes `@`, `-`, `+` right after leading tab
    if (state.inRecipe && (ch === '@' || ch === '-' || ch === '+') && /^[\t ]*$/.test(stream.string.slice(0, stream.pos))) {
      stream.next()
      return 'operator'
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const quote = stream.next()!
      let escaped = false
      while (!stream.eol()) {
        const c = stream.next()
        if (escaped) {
          escaped = false
        } else if (c === '\\' && quote === '"') {
          escaped = true
        } else if (c === quote) {
          break
        }
      }
      return 'string'
    }

    // Line continuation
    if (ch === '\\' && stream.pos === stream.string.length - 1) {
      stream.next()
      return 'operator'
    }

    // Assignment and rule operators
    if (stream.match(/^(?:::=|:=|\?=|\+=|!=|::|:|=|\||;|&&|\|\|)/)) {
      return 'operator'
    }

    // Numbers
    if (stream.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/)) {
      return 'number'
    }

    // CLI flags inside recipes (e.g., -Wall, --release)
    if (state.inRecipe && stream.match(/^--?[A-Za-z0-9_-]+/)) {
      return 'meta'
    }

    // Identifiers / paths
    if (stream.match(/^[A-Za-z0-9_./%-]+/)) {
      const word = stream.current()
      if (MAKE_DIRECTIVES.has(word)) return 'keyword'
      return null
    }

    stream.next()
    return null
  },
  languageData: {
    commentTokens: { line: '#' }
  }
}

export const makefileLanguage = StreamLanguage.define(makefileParser)
export const makefileSupport = new LanguageSupport(makefileLanguage)

// ── Built-in CSV / TSV rainbow-column grammars ───────────────────────────────

const DELIMITED_COL_TAGS = [
  'propertyName',
  'string',
  'labelName',
  'typeName',
  'keyword',
  'number'
] as const

interface DelimitedState {
  col: number
  inQuotes: boolean
}

function createDelimitedParser(name: string, delimiter: ',' | '\t'): StreamParser<DelimitedState> {
  return {
    name,
    startState: () => ({ col: 0, inQuotes: false }),
    copyState: (s) => ({ ...s }),
    token(stream, state) {
      if (stream.sol() && !state.inQuotes) {
        state.col = 0
      }

      const tag = DELIMITED_COL_TAGS[state.col % DELIMITED_COL_TAGS.length]

      if (state.inQuotes) {
        while (!stream.eol()) {
          const ch = stream.next()
          if (ch === '"') {
            if (stream.peek() === '"') {
              stream.next() // escaped quote ""
            } else {
              state.inQuotes = false
              break
            }
          }
        }
        return tag
      }

      if (stream.peek() === delimiter) {
        stream.next()
        state.col++
        return 'punctuation'
      }

      if (stream.peek() === '"') {
        stream.next()
        state.inQuotes = true
        while (!stream.eol()) {
          const ch = stream.next()
          if (ch === '"') {
            if (stream.peek() === '"') {
              stream.next()
            } else {
              state.inQuotes = false
              break
            }
          }
        }
        return tag
      }

      let consumed = false
      while (!stream.eol() && stream.peek() !== delimiter) {
        stream.next()
        consumed = true
      }
      if (!consumed) stream.next()
      return tag
    }
  }
}

export const csvLanguage = StreamLanguage.define(createDelimitedParser('csv', ','))
export const csvSupport = new LanguageSupport(csvLanguage)

export const tsvLanguage = StreamLanguage.define(createDelimitedParser('tsv', '\t'))
export const tsvSupport = new LanguageSupport(tsvLanguage)

// ── Built-in .env / Dotenv grammar ───────────────────────────────────────────

interface DotenvState {
  phase: 'key' | 'eq' | 'val'
  quote: '"' | "'" | '`' | null
}

const dotenvParser: StreamParser<DotenvState> = {
  name: 'dotenv',
  startState: () => ({ phase: 'key', quote: null }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol() && !state.quote) {
      state.phase = 'key'
    }

    // Continuation of a quoted (possibly multi-line) value
    if (state.quote) {
      const q = state.quote
      if (stream.peek() === q) {
        stream.next()
        state.quote = null
        return 'string'
      }
      if (q === '"') {
        if (stream.peek() === '\\') {
          stream.next()
          if (!stream.eol()) stream.next()
          return 'escape'
        }
        if (stream.match(/^\$\{[^}\n]+\}/) || stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)) {
          return 'variableName.special'
        }
        while (!stream.eol()) {
          const p = stream.peek()
          if (p === '"' || p === '\\' || p === '$') break
          stream.next()
        }
        if (stream.pos === stream.start) stream.next()
        return 'string'
      }
      // Single-quoted or backtick string (no interpolation)
      while (!stream.eol() && stream.peek() !== q) {
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    if (state.phase === 'key') {
      if (stream.eatSpace()) return null
      if (stream.peek() === '#') {
        stream.skipToEnd()
        return 'comment'
      }
      if (stream.match(/^export(?=\s+)/)) {
        return 'keyword'
      }
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?=\s*=)/)) {
        state.phase = 'eq'
        return 'propertyName'
      }
      // Fallback for keys without '=' yet while typing
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*/)) {
        state.phase = 'eq'
        return 'propertyName'
      }
      stream.next()
      return null
    }

    if (state.phase === 'eq') {
      if (stream.eatSpace()) return null
      if (stream.peek() === '=') {
        stream.next()
        state.phase = 'val'
        return 'operator'
      }
      if (stream.peek() === '#') {
        stream.skipToEnd()
        return 'comment'
      }
      state.phase = 'val'
      stream.next()
      return null
    }

    // phase === 'val'
    if (stream.eatSpace()) {
      // Inline comment after whitespace in unquoted value
      if (stream.peek() === '#') {
        stream.skipToEnd()
        return 'comment'
      }
      return null
    }

    const ch = stream.peek()
    if (ch === '#') {
      stream.skipToEnd()
      return 'comment'
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      stream.next()
      state.quote = ch
      return 'string'
    }

    // Interpolation inside unquoted value: ${VAR} or $VAR
    if (stream.match(/^\$\{[^}\n]+\}/) || stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)) {
      return 'variableName.special'
    }

    // Whole-value booleans / null / numbers when standing alone
    const rest = stream.string.slice(stream.pos)
    if (/^(?:true|false|yes|no|on|off|null)(?=\s*(?:#.*)?$)/i.test(rest)) {
      stream.match(/^[A-Za-z]+/)
      return 'bool'
    }
    if (/^[+-]?\d+(?:\.\d+)?(?=\s*(?:#.*)?$)/.test(rest)) {
      stream.match(/^[+-]?\d+(?:\.\d+)?/)
      return 'number'
    }

    // Consume unquoted text until whitespace-followed-by-# or $interpolation
    while (!stream.eol()) {
      const c = stream.peek()
      if (c === '$') break
      if ((c === ' ' || c === '\t') && /^\s+#/.test(stream.string.slice(stream.pos))) break
      stream.next()
    }
    if (stream.pos === stream.start) stream.next()
    return 'string'
  },
  languageData: {
    commentTokens: { line: '#' }
  }
}

export const dotenvLanguage = StreamLanguage.define(dotenvParser)
export const dotenvSupport = new LanguageSupport(dotenvLanguage)

// ── Built-in custom format lookup ────────────────────────────────────────────

export interface ResolvedBuiltinLanguage {
  id: string
  name: string
  support: LanguageSupport
}

export function findBuiltinLanguageForPath(path: string): ResolvedBuiltinLanguage | null {
  const base = basename(path)
  if (!base) return null
  const lower = base.toLowerCase()

  if (
    lower === 'makefile' ||
    lower === 'gnumakefile' ||
    lower === 'bsdmakefile' ||
    lower.endsWith('.mk') ||
    lower.endsWith('.mak')
  ) {
    return { id: 'makefile', name: 'Makefile', support: makefileSupport }
  }

  if (lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env')) {
    return { id: 'dotenv', name: 'Dotenv', support: dotenvSupport }
  }

  if (lower.endsWith('.csv')) {
    return { id: 'csv', name: 'CSV', support: csvSupport }
  }

  if (lower.endsWith('.tsv')) {
    return { id: 'tsv', name: 'TSV', support: tsvSupport }
  }

  return null
}

export function findBuiltinLanguageByName(name: string): ResolvedBuiltinLanguage | null {
  const token = name.trim().toLowerCase()
  if (token === 'makefile' || token === 'make' || token === 'mk' || token === 'gnumakefile') {
    return { id: 'makefile', name: 'Makefile', support: makefileSupport }
  }
  if (token === 'csv') {
    return { id: 'csv', name: 'CSV', support: csvSupport }
  }
  if (token === 'tsv') {
    return { id: 'tsv', name: 'TSV', support: tsvSupport }
  }
  if (token === 'dotenv' || token === 'env') {
    return { id: 'dotenv', name: 'Dotenv', support: dotenvSupport }
  }
  return null
}

// ── CSP-safe Declarative Grammar Compiler (ZERO eval / new Function) ─────────

const DEFAULT_NUMBER_RE = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?[a-zA-Z_]*)/
const DEFAULT_OPERATORS = '+-*/%=<>!&|^~?:\\'

interface DeclarativeState {
  inBlockComment: boolean
  stringDelim: string | null
}

function hasUnsafeRegexConstruct(pattern: string): boolean {
  // Reject backreferences (\1..\9) and lookarounds ((?=...), (?!...), (?<=...), (?<!...))
  if (/\\[1-9]|\(\?[=!<]/.test(pattern)) return true
  // Reject consecutive quantifiers (e.g. ++, *+, {1,2}+) outside character classes
  // and nested quantifiers inside a quantified group (e.g. (\d+)+ or (?:[0-9]*)*)
  let inCharClass = false
  let escaped = false
  const groupHasQuant: boolean[] = []
  let prevWasQuant = false

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (escaped) {
      escaped = false
      prevWasQuant = false
      continue
    }
    if (c === '\\') {
      escaped = true
      continue
    }
    if (inCharClass) {
      if (c === ']') inCharClass = false
      continue
    }
    if (c === '[') {
      inCharClass = true
      prevWasQuant = false
      continue
    }
    if (c === '(') {
      groupHasQuant.push(false)
      prevWasQuant = false
      continue
    }
    if (c === ')') {
      const innerHadQuant = groupHasQuant.pop() ?? false
      const next = pattern[i + 1]
      const groupQuantified = next === '+' || next === '*' || next === '{'
      if (innerHadQuant && groupQuantified) return true
      if (innerHadQuant && groupHasQuant.length > 0) {
        groupHasQuant[groupHasQuant.length - 1] = true
      }
      prevWasQuant = false
      continue
    }
    if (c === '+' || c === '*' || c === '{') {
      if (prevWasQuant) return true
      if (groupHasQuant.length > 0) {
        groupHasQuant[groupHasQuant.length - 1] = true
      }
      prevWasQuant = true
      continue
    }
    if (c === '?') {
      // Allow lazy modifier `+?` / `*?` once; otherwise treat as quantifier
      prevWasQuant = false
      continue
    }
    prevWasQuant = false
  }
  return false
}

function compileSafeNumberRegex(pattern?: string): RegExp {
  if (!pattern || !pattern.trim() || pattern.length > 256) return DEFAULT_NUMBER_RE
  if (hasUnsafeRegexConstruct(pattern)) return DEFAULT_NUMBER_RE
  try {
    const anchored = pattern.startsWith('^') ? pattern : `^(?:${pattern})`
    return new RegExp(anchored)
  } catch {
    return DEFAULT_NUMBER_RE
  }
}

function normalizeWordSet(words: string[] | undefined, caseInsensitive: boolean): Set<string> {
  const out = new Set<string>()
  if (!words) return out
  for (const w of words) {
    if (typeof w !== 'string' || !w) continue
    out.add(caseInsensitive ? w.toLowerCase() : w)
  }
  return out
}

function startsWithAt(str: string, pos: number, needle: string): boolean {
  if (!needle) return false
  return str.startsWith(needle, pos)
}

/**
 * Compiles a JSON `DeclarativeGrammar` from an installed Language Extension
 * into a CodeMirror 6 `LanguageSupport` using `StreamLanguage` with zero `eval`.
 */
export function compileDeclarativeGrammar(spec: DeclarativeGrammar): LanguageSupport {
  const ci = !!spec.caseInsensitive
  const keywords = normalizeWordSet(spec.keywords, ci)
  const types = normalizeWordSet(spec.types, ci)
  const builtins = normalizeWordSet(spec.builtins, ci)
  const constants = normalizeWordSet(spec.constants, ci)

  const lineComment = spec.lineComment && spec.lineComment.length > 0 ? spec.lineComment : null
  const blockStart =
    spec.blockComment && spec.blockComment[0] && spec.blockComment[1] ? spec.blockComment[0] : null
  const blockEnd =
    spec.blockComment && spec.blockComment[0] && spec.blockComment[1] ? spec.blockComment[1] : null

  // Sort delimiters longest-first so triple quotes `"""` match before `"`.
  const stringDelims = (spec.stringDelimiters && spec.stringDelimiters.length > 0
    ? spec.stringDelimiters
    : ['"', "'"]
  )
    .filter((d) => typeof d === 'string' && d.length > 0)
    .sort((a, b) => b.length - a.length)

  const opChars = new Set<string>((spec.operators ?? DEFAULT_OPERATORS).split(''))
  const numberRe = compileSafeNumberRegex(spec.numberPattern)

  const commentTokens: { line?: string; block?: { open: string; close: string } } = {}
  if (lineComment) commentTokens.line = lineComment
  if (blockStart && blockEnd) commentTokens.block = { open: blockStart, close: blockEnd }

  const parser: StreamParser<DeclarativeState> = {
    name: spec.id,
    startState: () => ({ inBlockComment: false, stringDelim: null }),
    copyState: (s) => ({ ...s }),
    token(stream, state) {
      // Multi-line block comment continuation
      if (state.inBlockComment && blockEnd) {
        while (!stream.eol()) {
          if (startsWithAt(stream.string, stream.pos, blockEnd)) {
            stream.pos += blockEnd.length
            state.inBlockComment = false
            return 'comment'
          }
          stream.next()
        }
        return 'comment'
      }

      // Multi-line string continuation
      if (state.stringDelim) {
        const delim = state.stringDelim
        while (!stream.eol()) {
          if (startsWithAt(stream.string, stream.pos, delim)) {
            stream.pos += delim.length
            state.stringDelim = null
            return 'string'
          }
          const ch = stream.next()
          if (ch === '\\' && delim.length === 1 && !stream.eol()) {
            stream.next()
          }
        }
        // Single-char quotes end at EOL unless explicitly escaped; multi-char quotes span lines.
        if (delim.length === 1) state.stringDelim = null
        return 'string'
      }

      if (stream.eatSpace()) return null

      // Block comment start
      if (blockStart && blockEnd && startsWithAt(stream.string, stream.pos, blockStart)) {
        stream.pos += blockStart.length
        state.inBlockComment = true
        while (!stream.eol()) {
          if (startsWithAt(stream.string, stream.pos, blockEnd)) {
            stream.pos += blockEnd.length
            state.inBlockComment = false
            break
          }
          stream.next()
        }
        return 'comment'
      }

      // Line comment
      if (lineComment && startsWithAt(stream.string, stream.pos, lineComment)) {
        stream.skipToEnd()
        return 'comment'
      }

      // Strings
      for (const delim of stringDelims) {
        if (startsWithAt(stream.string, stream.pos, delim)) {
          stream.pos += delim.length
          let closed = false
          while (!stream.eol()) {
            if (startsWithAt(stream.string, stream.pos, delim)) {
              stream.pos += delim.length
              closed = true
              break
            }
            const ch = stream.next()
            if (ch === '\\' && delim.length === 1 && !stream.eol()) {
              stream.next()
            }
          }
          if (!closed && delim.length > 1) {
            state.stringDelim = delim
          }
          return 'string'
        }
      }

      // Numbers
      const numMatch = stream.match(numberRe, false) as RegExpMatchArray | null
      if (numMatch && numMatch[0].length > 0) {
        stream.pos += numMatch[0].length
        return 'number'
      }

      // Built-in / decorator prefixed identifiers (e.g. Zig `@import`, WGSL `@vertex`, Typst `#let`)
      if (stream.match(/^@[A-Za-z_][A-Za-z0-9_]*/)) {
        const raw = stream.current()
        const lookup = ci ? raw.toLowerCase() : raw
        if (builtins.has(lookup)) return 'macroName'
        if (keywords.has(lookup)) return 'keyword'
        return 'meta'
      }

      // Identifiers & keywords
      if (stream.match(/^[A-Za-z_$][A-Za-z0-9_$-]*/)) {
        const word = stream.current()
        const lookup = ci ? word.toLowerCase() : word
        if (keywords.has(lookup)) return 'keyword'
        if (types.has(lookup)) return 'typeName'
        if (builtins.has(lookup)) return 'macroName'
        if (constants.has(lookup)) return 'atom'
        // Function call heuristic: identifier followed immediately by `(`
        if (stream.peek() === '(') return 'labelName'
        // PascalCase heuristic for user types
        if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word)) return 'typeName'
        return 'variableName'
      }

      // Brackets
      const ch = stream.peek()
      if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '{' || ch === '}') {
        stream.next()
        return 'bracket'
      }

      // Punctuation
      if (ch === ',' || ch === ';' || ch === '.') {
        stream.next()
        return 'punctuation'
      }

      // Operators
      if (ch && opChars.has(ch)) {
        stream.next()
        while (!stream.eol()) {
          const next = stream.peek()
          if (!next || !opChars.has(next)) break
          // Stop before a comment start
          if (lineComment && startsWithAt(stream.string, stream.pos, lineComment)) break
          if (blockStart && startsWithAt(stream.string, stream.pos, blockStart)) break
          stream.next()
        }
        return 'operator'
      }

      stream.next()
      return null
    },
    languageData: Object.keys(commentTokens).length > 0 ? { commentTokens } : undefined
  }

  return new LanguageSupport(StreamLanguage.define(parser))
}

// ── Live Extension Grammar Registry ──────────────────────────────────────────

let cachedGrammars: DeclarativeGrammar[] = []
let compiledCache = new Map<string, LanguageSupport>()
let loadedOnce = false
let inFlightRefresh: Promise<DeclarativeGrammar[]> | null = null
const changeListeners = new Set<() => void>()
let packsSubscribed = false

function subscribePacksOnce(): void {
  if (packsSubscribed) return
  packsSubscribed = true
  try {
    if (typeof window !== 'undefined' && typeof api?.packs?.onChanged === 'function') {
      api.packs.onChanged(() => {
        void refreshExtensionGrammars()
      })
    }
  } catch {
    // Ignore in headless/test environments.
  }
}

/** Subscribes to extension grammar list refreshes (e.g. when a Language Pack is installed). */
export function onExtensionGrammarsChanged(cb: () => void): () => void {
  subscribePacksOnce()
  changeListeners.add(cb)
  return () => {
    changeListeners.delete(cb)
  }
}

/** Reloads declarative JSON grammars from installed extensions via `api.packs.readGrammars()`. */
export async function refreshExtensionGrammars(): Promise<DeclarativeGrammar[]> {
  subscribePacksOnce()
  if (inFlightRefresh) return inFlightRefresh
  inFlightRefresh = (async () => {
    try {
      const list =
        typeof api?.packs?.readGrammars === 'function' ? await api.packs.readGrammars() : []
      cachedGrammars = Array.isArray(list) ? list : []
      compiledCache = new Map<string, LanguageSupport>()
      loadedOnce = true
      for (const fn of changeListeners) {
        try {
          fn()
        } catch {
          // Listener failure must not break grammar cache updates.
        }
      }
      return cachedGrammars
    } catch {
      loadedOnce = true
      return cachedGrammars
    } finally {
      inFlightRefresh = null
    }
  })()
  return inFlightRefresh
}

/** Ensures extension grammars have been loaded at least once without re-fetching every time. */
export async function ensureExtensionGrammarsLoaded(): Promise<readonly DeclarativeGrammar[]> {
  if (!loadedOnce) {
    await refreshExtensionGrammars()
  }
  return cachedGrammars
}

/** Returns the currently cached list of installed extension declarative grammars. */
export function getExtensionGrammars(): readonly DeclarativeGrammar[] {
  subscribePacksOnce()
  return cachedGrammars
}

function getOrCompile(grammar: DeclarativeGrammar): LanguageSupport {
  let support = compiledCache.get(grammar.id)
  if (!support) {
    support = compileDeclarativeGrammar(grammar)
    compiledCache.set(grammar.id, support)
  }
  return support
}

function normalizeExt(raw: string): string {
  return raw.replace(/^\.+/, '').trim().toLowerCase()
}

/** Finds a matching installed extension grammar for a file path. */
export function findExtensionGrammarForPath(
  path: string
): { grammar: DeclarativeGrammar; support: LanguageSupport } | null {
  const base = basename(path)
  if (!base || cachedGrammars.length === 0) return null
  const lowerBase = base.toLowerCase()
  const dot = lowerBase.lastIndexOf('.')
  const ext = dot > 0 ? lowerBase.slice(dot + 1) : ''

  // Exact filename matches win over extension matches (e.g. Justfile, Containerfile).
  for (const g of cachedGrammars) {
    if (g.filenames?.some((f) => f.toLowerCase() === lowerBase)) {
      return { grammar: g, support: getOrCompile(g) }
    }
  }
  if (ext) {
    for (const g of cachedGrammars) {
      if (g.extensions?.some((e) => normalizeExt(e) === ext)) {
        return { grammar: g, support: getOrCompile(g) }
      }
    }
  }
  return null
}

/** Finds a matching installed extension grammar by id, display name, alias, or extension. */
export function findExtensionGrammarByName(
  name: string
): { grammar: DeclarativeGrammar; support: LanguageSupport } | null {
  const token = name.trim().toLowerCase()
  if (!token || cachedGrammars.length === 0) return null

  for (const g of cachedGrammars) {
    if (
      g.id.toLowerCase() === token ||
      g.name.toLowerCase() === token ||
      g.aliases?.some((a) => a.toLowerCase() === token) ||
      g.extensions?.some((e) => normalizeExt(e) === token) ||
      g.filenames?.some((f) => f.toLowerCase() === token)
    ) {
      return { grammar: g, support: getOrCompile(g) }
    }
  }
  return null
}

// ── Canonical LSP / VS Code Language ID detection ────────────────────────────

const EXT_TO_LANGUAGE_ID: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  'h++': 'cpp',
  json: 'json',
  jsonc: 'jsonc',
  json5: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  fsproj: 'xml',
  vbproj: 'xml',
  xaml: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  xslt: 'xml',
  rss: 'xml',
  atom: 'xml',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  csv: 'csv',
  tsv: 'tsv',
  env: 'dotenv',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  mk: 'makefile',
  mak: 'makefile',
  dockerfile: 'dockerfile',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  ksh: 'shellscript',
  fish: 'shellscript',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  sql: 'sql',
  ddl: 'sql',
  dml: 'sql',
  java: 'java',
  cs: 'csharp',
  php: 'php',
  phtml: 'php',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  mkd: 'markdown',
  vue: 'vue',
  svelte: 'svelte',
  wat: 'wat',
  wast: 'wat',
  lua: 'lua',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  dart: 'dart',
  zig: 'zig',
  nix: 'nix',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  cue: 'cue',
  bzl: 'starlark',
  star: 'starlark',
  typ: 'typst',
  graphql: 'graphql',
  gql: 'graphql',
  prisma: 'prisma',
  proto: 'protobuf',
  sol: 'solidity',
  wgsl: 'wgsl',
  glsl: 'glsl',
  vert: 'glsl',
  frag: 'glsl'
}

const JSONC_FILENAMES = new Set([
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

/** Maps a file path cleanly to its canonical LSP / VS Code `languageId`. */
export function detectLanguageId(path: string): string {
  const base = basename(path)
  if (!base) return 'plaintext'
  const lower = base.toLowerCase()

  // Special filenames first
  if (lower === 'makefile' || lower === 'gnumakefile' || lower === 'bsdmakefile') return 'makefile'
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.') || lower === 'containerfile') {
    return 'dockerfile'
  }
  if (lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env')) return 'dotenv'
  if (
    JSONC_FILENAMES.has(lower) ||
    /^tsconfig\..+\.json$/i.test(lower) ||
    /^jsconfig\..+\.json$/i.test(lower)
  ) {
    return 'jsonc'
  }
  if (lower === 'cargo.lock' || lower === 'pipfile' || lower === 'poetry.lock') return 'toml'
  if (/^\.(bashrc|bash_profile|zshrc|zshenv|zprofile|profile|shrc)$/i.test(lower)) {
    return 'shellscript'
  }
  if (lower === '.editorconfig' || lower === '.gitconfig' || lower === '.npmrc') return 'ini'
  if (lower === 'justfile' || lower === '.justfile') {
    return findExtensionGrammarForPath(path)?.grammar.id ?? 'just'
  }
  if (lower === 'cmakelists.txt') return 'cmake'

  // Check extension map
  const dot = lower.lastIndexOf('.')
  if (dot > 0) {
    const ext = lower.slice(dot + 1)
    const mapped = EXT_TO_LANGUAGE_ID[ext]
    if (mapped) return mapped
  }

  // Fallback to installed extension grammars
  const extGrammar = findExtensionGrammarForPath(path)
  if (extGrammar) return extGrammar.grammar.id

  return 'plaintext'
}
