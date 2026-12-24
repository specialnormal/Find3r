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

    it.effect("makes room by what was used last, one entry at a time and among the named kinds only", () =>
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
        expect(yield* cache.trim([LISTING, BUCKET], 30)).toBe(false)
        expect(yield* cache.trim([LISTING, BUCKET], 10)).toBe(true)
        expect(yield* left).toEqual([true, false, true, true])
        expect(yield* cache.trim([LISTING, BUCKET], 10)).toBe(true)
        expect(yield* cache.trim([LISTING, BUCKET], 10)).toBe(false)
        expect(yield* left).toEqual([true, false, false, true])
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
