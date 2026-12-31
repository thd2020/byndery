// Built-in common format grammars (Makefile, CSV/TSV, .env) plus CSP-safe
// compiler and live registry for extension-provided declarative JSON grammars.

import { LanguageSupport, StreamLanguage, type StreamParser, type StringStream } from '@codemirror/language'
import type { DeclarativeGrammar } from '../../../shared/api.ts'
import { basename } from '../../../shared/paths.ts'

async function getPacksBridge(): Promise<{
  readGrammars?: () => Promise<DeclarativeGrammar[]>
  onChanged?: (cb: () => void) => () => void
} | null> {
  if (typeof window === 'undefined') return null
  try {
    const mod = await import('../bridge')
    return mod.api?.packs ?? null
  } catch {
    return null
  }
}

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

// ── Built-in Windows Batch / CMD grammar ─────────────────────────────────────

const BATCH_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'in',
  'do',
  'goto',
  'call',
  'exit',
  'not',
  'exist',
  'defined',
  'errorlevel',
  'cmdextversion',
  'equ',
  'neq',
  'lss',
  'leq',
  'gtr',
  'geq',
  'setlocal',
  'endlocal',
  'enabledelayedexpansion',
  'disabledelayedexpansion',
  'enableextensions',
  'disableextensions',
  'shift',
  'eof'
])

const BATCH_COMMANDS = new Set([
  'echo',
  'set',
  'cd',
  'chdir',
  'dir',
  'copy',
  'xcopy',
  'robocopy',
  'move',
  'ren',
  'rename',
  'del',
  'erase',
  'rd',
  'rmdir',
  'md',
  'mkdir',
  'type',
  'more',
  'find',
  'findstr',
  'sort',
  'cls',
  'pause',
  'title',
  'color',
  'chcp',
  'pushd',
  'popd',
  'path',
  'prompt',
  'start',
  'tasklist',
  'taskkill',
  'where',
  'whoami',
  'ver',
  'vol',
  'date',
  'time',
  'timeout',
  'choice',
  'ping',
  'curl',
  'net',
  'netsh',
  'sc',
  'reg',
  'icacls',
  'attrib',
  'assoc',
  'ftype',
  'mklink',
  'subst',
  'wmic',
  'powershell',
  'pwsh',
  'cscript',
  'wscript',
  'cmd',
  'forfiles',
  'certutil',
  'bitsadmin',
  'tar',
  'winget',
  'schtasks',
  'shutdown',
  'systeminfo',
  'hostname',
  'ipconfig',
  'nslookup',
  'tracert',
  'clip',
  'tree',
  'fc',
  'comp'
])

interface BatchState {
  cmdStart: boolean
  inString: boolean
  inEchoText: boolean
  afterSet: boolean
  afterGotoCall: boolean
  ifPhase: 0 | 1 | 2 // 0=none, 1=expecting condition/arg after if/not/exist/defined/errorlevel, 2=expecting rhs after comparison op
}

const BATCH_DEVICES = new Set(['nul', 'con', 'prn', 'aux', 'off', 'on'])

