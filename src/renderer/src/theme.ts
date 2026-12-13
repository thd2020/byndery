import type { ITheme } from '@xterm/xterm'
import {
  contrastRatio,
  isLightHex,
  parseHexColor,
  resolveSchemePalette,
  type ColorScheme,
  type TerminalPalette
} from '../../shared/schemes'
import {
  BACKGROUND_GRADIENTS,
  type BackgroundSettings,
  type Profile,
  type Settings,
  type WindowMaterial
} from '../../shared/settings'
import { api } from './bridge'

const DEFAULT_DARK_ACCENT = '#2bb68b'
const DEFAULT_LIGHT_ACCENT = '#1d9470'
const LIGHT_SURFACE_REF = '#eae6df'
const DARK_SURFACE_REF = '#232329'
const TARGET_TEXT_CONTRAST = 4.6
const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\([^;{}]+\)|hsla?\([^;{}]+\))$/i

const NATIVE_UI_FONT =
  "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Noto Sans SC', system-ui, sans-serif"

export type GlassSurface = 'titlebar' | 'sidebar' | 'editor' | 'terminal'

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

/**
 * Picks a WCAG-AA (>= 4.5:1) foreground text color (`#ffffff` vs dark ink)
 * for controls filled with `accentHex`.
 */
function computeAccessibleAccentFg(accentHex: string): string {
  const onWhite = contrastRatio('#ffffff', accentHex) ?? 0
  const onDark = contrastRatio('#0c1412', accentHex) ?? 0
  if (onWhite >= onDark) return '#ffffff'
  if (onDark >= 4.5) return '#0c1412'
  return (contrastRatio('#080c0b', accentHex) ?? 0) >= 4.5 ? '#080c0b' : '#000000'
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
    root.style.setProperty('--accent-fg', computeAccessibleAccentFg(accent))
    root.style.setProperty('--accent-soft', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.16 : 0.12})`)
    root.style.setProperty('--selection', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.28 : 0.2})`)
  } else {
    root.style.removeProperty('--accent-rgb')
    root.style.removeProperty('--accent-text')
    root.style.removeProperty('--accent-fg')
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
 * Resolves the effective OS-supported window backdrop material, matching Rust
 * `effective_material_for_build` 1:1 across Windows, macOS, and Linux.
 */
export function resolveEffectiveMaterial(
  material: WindowMaterial,
  platform?: string,
  winBuild?: number
): WindowMaterial
export function resolveEffectiveMaterial(
  material: WindowMaterial,
  winBuild?: number
): WindowMaterial
export function resolveEffectiveMaterial(
  material: WindowMaterial,
  platformOrBuild?: string | number,
  winBuild?: number
): WindowMaterial {
  const plat = typeof platformOrBuild === 'string' ? platformOrBuild : api.platform
  const build =
    typeof platformOrBuild === 'number'
      ? platformOrBuild
      : winBuild !== undefined
        ? winBuild
        : plat === api.platform
          ? api.sys.windowsBuild
          : undefined

  if (plat === 'win32') {
    const b = typeof build === 'number' && build > 0 ? build : 0
    if (b >= 22000) {
      return material === 'mica' || material === 'tabbed' || material === 'acrylic' ? material : 'solid'
    }
    if (b === 0 || b >= 17134) {
      return material === 'acrylic' ? 'acrylic' : 'solid'
    }
    return 'solid'
  }
  if (plat === 'darwin') {
    return material === 'vibrancy' || material === 'mica' || material === 'tabbed' || material === 'acrylic'
      ? 'vibrancy'
      : 'solid'
  }
  return 'solid'
}

/**
 * Unified, strictly monotonic surface alpha curve shared by CSS chrome tokens,
 * terminal pane floor, and Settings live preview.
 */
export function computeSurfaceAlpha(
  material: WindowMaterial,
  opacity: number,
  surface: GlassSurface,
  platform?: string,
  winBuild?: number
): number {
  const op = Math.max(0.4, Math.min(1, Number.isFinite(opacity) ? opacity : 1))
  const effMat = resolveEffectiveMaterial(material, platform, winBuild)

  if (effMat === 'solid' && op >= 0.99) {
    return 1
  }

  const t = (op - 0.4) / 0.6
  let alpha: number
  if (effMat !== 'solid') {
    // Strictly monotonic layered glass curve:
    // terminal 0.36..0.92 < editor 0.38..0.94 < sidebar 0.40..0.95 < titlebar 0.42..0.96
    switch (surface) {
      case 'terminal':
        alpha = 0.36 + t * 0.56
        break
      case 'editor':
        alpha = 0.38 + t * 0.56
        break
      case 'sidebar':
        alpha = 0.4 + t * 0.55
        break
      case 'titlebar':
        alpha = 0.42 + t * 0.54
        break
    }
  } else {
    // Solid material with lowered opacity: smooth monotonic ramp meeting 1.0 cleanly.
    switch (surface) {
      case 'terminal':
        alpha = 0.4 + t * 0.6
        break
      case 'editor':
        alpha = 0.42 + t * 0.58
        break
      case 'sidebar':
        alpha = 0.44 + t * 0.56
        break
      case 'titlebar':
        alpha = 0.46 + t * 0.54
        break
    }
  }

  return Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000
}

/** Resolves a built-in gradient preset or custom two-stop linear gradient CSS value. */
export function resolveBackgroundGradientCss(bg?: Partial<BackgroundSettings> | null): string {
  if (!bg) return ''
  const presetId = (bg.gradient ?? '').trim().toLowerCase()
  const preset =
    presetId && presetId !== 'custom'
      ? BACKGROUND_GRADIENTS.find((g) => g.id === presetId)
      : undefined
  if (preset) {
    const angle = Number.isFinite(preset.angle) ? preset.angle : 135
    return preset.via
      ? `linear-gradient(${angle}deg, ${preset.from} 0%, ${preset.via} 50%, ${preset.to} 100%)`
      : `linear-gradient(${angle}deg, ${preset.from} 0%, ${preset.to} 100%)`
  }

  const rawFrom = (bg.gradientFrom ?? '').trim()
  const rawTo = (bg.gradientTo ?? '').trim()
  const from = SAFE_CSS_COLOR_RE.test(rawFrom) ? rawFrom : '#141b2d'
  const to = SAFE_CSS_COLOR_RE.test(rawTo) ? rawTo : '#1b2a38'
  const rawAngle = typeof bg.gradientAngle === 'number' && Number.isFinite(bg.gradientAngle) ? bg.gradientAngle : 135
  const angle = ((rawAngle % 360) + 360) % 360
  return `linear-gradient(${angle}deg, ${from} 0%, ${to} 100%)`
}

/**
 * Resolves a terminal background image setting to a CSP-safe URL.
 * Expands `~/`, preserves safe schemes (`https:`, `data:`, `blob:`, `byndery-file:`),
 * and rejects insecure plain `http:` or unknown URI schemes.
 */
export function resolveBackgroundImageUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  if (/^(?:data:|blob:|https:\/\/|byndery-file:\/\/|http:\/\/byndery-file\.localhost\/)/i.test(trimmed)) {
    return trimmed
  }
  if (/^http:/i.test(trimmed)) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
    return null
  }
  let path = trimmed
  if (path === '~' || /^~[\\/]/.test(path)) {
    const home = (api.sys.home || '').replace(/[\\/]+$/, '')
    if (home) path = home + path.slice(1)
  }
  return api.fileUrl(path)
}

