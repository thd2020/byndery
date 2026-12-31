import type { MenuItem } from '../../../shared/api'
import { onUiLocaleChange, t } from '../../../shared/i18n/index.ts'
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
import { anchorFromElement } from '../context-menu'
import { svgIcon } from '../icons'
import { isDark } from '../theme'
import { showToast } from '../toast'
import { formatFontStackCss } from './preview'

export interface SchemesViewCallbacks {
  getState: () => SettingsState
  getActiveProfileId: () => string
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting: (path: string[]) => void
  onImportWindowsTerminal: () => Promise<void>
}

function coreLabels(): [keyof TerminalPalette, string][] {
  return [
    ['background', t('settings.schemes.coreBackground')],
    ['foreground', t('settings.schemes.coreForeground')],
    ['cursor', t('settings.schemes.coreCursor')],
    ['cursorAccent', t('settings.schemes.coreCursorText')],
    ['selectionBackground', t('settings.schemes.coreSelection')]
  ]
}

function ansiLabels(): [keyof TerminalPalette, string][] {
  return [
    ['black', t('settings.schemes.ansi0')],
    ['red', t('settings.schemes.ansi1')],
    ['green', t('settings.schemes.ansi2')],
    ['yellow', t('settings.schemes.ansi3')],
    ['blue', t('settings.schemes.ansi4')],
    ['magenta', t('settings.schemes.ansi5')],
    ['cyan', t('settings.schemes.ansi6')],
    ['white', t('settings.schemes.ansi7')],
    ['brightBlack', t('settings.schemes.ansi8')],
    ['brightRed', t('settings.schemes.ansi9')],
    ['brightGreen', t('settings.schemes.ansi10')],
    ['brightYellow', t('settings.schemes.ansi11')],
    ['brightBlue', t('settings.schemes.ansi12')],
    ['brightMagenta', t('settings.schemes.ansi13')],
    ['brightCyan', t('settings.schemes.ansi14')],
    ['brightWhite', t('settings.schemes.ansi15')]
  ]
}

const RGBA_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i

/**
 * Crisp Desktop Master-Detail Color Schemes Tab (`byndery://schemes`):
 * - Left compact list of Dark, Light, Adaptive & Custom schemes with 8-color inline ANSI bar
 * - Right inspector with realistic monospace ANSI terminal snippet (zero macOS traffic lights),
 *   16+5 20x20px 2px-radius color swatches, Apply to Defaults / Target Profile, Duplicate,
 *   Import Windows Terminal / File / Paste, and Export.
 */
export class SchemesView {
  readonly el = h('div', 'vs-schemes-root')

  private query = ''
  private targetProfileId = ''
  private selectedId = ''
  private editingLightVariant = false

  private filterInput!: HTMLInputElement
  private listEl = h('div', 'vs-schemes-list')
  private inspectorEl = h('div', 'vs-schemes-detail')
  private pasteDrawer = h('div', 'vs-paste-drawer')

  private lastListSig = ''
  private renderedInspectorSig = ''
  private inspectorScheme: ColorScheme | null = null
  private unsubLocale: (() => void) | null = null

  constructor(private readonly cb: SchemesViewCallbacks) {
    this.selectedId = this.getAppliedSchemeId(this.cb.getState())
    this.build()
    this.unsubLocale = onUiLocaleChange(() => this.refreshForLocale())
  }

  dispose(): void {
    this.unsubLocale?.()
    this.unsubLocale = null
  }

  private refreshForLocale(): void {
    this.filterInput.placeholder = t('settings.schemes.filterPlaceholder')
    const wasHidden = this.pasteDrawer.hidden
    const oldName = this.pasteDrawer.querySelector<HTMLInputElement>('.vs-input')?.value ?? ''
    const oldText = this.pasteDrawer.querySelector<HTMLTextAreaElement>('.vs-textarea')?.value ?? ''
    this.pasteDrawer.replaceChildren()
    this.buildPasteDrawer(oldName, oldText)
    this.pasteDrawer.hidden = wasHidden
    this.lastListSig = ''
    this.renderedInspectorSig = ''
    this.sync(this.cb.getState())
  }

