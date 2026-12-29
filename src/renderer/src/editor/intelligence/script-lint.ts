// Deep Static Linting & 1-Click Quick Fixes for Script Languages:
//   - PowerShell (.ps1 / .psm1 / .psd1)
//   - Windows CMD / Batch (.bat / .cmd / .btm)
//   - VBScript (.vbs / .vbe) & Windows Script Files (.wsf)
//   - Bash / POSIX Shell (.sh / .bash / .zsh / dotfiles)
//
// Zero external subprocesses — low-false-positive static rules designed to
// compose seamlessly with `semantic-lint.ts` and `lint.ts`.

import type { Action, Diagnostic } from '@codemirror/lint'
import type { EditorState, Text } from '@codemirror/state'
import { basename } from '../../../../shared/paths.ts'
import {
  MAX_DEEP_ANALYZE_CHARS,
  findClosestMatch,
  type ScopeAnalysis
} from './scope-analyzer.ts'
import type { SemanticDiagnostic } from './semantic-lint.ts'

function clampRange(state: EditorState, from: number, to: number): { from: number; to: number } {
  const len = state.doc.length
  const s = Math.max(0, Math.min(from, len))
  let e = Math.max(s, Math.min(to, len))
  if (e === s && len > 0) {
    if (s < len) e = s + 1
    else return { from: Math.max(0, s - 1), to: s }
  }
  return { from: s, to: e }
}

function makeDiag(
  state: EditorState,
  opts: {
    from: number
    to: number
    severity: Diagnostic['severity']
    ruleId: string
    source: string
    message: string
    unnecessary?: boolean
    deprecated?: boolean
    actions?: readonly Action[]
  }
): SemanticDiagnostic {
  const r = clampRange(state, opts.from, opts.to)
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
    source: `${opts.source} · ${opts.ruleId}`,
    ruleId: opts.ruleId,
    ...(opts.unnecessary ? { unnecessary: true } : {}),
    ...(opts.deprecated ? { deprecated: true } : {}),
    ...(markClass ? { markClass } : {}),
    ...(opts.actions && opts.actions.length > 0 ? { actions: opts.actions } : {})
  }
}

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

function isInComment(analysis: ScopeAnalysis, pos: number): boolean {
  for (const c of analysis.trivia.comments) {
    if (pos >= c.from && pos < c.to) return true
    if (c.from > pos) break
  }
  return false
}

function isInString(analysis: ScopeAnalysis, pos: number): boolean {
  for (const s of analysis.trivia.strings) {
    if (pos >= s.from && pos < s.to) return true
    if (s.from > pos) break
  }
  return false
}

// ── 1. PowerShell Static Linter ──────────────────────────────────────────────

const PS_APPROVED_VERBS = new Set([
  'add', 'approve', 'assert', 'backup', 'block', 'build', 'checkpoint', 'clear', 'close',
  'compare', 'complete', 'compress', 'confirm', 'connect', 'convert', 'convertfrom',
  'convertto', 'copy', 'debug', 'deny', 'deploy', 'disable', 'disconnect', 'dismount',
  'edit', 'enable', 'enter', 'exit', 'expand', 'export', 'find', 'format', 'get', 'grant',
  'group', 'hide', 'import', 'initialize', 'install', 'invoke', 'join', 'limit', 'lock',
  'measure', 'merge', 'mount', 'move', 'new', 'open', 'optimize', 'out', 'ping', 'pop',
  'protect', 'publish', 'push', 'read', 'receive', 'redo', 'register', 'remove', 'rename',
  'repair', 'request', 'reset', 'resize', 'resolve', 'restart', 'restore', 'resume',
  'revoke', 'save', 'search', 'select', 'send', 'set', 'show', 'skip', 'split', 'start',
  'step', 'stop', 'submit', 'suspend', 'switch', 'sync', 'test', 'trace', 'unblock',
  'undo', 'uninstall', 'unlock', 'unprotect', 'unpublish', 'unregister', 'update', 'use',
  'wait', 'watch', 'write'
])

const PS_VERB_SYNONYMS: Record<string, readonly string[]> = {
  cleanup: ['Clear', 'Remove'],
  clean: ['Clear', 'Remove'],
  delete: ['Remove'],
  del: ['Remove'],
  destroy: ['Remove'],
  purge: ['Clear', 'Remove'],
  drop: ['Remove'],
  create: ['New'],
  make: ['New'],
  generate: ['New'],
  list: ['Get'],
  fetch: ['Get'],
  load: ['Import', 'Get'],
  retrieve: ['Get'],
  query: ['Get', 'Search'],
  download: ['Receive', 'Get'],
  upload: ['Send', 'Publish'],
  post: ['Send', 'Invoke'],
  run: ['Invoke', 'Start'],
  exec: ['Invoke'],
  execute: ['Invoke'],
  call: ['Invoke'],
  check: ['Test'],
  verify: ['Test'],
  validate: ['Test', 'Confirm'],
  log: ['Write'],
  print: ['Write'],
  display: ['Show', 'Write'],
  parse: ['ConvertFrom'],
  kill: ['Stop'],
  abort: ['Stop'],
  cancel: ['Stop'],
  launch: ['Start'],
  begin: ['Start'],
  modify: ['Set', 'Edit'],
  change: ['Set'],
  assign: ['Set'],
  refresh: ['Update'],
  ensure: ['Confirm', 'Initialize'],
  init: ['Initialize'],
  setup: ['Initialize', 'Install'],
  teardown: ['Remove', 'Clear']
}

const PS_AUTO_READONLY_VARS = new Set([
  'true', 'false', 'null', 'pid', 'pshome', 'psversiontable', 'host', 'error', 'input',
  'args', 'myinvocation', 'psscriptroot', 'pscommandpath', 'foreach', 'switch', 'this',
  'matches', '_', 'psitem', 'shellid', 'executioncontext', 'stacktrace', 'pscmdlet',
  'psboundparameters', 'iswindows', 'islinux', 'ismacos', 'iscoreclr'
])

const PS_KNOWN_BUILTIN_VARS = new Set([
  ...PS_AUTO_READONLY_VARS,
  'lastexitcode', '?', '^', '$', 'pwd', 'home', 'profile', 'ofs',
  'erroractionpreference', 'informationpreference', 'verbosepreference',
  'warningpreference', 'debugpreference', 'progresspreference',
  'confirmpreference', 'whatifpreference', 'formatenumerationlimit',
  'maximumhistorycount', 'outputencoding', 'psdefaultparametervalues',
  'psmoduleautoloadingpreference', 'psstyle', 'null', 'event', 'eventargs',
  'eventsubscriber', 'sender', 'psculture', 'psuiculture'
])

const PS_ALIAS_TO_CMDLET: Record<string, string> = {
  gci: 'Get-ChildItem',
  ls: 'Get-ChildItem',
  dir: 'Get-ChildItem',
  cd: 'Set-Location',
  sl: 'Set-Location',
  cat: 'Get-Content',
  gc: 'Get-Content',
  type: 'Get-Content',
  sc: 'Set-Content',
  ac: 'Add-Content',
  clc: 'Clear-Content',
  rm: 'Remove-Item',
  del: 'Remove-Item',
  ri: 'Remove-Item',
  cp: 'Copy-Item',
  copy: 'Copy-Item',
  cpi: 'Copy-Item',
  mv: 'Move-Item',
  move: 'Move-Item',
  mi: 'Move-Item',
  rni: 'Rename-Item',
  ren: 'Rename-Item',
  ni: 'New-Item',
  cls: 'Clear-Host',
  echo: 'Write-Output',
  write: 'Write-Output',
  ps: 'Get-Process',
  gps: 'Get-Process',
  kill: 'Stop-Process',
  spps: 'Stop-Process',
  saps: 'Start-Process',
  select: 'Select-Object',
  where: 'Where-Object',
  sort: 'Sort-Object',
  group: 'Group-Object',
  measure: 'Measure-Object',
  compare: 'Compare-Object',
  diff: 'Compare-Object',
  fl: 'Format-List',
  ft: 'Format-Table',
  gm: 'Get-Member',
  gp: 'Get-ItemProperty',
  sp: 'Set-ItemProperty',
  irm: 'Invoke-RestMethod',
  iwr: 'Invoke-WebRequest',
  curl: 'Invoke-WebRequest',
  wget: 'Invoke-WebRequest',
  icm: 'Invoke-Command',
  sal: 'Set-Alias',
  sv: 'Set-Variable',
  gv: 'Get-Variable',
  rv: 'Remove-Variable',
  gl: 'Get-Location',
  pwd: 'Get-Location',
  tee: 'Tee-Object',
  sls: 'Select-String',
  sleep: 'Start-Sleep',
  h: 'Get-History',
  history: 'Get-History',
  man: 'Get-Help'
}

const PS_WMI_TO_CIM: Record<string, string> = {
  'get-wmiobject': 'Get-CimInstance',
  gwmi: 'Get-CimInstance',
  'invoke-wmimethod': 'Invoke-CimMethod',
  'register-wmievent': 'Register-CimIndicationEvent',
  'remove-wmiobject': 'Remove-CimInstance',
  'set-wmiinstance': 'Set-CimInstance'
}

const PS_POSITIONAL_CMDLETS = new Set([
  'copy-item', 'move-item', 'rename-item', 'set-content', 'add-content', 'out-file'
])

function isSecretVarName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

  for (let i = 0; i < words.length; i++) {
    const w = words[i].replace(/\d+$/, '')
    const next = words[i + 1]?.replace(/\d+$/, '')
    if (
      w === 'password' ||
      w === 'passwd' ||
      w === 'passphrase' ||
      w === 'secret' ||
      w === 'token' ||
      w === 'credential' ||
      w === 'credentials' ||
      w === 'apikey' ||
      w === 'accesskey' ||
      w === 'authtoken' ||
      w === 'accesstoken' ||
      w === 'privatekey' ||
      w === 'clientsecret'
    ) {
      return true
    }
    if (w === 'pass' && (i === words.length - 1 || next === 'word' || next === 'phrase')) {
      return true
    }
    if (
      (w === 'api' && next === 'key') ||
      (w === 'access' && (next === 'key' || next === 'token')) ||
      (w === 'auth' && next === 'token') ||
      (w === 'private' && next === 'key') ||
      (w === 'client' && next === 'secret')
    ) {
      return true
    }
  }
  return /(?:password|passwd|passphrase|secret|credential)\d*$/i.test(name)
}

function lintPowerShellSyntaxUnclosed(state: EditorState, text: string, out: SemanticDiagnostic[]): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const stack: Array<{ ch: '{' | '(' | '['; pos: number }> = []
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === '<' && text[i + 1] === '#') {
      const end = text.indexOf('#>', i + 2)
      if (end === -1) {
        out.push(
          makeDiag(state, {
            from: i,
            to: i + 2,
            severity: 'error',
            source: 'powershell',
            ruleId: 'ps-syntax-unclosed',
            message: 'Unclosed PowerShell block comment "<#"'
          })
        )
        return
      }
      i = end + 2
      continue
    }
    if (ch === '#') {
      const nl = text.indexOf('\n', i + 1)
      i = nl === -1 ? len : nl + 1
      continue
    }
    if (ch === '@' && (text[i + 1] === '"' || text[i + 1] === "'")) {
      const q = text[i + 1]
      const nl = text.indexOf('\n', i + 2)
      const rest = nl === -1 ? text.slice(i + 2) : text.slice(i + 2, nl)
      if (/^[ \t\r]*$/.test(rest)) {
        const closeRe = new RegExp(`\\r?\\n${q}@(?=[ \\t]*(?:\\r?\\n|$))`, 'g')
        closeRe.lastIndex = i + 2
        const cm = closeRe.exec(text)
        if (!cm) {
          out.push(
            makeDiag(state, {
              from: i,
              to: i + 2,
              severity: 'error',
              source: 'powershell',
              ruleId: 'ps-syntax-unclosed',
              message: `Unclosed PowerShell here-string (@${q}...${q}@)`
            })
          )
          return
        }
        i = cm.index + cm[0].length
        continue
      }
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
        out.push(
          makeDiag(state, {
            from: start,
            to: start + 1,
            severity: 'error',
            source: 'powershell',
            ruleId: 'ps-syntax-unclosed',
            message: "Unclosed single-quoted string literal (')"
          })
        )
        return
      }
      continue
    }
    if (ch === '"') {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === '`') {
          i += 2
          continue
        }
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
        out.push(
          makeDiag(state, {
            from: start,
            to: start + 1,
            severity: 'error',
            source: 'powershell',
            ruleId: 'ps-syntax-unclosed',
            message: 'Unclosed double-quoted string literal (")'
          })
        )
        return
      }
      continue
    }
    if (ch === '`') {
      i += 2
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ ch, pos: i })
    } else if (ch === '}' || ch === ')' || ch === ']') {
      const want = ch === '}' ? '{' : ch === ')' ? '(' : '['
      const top = stack[stack.length - 1]
      if (!top || top.ch !== want) {
        out.push(
          makeDiag(state, {
            from: i,
            to: i + 1,
            severity: 'error',
            source: 'powershell',
            ruleId: 'ps-syntax-unclosed',
            message: `Unmatched closing "${ch}"`
          })
        )
      } else {
        stack.pop()
      }
    }
    i++
  }
  for (let k = stack.length - 1; k >= 0; k--) {
    const item = stack[k]
    out.push(
      makeDiag(state, {
        from: item.pos,
        to: item.pos + 1,
        severity: 'error',
        source: 'powershell',
        ruleId: 'ps-syntax-unclosed',
        message: `Unclosed "${item.ch}"`
      })
    )
    if (out.length >= 40) break
  }
}

