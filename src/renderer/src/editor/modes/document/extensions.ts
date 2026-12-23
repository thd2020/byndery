// Vanilla TypeScript Tiptap v3 extensions for byndery's Rich Document Editor:
// - Global paragraph/heading/cell attributes (indent, lineSpacing, shading, role, cell bg)
// - Interactive corner-resizable DocImage NodeView
// - CalloutBlock & PageBreakNode
// - Track Changes marks (`trackInsertion`, `trackDeletion`) + real Suggest mode interceptor
// - Margin/Rail Comment range mark (`commentMark`)
// - Live In-Document Search & Replace ProseMirror Decoration plugin

import { Editor, Extension, Mark, Node, mergeAttributes, type AnyExtension } from '@tiptap/core'
import Highlight from '@tiptap/extension-highlight'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import Subscript from '@tiptap/extension-subscript'
import Superscript from '@tiptap/extension-superscript'
import { TableKit } from '@tiptap/extension-table'
import TextAlign from '@tiptap/extension-text-align'
import { TextStyleKit } from '@tiptap/extension-text-style'
import { Placeholder } from '@tiptap/extensions'
import type { Mark as PMMark, Node as PMNode } from '@tiptap/pm/model'
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction
} from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'
import type { DocumentWorkflowMode } from './model.ts'

