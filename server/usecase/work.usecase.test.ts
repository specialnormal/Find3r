import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Queue, Redacted, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { ProviderReason } from "@/shared/config/error.config"
import { ItemOutcome, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictChoice, ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest, PathRequest, type Job, type JobPlan } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget, type Listing } from "@/shared/dto/listing.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DiskMemory, DiskMemoryLayer } from "../adapter/disk.memory.adapter"
import { ConditionMode, S3Memory, type S3Fault, type S3Operation, type S3Seed } from "../adapter/s3.memory.adapter"
import type { Journal } from "../entity/job.entity"
import { CurrentTrafficMeter } from "../entity/report.entity"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { CacheRepository } from "../repository/cache.repository"
import { JobMemory, JobMemoryFrom } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository } from "../repository/object.repository"
import { PathLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { JobUsecase, JobUsecaseLayer } from "./job.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "./listing.usecase"

const one = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const two = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22")
const endpoint = { [one]: "https://one.test", [two]: "https://two.test" }
const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")

const remote = [one, two].map((id) => ({
  setting: {
    id,
    name: id,
    provider: Provider.MINIO,
    endpoint: endpoint[id] ?? "",
    region: "us-east-1",
    addressing: Addressing.PATH,
    bucket: []
  },
  credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
}))
const world = Layer.mergeAll(
  CacheMemoryRepositoryLayer,
  RemoteMemoryFrom({ remote }),
  ObjectMemoryLayer,
  PathLayer.pipe(Layer.provideMerge(DiskMemoryLayer)),
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)

/** One run of the program over journals that outlive it. */
const program = (store: Map<JobId, Journal>) =>
  JobUsecaseLayer.pipe(Layer.provideMerge(ListingUsecaseLayer), Layer.provideMerge(JobMemoryFrom(store)))

/** The program and its world, new each time. */
const whole = (store: Map<JobId, Journal> = new Map()) => Layer.fresh(program(store).pipe(Layer.provideMerge(world)))

const text = (value: string) => new TextEncoder().encode(value)
const seed = (remoteId: RemoteId, object: Readonly<Record<string, string>>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint[remoteId] ?? "",
      bucket,
      Object.entries(object).map(([key, value]): S3Seed => ({ key: ObjectKey.make(key), byte: text(value) }))
    )
  )
/** Every object of a remote as text. */
const content = Effect.fnUntraced(function* (remoteId: RemoteId) {
  const memory = yield* S3Memory
  const place = endpoint[remoteId] ?? ""
  const result: Record<string, string> = {}
  for (const key of yield* memory.key(place, bucket)) {
    const found = yield* memory.object(place, { bucket, key })
    if (Option.isSome(found)) result[key] = new TextDecoder().decode(found.value.byte)
  }
  return result
})

const tree = { "a/": "", "a/1.txt": "first", "a/b/": "", "a/b/2.txt": "second", "a/b/3.txt": "third" }
const moved = Object.fromEntries(Object.entries(tree).map(([key, value]) => [`to/${key}`, value]))
const move = (target: RemoteId) =>
  JobRequest.cases.Move.make({
    source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a/")] } },
    target: { remoteId: target, bucket, prefix: FolderPrefix.make("to/") }
  })

const plan = Effect.fnUntraced(function* (request: JobRequest) {
  const job = yield* JobUsecase
  const event = yield* Stream.runCollect(job.plan({ jobId, request }))
  const last = event.at(-1)
  if (last?._tag !== "Ready") return yield* Effect.die("The plan never became ready.")
  return last.plan
})
const start = (ready: JobPlan, conflict: ConflictPolicy = ConflictPolicy.ASK) =>
  Effect.flatMap(JobUsecase, (job) => job.start({ jobId, count: ready.count, conflict }))

const busy: ReadonlySet<JobState> = new Set([JobState.QUEUED, JobState.RUNNING])
/** Lets time pass until the job settles or asks something, so many milliseconds with every look. */
const settleBy = Effect.fnUntraced(function* (step: number) {
  const job = yield* JobUsecase
  for (let turn = 0; turn < 5_000; turn++) {
    const [found] = yield* job.list()
    if (found && !busy.has(found.state)) return found
    yield* Effect.yieldNow
    yield* TestClock.adjust(step)
  }
  return yield* Effect.die("The job never settled.")
})
const settle = settleBy(200)

/** What a user may never see: an object that is neither where it was nor, complete, where it should be. */
const expectNothingLost = Effect.fnUntraced(function* (target: RemoteId, note: string) {
  const [source, copy] = [yield* content(one), yield* content(target)]
  for (const [key, value] of Object.entries(tree)) {
    expect(source[key] ?? copy[`to/${key}`], `${key} after ${note}`).toBe(value)
  }
  return { source, copy }
})

/** Settling with a failure before the delete phase means that every source is still there. */
const expectSource = (job: Job, source: Readonly<Record<string, string>>, note: string) => {
  if (job.phase === JobPhase.TRANSFER) expect(source, note).toMatchObject(tree)
  if (job.state === JobState.SUCCEEDED) expect(Object.keys(source).filter((key) => key.startsWith("a/"))).toEqual([])
}

const attempt = Effect.fnUntraced(function* (target: RemoteId, fault: S3Fault, note: string) {
  const memory = yield* S3Memory
  const store = new Map<JobId, Journal>()
  yield* Effect.gen(function* () {
    yield* seed(one, tree)
    yield* seed(two, {})
    // Copies must be younger than their sources, as they are in real life.
    yield* TestClock.adjust(60_000)
    const ready = yield* plan(move(target))
    expect(ready.count).toBe(5)
    yield* memory.fail(fault)
    yield* start(ready)
    const first = yield* settle
    const { source } = yield* expectNothingLost(target, note)
    expectSource(first, source, note)

    yield* memory.heal
    if (first.state === JobState.SUCCEEDED) return
    const job = yield* JobUsecase
    yield* job.resume({ jobId })
    // Once the provider has answered, the name is free for everyone, so a copy that was never verified is a question.
    if ((yield* settle).state === JobState.WAITING) {
      const question = (yield* job.list())[0]?.conflict
      if (question) yield* job.resolve(reply(question, ConflictChoice.REPLACE, true))
    }
    const second = yield* settle
    expect(second, `${note}, resumed`).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 5 })
  }).pipe(Effect.provide(program(store)))
  expect(yield* content(target), note).toMatchObject(moved)
  expect(Object.keys(yield* content(one)).filter((key) => key.startsWith("a/"))).toEqual([])
  expect([
    ...(yield* memory.openUpload(endpoint[one] ?? "")),
    ...(yield* memory.openUpload(endpoint[two] ?? ""))
  ]).toEqual([])
})

const callCount = Effect.fnUntraced(function* (target: RemoteId) {
  const memory = yield* S3Memory
  const before = (yield* memory.call).length
  yield* attempt(target, { after: Number.MAX_SAFE_INTEGER }, "no fault")
  return (yield* memory.call).length - before
})

for (const [name, target] of [
  ["inside one remote", one],
  ["between two remotes", two]
] as const) {
  it.effect(
    `a move ${name} that fails at any request loses nothing and can be resumed`,
    () =>
      Effect.gen(function* () {
        const total = yield* callCount(target).pipe(Effect.provide(Layer.fresh(world)))
        expect(total).toBeGreaterThan(30)
        for (let after = 0; after < total; after++) {
          for (const applied of [false, true]) {
            for (const count of [1, 6, Number.POSITIVE_INFINITY]) {
              const note = `request ${after} ${applied ? "lost its answer" : "failed"} ${count} times`
              yield* attempt(target, { after, applied, count }, note).pipe(Effect.provide(Layer.fresh(world)))
            }
          }
        }
      }),
    60_000
  )

  it.effect(
    `a move ${name} that is killed at any journal line loses nothing and never resumes by itself`,
    () =>
      Effect.gen(function* () {
        for (let line = 0; ; line++) {
          const store = new Map<JobId, Journal>()
          const done = yield* Effect.gen(function* () {
            const note = `killed after ${line} lines`
            yield* seed(one, tree)
            yield* seed(two, {})
            yield* TestClock.adjust(60_000)
            const first = yield* Effect.gen(function* () {
              const ready = yield* plan(move(target))
              // Starting is the first append. From this line on nothing reaches the disk, as after a power cut.
              yield* Effect.flatMap(JobMemory, (memory) => memory.failAfter(line + 1))
              yield* start(ready)
              return yield* settle
            }).pipe(Effect.provide(program(store)))
            const { source } = yield* expectNothingLost(target, note)
            expectSource(first, source, note)

            yield* Effect.gen(function* () {
              const job = yield* JobUsecase
              const [found] = yield* job.list()
              if (found?.state === JobState.SUCCEEDED) return
              expect(found?.state, note).toBe(JobState.INTERRUPTED)
              const before = (yield* Effect.flatMap(S3Memory, ({ call }) => call)).length
              yield* TestClock.adjust(3_600_000)
              expect((yield* Effect.flatMap(S3Memory, ({ call }) => call)).length).toBe(before)
              yield* job.resume({ jobId })
              expect(yield* settle, note).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 5 })
            }).pipe(Effect.provide(program(store)))
            expect(yield* content(target), note).toMatchObject(moved)
            return first.state === JobState.SUCCEEDED
          }).pipe(Effect.provide(Layer.fresh(world)))
          if (done) return expect(line).toBeGreaterThan(20)
        }
      }),
    60_000
  )
}

