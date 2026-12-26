import { isMac } from './bridge'

/**
 * The app's key bindings as data. Supports both single chords ("Mod+Shift+P")
 * and VS Code two-chord sequences ("Mod+K Enter", "Mod+K Shift+Enter",
 * "Mod+K Mod+S", "Mod+K U", "Mod+K Mod+W").
 */

/** Where focus has to be for an action's keys to work. */
export type Scope = 'window' | 'terminal' | 'editor' | 'tree'

export interface Action {
  id: string
  label: string
  category?: string
  /** Default keys; the first one is shown in menus, tooltips and the palette. */
  keys: string[]
  scope: Scope
  run: () => void
  /** Left out of the command palette. */
  hidden?: boolean
}

const CODE_NAMES: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  NumpadAdd: '=',
  NumpadSubtract: '-'
}

const KEY_ALIASES: Record<string, string> = {
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  equal: '=',
  plus: '=',
  '=': '=',
  minus: '-',
  '-': '-',
  backslash: '\\',
  '\\': '\\',
  backquote: '`',
  '`': '`',
  bracketleft: '[',
  '[': '[',
  bracketright: ']',
  ']': ']',
  semicolon: ';',
  ';': ';',
  quote: "'",
  "'": "'",
  comma: ',',
  ',': ',',
  period: '.',
  '.': '.',
  slash: '/',
  '/': '/',
  space: 'Space',
  esc: 'Escape',
  escape: 'Escape',
  return: 'Enter',
  enter: 'Enter',
  del: 'Delete',
  delete: 'Delete',
  backspace: 'Backspace',
  tab: 'Tab',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  home: 'Home',
  end: 'End',
  insert: 'Insert'
}

const MAC_KEY_SYMBOLS: Record<string, string> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Enter: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Escape: 'Esc',
  Tab: '⇥',
  PageUp: '⇞',
  PageDown: '⇟',
  Space: 'Space'
}

const WIN_KEY_LABELS: Record<string, string> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Delete: 'Del',
  Escape: 'Esc',
  PageUp: 'PgUp',
  PageDown: 'PgDn'
}

