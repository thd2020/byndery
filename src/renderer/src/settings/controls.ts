import type { MenuItem, SystemFont } from '../../../shared/api'
import { t } from '../../../shared/i18n/index.ts'
import type { SettingsState } from '../../../shared/settings'
import { api, h, pickFolder } from '../bridge'
import { anchorFromElement } from '../context-menu'
import { svgIcon } from '../icons'
import { showToast } from '../toast'
import { formatFontStackCss } from './preview'

export type SettingPath = string[]

export const VS_ACCENT_PRESETS = [
  '#0f6cbd', // Fluent Azure (Default)
  '#1d64d8', // Sapphire Slate
  '#0e7c86', // Mineral Teal
  '#15805d', // Emerald Pine
  '#7c4ddb', // Amethyst Slate
  '#b86b14', // Warm Bronze
  '#c23b50', // Carmine Rose
  '#4f5d73'  // Architectural Graphite
]

export interface SettingRowContext {
  getState: () => SettingsState
  getValue: (st: SettingsState, path: SettingPath) => unknown
  isModified: (st: SettingsState, path: SettingPath) => boolean
  getInheritedNote?: (st: SettingsState, path: SettingPath) => string | null
  setValue: (path: SettingPath, value: unknown, debounceMs?: number) => void
  resetValue: (path: SettingPath) => void
  loadFonts?: () => Promise<SystemFont[]>
}

export interface SettingItemHandle {
  el: HTMLElement
  id: string
  sectionId: string
  category: string
  name: string
  description: string
  path: SettingPath
  keywords: string[]
  virtual?: boolean
  sync: (st: SettingsState) => void
}

export interface SettingGroupHandle {
  el: HTMLElement
  labelEl: HTMLElement | null
  bandEl: HTMLElement
  items: SettingItemHandle[]
}

/**
 * Groups 2–6 logically related setting rows inside one calm hairline-bordered
 * elevated surface band (`.by-setting-group`).
 */
export function createSettingGroup(
  label?: string,
  items: SettingItemHandle[] = []
): SettingGroupHandle {
  const el = h('div', 'by-group-wrap')
  let labelEl: HTMLElement | null = null
  if (label) {
    labelEl = h('div', 'by-group-label', label)
    el.append(labelEl)
  }
  const bandEl = h('div', 'by-setting-group')
  for (const item of items) {
    bandEl.append(item.el)
  }
  el.append(bandEl)
  return { el, labelEl, bandEl, items }
}

/**
 * Refreshes `.is-last-visible` across visible rows inside a `.by-setting-group`
 * so filtered bands never show a dangling hairline divider at the bottom.
 */
export function syncGroupDividers(bandEl: HTMLElement): number {
  let visible = 0
  let lastVisible: HTMLElement | null = null
  for (const child of bandEl.children) {
    const node = child as HTMLElement
    node.classList.remove('is-last-visible')
    if (!node.hidden) {
      visible++
      lastVisible = node
    }
  }
  if (lastVisible) lastVisible.classList.add('is-last-visible')
  return visible
}

