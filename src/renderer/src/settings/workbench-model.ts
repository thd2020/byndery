// Pure, DOM-free state models for multi-selection FileTree and VS Code-parity
// Editor tab ordering, preview promotion, pinning, batch close, and closed-editor history.

export interface TreeRowItem {
  path: string
  dir: boolean
}

export interface TreeOpenRequest {
  path: string
  pin: boolean
  preserveFocus?: boolean
}

export class TreeSelectionModel {
  private readonly keyOf: (path: string) => string
  private selectedMap = new Map<string, string>()
  private primary: string | null = null
  private anchor: string | null = null

  constructor(caseInsensitive = false) {
    this.keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p)
  }

  get primaryPath(): string | null {
    return this.primary
  }

  get anchorPath(): string | null {
    return this.anchor
  }

  get size(): number {
    return this.selectedMap.size
  }

  get selectedPaths(): string[] {
    return [...this.selectedMap.values()]
  }

  isSelected(path: string): boolean {
    return this.selectedMap.has(this.keyOf(path))
  }

  clear(): void {
    this.selectedMap.clear()
    this.primary = null
    this.anchor = null
  }

  selectOnly(path: string | null): void {
    this.selectedMap.clear()
    if (!path) {
      this.primary = null
      this.anchor = null
      return
    }
    this.selectedMap.set(this.keyOf(path), path)
    this.primary = path
    this.anchor = path
  }

  /**
   * Plain click on a row: resets selection to `{ row.path }`, sets anchor,
   * and returns `{ path, pin: false }` if the row is a file.
   */
  plainClick(row: TreeRowItem): TreeOpenRequest | null {
    this.selectOnly(row.path)
    if (row.dir) return null
    return { path: row.path, pin: false }
  }

  /**
   * Ctrl+Click (Cmd+Click on macOS): toggles `row.path` in selection,
   * updates anchor, and when a file is newly added/selected emits
   * `{ path, pin: true, preserveFocus: true }` so every Ctrl+Clicked file
   * opens immediately as its own kept-open tab while keeping tree focus.
   */
  toggleClick(row: TreeRowItem): { added: boolean; open: TreeOpenRequest | null } {
    const key = this.keyOf(row.path)
    this.anchor = row.path
    if (this.selectedMap.has(key)) {
      this.selectedMap.delete(key)
      if (this.primary && this.keyOf(this.primary) === key) {
        const remaining = [...this.selectedMap.values()]
        this.primary = remaining.length > 0 ? remaining[remaining.length - 1] : null
      }
      return { added: false, open: null }
    }
    this.selectedMap.set(key, row.path)
    this.primary = row.path
    const open = row.dir ? null : { path: row.path, pin: true, preserveFocus: true }
    return { added: true, open }
  }

  /**
   * Shift+Click (or Shift+Arrow): selects the contiguous range of visible rows
   * between `anchorPath` (or `primaryPath`) and `targetPath`.
   */
  rangeSelect(visibleRows: readonly TreeRowItem[], targetPath: string): string[] {
    if (visibleRows.length === 0) return []
    const targetKey = this.keyOf(targetPath)
    const targetIdx = visibleRows.findIndex((r) => this.keyOf(r.path) === targetKey)
    if (targetIdx < 0) {
      this.selectOnly(targetPath)
      return this.selectedPaths
    }

    const anchorCandidate = this.anchor ?? this.primary
    let anchorIdx = anchorCandidate
      ? visibleRows.findIndex((r) => this.keyOf(r.path) === this.keyOf(anchorCandidate))
      : -1
    if (anchorIdx < 0) {
      anchorIdx = targetIdx
      this.anchor = visibleRows[targetIdx].path
    } else if (!this.anchor) {
      this.anchor = visibleRows[anchorIdx].path
    }

    const lo = Math.min(anchorIdx, targetIdx)
    const hi = Math.max(anchorIdx, targetIdx)
    this.selectedMap.clear()
    for (let i = lo; i <= hi; i++) {
      const p = visibleRows[i].path
      this.selectedMap.set(this.keyOf(p), p)
    }
    this.primary = visibleRows[targetIdx].path
    return this.selectedPaths
  }

  selectAll(visibleRows: readonly TreeRowItem[]): string[] {
    this.selectedMap.clear()
    for (const r of visibleRows) {
      this.selectedMap.set(this.keyOf(r.path), r.path)
    }
    if (!this.primary && visibleRows.length > 0) {
      this.primary = visibleRows[0].path
    }
    if (!this.anchor && this.primary) {
      this.anchor = this.primary
    }
    return this.selectedPaths
  }

  /** Escape collapses multi-selection to the single primary item. */
  collapseToPrimary(): boolean {
    if (this.selectedMap.size <= 1) return false
    const keep = this.primary ?? [...this.selectedMap.values()][0] ?? null
    this.selectOnly(keep)
    return true
  }

  /** Returns selected rows in visible tree order (falling back to insertion order for off-tree items). */
  orderedSelectedItems(visibleRows: readonly TreeRowItem[]): TreeRowItem[] {
    if (this.selectedMap.size === 0) return []
    const out: TreeRowItem[] = []
    const seen = new Set<string>()
    for (const r of visibleRows) {
      const k = this.keyOf(r.path)
      if (this.selectedMap.has(k)) {
        out.push(r)
        seen.add(k)
      }
    }
    for (const [k, p] of this.selectedMap) {
      if (!seen.has(k)) {
        out.push({ path: p, dir: false })
      }
    }
    return out
  }

  selectedFilesInOrder(visibleRows: readonly TreeRowItem[]): string[] {
    return this.orderedSelectedItems(visibleRows)
      .filter((r) => !r.dir)
      .map((r) => r.path)
  }
}

