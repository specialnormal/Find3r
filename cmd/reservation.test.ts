import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Scope, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { S3, S3Error } from "@/server/adapter/s3.adapter"
import { ConditionMode, S3Memory, type S3Operation, type S3Seed } from "@/server/adapter/s3.memory.adapter"
import type { Journal, JournalEntry } from "@/server/entity/job.entity"
import { CacheMemoryRepositoryLayer } from "@/server/repository/cache.memory.repository"
import { DecodeJournal, EncodeLine } from "@/server/repository/job.mapper"
import { JobMemory, JobMemoryFrom } from "@/server/repository/job.memory.repository"
import { JobRepository } from "@/server/repository/job.repository"
import { ObjectMemoryLayer } from "@/server/repository/object.memory.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { JobUsecase, JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ObjectUsecase, ObjectUsecaseLayer } from "@/server/usecase/object.usecase"
import { TransferUsecase, TransferUsecaseLayer } from "@/server/usecase/transfer.usecase"
import { JobReason, ProviderReason, UploadReason } from "@/shared/config/error.config"
import { JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

/** What becomes of an object while a request that nobody answered may still change it. */

const endpoint = "https://one.test"
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const later = JobId.make("22222222-2222-4222-8222-222222222222")
const third = JobId.make("33333333-3333-4333-8333-333333333333")
const HOUR = TransferLimit.LATE_MILLIS

const setting = {
  id: remoteId,
  name: "NAS",
  provider: Provider.MINIO,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
}
/** A second name of the same server, so that a copy between the two passes through this one. */
const twin = { ...setting, id: RemoteId.make("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"), name: "Twin" }
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const world = Layer.mergeAll(
  CacheMemoryRepositoryLayer,
  RemoteMemoryFrom({
    remote: [
      { setting, credential },
      { setting: twin, credential }
    ]
  }),
  ObjectMemoryLayer,
  PathAbsentLayer,
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)
type World = Layer.Success<typeof world>
/** One run of the program over journals that outlive it. */
const program = (store: Map<JobId, Journal>) =>
  Layer.fresh(
    Layer.mergeAll(JobUsecaseLayer, ObjectUsecaseLayer, TransferUsecaseLayer).pipe(
      Layer.provideMerge(ListingUsecaseLayer),
      Layer.provideMerge(JobMemoryFrom(store))
    )
  )
type Program = Layer.Success<ReturnType<typeof program>>
const check = (name: string, body: (store: Map<JobId, Journal>) => Effect.Effect<void, unknown, World>) =>
  it.effect(name, () => Effect.suspend(() => body(new Map())).pipe(Effect.provide(world)))
const within = (name: string, body: (store: Map<JobId, Journal>) => Effect.Effect<void, unknown, World | Program>) =>
  check(name, (store) => body(store).pipe(Effect.provide(program(store))))

/** Files of one byte each, whose value tells them apart. */
const seed = (object: Readonly<Record<string, number>>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      Object.entries(object).map(([key, value]): S3Seed => ({
        key: ObjectKey.make(key),
        byte: value === 0 ? new Uint8Array() : Uint8Array.of(value)
      }))
    )
  )
const content = Effect.gen(function* () {
  const memory = yield* S3Memory
  const result: Record<string, number> = {}
  for (const key of yield* memory.key(endpoint, bucket)) {
    const found = yield* memory.object(endpoint, { bucket, key })
    if (Option.isSome(found)) result[decodeURIComponent(key)] = found.value.byte[0] ?? 0
  }
  return result
})
/** Holds the next request of this kind until the test lets it go. */
const hold = Effect.fnUntraced(function* (operation: S3Operation) {
  const memory = yield* S3Memory
  const [reached, open] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  yield* memory.before(operation, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)))
  return { reached: Deferred.await(reached), release: Effect.asVoid(Deferred.succeed(open, undefined)) }
})

const place = (prefix: string) => ({ remoteId, bucket, prefix: FolderPrefix.make(prefix) })
const pick = (key: string) => ({ remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make(key)] } as const })
const copy = (key: string, prefix: string) => JobRequest.cases.Copy.make({ source: pick(key), target: place(prefix) })
const move = (key: string, prefix: string) => JobRequest.cases.Move.make({ source: pick(key), target: place(prefix) })
const erase = (key: string) => JobRequest.cases.Delete.make({ source: pick(key) })
const rename = (key: string, name: string) =>
  JobRequest.cases.Rename.make({
    source: { remoteId, bucket, key: ObjectKey.make(key) },
    name: EntryName.make(name)
  })
const plan = Effect.fnUntraced(function* (request: JobRequest, id: JobId) {
  const job = yield* JobUsecase
  const ready = (yield* Stream.runCollect(job.plan({ jobId: id, request }))).at(-1)
  return ready?._tag === "Ready" ? ready.plan : yield* Effect.die("The plan never became ready.")
})
const start = Effect.fnUntraced(function* (
  request: JobRequest,
  id = jobId,
  conflict: ConflictPolicy = ConflictPolicy.ASK
) {
  const { count } = yield* plan(request, id)
  return yield* Effect.flatMap(JobUsecase, (job) => job.start({ jobId: id, count, conflict }))
})
const until = Effect.fnUntraced(function* (id: JobId, ...state: ReadonlyArray<JobState>) {
  const job = yield* JobUsecase
  for (let turn = 0; turn < 5_000; turn++) {
    const found = (yield* job.list()).find((one) => one.jobId === id)
    if (found && state.includes(found.state)) return found
    yield* Effect.yieldNow
    yield* TestClock.adjust(200)
  }
  return yield* Effect.die(`The job never became ${state.join(" or ")}.`)
})
const breathe = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(10))
})
/** Lets a call end that waits for retries or for a provider that says nothing. */
const patient = <A, E, R>(effect: Effect.Effect<A, E, R>, turns = 40) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true })
    for (let turn = 0; turn < turns; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(500))
    return yield* Fiber.join(fiber)
  })
const cancel = patient(Effect.flatMap(JobUsecase, (job) => job.cancel({ jobId })))
/** Starts a job whose request is never answered, and cancels it. */
const abandon = Effect.fnUntraced(function* (request: JobRequest, operation: S3Operation = "copyObject") {
  const { reached, release } = yield* hold(operation)
  yield* start(request)
  yield* reached
  const canceled = yield* cancel
  expect(canceled.state).toBe(JobState.CANCELED)
  expect(canceled.detail).toContain("did not answer")
  return { release }
})
const createFolder = (prefix: string, name: string) =>
  patient(
    Effect.flatMap(ObjectUsecase, (object) =>
      object.createFolder({ location: place(prefix), name: EntryName.make(name) })
    )
  )
const upload = (prefix: string, name: string, conflict: ConflictPolicy = ConflictPolicy.REPLACE, uploadId = third) =>
  Effect.flatMap(TransferUsecase, (transfer) =>
    transfer.startUpload({
      uploadId,
      location: place(prefix),
      folder: [],
      name: EntryName.make(name),
      size: 1,
      contentType: "image/png",
      conflict
    })
  )
