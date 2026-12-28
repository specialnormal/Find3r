import { Schema } from "effect"
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc"

import { ListingLimit } from "@/shared/config/listing.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"

import { Desk } from "./desk.dto"
import {
  JobNotFound,
  JobRejected,
  ListingExpired,
  ManifestExpired,
  ObjectChanged,
  ObjectConflict,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  RevisionStale,
  SessionExpired,
  StateError,
  UploadNotFound,
  UploadRejected
} from "./error.dto"
import { Created, Job, JobId, JobReport, JobRequest, PathRequest, PlanEvent, Resolution } from "./job.dto"
import { BucketName, EntryName, ObjectKey } from "./key.dto"
import {
  Arrangement,
  Listing,
  ListingId,
  ListingCheck,
  ListingPosition,
  ListingTarget,
  ListingWindow,
  Manifest,
  ManifestId,
  Revision
} from "./listing.dto"
import { Count } from "./number.dto"
import { Location, ObjectDetail, ObjectRef } from "./object.dto"
import { Preview, PreviewFile, PreviewRequest } from "./preview.dto"
import { BucketCatalog, Guard, Remote, RemoteDraft, RemoteId } from "./remote.dto"
import { PageFault, Report, ReportChoice, ReportReader, WindowFault } from "./report.dto"
import { AppStatus, CacheStat } from "./status.dto"
import { Update } from "./update.dto"
import { UploadId, UploadRequest, UploadTicket } from "./upload.dto"

/** A call that needs a remote can fail in these ways. */
const RemoteFailure = [RemoteNotFound, RemoteInvalid, ProviderError, StateError] as const
const ObjectFailure = Schema.Union([...RemoteFailure, ObjectNotFound, ObjectUnaddressable])
const ListingFailure = Schema.Union([...RemoteFailure, ListingExpired])
const PlanFailure = Schema.Union([...RemoteFailure, ObjectNotFound, ObjectUnaddressable, ManifestExpired, JobRejected])
const JobFailure = Schema.Union([JobNotFound, JobRejected, StateError])
const UploadFailure = Schema.Union([
  ...RemoteFailure,
  UploadNotFound,
  UploadRejected,
  ObjectConflict,
  ObjectChanged,
  ObjectUnaddressable
])

/**
 * Every v1 call shared by the web app and the Mac app.
 *
 * File bytes never travel here. Browsers use the HTTP content routes; the Mac app passes paths through `NativeRpc`.
 * A stream sends its current state first. Interrupting any call stops its work, except a started job.
 */