function expandHex(v: string): string | null {
  const trimmed = v.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed)
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`
  return null
}

function createItemBase(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    layout?: 'split' | 'stacked'
    keywords?: string[]
    onReset?: () => void
  }
): {
  el: HTMLElement
  infoEl: HTMLElement
  controlSlotEl: HTMLElement
  stackedBodyEl: HTMLElement
  inputId: string
  syncBase: (st: SettingsState) => void
} {
  const settingId = spec.path.join('.')
  const inputId = `vs-set-${spec.sectionId}-${settingId}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  const stacked = spec.layout === 'stacked'
  const el = h('div', `vs-setting-item by-setting-row${stacked ? ' is-stacked' : ' is-split'}`)
  el.dataset.settingPath = settingId
  el.dataset.section = spec.sectionId

  // Left: label + inherited pill + description
  const infoEl = h('div', 'by-setting-info')

  const headLine = h('div', 'vs-setting-title-row')
  const titleLbl = h('label', 'vs-setting-title')
  titleLbl.htmlFor = inputId
  titleLbl.append(
    h('span', 'vs-setting-cat', `${spec.category} › `),
    h('span', 'vs-setting-name', spec.name)
  )

  const inheritedNote = h('span', 'vs-setting-inherited')
  inheritedNote.hidden = true

  headLine.append(titleLbl, inheritedNote)
  infoEl.append(headLine)

  if (spec.description) {
    infoEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  // Inline 1-click Reset button (visible whenever modified)
  const resetBtn = h('button', 'by-setting-reset')
  resetBtn.type = 'button'
  resetBtn.hidden = true
  resetBtn.title = t('settings.resetToDefault')
  resetBtn.setAttribute('aria-label', t('settings.resetSettingAria', { name: spec.name }))
  resetBtn.append(svgIcon('reset', 'ic'))
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (spec.onReset) spec.onReset()
    else ctx.resetValue(spec.path)
  })

  // Quiet hover overflow menu (Copy Setting ID / Copy JSON / Reset)
  const moreBtn = h('button', 'by-setting-more')
  moreBtn.type = 'button'
  moreBtn.title = t('settings.moreActions')
  moreBtn.setAttribute('aria-label', t('settings.actionsForAria', { category: spec.category, name: spec.name }))
  moreBtn.append(svgIcon('more', 'ic'))
  moreBtn.addEventListener('click', async (e) => {
    e.stopPropagation()
    const st = ctx.getState()
    const mod = ctx.isModified(st, spec.path)
    const curVal = ctx.getValue(st, spec.path)
    const items: MenuItem[] = [
      { id: 'reset', label: t('settings.resetSetting'), icon: 'reset', enabled: mod },
      { separator: true },
      { id: 'copy-id', label: t('settings.copySettingId'), icon: 'copy' },
      { id: 'copy-json', label: t('settings.copySettingJson'), icon: 'json' }
    ]
    const picked = await api.menu(items, anchorFromElement(moreBtn, { align: 'right' }))
    if (picked === 'reset') {
      if (spec.onReset) spec.onReset()
      else ctx.resetValue(spec.path)
    } else if (picked === 'copy-id') {
      api.clipboard.write(settingId)
      showToast(t('settings.copiedSettingId', { id: settingId }), 'info', { durationMs: 1500 })
    } else if (picked === 'copy-json') {
      api.clipboard.write(`"${settingId}": ${JSON.stringify(curVal)}`)
      showToast(t('settings.copiedSettingJson'), 'info', { durationMs: 1500 })
    }
  })

  const controlSlotEl = h('div', 'by-setting-ctrl')
  const rightCol = h('div', 'by-setting-actions-col')
  rightCol.append(resetBtn, controlSlotEl, moreBtn)

  const stackedBodyEl = h('div', 'by-setting-stacked-body')

  if (stacked) {
    const topRow = h('div', 'by-setting-stacked-head')
    topRow.append(infoEl, rightCol)
    el.append(topRow, stackedBodyEl)
  } else {
    el.append(infoEl, rightCol)
  }

  const syncBase = (st: SettingsState): void => {
    const mod = ctx.isModified(st, spec.path)
    el.classList.toggle('is-modified', mod)
    resetBtn.hidden = !mod
    const note = !mod && ctx.getInheritedNote ? ctx.getInheritedNote(st, spec.path) : null
    if (note) {
      inheritedNote.textContent = note
      inheritedNote.hidden = false
    } else {
      inheritedNote.hidden = true
    }
  }

  return { el, infoEl, controlSlotEl, stackedBodyEl, inputId, syncBase }
}

/**
 * Tactile 34×19px Toggle Switch Setting (horizontal split row).
 */
