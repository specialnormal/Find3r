import { Effect, Option, Schema, Stream } from "effect"
import { Xml } from "effect/encoding"

import { BucketName, CanonicalObjectKey, EncodedObjectKey, type ObjectKey } from "@/shared/dto/key.dto"
import { Count } from "@/shared/dto/number.dto"

import type { ObjectEntry, UploadedPart } from "../entity/object.entity"

const Namespace = "http://s3.amazonaws.com/doc/2006-03-01/"

/** The document is not the XML that S3 defines. `detail` never quotes the document. */
export class XmlFault extends Schema.TaggedError<XmlFault>()("XmlFault", { detail: Schema.String }) {}

export interface XmlNode {
  /** Without a namespace prefix. */
  readonly name: string
  /** The element's own text, whitespace included. */
  readonly text: string
  readonly child: ReadonlyArray<XmlNode>
}

interface OpenNode {
  readonly name: string
  text: string
  child: OpenNode[]
}

/** Shared by leaves until they get their first child. */
const NoChild: OpenNode[] = []

const whitespaceCode = new Uint8Array(128)
for (const code of [0x20, 0x09, 0x0a, 0x0d]) whitespaceCode[code] = 1

const nameStartCode = new Uint8Array(128)
for (let code = 0; code < 128; code++) {
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x3a) {
    nameStartCode[code] = 1
  }
}

const nameCharCode = new Uint8Array(128)
for (let code = 0; code < 128; code++) {
  if (nameStartCode[code] === 1 || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2e) {
    nameCharCode[code] = 1
  }
}

const isWhitespace = (code: number): boolean => (code < 128 ? whitespaceCode[code] === 1 : false)

const isNameStart = (code: number): boolean => (code >= 0x80 ? true : code >= 0 ? nameStartCode[code] === 1 : false)

const isNameChar = (code: number): boolean => (code >= 0x80 ? true : code >= 0 ? nameCharCode[code] === 1 : false)

const isValidXmlChar = (code: number): boolean =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff)

const XmlDeclaration =
  /^xml\s+version\s*=\s*(?:"[^"]*"|'[^']*')(?:\s+encoding\s*=\s*(?:"[^"]*"|'[^']*'))?(?:\s+standalone\s*=\s*(?:"[^"]*"|'[^']*'))?\s*$/

// oxlint-disable-next-line no-control-regex
const InvalidXmlChar = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/

const hexDigit = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
  return -1
}

const decimalDigit = (code: number): number => (code >= 0x30 && code <= 0x39 ? code - 0x30 : -1)

interface Reference {
  readonly text: string
  readonly next: number
}

/** Decodes one `&...;` reference at `start`, or undefined when it is not valid XML. */
const decodeEntity = (source: string, start: number): Reference | undefined => {
  let semi = start + 1
  const limit = Math.min(source.length, start + 17)
  while (semi < limit && source.charCodeAt(semi) !== 0x3b) semi++
  if (semi >= limit || semi === start + 1) return undefined
  const body = source.slice(start + 1, semi)
  if (body.charCodeAt(0) === 0x23) {
    const hex = body.charCodeAt(1) === 0x78
    let cursor = hex ? 2 : 1
    if (cursor >= body.length) return undefined
    let value = 0
    for (; cursor < body.length; cursor++) {
      const digit = hex ? hexDigit(body.charCodeAt(cursor)) : decimalDigit(body.charCodeAt(cursor))
      if (digit < 0) return undefined
      value = value * (hex ? 16 : 10) + digit
      if (value > 0x10ffff) return undefined
    }
    if (!isValidXmlChar(value)) return undefined
    return { text: String.fromCodePoint(value), next: semi + 1 }
  }
  const text =
    body === "amp"
      ? "&"
      : body === "lt"
        ? "<"
        : body === "gt"
          ? ">"
          : body === "quot"
            ? '"'
            : body === "apos"
              ? "'"
              : undefined
  return text === undefined ? undefined : { text, next: semi + 1 }
}

const normalizeNewlines = (text: string): string => (text.indexOf("\r") < 0 ? text : text.replace(/\r\n?/g, "\n"))

const decodeText = (input: string): string | undefined => {
  const raw = input.indexOf("\r") < 0 ? input : input.replace(/\r\n?/g, "\n")
  let at = raw.indexOf("&")
  if (at < 0) return raw
  let out = ""
  let cursor = 0
  while (at >= 0) {
    out += raw.slice(cursor, at)
    const reference = decodeEntity(raw, at)
    if (reference === undefined) return undefined
    out += reference.text
    cursor = reference.next
    at = raw.indexOf("&", cursor)
  }
  return out + raw.slice(cursor)
}

