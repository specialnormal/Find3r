import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { KeyValueStore } from "effect/persistence"

import { SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { StoreFrom } from "@/client/adapter/store.adapter"
import { StoreName } from "@/client/config/finder.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, LookDefault, ViewMode } from "@/shared/config/look.config"

import { LookRepository, LookRepositoryLayer } from "./look.repository"
import { PlaceRepository, PlaceRepositoryLayer } from "./place.repository"

const layer = Layer.merge(LookRepositoryLayer, PlaceRepositoryLayer).pipe(Layer.provideMerge(KeyValueStore.layerMemory))
const test = it.layer(layer, { buildPerTest: true })

test("what a window remembers", (it) => {
  it.effect("brings the look and the place back", () =>
    Effect.gen(function* () {
      const [look, place] = [yield* LookRepository, yield* PlaceRepository]
      expect(yield* look.recall).toEqual(LookDefault)
      expect((yield* place.recall)._tag).toBe("None")
      const next = {
        view: ViewMode.GALLERY,
        field: SortField.SIZE,
        order: SortOrder.DESCENDING,
        group: GroupField.KIND,
        iconSize: IconSize.LARGE,
        itemInfo: false,
        detail: false
      }
      yield* look.remember(next)
      yield* place.remember(SampleLocation)
      expect(yield* look.recall).toEqual(next)
      expect(yield* place.recall).toMatchObject({ value: SampleLocation })
      yield* place.remember(null)
      expect((yield* place.recall)._tag).toBe("None")
    })
  )

  it.effect("still finds the place that version 0.1 left", () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const old = { place: SampleLocation, mode: "column", field: "size", order: "descending" }
      yield* store.set(StoreName.DESK, JSON.stringify(old))
      expect(yield* (yield* PlaceRepository).recall).toMatchObject({ value: SampleLocation })
      expect(yield* (yield* LookRepository).recall).toEqual(LookDefault)
    })
  )

  it.effect("takes the default for whatever it cannot read, and only for that", () =>
    Effect.gen(function* () {
      const [look, place] = [yield* LookRepository, yield* PlaceRepository]
      const store = yield* KeyValueStore.KeyValueStore
      yield* store.set(StoreName.LOOK, JSON.stringify({ view: "spiral", group: GroupField.SIZE, detail: "yes" }))
      expect(yield* look.recall).toEqual({ ...LookDefault, group: GroupField.SIZE })
      for (const text of ["{}", "nonsense", "[]", "null"]) {
        yield* store.set(StoreName.LOOK, text)
        yield* store.set(StoreName.DESK, text)
        expect(yield* look.recall).toEqual(LookDefault)
        expect((yield* place.recall)._tag).toBe("None")
      }
    })
  )
})

it.effect("opens with the defaults in a browser that keeps nothing", () =>
  Effect.gen(function* () {
    const look = yield* LookRepository
    expect(yield* look.recall).toEqual(LookDefault)
    yield* look.remember({ ...LookDefault, view: ViewMode.ICON })
    expect(yield* look.recall).toMatchObject({ view: ViewMode.ICON })
  }).pipe(
    Effect.provide(
      LookRepositoryLayer.pipe(
        Layer.provide(
          StoreFrom(() => {
            throw new Error("storage is off")
          })
        )
      )
    )
  )
)
