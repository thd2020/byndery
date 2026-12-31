// Extended Zero-Subprocess Structural & Custom Format Linters:
//   - Full streaming W3C XML 1.0 + custom XML validator (handles minified vendor/driver
//     XMLs like `<FWPropertyManager><Item id="..."/>`, namespaces, entities, attributes,
//     sibling identity duplicates, illegal control chars, and 1-click Quick Fixes)
//   - Template markup (Vue, Svelte, Astro, Handlebars, Jinja, Liquid)
//   - Universal brace/string/comment validator across 35+ C-family, shader, infra & schema languages
//   - Specialized validators: C/C++/C#/Shader `#if`/`#endif`, Protobuf, HCL/Terraform,
//     Nginx, CMake, Ruby/Lua/Elixir/Julia/Crystal `end`-blocks, Lisp/Clojure/Scheme,
//     LaTeX `\begin`/`\end`, BibTeX, Diff/Patch hunk counts, and XML content sniffing.

import type { Action, Diagnostic } from '@codemirror/lint'
import type { EditorState } from '@codemirror/state'
import { basename } from '../../../shared/paths.ts'

const MAX_EXT_DIAGS = 100

function clamp(state: EditorState, from: number, to: number): { from: number; to: number } {
  const len = state.doc.length
  const s = Math.max(0, Math.min(from, len))
  let e = Math.max(s, Math.min(to, len))
  if (e === s && len > 0) {
    if (s < len) e = s + 1
    else return { from: Math.max(0, s - 1), to: s }
  }
  return { from: s, to: e }
}

function diag(
  state: EditorState,
  from: number,
  to: number,
  severity: Diagnostic['severity'],
  message: string,
  source: string,
  actions?: readonly Action[],
  markClass?: string
): Diagnostic {
  const r = clamp(state, from, to)
  return {
    from: r.from,
    to: r.to,
    severity,
    message,
    source,
    ...(actions && actions.length > 0 ? { actions } : {}),
    ...(markClass ? { markClass } : {})
  }
}

// ── 1. Full Streaming Custom XML & W3C XML 1.0 Validator ─────────────────────

const XML_EXT_RE =
  /\.(xml|svg|plist|csproj|fsproj|vbproj|vcxproj|vcproj|wixproj|shproj|sqlproj|props|targets|filters|xaml|axaml|fxml|xsd|xsl|xslt|rss|atom|wsf|ps1xml|cdxml|psc1|manifest|appxmanifest|resx|nuspec|wxs|wxi|pom|jrxml|ui|qrc|wsdl|wadl|rdf|opml|dae|dtd|xib|storyboard|entitlements|tmlanguage|iml|xhtml|kml|gpx)$/i

export function isXmlLikePath(path: string, langId: string): boolean {
  if (langId === 'xml' || langId === 'wsf' || langId === 'svg') return true
  return XML_EXT_RE.test(basename(path))
}

/**
 * Sniffs custom XML files even when saved under unusual or vendor extensions
 * (such as `.config`, `.user`, `.wlk`, `.dat`, or extensionless XML files).
 */
export function looksLikeXmlContent(text: string): boolean {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 512)
  if (!head) return false
  if (/^<\?xml(?:[\s?]|$)/.test(head)) return true
  if (/^<!DOCTYPE\s+html\b/i.test(head) || /^<html[\s>]/i.test(head)) return false
  const rootM = /^<([A-Za-z_][A-Za-z0-9_.:-]*)(?=[\s/>])/.exec(head)
  if (!rootM) return false
  const rootName = rootM[1]
  // Require either a closing tag `</RootName>` or self-closing root `<RootName .../>`
  if (text.includes(`</${rootName}`)) return true
  const closeAngle = head.indexOf('>')
  return closeAngle > 1 && head[closeAngle - 1] === '/'
}

const XML_NAME_RE =
  /^[A-Za-z_\u00C0-\u02FF\u0370-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD][A-Za-z0-9._:\-\u00B7\u00C0-\u02FF\u0370-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]*$/

const XML_ENTITY_AT_RE =
  /^&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+|[A-Za-z_][A-Za-z0-9._-]*);/

const XML_IDENTITY_ATTRS = new Set(['id', 'xml:id', 'key', 'name'])

interface XmlNsDecl {
  prefix: string
  from: number
  to: number
  removeFrom: number
  removeTo: number
  used: boolean
}

interface XmlOpenFrame {
  tag: string
  from: number
  to: number
  nsDecls: Map<string, XmlNsDecl>
  childIdentities: Map<string, { line: number; from: number }>
}

function scanXmlEntities(
  state: EditorState,
  text: string,
  segFrom: number,
  segTo: number,
  inAttr: boolean,
  out: Diagnostic[]
): void {
  let pos = segFrom
  while (pos < segTo && out.length < MAX_EXT_DIAGS) {
    const ch = text[pos]
    if (ch === '&') {
      const rest = text.slice(pos, Math.min(segTo, pos + 48))
      if (!XML_ENTITY_AT_RE.test(rest)) {
        out.push(
          diag(
            state,
            pos,
            pos + 1,
            'error',
            inAttr
              ? "Unescaped '&' inside XML attribute value; use '&amp;'"
              : "Unescaped '&' in XML text; use '&amp;'",
            'xml',
            [
              {
                name: "Escape as '&amp;'",
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: '&amp;' } })
                }
              }
            ]
          )
        )
      }
    } else if (inAttr && ch === '<') {
      out.push(
        diag(
          state,
          pos,
          pos + 1,
          'error',
          "Unescaped '<' is not allowed inside XML attribute values; use '&lt;'",
          'xml',
          [
            {
              name: "Escape as '&lt;'",
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: '&lt;' } })
              }
            }
          ]
        )
      )
    }
    pos++
  }
}

function lineColToOffset(state: EditorState, line: number, col: number): number {
  const doc = state.doc
  const clampedLine = Math.max(1, Math.min(line, doc.lines))
  const lineObj = doc.line(clampedLine)
  return Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
}

/**
 * Full streaming XML 1.0 + custom XML structural validator.
 * Works identically in browser and Node.js, reports multiple issues with exact ranges
 * and 1-click Quick Fixes, and cross-checks with `DOMParser` when available.
 */
