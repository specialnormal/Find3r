import { Equal, Schema } from "effect"
import { Command, Component } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"

import { CheckConfig, PaneConfig, SearchScope } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { CancelJob, DismissJob, PlanJob, ResolveJob, ResumeJob, StartJob } from "@/client/repository/job.repository"
import {
  ArrangeListing,
  CloseListing,
  FreezeSelection,
  CheckListing,
  LoadMore,
  LoadWindow,
  LocateRow,
  OpenListing,
  RefreshListing,
  ReleaseSelection
} from "@/client/repository/listing.repository"
import { CreateFolder } from "@/client/repository/object.repository"
import { RemoveRemote } from "@/client/repository/remote.repository"
import {
  CheckUpdate,
  ChooseReport,
  ChooseUpdate,
  ClearCache,
  RecallReport,
  RecallUpdate,
  ShowReport,
  StatCache
} from "@/client/repository/setting.repository"
import { DescribeUpload } from "@/client/repository/upload.repository"
import { JobAction, JobState } from "@/shared/config/job.config"
import { ListingLimit, ListingPhase, RowKind, SortOrder } from "@/shared/config/listing.config"
import { DefaultOrder, ViewMode } from "@/shared/config/look.config"
import { ReportNoticeNow, ReportState } from "@/shared/config/report.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobRequest } from "@/shared/dto/job.dto"
import { EntryName, ObjectKey } from "@/shared/dto/key.dto"
import { ManifestId, type Arrangement, type Listing, type ListingTarget } from "@/shared/dto/listing.dto"
import type { Location, Row } from "@/shared/dto/object.dto"
import type { QuestionId } from "@/shared/dto/question.dto"
import type { Report } from "@/shared/dto/report.dto"
import type { Update } from "@/shared/dto/update.dto"
import type { UploadId } from "@/shared/dto/upload.dto"

import { CanDo } from "./action.usecase"
import { CanTake, CarryId, IsNear } from "./carry.usecase"
import { FailureDetail, FailureText, type FinderFailure } from "./failure.usecase"
import { LaneOf, PageOf, SectionIn } from "./grid.usecase"
import { NeedConfirm } from "./job.usecase"
import { StepFrom } from "./keyboard.usecase"
import {
  EnlistFile,
  ForgetTyping,
  Notify,
  LimitArrange,
  LimitCheck,
  LimitPick,
  PrepareJob,
  RestArrange,
  RestCheck,
  RenewUpload,
  RestFolder,
  Reconnect,
  SaveLook,
  SaveObject,
  SavePlace,
  SettleSearch,
  type RecallDesk
} from "./order.usecase"
import {
  Adopt,
  Ask,
  DropNeed,
  DropStale,
  FolderTarget,
  HasNews,
  IsLoading,
  IsMoving,
  LiveListing,
  MakePane,
  PaneState,
  PutWindow,
  RowAt,
  RowCount,
  RowNow,
  RowsBetween,
  SearchTarget,
  Sleep,
  SoughtBy,
  WaitState,
  type Pane
} from "./pane.usecase"
import { Above, CurrentPlace, Forget, Go, Inside, SamePlace, Trail, Visit } from "./place.usecase"
import { VisibleOf } from "./section.usecase"
import {
  ChoiceCount,
  Freeze,
  HasUnsafe,
  IsChosen,
  IsSeen,
  NoChoice,
  OnlyRow,
  PickRange,
  PickRow,
  Resettle,
  See,
  ToggleRow,
  ToSelection,
  type Choice
} from "./selection.usecase"
import {
  ActivePane,
  ActivePlace,
  FinderMessage,
  IsSearching,
  CheckState,
  type Check,
  IsCopy,
  IsSettled,
  LookOf,
  RefOf,
  Seek,
  Sheet,
  UploadPhase,
  type FinderModel,
  type Upload
} from "./state.usecase"
import { FolderOf, SendUpload, UploadProblem, type UploadEvent } from "./upload.usecase"

/** Every service an order may need. */
export type FinderService =
  | ArrangeListing
  | CancelJob
  | CheckUpdate
  | ChooseReport
  | ChooseUpdate
  | ClearCache
  | CloseListing
  | CreateFolder
  | DescribeUpload
  | DismissJob
  | FreezeSelection
  | CheckListing
  | LoadMore
  | LoadWindow
  | LocateRow
  | Notify
  | OpenListing
  | PlanJob
  | RecallDesk
  | RecallReport
  | RecallUpdate
  | Reconnect
  | RefreshListing
  | ReleaseSelection
  | RemoveRemote
  | ResolveJob
  | ResumeJob
  | SaveLook
  | SaveObject
  | SavePlace
  | SendUpload
  | ShowReport
  | StartJob
  | StatCache

export type Order = Command.Command<FinderMessage | Component.Noop, FinderService>
/** The next state and the work it starts. */
export type Next = readonly [FinderModel, ReadonlyArray<Order>]

const stay = (model: FinderModel): Next => [model, []]
const also = ([model, order]: Next, ...more: ReadonlyArray<Order>): Next => [model, [...order, ...more]]
const then = ([model, order]: Next, next: (model: FinderModel) => Next): Next => also(next(model), ...order)

const told = (failure: FinderFailure) => ({ text: FailureText(failure), detail: FailureDetail(failure) })
/** An ended session leads to the login page wherever it shows up. */
const failed = (failure: FinderFailure, say: (trouble: ReturnType<typeof told>) => FinderMessage): FinderMessage =>
  failure._tag === "SessionExpired" ? FinderMessage.Expired() : say(told(failure))
const complain = (failure: FinderFailure) => failed(failure, FinderMessage.Failed)

const missedUpdate = (checked: boolean) => (failure: FinderFailure) =>
  failed(failure, ({ text }) => FinderMessage.MissedUpdate({ text, checked }))
const missedCache = (cleared: boolean) => (failure: FinderFailure) =>
  failed(failure, ({ text }) => FinderMessage.MissedCache({ text, cleared }))
const changedUpdate =
  (checked: boolean) =>
  (update: Update): FinderMessage =>
    FinderMessage.ChangedUpdate({ update, checked })
/** What is known about newer versions. The server asks nobody for it. */
export const AskUpdate = (): Order =>
  Command.match(RecallUpdate.make(), { onSuccess: changedUpdate(false), onFailure: missedUpdate(false) })

const changedReport = (report: Report): FinderMessage => FinderMessage.ChangedReport({ report })
const missedReport = (isNo: boolean) => (failure: FinderFailure) =>
  failed(failure, ({ text }) => FinderMessage.MissedReport({ text, refused: isNo && failure._tag === "StateError" }))
export const AskReport = (): Order =>
  Command.match(RecallReport.make({ payload: { notice: ReportNoticeNow } }), {
    onSuccess: changedReport,
    onFailure: missedReport(false)
  })

const edit = (model: FinderModel, at: number, change: (pane: Pane) => Pane): FinderModel => ({
  ...model,
  pane: model.pane.map((pane, index) => (index === at ? change(pane) : pane))
})
const paneOf = ({ pane }: FinderModel, listingId: string) =>
  pane.findIndex(({ listing }) => listing?.listingId === listingId)

// ---- Opening places

const arrangementAt = ({ active, arrangement }: FinderModel, at: number): Arrangement =>
  at === active ? arrangement : { ...arrangement, filter: "" }

const openAt = (model: FinderModel, at: number): Order[] => {
  const pane = model.pane[at]
  if (!pane) return []
  const { serial, target } = pane
  return [
    Command.match(OpenListing.make({ target, arrangement: arrangementAt(model, at) }), {
      onSuccess: (listing) => FinderMessage.OpenedListing({ serial, listing }),
      onFailure: (failure) => failed(failure, (trouble) => FinderMessage.FailedListing({ serial, ...trouble }))
    })
  ]
}

/** Asks for another arrangement of one pane. `miss` counts the times this was asked in vain. */
const rearrange = (model: FinderModel, at: number, wanted: Arrangement, miss: number): Next => {
  const listing = model.pane[at] && LiveListing(model.pane[at])
  if (!listing) return stay(model)
  const { listingId, loadedCount, phase, revision } = listing
  const turn = model.serial + 1
  const wait = { turn, miss, state: WaitState.ASKING, revision, loadedCount, phase }
  return [
    { ...edit(model, at, (old) => ({ ...old, sought: wanted, wait })), serial: turn },
    [
      Command.match(ArrangeListing.make({ listingId, arrangement: wanted }), {
        onSuccess: (changed) => FinderMessage.ChangedListing({ listing: changed }),
        onFailure: (failure) =>
          failure._tag === "ListingExpired"
            ? FinderMessage.LostListing({ listingId })
            : failed(failure, (trouble) => FinderMessage.MissedArrangement({ turn, ...trouble }))
      }),
      LimitArrange.make({ turn })
    ]
  ]
}

/** Does the same to each pane, one after another. */
const each = (model: FinderModel, change: (model: FinderModel, pane: Pane, at: number) => Next): Next =>
  model.pane.reduce<Next>((done, pane, at) => then(done, (next) => change(next, pane, at)), stay(model))

/**
 * Brings listings in line with the arrangement their pane should have now. What counts is what each was last asked for:
 * its rows may still be on their way to another arrangement than the one they have.
 */
