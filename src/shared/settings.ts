// Byndery's settings model, shared between the Rust backend and the renderer.
//
// Built-in defaults sit under the user's settings.json, which stores only
// overrides. Every terminal profile inherits from `profileDefaults` and can
// override typography, colors, backgrounds, cursor, bell, and shell behavior.
// Windows support tabs and split panes across any configured shell profile.

import defaults from './default-settings.json' with { type: 'json' }
import type { UiLanguagePref } from './i18n/locales.ts'
import type { ColorScheme, TerminalPalette } from './schemes'
import type { PackMirrorPreset } from './packs'

export type CursorStyle = 'bar' | 'block' | 'underline'
export type PromptStyle = 'auto' | 'none' | 'starship' | 'rainbow' | 'lean'
export type LayoutMode = 'workspace' | 'terminal' | 'reader'
export type WindowMaterial = 'solid' | 'mica' | 'tabbed' | 'acrylic' | 'vibrancy'
export type TabBarDensity = 'compact' | 'comfortable'
export type UiFontMode = 'sans' | 'mono' | 'custom'
export type ProseFontMode = 'serif' | 'sans' | 'mono'
export type MarkdownViewMode = 'visual' | 'split' | 'source'
export type BellStyle = 'none' | 'visual' | 'badge' | 'sound'
export type Osc52Policy = 'write' | 'both' | 'off'
export type HandoffWindowing = 'newWindow' | 'reuseSameShell'
export type BackgroundMode = 'none' | 'gradient' | 'image'
export type BackgroundStretch = 'cover' | 'contain' | 'fill' | 'tile' | 'center' | 'none'
export type BackgroundAlign =
  | 'top-left' | 'top' | 'top-right'
  | 'left' | 'center' | 'right'
  | 'bottom-left' | 'bottom' | 'bottom-right'
export type DiffLayoutPreference = 'auto' | 'side-by-side' | 'unified'

export interface BackgroundGradientPreset {
  id: string
  name: string
  from: string
  to: string
  via?: string
  angle: number
  appearance: 'dark' | 'light'
}

export const BACKGROUND_GRADIENTS: BackgroundGradientPreset[] = [
  {
    id: 'midnight-aurora',
    name: 'Midnight Aurora',
    from: '#0d1b2a',
    via: '#122932',
    to: '#16213e',
    angle: 135,
    appearance: 'dark'
  },
  {
    id: 'obsidian-slate',
    name: 'Obsidian Slate',
    from: '#111318',
    to: '#1d2430',
    angle: 160,
    appearance: 'dark'
  },
  {
    id: 'ocean-depth',
    name: 'Ocean Depth',
    from: '#0a192f',
    via: '#0f2c3f',
    to: '#0d1b26',
    angle: 145,
    appearance: 'dark'
  },
  {
    id: 'warm-ember',
    name: 'Warm Ember',
    from: '#1a1414',
    via: '#261b18',
    to: '#19161b',
    angle: 135,
    appearance: 'dark'
  },
  {
    id: 'forest-canopy',
    name: 'Forest Canopy',
    from: '#0e1a16',
    via: '#132620',
    to: '#11191d',
    angle: 150,
    appearance: 'dark'
  },
  {
    id: 'sakura-dusk',
    name: 'Sakura Dusk',
    from: '#1c1524',
    via: '#261a2c',
    to: '#171928',
    angle: 135,
    appearance: 'dark'
  },
  {
    id: 'nordic-frost',
    name: 'Nordic Frost',
    from: '#edf2f7',
    via: '#e6eff6',
    to: '#f1f5f9',
    angle: 140,
    appearance: 'light'
  },
  {
    id: 'paper-warmth',
    name: 'Paper Warmth',
    from: '#faf6ef',
    via: '#f5efe4',
    to: '#f2f4f0',
    angle: 145,
    appearance: 'light'
  }
]

export interface GlassPreset {
  id: 'solid' | 'tinted' | 'frosted' | 'clear'
  name: string
  description: string
  opacity: number
  preferMaterial: WindowMaterial
  glassSheen: boolean
}

