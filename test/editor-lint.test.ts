import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import {
  analyzeDocumentStructure,
  computeSmartFoldRange,
  extractCodeSymbols,
  formatDocumentText,
  minifyDocumentText,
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

test('built-in standard lint validates Log, JSONL, Dockerfile, SQL, and Windows REG/INI/ENV files', () => {
  const logDiags = runStandardLint(
    stateOf('2026-12-29 10:00:00 INFO Server started\n2026-12-29 10:00:01 ERROR Database connection refused\n2026-12-29 10:00:02 WARN Request timed out\n2026-12-29 10:00:03 FATAL OutOfMemoryError\n'),
    '/var/log/app.log',
    'log'
  )
  assert.ok(logDiags.some((d) => d.severity === 'error' && /fatal|oom/i.test(d.message)))
  assert.ok(logDiags.some((d) => d.severity === 'error' && /error/i.test(d.message)))
  assert.ok(logDiags.some((d) => d.severity === 'warning'))

  const jsonlDiags = runStandardLint(stateOf('{"ok":1}\n{broken}\n{"ok":2}\n'), '/repo/events.jsonl', 'jsonl')
  assert.equal(jsonlDiags.filter((d) => d.severity === 'error').length, 1)

  const dockerDiags = runStandardLint(
    stateOf('FROM node:latest\nRUN cd /app\nFRMO alpine\nCMD ["a"]\nCMD ["b"]\n'),
    '/repo/Dockerfile',
    'dockerfile'
  )
  assert.ok(dockerDiags.some((d) => d.message.includes(':latest')))
  assert.ok(dockerDiags.some((d) => d.message.includes('WORKDIR')))
  assert.ok(dockerDiags.some((d) => d.severity === 'error' && d.message.includes('FRMO')))
  assert.ok(dockerDiags.some((d) => d.message.includes("Multiple 'CMD'")))

  const sqlDiags = runStandardLint(
    stateOf('SELECT * FROM users WHERE deleted_at = NULL;\nDELETE FROM sessions;\n'),
    '/repo/query.sql',
    'sql'
  )
  assert.ok(sqlDiags.some((d) => d.message.includes('IS NULL')))
  assert.ok(sqlDiags.some((d) => d.message.includes('DELETE statement without a WHERE')))

  const regDiags = runStandardLint(
    stateOf('Windows Registry Editor Version 5.00\n\n[HKEY_CURRENT_USER\\Software\\Byndery]\n@="default"\n"Enabled"=dword:00000001\n"Blob"=hex:01,02,\\\n  03,04\n'),
    '/repo/test.reg',
    'ini'
  )
  assert.equal(regDiags.filter((d) => d.severity === 'error' || d.severity === 'warning').length, 0)
})

test('formatDocumentText and minifyDocumentText support SQL, INI, YAML, TOML, JSONL, and Markdown tables', () => {
  const sqlFmt = formatDocumentText('select id, name from users where active = 1 order by id;', 'sql', 2)
  assert.ok('formatted' in sqlFmt && sqlFmt.formatted.includes('SELECT id, name\nFROM users\nWHERE active = 1\nORDER BY id;'))

  const iniFmt = formatDocumentText('[core]\nkey=value\n[ui]\ntheme=dark\n', 'ini', 2)
  assert.ok('formatted' in iniFmt && iniFmt.formatted.includes('key = value') && iniFmt.formatted.includes('\n\n[ui]\n'))

  const yamlFmt = formatDocumentText('# keep comment\nroot:\n    child: 1\n', 'yaml', 2)
  assert.ok('formatted' in yamlFmt && yamlFmt.formatted.includes('# keep comment') && yamlFmt.formatted.includes('  child: 1'))

  const mdFmt = formatDocumentText('| Name | Value |\n| --- | --- |\n| LongColumn | 1 |\n', 'markdown', 2)
  assert.ok('formatted' in mdFmt && mdFmt.formatted.includes('| Name       | Value |'))

  const jsonMin = minifyDocumentText('{\n  // comment\n  "a": 1,\n  "b": [2, 3]\n}', 'jsonc')
  assert.ok('minified' in jsonMin && jsonMin.minified === '{"a":1,"b":[2,3]}')
})

test('extractCodeSymbols, computeSmartFoldRange, and analyzeDocumentStructure cover scripts, configs, logs, Docker, SQL, and HCL', () => {
  const psDoc = stateOf('#region Setup\nclass Runner\n{\n  [void] Start() {}\n}\nfunction Get-Items\n{\n  param($Path)\n}\n#endregion\n')
  const psSyms = extractCodeSymbols(psDoc, 'powershell')
  assert.ok(psSyms.some((s) => s.name === 'Setup' && s.kind === 'section'))
  assert.ok(psSyms.some((s) => s.name === 'Runner' && s.kind === 'class'))
  assert.ok(psSyms.some((s) => s.name === 'Start' && s.kind === 'function'))
  assert.ok(psSyms.some((s) => s.name === 'Get-Items' && s.kind === 'function'))
  const psFold = computeSmartFoldRange(psDoc, 0, psDoc.doc.line(1).to, 'powershell')
  assert.ok(psFold && psFold.to === psDoc.doc.line(10).to)

  const batDoc = stateOf('@echo off\nset APP=byndery\ncall helper.bat\n:deploy\necho %APP%\n')
  const batSyms = extractCodeSymbols(batDoc, 'bat')
  assert.ok(batSyms.some((s) => s.name === '%APP%'))
  assert.ok(batSyms.some((s) => s.name === 'call helper.bat'))
  assert.ok(batSyms.some((s) => s.name === ':deploy'))

  const iniDoc = stateOf('[ShellClassInfo]\nIconResource=C:\\Windows\\System32\\shell32.dll,4\n[ViewState]\nMode=1\n')
  const iniSyms = extractCodeSymbols(iniDoc, 'ini')
  assert.ok(iniSyms.some((s) => s.name === 'ShellClassInfo' && s.kind === 'section'))
  assert.ok(iniSyms.some((s) => s.name === 'IconResource' && s.kind === 'key' && s.depth === 1))
  const iniFold = computeSmartFoldRange(iniDoc, 0, iniDoc.doc.line(1).to, 'ini')
  assert.ok(iniFold && iniFold.to === iniDoc.doc.line(2).to)

  const dockerDoc = stateOf('FROM node:22-alpine AS builder\nARG NODE_ENV=production\nWORKDIR /app\nFROM nginx:1.27\nEXPOSE 80\n')
  const dockerSyms = extractCodeSymbols(dockerDoc, 'dockerfile')
  assert.ok(dockerSyms.some((s) => s.name.includes('stage builder')))
  assert.ok(dockerSyms.some((s) => s.name === 'NODE_ENV'))
  const dockerStruct = analyzeDocumentStructure(dockerDoc, '/repo/Dockerfile', 'dockerfile')
  assert.equal(dockerStruct.imports.length, 2)

  const sqlDoc = stateOf('WITH active_users AS (\n  SELECT * FROM users\n)\nCREATE TABLE orders (id INT);\n')
  const sqlSyms = extractCodeSymbols(sqlDoc, 'sql')
  assert.ok(sqlSyms.some((s) => s.name === 'active_users' && s.detail === 'CTE'))
  assert.ok(sqlSyms.some((s) => s.name === 'orders' && s.detail === 'TABLE'))

  const logStruct = analyzeDocumentStructure(
    stateOf('2026-12-29 INFO ok\n2026-12-29 ERROR boom\n  at main (app.ts:10:2)\n2026-12-29 WARN slow\n'),
    '/var/log/app.log',
    'log'
  )
  assert.equal(logStruct.logStats?.error, 1)
  assert.equal(logStruct.logStats?.warn, 1)
  assert.equal(logStruct.logStats?.info, 1)
  assert.equal(logStruct.logStats?.stackTraces, 1)
})

test('custom XML linter validates minified vendor XMLs, attributes, entities, namespaces, and sibling identities', () => {
  const validCustomXml =
    '<FWPropertyManager><Item id="NICKNAME" value="0"><Item id="ePTKWJobAuthentication_Ni" value="1"/></Item></FWPropertyManager>'
  assert.equal(
    runStandardLint(stateOf(validCustomXml), 'C:\\UNIDRV\\LPT1%3A\\wlk.xml', 'xml').filter(
      (d) => d.severity === 'error' || d.severity === 'warning'
    ).length,
    0,
    'valid minified custom XML must produce zero errors/warnings'
  )

  // Parent-scoped sibling identity allows same id in distinct branches, flags duplicates in same parent
  const distinctBranches = '<Root><GroupA><Item id="X"/></GroupA><GroupB><Item id="X"/></GroupB></Root>'
  assert.equal(
    runStandardLint(stateOf(distinctBranches), '/repo/custom.xml', 'xml').filter(
      (d) => d.severity === 'error' || d.severity === 'warning'
    ).length,
    0
  )

  const dupSibling =
    '<FWPropertyManager><Item id="NICKNAME" value="0"/><Item id="NICKNAME" value="1"/></FWPropertyManager>'
  const dupSiblingDiags = runStandardLint(stateOf(dupSibling), '/repo/wlk.xml', 'xml')
  assert.ok(
    dupSiblingDiags.some((d) => d.severity === 'warning' && d.message.includes('Duplicate <Item id="NICKNAME">')),
    'duplicate sibling id in custom XML should warn'
  )

  // Structural errors with Quick Fixes: duplicate attr, unquoted value, unescaped &, mismatched case, unclosed tag, undeclared ns
  const brokenXml =
    '<FWPropertyManager xmlns:unused="urn:u"><Item id="a" id="b" value=0 label="A & B"><Sub></sub></Item><ns:Bad/></FWPropertyManager>'
  const brokenDiags = runStandardLint(stateOf(brokenXml), '/repo/wlk.xml', 'xml')
  assert.ok(brokenDiags.some((d) => d.severity === 'error' && /Duplicate attribute 'id'/.test(d.message) && d.actions?.length))
  assert.ok(brokenDiags.some((d) => d.severity === 'error' && /must be enclosed in quotes/.test(d.message) && d.actions?.length))
  assert.ok(brokenDiags.some((d) => d.severity === 'error' && /Unescaped '&'/.test(d.message) && d.actions?.length))
  assert.ok(brokenDiags.some((d) => d.severity === 'error' && /case mismatch/i.test(d.message) && d.actions?.length))
  assert.ok(brokenDiags.some((d) => d.severity === 'error' && /Undeclared XML namespace prefix 'ns'/.test(d.message)))
  assert.ok(brokenDiags.some((d) => d.severity === 'hint' && /Unused XML namespace declaration 'xmlns:unused'/.test(d.message)))

  // Content-sniffed custom XML saved under `.config` or unknown extension
  const sniffed = runStandardLint(
    stateOf('<FWPropertyManager><Item value=0></FWPropertyManager>'),
    '/repo/printer.config',
    'ini'
  )
  assert.ok(sniffed.some((d) => d.source === 'xml' && d.severity === 'error'))
  const unknownExt = runStandardLint(
    stateOf('<?xml version="1.0"?><Root><Unclosed></Root>'),
    '/repo/custom.wlk',
    'plaintext'
  )
  assert.ok(unknownExt.some((d) => d.source === 'xml' && /Unclosed XML tag '<Unclosed>'/.test(d.message)))
})

test('expanded standard lint covers C-family, Protobuf, HCL, Nginx, CMake, Ruby/Lua, Lisp, LaTeX, BibTeX, templates, diff, Python, and systemd', () => {
  // C# / preprocessor balance
  const csBad = runStandardLint(stateOf('#if DEBUG\nclass App {\n  void Run() {\n}\n'), '/repo/App.cs', 'csharp')
  assert.ok(csBad.some((d) => d.severity === 'error' && /Unclosed block/.test(d.message)))
  assert.ok(csBad.some((d) => d.severity === 'error' && /Unclosed '#if'/.test(d.message)))

  // Protobuf duplicate field numbers & reserved range
  const protoBad = runStandardLint(
    stateOf('syntax = "proto3";\nmessage User {\n  string id = 1;\n  string name = 1;\n  int32 bad = 19005;\n}\n'),
    '/repo/user.proto',
    'protobuf'
  )
  assert.ok(protoBad.some((d) => d.message.includes('Duplicate Protobuf field number 1')))
  assert.ok(protoBad.some((d) => d.message.includes('reserved range 19000..19999')))

  // HCL duplicate key & unclosed heredoc
  const hclBad = runStandardLint(
    stateOf('resource "aws_s3_bucket" "b" {\n  bucket = "a"\n  bucket = "b"\n  policy = <<EOF\n  {}\n'),
    '/repo/main.tf',
    'hcl'
  )
  assert.ok(hclBad.some((d) => d.message.includes("Duplicate HCL attribute 'bucket'")))
  assert.ok(hclBad.some((d) => d.message.includes("Unclosed HCL heredoc '<<EOF'")))

  // Nginx missing semicolon
  const nginxBad = runStandardLint(stateOf('server {\n  listen 80\n}\n'), '/etc/nginx/nginx.conf', 'nginx')
  assert.ok(nginxBad.some((d) => d.severity === 'error' && d.message.includes("missing a trailing ';'")))

  // CMake mismatched block
  const cmakeBad = runStandardLint(stateOf('if(WIN32)\n  message("hi")\nendforeach()\n'), '/repo/CMakeLists.txt', 'cmake')
  assert.ok(cmakeBad.some((d) => d.severity === 'error' && d.message.includes("Mismatched CMake 'endforeach()'")))

  // Ruby postfix `if` (valid) vs missing `end` (error)
  assert.equal(
    runStandardLint(stateOf('def greet(x)\n  return if x.nil?\n  puts x\nend\n'), '/repo/app.rb', 'ruby').length,
    0
  )
  const rbBad = runStandardLint(stateOf('def greet(x)\n  puts x\n'), '/repo/app.rb', 'ruby')
  assert.ok(rbBad.some((d) => d.severity === 'error' && d.message.includes("Unclosed 'def'")))

  // Clojure unmatched paren
  const cljBad = runStandardLint(stateOf('(defn add [a b] (+ a b)\n'), '/repo/core.clj', 'clojure')
  assert.ok(cljBad.some((d) => d.severity === 'error' && d.message.includes("Unclosed '('")))

  // LaTeX env mismatch & BibTeX duplicate key
  const texBad = runStandardLint(stateOf('\\begin{itemize}\n\\item One\n\\end{enumerate}\n'), '/repo/doc.tex', 'latex')
  assert.ok(texBad.some((d) => d.severity === 'error' && d.message.includes("Mismatched '\\end{enumerate}'") && d.actions?.length))
  const bibBad = runStandardLint(
    stateOf('@article{knuth84,\n  title={TeX}\n}\n@book{knuth84,\n  title={Again}\n}\n'),
    '/repo/refs.bib',
    'bibtex'
  )
  assert.ok(bibBad.some((d) => d.severity === 'warning' && d.message.includes("Duplicate BibTeX citation key 'knuth84'")))

  // Jinja template mismatch
  const jinjaBad = runStandardLint(stateOf('{% if ok %}\n{{ name }}\n{% endfor %}\n'), '/repo/page.j2', 'jinja')
  assert.ok(jinjaBad.some((d) => d.severity === 'error' && d.message.includes("Mismatched '{% endfor %}'")))

  // Unified diff hunk count mismatch
  const diffBad = runStandardLint(stateOf('@@ -1,3 +1,3 @@\n line1\n-old\n+new\n'), '/repo/fix.patch', 'diff')
  assert.ok(diffBad.some((d) => d.severity === 'warning' && d.message.includes('Diff hunk line count mismatch')))

  // Python semantic checks: == None, bare except, mutable default
  const pyBad = runStandardLint(
    stateOf('def fn(items=[]):\n    try:\n        if items == None:\n            return 1\n    except:\n        return 0\n'),
    '/repo/mod.py',
    'python'
  )
  assert.ok(pyBad.some((d) => d.message.includes("Compare to None using 'is None'") && d.actions?.length))
  assert.ok(pyBad.some((d) => d.message.includes("Bare 'except:'") && d.actions?.length))
  assert.ok(pyBad.some((d) => d.message.includes('Mutable default argument')))

  // Systemd unit allows repeated Environment= / ExecStart= without false duplicate warnings
  const systemdOk = runStandardLint(
    stateOf('[Service]\nEnvironment=A=1\nEnvironment=B=2\nExecStart=/bin/a\nExecStart=/bin/b\n'),
    '/etc/systemd/system/app.service',
    'ini'
  )
  assert.equal(systemdOk.filter((d) => d.severity === 'error' || d.severity === 'warning').length, 0)
})

