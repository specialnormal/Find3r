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
import { SearchScope } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { JobRepositoryLayer } from "@/client/repository/job.repository"
import { ListingRepositoryLayer } from "@/client/repository/listing.repository"
import { LookRepositoryLayer } from "@/client/repository/look.repository"
import { CreateFolder } from "@/client/repository/object.repository"
import { PlaceRepositoryLayer } from "@/client/repository/place.repository"
import { RemoveRemote } from "@/client/repository/remote.repository"
import { ConnectionRepository, SessionRepositoryLayer } from "@/client/repository/session.repository"
import { SettingRepositoryLayer } from "@/client/repository/setting.repository"
import { DescribeUpload, UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { JobAction, JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, LookDefault, ViewMode } from "@/shared/config/look.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, PlanEvent, type Job } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingId, Revision } from "@/shared/dto/listing.dto"
import type { Location } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"

import { Notify, RecallDesk, Reconnect, SaveLook, SaveObject, SavePlace } from "./order.usecase"
import { IndexOf, PaneState, RowAt } from "./pane.usecase"
import { Reduce, type FinderService } from "./reduce.usecase"
import { ChoiceCount } from "./selection.usecase"
import {
  ActivePane,
  ActivePlace,
  FinderMessage,
  LookOf,
  StartModel,
  UploadPhase,
  type FinderModel
} from "./state.usecase"
import { SendUpload, UploadEvent } from "./upload.usecase"

const M = FinderMessage
/** Each test says itself when time has passed. */
const timer = new Set([
  "ForgetTyping",
  "SettleSearch",
  "RestFolder",
  "LimitCheck",
  "RestCheck",
  "LimitPick",
  "LimitArrange",
  "RestArrange"
])

const layer = Layer.mergeAll(
  JobRepositoryLayer,
  ListingRepositoryLayer,
  CreateFolder.layer,
  RemoveRemote.layer,
  SettingRepositoryLayer,
  DescribeUpload.layer,
  SaveObject.layer.pipe(Layer.provide(SessionRepositoryLayer)),
  Layer.mergeAll(RecallDesk.layer, SaveLook.layer, SavePlace.layer).pipe(
    Layer.provide([LookRepositoryLayer, PlaceRepositoryLayer]),
    Layer.provide(KeyValueStore.layerMemory)
  ),
  Reconnect.layer.pipe(
    Layer.provide(Layer.succeed(ConnectionRepository, { change: Stream.empty, retry: Effect.void }))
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
        if (one._tag === "Interrupt" || timer.has(one.name)) continue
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
    at,
    order,
    get model() {
      return model
    },
    chosen: () => model.choice.row.map(({ name }) => name),
    place: () => ActivePlace(model)?.prefix,
    click: (index: number, held: { extend?: true; toggle?: true } = {}) =>
      send(M.ClickedRow({ ...at(index), extend: held.extend ?? false, toggle: held.toggle ?? false })),
    /** Picks up a row, as the browser tells it after a press and a small move. */
    drag: (index: number, pick = false) =>
      Effect.andThen(send(M.PointedRow({ ...at(index), pick })), send(M.DraggedRow(at(index)))),
    /** Lets go of what is dragged. */
    drop: (target: Location) => send(M.DroppedRow({ target, id: model.carry?.id ?? "" })),
    /** A double click, with the two presses and clicks that come before it. */
    open: (index: number) =>
      Effect.gen(function* () {
        const place = at(index)
        for (let turn = 0; turn < 2; turn++) {
          yield* send(M.PointedRow({ ...place, pick: true }))
          yield* send(M.ClickedRow({ ...place, extend: false, toggle: false }))
        }
        yield* send(M.OpenedRow(place))
      }),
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
      expect(window.model.pane).toHaveLength(2)
      yield* window.send(M.RestedFolder())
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

  it.effect("goes on from a row that is still selected after another one was taken out", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(1)
      yield* window.click(4, { toggle: true })
      yield* window.click(4, { toggle: true })
      yield* window.press(Step.DOWN)
      expect(window.chosen()).toEqual(["a.txt"])
      // The nearest one, on either side.
      yield* window.click(0, { toggle: true })
      yield* window.click(4, { toggle: true })
      yield* window.click(0, { toggle: true })
      yield* window.press(Step.UP)
      expect(window.chosen()).toEqual(["work"])
    })
  )

  it.effect("starts anew with the first or the last item when nothing is selected", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      // In a list nothing lies to the side. In the first column nothing lies to the left.
      for (const [view, right, left] of [
        [Action.VIEW_ICON, ["trip"], ["c.txt"]],
        [Action.VIEW_LIST, [], []],
        [Action.VIEW_COLUMN, ["trip"], []],
        [Action.VIEW_GALLERY, ["trip"], ["c.txt"]]
      ] as const) {
        yield* window.act(view)
        for (const [step, name] of [
          [Step.RIGHT, right],
          [Step.DOWN, ["trip"]],
          [Step.LEFT, left],
          [Step.UP, ["c.txt"]]
        ] as const) {
          // The last click took the only selected row out again, so the keyboard has no place any more.
          yield* window.click(3)
          yield* window.click(3, { toggle: true })
          expect(window.chosen()).toEqual([])
          yield* window.press(step, true)
          expect(window.chosen()).toEqual(name)
        }
      }
    })
  )

  it.effect("goes back from a column with Left when nothing is selected in it", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.click(1)
      yield* window.send(M.ClickedBlank({ pane: 1 }))
      expect(window.place()).toBe("work/")
      yield* window.press(Step.LEFT)
      expect([window.place(), window.chosen()]).toEqual(["", ["work"]])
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

  it.effect("moves a dragged row within the bucket and copies it with Option or to another", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const work = { ...SampleLocation, prefix: FolderPrefix.make("work/") }
      yield* window.click(2)
      yield* window.drag(2)
      yield* window.drop(SampleLocation)
      expect(window.model.job).toEqual([])
      yield* window.drop(work)
      expect(window.model.job[0]).toMatchObject({ kind: JobKind.MOVE, label: "a.txt" })
      yield* window.drag(2)
      yield* window.send(M.HeldCopy({ copy: true }))
      yield* window.drop(work)
      expect(window.model.job[0]?.kind).toBe(JobKind.COPY)
      yield* window.send(M.HeldCopy({ copy: false }))
      yield* window.drag(2)
      yield* window.drop({ ...SampleLocation, bucket: BucketName.make("backup") })
      expect(window.model.job[0]?.kind).toBe(JobKind.COPY)
    })
  )

  it.effect("drags the row under the pointer, not an older selection", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      // Pressing with Option selects nothing, so only the drag itself can tell.
      yield* window.drag(3)
      expect(window.chosen()).toEqual(["b.txt"])
      yield* window.send(M.HeldCopy({ copy: true }))
      yield* window.drop({ ...SampleLocation, prefix: FolderPrefix.make("work/") })
      expect(window.model.job[0]).toMatchObject({ kind: JobKind.COPY, label: "b.txt" })
    })
  )

  it.effect("drops nothing when something else is selected by then, and says so", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.click(3, { toggle: true })
      yield* window.drag(3)
      yield* window.send(M.ChangedSearch({ text: "c" }))
      yield* window.press(Step.DOWN)
      expect(window.chosen()).toEqual(["c.txt"])
      yield* window.drop({ ...SampleLocation, prefix: FolderPrefix.make("work/") })
      expect([window.model.job, window.order.at(-1)]).toEqual([[], "find3r/Notify"])
    })
  )

  it.effect("acts only on the row that was pressed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const [a, b] = [window.at(2), window.at(3)]
      const click = { extend: false, toggle: false }
      yield* window.click(2)
      yield* window.send(M.PointedRow({ ...a, pick: false }))
      yield* window.send(M.ClickedRow({ ...b, ...click }))
      expect(window.chosen()).toEqual(["a.txt"])
      yield* window.send(M.PointedRow({ ...a, pick: false }))
      yield* window.send(M.ClickedBlank({ pane: 0 }))
      expect(window.chosen()).toEqual(["a.txt"])
      yield* window.send(M.PointedBlank({ pane: 0, pick: false }))
      yield* window.send(M.ClickedRow({ ...b, ...click }))
      expect(window.chosen()).toEqual(["a.txt"])
      yield* window.send(M.PointedRow({ ...a, pick: false }))
      yield* window.send(M.DraggedRow(b))
      expect(window.model.carry).toBeNull()
      // The first click was on one row and the second on another that took its place.
      for (const place of [a, b]) {
        yield* window.send(M.PointedRow({ ...place, pick: true }))
        yield* window.send(M.ClickedRow({ ...place, ...click }))
      }
      yield* window.send(M.OpenedRow(b))
      expect([window.model.looking, window.chosen()]).toEqual([false, ["b.txt"]])
      // A screen reader clicks without a press.
      yield* window.send(M.ClickedRow({ ...a, ...click }))
      expect(window.chosen()).toEqual(["a.txt"])
      yield* window.send(M.ClickedBlank({ pane: 0 }))
      expect(window.chosen()).toEqual([])
      yield* window.send(M.PointedRow({ ...a, pane: 7, pick: true }))
      yield* window.send(M.PointedBlank({ pane: 0, pick: true }))
      expect(window.chosen()).toEqual([])
    })
  )

  it.effect("drops nothing that is not the drag under way", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const target = { ...SampleLocation, prefix: FolderPrefix.make("work/") }
      yield* window.click(2)
      yield* window.send(M.DroppedRow({ target, id: "1:a.txt" }))
      yield* window.drag(3)
      yield* window.send(M.DroppedRow({ target, id: "1:a.txt" }))
      yield* window.send(M.EndedDrag())
      yield* window.send(M.DroppedRow({ target, id: "1:b.txt" }))
      expect([window.model.carry, window.model.job]).toEqual([null, []])
    })
  )

  it.effect("puts no folder into itself or into what is below it", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.click(0, { toggle: true })
      yield* window.drag(0)
      for (const prefix of ["trip/", "trip/day/"]) {
        yield* window.drop({ ...SampleLocation, prefix: FolderPrefix.make(prefix) })
      }
      expect(window.model.job).toEqual([])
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
      expect(window.model.sheet).toBeNull()
      yield* window.act(Action.REFRESH)
      expect(window.chosen()).toEqual(["ใหม่"])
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
      expect(window.model.info).toBe(true)
      yield* window.act(Action.INFO)
      expect(window.model.info).toBe(false)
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
      const work = { ...SampleLocation, prefix: FolderPrefix.make("work/") }
      yield* window.drag(9)
      yield* window.drop(work)
      expect(window.model.job[0]).toMatchObject({ kind: JobKind.MOVE, count: 4_999 })
      // A drag holds its rows, but a drop has no use for them after something else was selected.
      yield* window.press(Step.FIRST)
      expect(yield* memory.call).not.toContain("SelectionRelease")
      yield* window.drop(work)
      expect(window.model.job).toHaveLength(1)
      yield* window.send(M.EndedDrag())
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
      yield* again.send(M.Recalled({ look: LookDefault, place: null }))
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
      const passive = Object.values(Action).filter((action) => !/^view-|^search$|^upload$|^setting$/.test(action))
      yield* Effect.forEach(passive, window.act, { discard: true })
      yield* window.press(Step.DOWN)
      yield* window.drop(SampleLocation)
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
      yield* window.send(M.Measured({ width: 260, height: 140 }))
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

test("the look of every folder", (it) => {
  it.effect("gives a field the direction that suits it, and leaves a ticked one alone", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const sort = () => [window.model.arrangement.field, window.model.arrangement.order]
      yield* window.send(M.PickedSort({ field: SortField.SIZE }))
      expect(sort()).toEqual([SortField.SIZE, SortOrder.DESCENDING])
      const { length } = window.order
      yield* window.send(M.PickedSort({ field: SortField.SIZE }))
      expect([sort(), window.order.length]).toEqual([[SortField.SIZE, SortOrder.DESCENDING], length])
      yield* window.send(M.PickedOrder({ order: SortOrder.ASCENDING }))
      expect(sort()).toEqual([SortField.SIZE, SortOrder.ASCENDING])
      yield* window.send(M.PickedSort({ field: SortField.KIND }))
      expect(sort()).toEqual([SortField.KIND, SortOrder.ASCENDING])
    })
  )

  it.effect("groups the open folder and those opened later, and steps over the headers", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedGroup({ group: GroupField.KIND }))
      const group = ActivePane(window.model)?.listing?.group.map(({ label }) => label)
      expect(group?.[0]).toBe("Folders")
      yield* window.click(1)
      yield* window.press(Step.DOWN)
      yield* window.press(Step.UP, true)
      expect(window.chosen()).toEqual(["work", "a.txt"])
      yield* window.open(0)
      expect(ActivePane(window.model)?.listing?.arrangement.group).toBe(GroupField.KIND)
    })
  )

  it.effect("takes new groups that come without a new revision", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedGroup({ group: GroupField.MODIFIED }))
      yield* window.click(3)
      const listing = ActivePane(window.model)?.listing
      if (!listing) throw new Error("not open")
      const group = [{ label: "Yesterday", count: listing.rowCount }]
      yield* window.send(M.ChangedListing({ listing: { ...listing, group } }))
      expect(ActivePane(window.model)?.listing?.group).toEqual(group)
      expect(window.chosen()).toEqual(["b.txt"])
    })
  )

  it.effect("remembers the look for every window and the place for one", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.PickedIconSize({ iconSize: IconSize.LARGE }))
      yield* window.send(M.PickedItemInfo({ on: false }))
      yield* window.send(M.PickedDetail({ on: false }))
      yield* window.send(M.PickedGroup({ group: GroupField.SIZE }))
      expect(window.order.filter((name) => name === "find3r/SavePlace")).toHaveLength(1)
      const { length } = window.order.filter((name) => name === "find3r/SaveLook")
      yield* window.open(0)
      expect(window.order.filter((name) => name === "find3r/SaveLook")).toHaveLength(length)
      const again = yield* makeWindow
      yield* again.send(yield* RecallDesk.make().effect)
      expect(LookOf(again.model)).toEqual({
        ...LookDefault,
        iconSize: IconSize.LARGE,
        itemInfo: false,
        detail: false,
        group: GroupField.SIZE
      })
      expect([again.place(), again.chosen()]).toEqual(["trip/", []])
    })
  )

  it.effect("keeps the rows in sight when more or fewer icons fit in a line", () =>
    Effect.gen(function* () {
      yield* (yield* FinderMemory).fill(Array.from({ length: 200 }, (_, index) => ObjectRow(`${1000 + index}.txt`, 1)))
      const window = yield* makeWindow
      yield* window.send(M.ChosePlace({ location: SampleLocation }))
      yield* window.act(Action.VIEW_ICON)
      yield* window.send(M.Measured({ width: 500, height: 400 }))
      const serial = ActivePane(window.model)?.serial ?? 0
      yield* window.send(M.Scrolled({ serial, first: 10, last: 13 }))
      expect(ActivePane(window.model)).toMatchObject({ first: 40, last: 55 })
      yield* window.send(M.Measured({ width: 300, height: 400 }))
      expect(window.model.reveal).toMatchObject({ index: 40, top: true })
      yield* window.act(Action.VIEW_GALLERY)
      yield* window.send(M.Scrolled({ serial, first: 7, last: 9 }))
      expect(ActivePane(window.model)).toMatchObject({ first: 7, last: 9 })
      yield* window.press(Step.RIGHT)
      yield* window.press(Step.RIGHT)
      expect(window.chosen()).toEqual(["1001.txt"])
    })
  )

  it.effect("opens and closes the options, first with Escape", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.click(2)
      yield* window.act(Action.VIEW_OPTION)
      expect(window.model.option).toBe(true)
      yield* window.act(Action.CLEAR)
      expect([window.model.option, window.chosen()]).toEqual([false, ["a.txt"]])
      yield* window.act(Action.VIEW_OPTION)
      yield* window.send(M.ClosedOption())
      yield* window.act(Action.INFO)
      yield* window.send(M.ClosedInfo())
      expect([window.model.option, window.model.info]).toEqual([false, false])
    })
  )

  it.effect("takes the new name when something else is clicked, and drops one that is no name", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const place = (index: number) => {
        const pane = ActivePane(window.model)
        const row = pane && RowAt(pane, index)
        if (!row) throw new Error("no row")
        return { pane: 0, row, index }
      }
      yield* window.send(M.DraftedName({ name: "nobody is asking" }))
      yield* window.click(2)
      yield* window.act(Action.RENAME)
      yield* window.send(M.DraftedName({ name: "z.txt" }))
      yield* window.send(M.PointedRow({ ...place(3), pick: true }))
      expect(window.model).toMatchObject({ rename: null, job: [{ kind: JobKind.RENAME, label: "a.txt" }] })
      yield* window.act(Action.RENAME)
      yield* window.send(M.DraftedName({ name: "a/b" }))
      yield* window.send(M.ClickedBlank({ pane: 0 }))
      expect(window.model.job).toHaveLength(1)
      expect(window.model.rename).toBeNull()
    })
  )
})

