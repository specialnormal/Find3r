import { expect, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { KeyValueStore } from "effect/persistence"
import type { Component } from "effect/ui"
import { Toaster } from "effect/ui/kit"

import { ContentMemoryLayer } from "@/client/adapter/content.memory.adapter"
import {
  FinderMemory,
  FinderMemoryLayer,
  FolderRow,
  ObjectRow,
  SampleLocation,
  SampleRemoteId
} from "@/client/adapter/finder.memory.adapter"
import { SearchScope, ViewMode } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { JobRepositoryLayer } from "@/client/repository/job.repository"
import { ListingRepositoryLayer } from "@/client/repository/listing.repository"
import { CreateFolder } from "@/client/repository/object.repository"
import { PlaceRepositoryLayer } from "@/client/repository/place.repository"
import { RemoveRemote } from "@/client/repository/remote.repository"
import { SessionRepositoryLayer } from "@/client/repository/session.repository"
import { DescribeUpload, UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { JobAction, JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { SortField, SortOrder } from "@/shared/config/listing.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, PlanEvent, type Job } from "@/shared/dto/job.dto"
import { FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingId, Revision } from "@/shared/dto/listing.dto"
import { QuestionId } from "@/shared/dto/question.dto"

import { Notify, RecallDesk, SaveDesk, SaveObject } from "./order.usecase"
import { IndexOf, RowAt } from "./pane.usecase"
import { Reduce, type FinderService } from "./reduce.usecase"
import { ChoiceCount } from "./selection.usecase"
import { ActivePane, ActivePlace, FinderMessage, StartModel, UploadPhase, type FinderModel } from "./state.usecase"
import { SendUpload, UploadEvent } from "./upload.usecase"

const M = FinderMessage

const layer = Layer.mergeAll(
  JobRepositoryLayer,
  ListingRepositoryLayer,
  CreateFolder.layer,
  RemoveRemote.layer,
  DescribeUpload.layer,
  SaveObject.layer.pipe(Layer.provide(SessionRepositoryLayer)),
  Layer.mergeAll(RecallDesk.layer, SaveDesk.layer).pipe(
    Layer.provide(PlaceRepositoryLayer),
    Layer.provide(KeyValueStore.layerMemory)
  ),
  Notify.layer.pipe(Layer.provide(Toaster.layer)),
  SendUpload.layer.pipe(Layer.provide(UploadRepositoryLayer))
).pipe(Layer.provideMerge(Layer.merge(FinderMemoryLayer, ContentMemoryLayer)))

/** Orders without an answer give back whatever their work returned. */
const isAnswer = (back: FinderMessage | Component.Noop): back is FinderMessage =>
  typeof back === "object" && "_tag" in back

/**
 * The window without a screen: it carries out every order against the server in memory and feeds the answers back,
 * until nothing is left to do. Timers are left out, because each test says itself when time has passed.
 */
const makeWindow = Effect.gen(function* () {
  const context = yield* Effect.context<FinderService>()
  let model: FinderModel = StartModel
  const order: string[] = []

  const send = (message: FinderMessage): Effect.Effect<void> =>
    Effect.gen(function* () {
      const [next, work] = Reduce(model, message)
      model = next
      for (const one of work) {
        order.push(one.name)
        if (one._tag === "Interrupt" || one.name === "ForgetTyping" || one.name === "SettleSearch") continue
        const work = one._tag === "Stream" ? Stream.runCollect(one.stream) : Effect.map(one.effect, (back) => [back])
        for (const back of yield* Effect.provide(work, context)) if (isAnswer(back)) yield* send(back)
      }
    })
  const act = (action: Action) => send(M.Acted({ action }))
  const at = (index: number) => {
    const pane = ActivePane(model)
    const row = pane && RowAt(pane, index)
    if (!row) throw new Error(`No row at ${index}`)
    return { pane: model.active, row, index }
  }
  return {
    send,
    act,
    order,
    get model() {
      return model
    },
    chosen: () => model.choice.row.map(({ name }) => name),
    place: () => ActivePlace(model)?.prefix,
    click: (index: number, held: { extend?: true; toggle?: true } = {}) =>
      send(M.ClickedRow({ ...at(index), extend: held.extend ?? false, toggle: held.toggle ?? false })),
    open: (index: number) => send(M.OpenedRow(at(index))),
    press: (step: Step, extend = false) => send(M.Stepped({ step, extend }))
  }
})

const sample = [
  FolderRow("trip/"),
  FolderRow("trip/day/"),
  FolderRow("work/"),
  ObjectRow("trip/beach.jpg", 2_400_000),
  ObjectRow("trip/day/sun.jpg", 10),
  ObjectRow("a.txt", 12),
  ObjectRow("b.txt", 5),
  ObjectRow("c.txt", 90)
]

const makeOpen = Effect.gen(function* () {
  yield* (yield* FinderMemory).fill(sample)
  const window = yield* makeWindow
  yield* window.send(M.ChosePlace({ location: SampleLocation }))
  return window
})
const test = it.layer(layer, { buildPerTest: true })

test("the Finder window", (it) => {
  it.effect("walks into a folder and back, selecting where it came from", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.open(0)
      expect(window.place()).toBe("trip/")
      yield* window.open(0)
      expect(window.place()).toBe("trip/day/")
      yield* window.act(Action.PARENT)
      expect([window.place(), window.chosen()]).toEqual(["trip/", ["day"]])
      yield* window.act(Action.BACK)
      yield* window.act(Action.BACK)
      yield* window.act(Action.BACK)
      expect([window.place(), window.chosen()]).toEqual(["", ["trip"]])
      yield* window.act(Action.FORWARD)
      expect(window.place()).toBe("trip/")
      expect(window.order.filter((name) => name === "find3r/CloseListing").length).toBeGreaterThan(4)
    })
  )

  it.effect("selects with arrows, Shift and Command", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.press(Step.DOWN)
      yield* window.press(Step.DOWN)
      yield* window.press(Step.DOWN, true)
      yield* window.press(Step.DOWN, true)
      expect(window.chosen()).toEqual(["work", "a.txt", "b.txt"])
      yield* window.press(Step.UP, true)
      expect(window.chosen()).toEqual(["work", "a.txt"])
      yield* window.click(4, { toggle: true })
      yield* window.click(2, { toggle: true })
      expect(window.chosen()).toEqual(["work", "c.txt"])
      yield* window.act(Action.SELECT_ALL)
      expect(window.chosen()).toHaveLength(5)
      yield* window.act(Action.CLEAR)
      expect(window.chosen()).toEqual([])
    })
  )

  it.effect("jumps to a name while it is typed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.Typed({ text: "b" }))
      yield* window.send(M.Typed({ text: "." }))
      expect(window.chosen()).toEqual(["b.txt"])
      yield* window.send(M.ForgotTyping())
      yield* window.send(M.Typed({ text: "W" }))
      expect(window.chosen()).toEqual(["work"])
    })
  )

  it.effect("re-sorts, starting with the largest, and keeps the selected row in view", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.send(M.ChangedSort({ field: SortField.SIZE }))
      expect(window.model.arrangement).toMatchObject({ field: SortField.SIZE, order: SortOrder.DESCENDING })
      expect(window.chosen()).toEqual(["a.txt"])
      expect(window.model.choice.cursor).toBe(3)
      expect(window.model.reveal).toMatchObject({ index: 3, top: false })
      yield* window.send(M.ChangedSort({ field: SortField.SIZE }))
      expect(window.model.arrangement.order).toBe(SortOrder.ASCENDING)
    })
  )

  it.effect("filters loaded rows, and clears the filter when it goes elsewhere", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.ChangedSearch({ text: "txt" }))
      expect(ActivePane(window.model)?.listing).toMatchObject({ rowCount: 3, loadedCount: 5 })
      yield* window.act(Action.CLEAR)
      expect(ActivePane(window.model)?.listing?.rowCount).toBe(5)
      yield* window.send(M.ChangedSearch({ text: "trip" }))
      yield* window.open(0)
      expect(window.model.search.text).toBe("")
      expect(ActivePane(window.model)?.listing?.arrangement.filter).toBe("")
    })
  )

  it.effect("searches the whole bucket by prefix, below the open folder", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.open(0)
      yield* window.send(M.ChangedScope({ scope: SearchScope.PREFIX }))
      yield* window.send(M.ChangedSearch({ text: "day/s" }))
      yield* window.send(M.SettledSearch())
      expect(ActivePane(window.model)?.target).toMatchObject({ _tag: "Search", start: "trip/day/s" })
      yield* window.click(0)
      expect(window.chosen()).toEqual(["sun.jpg"])
      yield* window.act(Action.CLEAR)
      yield* window.send(M.SettledSearch())
      expect([window.place(), ActivePane(window.model)?.target._tag]).toEqual(["trip/", "Folder"])
    })
  )

  it.effect("opens columns side by side and walks between them", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.click(0)
      expect(window.model.pane.map(({ target }) => target.location.prefix)).toEqual(["", "trip/"])
      expect(window.place()).toBe("")
      yield* window.press(Step.RIGHT)
      expect([window.place(), window.chosen()]).toEqual(["trip/", ["day"]])
      expect(window.model.pane).toHaveLength(3)
      yield* window.press(Step.DOWN)
      expect([window.model.pane.length, window.chosen()]).toEqual([2, ["beach.jpg"]])
      yield* window.press(Step.RIGHT)
      expect(window.place()).toBe("trip/")
      yield* window.press(Step.LEFT)
      expect([window.place(), window.chosen()]).toEqual(["", ["trip"]])
      yield* window.press(Step.LEFT)
      expect(window.place()).toBe("")
      yield* window.press(Step.RIGHT)
      yield* window.act(Action.VIEW_LIST)
      expect(window.model.pane).toHaveLength(1)
      expect(window.place()).toBe("trip/")
    })
  )

  it.effect("deletes only after a confirmation that shows the frozen count", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const memory = yield* FinderMemory
      yield* window.click(2)
      yield* window.click(3, { toggle: true })
      yield* window.act(Action.DELETE)
      expect(window.model.sheet).toMatchObject({ _tag: "Confirm", plan: { count: 2, kind: JobKind.DELETE } })
      expect(yield* memory.call).not.toContain("JobStart")
      yield* window.send(M.ConfirmedJob({ conflict: ConflictPolicy.ASK }))
      expect(window.model).toMatchObject({ sheet: null, panel: true, job: [{ kind: JobKind.DELETE }] })
      expect(window.chosen()).toEqual([])
      yield* window.send(M.ConfirmedJob({ conflict: ConflictPolicy.ASK }))
      expect((yield* memory.call).filter((name) => name === "JobStart")).toHaveLength(1)
    })
  )

  it.effect("drops a plan nobody confirmed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.act(Action.DELETE)
      yield* window.send(M.ClosedSheet())
      yield* window.send(M.ConfirmedJob({ conflict: ConflictPolicy.REPLACE }))
      expect(window.model.job).toEqual([])
    })
  )

  it.effect("copies and moves what was copied, from wherever that was", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.act(Action.COPY)
      yield* window.open(0)
      yield* window.act(Action.PASTE)
      expect(window.model.job[0]).toMatchObject({ kind: JobKind.COPY, label: "a.txt", target: "photo/trip/" })
      expect(window.model.clipboard).not.toBeNull()
      yield* window.act(Action.MOVE)
      expect(window.model.job[0]).toMatchObject({ kind: JobKind.MOVE })
      expect(window.model.clipboard).toBeNull()
      const { length } = window.model.job
      yield* window.act(Action.PASTE)
      expect(window.model.job).toHaveLength(length)
    })
  )

  it.effect("moves a dragged row within the bucket and copies it to another", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.send(M.DroppedRow({ target: SampleLocation, copy: false }))
      expect(window.model.job).toEqual([])
      yield* window.send(
        M.DroppedRow({ target: { ...SampleLocation, prefix: FolderPrefix.make("work/") }, copy: false })
      )
      expect(window.model.job[0]?.kind).toBe(JobKind.MOVE)
      yield* window.click(2)
      yield* window.send(
        M.DroppedRow({ target: { ...SampleLocation, prefix: FolderPrefix.make("work/") }, copy: true })
      )
      expect(window.model.job[0]?.kind).toBe(JobKind.COPY)
    })
  )

  it.effect("renames in place, and says what is wrong with a name", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.act(Action.RENAME)
      yield* window.send(M.SubmittedName({ name: "a/b" }))
      expect(window.model.rename?.problem).toContain("cannot contain")
      yield* window.send(M.SubmittedName({ name: "" }))
      expect(window.model.rename?.problem).toBe("Enter a name.")
      yield* window.send(M.SubmittedName({ name: "z.txt" }))
      expect(window.model).toMatchObject({ rename: null, job: [{ kind: JobKind.RENAME }], panel: false })
      // Leaving the field sends the name once more.
      yield* window.send(M.SubmittedName({ name: "z.txt" }))
      expect(window.model.job).toHaveLength(1)
      yield* window.click(3)
      yield* window.act(Action.RENAME)
      yield* window.send(M.SubmittedName({ name: "b.txt" }))
      expect(window.model.job).toHaveLength(1)
    })
  )

  it.effect("makes a folder and selects it, or keeps the dialog open to explain", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.NEW_FOLDER)
      yield* window.send(M.SubmittedFolder({ name: "work" }))
      expect(window.model.sheet).toMatchObject({ busy: false, problem: "“work” already exists. Choose another name." })
      yield* window.send(M.SubmittedFolder({ name: ".." }))
      expect(window.model.sheet).toMatchObject({ problem: expect.stringContaining("cannot") })
      yield* window.send(M.SubmittedFolder({ name: "ใหม่" }))
      expect([window.model.sheet, window.chosen()]).toEqual([null, ["ใหม่"]])
    })
  )

  it.effect("uploads picked files and asks about a taken name", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedFile({ file: [new File(["1"], "new.txt"), new File(["2"], "a.txt")], location: null }))
      expect(window.model.upload.map(({ phase }) => phase)).toEqual([UploadPhase.DONE, UploadPhase.TAKEN])
      const taken = window.model.upload[1]?.uploadId ?? JobId.make("")
      const questionId = window.model.upload[1]?.taken?.questionId ?? null
      // An answer to a question about something else is asked again.
      const wrong = QuestionId.make("00000005-0000-4000-8000-000000000009")
      yield* window.send(M.AnsweredUpload({ uploadId: taken, conflict: ConflictPolicy.REPLACE, questionId: wrong }))
      expect(window.model.upload[1]).toMatchObject({ phase: UploadPhase.TAKEN, taken: { questionId } })
      const next = window.model.upload[1]?.uploadId ?? taken
      yield* window.send(M.AnsweredUpload({ uploadId: next, conflict: ConflictPolicy.KEEP_BOTH, questionId }))
      expect(window.model.upload[1]?.uploadId).not.toBe(taken)
      const again = window.model.upload[1]?.uploadId ?? taken
      yield* window.send(M.AnsweredUpload({ uploadId: again, conflict: null, questionId: null }))
      expect(window.model.upload[1]?.phase).toBe(UploadPhase.CANCELED)
      yield* window.send(M.DismissedUpload({ uploadId: again }))
      yield* window.send(M.CanceledUpload({ uploadId: window.model.upload[0]?.uploadId ?? again }))
      expect(window.model.upload).toHaveLength(1)
      expect(window.order.at(-1)).toBe("find3r/SendUpload")
      const place = { ...SampleLocation, prefix: FolderPrefix.make("work/") }
      yield* window.send(M.PickedFile({ file: [], location: place }))
      expect(window.model.upload).toHaveLength(1)
    })
  )

  it.effect("downloads files, but not folders", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(0)
      yield* window.act(Action.DOWNLOAD)
      expect(window.model.download).toEqual([])
      yield* window.click(2)
      yield* window.click(3, { extend: true })
      yield* window.act(Action.DOWNLOAD)
      expect(window.model.download.map(({ url }) => new URLSearchParams(url.split("?")[1]).get("key"))).toEqual([
        "a.txt",
        "b.txt"
      ])
    })
  )

  it.effect("opens Quick Look for a file, follows the arrows and closes again", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.open(2)
      expect(window.model.looking).toBe(true)
      yield* window.press(Step.DOWN)
      expect([window.model.looking, window.chosen()]).toEqual([true, ["b.txt"]])
      yield* window.act(Action.CLEAR)
      expect([window.model.looking, window.chosen()]).toEqual([false, ["b.txt"]])
      yield* window.act(Action.INFO)
      expect(window.model.info?.key).toBe("b.txt")
      yield* window.send(M.ClosedInfo())
      expect(window.model.info).toBeNull()
    })
  )
})