function formatShortTimestamp(iso: string): string {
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

// ---------------------------------------------------------------------------
// 1. Block & Table Cell Extended Attributes
// ---------------------------------------------------------------------------

export const DocBlockAttributes = Extension.create({
  name: 'docBlockAttributes',

  addGlobalAttributes() {
    return [
      {
        types: ['paragraph', 'heading'],
        attributes: {
          indent: {
            default: 0,
            parseHTML: (el) => parseInt(el.getAttribute('data-indent') ?? '0', 10) || 0,
            renderHTML: (attrs) => {
              const ind = Number(attrs.indent) || 0
              if (ind <= 0) return {}
              return {
                'data-indent': String(ind),
                style: `padding-left: ${ind * 2}em`
              }
            }
          },
          lineSpacing: {
            default: null,
            parseHTML: (el) => el.getAttribute('data-line-spacing') || null,
            renderHTML: (attrs) => {
              if (!attrs.lineSpacing) return {}
              return {
                'data-line-spacing': String(attrs.lineSpacing),
                style: `line-height: ${attrs.lineSpacing}`
              }
            }
          },
          shading: {
            default: null,
            parseHTML: (el) => el.getAttribute('data-shading') || null,
            renderHTML: (attrs) => {
              if (!attrs.shading) return {}
              return {
                'data-shading': String(attrs.shading),
                style: `background-color: ${attrs.shading}; border-radius: 4px; padding: 3px 8px`
              }
            }
          },
          role: {
            default: null,
            parseHTML: (el) => el.getAttribute('data-role') || null,
            renderHTML: (attrs) => {
              if (!attrs.role) return {}
              return {
                'data-role': String(attrs.role),
                class: `doc-role-${attrs.role}`
              }
            }
          }
        }
      },
      {
        types: ['tableCell', 'tableHeader'],
        attributes: {
          backgroundColor: {
            default: null,
            parseHTML: (el) =>
              el.getAttribute('data-bg') || (el as HTMLElement).style.backgroundColor || null,
            renderHTML: (attrs) => {
              if (!attrs.backgroundColor) return {}
              return {
                'data-bg': String(attrs.backgroundColor),
                style: `background-color: ${attrs.backgroundColor}`
              }
            }
          }
        }
      }
    ]
  }
})

// ---------------------------------------------------------------------------
// 2. Interactive Corner-Resizable Image NodeView
// ---------------------------------------------------------------------------

export const DocImage = Image.extend({
  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      allowBase64: true,
      HTMLAttributes: {},
      resize: false
    }
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => {
          const w = el.getAttribute('width') || (el as HTMLElement).style.width
          return w ? parseInt(w, 10) || null : null
        },
        renderHTML: (attrs) => (attrs.width ? { width: attrs.width } : {})
      },
      height: {
        default: null,
        parseHTML: (el) => {
          const h = el.getAttribute('height') || (el as HTMLElement).style.height
          return h ? parseInt(h, 10) || null : null
        },
        renderHTML: (attrs) => (attrs.height ? { height: attrs.height } : {})
      }
    }
  },

  addNodeView() {
    return ({ node, view, getPos, editor }) => {
      let currentNode = node
      const figure = document.createElement('figure')
      figure.className = 'doc-image-figure'
      figure.contentEditable = 'false'

      const frame = document.createElement('div')
      frame.className = 'doc-image-frame'

      const img = document.createElement('img')
      img.className = 'doc-image-el'
      img.draggable = false

      const sizeBadge = document.createElement('span')
      sizeBadge.className = 'doc-image-size-pill'
      sizeBadge.hidden = true

      const applyAttrs = (n: PMNode): void => {
        img.src = String(n.attrs.src ?? '')
        img.alt = String(n.attrs.alt ?? '')
        if (n.attrs.title) img.title = String(n.attrs.title)
        const w = Number(n.attrs.width)
        const h = Number(n.attrs.height)
        img.style.width = w > 0 ? `${w}px` : ''
        img.style.height = h > 0 ? `${h}px` : ''
      }
      applyAttrs(currentNode)

      frame.addEventListener('click', (e) => {
        e.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (typeof pos === 'number') {
          const tr = view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos))
          view.dispatch(tr)
          view.focus()
        }
      })

      for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
        const handle = document.createElement('span')
        handle.className = `doc-img-handle doc-img-handle-${corner}`
        handle.addEventListener('pointerdown', (ev) => {
          if (!editor.isEditable) return
          ev.preventDefault()
          ev.stopPropagation()
          handle.setPointerCapture(ev.pointerId)

          const rect = img.getBoundingClientRect()
          const startW = Math.max(48, rect.width || Number(currentNode.attrs.width) || 320)
          const startH = Math.max(32, rect.height || Number(currentNode.attrs.height) || 200)
          const aspect = startH / startW
          const startX = ev.clientX
          const signX = corner.endsWith('e') ? 1 : -1

          let nextW = Math.round(startW)
          let nextH = Math.round(startH)
          sizeBadge.hidden = false
          sizeBadge.textContent = `${nextW} × ${nextH}`

          const onMove = (me: PointerEvent): void => {
            const dx = (me.clientX - startX) * signX
            nextW = Math.max(64, Math.min(1200, Math.round(startW + dx)))
            nextH = Math.max(36, Math.round(nextW * aspect))
            img.style.width = `${nextW}px`
            img.style.height = `${nextH}px`
            sizeBadge.textContent = `${nextW} × ${nextH}`
          }

          const onUp = (ue: PointerEvent): void => {
            sizeBadge.hidden = true
            if (handle.hasPointerCapture(ue.pointerId)) {
              try {
                handle.releasePointerCapture(ue.pointerId)
              } catch {
                // ignore
              }
            }
            handle.removeEventListener('pointermove', onMove)
            handle.removeEventListener('pointerup', onUp)
            handle.removeEventListener('pointercancel', onUp)

            const pos = typeof getPos === 'function' ? getPos() : undefined
            if (typeof pos === 'number') {
              view.dispatch(
                view.state.tr.setNodeMarkup(pos, undefined, {
                  ...currentNode.attrs,
                  width: nextW,
                  height: nextH
                })
              )
            }
          }

          handle.addEventListener('pointermove', onMove)
          handle.addEventListener('pointerup', onUp)
          handle.addEventListener('pointercancel', onUp)
        })
        frame.append(handle)
      }

      frame.append(img, sizeBadge)
      figure.append(frame)

      return {
        dom: figure,
        update(updatedNode) {
          if (updatedNode.type !== currentNode.type) return false
          currentNode = updatedNode
          applyAttrs(currentNode)
          return true
        },
        selectNode() {
          figure.classList.add('is-selected')
        },
        deselectNode() {
          figure.classList.remove('is-selected')
        },
        stopEvent(event) {
          return (event.target as HTMLElement | null)?.classList.contains('doc-img-handle') ?? false
        },
        ignoreMutation() {
          return true
        }
      }
    }
  }
})

