import './git-panel.css'

import type {
  GitBranchInfo,
  GitCode,
  GitCommitFile,
  GitCommitInfo,
  GitFileEntry,
  GitOperationState,
  GitStashEntry,
  GitState,
  SessionChange
} from '../../shared/api'
import { basename, dirname, join, normalize, relative } from '../../shared/paths'
import { api, h, isMac } from './bridge'
import { anchorFromElement, popupMenu, type RichMenuItem } from './context-menu'
import { fileIconFor, svgIcon } from './icons'
import { revealInOsLabel } from './pathbar'
import { showToast } from './toast'

export interface GitPanelDiffRequest {
  tabName: string
  filePath: string
  originalText: string
  proposedText: string
  source: 'git' | 'session'
  editable?: boolean
  staged?: boolean
  gitRoot?: string
  gitRelPath?: string
  leftLabel?: string
  rightLabel?: string
}

export interface GitPanelOptions {
  getConfirmDiscard?: () => boolean
  onOpenDiff?: (req: GitPanelDiffRequest) => void
  onOpenFile?: (path: string, pin?: boolean) => void
  onGitMutated?: () => void
  onResetBaseline?: () => void
  onCountChange?: (count: number) => void
  onConfirmDiscard?: (title: string, detail: string) => Promise<boolean>
}

export interface BranchSwitcherPopoverOptions {
  anchorEl: HTMLElement
  gitRoot: string
  currentBranch: string | null
  preferAbove?: boolean
  align?: 'left' | 'right'
  onGitMutated?: () => void
  onOpenSourceControl?: () => void
}

type SectionKey = 'conflicts' | 'staged' | 'changes' | 'session' | 'commits' | 'branches' | 'stashes'
type FileViewMode = 'list' | 'tree'

const COMMIT_PAGE_SIZE = 60

const GRAPH_COLORS = [
  'var(--accent)',
  'var(--info)',
  '#a855f7',
  'var(--warn)',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#84cc16'
]

const OPERATION_LABELS: Record<GitOperationState, string> = {
  merging: 'MERGING',
  rebasing: 'REBASING',
  'cherry-picking': 'CHERRY-PICKING',
  reverting: 'REVERTING',
  bisecting: 'BISECTING'
}

const pathKey = (p: string): string => {
  const n = normalize(p)
  return api.platform === 'win32' ? n.toLowerCase() : n
}

function miniIcon(kind: 'minus' | 'tree' | 'list' | 'fetch' | 'unstage', cls = 'ic'): SVGSVGElement {
  const t = document.createElement('template')
  let body = ''
  switch (kind) {
    case 'minus':
    case 'unstage':
      body = '<line x1="5" y1="12" x2="19" y2="12"/>'
      break
    case 'tree':
      body =
        '<path d="M5 4v14a2 2 0 0 0 2 2h4"/><path d="M5 10h6"/><rect x="11" y="7" width="8" height="5" rx="1"/><rect x="11" y="16" width="8" height="5" rx="1"/>'
      break
    case 'list':
      body =
        '<line x1="8" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="8" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/>'
      break
    case 'fetch':
      body =
        '<path d="M12 4v11"/><polyline points="7 10 12 15 17 10"/><path d="M4 19h16"/>'
      break
  }
  t.innerHTML = `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

function formatRelativeTime(timestampSec: number): string {
  if (!timestampSec || !Number.isFinite(timestampSec)) return ''
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - timestampSec)
  if (diffSec < 60) return 'now'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h`
  const days = Math.floor(hrs / 24)
  if (days < 14) return `${days}d`
  const weeks = Math.floor(days / 7)
  if (weeks < 9) return `${weeks}w`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  const years = Math.floor(days / 365)
  return `${years}y`
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err ?? 'Unknown error')
}

function normalizeCheckoutTarget(branch: GitBranchInfo): string {
  return branch.name
}

// ============================================================================
// Multi-Lane SVG Commit Graph Layout
// ============================================================================

interface LaneSlot {
  oid: string
  colorIdx: number
}

interface GraphRowLayout {
  col: number
  color: string
  maxCol: number
  hasTop: boolean
  hasBottom: boolean
  passThrough: { col: number; color: string }[]
  inCurves: { fromCol: number; toCol: number; color: string }[]
  outCurves: { fromCol: number; toCol: number; color: string }[]
  isMerge: boolean
  isHead: boolean
}

function computeCommitGraph(commits: GitCommitInfo[]): GraphRowLayout[] {
  const lanes: (LaneSlot | null)[] = []
  let nextColor = 0
  const out: GraphRowLayout[] = []

  const colorAt = (idx: number): string => GRAPH_COLORS[idx % GRAPH_COLORS.length]

  const allocLane = (oid: string, colorIdx: number): number => {
    const emptyIdx = lanes.findIndex((s) => s === null)
    if (emptyIdx >= 0) {
      lanes[emptyIdx] = { oid, colorIdx }
      return emptyIdx
    }
    lanes.push({ oid, colorIdx })
    return lanes.length - 1
  }

  for (const commit of commits) {
    const matching: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i]?.oid === commit.oid) matching.push(i)
    }

    let col: number
    let colorIdx: number
    let hasTop = false
    const inCurves: { fromCol: number; toCol: number; color: string }[] = []

    if (matching.length > 0) {
      col = matching[0]
      colorIdx = lanes[col]!.colorIdx
      hasTop = true
      for (let m = 1; m < matching.length; m++) {
        const extra = matching[m]
        inCurves.push({ fromCol: extra, toCol: col, color: colorAt(lanes[extra]!.colorIdx) })
        lanes[extra] = null
      }
    } else {
      colorIdx = nextColor++
      col = allocLane(commit.oid, colorIdx)
      hasTop = false
    }

    const color = colorAt(colorIdx)
    const passThrough: { col: number; color: string }[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (i !== col && lanes[i] !== null) {
        passThrough.push({ col: i, color: colorAt(lanes[i]!.colorIdx) })
      }
    }

    const parents = commit.parents ?? []
    let hasBottom = false
    const outCurves: { fromCol: number; toCol: number; color: string }[] = []

    if (parents.length === 0) {
      lanes[col] = null
    } else {
      const p0 = parents[0]
      const existingP0 = lanes.findIndex((s, idx) => idx !== col && s?.oid === p0)
      if (existingP0 >= 0) {
        outCurves.push({ fromCol: col, toCol: existingP0, color })
        lanes[col] = null
        hasBottom = false
      } else {
        lanes[col] = { oid: p0, colorIdx }
        hasBottom = true
      }

      for (let pIdx = 1; pIdx < parents.length; pIdx++) {
        const pk = parents[pIdx]
        const existingPk = lanes.findIndex((s) => s?.oid === pk)
        if (existingPk >= 0) {
          outCurves.push({ fromCol: col, toCol: existingPk, color: colorAt(lanes[existingPk]!.colorIdx) })
        } else {
          const newColor = nextColor++
          const newCol = allocLane(pk, newColor)
          outCurves.push({ fromCol: col, toCol: newCol, color: colorAt(newColor) })
        }
      }
    }

    let maxCol = col
    for (const p of passThrough) if (p.col > maxCol) maxCol = p.col
    for (const c of inCurves) {
      if (c.fromCol > maxCol) maxCol = c.fromCol
      if (c.toCol > maxCol) maxCol = c.toCol
    }
    for (const c of outCurves) {
      if (c.fromCol > maxCol) maxCol = c.fromCol
      if (c.toCol > maxCol) maxCol = c.toCol
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()

    const isHead = (commit.refs ?? []).some((r) => r === 'HEAD' || r.startsWith('HEAD ->'))
    out.push({
      col,
      color,
      maxCol,
      hasTop,
      hasBottom,
      passThrough,
      inCurves,
      outCurves,
      isMerge: parents.length > 1,
      isHead
    })
  }

  return out
}

function renderGraphSvg(layout: GraphRowLayout, rowHeight = 40): SVGSVGElement {
  const laneW = 11
  const padL = 8
  const padR = 6
  const width = padL + (Math.min(layout.maxCol, 7) + 1) * laneW + padR
  const cy = Math.round(rowHeight / 2)
  const laneX = (c: number): number => padL + Math.min(c, 7) * laneW

  const parts: string[] = []

  // Pass-through rails
  for (const p of layout.passThrough) {
    const x = laneX(p.col)
    parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${rowHeight}" stroke="${p.color}" stroke-width="1.6" stroke-opacity="0.72"/>`)
  }

  const cx = laneX(layout.col)

  // Incoming merge curves (top -> commit center)
  for (const curve of layout.inCurves) {
    const x1 = laneX(curve.fromCol)
    const x2 = laneX(curve.toCol)
    parts.push(
      `<path d="M ${x1} 0 C ${x1} ${(cy * 0.65).toFixed(1)}, ${x2} ${(cy * 0.35).toFixed(1)}, ${x2} ${cy}" fill="none" stroke="${curve.color}" stroke-width="1.6" stroke-linecap="round"/>`
    )
  }

  // Outgoing branch / merge curves (commit center -> bottom)
  for (const curve of layout.outCurves) {
    const x1 = laneX(curve.fromCol)
    const x2 = laneX(curve.toCol)
    const dy = rowHeight - cy
    parts.push(
      `<path d="M ${x1} ${cy} C ${x1} ${(cy + dy * 0.65).toFixed(1)}, ${x2} ${(cy + dy * 0.35).toFixed(1)}, ${x2} ${rowHeight}" fill="none" stroke="${curve.color}" stroke-width="1.6" stroke-linecap="round"/>`
    )
  }

  // Commit's own vertical segments
  if (layout.hasTop) {
    parts.push(`<line x1="${cx}" y1="0" x2="${cx}" y2="${cy}" stroke="${layout.color}" stroke-width="1.75"/>`)
  }
  if (layout.hasBottom) {
    parts.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${rowHeight}" stroke="${layout.color}" stroke-width="1.75"/>`)
  }

  // Commit node circle
  if (layout.isHead) {
    parts.push(`<circle cx="${cx}" cy="${cy}" r="5.5" fill="${layout.color}" fill-opacity="0.22"/>`)
    parts.push(`<circle cx="${cx}" cy="${cy}" r="3.4" fill="${layout.color}" stroke="var(--bg-chrome)" stroke-width="1.2"/>`)
  } else if (layout.isMerge) {
    parts.push(`<circle cx="${cx}" cy="${cy}" r="3.6" fill="var(--bg-chrome)" stroke="${layout.color}" stroke-width="1.8"/>`)
  } else {
    parts.push(`<circle cx="${cx}" cy="${cy}" r="3.1" fill="${layout.color}"/>`)
  }

  const tpl = document.createElement('template')
  tpl.innerHTML = `<svg class="gp-graph-svg" width="${width}" height="${rowHeight}" viewBox="0 0 ${width} ${rowHeight}" aria-hidden="true">${parts.join('')}</svg>`
  return tpl.content.firstElementChild as SVGSVGElement
}

function classifyRef(raw: string): { label: string; cls: string } {
  const s = raw.trim()
  if (s.startsWith('HEAD -> ')) {
    return { label: s.slice(8).trim(), cls: 'gp-ref-head' }
  }
  if (s === 'HEAD') {
    return { label: 'HEAD', cls: 'gp-ref-head' }
  }
  if (s.startsWith('tag: ')) {
    return { label: s.slice(5).trim(), cls: 'gp-ref-tag' }
  }
  if (s.includes('/')) {
    return { label: s, cls: 'gp-ref-remote' }
  }
  return { label: s, cls: 'gp-ref-local' }
}

// ============================================================================
// Folder Tree Builder for Tree View Mode
// ============================================================================

interface FileTreeNode<T> {
  name: string
  fullPath: string
  dirs: Map<string, FileTreeNode<T>>
  files: T[]
}

function buildCompactTree<T extends { relPath: string }>(items: T[]): FileTreeNode<T> {
  const root: FileTreeNode<T> = { name: '', fullPath: '', dirs: new Map(), files: [] }
  for (const item of items) {
    const parts = item.relPath.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push(item)
      continue
    }
    let cur = root
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      acc = acc ? `${acc}/${seg}` : seg
      let child = cur.dirs.get(seg)
      if (!child) {
        child = { name: seg, fullPath: acc, dirs: new Map(), files: [] }
        cur.dirs.set(seg, child)
      }
      cur = child
    }
    cur.files.push(item)
  }

  const compact = (node: FileTreeNode<T>): void => {
    for (const child of node.dirs.values()) compact(child)
    if (node !== root) {
      while (node.files.length === 0 && node.dirs.size === 1) {
        const only = [...node.dirs.values()][0]
        node.name = `${node.name}/${only.name}`
        node.fullPath = only.fullPath
        node.dirs = only.dirs
        node.files = only.files
      }
    }
  }
  compact(root)
  return root
}

// ============================================================================
// Reusable Quick Branch Switcher Popover (shared by StatusBar & GitPanel)
// ============================================================================

let activeBranchPopoverCleanup: (() => void) | null = null

export function closeBranchSwitcherPopover(): void {
  activeBranchPopoverCleanup?.()
  activeBranchPopoverCleanup = null
}

