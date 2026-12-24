import { expect, it } from "@effect/vitest"
import { Effect, Option, type Layer, type Scope } from "effect"
import { describe } from "vitest"

import { Place } from "./place.adapter"
import { RefusalOf } from "./refusal.suite.adapter"

/** What every `Place` must do. `root` is an absolute path below which nothing is yet. */
export const PlaceSuite = <E>(
  name: string,
  layer: Layer.Layer<Place, E>,
  root: Effect.Effect<string, never, Scope.Scope>
) =>
  describe(`${name} place`, () => {
    it.effect("leaves a file once, and moves the whole directory", () =>
      Effect.gen(function* () {
        const place = yield* Place
        const top = yield* root
        const [from, to] = [`${top}/old`, `${top}/above/new`]
        expect(yield* place.holds(from, "a")).toBe(false)
        yield* place.leave(from, "a", "1")
        yield* place.leave(from, "a", "2")
        yield* place.move(from, to)
        expect([yield* place.holds(from, "a"), yield* place.holds(to, "a")]).toEqual([false, true])
      }).pipe(Effect.provide(layer))
    )

    it.effect("reads, lists and replaces files of a directory it does not hold", () =>
      Effect.gen(function* () {
        const place = yield* Place
        const top = yield* root
        expect([yield* place.read(top, "a"), yield* place.list(top, "in")]).toEqual([Option.none(), []])
        yield* place.leave(top, "a", "1")
        yield* place.put(top, "a", "2")
        yield* place.put(top, "in/b", "3")
        expect([yield* place.read(top, "a"), yield* place.list(top, "in")]).toEqual([Option.some("2"), ["b"]])
      }).pipe(Effect.provide(layer))
    )

    it.effect("replaces nothing while another process runs in the directory", () =>
      Effect.gen(function* () {
        const place = yield* Place
        const top = yield* root
        yield* place.leave(top, "a", "1")
        const held = Effect.andThen(place.hold(top), RefusalOf(Effect.scoped(place.hold(top))))
        expect(yield* Effect.scoped(held)).toMatchObject({ _tag: "PlaceError" })
        yield* Effect.scoped(place.hold(top))
      }).pipe(Effect.provide(layer))
    )

    it.effect("moves over nothing, and says when there is nothing to move", () =>
      Effect.gen(function* () {
        const place = yield* Place
        const top = yield* root
        yield* place.leave(`${top}/one`, "a", "1")
        yield* place.leave(`${top}/two`, "b", "2")
        expect((yield* RefusalOf(place.move(`${top}/one`, `${top}/two`)))._tag).toBe("PlaceError")
        expect([yield* place.holds(`${top}/one`, "a"), yield* place.holds(`${top}/two`, "b")]).toEqual([true, true])
        expect((yield* RefusalOf(place.move(`${top}/none`, `${top}/three`)))._tag).toBe("PlaceError")
      }).pipe(Effect.provide(layer))
    )
  })
