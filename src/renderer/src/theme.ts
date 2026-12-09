import type { ITheme } from '@xterm/xterm'
import {
  contrastRatio,
  parseHexColor,
  resolveSchemePalette,
  type ColorScheme,
  type TerminalPalette
} from '../../shared/schemes'
import type { Profile, Settings, WindowMaterial } from '../../shared/settings'
import { api } from './bridge'

const DEFAULT_DARK_ACCENT = '#2bb68b'
const DEFAULT_LIGHT_ACCENT = '#1d9470'
const LIGHT_SURFACE_REF = '#eae6df'
const DARK_SURFACE_REF = '#232329'
const TARGET_TEXT_CONTRAST = 4.6

const NATIVE_UI_FONT =
  "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Noto Sans SC', system-ui, sans-serif"

const media = window.matchMedia('(prefers-color-scheme: dark)')
let themeSetting: 'system' | 'light' | 'dark' = 'system'
let lastAccentRaw = ''
const listeners = new Set<() => void>()

const emit = () => {
  for (const fn of listeners) fn()
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
  return `#${[clamp(r), clamp(g), clamp(b)].map((c) => c.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Computes a WCAG-AA (>= 4.6:1) contrast-safe text variant of `accentHex`
 * against chrome/subtle surfaces in both light and dark modes.
 */
function computeAccessibleAccentText(accentHex: string, dark: boolean): string {
  const rgb = parseHexColor(accentHex)
  if (!rgb) return dark ? '#4fd6ac' : '#137356'

  const surface = dark ? DARK_SURFACE_REF : LIGHT_SURFACE_REF
  const baseRatio = contrastRatio(accentHex, surface)
  if (baseRatio != null && baseRatio >= TARGET_TEXT_CONTRAST) {
    // Give dark-mode mint a crisp lift for small text while preserving custom colors.
    if (dark && accentHex.toLowerCase() === DEFAULT_DARK_ACCENT) return '#4fd6ac'
    return accentHex
  }

  const target = dark ? 255 : 0
  let lo = 0
  let hi = 1
  let best = dark ? '#ffffff' : '#000000'
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2
    const candidate = rgbToHex(
      rgb[0] + (target - rgb[0]) * mid,
      rgb[1] + (target - rgb[1]) * mid,
      rgb[2] + (target - rgb[2]) * mid
    )
    const ratio = contrastRatio(candidate, surface) ?? 0
    if (ratio >= TARGET_TEXT_CONTRAST) {
      best = candidate
      hi = mid
    } else {
      lo = mid
    }
  }
  return best
}

function applyAccentTokens(): void {
  const dark = isDark()
  const root = document.documentElement
  const raw = lastAccentRaw.trim()
  const isDefaultAccent = !raw || raw.toLowerCase() === DEFAULT_DARK_ACCENT
  const accent = isDefaultAccent ? (dark ? DEFAULT_DARK_ACCENT : DEFAULT_LIGHT_ACCENT) : raw
  const rgb = parseHexColor(accent)

  root.style.setProperty('--accent', accent)
  if (rgb) {
    root.style.setProperty('--accent-rgb', `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`)
    root.style.setProperty('--accent-text', computeAccessibleAccentText(accent, dark))
    root.style.setProperty('--accent-soft', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.16 : 0.12})`)
    root.style.setProperty('--selection', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.28 : 0.2})`)
  } else {
    root.style.removeProperty('--accent-rgb')
    root.style.removeProperty('--accent-text')
    root.style.removeProperty('--accent-soft')
    root.style.removeProperty('--selection')
  }
}

media.addEventListener('change', () => {
  if (themeSetting !== 'system') return
  applyDocumentTheme()
  applyAccentTokens()
  emit()
})

export function isDark(): boolean {
  if (themeSetting === 'dark') return true
  if (themeSetting === 'light') return false
  return media.matches
}

export function onThemeChange(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export const cssVar = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/**
 * Resolves the effective window backdrop material for the current OS.
 * On Windows 10 (build < 22000), Mica and Tabbed are unsupported by DWM and
 * degrade cleanly to solid so surfaces never turn washed-out or transparent.
 */
export function resolveEffectiveMaterial(
  material: WindowMaterial,
  windowsBuild: number | undefined = api.sys.windowsBuild
): WindowMaterial {
  if (
    typeof windowsBuild === 'number' &&
    windowsBuild > 0 &&
    windowsBuild < 22000 &&
    (material === 'mica' || material === 'tabbed')
  ) {
    return 'solid'
  }
  return material
}

export function applyDocumentTheme(): void {
  const dark = isDark()
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

export function applyAppAppearance(settings: Settings, opts?: { forceSolid?: boolean }): void {
  const prevDark = isDark()
  themeSetting = settings.general.theme
  lastAccentRaw = settings.general.accentColor || ''
  applyDocumentTheme()
  applyAccentTokens()

  const root = document.documentElement

  // UI chrome font defaults to crisp native system sans; Source Serif 4 stays on Markdown prose.
  const uiMode = settings.general.uiFont
  let uiFamily = NATIVE_UI_FONT
  if (uiMode === 'serif') uiFamily = "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif"
  else if (uiMode === 'mono') uiFamily = "'MesloLGS NF', 'Cascadia Mono', 'JetBrains Mono', ui-monospace, monospace"
  else if (uiMode === 'custom' && settings.general.uiFontFamily.trim()) uiFamily = settings.general.uiFontFamily.trim()
  root.style.setProperty('--font-ui', uiFamily)

  // Window chrome density & surface-only translucency hooks (text, icons, menus, dialogs stay opacity: 1).
  root.dataset.density = settings.window.tabBarDensity || 'comfortable'
  const effectiveMaterial = opts?.forceSolid ? 'solid' : resolveEffectiveMaterial(settings.window.material)
  const clampedOpacity = opts?.forceSolid ? 1 : Math.max(0.4, Math.min(1, settings.window.opacity))
  const hasTransparency = effectiveMaterial !== 'solid' || clampedOpacity < 0.99
  root.dataset.material = effectiveMaterial
  root.dataset.translucent = hasTransparency ? '1' : '0'
  root.style.setProperty('--win-opacity', String(clampedOpacity))

  if (prevDark !== isDark()) emit()
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const rgb = parseHexColor(hex)
  if (!rgb) return hex
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`
}