export const GLASS_PRESETS: GlassPreset[] = [
  {
    id: 'solid',
    name: 'Solid',
    description: 'Opaque surfaces for maximum text contrast over any background.',
    opacity: 1.0,
    preferMaterial: 'solid',
    glassSheen: true
  },
  {
    id: 'tinted',
    name: 'Tinted',
    description: 'Subtle translucent tint that preserves high legibility over busy wallpapers.',
    opacity: 0.88,
    preferMaterial: 'acrylic',
    glassSheen: true
  },
  {
    id: 'frosted',
    name: 'Frosted',
    description: 'Balanced frosted glass with native desktop blur and layered chrome depth.',
    opacity: 0.74,
    preferMaterial: 'acrylic',
    glassSheen: true
  },
  {
    id: 'clear',
    name: 'Clear',
    description: 'Lighter glass surface for ambient desktop translucency.',
    opacity: 0.56,
    preferMaterial: 'acrylic',
    glassSheen: true
  }
]

export interface BackgroundSettings {
  mode: BackgroundMode
  gradient: string
  gradientFrom: string
  gradientTo: string
  gradientAngle: number
  gradientOpacity: number
  image: string
  opacity: number
  blur: number
  stretch: BackgroundStretch
  align: BackgroundAlign
  brightness: number
  saturation: number
  scrim: number
}

/** Terminal settings that live in `profileDefaults` and can be overridden per profile. */
export interface TerminalSettings {
  fontFamily: string
  fallbackFonts: string[]
  fontSize: number
  lineHeight: number
  letterSpacing: number
  fontWeight: number
  fontWeightBold: number
  ligatures: boolean
  cursorStyle: CursorStyle
  cursorBlink: boolean
  cursorColor: string
  colorScheme: string
  /** Optional explicit scheme when OS/app is in light mode. */
  lightColorScheme: string
  /** Optional explicit scheme when OS/app is in dark mode. */
  darkColorScheme: string
  customColors: Partial<TerminalPalette>
  background: BackgroundSettings
  scrollback: number
  scrollOnInput: boolean
  copyOnSelect: boolean
  rightClickPastes: boolean
  confirmMultilinePaste: boolean
  trimTrailingWhitespace: boolean
  trimTrailingNewlineOnPaste: boolean
  bellStyle: BellStyle
  osc52Clipboard: Osc52Policy
  padding: number
  unfocusedPaneDim: number
  promptStyle: PromptStyle
}

/** A profile as stored in settings.json: identity + partial overrides of defaults. */
export interface ProfileEntry extends DeepPartial<TerminalSettings> {
  name?: string
  icon?: string
  accent?: string
  /** Program to run; empty for a detected profile's own. */
  command?: string
  args?: string[]
  /** Folder a new terminal starts in: "" for workspace folder, "~" for home, or a path. */
  startIn?: string
  env?: Record<string, string>
  hidden?: boolean
}

export type ShellKind = 'zsh' | 'bash' | 'pwsh' | 'powershell' | 'cmd' | 'wsl' | 'fish' | 'nu' | 'sh' | 'custom'

/** A fully resolved profile ready to launch a terminal tab or window. */
export interface Profile extends TerminalSettings {
  id: string
  name: string
  icon: string
  accent: string
  shellKind: ShellKind
  command: string
  /** The program that runs: user's command override or the detected shell's path. */
  program: string
  args: string[]
  startIn: string
  env: Record<string, string>
  hidden: boolean
  /** Detected on this machine (or provided by an installed extension) rather than user-created. */
  detected: boolean
  /** Optional extension id that provided this profile, if any. */
  packId?: string
}

export type ShellPlugin =
  | 'autosuggestions'
  | 'syntaxHighlighting'
  | 'completions'
  | 'historySubstringSearch'
  | 'gitAliases'

export const SHELL_PLUGINS: [ShellPlugin, string, string][] = [
  ['autosuggestions', 'Inline History Suggestions', 'Shows dimmed command completions from history; press Right Arrow to accept.'],
  ['syntaxHighlighting', 'Command Syntax Highlighting', 'Highlights commands, arguments, strings, and syntax errors as you type.'],
  ['completions', 'Extended Tab Completions', 'Adds tab completion definitions for common command-line utilities.'],
  ['historySubstringSearch', 'Prefix History Search', 'Filters earlier commands matching the current input with Up and Down Arrow.'],
  ['gitAliases', 'Git Command Aliases', 'Enables standard shorthand Git aliases (such as gst, gco, and gp) in Zsh.']
]