export function lintXmlDocument(state: EditorState, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  if (!text.trim()) return

  const startErrors = out.length

  // 1. Illegal XML 1.0 control characters (everything < 0x20 except \t, \n, \r)
  for (let k = 0; k < len && out.length < MAX_EXT_DIAGS; k++) {
    const code = text.charCodeAt(k)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      const hex = code.toString(16).toUpperCase().padStart(2, '0')
      out.push(
        diag(
          state,
          k,
          k + 1,
          'error',
          `Illegal XML 1.0 control character 0x${hex}`,
          'xml',
          [
            {
              name: 'Remove illegal control character',
              apply(view, from, to) {
                view.dispatch({ changes: { from, to, insert: '' } })
              }
            }
          ]
        )
      )
    }
  }

  const stack: XmlOpenFrame[] = []
  const rootChildIdentities = new Map<string, { line: number; from: number }>()
  const seenXmlIds = new Map<string, { line: number; from: number }>()
  let rootClosed = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0

  const markPrefixUsed = (prefix: string): boolean => {
    if (!prefix || prefix === 'xml' || prefix === 'xmlns') return true
    for (let k = stack.length - 1; k >= 0; k--) {
      const decl = stack[k].nsDecls.get(prefix)
      if (decl) {
        decl.used = true
        return true
      }
    }
    return false
  }

  const flushUnusedNamespaces = (frame: XmlOpenFrame): void => {
    for (const decl of frame.nsDecls.values()) {
      if (!decl.used && out.length < MAX_EXT_DIAGS) {
        out.push(
          diag(
            state,
            decl.from,
            decl.to,
            'hint',
            `Unused XML namespace declaration 'xmlns:${decl.prefix}'`,
            'xml',
            [
              {
                name: `Remove unused 'xmlns:${decl.prefix}'`,
                apply(view) {
                  view.dispatch({
                    changes: { from: decl.removeFrom, to: decl.removeTo, insert: '' }
                  })
                }
              }
            ],
            'cm-lint-unnecessary'
          )
        )
      }
    }
  }

  while (i < len && out.length < MAX_EXT_DIAGS) {
    const lt = text.indexOf('<', i)
    const textEnd = lt === -1 ? len : lt

    // Validate text segment before `<`
    if (textEnd > i) {
      const seg = text.slice(i, textEnd)
      const cdataClose = seg.indexOf(']]>')
      if (cdataClose !== -1) {
        out.push(
          diag(
            state,
            i + cdataClose,
            i + cdataClose + 3,
            'error',
            "Sequence ']]>' is not allowed in XML text content outside CDATA",
            'xml'
          )
        )
      }
      if (stack.length === 0) {
        const trimmedSeg = seg.trim()
        if (trimmedSeg) {
          const lead = seg.length - seg.trimStart().length
          out.push(
            diag(
              state,
              i + lead,
              i + lead + Math.min(trimmedSeg.length, 40),
              'error',
              'Unexpected text content outside the root XML element',
              'xml'
            )
          )
        }
      } else {
        scanXmlEntities(state, text, i, textEnd, false, out)
      }
    }

    if (lt === -1) break
    i = lt

    // Comment `<!-- ... -->`
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      if (end === -1) {
        out.push(diag(state, i, Math.min(i + 4, len), 'error', 'Unclosed XML comment "<!--"', 'xml'))
        break
      }
      const body = text.slice(i + 4, end)
      const badDash = body.indexOf('--')
      if (badDash !== -1) {
        out.push(
          diag(
            state,
            i + 4 + badDash,
            i + 4 + badDash + 2,
            'error',
            "XML comments cannot contain '--' inside the comment body",
            'xml'
          )
        )
      } else if (body.endsWith('-')) {
        out.push(
          diag(
            state,
            end - 1,
            end + 3,
            'error',
            "XML comment cannot end with '--->'",
            'xml'
          )
        )
      }
      i = end + 3
      continue
    }

    // CDATA `<![CDATA[ ... ]]>`
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9)
      if (end === -1) {
        out.push(diag(state, i, Math.min(i + 9, len), 'error', 'Unclosed CDATA section "<![CDATA["', 'xml'))
        break
      }
      if (stack.length === 0) {
        out.push(diag(state, i, end + 3, 'error', 'CDATA section is not allowed outside the root element', 'xml'))
      }
      i = end + 3
      continue
    }

    // Processing instruction `<?target ...?>` & XML declaration `<?xml ...?>`
    if (text[i + 1] === '?') {
      const end = text.indexOf('?>', i + 2)
      if (end === -1) {
        out.push(diag(state, i, Math.min(i + 5, len), 'error', 'Unclosed XML processing instruction "<?"', 'xml'))
        break
      }
      const piBody = text.slice(i + 2, end)
      const targetM = /^([A-Za-z_][A-Za-z0-9._:-]*)/.exec(piBody)
      const target = targetM?.[1] ?? ''
      if (target.toLowerCase() === 'xml') {
        const bomOffset = text.charCodeAt(0) === 0xfeff ? 1 : 0
        if (i !== bomOffset) {
          out.push(
            diag(
              state,
              i,
              end + 2,
              'error',
              "XML declaration '<?xml ...?>' must appear at the very start of the document",
              'xml'
            )
          )
        }
        if (target !== 'xml') {
          out.push(
            diag(state, i + 2, i + 2 + target.length, 'error', `XML declaration target must be lowercase 'xml', not '${target}'`, 'xml')
          )
        }
        if (!/\bversion\s*=\s*(["'])1\.[01]\1/.test(piBody)) {
          out.push(
            diag(state, i, end + 2, 'warning', "XML declaration is missing a valid version attribute (e.g. version=\"1.0\")", 'xml')
          )
        }
      }
      i = end + 2
      continue
    }

    // DOCTYPE / entity declaration `<!DOCTYPE ... [ ... ]>` or `<!...>`
    if (text[i + 1] === '!') {
      let j = i + 2
      let bracketDepth = 0
      let q: '"' | "'" | null = null
      while (j < len) {
        const c = text[j]
        if (q) {
          if (c === q) q = null
        } else if (c === '"' || c === "'") {
          q = c
        } else if (c === '[') {
          bracketDepth++
        } else if (c === ']' && bracketDepth > 0) {
          bracketDepth--
        } else if (c === '>' && bracketDepth === 0) {
          break
        }
        j++
      }
      if (j >= len) {
        out.push(diag(state, i, Math.min(i + 10, len), 'error', 'Unclosed XML declaration "<!"', 'xml'))
        break
      }
      i = j + 1
      continue
    }

    // Closing tag `</TagName>`
    if (text[i + 1] === '/') {
      const closeStart = i
      let j = i + 2
      while (j < len && text[j] !== '>' && text[j] !== '<') j++
      if (j >= len || text[j] === '<') {
        out.push(
          diag(
            state,
            closeStart,
            Math.min(j, closeStart + 24),
            'error',
            'Unclosed closing tag (missing ">")',
            'xml'
          )
        )
        i = j
        continue
      }
      const rawInside = text.slice(closeStart + 2, j).trim()
      const closeEnd = j + 1
      i = closeEnd

      if (!rawInside || !XML_NAME_RE.test(rawInside)) {
        out.push(
          diag(state, closeStart, closeEnd, 'error', `Invalid XML closing tag '</${rawInside}>'`, 'xml')
        )
        continue
      }

      if (stack.length === 0) {
        out.push(
          diag(
            state,
            closeStart,
            closeEnd,
            'error',
            `Unexpected closing tag '</${rawInside}>' with no matching opening tag`,
            'xml',
            [
              {
                name: 'Remove unexpected closing tag',
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: '' } })
                }
              }
            ]
          )
        )
        continue
      }

      const top = stack[stack.length - 1]
      if (top.tag === rawInside) {
        stack.pop()
        flushUnusedNamespaces(top)
        if (stack.length === 0) rootClosed = true
        continue
      }

      if (top.tag.toLowerCase() === rawInside.toLowerCase()) {
        const expected = top.tag
        out.push(
          diag(
            state,
            closeStart,
            closeEnd,
            'error',
            `XML tag case mismatch: '</${rawInside}>' does not match '<${expected}>'`,
            'xml',
            [
              {
                name: `Change to '</${expected}>'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: `</${expected}>` } })
                }
              }
            ]
          )
        )
        stack.pop()
        flushUnusedNamespaces(top)
        if (stack.length === 0) rootClosed = true
        continue
      }

      // Look upward in stack for a matching ancestor so one unclosed inner tag doesn't cascade
      let ancestorIdx = -1
      for (let k = stack.length - 2; k >= 0; k--) {
        if (stack[k].tag === rawInside) {
          ancestorIdx = k
          break
        }
      }

      if (ancestorIdx !== -1) {
        for (let k = stack.length - 1; k > ancestorIdx; k--) {
          const unclosed = stack[k]
          out.push(
            diag(
              state,
              unclosed.from,
              unclosed.to,
              'error',
              `Unclosed XML tag '<${unclosed.tag}>' before '</${rawInside}>'`,
              'xml'
            )
          )
        }
        const matched = stack[ancestorIdx]
        stack.length = ancestorIdx
        flushUnusedNamespaces(matched)
        if (stack.length === 0) rootClosed = true
      } else {
        const expected = top.tag
        out.push(
          diag(
            state,
            closeStart,
            closeEnd,
            'error',
            `Mismatched closing tag '</${rawInside}>'; expected '</${expected}>'`,
            'xml',
            [
              {
                name: `Change to '</${expected}>'`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: `</${expected}>` } })
                }
              }
            ]
          )
        )
      }
      continue
    }

    // Opening or self-closing tag `<TagName ...>`
    const tagStart = i
    let j = i + 1
    const nameStart = j
    while (j < len && !/[\s/>=<"']/.test(text[j])) j++
    const tagName = text.slice(nameStart, j)

    if (!tagName || !XML_NAME_RE.test(tagName) || (tagName.indexOf(':') !== tagName.lastIndexOf(':'))) {
      out.push(
        diag(
          state,
          tagStart,
          Math.min(Math.max(j, tagStart + 2), len),
          'error',
          tagName ? `Invalid XML element name '${tagName}'` : "Unescaped '<' or missing XML tag name",
          'xml'
        )
      )
      i = Math.max(j, tagStart + 1)
      continue
    }

    if (stack.length === 0 && rootClosed) {
      out.push(
        diag(
          state,
          tagStart,
          j,
          'error',
          `XML document must have a single root element; unexpected '<${tagName}>'`,
          'xml'
        )
      )
    }

    const seenAttrs = new Set<string>()
    const nsDecls = new Map<string, XmlNsDecl>()
    const pendingPrefixedAttrs: Array<{ prefix: string; from: number; to: number }> = []
    const qnameValuePrefixes: string[] = []
    const identityAttrs: Array<{ attrName: string; value: string; from: number; to: number }> = []
    let selfClosing = false
    let closedProperly = false

    // Parse attributes up to `>` or `/>`
    while (j < len && out.length < MAX_EXT_DIAGS) {
      const wsStart = j
      while (j < len && /\s/.test(text[j])) j++
      if (j >= len) break

      if (text[j] === '>') {
        j++
        closedProperly = true
        break
      }
      if (text[j] === '/' && text[j + 1] === '>') {
        selfClosing = true
        j += 2
        closedProperly = true
        break
      }
      if (text[j] === '<') {
        // Missing `>` before the next tag
        break
      }

      // Attribute name
      const attrNameStart = j
      while (j < len && !/[\s=/>"'<]/.test(text[j])) j++
      const attrName = text.slice(attrNameStart, j)
      if (!attrName || !XML_NAME_RE.test(attrName)) {
        out.push(
          diag(
            state,
            attrNameStart,
            Math.max(j, attrNameStart + 1),
            'error',
            `Invalid XML attribute name '${attrName || text[attrNameStart]}' on <${tagName}>`,
            'xml'
          )
        )
        if (j === attrNameStart) j++
        continue
      }

      let afterName = j
      while (afterName < len && /\s/.test(text[afterName])) afterName++

      let attrEnd = j
      let attrVal = ''
      let attrValFrom = j
      let attrValTo = j

      if (text[afterName] !== '=') {
        out.push(
          diag(
            state,
            attrNameStart,
            j,
            'error',
            `XML attribute '${attrName}' on <${tagName}> must have a quoted value`,
            'xml',
            [
              {
                name: `Set ${attrName}="${attrName}"`,
                apply(view, from, to) {
                  view.dispatch({ changes: { from, to, insert: `${attrName}="${attrName}"` } })
                }
              }
            ]
          )
        )
        j = afterName
      } else {
        let vPos = afterName + 1
        while (vPos < len && /\s/.test(text[vPos])) vPos++
        const q = text[vPos]
        if (q === '"' || q === "'") {
          const valStart = vPos + 1
          const closeQ = text.indexOf(q, valStart)
          if (closeQ === -1) {
            out.push(
              diag(
                state,
                vPos,
                Math.min(len, vPos + 16),
                'error',
                `Unclosed attribute value for '${attrName}' on <${tagName}>`,
                'xml'
              )
            )
            j = len
            break
          }
          attrVal = text.slice(valStart, closeQ)
          attrValFrom = valStart
          attrValTo = closeQ
          attrEnd = closeQ + 1
          scanXmlEntities(state, text, valStart, closeQ, true, out)
          j = closeQ + 1
        } else {
          // Unquoted attribute value (e.g. `value=0`)
          const uStart = vPos
          while (vPos < len && !/[\s/>"'<]/.test(text[vPos])) vPos++
          const rawUnquoted = text.slice(uStart, vPos)
          attrVal = rawUnquoted
          attrValFrom = uStart
          attrValTo = vPos
          attrEnd = vPos
          out.push(
            diag(
              state,
              uStart,
              Math.max(vPos, uStart + 1),
              'error',
              `XML attribute value for '${attrName}' must be enclosed in quotes`,
              'xml',
              rawUnquoted
                ? [
                    {
                      name: `Quote as "${rawUnquoted}"`,
                      apply(view, from, to) {
                        view.dispatch({ changes: { from, to, insert: `"${rawUnquoted}"` } })
                      }
                    }
                  ]
                : undefined
            )
          )
          j = vPos
        }
      }

      if (seenAttrs.has(attrName)) {
        out.push(
          diag(
            state,
            attrNameStart,
            attrEnd,
            'error',
            `Duplicate attribute '${attrName}' on <${tagName}>`,
            'xml',
            [
              {
                name: `Remove duplicate '${attrName}'`,
                apply(view) {
                  view.dispatch({ changes: { from: wsStart, to: attrEnd, insert: '' } })
                }
              }
            ]
          )
        )
      } else {
        seenAttrs.add(attrName)
      }

      if (attrName.startsWith('xmlns:')) {
        const prefix = attrName.slice(6)
        if (prefix && prefix !== 'xml' && prefix !== 'xmlns') {
          nsDecls.set(prefix, {
            prefix,
            from: attrNameStart,
            to: attrEnd,
            removeFrom: wsStart,
            removeTo: attrEnd,
            used: false
          })
        }
      } else if (attrName.includes(':')) {
        const prefix = attrName.slice(0, attrName.indexOf(':'))
        if (prefix !== 'xml' && prefix !== 'xmlns') {
          pendingPrefixedAttrs.push({ prefix, from: attrNameStart, to: attrNameStart + prefix.length })
        }
      }

      // Record QName prefixes referenced inside attribute values (e.g. `xsi:type="ns:Type"`) so `xmlns:ns` isn't flagged unused
      const qnameValRe = /\b([A-Za-z_][A-Za-z0-9._-]*):[A-Za-z_]/g
      let qm: RegExpExecArray | null
      while ((qm = qnameValRe.exec(attrVal)) !== null) {
        if (qm[1] !== 'http' && qm[1] !== 'https' && qm[1] !== 'urn') {
          qnameValuePrefixes.push(qm[1])
        }
      }

      if (XML_IDENTITY_ATTRS.has(attrName) && attrVal.trim()) {
        identityAttrs.push({ attrName, value: attrVal, from: attrValFrom, to: attrValTo })
      }
    }

    if (!closedProperly) {
      out.push(
        diag(
          state,
          tagStart,
          Math.min(j, tagStart + tagName.length + 1),
          'error',
          `Unclosed opening tag '<${tagName}' (missing '>')`,
          'xml'
        )
      )
      i = Math.max(j, tagStart + 1)
      continue
    }

    const tagEnd = j
    i = tagEnd

    // Push frame before validating namespaces so self-declared `xmlns:p` on this tag resolves immediately
    const parentFrame = stack[stack.length - 1]
    const frame: XmlOpenFrame = {
      tag: tagName,
      from: tagStart,
      to: tagEnd,
      nsDecls,
      childIdentities: new Map()
    }
    stack.push(frame)

    // Validate tag & attribute namespace prefixes
    if (tagName.includes(':')) {
      const prefix = tagName.slice(0, tagName.indexOf(':'))
      if (!markPrefixUsed(prefix)) {
        out.push(
          diag(
            state,
            tagStart + 1,
            tagStart + 1 + prefix.length,
            'error',
            `Undeclared XML namespace prefix '${prefix}' on <${tagName}>`,
            'xml'
          )
        )
      }
    }
    for (const pa of pendingPrefixedAttrs) {
      if (!markPrefixUsed(pa.prefix)) {
        out.push(
          diag(
            state,
            pa.from,
            pa.to,
            'error',
            `Undeclared XML namespace prefix '${pa.prefix}' on attribute`,
            'xml'
          )
        )
      }
    }
    for (const vp of qnameValuePrefixes) {
      markPrefixUsed(vp)
    }

    // Check duplicate sibling identity attributes (e.g. `<Item id="NICKNAME">` under same parent)
    const siblingMap = parentFrame ? parentFrame.childIdentities : rootChildIdentities
    const curLine = state.doc.lineAt(Math.min(tagStart, len)).number
    for (const ident of identityAttrs) {
      if (ident.attrName === 'xml:id') {
        const prevGlobal = seenXmlIds.get(ident.value)
        if (prevGlobal) {
          out.push(
            diag(
              state,
              ident.from,
              ident.to,
              'error',
              `Duplicate xml:id="${ident.value}" in XML document (previous on line ${prevGlobal.line})`,
              'xml'
            )
          )
        } else {
          seenXmlIds.set(ident.value, { line: curLine, from: ident.from })
        }
        continue
      }
      const key = `${tagName}::${ident.attrName}::${ident.value}`
      const prev = siblingMap.get(key)
      if (prev) {
        const scopeDesc = parentFrame ? ` inside <${parentFrame.tag}>` : ''
        out.push(
          diag(
            state,
            ident.from,
            ident.to,
            'warning',
            `Duplicate <${tagName} ${ident.attrName}="${ident.value}">${scopeDesc} (previous on line ${prev.line})`,
            'xml'
          )
        )
      } else {
        siblingMap.set(key, { line: curLine, from: ident.from })
      }
    }

    if (selfClosing) {
      stack.pop()
      flushUnusedNamespaces(frame)
      if (stack.length === 0) rootClosed = true
    }
  }

  // Report remaining unclosed tags at EOF
  for (let k = stack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const unclosed = stack[k]
    out.push(
      diag(
        state,
        unclosed.from,
        unclosed.to,
        'error',
        `Unclosed XML tag '<${unclosed.tag}>'`,
        'xml'
      )
    )
  }

  // Complementary browser DOMParser cross-check ONLY when pure-TS scanner found 0 errors
  const hasErrors = out.slice(startErrors).some((d) => d.severity === 'error')
  if (!hasErrors && typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser()
      const parsed = parser.parseFromString(text, 'application/xml')
      const errNode =
        parsed.getElementsByTagName('parsererror')[0] ??
        parsed.querySelector('parsererror')
      if (errNode) {
        const raw = (errNode.textContent ?? 'Malformed XML').trim()
        let line = 1
        let col = 1
        const webkitMatch = /line\s+(\d+)\s+at\s+column\s+(\d+)\s*:\s*([^\n]+)/i.exec(raw)
        const firefoxMatch = /Line Number\s+(\d+),\s*Column\s+(\d+)/i.exec(raw)
        let message = raw
        if (webkitMatch) {
          line = Number(webkitMatch[1])
          col = Number(webkitMatch[2])
          message = webkitMatch[3].trim()
        } else if (firefoxMatch) {
          line = Number(firefoxMatch[1])
          col = Number(firefoxMatch[2])
          const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
          message = lines.find((l) => !/^XML Parsing Error|^Location:|^Line Number/i.test(l)) ?? lines[0] ?? raw
        } else {
          const gl = /line\s+(\d+)/i.exec(raw)
          const gc = /col(?:umn)?\s+(\d+)/i.exec(raw)
          if (gl) line = Number(gl[1])
          if (gc) col = Number(gc[1])
          message = raw.replace(/^This page contains the following errors:\s*/i, '').split('\n')[0]?.trim() || 'Malformed XML'
        }
        const off = lineColToOffset(state, line, col)
        out.push(diag(state, off, off + 1, 'error', message, 'xml'))
      }
    } catch {
      // Ignore DOMParser exceptions
    }
  }
}

// ── 2. Universal Brace, String & Comment Structural Linter ───────────────────

interface BraceLangProfile {
  lineComments: readonly string[]
  blockComments: readonly [string, string][]
  tripleQuotes?: boolean
  backtickStrings?: boolean
  singleQuoteStrings?: boolean
  /** Skip `'a` / `'static` style lifetime annotations */
  skipLifetimes?: boolean
  /** Support Nix `''...''` multiline strings */
  nixMultilineStrings?: boolean
}

const C_LIKE_PROFILE: BraceLangProfile = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  singleQuoteStrings: true
}

const C_BACKTICK_PROFILE: BraceLangProfile = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  singleQuoteStrings: true,
  backtickStrings: true
}

const C_TRIPLE_PROFILE: BraceLangProfile = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  singleQuoteStrings: true,
  tripleQuotes: true
}

const HASH_ONLY_PROFILE: BraceLangProfile = {
  lineComments: ['#'],
  blockComments: [],
  singleQuoteStrings: true
}

const BRACE_LANG_PROFILES: Record<string, BraceLangProfile> = {
  csharp: C_TRIPLE_PROFILE,
  kotlin: C_TRIPLE_PROFILE,
  swift: C_TRIPLE_PROFILE,
  scala: C_TRIPLE_PROFILE,
  dart: C_TRIPLE_PROFILE,
  groovy: C_TRIPLE_PROFILE,
  zig: { lineComments: ['//'], blockComments: [], singleQuoteStrings: true },
  odin: { lineComments: ['//'], blockComments: [['/*', '*/']], singleQuoteStrings: true, backtickStrings: true },
  gleam: { lineComments: ['//'], blockComments: [], singleQuoteStrings: false },
  move: C_LIKE_PROFILE,
  solidity: C_LIKE_PROFILE,
  vlang: C_LIKE_PROFILE,
  d: C_BACKTICK_PROFILE,
  'objective-c': C_LIKE_PROFILE,
  'objective-cpp': C_LIKE_PROFILE,
  glsl: C_LIKE_PROFILE,
  wgsl: C_LIKE_PROFILE,
  hlsl: C_LIKE_PROFILE,
  perl: { lineComments: ['#'], blockComments: [], singleQuoteStrings: true, backtickStrings: true },
  r: { lineComments: ['#'], blockComments: [], singleQuoteStrings: true, backtickStrings: true },
  raku: { lineComments: ['#'], blockComments: [], singleQuoteStrings: true },
  hcl: { lineComments: ['#', '//'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  terraform: { lineComments: ['#', '//'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  nix: { lineComments: ['#'], blockComments: [['/*', '*/']], singleQuoteStrings: false, nixMultilineStrings: true },
  graphql: { lineComments: ['#'], blockComments: [], tripleQuotes: true, singleQuoteStrings: false },
  protobuf: C_LIKE_PROFILE,
  thrift: { lineComments: ['#', '//'], blockComments: [['/*', '*/']], singleQuoteStrings: true },
  prisma: { lineComments: ['//'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  cue: { lineComments: ['//'], blockComments: [], tripleQuotes: true, singleQuoteStrings: true },
  kdl: { lineComments: ['//'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  ron: { lineComments: ['//'], blockComments: [['/*', '*/']], singleQuoteStrings: true },
  dot: { lineComments: ['//', '#'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  nginx: HASH_ONLY_PROFILE,
  caddy: HASH_ONLY_PROFILE,
  haproxy: HASH_ONLY_PROFILE,
  apache: HASH_ONLY_PROFILE,
  meson: { lineComments: ['#'], blockComments: [], singleQuoteStrings: true, tripleQuotes: true },
  json5: C_LIKE_PROFILE,
  typst: { lineComments: ['//'], blockComments: [['/*', '*/']], singleQuoteStrings: false },
  starlark: { lineComments: ['#'], blockComments: [], singleQuoteStrings: true, tripleQuotes: true },
  nim: { lineComments: ['#'], blockComments: [['#[', ']#']], tripleQuotes: true, singleQuoteStrings: true },
  haskell: { lineComments: ['--'], blockComments: [['{-', '-}']], singleQuoteStrings: false },
  ocaml: { lineComments: [], blockComments: [['(*', '*)']], singleQuoteStrings: false },
  fsharp: { lineComments: ['//'], blockComments: [['(*', '*)']], tripleQuotes: true, singleQuoteStrings: false },
  erlang: { lineComments: ['%'], blockComments: [], singleQuoteStrings: true }
}

export function hasBraceProfile(langId: string): boolean {
  return Object.prototype.hasOwnProperty.call(BRACE_LANG_PROFILES, langId)
}

export function lintBraceLanguage(state: EditorState, langId: string, out: Diagnostic[]): void {
  const profile = BRACE_LANG_PROFILES[langId]
  if (!profile) return
  const text = state.doc.toString()
  const len = text.length
  const stack: Array<{ ch: '{' | '(' | '['; pos: number }> = []
  let i = 0

  while (i < len && out.length < MAX_EXT_DIAGS) {
    // Block comments
    let matchedBlock = false
    for (const [openC, closeC] of profile.blockComments) {
      if (text.startsWith(openC, i)) {
        const end = text.indexOf(closeC, i + openC.length)
        if (end === -1) {
          out.push(diag(state, i, i + openC.length, 'error', `Unclosed block comment '${openC}'`, langId))
          return
        }
        i = end + closeC.length
        matchedBlock = true
        break
      }
    }
    if (matchedBlock) continue

    // Line comments
    let matchedLine = false
    for (const lc of profile.lineComments) {
      if (text.startsWith(lc, i)) {
        const nl = text.indexOf('\n', i + lc.length)
        i = nl === -1 ? len : nl + 1
        matchedLine = true
        break
      }
    }
    if (matchedLine) continue

    // Nix `'' ... ''` multiline strings
    if (profile.nixMultilineStrings && text.startsWith("''", i)) {
      const start = i
      i += 2
      let closed = false
      while (i < len) {
        if (text.startsWith("'''", i) || text.startsWith("''$", i) || text.startsWith("''\\", i)) {
          i += 3
          continue
        }
        if (text.startsWith("''", i)) {
          i += 2
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        out.push(diag(state, start, start + 2, 'error', "Unclosed multi-line string (''... '')", langId))
        return
      }
      continue
    }

    // Triple-quoted strings `"""..."""` or `'''...'''`
    if (profile.tripleQuotes && (text.startsWith('"""', i) || (profile.singleQuoteStrings && text.startsWith("'''", i)))) {
      const delim = text.slice(i, i + 3)
      const start = i
      i += 3
      let closed = false
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text.startsWith(delim, i)) {
          i += 3
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        out.push(diag(state, start, start + 3, 'error', `Unclosed multi-line string (${delim})`, langId))
        return
      }
      continue
    }

    const ch = text[i]

    // Backtick raw/template strings
    if (profile.backtickStrings && ch === '`') {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === '`') {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        out.push(diag(state, start, start + 1, 'error', 'Unclosed raw string literal (`)', langId))
        return
      }
      continue
    }

    // Double-quoted strings
    if (ch === '"') {
      const start = i
      // C# verbatim string `@"..."`
      const isVerbatim = langId === 'csharp' && i > 0 && text[i - 1] === '@'
      i++
      let closed = false
      while (i < len) {
        if (isVerbatim) {
          if (text[i] === '"') {
            if (text[i + 1] === '"') {
              i += 2
              continue
            }
            i++
            closed = true
            break
          }
          i++
          continue
        }
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === '"') {
          i++
          closed = true
          break
        }
        if (text[i] === '\n' && langId !== 'nix' && langId !== 'typst') {
          break
        }
        i++
      }
      if (!closed) {
        out.push(diag(state, start, Math.min(i, len), 'error', 'Unclosed string literal (")', langId))
      }
      continue
    }

    // Single-quoted strings / character literals
    if (profile.singleQuoteStrings && ch === "'") {
      // Skip Rust/Zig/Move-style lifetimes `'a` when not closed within char literal length
      if (profile.skipLifetimes && /^[A-Za-z_]/.test(text[i + 1] ?? '') && text[i + 2] !== "'") {
        i++
        continue
      }
      // Skip apostrophes inside prose/typst or Perl/Raku identifiers
      if (langId === 'perl' && i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) {
        i++
        continue
      }
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === "'") {
          i++
          closed = true
          break
        }
        if (text[i] === '\n') break
        i++
      }
      if (!closed) {
        out.push(diag(state, start, Math.min(i, len), 'error', "Unclosed string or char literal (')", langId))
      }
      continue
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ ch, pos: i })
    } else if (ch === '}' || ch === ')' || ch === ']') {
      const want = ch === '}' ? '{' : ch === ')' ? '(' : '['
      const top = stack[stack.length - 1]
      if (!top || top.ch !== want) {
        out.push(diag(state, i, i + 1, 'error', `Unmatched closing '${ch}'`, langId))
      } else {
        stack.pop()
      }
    }
    i++
  }

  for (let k = stack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const item = stack[k]
    const label = item.ch === '{' ? "block '{'" : item.ch === '(' ? "parenthesis '('" : "bracket '['"
    out.push(diag(state, item.pos, item.pos + 1, 'error', `Unclosed ${label}`, langId))
  }
}

