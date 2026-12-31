import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import type { Diagnostic } from '@codemirror/lint'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import {
  buildHoverCardData,
  dispatchLookupCardNav,
  distillExternalDocstring,
  extractDocumentImportMap,
  extractMemberChainAt,
  parseCommandLineContextAt,
  probeImportContextAt,
  registerLookupNavController
} from '../src/renderer/src/editor/intelligence/hover-cards.ts'
import {
  computeInlayHintsForRanges,
  resolveSignatureHelpData
} from '../src/renderer/src/editor/intelligence/inline-ux.ts'
import {
  applyLspEditsToText,
  buildLocalRenameChanges,
  collectDefinitionLocations,
  collectReferenceLocations,
  isPeekOpen,
  navigationAndPeekExtension,
  setPeekWidgetEffect,
  type ExtendedIntelligenceBridge
} from '../src/renderer/src/editor/intelligence/navigation-peek.ts'
import {
  lookupBuiltinHover,
  lookupBuiltinMember,
  resolveBuiltinMemberChain
} from '../src/renderer/src/editor/intelligence/builtin-hover-catalog.ts'
import {
  analyzeDocumentScope,
  extractColorLiteralsInRange,
  findEnclosingCallAt,
  findEnclosingScopesAt,
  formatColorPreservingStyle,
  highlightCodeSnippet,
  resolveSymbolAt,
  type IntelligenceBridge
} from '../src/renderer/src/editor/intelligence/scope-analyzer.ts'
import {
  lintMarkdownBrokenFileLinksAsync,
  type SemanticDiagnostic
} from '../src/renderer/src/editor/intelligence/semantic-lint.ts'
import { extractCodeSymbols, runStandardLint } from '../src/renderer/src/editor/lint.ts'

/** Lightweight mock `EditorView` sufficient to execute `Diagnostic.actions[i].apply(view, from, to)` in Node. */
function applyDiagnosticAction(
  initialDoc: string,
  diag: Diagnostic,
  actionNamePrefix: string
): string {
  const act = diag.actions?.find((a) => a.name.includes(actionNamePrefix))
  assert.ok(
    act,
    `Expected action matching "${actionNamePrefix}", got: ${JSON.stringify(diag.actions?.map((a) => a.name))}`
  )
  let state = EditorState.create({ doc: initialDoc })
  const mockView = {
    get state() {
      return state
    },
    dispatch(...specs: TransactionSpec[]) {
      state = state.update(...specs).state
    }
  } as unknown as EditorView

  act.apply(mockView, diag.from, diag.to)
  return state.doc.toString()
}

test('scope-analyzer extracts TypeScript scopes, read/write/call/type refs, JSDoc, type inference, and call sites', () => {
  const src = [
    "import { readFile } from './fs-utils'",
    '',
    'export interface ServerConfig {',
    '  host: string',
    '  port: number',
    '}',
    '',
    '/**',
    ' * Starts the HTTP server.',
    ' * @param host - Bind hostname',
    ' * @param port - Listen port',
    ' * @returns Active endpoint URL',
    ' */',
    'export function startServer(host: string, port = 8080): string {',
    '  const themes = ["dark", "light", "system"]',
    '  let retries = 0',
    '  retries += 1',
    '  const raw = readFile(`${host}:${port}`)',
    '  if (retries > 0) {',
    '    return raw',
    '  }',
    '  return themes[0]',
    '}',
    '',
    'const endpoint = startServer("127.0.0.1", 3000)'
  ].join('\n')

  const state = EditorState.create({
    doc: src,
    extensions: [javascript({ typescript: true })]
  })
  const analysis = analyzeDocumentScope(state, 'typescript', '/repo/src/server.ts')

  const imp = analysis.bindings.find((b) => b.name === 'readFile')
  assert.ok(imp)
  assert.equal(imp.kind, 'import')
  assert.equal(imp.importSource, './fs-utils')
  assert.equal(imp.references.length, 1)
  assert.equal(imp.references[0].kind, 'call')

  const fn = analysis.bindings.find((b) => b.name === 'startServer')
  assert.ok(fn)
  assert.equal(fn.kind, 'function')
  assert.equal(fn.exported, true)
  assert.equal(fn.returnType, 'string')
  assert.equal(fn.parameters.length, 2)
  assert.equal(fn.parameters[0].doc, 'Bind hostname')
  assert.equal(fn.parameters[1].defaultValue, '8080')
  assert.equal(fn.parsedDoc?.returns, 'Active endpoint URL')
  assert.ok(fn.docComment?.includes('Starts the HTTP server.'))

  // Template literal `${host}:${port}` must record read references on `host` and `port`!
  const hostParam = analysis.bindings.find((b) => b.name === 'host' && b.kind === 'parameter')
  const portParam = analysis.bindings.find((b) => b.name === 'port' && b.kind === 'parameter')
  assert.ok(hostParam && hostParam.references.length >= 1, 'template literal ${host} should count as read ref')
  assert.ok(portParam && portParam.references.length >= 1, 'template literal ${port} should count as read ref')

  const themes = analysis.bindings.find((b) => b.name === 'themes')
  assert.ok(themes)
  assert.equal(themes.mutable, false)
  assert.equal(themes.typeAnnotation, 'Array')
  assert.equal(themes.valuePreview, '[3 items]')

  const retries = analysis.bindings.find((b) => b.name === 'retries')
  assert.ok(retries)
  assert.equal(retries.mutable, true)
  assert.equal(retries.typeAnnotation, 'number')
  assert.equal(retries.references.filter((r) => r.kind === 'write').length, 1)
  assert.equal(retries.references.filter((r) => r.kind === 'read').length, 1)

  // Enclosing scope chain inside `if (retries > 0)`
  const innerPos = src.indexOf('return raw')
  const scopes = findEnclosingScopesAt(analysis, innerPos)
  assert.ok(scopes.some((s) => s.kind === 'function' && s.name === 'startServer'))

  // Enclosing call-site parameter index at second argument `3000`
  const secondArgPos = src.indexOf('3000') + 1
  const callSite = findEnclosingCallAt(state, secondArgPos, 'typescript')
  assert.ok(callSite)
  assert.equal(callSite.calleeName, 'startServer')
  assert.equal(callSite.argIndex, 1)
})

test('scope-analyzer supports Python indentation scopes, body docstrings, f-strings, and Rust mutability + doc comments', () => {
  const pySrc = [
    'from pathlib import Path',
    '',
    'class Loader:',
    '    """Loads workspace manifests."""',
    '    def fetch(self, target: str, limit: int = 10) -> list:',
    '        """Fetch items from target.',
    '        :param target: Path string',
    '        :returns: Loaded entries',
    '        """',
    '        count = 0',
    '        count = count + 1',
    '        label = f"loading {target} ({limit})"',
    '        return [Path(label), count]'
  ].join('\n')

  const pyState = EditorState.create({ doc: pySrc, extensions: [python()] })
  const pyAnalysis = analyzeDocumentScope(pyState, 'python', '/repo/loader.py')

  const cls = pyAnalysis.bindings.find((b) => b.name === 'Loader')
  assert.ok(cls)
  assert.equal(cls.kind, 'class')
  assert.ok(cls.docComment?.includes('Loads workspace manifests.'))

  const method = pyAnalysis.bindings.find((b) => b.name === 'fetch')
  assert.ok(method)
  assert.equal(method.kind, 'method')
  assert.equal(method.returnType, 'list')
  assert.equal(method.parsedDoc?.params.target, 'Path string')
  assert.equal(method.parsedDoc?.returns, 'Loaded entries')

  const pyCount = pyAnalysis.bindings.find((b) => b.name === 'count')
  assert.ok(pyCount)
  assert.equal(pyCount.references.filter((r) => r.kind === 'write').length, 1)
  assert.ok(pyCount.references.filter((r) => r.kind === 'read').length >= 2)

  const targetParam = pyAnalysis.bindings.find((b) => b.name === 'target' && b.kind === 'parameter')
  assert.ok(targetParam && targetParam.references.length >= 1, 'Python f-string {target} must count as read ref')

  // Rust
  const rsSrc = [
    'use std::collections::HashMap;',
    '',
    '/// Legacy builder.',
    '#[deprecated(note = "use BuilderV2 instead")]',
    'pub fn old_build(name: &str) -> usize {',
    '    let mut acc = 10;',
    '    let fixed = "#0078d4";',
    '    acc += name.len();',
    '    let _map: HashMap<&str, &str> = HashMap::new();',
    '    let _ = fixed;',
    '    acc',
    '}',
    '',
    'pub fn caller() -> usize {',
    '    old_build("demo")',
    '}'
  ].join('\n')

  const rsState = EditorState.create({ doc: rsSrc, extensions: [rust()] })
  const rsAnalysis = analyzeDocumentScope(rsState, 'rust', '/repo/src/lib.rs')

  const oldFn = rsAnalysis.bindings.find((b) => b.name === 'old_build')
  assert.ok(oldFn)
  assert.equal(oldFn.deprecated, 'use BuilderV2 instead')
  assert.equal(oldFn.exported, true)

  const acc = rsAnalysis.bindings.find((b) => b.name === 'acc')
  const fixed = rsAnalysis.bindings.find((b) => b.name === 'fixed')
  assert.ok(acc && acc.mutable === true, 'Rust `let mut` must be mutable')
  assert.ok(fixed && fixed.mutable === false, 'Rust `let` must be immutable')
})

test('scope-analyzer extracts CSS custom properties, colors, JSON config keys, Markdown headings/links, and CSV columns', () => {
  const cssSrc = ':root {\n  --brand: #0078d4;\n  --bg: rgb(18, 24, 38);\n}\n.btn {\n  color: var(--brand);\n  border-color: hsl(210, 80%, 50%);\n}\n'
  const cssState = EditorState.create({ doc: cssSrc })
  const cssAnalysis = analyzeDocumentScope(cssState, 'css', '/repo/theme.css')

  const brandVar = cssAnalysis.cssVarsByName.get('--brand')
  assert.ok(brandVar)
  assert.equal(brandVar.valuePreview, '#0078d4')
  assert.equal(brandVar.references.length, 1)
  assert.equal(cssAnalysis.colors.length, 3)

  // Format-preserving color round-trip
  const colors = extractColorLiteralsInRange(cssSrc, 0, cssSrc.length, 'css')
  assert.equal(formatColorPreservingStyle(255, 0, 128, 1, colors[0].format), '#ff0080')
  assert.equal(formatColorPreservingStyle(10, 20, 30, 1, colors[1].format), 'rgb(10, 20, 30)')
  assert.equal(formatColorPreservingStyle(10, 20, 30, 0.5, colors[1].format), 'rgba(10, 20, 30, 0.5)')

  // JSON config keys & sections
  const jsonSrc = '{\n  "server": {\n    "port": 5000,\n    "https": true\n  }\n}\n'
  const jsonAnalysis = analyzeDocumentScope(EditorState.create({ doc: jsonSrc }), 'json', '/repo/config.json')
  const portKey = jsonAnalysis.bindings.find((b) => b.name === 'port')
  assert.ok(portKey)
  assert.equal(portKey.kind, 'config-key')
  assert.equal(portKey.typeAnnotation, 'number')
  assert.equal(portKey.valuePreview, '5000')

  // Markdown headings, anchors & footnotes
  const mdSrc = '# Quick Start\n\nJump to [Installation](#installation)[^1].\n\n## Installation\n\n[^1]: Footnote body.\n'
  const mdAnalysis = analyzeDocumentScope(EditorState.create({ doc: mdSrc }), 'markdown', '/repo/README.md')
  const installHeading = mdAnalysis.headingsBySlug.get('installation')
  assert.ok(installHeading)
  assert.equal(installHeading.references.length, 1)
  assert.ok(mdAnalysis.footnotesByName.has('1'))

  // CSV columns & cell hover context
  const csvSrc = 'id,price,active\n101,19.99,true\n102,24.50,false\n'
  const csvState = EditorState.create({ doc: csvSrc })
  const csvAnalysis = analyzeDocumentScope(csvState, 'csv', '/repo/items.csv')
  assert.equal(csvAnalysis.bindings.length, 3)
  assert.ok(csvAnalysis.bindings[1].typeAnnotation?.includes('number'))
  const resolvedCell = resolveSymbolAt(csvAnalysis, csvState, csvSrc.indexOf('19.99') + 1)
  assert.ok(resolvedCell?.csvCell)
  assert.equal(resolvedCell.csvCell.headerName, 'price')
  assert.equal(resolvedCell.csvCell.colLetter, 'B')
})