const isOnlyWhitespace = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    if (!isWhitespace(text.charCodeAt(index))) return false
  }
  return true
}

interface RawEntry {
  key?: string | undefined
  lastModified?: string | undefined
  etag?: string | undefined
  size?: string | undefined
  storageClass?: string | undefined
  prefix?: string | undefined
}

interface ListingFields {
  encodingType?: string | undefined
  isTruncated?: string | undefined
  nextContinuationToken?: string | undefined
  code?: string | undefined
  message?: string | undefined
  region?: string | undefined
}

interface ListingScan {
  rootName: string | undefined
  readonly fields: ListingFields
  readonly contents: RawEntry[]
  readonly prefixes: RawEntry[]
  active: RawEntry | undefined
  readonly text: string[]
}

const setListingField = (fields: ListingFields, name: string, text: string): void => {
  switch (name) {
    case "EncodingType":
      fields.encodingType = text
      break
    case "IsTruncated":
      fields.isTruncated = text
      break
    case "NextContinuationToken":
      fields.nextContinuationToken = text
      break
    case "Code":
      fields.code = text
      break
    case "Message":
      fields.message = text
      break
    case "Region":
      fields.region = text
      break
  }
}

const setEntryField = (listing: ListingScan, parent: string | undefined, name: string, text: string): void => {
  const active = listing.active
  if (active === undefined) return
  if (parent === "Contents") {
    switch (name) {
      case "Key":
        active.key = text
        break
      case "LastModified":
        active.lastModified = text
        break
      case "ETag":
        active.etag = text
        break
      case "Size":
        active.size = text
        break
      case "StorageClass":
        active.storageClass = text
        break
    }
  } else if (parent === "CommonPrefixes" && name === "Prefix") {
    active.prefix = text
  }
}