test("a long folder", (it) => {
  const long = Array.from({ length: 5_000 }, (_, index) => ObjectRow(`${String(index).padStart(5, "0")}.txt`, 1))
  const makeLong = Effect.gen(function* () {
    yield* (yield* FinderMemory).fill(long)
    const window = yield* makeWindow
    yield* window.send(M.ChosePlace({ location: SampleLocation }))
    return window
  })

  it.effect("reaches the last row before it has been scrolled to", () =>
    Effect.gen(function* () {
      const window = yield* makeLong
      yield* window.press(Step.LAST)
      expect(window.chosen()).toEqual(["04999.txt"])
      expect(window.model.reveal?.index).toBe(4_999)
    })
  )

  it.effect("freezes a selection too large to name, and lets go of it", () =>
    Effect.gen(function* () {
      const window = yield* makeLong
      const memory = yield* FinderMemory
      yield* window.act(Action.SELECT_ALL)
      expect(ChoiceCount(window.model.choice)).toBe(5_000)
      yield* window.click(3, { toggle: true })
      expect(ChoiceCount(window.model.choice)).toBe(4_999)
      yield* window.act(Action.DELETE)
      expect(window.model.sheet).toMatchObject({ plan: { count: 4_999 } })
      yield* window.send(M.ClosedSheet())
      expect(yield* memory.call).not.toContain("SelectionRelease")
      yield* window.click(0)
      expect(yield* memory.call).toContain("SelectionRelease")
    })
  )

  it.effect("extends over rows it has not loaded", () =>
    Effect.gen(function* () {
      const window = yield* makeLong
      yield* window.click(10)
      yield* window.press(Step.LAST, true)
      expect(ChoiceCount(window.model.choice)).toBe(4_990)
      expect(window.model.choice).toMatchObject({
        anchor: 10,
        cursor: 4_999,
        frozen: { manifest: { start: 10, end: 5_000 } }
      })
    })
  )

  it.effect("keeps the first visible row in place when the rows are sorted", () =>
    Effect.gen(function* () {
      const window = yield* makeLong
      const serial = ActivePane(window.model)?.serial ?? 0
      yield* window.send(M.Scrolled({ serial, first: 300, last: 340 }))
      const listing = ActivePane(window.model)?.listing
      if (!listing) throw new Error("not open")
      const memory = yield* FinderMemory
      yield* memory.fill([ObjectRow("000.txt", 1), ...long])
      yield* window.act(Action.REFRESH)
      expect(window.model.reveal).toMatchObject({ index: 301, top: true })
      const pane = ActivePane(window.model)
      expect(pane && IndexOf(pane, "00300.txt")).toBe(301)
    })
  )
})