/** What a second writer does to one item while the move is under way. The last two write the same bytes again. */
const Meddler = {
  EDIT: { at: "source", value: "edited", title: "Theirs" },
  TAKE: { at: "copy", value: "theirs", title: "Theirs" },
  RETITLE: { at: "source", value: "first", title: "Theirs" },
  TWIN: { at: "copy", value: "first", title: "Theirs" }
} as const
const titledHeader = { contentType: "text/plain", metadata: { title: "Mine" } }

/**
 * One move of two files with one failing request and one write by someone else, who acts right before request number
 * `skip + 1` of the run, on the source or on the destination. Returns whether that request came. Whatever happens,
 * what the other one wrote stays, and each file with its metadata is still somewhere.
 *
 * Two moments are beyond anyone's reach, and the plan announces them. They are told from the log of requests and not
 * from the outcome: a write to the destination of a copy inside one remote after the last look at it, because S3 has no
 * condition for it, and a write after the last look before a delete, where the ETag says nothing about metadata and
 * nothing at all about the copy.
 */
const contest = Effect.fnUntraced(function* (
  target: RemoteId,
  { at: end, title, value }: (typeof Meddler)[keyof typeof Meddler],
  skip: number,
  fault: S3Fault | undefined
) {
  const memory = yield* S3Memory
  const [origin, place] = [endpoint[one] ?? "", endpoint[target] ?? ""]
  const failure = fault ? `, request ${fault.after} ${fault.applied ? "lost its answer" : "failed"}` : ""
  const note = `${title} "${value}" at the ${end} before request ${skip}${failure}`
  const [source, copy] = [ObjectKey.make("a/1.txt"), ObjectKey.make("to/a/1.txt")]
  const spot = end === "source" ? { server: origin, key: source } : { server: place, key: copy }
  let [at, alive] = [-1, false]
  /** Every title with its bytes, wherever they are. */
  const kept = Effect.gen(function* () {
    const all = yield* Effect.forEach([one, target], (id) =>
      Effect.flatMap(memory.key(endpoint[id] ?? "", bucket), (key) =>
        Effect.forEach(key, (name) => memory.object(endpoint[id] ?? "", { bucket, key: name }))
      )
    )
    return new Set(
      all
        .flat()
        .flatMap((found) =>
          Option.isSome(found)
            ? [`${found.value.header.metadata["title"]} ${new TextDecoder().decode(found.value.byte)}`]
            : []
        )
    )
  })
  yield* memory.seed(origin, bucket, [
    { key: source, byte: text("first"), header: titledHeader },
    { key: ObjectKey.make("a/2.txt"), byte: text("second"), header: titledHeader }
  ])
  yield* seed(two, {})
  yield* TestClock.adjust(60_000)
  const ready = yield* plan(move(target))
  const base = (yield* memory.call).length
  if (fault) yield* memory.fail(fault)
  yield* memory.meddle(skip, () =>
    Effect.gen(function* () {
      at = (yield* memory.call).length - 1
      const header = { contentType: "text/plain", metadata: { title } }
      yield* memory.seed(spot.server, bucket, [{ key: spot.key, byte: text(value), header }])
      // Their own write may have replaced the last one, which is theirs to lose.
      alive = (yield* kept).has("Mine first")
    })
  )
  yield* start(ready)
  const job = yield* JobUsecase
  for (let turn = 0; turn < 4; turn++) {
    const { conflict, state } = yield* settle
    if (state === JobState.SUCCEEDED) break
    yield* memory.heal
    if (conflict) yield* answer(ConflictChoice.KEEP_BOTH, conflict.item, true)
    else yield* job.resume({ jobId })
  }
  if (at < 0) return false
  const left = yield* kept
  // A request that failed on the way did nothing.
  const failed = fault && !fault.applied ? base + fault.after : -1
  const rest = (yield* memory.call).filter((_, index) => index >= at && index !== failed)
  const next = rest.find((call) => call.endpoint === spot.server && call.target === spot.key)
  const looked = rest.findIndex((call) => call.operation === "headObject" && call.target === copy)
  const deleted = rest.findIndex((call) => call.operation === "deleteObject" && call.target === source)
  /** Nobody looked at the copy between their write and the delete. */
  const unseen = end === "copy" && deleted >= 0 && (looked < 0 || looked > deleted)
  const overtaken = next?.operation === "copyObject" || (value === "first" && next?.operation === "deleteObject")
  expect(left, note).toContain("Mine second")
  if (alive && !unseen) expect(left, note).toContain("Mine first")
  if (!overtaken) {
    const theirs = yield* memory.object(spot.server, { bucket, key: spot.key })
    const found = Option.map(theirs, ({ byte, header }) => [new TextDecoder().decode(byte), header.metadata])
    expect(found, note).toEqual(Option.some([value, { title }]))
  }
  return true
})

for (const [name, target] of [
  ["inside one remote", one],
  ["between two remotes", two]
] as const) {
  for (const [who, meddler] of Object.entries(Meddler)) {
    it.effect(
      `a move ${name} loses nothing when someone else acts between any two requests, one of them failing: ${who}`,
      () =>
        Effect.gen(function* () {
          let count = 0
          for (let skip = 0, more = true; more; skip++) {
            more = yield* contest(target, meddler, skip, undefined).pipe(Effect.provide(whole()))
            if (!more) break
            count++
            for (const applied of [false, true]) {
              // The write comes up to five requests after the fault, which is as long as any doubt lasts.
              for (let after = Math.max(0, skip - 5); after <= skip + 1; after++) {
                const fault = { after, applied, count: 1 }
                if (yield* contest(target, meddler, skip, fault).pipe(Effect.provide(whole()))) count++
              }
            }
          }
          expect(count).toBeGreaterThan(200)
        }),
      60_000
    )
  }
}

const single = JobRequest.cases.Move.make({
  source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a.txt")] } },
  target: { remoteId: one, bucket, prefix: FolderPrefix.make("to/") }
})
const copyTo = (target: RemoteId, ...key: ReadonlyArray<string>) =>
  JobRequest.cases.Copy.make({
    source: { remoteId: one, bucket, selection: { _tag: "Pick", key: key.map((name) => ObjectKey.make(name)) } },
    target: { remoteId: target, bucket, prefix: FolderPrefix.make("to/") }
  })
/** Lets another writer act right before request number `skip + 1` of this kind. */
const interfere = (
  operation: S3Operation,
  skip: number,
  effect: Effect.Effect<void>
): Effect.Effect<void, never, S3Memory> =>
  Effect.flatMap(S3Memory, (memory) => {
    const wait = (left: number): Effect.Effect<void> =>
      memory.before(operation, left === 0 ? effect : Effect.suspend(() => wait(left - 1)))
    return wait(skip)
  })
const entryOf = (store: ReadonlyMap<JobId, Journal>) => store.get(jobId)?.entry ?? []
/** The answer that a client sends to a question it was shown. */
const reply = ({ questionId }: NonNullable<Job["conflict"]>, choice: ConflictChoice, everyItem = false) => ({
  jobId,
  resolution: { questionId, choice, everyItem }
})
/** Answers what the job asks now, which is about this item. */
const answer = Effect.fnUntraced(function* (choice: ConflictChoice, item = 0, everyItem = false) {
  const job = yield* JobUsecase
  const question = (yield* job.list())[0]?.conflict
  if (!question || question.item !== item) return yield* Effect.die(`The job does not ask about item ${item}.`)
  return yield* job.resolve(reply(question, choice, everyItem))
})
const run = (request: JobRequest, conflict?: ConflictPolicy) =>
  plan(request).pipe(
    Effect.flatMap((ready) => start(ready, conflict)),
    Effect.andThen(settle)
  )
const reportOf = Effect.flatMap(JobUsecase, (job) => job.report({ jobId, offset: 0 }))
const headOf = Effect.fnUntraced(function* (remoteId: RemoteId, key: string) {
  const object = yield* ObjectRepository
  const connection = yield* Effect.flatMap(RemoteRepository, (repository) => repository.connect(remoteId))
  return Option.getOrThrow(yield* object.head(connection, { bucket, key: ObjectKey.make(key) }))
})

const check = (
  name: string,
  body: (
    store: Map<JobId, Journal>
  ) => Effect.Effect<void, unknown, JobUsecase | Layer.Success<typeof world> | JobMemory>
) =>
  it.effect(name, () =>
    Effect.suspend(() => {
      const store = new Map<JobId, Journal>()
      return seed(two, {}).pipe(Effect.andThen(body(store)), Effect.provide(whole(store)))
    })
  )

check("one failed copy means that nothing is deleted", (store) =>
  Effect.gen(function* () {
    yield* seed(one, tree)
    const memory = yield* S3Memory
    yield* memory.fail({ after: 1, count: 1, operation: ["copyObject"], reason: ProviderReason.ACCESS_DENIED })
    expect(yield* run(move(one))).toMatchObject({
      state: JobState.FAILED,
      phase: JobPhase.TRANSFER,
      failedCount: 1,
      doneCount: 4,
      detail: "1 item failed. Nothing was deleted."
    })
    expect(yield* content(one)).toMatchObject(tree)
    expect((yield* memory.call).filter(({ operation }) => operation === "deleteObject")).toEqual([])
    expect(entryOf(store).some(({ _tag }) => _tag === "Phase")).toBe(false)
    expect(yield* reportOf).toMatchObject({ total: 1, item: [{ outcome: ItemOutcome.FAILED }] })
  })
)

