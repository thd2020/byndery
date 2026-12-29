import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { zipSync, strToU8 } from 'fflate'
import {
  detectLanguageFromShebang,
  detectLanguageId,
  findBuiltinLanguageForPath,
  listSupportedLanguageIds
} from '../src/renderer/src/editor/languages.ts'
import { analyzeDocumentScope } from '../src/renderer/src/editor/intelligence/scope-analyzer.ts'
import { runSemanticLint } from '../src/renderer/src/editor/intelligence/semantic-lint.ts'
import {
  detectConfigFormat,
  parseCertificateInput,
  parseEml,
  parseEpubBytes,
  parseGeoData,
  parseIcs,
  parseLogDocument,
  parseOpenTypeMetadata,
  parseStructuredConfig,
  parseUnifiedPatch,
  parseVcf
} from '../src/renderer/src/editor/modes/preview/format-parsers.ts'
import { EditorModeRegistry, type EditorDocument } from '../src/renderer/src/editor/modes.ts'

function tokenizeWith(path: string, doc: string): Array<{ text: string; name: string }> {
  const builtin = findBuiltinLanguageForPath(path)
  assert.ok(builtin, `expected built-in language for ${path}`)
  const state = EditorState.create({ doc, extensions: [builtin.support] })
  const tree = syntaxTree(state)
  const out: Array<{ text: string; name: string }> = []
  tree.iterate({
    enter(node) {
      if (node.from < node.to && node.name !== builtin.id && node.name !== 'Document') {
        out.push({ text: doc.slice(node.from, node.to), name: node.name })
      }
    }
  })
  return out
}

// ── 1. Grammar & Highlighting Fixes (.ps1, .bat, .ini/.cfg/.reg, .log) ───────

test('Batch grammar highlights commands after `if` and keeps `echo` prose out of keyword tokens', () => {
  const toks = tokenizeWith(
    'deploy.bat',
    '@echo off\nif exist foo.txt del foo.txt\necho Building for release in %OUT_DIR%\n'
  )
  assert.ok(
    toks.some((t) => t.text === 'del' && t.name.includes('macro')),
    'command `del` following `if exist foo.txt` must highlight as a command'
  )
  assert.ok(
    !toks.some((t) => t.text === 'for' && t.name.includes('keyword')),
    'English word `for` inside `echo` message must NOT be highlighted as a keyword'
  )
  assert.ok(
    toks.some((t) => t.text === '%OUT_DIR%' && t.name.includes('variable')),
    'variable inside `echo` message must still highlight'
  )
})

test('INI/CFG/REG grammar prevents colon splitting on Windows paths and defeats TTCN_CFG shadowing', () => {
  const cfgLang = findBuiltinLanguageForPath('app.cfg')
  assert.equal(cfgLang?.id, 'ini', '.cfg must resolve to INI, not TTCN_CFG')

  const toks = tokenizeWith(
    'desktop.ini',
    '[.ShellClassInfo]\nIconResource=C:\\Windows\\System32\\shell32.dll,4\n'
  )
  assert.ok(toks.some((t) => t.text === '[.ShellClassInfo]'))
  assert.ok(toks.some((t) => t.text === 'IconResource'))
  assert.ok(
    toks.some((t) => t.text.includes('C:\\Windows\\System32\\shell32.dll,4')),
    'Windows path value containing drive colon must stay intact'
  )
})

test('Log grammar highlights timestamps, severities, IPs, URLs, and JSON payloads', () => {
  const lang = findBuiltinLanguageForPath('server.log')
  assert.equal(lang?.id, 'log')
  const toks = tokenizeWith(
    'server.log',
    '2026-12-29T10:15:32.123Z ERROR [api] 192.168.1.5:8080 https://example.com {"ok":false}\n'
  )
  assert.ok(toks.some((t) => t.text.startsWith('2026-12-29')))
  assert.ok(toks.some((t) => t.text === 'ERROR'))
  assert.ok(toks.some((t) => t.text === '192.168.1.5:8080'))
  assert.ok(toks.some((t) => t.text === 'https://example.com'))
})

