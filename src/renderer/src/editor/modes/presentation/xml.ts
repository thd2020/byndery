// Lightweight, zero-DOM cross-environment XML parser & serializer.
// Runs identically in Vite/Tauri browser webviews and Node 24 (`node --test`).

export interface XmlElement {
  kind: 'element'
  name: string
  localName: string
  attrs: Record<string, string>
  children: XmlNode[]
}

export interface XmlText {
  kind: 'text'
  text: string
}

export type XmlNode = XmlElement | XmlText

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'"
}

export function decodeXmlEntities(raw: string): string {
  if (!raw || !raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, ent: string) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : full
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : full
    }
    return NAMED_ENTITIES[ent] ?? full
  })
}

export function escXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escAttr(raw: string): string {
  return escXml(raw).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function localOf(qname: string): string {
  const colon = qname.indexOf(':')
  return colon >= 0 ? qname.slice(colon + 1) : qname
}

function isWs(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13
}

/**
 * Parses an XML document string into a lightweight AST of `XmlElement` and `XmlText` nodes.
 */
export function parseXml(src: string): XmlElement {
  const root: XmlElement = {
    kind: 'element',
    name: '#document',
    localName: '#document',
    attrs: {},
    children: []
  }

  if (!src) return root
  // Strip UTF-8 BOM if present
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = src.length
  const stack: XmlElement[] = [root]

  const skipWs = (): void => {
    while (i < n && isWs(src.charCodeAt(i))) i++
  }

  const readName = (): string => {
    const start = i
    while (i < n) {
      const c = src.charCodeAt(i)
      if (
        isWs(c) ||
        c === 61 /* = */ ||
        c === 62 /* > */ ||
        c === 47 /* / */ ||
        c === 60 /* < */ ||
        c === 34 /* " */ ||
        c === 39 /* ' */
      ) {
        break
      }
      i++
    }
    return src.slice(start, i)
  }

  while (i < n) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      const tail = src.slice(i)
      if (tail) {
        stack[stack.length - 1].children.push({ kind: 'text', text: decodeXmlEntities(tail) })
      }
      break
    }

    if (lt > i) {
      const chunk = src.slice(i, lt)
      stack[stack.length - 1].children.push({ kind: 'text', text: decodeXmlEntities(chunk) })
    }

    i = lt + 1
    if (i >= n) break

    const next = src.charCodeAt(i)

    // Processing instruction <? ... ?>
    if (next === 63 /* ? */) {
      const end = src.indexOf('?>', i + 1)
      i = end >= 0 ? end + 2 : n
      continue
    }

    // Comment, CDATA, or DOCTYPE <! ... >
    if (next === 33 /* ! */) {
      if (src.startsWith('!--', i)) {
        const end = src.indexOf('-->', i + 3)
        i = end >= 0 ? end + 3 : n
        continue
      }
      if (src.startsWith('![CDATA[', i)) {
        const end = src.indexOf(']]>', i + 8)
        const cdata = end >= 0 ? src.slice(i + 8, end) : src.slice(i + 8)
        stack[stack.length - 1].children.push({ kind: 'text', text: cdata })
        i = end >= 0 ? end + 3 : n
        continue
      }
      // DOCTYPE (handle optional internal subset `[...]`)
      let depth = 1
      i++
      while (i < n && depth > 0) {
        const c = src.charCodeAt(i)
        if (c === 60) depth++
        else if (c === 62) depth--
        i++
      }
      continue
    }

    // Closing tag </name>
    if (next === 47 /* / */) {
      i++
      const closeName = readName()
      const gt = src.indexOf('>', i)
      i = gt >= 0 ? gt + 1 : n
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].name === closeName || stack[s].localName === localOf(closeName)) {
          stack.length = s
          break
        }
      }
      continue
    }

    // Opening tag <name attr="val" ...> or <name ... />
    const tagName = readName()
    if (!tagName) {
      i++
      continue
    }

    const attrs: Record<string, string> = {}
    let selfClosing = false

    while (i < n) {
      skipWs()
      if (i >= n) break
      const c = src.charCodeAt(i)
      if (c === 62 /* > */) {
        i++
        break
      }
      if (c === 47 /* / */) {
        i++
        if (i < n && src.charCodeAt(i) === 62) i++
        selfClosing = true
        break
      }

      const attrName = readName()
      if (!attrName) {
        i++
        continue
      }
      skipWs()
      if (i < n && src.charCodeAt(i) === 61 /* = */) {
        i++
        skipWs()
        if (i < n) {
          const quote = src.charCodeAt(i)
          if (quote === 34 /* " */ || quote === 39 /* ' */) {
            i++
            const qCh = quote === 34 ? '"' : "'"
            const endQ = src.indexOf(qCh, i)
            const rawVal = endQ >= 0 ? src.slice(i, endQ) : src.slice(i)
            attrs[attrName] = decodeXmlEntities(rawVal)
            i = endQ >= 0 ? endQ + 1 : n
          } else {
            const rawVal = readName()
            attrs[attrName] = decodeXmlEntities(rawVal)
          }
        }
      } else {
        attrs[attrName] = ''
      }
    }

    const el: XmlElement = {
      kind: 'element',
      name: tagName,
      localName: localOf(tagName),
      attrs,
      children: []
    }
    stack[stack.length - 1].children.push(el)
    if (!selfClosing) {
      stack.push(el)
    }
  }

  return root
}

