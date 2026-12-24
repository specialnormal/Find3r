import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Layer, Option, Redacted, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { ProviderReason } from "@/shared/config/error.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory, type S3Fault } from "../adapter/s3.memory.adapter"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { CacheRepository } from "../repository/cache.repository"
import { JobMemoryLayer } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository } from "../repository/object.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { ListingUsecase, ListingUsecaseLayer } from "./listing.usecase"
import { ObjectUsecase, ObjectUsecaseLayer } from "./object.usecase"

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
const layer = ObjectUsecaseLayer.pipe(
  Layer.provideMerge(ListingUsecaseLayer),
  Layer.provideMerge(
    Layer.mergeAll(
      CacheMemoryRepositoryLayer,
      RemoteMemoryFrom({ remote: [{ setting, credential }] }),
      ObjectMemoryLayer,
      JobMemoryLayer,
      SecureRandom.layerWebCrypto,
      DateTime.layerCurrentZoneNamed("Asia/Bangkok")
    )
  )
)
const check = (name: string, body: Effect.Effect<void, unknown, Layer.Success<typeof layer>>) =>
  it.effect(name, () => Effect.andThen(seed(), body).pipe(Effect.provide(layer)))
const seed = (...key: ReadonlyArray<string>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      key.map((name) => ({
        key: ObjectKey.make(name),
        byte: new Uint8Array(name.endsWith("/") ? 0 : 3),
        header: { contentType: "image/png", metadata: { owner: "h" } }
      }))
    )
  )
const stat = (key: string) =>
  Effect.flatMap(ObjectUsecase, (object) => object.stat({ remoteId, bucket, key: ObjectKey.make(key) }))
const create = (name: string, prefix = "") =>
  Effect.gen(function* () {
    const object = yield* ObjectUsecase
    const location = { remoteId, bucket, prefix: FolderPrefix.make(prefix) }
    const fiber = yield* Effect.forkChild(object.createFolder({ location, name: EntryName.make(name) }))
    for (let turn = 0; turn < 40; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(500))
    return yield* Fiber.join(fiber)
  })
const fault = (value: S3Fault) => Effect.flatMap(S3Memory, (memory) => memory.fail(value))

check(
  "describes an object as the provider has it now",
  Effect.gen(function* () {
    yield* seed("a/b.png")
    const expected = {
      _tag: "Object",
      name: "b.png",
      size: 3,
      contentType: "image/png",
      storageClass: null,
      metadata: { owner: "h" },
      modified: { epoch: 0, label: "1 Jan 1970, 07:00" }
    }
    expect(yield* stat("a/b.png")).toMatchObject({ ...expected, race: true })
    const connection = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
    yield* Effect.flatMap(ObjectRepository, (object) => object.probe(connection, bucket))
    expect(yield* stat("a/b.png")).toMatchObject({ ...expected, race: false })
    expect(yield* Effect.flip(stat("a/c.png"))).toMatchObject({ _tag: "ObjectNotFound" })
    expect(yield* Effect.flip(stat("a/../c"))).toMatchObject({ _tag: "ObjectUnaddressable" })
  })
)

check(
  "a folder exists through its marker or its content",
  Effect.gen(function* () {
    yield* seed("a/", "a/1", "b/c/1")
    expect(yield* stat("a/")).toMatchObject({ _tag: "Folder", name: "a", marker: true })
    expect(yield* stat("b/")).toMatchObject({ _tag: "Folder", name: "b", marker: false })
    expect(yield* Effect.flip(stat("c/"))).toMatchObject({ _tag: "ObjectNotFound" })
  })
)

check(
  "a folder whose request got no answer leaves no older copy of its place",
  Effect.gen(function* () {
    const { listing } = yield* CacheRepository
    const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(remoteId))
    yield* listing.save(owner, [bucket, "a/"], { seen: 0, read: 0, complete: true, row: [] })
    yield* fault({ after: 0, operation: ["putObject"], reason: ProviderReason.ACCESS_DENIED })
    yield* Effect.flip(create("new", "a/"))
    expect(Option.isNone(yield* listing.read(owner, [bucket, "a/"]))).toBe(true)
  })
)

check(
  "a new folder shows up in an open listing",
  Effect.gen(function* () {
    yield* seed("a")
    const listing = yield* ListingUsecase
    const { listingId } = yield* listing.open({
      target: ListingTarget.cases.Folder.make({ location: { remoteId, bucket, prefix: FolderPrefix.make("") } }),
      arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
    })
    const seen: number[] = []
    yield* Effect.forkChild(
      Stream.runForEach(listing.watch({ listingId }), ({ rowCount }) => Effect.sync(() => void seen.push(rowCount)))
    )
    expect(yield* create("ใหม่")).toEqual({ key: "%E0%B9%83%E0%B8%AB%E0%B8%A1%E0%B9%88/", name: "ใหม่" })
    expect(seen.at(-1)).toBe(2)
  })
)

check(
  "refuses a name that is taken, by a folder with or without marker or by an object",
  Effect.gen(function* () {
    yield* seed("x/a/", "x/b/1", "x/c")
    for (const [name, key] of [
      ["a", "x/a/"],
      ["b", "x/b/"],
      ["c", "x/c"]
    ] as const) {
      expect(yield* Effect.flip(create(name, "x/"))).toMatchObject({ _tag: "ObjectConflict", key })
    }
    expect(yield* Effect.flip(create("a", "../"))).toMatchObject({ _tag: "ObjectUnaddressable" })
    expect(yield* Effect.flip(create("a".repeat(1_024)))).toMatchObject({ _tag: "JobRejected" })
  })
)

check(
  "a lost answer is checked, and a real failure is told",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* fault({ after: 0, applied: true, count: 1, operation: ["putObject"] })
    expect(yield* create("a")).toMatchObject({ key: "a/" })
    yield* fault({ after: 0, applied: true, operation: ["putObject"] })
    expect(yield* create("b")).toMatchObject({ key: "b/" })
    yield* fault({ after: 0, operation: ["putObject"] })
    expect(yield* Effect.flip(create("c"))).toMatchObject({ reason: ProviderReason.UNREACHABLE })
    yield* fault({ after: 0, operation: ["putObject"], reason: ProviderReason.ACCESS_DENIED })
    expect(yield* Effect.flip(create("d"))).toMatchObject({ reason: ProviderReason.ACCESS_DENIED })
    expect(yield* memory.key(endpoint, bucket)).toEqual(["a/", "b/"])
  })
)