const reserved = { _tag: "JobRejected", reason: JobReason.RESERVED }
const uploadReserved = { _tag: "UploadRejected", reason: UploadReason.RESERVED }

within("nobody may use a name whose write was never answered, until an hour has passed", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2, "b/c": 3, "to/d": 4 })
    yield* abandon(move("a", "to/"))
    const refused = yield* Effect.flip(plan(copy("b/a", "to/"), later))
    expect(refused).toMatchObject(reserved)
    // It says which file, and until when.
    expect(refused).toMatchObject({ detail: expect.stringMatching(/to\/a, .* free again after 1 Jan 1970, 08:00\.$/) })
    expect(yield* Effect.flip(plan(rename("to/d", "a"), later))).toMatchObject(reserved)
    expect(yield* Effect.flip(upload("to/", "a"))).toMatchObject(uploadReserved)
    expect(yield* content).toEqual({ a: 1, "b/a": 2, "b/c": 3, "to/d": 4 })

    // Only that one name.
    yield* start(copy("b/c", "to/"), later)
    yield* until(later, JobState.SUCCEEDED)
    expect(yield* upload("to/", "a", ConflictPolicy.KEEP_BOTH)).toMatchObject({ _tag: "Send" })
    yield* Effect.flatMap(TransferUsecase, (transfer) => transfer.abortUpload({ uploadId: third }))

    yield* TestClock.adjust(HOUR)
    yield* plan(copy("b/a", "to/"), third)
  })
)

within("the name is free at once when the provider answers after all", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    const { release } = yield* abandon(copy("a", "to/"))
    expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject(reserved)
    yield* release
    yield* breathe
    // What it wrote is an ordinary file now.
    expect(yield* plan(copy("b/a", "to/"), later)).toMatchObject({ conflictCount: 1 })
  })
)

check("an answer that comes in time leaves nothing reserved, also after a cancel and a restart", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    yield* Effect.gen(function* () {
      const { reached, release } = yield* hold("copyObject")
      yield* start(copy("a", "to/"))
      yield* reached
      const canceling = yield* Effect.forkChild(
        Effect.flatMap(JobUsecase, (job) => job.cancel({ jobId })),
        { startImmediately: true }
      )
      yield* release
      expect(yield* Fiber.join(canceling)).toMatchObject({ state: JobState.CANCELED, detail: null })
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      expect(yield* plan(copy("b/a", "to/"), later)).toMatchObject({ conflictCount: 1 })
    }).pipe(Effect.provide(program(store)))
  })
)

/**
 * A provider that takes the first copy of `a`, reports nothing or a timeout, and does the work only when told to. The
 * real repository sits on top, so nothing that the client knows can tell when that is.
 */
const lateProvider = Effect.gen(function* () {
  const server = yield* S3
  const scope = yield* Scope.Scope
  const received = yield* Deferred.make<void>()
  const elapsed = yield* Deferred.make<void>()
  const work = yield* Deferred.make<void>()
  const applied = yield* Deferred.make<void>()
  const layer = Layer.succeed(
    S3,
    S3.of({
      ...server,
      copyObject: (connection, input) =>
        input.source.key !== "a"
          ? server.copyObject(connection, input)
          : Effect.gen(function* () {
              const copied = Effect.andThen(Deferred.await(work), server.copyObject(connection, input))
              yield* Effect.forkIn(Effect.andThen(copied, Deferred.succeed(applied, undefined)), scope)
              yield* Deferred.succeed(received, undefined)
              yield* Deferred.await(elapsed)
              return yield* new S3Error({
                operation: "copyObject",
                reason: ProviderReason.TIMEOUT,
                detail: "The provider did not answer in time."
              })
            })
    })
  )
  return {
    layer,
    received: Deferred.await(received),
    timeOut: Deferred.succeed(elapsed, undefined),
    commit: Effect.andThen(Deferred.succeed(work, undefined), Deferred.await(applied))
  }
})

for (const restart of [false, true]) {
  check(
    `a copy that lands after its timeout replaces nothing, ${restart ? "also after a restart" : "in one run"}`,
    (store) =>
      Effect.gen(function* () {
        const provider = yield* lateProvider
        const app = () =>
          Layer.fresh(program(store).pipe(Layer.provide(ObjectLayer.pipe(Layer.provide(provider.layer)))))
        yield* seed({ a: 1, "b/a": 2 })
        const first = Effect.gen(function* () {
          yield* start(move("a", "to/"))
          yield* provider.received
          yield* cancel
          yield* provider.timeOut
          yield* breathe
        })
        // The destination looks free, but a move there must not end with the only copy under it.
        const second = Effect.gen(function* () {
          expect(yield* Effect.flip(plan(move("b/a", "to/"), later))).toMatchObject(reserved)
        })
        if (restart) {
          yield* first.pipe(Effect.provide(app()))
          yield* second.pipe(Effect.provide(app()))
        } else yield* Effect.andThen(first, second).pipe(Effect.provide(app()))
        yield* provider.commit
        expect(yield* content).toEqual({ a: 1, "b/a": 2, "to/a": 1 })
      }).pipe(Effect.scoped)
  )
}

within("a job that was planned before the name was reserved leaves its source alone", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    const { count } = yield* plan(move("b/a", "to/"), later)
    const { release } = yield* abandon(move("a", "to/"))
    yield* Effect.flatMap(JobUsecase, (job) => job.start({ jobId: later, count, conflict: ConflictPolicy.REPLACE }))
    yield* until(later, JobState.FAILED)
    const { item } = yield* Effect.flatMap(JobUsecase, (job) => job.report({ jobId: later, offset: 0 }))
    expect(item).toMatchObject([{ detail: expect.stringContaining("to/a") }])
    yield* release
    yield* breathe
    expect(yield* content).toEqual({ a: 1, "b/a": 2, "to/a": 1 })
  })
)

check("the same job may go on after a restart, and takes a late copy for its own", (store) =>
  Effect.gen(function* () {
    const provider = yield* lateProvider
    const app = () => Layer.fresh(program(store).pipe(Layer.provide(ObjectLayer.pipe(Layer.provide(provider.layer)))))
    yield* seed({ a: 1 })
    yield* Effect.gen(function* () {
      yield* start(move("a", "to/"))
      yield* provider.received
      yield* cancel
    }).pipe(Effect.provide(app()))
    // It lands while nobody runs.
    yield* provider.commit
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      yield* job.resume({ jobId })
      expect(yield* until(jobId, JobState.SUCCEEDED, JobState.FAILED)).toMatchObject({
        state: JobState.SUCCEEDED,
        phase: JobPhase.DELETE
      })
    }).pipe(Effect.provide(app()))
    expect(yield* content).toEqual({ "to/a": 1 })
  }).pipe(Effect.scoped)
)