function lintPowerShell(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: SemanticDiagnostic[]
): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)

  // 1. Structural unclosed quotes/comments/braces
  lintPowerShellSyntaxUnclosed(state, slice, out)

  // 2. `ps-invalid-eq-op`: `==`, `!=`, `-equals` outside strings/comments
  const eqOpRe = /(==|!=|(?<!\w)-equals\b)/gi
  let eqm: RegExpExecArray | null
  while ((eqm = eqOpRe.exec(slice)) !== null) {
    if (isMasked(analysis, eqm.index) || isInString(analysis, eqm.index)) continue
    const bad = eqm[1]
    const replacement = bad === '!=' ? '-ne' : '-eq'
    out.push(
      makeDiag(state, {
        from: eqm.index,
        to: eqm.index + bad.length,
        severity: 'error',
        source: 'powershell',
        ruleId: 'ps-invalid-eq-op',
        message: `PowerShell uses '${replacement}' instead of '${bad}' for comparisons`,
        actions: [
          {
            name: `Replace '${bad}' with '${replacement}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: replacement } })
            }
          }
        ]
      })
    )
  }

  // 2b. `ps-angle-bracket-cmp`: `>` / `<` / `>=` / `<=` inside `if (...)` / `elseif (...)` / `while (...)`
  //     (in PowerShell, `>` is file redirection, NOT greater-than!)
  const angleCondRe = /\b(if|elseif|while)\s*\(/gi
  let acm: RegExpExecArray | null
  while ((acm = angleCondRe.exec(slice)) !== null) {
    if (isMasked(analysis, acm.index)) continue
    const openP = acm.index + acm[0].length - 1
    const closeP = analysis.trivia.bracePairs.get(openP)
    if (closeP === undefined || closeP - openP > 240) continue
    const condInner = slice.slice(openP + 1, closeP)
    const angleRe = /(?:^|[\s)\w$])(>=|<=|>|<)(?=\s*[\w$('"-[])/g
    let am: RegExpExecArray | null
    while ((am = angleRe.exec(condInner)) !== null) {
      const op = am[1]
      const relPos = am.index + am[0].length - op.length
      const absPos = openP + 1 + relPos
      if (isMasked(analysis, absPos) || isInString(analysis, absPos)) continue
      // Skip explicit redirections like `2>&1` or `>$null`
      if (op === '>' && slice[absPos + 1] === '&') continue
      if (op === '>' && /^\s*\$null\b/i.test(slice.slice(absPos + 1, absPos + 12))) continue
      const psOp = op === '>' ? '-gt' : op === '<' ? '-lt' : op === '>=' ? '-ge' : '-le'
      out.push(
        makeDiag(state, {
          from: absPos,
          to: absPos + op.length,
          severity: 'error',
          source: 'powershell',
          ruleId: 'ps-angle-bracket-cmp',
          message: `PowerShell uses '${psOp}' instead of '${op}' for comparisons ('>' redirects output to a file!)`,
          actions: [
            {
              name: `Replace '${op}' with '${psOp}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: psOp } })
              }
            }
          ]
        })
      )
    }
  }

  // 3. `ps-cond-assign`: assignment inside `if ($x = ...)` / `elseif ($x = ...)` / `while ($x = ...)`
  const condRe = /\b(if|elseif|while)\s*\(/gi
  let cm: RegExpExecArray | null
  while ((cm = condRe.exec(slice)) !== null) {
    if (isMasked(analysis, cm.index)) continue
    const openParen = cm.index + cm[0].length - 1
    const closeParen = analysis.trivia.bracePairs.get(openParen)
    if (closeParen === undefined || closeParen - openParen > 240) continue
    const body = slice.slice(openParen + 1, closeParen).trim()
    if (body.startsWith('(') && body.endsWith(')')) continue
    const assignM = /^(\$(?:[A-Za-z_]\w*:)?[A-Za-z_]\w*)\s*(=)\s*(?!=)(.+)$/.exec(body)
    if (assignM) {
      const eqRel = slice.slice(openParen + 1, closeParen).indexOf('=')
      const eqAbs = openParen + 1 + eqRel
      out.push(
        makeDiag(state, {
          from: openParen + 1,
          to: closeParen,
          severity: 'warning',
          source: 'powershell',
          ruleId: 'ps-cond-assign',
          message: `Assignment inside '${cm[1]}' condition; did you mean '-eq'?`,
          actions: [
            {
              name: "Use '-eq' comparison",
              apply(view) {
                view.dispatch({ changes: { from: eqAbs, to: eqAbs + 1, insert: '-eq' } })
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

  // 4. `PSPossibleIncorrectComparisonWithNull`: `$x -eq $null` / `$x -ne $null`
  const nullCmpRe = /(\$(?:[A-Za-z_]\w*:)?[A-Za-z_][\w.]*)\s*(-[ci]?(?:eq|ne))\s*(\$null)\b/gi
  let nm: RegExpExecArray | null
  while ((nm = nullCmpRe.exec(slice)) !== null) {
    if (isMasked(analysis, nm.index) || isInString(analysis, nm.index)) continue
    if (nm[1].toLowerCase() === '$null') continue
    const swapped = `$null ${nm[2]} ${nm[1]}`
    out.push(
      makeDiag(state, {
        from: nm.index,
        to: nm.index + nm[0].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSPossibleIncorrectComparisonWithNull',
        message: `$null should be on the left side of '${nm[2]}' comparisons so collections are not filtered`,
        actions: [
          {
            name: `Swap to '${swapped}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: swapped } })
            }
          }
        ]
      })
    )
  }

  // 5. `PSAvoidAssignmentToAutomaticVariable`
  const autoAssignRe = /(?:^|[;\n{(])\s*\$([A-Za-z_]\w*)\s*(?:[+\-*/%]?=)(?!=)/gm
  let aam: RegExpExecArray | null
  while ((aam = autoAssignRe.exec(slice)) !== null) {
    const dollarPos = aam.index + aam[0].indexOf('$')
    if (isMasked(analysis, dollarPos) || isInString(analysis, dollarPos)) continue
    const varName = aam[1]
    if (!PS_AUTO_READONLY_VARS.has(varName.toLowerCase())) continue
    out.push(
      makeDiag(state, {
        from: dollarPos,
        to: dollarPos + 1 + varName.length,
        severity: 'error',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidAssignmentToAutomaticVariable',
        message: `Cannot assign to read-only PowerShell automatic variable '$${varName}'`
      })
    )
  }

  // 6. `PSUseApprovedVerbs` (via scope-analyzer function bindings, with full-file rename Quick Fixes!)
  for (const b of analysis.bindings) {
    if (b.kind !== 'function') continue
    const dashIdx = b.name.indexOf('-')
    if (dashIdx <= 0) continue
    const verb = b.name.slice(0, dashIdx)
    const noun = b.name.slice(dashIdx + 1)
    if (!noun || PS_APPROVED_VERBS.has(verb.toLowerCase())) continue

    const suggestions =
      PS_VERB_SYNONYMS[verb.toLowerCase()] ??
      (() => {
        const close = findClosestMatch(verb, [...PS_APPROVED_VERBS], 2)
        return close ? [close[0].toUpperCase() + close.slice(1)] : []
      })()

    const actions: Action[] = suggestions.slice(0, 2).map((approvedVerb) => {
      const nextName = `${approvedVerb}-${noun}`
      return {
        name: `Rename to '${nextName}'`,
        apply(view) {
          const edits: Array<{ from: number; to: number; insert: string }> = [
            { from: b.declFrom, to: b.declTo, insert: nextName }
          ]
          for (const ref of b.references) {
            edits.push({ from: ref.from, to: ref.to, insert: nextName })
          }
          edits.sort((x, y) => x.from - y.from)
          view.dispatch({ changes: edits })
        }
      }
    })

    out.push(
      makeDiag(state, {
        from: b.declFrom,
        to: b.declTo,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSUseApprovedVerbs',
        message: `Function '${b.name}' uses unapproved PowerShell verb '${verb}'${suggestions.length > 0 ? ` (consider ${suggestions.map((v) => `'${v}-${noun}'`).join(' or ')})` : ''}`,
        actions
      })
    )
  }

  // 7. `PSAvoidUsingWriteHost`
  const whRe = /\bWrite-Host\b/gi
  let whm: RegExpExecArray | null
  while ((whm = whRe.exec(slice)) !== null) {
    if (isMasked(analysis, whm.index) || isInString(analysis, whm.index)) continue
    out.push(
      makeDiag(state, {
        from: whm.index,
        to: whm.index + whm[0].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingWriteHost',
        message: "Avoid 'Write-Host' because it bypasses the pipeline; prefer 'Write-Output' or 'Write-Information'",
        actions: [
          {
            name: "Replace with 'Write-Output'",
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: 'Write-Output' } })
            }
          },
          {
            name: "Replace with 'Write-Information'",
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: 'Write-Information' } })
            }
          }
        ]
      })
    )
  }

  // 8. `PSAvoidUsingInvokeExpression`
  const iexRe = /(?:^|[|;{(\n]\s*)(Invoke-Expression|iex)(?=$|[\s(])/gim
  let iexm: RegExpExecArray | null
  while ((iexm = iexRe.exec(slice)) !== null) {
    const start = iexm.index + iexm[0].lastIndexOf(iexm[1])
    if (isMasked(analysis, start) || isInString(analysis, start)) continue
    out.push(
      makeDiag(state, {
        from: start,
        to: start + iexm[1].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingInvokeExpression',
        message: `Avoid '${iexm[1]}' due to command-injection risk; use the call operator '&' or structured cmdlets instead`
      })
    )
  }

  // 9. `PSAvoidUsingWMICmdlet`
  const wmiRe = /\b(Get-WmiObject|gwmi|Invoke-WmiMethod|Register-WmiEvent|Remove-WmiObject|Set-WmiInstance)\b/gi
  let wmim: RegExpExecArray | null
  while ((wmim = wmiRe.exec(slice)) !== null) {
    if (isMasked(analysis, wmim.index) || isInString(analysis, wmim.index)) continue
    const cim = PS_WMI_TO_CIM[wmim[1].toLowerCase()]
    out.push(
      makeDiag(state, {
        from: wmim.index,
        to: wmim.index + wmim[1].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingWMICmdlet',
        deprecated: true,
        message: `Legacy WMI cmdlet '${wmim[1]}' is deprecated and unavailable in PowerShell 7+; use '${cim}'`,
        actions: cim
          ? [
              {
                name: `Replace with '${cim}'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: cim } })
                }
              }
            ]
          : undefined
      })
    )
  }

  // 10. `PSAvoidUsingCmdletAliases` (strictly in command position!)
  const aliasCmdRe = /(?:^|[|;{(\n]\s*|\|\|\s*|&&\s*)([A-Za-z?%]+)(?=$|[\s|;)}])/gm
  let alm: RegExpExecArray | null
  while ((alm = aliasCmdRe.exec(slice)) !== null) {
    const tok = alm[1]
    const lower = tok.toLowerCase()
    const start = alm.index + alm[0].lastIndexOf(tok)
    if (isMasked(analysis, start) || isInString(analysis, start)) continue
    const beforeChar = start > 0 ? slice[start - 1] : ''
    if (beforeChar === '.' || beforeChar === '$' || beforeChar === '-' || beforeChar === ':') continue
    const afterChar = slice[start + tok.length] ?? ''
    if (afterChar === '-' || afterChar === '=' || afterChar === ':') continue

    // Handle pipeline-only aliases `%`, `?`, `foreach`
    let canonical = PS_ALIAS_TO_CMDLET[lower]
    if (!canonical && (tok === '%' || tok === '?' || lower === 'foreach')) {
      const prefix = alm[0].trimStart()
      if (prefix.startsWith('|')) {
        canonical = tok === '?' ? 'Where-Object' : 'ForEach-Object'
      }
    }
    if (!canonical) continue
    // Skip `select` if inside SQL string (already masked) or if followed by `=`
    out.push(
      makeDiag(state, {
        from: start,
        to: start + tok.length,
        severity: 'info',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingCmdletAliases',
        message: `'${tok}' is an alias for '${canonical}'; use the full cmdlet name in scripts`,
        actions: [
          {
            name: `Replace with '${canonical}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: canonical } })
            }
          }
        ]
      })
    )
  }

  // 11. `PSAvoidUsingPlainTextForPassword` (typed `[string]$Password` params AND hardcoded `$cpolarPassword = "..."`!)
  const plainParamRe = /(\[\s*(?:System\.)?String\s*\])\s*(\$([A-Za-z_]\w*))/gi
  let ppm: RegExpExecArray | null
  while ((ppm = plainParamRe.exec(slice)) !== null) {
    if (isMasked(analysis, ppm.index) || isInString(analysis, ppm.index)) continue
    if (!isSecretVarName(ppm[3])) continue
    const typeFrom = ppm.index
    const typeTo = typeFrom + ppm[1].length
    out.push(
      makeDiag(state, {
        from: ppm.index,
        to: ppm.index + ppm[0].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingPlainTextForPassword',
        message: `Parameter '${ppm[2]}' should use '[SecureString]' or '[PSCredential]' instead of plaintext '${ppm[1]}'`,
        actions: [
          {
            name: "Change type to '[SecureString]'",
            apply(view) {
              view.dispatch({ changes: { from: typeFrom, to: typeTo, insert: '[SecureString]' } })
            }
          }
        ]
      })
    )
  }

  const hardcodedSecretRe = /(\$(?:[A-Za-z_]\w*:)?([A-Za-z_]\w*))\s*=\s*(["'])([^"'\r\n]+)\3/gi
  let hsm: RegExpExecArray | null
  while ((hsm = hardcodedSecretRe.exec(slice)) !== null) {
    if (isMasked(analysis, hsm.index)) continue
    const varName = hsm[2]
    const literalVal = hsm[4].trim()
    if (!isSecretVarName(varName)) continue
    if (!literalVal || /^\$env:/i.test(literalVal)) continue
    const valFrom = hsm.index + hsm[0].lastIndexOf(hsm[3] + hsm[4] + hsm[3])
    const valTo = valFrom + hsm[4].length + 2
    const envVarName = varName.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()
    out.push(
      makeDiag(state, {
        from: hsm.index,
        to: hsm.index + hsm[0].length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidUsingPlainTextForPassword',
        message: `Hardcoded plaintext secret assigned to '${hsm[1]}'; load from '$env:${envVarName}' or SecretManagement instead`,
        actions: [
          {
            name: `Read from '$env:${envVarName}'`,
            apply(view) {
              view.dispatch({ changes: { from: valFrom, to: valTo, insert: `$env:${envVarName}` } })
            }
          }
        ]
      })
    )
  }

  // 12. `PSAvoidUsingEmptyCatchBlock`
  const catchRe = /\bcatch(?:\s+\[[^\]]+\](?:\s*,\s*\[[^\]]+\])*)?\s*\{/gi
  let ctm: RegExpExecArray | null
  while ((ctm = catchRe.exec(slice)) !== null) {
    if (isMasked(analysis, ctm.index)) continue
    const openBrace = ctm.index + ctm[0].length - 1
    const closeBrace = analysis.trivia.bracePairs.get(openBrace)
    if (closeBrace === undefined) continue
    if (slice.slice(openBrace + 1, closeBrace).trim().length === 0) {
      out.push(
        makeDiag(state, {
          from: ctm.index,
          to: closeBrace + 1,
          severity: 'warning',
          source: 'PSScriptAnalyzer',
          ruleId: 'PSAvoidUsingEmptyCatchBlock',
          message: 'Empty catch block silently swallows exceptions',
          actions: [
            {
              name: 'Add error logging',
              apply(view) {
                view.dispatch({
                  changes: { from: openBrace + 1, to: closeBrace, insert: ' Write-Warning $_.Exception.Message ' }
                })
              }
            },
            {
              name: 'Add ignore comment',
              apply(view) {
                view.dispatch({
                  changes: { from: openBrace + 1, to: closeBrace, insert: ' # ignore ' }
                })
              }
            }
          ]
        })
      )
    }
  }

  // 13. `PSAvoidGlobalVars`
  const globRe = /(\$global:)([A-Za-z_]\w*)/gi
  let gm: RegExpExecArray | null
  while ((gm = globRe.exec(slice)) !== null) {
    if (isInComment(analysis, gm.index)) continue
    const varName = gm[2]
    const rawGlobal = gm[0]
    out.push(
      makeDiag(state, {
        from: gm.index,
        to: gm.index + rawGlobal.length,
        severity: 'warning',
        source: 'PSScriptAnalyzer',
        ruleId: 'PSAvoidGlobalVars',
        message: `Avoid global variable '${rawGlobal}'; prefer '$script:${varName}' or explicit parameters`,
        actions: [
          {
            name: `Change to '$script:${varName}'`,
            apply(view, from, to) {
              view.dispatch({ changes: { from, to, insert: `$script:${varName}` } })
            }
          }
        ]
      })
    )
  }

  // 14. `PSAvoidUsingPositionalParameters` (2+ bare positional args on common file cmdlets)
  const doc = state.doc
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const t = lineObj.text
    const m = /^\s*(Copy-Item|Move-Item|Rename-Item|Set-Content|Add-Content|Out-File)\s+([^-|\r\n#][^\r\n#]*)$/i.exec(t)
    if (!m) continue
    if (isMasked(analysis, lineObj.from + (t.length - t.trimStart().length))) continue
    const cmd = m[1]
    if (!PS_POSITIONAL_CMDLETS.has(cmd.toLowerCase())) continue
    const rest = m[2].trim()
    if (/(?:^|\s)-[A-Za-z]/.test(rest)) continue
    // Count at least 2 top-level arguments (quoted strings or bare tokens)
    const args = rest.match(/(?:"[^"]*"|'[^']*'|[^\s|;]+)/g) ?? []
    if (args.length >= 2) {
      const cmdStart = lineObj.from + t.indexOf(cmd)
      out.push(
        makeDiag(state, {
          from: cmdStart,
          to: lineObj.to,
          severity: 'info',
          source: 'PSScriptAnalyzer',
          ruleId: 'PSAvoidUsingPositionalParameters',
          message: `Prefer named parameters instead of positional arguments on '${cmd}'`
        })
      )
    }
  }

  // 15. `PSUseDeclaredVarsMoreThanAssignments`
  for (const b of analysis.bindings) {
    if (b.kind !== 'variable') continue
    if (b.exported || b.name.startsWith('_')) continue
    if (PS_KNOWN_BUILTIN_VARS.has(b.name.toLowerCase())) continue
    // Skip script-scoped vars initialized at top level that could be shared across dot-sourced files
    const hasRead = b.references.some((r) => r.kind === 'read' || r.kind === 'call')
    if (!hasRead) {
      out.push(
        makeDiag(state, {
          from: b.declFrom,
          to: b.declTo,
          severity: b.scopeId > 0 ? 'warning' : 'hint',
          source: 'PSScriptAnalyzer',
          ruleId: 'PSUseDeclaredVarsMoreThanAssignments',
          unnecessary: true,
          message: `Variable '$${b.name}' is assigned but never used`,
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
  }

  // 16. `ps-possible-uninitialized-var`: `$foo` read inside a function body without any declaration in scope chain
  const knownDeclaredLower = new Set<string>()
  const knownDeclaredNames: string[] = []
  for (const b of analysis.bindings) {
    if (b.kind === 'variable' || b.kind === 'parameter' || b.kind === 'property') {
      knownDeclaredLower.add(b.name.toLowerCase())
      knownDeclaredNames.push(b.name)
    }
  }
  const reportedUninit = new Set<string>()
  const varReadRe = /\$([A-Za-z_]\w*)\b/g
  let vrm: RegExpExecArray | null
  while ((vrm = varReadRe.exec(slice)) !== null) {
    const pos = vrm.index
    if (isInComment(analysis, pos)) continue
    // Skip scope-qualified vars (`$env:FOO`, `$script:FOO`, `$global:FOO`, `$using:FOO`)
    if (slice[pos + vrm[0].length] === ':') continue
    const vName = vrm[1]
    const vLower = vName.toLowerCase()
    if (PS_KNOWN_BUILTIN_VARS.has(vLower) || knownDeclaredLower.has(vLower)) continue
    // Only warn inside function scopes or when it looks like a typo of a declared var
    const inFnScope = analysis.scopes.some(
      (s) => s.id !== 0 && (s.kind === 'function' || s.kind === 'method') && pos >= s.from && pos < s.to
    )
    const closest = findClosestMatch(vName, knownDeclaredNames, 2)
    if (!inFnScope && !closest) continue
    if (reportedUninit.has(vLower)) continue
    reportedUninit.add(vLower)
    out.push(
      makeDiag(state, {
        from: pos,
        to: pos + vrm[0].length,
        severity: closest ? 'warning' : 'info',
        source: 'powershell',
        ruleId: 'ps-possible-uninitialized-var',
        message: closest
          ? `Variable '$${vName}' may be uninitialized (did you mean '$${closest}'?)`
          : `Variable '$${vName}' is referenced without a visible assignment in this script`,
        actions: closest
          ? [
              {
                name: `Change to '$${closest}'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: `$${closest}` } })
                }
              }
            ]
          : undefined
      })
    )
  }

  // 18. `ps-param-missing-comma`: adjacent `$Param` declarations inside `param(...)` without separating comma
  const paramHdrRe = /\bparam\s*\(/gi
  let pmh: RegExpExecArray | null
  while ((pmh = paramHdrRe.exec(slice)) !== null) {
    if (isMasked(analysis, pmh.index)) continue
    const openP = pmh.index + pmh[0].length - 1
    const closeP = analysis.trivia.bracePairs.get(openP)
    if (closeP === undefined || closeP - openP > 4000) continue
    const startLn = doc.lineAt(openP).number
    const endLn = doc.lineAt(closeP).number
    let prevParamLineEnd = -1
    let parenNest = 0
    for (let ln = startLn; ln <= endLn; ln++) {
      const lObj = doc.line(ln)
      const segStart = ln === startLn ? openP + 1 - lObj.from : 0
      const segEnd = ln === endLn ? closeP - lObj.from : lObj.text.length
      const seg = lObj.text.slice(segStart, segEnd).replace(/#.*$/, '').trim()
      if (!seg) continue
      const startsNewParam = /^(?:\[[^\]]+\]\s*)*\$[A-Za-z_]\w*/.test(seg)
      if (parenNest === 0 && startsNewParam && prevParamLineEnd >= 0) {
        const commaPos = prevParamLineEnd
        out.push(
          makeDiag(state, {
            from: lObj.from + segStart,
            to: lObj.from + segEnd,
            severity: 'error',
            source: 'powershell',
            ruleId: 'ps-param-missing-comma',
            message: 'Missing comma (,) between parameters in param(...) block',
            actions: [
              {
                name: 'Insert missing comma',
                apply(view) {
                  view.dispatch({ changes: { from: commaPos, to: commaPos, insert: ',' } })
                }
              }
            ]
          })
        )
      }
      for (const c of seg) {
        if (c === '(' || c === '{') parenNest++
        else if (c === ')' || c === '}') parenNest = Math.max(0, parenNest - 1)
      }
      if (parenNest === 0 && /\$[A-Za-z_]\w*/.test(seg)) {
        prevParamLineEnd = seg.endsWith(',') ? -1 : lObj.from + segStart + lObj.text.slice(segStart, segEnd).replace(/#.*$/, '').trimEnd().length
      } else if (seg.endsWith(',')) {
        prevParamLineEnd = -1
      }
    }
  }

  // 19. `ps-encoding-trap`: `Out-File` / `Set-Content` / `Export-Csv` without `-Encoding`
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const t = lineObj.text
    const encM = /\b(Out-File|Set-Content|Add-Content|Export-Csv)\b([^\r\n|#;]*)/i.exec(t)
    if (!encM) continue
    const cmdAbs = lineObj.from + encM.index
    if (isMasked(analysis, cmdAbs) || isInString(analysis, cmdAbs)) continue
    if (/-Encoding\b/i.test(encM[2]) || /-AsByteStream\b/i.test(encM[2])) continue
    const insertAt = lineObj.from + encM.index + encM[0].trimEnd().length
    out.push(
      makeDiag(state, {
        from: cmdAbs,
        to: cmdAbs + encM[1].length,
        severity: 'info',
        source: 'powershell',
        ruleId: 'ps-encoding-trap',
        message: `'${encM[1]}' without '-Encoding' defaults to UTF-16LE/ANSI in PowerShell 5.1 vs UTF-8 in PowerShell 7; specify '-Encoding utf8'`,
        actions: [
          {
            name: "Append '-Encoding utf8'",
            apply(view) {
              view.dispatch({ changes: { from: insertAt, to: insertAt, insert: ' -Encoding utf8' } })
            }
          }
        ]
      })
    )
  }

  // 20. `ps-pipeline-foreach-break`: `break` inside `ForEach-Object { ... }` terminates enclosing script/loop!
  const feoRe = /\b(?:ForEach-Object)\s*(?:-Process\s*)?\{/gi
  let feom: RegExpExecArray | null
  while ((feom = feoRe.exec(slice)) !== null) {
    if (isMasked(analysis, feom.index)) continue
    const openB = feom.index + feom[0].length - 1
    const closeB = analysis.trivia.bracePairs.get(openB)
    if (closeB === undefined) continue
    const body = slice.slice(openB + 1, closeB)
    const brkRe = /\bbreak\b/gi
    let bm: RegExpExecArray | null
    while ((bm = brkRe.exec(body)) !== null) {
      const absPos = openB + 1 + bm.index
      if (isMasked(analysis, absPos) || isInString(analysis, absPos)) continue
      // Skip if inside an inner `for`/`while`/`switch` loop inside the scriptblock
      const beforeInBody = body.slice(0, bm.index)
      if (/\b(?:for|foreach|while|do|switch)\s*\([^)]*\)\s*\{[^}]*$/i.test(beforeInBody)) continue
      out.push(
        makeDiag(state, {
          from: absPos,
          to: absPos + 5,
          severity: 'warning',
          source: 'powershell',
          ruleId: 'ps-pipeline-foreach-break',
          message: "'break' inside 'ForEach-Object' exits the entire pipeline/script; use 'return' to skip the current item",
          actions: [
            {
              name: "Replace with 'return'",
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: 'return' } })
              }
            }
          ]
        })
      )
    }
  }

  // 21. `ps-ps7-syntax-note`: PS 7+ operators (`??`, `??=`, `?.`, `&&`, `||`) without `#Requires -Version 7`
  if (!/#Requires\s+-Version\s+[7-9]/i.test(slice)) {
    const ps7Re = /(\?\?=|\?\?|\?\.|&&|\|\|)/g
    const ps7m = ps7Re.exec(slice)
    if (ps7m && !isMasked(analysis, ps7m.index) && !isInString(analysis, ps7m.index)) {
      out.push(
        makeDiag(state, {
          from: ps7m.index,
          to: ps7m.index + ps7m[1].length,
          severity: 'hint',
          source: 'powershell',
          ruleId: 'ps-ps7-syntax-note',
          message: `Operator '${ps7m[1]}' requires PowerShell 7+ (not supported in Windows PowerShell 5.1); consider '#Requires -Version 7.0'`,
          actions: [
            {
              name: "Insert '#Requires -Version 7.0'",
              apply(view) {
                view.dispatch({ changes: { from: 0, to: 0, insert: '#Requires -Version 7.0\n' } })
              }
            }
          ]
        })
      )
    }
  }

  // 17. `ps-strict-or-erroraction`: hint for non-trivial scripts without Set-StrictMode or $ErrorActionPreference
  let codeLines = 0
  for (let ln = 1; ln <= doc.lines; ln++) {
    const t = doc.line(ln).text.trim()
    if (t && !t.startsWith('#')) codeLines++
  }
  if (
    codeLines >= 10 &&
    !/\bSet-StrictMode\b/i.test(slice) &&
    !/\$ErrorActionPreference\b/i.test(slice) &&
    !/\[CmdletBinding\b/i.test(slice)
  ) {
    const line1 = doc.line(1)
    out.push(
      makeDiag(state, {
        from: line1.from,
        to: Math.min(line1.to, line1.from + 40),
        severity: 'hint',
        source: 'powershell',
        ruleId: 'ps-strict-or-erroraction',
        message: "Consider setting '$ErrorActionPreference = \"Stop\"' or 'Set-StrictMode -Version Latest' at the top of the script",
        actions: [
          {
            name: 'Insert $ErrorActionPreference = "Stop"',
            apply(view) {
              view.dispatch({ changes: { from: 0, to: 0, insert: '$ErrorActionPreference = "Stop"\n' } })
            }
          }
        ]
      })
    )
  }
}

