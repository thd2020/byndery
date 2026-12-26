import type { MenuItem, SystemFont } from '../../../shared/api'
import type { SettingsState } from '../../../shared/settings'
import { api, h, pickFolder } from '../bridge'
import { anchorFromElement } from '../context-menu'
import { svgIcon } from '../icons'
import { showToast } from '../toast'
import { formatFontStackCss } from './preview'

export type SettingPath = string[]

export const VS_ACCENT_PRESETS = [
  '#0078d4', // VS Code Blue
  '#2bb68b', // Teal
  '#4f8fe6', // Steel Sky
  '#8b5cf6', // Violet
  '#d97706', // Amber
  '#e11d48', // Rose
  '#10b981', // Emerald
  '#64748b'  // Slate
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
    keywords?: string[]
    onReset?: () => void
  }
): {
  el: HTMLElement
  bodyEl: HTMLElement
  inputId: string
  syncBase: (st: SettingsState) => void
} {
  const settingId = spec.path.join('.')
  const inputId = `vs-set-${settingId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const el = h('div', 'vs-setting-item')
  el.dataset.settingPath = settingId
  el.dataset.section = spec.sectionId

  // Hover gear button (Reset Setting / Copy Setting ID / Copy Setting as JSON)
  const gearBtn = h('button', 'vs-setting-gear')
  gearBtn.type = 'button'
  gearBtn.title = 'More Actions…'
  gearBtn.setAttribute('aria-label', `Actions for ${spec.category}: ${spec.name}`)
  gearBtn.append(svgIcon('gear', 'ic'))
  gearBtn.addEventListener('click', async (e) => {
    e.stopPropagation()
    const st = ctx.getState()
    const mod = ctx.isModified(st, spec.path)
    const curVal = ctx.getValue(st, spec.path)
    const items: MenuItem[] = [
      { id: 'reset', label: 'Reset Setting', icon: 'reset', enabled: mod },
      { separator: true },
      { id: 'copy-id', label: 'Copy Setting ID', icon: 'copy' },
      { id: 'copy-json', label: 'Copy Setting as JSON', icon: 'json' }
    ]
    const picked = await api.menu(items, anchorFromElement(gearBtn, { align: 'left' }))
    if (picked === 'reset') {
      if (spec.onReset) spec.onReset()
      else ctx.resetValue(spec.path)
    } else if (picked === 'copy-id') {
      api.clipboard.write(settingId)
      showToast(`Copied ${settingId}`, 'info', { durationMs: 1500 })
    } else if (picked === 'copy-json') {
      api.clipboard.write(`"${settingId}": ${JSON.stringify(curVal)}`)
      showToast('Copied setting JSON', 'info', { durationMs: 1500 })
    }
  })

  const headLine = h('div', 'vs-setting-title-row')
  const titleLbl = h('label', 'vs-setting-title')
  titleLbl.htmlFor = inputId
  titleLbl.append(
    h('span', 'vs-setting-cat', `${spec.category}: `),
    h('span', 'vs-setting-name', spec.name)
  )

  const inheritedNote = h('span', 'vs-setting-inherited')
  inheritedNote.hidden = true

  headLine.append(titleLbl, inheritedNote)

  const bodyEl = h('div', 'vs-setting-body')
  el.append(gearBtn, headLine, bodyEl)

  const syncBase = (st: SettingsState): void => {
    const mod = ctx.isModified(st, spec.path)
    el.classList.toggle('is-modified', mod)
    const note = !mod && ctx.getInheritedNote ? ctx.getInheritedNote(st, spec.path) : null
    if (note) {
      inheritedNote.textContent = note
      inheritedNote.hidden = false
    } else {
      inheritedNote.hidden = true
    }
  }

  return { el, bodyEl, inputId, syncBase }
}

/**
 * VS Code Boolean Setting:
 * 16x16px 3px-radius checkbox placed directly to the LEFT of the concise 1-sentence description.
 */
export function createCheckboxSetting(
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
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)

  const checkLine = h('label', 'vs-setting-check-line')
  checkLine.htmlFor = inputId

  const input = h('input', 'vs-checkbox')
  input.type = 'checkbox'
  input.id = inputId
  input.addEventListener('change', () => {
    ctx.setValue(spec.path, input.checked, 0)
  })

  const desc = h('span', 'vs-setting-desc', spec.description)
  checkLine.append(input, desc)
  bodyEl.append(checkLine)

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
      el.classList.toggle('is-disabled', disabled)
      if (document.activeElement !== input) {
        input.checked = Boolean(ctx.getValue(st, spec.path))
      }
      syncBase(st)
    }
  }
}

/**
 * VS Code Select Dropdown Setting:
 * Concise 1-sentence description above a crisp 26px tall, 3px-radius <select>.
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
  }
): SettingItemHandle {
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const select = h('select', 'vs-select vs-setting-select')
  select.id = inputId
  select.addEventListener('change', () => {
    const val = spec.parse ? spec.parse(select.value) : select.value
    ctx.setValue(spec.path, val, 0)
  })
  bodyEl.append(select)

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
 * VS Code Numeric Input Setting:
 * Concise 1-sentence description above a crisp 26px tall, 110px wide numeric input.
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
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const row = h('div', 'vs-setting-control-row')
  const input = h('input', 'vs-input vs-setting-number')
  input.type = 'number'
  input.id = inputId
  input.min = String(spec.min)
  input.max = String(spec.max)
  input.step = String(spec.step ?? 1)

  const commit = (): void => {
    const raw = input.value.trim()
    const n = Number(raw)
    if (!raw || !Number.isFinite(n)) {
      input.value = String(ctx.getValue(ctx.getState(), spec.path) ?? spec.min)
      return
    }
    const clamped = Math.max(spec.min, Math.min(spec.max, n))
    input.value = String(clamped)
    ctx.setValue(spec.path, clamped, 0)
  }

  input.addEventListener('change', commit)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit()
  })

  row.append(input)
  if (spec.unit) row.append(h('span', 'vs-setting-unit', spec.unit))
  bodyEl.append(row)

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
      el.classList.toggle('is-disabled', disabled)
      if (document.activeElement !== input) {
        const val = Number(ctx.getValue(st, spec.path))
        input.value = String(Number.isFinite(val) ? val : spec.min)
      }
      syncBase(st)
    }
  }
}

/**
 * VS Code Text / Path / Font Input Setting:
 * Concise 1-sentence description above a crisp 26px tall, 320px wide text input
 * (with optional Browse Folder/File or installed system font picker).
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
    format?: (v: unknown) => string
    parse?: (s: string) => unknown
    onCommitValue?: (val: unknown) => void
    onReset?: () => void
    keywords?: string[]
  }
): SettingItemHandle {
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, {
    ...spec,
    onReset: spec.onReset
  })
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const row = h('div', 'vs-setting-control-row')
  const input = h('input', 'vs-input vs-setting-text')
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
    const pickFontBtn = h('button', 'vs-btn', 'Choose Font…')
    pickFontBtn.type = 'button'
    pickFontBtn.addEventListener('click', async () => {
      const fonts = await ctx.loadFonts!()
      const filtered = spec.fontPicker === 'mono' ? fonts.filter((f) => f.monospaced) : fonts
      const list = filtered.length ? filtered : fonts
      if (!list.length) {
        showToast('No system fonts detected; type a font family name directly.', 'info')
        return
      }
      const cur = String(ctx.getValue(ctx.getState(), spec.path) ?? '').toLowerCase()
      const items: MenuItem[] = list.slice(0, 60).map((f) => ({
        id: f.family,
        label: f.family,
        checked: cur === f.family.toLowerCase(),
        hint: f.fromPack ? 'Extension' : undefined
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
    const btn = h('button', 'vs-btn', 'Browse…')
    btn.type = 'button'
    btn.addEventListener('click', async () => {
      const dir = await pickFolder()
      if (!dir) return
      input.value = dir
      commit()
    })
    row.append(btn)
  } else if (spec.browseFile) {
    const btn = h('button', 'vs-btn', 'Browse…')
    btn.type = 'button'
    btn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile(spec.browseFile)
      if (!picked) return
      input.value = picked
      commit()
    })
    row.append(btn)
  }

  bodyEl.append(row)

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
 * VS Code Square Color Swatch Setting:
 * 18x18px 3px-radius square swatches + #hex text input + square native color swatch
 * (ZERO conic-gradient rainbow wheels!).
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
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const row = h('div', 'vs-color-row')
  const swatchBtns = new Map<string, HTMLButtonElement>()
  const presets = spec.presets ?? VS_ACCENT_PRESETS

  for (const hex of presets) {
    const sw = h('button', 'vs-color-swatch')
    sw.type = 'button'
    sw.style.background = hex
    sw.title = hex
    sw.setAttribute('aria-label', hex)
    sw.addEventListener('click', () => {
      ctx.setValue(spec.path, hex, 0)
    })
    swatchBtns.set(hex.toLowerCase(), sw)
    row.append(sw)
  }

  const nativeWrap = h('label', 'vs-color-native-box')
  nativeWrap.title = 'Pick custom color'
  const nativeInput = h('input', 'vs-color-native-input')
  nativeInput.type = 'color'
  nativeWrap.append(nativeInput)

  const hexInput = h('input', 'vs-input vs-color-hex-input')
  hexInput.type = 'text'
  hexInput.id = inputId
  hexInput.placeholder = spec.allowEmpty ? 'Default' : '#0078d4'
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
      showToast('Enter a valid hex color such as #0078d4.', 'warn')
    }
  })

  row.append(nativeWrap, hexInput)
  bodyEl.append(row)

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
        btn.classList.toggle('is-active', k === low)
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
 * VS Code String Array Table Setting (for Fallback Fonts & Additional PATH Directories).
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
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const listEl = h('div', 'vs-table-list')
  const addRow = h('div', 'vs-setting-control-row')
  const addInput = h('input', 'vs-input vs-setting-text')
  addInput.type = 'text'
  addInput.id = inputId
  addInput.placeholder = spec.placeholder
  addInput.spellcheck = false

  const addBtn = h('button', 'vs-btn', spec.addLabel ?? 'Add Item')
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
  bodyEl.append(listEl, addRow)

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
            up.title = 'Move Up'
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
          rm.title = 'Remove'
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
 * VS Code Key-Value Table Setting (for Shell Aliases & Environment Variables).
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
  const { el, bodyEl, inputId, syncBase } = createItemBase(ctx, spec)
  if (spec.description) {
    bodyEl.append(h('div', 'vs-setting-desc', spec.description))
  }

  const listEl = h('div', 'vs-table-list')
  const addRow = h('div', 'vs-setting-control-row')
  const keyIn = h('input', 'vs-input vs-kv-key-input')
  keyIn.type = 'text'
  keyIn.id = inputId
  keyIn.placeholder = spec.keyPlaceholder
  keyIn.spellcheck = false

  const valIn = h('input', 'vs-input vs-kv-val-input')
  valIn.type = 'text'
  valIn.placeholder = spec.valuePlaceholder
  valIn.spellcheck = false

  const addBtn = h('button', 'vs-btn', 'Add')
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
  bodyEl.append(listEl, addRow)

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
          rm.title = `Remove ${k}`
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