check("the delete phase is on disk before the first delete, and every intent before its request", (store) =>
  Effect.gen(function* () {
    yield* seed(one, tree)
    const seen: string[] = []
    const note = (operation: S3Operation) =>
      interfere(
        operation,
        0,
        Effect.sync(() => void seen.push(`${operation}:${entryOf(store).at(-1)?._tag}`))
      )
    yield* note("copyObject")
    yield* interfere(
      "deleteObject",
      0,
      Effect.sync(() => {
        const tag = entryOf(store).map((line) => (line._tag === "Phase" ? `Phase ${line.phase}` : line._tag))
        seen.push(tag.includes("Phase delete") ? "deleting after the phase" : "deleting too early")
      })
    )
    yield* run(move(one))
    expect(seen).toEqual(["copyObject:Intent", "deleting after the phase"])
  })
)

it.effect("a source that someone changes during a move is never deleted", () =>
  Effect.gen(function* () {
    for (const ifMatch of [ConditionMode.ENFORCED, ConditionMode.REFUSED]) {
      for (const operation of ["headObject", "copyObject", "deleteObject"] as const) {
        // Without a conditional delete the very last request cannot be protected. The plan says so.
        if (operation === "deleteObject" && ifMatch === ConditionMode.REFUSED) continue
        for (let skip = 0, more = true; more; skip++) {
          more = yield* Effect.gen(function* () {
            const memory = yield* S3Memory
            yield* memory.configure("https://one.test", { ifMatch })
            yield* seed(one, { "a.txt": "first" })
            yield* TestClock.adjust(60_000)
            const ready = yield* plan(single)
            let reached = false
            const write = seed(one, { "a.txt": "newer" }).pipe(Effect.provideService(S3Memory, memory))
            yield* interfere(
              operation,
              skip,
              Effect.andThen(
                write,
                Effect.sync(() => {
                  reached = true
                })
              )
            )
            yield* start(ready)
            const job = yield* settle
            if (!reached) return false
            const note = `${operation} ${skip} ${ifMatch}`
            expect((yield* content(one))["a.txt"], note).toBe("newer")
            expect(job.state, note).toBe(JobState.FAILED)
            expect((yield* reportOf).item[0]?.detail, note).toMatch(/changed/)
            return true
          }).pipe(Effect.provide(whole()))
        }
      }
    }
  })
)

it.effect("a destination that someone changes before the delete keeps the source", () =>
  Effect.gen(function* () {
    let checked = 0
    for (let skip = 0, more = true; more; skip++) {
      more = yield* Effect.gen(function* () {
        const memory = yield* S3Memory
        yield* seed(one, { "a.txt": "first" })
        yield* TestClock.adjust(60_000)
        const ready = yield* plan(single)
        const before = (yield* memory.call).length
        let at = -1
        const write = Effect.gen(function* () {
          at = (yield* memory.call).length - 1
          yield* seed(one, { "to/a.txt": "theirs" }).pipe(Effect.provideService(S3Memory, memory))
        })
        yield* interfere("headObject", skip, write)
        yield* start(ready)
        yield* settle
        const call = (yield* memory.call).slice(before)
        if (at < 0) return false
        const copied = call.findIndex(({ operation }) => operation === "copyObject")
        const lastLook = call.findLastIndex(
          ({ operation, target }) => operation === "headObject" && target === "to/a.txt"
        )
        // Before the copy it is a conflict, which another test covers. After our last look nobody can see it.
        if (at - before > copied && at - before <= lastLook) {
          checked++
          expect(yield* content(one), `head ${skip}`).toMatchObject({ "a.txt": "first", "to/a.txt": "theirs" })
        }
        return true
      }).pipe(Effect.provide(whole()))
    }
    expect(checked).toBeGreaterThan(1)
  })
)

check("Ask stops at a conflict, changes nothing and shows it", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first", "to/a.txt": "theirs" })
    const ready = yield* plan(single)
    expect(ready).toMatchObject({
      conflictCount: 1,
      conflict: [{ item: 0, name: "to/a.txt", sourceSize: 5, targetSize: 6 }]
    })
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING, conflict: { item: 0, name: "to/a.txt" } })
    yield* TestClock.adjust(3_600_000)
    expect(yield* content(one)).toEqual({ "a.txt": "first", "to/a.txt": "theirs" })
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, conflict: null })
    expect(yield* content(one)).toEqual({ "to/a.txt": "first" })
  })
)

check("Skip leaves both sides alone, and Keep Both finds a free name", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first", "to/a.txt": "theirs", "to/a%20%282%29.txt": "taken" })
    const ready = yield* plan(single)
    yield* start(ready, ConflictPolicy.SKIP)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, skippedCount: 1, doneCount: 0 })
    expect(yield* content(one)).toMatchObject({ "a.txt": "first", "to/a.txt": "theirs" })

    const job = yield* JobUsecase
    yield* job.dismiss({ jobId })
    expect(yield* run(single, ConflictPolicy.KEEP_BOTH)).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 1 })
    expect(yield* content(one)).toEqual({
      "to/a.txt": "theirs",
      "to/a%20%282%29.txt": "taken",
      "to/a%20%283%29.txt": "first"
    })
  })
)

check("Replace covers only the object that the user saw", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first", "to/a.txt": "theirs" })
    const ready = yield* plan(single)
    yield* seed(one, { "to/a.txt": "newer" })
    yield* start(ready, ConflictPolicy.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING, conflict: { targetSize: 5 } })
    // It changes once more while the question is open, so the answer was about something else.
    yield* seed(one, { "to/a.txt": "even newer" })
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING, conflict: { targetSize: 10 } })
    expect(yield* content(one)).toEqual({ "a.txt": "first", "to/a.txt": "even newer" })
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
    expect(yield* content(one)).toEqual({ "to/a.txt": "first" })
  })
)

check("one answer can settle every later conflict", () =>
  Effect.gen(function* () {
    yield* seed(one, { ...tree, "to/a/1.txt": "x", "to/a/b/2.txt": "y", "to/a/b/3.txt": "z" })
    yield* start(yield* plan(move(one)))
    const { conflict } = yield* settle
    yield* answer(ConflictChoice.SKIP, conflict?.item ?? 0, true)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, skippedCount: 3 })
    expect(yield* content(one)).toMatchObject({ "a/1.txt": "first", "to/a/1.txt": "x", "to/a/b/3.txt": "z" })
  })
)

check("the copies of both folders are gone before the request that changes them", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "a" })
    const { listing } = yield* CacheRepository
    const owner = yield* Effect.flatMap(RemoteRepository, (repository) => repository.connect(one))
    const place = ["", "to/"].map((prefix) => [bucket, prefix])
    const left = Effect.map(
      Effect.forEach(place, (address) => listing.read(owner, address)),
      (found) => found.map(Option.isSome)
    )
    const seen: Array<ReadonlyArray<boolean>> = []
    for (const address of place) {
      yield* listing.save(owner, address, { seen: 0, read: 0, row: [] })
    }
    expect(yield* left).toEqual([true, true])
    const note = Effect.map(left, (found) => void seen.push(found))
    yield* Effect.andThen(interfere("copyObject", 0, note), interfere("deleteObject", 0, note))
    yield* run(single)
    expect(seen).toEqual([
      [false, false],
      [false, false]
    ])
  })
)

check("a delete removes the manifest and nothing that came later", () =>
  Effect.gen(function* () {
    yield* seed(one, tree)
    const ready = yield* plan(
      JobRequest.cases.Delete.make({
        source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a/")] } }
      })
    )
    yield* seed(one, { "a/new.txt": "new", "a/1.txt": "changed" })
    yield* start(ready)
    expect(yield* settle).toMatchObject({
      state: JobState.FAILED,
      doneCount: 4,
      failedCount: 1,
      detail: "1 item failed."
    })
    expect(yield* content(one)).toEqual({ "a/1.txt": "changed", "a/new.txt": "new" })
  })
)

check("an object above 5 GB is copied in parts with its metadata, and its upload is on record first", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const header = {
      contentType: "video/mp4",
      contentEncoding: "br",
      contentDisposition: "inline",
      contentLanguage: "th",
      cacheControl: "no-store",
      metadata: { owner: "h" }
    }
    yield* memory.seed("https://one.test", bucket, [
      { key: ObjectKey.make("a.txt"), size: TransferLimit.COPY_SINGLE + 1, header }
    ])
    let recorded = false
    yield* interfere(
      "copyPart",
      0,
      Effect.sync(() => {
        recorded = entryOf(store).some(({ _tag }) => _tag === "Multipart")
      })
    )
    expect(yield* run(single)).toMatchObject({ state: JobState.SUCCEEDED, doneSize: TransferLimit.COPY_SINGLE + 1 })
    expect(recorded).toBe(true)
    expect(yield* memory.key("https://one.test", bucket)).toEqual(["to/a.txt"])
    expect(yield* headOf(one, "to/a.txt")).toMatchObject({ size: TransferLimit.COPY_SINGLE + 1, header })
  })
)

