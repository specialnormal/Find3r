import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Queue, Redacted, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { ProviderReason } from "@/shared/config/error.config"
import { GroupField, ListingLimit, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget, type Arrangement, type Listing } from "@/shared/dto/listing.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory, type S3Seed } from "../adapter/s3.memory.adapter"
import { CurrentTimer } from "../entity/report.entity"
import { CacheMemoryRepositoryFrom, MakeCacheKept, type CacheKept } from "../repository/cache.memory.repository"
import { CacheRepository, type CacheOwner } from "../repository/cache.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository } from "../repository/object.repository"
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
const byName: Arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const target = ListingTarget.cases.Folder.make({ location: { remoteId, bucket, prefix: FolderPrefix.make("a/") } })
const keyOf = (name: string) => ObjectKey.make(`a/${name}`)

const world = Layer.mergeAll(
  RemoteMemoryFrom({ remote: [{ setting, credential }] }),
  ObjectMemoryLayer,
  SecureRandom.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)

/** Two runs of Find3r, one after the other, on one provider and one cache. */
const twice = <A, E, B, F>(
  first: Effect.Effect<A, E, ListingUsecase | RemoteRepository | S3Memory>,
  second: (kept: CacheKept) => Effect.Effect<B, F, ListingUsecase | RemoteRepository | S3Memory>
) =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const run = Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(kept)))
    yield* Effect.provide(first, run)
    yield* TestClock.adjust("90 minutes")
    return yield* Effect.provide(second(kept), run)
  }).pipe(Effect.provide(world))

const seed = (...name: ReadonlyArray<string | S3Seed>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      name.map((one) => (typeof one === "string" ? { key: keyOf(one), modifiedEpoch: 0 } : one))
    )
  )
const open = Effect.flatMap(ListingUsecase, (listing) => listing.open({ target, arrangement: byName }))
const nameOf = Effect.fnUntraced(function* ({ listingId, revision }: Listing) {
  const { row } = yield* (yield* ListingUsecase).window({ listingId, revision, offset: 0, limit: 500 })
  return row.map(({ name }) => name)
})
const pageCall = Effect.flatMap(S3Memory, (memory) =>
  Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
)
const watch = Effect.fnUntraced(function* ({ listingId }: Listing) {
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
  return { fiber, until }
})
/** Holds the next page back until `go` runs. */
const holdPage = Effect.gen(function* () {
  const memory = yield* S3Memory
  const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  yield* memory.before("listObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
  return { arrived: Deferred.await(arrived), go: Deferred.succeed(hold, undefined) }
})
const seen = { epoch: 0, label: "1 Jan 1970, 07:00" }

it.effect("shows what a folder held last time at once, and reads it again as soon as it is watched", () =>
  twice(Effect.andThen(seed("b10", "b2", "Z/x"), open), () =>
    Effect.gen(function* () {
      yield* seed("c")
      const before = yield* pageCall
      const copy = yield* open
      expect(copy).toMatchObject({ phase: "idle", complete: false, sorted: true, rowCount: 3, seen })
      expect(yield* nameOf(copy)).toEqual(["Z", "b2", "b10"])
      expect(yield* pageCall).toBe(before)
      const watched = yield* watch(copy)
      expect(yield* watched.until(() => true)).toMatchObject({ phase: "loading", seen })
      const now = yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      expect(now).toMatchObject({ rowCount: 4, revision: copy.revision + 1, complete: true })
      expect(now.seen).toBeUndefined()
      expect(yield* pageCall).toBe(before + 1)
      yield* Fiber.interrupt(watched.fiber)
    })
  )
)

it.effect("keeps the revision when nothing changed, over many pages too", () =>
  twice(
    Effect.gen(function* () {
      yield* seed(...Array.from({ length: 2_500 }, (_, index) => `f${index}`))
      const watched = yield* watch(yield* open)
      yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      yield* Fiber.interrupt(watched.fiber)
    }),
    () =>
      Effect.gen(function* () {
        const copy = yield* open
        expect(copy).toMatchObject({ rowCount: 2_500, seen })
        const watched = yield* watch(copy)
        const now = yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
        expect([now.revision, now.seen]).toEqual([copy.revision, undefined])
        yield* Fiber.interrupt(watched.fiber)
      })
  )
)

it.effect("proves nothing with a copy, and freezes rows only once they are read again", () =>
  twice(Effect.andThen(seed("b", "c"), open), () =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      const page = yield* holdPage
      const copy = yield* open
      const check = yield* listing.check({ ...copy, key: [keyOf("b")] })
      expect(check).toMatchObject({ finished: false, offset: [null] })
      // Nobody watches, so the freeze itself has the rows read. The provider may take as long as it likes.
      const freeze = yield* Effect.forkChild(listing.freeze({ ...copy, range: null }))
      yield* page.arrived
      yield* TestClock.adjust("1 minute")
      expect(freeze.pollUnsafe()).toBeUndefined()
      yield* page.go
      expect(yield* Fiber.join(freeze)).toMatchObject({ count: 2, revision: copy.revision })
      expect(yield* listing.check({ ...copy, key: [keyOf("b")] })).toMatchObject({ finished: true, offset: [0] })
    })
  )
)

