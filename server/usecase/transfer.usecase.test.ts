import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { ProviderReason, RemoteReason, UploadReason } from "@/shared/config/error.config"
import { JobAction, JobKind, JobState } from "@/shared/config/job.config"
import { PreviewBound, PreviewLimit } from "@/shared/config/preview.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictPolicy, ContentMode, TransferLimit } from "@/shared/config/transfer.config"
import { ObjectConflict } from "@/shared/dto/error.dto"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import { ConditionMode, S3Memory, type S3Operation, type S3Seed } from "../adapter/s3.memory.adapter"
import type { Journal } from "../entity/job.entity"
import { CurrentTrafficMeter } from "../entity/report.entity"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { JobMemoryFrom } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository, type ObjectBody } from "../repository/object.repository"
import { PathAbsentLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { DescribePreview } from "./bound.usecase"
import { ByteBudget, ByteBudgetFrom } from "./budget.usecase"
import { JobUsecase, JobUsecaseLayer } from "./job.usecase"
import { ListingUsecaseLayer } from "./listing.usecase"
import { ParseRange, TransferUsecase, TransferUsecaseFrom, TransferUsecaseLayer } from "./transfer.usecase"

const endpoint = "https://one.test"
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const id = JobId.make("11111111-1111-4111-8111-111111111111")
const other = JobId.make("22222222-2222-4222-8222-222222222222")
const part = TransferLimit.PART

const setting = {
  id: remoteId,
  name: "NAS",
  provider: Provider.MINIO,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
}
/** Another server that happens to hold a bucket of the same name. */
const elsewhere = RemoteId.make("1c9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22")
const away = "http://away.test"
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const world = Layer.mergeAll(
  CacheMemoryRepositoryLayer,
  RemoteMemoryFrom({
    remote: [
      { setting, credential },
      { setting: { ...setting, id: elsewhere, endpoint: away }, credential }
    ]
  }),
  ObjectMemoryLayer,
  PathAbsentLayer,
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)
/** One run of the program over journals that outlive it, composed as the entrypoint does. */
const composed = <A, E, R>(store: Map<JobId, Journal>, transfer: Layer.Layer<A, E, R>) =>
  Layer.fresh(
    Layer.mergeAll(JobUsecaseLayer, transfer).pipe(
      Layer.provideMerge(ListingUsecaseLayer),
      Layer.provide(JobMemoryFrom(store))
    )
  )
const program = (store: Map<JobId, Journal>) => composed(store, TransferUsecaseLayer)
type World = Layer.Success<typeof world>
type Program = Layer.Success<ReturnType<typeof program>>

const check = (name: string, body: (store: Map<JobId, Journal>) => Effect.Effect<void, unknown, World>) =>
  it.effect(name, () => Effect.suspend(() => Effect.andThen(seed(), body(new Map()))).pipe(Effect.provide(world)))
const within = (name: string, body: (store: Map<JobId, Journal>) => Effect.Effect<void, unknown, World | Program>) =>
  check(name, (store) => body(store).pipe(Effect.provide(program(store))))

const seed = (...object: ReadonlyArray<S3Seed>) =>
  Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, object))
const text = (key: string, value: string, contentType?: string): S3Seed => ({
  key: ObjectKey.make(key),
  byte: new TextEncoder().encode(value),
  header: { metadata: {}, ...(contentType === undefined ? {} : { contentType }) }
})
const keys = Effect.flatMap(S3Memory, (memory) => memory.key(endpoint, bucket))
const openUpload = Effect.flatMap(S3Memory, (memory) => memory.openUpload(endpoint))
const objectOf = (key: string) =>
  Effect.flatMap(S3Memory, (memory) =>
    Effect.map(memory.object(endpoint, { bucket, key: ObjectKey.make(key) }), Option.getOrThrow)
  )
const fail = (
  operation: S3Operation,
  { applied = false, count = 1, reason }: { applied?: boolean; count?: number; reason?: ProviderReason } = {}
) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.fail({ after: 0, operation: [operation], applied, count, ...(reason ? { reason } : {}) })
  )
const hold = Effect.fnUntraced(function* (operation: S3Operation) {
  const memory = yield* S3Memory
  const [reached, open] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  yield* memory.before(operation, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)))
  return { reached: Deferred.await(reached), release: Effect.asVoid(Deferred.succeed(open, undefined)) }
})
/** Runs an effect whose retries need time to pass. */
const patient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect)
    for (let turn = 0; turn < 40; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(500))
    return yield* Fiber.join(fiber)
  })

const request = (change: Partial<UploadRequest> = {}): UploadRequest => ({
  uploadId: id,
  location: { remoteId, bucket, prefix: FolderPrefix.make("to/") },
  folder: [],
  name: EntryName.make("a.bin"),
  size: part + 10,
  contentType: "image/png",
  conflict: ConflictPolicy.ASK,
  ...change
})
const start = (change?: Partial<UploadRequest>) =>
  Effect.flatMap(TransferUsecase, (transfer) => transfer.startUpload(request(change)))
const send = (number: number, size: number, value = number, declared = size, uploadId = id) =>
  Effect.flatMap(TransferUsecase, (transfer) =>
    transfer.receivePart({ id: uploadId, part: number }, declared, Stream.make(new Uint8Array(size).fill(value)))
  )
const finish = (uploadId = id) => Effect.flatMap(TransferUsecase, (transfer) => transfer.finishUpload({ uploadId }))
const abort = (uploadId = id) => Effect.flatMap(TransferUsecase, (transfer) => transfer.abortUpload({ uploadId }))
const list = Effect.flatMap(JobUsecase, (job) => job.list())
const sendAll = Effect.andThen(send(1, part), send(2, 10))
const lost = { _tag: "UploadNotFound" }

within("an upload arrives in parts and appears only when it is complete", (store) =>
  Effect.gen(function* () {
    const ticket = yield* start({ folder: [EntryName.make("ก"), EntryName.make("b")] })
    expect(ticket).toEqual({ _tag: "Send", uploadId: id, partSize: part, partCount: 2, received: [] })
    // The id of the upload is on disk before the first part.
    expect(store.get(id)?.entry.map(({ _tag }) => _tag)).toEqual([
      "Header",
      "Item",
      "Sealed",
      "Started",
      "State",
      "Multipart"
    ])
    yield* send(2, 10)
    expect(yield* Effect.flip(finish())).toMatchObject({ reason: UploadReason.PART_MISSING })
    expect(yield* start({ folder: [EntryName.make("ก"), EntryName.make("b")] })).toMatchObject({ received: [2] })
    yield* send(1, part, 9)
    yield* send(1, part, 1)
    expect(yield* keys).toEqual([])
    const created = { key: "to/%E0%B8%81/b/a.bin", name: "a.bin" }
    expect(yield* finish()).toEqual(created)
    expect(yield* finish()).toEqual(created)
    const stored = yield* objectOf(created.key)
    expect(stored).toMatchObject({ size: part + 10, header: { contentType: "image/png" } })
    expect([stored.byte[0], stored.byte[part]]).toEqual([1, 2])
    expect(yield* start({ folder: [EntryName.make("ก"), EntryName.make("b")] })).toMatchObject({ received: [1, 2] })
  })
)