check("a copy to another remote keeps its metadata, and a resumed one sends only the missing parts", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const byte = Uint8Array.from({ length: TransferLimit.PART * 2 + 10 }, (_, index) => index % 251)
    const header = { contentType: "image/png", metadata: { owner: "h" } }
    yield* memory.seed("https://one.test", bucket, [{ key: ObjectKey.make("a.png"), byte, header }])
    yield* memory.fail({ after: 1, operation: ["uploadPart"] })
    expect(yield* run(copyTo(two, "a.png"))).toMatchObject({ state: JobState.FAILED })
    yield* memory.heal
    const before = (yield* memory.call).length
    yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, doneSize: byte.length })
    expect((yield* memory.call).slice(before).filter(({ operation }) => operation === "uploadPart")).toHaveLength(2)
    expect(yield* headOf(two, "to/a.png")).toMatchObject({ size: byte.length, header })
    const copy = Option.getOrThrow(
      yield* memory.object("https://two.test", { bucket, key: ObjectKey.make("to/a.png") })
    )
    expect(copy.byte.every((value, index) => value === byte[index])).toBe(true)
  })
)

it.effect("bytes that another remote stored wrongly fail the copy, and the source stays", () =>
  Effect.gen(function* () {
    const damaged = Layer.effect(
      ObjectRepository,
      Effect.map(ObjectRepository, (object) =>
        ObjectRepository.of({
          ...object,
          write: (connection, input) =>
            object.write(connection, {
              ...input,
              byte: input.byte.map((value, index) => (index === 0 ? value ^ 1 : value))
            })
        })
      )
    )
    yield* Effect.gen(function* () {
      yield* seed(one, { "a.txt": "first" })
      yield* seed(two, {})
      yield* TestClock.adjust(60_000)
      const job = yield* run(JobRequest.cases.Move.make({ ...single, target: { ...single.target, remoteId: two } }))
      expect(job).toMatchObject({ state: JobState.FAILED, failedCount: 1 })
      expect((yield* reportOf).item[0]?.detail).toBe("The copy does not match its source.")
      expect(yield* content(one)).toEqual({ "a.txt": "first" })
    }).pipe(
      Effect.provide(Layer.fresh(program(new Map()).pipe(Layer.provideMerge(damaged), Layer.provideMerge(world))))
    )
  })
)

it.effect("a copy that the provider only claims to have made deletes nothing", () =>
  Effect.gen(function* () {
    const lying = Layer.effect(
      ObjectRepository,
      Effect.map(ObjectRepository, (object) =>
        ObjectRepository.of({ ...object, copy: () => Effect.succeed({ etag: '"0"', guarded: true }) })
      )
    )
    yield* Effect.gen(function* () {
      yield* seed(one, { "a.txt": "first" })
      expect(yield* run(single)).toMatchObject({ state: JobState.FAILED, phase: JobPhase.TRANSFER })
      expect(yield* content(one)).toEqual({ "a.txt": "first" })
    }).pipe(Effect.provide(Layer.fresh(program(new Map()).pipe(Layer.provideMerge(lying), Layer.provideMerge(world)))))
  })
)

check("after a lost answer, another writer's object of the same size is not taken for our copy", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, { "a.txt": "first" })
    const ready = yield* plan(copyTo(two, "a.txt"))
    yield* memory.fail({ after: 0, count: 1, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
    const theirs = seed(two, { "to/a.txt": "other" }).pipe(Effect.provideService(S3Memory, memory))
    yield* interfere("putObject", 0, theirs)
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING })
    expect(yield* content(two)).toEqual({ "to/a.txt": "other" })
  })
)

check("a provider that is down stops the job early", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`a/${index}`, `${index}`]))
    yield* seed(one, many)
    const ready = yield* plan(move(one))
    yield* memory.fail({ after: 0 })
    const before = (yield* memory.call).length
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* memory.call).length - before).toBeLessThan(80)
    yield* memory.heal
    expect(yield* content(one)).toEqual(many)
  })
)

check("an object too large for the byte budget is refused before anything is sent", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const size = TransferLimit.BUDGET * TransferLimit.PART_COUNT + 1
    yield* memory.seed("https://one.test", bucket, [{ key: ObjectKey.make("a.bin"), size }])
    expect(yield* run(copyTo(two, "a.bin"))).toMatchObject({ state: JobState.FAILED })
    expect((yield* reportOf).item[0]?.detail).toMatch(/too large/)
    expect(yield* memory.openUpload("https://two.test")).toEqual([])
  })
)

const planPath = Effect.fnUntraced(function* (request: PathRequest) {
  const event = yield* Stream.runCollect(
    Stream.unwrap(Effect.map(JobUsecase, (job) => job.planPath({ jobId, request })))
  )
  const last = event.at(-1)
  return last?._tag === "Ready" ? last.plan : yield* Effect.die("The plan never became ready.")
})
const uploadPath = (...path: ReadonlyArray<string>) =>
  PathRequest.cases.UploadPath.make({ path, target: { remoteId: one, bucket, prefix: FolderPrefix.make("to/") } })
const downloadPath = PathRequest.cases.DownloadPath.make({
  source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a/")] } },
  directory: "/Users/h/Downloads"
})

check("local files go up with their type, and one that changes meanwhile is reported", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* seed(one, {})
    yield* disk.plant("/Users/h/web/index.html", text("<p>"))
    yield* disk.plant("/Users/h/web/note.txt", text("note"))
    yield* disk.touchDuringRead("/Users/h/web/note.txt")
    const ready = yield* planPath(uploadPath("/Users/h/web"))
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED, doneCount: 1, failedCount: 1 })
    expect(yield* content(one)).toEqual({ "to/web/index.html": "<p>" })
    expect((yield* headOf(one, "to/web/index.html")).header.contentType).toBe("text/html")
    expect((yield* reportOf).item).toMatchObject([
      { name: "web/note.txt", detail: "The file changed after you confirmed." }
    ])
  })
)

check("objects come down as files, and a conflict on disk is asked", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* seed(one, { ...tree, "a/empty/": "" })
    yield* disk.plant("/Users/h/Downloads/a/1.txt", text("mine"))
    const ready = yield* planPath(downloadPath)
    expect(ready).toMatchObject({ conflictCount: 1, conflict: [{ name: "a/1.txt", targetSize: 4 }] })
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING })
    yield* answer(ConflictChoice.KEEP_BOTH, ready.conflict[0]?.item)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 6 })
    expect(yield* disk.path).toEqual([
      "/Users/h/Downloads/a/1 (2).txt",
      "/Users/h/Downloads/a/1.txt",
      "/Users/h/Downloads/a/b/2.txt",
      "/Users/h/Downloads/a/b/3.txt"
    ])
    expect(yield* disk.byte("/Users/h/Downloads/a/1 (2).txt")).toEqual(text("first"))
  })
)

check("a journal that cannot be written stops the job before the next change", (store) =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first" })
    const ready = yield* plan(single)
    const journal = yield* JobMemory
    yield* journal.failAfter(2)
    yield* start(ready)
    const job = yield* settle
    expect(job).toMatchObject({ state: JobState.FAILED })
    expect(job.detail).toMatch(/record cannot be written/)
    expect(yield* content(one)).toEqual({ "a.txt": "first" })
    expect(entryOf(store).at(-1)?._tag).toBe("State")
  })
)

check("a bucket that turns out to be the source under another name is never deleted from", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, { "a.txt": "first" })
    const ready = yield* plan(
      JobRequest.cases.Move.make({ ...single, target: { remoteId: two, bucket, prefix: FolderPrefix.make("") } })
    )
    // The copy was written elsewhere. From its check on, the second name leads to the first server.
    yield* interfere("getObject", 1, memory.alias("https://two.test", "https://one.test"))
    yield* start(ready)
    const job = yield* settle
    expect(job.state).toBe(JobState.FAILED)
    expect(yield* content(one)).toEqual({ "a.txt": "first" })
  })
)

check("the same object seen at both ends keeps the source", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first" })
    // Both have one key, one content and one time, which is all that S3 can tell about an alias.
    const ready = yield* plan(
      JobRequest.cases.Move.make({ ...single, target: { remoteId: two, bucket, prefix: FolderPrefix.make("") } })
    )
    yield* start(ready)
    // On a busy computer the clock would leave the second in which the source was written.
    expect(yield* settleBy(0)).toMatchObject({
      state: JobState.FAILED,
      phase: JobPhase.DELETE,
      keptCount: 1,
      detail: "1 item copied, but the original stayed."
    })
    expect((yield* reportOf).item).toMatchObject([
      { outcome: ItemOutcome.SOURCE_KEPT, detail: "Source and destination look like the same object." }
    ])
    expect(yield* content(one)).toEqual({ "a.txt": "first" })
    expect(yield* content(two)).toEqual({ "a.txt": "first" })
  })
)

check("an upload that the provider forgot is started again", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.seed("https://one.test", bucket, [
      { key: ObjectKey.make("a.txt"), size: TransferLimit.COPY_SINGLE + 1 }
    ])
    yield* memory.fail({ after: 2, operation: ["copyPart"] })
    expect(yield* run(single)).toMatchObject({ state: JobState.FAILED })
    yield* memory.fail({ after: 0, count: 1, operation: ["listPart"], reason: ProviderReason.NO_SUCH_UPLOAD })
    yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
    expect(yield* memory.key("https://one.test", bucket)).toEqual(["to/a.txt"])
  })
)

