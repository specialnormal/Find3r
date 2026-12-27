import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Redacted, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { JobReason, ProviderReason } from "@/shared/config/error.config"
import { ItemOutcome, JobAction, JobLimit, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictChoice, ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest, type Job } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory, type S3Operation, type S3Seed } from "../adapter/s3.memory.adapter"
import { JournalEntry, ToLine, type Journal } from "../entity/job.entity"
import { CurrentCounter, CurrentTimer } from "../entity/report.entity"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { JobMemoryFrom, type JobMemory } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { PathAbsentLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { JobUsecase, JobUsecaseLayer } from "./job.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "./listing.usecase"

const endpoint = "https://one.test"
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const later = JobId.make("22222222-2222-4222-8222-222222222222")
const elsewhere = JobId.make("33333333-3333-4333-8333-333333333333")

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
  CacheMemoryRepositoryLayer,
  RemoteMemoryFrom({ remote: [{ setting, credential }] }),
  ObjectMemoryLayer,
  PathAbsentLayer,
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)
/** One run of the program over journals that outlive it. */
const program = (store: Map<JobId, Journal>) =>
  Layer.fresh(JobUsecaseLayer.pipe(Layer.provideMerge(ListingUsecaseLayer), Layer.provideMerge(JobMemoryFrom(store))))

const check = (
  name: string,
  body: (store: Map<JobId, Journal>) => Effect.Effect<void, unknown, Layer.Success<typeof world>>
) => it.effect(name, () => Effect.suspend(() => body(new Map())).pipe(Effect.provide(world)))
const within = (
  name: string,
  body: (
    store: Map<JobId, Journal>
  ) => Effect.Effect<void, unknown, JobUsecase | ListingUsecase | JobMemory | Layer.Success<typeof world>>
) => check(name, (store) => body(store).pipe(Effect.provide(program(store))))

const seed = (...object: ReadonlyArray<string | S3Seed>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      object.map((item) => (typeof item === "string" ? { key: ObjectKey.make(item), byte: new Uint8Array(3) } : item))
    )
  )
const keys = Effect.flatMap(S3Memory, (memory) => memory.key(endpoint, bucket))
const calls = (operation: S3Operation) =>
  Effect.flatMap(S3Memory, (memory) =>
    Effect.map(memory.call, (call) => call.filter((one) => one.operation === operation).map(({ target }) => target))
  )
/** Holds the next request of this kind until the test lets it go. */
const hold = Effect.fnUntraced(function* (operation: S3Operation) {
  const memory = yield* S3Memory
  const [reached, open] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  yield* memory.before(operation, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)))
  return { reached: Deferred.await(reached), release: Effect.asVoid(Deferred.succeed(open, undefined)) }
})

const copy = (key: string, prefix: string) =>
  JobRequest.cases.Copy.make({
    source: { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make(key)] } },
    target: { remoteId, bucket, prefix: FolderPrefix.make(prefix) }
  })
const plan = Effect.fnUntraced(function* (request: JobRequest, id = jobId) {
  const job = yield* JobUsecase
  const ready = (yield* Stream.runCollect(job.plan({ jobId: id, request }))).at(-1)
  return ready?._tag === "Ready" ? ready.plan : yield* Effect.die("The plan never became ready.")
})
const start = Effect.fnUntraced(function* (request: JobRequest, id = jobId) {
  const job = yield* JobUsecase
  const { count } = yield* plan(request, id)
  return yield* job.start({ jobId: id, count, conflict: ConflictPolicy.ASK })
})
const viewOf = (id: JobId) =>
  Effect.flatMap(JobUsecase, (job) => Effect.map(job.list(), (list) => list.find((one) => one.jobId === id)))
const until = Effect.fnUntraced(function* (id: JobId, ...state: ReadonlyArray<JobState>) {
  for (let turn = 0; turn < 5_000; turn++) {
    const found = yield* viewOf(id)
    if (found && state.includes(found.state)) return found
    yield* Effect.yieldNow
    yield* TestClock.adjust(200)
  }
  return yield* Effect.die(`The job never became ${state.join(" or ")}.`)
})
const wrong = { _tag: "JobRejected", reason: JobReason.WRONG_STATE }

