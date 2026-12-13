import {
  ANSI_KEYS,
  allSchemes,
  contrastRatio,
  exportWindowsTerminalScheme,
  importGhosttyScheme,
  importItermColors,
  importWindowsTerminalSchemes,
  isLightHex,
  parseHexColor,
  slugifySchemeId,
  type ColorScheme,
  type TerminalPalette
} from '../../../shared/schemes'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { isDark } from '../theme'
import { showToast } from '../toast'

type AppearanceFilter = 'all' | 'dark' | 'light' | 'adaptive' | 'custom'

export interface PaletteStudioCallbacks {
  getState: () => SettingsState
  getActiveProfileId: () => string
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting: (path: string[]) => void
  onPreviewScheme: (scheme: ColorScheme | null, paletteOverride?: TerminalPalette | null) => void
  onImportWindowsTerminal: () => Promise<void>
}

const CORE_LABELS: [keyof TerminalPalette, string][] = [
  ['background', 'Background'],
  ['foreground', 'Foreground'],
  ['cursor', 'Cursor'],
  ['cursorAccent', 'Cursor Text'],
  ['selectionBackground', 'Selection']
]

const ANSI_LABELS: [keyof TerminalPalette, string][] = [
  ['black', '0 Black'],
  ['red', '1 Red'],
  ['green', '2 Green'],
  ['yellow', '3 Yellow'],
  ['blue', '4 Blue'],
  ['magenta', '5 Magenta'],
  ['cyan', '6 Cyan'],
  ['white', '7 White'],
  ['brightBlack', '8 Bright Black'],
  ['brightRed', '9 Bright Red'],
  ['brightGreen', '10 Bright Green'],
  ['brightYellow', '11 Bright Yellow'],
  ['brightBlue', '12 Bright Blue'],
  ['brightMagenta', '13 Bright Magenta'],
  ['brightCyan', '14 Bright Cyan'],
  ['brightWhite', '15 Bright White']
]

const FILTER_DEFS: [AppearanceFilter, string][] = [
  ['all', 'All'],
  ['dark', 'Dark'],
  ['light', 'Light'],
  ['adaptive', 'Adaptive'],
  ['custom', 'Custom']
]

const RGBA_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i

/**
 * Color Schemes: built-in and custom terminal palette gallery, WCAG contrast
 * checks, 16+5 color editor, and Windows Terminal / iTerm2 / Ghostty import & export.
 */
export class PaletteStudio {
  readonly el = h('div', 'st-palette-studio')
  private filter: AppearanceFilter = 'all'
  private query = ''
  private targetProfileId = '' // '' = Profile Defaults
  private selectedId = ''
  private editingLightVariant = false
  private pasteOpen = false

  private targetSelect!: HTMLSelectElement
  private searchInput!: HTMLInputElement
  private filterButtons = new Map<AppearanceFilter, HTMLButtonElement>()
  private galleryEl = h('div', 'st-scheme-grid')
  private pasteDrawer = h('div', 'st-paste-drawer')
  private inspectorEl = h('div', 'st-scheme-inspector')
  private cardMap = new Map<string, { el: HTMLElement; scheme: ColorScheme; appliedBadge: HTMLElement }>()
  private lastSchemeSignature = ''
  private renderedInspectorKey = ''
  private inspectorScheme: ColorScheme | null = null
  private inspectorPalette: TerminalPalette | null = null
  private swatchUpdaters: ((palOverride?: TerminalPalette) => void)[] = []
  private diagEl: HTMLElement | null = null

  constructor(private cb: PaletteStudioCallbacks) {
    this.build()
  }

  /** Closes the paste color scheme drawer if open (used by Settings Escape handling). */
  closeOpenDrawer(): boolean {
    if (!this.pasteOpen) return false
    this.pasteOpen = false
    this.pasteDrawer.hidden = true
    return true
  }

  private effectiveDark(state: SettingsState): boolean {
    const t = state.effective.general.theme
    return t === 'dark' ? true : t === 'light' ? false : isDark()
  }

  private build(): void {
    const state = this.cb.getState()
    this.targetProfileId = ''
    this.selectedId = this.getAppliedSchemeId(state)

    // Top Header & Actions
    const head = h('div', 'st-page-head st-pal-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Color Schemes'),
      h('p', 'st-page-sub', 'Built-in and custom terminal palettes with live contrast checks.')
    )

    const actions = h('div', 'st-head-actions')
    const newBtn = h('button', 'st-btn st-btn-primary')
    newBtn.type = 'button'
    newBtn.append(svgIcon('plus', 'st-ic-sm'), h('span', '', 'New Color Scheme'))
    newBtn.addEventListener('click', () => this.createScheme())

    const importFileBtn = h('button', 'st-btn')
    importFileBtn.type = 'button'
    importFileBtn.append(svgIcon('download', 'st-ic-sm'), h('span', '', 'Import File'))
    importFileBtn.addEventListener('click', () => void this.importFromFile())

    const pasteBtn = h('button', 'st-btn')
    pasteBtn.type = 'button'
    pasteBtn.append(svgIcon('code', 'st-ic-sm'), h('span', '', 'Paste Color Scheme'))
    pasteBtn.addEventListener('click', () => {
      this.pasteOpen = !this.pasteOpen
      this.pasteDrawer.hidden = !this.pasteOpen
      if (this.pasteOpen) (this.pasteDrawer.querySelector('textarea') as HTMLTextAreaElement | null)?.focus()
    })