// ---------------------------------------------------------------------------
// 3. Callout Block & Page Break Nodes
// ---------------------------------------------------------------------------

export const CalloutBlock = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      kind: {
        default: 'info',
        parseHTML: (el) => el.getAttribute('data-callout') || 'info',
        renderHTML: (attrs) => ({ 'data-callout': String(attrs.kind || 'info') })
      }
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-callout]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    const kind = String(node.attrs.kind || 'info')
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: `doc-callout doc-callout-${kind}`,
        'data-callout': kind
      }),
      0
    ]
  }
})

export const PageBreakNode = Node.create({
  name: 'pageBreak',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  parseHTML() {
    return [{ tag: 'div[data-page-break]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'doc-page-break',
        'data-page-break': '1',
        contenteditable: 'false'
      }),
      ['span', { class: 'doc-page-break-rule' }],
      ['span', { class: 'doc-page-break-pill' }, 'Page Break'],
      ['span', { class: 'doc-page-break-rule' }]
    ]
  }
})

// ---------------------------------------------------------------------------
// 4. Track Changes Marks (`trackInsertion`, `trackDeletion`) & Comment Mark
// ---------------------------------------------------------------------------

export const TrackInsertionMark = Mark.create({
  name: 'trackInsertion',
  inclusive: false,
  excludes: 'trackDeletion',

  addAttributes() {
    return {
      id: {
        default: 'ins-1',
        parseHTML: (el) => el.getAttribute('data-track-id') || 'ins-1',
        renderHTML: (attrs) => ({ 'data-track-id': String(attrs.id || 'ins-1') })
      },
      author: {
        default: 'Author',
        parseHTML: (el) => el.getAttribute('data-author') || 'Author',
        renderHTML: (attrs) => ({ 'data-author': String(attrs.author || 'Author') })
      },
      date: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-date') || '',
        renderHTML: (attrs) => (attrs.date ? { 'data-date': String(attrs.date) } : {})
      }
    }
  },

  parseHTML() {
    return [{ tag: 'ins[data-track-id]' }, { tag: 'ins.doc-track-ins' }]
  },

  renderHTML({ mark, HTMLAttributes }) {
    const author = String(mark.attrs.author || 'Author')
    const ts = formatShortTimestamp(String(mark.attrs.date || ''))
    const tip = ts ? `Inserted by ${author} · ${ts}` : `Inserted by ${author}`
    return [
      'ins',
      mergeAttributes(HTMLAttributes, {
        class: 'doc-track-ins',
        title: tip
      }),
      0
    ]
  }
})

export const TrackDeletionMark = Mark.create({
  name: 'trackDeletion',
  inclusive: false,
  excludes: 'trackInsertion',

  addAttributes() {
    return {
      id: {
        default: 'del-1',
        parseHTML: (el) => el.getAttribute('data-track-id') || 'del-1',
        renderHTML: (attrs) => ({ 'data-track-id': String(attrs.id || 'del-1') })
      },
      author: {
        default: 'Author',
        parseHTML: (el) => el.getAttribute('data-author') || 'Author',
        renderHTML: (attrs) => ({ 'data-author': String(attrs.author || 'Author') })
      },
      date: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-date') || '',
        renderHTML: (attrs) => (attrs.date ? { 'data-date': String(attrs.date) } : {})
      }
    }
  },

  parseHTML() {
    return [{ tag: 'del[data-track-id]' }, { tag: 'del.doc-track-del' }]
  },

  renderHTML({ mark, HTMLAttributes }) {
    const author = String(mark.attrs.author || 'Author')
    const ts = formatShortTimestamp(String(mark.attrs.date || ''))
    const tip = ts ? `Deleted by ${author} · ${ts}` : `Deleted by ${author}`
    return [
      'del',
      mergeAttributes(HTMLAttributes, {
        class: 'doc-track-del',
        title: tip
      }),
      0
    ]
  }
})