within("a job needs the count that the user confirmed, and a plan that is not too old", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    const { count } = yield* plan(copy("a", "to/"))
    const conflict = ConflictPolicy.ASK
    expect(yield* job.list()).toEqual([])
    expect(yield* Effect.flip(job.start({ jobId, count: count + 1, conflict }))).toMatchObject({
      reason: JobReason.COUNT_MISMATCH
    })
    yield* TestClock.adjust(JobLimit.PLAN_MILLIS)
    expect(yield* Effect.flip(job.start({ jobId, count, conflict }))).toMatchObject({ reason: JobReason.PLAN_EXPIRED })
    expect(yield* Effect.flip(job.start({ jobId, count, conflict }))).toMatchObject({ _tag: "JobNotFound" })
    expect(yield* calls("copyObject")).toEqual([])
  })
)

within("starting twice runs once, at the same moment and afterwards", (store) =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    const { count } = yield* plan(copy("a", "to/"))
    const again = job.start({ jobId, count, conflict: ConflictPolicy.REPLACE })
    yield* Effect.all([again, again, again], { concurrency: "unbounded" })
    yield* until(jobId, JobState.SUCCEEDED)
    expect(yield* again).toMatchObject({ state: JobState.SUCCEEDED })
    yield* TestClock.adjust(60_000)
    expect(yield* calls("copyObject")).toEqual(["to/a"])
    expect(store.get(jobId)?.entry.filter(({ _tag }) => _tag === "Started")).toHaveLength(1)
  })
)

check("counts each job once, when it ends", (store) => {
  const heard: unknown[] = []
  return Effect.gen(function* () {
    yield* seed("a")
    const { reached, release } = yield* hold("copyObject")
    yield* start(copy("a", "to/"))
    yield* reached
    expect(heard).toEqual([])
    yield* release
    yield* until(jobId, JobState.SUCCEEDED)
    expect(heard).toEqual([["job.end", { kind: "copy", state: "succeeded" }]])
  }).pipe(
    Effect.provide(program(store)),
    Effect.provideService(CurrentCounter, (...one) => void heard.push(one))
  )
})

it.effect("takes the time of a job that ran in one go, and of no other", () => {
  // The clock goes on a little while the test looks for the end.
  const heard: unknown[] = []
  const store = new Map<JobId, Journal>()
  const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, CurrentTimer, (name, attribute, millis) => {
      heard.push([name, attribute, Math.floor(millis / 2_000) * 2_000])
    })
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* seed("a", "b", "c", "d", "to/c")
      const job = yield* JobUsecase
      const first = yield* hold("copyObject")
      yield* start(copy("a", "to/"))
      yield* first.reached
      yield* TestClock.adjust("90 seconds")
      yield* first.release
      yield* until(jobId, JobState.SUCCEEDED)
      expect(heard.splice(0)).toEqual([["job.time", { kind: "copy", state: "succeeded" }, 90_000]])

      // One that was canceled while it ran took this long to be given up.
      const second = yield* hold("copyObject")
      yield* start(copy("b", "to/"), later)
      yield* second.reached
      yield* TestClock.adjust("2 seconds")
      // A cancel waits for the request that is out.
      const canceling = yield* Effect.forkChild(job.cancel({ jobId: later }))
      yield* Effect.yieldNow
      yield* second.release
      yield* Fiber.join(canceling)
      yield* until(later, JobState.CANCELED)
      expect(heard.splice(0)).toEqual([["job.time", { kind: "copy", state: "canceled" }, 2_000]])

      // Whoever thinks about an answer is not a slow copy.
      yield* start(copy("c", "to/"), elsewhere)
      const { conflict } = yield* until(elsewhere, JobState.WAITING)
      yield* TestClock.adjust("1 hour")
      const { questionId } = conflict ?? expect.fail("It asks nothing.")
      yield* job.resolve({
        jobId: elsewhere,
        resolution: { questionId, choice: ConflictChoice.SKIP, everyItem: false }
      })
      yield* until(elsewhere, JobState.SUCCEEDED)
      expect(heard).toEqual([])
    }).pipe(Effect.provide(program(store)), timed)
  }).pipe(Effect.provide(world))
})

