// Binary-tree split-pane layout model and interactive DOM renderer.
// Each terminal tab owns one PaneNode root; splits subdivide space recursively
// with resizable sashes, spatial directional focus, and zero-reparenting zoom.

import { h } from '../bridge'

export type SplitDirection = 'horizontal' | 'vertical'
export type FocusDirection = 'left' | 'right' | 'up' | 'down'

export interface LeafNode {
  kind: 'leaf'
  paneId: string
}

export interface SplitNode {
  kind: 'split'
  id: string
  direction: SplitDirection
  /** Fraction [0.12, 0.88] allocated to child `a`. */
  ratio: number
  a: PaneNode
  b: PaneNode
}

export type PaneNode = LeafNode | SplitNode

export const MIN_PANE_WIDTH = 220
export const MIN_PANE_HEIGHT = 120

const MIN_RATIO = 0.12
const MAX_RATIO = 0.88
const SASH_SIZE = 1
let nextSplitSeq = 1

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, ratio))
}

/**
 * Computes the unzoomed layout dimensions of `paneId` within a container of
 * `containerWidth × containerHeight` by walking split ratios along the tree.
 */
export function computePaneSize(
  root: PaneNode,
  paneId: string,
  containerWidth: number,
  containerHeight: number
): { width: number; height: number } | null {
  if (root.kind === 'leaf') {
    return root.paneId === paneId ? { width: containerWidth, height: containerHeight } : null
  }
  if (root.direction === 'horizontal') {
    const usable = Math.max(0, containerWidth - SASH_SIZE)
    const wA = usable * root.ratio
    const wB = usable * (1 - root.ratio)
    return (
      computePaneSize(root.a, paneId, wA, containerHeight) ??
      computePaneSize(root.b, paneId, wB, containerHeight)
    )
  }
  const usable = Math.max(0, containerHeight - SASH_SIZE)
  const hA = usable * root.ratio
  const hB = usable * (1 - root.ratio)
  return (
    computePaneSize(root.a, paneId, containerWidth, hA) ??
    computePaneSize(root.b, paneId, containerWidth, hB)
  )
}

export function createLeaf(paneId: string): LeafNode {
  return { kind: 'leaf', paneId }
}

/** Replaces `targetPaneId` with a SplitNode containing the target (`a`) and `newPaneId` (`b`). */
export function splitLeaf(
  root: PaneNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  ratio = 0.5
): PaneNode {
  if (root.kind === 'leaf') {
    if (root.paneId !== targetPaneId) return root
    return {
      kind: 'split',
      id: `split-${nextSplitSeq++}`,
      direction,
      ratio: clampRatio(ratio),
      a: root,
      b: createLeaf(newPaneId)
    }
  }
  const nextA = splitLeaf(root.a, targetPaneId, newPaneId, direction, ratio)
  if (nextA !== root.a) return { ...root, a: nextA }
  const nextB = splitLeaf(root.b, targetPaneId, newPaneId, direction, ratio)
  if (nextB !== root.b) return { ...root, b: nextB }
  return root
}

/** Removes `paneId`, collapsing its parent split to the surviving sibling. */
export function removeLeaf(
  root: PaneNode,
  paneId: string
): { next: PaneNode | null; siblingPaneId: string | null } {
  if (root.kind === 'leaf') {
    return root.paneId === paneId ? { next: null, siblingPaneId: null } : { next: root, siblingPaneId: null }
  }
  if (root.a.kind === 'leaf' && root.a.paneId === paneId) {
    return { next: root.b, siblingPaneId: firstLeafId(root.b) }
  }
  if (root.b.kind === 'leaf' && root.b.paneId === paneId) {
    return { next: root.a, siblingPaneId: lastLeafId(root.a) }
  }
  const fromA = removeLeaf(root.a, paneId)
  if (fromA.next !== root.a) {
    return {
      next: fromA.next ? { ...root, a: fromA.next } : root.b,
      siblingPaneId: fromA.siblingPaneId ?? firstLeafId(root.b)
    }
  }
  const fromB = removeLeaf(root.b, paneId)
  if (fromB.next !== root.b) {
    return {
      next: fromB.next ? { ...root, b: fromB.next } : root.a,
      siblingPaneId: fromB.siblingPaneId ?? lastLeafId(root.a)
    }
  }
  return { next: root, siblingPaneId: null }
}

export function updateRatio(root: PaneNode, splitId: string, ratio: number): PaneNode {
  if (root.kind === 'leaf') return root
  if (root.id === splitId) return { ...root, ratio: clampRatio(ratio) }
  const nextA = updateRatio(root.a, splitId, ratio)
  if (nextA !== root.a) return { ...root, a: nextA }
  const nextB = updateRatio(root.b, splitId, ratio)
  if (nextB !== root.b) return { ...root, b: nextB }
  return root
}

