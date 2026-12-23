// Lightweight, namespace-aware, iterative XML parser & serializer.
// Runs identically in Node 24 (`node --test`) and WebView2 with zero DOM globals.

export interface XmlElement {
  kind: 'element'
  /** Full qualified tag name (e.g. `w:p`, `office:document-content`). */
  name: string
  /** Local name after `:` (e.g. `p`, `document-content`). */
  local: string
  attrs: Record<string, string>
  children: XmlNode[]
}

export interface XmlText {
  kind: 'text'
  text: string
}

export type XmlNode = XmlElement | XmlText

export interface XmlDocument {
  root: XmlElement | null
  children: XmlNode[]
}

export function localName(qname: string): string {
  const idx = qname.indexOf(':')
  return idx >= 0 ? qname.slice(idx + 1) : qname
}

export function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escXmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, ent: string) => {
    if (ent === 'amp') return '&'
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return full
  })
}

function parseAttributes(attrChunk: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const len = attrChunk.length
  let i = 0
  while (i < len) {
    while (i < len && attrChunk.charCodeAt(i) <= 32) i++
    if (i >= len || attrChunk[i] === '/') break

    const nameStart = i
    while (
      i < len &&
      attrChunk.charCodeAt(i) > 32 &&
      attrChunk[i] !== '=' &&
      attrChunk[i] !== '/'
    ) {
      i++
    }
    const name = attrChunk.slice(nameStart, i)
    if (!name) {
      i++
      continue
    }

    while (i < len && attrChunk.charCodeAt(i) <= 32) i++
    if (attrChunk[i] !== '=') {
      attrs[name] = ''
      continue
    }
    i++ // skip '='
    while (i < len && attrChunk.charCodeAt(i) <= 32) i++
    if (i >= len) {
      attrs[name] = ''
      break
    }

    const quote = attrChunk[i]
    if (quote === '"' || quote === "'") {
      i++
      const valStart = i
      while (i < len && attrChunk[i] !== quote) i++
      attrs[name] = decodeXmlEntities(attrChunk.slice(valStart, i))
      if (i < len) i++
    } else {
      const valStart = i
      while (i < len && attrChunk.charCodeAt(i) > 32 && attrChunk[i] !== '/') i++
      attrs[name] = decodeXmlEntities(attrChunk.slice(valStart, i))
    }
  }
  return attrs
}

/** Finds the closing `>` of a tag starting at `start`, respecting quoted attribute strings. */
function findTagEnd(src: string, start: number): number {
  const len = src.length
  let quote = ''
  for (let i = start; i < len; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return len
}

export function parseXml(src: string): XmlDocument {
  const topChildren: XmlNode[] = []
  const stack: XmlElement[] = []
  const len = src.length
  let pos = 0

  // Strip optional UTF-8 BOM
  if (len > 0 && src.charCodeAt(0) === 0xfeff) pos = 1

  const pushNode = (node: XmlNode): void => {
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node)
    } else {
      topChildren.push(node)
    }
  }

  while (pos < len) {
    const lt = src.indexOf('<', pos)
    if (lt < 0) {
      const tail = src.slice(pos)
      if (tail) pushNode({ kind: 'text', text: decodeXmlEntities(tail) })
      break
    }

    if (lt > pos) {
      const rawText = src.slice(pos, lt)
      // Preserve all text inside elements (critical for `<w:t xml:space="preserve"> </w:t>`)
      if (stack.length > 0 || rawText.trim().length > 0) {
        pushNode({ kind: 'text', text: decodeXmlEntities(rawText) })
      }
    }

    // Comment `<!-- ... -->`
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      pos = end >= 0 ? end + 3 : len
      continue
    }

    // CDATA `<![CDATA[ ... ]]>`
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      const cdata = end >= 0 ? src.slice(lt + 9, end) : src.slice(lt + 9)
      pushNode({ kind: 'text', text: cdata })
      pos = end >= 0 ? end + 3 : len
      continue
    }

    // Processing instruction `<? ... ?>`
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2)
      pos = end >= 0 ? end + 2 : len
      continue
    }

    // DOCTYPE or other declaration `<! ... >`
    if (src.startsWith('<!', lt)) {
      let depth = 1
      let i = lt + 2
      while (i < len && depth > 0) {
        if (src[i] === '<') depth++
        else if (src[i] === '>') depth--
        i++
      }
      pos = i
      continue
    }

    const gt = findTagEnd(src, lt + 1)
    const inner = src.slice(lt + 1, gt).trim()
    pos = gt + 1

    if (!inner) continue

    // Closing tag `</tag>`
    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim()
      const closeLocal = localName(closeName)
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name === closeName || stack[s].local === closeLocal) {
          stack.length = s
          break
        }
      }
      continue
    }

    const selfClosing = inner.endsWith('/')
    const body = selfClosing ? inner.slice(0, -1).trim() : inner
    let sp = 0
    while (sp < body.length && body.charCodeAt(sp) > 32) sp++
    const tagName = body.slice(0, sp)
    const attrPart = sp < body.length ? body.slice(sp) : ''
    const el: XmlElement = {
      kind: 'element',
      name: tagName,
      local: localName(tagName),
      attrs: attrPart ? parseAttributes(attrPart) : {},
      children: []
    }

    pushNode(el)
    if (!selfClosing) {
      stack.push(el)
    }
  }

  const root = topChildren.find((n): n is XmlElement => n.kind === 'element') ?? null
  return { root, children: topChildren }
}

