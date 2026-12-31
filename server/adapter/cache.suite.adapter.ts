import { expect, it } from "@effect/vitest"
import { Effect, Option, type Layer } from "effect"
import { describe } from "vitest"

import { CacheKind } from "../config/cache.config"
import { Cache, type CacheRow } from "./cache.adapter"

const { BUCKET, LISTING, PREVIEW } = CacheKind
const place = (fill: number) => new Uint8Array(32).fill(fill)
const row = (fill: number, used: number, own: Partial<CacheRow> = {}): CacheRow => ({
  place: place(fill),
  remote: "one",
  kind: LISTING,
  used,
  sealed: new Uint8Array(10).fill(fill),
  ...own
})

/** What every `Cache` must do. The layer must start empty. */
export const CacheSuite = <E>(name: string, layer: Layer.Layer<Cache, E>) =>
  describe(`${name} cache`, () => {
    it.effect("keeps, replaces and drops an entry", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        expect(yield* cache.read(place(1))).toEqual(Option.none())
        yield* cache.write(row(1, 1))
        yield* cache.write(row(1, 2, { sealed: Uint8Array.of(0, 255) }))
        expect(yield* cache.read(place(1))).toEqual(Option.some(Uint8Array.of(0, 255)))
        yield* cache.drop(place(1))
        yield* cache.drop(place(1))
        yield* cache.touch(place(1), 3)
        expect(yield* cache.read(place(1))).toEqual(Option.none())
      }).pipe(Effect.provide(layer))
    )

    it.effect("makes room in bulk by what was used last, among the named kinds only", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        yield* cache.write(row(1, 1))
        yield* cache.write(row(2, 2, { kind: BUCKET }))
        yield* cache.write(row(3, 3))
        yield* cache.write(row(4, 0, { kind: PREVIEW }))
        yield* cache.touch(place(1), 4)
        const left = Effect.map(
          Effect.forEach([1, 2, 3, 4], (fill) => cache.read(place(fill))),
          (found) => found.map(Option.isSome)
        )
        expect(yield* cache.trim([LISTING, BUCKET], 30)).toBe(0)
        expect(yield* cache.trim([LISTING, BUCKET], 10)).toBe(20)
        expect(yield* left).toEqual([true, false, false, true])
        expect(yield* cache.trim([LISTING, BUCKET], 10)).toBe(0)
        expect(yield* cache.trim([LISTING, BUCKET], 0)).toBe(10)
        expect(yield* left).toEqual([false, false, false, true])
      }).pipe(Effect.provide(layer))
    )

    it.effect("drops all matching entries when none fit", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        const big = (fill: number, used: number) =>
          row(fill, used, { kind: PREVIEW, sealed: new Uint8Array(100).fill(fill) })
        yield* cache.write(big(1, 1))
        yield* cache.write(big(2, 2))
        yield* cache.write(big(3, 3))
        yield* cache.write(row(4, 0))
        expect(yield* cache.trim([PREVIEW], 0)).toBe(300)
        expect(yield* cache.read(place(1))).toEqual(Option.none())
        expect(yield* cache.read(place(2))).toEqual(Option.none())
        expect(yield* cache.read(place(3))).toEqual(Option.none())
        expect(Option.isSome(yield* cache.read(place(4)))).toBe(true)
        expect(yield* cache.trim([PREVIEW], 0)).toBe(0)
      }).pipe(Effect.provide(layer))
    )

    it.effect("keeps the byte total exact through every change", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        const sized = (fill: number, used: number, size: number, own: Partial<CacheRow> = {}) =>
          row(fill, used, { sealed: new Uint8Array(size).fill(fill), ...own })
        expect(yield* cache.size).toEqual(Option.some(0))
        yield* cache.write(sized(1, 1, 100))
        yield* cache.write(sized(2, 1, 40, { kind: PREVIEW }))
        expect(yield* cache.size).toEqual(Option.some(140))
        yield* cache.write(sized(1, 2, 25))
        expect(yield* cache.size).toEqual(Option.some(65))
        // The same place under another kind moves its bytes.
        yield* cache.write(sized(2, 1, 60, { kind: BUCKET }))
        expect(yield* cache.size).toEqual(Option.some(85))
        yield* cache.touch(place(1), 9)
        expect(yield* cache.size).toEqual(Option.some(85))
        yield* cache.drop(place(1))
        yield* cache.drop(place(99))
        expect(yield* cache.size).toEqual(Option.some(60))
        yield* cache.clear("one")
        expect(yield* cache.size).toEqual(Option.some(0))
        expect(yield* cache.trim([LISTING, BUCKET], 0)).toBe(0)
        yield* cache.write(sized(3, 1, 30, { remote: "two" }))
        yield* cache.write(sized(4, 1, 20, { remote: "three" }))
        expect(yield* cache.size).toEqual(Option.some(50))
        yield* cache.retain(["three", "four"])
        expect(yield* cache.size).toEqual(Option.some(20))
        expect(yield* cache.renew).toBe(true)
        expect(yield* cache.size).toEqual(Option.some(0))
        yield* cache.write(sized(5, 1, 70))
        expect(yield* cache.size).toEqual(Option.some(70))
        expect(yield* cache.trim([LISTING], 70)).toBe(0)
      }).pipe(Effect.provide(layer))
    )

    it.effect("forgets one remote, or all but those that are still there", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        for (const [index, remote] of ["one", "two", "three"].entries()) yield* cache.write(row(index, 1, { remote }))
        const left = Effect.map(
          Effect.forEach([0, 1, 2], (fill) => cache.read(place(fill))),
          (found) => found.map(Option.isSome)
        )
        yield* cache.clear("one")
        expect(yield* left).toEqual([false, true, true])
        yield* cache.retain(["three", "four"])
        expect(yield* left).toEqual([false, false, true])
        yield* cache.retain([])
        expect(yield* left).toEqual([false, false, false])
      }).pipe(Effect.provide(layer))
    )

    it.effect("tells how much it holds, and begins again empty", () =>
      Effect.gen(function* () {
        const cache = yield* Cache
        expect(yield* cache.size).toEqual(Option.some(0))
        yield* cache.write(row(1, 1))
        yield* cache.write(row(2, 1, { remote: "two", kind: PREVIEW }))
        expect(yield* cache.size).toEqual(Option.some(20))
        expect(yield* cache.renew).toBe(true)
        expect(yield* cache.size).toEqual(Option.some(0))
        expect(yield* cache.read(place(1))).toEqual(Option.none())
        yield* cache.write(row(3, 1))
        expect(yield* cache.size).toEqual(Option.some(10))
      }).pipe(Effect.provide(layer))
    )
  })