export function resolveProfilePalette(
  profile: Pick<Profile, 'colorScheme' | 'lightColorScheme' | 'darkColorScheme' | 'customColors' | 'cursorColor'>,
  customSchemes?: Record<string, ColorScheme>
): TerminalPalette {
  const dark = isDark()
  const chosenScheme =
    (dark ? profile.darkColorScheme : profile.lightColorScheme)?.trim() ||
    profile.colorScheme ||
    'byndery'
  const p = resolveSchemePalette(chosenScheme, dark, customSchemes, profile.customColors)
  if (profile.cursorColor?.trim()) p.cursor = profile.cursorColor.trim()
  return p
}

export function terminalThemeForProfile(
  profile: Pick<Profile, 'colorScheme' | 'lightColorScheme' | 'darkColorScheme' | 'customColors' | 'cursorColor' | 'background'>,
  customSchemes?: Record<string, ColorScheme>,
  opts?: { transparentBackground?: boolean }
): ITheme {
  const p = resolveProfilePalette(profile, customSchemes)
  const useTransparent = !!opts?.transparentBackground
  return {
    background: useTransparent ? 'rgba(0, 0, 0, 0)' : p.background,
    foreground: p.foreground,
    cursor: p.cursor,
    cursorAccent: p.cursorAccent,
    selectionBackground: p.selectionBackground,
    selectionInactiveBackground: cssVar('--bg-active') || 'rgba(128,128,128,0.2)',
    scrollbarSliderBackground: cssVar('--bg-active') || 'rgba(128,128,128,0.25)',
    scrollbarSliderHoverBackground: cssVar('--line-strong') || 'rgba(128,128,128,0.4)',
    scrollbarSliderActiveBackground: cssVar('--text-3') || 'rgba(128,128,128,0.55)',
    black: p.black,
    red: p.red,
    green: p.green,
    yellow: p.yellow,
    blue: p.blue,
    magenta: p.magenta,
    cyan: p.cyan,
    white: p.white,
    brightBlack: p.brightBlack,
    brightRed: p.brightRed,
    brightGreen: p.brightGreen,
    brightYellow: p.brightYellow,
    brightBlue: p.brightBlue,
    brightMagenta: p.brightMagenta,
    brightCyan: p.brightCyan,
    brightWhite: p.brightWhite
  }
}
