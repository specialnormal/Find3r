import { Effect, Exit } from "effect"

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
import { FinderRpc, NativeRpc, PageRpc } from "@/shared/dto/finder.dto"

/** Handlers for `FinderRpc`. They also satisfy `WebRpc`, where `SessionGuard` runs before each of them. */
export const FinderControllerLayer = FinderRpc.toLayer(
  Effect.gen(function* () {
    const status = yield* StatusUsecase
    const update = yield* UpdateUsecase
    const report = yield* ReportUsecase
    const cache = yield* CacheUsecase
    const remote = yield* RemoteUsecase
    const listing = yield* ListingUsecase
    const object = yield* ObjectUsecase
    const preview = yield* PreviewUsecase
    const job = yield* JobUsecase
    const transfer = yield* TransferUsecase
    return FinderRpc.of({
      AppStatus: (payload) => status.get(payload),
      UpdateRecall: (payload) => update.recall(payload),
      UpdateCheck: (payload) => update.check(payload),
      UpdateChoose: (payload) => update.choose(payload),
      ReportRecall: (payload) => report.recall(payload),
      ReportShow: (payload) => report.show(payload),
      ReportChoose: (payload) => report.choose(payload),
      CacheStat: (payload) => cache.stat(payload),
      CacheClear: (payload) => cache.clear(payload),
      RemoteList: (payload) => remote.list(payload),
      RemoteSave: (payload) => remote.save(payload),
      RemoteConnect: (payload) => remote.connect(payload),
      RemoteRemove: (payload) => remote.remove(payload),
      RemoteProbe: (payload) => remote.probe(payload),
      BucketRecall: (payload) => remote.recall(payload),
      BucketList: (payload) => remote.bucket(payload),
      ListingOpen: (payload) => listing.open(payload),
      ListingWatch: (payload) => listing.watch(payload),
      ListingWindow: (payload) => listing.window(payload),
      ListingArrange: (payload) => listing.arrange(payload),
      ListingLocate: (payload) => listing.locate(payload),
      ListingCheck: (payload) => listing.check(payload),
      ListingMore: (payload) => listing.more(payload),
      ListingRefresh: (payload) => listing.refresh(payload),
      ListingClose: (payload) => listing.close(payload),
      SelectionFreeze: (payload) =>
        Effect.acquireUseRelease(
          listing.freeze(payload),
          // One turn, in which it is heard that the caller went while the rows were read. Nobody else could release them.
          (frozen) => Effect.as(Effect.yieldNow, frozen),
          (frozen, exit) => (Exit.isSuccess(exit) ? Effect.void : listing.release(frozen))
        ),
      SelectionRelease: (payload) => listing.release(payload),
      ObjectStat: (payload) => object.stat(payload),
      PreviewDescribe: (payload) => preview.describe(payload),
      FolderCreate: (payload) => object.createFolder(payload),
      JobPlan: (payload) => job.plan(payload),
      JobStart: (payload) => job.start(payload),
      JobList: (payload) => job.list(payload),
      JobFeed: (payload) => job.feed(payload),
      JobWatch: (payload) => job.watch(payload),
      JobResolve: (payload) => job.resolve(payload),
      JobCancel: (payload) => job.cancel(payload),
      JobResume: (payload) => job.resume(payload),
      JobDismiss: (payload) => job.dismiss(payload),
      JobReport: (payload) => job.report(payload),
      UploadStart: (payload) => transfer.startUpload(payload),
      UploadDescribe: (payload) => transfer.describeUpload(payload),
      UploadFinish: (payload) => transfer.finishUpload(payload),
      UploadAbort: (payload) => transfer.abortUpload(payload)
    })
  })
)

/** The extra handlers of the Mac helper. The web entrypoint must never provide them. */
export const NativeControllerLayer = NativeRpc.toLayer(
  Effect.gen(function* () {
    const job = yield* JobUsecase
    const preview = yield* PreviewUsecase
    const desk = yield* DeskUsecase
    const report = yield* ReportUsecase
    return NativeRpc.of({
      PathPlan: (payload) => job.planPath(payload),
      PreviewFetch: (payload) => preview.fetch(payload),
      DeskRecall: (payload) => desk.recall(payload),
      DeskSave: (payload) => desk.save(payload),
      ReportPanic: (payload) => report.panic(payload)
    })
  })
)

/** The extra handler of the web server. */
export const PageControllerLayer = PageRpc.toLayer(
  Effect.map(ReportUsecase, (report) => PageRpc.of({ ReportPage: (payload) => report.page(payload) }))
)