// ── 3. C / C++ / C# / Objective-C / Shader Preprocessor `#if`/`#endif` ───────

const PREPROC_LANGS = new Set(['c', 'cpp', 'csharp', 'objective-c', 'objective-cpp', 'glsl', 'hlsl'])

export function lintPreprocessorBalance(state: EditorState, langId: string, out: Diagnostic[]): void {
  if (!PREPROC_LANGS.has(langId)) return
  const doc = state.doc
  const stack: Array<{ dir: string; from: number; to: number }> = []
  let inBlockComment = false

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const text = line.text
    const trimmed = text.trim()

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true
      continue
    }
    if (!trimmed.startsWith('#')) continue

    const m = /^#\s*(ifdef|ifndef|if|elif|else|endif)\b/.exec(trimmed)
    if (!m) continue
    const dir = m[1]
    const lead = text.length - text.trimStart().length

    if (dir === 'if' || dir === 'ifdef' || dir === 'ifndef') {
      stack.push({ dir, from: line.from + lead, to: line.to })
    } else if (dir === 'else' || dir === 'elif') {
      if (stack.length === 0) {
        out.push(diag(state, line.from + lead, line.to, 'error', `Unexpected '#${dir}' without matching '#if'`, langId))
      }
    } else if (dir === 'endif') {
      if (stack.length === 0) {
        out.push(diag(state, line.from + lead, line.to, 'error', "Unexpected '#endif' without matching '#if'", langId))
      } else {
        stack.pop()
      }
    }
  }

  for (let k = stack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const u = stack[k]
    out.push(diag(state, u.from, u.to, 'error', `Unclosed '#${u.dir}' directive (missing '#endif')`, langId))
  }
}

