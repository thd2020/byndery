import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  EditorModeRegistry,
  resolveTabDirtyChange,
  type EditorDocument,
  type EditorModeContribution,
  type EditorModeInstance
} from '../src/renderer/src/editor/modes.ts'

const noopFactory = async () => () => ({}) as unknown as EditorModeInstance

function buildRegistry(): EditorModeRegistry {
  const reg = new EditorModeRegistry()
  const modes: EditorModeContribution[] = [
    {
      id: 'diff',
      label: 'Diff Review',
      kind: 'text',
      priority: 200,
      matches: (_p, _e, doc) => !!doc?.diff,
      load: noopFactory
    },
    {
      id: 'cloud-shortcut',
      label: 'Cloud Shortcut',
      kind: 'text',
      priority: 120,
      matches: (_p, ext, doc) =>
        doc?.kind !== 'binary' &&
        /^(gdoc|gsheet|gslides|gdraw|gform|gmap|gsite|gscript)$/i.test(ext),
      load: noopFactory
    },
    {
      id: 'delimited',
      label: 'Delimited Table',
      kind: 'text',
      priority: 120,
      matches: (_p, ext, doc) => doc?.kind !== 'binary' && /^(csv|tsv|psv|tab)$/i.test(ext),
      load: noopFactory
    },
    {
      id: 'workbook',
      label: 'Workbook',
      kind: 'binary',
      priority: 120,
      matches: (_p, ext) => /^(xlsx|xlsm|xlsb|xls|ods)$/i.test(ext),
      load: noopFactory
    },
    {
      id: 'document',
      label: 'Document',
      kind: 'binary',
      priority: 120,
      matches: (_p, ext) => /^(docx|docm|dotx|dotm|doc|odt|rtf)$/i.test(ext),
      fileKindFor: (_p, ext) => (ext.toLowerCase() === 'rtf' ? 'text' : 'binary'),
      load: noopFactory
    },
    {
      id: 'presentation',
      label: 'Presentation',
      kind: 'binary',
      priority: 120,
      matches: (_p, ext) => /^(pptx|pptm|ppsx|potx|ppt|odp)$/i.test(ext),
      load: noopFactory
    },
    {
      id: 'pdf',
      label: 'PDF',
      kind: 'binary',
      priority: 120,
      matches: (_p, ext) => ext.toLowerCase() === 'pdf',
      load: noopFactory
    },
    {
      id: 'code',
      label: 'Source Code',
      kind: 'text',
      priority: 0,
      matches: (_p, _e, doc) => doc?.kind !== 'binary',
      load: noopFactory
    },
    {
      id: 'hex-preview',
      label: 'Hex Preview',
      kind: 'binary',
      priority: -10,
      matches: () => true,
      load: noopFactory
    }
  ]
  for (const m of modes) reg.register(m)
  return reg
}

test('resolveTabDirtyChange tracks dirty state for editable binary modes (Office & PDF)', () => {
  // Editable binary preview tab becomes dirty -> should mark dirty and pin preview
  const toDirty = resolveTabDirtyChange(
    { closed: false, readOnly: false, kind: 'binary', dirty: false, preview: true },
    true
  )
  assert.deepEqual(toDirty, { ignored: false, dirty: true, changed: true, shouldPin: true })

  // Editable binary tab becomes clean after Undo or Save
  const toClean = resolveTabDirtyChange(
    { closed: false, readOnly: false, kind: 'binary', dirty: true, preview: false },
    false
  )
  assert.deepEqual(toClean, { ignored: false, dirty: false, changed: true, shouldPin: false })

  // Duplicate dirty signal does not report a change or re-pin already-pinned tab
  const sameDirty = resolveTabDirtyChange(
    { closed: false, readOnly: false, kind: 'binary', dirty: true, preview: false },
    true
  )
  assert.deepEqual(sameDirty, { ignored: false, dirty: true, changed: false, shouldPin: false })
})

test('resolveTabDirtyChange ignores read-only modes and closed tabs', () => {
  // Read-only fallback or preview binary mode must never mark dirty
  const roBinary = resolveTabDirtyChange(
    { closed: false, readOnly: true, kind: 'binary', dirty: false, preview: true },
    true
  )
  assert.deepEqual(roBinary, { ignored: true, dirty: false, changed: false, shouldPin: false })

  // Read-only text mode (e.g. cloud-shortcut) must never mark dirty
  const roText = resolveTabDirtyChange(
    { closed: false, readOnly: true, kind: 'text', dirty: false, preview: true },
    true
  )
  assert.deepEqual(roText, { ignored: true, dirty: false, changed: false, shouldPin: false })

  // Closed tab ignores late postMessage dirty notifications
  const closedTab = resolveTabDirtyChange(
    { closed: true, readOnly: false, kind: 'binary', dirty: false, preview: false },
    true
  )
  assert.deepEqual(closedTab, { ignored: true, dirty: false, changed: false, shouldPin: false })
})

