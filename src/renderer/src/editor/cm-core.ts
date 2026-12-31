// Shared CodeMirror 6 core used by Source Code, Markdown WYSIWYG, and Diff Review modes.

import {
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type Range
} from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import {
  HighlightStyle,
  LanguageDescription,
  indentUnit,
  syntaxHighlighting,
  type LanguageSupport
} from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import { basename } from '../../../shared/paths'
import type { EditorSettings } from '../../../shared/settings'
import {
  detectLanguageFromShebang,
  ensureExtensionGrammarsLoaded,
  findBuiltinLanguageByName,
  findBuiltinLanguageForPath,
  findExtensionGrammarByName,
  findExtensionGrammarForPath
} from './languages'

const MAX_FLASH_LINES = 400

// ── Agent / external change flash ────────────────────────────────────────────

/** Pass 1-based line numbers to briefly highlight, or `[]` to clear. */
export const flashEffect = StateEffect.define<number[]>()

export const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    if (tr.docChanged) set = set.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(flashEffect)) continue
      if (e.value.length === 0) {
        set = Decoration.none
        continue
      }
      const doc = tr.state.doc
      const unique = new Set<number>()
      for (const raw of e.value) {
        const n = Math.max(1, Math.min(Math.floor(raw), doc.lines))
        unique.add(n)
        if (unique.size >= MAX_FLASH_LINES) break
      }
      const sorted = [...unique].sort((a, b) => a - b)
      const ranges: Range<Decoration>[] = sorted.map((n) =>
        Decoration.line({ class: 'cm-changed' }).range(doc.line(n).from)
      )
      set = Decoration.set(ranges, true)
    }
    return set
  },
  provide: (f) => EditorView.decorations.from(f)
})

const flashTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>()

/** Cancels any pending flash-clear timer associated with `view`. */
export function clearFlashTimer(view: EditorView): void {
  const existing = flashTimers.get(view)
  if (existing !== undefined) {
    globalThis.clearTimeout(existing)
    flashTimers.delete(view)
  }
}

/**
 * Highlights the given 1-based line numbers on `view` and clears the highlight
 * automatically after `durationMs`, tracking one timer per view to prevent
 * stuck glow decorations across tab switches or repeated reloads.
 */
export function triggerFlash(view: EditorView, lines: number[], durationMs = 2400): void {
  clearFlashTimer(view)
  const clamped = lines.slice(0, MAX_FLASH_LINES)
  if (clamped.length === 0) {
    safeDispatchFlash(view, [])
    return
  }
  safeDispatchFlash(view, clamped)
  if (durationMs > 0) {
    const id = globalThis.setTimeout(() => {
      flashTimers.delete(view)
      safeDispatchFlash(view, [])
    }, durationMs)
    flashTimers.set(view, id)
  }
}

function safeDispatchFlash(view: EditorView, lines: number[]): void {
  const destroyed = (view as unknown as { destroyed?: boolean }).destroyed
  if (destroyed) return
  try {
    view.dispatch({ effects: flashEffect.of(lines) })
  } catch {
    // View was destroyed between scheduling and firing.
  }
}

// ── Lazy language loading ────────────────────────────────────────────────────

let languageDataPromise: Promise<readonly LanguageDescription[]> | null = null