// ── 2. Windows CMD / Batch Static Linter ─────────────────────────────────────

function findSetlocalInsertPos(doc: Text): number {
  let insertPos = 0
  for (let ln = 1; ln <= Math.min(doc.lines, 5); ln++) {
    const lineObj = doc.line(ln)
    const tr = lineObj.text.trim()
    if (
      !tr ||
      tr.startsWith('::') ||
      /^@?rem(?=$|\s|[/.,;:=])/i.test(tr) ||
      /^@?echo\s+off\b/i.test(tr) ||
      /^@?chcp\s+\d+/i.test(tr)
    ) {
      insertPos = Math.min(doc.length, lineObj.to + 1)
    } else {
      break
    }
  }
  return insertPos
}

const BAT_KNOWN_ENV_VARS = new Set([
  'path', 'pathext', 'comspec', 'windir', 'systemroot', 'systemdrive', 'programfiles',
  'programfiles(x86)', 'programdata', 'commonprogramfiles', 'appdata', 'localappdata',
  'userprofile', 'username', 'userdomain', 'homedrive', 'homepath', 'temp', 'tmp',
  'computername', 'os', 'processor_architecture', 'number_of_processors', 'prompt',
  'errorlevel', 'cd', 'date', 'time', 'random', 'cmdcmdline', 'cmdextversion',
  'highestnumanodenumber', 'public', 'allusersprofile', 'onedrive', 'node_env',
  'rust_log', 'cargo_home', 'rustup_home', 'gopath', 'goroot', 'java_home', 'pythonpath',
  'virtual_env', 'conda_prefix', 'ci', 'github_actions', 'github_workspace', 'debug'
])