// ── 4. Protobuf (`.proto`) Structural & Field Number Validator ───────────────

export function lintProtobuf(state: EditorState, out: Diagnostic[]): void {
  lintBraceLanguage(state, 'protobuf', out)
  const doc = state.doc
  const blockStack: Array<{ kind: 'message' | 'enum' | 'oneof' | 'service' | 'other'; name: string; tags: Map<number, number> }> = []
  let inBlockComment = false

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    let raw = line.text
    if (inBlockComment) {
      const end = raw.indexOf('*/')
      if (end === -1) continue
      raw = raw.slice(end + 2)
      inBlockComment = false
    }
    const bcStart = raw.indexOf('/*')
    if (bcStart !== -1) {
      const bcEnd = raw.indexOf('*/', bcStart + 2)
      if (bcEnd === -1) {
        raw = raw.slice(0, bcStart)
        inBlockComment = true
      } else {
        raw = raw.slice(0, bcStart) + raw.slice(bcEnd + 2)
      }
    }
    const clean = raw.replace(/\/\/.*$/, '').trim()
    if (!clean) continue

    const openM = /^(message|enum|oneof|service)\s+([A-Za-z_]\w*)\s*\{?/.exec(clean)
    if (openM) {
      if (clean.includes('{')) {
        blockStack.push({
          kind: openM[1] as 'message' | 'enum' | 'oneof' | 'service',
          name: openM[2],
          tags: new Map()
        })
      }
    } else if (clean.includes('{') && !clean.includes('}')) {
      blockStack.push({ kind: 'other', name: '', tags: new Map() })
    }

    const cur = blockStack[blockStack.length - 1]
    if (cur && (cur.kind === 'message' || cur.kind === 'enum' || cur.kind === 'oneof')) {
      // Field or enum value assignment: `string name = 1;` or `STATUS_OK = 0;`
      const fieldM = /^(?:(?:optional|required|repeated)\s+)?(?:map<[^>]+>|[A-Za-z_][\w.]*)\s+([A-Za-z_]\w*)\s*=\s*(-?\d+)/.exec(clean)
      const enumM = cur.kind === 'enum' ? /^([A-Za-z_]\w*)\s*=\s*(-?\d+)/.exec(clean) : null
      const matched = cur.kind === 'enum' ? enumM : fieldM
      if (matched && !clean.startsWith('option ') && !clean.startsWith('reserved ')) {
        const num = Number(matched[2])
        const numIdx = line.text.indexOf(matched[2], Math.max(0, line.text.indexOf('=')))
        const numFrom = line.from + Math.max(0, numIdx)
        const numTo = numFrom + matched[2].length

        if (cur.kind !== 'enum') {
          if (num <= 0 || num > 536870911) {
            out.push(diag(state, numFrom, numTo, 'error', `Protobuf field number ${num} is out of valid range (1..536870911)`, 'protobuf'))
          } else if (num >= 19000 && num <= 19999) {
            out.push(diag(state, numFrom, numTo, 'error', `Protobuf field number ${num} is in the reserved range 19000..19999`, 'protobuf'))
          }
        }

        // For `oneof`, check uniqueness against enclosing `message` tags too
        const owner =
          cur.kind === 'oneof'
            ? [...blockStack].reverse().find((b) => b.kind === 'message') ?? cur
            : cur
        const prevLn = owner.tags.get(num)
        if (prevLn !== undefined && cur.kind !== 'enum') {
          out.push(
            diag(
              state,
              numFrom,
              numTo,
              'error',
              `Duplicate Protobuf field number ${num} in '${owner.name}' (already used on line ${prevLn})`,
              'protobuf'
            )
          )
        } else {
          owner.tags.set(num, ln)
        }

        if (!clean.endsWith(';') && !clean.endsWith('{') && !clean.includes('[')) {
          out.push(diag(state, line.to - 1, line.to, 'error', "Missing ';' at end of Protobuf declaration", 'protobuf'))
        }
      }
    }

    const closes = (clean.match(/\}/g) ?? []).length
    const opens = (clean.match(/\{/g) ?? []).length
    if (closes > opens) {
      for (let c = 0; c < closes - opens && blockStack.length > 0; c++) {
        blockStack.pop()
      }
    }
  }
}