/** Escapes a URL for safe interpolation inside CSS `url("...")`. */
export function escapeCssUrl(url: string): string {
  return url.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r|\n/g, '')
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
  const materialInput: WindowMaterial = opts?.forceSolid ? 'solid' : settings.window.material
  const effectiveMaterial = resolveEffectiveMaterial(materialInput)
  const clampedOpacity = opts?.forceSolid
    ? 1
    : Math.max(0.4, Math.min(1, Number.isFinite(settings.window.opacity) ? settings.window.opacity : 1))
  const hasTransparency = effectiveMaterial !== 'solid' || clampedOpacity < 0.99
  const winBuild = api.sys.windowsBuild
  // Matches Rust `uses_win10_swca_acrylic`: Windows 10 and Windows 11 21H2 (< 22523) use SWCA Acrylic.
  const isWin10Acrylic =
    !opts?.forceSolid &&
    api.platform === 'win32' &&
    typeof winBuild === 'number' &&
    winBuild > 0 &&
    winBuild < 22523 &&
    effectiveMaterial === 'acrylic'

  root.dataset.material = effectiveMaterial
  root.dataset.translucent = hasTransparency ? '1' : '0'
  root.dataset.glassSheen = !opts?.forceSolid && settings.window.glassSheen !== false ? '1' : '0'
  root.dataset.win10Acrylic = isWin10Acrylic ? '1' : '0'

  root.style.setProperty('--win-opacity', String(clampedOpacity))
  root.style.setProperty('--titlebar-alpha', String(computeSurfaceAlpha(materialInput, clampedOpacity, 'titlebar')))
  root.style.setProperty('--sidebar-alpha', String(computeSurfaceAlpha(materialInput, clampedOpacity, 'sidebar')))
  root.style.setProperty('--editor-alpha', String(computeSurfaceAlpha(materialInput, clampedOpacity, 'editor')))
  root.style.setProperty('--terminal-alpha', String(computeSurfaceAlpha(materialInput, clampedOpacity, 'terminal')))

  if (prevDark !== isDark()) emit()
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const rgb = parseHexColor(hex)
  if (!rgb) return hex
  const a = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 1
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`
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
  const lightSurface = isLightHex(p.background)
  return {
    background: useTransparent ? hexWithAlpha(p.background, 0) : p.background,
    foreground: p.foreground,
    cursor: p.cursor,
    cursorAccent: p.cursorAccent,
    selectionBackground: p.selectionBackground,
    selectionInactiveBackground: lightSurface ? 'rgba(28, 25, 22, 0.14)' : 'rgba(255, 255, 255, 0.14)',
    overviewRulerBorder: lightSurface ? 'rgba(28, 25, 22, 0.14)' : 'rgba(255, 255, 255, 0.14)',
    scrollbarSliderBackground: lightSurface ? 'rgba(28, 25, 22, 0.22)' : 'rgba(255, 255, 255, 0.20)',
    scrollbarSliderHoverBackground: lightSurface ? 'rgba(28, 25, 22, 0.38)' : 'rgba(255, 255, 255, 0.36)',
    scrollbarSliderActiveBackground: lightSurface ? 'rgba(28, 25, 22, 0.52)' : 'rgba(255, 255, 255, 0.52)',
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