const conform = (model: FinderModel, only?: number): Next =>
  each(model, (next, pane, at) => {
    const wanted = arrangementAt(next, at)
    const right = !LiveListing(pane) || (only !== undefined && at !== only) || Equal.equals(SoughtBy(pane), wanted)
    return right ? stay(next) : rearrange(next, at, wanted, 0)
  })

const waiting = ({ pane }: FinderModel, turn: number) => pane.findIndex(({ wait }) => wait?.turn === turn)

/**
 * Sees to it that rows follow the arrangement asked for, however late. An answer to an earlier question is as good, and
 * so is news of the listing: either may show the rows as they should be.
 */
const insist = (model: FinderModel): Next =>
  each(model, (next, pane, at) => {
    const { sought, wait } = pane
    if (sought === null || !IsMoving(pane)) {
      // An older arrangement may still arrive, and this question brings the right one back.
      return wait === null || wait.state === WaitState.ASKING
        ? stay(next)
        : stay(edit(next, at, (old) => ({ ...old, wait: null })))
    }
    const again = wait === null || (wait.state !== WaitState.ASKING && HasNews(pane, wait))
    return again ? rearrange(next, at, sought, wait?.miss ?? 0) : stay(next)
  })

/** Shows these targets, keeping panes that are already there so that columns do not blink. `tidy` opens the new ones. */
const show = (model: FinderModel, target: ReadonlyArray<ListingTarget>, active: number): FinderModel => {
  let { serial } = model
  const pane = target.map((one, at) => {
    const old = model.pane.find((item) => Equal.equals(item.target, one))
    const { filter } = arrangementAt({ ...model, active }, at)
    return old && old.problem === null && (SoughtBy(old)?.filter ?? filter) === filter ? old : MakePane(++serial, one)
  })
  return { ...model, pane, active, serial }
}

const rest = {
  choice: NoChoice,
  quest: null,
  typed: "",
  awaited: null,
  wanted: null,
  reveal: null,
  rename: null,
  looking: false
} as const

/** Goes to a folder. `wanted` names a row to select there. */
const go = (model: FinderModel, location: Location, wanted: ObjectKey | null = null): Next => {
  const target = model.mode === ViewMode.COLUMN ? Trail(location).map(FolderTarget) : [FolderTarget(location)]
  return seekWanted(
    show(
      {
        ...model,
        ...rest,
        wanted,
        room: PaneConfig.LIVE,
        history: Visit(model.history, location),
        search: { ...model.search, text: "" },
        arrangement: { ...model.arrangement, filter: "" }
      },
      target,
      target.length - 1
    )
  )
}

/** The row in `place` that leads down to `below`, so that going up or back selects where one came from. */
const doorTo = (place: Location, below: Location | undefined): ObjectKey | null => {
  if (!below || below.bucket !== place.bucket || below.remoteId !== place.remoteId) return null
  if (below.prefix === place.prefix || !below.prefix.startsWith(place.prefix)) return null
  const name = below.prefix.slice(place.prefix.length).split("/")[0]
  return ObjectKey.make(`${place.prefix}${name}/`)
}

const travel = (model: FinderModel, by: -1 | 1): Next => {
  const history = Go(model.history, by)
  const place = CurrentPlace(history)
  return place && history !== model.history
    ? go({ ...model, history }, place, doorTo(place, ActivePlace(model)))
    : stay(model)
}

/** The active pane's listing, while the server knows it. */
const openListing = (model: FinderModel): Listing | null => {
  const pane = ActivePane(model)
  return pane ? LiveListing(pane) : null
}

/** Whether an answer is about the rows as they are now. */
const isCurrent = (model: FinderModel, { listingId, revision }: Pick<Listing, "listingId" | "revision">) => {
  const listing = openListing(model)
  return listing?.listingId === listingId && listing.revision === revision
}

/** Finds out where a row went, to keep it in view. */
const locate = ({ listingId, revision }: Listing, key: ObjectKey): Order =>
  Command.match(LocateRow.make({ listingId, revision, seek: Seek.cases.Key.make({ key }) }), {
    onSuccess: (position) => FinderMessage.FoundRow({ key, position }),
    // The rows moved again. The next change of the listing starts another search.
    onFailure: ignore
  })

/** Starts working out a selection. Whatever was being worked out before no longer counts. */
const inquire = (model: FinderModel, seek: Seek | null) => {
  const serial = model.serial + 1
  return { ...model, serial, quest: { id: serial, seek }, awaited: null }
}

/** Looks for a row in order to select it. */
const pursue = (model: FinderModel, seek: Seek): Next => {
  const listing = openListing(model)
  if (!listing) return stay(model)
  const { listingId, revision } = listing
  const next = inquire(model, seek)
  const quest = next.quest.id
  return [
    next,
    [
      Command.match(LocateRow.make({ listingId, revision, seek }), {
        onSuccess: (position) => FinderMessage.FoundPick({ quest, position }),
        onFailure: ignore
      })
    ]
  ]
}

const seekWanted = (model: FinderModel): Next => {
  const { wanted } = model
  return wanted !== null && openListing(model)
    ? pursue({ ...model, wanted: null }, Seek.cases.Key.make({ key: wanted }))
    : stay(model)
}

// ---- Selecting

const reveal = (model: FinderModel, index: number, top = false): FinderModel => ({
  ...model,
  reveal: { id: (model.reveal?.id ?? 0) + 1, index, top }
})

/**
 * In column view a selected folder opens beside its parent, and anything else closes the columns after it. The keyboard
 * passes many folders on its way, so there one opens only after a rest, unless it is open already.
 */
const unfold = (model: FinderModel, quick: boolean): Next => {
  const place = ActivePlace(model)
  if (model.mode !== ViewMode.COLUMN || !place || IsSearching(model)) return stay(model)
  const { active } = model
  const row = OnlyRow(model.choice)
  const upTo = (end: number) => ({
    ...model,
    history: Visit(model.history, place),
    pane: model.pane.slice(0, end)
  })
  const child = row?.kind === RowKind.FOLDER && row.addressable ? FolderTarget(Inside(place, row)) : undefined
  if (!child) return stay(upTo(active + 1))
  if (Equal.equals(model.pane[active + 1]?.target, child)) return stay(upTo(active + 2))
  const kept = upTo(active + 1)
  return quick
    ? stay(show(kept, [...kept.pane.map(({ target }) => target), child], active))
    : [kept, [RestFolder.make()]]
}

const choose = (model: FinderModel, choice: Choice, quick = false): Next =>
  unfold({ ...model, choice, quest: null, awaited: null, rename: null }, quick)

/** Chooses rows that were just read from the listing as it is now. */
const chooseSeen = (model: FinderModel, choice: Choice, quick = false): Next =>
  choose(model, See(choice, ActivePane(model)?.listing), quick)

/** Asks for exactly the rows listed here. The server may have read more by now, and those nobody has seen. */
const freeze = (model: FinderModel, pane: Pane, range: { readonly start: number; readonly end: number }): Next => {
  const listing = LiveListing(pane)
  if (!listing) return stay(model)
  const { listingId, revision } = listing
  const next = inquire(model, null)
  const quest = next.quest.id
  return [
    next,
    [
      Command.match(FreezeSelection.make({ listingId, revision, range }), {
        onSuccess: (manifest) => FinderMessage.FrozeSelection({ quest, manifest }),
        onFailure: (failure) => failed(failure, (trouble) => FinderMessage.MissedFreeze({ quest, ...trouble }))
      })
    ]
  ]
}

const pickAt = (model: FinderModel, index: number, extend: boolean, quick = false): Next => {
  const pane = ActivePane(model)
  if (!pane) return stay(model)
  if (extend) {
    const anchor = model.choice.anchor ?? model.choice.cursor ?? index
    const range = { start: Math.min(anchor, index), end: Math.max(anchor, index) + 1 }
    const row =
      range.end - range.start <= ListingLimit.SELECTION ? RowsBetween(pane, range.start, range.end) : undefined
    if (row) return chooseSeen(model, PickRange({ ...model.choice, anchor }, row, index), quick)
    return freeze({ ...model, choice: { ...model.choice, anchor, cursor: index } }, pane, range)
  }
  const row = RowNow(pane, index)
  if (row) return chooseSeen(model, PickRow(row, index))
  // Not loaded yet, as after End in a long folder. Its window is asked for and the choice follows.
  return stay(edit({ ...model, awaited: index }, model.active, (old) => ({ ...old, first: index, last: index })))
}

const goAt = (model: FinderModel, index: number, extend = false): Next =>
  then(pickAt(model, index, extend), (next) => stay(reveal(next, index)))

const selectAll = (model: FinderModel): Next => {
  const pane = ActivePane(model)
  if (!pane || RowCount(pane) === 0) return stay(model)
  const count = RowCount(pane)
  const row = count <= ListingLimit.SELECTION ? RowsBetween(pane, 0, count) : undefined
  return row
    ? chooseSeen(model, { ...PickRange(NoChoice, row, 0), anchor: 0 })
    : freeze(model, pane, { start: 0, end: count })
}

/** Makes a pane the active one. Leaving a column ends its filter and its selection. */
const enter = (model: FinderModel, at: number): Next => {
  if (at === model.active || !model.pane[at]) return stay(model)
  const next = {
    ...model,
    ...rest,
    active: at,
    search: { ...model.search, text: "" },
    arrangement: { ...model.arrangement, filter: "" }
  }
  return model.arrangement.filter === "" ? stay(next) : conform(next)
}

