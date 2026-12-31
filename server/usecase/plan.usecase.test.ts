import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Layer, Redacted, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { JobReason, ProviderReason } from "@/shared/config/error.config"
import { HostName } from "@/shared/config/host.config"
import { JobKind, JobLimit, JobNotice, JobState } from "@/shared/config/job.config"
import { GroupField, ListingLimit, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, JobRequest, PathRequest, type PlanEvent } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import type { Selection } from "@/shared/dto/object.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DiskMemory, DiskMemoryFrom } from "../adapter/disk.memory.adapter"
import { S3Memory, type S3Seed } from "../adapter/s3.memory.adapter"
import type { Journal } from "../entity/job.entity"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { JobMemoryFrom } from "../repository/job.memory.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { ObjectRepository } from "../repository/object.repository"
import { PathLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { JobUsecase, JobUsecaseLayer } from "./job.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "./listing.usecase"
import { CommonPrefix } from "./plan.usecase"

const one = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const two = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22")
const alias = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d33")
const endpoint = { [one]: "https://one.test", [two]: "https://two.test", [alias]: "https://alias.test" }
const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const other = JobId.make("22222222-2222-4222-8222-222222222222")
const third = JobId.make("33333333-3333-4333-8333-333333333333")

const remote = [one, two, alias].map((id) => ({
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
const store = new Map<JobId, Journal>()
const layerOn = (host: HostName) =>
  JobUsecaseLayer.pipe(
    Layer.provideMerge(ListingUsecaseLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        CacheMemoryRepositoryLayer,
        RemoteMemoryFrom({ remote }),
        ObjectMemoryLayer,
        JobMemoryFrom(store),
        PathLayer.pipe(Layer.provideMerge(DiskMemoryFrom(host))),
        SecureRandom.layerWebCrypto,
        Digest.layerWebCrypto,
        DateTime.layerCurrentZoneNamed("Asia/Bangkok")
      )
    )
  )
const check = (
  name: string,
  body: Effect.Effect<void, unknown, Layer.Success<ReturnType<typeof layerOn>>>,
  host: HostName = HostName.POSIX
) =>
  it.effect(name, () =>
    Effect.suspend(() => {
      store.clear()
      return Effect.andThen(Effect.andThen(seed(one, []), seed(two, [])), body).pipe(Effect.provide(layerOn(host)))
    })
  )

const seed = (remoteId: RemoteId, object: ReadonlyArray<string | S3Seed>) =>
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint[remoteId] ?? "",
      bucket,
      object.map((item) =>
        typeof item === "string"
          ? { key: ObjectKey.make(item), byte: new TextEncoder().encode(item.endsWith("/") ? "" : item) }
          : item
      )
    )
  )
const pick = (...key: ReadonlyArray<string>): Selection => ({
  _tag: "Pick",
  key: key.map((name) => ObjectKey.make(name))
})
const from = (selection: Selection) => ({ remoteId: one, bucket, selection })
const at = (prefix: string, remoteId = one) => ({ remoteId, bucket, prefix: FolderPrefix.make(prefix) })
const copy = (selection: Selection, prefix: string, remoteId = one) =>
  JobRequest.cases.Copy.make({ source: from(selection), target: at(prefix, remoteId) })
const move = (selection: Selection, prefix: string, remoteId = one) =>
  JobRequest.cases.Move.make({ source: from(selection), target: at(prefix, remoteId) })
const rename = (key: string, name: string) =>
  JobRequest.cases.Rename.make({
    source: { remoteId: one, bucket, key: ObjectKey.make(key) },
    name: EntryName.make(name)
  })
const remove = (selection: Selection) => JobRequest.cases.Delete.make({ source: from(selection) })

const openFolder = Effect.flatMap(ListingUsecase, (listing) =>
  listing.open({
    target: ListingTarget.cases.Folder.make({ location: at("a/") }),
    arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
  })
)

const last = (event: ReadonlyArray<PlanEvent>) => {
  const ready = event.at(-1)
  return ready?._tag === "Ready" ? Effect.succeed(ready.plan) : Effect.die("The plan never became ready.")
}
const plan = (request: JobRequest, id = jobId) =>
  Effect.flatMap(JobUsecase, (job) => Stream.runCollect(job.plan({ jobId: id, request }))).pipe(Effect.flatMap(last))
const planPath = (request: PathRequest, id = jobId) =>
  Effect.flatMap(JobUsecase, (job) => Stream.runCollect(job.planPath({ jobId: id, request }))).pipe(
    Effect.flatMap(last)
  )
/** The frozen items: from, to, and whether something is in the way. */
const manifest = (id = jobId) =>
  (store.get(id)?.entry ?? []).flatMap((line) => {
    if (line._tag !== "Item") return []
    const [source, target] = [line.source, line.target].map((place) =>
      place?._tag === "Remote" ? place.ref.key : place ? `${place.directory}|${place.name}` : null
    )
    return [`${source} > ${target}${line.existing ? " !" : ""}`]
  })
/** The job once it neither runs nor is about to, or after a long time in the queue. */
const settled = Effect.fnUntraced(function* (id: JobId) {
  const job = yield* JobUsecase
  for (let turn = 0; ; turn++) {
    const found = (yield* job.list()).find((one) => one.jobId === id)
    if (!found) return yield* Effect.die("The job is not there.")
    if (found.state !== JobState.RUNNING && (found.state !== JobState.QUEUED || turn > 200)) return found
    yield* Effect.yieldNow
    yield* TestClock.adjust(200)
  }
})
const refuse = (request: JobRequest, reason: JobReason) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(plan(request))).toMatchObject({ _tag: "JobRejected", reason })
    expect(store.size).toBe(0)
  })