within("a job outlives the client that started it", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const { reached, release } = yield* hold("copyObject")
    const client = yield* Effect.forkChild(Effect.andThen(start(copy("a", "to/")), Effect.never))
    yield* reached
    yield* Fiber.interrupt(client)
    yield* release
    expect(yield* until(jobId, JobState.SUCCEEDED)).toMatchObject({ doneCount: 1 })
    expect(yield* keys).toEqual(["a", "to/a"])
  })
)

within("jobs on overlapping folders wait for each other, others do not", () =>
  Effect.gen(function* () {
    yield* seed("a/1", "c/1")
    const { reached, release } = yield* hold("copyObject")
    yield* start(copy("a/", "b/"))
    yield* reached
    yield* seed("b/a/0")
    yield* start(copy("b/a/", "d/"), later)
    yield* start(copy("c/", "e/"), elsewhere)
    yield* until(elsewhere, JobState.SUCCEEDED)
    expect(yield* viewOf(later)).toMatchObject({ state: JobState.QUEUED, action: [JobAction.CANCEL] })
    yield* release
    yield* until(later, JobState.SUCCEEDED)
    expect(yield* calls("copyObject")).toEqual(["b/a/1", "e/c/1", "d/a/0"])
    expect((yield* Effect.flatMap(JobUsecase, (job) => job.list())).map((job) => job.jobId)).toHaveLength(3)
  })
)

within("a canceled job in the queue gives its place away", () =>
  Effect.gen(function* () {
    yield* seed("a/1")
    const job = yield* JobUsecase
    const { reached, release } = yield* hold("copyObject")
    yield* start(copy("a/", "b/"))
    yield* reached
    yield* start(copy("a/", "c/"), later)
    yield* start(copy("a/", "d/"), elsewhere)
    expect(yield* job.cancel({ jobId: later })).toMatchObject({ state: JobState.CANCELED })
    yield* release
    yield* until(elsewhere, JobState.SUCCEEDED)
    expect(yield* keys).toEqual(["a/1", "b/a/1", "d/a/1"])
  })
)

within("watching starts with the state now and ends when the job settles", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    expect(yield* Effect.flip(Stream.runCollect(job.watch({ jobId })))).toMatchObject({ _tag: "JobNotFound" })
    const { release } = yield* hold("copyObject")
    yield* start(copy("a", "to/"))
    const seen: Job[] = []
    const watcher = yield* Effect.forkChild(
      Stream.runForEach(job.watch({ jobId }), (value) => Effect.sync(() => void seen.push(value)))
    )
    while (seen.length === 0) yield* Effect.yieldNow
    expect(seen[0]?.state).toBe(JobState.RUNNING)
    yield* release
    yield* until(jobId, JobState.SUCCEEDED)
    yield* TestClock.adjust(1_000)
    yield* Fiber.join(watcher)
    expect(seen.at(-1)).toMatchObject({ state: JobState.SUCCEEDED, action: [JobAction.DISMISS] })
    const [list] = yield* Stream.runCollect(Stream.take(job.feed(), 1))
    expect(list).toMatchObject([{ jobId, state: JobState.SUCCEEDED }])
  })
)

within("a watcher of a dismissed job is let go", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    yield* plan(copy("a", "to/"))
    const watcher = yield* Effect.forkChild(Stream.runCollect(job.watch({ jobId })))
    yield* Effect.yieldNow
    yield* job.dismiss({ jobId })
    yield* TestClock.adjust(1_000)
    expect(yield* Fiber.join(watcher)).toMatchObject([{ state: JobState.PLANNED }])
  })
)

const large = { key: ObjectKey.make("a"), size: TransferLimit.COPY_SINGLE + 1 }
const open = Effect.flatMap(S3Memory, (memory) => memory.openUpload(endpoint))

