// Expanded All-Language Semantic Linting Engine + Quick-Fix `Diagnostic.actions`
// + Unnecessary (`.cm-lint-unnecessary`) & Deprecated (`.cm-lint-deprecated`) Decorations.
//
// Composes cleanly with `lint.ts` (`runStandardLint`) and active Extension LSP diagnostics.

import { forEachDiagnostic, type Action, type Diagnostic } from '@codemirror/lint'
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import {
  MAX_DEEP_ANALYZE_CHARS,
  analyzeDocumentScope,
  findClosestMatch,
  normalizeLangId,
  splitDelimitedRow,
  splitTopLevelCommas,
  type IntelligenceBridge,
  type ScopeAnalysis,
  type SymbolBinding
} from './scope-analyzer.ts'
import { runScriptLint } from './script-lint.ts'

export interface SemanticDiagnostic extends Diagnostic {
  ruleId?: string
  unnecessary?: boolean
  deprecated?: boolean
}

function clampSpan(state: EditorState, from: number, to: number): { from: number; to: number } {
  const len = state.doc.length
  const s = Math.max(0, Math.min(from, len))
  let e = Math.max(s, Math.min(to, len))
  if (e === s && len > 0) {
    if (s < len) e = s + 1
    else return { from: Math.max(0, s - 1), to: s }
  }
  return { from: s, to: e }
}

function makeSemanticDiag(
  state: EditorState,
  opts: {
    from: number
    to: number
    severity: Diagnostic['severity']
    message: string
    source?: string
    ruleId: string
    unnecessary?: boolean
    deprecated?: boolean
    actions?: readonly Action[]
  }
): SemanticDiagnostic {
  const r = clampSpan(state, opts.from, opts.to)
  const markClass = opts.deprecated
    ? 'cm-lint-deprecated'
    : opts.unnecessary
      ? 'cm-lint-unnecessary'
      : undefined
  return {
    from: r.from,
    to: r.to,
    severity: opts.severity,
    message: opts.message,
    source: opts.source ?? `byndery · ${opts.ruleId}`,
    ruleId: opts.ruleId,
    ...(opts.unnecessary ? { unnecessary: true } : {}),
    ...(opts.deprecated ? { deprecated: true } : {}),
    ...(markClass ? { markClass } : {}),
    ...(opts.actions && opts.actions.length > 0 ? { actions: opts.actions } : {})
  }
}

function fullLineRemovalRange(state: EditorState, stmtFrom: number, stmtTo: number): { from: number; to: number } {
  const doc = state.doc
  const startLine = doc.lineAt(Math.max(0, Math.min(stmtFrom, doc.length)))
  const endLine = doc.lineAt(Math.max(0, Math.min(stmtTo, doc.length)))
  const beforeOnStart = doc.sliceString(startLine.from, stmtFrom).trim()
  const afterOnEnd = doc.sliceString(stmtTo, endLine.to).trim()
  if (!beforeOnStart && !afterOnEnd) {
    const removeFrom = startLine.from
    const removeTo = endLine.to < doc.length ? endLine.to + 1 : startLine.from > 0 ? startLine.from - 1 : endLine.to
    if (removeTo >= removeFrom) {
      return { from: removeFrom, to: Math.min(doc.length, endLine.to + 1) }
    }
  }
  return { from: stmtFrom, to: stmtTo }
}

// ── 1. Git Merge Conflict Markers with 3 1-Click Quick Fix Actions ───────────

export function lintMergeConflictsWithFixes(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const maxLines = Math.min(doc.lines, 50_000)

  interface OpenConflict {
    startLine: number
    baseLine: number | null
    sepLine: number | null
  }

  let open: OpenConflict | null = null

  for (let ln = 1; ln <= maxLines; ln++) {
    const line = doc.line(ln)
    const text = line.text
    if (text.length < 7) continue
    const c0 = text.charCodeAt(0)

    if (c0 === 60 && /^<{7}(?:\s|$)/.test(text)) {
      if (open) {
        // Previous conflict had no closing marker
        const prevStart = doc.line(open.startLine)
        out.push(
          makeSemanticDiag(state, {
            from: prevStart.from,
            to: prevStart.to,
            severity: 'error',
            source: 'git',
            ruleId: 'merge-conflict',
            message: 'Unresolved merge conflict start marker (<<<<<<<)'
          })
        )
      }
      open = { startLine: ln, baseLine: null, sepLine: null }
    } else if (c0 === 124 && open && /^\|{7}(?:\s|$)/.test(text)) {
      open.baseLine = ln
    } else if (c0 === 61 && open && /^={7}\s*$/.test(text)) {
      open.sepLine = ln
    } else if (c0 === 62 && /^>{7}(?:\s|$)/.test(text)) {
      if (open && open.sepLine !== null) {
        const startLineObj = doc.line(open.startLine)
        const currentEndLine = (open.baseLine ?? open.sepLine) - 1
        const sepLineObj = doc.line(open.sepLine)
        const endLineObj = line

        const blockFrom = startLineObj.from
        const blockTo = Math.min(doc.length, endLineObj.to + (endLineObj.number < doc.lines ? 1 : 0))
        const hasTrailingNl = blockTo > endLineObj.to

        const sliceLines = (fromLn: number, toLn: number): string => {
          if (toLn < fromLn) return ''
          const raw = doc.sliceString(doc.line(fromLn).from, doc.line(toLn).to)
          return hasTrailingNl ? `${raw}\n` : raw
        }

        const currentText = sliceLines(open.startLine + 1, currentEndLine)
        const incomingText = sliceLines(open.sepLine + 1, ln - 1)
        const bothText =
          currentText && incomingText
            ? hasTrailingNl
              ? `${currentText}${incomingText}`
              : `${currentText}\n${incomingText}`
            : currentText + incomingText

        const actions: Action[] = [
          {
            name: 'Accept Current Change',
            apply(view) {
              view.dispatch({ changes: { from: blockFrom, to: Math.min(view.state.doc.length, blockTo), insert: currentText } })
            }
          },
          {
            name: 'Accept Incoming Change',
            apply(view) {
              view.dispatch({ changes: { from: blockFrom, to: Math.min(view.state.doc.length, blockTo), insert: incomingText } })
            }
          },
          {
            name: 'Accept Both Changes',
            apply(view) {
              view.dispatch({ changes: { from: blockFrom, to: Math.min(view.state.doc.length, blockTo), insert: bothText } })
            }
          }
        ]

        out.push(
          makeSemanticDiag(state, {
            from: startLineObj.from,
            to: startLineObj.to,
            severity: 'error',
            source: 'git',
            ruleId: 'merge-conflict',
            message: 'Unresolved merge conflict start marker (<<<<<<<)',
            actions
          }),
          makeSemanticDiag(state, {
            from: sepLineObj.from,
            to: sepLineObj.to,
            severity: 'error',
            source: 'git',
            ruleId: 'merge-conflict',
            message: 'Unresolved merge conflict separator (=======)',
            actions
          }),
          makeSemanticDiag(state, {
            from: endLineObj.from,
            to: endLineObj.to,
            severity: 'error',
            source: 'git',
            ruleId: 'merge-conflict',
            message: 'Unresolved merge conflict end marker (>>>>>>>)',
            actions
          })
        )
        open = null
      } else {
        out.push(
          makeSemanticDiag(state, {
            from: line.from,
            to: line.to,
            severity: 'error',
            source: 'git',
            ruleId: 'merge-conflict',
            message: 'Unresolved merge conflict end marker (>>>>>>>)'
          })
        )
        open = null
      }
    }
    if (out.length >= 60) break
  }

  if (open) {
    const startLineObj = doc.line(open.startLine)
    out.push(
      makeSemanticDiag(state, {
        from: startLineObj.from,
        to: startLineObj.to,
        severity: 'error',
        source: 'git',
        ruleId: 'merge-conflict',
        message: 'Unresolved merge conflict start marker (<<<<<<<)'
      })
    )
  }
}

