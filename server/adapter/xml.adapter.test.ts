import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"

import { ObjectKey } from "@/shared/dto/key.dto"

import {
  DecodeBucketList,
  DecodeFailure,
  DecodeObjectList,
  DecodePartList,
  DecodeText,
  EncodeComplete,
  ReadXml
} from "./xml.adapter"

const list = (body: string) =>
  Effect.flatMap(
    ReadXml(
      `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</ListBucketResult>`
    ),
    DecodeObjectList
  )
const entry = (key: string, etag = "&quot;e&quot;") =>
  `<Contents>\n <Key>${key}</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>${etag}</ETag><Size>7</Size></Contents>`
const detail = <A, E extends { readonly detail: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error.detail)

it.effect("reads a listing and gives every spelling of a key one identity", () =>
  Effect.gen(function* () {
    const page = yield* list(
      `<EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b=</NextContinuationToken>${entry("a+b%2bc%2F%ff")}${entry("caf%C3%A9", "bare")}<CommonPrefixes><Prefix>x%20y%2F</Prefix></CommonPrefixes>`
    )
    expect(page.object).toEqual([
      {
        key: "a%20b%2Bc/%FF",
        size: 7,
        etag: '"e"',
        modifiedEpoch: Date.UTC(2026, 0, 2, 3, 4, 5, 678),
        storageClass: Option.none()
      },
      // HEAD quotes the ETag, so a listing that does not must still agree with it.
      expect.objectContaining({ key: "caf%C3%A9", etag: '"bare"' })
    ])
    expect(page.folder).toEqual(["x%20y/"])
    expect(page.cursor).toEqual(Option.some("a&b="))
  })
)

it.effect("reads keys literally when the provider ignored encoding-type", () =>
  Effect.gen(function* () {
    const page = yield* list(`<IsTruncated>false</IsTruncated>${entry("100%25 a+b")}`)
    expect(page.object.map(({ key }) => key)).toEqual(["100%2525%20a%2Bb"])
    expect(page.cursor).toEqual(Option.none())
  })
)

it.effect("refuses a listing that would silently end early or lose an entry", () =>
  Effect.gen(function* () {
    expect(yield* detail(list("<IsTruncated>true</IsTruncated>"))).toContain("cursor")
    expect(yield* detail(list("<IsTruncated>unknown</IsTruncated>"))).toContain("IsTruncated")
    expect(yield* detail(list("<Contents><Key>a</Key></Contents>"))).toBeTruthy()
    expect(yield* detail(list(""))).toBeTruthy()
    expect(yield* detail(Effect.flatMap(ReadXml("<Other/>"), DecodeObjectList))).toContain("ListBucketResult")
    expect(yield* detail(ReadXml("<a><b></a>"))).toBeTruthy()
    expect(yield* detail(ReadXml(""))).toBeTruthy()
  })
)

it.effect("reads errors, also after the whitespace that keeps a slow answer alive", () =>
  Effect.gen(function* () {
    const failure = DecodeFailure(
      yield* ReadXml('\n  \n<?xml version="1.0"?><Error><Code>SlowDown</Code><Region>eu-west-1</Region></Error>')
    )
    expect(failure).toEqual(Option.some({ code: "SlowDown", region: "eu-west-1" }))
    expect(DecodeFailure(yield* ReadXml("<Error/>"))).toEqual(Option.some({}))
    expect(DecodeFailure(yield* ReadXml("<CopyObjectResult/>"))).toEqual(Option.none())
  })
)

it.effect("requires the success element and its value", () =>
  Effect.gen(function* () {
    const root = yield* ReadXml(
      "<s3:CopyObjectResult xmlns:s3='x'><s3:ETag>e</s3:ETag><LastModified/></s3:CopyObjectResult>"
    )
    expect(yield* DecodeText(root, "CopyObjectResult", "ETag")).toBe("e")
    expect(yield* detail(DecodeText(root, "CopyPartResult", "ETag"))).toContain("CopyPartResult")
    expect(yield* detail(DecodeText(root, "CopyObjectResult", "LastModified"))).toContain("LastModified")
  })
)

it.effect("reads buckets and parts", () =>
  Effect.gen(function* () {
    const bucket = yield* ReadXml(
      "<ListAllMyBucketsResult><Buckets><Bucket><Name>one</Name><CreationDate>2026-01-01T00:00:00Z</CreationDate></Bucket><Bucket><Name>two</Name></Bucket></Buckets></ListAllMyBucketsResult>"
    )
    expect(yield* DecodeBucketList(bucket)).toEqual([
      { name: "one", createdEpoch: Option.some(Date.UTC(2026, 0, 1)) },
      { name: "two", createdEpoch: Option.none() }
    ])
    const none = yield* ReadXml("<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>")
    expect(yield* DecodeBucketList(none)).toEqual([])
    const part = yield* ReadXml(
      "<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker><Part><PartNumber>2</PartNumber><ETag>b</ETag><Size>5</Size></Part></ListPartsResult>"
    )
    expect(yield* DecodePartList(part)).toEqual({
      part: [{ number: 2, etag: '"b"', size: 5 }],
      next: Option.some(2)
    })
    const last = yield* ReadXml("<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>")
    expect(yield* DecodePartList(last)).toEqual({ part: [], next: Option.none() })
    const broken = yield* ReadXml("<ListPartsResult><IsTruncated>true</IsTruncated></ListPartsResult>")
    expect(yield* detail(DecodePartList(broken))).toContain("marker")
  })
)

it.effect("writes the part list, escaping ETags", () =>
  Effect.gen(function* () {
    const text = yield* EncodeComplete([{ number: 1, etag: '"a<&"', size: 1 }])
    const root = yield* ReadXml(text)
    expect(text).toContain('xmlns="http://s3.amazonaws.com/doc/2006-03-01/"')
    expect(root.child[0]?.child.map(({ name, text }) => [name, text])).toEqual([
      ["PartNumber", "1"],
      ["ETag", '"a<&"']
    ])
  })
)

it.effect("keeps a folder key that a provider reports as an object", () =>
  Effect.gen(function* () {
    const page = yield* list(`<EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>${entry("dir%2F")}`)
    expect(page.object[0]?.key).toBe(ObjectKey.make("dir/"))
  })
)