export const CommentMark = Mark.create({
  name: 'commentMark',
  inclusive: false,
  excludes: '',

  addAttributes() {
    return {
      commentId: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-comment-id') || '',
        renderHTML: (attrs) => ({ 'data-comment-id': String(attrs.commentId || '') })
      }
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-comment-id]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'doc-comment-range'
      }),
      0
    ]
  }
})

// ---------------------------------------------------------------------------
// 5. Real `Suggest` Mode Track Changes ProseMirror Interceptor
// ---------------------------------------------------------------------------

let trackIdCounter = 1
function nextTrackId(prefix: 'ins' | 'del'): string {
  return `${prefix}-${Date.now().toString(36)}-${trackIdCounter++}`
}

function findAdjacentTrackMark(
  state: EditorState,
  pos: number,
  markName: 'trackInsertion' | 'trackDeletion',
  author: string
): PMMark | null {
  const docSize = state.doc.content.size
  for (const probe of [pos - 1, pos]) {
    if (probe < 0 || probe >= docSize) continue
    const $p = state.doc.resolve(probe)
    const after = $p.nodeAfter
    if (after && after.isText) {
      const hit = after.marks.find((m) => m.type.name === markName && m.attrs.author === author)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Marks original text in `[from, to]` as `trackDeletion` while truly removing
 * text that was already marked `trackInsertion` by the user. Returns the mapped
 * insertion position right after the marked-deleted range.
 */
function applyTrackedRemovalToRange(
  state: EditorState,
  from: number,
  to: number,
  author: string
): { tr: Transaction; cursorAfter: number; cursorBefore: number } | null {
  if (to <= from) return null
  const insType = state.schema.marks.trackInsertion
  const delType = state.schema.marks.trackDeletion
  if (!insType || !delType) return null

  const adjacentDel = findAdjacentTrackMark(state, from, 'trackDeletion', author) ??
    findAdjacentTrackMark(state, to, 'trackDeletion', author)
  const delMark =
    adjacentDel ??
    delType.create({
      id: nextTrackId('del'),
      author,
      date: new Date().toISOString()
    })

  // Collect slices in [from, to]
  const slices: Array<{ from: number; to: number; isOwnInsertion: boolean }> = []
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return true
    const sFrom = Math.max(from, pos)
    const sTo = Math.min(to, pos + node.nodeSize)
    if (sTo <= sFrom) return false
    const isIns = node.marks.some((m) => m.type === insType)
    slices.push({ from: sFrom, to: sTo, isOwnInsertion: isIns })
    return false
  })

  if (slices.length === 0) return null

  const tr = state.tr
  let totalRemoved = 0
  // Process in reverse order so document positions stay valid
  for (let i = slices.length - 1; i >= 0; i--) {
    const s = slices[i]
    if (s.isOwnInsertion) {
      tr.delete(s.from, s.to)
      totalRemoved += s.to - s.from
    } else {
      tr.addMark(s.from, s.to, delMark)
    }
  }

  return {
    tr,
    cursorBefore: from,
    cursorAfter: Math.max(from, to - totalRemoved)
  }
}

export function createSuggestModeExtension(opts: {
  getWorkflowMode: () => DocumentWorkflowMode
  getAuthor: () => string
  onSlashTrigger?: () => void
}): Extension {
  return Extension.create({
    name: 'docSuggestMode',

    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: new PluginKey('docSuggestMode'),
          props: {
            handleTextInput: (view, from, to, text) => {
              if (opts.getWorkflowMode() !== 'suggest') return false
              const { state } = view
              const insType = state.schema.marks.trackInsertion
              const delType = state.schema.marks.trackDeletion
              if (!insType || !delType) return false

              const author = opts.getAuthor()
              let tr = state.tr
              let insertPos = from

              if (to > from) {
                const rem = applyTrackedRemovalToRange(state, from, to, author)
                if (rem) {
                  tr = rem.tr
                  insertPos = rem.cursorAfter
                }
              }

              const adjIns = findAdjacentTrackMark(state, from, 'trackInsertion', author)
              const insMark =
                adjIns ??
                insType.create({
                  id: nextTrackId('ins'),
                  author,
                  date: new Date().toISOString()
                })

              const baseMarks = (state.storedMarks ?? state.selection.$from.marks()).filter(
                (m) => m.type !== delType && m.type !== insType
              )
              const finalMarks = [...baseMarks, insMark]

              tr.insertText(text, insertPos, insertPos)
              tr.removeMark(insertPos, insertPos + text.length, delType)
              for (const m of finalMarks) {
                tr.addMark(insertPos, insertPos + text.length, m)
              }
              tr.setSelection(TextSelection.create(tr.doc, insertPos + text.length))
              view.dispatch(tr.scrollIntoView())
              return true
            },

            handlePaste: (view, event) => {
              if (opts.getWorkflowMode() !== 'suggest') return false
              const files = event.clipboardData?.files
              if (files && files.length > 0) return false
              const plain = event.clipboardData?.getData('text/plain')
              if (!plain) return false

              const { state } = view
              const insType = state.schema.marks.trackInsertion
              const delType = state.schema.marks.trackDeletion
              if (!insType || !delType) return false

              const author = opts.getAuthor()
              const { from, to } = state.selection
              let tr = state.tr
              let insertPos = from

              if (to > from) {
                const rem = applyTrackedRemovalToRange(state, from, to, author)
                if (rem) {
                  tr = rem.tr
                  insertPos = rem.cursorAfter
                }
              }

              const insMark = insType.create({
                id: nextTrackId('ins'),
                author,
                date: new Date().toISOString()
              })

              tr.insertText(plain, insertPos, insertPos)
              tr.removeMark(insertPos, insertPos + plain.length, delType)
              tr.addMark(insertPos, insertPos + plain.length, insMark)
              tr.setSelection(TextSelection.create(tr.doc, insertPos + plain.length))
              view.dispatch(tr.scrollIntoView())
              return true
            },

            handleKeyDown: (view, event) => {
              if (opts.getWorkflowMode() !== 'suggest') return false
              if (event.altKey || event.ctrlKey || event.metaKey) return false
              if (event.key !== 'Backspace' && event.key !== 'Delete') return false

              const { state } = view
              const delType = state.schema.marks.trackDeletion
              if (!delType) return false

              const sel = state.selection
              const author = opts.getAuthor()

              if (!sel.empty) {
                const rem = applyTrackedRemovalToRange(state, sel.from, sel.to, author)
                if (!rem) return false
                const targetPos = event.key === 'Backspace' ? rem.cursorBefore : rem.cursorAfter
                rem.tr.setSelection(TextSelection.create(rem.tr.doc, targetPos))
                view.dispatch(rem.tr.scrollIntoView())
                return true
              }

              const cursor = sel.from
              if (event.key === 'Backspace') {
                // Walk backward past characters already marked deleted so consecutive Backspaces progress naturally
                let probe = cursor
                while (probe > 1) {
                  const $p = state.doc.resolve(probe)
                  const before = $p.nodeBefore
                  if (!before || !before.isText) break
                  const isAlreadyDel = before.marks.some((m) => m.type === delType)
                  if (!isAlreadyDel) {
                    const txt = before.text ?? ''
                    const lastCode = txt.charCodeAt(txt.length - 1)
                    const step = lastCode >= 0xdc00 && lastCode <= 0xdfff && txt.length >= 2 ? 2 : 1
                    const targetFrom = probe - step
                    const rem = applyTrackedRemovalToRange(state, targetFrom, probe, author)
                    if (rem) {
                      rem.tr.setSelection(TextSelection.create(rem.tr.doc, rem.cursorBefore))
                      view.dispatch(rem.tr.scrollIntoView())
                      return true
                    }
                    break
                  }
                  probe -= before.nodeSize
                }
                if (probe !== cursor && probe >= 1) {
                  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, probe)).scrollIntoView())
                  return true
                }
                return false
              }

              if (event.key === 'Delete') {
                const docEnd = state.doc.content.size
                let probe = cursor
                while (probe < docEnd) {
                  const $p = state.doc.resolve(probe)
                  const after = $p.nodeAfter
                  if (!after || !after.isText) break
                  const isAlreadyDel = after.marks.some((m) => m.type === delType)
                  if (!isAlreadyDel) {
                    const txt = after.text ?? ''
                    const firstCode = txt.charCodeAt(0)
                    const step = firstCode >= 0xd800 && firstCode <= 0xdbff && txt.length >= 2 ? 2 : 1
                    const targetTo = probe + step
                    const rem = applyTrackedRemovalToRange(state, probe, targetTo, author)
                    if (rem) {
                      rem.tr.setSelection(TextSelection.create(rem.tr.doc, rem.cursorAfter))
                      view.dispatch(rem.tr.scrollIntoView())
                      return true
                    }
                    break
                  }
                  probe += after.nodeSize
                }
                if (probe !== cursor && probe <= docEnd) {
                  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, probe)).scrollIntoView())
                  return true
                }
                return false
              }

              return false
            }
          }
        })
      ]
    }
  })
}

