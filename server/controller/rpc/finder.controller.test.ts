import { expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { RpcTest } from "effect/rpc"

import { CacheUsecase } from "@/server/usecase/cache.usecase"
import { DeskUsecase } from "@/server/usecase/desk.usecase"
import { JobUsecase } from "@/server/usecase/job.usecase"
import { ListingUsecase } from "@/server/usecase/listing.usecase"
import { ObjectUsecase } from "@/server/usecase/object.usecase"
import { PreviewUsecase } from "@/server/usecase/preview.usecase"
import { RemoteUsecase } from "@/server/usecase/remote.usecase"
import { ReportUsecase } from "@/server/usecase/report.usecase"
import { StatusUsecase } from "@/server/usecase/status.usecase"
import { TransferUsecase } from "@/server/usecase/transfer.usecase"
import { UpdateUsecase } from "@/server/usecase/update.usecase"
import { LookDefault } from "@/shared/config/look.config"
import { SessionExpired } from "@/shared/dto/error.dto"
import { HelperRpc, PageRpc, SessionGuard, WebRpc } from "@/shared/dto/finder.dto"
import { JobId, JobRequest, PathRequest } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingId, ListingTarget, ManifestId, Revision } from "@/shared/dto/listing.dto"
import { Selection } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { FinderControllerLayer, NativeControllerLayer, PageControllerLayer } from "./finder.controller"

const uuid = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const remoteId = RemoteId.make(uuid)
const jobId = JobId.make(uuid)
const listingId = ListingId.make(uuid)
const revision = Revision.make(1)
const bucket = BucketName.make("photo")
const ref = { remoteId, bucket, key: ObjectKey.make("a") }
const location = { remoteId, bucket, prefix: FolderPrefix.make("") }
const arrangement = { field: "name", order: "ascending", filter: "", group: "none" } as const
const setting = {
  id: remoteId,
  name: "NAS",
  provider: "minio",
  endpoint: "http://nas.local:9000",
  region: "us-east-1",
  addressing: "path",
  bucket: []
} as const
const upload = { uploadId: jobId, location, folder: [], name: EntryName.make("a"), size: 0, contentType: "" }
const source = { remoteId, bucket, selection: Selection.cases.Pick.make({ key: [ref.key] }) }
const resolution = {
  questionId: QuestionId.make("00000005-0000-4000-8000-000000000001"),
  choice: "skip",
  everyItem: false
} as const

// A mock with no methods dies naming the method that was reached, so a call wired to a lookalike shows up.
const usecase = Layer.mergeAll(
  Layer.mock(StatusUsecase, {}),
  Layer.mock(UpdateUsecase, {}),
  Layer.mock(ReportUsecase, {
    note: () => {},
    count: () => {},
    time: () => {},
    traffic: { request: () => {}, file: () => {} }
  }),
  Layer.mock(CacheUsecase, {}),
  Layer.mock(RemoteUsecase, {}),
  Layer.mock(ListingUsecase, {}),
  Layer.mock(ObjectUsecase, {}),
  Layer.mock(PreviewUsecase, {}),
  Layer.mock(JobUsecase, {}),
  Layer.mock(TransferUsecase, {}),
  Layer.mock(DeskUsecase, {})
)
const layer = Layer.merge(FinderControllerLayer, NativeControllerLayer).pipe(Layer.provide(usecase))

const reached = (effect: Effect.Effect<unknown, unknown>) =>
  effect.pipe(
    Effect.as("nothing"),
    Effect.catchCause((cause) => {
      const [, name, method] = /find3r\/(\w+)Usecase: Unimplemented method "(\w+)"/.exec(Cause.pretty(cause)) ?? []
      return Effect.succeed(`${name}.${method}`)
    })
  )

