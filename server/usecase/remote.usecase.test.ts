import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Metric, Option, Redacted, Stream } from "effect"

import { ProviderReason, RemoteReason } from "@/shared/config/error.config"
import { JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { Addressing, Provider, RemoteState, RemoteWarning } from "@/shared/config/remote.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, type JobRequest, type PathRequest } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId, type RemoteSetting } from "@/shared/dto/remote.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import { S3Memory } from "../adapter/s3.memory.adapter"
import { JournalEntry } from "../entity/job.entity"
import { UsageName } from "../entity/report.entity"
import {
  CacheMemoryRepositoryFrom,
  CacheMemoryRepositoryLayer,
  MakeCacheKept
} from "../repository/cache.memory.repository"
import { CacheRepository } from "../repository/cache.repository"
import { JobMemory, JobMemoryLayer } from "../repository/job.memory.repository"
import { JobRepository } from "../repository/job.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository } from "../repository/object.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { RemoteUsecase, RemoteUsecaseLayer } from "./remote.usecase"

const id = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const broken = RemoteId.make("2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const photo = BucketName.make("photo")
const setting: RemoteSetting = {
  id,
  name: "NAS",
  provider: Provider.MINIO,
  endpoint: "http://nas.local:9000",
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
}
const credential = { accessKeyId: Redacted.make("access"), secretAccessKey: Redacted.make("SUPER-SECRET") }
const layer = RemoteUsecaseLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CacheMemoryRepositoryLayer,
      RemoteMemoryFrom({ broken: [broken] }),
      ObjectMemoryLayer,
      JobMemoryLayer,
      DateTime.layerCurrentZoneNamed("Asia/Bangkok")
    )
  )
)
const saved = Effect.flatMap(RemoteUsecase, (remote) => remote.save({ setting, credential }))
const refusal = (draft: Partial<RemoteSetting>, secret: Partial<typeof credential> | null = {}) =>
  Effect.gen(function* () {
    const remote = yield* RemoteUsecase
    const merged = secret ? { credential: { ...credential, ...secret } } : {}
    const error = yield* Effect.flip(remote.save({ setting: { ...setting, ...draft }, ...merged }))
    expect(JSON.stringify(error)).not.toContain("SUPER")
    return error._tag === "RemoteInvalid" ? error.reason : error._tag
  })

/** How often each of these was counted in all tests so far. */
const counted = (name: UsageName) =>
  Effect.map(Metric.snapshot, (all) =>
    Object.fromEntries(
      all.flatMap(({ attributes, id, state, type }) =>
        type === "Counter" && id === name ? [[Object.values(attributes ?? {}).join(" "), Number(state.count)]] : []
      )
    )
  )

it.effect("saves, lists and removes without ever returning a secret", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteUsecase
    const first = yield* remote.save({ setting: { ...setting, name: "  NAS " }, credential })
    expect(first).toEqual({
      state: RemoteState.READY,
      id,
      setting,
      hasSecret: true,
      warning: [RemoteWarning.PLAIN_HTTP]
    })
    const list = yield* remote.list(undefined)
    expect(list.map(({ state }) => state)).toEqual([RemoteState.READY, RemoteState.BROKEN])
    expect(JSON.stringify(list)).not.toContain("SUPER")
    yield* remote.remove({ remoteId: id })
    yield* remote.remove({ remoteId: broken })
    expect(yield* remote.list(undefined)).toEqual([])
    expect((yield* Effect.flip(remote.remove({ remoteId: id })))._tag).toBe("RemoteNotFound")
  }).pipe(Effect.provide(layer))
)

