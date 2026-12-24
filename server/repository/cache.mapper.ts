import { Effect, Schema } from "effect"

import { BucketName, type ObjectKey } from "@/shared/dto/key.dto"
import { Count } from "@/shared/dto/number.dto"

/** One row of a folder as the provider gave it. */
export interface ListingCopyRow {
  readonly key: ObjectKey
  readonly folder: boolean
  readonly size: number
  readonly epoch: number
  readonly etag: string
}

/** A remote's buckets as they were listed once, in the order in which they are shown. */
export const BucketCopy = Schema.Struct({
  bucket: Schema.Array(Schema.Struct({ name: BucketName, epoch: Schema.NullOr(Schema.Finite) }))
})
export interface BucketCopy extends Schema.Schema.Type<typeof BucketCopy> {}
const BucketText = Schema.fromJsonString(BucketCopy)

/** A folder as it was read once, in the order in which the provider gave it. */
export interface ListingCopy {
  /** When it was read, in milliseconds. */
  readonly seen: number
  /** Keys that were read, which is more than the rows when markers were left out. */
  readonly read: number
  /** The provider had no more. */
  readonly complete: boolean
  readonly row: ReadonlyArray<ListingCopyRow>
}

const Head = Schema.Struct({ seen: Schema.Int, read: Count, complete: Schema.Boolean })

/**
 * A column of many values, looked at in one go. A schema for each value took nine seconds for the 100,000 rows of a large
 * folder. The seal has shown already that Find3r wrote this, so only the kind of value is checked.
 */
const columnOf = <A>(isValue: (value: unknown) => value is A) =>
  Schema.declare((value: unknown): value is ReadonlyArray<A> => Array.isArray(value) && value.every(isValue))
const isNumber = (value: unknown) => typeof value === "number"

/** Rows by column, which is also smaller than one object for each. */
const Part = Schema.Struct({
  key: columnOf((value): value is ObjectKey => typeof value === "string"),
  /** Null for a folder. */
  size: columnOf((value): value is number | null => value === null || isNumber(value)),
  epoch: columnOf(isNumber),
  etag: columnOf((value) => typeof value === "string")
})
const HeadText = Schema.fromJsonString(Head)
const PartText = Schema.fromJsonString(Part)

/** Rows handled between two turns of the event loop. */
const slice = 2_048
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

/** The bytes of a preview, and the version of the object that they belong to. */
export interface PreviewCopy {
  readonly version: string
  readonly byte: Uint8Array
}
const VersionLine = Schema.fromJsonString(Schema.String)
const lineBreak = 10

/** One line for the version, then the bytes as they are. */
export const EncodePreview = ({ byte, version }: PreviewCopy) =>
  Effect.map(Schema.encodeEffect(VersionLine)(version), (text) => {
    const line = encoder.encode(`${text}\n`)
    const all = new Uint8Array(line.length + byte.length)
    all.set(line)
    all.set(byte, line.length)
    return all
  })
export const DecodePreview = Effect.fnUntraced(function* (all: Uint8Array) {
  const end = all.indexOf(lineBreak)
  const text = yield* Effect.try(() => decoder.decode(all.subarray(0, end)))
  const copy: PreviewCopy = { version: yield* Schema.decodeEffect(VersionLine)(text), byte: all.subarray(end + 1) }
  return copy
})

export const EncodeBucket = (copy: BucketCopy) =>
  Effect.map(Schema.encodeEffect(BucketText)(copy), (text) => encoder.encode(text))
export const DecodeBucket = (byte: Uint8Array) =>
  Effect.flatMap(
    Effect.try(() => decoder.decode(byte)),
    Schema.decodeEffect(BucketText)
  )

/** One line for the head and one for each part of the rows. JSON has no line break of its own. */
export const EncodeListing = Effect.fnUntraced(function* ({ row, ...head }: ListingCopy) {
  const line = [yield* Schema.encodeEffect(HeadText)(head)]
  for (let start = 0; start < row.length; start += slice) {
    const part = row.slice(start, start + slice)
    line.push(
      yield* Schema.encodeEffect(PartText)({
        key: part.map(({ key }) => key),
        size: part.map(({ folder, size }) => (folder ? null : size)),
        epoch: part.map(({ epoch }) => epoch),
        etag: part.map(({ etag }) => etag)
      })
    )
    yield* Effect.yieldNow
  }
  return encoder.encode(line.join("\n"))
})

export const DecodeListing = Effect.fnUntraced(function* (byte: Uint8Array) {
  const [head = "", ...line] = (yield* Effect.try(() => decoder.decode(byte))).split("\n")
  const row: ListingCopyRow[] = []
  for (const text of line) {
    const { epoch, etag, key, size } = yield* Schema.decodeEffect(PartText)(text)
    key.forEach((one, index) => {
      const length = size[index] ?? null
      row.push({
        key: one,
        folder: length === null,
        size: length ?? 0,
        epoch: epoch[index] ?? 0,
        etag: etag[index] ?? ""
      })
    })
    yield* Effect.yieldNow
  }
  const copy: ListingCopy = { ...(yield* Schema.decodeEffect(HeadText)(head)), row }
  return copy
})
