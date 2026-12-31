import { Exit, Schema } from "effect"
import { Rpc, RpcSerialization } from "effect/rpc"
import { describe, expect, it } from "vitest"

import { ListingLimit, RowKind } from "@/shared/config/listing.config"

import { ListingExpired, RevisionStale } from "./error.dto"
import { FinderRpc } from "./finder.dto"
import { ObjectKey } from "./key.dto"
import { ListingCheck, ListingCheckRequest, ListingWindow, ListingWindowRequest } from "./listing.dto"
import { Row, Selection } from "./object.dto"

const listingId = "00000001-0000-4000-8000-000000000001"
const moment = { epoch: 1767323045, label: "2 Jan 2026, 03:04" }

const objectRow = (index: number) => ({
  kind: RowKind.OBJECT,
  key: `folder/sub/file-${String(index).padStart(5, "0")}.txt`,
  name: `file-${String(index).padStart(5, "0")}.txt`,
  addressable: true,
  size: 1000 + index,
  modified: moment,
  label: "Plain text"
})

const folderRow = (name = "trip") => ({
  kind: RowKind.FOLDER,
  key: `${name}/`,
  name,
  addressable: true
})

const windowOf = (row: ReadonlyArray<unknown>, offset = 0) => ({ listingId, revision: 1, offset, row })

const encode = <S extends Schema.Constraint & { readonly DecodingServices: never; readonly EncodingServices: never }>(
  schema: S,
  value: unknown
) => Schema.encodeUnknownSync(Schema.toCodecJson(schema))(value)
const decode = <S extends Schema.Constraint & { readonly DecodingServices: never; readonly EncodingServices: never }>(
  schema: S,
  value: unknown
) => Schema.decodeUnknownSync(Schema.toCodecJson(schema))(value)

const rejected = (run: () => unknown) => expect(run).toThrow()

