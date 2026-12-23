// Tabbed Right Rail (`Outline | Review (N)`) for byndery's Rich Document Editor.
// - `Outline` tab: Live H1–H6 (+ Title) heading tree with filter input, page numbers,
//   scroll-spy active tracking, and click-to-jump.
// - `Review (N)` tab: Cards for every Comment and Tracked Insertion/Deletion with
//   author, timestamp, target text preview, click-to-jump, inline Accept / Reject,
//   and Comment Reply / Resolve / Delete controls.

import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import type { DocComment, DocOutlineHeading, TrackedChangeSummary } from './model'

export type DocRailTab = 'outline' | 'review'

export interface DocRailCallbacks {
  onJumpToBlock: (blockIndex: number) => void
  onJumpToChange: (id: string, kind: 'insertion' | 'deletion') => void
  onAcceptChange: (id: string, kind: 'insertion' | 'deletion') => void
  onRejectChange: (id: string, kind: 'insertion' | 'deletion') => void
  onAcceptAll: () => void
  onRejectAll: () => void
  onJumpToComment: (commentId: string) => void
  onReplyComment: (commentId: string, replyText: string) => void
  onToggleResolveComment: (commentId: string) => void
  onDeleteComment: (commentId: string) => void
  onNewComment: () => void
  onClose: () => void
  getCommentSnippet: (commentId: string) => string
}