check("a skipped conflict removes the parts that were already copied", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.seed("https://one.test", bucket, [
      { key: ObjectKey.make("a.txt"), size: TransferLimit.COPY_SINGLE + 1 }
    ])
    yield* interfere("completeUpload", 0, Effect.provideService(seed(one, { "to/a.txt": "theirs" }), S3Memory, memory))
    expect(yield* run(single)).toMatchObject({ state: JobState.WAITING })
    expect(yield* memory.openUpload("https://one.test")).toHaveLength(1)
    yield* answer(ConflictChoice.SKIP)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, skippedCount: 1 })
    expect(yield* memory.openUpload("https://one.test")).toEqual([])
    expect(yield* memory.key("https://one.test", bucket)).toEqual(["a.txt", "to/a.txt"])
  })
)

check("Keep Both gives up when no name fits, and on a marker", () =>
  Effect.gen(function* () {
    const long = `${"x".repeat(1_018)}.md`
    yield* seed(one, { [long]: "long", [`to/${long}`]: "theirs", "b/": "", "to/b/": "not empty" })
    expect(yield* run(copyTo(one, long, "b/"), ConflictPolicy.KEEP_BOTH)).toMatchObject({ failedCount: 2 })
    expect((yield* reportOf).item.map(({ detail }) => detail)).toEqual([
      "The new name would be too long.",
      "Something else has the name of this folder."
    ])
  })
)

check("a source whose bytes never arrive whole is not copied", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, { "a.txt": "first" })
    yield* memory.configure("https://one.test", { shortBody: true })
    expect(yield* run(copyTo(two, "a.txt"))).toMatchObject({ state: JobState.FAILED, failedCount: 1 })
    expect(yield* content(two)).toEqual({})
  })
)

check("a job whose remote was removed says so", () =>
  Effect.gen(function* () {
    yield* seed(one, { "a.txt": "first" })
    const ready = yield* plan(copyTo(two, "a.txt"))
    yield* Effect.flatMap(RemoteRepository, (repository) => repository.remove(two))
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* reportOf).item[0]?.detail).toBe("The remote was removed.")
  })
)

check("a file never replaces a folder on disk", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* seed(one, { "a/1.txt": "first" })
    yield* disk.plant("/Users/h/Downloads/a/1.txt/inside", text("mine"))
    yield* start(yield* planPath(downloadPath), ConflictPolicy.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* reportOf).item[0]?.detail).toBe("A folder has this name.")
    expect(yield* disk.path).toEqual(["/Users/h/Downloads/a/1.txt/inside"])
  })
)

for (const [name, request, prepare, result] of [
  [
    "download",
    downloadPath,
    seed(one, tree),
    Effect.map(
      Effect.flatMap(DiskMemory, ({ path }) => path),
      (path) => path.map((one) => one.slice(19))
    )
  ],
  [
    "local upload",
    uploadPath("/Users/h/a"),
    Effect.gen(function* () {
      const disk = yield* DiskMemory
      yield* seed(one, {})
      for (const file of ["1.txt", "b/2.txt", "b/3.txt"]) yield* disk.plant(`/Users/h/a/${file}`, text(file))
    }),
    Effect.map(content(one), (found) => Object.keys(found).map((key) => key.slice(3)))
  ]
] as const) {
  it.effect(`a ${name} that is killed at any journal line continues without a second copy`, () =>
    Effect.gen(function* () {
      for (let line = 0; ; line++) {
        const store = new Map<JobId, Journal>()
        const done = yield* Effect.gen(function* () {
          yield* prepare
          const first = yield* Effect.gen(function* () {
            const ready = yield* planPath(request)
            yield* Effect.flatMap(JobMemory, (memory) => memory.failAfter(line + 1))
            yield* start(ready)
            return yield* settle
          }).pipe(Effect.provide(program(store)))
          yield* Effect.gen(function* () {
            if (first.state === JobState.SUCCEEDED) return
            yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
            expect(yield* settle, `killed after ${line} lines`).toMatchObject({ state: JobState.SUCCEEDED })
          }).pipe(Effect.provide(program(store)))
          expect(yield* result, `killed after ${line} lines`).toEqual(["a/1.txt", "a/b/2.txt", "a/b/3.txt"])
          return first.state === JobState.SUCCEEDED
        }).pipe(Effect.provide(Layer.fresh(world)))
        if (done) return expect(line).toBeGreaterThan(5)
      }
    })
  )
}

const wear = (value: string, title: string): S3Seed => ({
  key: ObjectKey.make("to/a.txt"),
  byte: text(value),
  header: { contentType: "text/plain", metadata: { title } }
})
const titled = Effect.flatMap(S3Memory, (memory) =>
  memory.seed("https://one.test", bucket, [{ ...wear("first", "Mine"), key: ObjectKey.make("a.txt") }])
)
const moveTo = (target: RemoteId) =>
  JobRequest.cases.Move.make({ ...single, target: { ...single.target, remoteId: target } })

for (const [name, target, operation] of [
  ["inside one remote", one, "copyObject"],
  ["to another remote", two, "putObject"]
] as const) {
  it.effect(`a refused write ${name} leaves nothing to recover, so identical bytes stay another writer's`, () =>
    Effect.gen(function* () {
      // The same bytes under the wanted name: without the title that the source has, and with it.
      for (const [restart, header] of [
        [false, { metadata: {} }],
        [true, { metadata: {} }],
        [false, titledHeader],
        [true, titledHeader]
      ] as const) {
        const store = new Map<JobId, Journal>()
        yield* Effect.gen(function* () {
          const memory = yield* S3Memory
          yield* titled
          yield* memory.seed("https://two.test", bucket, [])
          yield* TestClock.adjust(60_000)
          const theirs = memory.seed(endpoint[target] ?? "", bucket, [{ ...wear("first", ""), header }])
          yield* Effect.gen(function* () {
            const ready = yield* plan(moveTo(target))
            // After our look and before the check of the write itself.
            const head = target === one ? 1 : 2
            yield* interfere("headObject", head, theirs)
            yield* start(ready)
            expect(yield* settle, operation).toMatchObject({ state: JobState.WAITING })
          }).pipe(Effect.provide(program(store)))
          if (restart) {
            yield* Effect.gen(function* () {
              const job = yield* JobUsecase
              yield* job.resume({ jobId })
              expect(yield* settle).toMatchObject({ state: JobState.WAITING })
            }).pipe(Effect.provide(program(store)))
          }
          expect((yield* content(one))["a.txt"]).toBe("first")
        }).pipe(Effect.provide(Layer.fresh(world)))
      }
    })
  )
}

it.effect("a look that fails before the write is no doubt, so another writer's equal object is not our copy", () =>
  Effect.gen(function* () {
    for (const [target, operation] of [
      [one, "copyObject"],
      [two, "putObject"]
    ] as const) {
      for (let skip = 0, more = true; more; skip++) {
        more = yield* Effect.gen(function* () {
          const store = new Map<JobId, Journal>()
          const memory = yield* S3Memory
          yield* titled
          yield* memory.seed("https://two.test", bucket, [])
          yield* TestClock.adjust(60_000)
          const place = endpoint[target] ?? ""
          let acted = false
          yield* Effect.gen(function* () {
            const ready = yield* plan(moveTo(target))
            const before = (yield* memory.call).length
            // A look gets no answer, and right then someone puts the very same object at the destination.
            yield* memory.fail({ after: skip, count: 1, operation: ["headObject"] })
            yield* interfere(
              "headObject",
              skip,
              Effect.gen(function* () {
                acted = !(yield* memory.call).slice(before).some((call) => call.operation === operation)
                if (acted) yield* memory.seed(place, bucket, [wear("first", "Mine")])
              })
            )
            yield* start(ready)
            const { state } = yield* settle
            if (!acted) return
            expect(state, `look ${skip}`).toBe(JobState.WAITING)
            const sent = (yield* memory.call).filter((call) => call.operation === operation)
            expect(sent, `look ${skip}`).toEqual([])
            expect(entryOf(store).some(({ _tag }) => _tag === "Intent")).toBe(false)
          }).pipe(Effect.provide(program(store)))
          if (!acted) return false
          yield* Effect.gen(function* () {
            yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
            expect(yield* settle).toMatchObject({ state: JobState.WAITING })
          }).pipe(Effect.provide(program(store)))
          expect(yield* content(one)).toMatchObject({ "a.txt": "first" })
          return true
        }).pipe(Effect.provide(Layer.fresh(world)))
        if (skip === 0) expect(more).toBe(true)
      }
    }
  })
)

it.effect("a write that never left is no doubt either", () =>
  Effect.gen(function* () {
    for (const [target, operation] of [
      [one, "copyObject"],
      [two, "putObject"]
    ] as const) {
      yield* Effect.gen(function* () {
        const store = new Map<JobId, Journal>()
        const memory = yield* S3Memory
        yield* titled
        yield* memory.seed("https://two.test", bucket, [])
        yield* TestClock.adjust(60_000)
        yield* Effect.gen(function* () {
          const ready = yield* plan(moveTo(target))
          yield* memory.fail({ after: 0, count: 1, operation: [operation], reason: ProviderReason.UNREACHABLE })
          // The very same object appears before the next look.
          const twin = memory.seed(endpoint[target] ?? "", bucket, [wear("first", "Mine")])
          yield* memory.before(operation, memory.before("headObject", twin))
          yield* start(ready)
          expect(yield* settle, operation).toMatchObject({ state: JobState.WAITING })
          const line = entryOf(store).map(({ _tag }) => _tag)
          expect(line.filter((tag) => tag === "Intent" || tag === "Refused")).toEqual(["Intent", "Refused"])
          expect(yield* content(one)).toMatchObject({ "a.txt": "first" })
        }).pipe(Effect.provide(program(store)))
      }).pipe(Effect.provide(Layer.fresh(world)))
    }
  })
)