within("canceling waits a moment for the part in flight, removes the parts and can be repeated", () =>
  Effect.gen(function* () {
    yield* seed(large)
    const job = yield* JobUsecase
    const { reached, release } = yield* hold("copyPart")
    yield* start(copy("a", "to/"))
    yield* reached
    expect(yield* open).toHaveLength(1)
    const canceling = yield* Effect.forkChild(job.cancel({ jobId }))
    yield* TestClock.adjust(1_000)
    expect(yield* viewOf(jobId)).toMatchObject({ state: JobState.RUNNING })
    yield* release
    expect(yield* Fiber.join(canceling)).toMatchObject({
      state: JobState.CANCELED,
      detail: null,
      action: [JobAction.RESUME, JobAction.DISMISS]
    })
    expect(yield* open).toEqual([])
    expect(yield* calls("copyPart")).toHaveLength(1)
    expect(yield* job.cancel({ jobId })).toMatchObject({ state: JobState.CANCELED })
    yield* job.resume({ jobId })
    yield* until(jobId, JobState.SUCCEEDED)
    expect(yield* keys).toEqual(["a", "to/a"])
    expect(yield* Effect.flip(job.cancel({ jobId }))).toMatchObject(wrong)
    expect(yield* Effect.flip(job.resume({ jobId }))).toMatchObject(wrong)
  })
)

const move = (key: string, prefix: string) => {
  const { source, target } = copy(key, prefix)
  return JobRequest.cases.Move.make({ source, target })
}
/** Lets everything go on that waits for nothing but its turn. */
const breathe = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(10))
})
/** Cancels while a provider says nothing, and lets a few seconds pass. */
const cancelSilent = Effect.gen(function* () {
  const job = yield* JobUsecase
  const canceling = yield* Effect.forkChild(job.cancel({ jobId }), { startImmediately: true })
  yield* TestClock.adjust(5_000)
  yield* breathe
  expect(canceling.pollUnsafe()).toBeDefined()
  return yield* Fiber.join(canceling)
})

within("a cancel does not wait for a provider that never answers a copy, and keeps the source", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const { release } = yield* hold("copyObject").pipe(
      Effect.tap(({ reached }) => Effect.andThen(start(move("a", "to/")), reached))
    )
    const canceled = yield* cancelSilent
    expect(canceled).toMatchObject({ state: JobState.CANCELED, phase: JobPhase.TRANSFER })
    expect(canceled.detail).toContain("did not answer")
    expect(yield* keys).toEqual(["a"])

    // Nobody here writes to the same place while the copy may still land there. A look proves nothing.
    yield* seed("b/a")
    expect(yield* Effect.flip(plan(copy("b/a", "to/"), later))).toMatchObject({ reason: JobReason.RESERVED })
    expect(yield* calls("copyObject")).toEqual(["to/a"])
    // The answer frees it, and what came is a conflict like any other.
    yield* release
    yield* breathe
    yield* start(copy("b/a", "to/"), later)
    expect(yield* until(later, JobState.WAITING)).toMatchObject({ conflict: { name: "to/a" } })
    expect(yield* keys).toEqual(["a", "b/a", "to/a"])
    expect(yield* calls("copyObject")).toEqual(["to/a"])
  })
)

within("a canceled move that is resumed asks about a copy whose answer came late, and copies nothing twice", (store) =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    const { reached, release } = yield* hold("copyObject")
    yield* start(move("a", "to/"))
    yield* reached
    yield* cancelSilent
    yield* job.resume({ jobId })
    yield* breathe
    expect(yield* keys).toEqual(["a"])
    yield* TestClock.adjust(60_000)
    yield* release
    // The answer freed the name for everyone, so the equal file may be anyone's, and the source stays.
    expect(yield* until(jobId, JobState.WAITING)).toMatchObject({ conflict: { name: "to/a" } })
    expect(yield* keys).toEqual(["a", "to/a"])
    expect(yield* calls("copyObject")).toEqual(["to/a"])
    expect(store.get(jobId)?.entry.some(({ _tag }) => _tag === "Done")).toBe(false)
  })
)

within("parts of a canceled copy that arrive late are removed as well", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(large)
    const { reached, release } = yield* hold("copyPart")
    yield* start(move("a", "to/"))
    yield* reached
    expect(yield* cancelSilent).toMatchObject({ state: JobState.CANCELED })
    expect(yield* keys).toEqual(["a"])
    const before = (yield* calls("abortUpload")).length
    yield* release
    yield* breathe
    expect((yield* calls("abortUpload")).length).toBe(before + 1)
    expect(yield* memory.openUpload(endpoint)).toEqual([])
  })
)