export interface EditorSettings {
  fontFamily: string
  fontSize: number
  tabSize: number
  wordWrap: boolean
  lineNumbers: boolean
  lintEnabled: boolean
  lintOnType: boolean
  lspEnabled: boolean
  formatOnSave: boolean
  codeOutline: boolean
  hideOfficeWatermarks: boolean
  inlineDiagnostics: boolean
  inlayHints: boolean
  codeLens: boolean
  breadcrumbs: boolean
  stickyScroll: boolean
  colorDecorators: boolean
  proseFont: ProseFontMode
  proseFontFamily: string
  proseFontSize: number
  proseLineHeight: number
  proseMaxWidth: number
  defaultMarkdownView: MarkdownViewMode
  markdownAssetDir: string
  markdownTypewriter: boolean
  markdownFocus: boolean
  markdownOutline: boolean
  markdownAlwaysDarkCode: boolean
  autoReloadFollow: boolean
}

export interface GitSettings {
  autoFetchIntervalMinutes: number
  confirmDiscard: boolean
  defaultDiffLayout: DiffLayoutPreference
  showGutterIndicators: boolean
}

export interface IntegrationsSettings {
  defaultIde: string
  customIdeCommand: string
  claudeIdeBridge: boolean
  claudeRespectFocus: boolean
  mcpServer: boolean
  agentNotifications: boolean
  longCommandNotifySeconds: number
  explorerMenu: boolean
  explorerFileMenu: boolean
  gitBashForApps: boolean
  toolsOnPath: boolean
}

export interface Settings {
  general: {
    language: UiLanguagePref
    theme: 'system' | 'light' | 'dark'
    uiFont: UiFontMode
    uiFontFamily: string
    accentColor: string
    defaultProfile: string
    handoffWindowing: HandoffWindowing
    defaultLayout: LayoutMode
    confirmClose: boolean
    restoreSession: boolean
    singleTabBarHide: boolean
  }
  window: {
    material: WindowMaterial
    opacity: number
    glassSheen: boolean
    unfocusedDim: number
    opaqueInAltScreen: boolean
    tabBarDensity: TabBarDensity
    alwaysOnTop: boolean
  }
  profileDefaults: TerminalSettings
  profiles: Record<string, ProfileEntry>
  schemes: Record<string, ColorScheme>
  files: {
    sync: boolean
    showHidden: boolean
    confirmDelete: boolean
  }
  git: GitSettings
  editor: EditorSettings
  integrations: IntegrationsSettings
  packs: {
    mirror: PackMirrorPreset
    customMirrorUrl: string
    addBinsToPath: boolean
    languageBinOverrides: Record<string, string>
  }
  history: {
    enabled: boolean
    captureOutput: boolean
    maxOutputMb: number
  }
  shell: {
    plugins: Record<ShellPlugin, boolean>
    offerInstall: boolean
    aliases: Record<string, string>
    env: Record<string, string>
    path: string[]
  }
  keys: Record<string, string[]>
}

export const DEFAULT_SETTINGS: Settings = defaults as unknown as Settings

export interface SettingsState {
  effective: Settings
  user: DeepPartial<Settings>
  profiles: Profile[]
  file: string
  error?: string
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends Record<string, unknown>
      ? DeepPartial<T[K]>
      : T[K]
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Objects merge key by key; arrays and scalars from `over` replace. */
export function merge<T>(base: T, over: unknown): T {
  if (!isObject(base) || !isObject(over)) return (over === undefined || over === null ? base : over) as T
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined || v === null) continue
    out[k] = k in out ? merge(out[k], v) : v
  }
  return out as T
}

export function getPath(obj: unknown, path: string[]): unknown {
  let cur = obj
  for (const k of path) {
    if (!isObject(cur)) return undefined
    cur = cur[k]
  }
  return cur
}

