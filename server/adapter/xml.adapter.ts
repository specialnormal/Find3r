import { Effect, Option, Schema, Stream } from "effect"
import { Xml } from "effect/encoding"

import { BucketName, CanonicalKey, EncodeKey, ObjectKey } from "@/shared/dto/key.dto"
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
  readonly child: OpenNode[]
}

/** Parses a whole response. S3 may send whitespace first to keep a slow answer alive. */
export const ReadXml = Effect.fnUntraced(function* (text: string) {
  const top: OpenNode = { name: "", text: "", child: [] }
  const open = [top]
  yield* Stream.make(text.trimStart()).pipe(
    Stream.pipeThroughChannel(Xml.decodeString()),
    Stream.runForEach((event) =>
      Effect.sync(() => {
        const parent = open.at(-1) ?? top
        if (event._tag === "Text") parent.text += event.text
        if (event._tag === "EndElement") open.pop()
        if (event._tag !== "StartElement") return
        const node: OpenNode = { name: event.name.replace(/^.*:/, ""), text: "", child: [] }
        parent.child.push(node)
        open.push(node)
      })
    ),
    Effect.mapError(() => new XmlFault({ detail: "malformed XML" }))
  )
  const root: XmlNode | undefined = top.child[0]
  return root ?? (yield* new XmlFault({ detail: "empty document" }))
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
export const QuoteEtag = (etag: string): string => (etag.endsWith('"') ? etag : `"${etag}"`)

const entryField = Schema.Struct({
  Key: Schema.String,
  LastModified: epoch,
  ETag: Schema.String,
  Size: number,
  StorageClass: Schema.optionalKey(Schema.String)
})
const prefixField = Schema.Struct({ Prefix: Schema.String })
const listField = Schema.Struct({ EncodingType: flag, IsTruncated: flag, NextContinuationToken: flag })
const partField = Schema.Struct({ PartNumber: number, ETag: Schema.String, Size: number })
const partListField = Schema.Struct({ IsTruncated: flag, NextPartNumberMarker: Schema.optionalKey(number) })
const bucketField = Schema.Struct({ Name: BucketName, CreationDate: Schema.optionalKey(epoch) })
const failureField = Schema.Struct({ Code: flag, Message: flag, Region: flag })

const childOf = (node: XmlNode, name: string) => node.child.filter((child) => child.name === name)

const key = (wire: string) =>
  Schema.decodeEffect(ObjectKey)(wire).pipe(Effect.mapError(() => new XmlFault({ detail: "unreadable key" })))

export const DecodeObjectList = Effect.fnUntraced(function* (root: XmlNode) {
  yield* expectRoot(root, "ListBucketResult")
  const { EncodingType, IsTruncated, NextContinuationToken } = yield* decode(listField, root)
  // Without the echo the provider ignored `encoding-type`, and a `%` in a key is just a character.
  const canonical = EncodingType === "url" ? CanonicalKey : EncodeKey
  if (IsTruncated !== "true" && IsTruncated !== "false") {
    return yield* new XmlFault({ detail: "a listing without a clear IsTruncated" })
  }
  if (IsTruncated === "true" && NextContinuationToken === undefined) {
    return yield* new XmlFault({ detail: "a truncated listing without a cursor" })
  }
  const object: ReadonlyArray<ObjectEntry> = yield* Effect.forEach(
    childOf(root, "Contents"),
    Effect.fnUntraced(function* (node) {
      const field = yield* decode(entryField, node)
      return {
        key: yield* key(canonical(field.Key)),
        size: field.Size,
        etag: QuoteEtag(field.ETag),
        modifiedEpoch: field.LastModified.epochMilliseconds,
        storageClass: Option.fromUndefinedOr(field.StorageClass)
      }
    })
  )
  const folder = yield* Effect.forEach(childOf(root, "CommonPrefixes"), (node) =>
    Effect.flatMap(decode(prefixField, node), ({ Prefix }) => key(canonical(Prefix)))
  )
  return {
    object,
    folder,
    cursor: IsTruncated === "true" ? Option.fromUndefinedOr(NextContinuationToken) : Option.none<string>()
  }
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