/** Pure iterative scanner. Undefined means the document is not the XML S3 defines. */
const scanDocument = (text: string, listing?: ListingScan): XmlNode | ListingScan | undefined => {
  const first = text.length > 0 ? text.charCodeAt(0) : 0
  const source = first === 0xfeff || isWhitespace(first) ? text.trimStart() : text
  if (InvalidXmlChar.test(source)) return undefined
  const length = source.length
  let index = 0
  const openNodes: OpenNode[] = []
  const openRawNames: string[] = []
  const openLocalNames: string[] = []
  let root: OpenNode | undefined
  let sawRoot = false
  let closed = false

  while (index < length) {
    const lt = source.charCodeAt(index) === 0x3c ? index : source.indexOf("<", index)
    const textEnd = lt < 0 ? length : lt
    if (textEnd > index) {
      const raw = source.slice(index, textEnd)
      if (openRawNames.length === 0) {
        if (!isOnlyWhitespace(raw)) return undefined
      } else {
        const decoded = decodeText(raw)
        if (decoded === undefined) return undefined
        if (decoded !== "") {
          if (listing !== undefined) {
            const last = listing.text.length - 1
            if (last >= 0) {
              const previous = listing.text[last] ?? ""
              listing.text[last] = previous === "" ? decoded : previous + decoded
            }
          } else {
            const current = openNodes[openNodes.length - 1]
            if (current === undefined) return undefined
            current.text = current.text === "" ? decoded : current.text + decoded
          }
        }
      }
    }
    if (lt < 0) break
    index = lt
    const marker = index + 1 < length ? source.charCodeAt(index + 1) : -1

    if (marker === 0x2f) {
      // End tag. The name must equal the open one, which was already validated.
      const nameStart = index + 2
      const currentRaw = openRawNames[openRawNames.length - 1]
      if (currentRaw === undefined || !source.startsWith(currentRaw, nameStart)) return undefined
      let cursor = nameStart + currentRaw.length
      if (source.charCodeAt(cursor) === 0x3e) {
        cursor++
      } else {
        while (cursor < length && isWhitespace(source.charCodeAt(cursor))) cursor++
        if (cursor >= length || source.charCodeAt(cursor) !== 0x3e) return undefined
        cursor++
      }
      if (listing !== undefined) {
        const openLength = openRawNames.length
        const localName = openLocalNames.pop() ?? ""
        openRawNames.pop()
        const text = listing.text.pop() ?? ""
        if (openRawNames.length === 0) closed = true
        if (openLength === 2) {
          if (listing.rootName === "ListBucketResult" && localName === "Contents") {
            listing.contents.push(listing.active ?? {})
            listing.active = undefined
          } else if (listing.rootName === "ListBucketResult" && localName === "CommonPrefixes") {
            listing.prefixes.push(listing.active ?? {})
            listing.active = undefined
          } else if (text !== "") {
            setListingField(listing.fields, localName, text)
          }
        } else if (openLength === 3 && text !== "") {
          setEntryField(listing, openLocalNames[openLocalNames.length - 1], localName, text)
        }
      } else {
        openNodes.pop()
        openRawNames.pop()
        if (openRawNames.length === 0) closed = true
      }
      index = cursor
      continue
    }

    if (marker === 0x3f) {
      // XML declaration or processing instruction.
      const end = source.indexOf("?>", index + 2)
      if (end < 0) return undefined
      const inner = source.slice(index + 2, end)
      if (inner.length === 0) return undefined
      let targetEnd = 0
      while (targetEnd < inner.length && !isWhitespace(inner.charCodeAt(targetEnd))) targetEnd++
      const target = inner.slice(0, targetEnd)
      if (target.toLowerCase() === "xml") {
        if (index !== 0 || !XmlDeclaration.test(inner)) return undefined
      } else {
        if (!isNameStart(target.charCodeAt(0))) return undefined
        for (let at = 1; at < target.length; at++) {
          if (!isNameChar(target.charCodeAt(at))) return undefined
        }
      }
      index = end + 2
      continue
    }

    if (marker === 0x21) {
      if (source.startsWith("<!--", index)) {
        const end = source.indexOf("-->", index + 4)
        if (end < 0) return undefined
        const body = source.slice(index + 4, end)
        if (body.includes("--")) return undefined
        index = end + 3
        continue
      }
      if (source.startsWith("<![CDATA[", index)) {
        if (openRawNames.length === 0) return undefined
        const end = source.indexOf("]]>", index + 9)
        if (end < 0) return undefined
        const body = normalizeNewlines(source.slice(index + 9, end))
        if (listing !== undefined) {
          const last = listing.text.length - 1
          if (last >= 0) {
            const previous = listing.text[last] ?? ""
            listing.text[last] = previous === "" ? body : previous + body
          }
        } else {
          const current = openNodes[openNodes.length - 1]
          if (current === undefined) return undefined
          current.text = current.text === "" ? body : current.text + body
        }
        index = end + 3
        continue
      }
      // DOCTYPE and every other markup declaration are refused.
      return undefined
    }

    // Start tag.
    if (openRawNames.length === 0) {
      if (sawRoot || closed) return undefined
      sawRoot = true
    }
    const nameStart = index + 1
    if (nameStart >= length || !isNameStart(source.charCodeAt(nameStart))) return undefined
    let cursor = nameStart + 1
    let colon = source.charCodeAt(nameStart) === 0x3a ? nameStart : -1
    while (cursor < length) {
      const at = source.charCodeAt(cursor)
      if (!isNameChar(at)) break
      if (at === 0x3a) colon = cursor
      cursor++
    }
    let selfClosing = false
    let tagEnd: number
    if (source.charCodeAt(cursor) === 0x3e) {
      tagEnd = cursor
    } else {
      let attrNames: Set<string> | undefined
      let at = cursor
      while (true) {
        while (at < length && isWhitespace(source.charCodeAt(at))) at++
        if (at >= length) return undefined
        const value = source.charCodeAt(at)
        if (value === 0x3e) {
          tagEnd = at
          break
        }
        if (value === 0x2f) {
          if (at + 1 >= length || source.charCodeAt(at + 1) !== 0x3e) return undefined
          selfClosing = true
          tagEnd = at + 1
          break
        }
        if (!isNameStart(value)) return undefined
        const attrStart = at
        at++
        while (at < length && isNameChar(source.charCodeAt(at))) at++
        const attrName = source.slice(attrStart, at)
        while (at < length && isWhitespace(source.charCodeAt(at))) at++
        if (at >= length || source.charCodeAt(at) !== 0x3d) return undefined
        at++
        while (at < length && isWhitespace(source.charCodeAt(at))) at++
        if (at >= length) return undefined
        const quote = source.charCodeAt(at)
        if (quote !== 0x22 && quote !== 0x27) return undefined
        at++
        while (at < length) {
          const inner = source.charCodeAt(at)
          if (inner === quote) break
          if (inner === 0x3c) return undefined
          if (inner === 0x26) {
            const reference = decodeEntity(source, at)
            if (reference === undefined) return undefined
            at = reference.next
            continue
          }
          if (!isValidXmlChar(inner)) return undefined
          at++
        }
        if (at >= length) return undefined
        at++
        if (attrNames === undefined) attrNames = new Set([attrName])
        else {
          if (attrNames.has(attrName)) return undefined
          attrNames.add(attrName)
        }
        if (at < length) {
          const following = source.charCodeAt(at)
          if (!isWhitespace(following) && following !== 0x3e && following !== 0x2f) return undefined
        }
      }
    }
    const rawName = source.slice(nameStart, cursor)
    const name = colon < 0 ? rawName : rawName.slice(colon - nameStart + 1)
    if (listing !== undefined) {
      if (!selfClosing) {
        if (openRawNames.length === 0) listing.rootName = name
        else if (
          openRawNames.length === 1 &&
          listing.rootName === "ListBucketResult" &&
          (name === "Contents" || name === "CommonPrefixes")
        ) {
          listing.active = {}
        }
        openRawNames.push(rawName)
        openLocalNames.push(name)
        listing.text.push("")
      } else if (openRawNames.length === 0) {
        listing.rootName = name
        closed = true
      } else if (openRawNames.length === 1 && listing.rootName === "ListBucketResult") {
        if (name === "Contents") listing.contents.push({})
        else if (name === "CommonPrefixes") listing.prefixes.push({})
      }
    } else {
      const node: OpenNode = { name, text: "", child: NoChild }
      const parent = openNodes[openNodes.length - 1]
      if (parent === undefined) {
        root = node
      } else if (parent.child === NoChild) {
        parent.child = [node]
      } else {
        parent.child.push(node)
      }
      if (!selfClosing) {
        openNodes.push(node)
        openRawNames.push(rawName)
      } else if (parent === undefined) {
        closed = true
      }
    }
    index = tagEnd + 1
  }

  if (!sawRoot || !closed || openRawNames.length !== 0) return undefined
  if (listing !== undefined) return listing
  if (openNodes.length !== 0 || root === undefined) return undefined
  return root
}

