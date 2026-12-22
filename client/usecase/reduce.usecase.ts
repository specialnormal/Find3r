import { Equal, Schema } from "effect"
import { Command, Component } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"

import { SearchScope, ViewMode } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { CancelJob, DismissJob, PlanJob, ResolveJob, ResumeJob, StartJob } from "@/client/repository/job.repository"
import {
  ArrangeListing,
  CloseListing,
  FreezeSelection,
  LoadMore,
  LoadWindow,
  LocateRow,
  OpenListing,
  RefreshListing,
  ReleaseSelection
} from "@/client/repository/listing.repository"
import { CreateFolder } from "@/client/repository/object.repository"
import { RemoveRemote } from "@/client/repository/remote.repository"
import { DescribeUpload } from "@/client/repository/upload.repository"
import { JobAction, JobState } from "@/shared/config/job.config"
import { ListingLimit, RowKind, SortField, SortOrder } from "@/shared/config/listing.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobRequest } from "@/shared/dto/job.dto"
import { EntryName, IsAddressable, ObjectKey } from "@/shared/dto/key.dto"
import { ManifestId, type Arrangement, type Listing, type ListingTarget } from "@/shared/dto/listing.dto"
import type { Location, Row } from "@/shared/dto/object.dto"
import type { QuestionId } from "@/shared/dto/question.dto"
import type { UploadId } from "@/shared/dto/upload.dto"