// ── 5. HCL / Terraform Validator ─────────────────────────────────────────────

export function lintHcl(state: EditorState, langId: string, out: Diagnostic[]): void {
  const doc = state.doc
  // Check unclosed heredocs (`<<EOF` / `<<-EOF`) and duplicate keys within the same block
  let heredocEnd: string | null = null
  let heredocStart = 0
  let heredocIndented = false
  const blockKeys: Array<Map<string, number>> = [new Map()]

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const text = line.text
    const trimmed = text.trim()

    if (heredocEnd !== null) {
      if (heredocIndented ? trimmed === heredocEnd : text.trimEnd() === heredocEnd) {
        heredocEnd = null
      }
      continue
    }

    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue

    const hdM = /<<(-?)([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(trimmed)
    if (hdM) {
      heredocIndented = hdM[1] === '-'
      heredocEnd = hdM[2]
      heredocStart = line.from + text.lastIndexOf('<<')
      continue
    }

    // Track single-line attribute keys inside current block
    const attrM = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=(?!=)/.exec(trimmed)
    if (attrM && blockKeys.length > 0) {
      const k = attrM[1]
      const cur = blockKeys[blockKeys.length - 1]
      const prevLn = cur.get(k)
      if (prevLn !== undefined) {
        const kOff = line.from + (text.length - text.trimStart().length)
        out.push(
          diag(
            state,
            kOff,
            kOff + k.length,
            'warning',
            `Duplicate HCL attribute '${k}' in the same block (previous on line ${prevLn})`,
            langId
          )
        )
      } else {
        cur.set(k, ln)
      }
    }

    const noStr = trimmed.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/(?:#|\/\/).*$/, '')
    const opens = (noStr.match(/\{/g) ?? []).length
    const closes = (noStr.match(/\}/g) ?? []).length
    for (let o = 0; o < opens; o++) blockKeys.push(new Map())
    for (let c = 0; c < closes && blockKeys.length > 1; c++) blockKeys.pop()
  }

  if (heredocEnd !== null) {
    out.push(diag(state, heredocStart, heredocStart + 2, 'error', `Unclosed HCL heredoc '<<${heredocEnd}'`, langId))
  } else {
    lintBraceLanguage(state, langId, out)
  }
}

// ── 6. Nginx Configuration Validator ─────────────────────────────────────────

export function lintNginx(state: EditorState, out: Diagnostic[]): void {
  lintBraceLanguage(state, 'nginx', out)
  const doc = state.doc
  let multilineStr = false

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const clean = line.text.replace(/#.*$/, '').trim()
    if (!clean) continue
    if (multilineStr) {
      if (clean.endsWith(';')) multilineStr = false
      continue
    }
    if (clean === '}' || clean.endsWith('{') || clean.endsWith(';') || clean.endsWith('}') || clean.endsWith('\\')) {
      continue
    }
    // Allow multi-line directives whose next non-empty line continues arguments or ends with `;`
    let continued = false
    for (let nextLn = ln + 1; nextLn <= Math.min(doc.lines, ln + 4); nextLn++) {
      const nt = doc.line(nextLn).text.replace(/#.*$/, '').trim()
      if (!nt) continue
      if (nt.startsWith("'") || nt.startsWith('"') || /^[a-z0-9_./:$~^*+-]+.*?;$/i.test(nt)) {
        if (!/^(?:server|location|http|events|upstream|stream|if|map|geo|types|limit_except)\b/.test(nt)) {
          continued = true
        }
      }
      break
    }
    if (continued) {
      multilineStr = true
      continue
    }
    out.push(
      diag(
        state,
        line.to - 1,
        line.to,
        'error',
        "Nginx directive is missing a trailing ';' or '{'",
        'nginx',
        [
          {
            name: "Append ';'",
            apply(view) {
              view.dispatch({ changes: { from: line.to, to: line.to, insert: ';' } })
            }
          }
        ]
      )
    )
  }
}

// ── 7. CMake Structural & Control-Block Validator ────────────────────────────

const CMAKE_OPEN_TO_CLOSE: Record<string, string> = {
  if: 'endif',
  foreach: 'endforeach',
  while: 'endwhile',
  function: 'endfunction',
  macro: 'endmacro'
}

const CMAKE_CLOSE_TO_OPEN: Record<string, string> = {
  endif: 'if',
  endforeach: 'foreach',
  endwhile: 'while',
  endfunction: 'function',
  endmacro: 'macro'
}

export function lintCmake(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const blockStack: Array<{ cmd: string; from: number; to: number }> = []
  let parenDepth = 0
  let parenStart = 0

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const text = line.text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const lead = text.length - text.trimStart().length
    if (parenDepth === 0) {
      const cmdM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed)
      if (cmdM) {
        const cmd = cmdM[1].toLowerCase()
        if (CMAKE_OPEN_TO_CLOSE[cmd]) {
          blockStack.push({ cmd, from: line.from + lead, to: line.from + lead + cmdM[1].length })
        } else if (CMAKE_CLOSE_TO_OPEN[cmd]) {
          const want = CMAKE_CLOSE_TO_OPEN[cmd]
          const top = blockStack[blockStack.length - 1]
          if (!top) {
            out.push(diag(state, line.from + lead, line.from + lead + cmdM[1].length, 'error', `Unexpected '${cmd}()' without matching '${want}()'`, 'cmake'))
          } else if (top.cmd !== want) {
            out.push(
              diag(
                state,
                line.from + lead,
                line.from + lead + cmdM[1].length,
                'error',
                `Mismatched CMake '${cmd}()'; expected '${CMAKE_OPEN_TO_CLOSE[top.cmd]}()'`,
                'cmake'
              )
            )
            blockStack.pop()
          } else {
            blockStack.pop()
          }
        } else if ((cmd === 'else' || cmd === 'elseif') && blockStack[blockStack.length - 1]?.cmd !== 'if') {
          out.push(diag(state, line.from + lead, line.from + lead + cmdM[1].length, 'error', `Unexpected '${cmd}()' outside 'if()' block`, 'cmake'))
        }
      }
    }

    // Track parens & quotes outside comments
    let q = false
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (q) {
        if (c === '\\') { i++; continue }
        if (c === '"') q = false
        continue
      }
      if (c === '#') break
      if (c === '"') { q = true; continue }
      if (c === '(') {
        if (parenDepth === 0) parenStart = line.from + i
        parenDepth++
      } else if (c === ')') {
        if (parenDepth === 0) {
          out.push(diag(state, line.from + i, line.from + i + 1, 'error', "Unmatched closing ')' in CMake", 'cmake'))
        } else {
          parenDepth--
        }
      }
    }
    if (q) {
      out.push(diag(state, line.from + lead, line.to, 'error', 'Unclosed string literal in CMake', 'cmake'))
    }
  }

  if (parenDepth > 0) {
    out.push(diag(state, parenStart, parenStart + 1, 'error', "Unclosed '(' in CMake", 'cmake'))
  }
  for (let k = blockStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const u = blockStack[k]
    out.push(
      diag(state, u.from, u.to, 'error', `Unclosed CMake '${u.cmd}()' block (missing '${CMAKE_OPEN_TO_CLOSE[u.cmd]}()')`, 'cmake')
    )
  }
}