async function getLanguageDescriptions(): Promise<readonly LanguageDescription[]> {
  if (!languageDataPromise) {
    languageDataPromise = import('@codemirror/language-data').then((m) => m.languages)
  }
  return languageDataPromise
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  pyx: 'cython',
  rs: 'rust',
  go: 'go',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  php: 'php',
  phtml: 'php',
  pl: 'perl',
  pm: 'perl',
  lua: 'lua',
  luau: 'lua',
  r: 'r',
  jl: 'julia',
  erl: 'erlang',
  hrl: 'erlang',
  hs: 'haskell',
  lhs: 'haskell',
  ml: 'ocaml',
  mli: 'ocaml',
  fs: 'f#',
  fsi: 'f#',
  fsx: 'f#',
  vb: 'vb.net',
  clj: 'clojure',
  cljs: 'clojurescript',
  cljc: 'clojure',
  edn: 'edn',
  scm: 'scheme',
  ss: 'scheme',
  rkt: 'scheme',
  lisp: 'common lisp',
  lsp: 'common lisp',
  el: 'common lisp',
  elm: 'elm',
  d: 'd',
  cr: 'crystal',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ash: 'shell',
  dash: 'shell',
  ksh: 'shell',
  bats: 'shell',
  shellscript: 'shell',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  pwsh: 'powershell',
  bat: 'bat',
  cmd: 'bat',
  batch: 'bat',
  dos: 'bat',
  btm: 'bat',
  vbs: 'vbscript',
  vbe: 'vbscript',
  vbscript: 'vbscript',
  wsf: 'xml',
  ps1xml: 'xml',
  cdxml: 'xml',
  psc1: 'xml',
  yml: 'yaml',
  md: 'markdown',
  mdx: 'markdown',
  jsonc: 'json',
  json5: 'json',
  jsonl: 'json',
  ndjson: 'json',
  geojson: 'json',
  avsc: 'json',
  cs: 'c#',
  csx: 'c#',
  csharp: 'c#',
  'c#': 'c#',
  'c++': 'c++',
  cpp: 'c++',
  cc: 'c++',
  cxx: 'c++',
  hpp: 'c++',
  hh: 'c++',
  hxx: 'c++',
  inl: 'c++',
  h: 'c',
  m: 'objective-c',
  mm: 'objective-c++',
  'objective-c': 'objective-c',
  'objective-cpp': 'objective-c++',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  sc: 'scala',
  groovy: 'groovy',
  gradle: 'groovy',
  swift: 'swift',
  dart: 'dart',
  sql: 'sql',
  ddl: 'sql',
  dml: 'sql',
  pgsql: 'postgresql',
  psql: 'postgresql',
  mysql: 'mysql',
  sqlite: 'sqlite',
  mssql: 'ms sql',
  plsql: 'plsql',
  dockerfile: 'dockerfile',
  docker: 'dockerfile',
  cmake: 'cmake',
  nginx: 'nginx',
  diff: 'diff',
  patch: 'diff',
  tex: 'latex',
  latex: 'latex',
  sty: 'latex',
  cls: 'latex',
  ltx: 'latex',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  styl: 'stylus',
  stylus: 'stylus',
  vue: 'vue',
  jinja: 'jinja',
  jinja2: 'jinja',
  j2: 'jinja',
  liquid: 'liquid',
  pug: 'pug',
  jade: 'pug',
  toml: 'toml',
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
  xhtml: 'xml',
  kml: 'xml',
  gpx: 'xml',
  wat: 'webassembly',
  wast: 'webassembly',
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
  pas: 'pascal',
  pp: 'pascal',
  dpr: 'pascal',
  octave: 'octave',
  matlab: 'octave',
  tcl: 'tcl'
}

const SPECIAL_FILENAMES: Array<[RegExp, string]> = [
  [/^\.(bashrc|bash_profile|bash_aliases|bash_logout|zshrc|zshenv|zprofile|zlogin|zlogout|profile|shrc|kshrc|envrc)$/i, 'shell'],
  [/^(pkgbuild|apkbuild)$/i, 'shell'],
  [/^(cargo\.lock|pipfile|poetry\.lock|pdm\.lock)$/i, 'toml'],
  [/^(dockerfile(\..+)?|containerfile(\..+)?)$/i, 'dockerfile'],
  [/^(tsconfig|jsconfig)(\..+)?\.json$/i, 'json'],
  [/^(gemfile|rakefile|vagrantfile|podfile|fastfile)$/i, 'ruby'],
  [/^(jenkinsfile|build\.gradle)$/i, 'groovy'],
  [/^cmakelists\.txt$/i, 'cmake'],
  [/^nginx\.conf$/i, 'nginx']
]