import { CanDo } from "./action.usecase"
import { FailureDetail, FailureText, type FinderFailure } from "./failure.usecase"
import { NeedConfirm } from "./job.usecase"
import { StepFrom } from "./keyboard.usecase"
import {
  EnlistFile,
  ForgetTyping,
  Notify,
  PrepareJob,
  RenewUpload,
  SaveDesk,
  SaveObject,
  SettleSearch,
  type RecallDesk
} from "./order.usecase"
import {
  Adopt,
  Ask,
  DropNeed,
  DropStale,
  FolderTarget,
  MakePane,
  PutWindow,
  RowAt,
  RowCount,
  RowNow,
  RowsBetween,
  SearchTarget,
  type Pane
} from "./pane.usecase"
import { Above, CurrentPlace, Forget, Go, Inside, SamePlace, Trail, Visit } from "./place.usecase"
import {
  Freeze,
  IsChosen,
  NoChoice,
  OnlyRow,
  PickRange,
  PickRow,
  Resettle,
  ToggleRow,
  ToSelection,
  type Choice
} from "./selection.usecase"
import {
  ActivePane,
  ActivePlace,
  FinderMessage,
  IsSearching,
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
  | CloseListing
  | CreateFolder
  | DescribeUpload
  | DismissJob
  | FreezeSelection
  | LoadMore
  | LoadWindow
  | LocateRow
  | Notify
  | OpenListing
  | PlanJob
  | RecallDesk
  | RefreshListing
  | ReleaseSelection
  | RemoveRemote
  | ResolveJob
  | ResumeJob
  | SaveDesk
  | SaveObject
  | SendUpload
  | StartJob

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

/** Shows these targets, keeping panes that are already open so that columns do not blink. */
const show = (model: FinderModel, target: ReadonlyArray<ListingTarget>, active: number): Next => {
  let { serial } = model
  const fresh: number[] = []
  const pane = target.map((one, index) => {
    const old = model.pane.find((item) => Equal.equals(item.target, one))
    if (old && old.problem === null && (old.listing?.arrangement.filter ?? "") === "") return old
    fresh.push(index)
    return MakePane(++serial, one)
  })
  const next = { ...model, pane, active, serial }
  return [next, fresh.flatMap((at) => openAt(next, at))]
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
  return then(
    show(
      {
        ...model,
        ...rest,
        wanted,
        history: Visit(model.history, location),
        search: { ...model.search, text: "" },
        arrangement: { ...model.arrangement, filter: "" }
      },
      target,
      target.length - 1
    ),
    seekWanted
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

/** Whether an answer is about the rows as they are now. */
const isCurrent = (model: FinderModel, { listingId, revision }: Pick<Listing, "listingId" | "revision">) => {
  const listing = ActivePane(model)?.listing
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
  const listing = ActivePane(model)?.listing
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
  return wanted !== null && ActivePane(model)?.listing
    ? pursue({ ...model, wanted: null }, Seek.cases.Key.make({ key: wanted }))
    : stay(model)
}

// ---- Selecting

const reveal = (model: FinderModel, index: number, top = false): FinderModel => ({
  ...model,
  reveal: { id: (model.reveal?.id ?? 0) + 1, index, top }
})

/** In column view a selected folder opens beside its parent, and anything else closes the columns after it. */
const unfold = (model: FinderModel): Next => {
  const place = ActivePlace(model)
  if (model.mode !== ViewMode.COLUMN || !place || IsSearching(model)) return stay(model)
  const row = OnlyRow(model.choice)
  const target = model.pane.slice(0, model.active + 1).map((pane) => pane.target)
  const kept = { ...model, history: Visit(model.history, place) }
  return row?.kind === RowKind.FOLDER && row.addressable
    ? show(kept, [...target, FolderTarget(Inside(place, row))], model.active)
    : [{ ...kept, pane: kept.pane.slice(0, target.length) }, []]
}

const choose = (model: FinderModel, choice: Choice): Next =>
  unfold({ ...model, choice, quest: null, awaited: null, rename: null })

/** Asks for exactly the rows listed here. The server may have read more by now, and those nobody has seen. */
const freeze = (model: FinderModel, pane: Pane, range: { readonly start: number; readonly end: number }): Next => {
  if (!pane.listing) return stay(model)
  const { listingId, revision } = pane.listing
  const next = inquire(model, null)
  const quest = next.quest.id
  return [
    next,
    [
      Command.match(FreezeSelection.make({ listingId, revision, range }), {
        onSuccess: (manifest) => FinderMessage.FrozeSelection({ quest, manifest }),
        onFailure: complain
      })
    ]
  ]
}

const pickAt = (model: FinderModel, index: number, extend: boolean): Next => {
  const pane = ActivePane(model)
  if (!pane) return stay(model)
  if (extend) {
    const anchor = model.choice.anchor ?? model.choice.cursor ?? index
    const range = { start: Math.min(anchor, index), end: Math.max(anchor, index) + 1 }
    const row =
      range.end - range.start <= ListingLimit.SELECTION ? RowsBetween(pane, range.start, range.end) : undefined
    if (row) return choose(model, PickRange({ ...model.choice, anchor }, row, index))
    return freeze({ ...model, choice: { ...model.choice, anchor, cursor: index } }, pane, range)
  }
  const row = RowNow(pane, index)
  if (row) return choose(model, PickRow(row, index))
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
    ? choose(model, { ...PickRange(NoChoice, row, 0), anchor: 0 })
    : freeze(model, pane, { start: 0, end: count })
}

/** Makes a pane the active one. Leaving a column ends its filter and its selection. */
const enter = (model: FinderModel, at: number): FinderModel =>
  at === model.active || !model.pane[at] ? model : { ...model, ...rest, active: at }

const step = (model: FinderModel, message: { readonly step: Step; readonly extend: boolean }): Next => {
  const pane = ActivePane(model)
  if (!pane) return stay(model)
  if (model.mode === ViewMode.COLUMN) {
    if (message.step === Step.RIGHT) {
      const next = model.pane[model.active + 1]
      return next && RowCount(next) > 0 ? goAt(enter(model, model.active + 1), 0) : stay(model)
    }
    if (message.step === Step.LEFT) {
      const place = ActivePlace(model)
      const parent = model.pane[model.active - 1]
      if (!place || !parent) return stay(model)
      const back = { ...enter(model, model.active - 1), wanted: ObjectKey.make(place.prefix) }
      return seekWanted(back)
    }
  }
  const lane = model.mode === ViewMode.ICON ? model.grid.lane : 1
  const index = StepFrom(model.choice.cursor, message.step, {
    mode: model.mode,
    count: RowCount(pane),
    lane,
    line: model.grid.line
  })
  return index === undefined ? stay(model) : goAt(model, index, message.extend)
}

// ---- Jobs

const sourceOf = (model: FinderModel, place: Location | undefined, choice: Choice) => {
  const selection = ToSelection(choice)
  return place && selection && { remoteId: place.remoteId, bucket: place.bucket, selection }
}

const prepare = (model: FinderModel, request: JobRequest): Next => [model, [PrepareJob.make({ request })]]

const paste = (model: FinderModel, tag: "Copy" | "Move"): Next => {
  const { clipboard } = model
  const target = ActivePlace(model)
  const source = clipboard && sourceOf(model, clipboard.source, clipboard.choice)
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
  const next = { ...model, mode, reveal: null, rename: null }
  if (!pane) return stay(next)
  const place = pane.target.location
  if (IsSearching(model) || mode !== ViewMode.COLUMN) {
    const alone = { ...next, pane: [pane], active: 0 }
    const { cursor } = model.choice
    return stay(cursor === null ? alone : reveal(alone, cursor))
  }
  const trail = Trail(place).map(FolderTarget)
  return then(show(next, trail, trail.length - 1), unfold)
}

const arrange = (model: FinderModel, arrangement: Arrangement): Next => {
  const next = {
    ...model,
    arrangement,
    pane: model.pane.map((pane, at) => (at === model.active ? { ...pane, first: 0 } : pane))
  }
  return [
    model.choice.row.length === 0 ? reveal(next, 0, true) : next,
    next.pane.flatMap(({ listing }, at) => {
      const wanted = arrangementAt(next, at)
      if (!listing || Equal.equals(listing.arrangement, wanted)) return []
      return Command.match(ArrangeListing.make({ listingId: listing.listingId, arrangement: wanted }), {
        onSuccess: (changed) => FinderMessage.ChangedListing({ listing: changed }),
        onFailure: (failure) =>
          failure._tag === "ListingExpired"
            ? FinderMessage.LostListing({ listingId: listing.listingId })
            : complain(failure)
      })
    })
  ]
}

const filterOf = (model: FinderModel) =>
  model.search.scope === SearchScope.FILTER ? Array.from(model.search.text).slice(0, 100).join("") : ""

/** Applies the search field: a filter works on loaded rows at once, a prefix search waits for a pause in typing. */
const search = (model: FinderModel): Next => {
  const next = arrange(
    { ...model, choice: NoChoice, quest: null, awaited: null },
    { ...model.arrangement, filter: filterOf(model) }
  )
  return IsSearching(model) || model.search.scope === SearchScope.PREFIX ? also(next, SettleSearch.make()) : next
}

const settle = (model: FinderModel): Next => {
  const place = ActivePlace(model)
  if (!place) return stay(model)
  if (model.search.scope === SearchScope.PREFIX && model.search.text !== "") {
    return show({ ...model, ...rest }, [SearchTarget(place, model.search.text)], 0)
  }
  if (!IsSearching(model)) return stay(model)
  const { search: kept } = model
  return then(go(model, place), (back) => search({ ...back, search: kept }))
}

// ---- Actions

const act = (model: FinderModel, action: Action): Next => {
  if (!CanDo(model, action)) return stay(model)
  const place = ActivePlace(model)
  const pane = ActivePane(model)
  const only = OnlyRow(model.choice)
  switch (action) {
    case Action.OPEN:
      if (!only || !place) return stay(model)
      return only.kind === RowKind.FOLDER ? go(model, Inside(place, only)) : stay({ ...model, looking: true })
    case Action.PARENT: {
      if (!place) return stay(model)
      const above = IsSearching(model) ? place : Above(place)
      return above ? go(model, above, doorTo(above, place)) : stay(model)
    }
    case Action.BACK:
      return travel(model, -1)
    case Action.FORWARD:
      return travel(model, 1)
    case Action.RENAME:
      return stay(only ? { ...model, rename: { row: only, problem: null } } : model)
    case Action.LOOK:
      return stay({ ...model, looking: !model.looking })
    case Action.INFO:
      if (!place) return stay(model)
      return stay({
        ...model,
        info: only
          ? RefOf(place, only)
          : { remoteId: place.remoteId, bucket: place.bucket, key: ObjectKey.make(place.prefix) }
      })
    case Action.NEW_FOLDER:
      return stay({ ...model, sheet: Sheet.cases.Folder.make({ busy: false, problem: null }) })
    case Action.DELETE: {
      const source = sourceOf(model, place, model.choice)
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
    case Action.REFRESH: {
      if (!pane?.listing) return [model, openAt(model, model.active)]
      const { listingId } = pane.listing
      return [
        model,
        [
          Command.match(RefreshListing.make({ listingId }), {
            onSuccess: (listing) => FinderMessage.ChangedListing({ listing }),
            onFailure: (failure) =>
              failure._tag === "ListingExpired" ? FinderMessage.LostListing({ listingId }) : complain(failure)
          })
        ]
      ]
    }
    case Action.VIEW_ICON:
      return changeMode(model, ViewMode.ICON)
    case Action.VIEW_LIST:
      return changeMode(model, ViewMode.LIST)
    case Action.VIEW_COLUMN:
      return changeMode(model, ViewMode.COLUMN)
    case Action.SELECT_ALL:
      return selectAll(model)
    case Action.CLEAR:
      if (model.looking) return stay({ ...model, looking: false })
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
    return stay({ ...model, rename: { row, problem } })
  }
  return prepare({ ...model, rename: null }, JobRequest.cases.Rename.make({ source: RefOf(place, row), name }))
}

/** Whether the row is still where it was when it was clicked. */
const isInPlace = (model: FinderModel, { key }: Row, index: number) => {
  const pane = ActivePane(model)
  return pane !== undefined && RowNow(pane, index)?.key === key
}

/** Rows chosen by key alone, for when their offsets are not known. */
const named = (row: ReadonlyArray<Row>): Choice => ({ row, frozen: null, anchor: null, cursor: null })

/** After the rows changed places: offsets mean something else now, and a row being looked for is looked for again. */
const resume = (model: FinderModel): Next =>
  model.quest?.seek ? pursue(model, model.quest.seek) : stay({ ...model, awaited: null })

const isWaiting = ({ state }: { readonly state: JobState }) => state === JobState.WAITING

const respond = (model: FinderModel, message: FinderMessage): Next => {
  switch (message._tag) {
    case "Recalled": {
      const { desk } = message
      if (!desk) return stay(model)
      const { field, mode, order, place } = desk
      const next = { ...model, mode, arrangement: { ...model.arrangement, field, order } }
      return place && !ActivePlace(model) ? go(next, place) : stay(next)
    }
    case "ChangedRemote":
      return stay({ ...model, remote: message.remote, remoteProblem: null })
    case "FailedRemote":
      return stay({ ...model, remoteProblem: message.text })
    case "ChangedStatus":
      return stay({ ...model, status: message.status })
    case "ChangedConnection": {
      const { epoch, online } = message
      const next = { ...model, online, epoch }
      // The server forgot what the old socket had open. A pane that could not open gets another chance too.
      const again = model.pane.flatMap(({ problem }, at) =>
        epoch > model.epoch && (model.epoch > 0 || problem !== null) ? [at] : []
      )
      return [next, again.flatMap((at) => openAt(next, at))]
    }
    // The component passes this on to the session.
    case "Expired":
      return stay(model)

    case "ChosePlace": {
      const place = ActivePlace(model)
      return place && SamePlace(place, message.location) && !IsSearching(model)
        ? stay(model)
        : go(model, message.location)
    }
    case "Acted":
      return act(model, message.action)
    case "Stepped":
      return step(model, message)
    case "Typed": {
      if (!ActivePane(model)?.listing) return stay(model)
      const typed = model.typed + message.text
      return also(pursue({ ...model, typed }, Seek.cases.Name.make({ name: typed })), ForgetTyping.make())
    }
    case "ForgotTyping":
      return stay({ ...model, typed: "" })
    case "ClickedRow": {
      const next = enter(model, message.pane)
      const { index, row } = message
      const inPlace = isInPlace(next, row, index)
      if (message.extend && inPlace) return pickAt(next, index, true)
      if (!message.toggle) return choose(next, inPlace ? PickRow(row, index) : named([row]))
      // Whether a row that has moved is in a frozen selection is not known here.
      if (!inPlace && next.choice.frozen) return stay(next)
      const choice = ToggleRow(next.choice, row, index)
      return choice && !inPlace
        ? choose(next, named(choice.row))
        : choice
          ? choose(next, choice)
          : also(
              stay(next),
              Notify.make({
                title: "This selection cannot grow one by one",
                detail: "Use Shift or Select All instead."
              })
            )
    }
    case "OpenedRow":
      return then(choose(enter(model, message.pane), PickRow(message.row, message.index)), (next) =>
        act(next, Action.OPEN)
      )
    case "PointedRow": {
      const next = enter(model, message.pane)
      const { index, row } = message
      const inPlace = isInPlace(next, row, index)
      if (IsChosen(next.choice, row, index) && (inPlace || !next.choice.frozen)) return stay(next)
      return choose(next, inPlace ? PickRow(row, index) : named([row]))
    }
    case "ClickedBlank":
      return choose(enter(model, message.pane), NoChoice)
    case "Scrolled": {
      const { first, last, serial } = message
      return stay({
        ...model,
        pane: model.pane.map((pane) => (pane.serial === serial ? { ...pane, first, last } : pane))
      })
    }
    case "Measured":
      return stay({ ...model, grid: { lane: Math.max(message.lane, 1), line: Math.max(message.line, 1) } })
    case "ChangedSort": {
      const { field, order } = model.arrangement
      const flipped = order === SortOrder.ASCENDING ? SortOrder.DESCENDING : SortOrder.ASCENDING
      // Finder starts with the newest and the largest.
      const first =
        message.field === SortField.SIZE || message.field === SortField.MODIFIED
          ? SortOrder.DESCENDING
          : SortOrder.ASCENDING
      return arrange(model, {
        ...model.arrangement,
        field: message.field,
        order: field === message.field ? flipped : first
      })
    }
    case "ChangedSearch":
      return search({ ...model, search: { ...model.search, text: message.text } })
    case "ChangedScope":
      return search({ ...model, search: { ...model.search, scope: message.scope } })
    case "SettledSearch":
      return settle(model)

    case "AskedMore": {
      const listing = ActivePane(model)?.listing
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

    case "OpenedListing": {
      const at = model.pane.findIndex(({ serial }) => serial === message.serial)
      // The user has already gone elsewhere.
      if (at < 0) return [model, [Command.match(CloseListing.make({ listingId: message.listing.listingId }), quiet)]]
      const pane = model.pane[at]
      const next = edit(model, at, (old) => Adopt(old, message.listing))
      if (!pane || at !== model.active) return seekWanted(next)
      return then(resume({ ...next, choice: Resettle(model.choice, pane, message.listing) }), seekWanted)
    }
    case "FailedListing": {
      const at = model.pane.findIndex(({ serial }) => serial === message.serial)
      return stay(edit(model, at, (pane) => ({ ...pane, problem: message.text })))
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
    case "LostListing":
      return [model, openAt(model, paneOf(model, message.listingId))]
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
      if (offset === null) return stay({ ...model, quest: null })
      const [next, order] = goAt(model, offset)
      // While its window is on the way the rows may still move, and then it has to be looked for again.
      return [next.awaited === null ? next : { ...next, quest }, order]
    }
    case "FrozeSelection": {
      const { manifest, quest } = message
      const wanted = quest === model.quest?.id
      if (wanted && isCurrent(model, manifest) && manifest.count > 0) {
        // The answer says which rows were frozen, whatever was asked for. The highlight now goes by those offsets, so rows from before may not stay on screen.
        return choose(edit(model, model.active, DropStale), Freeze(model.choice, manifest))
      }
      const release = Command.match(ReleaseSelection.make({ manifestId: manifest.manifestId }), quiet)
      return wanted
        ? [
            { ...model, quest: null },
            [release, Notify.make({ title: "The folder changed while it was being selected", detail: "Select again." })]
          ]
        : [model, [release]]
    }
    case "Failed":
      return [model, [Notify.make({ title: message.text, detail: message.detail })]]

    case "DroppedRow": {
      const place = ActivePlace(model)
      const source = sourceOf(model, place, model.choice)
      if (!source || !place) return stay(model)
      const near = place.remoteId === message.target.remoteId && place.bucket === message.target.bucket
      if (near && place.prefix === message.target.prefix && !IsSearching(model)) return stay(model)
      // Like Finder: a drag moves within one volume and copies to another.
      const tag = near && !message.copy ? "Move" : "Copy"
      return prepare(model, JobRequest.cases[tag].make({ source, target: message.target }))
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
      const { key, name } = created
      const row: Row = { kind: RowKind.FOLDER, key, name, addressable: IsAddressable(key) }
      return choose(next, named([row]))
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
      const next = { ...model, sheet: null }
      // New credentials may open what the old ones could not.
      return [next, next.pane.flatMap(({ problem }, at) => (problem === null ? [] : openAt(next, at)))]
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
      return place ? go(next, place) : stay({ ...next, ...rest, pane: [], active: 0, info: null })
    }
    case "ClosedSheet":
      // Interrupting the count drops the plan on the server.
      return [{ ...model, sheet: null }, model.sheet?._tag === "Counting" ? [Command.interrupt(PlanJob)] : []]
    case "ClosedLook":
      return stay({ ...model, looking: false })
    case "ClosedInfo":
      return stay({ ...model, info: null })
  }
}

/** The answer changes nothing on screen: a stream brings the news, or nobody waits for it. */
const ignore = () => Component.noop
const quiet = { onSuccess: ignore, onFailure: ignore } as const

/** Manifests still needed: the selection, the clipboard, and what a plan being counted reads. */
const frozenOf = ({ choice, clipboard, sheet }: FinderModel) => {
  const request = sheet?._tag === "Counting" && sheet.request._tag !== "Rename" ? sheet.request : undefined
  const held = new Set<ManifestId>()
  for (const selection of [
    ToSelection(choice),
    clipboard && ToSelection(clipboard.choice),
    request?.source.selection
  ]) {
    if (selection?._tag === "Manifest") held.add(ManifestId.make(selection.manifestId))
  }
  return held
}

/** Keeps promises no single message should have to remember: rows on screen get loaded, and what is dropped is freed. */
const tidy = (before: FinderModel, [after, order]: Next): Next => {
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
  const model = load.length === 0 ? after : { ...after, pane }

  const open = new Set(model.pane.map(({ listing }) => listing?.listingId))
  const close = before.pane.flatMap(({ listing }) =>
    listing && !open.has(listing.listingId)
      ? [Command.match(CloseListing.make({ listingId: listing.listingId }), quiet)]
      : []
  )
  const held = frozenOf(model)
  const release = Array.from(frozenOf(before))
    .filter((manifestId) => !held.has(manifestId))
    .map((manifestId) => Command.match(ReleaseSelection.make({ manifestId }), quiet))

  const deskOf = (state: FinderModel) => ({
    place: ActivePlace(state) ?? null,
    mode: state.mode,
    field: state.arrangement.field,
    order: state.arrangement.order
  })
  const desk = deskOf(model)
  const save = Equal.equals(deskOf(before), desk) ? [] : [SaveDesk.make({ desk })]
  return [model, [...order, ...load, ...close, ...release, ...save]]
}

/** The whole behaviour of the window: what each message changes and which work it starts. */
export const Reduce = (model: FinderModel, message: FinderMessage): Next => tidy(model, respond(model, message))