const scanTree = (text: string): XmlNode | undefined => {
  const result = scanDocument(text)
  return result !== undefined && "child" in result ? result : undefined
}

const simpleOpenName = (source: string, length: number, index: number): string | undefined => {
  const start = index + 1
  if (start >= length) return undefined
  const first = source.charCodeAt(start)
  if (first === 0x3a || !isNameStart(first)) return undefined
  let at = start + 1
  while (at < length) {
    const code = source.charCodeAt(at)
    if (!isNameChar(code)) break
    if (code === 0x3a) return undefined
    at++
  }
  if (at >= length || source.charCodeAt(at) !== 0x3e) return undefined
  return source.slice(start, at)
}

const matchesClose = (source: string, index: number, name: string): boolean =>
  source.charCodeAt(index) === 0x3c &&
  source.charCodeAt(index + 1) === 0x2f &&
  source.startsWith(name, index + 2) &&
  source.charCodeAt(index + 2 + name.length) === 0x3e

const rootTagAfter = (source: string, start: number, length: number): number | undefined => {
  let at = start
  while (at < length && isWhitespace(source.charCodeAt(at))) at++
  if (at >= length) return undefined
  if (source.charCodeAt(at) === 0x3e) return at + 1
  if (source.charCodeAt(at) === 0x2f) return undefined
  let attrNames: Set<string> | undefined
  while (true) {
    while (at < length && isWhitespace(source.charCodeAt(at))) at++
    if (at >= length) return undefined
    const value = source.charCodeAt(at)
    if (value === 0x3e) return at + 1
    if (!isNameStart(value)) return undefined
    const attrStart = at
    at++
    while (at < length && isNameChar(source.charCodeAt(at))) at++
    const attrName = source.slice(attrStart, at)
    while (at < length && isWhitespace(source.charCodeAt(at))) at++
    if (at >= length || source.charCodeAt(at) !== 0x3d) return undefined
    at++
    while (at < length && isWhitespace(source.charCodeAt(at))) at++
    if (at >= length) return undefined
    const quote = source.charCodeAt(at)
    if (quote !== 0x22 && quote !== 0x27) return undefined
    at++
    while (at < length) {
      const inner = source.charCodeAt(at)
      if (inner === quote) break
      if (inner === 0x3c) return undefined
      if (inner === 0x26) {
        const reference = decodeEntity(source, at)
        if (reference === undefined) return undefined
        at = reference.next
        continue
      }
      if (!isValidXmlChar(inner)) return undefined
      at++
    }
    if (at >= length) return undefined
    at++
    if (attrNames === undefined) attrNames = new Set([attrName])
    else {
      if (attrNames.has(attrName)) return undefined
      attrNames.add(attrName)
    }
    if (at < length) {
      const following = source.charCodeAt(at)
      if (!isWhitespace(following) && following !== 0x3e) return undefined
    }
  }
}