export const FinderRpc = RpcGroup.make(
  /** Version, key source and the warnings the UI must keep visible. Never fails, so it doubles as a ping. */
  Rpc.make("AppStatus", { success: AppStatus }),

  /** What is known about newer versions. Asks nobody. */
  Rpc.make("UpdateRecall", { success: Update }),
  /**
   * Asks github.com for a newer version, or does nothing when that is turned off. With `due` it asks only if the user
   * agreed to a daily look and a day has passed. Never fails: `unknown` says that nobody could be asked.
   */
  Rpc.make("UpdateCheck", { payload: { due: Schema.Boolean }, success: Update }),
  /** Remembers whether to look once a day. */
  Rpc.make("UpdateChoose", { payload: { automatic: Schema.Boolean }, success: Update, error: StateError }),
  /** Whether errors and counts are reported to the developer of Find3r. */
  Rpc.make("ReportRecall", { payload: ReportReader, success: Report }),
  /** Says that the notice about it is on the screen. Before that nothing is even noted. */
  Rpc.make("ReportShow", { payload: ReportReader, success: Report }),
  /** Remembers the answer. A no counts at once, also when it cannot be kept. */
  Rpc.make("ReportChoose", { payload: ReportChoice, success: Report, error: StateError }),
  /** How much is kept of folders and previews. */
  Rpc.make("CacheStat", { success: CacheStat }),
  /** Throws all of it away. The size is null when no new cache could be made. */
  Rpc.make("CacheClear", { success: CacheStat }),

  /** Every stored remote, by name. A document that cannot be read appears as broken. Never returns a secret. */
  Rpc.make("RemoteList", { success: Schema.Array(Remote), error: StateError }),
  /**
   * Creates or replaces the remote with this id, durably, before replying. Does not contact the provider.
   * Fails with `secret-required` when endpoint, region or addressing changed and no credential came along.
   */
  Rpc.make("RemoteSave", {
    payload: RemoteDraft,
    success: Remote,
    error: Schema.Union([RemoteInvalid, StateError])
  }),
  /**
   * Checks with the provider that this draft can be used, and only then saves it like `RemoteSave`. Asks for the bucket
   * list, or for one object of the first named bucket. Reads only. A failure saves nothing, and `bucket` means that the
   * names are missing or wrong. A draft with the same address, credential and buckets as before is not checked.
   */
  Rpc.make("RemoteConnect", {
    payload: RemoteDraft,
    success: Remote,
    error: Schema.Union([RemoteInvalid, ProviderError, StateError])
  }),
  /** Deletes the remote and its sealed credential. Objects are untouched. Refused while a job uses it. */
  Rpc.make("RemoteRemove", {
    payload: { remoteId: RemoteId },
    error: Schema.Union([RemoteNotFound, RemoteInvalid, StateError])
  }),
  /**
   * Writes, checks and deletes one temporary object to learn which conditional headers the bucket honours.
   * Call it only after the user agrees to a write. The result is remembered until the process ends.
   */
  Rpc.make("RemoteProbe", {
    payload: { remoteId: RemoteId, bucket: BucketName },
    success: Guard,
    error: Schema.Union(RemoteFailure)
  }),

  /**
   * The provider's list as it was seen last, to show while `BucketList` is on its way. Null when there is none. Nobody
   * asks the provider, and it never fails for want of a copy.
   */
  Rpc.make("BucketRecall", {
    payload: { remoteId: RemoteId },
    success: Schema.NullOr(BucketCatalog),
    error: Schema.Union(RemoteFailure)
  }),

  /** Pinned buckets when the remote has any, otherwise the provider's list. */
  Rpc.make("BucketList", {
    payload: { remoteId: RemoteId },
    success: BucketCatalog,
    error: Schema.Union(RemoteFailure)
  }),

  /**
   * Opens a folder or a prefix search and returns once the first page is readable. A cached location returns at
   * once and revalidates when older than 30 seconds. Loading beyond the first page needs a `ListingWatch`.
   */
  Rpc.make("ListingOpen", {
    payload: { target: ListingTarget, arrangement: Arrangement },
    success: Listing,
    error: ListingFailure
  }),
  /**
   * State now and after each change. The server keeps loading only while this stream runs; stopping it keeps the
   * cursor. Ends with `ListingExpired` if the listing is dropped. Page failures arrive as the failed phase.
   */
  Rpc.make("ListingWatch", {
    payload: { listingId: ListingId },
    success: Listing,
    error: ListingExpired,
    stream: true
  }),
  /** Rows at an offset of exactly this revision. Fails with `RevisionStale` rather than mix two orders. */
  Rpc.make("ListingWindow", {
    payload: {
      listingId: ListingId,
      revision: Revision,
      offset: Count,
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ListingLimit.WINDOW }))
    },
    success: ListingWindow,
    error: Schema.Union([ListingExpired, RevisionStale])
  }),
  /**
   * Sorts or filters loaded rows on the server and returns the new revision. The arrangement that a listing already has
   * gives it no new one. Contacts no provider.
   */
  Rpc.make("ListingArrange", {
    payload: { listingId: ListingId, arrangement: Arrangement },
    success: Listing,
    error: ListingExpired
  }),
  /**
   * The offset of a row in this revision, or a null offset. Use it to keep the selection in view after a re-sort.
   * `name` finds the first row whose name starts with the typed text, ignoring case.
   */
  Rpc.make("ListingLocate", {
    payload: {
      listingId: ListingId,
      revision: Revision,
      seek: Schema.TaggedUnion({ Key: { key: ObjectKey }, Name: { name: Schema.NonEmptyString } })
    },
    success: ListingPosition,
    error: Schema.Union([ListingExpired, RevisionStale])
  }),
  /**
   * Where the rows a client named are in this revision, for example the picked ones after a refresh. One call answers
   * for all of them, so never ask `ListingLocate` for each.
   *
   * A client may let go of a key ONLY when an answer about the revision it shows has a null offset for it AND says
   * `finished`. In any other case it keeps the key and asks again about the next revision. A failure of any kind, an
   * answer that never came included, says nothing about any key.
   */
  Rpc.make("ListingCheck", {
    payload: {
      listingId: ListingId,
      revision: Revision,
      key: Schema.Array(ObjectKey).check(Schema.isBetweenLength(1, ListingLimit.SELECTION))
    },
    success: ListingCheck,
    error: Schema.Union([ListingExpired, RevisionStale])
  }),
  /** Continues past the 100,000 pause, up to 250,000. Does nothing in any other phase. */
  Rpc.make("ListingMore", { payload: { listingId: ListingId }, success: Listing, error: ListingExpired }),
  /** Reads the location again from the first page, whatever its age. */
  Rpc.make("ListingRefresh", { payload: { listingId: ListingId }, success: Listing, error: ListingFailure }),
  /** Lets go of the listing. Safe to repeat and safe for an unknown id. */
  Rpc.make("ListingClose", { payload: { listingId: ListingId } }),

  /**
   * Freezes exactly the rows of a range of this revision, or every loaded row, so later loading cannot change what an
   * action touches. The answer says which rows those were; highlight them and not the ones asked for. Kept until released, or for 15 minutes without use.
   */
  Rpc.make("SelectionFreeze", {
    payload: {
      listingId: ListingId,
      revision: Revision,
      /** Offsets from `start` up to but not including `end`. Null means every loaded row. */
      range: Schema.NullOr(Schema.Struct({ start: Count, end: Count }))
    },
    success: Manifest,
    /** On rows that are a copy it waits until they are read again, and fails as that does. */
    error: Schema.Union([ListingExpired, RevisionStale, ProviderError])
  }),
  /** Lets go of a manifest. Safe to repeat. A planned job keeps its own copy. */
  Rpc.make("SelectionRelease", { payload: { manifestId: ManifestId } }),

  /** Get Info, read fresh from the provider. A key ending in `/` answers as a folder even without a marker. */
  Rpc.make("ObjectStat", { payload: ObjectRef, success: ObjectDetail, error: ObjectFailure }),
  /** What Quick Look can show. Only allow-listed types get a kind other than `none`. Carries no bytes. */
  Rpc.make("PreviewDescribe", { payload: ObjectRef, success: Preview, error: ObjectFailure }),
  /** Creates an empty folder marker. Fails with `ObjectConflict` when the folder or a same-named object exists. */
  Rpc.make("FolderCreate", {
    payload: { location: Location, name: EntryName },
    success: Created,
    error: Schema.Union([...RemoteFailure, ObjectConflict, ObjectUnaddressable, JobRejected])
  }),

  /**
   * Enumerates the items at the provider, never from a listing, and freezes them as the job's manifest.
   * Ends with `Ready`. Changes no object. Interrupting it drops the plan. Repeating a ready id returns its plan.
   */
  Rpc.make("JobPlan", {
    payload: { jobId: JobId, request: JobRequest },
    success: PlanEvent,
    error: PlanFailure,
    stream: true
  }),
  /**
   * Starts a planned job after the user confirmed it, and replies once the journal is durable. `count` must match
   * the plan. The job outlives this client. Repeating the call returns the running job and starts nothing.
   */
  Rpc.make("JobStart", {
    payload: { jobId: JobId, count: Count, conflict: Schema.Enum(ConflictPolicy) },
    success: Job,
    error: JobFailure
  }),
  /** Every job kept by the server, newest first, plans excluded. Includes interrupted browser uploads. */
  Rpc.make("JobList", { success: Schema.Array(Job), error: StateError }),
  /** The full job list now and after changes, at most four times a second. Drives the job panel. */
  Rpc.make("JobFeed", { success: Schema.Array(Job), error: StateError, stream: true }),
  /** One job now and after changes, at most four times a second. Ends after a settled state. */
  Rpc.make("JobWatch", { payload: { jobId: JobId }, success: Job, error: JobFailure, stream: true }),
  /** Answers the conflict a waiting job shows. An answer for another item fails with `wrong-state`. */
  Rpc.make("JobResolve", { payload: { jobId: JobId, resolution: Resolution }, success: Job, error: JobFailure }),
  /** Stops after the requests in flight and aborts open multipart uploads. Finished items stay. Repeatable. */
  Rpc.make("JobCancel", { payload: { jobId: JobId }, success: Job, error: JobFailure }),
  /**
   * Continues an interrupted, failed or canceled job from its journal, checking each unfinished item with HEAD.
   * Never offered for browser uploads, because the server cannot read the file again.
   */
  Rpc.make("JobResume", { payload: { jobId: JobId }, success: Job, error: JobFailure }),
  /** Deletes the journal of a job that is not running, after aborting its multipart uploads. Repeatable. */
  Rpc.make("JobDismiss", { payload: { jobId: JobId }, error: Schema.Union([JobRejected, StateError]) }),
  /** Skipped, failed and source-kept items, 100 at a time. */
  Rpc.make("JobReport", { payload: { jobId: JobId, offset: Count }, success: JobReport, error: JobFailure }),

  /**
   * Prepares a browser upload. Repeating it with the same id and request returns the parts already held.
   * Fails with `ObjectConflict` under Ask; ask the user, then start again with a new id and their choice. Replace
   * needs the `questionId` of that conflict and fails with a new one when something else is there by then.
   */
  Rpc.make("UploadStart", { payload: UploadRequest, success: UploadTicket, error: UploadFailure }),
  /**
   * What an interrupted upload was about, for Reselect in any tab. Start again with the same id and this request, but
   * with size and `modifiedEpoch` of the chosen file. Another file fails with `id-reused`: dismiss and use a new id.
   */
  Rpc.make("UploadDescribe", {
    payload: { uploadId: UploadId },
    success: UploadRequest,
    error: Schema.Union([UploadNotFound, StateError])
  }),
  /**
   * Completes only when every part is present and the total equals the declared size. Repeatable. Fails with
   * `ObjectConflict` when something came or changed meanwhile, and with `uncertain` when nobody can tell.
   */
  Rpc.make("UploadFinish", { payload: { uploadId: UploadId }, success: Created, error: UploadFailure }),
  /** Aborts the multipart upload and forgets it. Safe to repeat. Does not delete a finished object. */
  Rpc.make("UploadAbort", {
    payload: { uploadId: UploadId },
    error: Schema.Union([RemoteNotFound, RemoteInvalid, ProviderError, StateError])
  })
)

