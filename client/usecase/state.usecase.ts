import { Schema } from "effect"
import { UiSchema } from "effect/ui"

import { PaneConfig, SearchScope } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { PageBuild } from "@/client/config/page.config"
import { JobAction } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, LookDefault, ViewMode } from "@/shared/config/look.config"
import { ConflictChoice, ConflictPolicy } from "@/shared/config/transfer.config"
import type { ValueOf } from "@/shared/config/value.config"
import { Look } from "@/shared/dto/desk.dto"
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
import { Location, Row, type ObjectRef, type Location as Place } from "@/shared/dto/object.dto"
import { QuestionId, ReplaceQuestion } from "@/shared/dto/question.dto"
import { Remote, RemoteId } from "@/shared/dto/remote.dto"
import { Report } from "@/shared/dto/report.dto"
import { AppStatus, CacheStat, PageVersion } from "@/shared/dto/status.dto"
import { Update } from "@/shared/dto/update.dto"
import { UploadId, UploadRequest } from "@/shared/dto/upload.dto"
import { version } from "package.json"

import { Carry } from "./carry.usecase"
import { Clipboard } from "./job.usecase"
import { IsMoving, Pane } from "./pane.usecase"
import { EmptyHistory, History } from "./place.usecase"
import { Choice, IsSeen, NoChoice } from "./selection.usecase"
import { Setting, StartSetting } from "./setting.usecase"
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
  Remove: { remoteId: RemoteId, name: Schema.String, busy: Schema.Boolean, problem: Schema.NullOr(Schema.String) },
  Setting: {}
})
export type Sheet = typeof Sheet.Type

export const CheckState = {
  ASKING: "asking",
  /** Some rows were not there, but the folder is still being read. It is asked again when there is more. */
  GROWING: "growing",
  /** There was no answer. It is asked again after a pause, or as soon as there is news of the rows. */
  RESTING: "resting",
  /** There was no answer several times. The user is told, and may ask again. */
  LOST: "lost"
} as const
export type CheckState = ValueOf<typeof CheckState>

/** The question whether each selected row is listed in the rows as they are now. */
const Check = Schema.Struct({
  /** A new one for each selection and each revision, so that an answer for another one is known as such. */
  id: Schema.Int,
  listingId: ListingId,
  revision: Revision,
  state: Schema.Enum(CheckState),
  /** Counts the questions, so that a clock ends only the one it was started for. */
  turn: Schema.Int,
  /** Questions without an answer, one after another. */
  miss: Schema.Int,
  /** How far the folder was read when this was asked. */
  loadedCount: Schema.Int,
  phase: Schema.Enum(ListingPhase)
})
export type Check = typeof Check.Type

export const FinderModel = Schema.Struct({
  mode: Schema.Enum(ViewMode),
  iconSize: Schema.Enum(IconSize),
  /** Whether a line under each icon tells its size. */
  itemInfo: Schema.Boolean,
  /** Whether the columns end with the details of the selected file. */
  detail: Schema.Boolean,
  history: History,
  /** One in list and icon view. In column view, every folder from the root and the selected one. */
  pane: Schema.Array(Pane),
  /** The pane the keyboard works in. */
  active: Schema.Int,
  /** How many panes may be live. Fewer when the server has no memory left for the active one. */
  room: Schema.Int,
  serial: Schema.Int,
  arrangement: Arrangement,
  search: Schema.Struct({ text: Schema.String, scope: Schema.Enum(SearchScope) }),
  choice: Choice,
  /**
   * The selection still being worked out by the server. Any newer choice ends it, so an answer with another id is late.
   * What it looks for is kept, to ask again when the rows change places in the meantime.
   */
  quest: Schema.NullOr(Schema.Struct({ id: Schema.Int, seek: Schema.NullOr(Seek) })),
  /** The question whether the selected rows are still listed. Null when nothing has to be asked. */
  check: Schema.NullOr(Check),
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
  /** Pixels that the active pane has for its rows, as the view measured them. */
  size: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
  clipboard: Schema.NullOr(Clipboard),
  /** `name` is the text in the field. Whatever takes the user away from the field also takes that name. */
  rename: Schema.NullOr(Schema.Struct({ row: Row, name: Schema.String, problem: Schema.NullOr(Schema.String) })),
  sheet: Schema.NullOr(Sheet),
  looking: Schema.Boolean,
  /** Get Info is open. It tells about whatever is selected. */
  info: Schema.Boolean,
  /** View Options are open. */
  option: Schema.Boolean,
  /**
   * Where the mouse went down last. Rows may move before it comes up again, so a click, a double click or a drag counts
   * only for the row that was pressed. A null key is the space beside the rows.
   */
  press: Schema.NullOr(
    Schema.Struct({
      serial: Schema.Int,
      key: Schema.NullOr(ObjectKey),
      /** It came up again on the same row. */
      clicked: Schema.Boolean,
      /** The press before it was a click on the same row. */
      again: Schema.Boolean
    })
  ),
  /** What is being dragged. Only this is dropped, whatever is selected by then. */
  carry: Schema.NullOr(Carry),
  /** Option is down while rows are dragged, so letting go copies them. */
  copying: Schema.Boolean,
  panel: Schema.Boolean,
  job: Schema.Array(Job),
  upload: Schema.Array(Upload),
  /** Addresses the browser is asked to save. The id keeps a view from asking twice when old ones are dropped. */
  download: Schema.Array(Schema.Struct({ id: Schema.Int, url: Schema.String })),
  remote: Schema.NullOr(Schema.Array(Remote)),
  remoteProblem: Schema.NullOr(Schema.String),
  /** How often each remote was saved here. */
  edition: Schema.Record(Schema.String, Schema.Int),
  status: Schema.NullOr(AppStatus),
  page: Schema.NullOr(PageVersion),
  setting: Setting,
  online: Schema.Boolean,
  epoch: Schema.Int
})
export interface FinderModel extends Schema.Schema.Type<typeof FinderModel> {}