it.effect("freezes nothing when the rows are others by now, even under the same names", () =>
  twice(Effect.andThen(seed("b"), open), () =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed({ key: keyOf("b"), modifiedEpoch: 0, etag: '"another"' })
      const copy = yield* open
      expect(yield* Effect.flip(listing.freeze({ ...copy, range: null }))).toMatchObject({ _tag: "RevisionStale" })
    })
  )
)

it.effect("ends a freeze that waits when the listing is closed or cannot be read", () =>
  twice(Effect.andThen(seed("b"), open), () =>
    Effect.gen(function* () {
      const [listing, memory] = [yield* ListingUsecase, yield* S3Memory]
      const page = yield* holdPage
      const [closed, copy] = [yield* open, yield* open]
      const freeze = yield* Effect.forkChild(Effect.flip(listing.freeze({ ...closed, range: null })))
      yield* page.arrived
      yield* listing.close(closed)
      expect(yield* Fiber.join(freeze)).toMatchObject({ _tag: "ListingExpired" })
      yield* memory.fail({ after: 0, reason: ProviderReason.UNREACHABLE })
      yield* page.go
      expect(yield* Effect.flip(listing.freeze({ ...copy, range: null }))).toMatchObject({ _tag: "ProviderError" })

      // Offline, the copy stays on screen and says why.
      const watched = yield* watch(copy)
      const failed = yield* watched.until(({ phase }) => phase === ListingPhase.FAILED)
      expect(failed).toMatchObject({ seen, rowCount: 1, failure: { reason: ProviderReason.UNREACHABLE } })
      expect(yield* nameOf(failed)).toEqual(["b"])
      yield* memory.heal
      yield* listing.refresh(copy)
      const now = yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      expect(now.seen).toBeUndefined()
      yield* Fiber.interrupt(watched.fiber)
    })
  )
)

it.effect("shows no copy from before our own change, in the folder or above it", () =>
  twice(
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed("b")
      yield* open
      yield* listing.invalidate({ remoteId, bucket, prefix: FolderPrefix.make("a/deep/er/") })
    }),
    (kept) =>
      Effect.gen(function* () {
        expect(kept.listing.size).toBe(0)
        expect((yield* open).seen).toBeUndefined()
        expect(kept.listing.size).toBe(1)
      })
  )
)

it.effect("keeps folders only, whole or up to the pause, and for as long as the remote is the same", () =>
  twice(
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed(...Array.from({ length: 1_500 }, (_, index) => `f${index}`))
      // Its first page only, since nobody watches.
      yield* open
      const search = ListingTarget.cases.Search.make({ location: target.location, start: KeyPrefix.make("a/f1") })
      yield* listing.open({ target: search, arrangement: byName })
    }),
    (kept) => Effect.sync(() => expect(kept.listing.size).toBe(0))
  )
)