function lintBatch(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  out: SemanticDiagnostic[]
): void {
  const doc = state.doc
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)

  const hasDelayedExpansion = /\bEnableDelayedExpansion\b/i.test(slice)
  const hasChcpUtf8 = /\bchcp\s+65001\b/i.test(slice)
  const hasEchoOff = /^\s*@?echo\s+off\b/im.test(slice)
  let setlocalDepth = 0
  let setlocalCount = 0
  let nonEmptyCodeLines = 0
  const setlocalPositions: number[] = []

  // First pass: collect all `:label` definitions (excluding `::` comments) & check duplicates
  const labels = new Map<string, { name: string; line: number }>()
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const t = lineObj.text
    const trimmed = t.trim()
    if (!trimmed || trimmed.startsWith('::') || /^@?rem(?=$|\s|[/.,;:=])/i.test(trimmed)) continue
    const lm = /^:([A-Za-z0-9_.-]+)(?:\s|$)/.exec(trimmed)
    if (lm) {
      const name = lm[1]
      const key = name.toLowerCase()
      const colonIdx = t.indexOf(':')
      const existing = labels.get(key)
      if (existing) {
        out.push(
          makeDiag(state, {
            from: lineObj.from + colonIdx,
            to: lineObj.from + colonIdx + 1 + name.length,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-duplicate-label',
            message: `Duplicate label ':${name}' (already defined on line ${existing.line})`
          })
        )
      } else {
        labels.set(key, { name, line: ln })
      }
    }
  }

  // Track parenthesized `( ... )` blocks for syntax, `::` inside blocks, and delayed expansion!
  interface ParenBlock {
    openPos: number
    isLoop: boolean
    modifiedVars: Set<string>
    loopReads: Array<{ vName: string; vKey: string; from: number; to: number }>
  }
  const parenStack: ParenBlock[] = []
  const flaggedDelayedOffsets = new Set<number>()
  const clearedOrGuardedVars = new Set<string>()
  let hasNonAscii = false
  let chcpHintReported = false

  const emitDelayedExpansion = (vName: string, from: number, to: number): void => {
    if (flaggedDelayedOffsets.has(from)) return
    flaggedDelayedOffsets.add(from)
    out.push(
      makeDiag(state, {
        from,
        to,
        severity: 'warning',
        source: 'batch',
        ruleId: 'bat-delayed-expansion',
        message: hasDelayedExpansion
          ? `'%${vName}%' is expanded before the '( ... )' block executes; use '!${vName}!' for the updated value`
          : `'%${vName}%' is modified inside this '( ... )' block; enable 'setlocal EnableDelayedExpansion' and use '!${vName}!'`,
        actions: [
          {
            name: `Use '!${vName}!'`,
            apply(view, f, end) {
              const curDoc = view.state.doc
              const changes: Array<{ from: number; to: number; insert: string }> = [
                { from: f, to: end, insert: `!${vName}!` }
              ]
              if (!/\bEnableDelayedExpansion\b/i.test(curDoc.toString())) {
                const insPos = findSetlocalInsertPos(curDoc)
                const needsLeadNl =
                  insPos === curDoc.length &&
                  insPos > 0 &&
                  curDoc.sliceString(insPos - 1, insPos) !== '\n'
                changes.push({
                  from: insPos,
                  to: insPos,
                  insert: `${needsLeadNl ? '\n' : ''}setlocal EnableDelayedExpansion\n`
                })
              }
              changes.sort((a, b) => a.from - b.from)
              view.dispatch({ changes })
            }
          }
        ]
      })
    )
  }

  const flushLoopReads = (blk: ParenBlock): void => {
    for (const r of blk.loopReads) {
      if (blk.modifiedVars.has(r.vKey)) {
        emitDelayedExpansion(r.vName, r.from, r.to)
      }
    }
  }

  const processBatchSegment = (segText: string, segAbsFrom: number): void => {
    // 1. Check `%VAR%` reads BEFORE recording `set` writes in this statement so same-line
    //    self-updates like `set "PATH=%PATH%;C:\tools"` are not falsely flagged unless `PATH`
    //    was already modified earlier in the block or we are inside a `for (...) do (...)` loop.
    if (parenStack.length > 0) {
      const pctRe = /%([A-Za-z_][A-Za-z0-9_.-]*)%/g
      let pm: RegExpExecArray | null
      while ((pm = pctRe.exec(segText)) !== null) {
        const vName = pm[1]
        const vKey = vName.toLowerCase()
        const from = segAbsFrom + pm.index
        const to = from + pm[0].length
        if (parenStack.some((b) => b.modifiedVars.has(vKey))) {
          emitDelayedExpansion(vName, from, to)
        } else {
          for (const blk of parenStack) {
            if (blk.isLoop) {
              blk.loopReads.push({ vName, vKey, from, to })
            }
          }
        }
      }
    }

    // 2. Track `set` modifications, `set /p`, and `set /a` octal literals
    const setModRe =
      /\bset\s+(?:\/([apAP])\s+)?(?:"([A-Za-z_][A-Za-z0-9_.-]*)(?:[+\-*/%&|^])?=([^"]*)"|([A-Za-z_][A-Za-z0-9_.-]*)\s*[+\-*/%&|^]?=\s*([^&|)\r\n]*))/gi
    let sm: RegExpExecArray | null
    while ((sm = setModRe.exec(segText)) !== null) {
      const flag = (sm[1] || '').toLowerCase()
      const vName = sm[2] || sm[4]
      const vVal = (sm[3] ?? sm[5] ?? '').trim()
      if (!vName) continue
      const vKey = vName.toLowerCase()

      if (flag === '' && vVal === '') {
        clearedOrGuardedVars.add(`cleared:${vKey}`)
      }

      if (flag === 'p' && !clearedOrGuardedVars.has(`cleared:${vKey}`)) {
        out.push(
          makeDiag(state, {
            from: segAbsFrom + sm.index,
            to: segAbsFrom + sm.index + sm[0].length,
            severity: 'info',
            source: 'batch',
            ruleId: 'bat-set-p-uninitialized',
            message: `'set /p ${vName}=...' leaves '${vName}' unchanged if the user presses Enter; clear it first with 'set "${vName}="'`
          })
        )
      }

      if (flag === 'a') {
        const octRe = /(?<![A-Za-z0-9_xX])(0[0-7]*[89][0-9]*)\b/g
        let om: RegExpExecArray | null
        while ((om = octRe.exec(vVal)) !== null) {
          const numPos = segAbsFrom + sm.index + sm[0].indexOf(om[1])
          const stripped = om[1].replace(/^0+/, '') || '0'
          out.push(
            makeDiag(state, {
              from: numPos,
              to: numPos + om[1].length,
              severity: 'error',
              source: 'batch',
              ruleId: 'bat-set-a-octal',
              message: `Invalid octal literal '${om[1]}' in 'set /a' (leading 0 parses as base-8)`,
              actions: [
                {
                  name: `Change to '${stripped}'`,
                  apply(view, from, to) {
                    view.dispatch({ changes: { from, to, insert: stripped } })
                  }
                }
              ]
            })
          )
        }
      }

      for (const blk of parenStack) {
        blk.modifiedVars.add(vKey)
      }
    }
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const t = lineObj.text
    const trimmed = t.trim()
    if (!trimmed) continue

    if (!hasNonAscii && /[^\x00-\x7F]/.test(t)) {
      hasNonAscii = true
    }

    // `bat-double-colon-in-block`: `::` comment inside `( ... )` block crashes cmd.exe!
    if (trimmed.startsWith('::')) {
      if (parenStack.length > 0) {
        const idx = t.indexOf('::')
        out.push(
          makeDiag(state, {
            from: lineObj.from + idx,
            to: lineObj.from + idx + 2,
            severity: 'error',
            source: 'batch',
            ruleId: 'bat-double-colon-in-block',
            message: "Do not use '::' comments inside a '( ... )' block; cmd.exe treats them as broken labels — use 'REM '",
            actions: [
              {
                name: "Replace '::' with 'REM '",
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: 'REM ' } })
                }
              }
            ]
          })
        )
      }
      continue
    }

    if (/^@?rem(?=$|\s|[/.,;:=])/i.test(trimmed)) continue

    nonEmptyCodeLines++

    // Track `setlocal` / `endlocal` balance
    if (/^@?setlocal(?=$|\s)/i.test(trimmed)) {
      setlocalDepth++
      setlocalCount++
      setlocalPositions.push(lineObj.from + (t.length - t.trimStart().length))
    } else if (/^@?endlocal(?=$|\s)/i.test(trimmed)) {
      if (setlocalDepth === 0) {
        const idx = t.search(/\bendlocal\b/i)
        out.push(
          makeDiag(state, {
            from: lineObj.from + Math.max(0, idx),
            to: lineObj.from + Math.max(0, idx) + 8,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-setlocal-imbalance',
            message: "'endlocal' has no matching preceding 'setlocal'"
          })
        )
      } else {
        setlocalDepth--
      }
    }

    // `bat-errorlevel-in-block`: `%ERRORLEVEL%` inside `( ... )` expands to stale value before block executes
    if (parenStack.length > 0) {
      const errLvlRe = /%errorlevel%/gi
      let elm: RegExpExecArray | null
      while ((elm = errLvlRe.exec(t)) !== null) {
        const from = lineObj.from + elm.index
        out.push(
          makeDiag(state, {
            from,
            to: from + elm[0].length,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-errorlevel-in-block',
            message: "'%ERRORLEVEL%' inside a '( ... )' block expands before the block runs; use '!ERRORLEVEL!' (with EnableDelayedExpansion) or 'if errorlevel 1'",
            actions: [
              {
                name: "Use '!ERRORLEVEL!'",
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: '!ERRORLEVEL!' } })
                }
              }
            ]
          })
        )
      }
    }

    // `bat-for-f-usebackq`: `for /f "..." %%i in ("path with spaces")` without `usebackq` treats `"..."` as literal string!
    const forFM = /\bfor\s+\/f\s+"([^"]*)"\s+%%[A-Za-z]\s+in\s*\(\s*"([^"\r\n]+)"\s*\)/i.exec(t)
    if (forFM && !/\busebackq\b/i.test(forFM[1])) {
      const targetStr = forFM[2]
      if (/[\\/]|%[A-Za-z0-9_~.-]+%|\.[A-Za-z0-9]{1,5}$/.test(targetStr)) {
        const optIdx = t.indexOf(forFM[1], forFM.index)
        out.push(
          makeDiag(state, {
            from: lineObj.from + forFM.index,
            to: lineObj.from + forFM.index + forFM[0].length,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-for-f-usebackq',
            message: `Without 'usebackq', 'for /f' treats "${targetStr}" as a literal string instead of a file path`,
            actions: [
              {
                name: "Add 'usebackq' option",
                apply(view) {
                  const ins = lineObj.from + optIdx
                  const prefix = forFM[1].trim() ? 'usebackq ' : 'usebackq'
                  view.dispatch({ changes: { from: ins, to: ins, insert: prefix } })
                }
              }
            ]
          })
        )
      }
    }

    // `bat-unquoted-var-path`: unquoted `%VAR%\sub` in file commands (`cd`, `copy`, `xcopy`, `move`, `del`, `rd`, `mkdir`, `type`, `call`)
    const fileCmdM = /^\s*@?(?:cd|chdir|pushd|copy|xcopy|move|del|erase|rd|rmdir|md|mkdir|type|call)\b(.*)$/i.exec(t)
    if (fileCmdM) {
      const restOff = t.length - fileCmdM[1].length
      const varPathRe = /(%[A-Za-z_][A-Za-z0-9_.-]*%[\\/][^\s"&|<>()]*)/g
      let vpm: RegExpExecArray | null
      while ((vpm = varPathRe.exec(fileCmdM[1])) !== null) {
        const absCol = restOff + vpm.index
        let inQ = false
        for (let k = 0; k < absCol; k++) if (t[k] === '"') inQ = !inQ
        if (inQ) continue
        const rawTok = vpm[1]
        out.push(
          makeDiag(state, {
            from: lineObj.from + absCol,
            to: lineObj.from + absCol + rawTok.length,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-unquoted-var-path',
            message: `Unquoted path '${rawTok}' breaks if the expanded variable contains spaces`,
            actions: [
              {
                name: `Quote as "${rawTok}"`,
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: `"${rawTok}"` } })
                }
              }
            ]
          })
        )
      }
    }

    // Skip paren counting on `echo` / `echo.` / `title` / `set /p` lines so text like
    // `echo 1) Build` or `echo (step 1` never breaks paren depth or triggers false block errors.
    const skipParenCount =
      /^@?(?:echo(?=$|[\s./\\:,;=+[\]])|title(?=$|\s)|set\s+\/p\b)/i.test(trimmed)

    if (skipParenCount) {
      processBatchSegment(t, lineObj.from)
    } else {
      // Scan parens and command separators (`&`, `&&`, `|`, `||`) respecting `"..."` and `^` escapes
      let segStart = 0
      let inQuotes = false
      for (let i = 0; i <= t.length; i++) {
        const atEnd = i === t.length
        const c = atEnd ? '' : t[i]
        if (!atEnd) {
          if (c === '^' && !inQuotes) {
            i++
            continue
          }
          if (c === '"') {
            inQuotes = !inQuotes
            continue
          }
          if (inQuotes) continue
        }
        if (atEnd || c === '(' || c === ')' || c === '&' || c === '|') {
          if (i > segStart) {
            processBatchSegment(t.slice(segStart, i), lineObj.from + segStart)
          }
          if (c === '(') {
            const isLoop = /\bdo\s*$/i.test(t.slice(0, i))
            parenStack.push({
              openPos: lineObj.from + i,
              isLoop,
              modifiedVars: new Set(),
              loopReads: []
            })
          } else if (c === ')') {
            if (parenStack.length === 0) {
              out.push(
                makeDiag(state, {
                  from: lineObj.from + i,
                  to: lineObj.from + i + 1,
                  severity: 'error',
                  source: 'batch',
                  ruleId: 'bat-syntax-unclosed',
                  message: 'Unmatched closing ")" in Batch script'
                })
              )
            } else {
              const closed = parenStack.pop()!
              if (closed.isLoop) {
                flushLoopReads(closed)
              }
            }
          } else if ((c === '&' && t[i + 1] === '&') || (c === '|' && t[i + 1] === '|')) {
            i++
          }
          segStart = i + 1
        }
      }
    }

    // Track `if defined VAR` / `if exist "%VAR%"` guards for `bat-dangerous-delete`
    const guardM = /\bif\s+(?:not\s+)?(?:defined\s+([A-Za-z_][A-Za-z0-9_.-]*)|exist\s+"?%([A-Za-z_][A-Za-z0-9_.-]*)%)/i.exec(t)
    if (guardM) {
      const gv = (guardM[1] || guardM[2] || '').toLowerCase()
      if (gv) clearedOrGuardedVars.add(gv)
    }

    // `bat-set-spaces`: `set a = b` (NOT `set /a`, NOT `set "a=b"`)
    const setSpacesM = /^(\s*@?set\s+(?:\/p\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)([ \t]+)=([ \t]*)(.*)$/i.exec(t)
    if (setSpacesM && !/^\s*@?set\s+\/a\b/i.test(t)) {
      const vName = setSpacesM[2]
      const val = setSpacesM[5].trim()
      const start = lineObj.from + t.search(/\bset\b/i)
      const isP = /\/p\b/i.test(setSpacesM[1])
      const replacement = isP ? `set /p "${vName}=${val}"` : `set "${vName}=${val}"`
      out.push(
        makeDiag(state, {
          from: start,
          to: lineObj.to,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-set-spaces',
          message: `Spaces around '=' in 'set ${vName} = ...' become part of the variable name and value`,
          actions: [
            {
              name: `Use '${replacement}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: replacement } })
              }
            }
          ]
        })
      )
    }

    // `bat-unquoted-if-var`: `if [/i] [not] %var%==val`
    const ifUnquotedRe = /\bif\s+(?:\/i\s+)?(?:not\s+)?(%[A-Za-z0-9_~.-]+%|%[0-9]|![A-Za-z0-9_.-]+!)\s*(==|equ|neq|lss|leq|gtr|geq)\s*([^\s("][^\s)&|]*)/i
    const ium = ifUnquotedRe.exec(t)
    if (ium) {
      const lhs = ium[1]
      const op = ium[2]
      const rhs = ium[3]
      const lhsIdx = t.indexOf(lhs, ium.index)
      const rhsIdx = t.indexOf(rhs, lhsIdx + lhs.length)
      const spanFrom = lineObj.from + lhsIdx
      const spanTo = lineObj.from + rhsIdx + rhs.length
      const quoted = op === '==' ? `"${lhs}"=="${rhs}"` : `"${lhs}" ${op} "${rhs}"`
      out.push(
        makeDiag(state, {
          from: spanFrom,
          to: spanTo,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-unquoted-if-var',
          message: `Unquoted variable '${lhs}' in 'if' comparison fails with a syntax error if empty or containing spaces`,
          actions: [
            {
              name: `Quote both sides: ${quoted}`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: quoted } })
              }
            }
          ]
        })
      )
    }

    // `bat-unquoted-dp0`: unquoted `%~dp0` / `%~f0` / `%~dp1` outside quotes
    const dpRe = /%~[fdpnxsatz$]*[0-9]/gi
    let dpm: RegExpExecArray | null
    while ((dpm = dpRe.exec(t)) !== null) {
      let insideQ = false
      for (let k = 0; k < dpm.index; k++) {
        if (t[k] === '"') insideQ = !insideQ
      }
      if (insideQ) continue
      // Allow inside `echo ...` text
      if (/^\s*@?echo\b/i.test(t)) continue
      // Extend to full path token attached to %~dp0
      let tokEnd = dpm.index + dpm[0].length
      while (tokEnd < t.length && !/[\s&|<>()"]/.test(t[tokEnd])) tokEnd++
      const rawTok = t.slice(dpm.index, tokEnd)
      out.push(
        makeDiag(state, {
          from: lineObj.from + dpm.index,
          to: lineObj.from + tokEnd,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-unquoted-dp0',
          message: `Unquoted '${rawTok}' breaks when the path contains spaces`,
          actions: [
            {
              name: `Quote as "${rawTok}"`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: `"${rawTok}"` } })
              }
            }
          ]
        })
      )
    }

    // `bat-if-errorlevel-zero`: `if errorlevel 0` (always true because errorlevel N means >= N!)
    const errZeroM = /\bif\s+(?:not\s+)?errorlevel\s+0(?=$|\s|\()/i.exec(t)
    if (errZeroM) {
      const isNot = /\bnot\b/i.test(errZeroM[0])
      const replacement = isNot ? 'if %ERRORLEVEL% neq 0' : 'if %ERRORLEVEL% equ 0'
      out.push(
        makeDiag(state, {
          from: lineObj.from + errZeroM.index,
          to: lineObj.from + errZeroM.index + errZeroM[0].length,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-if-errorlevel-zero',
          message: "'if errorlevel 0' checks 'ERRORLEVEL >= 0' (always true for non-negative exit codes); compare '%ERRORLEVEL% equ 0' instead",
          actions: [
            {
              name: `Use '${replacement}'`,
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: replacement } })
              }
            }
          ]
        })
      )
    }

    // `bat-missing-call`: invoking another `.bat` / `.cmd` script without `call`
    const batCallM = /^(\s*@?)(?!(?:call|start|cmd|echo|rem|set|if|for|del|copy|move|xcopy|robocopy|type|find|findstr)\b)((?:"[^"\r\n]+\.(?:bat|cmd)"|[^\s&|<>()]+\.(?:bat|cmd)))(?=$|\s)/i.exec(
      t
    )
    if (batCallM) {
      const targetStart = lineObj.from + batCallM[1].length
      out.push(
        makeDiag(state, {
          from: targetStart,
          to: targetStart + batCallM[2].length,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-missing-call',
          message: `Invoking '${batCallM[2]}' without 'call' transfers control permanently and never returns to this script`,
          actions: [
            {
              name: "Prefix with 'call '",
              apply(view, from) {
                view.dispatch({ changes: { from, to: from, insert: 'call ' } })
              }
            }
          ]
        })
      )
    }

    // `bat-unresolved-label`: `goto target` or `call :target`
    const jumpRe = /\b(goto|call)\s+(:?)([A-Za-z0-9_.-]+)/gi
    let jm: RegExpExecArray | null
    while ((jm = jumpRe.exec(t)) !== null) {
      const cmd = jm[1].toLowerCase()
      if (cmd === 'call' && !jm[2]) continue
      const target = jm[3]
      const targetLower = target.toLowerCase()
      if (targetLower === 'eof' || target.includes('%') || target.includes('!')) continue
      if (!labels.has(targetLower)) {
        const lblStart = lineObj.from + jm.index + jm[0].length - target.length
        const closest = findClosestMatch(target, [...labels.values()].map((l) => l.name), 3)
        out.push(
          makeDiag(state, {
            from: lblStart,
            to: lblStart + target.length,
            severity: 'error',
            source: 'batch',
            ruleId: 'bat-unresolved-label',
            message: closest
              ? `Label ':${target}' is not defined in this script (did you mean ':${closest}'?)`
              : `Label ':${target}' is not defined in this script`,
            actions: closest
              ? [
                  {
                    name: `Change to '${closest}'`,
                    apply(view, from, to) {
                      view.dispatch({ changes: { from, to, insert: closest } })
                    }
                  }
                ]
              : undefined
          })
        )
      }
    }

    // `bat-for-single-percent`: `for ... %i in (...)` instead of `%%i` inside a batch script!
    const forSingleM = /\bfor\b(?:[^(\r\n]*?)(?<!%)(%[A-Za-z])\s+in\b/i.exec(t)
    if (forSingleM) {
      const varIdx = t.indexOf(forSingleM[1], forSingleM.index)
      const from = lineObj.from + varIdx
      out.push(
        makeDiag(state, {
          from,
          to: from + 2,
          severity: 'error',
          source: 'batch',
          ruleId: 'bat-for-single-percent',
          message: `Batch files require double percent '%${forSingleM[1]}' in 'for' loops (single '${forSingleM[1]}' only works interactively)`,
          actions: [
            {
              name: `Change '${forSingleM[1]}' to '%${forSingleM[1]}'`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: `%${forSingleM[1]}` } })
              }
            }
          ]
        })
      )
    }

    // `bat-cd-missing-d`: `cd C:\...` or `cd D:\...` without `/d`
    const cdM = /\b(?:cd|chdir)\s+(?!\/d\b)("?[A-Za-z]:[\\/][^&\r\n]*)/i.exec(t)
    if (cdM) {
      const cmdEnd = lineObj.from + cdM.index + (cdM[0].toLowerCase().startsWith('chdir') ? 5 : 2)
      out.push(
        makeDiag(state, {
          from: lineObj.from + cdM.index,
          to: lineObj.from + cdM.index + cdM[0].length,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-cd-missing-d',
          message: "Use 'cd /d' when changing to a path with a drive letter so the active drive switches too",
          actions: [
            {
              name: "Insert '/d'",
              apply(view) {
                view.dispatch({ changes: { from: cmdEnd, to: cmdEnd, insert: ' /d' } })
              }
            }
          ]
        })
      )
    }

    // `bat-dangerous-delete`: `rd /s /q` / `rmdir /s /q` / `del /f /s /q` targeting root or unguarded variable
    const delM = /\b(?:rd|rmdir|del|erase)\s+(?:\/[a-z]\s+)*([^\r\n&|]+)/i.exec(t)
    if (delM && /\/s\b/i.test(delM[0])) {
      const target = delM[1].trim()
      const bareVarM = /^"?%([A-Za-z_][A-Za-z0-9_.-]*)%\\?"?$/.exec(target)
      const isRootDanger = /^"?(?:[A-Za-z]:)?\\"?$|^"?%(?:SystemRoot|WINDIR|SystemDrive)%\\?"?$/i.test(target)
      if (isRootDanger || (bareVarM && !clearedOrGuardedVars.has(bareVarM[1].toLowerCase()))) {
        out.push(
          makeDiag(state, {
            from: lineObj.from + delM.index,
            to: lineObj.from + delM.index + delM[0].length,
            severity: 'warning',
            source: 'batch',
            ruleId: 'bat-dangerous-delete',
            message: isRootDanger
              ? `Dangerous recursive delete targeting '${target}'`
              : `Recursive delete on unguarded variable '${target}'; guard with 'if defined ${bareVarM![1]}' first`
          })
        )
      }
    }

    // `bat-deprecated-wmic`
    const wmicM = /(?:^|[\s&|(@])(wmic)(?=$|\s)/i.exec(t)
    if (wmicM) {
      const start = lineObj.from + wmicM.index + wmicM[0].indexOf(wmicM[1])
      out.push(
        makeDiag(state, {
          from: start,
          to: start + 4,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-deprecated-wmic',
          deprecated: true,
          message: "'wmic' is deprecated and removed in Windows 11 24H2+; use PowerShell 'Get-CimInstance' instead"
        })
      )
    }
  }

  for (let k = parenStack.length - 1; k >= 0; k--) {
    out.push(
      makeDiag(state, {
        from: parenStack[k].openPos,
        to: parenStack[k].openPos + 1,
        severity: 'error',
        source: 'batch',
        ruleId: 'bat-syntax-unclosed',
        message: 'Unclosed "(" block in Batch script'
      })
    )
  }

  if (hasNonAscii && !hasChcpUtf8 && !chcpHintReported && doc.lines > 0) {
    chcpHintReported = true
    const line1 = doc.line(1)
    out.push(
      makeDiag(state, {
        from: line1.from,
        to: Math.min(line1.to, line1.from + 30),
        severity: 'hint',
        source: 'batch',
        ruleId: 'bat-chcp-utf8-hint',
        message: "Script contains non-ASCII characters without 'chcp 65001'; console output may appear garbled",
        actions: [
          {
            name: "Insert 'chcp 65001 >nul'",
            apply(view) {
              view.dispatch({ changes: { from: 0, to: 0, insert: '@chcp 65001 >nul\n' } })
            }
          }
        ]
      })
    )
  }

  // `bat-missing-echo-off`: multi-line script without `@echo off`
  if (!hasEchoOff && nonEmptyCodeLines >= 4 && doc.lines > 0) {
    const line1 = doc.line(1)
    out.push(
      makeDiag(state, {
        from: line1.from,
        to: Math.min(line1.to, line1.from + 30),
        severity: 'hint',
        source: 'batch',
        ruleId: 'bat-missing-echo-off',
        message: "Consider adding '@echo off' at the top of the Batch script to suppress command echoing",
        actions: [
          {
            name: "Insert '@echo off'",
            apply(view) {
              view.dispatch({ changes: { from: 0, to: 0, insert: '@echo off\n' } })
            }
          }
        ]
      })
    )
  }

  // `bat-setlocal-imbalance` (unclosed `setlocal`)
  if (setlocalDepth > 0 && setlocalPositions.length > 0 && setlocalCount > 1) {
    const pos = setlocalPositions[setlocalPositions.length - 1]
    out.push(
      makeDiag(state, {
        from: pos,
        to: pos + 8,
        severity: 'info',
        source: 'batch',
        ruleId: 'bat-setlocal-imbalance',
        message: `${setlocalDepth} 'setlocal' block(s) without matching 'endlocal'`
      })
    )
  }

  // Scope-backed Batch rules: unused labels, unused `set` vars, and undefined `%VAR%` typos!
  const declaredVarNames: string[] = []
  const declaredVarSet = new Set<string>()
  for (const b of analysis.bindings) {
    if (b.kind === 'variable' && !b.name.startsWith('%%')) {
      declaredVarNames.push(b.name)
      declaredVarSet.add(b.name.toLowerCase())
      if (
        b.references.length === 0 &&
        !b.name.startsWith('_') &&
        !BAT_KNOWN_ENV_VARS.has(b.name.toLowerCase())
      ) {
        out.push(
          makeDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: 'hint',
            source: 'batch',
            ruleId: 'bat-unused-var',
            unnecessary: true,
            message: `Variable '${b.name}' is set but never referenced in this script`
          })
        )
      }
    } else if (b.kind === 'label') {
      const lowerName = b.name.toLowerCase()
      if (
        b.references.length === 0 &&
        lowerName !== 'main' &&
        lowerName !== 'start' &&
        lowerName !== 'eof'
      ) {
        out.push(
          makeDiag(state, {
            from: b.declFrom,
            to: b.declTo,
            severity: 'hint',
            source: 'batch',
            ruleId: 'bat-unused-label',
            unnecessary: true,
            message: `Label ':${b.name}' is never targeted by 'goto' or 'call'`
          })
        )
      }
    }
  }

  if (declaredVarNames.length > 0) {
    const reportedUndef = new Set<string>()
    const refRe = /([%!])([A-Za-z_][A-Za-z0-9_.-]*)(?::[^%!\r\n]+)?\1/g
    let rm: RegExpExecArray | null
    while ((rm = refRe.exec(slice)) !== null) {
      const delim = rm[1]
      const vName = rm[2]
      const vKey = vName.toLowerCase()
      if (declaredVarSet.has(vKey) || BAT_KNOWN_ENV_VARS.has(vKey) || reportedUndef.has(vKey)) continue
      if (isInComment(analysis, rm.index)) continue
      const closest = findClosestMatch(vName, declaredVarNames, 2)
      if (!closest) continue
      reportedUndef.add(vKey)
      out.push(
        makeDiag(state, {
          from: rm.index,
          to: rm.index + rm[0].length,
          severity: 'warning',
          source: 'batch',
          ruleId: 'bat-undefined-var',
          message: `Variable '${delim}${vName}${delim}' is not set in this script (did you mean '${delim}${closest}${delim}'?)`,
          actions: [
            {
              name: `Change to '${delim}${closest}${delim}'`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: `${delim}${closest}${delim}` } })
              }
            }
          ]
        })
      )
    }
  }
}

// ── 3. VBScript & WSF Static Linter ──────────────────────────────────────────

const VBS_RESERVED_AND_BUILTINS = new Set([
  'option', 'explicit', 'dim', 'redim', 'preserve', 'const', 'set', 'let', 'call',
  'sub', 'function', 'class', 'property', 'get', 'end', 'if', 'then', 'else', 'elseif',
  'select', 'case', 'for', 'to', 'step', 'each', 'in', 'next', 'do', 'while', 'until',
  'loop', 'wend', 'with', 'exit', 'on', 'error', 'resume', 'goto', 'public', 'private',
  'default', 'byval', 'byref', 'new', 'erase', 'execute', 'executeglobal', 'eval',
  'randomize', 'and', 'or', 'not', 'xor', 'eqv', 'imp', 'mod', 'is', 'rem', 'stop',
  'true', 'false', 'nothing', 'null', 'empty', 'me',
  'wscript', 'err', 'regexp', 'dictionary', 'createobject', 'getobject', 'getref',
  'msgbox', 'inputbox', 'len', 'mid', 'left', 'right', 'instr', 'instrrev', 'replace',
  'split', 'join', 'trim', 'ltrim', 'rtrim', 'ucase', 'lcase', 'strcomp', 'strreverse',
  'space', 'string', 'chr', 'chrw', 'asc', 'ascw', 'now', 'date', 'time', 'timer',
  'dateadd', 'datediff', 'datepart', 'dateserial', 'datevalue', 'year', 'month', 'day',
  'hour', 'minute', 'second', 'weekday', 'weekdayname', 'monthname', 'formatdatetime',
  'formatnumber', 'formatcurrency', 'formatpercent', 'cstr', 'cint', 'clng', 'cdbl',
  'csng', 'cbool', 'cbyte', 'ccur', 'cdate', 'hex', 'oct', 'int', 'fix', 'abs', 'round',
  'sqr', 'sgn', 'rnd', 'exp', 'log', 'sin', 'cos', 'tan', 'atn', 'isarray', 'isdate',
  'isempty', 'isnull', 'isnumeric', 'isobject', 'typename', 'vartype', 'array',
  'lbound', 'ubound', 'filter', 'scriptengine', 'rgb', 'escape', 'unescape', 'cscript'
])

function stripVbsCommentAndStrings(line: string): string {
  let out = ''
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inStr) {
      out += ' '
      if (c === '"') {
        if (line[i + 1] === '"') {
          out += ' '
          i++
          continue
        }
        inStr = false
      }
      continue
    }
    if (c === '"') {
      inStr = true
      out += ' '
      continue
    }
    if (c === "'") break
    if (
      (c === 'r' || c === 'R') &&
      (i === 0 || /[\s:]/.test(line[i - 1])) &&
      /^rem(?=$|[\s:])/i.test(line.slice(i, i + 5))
    ) {
      break
    }
    out += c
  }
  return out
}

function stripVbsCommentOnly(line: string): string {
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inStr) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          i++
          continue
        }
        inStr = false
      }
      continue
    }
    if (c === '"') {
      inStr = true
      continue
    }
    if (c === "'") return line.slice(0, i)
    if (
      (c === 'r' || c === 'R') &&
      (i === 0 || /[\s:]/.test(line[i - 1])) &&
      /^rem(?=$|[\s:])/i.test(line.slice(i, i + 5))
    ) {
      return line.slice(0, i)
    }
  }
  return line
}

function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    else if (c === ',' && depth === 0) {
      parts.push(s.slice(start, i))
      start = i + 1
    }
  }
  parts.push(s.slice(start))
  return parts
}

function lintVBScriptChunk(
  state: EditorState,
  chunkText: string,
  baseOffset: number,
  out: SemanticDiagnostic[]
): void {
  const rawLines = chunkText.split('\n')
  const lineOffsets: number[] = []
  let acc = baseOffset
  for (const rl of rawLines) {
    lineOffsets.push(acc)
    acc += rl.length + 1
  }

  let hasOptionExplicit = false
  let hasOnErrorResumeNext = false
  let onErrorPos: { from: number; to: number } | null = null
  let hasOnErrorGoto0OrErrCheck = false

  // Track declared identifiers & fixed-size arrays (`Dim arr(10)`)
  const declared = new Map<string, { name: string; from: number; to: number; kind: string; isPrivate: boolean; refCount: number }>()
  const fixedArrays = new Map<string, { name: string; from: number; to: number }>()

  // Block nesting stack for `vbs-unclosed-block`
  const blockStack: Array<{ kind: string; from: number; to: number }> = []

  // First pass: Option Explicit, declarations, blocks, statement-level rules
  let continuedLine = ''
  let continuedStartIdx = 0

  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawLine = rawLines[idx].replace(/\r$/, '')
    const codeOnly = stripVbsCommentAndStrings(rawLine)
    const noComments = stripVbsCommentOnly(rawLine)
    const trimCode = codeOnly.trim()

    // `vbs-hardcoded-secret`: check comment-stripped code once per line so `' password = "..."` never fires.
    const vbsSecretRe = /\b([A-Za-z_]\w*)\s*=\s*"((?:""|[^"\r\n])+)"/gi
    let vbsSecretM: RegExpExecArray | null
    while ((vbsSecretM = vbsSecretRe.exec(noComments)) !== null) {
      if (codeOnly[vbsSecretM.index] === ' ') continue
      if (!isSecretVarName(vbsSecretM[1]) || vbsSecretM[2].trim().length === 0) continue
      const sFrom = lineOffsets[idx] + vbsSecretM.index
      out.push(
        makeDiag(state, {
          from: sFrom,
          to: sFrom + vbsSecretM[0].length,
          severity: 'warning',
          source: 'vbscript',
          ruleId: 'vbs-hardcoded-secret',
          message: `Hardcoded plaintext secret assigned to '${vbsSecretM[1]}'`
        })
      )
    }

    if (continuedLine) {
      continuedLine += ' ' + trimCode
    } else {
      continuedLine = trimCode
      continuedStartIdx = idx
    }

    // Handle `_` line continuation
    if (/(?:^|\s)_$/.test(trimCode)) {
      continuedLine = continuedLine.replace(/_$/, '').trimEnd()
      continue
    }

    const logicalLine = continuedLine
    const lineStart = lineOffsets[continuedStartIdx]
    const rawFirst = rawLines[continuedStartIdx].replace(/\r$/, '')
    continuedLine = ''

    if (!logicalLine) continue

    // Split `:` statement separators (safe since strings/comments are already blanked in `logicalLine`)
    const statements = logicalLine.split(':').map((s) => s.trim()).filter(Boolean)

    for (let si = 0; si < statements.length; si++) {
      const stmt = statements[si]
      if (/^option\s+explicit\b/i.test(stmt)) {
        hasOptionExplicit = true
        continue
      }
      if (/^on\s+error\s+resume\s+next\b/i.test(stmt)) {
        hasOnErrorResumeNext = true
        if (!onErrorPos) {
          const i = rawFirst.toLowerCase().indexOf('on error')
          onErrorPos = { from: lineStart + Math.max(0, i), to: lineStart + rawFirst.length }
        }
        continue
      }
      if (/^on\s+error\s+goto\s+0\b/i.test(stmt) || /\berr\.number\b/i.test(stmt)) {
        hasOnErrorGoto0OrErrCheck = true
      }

      // ── Block open / close tracking ──
      const openBlockFrom = lineStart + (rawFirst.length - rawFirst.trimStart().length)
      const openBlockTo = lineStart + rawFirst.length

      if (/^end\s+(if|sub|function|class|property|select|with)\b/i.test(stmt)) {
        const kw = /^end\s+(if|sub|function|class|property|select|with)\b/i.exec(stmt)![1].toLowerCase()
        if (blockStack.length > 0 && blockStack[blockStack.length - 1].kind === kw) {
          blockStack.pop()
        } else {
          out.push(
            makeDiag(state, {
              from: openBlockFrom,
              to: openBlockTo,
              severity: 'error',
              source: 'vbscript',
              ruleId: 'vbs-unclosed-block',
              message: `Unexpected 'End ${kw[0].toUpperCase() + kw.slice(1)}' without matching opening block`
            })
          )
        }
        continue
      }
      if (/^next(?:\s|$)/i.test(stmt)) {
        if (blockStack.length > 0 && blockStack[blockStack.length - 1].kind === 'for') {
          blockStack.pop()
        }
        continue
      }
      if (/^loop(?:\s|$)/i.test(stmt)) {
        if (blockStack.length > 0 && blockStack[blockStack.length - 1].kind === 'do') {
          blockStack.pop()
        }
        continue
      }
      if (/^wend(?:\s|$)/i.test(stmt)) {
        if (blockStack.length > 0 && blockStack[blockStack.length - 1].kind === 'while') {
          blockStack.pop()
        }
        continue
      }

      // Multi-line `If cond Then` (NEVER flag single-line `If x Then y` or `If cond Then : a = 1 : b = 2`!)
      if (/^if\b/i.test(stmt) && /\bthen\s*$/i.test(stmt)) {
        const isInlineColonIf = si < statements.length - 1 || /\bthen\s*:/i.test(logicalLine)
        if (!isInlineColonIf) {
          blockStack.push({ kind: 'if', from: openBlockFrom, to: openBlockTo })
        }
      } else if (/^select\s+case\b/i.test(stmt)) {
        blockStack.push({ kind: 'select', from: openBlockFrom, to: openBlockTo })
      } else if (/^for\b/i.test(stmt)) {
        blockStack.push({ kind: 'for', from: openBlockFrom, to: openBlockTo })
        const fm = /^for\s+(?:each\s+)?([A-Za-z_]\w*)\b/i.exec(stmt)
        if (fm) {
          const k = fm[1].toLowerCase()
          if (!declared.has(k)) {
            declared.set(k, { name: fm[1], from: openBlockFrom, to: openBlockTo, kind: 'for', isPrivate: false, refCount: 1 })
          }
        }
      } else if (/^do(?:\s|$)/i.test(stmt)) {
        blockStack.push({ kind: 'do', from: openBlockFrom, to: openBlockTo })
      } else if (/^while\b/i.test(stmt)) {
        blockStack.push({ kind: 'while', from: openBlockFrom, to: openBlockTo })
      } else if (/^with\b/i.test(stmt)) {
        blockStack.push({ kind: 'with', from: openBlockFrom, to: openBlockTo })
      } else if (/^class\s+([A-Za-z_]\w*)/i.test(stmt)) {
        const cm = /^class\s+([A-Za-z_]\w*)/i.exec(stmt)!
        blockStack.push({ kind: 'class', from: openBlockFrom, to: openBlockTo })
        declared.set(cm[1].toLowerCase(), { name: cm[1], from: openBlockFrom, to: openBlockTo, kind: 'class', isPrivate: false, refCount: 1 })
      } else if (/^(?:(public|private)\s+)?(?:default\s+)?(sub|function|property\s+(?:get|let|set))\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?/i.test(stmt)) {
        const pm = /^(?:(public|private)\s+)?(?:default\s+)?(sub|function|property\s+(?:get|let|set))\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?/i.exec(stmt)!
        const vis = (pm[1] || 'public').toLowerCase()
        const bKind = pm[2].toLowerCase().startsWith('property') ? 'property' : pm[2].toLowerCase()
        blockStack.push({ kind: bKind, from: openBlockFrom, to: openBlockTo })
        const pName = pm[3]
        const pIdx = rawFirst.indexOf(pName)
        declared.set(pName.toLowerCase(), {
          name: pName,
          from: lineStart + Math.max(0, pIdx),
          to: lineStart + Math.max(0, pIdx) + pName.length,
          kind: bKind,
          isPrivate: vis === 'private',
          refCount: 0
        })
        if (pm[4]) {
          for (const seg of pm[4].split(',')) {
            const pn = seg.trim().replace(/^(?:byval|byref)\s+/i, '').replace(/\(\s*\)$/, '').trim()
            if (/^[A-Za-z_]\w*$/.test(pn)) {
              declared.set(pn.toLowerCase(), { name: pn, from: openBlockFrom, to: openBlockTo, kind: 'param', isPrivate: false, refCount: 1 })
            }
          }
        }
      }

      // ── `Dim` / `Const` / `ReDim` declarations & `vbs-redim-fixed-array` ──
      const dimM = /^(dim|public|private)\s+(.+)$/i.exec(stmt)
      if (dimM && !/^(?:public|private)\s+(?:default\s+)?(?:sub|function|property|const)\b/i.test(stmt)) {
        for (const seg of splitTopLevelCommas(dimM[2])) {
          const trimmedSeg = seg.trim()
          const nm = /^([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?/.exec(trimmedSeg)
          if (!nm) continue
          const vName = nm[1]
          const vIdx = rawFirst.indexOf(vName)
          const vFrom = lineStart + Math.max(0, vIdx)
          const vTo = vFrom + vName.length
          declared.set(vName.toLowerCase(), {
            name: vName,
            from: vFrom,
            to: vTo,
            kind: 'dim',
            isPrivate: true,
            refCount: 0
          })
          if (nm[2] !== undefined && nm[2].trim().length > 0) {
            fixedArrays.set(vName.toLowerCase(), { name: vName, from: vFrom, to: vTo })
          }
        }
        continue
      }

      const constM = /^(?:(?:public|private)\s+)?const\s+([A-Za-z_]\w*)\s*=/i.exec(stmt)
      if (constM) {
        const cName = constM[1]
        const cIdx = rawFirst.indexOf(cName)
        declared.set(cName.toLowerCase(), {
          name: cName,
          from: lineStart + Math.max(0, cIdx),
          to: lineStart + Math.max(0, cIdx) + cName.length,
          kind: 'const',
          isPrivate: /^private\b/i.test(stmt),
          refCount: 0
        })
      }

      const redimM = /^redim\s+(?:preserve\s+)?([A-Za-z_]\w*)\s*\(/i.exec(stmt)
      if (redimM) {
        const arrKey = redimM[1].toLowerCase()
        const fixed = fixedArrays.get(arrKey)
        if (fixed) {
          out.push(
            makeDiag(state, {
              from: openBlockFrom,
              to: openBlockTo,
              severity: 'error',
              source: 'vbscript',
              ruleId: 'vbs-redim-fixed-array',
              message: `Cannot 'ReDim' fixed-size array '${redimM[1]}'; declare it dynamically with 'Dim ${fixed.name}()'`,
              actions: [
                {
                  name: `Make dynamic 'Dim ${fixed.name}()'`,
                  apply(view) {
                    const declLine = view.state.doc.lineAt(fixed.from)
                    const m = new RegExp(`\\b${fixed.name}\\s*\\([^)]+\\)`, 'i').exec(declLine.text)
                    if (m) {
                      view.dispatch({
                        changes: {
                          from: declLine.from + m.index,
                          to: declLine.from + m.index + m[0].length,
                          insert: `${fixed.name}()`
                        }
                      })
                    }
                  }
                }
              ]
            })
          )
        } else if (!declared.has(arrKey)) {
          declared.set(arrKey, { name: redimM[1], from: openBlockFrom, to: openBlockTo, kind: 'dim', isPrivate: true, refCount: 1 })
        }
        continue
      }

      // ── `vbs-missing-set`: `fso = CreateObject(...)` / `GetObject(...)` / `New Foo` / `Nothing` without `Set` ──
      const missSetM =
        /^(?!set\b|if\b|elseif\b|while\b|until\b|case\b|for\b|const\b)([A-Za-z_][\w.]*)\s*=\s*(CreateObject\s*\(|GetObject\s*\(|New\s+[A-Za-z_]\w*|Nothing\b)/i.exec(
          stmt
        )
      if (missSetM) {
        const assignStart = rawFirst.indexOf(missSetM[1])
        const from = lineStart + Math.max(0, assignStart)
        out.push(
          makeDiag(state, {
            from,
            to: openBlockTo,
            severity: 'error',
            source: 'vbscript',
            ruleId: 'vbs-missing-set',
            message: `Object assignment to '${missSetM[1]}' requires the 'Set' keyword in VBScript`,
            actions: [
              {
                name: "Prefix with 'Set '",
                apply(view, f) {
                  view.dispatch({ changes: { from: f, to: f, insert: 'Set ' } })
                }
              }
            ]
          })
        )
      }

      // ── `vbs-nothing-equality`: `x = Nothing` or `x <> Nothing` (NOT `Set x = Nothing`!) ──
      if (!/^set\b/i.test(stmt)) {
        const nothingRe = /\b([A-Za-z_][\w.]*)\s*(=|<>)\s*Nothing\b/gi
        let nm: RegExpExecArray | null
        while ((nm = nothingRe.exec(stmt)) !== null) {
          const isNeq = nm[2] === '<>'
          const expr = nm[1]
          const replacement = isNeq ? `Not (${expr} Is Nothing)` : `${expr} Is Nothing`
          const relPos = rawFirst.toLowerCase().indexOf(nm[0].toLowerCase())
          const from = lineStart + Math.max(0, relPos)
          const to = from + nm[0].length
          out.push(
            makeDiag(state, {
              from,
              to,
              severity: 'error',
              source: 'vbscript',
              ruleId: 'vbs-nothing-equality',
              message: `Use '${replacement}' instead of '${nm[0]}' for object identity comparison in VBScript`,
              actions: [
                {
                  name: `Use '${replacement}'`,
                  apply(view, f, end) {
                    view.dispatch({ changes: { from: f, to: end, insert: replacement } })
                  }
                }
              ]
            })
          )
        }
      }

      // ── `vbs-null-equality`: `x = Null` or `x <> Null` in comparisons ──
      if (/^(?:if|elseif|while|until|do\s+(?:while|until))\b/i.test(stmt) || /<>\s*Null\b/i.test(stmt)) {
        const nullRe = /\b([A-Za-z_][\w.]*)\s*(=|<>)\s*Null\b/gi
        let nlm: RegExpExecArray | null
        while ((nlm = nullRe.exec(stmt)) !== null) {
          const isNeq = nlm[2] === '<>'
          const replacement = isNeq ? `Not IsNull(${nlm[1]})` : `IsNull(${nlm[1]})`
          const relPos = rawFirst.toLowerCase().indexOf(nlm[0].toLowerCase())
          const from = lineStart + Math.max(0, relPos)
          const to = from + nlm[0].length
          out.push(
            makeDiag(state, {
              from,
              to,
              severity: 'warning',
              source: 'vbscript',
              ruleId: 'vbs-null-equality',
              message: `Comparing with 'Null' always yields Null; use '${replacement}'`,
              actions: [
                {
                  name: `Use '${replacement}'`,
                  apply(view, f, end) {
                    view.dispatch({ changes: { from: f, to: end, insert: replacement } })
                  }
                }
              ]
            })
          )
        }
      }

      // ── `vbs-call-parens-error`: `MySub(a, b)` with 2+ args without `Call` or `=` ──
      const badCallM =
        /^(?!call\b|set\b|let\b|dim\b|redim\b|public\b|private\b|sub\b|function\b|property\b|if\b|elseif\b|while\b|until\b|case\b|for\b|erase\b|select\b|with\b|on\b|end\b|exit\b)([A-Za-z_][\w.]*)\s*\(([^()]*,[^()]*)\)\s*$/i.exec(
          stmt
        )
      if (badCallM) {
        const callee = badCallM[1]
        const rawCallIdx = rawFirst.toLowerCase().indexOf(callee.toLowerCase())
        const from = lineStart + Math.max(0, rawCallIdx)
        const openP = rawFirst.indexOf('(', Math.max(0, rawCallIdx) + callee.length)
        const closeP = rawFirst.lastIndexOf(')')
        const rawArgs = openP >= 0 && closeP > openP ? rawFirst.slice(openP + 1, closeP) : badCallM[2]
        const to = closeP >= 0 ? lineStart + closeP + 1 : openBlockTo
        out.push(
          makeDiag(state, {
            from,
            to,
            severity: 'error',
            source: 'vbscript',
            ruleId: 'vbs-call-parens-error',
            message: `Cannot use parentheses when calling Sub '${callee}' with multiple arguments unless prefixed with 'Call'`,
            actions: [
              {
                name: 'Remove parentheses',
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: `${callee} ${rawArgs}` } })
                }
              },
              {
                name: "Prefix with 'Call '",
                apply(view, f) {
                  view.dispatch({ changes: { from: f, to: f, insert: 'Call ' } })
                }
              }
            ]
          })
        )
      }

      // ── `vbs-unsafe-exec`: `Execute`, `ExecuteGlobal`, `Eval` ──
      const execM = /\b(ExecuteGlobal|Execute|Eval)\b/i.exec(stmt)
      if (execM) {
        const idxExec = rawFirst.toLowerCase().indexOf(execM[1].toLowerCase())
        out.push(
          makeDiag(state, {
            from: lineStart + Math.max(0, idxExec),
            to: lineStart + Math.max(0, idxExec) + execM[1].length,
            severity: 'warning',
            source: 'vbscript',
            ruleId: 'vbs-unsafe-exec',
            message: `Dynamic code execution via '${execM[1]}' poses a code-injection risk`
          })
        )
      }
    }
  }

  // Unclosed blocks remaining at EOF
  for (let k = blockStack.length - 1; k >= 0; k--) {
    const blk = blockStack[k]
    const label = blk.kind[0].toUpperCase() + blk.kind.slice(1)
    out.push(
      makeDiag(state, {
        from: blk.from,
        to: blk.to,
        severity: 'error',
        source: 'vbscript',
        ruleId: 'vbs-unclosed-block',
        message: `Unclosed VBScript '${label}' block`
      })
    )
  }

  // `vbs-missing-option-explicit`
  if (!hasOptionExplicit && chunkText.trim().length > 0) {
    const firstNonEmptyIdx = rawLines.findIndex((l) => l.trim().length > 0)
    const pos0 = firstNonEmptyIdx >= 0 ? lineOffsets[firstNonEmptyIdx] : baseOffset
    out.push(
      makeDiag(state, {
        from: pos0,
        to: pos0 + Math.min(30, (rawLines[Math.max(0, firstNonEmptyIdx)] ?? '').length),
        severity: 'warning',
        source: 'vbscript',
        ruleId: 'vbs-missing-option-explicit',
        message: "Missing 'Option Explicit'; undeclared variables and typos will silently create empty Variants",
        actions: [
          {
            name: "Insert 'Option Explicit'",
            apply(view) {
              view.dispatch({ changes: { from: baseOffset, to: baseOffset, insert: 'Option Explicit\n' } })
            }
          }
        ]
      })
    )
  }

  // `vbs-on-error-resume-next`
  if (hasOnErrorResumeNext && !hasOnErrorGoto0OrErrCheck && onErrorPos) {
    out.push(
      makeDiag(state, {
        from: onErrorPos.from,
        to: onErrorPos.to,
        severity: 'warning',
        source: 'vbscript',
        ruleId: 'vbs-on-error-resume-next',
        message: "'On Error Resume Next' without 'Err.Number' checks or 'On Error GoTo 0' silently ignores all runtime errors"
      })
    )
  }

  // Second pass: reference counts & `vbs-undeclared-var` (when Option Explicit is set)
  const reportedUndecl = new Set<string>()
  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawLine = rawLines[idx].replace(/\r$/, '')
    const codeOnly = stripVbsCommentAndStrings(rawLine)
    const idRe = /(?<![A-Za-z0-9_.])([A-Za-z_]\w*)/g
    let im: RegExpExecArray | null
    while ((im = idRe.exec(codeOnly)) !== null) {
      const tok = im[1]
      const lower = tok.toLowerCase()
      if (VBS_RESERVED_AND_BUILTINS.has(lower) || /^vb[a-z]/i.test(tok)) continue
      const absFrom = lineOffsets[idx] + im.index
      const entry = declared.get(lower)
      if (entry) {
        if (absFrom !== entry.from) entry.refCount++
      } else if (hasOptionExplicit && !reportedUndecl.has(lower)) {
        // Ensure not on a declaration line or `Dim`
        if (/^\s*(?:dim|redim|const|public|private|sub|function|class|property)\b/i.test(codeOnly)) continue
        reportedUndecl.add(lower)
        const closest = findClosestMatch(tok, [...declared.values()].map((d) => d.name), 2)
        const actions: Action[] = []
        if (closest) {
          actions.push({
            name: `Change to '${closest}'`,
            apply(view, f, end) {
              view.dispatch({ changes: { from: f, to: end, insert: closest } })
            }
          })
        }
        actions.push({
          name: `Declare 'Dim ${tok}'`,
          apply(view) {
            const line = view.state.doc.lineAt(absFrom)
            const lead = line.text.slice(0, line.text.length - line.text.trimStart().length)
            view.dispatch({ changes: { from: line.from, to: line.from, insert: `${lead}Dim ${tok}\n` } })
          }
        })
        out.push(
          makeDiag(state, {
            from: absFrom,
            to: absFrom + tok.length,
            severity: 'error',
            source: 'vbscript',
            ruleId: 'vbs-undeclared-var',
            message: closest
              ? `Undeclared variable '${tok}' under Option Explicit (did you mean '${closest}'?)`
              : `Undeclared variable '${tok}' under Option Explicit`,
            actions
          })
        )
      }
    }
  }

  // `vbs-unused-symbol`
  for (const d of declared.values()) {
    if (!d.isPrivate) continue
    if (d.refCount === 0 && !d.name.startsWith('_')) {
      out.push(
        makeDiag(state, {
          from: d.from,
          to: d.to,
          severity: 'hint',
          source: 'vbscript',
          ruleId: 'vbs-unused-symbol',
          unnecessary: true,
          message: `'${d.name}' is declared but never used`
        })
      )
    }
  }
}

function lintWsf(state: EditorState, text: string, out: SemanticDiagnostic[]): void {
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = scriptRe.exec(text)) !== null) {
    const attrs = m[1] || ''
    const langMatch = /\blanguage\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)
    const scriptLang = (langMatch?.[1] || 'vbscript').toLowerCase()
    if (!scriptLang.includes('vb')) continue
    let body = m[2]
    let offset = m.index + m[0].indexOf('>') + 1
    const cdataM = /^(\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*)$/.exec(body)
    if (cdataM) {
      offset += cdataM[1].length
      body = cdataM[2]
    }
    lintVBScriptChunk(state, body, offset, out)
  }
}