/** Lazy language lookup by fenced-code info string or language name/alias. */
export async function loadLanguageByName(info: string): Promise<LanguageSupport | null> {
  const token = info.trim().split(/[\s,{]/)[0]?.toLowerCase() ?? ''
  if (!token || token === 'text' || token === 'plain' || token === 'plaintext' || token === 'txt') {
    return null
  }

  // 1. Built-in custom formats & curated declarative grammars
  const builtin = findBuiltinLanguageByName(token)
  if (builtin) return builtin.support

  // 2. Built-in @codemirror/language-data
  const languages = await getLanguageDescriptions()
  const canonical = LANGUAGE_ALIASES[token] ?? token
  const desc =
    LanguageDescription.matchLanguageName(languages, canonical, false) ??
    LanguageDescription.matchLanguageName(languages, token, true) ??
    LanguageDescription.matchFilename(languages, `file.${token}`)
  if (desc) {
    try {
      return await desc.load()
    } catch {
      // Fall through to extension grammars if built-in loader fails
    }
  }

  // 3. Installed extension declarative grammars
  await ensureExtensionGrammarsLoaded()
  const extMatch = findExtensionGrammarByName(token)
  return extMatch ? extMatch.support : null
}

/** Resolves both the display name and LanguageSupport for a file path (and optional shebang line). */
export async function resolveLanguageForPath(
  path: string,
  firstLine?: string
): Promise<{ name: string; support: LanguageSupport } | null> {
  const base = basename(path)
  if (!base) return null
  const lower = base.toLowerCase()

  // 1. Built-in curated StreamLanguage & declarative grammars (PowerShell, Batch, Log, INI/CFG/REG/INF, Makefile, Dotenv, Zig, HCL, Nix, Protobuf, GraphQL, etc.)
  const builtin = findBuiltinLanguageForPath(path)
  if (builtin) {
    return { name: builtin.name, support: builtin.support }
  }

  // 2. Built-in @codemirror/language-data — check SPECIAL_FILENAMES and explicit LANGUAGE_ALIASES BEFORE
  //    `LanguageDescription.matchFilename` so legacy modes (e.g. TTCN_CFG, Mathematica) cannot hijack common extensions!
  const languages = await getLanguageDescriptions()
  let desc: LanguageDescription | null = null

  for (const [pattern, langName] of SPECIAL_FILENAMES) {
    if (pattern.test(base)) {
      desc = LanguageDescription.matchLanguageName(languages, langName, true)
      break
    }
  }

  if (!desc) {
    const dot = lower.lastIndexOf('.')
    if (dot > 0) {
      const ext = lower.slice(dot + 1)
      const alias = LANGUAGE_ALIASES[ext]
      if (alias) {
        desc = LanguageDescription.matchLanguageName(languages, alias, false)
      }
    }
  }

  if (!desc) {
    desc = LanguageDescription.matchFilename(languages, base)
  }

  if (desc) {
    try {
      const support = await desc.load()
      const displayName =
        desc.name === 'JSON' && lower.endsWith('.jsonc')
          ? 'JSONC'
          : desc.name === 'JSON' && lower.endsWith('.json5')
            ? 'JSON5'
            : desc.name === 'JSON' && (lower.endsWith('.jsonl') || lower.endsWith('.ndjson'))
              ? 'JSONL'
              : desc.name === 'XML' && lower.endsWith('.wsf')
                ? 'WSF'
                : desc.name
      return { name: displayName, support }
    } catch {
      // Fall through to extension grammars if built-in loader fails
    }
  }

  // 3. Installed extension declarative grammars
  await ensureExtensionGrammarsLoaded()
  const extMatch = findExtensionGrammarForPath(path)
  if (extMatch) {
    return { name: extMatch.grammar.name, support: extMatch.support }
  }

  // 4. Shebang fallback for extensionless scripts (`#!/usr/bin/env python3`, `#!/bin/bash`, etc.)
  const shebangId = detectLanguageFromShebang(firstLine)
  if (shebangId) {
    const shebangBuiltin = findBuiltinLanguageByName(shebangId)
    if (shebangBuiltin) {
      return { name: shebangBuiltin.name, support: shebangBuiltin.support }
    }
    const alias = LANGUAGE_ALIASES[shebangId] ?? shebangId
    const sbDesc = LanguageDescription.matchLanguageName(languages, alias, true)
    if (sbDesc) {
      try {
        return { name: sbDesc.name, support: await sbDesc.load() }
      } catch {
        // ignore
      }
    }
  }

  return null
}

/** Lazy language lookup for a file path via built-in formats, `@codemirror/language-data`, and extensions. */
export async function loadLanguageForPath(path: string): Promise<LanguageSupport | null> {
  const res = await resolveLanguageForPath(path)
  return res ? res.support : null
}

// ── Syntax highlighting & base editor theme ──────────────────────────────────

const lightHighlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier],
    color: 'var(--syn-keyword, #147861)',
    fontWeight: '500'
  },
  {
    tag: [t.string, t.special(t.string), t.character],
    color: 'var(--syn-string, #945d0e)'
  },
  {
    tag: [t.regexp, t.escape],
    color: 'var(--syn-regexp, #b04628)'
  },
  {
    tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom],
    color: 'var(--syn-number, #b34f1e)'
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: 'var(--syn-comment, var(--text-3))',
    fontStyle: 'italic'
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName],
    color: 'var(--syn-function, #2457a4)'
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.tagName, t.standard(t.typeName)],
    color: 'var(--syn-type, #6d3fa0)'
  },
  {
    tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)],
    color: 'var(--syn-property, #2a6375)'
  },
  {
    tag: [t.variableName, t.definition(t.variableName)],
    color: 'var(--text)'
  },
  {
    tag: [t.self, t.special(t.variableName)],
    color: 'var(--syn-type, #6d3fa0)'
  },
  {
    tag: [t.operator, t.punctuation, t.separator, t.bracket],
    color: 'var(--syn-operator, var(--text-2))'
  },
  {
    tag: [t.meta, t.processingInstruction, t.annotation, t.contentSeparator],
    color: 'var(--text-3)'
  },
  { tag: t.inserted, color: 'var(--diff-add-text, #166c49)' },
  { tag: t.deleted, color: 'var(--diff-del-text, #b6322b)' },
  { tag: t.changed, color: 'var(--warn, #9a6209)' },
  { tag: t.invalid, color: 'var(--danger, #c0443a)', textDecoration: 'underline wavy' },
  { tag: t.heading, fontWeight: '650', color: 'var(--text)' },
  { tag: t.strong, fontWeight: '650' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: 'var(--accent-text, var(--accent))' },
  { tag: t.url, color: 'var(--text-3)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)' },
  { tag: t.quote, color: 'var(--text-2)' }
])

const darkHighlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier],
    color: 'var(--syn-keyword, #5cd6b0)',
    fontWeight: '500'
  },
  {
    tag: [t.string, t.special(t.string), t.character],
    color: 'var(--syn-string, #e4be78)'
  },
  {
    tag: [t.regexp, t.escape],
    color: 'var(--syn-regexp, #f09579)'
  },
  {
    tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom],
    color: 'var(--syn-number, #eb9f6e)'
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: 'var(--syn-comment, var(--text-3))',
    fontStyle: 'italic'
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName],
    color: 'var(--syn-function, #82b7f5)'
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.tagName, t.standard(t.typeName)],
    color: 'var(--syn-type, #caa8f5)'
  },
  {
    tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)],
    color: 'var(--syn-property, #93c8d4)'
  },
  {
    tag: [t.variableName, t.definition(t.variableName)],
    color: 'var(--text)'
  },
  {
    tag: [t.self, t.special(t.variableName)],
    color: 'var(--syn-type, #caa8f5)'
  },
  {
    tag: [t.operator, t.punctuation, t.separator, t.bracket],
    color: 'var(--syn-operator, var(--text-2))'
  },
  {
    tag: [t.meta, t.processingInstruction, t.annotation, t.contentSeparator],
    color: 'var(--text-3)'
  },
  { tag: t.inserted, color: 'var(--diff-add-text, #6be3a8)' },
  { tag: t.deleted, color: 'var(--diff-del-text, #f2867e)' },
  { tag: t.changed, color: 'var(--warn, #e3b354)' },
  { tag: t.invalid, color: 'var(--danger, #ee746a)', textDecoration: 'underline wavy' },
  { tag: t.heading, fontWeight: '650', color: 'var(--text)' },
  { tag: t.strong, fontWeight: '650' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: 'var(--accent-text, var(--accent))' },
  { tag: t.url, color: 'var(--text-3)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)' },
  { tag: t.quote, color: 'var(--text-2)' }
])