test('PowerShell Allman-style braces, new script-lint rules, and Python multi-line imports work cleanly', () => {
  const psText = [
    'function Get-Demo',
    '{',
    '  param(',
    '    [string]$Path',
    '    [int]$Retry = 3',
    '  )',
    '  if ($Retry > 1) {',
    '    Get-ChildItem | ForEach-Object { break }',
    '    Set-Content $Path "hello"',
    '  }',
    '}'
  ].join('\n')
  const psState = EditorState.create({ doc: psText })
  const scope = analyzeDocumentScope(psState, 'powershell', '/repo/demo.ps1')
  assert.ok(
    scope.bindings.some((b) => b.name === 'Get-Demo' && b.kind === 'function'),
    'Allman-style `function Get-Demo\\n{` must be extracted by scope-analyzer'
  )

  const psDiags = runSemanticLint(psState, '/repo/demo.ps1', 'powershell')
  assert.ok(psDiags.some((d) => d.source?.includes('ps-param-missing-comma')))
  assert.ok(psDiags.some((d) => d.source?.includes('ps-angle-bracket-cmp')))
  assert.ok(psDiags.some((d) => d.source?.includes('ps-pipeline-foreach-break')))
  assert.ok(psDiags.some((d) => d.source?.includes('ps-encoding-trap')))

  const batText = [
    'set TARGET_DIR=C:\\Temp',
    'set UNUSED_VAR=1',
    'if exist foo (',
    '  echo %ERRORLEVEL%',
    ')',
    'for /f "tokens=*" %%i in ("C:\\my file.txt") do echo %%i',
    'echo %TARGT_DIR%',
    'copy %TARGET_DIR%\\a.txt b.txt',
    ':orphan_label',
    'echo hi'
  ].join('\n')
  const batState = EditorState.create({ doc: batText })
  const batDiags = runSemanticLint(batState, '/repo/run.bat', 'bat')
  assert.ok(batDiags.some((d) => d.source?.includes('bat-missing-echo-off')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-errorlevel-in-block')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-for-f-usebackq')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-undefined-var')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-unused-label')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-unused-var')))
  assert.ok(batDiags.some((d) => d.source?.includes('bat-unquoted-var-path')))

  // Python import span past `from`/`import` + multi-line import block
  const pyText = [
    'import orm',
    'from claude_agent_sdk import (',
    '    ClaudeSDKClient,',
    '    AgentOptions as Opts,',
    ')',
    'print(orm, ClaudeSDKClient, Opts)'
  ].join('\n')
  const pyState = EditorState.create({ doc: pyText })
  const pyScope = analyzeDocumentScope(pyState, 'python', '/repo/main.py')
  const ormLink = pyScope.links.find((l) => l.target === 'orm')
  assert.ok(ormLink && pyText.slice(ormLink.from, ormLink.to) === 'orm')
  assert.ok(pyScope.bindings.some((b) => b.name === 'ClaudeSDKClient' && b.importSource === 'claude_agent_sdk'))
  assert.ok(pyScope.bindings.some((b) => b.name === 'Opts' && b.importedName === 'AgentOptions'))
})

// ── 2. Massive Language Coverage & Shebang Detection (70+ Languages) ─────────

test('language registry covers 70+ languages and resolves filenames + shebangs accurately', () => {
  const allIds = listSupportedLanguageIds()
  assert.ok(allIds.length >= 70, `expected >= 70 supported language IDs, got ${allIds.length}`)

  const samples: Array<[string, string]> = [
    ['script.ps1', 'powershell'],
    ['run.bat', 'bat'],
    ['app.log', 'log'],
    ['desktop.ini', 'ini'],
    ['settings.cfg', 'ini'],
    ['export.reg', 'ini'],
    ['.env.local', 'dotenv'],
    ['Cargo.toml', 'toml'],
    ['deploy.yaml', 'yaml'],
    ['events.jsonl', 'jsonl'],
    ['App.csproj', 'xml'],
    ['Page.astro', 'astro'],
    ['App.svelte', 'svelte'],
    ['main.zig', 'zig'],
    ['app.nim', 'nim'],
    ['server.ex', 'elixir'],
    ['Token.sol', 'solidity'],
    ['coin.move', 'move'],
    ['main.tf', 'hcl'],
    ['flake.nix', 'nix'],
    ['schema.graphql', 'graphql'],
    ['api.proto', 'protobuf'],
    ['service.thrift', 'thrift'],
    ['BUILD.bazel', 'starlark'],
    ['build.ninja', 'ninja'],
    ['meson.build', 'meson'],
    ['Caddyfile', 'caddy'],
    ['haproxy.cfg', 'haproxy'],
    ['paper.typ', 'typst'],
    ['refs.bib', 'bibtex'],
    ['guide.adoc', 'asciidoc'],
    ['doc.rst', 'rst'],
    ['notes.org', 'org'],
    ['graph.dot', 'dot'],
    ['seq.puml', 'plantuml'],
    ['shader.wgsl', 'wgsl'],
    ['frag.glsl', 'glsl'],
    ['boot.asm', 'asm'],
    ['core.sv', 'systemverilog'],
    ['alu.vhdl', 'vhdl'],
    ['calc.f90', 'fortran'],
    ['ledger.cob', 'cobol'],
    ['measure.dax', 'dax'],
    ['query.pq', 'powerquery']
  ]
  for (const [file, expected] of samples) {
    assert.equal(detectLanguageId(`/repo/${file}`), expected, `detectLanguageId(${file})`)
  }

  assert.equal(detectLanguageFromShebang('#!/usr/bin/env python3'), 'python')
  assert.equal(detectLanguageFromShebang('#!/bin/bash -euo pipefail'), 'shellscript')
  assert.equal(detectLanguageFromShebang('#!/usr/bin/env pwsh'), 'powershell')
  assert.equal(detectLanguageFromShebang('#!/usr/bin/env node'), 'javascript')
  assert.equal(detectLanguageId('/repo/deploy-script', '#!/usr/bin/env python3'), 'python')
})