export function isElement(node: XmlNode): node is XmlElement {
  return node.kind === 'element'
}

export function attr(el: XmlElement | null | undefined, name: string): string | undefined {
  if (!el) return undefined
  if (name in el.attrs) return el.attrs[name]
  const targetLocal = localOf(name)
  for (const [k, v] of Object.entries(el.attrs)) {
    if (k === name || localOf(k) === targetLocal) return v
  }
  return undefined
}

export function findChild(
  parent: XmlElement | null | undefined,
  nameOrLocal: string
): XmlElement | null {
  if (!parent) return null
  const targetLocal = localOf(nameOrLocal)
  for (const ch of parent.children) {
    if (ch.kind === 'element' && (ch.name === nameOrLocal || ch.localName === targetLocal)) {
      return ch
    }
  }
  return null
}

export function findChildren(
  parent: XmlElement | null | undefined,
  nameOrLocal?: string
): XmlElement[] {
  if (!parent) return []
  if (!nameOrLocal) return parent.children.filter(isElement)
  const targetLocal = localOf(nameOrLocal)
  const out: XmlElement[] = []
  for (const ch of parent.children) {
    if (ch.kind === 'element' && (ch.name === nameOrLocal || ch.localName === targetLocal)) {
      out.push(ch)
    }
  }
  return out
}

export function findDescendants(
  parent: XmlElement | null | undefined,
  nameOrLocal: string
): XmlElement[] {
  if (!parent) return []
  const targetLocal = localOf(nameOrLocal)
  const out: XmlElement[] = []
  const visit = (el: XmlElement): void => {
    for (const ch of el.children) {
      if (ch.kind === 'element') {
        if (ch.name === nameOrLocal || ch.localName === targetLocal) {
          out.push(ch)
        }
        visit(ch)
      }
    }
  }
  visit(parent)
  return out
}

export function textContent(node: XmlNode | null | undefined): string {
  if (!node) return ''
  if (node.kind === 'text') return node.text
  let out = ''
  for (const ch of node.children) {
    out += textContent(ch)
  }
  return out
}

export function serializeXmlElement(el: XmlElement): string {
  if (el.name === '#document') {
    return el.children.map((c) => (c.kind === 'element' ? serializeXmlElement(c) : escXml(c.text))).join('')
  }
  const attrPairs = Object.entries(el.attrs)
    .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
    .join('')
  if (el.children.length === 0) {
    return `<${el.name}${attrPairs}/>`
  }
  const inner = el.children
    .map((c) => (c.kind === 'element' ? serializeXmlElement(c) : escXml(c.text)))
    .join('')
  return `<${el.name}${attrPairs}>${inner}</${el.name}>`
}