it("finds the longest shared start of keys", () => {
  expect(CommonPrefix([])).toBe("")
  expect(CommonPrefix(["a/b/1", "a/b/2"])).toBe("a/b/")
  expect(CommonPrefix(["%E0%B8%81", "%E0%B8%82"])).toBe("%E0%B8")
})

check(
  "a folder is planned with everything in it, markers last and inner ones first",
  Effect.gen(function* () {
    yield* seed(one, ["a/", "a/b/", "a/b/1", "a/2", "ab"])
    const ready = yield* plan(copy(pick("a/", "a/2"), "to/"))
    expect(manifest()).toEqual(["a/2 > to/a/2", "a/b/1 > to/a/b/1", "a/b/ > to/a/b/", "a/ > to/a/"])
    expect(ready).toMatchObject({ kind: JobKind.COPY, count: 4, size: 8, label: "a", conflictCount: 0 })
    expect(ready.expires.epoch).toBe(JobLimit.PLAN_MILLIS)
  })
)

check(
  "a rename keeps the place and renames a folder's whole content",
  Effect.gen(function* () {
    yield* seed(one, ["x/a/1", "x/a/b/2"])
    expect(yield* plan(rename("x/a/", "ใหม่"))).toMatchObject({ kind: JobKind.RENAME, label: "a" })
    const next = "x/%E0%B9%83%E0%B8%AB%E0%B8%A1%E0%B9%88/"
    expect(manifest()).toEqual([`x/a/1 > ${next}1`, `x/a/b/2 > ${next}b/2`])
  })
)

check(
  "a plan reads every page of the provider, past any listing's cap, and shows its progress",
  Effect.gen(function* () {
    const count = 3_500
    yield* seed(
      one,
      Array.from({ length: count }, (_, index) => ({ key: ObjectKey.make(`a/${index}`), size: 1 }))
    )
    // A view of the same folder that has loaded one page only.
    const view = yield* openFolder
    expect(view.loadedCount).toBeLessThan(count)
    const job = yield* JobUsecase
    const event = yield* Stream.runCollect(job.plan({ jobId, request: move(pick("a/"), "to/") }))
    expect(event.slice(0, 3)).toEqual([1_000, 2_000, 3_000].map((size) => ({ _tag: "Counting", count: size, size })))
    expect(yield* last(event)).toMatchObject({ count, size: count })
    expect(ListingLimit.PAGE).toBeLessThan(count)
  })
)