// ── 2. Universal Security & Hygiene (Trojan-Source Bidi Unicode & Secrets) ───

const BIDI_CHAR_RE = /[\u202A-\u202E\u2066-\u2069]/g

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, label: 'GitHub personal access token' },
  { re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/g, label: 'API secret key' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: 'AWS access key ID' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PRIVATE )?PRIVATE KEY-----/g, label: 'Private key block' }
]

function lintSecurityAndTextHygiene(state: EditorState, text: string, out: Diagnostic[]): void {
  const scanLen = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, scanLen)

  BIDI_CHAR_RE.lastIndex = 0
  let bm: RegExpExecArray | null
  while ((bm = BIDI_CHAR_RE.exec(slice)) !== null) {
    const code = bm[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
    out.push(
      makeSemanticDiag(state, {
        from: bm.index,
        to: bm.index + 1,
        severity: 'error',
        ruleId: 'trojan-source',
        message: `Bidirectional Unicode control character U+${code} (Trojan Source security risk)`,
        actions: [
          {
            name: 'Strip bidirectional Unicode character',
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: '' } })
            }
          }
        ]
      })
    )
    if (out.length >= 100) return
  }

  for (const pat of SECRET_PATTERNS) {
    pat.re.lastIndex = 0
    let sm: RegExpExecArray | null
    while ((sm = pat.re.exec(slice)) !== null) {
      out.push(
        makeSemanticDiag(state, {
          from: sm.index,
          to: sm.index + sm[0].length,
          severity: 'warning',
          ruleId: 'hardcoded-secret',
          message: `Possible hardcoded secret or private key (${pat.label})`
        })
      )
      if (out.length >= 100) return
    }
  }
}

// ── 3. Scope-Based Diagnostics (Unused Vars/Params/Imports, @deprecated, Duplicates) ─

const CODE_SCOPE_LANGS = new Set([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
  'python',
  'rust',
  'go'
])

function removeSingleImportSpecifierRange(
  state: EditorState,
  b: SymbolBinding
): { from: number; to: number } {
  const stmtText = state.doc.sliceString(b.statementFrom, b.statementTo)
  // Check if there are multiple named specifiers inside `{ a, b }`
  const braceOpen = stmtText.indexOf('{')
  const braceClose = stmtText.lastIndexOf('}')
  if (braceOpen >= 0 && braceClose > braceOpen) {
    const inside = stmtText.slice(braceOpen + 1, braceClose)
    const parts = inside.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 1) {
      // Remove just this specifier + adjacent comma
      const relDecl = b.declFrom - b.statementFrom
      let segStart = braceOpen + 1
      let segEnd = braceClose
      for (let i = relDecl; i > braceOpen; i--) {
        if (stmtText[i] === ',') {
          segStart = i + 1
          break
        }
      }
      for (let i = relDecl; i < braceClose; i++) {
        if (stmtText[i] === ',') {
          segEnd = i + 1
          return { from: b.statementFrom + segStart, to: b.statementFrom + segEnd }
        }
      }
      // Last specifier: also remove preceding comma
      let commaBefore = segStart - 1
      while (commaBefore > braceOpen && /\s/.test(stmtText[commaBefore])) commaBefore--
      if (stmtText[commaBefore] === ',') {
        return { from: b.statementFrom + commaBefore, to: b.statementFrom + segEnd }
      }
    }
  }
  return fullLineRemovalRange(state, b.statementFrom, b.statementTo)
}

