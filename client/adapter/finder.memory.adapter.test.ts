import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Redacted, Stream } from "effect"

import { JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { EntryName, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { Selection } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"

import { FinderClient } from "./finder.adapter"
import { FinderMemory, FinderMemoryLayer, ObjectRow, SampleLocation } from "./finder.memory.adapter"

const arrangement = { field: "name", order: "ascending", filter: "", group: "none" } as const
const target = ListingTarget.cases.Folder.make({ location: SampleLocation })
const jobId = JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const { bucket, remoteId } = SampleLocation
const open = Effect.flatMap(FinderClient, (client) => client.ListingOpen({ target, arrangement }))
const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag)

it.effect("opens, windows, sorts, filters and locates rows", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const { listingId, revision, rowCount } = yield* open
    expect(rowCount).toBe(4)
    const { row } = yield* client.ListingWindow({ listingId, revision, offset: 0, limit: 2 })
    expect(row.map(({ name }) => name)).toEqual(["trip", expect.stringMatching(/^a-very-long/)])
    const next = yield* client.ListingArrange({
      listingId,
      arrangement: { field: "size", order: "descending", filter: "A", group: "none" }
    })
    expect([next.revision, next.rowCount]).toEqual([2, 2])
    expect(yield* tagOf(client.ListingWindow({ listingId, revision, offset: 0, limit: 1 }))).toBe("RevisionStale")
    const seek = { _tag: "Name", name: "A.T" } as const
    expect(yield* client.ListingLocate({ listingId, revision: next.revision, seek })).toEqual({
      listingId,
      revision: next.revision,
      offset: 1
    })
    const key = { _tag: "Key", key: ObjectKey.make("none") } as const
    expect(yield* client.ListingLocate({ listingId, revision: next.revision, seek: key })).toMatchObject({
      offset: null
    })
    const check = { listingId, revision: next.revision, key: [ObjectKey.make("none"), ObjectKey.make("a.txt")] }
    expect(yield* client.ListingCheck(check)).toEqual({
      listingId,
      revision: next.revision,
      offset: [null, 1],
      finished: true
    })
    expect(yield* tagOf(client.ListingCheck({ ...check, revision }))).toBe("RevisionStale")
    expect(yield* client.ListingMore({ listingId })).toEqual(next)
    yield* client.ListingClose({ listingId })
    expect(yield* tagOf(client.ListingMore({ listingId }))).toBe("ListingExpired")
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)

it.effect("streams the current listing first, then each change", () =>
  Effect.gen(function* () {
    const [client, memory] = [yield* FinderClient, yield* FinderMemory]
    const { listingId } = yield* open
    const seen = yield* client.ListingWatch({ listingId }).pipe(
      Stream.map(({ rowCount }) => rowCount),
      Stream.tap((count) =>
        count === 4
          ? Effect.andThen(memory.fill([ObjectRow("only", 1)]), client.ListingRefresh({ listingId }))
          : Effect.void
      ),
      Stream.take(2),
      Stream.runCollect
    )
    expect(seen).toEqual([4, 1])
    yield* memory.breakProvider
    expect(yield* tagOf(client.ListingRefresh({ listingId }))).toBe("ProviderError")
    yield* memory.expire
    expect(yield* tagOf(Stream.runDrain(client.ListingWatch({ listingId })))).toBe("ListingExpired")
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)

it.effect("searches by prefix without folders", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const search = ListingTarget.cases.Search.make({ location: SampleLocation, start: KeyPrefix.make("trip/b") })
    expect((yield* client.ListingOpen({ target: search, arrangement })).rowCount).toBe(1)
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)

it.effect("freezes a selection and runs a job through its states", () =>
  Effect.gen(function* () {
    const [client, memory] = [yield* FinderClient, yield* FinderMemory]
    const { listingId, revision } = yield* open
    const manifest = yield* client.SelectionFreeze({ listingId, revision, range: null })
    expect(manifest).toMatchObject({ start: 0, end: 4, count: 4, folderCount: 1, moreExist: false })
    const part = yield* client.SelectionFreeze({ listingId, revision, range: { start: 0, end: 1 } })
    expect(part.count).toBe(1)
    const selection = Selection.cases.Manifest.make({
      manifestId: manifest.manifestId,
      except: [ObjectKey.make("trip/")]
    })
    const request = JobRequest.cases.Copy.make({ source: { remoteId, bucket, selection }, target: SampleLocation })
    const event = yield* Stream.runCollect(client.JobPlan({ jobId, request }))
    expect(event.map(({ _tag }) => _tag)).toEqual(["Counting", "Ready"])
    const start = (count: number) => client.JobStart({ jobId, count, conflict: ConflictPolicy.ASK })
    expect(yield* Effect.flip(start(9))).toMatchObject({ reason: "count-mismatch" })
    const watch = yield* client.JobFeed().pipe(
      Stream.map((all) => all[0]?.state),
      Stream.takeUntil((state) => state === "canceled"),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true })
    )
    expect((yield* start(3)).state).toBe("running")
    const questionId = QuestionId.make("00000005-0000-4000-8000-000000000001")
    const resolution = { questionId, choice: "skip", everyItem: true } as const
    // Nothing is asked, so there is nothing to answer.
    expect(yield* tagOf(client.JobResolve({ jobId, resolution }))).toBe("JobRejected")
    const [running] = yield* client.JobList()
    if (!running) return expect.unreachable()
    const { created: targetModified } = running
    const conflict = { questionId, item: 0, name: "a.txt", sourceSize: 1, targetSize: 2, targetModified }
    yield* memory.plantJob({ ...running, state: JobState.WAITING, conflict })
    expect((yield* client.JobResolve({ jobId, resolution })).state).toBe("running")
    expect(yield* tagOf(client.JobResolve({ jobId, resolution }))).toBe("JobRejected")
    expect((yield* client.JobCancel({ jobId })).action).toEqual(["resume", "dismiss"])
    expect((yield* Fiber.join(watch)).at(-1)).toBe("canceled")
    expect((yield* client.JobResume({ jobId })).state).toBe("running")
    const first = yield* Stream.runCollect(Stream.take(client.JobWatch({ jobId }), 1))
    expect(first).toEqual(yield* client.JobList())
    expect(yield* client.JobReport({ jobId, offset: 0 })).toEqual({ total: 0, item: [] })
    yield* client.JobDismiss({ jobId })
    expect(yield* tagOf(client.JobCancel({ jobId }))).toBe("JobNotFound")

    yield* client.SelectionRelease({ manifestId: manifest.manifestId })
    expect(yield* tagOf(Stream.runDrain(client.JobPlan({ jobId, request })))).toBe("ManifestExpired")
    const none = Selection.cases.Pick.make({ key: [ObjectKey.make("none")] })
    const remove = JobRequest.cases.Delete.make({ source: { remoteId, bucket, selection: none } })
    expect(yield* tagOf(Stream.runDrain(client.JobPlan({ jobId, request: remove })))).toBe("JobRejected")
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)

it.effect("edits remotes and never answers with a secret", () =>
  Effect.gen(function* () {
    const client = yield* FinderClient
    const [remote] = yield* client.RemoteList()
    if (remote?.state !== "ready") return expect.unreachable()
    const credential = { accessKeyId: Redacted.make("a"), secretAccessKey: Redacted.make("hidden") }
    const saved = yield* client.RemoteSave({ setting: { ...remote.setting, name: "Office" }, credential })
    expect(saved).toMatchObject({ hasSecret: true, setting: { name: "Office" } })
    expect(JSON.stringify(saved)).not.toContain("hidden")
    const connected = yield* client.RemoteConnect({ setting: remote.setting })
    expect(connected).toMatchObject({ hasSecret: true, setting: remote.setting })
    expect((yield* client.RemoteProbe({ remoteId, bucket })).copySourceIfMatch).toBe("proven")
    expect((yield* client.BucketList({ remoteId })).bucket).toHaveLength(1)
    yield* client.RemoteRemove({ remoteId })
    expect(yield* tagOf(client.BucketList({ remoteId }))).toBe("RemoteNotFound")
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)

it.effect("describes objects, adds folders and finishes uploads", () =>
  Effect.gen(function* () {
    const [client, memory] = [yield* FinderClient, yield* FinderMemory]
    const ref = (key: string) => ({ remoteId, bucket, key: ObjectKey.make(key) })
    expect((yield* client.ObjectStat(ref("a.txt")))._tag).toBe("Object")
    expect((yield* client.ObjectStat(ref("trip/")))._tag).toBe("Folder")
    expect(yield* tagOf(client.ObjectStat(ref("none")))).toBe("ObjectNotFound")
    expect((yield* client.PreviewDescribe(ref("a.txt"))).kind).toBe("text")
    expect((yield* client.PreviewDescribe(ref("trip/"))).kind).toBe("none")
    const folder = { location: SampleLocation, name: EntryName.make("ใหม่") }
    expect(yield* client.FolderCreate(folder)).toMatchObject({ name: "ใหม่" })
    expect(yield* tagOf(client.FolderCreate(folder))).toBe("ObjectConflict")

    const upload = (name: string, conflict: ConflictPolicy = ConflictPolicy.ASK) => ({
      uploadId: jobId,
      location: SampleLocation,
      folder: [],
      name: EntryName.make(name),
      size: 17 * 1024 * 1024,
      contentType: "",
      conflict
    })
    expect(yield* tagOf(client.UploadStart(upload("a.txt")))).toBe("ObjectConflict")
    expect(yield* client.UploadStart(upload("b.txt"))).toMatchObject({ partCount: 2 })
    expect((yield* client.UploadFinish({ uploadId: jobId })).key).toBe("b.txt")

    const size = Effect.map(client.ObjectStat(ref("a.txt")), (found) => found._tag === "Object" && found.size)
    const old = yield* size
    expect((yield* client.UploadStart(upload("a.txt", ConflictPolicy.SKIP)))._tag).toBe("Skip")
    for (const key of ["a%20%282%29.txt", "a%20%283%29.txt"]) {
      expect((yield* client.UploadStart(upload("a.txt", ConflictPolicy.KEEP_BOTH)))._tag).toBe("Send")
      expect((yield* client.UploadFinish({ uploadId: jobId })).key).toBe(key)
    }
    expect(yield* size).toBe(old)
    // Replace needs the question that the conflict asked, and an answer counts once.
    const replace = upload("a.txt", ConflictPolicy.REPLACE)
    const refused = yield* Effect.flip(client.UploadStart(replace))
    const question = refused._tag === "ObjectConflict" ? refused.question : undefined
    expect(question?.version.size).toBe(old)
    const agreed = { ...replace, ...(question ? { replace: question.questionId } : {}) }
    expect((yield* client.UploadStart(agreed))._tag).toBe("Send")
    const another = { ...agreed, uploadId: JobId.make("00000003-0000-4000-8000-000000000009") }
    expect(yield* tagOf(client.UploadStart(another))).toBe("ObjectConflict")
    expect(yield* client.UploadDescribe({ uploadId: jobId })).toEqual(agreed)
    expect((yield* client.UploadFinish({ uploadId: jobId })).key).toBe("a.txt")
    expect(yield* size).toBe(17 * 1024 * 1024)
    yield* client.UploadAbort({ uploadId: jobId })
    expect(yield* tagOf(client.UploadFinish({ uploadId: jobId }))).toBe("UploadNotFound")
    expect((yield* client.AppStatus()).keySource).toBe("data-file")
    expect((yield* memory.call).at(-1)).toBe("AppStatus")
  }).pipe(Effect.scoped, Effect.provide(FinderMemoryLayer))
)