check(
  "refuses what would destroy its own source",
  Effect.gen(function* () {
    yield* seed(one, ["a/1", "a/b/2", "b/1", "1"])
    yield* refuse(copy(pick("a/"), "a/b/"), JobReason.SELF_NESTING)
    yield* refuse(move(pick("a/"), "a/"), JobReason.SELF_NESTING)
    yield* refuse(move(pick("a/"), ""), JobReason.SAME_OBJECT)
    yield* refuse(move(pick("a/1"), "a/"), JobReason.SAME_OBJECT)
    yield* refuse(rename("a/", "a"), JobReason.SAME_OBJECT)
    yield* refuse(copy(pick("a/1", "b/1"), "to/"), JobReason.DUPLICATE_TARGET)
    yield* refuse(rename("1", "x".repeat(1_025)), JobReason.KEY_TOO_LONG)
  })
)

check(
  "sees one bucket behind two remotes",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* memory.alias("https://alias.test", "https://one.test")
    yield* seed(one, ["a/1", "a/b/2"])
    yield* refuse(move(pick("a/"), "", alias), JobReason.SAME_OBJECT)
    yield* refuse(move(pick("a/1"), "a/", alias), JobReason.SAME_OBJECT)
    yield* refuse(copy(pick("a/"), "a/b/", alias), JobReason.SELF_NESTING)
    // Even when the first object proves nothing, an equal one further on does.
    yield* seed(two, [{ key: ObjectKey.make("a/1"), size: 9 }, "a/b/2"])
    yield* refuse(move(pick("a/"), "", two), JobReason.SAME_OBJECT)
    // The same names on a server of its own are no reason to refuse.
    yield* TestClock.adjust(60_000)
    yield* seed(two, ["a/1"])
    expect(yield* plan(move(pick("a/1"), "a/", two))).toMatchObject({ conflictCount: 1 })
  })
)

check(
  "refuses a folder whose listing names something outside it",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, ["a/1", "b/2"])
    yield* memory.configure(endpoint[one] ?? "", { prefixIgnored: true })
    for (const request of [remove(pick("a/")), move(pick("a/"), "to/"), copy(pick("a/"), "to/")]) {
      expect(yield* Effect.flip(plan(request))).toMatchObject({
        _tag: "ProviderError",
        reason: ProviderReason.PROTOCOL
      })
    }
    expect(store.size).toBe(0)
    expect(yield* memory.key(endpoint[one] ?? "", bucket)).toEqual(["a/1", "b/2"])
  })
)

check(
  "names what is missing, unaddressable or empty",
  Effect.gen(function* () {
    yield* seed(one, ["a/1", "a/../2", "b/./3"])
    expect(yield* Effect.flip(plan(copy(pick("nothing"), "to/")))).toMatchObject({ _tag: "ObjectNotFound" })
    expect(yield* Effect.flip(plan(copy(pick("nothing/"), "to/")))).toMatchObject({ _tag: "ObjectNotFound" })
    expect(yield* Effect.flip(plan(copy(pick("a/../2"), "to/")))).toMatchObject({ _tag: "ObjectUnaddressable" })
    expect(yield* Effect.flip(plan(copy(pick("a/1"), "x/../")))).toMatchObject({ _tag: "ObjectUnaddressable" })
    yield* refuse(remove(pick("b/")), JobReason.EMPTY)
    const ready = yield* plan(remove(pick("a/")))
    expect(ready.count).toBe(1)
    expect(ready.notice).toContain(JobNotice.UNADDRESSABLE)
  })
)

check(
  "a selection of everything is frozen, minus what was deselected or has gone",
  Effect.gen(function* () {
    yield* seed(
      one,
      Array.from({ length: 150 }, (_, index) => `a/${index}`)
    )
    const listing = yield* ListingUsecase
    const { listingId, revision } = yield* openFolder
    const { manifestId } = yield* listing.freeze({ listingId, revision, range: null })
    yield* seed(one, ["a/later"])
    const selection: Selection = { _tag: "Manifest", manifestId, except: [ObjectKey.make("a/7")] }
    expect(yield* plan(copy(selection, "to/"))).toMatchObject({ count: 149, label: "149 items" })
    expect(manifest()).not.toContain("a/later > to/later")
    expect(manifest()).not.toContain("a/7 > to/7")
  })
)