within("a part must be one of the upload's and exactly as long as declared", () =>
  Effect.gen(function* () {
    yield* start()
    const wrong = { reason: UploadReason.PART_SIZE }
    expect(yield* Effect.flip(send(3, 10))).toMatchObject({ reason: UploadReason.PART_NUMBER })
    expect(yield* Effect.flip(send(2, 11))).toMatchObject(wrong)
    expect(yield* Effect.flip(send(2, 11, 1, 10))).toMatchObject(wrong)
    expect(yield* Effect.flip(send(2, 9, 1, 10))).toMatchObject(wrong)
    expect(yield* Effect.flip(send(1, 10, 1, 10, other))).toMatchObject(lost)
    expect(yield* start()).toMatchObject({ received: [] })
  })
)

within("a browser that stops sending gives its memory back", () =>
  Effect.gen(function* () {
    yield* start()
    const transfer = yield* TransferUsecase
    const silent = transfer.receivePart({ id, part: 1 }, part, Stream.never)
    const error = yield* Effect.forkChild(Effect.flip(silent))
    yield* TestClock.adjust(60_000)
    expect(yield* Fiber.join(error)).toMatchObject({ reason: UploadReason.PART_SIZE })
  })
)

within("parts wait while the byte budget is full, and go on as soon as one leaves", () =>
  Effect.gen(function* () {
    const full = TransferLimit.BUDGET / part
    yield* start({ size: part * full + 10 })
    const transfer = yield* TransferUsecase
    const slow = yield* Effect.forEach(Array.from({ length: full }), (_, index) =>
      Effect.forkChild(transfer.receivePart({ id, part: index + 1 }, part, Stream.never), { startImmediately: true })
    )
    const last = yield* Effect.forkChild(send(full + 1, 10))
    for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
    expect(yield* start({ size: part * full + 10 })).toMatchObject({ received: [] })
    // This browser closed its connection.
    yield* Fiber.interrupt(slow[0] ?? last)
    yield* Fiber.join(last)
    expect(yield* start({ size: part * full + 10 })).toMatchObject({ received: [full + 1] })
    yield* Fiber.interruptAll(slow)
    yield* abort()
  })
)

within("an empty file is written at the end, with a type guessed from its name", () =>
  Effect.gen(function* () {
    const change = { size: 0, name: EntryName.make("note.txt"), contentType: "bad\r\nheader" }
    expect(yield* start(change)).toMatchObject({ partCount: 0 })
    expect(yield* keys).toEqual([])
    yield* fail("putObject", { applied: true })
    expect(yield* patient(finish())).toEqual({ key: "to/note.txt", name: "note.txt" })
    expect(yield* objectOf("to/note.txt")).toMatchObject({ size: 0, header: { contentType: "text/plain" } })
  })
)

within("every conflict policy keeps its promise", () =>
  Effect.gen(function* () {
    yield* seed(text("to/a.bin", "theirs"))
    const conflict = { _tag: "ObjectConflict", key: "to/a.bin" }
    expect(yield* Effect.flip(start())).toMatchObject(conflict)
    expect(yield* start({ conflict: ConflictPolicy.SKIP })).toEqual({ _tag: "Skip", uploadId: id })
    expect(yield* list).toEqual([])

    yield* start({ conflict: ConflictPolicy.KEEP_BOTH, size: 10 })
    // The first one has not finished, and its name is taken all the same.
    yield* start({ conflict: ConflictPolicy.KEEP_BOTH, size: 10, uploadId: other })
    yield* Effect.andThen(send(1, 10), send(1, 10, 2, 10, other))
    expect(yield* finish()).toMatchObject({ name: "a (2).bin" })
    expect(yield* finish(other)).toMatchObject({ name: "a (3).bin" })
    expect(new TextDecoder().decode((yield* objectOf("to/a.bin")).byte)).toBe("theirs")
  })
)

within("Keep Both looks at the uploads of the same server only", () =>
  Effect.gen(function* () {
    yield* Effect.flatMap(S3Memory, (memory) => memory.seed(away, bucket, [text("to/a.bin", "far")]))
    yield* seed(text("to/a.bin", "theirs"))
    const both = { conflict: ConflictPolicy.KEEP_BOTH, size: 10 }
    const location = { remoteId: elsewhere, bucket, prefix: FolderPrefix.make("to/") }
    yield* start({ ...both, uploadId: other, location })
    yield* start(both)
    yield* send(1, 10)
    expect(yield* finish()).toMatchObject({ name: "a (2).bin" })
  })
)

/** What a refused call asks the user. */
const questionIn = Effect.fnUntraced(function* <A, R>(call: Effect.Effect<A, { readonly _tag: string }, R>) {
  const error = yield* Effect.flip(call)
  return error instanceof ObjectConflict && error.question
    ? error.question
    : yield* Effect.die(`Expected a conflict with its question, not ${error._tag}.`)
})
for (const [name, size, sendIt] of [
  ["one part", 10, send(1, 10)],
  ["two parts", part + 10, sendAll]
] as const) {
  within(`Replace replaces only the version that the user saw, in ${name}`, () =>
    Effect.gen(function* () {
      const replacing = { conflict: ConflictPolicy.REPLACE, size }
      yield* seed(text("to/a.bin", "theirs"))
      const shown = yield* questionIn(start({ size }))
      expect(shown).toMatchObject({ version: { size: 6, modified: { label: expect.any(String) } } })
      // Nobody has agreed to anything yet.
      expect(yield* questionIn(start(replacing))).toEqual(shown)
      // It changed while the question was open.
      yield* seed(text("to/a.bin", "newer"))
      const second = yield* questionIn(start({ ...replacing, replace: shown.questionId }))
      expect(second).toMatchObject({ version: { size: 5 } })
      yield* start({ ...replacing, replace: second.questionId })
      // And once more while the file was on its way.
      yield* seed(text("to/a.bin", "newest"))
      yield* sendIt
      const third = yield* questionIn(finish())
      expect(third).toMatchObject({ version: { size: 6 } })
      expect(yield* questionIn(finish())).toEqual(third)
      expect(new TextDecoder().decode((yield* objectOf("to/a.bin")).byte)).toBe("newest")
      expect(yield* list).toMatchObject([{ state: JobState.FAILED, action: [JobAction.DISMISS] }])
      yield* abort()
      expect(yield* openUpload).toEqual([])
      yield* start({ ...replacing, replace: third.questionId })
      yield* sendIt
      yield* finish()
      expect((yield* objectOf("to/a.bin")).size).toBe(size)
    })
  )

  within(`of two uploads to one free name only the first is stored, whatever the provider ignores, in ${name}`, () =>
    Effect.gen(function* () {
      const memory = yield* S3Memory
      yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.IGNORED })
      yield* start({ size })
      yield* start({ size, uploadId: other })
      const parts = (uploadId: JobId, value: number) =>
        Effect.andThen(send(1, part, value, part, uploadId), send(2, 10, value, 10, uploadId))
      const last = (uploadId: JobId, value: number) =>
        size > part ? finish(uploadId) : Effect.andThen(send(1, 10, value, 10, uploadId), finish(uploadId))
      if (size > part) yield* Effect.andThen(parts(id, 1), parts(other, 2))
      // The first one has looked and is about to write. Without a queue the second looks now as well.
      const { reached, release } = yield* hold(size > part ? "completeUpload" : "putObject")
      const first = yield* Effect.forkChild(last(id, 1))
      yield* reached
      const second = yield* Effect.forkChild(Effect.flip(last(other, 2)))
      for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
      yield* release
      yield* Fiber.join(first)
      expect(yield* Fiber.join(second)).toMatchObject({ _tag: "ObjectConflict", question: { version: { size } } })
      expect((yield* objectOf("to/a.bin")).byte[0]).toBe(1)
    })
  )
}