test("trouble", (it) => {
  it.effect("shows why a folder did not open and tries again on request", () =>
    Effect.gen(function* () {
      const memory = yield* FinderMemory
      const window = yield* makeWindow
      yield* memory.breakProvider
      yield* window.send(M.ChosePlace({ location: SampleLocation }))
      expect(ActivePane(window.model)?.problem).toBe("The provider cannot be reached.")
      yield* window.act(Action.REFRESH)
      expect(ActivePane(window.model)).toMatchObject({ problem: null, listing: { rowCount: 5 - 1 } })
    })
  )

  it.effect("opens everything again after the server forgot it", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const memory = yield* FinderMemory
      yield* window.send(M.ChangedConnection({ online: true, epoch: 1 }))
      const before = ActivePane(window.model)?.listing?.listingId
      yield* memory.expire
      yield* window.send(M.ChangedConnection({ online: false, epoch: 1 }))
      expect(window.model.online).toBe(false)
      yield* window.send(M.ChangedConnection({ online: true, epoch: 2 }))
      expect(ActivePane(window.model)?.listing?.listingId).not.toBe(before)
      yield* memory.expire
      yield* window.act(Action.REFRESH)
      expect(ActivePane(window.model)?.listing?.rowCount).toBe(5)
    })
  )

  it.effect("tells about a selection the server no longer holds", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* (yield* FinderMemory).fill([])
      yield* window.act(Action.DELETE)
      expect(window.model.sheet).toBeNull()
      expect(window.order.at(-1)).toBe("find3r/Notify")
    })
  )

  it.effect("ignores answers for a folder that was left", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const listing = ActivePane(window.model)?.listing
      if (!listing) throw new Error("not open")
      yield* window.open(0)
      yield* window.send(M.OpenedListing({ serial: 1, listing }))
      yield* window.send(M.ChangedListing({ listing }))
      yield* window.send(M.FoundPick({ quest: 1, position: { ...listing, offset: 0 } }))
      expect([window.place(), window.chosen()]).toEqual(["trip/", []])
    })
  )
})