/** Replaces a leaf pane ID in-place while preserving exact split structure and ratios. */
export function replaceLeaf(root: PaneNode, oldPaneId: string, newPaneId: string): PaneNode {
  if (root.kind === 'leaf') {
    return root.paneId === oldPaneId ? { kind: 'leaf', paneId: newPaneId } : root
  }
  const nextA = replaceLeaf(root.a, oldPaneId, newPaneId)
  if (nextA !== root.a) return { ...root, a: nextA }
  const nextB = replaceLeaf(root.b, oldPaneId, newPaneId)
  if (nextB !== root.b) return { ...root, b: nextB }
  return root
}

export function listLeafIds(root: PaneNode): string[] {
  if (root.kind === 'leaf') return [root.paneId]
  return [...listLeafIds(root.a), ...listLeafIds(root.b)]
}

export function countLeaves(root: PaneNode): number {
  if (root.kind === 'leaf') return 1
  return countLeaves(root.a) + countLeaves(root.b)
}

export function containsLeaf(root: PaneNode, paneId: string): boolean {
  if (root.kind === 'leaf') return root.paneId === paneId
  return containsLeaf(root.a, paneId) || containsLeaf(root.b, paneId)
}

export function firstLeafId(node: PaneNode): string {
  return node.kind === 'leaf' ? node.paneId : firstLeafId(node.a)
}

export function lastLeafId(node: PaneNode): string {
  return node.kind === 'leaf' ? node.paneId : lastLeafId(node.b)
}

/**
 * Spatial neighbor lookup using rendered pane bounding rects.
 * Prefers panes directly adjacent along `dir` that overlap on the perpendicular axis.
 */
export function findNeighborPane(
  rects: Map<string, DOMRect>,
  activePaneId: string,
  dir: FocusDirection
): string | null {
  const cur = rects.get(activePaneId)
  if (!cur) return null
  const curCx = cur.left + cur.width / 2
  const curCy = cur.top + cur.height / 2
  const tol = 6

  let bestId: string | null = null
  let bestScore = Number.POSITIVE_INFINITY

  for (const [id, r] of rects) {
    if (id === activePaneId || r.width <= 0 || r.height <= 0) continue
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2

    let primaryGap = 0
    let perpOverlap = 0
    let perpDist = 0

    if (dir === 'left') {
      if (r.right > cur.left + tol) continue
      primaryGap = Math.max(0, cur.left - r.right)
      perpOverlap = Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top)
      perpDist = Math.abs(cy - curCy)
    } else if (dir === 'right') {
      if (r.left < cur.right - tol) continue
      primaryGap = Math.max(0, r.left - cur.right)
      perpOverlap = Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top)
      perpDist = Math.abs(cy - curCy)
    } else if (dir === 'up') {
      if (r.bottom > cur.top + tol) continue
      primaryGap = Math.max(0, cur.top - r.bottom)
      perpOverlap = Math.min(cur.right, r.right) - Math.max(cur.left, r.left)
      perpDist = Math.abs(cx - curCx)
    } else {
      if (r.top < cur.bottom - tol) continue
      primaryGap = Math.max(0, r.top - cur.bottom)
      perpOverlap = Math.min(cur.right, r.right) - Math.max(cur.left, r.left)
      perpDist = Math.abs(cx - curCx)
    }

    // Strongly favor panes sharing an edge with perpendicular overlap.
    const nonOverlapPenalty = perpOverlap > 0 ? 0 : 10_000
    const score = nonOverlapPenalty + primaryGap * 8 + perpDist
    if (score < bestScore) {
      bestScore = score
      bestId = id
    }
  }
  return bestId
}

export interface SplitRenderCallbacks {
  getPaneElement: (paneId: string) => HTMLElement | null
  onRatioChange: (splitId: string, ratio: number) => void
  onResize: () => void
}

/**
 * Mounts a `PaneNode` binary tree into `container` with draggable sashes and
 * CSS zoom-path classes (so toggling zoom never detaches WebGL canvases).
 */
