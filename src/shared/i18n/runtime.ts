/**
 * Lightweight, type-safe i18n runtime for Byndery.
 *
 * English ships eagerly as the canonical source catalog; every other locale is
 * lazy-loaded on demand via Vite dynamic `import()` so each window only loads
 * the active language. Plurals use `Intl.PluralRules` (CLDR categories) and
 * numbers, bytes, dates, relative times, and lists go through `Intl`.
 *
 * Messages are plain text with `{name}` placeholders and never embed HTML.
 */

import { EN, type MessageKey } from './en/index.ts'
import {
  UI_LOCALES,
  asUiLanguagePref,
  isUiLocale,
  resolveUiLocale,
  systemLanguages,
  type UiLanguagePref,
  type UiLocale
} from './locales.ts'

export type PluralForms = {
  zero?: string
  one?: string
  two?: string
  few?: string
  many?: string
  other: string
}
export type Message = string | PluralForms
export type Catalog = Record<MessageKey, Message>
export type MessageParams = Record<string, string | number | RawHtml>
export type { MessageKey }

/** Explicit HTML snippet inserted unescaped by `tHtml()`. */
export class RawHtml {
  readonly html: string
  constructor(html: string) {
    this.html = html
  }
  toString(): string {
    return this.html
  }
}
export const rawHtml = (html: string): RawHtml => new RawHtml(html)

const LOADERS: Record<Exclude<UiLocale, 'en'>, () => Promise<{ default: Catalog }>> = {
  'zh-CN': () => import('./zh-CN/index.ts'),
  'zh-TW': () => import('./zh-TW/index.ts'),
  ja: () => import('./ja/index.ts'),
  ko: () => import('./ko/index.ts'),
  es: () => import('./es/index.ts'),
  fr: () => import('./fr/index.ts'),
  de: () => import('./de/index.ts'),
  ru: () => import('./ru/index.ts'),
  'pt-BR': () => import('./pt-BR/index.ts')
}

let current: UiLocale = 'en'
let currentPref: UiLanguagePref = 'system'
let catalog: Partial<Record<MessageKey, Message>> = EN
const loaded = new Map<UiLocale, Catalog>([['en', EN as Catalog]])
const listeners = new Set<(locale: UiLocale) => void>()
let plural: Intl.PluralRules | null = null
let numbers: Intl.NumberFormat | null = null

/** Active UI locale currently displayed. */
export function uiLocale(): UiLocale {
  return current
}

/** Stored preference (`'system'` or explicit locale). */
export function uiLanguagePref(): UiLanguagePref {
  return currentPref
}

/** Load a locale's catalog without switching to it. */
export async function loadUiCatalog(locale: UiLocale): Promise<Catalog> {
  const have = loaded.get(locale)
  if (have) return have
  if (locale === 'en') return EN as Catalog
  const mod = await LOADERS[locale]()
  loaded.set(locale, mod.default)
  return mod.default
}

/**
 * Switch the active interface locale, update `<html lang>`, translate static
 * `[data-i18n]` elements on `document`, and notify subscribers in place.
 */
export async function setUiLocale(locale: string): Promise<UiLocale> {
  const next: UiLocale = isUiLocale(locale) ? locale : 'en'
  let messages: Catalog
  try {
    messages = await loadUiCatalog(next)
  } catch {
    messages = EN as Catalog
  }
  const resolved: UiLocale = loaded.has(next) ? next : 'en'
  const changed = resolved !== current
  current = resolved
  catalog = messages
  plural = null
  numbers = null
  if (typeof document !== 'undefined') {
    if (document.documentElement) document.documentElement.lang = current
    translateDom(document)
  }
  if (changed) {
    for (const fn of Array.from(listeners)) {
      try {
        fn(current)
      } catch {
        // Keep other locale subscribers updating cleanly.
      }
    }
  }
  return current
}

/** Resolve a `general.language` preference (`'system'` or locale) and apply it. */
export async function applyLanguagePref(
  pref: UiLanguagePref | string | undefined,
  system: readonly string[] = systemLanguages()
): Promise<UiLocale> {
  currentPref = asUiLanguagePref(pref)
  return setUiLocale(resolveUiLocale(currentPref, system))
}

/** Install an already-loaded catalog synchronously (for unit tests). */
export function useUiCatalog(locale: UiLocale, messages: Catalog): void {
  loaded.set(locale, messages)
  current = locale
  catalog = messages
  plural = null
  numbers = null
}