test('semantic-lint detects unused imports/vars, @deprecated, control-flow bugs, and executes Quick Fix actions cleanly', () => {
  // 1. Unused import + unused local variable + interface signature parameter (must NOT warn on interface param!)
  const tsCode = [
    "import { unusedHelper, usedHelper } from './helpers'",
    'export interface Handler {',
    '  handle(req: string): void',
    '}',
    '/** @deprecated Use modernFn instead */',
    'function legacyFn(): number {',
    '  return 1',
    '}',
    'export function run(): number {',
    '  const deadLocal = 42',
    '  return usedHelper(legacyFn())',
    '}'
  ].join('\n')

  const diags = runStandardLint(EditorState.create({ doc: tsCode }), '/repo/app.ts', 'typescript') as SemanticDiagnostic[]

  // Interface parameter `req` must NOT be flagged
  assert.ok(!diags.some((d) => d.message.includes("'req'")), 'interface signature params must not be marked unused')

  const unusedImp = diags.find((d) => d.ruleId === 'unused-import' && d.message.includes('unusedHelper'))
  assert.ok(unusedImp && unusedImp.unnecessary === true)
  const afterRemoveImportSpec = applyDiagnosticAction(tsCode, unusedImp, 'Remove unused')
  assert.ok(!afterRemoveImportSpec.includes('unusedHelper'))
  assert.ok(afterRemoveImportSpec.includes('usedHelper'), 'other specifier in same import must remain intact')

  const unusedVar = diags.find((d) => d.ruleId === 'unused-var' && d.message.includes('deadLocal'))
  assert.ok(unusedVar && unusedVar.unnecessary === true)
  const afterPrefix = applyDiagnosticAction(tsCode, unusedVar, "Prefix with '_'")
  assert.ok(afterPrefix.includes('const _deadLocal = 42'))

  const depDiag = diags.find((d) => d.ruleId === 'deprecated')
  assert.ok(depDiag && depDiag.deprecated === true && depDiag.markClass === 'cm-lint-deprecated')

  // 2. Control-flow & common bugs: assignment in condition, NaN equality, typeof typo, self-compare, debugger, empty catch, unreachable code
  const bugSrc = [
    'export function check(x: number, y: number): boolean {',
    '  debugger;',
    '  if (x = y) {',
    '    return true;',
    '    const neverRuns = 1;',
    '  }',
    '  if (x === NaN || typeof x === "nulll" || y === y) {',
    '    try { y++ } catch (e) {}',
    '  }',
    '  return false;',
    '}'
  ].join('\n')

  const bugDiags = runStandardLint(EditorState.create({ doc: bugSrc }), '/repo/bugs.ts', 'typescript') as SemanticDiagnostic[]

  const dbg = bugDiags.find((d) => d.ruleId === 'no-debugger')
  assert.ok(dbg)
  assert.ok(!applyDiagnosticAction(bugSrc, dbg, 'Remove debugger').includes('debugger'))

  const condAssign = bugDiags.find((d) => d.ruleId === 'cond-assign')
  assert.ok(condAssign)
  assert.ok(applyDiagnosticAction(bugSrc, condAssign, "Use '==='").includes('if (x === y)'))

  const unreach = bugDiags.find((d) => d.ruleId === 'unreachable-code')
  assert.ok(unreach && unreach.unnecessary === true)
  assert.ok(!applyDiagnosticAction(bugSrc, unreach, 'Remove unreachable').includes('neverRuns'))

  const nanDiag = bugDiags.find((d) => d.ruleId === 'use-isnan')
  assert.ok(nanDiag && nanDiag.severity === 'error')
  assert.ok(applyDiagnosticAction(bugSrc, nanDiag, 'Number.isNaN').includes('Number.isNaN(x)'))

  const typeofDiag = bugDiags.find((d) => d.ruleId === 'valid-typeof')
  assert.ok(typeofDiag)
  assert.ok(applyDiagnosticAction(bugSrc, typeofDiag, "Change to 'object'").includes('typeof x === "object"'))

  assert.ok(bugDiags.some((d) => d.ruleId === 'self-compare'))

  const emptyCatch = bugDiags.find((d) => d.ruleId === 'empty-catch')
  assert.ok(emptyCatch)
  assert.ok(applyDiagnosticAction(bugSrc, emptyCatch, 'Add ignore comment').includes('/* ignore */'))
})

test('semantic-lint resolves Git merge conflicts, Trojan-Source Unicode, secrets, Markdown anchors, CSS vars/units, HTML alt, and SVG url(#id)', async () => {
  // 1. Git merge conflict 3-way Quick Fixes
  const conflictDoc = ['const a = 1', '<<<<<<< HEAD', 'const b = "ours"', '=======', 'const b = "theirs"', '>>>>>>> feature', 'const c = 3'].join('\n')
  const cDiags = runStandardLint(EditorState.create({ doc: conflictDoc }), '/repo/index.ts', 'typescript')
  const startConflict = cDiags.find((d) => d.source === 'git')
  assert.ok(startConflict && startConflict.actions?.length === 3)
  assert.equal(
    applyDiagnosticAction(conflictDoc, startConflict, 'Accept Current'),
    'const a = 1\nconst b = "ours"\nconst c = 3'
  )
  assert.equal(
    applyDiagnosticAction(conflictDoc, startConflict, 'Accept Incoming'),
    'const a = 1\nconst b = "theirs"\nconst c = 3'
  )
  assert.equal(
    applyDiagnosticAction(conflictDoc, startConflict, 'Accept Both'),
    'const a = 1\nconst b = "ours"\nconst b = "theirs"\nconst c = 3'
  )

  // 2. Trojan-Source Bidi Unicode + Hardcoded Secret
  const secDoc = 'const key = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";\nconst evil = "\u202Etxt";\n'
  const secDiags = runStandardLint(EditorState.create({ doc: secDoc }), '/repo/sec.ts', 'typescript') as SemanticDiagnostic[]
  const trojan = secDiags.find((d) => d.ruleId === 'trojan-source')
  assert.ok(trojan && trojan.severity === 'error')
  assert.ok(!applyDiagnosticAction(secDoc, trojan, 'Strip bidirectional').includes('\u202E'))
  assert.ok(secDiags.some((d) => d.ruleId === 'hardcoded-secret'))

  // 3. Markdown broken `#anchor` Quick Fix, undefined footnote, empty link, and async broken file link
  const mdDoc = '# Getting Started\n\nSee [Setup](#geting-started), [Empty](), and [Missing](./missing.md)[^undef].\n'
  const mdState = EditorState.create({ doc: mdDoc })
  const mdDiags = runStandardLint(mdState, '/repo/GUIDE.md', 'markdown') as SemanticDiagnostic[]
  const brokenAnchor = mdDiags.find((d) => d.ruleId === 'md-broken-anchor')
  assert.ok(brokenAnchor)
  assert.ok(applyDiagnosticAction(mdDoc, brokenAnchor, '#getting-started').includes('(#getting-started)'))
  assert.ok(mdDiags.some((d) => d.ruleId === 'md-empty-link'))
  assert.ok(mdDiags.some((d) => d.ruleId === 'md-undefined-footnote'))

  const asyncBroken = await lintMarkdownBrokenFileLinksAsync(mdState, '/repo/GUIDE.md', '/repo', {
    symbols: { resolveImport: async () => null }
  })
  assert.equal(asyncBroken.length, 1)

  // 4. CSS duplicate property, undefined var(--prop), invalid hex, and unit typo `12pxx`
  const cssDoc = ':root { --primary: #0078d4; }\n.card {\n  color: var(--primry);\n  padding: 12pxx;\n  background: #12345;\n  display: flex;\n  display: block;\n}\n'
  const cssDiags = runStandardLint(EditorState.create({ doc: cssDoc }), '/repo/app.css', 'css') as SemanticDiagnostic[]
  const undefVar = cssDiags.find((d) => d.ruleId === 'css-undefined-var')
  assert.ok(undefVar)
  assert.ok(applyDiagnosticAction(cssDoc, undefVar, '--primary').includes('var(--primary)'))

  const unitTypo = cssDiags.find((d) => d.ruleId === 'css-unknown-unit')
  assert.ok(unitTypo)
  assert.ok(applyDiagnosticAction(cssDoc, unitTypo, '12px').includes('padding: 12px;'))
  assert.ok(cssDiags.some((d) => d.ruleId === 'css-invalid-hex'))
  assert.ok(cssDiags.some((d) => d.ruleId === 'duplicate-css-prop'))

  // 5. HTML `<img>` missing alt + SVG duplicate ID & broken `url(#id)`
  const htmlDoc = '<div><img src="hero.png"></div>'
  const htmlDiags = runStandardLint(EditorState.create({ doc: htmlDoc }), '/repo/index.html', 'html') as SemanticDiagnostic[]
  const imgAlt = htmlDiags.find((d) => d.ruleId === 'html-img-alt')
  assert.ok(imgAlt)
  assert.ok(applyDiagnosticAction(htmlDoc, imgAlt, 'Add alt=""').includes('alt=""'))

  const svgDoc = '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="gradMain"/><linearGradient id="gradMain"/></defs><rect fill="url(#gradMan)"/></svg>'
  const svgDiags = runStandardLint(EditorState.create({ doc: svgDoc }), '/repo/icon.svg', 'svg') as SemanticDiagnostic[]
  assert.ok(svgDiags.some((d) => d.ruleId === 'duplicate-id'))
  const missingSvgId = svgDiags.find((d) => d.ruleId === 'svg-missing-id')
  assert.ok(missingSvgId)
  assert.ok(applyDiagnosticAction(svgDoc, missingSvgId, '#gradMain').includes('url(#gradMain)'))
})

test('hover-cards, 4-stage navigation, deduplicated Peek references, lexical rename, signature help, and inlay hints work end-to-end', async () => {
  const code = [
    "import { remoteFormat } from './formatter'",
    '',
    'const accentColor = "#2bb68b"',
    '',
    '/** Multiply value by factor. @param value Base @param factor Multiplier */',
    'function scale(value: number, factor = 2): number {',
    '  let out = value * factor',
    '  out += 1',
    '  return out',
    '}',
    '',
    'function shadowScope(): number {',
    '  const out = 999',
    '  return out',
    '}',
    '',
    'const computed = scale(10, 3)',
    'export const formatted = remoteFormat(accentColor, computed)'
  ].join('\n')

  const state = EditorState.create({ doc: code })
  const diags = runStandardLint(state, '/repo/src/calc.ts', 'typescript')

  const mockBridge: IntelligenceBridge = {
    platform: 'linux',
    symbols: {
      lookupDefinitions: async (_root, sym) =>
        sym === 'remoteFormat'
          ? [
              {
                name: 'remoteFormat',
                kind: 'function',
                path: '/repo/src/formatter.ts',
                relPath: 'src/formatter.ts',
                line: 14,
                col: 17,
                endCol: 29,
                signature: 'export function remoteFormat(color: string, num: number): string',
                doc: '/** Formats color and numeric value.\n * @param color Hex color\n * @returns Display badge */',
                exported: true
              }
            ]
          : [],
      findReferences: async (_root, sym) =>
        sym === 'formatted'
          ? [
              {
                path: '/repo/src/main.ts',
                relPath: 'src/main.ts',
                line: 8,
                col: 15,
                endCol: 24,
                lineText: 'console.log(formatted)',
                isDefinition: false
              }
            ]
          : [],
      resolveImport: async (_root, _from, spec) =>
        spec === './formatter' ? '/repo/src/formatter.ts' : null
    }
  }

  const navOpts = {
    getPath: () => '/repo/src/calc.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo',
    bridge: mockBridge
  }

  // 1. Variable Card with live color swatch & read/write counts
  const colorHover = await buildHoverCardData(state, code.indexOf('accentColor', 50) + 2, navOpts, diags)
  assert.ok(colorHover?.card && colorHover.card.cardType === 'variable')
  assert.equal(colorHover.card.kindChip, 'const')
  assert.equal(colorHover.card.readsCount, 1)
  assert.equal(colorHover.card.writesCount, 0)
  assert.ok(colorHover.card.colorSwatch?.includes('rgb(43, 182, 139)'))

  const outPosInScale = code.indexOf('out += 1') + 1
  const outHover = await buildHoverCardData(state, outPosInScale, navOpts, diags)
  assert.ok(outHover?.card && outHover.card.cardType === 'variable')
  assert.equal(outHover.card.readsCount, 1)
  assert.equal(outHover.card.writesCount, 1)
  assert.ok(outHover.card.scopeLabel.includes('scale()'))

  // 2. Cross-file Definition Card for imported `remoteFormat`
  const remotePos = code.lastIndexOf('remoteFormat') + 2
  const defHover = await buildHoverCardData(state, remotePos, navOpts, diags)
  assert.ok(defHover?.card && defHover.card.cardType === 'definition')
  assert.equal(defHover.card.originLabel, 'src/formatter.ts · L14')
  assert.ok(defHover.card.signature.includes('remoteFormat(color: string, num: number)'))

  // 3. 4-Stage Go-to-Definition (Import specifier & Cross-file imported symbol & Local function)
  const specDef = await collectDefinitionLocations(state, code.indexOf('./formatter') + 3, navOpts)
  assert.equal(specDef.items[0]?.path, '/repo/src/formatter.ts')

  const crossDef = await collectDefinitionLocations(state, remotePos, navOpts)
  assert.equal(crossDef.items[0]?.path, '/repo/src/formatter.ts')
  assert.equal(crossDef.items[0]?.line, 14)

  const localDef = await collectDefinitionLocations(state, code.indexOf('scale(10') + 2, navOpts)
  assert.equal(localDef.items[0]?.isCurrentBuffer, true)
  assert.equal(localDef.items[0]?.line, 6)

  // 4. Deduplicated Cross-File + Local References
  const refs = await collectReferenceLocations(state, code.indexOf('formatted') + 2, navOpts)
  assert.equal(refs.items.length, 2, 'should merge local definition and external src/main.ts reference')

  // 5. Lexical-Scope Rename: renaming `out` inside `scale()` MUST NOT touch `const out = 999` inside `shadowScope()`!
  const renamePlan = buildLocalRenameChanges(state, outPosInScale, 'result', 'typescript', '/repo/src/calc.ts')
  assert.ok(renamePlan)
  assert.equal(renamePlan.changes.length, 3, 'decl + 1 write + 1 read inside scale() only')
  const updatedState = state.update({ changes: renamePlan.changes }).state
  const updatedDoc = updatedState.doc.toString()
  assert.ok(updatedDoc.includes('let result = value * factor'))
  assert.ok(updatedDoc.includes('const out = 999'), 'shadowed variable in sibling function must remain untouched')

  // 6. LSP Edit Application Helper
  const editedExternal = applyLspEditsToText('const old = 1;\nconsole.log(old);\n', [
    { startLine: 0, startCol: 6, endLine: 0, endCol: 9, newText: 'fresh' },
    { startLine: 1, startCol: 12, endLine: 1, endCol: 15, newText: 'fresh' }
  ])
  assert.equal(editedExternal, 'const fresh = 1;\nconsole.log(fresh);\n')

  // 7. Signature Help & Inlay Hints
  const sigHelp = await resolveSignatureHelpData(state, code.indexOf('3)') , navOpts)
  assert.ok(sigHelp)
  assert.equal(sigHelp.calleeName, 'scale')
  assert.equal(sigHelp.activeParamIndex, 1)
  assert.equal(sigHelp.parameters[1].name, 'factor')

  const hints = computeInlayHintsForRanges(state, [{ from: 0, to: code.length }], 'typescript', '/repo/src/calc.ts')
  assert.ok(hints.some((h) => h.label === 'value:'), 'expected parameter inlay hint value:')
  assert.ok(hints.some((h) => h.label === 'factor:'), 'expected parameter inlay hint factor:')

  // 8. Inline Peek StateField block decoration lifecycle inside EditorState
  let peekEditorState = EditorState.create({
    doc: code,
    extensions: [navigationAndPeekExtension(navOpts)]
  })
  assert.equal(isPeekOpen(peekEditorState), false)
  peekEditorState = peekEditorState.update({
    effects: setPeekWidgetEffect.of({
      anchorLine: 6,
      symbolName: 'scale',
      mode: 'references',
      items: refs.items,
      selectedIndex: 0
    })
  }).state
  assert.equal(isPeekOpen(peekEditorState), true)
  peekEditorState = peekEditorState.update({
    effects: setPeekWidgetEffect.of(null)
  }).state
  assert.equal(isPeekOpen(peekEditorState), false)
})