check("a dismissed job disappears but keeps the name reserved, and its record goes later", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    yield* Effect.gen(function* () {
      yield* abandon(move("a", "to/"))
      const job = yield* JobUsecase
      yield* job.dismiss({ jobId })
      expect(yield* job.list()).toEqual([])
      expect(yield* Effect.flip(job.resume({ jobId }))).toMatchObject({ _tag: "JobNotFound" })
      // Its id is not free either.
      expect(yield* Effect.flip(plan(copy("b/a", "new/"), jobId))).toMatchObject({ reason: JobReason.ID_REUSED })
      expect(yield* Effect.flip(upload("new/", "a", ConflictPolicy.ASK, jobId))).toMatchObject({
        reason: UploadReason.ID_REUSED
      })
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      expect(yield* Effect.flatMap(JobUsecase, (job) => job.list())).toEqual([])
      expect(yield* Effect.flip(plan(move("b/a", "to/"), later))).toMatchObject(reserved)
      expect(Array.from(store.keys())).toEqual([jobId])
      yield* TestClock.adjust(HOUR)
      yield* plan(move("b/a", "to/"), later)
      expect(Array.from(store.keys())).toEqual([later])
    }).pipe(Effect.provide(program(store)))
  })
)

within("a delete without an answer reserves the name, so that a new file there cannot disappear", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    const { release } = yield* abandon(erase("a"), "deleteObject")
    expect(yield* Effect.flip(upload("", "a"))).toMatchObject(uploadReserved)
    expect(yield* Effect.flip(plan(copy("b/a", ""), later))).toMatchObject(reserved)
    yield* release
    yield* breathe
    yield* plan(copy("b/a", ""), later)
    expect(yield* content).toEqual({ "b/a": 2 })
  })
)

within("a new folder does not take a name that an unanswered copy may still fill", () =>
  Effect.gen(function* () {
    // Nothing but Find3r itself protects the marker here.
    const memory = yield* S3Memory
    yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.IGNORED })
    yield* memory.seed(endpoint, bucket, [{ key: ObjectKey.make("a/"), byte: new Uint8Array(3) }])
    const { release } = yield* abandon(move("a/", "to/"))
    expect(yield* Effect.flip(createFolder("to/", "a"))).toMatchObject(reserved)
    yield* release
    yield* breathe
    // The answer freed the name, so what stands there may be anyone's.
    yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
    yield* until(jobId, JobState.WAITING)
    expect(Option.getOrThrow(yield* memory.object(endpoint, { bucket, key: ObjectKey.make("to/a/") })).size).toBe(3)
    expect(Option.isSome(yield* memory.object(endpoint, { bucket, key: ObjectKey.make("a/") }))).toBe(true)
    expect(
      yield* memory.call.pipe(Effect.map((call) => call.filter(({ operation }) => operation === "putObject")))
    ).toEqual([])
  })
)

check("a folder whose creation was never answered reserves its name, without showing up as a job", (store) =>
  Effect.gen(function* () {
    yield* seed({ "b/a/": 0 })
    yield* Effect.gen(function* () {
      const memory = yield* S3Memory
      yield* memory.fail({ after: 0, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
      expect(yield* Effect.flip(createFolder("to/", "a"))).toMatchObject({ _tag: "ProviderError" })
      yield* memory.heal
      expect(yield* Effect.flip(createFolder("to/", "a"))).toMatchObject(reserved)
      yield* createFolder("to/", "b")
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      expect(yield* Effect.flatMap(JobUsecase, (job) => job.list())).toEqual([])
      expect(yield* Effect.flip(plan(move("b/a/", "to/"), later))).toMatchObject(reserved)
      yield* TestClock.adjust(HOUR)
      yield* createFolder("to/", "a")
      yield* plan(copy("b/", "new/"), later)
      expect(Array.from(store.keys())).toEqual([later])
    }).pipe(Effect.provide(program(store)))
  })
)

within("two calls that create one folder take turns, so the second sees the first", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.IGNORED })
    yield* seed({ a: 1 })
    const { reached, release } = yield* hold("putObject")
    const object = yield* ObjectUsecase
    const input = { location: place("to/"), name: EntryName.make("a") }
    const first = yield* Effect.forkChild(object.createFolder(input), { startImmediately: true })
    yield* reached
    const second = yield* Effect.forkChild(Effect.flip(object.createFolder(input)), { startImmediately: true })
    yield* breathe
    expect(second.pollUnsafe()).toBeUndefined()
    yield* release
    yield* Fiber.join(first)
    expect(yield* Fiber.join(second)).toMatchObject({ _tag: "ObjectConflict" })
    const put = (yield* memory.call).filter(({ operation }) => operation === "putObject")
    expect(put).toHaveLength(1)
  })
)

within("an upload whose bytes were never confirmed reserves its name for everyone else", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ "b/a": 2 })
    yield* upload("to/", "a", ConflictPolicy.ASK, jobId)
    yield* memory.fail({ after: 0, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
    const transfer = yield* TransferUsecase
    const part = transfer.receivePart({ id: jobId, part: 1 }, 1, Stream.make(Uint8Array.of(1)))
    expect(yield* Effect.flip(patient(part, 200))).toMatchObject({ _tag: "ProviderError" })
    yield* memory.heal
    yield* transfer.abortUpload({ uploadId: jobId })
    expect(yield* Effect.flip(upload("to/", "a"))).toMatchObject(uploadReserved)
    expect(yield* Effect.flip(plan(move("b/a", "to/"), later))).toMatchObject(reserved)
    yield* TestClock.adjust(HOUR)
    yield* upload("to/", "a")
  })
)

check("a damaged record keeps its reservation, and can be dismissed when that is over", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    yield* abandon(move("a", "to/")).pipe(Effect.provide(program(store)))
    const journal = store.get(jobId)
    if (!journal) return yield* Effect.die("There is no journal.")
    store.set(jobId, { ...journal, damaged: true })
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject(reserved)
      expect(yield* Effect.flip(job.dismiss({ jobId }))).toMatchObject({ detail: expect.stringContaining("to/a") })
      yield* TestClock.adjust(HOUR)
      yield* job.dismiss({ jobId })
      yield* plan(copy("b/a", "to/"), later)
    }).pipe(Effect.provide(program(store)))
  })
)

within("a name stays reserved when the disk refuses the note that no answer came", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    const { reached } = yield* hold("copyObject")
    yield* start(copy("a", "to/"))
    yield* reached
    const memory = yield* JobMemory
    yield* memory.failAfter(0)
    yield* Effect.ignore(cancel)
    yield* memory.heal
    yield* Effect.ignore(cancel)
    expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject(reserved)
  })
)