export function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = obj
  for (const k of path.slice(0, -1)) {
    if (!isObject(cur[k])) cur[k] = {}
    cur = cur[k] as Record<string, unknown>
  }
  cur[path[path.length - 1]] = value
}

export function deletePath(obj: Record<string, unknown>, path: string[]): void {
  const stack: Record<string, unknown>[] = [obj]
  let cur = obj
  for (const k of path.slice(0, -1)) {
    if (!isObject(cur[k])) return
    cur = cur[k] as Record<string, unknown>
    stack.push(cur)
  }
  delete cur[path[path.length - 1]]
  for (let i = stack.length - 1; i > 0; i--) {
    if (Object.keys(stack[i]).length) break
    delete stack[i - 1][path[i - 1]]
  }
}

function migrateBackground(bg: unknown): unknown {
  if (!isObject(bg)) return bg
  const copy = { ...bg }
  if (copy.mode === undefined && typeof copy.image === 'string' && copy.image.trim().length > 0) {
    copy.mode = 'image'
  }
  return copy
}

/** Migrate legacy settings files (drops removed shell-blending `commands`, maps old keys). */
export function migrate(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  // Drop removed shell blending router section.
  delete out.commands
  if (typeof out.memory === 'boolean') {
    out.history = { ...(isObject(out.history) ? out.history : {}), enabled: out.memory }
    delete out.memory
  }
  if (isObject(out.integration)) {
    if (isObject(out.integrations)) {
      out.integrations = { ...out.integration, ...out.integrations }
    } else {
      out.integrations = { ...out.integration }
    }
    delete out.integration
  }
  if (isObject(out.general)) {
    const gen = { ...out.general }
    if (gen.defaultLayout === 'companion') gen.defaultLayout = 'workspace'
    if (gen.uiFont === 'serif') gen.uiFont = 'sans'
    out.general = gen
  }
  if (isObject(out.window) && 'padding' in out.window) {
    const win = { ...out.window }
    const oldPad = win.padding
    delete win.padding
    if (typeof oldPad === 'number') {
      const pd = isObject(out.profileDefaults) ? { ...out.profileDefaults } : {}
      if (pd.padding === undefined) pd.padding = oldPad
      out.profileDefaults = pd
    }
    out.window = win
  }
  if (isObject(out.profileDefaults) && isObject(out.profileDefaults.background)) {
    out.profileDefaults = {
      ...out.profileDefaults,
      background: migrateBackground(out.profileDefaults.background)
    }
  }
  if (isObject(out.profiles)) {
    const nextProfiles: Record<string, unknown> = { ...out.profiles }
    for (const [pid, entry] of Object.entries(nextProfiles)) {
      if (isObject(entry) && isObject(entry.background)) {
        nextProfiles[pid] = { ...entry, background: migrateBackground(entry.background) }
      }
    }
    out.profiles = nextProfiles
  }
  if (isObject(out.editor)) {
    const ed = { ...out.editor }
    if (typeof ed.markdownPreview === 'boolean') {
      if (ed.defaultMarkdownView === undefined) {
        ed.defaultMarkdownView = ed.markdownPreview ? 'visual' : 'source'
      }
      delete ed.markdownPreview
    }
    delete ed.markdownAutoToc
    out.editor = ed
  }
  if (isObject(out.packs) && 'customRegistries' in out.packs) {
    const p = { ...out.packs }
    delete p.customRegistries
    out.packs = p
  }
  return out
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true
    return Math.abs(a - b) < 1e-12
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false
    }
    return true
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false
      if (!valuesEqual(a[k], b[k])) return false
    }
    return true
  }
  return false
}

const DYNAMIC_TOP_SECTIONS = new Set(['profiles', 'schemes', 'keys'])

function pruneObjectAgainst(
  userObj: Record<string, unknown>,
  defaultObj: Record<string, unknown>,
  skipKeys?: Set<string>
): void {
  for (const key of Object.keys(userObj)) {
    if (skipKeys?.has(key)) continue
    const uVal = userObj[key]
    if (!(key in defaultObj)) continue
    const dVal = defaultObj[key]
    if (isObject(uVal) && isObject(dVal)) {
      if (Object.keys(dVal).length === 0) {
        if (Object.keys(uVal).length === 0) delete userObj[key]
      } else {
        pruneObjectAgainst(uVal, dVal)
        if (Object.keys(uVal).length === 0) delete userObj[key]
      }
    } else if (valuesEqual(uVal, dVal)) {
      delete userObj[key]
    }
  }
}