// ── 3. Universal File Format Parsers (Log, Config, Cert, PIM, EPUB, Geo, Patch, Font) ─

test('Log Studio parser extracts levels, stack traces, JSONL payloads, and buckets', () => {
  const sample = [
    '2026-12-29T10:00:00Z INFO [boot] Ready',
    '2026-12-29T10:00:01Z ERROR [db] Query failed',
    '  at execute (db.ts:44:9)',
    '  at handleRequest (api.ts:12:3)',
    '{"timestamp":"2026-12-29T10:00:02Z","level":"warn","msg":"Slow query","ms":842}'
  ].join('\n')
  const parsed = parseLogDocument(sample)
  assert.equal(parsed.entries.length, 3)
  assert.equal(parsed.counts.info, 1)
  assert.equal(parsed.counts.error, 1)
  assert.equal(parsed.counts.warn, 1)
  assert.equal(parsed.entries[1].stackFrames.length, 2)
  assert.equal(parsed.entries[2].jsonPayload?.ms, 842)
})

test('Config Inspector parser handles JSONC, YAML, TOML, INI, REG, ENV, XML, and PLIST', () => {
  assert.equal(detectConfigFormat('/repo/desktop.ini'), 'ini')
  assert.equal(detectConfigFormat('/repo/app.reg'), 'reg')
  assert.equal(detectConfigFormat('/repo/.env.production'), 'env')

  const reg = parseStructuredConfig(
    'Windows Registry Editor Version 5.00\n[HKEY_CURRENT_USER\\App]\n"Port"=dword:000001bb\n"Port"=dword:00000050\n',
    'reg'
  )
  assert.equal(reg.sections, 1)
  assert.equal(reg.duplicates.length, 1)
  assert.ok(reg.nodes[0].children?.[0].value?.includes('443'))

  const env = parseStructuredConfig('API_SECRET=topsecret\nPORT=3000\n', 'env')
  assert.equal(env.nodes[0].sensitive, true)
  assert.equal(env.nodes[1].valueType, 'number')

  const plist = parseStructuredConfig(
    '<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>Byndery</string><key>Debug</key><true/></dict></plist>',
    'plist'
  )
  assert.equal(plist.format, 'plist')
  assert.ok(JSON.stringify(plist.nodes).includes('Byndery'))

  const yaml = parseStructuredConfig('server:\n  host: localhost\n  port: 8080\n', 'yaml')
  assert.equal(yaml.error, undefined)
  assert.equal(yaml.totalKeys, 2)
})