/** Calls that name local paths. Only the helper inside the Mac app serves them. */
export const NativeRpc = RpcGroup.make(
  /** `JobPlan` for local paths. Start, watch and resume the job with the shared calls. */
  Rpc.make("PathPlan", {
    payload: { jobId: JobId, request: PathRequest },
    success: PlanEvent,
    error: PlanFailure,
    stream: true
  }),
  /**
   * Downloads an object to a private temporary file for Quick Look, the gallery or another app. Reuses an unchanged
   * copy. Without a bound the file is meant for another app and belongs to the user from then on: no other request
   * shows, writes or deletes it. A bounded copy never takes the place of a whole one. Fails with `too-large` when
   * the bound allows no preview, and with `ObjectChanged` when the object is no longer the one that was described.
   * Interrupting it deletes the partial file.
   */
  Rpc.make("PreviewFetch", {
    payload: PreviewRequest,
    success: PreviewFile,
    error: Schema.Union([...ObjectFailure.members, ObjectChanged])
  }),
  /** Where the window was and how it looked. Never fails: what cannot be read is left at its default. */
  Rpc.make("DeskRecall", { success: Desk }),
  /** Remembers the window durably before replying. The last call wins. */
  Rpc.make("DeskSave", { payload: Desk, error: StateError }),
  /** The last word of a window that panicked. When reports may leave, it is answered once this one has. */
  Rpc.make("ReportPanic", { payload: WindowFault })
)

/** Calls that only the web page makes. */
export const PageRpc = RpcGroup.make(
  /** Tells of a defect of the page. Answered at once, whatever becomes of it. */
  Rpc.make("ReportPage", { payload: PageFault })
)

/** Rejects a call whose session has ended. The server checks it on every call, not only on the upgrade. */
export class SessionGuard extends RpcMiddleware.Service<SessionGuard>()("find3r/SessionGuard", {
  error: SessionExpired
}) {}

/**
 * What the web server serves over WebSocket. Handlers built from `FinderRpc` and `PageRpc` satisfy it. The guard covers
 * only the calls that are there when it is added, so it comes last.
 */
export const WebRpc = FinderRpc.merge(PageRpc).middleware(SessionGuard)

/** What the Mac helper serves over stdio. */
export const HelperRpc = FinderRpc.merge(NativeRpc)
