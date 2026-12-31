import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"

import { ObjectKey } from "@/shared/dto/key.dto"

import {
  DecodeBucketList,
  DecodeFailure,
  DecodeListingDocument,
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

it.effect("reads declarations, comments, CDATA, entities, namespaces and attributes", () =>
  Effect.gen(function* () {
    const tree = yield* ReadXml(
      '\uFEFF \n<?xml version="1.0" encoding="UTF-8"?><!-- before --><?keep x?><p:a xmlns:p="urn:x" title="1>2" note=\'3>4\' empty="">' +
        "<p:b/> <c>x\r\ny</c><!-- inside --><d><![CDATA[x<&]]> &amp; &#65; &#x42; <![CDATA[]]></d></p:a>"
    )
    expect(tree).toEqual({
      name: "a",
      text: " ",
      child: [
        { name: "b", text: "", child: [] },
        { name: "c", text: "x\ny", child: [] },
        {
          name: "d",
          text: "x<& & A B ",
          child: []
        }
      ]
    })
    const entity = yield* ReadXml('<a x="&amp;&#65;">&amp;&lt;&gt;&quot;&apos;&#65;&#x41;&#x1F600;</a>')
    expect(entity.text).toBe("&<>\"'AA😀")
  })
)

it.effect("refuses malformed XML with a fault rather than a defect", () =>
  Effect.gen(function* () {
    const malformed = [
      "",
      "   ",
      '<?xml version="1.0"?>',
      "<!-- only -->",
      "<a>",
      "<a><b></a>",
      "<a><b>",
      "<a/><b/>",
      "<a></a><b></b>",
      "x<a/>",
      "<a/>x",
      "<a/><![CDATA[x]]>",
      "<a><!-- x</a>",
      "<a><!--a--b--></a>",
      "<a><![CDATA[x</a>",
      "<a><?x</a>",
      '<a><?xml version="1.0"?></a>',
      '<a/><?xml version="1.0"?>',
      "<!DOCTYPE a><a/>",
      '<!DOCTYPE a [<!ENTITY x "y">]><a/>',
      "<a><!x></a>",
      "<a>&foo;</a>",
      "<a>a & b</a>",
      "<a>&#0;</a>",
      "<a>&#xD800;</a>",
      "<a>&#xFFFE;</a>",
      "<a>&#x110000;</a>",
      "<a x=1/>",
      '<a x="1" x="2"/>',
      '<a x="1"y="2"/>',
      '<a x="1<2"/>',
      '<a x="&foo;"/>',
      "<a x/>",
      "<a / >",
      "<a>x<y</a>",
      "<a>\u0000</a>",
      "<a>\u0001</a>",
      "<1a></1a>",
      "<p:a></a>",
      "</a>",
      "<a></a"
    ]
    for (const xml of malformed) expect(yield* detail(ReadXml(xml)), xml).toBe("malformed XML")
  })
)

it.effect("decodes entities, CDATA, prefixes and unusual keys in a listing", () =>
  Effect.gen(function* () {
    const body = [
      "<Contents><Key><![CDATA[a b]]></Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>&quot;e&quot;</ETag><Size>1</Size></Contents>",
      "<Contents><Key>a&amp;b%2f%ff</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>bare</ETag><Size>2</Size></Contents>",
      "<Contents><Key>folder&#x2F;caf%C3%A9</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>3</Size><StorageClass>STANDARD</StorageClass></Contents>",
      "<Contents><Key>ก</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>u</ETag><Size>4</Size></Contents>",
      "<Contents><Key>raw%FF</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>f</ETag><Size>5</Size></Contents>",
      "<CommonPrefixes><Prefix><![CDATA[x y/]]></Prefix></CommonPrefixes>"
    ].join("")
    const xml =
      '<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:EncodingType>url</s3:EncodingType><s3:IsTruncated>false</s3:IsTruncated>' +
      body
        .replaceAll("<Contents>", "<s3:Contents>")
        .replaceAll("</Contents>", "</s3:Contents>")
        .replaceAll("<CommonPrefixes>", "<s3:CommonPrefixes>")
        .replaceAll("</CommonPrefixes>", "</s3:CommonPrefixes>")
        .replaceAll("<Key>", "<s3:Key>")
        .replaceAll("</Key>", "</s3:Key>")
        .replaceAll("<LastModified>", "<s3:LastModified>")
        .replaceAll("</LastModified>", "</s3:LastModified>")
        .replaceAll("<ETag>", "<s3:ETag>")
        .replaceAll("</ETag>", "</s3:ETag>")
        .replaceAll("<Size>", "<s3:Size>")
        .replaceAll("</Size>", "</s3:Size>")
        .replaceAll("<StorageClass>", "<s3:StorageClass>")
        .replaceAll("</StorageClass>", "</s3:StorageClass>")
        .replaceAll("<Prefix>", "<s3:Prefix>")
        .replaceAll("</Prefix>", "</s3:Prefix>") +
      "</s3:ListBucketResult>"
    const page = yield* Effect.flatMap(ReadXml(xml), DecodeObjectList)
    expect(page.object.map(({ key }) => key)).toEqual(["a%20b", "a%26b/%FF", "folder/caf%C3%A9", "%E0%B8%81", "raw%FF"])
    expect(page.object.map(({ etag }) => etag)).toEqual(['"e"', '"bare"', '"e"', '"u"', '"f"'])
    expect(page.object[0]?.storageClass).toEqual(Option.none())
    expect(page.object[2]?.storageClass).toEqual(Option.some("STANDARD"))
    expect(page.folder).toEqual(["x%20y/"])
  })
)

it.effect("refuses bad listing keys and fields as XmlFault", () =>
  Effect.gen(function* () {
    const badKey = yield* detail(
      list(`<EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>${entry("a".repeat(1_025))}`)
    )
    expect(badKey).toBe("unreadable key")
    const badPrefix = yield* detail(
      list(
        `<EncodingType>url</EncodingType><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>${"%FF".repeat(1_025)}</Prefix></CommonPrefixes>`
      )
    )
    expect(badPrefix).toBe("unreadable key")
    const missing = yield* detail(
      list(
        "<IsTruncated>false</IsTruncated><Contents><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>1</Size></Contents>"
      )
    )
    expect(missing).toBe("unreadable Contents")
    const badSize = yield* detail(
      list(`<IsTruncated>false</IsTruncated>${entry("ok").replace("<Size>7</Size>", "<Size>-1</Size>")}`)
    )
    expect(badSize).toBe("unreadable Contents")
    const badDate = yield* detail(
      list(`<IsTruncated>false</IsTruncated>${entry("ok").replace("2026-01-02T03:04:05.678Z", "not a date")}`)
    )
    expect(badDate).toBe("unreadable Contents")
    const missingPrefix = yield* detail(list("<IsTruncated>false</IsTruncated><CommonPrefixes></CommonPrefixes>"))
    expect(missingPrefix).toBe("unreadable CommonPrefixes")
    const malformed = yield* detail(ReadXml("<ListBucketResult><IsTruncated>false</IsTruncated>"))
    expect(malformed).toBe("malformed XML")
  })
)

it.effect("reads a listing with more than a thousand rows in order", () =>
  Effect.gen(function* () {
    const count = 1_200
    const rows = Array.from({ length: count }, (_, index) => {
      const key =
        index === 0
          ? "a+b%2f%FF"
          : index === count - 1
            ? "folder/caf%C3%A9.txt"
            : `folder/file-${String(index).padStart(5, "0")}.txt`
      const modified = `2026-01-02T03:04:${String(index % 60).padStart(2, "0")}.${String(index % 1_000).padStart(3, "0")}Z`
      const storage = index % 2 === 0 ? "<StorageClass>STANDARD</StorageClass>" : ""
      return `<Contents><Key>${key}</Key><LastModified>${modified}</LastModified><ETag>"e${index}"</ETag><Size>${index}</Size>${storage}</Contents>`
    }).join("")
    const root = yield* ReadXml(
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>${rows}</ListBucketResult>`
    )
    expect(root.child.filter((node) => node.name === "Contents")).toHaveLength(count)
    const page = yield* DecodeObjectList(root)
    expect(page.object).toHaveLength(count)
    expect(page.object[0]?.key).toBe("a%20b/%FF")
    expect(page.object[count - 1]?.key).toBe("folder/caf%C3%A9.txt")
    for (let index = 3; index < count - 1; index += 137) {
      const item = page.object[index]
      expect(item?.key).toBe(`folder/file-${String(index).padStart(5, "0")}.txt`)
      expect(item?.size).toBe(index)
      expect(item?.etag).toBe(`"e${index}"`)
      expect(item?.storageClass).toEqual(index % 2 === 0 ? Option.some("STANDARD") : Option.none())
    }
    expect(page.folder).toEqual([])
    expect(page.cursor).toEqual(Option.none())
  })
)

it.effect("reads listings and error documents through the single-pass listing decoder", () =>
  Effect.gen(function* () {
    const fast = yield* list(
      `<EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b</NextContinuationToken>${entry("a+b%2bc%2F%ff")}<CommonPrefixes><Prefix>x%20y%2F</Prefix></CommonPrefixes>`
    )
    const xml =
      '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/" note="1>2">' +
      "<EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b</NextContinuationToken>" +
      `${entry("a+b%2bc%2F%ff")}<CommonPrefixes><Prefix>x%20y%2F</Prefix></CommonPrefixes></ListBucketResult>`
    const document = yield* DecodeListingDocument(xml)
    expect(document).toEqual({ _tag: "Listing", page: fast })

    // Comments, CDATA and prefixed tags take the general scanner path.
    const unusual =
      '<s3:ListBucketResult xmlns:s3="x"><s3:EncodingType>url</s3:EncodingType><s3:IsTruncated>false</s3:IsTruncated>' +
      "<s3:Contents><!-- c --><s3:Key><![CDATA[a b]]></s3:Key><s3:LastModified>2026-01-02T03:04:05.678Z</s3:LastModified><s3:ETag>&quot;e&quot;</s3:ETag><s3:Size>7</s3:Size></s3:Contents></s3:ListBucketResult>"
    const unusualRoot = yield* ReadXml(unusual)
    expect(yield* DecodeListingDocument(unusual)).toEqual({
      _tag: "Listing",
      page: yield* DecodeObjectList(unusualRoot)
    })

    expect(
      yield* DecodeListingDocument(
        "<Error><Code> SlowDown </Code><Message> later </Message><Region>eu-west-1</Region></Error>"
      )
    ).toEqual({
      _tag: "Error",
      failure: { code: "SlowDown", message: "later", region: "eu-west-1" }
    })
    expect(yield* DecodeListingDocument("<Error/>")).toEqual({ _tag: "Error", failure: {} })
    expect(yield* DecodeListingDocument("<Error><Code></Code></Error>")).toEqual({ _tag: "Error", failure: {} })
    expect(yield* detail(DecodeListingDocument("<Other/>"))).toContain("ListBucketResult")
    expect(yield* detail(DecodeListingDocument("<ListBucketResult>"))).toBe("malformed XML")
    expect(
      yield* detail(
        DecodeListingDocument(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${entry("a".repeat(1_025))}</ListBucketResult>`
        )
      )
    ).toBe("unreadable key")
  })
)