test('Python multi-line keyword arguments produce zero unused-var warnings and do not record false writes', () => {
  const pyCode = [
    'class AgentRunner:',
    '    def __init__(self, model: str):',
    '        self.model = model',
    '        self.opts = ClaudeAgentOptions(',
    '            model=model,',
    '            effort="high",',
    '            max_turns=8,',
    '        )',
    '',
    '    async def run(self, path: str) -> str:',
    '        with open(path) as fh:',
    '            data = fh.read()',
    '        try:',
    '            first, second = data.split(":", 1)',
    '            return f"{first}-{second}-{self.model}"',
    '        except ValueError as err:',
    '            return str(err)'
  ].join('\n')

  const state = EditorState.create({ doc: pyCode, extensions: [python()] })
  const analysis = analyzeDocumentScope(state, 'python', '/repo/runner.py')
  const diags = runStandardLint(state, '/repo/runner.py', 'python') as SemanticDiagnostic[]

  // Keyword args `effort`, `max_turns` MUST NOT be declared as local variables or flagged unused!
  assert.ok(!analysis.bindings.some((b) => b.name === 'effort'), 'keyword arg `effort` must not be declared as variable')
  assert.ok(!analysis.bindings.some((b) => b.name === 'max_turns'), 'keyword arg `max_turns` must not be declared as variable')
  assert.equal(
    diags.filter((d) => d.ruleId === 'unused-var').length,
    0,
    `Expected zero unused-var diagnostics, got: ${JSON.stringify(diags.map((d) => d.message))}`
  )

  // `model=model` must count 0 writes to param `model` and >=1 read!
  const modelParam = analysis.bindings.find((b) => b.name === 'model' && b.kind === 'parameter')
  assert.ok(modelParam)
  assert.equal(modelParam.references.filter((r) => r.kind === 'write').length, 0)
  assert.ok(modelParam.references.filter((r) => r.kind === 'read').length >= 2)

  // `self.model` property, `with ... as fh`, `except ... as err`, tuple unpacking `first, second`, and `isAsync`
  const modelProp = analysis.bindings.find((b) => b.name === 'model' && b.kind === 'property')
  assert.ok(modelProp && modelProp.containerName === 'AgentRunner')
  assert.ok(analysis.bindings.some((b) => b.name === 'fh' && b.kind === 'variable'))
  assert.ok(analysis.bindings.some((b) => b.name === 'err' && b.kind === 'variable'))
  assert.ok(analysis.bindings.some((b) => b.name === 'first' && b.kind === 'variable'))
  assert.ok(analysis.bindings.some((b) => b.name === 'second' && b.kind === 'variable'))
  const runMethod = analysis.bindings.find((b) => b.name === 'run' && b.kind === 'method')
  assert.ok(runMethod && runMethod.isAsync === true && runMethod.containerName === 'AgentRunner')
})

test('PowerShell scope analysis, hyphenated functions, backtick escapes, and PSScriptAnalyzer rules with Quick Fixes', () => {
  const psCode = [
    '<#',
    '.SYNOPSIS',
    'Syncs files and cleans old backups.',
    '.PARAMETER Days',
    'Retention window in days.',
    '#>',
    'param([string]$Password)',
    '',
    '$logDir = "C:\\Logs\\"',
    '$cpolarPassword = "super-secret-value"',
    '',
    'function Write-SyncLog {',
    '    param([string]$Message)',
    '    Write-Host "[$logDir] $Message"',
    '}',
    '',
    'function Cleanup-OldBackups {',
    '    param([int]$Days = 7)',
    '    try {',
    '        write-synclog "Cleaning $Days days"',
    '    } catch {}',
    '}',
    '',
    'cleanup-oldbackups -Days 14',
    'if ($Password -eq $null) { Write-Output "none" }'
  ].join('\n')

  const state = EditorState.create({ doc: psCode })
  const analysis = analyzeDocumentScope(state, 'powershell', '/repo/sync.ps1')

  // Full hyphenated names & case-insensitive references
  const writeLog = analysis.bindings.find((b) => b.name === 'Write-SyncLog')
  const cleanup = analysis.bindings.find((b) => b.name === 'Cleanup-OldBackups')
  assert.ok(writeLog && writeLog.kind === 'function')
  assert.equal(writeLog.exported, false, '.ps1 script function must not be blindly marked exported')
  assert.equal(writeLog.references.length, 1, 'case-insensitive call `write-synclog` must link to `Write-SyncLog`')
  assert.equal(writeLog.references[0].kind, 'call')

  assert.ok(cleanup && cleanup.kind === 'function')
  assert.equal(cleanup.references.length, 1, 'case-insensitive call `cleanup-oldbackups` must link to `Cleanup-OldBackups`')

  // `$logDir` interpolated inside `"[$logDir] $Message"` after `"C:\Logs\"` (backslash is NOT escape in PS!)
  const logDir = analysis.bindings.find((b) => b.name === 'logDir')
  assert.ok(logDir && logDir.references.length >= 1, '"C:\\Logs\\" must close cleanly and "$logDir" inside string must count as read ref')

  // Diagnostics & Quick Fixes
  const diags = runStandardLint(state, '/repo/sync.ps1', 'powershell') as SemanticDiagnostic[]
  assert.ok(!diags.some((d) => d.ruleId === 'ps-syntax-unclosed'), 'valid Windows path "C:\\Logs\\" must not trigger unclosed string error')

  const badVerb = diags.find((d) => d.ruleId === 'PSUseApprovedVerbs')
  assert.ok(badVerb, 'Cleanup-OldBackups must trigger PSUseApprovedVerbs')
  const renamed = applyDiagnosticAction(psCode, badVerb, 'Clear-OldBackups')
  assert.ok(renamed.includes('function Clear-OldBackups'))
  assert.ok(renamed.includes('Clear-OldBackups -Days 14'), 'Quick Fix should rename both declaration and call site')

  const wh = diags.find((d) => d.ruleId === 'PSAvoidUsingWriteHost')
  assert.ok(wh)
  assert.ok(applyDiagnosticAction(psCode, wh, 'Write-Output').includes('Write-Output "[$logDir] $Message"'))

  const emptyCatch = diags.find((d) => d.ruleId === 'PSAvoidUsingEmptyCatchBlock')
  assert.ok(emptyCatch)
  assert.ok(applyDiagnosticAction(psCode, emptyCatch, 'ignore').includes('# ignore'))

  const plainPwDiags = diags.filter((d) => d.ruleId === 'PSAvoidUsingPlainTextForPassword')
  assert.ok(plainPwDiags.length >= 2, 'must catch both [string]$Password and hardcoded $cpolarPassword = "..."')

  const nullCmp = diags.find((d) => d.ruleId === 'PSPossibleIncorrectComparisonWithNull')
  assert.ok(nullCmp)
  assert.ok(applyDiagnosticAction(psCode, nullCmp, '$null -eq $Password').includes('$null -eq $Password'))

  // Outline extraction
  const outline = extractCodeSymbols(state, 'powershell')
  assert.ok(outline.some((s) => s.name === 'Write-SyncLog'))
  assert.ok(outline.some((s) => s.name === 'Cleanup-OldBackups'))
})

test('Batch static linter catches delayed expansion, :: in block, unquoted if, set spaces, unresolved label, and decodes %~dp0 hover', () => {
  const batCode = [
    '@echo off',
    'set myVar = hello',
    'if %myVar%==hello (',
    '    :: broken comment in block',
    '    set count=1',
    '    echo %count%',
    ')',
    'cd %~dp0subdir',
    'goto :missing_target',
    ':done',
    'echo finished'
  ].join('\n')

  const state = EditorState.create({ doc: batCode })
  const diags = runStandardLint(state, '/repo/build.bat', 'bat') as SemanticDiagnostic[]

  const setSpaces = diags.find((d) => d.ruleId === 'bat-set-spaces')
  assert.ok(setSpaces)
  assert.ok(applyDiagnosticAction(batCode, setSpaces, 'set "myVar=hello"').includes('set "myVar=hello"'))

  const unqIf = diags.find((d) => d.ruleId === 'bat-unquoted-if-var')
  assert.ok(unqIf)
  assert.ok(applyDiagnosticAction(batCode, unqIf, '"%myVar%"=="hello"').includes('"%myVar%"=="hello"'))

  const dblColon = diags.find((d) => d.ruleId === 'bat-double-colon-in-block')
  assert.ok(dblColon && dblColon.severity === 'error')
  assert.ok(applyDiagnosticAction(batCode, dblColon, 'REM').includes('REM '))

  const delayed = diags.find((d) => d.ruleId === 'bat-delayed-expansion')
  assert.ok(delayed)
  assert.ok(applyDiagnosticAction(batCode, delayed, '!count!').includes('echo !count!'))

  assert.ok(diags.some((d) => d.ruleId === 'bat-unquoted-dp0'))
  assert.ok(diags.some((d) => d.ruleId === 'bat-unresolved-label' && d.message.includes('missing_target')))

  // Dynamic `%~dp0` hover resolution & catalog decoding
  const analysis = analyzeDocumentScope(state, 'bat', '/repo/build.bat')
  const dp0Pos = batCode.indexOf('%~dp0') + 2
  const resolvedDp0 = resolveSymbolAt(analysis, state, dp0Pos)
  assert.ok(resolvedDp0 && resolvedDp0.word === '%~dp0' && resolvedDp0.tokenCategory === 'batch-modifier')

  const dp0Hover = lookupBuiltinHover('bat', resolvedDp0.word, { tokenCategory: resolvedDp0.tokenCategory })
  assert.ok(dp0Hover && dp0Hover.isBuiltin)
  assert.ok(dp0Hover.docSummary.includes('Drive letter'))
  assert.ok(dp0Hover.docSummary.includes('Path only'))

  // Outline excludes `::` comments and includes `:done`
  const outline = extractCodeSymbols(state, 'bat')
  assert.ok(outline.some((s) => s.name === ':done'))
  assert.ok(!outline.some((s) => s.name.startsWith('::')))
})

test('VBScript & WSF linter catches missing Option Explicit, Call parens error, missing Set, = Nothing, On Error Resume Next, and ignores single-line If', () => {
  const vbsCode = [
    'On Error Resume Next',
    'If x = 1 Then WScript.Echo "ok"',
    'fso = CreateObject("Scripting.FileSystemObject")',
    'If fso = Nothing Then WScript.Quit 1',
    'MySub(a, b)',
    'Sub MySub(x, y)',
    '    WScript.Echo x & y',
    'End Sub'
  ].join('\n')

  const state = EditorState.create({ doc: vbsCode })
  const diags = runStandardLint(state, '/repo/deploy.vbs', 'vbscript') as SemanticDiagnostic[]

  assert.ok(diags.some((d) => d.ruleId === 'vbs-missing-option-explicit'))
  assert.ok(diags.some((d) => d.ruleId === 'vbs-on-error-resume-next'))

  const missSet = diags.find((d) => d.ruleId === 'vbs-missing-set')
  assert.ok(missSet && missSet.severity === 'error')
  assert.ok(applyDiagnosticAction(vbsCode, missSet, "Prefix with 'Set '").includes('Set fso = CreateObject'))

  const nothingEq = diags.find((d) => d.ruleId === 'vbs-nothing-equality')
  assert.ok(nothingEq && nothingEq.severity === 'error')
  assert.ok(applyDiagnosticAction(vbsCode, nothingEq, 'fso Is Nothing').includes('fso Is Nothing'))

  const badParens = diags.find((d) => d.ruleId === 'vbs-call-parens-error')
  assert.ok(badParens && badParens.severity === 'error')
  assert.ok(applyDiagnosticAction(vbsCode, badParens, 'Remove parentheses').includes('MySub a, b'))
  assert.ok(applyDiagnosticAction(vbsCode, badParens, "Prefix with 'Call '").includes('Call MySub(a, b)'))

  // Single-line `If x = 1 Then WScript.Echo "ok"` MUST NOT trigger `vbs-unclosed-block`!
  assert.ok(!diags.some((d) => d.ruleId === 'vbs-unclosed-block'), 'single-line If...Then must not trigger vbs-unclosed-block')

  // WSF `<script language="VBScript">` extraction
  const wsfCode = '<job><script language="VBScript">\nfso = CreateObject("WScript.Shell")\n</script></job>'
  const wsfDiags = runStandardLint(EditorState.create({ doc: wsfCode }), '/repo/task.wsf', 'wsf') as SemanticDiagnostic[]
  assert.ok(wsfDiags.some((d) => d.ruleId === 'vbs-missing-set'))
  assert.ok(wsfDiags.some((d) => d.ruleId === 'vbs-missing-option-explicit'))

  // Outline extraction
  const outline = extractCodeSymbols(state, 'vbscript')
  assert.ok(outline.some((s) => s.name === 'MySub'))
})