check("Replace and delete cover one version, not everything with the same bytes", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* titled
    yield* memory.seed("https://one.test", bucket, [wear("theirs", "Old")])
    const ready = yield* plan(single)
    yield* TestClock.adjust(1_000)
    yield* memory.seed("https://one.test", bucket, [wear("theirs", "New")])
    yield* start(ready, ConflictPolicy.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING })
    expect((yield* headOf(one, "to/a.txt")).header.metadata).toEqual({ title: "New" })
    // Now the source gets a new title while the question is open.
    yield* memory.seed("https://one.test", bucket, [{ ...wear("first", "New"), key: ObjectKey.make("a.txt") }])
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* headOf(one, "a.txt")).header.metadata).toEqual({ title: "New" })
    expect((yield* headOf(one, "to/a.txt")).header.metadata).toEqual({ title: "New" })
  })
)

check("a copy that lands late is still ours when the next try of a resumed job is refused because of it", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* titled
    yield* memory.fail({ after: 0, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
    expect(yield* run(moveTo(two))).toMatchObject({ state: JobState.FAILED })
    yield* memory.heal
    // The write that never got its answer arrives between our look and the new write.
    yield* interfere("headObject", 1, memory.seed("https://two.test", bucket, [wear("first", "Mine")]))
    yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 1 })
    expect(yield* content(two)).toEqual({ "to/a.txt": "first" })
    expect(yield* content(one)).toEqual({})
  })
)

check("a copy found after a lost answer counts only with its metadata", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* titled
    yield* memory.fail({ after: 0, count: 1, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
    yield* interfere("putObject", 0, memory.seed("https://two.test", bucket, [wear("first", "Theirs")]))
    expect(yield* run(moveTo(two))).toMatchObject({ state: JobState.WAITING })
    expect(yield* content(one)).toEqual({ "a.txt": "first" })
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
    expect((yield* headOf(two, "to/a.txt")).header).toEqual({ contentType: "text/plain", metadata: { title: "Mine" } })
  })
)

check("a local file that changes during the download is asked about again", () =>
  Effect.gen(function* () {
    const [memory, disk] = [yield* S3Memory, yield* DiskMemory]
    const file = "/Users/h/Downloads/a/1.txt"
    yield* seed(one, { "a/1.txt": "first" })
    yield* disk.plant(file, text("old"))
    const ready = yield* planPath(downloadPath)
    yield* TestClock.adjust(1_000)
    yield* memory.before("getObject", disk.plant(file, text("edited")))
    yield* start(ready, ConflictPolicy.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.WAITING, conflict: { targetSize: 6 } })
    expect(yield* disk.byte(file)).toEqual(text("edited"))
    yield* answer(ConflictChoice.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
    expect(yield* disk.byte(file)).toEqual(text("first"))
  })
)

check("an empty file that was filled after planning replaces nothing", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* seed(one, { "to/note.txt": "theirs" })
    yield* disk.plant("/Users/h/note.txt", text(""))
    const ready = yield* planPath(uploadPath("/Users/h/note.txt"))
    yield* disk.plant("/Users/h/note.txt", text("filled"))
    yield* start(ready, ConflictPolicy.REPLACE)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* reportOf).item).toMatchObject([{ detail: "The file changed after you confirmed." }])
    expect(yield* content(one)).toEqual({ "to/note.txt": "theirs" })
  })
)

it.effect("a lost copy to one name says nothing about the next name, in one run and after a restart", () =>
  Effect.gen(function* () {
    for (const [target, operation] of [
      [one, "copyObject"],
      [two, "putObject"]
    ] as const) {
      for (const restart of [false, true]) {
        for (let skip = 0, more = true; more; skip++) {
          const note = `${operation}, look ${skip}${restart ? ", restarted" : ""}`
          more = yield* Effect.gen(function* () {
            const store = new Map<JobId, Journal>()
            const memory = yield* S3Memory
            const place = endpoint[target] ?? ""
            yield* titled
            yield* memory.seed("https://two.test", bucket, [])
            yield* TestClock.adjust(60_000)
            /** Every write that reached the provider, by destination. */
            const sent = Effect.map(memory.call, (call) => call.filter((one) => one.operation === operation))
            let acted = false
            yield* Effect.gen(function* () {
              const ready = yield* plan(moveTo(target))
              // The first copy gets no answer, and something else is at its name by the next look.
              yield* memory.fail({ after: 0, count: 1, operation: [operation], reason: ProviderReason.TIMEOUT })
              const other = memory.seed(place, bucket, [wear("other", "Other")])
              yield* memory.before(operation, memory.before("headObject", other))
              yield* start(ready)
              expect(yield* settle, note).toMatchObject({ state: JobState.WAITING })
              expect(yield* sent, note).toHaveLength(1)
              // Now a look fails, and right then the very same object appears under the second name.
              const count = restart ? Number.POSITIVE_INFINITY : 1
              yield* memory.fail({ after: skip, count, operation: ["headObject"] })
              const twin = { ...wear("first", "Mine"), key: ObjectKey.make("to/a%20%282%29.txt") }
              yield* interfere(
                "headObject",
                skip,
                Effect.gen(function* () {
                  acted = (yield* sent).length === 1
                  if (acted) yield* memory.seed(place, bucket, [twin])
                })
              )
              yield* answer(ConflictChoice.KEEP_BOTH)
              yield* settle
            }).pipe(Effect.provide(Layer.fresh(program(store))))
            if (!acted) return false
            yield* memory.heal
            if (restart) {
              yield* Effect.gen(function* () {
                yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
                yield* settle
              }).pipe(Effect.provide(Layer.fresh(program(store))))
            }
            // The source may only go when a copy was sent after the answer, to a name that was free.
            const left = yield* content(one)
            const last = (yield* sent).slice(1).at(-1)
            if (!last) expect(left, note).toMatchObject({ "a.txt": "first" })
            else {
              expect(last.target, note).not.toBe("to/a%20%282%29.txt")
              expect(yield* content(target), note).toMatchObject({ [last.target]: "first" })
            }
            expect(yield* content(target), note).toMatchObject({ "to/a.txt": "other", "to/a%20%282%29.txt": "first" })
            return true
          }).pipe(Effect.provide(Layer.fresh(world)))
          if (skip === 0) expect(more).toBe(true)
        }
      }
    }
  })
)

for (const everyItem of [false, true]) {
  check(`an answer to one question is no answer to the next one${everyItem ? ", for every conflict" : ""}`, () =>
    Effect.gen(function* () {
      const memory = yield* S3Memory
      const job = yield* JobUsecase
      const theirs = (title: string) =>
        Effect.andThen(TestClock.adjust(1_000), memory.seed("https://one.test", bucket, [wear("theirs", title)]))
      yield* titled
      yield* theirs("A")
      const first = (yield* run(single)).conflict
      if (!first) return yield* Effect.die("There is no question.")
      // The same bytes were written again before the answer, so there is a new question.
      yield* theirs("B")
      const answered = reply(first, ConflictChoice.REPLACE, everyItem)
      yield* job.resolve(answered)
      const second = yield* settle
      expect(second).toMatchObject({ state: JobState.WAITING })
      // The first answer arrives once more.
      expect(yield* Effect.flip(job.resolve(answered))).toMatchObject({ _tag: "JobRejected" })
      expect(yield* settle).toEqual(second)
      expect((yield* headOf(one, "to/a.txt")).header.metadata).toEqual({ title: "B" })
      if (!second.conflict) return yield* Effect.die("There is no question.")
      yield* job.resolve(reply(second.conflict, ConflictChoice.REPLACE))
      expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
      expect((yield* headOf(one, "to/a.txt")).header.metadata).toEqual({ title: "Mine" })
    })
  )
}

/** A small generator with a seed, so that a failing round can be run again. */
const Dice = (seed: number) => {
  let state = seed
  return (side: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff
    return Math.floor((state / 0x80000000) * side)
  }
}

/**
 * One move of two files onto two others, with a second writer and a client whose answers come late, twice or in the
 * wrong order. Every version has its own title and time. When the last object with a title goes, the request that did
 * it is known, and then one of these must be true: the user agreed to replace that version, or the other writer wrote
 * at that place after our last look at it, which the race notice covers.
 */