check("a delete that comes late cannot remove the only copy of a new file, whatever was missing meanwhile", (store) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memory = yield* S3Memory
      yield* memory.configure(endpoint, { ifMatch: ConditionMode.IGNORED })
      const server = yield* S3
      const scope = yield* Scope.Scope
      const received = yield* Deferred.make<void>(),
        elapsed = yield* Deferred.make<void>(),
        work = yield* Deferred.make<void>(),
        applied = yield* Deferred.make<void>()
      let first = true
      const wire = Layer.succeed(
        S3,
        S3.of({
          ...server,
          deleteObject: (c, input) =>
            Effect.gen(function* () {
              if (!first) return yield* server.deleteObject(c, input)
              first = false
              yield* Effect.forkIn(
                Effect.andThen(Deferred.await(work), server.deleteObject(c, input)).pipe(
                  Effect.andThen(Deferred.succeed(applied, undefined))
                ),
                scope
              )
              yield* Deferred.succeed(received, undefined)
              yield* Deferred.await(elapsed)
              return yield* new S3Error({
                operation: "deleteObject",
                reason: ProviderReason.TIMEOUT,
                detail: "no reply"
              })
            })
        })
      )
      const app = () => Layer.fresh(program(store).pipe(Layer.provide(ObjectLayer.pipe(Layer.provide(wire)))))
      yield* seed({ a: 1, "b/a": 2 })
      yield* Effect.gen(function* () {
        yield* start(erase("a"))
        yield* Deferred.await(received)
        const canceling = yield* Effect.forkChild((yield* JobUsecase).cancel({ jobId }), { startImmediately: true })
        yield* TestClock.adjust(20000)
        yield* Deferred.succeed(elapsed, undefined)
        yield* Fiber.join(canceling)
        yield* breathe
        // Nobody else may delete it either: what is missing then would look like an answer.
        expect(yield* Effect.flip(plan(erase("a"), later))).toMatchObject(reserved)
        expect(yield* Effect.flip(plan(move("a", "to/"), later))).toMatchObject(reserved)
        expect(yield* Effect.flip(plan(rename("a", "c"), later))).toMatchObject(reserved)
        // The job itself may try again. That it succeeds says nothing about the first request.
        yield* (yield* JobUsecase).resume({ jobId })
        yield* until(jobId, JobState.SUCCEEDED)
        expect(yield* content).toEqual({ "b/a": 2 })
        expect(yield* Effect.flip(plan(move("b/a", ""), third))).toMatchObject(reserved)
        yield* Deferred.succeed(work, undefined)
        yield* Deferred.await(applied)
        expect(yield* content).toEqual({ "b/a": 2 })
      }).pipe(Effect.provide(app()))
    })
  )
)
within("a move that goes on keeps the source when someone else has replaced its copy meanwhile", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1 })
    yield* memory.seed(endpoint, bucket, [
      {
        key: ObjectKey.make("b/a"),
        byte: Uint8Array.of(1),
        header: { metadata: { owner: "other" }, contentEncoding: "gzip" }
      }
    ])
    yield* memory.configure(endpoint, { denied: ["deleteObject"] })
    yield* memory.fail({ after: 0, operation: ["copyObject"], count: 1, reason: ProviderReason.TIMEOUT })
    yield* start(move("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* memory.configure(endpoint, { denied: [] })
    yield* TestClock.adjust(7200000)
    yield* start(copy("b/a", "to/"), later, ConflictPolicy.REPLACE)
    yield* until(later, JobState.SUCCEEDED)
    yield* (yield* JobUsecase).resume({ jobId })
    expect(yield* until(jobId, JobState.SUCCEEDED, JobState.FAILED)).toMatchObject({ keptCount: 1 })
    expect(yield* content).toEqual({ a: 1, "to/a": 1, "b/a": 1 })
  })
)
check("a note that was cut short still leaves the name reserved after a restart", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    yield* Effect.gen(function* () {
      const next = yield* hold("copyObject")
      yield* start(copy("a", "to/"))
      yield* next.reached
      yield* cancel
    }).pipe(Effect.provide(program(store)))
    const journal = store.get(jobId)
    if (!journal) return yield* Effect.die("missing journal")
    const text = EncodeLine(journal.entry.slice(0, 7)),
      last = EncodeLine(journal.entry.slice(7, 8))
    const torn = yield* DecodeJournal(text + last.slice(0, Math.floor(last.length / 2)))
    expect(torn.torn).toBe(true)
    store.set(jobId, torn)
    yield* Effect.gen(function* () {
      expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject(reserved)
      yield* (yield* JobUsecase).dismiss({ jobId })
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject(reserved)
      yield* TestClock.adjust(HOUR + TransferLimit.WRITE_MILLIS)
      yield* plan(copy("b/a", "to/"), later)
    }).pipe(Effect.provide(program(store)))
  })
)
within("a folder stays reserved when the disk refuses the note that no answer came", () =>
  Effect.gen(function* () {
    yield* seed({ "b/a/": 0 })
    const s = yield* S3Memory
    const disk = yield* JobMemory
    yield* s.fail({ operation: ["putObject"], after: 0, reason: ProviderReason.TIMEOUT, count: 1 })
    yield* disk.failAfter(1)
    const result = yield* Effect.result(createFolder("to/", "a"))
    expect(result._tag).toBe("Failure")
    yield* disk.heal
    yield* s.heal
    const planned = yield* Effect.result(plan(move("b/a/", "to/"), later))
    expect(planned._tag).toBe("Failure")
  })
)
check("a request in a record of version 0.1.0, which has no time, reserves its name as well", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 2 })
    yield* TestClock.adjust(80 * 60000)
    const snap = yield* DecodeJournal(
      '{"seq":0,"_tag":"Header","version":1,"jobId":"11111111-1111-4111-8111-111111111111","kind":"copy","request":{"_tag":"Copy","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","selection":{"_tag":"Pick","key":["a"]}},"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","prefix":"to/"}},"label":"a","target":"photo/to/","notice":["race"],"address":[{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","endpoint":"https://one.test","region":"us-east-1","addressing":"path"}],"epoch":0}\n{"seq":1,"_tag":"Item","item":0,"source":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"a"}},"target":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"to/a"}},"size":1,"etag":"\\"040c5b8c\\"","modifiedEpoch":0,"marker":false,"existing":null}\n{"seq":2,"_tag":"Sealed","count":1,"size":1}\n{"seq":3,"_tag":"Started","conflict":"ask","epoch":0}\n{"seq":4,"_tag":"State","state":"queued","detail":null,"epoch":0}\n{"seq":5,"_tag":"State","state":"running","detail":null,"epoch":0}\n{"seq":6,"_tag":"Intent","item":0,"step":"transfer"}\n'
    )
    store.set(jobId, snap)
    yield* Effect.gen(function* () {
      const ready = yield* Effect.result(plan(move("b/a", "to/"), later))
      expect(ready._tag).toBe("Failure")
    }).pipe(Effect.provide(program(store)))
  })
)
within("a job that goes on after the reservation asks about an equal file, which may be another job's", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1, "b/a": 1 })
    yield* memory.fail({ after: 0, operation: ["copyObject"], reason: ProviderReason.TIMEOUT })
    yield* start(move("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* memory.heal
    yield* TestClock.adjust(7200000)
    yield* start(copy("b/a", "to/"), later)
    yield* until(later, JobState.SUCCEEDED)
    yield* (yield* JobUsecase).resume({ jobId })
    const result = yield* until(jobId, JobState.SUCCEEDED, JobState.FAILED, JobState.WAITING)
    expect(result.state).toBe(JobState.WAITING)
    expect(yield* content).toEqual({ a: 1, "b/a": 1, "to/a": 1 })
  })
)

