// byndery's settings model, shared between the Rust backend and the renderer.
//
// Built-in defaults sit under the user's settings.json, which stores only
// overrides. Every terminal profile inherits from `profileDefaults` and can
// override typography, colors, backgrounds, cursor, bell, and shell behavior.
// Each window runs rigorously one shell profile — there is no shell blending.

import defaults from './default-settings.json' with { type: 'json' }
import type { ColorScheme, TerminalPalette } from './schemes'
import type { PackMirrorPreset } from './packs'

export type CursorStyle = 'bar' | 'block' | 'underline'
export type PromptStyle = 'auto' | 'none' | 'starship' | 'rainbow' | 'lean'
export type LayoutMode = 'workspace' | 'terminal' | 'reader' | 'companion'
export type WindowMaterial = 'solid' | 'mica' | 'tabbed' | 'acrylic' | 'vibrancy'
export type TabBarDensity = 'compact' | 'comfortable'
export type UiFontMode = 'sans' | 'serif' | 'mono' | 'custom'
export type ProseFontMode = 'serif' | 'sans' | 'mono'
export type MarkdownViewMode = 'visual' | 'split' | 'source'
export type BellStyle = 'none' | 'visual' | 'badge' | 'sound'
export type Osc52Policy = 'write' | 'both' | 'off'
export type HandoffWindowing = 'newWindow' | 'reuseSameShell'
export type BackgroundStretch = 'cover' | 'contain' | 'fill' | 'none'
export type BackgroundAlign =
  | 'top-left' | 'top' | 'top-right'
  | 'left' | 'center' | 'right'
  | 'bottom-left' | 'bottom' | 'bottom-right'

export interface BackgroundSettings {
  image: string
  opacity: number
  blur: number
  stretch: BackgroundStretch
  align: BackgroundAlign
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

/** A fully resolved profile ready to launch a dedicated shell window. */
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
  /** Detected on this machine (or provided by an installed pack) rather than user-created. */
  detected: boolean
  /** Optional pack id that provided this profile, if any. */
  packId?: string
}

export type ShellPlugin =
  | 'autosuggestions'
  | 'syntaxHighlighting'
  | 'completions'
  | 'historySubstringSearch'
  | 'gitAliases'

export const SHELL_PLUGINS: [ShellPlugin, string, string][] = [
  ['autosuggestions', 'Suggestions as you type', 'Grey completions from history; right arrow accepts.'],
  ['syntaxHighlighting', 'Syntax colours', 'Commands, strings, and errors highlighted as you type.'],
  ['completions', 'Extra completions', 'Tab completion for hundreds of CLI tools.'],
  ['historySubstringSearch', 'Arrow-key history search', 'Up and down filter earlier commands matching what you typed.'],
  ['gitAliases', 'Git aliases', 'Short forms like gst, gco, gp when the zsh plugin pack is installed.']
]

export interface EditorSettings {
  fontFamily: string
  fontSize: number
  tabSize: number
  wordWrap: boolean
  lineNumbers: boolean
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
  markdownAutoToc: boolean
  markdownAlwaysDarkCode: boolean
  autoReloadFollow: boolean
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
    unfocusedDim: number
    opaqueInAltScreen: boolean
    tabBarDensity: TabBarDensity
    padding: number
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
  editor: EditorSettings
  integrations: IntegrationsSettings
  packs: {
    mirror: PackMirrorPreset
    customMirrorUrl: string
    addBinsToPath: boolean
    customRegistries: string[]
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
  if (!isObject(base) || !isObject(over)) return (over === undefined ? base : over) as T
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue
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

/** Migrate legacy settings files (drops removed shell-blending `commands`, maps old keys). */
export function migrate(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  // Drop removed shell blending router section.
  delete out.commands
  if (typeof out.memory === 'boolean') {
    out.history = { ...(isObject(out.history) ? out.history : {}), enabled: out.memory }
    delete out.memory
  }
  if (isObject(out.integration) && !isObject(out.integrations)) {
    out.integrations = { ...out.integration }
    delete out.integration
  }
  if (isObject(out.editor) && typeof out.editor.markdownPreview === 'boolean') {
    const ed = { ...out.editor }
    if (ed.defaultMarkdownView === undefined) {
      ed.defaultMarkdownView = ed.markdownPreview ? 'visual' : 'source'
    }
    delete ed.markdownPreview
    out.editor = ed
  }
  return out
}

/**
 * Strip `//` and `/* *\/` comments and trailing commas from JSONC, including
 * when a trailing comma is followed by comments before `}` or `]`.
 */
export function stripComments(text: string): string {
  // Pass 1: strip comments while preserving strings and line structure.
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
  // Pass 2: strip trailing commas before `}` or `]`.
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