function lintScopeBindings(
  state: EditorState,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const isCodeLang = CODE_SCOPE_LANGS.has(analysis.langId)

  // Track duplicate lexical declarations in the same scope
  const seenInScope = new Map<string, SymbolBinding>()

  for (const b of analysis.bindings) {
    // 3a. `@deprecated` references
    if (b.deprecated) {
      const reason = typeof b.deprecated === 'string' ? `: ${b.deprecated}` : ''
      for (const ref of b.references) {
        out.push(
          makeSemanticDiag(state, {
            from: ref.from,
            to: ref.to,
            severity: 'hint',
            ruleId: 'deprecated',
            deprecated: true,
            message: `'${b.name}' is deprecated${reason}`
          })
        )
      }
    }

    // 3b. Duplicate declarations in same scope
    if (
      b.kind === 'variable' ||
      b.kind === 'constant' ||
      b.kind === 'import' ||
      b.kind === 'html-id'
    ) {
      // Rust allows intentional `let x = ...; let x = ...;` shadowing; custom XML uses parent-scoped sibling identity checks in `lintXmlDocument`
      const allowShadow =
        (analysis.langId === 'rust' && (b.kind === 'variable' || b.kind === 'constant')) ||
        (analysis.langId === 'xml' && b.kind === 'html-id')
      if (!allowShadow) {
        const dupKey = `${b.scopeId}::${b.kind === 'html-id' ? 'html-id' : 'val'}::${b.name}`
        const prev = seenInScope.get(dupKey)
        if (prev) {
          const isHtmlId = b.kind === 'html-id'
          out.push(
            makeSemanticDiag(state, {
              from: b.declFrom,
              to: b.declTo,
              severity: 'warning',
              ruleId: isHtmlId ? 'duplicate-id' : 'duplicate-decl',
              message: isHtmlId
                ? `Duplicate id="${b.name}" in document (already defined on line ${prev.line})`
                : `Duplicate declaration '${b.name}' in the same scope (line ${prev.line})`,
              actions: [
                {
                  name: 'Remove duplicate',
                  apply(view) {
                    if (isHtmlId) {
                      const line = view.state.doc.lineAt(Math.min(b.declFrom, view.state.doc.length))
                      const attrRe = new RegExp(`\\s*\\bid\\s*=\\s*(["'])${b.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`)
                      const m = attrRe.exec(line.text)
                      if (m) {
                        view.dispatch({
                          changes: { from: line.from + m.index, to: line.from + m.index + m[0].length, insert: '' }
                        })
                        return
                      }
                    }
                    const rem = fullLineRemovalRange(view.state, b.statementFrom, b.statementTo)
                    view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
                  }
                }
              ]
            })
          )
        } else {
          seenInScope.set(dupKey, b)
        }
      }
    }

    // 3c. Unused imports, unused local variables, and unused parameters
    if (!isCodeLang) continue
    if (b.exported || b.isAmbient || b.name.startsWith('_')) continue

    if (b.kind === 'import') {
      if (b.references.length === 0) {
        // Skip classic `React` import in JSX/TSX files
        if (
          b.name === 'React' &&
          (analysis.langId === 'javascriptreact' || analysis.langId === 'typescriptreact')
        ) {
          continue
        }
        out.push(
          makeSemanticDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: 'hint',
            ruleId: 'unused-import',
            unnecessary: true,
            message: `'${b.name}' is imported but never used`,
            actions: [
              {
                name: 'Remove unused declaration',
                apply(view) {
                  const rem = removeSingleImportSpecifierRange(view.state, b)
                  view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
                }
              }
            ]
          })
        )
      }
      continue
    }

    if (b.kind === 'parameter') {
      if (b.name === 'self' || b.name === 'cls' || b.name === 'this') continue
      const hasRead = b.references.some((r) => r.kind !== 'write')
      if (!hasRead) {
        out.push(
          makeSemanticDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: 'hint',
            ruleId: 'unused-param',
            unnecessary: true,
            message: `Parameter '${b.name}' is declared but never read`,
            actions: [
              {
                name: "Prefix with '_'",
                apply(view, from) {
                  view.dispatch({ changes: { from, to: from, insert: '_' } })
                }
              }
            ]
          })
        )
      }
      continue
    }

    if (b.kind === 'variable' || b.kind === 'constant') {
      // Only flag module-level variables in Python if not UPPER_CASE or `__dunder__`; in JS/TS/Rust/Go unexported locals & module vars are checked
      if (analysis.langId === 'python' && b.scopeId === 0) continue
      const hasRead = b.references.some((r) => r.kind === 'read' || r.kind === 'call' || r.kind === 'type')
      if (!hasRead) {
        out.push(
          makeSemanticDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: b.scopeId > 0 ? 'warning' : 'hint',
            ruleId: 'unused-var',
            unnecessary: true,
            message: `'${b.name}' is declared but its value is never read`,
            actions: [
              {
                name: "Prefix with '_'",
                apply(view, from) {
                  view.dispatch({ changes: { from, to: from, insert: '_' } })
                }
              },
              {
                name: 'Remove unused declaration',
                apply(view) {
                  const rem = fullLineRemovalRange(view.state, b.statementFrom, b.statementTo)
                  view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
                }
              }
            ]
          })
        )
      }
    }
  }
}

// ── 4. Control-Flow & Common Bug Rules ───────────────────────────────────────

const VALID_TYPEOF_LITERALS = [
  'undefined',
  'object',
  'boolean',
  'number',
  'bigint',
  'string',
  'symbol',
  'function'
] as const

const CONTROL_FLOW_LANGS = new Set([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
  'rust',
  'go',
  'c',
  'cpp',
  'java',
  'csharp',
  'kotlin',
  'swift',
  'scala',
  'dart',
  'zig',
  'groovy',
  'solidity',
  'vlang',
  'odin',
  'gleam',
  'glsl',
  'wgsl',
  'hlsl',
  'php',
  'python'
])

function isMasked(analysis: ScopeAnalysis, pos: number): boolean {
  const intervals = analysis.trivia.maskedIntervals
  let lo = 0
  let hi = intervals.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [s, e] = intervals[mid]
    if (pos < s) hi = mid - 1
    else if (pos >= e) lo = mid + 1
    else return true
  }
  return false
}