within("a move keeps the source when its own late copy came after the one it verified", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1 })
    yield* memory.configure(endpoint, { denied: ["deleteObject"] })
    yield* memory.fail({ after: 0, operation: ["copyObject"], count: 1, reason: ProviderReason.TIMEOUT })
    yield* start(move("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* memory.configure(endpoint, { denied: [] })
    // The first request does its work now, with the same bytes.
    yield* TestClock.adjust(60_000)
    yield* seed({ "to/a": 1 })
    const job = yield* JobUsecase
    yield* job.resume({ jobId })
    expect(yield* until(jobId, JobState.SUCCEEDED, JobState.FAILED)).toMatchObject({ keptCount: 1 })
    expect((yield* job.report({ jobId, offset: 0 })).item).toMatchObject([
      { detail: "The copy has changed since it was verified, so the original stays." }
    ])
    expect(yield* content).toEqual({ a: 1, "to/a": 1 })
  })
)

within("a delete that was planned before a name was reserved does not run", () =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "to/a": 2 })
    const { count } = yield* plan(erase("to/a"), later)
    const { reached } = yield* hold("copyObject")
    yield* start(copy("a", "to/"), jobId, ConflictPolicy.REPLACE)
    yield* reached
    yield* cancel
    const job = yield* JobUsecase
    yield* job.start({ jobId: later, count, conflict: ConflictPolicy.ASK })
    yield* until(later, JobState.FAILED)
    expect(yield* content).toEqual({ a: 1, "to/a": 2 })
  })
)

within("a failed verification HEAD followed by another upload must preserve the source", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1 })
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* memory.before(
      "copyObject",
      memory.before(
        "headObject",
        Effect.gen(function* () {
          yield* memory.fail({ after: 0, operation: ["headObject"], reason: ProviderReason.ACCESS_DENIED, count: 1 })
          yield* memory.before(
            "headObject",
            Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release))
          )
        })
      )
    )
    yield* start(move("a", "to/"))
    yield* breathe
    const job = yield* JobUsecase
    const state = (yield* job.list()).find((one) => one.jobId === jobId)?.state
    if (state !== JobState.FAILED) yield* Deferred.await(reached)
    else yield* Deferred.succeed(release, undefined)
    yield* TestClock.adjust(5000)
    const err = yield* Effect.flip(upload("to/", "a"))
    if (err._tag !== "ObjectConflict" || !err.question) return yield* Effect.die(err)
    const transfer = yield* TransferUsecase
    yield* transfer.startUpload({
      uploadId: third,
      location: place("to/"),
      folder: [],
      name: EntryName.make("a"),
      size: 1,
      contentType: "image/png",
      conflict: ConflictPolicy.REPLACE,
      replace: err.question.questionId
    })
    yield* transfer.receivePart({ id: third, part: 1 }, 1, Stream.make(Uint8Array.of(1)))
    yield* transfer.finishUpload({ uploadId: third })
    yield* Deferred.succeed(release, undefined)
    yield* until(jobId, JobState.WAITING, JobState.FAILED, JobState.SUCCEEDED)
    expect(yield* content).toEqual({ a: 1, "to/a": 1 })
  })
)

check("expired legacy reservation stays expired after a stop on a conflict", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 1 })
    const snap = yield* DecodeJournal(
      '{"seq":0,"_tag":"Header","version":1,"jobId":"11111111-1111-4111-8111-111111111111","kind":"move","request":{"_tag":"Move","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","selection":{"_tag":"Pick","key":["a"]}},"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","prefix":"to/"}},"label":"a","target":"photo/to/","notice":["race"],"address":[{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","endpoint":"https://one.test","region":"us-east-1","addressing":"path"}],"epoch":0}\n{"seq":1,"_tag":"Item","item":0,"source":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"a"}},"target":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"to/a"}},"size":1,"etag":"\\"040c5b8c\\"","modifiedEpoch":0,"marker":false,"existing":null}\n{"seq":2,"_tag":"Sealed","count":1,"size":1}\n{"seq":3,"_tag":"Started","conflict":"ask","epoch":0}\n{"seq":4,"_tag":"State","state":"queued","detail":null,"epoch":0}\n{"seq":5,"_tag":"State","state":"running","detail":null,"epoch":0}\n{"seq":6,"_tag":"Intent","item":0,"step":"transfer"}\n'
    )

    store.set(jobId, { ...snap, modifiedEpoch: 0 })
    yield* TestClock.adjust(7200000)
    yield* Effect.gen(function* () {
      yield* start(copy("b/a", "to/"), later)
      yield* until(later, JobState.SUCCEEDED)
      yield* (yield* JobUsecase).resume({ jobId })
      yield* until(jobId, JobState.WAITING)
      yield* cancel
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      yield* (yield* JobUsecase).resume({ jobId })
      const result = yield* until(jobId, JobState.WAITING, JobState.FAILED, JobState.SUCCEEDED)
      expect(result.state).toBe(JobState.WAITING)
    }).pipe(Effect.provide(program(store)))
  })
)
check("a crash after Intent and two restarts keep an unanswered delete", (store) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memory = yield* S3Memory
      yield* memory.configure(endpoint, { ifMatch: ConditionMode.IGNORED })
      const server = yield* S3
      const scope = yield* Scope.Scope
      const received = yield* Deferred.make<void>(),
        elapsed = yield* Deferred.make<void>(),
        work = yield* Deferred.make<void>(),
        applied = yield* Deferred.make<void>()
      let first = true
      let eraseOutside: Effect.Effect<void> = Effect.void
      const wire = Layer.succeed(
        S3,
        S3.of({
          ...server,
          deleteObject: (c, input) =>
            Effect.gen(function* () {
              if (!first) return yield* server.deleteObject(c, input)
              first = false
              eraseOutside = Effect.orDie(Effect.asVoid(server.deleteObject(c, input)))
              yield* Effect.forkIn(
                Effect.andThen(Deferred.await(work), server.deleteObject(c, input)).pipe(
                  Effect.andThen(Deferred.succeed(applied, undefined))
                ),
                scope
              )
              yield* Deferred.succeed(received, undefined)
              yield* Deferred.await(elapsed)
              return yield* new S3Error({
                operation: "deleteObject",
                reason: ProviderReason.TIMEOUT,
                detail: "no reply"
              })
            })
        })
      )
      const app = () => Layer.fresh(program(store).pipe(Layer.provide(ObjectLayer.pipe(Layer.provide(wire)))))
      yield* seed({ a: 1, "b/a": 2 })
      yield* Effect.gen(function* () {
        yield* start(erase("a"))
        yield* Deferred.await(received)
        const canceling = yield* Effect.forkChild((yield* JobUsecase).cancel({ jobId }), { startImmediately: true })
        yield* TestClock.adjust(20000)
        yield* Deferred.succeed(elapsed, undefined)
        yield* Fiber.join(canceling)
        yield* breathe
      }).pipe(Effect.provide(app()))
      const saved = store.get(jobId)
      if (!saved) return yield* Effect.die("missing")
      // A hard stop after Intent and before Unanswered.
      store.set(jobId, { ...saved, entry: saved.entry.slice(0, 7) })
      yield* eraseOutside
      yield* Effect.gen(function* () {
        yield* (yield* JobUsecase).resume({ jobId })
        yield* until(jobId, JobState.SUCCEEDED)
        expect(yield* Effect.flip(plan(move("b/a", ""), third))).toMatchObject(reserved)
      }).pipe(Effect.provide(app()))
      yield* Effect.gen(function* () {
        const moved = yield* Effect.result(start(move("b/a", ""), third))
        if (moved._tag === "Failure") return expect(moved.failure).toMatchObject(reserved)
        yield* until(third, JobState.SUCCEEDED)
        yield* Deferred.succeed(work, undefined)
        yield* Deferred.await(applied)
        expect(yield* content).toEqual({ a: 2 })
      }).pipe(Effect.provide(app()))
    })
  )
)