it.effect("agrees with the tree decoder on unusual and malformed listings", () =>
  Effect.gen(function* () {
    const row = `<Contents><Key>a+b%2f%FF</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>&quot;e&quot;</ETag><Size>7</Size><StorageClass>STANDARD</StorageClass></Contents>`
    const unusual = [
      `<ListBucketResult xmlns="u"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>${row.replaceAll("><", ">\n<")}</ListBucketResult>`,
      `<ListBucketResult xmlns="u" note="1>2"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated><!-- c -->${row}</ListBucketResult>`,
      `<ListBucketResult xmlns="u"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated><Contents><Key><![CDATA[a b]]></Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size><Foo><Bar/></Foo></Contents></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated><Contents><Key>one</Key><Key>two</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size><StorageClass></StorageClass></Contents><CommonPrefixes><Prefix>x y/</Prefix></CommonPrefixes></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated><Contents><Key>a\r\nb</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size></Contents></ListBucketResult> trailing`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size></Contents><!--after--></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents/></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><CommonPrefixes/></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size></Contents>`,
      `<ListBucketResult xmlns="u" x="1" x="2"><IsTruncated>false</IsTruncated></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key></Contents></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>true</IsTruncated></ListBucketResult>`,
      `<ListBucketResult/>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key></Contents></ListBucketResult><Extra/>`,
      `<!DOCTYPE ListBucketResult><ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>&foo;</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>2</Size></Contents></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key><LastModified>bad</LastModified><ETag>e</ETag><Size>2</Size></Contents></ListBucketResult>`,
      `<ListBucketResult xmlns="u"><IsTruncated>false</IsTruncated><Contents><Key>a</Key><LastModified>2026-01-02T03:04:05.678Z</LastModified><ETag>e</ETag><Size>-1</Size></Contents></ListBucketResult>`
    ]
    for (const xml of unusual) {
      const expected = yield* Effect.match(Effect.flatMap(ReadXml(xml), DecodeObjectList), {
        onFailure: (error) => `fault:${error.detail}`,
        onSuccess: (page) => ({ _tag: "Listing", page })
      })
      const actual = yield* Effect.match(DecodeListingDocument(xml), {
        onFailure: (error) => `fault:${error.detail}`,
        onSuccess: (document) => document
      })
      expect(actual, xml).toEqual(expected)
    }
    expect(yield* DecodeListingDocument("<Error><Code><![CDATA[SlowDown]]></Code></Error>")).toEqual({
      _tag: "Error",
      failure: { code: "SlowDown" }
    })
  })
)