export function createToggleSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    keywords?: string[]
    disabledWhen?: (st: SettingsState) => boolean
  }
): SettingItemHandle {
  const { el, controlSlotEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'split' })

  const toggleBtn = h('button', 'by-toggle')
  toggleBtn.type = 'button'
  toggleBtn.id = inputId
  toggleBtn.setAttribute('role', 'switch')
  toggleBtn.setAttribute('aria-checked', 'false')
  toggleBtn.setAttribute('aria-label', spec.name)
  toggleBtn.append(h('span', 'by-toggle-thumb'))

  toggleBtn.addEventListener('click', () => {
    if (toggleBtn.disabled) return
    const next = toggleBtn.getAttribute('aria-checked') !== 'true'
    toggleBtn.setAttribute('aria-checked', String(next))
    toggleBtn.classList.toggle('is-on', next)
    ctx.setValue(spec.path, next, 0)
  })

  controlSlotEl.append(toggleBtn)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const disabled = spec.disabledWhen ? spec.disabledWhen(st) : false
      toggleBtn.disabled = disabled
      el.classList.toggle('is-disabled', disabled)
      const checked = Boolean(ctx.getValue(st, spec.path))
      toggleBtn.setAttribute('aria-checked', String(checked))
      toggleBtn.classList.toggle('is-on', checked)
      syncBase(st)
    }
  }
}

/** Alias preserving backward compatibility with existing callers. */
export const createCheckboxSetting = createToggleSetting

export interface SegmentedOption {
  value: string | number
  label: string
  prefix?: string
  title?: string
  fontFamily?: string
}

/**
 * Precision Segmented Control Setting:
 * Recessed 28px track with raised active segment for 2–4 option enums.
 */
export function createSegmentedSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    options: SegmentedOption[]
    parse?: (raw: string) => unknown
    keywords?: string[]
    disabledWhen?: (st: SettingsState) => boolean
  }
): SettingItemHandle {
  const { el, controlSlotEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'split' })

  const group = h('div', 'by-segmented')
  group.id = inputId
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', spec.name)

  const btns = new Map<string, HTMLButtonElement>()
  for (const opt of spec.options) {
    const btn = h('button', 'by-seg-btn')
    btn.type = 'button'
    btn.setAttribute('role', 'radio')
    btn.setAttribute('aria-checked', 'false')
    if (opt.title) btn.title = opt.title
    if (opt.prefix) {
      btn.append(h('span', 'by-seg-prefix', opt.prefix))
    }
    const lbl = h('span', 'by-seg-label', opt.label)
    if (opt.fontFamily) lbl.style.fontFamily = opt.fontFamily
    btn.append(lbl)

    const strVal = String(opt.value)
    btn.addEventListener('click', () => {
      if (btn.disabled) return
      const parsed = spec.parse ? spec.parse(strVal) : opt.value
      ctx.setValue(spec.path, parsed, 0)
    })
    btns.set(strVal, btn)
    group.append(btn)
  }

  controlSlotEl.append(group)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const disabled = spec.disabledWhen ? spec.disabledWhen(st) : false
      el.classList.toggle('is-disabled', disabled)
      const cur = String(ctx.getValue(st, spec.path) ?? '')
      for (const [val, btn] of btns) {
        const active = val === cur
        btn.disabled = disabled
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-checked', String(active))
      }
      syncBase(st)
    }
  }
}

/**
 * Inline Range Slider + Tabular Readout Setting (horizontal split row).
 */