test('Shell static linter catches SC2086, SC2164, SC2155, SC2115, SC3014 and tracks "$var" interpolation references', () => {
  const shCode = [
    '#!/bin/sh',
    'run() {',
    '  local out=$(date)',
    '  greeting="hello"',
    '  echo "$greeting"',
    '  echo $out',
    '  cd /tmp',
    '  if [ "$greeting" == "hello" ]; then',
    '    rm -rf "$BUILD_DIR/"',
    '  fi',
    '}'
  ].join('\n')

  const state = EditorState.create({ doc: shCode })
  const diags = runStandardLint(state, '/repo/deploy.sh', 'shellscript') as SemanticDiagnostic[]

  assert.ok(diags.some((d) => d.ruleId === 'SC2155'), 'local out=$(date) should trigger SC2155')
  assert.ok(diags.some((d) => d.ruleId === 'SC2086'), 'unquoted $out should trigger SC2086')
  assert.ok(diags.some((d) => d.ruleId === 'SC2164'), 'cd /tmp without || exit should trigger SC2164')
  assert.ok(diags.some((d) => d.ruleId === 'SC3014'), '[ ... == ... ] should trigger SC3014')
  assert.ok(diags.some((d) => d.ruleId === 'SC2115'), 'rm -rf "$BUILD_DIR/" should trigger SC2115')

  // `greeting` is read inside `"$greeting"` -> MUST NOT emit SC2034 unused variable!
  assert.ok(
    !diags.some((d) => d.ruleId === 'SC2034' && d.message.includes('greeting')),
    'double-quoted "$greeting" must count as a read reference and suppress SC2034'
  )

  // Quick Fix checks
  const sc2155 = diags.find((d) => d.ruleId === 'SC2155')!
  assert.ok(applyDiagnosticAction(shCode, sc2155, 'Split').includes('local out\n  out=$(date)'))
  const sc3014 = diags.find((d) => d.ruleId === 'SC3014')!
  assert.ok(applyDiagnosticAction(shCode, sc3014, '=').includes('[ "$greeting" = "hello" ]'))
})

test('universal hover resolution & builtin catalog cover keywords, built-in types, decorators, cmdlets, aliases, literals, Rust traits/macros, and zero .tok- leaks', () => {
  // 1. Keyword, built-in type, regex, number, color, and URL resolution in TS
  const tsSrc = [
    'const hex = "#2bb68b"',
    'const mask = 0xFF',
    'const re = /foo\\d+/gi',
    '// See https://example.com/docs',
    'async function fetchData(): Promise<Record<string, number>> {',
    '  return { a: mask }',
    '}'
  ].join('\n')
  const tsState = EditorState.create({ doc: tsSrc, extensions: [javascript({ typescript: true })] })
  const tsAnalysis = analyzeDocumentScope(tsState, 'typescript', '/repo/demo.ts')

  const kwRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('async') + 1)
  assert.ok(kwRes && kwRes.tokenCategory === 'keyword' && kwRes.word === 'async')
  const kwDoc = lookupBuiltinHover('typescript', 'async')
  assert.ok(kwDoc && kwDoc.isBuiltin && kwDoc.kindChip === 'keyword')

  const typeRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('Record') + 1)
  assert.ok(typeRes && typeRes.word === 'Record')
  const recDoc = lookupBuiltinHover('typescript', 'Record')
  assert.ok(recDoc && recDoc.originLabel.includes('Utility Type'))

  const colorRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('#2bb68b') + 2)
  assert.ok(colorRes && colorRes.tokenCategory === 'color' && colorRes.colorLiteral?.raw === '#2bb68b')

  const numRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('0xFF') + 2)
  assert.ok(numRes && numRes.tokenCategory === 'number' && numRes.literalRaw === '0xFF')

  const regexRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('/foo') + 2)
  assert.ok(regexRes && regexRes.tokenCategory === 'regex' && regexRes.literalRaw === '/foo\\d+/gi')

  const urlRes = resolveSymbolAt(tsAnalysis, tsState, tsSrc.indexOf('https://') + 5)
  assert.ok(urlRes && urlRes.tokenCategory === 'url' && urlRes.literalRaw === 'https://example.com/docs')

  // Verify highlightCodeSnippet / mapLezerClassToSyn leaks ZERO raw `.tok-*` classes!
  const spans = highlightCodeSnippet(tsSrc, 'typescript', tsState, 0, tsSrc.length)
  assert.ok(spans.length > 0)
  assert.ok(
    spans.every((s) => !s.cls.includes('tok-')),
    `Expected zero raw tok-* classes, found: ${JSON.stringify(spans.filter((s) => s.cls.includes('tok-')))}`
  )

  // 2. Python decorator & language-tailored `with` keyword
  const pySrc = '@dataclass\nclass Item:\n    name: str\nwith open("x") as f:\n    pass\n'
  const pyState = EditorState.create({ doc: pySrc })
  const pyAnalysis = analyzeDocumentScope(pyState, 'python', '/repo/item.py')
  const decRes = resolveSymbolAt(pyAnalysis, pyState, 3)
  assert.ok(decRes && decRes.tokenCategory === 'decorator' && decRes.word === '@dataclass')
  assert.ok(lookupBuiltinHover('python', '@dataclass')?.docSummary.includes('__init__'))

  const pyWith = lookupBuiltinHover('python', 'with')
  const vbsWith = lookupBuiltinHover('vbscript', 'with')
  assert.ok(pyWith && vbsWith && pyWith.docSummary !== vbsWith.docSummary, '`with` hover must be tailored per language')

  // 3. Rust `trait`, `macro_rules!`, `#[derive]`, `println!`, and `enum-member`
  const rsSrc = [
    '#[derive(Debug)]',
    'pub enum Mode { Fast, Safe }',
    'pub trait Runner { fn run(&self); }',
    'macro_rules! say { () => { println!("hi"); }; }'
  ].join('\n')
  const rsState = EditorState.create({ doc: rsSrc, extensions: [rust()] })
  const rsAnalysis = analyzeDocumentScope(rsState, 'rust', '/repo/lib.rs')
  assert.ok(rsAnalysis.bindings.some((b) => b.name === 'Runner' && b.kind === 'trait'), 'Rust trait must keep kind="trait"')
  assert.ok(rsAnalysis.bindings.some((b) => b.name === 'say' && b.kind === 'macro'), 'macro_rules! must extract kind="macro"')
  assert.ok(rsAnalysis.bindings.some((b) => b.name === 'Fast' && b.kind === 'enum-member' && b.containerName === 'Mode'))

  const attrRes = resolveSymbolAt(rsAnalysis, rsState, rsSrc.indexOf('derive'))
  assert.ok(attrRes && attrRes.tokenCategory === 'decorator' && attrRes.word === '#[derive]')
  assert.ok(lookupBuiltinHover('rust', '#[derive]')?.kindChip === 'attr')
  assert.ok(lookupBuiltinHover('rust', 'println!')?.kindChip === 'macro')

  // 4. PowerShell cmdlet, alias auto-expansion, $env:NAME, and Shell ${var:-default}
  assert.ok(lookupBuiltinHover('powershell', 'Get-ChildItem')?.parameters?.length)
  const gci = lookupBuiltinHover('powershell', 'gci')
  assert.ok(gci && gci.originLabel.includes('Get-ChildItem'))
  const envPath = lookupBuiltinHover('powershell', '$env:PATH')
  assert.ok(envPath && envPath.cardType === 'variable' && envPath.kindChip === 'env')
  const shExp = lookupBuiltinHover('shellscript', '${FOO:-bar}')
  assert.ok(shExp && shExp.docSummary.includes('default'))
})

test('script linter precision: shell heredocs/strings/RHS/arith/SC3014, batch echo/self-update/for/single-line/setlocal, vbs colon-if/comments/2D-array, secret boundaries', () => {
  // 1. Shell: strings, comments, heredocs, bare RHS assignments, nested arithmetic, and Bash/Zsh SC3014 gating
  const bashCode = [
    '#!/usr/bin/env bash',
    'name="world"',
    'echo "waiting for server"',
    'echo "check if we are done"',
    'cat <<EOF',
    'hello $name',
    'waiting for if done',
    'EOF',
    'PATH=$HOME/.local/bin:$PATH',
    'OUT=prefix/$name',
    'echo "$OUT"',
    'a=1; b=2',
    'echo $(( ($a + 1) * ($b + 2) ))',
    'if [ "$name" == "world" ]; then',
    '  echo $(( ($a + 1) )) $name',
    'fi'
  ].join('\n')
  const bashDiags = runStandardLint(EditorState.create({ doc: bashCode }), '/repo/run.sh', 'shellscript') as SemanticDiagnostic[]
  assert.equal(
    bashDiags.filter((d) => d.ruleId === 'sh-syntax-unclosed').length,
    0,
    `Expected zero sh-syntax-unclosed diagnostics, got: ${JSON.stringify(bashDiags.filter((d) => d.ruleId === 'sh-syntax-unclosed'))}`
  )
  assert.equal(
    bashDiags.filter((d) => d.ruleId === 'SC3014').length,
    0,
    'SC3014 must not fire on #!/usr/bin/env bash scripts'
  )
  // Only the unquoted `$name` OUTSIDE `$(( ... ))` on line 15 should trigger SC2086!
  const sc2086 = bashDiags.filter((d) => d.ruleId === 'SC2086')
  assert.equal(
    sc2086.length,
    1,
    `Expected exactly 1 SC2086 (for trailing unquoted $name), got: ${JSON.stringify(sc2086.map((d) => d.message))}`
  )
  assert.ok(sc2086[0].message.includes('$name'))

  const zshCode = '#!/usr/bin/env zsh\nif [ "$a" == "b" ]; then echo ok; fi\n'
  const zshDiags = runStandardLint(EditorState.create({ doc: zshCode }), '/repo/run.zsh', 'shellscript') as SemanticDiagnostic[]
  assert.equal(zshDiags.filter((d) => d.ruleId === 'SC3014').length, 0, 'SC3014 must not fire on #!/usr/bin/env zsh')

  // 2. Batch: echo/title/set /p parens, same-line self-updates, single-line blocks, for loops, and setlocal Quick Fix
  const batMenusAndSelfUpdate = [
    '@echo off',
    'title My App (v1)',
    'echo 1) Build',
    'echo. (step 1',
    'set "choice="',
    'set /p "choice=Pick 1) or (2): "',
    ':: top-level comment after echo parens',
    'if exist "C:\\tools" (',
    '  set "PATH=%PATH%;C:\\tools"',
    ')'
  ].join('\n')
  const batCleanDiags = runStandardLint(EditorState.create({ doc: batMenusAndSelfUpdate }), '/repo/menu.bat', 'bat') as SemanticDiagnostic[]
  assert.equal(batCleanDiags.filter((d) => d.ruleId === 'bat-syntax-unclosed').length, 0)
  assert.equal(batCleanDiags.filter((d) => d.ruleId === 'bat-double-colon-in-block').length, 0)
  assert.equal(batCleanDiags.filter((d) => d.ruleId === 'bat-delayed-expansion').length, 0)

  // Single-line block + for loop read-before-write + for loop self-update + Quick Fix adds setlocal EnableDelayedExpansion
  const batDelayedCases = [
    '@echo off',
    'if "%A%"=="1" (set X=1 & echo %X%)',
    'for %%i in (a b) do (',
    '  echo %acc%',
    '  set acc=%%i',
    ')',
    'for %%i in (a b) do (',
    '  set "list=%list% %%i"',
    ')'
  ].join('\n')
  const batDelayedDiags = runStandardLint(EditorState.create({ doc: batDelayedCases }), '/repo/loop.bat', 'bat') as SemanticDiagnostic[]
  const delayedVars = batDelayedDiags.filter((d) => d.ruleId === 'bat-delayed-expansion')
  assert.equal(delayedVars.length, 3, `Expected 3 bat-delayed-expansion diags, got: ${JSON.stringify(delayedVars.map((d) => d.message))}`)
  const fixedBat = applyDiagnosticAction(batDelayedCases, delayedVars[0], '!X!')
  assert.ok(fixedBat.includes('setlocal EnableDelayedExpansion\n'), 'Quick Fix must insert setlocal EnableDelayedExpansion')
  assert.ok(fixedBat.includes('echo !X!'))

  // When EnableDelayedExpansion is already enabled, Quick Fix must not duplicate it
  const batWithDelayed = '@echo off\nsetlocal EnableDelayedExpansion\nif "%A%"=="1" (set X=1 & echo %X%)\n'
  const batWithDelayedDiag = (runStandardLint(EditorState.create({ doc: batWithDelayed }), '/repo/ok.bat', 'bat') as SemanticDiagnostic[])
    .find((d) => d.ruleId === 'bat-delayed-expansion')!
  const fixedNoDup = applyDiagnosticAction(batWithDelayed, batWithDelayedDiag, '!X!')
  assert.equal(fixedNoDup.match(/EnableDelayedExpansion/gi)?.length, 1)

  // 3. VBScript: single-line `If cond Then : a = 1 : b = 2`, comment secret suppression, and 2D fixed array ReDim
  const vbsPrecision = [
    'Option Explicit',
    'Dim a, b, grid(10, 20), BypassCache, passed, compass, passport',
    'If a = 1 Then : a = 2 : b = 3',
    'If a = 2 Then a = 3 : b = 4',
    "' password = \"not-a-real-secret\"",
    'a = 5 \' apiKey = "also-a-comment"',
    'BypassCache = "true"',
    'passed = "yes"',
    'compass = "north"',
    'passport = "AB12345"',
    'ReDim grid(5, 5)'
  ].join('\n')
  const vbsDiags = runStandardLint(EditorState.create({ doc: vbsPrecision }), '/repo/check.vbs', 'vbscript') as SemanticDiagnostic[]
  assert.equal(vbsDiags.filter((d) => d.ruleId === 'vbs-unclosed-block').length, 0)
  assert.equal(vbsDiags.filter((d) => d.ruleId === 'vbs-hardcoded-secret').length, 0)
  const redimDiag = vbsDiags.find((d) => d.ruleId === 'vbs-redim-fixed-array')
  assert.ok(redimDiag, 'Dim grid(10, 20) followed by ReDim grid(5, 5) must trigger vbs-redim-fixed-array')
  assert.ok(applyDiagnosticAction(vbsPrecision, redimDiag, 'Dim grid()').includes('Dim a, b, grid(),'))

  // 4. PowerShell secret var name boundary (no false positives on BypassCache/passed/compass/passport, still flags real secrets)
  const psSecretBoundary = [
    'param([string]$BypassCache, [string]$passed, [string]$compass, [string]$passport)',
    '$BypassCache = "true"',
    '$passed = "ok"',
    '$compass = "N"',
    '$passport = "P123"',
    '$dbPass = "s3cr3t"',
    'Write-Output "$BypassCache $passed $compass $passport $dbPass"'
  ].join('\n')
  const psSecDiags = (runStandardLint(EditorState.create({ doc: psSecretBoundary }), '/repo/sec.ps1', 'powershell') as SemanticDiagnostic[])
    .filter((d) => d.ruleId === 'PSAvoidUsingPlainTextForPassword')
  assert.equal(psSecDiags.length, 1, `Only $dbPass should trigger, got: ${JSON.stringify(psSecDiags.map((d) => d.message))}`)
  assert.ok(psSecDiags[0].message.includes('$dbPass'))
})