const Trouble = { text: Schema.String, detail: Schema.NullOr(Schema.String) }

export const FinderMessage = UiSchema.TaggedEnum({
  Recalled: { look: Look, place: Schema.NullOr(Location) },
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
  /**
   * The mouse went down on a row. With `pick` that already selects, as a plain press and a right click do: it keeps a
   * selection it lands in and replaces one it does not.
   */
  PointedRow: { pane: Schema.Int, row: Row, index: Schema.Int, pick: Schema.Boolean },
  /** The mouse went down beside the rows. With `pick` that already clears the selection. */
  PointedBlank: { pane: Schema.Int, pick: Schema.Boolean },
  ClickedBlank: { pane: Schema.Int },
  /** The first and last line in sight, or items of the gallery's strip. */
  Scrolled: { serial: Schema.Int, first: Schema.Int, last: Schema.Int },
  Measured: { width: Schema.Finite, height: Schema.Finite },
  /** The selection has rested on a folder in column view. */
  RestedFolder: {},
  /** A click on a column heading. The same one again turns the order around. */
  ChangedSort: { field: Schema.Enum(SortField) },
  PickedSort: { field: Schema.Enum(SortField) },
  PickedOrder: { order: Schema.Enum(SortOrder) },
  PickedGroup: { group: Schema.Enum(GroupField) },
  PickedIconSize: { iconSize: Schema.Enum(IconSize) },
  PickedItemInfo: { on: Schema.Boolean },
  PickedDetail: { on: Schema.Boolean },
  ChangedSearch: { text: Schema.String },
  ChangedScope: { scope: Schema.Enum(SearchScope) },
  SettledSearch: {},
  /** Continues a listing that paused at its first limit. */
  AskedMore: {},
  /** Tries again to read the folder of one pane, which need not be the active one. */
  AskedRetry: { serial: Schema.Int },
  /** Tries the lost connection now instead of after the pause. */
  AskedReconnect: {},

  OpenedListing: { serial: Schema.Int, listing: Listing },
  FailedListing: { serial: Schema.Int, ...Trouble },
  ChangedListing: { listing: Listing },
  MissedArrangement: { turn: Schema.Int, ...Trouble },
  /** The server took too long to bring the rows into another arrangement. */
  SlowArrangement: { turn: Schema.Int },
  /** The pause after that is over. */
  RestedArrangement: { turn: Schema.Int },
  LostListing: { listingId: ListingId },
  LoadedWindow: { window: ListingWindow },
  MissedWindow: { listingId: ListingId, revision: Revision, offset: Schema.Int },
  /** Where a row went when the rows changed places. */
  FoundRow: { key: ObjectKey, position: ListingPosition },
  /** Where the row to select is. */
  FoundPick: { quest: Schema.Int, position: ListingPosition },
  FrozeSelection: { quest: Schema.Int, manifest: Manifest },
  MissedFreeze: { quest: Schema.Int, ...Trouble },
  MissedCheck: { check: Schema.Int, turn: Schema.Int },
  /** The pause after a question without an answer is over. */
  RestedCheck: { check: Schema.Int, turn: Schema.Int },
  /** The user wants the server to be asked again, for the arrangement or about the selection. */
  AskedCheck: {},
  /** The server took too long to say what a key or Select All chooses. */
  LostPick: { quest: Schema.NullOr(Schema.Int), awaited: Schema.NullOr(Schema.Int) },
  /** Which of the selected keys are not listed. Only when the folder was read to its end does that mean gone. */
  CheckedRow: { check: Schema.Int, gone: Schema.Array(ObjectKey), finished: Schema.Boolean },
  /** Something could not be done. The words are for the user. */
  Failed: Trouble,

  HeldCopy: { copy: Schema.Boolean },
  DraggedRow: { pane: Schema.Int, row: Row, index: Schema.Int },
  EndedDrag: {},
  /** The drag with this id was let go of on a folder. `HeldCopy` says whether to copy it. */
  DroppedRow: { target: Location, id: Schema.String },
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

  DraftedName: { name: Schema.String },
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
  /** `checked` when it answers the button. Other answers may come while that one is awaited. */
  ChangedUpdate: { update: Update, checked: Schema.Boolean },
  /** `due` is the daily look, which nobody waits for. */
  AskedUpdate: { due: Schema.Boolean },
  ChoseUpdate: { automatic: Schema.Boolean },
  MissedUpdate: { text: Schema.String, checked: Schema.Boolean },
  ChangedReport: { report: Report },
  /** The notice about reports is on the screen. */
  SawReport: {},
  ChoseReport: { enabled: Schema.Boolean },
  /** `refused` when the server took a no, but could not keep it for its next start. */
  MissedReport: { text: Schema.String, refused: Schema.Boolean },
  ChangedCache: { cache: CacheStat, cleared: Schema.Boolean },
  AskedClear: {},
  MissedCache: { text: Schema.String, cleared: Schema.Boolean },
  ClosedSheet: {},
  ClosedLook: {},
  ClosedInfo: {},
  ClosedOption: {}
})
export type FinderMessage = typeof FinderMessage.Type