const batchParser: StreamParser<BatchState> = {
  name: 'bat',
  startState: () => ({
    cmdStart: true,
    inString: false,
    inEchoText: false,
    afterSet: false,
    afterGotoCall: false,
    ifPhase: 0
  }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) {
      state.cmdStart = true
      state.inString = false
      state.inEchoText = false
      state.afterSet = false
      state.afterGotoCall = false
      state.ifPhase = 0
    }

    // Inside `echo ...` or `title ...` message text: highlight ONLY variables, escapes, and chain/redirection operators
    if (state.inEchoText) {
      const ec = stream.peek()
      if (ec === '^') {
        stream.next()
        if (!stream.eol()) stream.next()
        return 'escape'
      }
      if (stream.match(/^(?:[0-9]>&[0-9]|[0-9]?>>?|<|&&|\|\||[|&])/)) {
        const op = stream.current()
        if (op === '&&' || op === '||' || op === '|' || op === '&') {
          state.inEchoText = false
          state.cmdStart = true
          state.afterSet = false
          state.afterGotoCall = false
          state.ifPhase = 0
        }
        return 'operator'
      }
      if (ec === ')') {
        stream.next()
        state.inEchoText = false
        state.cmdStart = false
        return 'bracket'
      }
      if (
        stream.match(/^%%~[fdpnxsatz$]*[A-Za-z]/i) ||
        stream.match(/^%%[A-Za-z]/) ||
        stream.match(/^%~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*]/i) ||
        stream.match(/^%[A-Za-z_][A-Za-z0-9_.-]*(?::[^%\r\n]+)?%/) ||
        stream.match(/^%[0-9*]/) ||
        stream.match(/^![A-Za-z_][A-Za-z0-9_.-]*(?::[^!\r\n]+)?!/)
      ) {
        return 'variableName.special'
      }
      while (!stream.eol()) {
        const c = stream.peek()
        if (c === '%' || c === '!' || c === '^' || c === '&' || c === '|' || c === '>' || c === '<' || c === ')') {
          break
        }
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    // Inside "..." string — highlight %VAR% / !VAR! / %~dp0 expansions inside strings
    if (state.inString) {
      if (stream.peek() === '"') {
        stream.next()
        state.inString = false
        if (state.ifPhase === 1) {
          // Peek ahead: if comparison follows (`==`, `equ`, ...), wait for RHS; otherwise next token is command
          const rest = stream.string.slice(stream.pos).trimStart()
          if (!/^(?:==|equ|neq|lss|leq|gtr|geq)\b/i.test(rest) && !rest.startsWith('==')) {
            state.ifPhase = 0
            state.cmdStart = true
          }
        } else if (state.ifPhase === 2) {
          state.ifPhase = 0
          state.cmdStart = true
        }
        return 'string'
      }
      if (
        stream.match(/^%%~[fdpnxsatz$]*[A-Za-z]/i) ||
        stream.match(/^%%[A-Za-z]/) ||
        stream.match(/^%~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*]/i) ||
        stream.match(/^%[A-Za-z_][A-Za-z0-9_.-]*(?::[^%\r\n]+)?%/) ||
        stream.match(/^%[0-9*]/) ||
        stream.match(/^![A-Za-z_][A-Za-z0-9_.-]*(?::[^!\r\n]+)?!/)
      ) {
        return 'variableName.special'
      }
      while (!stream.eol()) {
        const c = stream.peek()
        if (c === '"' || c === '%' || c === '!') break
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    if (stream.eatSpace()) return null

    const ch = stream.peek()

    // `::` label-style comment
    if (state.cmdStart && stream.match(/^::.*$/)) {
      state.cmdStart = false
      return 'comment'
    }

    // `:label` definition at start of line
    if (state.cmdStart && ch === ':' && stream.match(/^:[^\s:&|<>()]+/)) {
      state.cmdStart = false
      return 'labelName'
    }

    // `@` quiet prefix before command
    if (state.cmdStart && ch === '@') {
      stream.next()
      return 'meta'
    }

    // `REM` comment at start of command
    if (state.cmdStart && stream.match(/^rem(?=$|\s|[/.,;:=])/i)) {
      stream.skipToEnd()
      state.cmdStart = false
      return 'comment'
    }

    // Label target after `goto` or `call :label`
    if (state.afterGotoCall) {
      if (stream.match(/^:[A-Za-z0-9_.-]+/)) {
        state.afterGotoCall = false
        state.cmdStart = false
        return 'labelName'
      }
      if (stream.match(/^[A-Za-z0-9_.-]+(?=$|\s|[&|)])/)) {
        const prevSlice = stream.string.slice(0, stream.start).trimEnd().toLowerCase()
        if (prevSlice.endsWith('goto')) {
          state.afterGotoCall = false
          state.cmdStart = false
          return 'labelName'
        }
      }
      state.afterGotoCall = false
    }

    // Caret escape `^x`
    if (ch === '^') {
      stream.next()
      if (!stream.eol()) stream.next()
      state.cmdStart = false
      return 'escape'
    }

    // Double-quoted string
    if (ch === '"') {
      stream.next()
      state.inString = true
      state.cmdStart = false
      return 'string'
    }

    // Variable & FOR-loop expansions: %%~dpni, %%i, %~dp0, %VAR%, %1, !VAR!
    if (
      stream.match(/^%%~[fdpnxsatz$]*[A-Za-z]/i) ||
      stream.match(/^%%[A-Za-z]/) ||
      stream.match(/^%~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*]/i) ||
      stream.match(/^%[A-Za-z_][A-Za-z0-9_.-]*(?::[^%\r\n]+)?%/) ||
      stream.match(/^%[0-9*]/) ||
      stream.match(/^![A-Za-z_][A-Za-z0-9_.-]*(?::[^!\r\n]+)?!/)
    ) {
      state.cmdStart = false
      if (state.ifPhase === 1) {
        const rest = stream.string.slice(stream.pos).trimStart()
        if (!rest.startsWith('==') && !/^(?:equ|neq|lss|leq|gtr|geq)\b/i.test(rest)) {
          // Consume trailing path suffix attached to `%VAR%\file.txt`
          while (!stream.eol() && !/[\s&|<>()"]/.test(stream.peek()!)) {
            if (stream.peek() === '%' || stream.peek() === '!') break
            stream.next()
          }
          if (stream.eol() || /[\s(]/.test(stream.peek() ?? '')) {
            state.ifPhase = 0
            state.cmdStart = true
          }
        }
      } else if (state.ifPhase === 2) {
        state.ifPhase = 0
        state.cmdStart = true
      }
      return 'variableName.special'
    }

    // Redirections and command chaining operators
    if (stream.match(/^(?:[0-9]>&[0-9]|[0-9]?>>?|<|&&|\|\||[|&])/)) {
      const op = stream.current()
      if (op === '&&' || op === '||' || op === '|' || op === '&') {
        state.cmdStart = true
        state.afterSet = false
        state.afterGotoCall = false
        state.ifPhase = 0
      } else {
        state.cmdStart = false
      }
      return 'operator'
    }

    if (ch === '(' || ch === ')') {
      stream.next()
      if (ch === '(') {
        state.cmdStart = true
        state.afterSet = false
        state.afterGotoCall = false
        state.ifPhase = 0
      } else {
        state.cmdStart = false
      }
      return 'bracket'
    }

    // Command switches `/a`, `/p`, `/f`, `/mir`, `/s`, `/q`, `/i`
    if (
      ch === '/' &&
      (stream.pos === 0 || /[\s(]/.test(stream.string[stream.pos - 1])) &&
      stream.match(/^\/[A-Za-z0-9?][A-Za-z0-9_-]*(?::[^\s"<>|&)]+)?/)
    ) {
      state.cmdStart = false
      return 'meta'
    }

    // Variable name right after `set` (e.g. `set FOO=bar` or `set /a COUNT+=1`)
    if (state.afterSet && stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?=\s*(?:[+\-*/%&|^]?=))/)) {
      state.afterSet = false
      state.cmdStart = false
      return 'variableName'
    }

    // Numeric literals
    if (stream.match(/^(?:0x[0-9a-fA-F]+|\d+)(?=$|[\s=+\-*/(),&|<>])/)) {
      state.cmdStart = false
      if (state.ifPhase === 1 || state.ifPhase === 2) {
        const rest = stream.string.slice(stream.pos).trimStart()
        if (state.ifPhase === 2 || (!rest.startsWith('==') && !/^(?:equ|neq|lss|leq|gtr|geq)\b/i.test(rest))) {
          state.ifPhase = 0
          state.cmdStart = true
        }
      }
      return 'number'
    }

    // Operators
    if (stream.match(/^(?:==|[+\-*/]=|=)/)) {
      const op = stream.current()
      state.cmdStart = false
      if (op === '==' && state.ifPhase === 1) {
        state.ifPhase = 2
      }
      return 'operator'
    }

    // `echo.` / `echo/` / `echo:` blank-line or message syntax
    if (state.cmdStart && stream.match(/^echo(?=[./\\:,;=+[\]])/i)) {
      state.cmdStart = false
      state.inEchoText = true
      return 'macroName'
    }

    // Words: keywords & built-in commands
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*/)) {
      const word = stream.current()
      const lower = word.toLowerCase()
      const wasCmdStart = state.cmdStart
      state.cmdStart = false

      // Handle `if` condition state transitions so the command following `if <cond>` highlights properly!
      if (state.ifPhase === 1) {
        if (lower === 'not' || lower === 'exist' || lower === 'defined' || lower === 'errorlevel' || lower === 'cmdextversion') {
          return 'keyword'
        }
        if (lower === 'equ' || lower === 'neq' || lower === 'lss' || lower === 'leq' || lower === 'gtr' || lower === 'geq') {
          state.ifPhase = 2
          return 'keyword'
        }
        // Unquoted path or identifier operand after `exist`/`defined` or LHS of `==`
        const rest = stream.string.slice(stream.pos).trimStart()
        if (!rest.startsWith('==') && !/^(?:equ|neq|lss|leq|gtr|geq)\b/i.test(rest)) {
          // Consume rest of bare path token if any (e.g. C:\foo\bar)
          while (!stream.eol() && !/[\s&|<>()"]/.test(stream.peek()!)) stream.next()
          state.ifPhase = 0
          state.cmdStart = true
        }
        return 'variableName'
      }
      if (state.ifPhase === 2) {
        while (!stream.eol() && !/[\s&|<>()"]/.test(stream.peek()!)) stream.next()
        state.ifPhase = 0
        state.cmdStart = true
        return 'string'
      }

      if (lower === 'if') {
        state.ifPhase = 1
        return 'keyword'
      }
      if (lower === 'goto' || lower === 'call') {
        state.afterGotoCall = true
        return 'keyword'
      }
      if (lower === 'set') {
        state.afterSet = true
        return 'macroName'
      }
      if (wasCmdStart && lower === 'echo') {
        const rest = stream.string.slice(stream.pos).trim()
        if (!/^(?:off|on)(?:\s*(?:&|\||>|$))/i.test(rest) && rest.length > 0) {
          state.inEchoText = true
        }
        return 'macroName'
      }
      if (wasCmdStart && lower === 'title') {
        state.inEchoText = true
        return 'macroName'
      }
      if (BATCH_KEYWORDS.has(lower)) {
        if (lower === 'else' || lower === 'do') state.cmdStart = true
        return 'keyword'
      }
      if (BATCH_DEVICES.has(lower)) {
        return 'atom'
      }
      if (wasCmdStart && BATCH_COMMANDS.has(lower)) {
        return 'macroName'
      }
      return null
    }

    stream.next()
    state.cmdStart = false
    return null
  },
  languageData: {
    commentTokens: { line: 'REM ' }
  }
}

export const batchLanguage = StreamLanguage.define(batchParser)
export const batchSupport = new LanguageSupport(batchLanguage)

// ── Built-in VBScript grammar (zero false error tokens) ──────────────────────

const VBS_KEYWORDS = new Set([
  'option',
  'explicit',
  'dim',
  'redim',
  'preserve',
  'const',
  'set',
  'let',
  'call',
  'sub',
  'function',
  'class',
  'property',
  'get',
  'end',
  'if',
  'then',
  'else',
  'elseif',
  'select',
  'case',
  'for',
  'to',
  'step',
  'each',
  'in',
  'next',
  'do',
  'while',
  'until',
  'loop',
  'wend',
  'with',
  'exit',
  'on',
  'error',
  'resume',
  'goto',
  'public',
  'private',
  'default',
  'byval',
  'byref',
  'new',
  'erase',
  'execute',
  'executeglobal',
  'eval',
  'randomize',
  'and',
  'or',
  'not',
  'xor',
  'eqv',
  'imp',
  'mod',
  'is',
  'stop'
])

const VBS_ATOMS = new Set(['true', 'false', 'nothing', 'null', 'empty', 'me'])

const VBS_OBJECTS = new Set(['wscript', 'err', 'regexp', 'dictionary'])

const VBS_BUILTINS = new Set([
  'createobject',
  'getobject',
  'getref',
  'msgbox',
  'inputbox',
  'len',
  'mid',
  'left',
  'right',
  'instr',
  'instrrev',
  'replace',
  'split',
  'join',
  'trim',
  'ltrim',
  'rtrim',
  'ucase',
  'lcase',
  'strcomp',
  'strreverse',
  'space',
  'string',
  'chr',
  'chrw',
  'asc',
  'ascw',
  'now',
  'date',
  'time',
  'timer',
  'dateadd',
  'datediff',
  'datepart',
  'dateserial',
  'datevalue',
  'year',
  'month',
  'day',
  'hour',
  'minute',
  'second',
  'weekday',
  'weekdayname',
  'monthname',
  'formatdatetime',
  'formatnumber',
  'formatcurrency',
  'formatpercent',
  'cstr',
  'cint',
  'clng',
  'cdbl',
  'csng',
  'cbool',
  'cbyte',
  'ccur',
  'cdate',
  'hex',
  'oct',
  'int',
  'fix',
  'abs',
  'round',
  'sqr',
  'sgn',
  'rnd',
  'exp',
  'log',
  'sin',
  'cos',
  'tan',
  'atn',
  'isarray',
  'isdate',
  'isempty',
  'isnull',
  'isnumeric',
  'isobject',
  'typename',
  'vartype',
  'array',
  'lbound',
  'ubound',
  'filter',
  'scriptengine',
  'scriptenginemajorversion',
  'scriptengineminorversion',
  'scriptenginebuildversion',
  'rgb',
  'escape',
  'unescape'
])

const VBS_CONST_RE =
  /^vb(?:crlf|cr|lf|newline|tab|nullstring|nullchar|verticaltab|formfeed|back|ok|cancel|abort|retry|ignore|yes|no|okonly|okcancel|abortretryignore|yesnocancel|yesno|retrycancel|critical|question|exclamation|information|defaultbutton[1-4]|applicationmodal|systemmodal|msgboxhelpbutton|msgboxsetforeground|msgboxright|msgboxrtlreading|binarycompare|textcompare|databasecompare|generaldate|longdate|shortdate|longtime|shorttime|empty|null|integer|long|single|double|currency|date|string|object|error|boolean|variant|dataobject|decimal|byte|array|objecterror|black|red|green|yellow|blue|magenta|cyan|white|sunday|monday|tuesday|wednesday|thursday|friday|saturday|usesystemdayofweek|firstjan1|firstfourdays|firstfullweek|tristateusedefault|tristatetrue|tristatefalse|true|false)$/i

interface VBScriptState {
  afterDot: boolean
}

const vbscriptParser: StreamParser<VBScriptState> = {
  name: 'vbscript',
  startState: () => ({ afterDot: false }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) state.afterDot = false
    if (stream.eatSpace()) return null

    const ch = stream.peek()

    // Single-quote comment
    if (ch === "'") {
      stream.skipToEnd()
      return 'comment'
    }

    // REM line comment (whole word, not after dot)
    if (!state.afterDot && stream.match(/^rem(?=$|\s|:)/i)) {
      stream.skipToEnd()
      return 'comment'
    }

    // String literal with doubled-quote `""` escape
    if (ch === '"') {
      state.afterDot = false
      stream.next()
      while (!stream.eol()) {
        const c = stream.next()
        if (c === '"') {
          if (stream.peek() === '"') {
            stream.next()
          } else {
            break
          }
        }
      }
      return 'string'
    }

    // Date literal `#2026-12-26#` or `#12/31/2026 10:30:00 AM#`
    if (ch === '#' && stream.match(/^#[^#\r\n]+#/)) {
      state.afterDot = false
      return 'atom'
    }

    // Line continuation `_` at end of line
    if (ch === '_' && stream.match(/^_(?=\s*(?:'|$))/)) {
      state.afterDot = false
      return 'operator'
    }

    // Statement separator `:`
    if (ch === ':') {
      stream.next()
      state.afterDot = false
      return 'punctuation'
    }

    // Hex / Octal literals `&HFF`, `&O77`
    if (ch === '&' && stream.match(/^&[hH][0-9A-Fa-f]+&?|^&[oO][0-7]+&?/)) {
      state.afterDot = false
      return 'number'
    }

    // Decimal / floating-point numbers
    if (stream.match(/^(?:\d+\.\d+|\d+|\.\d+)(?:[eE][+-]?\d+)?/)) {
      state.afterDot = false
      return 'number'
    }

    // Member access dot
    if (ch === '.') {
      stream.next()
      state.afterDot = true
      return 'punctuation'
    }

    if (ch === '(' || ch === ')') {
      stream.next()
      state.afterDot = false
      return 'bracket'
    }

    if (ch === ',') {
      stream.next()
      state.afterDot = false
      return 'punctuation'
    }

    // Operators
    if (stream.match(/^(?:<=|>=|<>|[=<>+\-*/\\^&])/)) {
      state.afterDot = false
      return 'operator'
    }

    // Identifiers, keywords, built-ins, vb* constants
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current()
      const lower = word.toLowerCase()
      const wasAfterDot = state.afterDot
      state.afterDot = false

      if (wasAfterDot) {
        return stream.peek() === '(' ? 'labelName' : 'propertyName'
      }
      if (VBS_KEYWORDS.has(lower)) return 'keyword'
      if (VBS_ATOMS.has(lower) || VBS_CONST_RE.test(word)) return 'atom'
      if (VBS_OBJECTS.has(lower)) return 'typeName'
      if (VBS_BUILTINS.has(lower)) return 'macroName'
      if (stream.peek() === '(') return 'labelName'
      return 'variableName'
    }

    stream.next()
    state.afterDot = false
    return null
  },
  languageData: {
    commentTokens: { line: "' " }
  }
}

export const vbscriptLanguage = StreamLanguage.define(vbscriptParser)
export const vbscriptSupport = new LanguageSupport(vbscriptLanguage)

// ── Built-in PowerShell grammar (multiline strings, here-strings, <# #>, PS7) ─

const PS_KEYWORDS = new Set([
  'assembly',
  'begin',
  'break',
  'catch',
  'class',
  'clean',
  'configuration',
  'continue',
  'data',
  'define',
  'do',
  'dynamicparam',
  'else',
  'elseif',
  'end',
  'enum',
  'exit',
  'filter',
  'finally',
  'for',
  'foreach',
  'from',
  'function',
  'hidden',
  'if',
  'in',
  'inlinescript',
  'module',
  'namespace',
  'parallel',
  'param',
  'process',
  'resource',
  'return',
  'sequence',
  'static',
  'switch',
  'throw',
  'trap',
  'try',
  'until',
  'using',
  'var',
  'while',
  'workflow'
])

const PS_DASH_OP_RE =
  /^-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|and|or|xor|not|band|bor|bxor|bnot|shl|shr|is|isnot|as|join|f)(?=$|[\s([{'"$0-9])/i

const PS_HELP_TAG_RE =
  /^\.(?:SYNOPSIS|DESCRIPTION|PARAMETER|EXAMPLE|INPUTS|OUTPUTS|NOTES|LINK|COMPONENT|ROLE|FUNCTIONALITY|FORWARDHELPTARGETNAME|FORWARDHELPCATEGORY|REMOTEHELPRUNSPACE|EXTERNALHELP)\b/i

interface PowerShellState {
  inBlockComment: boolean
  stringMode: null | 'single' | 'double' | 'here-single' | 'here-double'
  afterDot: boolean
  afterParam: boolean
}

const powershellParser: StreamParser<PowerShellState> = {
  name: 'powershell',
  startState: () => ({
    inBlockComment: false,
    stringMode: null,
    afterDot: false,
    afterParam: false
  }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) {
      state.afterParam = false
    }

    // 1. Multi-line block comment `<# ... #>` with comment-based help tags (`.SYNOPSIS`, `.PARAMETER`)
    if (state.inBlockComment) {
      if (stream.sol()) stream.eatSpace()
      if (stream.peek() === '.' && stream.match(PS_HELP_TAG_RE)) {
        return 'meta'
      }
      while (!stream.eol()) {
        if (stream.peek() === '#' && stream.string[stream.pos + 1] === '>') {
          stream.pos += 2
          state.inBlockComment = false
          return 'comment'
        }
        stream.next()
      }
      return 'comment'
    }

    // 2. Here-strings `@'...'@` and `@"..."@`
    if (state.stringMode === 'here-single') {
      if (stream.sol() && stream.match(/^'@(?=\s*$)/)) {
        state.stringMode = null
        return 'string'
      }
      stream.skipToEnd()
      return 'string'
    }

    if (state.stringMode === 'here-double') {
      if (stream.sol() && stream.match(/^"@(?=\s*$)/)) {
        state.stringMode = null
        return 'string'
      }
      if (stream.peek() === '`') {
        stream.next()
        if (!stream.eol()) stream.next()
        return 'escape'
      }
      if (
        stream.match(/^\$\([^)"\r\n]*\)/) ||
        stream.match(/^\$\{[^}\r\n]+\}/) ||
        stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_.-]+/) ||
        stream.match(/^\$(?:[?^$]|[A-Za-z_][A-Za-z0-9_]*)/)
      ) {
        return 'variableName.special'
      }
      while (!stream.eol()) {
        const c = stream.peek()
        if (c === '`' || c === '$') break
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    // 3. Multi-line single-quoted string `'...'` (`''` is escaped quote)
    if (state.stringMode === 'single') {
      if (stream.match(/^''/)) return 'escape'
      if (stream.peek() === "'") {
        stream.next()
        state.stringMode = null
        return 'string'
      }
      while (!stream.eol() && stream.peek() !== "'") stream.next()
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    // 4. Multi-line double-quoted string `"..."` (backtick escape + `$var` interpolation)
    if (state.stringMode === 'double') {
      if (stream.peek() === '`') {
        stream.next()
        if (!stream.eol()) stream.next()
        return 'escape'
      }
      if (stream.match(/^""/)) return 'escape'
      if (stream.peek() === '"') {
        stream.next()
        state.stringMode = null
        return 'string'
      }
      if (
        stream.match(/^\$\([^)"\r\n]*\)/) ||
        stream.match(/^\$\{[^}\r\n]+\}/) ||
        stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_.-]+/) ||
        stream.match(/^\$(?:[?^$]|[A-Za-z_][A-Za-z0-9_]*)/)
      ) {
        return 'variableName.special'
      }
      while (!stream.eol()) {
        const c = stream.peek()
        if (c === '"' || c === '`' || c === '$') break
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    }

    if (stream.eatSpace()) return null

    const ch = stream.peek()

    // Block comment start `<#`
    if (ch === '<' && stream.string[stream.pos + 1] === '#') {
      stream.pos += 2
      state.inBlockComment = true
      state.afterDot = false
      state.afterParam = false
      while (!stream.eol()) {
        if (stream.peek() === '#' && stream.string[stream.pos + 1] === '>') {
          stream.pos += 2
          state.inBlockComment = false
          break
        }
        stream.next()
      }
      return 'comment'
    }

    // Preprocessor / region / #requires directives vs regular `#` comment
    if (ch === '#') {
      if (stream.match(/^#(?:requires|region|endregion)\b.*$/i)) {
        state.afterDot = false
        state.afterParam = false
        return 'meta'
      }
      stream.skipToEnd()
      state.afterDot = false
      state.afterParam = false
      return 'comment'
    }

    // Here-string start `@"` or `@'`
    if (ch === '@' && stream.match(/^@"(?=\s*$)/)) {
      state.stringMode = 'here-double'
      state.afterDot = false
      state.afterParam = false
      return 'string'
    }
    if (ch === '@' && stream.match(/^@'(?=\s*$)/)) {
      state.stringMode = 'here-single'
      state.afterDot = false
      state.afterParam = false
      return 'string'
    }

    // Regular single / double quoted string start
    if (ch === "'") {
      stream.next()
      state.stringMode = 'single'
      state.afterDot = false
      state.afterParam = false
      return 'string'
    }
    if (ch === '"') {
      stream.next()
      state.stringMode = 'double'
      state.afterDot = false
      state.afterParam = false
      return 'string'
    }

    // Array/hashtable/subexpression sigils `@(`, `@{`, `$(`
    if ((ch === '@' || ch === '$') && (stream.string[stream.pos + 1] === '(' || stream.string[stream.pos + 1] === '{')) {
      stream.pos += 2
      state.afterDot = false
      state.afterParam = false
      return 'bracket'
    }

    // Variables: ${var}, $env:VAR, $script:var, $true/$false/$null, $_, $?, $var
    if (ch === '$') {
      state.afterDot = false
      state.afterParam = false
      if (
        stream.match(/^\$\{[^}\r\n]+\}/) ||
        stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_.-]+/) ||
        stream.match(/^\$(?:[?^$]|[A-Za-z_][A-Za-z0-9_]*)/)
      ) {
        const lower = stream.current().toLowerCase()
        if (lower === '$true' || lower === '$false' || lower === '$null') return 'atom'
        return 'variableName.special'
      }
      stream.next()
      return 'variableName.special'
    }

    // Splatting variable `@params`
    if (ch === '@' && stream.match(/^@[A-Za-z_][A-Za-z0-9_]*/)) {
      state.afterDot = false
      state.afterParam = false
      return 'variableName.special'
    }

    // Type accelerators & attributes: `[string]`, `[System.IO.Path]`, `[List[string]]`, `[CmdletBinding()]`
    if (ch === '[') {
      state.afterDot = false
      state.afterParam = false
      if (stream.match(/^\[[A-Za-z_][A-Za-z0-9_.]*(?:\[[A-Za-z0-9_.,\s\[\]]*\])*\]/)) {
        return 'typeName'
      }
      if (stream.match(/^\[(?=[A-Za-z_][A-Za-z0-9_.]*\()/)) {
        return 'bracket'
      }
      stream.next()
      return 'bracket'
    }

    // Dash operators (`-eq`, `-ne`, `-match`, ...) vs cmdlet parameters (`-Verb`, `-FilePath`, `-Force`)
    if (ch === '-') {
      state.afterDot = false
      if (stream.match(PS_DASH_OP_RE)) {
        state.afterParam = false
        return 'keyword'
      }
      if (stream.match(/^-[A-Za-z_][A-Za-z0-9_]*:?/)) {
        state.afterParam = true
        return 'propertyName'
      }
    }

    // Member access `.` or static `::`
    if (ch === '.' && stream.string[stream.pos + 1] !== '.') {
      stream.next()
      state.afterDot = true
      state.afterParam = false
      return 'punctuation'
    }
    if (ch === ':' && stream.string[stream.pos + 1] === ':') {
      stream.pos += 2
      state.afterDot = true
      state.afterParam = false
      return 'operator'
    }

    // Brackets & punctuation
    if (ch === '(' || ch === ')' || ch === ']' || ch === '{' || ch === '}') {
      stream.next()
      state.afterDot = false
      state.afterParam = false
      return 'bracket'
    }
    if (ch === ',' || ch === ';') {
      stream.next()
      state.afterDot = false
      state.afterParam = false
      return 'punctuation'
    }

    // Backtick line continuation / escape
    if (ch === '`') {
      stream.next()
      state.afterDot = false
      return 'escape'
    }

    // Numbers (hex, binary, decimal, size suffixes kb/mb/gb/tb/pb)
    if (
      stream.match(
        /^(?:0[xX][0-9a-fA-F_]+[uUlL]*|0[bB][01_]+[uUlL]*|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?(?:kb|mb|gb|tb|pb|[dlsu])?)\b/i
      )
    ) {
      state.afterDot = false
      state.afterParam = false
      return 'number'
    }

    // PS7 & standard operators (`??=`, `??`, `?.`, `&&`, `||`, redirections, etc.)
    if (stream.match(/^(?:\?\?=|\?\?|\?\.|&&|\|\||\.\.|\+=|-=|\*=|\/=|%=|\+\+|--|[0-9*]>&1|[0-9*]?>>?|[=<>!|&+\-*/%])/)) {
      state.afterDot = false
      state.afterParam = false
      return 'operator'
    }

    // Module-qualified cmdlets (`Microsoft.PowerShell.Management\Start-Process`) & Verb-Noun cmdlets (`Start-Process`, `Get-ChildItem`)
    if (
      !state.afterDot &&
      (stream.match(/^[A-Za-z_][A-Za-z0-9_.]*\\[A-Za-z_][A-Za-z0-9_]*-[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/) ||
        stream.match(/^[A-Za-z_][A-Za-z0-9_]*-[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/))
    ) {
      state.afterDot = false
      state.afterParam = false
      return 'labelName'
    }

    // PowerShell provider drive prefix (`HKLM:`, `Env:`, `Cert:`)
    if (!state.afterDot && stream.match(/^(?:HKLM|HKCU|HKCR|HKU|HKCC|Env|Cert|Alias|Function|Variable|WSMan):(?!=|:)/i)) {
      state.afterDot = false
      state.afterParam = false
      return 'typeName'
    }

    // Keywords, attributes, properties, bareword arguments, identifiers
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current()
      const lower = word.toLowerCase()
      const wasAfterDot = state.afterDot
      const wasAfterParam = state.afterParam
      state.afterDot = false
      state.afterParam = false

      if (wasAfterDot) {
        return stream.peek() === '(' ? 'labelName' : 'propertyName'
      }
      if (PS_KEYWORDS.has(lower)) return 'keyword'
      if (stream.peek() === '(') {
        // Attribute name right after `[` (e.g. `[CmdletBinding()]`, `[Parameter(...)]`)
        const before = stream.string.slice(0, stream.start).trimEnd()
        if (before.endsWith('[')) return 'typeName'
        return 'labelName'
      }
      // Named attribute argument inside `[Parameter(Mandatory = $true, Position = 0)]`
      if (/^\s*=(?!=)/.test(stream.string.slice(stream.pos))) {
        return 'propertyName'
      }
      // Bareword argument right after `-Parameter` (e.g. `-Verb RunAs`, `-Encoding UTF8`, `-ErrorAction Stop`)
      if (wasAfterParam) {
        return 'atom'
      }
      return 'variableName'
    }

    stream.next()
    state.afterDot = false
    state.afterParam = false
    return null
  },
  languageData: {
    commentTokens: { line: '# ', block: { open: '<#', close: '#>' } }
  }
}

export const powershellLanguage = StreamLanguage.define(powershellParser)
export const powershellSupport = new LanguageSupport(powershellLanguage)

// ── Built-in INI / CFG / CONF / INF / REG / Properties / Systemd grammar ─────

interface IniState {
  phase: 'key' | 'eq' | 'val'
  inRegHex: boolean
}

function createIniParser(allowColonSep = false): StreamParser<IniState> {
  return {
    name: allowColonSep ? 'properties' : 'ini',
    startState: () => ({ phase: 'key', inRegHex: false }),
    copyState: (s) => ({ ...s }),
    token(stream, state) {
      if (stream.sol()) {
        if (!state.inRegHex) state.phase = 'key'
      }

      if (state.inRegHex) {
        if (stream.eatSpace()) return null
        if (stream.peek() === '\\') {
          stream.next()
          return 'operator'
        }
        if (stream.match(/^[0-9a-fA-F]{2}(?:,[0-9a-fA-F]{2})*,?/)) {
          if (!stream.string.trimEnd().endsWith('\\')) {
            state.inRegHex = false
          }
          return 'number'
        }
        stream.skipToEnd()
        state.inRegHex = false
        return 'number'
      }

      if (state.phase === 'key') {
        if (stream.eatSpace()) return null
        const ch = stream.peek()
        if (ch === ';' || ch === '#') {
          stream.skipToEnd()
          return 'comment'
        }
        // Windows Registry file banner
        if (stream.sol() && stream.match(/^(?:Windows Registry Editor Version\s+[\d.]+|REGEDIT4)\s*$/i)) {
          return 'meta'
        }
        // Section header: `[Section]`, `[-HKEY_CURRENT_USER\...]`, `[[sub]]`
        if (ch === '[' && stream.match(/^\[\[?[^\]\r\n]+\]\]?/)) {
          return 'labelName'
        }
        // Quoted key in Windows `.reg` or `.gitconfig` (`"DisplayName"=...`)
        if (ch === '"') {
          stream.next()
          while (!stream.eol()) {
            const c = stream.next()
            if (c === '\\' && !stream.eol()) stream.next()
            else if (c === '"') break
          }
          state.phase = 'eq'
          return 'propertyName'
        }
        // Default `.reg` value key `@=...`
        if (ch === '@' && stream.match(/^@(?=\s*=)/)) {
          state.phase = 'eq'
          return 'atom'
        }
        // Key before `=` (or `:` in Java `.properties` only when `=` doesn't precede it)
        const keyRe = allowColonSep ? /^[^=:\r\n;#]+(?=\s*[=:])/ : /^[^=\r\n;#]+(?=\s*=)/
        if (stream.match(keyRe)) {
          state.phase = 'eq'
          return 'propertyName'
        }
        // Fallback while typing a key without `=` yet
        if (stream.match(/^[A-Za-z0-9_./:@$-]+/)) {
          state.phase = 'eq'
          return 'propertyName'
        }
        stream.next()
        return null
      }

      if (state.phase === 'eq') {
        if (stream.eatSpace()) return null
        const ch = stream.peek()
        if (ch === '=' || (allowColonSep && ch === ':')) {
          stream.next()
          state.phase = 'val'
          return 'operator'
        }
        if (ch === ';' || ch === '#') {
          stream.skipToEnd()
          return 'comment'
        }
        state.phase = 'val'
        return null
      }

      // phase === 'val'
      if (stream.eatSpace()) {
        if (stream.peek() === ';' || stream.peek() === '#') {
          stream.skipToEnd()
          return 'comment'
        }
        return null
      }

      const ch = stream.peek()
      if (ch === ';' || ch === '#') {
        stream.skipToEnd()
        return 'comment'
      }

      // Windows Registry typed values: `dword:00000001`, `qword:...`, `hex(7):...`, `hex:...`
      if (stream.match(/^(?:dword|qword|hex(?:\([0-9a-fA-F]+\))?):/i)) {
        if (stream.string.trimEnd().endsWith('\\')) {
          state.inRegHex = true
        }
        return 'typeName'
      }
      // Registry deletion marker `=-`
      if (ch === '-' && stream.pos === stream.string.indexOf('=') + 1 && stream.match(/^-(?=\s*$)/)) {
        return 'deleted'
      }

      // Quoted strings
      if (ch === '"' || ch === "'") {
        const q = stream.next()!
        while (!stream.eol()) {
          const c = stream.next()
          if (c === '\\' && q === '"' && !stream.eol()) stream.next()
          else if (c === q) break
        }
        return 'string'
      }

      // Environment / template interpolations (`%SystemRoot%`, `${VAR}`, `%(key)s`)
      if (
        stream.match(/^%[A-Za-z_][A-Za-z0-9_]*%/) ||
        stream.match(/^\$\{[^}\r\n]+\}/) ||
        stream.match(/^%\([^)\r\n]+\)[a-z]/i)
      ) {
        return 'variableName.special'
      }

      // Whole-value booleans / null / numbers
      const rest = stream.string.slice(stream.pos)
      if (/^(?:true|false|yes|no|on|off|enabled|disabled|null|none|unset)(?=\s*(?:[;#].*)?$)/i.test(rest)) {
        stream.match(/^[A-Za-z]+/)
        return 'bool'
      }
      if (/^(?:0x[0-9a-fA-F]+|[+-]?\d+(?:\.\d+)?(?:[kKmMgGtT][bBiI]?|ms|s|m|h|d|%)?)(?=\s*(?:[;#].*)?$)/.test(rest)) {
        stream.match(/^(?:0x[0-9a-fA-F]+|[+-]?\d+(?:\.\d+)?(?:[kKmMgGtT][bBiI]?|ms|s|m|h|d|%)?)/)
        return 'number'
      }

      // Hex sequences after `dword:` / `hex:`
      if (stream.match(/^[0-9a-fA-F]{2}(?:,[0-9a-fA-F]{2})*,?/)) {
        return 'number'
      }

      // URLs & Windows/POSIX paths (keep `C:\...` intact without splitting on `:`)
      if (stream.match(/^https?:\/\/[^\s;#]+/)) {
        return 'url'
      }

      // Consume unquoted text up to inline comment or interpolation
      while (!stream.eol()) {
        const c = stream.peek()
        if (c === '%' || c === '$') break
        if ((c === ' ' || c === '\t') && /^\s+[;#]/.test(stream.string.slice(stream.pos))) break
        stream.next()
      }
      if (stream.pos === stream.start) stream.next()
      return 'string'
    },
    languageData: {
      commentTokens: { line: '; ' }
    }
  }
}

export const iniLanguage = StreamLanguage.define(createIniParser(false))
export const iniSupport = new LanguageSupport(iniLanguage)

export const propertiesLanguage = StreamLanguage.define(createIniParser(true))
export const propertiesSupport = new LanguageSupport(propertiesLanguage)

// ── Built-in Structured Log grammar (`.log`, `.out`, `.err`, `.trace`) ───────

interface LogState {
  inJson: boolean
  jsonDepth: number
}

const logParser: StreamParser<LogState> = {
  name: 'log',
  startState: () => ({ inJson: false, jsonDepth: 0 }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) {
      state.inJson = false
      state.jsonDepth = 0
    }

    if (stream.eatSpace()) return null

    // Stack trace header / frame highlighting
    if (
      stream.sol() ||
      /^\s*$/.test(stream.string.slice(0, stream.pos))
    ) {
      if (stream.match(/^(?:Traceback \(most recent call last\):|Caused by:|Unhandled exception|--- End of inner exception stack trace ---)/i)) {
        return 'deleted'
      }
      if (stream.match(/^(?:at|in)\s+(?=[A-Za-z0-9_$.<>:/\\(])/)) {
        return 'meta'
      }
    }

    // Chromium/Electron/glog prefix `pid:tid:MMDD/HHMMSS.mmm` inside `[...]`
    if (stream.match(/^\d+(?::\d+)?:\d{4,8}\/\d{6}(?:\.\d{1,6})?(?=:)/)) {
      return 'meta'
    }

    // Timestamps: ISO-8601, `YYYY-MM-DD HH:MM:SS,mmm`, syslog `Dec 29 10:15:32`, `[10:15:32.123]`, `[29/Dec/2026:10:15:32 +0000]`
    if (
      stream.match(/^\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\]?/) ||
      stream.match(/^\[?\d{2}\/[A-Z][a-z]{2}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?\]?/) ||
      stream.match(/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?/) ||
      stream.match(/^\[?\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\]?/)
    ) {
      return 'meta'
    }

    // Severity levels (with optional brackets `[ERROR]` / `(WARN)` and Chromium `VERBOSE1` / Serilog `WRN`/`INF`/`FTL`/`VRB`)
    if (
      stream.match(
        /^(?:\[\s*)?(?:FATAL|FTL|CRITICAL|CRIT|EMERG(?:ENCY)?|ALERT|PANIC|DFATAL|ERROR|ERR|SEVERE|FAIL(?:ED|URE)?|EXCEPTION|SEGFAULT|OOM)(?:\s*\])?(?=$|[\s:;,|\])])/i
      )
    ) {
      return 'deleted'
    }
    if (
      stream.match(
        /^(?:\[\s*)?(?:WARN(?:ING)?|WRN|DEPRECATED|CAUTION|RETRY|TIMEOUT|TIMED OUT)(?:\s*\])?(?=$|[\s:;,|\])])/i
      )
    ) {
      return 'changed'
    }
    if (
      stream.match(
        /^(?:\[\s*)?(?:INFO(?:RMATION)?|INF|NOTICE|OK|SUCCESS|READY|STARTED|PASSED|DONE|HEALTHY)(?:\s*\])?(?=$|[\s:;,|\])])/i
      )
    ) {
      return 'inserted'
    }
    if (
      stream.match(
        /^(?:\[\s*)?(?:DEBUG|DBG|TRACE|TRC|VERBOSE\d*|VLOG\d*|VRB|FINE(?:R|ST)?)(?:\s*\])?(?=$|[\s:;,|\])])/i
      )
    ) {
      return 'comment'
    }

    // URLs
    if (stream.match(/^https?:\/\/[^\s"'<>)\]]+/)) {
      return 'url'
    }

    // UUIDs
    if (stream.match(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/)) {
      return 'atom'
    }

    // IPv4(:port) / IPv6([::1]:port)
    if (
      stream.match(/^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/) ||
      stream.match(/^\[[0-9a-fA-F:]+\](?::\d{1,5})?/)
    ) {
      return 'number'
    }

    // HTTP methods
    if (stream.match(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT)\b(?=\s+\/)/)) {
      return 'keyword'
    }

    // Exception / Error class names (`NullPointerException`, `TypeError`, `OSError`)
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.]*(?:Exception|Error|Fault|Panic)\b/)) {
      return 'deleted'
    }

    // Quoted strings (highlight JSON keys as `propertyName` when followed by `:`)
    const ch = stream.peek()
    if (ch === '"' || ch === "'") {
      const q = stream.next()!
      while (!stream.eol()) {
        const c = stream.next()
        if (c === '\\' && !stream.eol()) stream.next()
        else if (c === q) break
      }
      if (q === '"' && /^\s*:/.test(stream.string.slice(stream.pos))) {
        return 'propertyName'
      }
      return 'string'
    }

    // Structured `key=value` / `key: ` labels
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*(?==)/)) {
      return 'propertyName'
    }

    // Bracketed component / logger tag `[worker-1]`, `[http.server]` (skip Chromium `[pid:tid:...]` so inner tokens highlight!)
    if (
      ch === '[' &&
      !/^\[\d+(?::\d+)?:\d{4,8}\/\d{6}/.test(stream.string.slice(stream.pos)) &&
      stream.match(/^\[[A-Za-z0-9_.:/@ -]{1,40}\]/)
    ) {
      return 'typeName'
    }

    // Source file + line location `src/app.ts:42:10` or `C:\path\file.py:12`
    if (stream.match(/^(?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,6}:\d+(?::\d+)?/)) {
      return 'labelName'
    }

    // Numbers / durations / sizes (`12.4ms`, `404`, `512KB`, `0x1f`)
    if (
      stream.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:ns|µs|us|ms|s|m|h|B|KB|MB|GB|TB|%|px)?)\b/)
    ) {
      return 'number'
    }

    // JSON / structural punctuation
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === '(' || ch === ')') {
      if (ch === '{') {
        state.inJson = true
        state.jsonDepth++
      } else if (ch === '}') {
        state.jsonDepth = Math.max(0, state.jsonDepth - 1)
        if (state.jsonDepth === 0) state.inJson = false
      }
      stream.next()
      return 'bracket'
    }
    if (ch === '=' || ch === ':' || ch === ',' || ch === '|') {
      stream.next()
      return 'operator'
    }

    // Booleans / null
    if (stream.match(/^(?:true|false|null|none|undefined)\b/i)) {
      return 'atom'
    }

    // Plain words
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.-]*/)) {
      return null
    }

    stream.next()
    return null
  }
}

export const logLanguage = StreamLanguage.define(logParser)
export const logSupport = new LanguageSupport(logLanguage)

// ── Built-in Declarative Grammars for 35+ Modern & Specialized Languages ─────
// Lazily compiled on first use via CSP-safe `compileDeclarativeGrammar` (zero eval).

const BUILTIN_DECLARATIVE_SPECS: readonly DeclarativeGrammar[] = [
  {
    id: 'zig',
    name: 'Zig',
    extensions: ['zig', 'zon'],
    aliases: ['ziglang'],
    lineComment: '//',
    keywords: ['const', 'var', 'fn', 'pub', 'struct', 'enum', 'union', 'error', 'if', 'else', 'switch', 'while', 'for', 'break', 'continue', 'return', 'defer', 'errdefer', 'try', 'catch', 'orelse', 'comptime', 'inline', 'extern', 'export', 'packed', 'align', 'allowzero', 'volatile', 'threadlocal', 'async', 'await', 'suspend', 'resume', 'nosuspend', 'test', 'usingnamespace', 'and', 'or', 'unreachable', 'asm', 'opaque', 'anyframe', 'anytype'],
    types: ['bool', 'void', 'noreturn', 'type', 'anyerror', 'comptime_int', 'comptime_float', 'usize', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'i8', 'i16', 'i32', 'i64', 'i128', 'f16', 'f32', 'f64', 'f80', 'f128', 'c_char', 'c_short', 'c_int', 'c_long', 'c_ulong'],
    builtins: ['@import', '@as', '@intCast', '@ptrCast', '@alignCast', '@bitCast', '@truncate', '@sizeOf', '@alignOf', '@typeInfo', '@TypeOf', '@field', '@hasDecl', '@compileError', '@compileLog', '@embedFile', '@panic', '@This'],
    constants: ['true', 'false', 'null', 'undefined']
  },
  {
    id: 'nim',
    name: 'Nim',
    extensions: ['nim', 'nims', 'nimble'],
    aliases: ['nimrod'],
    lineComment: '#',
    blockComment: ['#[', ']#'],
    keywords: ['addr', 'and', 'as', 'asm', 'bind', 'block', 'break', 'case', 'cast', 'concept', 'const', 'continue', 'converter', 'defer', 'discard', 'distinct', 'div', 'do', 'elif', 'else', 'end', 'enum', 'except', 'export', 'finally', 'for', 'from', 'func', 'if', 'import', 'in', 'include', 'interface', 'is', 'isnot', 'iterator', 'let', 'macro', 'method', 'mixin', 'mod', 'not', 'notin', 'object', 'of', 'or', 'out', 'proc', 'ptr', 'raise', 'ref', 'return', 'shl', 'shr', 'static', 'template', 'try', 'tuple', 'type', 'using', 'var', 'when', 'while', 'xor', 'yield'],
    types: ['int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'float', 'float32', 'float64', 'bool', 'char', 'string', 'cstring', 'seq', 'array', 'openArray', 'set', 'void', 'auto', 'any', 'pointer', 'byte', 'Natural', 'Positive'],
    builtins: ['echo', 'len', 'low', 'high', 'add', 'inc', 'dec', 'new', 'newSeq', 'assert', 'doAssert', 'quit', 'repr', 'defined', 'sizeof', 'typeof'],
    constants: ['true', 'false', 'nil'],
    stringDelimiters: ['"""', '"', "'"]
  },
  {
    id: 'vlang',
    name: 'V',
    extensions: ['vsh'],
    filenames: ['v.mod'],
    aliases: ['vlang'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['as', 'asm', 'assert', 'atomic', 'break', 'const', 'continue', 'defer', 'else', 'enum', 'fn', 'for', 'go', 'goto', 'if', 'implements', 'import', 'in', 'interface', 'is', 'isreftype', 'lock', 'match', 'module', 'mut', 'or', 'pub', 'return', 'rlock', 'select', 'shared', 'sizeof', 'spawn', 'static', 'struct', 'type', 'typeof', 'union', 'unsafe', 'volatile'],
    types: ['bool', 'string', 'i8', 'i16', 'int', 'i64', 'isize', 'u8', 'u16', 'u32', 'u64', 'usize', 'f32', 'f64', 'rune', 'byte', 'voidptr', 'any', 'chan', 'map'],
    builtins: ['println', 'print', 'eprintln', 'panic', 'dump', 'error'],
    constants: ['true', 'false', 'none']
  },
  {
    id: 'elixir',
    name: 'Elixir',
    extensions: ['ex', 'exs', 'heex', 'leex'],
    aliases: ['ex', 'exs'],
    lineComment: '#',
    keywords: ['def', 'defp', 'defmodule', 'defmacro', 'defmacrop', 'defstruct', 'defprotocol', 'defimpl', 'defguard', 'defdelegate', 'defexception', 'do', 'end', 'fn', 'if', 'unless', 'else', 'case', 'cond', 'with', 'for', 'try', 'catch', 'rescue', 'after', 'raise', 'throw', 'receive', 'when', 'alias', 'import', 'require', 'use', 'quote', 'unquote', 'and', 'or', 'not', 'in'],
    types: ['Atom', 'BitString', 'Enum', 'Float', 'Function', 'Integer', 'Keyword', 'List', 'Map', 'MapSet', 'Module', 'Process', 'Range', 'Regex', 'Stream', 'String', 'Struct', 'System', 'Task', 'Tuple', 'GenServer', 'Supervisor', 'Agent', 'IO', 'File', 'Path'],
    builtins: ['spawn', 'send', 'self', 'is_atom', 'is_binary', 'is_boolean', 'is_integer', 'is_list', 'is_map', 'is_nil', 'is_tuple', 'length', 'elem', 'hd', 'tl', 'inspect'],
    constants: ['true', 'false', 'nil'],
    stringDelimiters: ['"""', '"', "'"]
  },
  {
    id: 'solidity',
    name: 'Solidity',
    extensions: ['sol'],
    aliases: ['sol'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['pragma', 'solidity', 'import', 'as', 'from', 'contract', 'interface', 'library', 'abstract', 'is', 'struct', 'enum', 'event', 'error', 'modifier', 'constructor', 'fallback', 'receive', 'function', 'returns', 'return', 'public', 'private', 'internal', 'external', 'pure', 'view', 'payable', 'virtual', 'override', 'constant', 'immutable', 'storage', 'memory', 'calldata', 'mapping', 'if', 'else', 'for', 'while', 'do', 'break', 'continue', 'try', 'catch', 'emit', 'revert', 'require', 'assert', 'delete', 'new', 'unchecked', 'assembly', 'using', 'indexed', 'anonymous'],
    types: ['address', 'bool', 'string', 'bytes', 'bytes1', 'bytes4', 'bytes20', 'bytes32', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uint128', 'uint256', 'int', 'int8', 'int16', 'int32', 'int64', 'int128', 'int256'],
    builtins: ['msg', 'block', 'tx', 'abi', 'keccak256', 'sha256', 'ecrecover', 'selfdestruct', 'type'],
    constants: ['true', 'false', 'wei', 'gwei', 'ether', 'seconds', 'minutes', 'hours', 'days', 'weeks']
  },
  {
    id: 'move',
    name: 'Move',
    extensions: ['move'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['module', 'script', 'use', 'as', 'public', 'friend', 'entry', 'native', 'fun', 'struct', 'has', 'copy', 'drop', 'store', 'key', 'const', 'let', 'mut', 'if', 'else', 'while', 'loop', 'break', 'continue', 'return', 'abort', 'acquires', 'move', 'spec', 'schema', 'invariant', 'ensures', 'requires', 'aborts_if', 'phantom'],
    types: ['bool', 'u8', 'u16', 'u32', 'u64', 'u128', 'u256', 'address', 'signer', 'vector'],
    builtins: ['assert!', 'borrow_global', 'borrow_global_mut', 'exists', 'move_from', 'move_to'],
    constants: ['true', 'false']
  },
  {
    id: 'hcl',
    name: 'Terraform / HCL',
    extensions: ['tf', 'tfvars', 'hcl', 'nomad', 'pkr'],
    aliases: ['terraform', 'tf', 'tfvars', 'opentofu'],
    lineComment: '#',
    blockComment: ['/*', '*/'],
    keywords: ['resource', 'data', 'variable', 'output', 'locals', 'module', 'provider', 'terraform', 'required_providers', 'backend', 'lifecycle', 'dynamic', 'content', 'for_each', 'count', 'depends_on', 'provisioner', 'connection', 'moved', 'import', 'check', 'assert', 'for', 'in', 'if', 'job', 'group', 'task', 'source', 'build'],
    types: ['string', 'number', 'bool', 'list', 'set', 'map', 'object', 'tuple', 'any'],
    builtins: ['merge', 'concat', 'lookup', 'coalesce', 'try', 'can', 'file', 'templatefile', 'jsonencode', 'jsondecode', 'yamlencode', 'yamldecode', 'format', 'join', 'split', 'replace', 'regex', 'length', 'keys', 'values', 'flatten', 'toset', 'tolist', 'tomap', 'cidrsubnet', 'base64encode', 'md5', 'sha256', 'timestamp', 'abspath', 'dirname', 'basename'],
    constants: ['true', 'false', 'null']
  },
  {
    id: 'nix',
    name: 'Nix',
    extensions: ['nix'],
    lineComment: '#',
    blockComment: ['/*', '*/'],
    keywords: ['let', 'in', 'with', 'rec', 'inherit', 'if', 'then', 'else', 'assert', 'or', 'import'],
    builtins: ['builtins', 'derivation', 'fetchurl', 'fetchGit', 'fetchTarball', 'map', 'filter', 'foldl\'', 'toString', 'toPath', 'baseNameOf', 'dirOf', 'isNull', 'throw', 'abort', 'pkgs', 'lib', 'stdenv', 'mkDerivation'],
    constants: ['true', 'false', 'null'],
    stringDelimiters: ["''", '"']
  },
  {
    id: 'graphql',
    name: 'GraphQL',
    extensions: ['graphql', 'gql'],
    aliases: ['gql'],
    lineComment: '#',
    keywords: ['query', 'mutation', 'subscription', 'fragment', 'on', 'type', 'interface', 'union', 'enum', 'input', 'scalar', 'schema', 'extend', 'directive', 'implements', 'repeatable'],
    types: ['Int', 'Float', 'String', 'Boolean', 'ID'],
    constants: ['true', 'false', 'null'],
    stringDelimiters: ['"""', '"']
  },
  {
    id: 'protobuf',
    name: 'Protocol Buffers',
    extensions: ['proto'],
    aliases: ['proto', 'proto3', 'proto2'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['syntax', 'edition', 'package', 'import', 'public', 'weak', 'option', 'message', 'enum', 'service', 'rpc', 'returns', 'stream', 'oneof', 'map', 'repeated', 'optional', 'required', 'reserved', 'extensions', 'extend', 'group', 'to', 'max'],
    types: ['double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes'],
    constants: ['true', 'false']
  },
  {
    id: 'thrift',
    name: 'Apache Thrift',
    extensions: ['thrift'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['namespace', 'include', 'cpp_include', 'const', 'typedef', 'enum', 'senum', 'struct', 'union', 'exception', 'service', 'extends', 'oneway', 'throws', 'required', 'optional', 'async'],
    types: ['bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'double', 'string', 'binary', 'slist', 'void', 'list', 'set', 'map'],
    constants: ['true', 'false']
  },
  {
    id: 'avro',
    name: 'Apache Avro IDL',
    extensions: ['avdl'],
    aliases: ['avdl'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['protocol', 'namespace', 'import', 'idl', 'schema', 'record', 'error', 'enum', 'fixed', 'union', 'array', 'map', 'throws', 'oneway'],
    types: ['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string', 'void', 'date', 'time_ms', 'timestamp_ms', 'decimal', 'uuid'],
    constants: ['true', 'false', 'null']
  },
  {
    id: 'prisma',
    name: 'Prisma Schema',
    extensions: ['prisma'],
    lineComment: '//',
    keywords: ['datasource', 'generator', 'model', 'enum', 'type', 'view'],
    types: ['String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes', 'Unsupported'],
    builtins: ['@id', '@unique', '@default', '@relation', '@map', '@updatedAt', '@ignore', '@@id', '@@unique', '@@index', '@@map', '@@ignore', 'autoincrement', 'cuid', 'uuid', 'now', 'env', 'dbgenerated'],
    constants: ['true', 'false', 'null']
  },
  {
    id: 'starlark',
    name: 'Starlark / Bazel',
    extensions: ['bzl', 'star', 'bazel'],
    filenames: ['BUILD', 'BUILD.bazel', 'WORKSPACE', 'WORKSPACE.bazel', 'MODULE.bazel', 'Tiltfile'],
    aliases: ['bazel', 'bzl', 'skylark'],
    lineComment: '#',
    keywords: ['def', 'return', 'if', 'elif', 'else', 'for', 'in', 'not', 'and', 'or', 'pass', 'break', 'continue', 'lambda', 'load'],
    builtins: ['cc_binary', 'cc_library', 'cc_test', 'py_binary', 'py_library', 'py_test', 'go_binary', 'go_library', 'rust_binary', 'rust_library', 'java_library', 'genrule', 'filegroup', 'glob', 'select', 'package', 'exports_files', 'alias', 'rule', 'provider', 'attr', 'depset', 'struct', 'fail', 'print', 'len', 'range', 'sorted', 'reversed', 'enumerate', 'zip', 'dict', 'list', 'set', 'tuple', 'str', 'int', 'bool'],
    constants: ['True', 'False', 'None'],
    stringDelimiters: ['"""', "'''", '"', "'"]
  },
  {
    id: 'ninja',
    name: 'Ninja Build',
    extensions: ['ninja'],
    filenames: ['build.ninja'],
    lineComment: '#',
    keywords: ['rule', 'build', 'default', 'pool', 'subninja', 'include', 'phony'],
    builtins: ['command', 'description', 'depfile', 'deps', 'dyndep', 'generator', 'in', 'in_newline', 'out', 'restat', 'rspfile', 'rspfile_content', 'msvc_deps_prefix', 'depth']
  },
  {
    id: 'meson',
    name: 'Meson',
    extensions: ['meson'],
    filenames: ['meson.build', 'meson_options.txt', 'meson.options'],
    lineComment: '#',
    keywords: ['if', 'elif', 'else', 'endif', 'foreach', 'endforeach', 'break', 'continue', 'and', 'or', 'not', 'in'],
    builtins: ['project', 'executable', 'library', 'shared_library', 'static_library', 'dependency', 'declare_dependency', 'files', 'include_directories', 'subdir', 'install_headers', 'install_data', 'configure_file', 'custom_target', 'run_target', 'test', 'benchmark', 'option', 'get_option', 'meson', 'host_machine', 'build_machine', 'target_machine', 'message', 'warning', 'error', 'summary'],
    constants: ['true', 'false'],
    stringDelimiters: ["'''", "'"]
  },
  {
    id: 'just',
    name: 'Justfile',
    extensions: ['just'],
    filenames: ['justfile', '.justfile', 'Justfile'],
    aliases: ['justfile'],
    lineComment: '#',
    keywords: ['alias', 'export', 'import', 'mod', 'set', 'if', 'else'],
    builtins: ['arch', 'os', 'os_family', 'env', 'env_var', 'env_var_or_default', 'invocation_directory', 'justfile', 'justfile_directory', 'quote', 'replace', 'uppercase', 'lowercase', 'trim', 'join', 'parent_directory', 'file_name', 'file_stem', 'extension', 'shell'],
    constants: ['true', 'false']
  },
  {
    id: 'apache',
    name: 'Apache Config',
    extensions: ['htaccess', 'htpasswd'],
    filenames: ['.htaccess', 'httpd.conf', 'apache2.conf'],
    lineComment: '#',
    caseInsensitive: true,
    keywords: ['VirtualHost', 'Directory', 'DirectoryMatch', 'Files', 'FilesMatch', 'Location', 'LocationMatch', 'IfModule', 'IfDefine', 'If', 'Else', 'ElseIf', 'Proxy', 'Limit', 'LimitExcept', 'ServerName', 'ServerAlias', 'DocumentRoot', 'Listen', 'LoadModule', 'Include', 'IncludeOptional', 'RewriteEngine', 'RewriteCond', 'RewriteRule', 'ProxyPass', 'ProxyPassReverse', 'Header', 'ErrorLog', 'CustomLog', 'AllowOverride', 'Require', 'Options', 'SSLEngine', 'SSLCertificateFile', 'SSLCertificateKeyFile'],
    constants: ['On', 'Off', 'All', 'None', 'Granted', 'Denied']
  },
  {
    id: 'haproxy',
    name: 'HAProxy Config',
    extensions: ['haproxy'],
    filenames: ['haproxy.cfg'],
    lineComment: '#',
    keywords: ['global', 'defaults', 'frontend', 'backend', 'listen', 'resolvers', 'peers', 'mailers', 'userlist', 'bind', 'mode', 'option', 'timeout', 'balance', 'server', 'acl', 'use_backend', 'default_backend', 'http-request', 'http-response', 'tcp-request', 'tcp-response', 'redirect', 'stats', 'log', 'maxconn', 'retries', 'cookie', 'stick-table'],
    constants: ['http', 'tcp', 'roundrobin', 'leastconn', 'source', 'check', 'ssl', 'verify', 'none', 'required']
  },
  {
    id: 'caddy',
    name: 'Caddyfile',
    extensions: ['caddy', 'caddyfile'],
    filenames: ['Caddyfile'],
    lineComment: '#',
    keywords: ['handle', 'handle_path', 'handle_errors', 'route', 'reverse_proxy', 'file_server', 'php_fastcgi', 'redir', 'rewrite', 'uri', 'header', 'request_header', 'encode', 'log', 'tls', 'root', 'try_files', 'respond', 'error', 'basicauth', 'import', 'bind', 'templates', 'push', 'metrics', 'tracing', 'abort'],
    constants: ['gzip', 'zstd', 'browse', 'internal', 'on', 'off', 'permanent', 'temporary']
  },
  {
    id: 'typst',
    name: 'Typst',
    extensions: ['typ'],
    aliases: ['typ'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['#let', '#set', '#show', '#import', '#include', '#if', '#else', '#for', '#while', '#break', '#continue', '#return', 'let', 'set', 'show', 'import', 'include', 'if', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'as', 'return'],
    builtins: ['heading', 'text', 'par', 'page', 'rect', 'circle', 'line', 'grid', 'table', 'figure', 'image', 'cite', 'ref', 'label', 'link', 'footnote', 'align', 'pad', 'stack', 'block', 'box', 'place', 'columns', 'lorem', 'rgb', 'luma', 'cmyk', 'counter', 'state', 'locate', 'query', 'context'],
    constants: ['true', 'false', 'none', 'auto']
  },
  {
    id: 'bibtex',
    name: 'BibTeX',
    extensions: ['bib', 'bst'],
    lineComment: '%',
    caseInsensitive: true,
    keywords: ['@article', '@book', '@booklet', '@inbook', '@incollection', '@inproceedings', '@conference', '@manual', '@mastersthesis', '@misc', '@phdthesis', '@proceedings', '@techreport', '@unpublished', '@online', '@software', '@dataset', '@string', '@preamble', '@comment'],
    builtins: ['author', 'title', 'journal', 'booktitle', 'year', 'month', 'volume', 'number', 'pages', 'publisher', 'address', 'edition', 'editor', 'series', 'doi', 'url', 'isbn', 'issn', 'note', 'abstract', 'keywords', 'howpublished', 'institution', 'school', 'organization']
  },
  {
    id: 'asciidoc',
    name: 'AsciiDoc',
    extensions: ['adoc', 'asciidoc', 'asc'],
    aliases: ['adoc'],
    lineComment: '//',
    blockComment: ['////', '////'],
    keywords: ['include::', 'image::', 'video::', 'audio::', 'ifdef::', 'ifndef::', 'ifeval::', 'endif::', 'NOTE:', 'TIP:', 'IMPORTANT:', 'WARNING:', 'CAUTION:'],
    builtins: ['source', 'listing', 'example', 'sidebar', 'quote', 'verse', 'pass', 'stem', 'latexmath', 'asciimath', 'cols', 'options', 'role', 'id', 'title']
  },
  {
    id: 'rst',
    name: 'reStructuredText',
    extensions: ['rst', 'rest'],
    aliases: ['restructuredtext'],
    lineComment: '.. ',
    keywords: ['note', 'warning', 'tip', 'important', 'caution', 'danger', 'attention', 'hint', 'error', 'admonition', 'code-block', 'sourcecode', 'literalinclude', 'toctree', 'image', 'figure', 'table', 'csv-table', 'list-table', 'math', 'raw', 'include', 'contents', 'section-numbering', 'automodule', 'autoclass', 'autofunction']
  },
  {
    id: 'org',
    name: 'Org-mode',
    extensions: ['org'],
    aliases: ['orgmode'],
    lineComment: '# ',
    keywords: ['TODO', 'DONE', 'NEXT', 'WAITING', 'HOLD', 'CANCELLED', 'SCHEDULED:', 'DEADLINE:', 'CLOSED:', '#+TITLE:', '#+AUTHOR:', '#+DATE:', '#+OPTIONS:', '#+BEGIN_SRC', '#+END_SRC', '#+BEGIN_QUOTE', '#+END_QUOTE', '#+BEGIN_EXAMPLE', '#+END_EXAMPLE', '#+RESULTS:', '#+NAME:', '#+CAPTION:', ':PROPERTIES:', ':END:']
  },
  {
    id: 'dot',
    name: 'Graphviz DOT',
    extensions: ['dot', 'gv'],
    aliases: ['graphviz'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    caseInsensitive: true,
    keywords: ['strict', 'graph', 'digraph', 'subgraph', 'node', 'edge'],
    builtins: ['label', 'shape', 'color', 'fillcolor', 'style', 'fontname', 'fontsize', 'fontcolor', 'rankdir', 'rank', 'dir', 'arrowhead', 'arrowtail', 'penwidth', 'weight', 'constraint', 'splines', 'overlap', 'bgcolor', 'compound', 'lhead', 'ltail'],
    constants: ['true', 'false', 'box', 'ellipse', 'circle', 'diamond', 'record', 'plaintext', 'none', 'filled', 'dashed', 'dotted', 'bold', 'rounded', 'TB', 'LR', 'BT', 'RL']
  },
  {
    id: 'plantuml',
    name: 'PlantUML',
    extensions: ['puml', 'plantuml', 'pu', 'iuml'],
    aliases: ['puml'],
    lineComment: "'",
    blockComment: ["/'", "'/"],
    keywords: ['@startuml', '@enduml', '@startmindmap', '@endmindmap', '@startgantt', '@endgantt', '@startjson', '@endjson', 'actor', 'participant', 'boundary', 'control', 'entity', 'database', 'collections', 'queue', 'class', 'interface', 'abstract', 'enum', 'struct', 'package', 'namespace', 'node', 'component', 'artifact', 'cloud', 'frame', 'folder', 'state', 'object', 'usecase', 'note', 'end note', 'title', 'header', 'footer', 'legend', 'end legend', 'skinparam', 'theme', 'alt', 'else', 'opt', 'loop', 'par', 'break', 'critical', 'group', 'end', 'activate', 'deactivate', 'destroy', 'create', 'return', 'autonumber', 'as', 'over', 'left', 'right', 'top', 'bottom', 'of', 'if', 'then', 'endif', 'while', 'endwhile', 'fork', 'again', 'end fork', 'start', 'stop']
  },
  {
    id: 'mermaid',
    name: 'Mermaid',
    extensions: ['mmd', 'mermaid'],
    lineComment: '%%',
    keywords: ['graph', 'flowchart', 'sequenceDiagram', 'classDiagram', 'stateDiagram', 'stateDiagram-v2', 'erDiagram', 'gantt', 'pie', 'journey', 'gitGraph', 'mindmap', 'timeline', 'quadrantChart', 'requirementDiagram', 'C4Context', 'sankey-beta', 'xychart-beta', 'block-beta', 'subgraph', 'end', 'participant', 'actor', 'activate', 'deactivate', 'note', 'loop', 'alt', 'else', 'opt', 'par', 'and', 'critical', 'break', 'rect', 'classDef', 'class', 'style', 'linkStyle', 'click', 'direction', 'section', 'title', 'dateFormat', 'axisFormat'],
    constants: ['TB', 'TD', 'BT', 'RL', 'LR']
  },
  {
    id: 'glsl',
    name: 'GLSL',
    extensions: ['glsl', 'vert', 'frag', 'geom', 'comp', 'tesc', 'tese', 'vs', 'fs'],
    aliases: ['vert', 'frag'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['attribute', 'const', 'uniform', 'varying', 'buffer', 'shared', 'coherent', 'volatile', 'restrict', 'readonly', 'writeonly', 'layout', 'centroid', 'flat', 'smooth', 'noperspective', 'patch', 'sample', 'invariant', 'precise', 'break', 'continue', 'do', 'for', 'while', 'switch', 'case', 'default', 'if', 'else', 'subroutine', 'in', 'out', 'inout', 'discard', 'return', 'struct', 'precision', 'highp', 'mediump', 'lowp', '#version', '#define', '#undef', '#if', '#ifdef', '#ifndef', '#else', '#elif', '#endif', '#extension', '#pragma', '#line'],
    types: ['void', 'bool', 'int', 'uint', 'float', 'double', 'vec2', 'vec3', 'vec4', 'dvec2', 'dvec3', 'dvec4', 'bvec2', 'bvec3', 'bvec4', 'ivec2', 'ivec3', 'ivec4', 'uvec2', 'uvec3', 'uvec4', 'mat2', 'mat3', 'mat4', 'mat2x3', 'mat2x4', 'mat3x2', 'mat3x4', 'mat4x2', 'mat4x3', 'sampler1D', 'sampler2D', 'sampler3D', 'samplerCube', 'sampler2DShadow', 'isampler2D', 'usampler2D', 'image2D'],
    builtins: ['gl_Position', 'gl_FragCoord', 'gl_FragColor', 'gl_VertexID', 'gl_InstanceID', 'gl_GlobalInvocationID', 'texture', 'texture2D', 'mix', 'clamp', 'smoothstep', 'step', 'dot', 'cross', 'normalize', 'length', 'distance', 'reflect', 'refract', 'pow', 'sqrt', 'sin', 'cos', 'tan', 'abs', 'floor', 'ceil', 'fract', 'mod', 'min', 'max', 'dFdx', 'dFdy'],
    constants: ['true', 'false']
  },
  {
    id: 'wgsl',
    name: 'WGSL',
    extensions: ['wgsl'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['alias', 'break', 'case', 'const', 'const_assert', 'continue', 'continuing', 'default', 'diagnostic', 'discard', 'else', 'enable', 'fn', 'for', 'if', 'let', 'loop', 'override', 'requires', 'return', 'struct', 'switch', 'var', 'while', 'function', 'private', 'workgroup', 'uniform', 'storage', 'read', 'write', 'read_write'],
    types: ['bool', 'f16', 'f32', 'i32', 'u32', 'vec2', 'vec3', 'vec4', 'vec2f', 'vec3f', 'vec4f', 'vec2i', 'vec3i', 'vec4i', 'vec2u', 'vec3u', 'vec4u', 'mat2x2', 'mat3x3', 'mat4x4', 'mat4x4f', 'array', 'atomic', 'ptr', 'sampler', 'sampler_comparison', 'texture_1d', 'texture_2d', 'texture_2d_array', 'texture_3d', 'texture_cube', 'texture_storage_2d', 'texture_depth_2d'],
    builtins: ['@vertex', '@fragment', '@compute', '@workgroup_size', '@builtin', '@location', '@group', '@binding', '@align', '@size', '@interpolate', '@invariant', 'textureSample', 'textureLoad', 'textureStore', 'mix', 'clamp', 'smoothstep', 'dot', 'cross', 'normalize', 'length', 'distance', 'select', 'workgroupBarrier', 'storageBarrier'],
    constants: ['true', 'false']
  },
  {
    id: 'hlsl',
    name: 'HLSL',
    extensions: ['hlsl', 'hlsli', 'fx', 'fxh', 'psh'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['cbuffer', 'tbuffer', 'struct', 'register', 'packoffset', 'static', 'extern', 'uniform', 'volatile', 'const', 'row_major', 'column_major', 'in', 'out', 'inout', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'discard', 'groupshared', 'nointerpolation', 'linear', 'centroid', 'noperspective', 'sample', 'technique', 'technique10', 'technique11', 'pass', 'numthreads', 'branch', 'flatten', 'unroll', 'loop'],
    types: ['void', 'bool', 'int', 'uint', 'dword', 'half', 'float', 'double', 'min16float', 'float2', 'float3', 'float4', 'half2', 'half3', 'half4', 'int2', 'int3', 'int4', 'uint2', 'uint3', 'uint4', 'float2x2', 'float3x3', 'float4x4', 'matrix', 'vector', 'Texture1D', 'Texture2D', 'Texture3D', 'TextureCube', 'RWTexture2D', 'StructuredBuffer', 'RWStructuredBuffer', 'ByteAddressBuffer', 'SamplerState', 'SamplerComparisonState'],
    builtins: ['lerp', 'saturate', 'clamp', 'step', 'smoothstep', 'mul', 'dot', 'cross', 'normalize', 'length', 'distance', 'reflect', 'refract', 'ddx', 'ddy', 'abs', 'pow', 'sqrt', 'rsqrt', 'sin', 'cos', 'sincos', 'frac', 'floor', 'ceil', 'min', 'max', 'clip', 'AllMemoryBarrierWithGroupSync', 'GroupMemoryBarrierWithGroupSync'],
    constants: ['true', 'false']
  },
  {
    id: 'asm',
    name: 'Assembly',
    extensions: ['asm', 'nasm', 'masm', 's', 'S'],
    aliases: ['assembly', 'x86', 'arm', 'aarch64', 'nasm'],
    lineComment: ';',
    blockComment: ['/*', '*/'],
    caseInsensitive: true,
    keywords: ['section', 'segment', 'global', 'extern', 'public', 'proc', 'endp', 'macro', 'endm', 'equ', 'db', 'dw', 'dd', 'dq', 'dt', 'resb', 'resw', 'resd', 'resq', 'byte', 'word', 'dword', 'qword', 'ptr', 'offset', 'align', 'bits', 'org', 'times', '.text', '.data', '.bss', '.rodata', '.globl', '.global', '.align', '.asciz', '.ascii', '.byte', '.word', '.long', '.quad'],
    builtins: ['mov', 'movzx', 'movsx', 'lea', 'push', 'pop', 'add', 'sub', 'adc', 'sbb', 'inc', 'dec', 'mul', 'imul', 'div', 'idiv', 'and', 'or', 'xor', 'not', 'neg', 'shl', 'shr', 'sal', 'sar', 'rol', 'ror', 'cmp', 'test', 'jmp', 'je', 'jne', 'jz', 'jnz', 'jg', 'jge', 'jl', 'jle', 'ja', 'jae', 'jb', 'jbe', 'call', 'ret', 'retn', 'nop', 'int', 'syscall', 'sysret', 'xchg', 'cmovz', 'cmovnz', 'ldr', 'str', 'stp', 'ldp', 'adr', 'adrp', 'bl', 'blr', 'br', 'b', 'beq', 'bne', 'cbz', 'cbnz', 'svc'],
    types: ['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp', 'ax', 'bx', 'cx', 'dx', 'al', 'ah', 'bl', 'bh', 'cl', 'ch', 'dl', 'dh', 'rip', 'eip', 'xmm0', 'xmm1', 'xmm2', 'xmm3', 'ymm0', 'ymm1', 'x0', 'x1', 'x2', 'x3', 'x29', 'x30', 'w0', 'w1', 'sp', 'lr', 'pc']
  },
  {
    id: 'raku',
    name: 'Raku',
    extensions: ['raku', 'rakumod', 'rakutest', 'p6', 'pm6', 'pl6'],
    aliases: ['perl6'],
    lineComment: '#',
    keywords: ['my', 'our', 'has', 'state', 'constant', 'sub', 'method', 'submethod', 'multi', 'proto', 'only', 'class', 'role', 'grammar', 'module', 'package', 'token', 'rule', 'regex', 'if', 'elsif', 'else', 'unless', 'with', 'orwith', 'without', 'given', 'when', 'default', 'for', 'loop', 'while', 'until', 'repeat', 'return', 'last', 'next', 'redo', 'try', 'CATCH', 'CONTROL', 'use', 'need', 'import', 'require', 'unit', 'is', 'does', 'but', 'where', 'returns'],
    types: ['Int', 'Num', 'Rat', 'Str', 'Bool', 'Array', 'Hash', 'List', 'Seq', 'Map', 'Set', 'Bag', 'Pair', 'Range', 'Any', 'Mu', 'Cool', 'IO', 'Promise', 'Channel', 'Supply'],
    builtins: ['say', 'put', 'print', 'note', 'die', 'warn', 'grep', 'map', 'sort', 'reverse', 'elems', 'chars', 'lines', 'words', 'slurp', 'spurt', 'open'],
    constants: ['True', 'False', 'Nil', 'Inf', 'NaN']
  },
  {
    id: 'powerquery',
    name: 'Power Query / M',
    extensions: ['pq', 'pqm'],
    aliases: ['m', 'powerquery'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['and', 'as', 'each', 'else', 'error', 'if', 'in', 'is', 'let', 'meta', 'not', 'or', 'otherwise', 'section', 'shared', 'then', 'try', 'type'],
    types: ['any', 'anynonnull', 'binary', 'date', 'datetime', 'datetimezone', 'duration', 'function', 'list', 'logical', 'none', 'null', 'number', 'record', 'table', 'text', 'time'],
    builtins: ['Table', 'List', 'Record', 'Text', 'Number', 'Date', 'DateTime', 'Binary', 'Json', 'Xml', 'Csv', 'Excel', 'Web', 'Sql', 'File', 'Folder'],
    constants: ['true', 'false', 'null']
  },
  {
    id: 'dax',
    name: 'DAX',
    extensions: ['dax'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    caseInsensitive: true,
    keywords: ['DEFINE', 'EVALUATE', 'MEASURE', 'COLUMN', 'TABLE', 'VAR', 'RETURN', 'ORDER', 'BY', 'ASC', 'DESC', 'START', 'AT', 'IN', 'NOT', 'AND', 'OR'],
    builtins: ['CALCULATE', 'CALCULATETABLE', 'FILTER', 'ALL', 'ALLEXCEPT', 'ALLSELECTED', 'KEEPFILTERS', 'REMOVEFILTERS', 'VALUES', 'DISTINCT', 'SUM', 'SUMX', 'AVERAGE', 'AVERAGEX', 'COUNT', 'COUNTROWS', 'DISTINCTCOUNT', 'MIN', 'MAX', 'DIVIDE', 'IF', 'SWITCH', 'BLANK', 'ISBLANK', 'COALESCE', 'SELECTEDVALUE', 'HASONEVALUE', 'RELATED', 'RELATEDTABLE', 'USERELATIONSHIP', 'SUMMARIZE', 'SUMMARIZECOLUMNS', 'ADDCOLUMNS', 'SELECTCOLUMNS', 'TOPN', 'RANKX', 'TOTALYTD', 'SAMEPERIODLASTYEAR', 'DATEADD', 'DATESYTD', 'FORMAT'],
    constants: ['TRUE', 'FALSE', 'BLANK']
  },
  {
    id: 'astro',
    name: 'Astro',
    extensions: ['astro'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['import', 'export', 'from', 'as', 'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'for', 'of', 'in', 'interface', 'type', 'class', 'extends', 'new', 'try', 'catch'],
    types: ['Astro', 'Props', 'HTMLAttributes', 'CollectionEntry', 'string', 'number', 'boolean', 'Record', 'Promise', 'Array'],
    constants: ['true', 'false', 'null', 'undefined']
  },
  {
    id: 'svelte',
    name: 'Svelte',
    extensions: ['svelte'],
    lineComment: '//',
    blockComment: ['<!--', '-->'],
    keywords: ['script', 'style', 'import', 'export', 'from', 'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'each', 'await', 'then', 'catch', 'key', 'snippet', 'render', 'html', 'const', 'debug'],
    builtins: ['$state', '$derived', '$effect', '$props', '$bindable', '$inspect', 'onMount', 'onDestroy', 'tick', 'createEventDispatcher'],
    constants: ['true', 'false', 'null', 'undefined']
  },
  {
    id: 'handlebars',
    name: 'Handlebars / Mustache',
    extensions: ['hbs', 'handlebars', 'mustache'],
    aliases: ['hbs', 'mustache'],
    blockComment: ['{{!', '}}'],
    keywords: ['#if', '/if', '#unless', '/unless', '#each', '/each', '#with', '/with', 'else', 'lookup', 'log', 'this', '@index', '@key', '@first', '@last', '@root']
  },
  {
    id: 'cue',
    name: 'CUE',
    extensions: ['cue'],
    lineComment: '//',
    keywords: ['package', 'import', 'for', 'in', 'if', 'let'],
    types: ['bool', 'bytes', 'float', 'int', 'number', 'string', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'int8', 'int16', 'int32', 'int64', 'float32', 'float64', 'rune'],
    constants: ['true', 'false', 'null']
  },
  {
    id: 'kdl',
    name: 'KDL',
    extensions: ['kdl'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    constants: ['true', 'false', 'null', '#true', '#false', '#null', '#inf', '#-inf', '#nan']
  },
  {
    id: 'ron',
    name: 'RON (Rusty Object Notation)',
    extensions: ['ron'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['Some', 'None'],
    constants: ['true', 'false']
  },
  {
    id: 'gleam',
    name: 'Gleam',
    extensions: ['gleam'],
    lineComment: '//',
    keywords: ['pub', 'fn', 'let', 'const', 'type', 'opaque', 'import', 'as', 'case', 'if', 'todo', 'panic', 'assert', 'use', 'echo'],
    types: ['Int', 'Float', 'String', 'Bool', 'List', 'Result', 'Option', 'BitArray', 'Nil'],
    constants: ['True', 'False', 'Ok', 'Error', 'Some', 'None', 'Nil']
  },
  {
    id: 'odin',
    name: 'Odin',
    extensions: ['odin'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    keywords: ['package', 'import', 'foreign', 'proc', 'struct', 'union', 'enum', 'bit_set', 'map', 'dynamic', 'distinct', 'using', 'context', 'defer', 'if', 'else', 'when', 'for', 'in', 'not_in', 'switch', 'case', 'fallthrough', 'break', 'continue', 'return', 'or_else', 'or_return', 'or_break', 'or_continue', 'cast', 'transmute', 'auto_cast', 'where'],
    types: ['bool', 'b8', 'b16', 'b32', 'b64', 'int', 'i8', 'i16', 'i32', 'i64', 'i128', 'uint', 'u8', 'u16', 'u32', 'u64', 'u128', 'uintptr', 'f16', 'f32', 'f64', 'rune', 'string', 'cstring', 'rawptr', 'any', 'byte', 'typeid'],
    constants: ['true', 'false', 'nil']
  },
  {
    id: 'sln',
    name: 'Visual Studio Solution',
    extensions: ['sln'],
    lineComment: '#',
    keywords: ['Microsoft Visual Studio Solution File', 'Project', 'EndProject', 'ProjectSection', 'EndProjectSection', 'Global', 'EndGlobal', 'GlobalSection', 'EndGlobalSection'],
    constants: ['preSolution', 'postSolution', 'preProject', 'postProject']
  },
  {
    id: 'regex',
    name: 'Regular Expression',
    extensions: ['regex', 'regexp'],
    operators: '^$.*+?()[]{}|\\:-=!<>'
  }
]

const builtinDeclarativeCache = new Map<string, LanguageSupport>()

function getCompiledBuiltinDeclarative(spec: DeclarativeGrammar): LanguageSupport {
  let cached = builtinDeclarativeCache.get(spec.id)
  if (!cached) {
    cached = compileDeclarativeGrammar(spec)
    builtinDeclarativeCache.set(spec.id, cached)
  }
  return cached
}

function findBuiltinDeclarativeForPath(lowerBase: string, ext: string): ResolvedBuiltinLanguage | null {
  for (const spec of BUILTIN_DECLARATIVE_SPECS) {
    if (spec.filenames?.some((f) => f.toLowerCase() === lowerBase)) {
      return { id: spec.id, name: spec.name, support: getCompiledBuiltinDeclarative(spec) }
    }
  }
  if (ext) {
    for (const spec of BUILTIN_DECLARATIVE_SPECS) {
      if (spec.extensions.some((e) => e.toLowerCase() === ext)) {
        return { id: spec.id, name: spec.name, support: getCompiledBuiltinDeclarative(spec) }
      }
    }
  }
  return null
}

function findBuiltinDeclarativeByName(token: string): ResolvedBuiltinLanguage | null {
  for (const spec of BUILTIN_DECLARATIVE_SPECS) {
    if (
      spec.id === token ||
      spec.name.toLowerCase() === token ||
      spec.aliases?.some((a) => a.toLowerCase() === token) ||
      spec.extensions.some((e) => e.toLowerCase() === token) ||
      spec.filenames?.some((f) => f.toLowerCase() === token)
    ) {
      return { id: spec.id, name: spec.name, support: getCompiledBuiltinDeclarative(spec) }
    }
  }
  return null
}

// ── Built-in custom format lookup ────────────────────────────────────────────

export interface ResolvedBuiltinLanguage {
  id: string
  name: string
  support: LanguageSupport
}

const INI_EXACT_FILENAMES = new Set([
  '.editorconfig',
  '.gitconfig',
  '.gitmodules',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.pylintrc',
  '.flake8',
  '.coveragerc',
  '.my.cnf',
  'my.cnf',
  'php.ini',
  'desktop.ini',
  'autorun.inf',
  'boot.ini',
  'win.ini',
  'system.ini'
])

const INI_EXTENSIONS = new Set([
  'ini',
  'cfg',
  'conf',
  'inf',
  'reg',
  'cnf',
  'service',
  'socket',
  'timer',
  'target',
  'mount',
  'automount',
  'path',
  'slice',
  'desktop',
  'directory',
  'url',
  'theme'
])

const LOG_EXTENSIONS = new Set(['log', 'out', 'err', 'trace', 'syslog'])

export function findBuiltinLanguageForPath(path: string): ResolvedBuiltinLanguage | null {
  const base = basename(path)
  if (!base) return null
  const lower = base.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot > 0 ? lower.slice(dot + 1) : ''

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

  if (lower.endsWith('.tsv') || lower.endsWith('.tab')) {
    return { id: 'tsv', name: 'TSV', support: tsvSupport }
  }

  if (lower.endsWith('.bat') || lower.endsWith('.cmd') || lower.endsWith('.btm')) {
    return { id: 'bat', name: 'Batch', support: batchSupport }
  }

  if (lower.endsWith('.vbs') || lower.endsWith('.vbe')) {
    return { id: 'vbscript', name: 'VBScript', support: vbscriptSupport }
  }

  if (lower.endsWith('.ps1') || lower.endsWith('.psm1') || lower.endsWith('.psd1')) {
    return { id: 'powershell', name: 'PowerShell', support: powershellSupport }
  }

  if (LOG_EXTENSIONS.has(ext) || /\.log\.\d+$/i.test(lower)) {
    return { id: 'log', name: 'Log', support: logSupport }
  }

  if (ext === 'properties') {
    return { id: 'ini', name: 'Properties', support: propertiesSupport }
  }

  // Exact filename declarative grammars BEFORE generic `.cfg`/`.conf` INI fallback (e.g. `haproxy.cfg`, `httpd.conf`)
  const declExact = BUILTIN_DECLARATIVE_SPECS.find((s) =>
    s.filenames?.some((f) => f.toLowerCase() === lower)
  )
  if (declExact) {
    return {
      id: declExact.id,
      name: declExact.name,
      support: getCompiledBuiltinDeclarative(declExact)
    }
  }

  if (INI_EXACT_FILENAMES.has(lower) || INI_EXTENSIONS.has(ext)) {
    const label =
      ext === 'reg'
        ? 'Windows Registry'
        : ext === 'inf'
          ? 'INF'
          : lower === '.editorconfig'
            ? 'EditorConfig'
            : lower === '.gitconfig' || lower === '.gitmodules'
              ? 'Git Config'
              : 'INI'
    return { id: 'ini', name: label, support: iniSupport }
  }

  // Built-in declarative grammars for modern languages (Zig, Nim, Elixir, HCL, Nix, GraphQL, Protobuf, GLSL, WGSL, etc.)
  const decl = findBuiltinDeclarativeForPath(lower, ext)
  if (decl) return decl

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
  if (token === 'tsv' || token === 'tab') {
    return { id: 'tsv', name: 'TSV', support: tsvSupport }
  }
  if (token === 'dotenv' || token === 'env') {
    return { id: 'dotenv', name: 'Dotenv', support: dotenvSupport }
  }
  if (token === 'bat' || token === 'cmd' || token === 'batch' || token === 'dos' || token === 'btm') {
    return { id: 'bat', name: 'Batch', support: batchSupport }
  }
  if (token === 'vbs' || token === 'vbe' || token === 'vbscript') {
    return { id: 'vbscript', name: 'VBScript', support: vbscriptSupport }
  }
  if (token === 'ps1' || token === 'psm1' || token === 'psd1' || token === 'pwsh' || token === 'powershell') {
    return { id: 'powershell', name: 'PowerShell', support: powershellSupport }
  }
  if (token === 'log' || token === 'logs' || token === 'syslog' || token === 'out') {
    return { id: 'log', name: 'Log', support: logSupport }
  }
  if (
    token === 'ini' ||
    token === 'cfg' ||
    token === 'conf' ||
    token === 'inf' ||
    token === 'reg' ||
    token === 'editorconfig' ||
    token === 'systemd'
  ) {
    return { id: 'ini', name: 'INI', support: iniSupport }
  }
  if (token === 'properties') {
    return { id: 'ini', name: 'Properties', support: propertiesSupport }
  }
  const decl = findBuiltinDeclarativeByName(token)
  if (decl) return decl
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
  if (typeof window === 'undefined') return
  void getPacksBridge().then((packs) => {
    if (typeof packs?.onChanged === 'function') {
      packs.onChanged(() => {
        void refreshExtensionGrammars()
      })
    }
  })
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
      const packs = await getPacksBridge()
      const list = typeof packs?.readGrammars === 'function' ? await packs.readGrammars() : []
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

// ── Canonical LSP / VS Code Language ID detection (75+ Languages) ────────────

const EXT_TO_LANGUAGE_ID: Record<string, string> = {
  // JS / TS / Web
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  vue: 'vue',
  svelte: 'svelte',
  astro: 'astro',
  hbs: 'handlebars',
  handlebars: 'handlebars',
  mustache: 'handlebars',
  jinja: 'jinja',
  jinja2: 'jinja',
  j2: 'jinja',
  liquid: 'liquid',
  pug: 'pug',
  jade: 'pug',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  styl: 'stylus',
  stylus: 'stylus',
  // Data / Config / Markup
  json: 'json',
  jsonc: 'jsonc',
  json5: 'json5',
  jsonl: 'jsonl',
  ndjson: 'jsonl',
  geojson: 'json',
  avsc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  fsproj: 'xml',
  vbproj: 'xml',
  vcxproj: 'xml',
  vcproj: 'xml',
  wixproj: 'xml',
  shproj: 'xml',
  sqlproj: 'xml',
  props: 'xml',
  targets: 'xml',
  filters: 'xml',
  xaml: 'xml',
  axaml: 'xml',
  fxml: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  xslt: 'xml',
  rss: 'xml',
  atom: 'xml',
  kml: 'xml',
  gpx: 'xml',
  ps1xml: 'xml',
  cdxml: 'xml',
  psc1: 'xml',
  manifest: 'xml',
  appxmanifest: 'xml',
  resx: 'xml',
  nuspec: 'xml',
  wxs: 'xml',
  wxi: 'xml',
  pom: 'xml',
  jrxml: 'xml',
  ui: 'xml',
  qrc: 'xml',
  wsdl: 'xml',
  wadl: 'xml',
  rdf: 'xml',
  opml: 'xml',
  dae: 'xml',
  dtd: 'xml',
  xib: 'xml',
  storyboard: 'xml',
  entitlements: 'xml',
  tmlanguage: 'xml',
  iml: 'xml',
  sln: 'sln',
  csv: 'csv',
  tsv: 'tsv',
  tab: 'tsv',
  psv: 'psv',
  env: 'dotenv',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  cnf: 'ini',
  inf: 'ini',
  reg: 'ini',
  properties: 'ini',
  service: 'ini',
  socket: 'ini',
  timer: 'ini',
  target: 'ini',
  mount: 'ini',
  desktop: 'ini',
  log: 'log',
  out: 'log',
  err: 'log',
  trace: 'log',
  syslog: 'log',
  // Shell & Scripting
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  ksh: 'shellscript',
  fish: 'shellscript',
  ash: 'shellscript',
  dash: 'shellscript',
  bats: 'shellscript',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  bat: 'bat',
  cmd: 'bat',
  btm: 'bat',
  vbs: 'vbscript',
  vbe: 'vbscript',
  wsf: 'wsf',
  // Systems & Compiled Languages
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  pyx: 'python',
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
  inl: 'cpp',
  m: 'objective-c',
  mm: 'objective-cpp',
  cs: 'csharp',
  csx: 'csharp',
  fs: 'fsharp',
  fsi: 'fsharp',
  fsx: 'fsharp',
  vb: 'vb',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  sc: 'scala',
  groovy: 'groovy',
  gradle: 'groovy',
  swift: 'swift',
  dart: 'dart',
  zig: 'zig',
  zon: 'zig',
  nim: 'nim',
  nims: 'nim',
  nimble: 'nim',
  vsh: 'vlang',
  d: 'd',
  cr: 'crystal',
  // Dynamic / Functional / Scientific
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  php: 'php',
  phtml: 'php',
  pl: 'perl',
  pm: 'perl',
  t: 'perl',
  raku: 'raku',
  rakumod: 'raku',
  rakutest: 'raku',
  p6: 'raku',
  pm6: 'raku',
  lua: 'lua',
  luau: 'lua',
  r: 'r',
  rmd: 'r',
  jl: 'julia',
  ex: 'elixir',
  exs: 'elixir',
  heex: 'elixir',
  erl: 'erlang',
  hrl: 'erlang',
  hs: 'haskell',
  lhs: 'haskell',
  ml: 'ocaml',
  mli: 'ocaml',
  clj: 'clojure',
  cljs: 'clojure',
  cljc: 'clojure',
  edn: 'clojure',
  scm: 'scheme',
  ss: 'scheme',
  rkt: 'scheme',
  lisp: 'commonlisp',
  lsp: 'commonlisp',
  el: 'commonlisp',
  elm: 'elm',
  gleam: 'gleam',
  odin: 'odin',
  sol: 'solidity',
  move: 'move',
  // Query / Schema / RPC
  sql: 'sql',
  ddl: 'sql',
  dml: 'sql',
  pgsql: 'sql',
  psql: 'sql',
  mysql: 'sql',
  sqlite: 'sql',
  plsql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf',
  thrift: 'thrift',
  avdl: 'avro',
  prisma: 'prisma',
  // Build / Infra / DevOps
  mk: 'makefile',
  mak: 'makefile',
  cmake: 'cmake',
  ninja: 'ninja',
  meson: 'meson',
  bzl: 'starlark',
  star: 'starlark',
  bazel: 'starlark',
  just: 'just',
  dockerfile: 'dockerfile',
  nginx: 'nginx',
  htaccess: 'apache',
  haproxy: 'haproxy',
  caddy: 'caddy',
  caddyfile: 'caddy',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  nomad: 'hcl',
  nix: 'nix',
  cue: 'cue',
  kdl: 'kdl',
  ron: 'ron',
  // Diff / Docs / Diagrams
  diff: 'diff',
  patch: 'diff',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  mkd: 'markdown',
  tex: 'latex',
  latex: 'latex',
  sty: 'latex',
  cls: 'latex',
  ltx: 'latex',
  bib: 'bibtex',
  bst: 'bibtex',
  typ: 'typst',
  adoc: 'asciidoc',
  asciidoc: 'asciidoc',
  rst: 'rst',
  org: 'org',
  dot: 'dot',
  gv: 'dot',
  puml: 'plantuml',
  plantuml: 'plantuml',
  pu: 'plantuml',
  mmd: 'mermaid',
  mermaid: 'mermaid',
  // Shaders / Hardware / Low-level / Legacy
  glsl: 'glsl',
  vert: 'glsl',
  frag: 'glsl',
  geom: 'glsl',
  comp: 'glsl',
  tesc: 'glsl',
  tese: 'glsl',
  wgsl: 'wgsl',
  hlsl: 'hlsl',
  hlsli: 'hlsl',
  fx: 'hlsl',
  fxh: 'hlsl',
  wat: 'wat',
  wast: 'wat',
  asm: 'asm',
  nasm: 'asm',
  s: 'asm',
  v: 'verilog',
  sv: 'systemverilog',
  svh: 'systemverilog',
  vhd: 'vhdl',
  vhdl: 'vhdl',
  f: 'fortran',
  f77: 'fortran',
  f90: 'fortran',
  f95: 'fortran',
  f03: 'fortran',
  f08: 'fortran',
  cob: 'cobol',
  cbl: 'cobol',
  cpy: 'cobol',
  pas: 'pascal',
  pp: 'pascal',
  dpr: 'pascal',
  matlab: 'octave',
  pq: 'powerquery',
  pqm: 'powerquery',
  dax: 'dax',
  regex: 'regex',
  regexp: 'regex',
  tcl: 'tcl',
  groovy2: 'groovy'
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

/** Detects a canonical languageId from a `#!` shebang line when filename/extension is absent. */
export function detectLanguageFromShebang(firstLine?: string): string | null {
  if (!firstLine) return null
  const trimmed = firstLine.trim()
  if (!trimmed.startsWith('#!')) return null
  const body = trimmed.slice(2).trim()
  // Handle `#!/usr/bin/env [-S] <interp> ...` or `#!/bin/<interp>`
  const envMatch = /^(?:\/\S+\/)?env(?:\s+-[A-Za-z]+)*\s+([A-Za-z0-9_.+-]+)/.exec(body)
  const rawInterp = envMatch ? envMatch[1] : body.split(/\s+/)[0]?.split('/').pop() ?? ''
  const interp = rawInterp.toLowerCase().replace(/\d+(?:\.\d+)*$/, '')

  if (!interp) return null
  if (interp === 'sh' || interp === 'bash' || interp === 'zsh' || interp === 'dash' || interp === 'ash' || interp === 'ksh' || interp === 'fish') {
    return 'shellscript'
  }
  if (interp === 'pwsh' || interp === 'powershell') return 'powershell'
  if (interp === 'python' || interp === 'pypy' || interp === 'uv') return 'python'
  if (interp === 'node' || interp === 'nodejs' || interp === 'bun') return 'javascript'
  if (interp === 'deno' || interp === 'tsx' || interp === 'ts-node') return 'typescript'
  if (interp === 'ruby') return 'ruby'
  if (interp === 'perl') return 'perl'
  if (interp === 'raku' || interp === 'perl6') return 'raku'
  if (interp === 'php') return 'php'
  if (interp === 'lua' || interp === 'luajit') return 'lua'
  if (interp === 'rscript') return 'r'
  if (interp === 'julia') return 'julia'
  if (interp === 'elixir' || interp === 'escript') return 'elixir'
  if (interp === 'awk' || interp === 'gawk') return 'shellscript'
  if (interp === 'make' || interp === 'gmake') return 'makefile'
  if (interp === 'just') return 'just'
  if (interp === 'nix-shell' || interp === 'nix') return 'nix'
  return null
}

/** Returns the list of all canonical language IDs supported natively by Byndery. */
export function listSupportedLanguageIds(): string[] {
  const ids = new Set<string>(Object.values(EXT_TO_LANGUAGE_ID))
  for (const spec of BUILTIN_DECLARATIVE_SPECS) ids.add(spec.id)
  return [...ids].sort()
}

/** Maps a file path (and optional first line for shebangs) cleanly to its canonical `languageId`. */
export function detectLanguageId(path: string, firstLine?: string): string {
  const base = basename(path)
  if (!base) return detectLanguageFromShebang(firstLine) ?? 'plaintext'
  const lower = base.toLowerCase()

  // Special filenames first
  if (lower === 'makefile' || lower === 'gnumakefile' || lower === 'bsdmakefile') return 'makefile'
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.') || lower === 'containerfile' || lower.startsWith('containerfile.')) {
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
  if (lower === 'cargo.lock' || lower === 'pipfile' || lower === 'poetry.lock' || lower === 'pdm.lock') return 'toml'
  if (
    /^\.(bashrc|bash_profile|bash_aliases|bash_logout|zshrc|zshenv|zprofile|zlogin|zlogout|profile|shrc|kshrc|envrc)$/i.test(lower) ||
    lower === 'pkgbuild' ||
    lower === 'apkbuild'
  ) {
    return 'shellscript'
  }
  if (lower === 'jenkinsfile' || lower === 'build.gradle') return 'groovy'
  if (lower === 'gemfile' || lower === 'rakefile' || lower === 'vagrantfile' || lower === 'podfile' || lower === 'fastfile') return 'ruby'
  if (lower === 'build' || lower === 'build.bazel' || lower === 'workspace' || lower === 'workspace.bazel' || lower === 'module.bazel' || lower === 'tiltfile') {
    return 'starlark'
  }
  if (lower === 'meson.build' || lower === 'meson_options.txt' || lower === 'meson.options') return 'meson'
  if (lower === 'build.ninja') return 'ninja'
  if (lower === 'caddyfile') return 'caddy'
  if (lower === 'haproxy.cfg') return 'haproxy'
  if (lower === 'nginx.conf') return 'nginx'
  if (lower === '.htaccess' || lower === 'httpd.conf' || lower === 'apache2.conf') return 'apache'
  if (lower === 'v.mod') return 'vlang'
  if (INI_EXACT_FILENAMES.has(lower)) return 'ini'
  if (lower === 'justfile' || lower === '.justfile') {
    return findExtensionGrammarForPath(path)?.grammar.id ?? 'just'
  }
  if (lower === 'cmakelists.txt') return 'cmake'
  if (/\.log\.\d+$/i.test(lower)) return 'log'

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

  // Shebang detection for extensionless scripts
  const shebangLang = detectLanguageFromShebang(firstLine)
  if (shebangLang) return shebangLang

  return 'plaintext'
}