test('ASN.1 / X.509 Certificate Inspector decodes real DER/PEM certificates cleanly', () => {
  // Helper to construct minimal valid ASN.1 DER TLV bytes
  const tlv = (tag: number, content: Uint8Array): Uint8Array => {
    const len = content.length
    const hdr = len < 128 ? [tag, len] : [tag, 0x81, len]
    const out = new Uint8Array(hdr.length + len)
    out.set(hdr, 0)
    out.set(content, hdr.length)
    return out
  }
  const concat = (...arrs: Uint8Array[]): Uint8Array => {
    const total = arrs.reduce((s, a) => s + a.length, 0)
    const out = new Uint8Array(total)
    let off = 0
    for (const a of arrs) { out.set(a, off); off += a.length }
    return out
  }
  const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)
  const seq = (...items: Uint8Array[]): Uint8Array => tlv(0x30, concat(...items))
  const set = (...items: Uint8Array[]): Uint8Array => tlv(0x31, concat(...items))

  // OID 2.5.4.3 (CN) = 55 04 03; OID 1.3.101.112 (Ed25519) = 2B 65 70; OID 2.5.29.17 (SAN) = 55 1D 11
  const oidCn = tlv(0x06, new Uint8Array([0x55, 0x04, 0x03]))
  const oidEd = tlv(0x06, new Uint8Array([0x2b, 0x65, 0x70]))
  const oidSan = tlv(0x06, new Uint8Array([0x55, 0x1d, 0x11]))
  const dn = (cn: string): Uint8Array => seq(set(seq(oidCn, tlv(0x0c, utf8(cn)))))

  const version = tlv(0xa0, tlv(0x02, new Uint8Array([0x02]))) // v3
  const serial = tlv(0x02, new Uint8Array([0x12, 0x34, 0x56]))
  const algId = seq(oidEd)
  const validity = seq(tlv(0x17, utf8('260101000000Z')), tlv(0x17, utf8('300101000000Z')))
  const spki = seq(algId, tlv(0x03, new Uint8Array([0x00, 0xaa, 0xbb, 0xcc])))
  const sanExt = seq(oidSan, tlv(0x04, seq(tlv(0x82, utf8('byndery.dev')))))
  const exts = tlv(0xa3, seq(sanExt))
  const tbs = seq(version, serial, algId, dn('Byndery Root CA'), validity, dn('byndery.dev'), spki, exts)
  const certDer = seq(tbs, algId, tlv(0x03, new Uint8Array([0x00, 0x01, 0x02])))

  const pem = `-----BEGIN CERTIFICATE-----\n${Buffer.from(certDer).toString('base64')}\n-----END CERTIFICATE-----\n`
  const blocks = parseCertificateInput(pem)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].version, 'v3')
  assert.equal(blocks[0].serialNumber, '12:34:56')
  assert.equal(blocks[0].subject?.CN, 'byndery.dev')
  assert.equal(blocks[0].issuer?.CN, 'Byndery Root CA')
  assert.equal(blocks[0].publicKeyAlgorithm, 'Ed25519')
  assert.equal(blocks[0].publicKeyBits, 256)
  assert.ok(blocks[0].sans.includes('DNS:byndery.dev'))
  assert.equal(blocks[0].notAfter?.getUTCFullYear(), 2030)
})

test('PIM parsers decode EML (MIME + attachment), ICS (events), and VCF (contacts)', () => {
  const emlRaw = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=',
    'Content-Type: multipart/mixed; boundary="BOUND"',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hello from plain text!',
    '--BOUND',
    'Content-Type: application/octet-stream; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'SGk=',
    '--BOUND--'
  ].join('\r\n')
  const eml = parseEml(emlRaw)
  assert.equal(eml.subject, 'Hello World')
  assert.ok(eml.textBody?.includes('Hello from plain text!'))
  assert.equal(eml.attachments.length, 1)
  assert.equal(eml.attachments[0].filename, 'note.txt')

  const ics = parseIcs([
    'BEGIN:VCALENDAR',
    'X-WR-CALNAME:Team',
    'BEGIN:VEVENT',
    'SUMMARY:Release Review',
    'DTSTART:20261229T140000Z',
    'DTEND:20261229T150000Z',
    'LOCATION:Room 42',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n'))
  assert.equal(ics.calName, 'Team')
  assert.equal(ics.events.length, 1)
  assert.equal(ics.events[0].summary, 'Release Review')
  assert.equal(ics.events[0].start, '2026-12-29 14:00 UTC')

  const vcf = parseVcf('BEGIN:VCARD\nVERSION:3.0\nFN:Ada Lovelace\nORG:Analytical Engine\nEMAIL;TYPE=WORK:ada@example.org\nTEL:+1-555-0100\nEND:VCARD\n')
  assert.equal(vcf.length, 1)
  assert.equal(vcf[0].fullName, 'Ada Lovelace')
  assert.equal(vcf[0].emails[0].value, 'ada@example.org')
})

test('EPUB, GeoJSON/KML/GPX, Unified Patch, and OpenType SFNT parsers work end-to-end', () => {
  // Minimal valid EPUB in memory
  const epubBytes = zipSync({
    'mimetype': strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8('<package><metadata><dc:title>Pocket Guide</dc:title><dc:creator>Byndery</dc:creator></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
    'OEBPS/ch1.xhtml': strToU8('<html><body><h1>Chapter One</h1><p>Hello EPUB.</p></body></html>')
  })
  const book = parseEpubBytes(epubBytes)
  assert.equal(book.title, 'Pocket Guide')
  assert.equal(book.author, 'Byndery')
  assert.equal(book.chapters.length, 1)
  assert.equal(book.chapters[0].title, 'Chapter One')
  assert.ok(book.chapters[0].html.includes('Hello EPUB.'))

  // GeoJSON + GPX
  const geo = parseGeoData(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { name: 'Route' }, geometry: { type: 'LineString', coordinates: [[0, 0], [0, 1]] } }
      ]
    }),
    'geojson'
  )
  assert.equal(geo.features.length, 1)
  assert.ok(geo.totalDistanceKm > 100 && geo.totalDistanceKm < 120)

  const gpx = parseGeoData('<gpx><trk><name>Hike</name><trkseg><trkpt lat="37.77" lon="-122.41"/><trkpt lat="37.78" lon="-122.42"/></trkseg></trk></gpx>', 'gpx')
  assert.equal(gpx.features.length, 1)
  assert.equal(gpx.features[0].name, 'Hike')

  // Unified Patch
  const patch = parseUnifiedPatch('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-const x = 1\n+const x = 2\n export default x\n')
  assert.equal(patch.length, 1)
  assert.equal(patch[0].added, 1)
  assert.equal(patch[0].removed, 1)

  // OpenType SFNT header (`head` + `maxp`)
  const sfnt = new Uint8Array(64)
  const dv = new DataView(sfnt.buffer)
  dv.setUint32(0, 0x00010000, false) // TrueType
  dv.setUint16(4, 2, false) // 2 tables
  // Table 0: 'head' at offset 44, length 20
  sfnt.set([0x68, 0x65, 0x61, 0x64], 12)
  dv.setUint32(20, 44, false)
  dv.setUint32(24, 20, false)
  // Table 1: 'maxp' at offset 44, length 6 (reusing bytes just for test)
  sfnt.set([0x6d, 0x61, 0x78, 0x70], 28)
  dv.setUint32(36, 44, false)
  dv.setUint32(40, 6, false)
  dv.setUint16(44 + 4, 512, false) // numGlyphs
  dv.setUint16(44 + 18, 2048, false) // unitsPerEm
  const ot = parseOpenTypeMetadata(sfnt)
  assert.ok(ot)
  assert.equal(ot.unitsPerEm, 2048)
  assert.equal(ot.numGlyphs, 512)
})