export function createRangeSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    min: number
    max: number
    step: number
    formatValue?: (n: number) => string
    keywords?: string[]
    disabledWhen?: (st: SettingsState) => boolean
  }
): SettingItemHandle {
  const { el, controlSlotEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'split' })

  const wrap = h('div', 'by-range-wrap')
  const slider = h('input', 'by-range')
  slider.type = 'range'
  slider.id = inputId
  slider.min = String(spec.min)
  slider.max = String(spec.max)
  slider.step = String(spec.step)

  const readout = h('span', 'by-range-readout')

  const fmt = (n: number): string =>
    spec.formatValue ? spec.formatValue(n) : Number.isInteger(spec.step) ? String(Math.round(n)) : n.toFixed(2)

  const paintTrack = (val: number): void => {
    const span = Math.max(1e-9, spec.max - spec.min)
    const pct = Math.max(0, Math.min(100, ((val - spec.min) / span) * 100))
    slider.style.setProperty('--range-pct', `${pct.toFixed(2)}%`)
    readout.textContent = fmt(val)
  }

  let dragging = false
  slider.addEventListener('pointerdown', () => {
    dragging = true
  })
  const endDrag = (): void => {
    dragging = false
  }
  slider.addEventListener('pointerup', endDrag)
  slider.addEventListener('pointercancel', endDrag)

  slider.addEventListener('input', () => {
    const n = Number(slider.value)
    if (!Number.isFinite(n)) return
    const clamped = Math.max(spec.min, Math.min(spec.max, n))
    paintTrack(clamped)
    ctx.setValue(spec.path, clamped, 90)
  })
  slider.addEventListener('change', () => {
    dragging = false
    const n = Number(slider.value)
    if (!Number.isFinite(n)) return
    const clamped = Math.max(spec.min, Math.min(spec.max, n))
    paintTrack(clamped)
    ctx.setValue(spec.path, clamped, 0)
  })

  wrap.append(slider, readout)
  controlSlotEl.append(wrap)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const disabled = spec.disabledWhen ? spec.disabledWhen(st) : false
      slider.disabled = disabled
      el.classList.toggle('is-disabled', disabled)
      if (!dragging && document.activeElement !== slider) {
        const raw = Number(ctx.getValue(st, spec.path))
        const val = Number.isFinite(raw) ? Math.max(spec.min, Math.min(spec.max, raw)) : spec.min
        slider.value = String(val)
        paintTrack(val)
      }
      syncBase(st)
    }
  }
}

/**
 * Crisp Dropdown Select Setting (horizontal split row).
 */
export function createSelectSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    options: [string | number, string][] | ((st: SettingsState) => [string | number, string][])
    parse?: (raw: string) => unknown
    keywords?: string[]
    disabledWhen?: (st: SettingsState) => boolean
  }
): SettingItemHandle {
  const { el, controlSlotEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'split' })

  const select = h('select', 'vs-select by-setting-select')
  select.id = inputId
  select.addEventListener('change', () => {
    const val = spec.parse ? spec.parse(select.value) : select.value
    ctx.setValue(spec.path, val, 0)
  })
  controlSlotEl.append(select)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const disabled = spec.disabledWhen ? spec.disabledWhen(st) : false
      select.disabled = disabled
      el.classList.toggle('is-disabled', disabled)
      const opts = typeof spec.options === 'function' ? spec.options(st) : spec.options
      const sig = opts.map(([v, l]) => `${v}:${l}`).join('|')
      if (select.dataset.sig !== sig) {
        select.dataset.sig = sig
        select.replaceChildren()
        for (const [v, l] of opts) {
          const opt = h('option', '', l)
          opt.value = String(v)
          select.append(opt)
        }
      }
      if (document.activeElement !== select) {
        select.value = String(ctx.getValue(st, spec.path) ?? '')
      }
      syncBase(st)
    }
  }
}

/**
 * Compact 28px Stepper + Inline Unit Number Setting (horizontal split row).
 */