for (const operation of ["createUpload", "abortUpload"] as const) {
  within(`a cancel does not wait for an unanswered ${operation}, and no parts stay behind`, () =>
    Effect.gen(function* () {
      yield* seed(large)
      const silent = yield* hold(operation)
      const part = operation === "abortUpload" ? yield* hold("copyPart") : undefined
      yield* start(copy("a", "to/"))
      yield* (part ?? silent).reached
      expect(yield* cancelSilent).toMatchObject({ state: JobState.CANCELED })
      yield* silent.release
      if (part) yield* part.release
      yield* breathe
      expect(yield* open).toEqual([])
      expect(yield* keys).toEqual(["a"])
    })
  )
}

check("quitting does not wait for a provider that never answers", (store) =>
  Effect.gen(function* () {
    yield* seed("a")
    const { reached, release } = yield* hold("copyObject")
    const quitting = yield* Effect.forkChild(
      Effect.andThen(start(move("a", "to/")), reached).pipe(Effect.provide(program(store)))
    )
    yield* reached
    yield* TestClock.adjust(5_000)
    yield* breathe
    yield* breathe
    expect(quitting.pollUnsafe()).toBeDefined()
    // What was sent is on disk, and nothing is written behind the back of the next run.
    const line = store.get(jobId)?.entry.map(({ _tag }) => _tag)
    expect(line).toContain("Intent")
    yield* release
    yield* breathe
    expect(store.get(jobId)?.entry.map(({ _tag }) => _tag)).toEqual(line)
  })
)

within("a copy that lands after a cancel shows up in an open listing", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const listing = yield* ListingUsecase
    const { listingId } = yield* listing.open({
      target: ListingTarget.cases.Folder.make({ location: copy("a", "to/").target }),
      arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
    })
    let row = 0
    const watching = yield* Effect.forkChild(
      Stream.runForEach(listing.watch({ listingId }), ({ rowCount }) => Effect.sync(() => void (row = rowCount)))
    )
    yield* breathe
    const { reached, release } = yield* hold("copyObject")
    yield* start(move("a", "to/"))
    yield* reached
    yield* cancelSilent
    expect(row).toBe(0)
    yield* release
    yield* TestClock.adjust(60_000)
    yield* breathe
    yield* Fiber.interrupt(watching)
    expect(row).toBe(1)
  })
)

within("a folder's marker stays when the one at the destination lacks its metadata", () =>
  Effect.gen(function* () {
    const marker = (key: string, metadata: Record<string, string>) => ({
      key: ObjectKey.make(key),
      size: 0,
      header: { metadata }
    })
    yield* seed(marker("a/", { note: "ไทย" }), marker("to/a/", {}))
    yield* start(move("a/", "to/"))
    expect(yield* until(jobId, JobState.SUCCEEDED, JobState.FAILED)).toMatchObject({ keptCount: 1 })
    expect(yield* keys).toEqual(["a/", "to/a/"])
  })
)

within("a cancel whose client leaves still ends the job", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const job = yield* JobUsecase
    const { reached, release } = yield* hold("copyObject")
    yield* start(copy("a", "to/"))
    yield* reached
    const client = yield* Effect.forkChild(job.cancel({ jobId }), { startImmediately: true })
    const leaving = yield* Effect.forkChild(Fiber.interrupt(client), { startImmediately: true })
    yield* release
    yield* Fiber.join(leaving)
    expect(yield* viewOf(jobId)).toMatchObject({ state: JobState.CANCELED })
  })
)

within("dismissing removes the parts first, and insisting forgets them", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(large)
    const job = yield* JobUsecase
    yield* memory.fail({ after: 1, operation: ["copyPart", "abortUpload"] })
    yield* start(copy("a", "to/"))
    expect(yield* until(jobId, JobState.FAILED)).toMatchObject({ failedCount: 1 })
    const dismiss = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.flip(job.dismiss({ jobId })))
      for (let turn = 0; turn < 20; turn++) yield* Effect.andThen(Effect.yieldNow, TestClock.adjust(1_000))
      return yield* Fiber.join(fiber)
    })
    expect(yield* dismiss).toMatchObject(wrong)
    expect(store.size).toBe(1)
    yield* memory.heal
    yield* job.dismiss({ jobId })
    expect(yield* open).toEqual([])
    expect(store.size).toBe(0)
    yield* job.dismiss({ jobId })
    expect(yield* job.list()).toEqual([])
  })
)