test("columns", (it) => {
  const deep = Array.from({ length: 12 }, (_, index) => `${"d/".repeat(index)}`)
  const makeDeep = Effect.gen(function* () {
    const memory = yield* FinderMemory
    yield* memory.fill([
      ...deep.slice(1).map((prefix) => FolderRow(prefix)),
      ...deep.map((prefix) => ObjectRow(`${prefix}file.txt`, 1))
    ])
    const window = yield* makeWindow
    yield* window.act(Action.VIEW_COLUMN)
    const last = FolderPrefix.make(deep.at(-1) ?? "")
    yield* window.send(M.ChosePlace({ location: { ...SampleLocation, prefix: last } }))
    return { memory, window }
  })
  type Window = Effect.Success<typeof makeWindow>
  const stateOf = (window: Window) => window.model.pane.map(({ state }) => (state === PaneState.LIVE ? 1 : 0)).join("")

  it.effect("keeps the eight columns nearest to the keyboard open, and opens others when they come near", () =>
    Effect.gen(function* () {
      const { memory, window } = yield* makeDeep
      expect(stateOf(window)).toBe("000011111111")
      expect((yield* memory.call).filter((name) => name === "ListingOpen")).toHaveLength(8)
      const last = window.model.pane[11]?.listing
      for (let left = 11; left > 3; left--) yield* window.press(Step.LEFT)
      expect([window.model.active, window.chosen()]).toEqual([3, ["d"]])
      // Going up closed what was below the folder that is selected now.
      expect(stateOf(window)).toBe("11111")
      expect(last && window.order).toContain("find3r/CloseListing")
    })
  )

  it.effect("keeps the rows of a column that sleeps, and reads it again when it is entered", () =>
    Effect.gen(function* () {
      const { memory, window } = yield* makeDeep
      yield* window.send(M.ChosePlace({ location: { ...SampleLocation, prefix: FolderPrefix.make(deep[7] ?? "") } }))
      expect(stateOf(window)).toBe("11111111")
      yield* window.click(0)
      const [root] = window.model.pane
      expect(root).toMatchObject({ state: PaneState.ASLEEP, listing: { rowCount: 2 } })
      const row = root && RowAt(root, 1)
      if (!row) throw new Error("the rows are gone")
      const before = (yield* memory.call).length
      yield* window.send(M.ClickedRow({ pane: 0, row, index: 1, extend: false, toggle: false }))
      expect(window.model.pane).toHaveLength(1)
      expect([window.model.pane[0]?.state, window.chosen()]).toEqual([PaneState.LIVE, ["file.txt"]])
      expect((yield* memory.call).slice(before)).toContain("ListingOpen")
    })
  )

  it.effect("closes the farthest column when the server has no memory left, one at a time", () =>
    Effect.gen(function* () {
      const { window } = yield* makeDeep
      const crowd = () => {
        const listing = ActivePane(window.model)?.listing
        return listing
          ? window.send(M.ChangedListing({ listing: { ...listing, phase: ListingPhase.CROWDED } }))
          : Effect.die("not open")
      }
      yield* crowd()
      expect(stateOf(window)).toBe("000001111111")
      yield* crowd()
      expect(stateOf(window)).toBe("000000111111")
      yield* window.send(M.ToggledPanel({ open: true }))
      expect(stateOf(window)).toBe("000000111111")
      for (let more = 0; more < 9; more++) yield* crowd()
      expect(stateOf(window)).toBe("000000000001")
      yield* window.send(M.ChosePlace({ location: SampleLocation }))
      expect(window.model.room).toBe(8)
    })
  )

  it.effect("waits for a rest before it opens a folder the arrows pass, but not for a click or Right", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.press(Step.DOWN)
      expect([window.model.pane.length, window.order.at(-1)]).toEqual([1, "RestFolder"])
      yield* window.press(Step.DOWN)
      yield* window.send(M.RestedFolder())
      expect(window.model.pane.map(({ target }) => target.location.prefix)).toEqual(["", "work/"])
      yield* window.press(Step.UP)
      yield* window.press(Step.RIGHT)
      expect([window.place(), window.chosen()]).toEqual(["trip/", ["day"]])
      yield* window.press(Step.LEFT)
      expect(window.model.pane).toHaveLength(2)
      yield* window.click(1)
      expect(window.model.pane[1]?.target.location.prefix).toBe("work/")
      // There is nothing to step onto in an empty folder.
      yield* window.press(Step.RIGHT)
      expect(window.model.active).toBe(0)
    })
  )

  it.effect("selects the first row of a column that was entered before it had any", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.press(Step.RIGHT)
      expect(window.chosen()).toEqual(["trip"])
      const [entered, work] = Reduce(window.model, M.Stepped({ step: Step.RIGHT, extend: false }))
      expect(entered).toMatchObject({ active: 1, awaited: 0 })
      expect(work.map(({ name }) => name)).toContain("find3r/OpenListing")
    })
  )

  it.effect("tries again only the column that failed", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const memory = yield* FinderMemory
      yield* window.act(Action.VIEW_COLUMN)
      yield* memory.breakProvider
      yield* window.click(0)
      const broken = window.model.pane[1]
      expect(broken).toMatchObject({ state: PaneState.FAILED, listing: null })
      yield* window.press(Step.RIGHT)
      expect(window.model.active).toBe(0)
      yield* window.send(M.AskedRetry({ serial: broken?.serial ?? 0 }))
      expect(window.model.pane[1]).toMatchObject({ state: PaneState.LIVE, problem: null, listing: { rowCount: 2 } })
      expect([window.model.active, window.chosen()]).toEqual([0, ["trip"]])
      const before = (yield* memory.call).filter((name) => name === "ListingRefresh").length
      yield* window.send(M.AskedRetry({ serial: broken?.serial ?? 0 }))
      yield* window.send(M.AskedRetry({ serial: 999 }))
      expect((yield* memory.call).filter((name) => name === "ListingRefresh")).toHaveLength(before + 1)
    })
  )

  it.effect("keeps a filtered column while a folder in it opens beside it", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.send(M.ChangedSearch({ text: "trip" }))
      const before = ActivePane(window.model)?.serial
      yield* window.click(0)
      expect(window.model.pane.map(({ target }) => target.location.prefix)).toEqual(["", "trip/"])
      expect(window.model.pane[0]).toMatchObject({ serial: before, listing: { rowCount: 1 } })
    })
  )

  it.effect("ends the filter of a column that is left", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.act(Action.VIEW_COLUMN)
      yield* window.click(0)
      yield* window.press(Step.RIGHT)
      yield* window.send(M.ChangedSearch({ text: "beach" }))
      expect(ActivePane(window.model)?.listing?.rowCount).toBe(1)
      yield* window.press(Step.LEFT)
      expect([window.model.search.text, window.model.pane[1]?.listing?.rowCount]).toEqual(["", 2])
    })
  )

  it.effect("arranges a folder that was opened before the user chose another order", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const listing = ActivePane(window.model)?.listing
      if (!listing) throw new Error("not open")
      const old = { ...window.model, arrangement: { ...window.model.arrangement, field: SortField.SIZE } }
      const [, work] = Reduce(old, M.OpenedListing({ serial: old.pane[0]?.serial ?? 0, listing }))
      expect(work.map(({ name }) => name)).toContain("find3r/ArrangeListing")
    })
  )
})