/**
 * Shared CodeMirror 6 theme, syntax highlighting, and indentation extensions
 * honoring both dark/light mode and user `EditorSettings`.
 */
export function baseThemeExtensions(dark: boolean, settings: EditorSettings): Extension[] {
  const tabSize = Math.max(1, Math.min(16, Math.round(settings.tabSize || 4)))
  const fontSize = Math.max(8, Math.min(36, Math.round(settings.fontSize || 13)))
  const fontFamily = settings.fontFamily?.trim() || 'var(--font-mono)'

  const editorTheme = EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--bg-pane)',
        color: 'var(--text)',
        fontSize: `var(--editor-code-size, var(--code-size, ${fontSize}px))`
      },
      '&.cm-focused': {
        outline: 'none'
      },
      '.cm-scroller': {
        fontFamily,
        lineHeight: '1.58'
      },
      '.cm-content': {
        caretColor: 'var(--accent)'
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--accent)',
        borderLeftWidth: '2px'
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
        backgroundColor: 'var(--selection)'
      },
      '.cm-activeLine': {
        backgroundColor: dark ? 'rgba(255, 255, 255, 0.035)' : 'rgba(36, 30, 22, 0.038)'
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg-pane)',
        color: 'var(--text-3)',
        borderRight: 'none'
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'transparent',
        color: 'var(--text)'
      },
      '.cm-selectionMatch': {
        backgroundColor: 'var(--accent-soft, var(--accent-weak, rgba(43, 182, 139, 0.16)))'
      },
      '.cm-searchMatch': {
        backgroundColor: dark ? 'rgba(235, 182, 66, 0.24)' : 'rgba(217, 155, 32, 0.24)',
        borderRadius: '2px'
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: dark ? 'rgba(235, 182, 66, 0.48)' : 'rgba(217, 155, 32, 0.48)',
        outline: dark ? '1px solid rgba(245, 200, 96, 0.7)' : '1px solid rgba(180, 118, 12, 0.65)'
      },
      '.cm-matchingBracket': {
        backgroundColor: 'var(--accent-soft, var(--accent-weak, rgba(43, 182, 139, 0.16)))',
        outline: '1px solid var(--accent)',
        outlineOffset: '-1px',
        borderRadius: '2px'
      },
      '.cm-panels': {
        backgroundColor: 'var(--bg-chrome)',
        color: 'var(--text)',
        borderColor: 'var(--line)'
      },
      '.cm-tooltip': {
        backgroundColor: 'var(--bg-raised)',
        color: 'var(--text)'
      },
      '.cm-tooltip:not(.cm-tooltip-hover)': {
        border: '1px solid var(--line)',
        boxShadow: 'var(--shadow)',
        borderRadius: 'var(--radius)'
      }
    },
    { dark }
  )

  return [
    editorTheme,
    syntaxHighlighting(dark ? darkHighlight : lightHighlight),
    EditorState.tabSize.of(tabSize),
    indentUnit.of(' '.repeat(tabSize))
  ]
}

