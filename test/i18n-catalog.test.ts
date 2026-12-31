import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  EN,
  UI_LOCALES,
  UI_LOCALE_NAMES,
  formatNumber,
  formatPercent,
  loadUiCatalog,
  matchUiLocale,
  resolveUiLocale,
  t,
  tHtml,
  useUiCatalog,
  type Catalog,
  type Message,
  type UiLocale
} from '../src/shared/i18n/index.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const i18nDir = path.join(root, 'src', 'shared', 'i18n')
const enDir = path.join(i18nDir, 'en')

const namespaces = fs
  .readdirSync(enDir)
  .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
  .map((f) => f.replace(/\.ts$/, ''))
  .sort()

const placeholders = (s: string): Set<string> =>
  new Set((String(s).match(/\{(\w+)\}/g) || []).map((p) => p.slice(1, -1)))
const isPlural = (m: unknown): m is Record<string, string> => Boolean(m && typeof m === 'object')
const forms = (m: Message): string[] => (isPlural(m) ? Object.values(m) : [m])

async function loadNs(locale: string, ns: string): Promise<Record<string, Message>> {
  const file = path.join(i18nDir, locale, `${ns}.ts`)
  const mod = await import(pathToFileURL(file).href)
  return mod.default as Record<string, Message>
}

test('English source catalog has valid prefixes, non-empty plain text, and valid plurals', async () => {
  const seen = new Set<string>()
  for (const ns of namespaces) {
    const messages = await loadNs('en', ns)
    for (const [key, message] of Object.entries(messages)) {
      assert.ok(key.startsWith(`${ns}.`), `en/${ns}.ts: "${key}" must start with "${ns}."`)
      assert.ok(!seen.has(key), `Duplicate key "${key}"`)
      seen.add(key)
      for (const f of forms(message)) {
        assert.ok(typeof f === 'string' && f.trim().length > 0, `en/${ns}.ts: "${key}" must be non-empty`)
      }
      assert.ok(!/<[a-z/][^>]*>/i.test(forms(message).join(' ')), `en/${ns}.ts: "${key}" must not contain HTML markup`)
      if (isPlural(message)) {
        assert.deepEqual(Object.keys(message).sort(), ['one', 'other'], `en/${ns}.ts: "${key}" must have exact keys one,other`)
        assert.ok(placeholders(message.other).has('count'), `en/${ns}.ts: "${key}".other must include {count}`)
      }
    }
  }
  assert.equal(seen.size, Object.keys(EN).length, 'en/index.ts must spread every namespace')
})