it.effect("keeps no copy for a remote that is gone or has another credential", () =>
  Effect.gen(function* () {
    const kept = MakeCacheKept()
    const copy = { seen: 0, read: 0, complete: true, row: [] }
    const gone = {
      remoteId: RemoteId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
      endpoint: "https://a.test",
      scope: "a"
    }
    const own = { ...gone, remoteId: id }
    const cache = CacheMemoryRepositoryFrom(kept)
    const keep = (owner: typeof own) =>
      Effect.flatMap(CacheRepository, ({ listing }) => listing.save(owner, ["photo", ""], copy)).pipe(
        Effect.provide(cache)
      )
    yield* Effect.gen(function* () {
      const remote = yield* RemoteUsecase
      // Swept at the start already, since a crash may have left it.
      expect(kept.listing.size).toBe(0)
      yield* remote.save({ setting, credential })
      yield* keep(own)
      yield* remote.save({ setting: { ...setting, name: "Home" } })
      expect(kept.listing.size).toBe(1)
      yield* remote.save({ setting, credential })
      expect(kept.listing.size).toBe(0)
      yield* keep(own)
      yield* remote.remove({ remoteId: id })
      expect(kept.listing.size).toBe(0)
    }).pipe(
      Effect.provide(
        Layer.fresh(RemoteUsecaseLayer).pipe(
          Layer.provide(Layer.effectDiscard(keep(gone)).pipe(Layer.provideMerge(cache))),
          Layer.provideMerge(layer)
        )
      )
    )
  })
)

it.effect("remembers the buckets it listed, for as long as the credential and the address stay", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteUsecase
    yield* Effect.flatMap(S3Memory, (s3) => s3.seed(setting.endpoint, photo, []))
    yield* remote.save({ setting, credential })
    expect(yield* remote.recall({ remoteId: id })).toBeNull()
    const list = yield* remote.bucket({ remoteId: id })
    expect(list.bucket).toMatchObject([{ name: photo }])
    expect(yield* remote.recall({ remoteId: id })).toEqual(list)
    yield* remote.save({ setting: { ...setting, bucket: [photo] } })
    expect(yield* remote.recall({ remoteId: id })).toBeNull()
    yield* remote.save({ setting })
    expect(yield* remote.recall({ remoteId: id })).toEqual(list)
    yield* remote.save({ setting, credential })
    expect(yield* remote.recall({ remoteId: id })).toBeNull()
  }).pipe(Effect.provide(layer))
)

it.effect("answers with the buckets of the setting that a remote has by then", () =>
  Effect.gen(function* () {
    const [remote, s3] = [yield* RemoteUsecase, yield* S3Memory]
    const endpoint = "https://another.test"
    yield* s3.seed(setting.endpoint, photo, [])
    yield* s3.seed(endpoint, BucketName.make("another"), [])
    yield* remote.save({ setting, credential })
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* s3.before("listBucket", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
    const asking = yield* Effect.forkChild(remote.bucket({ remoteId: id }))
    yield* Deferred.await(arrived)
    yield* remote.save({ setting: { ...setting, endpoint }, credential })
    yield* Deferred.succeed(hold, undefined)
    expect((yield* Fiber.join(asking)).bucket).toMatchObject([{ name: "another" }])
    // Pinning a bucket changes neither address nor credential.
    const [again, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* s3.before("listBucket", Effect.andThen(Deferred.succeed(again, undefined), Deferred.await(go)))
    const pinning = yield* Effect.forkChild(remote.bucket({ remoteId: id }))
    yield* Deferred.await(again)
    yield* remote.save({ setting: { ...setting, endpoint, bucket: [photo] } })
    yield* Deferred.succeed(go, undefined)
    expect(yield* Fiber.join(pinning)).toMatchObject({ bucket: [{ name: photo }], pinned: true })
  }).pipe(Effect.provide(layer))
)

it.effect("warns about plain HTTP only off this machine", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteUsecase
    for (const endpoint of ["http://localhost:9000", "http://127.0.0.1:9000", "http://[::1]:9000", "https://a.test"]) {
      const next = yield* remote.save({ setting: { ...setting, endpoint }, credential })
      expect(next).toMatchObject({ warning: [] })
    }
  }).pipe(Effect.provide(layer))
)

