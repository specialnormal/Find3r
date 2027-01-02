import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"

import { Provider } from "@/shared/config/remote.config"
import { EncodeKey } from "@/shared/dto/key.dto"

import { WordForm, WordFormOf } from "../entity/connection.entity"
import { EncodeQuery, HashPayload, HeaderText, HeaderWire, MetadataText, Sign, UnsignedPayload } from "./sigv4.adapter"

const layer = Layer.merge(Digest.layerWebCrypto, Mac.layerWebCrypto).pipe(Layer.provide(SecureRandom.layerWebCrypto))

// "Signature Calculations: Transferring Payload in a Single Chunk", Amazon S3 API Reference.
const example = {
  host: "examplebucket.s3.amazonaws.com",
  region: "us-east-1",
  epoch: Date.UTC(2013, 4, 24),
  credential: {
    accessKeyId: Redacted.make("AKIAIOSFODNN7EXAMPLE"),
    secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
  }
}
const signatureOf = (header: Readonly<Record<string, string>>) => header["authorization"]?.split("Signature=")[1]

it.effect("signs the four published S3 examples", () =>
  Effect.gen(function* () {
    const empty = yield* HashPayload(new Uint8Array())
    const get = { ...example, method: "GET", path: "/", query: [], header: {}, payload: empty }
    const ranged = yield* Sign({ ...get, path: "/test.txt", header: { range: "bytes=0-9" } })
    expect(ranged["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    )
    const put = yield* Sign({
      ...get,
      method: "PUT",
      path: `/${EncodeKey("test$file.text")}`,
      header: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payload: yield* HashPayload(new TextEncoder().encode("Welcome to Amazon S3."))
    })
    expect(signatureOf(put)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd")
    const lifecycle = yield* Sign({ ...get, query: [["lifecycle", ""]] })
    expect(signatureOf(lifecycle)).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543")
    // Given out of order, because the canonical request sorts them.
    const query = [["prefix", "J"] as const, ["max-keys", "2"] as const]
    const list = yield* Sign({ ...get, query })
    expect(signatureOf(list)).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7")
  }).pipe(Effect.provide(layer))
)

/** Computed with a separate program, Python's hmac and hashlib, from the documented algorithm. */
it.effect("signs odd keys exactly as they travel", () =>
  Effect.gen(function* () {
    const wire = {
      "a+b c.txt": "a%2Bb%20c.txt",
      "ก/é": "%E0%B8%81/%C3%A9",
      "a//b/": "a//b/"
    }
    for (const [text, expected] of Object.entries(wire)) expect(EncodeKey(text)).toBe(expected)
    const signature = yield* Effect.forEach([...Object.values(wire), "%FF"], (key) =>
      Effect.map(
        Sign({
          ...example,
          method: "GET",
          path: `/${key}`,
          query: [["prefix", EncodeQuery(key)]],
          header: {},
          payload: UnsignedPayload
        }),
        signatureOf
      )
    )
    expect(signature).toEqual([
      "982da61a83b4e247fb57ff2bed7395c29f704d1d4f860d77fa72dbd2ec749c87",
      "ea9f3816cea9d2b65a72aa27f79f20cb06f3e663ce2a736ef92e6fb7d3258602",
      "2831b1fbf638182ceba73b83eb15bae8f7c8293effd6c0f43928f8d275cbcb54",
      "69a7f8cb29a0b893de3056ff626c0bfdae61a94192673db7d8f27244e7eb395d"
    ])
  }).pipe(Effect.provide(layer))
)

it.effect("signs the session token and never the content length", () =>
  Effect.gen(function* () {
    const header = yield* Sign({
      ...example,
      credential: { ...example.credential, sessionToken: Redacted.make("token") },
      method: "PUT",
      path: "/a",
      query: [],
      header: { "content-length": "3", "content-type": " text/plain;   charset=utf-8 " },
      payload: UnsignedPayload
    })
    expect(header).toMatchObject({
      "x-amz-security-token": "token",
      "x-amz-date": "20130524T000000Z",
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      "content-type": " text/plain;   charset=utf-8 "
    })
    expect(header["authorization"]).toContain(
      "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token,"
    )
    expect(Object.keys(header)).not.toContain("content-length")
  }).pipe(Effect.provide(layer))
)

it.effect("normalizes spaces only in what it signs, not in what is sent", () =>
  Effect.gen(function* () {
    const sign = (value: string) =>
      Sign({
        ...example,
        method: "PUT",
        path: "/a",
        query: [],
        header: { "x-amz-meta-title": value },
        payload: UnsignedPayload
      })
    const wide = yield* sign("two  spaces ")
    expect(wide).toMatchObject({ "x-amz-meta-title": "two  spaces " })
    expect(signatureOf(wide)).toBe(signatureOf(yield* sign("two spaces")))
    // The last byte of this letter is a space in Latin-1, but not on the wire.
    const letter = HeaderWire("voil\u00e0")
    expect(signatureOf(yield* sign(letter))).not.toBe(signatureOf(yield* sign(letter.slice(0, -1))))
  }).pipe(Effect.provide(layer))
)

it("escapes / in a query but not in a path", () => {
  expect(EncodeQuery("a/%FF")).toBe("a%2F%FF")
})

it("carries readable text in headers as UTF-8 bytes and reads it back", () => {
  expect(HeaderWire("ก.txt")).toBe("\u00e0\u00b8\u0081.txt")
  expect(HeaderText(HeaderWire("ก.txt"))).toBe("ก.txt")
  expect(HeaderText("caf\u00e9")).toBe("café")
  expect(HeaderText("plain")).toBe("plain")
  // A replacement character may be real text, for example of a name that was broken long ago.
  expect(HeaderText(HeaderWire("ก\ufffd"))).toBe("ก\ufffd")
})

it("reads metadata as Cloudflare R2 answers it", () => {
  const thai =
    "=?utf-8?Q?=E0=B8=AA=E0=B8=A7=E0=B8=B1=E0=B8=AA=E0=B8=94=E0=B8=B5?= =?utf-8?Q?_=E0=B8=8A=E0=B8=B2=E0=B8=A7=E0=B9=82=E0=B8=A5=E0=B8=81?="
  for (const strict of [WordForm.TEXT, WordForm.LATIN]) {
    expect(MetadataText(thai, strict)).toBe("สวัสดี ชาวโลก")
    expect(MetadataText("=?utf-8?Q?caf=C3=A9?=", strict)).toBe("café")
  }
  // This text is also what Amazon makes of an é, and only R2 is known not to do that.
  expect(MetadataText("=?utf-8?Q?=C3=83=C2=A9?=", WordForm.TEXT)).toBe("Ã©")
  expect(MetadataText("=?utf-8?Q?=C3=83=C2=A9?=", WordForm.LATIN)).toBe("é")
})

it("reads metadata as Amazon S3 answers it, which took our UTF-8 for Latin-1", () => {
  const thai =
    "=?UTF-8?B?w6DCuMKqw6DCuMKnw6DCuMKxw6DCuMKqw6DCuMKUw6DCuMK1?= =?UTF-8?B?IMOgwrjCisOgwrjCssOgwrjCp8OgwrnCgsOgwrjCpcOgwrjCgQ==?="
  expect(MetadataText(thai, WordForm.LATIN)).toBe("สวัสดี ชาวโลก")
  // Written by a program that encoded it, so Amazon had the right text.
  expect(MetadataText("=?UTF-8?B?4Liq4Lin4Lix4Liq4LiU4Li1?=", WordForm.LATIN)).toBe("สวัสดี")
})

it("joins encoded words before it reads them, and leaves alone what it does not understand", () => {
  const read = (text: string) => MetadataText(text, WordForm.LATIN)
  expect(read("=?utf-8?q?caf=c3?= \t =?UTF-8?B?qQ==?=")).toBe("café")
  expect(read("a =?utf-8?Q?=E0=B8=81?= b")).toBe("a ก b")
  expect(read("=?utf-8?Q?=E0=B8=81?= x =?utf-8?Q?=E0=B8=82?=")).toBe("ก x ข")
  expect(read("=?utf-8*th?Q?=E0=B8=81?=")).toBe("ก")
  for (const same of [
    "plain",
    "ก",
    "=?utf-8?Q?=E0=B8?=",
    "=?utf-8?Q?=E0=B8=81?= =?utf-8?Q?=E0?=",
    "=?utf-8?Q?=G1?=",
    "=?utf-8?B?4LiB*?=",
    // Missing padding, and bits that no encoder leaves behind.
    "=?utf-8?B?w6k?=",
    "=?utf-8?B?w6l=?=",
    "=?utf-8?X?abc?=",
    "=?iso-8859-1?Q?caf=E9?=",
    "=?utf-8?Q?=E0=B8=81",
    "x=?utf-8?Q?=E0=B8=81?=",
    "=?utf-8?Q?=E0=B8=81=0D=0Ax?=",
    // Nobody encodes plain ASCII, so somebody wrote this text as it stands.
    "=?utf-8?Q?plain?="
  ]) {
    expect(read(same)).toBe(same)
  }
})

it("takes an encoded word for the user's own text where no provider writes one", () => {
  for (const text of ["=?utf-8?Q?caf=C3=A9?=", "=?UTF-8?B?w6k=?=", "ก", "ก\ufffd"]) {
    expect(MetadataText(HeaderWire(text), WordForm.NONE)).toBe(text)
  }
  expect(MetadataText("=?utf-8?Q?=E0=B8=81=EF=BF=BD?=", WordForm.TEXT)).toBe("ก\ufffd")
})

it("knows who writes encoded words by the official host first, and then by the setting", () => {
  const r2 = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
  const of = (endpoint: string, provider: Provider) => WordFormOf({ endpoint, provider })
  expect(of(r2, Provider.CUSTOM)).toBe(WordForm.TEXT)
  expect(of(r2, Provider.AWS)).toBe(WordForm.TEXT)
  expect(of("https://proxy.test", Provider.CLOUDFLARE_R2)).toBe(WordForm.TEXT)
  expect(of("https://s3.eu-west-1.amazonaws.com", Provider.CUSTOM)).toBe(WordForm.LATIN)
  expect(of("https://s3.cn-north-1.amazonaws.com.cn", Provider.CLOUDFLARE_R2)).toBe(WordForm.LATIN)
  expect(of("https://proxy.test", Provider.AWS)).toBe(WordForm.LATIN)
  expect(of("https://amazonaws.com.evil.test", Provider.CUSTOM)).toBe(WordForm.NONE)
  expect(of("https://garage.test", Provider.GARAGE)).toBe(WordForm.NONE)
})

it.effect("caches the derived signing key per UTC day, region and secret", () =>
  Effect.gen(function* () {
    const realMac = yield* Mac.Mac
    let signCall = 0
    const countingMac = Layer.succeed(Mac.Mac, {
      ...realMac,
      sign: (key, data) => {
        signCall += 1
        return realMac.sign(key, data)
      }
    })
    const run = (override: Partial<Parameters<typeof Sign>[0]> = {}) =>
      Sign({
        ...example,
        method: "GET",
        path: "/test.txt",
        query: [],
        header: {},
        payload: UnsignedPayload,
        ...override
      }).pipe(Effect.provide(countingMac))

    const first = yield* run()
    expect(signCall).toBe(5)
    // Same day, region, secret -> reuses derived key (only 1 HMAC for the request signature).
    const second = yield* run({ epoch: example.epoch + 5_000 })
    expect(signCall).toBe(6)
    expect(signatureOf(second)).not.toBe(signatureOf(first))
    // Different day -> derives a new key (5 HMACs).
    yield* run({ epoch: example.epoch + 86_400_000 })
    expect(signCall).toBe(11)
    // Different region -> derives a new key (5 HMACs).
    yield* run({ region: "eu-west-1" })
    expect(signCall).toBe(16)
    // Different secret -> derives a new key (5 HMACs).
    yield* run({
      credential: { ...example.credential, secretAccessKey: Redacted.make("other-secret") }
    })
    expect(signCall).toBe(21)
    // Original day/region/secret is still cached (1 HMAC) and matches the first signature byte-for-byte.
    const again = yield* run()
    expect(signCall).toBe(22)
    expect(signatureOf(again)).toBe(signatureOf(first))
  }).pipe(Effect.provide(layer))
)
