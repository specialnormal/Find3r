import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Queue, Redacted, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"
import { vi } from "vitest"

import { ProviderReason } from "@/shared/config/error.config"
import { GroupField, ListingLimit, ListingPhase, RowKind, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingId, ListingTarget, Revision, type Arrangement, type Listing } from "@/shared/dto/listing.dto"
import { Selection } from "@/shared/dto/object.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory, type S3Seed } from "../adapter/s3.memory.adapter"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { CacheRepository } from "../repository/cache.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { ListingUsecase, ListingUsecaseFrom, ListingUsecaseLayer } from "./listing.usecase"

const endpoint = "https://one.test"
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const setting = {
  id: remoteId,
  name: "NAS",
  provider: Provider.MINIO,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
}
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const base = Layer.mergeAll(
  CacheMemoryRepositoryLayer,
  RemoteMemoryFrom({ remote: [{ setting, credential }] }),
  ObjectMemoryLayer,
  SecureRandom.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)
const layer = ListingUsecaseLayer.pipe(Layer.provideMerge(base))

const at = (prefix = "") => ({ remoteId, bucket, prefix: FolderPrefix.make(prefix) })
const folder = (prefix = "") => ListingTarget.cases.Folder.make({ location: at(prefix) })
const search = (start: string) => ListingTarget.cases.Search.make({ location: at(), start: KeyPrefix.make(start) })
const byName: Arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const unknown = ListingId.make("11111111-1111-4111-8111-111111111111")

const seed = (object: ReadonlyArray<string | S3Seed>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      object.map((item) => (typeof item === "string" ? { key: ObjectKey.make(item) } : item))
    )
  )
/** `size` keys whose byte order differs from their natural order. */
const many = (size: number, prefix = "") =>
  Array.from({ length: size }, (_, index): S3Seed => ({ key: ObjectKey.make(`${prefix}f${index}`) }))

const nameOf = Effect.fnUntraced(function* (
  { listingId, revision }: Pick<Listing, "listingId" | "revision">,
  offset = 0,
  limit = 500
) {
  const listing = yield* ListingUsecase
  const { row } = yield* listing.window({ listingId, revision, offset, limit })
  return row.map(({ name }) => name)
})

/** Watches in the background. `until` waits for a state, skipping the ones before it. */
const watch = Effect.fnUntraced(function* (listingId: ListingId) {
  const listing = yield* ListingUsecase
  const state = yield* Queue.unbounded<Listing>()
  const fiber = yield* Effect.forkChild(
    Stream.runForEach(listing.watch({ listingId }), (value) => Queue.offer(state, value))
  )
  const until = (test: (value: Listing) => boolean) =>
    Effect.gen(function* () {
      for (;;) {
        const value = yield* Queue.take(state)
        if (test(value)) return value
      }
    })
  return { fiber, state, until, phase: (phase: ListingPhase) => until((value) => value.phase === phase) }
})
const pageCall = Effect.flatMap(S3Memory, (memory) =>
  Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
)

it.effect("opens a small folder complete and in Finder order", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["trip/", "trip/b10.txt", "trip/b2.txt", "trip/Z/x", "trip/a/x", "trip/../x", "other"])
    const opened = yield* listing.open({ target: folder("trip/"), arrangement: byName })
    expect(opened).toMatchObject({ phase: "complete", complete: true, sorted: true, rowCount: 5, loadedCount: 5 })
    const { row } = yield* listing.window({ ...opened, offset: 0, limit: 500 })
    // The folder's own marker is not one of its rows.
    expect(row.map(({ name }) => name)).toEqual(["..", "a", "Z", "b2.txt", "b10.txt"])
    expect(row[0]).toMatchObject({ kind: RowKind.FOLDER, addressable: false })
    expect(row[3]).toEqual({
      kind: RowKind.OBJECT,
      key: "trip/b2.txt",
      name: "b2.txt",
      addressable: true,
      size: 0,
      modified: { epoch: 0, label: "1 Jan 1970, 07:00" },
      label: "Plain text"
    })
  }).pipe(Effect.provide(layer))
)