it.effect("forwards every call to its own usecase method", () =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(HelperRpc, { disableFatalDefects: true })
    const call = {
      AppStatus: [client.AppStatus(), "Status.get"],
      UpdateRecall: [client.UpdateRecall(), "Update.recall"],
      UpdateCheck: [client.UpdateCheck({ due: false }), "Update.check"],
      UpdateChoose: [client.UpdateChoose({ automatic: true }), "Update.choose"],
      ReportRecall: [client.ReportRecall({ notice: 3 }), "Report.recall"],
      ReportShow: [client.ReportShow({ notice: 3 }), "Report.show"],
      ReportChoose: [client.ReportChoose({ enabled: true }), "Report.choose"],
      CacheStat: [client.CacheStat(), "Cache.stat"],
      CacheClear: [client.CacheClear(), "Cache.clear"],
      RemoteList: [client.RemoteList(), "Remote.list"],
      RemoteSave: [client.RemoteSave({ setting }), "Remote.save"],
      RemoteConnect: [client.RemoteConnect({ setting }), "Remote.connect"],
      RemoteRemove: [client.RemoteRemove({ remoteId }), "Remote.remove"],
      RemoteProbe: [client.RemoteProbe({ remoteId, bucket }), "Remote.probe"],
      BucketRecall: [client.BucketRecall({ remoteId }), "Remote.recall"],
      BucketList: [client.BucketList({ remoteId }), "Remote.bucket"],
      ListingOpen: [
        client.ListingOpen({ target: ListingTarget.cases.Folder.make({ location }), arrangement }),
        "Listing.open"
      ],
      ListingWatch: [Stream.runDrain(client.ListingWatch({ listingId })), "Listing.watch"],
      ListingWindow: [client.ListingWindow({ listingId, revision, offset: 0, limit: 1 }), "Listing.window"],
      ListingArrange: [client.ListingArrange({ listingId, arrangement }), "Listing.arrange"],
      ListingLocate: [
        client.ListingLocate({ listingId, revision, seek: { _tag: "Name", name: "a" } }),
        "Listing.locate"
      ],
      ListingCheck: [client.ListingCheck({ listingId, revision, key: [ref.key] }), "Listing.check"],
      ListingMore: [client.ListingMore({ listingId }), "Listing.more"],
      ListingRefresh: [client.ListingRefresh({ listingId }), "Listing.refresh"],
      ListingClose: [client.ListingClose({ listingId }), "Listing.close"],
      SelectionFreeze: [client.SelectionFreeze({ listingId, revision, range: null }), "Listing.freeze"],
      SelectionRelease: [client.SelectionRelease({ manifestId: ManifestId.make(uuid) }), "Listing.release"],
      ObjectStat: [client.ObjectStat(ref), "Object.stat"],
      PreviewDescribe: [client.PreviewDescribe(ref), "Preview.describe"],
      FolderCreate: [client.FolderCreate({ location, name: upload.name }), "Object.createFolder"],
      JobPlan: [
        Stream.runDrain(client.JobPlan({ jobId, request: JobRequest.cases.Delete.make({ source }) })),
        "Job.plan"
      ],
      JobStart: [client.JobStart({ jobId, count: 1, conflict: "ask" }), "Job.start"],
      JobList: [client.JobList(), "Job.list"],
      JobFeed: [Stream.runDrain(client.JobFeed()), "Job.feed"],
      JobWatch: [Stream.runDrain(client.JobWatch({ jobId })), "Job.watch"],
      JobResolve: [client.JobResolve({ jobId, resolution }), "Job.resolve"],
      JobCancel: [client.JobCancel({ jobId }), "Job.cancel"],
      JobResume: [client.JobResume({ jobId }), "Job.resume"],
      JobDismiss: [client.JobDismiss({ jobId }), "Job.dismiss"],
      JobReport: [client.JobReport({ jobId, offset: 0 }), "Job.report"],
      UploadStart: [client.UploadStart({ ...upload, conflict: "ask" }), "Transfer.startUpload"],
      UploadDescribe: [client.UploadDescribe({ uploadId: jobId }), "Transfer.describeUpload"],
      UploadFinish: [client.UploadFinish({ uploadId: jobId }), "Transfer.finishUpload"],
      UploadAbort: [client.UploadAbort({ uploadId: jobId }), "Transfer.abortUpload"],
      PathPlan: [
        Stream.runDrain(
          client.PathPlan({ jobId, request: PathRequest.cases.DownloadPath.make({ source, directory: "/tmp" }) })
        ),
        "Job.planPath"
      ],
      PreviewFetch: [client.PreviewFetch({ ...ref, bound: "look" }), "Preview.fetch"],
      DeskRecall: [client.DeskRecall(), "Desk.recall"],
      DeskSave: [client.DeskSave({ place: null, look: LookDefault }), "Desk.save"],
      ReportPanic: [client.ReportPanic({ place: null }), "Report.panic"]
    } as const
    expect(Object.keys(call).sort()).toEqual([...HelperRpc.requests.keys()].sort())
    for (const [effect, expected] of Object.values(call)) expect(yield* reached(effect)).toBe(expected)
  }).pipe(Effect.scoped, Effect.provide(layer))
)

it.effect("releases the frozen rows of a caller who has gone before the answer", () =>
  Effect.gen(function* () {
    const frozen = yield* Deferred.make<void>()
    const released: string[] = []
    const manifestId = ManifestId.make(uuid)
    const count = { start: 0, end: 1, count: 1, folderCount: 0, size: 0, moreExist: false }
    const freezing = Layer.mock(ListingUsecase, {
      freeze: () => Effect.as(Deferred.succeed(frozen, undefined), { manifestId, listingId, revision, ...count }),
      release: ({ manifestId }) => Effect.sync(() => void released.push(manifestId))
    })
    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(HelperRpc)
      const freeze = client.SelectionFreeze({ listingId, revision, range: null })
      const gone = yield* Effect.forkChild(freeze)
      yield* Deferred.await(frozen)
      yield* Fiber.interrupt(gone)
      expect(released).toEqual([manifestId])
      expect(yield* freeze).toMatchObject({ manifestId })
      expect(released).toHaveLength(1)
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(FinderControllerLayer, NativeControllerLayer).pipe(Layer.provide(Layer.merge(usecase, freezing)))
      )
    )
  })
)

it.effect("hears of a defect of the page only from somebody who is signed in", () =>
  Effect.gen(function* () {
    const page = PageControllerLayer.pipe(Layer.provide(usecase))
    const fault = { build: "0123456789abcdef", type: "TypeError", place: [{ line: 1, column: 1 }] } as const
    const own = yield* RpcTest.makeClient(PageRpc).pipe(Effect.provide(page))
    expect(yield* reached(own.ReportPage(fault))).toBe("Report.page")
    const guard = Layer.succeed(SessionGuard, () => Effect.fail(new SessionExpired()))
    const client = yield* RpcTest.makeClient(WebRpc).pipe(
      Effect.provide([page, FinderControllerLayer.pipe(Layer.provide(usecase)), guard])
    )
    expect(yield* Effect.flip(client.ReportPage(fault))).toBeInstanceOf(SessionExpired)
  }).pipe(Effect.scoped)
)