function lintControlFlowAndBugs(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const langId = analysis.langId
  if (!CONTROL_FLOW_LANGS.has(langId)) return
  const doc = state.doc
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)
  const isJsTs =
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'

  // 4a. Leftover `debugger` statement
  if (isJsTs) {
    const dbgRe = /(?:^|[;\n{}])\s*(debugger\s*;?)/g
    let dm: RegExpExecArray | null
    while ((dm = dbgRe.exec(slice)) !== null) {
      const dFrom = dm.index + dm[0].indexOf(dm[1])
      if (isMasked(analysis, dFrom)) continue
      const dTo = dFrom + dm[1].length
      out.push(
        makeSemanticDiag(state, {
          from: dFrom,
          to: dTo,
          severity: 'warning',
          ruleId: 'no-debugger',
          message: 'Unexpected leftover debugger statement',
          actions: [
            {
              name: 'Remove debugger',
              apply(view) {
                const rem = fullLineRemovalRange(view.state, dFrom, dTo)
                view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
              }
            }
          ]
        })
      )
    }
  }

  // 4b. `NaN` equality comparison (`x === NaN`, `x == NaN`, `x !== NaN`, `NaN === x`)
  if (isJsTs) {
    const nanRe =
      /\b(?:([A-Za-z_$][\w$.]*)\s*(===|!==|==|!=)\s*NaN|NaN\s*(===|!==|==|!=)\s*([A-Za-z_$][\w$.]*))\b/g
    let nm: RegExpExecArray | null
    while ((nm = nanRe.exec(slice)) !== null) {
      if (isMasked(analysis, nm.index)) continue
      const expr = nm[1] || nm[4]
      const op = nm[2] || nm[3]
      const isNeg = op.startsWith('!')
      const replacement = `${isNeg ? '!' : ''}Number.isNaN(${expr})`
      out.push(
        makeSemanticDiag(state, {
          from: nm.index,
          to: nm.index + nm[0].length,
          severity: 'error',
          ruleId: 'use-isnan',
          message: `Comparisons with NaN always evaluate to ${isNeg ? 'true' : 'false'}; use ${replacement}`,
          actions: [
            {
              name: `Use ${replacement}`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: replacement } })
              }
            }
          ]
        })
      )
    }

    // 4c. Invalid `typeof` string literal (`typeof x === 'nulll'`)
    const typeofRe = /\btypeof\s+[A-Za-z_$][\w$.()]*\s*(?:===|!==|==|!=)\s*(["'])([^"'\n]+)\1/g
    let tm: RegExpExecArray | null
    while ((tm = typeofRe.exec(slice)) !== null) {
      if (isMasked(analysis, tm.index)) continue
      const quote = tm[1]
      const lit = tm[2]
      if ((VALID_TYPEOF_LITERALS as readonly string[]).includes(lit)) continue
      const litFrom = tm.index + tm[0].lastIndexOf(quote + lit + quote)
      const litTo = litFrom + lit.length + 2
      const closest =
        lit.toLowerCase().startsWith('null')
          ? 'object'
          : findClosestMatch(lit, VALID_TYPEOF_LITERALS, 6) ?? 'object'
      out.push(
        makeSemanticDiag(state, {
          from: litFrom,
          to: litTo,
          severity: 'warning',
          ruleId: 'valid-typeof',
          message: `Invalid typeof comparison value '${lit}'`,
          actions: [
            {
              name: `Change to '${closest}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: `${quote}${closest}${quote}` } })
              }
            }
          ]
        })
      )
    }

    // 4d. Duplicate object literal keys `{ a: 1, a: 2 }`
    for (const [openBrace, closeBrace] of analysis.trivia.bracePairs) {
      if (openBrace >= len || text[openBrace] !== '{' || closeBrace - openBrace > 6000) continue
      // Check if `{` is an object literal (preceded by `=`, `:`, `(`, `[`, `,`, `return`)
      let p = openBrace - 1
      while (p >= 0 && /\s/.test(text[p])) p--
      const prevCh = p >= 0 ? text[p] : ''
      const beforeWord = text.slice(Math.max(0, p - 6), p + 1)
      const isObjLit =
        prevCh === '=' ||
        prevCh === '(' ||
        prevCh === '[' ||
        prevCh === ',' ||
        (prevCh === ':' && !/\)\s*:$/.test(text.slice(Math.max(0, p - 20), p + 1))) ||
        /\breturn$/.test(beforeWord)
      if (!isObjLit) continue

      // Ensure LHS isn't destructuring `const { a, b } = ...`
      let after = closeBrace + 1
      while (after < len && /\s/.test(text[after])) after++
      if (text[after] === '=') continue

      const inner = text.slice(openBrace + 1, closeBrace)
      const seenKeys = new Set<string>()
      let searchOffset = 0
      for (const prop of splitTopLevelCommas(inner)) {
        const relStart = inner.indexOf(prop, searchOffset)
        if (relStart >= 0) searchOffset = relStart + prop.length
        const km = /^(?:(["'])([^"']+)\1|([A-Za-z_$][\w$]*))\s*:/.exec(prop.trim())
        if (!km) continue
        const keyName = km[2] ?? km[3]
        if (seenKeys.has(keyName)) {
          const propAbsFrom = openBrace + 1 + Math.max(0, relStart)
          const keyAbsFrom = propAbsFrom + prop.indexOf(km[0])
          out.push(
            makeSemanticDiag(state, {
              from: keyAbsFrom,
              to: keyAbsFrom + (km[1] ? keyName.length + 2 : keyName.length),
              severity: 'warning',
              ruleId: 'duplicate-key',
              message: `Duplicate object literal key '${keyName}'`,
              actions: [
                {
                  name: 'Remove duplicate',
                  apply(view) {
                    const line = view.state.doc.lineAt(Math.min(keyAbsFrom, view.state.doc.length))
                    if (line.from > openBrace && line.to <= closeBrace) {
                      view.dispatch({
                        changes: { from: line.from, to: Math.min(view.state.doc.length, line.to + 1), insert: '' }
                      })
                    } else {
                      view.dispatch({
                        changes: { from: propAbsFrom, to: Math.min(closeBrace, propAbsFrom + prop.length + 1), insert: '' }
                      })
                    }
                  }
                }
              ]
            })
          )
        } else {
          seenKeys.add(keyName)
        }
      }
    }
  }

  // 4e. Self-comparison `x === x`, `x !== x`, `x == x`, `x != x`
  const selfCmpRe = /\b([A-Za-z_$][\w$]*)\s*(===|!==|==|!=)\s*\1\b/g
  let scm: RegExpExecArray | null
  while ((scm = selfCmpRe.exec(slice)) !== null) {
    if (isMasked(analysis, scm.index)) continue
    if (scm[1] === 'NaN') continue // Handled by use-isnan
    const prevCh = scm.index > 0 ? slice[scm.index - 1] : ''
    const nextCh = slice[scm.index + scm[0].length] ?? ''
    if (prevCh === '.' || nextCh === '.') continue
    out.push(
      makeSemanticDiag(state, {
        from: scm.index,
        to: scm.index + scm[0].length,
        severity: 'warning',
        ruleId: 'self-compare',
        message: `Comparing '${scm[1]}' to itself is nearly always a bug`
      })
    )
  }

  // 4f. Assignment inside `if (...)` / `while (...)` without double parens
  if (langId !== 'python' && langId !== 'rust' && langId !== 'go') {
    const condRe = /\b(if|while)\s*\(/g
    let cm: RegExpExecArray | null
    while ((cm = condRe.exec(slice)) !== null) {
      if (isMasked(analysis, cm.index)) continue
      const openParen = cm.index + cm[0].length - 1
      const closeParen = analysis.trivia.bracePairs.get(openParen)
      if (closeParen === undefined || closeParen - openParen > 240) continue
      const condBody = slice.slice(openParen + 1, closeParen).trim()
      // Intentional double parens `if ((x = y))` is skipped!
      if (condBody.startsWith('(') && condBody.endsWith(')')) continue

      const assignInCond = /^([A-Za-z_$][\w$.]*)\s*(=)\s*(?!=)(.+)$/.exec(condBody)
      if (assignInCond && !assignInCond[2].startsWith('==')) {
        const eqRel = slice.slice(openParen + 1, closeParen).indexOf('=')
        const eqAbs = openParen + 1 + eqRel
        const cmpOp = isJsTs ? '===' : '=='
        out.push(
          makeSemanticDiag(state, {
            from: openParen + 1,
            to: closeParen,
            severity: 'warning',
            ruleId: 'cond-assign',
            message: `Assignment inside '${cm[1]}' condition; did you mean '${cmpOp}'?`,
            actions: [
              {
                name: `Use '${cmpOp}' comparison`,
                apply(view) {
                  view.dispatch({ changes: { from: eqAbs, to: eqAbs + 1, insert: cmpOp } })
                }
              },
              {
                name: 'Wrap in parentheses',
                apply(view) {
                  view.dispatch({
                    changes: [
                      { from: openParen + 1, to: openParen + 1, insert: '(' },
                      { from: closeParen, to: closeParen, insert: ')' }
                    ]
                  })
                }
              }
            ]
          })
        )
      }
    }
  }

  // 4g. Empty `catch` block without comment (`catch (e) {}` or `catch {}`)
  if (langId !== 'python' && langId !== 'rust' && langId !== 'go') {
    const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g
    let ecm: RegExpExecArray | null
    while ((ecm = emptyCatchRe.exec(slice)) !== null) {
      if (isMasked(analysis, ecm.index)) continue
      const braceOpen = ecm.index + ecm[0].length - 1
      const braceClose = analysis.trivia.bracePairs.get(braceOpen)
      if (braceClose === undefined) continue
      const bodyRaw = slice.slice(braceOpen + 1, braceClose)
      if (bodyRaw.trim().length === 0) {
        out.push(
          makeSemanticDiag(state, {
            from: ecm.index,
            to: braceClose + 1,
            severity: 'hint',
            ruleId: 'empty-catch',
            message: 'Empty catch block without comment swallows errors silently',
            actions: [
              {
                name: 'Add ignore comment',
                apply(view) {
                  view.dispatch({
                    changes: { from: braceOpen + 1, to: braceClose, insert: ' /* ignore */ ' }
                  })
                }
              }
            ]
          })
        )
      }
    }
  }

  // 4h. Unreachable statements immediately after `return` / `throw` / `break` / `continue` / `raise`
  if (langId === 'python') {
    for (let ln = 1; ln < doc.lines; ln++) {
      const cur = doc.line(ln)
      if (cur.from >= len) break
      const curTrim = cur.text.trim()
      if (!/^(?:return|raise|break|continue)\b/.test(curTrim)) continue
      if (curTrim.endsWith('\\') || curTrim.endsWith(',') || curTrim.endsWith('(') || curTrim.endsWith('[')) continue
      const curIndent = cur.text.length - cur.text.trimStart().length

      // Find next non-empty, non-comment line
      let nextLn = ln + 1
      while (nextLn <= doc.lines) {
        const cand = doc.line(nextLn).text.trim()
        if (cand && !cand.startsWith('#')) break
        nextLn++
      }
      if (nextLn > doc.lines) break
      const nextLineObj = doc.line(nextLn)
      const nextIndent = nextLineObj.text.length - nextLineObj.text.trimStart().length
      if (nextIndent === curIndent) {
        let blockEnd = nextLineObj.to
        for (let k = nextLn + 1; k <= doc.lines; k++) {
          const kl = doc.line(k)
          const kt = kl.text.trim()
          if (!kt || kt.startsWith('#')) continue
          if (kl.text.length - kl.text.trimStart().length < curIndent) break
          blockEnd = kl.to
        }
        out.push(
          makeSemanticDiag(state, {
            from: nextLineObj.from + nextIndent,
            to: blockEnd,
            severity: 'warning',
            ruleId: 'unreachable-code',
            unnecessary: true,
            message: 'Unreachable code after control-flow exit',
            actions: [
              {
                name: 'Remove unreachable code',
                apply(view) {
                  view.dispatch({
                    changes: {
                      from: nextLineObj.from,
                      to: Math.min(view.state.doc.length, blockEnd + 1),
                      insert: ''
                    }
                  })
                }
              }
            ]
          })
        )
        ln = doc.lineAt(blockEnd).number
      }
    }
  } else {
    // Brace-scoped languages: scan lines ending a single-line or semicolon-terminated `return` / `throw` / `break` / `continue`
    for (let ln = 1; ln < doc.lines; ln++) {
      const cur = doc.line(ln)
      if (cur.from >= len) break
      if (isMasked(analysis, cur.from + (cur.text.length - cur.text.trimStart().length))) continue
      const curNoComment = cur.text.replace(/\/\/.*$/, '').trim()
      if (!/^(?:return|throw|break|continue|panic!\s*\()(?:\s|;|$)/.test(curNoComment)) continue

      // Must be a complete single-line exit statement (either ends with `;`, or bare `return`/`break`/`continue`, or balanced parens/braces without trailing binary operator)
      const endsWithOp = /[+\-*/%&|^,?({\[:=]$/.test(curNoComment)
      if (endsWithOp) continue

      let nextLn = ln + 1
      while (nextLn <= doc.lines) {
        const nt = doc.line(nextLn).text.trim()
        if (nt && !nt.startsWith('//') && !nt.startsWith('/*') && !nt.startsWith('*')) break
        nextLn++
      }
      if (nextLn > doc.lines) break
      const nextLineObj = doc.line(nextLn)
      const nextTrim = nextLineObj.text.trim()

      // Stop if next line closes the block `}`, is a `case`/`default:` label, `#endif`, or a hoisted `function` declaration
      if (
        nextTrim.startsWith('}') ||
        /^case\b/.test(nextTrim) ||
        /^default\s*:/.test(nextTrim) ||
        nextTrim.startsWith('#') ||
        (isJsTs && /^(?:async\s+)?function\b/.test(nextTrim))
      ) {
        continue
      }

      // Ensure both lines belong to the exact same enclosing lexical block!
      const curIndent = cur.text.length - cur.text.trimStart().length
      const nextIndent = nextLineObj.text.length - nextLineObj.text.trimStart().length
      if (nextIndent !== curIndent) continue

      const unreachFrom = nextLineObj.from + nextIndent
      const unreachTo = nextLineObj.to
      out.push(
        makeSemanticDiag(state, {
          from: unreachFrom,
          to: unreachTo,
          severity: 'warning',
          ruleId: 'unreachable-code',
          unnecessary: true,
          message: 'Unreachable code detected',
          actions: [
            {
              name: 'Remove unreachable code',
              apply(view) {
                const rem = fullLineRemovalRange(view.state, unreachFrom, unreachTo)
                view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
              }
            }
          ]
        })
      )
    }
  }
}

// ── 5. Language-Specific Expanded Checks (Markdown, CSS, HTML/SVG, CSV/TSV) ──

function lintMarkdownSemantic(
  state: EditorState,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const doc = state.doc
  const slugs = [...analysis.headingsBySlug.keys()]
  let firstH1: SymbolBinding | null = null

  for (const b of analysis.bindings) {
    if (b.kind === 'heading' && b.typeAnnotation === 'H1 Heading') {
      if (firstH1) {
        out.push(
          makeSemanticDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: 'info',
            ruleId: 'md-duplicate-h1',
            message: `Multiple top-level H1 headings in document (first H1 on line ${firstH1.line})`
          })
        )
      } else {
        firstH1 = b
      }
    }
  }

  let inFence: string | null = null
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()
    const fence = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fence) {
      const ch = fence[1][0]
      if (!inFence) inFence = ch
      else if (inFence === ch) inFence = null
      continue
    }
    if (inFence) continue

    // Empty links `[label]()` & broken `#heading-slug` links
    const linkRe = /!?\[([^\]]*)\]\(([^)]*)\)/g
    let lm: RegExpExecArray | null
    while ((lm = linkRe.exec(text)) !== null) {
      const rawTarget = lm[2].trim().split(/\s+/)[0] ?? ''
      const parenOffset = lm[0].indexOf('](') + 2
      const targetFrom = lineObj.from + lm.index + parenOffset

      if (!rawTarget) {
        out.push(
          makeSemanticDiag(state, {
            from: lineObj.from + lm.index,
            to: lineObj.from + lm.index + lm[0].length,
            severity: 'warning',
            ruleId: 'md-empty-link',
            message: 'Empty Markdown link target'
          })
        )
        continue
      }

      if (rawTarget.startsWith('#') && rawTarget.length > 1) {
        const wantedSlug = decodeURIComponent(rawTarget.slice(1)).toLowerCase()
        if (!analysis.headingsBySlug.has(wantedSlug)) {
          const closest = findClosestMatch(wantedSlug, slugs, 5)
          const actions: Action[] = closest
            ? [
                {
                  name: `Change to '#${closest}'`,
                  apply(view, from, to) {
                    view.dispatch({ changes: { from, to, insert: `#${closest}` } })
                  }
                }
              ]
            : []
          out.push(
            makeSemanticDiag(state, {
              from: targetFrom,
              to: targetFrom + rawTarget.length,
              severity: 'warning',
              ruleId: 'md-broken-anchor',
              message: closest
                ? `Heading anchor '#${wantedSlug}' not found in document (did you mean '#${closest}'?)`
                : `Heading anchor '#${wantedSlug}' not found in document`,
              actions
            })
          )
        }
      }
    }

    // Undefined `[^footnote]` references
    const fnRefRe = /\[\^([^\]]+)\](?!:)/g
    let fm: RegExpExecArray | null
    while ((fm = fnRefRe.exec(text)) !== null) {
      if (fm.index > 0 && text[fm.index - 1] === '\\') continue
      const fnId = fm[1].toLowerCase()
      if (!analysis.footnotesByName.has(fnId)) {
        out.push(
          makeSemanticDiag(state, {
            from: lineObj.from + fm.index,
            to: lineObj.from + fm.index + fm[0].length,
            severity: 'warning',
            ruleId: 'md-undefined-footnote',
            message: `Undefined footnote reference '[^${fm[1]}]'`
          })
        )
      }
    }
  }
}