it.effect("keeps a very large folder up to the pause", () =>
  twice(
    Effect.gen(function* () {
      yield* seed(...Array.from({ length: ListingLimit.PAUSE + 1 }, (_, index) => `f${index}`))
      const watched = yield* watch(yield* open)
      yield* watched.until(({ phase }) => phase === ListingPhase.PAUSED)
      yield* Fiber.interrupt(watched.fiber)
    }),
    () =>
      Effect.gen(function* () {
        const copy = yield* open
        expect(copy).toMatchObject({ rowCount: ListingLimit.PAUSE, seen })
        const watched = yield* watch(copy)
        const now = yield* watched.until(({ phase }) => phase === ListingPhase.PAUSED)
        expect(now).toMatchObject({ revision: copy.revision, complete: false })
        yield* Fiber.interrupt(watched.fiber)
      })
  )
)

it.effect("shows and proves nothing of what another credential saw", () =>
  twice(Effect.andThen(seed("b"), open), () =>
    Effect.gen(function* () {
      const [listing, remote] = [yield* ListingUsecase, yield* RemoteRepository]
      const old = yield* open
      expect(old.seen).toEqual(seen)
      yield* remote.save(setting, credential)
      const now = yield* open
      expect(now.seen).toBeUndefined()
      expect(yield* Effect.flip(listing.check({ ...old, key: [keyOf("b")] }))).toMatchObject({ _tag: "ListingExpired" })
      // Nobody opened anything since, and the reload finds out.
      yield* remote.save(setting, credential)
      expect(yield* Effect.flip(listing.refresh(now))).toMatchObject({ _tag: "ProviderError" })
      expect(yield* Effect.flip(listing.check({ ...now, key: [keyOf("b")] }))).toMatchObject({ _tag: "ListingExpired" })
    })
  )
)

it.effect("drops the copy before a request of ours, even in a run that opened nothing", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteRepository
    const owner = yield* remote.connect(remoteId)
    const kept = MakeCacheKept()
    const run = Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(kept)))
    yield* Effect.provide(Effect.andThen(seed("b"), open), run)
    expect(kept.listing.size).toBe(1)
    yield* Effect.provide(
      Effect.flatMap(ListingUsecase, (listing) =>
        listing.write(
          owner,
          { bucket, key: keyOf("deep/new") },
          Effect.sync(() => expect(kept.listing.size).toBe(0))
        )
      ),
      run
    )
    expect(kept.listing.size).toBe(0)
  }).pipe(Effect.provide(world))
)

/** Runs `work` on a kept folder whose first copy is unpacked only when `go` runs. */
const unpacking = <A, E>(
  work: (page: {
    readonly arrived: Effect.Effect<void>
    readonly go: Effect.Effect<boolean>
    readonly kept: CacheKept
    readonly owner: CacheOwner
  }) => Effect.Effect<A, E, ListingUsecase | RemoteRepository | S3Memory>,
  room?: number
) =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const cache = CacheMemoryRepositoryFrom(kept)
    yield* Effect.provide(Effect.andThen(seed("b"), open), Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(cache)))
    const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    let first = true
    const slow = Layer.effect(
      CacheRepository,
      Effect.map(CacheRepository, (own) => ({
        ...own,
        listing: {
          ...own.listing,
          read: (...input: Parameters<typeof own.listing.read>) =>
            Effect.tap(own.listing.read(...input), () => {
              if (!first) return Effect.void
              first = false
              return Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold))
            })
        }
      }))
    ).pipe(Layer.provide(cache))
    const page = { arrived: Deferred.await(arrived), go: Deferred.succeed(hold, undefined), kept, owner }
    const listing = room === undefined ? ListingUsecaseLayer : ListingUsecaseFrom(room)
    yield* Effect.provide(work(page), Layer.fresh(listing).pipe(Layer.provide(slow)))
  }).pipe(Effect.provide(world))

it.effect("takes no copy that we changed while it was unpacked", () =>
  unpacking(({ arrived, go, owner }) =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      const opening = yield* Effect.forkChild(open)
      yield* arrived
      yield* listing.write(owner, { bucket, key: keyOf("b") }, Effect.void)
      yield* go
      expect((yield* Fiber.join(opening)).seen).toBeUndefined()
    })
  )
)