    actions.append(newBtn, importFileBtn, pasteBtn)
    if (api.platform === 'win32') {
      const wtBtn = h('button', 'st-btn')
      wtBtn.type = 'button'
      wtBtn.append(svgIcon('terminal', 'st-ic-sm'), h('span', '', 'Import Windows Terminal'))
      wtBtn.addEventListener('click', () => void this.cb.onImportWindowsTerminal())
      actions.append(wtBtn)
    }
    head.append(headLeft, actions)

    // Paste Drawer (collapsed by default)
    this.buildPasteDrawer()
    this.pasteDrawer.hidden = true

    // Filter + Apply Target Toolbar
    const toolbar = h('div', 'st-scheme-toolbar')
    const searchWrap = h('div', 'st-inline-search')
    searchWrap.append(svgIcon('search', 'st-ic-sm'))
    this.searchInput = h('input', 'st-inline-search-input')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Filter color schemes…'
    this.searchInput.spellcheck = false
    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim().toLowerCase()
      this.applyGalleryFilter()
    })
    searchWrap.append(this.searchInput)

    const pills = h('div', 'st-pill-group')
    for (const [id, label] of FILTER_DEFS) {
      const btn = h('button', `st-pill${id === this.filter ? ' active' : ''}`, label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        this.filter = id
        for (const [k, b] of this.filterButtons) b.classList.toggle('active', k === id)
        this.applyGalleryFilter()
      })
      this.filterButtons.set(id, btn)
      pills.append(btn)
    }

    const targetWrap = h('label', 'st-target-wrap')
    targetWrap.append(h('span', 'st-target-label', 'Target'))
    this.targetSelect = h('select', 'st-select st-select-compact')
    this.targetSelect.addEventListener('change', () => {
      this.targetProfileId = this.targetSelect.value
      this.syncAppliedBadges()
      this.renderInspector()
    })
    targetWrap.append(this.targetSelect)

    toolbar.append(searchWrap, pills, targetWrap)

    this.el.append(head, this.pasteDrawer, toolbar, this.galleryEl, this.inspectorEl)
    this.sync(state)
  }

  private buildPasteDrawer(): void {
    const title = h('div', 'st-drawer-title', 'Paste Windows Terminal JSON, iTerm2 .itermcolors XML, or Ghostty color scheme')
    const nameIn = h('input', 'st-input')
    nameIn.type = 'text'
    nameIn.placeholder = 'Color scheme name (used for Ghostty or iTerm2)'
    nameIn.spellcheck = false

    const area = h('textarea', 'st-textarea')
    area.rows = 6
    area.spellcheck = false
    area.placeholder = '{\n  "name": "My Color Scheme",\n  "background": "#16161e",\n  "foreground": "#c0caf5",\n  ...\n}'

    const row = h('div', 'st-drawer-actions')
    const submit = h('button', 'st-btn st-btn-primary', 'Import Color Scheme')
    submit.type = 'button'
    submit.addEventListener('click', () => {
      const raw = area.value.trim()
      if (!raw) return
      const imported = this.parseRawSchemes(raw, nameIn.value.trim() || 'Imported Color Scheme')
      if (!imported.length) {
        showToast('Could not read a color scheme from that text.', 'error', {
          detail: 'Expected Windows Terminal JSON, iTerm2 XML plist, or Ghostty palette lines.'
        })
        return
      }
      this.saveImportedSchemes(imported)
      area.value = ''
      nameIn.value = ''
      this.pasteOpen = false
      this.pasteDrawer.hidden = true
    })

    const cancel = h('button', 'st-btn', 'Cancel')
    cancel.type = 'button'
    cancel.addEventListener('click', () => {
      this.pasteOpen = false
      this.pasteDrawer.hidden = true
    })

    row.append(nameIn, h('span', 'st-spacer'), cancel, submit)
    this.pasteDrawer.append(title, area, row)
  }

  sync(state: SettingsState): void {
    const dark = this.effectiveDark(state)

    // Sync target selector options cleanly
    const prevTarget = this.targetProfileId
    const options: [string, string][] = [['', 'Profile Defaults']]
    for (const p of state.profiles) {
      const tag = p.id === this.cb.getActiveProfileId() ? ' (active)' : ''
      options.push([p.id, `${p.name}${tag}`])
    }
    const sigTarget = options.map((o) => o.join(':')).join('|')
    if (this.targetSelect.dataset.sig !== sigTarget) {
      this.targetSelect.dataset.sig = sigTarget
      this.targetSelect.replaceChildren()
      for (const [val, label] of options) {
        const opt = h('option', '', label)
        opt.value = val
        this.targetSelect.append(opt)
      }
      if (options.some(([v]) => v === prevTarget)) this.targetSelect.value = prevTarget
      else {
        this.targetProfileId = ''
        this.targetSelect.value = ''
      }
    }

    const schemes = allSchemes(state.effective.schemes)
    const sig =
      `${dark ? 1 : 0}|` +
      schemes
        .map((s) => JSON.stringify([s.id, s.name, s.appearance, s.builtIn ? 1 : 0, s.palette, s.lightPalette ?? null]))
        .join('|')
    if (sig !== this.lastSchemeSignature) {
      this.lastSchemeSignature = sig
      this.rebuildGallery(schemes, dark)
      this.updateFilterCounts(schemes)
    }
    if (!schemes.some((s) => s.id === this.selectedId)) {
      this.selectedId = schemes[0]?.id ?? 'byndery'
    }
    this.syncAppliedBadges()
    this.syncSelectedCard()
    const selected = this.getSelectedScheme()
    const appliedId = this.getAppliedSchemeId(state)
    const key = selected
      ? `${selected.id}:${this.editingLightVariant}:${selected.builtIn ? 1 : 0}:${appliedId === selected.id ? 1 : 0}:${this.targetProfileId}:${dark ? 1 : 0}`
      : ''
    const focusInside = !!(document.activeElement && this.inspectorEl.contains(document.activeElement))
    if (key !== this.renderedInspectorKey && (!focusInside || this.inspectorScheme?.id !== selected?.id)) {
      this.renderInspector()
    } else if (selected && this.diagEl) {
      const cloned = cloneScheme(selected)
      this.inspectorScheme = cloned
      this.inspectorPalette =
        cloned.appearance === 'adaptive' && this.editingLightVariant && cloned.lightPalette
          ? cloned.lightPalette
          : cloned.palette
      this.updateDiagBar(cloned, this.inspectorPalette)
      for (const fn of this.swatchUpdaters) fn()
    }
  }

  private updateFilterCounts(schemes: ColorScheme[]): void {
    const counts: Record<AppearanceFilter, number> = {
      all: schemes.length,
      dark: schemes.filter((s) => s.appearance === 'dark').length,
      light: schemes.filter((s) => s.appearance === 'light').length,
      adaptive: schemes.filter((s) => s.appearance === 'adaptive').length,
      custom: schemes.filter((s) => !s.builtIn).length
    }
    for (const [id, label] of FILTER_DEFS) {
      const btn = this.filterButtons.get(id)
      if (btn) btn.textContent = `${label} (${counts[id]})`
    }
  }

  selectScheme(id: string): void {
    this.selectedId = id
    this.editingLightVariant = false
    this.renderedInspectorKey = ''
    this.syncSelectedCard()
    this.renderInspector()
    const scheme = this.getSelectedScheme()
    if (scheme) this.cb.onPreviewScheme(scheme, null)
  }

  private getAppliedSchemeId(stateOverride?: SettingsState): string {
    const state = stateOverride ?? this.cb.getState()
    const dark = this.effectiveDark(state)
    if (!this.targetProfileId) {
      const d = state.effective.profileDefaults
      return (dark ? d.darkColorScheme : d.lightColorScheme)?.trim() || d.colorScheme || 'byndery'
    }
    const p = state.profiles.find((x) => x.id === this.targetProfileId)
    if (!p) return state.effective.profileDefaults.colorScheme || 'byndery'
    return (dark ? p.darkColorScheme : p.lightColorScheme)?.trim() || p.colorScheme || state.effective.profileDefaults.colorScheme || 'byndery'
  }

  private getSelectedScheme(): ColorScheme {
    const schemes = allSchemes(this.cb.getState().effective.schemes)
    return schemes.find((s) => s.id === this.selectedId) ?? schemes[0]
  }

  private rebuildGallery(schemes: ColorScheme[], dark: boolean): void {
    this.galleryEl.replaceChildren()
    this.cardMap.clear()

    for (const scheme of schemes) {
      const p = scheme.appearance === 'adaptive' && !dark && scheme.lightPalette ? scheme.lightPalette : scheme.palette
      const card = h('div', 'st-scheme-card')
      card.tabIndex = 0
      card.setAttribute('role', 'button')
      card.setAttribute('aria-label', `${scheme.name} (${scheme.appearance})`)

      // Miniature terminal preview surface
      const mini = h('div', 'st-scheme-mini')
      mini.style.background = p.background
      mini.style.color = p.foreground

      const line1 = h('div', 'st-scheme-mini-line')
      const sym = h('span', '', '➜ ')
      sym.style.color = p.green
      const dir = h('span', '', '~/app ')
      dir.style.color = p.blue
      const cmd = h('span', '', 'git diff')
      cmd.style.color = p.foreground
      line1.append(sym, dir, cmd)

      const line2 = h('div', 'st-scheme-mini-line')
      const add = h('span', '', '+14 ')
      add.style.color = p.brightGreen
      const del = h('span', '', '-3 ')
      del.style.color = p.red
      const file = h('span', '', 'theme.ts')
      file.style.color = p.yellow
      line2.append(add, del, file)

      const strip = h('div', 'st-scheme-strip')
      for (const k of ANSI_KEYS.slice(0, 8)) {
        const dot = h('span')
        dot.style.background = p[k]
        strip.append(dot)
      }
      mini.append(line1, line2, strip)

      // Footer
      const foot = h('div', 'st-scheme-foot')
      const nameRow = h('div', 'st-scheme-name-row')
      nameRow.append(h('span', 'st-scheme-name', scheme.name))
      const appliedBadge = h('span', 'st-scheme-active-pill', 'Active')
      appliedBadge.hidden = true
      nameRow.append(appliedBadge)

      const metaRow = h('div', 'st-scheme-meta-row')
      const appTag = h('span', 'st-tag', scheme.builtIn ? capitalize(scheme.appearance) : 'Custom')
      metaRow.append(appTag)

      const cr = contrastRatio(p.foreground, p.background)
      if (cr != null) {
        const grade = cr >= 7 ? 'AAA' : cr >= 4.5 ? 'AA' : 'Low'
        const wcag = h('span', `st-tag ${cr >= 4.5 ? 'st-tag-ok' : 'st-tag-warn'}`, `${cr.toFixed(1)} ${grade}`)
        metaRow.append(wcag)
      }

      foot.append(nameRow, metaRow)
      card.append(mini, foot)

      const selectCard = () => {
        this.selectedId = scheme.id
        this.editingLightVariant = false
        this.syncSelectedCard()
        this.renderInspector()
        this.cb.onPreviewScheme(scheme, null)
      }
      card.addEventListener('click', selectCard)
      card.addEventListener('dblclick', () => {
        selectCard()
        this.applyScheme(scheme.id)
      })
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          selectCard()
        }
      })

      this.cardMap.set(scheme.id, { el: card, scheme, appliedBadge })
      this.galleryEl.append(card)
    }

    this.applyGalleryFilter()
  }

  private applyGalleryFilter(): void {
    let visible = 0
    for (const { el, scheme } of this.cardMap.values()) {
      const matchKind =
        this.filter === 'all' ||
        (this.filter === 'custom' ? !scheme.builtIn : scheme.appearance === this.filter)
      const matchQuery =
        !this.query ||
        scheme.name.toLowerCase().includes(this.query) ||
        scheme.id.toLowerCase().includes(this.query) ||
        scheme.appearance.includes(this.query)
      const show = matchKind && matchQuery
      el.hidden = !show
      if (show) visible++
    }
    let empty = this.galleryEl.querySelector('.st-empty-inline') as HTMLElement | null
    if (visible === 0) {
      if (!empty) {
        empty = h('div', 'st-empty-inline', 'No color schemes match that filter.')
        this.galleryEl.append(empty)
      }
    } else {
      empty?.remove()
    }
  }

  private syncSelectedCard(): void {
    for (const [id, entry] of this.cardMap) {
      entry.el.classList.toggle('selected', id === this.selectedId)
    }
  }

  private syncAppliedBadges(): void {
    const applied = this.getAppliedSchemeId()
    for (const [id, entry] of this.cardMap) {
      const isApplied = id === applied
      entry.appliedBadge.hidden = !isApplied
      entry.el.classList.toggle('applied', isApplied)
    }
  }

  private applyScheme(schemeId: string, silent = false): void {
    const state = this.cb.getState()
    const dark = this.effectiveDark(state)
    const prefix = this.targetProfileId ? ['profiles', this.targetProfileId] : ['profileDefaults']
    const modeKey = dark ? 'darkColorScheme' : 'lightColorScheme'

    // If a light/dark mode override is currently active on this target, clear it so the chosen scheme takes effect visibly
    const targetCfg = this.targetProfileId
      ? state.profiles.find((p) => p.id === this.targetProfileId)
      : state.effective.profileDefaults
    const hadModeOverride = Boolean(targetCfg?.[modeKey]?.trim())

    this.cb.setSetting([...prefix, 'colorScheme'], schemeId, 0)
    if (hadModeOverride) {
      this.cb.setSetting([...prefix, modeKey], '', 0)
    }

    if (!silent) {
      const targetName = this.targetProfileId
        ? (state.profiles.find((p) => p.id === this.targetProfileId)?.name ?? this.targetProfileId)
        : 'Profile Defaults'
      const scheme = allSchemes(state.effective.schemes).find((s) => s.id === schemeId)
      showToast(`Applied "${scheme?.name ?? schemeId}" to ${targetName}.`, 'success', {
        detail: hadModeOverride ? `Cleared ${dark ? 'Dark' : 'Light'} Mode override so this scheme is active now.` : undefined
      })
    }
  }

  private renderInspector(schemeOverride?: ColorScheme): void {
    const rawScheme = schemeOverride ?? this.getSelectedScheme()
    if (!rawScheme) return
    const scheme = cloneScheme(rawScheme)
    this.inspectorScheme = scheme
    const activePalette: TerminalPalette =
      scheme.appearance === 'adaptive' && this.editingLightVariant && scheme.lightPalette
        ? scheme.lightPalette
        : scheme.palette
    this.inspectorPalette = activePalette

    const dark = this.effectiveDark(this.cb.getState())
    this.renderedInspectorKey = `${scheme.id}:${this.editingLightVariant}:${scheme.builtIn ? 1 : 0}:${this.getAppliedSchemeId() === scheme.id ? 1 : 0}:${this.targetProfileId}:${dark ? 1 : 0}`
    this.swatchUpdaters = []
    this.inspectorEl.replaceChildren()

    // Inspector Header
    const head = h('div', 'st-insp-head')
    const titleBox = h('div', 'st-insp-title-box')

    if (scheme.builtIn) {
      titleBox.append(h('h3', 'st-insp-title', scheme.name))
      titleBox.append(h('span', 'st-tag', 'Built-in'))
    } else {
      const nameInput = h('input', 'st-insp-name-input')
      nameInput.type = 'text'
      nameInput.value = scheme.name
      nameInput.spellcheck = false
      nameInput.setAttribute('aria-label', 'Scheme name')
      const commitRename = () => {
        const cur = this.inspectorScheme
        if (!cur) return
        const nextName = nameInput.value.trim()
        if (!nextName || nextName === cur.name) {
          nameInput.value = cur.name
          return
        }
        const renamed: ColorScheme = { ...cloneScheme(cur), name: nextName, builtIn: false }
        this.inspectorScheme = renamed
        this.cb.setSetting(['schemes', renamed.id], renamed, 0)
      }
      nameInput.addEventListener('change', commitRename)
      nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          commitRename()
          nameInput.blur()
        }
      })
      titleBox.append(nameInput, h('span', 'st-tag st-tag-accent', 'Custom'))
    }

    if (scheme.appearance === 'adaptive' && scheme.lightPalette) {
      const variantSeg = h('div', 'st-seg st-seg-sm')
      const darkBtn = h('button', `st-seg-btn${!this.editingLightVariant ? ' active' : ''}`, 'Dark')
      darkBtn.type = 'button'
      darkBtn.addEventListener('click', () => {
        this.editingLightVariant = false
        const cur = this.inspectorScheme
        this.renderInspector(cur ?? undefined)
        if (cur) this.cb.onPreviewScheme(cur, cur.palette)
      })
      const lightBtn = h('button', `st-seg-btn${this.editingLightVariant ? ' active' : ''}`, 'Light')
      lightBtn.type = 'button'
      lightBtn.addEventListener('click', () => {
        this.editingLightVariant = true
        const cur = this.inspectorScheme
        this.renderInspector(cur ?? undefined)
        if (cur) this.cb.onPreviewScheme(cur, cur.lightPalette ?? cur.palette)
      })
      variantSeg.append(darkBtn, lightBtn)
      titleBox.append(variantSeg)
    }

    const actionRow = h('div', 'st-insp-actions')
    const isApplied = this.getAppliedSchemeId() === scheme.id
    const applyBtn = h('button', `st-btn ${isApplied ? '' : 'st-btn-primary'}`, isApplied ? 'Applied' : 'Apply')
    applyBtn.type = 'button'
    applyBtn.disabled = isApplied
    applyBtn.addEventListener('click', () => this.applyScheme(this.inspectorScheme?.id ?? scheme.id))

    const dupBtn = h('button', 'st-btn', 'Duplicate')
    dupBtn.type = 'button'
    dupBtn.addEventListener('click', () => this.duplicateScheme(this.inspectorScheme ?? scheme))

    actionRow.append(applyBtn, dupBtn)

    if (!scheme.builtIn) {
      const delBtn = h('button', 'st-btn st-btn-danger', 'Delete')
      delBtn.type = 'button'
      delBtn.addEventListener('click', async () => {
        const cur = this.inspectorScheme ?? scheme
        const res = await api.confirm(
          `Delete color scheme "${cur.name}"?`,
          'Profiles using this scheme will reset to Byndery.',
          ['Delete', 'Cancel']
        )
        if (res !== 0) return
        this.cleanupSchemeReferences(cur.id)
        this.cb.resetSetting(['schemes', cur.id])
        this.selectedId = 'byndery'
        this.renderedInspectorKey = ''
        this.cb.onPreviewScheme(null, null)
        this.renderInspector()
        showToast(`Deleted "${cur.name}".`, 'info')
      })
      actionRow.append(delBtn)
    }

    head.append(titleBox, actionRow)

    // WCAG Diagnostics Banner
    const diag = h('div', 'st-wcag-bar')
    this.diagEl = diag
    this.updateDiagBar(scheme, activePalette)

    // Color Swatch Groups
    const coreTitle = h('div', 'st-swatch-group-title', 'Base Colors')
    const coreGrid = h('div', 'st-swatch-grid st-swatch-grid-core')
    for (const [key, label] of CORE_LABELS) {
      coreGrid.append(this.buildColorCell(key, label))
    }

    const ansiTitle = h('div', 'st-swatch-group-title', 'ANSI 16 Palette')
    const ansiGrid = h('div', 'st-swatch-grid st-swatch-grid-ansi')
    for (const [key, label] of ANSI_LABELS) {
      ansiGrid.append(this.buildColorCell(key, label))
    }

    // Export Footer
    const expRow = h('div', 'st-export-row')
    const isAdaptive = scheme.appearance === 'adaptive' && Boolean(scheme.lightPalette)
    const variantName = this.editingLightVariant ? 'Light' : 'Dark'
    expRow.append(h('span', 'st-export-label', isAdaptive ? `Export (${variantName} Variant)` : 'Export'))

    const makeExportPair = (
      fmtLabel: string,
      ext: string,
      buildContent: () => string,
      opts?: { fileSuffix?: string; toastVariant?: string }
    ) => {
      const grp = h('div', 'st-export-group')
      const copyBtn = h('button', 'st-btn st-btn-sm', `Copy ${fmtLabel}`)
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => {
        const cur = this.inspectorScheme ?? scheme
        api.clipboard.write(buildContent())
        const note = opts?.toastVariant ? ` (${opts.toastVariant})` : ''
        showToast(`Copied ${cur.name}${note} as ${fmtLabel}.`, 'success')
      })
      const saveBtn = h('button', 'st-btn st-btn-sm')
      saveBtn.type = 'button'
      saveBtn.title = `Save ${fmtLabel} file`
      saveBtn.append(svgIcon('export', 'st-ic-xs'))
      saveBtn.addEventListener('click', async () => {
        const cur = this.inspectorScheme ?? scheme
        const suffix = opts?.fileSuffix ?? ''
        const saved = await api.fs.exportFile(`${cur.id}${suffix}${ext}`, buildContent())
        if (saved) showToast(`Exported to ${saved}`, 'success')
      })
      grp.append(copyBtn, saveBtn)
      return grp
    }

    const currentForExport = (): ColorScheme => {
      const cur = this.inspectorScheme ?? scheme
      const pal = this.inspectorPalette ?? activePalette
      const label = isAdaptive ? `${cur.name} (${variantName})` : cur.name
      return { ...cur, name: label, palette: { ...pal } }
    }

    const variantSuffix = isAdaptive ? `-${variantName.toLowerCase()}` : ''
    const variantToast = isAdaptive ? `${variantName} variant` : undefined

    expRow.append(
      makeExportPair(
        'Windows Terminal',
        '.json',
        () => JSON.stringify(exportWindowsTerminalScheme(currentForExport()), null, 2),
        { fileSuffix: variantSuffix, toastVariant: variantToast }
      ),
      makeExportPair('iTerm2', '.itermcolors', () => exportItermColors(currentForExport()), {
        fileSuffix: variantSuffix,
        toastVariant: variantToast
      }),
      makeExportPair('Ghostty', '.conf', () => exportGhosttyScheme(currentForExport()), {
        fileSuffix: variantSuffix,
        toastVariant: variantToast
      })
    )

    if (isAdaptive) {
      expRow.append(
        makeExportPair(
          'Both Variants (JSON)',
          '.json',
          () => {
            const cur = this.inspectorScheme ?? scheme
            const darkExport = exportWindowsTerminalScheme({
              ...cur,
              name: `${cur.name} (Dark)`,
              palette: { ...cur.palette }
            })
            const lightExport = exportWindowsTerminalScheme({
              ...cur,
              name: `${cur.name} (Light)`,
              palette: { ...(cur.lightPalette ?? cur.palette) }
            })
            return JSON.stringify([darkExport, lightExport], null, 2)
          },
          { fileSuffix: '-all', toastVariant: 'Dark & Light variants' }
        )
      )
    }

    this.inspectorEl.append(head, diag, coreTitle, coreGrid, ansiTitle, ansiGrid, expRow)
  }

  private cleanupSchemeReferences(schemeId: string): void {
    const st = this.cb.getState()
    const keys: ('colorScheme' | 'lightColorScheme' | 'darkColorScheme')[] = [
      'colorScheme',
      'lightColorScheme',
      'darkColorScheme'
    ]
    for (const k of keys) {
      if (st.effective.profileDefaults[k] === schemeId) {
        this.cb.resetSetting(['profileDefaults', k])
      }
    }
    const userProfs = (st.user.profiles ?? {}) as Record<string, Record<string, unknown>>
    for (const [pid, ov] of Object.entries(userProfs)) {
      for (const k of keys) {
        if (ov?.[k] === schemeId) {
          this.cb.resetSetting(['profiles', pid, k])
        }
      }
    }
  }

  private updateDiagBar(scheme: ColorScheme, activePalette: TerminalPalette): void {
    const diag = this.diagEl
    if (!diag) return
    diag.replaceChildren()
    const fgRatio = contrastRatio(activePalette.foreground, activePalette.background)
    const curRatio = contrastRatio(activePalette.cursor, activePalette.background)
    const lightBg = isLightHex(activePalette.background)
    const lowAnsi = ANSI_KEYS.filter((k) => {
      const r = contrastRatio(activePalette[k], activePalette.background)
      if (r == null || r >= 3.0) return false
      return lightBg ? true : k !== 'black'
    })

    const diagItems = h('div', 'st-wcag-items')
    if (fgRatio != null) {
      const lvl = fgRatio >= 7 ? 'AAA' : fgRatio >= 4.5 ? 'AA' : 'Low'
      diagItems.append(
        h('span', `st-wcag-chip ${fgRatio >= 4.5 ? 'ok' : 'warn'}`, `Text / Bg: ${fgRatio.toFixed(1)}:1 (${lvl})`)
      )
    }
    if (curRatio != null) {
      diagItems.append(
        h('span', `st-wcag-chip ${curRatio >= 3 ? 'ok' : 'warn'}`, `Cursor / Bg: ${curRatio.toFixed(1)}:1`)
      )
    }
    if (lowAnsi.length > 0) {
      diagItems.append(
        h('span', 'st-wcag-chip warn', `${lowAnsi.length} ANSI color${lowAnsi.length === 1 ? '' : 's'} below 3:1 contrast`)
      )
    } else {
      diagItems.append(h('span', 'st-wcag-chip ok', 'ANSI contrast passes'))
    }
    diag.append(diagItems)

    if (scheme.builtIn) {
      diag.append(h('span', 'st-wcag-note', 'Editing a built-in swatch creates a custom copy.'))
    }
  }

  private buildColorCell(key: keyof TerminalPalette, label: string): HTMLElement {
    const cell = h('div', key === 'selectionBackground' ? 'st-color-cell st-color-cell-wide' : 'st-color-cell')
    const currentVal = this.inspectorPalette?.[key] ?? '#000000'

    const top = h('div', 'st-color-cell-top')
    top.append(h('span', 'st-color-cell-label', label))

    const badge = h('span', 'st-color-cr')
    const updateContrastBadge = (palOverride?: TerminalPalette) => {
      const pal = palOverride ?? this.inspectorPalette
      if (!pal) return
      const val = pal[key]
      if (key === 'background' || key === 'selectionBackground') {
        badge.textContent = ''
        badge.className = 'st-color-cr'
        badge.title = ''
        return
      }
      const against = key === 'cursorAccent' ? pal.cursor : pal.background
      const againstLabel = key === 'cursorAccent' ? 'cursor' : 'background'
      const r = contrastRatio(val, against)
      if (r == null) {
        badge.textContent = ''
        badge.title = ''
        return
      }
      badge.textContent = `${r.toFixed(1)}`
      badge.className = `st-color-cr ${r >= 4.5 ? 'ok' : r >= 3 ? 'mid' : 'warn'}`
      badge.title = `Contrast vs ${againstLabel}: ${r.toFixed(2)}:1`
    }
    updateContrastBadge()
    this.swatchUpdaters.push(updateContrastBadge)
    top.append(badge)

    const ctrl = h('div', 'st-color-cell-ctrl')
    const swatch = h('label', 'st-swatch-btn')
    swatch.style.background = currentVal
    const picker = h('input', 'st-color-native')
    picker.type = 'color'
    picker.value = toHexForInput(currentVal)
    picker.setAttribute('aria-label', `${label} color`)
    swatch.append(picker)

    const text = h('input', 'st-color-hex')
    text.type = 'text'
    text.value = currentVal
    text.title = currentVal
    text.spellcheck = false
    text.dataset.colorKey = key
    text.setAttribute('aria-label', `${label} hex value`)

    const commitColor = (nextColor: string, debounceMs: number) => {
      const curScheme = this.inspectorScheme
      const curPalette = this.inspectorPalette
      if (!curScheme || !curPalette) return

      // NEVER mutate a BUILTIN_SCHEMES palette in place; always clone first.
      const nextPalette: TerminalPalette = { ...curPalette, [key]: nextColor }
      swatch.style.background = nextColor
      text.title = nextColor

      if (curScheme.builtIn) {
        const wasApplied = this.getAppliedSchemeId() === curScheme.id
        const forked = this.forkSchemeObject(curScheme, nextPalette)
        this.selectedId = forked.id
        this.inspectorScheme = cloneScheme(forked)
        this.inspectorPalette =
          this.inspectorScheme.appearance === 'adaptive' && this.editingLightVariant && this.inspectorScheme.lightPalette
            ? this.inspectorScheme.lightPalette
            : this.inspectorScheme.palette
        this.cb.onPreviewScheme(forked, this.inspectorPalette)
        this.cb.setSetting(['schemes', forked.id], forked, 0)
        if (wasApplied) {
          this.applyScheme(forked.id, true)
          showToast(`Created and applied custom copy "${forked.name}".`, 'success')
        } else {
          showToast(`Created custom copy "${forked.name}".`, 'info', {
            action: { label: 'Apply Now', run: () => this.applyScheme(forked.id) }
          })
        }
        this.renderInspector(forked)
        return
      }

      const nextScheme: ColorScheme =
        curScheme.appearance === 'adaptive' && this.editingLightVariant
          ? { ...curScheme, palette: { ...curScheme.palette }, lightPalette: nextPalette, builtIn: false }
          : {
              ...curScheme,
              appearance:
                key === 'background' && curScheme.appearance !== 'adaptive'
                  ? isLightHex(nextColor)
                    ? 'light'
                    : 'dark'
                  : curScheme.appearance,
              palette: nextPalette,
              lightPalette: curScheme.lightPalette ? { ...curScheme.lightPalette } : undefined,
              builtIn: false
            }

      this.inspectorScheme = nextScheme
      this.inspectorPalette = nextPalette
      this.updateDiagBar(nextScheme, nextPalette)
      if (key === 'background' || key === 'cursor') {
        for (const fn of this.swatchUpdaters) fn()
      } else {
        updateContrastBadge()
      }

      this.cb.onPreviewScheme(nextScheme, nextPalette)
      this.cb.setSetting(['schemes', nextScheme.id], nextScheme, debounceMs)
    }

    picker.addEventListener('input', () => {
      const curScheme = this.inspectorScheme
      const curPalette = this.inspectorPalette
      if (!curScheme || !curPalette) return
      text.value = picker.value
      text.title = picker.value
      if (curScheme.builtIn) {
        // Live preview at 60fps during drag; fork on 'change' so we don't spawn multiple copies
        const tempPalette: TerminalPalette = { ...curPalette, [key]: picker.value }
        this.cb.onPreviewScheme(curScheme, tempPalette)
        swatch.style.background = picker.value
        this.updateDiagBar(curScheme, tempPalette)
        if (key === 'background' || key === 'cursor') {
          for (const fn of this.swatchUpdaters) fn(tempPalette)
        } else {
          updateContrastBadge(tempPalette)
        }
      } else {
        commitColor(picker.value, 120)
      }
    })
    picker.addEventListener('change', () => {
      text.value = picker.value
      commitColor(picker.value, 0)
    })

    text.addEventListener('change', () => {
      const v = text.value.trim()
      const validHex = Boolean(parseHexColor(v))
      const validRgba = key === 'selectionBackground' && RGBA_RE.test(v)
      if (!v || (!validHex && !validRgba)) {
        text.value = this.inspectorPalette?.[key] ?? currentVal
        if (v) {
          showToast(
            key === 'selectionBackground'
              ? 'Enter a valid hex (#rrggbb) or rgba(...) color.'
              : 'Enter a valid hex color like #2bb68b.',
            'warn'
          )
        }
        return
      }
      picker.value = toHexForInput(v)
      commitColor(v, 0)
    })

    ctrl.append(swatch, text)
    cell.append(top, ctrl)
    return cell
  }

  private forkSchemeObject(source: ColorScheme, modifiedPalette?: TerminalPalette): ColorScheme {
    const existing = new Set(allSchemes(this.cb.getState().effective.schemes).map((s) => s.id))
    let suffix = 1
    let id = `${source.id}-custom`
    while (existing.has(id)) {
      suffix++
      id = `${source.id}-custom-${suffix}`
    }
    const name = suffix === 1 ? `${source.name} Custom` : `${source.name} Custom ${suffix}`
    if (source.appearance === 'adaptive' && source.lightPalette) {
      const darkPal = modifiedPalette && !this.editingLightVariant ? { ...modifiedPalette } : { ...source.palette }
      const lightPal = modifiedPalette && this.editingLightVariant ? { ...modifiedPalette } : { ...source.lightPalette }
      return {
        id,
        name,
        appearance: 'adaptive',
        builtIn: false,
        palette: darkPal,
        lightPalette: lightPal
      }
    }
    const palette = modifiedPalette ? { ...modifiedPalette } : { ...source.palette }
    return {
      id,
      name,
      appearance: isLightHex(palette.background) ? 'light' : 'dark',
      builtIn: false,
      palette
    }
  }

  private createScheme(): void {
    const base = this.getSelectedScheme()
    const forked = this.forkSchemeObject(base)
    forked.name = 'Custom Scheme'
    this.selectedId = forked.id
    this.cb.setSetting(['schemes', forked.id], forked, 0)
    this.renderInspector(forked)
    this.cb.onPreviewScheme(forked, null)
    showToast(`Created "${forked.name}".`, 'success')
  }

  private duplicateScheme(source: ColorScheme): void {
    const forked = this.forkSchemeObject(source)
    this.selectedId = forked.id
    this.cb.setSetting(['schemes', forked.id], forked, 0)
    this.renderInspector(forked)
    this.cb.onPreviewScheme(forked, null)
    showToast(`Duplicated "${source.name}" as "${forked.name}".`, 'success')
  }

  private async importFromFile(): Promise<void> {
    const file = await api.workspace.pickFile([
      { name: 'Color Schemes', extensions: ['json', 'itermcolors', 'conf', 'txt'] }
    ])
    if (!file) return
    const res = await api.fs.read(file)
    if (res.text == null) {
      showToast('Could not read the selected file.', 'error')
      return
    }
    const baseName = file.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || 'Imported Scheme'
    const imported = this.parseRawSchemes(res.text, baseName)
    if (!imported.length) {
      showToast('No valid color scheme found in that file.', 'error')
      return
    }
    this.saveImportedSchemes(imported)
  }

  private parseRawSchemes(text: string, fallbackName: string): ColorScheme[] {
    const trimmed = text.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        const wt = importWindowsTerminalSchemes(parsed)
        if (wt.length) return wt
      } catch {
        // Fall through to other formats
      }
    }
    if (trimmed.includes('<plist') || trimmed.includes('<dict>')) {
      const iterm = importItermColors(trimmed, fallbackName)
      if (iterm) return [iterm]
    }
    const ghostty = importGhosttyScheme(trimmed, fallbackName)
    if (ghostty) return [ghostty]
    return []
  }

  private saveImportedSchemes(list: ColorScheme[]): void {
    const current = { ...(this.cb.getState().effective.schemes ?? {}) }
    const builtInIds = new Set(allSchemes({}).filter((s) => s.builtIn).map((s) => s.id))
    const existingIds = new Set([...builtInIds, ...Object.keys(current)])
    let firstId = ''
    for (const s of list) {
      const baseSlug = slugifySchemeId(s.name)
      let id = builtInIds.has(baseSlug) ? `${baseSlug}-imported` : baseSlug
      let n = 2
      while (builtInIds.has(id) || (existingIds.has(id) && !current[id])) {
        id = `${baseSlug}-imported-${n++}`
      }
      existingIds.add(id)
      const entry: ColorScheme = { ...s, id, builtIn: false }
      current[id] = entry
      if (!firstId) firstId = id
    }
    this.cb.setSetting(['schemes'], current, 0)
    if (firstId) {
      this.selectedId = firstId
      this.cb.onPreviewScheme(current[firstId], null)
    }
    showToast(
      list.length === 1 ? `Imported "${list[0].name}".` : `Imported ${list.length} color schemes.`,
      'success'
    )
  }
}

