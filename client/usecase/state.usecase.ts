import { Schema } from "effect"
import { UiSchema } from "effect/ui"

import { SearchScope, ViewMode } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { Desk } from "@/client/repository/place.repository"
import { JobAction } from "@/shared/config/job.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { ConflictChoice, ConflictPolicy } from "@/shared/config/transfer.config"
import { Created, Job, JobId, JobPlan, JobRequest, PlanEvent } from "@/shared/dto/job.dto"
import { EntryName, ObjectKey } from "@/shared/dto/key.dto"
import {
  Arrangement,
  Listing,
  ListingId,
  ListingPosition,
  ListingWindow,
  Manifest,
  Revision
} from "@/shared/dto/listing.dto"
import { Location, ObjectRef, Row, type Location as Place } from "@/shared/dto/object.dto"
import { QuestionId, ReplaceQuestion } from "@/shared/dto/question.dto"
import { Remote, RemoteId } from "@/shared/dto/remote.dto"
import { AppStatus } from "@/shared/dto/status.dto"
import { UploadId, UploadRequest } from "@/shared/dto/upload.dto"

import { Clipboard } from "./job.usecase"
import { Pane } from "./pane.usecase"
import { EmptyHistory, History } from "./place.usecase"
import { Choice, NoChoice } from "./selection.usecase"
import { UploadEvent } from "./upload.usecase"

export const UploadPhase = {
  WAITING: "waiting",
  SENDING: "sending",
  /** The name is taken and the user has not answered yet. */
  TAKEN: "taken",
  DONE: "done",
  SKIPPED: "skipped",
  FAILED: "failed",
  CANCELED: "canceled"
} as const

/** One file on its way to a bucket. */
export const Upload = Schema.Struct({
  uploadId: UploadId,
  source: UploadId,
  location: Location,
  folder: Schema.Array(EntryName),
  name: EntryName,
  size: Schema.Int,
  sent: Schema.Int,
  phase: Schema.Enum(UploadPhase),
  /** What the server asks while the name is taken. Replace means the version it shows and no other. */
  taken: Schema.NullOr(ReplaceQuestion),
  detail: Schema.NullOr(Schema.String)
})
export interface Upload extends Schema.Schema.Type<typeof Upload> {}

/** A row to find by its key, or by how its name begins. */
export const Seek = Schema.TaggedUnion({ Key: { key: ObjectKey }, Name: { name: Schema.NonEmptyString } })
export type Seek = typeof Seek.Type

/** The one dialog on screen. */
export const Sheet = Schema.TaggedUnion({
  /** The server is still counting. */
  Counting: { jobId: JobId, request: JobRequest, count: Schema.Int, size: Schema.Int },
  Confirm: { plan: JobPlan, request: JobRequest },
  Folder: { busy: Schema.Boolean, problem: Schema.NullOr(Schema.String) },
  /** Null adds a remote. */
  Remote: { remote: Schema.NullOr(Remote) },
  Remove: { remoteId: RemoteId, name: Schema.String, busy: Schema.Boolean, problem: Schema.NullOr(Schema.String) }
})
export type Sheet = typeof Sheet.Type