export function createNumberSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    min: number
    max: number
    step?: number
    unit?: string
    keywords?: string[]
    disabledWhen?: (st: SettingsState) => boolean
  }
): SettingItemHandle {
  const { el, controlSlotEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'split' })
  const step = spec.step ?? 1
  const decimals = String(step).includes('.') ? String(step).split('.')[1].length : 0

  const stepper = h('div', 'by-stepper')

  const decBtn = h('button', 'by-stepper-btn', '−')
  decBtn.type = 'button'
  decBtn.tabIndex = -1
  decBtn.title = t('settings.decreaseBy', { step })

  const input = h('input', 'by-stepper-input')
  input.type = 'number'
  input.id = inputId
  input.min = String(spec.min)
  input.max = String(spec.max)
  input.step = String(step)

  const incBtn = h('button', 'by-stepper-btn', '+')
  incBtn.type = 'button'
  incBtn.tabIndex = -1
  incBtn.title = t('settings.increaseBy', { step })

  const roundStep = (n: number): number => {
    const clamped = Math.max(spec.min, Math.min(spec.max, n))
    return decimals > 0 ? Number(clamped.toFixed(decimals)) : Math.round(clamped)
  }

  const commitValue = (n: number): void => {
    const next = roundStep(n)
    input.value = String(next)
    ctx.setValue(spec.path, next, 0)
  }

  const commitInput = (): void => {
    const raw = input.value.trim()
    const n = Number(raw)
    if (!raw || !Number.isFinite(n)) {
      input.value = String(ctx.getValue(ctx.getState(), spec.path) ?? spec.min)
      return
    }
    commitValue(n)
  }

  decBtn.addEventListener('click', () => {
    if (input.disabled) return
    const cur = Number(input.value)
    commitValue((Number.isFinite(cur) ? cur : spec.min) - step)
  })
  incBtn.addEventListener('click', () => {
    if (input.disabled) return
    const cur = Number(input.value)
    commitValue((Number.isFinite(cur) ? cur : spec.min) + step)
  })

  input.addEventListener('change', commitInput)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitInput()
  })

  stepper.append(decBtn, input)
  if (spec.unit) stepper.append(h('span', 'by-stepper-unit', spec.unit))
  stepper.append(incBtn)
  controlSlotEl.append(stepper)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const disabled = spec.disabledWhen ? spec.disabledWhen(st) : false
      input.disabled = disabled
      decBtn.disabled = disabled
      incBtn.disabled = disabled
      el.classList.toggle('is-disabled', disabled)
      if (document.activeElement !== input) {
        const val = Number(ctx.getValue(st, spec.path))
        const resolved = Number.isFinite(val) ? val : spec.min
        input.value = String(resolved)
        decBtn.disabled = disabled || resolved <= spec.min
        incBtn.disabled = disabled || resolved >= spec.max
      }
      syncBase(st)
    }
  }
}

/**
 * Text / Path / Font Input Setting.
 * Uses horizontal split for compact single inputs, or stacked geometry for
 * font pickers, file/folder browsers, and wide command templates.
 */