for (const [name, size, sendIt] of [
  ["one part", 10, send(1, 10)],
  ["two parts", part + 10, sendAll]
] as const) {
  within(`Replace asks again when the same bytes got other metadata meanwhile, in ${name}`, () =>
    Effect.gen(function* () {
      const memory = yield* S3Memory
      const old = text("to/a.bin", "theirs")
      const renew = (title: string) =>
        Effect.andThen(
          TestClock.adjust(1_000),
          memory.seed(endpoint, bucket, [{ ...old, header: { metadata: { title } } }])
        )
      yield* renew("old")
      const shown = yield* questionIn(start({ size }))
      const replacing = { conflict: ConflictPolicy.REPLACE, size, replace: shown.questionId }
      yield* renew("new")
      const second = yield* questionIn(start(replacing))
      expect(second.version.etag).toBe(shown.version.etag)
      yield* start({ ...replacing, replace: second.questionId })
      yield* renew("newest")
      yield* sendIt
      expect(yield* questionIn(finish())).toMatchObject({ version: { etag: shown.version.etag } })
      expect((yield* objectOf("to/a.bin")).header.metadata).toEqual({ title: "newest" })
    })
  )
}

within("one Replace is good for one upload, and a restart asks again", (store) =>
  Effect.gen(function* () {
    yield* seed(text("to/a.bin", "theirs"))
    const { questionId, version } = yield* questionIn(start({ size: 10 }))
    // Asked again about the same object, it is the same question.
    expect(yield* questionIn(start({ size: 10 }))).toEqual({ questionId, version })
    const replacing = { size: 10, conflict: ConflictPolicy.REPLACE, replace: questionId }
    yield* start(replacing)
    // The answer to this call may get lost, but another upload needs an answer of its own.
    expect(yield* start(replacing)).toMatchObject({ uploadId: id })
    const next = yield* questionIn(start({ ...replacing, uploadId: other }))
    expect(next.questionId).not.toBe(questionId)
    expect(next.version).toEqual(version)
    // An open question belongs to one destination.
    yield* seed(text("to/b.bin", "theirs"))
    const elsewhere = { ...replacing, uploadId: other, name: EntryName.make("b.bin"), replace: next.questionId }
    expect((yield* questionIn(start(elsewhere))).questionId).not.toBe(next.questionId)
    yield* Effect.gen(function* () {
      const late = start({ ...replacing, uploadId: other, replace: next.questionId })
      expect((yield* questionIn(late)).questionId).not.toBe(next.questionId)
    }).pipe(Effect.provide(program(store)))
  })
)

/** Moves files into the folder that the uploads of these tests go to. */
const moving = Effect.fnUntraced(function* (...name: ReadonlyArray<string>) {
  const job = yield* JobUsecase
  yield* seed(...name.map((one) => text(one, "original")))
  yield* TestClock.adjust(1_000)
  const source = { remoteId, bucket, selection: { _tag: "Pick", key: name.map((one) => ObjectKey.make(one)) } } as const
  const target = { remoteId, bucket, prefix: FolderPrefix.make("to/") }
  yield* Stream.runDrain(job.plan({ jobId: other, request: JobRequest.cases.Move.make({ source, target }) }))
  yield* job.start({ jobId: other, count: name.length, conflict: ConflictPolicy.ASK })
})
const idle = Effect.repeat(Effect.yieldNow, { times: 100 })
const read = (key: string) => Effect.map(objectOf(key), ({ byte }) => new TextDecoder().decode(byte))

within("a browser cannot replace the copy while its source is being deleted", () =>
  Effect.gen(function* () {
    const removal = yield* hold("deleteObject")
    yield* moving("a.bin")
    yield* removal.reached
    const { questionId } = yield* questionIn(start({ size: 10 }))
    yield* start({ size: 10, conflict: ConflictPolicy.REPLACE, replace: questionId })
    const upload = yield* Effect.forkChild(send(1, 10))
    yield* idle
    expect(yield* read("to/a.bin")).toBe("original")
    yield* removal.release
    yield* Fiber.join(upload)
    yield* finish()
    expect((yield* objectOf("to/a.bin")).byte).toEqual(new Uint8Array(10).fill(1))
    expect(yield* keys).toEqual(["to/a.bin"])
  })
)

within("a source stays while a browser is replacing its copy, and after that", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const [reached, open] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    // The second copy waits, so no source is deleted yet.
    yield* interfere("copyObject", 1, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)))
    yield* moving("a.bin", "b.bin")
    yield* Deferred.await(reached)
    yield* idle
    const { questionId } = yield* questionIn(start({ size: 10 }))
    yield* start({ size: 10, conflict: ConflictPolicy.REPLACE, replace: questionId })
    const put = yield* hold("putObject")
    const upload = yield* Effect.forkChild(send(1, 10))
    yield* put.reached
    yield* Deferred.succeed(open, undefined)
    yield* idle
    const removed = Effect.map(memory.call, (call) =>
      call.filter(({ operation }) => operation === "deleteObject").map(({ target }) => target)
    )
    expect(yield* removed).toEqual(["b.bin"])
    yield* put.release
    yield* Fiber.join(upload)
    yield* idle
    expect(yield* removed).toEqual(["b.bin"])
    expect(yield* read("a.bin")).toBe("original")
  })
)

within("an upload and a job that write one key do it one after the other", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.IGNORED })
    yield* seed(text("a.bin", "copied"))
    const job = yield* JobUsecase
    const target = { remoteId, bucket, prefix: FolderPrefix.make("to/") }
    const source = { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a.bin")] } } as const
    const copy = JobRequest.cases.Copy.make({ source, target })
    yield* start()
    yield* sendAll
    yield* Stream.runDrain(job.plan({ jobId: other, request: copy }))
    const { reached, release } = yield* hold("copyObject")
    yield* job.start({ jobId: other, count: 1, conflict: ConflictPolicy.ASK })
    yield* reached
    const late = yield* Effect.forkChild(Effect.flip(finish()))
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
    yield* release
    expect(yield* Fiber.join(late)).toMatchObject({ _tag: "ObjectConflict", question: { version: { size: 6 } } })
    expect(new TextDecoder().decode((yield* objectOf("to/a.bin")).byte)).toBe("copied")
  })
)

within("an object that appears during the upload is not overwritten", () =>
  Effect.gen(function* () {
    yield* start()
    yield* sendAll
    yield* seed(text("to/a.bin", "theirs"))
    expect(yield* Effect.flip(finish())).toMatchObject({ _tag: "ObjectConflict" })
    // The user moved it away, and the parts are still there.
    yield* Effect.flatMap(S3Memory, (memory) => memory.heal)
    expect(yield* start()).toMatchObject({ received: [1, 2] })
    expect(new TextDecoder().decode((yield* objectOf("to/a.bin")).byte)).toBe("theirs")
  })
)