export const FinderModel = Schema.Struct({
  mode: Schema.Enum(ViewMode),
  history: History,
  /** One in list and icon view. In column view, every folder from the root and the selected one. */
  pane: Schema.Array(Pane),
  /** The pane the keyboard works in. */
  active: Schema.Int,
  serial: Schema.Int,
  arrangement: Arrangement,
  search: Schema.Struct({ text: Schema.String, scope: Schema.Enum(SearchScope) }),
  choice: Choice,
  /**
   * The selection still being worked out by the server. Any newer choice ends it, so an answer with another id is late.
   * What it looks for is kept, to ask again when the rows change places in the meantime.
   */
  quest: Schema.NullOr(Schema.Struct({ id: Schema.Int, seek: Schema.NullOr(Seek) })),
  /** Letters typed so far to jump to a name. */
  typed: Schema.String,
  /** A row the keyboard went to before it was loaded. */
  awaited: Schema.NullOr(Schema.Int),
  /** A row to select once its folder has opened, such as the folder just left. */
  wanted: Schema.NullOr(ObjectKey),
  /** Asks the view to scroll. A new id repeats the request. */
  reveal: Schema.NullOr(Schema.Struct({ id: Schema.Int, index: Schema.Int, top: Schema.Boolean })),
  /** Grows each time the search field should take the focus. */
  seek: Schema.Int,
  /** Icons per line and lines per screen, as the view measured them. */
  grid: Schema.Struct({ lane: Schema.Int, line: Schema.Int }),
  clipboard: Schema.NullOr(Clipboard),
  rename: Schema.NullOr(Schema.Struct({ row: Row, problem: Schema.NullOr(Schema.String) })),
  sheet: Schema.NullOr(Sheet),
  looking: Schema.Boolean,
  info: Schema.NullOr(ObjectRef),
  panel: Schema.Boolean,
  job: Schema.Array(Job),
  upload: Schema.Array(Upload),
  /** Addresses the browser is asked to save. The id keeps a view from asking twice when old ones are dropped. */
  download: Schema.Array(Schema.Struct({ id: Schema.Int, url: Schema.String })),
  remote: Schema.NullOr(Schema.Array(Remote)),
  remoteProblem: Schema.NullOr(Schema.String),
  status: Schema.NullOr(AppStatus),
  online: Schema.Boolean,
  epoch: Schema.Int
})
export interface FinderModel extends Schema.Schema.Type<typeof FinderModel> {}

const Trouble = { text: Schema.String, detail: Schema.NullOr(Schema.String) }

