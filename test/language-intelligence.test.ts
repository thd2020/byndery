import assert from 'node:assert/strict'
import { test } from 'node:test'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import type { Diagnostic } from '@codemirror/lint'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { buildHoverCardData } from '../src/renderer/src/editor/intelligence/hover-cards.ts'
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
  setPeekWidgetEffect
} from '../src/renderer/src/editor/intelligence/navigation-peek.ts'
import {
  analyzeDocumentScope,
  extractColorLiteralsInRange,
  findEnclosingCallAt,
  findEnclosingScopesAt,
  formatColorPreservingStyle,
  resolveSymbolAt,
  type IntelligenceBridge
} from '../src/renderer/src/editor/intelligence/scope-analyzer.ts'
import {
  lintMarkdownBrokenFileLinksAsync,
  type SemanticDiagnostic
} from '../src/renderer/src/editor/intelligence/semantic-lint.ts'
import { runStandardLint } from '../src/renderer/src/editor/lint.ts'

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