within("a lost answer is checked before anything is sent again", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* start()
    yield* sendAll
    yield* fail("completeUpload", { applied: true, count: Number.POSITIVE_INFINITY })
    yield* patient(finish())
    expect((yield* memory.call).filter(({ operation }) => operation === "completeUpload")).toHaveLength(1)
    expect((yield* objectOf("to/a.bin")).size).toBe(part + 10)

    // The provider is away for the whole call and had done the work.
    yield* start({ uploadId: other, name: EntryName.make("b.bin") })
    yield* Effect.andThen(send(1, part, 1, part, other), send(2, 10, 2, 10, other))
    yield* memory.fail({ after: 0, applied: true })
    expect(yield* patient(Effect.flip(finish(other)))).toMatchObject({ _tag: "ProviderError" })
    yield* memory.heal
    yield* patient(finish(other))
    expect((yield* objectOf("to/b.bin")).size).toBe(part + 10)
  })
)

/** Lets time pass until every one of these calls has an answer, and fails if one never gets it. */
const settled = Effect.fnUntraced(function* (call: ReadonlyArray<Fiber.Fiber<unknown, unknown>>, note: string) {
  const waiting = () => call.filter((fiber) => fiber.pollUnsafe() === undefined).length
  // Browsers that stall one after the other cost a minute each.
  for (let turn = 0; turn < 200 && waiting() > 0; turn++) {
    yield* Effect.repeat(Effect.yieldNow, { times: 20 })
    yield* TestClock.adjust(10_000)
  }
  const left = waiting()
  // Whatever hangs is stopped here, so that the test fails instead of hanging too.
  yield* Effect.forEach(call, (fiber) => Effect.forkChild(Fiber.interrupt(fiber)), { discard: true })
  expect(left, `${note}: calls without an answer`).toBe(0)
})

/** Memory for one whole part only, so that every request that holds bytes stands in the way of all others. */
const Memory = ByteBudgetFrom(part)
const Narrow = Layer.merge(TransferUsecaseFrom(Memory), Memory)

check("a finish whose answer was lost recovers while copies of its parts fill the memory", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const transfer = yield* TransferUsecase
    yield* start()
    yield* sendAll
    const { reached, release } = yield* hold("completeUpload")
    yield* fail("completeUpload", { applied: true })
    const done = yield* Effect.forkChild(finish())
    yield* reached
    // The browser heard nothing and sends everything again, some of it over a connection that stalls.
    const again = yield* Effect.forEach(Array.from({ length: 16 }), (_, index) =>
      Effect.forkChild(index % 2 === 0 ? send(1, part) : transfer.receivePart({ id, part: 1 }, part, Stream.never))
    )
    const retried = yield* Effect.forkChild(finish())
    yield* idle
    yield* release
    yield* settled([done, retried, ...again], "lost completion")
    expect(yield* Fiber.join(done)).toEqual({ key: "to/a.bin", name: "a.bin" })
    expect(yield* Fiber.join(retried)).toEqual({ key: "to/a.bin", name: "a.bin" })
    // Copies of parts that are stored succeed without a byte sent to the provider.
    yield* Effect.forEach(again, (fiber) => Fiber.join(fiber))
    const sent = (yield* memory.call).filter(({ operation }) => operation === "uploadPart")
    expect(sent).toHaveLength(2)
  }).pipe(Effect.provide(composed(store, Narrow).pipe(Layer.provideMerge(Quick))))
)

within("a finish does not wait for a second copy of a part that was stored just now", () =>
  Effect.gen(function* () {
    const transfer = yield* TransferUsecase
    yield* start()
    yield* send(2, 10)
    const { reached, release } = yield* hold("uploadPart")
    const first = yield* Effect.forkChild(send(1, part))
    yield* reached
    const second = yield* Effect.forkChild(transfer.receivePart({ id, part: 1 }, part, Stream.never))
    yield* idle
    const done = yield* Effect.forkChild(finish())
    yield* idle
    yield* release
    // No time passes, so a wait for the silent browser would never end.
    yield* Fiber.join(first)
    yield* Fiber.join(second)
    expect(yield* Fiber.join(done)).toEqual({ key: "to/a.bin", name: "a.bin" })
  })
)

/** Digests at once. Web Crypto works in real time, which these many turns of virtual time would outrun. */
const Quick = Layer.succeed(
  Digest.Digest,
  Digest.Digest.of({
    digest: (_, data) => Effect.sync(() => data.slice(0, 32)),
    digestHex: (_, data) => Effect.sync(() => `${data.length} ${data[0] ?? ""}`)
  })
)

/** A small generator with a seed, so that a failing order of calls can be run again. */
const Dice = (seed: number) => {
  let state = seed
  return (side: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff
    return Math.floor((state / 0x80000000) * side)
  }
}

it.effect(
  "no order of parts, copies of parts, finish, abort and expiry leaves a call without an answer",
  () =>
    Effect.gen(function* () {
      const seen = new Set<string>()
      for (let round = 0; round < 150; round++) {
        const roll = Dice(round * 7_919 + 1)
        yield* Effect.gen(function* () {
          const memory = yield* S3Memory
          const transfer = yield* TransferUsecase
          const single = roll(3) === 0
          const size = single ? 10 : part + 10
          const range = single ? [10] : [part, 10]
          const change = { size, conflict: ConflictPolicy.REPLACE }
          const call: Fiber.Fiber<unknown, unknown>[] = []
          const order: string[] = []
          const run = Effect.fnUntraced(function* (name: string, effect: Effect.Effect<unknown, unknown>) {
            order.push(name)
            call.push(yield* Effect.forkChild(effect))
          })
          yield* seed()
          yield* start(change)
          for (let step = 0; step < 14; step++) {
            const index = roll(range.length)
            const length = range[index] ?? 0
            const kind = roll(12)
            if (kind < 4)
              yield* run(
                "part",
                transfer.receivePart({ id, part: index + 1 }, length, Stream.make(new Uint8Array(length)))
              )
            else if (kind < 6)
              yield* run("stalled", transfer.receivePart({ id, part: index + 1 }, length, Stream.never))
            else if (kind < 8) yield* run("finish", transfer.finishUpload({ uploadId: id }))
            else if (kind === 8) yield* run("abort", transfer.abortUpload({ uploadId: id }))
            else if (kind === 9) yield* run("start", transfer.startUpload(request(change)))
            else if (kind === 10) {
              const last = call[roll(call.length)]
              // A browser closes its connection.
              if (last) yield* run("leave", Fiber.interrupt(last))
            } else {
              order.push("fault")
              yield* memory.fail({ after: roll(3), applied: roll(2) === 0, count: 1 + roll(3) })
            }
            if (roll(2) === 0) yield* Effect.repeat(Effect.yieldNow, { times: roll(30) })
            if (roll(8) === 0) {
              order.push("expiry")
              yield* TestClock.adjust(31 * 60_000)
            }
          }
          for (const name of order) seen.add(name)
          const note = `round ${round}: ${order.join(", ")}`
          yield* settled(call, note)
          // Nothing kept its memory or its place either.
          yield* memory.heal
          const budget = yield* ByteBudget
          const last = yield* Effect.forkChild(Effect.andThen(budget.within(budget.limit, Effect.void), abort()))
          yield* settled([last], `${note}, then all of the memory`)
          yield* Fiber.join(last)
        }).pipe(
          Effect.provide(composed(new Map(), Narrow).pipe(Layer.provideMerge(Layer.fresh(Layer.merge(world, Quick)))))
        )
      }
      expect(Array.from(seen).sort()).toEqual([
        "abort",
        "expiry",
        "fault",
        "finish",
        "leave",
        "part",
        "stalled",
        "start"
      ])
    }),
  60_000
)