it.effect("takes no copy that we changed while it was unpacked, even when a newer look was kept since", () =>
  unpacking(
    ({ arrived, go, kept, owner }) =>
      Effect.gen(function* () {
        const listing = yield* ListingUsecase
        const opening = yield* Effect.forkChild(open)
        yield* arrived
        // Another folder needs the room, so the next look at this one starts afresh.
        const elsewhere = ListingTarget.cases.Folder.make({
          location: { remoteId, bucket, prefix: FolderPrefix.make("other/") }
        })
        yield* listing.open({ target: elsewhere, arrangement: byName })
        yield* listing.write(owner, { bucket, key: keyOf("c") }, seed("c"))
        expect(yield* open).toMatchObject({ rowCount: 2 })
        expect(kept.listing.size).toBeGreaterThan(0)
        yield* go
        const late = yield* Fiber.join(opening)
        expect([late.seen, late.rowCount]).toEqual([undefined, 2])
      }),
    1
  )
)

it.effect("shows nothing of another credential to somebody who asked before it changed", () =>
  unpacking(({ arrived, go }) =>
    Effect.gen(function* () {
      const [memory, remote] = [yield* S3Memory, yield* RemoteRepository]
      const opening = yield* Effect.forkChild(open)
      yield* arrived
      yield* remote.save(setting, credential)
      yield* open
      const before = (yield* memory.call).length
      yield* go
      const late = yield* Fiber.join(opening)
      expect(late.seen).toBeUndefined()
      expect(yield* nameOf(late)).toEqual(["b"])
      // It joined the listing of the new credential.
      expect((yield* memory.call).length).toBe(before)
    })
  )
)

it.effect("neither shows nor keeps rows from before a request of ours while its answer is out", () =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const run = Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(kept)))
    yield* Effect.provide(Effect.andThen(seed("b"), open), run)
    const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
    yield* Effect.gen(function* () {
      const listing = yield* ListingUsecase
      const page = yield* holdPage
      const copy = yield* open
      expect(copy.seen).toBeDefined()
      const watched = yield* watch(copy)
      yield* page.arrived
      const [sent, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const request = Effect.andThen(Deferred.succeed(sent, undefined), Deferred.await(answer))
      const writing = yield* Effect.forkChild(listing.write(owner, { bucket, key: keyOf("c") }, request))
      yield* Deferred.await(sent)
      expect(kept.listing.size).toBe(0)
      const second = yield* Effect.forkChild(open)
      yield* Effect.yieldNow
      yield* page.go
      expect((yield* Fiber.join(second)).seen).toBeUndefined()
      yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      expect(kept.listing.size).toBe(0)
      // What is read meanwhile may be from before it as well.
      yield* listing.refresh(copy)
      expect(kept.listing.size).toBe(0)
      yield* seed("c")
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(writing)
      yield* listing.refresh(copy)
      expect(Array.from(kept.listing.values(), ({ row }) => row.length)).toEqual([2])
      yield* Fiber.interrupt(watched.fiber)
    }).pipe(Effect.provide(run))
  }).pipe(Effect.provide(world))
)

it.effect("shows a copy to a second look while the provider still works for the first", () =>
  twice(Effect.andThen(seed("b"), open), () =>
    Effect.gen(function* () {
      const page = yield* holdPage
      const watched = yield* watch(yield* open)
      yield* page.arrived
      expect(yield* open).toMatchObject({ seen, rowCount: 1 })
      yield* page.go
      yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      yield* Fiber.interrupt(watched.fiber)
    })
  )
)

/** A run whose remotes answer the connection number `at` only when `go` runs. `at` is counted from when `arm` runs. */
const gated = Effect.fnUntraced(function* (kept: CacheKept) {
  const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  let left = 0
  const own = yield* RemoteRepository
  const slow = Layer.succeed(RemoteRepository, {
    ...own,
    connect: (id: RemoteId) =>
      Effect.suspend(() => {
        const wait = --left === 0
        return Effect.tap(own.connect(id), () =>
          wait ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)) : Effect.void
        )
      })
  })
  return {
    arm: (at: number) => Effect.sync(() => (left = at)),
    arrived: Deferred.await(arrived),
    go: Deferred.succeed(hold, undefined),
    run: Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide([CacheMemoryRepositoryFrom(kept), slow]))
  }
})