it.effect("refuses blank names, blocked or unfinished endpoints and unusable credentials", () =>
  Effect.gen(function* () {
    expect(yield* refusal({ name: " \t" })).toBe(RemoteReason.NAME)
    expect(yield* refusal({ endpoint: "http://2852039166" })).toBe(RemoteReason.ENDPOINT_BLOCKED)
    expect(yield* refusal({ endpoint: "https://s3.{region}.amazonaws.com" })).toBe(RemoteReason.ENDPOINT)
    for (const text of ["SUPER\nX-Evil: 1", "SUPER ", "SUPER\u0e01"]) {
      expect(yield* refusal({}, { accessKeyId: Redacted.make(text) })).toBe(RemoteReason.CREDENTIAL)
      expect(yield* refusal({}, { secretAccessKey: Redacted.make(text) })).toBe(RemoteReason.CREDENTIAL)
    }
    expect(yield* refusal({ id: broken })).toBe(RemoteReason.BROKEN)
  }).pipe(Effect.provide(layer))
)

it.effect("asks for the secret again when the address changes, and for a new remote", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteUsecase
    expect(yield* refusal({}, null)).toBe(RemoteReason.SECRET_REQUIRED)
    yield* saved
    for (const change of [
      { endpoint: "https://nas.local:9000" },
      { region: "eu-west-1" },
      { addressing: Addressing.VIRTUAL_HOST }
    ]) {
      expect(yield* refusal(change, null)).toBe(RemoteReason.SECRET_REQUIRED)
      const connect = remote.connect({ setting: { ...setting, ...change } })
      expect(yield* Effect.flip(connect)).toMatchObject({ reason: RemoteReason.SECRET_REQUIRED })
    }
    const renamed = yield* remote.save({ setting: { ...setting, name: "Attic", bucket: [photo] } })
    expect(renamed).toMatchObject({ setting: { name: "Attic" }, hasSecret: true })
  }).pipe(Effect.provide(layer))
)

it.effect("connects with the key it was given, and only then saves", () =>
  Effect.gen(function* () {
    const [remote, store, s3] = [yield* RemoteUsecase, yield* RemoteRepository, yield* S3Memory]
    yield* s3.seed(setting.endpoint, photo, [])
    yield* s3.fail({ after: 0, reason: ProviderReason.INVALID_CREDENTIAL })
    expect(yield* Effect.flip(remote.connect({ setting, credential }))).toMatchObject({
      reason: ProviderReason.INVALID_CREDENTIAL
    })
    expect((yield* Effect.flip(store.find(id)))._tag).toBe("RemoteNotFound")
    yield* s3.heal
    expect(yield* remote.connect({ setting, credential })).toMatchObject({ setting, hasSecret: true })
    expect((yield* s3.call).map(({ operation }) => operation)).toEqual(["listBucket", "listBucket"])
  }).pipe(Effect.provide(layer))
)

it.effect("counts how a provider was reached, and nothing when nobody was asked", () =>
  Effect.gen(function* () {
    const [remote, s3] = [yield* RemoteUsecase, yield* S3Memory]
    yield* s3.seed(setting.endpoint, photo, [])
    const before = yield* counted(UsageName.REMOTE)
    const more = Effect.map(counted(UsageName.REMOTE), (now) =>
      ["minio ok", "minio unreachable"].map((name) => (now[name] ?? 0) - (before[name] ?? 0))
    )
    yield* remote.connect({ setting, credential })
    yield* remote.connect({ setting: { ...setting, name: "Attic" } })
    expect(yield* more).toEqual([1, 0])
    yield* s3.fail({ after: 0, reason: ProviderReason.UNREACHABLE })
    yield* Effect.flip(remote.connect({ setting, credential }))
    expect(yield* more).toEqual([1, 1])
  }).pipe(Effect.provide(layer))
)

it.effect("asks for the names of buckets that a key may not list, and tries the first of them", () =>
  Effect.gen(function* () {
    const [remote, store, s3] = [yield* RemoteUsecase, yield* RemoteRepository, yield* S3Memory]
    const connect = (...bucket: ReadonlyArray<string>) =>
      remote.connect({ setting: { ...setting, bucket: bucket.map((name) => BucketName.make(name)) }, credential })
    yield* s3.seed(setting.endpoint, photo, [])
    yield* s3.configure(setting.endpoint, { denied: ["listBucket", "headBucket"] })
    const unnamed = yield* Effect.flip(connect())
    expect(unnamed).toMatchObject({ _tag: "RemoteInvalid", reason: RemoteReason.BUCKET })
    expect(yield* Effect.flip(connect("absent", "photo"))).toMatchObject({
      reason: RemoteReason.BUCKET,
      detail: "There is no bucket named “absent”."
    })
    expect((yield* Effect.flip(store.find(id)))._tag).toBe("RemoteNotFound")
    expect(yield* connect("photo")).toMatchObject({ setting: { bucket: ["photo"] } })
    yield* s3.configure(setting.endpoint, { denied: ["listObject"] })
    expect(yield* Effect.flip(connect("photo"))).toMatchObject({
      reason: RemoteReason.BUCKET,
      detail: expect.stringContaining("may not list the files in “photo”")
    })
  }).pipe(Effect.provide(layer))
)