test('scope-analyzer precision: masked script hovers suppressed, @echo & @params splatting handled, Python kwarg comments skipped', () => {
  // 1. Masked script hovers suppressed inside comments/single-quotes while double-quoted interpolations keep working
  const psHoverSrc = [
    '# $env:PATH in comment',
    "$lit = '$env:PATH'",
    '$interp = "$env:PATH"',
    '$params = @{ Path = "." }',
    'Get-ChildItem @params',
    'Invoke-Cmd @PSBoundParameters'
  ].join('\n')
  const psState = EditorState.create({ doc: psHoverSrc })
  const psAnalysis = analyzeDocumentScope(psState, 'powershell', '/repo/hover.ps1')
  assert.equal(resolveSymbolAt(psAnalysis, psState, psHoverSrc.indexOf('$env:PATH') + 2), null, 'comment $env:PATH must not resolve')
  const singleIdx = psHoverSrc.indexOf("'$env:PATH'") + 3
  assert.equal(resolveSymbolAt(psAnalysis, psState, singleIdx), null, 'single-quoted $env:PATH must not resolve')
  const doubleIdx = psHoverSrc.indexOf('"$env:PATH"') + 3
  const doubleHit = resolveSymbolAt(psAnalysis, psState, doubleIdx)
  assert.ok(doubleHit && doubleHit.word === '$env:PATH' && doubleHit.tokenCategory === 'env-var')

  // PowerShell `@params` splatting resolves to `$params` variable binding (NOT decorator!) and counts as a read
  const splatPos = psHoverSrc.indexOf('@params') + 2
  const splatHit = resolveSymbolAt(psAnalysis, psState, splatPos)
  assert.ok(splatHit && splatHit.binding?.name === 'params' && splatHit.tokenCategory === 'symbol')
  const splatAtPos = psHoverSrc.indexOf('@params')
  const splatAtHit = resolveSymbolAt(psAnalysis, psState, splatAtPos)
  assert.ok(splatAtHit && splatAtHit.binding?.name === 'params' && splatAtHit.tokenCategory === 'symbol')
  const undeclSplat = resolveSymbolAt(psAnalysis, psState, psHoverSrc.indexOf('@PSBoundParameters') + 2)
  assert.ok(undeclSplat && undeclSplat.word === '$PSBoundParameters' && undeclSplat.tokenCategory === 'symbol')

  // Batch: REM / :: comments suppressed, `"%~dp0"` still resolves, `@echo` is NOT a decorator
  const batHoverSrc = [
    '@echo off',
    'REM %~dp0 in rem',
    ':: %PATH% in comment',
    'cd "%~dp0subdir"'
  ].join('\n')
  const batState = EditorState.create({ doc: batHoverSrc })
  const batAnalysis = analyzeDocumentScope(batState, 'bat', '/repo/hover.bat')
  const atEchoHit = resolveSymbolAt(batAnalysis, batState, 2)
  assert.ok(atEchoHit && atEchoHit.word === 'echo' && atEchoHit.tokenCategory !== 'decorator')
  assert.equal(resolveSymbolAt(batAnalysis, batState, batHoverSrc.indexOf('%~dp0 in rem') + 2), null)
  assert.equal(resolveSymbolAt(batAnalysis, batState, batHoverSrc.indexOf('%PATH% in comment') + 2), null)
  const quotedDp0 = resolveSymbolAt(batAnalysis, batState, batHoverSrc.indexOf('"%~dp0subdir"') + 3)
  assert.ok(quotedDp0 && quotedDp0.word === '%~dp0' && quotedDp0.tokenCategory === 'batch-modifier')

  // Shell: `# $HOME` and `'${FOO:-bar}'` suppressed, `"$HOME"` still resolves
  const shHoverSrc = [
    '# $HOME in comment',
    "echo '${FOO:-bar}'",
    'echo "$HOME"'
  ].join('\n')
  const shState = EditorState.create({ doc: shHoverSrc })
  const shAnalysis = analyzeDocumentScope(shState, 'shellscript', '/repo/hover.sh')
  assert.equal(resolveSymbolAt(shAnalysis, shState, shHoverSrc.indexOf('$HOME') + 2), null)
  assert.equal(resolveSymbolAt(shAnalysis, shState, shHoverSrc.indexOf('${FOO:-bar}') + 3), null)
  const shDoubleHit = resolveSymbolAt(shAnalysis, shState, shHoverSrc.indexOf('"$HOME"') + 3)
  assert.ok(shDoubleHit && shDoubleHit.word === '$HOME' && shDoubleHit.tokenCategory === 'env-var')

  // 2. Python kwarg guard skipping `# ...` comments across lines
  const pyCommentKwarg = [
    'b = 0',
    'foo(',
    '  a=1, # comment',
    '  # second comment',
    '  b=2',
    ')',
    'print(b)'
  ].join('\n')
  const pyState = EditorState.create({ doc: pyCommentKwarg, extensions: [python()] })
  const pyAnalysis = analyzeDocumentScope(pyState, 'python', '/repo/kw.py')
  const bBinding = pyAnalysis.bindings.find((x) => x.name === 'b')
  assert.ok(bBinding)
  assert.equal(
    bBinding.references.filter((r) => r.kind === 'write').length,
    0,
    'kwarg `b=2` after `# comment` must not be counted as a write to outer variable `b`'
  )
  assert.equal(bBinding.references.filter((r) => r.kind === 'read').length, 1)
})

test('external library hover pipeline resolves Python import asyncio, multi-line from-imports, qualified calls, avoids prefix hijacks, and merges backend + catalog + LSP', async () => {
  const pyCode = [
    'import asyncio',
    'import asyncio as aio',
    'import os',
    'from claude_agent_sdk import (',
    '    ClaudeSDKClient,',
    '    ClaudeAgentOptions as AgentOpts,',
    ')',
    '',
    'async def main():',
    '    opts = AgentOpts(max_turns=8)',
    '    async with ClaudeSDKClient(options=opts) as client:',
    '        await aio.gather(asyncio.sleep(0.1))',
    '        p = os.path.join("a", "b")',
    '        return client, p',
    '',
    'asyncio.run(main())'
  ].join('\n')

  const state = EditorState.create({ doc: pyCode, extensions: [python()] })

  // Verify document import map handles multi-line from-imports + aliases
  const impMap = extractDocumentImportMap(state, 'python')
  assert.equal(impMap.get('asyncio')?.moduleName, 'asyncio')
  assert.equal(impMap.get('aio')?.moduleName, 'asyncio')
  assert.equal(impMap.get('ClaudeSDKClient')?.moduleName, 'claude_agent_sdk')
  assert.equal(impMap.get('ClaudeSDKClient')?.importedName, 'ClaudeSDKClient')
  assert.equal(impMap.get('AgentOpts')?.moduleName, 'claude_agent_sdk')
  assert.equal(impMap.get('AgentOpts')?.importedName, 'ClaudeAgentOptions')

  // Verify direct import prober catches multi-line symbol & module spans
  const sdkModProbe = probeImportContextAt(state, pyCode.indexOf('claude_agent_sdk') + 3, 'python')
  assert.ok(sdkModProbe && sdkModProbe.role === 'module' && sdkModProbe.moduleName === 'claude_agent_sdk')
  const sdkSymProbe = probeImportContextAt(state, pyCode.indexOf('ClaudeSDKClient') + 3, 'python')
  assert.ok(sdkSymProbe && sdkSymProbe.role === 'symbol' && sdkSymProbe.moduleName === 'claude_agent_sdk' && sdkSymProbe.symbolName === 'ClaudeSDKClient')

  const mockBridge: ExtendedIntelligenceBridge = {
    platform: 'win32',
    symbols: {
      // Simulate prefix-matching workspace symbol that MUST NOT hijack `asyncio`!
      lookupDefinitions: async (_root, sym) =>
        sym === 'asyncio'
          ? [
              {
                name: 'asyncio_helper_unrelated',
                kind: 'function',
                path: '/repo/helpers.py',
                relPath: 'helpers.py',
                line: 9,
                col: 5,
                endCol: 29,
                signature: 'def asyncio_helper_unrelated():',
                exported: true
              }
            ]
          : [],
      lookupExternal: async (_root, lang, mod, sym) => {
        if (lang === 'python' && mod === 'claude_agent_sdk' && !sym) {
          return {
            name: 'claude_agent_sdk',
            qualifiedName: 'claude_agent_sdk',
            kind: 'module',
            language: 'python',
            sourceLabel: 'site-packages',
            packageName: 'claude-agent-sdk',
            version: '0.1.24',
            signature: 'module claude_agent_sdk',
            summary: 'Python SDK for Claude Agent sessions and streaming tool calls.',
            doc: 'Python SDK for Claude Agent sessions and streaming tool calls.',
            members: [
              { name: 'ClaudeSDKClient', kind: 'class', signature: 'class ClaudeSDKClient(options: ClaudeAgentOptions)', line: 42 },
              { name: 'ClaudeAgentOptions', kind: 'class', signature: 'class ClaudeAgentOptions(max_turns: int = 10)', line: 18 },
              { name: 'query', kind: 'function', signature: 'async def query(prompt: str)', line: 95 }
            ],
            sourcePath: 'C:/venv/Lib/site-packages/claude_agent_sdk/__init__.py',
            line: 1,
            docsUrl: 'https://docs.anthropic.com/'
          }
        }
        if (lang === 'python' && mod === 'claude_agent_sdk' && sym === 'ClaudeSDKClient') {
          return {
            name: 'ClaudeSDKClient',
            qualifiedName: 'claude_agent_sdk.ClaudeSDKClient',
            kind: 'class',
            language: 'python',
            sourceLabel: 'site-packages',
            packageName: 'claude-agent-sdk',
            version: '0.1.24',
            signature: 'class ClaudeSDKClient(options: ClaudeAgentOptions | None = None)',
            summary: 'Bidirectional async client for interactive Claude Agent conversations.',
            doc: 'Bidirectional async client for interactive Claude Agent conversations.\n\nArgs:\n    options: Configuration for model, tools, and turn limits.\nReturns:\n    Async context manager client.',
            members: [{ name: 'query', kind: 'method', line: 88 }],
            sourcePath: 'C:/venv/Lib/site-packages/claude_agent_sdk/client.py',
            line: 42,
            docsUrl: null
          }
        }
        return null
      }
    }
  }

  const navOpts = {
    getPath: () => '/repo/agent.py',
    getLanguageId: () => 'python',
    getRoot: () => '/repo',
    bridge: mockBridge
  }

  // 1. Hovering `asyncio` in `import asyncio` returns rich stdlib card (never shadowed or hijacked!)
  const asyncioHover = await buildHoverCardData(state, pyCode.indexOf('asyncio') + 2, navOpts)
  assert.ok(asyncioHover?.card && asyncioHover.card.cardType === 'definition')
  assert.equal(asyncioHover.card.name, 'asyncio')
  assert.ok(asyncioHover.card.docSummary?.includes('asynchronous I/O'))
  assert.ok((asyncioHover.card.exports?.length ?? 0) >= 8, 'asyncio must expose clickable exports for drill-down')
  assert.ok(asyncioHover.card.docsUrl?.includes('docs.python.org'))

  // 2. Hovering `asyncio.run` and aliased `aio.gather` and `os.path.join` preserve qualifier chain!
  const runHover = await buildHoverCardData(state, pyCode.indexOf('asyncio.run') + 'asyncio.'.length + 1, navOpts)
  assert.ok(runHover?.card && runHover.card.cardType === 'definition')
  assert.ok(runHover.card.signature.includes('asyncio.run'))
  assert.ok(runHover.card.parameters.some((p) => p.name === 'main'))
  assert.ok(runHover.card.throwsDoc?.includes('RuntimeError'))

  const gatherHover = await buildHoverCardData(state, pyCode.indexOf('aio.gather') + 'aio.'.length + 2, navOpts)
  assert.ok(gatherHover?.card && gatherHover.card.cardType === 'definition')
  assert.ok(gatherHover.card.signature.includes('asyncio.gather'))

  const joinHover = await buildHoverCardData(state, pyCode.indexOf('os.path.join') + 'os.path.'.length + 1, navOpts)
  assert.ok(joinHover?.card && joinHover.card.cardType === 'definition')
  assert.ok(joinHover.card.signature.includes('os.path.join'))

  // 3. Hovering `claude_agent_sdk` and `ClaudeSDKClient` in multi-line import AND usage site resolves live site-packages metadata!
  const sdkHover = await buildHoverCardData(state, pyCode.indexOf('claude_agent_sdk') + 4, navOpts)
  assert.ok(sdkHover?.card && sdkHover.card.cardType === 'definition')
  assert.equal(sdkHover.card.provenancePill, 'site-packages · v0.1.24')
  assert.equal(sdkHover.card.originLocation?.path, 'C:/venv/Lib/site-packages/claude_agent_sdk/__init__.py')
  assert.ok(sdkHover.card.exports?.some((e) => e.name === 'ClaudeSDKClient'))

  const clientImportHover = await buildHoverCardData(state, pyCode.indexOf('ClaudeSDKClient') + 3, navOpts)
  assert.ok(clientImportHover?.card && clientImportHover.card.cardType === 'definition')
  assert.equal(clientImportHover.card.name, 'ClaudeSDKClient')
  assert.equal(clientImportHover.card.originLocation?.line, 42)
  assert.ok(clientImportHover.card.parameters.some((p) => p.name === 'options'))

  const clientCallHover = await buildHoverCardData(state, pyCode.lastIndexOf('ClaudeSDKClient') + 3, navOpts)
  assert.ok(clientCallHover?.card && clientCallHover.card.cardType === 'definition')
  assert.equal(clientCallHover.card.name, 'ClaudeSDKClient')
  assert.equal(clientCallHover.card.originLocation?.path, 'C:/venv/Lib/site-packages/claude_agent_sdk/client.py')

  // 4. F12 Go-to-Source resolves multi-line external import to real site-packages file!
  const clientDef = await collectDefinitionLocations(state, pyCode.lastIndexOf('ClaudeSDKClient') + 3, navOpts)
  assert.equal(clientDef.items[0]?.path, 'C:/venv/Lib/site-packages/claude_agent_sdk/client.py')
  assert.equal(clientDef.items[0]?.line, 42)
})

