import { expect, it } from "@effect/vitest"
import { Effect, Option, type Layer } from "effect"
import { describe } from "vitest"

import { RefusalOf } from "./refusal.suite.adapter"
import { Store, StoreReason } from "./store.adapter"

/** What every `Store` must do. The layer must start empty. */
export const StoreSuite = <E>(name: string, layer: Layer.Layer<Store, E>) =>
  describe(`${name} store`, () => {
    it.effect("starts empty, takes one record with its rows, and no second one", () =>
      Effect.gen(function* () {
        const store = yield* Store
        expect([yield* store.record, yield* store.list]).toEqual([Option.none(), []])
        yield* store.begin("one", [
          { id: "b", sealed: "2" },
          { id: "a", sealed: "ลับ" }
        ])
        expect([yield* store.record, yield* store.list]).toEqual([Option.some("one"), ["a", "b"]])
        const again = store.begin("two", [{ id: "c", sealed: "3" }])
        expect((yield* RefusalOf(again)).reason).toBe(StoreReason.EXISTS)
        expect([yield* store.record, yield* store.list]).toEqual([Option.some("one"), ["a", "b"]])
        expect(yield* store.read("a")).toEqual(Option.some("ลับ"))
      }).pipe(Effect.provide(layer))
    )

    it.effect("replaces and removes rows", () =>
      Effect.gen(function* () {
        const store = yield* Store
        yield* store.write({ id: "a", sealed: "1" })
        yield* store.write({ id: "a", sealed: "2" })
        expect(yield* store.read("a")).toEqual(Option.some("2"))
        yield* store.remove("a")
        yield* store.remove("a")
        expect([yield* store.read("a"), yield* store.list]).toEqual([Option.none(), []])
      }).pipe(Effect.provide(layer))
    )
  })