/** Right goes into the selected folder, which opens at once for that. */
const deeper = (model: FinderModel): Next => {
  if (ChoiceCount(model.choice) === 0) return goAt(model, 0)
  if (OnlyRow(model.choice)?.kind !== RowKind.FOLDER) return stay(model)
  return then(unfold(model, true), (next) => {
    const child = next.pane[next.active + 1]
    if (!child || child.state === PaneState.FAILED) return stay(next)
    if (RowCount(child) > 0) return then(enter(next, next.active + 1), (inner) => goAt(inner, 0))
    // Still on its way: its first row is selected once it is there.
    return IsLoading(child) ? then(enter(next, next.active + 1), (inner) => stay({ ...inner, awaited: 0 })) : stay(next)
  })
}

const shallower = (model: FinderModel): Next => {
  const place = ActivePlace(model)
  if (!place || model.active === 0) return stay(model)
  return then(enter(model, model.active - 1), (next) => seekWanted({ ...next, wanted: ObjectKey.make(place.prefix) }))
}

const step = (model: FinderModel, message: { readonly step: Step; readonly extend: boolean }): Next => {
  const pane = ActivePane(model)
  if (!pane) return stay(model)
  if (model.mode === ViewMode.COLUMN && !IsSearching(model)) {
    if (message.step === Step.RIGHT) return deeper(model)
    if (message.step === Step.LEFT) return shallower(model)
  }
  // With nothing selected the keyboard has no place, whatever was clicked last. A step enters the rows anew.
  const anew = ChoiceCount(model.choice) === 0
  const index = StepFrom(anew ? null : model.choice.cursor, message.step, {
    mode: model.mode,
    section: SectionIn(model, pane),
    page: PageOf(model)
  })
  return index === undefined ? stay(model) : goAt(model, index, message.extend && !anew)
}

// ---- Jobs

const sourceOf = (place: Location | undefined, choice: Choice) => {
  const selection = ToSelection(choice)
  return place && selection && { remoteId: place.remoteId, bucket: place.bucket, selection }
}

const prepare = (model: FinderModel, request: JobRequest): Next => [model, [PrepareJob.make({ request })]]

const paste = (model: FinderModel, tag: "Copy" | "Move"): Next => {
  const { clipboard } = model
  const target = ActivePlace(model)
  const source = clipboard && sourceOf(clipboard.source, clipboard.choice)
  return source && target ? prepare(model, JobRequest.cases[tag].make({ source, target })) : stay(model)
}

const start = (
  model: FinderModel,
  sheet: Extract<Sheet, { readonly _tag: "Confirm" }>,
  conflict: ConflictPolicy
): Next => {
  const { count, jobId } = sheet.plan
  return [
    { ...model, sheet: null },
    [
      Command.match(StartJob.make({ jobId, count, conflict }), {
        onSuccess: (job) => FinderMessage.StartedJob({ job }),
        onFailure: complain
      })
    ]
  ]
}

// ---- Uploads

interface Resending {
  readonly conflict: ConflictPolicy
  readonly contentType?: string | null
  readonly replace?: QuestionId | null | undefined
}

/** An upload is known by the same id here and on the server, so letting go of one lets go of both. */
const forgetUpload = (model: FinderModel, id: UploadId): FinderModel => ({
  ...model,
  upload: model.upload.filter(({ uploadId }) => uploadId !== id)
})

const refuse = (detail: string) => Notify.make({ title: "Some files cannot be uploaded", detail })

const editUpload = (model: FinderModel, uploadId: string, change: Partial<Upload>): FinderModel => ({
  ...model,
  upload: model.upload.map((item) => (item.uploadId === uploadId ? { ...item, ...change } : item))
})

const sendUpload = (
  item: Upload,
  file: File | null,
  { conflict, contentType = null, replace = null }: Resending
): Order =>
  SendUpload.make({
    uploadId: item.uploadId,
    source: item.source,
    file,
    location: item.location,
    folder: item.folder,
    name: item.name,
    conflict,
    contentType,
    replace
  }).pipe(Command.map((event) => FinderMessage.ChangedUpload({ uploadId: item.uploadId, event })))

const onUpload = (model: FinderModel, uploadId: UploadId, event: UploadEvent): Next => {
  const change = (next: Partial<Upload>) => stay(editUpload(model, uploadId, next))
  switch (event._tag) {
    case "Started":
      return change({ phase: UploadPhase.SENDING })
    case "Progress":
      return change({ sent: event.sent })
    case "Done":
      return change({ phase: UploadPhase.DONE })
    case "Skipped":
      return change({ phase: UploadPhase.SKIPPED })
    case "Taken":
      return stay({
        ...editUpload(model, uploadId, { phase: UploadPhase.TAKEN, taken: event.question, sent: 0 }),
        panel: true
      })
    case "Mismatched":
      // Another file was chosen for an interrupted upload: that one is over, and this one begins under its own id.
      return [
        model,
        [
          Command.match(DismissJob.make({ jobId: uploadId }), { onSuccess: ignore, onFailure: complain }),
          RenewUpload.make({ uploadId, conflict: ConflictPolicy.ASK, questionId: null })
        ]
      ]
    case "Failed":
      return change({ phase: UploadPhase.FAILED, detail: event.detail })
    case "Expired":
      return change({ phase: UploadPhase.FAILED, detail: "Your session ended." })
  }
}

// ---- Views and searching

const changeMode = (model: FinderModel, mode: ViewMode): Next => {
  const pane = ActivePane(model)
  if (mode === model.mode) return stay(model)
  const next = { ...model, mode, reveal: null }
  if (!pane) return stay(next)
  const place = pane.target.location
  if (IsSearching(model) || mode !== ViewMode.COLUMN) {
    const alone = { ...next, pane: [pane], active: 0 }
    const { cursor } = model.choice
    return stay(cursor === null ? alone : reveal(alone, cursor))
  }
  const trail = Trail(place).map(FolderTarget)
  return unfold(show(next, trail, trail.length - 1), true)
}

const arrange = (model: FinderModel, change: Partial<Arrangement>): Next => {
  const arrangement = { ...model.arrangement, ...change }
  if (Equal.equals(arrangement, model.arrangement)) return stay(model)
  const next = {
    ...model,
    arrangement,
    pane: model.pane.map((pane, at) => (at === model.active ? { ...pane, first: 0 } : pane))
  }
  return conform(ChoiceCount(model.choice) === 0 ? reveal(next, 0, true) : next)
}

const filterOf = (model: FinderModel) =>
  model.search.scope === SearchScope.FILTER ? Array.from(model.search.text).slice(0, 100).join("") : ""

/** Applies the search field: a filter works on loaded rows at once, a prefix search waits for a pause in typing. */
const search = (model: FinderModel): Next => {
  const next = arrange({ ...model, choice: NoChoice, quest: null, awaited: null }, { filter: filterOf(model) })
  return IsSearching(model) || model.search.scope === SearchScope.PREFIX ? also(next, SettleSearch.make()) : next
}

const settle = (model: FinderModel): Next => {
  const place = ActivePlace(model)
  if (!place) return stay(model)
  if (model.search.scope === SearchScope.PREFIX && model.search.text !== "") {
    return stay(show({ ...model, ...rest }, [SearchTarget(place, model.search.text)], 0))
  }
  if (!IsSearching(model)) return stay(model)
  const { search: kept } = model
  return then(go(model, place), (back) => search({ ...back, search: kept }))
}

// ---- Actions

const reload = (model: FinderModel, at: number): Next => {
  const pane = model.pane[at]
  if (!pane) return stay(model)
  const listing = LiveListing(pane)
  // `tidy` opens a pane that sleeps where it should not.
  if (!listing) return stay(pane.state === PaneState.FAILED ? edit(model, at, Sleep) : model)
  const { listingId } = listing
  return [
    model,
    [
      Command.match(RefreshListing.make({ listingId }), {
        onSuccess: (changed) => FinderMessage.ChangedListing({ listing: changed }),
        onFailure: (failure) =>
          failure._tag === "ListingExpired" ? FinderMessage.LostListing({ listingId }) : complain(failure)
      })
    ]
  ]
}

/** Goes into a folder, or shows a file. */
const open = (model: FinderModel, row: Row): Next => {
  const place = ActivePlace(model)
  if (!place || !row.addressable) return stay(model)
  return row.kind === RowKind.FOLDER ? go(model, Inside(place, row)) : stay({ ...model, looking: true })
}