const quarrel = Effect.fnUntraced(function* (round: number, tally: Map<string, number>) {
  const memory = yield* S3Memory
  const job = yield* JobUsecase
  const roll = Dice(round * 7_919 + 1)
  const target = roll(2) === 0 ? one : two
  const [origin, place] = [endpoint[one] ?? "", endpoint[target] ?? ""]
  const tell = (name: string) => tally.set(name, (tally.get(name) ?? 0) + 1)
  const name = ["a/1.txt", "a/2.txt"]
  const spot = [
    ...name.map((key) => ({ server: origin, key })),
    ...name.map((key) => ({ server: place, key: `to/${key}` })),
    { server: place, key: "to/a/1%20%282%29.txt" }
  ]
  let serial = 0
  // Collected, because a failure thrown inside a request would only look like a failed request.
  const wrong: string[] = []
  const planned: string[] = []
  const shown: NonNullable<Job["conflict"]>[] = []
  const answered = new Set<string>()
  const approved = new Set<string>()
  /** The title that each time stands for. */
  const at = new Map<number, string>()
  /** Where the other writer wrote a version or over one, and how many requests had been made by then. */
  const written: { readonly title: string; readonly where: string; readonly after: number }[] = []

  const snapshot = Effect.gen(function* () {
    const found = new Map<string, string>()
    for (const server of new Set([origin, place])) {
      for (const key of yield* memory.key(server, bucket)) {
        const object = yield* memory.object(server, { bucket, key })
        if (Option.isSome(object)) found.set(`${server} ${key}`, object.value.header.metadata["title"] ?? "Mine")
      }
    }
    return found
  })
  const write = Effect.fnUntraced(function* ({ key, server }: (typeof spot)[number]) {
    const title = `V${++serial}`
    const modifiedEpoch = 1_000_000 + serial * 1_000
    at.set(modifiedEpoch, title)
    const where = `${server} ${key}`
    const before = (yield* snapshot).get(where)
    const after = (yield* memory.call).length
    for (const one of [title, before]) if (one !== undefined) written.push({ title: one, where, after })
    // Mostly the same bytes, which is what an ETag cannot tell apart.
    const byte = text(roll(4) === 0 ? title : "same")
    const header = { contentType: "text/plain", metadata: { title } }
    yield* memory.seed(server, bucket, [{ key: ObjectKey.make(key), byte, header, modifiedEpoch }])
    return title
  })

  let known = yield* snapshot
  /** Finds out what the requests since the last look have destroyed. */
  const inspect = Effect.gen(function* () {
    const now = yield* snapshot
    const [old, left] = [new Set(known.values()), new Set(now.values())]
    known = now
    const call = yield* memory.call
    for (const title of old) {
      if (left.has(title) || approved.has(title)) continue
      const race = written.some(
        (one) =>
          one.title === title &&
          !call
            .slice(one.after, -1)
            .some(({ endpoint: server, operation, target: key }) =>
              operation === "headObject" ? `${server} ${key}` === one.where : false
            )
      )
      if (race) tell("race")
      else wrong.push(`${title} is gone after request ${call.length}, and nobody agreed to that`)
    }
  })
  /** The other writer. What it replaces is its own business. */
  const meddle = Effect.gen(function* () {
    const where = spot[roll(4) === 0 ? roll(2) : 2 + roll(3)]
    if (!where) return
    tell("write")
    yield* write(where)
    known = yield* snapshot
  })
  const look = Effect.gen(function* () {
    const [now] = yield* job.list()
    const question = now?.conflict
    if (question && JSON.stringify(shown.at(-1)) !== JSON.stringify(question)) shown.push(question)
    return question ?? undefined
  })
  const choices = Object.values(ConflictChoice)
  const send = Effect.fnUntraced(function* (fresh: boolean) {
    const current = yield* look
    const question = fresh ? current : shown[roll(shown.length)]
    if (!question) return
    const choice = roll(2) === 0 ? ConflictChoice.REPLACE : (choices[roll(choices.length)] ?? ConflictChoice.SKIP)
    const everyItem = roll(4) === 0
    const stale = JSON.stringify(question) !== JSON.stringify(current)
    if (choice === ConflictChoice.REPLACE) {
      // The user means the version that this question showed, and with "every conflict" also those of the plan.
      approved.add(at.get(question.targetModified.epoch) ?? "")
      if (everyItem && !stale) for (const title of planned) approved.add(title)
    }
    const { _tag } = yield* Effect.exit(job.resolve(reply(question, choice, everyItem)))
    tell(stale ? "stale" : "fresh")
    if (_tag === "Failure") {
      // Another answer may have been quicker. Then the job asks something else by now, or nothing.
      if ((yield* look)?.questionId === question.questionId) wrong.push("An open question refused its answer")
    } else if (stale || answered.has(question.questionId)) wrong.push("A question took an answer that was not its own")
    else answered.add(question.questionId)
  })

  for (const where of spot.slice(0, 4)) planned.push(yield* write(where))
  planned.splice(0, 2)
  yield* seed(two, {})
  yield* TestClock.adjust(3_600_000)
  const ready = yield* plan(move(target))
  known = yield* snapshot
  const between = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* inspect
      if (roll(6) === 0) yield* meddle
      if (roll(3) === 0) yield* send(roll(4) === 0)
      yield* memory.meddle(0, between)
    }).pipe(Effect.orDie)
  yield* memory.meddle(0, between)
  if (roll(3) === 0) yield* memory.fail({ after: roll(30), count: 1 + roll(7), applied: roll(2) === 0 })
  yield* start(ready)
  for (let turn = 0, resumed = 0; turn < 60; turn++) {
    const { state } = yield* settle
    if (state === JobState.SUCCEEDED) break
    if (state === JobState.WAITING) {
      if (roll(4) === 0) yield* meddle
      yield* send(roll(3) > 0)
    } else if (resumed++ < 2) {
      yield* memory.heal
      yield* job.resume({ jobId })
    } else break
  }
  yield* inspect
  return wrong.map((what) => `round ${round}: ${what}`)
})

it.effect(
  "late, repeated and reordered answers replace nothing that the user did not agree to",
  () =>
    Effect.gen(function* () {
      const tally = new Map<string, number>()
      const wrong: string[] = []
      for (let round = 0; round < 400; round++) {
        wrong.push(...(yield* quarrel(round, tally).pipe(Effect.provide(whole()))))
      }
      expect(wrong).toEqual([])
      for (const name of ["write", "stale", "fresh", "race"]) expect(tally.get(name), name).toBeGreaterThan(50)
    }),
  60_000
)

it.effect("counts each file whose copy has arrived, by the way it went, and once however often the job goes on", () => {
  const played = <A, E>(
    store: Map<JobId, Journal>,
    effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof whole>>>
  ) => {
    const heard: string[] = []
    return effect.pipe(
      Effect.provide(whole(store)),
      Effect.provideService(CurrentTrafficMeter, {
        request: () => {},
        file: (direction, size) => void heard.push(`${direction} ${size}`)
      }),
      Effect.map((result) => ({ heard: heard.sort(), result }))
    )
  }
  const moving = (target: RemoteId) =>
    Effect.gen(function* () {
      yield* seed(one, tree)
      yield* seed(two, {})
      yield* TestClock.adjust(60_000)
      yield* start(yield* plan(move(target)))
      return (yield* settle).state
    })
  return Effect.gen(function* () {
    // Between two remotes everything passes through here, in both directions. Folders are no files.
    expect(yield* played(new Map(), moving(two))).toEqual({
      heard: ["download 5", "download 5", "download 6", "upload 5", "upload 5", "upload 6"],
      result: JobState.SUCCEEDED
    })
    expect(yield* played(new Map(), moving(one))).toEqual({ heard: [], result: JobState.SUCCEEDED })

    const down = Effect.gen(function* () {
      yield* seed(one, tree)
      yield* start(yield* planPath(downloadPath))
      return (yield* settle).state
    })
    expect((yield* played(new Map(), down)).heard).toEqual(["download 5", "download 5", "download 6"])

    // One file fails, and is counted when the user goes on and it arrives.
    const again = Effect.gen(function* () {
      const disk = yield* DiskMemory
      yield* seed(one, {})
      yield* disk.plant("/Users/h/web/a.txt", text("first"))
      yield* disk.plant("/Users/h/web/b.txt", text("second"))
      const memory = yield* S3Memory
      yield* memory.fail({
        after: 1,
        operation: ["putObject"],
        applied: false,
        count: 1,
        reason: ProviderReason.ACCESS_DENIED
      })
      yield* start(yield* planPath(uploadPath("/Users/h/web")))
      const failed = (yield* settle).state
      yield* Effect.flatMap(JobUsecase, (job) => job.resume({ jobId }))
      return [failed, (yield* settle).state]
    })
    expect(yield* played(new Map(), again)).toEqual({
      heard: ["upload 5", "upload 6"],
      result: [JobState.FAILED, JobState.SUCCEEDED]
    })
  })
})

const listingBy = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const folderView = (prefix: string) =>
  ListingTarget.cases.Folder.make({ location: { remoteId: one, bucket, prefix: FolderPrefix.make(prefix) } })
const viewing = Effect.fnUntraced(function* (prefix: string) {
  const listing = yield* ListingUsecase
  const opened = yield* listing.open({ target: folderView(prefix), arrangement: listingBy })
  const state = yield* Queue.unbounded<Listing>()
  const fiber = yield* Effect.forkChild(
    Stream.runForEach(listing.watch({ listingId: opened.listingId }), (value) => Queue.offer(state, value))
  )
  const until = (test: (value: Listing) => boolean) =>
    Effect.gen(function* () {
      for (;;) {
        const value = yield* Queue.take(state)
        if (test(value)) return value
      }
    })
  const ready = yield* until((value) => value.phase === ListingPhase.COMPLETE)
  return { listingId: opened.listingId, fiber, until, ready }
})
const listCalls = Effect.flatMap(S3Memory, (memory) =>
  Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "listObject").length)
)
const pair = JobRequest.cases.Copy.make({
  source: {
    remoteId: one,
    bucket,
    selection: { _tag: "Pick", key: [ObjectKey.make("src/1.txt"), ObjectKey.make("src/2.txt")] }
  },
  target: { remoteId: one, bucket, prefix: FolderPrefix.make("to/") }
})
const pairMove = JobRequest.cases.Move.make({
  source: {
    remoteId: one,
    bucket,
    selection: { _tag: "Pick", key: [ObjectKey.make("src/1.txt"), ObjectKey.make("src/2.txt")] }
  },
  target: { remoteId: one, bucket, prefix: FolderPrefix.make("to/") }
})
const waitFor = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 200; turn++) {
      const value = yield* check
      if (done(value)) return value
      yield* Effect.yieldNow
    }
    return yield* Effect.die("The condition never became true.")
  })