it.effect("renames without a network, but tries what else has changed", () =>
  Effect.gen(function* () {
    const [remote, s3] = [yield* RemoteUsecase, yield* S3Memory]
    yield* s3.seed(setting.endpoint, photo, [])
    yield* saved
    yield* s3.fail({ after: 0, reason: ProviderReason.UNREACHABLE })
    expect(yield* remote.connect({ setting: { ...setting, name: "Attic" } })).toMatchObject({
      setting: { name: "Attic" }
    })
    expect(yield* s3.call).toEqual([])
    expect(yield* Effect.flip(remote.connect({ setting: { ...setting, bucket: [photo] } }))).toMatchObject({
      reason: ProviderReason.UNREACHABLE
    })
    expect(yield* Effect.flip(remote.connect({ setting, credential }))).toMatchObject({
      reason: ProviderReason.UNREACHABLE
    })
  }).pipe(Effect.provide(layer))
)

it.effect("tries a key again that another window saved meanwhile", () =>
  Effect.gen(function* () {
    const [remote, s3] = [yield* RemoteUsecase, yield* S3Memory]
    yield* s3.seed(setting.endpoint, photo, [])
    yield* saved
    const [arrived, hold] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* s3.before("listObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(hold)))
    const connect = yield* Effect.forkChild(remote.connect({ setting: { ...setting, bucket: [photo] } }))
    yield* Deferred.await(arrived)
    const other = { ...credential, secretAccessKey: Redacted.make("another") }
    // The same buckets too, which would otherwise need no question.
    yield* remote.save({ setting: { ...setting, name: "Other", bucket: [photo] }, credential: other })
    // The first question has passed by now, and the second is about the new key.
    yield* s3.fail({ after: 1, reason: ProviderReason.INVALID_CREDENTIAL })
    yield* Deferred.succeed(hold, undefined)
    expect(yield* Effect.flip(Fiber.join(connect))).toMatchObject({ reason: ProviderReason.INVALID_CREDENTIAL })
    expect((yield* remote.list(undefined))[0]).toMatchObject({ setting: { name: "Other" } })
  }).pipe(Effect.provide(layer))
)

it.effect("lists buckets by name, because some providers shuffle them", () =>
  Effect.gen(function* () {
    yield* saved
    const { bucket } = yield* Effect.flatMap(RemoteUsecase, (remote) => remote.bucket({ remoteId: id }))
    expect(bucket.map(({ name }) => name)).toEqual(["archive", "many", "photo"])
  }).pipe(
    Effect.provide(
      RemoteUsecaseLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            CacheMemoryRepositoryLayer,
            RemoteMemoryFrom({}),
            Layer.mock(ObjectRepository, {
              locate: () => "",
              bucket: () =>
                Effect.succeed(
                  ["photo", "archive", "many"].map((name) => ({
                    name: BucketName.make(name),
                    createdEpoch: Option.none()
                  }))
                )
            }),
            JobMemoryLayer,
            DateTime.layerCurrentZoneNamed("Asia/Bangkok")
          )
        )
      )
    )
  )
)