const act = (model: FinderModel, action: Action): Next => {
  if (!CanDo(model, action)) return stay(model)
  const place = ActivePlace(model)
  const only = OnlyRow(model.choice)
  switch (action) {
    case Action.OPEN:
      return only ? open(model, only) : stay(model)
    case Action.PARENT: {
      if (!place) return stay(model)
      const above = IsSearching(model) ? place : Above(place)
      return above ? go(model, above, doorTo(above, place)) : stay(model)
    }
    case Action.BACK:
      return travel(model, -1)
    case Action.FORWARD:
      return travel(model, 1)
    case Action.SETTING:
      // Another window may have changed any of it.
      return [
        {
          ...model,
          sheet: Sheet.cases.Setting.make({}),
          setting: { ...model.setting, updateProblem: null, reportProblem: null, cacheProblem: null, cleared: false }
        },
        [
          AskUpdate(),
          AskReport(),
          Command.match(StatCache.make(), {
            onSuccess: (cache): FinderMessage => FinderMessage.ChangedCache({ cache, cleared: false }),
            onFailure: missedCache(false)
          })
        ]
      ]
    case Action.RENAME:
      return stay(only ? { ...model, rename: { row: only, name: only.name, problem: null } } : model)
    case Action.LOOK:
      return stay({ ...model, looking: !model.looking })
    case Action.INFO:
      return stay({ ...model, info: !model.info })
    case Action.NEW_FOLDER:
      return stay({ ...model, sheet: Sheet.cases.Folder.make({ busy: false, problem: null }) })
    case Action.DELETE: {
      const source = sourceOf(place, model.choice)
      return source ? prepare(model, JobRequest.cases.Delete.make({ source })) : stay(model)
    }
    case Action.COPY:
      return stay(place ? { ...model, clipboard: { source: place, choice: model.choice } } : model)
    case Action.PASTE:
      return paste(model, "Copy")
    case Action.MOVE:
      return paste(model, "Move")
    case Action.DOWNLOAD:
      return [model, place ? model.choice.row.map((row) => SaveObject.make({ ref: RefOf(place, row) })) : []]
    case Action.REFRESH:
      return reload(model, model.active)
    case Action.VIEW_ICON:
      return changeMode(model, ViewMode.ICON)
    case Action.VIEW_LIST:
      return changeMode(model, ViewMode.LIST)
    case Action.VIEW_COLUMN:
      return changeMode(model, ViewMode.COLUMN)
    case Action.VIEW_GALLERY:
      return changeMode(model, ViewMode.GALLERY)
    case Action.VIEW_OPTION:
      return stay({ ...model, option: !model.option })
    case Action.SELECT_ALL:
      return selectAll(model)
    case Action.CLEAR:
      if (model.looking) return stay({ ...model, looking: false })
      if (model.option) return stay({ ...model, option: false })
      if (model.search.text !== "") return search({ ...model, search: { ...model.search, text: "" } })
      return choose(model, NoChoice)
    case Action.SEARCH:
      return stay({ ...model, seek: model.seek + 1 })
    case Action.UPLOAD:
      return [
        model,
        [HtmlFiles.pick(({ files }) => FinderMessage.PickedFile({ file: files, location: null }), { multiple: true })]
      ]
  }
}

const rename = (model: FinderModel, name: string): Next => {
  const place = ActivePlace(model)
  if (!model.rename || !place) return stay(model)
  const { row } = model.rename
  if (name === row.name) return stay({ ...model, rename: null })
  if (!Schema.is(EntryName)(name)) {
    const problem = name === "" ? "Enter a name." : "A name cannot contain “/” or be “.” or “..”."
    return stay({ ...model, rename: { row, name, problem } })
  }
  const request = JobRequest.cases.Rename.make({ source: RefOf(place, row), name })
  return prepare({ ...model, rename: null }, request)
}

/** What takes the user away from a name being typed also takes that name, or gives it up when it is not one. */
const leaveName = (model: FinderModel): Next =>
  model.rename ? then(rename(model, model.rename.name), (next) => stay({ ...next, rename: null })) : stay(model)

/** Whether the row is still where it was when it was clicked. */
const isInPlace = (model: FinderModel, { key }: Row, index: number) => {
  const pane = ActivePane(model)
  return pane !== undefined && RowNow(pane, index)?.key === key
}

/** Notes where the mouse went down. */
const press = (model: FinderModel, at: number, key: ObjectKey | null): FinderModel => {
  const serial = model.pane[at]?.serial
  if (serial === undefined) return { ...model, press: null }
  const old = model.press
  const again = old !== null && old.clicked && old.serial === serial && old.key === key
  return { ...model, press: { serial, key, clicked: false, again } }
}

/** Whether the mouse went down on this row of this pane, or on the space beside the rows of it. */
const isPressed = ({ pane, press: last }: FinderModel, at: number, key: ObjectKey | null) =>
  last !== null && last.serial === pane[at]?.serial && last.key === key

/**
 * Follows a click, unless the rows moved while the mouse was down and it came up on something else. A click that comes
 * without a press is one from the keyboard or a screen reader.
 */
const release = (model: FinderModel, at: number, key: ObjectKey | null, next: (model: FinderModel) => Next): Next => {
  const { press: last } = model
  if (last === null || last.clicked) return next(model)
  return isPressed(model, at, key)
    ? next({ ...model, press: { ...last, clicked: true } })
    : stay({ ...model, press: null })
}

/** Goes where a click went: a name being typed is taken first, then the column under the pointer has the keyboard. */
const visit = (model: FinderModel, at: number): Next => then(leaveName(model), (next) => enter(next, at))

/** Lines are about to change their height, and with it their place. */
const keepSight = (model: FinderModel): FinderModel =>
  model.mode === ViewMode.ICON ? reveal(model, ActivePane(model)?.first ?? 0, true) : model

/** Rows chosen by key alone, for when their offsets are not known. Whether they are still there is asked at once. */
const named = (row: ReadonlyArray<Row>): Choice => ({ ...NoChoice, row })
const pointAt = (model: FinderModel, row: Row, index: number): Next =>
  isInPlace(model, row, index) ? chooseSeen(model, PickRow(row, index), true) : choose(model, named([row]), true)

/** A row that was taken out leaves the keyboard on the nearest one that is still selected, as in Finder. */
const beside = (model: FinderModel, choice: Choice, index: number): Choice => {
  const pane = ActivePane(model)
  const { frozen, row } = choice
  if (!pane || frozen || row.length === 0 || row.length > model.choice.row.length) return choice
  const key = new Set<string>(row.map((one) => one.key))
  const isThere = (at: number) => key.has(RowNow(pane, at)?.key ?? "")
  // The rows near a click are here. Those of a long way off are not worth looking for.
  for (let step = 1; step <= ListingLimit.SELECTION; step++) {
    const at = [index - step, index + step].find(isThere)
    if (at !== undefined) return { ...choice, anchor: at, cursor: at }
  }
  return choice
}

const click = (model: FinderModel, message: Extract<FinderMessage, { readonly _tag: "ClickedRow" }>): Next => {
  const { extend, index, row, toggle } = message
  const inPlace = isInPlace(model, row, index)
  if (extend && inPlace) return pickAt(model, index, true, true)
  if (!toggle) return pointAt(model, row, index)
  // Whether a row that has moved is in a frozen selection is not known here.
  if (!inPlace && model.choice.frozen) return stay(model)
  const choice = ToggleRow(model.choice, row, index)
  if (choice && !inPlace) return choose(model, named(choice.row), true)
  // The rows that were chosen before may still have to be looked for.
  if (choice) {
    return (ChoiceCount(model.choice) === 0 ? chooseSeen : choose)(model, beside(model, choice, index), true)
  }
  const detail = "Use Shift or Select All instead."
  return [model, [Notify.make({ title: "This selection cannot grow one by one", detail })]]
}

/**
 * Starts a drag. It takes the selection when the pressed row is in it, and otherwise that row alone, which is then
 * selected. Pressing with Option selects nothing before, so the row under the pointer has the last word here.
 */
const lift = (model: FinderModel, row: Row, index: number): Next => {
  const pane = ActivePane(model)
  if (!pane || !row.addressable) return stay(model)
  const { choice } = model
  const together = IsSettled(model) && IsChosen(choice, row, index) && (!choice.frozen || isInPlace(model, row, index))
  return then(together ? stay(model) : pointAt(model, row, index), (next) => {
    const { target } = pane
    const carry = {
      id: CarryId(pane, row),
      source: target.location,
      search: target._tag === "Search",
      choice: next.choice
    }
    return stay({ ...next, carry: HasUnsafe(next.choice) ? null : carry })
  })
}

/** Why a drop does nothing. Both apps use the same words. */
const Refusal = {
  CHANGED: { title: "The selection changed during the drag.", detail: "Nothing was moved or copied." },
  UNSETTLED: { title: "The selection is still being checked.", detail: "Try again in a moment." }
} as const

/** After the rows changed places: offsets mean something else now, and a row being looked for is looked for again. */
const resume = (model: FinderModel): Next =>
  model.quest?.seek
    ? pursue(model, model.quest.seek)
    : // The first row is the first one in any order.
      stay({ ...model, awaited: model.awaited === 0 ? 0 : null })

const isWaiting = ({ state }: { readonly state: JobState }) => state === JobState.WAITING

