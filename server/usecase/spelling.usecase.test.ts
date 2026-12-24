import { expect, it } from "@effect/vitest"
import { Effect, Layer, DateTime, Option, Redacted, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictChoice, ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, EncodeKey, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3Memory } from "../adapter/s3.memory.adapter"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { GiftAbsentLayer } from "../repository/gift.repository"
import { JobMemoryLayer } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { PathAbsentLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { JobUsecase, JobUsecaseLayer } from "./job.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "./listing.usecase"
import { ObjectUsecase, ObjectUsecaseLayer } from "./object.usecase"
import { PreviewUsecase, PreviewUsecaseLayer } from "./preview.usecase"

const [r2, twin, garage] = [
  RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22"),
  RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d33")
]
const endpoint = {
  [r2]: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  [twin]: "https://r2-proxy.test",
  [garage]: "https://garage.test"
}
const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const [composed, decomposed] = ["caf\u00e9", "cafe\u0301"]
const key = (text: string) => ObjectKey.make(EncodeKey(text))

const setting = (id: RemoteId, provider: Provider) => ({
  setting: {
    id,
    name: id,
    provider,
    endpoint: endpoint[id] ?? "",
    region: "auto",
    addressing: Addressing.PATH,
    bucket: []
  },
  credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
})
const world = Layer.mergeAll(JobUsecaseLayer, ObjectUsecaseLayer, PreviewUsecaseLayer).pipe(
  Layer.provideMerge(ListingUsecaseLayer),
  Layer.provideMerge(
    Layer.mergeAll(
      CacheMemoryRepositoryLayer,
      RemoteMemoryFrom({
        // The first is R2 by its host alone, the second by its setting alone.
        remote: [setting(r2, Provider.CUSTOM), setting(twin, Provider.CLOUDFLARE_R2), setting(garage, Provider.GARAGE)]
      }),
      ObjectMemoryLayer,
      JobMemoryLayer,
      PathAbsentLayer,
      GiftAbsentLayer,
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
      DateTime.layerCurrentZoneNamed("Asia/Bangkok")
    )
  )
)

const seed = Effect.fnUntraced(function* (remoteId: RemoteId, object: Readonly<Record<string, string>>) {
  const memory = yield* S3Memory
  yield* memory.configure(endpoint[r2] ?? "", { foldKey: true })
  yield* memory.alias(endpoint[twin] ?? "", endpoint[r2] ?? "")
  const entry = Object.entries(object).map(([name, body]) => ({ key: key(name), byte: new TextEncoder().encode(body) }))
  yield* memory.seed(endpoint[remoteId] ?? "", bucket, entry)
})
const content = Effect.fnUntraced(function* (remoteId: RemoteId) {
  const memory = yield* S3Memory
  const place = endpoint[remoteId] ?? ""
  const result: Record<string, string> = {}
  for (const one of yield* memory.key(place, bucket)) {
    const found = yield* memory.object(place, { bucket, key: one })
    if (Option.isSome(found)) result[decodeURIComponent(one)] = new TextDecoder().decode(found.value.byte)
  }
  return result
})
const pick = (remoteId: RemoteId, ...name: ReadonlyArray<string>) => ({
  remoteId,
  bucket,
  selection: { _tag: "Pick", key: name.map(key) } as const
})
const to = (remoteId: RemoteId, folder: string) => ({ remoteId, bucket, prefix: FolderPrefix.make(EncodeKey(folder)) })

/** How the running job ends, or that it waits for an answer. */
const settled = Effect.gen(function* () {
  const job = yield* JobUsecase
  for (let turn = 0; turn < 5_000; turn++) {
    const [found] = yield* job.list()
    if (found && found.state !== JobState.QUEUED && found.state !== JobState.RUNNING)
      return `${found.state}: ${found.detail}`
    yield* Effect.yieldNow
    yield* TestClock.adjust(1)
  }
  return expect.fail("The job never settled.")
})

/** Plans and runs a job, and says how it ended. */
const perform = Effect.fnUntraced(function* (request: JobRequest, conflict: ConflictPolicy = ConflictPolicy.REPLACE) {
  const job = yield* JobUsecase
  yield* Effect.ignore(job.dismiss({ jobId }))
  const event = yield* Effect.result(Stream.runLast(job.plan({ jobId, request })))
  if (event._tag === "Failure")
    return `refused: ${"detail" in event.failure ? event.failure.detail : event.failure._tag}`
  if (Option.isNone(event.success) || event.success.value._tag !== "Ready") return expect.fail("no plan")
  yield* job.start({ jobId, count: event.success.value.plan.count, conflict })
  return yield* settled
})
const within = (name: string, body: Effect.Effect<void, unknown, Layer.Success<typeof world>>) =>
  it.effect(name, () => body.pipe(Effect.orDie, Effect.provide(Layer.fresh(world))))

const policy = Object.values(ConflictPolicy)

within(
  "refuses to rename an object or a folder on R2 to its other spelling, which would be the same object",
  Effect.gen(function* () {
    // Written just now: an object copied onto itself then keeps its time, and a delete would find nothing suspicious.
    yield* seed(r2, { [`${composed}.txt`]: "only copy", [`${composed}/a.txt`]: "one", [`${decomposed}/b.txt`]: "two" })
    const before = yield* content(r2)
    for (const conflict of policy) {
      for (const [from, name] of [
        [`${composed}.txt`, `${decomposed}.txt`],
        [`${decomposed}.txt`, `${composed}.txt`],
        [`${composed}/`, decomposed],
        [`${decomposed}/`, composed]
      ] as const) {
        const source = { remoteId: r2, bucket, key: key(from) }
        const request = JobRequest.cases.Rename.make({ source, name: EntryName.make(name) })
        expect(yield* perform(request, conflict)).toMatch(/^refused: .* is already there\.$/)
      }
    }
    expect(yield* content(r2)).toEqual(before)
  })
)

within(
  "keeps the only copy when a move between two remotes of one R2 bucket meets its other spelling",
  Effect.gen(function* () {
    yield* seed(r2, { [`${composed}/a.txt`]: "only copy" })
    for (const conflict of policy) {
      for (const [from, target] of [
        [r2, twin],
        [twin, r2]
      ] as const) {
        const source = pick(from, `${composed}/a.txt`)
        const end = yield* perform(
          JobRequest.cases.Move.make({ source, target: to(target, `${decomposed}/`) }),
          conflict
        )
        expect(end).toMatch(/^refused: /)
        expect(Object.values(yield* content(r2))).toEqual(["only copy"])
      }
    }
  })
)

within(
  "refuses to bring two spellings to R2, where one would take the place of the other",
  Effect.gen(function* () {
    const file = { [`in/${composed}.txt`]: "first", [`in/${decomposed}.txt`]: "second" }
    yield* seed(garage, file)
    yield* seed(r2, {})
    for (const make of [JobRequest.cases.Copy.make, JobRequest.cases.Move.make]) {
      const end = yield* perform(make({ source: pick(garage, "in/"), target: to(r2, "") }))
      expect(end).toContain("differ only in how an accent is stored")
    }
    expect(yield* content(garage)).toEqual(file)
    expect(yield* content(r2)).toEqual({})
    // Elsewhere they are two objects, and one can become the other's name once that is free.
    expect(
      yield* perform(JobRequest.cases.Copy.make({ source: pick(garage, "in/"), target: to(garage, "out/") }))
    ).toMatch(/^succeeded/)
    expect(yield* content(garage)).toMatchObject({
      [`out/in/${composed}.txt`]: "first",
      [`out/in/${decomposed}.txt`]: "second"
    })
  })
)

for (const [count, conflict] of [
  [1, ConflictPolicy.ASK],
  [1, ConflictPolicy.SKIP],
  [101, ConflictPolicy.ASK],
  [101, ConflictPolicy.SKIP]
] as const) {
  within(
    `a copy of ${count} to R2 does not replace the other spelling unasked with ${conflict}`,
    Effect.gen(function* () {
      const other = Array.from({ length: count - 1 }, (_, index) => [`${composed}/${index}.txt`, "new"])
      yield* seed(garage, { [`${composed}/${composed}.txt`]: "new", ...Object.fromEntries(other) })
      yield* seed(r2, { [`${decomposed}/${decomposed}.txt`]: "old" })
      // Copies must be younger than their sources, as they are in real life.
      yield* TestClock.adjust(60_000)
      const request = JobRequest.cases.Move.make({ source: pick(garage, `${composed}/`), target: to(r2, "") })
      const job = yield* JobUsecase
      const event = yield* Stream.runLast(job.plan({ jobId, request })).pipe(Effect.flatMap(Effect.fromOption))
      expect(event).toMatchObject({ _tag: "Ready", plan: { count, conflictCount: 1 } })
      yield* job.dismiss({ jobId })

      const end = yield* perform(request, conflict)
      if (conflict === ConflictPolicy.ASK) {
        expect(end).toMatch(/^waiting/)
        const [question] = (yield* job.list()).flatMap((one) => (one.conflict ? [one.conflict] : []))
        if (!question) return expect.fail("no question")
        expect(question.name).toBe(`${composed}/${composed}.txt`)
        // Nothing is replaced as long as nobody answers.
        yield* TestClock.adjust(60_000)
        expect((yield* content(r2))[`${decomposed}/${decomposed}.txt`]).toBe("old")
        const { questionId } = question
        yield* job.resolve({ jobId, resolution: { questionId, choice: ConflictChoice.SKIP, everyItem: false } })
        yield* settled
      } else expect(end).toMatch(/^succeeded/)
      expect(yield* content(garage)).toEqual({ [`${composed}/${composed}.txt`]: "new" })
      expect((yield* content(r2))[`${decomposed}/${decomposed}.txt`]).toBe("old")
    })
  )
}

within(
  "keeps the names of a folder whose objects are listed under another spelling than asked for",
  Effect.gen(function* () {
    yield* seed(garage, {})
    yield* seed(r2, { [`${composed}/x/a.txt`]: "one", [`${decomposed}/b.txt`]: "two", [`${decomposed}/`]: "" })
    for (const [from, folder] of [
      [composed, "first"],
      [decomposed, "second"]
    ] as const) {
      // Both spellings chosen are still one folder.
      const source = pick(r2, `${from}/`, `${composed}/`, `${decomposed}/`)
      expect(yield* perform(JobRequest.cases.Copy.make({ source, target: to(garage, `${folder}/`) }))).toMatch(
        /^succeeded/
      )
    }
    const copy = yield* content(garage)
    const name = (folder: string) =>
      Object.keys(copy)
        .filter((one) => one.startsWith(folder))
        .map((one) => one.normalize("NFC"))
        .sort()
    expect(name("first/")).toEqual([`first/${composed}/`, `first/${composed}/b.txt`, `first/${composed}/x/a.txt`])
    expect(name("second/")).toEqual([`second/${composed}/`, `second/${composed}/b.txt`, `second/${composed}/x/a.txt`])
    const source = { remoteId: r2, bucket, key: key(`${composed}/`) }
    expect(yield* perform(JobRequest.cases.Rename.make({ source, name: EntryName.make("plain") }))).toMatch(
      /^succeeded/
    )
    expect(yield* content(r2)).toEqual({ "plain/": "", "plain/b.txt": "two", "plain/x/a.txt": "one" })
  })
)

within(
  "lists, shows and refreshes an R2 folder under either spelling",
  Effect.gen(function* () {
    yield* seed(r2, { [`${decomposed}/`]: "", [`${decomposed}/a.txt`]: "one" })
    const [listing, object, preview] = [yield* ListingUsecase, yield* ObjectUsecase, yield* PreviewUsecase]
    const { listingId } = yield* listing.open({
      target: { _tag: "Folder", location: to(r2, `${composed}/`) },
      arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
    })
    const shown = yield* listing.watch({ listingId }).pipe(
      Stream.takeUntil(({ complete }) => complete),
      Stream.runLast,
      Effect.flatMap(Effect.fromOption)
    )
    const { row } = yield* listing.window({ listingId, revision: shown.revision, offset: 0, limit: 10 })
    expect(row.map(({ name }) => name)).toEqual(["a.txt"])
    // The user works with the row as it was listed, and with the folder as it was opened.
    for (const folder of [composed, decomposed]) {
      const ref = (name: string) => ({ remoteId: r2, bucket, key: key(`${folder}/${name}`) })
      expect(yield* object.stat(ref(""))).toMatchObject({ _tag: "Folder", marker: true })
      expect(yield* object.stat(ref("a.txt"))).toMatchObject({ size: 3 })
      expect(yield* preview.describe(ref("a.txt"))).toMatchObject({ size: 3, name: "a.txt" })
      // Another file appears, and the listing hears of it under the spelling that the job used.
      yield* seed(r2, { [`${folder}/${folder}.txt`]: folder })
      yield* listing.invalidate(to(r2, `${folder}/`))
      yield* listing.watch({ listingId }).pipe(
        Stream.takeUntil(
          ({ failure, phase, rowCount }) => failure === null && phase === ListingPhase.COMPLETE && rowCount === 2
        ),
        Stream.runDrain
      )
    }
  })
)

within(
  "keeps the only copy even where nobody said that the server is R2",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.configure(endpoint[garage] ?? "", { foldKey: true })
    yield* seed(garage, { [`${composed}.txt`]: "only copy" })
    const source = { remoteId: garage, bucket, key: key(`${composed}.txt`) }
    const end = yield* perform(JobRequest.cases.Rename.make({ source, name: EntryName.make(`${decomposed}.txt`) }))
    expect(end).toContain("the original stayed")
    expect(Object.values(yield* content(garage))).toEqual(["only copy"])
  })
)