export function openBranchSwitcherPopover(opts: BranchSwitcherPopoverOptions): void {
  closeBranchSwitcherPopover()

  const pop = h('div', 'sb-branch-popover')
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', 'Switch Git branch')
  pop.dataset.ownKeys = ''

  const searchWrap = h('div', 'sb-pop-search-wrap')
  const searchInput = h('input', 'sb-pop-search')
  searchInput.type = 'text'
  searchInput.placeholder = 'Filter or create branch…'
  searchInput.spellcheck = false
  searchInput.autocomplete = 'off'
  searchInput.dataset.ownKeys = ''
  searchWrap.append(svgIcon('search', 'ic'), searchInput)

  const listEl = h('div', 'sb-pop-list')
  listEl.setAttribute('role', 'listbox')

  const foot = h('div', 'sb-pop-foot')
  const createBtn = h('button', 'sb-pop-foot-btn')
  createBtn.type = 'button'
  createBtn.append(svgIcon('plus', 'ic'), h('span', '', 'New branch…'))

  const openScBtn = h('button', 'sb-pop-foot-btn')
  openScBtn.type = 'button'
  openScBtn.append(svgIcon('gitBranch', 'ic'), h('span', '', 'Source Control'))

  foot.append(createBtn)
  if (opts.onOpenSourceControl) foot.append(openScBtn)

  pop.append(searchWrap, listEl, foot)
  document.body.append(pop)

  const positionPopover = (): void => {
    const rect = opts.anchorEl.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const w = pop.offsetWidth || 296
    const hgt = pop.offsetHeight || 280

    let x = opts.align === 'right' ? rect.right - w : rect.left
    x = Math.max(8, Math.min(x, vw - w - 8))

    let y = opts.preferAbove !== false ? rect.top - hgt - 6 : rect.bottom + 6
    if (y < 8) y = Math.min(vh - hgt - 8, rect.bottom + 6)
    if (y + hgt > vh - 8) y = Math.max(8, rect.top - hgt - 6)

    pop.style.left = `${Math.round(x)}px`
    pop.style.top = `${Math.round(y)}px`
  }

  let closed = false
  let branches: GitBranchInfo[] = []
  let loading = true
  let creatingMode = false
  let busy = false
  let flatActions: { el: HTMLButtonElement; run: () => void }[] = []
  let activeIdx = 0

  const close = (): void => {
    if (closed) return
    closed = true
    if (activeBranchPopoverCleanup === close) activeBranchPopoverCleanup = null
    window.removeEventListener('pointerdown', onOutside, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('resize', close)
    window.removeEventListener('blur', close)
    pop.remove()
  }
  activeBranchPopoverCleanup = close

  const onOutside = (e: PointerEvent): void => {
    if (e.target instanceof Node && (pop.contains(e.target) || opts.anchorEl.contains(e.target))) return
    close()
  }

  const updateActiveRow = (idx: number): void => {
    if (!flatActions.length) {
      activeIdx = -1
      return
    }
    activeIdx = ((idx % flatActions.length) + flatActions.length) % flatActions.length
    for (let i = 0; i < flatActions.length; i++) {
      flatActions[i].el.classList.toggle('is-active', i === activeIdx)
    }
    flatActions[activeIdx]?.el.scrollIntoView({ block: 'nearest' })
  }

  const doCheckout = async (target: string, createNew = false): Promise<void> => {
    const trimmed = target.trim()
    if (!trimmed || busy) return
    busy = true
    try {
      await api.git.checkout(opts.gitRoot, trimmed, createNew)
      showToast(createNew ? `Created & switched to ${trimmed}` : `Switched to ${trimmed}`, 'success', {
        durationMs: 2200
      })
      close()
      opts.onGitMutated?.()
      window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
    } catch (err) {
      busy = false
      showToast(`Could not switch to ${trimmed}`, 'error', { detail: errorMessage(err) })
    }
  }

  const renderList = (): void => {
    listEl.replaceChildren()
    flatActions = []

    if (loading) {
      listEl.append(h('div', 'sb-pop-empty', 'Loading branches…'))
      positionPopover()
      return
    }

    const q = searchInput.value.trim()
    const qLower = q.toLowerCase()

    if (creatingMode) {
      const candidate = q
      const btn = h('button', 'sb-pop-item is-active')
      btn.type = 'button'
      btn.append(svgIcon('plus', 'ic'))
      const main = h('div', 'sb-pop-item-main')
      main.append(
        h('span', 'sb-pop-item-name', candidate ? `Create & checkout "${candidate}"` : 'Type a new branch name…'),
        h('span', 'sb-pop-item-sub', 'Press Enter to create from current HEAD, Esc to cancel')
      )
      btn.append(main)
      const run = (): void => {
        if (!searchInput.value.trim()) {
          searchInput.focus()
          return
        }
        void doCheckout(searchInput.value.trim(), true)
      }
      btn.addEventListener('click', run)
      flatActions.push({ el: btn, run })
      listEl.append(btn)
      activeIdx = 0
      positionPopover()
      return
    }

    const filtered = branches.filter((b) => !qLower || b.name.toLowerCase().includes(qLower))
    const locals = filtered.filter((b) => !b.remote)
    const remotes = filtered.filter((b) => b.remote)

    const exactExists = branches.some((b) => b.name.toLowerCase() === qLower)
    if (q && !exactExists && !/\s/.test(q)) {
      const createRow = h('button', 'sb-pop-item')
      createRow.type = 'button'
      createRow.append(svgIcon('plus', 'ic'))
      const main = h('div', 'sb-pop-item-main')
      main.append(
        h('span', 'sb-pop-item-name', `Create branch "${q}"`),
        h('span', 'sb-pop-item-sub', 'Checkout new branch from HEAD')
      )
      createRow.append(main)
      const run = (): void => void doCheckout(q, true)
      createRow.addEventListener('click', run)
      flatActions.push({ el: createRow, run })
      listEl.append(createRow)
    }

    const appendGroup = (title: string, items: GitBranchInfo[]): void => {
      if (!items.length) return
      listEl.append(h('div', 'sb-pop-group', title))
      for (const b of items) {
        const isCur = b.current || (!b.remote && b.name === opts.currentBranch)
        const btn = h('button', `sb-pop-item${isCur ? ' is-current' : ''}`)
        btn.type = 'button'
        btn.setAttribute('role', 'option')
        btn.setAttribute('aria-selected', String(isCur))
        btn.append(svgIcon(isCur ? 'check' : 'gitBranch', 'ic'))

        const main = h('div', 'sb-pop-item-main')
        main.append(h('span', 'sb-pop-item-name', b.name))
        if (b.subject) {
          main.append(h('span', 'sb-pop-item-sub', `${b.oid ? `${b.oid.slice(0, 7)} · ` : ''}${b.subject}`))
        }
        btn.append(main)

        const deltas: string[] = []
        if (b.ahead > 0) deltas.push(`↑${b.ahead}`)
        if (b.behind > 0) deltas.push(`↓${b.behind}`)
        if (deltas.length) {
          btn.append(h('span', 'sb-pop-item-delta', deltas.join(' ')))
        }

        const run = (): void => {
          if (isCur) {
            close()
            return
          }
          void doCheckout(normalizeCheckoutTarget(b), false)
        }
        btn.addEventListener('click', run)
        const idx = flatActions.length
        btn.addEventListener('pointerenter', () => updateActiveRow(idx))
        flatActions.push({ el: btn, run })
        listEl.append(btn)
      }
    }

    appendGroup('Local Branches', locals)
    appendGroup('Remote Branches', remotes)

    if (!flatActions.length) {
      listEl.append(h('div', 'sb-pop-empty', 'No matching branches.'))
    } else {
      updateActiveRow(0)
    }

    positionPopover()
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (closed) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (creatingMode) {
        creatingMode = false
        searchInput.placeholder = 'Filter or create branch…'
        searchInput.value = ''
        renderList()
      } else {
        close()
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      updateActiveRow(activeIdx + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      updateActiveRow(activeIdx - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      flatActions[activeIdx]?.run()
    }
  }

  searchInput.addEventListener('input', () => renderList())
  createBtn.addEventListener('click', () => {
    creatingMode = true
    searchInput.placeholder = 'New branch name (e.g. feat/topic)…'
    searchInput.focus()
    searchInput.select()
    renderList()
  })
  openScBtn.addEventListener('click', () => {
    close()
    opts.onOpenSourceControl?.()
  })

  window.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('resize', close)
  window.addEventListener('blur', close)

  renderList()
  searchInput.focus({ preventScroll: true })

  void api.git
    .branches(opts.gitRoot)
    .then((list) => {
      if (closed) return
      branches = list
      loading = false
      renderList()
    })
    .catch((err) => {
      if (closed) return
      loading = false
      listEl.replaceChildren(h('div', 'sb-pop-empty', `Could not load branches: ${errorMessage(err)}`))
      positionPopover()
    })
}

// ============================================================================
// Main IDE Source Control Panel
// ============================================================================

export class GitPanel {
  private root = ''
  private gitState: GitState | null = null
  private sessionChanges: SessionChange[] = []
  private activePath: string | null = null
  private refreshSeq = 0

  // UI view state
  private fileFilter = ''
  private viewMode: FileViewMode = 'list'
  private collapsedTreeDirs = new Set<string>()
  private sectionOpen: Record<SectionKey, boolean> = {
    conflicts: true,
    staged: true,
    changes: true,
    session: false,
    commits: false,
    branches: false,
    stashes: false
  }
  private sessionUserToggled = false

  // Commit composer state
  private commitMessage = ''
  private commitAmend = false
  private commitBusy = false
  private commitError: string | null = null
  private commitErrorOfferStageAll = false

  // Remote sync busy states
  private syncBusy: 'fetch' | 'pull' | 'push' | null = null
  private opBusy = false
  private initBusy = false

  // Lazy section data: Commits
  private commits: GitCommitInfo[] = []
  private commitsLoaded = false
  private commitsLoading = false
  private commitsHasMore = false
  private commitFilter = ''
  private commitFilterTimer = 0
  private commitSeq = 0
  private expandedCommitOid: string | null = null
  private commitFilesCache = new Map<string, GitCommitFile[]>()
  private commitFilesLoading = new Set<string>()

  // Lazy section data: Branches
  private branches: GitBranchInfo[] = []
  private branchesLoaded = false
  private branchesLoading = false
  private showNewBranchForm = false
  private newBranchValue = ''

  // Lazy section data: Stashes
  private stashes: GitStashEntry[] = []
  private stashesLoaded = false
  private stashesLoading = false
  private showNewStashForm = false
  private newStashValue = ''
  private newStashIncludeUntracked = true

  // Persistent DOM containers so typing in composer/filter never loses focus on re-render
  private rootEl: HTMLDivElement
  private headerHost: HTMLDivElement
  private bannerHost: HTMLDivElement
  private composerHost: HTMLDivElement
  private filterHost: HTMLDivElement
  private scrollEl: HTMLDivElement

  // Composer DOM refs (kept alive across git state updates!)
  private composerEl: HTMLDivElement | null = null
  private msgInputEl: HTMLTextAreaElement | null = null
  private msgCounterEl: HTMLSpanElement | null = null
  private amendCheckEl: HTMLInputElement | null = null
  private commitSplitEl: HTMLDivElement | null = null
  private commitMainBtnEl: HTMLButtonElement | null = null
  private commitErrorHost: HTMLDivElement | null = null

  // Filter DOM refs
  private filterClearBtn: HTMLButtonElement | null = null
  private viewModeBtn: HTMLButtonElement | null = null

  private readonly onExternalGitMutated = (): void => {
    this.notifyMutated(false)
  }

  constructor(
    private hostEl: HTMLElement,
    private opts: GitPanelOptions = {}
  ) {
    this.rootEl = h('div', 'gp-root')
    this.headerHost = h('div', 'gp-header-host')
    this.bannerHost = h('div', 'gp-banner-host')
    this.composerHost = h('div', 'gp-composer-host')
    this.filterHost = h('div', 'gp-filter-host')
    this.scrollEl = h('div', 'gp-scroll')

    this.rootEl.append(
      this.headerHost,
      this.bannerHost,
      this.composerHost,
      this.filterHost,
      this.scrollEl
    )
    this.hostEl.replaceChildren(this.rootEl)

    this.buildComposerDom()
    this.buildFilterDom()
    window.addEventListener('byndery:git-mutated', this.onExternalGitMutated)
    this.renderAll()
  }

  dispose(): void {
    window.clearTimeout(this.commitFilterTimer)
    window.removeEventListener('byndery:git-mutated', this.onExternalGitMutated)
    closeBranchSwitcherPopover()
  }

  get changeCount(): number {
    return this.computeUniqueChangeCount()
  }

  setActivePath(path: string | null): void {
    const next = path ? normalize(path) : null
    if (this.activePath === next) return
    this.activePath = next
    this.renderSections()
  }

  setRoot(root: string): void {
    const next = normalize(root)
    this.root = next
    this.gitState = null
    this.sessionChanges = []
    this.resetLazySections()
    this.commitError = null
    this.commitErrorOfferStageAll = false
    this.renderAll()
    this.emitCount()
  }

  setGit(state: GitState | null): void {
    const prevHead = this.gitState?.headOid
    const prevBranch = this.gitState?.branch
    const prevRoot = this.gitState?.root
    this.gitState = state

    if (state?.root !== prevRoot) {
      this.resetLazySections()
    } else if (state?.root && (state.headOid !== prevHead || state.branch !== prevBranch)) {
      if (this.sectionOpen.commits) void this.loadCommits(false)
      else this.commitsLoaded = false
      if (this.sectionOpen.branches) void this.loadBranches()
      else this.branchesLoaded = false
      if (this.sectionOpen.stashes) void this.loadStashes()
      else this.stashesLoaded = false
    }

    void this.refreshSessionChanges()
    this.renderAll()
  }

  async refreshChanges(): Promise<void> {
    await this.refreshSessionChanges()
    if (this.gitState?.root) {
      if (this.sectionOpen.commits) void this.loadCommits(false)
      if (this.sectionOpen.branches) void this.loadBranches()
      if (this.sectionOpen.stashes) void this.loadStashes()
    }
    this.renderAll()
  }

  private resetLazySections(): void {
    this.commits = []
    this.commitsLoaded = false
    this.commitsLoading = false
    this.commitsHasMore = false
    this.expandedCommitOid = null
    this.commitFilesCache.clear()
    this.commitFilesLoading.clear()

    this.branches = []
    this.branchesLoaded = false
    this.branchesLoading = false
    this.showNewBranchForm = false
    this.newBranchValue = ''

    this.stashes = []
    this.stashesLoaded = false
    this.stashesLoading = false
    this.showNewStashForm = false
    this.newStashValue = ''
  }

  private async refreshSessionChanges(): Promise<void> {
    if (!this.root) return
    const seq = ++this.refreshSeq
    let list: SessionChange[] = []
    try {
      list = await api.fs.listSessionChanges(this.root)
    } catch {
      list = []
    }
    if (seq !== this.refreshSeq) return

    this.sessionChanges = list
      .filter((sc) => relative(this.root, normalize(sc.path)) != null)
      .map((sc) => ({
        ...sc,
        path: normalize(sc.path),
        relPath: sc.relPath || relative(this.root, normalize(sc.path)) || basename(sc.path)
      }))
      .sort((a, b) => a.relPath.localeCompare(b.relPath))

    if (!this.sessionUserToggled && this.sessionChanges.length > 0 && !this.gitState?.root) {
      this.sectionOpen.session = true
    }

    this.emitCount()
    this.renderSections()
  }

  private gitEntries(): GitFileEntry[] {
    const st = this.gitState
    if (!st?.root) return []
    const gitRoot = normalize(st.root)

    if (Array.isArray(st.entries)) {
      return st.entries.map((e) => {
        const p = normalize(e.path)
        const rel = e.relPath || relative(gitRoot, p) || basename(p)
        return { ...e, path: p, relPath: rel.replace(/\\/g, '/') }
      })
    }

    // Graceful fallback if only `files` map is provided.
    const derived: GitFileEntry[] = []
    for (const [rawPath, code] of Object.entries(st.files)) {
      const p = normalize(rawPath)
      const rel = relative(gitRoot, p) ?? relative(this.root, p) ?? basename(p)
      derived.push({
        path: p,
        relPath: rel.replace(/\\/g, '/'),
        indexStatus: code === 'A' ? 'A' : '.',
        worktreeStatus: code === 'U' ? '?' : code === 'A' ? '.' : code,
        code,
        staged: code === 'A',
        unstaged: code !== 'A' && code !== 'U' && code !== 'C',
        untracked: code === 'U',
        conflicted: code === 'C'
      })
    }
    return derived
  }

  private partitionedEntries(): {
    conflicts: GitFileEntry[]
    staged: GitFileEntry[]
    changes: GitFileEntry[]
  } {
    const entries = this.gitEntries()
    const conflicts: GitFileEntry[] = []
    const staged: GitFileEntry[] = []
    const changes: GitFileEntry[] = []

    for (const e of entries) {
      if (e.conflicted || e.code === 'C') {
        conflicts.push(e)
        continue
      }
      if (e.staged) staged.push(e)
      if (e.unstaged || e.untracked || (!e.staged && !e.conflicted)) {
        changes.push(e)
      }
    }

    const byRel = (a: GitFileEntry, b: GitFileEntry): number => a.relPath.localeCompare(b.relPath)
    conflicts.sort(byRel)
    staged.sort(byRel)
    changes.sort(byRel)
    return { conflicts, staged, changes }
  }

  private computeUniqueChangeCount(): number {
    const keys = new Set<string>()
    for (const e of this.gitEntries()) keys.add(pathKey(e.path))
    for (const sc of this.sessionChanges) keys.add(pathKey(sc.path))
    return keys.size
  }

  private emitCount(): void {
    this.opts.onCountChange?.(this.computeUniqueChangeCount())
  }

  private notifyMutated(dispatchParent = true): void {
    if (this.gitState?.root) {
      if (this.sectionOpen.commits) void this.loadCommits(false)
      else this.commitsLoaded = false
      if (this.sectionOpen.branches) void this.loadBranches()
      else this.branchesLoaded = false
      if (this.sectionOpen.stashes) void this.loadStashes()
      else this.stashesLoaded = false
    }
    if (dispatchParent) this.opts.onGitMutated?.()
  }

  // ── Persistent Subtree Construction (Composer & Filter) ──────────────────

  private buildComposerDom(): void {
    const wrap = h('div', 'gp-composer')
    const box = h('div', 'gp-msg-box')
    const ta = h('textarea', 'gp-msg-input')
    ta.placeholder = isMac ? 'Message (⌘Enter to commit)' : 'Message (Ctrl+Enter to commit)'
    ta.rows = 2
    ta.spellcheck = true
    ta.dataset.ownKeys = ''
    ta.setAttribute('aria-label', 'Commit message')

    const counter = h('span', 'gp-msg-counter', '0/50')
    box.append(ta, counter)

    const foot = h('div', 'gp-composer-foot')

    const amendLabel = h('label', 'gp-amend-toggle')
    const amendChk = h('input')
    amendChk.type = 'checkbox'
    amendLabel.append(amendChk, h('span', '', 'Amend'))

    const split = h('div', 'gp-commit-split')
    const mainBtn = h('button', 'gp-commit-main')
    mainBtn.type = 'button'
    mainBtn.append(svgIcon('check', 'ic'), h('span', '', 'Commit'))

    const chevBtn = h('button', 'gp-commit-chev')
    chevBtn.type = 'button'
    chevBtn.title = 'More commit actions'
    chevBtn.setAttribute('aria-label', 'More commit actions')
    chevBtn.append(svgIcon('chevronDown', 'ic'))

    split.append(mainBtn, chevBtn)
    foot.append(amendLabel, split)

    const errHost = h('div')
    wrap.append(box, foot, errHost)

    ta.addEventListener('input', () => {
      this.commitMessage = ta.value
      this.updateSubjectCounter()
      if (this.commitError) {
        this.commitError = null
        this.commitErrorOfferStageAll = false
        this.renderCommitError()
      }
    })

    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        void this.performCommit({ amend: this.commitAmend })
      }
    })

    amendChk.addEventListener('change', () => {
      this.commitAmend = amendChk.checked
      this.syncComposerControls()
      if (this.commitAmend && !this.commitMessage.trim() && this.gitState?.root) {
        void api.git
          .lastCommitMessage(this.gitState.root)
          .then((msg) => {
            if (!this.commitAmend || this.commitMessage.trim()) return
            const clean = msg.trimEnd()
            this.commitMessage = clean
            if (this.msgInputEl) this.msgInputEl.value = clean
            this.updateSubjectCounter()
          })
          .catch(() => {})
      }
    })

    mainBtn.addEventListener('click', () => {
      void this.performCommit({ amend: this.commitAmend })
    })

    chevBtn.addEventListener('click', () => {
      void this.openCommitMenu(chevBtn)
    })

    this.composerEl = wrap
    this.msgInputEl = ta
    this.msgCounterEl = counter
    this.amendCheckEl = amendChk
    this.commitSplitEl = split
    this.commitMainBtnEl = mainBtn
    this.commitErrorHost = errHost
  }

  private buildFilterDom(): void {
    const bar = h('div', 'gp-filter-bar')
    const wrap = h('div', 'gp-filter-wrap')
    const input = h('input', 'gp-filter-input')
    input.type = 'text'
    input.placeholder = 'Filter files…'
    input.spellcheck = false
    input.autocomplete = 'off'
    input.dataset.ownKeys = ''
    input.setAttribute('aria-label', 'Filter changed files')

    const clearBtn = h('button', 'gp-filter-clear')
    clearBtn.type = 'button'
    clearBtn.title = 'Clear filter'
    clearBtn.setAttribute('aria-label', 'Clear filter')
    clearBtn.hidden = true
    clearBtn.append(svgIcon('close', 'ic'))

    wrap.append(svgIcon('search', 'gp-filter-ic'), input, clearBtn)

    const viewBtn = h('button', 'icon-btn gp-view-btn')
    viewBtn.type = 'button'
    viewBtn.title = 'Switch to Tree View'
    viewBtn.setAttribute('aria-label', 'Toggle list or tree view')
    viewBtn.setAttribute('aria-pressed', 'false')
    viewBtn.append(miniIcon('tree', 'ic'))

    bar.append(wrap, viewBtn)

    input.addEventListener('input', () => {
      this.fileFilter = input.value
      clearBtn.hidden = !this.fileFilter
      this.renderSections()
    })

    clearBtn.addEventListener('click', () => {
      this.fileFilter = ''
      input.value = ''
      clearBtn.hidden = true
      input.focus()
      this.renderSections()
    })

    viewBtn.addEventListener('click', () => {
      this.viewMode = this.viewMode === 'list' ? 'tree' : 'list'
      this.syncFilterControls()
      this.renderSections()
    })

    this.filterClearBtn = clearBtn
    this.viewModeBtn = viewBtn
    this.filterHost.replaceChildren(bar)
  }

  private updateSubjectCounter(): void {
    if (!this.msgCounterEl) return
    const firstLine = (this.commitMessage.split(/\r?\n/)[0] ?? '').length
    this.msgCounterEl.textContent = `${firstLine}/50`
    this.msgCounterEl.classList.toggle('is-warn', firstLine > 50 && firstLine <= 72)
    this.msgCounterEl.classList.toggle('is-over', firstLine > 72)
  }

  private syncComposerControls(): void {
    if (this.amendCheckEl) this.amendCheckEl.checked = this.commitAmend
    if (this.commitSplitEl) this.commitSplitEl.classList.toggle('is-busy', this.commitBusy)
    if (this.commitMainBtnEl) {
      const label = this.commitBusy ? 'Committing…' : this.commitAmend ? 'Amend' : 'Commit'
      this.commitMainBtnEl.replaceChildren(svgIcon('check', 'ic'), h('span', '', label))
    }
    this.updateSubjectCounter()
    this.renderCommitError()
  }

  private renderCommitError(): void {
    if (!this.commitErrorHost) return
    this.commitErrorHost.replaceChildren()
    if (!this.commitError) return

    const box = h('div', 'gp-commit-error')
    box.setAttribute('role', 'alert')

    const body = h('div', 'gp-commit-error-body')
    body.append(h('span', '', this.commitError))

    if (this.commitErrorOfferStageAll && this.gitState?.root) {
      const link = h('button', 'gp-commit-error-link', 'Stage All Changes')
      link.type = 'button'
      link.addEventListener('click', () => {
        this.commitError = null
        this.commitErrorOfferStageAll = false
        this.renderCommitError()
        void this.stageAll()
      })
      body.append(link)
    }

    const dismiss = h('button', 'gp-commit-error-dismiss')
    dismiss.type = 'button'
    dismiss.title = 'Dismiss'
    dismiss.setAttribute('aria-label', 'Dismiss commit error')
    dismiss.append(svgIcon('close', 'ic'))
    dismiss.addEventListener('click', () => {
      this.commitError = null
      this.commitErrorOfferStageAll = false
      this.renderCommitError()
    })

    box.append(body, dismiss)
    this.commitErrorHost.append(box)
  }

  private syncFilterControls(): void {
    if (this.filterClearBtn) this.filterClearBtn.hidden = !this.fileFilter
    if (this.viewModeBtn) {
      const isTree = this.viewMode === 'tree'
      this.viewModeBtn.setAttribute('aria-pressed', String(isTree))
      this.viewModeBtn.title = isTree ? 'Switch to List View' : 'Switch to Tree View'
      this.viewModeBtn.replaceChildren(miniIcon(isTree ? 'list' : 'tree', 'ic'))
    }
  }

  // ── Full & Partial Renderers ─────────────────────────────────────────────

  private renderAll(): void {
    this.renderHeader()
    this.renderBanners()

    const inRepo = !!this.gitState?.root && !this.gitState?.error
    if (inRepo) {
      if (this.composerEl && this.composerEl.parentElement !== this.composerHost) {
        this.composerHost.replaceChildren(this.composerEl)
      }
      this.composerHost.hidden = false
      this.syncComposerControls()
      this.filterHost.hidden = false
      this.syncFilterControls()
    } else {
      this.composerHost.hidden = true
      this.filterHost.hidden = this.sessionChanges.length === 0
      this.syncFilterControls()
    }

    this.renderSections()
    this.emitCount()
  }

  private renderHeader(): void {
    this.headerHost.replaceChildren()
    const st = this.gitState
    if (!st?.root || st.error) return

    const head = h('div', 'gp-repo-head')
    const top = h('div', 'gp-repo-top')

    const branchLabel = st.branch
      ? st.branch
      : st.unborn
        ? 'Unborn HEAD'
        : st.headOid
          ? `Detached @${st.headOid.slice(0, 7)}`
          : 'Detached HEAD'

    const branchPill = h('button', 'gp-branch-pill')
    branchPill.type = 'button'
    branchPill.title = st.upstream ? `${branchLabel} → ${st.upstream}` : branchLabel
    branchPill.append(
      svgIcon('gitBranch', 'ic'),
      h('span', 'gp-branch-pill-name', branchLabel),
      svgIcon('chevronDown', 'gp-branch-pill-chev')
    )
    branchPill.addEventListener('click', () => {
      if (!st.root) return
      openBranchSwitcherPopover({
        anchorEl: branchPill,
        gitRoot: st.root,
        currentBranch: st.branch,
        preferAbove: false,
        align: 'left',
        onGitMutated: () => this.notifyMutated()
      })
    })

    const actions = h('div', 'gp-head-actions')

    const refreshBtn = h('button', 'icon-btn')
    refreshBtn.type = 'button'
    refreshBtn.title = 'Refresh Git status'
    refreshBtn.setAttribute('aria-label', 'Refresh Git status')
    refreshBtn.append(svgIcon('refresh', 'ic'))
    refreshBtn.addEventListener('click', () => this.notifyMutated())

    const moreBtn = h('button', 'icon-btn')
    moreBtn.type = 'button'
    moreBtn.title = 'More Git actions'
    moreBtn.setAttribute('aria-label', 'More Git actions')
    moreBtn.append(svgIcon('more', 'ic'))
    moreBtn.addEventListener('click', () => void this.openMoreMenu(moreBtn))

    actions.append(refreshBtn, moreBtn)
    top.append(branchPill, actions)

    // Compact Fetch / Pull / Push strip with live ↑ahead ↓behind counters & spinner
    const syncRow = h('div', 'gp-sync-row')

    const fetchBtn = h('button', `gp-sync-btn${this.syncBusy === 'fetch' ? ' is-spinning' : ''}`)
    fetchBtn.type = 'button'
    fetchBtn.disabled = this.syncBusy !== null
    fetchBtn.title = 'Fetch from remote'
    fetchBtn.append(
      this.syncBusy === 'fetch' ? svgIcon('refresh', 'ic') : miniIcon('fetch', 'ic'),
      h('span', '', 'Fetch')
    )
    fetchBtn.addEventListener('click', () => void this.runRemoteOp('fetch'))

    const pullBtn = h(
      'button',
      `gp-sync-btn${st.behind > 0 ? ' has-delta' : ''}${this.syncBusy === 'pull' ? ' is-spinning' : ''}`
    )
    pullBtn.type = 'button'
    pullBtn.disabled = this.syncBusy !== null
    pullBtn.title = st.behind > 0 ? `Pull ${st.behind} incoming commit${st.behind === 1 ? '' : 's'}` : 'Pull from remote'
    pullBtn.append(
      this.syncBusy === 'pull' ? svgIcon('refresh', 'ic') : svgIcon('download', 'ic'),
      h('span', '', 'Pull')
    )
    if (st.behind > 0) {
      pullBtn.append(h('span', 'gp-sync-count', `↓${st.behind}`))
    }
    pullBtn.addEventListener('click', () => void this.runRemoteOp('pull'))

    const pushBtn = h(
      'button',
      `gp-sync-btn${st.ahead > 0 ? ' has-delta' : ''}${this.syncBusy === 'push' ? ' is-spinning' : ''}`
    )
    pushBtn.type = 'button'
    pushBtn.disabled = this.syncBusy !== null
    pushBtn.title = st.ahead > 0 ? `Push ${st.ahead} outgoing commit${st.ahead === 1 ? '' : 's'}` : 'Push to remote'
    pushBtn.append(
      this.syncBusy === 'push' ? svgIcon('refresh', 'ic') : svgIcon('upload', 'ic'),
      h('span', '', 'Push')
    )
    if (st.ahead > 0) {
      pushBtn.append(h('span', 'gp-sync-count', `↑${st.ahead}`))
    }
    pushBtn.addEventListener('click', () => void this.runRemoteOp('push'))

    syncRow.append(fetchBtn, pullBtn, pushBtn)
    head.append(top, syncRow)
    this.headerHost.append(head)
  }

  private renderBanners(): void {
    this.bannerHost.replaceChildren()
    const st = this.gitState

    // 1. Error Banner (never masquerade as "not a git repo")
    if (st?.error) {
      const errBanner = h('div', 'gp-error-banner')
      errBanner.setAttribute('role', 'alert')
      const head = h('div', 'gp-error-head')
      head.append(svgIcon('alertCircle', 'ic'), h('span', '', 'Git unavailable'))
      const text = h('p', 'gp-error-text', st.error)
      const actions = h('div', 'gp-op-actions')
      const retryBtn = h('button', 'gp-mini-btn', 'Retry')
      retryBtn.type = 'button'
      retryBtn.addEventListener('click', () => this.notifyMutated())
      actions.append(retryBtn)
      errBanner.append(head, text, actions)
      this.bannerHost.append(errBanner)
      return
    }

    // 2. Non-Git Empty State Card
    if (!st?.root) {
      const card = h('div', 'gp-empty-repo')
      card.append(
        svgIcon('gitBranch', 'gp-empty-repo-ic'),
        h('div', 'gp-empty-repo-title', 'This folder is not a Git repository.'),
        h('div', 'gp-empty-repo-sub', 'Initialize Git to track commits, branches, stashes, and staged diffs.')
      )
      const initBtn = h('button', 'gp-primary-btn')
      initBtn.type = 'button'
      initBtn.disabled = this.initBusy || !this.root
      initBtn.append(
        svgIcon('plus', 'ic'),
        h('span', '', this.initBusy ? 'Initializing…' : 'Initialize Repository')
      )
      initBtn.addEventListener('click', () => void this.initRepository())
      card.append(initBtn)
      this.bannerHost.append(card)
      return
    }

    // 3. Active Git Operation Banner (Merge / Rebase / Cherry-pick / Revert / Bisect)
    if (st.operation) {
      const op = st.operation
      const { conflicts } = this.partitionedEntries()
      const banner = h('div', `gp-op-banner${conflicts.length > 0 ? ' has-conflicts' : ''}`)

      const top = h('div', 'gp-op-top')
      top.append(h('span', 'gp-op-badge', OPERATION_LABELS[op]))
      const desc =
        conflicts.length > 0
          ? `${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'} remaining`
          : 'Ready to continue'
      top.append(h('span', 'gp-op-desc', desc))

      const btns = h('div', 'gp-op-actions')

      if (op !== 'bisecting') {
        const contBtn = h('button', 'gp-mini-btn primary', 'Continue')
        contBtn.type = 'button'
        contBtn.disabled = this.opBusy
        contBtn.addEventListener('click', () => void this.runOperationAction('continue'))
        btns.append(contBtn)
      }

      if (op === 'rebasing' || op === 'cherry-picking' || op === 'reverting') {
        const skipBtn = h('button', 'gp-mini-btn', 'Skip')
        skipBtn.type = 'button'
        skipBtn.disabled = this.opBusy
        skipBtn.addEventListener('click', () => void this.runOperationAction('skip'))
        btns.append(skipBtn)
      }

      const abortBtn = h('button', 'gp-mini-btn danger', op === 'bisecting' ? 'Reset' : 'Abort')
      abortBtn.type = 'button'
      abortBtn.disabled = this.opBusy
      abortBtn.addEventListener('click', () => void this.runOperationAction('abort'))
      btns.append(abortBtn)

      banner.append(top, btns)
      this.bannerHost.append(banner)
    }
  }

  private renderSections(): void {
    const scrollTop = this.scrollEl.scrollTop
    const frag = document.createDocumentFragment()
    const st = this.gitState
    const inRepo = !!st?.root && !st?.error
    const q = this.fileFilter.trim().toLowerCase()

    const matchesFilter = (relPath: string): boolean => !q || relPath.toLowerCase().includes(q)

    if (inRepo) {
      const { conflicts, staged, changes } = this.partitionedEntries()
      const filteredConflicts = conflicts.filter((e) => matchesFilter(e.relPath))
      const filteredStaged = staged.filter((e) => matchesFilter(e.relPath))
      const filteredChanges = changes.filter((e) => matchesFilter(e.relPath))

      // 1. Merge Conflicts (only shown when conflicts > 0)
      if (conflicts.length > 0) {
        frag.append(
          this.buildAccordionSection('conflicts', 'Merge Conflicts', filteredConflicts.length, [], (body) => {
            if (!filteredConflicts.length) {
              body.append(h('div', 'gp-section-empty', 'No matching conflict files.'))
              return
            }
            this.renderFileListOrTree(body, filteredConflicts, 'conflict')
          }, { isConflict: true })
        )
      }

      // 2. Staged Changes (shown when staged > 0)
      if (staged.length > 0) {
        const unstageAllBtn = this.makeActionIconBtn('minus', 'Unstage All Changes', () => void this.unstageAll())
        frag.append(
          this.buildAccordionSection('staged', 'Staged Changes', filteredStaged.length, [unstageAllBtn], (body) => {
            if (!filteredStaged.length) {
              body.append(h('div', 'gp-section-empty', 'No matching staged files.'))
              return
            }
            this.renderFileListOrTree(body, filteredStaged, 'staged')
          })
        )
      }

      // 3. Changes (Unstaged + Untracked)
      const changeHeaderBtns: HTMLElement[] = []
      if (changes.length > 0) {
        changeHeaderBtns.push(
          this.makeActionIconBtn('undo', 'Discard All Unstaged Changes…', () => void this.discardAll(), 'danger'),
          this.makeActionIconBtn('plus', 'Stage All Changes', () => void this.stageAll(), 'ok')
        )
      }
      frag.append(
        this.buildAccordionSection('changes', 'Changes', filteredChanges.length, changeHeaderBtns, (body) => {
          if (!changes.length) {
            body.append(
              h(
                'div',
                'gp-section-empty',
                staged.length > 0 ? 'All changes are staged.' : 'Working tree clean.'
              )
            )
            return
          }
          if (!filteredChanges.length) {
            body.append(h('div', 'gp-section-empty', 'No matching files.'))
            return
          }
          this.renderFileListOrTree(body, filteredChanges, 'unstaged')
        })
      )
    }

    // 4. Agent Session (shown in Git repos always or in non-Git whenever session changes exist)
    const filteredSession = this.sessionChanges.filter((sc) => matchesFilter(sc.relPath))
    if (inRepo || this.sessionChanges.length > 0) {
      const resetBtn = h('button', 'gp-act-pill', 'Reset')
      resetBtn.type = 'button'
      resetBtn.title = 'Reset Agent session baseline (mark current files as baseline)'
      resetBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.resetBaseline()
      })
      frag.append(
        this.buildAccordionSection(
          'session',
          'Agent Session',
          filteredSession.length,
          this.sessionChanges.length > 0 ? [resetBtn] : [],
          (body) => {
            if (!this.sessionChanges.length) {
              body.append(h('div', 'gp-section-empty', 'No Agent session edits recorded yet.'))
              return
            }
            if (!filteredSession.length) {
              body.append(h('div', 'gp-section-empty', 'No matching session changes.'))
              return
            }
            this.renderSessionListOrTree(body, filteredSession)
          },
          { alwaysShowActions: this.sessionChanges.length > 0 }
        )
      )
    }

    if (inRepo) {
      // 5. Commits (History & SVG Graph)
      const refreshCommitsBtn = this.makeActionIconBtn('refresh', 'Reload commit history', () => {
        this.sectionOpen.commits = true
        void this.loadCommits(false)
      })
      frag.append(
        this.buildAccordionSection(
          'commits',
          'Commits',
          this.commitsLoaded ? this.commits.length : null,
          [refreshCommitsBtn],
          (body) => this.renderCommitsBody(body)
        )
      )

      // 6. Branches
      const newBranchBtn = this.makeActionIconBtn('plus', 'New Branch…', () => {
        this.sectionOpen.branches = true
        this.showNewBranchForm = true
        if (!this.branchesLoaded && !this.branchesLoading) void this.loadBranches()
        this.renderSections()
        requestAnimationFrame(() => {
          this.scrollEl.querySelector<HTMLInputElement>('.gp-new-branch-input')?.focus()
        })
      })
      frag.append(
        this.buildAccordionSection(
          'branches',
          'Branches',
          this.branchesLoaded ? this.branches.filter((b) => !b.remote).length : null,
          [newBranchBtn],
          (body) => this.renderBranchesBody(body),
          { alwaysShowActions: true }
        )
      )

      // 7. Stashes
      const newStashBtn = this.makeActionIconBtn('plus', 'Stash Changes…', () => {
        this.sectionOpen.stashes = true
        this.showNewStashForm = true
        if (!this.stashesLoaded && !this.stashesLoading) void this.loadStashes()
        this.renderSections()
        requestAnimationFrame(() => {
          this.scrollEl.querySelector<HTMLInputElement>('.gp-new-stash-input')?.focus()
        })
      })
      frag.append(
        this.buildAccordionSection(
          'stashes',
          'Stashes',
          this.stashesLoaded ? this.stashes.length : null,
          [newStashBtn],
          (body) => this.renderStashesBody(body),
          { alwaysShowActions: true }
        )
      )
    }

    const active = document.activeElement
    let restoreFilterSel: { start: number | null; end: number | null } | null = null
    if (
      active instanceof HTMLInputElement &&
      this.scrollEl.contains(active) &&
      active.dataset.gpCommitFilter === '1'
    ) {
      restoreFilterSel = { start: active.selectionStart, end: active.selectionEnd }
    }

    this.scrollEl.replaceChildren(frag)
    this.scrollEl.scrollTop = scrollTop

    if (restoreFilterSel) {
      const nextInput = this.scrollEl.querySelector<HTMLInputElement>('input[data-gp-commit-filter="1"]')
      if (nextInput) {
        nextInput.focus({ preventScroll: true })
        try {
          if (restoreFilterSel.start !== null && restoreFilterSel.end !== null) {
            nextInput.setSelectionRange(restoreFilterSel.start, restoreFilterSel.end)
          }
        } catch {
          // Ignore selection errors
        }
      }
    }
  }

  private buildAccordionSection(
    key: SectionKey,
    title: string,
    count: number | null,
    headerActions: HTMLElement[],
    fillBody: (body: HTMLDivElement) => void,
    opts: { isConflict?: boolean; alwaysShowActions?: boolean } = {}
  ): HTMLElement {
    const isOpen = this.sectionOpen[key]
    const sec = h('section', `gp-section${isOpen ? ' is-open' : ''}${opts.isConflict ? ' is-conflict' : ''}`)
    sec.dataset.section = key

    const head = h('div', 'gp-section-head')
    const toggle = h('button', 'gp-section-toggle')
    toggle.type = 'button'
    toggle.setAttribute('aria-expanded', String(isOpen))
    toggle.append(svgIcon('chevronRight', 'gp-section-chev'), h('span', 'gp-section-title', title))
    if (count !== null) {
      toggle.append(h('span', 'gp-section-count', count > 999 ? '999+' : String(count)))
    }
    toggle.addEventListener('click', () => this.toggleSection(key))

    head.append(toggle)

    if (headerActions.length > 0) {
      const actWrap = h('div', `gp-section-actions${opts.alwaysShowActions ? ' always-visible' : ''}`)
      for (const btn of headerActions) actWrap.append(btn)
      head.append(actWrap)
    }

    const body = h('div', 'gp-section-body')
    if (isOpen) fillBody(body)

    sec.append(head, body)
    return sec
  }

  private toggleSection(key: SectionKey): void {
    const next = !this.sectionOpen[key]
    this.sectionOpen[key] = next
    if (key === 'session') this.sessionUserToggled = true

    if (next && this.gitState?.root) {
      if (key === 'commits' && !this.commitsLoaded && !this.commitsLoading) void this.loadCommits(false)
      if (key === 'branches' && !this.branchesLoaded && !this.branchesLoading) void this.loadBranches()
      if (key === 'stashes' && !this.stashesLoaded && !this.stashesLoading) void this.loadStashes()
    }
    this.renderSections()
  }

  private makeActionIconBtn(
    icon: 'plus' | 'minus' | 'undo' | 'refresh' | 'trash' | 'file' | 'diff' | 'gitMerge' | 'check' | 'copy' | 'play' | 'upload' | 'download',
    title: string,
    onClick: () => void,
    tone?: 'danger' | 'ok'
  ): HTMLButtonElement {
    const btn = h('button', `gp-act-btn${tone ? ` ${tone}` : ''}`)
    btn.type = 'button'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.append(icon === 'minus' ? miniIcon('minus', 'ic') : svgIcon(icon, 'ic'))
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      onClick()
    })
    return btn
  }

  // ── File Rows & Tree View Rendering ──────────────────────────────────────

  private renderFileListOrTree(
    body: HTMLDivElement,
    entries: GitFileEntry[],
    scope: 'conflict' | 'staged' | 'unstaged'
  ): void {
    if (this.viewMode === 'list') {
      for (const entry of entries) {
        body.append(this.buildGitFileRow(entry, scope, 0, true))
      }
      return
    }

    const tree = buildCompactTree(entries)
    const walk = (node: FileTreeNode<GitFileEntry>, depth: number): void => {
      const sortedDirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))
      for (const dir of sortedDirs) {
        const dirKey = `${scope}:${dir.fullPath}`
        const isOpen = !this.collapsedTreeDirs.has(dirKey)
        const dirRow = h('div', `gp-tree-dir${isOpen ? ' is-open' : ''}`)
        dirRow.style.paddingLeft = `${6 + depth * 12}px`
        dirRow.append(
          svgIcon('chevronRight', 'gp-tree-chev'),
          svgIcon(isOpen ? 'folderOpen' : 'folder', 'gp-tree-folder-ic'),
          h('span', 'gp-tree-dir-name', dir.name)
        )
        dirRow.addEventListener('click', () => {
          if (this.collapsedTreeDirs.has(dirKey)) this.collapsedTreeDirs.delete(dirKey)
          else this.collapsedTreeDirs.add(dirKey)
          this.renderSections()
        })
        body.append(dirRow)
        if (isOpen) walk(dir, depth + 1)
      }
      for (const file of node.files) {
        body.append(this.buildGitFileRow(file, scope, depth, false))
      }
    }
    walk(tree, 0)
  }

  private displayStatusLetter(entry: GitFileEntry, scope: 'conflict' | 'staged' | 'unstaged'): GitCode {
    if (scope === 'conflict' || entry.conflicted) return 'C'
    if (scope === 'staged') {
      const idx = entry.indexStatus
      if (idx === 'A' || idx === 'D' || idx === 'R' || idx === 'M') return idx
      return entry.code
    }
    if (entry.untracked) return 'U'
    const wt = entry.worktreeStatus
    if (wt === 'D' || wt === 'M' || wt === 'R' || wt === 'A') return wt
    return entry.code
  }

  private buildGitFileRow(
    entry: GitFileEntry,
    scope: 'conflict' | 'staged' | 'unstaged',
    depth: number,
    showDir: boolean
  ): HTMLDivElement {
    const statusLetter = this.displayStatusLetter(entry, scope)
    const isActive = !!this.activePath && pathKey(this.activePath) === pathKey(entry.path)
    const row = h('div', `gp-file-row status-${statusLetter}${isActive ? ' is-active' : ''}`)
    row.style.paddingLeft = `${6 + depth * 12}px`
    row.title = entry.origPath ? `${entry.origPath} → ${entry.relPath}` : entry.relPath

    const name = basename(entry.relPath)
    const parent = dirname(entry.relPath)

    const mainBtn = h('button', 'gp-file-main')
    mainBtn.type = 'button'
    mainBtn.append(svgIcon(fileIconFor(name, false), 'gp-file-ic'), h('span', 'gp-file-name', name))
    if (showDir && parent && parent !== '.' && parent !== entry.relPath) {
      mainBtn.append(h('span', 'gp-file-dir', parent))
    }
    mainBtn.addEventListener('click', () => {
      if (scope === 'staged') void this.openStagedDiff(entry)
      else if (scope === 'conflict') void this.openConflictDiff(entry)
      else void this.openUnstagedDiff(entry)
    })

    // Line delta stats (+A −R), scoped to Staged vs Working Tree
    const added =
      scope === 'staged'
        ? (entry.stagedAdded ?? entry.added ?? 0)
        : (entry.unstagedAdded ?? entry.added ?? 0)
    const removed =
      scope === 'staged'
        ? (entry.stagedRemoved ?? entry.removed ?? 0)
        : (entry.unstagedRemoved ?? entry.removed ?? 0)
    let statsEl: HTMLSpanElement | null = null
    if (added > 0 || removed > 0) {
      statsEl = h('span', 'gp-file-stats')
      if (added > 0) statsEl.append(h('span', 'gp-stat-add', `+${added}`))
      if (removed > 0) statsEl.append(h('span', 'gp-stat-del', `−${removed}`))
    }

    // Hover action buttons
    const actions = h('div', 'gp-row-actions')
    if (scope === 'conflict') {
      const oursBtn = h('button', 'gp-act-pill', 'Ours')
      oursBtn.type = 'button'
      oursBtn.title = 'Accept Ours (current branch)'
      oursBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.resolveConflict(entry, 'ours')
      })

      const theirsBtn = h('button', 'gp-act-pill', 'Theirs')
      theirsBtn.type = 'button'
      theirsBtn.title = 'Accept Theirs (incoming branch)'
      theirsBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.resolveConflict(entry, 'theirs')
      })

      actions.append(
        oursBtn,
        theirsBtn,
        this.makeActionIconBtn('diff', 'Open Diff', () => void this.openConflictDiff(entry))
      )
    } else if (scope === 'staged') {
      actions.append(
        this.makeActionIconBtn('file', 'Open File', () => this.openWorkingFile(entry.path)),
        this.makeActionIconBtn('minus', 'Unstage File', () => void this.unstageFile(entry))
      )
    } else {
      actions.append(
        this.makeActionIconBtn('file', 'Open File', () => this.openWorkingFile(entry.path)),
        this.makeActionIconBtn('undo', 'Discard Changes', () => void this.discardEntry(entry), 'danger'),
        this.makeActionIconBtn('plus', 'Stage File', () => void this.stageFile(entry), 'ok')
      )
    }

    const codeBadge = h('span', `gp-status-code gp-status-${statusLetter}`, statusLetter)
    if (entry.conflictKind) codeBadge.title = `Conflict (${entry.conflictKind})`

    row.append(mainBtn)
    if (statsEl) row.append(statsEl)
    row.append(actions, codeBadge)

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void this.openFileContextMenu(entry, scope, { x: e.clientX, y: e.clientY })
    })

    return row
  }

  private renderSessionListOrTree(body: HTMLDivElement, items: SessionChange[]): void {
    if (this.viewMode === 'list') {
      for (const sc of items) body.append(this.buildSessionRow(sc, 0, true))
      return
    }

    const tree = buildCompactTree(items)
    const walk = (node: FileTreeNode<SessionChange>, depth: number): void => {
      const sortedDirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))
      for (const dir of sortedDirs) {
        const dirKey = `session:${dir.fullPath}`
        const isOpen = !this.collapsedTreeDirs.has(dirKey)
        const dirRow = h('div', `gp-tree-dir${isOpen ? ' is-open' : ''}`)
        dirRow.style.paddingLeft = `${6 + depth * 12}px`
        dirRow.append(
          svgIcon('chevronRight', 'gp-tree-chev'),
          svgIcon(isOpen ? 'folderOpen' : 'folder', 'gp-tree-folder-ic'),
          h('span', 'gp-tree-dir-name', dir.name)
        )
        dirRow.addEventListener('click', () => {
          if (this.collapsedTreeDirs.has(dirKey)) this.collapsedTreeDirs.delete(dirKey)
          else this.collapsedTreeDirs.add(dirKey)
          this.renderSections()
        })
        body.append(dirRow)
        if (isOpen) walk(dir, depth + 1)
      }
      for (const file of node.files) body.append(this.buildSessionRow(file, depth, false))
    }
    walk(tree, 0)
  }

  private buildSessionRow(item: SessionChange, depth: number, showDir: boolean): HTMLDivElement {
    const isActive = !!this.activePath && pathKey(this.activePath) === pathKey(item.path)
    const row = h('div', `gp-file-row${isActive ? ' is-active' : ''}`)
    row.style.paddingLeft = `${6 + depth * 12}px`
    row.title = item.relPath

    const name = basename(item.relPath)
    const parent = dirname(item.relPath)

    const mainBtn = h('button', 'gp-file-main')
    mainBtn.type = 'button'
    mainBtn.append(svgIcon(fileIconFor(name, false), 'gp-file-ic'), h('span', 'gp-file-name', name))
    if (showDir && parent && parent !== '.' && parent !== item.relPath) {
      mainBtn.append(h('span', 'gp-file-dir', parent))
    }
    mainBtn.addEventListener('click', () => void this.openSessionDiff(item))

    let statsEl: HTMLSpanElement | null = null
    if (item.added > 0 || item.removed > 0) {
      statsEl = h('span', 'gp-file-stats')
      if (item.added > 0) statsEl.append(h('span', 'gp-stat-add', `+${item.added}`))
      if (item.removed > 0) statsEl.append(h('span', 'gp-stat-del', `−${item.removed}`))
    }

    const actions = h('div', 'gp-row-actions')
    actions.append(
      this.makeActionIconBtn('file', 'Open File', () => this.openWorkingFile(item.path)),
      this.makeActionIconBtn('undo', 'Revert to Agent Baseline', () => void this.revertSessionItem(item), 'danger')
    )

    row.append(mainBtn)
    if (statsEl) row.append(statsEl)
    row.append(actions)

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void this.openSessionContextMenu(item, { x: e.clientX, y: e.clientY })
    })

    return row
  }

  // ── Commits (History & Multi-Lane SVG Graph) ─────────────────────────────

  private async loadCommits(append: boolean): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const seq = ++this.commitSeq
    this.commitsLoading = true
    if (!append) this.renderSections()

    try {
      const skip = append ? this.commits.length : 0
      const page = await api.git.log(gitRoot, {
        limit: COMMIT_PAGE_SIZE,
        skip,
        query: this.commitFilter.trim() || undefined
      })
      if (seq !== this.commitSeq) return
      this.commits = append ? [...this.commits, ...page] : page
      this.commitsLoaded = true
      this.commitsHasMore = page.length >= COMMIT_PAGE_SIZE
    } catch (err) {
      if (seq !== this.commitSeq) return
      showToast('Could not load commit history', 'error', { detail: errorMessage(err) })
    } finally {
      if (seq === this.commitSeq) {
        this.commitsLoading = false
        this.renderSections()
      }
    }
  }

  private async toggleCommitDetails(commit: GitCommitInfo): Promise<void> {
    if (this.expandedCommitOid === commit.oid) {
      this.expandedCommitOid = null
      this.renderSections()
      return
    }
    this.expandedCommitOid = commit.oid
    this.renderSections()

    const gitRoot = this.gitState?.root
    if (!gitRoot || this.commitFilesCache.has(commit.oid) || this.commitFilesLoading.has(commit.oid)) return

    this.commitFilesLoading.add(commit.oid)
    try {
      const files = await api.git.commitFiles(gitRoot, commit.oid)
      this.commitFilesCache.set(commit.oid, files)
    } catch (err) {
      showToast('Could not load commit files', 'error', { detail: errorMessage(err) })
      this.commitFilesCache.set(commit.oid, [])
    } finally {
      this.commitFilesLoading.delete(commit.oid)
      if (this.expandedCommitOid === commit.oid) this.renderSections()
    }
  }

  private renderCommitsBody(body: HTMLDivElement): void {
    // History filter bar
    const filterWrap = h('div', 'gp-history-filter')
    const inputWrap = h('div', 'gp-filter-wrap')
    const input = h('input', 'gp-filter-input')
    input.type = 'text'
    input.placeholder = 'Filter history…'
    input.value = this.commitFilter
    input.spellcheck = false
    input.autocomplete = 'off'
    input.dataset.ownKeys = ''
    input.dataset.gpCommitFilter = '1'
    input.setAttribute('aria-label', 'Filter commit history')

    const clearBtn = h('button', 'gp-filter-clear')
    clearBtn.type = 'button'
    clearBtn.title = 'Clear history filter'
    clearBtn.hidden = !this.commitFilter
    clearBtn.append(svgIcon('close', 'ic'))

    input.addEventListener('input', () => {
      this.commitFilter = input.value
      clearBtn.hidden = !this.commitFilter
      window.clearTimeout(this.commitFilterTimer)
      this.commitFilterTimer = window.setTimeout(() => {
        void this.loadCommits(false)
      }, 220)
    })

    clearBtn.addEventListener('click', () => {
      this.commitFilter = ''
      input.value = ''
      clearBtn.hidden = true
      window.clearTimeout(this.commitFilterTimer)
      void this.loadCommits(false)
    })

    inputWrap.append(svgIcon('search', 'gp-filter-ic'), input, clearBtn)
    filterWrap.append(inputWrap)
    body.append(filterWrap)

    if (this.commitsLoading && !this.commits.length) {
      body.append(h('div', 'gp-section-empty', 'Loading commits…'))
      return
    }

    if (!this.commits.length) {
      body.append(
        h(
          'div',
          'gp-section-empty',
          this.commitFilter.trim() ? 'No matching commits.' : 'No commits in this repository yet.'
        )
      )
      return
    }

    const layouts = computeCommitGraph(this.commits)
    for (let i = 0; i < this.commits.length; i++) {
      const c = this.commits[i]
      const layout = layouts[i]
      const isExpanded = this.expandedCommitOid === c.oid

      const item = h('div', 'gp-commit-item')
      const row = h('div', `gp-commit-row${isExpanded ? ' is-expanded' : ''}`)
      row.title = `${c.shortOid} · ${c.subject}\n${c.author}${c.email ? ` <${c.email}>` : ''}`

      const refs = c.refs ?? []
      const hasRefs = refs.length > 0

      const graphCell = h('div', 'gp-graph-cell')
      graphCell.append(renderGraphSvg(layout, hasRefs ? 56 : 40))

      const content = h('div', 'gp-commit-content')
      const topLine = h('div', 'gp-commit-top')
      topLine.append(h('span', 'gp-commit-subject', c.subject || '(no message)'))

      content.append(topLine)

      if (hasRefs) {
        const refsLine = h('div', 'gp-commit-refs')
        for (const rawRef of refs) {
          const { label, cls } = classifyRef(rawRef)
          const pill = h('span', `gp-ref-pill ${cls}`, label)
          pill.title = rawRef
          refsLine.append(pill)
        }
        content.append(refsLine)
      }

      const metaLine = h('div', 'gp-commit-meta')
      metaLine.append(
        h('span', 'gp-commit-author', c.author || 'Unknown'),
        h('span', 'gp-commit-time', formatRelativeTime(c.timestamp)),
        h('span', 'gp-commit-sha', c.shortOid)
      )

      content.append(metaLine)
      row.append(graphCell, content)
      row.addEventListener('click', () => void this.toggleCommitDetails(c))
      item.append(row)

      if (isExpanded) {
        item.append(this.buildCommitDetailDrawer(c))
      }

      body.append(item)
    }

    if (this.commitsHasMore) {
      const moreBtn = h('button', 'gp-load-more', this.commitsLoading ? 'Loading…' : 'Load more')
      moreBtn.type = 'button'
      moreBtn.disabled = this.commitsLoading
      moreBtn.addEventListener('click', () => void this.loadCommits(true))
      body.append(moreBtn)
    }
  }

  private buildCommitDetailDrawer(commit: GitCommitInfo): HTMLDivElement {
    const drawer = h('div', 'gp-commit-detail')

    const head = h('div', 'gp-commit-detail-head')
    head.append(h('span', 'gp-commit-detail-sha', commit.shortOid))

    const copyBtn = h('button', 'gp-mini-btn')
    copyBtn.type = 'button'
    copyBtn.title = `Copy full SHA (${commit.oid})`
    copyBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy SHA'))
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      api.clipboard.write(commit.oid)
      showToast(`Copied commit ${commit.shortOid}`, 'info', { durationMs: 1800 })
    })
    head.append(copyBtn)
    drawer.append(head)

    const fullMsg = commit.body?.trim() ? `${commit.subject}\n\n${commit.body.trim()}` : commit.subject
    if (fullMsg) {
      drawer.append(h('p', 'gp-commit-detail-body', fullMsg))
    }

    const filesWrap = h('div', 'gp-commit-detail-files')
    if (this.commitFilesLoading.has(commit.oid)) {
      filesWrap.append(h('div', 'gp-section-empty', 'Loading changed files…'))
    } else {
      const files = this.commitFilesCache.get(commit.oid) ?? []
      if (!files.length) {
        filesWrap.append(h('div', 'gp-section-empty', 'No file changes recorded.'))
      } else {
        for (const f of files) {
          filesWrap.append(this.buildCommitFileRow(commit, f))
        }
      }
    }
    drawer.append(filesWrap)
    return drawer
  }

  private buildCommitFileRow(commit: GitCommitInfo, file: GitCommitFile): HTMLDivElement {
    const code = (file.status[0]?.toUpperCase() || 'M') as GitCode
    const row = h('div', `gp-file-row status-${code}`)
    row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path

    const name = basename(file.path)
    const parent = dirname(file.path)

    const mainBtn = h('button', 'gp-file-main')
    mainBtn.type = 'button'
    mainBtn.append(svgIcon(fileIconFor(name, false), 'gp-file-ic'), h('span', 'gp-file-name', name))
    if (parent && parent !== '.' && parent !== file.path) {
      mainBtn.append(h('span', 'gp-file-dir', parent))
    }
    mainBtn.addEventListener('click', () => void this.openCommitFileDiff(commit, file))

    row.append(mainBtn)
    if (file.added > 0 || file.removed > 0) {
      const stats = h('span', 'gp-file-stats')
      if (file.added > 0) stats.append(h('span', 'gp-stat-add', `+${file.added}`))
      if (file.removed > 0) stats.append(h('span', 'gp-stat-del', `−${file.removed}`))
      row.append(stats)
    }
    row.append(h('span', `gp-status-code gp-status-${code}`, code))
    return row
  }

  // ── Branches Section ─────────────────────────────────────────────────────

  private async loadBranches(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    this.branchesLoading = true
    this.renderSections()
    try {
      this.branches = await api.git.branches(gitRoot)
      this.branchesLoaded = true
    } catch (err) {
      showToast('Could not load branches', 'error', { detail: errorMessage(err) })
    } finally {
      this.branchesLoading = false
      this.renderSections()
    }
  }

  private renderBranchesBody(body: HTMLDivElement): void {
    if (this.showNewBranchForm) {
      const form = h('div', 'gp-inline-form')
      const input = h('input', 'gp-inline-input gp-new-branch-input')
      input.type = 'text'
      input.placeholder = 'New branch name (e.g. feat/topic)'
      input.value = this.newBranchValue
      input.spellcheck = false
      input.dataset.ownKeys = ''

      const foot = h('div', 'gp-inline-form-foot')
      const btns = h('div', 'gp-inline-form-btns')
      const cancelBtn = h('button', 'gp-mini-btn', 'Cancel')
      cancelBtn.type = 'button'
      const createBtn = h('button', 'gp-mini-btn primary', 'Create')
      createBtn.type = 'button'

      const cancel = (): void => {
        this.showNewBranchForm = false
        this.newBranchValue = ''
        this.renderSections()
      }

      const submit = async (): Promise<void> => {
        const name = input.value.trim()
        const gitRoot = this.gitState?.root
        if (!name || !gitRoot) return
        try {
          await api.git.checkout(gitRoot, name, true)
          this.showNewBranchForm = false
          this.newBranchValue = ''
          showToast(`Created & switched to ${name}`, 'success', { durationMs: 2200 })
          this.notifyMutated()
          void this.loadBranches()
        } catch (err) {
          showToast(`Could not create branch ${name}`, 'error', { detail: errorMessage(err) })
        }
      }

      input.addEventListener('input', () => {
        this.newBranchValue = input.value
      })
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          void submit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      })
      cancelBtn.addEventListener('click', cancel)
      createBtn.addEventListener('click', () => void submit())

      btns.append(cancelBtn, createBtn)
      foot.append(btns)
      form.append(input, foot)
      body.append(form)
    }

    if (this.branchesLoading && !this.branches.length) {
      body.append(h('div', 'gp-section-empty', 'Loading branches…'))
      return
    }

    const locals = this.branches.filter((b) => !b.remote)
    const remotes = this.branches.filter((b) => b.remote)

    if (!locals.length && !remotes.length) {
      body.append(h('div', 'gp-section-empty', 'No branches found.'))
      return
    }

    const appendGroup = (label: string, list: GitBranchInfo[]): void => {
      if (!list.length) return
      body.append(h('div', 'gp-subhead', label))
      for (const b of list) {
        const isCur = b.current || (!b.remote && b.name === this.gitState?.branch)
        const row = h('div', `gp-branch-row${isCur ? ' is-current' : ''}`)
        row.title = b.subject ? `${b.name} (${b.oid.slice(0, 7)}) — ${b.subject}` : b.name
        row.append(
          svgIcon(isCur ? 'check' : 'gitBranch', 'gp-branch-ic'),
          h('span', 'gp-branch-name', b.name)
        )

        const deltas: string[] = []
        if (b.ahead > 0) deltas.push(`↑${b.ahead}`)
        if (b.behind > 0) deltas.push(`↓${b.behind}`)
        if (deltas.length) row.append(h('span', 'gp-branch-delta', deltas.join(' ')))

        if (!isCur) {
          const actions = h('div', 'gp-row-actions')
          actions.append(
            this.makeActionIconBtn('gitMerge', `Merge ${b.name} into current branch`, () => void this.mergeBranch(b))
          )
          if (!b.remote) {
            actions.append(
              this.makeActionIconBtn('trash', `Delete branch ${b.name}`, () => void this.deleteBranch(b), 'danger')
            )
          }
          row.append(actions)
        }

        row.addEventListener('click', () => {
          if (!isCur) void this.checkoutBranch(b)
        })
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          void this.openBranchContextMenu(b, isCur, { x: e.clientX, y: e.clientY })
        })

        body.append(row)
      }
    }

    appendGroup('Local', locals)
    appendGroup('Remote', remotes)
  }

  // ── Stashes Section ──────────────────────────────────────────────────────

  private async loadStashes(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    this.stashesLoading = true
    this.renderSections()
    try {
      this.stashes = await api.git.stashes(gitRoot)
      this.stashesLoaded = true
    } catch (err) {
      showToast('Could not load stashes', 'error', { detail: errorMessage(err) })
    } finally {
      this.stashesLoading = false
      this.renderSections()
    }
  }

  private renderStashesBody(body: HTMLDivElement): void {
    if (this.showNewStashForm) {
      const form = h('div', 'gp-inline-form')
      const input = h('input', 'gp-inline-input gp-new-stash-input')
      input.type = 'text'
      input.placeholder = 'Optional stash message…'
      input.value = this.newStashValue
      input.spellcheck = true
      input.dataset.ownKeys = ''

      const foot = h('div', 'gp-inline-form-foot')
      const chkLabel = h('label', 'gp-amend-toggle')
      const chk = h('input')
      chk.type = 'checkbox'
      chk.checked = this.newStashIncludeUntracked
      chk.addEventListener('change', () => {
        this.newStashIncludeUntracked = chk.checked
      })
      chkLabel.append(chk, h('span', '', 'Untracked'))

      const btns = h('div', 'gp-inline-form-btns')
      const cancelBtn = h('button', 'gp-mini-btn', 'Cancel')
      cancelBtn.type = 'button'
      const saveBtn = h('button', 'gp-mini-btn primary', 'Stash')
      saveBtn.type = 'button'

      const cancel = (): void => {
        this.showNewStashForm = false
        this.newStashValue = ''
        this.renderSections()
      }

      const submit = async (): Promise<void> => {
        const gitRoot = this.gitState?.root
        if (!gitRoot) return
        try {
          await api.git.stashPush(gitRoot, input.value.trim() || undefined, this.newStashIncludeUntracked)
          this.showNewStashForm = false
          this.newStashValue = ''
          showToast('Saved changes to stash', 'success', { durationMs: 2200 })
          this.notifyMutated()
          void this.loadStashes()
        } catch (err) {
          showToast('Could not stash changes', 'error', { detail: errorMessage(err) })
        }
      }

      input.addEventListener('input', () => {
        this.newStashValue = input.value
      })
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          void submit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      })
      cancelBtn.addEventListener('click', cancel)
      saveBtn.addEventListener('click', () => void submit())

      btns.append(cancelBtn, saveBtn)
      foot.append(chkLabel, btns)
      form.append(input, foot)
      body.append(form)
    }

    if (this.stashesLoading && !this.stashes.length) {
      body.append(h('div', 'gp-section-empty', 'Loading stashes…'))
      return
    }

    if (!this.stashes.length) {
      body.append(h('div', 'gp-section-empty', 'No stashes saved.'))
      return
    }

    for (const s of this.stashes) {
      const row = h('div', 'gp-stash-row')
      row.title = `${s.refName} (${s.branch}): ${s.message}`
      row.append(svgIcon('gitStash', 'gp-branch-ic'))

      const text = h('div', 'gp-stash-text')
      text.append(h('span', 'gp-stash-msg', s.message || s.refName))
      const meta = h('div', 'gp-stash-meta')
      meta.append(h('span', 'gp-stash-ref', s.refName))
      if (s.branch) meta.append(h('span', '', s.branch))
      if (s.timestamp) meta.append(h('span', '', formatRelativeTime(s.timestamp)))
      text.append(meta)

      const actions = h('div', 'gp-row-actions')
      const applyBtn = h('button', 'gp-act-pill', 'Apply')
      applyBtn.type = 'button'
      applyBtn.title = `Apply ${s.refName} (keep stash)`
      applyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.applyStash(s, false)
      })

      const popBtn = h('button', 'gp-act-pill', 'Pop')
      popBtn.type = 'button'
      popBtn.title = `Pop ${s.refName} (apply & remove)`
      popBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.applyStash(s, true)
      })

      const dropBtn = this.makeActionIconBtn('trash', `Drop ${s.refName}`, () => void this.dropStash(s), 'danger')
      actions.append(applyBtn, popBtn, dropBtn)

      row.append(text, actions)
      body.append(row)
    }
  }

  // ── Menus & Context Menus ────────────────────────────────────────────────

  private async openCommitMenu(anchorEl: HTMLElement): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'commit', label: 'Commit', icon: 'check', accel: isMac ? 'Cmd+Enter' : 'Ctrl+Enter' },
      { id: 'commit-push', label: 'Commit & Push', icon: 'upload' },
      { id: 'commit-amend', label: 'Commit (Amend)', icon: 'edit' }
    ]
    const picked = await popupMenu(items, anchorFromElement(anchorEl, { preferAbove: false, align: 'right' }))
    if (!picked) return
    if (picked === 'commit') void this.performCommit({ amend: false })
    else if (picked === 'commit-push') void this.performCommit({ amend: this.commitAmend, pushAfter: true })
    else if (picked === 'commit-amend') void this.performCommit({ amend: true })
  }

  private async openMoreMenu(anchorEl: HTMLElement): Promise<void> {
    const inRepo = !!this.gitState?.root && !this.gitState?.error
    const { staged, changes } = this.partitionedEntries()
    const items: RichMenuItem[] = [
      { id: 'fetch', label: 'Fetch', icon: 'refresh', enabled: inRepo },
      { id: 'pull', label: 'Pull', icon: 'download', enabled: inRepo },
      { id: 'pull-rebase', label: 'Pull (Rebase)', icon: 'download', enabled: inRepo },
      { id: 'push', label: 'Push', icon: 'upload', enabled: inRepo },
      { separator: true },
      { id: 'amend', label: 'Commit (Amend)', icon: 'edit', enabled: inRepo },
      { id: 'undo-commit', label: 'Undo Last Commit', icon: 'undo', enabled: inRepo && !this.gitState?.unborn },
      { id: 'stash', label: 'Stash Changes…', icon: 'gitStash', enabled: inRepo },
      { separator: true },
      { id: 'stage-all', label: 'Stage All Changes', icon: 'plus', enabled: inRepo && changes.length > 0 },
      { id: 'unstage-all', label: 'Unstage All Changes', icon: 'rotateCcw', enabled: inRepo && staged.length > 0 },
      {
        id: 'discard-all',
        label: 'Discard All Unstaged Changes…',
        icon: 'trash',
        danger: true,
        enabled: inRepo && changes.length > 0
      },
      { separator: true },
      { id: 'init', label: 'Initialize Repository', icon: 'gitBranch', enabled: !inRepo && !!this.root }
    ]

    const picked = await popupMenu(items, anchorFromElement(anchorEl, { preferAbove: false, align: 'right' }))
    if (!picked) return

    switch (picked) {
      case 'fetch':
        void this.runRemoteOp('fetch')
        break
      case 'pull':
        void this.runRemoteOp('pull', false)
        break
      case 'pull-rebase':
        void this.runRemoteOp('pull', true)
        break
      case 'push':
        void this.runRemoteOp('push')
        break
      case 'amend':
        this.commitAmend = true
        this.syncComposerControls()
        if (!this.commitMessage.trim() && this.gitState?.root) {
          const msg = await api.git.lastCommitMessage(this.gitState.root).catch(() => '')
          if (msg.trim()) {
            this.commitMessage = msg.trimEnd()
            if (this.msgInputEl) this.msgInputEl.value = this.commitMessage
            this.updateSubjectCounter()
          }
        }
        this.msgInputEl?.focus()
        break
      case 'undo-commit':
        void this.undoLastCommit()
        break
      case 'stash':
        this.sectionOpen.stashes = true
        this.showNewStashForm = true
        if (!this.stashesLoaded && !this.stashesLoading) void this.loadStashes()
        this.renderSections()
        requestAnimationFrame(() => {
          this.scrollEl.querySelector<HTMLInputElement>('.gp-new-stash-input')?.focus()
        })
        break
      case 'stage-all':
        void this.stageAll()
        break
      case 'unstage-all':
        void this.unstageAll()
        break
      case 'discard-all':
        void this.discardAll()
        break
      case 'init':
        void this.initRepository()
        break
    }
  }

  private async openFileContextMenu(
    entry: GitFileEntry,
    scope: 'conflict' | 'staged' | 'unstaged',
    anchor: { x: number; y: number }
  ): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'diff', label: 'Open Diff', icon: 'diff' },
      { id: 'open', label: 'Open File', icon: 'file' },
      { separator: true },
      ...(scope === 'conflict'
        ? [
            { id: 'ours', label: 'Accept Ours', icon: 'check' },
            { id: 'theirs', label: 'Accept Theirs', icon: 'check' }
          ]
        : scope === 'staged'
          ? [{ id: 'unstage', label: 'Unstage File', icon: 'rotateCcw' }]
          : [
              { id: 'stage', label: 'Stage File', icon: 'plus' },
              { id: 'discard', label: 'Discard Changes', icon: 'undo', danger: true }
            ]),
      { separator: true },
      { id: 'copy-rel', label: 'Copy Relative Path', icon: 'clipboard' },
      { id: 'reveal', label: revealInOsLabel(), icon: 'folderOpen' }
    ]

    const picked = await popupMenu(items, anchor)
    if (!picked) return
    switch (picked) {
      case 'diff':
        if (scope === 'staged') void this.openStagedDiff(entry)
        else if (scope === 'conflict') void this.openConflictDiff(entry)
        else void this.openUnstagedDiff(entry)
        break
      case 'open':
        this.openWorkingFile(entry.path)
        break
      case 'ours':
        void this.resolveConflict(entry, 'ours')
        break
      case 'theirs':
        void this.resolveConflict(entry, 'theirs')
        break
      case 'stage':
        void this.stageFile(entry)
        break
      case 'unstage':
        void this.unstageFile(entry)
        break
      case 'discard':
        void this.discardEntry(entry)
        break
      case 'copy-rel':
        api.clipboard.write(entry.relPath)
        showToast(`Copied relative path: ${entry.relPath}`, 'info', { durationMs: 1800 })
        break
      case 'reveal':
        api.fs.reveal(entry.path)
        break
    }
  }

  private async openSessionContextMenu(item: SessionChange, anchor: { x: number; y: number }): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'diff', label: 'Open Diff', icon: 'diff' },
      { id: 'open', label: 'Open File', icon: 'file' },
      { separator: true },
      { id: 'revert', label: 'Revert to Agent Baseline', icon: 'undo', danger: true },
      { separator: true },
      { id: 'copy-rel', label: 'Copy Relative Path', icon: 'clipboard' },
      { id: 'reveal', label: revealInOsLabel(), icon: 'folderOpen' }
    ]
    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked === 'diff') void this.openSessionDiff(item)
    else if (picked === 'open') this.openWorkingFile(item.path)
    else if (picked === 'revert') void this.revertSessionItem(item)
    else if (picked === 'copy-rel') {
      api.clipboard.write(item.relPath)
      showToast(`Copied relative path: ${item.relPath}`, 'info', { durationMs: 1800 })
    } else if (picked === 'reveal') {
      api.fs.reveal(item.path)
    }
  }

  private async openBranchContextMenu(
    branch: GitBranchInfo,
    isCurrent: boolean,
    anchor: { x: number; y: number }
  ): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'checkout', label: 'Checkout', icon: 'gitBranch', enabled: !isCurrent },
      { id: 'merge', label: 'Merge into Current', icon: 'gitMerge', enabled: !isCurrent },
      { separator: true },
      { id: 'copy', label: 'Copy Branch Name', icon: 'copy' },
      ...(!branch.remote && !isCurrent
        ? [
            { separator: true },
            { id: 'delete', label: 'Delete Branch…', icon: 'trash', danger: true },
            { id: 'force-delete', label: 'Force Delete Branch…', icon: 'trash', danger: true }
          ]
        : [])
    ]
    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked === 'checkout') void this.checkoutBranch(branch)
    else if (picked === 'merge') void this.mergeBranch(branch)
    else if (picked === 'copy') {
      api.clipboard.write(branch.name)
      showToast(`Copied branch ${branch.name}`, 'info', { durationMs: 1800 })
    } else if (picked === 'delete') void this.deleteBranch(branch, false)
    else if (picked === 'force-delete') void this.deleteBranch(branch, true)
  }

  // ── Git Actions ──────────────────────────────────────────────────────────

  private async confirmDiscardAction(title: string, detail: string): Promise<boolean> {
    if (this.opts.getConfirmDiscard?.() === false) return true
    if (this.opts.onConfirmDiscard) return this.opts.onConfirmDiscard(title, detail)
    const choice = await api.confirm(title, detail, ['Discard', 'Cancel'])
    return choice === 0
  }

  private openWorkingFile(path: string): void {
    this.opts.onOpenFile?.(path, true)
  }

  async openGitDiffForPath(path: string): Promise<void> {
    const norm = normalize(path)
    const key = pathKey(norm)
    const entry = this.gitEntries().find((e) => pathKey(e.path) === key)
    if (entry) {
      if (entry.conflicted) await this.openConflictDiff(entry)
      else if (entry.unstaged || entry.untracked) await this.openUnstagedDiff(entry)
      else await this.openStagedDiff(entry)
      return
    }

    // Fallback: compare file directly against Git HEAD
    const gitRoot = this.gitState?.root
    const relPath = (gitRoot ? relative(gitRoot, norm) : relative(this.root, norm)) ?? basename(norm)
    const current = await api.fs.read(norm)
    if (current.text == null) {
      showToast('Cannot open text diff for this file', 'warn', { detail: basename(norm) })
      return
    }
    const headText = (await api.git.show(norm)) ?? ''
    this.opts.onOpenDiff?.({
      tabName: `${relPath} (Working Tree)`,
      filePath: norm,
      originalText: headText,
      proposedText: current.text,
      source: 'git',
      editable: true,
      staged: false,
      gitRoot: gitRoot ?? this.root,
      gitRelPath: relPath,
      leftLabel: 'HEAD',
      rightLabel: 'Working Tree'
    })
  }

  private async openStagedDiff(entry: GitFileEntry): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const name = basename(entry.path)
    try {
      const expectsHead = !this.gitState?.unborn && entry.indexStatus !== 'A'
      const expectsIndex = entry.indexStatus !== 'D'
      const [headText, indexText] = await Promise.all([
        expectsHead
          ? api.git.showRef(gitRoot, `HEAD:${entry.origPath || entry.relPath}`).catch(() => null)
          : Promise.resolve<string | null>(null),
        expectsIndex
          ? api.git.showRef(gitRoot, `:${entry.relPath}`).catch(() => null)
          : Promise.resolve<string | null>(null)
      ])
      if ((expectsHead && headText == null) || (expectsIndex && indexText == null)) {
        showToast('Cannot open text diff for binary or oversized file', 'warn', {
          detail: `${name} is binary or exceeds the 8 MB text diff limit.`
        })
        return
      }
      this.opts.onOpenDiff?.({
        tabName: `${entry.relPath} (Staged)`,
        filePath: entry.path,
        originalText: headText ?? '',
        proposedText: indexText ?? '',
        source: 'git',
        editable: false,
        staged: true,
        gitRoot,
        gitRelPath: entry.relPath,
        leftLabel: 'HEAD',
        rightLabel: 'Staged (Index)'
      })
    } catch (err) {
      showToast(`Could not open staged diff for ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async openUnstagedDiff(entry: GitFileEntry): Promise<void> {
    const gitRoot = this.gitState?.root
    const name = basename(entry.path)
    try {
      const current = await api.fs.read(entry.path)
      if (current.text == null) {
        if (current.reason === 'binary') {
          showToast('Cannot open diff for binary file', 'warn', {
            detail: `${name} is a binary file and cannot be edited in text diff view.`
          })
          return
        }
        if (current.reason === 'too-large') {
          showToast('File too large for diff view', 'warn', {
            detail: `${name} exceeds the 8 MB text diff limit.`
          })
          return
        }
        if (entry.code !== 'D' && entry.worktreeStatus !== 'D') {
          showToast('File is unavailable on disk', 'warn', { detail: name })
          return
        }
      }

      let originalText: string | null = null
      if (!entry.untracked) {
        if (gitRoot) {
          originalText = await api.git.showRef(gitRoot, `:${entry.relPath}`).catch(() => null)
          if (originalText == null && !this.gitState?.unborn) {
            originalText = await api.git.showRef(gitRoot, `HEAD:${entry.relPath}`).catch(() => null)
          }
        }
        if (originalText == null) {
          originalText = await api.git.show(entry.path).catch(() => null)
        }
      }

      this.opts.onOpenDiff?.({
        tabName: `${entry.relPath} (Working Tree)`,
        filePath: entry.path,
        originalText: originalText ?? '',
        proposedText: current.text ?? '',
        source: 'git',
        editable: current.text != null,
        staged: false,
        gitRoot: gitRoot ?? undefined,
        gitRelPath: entry.relPath,
        leftLabel: entry.untracked ? 'New File' : 'Index',
        rightLabel: 'Working Tree'
      })
    } catch (err) {
      showToast(`Could not load diff for ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async openConflictDiff(entry: GitFileEntry): Promise<void> {
    const gitRoot = this.gitState?.root
    const name = basename(entry.path)
    try {
      const current = await api.fs.read(entry.path)
      if (current.text == null) {
        showToast('Cannot open text diff for conflict file', 'warn', { detail: name })
        return
      }
      const headText = gitRoot
        ? await api.git.showRef(gitRoot, `HEAD:${entry.relPath}`).catch(() => null)
        : await api.git.show(entry.path).catch(() => null)

      this.opts.onOpenDiff?.({
        tabName: `${entry.relPath} (Conflict)`,
        filePath: entry.path,
        originalText: headText ?? '',
        proposedText: current.text,
        source: 'git',
        editable: true,
        staged: false,
        gitRoot: gitRoot ?? undefined,
        gitRelPath: entry.relPath,
        leftLabel: 'HEAD',
        rightLabel: 'Working Tree (Conflict)'
      })
    } catch (err) {
      showToast(`Could not load conflict diff for ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async openSessionDiff(item: SessionChange): Promise<void> {
    const name = basename(item.path)
    try {
      const current = await api.fs.read(item.path)
      if (current.text == null) {
        showToast('Cannot open text diff for this file', 'warn', { detail: name })
        return
      }
      const baseline = (await api.fs.getBaseline(item.path).catch(() => null)) ?? ''
      this.opts.onOpenDiff?.({
        tabName: `${item.relPath} (Agent Baseline)`,
        filePath: item.path,
        originalText: baseline,
        proposedText: current.text,
        source: 'session',
        editable: true,
        leftLabel: 'Agent Baseline',
        rightLabel: 'Working Tree'
      })
    } catch (err) {
      showToast(`Could not load diff for ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async openCommitFileDiff(commit: GitCommitInfo, file: GitCommitFile): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const name = basename(file.path)
    try {
      const expectsParent = commit.parents.length > 0 && !file.status.startsWith('A')
      const expectsCommit = !file.status.startsWith('D')
      const parentSpec = expectsParent ? `${commit.parents[0]}:${file.origPath || file.path}` : null
      const [parentText, commitText] = await Promise.all([
        parentSpec ? api.git.showRef(gitRoot, parentSpec).catch(() => null) : Promise.resolve<string | null>(null),
        expectsCommit
          ? api.git.showRef(gitRoot, `${commit.oid}:${file.path}`).catch(() => null)
          : Promise.resolve<string | null>(null)
      ])
      if ((expectsParent && parentText == null) || (expectsCommit && commitText == null)) {
        showToast('Cannot open text diff for binary or oversized file', 'warn', {
          detail: `${name} is binary or exceeds the 8 MB text diff limit.`
        })
        return
      }

      this.opts.onOpenDiff?.({
        tabName: `${file.path} (${commit.shortOid})`,
        filePath: join(gitRoot, file.path),
        originalText: parentText ?? '',
        proposedText: commitText ?? '',
        source: 'git',
        editable: false,
        gitRoot,
        gitRelPath: file.path,
        leftLabel: commit.parents.length > 0 ? `${commit.shortOid}~1` : 'Empty',
        rightLabel: commit.shortOid
      })
    } catch (err) {
      showToast(`Could not load commit diff for ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async stageFile(entry: GitFileEntry): Promise<void> {
    try {
      await api.git.stageFile(entry.path)
      this.notifyMutated()
    } catch (err) {
      showToast(`Could not stage ${basename(entry.path)}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async unstageFile(entry: GitFileEntry): Promise<void> {
    try {
      await api.git.unstageFile(entry.path)
      this.notifyMutated()
    } catch (err) {
      showToast(`Could not unstage ${basename(entry.path)}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async stageAll(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    try {
      await api.git.stageAll(gitRoot)
      this.notifyMutated()
    } catch (err) {
      showToast('Could not stage all changes', 'error', { detail: errorMessage(err) })
    }
  }

  private async unstageAll(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    try {
      await api.git.unstageAll(gitRoot)
      this.notifyMutated()
    } catch (err) {
      showToast('Could not unstage all changes', 'error', { detail: errorMessage(err) })
    }
  }

  private async discardEntry(entry: GitFileEntry): Promise<void> {
    const name = basename(entry.path)
    const ok = await this.confirmDiscardAction(
      entry.untracked ? `Discard untracked file "${name}"?` : `Discard changes in "${name}"?`,
      entry.untracked
        ? 'This untracked file will be moved to the system trash.'
        : 'Unstaged edits in this file will be permanently discarded.'
    )
    if (!ok) return

    try {
      if (entry.untracked) await api.fs.trash(entry.path)
      else await api.git.revertFile(entry.path)
      showToast(`Discarded ${name}`, 'info', { durationMs: 2000 })
      this.notifyMutated()
    } catch (err) {
      showToast(`Could not discard ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async discardAll(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const { changes } = this.partitionedEntries()
    if (!changes.length) return
    const hasUntracked = changes.some((e) => e.untracked)
    const ok = await this.confirmDiscardAction(
      `Discard all ${changes.length} unstaged change${changes.length === 1 ? '' : 's'}?`,
      hasUntracked
        ? 'Tracked modifications will be reverted and untracked files will be removed.'
        : 'All unstaged modifications in the working tree will be reverted.'
    )
    if (!ok) return

    try {
      await api.git.discardAll(gitRoot, hasUntracked)
      showToast('Discarded all unstaged changes', 'info', { durationMs: 2200 })
      this.notifyMutated()
    } catch (err) {
      showToast('Could not discard changes', 'error', { detail: errorMessage(err) })
    }
  }

  private async resolveConflict(entry: GitFileEntry, side: 'ours' | 'theirs'): Promise<void> {
    try {
      await api.git.resolveConflict(entry.path, side)
      showToast(`Resolved ${basename(entry.path)} (${side})`, 'success', { durationMs: 2000 })
      this.notifyMutated()
    } catch (err) {
      showToast(`Could not resolve ${basename(entry.path)}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async revertSessionItem(item: SessionChange): Promise<void> {
    const name = basename(item.path)
    const ok = await this.confirmDiscardAction(
      `Revert ${name} to Agent baseline?`,
      'Current file contents will be replaced with the saved Agent session baseline.'
    )
    if (!ok) return

    try {
      const baseline = await api.fs.getBaseline(item.path)
      if (baseline == null) {
        showToast('No baseline snapshot available', 'warn', { detail: name })
        return
      }
      const cur = await api.fs.read(item.path).catch(() => null)
      if (cur?.reason === 'binary') {
        showToast('Cannot revert binary file from text baseline', 'warn', { detail: name })
        return
      }
      await api.fs.write(item.path, baseline, { bom: cur?.bom, eol: cur?.eol })
      showToast(`Reverted ${name}`, 'info', { durationMs: 2000 })
      this.notifyMutated()
      await this.refreshSessionChanges()
    } catch (err) {
      showToast(`Could not revert ${name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async resetBaseline(): Promise<void> {
    if (!this.root) return
    try {
      await api.fs.resetBaselines(this.root)
      this.opts.onResetBaseline?.()
      showToast('Agent baseline reset', 'info', {
        detail: 'Current files are now the baseline for session changes.',
        durationMs: 2200
      })
      await this.refreshSessionChanges()
    } catch (err) {
      showToast('Could not reset baseline', 'error', { detail: errorMessage(err) })
    }
  }

  private async performCommit(opts: { amend?: boolean; pushAfter?: boolean } = {}): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot || this.commitBusy) return

    const msg = this.commitMessage.trim()
    const amend = !!opts.amend

    if (!msg) {
      this.commitError = 'Enter a commit message before committing.'
      this.commitErrorOfferStageAll = false
      this.renderCommitError()
      this.msgInputEl?.focus()
      return
    }

    const { staged, changes } = this.partitionedEntries()
    if (!amend && staged.length === 0) {
      this.commitError = 'No staged changes to commit.'
      this.commitErrorOfferStageAll = changes.length > 0
      this.renderCommitError()
      return
    }

    this.commitBusy = true
    this.commitError = null
    this.commitErrorOfferStageAll = false
    this.syncComposerControls()

    try {
      const oid = await api.git.commit(gitRoot, msg, { amend })
      this.commitMessage = ''
      this.commitAmend = false
      if (this.msgInputEl) this.msgInputEl.value = ''
      showToast(amend ? `Amended commit ${oid.slice(0, 7)}` : `Committed ${oid.slice(0, 7)}`, 'success', {
        durationMs: 2400
      })
      this.notifyMutated()

      if (opts.pushAfter) {
        await this.runRemoteOp('push')
      }
    } catch (err) {
      this.commitError = errorMessage(err)
      this.commitErrorOfferStageAll = false
    } finally {
      this.commitBusy = false
      this.syncComposerControls()
    }
  }

  private async undoLastCommit(): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const choice = await api.confirm(
      'Undo last commit?',
      'Runs a soft reset to HEAD~1 and keeps your committed changes staged.',
      ['Undo Commit', 'Cancel']
    )
    if (choice !== 0) return

    try {
      const prevMsg = await api.git.lastCommitMessage(gitRoot).catch(() => '')
      await api.git.undoLastCommit(gitRoot)
      if (!this.commitMessage.trim() && prevMsg.trim()) {
        this.commitMessage = prevMsg.trimEnd()
        if (this.msgInputEl) this.msgInputEl.value = this.commitMessage
        this.updateSubjectCounter()
      }
      showToast('Undid last commit (changes kept staged)', 'info', { durationMs: 2400 })
      this.notifyMutated()
    } catch (err) {
      showToast('Could not undo last commit', 'error', { detail: errorMessage(err) })
    }
  }

  private async runRemoteOp(op: 'fetch' | 'pull' | 'push', rebase = false): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot || this.syncBusy) return
    this.syncBusy = op
    this.renderHeader()

    try {
      let out = ''
      if (op === 'fetch') {
        out = await api.git.fetch(gitRoot)
        showToast('Fetched remote updates', 'success', { detail: out.trim() || undefined, durationMs: 2200 })
      } else if (op === 'pull') {
        out = await api.git.pull(gitRoot, rebase)
        showToast(rebase ? 'Pulled (rebase)' : 'Pulled from remote', 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else {
        const setUpstream = !this.gitState?.upstream
        out = await api.git.push(gitRoot, setUpstream)
        showToast('Pushed to remote', 'success', { detail: out.trim() || undefined, durationMs: 2400 })
      }
      this.notifyMutated()
    } catch (err) {
      showToast(`Git ${op} failed`, 'error', { detail: errorMessage(err) })
    } finally {
      this.syncBusy = null
      this.renderHeader()
    }
  }

  private async runOperationAction(action: 'continue' | 'abort' | 'skip'): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot || this.opBusy) return

    if (action === 'abort') {
      const opName = this.gitState?.operation ?? 'operation'
      const choice = await api.confirm(
        `Abort ${opName}?`,
        'In-progress conflict resolution state will be discarded.',
        ['Abort', 'Cancel']
      )
      if (choice !== 0) return
    }

    this.opBusy = true
    this.renderBanners()
    try {
      await api.git.operationAction(gitRoot, action)
      showToast(`Git ${action} completed`, 'success', { durationMs: 2200 })
      this.notifyMutated()
    } catch (err) {
      showToast(`Could not ${action} operation`, 'error', { detail: errorMessage(err) })
    } finally {
      this.opBusy = false
      this.renderBanners()
    }
  }

  private async initRepository(): Promise<void> {
    if (!this.root || this.initBusy) return
    this.initBusy = true
    this.renderBanners()
    try {
      await api.git.init(this.root)
      showToast('Initialized Git repository', 'success', { durationMs: 2200 })
      this.notifyMutated()
    } catch (err) {
      showToast('Could not initialize repository', 'error', { detail: errorMessage(err) })
    } finally {
      this.initBusy = false
      this.renderBanners()
    }
  }

  private async checkoutBranch(branch: GitBranchInfo): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const target = normalizeCheckoutTarget(branch)
    try {
      await api.git.checkout(gitRoot, target, false)
      showToast(`Switched to ${target}`, 'success', { durationMs: 2200 })
      this.notifyMutated()
      void this.loadBranches()
    } catch (err) {
      showToast(`Could not checkout ${target}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async mergeBranch(branch: GitBranchInfo): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    try {
      const out = await api.git.mergeBranch(gitRoot, branch.name)
      showToast(`Merged ${branch.name}`, 'success', { detail: out.trim() || undefined, durationMs: 2400 })
      this.notifyMutated()
      void this.loadBranches()
    } catch (err) {
      showToast(`Merge ${branch.name} needs attention`, 'error', { detail: errorMessage(err) })
      this.notifyMutated()
    }
  }

  private async deleteBranch(branch: GitBranchInfo, force = false): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const choice = await api.confirm(
      `${force ? 'Force delete' : 'Delete'} branch "${branch.name}"?`,
      force
        ? 'Unmerged commits on this branch may become unreachable.'
        : 'The local branch reference will be removed.',
      [force ? 'Force Delete' : 'Delete', 'Cancel']
    )
    if (choice !== 0) return

    try {
      await api.git.deleteBranch(gitRoot, branch.name, force)
      showToast(`Deleted branch ${branch.name}`, 'info', { durationMs: 2000 })
      this.notifyMutated()
      void this.loadBranches()
    } catch (err) {
      if (!force) {
        const forceChoice = await api.confirm(
          `Branch "${branch.name}" is not fully merged.`,
          `${errorMessage(err)}\n\nForce delete anyway?`,
          ['Force Delete', 'Cancel']
        )
        if (forceChoice === 0) {
          await this.deleteBranch(branch, true)
        }
        return
      }
      showToast(`Could not delete branch ${branch.name}`, 'error', { detail: errorMessage(err) })
    }
  }

  private async applyStash(stash: GitStashEntry, pop: boolean): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    try {
      if (pop) await api.git.stashPop(gitRoot, stash.refName)
      else await api.git.stashApply(gitRoot, stash.refName)
      showToast(pop ? `Popped ${stash.refName}` : `Applied ${stash.refName}`, 'success', { durationMs: 2200 })
      this.notifyMutated()
      void this.loadStashes()
    } catch (err) {
      showToast(`Could not ${pop ? 'pop' : 'apply'} ${stash.refName}`, 'error', { detail: errorMessage(err) })
      this.notifyMutated()
    }
  }

  private async dropStash(stash: GitStashEntry): Promise<void> {
    const gitRoot = this.gitState?.root
    if (!gitRoot) return
    const choice = await api.confirm(
      `Drop ${stash.refName}?`,
      stash.message ? `"${stash.message}" will be permanently removed.` : 'This stash entry will be permanently removed.',
      ['Delete', 'Cancel']
    )
    if (choice !== 0) return

    try {
      await api.git.stashDrop(gitRoot, stash.refName)
      showToast(`Dropped ${stash.refName}`, 'info', { durationMs: 2000 })
      this.notifyMutated()
      void this.loadStashes()
    } catch (err) {
      showToast(`Could not drop ${stash.refName}`, 'error', { detail: errorMessage(err) })
    }
  }
}