within("a running job cannot be dismissed, and an answer must fit the question", () =>
  Effect.gen(function* () {
    yield* seed("a", "to/a")
    const job = yield* JobUsecase
    yield* start(copy("a", "to/"))
    const { conflict } = yield* until(jobId, JobState.WAITING)
    expect(yield* Effect.flip(job.dismiss({ jobId }))).toMatchObject(wrong)
    if (!conflict) return yield* Effect.die("There is no question.")
    const resolution = { questionId: conflict.questionId, choice: ConflictChoice.SKIP, everyItem: false }
    const another = { ...resolution, questionId: QuestionId.make("00000005-0000-4000-8000-000000000001") }
    expect(yield* Effect.flip(job.resolve({ jobId, resolution: another }))).toMatchObject(wrong)
    expect(yield* job.resume({ jobId })).toMatchObject({ state: JobState.WAITING })
    yield* job.resolve({ jobId, resolution })
    yield* until(jobId, JobState.SUCCEEDED)
    expect(yield* job.report({ jobId, offset: 0 })).toMatchObject({ total: 1, item: [{ name: "a" }] })
    expect(yield* job.report({ jobId, offset: 1 })).toEqual({ total: 1, item: [] })
    expect(yield* Effect.flip(job.resolve({ jobId, resolution }))).toMatchObject(wrong)
  })
)

check("a restart interrupts a running job, and only the user continues it", (store) =>
  Effect.gen(function* () {
    yield* seed(large)
    const { reached, release } = yield* hold("copyPart")
    const first = yield* Effect.forkChild(
      Effect.andThen(start(copy("a", "to/")), Effect.never).pipe(Effect.provide(program(store)))
    )
    yield* reached
    const stopping = yield* Effect.forkChild(Fiber.interrupt(first))
    // The shutdown reaches the worker while its request is still out.
    yield* TestClock.adjust(1_000)
    yield* release
    yield* Fiber.join(stopping)
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      const before = yield* calls("copyPart")
      yield* TestClock.adjust(3_600_000)
      expect(yield* job.list()).toMatchObject([
        { state: JobState.INTERRUPTED, action: [JobAction.RESUME, JobAction.DISMISS] }
      ])
      expect(yield* calls("copyPart")).toEqual(before)
      yield* job.resume({ jobId })
      yield* until(jobId, JobState.SUCCEEDED)
      expect(yield* keys).toEqual(["a", "to/a"])
      expect(yield* open).toEqual([])
    }).pipe(Effect.provide(program(store)))
  })
)

check("a damaged record can only be dismissed, and an unfinished plan is dropped", (store) =>
  Effect.gen(function* () {
    yield* seed("a")
    yield* plan(copy("a", "to/")).pipe(Effect.provide(program(store)))
    const entry = store.get(jobId)?.entry ?? []
    store.set(later, { entry: entry.slice(0, -1), torn: true, damaged: false })
    store.set(elsewhere, { entry: [], torn: false, damaged: true })
    store.set(jobId, {
      entry: ToLine([...entry, JournalEntry.cases.Started.make({ conflict: ConflictPolicy.ASK, epoch: 1 })]),
      torn: false,
      damaged: true
    })
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      const list = yield* job.list()
      expect(list.map(({ action, state }) => ({ action, state }))).toEqual([
        { action: [JobAction.DISMISS], state: JobState.INTERRUPTED },
        { action: [JobAction.DISMISS], state: JobState.INTERRUPTED }
      ])
      expect(store.has(later)).toBe(false)
      const damaged = { reason: JobReason.JOURNAL_DAMAGED }
      expect(yield* Effect.flip(job.resume({ jobId }))).toMatchObject(damaged)
      expect(yield* Effect.flip(job.start({ jobId, count: 1, conflict: ConflictPolicy.ASK }))).toMatchObject(damaged)
      yield* job.dismiss({ jobId })
      yield* job.dismiss({ jobId: elsewhere })
      expect(yield* job.list()).toEqual([])
    }).pipe(Effect.provide(program(store)))
  })
)