/**
 * Removes keys from a user override layer whose values match defaults (or
 * inherited `profileDefaults` for `profiles.<id>.*`), pruning empty parent
 * objects left behind.
 */
export function pruneUserDefaults(
  user: Record<string, unknown>,
  baseDefaults: Settings = DEFAULT_SETTINGS,
  profileSchemeDefault?: (profileId: string) => string | undefined,
  profileCursorDefault?: (profileId: string) => string | undefined
): Record<string, unknown> {
  const out = structuredClone(user) as Record<string, unknown>
  const defs = baseDefaults as unknown as Record<string, unknown>
  pruneObjectAgainst(out, defs, DYNAMIC_TOP_SECTIONS)

  if (isObject(out.profiles)) {
    const pdBase = (defs.profileDefaults ?? {}) as Record<string, unknown>
    const pdUser = isObject(out.profileDefaults) ? out.profileDefaults : {}
    const effPd = merge(pdBase, pdUser) as Record<string, unknown>
    const userSetPdScheme = Object.prototype.hasOwnProperty.call(pdUser, 'colorScheme')
    const userSetPdCursor = Object.prototype.hasOwnProperty.call(pdUser, 'cursorStyle')
    const effScheme = typeof effPd.colorScheme === 'string' ? effPd.colorScheme : 'byndery'
    const effCursor = typeof effPd.cursorStyle === 'string' ? effPd.cursorStyle : 'bar'

    for (const pid of Object.keys(out.profiles)) {
      const entry = out.profiles[pid]
      if (!isObject(entry)) continue
      for (const field of Object.keys(entry)) {
        const val = entry[field]
        if (field === 'colorScheme') {
          const inherited = (!userSetPdScheme ? profileSchemeDefault?.(pid) : undefined) ?? effScheme
          if (valuesEqual(val, inherited)) delete entry[field]
          continue
        }
        if (field === 'cursorStyle') {
          const inherited = (!userSetPdCursor ? profileCursorDefault?.(pid) : undefined) ?? effCursor
          if (valuesEqual(val, inherited)) delete entry[field]
          continue
        }
        if (field in effPd) {
          const dVal = effPd[field]
          if (isObject(val) && isObject(dVal)) {
            if (Object.keys(dVal).length === 0) {
              if (Object.keys(val).length === 0) delete entry[field]
            } else {
              pruneObjectAgainst(val, dVal)
              if (Object.keys(val).length === 0) delete entry[field]
            }
          } else if (valuesEqual(val, dVal)) {
            delete entry[field]
          }
          continue
        }
        if (
          (field === 'hidden' && val === false) ||
          (field === 'command' && val === '') ||
          (field === 'startIn' && val === '') ||
          (field === 'args' && Array.isArray(val) && val.length === 0) ||
          (field === 'env' && isObject(val) && Object.keys(val).length === 0)
        ) {
          delete entry[field]
        }
      }
      if (Object.keys(entry).length === 0) delete out.profiles[pid]
    }
    if (Object.keys(out.profiles).length === 0) delete out.profiles
  }

  for (const key of ['schemes', 'keys'] as const) {
    if (isObject(out[key]) && Object.keys(out[key] as Record<string, unknown>).length === 0) {
      delete out[key]
    }
  }
  return out
}

/**
 * Strip `//` and `/* *\/` comments and trailing commas from JSONC, including
 * when a trailing comma is followed by comments before `}` or `]`.
 */
export function stripComments(text: string): string {
  let noComments = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      noComments += c
      if (c === '\\') noComments += text[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      noComments += c
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      noComments += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') noComments += '\n'
        i++
      }
      i++
    } else {
      noComments += c
    }
  }
  let out = ''
  inString = false
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i]
    if (inString) {
      out += c
      if (c === '\\') out += noComments[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j])) j++
      if (noComments[j] === '}' || noComments[j] === ']') continue
      out += c
    } else {
      out += c
    }
  }
  return out
}