test("Settings", (it) => {
  it.effect("wait for the button's own answer, whatever else is answered meanwhile", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      const known = { enabled: true, automatic: true, state: null, latest: null, checked: null }
      const next = (message: Parameters<typeof Reduce>[1]) => (model: Parameters<typeof Reduce>[0]) =>
        Reduce(model, message)
      const [asked] = next(M.AskedUpdate({ due: false }))(window.model)
      const [recalled] = next(M.ChangedUpdate({ update: known, checked: false }))(asked)
      expect(recalled.setting).toMatchObject({ checking: true, update: known })
      expect(next(M.AskedUpdate({ due: true }))(recalled)[1]).toEqual([])
      const [missed] = next(M.MissedUpdate({ text: "No.", checked: false }))(recalled)
      expect(missed.setting.checking).toBe(true)
      const [done] = next(M.ChangedUpdate({ update: known, checked: true }))(missed)
      expect(done.setting).toMatchObject({ checking: false, updateProblem: null })

      const [clearing] = next(M.AskedClear())(done)
      const [counted] = next(M.ChangedCache({ cache: { size: 5 }, cleared: false }))(clearing)
      const [uncounted] = next(M.MissedCache({ text: "No.", cleared: false }))(counted)
      expect(uncounted.setting.clearing).toBe(true)
      expect(next(M.MissedCache({ text: "No.", cleared: true }))(uncounted)[0].setting.clearing).toBe(false)
      const [cleared] = next(M.ChangedCache({ cache: { size: 0 }, cleared: true }))(uncounted)
      expect(cleared.setting).toMatchObject({ clearing: false, cleared: true })
    })
  )
})

test("the connection", (it) => {
  it.effect("tries again when it is asked to, and tells which drag copies", () =>
    Effect.gen(function* () {
      const window = yield* makeOpen
      yield* window.send(M.AskedReconnect())
      expect(window.order.at(-1)).toBe("find3r/Reconnect")
      yield* window.send(M.HeldCopy({ copy: true }))
      expect(window.model.copying).toBe(true)
    })
  )
})