// ── Minimal splice diff & line delta stats ───────────────────────────────────

export interface MinimalSplice {
  from: number
  to: number
  insert: string
}

/** Computes the minimal prefix/suffix splice transforming `oldText` into `nextText`. */
export function computeMinimalSplice(oldText: string, nextText: string): MinimalSplice | null {
  if (oldText === nextText) return null
  const minLen = Math.min(oldText.length, nextText.length)
  let a = 0
  while (a < minLen && oldText.charCodeAt(a) === nextText.charCodeAt(a)) a++
  let b = 0
  const maxSuffix = minLen - a
  while (
    b < maxSuffix &&
    oldText.charCodeAt(oldText.length - 1 - b) === nextText.charCodeAt(nextText.length - 1 - b)
  ) {
    b++
  }
  return {
    from: a,
    to: oldText.length - b,
    insert: nextText.slice(a, nextText.length - b)
  }
}

/**
 * Computes minimal diff between current document and `nextText`, dispatches a single
 * surgical change preserving cursor and undo history, optionally flashes changed lines
 * (capped at 400 lines), and returns `{ added, removed, firstLine }`.
 */
export function applyMinimalDiff(
  view: EditorView,
  nextText: string,
  flash = false
): { added: number; removed: number; firstLine: number } {
  const oldDoc = view.state.doc
  const oldText = oldDoc.toString()
  const splice = computeMinimalSplice(oldText, nextText)
  if (!splice) return { added: 0, removed: 0, firstLine: 1 }

  const oldStartLine = oldDoc.lineAt(Math.min(splice.from, oldDoc.length)).number
  const oldEndLine = oldDoc.lineAt(Math.min(splice.to, oldDoc.length)).number
  const oldBlockLines = oldDoc
    .sliceString(oldDoc.line(oldStartLine).from, oldDoc.line(oldEndLine).to)
    .split('\n')

  view.dispatch({
    changes: splice,
    annotations: Transaction.userEvent.of('external.reload')
  })

  const newDoc = view.state.doc
  const newTo = splice.from + splice.insert.length
  const newStartLine = newDoc.lineAt(Math.min(splice.from, newDoc.length)).number
  const newEndLine = newDoc.lineAt(Math.min(newTo, newDoc.length)).number
  const newBlockLines = newDoc
    .sliceString(newDoc.line(newStartLine).from, newDoc.line(newEndLine).to)
    .split('\n')

  // Trim identical leading/trailing full lines so inserted/deleted lines count accurately.
  let lead = 0
  const minLines = Math.min(oldBlockLines.length, newBlockLines.length)
  while (lead < minLines && oldBlockLines[lead] === newBlockLines[lead]) lead++
  let trail = 0
  const maxTrail = minLines - lead
  while (
    trail < maxTrail &&
    oldBlockLines[oldBlockLines.length - 1 - trail] === newBlockLines[newBlockLines.length - 1 - trail]
  ) {
    trail++
  }

  const removed = Math.max(0, oldBlockLines.length - lead - trail)
  const added = Math.max(0, newBlockLines.length - lead - trail)
  const firstLine = Math.max(1, Math.min(newStartLine + lead, newDoc.lines))

  if (flash) {
    const flashEnd = Math.min(
      Math.max(firstLine, newEndLine - trail),
      newDoc.lines,
      firstLine + MAX_FLASH_LINES - 1
    )
    const lines: number[] = []
    for (let n = firstLine; n <= flashEnd; n++) lines.push(n)
    triggerFlash(view, lines)
  }

  return { added, removed, firstLine }
}

/** Applies a minimal diff directly to a stashed (unmounted) `EditorState`. */
export function applyMinimalDiffToState(state: EditorState, nextText: string): EditorState {
  const splice = computeMinimalSplice(state.doc.toString(), nextText)
  if (!splice) return state
  return state.update({
    changes: splice,
    effects: flashEffect.of([]),
    annotations: Transaction.userEvent.of('external.reload')
  }).state
}