// ── 4. Bash / POSIX Shell Static Linter ──────────────────────────────────────

const SHELL_KNOWN_ENV_VARS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'TERM', 'LANG', 'LC_ALL',
  'LC_CTYPE', 'IFS', 'TMPDIR', 'EDITOR', 'VISUAL', 'PAGER', 'TZ', 'DISPLAY', 'XDG_CONFIG_HOME',
  'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'HOSTNAME', 'HOSTTYPE', 'OSTYPE', 'MACHTYPE',
  'RANDOM', 'LINENO', 'SECONDS', 'SHLVL', 'EUID', 'UID', 'GROUPS', 'PPID', 'REPLY',
  'OPTIND', 'OPTARG', 'OPTERR', 'PIPESTATUS', 'BASH', 'BASH_VERSION', 'BASH_SOURCE',
  'BASH_LINENO', 'FUNCNAME', 'DIRSTACK', 'HISTFILE', 'HISTSIZE', 'PS1', 'PS2', 'PS4',
  'PROMPT_COMMAND', 'COLUMNS', 'LINES', 'TMOUT', 'CI', 'DEBUG', 'NODE_ENV', 'GOPATH',
  'CARGO_HOME', 'RUSTUP_HOME', 'VIRTUAL_ENV', 'CONDA_DEFAULT_ENV', 'GITHUB_ACTIONS',
  'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH'
])