function formatReviewTime(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

export class DocRightRail {
  readonly el: HTMLElement
  private activeTab: DocRailTab = 'outline'
  private outlineTabBtn: HTMLButtonElement
  private reviewTabBtn: HTMLButtonElement
  private reviewBadgeEl: HTMLSpanElement
  private outlinePane: HTMLElement
  private reviewPane: HTMLElement
  private filterInput: HTMLInputElement
  private outlineListEl: HTMLElement
  private reviewActionsEl: HTMLElement
  private reviewListEl: HTMLElement

  private headings: DocOutlineHeading[] = []
  private changes: TrackedChangeSummary[] = []
  private comments: DocComment[] = []
  private filterQuery = ''
  private activeBlockIdx = -1
  private outlineRowMap = new Map<number, HTMLButtonElement>()
  private openReplyId: string | null = null

  constructor(private cb: DocRailCallbacks) {
    this.el = h('aside', 'md-outline doc-rail')
    this.el.setAttribute('aria-label', 'Document Outline and Review')

    // Header with segmented tabs (`Outline | Review (N)`) + close button
    const head = h('div', 'doc-rail-head')
    const tabs = h('div', 'doc-rail-tabs')

    this.outlineTabBtn = h('button', 'doc-rail-tab is-active', 'Outline')
    this.outlineTabBtn.type = 'button'
    this.outlineTabBtn.addEventListener('click', () => this.setTab('outline'))

    this.reviewTabBtn = h('button', 'doc-rail-tab')
    this.reviewTabBtn.type = 'button'
    this.reviewBadgeEl = h('span', 'doc-rail-badge', '0')
    this.reviewTabBtn.append(h('span', '', 'Review'), this.reviewBadgeEl)
    this.reviewTabBtn.addEventListener('click', () => this.setTab('review'))

    tabs.append(this.outlineTabBtn, this.reviewTabBtn)

    const closeBtn = h('button', 'md-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Hide Panel'
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => this.cb.onClose())

    head.append(tabs, closeBtn)

    // 1. Outline Pane
    this.outlinePane = h('div', 'doc-rail-pane')
    const searchWrap = h('div', 'md-outline-search')
    this.filterInput = h('input', 'md-outline-filter')
    this.filterInput.setAttribute('data-own-keys', '1')
    this.filterInput.type = 'search'
    this.filterInput.placeholder = 'Filter headings…'
    this.filterInput.addEventListener('input', () => {
      this.filterQuery = this.filterInput.value.trim().toLowerCase()
      this.renderOutline()
    })
    searchWrap.append(svgIcon('search', 'ic-xs'), this.filterInput)

    this.outlineListEl = h('div', 'md-outline-list')
    this.outlinePane.append(searchWrap, this.outlineListEl)

    // 2. Review Pane
    this.reviewPane = h('div', 'doc-rail-pane')
    this.reviewPane.hidden = true
    this.reviewActionsEl = h('div', 'doc-review-bar')
    this.reviewListEl = h('div', 'doc-review-list')
    this.reviewPane.append(this.reviewActionsEl, this.reviewListEl)

    this.el.append(head, this.outlinePane, this.reviewPane)
  }

  getTab(): DocRailTab {
    return this.activeTab
  }

  setTab(tab: DocRailTab): void {
    this.activeTab = tab
    this.outlineTabBtn.classList.toggle('is-active', tab === 'outline')
    this.reviewTabBtn.classList.toggle('is-active', tab === 'review')
    this.outlinePane.hidden = tab !== 'outline'
    this.reviewPane.hidden = tab !== 'review'
  }

  update(
    headings: DocOutlineHeading[],
    changes: TrackedChangeSummary[],
    comments: DocComment[]
  ): void {
    this.headings = headings
    this.changes = changes
    this.comments = comments

    const activeComments = comments.filter((c) => !c.resolved).length
    const reviewTotal = changes.length + activeComments
    this.reviewBadgeEl.textContent = String(reviewTotal)
    this.reviewBadgeEl.classList.toggle('has-items', reviewTotal > 0)

    this.renderOutline()
    this.renderReview()
  }

  setActiveBlockIndex(blockIdx: number): void {
    let best = -1
    for (const item of this.headings) {
      if (item.blockIndex <= blockIdx) best = item.blockIndex
      else break
    }
    if (best === -1 && this.headings.length > 0) best = this.headings[0].blockIndex
    if (best === this.activeBlockIdx) return

    this.outlineRowMap.get(this.activeBlockIdx)?.classList.remove('is-active')
    this.activeBlockIdx = best
    const cur = this.outlineRowMap.get(best)
    if (cur) {
      cur.classList.add('is-active')
      cur.scrollIntoView({ block: 'nearest' })
    }
  }

  private renderOutline(): void {
    this.outlineListEl.replaceChildren()
    this.outlineRowMap.clear()

    const visible = this.filterQuery
      ? this.headings.filter((hItem) => hItem.text.toLowerCase().includes(this.filterQuery))
      : this.headings

    if (visible.length === 0) {
      this.outlineListEl.append(
        h(
          'div',
          'md-outline-empty',
          this.headings.length === 0 ? 'No headings in document' : 'No matching headings'
        )
      )
      return
    }

    const minLvl = Math.min(...visible.map((v) => v.level))
    for (const item of visible) {
      const btn = h('button', `md-outline-item md-outline-l${item.level}`)
      btn.type = 'button'
      btn.style.setProperty('--indent', String(Math.max(0, item.level - minLvl)))
      if (item.blockIndex === this.activeBlockIdx) btn.classList.add('is-active')
      btn.title = `${item.text} (Page ${item.approxPage})`

      const badge = h('span', 'md-outline-lvl', `H${item.level}`)
      const label = h('span', 'md-outline-text', item.text)
      const pg = h('span', 'doc-outline-page', `p.${item.approxPage}`)
      btn.append(badge, label, pg)
      btn.addEventListener('click', () => this.cb.onJumpToBlock(item.blockIndex))

      this.outlineRowMap.set(item.blockIndex, btn)
      this.outlineListEl.append(btn)
    }
  }

  private renderReview(): void {
    this.reviewActionsEl.replaceChildren()
    this.reviewListEl.replaceChildren()

    const newCommentBtn = h('button', 'doc-review-top-btn')
    newCommentBtn.type = 'button'
    newCommentBtn.append(svgIcon('comment', 'ic-xs'), h('span', '', '+ Comment'))
    newCommentBtn.addEventListener('click', () => this.cb.onNewComment())
    this.reviewActionsEl.append(newCommentBtn)

    if (this.changes.length > 0) {
      const accAll = h('button', 'doc-review-top-btn is-accept')
      accAll.type = 'button'
      accAll.title = 'Accept all tracked changes'
      accAll.append(svgIcon('check', 'ic-xs'), h('span', '', 'Accept All'))
      accAll.addEventListener('click', () => this.cb.onAcceptAll())

      const rejAll = h('button', 'doc-review-top-btn is-reject')
      rejAll.type = 'button'
      rejAll.title = 'Reject all tracked changes'
      rejAll.append(svgIcon('close', 'ic-xs'), h('span', '', 'Reject All'))
      rejAll.addEventListener('click', () => this.cb.onRejectAll())

      this.reviewActionsEl.append(accAll, rejAll)
    }

    if (this.changes.length === 0 && this.comments.length === 0) {
      this.reviewListEl.append(
        h('div', 'md-outline-empty', 'No comments or tracked changes')
      )
      return
    }

    // Tracked Change Cards
    for (const ch of this.changes) {
      const card = h('div', `doc-review-card is-${ch.kind}`)
      const topRow = h('div', 'doc-rc-head')
      const pill = h(
        'span',
        `doc-rc-pill is-${ch.kind}`,
        ch.kind === 'insertion' ? '+ Inserted' : '− Deleted'
      )
      const meta = h('span', 'doc-rc-meta', ch.author)
      topRow.append(pill, meta)

      const timeStr = formatReviewTime(ch.date)
      if (timeStr) topRow.append(h('span', 'doc-rc-time', timeStr))

      const preview = h(
        'div',
        'doc-rc-quote',
        ch.text.length > 120 ? `${ch.text.slice(0, 117)}…` : ch.text
      )

      const actRow = h('div', 'doc-rc-actions')
      const acceptBtn = h('button', 'doc-rc-btn is-accept')
      acceptBtn.type = 'button'
      acceptBtn.append(svgIcon('check', 'ic-xs'), h('span', '', 'Accept'))
      acceptBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onAcceptChange(ch.id, ch.kind)
      })

      const rejectBtn = h('button', 'doc-rc-btn is-reject')
      rejectBtn.type = 'button'
      rejectBtn.append(svgIcon('close', 'ic-xs'), h('span', '', 'Reject'))
      rejectBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onRejectChange(ch.id, ch.kind)
      })

      actRow.append(acceptBtn, rejectBtn)
      card.append(topRow, preview, actRow)
      card.addEventListener('click', () => this.cb.onJumpToChange(ch.id, ch.kind))
      this.reviewListEl.append(card)
    }

    // Comment Cards
    for (const cm of this.comments) {
      const card = h('div', `doc-review-card is-comment${cm.resolved ? ' is-resolved' : ''}`)
      const topRow = h('div', 'doc-rc-head')
      const pill = h('span', 'doc-rc-pill is-comment', cm.resolved ? 'Resolved' : 'Comment')
      const meta = h('span', 'doc-rc-meta', cm.author || 'Reviewer')
      topRow.append(pill, meta)
      const timeStr = formatReviewTime(cm.date)
      if (timeStr) topRow.append(h('span', 'doc-rc-time', timeStr))

      card.append(topRow)

      const targetSnippet = this.cb.getCommentSnippet(cm.id)
      if (targetSnippet) {
        card.append(
          h(
            'div',
            'doc-rc-target',
            `“${targetSnippet.length > 72 ? `${targetSnippet.slice(0, 69)}…` : targetSnippet}”`
          )
        )
      }

      card.append(h('div', 'doc-rc-body', cm.text))

      if (cm.replies && cm.replies.length > 0) {
        const repliesBox = h('div', 'doc-rc-replies')
        for (const r of cm.replies) {
          const rEl = h('div', 'doc-rc-reply')
          rEl.append(h('strong', '', `${r.author}: `), h('span', '', r.text))
          repliesBox.append(rEl)
        }
        card.append(repliesBox)
      }

      if (this.openReplyId === cm.id) {
        const replyForm = h('div', 'doc-rc-reply-form')
        replyForm.setAttribute('data-own-keys', '1')
        const inp = h('input', 'doc-rc-reply-input')
        inp.setAttribute('data-own-keys', '1')
        inp.type = 'text'
        inp.placeholder = 'Write a reply…'
        const sendBtn = h('button', 'doc-rc-btn is-accept', 'Reply')
        sendBtn.type = 'button'

        const submit = (): void => {
          const txt = inp.value.trim()
          this.openReplyId = null
          if (txt) this.cb.onReplyComment(cm.id, txt)
          else this.renderReview()
        }

        sendBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          submit()
        })
        inp.addEventListener('click', (e) => e.stopPropagation())
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            this.openReplyId = null
            this.renderReview()
          }
        })
        replyForm.append(inp, sendBtn)
        card.append(replyForm)
        queueMicrotask(() => inp.focus())
      }

      const actRow = h('div', 'doc-rc-actions')
      const replyBtn = h('button', 'doc-rc-btn', 'Reply')
      replyBtn.type = 'button'
      replyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.openReplyId = this.openReplyId === cm.id ? null : cm.id
        this.renderReview()
      })

      const resolveBtn = h('button', 'doc-rc-btn', cm.resolved ? 'Reopen' : 'Resolve')
      resolveBtn.type = 'button'
      resolveBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onToggleResolveComment(cm.id)
      })

      const delBtn = h('button', 'doc-rc-btn is-reject')
      delBtn.type = 'button'
      delBtn.title = 'Delete comment'
      delBtn.append(svgIcon('trash', 'ic-xs'))
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onDeleteComment(cm.id)
      })

      actRow.append(replyBtn, resolveBtn, delBtn)
      card.append(actRow)
      card.addEventListener('click', () => this.cb.onJumpToComment(cm.id))
      this.reviewListEl.append(card)
    }
  }

  dispose(): void {
    this.el.remove()
  }
}
