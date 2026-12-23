import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { FinderMemory, FinderMemoryLayer, SampleKind, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { KindGroupOf, KindLabel } from "@/server/usecase/media.usecase"
import { GroupField, ListingLimit, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { EntryName, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget, type Arrangement, type Listing } from "@/shared/dto/listing.dto"

import { RecordWorld } from "./parity-world"

const byName: Arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const read = Effect.fnUntraced(function* ({ listingId, revision, rowCount }: Listing) {
  const client = yield* FinderClient
  const limit = ListingLimit.WINDOW
  const start = Array.from({ length: Math.ceil(rowCount / limit) }, (_, at) => at * limit)
  const window = yield* Effect.forEach(start, (offset) => client.ListingWindow({ listingId, revision, offset, limit }))
  return window.flatMap(({ row }) => row)
})
const nameOf = (listing: Listing) => Effect.map(read(listing), (row) => row.map(({ name }) => name))
const folder = (prefix: string) => (one: { readonly target: ListingTarget }) =>
  one.target._tag === "Folder" && one.target.location.prefix === prefix

it.effect("the web app's pretend server shows every recorded listing as the real one did", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const world = yield* RecordWorld
    yield* (yield* FinderMemory).follow(world)
    for (const { stage, target } of world.listing) {
      const [first] = stage
      for (const { field, group, offset, order, span } of first.arrangement) {
        const listing = yield* client.ListingOpen({ target, arrangement: { field, order, group, filter: "" } })
        expect(listing).toMatchObject({ phase: first.phase, group: span, sorted: true, rowCount: offset.length })
        expect(yield* read(listing)).toEqual(offset.map((at) => first.row[at]))
      }
    }
    const [home, office] = yield* client.RemoteList()
    expect(world.remote.map(({ remote }) => remote)).toEqual([home, office])
    const { bucket } = yield* client.BucketList({ remoteId: SampleLocation.remoteId })
    expect(bucket.map(({ name }) => name)).toEqual(["archive", "photo"])
    for (const { key, preview } of world.object) {
      expect(yield* client.PreviewDescribe(preview.ref), key).toEqual(preview)
    }
  }).pipe(Effect.provide(FinderMemoryLayer))
)

it.effect("goes on from a pause when asked, and from loading when the provider answers", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const memory = yield* FinderMemory
    const world = yield* RecordWorld
    yield* memory.follow(world)
    const arrangement = { ...byName, group: GroupField.KIND }
    const open = Effect.fnUntraced(function* (prefix: string) {
      const found = world.listing.find(folder(prefix))
      if (!found) return yield* Effect.die(prefix)
      const opened = yield* client.ListingOpen({ target: found.target, arrangement })
      const last = found.stage.at(-1)?.arrangement.find((one) => one.group === "kind" && one.field === "name")
      return { opened, last }
    })
    const many = yield* open("many/")
    expect(many.opened).toMatchObject({ phase: ListingPhase.PAUSED, sorted: true, complete: false, rowCount: 5 })
    const more = yield* client.ListingMore({ listingId: many.opened.listingId })
    expect(more).toMatchObject({ phase: ListingPhase.COMPLETE, complete: true, rowCount: 8, group: many.last?.span })
    expect(more.revision).toBeGreaterThan(many.opened.revision)

    const slow = yield* open("slow/")
    expect(slow.opened).toMatchObject({ phase: ListingPhase.LOADING, sorted: false, group: [], rowCount: 4 })
    // What is not there while it loads is only not there yet.
    const check = ({ listingId, revision }: Listing) =>
      Effect.map(
        client.ListingCheck({ listingId, revision, key: [ObjectKey.make("slow/none")] }),
        (one) => one.finished
      )
    expect([yield* check(more), yield* check(slow.opened)]).toEqual([true, false])
    // Asking for more does nothing while it still loads.
    expect((yield* client.ListingMore({ listingId: slow.opened.listingId })).rowCount).toBe(4)
    yield* memory.arrive
    const [now] = yield* client
      .ListingWatch({ listingId: slow.opened.listingId })
      .pipe(Stream.take(1), Stream.runCollect)
    expect(now).toMatchObject({ phase: ListingPhase.COMPLETE, sorted: true, group: slow.last?.span })
    // Read again, it begins with its first page once more.
    const again = yield* client.ListingRefresh({ listingId: slow.opened.listingId })
    expect(again).toMatchObject({ phase: ListingPhase.LOADING, rowCount: 4 })
    yield* memory.arrive
    const done = yield* client.ListingRefresh({ listingId: slow.opened.listingId })
    expect(done).toMatchObject({ phase: ListingPhase.COMPLETE, rowCount: 6 })
  }).pipe(Effect.provide(FinderMemoryLayer))
)

it.effect("filters a recorded listing without moving a row, and shows what was made in it", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const world = yield* RecordWorld
    yield* (yield* FinderMemory).follow(world)
    const target = world.listing.find(folder("trip/"))?.target
    if (!target) return yield* Effect.die("trip/")
    const arrangement = { ...byName, group: GroupField.KIND, filter: "S" }
    const filtered = yield* client.ListingOpen({ target, arrangement })
    expect(yield* nameOf(filtered)).toEqual(["sea.jpg", "sun.jpg"])
    expect(filtered.group).toEqual([{ label: "Images", count: 2 }])

    yield* client.FolderCreate({ location: target.location, name: EntryName.make("new") })
    const again = yield* client.ListingRefresh({ listingId: filtered.listingId })
    const all = yield* client.ListingArrange({ listingId: again.listingId, arrangement: byName })
    expect(yield* nameOf(all)).toEqual(["day", "new", "log.txt", "sea.jpg", "sun.jpg"])
  }).pipe(Effect.provide(FinderMemoryLayer))
)

it.effect("imitates the real orders, Kind among them, where nothing was recorded", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const memory = yield* FinderMemory
    const world = yield* RecordWorld
    const recorded = world.listing.find(folder("look/"))?.stage[0]
    if (!recorded) return yield* Effect.die("look/")
    const root = ListingTarget.cases.Folder.make({ location: SampleLocation })
    // The same rows, in the root of the sample bucket.
    yield* memory.fill(recorded.row.map((row) => ({ ...row, key: ObjectKey.make(row.name) })))
    for (const { field, group, offset, order, span } of recorded.arrangement) {
      // The dates of the samples are all "Earlier", so date groups are not imitated.
      if (group === GroupField.MODIFIED) continue
      const listing = yield* client.ListingOpen({ target: root, arrangement: { field, order, group, filter: "" } })
      expect(yield* nameOf(listing), `${field} ${order} ${group}`).toEqual(offset.map((at) => recorded.row[at]?.name))
      expect(listing.group).toEqual(span)
    }
  }).pipe(Effect.provide(FinderMemoryLayer))
)

it("names kinds as the server does", () => {
  for (const [extension, [label, group]] of Object.entries(SampleKind)) {
    expect([label, group]).toEqual([KindLabel(`a.${extension}`), KindGroupOf(`a.${extension}`)])
  }
  expect([KindLabel("a"), KindGroupOf("a")]).toEqual(["Document", "Documents"])
})