check(
  "names what the plan holds, and not what has gone since it was chosen",
  Effect.gen(function* () {
    const name = Array.from({ length: 1_000 }, (_, index) => `a/${String(index).padStart(4, "0")}`)
    yield* seed(one, name)
    const listing = yield* ListingUsecase
    const { listingId, revision } = yield* openFolder
    const { count, manifestId } = yield* listing.freeze({ listingId, revision, range: null })
    expect(count).toBe(1_000)
    const object = yield* ObjectRepository
    const connection = yield* Effect.flatMap(RemoteRepository, (repository) => repository.connect(one))
    for (const text of name.slice(0, 3)) {
      const key = ObjectKey.make(text)
      const version = yield* Effect.flatMap(object.head(connection, { bucket, key }), Effect.fromOption)
      yield* object.remove(connection, { bucket, key, version })
    }
    const selection: Selection = { _tag: "Manifest", manifestId, except: [ObjectKey.make("a/0004")] }
    const ready = yield* plan(remove(selection))
    expect(ready).toMatchObject({ count: 996, label: "996 items", rootCount: 996, root: ["0003", "0005", "0006"] })
    // The same id is the same plan, read again from its record.
    expect(yield* plan(remove(selection))).toEqual(ready)
  })
)

check(
  "names a folder as one, in the order things were chosen",
  Effect.gen(function* () {
    yield* seed(one, ["b%20c/1", "b%20c/2", "a", "x/2"])
    expect(yield* plan(remove(pick("b%20c/", "b%20c/1", "a")))).toMatchObject({
      count: 3,
      rootCount: 2,
      root: ["b c", "a"]
    })
    yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
    expect(yield* plan(rename("b%20c/", "d"))).toMatchObject({ count: 2, rootCount: 1, root: ["b c"] })
    yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
    expect(yield* planPath(download(pick("a")))).toMatchObject({ rootCount: 1, root: ["a"] })
  })
)

check(
  "shows conflicts, and an existing folder is none",
  Effect.gen(function* () {
    yield* seed(one, ["a/", "a/1", "a/2", "to/a/", "to/a/2"])
    const ready = yield* plan(copy(pick("a/"), "to/"))
    expect(manifest()).toEqual(["a/1 > to/a/1", "a/2 > to/a/2 !", "a/ > to/a/"])
    expect(ready).toMatchObject({
      conflictCount: 1,
      conflict: [{ item: 1, name: "to/a/2", sourceSize: 3, targetSize: 6 }]
    })
  })
)

check(
  "finds conflicts among many items by paging, and shows only the first hundred",
  Effect.gen(function* () {
    const name = Array.from({ length: 300 }, (_, index) => `${index}`)
    yield* seed(one, [...name.map((one) => `a/${one}`), ...name.map((one) => `to/a/${one}`)])
    const memory = yield* S3Memory
    const before = (yield* memory.call).length
    const ready = yield* plan(copy(pick("a/"), "to/"))
    expect(ready.conflictCount).toBe(300)
    expect(ready.conflict).toHaveLength(JobLimit.SAMPLE)
    expect((yield* memory.call).length - before).toBeLessThan(10)
    const job = yield* JobUsecase
    yield* job.dismiss({ jobId })
    // Items of several folders are looked up in one sweep.
    const mixed = name.slice(0, 120).map((one) => ObjectKey.make(Number(one) % 2 === 0 ? `a/${one}` : `to/a/${one}`))
    expect((yield* plan(copy({ _tag: "Pick", key: mixed }, "new/"))).count).toBe(120)
  })
)

check(
  "warns about what a provider or another remote cannot promise",
  Effect.gen(function* () {
    yield* seed(one, ["a"])
    const notice = (request: JobRequest) =>
      Effect.gen(function* () {
        const { notice: found } = yield* plan(request)
        yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
        return found
      })
    expect(yield* notice(move(pick("a"), "to/"))).toEqual([JobNotice.RACE])
    expect(yield* notice(copy(pick("a"), "to/", two))).toEqual([JobNotice.METADATA_LOSS, JobNotice.RACE])
    expect(yield* notice(remove(pick("a")))).toEqual([JobNotice.VERSION_KEPT, JobNotice.RACE])
    const object = yield* ObjectRepository
    const repository = yield* RemoteRepository
    for (const id of [one, two]) yield* object.probe(yield* repository.connect(id), bucket)
    // A copy inside one remote can guard its source but never its destination.
    expect(yield* notice(copy(pick("a"), "to/"))).toEqual([JobNotice.RACE])
    expect(yield* notice(move(pick("a"), "to/"))).toEqual([JobNotice.RACE])
    expect(yield* notice(copy(pick("a"), "to/", two))).toEqual([JobNotice.METADATA_LOSS])
    // Nothing guards the object that Replace overwrites.
    yield* seed(two, ["to/a"])
    expect(yield* notice(copy(pick("a"), "to/", two))).toEqual([JobNotice.METADATA_LOSS, JobNotice.RACE])
    expect(yield* notice(remove(pick("a")))).toEqual([JobNotice.VERSION_KEPT])
  })
)

