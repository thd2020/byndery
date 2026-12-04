import type { ITheme } from '@xterm/xterm'
import { parseHexColor, resolveSchemePalette, type ColorScheme, type TerminalPalette } from '../../shared/schemes'
import type { Profile, Settings } from '../../shared/settings'

const media = window.matchMedia('(prefers-color-scheme: dark)')
let themeSetting: 'system' | 'light' | 'dark' = 'system'
const listeners = new Set<() => void>()

const emit = () => {
  for (const fn of listeners) fn()
}

media.addEventListener('change', () => {
  applyDocumentTheme()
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

export function applyDocumentTheme(): void {
  const dark = isDark()
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

export function applyAppAppearance(settings: Settings): void {
  const prevDark = isDark()
  themeSetting = settings.general.theme
  applyDocumentTheme()

  const root = document.documentElement
  const accent = settings.general.accentColor || '#2bb68b'
  const rgb = parseHexColor(accent)
  root.style.setProperty('--accent', accent)
  if (rgb) {
    root.style.setProperty('--accent-rgb', `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`)
    root.style.setProperty('--accent-soft', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${isDark() ? 0.16 : 0.12})`)
    root.style.setProperty('--selection', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${isDark() ? 0.28 : 0.2})`)
  }

  // UI typography choice (default crisp modern system sans, switchable to serif/mono/custom).
  const uiMode = settings.general.uiFont
  let uiFamily = "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable', 'Segoe UI', Inter, system-ui, sans-serif"
  if (uiMode === 'serif') uiFamily = "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif"
  else if (uiMode === 'mono') uiFamily = "'MesloLGS NF', 'Cascadia Mono', 'JetBrains Mono', ui-monospace, monospace"
  else if (uiMode === 'custom' && settings.general.uiFontFamily.trim()) uiFamily = settings.general.uiFontFamily.trim()
  root.style.setProperty('--font-ui', uiFamily)

  // Window chrome density & transparency hooks.
  root.dataset.density = settings.window.tabBarDensity || 'comfortable'
  const hasTransparency = settings.window.opacity < 0.99 || settings.window.material !== 'solid'
  root.dataset.translucent = hasTransparency ? '1' : '0'
  root.style.setProperty('--win-opacity', String(Math.max(0.4, Math.min(1, settings.window.opacity))))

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