/** Lets another writer act right before request number `skip + 1` of this kind. */
const interfere = (operation: S3Operation, skip: number, effect: Effect.Effect<void>) =>
  Effect.flatMap(S3Memory, (memory) => {
    const wait = (left: number): Effect.Effect<void> =>
      memory.before(operation, left === 0 ? effect : Effect.suspend(() => wait(left - 1)))
    return wait(skip)
  })

within("another writer's object of the same size is not taken for the upload", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const theirs = (size: number, contentType: string): S3Seed => ({
      key: ObjectKey.make("to/a.bin"),
      byte: new Uint8Array(size).fill(7),
      header: { contentType, metadata: {} }
    })
    // The provider completed the upload, its answer was lost, and then someone wrote the same name.
    yield* start()
    yield* sendAll
    yield* fail("completeUpload", { applied: true })
    yield* interfere("headObject", 1, memory.seed(endpoint, bucket, [theirs(part + 10, "image/png")]))
    const uncertain = { _tag: "UploadRejected", reason: UploadReason.UNCERTAIN }
    expect(yield* patient(Effect.flip(finish()))).toMatchObject(uncertain)
    expect(yield* list).toMatchObject([{ state: JobState.FAILED, action: [JobAction.DISMISS] }])
    expect(yield* patient(Effect.flip(finish()))).toMatchObject(uncertain)
    expect((yield* objectOf("to/a.bin")).byte[0]).toBe(7)

    // The same with a file of one part, and with equal bytes under another type.
    for (const [value, contentType] of [
      [1, "image/png"],
      [7, "text/plain"]
    ] as const) {
      // The browser takes a new id for every try. The old one may still reserve its name.
      const uploadId = JobId.make(yield* Effect.flatMap(SecureRandom.SecureRandom, ({ uuidV4 }) => uuidV4()))
      const name = EntryName.make(`${value}.bin`)
      const wrong = { ...theirs(6, contentType), key: ObjectKey.make(`to/${name}`) }
      yield* start({ uploadId, name, size: 6 })
      yield* fail("putObject", { applied: true })
      yield* interfere("headObject", 1, memory.seed(endpoint, bucket, [wrong]))
      yield* patient(send(1, 6, value, 6, uploadId))
      const conflict = yield* Effect.flip(finish(uploadId))
      expect(conflict).toMatchObject({ _tag: "ObjectConflict", question: { version: { size: 6 } } })
      expect((yield* objectOf(`to/${name}`)).header.contentType).toBe(contentType)
    }
  })
)

within("a refused upload is a conflict, even when the other writer's object has the same bytes", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const byte = new Uint8Array(6).fill(1)
    const theirs = { key: ObjectKey.make("to/a.bin"), byte, header: { contentType: "image/png", metadata: {} } }
    yield* start({ size: 6 })
    yield* interfere("headObject", 0, memory.seed(endpoint, bucket, [theirs]))
    yield* send(1, 6)
    expect(yield* Effect.flip(finish())).toMatchObject({ _tag: "ObjectConflict", question: { version: { size: 6 } } })
  })
)

within("an upload never continues on another server than the one it began with", (store) =>
  Effect.gen(function* () {
    const [memory, remote] = [yield* S3Memory, yield* RemoteRepository]
    const point = (to: string) => remote.save({ ...setting, endpoint: to }, credential)
    const changed = { _tag: "RemoteInvalid", reason: RemoteReason.CHANGED }
    yield* memory.seed(away, bucket, [])
    yield* start()
    yield* sendAll
    yield* point(away)
    expect(yield* Effect.flip(send(2, 10))).toMatchObject(changed)
    expect(yield* Effect.flip(finish())).toMatchObject(changed)
    // Its parts are on the old server, so the record that names them stays.
    expect(yield* Effect.flip(abort())).toMatchObject(changed)
    yield* Effect.gen(function* () {
      expect(yield* Effect.flip(start())).toMatchObject(changed)
    }).pipe(Effect.provide(program(store)))
    expect(yield* memory.key(away, bucket)).toEqual([])
    yield* point(endpoint)
    expect(yield* finish()).toMatchObject({ name: "a.bin" })
    expect(yield* keys).toEqual(["to/a.bin"])
  })
)

check("an upload whose completion was never confirmed is recognized after a restart", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* Effect.gen(function* () {
      yield* start()
      yield* sendAll
      yield* memory.fail({ after: 2, applied: true })
      yield* patient(Effect.flip(finish()))
    }).pipe(Effect.provide(program(store)))
    yield* memory.heal
    yield* Effect.gen(function* () {
      expect(yield* start()).toMatchObject({ received: [1, 2] })
      expect(yield* finish()).toMatchObject({ name: "a.bin" })
      expect((yield* memory.call).filter(({ operation }) => operation === "completeUpload")).toHaveLength(1)
    }).pipe(Effect.provide(program(store)))
  })
)

within("a file of one part is stored in one request, and sending it again changes nothing", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const calls = Effect.map(memory.call, (call) => call.map(({ operation }) => operation))
    yield* start({ size: part })
    yield* send(1, part)
    yield* send(1, part, 9)
    expect(yield* finish()).toMatchObject({ name: "a.bin" })
    expect((yield* calls).filter((operation) => /upload|put/i.test(operation))).toEqual(["putObject"])
    expect(yield* objectOf("to/a.bin")).toMatchObject({ size: part, header: { contentType: "image/png" } })
    expect((yield* objectOf("to/a.bin")).byte[0]).toBe(1)
    expect(yield* start({ size: part })).toMatchObject({ received: [1] })
    expect(yield* list).toMatchObject([{ state: JobState.SUCCEEDED }])

    // The answer is lost, and the browser sends the same part once more.
    const name = EntryName.make("b.bin")
    yield* start({ uploadId: other, name, size: 10 })
    yield* memory.fail({ after: 0, applied: true })
    expect(yield* patient(Effect.flip(send(1, 10, 1, 10, other)))).toMatchObject({ _tag: "ProviderError" })
    yield* memory.heal
    expect(yield* Effect.flip(finish(other))).toMatchObject({ reason: UploadReason.PART_MISSING })
    yield* send(1, 10, 1, 10, other)
    yield* finish(other)
    expect((yield* calls).filter((operation) => operation === "putObject")).toHaveLength(2)
  })
)

