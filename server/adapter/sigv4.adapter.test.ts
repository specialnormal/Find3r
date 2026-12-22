import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"

import { EncodeKey } from "@/shared/dto/key.dto"

import { EncodeQuery, HashPayload, HeaderText, HeaderWire, Sign, UnsignedPayload } from "./sigv4.adapter"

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
})