/** Edits the remote in place, as `RemoteSave` does once no running job needs its address. */
const point = (to: string) =>
  Effect.flatMap(RemoteRepository, (remote) => remote.save({ ...setting, endpoint: to }, credential))
const moveOf = (key: string, prefix: string) =>
  JobRequest.cases.Move.make({
    source: { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make(key)] } },
    target: { remoteId, bucket, prefix: FolderPrefix.make(prefix) }
  })

within("a job never continues on another server than the one it was planned for", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const changed = { _tag: "JobRejected", reason: JobReason.REMOTE_CHANGED }
    const away = "https://two.test"
    yield* seed("a")
    // The other server has the same names with the same bytes, as a backup would.
    yield* memory.seed(away, bucket, [
      { key: ObjectKey.make("a"), byte: new Uint8Array(3) },
      { key: ObjectKey.make("to/a"), byte: new Uint8Array(3) }
    ])
    const job = yield* JobUsecase
    yield* memory.fail({ after: 0, operation: ["deleteObject"], reason: ProviderReason.ACCESS_DENIED })
    yield* start(moveOf("a", "to/"))
    expect(yield* until(jobId, JobState.FAILED)).toMatchObject({ keptCount: 1 })
    yield* memory.heal
    yield* point(away)
    expect(yield* Effect.flip(job.resume({ jobId }))).toMatchObject(changed)
    yield* TestClock.adjust(60_000)
    expect(yield* memory.key(away, bucket)).toEqual(["a", "to/a"])
    // The address is part of the record, so a restart does not forget it.
    yield* Effect.gen(function* () {
      const again = yield* JobUsecase
      expect(yield* Effect.flip(again.resume({ jobId }))).toMatchObject(changed)
    }).pipe(Effect.provide(program(store)))

    const { count } = yield* plan(copy("a", "new/"), later)
    yield* point(endpoint)
    const late = job.start({ jobId: later, count, conflict: ConflictPolicy.ASK })
    expect(yield* Effect.flip(late)).toMatchObject(changed)
    yield* job.resume({ jobId })
    expect(yield* until(jobId, JobState.SUCCEEDED)).toMatchObject({ doneCount: 1 })
    expect(yield* keys).toEqual(["to/a"])
  })
)

/** Hands out one server first and another one for every look after it, and counts the looks. */
const switching = (first: string, then: string) => {
  const seen = { look: 0 }
  const layer = Layer.effect(
    RemoteRepository,
    Effect.map(RemoteRepository, (remote) =>
      RemoteRepository.of({
        ...remote,
        connect: (id) =>
          Effect.map(remote.connect(id), (connection) => ({
            ...connection,
            endpoint: seen.look++ === 0 ? first : then
          }))
      })
    )
  )
  return { seen, layer }
}

it.effect("a plan reads one server only and is bound to that one, and a run looks its remote up once", () =>
  Effect.gen(function* () {
    const away = "https://two.test"
    const remove = JobRequest.cases.Delete.make({ source: copy("a/", "").source })
    const rename = JobRequest.cases.Rename.make({
      source: { remoteId, bucket, key: ObjectKey.make("a/") },
      name: EntryName.make("b")
    })
    for (const request of [remove, copy("a/", "to/"), moveOf("a/", "to/"), rename]) {
      const store = new Map<JobId, Journal>()
      const { layer, seen } = switching(endpoint, away)
      yield* Effect.gen(function* () {
        const memory = yield* S3Memory
        yield* seed("a/1")
        yield* memory.seed(away, bucket, [
          { key: ObjectKey.make("a/1"), byte: new Uint8Array(3) },
          { key: ObjectKey.make("a/2"), byte: new Uint8Array(3) }
        ])
        // The remote leads elsewhere from the second look on. The plan must not take one address and read another.
        expect((yield* plan(request)).count, request._tag).toBe(1)
        expect(seen.look, request._tag).toBe(1)
        const [header] = store.get(jobId)?.entry ?? []
        expect(header, request._tag).toMatchObject({ address: [{ endpoint }] })
        expect((yield* memory.call).every(({ endpoint: server }) => server === endpoint)).toBe(true)

        // Pointed back before the confirmation, and away again right after the job has its connection.
        seen.look = 0
        const job = yield* JobUsecase
        const change = request._tag === "Delete" ? "deleteObject" : "copyObject"
        yield* memory.fail({ after: 0, operation: [change], reason: ProviderReason.ACCESS_DENIED })
        yield* job.start({ jobId, count: 1, conflict: ConflictPolicy.ASK })
        yield* until(jobId, JobState.FAILED)
        expect(seen.look, request._tag).toBe(1)
        yield* memory.heal
        seen.look = 0
        yield* job.resume({ jobId })
        yield* until(jobId, JobState.SUCCEEDED)
        expect(seen.look, request._tag).toBe(1)
        expect(yield* memory.key(away, bucket)).toEqual(["a/1", "a/2"])
      }).pipe(Effect.provide(Layer.fresh(program(store).pipe(Layer.provideMerge(layer), Layer.provideMerge(world)))))
    }
  })
)