within("an upload whose browser is gone ends by itself and can be taken up again", (store) =>
  Effect.gen(function* () {
    const half = 15 * 60_000
    yield* start()
    yield* send(2, 10)
    yield* TestClock.adjust(half)
    // Another sign of life.
    yield* start()
    yield* TestClock.adjust(half + 120_000)
    expect(yield* list).toMatchObject([{ state: JobState.RUNNING }])
    yield* TestClock.adjust(half)
    expect(yield* list).toMatchObject([
      {
        state: JobState.INTERRUPTED,
        action: [JobAction.RESELECT, JobAction.DISMISS],
        detail: expect.stringContaining("browser")
      }
    ])
    expect(yield* openUpload).toEqual([])
    expect(yield* Effect.flip(send(1, part))).toMatchObject(lost)

    const transfer = yield* TransferUsecase
    expect(yield* transfer.describeUpload({ uploadId: id })).toEqual(request())
    expect(yield* Effect.flip(transfer.describeUpload({ uploadId: other }))).toMatchObject(lost)
    // Another file of the same name and size.
    expect(yield* Effect.flip(start({ modifiedEpoch: 5 }))).toMatchObject({ reason: UploadReason.ID_REUSED })
    expect(yield* start()).toMatchObject({ received: [] })
    yield* sendAll
    yield* finish()
    expect((yield* objectOf("to/a.bin")).size).toBe(part + 10)

    yield* start({ uploadId: other, name: EntryName.make("b.bin"), size: 10 })
    yield* TestClock.adjust(3 * half)
    yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId: other }))
    expect(store.has(other)).toBe(false)
  })
)

within("a slow upload is not taken for an abandoned one, and parts that cannot be removed are tried again", () =>
  Effect.gen(function* () {
    const minute = 60_000
    yield* start()
    const transfer = yield* TransferUsecase
    // One byte every half minute for forty minutes, then the rest.
    const slow = Stream.concat(
      Stream.range(1, 80).pipe(Stream.mapEffect(() => Effect.as(Effect.sleep(minute / 2), new Uint8Array(1)))),
      Stream.make(new Uint8Array(part - 80))
    )
    const sending = yield* Effect.forkChild(transfer.receivePart({ id, part: 1 }, part, slow))
    for (let turn = 0; turn < 80; turn++) yield* TestClock.adjust(minute / 2)
    yield* Fiber.join(sending)
    expect(yield* list).toMatchObject([{ state: JobState.RUNNING }])

    const memory = yield* S3Memory
    yield* memory.fail({ after: 0, operation: ["abortUpload"], reason: ProviderReason.ACCESS_DENIED })
    yield* TestClock.adjust(35 * minute)
    expect(yield* list).toMatchObject([{ state: JobState.INTERRUPTED }])
    expect(yield* openUpload).toHaveLength(1)
    yield* memory.heal
    yield* TestClock.adjust(2 * minute)
    expect(yield* openUpload).toEqual([])
  })
)

within("an id means one upload", () =>
  Effect.gen(function* () {
    const reused = { reason: UploadReason.ID_REUSED }
    yield* start()
    expect(yield* Effect.flip(start({ size: 11 }))).toMatchObject(reused)
    const job = yield* JobUsecase
    yield* job.cancel({ jobId: id })
    expect(yield* openUpload).toEqual([])
    expect(yield* Effect.flip(start())).toMatchObject(reused)
    expect(yield* Effect.flip(send(1, part))).toMatchObject(lost)
    expect(yield* Effect.flip(finish())).toMatchObject(lost)
    expect(yield* Effect.flip(finish(other))).toMatchObject(lost)
    yield* abort()
    yield* abort()
    expect(yield* start()).toMatchObject({ received: [] })
  })
)

within("aborting waits for a part in flight and leaves nothing, but never deletes a finished object", (store) =>
  Effect.gen(function* () {
    yield* start()
    const { reached, release } = yield* hold("uploadPart")
    const sending = yield* Effect.forkChild(send(2, 10))
    yield* reached
    const aborting = yield* Effect.forkChild(abort())
    yield* TestClock.adjust(1_000)
    expect(store.size).toBe(1)
    yield* release
    yield* Fiber.join(sending)
    yield* Fiber.join(aborting)
    expect(yield* openUpload).toEqual([])
    expect(store.size).toBe(0)

    yield* start({ size: 10 })
    yield* send(1, 10)
    yield* finish()
    yield* abort()
    expect(yield* keys).toEqual(["to/a.bin"])
  })
)

within("a refused start leaves no job behind", (store) =>
  Effect.gen(function* () {
    yield* fail("createUpload", { reason: ProviderReason.ACCESS_DENIED })
    expect(yield* Effect.flip(start())).toMatchObject({ _tag: "ProviderError" })
    expect(store.size).toBe(0)
    const long = EntryName.make("x".repeat(1_025))
    expect(yield* Effect.flip(start({ name: long }))).toMatchObject({ reason: UploadReason.NAME })
    expect(yield* Effect.flip(start({ size: TransferLimit.OBJECT }))).toMatchObject({ reason: UploadReason.TOO_LARGE })
    const location = { remoteId, bucket, prefix: FolderPrefix.make("a/../") }
    expect(yield* Effect.flip(start({ location }))).toMatchObject({ _tag: "ObjectUnaddressable" })
  })
)

within("uploads and jobs share one list", () =>
  Effect.gen(function* () {
    yield* start()
    expect(yield* list).toMatchObject([
      { jobId: id, kind: JobKind.UPLOAD, state: JobState.RUNNING, label: "a.bin", target: "photo/to/" }
    ])
    yield* sendAll
    yield* finish()
    expect(yield* list).toMatchObject([{ state: JobState.SUCCEEDED, doneSize: part + 10 }])
  })
)

check("after a restart only the browser can continue, with the parts that really arrived", (store) =>
  Effect.gen(function* () {
    yield* Effect.andThen(start(), send(2, 10)).pipe(Effect.provide(program(store)))
    yield* Effect.gen(function* () {
      expect(yield* list).toMatchObject([
        { state: JobState.INTERRUPTED, action: [JobAction.RESELECT, JobAction.DISMISS] }
      ])
      const job = yield* JobUsecase
      expect(yield* Effect.flip(job.resume({ jobId: id }))).toMatchObject({ _tag: "JobRejected" })
      expect(yield* Effect.flip(send(1, part))).toMatchObject(lost)
      expect(yield* start()).toMatchObject({ received: [2] })
      yield* send(1, part)
      yield* finish()
      expect((yield* objectOf("to/a.bin")).size).toBe(part + 10)
    }).pipe(Effect.provide(program(store)))
  })
)

check("an upload that the provider forgot starts from its first part", (store) =>
  Effect.gen(function* () {
    yield* Effect.andThen(start(), send(2, 10)).pipe(Effect.provide(program(store)))
    yield* fail("listPart", { reason: ProviderReason.NO_SUCH_UPLOAD })
    yield* Effect.andThen(
      Effect.map(start(), (ticket) => expect(ticket).toMatchObject({ received: [] })),
      Effect.andThen(sendAll, finish())
    ).pipe(Effect.provide(program(store)))
    expect((yield* objectOf("to/a.bin")).size).toBe(part + 10)
  })
)

/** What the client was told of an object before it asks for its bytes. */
const shownOf = Effect.fnUntraced(function* (name: string) {
  const address = { bucket, key: ObjectKey.make(name) }
  const head = yield* (yield* ObjectRepository).head(yield* (yield* RemoteRepository).connect(remoteId), address)
  return Option.isSome(head) ? DescribePreview({ remoteId, ...address }, head.value).version : ""
})

