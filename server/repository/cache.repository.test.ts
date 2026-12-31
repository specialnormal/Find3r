import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Redacted } from "effect"
import { TestClock } from "effect/testing"

import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { CacheMemory, CacheMemoryLayer } from "../adapter/cache.memory.adapter"
import { Compress, CompressError } from "../adapter/compress.adapter"
import { CompressMemoryLayer } from "../adapter/compress.memory.adapter"
import { Vault } from "../adapter/vault.adapter"
import { VaultMemoryLayer } from "../adapter/vault.memory.adapter"
import { CacheLimit } from "../config/cache.config"
import type { ListingCopy, PreviewCopy } from "./cache.mapper"
import { CacheRepository, CacheRepositoryLayer, type CacheOwner } from "./cache.repository"

const unlocked = Layer.effectDiscard(
  Effect.flatMap(Vault, (vault) => vault.unlock(Redacted.make(new Uint8Array(32).fill(1))))
).pipe(Layer.provideMerge(VaultMemoryLayer))
const layer = CacheRepositoryLayer.pipe(
  Layer.provideMerge(CacheMemoryLayer),
  Layer.provide([CompressMemoryLayer, unlocked])
)

const [one, two] = ["0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11", "1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"].map((id) =>
  RemoteId.make(id)
)
if (!one || !two) throw new Error("No ids")
const owner: CacheOwner = { remoteId: one, endpoint: "https://a.test", scope: "s1" }
const other: CacheOwner = { ...owner, remoteId: two }
const copyOf = (size: number, seen = 5): ListingCopy => ({
  seen,
  read: size + 2,
  row: [
    { key: ObjectKey.make("a/%E0%B9%81/"), folder: true, size: 0, epoch: 0, etag: "" },
    ...Array.from({ length: size }, (_, index) => ({
      key: ObjectKey.make(`a/${index}`),
      folder: false,
      size: index,
      epoch: 1_000 + index,
      etag: `"${index}"`
    }))
  ]
})
/** Lets the writer finish. */
const rest = Effect.forEach(Array.from({ length: 200 }), () => Effect.yieldNow, { discard: true })

it.effect("gives back exactly what was kept, for the same address and owner only", () =>
  Effect.gen(function* () {
    const { listing } = yield* CacheRepository
    const memory = yield* CacheMemory
    const copy = copyOf(5_000)
    expect(yield* listing.read(owner, ["b", "a/"])).toEqual(Option.none())
    yield* listing.save(owner, ["b", "a/"], copy)
    yield* rest
    expect(yield* listing.read(owner, ["b", "a/"])).toEqual(Option.some(copy))
    const { scope: _, ...unsaved } = owner
    for (const wrong of [other, unsaved, { ...owner, scope: "s2" }, { ...owner, endpoint: "https://b.test" }]) {
      expect(yield* listing.read(wrong, ["b", "a/"])).toEqual(Option.none())
    }
    // The parts of an address never run into each other.
    expect(yield* listing.read(owner, ["ba/"])).toEqual(Option.none())
    yield* listing.save(unsaved, ["b", "a/"], copy)
    yield* rest
    expect(yield* memory.content).toHaveLength(1)
    yield* memory.spoil
    expect(yield* listing.read(owner, ["b", "a/"])).toEqual(Option.none())
  }).pipe(Effect.provide(layer))
)

it.effect("keeps a list of buckets apart from the folders", () =>
  Effect.gen(function* () {
    const { bucket, listing } = yield* CacheRepository
    const copy = {
      bucket: [
        { name: BucketName.make("photo"), epoch: 1_790_000_000_000 },
        { name: BucketName.make("video"), epoch: null }
      ]
    }
    yield* bucket.save(owner, [], copy)
    yield* rest
    expect(yield* bucket.read(owner, [])).toEqual(Option.some(copy))
    expect(yield* bucket.read(other, [])).toEqual(Option.none())
    expect(yield* listing.read(owner, [])).toEqual(Option.none())
  }).pipe(Effect.provide(layer))
)

it.effect("gives back the bytes of a preview as they were", () =>
  Effect.gen(function* () {
    const { preview } = yield* CacheRepository
    // With line breaks, which also end the line before the bytes.
    const copy = { version: '"a\n" 256', byte: Uint8Array.from({ length: 256 }, (_, index) => index) }
    yield* preview.save(owner, ["b", "a.png", "256"], copy)
    yield* rest
    expect(yield* preview.read(owner, ["b", "a.png", "256"])).toEqual(Option.some(copy))
    expect(yield* preview.read(owner, ["b", "a.png", "255"])).toEqual(Option.none())
  }).pipe(Effect.provide(layer))
)