const respond = (model: FinderModel, message: FinderMessage): Next => {
  switch (message._tag) {
    case "Recalled": {
      const { look, place } = message
      const { detail, field, group, iconSize, itemInfo, order, view } = look
      const arrangement = { ...model.arrangement, field, order, group }
      const next = { ...model, mode: view, iconSize, itemInfo, detail, arrangement }
      return place && !ActivePlace(model) ? go(next, place) : stay(next)
    }
    case "ChangedRemote":
      return stay({ ...model, remote: message.remote, remoteProblem: null })
    case "FailedRemote":
      return stay({ ...model, remoteProblem: message.text })
    case "ChangedStatus": {
      // Without a compiled page identity the first answer is our baseline.
      const { version, pageBuild } = message.status
      const page = model.page ?? (pageBuild === undefined ? { version } : { version, pageBuild })
      return stay({ ...model, page, status: message.status })
    }
    case "ChangedConnection": {
      const { epoch, online } = message
      // The server forgot what the old socket had open. A pane that could not open gets another chance too.
      const pane = model.pane.map((one) =>
        epoch > model.epoch && (model.epoch > 0 || one.problem !== null) ? Sleep(one) : one
      )
      return stay({ ...model, online, epoch, pane })
    }
    // The component passes this on to the session.
    case "Expired":
      return stay(model)

    case "ChosePlace": {
      const place = ActivePlace(model)
      return place && SamePlace(place, message.location) && !IsSearching(model)
        ? stay(model)
        : then(leaveName(model), (next) => go(next, message.location))
    }
    case "Acted":
      return then(leaveName(model), (next) => act(next, message.action))
    case "Stepped":
      return step(model, message)
    case "Typed": {
      if (!openListing(model)) return stay(model)
      const typed = model.typed + message.text
      return also(pursue({ ...model, typed }, Seek.cases.Name.make({ name: typed })), ForgetTyping.make())
    }
    case "ForgotTyping":
      return stay({ ...model, typed: "" })
    case "PointedRow": {
      const { index, pane, pick, row } = message
      const pressed = press(model, pane, row.key)
      if (!pick) return stay(pressed)
      return then(visit(pressed, pane), (next) => {
        const kept = IsChosen(next.choice, row, index) && (isInPlace(next, row, index) || !next.choice.frozen)
        return kept ? stay(next) : pointAt(next, row, index)
      })
    }
    case "PointedBlank": {
      const pressed = press(model, message.pane, null)
      return message.pick ? then(visit(pressed, message.pane), (next) => choose(next, NoChoice)) : stay(pressed)
    }
    case "ClickedRow":
      return release(model, message.pane, message.row.key, (heard) =>
        then(visit(heard, message.pane), (next) => click(next, message))
      )
    case "OpenedRow": {
      const { index, pane, row } = message
      const twice = isPressed(model, pane, row.key) && model.press?.clicked && model.press.again
      if (!twice) return stay({ ...model, press: null })
      return then(visit({ ...model, press: null }, pane), (next) =>
        then(pointAt(next, row, index), (picked) => open(picked, row))
      )
    }
    case "ClickedBlank":
      return release(model, message.pane, null, (heard) =>
        then(visit(heard, message.pane), (next) => choose(next, NoChoice))
      )
    case "RestedFolder":
      return unfold(model, true)
    case "Scrolled": {
      const { first, last, serial } = message
      const at = model.pane.findIndex((pane) => pane.serial === serial)
      const pane = model.pane[at]
      if (!pane) return stay(model)
      const section = SectionIn(model, pane)
      const seen = section.lane === null ? { start: first, end: last + 1 } : VisibleOf(section, first, last)
      return stay(seen ? edit(model, at, (old) => ({ ...old, first: seen.start, last: seen.end - 1 })) : model)
    }
    case "Measured": {
      const { height, width } = message
      const next = { ...model, size: { width, height } }
      if (model.mode !== ViewMode.ICON || LaneOf(next) === LaneOf(model)) return stay(next)
      // The rows are on other lines now. What was in sight stays there.
      const first = ActivePane(model)?.first ?? 0
      return stay(first > 0 ? reveal(next, first, true) : next)
    }
    case "ChangedSort": {
      const { field, order } = model.arrangement
      const flipped = order === SortOrder.ASCENDING ? SortOrder.DESCENDING : SortOrder.ASCENDING
      return arrange(model, {
        field: message.field,
        order: field === message.field ? flipped : DefaultOrder[message.field]
      })
    }
    case "PickedSort": {
      const { field } = message
      return field === model.arrangement.field ? stay(model) : arrange(model, { field, order: DefaultOrder[field] })
    }
    case "PickedOrder":
      return arrange(model, { order: message.order })
    case "PickedGroup":
      return arrange(model, { group: message.group })
    case "PickedIconSize":
      return stay(keepSight({ ...model, iconSize: message.iconSize }))
    case "PickedItemInfo":
      return stay(keepSight({ ...model, itemInfo: message.on }))
    case "PickedDetail":
      return stay({ ...model, detail: message.on })
    case "ChangedSearch":
      return search({ ...model, search: { ...model.search, text: message.text } })
    case "ChangedScope":
      return search({ ...model, search: { ...model.search, scope: message.scope } })
    case "SettledSearch":
      return settle(model)

    case "AskedMore": {
      const listing = openListing(model)
      if (!listing) return stay(model)
      const { listingId } = listing
      return [
        model,
        [
          Command.match(LoadMore.make({ listingId }), {
            onSuccess: (changed) => FinderMessage.ChangedListing({ listing: changed }),
            onFailure: (failure) =>
              failure._tag === "ListingExpired" ? FinderMessage.LostListing({ listingId }) : complain(failure)
          })
        ]
      ]
    }

    case "AskedRetry":
      return reload(
        model,
        model.pane.findIndex(({ serial }) => serial === message.serial)
      )
    case "AskedReconnect":
      return [model, [Reconnect.make()]]

    case "OpenedListing": {
      const { listing } = message
      const at = model.pane.findIndex(({ serial }) => serial === message.serial)
      const pane = model.pane[at]
      // The user has already gone elsewhere, and maybe so far that this column went to sleep again.
      if (!pane || pane.state === PaneState.ASLEEP) {
        return [model, [Command.match(CloseListing.make({ listingId: listing.listingId }), quiet)]]
      }
      const next = edit(model, at, (old) => ({ ...Adopt(old, listing), state: PaneState.LIVE }))
      // Another sort or group may have been chosen while this was on its way.
      const news = conform(next, at)
      if (at !== model.active) return news
      return then(news, (open) => then(resume({ ...open, choice: Resettle(model.choice, pane, listing) }), seekWanted))
    }
    case "FailedListing": {
      const at = model.pane.findIndex(({ serial }) => serial === message.serial)
      return stay(edit(model, at, (pane) => ({ ...pane, state: PaneState.FAILED, problem: message.text })))
    }
    case "ChangedListing": {
      const { listing } = message
      const at = paneOf(model, listing.listingId)
      const pane = model.pane[at]
      const next = edit(model, at, (old) => Adopt(old, listing))
      if (!pane?.listing || at !== model.active || pane.listing.revision >= listing.revision) return stay(next)
      // Rows changed places: keep the selection in view, or else the first row on screen.
      const anchor = model.choice.row[0] ?? (pane.first > 0 ? RowAt(pane, pane.first) : undefined)
      const settled = { ...next, choice: Resettle(model.choice, pane, listing) }
      // A row being looked for comes into view by itself.
      if (model.quest?.seek) return resume(settled)
      return also(resume(settled), ...(anchor ? [locate(listing, anchor.key)] : []))
    }
    case "MissedArrangement": {
      const { detail, text, turn } = message
      const at = waiting(model, turn)
      const listing = model.pane[at]?.listing
      if (!listing) return stay(model)
      // The menus say again how the rows are, and the other columns follow.
      const next = edit(model, at, (old) => ({ ...old, sought: null, wait: null }))
      const back = at === model.active ? { ...next, arrangement: listing.arrangement } : next
      return also(at === model.active ? conform(back) : stay(back), Notify.make({ title: text, detail }))
    }
    case "SlowArrangement": {
      const at = waiting(model, message.turn)
      const pane = model.pane[at]
      if (pane?.wait?.state !== WaitState.ASKING) return stay(model)
      const miss = pane.wait.miss + 1
      const wait = { ...pane.wait, miss, state: miss >= CheckConfig.TRY ? WaitState.LOST : WaitState.RESTING }
      const next = edit(model, at, (old) => ({ ...old, wait: IsMoving(old) ? wait : null }))
      return IsMoving(pane) && wait.state === WaitState.RESTING
        ? [next, [RestArrange.make({ turn: message.turn, miss })]]
        : stay(next)
    }
    case "RestedArrangement": {
      const at = waiting(model, message.turn)
      const { sought, wait } = model.pane[at] ?? {}
      return sought && wait?.state === WaitState.RESTING ? rearrange(model, at, sought, wait.miss) : stay(model)
    }
    case "LostListing":
      return stay(edit(model, paneOf(model, message.listingId), Sleep))
    case "LoadedWindow": {
      const next = edit(model, paneOf(model, message.window.listingId), (pane) => PutWindow(pane, message.window))
      return next.awaited === null ? stay(next) : pickAt({ ...next, awaited: null }, next.awaited, false)
    }
    case "MissedWindow":
      return stay(edit(model, paneOf(model, message.listingId), (pane) => DropNeed(pane, message)))
    case "FoundRow": {
      const { key, position } = message
      const { offset: index } = position
      const { choice } = model
      const chosen = choice.row[0]?.key === key
      // Something else was selected in the meantime. Scrolling away from it would help nobody.
      const late = !chosen && ToSelection(choice) !== undefined
      if (index === null || late || !isCurrent(model, position)) return stay(model)
      const next = chosen ? { ...model, choice: { ...choice, anchor: index, cursor: index } } : model
      return stay(reveal(next, index, !chosen))
    }
    case "FoundPick": {
      const { quest } = model
      const { offset } = message.position
      if (quest?.id !== message.quest || !isCurrent(model, message.position)) return stay(model)
      // A folder that was just made may not be listed yet, so a key is looked for again when the rows change.
      if (offset === null) return stay(quest.seek?._tag === "Key" ? model : { ...model, quest: null })
      const [next, order] = goAt(model, offset)
      // While its window is on the way the rows may still move, and then it has to be looked for again.
      return [next.awaited === null ? next : { ...next, quest }, order]
    }
    case "FrozeSelection": {
      const { manifest, quest } = message
      const wanted = quest === model.quest?.id
      if (wanted && isCurrent(model, manifest) && manifest.count > 0) {
        // The answer says which rows were frozen, whatever was asked for. The highlight now goes by those offsets, so rows from before may not stay on screen.
        const next = edit(model, model.active, DropStale)
        return choose(next, Freeze(model.choice, manifest))
      }
      const release = Command.match(ReleaseSelection.make({ manifestId: manifest.manifestId }), quiet)
      return wanted
        ? [
            { ...model, quest: null },
            [release, Notify.make({ title: "The folder changed while it was being selected", detail: "Select again." })]
          ]
        : [model, [release]]
    }
    case "MissedFreeze": {
      const next = message.quest === model.quest?.id ? { ...model, quest: null } : model
      return [next, [Notify.make({ title: message.text, detail: message.detail })]]
    }
    case "MissedCheck": {
      const { check } = model
      return check && isAsked(check, message, CheckState.ASKING) ? miss(model, check) : stay(model)
    }
    case "RestedCheck": {
      const { check } = model
      return check && isAsked(check, message, CheckState.RESTING) ? question(model, check) : stay(model)
    }
    case "AskedCheck": {
      const next = each(model, (now, { sought, wait }, at) =>
        sought && wait?.state === WaitState.LOST ? rearrange(now, at, sought, 0) : stay(now)
      )
      return then(next, (now) =>
        now.check?.state === CheckState.LOST ? question(now, { ...now.check, miss: 0 }) : stay(now)
      )
    }
    case "LostPick": {
      const { awaited, quest } = message
      if (!isSeeking(model) || (model.quest?.id ?? null) !== quest || model.awaited !== awaited) return stay(model)
      const said = { title: "The server did not answer", detail: "Nothing else was selected. Try again." }
      return [{ ...model, quest: null, awaited: null }, [Notify.make(said)]]
    }
    case "CheckedRow": {
      const { check, choice, rename: naming } = model
      // Others were chosen in the meantime, or the rows moved on. Then that was asked about by itself.
      if (check?.id !== message.check) return stay(model)
      const listing = openListing(model)
      if (message.gone.length === 0) return stay({ ...model, check: null, choice: See(choice, listing) })
      if (!message.finished) {
        // Nothing more comes of a folder that could not be read. Then waiting for it would be for ever.
        return listing && reading.has(listing.phase)
          ? stay({ ...model, check: { ...check, state: CheckState.GROWING, miss: 0 } })
          : miss(model, check)
      }
      const gone = new Set(message.gone)
      const row = choice.row.filter(({ key }) => !gone.has(key))
      const [first] = row
      const next = {
        ...model,
        check: null,
        choice: first ? See(named(row), listing) : NoChoice,
        rename: naming && gone.has(naming.row.key) ? null : naming
      }
      return also(unfold(next, false), ...(first && listing ? [locate(listing, first.key)] : []))
    }
    case "Failed":
      return [model, [Notify.make({ title: message.text, detail: message.detail })]]

    case "HeldCopy":
      return stay({ ...model, copying: message.copy })
    case "DraggedRow": {
      const { index, pane, row } = message
      const still = { ...model, carry: null }
      return isPressed(model, pane, row.key) ? then(visit(still, pane), (next) => lift(next, row, index)) : stay(still)
    }
    case "EndedDrag":
      return stay({ ...model, press: null, carry: null })
    case "DroppedRow": {
      const { id, target } = message
      const { carry } = model
      if (carry?.id !== id || !CanTake(carry, target)) return stay(model)
      const source = sourceOf(carry.source, carry.choice)
      const place = ActivePlace(model)
      const same =
        place && SamePlace(place, carry.source) && Equal.equals(ToSelection(model.choice), ToSelection(carry.choice))
      if (!same) return [model, [Notify.make(Refusal.CHANGED)]]
      if (!IsSettled(model)) return [model, [Notify.make(Refusal.UNSETTLED)]]
      // Like Finder: a drag moves within one volume and copies to another.
      const tag = IsNear(carry, target) && !model.copying ? "Move" : "Copy"
      return source ? prepare(model, JobRequest.cases[tag].make({ source, target })) : stay(model)
    }
    case "PreparedJob": {
      const { jobId, request } = message
      return [
        { ...model, sheet: Sheet.cases.Counting.make({ jobId, request, count: 0, size: 0 }) },
        [
          Command.match(PlanJob.make({ jobId, request }), {
            onSuccess: (event) => FinderMessage.ChangedPlan({ jobId, event }),
            onFailure: (failure) => failed(failure, FinderMessage.FailedPlan)
          })
        ]
      ]
    }
    case "ChangedPlan": {
      const { sheet } = model
      if (sheet?._tag !== "Counting" || sheet.jobId !== message.jobId) return stay(model)
      const { event } = message
      if (event._tag === "Counting")
        return stay({ ...model, sheet: { ...sheet, count: event.count, size: event.size } })
      const confirm = Sheet.cases.Confirm.make({ plan: event.plan, request: sheet.request })
      return NeedConfirm(event.plan) ? stay({ ...model, sheet: confirm }) : start(model, confirm, ConflictPolicy.ASK)
    }
    case "FailedPlan":
      return model.sheet?._tag === "Counting"
        ? [{ ...model, sheet: null }, [Notify.make({ title: message.text, detail: message.detail })]]
        : stay(model)
    case "ConfirmedJob":
      return model.sheet?._tag === "Confirm" ? start(model, model.sheet, message.conflict) : stay(model)
    case "StartedJob": {
      const { job } = message
      const gone = job.kind === "delete" || job.kind === "move" || job.kind === "rename"
      const known = model.job.some(({ jobId }) => jobId === job.jobId)
      const next = {
        ...model,
        job: known ? model.job : [job, ...model.job],
        panel: model.panel || job.kind !== "rename",
        clipboard: job.kind === "move" ? null : model.clipboard
      }
      return gone ? choose(next, NoChoice) : stay(next)
    }
    case "ChangedJob": {
      const before = new Set(model.job.filter(isWaiting).map(({ jobId }) => jobId))
      const asks = message.job.some((job) => isWaiting(job) && !before.has(job.jobId))
      return stay({ ...model, job: message.job, panel: model.panel || asks })
    }
    case "ActedOnJob": {
      const { action, jobId } = message
      const answer = { onSuccess: ignore, onFailure: complain }
      if (action === JobAction.RESELECT) {
        // Asked for before anything else, because a browser opens a picker only in answer to a click.
        return [model, [HtmlFiles.pick(({ files }) => FinderMessage.ReselectedFile({ uploadId: jobId, file: files }))]]
      }
      if (action === JobAction.CANCEL) return [model, [Command.match(CancelJob.make({ jobId }), answer)]]
      if (action === JobAction.RESUME) return [model, [Command.match(ResumeJob.make({ jobId }), answer)]]
      if (action === JobAction.DISMISS) {
        return [forgetUpload(model, jobId), [Command.match(DismissJob.make({ jobId }), answer)]]
      }
      return stay({ ...model, panel: true })
    }
    case "AnsweredJob": {
      const { choice, everyItem, jobId, questionId } = message
      return [
        model,
        [
          Command.match(ResolveJob.make({ jobId, resolution: { questionId, choice, everyItem } }), {
            onSuccess: ignore,
            onFailure: complain
          })
        ]
      ]
    }
    case "ToggledPanel":
      return stay({ ...model, panel: message.open })

    case "DraftedName":
      return stay(model.rename ? { ...model, rename: { ...model.rename, name: message.name } } : model)
    case "SubmittedName":
      return rename(model, message.name)
    case "CanceledRename":
      return stay({ ...model, rename: null })
    case "SubmittedFolder": {
      const location = ActivePlace(model)
      const { sheet } = model
      if (!location || sheet?._tag !== "Folder" || sheet.busy) return stay(model)
      const { name } = message
      if (!Schema.is(EntryName)(name)) {
        const problem = name === "" ? "Enter a name." : "A name cannot contain “/” or be “.” or “..”."
        return stay({ ...model, sheet: { ...sheet, problem } })
      }
      return [
        { ...model, sheet: { ...sheet, busy: true, problem: null } },
        [
          Command.match(CreateFolder.make({ location, name }), {
            onSuccess: (created) => FinderMessage.CreatedFolder({ location, created }),
            onFailure: (failure) => failed(failure, ({ text }) => FinderMessage.FailedFolder({ text }))
          })
        ]
      ]
    }
    case "CreatedFolder": {
      const { created, location } = message
      const here = ActivePlace(model)
      const next = model.sheet?._tag === "Folder" ? { ...model, sheet: null } : model
      if (!here || !SamePlace(here, location)) return stay(next)
      return then(choose(next, NoChoice), (cleared) => seekWanted({ ...cleared, wanted: created.key }))
    }
    case "FailedFolder":
      return stay(
        model.sheet?._tag === "Folder"
          ? { ...model, sheet: { ...model.sheet, busy: false, problem: message.text } }
          : model
      )

    case "PickedFile": {
      const location = message.location ?? ActivePlace(model)
      return location && message.file.length > 0
        ? [model, [EnlistFile.make({ file: message.file, location })]]
        : stay(model)
    }
    case "EnlistedFile": {
      const refused = message.item.flatMap(({ file }) => {
        const problem = UploadProblem(file)
        return problem === undefined ? [] : [`${file.name}: ${problem}`]
      })
      const ready = message.item.flatMap(({ file, uploadId }) =>
        UploadProblem(file) === undefined
          ? [
              {
                file,
                item: {
                  uploadId,
                  source: uploadId,
                  location: message.location,
                  folder: FolderOf(file),
                  name: EntryName.make(file.name),
                  size: file.size,
                  sent: 0,
                  phase: UploadPhase.WAITING,
                  taken: null,
                  detail: null
                }
              }
            ]
          : []
      )
      return [
        {
          ...model,
          panel: model.panel || ready.length > 0,
          upload: [...model.upload, ...ready.map(({ item }) => item)]
        },
        [
          ...ready.map(({ file, item }) => sendUpload(item, file, { conflict: ConflictPolicy.ASK })),
          ...(refused.length > 0 ? [refuse(refused.join("\n"))] : [])
        ]
      ]
    }
    case "ReselectedFile": {
      const [file] = message.file
      if (!file) return stay(model)
      const problem = UploadProblem(file)
      if (problem !== undefined) return [model, [refuse(`${file.name}: ${problem}`)]]
      return [
        model,
        [
          Command.match(DescribeUpload.make({ uploadId: message.uploadId }), {
            onSuccess: (request) => FinderMessage.DescribedUpload({ request, file }),
            onFailure: complain
          })
        ]
      ]
    }
    case "DescribedUpload": {
      const { file, request } = message
      const { conflict, contentType, folder, location, replace, uploadId } = request
      const item: Upload = {
        uploadId,
        source: uploadId,
        location,
        folder,
        name: EntryName.make(file.name),
        size: file.size,
        sent: 0,
        phase: UploadPhase.WAITING,
        taken: null,
        detail: null
      }
      const upload = [...model.upload.filter((old) => old.uploadId !== uploadId), item]
      return [{ ...model, upload }, [sendUpload(item, file, { conflict, contentType, replace })]]
    }
    case "ChangedUpload":
      return onUpload(model, message.uploadId, message.event)
    case "AnsweredUpload": {
      const { conflict, questionId, uploadId } = message
      return conflict === null
        ? stay(editUpload(model, uploadId, { phase: UploadPhase.CANCELED }))
        : [model, [RenewUpload.make({ uploadId, conflict, questionId })]]
    }
    case "RetriedUpload": {
      const { conflict, nextId, questionId, uploadId } = message
      const old = model.upload.find((item) => item.uploadId === uploadId)
      if (!old) return stay(model)
      const item = { ...old, uploadId: nextId, phase: UploadPhase.WAITING, sent: 0, taken: null, detail: null }
      // Replace without a question would mean whatever is there by now, which nobody has agreed to.
      const again =
        conflict !== ConflictPolicy.REPLACE
          ? { conflict }
          : { conflict: questionId === null ? ConflictPolicy.ASK : conflict, replace: questionId }
      return [editUpload(model, uploadId, item), [sendUpload(item, null, again)]]
    }
    case "CanceledUpload":
      return [
        editUpload(model, message.uploadId, { phase: UploadPhase.CANCELED }),
        [Command.interrupt(SendUpload, { uploadId: message.uploadId })]
      ]
    case "DismissedUpload": {
      const { uploadId } = message
      const next = forgetUpload(model, uploadId)
      const job = model.job.find(({ jobId }) => jobId === uploadId)
      // Without that button the server is still ending the upload, and drops it by itself.
      return job?.action.includes(JobAction.DISMISS)
        ? [next, [Command.match(DismissJob.make({ jobId: uploadId }), { onSuccess: ignore, onFailure: complain })]]
        : stay(next)
    }
    case "Downloaded":
      // A frame per download. Old ones are long finished.
      return stay({
        ...model,
        download: [...model.download, { id: (model.download.at(-1)?.id ?? 0) + 1, url: message.url }].slice(
          -ListingLimit.SELECTION
        )
      })

    case "AskedRemote":
      return stay({ ...model, sheet: Sheet.cases.Remote.make({ remote: message.remote }) })
    case "AskedRemove": {
      const { remote } = message
      const name = remote.state === "ready" ? remote.setting.name : "this unreadable remote"
      return stay({
        ...model,
        sheet: Sheet.cases.Remove.make({ remoteId: remote.id, name, busy: false, problem: null })
      })
    }
    case "SavedRemote": {
      const { id } = message.remote
      const edition = { ...model.edition, [id]: (model.edition[id] ?? 0) + 1 }
      // What the old settings showed goes, and with it all that was chosen there.
      const isHere = model.pane.some(({ target }) => target.location.remoteId === id)
      let { serial } = model
      const pane = model.pane.map((one) => {
        if (one.target.location.remoteId === id) return MakePane(++serial, one.target)
        return one.problem === null ? one : Sleep(one)
      })
      return stay({ ...model, ...(isHere ? rest : {}), edition, serial, pane, sheet: null })
    }
    case "ConfirmedRemove": {
      const { sheet } = model
      if (sheet?._tag !== "Remove" || sheet.busy) return stay(model)
      const { remoteId } = sheet
      return [
        { ...model, sheet: { ...sheet, busy: true, problem: null } },
        [
          Command.match(RemoveRemote.make({ remoteId }), {
            onSuccess: () => FinderMessage.RemovedRemote({ remoteId }),
            onFailure: (failure) => failed(failure, ({ text }) => FinderMessage.FailedRemove({ text }))
          })
        ]
      ]
    }
    case "FailedRemove":
      return stay(
        model.sheet?._tag === "Remove"
          ? { ...model, sheet: { ...model.sheet, busy: false, problem: message.text } }
          : model
      )
    case "RemovedRemote": {
      const { remoteId } = message
      const next = {
        ...model,
        sheet: null,
        history: Forget(model.history, remoteId),
        clipboard: model.clipboard?.source.remoteId === remoteId ? null : model.clipboard
      }
      if (ActivePlace(model)?.remoteId !== remoteId) return stay(next)
      const place = CurrentPlace(next.history)
      return place ? go(next, place) : stay({ ...next, ...rest, pane: [], active: 0, info: false })
    }
    case "ChangedUpdate":
      return stay({
        ...model,
        setting: {
          ...model.setting,
          update: message.update,
          checking: model.setting.checking && !message.checked,
          updateProblem: null
        }
      })
    case "AskedUpdate": {
      const { due } = message
      // One question takes the place of another, and nobody who waits may lose the answer to one that nobody waits for.
      if (model.setting.checking) return stay(model)
      return [
        due ? model : { ...model, setting: { ...model.setting, checking: true, updateProblem: null } },
        [
          Command.match(CheckUpdate.make({ due }), {
            onSuccess: changedUpdate(!due),
            onFailure: (failure) =>
              due && failure._tag !== "SessionExpired" ? Component.noop : missedUpdate(!due)(failure)
          })
        ]
      ]
    }
    case "ChoseUpdate":
      return [
        model,
        [
          Command.match(ChooseUpdate.make({ automatic: message.automatic }), {
            onSuccess: changedUpdate(false),
            onFailure: missedUpdate(false)
          })
        ]
      ]
    case "MissedUpdate": {
      const checking = model.setting.checking && !message.checked
      return stay({ ...model, setting: { ...model.setting, checking, updateProblem: message.text } })
    }
    case "ChangedReport":
      return stay({ ...model, setting: { ...model.setting, report: message.report, reportProblem: null } })
    case "SawReport":
      // Nobody has to know when this fails: then nothing is reported either, and the notice comes back.
      return [
        model,
        [
          Command.match(ShowReport.make({ payload: { notice: ReportNoticeNow } }), {
            onSuccess: changedReport,
            onFailure: (failure) => (failure._tag === "SessionExpired" ? missedReport(false)(failure) : Component.noop)
          })
        ]
      ]
    case "ChoseReport":
      return [
        model,
        [
          Command.match(ChooseReport.make({ enabled: message.enabled, notice: ReportNoticeNow }), {
            onSuccess: changedReport,
            onFailure: missedReport(!message.enabled)
          })
        ]
      ]
    case "MissedReport": {
      const { report } = model.setting
      const known = message.refused && report ? { ...report, state: ReportState.OFF } : report
      return stay({ ...model, setting: { ...model.setting, report: known, reportProblem: message.text } })
    }
    case "AskedClear":
      if (model.setting.clearing) return stay(model)
      return [
        { ...model, setting: { ...model.setting, clearing: true, cleared: false, cacheProblem: null } },
        [
          Command.match(ClearCache.make(), {
            onSuccess: (cache): FinderMessage => FinderMessage.ChangedCache({ cache, cleared: true }),
            onFailure: missedCache(true)
          })
        ]
      ]
    case "ChangedCache": {
      const { cache, cleared } = message
      const clearing = model.setting.clearing && !cleared
      return stay({ ...model, setting: { ...model.setting, cache, cleared, clearing, cacheProblem: null } })
    }
    case "MissedCache": {
      const clearing = model.setting.clearing && !message.cleared
      return stay({ ...model, setting: { ...model.setting, clearing, cacheProblem: message.text } })
    }
    case "ClosedSheet":
      // Interrupting the count drops the plan on the server.
      return [{ ...model, sheet: null }, model.sheet?._tag === "Counting" ? [Command.interrupt(PlanJob)] : []]
    case "ClosedLook":
      return stay({ ...model, looking: false })
    case "ClosedInfo":
      return stay({ ...model, info: false })
    case "ClosedOption":
      return stay({ ...model, option: false })
  }
}