// ============================================================================
// VS Code Tab State Machine Helpers
// ============================================================================

export interface TabModelItem {
  id: number
  path: string
  preview: boolean
  pinned: boolean
  dirty: boolean
  isDiff?: boolean
  hasWait?: boolean
  untitled?: boolean
}

export interface ClosedEditorRecord {
  path: string
  line?: number
  col?: number
  pinned: boolean
  modeId?: string
  virtualUri?: string
}

/**
 * Crucial VS Code + Ctrl+Click Preview Promotion Rule:
 * Whenever a tab is opened with `pin: true` (e.g. user single-clicked File A
 * as preview, then Ctrl+Clicked File B), promote any existing preview tab to
 * kept-open (`preview = false`) FIRST so BOTH File A and File B remain open!
 */
export function promotePreviewTabs<T extends { preview: boolean }>(tabs: readonly T[]): T[] {
  const promoted: T[] = []
  for (const t of tabs) {
    if (t.preview) {
      t.preview = false
      promoted.push(t)
    }
  }
  return promoted
}

export function countPinnedTabs<T extends { pinned: boolean }>(tabs: readonly T[]): number {
  let n = 0
  for (const t of tabs) {
    if (t.pinned) n++
  }
  return n
}

/**
 * Finds an existing replaceable preview tab when opening a new `preview: true` tab.
 * Never replaces pinned tabs, dirty tabs, diff tabs, or --wait tabs.
 */
export function findReplaceablePreviewIndex<T extends TabModelItem>(tabs: readonly T[]): number {
  return tabs.findIndex((t) => t.preview && !t.pinned && !t.dirty && !t.isDiff && !t.hasWait)
}

/**
 * Pins `target` (`pinned = true, preview = false`) and moves it to the end of
 * the left pinned group `[0 .. pinnedCount - 1]`. Returns the new index.
 */
export function pinTabInList<T extends { pinned: boolean; preview: boolean }>(
  tabs: T[],
  target: T
): number {
  const curIdx = tabs.indexOf(target)
  if (curIdx < 0) return -1
  target.preview = false
  if (target.pinned) return curIdx

  tabs.splice(curIdx, 1)
  const insertAt = countPinnedTabs(tabs)
  target.pinned = true
  tabs.splice(insertAt, 0, target)
  return insertAt
}