within("a failed Unanswered append followed by Resume must retain the hold", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const disk = yield* JobMemory
    yield* seed({ a: 1, "b/a": 2 })
    yield* memory.before("copyObject", disk.failAfter(0))
    yield* memory.fail({ operation: ["copyObject"], reason: ProviderReason.TIMEOUT, after: 0, count: 1, applied: true })
    yield* start(copy("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* disk.heal
    expect(yield* Effect.flip(plan(move("b/a", "to/"), later))).toMatchObject(reserved)
    yield* (yield* JobUsecase).resume({ jobId })
    yield* until(jobId, JobState.SUCCEEDED)
    const next = yield* Effect.result(plan(move("b/a", "to/"), later))
    expect(next).toMatchObject({ _tag: "Failure", failure: reserved })
  })
)

within("a look after a copy is tried again at once, and a job whose look was refused can go on", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const job = yield* JobUsecase
    yield* seed({ a: 1, b: 2 })
    /** Fails the look that follows the next copy. */
    const blind = (reason: ProviderReason) =>
      memory.before(
        "copyObject",
        memory.before("headObject", memory.fail({ after: 0, operation: ["headObject"], reason, count: 1 }))
      )
    yield* blind(ProviderReason.UNREACHABLE)
    yield* start(move("a", "to/"), later)
    yield* until(later, JobState.SUCCEEDED)
    expect(yield* content).toEqual({ b: 2, "to/a": 1 })

    yield* blind(ProviderReason.ACCESS_DENIED)
    yield* start(move("b", "to/"))
    yield* until(jobId, JobState.FAILED)
    expect(yield* content).toEqual({ b: 2, "to/a": 1, "to/b": 2 })
    // Nobody can tell any more whose copy that is.
    yield* job.resume({ jobId })
    const { conflict } = yield* until(jobId, JobState.WAITING)
    if (!conflict) return yield* Effect.die("The job asks nothing.")
    const { questionId } = conflict
    yield* job.resolve({ jobId, resolution: { questionId, choice: ConflictPolicy.REPLACE, everyItem: false } })
    yield* until(jobId, JobState.SUCCEEDED)
    expect(yield* content).toEqual({ "to/a": 1, "to/b": 2 })
  })
)

within("a copy whose end the disk refused is not taken for our own after others could write there", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const disk = yield* JobMemory
    yield* seed({ a: 1 })
    yield* memory.before("copyObject", disk.failAfter(0))
    yield* start(move("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* disk.heal
    yield* (yield* JobUsecase).resume({ jobId })
    // The provider did answer, so the name was free from the moment the job went on.
    yield* until(jobId, JobState.WAITING)
    expect(yield* content).toEqual({ a: 1, "to/a": 1 })
  })
)

/** Who sends a request that is never answered: how it starts, goes on, and who else wants the name. */
interface Sender {
  readonly operation: S3Operation
  readonly begin: Effect.Effect<void, unknown, World | Program>
  readonly rival: Effect.Effect<void, unknown, World | Program>
}
const sender = {
  copy: {
    operation: "copyObject",
    begin: Effect.asVoid(Effect.andThen(start(copy("a", "to/")), until(jobId, JobState.FAILED, JobState.SUCCEEDED))),
    rival: Effect.asVoid(plan(copy("b/a", "to/"), later))
  },
  delete: {
    operation: "deleteObject",
    begin: Effect.asVoid(Effect.andThen(start(erase("a")), until(jobId, JobState.FAILED, JobState.SUCCEEDED))),
    rival: Effect.asVoid(plan(copy("b/a", ""), later))
  },
  folder: {
    operation: "putObject",
    begin: Effect.asVoid(createFolder("", "new")),
    rival: Effect.asVoid(createFolder("", "new"))
  },
  upload: {
    operation: "putObject",
    begin: Effect.gen(function* () {
      const transfer = yield* TransferUsecase
      yield* upload("to/", "a", ConflictPolicy.REPLACE, jobId)
      yield* transfer.receivePart({ id: jobId, part: 1 }, 1, Stream.make(Uint8Array.of(1)))
      yield* patient(transfer.finishUpload({ uploadId: jobId }))
    }),
    rival: Effect.asVoid(plan(copy("b/a", "to/"), later))
  }
} as const satisfies Record<string, Sender>
const again = Effect.gen(function* () {
  const job = yield* JobUsecase
  const known = (yield* job.list()).find((one) => one.jobId === jobId)
  // A folder is not a job to go on with, and what has succeeded has nothing left to do.
  if (!known || known.state === JobState.SUCCEEDED) return
  if (known.kind === JobKind.UPLOAD) return yield* sender.upload.begin
  yield* job.resume({ jobId })
  yield* until(jobId, JobState.SUCCEEDED)
})

for (const [kind, { begin, operation, rival }] of Object.entries<Sender>(sender)) {
  for (const way of ["cancel", "crash", "failed append"] as const) {
    check(`only an answer or the time frees a name: ${kind}, ${way}`, (store) =>
      Effect.gen(function* () {
        const memory = yield* S3Memory
        yield* seed({ a: 1, "b/a": 2 })
        const stays = Effect.fnUntraced(function* (step: string) {
          expect(yield* Effect.result(rival), step).toMatchObject({ _tag: "Failure", failure: reserved })
        })
        const run = <E>(body: Effect.Effect<void, E, World | Program>) => Effect.provide(body, program(store))

        yield* run(
          Effect.gen(function* () {
            const disk = yield* JobMemory
            if (way === "cancel" && (kind === "copy" || kind === "delete")) {
              yield* abandon(kind === "copy" ? copy("a", "to/") : erase("a"), operation)
            } else {
              if (way === "failed append") yield* memory.before(operation, disk.failAfter(0))
              const reason = ProviderReason.TIMEOUT
              yield* memory.fail({ operation: [operation], reason, after: 0, count: 1, applied: true })
              yield* Effect.exit(begin)
            }
            yield* stays("after the request")
            if (way !== "failed append") return
            yield* disk.heal
            yield* stays("after the disk works again")
            yield* again
            yield* stays("after going on")
          })
        )
        const saved = Array.from(store).find(([, { entry }]) => entry.some(({ _tag }) => _tag === "Intent"))
        if (!saved) return yield* Effect.die("There is no record.")
        if (way === "crash") {
          // The program stopped before it could note anything about the request.
          const [id, journal] = saved
          const sent = journal.entry.findIndex(({ _tag }) => _tag === "Intent")
          store.set(id, { ...journal, entry: journal.entry.slice(0, sent + 1) })
        }
        for (const turn of ["first", "second", "third"]) {
          yield* run(
            Effect.gen(function* () {
              yield* stays(`after the ${turn} restart`)
              yield* again
              yield* stays(`after going on, ${turn} restart`)
            })
          )
        }
        yield* TestClock.adjust(HOUR + TransferLimit.WRITE_MILLIS)
        yield* run(
          Effect.gen(function* () {
            expect(yield* Effect.result(rival)).not.toMatchObject({ failure: reserved })
          })
        )
      })
    )
  }
}