test('structured LSP hover parsing & cross-language stdlib catalog cover Node, Rust, Go, C++, Shell CLI, SQL, CSS, Dockerfile, YAML, TOML/INI', async () => {
  // 1. Structured LSP hover parsing (kind, params, returns, provenance pill)
  const lspSrc = 'const res = runPipeline(inputPath, 4)\n'
  const lspState = EditorState.create({ doc: lspSrc })
  const lspHover = await buildHoverCardData(lspState, lspSrc.indexOf('runPipeline') + 2, {
    getPath: () => '/repo/app.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo',
    bridge: {
      lsp: {
        isActive: () => true,
        getServerInfo: () => ({ label: 'pyright', command: 'pyright-langserver' }),
        hover: async () => ({
          contents: [
            '```python',
            '(function) def runPipeline(inputPath: str, workers: int = 4) -> list[str]',
            '```',
            '---',
            'Executes the build pipeline.',
            '',
            '@param inputPath Source directory path',
            '@returns List of generated artifacts'
          ].join('\n')
        })
      }
    }
  })
  assert.ok(lspHover?.card && lspHover.card.cardType === 'definition')
  assert.equal(lspHover.card.kindChip, 'fn')
  assert.equal(lspHover.card.provenancePill, 'LSP · pyright')
  assert.equal(lspHover.card.parameters.length, 2)
  assert.equal(lspHover.card.parameters[0].name, 'inputPath')
  assert.equal(lspHover.card.parameters[0].type, 'str')
  assert.equal(lspHover.card.parameters[0].doc, 'Source directory path')
  assert.equal(lspHover.card.parameters[1].defaultValue, '4')
  assert.equal(lspHover.card.returnsDoc, 'List of generated artifacts')

  // 2. JS/TS `node:fs/promises`, Rust `use std::fs::read_to_string`, Go `import "net/http"` + `http.ListenAndServe`, C++ `#include <vector>`
  const tsImp = "import { readFile } from 'node:fs/promises'\nreadFile('a.txt', 'utf8')\n"
  const tsState = EditorState.create({ doc: tsImp, extensions: [javascript({ typescript: true })] })
  const tsModHover = await buildHoverCardData(tsState, tsImp.indexOf('node:fs/promises') + 6, {
    getPath: () => '/repo/io.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo'
  })
  assert.ok(tsModHover?.card && tsModHover.card.cardType === 'definition')
  assert.ok(tsModHover.card.docSummary?.includes('Promise-based'))

  const tsSymHover = await buildHoverCardData(tsState, tsImp.indexOf('readFile') + 2, {
    getPath: () => '/repo/io.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo'
  })
  assert.ok(tsSymHover?.card && tsSymHover.card.cardType === 'definition')
  assert.ok(tsSymHover.card.signature.includes('readFile'))

  const goSrc = 'package main\nimport "net/http"\nfunc main() { http.ListenAndServe(":8080", nil) }\n'
  const goState = EditorState.create({ doc: goSrc })
  const goModHover = await buildHoverCardData(goState, goSrc.indexOf('net/http') + 2, {
    getPath: () => '/repo/main.go',
    getLanguageId: () => 'go',
    getRoot: () => '/repo'
  })
  assert.ok(goModHover?.card && goModHover.card.cardType === 'definition')
  assert.ok(goModHover.card.docSummary?.includes('HTTP'))

  const goCallHover = await buildHoverCardData(goState, goSrc.indexOf('ListenAndServe') + 3, {
    getPath: () => '/repo/main.go',
    getLanguageId: () => 'go',
    getRoot: () => '/repo'
  })
  assert.ok(goCallHover?.card && goCallHover.card.cardType === 'definition')
  assert.ok(goCallHover.card.signature.includes('http.ListenAndServe'))

  const rsSrc = 'use std::fs::read_to_string;\nfn main() { let _ = read_to_string("a.txt"); }\n'
  const rsState = EditorState.create({ doc: rsSrc, extensions: [rust()] })
  const rsImpHover = await buildHoverCardData(rsState, rsSrc.indexOf('read_to_string') + 3, {
    getPath: () => '/repo/main.rs',
    getLanguageId: () => 'rust',
    getRoot: () => '/repo'
  })
  assert.ok(rsImpHover?.card && rsImpHover.card.cardType === 'definition')
  assert.ok(rsImpHover.card.signature.includes('read_to_string'))

  const cppSrc = '#include <vector>\nint main() { return 0; }\n'
  const cppState = EditorState.create({ doc: cppSrc })
  const cppImpHover = await buildHoverCardData(cppState, cppSrc.indexOf('vector') + 2, {
    getPath: () => '/repo/main.cpp',
    getLanguageId: () => 'cpp',
    getRoot: () => '/repo'
  })
  assert.ok(cppImpHover?.card && cppImpHover.card.cardType === 'definition')
  assert.ok(cppImpHover.card.docSummary?.includes('std::vector'))

  // 3. Interactive member drill-down helper & expanded language reference catalogs
  assert.ok(lookupBuiltinMember('python', 'asyncio', 'TaskGroup')?.docSummary.includes('3.11'))
  assert.ok(lookupBuiltinMember('typescript', 'node:fs/promises', 'readFile')?.signature.includes('readFile'))
  assert.ok(lookupBuiltinMember('rust', 'std::fs', 'read_to_string')?.signature.includes('read_to_string'))
  assert.ok(lookupBuiltinMember('go', 'net/http', 'ListenAndServe')?.signature.includes('ListenAndServe'))

  assert.ok(lookupBuiltinHover('shellscript', 'jq')?.docSummary.includes('JSON'))
  assert.ok(lookupBuiltinHover('shellscript', 'awk')?.parameters?.length)
  assert.ok(lookupBuiltinHover('sql', 'ROW_NUMBER')?.signature.includes('OVER'))
  assert.ok(lookupBuiltinHover('cpp', '<vector>')?.docSummary.includes('std::vector'))
  assert.ok(lookupBuiltinHover('css', 'backdrop-filter')?.docSummary.includes('blur'))
  assert.ok(lookupBuiltinHover('dockerfile', 'FROM')?.docSummary.includes('base image'))
  assert.ok(lookupBuiltinHover('yaml', 'runs-on')?.originLabel.includes('GitHub Actions'))
  assert.ok(lookupBuiltinHover('toml', 'profile.release')?.docSummary.includes('optimization'))
  assert.ok(lookupBuiltinHover('ini', '.ShellClassInfo')?.originLabel.includes('desktop.ini'))
  assert.ok(lookupBuiltinHover('powershell', 'HKLM:')?.kindChip === 'provider')
})

test('Wave 2 #9: formal IDE Quick Doc cards banish toy styles, uppercase subtitles, pastel pills, and raw CPython os.py header dumps', async () => {
  // 1. Raw CPython `os.py` boilerplate MUST NOT overwrite our formal authoritative specification!
  const osRawBoilerplate = [
    "OS routines for NT or Posix depending on what system we're on.",
    '',
    'This exports:',
    '  - all functions from posix or nt, e.g. unlink, stat, etc.',
    '  - os.path is either posixpath or ntpath',
    '  - os.name is either "posix" or "nt"'
  ].join('\n')

  const distilledOs = distillExternalDocstring(osRawBoilerplate)
  assert.equal(distilledOs.isLowSignal, true, 'CPython os.py header comment must be detected as low-signal')

  const thirdPartyRaw = [
    '# Copyright 2025 Example Corp',
    'Executes a streaming :class:`AgentSession` query against ``claude-sonnet``.',
    '',
    'Args:',
    '    prompt: User instruction sent to the model.',
    'Returns:',
    '    Async iterator of response events.',
    'Raises:',
    '    TimeoutError: If the transport stream stalls.'
  ].join('\n')
  const distilled3p = distillExternalDocstring(thirdPartyRaw)
  assert.equal(distilled3p.isLowSignal, false)
  assert.ok(!distilled3p.summary.includes('Copyright'), 'License headers must be stripped')
  assert.ok(!distilled3p.summary.includes(':class:'), 'Sphinx :class: directives must be cleaned')
  assert.ok(distilled3p.summary.includes('`AgentSession`') && distilled3p.summary.includes('`claude-sonnet`'))
  assert.equal(distilled3p.params.prompt, 'User instruction sent to the model.')
  assert.ok(distilled3p.returns?.includes('Async iterator'))
  assert.ok(distilled3p.throws?.includes('TimeoutError'))

  const pyState = EditorState.create({ doc: 'import os\n', extensions: [python()] })
  const osHover = await buildHoverCardData(pyState, 8, {
    getPath: () => '/repo/app.py',
    getLanguageId: () => 'python',
    getRoot: () => '/repo',
    bridge: {
      symbols: {
        lookupExternal: async (_root, lang, mod, sym) => {
          if (lang === 'python' && mod === 'os' && !sym) {
            return {
              name: 'os',
              qualifiedName: 'os',
              kind: 'module',
              language: 'python',
              sourceLabel: 'Python 3.13 stdlib',
              packageName: 'os',
              version: '3.13.1',
              signature: 'module os',
              summary: "OS routines for NT or Posix depending on what system we're on.",
              doc: osRawBoilerplate,
              members: [
                { name: 'environ', kind: 'variable', signature: 'environ: _Environ[str]', line: 670 },
                { name: 'path', kind: 'module', line: 54 },
                { name: 'getenv', kind: 'function', signature: 'def getenv(key, default=None)', line: 790 }
              ],
              sourcePath: 'C:/Python313/Lib/os.py',
              line: 1,
              docsUrl: 'https://docs.python.org/3/library/os.html'
            }
          }
          return null
        }
      }
    }
  })

  assert.ok(osHover?.card && osHover.card.cardType === 'definition')
  assert.equal(osHover.card.name, 'os')
  assert.ok(
    osHover.card.docSummary && !osHover.card.docSummary.includes('OS routines for NT or Posix'),
    `os card must use authoritative formal spec instead of raw os.py header, got: ${osHover.card.docSummary}`
  )
  assert.ok(osHover.card.docSummary.includes('Portable operating system interface'))
  assert.ok(osHover.card.provenancePill?.includes('3.13.1'), 'Live Python version must be preserved')
  assert.equal(osHover.card.provenancePath, 'Lib/os.py')
  assert.ok(osHover.card.exports?.some((e) => e.name === 'environ'))

  // 2. Structural CSS & DOM hygiene: ZERO toy styles, ALL-CAPS subtitles, 999px pills, or tip boxes
  const cssText = readFileSync(
    new URL('../src/renderer/src/editor/intelligence/intelligence.css', import.meta.url),
    'utf8'
  )
  assert.ok(!/text-transform\s*:\s*uppercase/i.test(cssText), 'intelligence.css must have ZERO uppercase subtitles')
  assert.ok(!/999px|--radius-pill/i.test(cssText), 'intelligence.css must have ZERO 999px/pill radii')
  assert.ok(!/\.ci-notes-box\b/.test(cssText), 'intelligence.css must have ZERO informal tip/notes boxes')
  assert.ok(!/\.ci-kind-badge\b/.test(cssText), 'intelligence.css must have ZERO shrunk icon squircle badges')
  assert.ok(!/\.ci-export-dot\b|\.ci-export-chip\b/.test(cssText), 'intelligence.css must have ZERO pastel export pill chips')
  assert.ok(/\.ci-kind-glyph\b/.test(cssText), 'intelligence.css must define prominent .ci-kind-glyph')
  assert.ok(/\.ci-member-index\b/.test(cssText) && /\.ci-member-row\b/.test(cssText), 'intelligence.css must define formal monospace Member Index')

  const hoverCardsSrc = readFileSync(
    new URL('../src/renderer/src/editor/intelligence/hover-cards.ts', import.meta.url),
    'utf8'
  )
  assert.ok(!hoverCardsSrc.includes("'KEY EXPORTS'"), 'hover-cards.ts must use sentence-case Members, not KEY EXPORTS')
  assert.ok(!hoverCardsSrc.includes("'EXAMPLE'"), 'hover-cards.ts must use sentence-case Usage, not EXAMPLE')
  assert.ok(!hoverCardsSrc.includes('ci-notes-box'), 'hover-cards.ts must not render informal .ci-notes-box callouts')
})