export const StartModel: FinderModel = {
  mode: LookDefault.view,
  iconSize: LookDefault.iconSize,
  itemInfo: LookDefault.itemInfo,
  detail: LookDefault.detail,
  history: EmptyHistory,
  pane: [],
  active: 0,
  room: PaneConfig.LIVE,
  serial: 0,
  arrangement: { field: LookDefault.field, order: LookDefault.order, filter: "", group: LookDefault.group },
  search: { text: "", scope: SearchScope.FILTER },
  choice: NoChoice,
  quest: null,
  check: null,
  typed: "",
  awaited: null,
  wanted: null,
  reveal: null,
  seek: 0,
  size: { width: 0, height: 240 },
  clipboard: null,
  rename: null,
  sheet: null,
  looking: false,
  info: false,
  option: false,
  press: null,
  carry: null,
  copying: false,
  panel: false,
  job: [],
  upload: [],
  download: [],
  remote: null,
  remoteProblem: null,
  edition: {},
  status: null,
  page: PageBuild ? { version, pageBuild: PageBuild } : null,
  setting: StartSetting,
  online: true,
  epoch: 0
}

export const ActivePane = ({ active, pane }: FinderModel): Pane | undefined => pane[active]

/** The folder new items go to. A search has one too: the folder it was started in. */
export const ActivePlace = (model: FinderModel): Place | undefined => ActivePane(model)?.target.location

export const IsSearching = (model: FinderModel) => ActivePane(model)?.target._tag === "Search"

/**
 * Whether the selection is final. It is not while the server moves or filters the rows, freezes a selection, looks for
 * a row to select, or has not said yet which of the selected rows are still there. No action may use it before that, because it could touch something
 * else than what is highlighted a moment later.
 */
export const IsSettled = (model: FinderModel) => !IsPicking(model) && IsSeen(model.choice, ActivePane(model)?.listing)

/** Whether another selection or another order of the rows is on its way. */
export const IsPicking = (model: FinderModel) => {
  const pane = ActivePane(model)
  return model.quest !== null || model.awaited !== null || (pane !== undefined && IsMoving(pane))
}

/** Whether the rows are a copy from an earlier look, which the server still has to read again. */
export const IsCopy = (model: FinderModel) => ActivePane(model)?.listing?.seen !== undefined

export const LookOf = ({ arrangement, detail, iconSize, itemInfo, mode }: FinderModel): Look => ({
  view: mode,
  field: arrangement.field,
  order: arrangement.order,
  group: arrangement.group,
  iconSize,
  itemInfo,
  detail
})

export const RefOf = ({ bucket, remoteId }: Place, { key }: Row): ObjectRef => ({ remoteId, bucket, key })