/** The answer changes nothing on screen: a stream brings the news, or nobody waits for it. */
const ignore = () => Component.noop
const quiet = { onSuccess: ignore, onFailure: ignore } as const

/** Manifests still needed: the selection, a drag, the clipboard, and what a plan being counted reads. */
const frozenOf = ({ carry, choice, clipboard, sheet }: FinderModel) => {
  const request = sheet?._tag === "Counting" && sheet.request._tag !== "Rename" ? sheet.request : undefined
  const held = new Set<ManifestId>()
  for (const selection of [
    ToSelection(choice),
    carry && ToSelection(carry.choice),
    clipboard && ToSelection(clipboard.choice),
    request?.source.selection
  ]) {
    if (selection?._tag === "Manifest") held.add(ManifestId.make(selection.manifestId))
  }
  return held
}

/** The panes that may be live: those nearest to the active one. Of two as far away, the one on the right. */
const nearest = ({ active, pane, room }: FinderModel): ReadonlySet<number> =>
  new Set(
    pane
      .map((_, at) => at)
      .toSorted((left, right) => Math.abs(left - active) - Math.abs(right - active) || right - left)
      .slice(0, room)
  )

/**
 * Opens panes that came near and puts those to sleep that are far away. When the server has no memory left for the active
 * pane, one pane less may be live, and one less again each time it says so.
 */