it.effect("knows what was used last", () =>
  Effect.gen(function* () {
    const { listing } = yield* CacheRepository
    yield* listing.save(owner, ["a"], copyOf(1))
    yield* rest
    yield* TestClock.adjust(70)
    yield* listing.read(owner, ["a"])
    expect((yield* (yield* CacheMemory).content).map(({ used }) => used)).toEqual([70])
  }).pipe(Effect.provide(layer))
)

it.effect("writes only the newest copy of an address, and none that was dropped while it waited", () =>
  Effect.gen(function* () {
    const { clear, listing } = yield* CacheRepository
    const memory = yield* CacheMemory
    yield* listing.save(owner, ["a"], copyOf(1, 1))
    yield* listing.save(owner, ["a"], copyOf(1, 2))
    yield* listing.save(owner, ["b"], copyOf(1))
    yield* listing.drop(owner, ["b"])
    yield* rest
    expect(Option.map(yield* listing.read(owner, ["a"]), ({ seen }) => seen)).toEqual(Option.some(2))
    expect(yield* memory.content).toHaveLength(1)

    // A large one that is being packed already.
    yield* listing.save(owner, ["a"], copyOf(20_000))
    yield* Effect.yieldNow
    yield* Effect.yieldNow
    yield* listing.drop(owner, ["a"])
    yield* listing.save(other, ["c"], copyOf(20_000))
    yield* rest
    expect((yield* memory.content).map(({ remote }) => remote)).toEqual([two])
    yield* listing.save(other, ["d"], copyOf(1))
    yield* clear(two)
    yield* rest
    expect(yield* memory.content).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("keeps nothing for a remote that ended, however late it comes", () =>
  Effect.gen(function* () {
    const { clear, listing } = yield* CacheRepository
    yield* clear(one, "s1")
    yield* listing.save(owner, ["a"], copyOf(1))
    yield* listing.save({ ...owner, scope: "s2" }, ["a"], copyOf(1))
    yield* rest
    expect(yield* (yield* CacheMemory).content).toHaveLength(1)
  }).pipe(Effect.provide(layer))
)

it.effect("gives nothing of a remote that ended while its copy was unpacked", () =>
  Effect.gen(function* () {
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const slow = Layer.effect(
      Compress,
      Effect.map(Compress, (own) => ({
        ...own,
        unpack: (...input: Parameters<typeof own.unpack>) =>
          Effect.tap(own.unpack(...input), () =>
            Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold))
          )
      }))
    ).pipe(Layer.provide(CompressMemoryLayer))
    yield* Effect.gen(function* () {
      const { bucket, clear } = yield* CacheRepository
      yield* bucket.save(owner, [], { bucket: [{ name: BucketName.make("photo"), epoch: null }] })
      yield* rest
      const reading = yield* Effect.forkChild(bucket.read(owner, []))
      yield* Deferred.await(arrived)
      yield* clear(one, "s1")
      yield* Deferred.succeed(hold, undefined)
      expect(yield* Fiber.join(reading)).toEqual(Option.none())
    }).pipe(Effect.provide(CacheRepositoryLayer.pipe(Layer.provide([CacheMemoryLayer, slow, unlocked]))))
  })
)

it.effect("gives up the oldest work when too much waits, and forgets remotes that are gone", () =>
  Effect.gen(function* () {
    const { listing, retain } = yield* CacheRepository
    const memory = yield* CacheMemory
    for (let index = 0; index <= CacheLimit.WAITING; index++) yield* listing.save(owner, [`${index}`], copyOf(0))
    yield* listing.save(other, ["a"], copyOf(0))
    yield* rest
    yield* rest
    expect((yield* memory.content).length).toBeLessThanOrEqual(CacheLimit.WAITING + 1)
    expect(Option.isSome(yield* listing.read(other, ["a"]))).toBe(true)
    yield* retain([two])
    expect((yield* memory.content).map(({ remote }) => remote)).toEqual([two])
  }).pipe(Effect.provide(layer))
)

it.effect("throws everything away, also what waits and what was read before but comes late", () =>
  Effect.gen(function* () {
    const { listing, renew, size } = yield* CacheRepository
    const memory = yield* CacheMemory
    yield* TestClock.adjust(10)
    yield* listing.save(owner, ["a"], copyOf(1))
    yield* rest
    expect(Option.getOrElse(yield* size, () => 0)).toBeGreaterThan(0)

    // One that is being packed already, and one that waits behind it.
    yield* listing.save(owner, ["b"], copyOf(20_000))
    yield* listing.save(other, ["c"], copyOf(1))
    yield* Effect.yieldNow
    yield* Effect.yieldNow
    expect(yield* renew).toBe(true)
    yield* listing.save(owner, ["d"], copyOf(1, 9))
    yield* rest
    expect([yield* size, yield* memory.content]).toEqual([Option.some(0), []])

    yield* listing.save(owner, ["d"], copyOf(1, 10))
    yield* rest
    expect(yield* memory.content).toHaveLength(1)
    yield* memory.refuse
    expect([yield* renew, yield* size]).toEqual([false, Option.none()])
  }).pipe(Effect.provide(layer))
)

const rowsCopy = (rows: number, seen = 5): ListingCopy => copyOf(rows - 1, seen)

/** Bytes of the weight budget, counted as whole listing rows. */
const budgetRows = CacheLimit.WAITING_BYTE / CacheLimit.LISTING_ROW_BYTE

/** A compress that holds its first pack until `release`, so that one task runs and the others wait. */
const heldPack = <A>(
  body: (
    entered: Deferred.Deferred<void>,
    release: Deferred.Deferred<void>
  ) => Effect.Effect<A, never, CacheRepository | CacheMemory>
) =>
  Effect.gen(function* () {
    const [entered, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const compress = Layer.effect(
      Compress,
      Effect.map(Compress, (own) => ({
        ...own,
        pack: (plain: Uint8Array) =>
          Effect.tap(own.pack(plain), () =>
            Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release))
          )
      }))
    ).pipe(Layer.provide(CompressMemoryLayer))
    const layer = CacheRepositoryLayer.pipe(Layer.provideMerge(CacheMemoryLayer), Layer.provide([compress, unlocked]))
    return yield* body(entered, release).pipe(Effect.provide(layer))
  })

