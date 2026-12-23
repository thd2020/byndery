// Lightweight immutable snapshot Undo/Redo stack for PDF Studio.
// Shares Uint8Array stamp buffers by reference so 80 undo frames take <0.1ms and negligible memory.

import type {
  AcroFieldValue,
  PdfAnnotation,
  PdfPageDescriptor,
  PdfStudioSnapshot
} from './types.ts'

export function cloneAnnotation(annot: PdfAnnotation): PdfAnnotation {
  switch (annot.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return {
        ...annot,
        rects: annot.rects.map((r) => ({ ...r }))
      }
    case 'freetext':
      return {
        ...annot,
        rect: { ...annot.rect }
      }
    case 'ink':
      return {
        ...annot,
        rect: { ...annot.rect },
        strokes: annot.strokes.map((s) => s.map((pt) => ({ ...pt })))
      }
    case 'stamp':
      return {
        ...annot,
        rect: { ...annot.rect },
        imageBytes: annot.imageBytes
      }
    case 'note':
      return {
        ...annot,
        point: { ...annot.point }
      }
  }
}

export function clonePageDescriptor(p: PdfPageDescriptor): PdfPageDescriptor {
  return { ...p }
}

export function cloneFormValues(
  values: Readonly<Record<string, AcroFieldValue>>
): Record<string, AcroFieldValue> {
  const out: Record<string, AcroFieldValue> = {}
  for (const [k, v] of Object.entries(values)) {
    out[k] = Array.isArray(v) ? [...v] : v
  }
  return out
}

export function cloneSnapshot(snap: PdfStudioSnapshot): PdfStudioSnapshot {
  return {
    pages: snap.pages.map(clonePageDescriptor),
    annotations: snap.annotations.map(cloneAnnotation),
    formValues: cloneFormValues(snap.formValues)
  }
}

function formValueEqual(a: AcroFieldValue | undefined, b: AcroFieldValue | undefined): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i])
  }
  return false
}

export function snapshotsEqual(a: PdfStudioSnapshot, b: PdfStudioSnapshot): boolean {
  if (a.pages.length !== b.pages.length) return false
  if (a.annotations.length !== b.annotations.length) return false

  for (let i = 0; i < a.pages.length; i++) {
    const pa = a.pages[i]
    const pb = b.pages[i]
    if (
      pa.id !== pb.id ||
      pa.source !== pb.source ||
      pa.sourcePageIndex !== pb.sourcePageIndex ||
      pa.mergedSourceId !== pb.mergedSourceId ||
      pa.deltaRotation !== pb.deltaRotation ||
      pa.baseRotation !== pb.baseRotation
    ) {
      return false
    }
  }

  const keysA = Object.keys(a.formValues)
  const keysB = Object.keys(b.formValues)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b.formValues, k)) return false
    if (!formValueEqual(a.formValues[k], b.formValues[k])) return false
  }

  for (let i = 0; i < a.annotations.length; i++) {
    const aa = a.annotations[i]
    const ab = b.annotations[i]
    if (aa.id !== ab.id || aa.kind !== ab.kind || aa.pageId !== ab.pageId) {
      return false
    }
    if ('color' in aa && 'color' in ab && aa.color !== ab.color) {
      return false
    }
    if (JSON.stringify({ ...aa, imageBytes: undefined }) !== JSON.stringify({ ...ab, imageBytes: undefined })) {
      return false
    }
  }

  return true
}

export class PdfHistoryManager {
  private stack: PdfStudioSnapshot[] = []
  private index = 0
  private savedSnap: PdfStudioSnapshot
  private readonly maxHistory: number

  constructor(initial: PdfStudioSnapshot, maxHistory = 80) {
    this.maxHistory = maxHistory
    const first = cloneSnapshot(initial)
    this.stack = [first]
    this.index = 0
    this.savedSnap = cloneSnapshot(first)
  }

  get current(): PdfStudioSnapshot {
    return this.stack[this.index]
  }

  reset(initial: PdfStudioSnapshot): void {
    const first = cloneSnapshot(initial)
    this.stack = [first]
    this.index = 0
    this.savedSnap = cloneSnapshot(first)
  }

  push(next: PdfStudioSnapshot): boolean {
    const cloned = cloneSnapshot(next)
    if (snapshotsEqual(this.current, cloned)) return false
    if (this.index < this.stack.length - 1) {
      this.stack.splice(this.index + 1)
    }
    this.stack.push(cloned)
    if (this.stack.length > this.maxHistory) {
      this.stack.shift()
    }
    this.index = this.stack.length - 1
    return true
  }

  replaceCurrent(next: PdfStudioSnapshot): void {
    this.stack[this.index] = cloneSnapshot(next)
  }

  canUndo(): boolean {
    return this.index > 0
  }

  canRedo(): boolean {
    return this.index < this.stack.length - 1
  }

  undo(): PdfStudioSnapshot | null {
    if (!this.canUndo()) return null
    this.index--
    return cloneSnapshot(this.current)
  }

  redo(): PdfStudioSnapshot | null {
    if (!this.canRedo()) return null
    this.index++
    return cloneSnapshot(this.current)
  }

  markSaved(): void {
    this.savedSnap = cloneSnapshot(this.current)
  }

  isDirty(): boolean {
    return !snapshotsEqual(this.current, this.savedSnap)
  }

  exportState(): {
    stack: PdfStudioSnapshot[]
    index: number
    savedSnap: PdfStudioSnapshot
  } {
    return {
      stack: this.stack.map(cloneSnapshot),
      index: this.index,
      savedSnap: cloneSnapshot(this.savedSnap)
    }
  }

  importState(data: {
    stack: PdfStudioSnapshot[]
    index: number
    savedSnap: PdfStudioSnapshot
  }): void {
    if (!data.stack.length) return
    this.stack = data.stack.map(cloneSnapshot)
    this.index = Math.max(0, Math.min(data.index, this.stack.length - 1))
    this.savedSnap = cloneSnapshot(data.savedSnap)
  }
}