function keyName(e: KeyboardEvent): string | null {
  const c = e.code
  if (/^Key[A-Z]$/.test(c)) return c.slice(3)
  if (/^Digit\d$/.test(c)) return c.slice(5)
  if (/^Numpad\d$/.test(c)) return c.slice(6)
  if (/^F\d{1,2}$/.test(c)) return c
  if (CODE_NAMES[c]) return CODE_NAMES[c]
  if (['Tab', 'Enter', 'Escape', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown'].includes(c)) {
    return c
  }
  return null
}

/** "Mod+Shift+P" for a key event, or null for a bare modifier. */
export function chordOf(e: KeyboardEvent): string | null {
  if (!isMac && e.metaKey) return null
  const key = keyName(e)
  if (!key) return null
  const parts: string[] = []
  if (isMac ? e.metaKey : e.ctrlKey) parts.push('Mod')
  if (isMac && e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

export const comboFromEvent = chordOf

function canonicalKey(raw: string): string {
  const alias = KEY_ALIASES[raw.toLowerCase()]
  if (alias) return alias
  if (raw.length === 1) return raw.toUpperCase()
  if (/^f\d{1,2}$/i.test(raw)) return raw.toUpperCase()
  return raw[0] ? raw[0].toUpperCase() + raw.slice(1) : ''
}

function normalizeSingleChord(s: string): string {
  const trimmed = s.trim()
  if (!trimmed) return ''
  let parts: string[]
  if (trimmed === '+') {
    parts = ['+']
  } else if (/\+\s*\+$/.test(trimmed)) {
    const prefix = trimmed.replace(/\+\s*\+$/, '')
    parts = [
      ...prefix
        .split('+')
        .map((p) => p.trim())
        .filter(Boolean),
      '+'
    ]
  } else {
    parts = trimmed
      .split('+')
      .map((p) => p.trim())
      .filter(Boolean)
  }
  if (!parts.length) return ''
  const rawKey = parts.pop() ?? ''
  const mods = new Set(parts.map((p) => p.toLowerCase()))
  const out: string[] = []
  if (
    mods.has('mod') ||
    mods.has('cmdorctrl') ||
    mods.has('meta') ||
    (!isMac && (mods.has('ctrl') || mods.has('control'))) ||
    (isMac && (mods.has('cmd') || mods.has('command')))
  ) {
    out.push('Mod')
  }
  if (isMac && (mods.has('ctrl') || mods.has('control'))) out.push('Ctrl')
  if (mods.has('alt') || mods.has('option')) out.push('Alt')
  if (mods.has('shift')) out.push('Shift')
  out.push(canonicalKey(rawKey))
  return out.join('+')
}

/**
 * Normalizes a single chord ("Shift+Alt+=") or a two-chord sequence
 * ("Mod+K Shift+Enter") into canonical form.
 */
export function normalizeChord(s: string): string {
  const trimmed = s.trim()
  if (!trimmed) return ''
  const collapsed = trimmed.replace(/([A-Za-z0-9])\s*\+\s*/g, '$1+')
  const tokens = collapsed.split(/\s+/).filter(Boolean)
  return tokens.map(normalizeSingleChord).filter(Boolean).join(' ')
}

function formatSingleChord(norm: string): string {
  if (!norm) return ''
  const parts = norm.split('+')
  const key = parts.pop() ?? ''
  if (isMac) {
    const mods: string[] = []
    if (parts.includes('Ctrl')) mods.push('⌃')
    if (parts.includes('Alt')) mods.push('⌥')
    if (parts.includes('Shift')) mods.push('⇧')
    if (parts.includes('Mod')) mods.push('⌘')
    return mods.join('') + (MAC_KEY_SYMBOLS[key] ?? key)
  }
  const mods = parts.map((m) => (m === 'Mod' ? 'Ctrl' : m))
  return [...mods, WIN_KEY_LABELS[key] ?? key].join('+')
}

/** OS-aware shortcut label: "⇧⌘P" / "⌘K ⇧↩" on macOS, "Ctrl+Shift+P" / "Ctrl+K Shift+Enter" elsewhere. */
export function formatKey(combo: string): string {
  const norm = normalizeChord(combo)
  if (!norm) return ''
  return norm.split(' ').map(formatSingleChord).join(' ')
}

export const keyLabel = formatKey

/** Native menu accelerator syntax (CmdOrCtrl). */
export function accelOf(chord: string): string {
  return normalizeChord(chord).replace(/\bMod\b/g, 'CmdOrCtrl')
}

export class Keymap {
  private actions = new Map<string, Action>()
  private overrides: Record<string, string[]> = {}
  private index = new Map<string, Action[]>()
  private prefixes = new Set<string>()

  define(list: Action[]): void {
    for (const a of list) this.actions.set(a.id, a)
    this.rebuild()
  }

  setOverrides(keys: Record<string, string[]>): void {
    this.overrides = keys
    this.rebuild()
  }

  keysOf(id: string): string[] {
    return this.overrides[id] ?? this.actions.get(id)?.keys ?? []
  }

  get(id: string): Action | undefined {
    return this.actions.get(id)
  }

  all(): Action[] {
    return [...this.actions.values()]
  }

  private rebuild(): void {
    this.index.clear()
    this.prefixes.clear()
    for (const a of this.actions.values()) {
      for (const k of this.keysOf(a.id)) {
        const c = normalizeChord(k)
        if (!c) continue
        const list = this.index.get(c) ?? []
        list.push(a)
        this.index.set(c, list)
        const spaceIdx = c.indexOf(' ')
        if (spaceIdx > 0) {
          this.prefixes.add(c.slice(0, spaceIdx))
        }
      }
    }
  }

  /** True if `chord` is the first half of at least one registered two-chord sequence. */
  isChordPrefix(chord: string, scope: Scope | null): boolean {
    if (!this.prefixes.has(chord)) return false
    const prefix = `${chord} `
    for (const [key, list] of this.index) {
      if (!key.startsWith(prefix)) continue
      if (list.some((a) => a.scope === scope || a.scope === 'window')) return true
    }
    return false
  }

  /** Matches a normalized chord or two-chord sequence string (`"Mod+K Enter"`) in `scope`. */
  matchSequence(normalizedSeq: string, scope: Scope | null): Action | null {
    const list = this.index.get(normalizedSeq)
    if (!list) return null
    return list.find((a) => a.scope === scope) ?? list.find((a) => a.scope === 'window') ?? null
  }

  /** The single-chord action a key event runs with focus in `scope`, if any. */
  match(e: KeyboardEvent, scope: Scope | null): Action | null {
    const chord = chordOf(e)
    if (!chord) return null
    return this.matchSequence(chord, scope)
  }

  conflicts(id: string): Action[] {
    const a = this.actions.get(id)
    if (!a) return []
    const mine = new Set(this.keysOf(id).map(normalizeChord).filter(Boolean))
    if (!mine.size) return []
    return this.all().filter(
      (b) => b !== a && b.scope === a.scope && this.keysOf(b.id).some((k) => mine.has(normalizeChord(k)))
    )
  }
}

/** Which pane has focus, as a keymap scope. */
export function focusScope(): Scope | null {
  const el = document.activeElement
  if (!el || el === document.body) return null
  if (el.closest('#terminals')) return 'terminal'
  if (el.closest('#editor')) return 'editor'
  if (el.closest('#tree, #sidebar-files-pane')) return 'tree'
  return null
}