it.effect("lists the provider's buckets, or the pinned ones without asking", () =>
  Effect.gen(function* () {
    const [remote, s3] = [yield* RemoteUsecase, yield* S3Memory]
    yield* s3.seed(setting.endpoint, photo, [])
    yield* saved
    const asked = yield* remote.bucket({ remoteId: id })
    expect(asked).toMatchObject({ pinned: false, bucket: [{ name: photo, created: { label: expect.any(String) } }] })
    const count = (yield* s3.call).length
    yield* remote.save({ setting: { ...setting, bucket: [photo] } })
    expect(yield* remote.bucket({ remoteId: id })).toEqual({ pinned: true, bucket: [{ name: photo, created: null }] })
    expect((yield* s3.call).length).toBe(count)
    expect(yield* remote.probe({ remoteId: id, bucket: photo })).toHaveProperty("deleteIfMatch")
    expect(yield* Effect.flip(remote.bucket({ remoteId: broken }))).toMatchObject({ reason: RemoteReason.BROKEN })
  }).pipe(Effect.provide(layer))
)

const other = RemoteId.make("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const key = ObjectKey.make("a")
const at = (remoteId: RemoteId) => ({ remoteId, bucket: photo, prefix: FolderPrefix.make("") })
const from = (remoteId: RemoteId) => ({
  remoteId,
  bucket: photo,
  selection: { _tag: "Pick", key: [key] } as const
})
const jobId = JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const upload = (remoteId: RemoteId): { readonly _tag: "Upload"; readonly upload: UploadRequest } => ({
  _tag: "Upload",
  upload: {
    uploadId: jobId,
    location: at(remoteId),
    folder: [],
    name: EntryName.make("a"),
    size: 0,
    contentType: "",
    conflict: ConflictPolicy.ASK
  }
})
const header = (request: JobRequest | PathRequest | ReturnType<typeof upload>) =>
  JournalEntry.cases.Header.make({
    version: 1,
    jobId,
    kind: JobKind.COPY,
    request,
    label: "a",
    target: null,
    notice: [],
    epoch: 0
  })
const started = JournalEntry.cases.Started.make({ conflict: ConflictPolicy.ASK, epoch: 0 })
const state = (value: JobState) => JournalEntry.cases.State.make({ state: value, detail: null, epoch: 0 })

it.effect("keeps a remote and its address while an unfinished job needs it", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteUsecase, yield* JobMemory]
    yield* saved
    const using = [
      header({ _tag: "Copy", source: from(id), target: at(other) }),
      header({ _tag: "Move", source: from(other), target: at(id) }),
      header({ _tag: "Rename", source: { remoteId: id, bucket: photo, key }, name: EntryName.make("b") }),
      header({ _tag: "Delete", source: from(id) }),
      header({ _tag: "UploadPath", path: ["/a"], target: at(id) }),
      header({ _tag: "DownloadPath", source: from(id), directory: "/a" }),
      header(upload(id))
    ]
    const inUse = { _tag: "RemoteInvalid", reason: RemoteReason.IN_USE }
    for (const first of using) {
      yield* memory.plant(jobId, { entry: [first, started, state(JobState.RUNNING)] })
      expect(yield* Effect.flip(remote.remove({ remoteId: id }))).toMatchObject(inUse)
    }
    const moved = remote.save({ setting: { ...setting, endpoint: "https://b.test" }, credential })
    expect(yield* Effect.flip(moved)).toMatchObject(inUse)
    yield* remote.save({ setting: { ...setting, name: "Renamed" }, credential })
    for (const entry of [
      [header({ _tag: "Delete", source: from(other) }), started],
      [header({ _tag: "Delete", source: from(id) })],
      [header({ _tag: "Delete", source: from(id) }), started, state(JobState.SUCCEEDED)],
      [JournalEntry.cases.Phase.make({ phase: JobPhase.DELETE })]
    ]) {
      yield* memory.plant(jobId, { entry })
      yield* remote.save({ setting, credential })
      yield* remote.remove({ remoteId: id })
    }
  }).pipe(Effect.provide(layer))
)

it.effect("does not trust the end of a damaged journal", () =>
  Effect.gen(function* () {
    const [remote, memory, job] = [yield* RemoteUsecase, yield* JobMemory, yield* JobRepository]
    yield* saved
    yield* memory.plant(jobId, { entry: [header({ _tag: "Delete", source: from(id) }), started], damaged: true })
    // It can never resume, so it needs no remote.
    yield* remote.remove({ remoteId: id })
    yield* job.create(JobId.make("4b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"), Stream.empty)
  }).pipe(Effect.provide(layer))
)