// ── 8. Keyword-Block Languages (Ruby, Lua, Elixir, Julia, Crystal) ───────────

export function lintKeywordBlockLanguage(state: EditorState, langId: string, out: Diagnostic[]): void {
  const isLua = langId === 'lua'
  const isElixir = langId === 'elixir'
  const doc = state.doc
  const parenStack: Array<{ ch: '(' | '[' | '{'; pos: number }> = []
  const blockStack: Array<{ kw: string; from: number; to: number }> = []

  let inLuaBlockComment = false

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const raw = line.text

    if (isLua && inLuaBlockComment) {
      if (raw.includes(']]')) inLuaBlockComment = false
      continue
    }

    // Strip comments & strings while checking delimiter balance
    let code = ''
    let i = 0
    while (i < raw.length) {
      if (isLua && raw.startsWith('--[[', i)) {
        const end = raw.indexOf(']]', i + 4)
        if (end === -1) {
          inLuaBlockComment = true
          break
        }
        i = end + 2
        continue
      }
      if (isLua && raw.startsWith('--', i)) break
      if (!isLua && raw[i] === '#') break

      const ch = raw[i]
      if (ch === '"' || ch === "'") {
        // Ignore Julia transpose `A'` or single-quote apostrophes after identifiers
        if (langId === 'julia' && ch === "'" && i > 0 && /[A-Za-z0-9_)\]]/.test(raw[i - 1])) {
          code += ch
          i++
          continue
        }
        const q = ch
        const start = line.from + i
        i++
        let closed = false
        while (i < raw.length) {
          if (raw[i] === '\\') { i += 2; continue }
          if (raw[i] === q) { i++; closed = true; break }
          i++
        }
        if (!closed) {
          out.push(diag(state, start, line.to, 'error', `Unclosed string literal (${q})`, langId))
        }
        code += ' "" '
        continue
      }
      if (ch === '(' || ch === '[' || ch === '{') parenStack.push({ ch, pos: line.from + i })
      else if (ch === ')' || ch === ']' || ch === '}') {
        const want = ch === ')' ? '(' : ch === ']' ? '[' : '{'
        const top = parenStack[parenStack.length - 1]
        if (!top || top.ch !== want) {
          out.push(diag(state, line.from + i, line.from + i + 1, 'error', `Unmatched closing '${ch}'`, langId))
        } else {
          parenStack.pop()
        }
      }
      code += ch
      i++
    }

    const trimmed = code.trim()
    if (!trimmed) continue
    const lead = raw.length - raw.trimStart().length

    if (isElixir) {
      // Elixir blocks open with `do` at end of line (not inline `do: ...`)
      if (/\bdo\s*$/.test(trimmed)) {
        blockStack.push({ kw: 'do', from: line.from + lead, to: line.to })
      } else if (/^end\b/.test(trimmed)) {
        if (blockStack.length === 0) {
          out.push(diag(state, line.from + lead, line.from + lead + 3, 'error', "Unexpected 'end' without matching 'do'", langId))
        } else {
          blockStack.pop()
        }
      }
      continue
    }

    if (isLua) {
      const opens = trimmed.match(/\b(?:function|if|for|while|repeat)\b/g) ?? []
      const closes = trimmed.match(/\b(?:end|until)\b/g) ?? []
      for (const kw of opens) {
        blockStack.push({ kw, from: line.from + lead, to: line.from + lead + kw.length })
      }
      for (const cl of closes) {
        if (blockStack.length === 0) {
          out.push(diag(state, line.from + lead, line.from + lead + cl.length, 'error', `Unexpected '${cl}' without matching block`, langId))
        } else {
          blockStack.pop()
        }
      }
      continue
    }

    // Ruby / Crystal / Julia: line-leading block openers (avoids postfix `return if cond` false positives)
    const leadOpen = /^(?:def|class|module|struct|if|unless|case|while|until|for|begin|try|let|macro|quote)\b/.exec(trimmed)
    const hasTrailingDo = /\bdo(?:\s*\|[^|]*\|)?\s*$/.test(trimmed)
    const inlineEnd = /\bend\b\s*$/.test(trimmed)
    if (leadOpen && !inlineEnd && !(langId === 'ruby' && /^def\s+\S+.*=\s*/.test(trimmed))) {
      blockStack.push({ kw: leadOpen[0], from: line.from + lead, to: line.from + lead + leadOpen[0].length })
    } else if (hasTrailingDo && !inlineEnd) {
      blockStack.push({ kw: 'do', from: line.from + lead, to: line.to })
    } else if (/^end\b/.test(trimmed)) {
      if (blockStack.length === 0) {
        out.push(diag(state, line.from + lead, line.from + lead + 3, 'error', "Unexpected 'end' without matching block opener", langId))
      } else {
        blockStack.pop()
      }
    }
  }

  for (let k = parenStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const p = parenStack[k]
    out.push(diag(state, p.pos, p.pos + 1, 'error', `Unclosed '${p.ch}'`, langId))
  }
  for (let k = blockStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const b = blockStack[k]
    out.push(diag(state, b.from, b.to, 'error', `Unclosed '${b.kw}' block (missing 'end')`, langId))
  }
}

