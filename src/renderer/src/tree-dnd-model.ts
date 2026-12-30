// Pure drag-and-drop & tree path helpers (DOM/Tauri-free for direct unit testing).

import { dirname, normalize, relative } from '../../shared/paths.ts'

export interface DragTreeItem {
  path: string
  dir: boolean
}

export function normalizeTreePathKey(p: string, caseInsensitive: boolean): string {
  const n = normalize(p)
  return caseInsensitive ? n.toLowerCase() : n
}

export function sameTreePath(a: string, b: string, caseInsensitive: boolean): boolean {
  return normalizeTreePathKey(a, caseInsensitive) === normalizeTreePathKey(b, caseInsensitive)
}

/** True when `candidate` is equal to `ancestor` or strictly inside `ancestor`. */
export function isSelfOrDescendantPath(ancestor: string, candidate: string, caseInsensitive: boolean): boolean {
  if (sameTreePath(ancestor, candidate, caseInsensitive)) return true
  const a = normalize(ancestor)
  const c = normalize(candidate)
  const rel = relative(a, c)
  if (rel != null) return true
  if (caseInsensitive) {
    const aLower = a.toLowerCase()
    const cLower = c.toLowerCase()
    const prefix = aLower.endsWith('/') ? aLower : aLower + '/'
    return cLower.startsWith(prefix)
  }
  return false
}

/** Filters out duplicate paths and descendants whose ancestor directory is already included. */
export function filterTopLevelDragItems<T extends DragTreeItem>(items: readonly T[], caseInsensitive: boolean): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const item of items) {
    const key = normalizeTreePathKey(item.path, caseInsensitive)
    if (!key || seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  const dirPaths = unique.filter((it) => it.dir).map((it) => normalize(it.path))
  return unique.filter((it) => {
    const norm = normalize(it.path)
    return !dirPaths.some(
      (d) => !sameTreePath(d, norm, caseInsensitive) && isSelfOrDescendantPath(d, norm, caseInsensitive)
    )
  })
}

/** Filters raw path strings to deduplicated top-level paths (dropping nested children of included paths). */
export function filterTopLevelPaths(rawPaths: readonly string[], caseInsensitive: boolean): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of rawPaths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const norm = normalize(trimmed)
    const key = normalizeTreePathKey(norm, caseInsensitive)
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(norm)
  }
  return normalized.filter(
    (p) => !normalized.some((other) => !sameTreePath(other, p, caseInsensitive) && isSelfOrDescendantPath(other, p, caseInsensitive))
  )
}

/**
 * Validates whether `items` can be dropped into `targetDir` under `mode` ('move' | 'copy').
 * - Always rejects dropping any item onto itself or dropping a directory into its own descendant.
 * - For 'move', rejects a no-op where every item already lives directly in `targetDir`.
 * - For 'copy', allows dropping into the same parent folder (duplicates via auto-rename).
 */
export function canDropTreeItemsIntoDir(
  items: readonly DragTreeItem[],
  targetDir: string,
  mode: 'move' | 'copy',
  caseInsensitive: boolean
): boolean {
  if (!items.length || !targetDir) return false
  const target = normalize(targetDir)
  for (const item of items) {
    if (sameTreePath(item.path, target, caseInsensitive)) return false
    if (item.dir && isSelfOrDescendantPath(item.path, target, caseInsensitive)) return false
  }
  if (mode === 'copy') return true
  return items.some((item) => !sameTreePath(dirname(item.path), target, caseInsensitive))
}

/** Parses `file://` URIs from an HTML5 `text/uri-list` payload into normalized filesystem paths. */
export function parseUriListPaths(uriList: string): string[] {
  if (!uriList) return []
  return uriList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((uri) => {
      const m = /^file:\/\/([^/]*)(\/.*)$/i.exec(uri)
      if (!m) return ''
      try {
        const host = m[1]
        let p = decodeURIComponent(m[2])
        if (host && host.toLowerCase() !== 'localhost') {
          return normalize(`//${host}${p}`)
        }
        if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
        return normalize(p)
      } catch {
        return ''
      }
    })
    .filter(Boolean)
}