function isInSpans(spans: ReadonlyArray<[number, number]>, pos: number): boolean {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [s, e] = spans[mid]
    if (pos < s) hi = mid - 1
    else if (pos >= e) lo = mid + 1
    else return true
  }
  return false
}

function collectShellHeredocSpans(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis
): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const doc = state.doc
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const pending: Array<{ delim: string; stripTabs: boolean; bodyFrom: number }> = []
  const openerRe =
    /(?<!<)<<(?!<)(-?)[ \t]*(?:(['"])([^'"\r\n]+)\2|\\([^\s;|&()]+)|([A-Za-z_][A-Za-z0-9_.-]*))/g

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const t = lineObj.text

    if (pending.length > 0) {
      const cur = pending[0]
      const candidate = cur.stripTabs ? t.replace(/^\t+/, '') : t
      if (candidate === cur.delim) {
        spans.push([cur.bodyFrom, lineObj.to])
        pending.shift()
        if (pending.length > 0 && ln < doc.lines) {
          pending[0].bodyFrom = doc.line(ln + 1).from
        }
      }
      continue
    }

    openerRe.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = openerRe.exec(t)) !== null) {
      const absPos = lineObj.from + m.index
      if (isMasked(analysis, absPos) || isInComment(analysis, absPos) || isInString(analysis, absPos)) {
        continue
      }
      const delim = m[3] || m[4] || m[5]
      if (!delim) continue
      const stripTabs = m[1] === '-'
      const bodyFrom = ln < doc.lines ? doc.line(ln + 1).from : lineObj.to
      pending.push({ delim, stripTabs, bodyFrom })
    }
  }

  if (pending.length > 0) {
    spans.push([pending[0].bodyFrom, len])
  }
  return spans
}