// ── 9. Lisp / S-Expression Languages (Clojure, Scheme, Common Lisp, EDN) ─────

export function lintLisp(state: EditorState, langId: string, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  const stack: Array<{ ch: '(' | '[' | '{'; pos: number }> = []
  let i = 0

  while (i < len && out.length < MAX_EXT_DIAGS) {
    const ch = text[i]
    if (ch === ';') {
      const nl = text.indexOf('\n', i + 1)
      i = nl === -1 ? len : nl + 1
      continue
    }
    if (ch === '\\' && (langId === 'clojure' || langId === 'edn')) {
      i += 2
      continue
    }
    if (ch === '"') {
      const start = i
      i++
      let closed = false
      while (i < len) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === '"') { i++; closed = true; break }
        i++
      }
      if (!closed) {
        out.push(diag(state, start, start + 1, 'error', 'Unclosed string literal (")', langId))
        return
      }
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, pos: i })
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const want = ch === ')' ? '(' : ch === ']' ? '[' : '{'
      const top = stack[stack.length - 1]
      if (!top || top.ch !== want) {
        out.push(diag(state, i, i + 1, 'error', `Unmatched closing '${ch}'`, langId))
      } else {
        stack.pop()
      }
    }
    i++
  }

  for (let k = stack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const u = stack[k]
    out.push(diag(state, u.pos, u.pos + 1, 'error', `Unclosed '${u.ch}'`, langId))
  }
}

// ── 10. LaTeX & BibTeX Validators ────────────────────────────────────────────

