// Native Jupyter Notebook (`.ipynb`) Viewer & Editor Mode (`notebook`, priority 115).
// Supports `Notebook | Raw JSON` toggle, lossless nbformat v4.x round-trip serialization,
// lazy-focused CodeMirror 6 cell editors, rich Markdown (Marked + KaTeX + Mermaid),
// full MIME outputs + built-in SGR ANSI renderer, Outline rail, and `Ctrl+L` cell refs.

import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  codeFolding,
  foldGutter,
  foldKeymap,
  indentOnInput,
  type LanguageSupport
} from '@codemirror/language'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import { t } from '../../../../../shared/i18n/index.ts'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import {
  applyMinimalDiff,
  baseThemeExtensions,
  clearFlashTimer,
  flashField,
  loadLanguageByName
} from '../../cm-core'
import {
  createLanguageIntelligence,
  type LanguageIntelligenceController
} from '../../intelligence'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'
import { ansiToHtml, stripAnsi } from './ansi'
import {
  addCell,
  buildNotebookAgentReference,
  changeCellType,
  clearAllOutputs,
  clearCellOutputs,
  createEmptyNotebook,
  deleteCell,
  detectNotebookLanguage,
  extractNotebookOutline,
  findCellIndexForRawJsonLine,
  joinNotebookLines,
  moveCell,
  notebookKernelLabel,
  parseNotebookJson,
  readMimeString,
  selectPreferredMime,
  serializeNotebookJson,
  updateCellSource,
  type NotebookCell,
  type NotebookCellType,
  type NotebookDocument,
  type NotebookOutput,
  type NotebookViewMode
} from './model'
import {
  renderJsonTree,
  renderLatexOutput,
  renderMarkdownCellInto,
  renderSanitizedHtmlOutput,
  renderSanitizedSvgOutput
} from './rich-render'
import './notebook.css'

interface StashedNotebookState {
  viewMode: NotebookViewMode
  activeCellUid: string | null
  editingMarkdownUid: string | null
  outlineOpen: boolean
  outlineHeadingsOnly: boolean
  collapsedOutputs: string[]
  searchQuery: string
  scrollTop: number
}

function formatParseError(raw: string): string {
  if (raw === 'Notebook root must be a JSON object.') return t('modes.notebook.errRootObject')
  if (raw === 'Notebook JSON is missing a valid "cells" array.') return t('modes.notebook.errMissingCells')
  if (raw.startsWith('Invalid notebook JSON: ')) {
    return t('modes.notebook.errInvalidJson', { detail: raw.slice('Invalid notebook JSON: '.length) })
  }
  return raw
}

function cellTypeLabel(cellType: NotebookCellType): string {
  if (cellType === 'code') return t('modes.notebook.cellTypeCode')
  if (cellType === 'markdown') return t('modes.notebook.cellTypeMarkdown')
  return t('modes.notebook.cellTypeRaw')
}

function formatOutputBarLabel(count: number, execCount: number | null | undefined): string {
  return execCount != null
    ? t('modes.notebook.outputCountExec', { count, exec: String(execCount) })
    : t('modes.notebook.outputCount', { count })
}

function outputPlainSummary(outputs: NotebookOutput[]): string {
  const chunks: string[] = []
  for (const out of outputs) {
    if (out.output_type === 'stream') {
      chunks.push(stripAnsi(joinNotebookLines(out.text)))
    } else if (out.output_type === 'error') {
      const tb = Array.isArray(out.traceback) ? out.traceback.map(stripAnsi).join('\n') : ''
      chunks.push(tb || `${out.ename ?? t('modes.notebook.errorFallback')}: ${out.evalue ?? ''}`)
    } else if (out.data && 'text/plain' in out.data) {
      chunks.push(stripAnsi(readMimeString(out.data, 'text/plain')))
    }
  }
  return chunks.join('\n').trim()
}