/** Optional async pass for broken relative Markdown links using `bridge.symbols.resolveImport`. */
export async function lintMarkdownBrokenFileLinksAsync(
  state: EditorState,
  path: string,
  root: string,
  bridge?: IntelligenceBridge
): Promise<Diagnostic[]> {
  if (!path || !root || path.startsWith('untitled:') || !bridge?.symbols?.resolveImport) {
    return []
  }
  const analysis = analyzeDocumentScope(state, 'markdown', path)
  const out: Diagnostic[] = []
  let checked = 0

  for (const link of analysis.links) {
    if (link.kind !== 'markdown-link') continue
    const raw = link.target.split('#')[0].split('?')[0].trim()
    if (
      !raw ||
      /^(?:https?:|mailto:|tel:|data:|attachment:|file:)/i.test(raw)
    ) {
      continue
    }
    if (checked >= 25) break
    checked++
    try {
      const resolved = await bridge.symbols.resolveImport(root, path, raw)
      if (!resolved) {
        out.push(
          makeSemanticDiag(state, {
            from: link.from,
            to: link.to,
            severity: 'warning',
            ruleId: 'md-broken-file-link',
            message: `Relative link target '${raw}' could not be found`
          })
        )
      }
    } catch {
      // Ignore individual IPC lookup failures
    }
  }
  return out
}

