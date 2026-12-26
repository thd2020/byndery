import { shellIconFor, type IconName } from '../icons'

const GENERIC_FONTS = new Set(['monospace', 'ui-monospace', 'sans-serif', 'serif', 'system-ui', 'cursive', 'fantasy'])

/** Formats a single font name or comma-separated CSS font stack safely. */
export function formatFontStackCss(raw: string, fallbacks: string[] = []): string {
  const parts = [
    ...raw
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean),
    ...fallbacks
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const f of parts) {
    const low = f.toLowerCase()
    if (seen.has(low)) continue
    seen.add(low)
    if (GENERIC_FONTS.has(low) || low.startsWith('var(')) {
      out.push(f)
    } else if (f.includes(' ') || !/^[a-z-]+$/i.test(f)) {
      out.push(`"${f.replace(/"/g, '\\"')}"`)
    } else {
      out.push(f)
    }
  }
  return out.join(', ')
}

/** Resolves profile icons including custom non-shell icons (`code`, `sparkle`, `package`). */
export function profileIconName(icon?: string, shellKind?: string): IconName {
  const k = (icon || '').trim()
  if (k === 'code' || k === 'sparkle' || k === 'package') return k
  if (k === 'bash' || k === 'terminal') return 'terminal'
  return shellIconFor(k || shellKind || 'terminal')
}