check(
  "the same id returns its plan, another request is refused, and an old plan is forgotten",
  Effect.gen(function* () {
    yield* seed(one, ["a", "b"])
    const first = yield* plan(copy(pick("a"), "to/"))
    yield* seed(one, ["to/a"])
    expect(yield* plan(copy(pick("a"), "to/"))).toEqual(first)
    expect(yield* Effect.flip(plan(copy(pick("b"), "to/")))).toMatchObject({ reason: JobReason.ID_REUSED })
    yield* TestClock.adjust(JobLimit.PLAN_MILLIS)
    yield* plan(copy(pick("b"), "to/"), other)
    expect(Array.from(store.keys())).toEqual([other])
  })
)

check(
  "interrupting a plan leaves nothing behind",
  Effect.gen(function* () {
    yield* seed(
      one,
      Array.from({ length: 5_000 }, (_, index) => ({ key: ObjectKey.make(`a/${index}`), size: 0 }))
    )
    const job = yield* JobUsecase
    const event = yield* Stream.runCollect(Stream.take(job.plan({ jobId, request: copy(pick("a/"), "to/") }), 1))
    expect(event).toMatchObject([{ _tag: "Counting" }])
    expect(store.size).toBe(0)
    expect(yield* job.list()).toEqual([])
    expect((yield* plan(copy(pick("a/"), "to/"))).count).toBe(5_000)
  })
)

const upload = (...path: ReadonlyArray<string>) => PathRequest.cases.UploadPath.make({ path, target: at("to/") })
const download = (selection: Selection, directory = "/Users/h/Downloads") =>
  PathRequest.cases.DownloadPath.make({ source: from(selection), directory })

check(
  "local folders keep their names, and only empty ones need a marker",
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* disk.plant("/Users/h/web/รูป.png", new Uint8Array(3))
    yield* disk.plant("/Users/h/web/css/a b.css", new Uint8Array(4))
    yield* disk.plant("/Users/h/note.txt", new Uint8Array(1))
    yield* disk.plant("/Users/x/note.txt", new Uint8Array(1))
    yield* seed(one, ["to/note.txt"])
    const ready = yield* planPath(upload("/Users/h/web", "/Users/h/note.txt", "/Users/h/note.txt"))
    expect(ready).toMatchObject({
      kind: JobKind.UPLOAD_PATH,
      label: "2 items",
      size: 8,
      rootCount: 2,
      root: ["web", "note.txt"],
      conflictCount: 1
    })
    expect(manifest()).toEqual([
      "/Users/h|web/css/a b.css > to/web/css/a%20b.css",
      "/Users/h|web/รูป.png > to/web/%E0%B8%A3%E0%B8%B9%E0%B8%9B.png",
      "/Users/h|note.txt > to/note.txt !"
    ])
    yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
    const connection = yield* Effect.flatMap(RemoteRepository, (remote) => remote.connect(one))
    yield* Effect.flatMap(ObjectRepository, (object) => object.probe(connection, bucket))
    for (const [path, notice] of [
      ["/Users/h/web", []],
      ["/Users/h/note.txt", [JobNotice.RACE]]
    ] as const) {
      expect((yield* planPath(upload(path))).notice).toEqual(notice)
      yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
    }
    expect(yield* Effect.flip(planPath(upload("/Users/h/note.txt", "/Users/x/note.txt")))).toMatchObject({
      reason: JobReason.DUPLICATE_TARGET
    })
    expect(yield* Effect.flip(planPath(upload("/Users/h/missing")))).toMatchObject({ _tag: "StateError" })
    const location = at("../")
    const outside = PathRequest.cases.UploadPath.make({ path: ["/Users/h/note.txt"], target: location })
    expect(yield* Effect.flip(planPath(outside))).toMatchObject({ _tag: "ObjectUnaddressable" })
  })
)