const VALID_CSS_UNITS = [
  'px', 'em', 'rem', 'vh', 'vw', 'vmin', 'vmax', 'svh', 'svw', 'dvh', 'dvw', 'lvh', 'lvw',
  'ch', 'ex', 'cap', 'ic', 'lh', 'rlh', 'cm', 'mm', 'in', 'pt', 'pc', 'q',
  'deg', 'rad', 'grad', 'turn', 's', 'ms', 'hz', 'khz', 'dpi', 'dpcm', 'dppx', 'x', 'fr',
  'cqw', 'cqh', 'cqi', 'cqb', 'cqmin', 'cqmax'
] as const

const VALID_CSS_UNIT_SET = new Set<string>(VALID_CSS_UNITS)

function lintCssSemantic(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)
  const definedVars = [...analysis.cssVarsByName.keys()]

  // 5a. Duplicate CSS properties inside the same rule block `{ ... }`
  for (const [openBrace, closeBrace] of analysis.trivia.bracePairs) {
    if (openBrace >= len || text[openBrace] !== '{') continue
    const seenProps = new Map<string, number>()

    // Walk direct statements at top level of this `{ ... }` block
    let i = openBrace + 1
    let stmtStart = i
    let parenDepth = 0
    while (i <= closeBrace) {
      if (isMasked(analysis, i) && i < closeBrace) {
        i++
        continue
      }
      const ch = text[i]
      if (ch === '{' && i < closeBrace) {
        // Skip nested rule block!
        const nestedClose = analysis.trivia.bracePairs.get(i)
        i = nestedClose !== undefined ? nestedClose + 1 : i + 1
        stmtStart = i
        continue
      }
      if (ch === '(') parenDepth++
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if ((ch === ';' || i === closeBrace) && parenDepth === 0) {
        const rawStmt = text.slice(stmtStart, i)
        const cleanStmt = rawStmt.replace(/\/\*[\s\S]*?\*\//g, '').trim()
        const colonIdx = cleanStmt.indexOf(':')
        if (colonIdx > 0 && !cleanStmt.startsWith('@')) {
          const propName = cleanStmt.slice(0, colonIdx).trim().toLowerCase()
          if (/^(?:--)?[a-z][a-z0-9-]*$/.test(propName)) {
            if (seenProps.has(propName)) {
              const relProp = rawStmt.toLowerCase().indexOf(propName)
              const propFrom = stmtStart + Math.max(0, relProp)
              const removeEnd = ch === ';' ? i + 1 : i
              out.push(
                makeSemanticDiag(state, {
                  from: propFrom,
                  to: propFrom + propName.length,
                  severity: 'warning',
                  ruleId: 'duplicate-css-prop',
                  message: `Duplicate CSS property '${propName}' in the same rule`,
                  actions: [
                    {
                      name: 'Remove duplicate',
                      apply(view) {
                        const rem = fullLineRemovalRange(view.state, propFrom, removeEnd)
                        view.dispatch({ changes: { from: rem.from, to: rem.to, insert: '' } })
                      }
                    }
                  ]
                })
              )
            } else {
              seenProps.set(propName, stmtStart)
            }
          }
        }
        stmtStart = i + 1
      }
      i++
    }
  }

  // 5b. Undefined `var(--custom-prop)` when file defines custom properties (and no fallback given)
  if (definedVars.length > 0) {
    const varUseRe = /\bvar\(\s*(--[A-Za-z0-9_-]+)\s*(\)|,)/g
    let vm: RegExpExecArray | null
    while ((vm = varUseRe.exec(slice)) !== null) {
      if (isMasked(analysis, vm.index)) continue
      const varName = vm[1]
      const hasFallback = vm[2] === ','
      if (!hasFallback && !analysis.cssVarsByName.has(varName)) {
        const varFrom = vm.index + vm[0].indexOf(varName)
        const closest = findClosestMatch(varName, definedVars, 4)
        const actions: Action[] = closest
          ? [
              {
                name: `Change to '${closest}'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: closest } })
                }
              }
            ]
          : []
        out.push(
          makeSemanticDiag(state, {
            from: varFrom,
            to: varFrom + varName.length,
            severity: 'info',
            ruleId: 'css-undefined-var',
            message: closest
              ? `'${varName}' is not defined in this stylesheet (did you mean '${closest}'?)`
              : `'${varName}' is not defined in this stylesheet`,
            actions
          })
        )
      }
    }
  }

  // 5c. Invalid hex colors & unknown CSS unit typos inside property values (`: ... ;`)
  const declValRe = /:\s*([^;{}]+)(?=[;{}])/g
  let dm: RegExpExecArray | null
  while ((dm = declValRe.exec(slice)) !== null) {
    const valBase = dm.index + dm[0].indexOf(dm[1])
    if (isMasked(analysis, valBase)) continue
    const valStr = dm[1]

    // Invalid hex color in value (e.g. `#12`, `#12345`, `#12345g`)
    const hexRe = /#([0-9A-Za-z]+)/g
    let hm: RegExpExecArray | null
    while ((hm = hexRe.exec(valStr)) !== null) {
      const digits = hm[1]
      const validHex =
        /^[0-9a-fA-F]+$/.test(digits) &&
        (digits.length === 3 || digits.length === 4 || digits.length === 6 || digits.length === 8)
      if (!validHex) {
        const hFrom = valBase + hm.index
        if (isMasked(analysis, hFrom)) continue
        out.push(
          makeSemanticDiag(state, {
            from: hFrom,
            to: hFrom + hm[0].length,
            severity: 'error',
            ruleId: 'css-invalid-hex',
            message: `Invalid CSS hex color '${hm[0]}' (expected 3, 4, 6, or 8 hex digits)`
          })
        )
      }
    }

    // Unknown unit typos (`12pxx`, `2rems`, `100vww`)
    const unitRe = /(?<![A-Za-z0-9_#-])(-?(?:\d+|\d*\.\d+))([A-Za-z]+)\b/g
    let um: RegExpExecArray | null
    while ((um = unitRe.exec(valStr)) !== null) {
      const numPart = um[1]
      const unitPart = um[2].toLowerCase()
      // Skip `2n` in `:nth-child(2n)` or hex scientific notation `1e5`
      if (unitPart === 'n' || /^e\d*$/.test(unitPart)) continue
      if (VALID_CSS_UNIT_SET.has(unitPart)) continue
      const uFrom = valBase + um.index
      if (isMasked(analysis, uFrom)) continue
      const closestUnit = findClosestMatch(unitPart, VALID_CSS_UNITS, 2)
      const actions: Action[] = closestUnit
        ? [
            {
              name: `Change to '${numPart}${closestUnit}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: `${numPart}${closestUnit}` } })
              }
            }
          ]
        : []
      out.push(
        makeSemanticDiag(state, {
          from: uFrom,
          to: uFrom + um[0].length,
          severity: 'warning',
          ruleId: 'css-unknown-unit',
          message: closestUnit
            ? `Unknown CSS unit '${um[2]}' (did you mean '${closestUnit}'?)`
            : `Unknown CSS unit '${um[2]}'`,
          actions
        })
      )
    }
  }
}

function lintHtmlAndSvgSemantic(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)

  // HTML `<img ...>` without `alt` attribute
  if (analysis.langId === 'html') {
    const imgRe = /<img\b([^>]*?)(\/?)>/gi
    let im: RegExpExecArray | null
    while ((im = imgRe.exec(slice)) !== null) {
      if (isMasked(analysis, im.index)) continue
      const attrs = im[1]
      if (!/\balt\s*=/i.test(attrs)) {
        const insertOffset = im.index + 4 + attrs.length
        out.push(
          makeSemanticDiag(state, {
            from: im.index,
            to: im.index + im[0].length,
            severity: 'warning',
            ruleId: 'html-img-alt',
            message: '<img> element is missing an alt attribute for accessibility',
            actions: [
              {
                name: 'Add alt=""',
                apply(view) {
                  view.dispatch({
                    changes: { from: insertOffset, to: insertOffset, insert: ' alt=""' }
                  })
                }
              }
            ]
          })
        )
      }
    }
  }

  // SVG / HTML broken internal `url(#id)` & `href="#id"` references in SVG documents
  const isSvgDoc = analysis.langId === 'svg' || /<svg\b/i.test(slice.slice(0, 1200))
  if (isSvgDoc) {
    const definedIds = [...analysis.htmlIdsByName.keys()]
    for (const link of analysis.links) {
      if (link.kind !== 'url-ref' || !link.target.startsWith('#')) continue
      const targetId = link.target.slice(1)
      if (!targetId || analysis.htmlIdsByName.has(targetId)) continue
      const closest = findClosestMatch(targetId, definedIds, 4)
      const actions: Action[] = closest
        ? [
            {
              name: `Change to '#${closest}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: `#${closest}` } })
              }
            }
          ]
        : []
      out.push(
        makeSemanticDiag(state, {
          from: link.from,
          to: link.to,
          severity: 'warning',
          ruleId: 'svg-missing-id',
          message: closest
            ? `Referenced SVG element '#${targetId}' does not exist (did you mean '#${closest}'?)`
            : `Referenced SVG element '#${targetId}' does not exist in document`,
          actions
        })
      )
    }
  }
}

function lintDelimitedSemantic(
  state: EditorState,
  delimiter: ',' | '\t' | '|' | ';',
  out: Diagnostic[]
): void {
  const doc = state.doc
  const maxLines = Math.min(doc.lines, 10_000)
  for (let ln = 1; ln <= maxLines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    if (!text.trim()) continue
    const cells = splitDelimitedRow(text, delimiter)
    for (const cell of cells) {
      const rawSlice = text.slice(cell.startCol, cell.endCol)
      if (!rawSlice.startsWith('"') && rawSlice.includes('"')) {
        const qPos = rawSlice.indexOf('"')
        out.push(
          makeSemanticDiag(state, {
            from: lineObj.from + cell.startCol + qPos,
            to: lineObj.from + cell.startCol + qPos + 1,
            severity: 'warning',
            ruleId: 'csv-unescaped-quote',
            message: `Unescaped quote inside unquoted field on row ${ln}`
          })
        )
        if (out.length >= 80) return
      }
    }
  }
}

function lintPythonSemantic(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: Diagnostic[]
): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)

  // 1. `== None` / `!= None` -> `is None` / `is not None`
  const noneCmpRe = /(?<![A-Za-z0-9_])(==|!=)\s*None\b/g
  let nm: RegExpExecArray | null
  while ((nm = noneCmpRe.exec(slice)) !== null) {
    if (isMasked(analysis, nm.index)) continue
    const repl = nm[1] === '==' ? 'is None' : 'is not None'
    out.push(
      makeSemanticDiag(state, {
        from: nm.index,
        to: nm.index + nm[0].length,
        severity: 'warning',
        source: 'python',
        ruleId: 'py-eq-none',
        message: `Compare to None using '${repl}' instead of '${nm[0]}'`,
        actions: [
          {
            name: `Use '${repl}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: repl } })
            }
          }
        ]
      })
    )
  }

  // 2. Bare `except:` catches SystemExit/KeyboardInterrupt
  const bareExceptRe = /^([ \t]*)(except\s*:)/gm
  let bm: RegExpExecArray | null
  while ((bm = bareExceptRe.exec(slice)) !== null) {
    const start = bm.index + bm[1].length
    if (isMasked(analysis, start)) continue
    out.push(
      makeSemanticDiag(state, {
        from: start,
        to: start + bm[2].length,
        severity: 'warning',
        source: 'python',
        ruleId: 'py-bare-except',
        message: "Bare 'except:' also catches KeyboardInterrupt and SystemExit; prefer 'except Exception:'",
        actions: [
          {
            name: "Change to 'except Exception:'",
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: 'except Exception:' } })
            }
          }
        ]
      })
    )
  }

  // 3. Mutable default arguments `def f(x=[]):` / `def f(x={}):`
  const mutDefRe = /\bdef\s+[A-Za-z_]\w*\s*\(([^)\n]*)\)/g
  let dm: RegExpExecArray | null
  while ((dm = mutDefRe.exec(slice)) !== null) {
    if (isMasked(analysis, dm.index)) continue
    const params = dm[1]
    const paramsOffset = dm.index + dm[0].indexOf('(') + 1
    const mutArgRe = /\b([A-Za-z_]\w*)\s*(?::[^=,]+)?=\s*(\[\s*\]|\{\s*\}|set\(\s*\))/g
    let am: RegExpExecArray | null
    while ((am = mutArgRe.exec(params)) !== null) {
      const aFrom = paramsOffset + am.index
      out.push(
        makeSemanticDiag(state, {
          from: aFrom,
          to: aFrom + am[0].length,
          severity: 'warning',
          source: 'python',
          ruleId: 'py-mutable-default',
          message: `Mutable default argument '${am[2]}' for '${am[1]}' is shared across calls; default to None instead`
        })
      )
    }
  }

  // 4. Mixed tabs and spaces indentation in Python
  const doc = state.doc
  let sawSpaceIndent = false
  let sawTabIndent = false
  for (let ln = 1; ln <= Math.min(doc.lines, 4000); ln++) {
    const line = doc.line(ln)
    if (line.from >= len) break
    const t = line.text
    if (!t.trim() || t.trimStart().startsWith('#')) continue
    const lead = t.match(/^[ \t]+/)?.[0] ?? ''
    if (!lead) continue
    if (lead.includes('\t') && lead.includes(' ')) {
      out.push(
        makeSemanticDiag(state, {
          from: line.from,
          to: line.from + lead.length,
          severity: 'error',
          source: 'python',
          ruleId: 'py-mixed-indent',
          message: 'Inconsistent use of tabs and spaces in indentation'
        })
      )
      break
    }
    if (lead.includes('\t')) sawTabIndent = true
    if (lead.includes(' ')) sawSpaceIndent = true
    if (sawTabIndent && sawSpaceIndent) {
      out.push(
        makeSemanticDiag(state, {
          from: line.from,
          to: line.from + lead.length,
          severity: 'error',
          source: 'python',
          ruleId: 'py-mixed-indent',
          message: 'Mixed tabs and spaces indentation across Python file'
        })
      )
      break
    }
  }
}

// ── Public Semantic Lint Entry Point ─────────────────────────────────────────

export function runSemanticLint(
  state: EditorState,
  path: string,
  langId: string
): Diagnostic[] {
  const out: Diagnostic[] = []
  if (state.doc.length === 0) return out

  const normLang = normalizeLangId(langId, path)
  const fullText = state.doc.toString()

  // 1. Security & text hygiene across ALL text files
  lintSecurityAndTextHygiene(state, fullText, out)

  if (state.doc.length > MAX_DEEP_ANALYZE_CHARS) {
    return out
  }

  // 2. Scope & binding semantic checks
  const analysis = analyzeDocumentScope(state, normLang, path)
  lintScopeBindings(state, analysis, out)

  // 3. Control-flow & bug checks
  lintControlFlowAndBugs(state, fullText, analysis, out)

  // 4. Language-specific expanded checks
  if (normLang === 'python') {
    lintPythonSemantic(state, fullText, analysis, out)
  } else if (normLang === 'markdown') {
    lintMarkdownSemantic(state, analysis, out)
  } else if (normLang === 'css' || normLang === 'scss' || normLang === 'less') {
    lintCssSemantic(state, fullText, analysis, out)
  } else if (normLang === 'html' || normLang === 'svg' || normLang === 'xml') {
    lintHtmlAndSvgSemantic(state, fullText, analysis, out)
  } else if (
    normLang === 'powershell' ||
    normLang === 'bat' ||
    normLang === 'vbscript' ||
    normLang === 'wsf' ||
    normLang === 'shellscript'
  ) {
    const scriptDiags = runScriptLint(state, path, normLang, analysis)
    for (const sd of scriptDiags) {
      const dup = out.some(
        (existing) => existing.from === sd.from && existing.to === sd.to && existing.message === sd.message
      )
      if (!dup) out.push(sd)
    }
  } else if (
    normLang === 'csv' ||
    normLang === 'tsv' ||
    normLang === 'psv' ||
    normLang === 'ssv'
  ) {
    const delim = normLang === 'tsv' ? '\t' : normLang === 'psv' ? '|' : normLang === 'ssv' ? ';' : ','
    lintDelimitedSemantic(state, delim, out)
  }

  return out
}

// ── Unnecessary & Deprecated Identifier Decoration ViewPlugin ────────────────

const unnecessaryDeco = Decoration.mark({ class: 'cm-lint-unnecessary' })
const deprecatedDeco = Decoration.mark({ class: 'cm-lint-deprecated' })

export function semanticDecorationsExtension(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = this.build(view)
      }

      update(update: ViewUpdate): void {
        // Recompute when transactions or viewport change (forEachDiagnostic is fast O(diags))
        if (update.docChanged || update.viewportChanged || update.transactions.length > 0) {
          this.decorations = this.build(update.view)
        }
      }

      private build(view: EditorView): DecorationSet {
        const spans: Array<{ from: number; to: number; deco: Decoration }> = []
        forEachDiagnostic(view.state, (d, from, to) => {
          if (to <= from) return
          const sd = d as SemanticDiagnostic
          if (sd.deprecated || d.markClass === 'cm-lint-deprecated') {
            spans.push({ from, to, deco: deprecatedDeco })
          } else if (sd.unnecessary || d.markClass === 'cm-lint-unnecessary') {
            spans.push({ from, to, deco: unnecessaryDeco })
          }
        })
        if (spans.length === 0) return Decoration.none
        spans.sort((a, b) => a.from - b.from || a.to - b.to)
        const builder = new RangeSetBuilder<Decoration>()
        for (const s of spans) {
          builder.add(s.from, s.to, s.deco)
        }
        return builder.finish()
      }
    },
    {
      decorations: (v) => v.decorations
    }
  )
}