export function lintLatex(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const envStack: Array<{ env: string; from: number; to: number }> = []
  const braceStack: number[] = []
  let inDisplayMath = false
  let displayMathPos = 0

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const raw = line.text
    // Strip unescaped `%` comments
    let codeEnd = raw.length
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\\') { i++; continue }
      if (raw[i] === '%') { codeEnd = i; break }
    }
    const code = raw.slice(0, codeEnd)

    // `\begin{env}` and `\end{env}` pairing
    const envRe = /\\(begin|end)\{([^}\s]+)\}/g
    let em: RegExpExecArray | null
    while ((em = envRe.exec(code)) !== null) {
      const kind = em[1]
      const env = em[2]
      const from = line.from + em.index
      const to = from + em[0].length
      if (kind === 'begin') {
        envStack.push({ env, from, to })
      } else {
        const top = envStack[envStack.length - 1]
        if (!top) {
          out.push(diag(state, from, to, 'error', `Unexpected '\\end{${env}}' without matching '\\begin{${env}}'`, 'latex'))
        } else if (top.env !== env) {
          const expected = top.env
          out.push(
            diag(
              state,
              from,
              to,
              'error',
              `Mismatched '\\end{${env}}'; expected '\\end{${expected}}'`,
              'latex',
              [
                {
                  name: `Change to '\\end{${expected}}'`,
                  apply(view, f, t) {
                    view.dispatch({ changes: { from: f, to: t, insert: `\\end{${expected}}` } })
                  }
                }
              ]
            )
          )
          envStack.pop()
        } else {
          envStack.pop()
        }
      }
    }

    // Braces `{}` and display math `\[` / `\]`
    for (let i = 0; i < code.length; i++) {
      if (code[i] === '\\') {
        const next = code[i + 1]
        if (next === '[') {
          if (!inDisplayMath) {
            inDisplayMath = true
            displayMathPos = line.from + i
          }
        } else if (next === ']') {
          if (!inDisplayMath) {
            out.push(diag(state, line.from + i, line.from + i + 2, 'error', "Unexpected '\\]' without matching '\\['", 'latex'))
          } else {
            inDisplayMath = false
          }
        }
        i++
        continue
      }
      if (code[i] === '{') braceStack.push(line.from + i)
      else if (code[i] === '}') {
        if (braceStack.length === 0) {
          out.push(diag(state, line.from + i, line.from + i + 1, 'error', "Unmatched closing '}' in LaTeX", 'latex'))
        } else {
          braceStack.pop()
        }
      }
    }
  }

  if (inDisplayMath) {
    out.push(diag(state, displayMathPos, displayMathPos + 2, 'error', "Unclosed display math '\\['", 'latex'))
  }
  for (let k = envStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const u = envStack[k]
    out.push(diag(state, u.from, u.to, 'error', `Unclosed LaTeX environment '\\begin{${u.env}}'`, 'latex'))
  }
  for (let k = braceStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    out.push(diag(state, braceStack[k], braceStack[k] + 1, 'error', "Unclosed '{' in LaTeX", 'latex'))
  }
}

export function lintBibtex(state: EditorState, out: Diagnostic[]): void {
  lintBraceLanguage(state, 'bibtex', out)
  const doc = state.doc
  const seenKeys = new Map<string, number>()
  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const m = /^\s*@(?!comment|preamble|string\b)[A-Za-z]+\s*\{\s*([^,\s{}]+)\s*,/i.exec(line.text)
    if (!m) continue
    const key = m[1]
    const norm = key.toLowerCase()
    const prev = seenKeys.get(norm)
    if (prev !== undefined) {
      const kIdx = line.text.indexOf(key)
      out.push(
        diag(
          state,
          line.from + kIdx,
          line.from + kIdx + key.length,
          'warning',
          `Duplicate BibTeX citation key '${key}' (previous on line ${prev})`,
          'bibtex'
        )
      )
    } else {
      seenKeys.set(norm, ln)
    }
  }
}

// ── 11. Template Markup (`{{ ... }}`, `{% ... %}`, `{# ... #}`) Validator ─────

export function lintTemplateExpressions(state: EditorState, langId: string, out: Diagnostic[]): void {
  const text = state.doc.toString()
  const len = text.length
  const isJinjaOrLiquid = langId === 'jinja' || langId === 'liquid'
  const isHbs = langId === 'handlebars'
  const blockStack: Array<{ name: string; from: number; to: number }> = []
  let i = 0

  while (i < len && out.length < MAX_EXT_DIAGS) {
    if (text.startsWith('{{', i)) {
      const isTriple = isHbs && text[i + 2] === '{'
      const close = isTriple ? '}}}' : '}}'
      const end = text.indexOf(close, i + (isTriple ? 3 : 2))
      if (end === -1) {
        out.push(diag(state, i, i + 2, 'error', `Unclosed template expression '{{' (missing '${close}')`, langId))
        return
      }
      if (isHbs && !isTriple) {
        const inner = text.slice(i + 2, end).trim()
        const openM = /^#([A-Za-z_][\w.-]*)/.exec(inner)
        const closeM = /^\/([A-Za-z_][\w.-]*)/.exec(inner)
        if (openM) {
          blockStack.push({ name: openM[1], from: i, to: end + 2 })
        } else if (closeM) {
          const top = blockStack[blockStack.length - 1]
          if (!top || top.name !== closeM[1]) {
            out.push(
              diag(
                state,
                i,
                end + 2,
                'error',
                top ? `Mismatched '{{/${closeM[1]}}}'; expected '{{/${top.name}}}'` : `Unexpected '{{/${closeM[1]}}}'`,
                langId
              )
            )
            if (top) blockStack.pop()
          } else {
            blockStack.pop()
          }
        }
      }
      i = end + close.length
      continue
    }

    if (isJinjaOrLiquid && text.startsWith('{%', i)) {
      const end = text.indexOf('%}', i + 2)
      if (end === -1) {
        out.push(diag(state, i, i + 2, 'error', "Unclosed template tag '{%' (missing '%}')", langId))
        return
      }
      const inner = text.slice(i + 2, end).replace(/^-|-$/g, '').trim()
      const openM = /^(if|for|block|macro|with|unless|case|capture)\b/.exec(inner)
      const closeM = /^end(if|for|block|macro|with|unless|case|capture)\b/.exec(inner)
      if (openM) {
        blockStack.push({ name: openM[1], from: i, to: end + 2 })
      } else if (closeM) {
        const top = blockStack[blockStack.length - 1]
        if (!top || top.name !== closeM[1]) {
          out.push(
            diag(
              state,
              i,
              end + 2,
              'error',
              top ? `Mismatched '{% end${closeM[1]} %}'; expected '{% end${top.name} %}'` : `Unexpected '{% end${closeM[1]} %}'`,
              langId
            )
          )
          if (top) blockStack.pop()
        } else {
          blockStack.pop()
        }
      }
      i = end + 2
      continue
    }

    if (isJinjaOrLiquid && text.startsWith('{#', i)) {
      const end = text.indexOf('#}', i + 2)
      if (end === -1) {
        out.push(diag(state, i, i + 2, 'error', "Unclosed template comment '{#' (missing '#}')", langId))
        return
      }
      i = end + 2
      continue
    }

    i++
  }

  for (let k = blockStack.length - 1; k >= 0 && out.length < MAX_EXT_DIAGS; k--) {
    const u = blockStack[k]
    out.push(diag(state, u.from, u.to, 'error', `Unclosed template block '${u.name}'`, langId))
  }
}

// ── 12. Unified Diff / Patch Hunk Validator ──────────────────────────────────

export function lintDiffPatch(state: EditorState, out: Diagnostic[]): void {
  const doc = state.doc
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
  let activeHunk: { line: number; from: number; to: number; expOld: number; expNew: number; gotOld: number; gotNew: number } | null = null

  const finishHunk = (): void => {
    if (!activeHunk) return
    if (activeHunk.gotOld !== activeHunk.expOld || activeHunk.gotNew !== activeHunk.expNew) {
      out.push(
        diag(
          state,
          activeHunk.from,
          activeHunk.to,
          'warning',
          `Diff hunk line count mismatch: header expects -${activeHunk.expOld}/+${activeHunk.expNew}, found -${activeHunk.gotOld}/+${activeHunk.gotNew}`,
          'diff'
        )
      )
    }
    activeHunk = null
  }

  for (let ln = 1; ln <= doc.lines && out.length < MAX_EXT_DIAGS; ln++) {
    const line = doc.line(ln)
    const text = line.text
    const hm = hunkRe.exec(text)
    if (hm) {
      finishHunk()
      activeHunk = {
        line: ln,
        from: line.from,
        to: line.to,
        expOld: hm[2] !== undefined ? Number(hm[2]) : 1,
        expNew: hm[4] !== undefined ? Number(hm[4]) : 1,
        gotOld: 0,
        gotNew: 0
      }
      continue
    }
    if (text.startsWith('diff --git ') || text.startsWith('--- ') || text.startsWith('+++ ')) {
      finishHunk()
      continue
    }
    if (!activeHunk) continue
    if (text.startsWith('\\ No newline')) continue
    if (text.startsWith('+')) {
      activeHunk.gotNew++
    } else if (text.startsWith('-')) {
      activeHunk.gotOld++
    } else if (text.startsWith(' ') || (text === '' && ln < doc.lines)) {
      activeHunk.gotOld++
      activeHunk.gotNew++
    }
  }
  finishHunk()
}