const open = (
  key: string,
  mode: ContentMode = ContentMode.ATTACHMENT,
  range?: string,
  bound: PreviewBound = PreviewBound.NONE
) =>
  Effect.gen(function* () {
    const transfer = yield* TransferUsecase
    const query = { remote: remoteId, bucket, key: ObjectKey.make(key), mode, bound, version: yield* shownOf(key) }
    const content = yield* transfer.open(query, Option.fromUndefinedOr(range))
    const body = yield* Stream.mkString(Stream.decodeText(content.body))
    return { ...content, body }
  }).pipe(Effect.scoped)

within("a download is an attachment, and only harmless types are shown", () =>
  Effect.gen(function* () {
    yield* seed(
      text("%E0%B8%A0%E0%B8%B2%E0%B8%9E.svg", "<svg>", "image/svg+xml"),
      text("a.md", "# hi", "text/markdown"),
      {
        ...text("b.txt", "zip", "text/plain"),
        header: { metadata: {}, contentType: "text/plain", contentEncoding: "gzip" }
      },
      { ...text("c", "x"), header: { metadata: {}, contentType: "text/html", contentEncoding: "aws-chunked" } }
    )
    const generic = "application/octet-stream"
    expect(yield* open("a.md")).toMatchObject({ contentType: generic, body: "# hi", size: 4, length: 4 })
    expect((yield* open("a.md")).disposition).toMatch(/^attachment; /)
    const shown = yield* open("a.md", ContentMode.INLINE)
    expect(shown).toMatchObject({ contentType: "text/plain" })
    expect(shown.disposition).toMatch(/^inline; /)
    const svg = yield* open("%E0%B8%A0%E0%B8%B2%E0%B8%9E.svg", ContentMode.INLINE)
    expect(svg.contentType).toBe(generic)
    expect(svg.disposition).toMatch(/^attachment; /)
    expect((yield* open("b.txt")).contentEncoding).toEqual(Option.some("gzip"))
    expect((yield* open("c")).contentEncoding).toEqual(Option.none())
    expect(yield* Effect.flip(open("nothing"))).toMatchObject({ _tag: "ObjectNotFound" })
    expect(yield* Effect.flip(open("a/../b"))).toMatchObject({ _tag: "ObjectUnaddressable" })
  })
)

within("a preview is read once while the object stays, and any part of it comes from that", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const reads = Effect.map(memory.call, (call) => call.filter((one) => one.operation === "getObject").length)
    const look = (range?: string) => open("a.txt", ContentMode.INLINE, range, PreviewBound.LOOK)
    yield* seed(text("a.txt", "0123456789", "text/plain"))
    // A part alone says nothing about the rest.
    expect((yield* look("bytes=2-4")).body).toBe("234")
    expect((yield* look()).body).toBe("0123456789")
    const before = yield* reads
    expect(yield* look("bytes=2-4")).toMatchObject({ body: "234", length: 3, size: 10 })
    expect(yield* look()).toMatchObject({ body: "0123456789", length: 10 })
    expect(yield* reads).toBe(before)
    yield* open("a.txt")
    expect(yield* reads).toBe(before + 1)

    yield* seed(text("a.txt", "another 10", "text/plain"))
    expect((yield* look()).body).toBe("another 10")
    // The same weak ETag may stand for other bytes.
    const weak = (value: string) =>
      memory.seed(endpoint, bucket, [{ ...text("a.txt", value, "text/plain"), etag: 'W/"same"' }])
    yield* weak("9876543210")
    expect((yield* look()).body).toBe("9876543210")
    yield* weak("abcdefghij")
    expect((yield* look()).body).toBe("abcdefghij")
  })
)

within("a weak ETag stops no download, also from a server that never matches such a one", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.configure(endpoint, { strongMatch: true })
    const weak = (value: string, second: number) =>
      memory.seed(endpoint, bucket, [{ ...text("a", value), etag: 'W/"same"', modifiedEpoch: second * 1_000 }])
    yield* weak("0123456789", 1)
    expect((yield* open("a")).body).toBe("0123456789")
    expect((yield* open("a", ContentMode.ATTACHMENT, "bytes=2-4")).body).toBe("234")
    yield* memory.before("getObject", weak("9876543210", 2))
    expect(yield* Effect.flip(open("a"))).toMatchObject({ _tag: "ObjectChanged" })
  })
)

within("sends no body under a type or an encoding that it does not have", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const put = (contentType: string, contentEncoding?: string) => {
      const header = { contentType, metadata: {}, ...(contentEncoding === undefined ? {} : { contentEncoding }) }
      return memory.seed(endpoint, bucket, [{ ...text("a", "01234"), etag: 'W/"same"', modifiedEpoch: 1_000, header }])
    }
    for (const [type, encoding] of [["application/zip"], ["image/png"], ["text/plain", "gzip"]] as const) {
      for (const mode of [ContentMode.INLINE, ContentMode.ATTACHMENT]) {
        yield* put("text/plain")
        yield* memory.before("getObject", put(type, encoding))
        expect(yield* Effect.flip(open("a", mode)), `${type} ${mode}`).toMatchObject({ _tag: "ObjectChanged" })
      }
    }
  })
)

within("a range comes from the version whose size was announced", () =>
  Effect.gen(function* () {
    yield* seed(text("a", "0123456789"))
    expect(yield* open("a", ContentMode.ATTACHMENT, "bytes=2-4")).toMatchObject({
      body: "234",
      length: 3,
      size: 10,
      range: Option.some({ start: 2, end: 4 })
    })
    expect(yield* Effect.flip(open("a", ContentMode.ATTACHMENT, "bytes=10-"))).toMatchObject({
      reason: ProviderReason.INVALID_RANGE,
      status: 416
    })
    const memory = yield* S3Memory
    yield* memory.before("getObject", memory.seed(endpoint, bucket, [text("a", "abc")]))
    expect(yield* Effect.flip(open("a", ContentMode.ATTACHMENT, "bytes=2-4"))).toMatchObject({ _tag: "ObjectChanged" })
  })
)

within("a bounded answer is only ever about the object that was shown", () =>
  Effect.gen(function* () {
    const transfer = yield* TransferUsecase
    const memory = yield* S3Memory
    yield* seed(text("a.bin", "hello", "text/plain"))
    const version = yield* shownOf("a.bin")
    const look = { remote: remoteId, bucket, key: ObjectKey.make("a.bin"), mode: ContentMode.INLINE }
    const ask = (query: { readonly bound: PreviewBound; readonly version?: string }) =>
      Effect.flip(Effect.scoped(transfer.open({ ...look, ...query }, Option.none())))
    expect(yield* ask({ bound: PreviewBound.GALLERY })).toMatchObject({ _tag: "ObjectChanged" })
    for (const next of ["a long video", "hello"]) {
      yield* seed(text("a.bin", next, "video/mp4"))
      expect(yield* ask({ bound: PreviewBound.LOOK, version })).toMatchObject({ _tag: "ObjectChanged" })
    }
    expect((yield* memory.call).filter(({ operation }) => operation === "getObject")).toEqual([])
    // A download asks for whatever is there.
    yield* Effect.scoped(transfer.open({ ...look, bound: PreviewBound.NONE }, Option.none()))
  })
)