it.effect("shows no copy when a request of ours began during the last look at the remote", () =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    yield* Effect.provide(
      Effect.andThen(seed("b"), open),
      Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(kept)))
    )
    const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
    const { arm, arrived, go, run } = yield* gated(kept)
    yield* Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* arm(2)
      const opening = yield* Effect.forkChild(open)
      yield* arrived
      const answer = yield* Deferred.make<void>()
      const writing = yield* Effect.forkChild(
        listing.write(owner, { bucket, key: keyOf("c") }, Deferred.await(answer)),
        { startImmediately: true }
      )
      yield* go
      expect((yield* Fiber.join(opening)).seen).toBeUndefined()
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(writing)
    }).pipe(Effect.provide(run))
  }).pipe(Effect.provide(world))
)

it.effect("drops the copy of the present credential when a job goes on with an earlier one", () =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const run = Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(kept)))
    const remote = yield* RemoteRepository
    const old = yield* remote.connect(remoteId)
    yield* remote.save(setting, credential)
    yield* Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed("b")
      yield* open
      expect(kept.listing.size).toBe(1)
      yield* listing.write(old, { bucket, key: keyOf("c") }, Effect.void)
      expect(kept.listing.size).toBe(0)
    }).pipe(Effect.provide(run))
  }).pipe(Effect.provide(world))
)

it.effect("lets a late look join the listing that others watch by now", () =>
  unpacking(
    ({ arrived, go }) =>
      Effect.gen(function* () {
        const listing = yield* ListingUsecase
        const late = yield* Effect.forkChild(open)
        yield* arrived
        // It needs the room, so the next look starts afresh.
        const elsewhere = ListingTarget.cases.Folder.make({
          location: { remoteId, bucket, prefix: FolderPrefix.make("other/") }
        })
        yield* listing.open({ target: elsewhere, arrangement: byName })
        const watched = yield* watch(yield* open)
        yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
        yield* go
        yield* Fiber.join(late)
        yield* seed("c")
        yield* listing.invalidate(target.location)
        yield* watched.until(({ rowCount }) => rowCount === 2)
        yield* Fiber.interrupt(watched.fiber)
      }),
    1
  )
)

it.effect("asks again with the new credential when the old one was refused meanwhile", () =>
  Effect.gen(function* () {
    const run = Layer.fresh(ListingUsecaseLayer).pipe(Layer.provide(CacheMemoryRepositoryFrom(MakeCacheKept())))
    yield* Effect.gen(function* () {
      const [memory, remote] = [yield* S3Memory, yield* RemoteRepository]
      yield* seed("b")
      yield* memory.fail({ after: 0, count: 1, reason: ProviderReason.ACCESS_DENIED })
      const page = yield* holdPage
      const opening = yield* Effect.forkChild(open)
      yield* page.arrived
      yield* remote.save(setting, credential)
      yield* page.go
      expect(yield* nameOf(yield* Fiber.join(opening))).toEqual(["b"])
    }).pipe(Effect.provide(run))
  }).pipe(Effect.provide(world))
)

it.effect("remembers the changes of many folders, and trusts no copy once it forgot some", () =>
  twice(Effect.andThen(seed("b"), open), (kept) =>
    Effect.gen(function* () {
      const listing = yield* ListingUsecase
      expect((yield* open).seen).toEqual(seen)
      const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
      yield* listing.write(owner, { bucket, key: keyOf("b") }, Effect.void)
      yield* Effect.forEach(
        Array.from({ length: 10_001 }, (_, index) => FolderPrefix.make(`many/${index}/`)),
        (prefix) => listing.invalidate({ remoteId, bucket, prefix }),
        { discard: true }
      )
      expect((yield* open).seen).toBeUndefined()
      expect(kept.listing.size).toBe(1)
    })
  )
)