it.effect("drops the oldest waiting copies when their weight is over the budget, but never the running one", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { listing } = yield* CacheRepository
      const memory = yield* CacheMemory
      const rows = Math.floor(budgetRows / 2) + 1
      yield* listing.save(owner, ["a"], rowsCopy(rows, 1))
      yield* Deferred.await(entered)
      for (const name of ["b", "c", "d"]) yield* listing.save(owner, [name], rowsCopy(rows, 2))
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      const kept = yield* Effect.forEach(["a", "b", "c", "d"], (name) =>
        Effect.map(listing.read(owner, [name]), Option.isSome)
      )
      expect(kept).toEqual([true, false, false, true])
      expect((yield* memory.content).length).toBe(2)
    })
  )
)

it.effect("releases the weight of a replaced copy, keeping the newest of an address and the older others", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { listing } = yield* CacheRepository
      yield* listing.save(owner, ["run"], copyOf(0, 1))
      yield* Deferred.await(entered)
      const big = Math.floor(budgetRows * 0.6)
      const small = Math.floor(budgetRows * 0.2)
      yield* listing.save(owner, ["a"], rowsCopy(big, 2))
      yield* listing.save(owner, ["b"], rowsCopy(big, 2))
      for (let seen = 3; seen <= 4; seen++) yield* listing.save(owner, ["b"], rowsCopy(big, seen))
      yield* listing.save(owner, ["c"], rowsCopy(small, 2))
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      expect(Option.isNone(yield* listing.read(owner, ["a"]))).toBe(true)
      expect(Option.map(yield* listing.read(owner, ["b"]), ({ seen }) => seen)).toEqual(Option.some(4))
      expect(Option.isSome(yield* listing.read(owner, ["c"]))).toBe(true)
    })
  )
)

it.effect("releases the weight of a dropped copy", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { listing } = yield* CacheRepository
      yield* listing.save(owner, ["run"], copyOf(0, 1))
      yield* Deferred.await(entered)
      const big = Math.floor(budgetRows * 0.75)
      const small = Math.floor(budgetRows / 3)
      yield* listing.save(owner, ["a"], rowsCopy(big, 2))
      yield* listing.drop(owner, ["a"])
      yield* listing.save(owner, ["b"], rowsCopy(small, 2))
      yield* listing.save(owner, ["c"], rowsCopy(small, 2))
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      expect(Option.isNone(yield* listing.read(owner, ["a"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["b"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["c"]))).toBe(true)
    })
  )
)