  private effectiveDark(state: SettingsState): boolean {
    const t = state.effective.general.theme
    return t === 'dark' ? true : t === 'light' ? false : isDark()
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
    return (
      (dark ? p.darkColorScheme : p.lightColorScheme)?.trim() ||
      p.colorScheme ||
      state.effective.profileDefaults.colorScheme ||
      'byndery'
    )
  }

  private getSelectedScheme(state?: SettingsState): ColorScheme {
    const schemes = allSchemes((state ?? this.cb.getState()).effective.schemes)
    return schemes.find((s) => s.id === this.selectedId) ?? schemes[0]
  }

  private build(): void {
    const leftRail = h('aside', 'vs-schemes-rail')
    const searchWrap = h('div', 'vs-schemes-search-wrap')
    const searchBox = h('div', 'vs-input-box')
    searchBox.append(svgIcon('search', 'ic vs-search-lead-ic'))
    this.filterInput = h('input', 'vs-input-inner')
    this.filterInput.type = 'text'
    this.filterInput.placeholder = t('settings.schemes.filterPlaceholder')
    this.filterInput.spellcheck = false
    this.filterInput.dataset.ownKeys = ''
    this.filterInput.addEventListener('input', () => {
      this.query = this.filterInput.value.trim().toLowerCase()
      this.lastListSig = ''
      this.renderList(this.cb.getState())
    })
    searchBox.append(this.filterInput)
    searchWrap.append(searchBox)

    leftRail.append(searchWrap, this.listEl)

    this.buildPasteDrawer()
    this.pasteDrawer.hidden = true

    const rightCol = h('div', 'vs-schemes-main')
    rightCol.append(this.pasteDrawer, this.inspectorEl)

    this.el.append(leftRail, rightCol)
    this.sync(this.cb.getState())
  }

  focus(): void {
    this.filterInput.focus()
  }

  selectScheme(id: string): void {
    this.selectedId = id
    this.editingLightVariant = false
    this.lastListSig = ''
    this.renderedInspectorSig = ''
    this.sync(this.cb.getState())
  }

  private buildPasteDrawer(initialName = '', initialText = ''): void {
    const head = h('div', 'vs-paste-head')
    head.append(h('span', '', t('settings.schemes.pasteHeading')))
    const nameIn = h('input', 'vs-input')
    nameIn.type = 'text'
    nameIn.placeholder = t('settings.schemes.pasteNamePlaceholder')
    nameIn.value = initialName
    nameIn.spellcheck = false

    const area = h('textarea', 'vs-textarea')
    area.rows = 5
    area.spellcheck = false
    area.value = initialText
    area.placeholder = '{ "name": "My Scheme", "background": "#18181c", "foreground": "#e4e4e9", ... }'

    const actions = h('div', 'vs-paste-actions')
    const importBtn = h('button', 'vs-btn vs-btn-primary', t('settings.schemes.importBtn'))
    importBtn.type = 'button'
    importBtn.addEventListener('click', () => {
      const raw = area.value.trim()
      if (!raw) return
      const imported = this.parseRawSchemes(raw, nameIn.value.trim() || t('settings.schemes.importedSchemeName'))
      if (!imported.length) {
        showToast(t('settings.schemes.parseError'), 'error')
        return
      }
      this.saveImportedSchemes(imported)
      area.value = ''
      nameIn.value = ''
      this.pasteDrawer.hidden = true
    })

    const cancelBtn = h('button', 'vs-btn', t('common.cancel'))
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => {
      this.pasteDrawer.hidden = true
    })

