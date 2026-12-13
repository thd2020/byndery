import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import {
  extractCodeSymbols,
  formatDocumentText,
  runStandardLint
} from '../src/renderer/src/editor/lint.ts'

function stateOf(doc: string): EditorState {
  return EditorState.create({ doc })
}

test('built-in standard lint detects JSON syntax errors, duplicate keys, and allows JSONC comments', () => {
  const broken = runStandardLint(stateOf('{ "a": 1, }'), '/repo/package.json', 'json')
  assert.ok(broken.some((d) => d.severity === 'error'), 'trailing comma in JSON should error')

  const dupKey = runStandardLint(stateOf('{\n  "name": "a",\n  "name": "b"\n}\n'), '/repo/package.json', 'json')
  assert.ok(
    dupKey.some((d) => d.message.toLowerCase().includes('duplicate')),
    'duplicate JSON keys should warn'
  )

  const jsonc = runStandardLint(
    stateOf('{\n  // allowed comment\n  "compilerOptions": { "strict": true, }\n}\n'),
    '/repo/tsconfig.json',
    'jsonc'
  )
  assert.equal(
    jsonc.filter((d) => d.severity === 'error').length,
    0,
    'valid JSONC with comments and trailing comma should not error'
  )
})

test('built-in standard lint catches YAML tabs, TOML errors, CSV ragged rows, Makefile spaces, and conflict markers', () => {
  const yamlTabs = runStandardLint(stateOf('root:\n\tchild: 1\n'), '/repo/config.yaml', 'yaml')
  assert.ok(yamlTabs.some((d) => d.severity === 'error'), 'YAML tab indentation should error')

  const badToml = runStandardLint(stateOf('[package\nname = "byndery"\n'), '/repo/Cargo.toml', 'toml')
  assert.ok(badToml.some((d) => d.severity === 'error'), 'unclosed TOML header should error')

  const raggedCsv = runStandardLint(stateOf('a,b,c\n1,2\n4,5,6\n'), '/repo/data.csv', 'csv')
  assert.ok(raggedCsv.length > 0, 'CSV row with mismatched column count should report diagnostic')

  const spaceMake = runStandardLint(stateOf('build:\n    cargo build\n'), '/repo/Makefile', 'makefile')
  assert.ok(spaceMake.some((d) => d.severity === 'error'), 'space-indented Makefile recipe should error')

  const conflict = runStandardLint(
    stateOf('const x = 1\n<<<<<<< HEAD\nconst y = 2\n=======\nconst y = 3\n>>>>>>> main\n'),
    '/repo/app.ts',
    'typescript'
  )
  assert.ok(
    conflict.some((d) => d.message.toLowerCase().includes('conflict')),
    'Git merge conflict markers should always be flagged'
  )
})

test('formatDocumentText formats valid JSON and refuses to corrupt invalid JSON', () => {
  const ok = formatDocumentText('{"b":2,"a":[1,2]}', 'json', 2)
  assert.ok('formatted' in ok)
  assert.equal(ok.changed, true)
  assert.equal(ok.formatted, '{\n  "b": 2,\n  "a": [\n    1,\n    2\n  ]\n}\n')

  const bad = formatDocumentText('{"b": }', 'json', 2)
  assert.ok('error' in bad, 'invalid JSON must return an error instead of mangling content')
})

test('extractCodeSymbols builds accurate outlines across TypeScript, Rust, Python, and TOML', () => {
  const tsSyms = extractCodeSymbols(
    stateOf('export interface Config { ok: boolean }\nexport class App {}\nexport function boot() {}\n'),
    'typescript'
  )
  const tsNames = tsSyms.map((s) => s.name)
  assert.ok(tsNames.includes('Config'))
  assert.ok(tsNames.includes('App'))
  assert.ok(tsNames.includes('boot'))

  const rsSyms = extractCodeSymbols(
    stateOf('pub struct Server {}\npub fn start() {}\n'),
    'rust'
  )
  assert.ok(rsSyms.some((s) => s.name === 'Server'))
  assert.ok(rsSyms.some((s) => s.name === 'start'))

  const pySyms = extractCodeSymbols(stateOf('class Worker:\n    def run(self):\n        pass\n'), 'python')
  assert.ok(pySyms.some((s) => s.name === 'Worker'))
  assert.ok(pySyms.some((s) => s.name === 'run'))

  const tomlSyms = extractCodeSymbols(stateOf('[package]\nname = "x"\n[dependencies]\n'), 'toml')
  assert.ok(tomlSyms.some((s) => s.name === 'package'))
  assert.ok(tomlSyms.some((s) => s.name === 'dependencies'))
})

test('JSONC formatter preserves colon-adjacent comments and pretty-prints UNC strings without comments', () => {
  const withComment = '{\n  "key":// keep this comment\n  1\n}\n'
  const preserved = formatDocumentText(withComment, 'jsonc', 2)
  assert.ok('formatted' in preserved)
  assert.ok(preserved.formatted.includes('// keep this comment'), 'colon-adjacent comment must not be stripped')

  const uncOnly = '{"unc":"//server/share","url":"https://example.com"}'
  const pretty = formatDocumentText(uncOnly, 'jsonc', 2)
  assert.ok('formatted' in pretty)
  assert.equal(pretty.changed, true)
  assert.equal(pretty.formatted, '{\n  "unc": "//server/share",\n  "url": "https://example.com"\n}\n')
})

test('TOML linter accepts quoted dotted table headers without false positives', () => {
  const toml = '[package.metadata."foo.bar"]\n"dotted.key" = true\n'
  const diags = runStandardLint(stateOf(toml), '/repo/Cargo.toml', 'toml')
  assert.equal(
    diags.filter((d) => d.severity === 'error').length,
    0,
    'quoted dotted keys and table headers in TOML must not trigger syntax errors'
  )
})