check(
  "names that one disk cannot tell apart are changed, and unsafe ones refused",
  Effect.gen(function* () {
    yield* seed(one, [
      "a/",
      "a/Report.pdf",
      "a/report.pdf",
      "a/x",
      "a/X/1",
      "a/empty/",
      "a/%FF",
      "a/%FE",
      "b//1",
      "c/%00"
    ])
    const ready = yield* planPath(download(pick("a/")))
    expect(ready.notice).toContain(JobNotice.NAME_COLLISION)
    expect(manifest()).toEqual([
      "a/Report.pdf > /Users/h/Downloads|a/Report.pdf",
      "a/X/1 > /Users/h/Downloads|a/X/1",
      "a/report.pdf > /Users/h/Downloads|a/report (2).pdf",
      "a/x > /Users/h/Downloads|a/x (2)",
      "a/%FE > /Users/h/Downloads|a/\ufffd",
      "a/%FF > /Users/h/Downloads|a/\ufffd (2)",
      "a/empty/ > /Users/h/Downloads|a/empty",
      "a/ > /Users/h/Downloads|a"
    ])
    yield* Effect.flatMap(JobUsecase, (job) => job.dismiss({ jobId }))
    for (const key of ["b/", "c/"]) {
      expect(yield* Effect.flip(planPath(download(pick(key))))).toMatchObject({ reason: JobReason.UNSAFE_PATH })
    }
  })
)

check(
  "a file, a folder and a whole drive are uploaded from Windows",
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* disk.plant("C:\\Users\\h\\web\\css\\a b.css", new Uint8Array(4))
    yield* disk.plant("D:\\note.txt", new Uint8Array(1))
    yield* disk.plant("E:\\card\\1.raw", new Uint8Array(1))
    yield* disk.plant("\\\\nas\\photo\\2.raw", new Uint8Array(1))
    const ready = yield* planPath(upload("C:\\Users\\h\\web", "D:\\note.txt", "E:\\", "\\\\nas\\photo\\2.raw"))
    expect(ready).toMatchObject({ rootCount: 4, root: ["web", "note.txt", "E:\\"], count: 4, size: 7 })
    expect(manifest()).toEqual([
      "C:\\Users\\h|web/css/a b.css > to/web/css/a%20b.css",
      "D:\\|note.txt > to/note.txt",
      "E:\\|card/1.raw > to/card/1.raw",
      "\\\\nas\\photo|2.raw > to/2.raw"
    ])
    const job = yield* JobUsecase
    yield* job.start({ jobId, count: 4, conflict: ConflictPolicy.ASK })
    yield* settled(jobId)
    const memory = yield* S3Memory
    expect(yield* memory.key(endpoint[one] ?? "", bucket)).toEqual([
      "to/2.raw",
      "to/card/1.raw",
      "to/note.txt",
      "to/web/css/a%20b.css"
    ])
  }),
  HostName.WINDOWS
)

const awkward = [
  "a/10%3A00%3A00.log",
  "a/10_00_00.log",
  "a/CON",
  "a/Fine.txt",
  "a/fine.txt",
  "a/x.",
  "a/x./1%7C2",
  "a/nul/"
]