function cloneScheme(scheme: ColorScheme): ColorScheme {
  return {
    ...scheme,
    palette: { ...scheme.palette },
    lightPalette: scheme.lightPalette ? { ...scheme.lightPalette } : undefined
  }
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

function toHexForInput(color: string): string {
  const rgb = parseHexColor(color)
  if (rgb) return `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color)
  if (m) {
    const clamp = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')
    return `#${clamp(m[1])}${clamp(m[2])}${clamp(m[3])}`
  }
  return '#888888'
}

function exportGhosttyScheme(scheme: ColorScheme): string {
  const p = scheme.palette
  const lines = [
    `# ${scheme.name} — exported from Byndery`,
    `background = ${p.background}`,
    `foreground = ${p.foreground}`,
    `cursor-color = ${p.cursor}`,
    `cursor-text = ${p.cursorAccent}`,
    `selection-background = ${toHexForInput(p.selectionBackground)}`
  ]
  ANSI_KEYS.forEach((k, i) => {
    lines.push(`palette = ${i}=${p[k]}`)
  })
  return lines.join('\n') + '\n'
}

function exportItermColors(scheme: ColorScheme): string {
  const p = scheme.palette
  const entries: [string, string][] = [
    ['Background Color', p.background],
    ['Foreground Color', p.foreground],
    ['Cursor Color', p.cursor],
    ['Cursor Text Color', p.cursorAccent],
    ['Selection Color', toHexForInput(p.selectionBackground)],
    ...ANSI_KEYS.map((k, i): [string, string] => [`Ansi ${i} Color`, p[k]])
  ]
  const blocks = entries.map(([key, hex]) => {
    const [r, g, b] = parseHexColor(hex) ?? [0, 0, 0]
    return [
      `\t<key>${key}</key>`,
      `\t<dict>`,
      `\t\t<key>Color Space</key><string>sRGB</string>`,
      `\t\t<key>Red Component</key><real>${(r / 255).toFixed(6)}</real>`,
      `\t\t<key>Green Component</key><real>${(g / 255).toFixed(6)}</real>`,
      `\t\t<key>Blue Component</key><real>${(b / 255).toFixed(6)}</real>`,
      `\t</dict>`
    ].join('\n')
  })
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...blocks,
    '</dict>',
    '</plist>',
    ''
  ].join('\n')
}