within("a delete whose result line was lost never touches what was put back since", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed("a/1", "a/2")
    yield* memory.fail({ after: 1, operation: ["deleteObject"], reason: ProviderReason.ACCESS_DENIED })
    yield* start(JobRequest.cases.Delete.make({ source: copy("a/", "").source }))
    yield* until(jobId, JobState.FAILED)
    yield* memory.heal
    const left = yield* keys
    expect(left).toHaveLength(1)
    const lost = left.some((key) => key === "a/1") ? "a/2" : "a/1"
    // Someone puts the deleted file back, byte for byte.
    yield* TestClock.adjust(60_000)
    yield* seed(lost)
    const journal = store.get(jobId)
    if (!journal) return yield* Effect.die("There is no journal.")
    const entry = journal.entry.filter((line) => line._tag !== "Done" || line.outcome !== ItemOutcome.DONE)
    expect(entry).toHaveLength(journal.entry.length - 1)
    store.set(jobId, { ...journal, entry })
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      expect(yield* Effect.flip(job.resume({ jobId }))).toMatchObject({ reason: JobReason.JOURNAL_DAMAGED })
    }).pipe(Effect.provide(program(store)))
    // Even with a record that looks whole, the file is not the one that was confirmed.
    store.set(jobId, { ...journal, entry: ToLine(entry) })
    yield* Effect.gen(function* () {
      const job = yield* JobUsecase
      yield* job.resume({ jobId })
      expect(yield* until(jobId, JobState.FAILED)).toMatchObject({ doneCount: 1, failedCount: 1 })
    }).pipe(Effect.provide(program(store)))
    expect(yield* keys).toEqual([lost])
  })
)

within("parts on the old server are not looked for on the new one", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(large)
    const job = yield* JobUsecase
    yield* memory.fail({ after: 1, operation: ["copyPart"], reason: ProviderReason.ACCESS_DENIED })
    yield* start(copy("a", "to/"))
    yield* until(jobId, JobState.FAILED)
    yield* point("https://two.test")
    const before = (yield* memory.call).length
    expect(yield* Effect.flip(job.dismiss({ jobId }))).toMatchObject(wrong)
    expect((yield* memory.call).length).toBe(before)
    yield* job.dismiss({ jobId })
    expect(store.size).toBe(0)
  })
)

within("a copy that lands while a cancel still waits shows up in an open listing", () =>
  Effect.gen(function* () {
    yield* seed("a")
    const listing = yield* ListingUsecase
    const { listingId } = yield* listing.open({
      target: ListingTarget.cases.Folder.make({ location: copy("a", "to/").target }),
      arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
    })
    let row = 0
    const watching = yield* Effect.forkChild(
      Stream.runForEach(listing.watch({ listingId }), ({ rowCount }) => Effect.sync(() => void (row = rowCount)))
    )
    yield* breathe
    const { reached, release } = yield* hold("copyObject")
    yield* start(move("a", "to/"))
    yield* reached
    const canceling = yield* Effect.forkChild((yield* JobUsecase).cancel({ jobId }), { startImmediately: true })
    yield* TestClock.adjust(100)
    expect(row).toBe(0)
    yield* release
    yield* Fiber.join(canceling)
    yield* TestClock.adjust(60_000)
    yield* breathe
    yield* Fiber.interrupt(watching)
    expect(row).toBe(1)
  })
)