within("a bounded answer is as if the object ended there", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const size = 700_000
    yield* seed({ key: ObjectKey.make("long.txt"), size }, { key: ObjectKey.make("a.zip"), size: 5 })
    yield* seed({ key: ObjectKey.make("big.png"), size: PreviewLimit.AUTOMATIC_IMAGE_BYTE + 1 })
    const limit = PreviewLimit.AUTOMATIC_TEXT_BYTE
    const gallery = (key: string, range?: string) => open(key, ContentMode.INLINE, range, PreviewBound.GALLERY)
    for (const rangeIgnored of [false, true]) {
      yield* memory.configure(endpoint, { rangeIgnored })
      const cut = yield* gallery("long.txt")
      expect(cut).toMatchObject({ size: limit, length: limit, range: Option.none(), contentType: "text/plain" })
      expect(cut.body).toHaveLength(limit)
      expect(yield* gallery("long.txt", "bytes=0-9")).toMatchObject({
        size: limit,
        length: 10,
        range: Option.some({ start: 0, end: 9 })
      })
      // An open end is the bound and not the object's.
      expect(yield* gallery("long.txt", "bytes=0-")).toMatchObject({ length: limit })
      const whole = yield* open("long.txt")
      expect(whole).toMatchObject({ size, length: size })
      // Halves of the two must never be joined.
      expect(cut.etag).not.toBe(whole.etag)
      expect(yield* open("long.txt", ContentMode.INLINE, undefined, PreviewBound.LOOK)).toMatchObject({
        length: PreviewLimit.TEXT_BYTE
      })
    }
    yield* memory.configure(endpoint, { rangeIgnored: false })
    expect(yield* gallery("long.txt", "bytes=-1")).toMatchObject({
      range: Option.some({ start: limit - 1, end: limit - 1 })
    })
    expect(yield* Effect.flip(gallery("long.txt", `bytes=${limit}-`))).toMatchObject({ status: 416 })

    const read = Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "getObject").length)
    const before = yield* read
    for (const key of ["a.zip", "big.png"]) {
      expect(yield* Effect.flip(gallery(key))).toMatchObject({ reason: ProviderReason.TOO_LARGE })
    }
    expect(yield* read).toBe(before)
  })
)

check("a download that is not what was announced is refused", (store) =>
  Effect.gen(function* () {
    yield* seed(text("a", "0123456789"))
    const real = yield* ObjectRepository
    for (const [range, alter] of [
      [undefined, (found: ObjectBody) => ({ ...found, head: { ...found.head, size: 9 }, length: 9 })],
      ["bytes=2-4", (found: ObjectBody) => ({ ...found, head: { ...found.head, size: 11 } })],
      ["bytes=2-4", (found: ObjectBody) => ({ ...found, length: 2 })]
    ] as const) {
      const lying = Layer.succeed(ObjectRepository, {
        ...real,
        read: (connection, input) => Effect.map(real.read(connection, input), alter)
      })
      const error = yield* Effect.flip(open("a", ContentMode.ATTACHMENT, range)).pipe(
        Effect.provide(program(store).pipe(Layer.provide(lying)))
      )
      expect(error).toMatchObject({ _tag: "ProviderError", reason: ProviderReason.PROTOCOL })
    }
  })
)

it("reads a Range header as HTTP does", () => {
  const read = (header: string, size = 10) => {
    const range = ParseRange(Option.some(header), size)
    return range && Option.getOrNull(range)
  }
  expect(ParseRange(Option.none(), 10)).toEqual(Option.none())
  expect(read("bytes=0-")).toEqual({ start: 0, end: 9 })
  expect(read("bytes=5-99")).toEqual({ start: 5, end: 9 })
  expect(read("bytes=-3")).toEqual({ start: 7, end: 9 })
  expect(read("bytes=-99")).toEqual({ start: 0, end: 9 })
  for (const ignored of ["bytes=-", "bytes=4-2", "bytes=0-1,3-4", "items=0-1", "nonsense"])
    expect(read(ignored)).toBeNull()
  for (const outside of ["bytes=10-", "bytes=-0"]) expect(read(outside)).toBeUndefined()
  expect(read("bytes=0-", 0)).toBeUndefined()
})

/** The files that are counted while `effect` runs, a new program included. */
const files = <A, E, R>(effect: Effect.Effect<A, E, R | Program>, store: Map<JobId, Journal>) => {
  const heard: string[] = []
  return effect.pipe(
    Effect.provide(program(store)),
    Effect.provideService(CurrentTrafficMeter, {
      request: () => {},
      file: (direction, size) => void heard.push(`${direction} ${size}`)
    }),
    Effect.as(heard)
  )
}

check("counts an upload once, when its object is there", (store) =>
  Effect.gen(function* () {
    const sent = files(Effect.andThen(start(), sendAll), store)
    expect(yield* sent).toEqual([])
    expect(yield* files(Effect.all([start(), finish(), finish()]), store)).toEqual([`upload ${part + 10}`])
    expect(yield* files(finish(), store)).toEqual([])
  })
)

check("counts a whole download once it has ended, and nothing that is only looked at or a piece", (store) =>
  Effect.gen(function* () {
    yield* seed(text("a.txt", "0123456789"), text("empty", ""), text("a.md", "# hi", "text/markdown"))
    const { ATTACHMENT, INLINE } = ContentMode
    expect(yield* files(open("a.txt"), store)).toEqual(["download 10"])
    expect(yield* files(open("empty"), store)).toEqual(["download 0"])
    expect(yield* files(open("a.txt", ATTACHMENT, "bytes=0-9"), store)).toEqual(["download 10"])
    expect(yield* files(open("a.txt", ATTACHMENT, "bytes=5-"), store)).toEqual([])
    expect(yield* files(open("a.md", INLINE), store)).toEqual([])
    expect(yield* files(open("a.txt", INLINE, undefined, PreviewBound.LOOK), store)).toEqual([])
    // The browser went away before it had all.
    const cut = Effect.gen(function* () {
      const transfer = yield* TransferUsecase
      const query = { remote: remoteId, bucket, key: ObjectKey.make("a.txt"), mode: ATTACHMENT }
      const version = yield* shownOf("a.txt")
      const { body } = yield* transfer.open({ ...query, bound: PreviewBound.NONE, version }, Option.none())
      yield* Stream.runDrain(Stream.take(body, 1))
    })
    expect(yield* files(Effect.scoped(cut), store)).toEqual([])
  })
)

within("a transient refusal of a part or finish is retried once", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* start({ size: part + 10 })
    yield* fail("uploadPart", { reason: ProviderReason.THROTTLED })
    yield* send(1, part)
    expect((yield* memory.call).filter(({ operation }) => operation === "uploadPart")).toHaveLength(2)
    yield* send(2, 10)
    yield* fail("completeUpload", { reason: ProviderReason.THROTTLED, count: 1 })
    expect(yield* patient(finish())).toMatchObject({ name: "a.bin" })
    expect((yield* memory.call).filter(({ operation }) => operation === "completeUpload")).toHaveLength(2)
    expect((yield* objectOf("to/a.bin")).size).toBe(part + 10)
  })
)

within("a lost answer to a part is not sent again by the transport", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* start({ size: part + 10 })
    yield* fail("uploadPart", { reason: ProviderReason.TIMEOUT, applied: true })
    expect(yield* Effect.flip(send(1, part))).toMatchObject({ _tag: "ProviderError", reason: ProviderReason.TIMEOUT })
    expect((yield* memory.call).filter(({ operation }) => operation === "uploadPart")).toHaveLength(1)
  })
)