/** Subscribe to live locale changes; returns an unsubscribe function. */
export function onUiLocaleChange(fn: (locale: UiLocale) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function pluralRules(): Intl.PluralRules {
  return (plural ||= new Intl.PluralRules(current))
}

function numberFormat(): Intl.NumberFormat {
  return (numbers ||= new Intl.NumberFormat(current))
}

function pick(message: Message, params?: MessageParams): string {
  if (typeof message === 'string') return message
  const count = Number(params?.count)
  const n = Number.isFinite(count) ? count : 0
  if (n === 0 && message.zero !== undefined) return message.zero
  const form = pluralRules().select(n) as keyof PluralForms
  return message[form] ?? message.other
}

function fill(text: string, params: MessageParams | undefined, escape: boolean): string {
  const body = escape ? escapeHtml(text) : text
  if (!params) return body
  return body.replace(/\{(\w+)\}/g, (whole, name: string) => {
    if (!(name in params)) return whole
    const v = params[name]
    if (v instanceof RawHtml) return v.html
    const s = typeof v === 'number' ? numberFormat().format(v) : String(v)
    return escape ? escapeHtml(s) : s
  })
}

/** Plain-text localized message for `key`, falling back to English then the key itself. */
export function t(key: MessageKey, params?: MessageParams): string {
  const message = catalog[key] ?? EN[key]
  if (message === undefined) return key
  return fill(pick(message as Message, params), params, false)
}

/** HTML-escaped localized message for `key`; `RawHtml` params are inserted unescaped. */
export function tHtml(key: MessageKey, params?: MessageParams): string {
  const message = catalog[key] ?? EN[key]
  if (message === undefined) return escapeHtml(key)
  return fill(pick(message as Message, params), params, true)
}

/** Runtime check for dynamic keys built from data. */
export function hasMessage(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(EN, key)
}

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ---------- Intl formatters ----------

export function formatNumber(n: number, options?: Intl.NumberFormatOptions): string {
  return options ? new Intl.NumberFormat(current, options).format(n) : numberFormat().format(n)
}

export function formatPercent(fraction: number, maximumFractionDigits = 0): string {
  return new Intl.NumberFormat(current, { style: 'percent', maximumFractionDigits }).format(fraction)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${formatNumber(Math.round(bytes))} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let idx = 0
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx++
  }
  const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
  return `${formatNumber(v, { maximumFractionDigits: digits })} ${units[idx]}`
}

export function formatDate(
  date: Date | number,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }
): string {
  return new Intl.DateTimeFormat(current, options).format(date)
}

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  numeric: 'auto' | 'always' = 'auto'
): string {
  return new Intl.RelativeTimeFormat(current, { numeric }).format(value, unit)
}

type ListFormatCtor = new (
  locale: string,
  options: { type: 'conjunction' | 'disjunction' | 'unit'; style?: 'long' | 'short' | 'narrow' }
) => { format(items: string[]): string }

export function formatList(
  items: string[],
  type: 'conjunction' | 'disjunction' | 'unit' = 'conjunction'
): string {
  const ListFormat = (Intl as unknown as { ListFormat?: ListFormatCtor }).ListFormat
  if (!ListFormat) return items.join(', ')
  return new ListFormat(current, { type }).format(items)
}

export function languageDisplayName(code: string): string {
  const Names = (
    Intl as unknown as {
      DisplayNames?: new (l: string[], o: { type: 'language' }) => { of(c: string): string | undefined }
    }
  ).DisplayNames
  if (!Names || !code) return code
  try {
    return new Names([current], { type: 'language' }).of(code) || code
  } catch {
    return code
  }
}

// ---------- Static DOM translation ----------

/**
 * Translates static HTML elements marked with `data-i18n="key"` (textContent)
 * and/or `data-i18n-attr="title:key; aria-label:key2"` (attributes).
 */
export function translateDom(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n || ''
    if (hasMessage(key)) el.textContent = t(key)
  })
  root.querySelectorAll<HTMLElement>('[data-i18n-attr]').forEach((el) => {
    for (const pair of (el.dataset.i18nAttr || '').split(';')) {
      const colon = pair.indexOf(':')
      if (colon <= 0) continue
      const attr = pair.slice(0, colon).trim()
      const key = pair.slice(colon + 1).trim()
      if (attr && key && hasMessage(key)) el.setAttribute(attr, t(key))
    }
  })
}

export const ALL_UI_LOCALES = UI_LOCALES
