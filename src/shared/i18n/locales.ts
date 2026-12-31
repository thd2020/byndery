/**
 * Supported interface languages and system-locale resolution.
 *
 * Each language is named in its own script so a user who cannot read the
 * active interface can always recognize their own language in Settings.
 */

export const UI_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'ru', 'pt-BR'] as const
export type UiLocale = (typeof UI_LOCALES)[number]

/** Stored preference: an explicit locale or `system` to follow the OS / WebView language list. */
export type UiLanguagePref = 'system' | UiLocale

/** Native display names shown in the Language selector regardless of active UI locale. */
export const UI_LOCALE_NAMES: Record<UiLocale, string> = {
  en: 'English', // i18n-ignore: native language name
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  ja: '日本語',
  ko: '한국어',
  es: 'Español', // i18n-ignore: native language name
  fr: 'Français', // i18n-ignore: native language name
  de: 'Deutsch', // i18n-ignore: native language name
  ru: 'Русский',
  'pt-BR': 'Português (Brasil)' // i18n-ignore: native language name
}

export function isUiLocale(value: unknown): value is UiLocale {
  return typeof value === 'string' && (UI_LOCALES as readonly string[]).includes(value)
}

export function asUiLanguagePref(value: unknown): UiLanguagePref {
  return isUiLocale(value) ? value : 'system'
}

/**
 * Matches one BCP 47 language tag to a supported Byndery UI locale, or `null`
 * if unsupported. Chinese matches script first (`zh-Hant`, then Traditional
 * regions `TW`, `HK`, `MO`); all Portuguese tags map to `pt-BR`.
 */
export function matchUiLocale(tag: string): UiLocale | null {
  const raw = String(tag || '').trim().replace(/_/g, '-')
  if (!raw) return null
  let locale: Intl.Locale | null = null
  try {
    locale = new Intl.Locale(raw)
  } catch {
    return null
  }
  const lang = locale.language.toLowerCase()
  if (lang === 'zh') {
    const script = (locale.script || '').toLowerCase()
    if (script === 'hant') return 'zh-TW'
    if (script === 'hans') return 'zh-CN'
    const region = (locale.region || '').toUpperCase()
    return region === 'TW' || region === 'HK' || region === 'MO' ? 'zh-TW' : 'zh-CN'
  }
  if (lang === 'pt') return 'pt-BR'
  return isUiLocale(lang) ? lang : null
}

/** Returns the browser / OS language priority list when available. */
export function systemLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages
  }
  return navigator.language ? [navigator.language] : []
}

/**
 * Picks the first supported locale from `system` in preference order when `pref`
 * is `'system'` (or invalid), falling back to `'en'`.
 */
export function resolveUiLocale(
  pref: UiLanguagePref | string | undefined,
  system: readonly string[] = systemLanguages()
): UiLocale {
  if (isUiLocale(pref)) return pref
  for (const tag of system) {
    const hit = matchUiLocale(tag)
    if (hit) return hit
  }
  return 'en'
}
