import type { MenuItem } from '../../../shared/api'
import { onUiLocaleChange, t } from '../../../shared/i18n/index.ts'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { comboFromEvent, formatKey, normalizeChord, type Action, type Keymap, type Scope } from '../keymap'
import { showToast } from '../toast'

type SortField = 'command' | 'keybinding' | 'scope' | 'source'

function scopeLabel(scope: Scope): string {
  switch (scope) {
    case 'window':
      return t('settings.keys.scopeGlobal')
    case 'terminal':
      return t('settings.keys.scopeTerminal')
    case 'editor':
      return t('settings.keys.scopeEditor')
    case 'tree':
      return t('settings.keys.scopeExplorer')
  }
}

export interface KeybindingsViewCallbacks {
  getState: () => SettingsState
  keymap: Keymap
  setKeyOverride: (actionId: string, chords: string[]) => void
  resetKeyOverride: (actionId: string) => void
  resetAllKeys: () => void
  isModified: (st: SettingsState, actionId: string) => boolean
  onOpenJson?: () => void
}

/**
 * VS Code Keyboard Shortcuts Editor (`byndery://keybindings`):
 * - Search input with inline `Record Keys` filter mode toggle + `Open Settings (JSON)` / `Reset All`
 * - Single flat sortable data-grid table (`Command` | `Keybinding` | `Scope` | `Source`)
 * - Double-click / Enter chord recorder modal (supporting 1-chord & 2-chord sequences) with live conflict warning
 * - Context menu (`Change Keybinding`, `Remove Keybinding`, `Reset Keybinding`, `Copy Command`, `Copy Command ID`)
 */
export class KeybindingsView {
  readonly el = h('div', 'vs-keys-root')

  private query = ''
  private recordFilterMode = false
  private sortField: SortField = 'command'
  private sortAsc = true
  private selectedActionId: string | null = null
  private modalEl: HTMLElement | null = null

  private searchInput!: HTMLInputElement
  private recordBtn!: HTMLButtonElement
  private clearBtn!: HTMLButtonElement
  private resetAllBtn!: HTMLButtonElement
  private tableWrap!: HTMLDivElement
  private tbody!: HTMLTableSectionElement
  private sortHeaders = new Map<SortField, HTMLTableCellElement>()
  private unsubLocale: (() => void) | null = null

  constructor(private readonly cb: KeybindingsViewCallbacks) {
    this.build()
    this.unsubLocale = onUiLocaleChange(() => this.rebuildForLocale())
  }

  dispose(): void {
    this.closeChordModal()
    this.unsubLocale?.()
    this.unsubLocale = null
  }

  private rebuildForLocale(): void {
    const savedScroll = this.tableWrap?.scrollTop ?? 0
    const savedQuery = this.query
    const savedRecord = this.recordFilterMode
    this.closeChordModal()
    this.el.replaceChildren()
    this.sortHeaders.clear()
    this.build()
    this.query = savedQuery
    this.searchInput.value = savedQuery
    this.clearBtn.hidden = !savedQuery
    this.setRecordFilterMode(savedRecord)
    this.sync(this.cb.getState())
    if (this.tableWrap) this.tableWrap.scrollTop = savedScroll
  }