export function mkEl(
  name: string,
  attrs: Record<string, string | number | undefined | null> = {},
  children: XmlNode[] = []
): XmlElement {
  const cleanAttrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) cleanAttrs[k] = String(v)
  }
  return {
    kind: 'element',
    name,
    local: localName(name),
    attrs: cleanAttrs,
    children
  }
}

export function mkText(text: string): XmlText {
  return { kind: 'text', text }
}

function serializeNodeInto(node: XmlNode, out: string[]): void {
  if (node.kind === 'text') {
    out.push(escXml(node.text))
    return
  }
  out.push('<', node.name)
  for (const [k, v] of Object.entries(node.attrs)) {
    out.push(' ', k, '="', escXmlAttr(v), '"')
  }
  if (node.children.length === 0) {
    out.push('/>')
    return
  }
  out.push('>')
  for (const child of node.children) {
    serializeNodeInto(child, out)
  }
  out.push('</', node.name, '>')
}

export function serializeXml(
  target: XmlDocument | XmlElement,
  opts: { declaration?: boolean; standalone?: boolean } = {}
): string {
  const out: string[] = []
  if (opts.declaration !== false) {
    out.push(
      opts.standalone
        ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        : '<?xml version="1.0" encoding="UTF-8"?>\n'
    )
  }
  if ('kind' in target) {
    serializeNodeInto(target, out)
  } else {
    for (const c of target.children) serializeNodeInto(c, out)
  }
  return out.join('')
}

// ---------------------------------------------------------------------------
// Query Helpers
// ---------------------------------------------------------------------------

export function attr(el: XmlElement | null | undefined, qnameOrLocal: string): string | undefined {
  if (!el) return undefined
  if (qnameOrLocal in el.attrs) return el.attrs[qnameOrLocal]
  const wantLocal = localName(qnameOrLocal)
  for (const [k, v] of Object.entries(el.attrs)) {
    if (localName(k) === wantLocal) return v
  }
  return undefined
}

export function childByLocal(el: XmlElement | null | undefined, local: string): XmlElement | null {
  if (!el) return null
  for (const c of el.children) {
    if (c.kind === 'element' && c.local === local) return c
  }
  return null
}

export function childrenByLocal(el: XmlElement | null | undefined, local: string): XmlElement[] {
  if (!el) return []
  const res: XmlElement[] = []
  for (const c of el.children) {
    if (c.kind === 'element' && c.local === local) res.push(c)
  }
  return res
}

export function descendantsByLocal(el: XmlElement | null | undefined, local: string): XmlElement[] {
  if (!el) return []
  const res: XmlElement[] = []
  const stack: XmlNode[] = [...el.children].reverse()
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur.kind === 'element') {
      if (cur.local === local) res.push(cur)
      for (let i = cur.children.length - 1; i >= 0; i--) {
        stack.push(cur.children[i])
      }
    }
  }
  return res
}

export function xmlTextContent(el: XmlElement | null | undefined): string {
  if (!el) return ''
  const parts: string[] = []
  const walk = (n: XmlNode): void => {
    if (n.kind === 'text') parts.push(n.text)
    else {
      if (n.local === 'tab') parts.push('\t')
      else if (n.local === 'br' || n.local === 'line-break') parts.push('\n')
      for (const c of n.children) walk(c)
      if (n.local === 'p' || n.local === 'h') parts.push('\n')
    }
  }
  for (const c of el.children) walk(c)
  return parts.join('').replace(/\n+$/, '')
}