// ---------------------------------------------------------------------------
// 6. Track Changes & Comment Action Commands
// ---------------------------------------------------------------------------

interface MarkedSpan {
  from: number
  to: number
  mark: PMMark
}

function findSpansWithMark(
  state: EditorState,
  predicate: (m: PMMark) => boolean
): MarkedSpan[] {
  const spans: MarkedSpan[] = []
  state.doc.descendants((node, pos) => {
    if (!node.isText) return true
    for (const m of node.marks) {
      if (predicate(m)) {
        spans.push({ from: pos, to: pos + node.nodeSize, mark: m })
      }
    }
    return false
  })
  return spans
}

export function acceptTrackedChangeById(
  editor: Editor,
  changeId: string,
  kind: 'insertion' | 'deletion'
): boolean {
  const { state } = editor
  const targetMarkName = kind === 'insertion' ? 'trackInsertion' : 'trackDeletion'
  const spans = findSpansWithMark(
    state,
    (m) => m.type.name === targetMarkName && String(m.attrs.id) === changeId
  )
  if (spans.length === 0) return false

  const tr = state.tr
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]
    if (kind === 'insertion') {
      tr.removeMark(s.from, s.to, s.mark)
    } else {
      tr.delete(s.from, s.to)
    }
  }
  editor.view.dispatch(tr)
  return true
}