/** Fast path for the compact, attribute-free body S3 itself writes. Anything unusual falls back to the general scanner. */
const scanSimpleListing = (text: string): ListingScan | undefined => {
  const first = text.length > 0 ? text.charCodeAt(0) : 0
  const source = first === 0xfeff || isWhitespace(first) ? text.trimStart() : text
  if (InvalidXmlChar.test(source)) return undefined
  const length = source.length
  let index = 0
  if (source.startsWith("<?xml", index)) {
    if (index + 5 >= length || !isWhitespace(source.charCodeAt(index + 5))) return undefined
    const end = source.indexOf("?>", index + 5)
    if (end < 0 || !XmlDeclaration.test(source.slice(index + 2, end))) return undefined
    index = end + 2
    while (index < length && isWhitespace(source.charCodeAt(index))) index++
  }
  const rootOpen = "<ListBucketResult"
  if (!source.startsWith(rootOpen, index)) return undefined
  const afterName = index + rootOpen.length
  if (afterName >= length) return undefined
  const next = source.charCodeAt(afterName)
  if (next !== 0x3e && !isWhitespace(next)) return undefined
  const afterRoot = rootTagAfter(source, afterName, length)
  if (afterRoot === undefined) return undefined
  index = afterRoot
  const fields: ListingFields = {}
  const contents: RawEntry[] = []
  const prefixes: RawEntry[] = []
  while (true) {
    while (index < length && isWhitespace(source.charCodeAt(index))) index++
    if (index >= length || source.charCodeAt(index) !== 0x3c) return undefined
    if (source.charCodeAt(index + 1) === 0x2f) {
      if (!source.startsWith("</ListBucketResult", index)) return undefined
      let at = index + 2 + "ListBucketResult".length
      while (at < length && isWhitespace(source.charCodeAt(at))) at++
      if (source.charCodeAt(at) !== 0x3e) return undefined
      index = at + 1
      break
    }
    let name: string
    if (source.startsWith("<Contents>", index)) {
      name = "Contents"
      index += 10
    } else if (source.startsWith("<CommonPrefixes>", index)) {
      name = "CommonPrefixes"
      index += 16
    } else {
      const headerName = simpleOpenName(source, length, index)
      if (headerName === undefined) return undefined
      index += headerName.length + 2
      const close = source.indexOf("<", index)
      if (close < 0 || !matchesClose(source, close, headerName)) return undefined
      const text = decodeText(source.slice(index, close))
      if (text === undefined) return undefined
      if (text !== "") setListingField(fields, headerName, text)
      index = close + headerName.length + 3
      continue
    }
    {
      const row: RawEntry = {}
      const closing = name === "Contents" ? "</Contents>" : "</CommonPrefixes>"
      while (true) {
        while (index < length && isWhitespace(source.charCodeAt(index))) index++
        if (index >= length || source.charCodeAt(index) !== 0x3c) return undefined
        if (source.charCodeAt(index + 1) === 0x2f) {
          if (!source.startsWith(closing, index)) return undefined
          index += closing.length
          break
        }
        let open: string
        let closeTag: string
        let target: "key" | "lastModified" | "etag" | "size" | "storageClass" | "prefix"
        const first = source.charCodeAt(index + 1)
        if (name === "Contents") {
          if (first === 0x4b && source.startsWith("<Key>", index)) {
            open = "<Key>"
            closeTag = "</Key>"
            target = "key"
          } else if (first === 0x4c && source.startsWith("<LastModified>", index)) {
            open = "<LastModified>"
            closeTag = "</LastModified>"
            target = "lastModified"
          } else if (first === 0x45 && source.startsWith("<ETag>", index)) {
            open = "<ETag>"
            closeTag = "</ETag>"
            target = "etag"
          } else if (first === 0x53 && source.startsWith("<Size>", index)) {
            open = "<Size>"
            closeTag = "</Size>"
            target = "size"
          } else if (first === 0x53 && source.startsWith("<StorageClass>", index)) {
            open = "<StorageClass>"
            closeTag = "</StorageClass>"
            target = "storageClass"
          } else return undefined
        } else if (first === 0x50 && source.startsWith("<Prefix>", index)) {
          open = "<Prefix>"
          closeTag = "</Prefix>"
          target = "prefix"
        } else return undefined
        const contentStart = index + open.length
        const close = source.indexOf("<", contentStart)
        if (close < 0 || !source.startsWith(closeTag, close)) return undefined
        const text = decodeText(source.slice(contentStart, close))
        if (text === undefined) return undefined
        if (text !== "") {
          switch (target) {
            case "key":
              row.key = text
              break
            case "lastModified":
              row.lastModified = text
              break
            case "etag":
              row.etag = text
              break
            case "size":
              row.size = text
              break
            case "storageClass":
              row.storageClass = text
              break
            case "prefix":
              row.prefix = text
              break
          }
        }
        index = close + closeTag.length
      }
      if (name === "Contents") contents.push(row)
      else prefixes.push(row)
    }
  }
  while (index < length && isWhitespace(source.charCodeAt(index))) index++
  if (index !== length) return undefined
  return { rootName: "ListBucketResult", fields, contents, prefixes, active: undefined, text: [] }
}