/** One run of the program whose disk takes three seconds for the first line of this kind. */
const slowly = (tag: JournalEntry["_tag"], reached: Deferred.Deferred<void>) => (store: Map<JobId, Journal>) => {
  let slow = true
  const disk = Layer.effect(
    JobRepository,
    Effect.map(JobRepository, (repository) =>
      JobRepository.of({
        ...repository,
        create: (id, line) => Effect.andThen(tag === "Header" ? pause : Effect.void, repository.create(id, line)),
        append: (id, line) =>
          Effect.andThen(line.some(({ _tag }) => _tag === tag) ? pause : Effect.void, repository.append(id, line))
      })
    )
  ).pipe(Layer.provide(JobMemoryFrom(store)))
  const pause = Effect.suspend(() => {
    if (!slow) return Effect.void
    slow = false
    return Effect.andThen(Deferred.succeed(reached, undefined), Effect.sleep(3_000))
  })
  return Layer.fresh(
    Layer.mergeAll(JobUsecaseLayer, ObjectUsecaseLayer, TransferUsecaseLayer).pipe(
      Layer.provideMerge(ListingUsecaseLayer),
      Layer.provide(disk)
    )
  )
}
type App = Layer.Success<ReturnType<ReturnType<typeof slowly>>>
const { COPY_SINGLE, PART } = TransferLimit
const sendUpload = (size: number) =>
  Effect.gen(function* () {
    const transfer = yield* TransferUsecase
    const name = EntryName.make("a")
    const content = { size, contentType: "image/png", conflict: ConflictPolicy.REPLACE }
    yield* transfer.startUpload({ uploadId: jobId, location: place("to/"), folder: [], name, ...content })
    if (size > 0 && size <= PART)
      yield* transfer.receivePart({ id: jobId, part: 1 }, size, Stream.make(new Uint8Array(size)))
  })
interface Unsent {
  readonly operation: S3Operation
  /** The line that is being written when the user gives up. */
  readonly line: JournalEntry["_tag"]
  readonly send: Effect.Effect<unknown, unknown, World | App>
  /** The size of `a`. */
  readonly size?: number
}
const across = JobRequest.cases.Copy.make({ source: pick("a"), target: { ...place("to/"), remoteId: twin.id } })
const newFolder = Effect.flatMap(ObjectUsecase, (object) =>
  object.createFolder({ location: place("to/"), name: EntryName.make("new") })
)
const unsent: Readonly<Record<string, Unsent>> = {
  copy: { operation: "copyObject", line: "Intent", send: start(copy("a", "to/")) },
  delete: { operation: "deleteObject", line: "Intent", send: start(erase("a")) },
  put: { operation: "putObject", line: "Intent", send: start(across) },
  "part copy": {
    operation: "copyPart",
    line: "Multipart",
    send: start(copy("a", "to/")),
    size: COPY_SINGLE + 1
  },
  part: { operation: "uploadPart", line: "Multipart", send: start(across), size: PART + 1 },
  complete: { operation: "completeUpload", line: "Intent", send: start(across), size: PART + 1 },
  folder: { operation: "putObject", line: "Intent", send: newFolder },
  "browser upload": { operation: "putObject", line: "Intent", send: sendUpload(1) },
  "browser upload in parts": { operation: "createUpload", line: "Header", send: sendUpload(PART + 1) }
}
for (const [kind, { line, operation, send, size }] of Object.entries(unsent)) {
  // Beyond the grace period of a cancel, and within it.
  for (const wait of [0, 2_000]) {
    check(`nothing is sent once nobody waits: ${kind}, given up ${3_000 - wait} ms before it would be`, (store) =>
      Effect.gen(function* () {
        const memory = yield* S3Memory
        yield* memory.seed(endpoint, bucket, [{ key: ObjectKey.make("a"), size: size ?? 1 }])
        const reached = yield* Deferred.make<void>()
        yield* Effect.gen(function* () {
          const job = yield* JobUsecase
          const fiber = yield* Effect.forkChild(send, { startImmediately: true })
          yield* patient(Deferred.await(reached), 1)
          yield* TestClock.adjust(Math.max(0, wait - 500))
          const known = (yield* job.list()).some((one) => one.jobId === jobId)
          const quitting = yield* Effect.forkChild(
            Effect.andThen(known ? Effect.exit(job.cancel({ jobId })) : Effect.void, Fiber.interrupt(fiber)),
            { startImmediately: true }
          )
          yield* patient(Fiber.join(quitting))
          yield* breathe
          const detail = (yield* job.list()).find((one) => one.jobId === jobId)?.detail
          // It was never sent, so it cannot take effect either.
          if (!["Multipart", "Header"].includes(line)) expect(detail ?? "").not.toContain("take effect")
        }).pipe(Effect.provide(slowly(line, reached)(store)))
        expect((yield* memory.call).filter((one) => one.operation === operation)).toEqual([])
        expect(yield* memory.key(endpoint, bucket)).toEqual(["a"])
        // The Intent keeps nothing either, also after a restart.
        yield* memory.seed(endpoint, bucket, [{ key: ObjectKey.make("b/a"), size: 1 }])
        yield* Effect.gen(function* () {
          yield* plan(copy("b/a", "to/"), later)
          yield* plan(copy("b/a", ""), third)
          yield* createFolder("to/", "new")
          const job = yield* JobUsecase
          // An upload that was opened is on record, so its parts go with the job.
          if ((yield* job.list()).some((one) => one.jobId === jobId)) yield* job.dismiss({ jobId })
          expect(yield* memory.openUpload(endpoint)).toEqual([])
        }).pipe(Effect.provide(program(store)))
      })
    )
  }
}

check("a browser that leaves while its upload is being finished still gets its file", (store) =>
  Effect.gen(function* () {
    yield* seed({})
    const reached = yield* Deferred.make<void>()
    yield* Effect.gen(function* () {
      const transfer = yield* TransferUsecase
      yield* sendUpload(0)
      const finish = transfer.finishUpload({ uploadId: jobId })
      const fiber = yield* Effect.forkChild(finish, { startImmediately: true })
      yield* Deferred.await(reached)
      yield* patient(Fiber.interrupt(fiber))
      expect(yield* content).toEqual({ "to/a": 0 })
      expect((yield* (yield* JobUsecase).list())[0]?.state).toBe(JobState.SUCCEEDED)
    }).pipe(Effect.provide(slowly("Intent", reached)(store)))
  })
)

