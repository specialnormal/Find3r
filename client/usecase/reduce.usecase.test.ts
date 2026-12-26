import { expect, it } from "@effect/vitest"
import { Effect, Layer, Schema, Stream } from "effect"
import { KeyValueStore } from "effect/persistence"
import type { Component } from "effect/ui"
import { Toaster } from "effect/ui/kit"

import { ContentMemoryLayer } from "@/client/adapter/content.memory.adapter"
import {
  FinderMemory,
  FinderMemoryLayer,
  FolderRow,
  ObjectRow,
  SampleLocation
} from "@/client/adapter/finder.memory.adapter"
import { CheckConfig } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"
import { JobRepositoryLayer } from "@/client/repository/job.repository"
import { ListingRepositoryLayer, LoadWindow } from "@/client/repository/listing.repository"
import { LookRepositoryLayer } from "@/client/repository/look.repository"
import { CreateFolder } from "@/client/repository/object.repository"
import { PlaceRepositoryLayer } from "@/client/repository/place.repository"
import { RemoveRemote } from "@/client/repository/remote.repository"
import { ConnectionRepository, SessionRepositoryLayer } from "@/client/repository/session.repository"
import { SettingRepositoryLayer } from "@/client/repository/setting.repository"
import { DescribeUpload, UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { ListingPhase, SortField } from "@/shared/config/listing.config"
import { RemoteState } from "@/shared/config/remote.config"
import { FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ManifestId, Revision, type Arrangement, type Listing } from "@/shared/dto/listing.dto"
import type { Row, Selection } from "@/shared/dto/object.dto"

import { CanDo } from "./action.usecase"
import { ConfirmationOf } from "./job.usecase"
import { Notify, RecallDesk, Reconnect, SaveLook, SaveObject, SavePlace } from "./order.usecase"
import { RowAt, RowCount, WaitState } from "./pane.usecase"
import { Reduce, type FinderService } from "./reduce.usecase"
import { ChoiceCount, IsChosen, ToSelection } from "./selection.usecase"
import { ActivePane, CheckState, FinderMessage, StartModel, type FinderModel } from "./state.usecase"
import { LostOf, LostText } from "./status.usecase"
import { SendUpload } from "./upload.usecase"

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

/** Two pages of rows, so that the second one is not loaded and a wide selection has to be frozen. */
const count = 210
/** What the server has read from the provider. The window hears of the rows after `count` later, one step at a time. */
const total = 310
const step = 50
const numbered = (index: number) => String(index).padStart(3, "0")
/** The folder as it is, and as somebody else left it: as many rows, but every third is another one. */
const [here, changed] = ["", "x"].map((mark) =>
  Array.from({ length: total }, (_, index) =>
    index === 0
      ? FolderRow("trip/")
      : ObjectRow(`${index % 3 === 0 ? mark : ""}${numbered(index)}.txt`, (index * 37) % total)
  )
)

const Release = Schema.Struct({ manifestId: ManifestId })

const isAnswer = (back: FinderMessage | Component.Noop): back is FinderMessage =>
  typeof back === "object" && "_tag" in back

/** The work that was started. Ending a request that nobody waits for is tested with a real one, in the page. */
const startOf = (work: ReturnType<typeof Reduce>[1]) =>
  work.flatMap(({ _tag, name }) => (_tag === "Interrupt" ? [] : [name]))

/**
 * The window with a slow connection. The server carries out every order at once, but its answers wait until the test
 * lets them through, in whatever order it likes.
 */
const makeRace = Effect.gen(function* () {
  const context = yield* Effect.context<FinderService>()
  const memory = yield* FinderMemory
  yield* memory.fill(here ?? [])
  let model: FinderModel = StartModel
  const waiting: FinderMessage[] = []
  let heard = count
  const order: string[] = []
  /** What the server put into each manifest. */
  const frozen = new Map<string, ReadonlyArray<string>>()
  const freed = new Set<string>()
  /** Every key the server listed in each revision. */
  const listed = new Map<string, ReadonlySet<string>>()
  const nameOfList = ({ listingId, revision }: Pick<Listing, "listingId" | "revision">) => `${listingId}/${revision}`

  const readAll = ({ listingId, revision }: Pick<Listing, "listingId" | "revision">) =>
    Effect.orDie(LoadWindow.make({ listingId, revision, offset: 0, limit: 500 }).effect)
  const remember = Effect.fnUntraced(function* (message: FinderMessage) {
    if (message._tag === "OpenedListing" || message._tag === "ChangedListing") {
      const { row } = yield* readAll(message.listing)
      listed.set(nameOfList(message.listing), new Set(row.map(({ key }) => key)))
    }
    if (message._tag !== "FrozeSelection") return
    const listing = ActivePane(model)?.listing
    if (!listing) throw new Error("not open")
    const { row } = yield* readAll(listing)
    frozen.set(
      message.manifest.manifestId,
      row.slice(message.manifest.start, message.manifest.end).map(({ key }) => key)
    )
  })
  /** News of a listing is as old as the connection is slow: it tells of fewer rows than the server has by now. */
  const told = (message: FinderMessage) =>
    message._tag === "OpenedListing" || message._tag === "ChangedListing"
      ? { ...message, listing: { ...message.listing, rowCount: Math.min(message.listing.rowCount, heard) } }
      : message
  const send = (news: FinderMessage): Effect.Effect<void> =>
    Effect.gen(function* () {
      const message = told(news)
      const [next, work] = Reduce(model, message)
      model = next
      order.push(...startOf(work))
      for (const one of work) {
        if (one._tag === "Effect" && one.name === "find3r/ReleaseSelection") {
          freed.add((yield* Effect.orDie(Schema.decodeUnknownEffect(Release)(one.args))).manifestId)
        }
        if (one._tag === "Interrupt" || timer.has(one.name)) continue
        const back = one._tag === "Stream" ? Stream.runCollect(one.stream) : Effect.map(one.effect, (only) => [only])
        for (const answer of (yield* Effect.provide(back, context)).filter(isAnswer)) {
          yield* Effect.provide(remember(answer), context)
          waiting.push(answer)
        }
      }
    })
  /** Lets one answer through, counted from the oldest. */
  const deliver = (at = 0) =>
    Effect.suspend(() => {
      const [message] = waiting.splice(at % Math.max(waiting.length, 1), 1)
      return message ? send(message) : Effect.void
    })
  const settle = Effect.gen(function* () {
    while (waiting.length > 0) yield* deliver()
  })
  const touched = (selection: Selection | undefined): ReadonlySet<string> => {
    if (!selection) return new Set()
    if (selection._tag === "Pick") return new Set(selection.key)
    const except = new Set<string>(selection.except)
    return new Set((frozen.get(selection.manifestId) ?? []).filter((key) => !except.has(key)))
  }
  /** The rows on screen and whether each is highlighted. */
  const shown = () => {
    const pane = ActivePane(model)
    if (!pane) return []
    return Array.from({ length: RowCount(pane) }, (_, index) => index).flatMap((index) => {
      const row = RowAt(pane, index)
      return row ? [{ row, chosen: IsChosen(model.choice, row, index) }] : []
    })
  }
  const at = (index: number) => {
    const pane = ActivePane(model)
    const row = pane && RowAt(pane, index)
    return row && { pane: model.active, row, index }
  }
  const click = (index: number, held: { extend?: true; toggle?: true } = {}) => {
    const place = at(index)
    return place
      ? send(M.ClickedRow({ ...place, extend: held.extend ?? false, toggle: held.toggle ?? false }))
      : Effect.void
  }
  yield* send(M.ChosePlace({ location: SampleLocation }))
  yield* settle
  return {
    act: (action: Action) => send(M.Acted({ action })),
    at,
    click,
    deliver,
    fill: memory.fill,
    freed,
    frozen,
    /** The keys that the listing on screen has. */
    here: (): ReadonlySet<string> => {
      const listing = ActivePane(model)?.listing
      return (listing && listed.get(nameOfList(listing))) ?? new Set()
    },
    order,
    /** Another page: more rows at the end, and the same revision, because no offset has changed. */
    page: Effect.suspend(() => {
      heard = Math.min(heard + step, total)
      const listing = ActivePane(model)?.listing
      if (!listing) return Effect.void
      // A filtered folder has fewer rows than the server has read, and it never tells of one that is not there.
      const rowCount = Math.min(heard, listed.get(nameOfList(listing))?.size ?? 0)
      return send(M.ChangedListing({ listing: { ...listing, rowCount } }))
    }),
    send,
    settle,
    shown,
    touched,
    waiting,
    get model() {
      return model
    },
    /** Lets through only answers of one kind. */
    only: (tag: FinderMessage["_tag"]) =>
      Effect.suspend(() => {
        const index = waiting.findIndex(({ _tag }) => _tag === tag)
        return index < 0 ? Effect.die(`no ${tag} is waiting`) : deliver(index)
      })
  }
})
type Race = Effect.Success<typeof makeRace>

const nameOf = (row: ReadonlyArray<Row>) => row.map(({ name }) => name)

/** What the server was just asked to delete, or undefined when nothing was asked. */
const deleted = Effect.fnUntraced(function* (race: Race) {
  const from = race.waiting.length
  yield* race.act(Action.DELETE)
  const [asked] = race.waiting.slice(from)
  return asked?._tag === "PreparedJob" && asked.request._tag === "Delete"
    ? race.touched(asked.request.source.selection)
    : undefined
})

/** The promise of this file: what is highlighted is what an action touches, no more and no less. */
const expectTruth = (race: Race) => {
  const { choice } = race.model
  const touched = race.touched(ToSelection(choice))
  expect(ChoiceCount(choice)).toBe(touched.size)
  if (choice.frozen) {
    const { except, manifest } = choice.frozen
    expect(manifest.end - manifest.start - except.length).toBe(touched.size)
  }
  const wrong = race.shown().filter(({ chosen, row }) => chosen !== touched.has(row.key))
  expect(nameOf(wrong.map(({ row }) => row))).toEqual([])
}

const test = it.layer(layer, { buildPerTest: true })

test("answers that arrive late", (it) => {
  it.effect("drops a frozen selection that arrives after the rows were sorted, and frees it", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.send(M.ChangedSort({ field: SortField.SIZE }))
      yield* race.only("ChangedListing")
      yield* race.only("FrozeSelection")
      expect(ChoiceCount(race.model.choice)).toBe(0)
      expect(race.freed.size).toBe(1)
      expect(race.order).toContain("find3r/Notify")
      expectTruth(race)
    })
  )

  it.effect("shows and chooses nothing of a remote's earlier settings once it is saved", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      const old = ActivePane(race.model)
      if (!old?.listing) throw new Error("not open")
      yield* race.send(
        M.SavedRemote({ remote: { state: RemoteState.BROKEN, id: old.target.location.remoteId, detail: "" } })
      )
      expect(ActivePane(race.model)).toMatchObject({ listing: null, page: [], target: old.target })
      expect(ChoiceCount(race.model.choice)).toBe(0)
      yield* race.settle
      const now = ActivePane(race.model)?.listing
      expect(now?.rowCount).toBe(count)
      expect(now?.listingId).not.toBe(old.listing.listingId)
    })
  )

  it.effect("selects the rows that were listed, not the ones the server read in the meantime", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.page
      yield* race.only("FrozeSelection")
      expect(ChoiceCount(race.model.choice)).toBe(count)
      expectTruth(race)
      yield* race.page
      yield* race.settle
      expectTruth(race)
    })
  )

  it.effect("highlights the rows the server froze, even when they are fewer than it was asked for", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      const freezeOnly = Effect.fnUntraced(function* (end: number) {
        yield* race.act(Action.SELECT_ALL)
        const at = race.waiting.findIndex(({ _tag }) => _tag === "FrozeSelection")
        const [answer] = race.waiting.splice(at, 1)
        if (answer?._tag !== "FrozeSelection") throw new Error("nothing was frozen")
        const { manifest } = answer
        race.frozen.set(manifest.manifestId, (race.frozen.get(manifest.manifestId) ?? []).slice(0, end))
        yield* race.send({ ...answer, manifest: { ...manifest, end, count: end } })
      })
      yield* freezeOnly(150)
      expect(ChoiceCount(race.model.choice)).toBe(150)
      expect(race.shown().filter(({ chosen }) => chosen)).toHaveLength(150)
      expectTruth(race)
      yield* race.act(Action.CLEAR)
      yield* freezeOnly(0)
      expect(race.model.choice.frozen).toBeNull()
      expect(race.freed.size).toBe(2)
    })
  )

  it.effect("clears a frozen selection when a refresh brings as many rows, but other ones", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      expect(ChoiceCount(race.model.choice)).toBe(count)
      yield* race.fill(changed ?? [])
      yield* race.act(Action.REFRESH)
      yield* race.settle
      expect(ChoiceCount(race.model.choice)).toBe(0)
      expect(race.freed.size).toBe(1)
    })
  )

  it.effect("does not let a frozen selection replace a newer click", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.click(5)
      yield* race.settle
      expect(nameOf(race.model.choice.row)).toEqual(["005.txt"])
      expect(race.freed.size).toBe(1)
    })
  )

  it.effect("keeps only the last of two selections being frozen", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(10)
      yield* race.send(M.Stepped({ step: Step.LAST, extend: true }))
      yield* race.act(Action.SELECT_ALL)
      yield* race.deliver(race.waiting.length - 1)
      yield* race.settle
      expect(ChoiceCount(race.model.choice)).toBe(count)
      expect(race.freed.size).toBe(1)
      expectTruth(race)
    })
  )

  it.effect("jumps to the typed name even when the rows move while the server looks for it", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.send(M.Typed({ text: "007" }))
      yield* race.send(M.ChangedSort({ field: SortField.SIZE }))
      yield* race.only("ChangedListing")
      yield* race.settle
      expect(nameOf(race.model.choice.row)).toEqual(["007.txt"])
      expectTruth(race)
    })
  )

  it.effect("does not pick by the place of a row that is no longer there", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.send(M.ChangedSort({ field: SortField.SIZE }))
      yield* race.only("ChangedListing")
      // The old rows are still on screen, but offsets already mean the new ones.
      yield* race.send(M.Typed({ text: "007" }))
      yield* race.deliver(race.waiting.length - 1)
      yield* race.settle
      expect(nameOf(race.model.choice.row)).toEqual(["007.txt"])
    })
  )

  it.effect("takes a click on a row that has just moved as a click on that row", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      const old = race.at(7)
      yield* race.act(Action.SELECT_ALL)
      yield* race.send(M.ChangedSort({ field: SortField.SIZE }))
      yield* race.settle
      if (!old) throw new Error("no row")
      yield* race.send(M.ClickedRow({ ...old, extend: true, toggle: false }))
      expect(nameOf(race.model.choice.row)).toEqual(["007.txt"])
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      yield* race.send(M.ClickedRow({ ...old, extend: false, toggle: true }))
      expect(ChoiceCount(race.model.choice)).toBe(count)
      yield* race.send(M.PointedRow({ ...old, pick: true }))
      expect(nameOf(race.model.choice.row)).toEqual(["007.txt"])
    })
  )

  it.effect("frees a selection whose deletion was given up after the rows had moved", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      yield* race.act(Action.DELETE)
      yield* race.only("PreparedJob")
      yield* race.act(Action.REFRESH)
      yield* race.only("ChangedListing")
      expect([ChoiceCount(race.model.choice), race.freed.size]).toEqual([0, 0])
      yield* race.send(M.ClosedSheet())
      expect(race.freed.size).toBe(1)
    })
  )

  it.effect("lets go of a row that was clicked while the filter was on its way, and touches only what is left", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.send(M.ChangedSearch({ text: "005" }))
      yield* race.click(3)
      yield* race.only("ChangedListing")
      // The new rows are not here yet, and the old one is highlighted no more than it is listed.
      expect(yield* deleted(race)).toBeUndefined()
      yield* race.settle
      expect(nameOf(race.shown().map(({ row }) => row))).toEqual(["005.txt"])
      expect(ChoiceCount(race.model.choice)).toBe(0)
      expect(yield* deleted(race)).toBeUndefined()
    })
  )

  it.effect("does not move a dragged selection that ended with its rows, or that is not checked yet", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      const place = race.at(4)
      if (!place) throw new Error("not there")
      const target = { ...SampleLocation, prefix: FolderPrefix.make("trip/") }
      const drag = Effect.andThen(race.send(M.PointedRow({ ...place, pick: false })), race.send(M.DraggedRow(place)))
      const drop = Effect.gen(function* () {
        const from = race.order.length
        yield* race.send(M.DroppedRow({ target, id: race.model.carry?.id ?? "" }))
        return race.order.slice(from)
      })
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      yield* drag
      expect(yield* drop).toEqual(["PrepareJob"])
      yield* race.act(Action.REFRESH)
      yield* race.only("ChangedListing")
      expect(ChoiceCount(race.model.choice)).toBe(0)
      const [, said] = Reduce(race.model, M.DroppedRow({ target, id: race.model.carry?.id ?? "" }))
      expect(said).toMatchObject([
        { args: { title: "The selection changed during the drag.", detail: "Nothing was moved or copied." } }
      ])
      expect(yield* drop).toEqual(["find3r/Notify"])

      // One row that is named survives the refresh, but only the server knows that yet.
      yield* race.settle
      yield* race.send(M.EndedDrag())
      yield* race.click(4)
      yield* drag
      yield* race.act(Action.REFRESH)
      yield* race.only("ChangedListing")
      expect(yield* drop).toEqual(["find3r/Notify"])
      yield* race.settle
      expect(yield* drop).toEqual(["PrepareJob"])
    })
  )

  it.effect("names in the dialog what the plan holds, whatever is highlighted by now", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      yield* race.click(1, { toggle: true })
      yield* race.act(Action.DELETE)
      yield* race.settle
      yield* race.act(Action.REFRESH)
      yield* race.settle
      yield* race.click(5)
      const { choice, sheet } = race.model
      if (sheet?._tag !== "Confirm") throw new Error("not asked")
      expect(nameOf(choice.row)).toEqual(["005.txt"])
      expect(ConfirmationOf(sheet.plan, null)).toMatchObject({
        title: `Delete ${count - 1} items?`,
        name: ["“trip”", "“002.txt”", "“003.txt”", `and ${count - 4} more`]
      })
    })
  )

  /** A row that is selected while a refresh brings the rows one part after another. */
  const makeRefresh = Effect.gen(function* () {
    const race = yield* makeRace
    yield* race.click(7)
    const { listing } = ActivePane(race.model) ?? {}
    if (!listing) throw new Error("not open")
    const revision = Revision.make(listing.revision + 1)
    let model = race.model
    let order: ReadonlyArray<string> = []
    const send = (message: FinderMessage) => {
      const [next, work] = Reduce(model, message)
      model = next
      order = startOf(work)
    }
    return {
      send,
      /** The rows of the new revision that were read so far. */
      grow: (loadedCount: number, phase: ListingPhase = ListingPhase.LOADING) =>
        send(
          M.ChangedListing({
            listing: {
              ...listing,
              revision,
              rowCount: loadedCount,
              loadedCount,
              phase,
              complete: phase === ListingPhase.COMPLETE
            }
          })
        ),
      answer: (gone: ReadonlyArray<string>, finished: boolean, check = model.check?.id ?? -1) =>
        send(M.CheckedRow({ check, gone: gone.map((key) => ObjectKey.make(key)), finished })),
      row: (index: number) => {
        const row = race.at(index)
        if (!row) throw new Error("not there")
        return row
      },
      asked: () => order.includes("find3r/CheckListing"),
      order: () => order,
      /** The question on its way, for a clock that ends it. */
      now: () => ({ check: model.check?.id ?? -1, turn: model.check?.turn ?? -1 }),
      chosen: () => nameOf(model.choice.row),
      get model() {
        return model
      }
    }
  })

  it.effect(
    "lets the rows of a copy be opened and looked at, and nothing be done to them until they are read again",
    () =>
      Effect.gen(function* () {
        const race = yield* makeRace
        yield* race.act(Action.SELECT_ALL)
        yield* race.settle
        yield* race.click(7)
        const { listing } = ActivePane(race.model) ?? {}
        const at = race.at(8)
        if (!listing || !at) throw new Error("not open")
        let model = race.model
        let order: ReadonlyArray<string> = []
        const send = (message: FinderMessage) => {
          const [next, work] = Reduce(model, message)
          model = next
          order = startOf(work)
        }
        const show = (own: Partial<Listing>) =>
          send(M.ChangedListing({ listing: { ...listing, phase: ListingPhase.LOADING, complete: false, ...own } }))
        /** The folder was opened again, and shows what it had the last time. */
        const recall = () => {
          const seen = { epoch: 0, label: "24 Dec 2026, 14:02" }
          const copy = { ...listing, phase: ListingPhase.LOADING, complete: false, seen }
          model = { ...model, pane: model.pane.map((pane) => ({ ...pane, listing: copy })) }
        }
        const can = () =>
          [Action.OPEN, Action.LOOK, Action.RENAME, Action.DELETE, Action.COPY].filter((one) => CanDo(model, one))

        recall()
        send(M.PointedRow({ ...at, pick: true }))
        expect([nameOf(model.choice.row), can()]).toEqual([["008.txt"], [Action.OPEN, Action.LOOK]])
        send(M.CheckedRow({ check: model.check?.id ?? -1, gone: [at.row.key], finished: false }))
        expect(can()).toEqual([Action.OPEN, Action.LOOK])
        // The provider has the same rows, so the revision is the same as well.
        show({ phase: ListingPhase.COMPLETE, complete: true })
        expect(order).toContain("find3r/CheckListing")
        send(M.CheckedRow({ check: model.check?.id ?? -1, gone: [], finished: true }))
        expect(can()).toEqual([Action.OPEN, Action.LOOK, Action.RENAME, Action.DELETE, Action.COPY])

        // The server answers Select All once it has read the rows again. Only from then on may it be late.
        recall()
        send(M.Acted({ action: Action.SELECT_ALL }))
        expect([order.includes("find3r/FreezeSelection"), order.includes("LimitPick")]).toEqual([true, false])
        show({ phase: ListingPhase.COMPLETE, complete: true })
        expect(order).toContain("LimitPick")
      })
  )

  it.effect("keeps a selected row until the folder is read to its end, and asks again as it grows", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.grow(5)
      expect(window.asked()).toBe(true)
      // One question at a time.
      window.grow(6)
      expect(window.asked()).toBe(false)
      window.answer(["007.txt"], false)
      expect([window.chosen(), CanDo(window.model, Action.DELETE), window.asked()]).toEqual([["007.txt"], false, true])
      window.answer(["007.txt"], false)
      expect(window.asked()).toBe(false)
      window.grow(200)
      expect(window.asked()).toBe(true)
      window.answer([], false)
      expect([window.chosen(), CanDo(window.model, Action.DELETE)]).toEqual([["007.txt"], true])
      window.grow(210, ListingPhase.COMPLETE)
      expect([window.asked(), CanDo(window.model, Action.DELETE)]).toEqual([false, true])
    })
  )

  it.effect("drops a selected row that is not there at the end", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.grow(5)
      window.answer(["007.txt"], false)
      window.grow(5, ListingPhase.COMPLETE)
      expect(window.asked()).toBe(true)
      window.answer(["007.txt"], true)
      expect([window.chosen(), window.model.check]).toEqual([[], null])
    })
  )

  it.effect("asks again by itself when nobody answers, then says so, and starts again when asked to", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.grow(210, ListingPhase.COMPLETE)
      expect(window.order()).toContain("LimitCheck")
      for (let turn = 1; turn < CheckConfig.TRY; turn++) {
        window.send(M.MissedCheck(window.now()))
        expect([window.model.check?.state, window.order()]).toEqual([CheckState.RESTING, ["RestCheck"]])
        window.send(M.RestedCheck(window.now()))
        expect([window.model.check?.state, window.asked()]).toEqual([CheckState.ASKING, true])
      }
      const last = window.now()
      window.send(M.MissedCheck(last))
      expect(window.model.check?.state).toBe(CheckState.LOST)
      expect([window.chosen(), CanDo(window.model, Action.DELETE)]).toEqual([["007.txt"], false])
      // A clock of an older question ends no newer one.
      window.send(M.AskedCheck())
      expect(window.asked()).toBe(true)
      window.send(M.MissedCheck(last))
      window.send(M.RestedCheck(last))
      expect(window.model.check).toMatchObject({ state: CheckState.ASKING, miss: 0 })
      window.answer([], true)
      expect([window.model.check, CanDo(window.model, Action.DELETE)]).toEqual([null, true])
    })
  )

  it.effect("asks again at the next news of the rows, and takes an answer that comes late", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.grow(5)
      for (let turn = 1; turn < CheckConfig.TRY; turn++) {
        window.send(M.MissedCheck(window.now()))
        window.send(M.RestedCheck(window.now()))
      }
      window.send(M.MissedCheck(window.now()))
      expect([window.model.check?.state, window.asked()]).toEqual([CheckState.LOST, false])
      window.grow(9)
      expect([window.model.check?.state, window.asked()]).toEqual([CheckState.ASKING, true])
      window.send(M.MissedCheck(window.now()))
      expect(window.model.check?.state).toBe(CheckState.LOST)
      window.answer([], false)
      expect(CanDo(window.model, Action.DELETE)).toBe(true)
    })
  )

  it.effect("does not wait for more of a folder that could not be read", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.grow(5, ListingPhase.FAILED)
      window.answer(["007.txt"], false)
      expect([window.model.check?.state, window.chosen()]).toEqual([CheckState.RESTING, ["007.txt"]])
    })
  )

  it.effect("gives up a choice that the server never answers, and keeps what was selected", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(7)
      yield* race.act(Action.SELECT_ALL)
      const quest = race.model.quest?.id ?? null
      expect(race.order.at(-1)).toBe("LimitPick")
      yield* race.send(M.LostPick({ quest: -1, awaited: null }))
      expect(CanDo(race.model, Action.DELETE)).toBe(false)
      yield* race.send(M.LostPick({ quest, awaited: null }))
      expect([CanDo(race.model, Action.DELETE), race.order.at(-1)]).toEqual([true, "find3r/Notify"])
      // It answers after all, for nobody.
      yield* race.settle
      expect([nameOf(race.model.choice.row), race.freed.size]).toEqual([["007.txt"], 1])
      yield* race.send(M.LostPick({ quest: null, awaited: null }))
      expect(race.order.at(-1)).not.toBe("LimitPick")
    })
  )

  it.effect("does not let an answer about an older selection touch a newer one", () =>
    Effect.gen(function* () {
      const window = yield* makeRefresh
      window.send(M.ClickedRow({ ...window.row(9), extend: false, toggle: true }))
      window.grow(5)
      const old = window.model.check?.id
      // Both rows were asked about. Then only one of them is chosen, in the same revision.
      window.send(M.ClickedRow({ ...window.row(9), extend: false, toggle: false }))
      expect(window.chosen()).toEqual(["009.txt"])
      window.answer(["007.txt", "009.txt"], true, old)
      expect(window.chosen()).toEqual(["009.txt"])
      window.answer([], true, old)
      expect(CanDo(window.model, Action.DELETE)).toBe(false)
      window.answer([], true)
      expect(CanDo(window.model, Action.DELETE)).toBe(true)
    })
  )

  it.effect("shows the order the toolbar names when it was changed and changed back at once", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(7)
      yield* race.send(M.PickedSort({ field: SortField.KIND }))
      // The rows are about to move, so nothing acts on them yet.
      expect(CanDo(race.model, Action.DELETE)).toBe(false)
      yield* race.send(M.PickedSort({ field: SortField.NAME }))
      yield* race.settle
      expect(race.model.arrangement.field).toBe(SortField.NAME)
      expect(ActivePane(race.model)?.listing?.arrangement).toEqual(race.model.arrangement)
      expect(CanDo(race.model, Action.DELETE)).toBe(true)
    })
  )

  it.effect("goes back to the order of the rows when another one was refused", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      const { listing } = ActivePane(race.model) ?? {}
      if (!listing) throw new Error("not open")
      yield* race.click(7)
      const [asked] = Reduce(race.model, M.PickedSort({ field: SortField.SIZE }))
      const turn = ActivePane(asked)?.wait?.turn ?? -1
      const [next] = Reduce(asked, M.MissedArrangement({ turn, text: "No.", detail: null }))
      expect(next.arrangement).toEqual(listing.arrangement)
      expect(CanDo(next, Action.DELETE)).toBe(true)
      const [, again] = Reduce(next, M.PickedSort({ field: SortField.SIZE }))
      expect(again.map(({ name }) => name)).toContain("find3r/ArrangeListing")
      // The refusal of an older wish changes nothing.
      expect(Reduce(asked, M.MissedArrangement({ turn: turn - 1, text: "No.", detail: null }))[0]).toBe(asked)
    })
  )

  /** A window that was just asked for another order, with a server that does not answer. */
  const makeOrder = Effect.gen(function* () {
    const race = yield* makeRace
    yield* race.click(7)
    const { listing } = ActivePane(race.model) ?? {}
    if (!listing) throw new Error("not open")
    let model = race.model
    let order: ReadonlyArray<string> = []
    const send = (message: FinderMessage) => {
      const [next, work] = Reduce(model, message)
      model = next
      order = startOf(work)
    }
    const turn = () => ({ turn: ActivePane(model)?.wait?.turn ?? -1 })
    send(M.PickedSort({ field: SortField.SIZE }))
    return {
      send,
      turn,
      order: () => order,
      asked: () => order.includes("find3r/ArrangeListing"),
      state: () => ActivePane(model)?.wait?.state ?? null,
      /** News of the listing, in the order it had or in the one that was asked for. */
      tell: (by: number, arrangement: Arrangement = listing.arrangement) =>
        send(
          M.ChangedListing({ listing: { ...listing, revision: Revision.make(listing.revision + by), arrangement } })
        ),
      giveUp: () => {
        for (let miss = 1; miss < CheckConfig.TRY; miss++) {
          send(M.SlowArrangement(turn()))
          send(M.RestedArrangement(turn()))
        }
        send(M.SlowArrangement(turn()))
      },
      get model() {
        return model
      }
    }
  })

  it.effect("asks again for an order that nobody confirms, then says so, and starts again when asked to", () =>
    Effect.gen(function* () {
      const window = yield* makeOrder
      expect(window.order()).toContain("LimitArrange")
      for (let miss = 1; miss < CheckConfig.TRY; miss++) {
        window.send(M.SlowArrangement(window.turn()))
        expect([window.state(), window.order()]).toEqual([WaitState.RESTING, ["RestArrange"]])
        window.send(M.RestedArrangement(window.turn()))
        expect([window.state(), window.asked()]).toEqual([WaitState.ASKING, true])
        expect(LostOf(window.model)).toBeNull()
      }
      const last = window.turn()
      window.send(M.SlowArrangement(last))
      expect([window.state(), LostOf(window.model)]).toEqual([WaitState.LOST, LostText.ORDER])
      expect([nameOf(window.model.choice.row), CanDo(window.model, Action.DELETE)]).toEqual([["007.txt"], false])
      window.send(M.AskedCheck())
      expect([window.state(), window.asked(), LostOf(window.model)]).toEqual([WaitState.ASKING, true, null])
      // A clock of an older question ends no newer one, and neither does its failure.
      window.send(M.SlowArrangement(last))
      window.send(M.RestedArrangement(last))
      window.send(M.MissedArrangement({ ...last, text: "No.", detail: null }))
      expect(ActivePane(window.model)?.wait).toMatchObject({ state: WaitState.ASKING, miss: 0 })
      window.tell(1, window.model.arrangement)
      window.send(M.CheckedRow({ check: window.model.check?.id ?? -1, gone: [], finished: true }))
      expect(CanDo(window.model, Action.DELETE)).toBe(true)
      // Its clock finds nothing left to wait for.
      window.send(M.SlowArrangement(window.turn()))
      expect([window.state(), window.order(), CanDo(window.model, Action.DELETE)]).toEqual([null, [], true])
    })
  )

  it.effect("asks for the order again at the next news of the rows, and takes an answer that comes late", () =>
    Effect.gen(function* () {
      const window = yield* makeOrder
      window.giveUp()
      expect(window.state()).toBe(WaitState.LOST)
      window.tell(1)
      expect([window.state(), window.asked()]).toEqual([WaitState.ASKING, true])
      window.send(M.SlowArrangement(window.turn()))
      expect([window.state(), LostOf(window.model)]).toEqual([WaitState.LOST, LostText.ORDER])
      window.tell(2, window.model.arrangement)
      expect([window.state(), window.asked(), LostOf(window.model)]).toEqual([null, false, null])
    })
  )

  it.effect("goes after an older order that arrives when nobody waits any more", () =>
    Effect.gen(function* () {
      const window = yield* makeOrder
      const wished = window.model.arrangement
      window.send(M.PickedSort({ field: SortField.NAME }))
      window.send(M.SlowArrangement(window.turn()))
      expect(window.state()).toBeNull()
      window.tell(1, wished)
      expect([window.state(), window.asked()]).toEqual([WaitState.ASKING, true])
    })
  )

  it.effect("says that a filter was not applied", () =>
    Effect.gen(function* () {
      const window = yield* makeOrder
      window.tell(1, window.model.arrangement)
      window.send(M.ChangedSearch({ text: "00" }))
      window.giveUp()
      expect(LostOf(window.model)).toEqual(LostText.FILTER)
    })
  )

  it.effect("keeps what is still listed of several rows, wherever it is now", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(3)
      yield* race.click(5, { toggle: true })
      yield* race.click(4, { toggle: true })
      yield* race.fill(changed ?? [])
      yield* race.act(Action.REFRESH)
      yield* race.settle
      expect(nameOf(race.model.choice.row)).toEqual(["005.txt", "004.txt"])
      expect(race.order.filter((name) => name === "find3r/CheckListing")).toHaveLength(1)
      expect(Array.from((yield* deleted(race)) ?? [])).toEqual(["005.txt", "004.txt"])
    })
  )

  it.effect("deletes nothing while Select All is being answered, and then exactly that", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(7)
      yield* race.act(Action.SELECT_ALL)
      for (const action of [Action.DELETE, Action.COPY, Action.RENAME, Action.OPEN, Action.DOWNLOAD]) {
        expect(CanDo(race.model, action)).toBe(false)
      }
      expect(yield* deleted(race)).toBeUndefined()
      yield* race.only("FrozeSelection")
      expect((yield* deleted(race))?.size).toBe(count)
    })
  )

  it.effect("lets actions go on after a selection could not be frozen", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(7)
      const old = race.model
      yield* race.act(Action.REFRESH)
      // Asked about rows that the server has already replaced.
      const [asking, work] = Reduce(old, M.Acted({ action: Action.SELECT_ALL }))
      expect([CanDo(asking, Action.DELETE), work.map(({ name }) => name)]).toEqual([
        false,
        ["find3r/FreezeSelection", "LimitPick"]
      ])
      yield* race.act(Action.SELECT_ALL)
      yield* race.settle
      expect(race.model.quest).toBeNull()
      expect(CanDo(race.model, Action.DELETE)).toBe(true)
      expect(yield* deleted(race)).toEqual(new Set(["007.txt"]))
    })
  )

  it.effect("selects a new folder as soon as it is listed, and nothing before", () =>
    Effect.gen(function* () {
      const race = yield* makeRace
      yield* race.click(7)
      yield* race.act(Action.NEW_FOLDER)
      yield* race.send(M.SubmittedFolder({ name: "zoo" }))
      yield* race.settle
      expect(ChoiceCount(race.model.choice)).toBe(0)
      yield* race.act(Action.REFRESH)
      yield* race.settle
      expect(nameOf(race.model.choice.row)).toEqual(["zoo"])
    })
  )

  const Move = {
    SORT: "sort",
    REFRESH: "refresh",
    CHANGE: "change",
    FILTER: "filter",
    SELECT_ALL: "select-all",
    EXTEND: "extend",
    CLICK: "click",
    TOGGLE: "toggle",
    LAST: "last",
    TYPE: "type",
    DELETE: "delete",
    CLOSE: "close",
    PAGE: "page",
    ANSWER: "answer"
  } as const
  const Play = Schema.Struct({
    move: Schema.Enum(Move),
    /** Which row, or which waiting answer. */
    at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: count - 1 })),
    /** How many answers get through before the next move. */
    answer: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
  })
  const play = (race: Race, { at, move }: typeof Play.Type) => {
    switch (move) {
      case Move.SORT:
        return race.send(M.ChangedSort({ field: at % 2 === 0 ? SortField.SIZE : SortField.NAME }))
      case Move.REFRESH:
        return race.act(Action.REFRESH)
      case Move.CHANGE:
        return Effect.andThen(race.fill((at % 2 === 0 ? here : changed) ?? []), race.act(Action.REFRESH))
      case Move.FILTER:
        return race.send(M.ChangedSearch({ text: at % 3 === 0 ? "" : numbered(at).slice(1) }))
      case Move.SELECT_ALL:
        return race.act(Action.SELECT_ALL)
      case Move.EXTEND:
        return race.click(at, { extend: true })
      case Move.CLICK:
        return race.click(at)
      case Move.TOGGLE:
        return race.click(at, { toggle: true })
      case Move.LAST:
        return race.send(M.Stepped({ step: Step.LAST, extend: at % 2 === 0 }))
      case Move.TYPE:
        return Effect.andThen(race.send(M.ForgotTyping()), race.send(M.Typed({ text: numbered(at) })))
      case Move.DELETE:
        return Effect.gen(function* () {
          const { awaited, quest } = race.model
          const touched = yield* deleted(race)
          // While the server is still working something out, nothing is deleted.
          if (!touched) return
          expect([awaited, quest?.seek ?? quest]).toEqual([null, null])
          const lit = race.shown().filter(({ chosen }) => chosen)
          expect(lit.every(({ row }) => touched.has(row.key))).toBe(true)
          expect(touched.size).toBe(ChoiceCount(race.model.choice))
          expect(Array.from(touched).filter((key) => !race.here().has(key))).toEqual([])
        })
      case Move.CLOSE:
        return race.send(M.ClosedSheet())
      case Move.PAGE:
        return race.page
      case Move.ANSWER:
        return race.deliver(at)
    }
  }

  it.effect.prop(
    "always highlights exactly what a delete would touch, whatever order the answers come in",
    { game: Schema.Array(Play).check(Schema.isMaxLength(30)) },
    ({ game }) =>
      Effect.gen(function* () {
        const race = yield* makeRace
        for (const turn of game) {
          yield* play(race, turn)
          expectTruth(race)
          for (let left = turn.answer; left > 0; left--) {
            yield* race.deliver(turn.at + left)
            expectTruth(race)
          }
        }
        yield* race.settle
        yield* race.send(M.ClosedSheet())
        expectTruth(race)
        expect(ActivePane(race.model)?.listing?.arrangement).toEqual(race.model.arrangement)
        // Once every answer is in, whatever is highlighted can be deleted.
        expect((yield* deleted(race))?.size ?? 0).toBe(ChoiceCount(race.model.choice))
        yield* race.settle
        yield* race.send(M.ClosedSheet())
        // Nothing the server froze is forgotten there, and nothing still in use is thrown away.
        const held = race.model.choice.frozen?.manifest.manifestId
        expect(Array.from(race.frozen.keys()).filter((id) => !race.freed.has(id))).toEqual(held ? [held] : [])
      }),
    { arbitrary: { runs: 150 }, timeout: 30_000 }
  )
})