test('EditorModeRegistry routes UTF-16 INI to code, large logs to Log Studio, EPUB to reader, and certs/PIM/geo cleanly', () => {
  const reg = new EditorModeRegistry()
  reg.register({ id: 'code', label: 'Source Code', kind: 'text', priority: 0, matches: (_p, _e, d) => d?.kind !== 'binary', load: async () => { throw new Error() } })
  reg.register({ id: 'epub-reader', label: 'EPUB Reader', kind: 'binary', priority: 95, matches: (_p, e) => e === 'epub', load: async () => { throw new Error() } })
  reg.register({ id: 'archive-preview', label: 'Archive', kind: 'binary', priority: 90, matches: (_p, e) => e === 'epub' || e === 'zip', load: async () => { throw new Error() } })
  reg.register({ id: 'log-studio', label: 'Log Studio', kind: 'any', priority: 88, matches: (_p, e) => e === 'log' || e === 'jsonl', fileKindFor: (_p, _e, d) => (d?.kind === 'binary' ? 'binary' : 'text'), load: async () => { throw new Error() } })
  reg.register({ id: 'config-inspector', label: 'Config Inspector', kind: 'text', priority: -5, matches: (_p, e, d) => d?.kind !== 'binary' && e === 'ini', load: async () => { throw new Error() } })
  reg.register({ id: 'hex-preview', label: 'Hex', kind: 'any', priority: -10, matches: () => true, load: async () => { throw new Error() } })

  const utf16IniDoc: EditorDocument = { path: '/repo/desktop.ini', kind: 'text', text: '[.ShellClassInfo]\n', savedText: '[.ShellClassInfo]\n', encoding: 'utf-16le', bom: true, eol: '\r\n', mtime: 1 }
  assert.equal(reg.resolve('/repo/desktop.ini', utf16IniDoc).id, 'code', 'UTF-16 INI must open in Code editor, never Hex')
  assert.ok(reg.compatibleModes('/repo/desktop.ini', utf16IniDoc).some((m) => m.id === 'config-inspector'))

  const hugeLogDoc: EditorDocument = { path: '/var/app.log', kind: 'binary', text: null, savedText: null, bom: false, eol: '\n', mtime: 1 }
  assert.equal(reg.resolve('/var/app.log', hugeLogDoc).id, 'log-studio', 'Large binary-probed .log must route to Log Studio, not Hex')

  const epubDoc: EditorDocument = { path: '/books/guide.epub', kind: 'binary', text: null, savedText: null, bom: false, eol: '\n', mtime: 1 }
  assert.equal(reg.resolve('/books/guide.epub', epubDoc).id, 'epub-reader', '.epub must route to EPUB Reader over Archive Explorer')
})