it.effect("reads a long folder on after a failure and a request of ours, and asks for each page once", () =>
  twice(
    Effect.gen(function* () {
      yield* seed(...Array.from({ length: 2_500 }, (_, index) => `f${index}`))
      const watched = yield* watch(yield* open)
      yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      yield* Fiber.interrupt(watched.fiber)
    }),
    () =>
      Effect.gen(function* () {
        const [listing, memory, remote] = [yield* ListingUsecase, yield* S3Memory, yield* RemoteRepository]
        yield* memory.fail({ after: 0, reason: ProviderReason.UNREACHABLE })
        const watched = yield* watch(yield* open)
        yield* watched.until(({ phase }) => phase === ListingPhase.FAILED)
        // The loader comes to rest.
        yield* TestClock.adjust("1 second")
        yield* memory.heal
        const owner = yield* remote.connect(remoteId)
        yield* listing.write(owner, { bucket, key: keyOf("f0") }, Effect.void)
        const before = yield* pageCall
        const now = yield* open
        expect(now.seen).toBeUndefined()
        yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
        expect((yield* pageCall) - before).toBe(3)
        yield* Fiber.interrupt(watched.fiber)
      })
  )
)

it.effect("keeps no late rows over those that somebody else has read since", () =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    let first = true
    const slow = Layer.effect(
      ObjectRepository,
      Effect.map(ObjectRepository, (own) => ({
        ...own,
        page: (...input: Parameters<typeof own.page>) =>
          Effect.tap(own.page(...input), () => {
            if (!first) return Effect.void
            first = false
            return Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold))
          })
      }))
    )
    const run = Layer.fresh(ListingUsecaseFrom(1)).pipe(Layer.provide([CacheMemoryRepositoryFrom(kept), slow]))
    yield* Effect.gen(function* () {
      const listing = yield* ListingUsecase
      yield* seed("b")
      const late = yield* Effect.forkChild(open)
      yield* Deferred.await(arrived)
      const elsewhere = ListingTarget.cases.Folder.make({
        location: { remoteId, bucket, prefix: FolderPrefix.make("other/") }
      })
      yield* listing.open({ target: elsewhere, arrangement: byName })
      yield* seed("c")
      const watched = yield* watch(yield* open)
      yield* watched.until(({ phase }) => phase === ListingPhase.COMPLETE)
      yield* Deferred.succeed(hold, undefined)
      expect((yield* Fiber.join(late)).rowCount).toBe(2)
      yield* Fiber.interrupt(watched.fiber)
      const copy = Array.from(kept.listing).filter(([name]) => name.includes('"a/"'))
      expect(copy.map(([, { row }]) => row.length)).toEqual([2])
    }).pipe(Effect.provide(run))
  }).pipe(Effect.provide(world))
)

it.effect("takes the time of whoever waits for rows, and says whether they came from the copy", () => {
  const heard: unknown[] = []
  const { MINIO: provider } = Provider
  return Effect.gen(function* () {
    yield* twice(
      Effect.gen(function* () {
        yield* seed("a")
        const page = yield* holdPage
        const slow = yield* Effect.forkChild(open)
        yield* page.arrived
        yield* TestClock.adjust("3 seconds")
        yield* page.go
        yield* Fiber.join(slow)
        expect(heard.splice(0)).toEqual([["list.time", { provider, cache: "no", outcome: "ok" }, 3_000]])
        // Its rows are in memory now, so nobody waits.
        yield* open
        expect(heard).toEqual([])
      }),
      () => open
    )
    expect(heard.splice(0)).toEqual([["list.time", { provider, cache: "yes", outcome: "ok" }, 0]])

    yield* Effect.gen(function* () {
      const page = yield* holdPage
      const given = yield* Effect.forkChild(open)
      yield* page.arrived
      yield* TestClock.adjust("8 seconds")
      yield* Fiber.interrupt(given)
      expect(heard.splice(0)).toEqual([["list.time", { provider, cache: "no", outcome: "canceled" }, 8_000]])
      yield* page.go
      yield* (yield* S3Memory).fail({ after: 0, reason: ProviderReason.ACCESS_DENIED })
      yield* Effect.flip(open)
      expect(heard).toEqual([["list.time", { provider, cache: "no", outcome: "failed" }, 0]])
    }).pipe(
      Effect.provide(
        Layer.fresh(ListingUsecaseLayer).pipe(
          Layer.provide(CacheMemoryRepositoryFrom(MakeCacheKept())),
          Layer.provideMerge(world)
        )
      )
    )
  }).pipe(Effect.provideService(CurrentTimer, (...one) => void heard.push(one)))
})