export function rejectTrackedChangeById(
  editor: Editor,
  changeId: string,
  kind: 'insertion' | 'deletion'
): boolean {
  const { state } = editor
  const targetMarkName = kind === 'insertion' ? 'trackInsertion' : 'trackDeletion'
  const spans = findSpansWithMark(
    state,
    (m) => m.type.name === targetMarkName && String(m.attrs.id) === changeId
  )
  if (spans.length === 0) return false

  const tr = state.tr
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]
    if (kind === 'insertion') {
      tr.delete(s.from, s.to)
    } else {
      tr.removeMark(s.from, s.to, s.mark)
    }
  }
  editor.view.dispatch(tr)
  return true
}

export function acceptAllTrackedChanges(editor: Editor): number {
  const { state } = editor
  const spans = findSpansWithMark(
    state,
    (m) => m.type.name === 'trackInsertion' || m.type.name === 'trackDeletion'
  )
  if (spans.length === 0) return 0

  const ids = new Set(spans.map((s) => `${s.mark.type.name}:${s.mark.attrs.id}`))
  const tr = state.tr
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]
    if (s.mark.type.name === 'trackInsertion') {
      tr.removeMark(s.from, s.to, s.mark)
    } else {
      tr.delete(s.from, s.to)
    }
  }
  editor.view.dispatch(tr)
  return ids.size
}