const balance = (before: FinderModel, after: FinderModel): Next => {
  const listing = openListing(after)
  const crowded = listing?.phase === ListingPhase.CROWDED && listing !== openListing(before)
  const room = crowded ? Math.max(Math.min(after.room, after.pane.length) - 1, 1) : after.room
  const near = nearest({ ...after, room })
  const settled = after.pane.every(({ state }, at) => near.has(at) !== (state === PaneState.ASLEEP))
  if (settled && !crowded) return stay(after)
  const wake = after.pane.flatMap(({ state }, at) => (near.has(at) && state === PaneState.ASLEEP ? [at] : []))
  const pane = after.pane.map((one, at) => {
    if (!near.has(at)) return one.state === PaneState.ASLEEP ? one : Sleep(one)
    return one.state === PaneState.ASLEEP ? { ...one, state: PaneState.OPENING } : one
  })
  const next = { ...after, room, pane }
  return [next, wake.flatMap((at) => openAt(next, at))]
}

const reading: ReadonlySet<ListingPhase> = new Set([ListingPhase.LOADING, ListingPhase.IDLE])

const isAsked = (check: Check, { check: id, turn }: { check: number; turn: number }, state: CheckState) =>
  check.id === id && check.turn === turn && check.state === state

/** Asks which of the selected rows are listed. An answer to an earlier question about the same rows is as good. */
const question = (model: FinderModel, old: Pick<Check, "id" | "turn" | "miss">): Next => {
  const listing = openListing(model)
  if (!listing) return stay(model)
  const { listingId, loadedCount, phase, revision } = listing
  const key = model.choice.row.map((row) => row.key)
  const { id: check, miss } = old
  const turn = old.turn + 1
  const missed = () => FinderMessage.MissedCheck({ check, turn })
  return [
    {
      ...model,
      check: { id: check, turn, miss, listingId, revision, state: CheckState.ASKING, loadedCount, phase }
    },
    [
      Command.match(CheckListing.make({ listingId, revision, key }), {
        onSuccess: ({ finished, offset }) =>
          FinderMessage.CheckedRow({ check, gone: key.filter((_, at) => offset[at] === null), finished }),
        onFailure: (failure) => {
          if (failure._tag === "ListingExpired") return FinderMessage.LostListing({ listingId })
          return failure._tag === "SessionExpired" ? FinderMessage.Expired() : missed()
        }
      }),
      LimitCheck.make({ check, turn })
    ]
  ]
}