export function createNotebookMode(ctx: ModeHostContext): EditorModeInstance {
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  let rawText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? rawText
  let savedEol = ctx.doc.eol

  // Initial parse
  const initialParse = parseNotebookJson(rawText)
  let nbDoc: NotebookDocument = initialParse.ok ? initialParse.doc : createEmptyNotebook()
  let parseError: string | null = initialParse.ok ? null : initialParse.error
  let viewMode: NotebookViewMode = initialParse.ok ? 'notebook' : 'json'

  let activeCellUid: string | null = nbDoc.cells[0]?.uid ?? null
  let editingMarkdownUid: string | null = null
  let outlineOpen = false
  let outlineHeadingsOnly = false
  let searchQuery = ''
  let savedScrollTop = 0
  const collapsedOutputs = new Set<string>()

  // Cached language supports (lazy loaded once per notebook language)
  let codeLangId = detectNotebookLanguage(nbDoc)
  let codeLangSupport: LanguageSupport | null = null
  let mdLangSupport: LanguageSupport | null = null
  let jsonLangSupport: LanguageSupport | null = null

  // Active lazy-focused CodeMirror cell editor (at most 1 mounted at a time!)
  let activeCellView: EditorView | null = null
  let activeCellViewUid: string | null = null
  let activeCellIntel: LanguageIntelligenceController | null = null
  const cellThemeSlot = new Compartment()
  const cellLangSlot = new Compartment()
  const cellWrapSlot = new Compartment()

  // Raw JSON CodeMirror view (mounted only when viewMode === 'json')
  let jsonView: EditorView | null = null
  let jsonIntel: LanguageIntelligenceController | null = null
  const jsonThemeSlot = new Compartment()
  const jsonLangSlot = new Compartment()
  const jsonLineNumSlot = new Compartment()
  const jsonWrapSlot = new Compartment()

  // Async render generation counter (prevents stale async Markdown/HTML output writes)
  let renderGen = 0

  // Mounted DOM references
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let topbarEl: HTMLDivElement | null = null
  let parseErrorEl: HTMLDivElement | null = null
  let scrollEl: HTMLDivElement | null = null
  let canvasEl: HTMLDivElement | null = null
  let jsonHostEl: HTMLDivElement | null = null
  let searchInputEl: HTMLInputElement | null = null
  let outlineBtnEl: HTMLButtonElement | null = null
  const segBtns = new Map<NotebookViewMode, HTMLButtonElement>()
  const cellElements = new Map<string, HTMLElement>()

  const isDirty = (): boolean => rawText !== savedText || ctx.doc.eol !== savedEol

  function syncRawFromModel(): void {
    rawText = serializeNotebookJson(nbDoc)
    ctx.doc.text = rawText
    ctx.onDirtyChange(isDirty())
  }

  function ensureLanguagesLoaded(): void {
    const nextLang = detectNotebookLanguage(nbDoc)
    if (nextLang !== codeLangId || !codeLangSupport) {
      codeLangId = nextLang
      void loadLanguageByName(codeLangId).then((sup) => {
        if (disposed || !sup) return
        codeLangSupport = sup
        if (activeCellView && activeCellViewUid) {
          const cell = nbDoc.cells.find((c) => c.uid === activeCellViewUid)
          if (cell?.cell_type === 'code') {
            activeCellView.dispatch({ effects: cellLangSlot.reconfigure(sup) })
          }
        }
      })
    }
    if (!mdLangSupport) {
      void loadLanguageByName('markdown').then((sup) => {
        if (disposed || !sup) return
        mdLangSupport = sup
        if (activeCellView && activeCellViewUid) {
          const cell = nbDoc.cells.find((c) => c.uid === activeCellViewUid)
          if (cell?.cell_type === 'markdown') {
            activeCellView.dispatch({ effects: cellLangSlot.reconfigure(sup) })
          }
        }
      })
    }
    if (!jsonLangSupport) {
      void loadLanguageByName('json').then((sup) => {
        if (disposed || !sup) return
        jsonLangSupport = sup
        if (jsonView) {
          jsonView.dispatch({ effects: jsonLangSlot.reconfigure(sup) })
        }
      })
    }
  }

  function destroyActiveCellEditor(): void {
    if (activeCellView) {
      activeCellView.destroy()
      activeCellView = null
    }
    activeCellViewUid = null
    activeCellIntel = null
  }

  function destroyJsonEditor(): void {
    if (jsonView) {
      clearFlashTimer(jsonView)
      jsonView.destroy()
      jsonView = null
    }
    jsonIntel = null
  }

  function cellIndexOf(uid: string | null): number {
    if (!uid) return -1
    return nbDoc.cells.findIndex((c) => c.uid === uid)
  }

  function setActiveCell(uid: string | null, opts: { editCell?: boolean; scroll?: boolean } = {}): void {
    const prevMdEdit = editingMarkdownUid
    if (prevMdEdit && prevMdEdit !== uid) {
      editingMarkdownUid = null
    }
    if (activeCellViewUid && activeCellViewUid !== uid) {
      destroyActiveCellEditor()
    }
    activeCellUid = uid

    if (uid && opts.editCell) {
      const cell = nbDoc.cells.find((c) => c.uid === uid)
      if (cell?.cell_type === 'markdown') {
        editingMarkdownUid = uid
      }
    }

    renderNotebookCells()
    renderOutlineRail()
    updateStatus()
    ctx.onSelectionChange()

    if (uid && opts.editCell) {
      mountCellEditor(uid)
    }
    if (uid && opts.scroll) {
      const el = cellElements.get(uid)
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }

  function mountCellEditor(uid: string): void {
    const cell = nbDoc.cells.find((c) => c.uid === uid)
    const card = cellElements.get(uid)
    if (!cell || !card || disposed) return
    const host = card.querySelector<HTMLElement>('.nb-cell-editor-wrap')
    if (!host) return

    if (activeCellView && activeCellViewUid === uid) {
      activeCellView.focus()
      return
    }

    destroyActiveCellEditor()
    host.replaceChildren()

    const langExt: Extension =
      cell.cell_type === 'code'
        ? (codeLangSupport ?? [])
        : cell.cell_type === 'markdown'
          ? (mdLangSupport ?? [])
          : []

    const commitMarkdownAndAdvance = (advance: boolean): boolean => {
      if (cell.cell_type !== 'markdown') return false
      editingMarkdownUid = null
      destroyActiveCellEditor()
      const idx = cellIndexOf(uid)
      const nextUid = advance && idx >= 0 && idx + 1 < nbDoc.cells.length ? nbDoc.cells[idx + 1].uid : uid
      activeCellUid = nextUid
      renderNotebookCells()
      renderOutlineRail()
      updateStatus()
      return true
    }

    const cellIntel = createLanguageIntelligence({
      modeKind: 'notebook-cell',
      getPath: () => ctx.doc.path,
      getLanguageId: () =>
        cell.cell_type === 'code'
          ? codeLangId
          : cell.cell_type === 'markdown'
            ? 'markdown'
            : 'plaintext',
      getRoot: () => ctx.root(),
      getSettings: () => settings,
      isDark: () => dark,
      openFile: (path, opts) => ctx.openFile(path, opts),
      openExternal: (url) => ctx.openExternal(url),
      notify: (msg, k) => ctx.notify(msg, k)
    })
    activeCellIntel = cellIntel

    const cmView = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: cell.source,
        extensions: [
          highlightSpecialChars(),
          history(),
          drawSelection(),
          dropCursor(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          cellThemeSlot.of(baseThemeExtensions(dark, settings)),
          cellLangSlot.of(langExt),
          cellWrapSlot.of(
            cell.cell_type === 'markdown' || settings.wordWrap ? EditorView.lineWrapping : []
          ),
          cellIntel.extension,
          keymap.of([
            {
              key: 'Shift-Enter',
              run: () => commitMarkdownAndAdvance(true)
            },
            {
              key: 'Mod-Enter',
              run: () => commitMarkdownAndAdvance(false)
            },
            {
              key: 'Escape',
              run: () => commitMarkdownAndAdvance(false)
            },
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            indentWithTab
          ]),
          EditorView.updateListener.of((u) => {
            if (disposed) return
            if (u.docChanged) {
              const nextSrc = u.state.doc.toString()
              nbDoc = updateCellSource(nbDoc, uid, nextSrc)
              syncRawFromModel()
              if (cell.cell_type === 'markdown') {
                renderOutlineRail()
              }
            }
            if (u.selectionSet || u.docChanged) {
              ctx.onSelectionChange()
              updateStatus()
            }
          })
        ]
      })
    })

    activeCellView = cmView
    activeCellViewUid = uid
    cmView.focus()
  }

  // ── Mutations ──────────────────────────────────────────────────────────────

  function handleAddCell(index: number, type: NotebookCellType): void {
    destroyActiveCellEditor()
    const res = addCell(nbDoc, index, type)
    nbDoc = res.doc
    activeCellUid = res.cell.uid
    editingMarkdownUid = type === 'markdown' ? res.cell.uid : null
    syncRawFromModel()
    renderTopbar()
    renderNotebookCells()
    renderOutlineRail()
    updateStatus()
    mountCellEditor(res.cell.uid)
    const el = cellElements.get(res.cell.uid)
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  function handleDeleteCell(uid: string): void {
    const idx = cellIndexOf(uid)
    if (activeCellViewUid === uid) destroyActiveCellEditor()
    if (editingMarkdownUid === uid) editingMarkdownUid = null
    nbDoc = deleteCell(nbDoc, uid)
    collapsedOutputs.delete(uid)
    const nextCell = nbDoc.cells[Math.min(idx, nbDoc.cells.length - 1)] ?? null
    activeCellUid = nextCell?.uid ?? null
    syncRawFromModel()
    renderTopbar()
    renderNotebookCells()
    renderOutlineRail()
    updateStatus()
  }

  function handleMoveCell(uid: string, delta: -1 | 1): void {
    const wasEditing = activeCellViewUid === uid
    if (wasEditing) destroyActiveCellEditor()
    nbDoc = moveCell(nbDoc, uid, delta)
    syncRawFromModel()
    renderNotebookCells()
    renderOutlineRail()
    if (wasEditing) mountCellEditor(uid)
    cellElements.get(uid)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  function handleChangeCellType(uid: string, nextType: NotebookCellType): void {
    const wasEditing = activeCellViewUid === uid
    if (wasEditing) destroyActiveCellEditor()
    nbDoc = changeCellType(nbDoc, uid, nextType)
    editingMarkdownUid = nextType === 'markdown' && wasEditing ? uid : null
    syncRawFromModel()
    renderTopbar()
    renderNotebookCells()
    renderOutlineRail()
    updateStatus()
    if (wasEditing) mountCellEditor(uid)
  }

  function handleClearCellOutputs(uid: string): void {
    nbDoc = clearCellOutputs(nbDoc, uid)
    syncRawFromModel()
    renderNotebookCells()
    updateStatus()
  }

  function handleClearAllOutputs(): void {
    nbDoc = clearAllOutputs(nbDoc)
    syncRawFromModel()
    renderNotebookCells()
    updateStatus()
    ctx.notify(t('modes.notebook.clearedAllOutputs'), 'info')
  }

  function toggleAllOutputsCollapsed(): void {
    const codeWithOut = nbDoc.cells.filter((c) => c.cell_type === 'code' && (c.outputs?.length ?? 0) > 0)
    const allCollapsed = codeWithOut.length > 0 && codeWithOut.every((c) => collapsedOutputs.has(c.uid))
    if (allCollapsed) {
      collapsedOutputs.clear()
    } else {
      for (const c of codeWithOut) collapsedOutputs.add(c.uid)
    }
    renderNotebookCells()
  }

  // ── View Mode Switching (`Notebook | Raw JSON`) ────────────────────────────

  function setViewMode(next: NotebookViewMode): void {
    if (next === viewMode) return

    if (next === 'notebook') {
      // Validate raw JSON before switching back to Notebook view
      const parsed = parseNotebookJson(rawText)
      if (!parsed.ok) {
        parseError = parsed.error
        renderParseErrorBanner()
        ctx.notify(t('modes.notebook.fixJsonSyntaxWarn'), 'warn')
        return
      }
      parseError = null
      nbDoc = parsed.doc
      if (!nbDoc.cells.some((c) => c.uid === activeCellUid)) {
        activeCellUid = nbDoc.cells[0]?.uid ?? null
      }
      editingMarkdownUid = null
      destroyJsonEditor()
      viewMode = 'notebook'
      ensureLanguagesLoaded()
    } else {
      destroyActiveCellEditor()
      editingMarkdownUid = null
      if (scrollEl) savedScrollTop = scrollEl.scrollTop
      viewMode = 'json'
    }

    updateViewModeUI()
    renderActiveView()
    renderOutlineRail()
    updateStatus()
    ctx.onSelectionChange()
  }

  function updateViewModeUI(): void {
    for (const [m, btn] of segBtns) {
      btn.setAttribute('aria-pressed', String(m === viewMode))
    }
  }

  function renderParseErrorBanner(): void {
    if (!parseErrorEl) return
    if (!parseError) {
      parseErrorEl.hidden = true
      parseErrorEl.replaceChildren()
      return
    }
    parseErrorEl.hidden = false
    parseErrorEl.replaceChildren(svgIcon('alertCircle', 'pv-ic'), h('span', '', formatParseError(parseError)))
  }

  // ── Rendering: Topbar, Outputs, Cells, Raw JSON, Outline, Status ───────────

  function renderTopbar(): void {
    if (!topbarEl) return
    topbarEl.hidden = viewMode !== 'notebook'
    if (viewMode !== 'notebook') return

    const hadSearchFocus = searchInputEl !== null && document.activeElement === searchInputEl
    const selStart = hadSearchFocus ? searchInputEl!.selectionStart : null
    const selEnd = hadSearchFocus ? searchInputEl!.selectionEnd : null

    topbarEl.replaceChildren()

    const addCodeBtn = h('button', 'pv-btn')
    addCodeBtn.type = 'button'
    addCodeBtn.title = t('modes.notebook.insertCodeCellTip')
    addCodeBtn.append(svgIcon('plus', 'pv-ic-xs'), h('span', '', t('modes.notebook.cellTypeCode')))
    addCodeBtn.addEventListener('click', () => {
      const idx = cellIndexOf(activeCellUid)
      handleAddCell(idx >= 0 ? idx + 1 : nbDoc.cells.length, 'code')
    })

    const addMdBtn = h('button', 'pv-btn')
    addMdBtn.type = 'button'
    addMdBtn.title = t('modes.notebook.insertMarkdownCellTip')
    addMdBtn.append(svgIcon('plus', 'pv-ic-xs'), h('span', '', t('modes.notebook.cellTypeMarkdown')))
    addMdBtn.addEventListener('click', () => {
      const idx = cellIndexOf(activeCellUid)
      handleAddCell(idx >= 0 ? idx + 1 : nbDoc.cells.length, 'markdown')
    })

    const clearOutBtn = h('button', 'pv-btn pv-btn-ghost', t('modes.notebook.clearOutputs'))
    clearOutBtn.type = 'button'
    clearOutBtn.title = t('modes.notebook.clearOutputsTip')
    clearOutBtn.addEventListener('click', () => handleClearAllOutputs())

    const toggleOutBtn = h('button', 'pv-btn pv-btn-ghost', t('modes.notebook.collapseOutputs'))
    toggleOutBtn.type = 'button'
    toggleOutBtn.title = t('modes.notebook.collapseOutputsTip')
    toggleOutBtn.addEventListener('click', () => toggleAllOutputsCollapsed())

    const searchWrap = h('div', 'nb-search-wrap')
    const searchInp = document.createElement('input')
    searchInp.type = 'search'
    searchInp.placeholder = t('modes.notebook.filterCellsPlaceholder')
    searchInp.value = searchQuery
    searchInp.setAttribute('data-own-keys', '1')
    searchInp.addEventListener('input', () => {
      searchQuery = searchInp.value
      applySearchDimming()
    })
    searchInputEl = searchInp
    searchWrap.append(svgIcon('search', 'pv-ic-xs'), searchInp)

    const kernelBadge = h('span', 'pv-badge pv-badge-accent', notebookKernelLabel(nbDoc))
    const fmtBadge = h(
      'span',
      'pv-badge',
      t('modes.notebook.nbformatBadge', { major: String(nbDoc.nbformat), minor: String(nbDoc.nbformat_minor) })
    )

    topbarEl.append(
      addCodeBtn,
      addMdBtn,
      clearOutBtn,
      toggleOutBtn,
      h('span', 'nb-topbar-spacer'),
      searchWrap,
      kernelBadge,
      fmtBadge
    )

    if (hadSearchFocus) {
      searchInp.focus({ preventScroll: true })
      if (selStart !== null && selEnd !== null) {
        searchInp.setSelectionRange(selStart, selEnd)
      }
    }
  }

  function applySearchDimming(): void {
    const q = searchQuery.trim().toLowerCase()
    for (const cell of nbDoc.cells) {
      const el = cellElements.get(cell.uid)
      if (!el) continue
      if (!q) {
        el.classList.remove('is-search-dim')
        continue
      }
      const inSrc = cell.source.toLowerCase().includes(q)
      const inOut =
        cell.outputs && cell.outputs.length > 0
          ? outputPlainSummary(cell.outputs).toLowerCase().includes(q)
          : false
      el.classList.toggle('is-search-dim', !inSrc && !inOut)
    }
  }

  function renderOutputItem(out: NotebookOutput, gen: number): HTMLElement {
    const item = h('div', 'nb-out-item')

    if (out.output_type === 'stream') {
      const text = joinNotebookLines(out.text)
      const pre = h('pre', out.name === 'stderr' ? 'nb-out-pre nb-out-stderr' : 'nb-out-pre')
      pre.innerHTML = ansiToHtml(text)
      item.append(pre)
      return item
    }

    if (out.output_type === 'error') {
      const box = h('div', 'nb-out-error')
      const head = h(
        'div',
        'nb-out-error-head',
        `${out.ename ?? t('modes.notebook.errorFallback')}${out.evalue ? `: ${stripAnsi(out.evalue)}` : ''}`
      )
      box.append(head)
      if (Array.isArray(out.traceback) && out.traceback.length > 0) {
        const pre = h('pre', 'nb-out-pre')
        pre.innerHTML = ansiToHtml(out.traceback.join('\n'))
        box.append(pre)
      }
      item.append(box)
      return item
    }

    // display_data / execute_result
    const data = out.data
    const mime = selectPreferredMime(data)
    if (!data || !mime) {
      item.append(h('pre', 'nb-out-pre', t('modes.notebook.emptyOutput')))
      return item
    }

    if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp') {
      const b64 = readMimeString(data, mime).replace(/\s+/g, '')
      const img = document.createElement('img')
      img.className = 'nb-out-img'
      img.alt = t('modes.notebook.mimeOutputAlt', { mime })
      img.src = `data:${mime};base64,${b64}`
      item.append(img)
      return item
    }

    if (mime === 'image/svg+xml') {
      const rawSvg = readMimeString(data, mime)
      const placeholder = h('div', 'nb-out-pre', t('modes.notebook.renderingSvgOutput'))
      item.append(placeholder)
      void renderSanitizedSvgOutput(rawSvg).then((box) => {
        if (disposed || gen !== renderGen) return
        item.replaceChildren(box)
      })
      return item
    }

    if (mime === 'text/html') {
      const rawHtml = readMimeString(data, mime)
      const placeholder = h('div', 'nb-out-pre', t('modes.notebook.renderingHtmlOutput'))
      item.append(placeholder)
      void renderSanitizedHtmlOutput(rawHtml).then((box) => {
        if (disposed || gen !== renderGen) return
        item.replaceChildren(box)
      })
      return item
    }

    if (mime === 'text/latex') {
      const rawTex = readMimeString(data, mime)
      void renderLatexOutput(rawTex).then((box) => {
        if (disposed || gen !== renderGen) return
        item.replaceChildren(box)
      })
      return item
    }

    if (mime === 'text/markdown') {
      const mdStr = readMimeString(data, mime)
      const fakeCell: NotebookCell = {
        uid: 'out-md',
        cell_type: 'markdown',
        source: mdStr,
        metadata: {},
        extra: {},
        sourceWasString: true
      }
      const box = h('div', 'nb-md-host')
      item.append(box)
      void renderMarkdownCellInto(box, fakeCell, {
        docPath: ctx.doc.path,
        dark,
        openExternal: (u) => ctx.openExternal(u)
      })
      return item
    }

    if (mime === 'application/json') {
      let parsed: unknown = data[mime]
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed)
        } catch {
          // Leave string as-is
        }
      }
      const treeWrap = h('div', 'nb-json-tree')
      treeWrap.append(renderJsonTree(parsed, 0))
      item.append(treeWrap)
      return item
    }

    const plain = readMimeString(data, mime)
    const pre = h('pre', 'nb-out-pre')
    pre.innerHTML = ansiToHtml(plain)
    item.append(pre)
    return item
  }

  function renderNotebookCells(preserveActiveEditor = false): void {
    if (!canvasEl || viewMode !== 'notebook') return
    const gen = ++renderGen
    const keptView = preserveActiveEditor ? activeCellView : null
    const keptUid = preserveActiveEditor ? activeCellViewUid : null
    const prevScroll = preserveActiveEditor && scrollEl ? scrollEl.scrollTop : 0
    const editingUidToRestore = preserveActiveEditor ? null : activeCellViewUid
    if (!preserveActiveEditor) {
      destroyActiveCellEditor()
    }
    cellElements.clear()
    canvasEl.replaceChildren()

    const frag = document.createDocumentFragment()

    for (let i = 0; i < nbDoc.cells.length; i++) {
      const cell = nbDoc.cells[i]
      const isActive = cell.uid === activeCellUid
      const isMdEditing = cell.cell_type === 'markdown' && editingMarkdownUid === cell.uid

      const card = h(
        'section',
        `nb-cell is-${cell.cell_type}${isActive ? ' is-active' : ''}${isMdEditing ? ' is-editing' : ''}`
      )
      card.dataset.cellUid = cell.uid
      card.addEventListener('pointerdown', () => {
        if (activeCellUid !== cell.uid) {
          activeCellUid = cell.uid
          for (const [u, el] of cellElements) {
            el.classList.toggle('is-active', u === cell.uid)
          }
          renderOutlineRail()
          updateStatus()
          ctx.onSelectionChange()
        }
      })

      // Cell header
      const head = h('div', 'nb-cell-head')

      if (cell.cell_type === 'code') {
        const execTxt = cell.execution_count != null ? `In [${cell.execution_count}]:` : 'In [ ]:'
        head.append(h('span', 'nb-exec-badge', execTxt))
      } else {
        head.append(h('span', 'nb-exec-badge', cell.cell_type === 'markdown' ? 'MD' : 'RAW'))
      }

      const typeSel = h('select', 'nb-cell-type-sel')
      typeSel.title = t('modes.notebook.changeCellType')
      typeSel.setAttribute('data-own-keys', '1')
      for (const ct of ['code', 'markdown', 'raw'] as NotebookCellType[]) {
        const opt = document.createElement('option')
        opt.value = ct
        opt.textContent =
          ct === 'code'
            ? t('modes.notebook.cellTypeCodeWithLang', { lang: codeLangId })
            : ct === 'markdown'
              ? t('modes.notebook.cellTypeMarkdown')
              : t('modes.notebook.cellTypeRaw')
        if (ct === cell.cell_type) opt.selected = true
        typeSel.append(opt)
      }
      typeSel.addEventListener('change', () => {
        handleChangeCellType(cell.uid, typeSel.value as NotebookCellType)
      })

      head.append(typeSel, h('span', 'nb-cell-idx', `#${i + 1}`))

      const acts = h('div', 'nb-cell-actions')

      if (cell.cell_type === 'markdown') {
        const editBtn = h('button', 'nb-cell-btn', isMdEditing ? t('modes.notebook.render') : t('modes.notebook.edit'))
        editBtn.type = 'button'
        editBtn.title = isMdEditing ? t('modes.notebook.renderMarkdownTip') : t('modes.notebook.editMarkdownTip')
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          if (isMdEditing) {
            editingMarkdownUid = null
            destroyActiveCellEditor()
            renderNotebookCells()
          } else {
            setActiveCell(cell.uid, { editCell: true })
          }
        })
        acts.append(editBtn)
      }

      const upBtn = h('button', 'nb-cell-btn')
      upBtn.type = 'button'
      upBtn.title = t('modes.notebook.moveCellUp')
      upBtn.disabled = i === 0
      upBtn.append(svgIcon('chevronUp'))
      upBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handleMoveCell(cell.uid, -1)
      })

      const downBtn = h('button', 'nb-cell-btn')
      downBtn.type = 'button'
      downBtn.title = t('modes.notebook.moveCellDown')
      downBtn.disabled = i === nbDoc.cells.length - 1
      downBtn.append(svgIcon('chevronDown'))
      downBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handleMoveCell(cell.uid, 1)
      })

      const addBelowBtn = h('button', 'nb-cell-btn')
      addBelowBtn.type = 'button'
      addBelowBtn.title = t('modes.notebook.addCellBelow')
      addBelowBtn.append(svgIcon('plus'))
      addBelowBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handleAddCell(i + 1, cell.cell_type === 'markdown' ? 'markdown' : 'code')
      })

      acts.append(upBtn, downBtn, addBelowBtn)

      if (cell.cell_type === 'code' && (cell.outputs?.length ?? 0) > 0) {
        const clrBtn = h('button', 'nb-cell-btn', t('modes.notebook.clearOutShort'))
        clrBtn.type = 'button'
        clrBtn.title = t('modes.notebook.clearCellOutputTip')
        clrBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          handleClearCellOutputs(cell.uid)
        })
        acts.append(clrBtn)
      }

      const delBtn = h('button', 'nb-cell-btn is-danger')
      delBtn.type = 'button'
      delBtn.title = t('modes.notebook.deleteCell')
      delBtn.append(svgIcon('trash'))
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handleDeleteCell(cell.uid)
      })
      acts.append(delBtn)

      head.append(acts)
      card.append(head)

      // Cell body
      if (cell.cell_type === 'markdown' && !isMdEditing) {
        const mdHost = h('div', 'nb-md-host')
        mdHost.title = t('modes.notebook.dblClickEditMarkdown')
        mdHost.addEventListener('dblclick', () => setActiveCell(cell.uid, { editCell: true }))
        card.append(mdHost)
        void renderMarkdownCellInto(mdHost, cell, {
          docPath: ctx.doc.path,
          dark,
          openExternal: (u) => ctx.openExternal(u)
        })
      } else {
        const edWrap = h('div', 'nb-cell-editor-wrap')
        if (preserveActiveEditor && keptView && cell.uid === keptUid) {
          edWrap.append(keptView.dom)
        } else {
          const pre = h(
            'pre',
            cell.source ? 'nb-code-static' : 'nb-code-static is-empty',
            cell.source ||
              (cell.cell_type === 'code'
                ? t('modes.notebook.clickToWriteCode', { lang: codeLangId })
                : t('modes.notebook.clickToEdit'))
          )
          pre.addEventListener('click', () => {
            activeCellUid = cell.uid
            if (cell.cell_type === 'markdown') editingMarkdownUid = cell.uid
            mountCellEditor(cell.uid)
          })
          edWrap.append(pre)
        }
        card.append(edWrap)
      }

      // Rich outputs for code cells
      if (cell.cell_type === 'code' && cell.outputs && cell.outputs.length > 0) {
        const isCollapsed = collapsedOutputs.has(cell.uid)
        const outSec = h('div', isCollapsed ? 'nb-outputs is-collapsed' : 'nb-outputs')
        const outBar = h('div', 'nb-outputs-bar')

        const toggleBtn = h('button', 'nb-cell-btn')
        toggleBtn.type = 'button'
        toggleBtn.append(
          svgIcon(isCollapsed ? 'chevronRight' : 'chevronDown'),
          h('span', '', formatOutputBarLabel(cell.outputs.length, cell.execution_count))
        )
        toggleBtn.addEventListener('click', () => {
          if (collapsedOutputs.has(cell.uid)) collapsedOutputs.delete(cell.uid)
          else collapsedOutputs.add(cell.uid)
          outSec.classList.toggle('is-collapsed', collapsedOutputs.has(cell.uid))
          toggleBtn.replaceChildren(
            svgIcon(collapsedOutputs.has(cell.uid) ? 'chevronRight' : 'chevronDown'),
            h('span', '', formatOutputBarLabel(cell.outputs?.length ?? 0, cell.execution_count))
          )
        })

        const copyBtn = h('button', 'nb-cell-btn')
        copyBtn.type = 'button'
        copyBtn.title = t('modes.notebook.copyPlainOutputTip')
        copyBtn.style.marginLeft = 'auto'
        copyBtn.append(svgIcon('copy'), h('span', '', t('common.copy')))
        copyBtn.addEventListener('click', () => {
          const txt = outputPlainSummary(cell.outputs ?? [])
          if (!txt) {
            ctx.notify(t('modes.notebook.noPlainTextOutput'), 'info')
            return
          }
          api.clipboard.write(txt)
          ctx.notify(t('modes.notebook.copiedCellOutput'), 'info')
        })

        outBar.append(toggleBtn, copyBtn)
        const outList = h('div', 'nb-outputs-list')
        for (const out of cell.outputs) {
          outList.append(renderOutputItem(out, gen))
        }
        outSec.append(outBar, outList)
        card.append(outSec)
      }

      cellElements.set(cell.uid, card)
      frag.append(card)
    }

    // Bottom add-cell bar
    const footer = h('div', 'nb-add-footer')
    const addCode = h('button', 'pv-btn')
    addCode.type = 'button'
    addCode.append(svgIcon('plus', 'pv-ic-xs'), h('span', '', t('modes.notebook.addCodeCell')))
    addCode.addEventListener('click', () => handleAddCell(nbDoc.cells.length, 'code'))

    const addMd = h('button', 'pv-btn')
    addMd.type = 'button'
    addMd.append(svgIcon('plus', 'pv-ic-xs'), h('span', '', t('modes.notebook.addMarkdownCell')))
    addMd.addEventListener('click', () => handleAddCell(nbDoc.cells.length, 'markdown'))

    footer.append(addCode, addMd)
    frag.append(footer)

    canvasEl.replaceChildren(frag)
    applySearchDimming()

    if (preserveActiveEditor) {
      if (scrollEl) scrollEl.scrollTop = prevScroll
      keptView?.requestMeasure()
    } else if (editingUidToRestore && nbDoc.cells.some((c) => c.uid === editingUidToRestore)) {
      const target = nbDoc.cells.find((c) => c.uid === editingUidToRestore)
      if (target && (target.cell_type !== 'markdown' || editingMarkdownUid === editingUidToRestore)) {
        mountCellEditor(editingUidToRestore)
      }
    }
  }

  function renderRawJsonEditor(): void {
    if (!jsonHostEl || viewMode !== 'json') return
    destroyJsonEditor()
    jsonHostEl.replaceChildren()

    const lineNums: Extension = settings.lineNumbers
      ? [lineNumbers(), highlightActiveLineGutter(), foldGutter()]
      : []

    const rawIntel = createLanguageIntelligence({
      modeKind: 'code',
      manageLinter: true,
      getPath: () => ctx.doc.path,
      getLanguageId: () => 'json',
      getRoot: () => ctx.root(),
      getSettings: () => settings,
      isDark: () => dark,
      openFile: (path, opts) => ctx.openFile(path, opts),
      openExternal: (url) => ctx.openExternal(url),
      notify: (msg, k) => ctx.notify(msg, k)
    })
    jsonIntel = rawIntel

    jsonView = new EditorView({
      parent: jsonHostEl,
      state: EditorState.create({
        doc: rawText,
        extensions: [
          highlightSpecialChars(),
          history(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          codeFolding(),
          rectangularSelection(),
          crosshairCursor(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          flashField,
          jsonThemeSlot.of(baseThemeExtensions(dark, settings)),
          jsonLineNumSlot.of(lineNums),
          jsonWrapSlot.of(settings.wordWrap ? EditorView.lineWrapping : []),
          jsonLangSlot.of(jsonLangSupport ?? []),
          rawIntel.extension,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab
          ]),
          EditorView.updateListener.of((u) => {
            if (disposed) return
            if (u.docChanged) {
              rawText = u.state.doc.toString()
              ctx.doc.text = rawText
              ctx.onDirtyChange(isDirty())
              if (parseError) {
                const probe = parseNotebookJson(rawText)
                if (probe.ok) {
                  parseError = null
                  renderParseErrorBanner()
                }
              }
            }
            if (u.selectionSet || u.docChanged) {
              ctx.onSelectionChange()
              updateStatus()
            }
          })
        ]
      })
    })
  }

  function renderActiveView(): void {
    if (!scrollEl || !jsonHostEl) return
    renderTopbar()
    renderParseErrorBanner()
    if (viewMode === 'notebook') {
      jsonHostEl.hidden = true
      scrollEl.hidden = false
      renderNotebookCells()
      if (savedScrollTop > 0) {
        requestAnimationFrame(() => {
          if (scrollEl && !disposed) scrollEl.scrollTop = savedScrollTop
        })
      }
    } else {
      scrollEl.hidden = true
      jsonHostEl.hidden = false
      renderRawJsonEditor()
    }
  }

  function renderOutlineRail(): void {
    if (!slots) return
    const rail = slots.rail
    if (!outlineOpen || viewMode !== 'notebook') {
      rail.hidden = true
      rail.replaceChildren()
      return
    }
    rail.hidden = false
    rail.replaceChildren()

    const panel = h('aside', 'nb-outline')
    panel.setAttribute('aria-label', t('modes.notebook.outlineAria'))

    const head = h('div', 'nb-outline-head')
    const title = h('div', 'nb-outline-title')
    title.append(svgIcon('outline', 'pv-ic'), h('span', '', t('modes.notebook.outline')))

    const acts = h('div', 'nb-cell-actions')
    const filterBtn = h(
      'button',
      'nb-cell-btn',
      outlineHeadingsOnly ? t('modes.notebook.outlineHeadings') : t('modes.notebook.outlineAllCells')
    )
    filterBtn.type = 'button'
    filterBtn.title = t('modes.notebook.outlineFilterTip')
    filterBtn.addEventListener('click', () => {
      outlineHeadingsOnly = !outlineHeadingsOnly
      renderOutlineRail()
    })

    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.notebook.hideOutline')
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleOutline())
    acts.append(filterBtn, closeBtn)
    head.append(title, acts)

    const list = h('div', 'nb-outline-list')
    const items = extractNotebookOutline(nbDoc).filter(
      (it) => !outlineHeadingsOnly || it.kind === 'heading'
    )

    if (items.length === 0) {
      list.append(
        h(
          'div',
          'nb-md-empty',
          outlineHeadingsOnly ? t('modes.notebook.noMarkdownHeadings') : t('modes.notebook.noCells')
        )
      )
    } else {
      for (const it of items) {
        const btn = h('button', 'nb-outline-item')
        btn.type = 'button'
        if (it.cellUid === activeCellUid) btn.classList.add('is-active')
        const depth = it.kind === 'heading' ? Math.max(0, Math.min(3, it.level - 1)) : 0
        btn.style.setProperty('--nb-depth', String(depth))
        const cellForItem = nbDoc.cells[it.cellIndex]
        const displayLabel =
          it.kind === 'cell' && cellForItem && !cellForItem.source.trim()
            ? it.cellType === 'markdown'
              ? t('modes.notebook.emptyMarkdownCellLabel')
              : it.cellType === 'code'
                ? t('modes.notebook.emptyCodeCellLabel')
                : t('modes.notebook.emptyRawCellLabel')
            : it.label
        btn.title = t('modes.notebook.outlineItemTip', {
          index: String(it.cellIndex + 1),
          type: cellTypeLabel(it.cellType),
          label: displayLabel
        })
        const tag =
          it.kind === 'heading'
            ? `H${it.level}`
            : it.cellType === 'code'
              ? `#${it.cellIndex + 1}`
              : it.cellType === 'markdown'
                ? 'MD'
                : 'RAW'
        btn.append(h('span', 'nb-outline-tag', tag), h('span', 'nb-outline-label', displayLabel))
        btn.addEventListener('click', () => setActiveCell(it.cellUid, { scroll: true }))
        list.append(btn)
      }
    }

    panel.append(head, list)
    rail.append(panel)
  }

  function toggleOutline(): void {
    outlineOpen = !outlineOpen
    if (outlineBtnEl) outlineBtnEl.setAttribute('aria-pressed', String(outlineOpen))
    renderOutlineRail()
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()
    segBtns.clear()

    const seg = h('div', 'pv-seg')
    const defs: Array<{ id: NotebookViewMode; label: string; icon: 'fileNotebook' | 'code'; tip: string }> = [
      { id: 'notebook', label: t('modes.notebook.viewNotebook'), icon: 'fileNotebook', tip: t('modes.notebook.viewNotebookTip') },
      { id: 'json', label: t('modes.notebook.viewJson'), icon: 'code', tip: t('modes.notebook.viewJsonTip') }
    ]
    for (const d of defs) {
      const b = h('button', 'pv-seg-btn')
      b.type = 'button'
      b.title = d.tip
      b.setAttribute('aria-label', d.label)
      b.setAttribute('aria-pressed', String(viewMode === d.id))
      b.append(svgIcon(d.icon, 'pv-ic-xs'), h('span', '', d.label))
      b.addEventListener('click', () => setViewMode(d.id))
      segBtns.set(d.id, b)
      seg.append(b)
    }

    const outBtn = h('button', 'ed-tb-btn ed-tb-icon')
    outBtn.type = 'button'
    outBtn.title = t('modes.notebook.toggleOutline')
    outBtn.setAttribute('aria-label', t('modes.notebook.toggleOutline'))
    outBtn.setAttribute('aria-pressed', String(outlineOpen))
    outBtn.append(svgIcon('outline', 'ed-tb-ic'))
    outBtn.addEventListener('click', () => toggleOutline())
    outlineBtnEl = outBtn

    toolbar.append(seg, outBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    if (viewMode === 'json' && jsonView) {
      const head = jsonView.state.selection.main.head
      const line = jsonView.state.doc.lineAt(head)
      items.append(
        h(
          'span',
          'ed-status-item',
          t('modes.notebook.statusLnCol', { line: String(line.number), col: String(head - line.from + 1) })
        )
      )
    } else {
      const idx = cellIndexOf(activeCellUid)
      const codeCount = nbDoc.cells.filter((c) => c.cell_type === 'code').length
      const mdCount = nbDoc.cells.filter((c) => c.cell_type === 'markdown').length
      if (idx >= 0) {
        items.append(
          h(
            'span',
            'ed-status-item',
            t('modes.notebook.statusCellPos', { current: String(idx + 1), total: String(nbDoc.cells.length) })
          )
        )
      }
      items.append(
        h('span', 'ed-status-item', t('modes.notebook.statusCellCounts', { code: codeCount, markdown: mdCount })),
        h('span', 'ed-status-item', notebookKernelLabel(nbDoc))
      )
    }
    items.append(
      h(
        'span',
        'ed-status-item ed-status-lang',
        viewMode === 'json' ? t('modes.notebook.statusModeJson') : t('modes.notebook.modeLabel')
      )
    )
    slots.status.replaceChildren(items)
  }

  const instance: EditorModeInstance = {
    modeId: 'notebook',

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots

      const root = h('div', 'nb-root')
      rootEl = root

      const topbar = h('div', 'nb-topbar')
      topbarEl = topbar

      const errEl = h('div', 'nb-parse-error')
      errEl.hidden = true
      parseErrorEl = errEl

      const scroll = h('div', 'nb-scroll')
      scrollEl = scroll
      const canvas = h('div', 'nb-canvas')
      canvasEl = canvas
      scroll.append(canvas)

      const jHost = h('div', 'nb-json-host')
      jHost.hidden = true
      jsonHostEl = jHost

      root.append(topbar, errEl, scroll, jHost)
      host.replaceChildren(root)

      ensureLanguagesLoaded()
      renderToolbar(nextSlots.toolbar)
      renderActiveView()
      renderOutlineRail()
      updateStatus()
    },

    unmount(): void {
      if (scrollEl) savedScrollTop = scrollEl.scrollTop
      destroyActiveCellEditor()
      destroyJsonEditor()
      cellElements.clear()
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      topbarEl = null
      parseErrorEl = null
      scrollEl = null
      canvasEl = null
      jsonHostEl = null
      searchInputEl = null
      outlineBtnEl = null
      segBtns.clear()
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState(): unknown {
      return {
        viewMode,
        activeCellUid,
        editingMarkdownUid,
        outlineOpen,
        outlineHeadingsOnly,
        collapsedOutputs: [...collapsedOutputs],
        searchQuery,
        scrollTop: scrollEl ? scrollEl.scrollTop : savedScrollTop
      } satisfies StashedNotebookState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedNotebookState>
      if (s.viewMode === 'notebook' || s.viewMode === 'json') {
        viewMode = s.viewMode === 'notebook' && parseError ? 'json' : s.viewMode
      }
      if (typeof s.activeCellUid === 'string' && nbDoc.cells.some((c) => c.uid === s.activeCellUid)) {
        activeCellUid = s.activeCellUid
      }
      if (typeof s.editingMarkdownUid === 'string') editingMarkdownUid = s.editingMarkdownUid
      if (typeof s.outlineOpen === 'boolean') outlineOpen = s.outlineOpen
      if (typeof s.outlineHeadingsOnly === 'boolean') outlineHeadingsOnly = s.outlineHeadingsOnly
      if (Array.isArray(s.collapsedOutputs)) {
        collapsedOutputs.clear()
        for (const u of s.collapsedOutputs) {
          if (typeof u === 'string') collapsedOutputs.add(u)
        }
      }
      if (typeof s.searchQuery === 'string') searchQuery = s.searchQuery
      if (typeof s.scrollTop === 'number') savedScrollTop = s.scrollTop
    },

    getText(): string {
      return rawText
    },

    applyExternalChange(text: string, opts?: { flash?: boolean }): void {
      rawText = text
      savedText = text
      ctx.doc.text = text
      ctx.doc.savedText = text

      const prevIdx = Math.max(0, cellIndexOf(activeCellUid))
      const parsed = parseNotebookJson(text)
      if (parsed.ok) {
        parseError = null
        nbDoc = parsed.doc
        activeCellUid = nbDoc.cells[Math.min(prevIdx, Math.max(0, nbDoc.cells.length - 1))]?.uid ?? null
        editingMarkdownUid = null
        ensureLanguagesLoaded()
      } else {
        parseError = parsed.error
        viewMode = 'json'
      }

      if (viewMode === 'json' && jsonView) {
        applyMinimalDiff(jsonView, text, !!opts?.flash)
        renderParseErrorBanner()
      } else if (rootEl) {
        updateViewModeUI()
        renderActiveView()
        renderOutlineRail()
      }
      updateStatus()
      ctx.onDirtyChange(isDirty())
    },

    markSaved(text: string): void {
      savedText = text
      savedEol = ctx.doc.eol
      ctx.onDirtyChange(isDirty())
    },

    focus(): void {
      if (viewMode === 'json') {
        jsonView?.focus()
      } else if (activeCellView) {
        activeCellView.focus()
      } else {
        scrollEl?.focus()
      }
    },

    goto(line: number, col = 1): void {
      if (viewMode === 'json' && jsonView) {
        const clamped = Math.max(1, Math.min(Math.floor(line), jsonView.state.doc.lines))
        const ln = jsonView.state.doc.line(clamped)
        const pos = Math.min(ln.from + Math.max(0, col - 1), ln.to)
        jsonView.dispatch({
          selection: EditorSelection.cursor(pos),
          effects: EditorView.scrollIntoView(pos, { y: 'center' })
        })
        jsonView.focus()
        return
      }
      const cellIdx = findCellIndexForRawJsonLine(rawText, line)
      const cell = nbDoc.cells[cellIdx]
      if (cell) {
        setActiveCell(cell.uid, { scroll: true })
      }
    },

    getSelectionRange(): SelectionRangeInfo | null {
      const targetView = viewMode === 'json' ? jsonView : activeCellView
      if (targetView) {
        const sel = targetView.state.selection.main
        const doc = targetView.state.doc
        const startL = doc.lineAt(sel.from)
        const endL = doc.lineAt(sel.to)
        return {
          startLine: startL.number,
          endLine: endL.number,
          startCol: sel.from - startL.from + 1,
          endCol: sel.to - endL.from + 1,
          text: doc.sliceString(sel.from, sel.to),
          isEmpty: sel.empty
        }
      }
      // Fallback: active cell text when no CM6 editor is focused
      const cell = nbDoc.cells.find((c) => c.uid === activeCellUid)
      if (!cell) return null
      const lineCount = Math.max(1, cell.source.split('\n').length)
      return {
        startLine: 1,
        endLine: lineCount,
        startCol: 1,
        endCol: 1,
        text: cell.source,
        isEmpty: cell.source.length === 0
      }
    },

    getAgentReference(relPath: string): string | null {
      if (viewMode === 'json') {
        const sel = instance.getSelectionRange()
        const clean = relPath.replace(/\\/g, '/')
        if (sel && !sel.isEmpty) {
          return sel.startLine === sel.endLine
            ? `@${clean}#L${sel.startLine}`
            : `@${clean}#L${sel.startLine}-L${sel.endLine}`
        }
        return `@${clean}`
      }
      const idx = cellIndexOf(activeCellUid)
      if (idx < 0) return `@${relPath.replace(/\\/g, '/')}`
      const sel = activeCellView ? instance.getSelectionRange() : null
      return buildNotebookAgentReference(
        relPath,
        idx,
        sel && !sel.isEmpty ? { startLine: sel.startLine, endLine: sel.endLine } : null
      )
    },

    getCommands(): ModeCommand[] {
      const cat = t('modes.notebook.commandCategory')
      return [
        { id: 'notebook.viewNotebook', label: t('modes.notebook.cmdViewNotebook'), category: cat, run: () => setViewMode('notebook') },
        { id: 'notebook.viewJson', label: t('modes.notebook.cmdViewJson'), category: cat, run: () => setViewMode('json') },
        {
          id: 'notebook.addCodeCell',
          label: t('modes.notebook.cmdAddCodeCell'),
          category: cat,
          run: () => {
            if (viewMode !== 'notebook') setViewMode('notebook')
            const idx = cellIndexOf(activeCellUid)
            handleAddCell(idx >= 0 ? idx + 1 : nbDoc.cells.length, 'code')
          }
        },
        {
          id: 'notebook.addMarkdownCell',
          label: t('modes.notebook.cmdAddMarkdownCell'),
          category: cat,
          run: () => {
            if (viewMode !== 'notebook') setViewMode('notebook')
            const idx = cellIndexOf(activeCellUid)
            handleAddCell(idx >= 0 ? idx + 1 : nbDoc.cells.length, 'markdown')
          }
        },
        { id: 'notebook.clearAllOutputs', label: t('modes.notebook.cmdClearAllOutputs'), category: cat, run: () => handleClearAllOutputs() },
        { id: 'notebook.toggleOutputs', label: t('modes.notebook.cmdToggleOutputs'), category: cat, run: () => toggleAllOutputsCollapsed() },
        { id: 'notebook.toggleOutline', label: t('modes.notebook.cmdToggleOutline'), category: cat, run: () => toggleOutline() }
      ]
    },

    configure(nextSettings: EditorSettings, nextDark: boolean): void {
      const themeChanged = nextDark !== dark
      settings = { ...nextSettings }
      dark = nextDark

      if (activeCellView) {
        const cell = nbDoc.cells.find((c) => c.uid === activeCellViewUid)
        activeCellView.dispatch({
          effects: [
            cellThemeSlot.reconfigure(baseThemeExtensions(dark, settings)),
            cellWrapSlot.reconfigure(
              cell?.cell_type === 'markdown' || settings.wordWrap ? EditorView.lineWrapping : []
            ),
            ...(activeCellIntel ? [activeCellIntel.reconfigureEffect()] : [])
          ]
        })
      }
      if (jsonView) {
        jsonView.dispatch({
          effects: [
            jsonThemeSlot.reconfigure(baseThemeExtensions(dark, settings)),
            jsonLineNumSlot.reconfigure(
              settings.lineNumbers ? [lineNumbers(), highlightActiveLineGutter(), foldGutter()] : []
            ),
            jsonWrapSlot.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
            ...(jsonIntel ? [jsonIntel.reconfigureEffect()] : [])
          ]
        })
      }
      if (themeChanged && viewMode === 'notebook' && rootEl) {
        // Re-render Markdown cells so Mermaid diagrams sync dark/light theme
        renderNotebookCells()
      }
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.toggleMarkdown' || actionId === 'editor.source') {
        setViewMode(viewMode === 'notebook' ? 'json' : 'notebook')
        return true
      }
      if (actionId === 'editor.toggleOutline') {
        toggleOutline()
        return true
      }
      if (actionId === 'editor.find') {
        if (viewMode === 'json' && jsonView) {
          openSearchPanel(jsonView)
          return true
        }
        if (viewMode === 'notebook' && searchInputEl) {
          searchInputEl.focus()
          searchInputEl.select()
          return true
        }
      }
      if (actionId === 'editor.gotoDefinition') {
        if (viewMode === 'json' && jsonView && jsonIntel) {
          void jsonIntel.goToDefinition(jsonView)
          return true
        }
        if (viewMode === 'notebook' && activeCellView && activeCellIntel) {
          void activeCellIntel.goToDefinition(activeCellView)
          return true
        }
        return false
      }
      if (actionId === 'editor.nextProblem') {
        if (viewMode === 'json' && jsonView && jsonIntel) {
          return jsonIntel.nextProblem(jsonView)
        }
        if (viewMode === 'notebook' && activeCellView && activeCellIntel) {
          return activeCellIntel.nextProblem(activeCellView)
        }
        return false
      }
      return false
    },

    refreshLocale(): void {
      if (disposed) return
      if (slots) {
        renderToolbar(slots.toolbar)
      }
      renderTopbar()
      renderParseErrorBanner()
      if (viewMode === 'notebook') {
        renderNotebookCells(true)
      }
      renderOutlineRail()
      updateStatus()
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
    }
  }

  return instance
}

export function createNotebookModeDescriptor(): EditorModeContribution {
  return {
    id: 'notebook',
    label: 'Jupyter Notebook',
    getLabel: () => t('modes.notebook.modeLabel'),
    kind: 'text',
    priority: 115,
    matches: (_path, ext, doc) =>
      !doc?.diff && doc?.kind !== 'binary' && ext.toLowerCase() === 'ipynb',
    load: async () => createNotebookMode
  }
}

export const NOTEBOOK_MODE: EditorModeContribution = createNotebookModeDescriptor()