function isShellAssignmentRhs(line: string, targetIdx: number): boolean {
  let inSingle = false
  let inDouble = false
  let wordStart = 0
  let cmdStart = 0
  for (let i = 0; i < targetIdx; i++) {
    const ch = line[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (inDouble) {
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === '{') {
      cmdStart = i + 1
      wordStart = i + 1
    } else if (ch === ' ' || ch === '\t') {
      wordStart = i + 1
    }
  }
  const wordPrefix = line.slice(wordStart, targetIdx)
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]+\])?\+?=/.test(wordPrefix)) {
    return false
  }
  const beforeWord = line.slice(cmdStart, wordStart).trim()
  if (!beforeWord) return true
  const tokens = beforeWord.match(/(?:"[^"]*"|'[^']*'|[^\s]+)/g) ?? []
  let sawAssignBuiltin = false
  for (const tok of tokens) {
    if (!sawAssignBuiltin && /^(?:then|do|else|elif)$/.test(tok)) continue
    if (/^(?:local|export|readonly|declare|typeset)$/.test(tok)) {
      sawAssignBuiltin = true
      continue
    }
    if (sawAssignBuiltin && /^-[A-Za-z]+$/.test(tok)) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]+\])?\+?=/.test(tok)) continue
    return false
  }
  return true
}

function isInsideShellArithmetic(line: string, targetIdx: number): boolean {
  const stack: Array<{ kind: 'arith' | 'cmdsub' | 'paren'; innerDepth: number }> = []
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < targetIdx; i++) {
    const ch = line[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
        continue
      }
      if (ch === '$' && line[i + 1] === '(' && line[i + 2] === '(') {
        stack.push({ kind: 'arith', innerDepth: 0 })
        i += 2
        continue
      }
      if (ch === '$' && line[i + 1] === '(') {
        stack.push({ kind: 'cmdsub', innerDepth: 0 })
        i++
        continue
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '$' && line[i + 1] === '(' && line[i + 2] === '(') {
      stack.push({ kind: 'arith', innerDepth: 0 })
      i += 2
      continue
    }
    if (ch === '$' && line[i + 1] === '(') {
      stack.push({ kind: 'cmdsub', innerDepth: 0 })
      i++
      continue
    }
    if (
      ch === '(' &&
      line[i + 1] === '(' &&
      (stack.length === 0 || stack[stack.length - 1].kind !== 'arith')
    ) {
      stack.push({ kind: 'arith', innerDepth: 0 })
      i++
      continue
    }
    if (ch === '(') {
      const top = stack[stack.length - 1]
      if (top && top.kind === 'arith') {
        top.innerDepth++
      } else {
        stack.push({ kind: 'paren', innerDepth: 0 })
      }
      continue
    }
    if (ch === ')') {
      const top = stack[stack.length - 1]
      if (!top) continue
      if (top.kind === 'arith') {
        if (top.innerDepth > 0) {
          top.innerDepth--
        } else if (line[i + 1] === ')') {
          stack.pop()
          i++
        }
      } else {
        stack.pop()
      }
    }
  }
  return stack.length > 0 && stack[stack.length - 1].kind === 'arith'
}