/** A question had no answer. That says nothing about any row, so the selection stays, and no action may use it. */
const miss = (model: FinderModel, old: Check): Next => {
  const check = { ...old, miss: old.miss + 1 }
  return check.miss >= CheckConfig.TRY
    ? stay({ ...model, check: { ...check, state: CheckState.LOST } })
    : [
        { ...model, check: { ...check, state: CheckState.RESTING } },
        [RestCheck.make({ check: check.id, turn: check.turn, miss: check.miss })]
      ]
}

/**
 * Asks about the selected rows once for every selection and every change of the rows. While the folder is being read a
 * row may only be missing for now, so that is asked again whenever more of it is here. So is a question that had no
 * answer.
 */
const verify = (before: FinderModel, after: FinderModel): Next => {
  const { check, choice } = after
  const listing = openListing(after)
  if (!listing || IsSeen(choice, listing)) return stay(check === null ? after : { ...after, check: null })
  const { listingId, loadedCount, phase, revision } = listing
  if (
    check === null ||
    before.choice.row !== choice.row ||
    check.listingId !== listingId ||
    check.revision !== revision
  ) {
    const serial = after.serial + 1
    return question({ ...after, serial }, { id: serial, turn: 0, miss: 0 })
  }
  const news = check.loadedCount !== loadedCount || check.phase !== phase
  return news && check.state !== CheckState.ASKING ? question(after, check) : stay(after)
}

/** Whether actions wait for the server to say what was chosen. A row looked for while nothing is selected stops none. */
const isSeeking = ({ awaited, choice, quest }: FinderModel) =>
  awaited !== null || (quest !== null && (quest.seek?._tag !== "Key" || ChoiceCount(choice) > 0))

const isFreezing = ({ quest }: FinderModel) => quest !== null && quest.seek === null

/** A copy is frozen only once it is read again, which may take long and ends by itself. The clock starts after that. */
const isLimited = (model: FinderModel) => isSeeking(model) && !(isFreezing(model) && IsCopy(model))

const limitPick = (before: FinderModel, after: FinderModel): Order[] => {
  const { awaited } = after
  const quest = after.quest?.id ?? null
  const same = (before.quest?.id ?? null) === quest && before.awaited === awaited
  return !isLimited(after) || (same && isLimited(before)) ? [] : [LimitPick.make({ quest, awaited })]
}

/** Ends the requests whose answer nobody waits for any more. A newer request of the same kind ends the older by itself. */
const cut = (before: FinderModel, after: FinderModel): Order[] => {
  const waited = new Set(after.pane.flatMap(({ listing, wait }) => (wait && listing ? [listing.listingId] : [])))
  return [
    ...(isFreezing(before) && !isFreezing(after) ? [Command.interrupt(FreezeSelection)] : []),
    ...(before.check && !after.check ? [Command.interrupt(CheckListing)] : []),
    ...before.pane.flatMap(({ listing, wait }) =>
      wait && listing && !waited.has(listing.listingId)
        ? [Command.interrupt(ArrangeListing, { listingId: listing.listingId })]
        : []
    )
  ]
}

const liveOf = ({ pane }: FinderModel) => pane.flatMap((one) => LiveListing(one)?.listingId ?? [])

/** Keeps promises no single message should have to remember: rows on screen get loaded, and what is dropped is freed. */
const tidy = (before: FinderModel, result: Next): Next => {
  const [after, order] = then(
    then(result, (next) => balance(before, next)),
    insist
  )
  const load: Order[] = []
  const pane = after.pane.map((old) => {
    const [next, need] = Ask(old)
    for (const one of need) {
      load.push(
        Command.match(LoadWindow.make(one), {
          onSuccess: (window) => FinderMessage.LoadedWindow({ window }),
          onFailure: (failure) => {
            if (failure._tag === "ListingExpired") return FinderMessage.LostListing({ listingId: one.listingId })
            return failure._tag === "SessionExpired" ? FinderMessage.Expired() : FinderMessage.MissedWindow(one)
          }
        })
      )
    }
    return next
  })
  const [model, ask] = verify(before, load.length === 0 ? after : { ...after, pane })

  const open = new Set(liveOf(model))
  // A new socket knows nothing of what the old one had open.
  const close = (before.epoch === model.epoch ? liveOf(before) : [])
    .filter((listingId) => !open.has(listingId))
    .map((listingId) => Command.match(CloseListing.make({ listingId }), quiet))
  const held = frozenOf(model)
  const release = Array.from(frozenOf(before))
    .filter((manifestId) => !held.has(manifestId))
    .map((manifestId) => Command.match(ReleaseSelection.make({ manifestId }), quiet))

  const look = LookOf(model)
  const place = ActivePlace(model) ?? null
  const save = [
    ...(Equal.equals(LookOf(before), look) ? [] : [SaveLook.make({ look })]),
    ...(Equal.equals(ActivePlace(before) ?? null, place) ? [] : [SavePlace.make({ place })])
  ]
  return [
    model,
    [...cut(before, model), ...order, ...load, ...ask, ...limitPick(before, model), ...close, ...release, ...save]
  ]
}

/** The whole behaviour of the window: what each message changes and which work it starts. */
export const Reduce = (model: FinderModel, message: FinderMessage): Next => tidy(model, respond(model, message))