export function rejectAllTrackedChanges(editor: Editor): number {
  const { state } = editor
  const spans = findSpansWithMark(
    state,
    (m) => m.type.name === 'trackInsertion' || m.type.name === 'trackDeletion'
  )
  if (spans.length === 0) return 0

  const ids = new Set(spans.map((s) => `${s.mark.type.name}:${s.mark.attrs.id}`))
  const tr = state.tr
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]
    if (s.mark.type.name === 'trackInsertion') {
      tr.delete(s.from, s.to)
    } else {
      tr.removeMark(s.from, s.to, s.mark)
    }
  }
  editor.view.dispatch(tr)
  return ids.size
}

export function addCommentMarkToSelection(editor: Editor, commentId: string): boolean {
  const { state } = editor
  const cmType = state.schema.marks.commentMark
  if (!cmType) return false
  let { from, to } = state.selection
  if (from === to) {
    // Expand empty cursor to surrounding word or paragraph so the comment anchors visibly
    const $pos = state.selection.$from
    const parent = $pos.parent
    if (parent.isTextblock && parent.content.size > 0) {
      from = $pos.start()
      to = $pos.end()
    } else {
      return false
    }
  }
  const tr = state.tr.addMark(from, to, cmType.create({ commentId }))
  editor.view.dispatch(tr)
  return true
}

export function removeCommentMarkById(editor: Editor, commentId: string): void {
  const { state } = editor
  const spans = findSpansWithMark(
    state,
    (m) => m.type.name === 'commentMark' && String(m.attrs.commentId) === commentId
  )
  if (spans.length === 0) return
  const tr = state.tr
  for (const s of spans) {
    tr.removeMark(s.from, s.to, s.mark)
  }
  editor.view.dispatch(tr)
}

export function getCommentedSnippet(editor: Editor, commentId: string): string {
  const spans = findSpansWithMark(
    editor.state,
    (m) => m.type.name === 'commentMark' && String(m.attrs.commentId) === commentId
  )
  if (spans.length === 0) return ''
  return spans
    .map((s) => editor.state.doc.textBetween(s.from, s.to, ' '))
    .join('')
    .trim()
}

export function scrollToTrackedChange(
  editor: Editor,
  changeId: string,
  kind: 'insertion' | 'deletion'
): boolean {
  const targetMarkName = kind === 'insertion' ? 'trackInsertion' : 'trackDeletion'
  const spans = findSpansWithMark(
    editor.state,
    (m) => m.type.name === targetMarkName && String(m.attrs.id) === changeId
  )
  if (spans.length === 0) return false
  const first = spans[0]
  const tr = editor.state.tr.setSelection(TextSelection.create(editor.state.doc, first.from)).scrollIntoView()
  editor.view.dispatch(tr)
  editor.view.focus()
  return true
}

export function scrollToCommentRange(editor: Editor, commentId: string): boolean {
  const spans = findSpansWithMark(
    editor.state,
    (m) => m.type.name === 'commentMark' && String(m.attrs.commentId) === commentId
  )
  if (spans.length === 0) return false
  const first = spans[0]
  const tr = editor.state.tr.setSelection(TextSelection.create(editor.state.doc, first.from)).scrollIntoView()
  editor.view.dispatch(tr)
  editor.view.focus()
  return true
}

// ---------------------------------------------------------------------------
// 7. In-Document Search & Replace ProseMirror Plugin
// ---------------------------------------------------------------------------

export interface DocSearchState {
  query: string
  activeIndex: number
  matches: Array<{ from: number; to: number }>
}

export const docSearchPluginKey = new PluginKey<DocSearchState>('docSearch')

function computeSearchMatches(doc: PMNode, query: string): Array<{ from: number; to: number }> {
  if (!query) return []
  const needle = query.toLowerCase()
  const matches: Array<{ from: number; to: number }> = []

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    // Build flat text + position map across inline children of this textblock
    let blockText = ''
    const charPositions: number[] = []
    node.forEach((child, offset) => {
      const absStart = pos + 1 + offset
      if (child.isText && child.text) {
        for (let i = 0; i < child.text.length; i++) {
          blockText += child.text[i]
          charPositions.push(absStart + i)
        }
      } else if (child.type.name === 'hardBreak') {
        blockText += '\n'
        charPositions.push(absStart)
      }
    })

    const lower = blockText.toLowerCase()
    let idx = 0
    while (idx <= lower.length - needle.length) {
      const hit = lower.indexOf(needle, idx)
      if (hit < 0) break
      const fromPos = charPositions[hit]
      const toPos = charPositions[hit + needle.length - 1] + 1
      matches.push({ from: fromPos, to: toPos })
      idx = hit + Math.max(1, needle.length)
    }
    return false
  })

  return matches
}

