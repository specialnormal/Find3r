import { expect, it } from "@effect/vitest"
import { Effect, type Layer } from "effect"
import { describe } from "vitest"

import { Compress } from "./compress.adapter"

export const CompressSuite = <E>(name: string, layer: Layer.Layer<Compress, E>) =>
  describe(`${name} compression`, () => {
    it.effect("packs bytes, and refuses damaged ones and too many", () =>
      Effect.gen(function* () {
        const compress = yield* Compress
        const plain = new TextEncoder().encode(`แมว${" ".repeat(9_000)}`)
        const packed = yield* compress.pack(plain)
        expect(packed.length).toBeLessThan(plain.length / 10)
        expect(Uint8Array.from(yield* compress.unpack(packed, plain.length))).toEqual(plain)
        for (const refused of [compress.unpack(packed, plain.length - 1), compress.unpack(plain, plain.length)]) {
          expect((yield* Effect.flip(refused))._tag).toBe("CompressError")
        }
      }).pipe(Effect.provide(layer))
    )
  })