describe("ListingWindow fast JSON codec", () => {
  it("keeps the wire bytes and values for 0, 1, 200 and 500 rows", () => {
    for (const count of [0, 1, 200, ListingLimit.WINDOW]) {
      const value = windowOf(Array.from({ length: count }, (_, index) => objectRow(index)))
      const encoded = encode(ListingWindow, value)
      expect(JSON.stringify(encoded)).toBe(JSON.stringify(value))
      expect(decode(ListingWindow, JSON.parse(JSON.stringify(encoded)))).toEqual(value)
    }
  })

  it("keeps folders, Unicode, escaped bytes and non-UTF-8 keys on the wire", () => {
    const value = windowOf([
      folderRow("trip"),
      { ...objectRow(0), key: "%E0%B8%A3%E0%B8%B2%E0%B8%A2%E0%B8%87%E0%B8%B2%E0%B8%99.pdf", name: "รายงาน.pdf" },
      { ...objectRow(1), key: "raw%FFbyte", name: "raw%FFbyte" },
      { ...objectRow(2), key: "a/b%20c.txt", name: "b c.txt", label: "PDF document" },
      { ...objectRow(3), key: "%F0%9F%98%80", name: "😀" }
    ])
    const encoded = encode(ListingWindow, value)
    expect(JSON.stringify(encoded)).toBe(JSON.stringify(value))
    expect(decode(ListingWindow, JSON.parse(JSON.stringify(encoded)))).toEqual(value)
  })

  it("puts fields in schema order and strips fields from another shape", () => {
    const reordered = { row: [folderRow()], offset: 0, revision: 1, listingId }
    expect(JSON.stringify(encode(ListingWindow, reordered))).toBe(
      JSON.stringify({ listingId, revision: 1, offset: 0, row: [folderRow()] })
    )

    const extra = { ...windowOf([{ ...objectRow(0), extra: 1 }], 0), extra: 1 }
    const expected = windowOf([objectRow(0)])
    expect(encode(ListingWindow, extra)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(decode(ListingWindow, extra)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(JSON.stringify(decode(ListingWindow, extra))).toBe(JSON.stringify(expected))
  })

  it("rejects missing fields, wrong types, invalid ranges and bad keys", () => {
    const good = windowOf([objectRow(0)])
    const badRows: unknown[] = [
      { revision: 1, offset: 0, row: [] },
      { ...good, revision: "1" },
      { ...good, revision: 0 },
      { ...good, revision: 1.5 },
      { ...good, offset: -1 },
      { ...good, listingId: "not-a-uuid" },
      { ...good, row: "none" },
      { ...good, row: Array.from({ length: ListingLimit.WINDOW + 1 }, () => objectRow(0)) },
      { ...good, row: [{ ...objectRow(0), name: undefined }] },
      { ...good, row: [{ ...objectRow(0), name: 1 }] },
      { ...good, row: [{ ...objectRow(0), addressable: "yes" }] },
      { ...good, row: [{ ...objectRow(0), size: -1 }] },
      { ...good, row: [{ ...objectRow(0), size: 1.5 }] },
      { ...good, row: [{ ...objectRow(0), modified: { epoch: 1 } }] },
      { ...good, row: [{ ...objectRow(0), modified: { epoch: 1.5, label: "x" } }] },
      { ...good, row: [{ ...objectRow(0), label: 1 }] },
      { ...good, row: [{ ...objectRow(0), kind: "link" }] },
      { ...good, row: [{ ...objectRow(0), key: "a b" }] },
      { ...good, row: [{ ...objectRow(0), key: "%e0%b8%81" }] },
      { ...good, row: [{ ...objectRow(0), key: "%41" }] },
      { ...good, row: [{ ...objectRow(0), key: "ก" }] },
      { ...good, row: [{ ...objectRow(0), key: "" }] },
      { ...good, row: [{ ...objectRow(0), key: "a".repeat(1_025) }] },
      { ...good, row: [{ ...objectRow(0), key: "%FF".repeat(1_025) }] },
      { ...good, row: [{ ...objectRow(0), key: "a".repeat(1_024) }] } // valid control
    ]
    for (const bad of badRows.slice(0, -1)) {
      rejected(() => encode(ListingWindow, bad))
      rejected(() => decode(ListingWindow, bad))
    }
    expect(encode(ListingWindow, badRows.at(-1))).toBeDefined()
    rejected(() => decode(ListingWindow, null))
    rejected(() => decode(ListingWindow, []))
    rejected(() => decode(ListingWindow, { ...good, row: [{ ...objectRow(0), key: "a b" }] }))
    expect(() => decode(ListingWindow, { ...good, row: [{ ...objectRow(0), key: "%FF" }] })).not.toThrow()
    expect(() => decode(ListingWindow, { ...good, listingId: "00000000-0000-0000-0000-000000000000" })).not.toThrow()
  })
})

describe("ListingCheck fast JSON codec", () => {
  it("keeps 0, 1 and 1,000 offsets and rejects 1,001", () => {
    for (const count of [0, 1, 200, ListingLimit.SELECTION]) {
      const value = {
        listingId,
        revision: 1,
        offset: Array.from({ length: count }, (_, index) => (index % 3 === 0 ? null : index)),
        finished: true
      }
      const encoded = encode(ListingCheck, value)
      expect(JSON.stringify(encoded)).toBe(JSON.stringify(value))
      expect(decode(ListingCheck, JSON.parse(JSON.stringify(encoded)))).toEqual(value)
    }
    rejected(() =>
      decode(ListingCheck, {
        listingId,
        revision: 1,
        offset: Array.from({ length: ListingLimit.SELECTION + 1 }, () => null),
        finished: true
      })
    )
    rejected(() => decode(ListingCheck, { listingId, revision: 1, offset: [-1], finished: true }))
    rejected(() => decode(ListingCheck, { listingId, revision: 1, offset: [1.5], finished: true }))
    rejected(() => decode(ListingCheck, { listingId, revision: 1, offset: [null], finished: "yes" }))
    rejected(() => decode(ListingCheck, { listingId, revision: 1, offset: [null] }))
    rejected(() => decode(ListingCheck, { listingId, revision: 0, offset: [null], finished: true }))
  })

  it("strips extra fields in check frames too", () => {
    const extra = { listingId, revision: 1, offset: [null, 2], finished: true, extra: 1 }
    expect(encode(ListingCheck, extra)).toEqual({
      listingId,
      revision: 1,
      offset: [null, 2],
      finished: true
    })
    expect(decode(ListingCheck, extra)).toEqual({
      listingId,
      revision: 1,
      offset: [null, 2],
      finished: true
    })
  })
})

describe("listing request payload fast JSON codecs", () => {
  it("keeps the window request shape and bounds", () => {
    const value = { listingId, revision: 1, offset: 0, limit: ListingLimit.WINDOW }
    expect(JSON.stringify(encode(ListingWindowRequest, value))).toBe(JSON.stringify(value))
    expect(decode(ListingWindowRequest, JSON.parse(JSON.stringify(value)))).toEqual(value)
    expect(encode(ListingWindowRequest, { ...value, limit: 1 })).toEqual({ ...value, limit: 1 })
    expect(encode(ListingWindowRequest, { ...value, extra: 1 })).toEqual(value)
    for (const limit of [0, 501, 1.5, "1"]) rejected(() => decode(ListingWindowRequest, { ...value, limit }))
    rejected(() => decode(ListingWindowRequest, { ...value, offset: -1 }))
    rejected(() => decode(ListingWindowRequest, { ...value, revision: 0 }))
    rejected(() => decode(ListingWindowRequest, { ...value, listingId: "x" }))
  })

  it("keeps up to 1,000 check keys and rejects empty, too many or bad keys", () => {
    const keys = Array.from({ length: ListingLimit.SELECTION }, (_, index) => `folder/key-${index}.txt`)
    const value = { listingId, revision: 1, key: keys }
    expect(JSON.stringify(encode(ListingCheckRequest, value))).toBe(JSON.stringify(value))
    expect(decode(ListingCheckRequest, JSON.parse(JSON.stringify(value)))).toEqual(value)
    expect(decode(ListingCheckRequest, { ...value, key: ["a"] })).toEqual({ ...value, key: ["a"] })
    expect(decode(ListingCheckRequest, { ...value, extra: 1 })).toEqual(value)
    rejected(() => decode(ListingCheckRequest, { ...value, key: [] }))
    rejected(() => decode(ListingCheckRequest, { ...value, key: [...keys, "extra"] }))
    rejected(() => decode(ListingCheckRequest, { ...value, key: ["a b"] }))
    rejected(() => decode(ListingCheckRequest, { ...value, key: ["%41"] }))
    rejected(() => decode(ListingCheckRequest, { ...value, key: [1] }))
    rejected(() => decode(ListingCheckRequest, { ...value, revision: 0 }))
  })
})

describe("Row fast JSON codec", () => {
  it("keeps both row kinds and the tagged-union helpers", () => {
    for (const row of [objectRow(0), folderRow()]) {
      expect(JSON.stringify(encode(Row, row))).toBe(JSON.stringify(row))
      expect(decode(Row, JSON.parse(JSON.stringify(row)))).toEqual(row)
    }
    expect(Row.guards[RowKind.FOLDER](folderRow())).toBe(true)
    expect(Row.guards[RowKind.OBJECT](folderRow())).toBe(false)
    const branded = { ...objectRow(0), key: ObjectKey.make("folder/sub/file-00000.txt") }
    expect(Row.cases.object.make(branded)).toEqual(branded)
    expect(Schema.is(Row)(objectRow(0))).toBe(true)
    expect(Schema.is(Row)({ ...objectRow(0), extra: 1 })).toBe(true)
    expect(decode(Row, { ...objectRow(0), extra: 1 })).toEqual(objectRow(0))
    rejected(() => encode(Row, { ...objectRow(0), key: "a b" }))
    rejected(() => decode(Row, null))
    rejected(() => decode(Row, { kind: RowKind.OBJECT, key: "a.txt", name: "a.txt", addressable: true, size: 1 }))
  })
})

describe("Selection fast JSON codec", () => {
  it("keeps pick and manifest selections including 1,000 keys", () => {
    const keys = Array.from({ length: ListingLimit.SELECTION }, (_, index) => `folder/key-${index}.txt`)
    const pick = { _tag: "Pick", key: keys }
    const manifest = { _tag: "Manifest", manifestId: listingId, except: keys }
    for (const value of [pick, { ...pick, key: ["a"] }, manifest, { ...manifest, except: [] }]) {
      const encoded = encode(Selection, value)
      expect(JSON.stringify(encoded)).toBe(JSON.stringify(value))
      expect(decode(Selection, JSON.parse(JSON.stringify(encoded)))).toEqual(value)
    }
    expect(Selection.cases.Pick.make({ key: [ObjectKey.make("a")] })).toEqual({ _tag: "Pick", key: ["a"] })
    expect(Selection.guards.Pick(pick)).toBe(true)
    expect(decode(Selection, { ...pick, extra: 1 })).toEqual(pick)
    rejected(() => decode(Selection, { _tag: "Pick", key: [] }))
    rejected(() => decode(Selection, { _tag: "Pick", key: [...keys, "extra"] }))
    rejected(() => decode(Selection, { _tag: "Pick", key: ["a b"] }))
    rejected(() => decode(Selection, { _tag: "Pick", key: [1] }))
    rejected(() => decode(Selection, null))
    rejected(() => decode(Selection, { _tag: "Manifest", manifestId: "x", except: [] }))
    rejected(() => decode(Selection, { _tag: "Manifest", manifestId: listingId, except: ["a b"] }))
    rejected(() => decode(Selection, { _tag: "Manifest", manifestId: listingId, except: [...keys, "extra"] }))
    rejected(() => decode(Selection, { _tag: "Other" }))
  })
})

describe("RPC exits with the fast codecs", () => {
  const rpc = () => {
    const found = FinderRpc.requests.get("ListingWindow")
    if (!found) throw new Error("ListingWindow call is missing")
    return found
  }
  const exitCodec = () => Schema.toCodecJson(Rpc.exitSchema(rpc()))

  it("keeps success, typed failure and defect exit frames", () => {
    const value = windowOf([folderRow(), objectRow(0)])
    const exitSchema = Rpc.exitSchema(rpc())
    const success = encode(exitSchema, Exit.succeed(value))
    expect(JSON.stringify(success)).toBe(JSON.stringify({ _tag: "Success", value }))

    const expired = encode(exitSchema, Exit.fail(new ListingExpired({ listingId })))
    expect(JSON.stringify(expired)).toContain('"ListingExpired"')
    const stale = encode(exitSchema, Exit.fail(new RevisionStale({ listingId, current: 2 })))
    expect(JSON.stringify(stale)).toContain('"RevisionStale"')
    const defect = encode(exitSchema, Exit.die(new Error("boom")))
    expect(JSON.stringify(defect)).toContain('"Die"')

    const decoded = decode(exitSchema, JSON.parse(JSON.stringify(success)))
    expect(JSON.stringify(encode(exitSchema, decoded))).toBe(JSON.stringify(success))
    expect(decode(exitSchema, JSON.parse(JSON.stringify(stale)))).toBeDefined()
    expect(decode(exitSchema, JSON.parse(JSON.stringify(defect)))).toBeDefined()
    expect(decode(exitSchema, JSON.parse(JSON.stringify(expired)))).toBeDefined()
  })

  it("rejects malformed payload and malformed frames", () => {
    const broken = { _tag: "Success", value: { ...windowOf([objectRow(0)]), offset: -1 } }
    rejected(() => decode(Rpc.exitSchema(rpc()), broken))
    const parser = RpcSerialization.ndjson.makeUnsafe()
    rejected(() => parser.decode('{"_tag":"Exit",\n'))
    rejected(() => parser.decode("not json\n"))
    expect(parser.decode('{"_tag":"Exit","requestId":"1"}\n')).toHaveLength(1)
    expect(exitCodec()).toBeDefined()
  })
})