const scanListing = (text: string): ListingScan | undefined => {
  const simple = scanSimpleListing(text)
  if (simple !== undefined) return simple
  const state: ListingScan = {
    rootName: undefined,
    fields: {},
    contents: [],
    prefixes: [],
    active: undefined,
    text: []
  }
  const result = scanDocument(text, state)
  return result === undefined ? undefined : state
}

/** Parses a whole response. S3 may send whitespace first to keep a slow answer alive. */
export const ReadXml = Effect.fnUntraced(function* (text: string) {
  const root = scanTree(text)
  if (root === undefined) return yield* new XmlFault({ detail: "malformed XML" })
  return root
})

/** Child elements by name. An empty element counts as absent. */
const fieldOf = ({ child }: XmlNode): Readonly<Record<string, string>> =>
  Object.fromEntries(child.filter(({ text }) => text !== "").map(({ name, text }) => [name, text]))

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, node: XmlNode) =>
  Schema.decodeEffect(schema)(fieldOf(node)).pipe(
    Effect.mapError(() => new XmlFault({ detail: `unreadable ${node.name}` }))
  )

const expectRoot = ({ name }: XmlNode, expected: string) =>
  name === expected ? Effect.void : Effect.fail(new XmlFault({ detail: `expected ${expected}` }))

const number = Schema.FiniteFromString.pipe(Schema.decodeTo(Count))
const epoch = Schema.DateTimeUtcFromString
const flag = Schema.optionalKey(Schema.String)

/** HEAD always quotes an ETag. Quoting it everywhere keeps the two comparable. */
export const QuoteEtag = (etag: string): string => (etag.charCodeAt(etag.length - 1) === 0x22 ? etag : `"${etag}"`)

const listField = Schema.Struct({ EncodingType: flag, IsTruncated: flag, NextContinuationToken: flag })
const partField = Schema.Struct({ PartNumber: number, ETag: Schema.String, Size: number })
const partListField = Schema.Struct({ IsTruncated: flag, NextPartNumberMarker: Schema.optionalKey(number) })
const bucketField = Schema.Struct({ Name: BucketName, CreationDate: Schema.optionalKey(epoch) })
const failureField = Schema.Struct({ Code: flag, Message: flag, Region: flag })

const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

const digitsAt = (text: string, start: number, end: number): number | undefined => {
  let value = 0
  for (let at = start; at < end; at++) {
    const code = text.charCodeAt(at)
    if (code < 0x30 || code > 0x39) return undefined
    value = value * 10 + (code - 0x30)
  }
  return value
}

const epochMillis = (text: string): number | undefined => {
  if (
    text.length === 24 &&
    text.charCodeAt(4) === 0x2d &&
    text.charCodeAt(7) === 0x2d &&
    text.charCodeAt(10) === 0x54 &&
    text.charCodeAt(13) === 0x3a &&
    text.charCodeAt(16) === 0x3a &&
    text.charCodeAt(19) === 0x2e &&
    text.charCodeAt(23) === 0x5a
  ) {
    const year = digitsAt(text, 0, 4)
    const month = digitsAt(text, 5, 7)
    const day = digitsAt(text, 8, 10)
    const hour = digitsAt(text, 11, 13)
    const minute = digitsAt(text, 14, 16)
    const second = digitsAt(text, 17, 19)
    const milli = digitsAt(text, 20, 23)
    if (
      year !== undefined &&
      month !== undefined &&
      day !== undefined &&
      hour !== undefined &&
      minute !== undefined &&
      second !== undefined &&
      milli !== undefined &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59
    ) {
      return Date.UTC(year, month - 1, day, hour, minute, second, milli)
    }
  }
  if (isoUtc.test(text)) {
    const value = Date.parse(text)
    return Number.isNaN(value) ? undefined : value
  }
  try {
    return Schema.decodeSync(epoch)(text).epochMilliseconds
  } catch {
    return undefined
  }
}