it.effect("answers with the first page and loads the rest only while watched", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(many(3_500))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    expect(opened).toMatchObject({ phase: "idle", complete: false, sorted: false, loadedCount: 1_000 })
    expect(yield* nameOf(opened, 0, 3)).toEqual(["f0", "f1", "f10"])
    yield* Effect.yieldNow
    expect(yield* pageCall).toBe(1)

    const seen = yield* watch(opened.listingId)
    expect(yield* Queue.take(seen.state)).toMatchObject({ phase: "loading", loadedCount: 1_000 })
    const done = yield* seen.phase(ListingPhase.COMPLETE)
    expect(done).toMatchObject({ complete: true, sorted: true, rowCount: 3_500, revision: opened.revision + 1 })
    expect(yield* pageCall).toBe(4)
    expect(yield* nameOf(done, 0, 3)).toEqual(["f0", "f1", "f2"])
    expect((yield* Effect.flip(nameOf(opened)))._tag).toBe("RevisionStale")
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("keeps its place when the watcher leaves and goes on when it returns", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(4_000))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("listObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
    const first = yield* watch(opened.listingId)
    yield* Deferred.await(arrived)
    yield* Fiber.interrupt(first.fiber)
    const before = yield* pageCall
    yield* Effect.yieldNow
    expect(yield* pageCall).toBe(before)

    const again = yield* listing.open({ target: folder(), arrangement: byName })
    expect(again).toMatchObject({ phase: "idle", loadedCount: 1_000 })
    expect(again.listingId).not.toBe(opened.listingId)
    const second = yield* watch(again.listingId)
    expect(yield* second.phase(ListingPhase.COMPLETE)).toMatchObject({ loadedCount: 4_000 })
    // The interrupted page is the only one read twice.
    expect(yield* pageCall).toBe(before + 3)
    yield* Fiber.interrupt(second.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect(
  "pauses at 100,000 and continues to 250,000 only when asked",
  () =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed(many(251_000))
      const arrangement: Arrangement = { ...byName, group: GroupField.KIND }
      const opened = yield* listing.open({ target: folder(), arrangement })
      expect(opened).toMatchObject({ sorted: false, group: [] })
      const seen = yield* watch(opened.listingId)
      // What is loaded is sorted and grouped as soon as loading rests. It stays labelled partial.
      const paused = yield* seen.phase(ListingPhase.PAUSED)
      expect(paused).toMatchObject({ loadedCount: ListingLimit.PAUSE, sorted: true, complete: false })
      expect(paused.group).toEqual([{ label: "Documents", count: ListingLimit.PAUSE }])
      // Another view of the same folder is sorted for the same reason.
      expect(yield* listing.open({ target: folder(), arrangement })).toMatchObject({ phase: "paused", sorted: true })
      const more = yield* listing.more({ listingId: opened.listingId })
      expect(more).toMatchObject({ phase: "loading" })
      // The groups go in a revision of their own before the first new row can come.
      const cleared = yield* seen.until(({ revision }) => revision > paused.revision)
      expect(cleared).toMatchObject({ loadedCount: ListingLimit.PAUSE, sorted: false, group: [] })
      expect(yield* seen.until(({ loadedCount }) => loadedCount > ListingLimit.PAUSE)).toMatchObject({ sorted: false })
      const full = yield* seen.phase(ListingPhase.FULL)
      expect(full).toMatchObject({ loadedCount: ListingLimit.MAXIMUM, complete: false, sorted: true })
      expect(full.group).toEqual([{ label: "Documents", count: ListingLimit.MAXIMUM }])
      expect(yield* listing.more({ listingId: opened.listingId })).toMatchObject({ phase: "full" })
      expect(yield* pageCall).toBe(250)
      yield* Fiber.interrupt(seen.fiber)
    }).pipe(Effect.provide(layer)),
  30_000
)

it.effect("sorts by every column with folders first and filters without regard to case", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed([
      { key: ObjectKey.make("b.txt"), size: 5, modifiedEpoch: 3_000 },
      { key: ObjectKey.make("a.pdf"), size: 9, modifiedEpoch: 1_000 },
      { key: ObjectKey.make("C.txt"), size: 5, modifiedEpoch: 2_000 },
      "z/x",
      "y/x"
    ])
    const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
    const show = (part: Partial<Arrangement>) =>
      Effect.flatMap(listing.arrange({ listingId, arrangement: { ...byName, ...part } }), (state) => nameOf(state))
    const descending = SortOrder.DESCENDING
    expect(yield* show({})).toEqual(["y", "z", "a.pdf", "b.txt", "C.txt"])
    expect(yield* show({ order: descending })).toEqual(["z", "y", "C.txt", "b.txt", "a.pdf"])
    expect(yield* show({ field: SortField.SIZE })).toEqual(["y", "z", "b.txt", "C.txt", "a.pdf"])
    expect(yield* show({ field: SortField.SIZE, order: descending })).toEqual(["y", "z", "a.pdf", "b.txt", "C.txt"])
    expect(yield* show({ field: SortField.MODIFIED })).toEqual(["y", "z", "a.pdf", "C.txt", "b.txt"])
    expect(yield* show({ field: SortField.KIND })).toEqual(["y", "z", "a.pdf", "b.txt", "C.txt"])
    expect(yield* show({ filter: "c" })).toEqual(["C.txt"])
    expect(yield* show({ filter: "none" })).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("groups rows after filtering, and leaves offsets, windows and frozen ranges to the rows alone", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["z/x", "b.txt", "a.jpg", "c.jpg", "d.txt", "e.zip"])
    const arrangement: Arrangement = { ...byName, group: GroupField.KIND }
    const opened = yield* listing.open({ target: folder(), arrangement })
    const count = (state: Listing) => state.group.map((one) => [one.label, one.count])
    expect(count(opened)).toEqual([
      ["Folders", 1],
      ["Images", 2],
      ["Documents", 2],
      ["Archives", 1]
    ])
    expect(yield* nameOf(opened)).toEqual(["z", "a.jpg", "c.jpg", "b.txt", "d.txt", "e.zip"])
    // From the last image to the first document. The header between them is nothing that could be chosen.
    const chosen = yield* listing.freeze({ ...opened, range: { start: 2, end: 4 } })
    expect(yield* listing.expand(Selection.cases.Manifest.make({ manifestId: chosen.manifestId, except: [] }))).toEqual(
      ["c.jpg", "b.txt"]
    )
    const { listingId } = opened
    const down = { ...arrangement, field: SortField.KIND, order: SortOrder.DESCENDING }
    const turned = yield* listing.arrange({ listingId, arrangement: down })
    expect(count(turned).map(([label]) => label)).toEqual(["Folders", "Archives", "Documents", "Images"])
    const filtered = yield* listing.arrange({ listingId, arrangement: { ...arrangement, filter: "jpg" } })
    expect(count(filtered)).toEqual([["Images", 2]])
    const none = yield* listing.arrange({ listingId, arrangement: { ...arrangement, filter: "nothing" } })
    expect(none).toMatchObject({ rowCount: 0, sorted: true, group: [] })
    expect((yield* listing.arrange({ listingId, arrangement: byName })).group).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("keeps the provider's order and shows no groups until loading rests", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(many(2_500))
    const arrangement: Arrangement = { ...byName, group: GroupField.NAME }
    const { listingId } = yield* listing.open({ target: folder(), arrangement })
    // Nobody watches, so more pages are still to come.
    const idle = yield* listing.arrange({ listingId, arrangement: { ...arrangement, filter: "f1" } })
    expect(idle).toMatchObject({ phase: "idle", sorted: false, group: [] })
    expect(yield* nameOf(idle, 0, 3)).toEqual(["f1", "f10", "f100"])
    yield* listing.arrange({ listingId, arrangement })
    const seen = yield* watch(listingId)
    const done = yield* seen.phase(ListingPhase.COMPLETE)
    expect(done).toMatchObject({ sorted: true, group: [{ label: "F", count: 2_500 }] })
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

/** Local time in Bangkok, the zone of `base`. */
const local = (text: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${text}+07:00`))
const dated = (name: string, text: string): S3Seed => ({ key: ObjectKey.make(name), modifiedEpoch: local(text) })
const labelOf = (state: Listing) => state.group.map((one) => `${one.label} ${one.count}`)

it.effect("names the days anew at midnight, under the same revision while no row moves", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* TestClock.setTime(local("2026-05-20T23:50:30"))
    yield* seed([
      dated("a", "2026-05-20T10:00"),
      dated("b", "2026-05-19T10:00"),
      dated("c", "2026-05-18T10:00"),
      dated("d", "2026-05-20T09:00")
    ])
    const group = GroupField.MODIFIED
    const newest: Arrangement = { ...byName, field: SortField.MODIFIED, order: SortOrder.DESCENDING, group }
    const same = yield* listing.open({ target: folder(), arrangement: newest })
    const moving = yield* listing.open({ target: folder(), arrangement: { ...byName, group } })
    const other = yield* listing.open({ target: folder(), arrangement: { ...byName, group: GroupField.NAME } })
    const today = ["Today 2", "Yesterday 1", "Previous 7 Days 1"]
    expect([labelOf(same), labelOf(moving)]).toEqual([today, today])
    const seen = [yield* watch(same.listingId), yield* watch(moving.listingId), yield* watch(other.listingId)] as const
    yield* TestClock.adjust("9 minutes")
    expect(yield* nameOf(same)).toEqual(["a", "d", "b", "c"])
    yield* TestClock.adjust("30 seconds")

    const tomorrow = ["Yesterday 2", "Previous 7 Days 2"]
    const renamed = yield* seen[0].until((state) => labelOf(state)[0] === tomorrow[0])
    expect([labelOf(renamed), renamed.revision]).toEqual([tomorrow, same.revision])
    // A selection made before midnight still means the same rows.
    expect(yield* nameOf(same)).toEqual(["a", "d", "b", "c"])
    const moved = yield* seen[1].until((state) => labelOf(state)[0] === tomorrow[0])
    expect(labelOf(moved)).toEqual(tomorrow)
    // b and c share a group now and are sorted by name inside it, which moves no row here.
    expect(moved.revision).toBe(moving.revision)
    const still = yield* listing.arrange({ listingId: other.listingId, arrangement: byName })
    expect(still.revision).toBe(other.revision + 1)
    yield* Fiber.interruptAll(seen.map(({ fiber }) => fiber))
  }).pipe(Effect.provide(layer))
)

it.effect("takes a new revision at midnight only when joining two days moves a row", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* TestClock.setTime(local("2026-05-20T22:00"))
    yield* seed([dated("a", "2026-05-18T10:00"), dated("b", "2026-05-19T10:00"), dated("c", "2026-05-20T10:00")])
    const arrangement: Arrangement = { ...byName, group: GroupField.MODIFIED }
    const opened = yield* listing.open({ target: folder(), arrangement })
    const seen = yield* watch(opened.listingId)
    yield* seen.phase(ListingPhase.COMPLETE)
    expect(yield* nameOf(opened)).toEqual(["c", "b", "a"])
    yield* TestClock.adjust("2 hours")
    const next = yield* seen.until((state) => labelOf(state).length === 2)
    expect([labelOf(next), next.revision]).toEqual([["Yesterday 1", "Previous 7 Days 2"], opened.revision + 1])
    expect(yield* nameOf(next)).toEqual(["c", "a", "b"])
    yield* Fiber.interrupt(seen.fiber)

    // Nobody watches over the next two midnights, so the first look afterwards puts it right.
    yield* TestClock.adjust("2 days")
    yield* listing.window({ ...next, offset: 0, limit: 1 })
    const back = yield* watch(opened.listingId)
    expect(labelOf(yield* Queue.take(back.state))).toEqual(["Previous 7 Days 3"])
    yield* Fiber.interrupt(back.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("applies a filter to rows that arrive later without moving the earlier ones", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(3_000))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const hold = yield* Deferred.make<void>()
    yield* memory.before("listObject", Deferred.await(hold))
    const seen = yield* watch(opened.listingId)
    yield* seen.phase(ListingPhase.LOADING)
    const filtered = yield* listing.arrange({
      listingId: opened.listingId,
      arrangement: { ...byName, filter: "F299" }
    })
    expect(filtered).toMatchObject({ phase: "loading", sorted: false, rowCount: 0 })
    yield* Deferred.succeed(hold, undefined)
    const done = yield* seen.phase(ListingPhase.COMPLETE)
    expect(yield* nameOf(done)).toEqual(["f299", ...Array.from({ length: 10 }, (_, index) => `f${2_990 + index}`)])
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("finds a row by key and by the start of its name", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["b", "a", "Card", "car"])
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const key = (value: string) => ({ _tag: "Key" as const, key: ObjectKey.make(value) })
    const name = (value: string) => ({ _tag: "Name" as const, name: value })
    const { listingId, revision } = opened
    // The answer names its revision, so that a client can tell a late one.
    expect(yield* listing.locate({ ...opened, seek: key("b") })).toEqual({ listingId, revision, offset: 1 })
    expect(yield* listing.locate({ ...opened, seek: key("gone") })).toEqual({ listingId, revision, offset: null })
    expect((yield* listing.locate({ ...opened, seek: name("CARD") })).offset).toBe(3)
    expect((yield* listing.locate({ ...opened, seek: name("x") })).offset).toBe(null)
    const stale = { ...opened, revision: Revision.make(opened.revision + 1) }
    expect(yield* Effect.flip(listing.locate({ ...stale, seek: name("x") }))).toMatchObject({
      _tag: "RevisionStale",
      current: opened.revision
    })
  }).pipe(Effect.provide(layer))
)

const keyOf = (name: ReadonlyArray<string>) => name.map((one) => ObjectKey.make(one))

it.effect("finds many rows of one revision in one pass", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["b", "a", "Card", "car"])
    const { listingId, revision } = yield* listing.open({ target: folder(), arrangement: byName })
    const key = keyOf(["car", "gone", "b", "car", "a"])
    expect(yield* listing.check({ listingId, revision, key })).toEqual({
      listingId,
      revision,
      offset: [2, null, 1, 2, 0],
      finished: true
    })
    const filtered = yield* listing.arrange({ listingId, arrangement: { ...byName, filter: "car" } })
    expect(yield* listing.check({ ...filtered, key })).toMatchObject({ offset: [0, null, null, 0, null] })
    expect(yield* Effect.flip(listing.check({ listingId, revision, key }))).toMatchObject({
      _tag: "RevisionStale",
      current: filtered.revision
    })
    yield* listing.close({ listingId })
    expect(yield* Effect.flip(listing.check({ ...filtered, key }))).toMatchObject({ _tag: "ListingExpired" })
  }).pipe(Effect.provide(layer))
)

it.effect("tells a row that is not there from one that is not there yet", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(3_000))
    const target = folder()
    const opened = yield* listing.open({ target, arrangement: byName })
    const key = keyOf(["f0", "f2999", "new"])
    const check = ({ listingId, revision }: Listing) =>
      Effect.map(listing.check({ listingId, revision, key }), ({ finished, offset }) => [finished, ...offset])
    // Nobody watches yet, so the load rests although more is there.
    expect(yield* check(opened)).toEqual([false, 0, null, null])
    const seen = yield* watch(opened.listingId)
    const done = yield* seen.phase(ListingPhase.COMPLETE)
    expect(yield* check(done)).toEqual([true, 0, 2_999, null])

    // Our own change is known before it is read, and until then the old rows answer.
    yield* seed([...many(3_000), "new"])
    const hold = yield* Deferred.make<void>()
    yield* memory.before("listObject", Deferred.await(hold))
    yield* listing.invalidate(target.location)
    expect(yield* check(done)).toEqual([false, 0, 2_999, null])
    yield* Deferred.succeed(hold, undefined)
    const next = yield* seen.until(({ complete, rowCount }) => complete && rowCount === 3_001)
    expect(yield* check(next)).toEqual([true, 0, 2_999, 3_000])

    // A page that failed proves nothing about the rows it had.
    yield* memory.fail({ after: 0 })
    yield* Effect.ignore(listing.refresh(next))
    const failed = yield* seen.phase(ListingPhase.FAILED)
    expect((yield* check(failed))[0]).toBe(false)
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("says that a row may still come for as long as a reload is on its way", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(["a"])
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const key = keyOf(["b"])
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("listObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
    const reload = yield* Effect.forkChild(listing.refresh(opened))
    yield* Deferred.await(arrived)
    expect(yield* listing.check({ ...opened, key })).toMatchObject({ finished: false, offset: [null] })
    yield* Deferred.succeed(hold, undefined)
    // The rows are the same, but whoever was told to wait must hear that it is over.
    const next = yield* Fiber.join(reload)
    expect(next).toMatchObject({ rowCount: 1, revision: opened.revision + 1 })
    expect(yield* listing.check({ ...next, key })).toMatchObject({ finished: true, offset: [null] })
  }).pipe(Effect.provide(layer))
)

it.effect("reads again on return when the watcher left before the first page of a reload", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(["a"])
    const target = folder()
    const { listingId } = yield* listing.open({ target, arrangement: byName })
    const first = yield* watch(listingId)
    yield* first.phase(ListingPhase.COMPLETE)
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("listObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
    yield* TestClock.adjust(ListingLimit.REVALIDATE_MILLIS + 1)
    yield* listing.open({ target, arrangement: byName })
    yield* Deferred.await(arrived)
    yield* Fiber.interrupt(first.fiber)
    yield* seed(["b"])
    yield* Deferred.succeed(hold, undefined)
    const second = yield* watch(listingId)
    expect(yield* second.until(({ rowCount }) => rowCount === 2)).toMatchObject({ phase: "complete" })
    yield* Fiber.interrupt(second.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("keeps the revision when a reload finds the same rows, and takes a new one for any difference", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    const row = (etag: string, modifiedEpoch = 1_000): S3Seed => ({ key: ObjectKey.make("a"), etag, modifiedEpoch })
    yield* seed([row('"1"'), ...many(2_500)])
    const opened = yield* listing.open({ target: folder(), arrangement: { ...byName, order: SortOrder.DESCENDING } })
    const seen = yield* watch(opened.listingId)
    const { revision } = yield* seen.phase(ListingPhase.COMPLETE)
    const again = Effect.gen(function* () {
      const before = yield* pageCall
      yield* listing.refresh(opened)
      // A long one is read to its end by the watcher.
      const next = yield* seen.until(({ phase }) => phase === ListingPhase.COMPLETE)
      expect(yield* pageCall).toBe(before + 3)
      return next.revision - revision
    })
    expect(yield* again).toBe(0)
    yield* seed([row('"2"')])
    expect(yield* again).toBe(1)
    yield* seed([row('"2"', 2_000)])
    expect(yield* again).toBe(2)
    expect(yield* again).toBe(2)
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("searches a prefix without offering folder markers as objects", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["trip/", "trip/a/", "trip/a/1", "tribe", "x"])
    const opened = yield* listing.open({ target: search("tri"), arrangement: byName })
    // Selecting a marker would select the whole folder.
    expect((yield* listing.window({ ...opened, offset: 0, limit: 9 })).row.map(({ key }) => key)).toEqual([
      "trip/a/1",
      "tribe"
    ])
  }).pipe(Effect.provide(layer))
)

it.effect("reloads a watched listing at once after our own change, and an unwatched one when opened", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["trip/a", "work/a"])
    const trip = yield* listing.open({ target: folder("trip/"), arrangement: byName })
    const root = yield* listing.open({ target: folder(), arrangement: byName })
    const found = yield* listing.open({ target: search("trip/"), arrangement: byName })
    const work = yield* listing.open({ target: folder("work/"), arrangement: byName })
    const seen = yield* watch(trip.listingId)
    yield* seen.phase(ListingPhase.COMPLETE)
    yield* seed(["trip/b", "work/b", "zoo/a"])
    yield* listing.invalidate(at("trip/"))
    expect(yield* seen.until((state) => state.rowCount === 2)).toMatchObject({ phase: "complete", sorted: true })
    const again = (target: ListingTarget) => Effect.flatMap(listing.open({ target, arrangement: byName }), nameOf)
    expect(yield* again(root.target)).toEqual(["trip", "work", "zoo"])
    expect(yield* again(found.target)).toEqual(["a", "b"])
    // Nobody said that work/ changed, so its cached rows are still good.
    expect(yield* again(work.target)).toEqual(["a"])
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("shows the old rows until a long reload is complete", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(2_500))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const seen = yield* watch(opened.listingId)
    const before = yield* seen.phase(ListingPhase.COMPLETE)
    yield* seed(["a-new"])
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const second = Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold))
    yield* memory.before("listObject", memory.before("listObject", second))
    yield* listing.invalidate(at())
    yield* Deferred.await(arrived)
    expect(yield* seen.phase(ListingPhase.LOADING)).toMatchObject({ rowCount: 2_500, revision: before.revision })
    expect(yield* nameOf(before, 0, 1)).toEqual(["f0"])
    yield* Deferred.succeed(hold, undefined)
    const after = yield* seen.phase(ListingPhase.COMPLETE)
    expect(after).toMatchObject({ rowCount: 2_501, revision: before.revision + 1 })
    expect(yield* nameOf(after, 0, 1)).toEqual(["a-new"])
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("drops a half-done reload when the watcher leaves and does it again on return", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(2_500))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const first = yield* watch(opened.listingId)
    yield* first.phase(ListingPhase.COMPLETE)
    yield* seed(["a-new"])
    const arrived = yield* Deferred.make<void>()
    const second = Effect.andThen(Deferred.succeed(arrived, undefined), Effect.never)
    yield* memory.before("listObject", memory.before("listObject", second))
    yield* listing.invalidate(at())
    yield* Deferred.await(arrived)
    yield* Fiber.interrupt(first.fiber)
    const back = yield* watch(opened.listingId)
    expect(yield* back.until((state) => state.rowCount === 2_501)).toMatchObject({ phase: "complete" })
    yield* Fiber.interrupt(back.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("revalidates a cached listing after thirty seconds, and a refresh reads it whatever its age", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["a"])
    const open = listing.open({ target: folder(), arrangement: byName })
    yield* open
    yield* seed(["b"])
    yield* TestClock.adjust(ListingLimit.REVALIDATE_MILLIS)
    const young = yield* open
    expect(young.rowCount).toBe(1)
    expect(yield* pageCall).toBe(1)
    yield* TestClock.adjust(1)
    const old = yield* open
    expect(old.rowCount).toBe(1)
    const seen = yield* watch(old.listingId)
    expect(yield* seen.until((state) => state.rowCount === 2)).toMatchObject({ revision: old.revision + 1 })
    yield* seed(["c"])
    expect(yield* listing.refresh({ listingId: young.listingId })).toMatchObject({ rowCount: 3 })
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("reports a failed page, keeps the rows and recovers on refresh", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* seed(many(2_500))
    yield* memory.fail({ after: 0 })
    const open = listing.open({ target: folder(), arrangement: byName })
    expect(yield* Effect.flip(open)).toMatchObject({ _tag: "ProviderError", reason: ProviderReason.UNREACHABLE })
    yield* memory.heal
    const opened = yield* open
    yield* memory.fail({ after: 0 })
    const seen = yield* watch(opened.listingId)
    expect(yield* seen.phase(ListingPhase.FAILED)).toMatchObject({
      loadedCount: 1_000,
      // Nothing more comes by itself, so the rows are put in order.
      sorted: true,
      failure: { reason: ProviderReason.UNREACHABLE }
    })
    const { listingId } = opened
    expect((yield* Effect.flip(listing.refresh({ listingId })))._tag).toBe("ProviderError")
    yield* memory.heal
    yield* listing.refresh({ listingId })
    expect(yield* seen.phase(ListingPhase.COMPLETE)).toMatchObject({ loadedCount: 2_500, failure: null })

    const remote = yield* RemoteRepository
    yield* remote.save({ ...setting, endpoint: "https://two.test" }, credential)
    yield* listing.invalidate(at())
    // Rows of two servers must never mix under one listing.
    expect((yield* seen.phase(ListingPhase.FAILED)).failure?.detail).toMatch(/another server/)
    yield* remote.remove(remoteId)
    yield* listing.invalidate(at())
    expect((yield* seen.until((state) => /removed/.test(state.failure?.detail ?? ""))).phase).toBe("failed")
    expect((yield* Effect.flip(open))._tag).toBe("RemoteNotFound")
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("evicts the least recent unwatched listing and never a watched one", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    for (const name of ["a", "b", "c", "d"]) yield* seed(many(1_700, `${name}/`))
    const load = Effect.fnUntraced(function* (name: string) {
      const opened = yield* listing.open({ target: folder(`${name}/`), arrangement: byName })
      const seen = yield* watch(opened.listingId)
      return { ...opened, ...seen }
    })
    const a = yield* load("a")
    yield* a.phase(ListingPhase.COMPLETE)
    const b = yield* load("b")
    yield* b.phase(ListingPhase.COMPLETE)
    yield* TestClock.adjust(1)
    yield* Fiber.interrupt(b.fiber)
    const c = yield* load("c")
    // b was not watched, so it made room.
    expect(yield* c.phase(ListingPhase.COMPLETE)).toMatchObject({ rowCount: 1_700 })
    expect(yield* Effect.flip(listing.window({ ...b, offset: 0, limit: 1 }))).toMatchObject({
      _tag: "ListingExpired"
    })
    expect((yield* Effect.flip(Stream.runDrain(listing.watch(b))))._tag).toBe("ListingExpired")

    const d = yield* load("d")
    const crowded = yield* d.phase(ListingPhase.CROWDED)
    expect(crowded).toMatchObject({ loadedCount: 1_000, sorted: true })
    // A reload that does not fit beside its old rows takes their place.
    yield* listing.refresh(a)
    yield* a.until(({ rowCount }) => rowCount < 1_700)
    expect(yield* a.phase(ListingPhase.COMPLETE)).toMatchObject({ rowCount: 1_700 })
    yield* Fiber.interrupt(a.fiber)
    // Room appears as soon as a listing is no longer watched.
    expect(yield* d.phase(ListingPhase.COMPLETE)).toMatchObject({ rowCount: 1_700 })
    yield* Fiber.interruptAll([c.fiber, d.fiber])
  }).pipe(Effect.provide(ListingUsecaseFrom(5_000).pipe(Layer.provideMerge(base))))
)

it.effect("forgets a closed listing and ends its watch", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["a"])
    const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
    const seen = yield* Effect.forkChild(Effect.flip(Stream.runDrain(listing.watch({ listingId }))))
    yield* Effect.yieldNow
    yield* listing.close({ listingId })
    yield* listing.close({ listingId })
    expect((yield* Fiber.join(seen))._tag).toBe("ListingExpired")
    for (const call of [
      listing.more({ listingId }),
      listing.refresh({ listingId }),
      listing.arrange({ listingId: unknown, arrangement: byName })
    ]) {
      expect((yield* Effect.flip(call))._tag).toBe("ListingExpired")
    }
  }).pipe(Effect.provide(layer))
)

it.effect("drops views that nobody has used for a quarter of an hour", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["a"])
    const open = listing.open({ target: folder(), arrangement: byName })
    const [old, watched] = [yield* open, yield* open]
    const seen = yield* watch(watched.listingId)
    yield* Queue.take(seen.state)
    yield* TestClock.adjust("16 minutes")
    yield* seed(["b"])
    yield* open
    expect((yield* Effect.flip(nameOf(old)))._tag).toBe("ListingExpired")
    // The open also revalidated the shared rows.
    expect(yield* seen.until(({ revision }) => revision > watched.revision)).toMatchObject({ rowCount: 2 })
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("freezes exactly the rows shown, whatever loads or changes later", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["d/x", { key: ObjectKey.make("a.tmp"), size: 3 }, { key: ObjectKey.make("b.txt"), size: 4 }])
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const { listingId } = opened
    const all = yield* listing.freeze({ ...opened, range: null })
    const { revision } = opened
    expect(all).toMatchObject({ listingId, revision, count: 3, folderCount: 1, size: 7, moreExist: false })
    const part = yield* listing.freeze({ ...opened, range: { start: 1, end: 2 } })
    expect(part).toMatchObject({ start: 1, end: 2, count: 1 })
    // What is not there cannot be frozen, and the answer says so.
    for (const [start, end, from, to] of [
      [2, 9, 2, 3],
      [5, 9, 3, 3],
      [2, 1, 2, 2]
    ] as const) {
      const less = yield* listing.freeze({ ...opened, range: { start, end } })
      expect(less).toMatchObject({ start: from, end: to, count: to - from })
    }
    // With a filter, Select All means what the user sees.
    const filtered = yield* listing.arrange({ listingId, arrangement: { ...byName, filter: ".tmp" } })
    const shown = yield* listing.freeze({ ...filtered, range: null })
    expect((yield* Effect.flip(listing.freeze({ ...opened, range: null })))._tag).toBe("RevisionStale")
    yield* listing.close({ listingId })
    const key = ({ manifestId }: { readonly manifestId: string }, except: ReadonlyArray<ObjectKey> = []) =>
      listing.expand(Selection.cases.Manifest.make({ manifestId, except }))
    expect(yield* key(all)).toEqual(["d/", "a.tmp", "b.txt"])
    expect(yield* key(all, [ObjectKey.make("d/")])).toEqual(["a.tmp", "b.txt"])
    expect(yield* key(part)).toEqual(["a.tmp"])
    expect(yield* key(shown)).toEqual(["a.tmp"])
    expect(yield* listing.expand(Selection.cases.Pick.make({ key: [ObjectKey.make("q")] }))).toEqual(["q"])
    yield* listing.release({ manifestId: part.manifestId })
    yield* listing.release({ manifestId: part.manifestId })
    expect((yield* Effect.flip(key(part)))._tag).toBe("ManifestExpired")
    yield* TestClock.adjust("14 minutes")
    yield* key(all)
    yield* TestClock.adjust("14 minutes")
    expect(yield* key(all)).toHaveLength(3)
    expect((yield* Effect.flip(key(shown)))._tag).toBe("ManifestExpired")
  }).pipe(Effect.provide(layer))
)

it.effect("gives an equal arrangement no new revision, so that a selection outlives it", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(many(20_000))
    const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
    const seen = yield* watch(listingId)
    const opened = yield* seen.phase(ListingPhase.COMPLETE)
    const all = yield* listing.freeze({ ...opened, range: null })
    expect(yield* listing.arrange({ listingId, arrangement: { ...byName } })).toEqual(opened)
    expect(yield* listing.freeze({ ...opened, range: null })).toMatchObject({ count: all.count })

    // Asked for again while it is still being sorted, as by a client that heard nothing.
    const down = { ...byName, order: SortOrder.DESCENDING }
    const [first, second] = yield* Effect.all(
      [listing.arrange({ listingId, arrangement: down }), listing.arrange({ listingId, arrangement: { ...down } })],
      { concurrency: 2 }
    )
    expect(second).toEqual(first)
    expect([first.revision, yield* nameOf(second, 0, 1)]).toEqual([opened.revision + 1, ["f19999"]])

    // Whoever asked may go before it is sorted. The next one must not get the old order under the new name.
    const gone = yield* Effect.forkChild(listing.arrange({ listingId, arrangement: byName }))
    yield* Effect.yieldNow
    yield* Fiber.interrupt(gone)
    const again = yield* listing.arrange({ listingId, arrangement: byName })
    expect([again.arrangement, yield* nameOf(again, 0, 1)]).toEqual([byName, ["f0"]])
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

// Turns of the event loop into the sorting of a reload. The last ones fall just before its rows become the shown ones.
it.effect.each([5, 25, 36, 37, 38, 39])(
  "answers for one revision with the same rows, rearranged at turn %i",
  (moment) =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      const more = many(20_000)
      yield* seed(more)
      const target = folder()
      const { listingId } = yield* listing.open({ target, arrangement: byName })
      const watched = yield* watch(listingId)
      yield* watched.phase(ListingPhase.COMPLETE)
      const other = yield* Effect.forEach([1, 2, 3], () => listing.open({ target, arrangement: byName }))
      const view = [listingId, ...other.map((one) => one.listingId)]

      /** The first row of every revision that anybody could see. */
      const seen = new Map<string, ReadonlyArray<string>>()
      const look = Effect.fnUntraced(
        function* (id: ListingId) {
          const range = { start: 0, end: 1 }
          const asked = yield* Effect.flip(listing.freeze({ listingId: id, revision: Revision.make(1_000_000), range }))
          if (asked._tag !== "RevisionStale") return yield* Effect.die(asked)
          const revision = Revision.make(asked.current)
          const note = (key: ReadonlyArray<string>) => {
            const name = `${view.indexOf(id)} at ${revision}`
            const known = seen.get(name) ?? key
            seen.set(name, known)
            expect(key, name).toEqual(known)
          }
          const { row } = yield* listing.window({ listingId: id, revision, offset: 0, limit: 1 })
          note(row.map(({ key }) => key))
          const { manifestId } = yield* listing.freeze({ listingId: id, revision, range })
          note(yield* listing.expand({ _tag: "Manifest", manifestId, except: [] }))
          const seek = { _tag: "Key", key: ObjectKey.make(row[0]?.key ?? "") } as const
          expect((yield* listing.locate({ listingId: id, revision, seek })).offset).toBe(0)
        },
        Effect.catchTag(["RevisionStale"], () => Effect.void)
      )

      yield* seed([...more, "a"])
      const last = 2 * (yield* pageCall) + 1
      let busy = true
      const done = watched.until(({ complete, rowCount }) => complete && rowCount === 20_001)
      const reading = yield* Effect.forkChild(Effect.tap(done, () => Effect.sync(() => (busy = false))))
      yield* Effect.forkChild(listing.refresh({ listingId }))
      let sorting = 0
      while (busy) {
        // The last page is in and the orders are being worked out.
        if ((yield* pageCall) === last && ++sorting === moment) {
          for (const id of view.slice(1, 3)) {
            const arrangement = { ...byName, group: GroupField.NAME, filter: id === view[1] ? "" : "f" }
            yield* Effect.forkChild(listing.arrange({ listingId: id, arrangement }))
          }
        }
        yield* Effect.forEach(view, look, { discard: true })
        yield* Effect.yieldNow
      }
      yield* Fiber.join(reading)
      expect(sorting).toBeGreaterThanOrEqual(moment)
      // Every view was seen before and after.
      expect(seen.size).toBeGreaterThanOrEqual(2 * view.length)
    }).pipe(Effect.scoped, Effect.provide(layer))
)

it.effect("never sorts so much at once that other requests wait", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    // Every kind has a name of its own.
    yield* seed(Array.from({ length: 20_000 }, (_, index) => `f.x${index}`))
    const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
    yield* (yield* watch(listingId)).phase(ListingPhase.COMPLETE)
    const sort = vi.spyOn(Array.prototype, "sort")
    yield* Effect.addFinalizer(() => Effect.sync(() => sort.mockRestore()))
    const longest = Effect.fnUntraced(function* (arrangement: Arrangement) {
      sort.mockClear()
      const { group } = yield* listing.arrange({ listingId, arrangement })
      return { group, size: Math.max(...sort.mock.contexts.map((list) => (Array.isArray(list) ? list.length : 0))) }
    })
    expect((yield* longest({ ...byName, field: SortField.KIND })).size).toBeLessThanOrEqual(1_024)
    const grouped = yield* longest({ ...byName, group: GroupField.KIND })
    expect(grouped.size).toBeLessThanOrEqual(1_024)
  }).pipe(Effect.scoped, Effect.provide(layer))
)

it.effect("says when the provider holds more than was selected", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(many(1_500))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    expect(yield* listing.freeze({ ...opened, range: null })).toMatchObject({ count: 1_000, moreExist: true })
  }).pipe(Effect.provide(layer))
)

it.effect(
  "the last of two arrangements wins, however long the first one sorts",
  () =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed(many(30_000))
      const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
      const seen = yield* watch(listingId)
      yield* seen.phase(ListingPhase.COMPLETE)
      const by = (order: SortOrder) =>
        listing.arrange({ listingId, arrangement: { ...byName, field: SortField.SIZE, order, filter: "f1" } })
      const first = yield* Effect.forkChild(by(SortOrder.ASCENDING), { startImmediately: true })
      const last = yield* listing.arrange({ listingId, arrangement: { ...byName, order: SortOrder.DESCENDING } })
      yield* Fiber.join(first)
      const now = yield* listing.open({ target: folder(), arrangement: byName })
      expect(now.rowCount).toBe(30_000)
      expect(last.arrangement.order).toBe(SortOrder.DESCENDING)
      expect(yield* nameOf(last, 0, 2)).toEqual(["f29999", "f29998"])
      yield* Fiber.interrupt(seen.fiber)
    }).pipe(Effect.provide(layer)),
  30_000
)

it.effect(
  "a view rearranged while its rows are being sorted ends in the new order",
  () =>
    Effect.gen(function* () {
      const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
      yield* seed(many(30_000))
      const { listingId } = yield* listing.open({ target: folder(), arrangement: byName })
      const seen = yield* watch(listingId)
      // The last page is in and sorting has begun when the wish changes.
      while ((yield* memory.call).length < 30) yield* Effect.yieldNow
      yield* listing.arrange({ listingId, arrangement: { ...byName, order: SortOrder.DESCENDING } })
      const done = yield* seen.phase(ListingPhase.COMPLETE)
      const [state] = yield* Stream.runCollect(Stream.take(listing.watch({ listingId }), 1))
      expect(done.rowCount).toBe(30_000)
      expect(yield* nameOf(state ?? done, 0, 2)).toEqual(["f29999", "f29998"])
      yield* Fiber.interrupt(seen.fiber)
    }).pipe(Effect.provide(layer)),
  30_000
)

it.effect("a change elsewhere reloads nothing here, and a stale selection is refused", () =>
  Effect.gen(function* () {
    const listing = yield* ListingUsecase
    yield* seed(["a/1", "b/1"])
    const opened = yield* listing.open({ target: folder("a/"), arrangement: byName })
    const seen = yield* watch(opened.listingId)
    const before = yield* pageCall
    yield* listing.invalidate({ ...at("a/"), bucket: BucketName.make("other") })
    yield* listing.invalidate(at("b/"))
    for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
    expect(yield* pageCall).toBe(before)
    const { listingId, revision } = yield* listing.arrange({ listingId: opened.listingId, arrangement: byName })
    const stale = listing.freeze({ listingId, revision: Revision.make(revision + 1), range: null })
    expect(yield* Effect.flip(stale)).toMatchObject({ _tag: "RevisionStale", current: revision })
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

/** The listing layer with a count of every copy it asks the cache to save. */
const countedListing = (onSave: () => void) =>
  ListingUsecaseLayer.pipe(
    Layer.provideMerge(
      Layer.effect(
        CacheRepository,
        Effect.map(CacheRepository, (own) => ({
          ...own,
          listing: {
            ...own.listing,
            save: (owner, address, copy) =>
              Effect.tap(own.listing.save(owner, address, copy), () => Effect.sync(onSave))
          }
        }))
      ).pipe(Layer.provideMerge(base))
    )
  )

it.effect("coalesces repeated invalidations and skips the cache save when the rows did not change", () =>
  Effect.gen(function* () {
    let saves = 0
    yield* Effect.gen(function* () {
      const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
      yield* memory.seed(endpoint, bucket, many(50))
      const opened = yield* listing.open({ target: folder(), arrangement: byName })
      const seen = yield* watch(opened.listingId)
      yield* seen.phase(ListingPhase.COMPLETE)
      const pages = () =>
        Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
      expect(saves).toBe(1)
      const initial = yield* pages()

      // The first background reload runs at once and finds the same rows.
      yield* listing.invalidate(at())
      yield* seen.phase(ListingPhase.COMPLETE)
      expect(yield* pages()).toBe(initial + 1)
      expect(saves).toBe(1)

      // A second one waits for quiet and stays honestly unfinished meanwhile.
      yield* listing.invalidate(at())
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      expect(yield* pages()).toBe(initial + 1)
      expect((yield* listing.check({ ...opened, key: [ObjectKey.make("f0")] })).finished).toBe(false)
      yield* TestClock.adjust(ListingLimit.REFRESH_QUIET_MILLIS)
      yield* seen.phase(ListingPhase.COMPLETE)
      expect(yield* pages()).toBe(initial + 2)
      expect(saves).toBe(1)
      yield* Fiber.interrupt(seen.fiber)
    }).pipe(Effect.provide(countedListing(() => saves++)))
  })
)

it.effect("bounds how long continuous changes delay a background reload", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* memory.seed(endpoint, bucket, many(50))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const seen = yield* watch(opened.listingId)
    yield* seen.phase(ListingPhase.COMPLETE)
    const pages = () =>
      Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
    yield* listing.invalidate(at())
    yield* seen.phase(ListingPhase.COMPLETE)
    const base = yield* pages()
    const step = 1_000
    const until = Math.floor(ListingLimit.REFRESH_MAX_MILLIS / step)
    for (let turn = 0; turn < until - 1; turn++) {
      yield* listing.invalidate(at())
      yield* TestClock.adjust(step)
      for (let inner = 0; inner < 5; inner++) yield* Effect.yieldNow
    }
    expect(yield* pages()).toBe(base)
    // One more change at the bound cannot postpone it further.
    yield* listing.invalidate(at())
    yield* TestClock.adjust(step)
    for (let turn = 0; turn < 100 && (yield* pages()) === base; turn++) {
      yield* TestClock.adjust(1)
      yield* Effect.yieldNow
    }
    expect(yield* pages()).toBe(base + 1)
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect("a manual refresh reloads at once while a background one waits", () =>
  Effect.gen(function* () {
    const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
    yield* memory.seed(endpoint, bucket, many(50))
    const opened = yield* listing.open({ target: folder(), arrangement: byName })
    const seen = yield* watch(opened.listingId)
    yield* seen.phase(ListingPhase.COMPLETE)
    const pages = () =>
      Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
    yield* listing.invalidate(at())
    yield* seen.phase(ListingPhase.COMPLETE)
    const base = yield* pages()
    yield* listing.invalidate(at())
    yield* listing.refresh({ listingId: opened.listingId })
    expect(yield* pages()).toBe(base + 1)
    yield* Fiber.interrupt(seen.fiber)
  }).pipe(Effect.provide(layer))
)

it.effect(
  "keeps a huge paused folder coalesced and safe while dirty",
  () =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed(many(ListingLimit.PAUSE + 10))
      const opened = yield* listing.open({ target: folder(), arrangement: byName })
      const seen = yield* watch(opened.listingId)
      const paused = yield* seen.phase(ListingPhase.PAUSED)
      expect(paused).toMatchObject({ loadedCount: ListingLimit.PAUSE, sorted: true })
      yield* listing.invalidate(at())
      expect((yield* listing.check({ ...paused, key: [ObjectKey.make("f0")] })).finished).toBe(false)
      const again = yield* seen.phase(ListingPhase.PAUSED)
      expect(again).toMatchObject({ rowCount: ListingLimit.PAUSE, sorted: true })
      const check = yield* listing.check({ ...again, key: [ObjectKey.make("f0")] })
      expect(check).toMatchObject({ finished: true, offset: [0] })
      yield* Fiber.interrupt(seen.fiber)
    }).pipe(Effect.provide(layer)),
  30_000
)