test('Wave 2 #10: deep multi-hop chained member resolution handles os.environ.pop, local type inference, and cross-language chains', async () => {
  const pySrc = [
    'import os',
    'import re',
    'import urllib.parse',
    'from pathlib import Path',
    'from claude_agent_sdk import ClaudeSDKClient',
    '',
    'def pop():',
    '    return "unrelated local function"',
    '',
    'class Runner:',
    '    def __init__(self):',
    '        self.client = ClaudeSDKClient()',
    '',
    '    async def run(self):',
    '        val = os.environ.pop("CLAUDECODE", None)',
    '        parent_dir = os.path.dirname("/tmp/a.py")',
    '        joined = os.path.join("a", "b")',
    '        full_url = urllib.parse.urljoin("https://example.com/", "docs")',
    '        cfg_text = Path("cfg.toml").parent.read_text()',
    '        env = os.environ',
    '        env.pop("DEBUG", "")',
    '        d = {}',
    '        d.pop("k", 0)',
    '        items = []',
    '        items.append(val)',
    '        f = open("out.txt", "w")',
    '        f.read()',
    '        rx = re.compile(r"\\d+")',
    '        rx.findall(cfg_text)',
    '        await self.client.query("hello")',
    '        return parent_dir, joined, full_url, items, f, rx'
  ].join('\n')

  const pyState = EditorState.create({ doc: pySrc, extensions: [python()] })
  const impMap = extractDocumentImportMap(pyState, 'python')

  // Verify exact segment slicing for `os.environ.pop`
  const osEnvLineOffset = pySrc.indexOf('os.environ.pop')
  const envStart = osEnvLineOffset + 'os.'.length
  const popStart = osEnvLineOffset + 'os.environ.'.length
  const chainAtEnv = extractMemberChainAt(pyState, envStart, envStart + 'environ'.length, 'python', impMap)
  assert.deepEqual(chainAtEnv?.resolvedSegments, ['os', 'environ'])
  const chainAtPop = extractMemberChainAt(pyState, popStart, popStart + 'pop'.length, 'python', impMap)
  assert.deepEqual(chainAtPop?.resolvedSegments, ['os', 'environ', 'pop'])
  assert.equal(chainAtPop?.resolvedModule, 'os')
  assert.equal(chainAtPop?.resolvedSymbolChain, 'environ.pop')

  // Verify call-skipping multi-hop chain `Path("cfg.toml").parent.read_text()`
  const readTextPos = pySrc.indexOf('read_text')
  const pathChain = extractMemberChainAt(pyState, readTextPos, readTextPos + 'read_text'.length, 'python', impMap)
  assert.deepEqual(pathChain?.resolvedSegments, ['pathlib', 'Path', 'parent', 'read_text'])

  // 1. Offline resolution (zero backend) of ALL 3 segments of `os.environ.pop` (even with unrelated local `def pop()`!)
  const offlineOpts = {
    getPath: () => '/repo/runner.py',
    getLanguageId: () => 'python',
    getRoot: () => '/repo'
  }

  const segOs = await buildHoverCardData(pyState, osEnvLineOffset + 1, offlineOpts)
  assert.ok(segOs?.card && segOs.card.cardType === 'definition')
  assert.equal(segOs.card.name, 'os')

  const segEnviron = await buildHoverCardData(pyState, envStart + 3, offlineOpts)
  assert.ok(segEnviron?.card && segEnviron.card.cardType === 'definition')
  assert.ok(segEnviron.card.signature.includes('os.environ'))
  assert.ok(segEnviron.card.exports?.some((m) => m.name === 'pop'))

  const segPop = await buildHoverCardData(pyState, popStart + 1, offlineOpts)
  assert.ok(segPop?.card && segPop.card.cardType === 'definition')
  assert.ok(segPop.card.signature.includes('def pop('), `Expected formal pop method signature, got: ${segPop.card.signature}`)
  assert.ok(segPop.card.parameters.some((p) => p.name === 'key'))
  assert.ok(segPop.card.parameters.some((p) => p.name === 'default'))
  assert.ok(segPop.card.throwsDoc?.includes('KeyError'))
  assert.ok(segPop.card.docSummary?.includes('environment variable') || segPop.card.docSummary?.includes('mapping'))

  // 2. Multi-hop backend merge + F12 Go-to-Definition on `os.environ.pop` and `self.client.query`
  const multiHopBridge: ExtendedIntelligenceBridge = {
    platform: 'win32',
    symbols: {
      lookupExternal: async (_root, lang, mod, sym) => {
        if (lang === 'python' && mod === 'os' && sym === 'environ.pop') {
          return {
            name: 'pop',
            qualifiedName: 'os.environ.pop',
            kind: 'method',
            language: 'python',
            sourceLabel: 'Python 3.13 stdlib',
            packageName: 'os',
            version: '3.13.1',
            signature: 'def pop(self, key, default=<object object>)',
            returnType: 'str | _T',
            parameters: [
              { name: 'key', typeName: 'str', description: 'Environment key to remove' },
              { name: 'default', typeName: '_T', defaultValue: '...', description: 'Fallback value' }
            ],
            summary: 'Remove key and return its value.',
            doc: 'Remove specified key and return the corresponding value.',
            members: [],
            sourcePath: 'C:/Python313/Lib/_collections_abc.py',
            line: 960,
            docsUrl: 'https://docs.python.org/3/library/stdtypes.html#dict.pop'
          }
        }
        if (lang === 'python' && mod === 'claude_agent_sdk' && sym === 'ClaudeSDKClient.query') {
          return {
            name: 'query',
            qualifiedName: 'claude_agent_sdk.ClaudeSDKClient.query',
            kind: 'method',
            language: 'python',
            sourceLabel: 'site-packages',
            packageName: 'claude-agent-sdk',
            version: '0.1.24',
            signature: 'async def query(prompt: str, session_id: str = "default") -> None',
            returnType: 'None',
            parameters: [
              { name: 'prompt', typeName: 'str', description: 'Prompt message to dispatch' },
              { name: 'session_id', typeName: 'str', defaultValue: '"default"' }
            ],
            summary: 'Dispatches a new user prompt to the active Claude SDK session.',
            doc: 'Dispatches a new user prompt to the active Claude SDK session.',
            members: [],
            sourcePath: 'C:/venv/Lib/site-packages/claude_agent_sdk/client.py',
            line: 112,
            docsUrl: null
          }
        }
        return null
      }
    }
  }
  const backendOpts = { ...offlineOpts, bridge: multiHopBridge }

  const segPopBackend = await buildHoverCardData(pyState, popStart + 1, backendOpts)
  assert.ok(segPopBackend?.card && segPopBackend.card.cardType === 'definition')
  assert.equal(segPopBackend.card.originLocation?.path, 'C:/Python313/Lib/_collections_abc.py')
  assert.equal(segPopBackend.card.originLocation?.line, 960)
  assert.ok(segPopBackend.card.parameters.some((p) => p.name === 'key'))

  const popDef = await collectDefinitionLocations(pyState, popStart + 1, backendOpts)
  assert.equal(popDef.items[0]?.path, 'C:/Python313/Lib/_collections_abc.py')
  assert.equal(popDef.items[0]?.line, 960)

  // 3. Local variable & `self.<attr>` type inference chains
  const selfClientQuery = await buildHoverCardData(pyState, pySrc.indexOf('self.client.query') + 'self.client.'.length + 2, backendOpts)
  assert.ok(selfClientQuery?.card && selfClientQuery.card.cardType === 'definition')
  assert.equal(selfClientQuery.card.name, 'query')
  assert.equal(selfClientQuery.card.originLocation?.line, 112)

  for (const [snippet, expectedSigPart] of [
    ['os.path.dirname', 'dirname'],
    ['urllib.parse.urljoin', 'urljoin'],
    ['parent.read_text', 'read_text'],
    ['env.pop', 'pop'],
    ['d.pop', 'pop'],
    ['items.append', 'append'],
    ['f.read', 'read'],
    ['rx.findall', 'findall']
  ] as const) {
    const idx = pySrc.indexOf(snippet)
    const dotLast = snippet.lastIndexOf('.')
    const res = await buildHoverCardData(pyState, idx + dotLast + 2, offlineOpts)
    assert.ok(res?.card && res.card.cardType === 'definition', `Expected hover card for ${snippet}`)
    assert.ok(
      res.card.signature.includes(expectedSigPart),
      `Expected ${snippet} signature to include ${expectedSigPart}, got: ${res.card.signature}`
    )
  }

  // 4. Cross-language multi-hop chains (TS `fs.promises.readFile`, `Object.entries`, Rust `std::collections::HashMap::insert`, Go `http.NewRequest`)
  const tsSrc = 'import fs from "node:fs"\nconst data = await fs.promises.readFile("a.txt", "utf8")\nconst pairs = Object.entries({ a: 1 })\n'
  const tsState = EditorState.create({ doc: tsSrc, extensions: [javascript({ typescript: true })] })
  const tsReadFile = await buildHoverCardData(tsState, tsSrc.indexOf('readFile') + 2, {
    getPath: () => '/repo/io.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo'
  })
  assert.ok(tsReadFile?.card && tsReadFile.card.cardType === 'definition' && tsReadFile.card.signature.includes('readFile'))
  const tsEntries = await buildHoverCardData(tsState, tsSrc.indexOf('entries') + 2, {
    getPath: () => '/repo/io.ts',
    getLanguageId: () => 'typescript',
    getRoot: () => '/repo'
  })
  assert.ok(tsEntries?.card && tsEntries.card.cardType === 'definition' && tsEntries.card.signature.includes('entries'))

  const rsSrc = 'fn main() { let _ = std::collections::HashMap::insert; }\n'
  const rsState = EditorState.create({ doc: rsSrc, extensions: [rust()] })
  const rsInsert = await buildHoverCardData(rsState, rsSrc.indexOf('insert') + 2, {
    getPath: () => '/repo/main.rs',
    getLanguageId: () => 'rust',
    getRoot: () => '/repo'
  })
  assert.ok(rsInsert?.card && rsInsert.card.cardType === 'definition' && rsInsert.card.signature.includes('insert'))

  const goSrc = 'package main\nimport "net/http"\nfunc main() { _, _ = http.NewRequest("GET", "https://example.com", nil) }\n'
  const goState = EditorState.create({ doc: goSrc })
  const goNewReq = await buildHoverCardData(goState, goSrc.indexOf('NewRequest') + 3, {
    getPath: () => '/repo/main.go',
    getLanguageId: () => 'go',
    getRoot: () => '/repo'
  })
  assert.ok(goNewReq?.card && goNewReq.card.cardType === 'definition' && goNewReq.card.signature.includes('NewRequest'))

  assert.ok(resolveBuiltinMemberChain('python', ['os', 'environ', 'pop'])?.signature.includes('pop'))
})

