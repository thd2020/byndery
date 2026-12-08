import { isMac } from './bridge'

/**
 * The app's key bindings as data. Every action has default keys and a
 * scope; Settings can replace the keys of any action. A key goes to the most
 * specific scope that binds it: the focused pane first, then the window.
 *
 * Keys use portable accelerator notation with Mod for Ctrl on Windows/Linux
 * and Cmd on macOS: "Mod+Shift+P", "Alt+Shift+Equal", "Alt+ArrowLeft", "F1".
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

/** The key of an event, from its physical position, so Shift and keyboard layouts do not change it. */
function keyName(e: KeyboardEvent): string | null {
  const c = e.code
  if (/^Key[A-Z]$/.test(c)) return c.slice(3)
  if (/^Digit\d$/.test(c)) return c.slice(5)
  if (/^Numpad\d$/.test(c)) return c.slice(6)
  if (/^F\d{1,2}$/.test(c)) return c
  if (CODE_NAMES[c]) return CODE_NAMES[c]
  if (['Tab', 'Enter', 'Escape', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown'].includes(c)) return c
  return null
}

/** "Mod+Shift+P" for a key event, or null for a bare modifier. */
export function chordOf(e: KeyboardEvent): string | null {
  // Ignore Windows/Super key combinations on non-macOS so OS shortcuts never collide.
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

/** Alias used by Settings shortcut recorder. */
export const comboFromEvent = chordOf

function canonicalKey(raw: string): string {
  const alias = KEY_ALIASES[raw.toLowerCase()]
  if (alias) return alias
  if (raw.length === 1) return raw.toUpperCase()
  if (/^f\d{1,2}$/i.test(raw)) return raw.toUpperCase()
  return raw[0] ? raw[0].toUpperCase() + raw.slice(1) : ''
}

/** Puts modifiers and key aliases in one canonical order so "Alt+Shift+Equal" and "Shift+Alt+=" compare equal. */
export function normalizeChord(s: string): string {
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

/** OS-aware shortcut label: "⇧⌘P" / "⌥←" on macOS, "Ctrl+Shift+P" / "Alt+←" elsewhere. */
export function formatKey(combo: string): string {
  const norm = normalizeChord(combo)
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

/** Backwards-compatible alias for `formatKey`. */
export const keyLabel = formatKey

/** Native menu accelerator syntax (CmdOrCtrl). */
export function accelOf(chord: string): string {
  return normalizeChord(chord).replace(/\bMod\b/g, 'CmdOrCtrl')
}

export class Keymap {
  private actions = new Map<string, Action>()
  private overrides: Record<string, string[]> = {}
  private index = new Map<string, Action[]>()

  define(list: Action[]): void {
    for (const a of list) this.actions.set(a.id, a)
    this.rebuild()
  }

  /** Replaces the keys of the actions named in `keys`; an empty list unbinds. */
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
    for (const a of this.actions.values()) {
      for (const k of this.keysOf(a.id)) {
        const c = normalizeChord(k)
        if (!c) continue
        const list = this.index.get(c) ?? []
        list.push(a)
        this.index.set(c, list)
      }
    }
  }

  /** The action a key event runs with focus in `scope`, if any. */
  match(e: KeyboardEvent, scope: Scope | null): Action | null {
    const chord = chordOf(e)
    if (!chord) return null
    const list = this.index.get(chord)
    if (!list) return null
    return list.find((a) => a.scope === scope) ?? list.find((a) => a.scope === 'window') ?? null
  }

  /**
   * Actions bound to the same keys in the same scope, for Settings to flag.
   * A pane's binding over a window binding is not a clash: the pane's wins
   * there on purpose, as Ctrl+T does in the editor.
   */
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
  if (el.closest('#sidebar-files-pane')) return 'tree'
  return null
}