test('every non-English locale has full key, placeholder, and CLDR plural parity', async () => {
  const enByNs = new Map<string, Record<string, Message>>()
  for (const ns of namespaces) {
    enByNs.set(ns, await loadNs('en', ns))
  }

  for (const locale of UI_LOCALES.filter((l) => l !== 'en')) {
    const dir = path.join(i18nDir, locale)
    const indexSrc = fs.readFileSync(path.join(dir, 'index.ts'), 'utf8')
    assert.ok(!/from '\.\.\/en/.test(indexSrc), `${locale}/index.ts must not re-export English`)

    const rules = new Intl.PluralRules(locale)
    const allowed = new Set(rules.resolvedOptions().pluralCategories)
    const needed = new Set<string>(['other'])
    for (let n = 0; n <= 1000; n++) needed.add(rules.select(n))

    let same = 0
    let total = 0

    for (const ns of namespaces) {
      const file = path.join(dir, `${ns}.ts`)
      assert.ok(fs.existsSync(file), `${locale}/${ns}.ts must exist`)
      const messages = await loadNs(locale, ns)
      const english = enByNs.get(ns)!
      const missing = Object.keys(english).filter((k) => !(k in messages))
      const extra = Object.keys(messages).filter((k) => !(k in english))
      assert.deepEqual(missing, [], `${locale}/${ns}.ts missing keys: ${missing.slice(0, 10).join(', ')}`)
      assert.deepEqual(extra, [], `${locale}/${ns}.ts has extra keys: ${extra.slice(0, 10).join(', ')}`)

      for (const [key, en] of Object.entries(english)) {
        const tr = messages[key]
        assert.equal(isPlural(tr), isPlural(en), `${locale} ${key}: plural shape must match English`)
        for (const f of forms(tr)) {
          assert.ok(typeof f === 'string' && f.trim().length > 0, `${locale} ${key}: empty translation`)
        }
        assert.ok(!/<[a-z/][^>]*>/i.test(forms(tr).join(' ')), `${locale} ${key}: must not contain HTML markup`)

        const want = new Set(forms(en).flatMap((f) => [...placeholders(f)]))
        if (isPlural(tr)) {
          const have = Object.keys(tr).filter((c) => c !== 'zero')
          for (const c of needed) {
            assert.ok(have.includes(c), `${locale} ${key}: missing required CLDR plural category "${c}"`)
          }
          for (const c of have) {
            assert.ok(allowed.has(c as Intl.LDMLPluralRule), `${locale} ${key}: invalid CLDR plural category "${c}"`)
          }
          for (const [cat, f] of Object.entries(tr)) {
            const got = placeholders(f)
            for (const p of want) {
              if (p === 'count' && cat !== 'other' && cat !== 'many' && cat !== 'few') continue
              assert.ok(got.has(p), `${locale} ${key}.${cat}: missing placeholder {${p}}`)
            }
            for (const p of got) {
              assert.ok(want.has(p), `${locale} ${key}.${cat}: unexpected placeholder {${p}}`)
            }
          }
        } else {
          assert.deepEqual([...placeholders(tr)].sort(), [...want].sort(), `${locale} ${key}: placeholders mismatch`)
        }

        total += 1
        if (JSON.stringify(tr) === JSON.stringify(en) && /[a-z]{3}/.test(forms(en).join(' '))) {
          same += 1
        }
      }
    }

    const fullCatalog = await loadUiCatalog(locale as UiLocale)
    assert.equal(Object.keys(fullCatalog).length, Object.keys(EN).length, `${locale}/index.ts must spread every namespace`)
    assert.ok(
      same / total < 0.12,
      `${locale}: too many untranslated strings (${same}/${total} = ${((same / total) * 100).toFixed(1)}%)`
    )
  }
})

test('locale matching, system fallback, Intl formatting, and HTML escaping work', () => {
  assert.equal(resolveUiLocale('system', ['de-AT', 'en-US']), 'de')
  assert.equal(resolveUiLocale('system', ['sv-SE', 'fr-CA']), 'fr')
  assert.equal(resolveUiLocale('system', ['sv-SE']), 'en')
  assert.equal(resolveUiLocale('ja', ['de-DE']), 'ja')
  assert.equal(resolveUiLocale(undefined, []), 'en')
  assert.equal(matchUiLocale('zh-Hant-HK'), 'zh-TW')
  assert.equal(matchUiLocale('zh-HK'), 'zh-TW')
  assert.equal(matchUiLocale('zh-SG'), 'zh-CN')
  assert.equal(matchUiLocale('zh'), 'zh-CN')
  assert.equal(matchUiLocale('zh_TW'), 'zh-TW')
  assert.equal(matchUiLocale('pt-PT'), 'pt-BR')
  assert.equal(matchUiLocale('es-MX'), 'es')
  assert.equal(matchUiLocale('nonsense!'), null)
  assert.deepEqual(Object.keys(UI_LOCALE_NAMES), [...UI_LOCALES])

  useUiCatalog('de', EN as Catalog)
  assert.equal(formatNumber(1234.5), '1.234,5')
  assert.match(formatPercent(0.42), /42[\s\u00a0]%/)

  useUiCatalog('en', EN as Catalog)
  assert.equal(tHtml('common.copy'), 'Copy')
  assert.equal(t('common.updateReady', { version: '0.3.2' }), 'Byndery v0.3.2 is ready to install')
  assert.equal(t('nope.missing' as keyof typeof EN), 'nope.missing')
})

test('static index.html elements carry data-i18n coverage', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8')
  for (const key of ['workbench.searchFiles', 'workbench.explorer', 'workbench.openFolder', 'explorer.parentFolder']) {
    assert.ok(html.includes(key), `index.html should reference i18n key ${key}`)
  }
})
