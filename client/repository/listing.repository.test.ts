import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { FinderMemory, FinderMemoryLayer, ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { GroupField, ListingLimit, SortField, SortOrder } from "@/shared/config/listing.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import { Revision } from "@/shared/dto/listing.dto"

import { LackRow, ListingRepositoryLayer, OpenListing } from "./listing.repository"

const layer = ListingRepositoryLayer.pipe(Layer.provideMerge(FinderMemoryLayer))
const arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const target = { _tag: "Folder", location: SampleLocation } as const
const name = (index: number) => `${10_000 + index}.txt`

const openWith = Effect.fnUntraced(function* (count: number) {
  const memory = yield* FinderMemory
  yield* memory.fill(Array.from({ length: count }, (_, index) => ObjectRow(name(index), 1)))
  const { listingId, revision, rowCount } = yield* OpenListing.make({ target, arrangement }).effect
  const before = (yield* memory.call).length
  const lack = Effect.fnUntraced(function* (key: ReadonlyArray<string>, at = revision) {
    const gone = yield* LackRow.make({
      listingId,
      revision: at,
      rowCount,
      key: key.map((one) => ObjectKey.make(one))
    }).effect
    return { gone, call: (yield* memory.call).slice(before) }
  })
  return { lack, revision }
})

it.layer(layer, { buildPerTest: true })("which rows are gone", (it) => {
  it.effect("looks for a few keys one by one", () =>
    Effect.gen(function* () {
      const { lack } = yield* openWith(ListingLimit.WINDOW * 6)
      expect(yield* lack([name(0), "gone.txt", name(2_999)])).toEqual({
        gone: ["gone.txt"],
        call: ["ListingLocate", "ListingLocate", "ListingLocate"]
      })
    })
  )

  it.effect("reads a short folder at once when many keys are asked for", () =>
    Effect.gen(function* () {
      const count = ListingLimit.WINDOW + 1
      const { lack } = yield* openWith(count)
      const key = Array.from({ length: count + 1 }, (_, index) => name(index))
      expect(yield* lack(key)).toEqual({ gone: [name(count)], call: ["ListingWindow", "ListingWindow"] })
    })
  )

  it.effect("knows that an empty folder has none of them, and refuses to speak of other rows", () =>
    Effect.gen(function* () {
      const { lack, revision } = yield* openWith(0)
      expect(yield* lack(["a.txt"])).toEqual({ gone: ["a.txt"], call: [] })
      const { lack: late } = yield* openWith(9)
      const error = yield* Effect.flip(late(["a.txt"], Revision.make(revision + 1)))
      expect(error._tag).toBe("RevisionStale")
    })
  )
})