    actions.append(nameIn, cancelBtn, importBtn)
    this.pasteDrawer.append(head, area, actions)
  }

  sync(state: SettingsState): void {
    const schemes = allSchemes(state.effective.schemes)
    if (!schemes.some((s) => s.id === this.selectedId)) {
      this.selectedId = schemes[0]?.id ?? 'byndery'
    }
    this.renderList(state)

    const selected = this.getSelectedScheme(state)
    const appliedId = this.getAppliedSchemeId(state)
    const dark = this.effectiveDark(state)
    const inspSig = JSON.stringify([
      selected.id,
      selected.name,
      selected.builtIn,
      selected.palette,
      selected.lightPalette ?? null,
      this.editingLightVariant,
      this.targetProfileId,
      appliedId,
      dark,
      state.profiles.map((p) => `${p.id}:${p.name}`).join(','),
      state.effective.profileDefaults.fontFamily,
      state.effective.profileDefaults.fontSize
    ])

    const focusInside = !!(document.activeElement && this.inspectorEl.contains(document.activeElement))
    if (inspSig !== this.renderedInspectorSig && (!focusInside || this.inspectorScheme?.id !== selected.id)) {
      this.renderedInspectorSig = inspSig
      this.renderInspector(state, selected)
    }
  }

  private renderList(state: SettingsState): void {
    const schemes = allSchemes(state.effective.schemes)
    const dark = this.effectiveDark(state)
    const appliedId = this.getAppliedSchemeId(state)
    const sig =
      `${this.query}|${this.selectedId}|${appliedId}|${dark}|` +
      schemes.map((s) => `${s.id}:${s.name}:${s.appearance}:${s.builtIn ? 1 : 0}:${s.palette.background}`).join('|')
    if (sig === this.lastListSig) return
    this.lastListSig = sig

    this.listEl.replaceChildren()
    const filtered = schemes.filter(
      (s) =>
        !this.query ||
        s.name.toLowerCase().includes(this.query) ||
        s.id.toLowerCase().includes(this.query) ||
        s.appearance.includes(this.query)
    )

    if (!filtered.length) {
      this.listEl.append(h('div', 'sb-empty-msg', t('settings.schemes.empty')))
      return
    }

    const groups: [string, ColorScheme[]][] = [
      [t('settings.schemes.groupCustom'), filtered.filter((s) => !s.builtIn)],
      [t('settings.schemes.groupAdaptive'), filtered.filter((s) => s.builtIn && s.appearance === 'adaptive')],
      [t('settings.schemes.groupDark'), filtered.filter((s) => s.builtIn && s.appearance === 'dark')],
      [t('settings.schemes.groupLight'), filtered.filter((s) => s.builtIn && s.appearance === 'light')]
    ]

    for (const [groupTitle, items] of groups) {
      if (!items.length) continue
      this.listEl.append(h('div', 'vs-schemes-group-head', groupTitle))
      for (const sc of items) {
        const pal = sc.appearance === 'adaptive' && !dark && sc.lightPalette ? sc.lightPalette : sc.palette
        const row = h('button', 'vs-scheme-row')
        row.type = 'button'
        if (sc.id === this.selectedId) row.classList.add('is-selected')
        if (sc.id === appliedId) row.classList.add('is-applied')

        const check = h('span', 'vs-scheme-check', sc.id === appliedId ? '✓' : '')
        const name = h('span', 'vs-scheme-row-name', sc.name)

        const bar = h('span', 'vs-scheme-ansi-mini')
        bar.style.background = pal.background
        for (const k of ANSI_KEYS.slice(0, 8)) {
          const sw = h('span')
          sw.style.background = pal[k]
          bar.append(sw)
        }

        row.append(check, name, bar)
        row.addEventListener('click', () => {
          this.selectedId = sc.id
          this.editingLightVariant = false
          this.lastListSig = ''
          this.renderedInspectorSig = ''
          this.sync(this.cb.getState())
        })
        row.addEventListener('dblclick', () => {
          this.applyScheme(sc.id)
        })
        this.listEl.append(row)
      }
    }
  }

  private renderInspector(state: SettingsState, rawScheme: ColorScheme): void {
    const scheme = cloneScheme(rawScheme)
    this.inspectorScheme = scheme
    const pal: TerminalPalette =
      scheme.appearance === 'adaptive' && this.editingLightVariant && scheme.lightPalette
        ? scheme.lightPalette
        : scheme.palette

    this.inspectorEl.replaceChildren()

    // 1. Inspector Toolbar Header
    const head = h('div', 'vs-schemes-head')
    const leftTitle = h('div', 'vs-schemes-title-row')

    if (scheme.builtIn) {
      leftTitle.append(h('h2', 'vs-schemes-title', scheme.name))
    } else {
      const nameInput = h('input', 'vs-input vs-schemes-name-input')
      nameInput.type = 'text'
      nameInput.value = scheme.name
      nameInput.spellcheck = false
      nameInput.addEventListener('change', () => {
        const nextName = nameInput.value.trim()
        if (!nextName || nextName === scheme.name) {
          nameInput.value = scheme.name
          return
        }
        const updated: ColorScheme = { ...cloneScheme(scheme), name: nextName, builtIn: false }
        this.inspectorScheme = updated
        this.cb.setSetting(['schemes', updated.id], updated, 0)
      })
      leftTitle.append(nameInput)
    }

    const cr = contrastRatio(pal.foreground, pal.background)
    if (cr != null) {
      const lvl = cr >= 7 ? 'AAA' : cr >= 4.5 ? 'AA' : t('settings.schemes.contrastLow')
      leftTitle.append(h('span', `vs-meta-tag ${cr >= 4.5 ? 'ok' : 'warn'}`, `${cr.toFixed(1)}:1 ${lvl}`))
    }

    if (scheme.appearance === 'adaptive' && scheme.lightPalette) {
      const variantSel = h('select', 'vs-select vs-select-xs')
      const optDark = h('option', '', t('settings.schemes.darkVariant'))
      optDark.value = 'dark'
      const optLight = h('option', '', t('settings.schemes.lightVariant'))
      optLight.value = 'light'
      variantSel.append(optDark, optLight)
      variantSel.value = this.editingLightVariant ? 'light' : 'dark'
      variantSel.addEventListener('change', () => {
        this.editingLightVariant = variantSel.value === 'light'
        this.renderedInspectorSig = ''
        this.sync(this.cb.getState())
      })
      leftTitle.append(variantSel)
    }

    const actions = h('div', 'vs-schemes-actions')

    const targetSelect = h('select', 'vs-select vs-select-compact')
    const defOpt = h('option', '', t('settings.schemes.targetDefaults'))
    defOpt.value = ''
    targetSelect.append(defOpt)
    for (const p of state.profiles) {
      const opt = h('option', '', t('settings.schemes.targetProfile', { name: p.name }))
      opt.value = p.id
      targetSelect.append(opt)
    }
    targetSelect.value = this.targetProfileId
    targetSelect.addEventListener('change', () => {
      this.targetProfileId = targetSelect.value
      this.lastListSig = ''
      this.renderedInspectorSig = ''
      this.sync(this.cb.getState())
    })

    const isApplied = this.getAppliedSchemeId(state) === scheme.id
    const applyLabel = isApplied
      ? t('settings.schemes.applied')
      : this.targetProfileId
        ? t('settings.schemes.applyToProfile')
        : t('settings.schemes.applyToDefaults')
    const applyBtn = h('button', `vs-btn ${isApplied ? '' : 'vs-btn-primary'}`, applyLabel)
    applyBtn.type = 'button'
    applyBtn.disabled = isApplied
    applyBtn.addEventListener('click', () => this.applyScheme(scheme.id))

    const dupBtn = h('button', 'vs-btn', t('settings.schemes.duplicate'))
    dupBtn.type = 'button'
    dupBtn.addEventListener('click', () => this.duplicateScheme(scheme))

    const importBtn = h('button', 'vs-btn', t('settings.schemes.importMenu'))
    importBtn.type = 'button'
    importBtn.addEventListener('click', async () => {
      const items: MenuItem[] = [
        { id: 'file', label: t('settings.schemes.importFile'), icon: 'folderOpen' },
        { id: 'paste', label: t('settings.schemes.importPaste'), icon: 'clipboard' }
      ]
      if (api.platform === 'win32') {
        items.unshift({ id: 'wt', label: t('settings.schemes.importWt'), icon: 'terminal' })
      }
      const picked = await api.menu(items, anchorFromElement(importBtn, { align: 'right' }))
      if (picked === 'wt') await this.cb.onImportWindowsTerminal()
      else if (picked === 'file') await this.importFromFile()
      else if (picked === 'paste') {
        this.pasteDrawer.hidden = false
      }
    })

    const exportBtn = h('button', 'vs-btn', t('settings.schemes.exportMenu'))
    exportBtn.type = 'button'
    exportBtn.addEventListener('click', async () => {
      const cur: ColorScheme = { ...scheme, palette: { ...pal } }
      const items: MenuItem[] = [
        { id: 'copy-wt', label: t('settings.schemes.exportCopyWt'), icon: 'copy' },
        { id: 'save-wt', label: t('settings.schemes.exportSaveWt'), icon: 'export' },
        { separator: true },
        { id: 'copy-ghostty', label: t('settings.schemes.exportCopyGhostty'), icon: 'copy' },
        { id: 'copy-iterm', label: t('settings.schemes.exportCopyIterm'), icon: 'copy' }
      ]
      const picked = await api.menu(items, anchorFromElement(exportBtn, { align: 'right' }))
      if (picked === 'copy-wt') {
        api.clipboard.write(JSON.stringify(exportWindowsTerminalScheme(cur), null, 2))
        showToast(t('settings.schemes.copiedWt'), 'success')
      } else if (picked === 'save-wt') {
        const saved = await api.fs.exportFile(
          `${cur.id}.json`,
          JSON.stringify(exportWindowsTerminalScheme(cur), null, 2)
        )
        if (saved) showToast(t('settings.schemes.savedFile', { path: saved }), 'success')
      } else if (picked === 'copy-ghostty') {
        api.clipboard.write(exportGhosttyScheme(cur))
        showToast(t('settings.schemes.copiedGhostty'), 'success')
      } else if (picked === 'copy-iterm') {
        api.clipboard.write(exportItermColors(cur))
        showToast(t('settings.schemes.copiedIterm'), 'success')
      }
    })

    actions.append(targetSelect, applyBtn, dupBtn, importBtn, exportBtn)

    if (!scheme.builtIn) {
      const delBtn = h('button', 'vs-btn vs-btn-danger', t('common.delete'))
      delBtn.type = 'button'
      delBtn.addEventListener('click', async () => {
        const choice = await api.confirm(
          t('settings.schemes.deleteConfirmTitle', { name: scheme.name }),
          t('settings.schemes.deleteConfirmDetail'),
          [t('common.delete'), t('common.cancel')]
        )
        if (choice !== 0) return
        this.cleanupSchemeReferences(scheme.id)
        this.cb.resetSetting(['schemes', scheme.id])
        this.selectedId = 'byndery'
        showToast(t('settings.schemes.deletedToast', { name: scheme.name }), 'info')
      })
      actions.append(delBtn)
    }

    head.append(leftTitle, actions)

    // 2. Realistic Monospace ANSI Terminal Snippet (Zero macOS traffic lights!)
    const termSample = this.buildRealisticTerminalSample(state, pal)

    // 3. 5 Base Colors + 16 ANSI Colors Swatch Grid (20x20px 2px-radius swatches)
    const baseSec = h('div', 'vs-swatch-section')
    baseSec.append(
      h(
        'div',
        'vs-swatch-sec-head',
        scheme.builtIn ? t('settings.schemes.baseColorsBuiltIn') : t('settings.schemes.baseColors')
      )
    )
    const baseGrid = h('div', 'vs-palette-grid vs-palette-grid-core')
    for (const [key, label] of coreLabels()) {
      baseGrid.append(this.buildSwatchCell(scheme, pal, key, label))
    }
    baseSec.append(baseGrid)

    const ansiSec = h('div', 'vs-swatch-section')
    ansiSec.append(h('div', 'vs-swatch-sec-head', t('settings.schemes.ansi16Palette')))
    const ansiGrid = h('div', 'vs-palette-grid vs-palette-grid-ansi')
    for (const [key, label] of ansiLabels()) {
      ansiGrid.append(this.buildSwatchCell(scheme, pal, key, label))
    }
    ansiSec.append(ansiGrid)

    this.inspectorEl.append(head, termSample, baseSec, ansiSec)
  }

  private buildRealisticTerminalSample(state: SettingsState, p: TerminalPalette): HTMLElement {
    const pd = state.effective.profileDefaults
    const box = h('pre', 'vs-term-sample')
    box.style.background = p.background
    box.style.color = p.foreground
    box.style.fontFamily = formatFontStackCss(pd.fontFamily, pd.fallbackFonts) || 'var(--font-mono)'
    box.style.fontSize = `${Math.max(11, Math.min(15, pd.fontSize))}px`
    box.style.lineHeight = String(pd.lineHeight || 1.3)

    const span = (text: string, color: string, bold = false, bg?: string): HTMLSpanElement => {
      const s = h('span', '', text)
      s.style.color = color
      if (bold) s.style.fontWeight = '700'
      if (bg) s.style.background = bg
      return s
    }

    // Line 1: prompt + cargo check / git status
    box.append(
      span('~/projects/byndery', p.blue, true),
      span(' on ', p.brightBlack),
      span('main', p.magenta, true),
      span(' ❯ ', p.green, true),
      span('git status -sb && npm test\n', p.foreground)
    )
    // Line 2: git branch summary
    box.append(
      span('## ', p.brightBlack),
      span('main...origin/main', p.green),
      span(' [ahead 2]\n', p.yellow),
      span(' M ', p.yellow, true),
      span('src/renderer/src/editor/host.ts  ', p.foreground),
      span('+142', p.brightGreen),
      span(' -18\n', p.red)
    )
    // Line 3: test output + selection + cursor
    box.append(
      span('✔ ', p.brightGreen, true),
      span('tabs-and-tree.test.ts ', p.cyan),
      span('(14 passed in 4.2ms)  ', p.brightBlack),
      span(t('settings.schemes.sampleSelectedToken'), p.foreground, false, p.selectionBackground),
      document.createTextNode('\n'),
      span('~/projects/byndery', p.blue, true),
      span(' ❯ ', p.green, true)
    )

    const cursor = h('span', 'vs-term-sample-cursor', ' ')
    cursor.style.background = p.cursor
    cursor.style.color = p.cursorAccent
    box.append(cursor)

    return box
  }

  private buildSwatchCell(
    scheme: ColorScheme,
    pal: TerminalPalette,
    key: keyof TerminalPalette,
    label: string
  ): HTMLElement {
    const cell = h('div', 'vs-palette-cell')
    const curVal = pal[key]

    const swatchLabel = h('label', 'vs-palette-swatch')
    swatchLabel.style.background = curVal
    const nativePicker = h('input', 'vs-color-native-input')
    nativePicker.type = 'color'
    nativePicker.value = toHexForInput(curVal)
    swatchLabel.append(nativePicker)

    const meta = h('div', 'vs-palette-meta')
    meta.append(h('div', 'vs-palette-label', label))
    const hexIn = h('input', 'vs-palette-hex')
    hexIn.type = 'text'
    hexIn.value = curVal
    hexIn.spellcheck = false
    meta.append(hexIn)

    const commit = (nextColor: string): void => {
      const nextPal: TerminalPalette = { ...pal, [key]: nextColor }
      if (scheme.builtIn) {
        const wasApplied = this.getAppliedSchemeId() === scheme.id
        const forked = this.forkSchemeObject(scheme, nextPal)
        this.selectedId = forked.id
        this.cb.setSetting(['schemes', forked.id], forked, 0)
        if (wasApplied) this.applyScheme(forked.id, true)
        showToast(t('settings.schemes.forkedToast', { name: forked.name }), 'info')
        return
      }

      const updated: ColorScheme =
        scheme.appearance === 'adaptive' && this.editingLightVariant
          ? { ...scheme, palette: { ...scheme.palette }, lightPalette: nextPal, builtIn: false }
          : {
              ...scheme,
              appearance:
                key === 'background' && scheme.appearance !== 'adaptive'
                  ? isLightHex(nextColor)
                    ? 'light'
                    : 'dark'
                  : scheme.appearance,
              palette: nextPal,
              lightPalette: scheme.lightPalette ? { ...scheme.lightPalette } : undefined,
              builtIn: false
            }
      this.cb.setSetting(['schemes', updated.id], updated, 0)
    }

    nativePicker.addEventListener('change', () => {
      hexIn.value = nativePicker.value
      swatchLabel.style.background = nativePicker.value
      commit(nativePicker.value)
    })

    hexIn.addEventListener('change', () => {
      const v = hexIn.value.trim()
      const validHex = Boolean(parseHexColor(v))
      const validRgba = key === 'selectionBackground' && RGBA_RE.test(v)
      if (!v || (!validHex && !validRgba)) {
        hexIn.value = curVal
        showToast(t('settings.schemes.invalidHex'), 'warn')
        return
      }
      swatchLabel.style.background = v
      nativePicker.value = toHexForInput(v)
      commit(v)
    })

    cell.append(swatchLabel, meta)
    return cell
  }

  private applyScheme(schemeId: string, silent = false): void {
    const state = this.cb.getState()
    const dark = this.effectiveDark(state)
    const prefix = this.targetProfileId ? ['profiles', this.targetProfileId] : ['profileDefaults']
    const modeKey = dark ? 'darkColorScheme' : 'lightColorScheme'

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
        : t('settings.sourceProfileDefaults')
      const sc = allSchemes(state.effective.schemes).find((s) => s.id === schemeId)
      showToast(t('settings.schemes.appliedToast', { scheme: sc?.name ?? schemeId, target: targetName }), 'success')
    }
  }

  private duplicateScheme(source: ColorScheme): void {
    const forked = this.forkSchemeObject(source)
    this.selectedId = forked.id
    this.cb.setSetting(['schemes', forked.id], forked, 0)
    showToast(t('settings.schemes.duplicatedToast', { source: source.name, copy: forked.name }), 'success')
  }

  private forkSchemeObject(source: ColorScheme, modifiedPalette?: TerminalPalette): ColorScheme {
    const existing = new Set(allSchemes(this.cb.getState().effective.schemes).map((s) => s.id))
    let suffix = 1
    let id = `${source.id}-custom`
    while (existing.has(id)) {
      suffix++
      id = `${source.id}-custom-${suffix}`
    }
    const name =
      suffix === 1
        ? t('settings.schemes.customCopyName', { name: source.name })
        : t('settings.schemes.customCopyNameNumbered', { name: source.name, count: suffix })
    if (source.appearance === 'adaptive' && source.lightPalette) {
      return {
        id,
        name,
        appearance: 'adaptive',
        builtIn: false,
        palette: modifiedPalette && !this.editingLightVariant ? { ...modifiedPalette } : { ...source.palette },
        lightPalette: modifiedPalette && this.editingLightVariant ? { ...modifiedPalette } : { ...source.lightPalette }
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

  private async importFromFile(): Promise<void> {
    const file = await api.workspace.pickFile([
      { name: t('settings.schemes.fileFilterName'), extensions: ['json', 'itermcolors', 'conf', 'txt'] }
    ])
    if (!file) return
    const res = await api.fs.read(file)
    if (res.text == null) {
      showToast(t('settings.schemes.readFileError'), 'error')
      return
    }
    const baseName = file.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || t('settings.schemes.importedSchemeName')
    const imported = this.parseRawSchemes(res.text, baseName)
    if (!imported.length) {
      showToast(t('settings.schemes.noValidInFile'), 'error')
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
        // Continue to other formats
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
      current[id] = { ...s, id, builtIn: false }
      if (!firstId) firstId = id
    }
    this.cb.setSetting(['schemes'], current, 0)
    if (firstId) this.selectedId = firstId
    showToast(
      list.length === 1
        ? t('settings.schemes.importedOne', { name: list[0].name })
        : t('settings.schemes.importedMany', { count: list.length }),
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
    `# ${scheme.name}`,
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