check(
  "names that Windows cannot hold are changed, kept apart, and told",
  Effect.gen(function* () {
    yield* seed(one, awkward)
    const target = "C:\\Users\\h\\Downloads"
    const ready = yield* planPath(download(pick("a/"), target))
    expect(ready.notice).toEqual(expect.arrayContaining([JobNotice.NAME_FITTED, JobNotice.NAME_COLLISION]))
    expect(manifest()).toEqual([
      `a/10%3A00%3A00.log > ${target}|a/10_00_00.log`,
      `a/10_00_00.log > ${target}|a/10_00_00 (2).log`,
      `a/CON > ${target}|a/_CON`,
      `a/Fine.txt > ${target}|a/Fine.txt`,
      `a/fine.txt > ${target}|a/fine (2).txt`,
      `a/x. > ${target}|a/x_ (2)`,
      `a/x./1%7C2 > ${target}|a/x_/1_2`,
      `a/nul/ > ${target}|a/_nul`
    ])
    const job = yield* JobUsecase
    yield* job.start({ jobId, count: ready.count, conflict: ConflictPolicy.ASK })
    expect((yield* settled(jobId)).state).toBe(JobState.SUCCEEDED)
    const disk = yield* DiskMemory
    expect(yield* disk.path).toEqual(
      ["10_00_00 (2).log", "10_00_00.log", "Fine.txt", "_CON", "fine (2).txt", "x_ (2)", "x_\\1_2"].map(
        (name) => `${target}\\a\\${name}`
      )
    )
    yield* job.dismiss({ jobId })
    // What fits is not spoken of, and what fits nowhere is refused as on every host.
    expect((yield* planPath(download(pick("a/Fine.txt"), target))).notice).not.toContain(JobNotice.NAME_FITTED)
    yield* job.dismiss({ jobId })
    yield* seed(one, ["b//1", "c/%00"])
    for (const key of ["b/", "c/"]) {
      expect(yield* Effect.flip(planPath(download(pick(key), target)))).toMatchObject({
        reason: JobReason.UNSAFE_PATH
      })
    }
  }),
  HostName.WINDOWS
)

check(
  "the same names stay as they are where the disk can hold them",
  Effect.gen(function* () {
    yield* seed(one, ["a/10%3A00%3A00.log", "a/CON", "a/x."])
    expect((yield* planPath(download(pick("a/")))).notice).toEqual([])
    expect(manifest().map((line) => line.split("|")[1])).toEqual(["a/10:00:00.log", "a/CON", "a/x."])
  })
)

check(
  "a job waits for another one in the same folder of Windows, however its path is written",
  Effect.gen(function* () {
    yield* seed(one, ["a/1", "a/2", "a/3"])
    const [job, memory] = [yield* JobUsecase, yield* S3Memory]
    const [reached, open] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("getObject", Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)))
    yield* planPath(download(pick("a/1"), "C:\\Users\\h\\Downloads"))
    yield* job.start({ jobId, count: 1, conflict: ConflictPolicy.ASK })
    yield* Deferred.await(reached)
    for (const [id, key, directory, state] of [
      [other, "a/2", "c:\\users\\H\\Downloads\\", JobState.QUEUED],
      [third, "a/3", "C:\\Users\\h\\Desktop", JobState.SUCCEEDED]
    ] as const) {
      yield* planPath(download(pick(key), directory), id)
      yield* job.start({ jobId: id, count: 1, conflict: ConflictPolicy.ASK })
      expect((yield* settled(id)).state).toBe(state)
    }
    yield* Deferred.succeed(open, undefined)
    expect((yield* settled(jobId)).state).toBe(JobState.SUCCEEDED)
  }),
  HostName.WINDOWS
)

check(
  "a transient refusal while planning is read once more",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, ["a/1"])
    yield* TestClock.adjust(60_000)
    yield* memory.fail({ after: 0, count: 1, operation: ["headObject"], reason: ProviderReason.THROTTLED })
    const before = (yield* memory.call).filter(({ operation }) => operation === "headObject").length
    expect(yield* plan(copy(pick("a/1"), "to/"))).toMatchObject({ count: 1 })
    // The refused source head is read once more, and the destination head once.
    expect((yield* memory.call).filter(({ operation }) => operation === "headObject").length - before).toBe(3)
  })
)

check(
  "a denied read while planning stops after one request",
  Effect.gen(function* () {
    const memory = yield* S3Memory
    yield* seed(one, ["a/1"])
    yield* TestClock.adjust(60_000)
    yield* memory.fail({ after: 0, operation: ["headObject"], reason: ProviderReason.ACCESS_DENIED })
    const before = (yield* memory.call).filter(({ operation }) => operation === "headObject").length
    expect(yield* Effect.flip(plan(copy(pick("a/1"), "to/")))).toMatchObject({ _tag: "ProviderError" })
    expect((yield* memory.call).filter(({ operation }) => operation === "headObject").length - before).toBe(1)
  })
)