export function createTextSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    placeholder?: string
    browseFolder?: boolean
    browseFile?: { name: string; extensions: string[] }[]
    fontPicker?: 'mono' | 'any'
    stacked?: boolean
    format?: (v: unknown) => string
    parse?: (s: string) => unknown
    onCommitValue?: (val: unknown) => void
    onReset?: () => void
    keywords?: string[]
  }
): SettingItemHandle {
  const isStacked = Boolean(spec.stacked || spec.fontPicker || spec.browseFolder || spec.browseFile)
  const { el, controlSlotEl, stackedBodyEl, inputId, syncBase } = createItemBase(ctx, {
    ...spec,
    layout: isStacked ? 'stacked' : 'split',
    onReset: spec.onReset
  })

  const row = h('div', `vs-setting-control-row${isStacked ? ' is-wide' : ''}`)
  const input = h('input', `vs-input ${isStacked ? 'by-setting-text-wide' : 'by-setting-text-inline'}`)
  input.type = 'text'
  input.id = inputId
  input.spellcheck = false
  if (spec.placeholder) input.placeholder = spec.placeholder

  const commit = (): void => {
    const val = spec.parse ? spec.parse(input.value) : input.value.trim()
    if (spec.onCommitValue) spec.onCommitValue(val)
    else ctx.setValue(spec.path, val, 0)
  }

  input.addEventListener('change', commit)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit()
  })
  row.append(input)

  if (spec.fontPicker && ctx.loadFonts) {
    const pickFontBtn = h('button', 'vs-btn', t('settings.chooseFont'))
    pickFontBtn.type = 'button'
    pickFontBtn.addEventListener('click', async () => {
      const fonts = await ctx.loadFonts!()
      const filtered = spec.fontPicker === 'mono' ? fonts.filter((f) => f.monospaced) : fonts
      const list = filtered.length ? filtered : fonts
      if (!list.length) {
        showToast(t('settings.noSystemFonts'), 'info')
        return
      }
      const cur = String(ctx.getValue(ctx.getState(), spec.path) ?? '').toLowerCase()
      const items: MenuItem[] = list.slice(0, 60).map((f) => ({
        id: f.family,
        label: f.family,
        checked: cur === f.family.toLowerCase(),
        hint: f.fromPack ? t('settings.fontFromExtension') : undefined
      }))
      const picked = await api.menu(items, anchorFromElement(pickFontBtn, { align: 'left' }))
      if (!picked) return
      input.value = picked
      if (spec.onCommitValue) spec.onCommitValue(picked)
      else ctx.setValue(spec.path, picked, 0)
    })
    row.append(pickFontBtn)
  }

  if (spec.browseFolder) {
    const btn = h('button', 'vs-btn', t('settings.browse'))
    btn.type = 'button'
    btn.addEventListener('click', async () => {
      const dir = await pickFolder()
      if (!dir) return
      input.value = dir
      commit()
    })
    row.append(btn)
  } else if (spec.browseFile) {
    const btn = h('button', 'vs-btn', t('settings.browse'))
    btn.type = 'button'
    btn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile(spec.browseFile)
      if (!picked) return
      input.value = picked
      commit()
    })
    row.append(btn)
  }

  if (isStacked) stackedBodyEl.append(row)
  else controlSlotEl.append(row)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      if (document.activeElement !== input) {
        const raw = ctx.getValue(st, spec.path)
        const str = spec.format ? spec.format(raw) : String(raw ?? '')
        input.value = str
        if (spec.fontPicker && str) {
          input.style.fontFamily = formatFontStackCss(str, [
            spec.fontPicker === 'mono' ? 'var(--font-mono)' : 'var(--font-ui)'
          ])
        } else {
          input.style.fontFamily = ''
        }
      }
      syncBase(st)
    }
  }
}

/**
 * Upgraded 22×22px Rounded Swatch Color Picker Setting (stacked row)
 * with crisp centered checkmark on active swatch + compact #hex input.
 */