/**
 * Unpins `target` (`pinned = false`) and places it at the start of the unpinned
 * group right after remaining pinned tabs. Returns the new index.
 */
export function unpinTabInList<T extends { pinned: boolean; preview: boolean }>(
  tabs: T[],
  target: T
): number {
  const curIdx = tabs.indexOf(target)
  if (curIdx < 0) return -1
  if (!target.pinned) return curIdx

  tabs.splice(curIdx, 1)
  target.pinned = false
  const insertAt = countPinnedTabs(tabs)
  tabs.splice(insertAt, 0, target)
  return insertAt
}

/**
 * Reorders `tabs` via drag-and-drop while keeping pinned tabs strictly inside
 * the left pinned zone and unpinned tabs strictly inside the right unpinned zone.
 */
export function reorderTabInZone<T extends { pinned: boolean }>(
  tabs: T[],
  fromIndex: number,
  toIndex: number
): number {
  if (fromIndex < 0 || fromIndex >= tabs.length) return fromIndex
  const item = tabs[fromIndex]
  const pinnedTotal = countPinnedTabs(tabs)
  const minIdx = item.pinned ? 0 : pinnedTotal
  const maxIdx = item.pinned ? Math.max(0, pinnedTotal - 1) : tabs.length - 1
  const clampedTo = Math.max(minIdx, Math.min(maxIdx, toIndex))
  if (clampedTo === fromIndex) return fromIndex
  tabs.splice(fromIndex, 1)
  tabs.splice(clampedTo, 0, item)
  return clampedTo
}

export type BatchCloseKind = 'others' | 'right' | 'left' | 'saved' | 'all'

/**
 * Computes which tabs should be closed for VS Code batch tab close actions.
 * Pinned tabs (`pinned: true`) are ALWAYS skipped by `Close Others`,
 * `Close to the Right`, `Close to the Left`, `Close Saved`, and `Close All`.
 */
export function selectTabsForBatchClose<T extends { pinned: boolean; dirty?: boolean }>(
  tabs: readonly T[],
  kind: BatchCloseKind,
  anchor?: T,
  isDirty: (tab: T) => boolean = (t) => !!t.dirty
): T[] {
  const anchorIdx = anchor ? tabs.indexOf(anchor) : -1
  return tabs.filter((t, idx) => {
    if (t.pinned) return false
    switch (kind) {
      case 'others':
        return t !== anchor
      case 'right':
        return anchorIdx >= 0 && idx > anchorIdx
      case 'left':
        return anchorIdx >= 0 && idx < anchorIdx
      case 'saved':
        return !isDirty(t)
      case 'all':
        return true
    }
  })
}

export class ClosedEditorsStack {
  private readonly stack: ClosedEditorRecord[] = []
  private readonly maxEntries: number

  constructor(maxEntries = 30) {
    this.maxEntries = maxEntries
  }

  get length(): number {
    return this.stack.length
  }

  get isEmpty(): boolean {
    return this.stack.length === 0
  }

  peek(): ClosedEditorRecord | undefined {
    return this.stack[this.stack.length - 1]
  }

  push(record: ClosedEditorRecord, caseInsensitive = false): void {
    const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p)
    const targetKey = keyOf(record.virtualUri || record.path)
    if (!targetKey) return
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const existingKey = keyOf(this.stack[i].virtualUri || this.stack[i].path)
      if (existingKey === targetKey) {
        this.stack.splice(i, 1)
      }
    }
    this.stack.push({ ...record })
    while (this.stack.length > this.maxEntries) {
      this.stack.shift()
    }
  }

  pop(): ClosedEditorRecord | undefined {
    return this.stack.pop()
  }

  clear(): void {
    this.stack.length = 0
  }
}