test('Wave 2 #11: contextual PowerShell, Batch, and Shell parser resolves ALL 4 tokens of Start-Process "wt.exe" -Verb RunAs plus flags and arguments', async () => {
  // 1. Standalone PowerShell line: ALL FOUR TOKENS (`Start-Process`, `"wt.exe"`, `-Verb`, `RunAs`)!
  const psSrc = [
    '# Start-Process "wt.exe" -Verb RunAs',
    "$lit = '$env:PATH'",
    '[CmdletBinding()]',
    'param([Parameter(Mandatory=$true)][string]$Target)',
    'Start-Process "wt.exe" -Verb RunAs -WindowStyle Hidden -ErrorAction Stop',
    '$p = [System.IO.Path]::Combine($PSScriptRoot, "app.exe")',
    'if ($env:PATH -match "WindowsApps") { Write-Output $p }'
  ].join('\n')

  const psState = EditorState.create({ doc: psSrc })
  const mockPsBridge: ExtendedIntelligenceBridge = {
    platform: 'win32',
    symbols: {
      lookupExternal: async (_root, lang, mod, sym) => {
        if (lang === 'powershell' && mod === 'Start-Process' && !sym) {
          return {
            name: 'Start-Process',
            qualifiedName: 'Microsoft.PowerShell.Management\\Start-Process',
            kind: 'cmdlet',
            language: 'powershell',
            sourceLabel: 'PowerShell · Microsoft.PowerShell.Management',
            packageName: 'Microsoft.PowerShell.Management',
            version: '7.4.6',
            signature: 'Start-Process [-FilePath] <String> [[-ArgumentList] <String[]>] [-Verb <String>] [-WindowStyle <ProcessWindowStyle>]',
            summary: '', // Intentionally empty MAML summary to verify formal catalog enrichment!
            doc: '',
            parameters: [
              { name: '-FilePath', typeName: 'String', mandatory: true, position: '0' },
              { name: '-Verb', typeName: 'String', mandatory: false, position: 'named' }
            ],
            members: [],
            sourcePath: null,
            line: null,
            docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/start-process'
          }
        }
        if (lang === 'powershell' && mod === 'Start-Process' && sym === '-Verb') {
          return {
            name: '-Verb',
            qualifiedName: 'Start-Process -Verb',
            kind: 'parameter',
            language: 'powershell',
            sourceLabel: 'PowerShell · Microsoft.PowerShell.Management',
            packageName: 'Microsoft.PowerShell.Management',
            version: '7.4.6',
            signature: '-Verb <String>',
            summary: '',
            doc: '',
            parameters: [
              {
                name: '-Verb',
                typeName: 'String',
                mandatory: false,
                position: 'named',
                pipeline: 'false',
                validValues: ['Open', 'RunAs', 'RunAsUser', 'Print', 'Edit']
              }
            ],
            members: [],
            sourcePath: null,
            line: null,
            docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/start-process'
          }
        }
        if (lang === 'powershell' && mod === '__exec__' && sym === 'wt.exe') {
          return {
            name: 'wt.exe',
            qualifiedName: 'wt.exe',
            kind: 'executable',
            language: 'powershell',
            sourceLabel: 'WindowsApps',
            packageName: null,
            version: null,
            signature: 'C:/Users/dev/AppData/Local/Microsoft/WindowsApps/wt.exe',
            summary: 'Windows Terminal executable',
            doc: '',
            members: [],
            sourcePath: 'C:/Users/dev/AppData/Local/Microsoft/WindowsApps/wt.exe',
            line: null,
            docsUrl: null
          }
        }
        return null
      }
    }
  }
  const psOpts = {
    getPath: () => '/repo/elevate.ps1',
    getLanguageId: () => 'powershell',
    getRoot: () => '/repo',
    bridge: mockPsBridge
  }

  // Commented line MUST NOT parse as command tokens
  const commentLineStart = psSrc.indexOf('# Start-Process')
  const psAnalysis = analyzeDocumentScope(psState, 'powershell', '/repo/elevate.ps1')
  assert.equal(parseCommandLineContextAt(psState, commentLineStart + 5, 'powershell', psAnalysis.trivia.comments), null)
  // Single-quoted RHS `$lit = '$env:PATH'` MUST NOT resolve as a command
  assert.equal(parseCommandLineContextAt(psState, psSrc.indexOf("'$env:PATH'") + 3, 'powershell', psAnalysis.trivia.comments), null)

  // Live command line `Start-Process "wt.exe" -Verb RunAs -WindowStyle Hidden -ErrorAction Stop`
  const spLine = psSrc.lastIndexOf('Start-Process')

  // Token 1: `Start-Process` (test cursor across the `-` hyphen!)
  const t1 = await buildHoverCardData(psState, spLine + 7, psOpts)
  assert.ok(t1?.card && t1.card.cardType === 'definition', 'Token 1 (Start-Process) must resolve')
  assert.equal(t1.card.name, 'Start-Process')
  assert.ok(t1.card.originLabel.includes('Microsoft.PowerShell.Management'))
  assert.ok(t1.card.docSummary && t1.card.docSummary.length > 20, 'Empty MAML summary must be enriched from formal catalog')
  assert.ok(t1.card.parameters.some((p) => p.name === '-Verb'))

  // Token 2: `"wt.exe"` -> positional arg 0 (`-FilePath`) + Windows Terminal + live `__exec__` path
  const wtPos = psSrc.indexOf('"wt.exe"', spLine) + 3
  const t2 = await buildHoverCardData(psState, wtPos, psOpts)
  assert.ok(t2?.card && t2.card.cardType === 'definition', 'Token 2 ("wt.exe") must resolve')
  assert.ok(t2.card.signature.includes('-FilePath'), `Expected -FilePath binding, got: ${t2.card.signature}`)
  assert.ok(t2.card.docSummary?.includes('Windows Terminal'))
  assert.ok(t2.card.provenancePath?.includes('wt.exe'))

  // Token 3: `-Verb` -> parameter of `Start-Process`
  const verbPos = psSrc.indexOf('-Verb', spLine) + 2
  const t3 = await buildHoverCardData(psState, verbPos, psOpts)
  assert.ok(t3?.card && t3.card.cardType === 'definition', 'Token 3 (-Verb) must resolve')
  assert.equal(t3.card.name, '-Verb')
  assert.ok(t3.card.docSummary?.toLowerCase().includes('verb') || t3.card.docSummary?.includes('RunAs'))
  assert.ok(t3.card.metadataLine?.includes('Required:'))

  // Token 4: `RunAs` -> UAC elevation ShellExecute verb argument value
  const runAsPos = psSrc.indexOf('RunAs', spLine) + 2
  const t4 = await buildHoverCardData(psState, runAsPos, psOpts)
  assert.ok(t4?.card && t4.card.cardType === 'definition', 'Token 4 (RunAs) must resolve')
  assert.equal(t4.card.name, 'RunAs')
  assert.ok(t4.card.docSummary?.includes('UAC') || t4.card.docSummary?.includes('Administrator'))
  assert.ok(t4.card.metadataLine?.includes('Open'))

  // PowerShell extras: `-WindowStyle Hidden`, `-ErrorAction Stop`, `[CmdletBinding()]`, `[Parameter(...)]`, `[System.IO.Path]::Combine`, `-match`, `$env:PATH`, `$PSScriptRoot`
  const hiddenCard = await buildHoverCardData(psState, psSrc.indexOf('Hidden', spLine) + 2, psOpts)
  assert.ok(hiddenCard?.card && hiddenCard.card.cardType === 'definition' && hiddenCard.card.docSummary?.toLowerCase().includes('no visible window'))

  const stopCard = await buildHoverCardData(psState, psSrc.indexOf('Stop', spLine) + 2, psOpts)
  assert.ok(stopCard?.card && stopCard.card.cardType === 'definition' && stopCard.card.docSummary?.toLowerCase().includes('terminating'))

  const attrCard = await buildHoverCardData(psState, psSrc.indexOf('CmdletBinding') + 3, psOpts)
  assert.ok(attrCard?.card && attrCard.card.cardType === 'definition' && attrCard.card.signature.includes('CmdletBinding'))

  const paramAttrCard = await buildHoverCardData(psState, psSrc.indexOf('[Parameter(') + 3, psOpts)
  assert.ok(paramAttrCard?.card && paramAttrCard.card.cardType === 'definition' && paramAttrCard.card.signature.includes('Parameter'))

  const combineCard = await buildHoverCardData(psState, psSrc.indexOf('Combine') + 2, psOpts)
  assert.ok(combineCard?.card && combineCard.card.cardType === 'definition' && combineCard.card.signature.includes('Combine'))

  const matchOpCard = await buildHoverCardData(psState, psSrc.indexOf('-match') + 2, psOpts)
  assert.ok(matchOpCard?.card && matchOpCard.card.cardType === 'definition' && matchOpCard.card.kindChip === 'operator')

  const envPathCard = await buildHoverCardData(psState, psSrc.lastIndexOf('$env:PATH') + 3, psOpts)
  assert.ok(envPathCard?.card && (envPathCard.card.cardType === 'variable' || envPathCard.card.cardType === 'definition') && envPathCard.card.name.includes('PATH'))

  const scriptRootCard = await buildHoverCardData(psState, psSrc.indexOf('$PSScriptRoot') + 4, psOpts)
  assert.ok(scriptRootCard?.card && (scriptRootCard.card.cardType === 'variable' || scriptRootCard.card.cardType === 'definition') && scriptRootCard.card.name === '$PSScriptRoot')

  // 2. Embedded PowerShell inside Batch (`powershell -Command "Start-Process \"wt.exe\" -Verb RunAs"`) + native Batch flags
  const batSrc = [
    '@echo off',
    'setlocal EnableDelayedExpansion',
    'cd /d "%~dp0"',
    'for /f "usebackq tokens=*" %%i in (`dir /b`) do echo %%i',
    'del /f /s /q *.tmp',
    'robocopy src dst /mir',
    'powershell -Command "Start-Process \\"wt.exe\\" -Verb RunAs"'
  ].join('\n')
  const batState = EditorState.create({ doc: batSrc })
  const batOpts = {
    getPath: () => '/repo/run.bat',
    getLanguageId: () => 'bat',
    getRoot: () => '/repo'
  }

  const embLine = batSrc.indexOf('powershell -Command')
  for (const tok of ['Start-Process', 'wt.exe', '-Verb', 'RunAs']) {
    const pos = batSrc.indexOf(tok, embLine) + 2
    const h = await buildHoverCardData(batState, pos, batOpts)
    assert.ok(h?.card && h.card.cardType === 'definition', `Embedded PowerShell token "${tok}" in .bat must resolve`)
  }

  for (const [needle, expectedDocPart] of [
    ['EnableDelayedExpansion', '!var!'],
    ['cd /d', 'drive'],
    ['for /f', 'lines'],
    ['del /f', 'read-only'],
    ['/mir', 'Mirror']
  ] as const) {
    const start = batSrc.indexOf(needle)
    const offset = needle.includes(' ') ? needle.lastIndexOf(' ') + 2 : 3
    const h = await buildHoverCardData(batState, start + offset, batOpts)
    assert.ok(
      h?.card && h.card.cardType === 'definition' && h.card.docSummary?.toLowerCase().includes(expectedDocPart.toLowerCase()),
      `Batch token "${needle}" must explain "${expectedDocPart}", got: ${h?.card?.cardType === 'definition' ? h.card.docSummary : 'none'}`
    )
  }

  // 3. Bash / Shell flags, combined short flags (`-euo`, `-fsSL`, `-rnE`, `-czf`), option values (`pipefail`), and subcommands
  const shSrc = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'git rebase main',
    'docker compose up',
    'curl -fsSL https://example.com/install.sh',
    'find . -type f',
    'grep -rnE "TODO" src',
    'tar -czf archive.tar.gz dist'
  ].join('\n')
  const shState = EditorState.create({ doc: shSrc })
  const shOpts = {
    getPath: () => '/repo/build.sh',
    getLanguageId: () => 'shellscript',
    getRoot: () => '/repo'
  }

  const euoCard = await buildHoverCardData(shState, shSrc.indexOf('-euo') + 2, shOpts)
  assert.ok(euoCard?.card && euoCard.card.cardType === 'definition')
  assert.ok(euoCard.card.parameters.some((p) => p.name === '-e') && euoCard.card.parameters.some((p) => p.name === '-u'))

  const pipefailCard = await buildHoverCardData(shState, shSrc.indexOf('pipefail') + 3, shOpts)
  assert.ok(pipefailCard?.card && pipefailCard.card.cardType === 'definition' && pipefailCard.card.docSummary?.includes('pipeline'))

  const rebaseCard = await buildHoverCardData(shState, shSrc.indexOf('rebase') + 2, shOpts)
  assert.ok(rebaseCard?.card && rebaseCard.card.cardType === 'definition' && rebaseCard.card.signature.includes('git rebase'))

  const composeCard = await buildHoverCardData(shState, shSrc.indexOf('compose') + 2, shOpts)
  assert.ok(composeCard?.card && composeCard.card.cardType === 'definition' && composeCard.card.signature.includes('docker compose'))

  const curlFlagsCard = await buildHoverCardData(shState, shSrc.indexOf('-fsSL') + 2, shOpts)
  assert.ok(curlFlagsCard?.card && curlFlagsCard.card.cardType === 'definition' && curlFlagsCard.card.parameters.length >= 3)

  const findTypeCard = await buildHoverCardData(shState, shSrc.indexOf('-type') + 2, shOpts)
  assert.ok(findTypeCard?.card && findTypeCard.card.cardType === 'definition' && findTypeCard.card.docSummary?.includes('file type'))

  const grepFlagsCard = await buildHoverCardData(shState, shSrc.indexOf('-rnE') + 2, shOpts)
  assert.ok(grepFlagsCard?.card && grepFlagsCard.card.cardType === 'definition' && grepFlagsCard.card.parameters.length >= 2)

  const tarFlagsCard = await buildHoverCardData(shState, shSrc.indexOf('-czf') + 2, shOpts)
  assert.ok(tarFlagsCard?.card && tarFlagsCard.card.cardType === 'definition' && tarFlagsCard.card.parameters.length >= 2)
})

test('lookup card mouse Back/Forward routing and steady click invariants', () => {
  let backCalls = 0
  let forwardCalls = 0
  let engaged = false
  const fakeEl = { contains: () => false } as unknown as HTMLElement

  const unregister = registerLookupNavController({
    element: fakeEl,
    isPinned: false,
    isPointerOver: () => true,
    isEngaged: () => engaged,
    engage: () => {
      engaged = true
    },
    onBack: () => {
      backCalls++
      return true
    },
    onForward: () => {
      forwardCalls++
      return true
    }
  })

  try {
    assert.equal(dispatchLookupCardNav('back'), true)
    assert.equal(backCalls, 1)
    assert.equal(engaged, true, 'mouse navigation should engage and stabilize the lookup card')

    assert.equal(dispatchLookupCardNav('forward'), true)
    assert.equal(forwardCalls, 1)
  } finally {
    unregister()
  }

  assert.equal(dispatchLookupCardNav('back'), false, 'unregistered lookup card must not receive mouse nav')

  // Verify static invariants in hover-cards.ts & Rust Win32 WM_APPCOMMAND/WM_XBUTTONDOWN bridge
  const hoverSrc = readFileSync('src/renderer/src/editor/intelligence/hover-cards.ts', 'utf8')
  assert.ok(hoverSrc.includes('showTooltip.from(f)'), 'lookup card must use showTooltip controller for steady clicks')
  assert.ok(hoverSrc.includes('e.button !== 3 && e.button !== 4'), 'mouse side buttons 3/4 must map to Back/Forward')
  assert.ok(hoverSrc.includes("label: 'Open Link'"), 'URL Open Link action should exist')
  const openLinkIdx = hoverSrc.indexOf("label: 'Open Link'")
  const openLinkBlock = hoverSrc.slice(openLinkIdx, openLinkIdx + 260)
  assert.ok(!openLinkBlock.includes('closeHover'), 'clicking Open Link must not close the lookup card')
  assert.ok(openLinkBlock.includes('onEngage'), 'clicking Open Link must engage the lookup card')

  const rustSrc = readFileSync('src-tauri/src/lib.rs', 'utf8')
  assert.ok(rustSrc.includes('WM_APPCOMMAND') && rustSrc.includes('win:mouse-nav'), 'Win32 subclass must bridge mouse Back/Forward to renderer')
})