export function createColorSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    presets?: string[]
    allowEmpty?: boolean
    keywords?: string[]
  }
): SettingItemHandle {
  const { el, stackedBodyEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'stacked' })

  const row = h('div', 'vs-color-row')
  const swatchBtns = new Map<string, HTMLButtonElement>()
  const presets = spec.presets ?? VS_ACCENT_PRESETS

  for (const hex of presets) {
    const sw = h('button', 'vs-color-swatch')
    sw.type = 'button'
    sw.style.background = hex
    sw.title = hex
    sw.setAttribute('aria-label', hex)
    sw.setAttribute('aria-pressed', 'false')
    sw.append(svgIcon('check', 'by-swatch-check'))
    sw.addEventListener('click', () => {
      ctx.setValue(spec.path, hex, 0)
    })
    swatchBtns.set(hex.toLowerCase(), sw)
    row.append(sw)
  }

  const nativeWrap = h('label', 'vs-color-native-box')
  nativeWrap.title = t('settings.pickCustomColor')
  const nativeInput = h('input', 'vs-color-native-input')
  nativeInput.type = 'color'
  nativeWrap.append(nativeInput)

  const hexInput = h('input', 'vs-input vs-color-hex-input')
  hexInput.type = 'text'
  hexInput.id = inputId
  hexInput.placeholder = spec.allowEmpty ? t('settings.defaultPlaceholder') : '#0e7c86'
  hexInput.spellcheck = false

  nativeInput.addEventListener('input', () => {
    hexInput.value = nativeInput.value
    nativeWrap.style.background = nativeInput.value
    ctx.setValue(spec.path, nativeInput.value, 100)
  })
  nativeInput.addEventListener('change', () => {
    ctx.setValue(spec.path, nativeInput.value, 0)
  })

  hexInput.addEventListener('change', () => {
    const v = hexInput.value.trim()
    if (!v && spec.allowEmpty) {
      ctx.setValue(spec.path, '', 0)
      return
    }
    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) {
      ctx.setValue(spec.path, v, 0)
    } else {
      hexInput.value = String(ctx.getValue(ctx.getState(), spec.path) ?? '')
      showToast(t('settings.invalidHexColor'), 'warn')
    }
  })

  row.append(h('span', 'by-color-sep'), nativeWrap, hexInput)
  stackedBodyEl.append(row)

  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const val = String(ctx.getValue(st, spec.path) ?? '')
      const low = val.toLowerCase()
      for (const [k, btn] of swatchBtns) {
        const active = k === low
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-pressed', String(active))
      }
      const exp = expandHex(val)
      if (exp) {
        nativeInput.value = exp
        nativeWrap.style.background = exp
      } else {
        nativeWrap.style.background = 'var(--bg-subtle)'
      }
      if (document.activeElement !== hexInput) {
        hexInput.value = val
      }
      syncBase(st)
    }
  }
}

/**
 * String Array Table Setting (Fallback Fonts & Additional PATH Directories).
 */
export function createStringListSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    placeholder: string
    addLabel?: string
    keywords?: string[]
  }
): SettingItemHandle {
  const { el, stackedBodyEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'stacked' })

  const listEl = h('div', 'vs-table-list')
  const addRow = h('div', 'vs-setting-control-row is-wide')
  const addInput = h('input', 'vs-input by-setting-text-wide')
  addInput.type = 'text'
  addInput.id = inputId
  addInput.placeholder = spec.placeholder
  addInput.spellcheck = false

  const addBtn = h('button', 'vs-btn', spec.addLabel ?? t('settings.addItem'))
  addBtn.type = 'button'

  const commitAdd = (): void => {
    const val = addInput.value.trim()
    if (!val) return
    const cur = ((ctx.getValue(ctx.getState(), spec.path) as string[]) ?? []).slice()
    if (!cur.includes(val)) {
      cur.push(val)
      ctx.setValue(spec.path, cur, 0)
    }
    addInput.value = ''
  }

  addBtn.addEventListener('click', commitAdd)
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitAdd()
  })

  addRow.append(addInput, addBtn)
  stackedBodyEl.append(listEl, addRow)

  let lastSig = '\u0000'
  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const items = ((ctx.getValue(st, spec.path) as string[]) ?? []).filter(Boolean)
      const sig = items.join('\u0001')
      if (sig !== lastSig) {
        lastSig = sig
        listEl.replaceChildren()
        items.forEach((item, idx) => {
          const row = h('div', 'vs-table-row')
          row.append(h('code', 'vs-table-val', item))
          const actions = h('div', 'vs-table-actions')
          if (idx > 0) {
            const up = h('button', 'icon-btn')
            up.type = 'button'
            up.title = t('settings.moveUp')
            up.append(svgIcon('arrowUp', 'ic'))
            up.addEventListener('click', () => {
              const next = [...items]
              ;[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]]
              ctx.setValue(spec.path, next, 0)
            })
            actions.append(up)
          }
          const rm = h('button', 'icon-btn')
          rm.type = 'button'
          rm.title = t('common.remove')
          rm.append(svgIcon('close', 'ic'))
          rm.addEventListener('click', () => {
            ctx.setValue(
              spec.path,
              items.filter((_, i) => i !== idx),
              0
            )
          })
          actions.append(rm)
          row.append(actions)
          listEl.append(row)
        })
      }
      syncBase(st)
    }
  }
}