const sizeOf = (text: string): number | undefined => {
  if (text.length > 0 && text.length <= 16) {
    let value = 0
    let digits = true
    for (let at = 0; at < text.length; at++) {
      const code = text.charCodeAt(at)
      if (code < 0x30 || code > 0x39) {
        digits = false
        break
      }
      value = value * 10 + (code - 0x30)
    }
    if (digits && Number.isSafeInteger(value)) return value
  }
  try {
    return Schema.decodeSync(number)(text)
  } catch {
    return undefined
  }
}

const childOf = (node: XmlNode, name: string) => node.child.filter((child) => child.name === name)

interface ObjectListing {
  readonly object: ReadonlyArray<ObjectEntry>
  readonly folder: ReadonlyArray<ObjectKey>
  readonly cursor: Option.Option<string>
}

/** A parsed listing page, or the error document a 200 response may carry instead. */
export type ListingDocument =
  | { readonly _tag: "Error"; readonly failure: XmlFailure }
  | { readonly _tag: "Listing"; readonly page: ObjectListing }

const buildListing = (
  encodingType: string | undefined,
  isTruncated: string | undefined,
  nextContinuationToken: string | undefined,
  contents: ReadonlyArray<RawEntry>,
  prefixes: ReadonlyArray<RawEntry>
): ObjectListing | string => {
  // Without the echo the provider ignored `encoding-type`, and a `%` in a key is just a character.
  const canonicalKey = encodingType === "url" ? CanonicalObjectKey : EncodedObjectKey
  if (isTruncated !== "true" && isTruncated !== "false") return "a listing without a clear IsTruncated"
  if (isTruncated === "true" && nextContinuationToken === undefined) {
    return "a truncated listing without a cursor"
  }
  const object: ObjectEntry[] = []
  let lastStorageClass: string | undefined
  let lastStorageOption: Option.Option<string> = Option.none()
  let lastTimeText: string | undefined
  let lastTimeEpoch: number | undefined
  for (const fields of contents) {
    const { key: keyText, lastModified, etag, size: sizeText, storageClass } = fields
    if (keyText === undefined || lastModified === undefined || etag === undefined || sizeText === undefined) {
      return "unreadable Contents"
    }
    const modifiedEpoch = lastModified === lastTimeText ? lastTimeEpoch : epochMillis(lastModified)
    if (modifiedEpoch === undefined) return "unreadable Contents"
    if (lastModified !== lastTimeText) {
      lastTimeText = lastModified
      lastTimeEpoch = modifiedEpoch
    }
    const size = sizeOf(sizeText)
    if (size === undefined) return "unreadable Contents"
    const decoded = canonicalKey(keyText)
    if (decoded === undefined) return "unreadable key"
    let storageOption: Option.Option<string>
    if (storageClass === undefined) storageOption = Option.none()
    else if (storageClass === lastStorageClass) storageOption = lastStorageOption
    else {
      storageOption = Option.some(storageClass)
      lastStorageClass = storageClass
      lastStorageOption = storageOption
    }
    object.push({
      key: decoded,
      size,
      etag: etag.charCodeAt(etag.length - 1) === 0x22 ? etag : `"${etag}"`,
      modifiedEpoch,
      storageClass: storageOption
    })
  }
  const folder: ObjectKey[] = []
  for (const fields of prefixes) {
    if (fields.prefix === undefined) return "unreadable CommonPrefixes"
    const decoded = canonicalKey(fields.prefix)
    if (decoded === undefined) return "unreadable key"
    folder.push(decoded)
  }
  return {
    object,
    folder,
    cursor: isTruncated === "true" ? Option.fromUndefinedOr(nextContinuationToken) : Option.none<string>()
  }
}

export const DecodeObjectList = Effect.fnUntraced(function* (root: XmlNode) {
  yield* expectRoot(root, "ListBucketResult")
  const { EncodingType, IsTruncated, NextContinuationToken } = yield* decode(listField, root)
  const contents: RawEntry[] = []
  for (const node of root.child) {
    if (node.name !== "Contents") continue
    let key: string | undefined
    let lastModified: string | undefined
    let etag: string | undefined
    let size: string | undefined
    let storageClass: string | undefined
    for (const field of node.child) {
      if (field.text === "") continue
      switch (field.name) {
        case "Key":
          key = field.text
          break
        case "LastModified":
          lastModified = field.text
          break
        case "ETag":
          etag = field.text
          break
        case "Size":
          size = field.text
          break
        case "StorageClass":
          storageClass = field.text
          break
      }
    }
    contents.push({ key, lastModified, etag, size, storageClass })
  }
  const prefixes: RawEntry[] = []
  for (const node of root.child) {
    if (node.name !== "CommonPrefixes") continue
    let prefix: string | undefined
    for (const field of node.child) {
      if (field.name === "Prefix" && field.text !== "") prefix = field.text
    }
    prefixes.push({ prefix })
  }
  const listing = buildListing(EncodingType, IsTruncated, NextContinuationToken, contents, prefixes)
  if (typeof listing === "string") return yield* new XmlFault({ detail: listing })
  return listing
})