function lintShellSyntaxUnclosed(
  state: EditorState,
  text: string,
  analysis: ScopeAnalysis,
  heredocs: ReadonlyArray<[number, number]>,
  out: SemanticDiagnostic[]
): void {
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const doc = state.doc

  // Check unclosed quotes across lines (skipping heredoc bodies)
  let i = 0
  while (i < len) {
    if (isInSpans(heredocs, i)) {
      const span = heredocs.find(([s, e]) => i >= s && i < e)
      i = span ? span[1] : i + 1
      continue
    }
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i + 1)
      i = nl === -1 ? len : nl + 1
      continue
    }
    if (ch === "'" || ch === '"') {
      const start = i
      const q = ch
      i++
      let closed = false
      while (i < len) {
        if (q === '"' && text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === q) {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        out.push(
          makeDiag(state, {
            from: start,
            to: start + 1,
            severity: 'error',
            source: 'shell',
            ruleId: 'sh-syntax-unclosed',
            message: `Unclosed ${q === "'" ? 'single' : 'double'}-quoted string`
          })
        )
        return
      }
      continue
    }
    i++
  }

  // Check `if`/`fi`, `for|while|until`/`done`, `case`/`esac` balance (respecting strings, comments, heredocs, and command position)
  const kwStack: Array<{ open: string; expect: string; from: number; to: number }> = []
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    if (isInSpans(heredocs, lineObj.from)) continue
    const t = lineObj.text
    const toks = [...t.matchAll(/(?:^|[;&|({!)]\s*|\s)(if|fi|for|while|until|done|case|esac)(?=$|[\s;()|&])/g)]
    for (const m of toks) {
      const kw = m[1]
      const kwRel = (m.index ?? 0) + m[0].lastIndexOf(kw)
      const pos = lineObj.from + kwRel
      if (isInSpans(heredocs, pos) || isMasked(analysis, pos) || isInString(analysis, pos) || isInComment(analysis, pos)) {
        continue
      }
      const before = t.slice(0, kwRel).trimEnd()
      const inCmdPos =
        before === '' ||
        /[;&|({!)]$/.test(before) ||
        /(?:^|[\s;&|({!)])(?:then|do|else|elif|time)$/.test(before)
      if (!inCmdPos) continue
      if (kw === 'if') kwStack.push({ open: 'if', expect: 'fi', from: pos, to: pos + 2 })
      else if (kw === 'for' || kw === 'while' || kw === 'until') {
        kwStack.push({ open: kw, expect: 'done', from: pos, to: pos + kw.length })
      } else if (kw === 'case') {
        kwStack.push({ open: 'case', expect: 'esac', from: pos, to: pos + 4 })
      } else if (kw === 'fi' || kw === 'done' || kw === 'esac') {
        if (kwStack.length > 0 && kwStack[kwStack.length - 1].expect === kw) {
          kwStack.pop()
        } else {
          out.push(
            makeDiag(state, {
              from: pos,
              to: pos + kw.length,
              severity: 'error',
              source: 'shell',
              ruleId: 'sh-syntax-unclosed',
              message: `Unexpected '${kw}' without matching opening block`
            })
          )
        }
      }
    }
  }
  for (let k = kwStack.length - 1; k >= 0; k--) {
    const item = kwStack[k]
    out.push(
      makeDiag(state, {
        from: item.from,
        to: item.to,
        severity: 'error',
        source: 'shell',
        ruleId: 'sh-syntax-unclosed',
        message: `Unclosed '${item.open}' block (expected '${item.expect}')`
      })
    )
  }
}

function lintShell(
  state: EditorState,
  path: string,
  text: string,
  analysis: ScopeAnalysis,
  out: SemanticDiagnostic[]
): void {
  const doc = state.doc
  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = text.slice(0, len)
  const heredocs = collectShellHeredocSpans(state, slice, analysis)

  // 1. Structural check
  lintShellSyntaxUnclosed(state, slice, analysis, heredocs, out)

  const line1 = doc.line(1).text
  const hasShebang = line1.startsWith('#!')
  const isPosixSh = /^#!.*\b(?:\/sh|env\s+sh)\b/.test(line1)
  const base = basename(path).toLowerCase()
  const isDotfile = base.startsWith('.')

  // 2. `SC2148`: missing shebang on non-dotfile scripts
  if (!hasShebang && !isDotfile && doc.lines >= 1 && text.trim().length > 0) {
    out.push(
      makeDiag(state, {
        from: 0,
        to: Math.min(doc.line(1).to, 32),
        severity: 'hint',
        source: 'shellcheck',
        ruleId: 'SC2148',
        message: 'Tips depend on target shell and yours is unknown; add a shebang (e.g. #!/usr/bin/env bash)',
        actions: [
          {
            name: "Insert '#!/usr/bin/env bash'",
            apply(view) {
              view.dispatch({ changes: { from: 0, to: 0, insert: '#!/usr/bin/env bash\n' } })
            }
          }
        ]
      })
    )
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    if (isInSpans(heredocs, lineObj.from)) continue
    const t = lineObj.text
    const trimmed = t.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    // 3. `SC1068`: spaces around `=` in variable assignment (`foo = bar`)
    const spAssign = /^(\s*(?:(?:local|export|readonly)\s+)?)([A-Za-z_]\w*)\s+=\s+([^\r\n#]+)$/.exec(t)
    if (spAssign && !/^(?:if|elif|while|test|\[|echo|printf|set|awk|sed)\b/.test(spAssign[2])) {
      const from = lineObj.from + spAssign[1].length
      const fixed = `${spAssign[2]}=${spAssign[3].trim()}`
      out.push(
        makeDiag(state, {
          from,
          to: lineObj.to,
          severity: 'error',
          source: 'shellcheck',
          ruleId: 'SC1068',
          message: `Don't put spaces around '=' in shell variable assignment '${spAssign[2]} = ...'`,
          actions: [
            {
              name: `Change to '${fixed}'`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: fixed } })
              }
            }
          ]
        })
      )
      continue
    }

    // 4. `SC2155`: `local x=$(cmd)` / `export x=$(cmd)` / `readonly x=$(cmd)`
    const sc2155 = /^(\s*)(local|export|readonly)\s+([A-Za-z_]\w*)=(\$\([\s\S]*\)|`[^`]+`)\s*(?:#.*)?$/.exec(t)
    if (sc2155) {
      const indent = sc2155[1]
      const kw = sc2155[2]
      const vName = sc2155[3]
      const rhs = sc2155[4]
      const from = lineObj.from + indent.length
      const splitFix = `${kw} ${vName}\n${indent}${vName}=${rhs}`
      out.push(
        makeDiag(state, {
          from,
          to: lineObj.to,
          severity: 'warning',
          source: 'shellcheck',
          ruleId: 'SC2155',
          message: `Declare and assign separately to avoid masking return values of '${kw} ${vName}=...'`,
          actions: [
            {
              name: 'Split declaration and assignment',
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: splitFix } })
              }
            }
          ]
        })
      )
    }

    // 5. `SC2115`: `rm -rf "$VAR/"` or `rm -rf $VAR/` without `${VAR:?}` guard
    const sc2115 = /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r)\s+("?)(\$\{?([A-Za-z_]\w*)\}?)(\/[^\s"']*)\1/.exec(
      t
    )
    if (sc2115 && !sc2115[2].includes(':?')) {
      const vName = sc2115[3]
      const suffix = sc2115[4]
      const varPos = lineObj.from + sc2115.index + sc2115[0].indexOf(sc2115[2])
      out.push(
        makeDiag(state, {
          from: varPos,
          to: varPos + sc2115[2].length + suffix.length,
          severity: 'error',
          source: 'shellcheck',
          ruleId: 'SC2115',
          message: `Use '\${${vName}:?}${suffix}' so an empty '$${vName}' does not expand to 'rm -rf ${suffix}'`,
          actions: [
            {
              name: `Use '\${${vName}:?}${suffix}'`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: `\${${vName}:?}${suffix}` } })
              }
            }
          ]
        })
      )
    }

    // 6. `SC2164`: `cd dir` without `|| exit` / `|| return` / `&&`
    const cdM = /^(\s*)(cd\s+[^|&;\r\n#]+)$/.exec(t)
    if (cdM && !/\|\||&&/.test(t)) {
      const from = lineObj.from + cdM[1].length
      const cmdClean = cdM[2].trimEnd()
      out.push(
        makeDiag(state, {
          from,
          to: from + cmdClean.length,
          severity: 'warning',
          source: 'shellcheck',
          ruleId: 'SC2164',
          message: "Use 'cd ... || exit' or 'cd ... || return' in case 'cd' fails",
          actions: [
            {
              name: "Append '|| exit 1'",
              apply(view, _f, end) {
                view.dispatch({ changes: { from: end, to: end, insert: ' || exit 1' } })
              }
            }
          ]
        })
      )
    }

    // 7. `SC2045`: `for f in $(ls ...)`
    const lsLoop = /\bfor\s+[A-Za-z_]\w*\s+in\s+(\$\(\s*ls\b[^)]*\)|`\s*ls\b[^`]*`)/.exec(t)
    if (lsLoop) {
      const from = lineObj.from + lsLoop.index + lsLoop[0].indexOf(lsLoop[1])
      out.push(
        makeDiag(state, {
          from,
          to: from + lsLoop[1].length,
          severity: 'warning',
          source: 'shellcheck',
          ruleId: 'SC2045',
          message: "Iterating over 'ls' output is fragile; use a shell glob (e.g. 'for f in ./*') instead"
        })
      )
    }

    // 8. `SC3010` (`[[ ... ]]` in POSIX `#!/bin/sh`) & `SC3014` (`[ ... == ... ]` in POSIX `sh`)
    if (isPosixSh) {
      const dbr = t.indexOf('[[')
      if (dbr >= 0 && !isInString(analysis, lineObj.from + dbr) && !isInComment(analysis, lineObj.from + dbr)) {
        out.push(
          makeDiag(state, {
            from: lineObj.from + dbr,
            to: lineObj.from + dbr + 2,
            severity: 'warning',
            source: 'shellcheck',
            ruleId: 'SC3010',
            message: "In POSIX sh, '[[ ]]' is undefined; use '[ ]' or switch shebang to '#!/usr/bin/env bash'"
          })
        )
      }

      // `[ ... == ... ]` (not `[[ ... ]]`)
      const singleBrRe = /(?<!\[)\[([^[\]]*?)\s(==)\s([^[\]]*?)\](?!\])/g
      let sbm: RegExpExecArray | null
      while ((sbm = singleBrRe.exec(t)) !== null) {
        const eqIdx = sbm.index + 1 + sbm[1].length + 1
        const absEq = lineObj.from + eqIdx
        if (isInString(analysis, absEq) || isInComment(analysis, absEq)) continue
        out.push(
          makeDiag(state, {
            from: absEq,
            to: absEq + 2,
            severity: 'warning',
            source: 'shellcheck',
            ruleId: 'SC3014',
            message: "In POSIX '[ ... ]' tests, use '=' instead of '==' for string equality",
            actions: [
              {
                name: "Replace '==' with '='",
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: '=' } })
                }
              }
            ]
          })
        )
      }
    }

    // 9. `SC2006`: legacy backtick command substitution `` `cmd` ``
    const btRe = /`([^`\r\n]+)`/g
    let btm: RegExpExecArray | null
    while ((btm = btRe.exec(t)) !== null) {
      const absFrom = lineObj.from + btm.index
      if (isInComment(analysis, absFrom)) continue
      // Skip inside single-quoted string
      const strSpan = analysis.trivia.strings.find((s) => absFrom >= s.from && absFrom < s.to)
      if (strSpan && strSpan.quote === "'") continue
      const inner = btm[1]
      out.push(
        makeDiag(state, {
          from: absFrom,
          to: absFrom + btm[0].length,
          severity: 'info',
          source: 'shellcheck',
          ruleId: 'SC2006',
          message: "Use '$(...)' notation instead of legacy backtick command substitution",
          actions: [
            {
              name: `Replace with '$(${inner})'`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: `$(${inner})` } })
              }
            }
          ]
        })
      )
    }

    // 10. `SC2068`: unquoted `$@` / `${arr[@]}`
    const atRe = /(\$@|\$\{[A-Za-z_]\w*\[@\]\})/g
    let atm: RegExpExecArray | null
    while ((atm = atRe.exec(t)) !== null) {
      const absFrom = lineObj.from + atm.index
      if (isInComment(analysis, absFrom) || isInString(analysis, absFrom)) continue
      const rawAt = atm[0]
      out.push(
        makeDiag(state, {
          from: absFrom,
          to: absFrom + rawAt.length,
          severity: 'warning',
          source: 'shellcheck',
          ruleId: 'SC2068',
          message: `Double quote array expansion '${rawAt}' to prevent re-splitting elements with spaces`,
          actions: [
            {
              name: `Quote as "${rawAt}"`,
              apply(view, f, end) {
                view.dispatch({ changes: { from: f, to: end, insert: `"${rawAt}"` } })
              }
            }
          ]
        })
      )
    }

    // 11. `SC2046`: unquoted `$(...)` in command arguments (skip simple `var=$(...)` and `[[ ... ]]`)
    const isSimpleAssignLine = /^\s*(?:(?:local|export|readonly)\s+)?[A-Za-z_]\w*=/.test(t)
    const isDoubleBracketLine = /\[\[.*\]\]/.test(t)
    const isArithLine = /\(\(.*\)\)/.test(t)
    if (!isSimpleAssignLine && !isDoubleBracketLine && !isArithLine) {
      const cmdSubRe = /\$\([^)\r\n]+\)/g
      let csm: RegExpExecArray | null
      while ((csm = cmdSubRe.exec(t)) !== null) {
        const absFrom = lineObj.from + csm.index
        if (isInComment(analysis, absFrom) || isInString(analysis, absFrom)) continue
        if (/^\s*for\s+[A-Za-z_]\w*\s+in\b/.test(t)) continue // Covered by SC2045 / intentional iteration
        const rawSub = csm[0]
        out.push(
          makeDiag(state, {
            from: absFrom,
            to: absFrom + rawSub.length,
            severity: 'warning',
            source: 'shellcheck',
            ruleId: 'SC2046',
            message: 'Quote command substitution to prevent word splitting and globbing',
            actions: [
              {
                name: 'Wrap in double quotes',
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: `"${rawSub}"` } })
                }
              }
            ]
          })
        )
      }
    }

    // 12. `SC2086`: unquoted `$var` / `${var}` in command arguments
    if (!isDoubleBracketLine && !/^\s*(?:case|for)\b/.test(t)) {
      const unqVarRe = /(?<![\\"])(\$(?:[A-Za-z_]\w*|[1-9]|\{[A-Za-z_]\w*\}))/g
      let uvm: RegExpExecArray | null
      while ((uvm = unqVarRe.exec(t)) !== null) {
        const absFrom = lineObj.from + uvm.index
        if (
          isInSpans(heredocs, absFrom) ||
          isMasked(analysis, absFrom) ||
          isInComment(analysis, absFrom) ||
          isInString(analysis, absFrom)
        ) {
          continue
        }
        // Skip entire RHS of a bare variable assignment (`PATH=$HOME/.local/bin:$PATH`, `OUT=prefix/$VAR`)
        if (isShellAssignmentRhs(t, uvm.index)) continue
        // Skip arithmetic `$(( ... ))` / `(( ... ))` with arbitrary nested parens
        if (isInsideShellArithmetic(t, uvm.index)) continue
        const rawTok = uvm[1]
        out.push(
          makeDiag(state, {
            from: absFrom,
            to: absFrom + rawTok.length,
            severity: 'warning',
            source: 'shellcheck',
            ruleId: 'SC2086',
            message: `Double quote '${rawTok}' to prevent globbing and word splitting`,
            actions: [
              {
                name: `Quote as "${rawTok}"`,
                apply(view, f, end) {
                  view.dispatch({ changes: { from: f, to: end, insert: `"${rawTok}"` } })
                }
              }
            ]
          })
        )
      }
    }
  }

  // 13. `SC2034`: Unused shell variables (respects `"$var"` references unmasked by scope-analyzer!)
  for (const b of analysis.bindings) {
    if (b.kind !== 'variable' && b.kind !== 'constant') continue
    if (b.exported || b.name.startsWith('_')) continue
    const hasRead = b.references.some((r) => r.kind === 'read' || r.kind === 'call')
    if (!hasRead) {
      out.push(
        makeDiag(state, {
          from: b.declFrom,
          to: b.declTo,
          severity: 'hint',
          source: 'shellcheck',
          ruleId: 'SC2034',
          unnecessary: true,
          message: `'${b.name}' appears unused. Verify use (or export if used externally).`,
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
  }

  // 14. `SC2154`: Referenced shell variable not assigned (non-ALL_CAPS or close typo match)
  const assignedNames = new Set(
    analysis.bindings
      .filter((b) => b.kind === 'variable' || b.kind === 'constant')
      .map((b) => b.name)
  )
  const assignedList = [...assignedNames]
  const reported2154 = new Set<string>()
  const shRefRe = /\$(?:\{([A-Za-z_]\w*)|([A-Za-z_]\w*))/g
  let srm: RegExpExecArray | null
  while ((srm = shRefRe.exec(slice)) !== null) {
    const vName = srm[1] || srm[2]
    if (!vName || assignedNames.has(vName) || SHELL_KNOWN_ENV_VARS.has(vName)) continue
    if (isInComment(analysis, srm.index)) continue
    const strSpan = analysis.trivia.strings.find((s) => srm!.index >= s.from && srm!.index < s.to)
    if (strSpan && strSpan.quote === "'") continue
    const closest = findClosestMatch(vName, assignedList, 2)
    // Skip ALL_CAPS environment variables unless there's a close typo of a local variable
    if (/^[A-Z][A-Z0-9_]*$/.test(vName) && !closest) continue
    if (reported2154.has(vName)) continue
    reported2154.add(vName)
    const namePos = srm.index + srm[0].indexOf(vName)
    out.push(
      makeDiag(state, {
        from: namePos,
        to: namePos + vName.length,
        severity: closest ? 'warning' : 'info',
        source: 'shellcheck',
        ruleId: 'SC2154',
        message: closest
          ? `'${vName}' is referenced but not assigned (did you mean '${closest}'?)`
          : `'${vName}' is referenced but not assigned`,
        actions: closest
          ? [
              {
                name: `Change to '${closest}'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: closest } })
                }
              }
            ]
          : undefined
      })
    )
  }
}

// ── Public Entry Point ───────────────────────────────────────────────────────

export function runScriptLint(
  state: EditorState,
  path: string,
  langId: string,
  analysis: ScopeAnalysis
): SemanticDiagnostic[] {
  const out: SemanticDiagnostic[] = []
  const text = state.doc.toString()
  if (!text.trim()) return out

  if (langId === 'powershell') {
    lintPowerShell(state, text, analysis, out)
  } else if (langId === 'bat') {
    lintBatch(state, text, analysis, out)
  } else if (langId === 'vbscript') {
    lintVBScriptChunk(state, text, 0, out)
  } else if (langId === 'wsf') {
    lintWsf(state, text, out)
  } else if (langId === 'shellscript') {
    lintShell(state, path, text, analysis, out)
  }

  return out
}
