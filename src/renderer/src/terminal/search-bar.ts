// Floating terminal Find bar backed by @xterm/addon-search.
// Supports live incremental search, match counters (e.g. "3 / 14"),
// case-sensitive (Aa), whole-word (W), regex (.*), and keyboard navigation.

import type { IDisposable } from '@xterm/xterm'
import type { ISearchOptions, ISearchResultChangeEvent, SearchAddon } from '@xterm/addon-search'
import { h, isMac } from '../bridge'
import { svgIcon } from '../icons'
import { isDark } from '../theme'

export class TerminalSearchBar {
  readonly el: HTMLDivElement
  private input: HTMLInputElement
  private countEl: HTMLSpanElement
  private caseBtn: HTMLButtonElement
  private wordBtn: HTMLButtonElement
  private regexBtn: HTMLButtonElement
  private prevBtn: HTMLButtonElement
  private nextBtn: HTMLButtonElement
  private closeBtn: HTMLButtonElement

  private addon: SearchAddon | null = null
  private resultsSub: IDisposable | null = null
  private visible = false
  private caseSensitive = false
  private wholeWord = false
  private regex = false
  private lastResult: ISearchResultChangeEvent = { resultIndex: -1, resultCount: 0 }

  constructor(
    host: HTMLElement,
    private onCloseCallback: () => void,
    private isPaletteDark: () => boolean = () => isDark()
  ) {
    this.el = h('div', 'term-search-bar')
    this.el.hidden = true
    this.el.dataset.ownKeys = '1'
    this.el.setAttribute('role', 'search')
    this.el.setAttribute('aria-label', 'Find in terminal')

    const field = h('div', 'term-search-field')
    field.append(svgIcon('search', 'term-search-ic'))

    this.input = h('input', 'term-search-input')
    this.input.type = 'text'
    this.input.placeholder = 'Find in terminal'
    this.input.spellcheck = false
    this.input.autocomplete = 'off'
    this.input.setAttribute('aria-label', 'Find in terminal')

    this.countEl = h('span', 'term-search-count')
    this.countEl.setAttribute('aria-live', 'polite')

    field.append(this.input, this.countEl)

    const toggles = h('div', 'term-search-group')
    this.caseBtn = this.makeToggle('Aa', 'Match case', () => {
      this.caseSensitive = !this.caseSensitive
      this.syncToggles()
      this.runSearch('next', false)
    })
    this.wordBtn = this.makeToggle('W', 'Match whole word', () => {
      this.wholeWord = !this.wholeWord
      this.syncToggles()
      this.runSearch('next', false)
    })
    this.regexBtn = this.makeToggle('.*', 'Use regular expression', () => {
      this.regex = !this.regex
      this.syncToggles()
      this.runSearch('next', false)
    })
    toggles.append(this.caseBtn, this.wordBtn, this.regexBtn)

    const nav = h('div', 'term-search-group')
    this.prevBtn = h('button', 'term-search-btn')
    this.prevBtn.type = 'button'
    this.prevBtn.title = 'Previous match (Shift+Enter)'
    this.prevBtn.setAttribute('aria-label', 'Previous match')
    this.prevBtn.append(svgIcon('arrowUp'))
    this.prevBtn.addEventListener('click', () => this.findPrevious())

    this.nextBtn = h('button', 'term-search-btn term-search-next')
    this.nextBtn.type = 'button'
    this.nextBtn.title = 'Next match (Enter)'
    this.nextBtn.setAttribute('aria-label', 'Next match')
    this.nextBtn.append(svgIcon('arrowUp'))
    this.nextBtn.addEventListener('click', () => this.findNext())

    this.closeBtn = h('button', 'term-search-btn')
    this.closeBtn.type = 'button'
    this.closeBtn.title = 'Close (Escape)'
    this.closeBtn.setAttribute('aria-label', 'Close find bar')
    this.closeBtn.append(svgIcon('close'))
    this.closeBtn.addEventListener('click', () => this.close())

    nav.append(this.prevBtn, this.nextBtn, this.closeBtn)

    this.el.append(field, toggles, nav)
    host.append(this.el)

    this.input.addEventListener('input', () => this.runSearch('next', true))
    this.input.addEventListener('keydown', (e) => {
      const mod = isMac ? e.metaKey : e.ctrlKey
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        this.close()
      } else if (e.key === 'Enter' || e.key === 'F3') {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) this.findPrevious()
        else this.findNext()
      } else if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        e.stopPropagation()
        this.input.select()
      }
    })

    // Handle Escape / F3 even when focus sits on a toggle or nav button inside the bar.
    this.el.addEventListener('keydown', (e) => {
      if (e.target === this.input) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        this.close()
      } else if (e.key === 'F3') {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) this.findPrevious()
        else this.findNext()
      }
    })

    // Prevent clicks inside the search bar from stealing focus back to xterm.
    this.el.addEventListener('mousedown', (e) => {
      e.stopPropagation()
    })
  }

  private makeToggle(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = h('button', 'term-search-toggle', label)
    btn.type = 'button'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.setAttribute('aria-pressed', 'false')
    btn.addEventListener('click', () => {
      onClick()
      this.input.focus()
    })
    return btn
  }

  private syncToggles(): void {
    this.caseBtn.setAttribute('aria-pressed', String(this.caseSensitive))
    this.wordBtn.setAttribute('aria-pressed', String(this.wholeWord))
    this.regexBtn.setAttribute('aria-pressed', String(this.regex))
  }

  private buildOptions(incremental: boolean): ISearchOptions {
    const dark = this.isPaletteDark()
    return {
      caseSensitive: this.caseSensitive,
      wholeWord: this.wholeWord,
      regex: this.regex,
      incremental,
      // Valid #RRGGBB colors are required for SearchAddon decorations & onDidChangeResults.
      decorations: dark
        ? {
            matchBackground: '#5a4a1c',
            matchBorder: '#8c7227',
            matchOverviewRuler: '#b59333',
            activeMatchBackground: '#2bb68b',
            activeMatchBorder: '#6ae0ba',
            activeMatchColorOverviewRuler: '#2bb68b'
          }
        : {
            matchBackground: '#f4df9b',
            matchBorder: '#d6b44b',
            matchOverviewRuler: '#c49b28',
            activeMatchBackground: '#1f8a6d',
            activeMatchBorder: '#156a53',
            activeMatchColorOverviewRuler: '#1f8a6d'
          }
    }
  }

  setAddon(addon: SearchAddon | null): void {
    if (this.addon === addon) return
    this.resultsSub?.dispose()
    this.resultsSub = null
    if (this.addon) {
      this.addon.clearDecorations()
    }
    this.addon = addon
    this.lastResult = { resultIndex: -1, resultCount: 0 }
    if (addon) {
      this.resultsSub = addon.onDidChangeResults((ev) => {
        this.lastResult = ev
        this.renderCount()
      })
      if (this.visible && this.input.value) {
        this.runSearch('next', false)
      } else {
        this.renderCount()
      }
    } else {
      this.renderCount()
    }
  }

  isOpen(): boolean {
    return this.visible
  }

  open(initialQuery?: string): void {
    this.visible = true
    this.el.hidden = false
    if (initialQuery && !/[\r\n]/.test(initialQuery) && initialQuery.length <= 200) {
      this.input.value = initialQuery
    }
    this.input.focus()
    this.input.select()
    if (this.input.value) {
      this.runSearch('next', false)
    } else {
      this.renderCount()
    }
  }

  close(): void {
    if (!this.visible) return
    this.visible = false
    this.el.hidden = true
    this.input.classList.remove('invalid')
    this.addon?.clearDecorations()
    this.lastResult = { resultIndex: -1, resultCount: 0 }
    this.renderCount()
    this.onCloseCallback()
  }

  findNext(): void {
    this.runSearch('next', false)
  }

  findPrevious(): void {
    this.runSearch('prev', false)
  }

  refreshTheme(): void {
    if (this.visible && this.input.value) {
      this.runSearch('next', false)
    }
  }

  private runSearch(dir: 'next' | 'prev', incremental: boolean): void {
    const query = this.input.value
    this.input.classList.remove('invalid')
    if (!this.addon || !query) {
      this.addon?.clearDecorations()
      this.lastResult = { resultIndex: -1, resultCount: 0 }
      this.renderCount()
      return
    }
    if (this.regex) {
      try {
        new RegExp(query)
      } catch {
        this.input.classList.add('invalid')
        this.addon.clearDecorations()
        this.lastResult = { resultIndex: -1, resultCount: 0 }
        this.countEl.textContent = 'Invalid regex'
        this.countEl.classList.add('empty')
        return
      }
    }
    const opts = this.buildOptions(incremental)
    const found =
      dir === 'prev' ? this.addon.findPrevious(query, opts) : this.addon.findNext(query, opts)
    if (!found) {
      this.lastResult = { resultIndex: -1, resultCount: 0 }
      this.renderCount()
    }
  }

  private renderCount(): void {
    const query = this.input.value
    if (!query) {
      this.countEl.textContent = ''
      this.countEl.classList.remove('empty')
      return
    }
    const { resultIndex, resultCount } = this.lastResult
    if (resultCount === 0) {
      this.countEl.textContent = 'No results'
      this.countEl.classList.add('empty')
    } else if (resultIndex < 0) {
      this.countEl.textContent = `${resultCount}+`
      this.countEl.classList.remove('empty')
    } else {
      this.countEl.textContent = `${resultIndex + 1} / ${resultCount}`
      this.countEl.classList.remove('empty')
    }
  }

  dispose(): void {
    this.resultsSub?.dispose()
    this.resultsSub = null
    this.addon?.clearDecorations()
    this.addon = null
    this.el.remove()
  }
}