export function renderSplitTree(
  container: HTMLElement,
  root: PaneNode,
  activePaneId: string,
  zoomed: boolean,
  cb: SplitRenderCallbacks
): void {
  // Snapshot each surviving pane's xterm viewport scrollTop before reparenting,
  // because moving DOM subtrees resets scrollTop to 0 in Chromium/WebView2.
  const savedScrolls = new Map<HTMLElement, number>()
  for (const paneId of listLeafIds(root)) {
    const paneEl = cb.getPaneElement(paneId)
    const vp = paneEl?.querySelector<HTMLElement>('.xterm-viewport')
    if (vp && vp.scrollTop > 0) {
      savedScrolls.set(vp, vp.scrollTop)
    }
  }

  container.replaceChildren()
  container.classList.toggle('zoomed', zoomed)
  container.classList.toggle('has-splits', root.kind === 'split')

  const build = (node: PaneNode): { el: HTMLElement; hasActive: boolean } => {
    if (node.kind === 'leaf') {
      const slot = h('div', 'term-pane-slot')
      slot.dataset.paneId = node.paneId
      const isActive = node.paneId === activePaneId
      if (isActive) slot.classList.add('zoom-target')
      const paneEl = cb.getPaneElement(node.paneId)
      if (paneEl) slot.append(paneEl)
      return { el: slot, hasActive: isActive }
    }

    const wrap = h('div', `term-split term-split-${node.direction === 'horizontal' ? 'h' : 'v'}`)
    wrap.dataset.splitId = node.id

    const childA = build(node.a)
    const childB = build(node.b)

    childA.el.style.flex = `${node.ratio} 1 0px`
    childB.el.style.flex = `${1 - node.ratio} 1 0px`

    const sash = h('div', `term-sash term-sash-${node.direction === 'horizontal' ? 'h' : 'v'}`)
    sash.setAttribute('role', 'separator')
    sash.setAttribute('aria-orientation', node.direction === 'horizontal' ? 'vertical' : 'horizontal')

    sash.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      const rect = wrap.getBoundingClientRect()
      const horizontal = node.direction === 'horizontal'
      const total = horizontal ? rect.width : rect.height
      if (total <= 0) return

      e.preventDefault()
      try {
        sash.setPointerCapture(e.pointerId)
      } catch {
        // Ignore if pointer capture is unavailable.
      }
      sash.classList.add('dragging')

      const onMove = (ev: PointerEvent): void => {
        const pos = horizontal ? ev.clientX - rect.left : ev.clientY - rect.top
        const minPx = horizontal ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT
        let lo = MIN_RATIO
        let hi = MAX_RATIO
        if (total >= minPx * 2) {
          lo = Math.max(MIN_RATIO, minPx / total)
          hi = Math.min(MAX_RATIO, 1 - minPx / total)
        }
        const raw = pos / total
        const ratio = Number.isFinite(raw) ? Math.max(lo, Math.min(hi, raw)) : 0.5
        node.ratio = ratio
        childA.el.style.flex = `${ratio} 1 0px`
        childB.el.style.flex = `${1 - ratio} 1 0px`
        cb.onRatioChange(node.id, ratio)
        cb.onResize()
      }

      const onEnd = (ev: PointerEvent): void => {
        sash.classList.remove('dragging')
        if (sash.hasPointerCapture(ev.pointerId)) {
          try {
            sash.releasePointerCapture(ev.pointerId)
          } catch {
            // Ignore release error.
          }
        }
        sash.removeEventListener('pointermove', onMove)
        sash.removeEventListener('pointerup', onEnd)
        sash.removeEventListener('pointercancel', onEnd)
        cb.onResize()
      }

      sash.addEventListener('pointermove', onMove)
      sash.addEventListener('pointerup', onEnd)
      sash.addEventListener('pointercancel', onEnd)
    })

    sash.addEventListener('dblclick', () => {
      node.ratio = 0.5
      childA.el.style.flex = '0.5 1 0px'
      childB.el.style.flex = '0.5 1 0px'
      cb.onRatioChange(node.id, 0.5)
      cb.onResize()
    })

    const hasActive = childA.hasActive || childB.hasActive
    if (hasActive) wrap.classList.add('zoom-path')

    wrap.append(childA.el, sash, childB.el)
    return { el: wrap, hasActive }
  }

  const built = build(root)
  built.el.style.flex = '1 1 0px'
  container.append(built.el)

  if (savedScrolls.size > 0) {
    for (const [vp, top] of savedScrolls) {
      vp.scrollTop = top
    }
    requestAnimationFrame(() => {
      for (const [vp, top] of savedScrolls) {
        if (vp.isConnected && vp.scrollTop === 0 && top > 0) {
          vp.scrollTop = top
        }
      }
    })
  }
}

/** Updates `.zoom-target` / `.zoom-path` classes in place without rebuilding DOM nodes. */
export function syncZoomClasses(container: HTMLElement, activePaneId: string, zoomed: boolean): void {
  container.classList.toggle('zoomed', zoomed)
  for (const el of container.querySelectorAll('.zoom-target, .zoom-path')) {
    el.classList.remove('zoom-target', 'zoom-path')
  }
  const slot = container.querySelector<HTMLElement>(`.term-pane-slot[data-pane-id="${CSS.escape(activePaneId)}"]`)
  if (!slot) return
  slot.classList.add('zoom-target')
  let parent = slot.parentElement
  while (parent && parent !== container) {
    if (parent.classList.contains('term-split')) parent.classList.add('zoom-path')
    parent = parent.parentElement
  }
}