export const FinderMessage = UiSchema.TaggedEnum({
  Recalled: { desk: Schema.NullOr(Desk) },
  ChangedRemote: { remote: Schema.Array(Remote) },
  FailedRemote: { text: Schema.String },
  ChangedStatus: { status: AppStatus },
  ChangedConnection: { online: Schema.Boolean, epoch: Schema.Int },
  /** The session is over. The login page takes the place of this window. */
  Expired: {},

  ChosePlace: { location: Location },
  Acted: { action: Schema.Enum(Action) },
  Stepped: { step: Schema.Enum(Step), extend: Schema.Boolean },
  Typed: { text: Schema.String },
  ForgotTyping: {},
  ClickedRow: { pane: Schema.Int, row: Row, index: Schema.Int, extend: Schema.Boolean, toggle: Schema.Boolean },
  OpenedRow: { pane: Schema.Int, row: Row, index: Schema.Int },
  /** A right click keeps a selection it lands in and replaces one it does not. */
  PointedRow: { pane: Schema.Int, row: Row, index: Schema.Int },
  ClickedBlank: { pane: Schema.Int },
  Scrolled: { serial: Schema.Int, first: Schema.Int, last: Schema.Int },
  Measured: { lane: Schema.Int, line: Schema.Int },
  ChangedSort: { field: Schema.Enum(SortField) },
  ChangedSearch: { text: Schema.String },
  ChangedScope: { scope: Schema.Enum(SearchScope) },
  SettledSearch: {},
  /** Continues a listing that paused at its first limit. */
  AskedMore: {},

  OpenedListing: { serial: Schema.Int, listing: Listing },
  FailedListing: { serial: Schema.Int, ...Trouble },
  ChangedListing: { listing: Listing },
  LostListing: { listingId: ListingId },
  LoadedWindow: { window: ListingWindow },
  MissedWindow: { listingId: ListingId, revision: Revision, offset: Schema.Int },
  /** Where a row went when the rows changed places. */
  FoundRow: { key: ObjectKey, position: ListingPosition },
  /** Where the row to select is. */
  FoundPick: { quest: Schema.Int, position: ListingPosition },
  FrozeSelection: { quest: Schema.Int, manifest: Manifest },
  /** Something could not be done. The words are for the user. */
  Failed: Trouble,

  DroppedRow: { target: Location, copy: Schema.Boolean },
  PreparedJob: { jobId: JobId, request: JobRequest },
  ChangedPlan: { jobId: JobId, event: PlanEvent },
  FailedPlan: Trouble,
  ConfirmedJob: { conflict: Schema.Enum(ConflictPolicy) },
  StartedJob: { job: Job },
  ChangedJob: { job: Schema.Array(Job) },
  ActedOnJob: { jobId: JobId, action: Schema.Enum(JobAction) },
  /** Names the question that was on the screen, which may not be the one the job asks by now. */
  AnsweredJob: {
    jobId: JobId,
    questionId: QuestionId,
    choice: Schema.Enum(ConflictChoice),
    everyItem: Schema.Boolean
  },
  ToggledPanel: { open: Schema.Boolean },

  SubmittedName: { name: Schema.String },
  CanceledRename: {},
  SubmittedFolder: { name: Schema.String },
  CreatedFolder: { location: Location, created: Created },
  FailedFolder: { text: Schema.String },

  PickedFile: { file: Schema.Array(Schema.instanceOf(File)), location: Schema.NullOr(Location) },
  EnlistedFile: {
    location: Location,
    item: Schema.Array(Schema.Struct({ uploadId: UploadId, file: Schema.instanceOf(File) }))
  },
  /** The file of an interrupted upload, chosen again. */
  ReselectedFile: { uploadId: UploadId, file: Schema.Array(Schema.instanceOf(File)) },
  DescribedUpload: { request: UploadRequest, file: Schema.instanceOf(File) },
  ChangedUpload: { uploadId: UploadId, event: UploadEvent },
  AnsweredUpload: {
    uploadId: UploadId,
    conflict: Schema.NullOr(Schema.Enum(ConflictPolicy)),
    questionId: Schema.NullOr(QuestionId)
  },
  RetriedUpload: {
    uploadId: UploadId,
    nextId: UploadId,
    conflict: Schema.Enum(ConflictPolicy),
    questionId: Schema.NullOr(QuestionId)
  },
  CanceledUpload: { uploadId: UploadId },
  DismissedUpload: { uploadId: UploadId },
  Downloaded: { url: Schema.String },

  AskedRemote: { remote: Schema.NullOr(Remote) },
  AskedRemove: { remote: Remote },
  SavedRemote: { remote: Remote },
  ConfirmedRemove: {},
  RemovedRemote: { remoteId: RemoteId },
  FailedRemove: { text: Schema.String },
  ClosedSheet: {},
  ClosedLook: {},
  ClosedInfo: {}
})
export type FinderMessage = typeof FinderMessage.Type

export const StartModel: FinderModel = {
  mode: ViewMode.LIST,
  history: EmptyHistory,
  pane: [],
  active: 0,
  serial: 0,
  arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE },
  search: { text: "", scope: SearchScope.FILTER },
  choice: NoChoice,
  quest: null,
  typed: "",
  awaited: null,
  wanted: null,
  reveal: null,
  seek: 0,
  grid: { lane: 1, line: 10 },
  clipboard: null,
  rename: null,
  sheet: null,
  looking: false,
  info: null,
  panel: false,
  job: [],
  upload: [],
  download: [],
  remote: null,
  remoteProblem: null,
  status: null,
  online: true,
  epoch: 0
}

export const ActivePane = ({ active, pane }: FinderModel): Pane | undefined => pane[active]

/** The folder new items go to. A search has one too: the folder it was started in. */
export const ActivePlace = (model: FinderModel): Place | undefined => ActivePane(model)?.target.location

export const IsSearching = (model: FinderModel) => ActivePane(model)?.target._tag === "Search"

export const RefOf = ({ bucket, remoteId }: Place, { key }: Row): ObjectRef => ({ remoteId, bucket, key })
