// Universal CodeMirror 6 Source Code editor mode.

import { Compartment, EditorState, type Extension } from '@codemirror/state'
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
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  codeFolding,
  foldAll,
  foldGutter,
  foldKeymap,
  indentOnInput,
  unfoldAll,
  type LanguageSupport
} from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import type { EditorSettings } from '../../../../shared/settings'
import { h } from '../../bridge'
import { svgIcon } from '../../icons'
import {
  applyMinimalDiff,
  applyMinimalDiffToState,
  baseThemeExtensions,
  clearFlashTimer,
  flashEffect,
  flashField,
  resolveLanguageForPath
} from '../cm-core'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../modes'

interface StashedCodeState {
  editorState: EditorState
  scrollTop: number
  scrollLeft: number
  wordWrap: boolean
  wordWrapOverridden: boolean
  languageName: string
}

export function createCodeMode(ctx: ModeHostContext): EditorModeInstance {
  const themeSlot = new Compartment()
  const langSlot = new Compartment()
  const lineNumbersSlot = new Compartment()
  const wrapSlot = new Compartment()

  let disposed = false
  let view: EditorView | null = null
  let wrapperEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let stashedState: EditorState | null = null
  let scrollTop = 0
  let scrollLeft = 0
  let pendingGoto: { line: number; col: number } | null = null

  let currentSettings: EditorSettings = ctx.settings()
  let currentDark = ctx.isDark()
  let wordWrap = currentSettings.wordWrap
  let wordWrapOverridden = false
  let languageName = 'Plain Text'
  let loadedLangPath = ''
  let loadedSupport: LanguageSupport | null = null

  let currentText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? currentText
  let savedEol: '\n' | '\r\n' | '\r' = ctx.doc.eol

  const isDirty = (): boolean => currentText !== savedText || ctx.doc.eol !== savedEol

  // Chrome elements
  let wrapBtn: HTMLButtonElement | null = null
  let statusPosEl: HTMLSpanElement | null = null
  let statusIndentEl: HTMLSpanElement | null = null
  let statusEolBtn: HTMLButtonElement | null = null
  let statusEncEl: HTMLSpanElement | null = null
  let statusLangEl: HTMLSpanElement | null = null

  function lineNumberExtensions(show: boolean): Extension {
    if (!show) return []
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      foldGutter({
        markerDOM(open) {
          const el = document.createElement('span')
          el.className = `cm-fold-marker ${open ? 'open' : 'closed'}`
          el.textContent = open ? '▾' : '▸'
          return el
        }
      })
    ]
  }

  function buildExtensions(): Extension[] {
    return [
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      codeFolding(),
      search({ top: true }),
      flashField,
      themeSlot.of(baseThemeExtensions(currentDark, currentSettings)),
      lineNumbersSlot.of(lineNumberExtensions(currentSettings.lineNumbers)),
      wrapSlot.of(wordWrap ? EditorView.lineWrapping : []),
      langSlot.of(loadedSupport ?? []),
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
          currentText = u.state.doc.toString()
          ctx.doc.text = currentText
          ctx.onDirtyChange(isDirty())
        }
        if (u.selectionSet || u.docChanged) {
          updateStatusBar(u.state)
          ctx.onSelectionChange()
        }
      })
    ]
  }

  function ensureState(): EditorState {
    if (view) return view.state
    if (!stashedState) {
      stashedState = EditorState.create({
        doc: currentText,
        extensions: buildExtensions()
      })
    }
    return stashedState
  }

  function loadLanguageIfNeeded(): void {
    const targetPath = ctx.doc.path
    if (!targetPath || targetPath === loadedLangPath) return
    loadedLangPath = targetPath
    void resolveLanguageForPath(targetPath).then((res) => {
      if (disposed || ctx.doc.path !== targetPath) return
      if (!res) {
        languageName = 'Plain Text'
        updateStatusBar(view?.state ?? stashedState ?? undefined)
        return
      }
      languageName = res.name
      loadedSupport = res.support
      const effects = langSlot.reconfigure(res.support)
      if (view) {
        view.dispatch({ effects })
      } else if (stashedState) {
        stashedState = stashedState.update({ effects }).state
      }
      updateStatusBar(view?.state ?? stashedState ?? undefined)
    })
  }

  function toggleWrap(): void {
    wordWrap = !wordWrap
    wordWrapOverridden = true
    const effects = wrapSlot.reconfigure(wordWrap ? EditorView.lineWrapping : [])
    if (view) view.dispatch({ effects })
    else if (stashedState) stashedState = stashedState.update({ effects }).state
    if (wrapBtn) {
      wrapBtn.setAttribute('aria-pressed', String(wordWrap))
      wrapBtn.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
    }
  }

  function toggleEol(): void {
    ctx.doc.eol = ctx.doc.eol === '\r\n' ? '\n' : '\r\n'
    if (statusEolBtn) statusEolBtn.textContent = formatEol(ctx.doc.eol)
    ctx.onDirtyChange(isDirty())
  }

  function formatEol(eol: '\n' | '\r\n' | '\r'): string {
    if (eol === '\r\n') return 'CRLF'
    if (eol === '\r') return 'CR'
    return 'LF'
  }

  function openInIde(): void {
    if (ctx.doc.untitled) return
    const sel = instance.getSelectionRange()
    const target = slots?.toolbar ?? wrapperEl ?? document.body
    target.dispatchEvent(
      new CustomEvent('byndery:open-in-ide', {
        bubbles: true,
        detail: {
          path: ctx.doc.path,
          line: sel?.startLine ?? 1,
          col: sel?.startCol ?? 1
        }
      })
    )
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const wrap = h('button', 'ed-tb-btn')
    wrap.type = 'button'
    wrap.textContent = 'Wrap'
    wrap.setAttribute('aria-pressed', String(wordWrap))
    wrap.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
    wrap.addEventListener('click', () => {
      toggleWrap()
      view?.focus()
    })
    wrapBtn = wrap
    toolbar.append(wrap)

    if (!ctx.doc.untitled) {
      const ide = h('button', 'ed-tb-btn')
      ide.type = 'button'
      ide.title = 'Open in External IDE'
      ide.append(svgIcon('external', 'ed-tb-ic'), h('span', '', 'IDE'))
      ide.addEventListener('click', () => openInIde())
      toolbar.append(ide)
    }
  }

  function renderStatusBar(status: HTMLElement, state: EditorState): void {
    status.replaceChildren()
    const wrap = h('div', 'ed-status-items')

    statusPosEl = h('span', 'ed-status-item ed-status-pos')
    statusIndentEl = h('span', 'ed-status-item')
    statusEolBtn = h('button', 'ed-status-item ed-status-btn')
    statusEolBtn.type = 'button'
    statusEolBtn.title = 'Switch line endings (LF / CRLF)'
    statusEolBtn.addEventListener('click', () => toggleEol())

    statusEncEl = h('span', 'ed-status-item')
    statusLangEl = h('span', 'ed-status-item ed-status-lang')

    wrap.append(statusPosEl, statusIndentEl, statusEolBtn, statusEncEl, statusLangEl)
    status.append(wrap)
    updateStatusBar(state)
  }

  function updateStatusBar(state?: EditorState): void {
    if (!statusPosEl || !statusIndentEl || !statusEolBtn || !statusEncEl || !statusLangEl) return
    if (state) {
      const sel = state.selection.main
      const headLine = state.doc.lineAt(sel.head)
      const col = sel.head - headLine.from + 1
      let posText = `Ln ${headLine.number}, Col ${col}`
      if (!sel.empty) {
        const chars = sel.to - sel.from
        const startL = state.doc.lineAt(sel.from).number
        const endPos =
          sel.to > sel.from && sel.to === state.doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
        const endL = state.doc.lineAt(endPos).number
        const lineCount = endL - startL + 1
        posText += lineCount > 1 ? ` (${lineCount} lines, ${chars} chars)` : ` (${chars} selected)`
      }
      statusPosEl.textContent = posText
    }
    const tabSize = Math.max(1, Math.min(16, Math.round(currentSettings.tabSize || 4)))
    statusIndentEl.textContent = `Spaces: ${tabSize}`
    statusEolBtn.textContent = formatEol(ctx.doc.eol)
    statusEncEl.textContent = ctx.doc.bom ? 'UTF-8 BOM' : 'UTF-8'
    statusLangEl.textContent = languageName
  }

  function applyGoto(v: EditorView, line: number, col: number): void {
    const doc = v.state.doc
    const clampedLine = Math.max(1, Math.min(line, doc.lines))
    const lineObj = doc.line(clampedLine)
    const pos = Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
    v.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' })
    })
    v.focus()
  }

  const instance: EditorModeInstance = {
    modeId: 'code',

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()

      const state = ensureState()
      const container = h('div', 'ed-code-root')
      wrapperEl = container
      host.replaceChildren(container)

      view = new EditorView({
        parent: container,
        state
      })
      stashedState = null

      renderToolbar(nextSlots.toolbar)
      renderStatusBar(nextSlots.status, view.state)
      loadLanguageIfNeeded()

      if (pendingGoto) {
        const target = pendingGoto
        pendingGoto = null
        applyGoto(view, target.line, target.col)
      } else if (scrollTop > 0 || scrollLeft > 0) {
        const targetTop = scrollTop
        const targetLeft = scrollLeft
        requestAnimationFrame(() => {
          if (!view || disposed) return
          view.scrollDOM.scrollTop = targetTop
          view.scrollDOM.scrollLeft = targetLeft
        })
      }
    },

    unmount(): void {
      if (view) {
        clearFlashTimer(view)
        scrollTop = view.scrollDOM.scrollTop
        scrollLeft = view.scrollDOM.scrollLeft
        // Clear transient flash decorations before stashing so inactive tabs never retain glow.
        stashedState = view.state.update({ effects: flashEffect.of([]) }).state
        view.destroy()
        view = null
      }
      if (wrapperEl) {
        wrapperEl.remove()
        wrapperEl = null
      }
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
      wrapBtn = null
      statusPosEl = null
      statusIndentEl = null
      statusEolBtn = null
      statusEncEl = null
      statusLangEl = null
    },

    stashState(): unknown {
      if (view) {
        scrollTop = view.scrollDOM.scrollTop
        scrollLeft = view.scrollDOM.scrollLeft
        stashedState = view.state
      }
      return {
        editorState: ensureState(),
        scrollTop,
        scrollLeft,
        wordWrap,
        wordWrapOverridden,
        languageName
      } satisfies StashedCodeState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedCodeState>
      if (s.editorState instanceof EditorState) {
        stashedState = s.editorState
        currentText = s.editorState.doc.toString()
        if (view) view.setState(s.editorState)
      }
      if (typeof s.scrollTop === 'number') scrollTop = s.scrollTop
      if (typeof s.scrollLeft === 'number') scrollLeft = s.scrollLeft
      if (typeof s.wordWrap === 'boolean') wordWrap = s.wordWrap
      if (typeof s.wordWrapOverridden === 'boolean') wordWrapOverridden = s.wordWrapOverridden
      if (typeof s.languageName === 'string') languageName = s.languageName
      if (view) {
        const targetTop = scrollTop
        const targetLeft = scrollLeft
        requestAnimationFrame(() => {
          if (!view || disposed) return
          view.scrollDOM.scrollTop = targetTop
          view.scrollDOM.scrollLeft = targetLeft
        })
        updateStatusBar(view.state)
      }
    },

    getText(): string {
      if (view) return view.state.doc.toString()
      if (stashedState) return stashedState.doc.toString()
      return currentText
    },

    applyExternalChange(text: string, opts?: { flash?: boolean }): void {
      savedText = text
      savedEol = ctx.doc.eol
      currentText = text
      ctx.doc.text = text
      ctx.doc.savedText = text

      if (view) {
        const res = applyMinimalDiff(view, text, opts?.flash ?? true)
        if (currentSettings.autoReloadFollow && (res.added > 0 || res.removed > 0)) {
          const line = view.state.doc.line(Math.max(1, Math.min(res.firstLine, view.state.doc.lines)))
          view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
        }
        updateStatusBar(view.state)
      } else if (stashedState) {
        stashedState = applyMinimalDiffToState(stashedState, text)
      }
      ctx.onDirtyChange(false)
    },

    markSaved(text: string): void {
      savedText = text
      savedEol = ctx.doc.eol
      ctx.doc.savedText = text
      // Re-check language and toolbar actions (e.g. Open in IDE) after Save As.
      loadLanguageIfNeeded()
      if (slots) renderToolbar(slots.toolbar)
      currentText = instance.getText()
      ctx.onDirtyChange(isDirty())
      updateStatusBar(view?.state ?? stashedState ?? undefined)
    },

    focus(): void {
      view?.focus()
    },

    goto(line: number, col = 1): void {
      if (view) {
        applyGoto(view, line, col)
      } else {
        pendingGoto = { line, col }
      }
    },

    getSelectionRange(): SelectionRangeInfo | null {
      const state = view?.state ?? stashedState
      if (!state) return null
      const sel = state.selection.main
      const doc = state.doc
      const startLineObj = doc.lineAt(sel.from)
      const endPos =
        !sel.empty && sel.to > sel.from && sel.to === doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
      const endLineObj = doc.lineAt(endPos)
      return {
        startLine: startLineObj.number,
        endLine: endLineObj.number,
        startCol: sel.from - startLineObj.from + 1,
        endCol: sel.to - doc.lineAt(sel.to).from + 1,
        text: sel.empty ? '' : doc.sliceString(sel.from, sel.to),
        isEmpty: sel.empty
      }
    },

    getCommands(): ModeCommand[] {
      const cmds: ModeCommand[] = [
        {
          id: 'code.toggleWrap',
          label: wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap',
          category: 'Editor',
          run: () => toggleWrap()
        },
        {
          id: 'code.find',
          label: 'Find & Replace in File',
          category: 'Editor',
          shortcut: 'Mod+F',
          run: () => {
            if (view) {
              openSearchPanel(view)
              view.focus()
            }
          }
        },
        {
          id: 'code.foldAll',
          label: 'Fold All Regions',
          category: 'Editor',
          run: () => {
            if (view) foldAll(view)
          }
        },
        {
          id: 'code.unfoldAll',
          label: 'Unfold All Regions',
          category: 'Editor',
          run: () => {
            if (view) unfoldAll(view)
          }
        },
        {
          id: 'code.toggleEol',
          label: ctx.doc.eol === '\r\n' ? 'Convert Line Endings to LF' : 'Convert Line Endings to CRLF',
          category: 'Editor',
          run: () => toggleEol()
        }
      ]
      if (!ctx.doc.untitled) {
        cmds.push({
          id: 'code.openInIde',
          label: 'Open File in External IDE',
          category: 'Editor',
          run: () => openInIde()
        })
      }
      return cmds
    },

    configure(settings: EditorSettings, dark: boolean): void {
      const prevWrapSetting = currentSettings.wordWrap
      currentSettings = settings
      currentDark = dark
      if (!wordWrapOverridden || prevWrapSetting !== settings.wordWrap) {
        wordWrap = settings.wordWrap
        wordWrapOverridden = false
      }
      const effects = [
        themeSlot.reconfigure(baseThemeExtensions(dark, settings)),
        lineNumbersSlot.reconfigure(lineNumberExtensions(settings.lineNumbers)),
        wrapSlot.reconfigure(wordWrap ? EditorView.lineWrapping : [])
      ]
      if (view) view.dispatch({ effects })
      else if (stashedState) stashedState = stashedState.update({ effects }).state
      if (wrapBtn) {
        wrapBtn.setAttribute('aria-pressed', String(wordWrap))
        wrapBtn.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
      }
      updateStatusBar(view?.state ?? stashedState ?? undefined)
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find' && view) {
        openSearchPanel(view)
        return true
      }
      if (actionId === 'editor.toggleWrap') {
        toggleWrap()
        return true
      }
      return false
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      stashedState = null
      loadedSupport = null
    }
  }

  return instance
}

export const codeMode: EditorModeContribution = {
  id: 'code',
  label: 'Source Code',
  kind: 'text',
  priority: 0,
  matches: () => true,
  load: async () => createCodeMode
}