check("no successful copy can overwrite a newer move after cancel, dismiss and normal stop", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const syncStarted = yield* Deferred.make<void>()
    yield* memory.before("copyObject", Effect.sleep(6000))
    const slow = Layer.effect(
      JobRepository,
      Effect.gen(function* () {
        const repo = yield* JobRepository
        return JobRepository.of({
          ...repo,
          append: (id, lines) =>
            Effect.gen(function* () {
              if (id === jobId && lines.some((line) => line._tag === "Intent")) {
                yield* Deferred.succeed(syncStarted, undefined)
                yield* Effect.sleep(3000)
              }
              yield* repo.append(id, lines)
            })
        })
      })
    ).pipe(Layer.provide(JobMemoryFrom(store)))
    const app = Layer.fresh(
      Layer.mergeAll(JobUsecaseLayer, ObjectUsecaseLayer, TransferUsecaseLayer).pipe(
        Layer.provideMerge(ListingUsecaseLayer),
        Layer.provide(slow)
      )
    )
    yield* seed({ a: 1, "b/a": 2 })

    const first = Effect.gen(function* () {
      const job = yield* JobUsecase
      yield* start(copy("a", "to/"))
      yield* Deferred.await(syncStarted)
      yield* job.cancel({ jobId })
      yield* job.dismiss({ jobId })
    }).pipe(Effect.provide(app))
    const second = Effect.gen(function* () {
      const next = yield* Effect.result(start(move("b/a", "to/"), later))
      if (next._tag === "Failure") return expect(next.failure).toMatchObject(reserved)
      yield* Effect.sleep(500)
    }).pipe(Effect.provide(program(store)))
    const run = yield* Effect.forkChild(Effect.andThen(first, second), { startImmediately: true })
    for (let step = 0; step < 12; step++) {
      yield* TestClock.adjust(1000)
      yield* Effect.yieldNow
    }
    yield* Fiber.join(run)
    const left = yield* content
    expect(left["b/a"] ?? left["to/a"]).toBe(2)
  }).pipe(Effect.scoped)
)

check("a failed verification when another item waits cannot adopt a browser replacement on normal restart", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1, b: 2, "to/b": 3 })
    yield* memory.before(
      "copyObject",
      memory.before(
        "headObject",
        memory.fail({ after: 0, operation: ["headObject"], reason: ProviderReason.ACCESS_DENIED, count: 1 })
      )
    )
    yield* Effect.gen(function* () {
      const req = JobRequest.cases.Move.make({
        source: { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a"), ObjectKey.make("b")] } },
        target: place("to/")
      })
      yield* start(req)
      yield* until(jobId, JobState.WAITING)
      yield* breathe
      yield* TestClock.adjust(5000)
      const err = yield* Effect.flip(upload("to/", "a"))
      if (err._tag !== "ObjectConflict" || !err.question) return yield* Effect.die(err)
      const transfer = yield* TransferUsecase
      yield* transfer.startUpload({
        uploadId: third,
        location: place("to/"),
        folder: [],
        name: EntryName.make("a"),
        size: 1,
        contentType: "image/png",
        conflict: ConflictPolicy.REPLACE,
        replace: err.question.questionId
      })
      yield* transfer.receivePart({ id: third, part: 1 }, 1, Stream.make(Uint8Array.of(1)))
      yield* transfer.finishUpload({ uploadId: third })
    }).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      yield* job.resume({ jobId })
      const first = yield* until(jobId, JobState.WAITING)
      yield* breathe
      const question = first.conflict
      if (!question) return yield* Effect.die("expected a question")
      if (question.item === 1)
        yield* job.resolve({
          jobId,
          resolution: { questionId: question.questionId, choice: ConflictPolicy.SKIP, everyItem: false }
        })
      yield* breathe
      expect((yield* content).a).toBe(1)
    }).pipe(Effect.provide(program(store)))
  })
)

check("expired legacy reservation stays expired when the first owed line tears", (store) =>
  Effect.gen(function* () {
    yield* seed({ a: 1, "b/a": 1 })
    const snap = yield* DecodeJournal(
      '{"seq":0,"_tag":"Header","version":1,"jobId":"11111111-1111-4111-8111-111111111111","kind":"move","request":{"_tag":"Move","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","selection":{"_tag":"Pick","key":["a"]}},"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","prefix":"to/"}},"label":"a","target":"photo/to/","notice":["race"],"address":[{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","endpoint":"https://one.test","region":"us-east-1","addressing":"path"}],"epoch":0}\n{"seq":1,"_tag":"Item","item":0,"source":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"a"}},"target":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photo","key":"to/a"}},"size":1,"etag":"\\"040c5b8c\\"","modifiedEpoch":0,"marker":false,"existing":null}\n{"seq":2,"_tag":"Sealed","count":1,"size":1}\n{"seq":3,"_tag":"Started","conflict":"ask","epoch":0}\n{"seq":4,"_tag":"State","state":"queued","detail":null,"epoch":0}\n{"seq":5,"_tag":"State","state":"running","detail":null,"epoch":0}\n{"seq":6,"_tag":"Intent","item":0,"step":"transfer"}\n'
    )

    store.set(jobId, { ...snap, modifiedEpoch: 0 })
    yield* TestClock.adjust(7200000)
    yield* Effect.gen(function* () {
      yield* start(copy("b/a", "to/"), later)
      yield* until(later, JobState.SUCCEEDED)
      yield* (yield* JobUsecase).resume({ jobId })
      yield* until(jobId, JobState.WAITING)
    }).pipe(Effect.provide(program(store)))
    const saved = store.get(jobId)
    if (!saved) return yield* Effect.die("missing journal")
    const text = EncodeLine(saved.entry.slice(0, 7))
    const line = EncodeLine(saved.entry.slice(7, 8))
    const torn = yield* DecodeJournal(text + line.slice(0, 40))
    expect(torn.torn).toBe(true)
    store.set(jobId, { ...torn, modifiedEpoch: 7200000 })
    yield* Effect.gen(function* () {
      yield* (yield* JobUsecase).resume({ jobId })
      const result = yield* until(jobId, JobState.WAITING, JobState.FAILED, JobState.SUCCEEDED)
      expect(result.state).toBe(JobState.WAITING)
    }).pipe(Effect.provide(program(store)))
  })
)

within("a copy between remotes that fails its comparison leaves nothing to take for its own", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed({ a: 1 })
    // The comparison reads the source again after the copy was written.
    yield* memory.before(
      "putObject",
      memory.fail({ after: 0, operation: ["getObject"], reason: ProviderReason.ACCESS_DENIED })
    )
    yield* start(JobRequest.cases.Move.make({ source: pick("a"), target: { ...place("to/"), remoteId: twin.id } }))
    yield* until(jobId, JobState.FAILED)
    const line = store.get(jobId)?.entry.map(({ _tag }) => _tag) ?? []
    expect(line.indexOf("Answered")).toBeGreaterThan(line.indexOf("Intent"))
    expect(line.indexOf("Answered")).toBeLessThan(line.indexOf("Done"))
    expect(yield* content).toEqual({ a: 1, "to/a": 1 })
  })
)