  private build(): void {
    // Top Header Bar
    const header = h('div', 'vs-top-bar')
    const searchBox = h('div', 'vs-input-box vs-top-search')
    searchBox.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = t('settings.keys.searchPlaceholder')
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''

    this.searchInput.addEventListener('keydown', (e) => {
      if (!this.recordFilterMode) return
      if (e.key === 'Escape') {
        e.preventDefault()
        this.setRecordFilterMode(false)
        return
      }
      if (e.key === 'Tab') return
      const chord = comboFromEvent(e)
      if (!chord) return
      e.preventDefault()
      e.stopPropagation()
      const formatted = formatKey(chord)
      this.searchInput.value = `"${formatted}"`
      this.query = this.searchInput.value.trim()
      this.clearBtn.hidden = !this.query
      this.renderTable()
    })

    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim()
      this.clearBtn.hidden = !this.query
      this.renderTable()
    })

    this.recordBtn = h('button', 'vs-inline-toggle')
    this.recordBtn.type = 'button'
    this.recordBtn.title = t('settings.keys.recordTitle')
    this.recordBtn.setAttribute('aria-label', t('settings.keys.recordAria'))
    this.recordBtn.setAttribute('aria-pressed', 'false')
    this.recordBtn.append(svgIcon('recordKeys', 'ic'))
    this.recordBtn.addEventListener('click', () => {
      this.setRecordFilterMode(!this.recordFilterMode)
      this.searchInput.focus()
    })

    this.clearBtn = h('button', 'vs-inline-toggle')
    this.clearBtn.type = 'button'
    this.clearBtn.hidden = true
    this.clearBtn.title = t('settings.clearSearch')
    this.clearBtn.append(svgIcon('close', 'ic'))
    this.clearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.query = ''
      this.clearBtn.hidden = true
      this.setRecordFilterMode(false)
      this.renderTable()
      this.searchInput.focus()
    })

    searchBox.append(this.searchInput, this.recordBtn, this.clearBtn)

    const rightActions = h('div', 'vs-top-actions')
    this.resetAllBtn = h('button', 'vs-btn', t('settings.keys.resetAll'))
    this.resetAllBtn.type = 'button'
    this.resetAllBtn.hidden = true
    this.resetAllBtn.addEventListener('click', async () => {
      const choice = await api.confirm(
        t('settings.keys.resetAllConfirmTitle'),
        t('settings.keys.resetAllConfirmDetail'),
        [t('settings.keys.resetAll'), t('common.cancel')]
      )
      if (choice === 0) {
        this.cb.resetAllKeys()
        showToast(t('settings.keys.resetAllToast'), 'info')
      }
    })
    rightActions.append(this.resetAllBtn)

    if (this.cb.onOpenJson) {
      const jsonBtn = h('button', 'vs-btn')
      jsonBtn.type = 'button'
      jsonBtn.title = t('settings.openSettingsJson')
      jsonBtn.append(svgIcon('json', 'ic'), h('span', '', t('settings.openSettingsJson')))
      jsonBtn.addEventListener('click', () => this.cb.onOpenJson?.())
      rightActions.append(jsonBtn)
    }

    header.append(searchBox, rightActions)

    // Flat Sortable Data Grid Table
    this.tableWrap = h('div', 'vs-keys-table-wrap')
    const table = h('table', 'vs-keys-table')
    const thead = h('thead')
    const headRow = h('tr')

    const cols: [SortField, string, string][] = [
      ['command', t('settings.keys.colCommand'), 'col-cmd'],
      ['keybinding', t('settings.keys.colKeybinding'), 'col-key'],
      ['scope', t('settings.keys.colScope'), 'col-scope'],
      ['source', t('settings.keys.colSource'), 'col-source']
    ]

    for (const [field, label, cls] of cols) {
      const th = h('th', cls)
      const btn = h('button', 'vs-th-btn')
      btn.type = 'button'
      btn.append(h('span', '', label), h('span', 'vs-sort-arrow'))
      btn.addEventListener('click', () => {
        if (this.sortField === field) this.sortAsc = !this.sortAsc
        else {
          this.sortField = field
          this.sortAsc = true
        }
        this.syncSortIndicators()
        this.renderTable()
      })
      th.append(btn)
      this.sortHeaders.set(field, th)
      headRow.append(th)
    }
    thead.append(headRow)

    this.tbody = h('tbody')
    table.append(thead, this.tbody)
    this.tableWrap.append(table)

    this.el.append(header, this.tableWrap)
    this.syncSortIndicators()
    this.sync(this.cb.getState())
  }

  focus(filterActionId?: string): void {
    if (filterActionId) {
      this.searchInput.value = filterActionId
      this.query = filterActionId
      this.clearBtn.hidden = false
      this.selectedActionId = filterActionId
      this.renderTable()
    }
    this.searchInput.focus()
  }

  private setRecordFilterMode(on: boolean): void {
    this.recordFilterMode = on
    this.recordBtn.classList.toggle('active', on)
    this.recordBtn.setAttribute('aria-pressed', String(on))
    this.searchInput.placeholder = on
      ? t('settings.keys.recordPlaceholder')
      : t('settings.keys.searchPlaceholder')
  }

  private syncSortIndicators(): void {
    for (const [field, th] of this.sortHeaders) {
      const arrow = th.querySelector('.vs-sort-arrow')
      if (!arrow) continue
      if (field === this.sortField) {
        arrow.textContent = this.sortAsc ? '↑' : '↓'
        th.classList.add('is-sorted')
      } else {
        arrow.textContent = ''
        th.classList.remove('is-sorted')
      }
    }
  }

  sync(state: SettingsState): void {
    this.cb.keymap.setOverrides(state.effective.keys ?? {})
    const userKeys = (state.user.keys ?? {}) as Record<string, unknown>
    const hasMod = Object.keys(userKeys).some((id) => this.cb.isModified(state, id))
    this.resetAllBtn.hidden = !hasMod
    this.renderTable(state)
  }

  private renderTable(stateOverride?: SettingsState): void {
    const st = stateOverride ?? this.cb.getState()
    const actions = this.cb.keymap.all()
    const rawQ = this.query.trim()
    const exactKeyFilter = /^"(.+)"$/.exec(rawQ)?.[1]?.toLowerCase() ?? null
    const lowerQ = rawQ.toLowerCase()

    const rows = actions
      .map((action) => {
        const keys = this.cb.keymap.keysOf(action.id)
        const formattedKeys = keys.map(formatKey)
        const isUser = this.cb.isModified(st, action.id)
        const sourceLabel = isUser ? t('settings.keys.sourceUser') : t('settings.keys.sourceDefault')
        const scopeStr = scopeLabel(action.scope) ?? action.scope
        const fullCommand = action.category ? `${action.category}: ${action.label}` : action.label
        return { action, keys, formattedKeys, isUser, sourceLabel, scopeLabel: scopeStr, fullCommand }
      })
      .filter((item) => {
        if (!rawQ) return true
        if (exactKeyFilter) {
          return item.formattedKeys.some((k) => k.toLowerCase() === exactKeyFilter)
        }
        if (lowerQ === '@user' || lowerQ === '@modified') return item.isUser
        const hay = `${item.fullCommand} ${item.action.id} ${item.formattedKeys.join(' ')} ${item.scopeLabel} ${item.sourceLabel}`.toLowerCase()
        return hay.includes(lowerQ)
      })

    rows.sort((a, b) => {
      let cmp = 0
      if (this.sortField === 'command') cmp = a.fullCommand.localeCompare(b.fullCommand)
      else if (this.sortField === 'keybinding') cmp = (a.formattedKeys[0] ?? '\uffff').localeCompare(b.formattedKeys[0] ?? '\uffff')
      else if (this.sortField === 'scope') cmp = a.scopeLabel.localeCompare(b.scopeLabel)
      else if (this.sortField === 'source') cmp = a.sourceLabel.localeCompare(b.sourceLabel)
      return this.sortAsc ? cmp : -cmp
    })

    this.tbody.replaceChildren()
    if (!rows.length) {
      const tr = h('tr', 'vs-keys-empty-row')
      const td = h('td', '', t('settings.keys.empty'))
      td.colSpan = 4
      tr.append(td)
      this.tbody.append(tr)
      return
    }

    const frag = document.createDocumentFragment()
    for (const item of rows) {
      const tr = h('tr', 'vs-keys-row')
      if (item.isUser) tr.classList.add('is-modified')
      if (this.selectedActionId === item.action.id) tr.classList.add('is-selected')
      tr.tabIndex = 0
      tr.dataset.actionId = item.action.id

      // Col 1: Edit pencil + Command title + muted command ID + conflict warning
      const tdCmd = h('td', 'col-cmd')
      const cmdCell = h('div', 'vs-keys-cmd-cell')
      const editBtn = h('button', 'icon-btn vs-keys-edit-btn')
      editBtn.type = 'button'
      editBtn.tabIndex = -1
      editBtn.title = t('settings.keys.changeTitle')
      editBtn.append(svgIcon('edit', 'ic'))
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.openChordModal(item.action)
      })

      const cmdText = h('span', 'vs-keys-cmd-title', item.fullCommand)
      cmdCell.append(editBtn, cmdText)

      const conflicts = this.cb.keymap.conflicts(item.action.id)
      if (conflicts.length > 0) {
        const warn = h('span', 'vs-keys-conflict')
        warn.title = t('settings.keys.conflictsWith', { names: conflicts.map((c) => c.label).join(', ') })
        warn.append(svgIcon('warning', 'ic'))
        cmdCell.append(warn)
      }
      tdCmd.append(cmdCell)

      // Col 2: Keybinding chips
      const tdKey = h('td', 'col-key')
      if (item.formattedKeys.length > 0) {
        const wrap = h('div', 'vs-keys-chords')
        for (const fk of item.formattedKeys) {
          wrap.append(this.renderKeycapGroup(fk))
        }
        tdKey.append(wrap)
      } else {
        tdKey.append(h('span', 'vs-keys-unbound', '—'))
      }

      // Col 3: Scope
      const tdScope = h('td', 'col-scope')
      tdScope.append(h('code', 'vs-keys-scope', item.scopeLabel))

      // Col 4: Source
      const tdSource = h('td', 'col-source')
      tdSource.textContent = item.sourceLabel

      tr.append(tdCmd, tdKey, tdScope, tdSource)

      tr.addEventListener('click', () => {
        this.selectedActionId = item.action.id
        for (const r of this.tbody.querySelectorAll('.vs-keys-row')) {
          r.classList.toggle('is-selected', r === tr)
        }
      })
      tr.addEventListener('dblclick', () => {
        this.openChordModal(item.action)
      })
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          this.openChordModal(item.action)
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault()
          this.cb.setKeyOverride(item.action.id, [])
        }
      })
      tr.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.selectedActionId = item.action.id
        void this.openRowContextMenu(item.action, item.isUser, item.keys.length > 0, e.clientX, e.clientY)
      })

      frag.append(tr)
    }
    this.tbody.append(frag)
  }

  private renderKeycapGroup(formatted: string): HTMLElement {
    const span = h('span', 'vs-keybinding-group')
    const chords = formatted.split(' ')
    chords.forEach((ch, idx) => {
      if (idx > 0) span.append(h('span', 'vs-chord-gap', ' '))
      span.append(h('kbd', 'vs-kbd', ch))
    })
    return span
  }

  private async openRowContextMenu(
    action: Action,
    isUser: boolean,
    hasKey: boolean,
    x: number,
    y: number
  ): Promise<void> {
    const items: MenuItem[] = [
      { id: 'change', label: t('settings.keys.menuChange'), accel: 'Enter', icon: 'edit' },
      { id: 'remove', label: t('settings.keys.menuRemove'), accel: 'Delete', icon: 'trash', enabled: hasKey },
      { id: 'reset', label: t('settings.keys.menuReset'), icon: 'reset', enabled: isUser },
      { separator: true },
      { id: 'copy-cmd', label: t('settings.keys.menuCopyTitle'), icon: 'copy' },
      { id: 'copy-id', label: t('settings.keys.menuCopyId'), icon: 'copy' }
    ]
    const picked = await api.menu(items, { x, y })
    if (!picked) return
    if (picked === 'change') this.openChordModal(action)
    else if (picked === 'remove') this.cb.setKeyOverride(action.id, [])
    else if (picked === 'reset') this.cb.resetKeyOverride(action.id)
    else if (picked === 'copy-cmd') {
      const full = action.category ? `${action.category}: ${action.label}` : action.label
      api.clipboard.write(full)
    } else if (picked === 'copy-id') {
      api.clipboard.write(action.id)
    }
  }

  private openChordModal(action: Action): void {
    this.closeChordModal()

    const backdrop = h('div', 'vs-chord-modal-backdrop')
    const modal = h('div', 'vs-chord-modal')
    modal.dataset.ownKeys = ''
    modal.tabIndex = -1

    const cmdFull = `${action.category ? `${action.category}: ` : ''}${action.label}`
    const title = h('div', 'vs-chord-title', t('settings.keys.chordPrompt', { command: cmdFull }))

    const displayInput = h('input', 'vs-input vs-chord-input')
    displayInput.type = 'text'
    displayInput.readOnly = true
    const currentKeys = this.cb.keymap.keysOf(action.id)
    displayInput.placeholder = currentKeys[0] ? formatKey(currentKeys[0]) : t('settings.keys.pressKeysPlaceholder')

    const statusLine = h('div', 'vs-chord-status', t('settings.keys.chordStatusIdle'))

    modal.append(title, displayInput, statusLine)
    backdrop.append(modal)
    document.body.append(backdrop)
    this.modalEl = backdrop

    const recordedChords: string[] = []

    const updateStatus = (): void => {
      if (!recordedChords.length) {
        displayInput.value = ''
        statusLine.className = 'vs-chord-status'
        statusLine.textContent = t('settings.keys.chordStatusIdle')
        return
      }
      const candidate = normalizeChord(recordedChords.join(' '))
      displayInput.value = formatKey(candidate)

      // Check same-scope conflicts
      const clashes = this.cb.keymap
        .all()
        .filter(
          (b) =>
            b.id !== action.id &&
            b.scope === action.scope &&
            this.cb.keymap.keysOf(b.id).some((k) => normalizeChord(k) === candidate)
        )
      if (clashes.length > 0) {
        statusLine.className = 'vs-chord-status is-conflict'
        statusLine.textContent = t('settings.keys.chordConflict', {
          names: clashes.map((c) => c.label).join(', '),
          scope: scopeLabel(action.scope)
        })
      } else {
        statusLine.className = 'vs-chord-status'
        statusLine.textContent =
          recordedChords.length === 1
            ? t('settings.keys.chordSaveOrSecond')
            : t('settings.keys.chordSaveTwoStep')
      }
    }

    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) this.closeChordModal()
    })

    displayInput.addEventListener('keydown', (e) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape') {
        this.closeChordModal()
        return
      }

      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && recordedChords.length > 0) {
        const finalChord = normalizeChord(recordedChords.join(' '))
        const defaults = action.keys.map(normalizeChord)
        if (defaults.length === 1 && defaults[0] === finalChord) {
          this.cb.resetKeyOverride(action.id)
        } else {
          this.cb.setKeyOverride(action.id, [finalChord])
        }
        this.closeChordModal()
        return
      }

      if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (recordedChords.length > 0) {
          recordedChords.pop()
          updateStatus()
        } else {
          this.cb.setKeyOverride(action.id, [])
          this.closeChordModal()
        }
        return
      }

      const ch = comboFromEvent(e)
      if (!ch) return
      if (recordedChords.length >= 2) recordedChords.length = 0
      recordedChords.push(ch)
      updateStatus()
    })

    requestAnimationFrame(() => displayInput.focus())
  }

  private closeChordModal(): void {
    if (!this.modalEl) return
    this.modalEl.remove()
    this.modalEl = null
  }
}