it.effect(
  "a running job coalesces listing refreshes and forces the final one",
  () =>
    Effect.gen(function* () {
      const store = new Map<JobId, Journal>()
      yield* Effect.gen(function* () {
        const cache = yield* CacheRepository
        yield* seed(one, { "src/1.txt": "one", "src/2.txt": "two" })
        yield* seed(two, {})
        const view = yield* viewing("to/")
        const [held, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
        yield* interfere("copyObject", 1, Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        yield* start(yield* plan(pair))
        yield* Deferred.await(held)
        yield* waitFor(content(one), (all) => Object.keys(all).filter((key) => key.startsWith("to/")).length === 1)
        const before = yield* listCalls
        yield* TestClock.adjust(14_000)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        expect(yield* listCalls).toBe(before)
        yield* TestClock.adjust(2_000)
        const mid = yield* view.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 1)
        expect(mid.rowCount).toBe(1)
        expect(yield* listCalls).toBe(before + 1)
        yield* Deferred.succeed(release, undefined)
        expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
        const done = yield* view.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 2)
        expect(done.rowCount).toBe(2)
        expect(yield* listCalls).toBe(before + 2)
        const owner = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(one))
        const copy = yield* cache.listing.read(owner, [bucket, "to/"])
        expect(Option.isSome(copy)).toBe(true)
        if (Option.isSome(copy)) expect(copy.value.row.length).toBe(2)
        yield* Fiber.interrupt(view.fiber)
        yield* Effect.flatMap(ListingUsecase, ({ close }) => close({ listingId: view.listingId }))
      }).pipe(Effect.provide(whole(store)))
    }),
  30_000
)

it.effect(
  "a manual listing refresh is immediate while a running job has changes waiting",
  () =>
    Effect.gen(function* () {
      const store = new Map<JobId, Journal>()
      yield* Effect.gen(function* () {
        const listing = yield* ListingUsecase
        yield* seed(one, { "src/1.txt": "one", "src/2.txt": "two" })
        yield* seed(two, {})
        const view = yield* viewing("to/")
        const [held, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
        yield* interfere("copyObject", 1, Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        yield* start(yield* plan(pair))
        yield* Deferred.await(held)
        yield* waitFor(content(one), (all) => Object.keys(all).filter((key) => key.startsWith("to/")).length === 1)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        const before = yield* listCalls
        // No TestClock adjustment: a manual refresh does not wait for the job's quiet window.
        yield* listing.refresh({ listingId: view.listingId })
        expect(yield* listCalls).toBe(before + 1)
        const refreshed = yield* view.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 1)
        expect(refreshed.rowCount).toBe(1)
        yield* Deferred.succeed(release, undefined)
        expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
        yield* Fiber.interrupt(view.fiber)
      }).pipe(Effect.provide(whole(store)))
    }),
  30_000
)

it.effect(
  "cancel and resume refresh every watched folder at the end",
  () =>
    Effect.gen(function* () {
      const store = new Map<JobId, Journal>()
      yield* Effect.gen(function* () {
        const listing = yield* ListingUsecase
        const job = yield* JobUsecase
        yield* seed(one, { "src/1.txt": "one", "src/2.txt": "two" })
        yield* seed(two, {})
        const source = yield* viewing("src/")
        const target = yield* viewing("to/")
        expect(source.ready.rowCount).toBe(2)
        expect(target.ready.rowCount).toBe(0)
        const [held, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
        yield* interfere("copyObject", 1, Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        yield* start(yield* plan(pairMove))
        yield* Deferred.await(held)
        yield* waitFor(content(one), (all) => Object.keys(all).filter((key) => key.startsWith("to/")).length === 1)
        const cancelling = yield* Effect.forkChild(job.cancel({ jobId }), { startImmediately: true })
        yield* Effect.yieldNow
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(cancelling)
        expect((yield* job.list())[0]).toMatchObject({ state: JobState.CANCELED })
        // The final refresh after the interruption shows the provider now, without waiting for any quiet window.
        const midTarget = yield* target.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount >= 1)
        const moved = Object.keys(yield* content(one)).filter((key) => key.startsWith("to/"))
        expect(midTarget.rowCount).toBe(moved.length)
        yield* job.resume({ jobId })
        for (let round = 0; round < 4; round++) {
          const current = yield* settle
          if (current.state === JobState.SUCCEEDED) break
          if (current.state === JobState.WAITING && current.conflict) {
            yield* job.resolve(reply(current.conflict, ConflictChoice.REPLACE, true))
          }
        }
        expect((yield* settle).state).toBe(JobState.SUCCEEDED)
        const doneTarget = yield* target.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 2)
        expect(doneTarget.rowCount).toBe(2)
        const doneSource = yield* source.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 0)
        expect(doneSource.rowCount).toBe(0)
        expect(Object.keys(yield* content(one)).filter((key) => key.startsWith("src/"))).toEqual([])
        yield* Fiber.interruptAll([source.fiber, target.fiber])
        yield* listing.close({ listingId: source.listingId })
        yield* listing.close({ listingId: target.listingId })
      }).pipe(Effect.provide(whole(store)))
    }),
  30_000
)

it.effect(
  "concurrent jobs coalesce their listing refreshes without losing the final one",
  () =>
    Effect.gen(function* () {
      const store = new Map<JobId, Journal>()
      yield* Effect.gen(function* () {
        const job = yield* JobUsecase
        const otherJob = JobId.make("22222222-2222-4222-8222-222222222222")
        const plans = (id: JobId, request: JobRequest) =>
          Effect.gen(function* () {
            const event = yield* Stream.runCollect(job.plan({ jobId: id, request }))
            const last = event.at(-1)
            if (last?._tag !== "Ready") return yield* Effect.die("The plan never became ready.")
            return last.plan
          })
        const first = JobRequest.cases.Copy.make({
          source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a/1.txt")] } },
          target: { remoteId: one, bucket, prefix: FolderPrefix.make("to-a/") }
        })
        const second = JobRequest.cases.Copy.make({
          source: { remoteId: one, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("b/1.txt")] } },
          target: { remoteId: one, bucket, prefix: FolderPrefix.make("to-b/") }
        })
        yield* seed(one, { "a/1.txt": "one", "b/1.txt": "two" })
        yield* seed(two, {})
        const [left, right] = [yield* viewing("to-a/"), yield* viewing("to-b/")]
        const [firstPlan, secondPlan] = [yield* plans(jobId, first), yield* plans(otherJob, second)]
        yield* job.start({ jobId, count: firstPlan.count, conflict: ConflictPolicy.ASK })
        yield* job.start({ jobId: otherJob, count: secondPlan.count, conflict: ConflictPolicy.ASK })
        const done = new Set<JobId>()
        for (let turn = 0; turn < 200 && done.size < 2; turn++) {
          for (const found of yield* job.list()) {
            if (found.state === JobState.SUCCEEDED) done.add(found.jobId)
            else expect(found.state).not.toBe(JobState.FAILED)
          }
          yield* Effect.yieldNow
          yield* TestClock.adjust(200)
        }
        expect(done.size).toBe(2)
        const [a, b] = [
          yield* left.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 1),
          yield* right.until((value) => value.phase === ListingPhase.COMPLETE && value.rowCount === 1)
        ]
        expect([a.rowCount, b.rowCount]).toEqual([1, 1])
        yield* Fiber.interruptAll([left.fiber, right.fiber])
      }).pipe(Effect.provide(whole(store)))
    }),
  30_000
)

check("a throttled write is checked and sent once more with an intent for each send", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, { "a.txt": "first" })
    yield* TestClock.adjust(60_000)
    const ready = yield* plan(single)
    yield* memory.fail({ after: 0, count: 1, operation: ["copyObject"], reason: ProviderReason.THROTTLED })
    const before = (yield* memory.call).length
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.SUCCEEDED })
    expect((yield* memory.call).slice(before).filter(({ operation }) => operation === "copyObject")).toHaveLength(2)
    const lines = entryOf(store)
    // Two intents for the two copy sends, and one for the delete that follows the verified copy.
    expect(lines.filter(({ _tag }) => _tag === "Intent")).toHaveLength(3)
    // A 503 does not prove the write did not happen, so it is answered with doubt, not refused.
    expect(lines.filter(({ _tag }) => _tag === "Answered")).toHaveLength(1)
    expect(lines.filter(({ _tag }) => _tag === "Refused")).toHaveLength(0)
    expect(lines.filter(({ _tag }) => _tag === "Done")).toHaveLength(2)
  })
)

check("a denied write is sent once and leaves one intent", (store) =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, { "a.txt": "first" })
    yield* TestClock.adjust(60_000)
    const ready = yield* plan(single)
    yield* memory.fail({ after: 0, operation: ["copyObject"], reason: ProviderReason.ACCESS_DENIED })
    const before = (yield* memory.call).length
    yield* start(ready)
    expect(yield* settle).toMatchObject({ state: JobState.FAILED })
    expect((yield* memory.call).slice(before).filter(({ operation }) => operation === "copyObject")).toHaveLength(1)
    expect(entryOf(store).filter(({ _tag }) => _tag === "Intent")).toHaveLength(1)
  })
)
