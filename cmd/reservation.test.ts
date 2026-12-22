import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Scope, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { S3, S3Error } from "@/server/adapter/s3.adapter"
import { ConditionMode, S3Memory, type S3Operation, type S3Seed } from "@/server/adapter/s3.memory.adapter"
import type { Journal } from "@/server/entity/job.entity"
import { JobMemory, JobMemoryFrom } from "@/server/repository/job.memory.repository"
import { ObjectMemoryLayer } from "@/server/repository/object.memory.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { JobUsecase, JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ObjectUsecase, ObjectUsecaseLayer } from "@/server/usecase/object.usecase"
import { TransferUsecase, TransferUsecaseLayer } from "@/server/usecase/transfer.usecase"
import { JobReason, ProviderReason, UploadReason } from "@/shared/config/error.config"
import { JobPhase, JobState } from "@/shared/config/job.config"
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
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const world = Layer.mergeAll(
  RemoteMemoryFrom({ remote: [{ setting, credential }] }),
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
    yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
    yield* until(jobId, JobState.SUCCEEDED)
    expect(Option.getOrThrow(yield* memory.object(endpoint, { bucket, key: ObjectKey.make("to/a/") })).size).toBe(3)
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