test("jobs and remotes", (it) => {
  const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }
  const job: Job = {
    jobId: JobId.make("00000003-0000-4000-8000-000000000001"),
    kind: JobKind.COPY,
    state: JobState.WAITING,
    phase: JobPhase.TRANSFER,
    label: "a.txt",
    target: "photo/",
    count: 1,
    doneCount: 0,
    skippedCount: 0,
    failedCount: 0,
    keptCount: 0,
    size: 1,
    doneSize: 0,
    current: null,
    conflict: null,
    action: [JobAction.RESOLVE],
    detail: null,
    created: moment,
    updated: moment
  }

  it.effect("opens the panel when a job starts to wait, but not again after it was closed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.ChangedJob({ job: [job] }))
      expect(window.model.panel).toBe(true)
      yield* window.send(M.ToggledPanel({ open: false }))
      yield* window.send(M.ChangedJob({ job: [job] }))
      expect(window.model.panel).toBe(false)
    })
  )

  it.effect("passes the buttons of a job on to the server", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const memory = yield* FinderMemory
      const questionId = QuestionId.make("00000005-0000-4000-8000-000000000001")
      const conflict = { questionId, item: 0, name: "a", sourceSize: 1, targetSize: 1, targetModified: moment }
      yield* memory.plantJob({ ...job, conflict })
      const { jobId } = job
      yield* window.send(M.AnsweredJob({ jobId, questionId, choice: ConflictPolicy.REPLACE, everyItem: true }))
      for (const action of [JobAction.CANCEL, JobAction.RESUME, JobAction.DISMISS, JobAction.RESOLVE]) {
        yield* window.send(M.ActedOnJob({ jobId, action }))
      }
      expect(yield* memory.call).toEqual(expect.arrayContaining(["JobResolve", "JobCancel", "JobResume", "JobDismiss"]))
    })
  )

  it.effect("leaves a removed remote for good", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.AskedRemove({ remote: { state: "broken", id: SampleRemoteId, detail: "Unreadable." } }))
      expect(window.model.sheet).toMatchObject({ _tag: "Remove", name: "this unreadable remote" })
      yield* window.send(M.ConfirmedRemove())
      expect(window.model).toMatchObject({ sheet: null, pane: [], history: { entry: [] } })
      yield* window.send(M.AskedRemove({ remote: { state: "broken", id: SampleRemoteId, detail: "Unreadable." } }))
      yield* window.send(M.ConfirmedRemove())
      expect(window.model.sheet).toMatchObject({ busy: false, problem: "This remote was removed." })
    })
  )

  it.effect("comes back to the same folder and view after a reload", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.open(0)
      yield* window.act(Action.VIEW_ICON)
      const again = yield* makeWindow
      yield* again.send(M.Recalled({ desk: null }))
      expect(again.place()).toBeUndefined()
      const recalled = yield* RecallDesk.make().effect
      yield* again.send(recalled)
      expect([again.place(), again.model.mode]).toEqual(["trip/", ViewMode.ICON])
      expect(ObjectKey.make("a")).toBe("a")
    })
  )

  it.effect("does nothing that needs a folder while none is open", () =>
    Effect.gen(function* () {
      const window = yield* makeWindow
      const passive = Object.values(Action).filter((action) => !/^view-|^search$|^upload$/.test(action))
      yield* Effect.forEach(passive, window.act, { discard: true })
      yield* window.press(Step.DOWN)
      yield* window.send(M.DroppedRow({ target: SampleLocation, copy: true }))
      expect(window.model).toEqual(StartModel)
    })
  )

  it.effect("ignores answers to questions nobody asks any more", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const before = window.model
      const gone = ListingId.make("00000001-0000-4000-8000-999999999999")
      const old = JobId.make("00000003-0000-4000-8000-999999999999")
      const counting = PlanEvent.cases.Counting.make({ count: 3, size: 0 })
      yield* window.send(M.MissedWindow({ listingId: gone, revision: Revision.make(1), offset: 0 }))
      const revision = Revision.make(1)
      yield* window.send(
        M.FoundRow({ key: ObjectKey.make("a.txt"), position: { listingId: gone, revision, offset: 1 } })
      )
      yield* window.send(M.FoundPick({ quest: 0, position: { listingId: gone, revision, offset: 2 } }))
      yield* window.send(M.ChangedPlan({ jobId: old, event: counting }))
      yield* window.send(
        M.RetriedUpload({ uploadId: old, nextId: old, conflict: ConflictPolicy.REPLACE, questionId: null })
      )
      yield* window.send(M.SubmittedFolder({ name: "late" }))
      yield* window.send(M.ConfirmedRemove())
      expect(window.model).toEqual(before)
    })
  )

  it.effect("keeps the outcome of every upload until it is dismissed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedFile({ file: [new File(["x"], "new.txt")], location: null }))
      const uploadId = window.model.upload[0]?.uploadId ?? JobId.make("00000003-0000-4000-8000-000000000000")
      const after = (event: UploadEvent) =>
        Effect.map(window.send(M.ChangedUpload({ uploadId, event })), () => window.model.upload[0])
      expect(yield* after(UploadEvent.cases.Skipped.make({}))).toMatchObject({ phase: UploadPhase.SKIPPED })
      expect(yield* after(UploadEvent.cases.Failed.make({ detail: "Full." }))).toMatchObject({
        phase: UploadPhase.FAILED,
        detail: "Full."
      })
      expect(yield* after(UploadEvent.cases.Expired.make({}))).toMatchObject({ detail: "Your session ended." })
      yield* window.send(M.DismissedUpload({ uploadId }))
      expect(window.model.upload).toEqual([])
    })
  )

  it.effect("measures the view, so that Page Down moves by what is visible", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_ICON)
      yield* window.send(M.Measured({ lane: 2, line: 1 }))
      yield* window.press(Step.DOWN)
      yield* window.press(Step.PAGE_DOWN)
      expect(window.chosen()).toEqual(["a.txt"])
      yield* window.act(Action.SEARCH)
      expect(window.model.seek).toBe(1)
    })
  )

  it.effect("refuses a file whose name cannot be stored, and still sends the others", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedFile({ file: [new File(["x"], ".."), new File(["y"], "fine.txt")], location: null }))
      expect(window.model.upload.map(({ name }) => name)).toEqual(["fine.txt"])
      expect(window.order).toContain("find3r/Notify")
    })
  )
})