/** Reads a listing or error document in one scanner pass, for the S3 list request path. */
export const DecodeListingDocument = Effect.fnUntraced(function* (text: string) {
  const listing = scanListing(text)
  if (listing === undefined) return yield* new XmlFault({ detail: "malformed XML" })
  const { fields } = listing
  if (listing.rootName === "Error") {
    const failure: XmlFailure = {
      ...(fields.code === undefined ? {} : { code: fields.code.trim() }),
      ...(fields.message === undefined ? {} : { message: fields.message.trim() }),
      ...(fields.region === undefined ? {} : { region: fields.region.trim() })
    }
    return { _tag: "Error" as const, failure }
  }
  if (listing.rootName !== "ListBucketResult") return yield* new XmlFault({ detail: "expected ListBucketResult" })
  const page = buildListing(
    fields.encodingType,
    fields.isTruncated,
    fields.nextContinuationToken,
    listing.contents,
    listing.prefixes
  )
  if (typeof page === "string") return yield* new XmlFault({ detail: page })
  return { _tag: "Listing" as const, page }
})

export const DecodeBucketList = Effect.fnUntraced(function* (root: XmlNode) {
  yield* expectRoot(root, "ListAllMyBucketsResult")
  const bucket = childOf(root, "Buckets").flatMap((node) => childOf(node, "Bucket"))
  return yield* Effect.forEach(bucket, (node) =>
    Effect.map(decode(bucketField, node), ({ CreationDate, Name }) => ({
      name: Name,
      createdEpoch: Option.map(Option.fromUndefinedOr(CreationDate), (date) => date.epochMilliseconds)
    }))
  )
})

/** One page of parts, and the marker that asks for the next one. */
export const DecodePartList = Effect.fnUntraced(function* (root: XmlNode) {
  yield* expectRoot(root, "ListPartsResult")
  const { IsTruncated, NextPartNumberMarker } = yield* decode(partListField, root)
  if (IsTruncated === "true" && NextPartNumberMarker === undefined) {
    return yield* new XmlFault({ detail: "a truncated part list without a marker" })
  }
  const part: ReadonlyArray<UploadedPart> = yield* Effect.forEach(childOf(root, "Part"), (node) =>
    Effect.map(decode(partField, node), ({ ETag, PartNumber, Size }) => ({
      number: PartNumber,
      etag: QuoteEtag(ETag),
      size: Size
    }))
  )
  return { part, next: IsTruncated === "true" ? Option.fromUndefinedOr(NextPartNumberMarker) : Option.none<number>() }
})

export interface XmlFailure {
  readonly code?: string
  readonly message?: string
  readonly region?: string
}

/** The provider's error code, message and region hint. None when the document is not an error. */
export const DecodeFailure = (root: XmlNode): Option.Option<XmlFailure> => {
  if (root.name !== "Error") return Option.none()
  return Option.map(Schema.decodeOption(failureField)(fieldOf(root)), ({ Code, Message, Region }) => ({
    ...(Code === undefined ? {} : { code: Code.trim() }),
    ...(Message === undefined ? {} : { message: Message.trim() }),
    ...(Region === undefined ? {} : { region: Region.trim() })
  }))
}

/** One required value of a success element. A 200 alone does not prove that a copy or completion worked. */
export const DecodeText = Effect.fnUntraced(function* (root: XmlNode, name: string, field: string) {
  yield* expectRoot(root, name)
  const text = fieldOf(root)[field]?.trim()
  return text ? text : yield* new XmlFault({ detail: `${name} without ${field}` })
})

const element = (name: string, children: ReadonlyArray<Xml.Element | string>): Xml.Element => ({
  name,
  attributes: {},
  children
})

export const EncodeComplete = (part: ReadonlyArray<UploadedPart>) => {
  const body = part.map(({ etag, number }) =>
    element("Part", [element("PartNumber", [`${number}`]), element("ETag", [etag])])
  )
  const root = { ...element("CompleteMultipartUpload", body), attributes: { xmlns: Namespace } }
  return Stream.fromIterable(Xml.toEvents(root)).pipe(
    Stream.pipeThroughChannel(Xml.encodeString()),
    Stream.mkString,
    Effect.mapError(() => new XmlFault({ detail: "unwritable part list" }))
  )
}