test('EditorModeRegistry routes delimited, Office binary, RTF text, PDF, and cloud shortcuts cleanly', () => {
  const reg = buildRegistry()

  assert.equal(reg.resolve('/repo/data.csv').id, 'delimited')
  assert.equal(reg.resolve('/repo/data.tsv').id, 'delimited')
  assert.equal(reg.resolve('/repo/model.xlsx').id, 'workbook')
  assert.equal(reg.resolve('/repo/model.xlsm').id, 'workbook')
  assert.equal(reg.resolve('/repo/legacy.xls').id, 'workbook')
  assert.equal(reg.resolve('/repo/spec.docx').id, 'document')
  assert.equal(reg.resolve('/repo/notes.rtf').id, 'document')
  assert.equal(reg.resolve('/repo/deck.pptx').id, 'presentation')
  assert.equal(reg.resolve('/repo/paper.pdf').id, 'pdf')
  assert.equal(reg.resolve('/repo/Roadmap.gdoc').id, 'cloud-shortcut')
  assert.equal(reg.resolve('/repo/Budget.gsheet').id, 'cloud-shortcut')
  assert.equal(reg.resolve('/repo/Pitch.gslides').id, 'cloud-shortcut')

  // fileKindFor distinguishes text RTF & delimited vs binary Office
  assert.equal(reg.resolveFileKind(reg.resolve('/repo/notes.rtf'), '/repo/notes.rtf'), 'text')
  assert.equal(reg.resolveFileKind(reg.resolve('/repo/spec.docx'), '/repo/spec.docx'), 'binary')
  assert.equal(reg.resolveFileKind(reg.resolve('/repo/data.csv'), '/repo/data.csv'), 'text')
  assert.equal(reg.resolveFileKind(reg.resolve('/repo/model.xlsx'), '/repo/model.xlsx'), 'binary')

  // Compatible modes for .xlsx allow switching between workbook and hex-preview (binary)
  const binaryDoc: EditorDocument = {
    path: '/repo/model.xlsx',
    kind: 'binary',
    text: null,
    savedText: null,
    bom: false,
    eol: '\n',
    mtime: 1
  }
  const compatIds = reg.compatibleModes('/repo/model.xlsx', binaryDoc).map((m) => m.id)
  assert.deepEqual(compatIds, ['workbook', 'hex-preview'])
})

test('host.ts fixes binary dirty tracking, guards binary mode switches, and wires saveToPath + thin modes', () => {
  const hostSrc = readFileSync(
    new URL('../src/renderer/src/editor/host.ts', import.meta.url),
    'utf8'
  )

  // Regression guard: old binary dirty short-circuit must stay gone
  assert.equal(
    hostSrc.includes("if (tab.closed || tab.doc.kind === 'binary') return"),
    false,
    'host.ts must not drop onDirtyChange for binary tabs'
  )
  assert.ok(hostSrc.includes('resolveTabDirtyChange('), 'host.ts must delegate onDirtyChange to resolveTabDirtyChange')

  // Dirty binary mode-switch confirmation guard
  assert.ok(
    hostSrc.includes('Save changes to ${this.titleOf(tab)} before switching mode?'),
    'switchTabMode must prompt before discarding unsaved binary edits'
  )

  // Custom surgical save hook for Univer .xlsx/.xlsm
  assert.ok(hostSrc.includes('tab.instance.saveToPath('), 'save() must support saveToPath')
  assert.ok(hostSrc.includes('tab.instance?.saveToPath'), 'saveAs() must support saveToPath')

  // Builtin mode registration points to delimited + thin office + cloud-shortcut + notebook + vector-diagram, not deleted dirs
  assert.ok(hostSrc.includes('./modes/office/cloud-shortcut'))
  assert.ok(hostSrc.includes('./modes/delimited/index'))
  assert.ok(hostSrc.includes('./modes/office/index'))
  assert.ok(hostSrc.includes('./modes/notebook/index'))
  assert.ok(hostSrc.includes('./modes/vector-diagram/index'))
  assert.equal(hostSrc.includes('./modes/workbook/'), false)
  assert.equal(hostSrc.includes('./modes/document/'), false)
  assert.equal(hostSrc.includes('./modes/presentation/'), false)

  // #1: Keep-alive slot support preserves stateful Office iframes across tab switches
  assert.ok(hostSrc.includes('ephemeralMountEl'), 'host.ts must separate ephemeral and keep-alive mount slots')
  assert.ok(hostSrc.includes('ed-keepalive-slot'), 'host.ts must create per-tab keep-alive slots')
  assert.ok(hostSrc.includes('tab.instance.deactivate?.()'), 'deactivateTabInstance must deactivate without unmounting')
  assert.ok(hostSrc.includes('tab.instance.reactivate?.(this.modeSlots())'), 'activate must reactivate kept-alive tabs')

  // #3: Text save() and saveAs() must use serializeBytes when provided (e.g. RTF in Umo Editor)
  assert.ok(
    hostSrc.includes('tab.instance.serializeBytes(textCurExt)'),
    'text save() must serialize via serializeBytes for editable modes like RTF in Umo'
  )
  assert.ok(
    hostSrc.includes('tab.instance.serializeBytes(destExt)'),
    'text saveAs() must serialize via serializeBytes before falling back to getText()'
  )

  // #4: saveFiltersForExt must not offer unsupported ODF write extensions
  assert.equal(hostSrc.includes("extensions: ['ods']"), false)
  assert.equal(hostSrc.includes("extensions: ['odt']"), false)
  assert.equal(hostSrc.includes("extensions: ['odp']"), false)

  // #11 & #13: CI installs Rust stable >= 1.89 and main.ts removes stale .doc-root/.pres-root selectors
  const ciYml = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.ok(ciYml.includes('rustup toolchain install stable'), 'ci.yml must install Rust stable toolchain')
  assert.ok(ciYml.includes('clippy'), 'ci.yml must include clippy component')

  const mainSrc = readFileSync(new URL('../src/renderer/src/main.ts', import.meta.url), 'utf8')
  assert.equal(mainSrc.includes('.doc-root'), false, 'main.ts must not retain deleted .doc-root selectors')
  assert.equal(mainSrc.includes('.pres-root'), false, 'main.ts must not retain deleted .pres-root selectors')
  assert.ok(mainSrc.includes('.wb-root'), 'main.ts must keep .wb-root selector for delimited mode')
})