export const DocSearchHighlight = Extension.create({
  name: 'docSearchHighlight',

  addProseMirrorPlugins() {
    return [
      new Plugin<DocSearchState>({
        key: docSearchPluginKey,
        state: {
          init: () => ({ query: '', activeIndex: 0, matches: [] }),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(docSearchPluginKey) as
              | { query?: string; activeIndex?: number }
              | undefined
            if (meta) {
              const query = meta.query !== undefined ? meta.query : prev.query
              const matches =
                meta.query !== undefined || tr.docChanged
                  ? computeSearchMatches(newState.doc, query)
                  : prev.matches
              let activeIndex = meta.activeIndex !== undefined ? meta.activeIndex : prev.activeIndex
              if (matches.length === 0) activeIndex = 0
              else activeIndex = ((activeIndex % matches.length) + matches.length) % matches.length
              return { query, activeIndex, matches }
            }
            if (tr.docChanged && prev.query) {
              const matches = computeSearchMatches(newState.doc, prev.query)
              const activeIndex =
                matches.length === 0 ? 0 : Math.min(prev.activeIndex, matches.length - 1)
              return { query: prev.query, activeIndex, matches }
            }
            return prev
          }
        },
        props: {
          decorations(state) {
            const st = docSearchPluginKey.getState(state)
            if (!st || !st.query || st.matches.length === 0) return DecorationSet.empty
            const decos = st.matches.map((m, idx) =>
              Decoration.inline(m.from, m.to, {
                class:
                  idx === st.activeIndex
                    ? 'doc-search-match is-current'
                    : 'doc-search-match'
              })
            )
            return DecorationSet.create(state.doc, decos)
          }
        }
      })
    ]
  }
})

export function updateDocSearch(
  editor: Editor,
  query: string,
  activeIndex = 0,
  scroll = true
): DocSearchState {
  const tr = editor.state.tr.setMeta(docSearchPluginKey, { query, activeIndex })
  editor.view.dispatch(tr)
  const st = docSearchPluginKey.getState(editor.state) ?? { query: '', activeIndex: 0, matches: [] }
  if (scroll && st.matches.length > 0) {
    const cur = st.matches[st.activeIndex]
    if (cur) {
      editor.view.dispatch(
        editor.state.tr
          .setSelection(TextSelection.create(editor.state.doc, cur.from, cur.to))
          .scrollIntoView()
      )
      // Ensure smooth viewport scrolling even in Read mode (contenteditable="false")
      const activeEl = editor.view.dom.querySelector<HTMLElement>('.doc-search-match.is-current')
      activeEl?.scrollIntoView({ block: 'center' })
    }
  }
  return st
}

// ---------------------------------------------------------------------------
// 8. Complete Tiptap Extensions Bundle Factory
// ---------------------------------------------------------------------------

export function buildDocumentExtensions(opts: {
  getWorkflowMode: () => DocumentWorkflowMode
  getAuthor: () => string
}): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: {
        openOnClick: false,
        autolink: true
      },
      underline: {}
    }),
    DocBlockAttributes,
    TextStyleKit,
    Highlight.configure({ multicolor: true }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Subscript,
    Superscript,
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({
      table: {
        resizable: true,
        allowTableNodeSelection: true
      }
    }),
    Placeholder.configure({
      placeholder: ({ node }) => {
        if (node.type.name === 'heading') return `Heading ${node.attrs.level}`
        return 'Write or type / for blocks…'
      }
    }),
    DocImage,
    CalloutBlock,
    PageBreakNode,
    TrackInsertionMark,
    TrackDeletionMark,
    CommentMark,
    createSuggestModeExtension(opts),
    DocSearchHighlight
  ]
}