/**
 * Key-Value Table Setting (Shell Aliases & Environment Variables).
 */
export function createKeyValueSetting(
  ctx: SettingRowContext,
  spec: {
    sectionId: string
    path: SettingPath
    category: string
    name: string
    description: string
    keyPlaceholder: string
    valuePlaceholder: string
    validateKey: (k: string) => boolean
    keyError: string
    keywords?: string[]
  }
): SettingItemHandle {
  const { el, stackedBodyEl, inputId, syncBase } = createItemBase(ctx, { ...spec, layout: 'stacked' })

  const listEl = h('div', 'vs-table-list')
  const addRow = h('div', 'vs-setting-control-row is-wide')
  const keyIn = h('input', 'vs-input vs-kv-key-input')
  keyIn.type = 'text'
  keyIn.id = inputId
  keyIn.placeholder = spec.keyPlaceholder
  keyIn.spellcheck = false

  const valIn = h('input', 'vs-input vs-kv-val-input')
  valIn.type = 'text'
  valIn.placeholder = spec.valuePlaceholder
  valIn.spellcheck = false

  const addBtn = h('button', 'vs-btn', t('settings.add'))
  addBtn.type = 'button'

  const commitAdd = (): void => {
    const k = keyIn.value.trim()
    if (!spec.validateKey(k)) {
      showToast(spec.keyError, 'warn')
      keyIn.focus()
      return
    }
    const cur = { ...((ctx.getValue(ctx.getState(), spec.path) as Record<string, string> | undefined) ?? {}) }
    cur[k] = valIn.value
    keyIn.value = ''
    valIn.value = ''
    ctx.setValue(spec.path, cur, 0)
  }

  addBtn.addEventListener('click', commitAdd)
  valIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitAdd()
  })

  addRow.append(keyIn, valIn, addBtn)
  stackedBodyEl.append(listEl, addRow)

  let lastSig = '\u0000'
  return {
    el,
    id: spec.path.join('.'),
    sectionId: spec.sectionId,
    category: spec.category,
    name: spec.name,
    description: spec.description,
    path: spec.path,
    keywords: spec.keywords ?? [],
    sync: (st) => {
      const obj = (ctx.getValue(st, spec.path) as Record<string, string> | undefined) ?? {}
      const entries = Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))
      const sig = entries.map(([k, v]) => `${k}=${v}`).join('\u0001')
      if (sig !== lastSig) {
        lastSig = sig
        listEl.replaceChildren()
        for (const [k, v] of entries) {
          const row = h('div', 'vs-table-row')
          row.append(h('code', 'vs-table-key', k))
          const editIn = h('input', 'vs-input vs-table-inline-input')
          editIn.type = 'text'
          editIn.value = v
          editIn.spellcheck = false
          editIn.addEventListener('change', () => {
            const next = { ...((ctx.getValue(ctx.getState(), spec.path) as Record<string, string>) ?? {}), [k]: editIn.value }
            ctx.setValue(spec.path, next, 0)
          })
          const rm = h('button', 'icon-btn')
          rm.type = 'button'
          rm.title = t('settings.removeKey', { key: k })
          rm.append(svgIcon('close', 'ic'))
          rm.addEventListener('click', () => {
            const next = { ...((ctx.getValue(ctx.getState(), spec.path) as Record<string, string>) ?? {}) }
            delete next[k]
            ctx.setValue(spec.path, next, 0)
          })
          row.append(editIn, rm)
          listEl.append(row)
        }
      }
      syncBase(st)
    }
  }
}