it.effect("releases the weight of the copies of a cleared remote", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { clear, listing } = yield* CacheRepository
      yield* listing.save(owner, ["run"], copyOf(0, 1))
      yield* Deferred.await(entered)
      const big = Math.floor(budgetRows * 0.75)
      const small = Math.floor(budgetRows / 3)
      yield* listing.save(owner, ["a"], rowsCopy(big, 2))
      yield* clear(one)
      yield* listing.save(owner, ["b"], rowsCopy(small, 2))
      yield* listing.save(owner, ["c"], rowsCopy(small, 2))
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      expect(Option.isNone(yield* listing.read(owner, ["run"]))).toBe(true)
      expect(Option.isNone(yield* listing.read(owner, ["a"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["b"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["c"]))).toBe(true)
    })
  )
)

it.effect("resets all waiting weight on renew", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { listing, renew } = yield* CacheRepository
      yield* listing.save(owner, ["run"], copyOf(0, 1))
      yield* Deferred.await(entered)
      const big = Math.floor(budgetRows * 0.75)
      const small = Math.floor(budgetRows / 3)
      yield* listing.save(owner, ["a"], rowsCopy(big, 2))
      yield* TestClock.adjust(10)
      expect(yield* renew).toBe(true)
      yield* listing.save(owner, ["b"], rowsCopy(small, 11))
      yield* listing.save(owner, ["c"], rowsCopy(small, 11))
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      expect(Option.isNone(yield* listing.read(owner, ["run"]))).toBe(true)
      expect(Option.isNone(yield* listing.read(owner, ["a"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["b"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["c"]))).toBe(true)
    })
  )
)

it.effect("writes a huge copy alone even when its weight is over the budget", () =>
  Effect.gen(function* () {
    const { listing } = yield* CacheRepository
    const rows = Math.floor(budgetRows) + 1
    yield* listing.save(owner, ["huge"], rowsCopy(rows))
    yield* rest
    yield* rest
    const got = yield* listing.read(owner, ["huge"])
    expect(Option.map(got, ({ row }) => row.length)).toEqual(Option.some(rows))
  }).pipe(Effect.provide(layer))
)

it.effect("bounds waiting previews by their byte weight", () =>
  heldPack((entered, release) =>
    Effect.gen(function* () {
      const { preview } = yield* CacheRepository
      const size = Math.ceil(CacheLimit.WAITING_BYTE / 3)
      const previewOf = (tag: number): PreviewCopy => ({
        version: `"${tag}"`,
        byte: new Uint8Array(size).fill(tag)
      })
      yield* preview.save(owner, ["b", "p1", `${size}`], previewOf(1))
      yield* Deferred.await(entered)
      for (const tag of [2, 3, 4]) {
        yield* preview.save(owner, ["b", `p${tag}`, `${size}`], previewOf(tag))
      }
      yield* Deferred.succeed(release, undefined)
      yield* rest
      yield* rest
      const kept = yield* Effect.forEach([1, 2, 3, 4], (tag) =>
        Effect.map(preview.read(owner, ["b", `p${tag}`, `${size}`]), (got) => Option.map(got, ({ version }) => version))
      )
      expect(kept).toEqual([Option.some('"1"'), Option.none(), Option.some('"3"'), Option.some('"4"')])
    })
  )
)

it.effect("keeps draining after a failed write and holds no weight for it", () =>
  Effect.gen(function* () {
    let calls = 0
    const failing = Layer.effect(
      Compress,
      Effect.map(Compress, (own) => ({
        ...own,
        pack: (plain: Uint8Array) =>
          Effect.suspend(() => {
            calls++
            return calls === 1 ? Effect.fail(new CompressError()) : own.pack(plain)
          })
      }))
    ).pipe(Layer.provide(CompressMemoryLayer))
    yield* Effect.gen(function* () {
      const { listing } = yield* CacheRepository
      const rows = Math.floor(budgetRows * 0.75)
      const small = Math.floor(budgetRows / 3)
      yield* listing.save(owner, ["bad"], rowsCopy(rows, 2))
      yield* rest
      yield* listing.save(owner, ["b"], rowsCopy(small, 2))
      yield* listing.save(owner, ["c"], rowsCopy(small, 2))
      yield* rest
      yield* rest
      expect(Option.isNone(yield* listing.read(owner, ["bad"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["b"]))).toBe(true)
      expect(Option.isSome(yield* listing.read(owner, ["c"]))).toBe(true)
    }).pipe(Effect.provide(CacheRepositoryLayer.pipe(Layer.provide([CacheMemoryLayer, failing, unlocked]))))
  })
)
