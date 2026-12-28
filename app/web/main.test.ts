import { expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Ref, Schema, Stream, SubscriptionRef, type Duration } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"
import { HtmlLocator, HtmlPlay, TestFiles, TestGlobalEvents, TestMediaQueries } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import { vi } from "vitest"

import { Connection, ConnectionLayer } from "@/client/adapter/connection.adapter"
import { Content, ContentError, ContentReason } from "@/client/adapter/content.adapter"
import { ContentMemoryFrom } from "@/client/adapter/content.memory.adapter"
import { Fault, FaultFrom } from "@/client/adapter/fault.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import {
  FinderMemory,
  type FinderMemoryHandlerLayer,
  FinderMemoryLayer,
  FolderRow,
  ObjectRow,
  SampleBucket,
  SampleLocation
} from "@/client/adapter/finder.memory.adapter"
import { StoreName } from "@/client/config/finder.config"
import { FaultRepositoryFrom } from "@/client/repository/fault.repository"
import { WatchFaultLayer } from "@/client/usecase/fault.usecase"
import { JobReason, ProviderReason, StateReason, UploadReason } from "@/shared/config/error.config"
import { ItemOutcome, JobAction, JobKind, JobNotice, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { Provider, RemoteState } from "@/shared/config/remote.config"
import { ReportState } from "@/shared/config/report.config"
import { SupportText, SupportUrl } from "@/shared/config/support.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { UpdateState } from "@/shared/config/update.config"
import type { Look } from "@/shared/dto/desk.dto"
import {
  JobRejected,
  ObjectConflict,
  ObjectNotFound,
  ProviderError,
  SessionExpired,
  StateError,
  UploadNotFound,
  UploadRejected
} from "@/shared/dto/error.dto"
import { FinderRpc, SessionGuard, WebRpc } from "@/shared/dto/finder.dto"
import { JobId, PlanEvent, type Job } from "@/shared/dto/job.dto"
import { BucketName, EntryName, ObjectKey } from "@/shared/dto/key.dto"
import type { Row } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteId } from "@/shared/dto/remote.dto"
import type { Report } from "@/shared/dto/report.dto"
import type { Update } from "@/shared/dto/update.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import { DragType } from "./config/view.config"
import { WatchSize } from "./controller/pane.controller"
import { IsReadable, TellShown } from "./controller/setting.controller"
import { WatchCopy } from "./controller/workspace.controller"
import { Assemble } from "./main"

// Addresses are relative to the page, which Node does not have.
vi.stubGlobal("location", new URL("http://find3r.test/"))

const { role } = HtmlLocator
const row = (name: string) => role("row", { name: new RegExp(`^${name.replace(".", "\\.")}`) })
const files = Locator.className("files")
const chosen = Locator.className("chosen")
const title = role("heading", { level: 1 })

const sample = [FolderRow("trip/"), ObjectRow("trip/sun.jpg", 10), ObjectRow("a.txt", 12), ObjectRow("b.txt", 5)]

const away = new ContentError({ reason: ContentReason.NETWORK, detail: "No route." })
const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }
const question = (serial: number) => QuestionId.make(`00000005-0000-4000-8000-00000000000${serial}`)
const waiting: Job = {
  jobId: JobId.make("00000003-0000-4000-8000-000000000001"),
  kind: JobKind.COPY,
  state: JobState.WAITING,
  phase: JobPhase.TRANSFER,
  label: "a.txt",
  target: "trip/",
  count: 2,
  doneCount: 0,
  skippedCount: 0,
  failedCount: 0,
  keptCount: 0,
  size: 12,
  doneSize: 0,
  current: null,
  conflict: {
    questionId: question(0),
    item: 0,
    name: "a.txt",
    sourceSize: 12,
    targetSize: 9,
    targetModified: moment
  },
  action: [JobAction.RESOLVE, JobAction.CANCEL],
  detail: null,
  created: moment,
  updated: moment
}
const other = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22")
const failed: Job = {
  ...waiting,
  jobId: JobId.make("00000003-0000-4000-8000-000000000002"),
  state: JobState.FAILED,
  failedCount: 1,
  conflict: null,
  action: [JobAction.DISMISS],
  detail: "One item could not be copied."
}

const httpLayer = (read: (version: string | null) => Response = () => new Response("hello world")) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, read(url.searchParams.get("version"))))
    )
  )

type Client = typeof FinderClient.Service

interface Setup {
  /** Answers over HTTP that differ from the memory server's. */
  readonly answer?: Partial<typeof Content.Service>
  readonly password?: string
  /** The bytes of a preview, for the version the page asks for. */
  readonly read?: (version: string | null) => Response
  /** Calls that answer differently from the memory server. */
  readonly change?: (memory: Client) => Layer.Layer<never>
  readonly row?: ReadonlyArray<Row>
  /** The look that was chosen on an earlier visit. */
  readonly look?: Partial<Look>
}

/** A store that already holds a look, as after an earlier visit. */
const storeOf = (look: Setup["look"]) =>
  Effect.gen(function* () {
    const store = Context.get(yield* Layer.build(KeyValueStore.layerMemory), KeyValueStore.KeyValueStore)
    yield* Effect.orDie(store.set(StoreName.LOOK, JSON.stringify(look ?? {})))
    return store
  })

/** The server and the browser as twins in memory. */
const serverLayer = ({ change = () => Layer.empty, password, answer, read }: Setup, ended: Ref.Ref<boolean>) => {
  const content = Layer.effect(
    Content,
    Effect.map(Content, (memory) => ({ ...memory, ...answer }))
  ).pipe(Layer.provide(ContentMemoryFrom(password)))
  const finder = Layer.unwrap(
    Effect.gen(function* () {
      const handler = yield* Effect.context<Layer.Success<typeof FinderMemoryHandlerLayer>>()
      const memory = yield* FinderClient
      return Layer.effect(FinderClient, RpcTest.makeClient(WebRpc)).pipe(
        Layer.provide(
          Layer.succeed(SessionGuard, (effect) =>
            Effect.flatMap(Ref.get(ended), (over) => (over ? Effect.fail(new SessionExpired()) : effect))
          )
        ),
        Layer.provide(Layer.merge(Layer.succeedContext(handler), change(memory)))
      )
    })
  ).pipe(Layer.provideMerge(FinderMemoryLayer))
  return Layer.mergeAll(finder, content, ConnectionLayer, httpLayer(read))
}

const open = (setup: Setup = {}) =>
  Effect.gen(function* () {
    const ended = yield* Ref.make(false)
    const context = yield* Layer.build(serverLayer(setup, ended))
    const outside = Layer.succeedContext(context)
    const App = Assemble({
      content: outside,
      socket: outside,
      look: Layer.succeed(KeyValueStore.KeyValueStore, yield* storeOf(setup.look)),
      place: KeyValueStore.layerMemory
    })
    const memory = Context.get(context, FinderMemory)
    const { state } = Context.get(context, Connection)
    yield* memory.fill(setup.row ?? sample)
    const play = yield* HtmlPlay.make(App, {})
    /** Lets timers such as the search delay pass, then waits until nothing moves. */
    const later = (duration: Duration.Input) => Effect.andThen(TestClock.adjust(duration), TestHost.settle)
    return { endSession: Ref.set(ended, true), later, memory, play, state }
  })

const openBucket = (setup: Setup = {}) =>
  Effect.gen(function* () {
    const window = yield* open(setup)
    yield* window.play.click(role("button", { name: SampleBucket }))
    return window
  })

type Play = Effect.Success<ReturnType<typeof open>>["play"]
/** Picks an item in one of the toolbar's menus. */
const choose = (play: Play, menu: string, item: string) =>
  Effect.andThen(play.click(role("button", { name: menu })), play.click(role("menuitemradio", { name: item })))

/** A double click, with every event the browser sends for it. */
const twice = Effect.fnUntraced(function* (play: Play, on: Locator.Locator) {
  yield* play.click(on)
  yield* play.click(on)
  yield* play.fire(on, "dblclick", pointer)
})

/** A call that the server never answers. It counts how often it was made, and how many of them are open. */
const makeHang = () => {
  const count = {
    asked: 0,
    open: 0,
    most: 0,
    hang: Effect.suspend(() => {
      count.asked++
      count.most = Math.max(count.most, ++count.open)
      return Effect.never
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => void count.open--)))
  }
  return count
}

const DragData = Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) })
const pointer = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false }
/** Picks a row up with the mouse, and tells what the browser then puts on the drag. */
const lift = Effect.fnUntraced(function* (play: Play, source: Locator.Locator, held: { alt?: boolean } = {}) {
  yield* play.fire(source, "mousedown", { ...pointer, ...held })
  const node = play.root.query(source)
  if (node?._tag !== "Element") throw new Error("nothing to drag")
  const { data } = yield* Effect.orDie(Schema.decodeUnknownEffect(DragData)(node.eventOptions["dragstart"]))
  yield* play.fire(source, "dragstart", {})
  return data
})

const undecided: Update = { enabled: true, automatic: null, state: null, latest: null, checked: null }
/** A server that nobody has told yet whether to look for new versions. */
const unasked = (memory: Client) => {
  let update = undecided
  return Layer.mergeAll(
    FinderRpc.toLayerHandler("UpdateRecall", () => Effect.succeed(update)),
    FinderRpc.toLayerHandler("UpdateChoose", ({ automatic }) =>
      Effect.sync(() => {
        update = { ...update, automatic }
        return update
      })
    ),
    FinderRpc.toLayerHandler("UpdateCheck", (request) =>
      Effect.map(Effect.orDie(memory.UpdateCheck(request)), (found) => ({ ...found, automatic: update.automatic }))
    )
  )
}

/** A server whose users have not seen yet that it sends reports. */
const unseen = (memory: Client) => {
  let report: Report = { state: ReportState.ON, notice: true }
  const answer = () => report
  return Layer.mergeAll(
    FinderRpc.toLayerHandler("ReportRecall", () => Effect.sync(answer)),
    FinderRpc.toLayerHandler("ReportShow", () => Effect.map(Effect.orDie(memory.ReportShow()), answer)),
    FinderRpc.toLayerHandler("ReportChoose", (request) =>
      Effect.map(Effect.orDie(memory.ReportChoose(request)), (chosen) => {
        report = chosen
        return report
      })
    )
  )
}

const startIn = (client: Client, request: UploadRequest) =>
  Effect.catchTag(client.UploadStart(request), ["SessionExpired", "RpcClientError"], (error) => Effect.die(error))

/** Notes every upload that is started, and leaves the answer to the memory server. */
const recordStart = (sent: UploadRequest[]) => (client: Client) =>
  FinderRpc.toLayerHandler("UploadStart", (request) => {
    sent.push(request)
    return startIn(client, request)
  })

const layer = Layer.mergeAll(TestHost.layer(), TestFiles.layer, TestGlobalEvents.layer, TestMediaQueries.layer)
const test = it.layer(layer, { buildPerTest: true })

test("the web window", (it) => {
  it.effect("asks for the password, then opens, and closes again on Sign Out", () =>
    Effect.gen(function* () {
      const { play } = yield* open({ password: "open sesame" })
      const field = HtmlLocator.label("Password")
      const submit = (password: string) => play.fire(Locator.tag("form"), "submit", { fields: { password } })
      yield* submit("wrong")
      yield* play.expect(role("alert")).toHaveText("The password is wrong.")
      yield* submit("open sesame")
      yield* play.click(role("button", { name: "Sign Out" }))
      yield* play.expect(field).toExist()
    })
  )

  it.effect("works from the keyboard alone: select, look, rename, delete", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* play.focus(files)
      yield* play.press("ArrowDown")
      yield* play.press("ArrowDown")
      yield* play.expect(chosen).toHaveText(/a\.txt/)

      yield* play.press(" ")
      yield* play.expect(role("dialog", { name: "Quick Look: a.txt" })).toHaveText(/hello world/)
      yield* play.press("ArrowDown")
      yield* play.expect(role("dialog", { name: "Quick Look: b.txt" })).toExist()
      yield* play.press(" ")

      yield* play.press("Enter")
      const name = HtmlLocator.label("New name for b.txt")
      yield* play.type(name, "a/b")
      yield* play.keydown(name, "Enter")
      yield* play.expect(role("alert")).toHaveText(/cannot contain/)
      yield* play.keydown(name, "Escape")
      yield* play.expect(name).toBeAbsent()

      yield* play.focus(files)
      yield* play.press("Backspace", { code: "Backspace", meta: true })
      yield* play.expect(role("dialog")).toHaveText(/Delete “b\.txt”\?.*1 item \(5 bytes\)/)
      yield* play.click(role("button", { name: "Cancel" }))
      yield* play.expect(row("b.txt")).toExist()
    })
  )

  it.effect("deletes only after the dialog was answered", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      yield* play.click(row("a.txt"))
      yield* play.click(role("button", { name: "Delete" }))
      expect(yield* memory.call).not.toContain("JobStart")
      yield* play.click(Locator.inside(role("dialog"), role("button", { name: "Delete" })))
      expect(yield* memory.call).toContain("JobStart")
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/a\.txt/)
    })
  )

  it.effect("walks folders in every view", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* twice(play, row("trip"))
      yield* play.expect(title).toHaveText("trip")
      yield* play.expect(row("sun.jpg")).toExist()
      yield* play.click(role("button", { name: "Back" }))
      yield* play.expect(title).toHaveText("photo")

      yield* choose(play, "View", "as Icons")
      yield* play.expect(role("option", { name: /a\.txt/ })).toExist()

      yield* choose(play, "View", "as Columns")
      yield* play.click(role("option", { name: /trip/ }))
      yield* play.click(role("option", { name: /sun\.jpg/ }))
      yield* play.expect(role("option", { name: /a\.txt/ })).toExist()
      yield* play.expect(role("button", { name: "Quick Look" })).toExist()
      yield* play.click(Locator.inside(role("navigation", { name: "Path" }), role("button", { name: "photo" })))
      yield* play.expect(title).toHaveText("photo")
    })
  )

  it.effect("sorts, filters, and searches by prefix after a pause", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket()
      yield* play.click(role("button", { name: "Size" }))
      yield* play.expect(role("columnheader", { name: /Size/ })).toHaveAttribute("aria-sort", "descending")

      const search = HtmlLocator.label("Search this folder")
      yield* play.type(search, "b")
      yield* later("1 second")
      yield* play.expect(row("a.txt")).toBeAbsent()
      yield* play.click(role("button", { name: "Names starting with" }))
      yield* play.type(search, "zzz")
      yield* later("1 second")
      yield* play.expect(files).toHaveText(/Nothing found/)
      yield* play.keydown(search, "Escape")
      yield* later("1 second")
      yield* play.expect(row("a.txt")).toExist()
    })
  )

  it.effect("makes a folder and refuses a taken name in the dialog", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* play.click(role("button", { name: "New Folder" }))
      yield* play.type(HtmlLocator.label("Name"), "trip")
      yield* play.submit(HtmlLocator.label("Name"))
      yield* play.expect(role("dialog")).toHaveText(/taken|exists/)
      yield* play.type(HtmlLocator.label("Name"), "new")
      yield* play.submit(HtmlLocator.label("Name"))
      yield* play.expect(role("dialog")).toBeAbsent()
    })
  )

  it.effect("uploads picked and dropped files, and asks about a taken name", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* play.click(role("button", { name: "Upload Files" }))
      yield* TestFiles.choose([new File(["new"], "c.txt"), new File(["again"], "a.txt")])
      yield* TestHost.settle
      const panel = role("complementary", { name: "Activity" })
      yield* play.expect(panel).toHaveText(/c\.txt.*Uploaded/)
      yield* play.expect(panel).toHaveText(/a\.txt.*already taken/)
      yield* play.click(role("button", { name: "Skip" }))
      yield* play.expect(panel).toHaveText(/a\.txt.*Skipped/)
      for (const [choice, result] of [
        ["Replace", /^a\.txt/],
        ["Keep Both", /^a \(2\)\.txt/]
      ] as const) {
        yield* TestHost.settle
        yield* play.click(role("button", { name: "Upload Files" }))
        yield* TestFiles.choose([new File(["again"], "a.txt")])
        yield* TestHost.settle
        yield* play.click(role("button", { name: choice }))
        yield* TestHost.settle
        yield* play.press("r", { code: "KeyR", meta: true })
        yield* TestHost.settle
        yield* play.expect(role("row", { name: result })).toHaveCount(1)
      }
      yield* play.drop(files, { files: [new File(["x"], "d.txt")] })
      yield* play.expect(panel).toHaveText(/d\.txt/)
    })
  )

  it.effect("downloads through a hidden frame and shows Get Info", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket()
      yield* play.click(row("a.txt"))
      yield* play.click(role("button", { name: "Download" }))
      yield* play.expect(Locator.tag("iframe")).toHaveAttribute("src", /mode=attachment/)
      yield* play.click(role("button", { name: "Get Info" }))
      yield* later("1 second")
      yield* play.expect(role("dialog")).toHaveText(/12 bytes/)
      yield* play.click(role("button", { name: "Close" }))
      yield* play.expect(role("dialog")).toBeAbsent()
    })
  )

  it.effect("edits a remote without ever showing its stored secret", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* open()
      yield* play.click(role("button", { name: /^Options for/ }))
      yield* play.click(role("menuitem", { name: "Edit…" }))
      const secret = HtmlLocator.label("Secret access key")
      yield* play.expect(secret).toHaveAttributes({ type: "password", placeholder: /Stored/ })
      yield* play.expect(secret).toHaveValue("")
      yield* play.type(HtmlLocator.label("Name"), "Renamed")
      yield* play.type(secret, "s3cret")
      yield* play.click(role("button", { name: "Save" }))
      yield* play.expect(role("dialog")).toHaveText(/Enter the access key ID/)
      expect(yield* memory.call).not.toContain("RemoteConnect")
      yield* play.type(HtmlLocator.label("Access key ID"), "AK")
      yield* play.click(role("button", { name: "Save" }))
      yield* play.expect(role("dialog")).toBeAbsent()
      yield* play.expect(role("button", { name: "Renamed" })).toExist()

      yield* play.click(role("button", { name: /^Options for/ }))
      yield* play.click(role("menuitem", { name: "Remove…" }))
      yield* play.click(Locator.inside(role("dialog"), role("button", { name: "Remove" })))
      yield* play.expect(role("button", { name: "Add Remote…" })).toExist()
    })
  )

  it.effect("asks once whether to look for new versions, and then tells of one", () =>
    Effect.gen(function* () {
      const { later, memory, play } = yield* open({ change: unasked })
      const look = role("button", { name: "Look for Updates" })
      yield* play.expect(look).toExist()
      expect(yield* memory.call).not.toContain("UpdateCheck")
      yield* memory.release({ ...undecided, state: UpdateState.AVAILABLE, latest: "0.6.0" })
      yield* play.click(look)
      yield* later("1 second")
      yield* play.expect(look).toBeAbsent()
      yield* play
        .expect(role("link", { name: "Open Download Page" }))
        .toHaveAttribute("href", "https://github.com/specialnormal/Find3r/releases/latest")
      const count = Effect.map(memory.call, (call) => call.filter((tag) => tag === "UpdateCheck").length)
      expect(yield* count).toBe(1)
      // The server decides whether a day has passed.
      yield* later("1 hour")
      expect(yield* count).toBe(2)
    })
  )

  it.effect("asks nobody after No Thanks", () =>
    Effect.gen(function* () {
      const { later, memory, play } = yield* open({ change: unasked })
      yield* play.click(role("button", { name: "No Thanks" }))
      yield* play.expect(role("button", { name: "No Thanks" })).toBeAbsent()
      yield* later("2 days")
      expect(yield* memory.call).not.toContain("UpdateCheck")
    })
  )

  const report = role("group", { name: "Reports" })
  const send = HtmlLocator.label("Send error reports, usage counts, timings and transfer totals")

  it.effect("tells that reports are sent before it asks anything, and only then may the server note any", () =>
    Effect.gen(function* () {
      const { later, memory, play } = yield* open({ change: (client) => Layer.merge(unasked(client), unseen(client)) })
      yield* play.expect(report).toHaveText(/sentry\.io/)
      yield* play.expect(role("button", { name: "Look for Updates" })).toBeAbsent()
      expect(yield* memory.call).not.toContain("ReportShow")
      yield* play.mounted(TellShown, undefined)
      expect(yield* memory.call).toContain("ReportShow")
      yield* later("2 hours")
      yield* play.expect(report).toExist()
      yield* play.click(role("button", { name: "OK" }))
      yield* play.expect(report).toBeAbsent()
      yield* play.expect(role("button", { name: "Look for Updates" })).toExist()
    })
  )

  it("takes the notice for seen only when all of it can be read", () => {
    const text = { left: 0, right: 200, top: 0, bottom: 60 }
    const answer = { left: 0, right: 80, top: 70, bottom: 90 }
    expect(IsReadable([text, answer], () => true)).toBe(true)
    expect(IsReadable([text, answer], (_, y) => y < 80)).toBe(false)
    expect(IsReadable([text, answer], (x) => x < 150)).toBe(false)
    expect(IsReadable([], () => true)).toBe(false)
  })

  it.effect("turns reports off from the notice, and on again in Settings", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* open({ change: unseen })
      yield* play.click(role("button", { name: "Turn Off" }))
      yield* play.expect(report).toBeAbsent()
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(send).toBeChecked(false)
      yield* play.click(send)
      yield* play.expect(send).toBeChecked(true)
      expect((yield* memory.call).filter((tag) => tag === "ReportChoose")).toHaveLength(2)
    })
  )

  it.effect("does not claim that reports go on when only the disk refused the no", () =>
    Effect.gen(function* () {
      const failed = new StateError({ reason: StateReason.WRITE, detail: "The disk is full." })
      const { play } = yield* open({
        change: () => FinderRpc.toLayerHandler("ReportChoose", () => Effect.fail(failed))
      })
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(send).toBeChecked(true)
      yield* play.click(send)
      yield* play.expect(role("dialog")).toHaveText(/The disk is full\./)
      yield* play.expect(send).toBeChecked(false)
      yield* play.click(send)
      yield* play.expect(send).toBeChecked(false)
    })
  )

  it.effect("offers no choice about reports where there is none", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* open()
      yield* memory.announce({ state: ReportState.OPERATOR, notice: false })
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(role("dialog")).toHaveText(/Reports are turned off for this server/)
      yield* play.expect(send).toBeAbsent()
    })
  )

  it.effect("shows the version, looks for a newer one and clears the cache in Settings", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* open()
      yield* play.click(role("button", { name: "Settings" }))
      const dialog = role("dialog")
      yield* play.expect(dialog).toHaveText(/Version 0\.0\.0/)
      yield* play.expect(dialog).toHaveText(/48 MB used/)
      yield* play.click(role("button", { name: "Check Now" }))
      yield* play.expect(dialog).toHaveText(/newest version for this server/)
      yield* play.click(role("button", { name: "Clear Cache" }))
      yield* play.expect(dialog).toHaveText(/Cleared\./)
      yield* play.click(role("button", { name: "Done" }))
      yield* play.expect(dialog).toBeAbsent()

      // Without a cache there is nothing to clear, and nothing claims otherwise.
      yield* memory.keep(null)
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(dialog).toHaveText(/The cache is not in use/)
      yield* play.expect(role("button", { name: "Clear Cache" })).toBeDisabled()
    })
  )

  it.effect("leads from Settings to the page with help, and never to the one that sells", () =>
    Effect.gen(function* () {
      const { play } = yield* open()
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(role("link", { name: SupportText.HELP })).toHaveAttribute("href", SupportUrl.HELP)
      yield* play.expect(role("link", { name: SupportText.BUY })).toBeAbsent()
    })
  )

  it.effect("says that nobody can be asked, and offers nothing where the operator turned it off", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* open()
      yield* memory.release({ ...undecided, state: UpdateState.UNKNOWN })
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.click(role("button", { name: "Check Now" }))
      yield* play.expect(role("dialog")).toHaveText(/could not ask github\.com/)
      yield* play.click(role("button", { name: "Done" }))

      yield* memory.release({ ...undecided, enabled: false })
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.expect(role("dialog")).toHaveText(/turned off for this server/)
      yield* play.expect(role("button", { name: "Check Now" })).toBeAbsent()
    })
  )

  it.effect("tells in Settings that the server did not answer", () =>
    Effect.gen(function* () {
      const failed = new StateError({ reason: StateReason.WRITE, detail: "The disk is full." })
      const { play } = yield* open({
        change: () => FinderRpc.toLayerHandler("UpdateChoose", () => Effect.fail(failed))
      })
      yield* play.click(role("button", { name: "Settings" }))
      yield* play.click(HtmlLocator.label("Look for new versions once a day"))
      yield* play.expect(role("dialog")).toHaveText(/The disk is full\./)
      yield* play.expect(HtmlLocator.label("Look for new versions once a day")).toBeChecked(false)
    })
  )

  it.effect("offers a page reload only after the reconnected server serves another build", () =>
    Effect.gen(function* () {
      let build = "0123456789abcdef"
      const { play, state } = yield* openBucket({
        change: (memory) =>
          FinderRpc.toLayerHandler("AppStatus", () =>
            Effect.map(Effect.orDie(memory.AppStatus()), (status) => ({ ...status, pageBuild: build }))
          )
      })
      const reload = role("link", { name: "Reload Find3r" })
      yield* play.expect(reload).toBeAbsent()
      yield* SubscriptionRef.set(state, { online: true, epoch: 1 })
      yield* TestHost.settle
      yield* play.expect(reload).toBeAbsent()
      build = "fedcba9876543210"
      yield* SubscriptionRef.set(state, { online: true, epoch: 2 })
      yield* TestHost.settle
      yield* play.expect(reload).toHaveAttribute("href", "/")
      yield* play.expect(row("trip")).toExist()
      build = "0123456789abcdef"
      yield* SubscriptionRef.set(state, { online: true, epoch: 3 })
      yield* TestHost.settle
      yield* play.expect(reload).toBeAbsent()
    })
  )

  it.effect("keeps a version-only reload unavailable during a transfer or while disconnected", () =>
    Effect.gen(function* () {
      let version = "0.8.1"
      const { memory, play, state } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("AppStatus", () =>
            Effect.map(Effect.orDie(client.AppStatus()), (status) => ({ ...status, version }))
          )
      })
      const reload = role("link", { name: "Reload Find3r" })
      yield* memory.plantJob(waiting)
      yield* TestHost.settle
      version = "0.9.0"
      yield* SubscriptionRef.set(state, { online: true, epoch: 2 })
      yield* TestHost.settle
      yield* play.expect(reload).toBeAbsent()
      yield* play.expect(role("button", { name: "Reload Find3r" })).toBeDisabled()
      yield* memory.plantJob({ ...waiting, state: JobState.SUCCEEDED, conflict: null })
      yield* TestHost.settle
      yield* play.expect(reload).toExist()
      yield* SubscriptionRef.set(state, { online: false, epoch: 2 })
      yield* TestHost.settle
      yield* play.expect(reload).toBeAbsent()
    })
  )

  it.effect("says that it reconnects, and offers another try when a folder fails", () =>
    Effect.gen(function* () {
      const { memory, play, state } = yield* openBucket()
      yield* SubscriptionRef.set(state, { online: false, epoch: 1 })
      yield* TestHost.settle
      yield* play.expect(Locator.text("Reconnecting…")).toExist()
      yield* play.click(role("button", { name: "Try Now" }))
      yield* SubscriptionRef.set(state, { online: true, epoch: 2 })
      yield* TestHost.settle
      yield* play.expect(Locator.text("Reconnecting…")).toBeAbsent()
      yield* memory.breakProvider
      yield* twice(play, row("trip"))
      yield* play.expect(role("alert")).toHaveText(/cannot be opened/)
      yield* play.click(role("button", { name: "Try Again" }))
      yield* play.expect(row("sun.jpg")).toExist()
    })
  )

  it.effect("answers a job's conflict and shows what a failed one left behind", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      yield* memory.plantJob(waiting)
      yield* memory.plantJob(failed)
      yield* TestHost.settle
      // A question opens the panel by itself.
      yield* play.click(HtmlLocator.label("Do this for every conflict"))
      yield* play.click(role("button", { name: "Keep Both" }))
      expect(yield* memory.call).toContain("JobResolve")
      yield* play.click(role("button", { name: "Details" }))
      expect(yield* memory.call).toContain("JobReport")
      yield* play.click(role("button", { name: "Dismiss" }))
      yield* play.expect(role("complementary", { name: "Activity" })).toExist()
    })
  )

  /** One line of the Activity panel. */
  const task = (text: string) =>
    Locator.make(`the task with ${text}`, (root) =>
      Locator.all(root, Locator.className("task")).filter((node) => Locator.textOf(node).includes(text))
    )
  const inTask = (text: string, name: string) => Locator.inside(task(text), role("button", { name }))

  it.effect("answers every conflict of one job only, and asks anew at its next question", () =>
    Effect.gen(function* () {
      const answer: unknown[] = []
      const { memory, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("JobResolve", (request) =>
            Effect.andThen(
              Effect.sync(() => answer.push([request.resolution.questionId, request.resolution.everyItem])),
              Effect.orDie(client.JobResolve(request))
            )
          )
      })
      const every = Locator.inside(task("Copying one"), HtmlLocator.label("Do this for every conflict"))
      const one = { ...waiting, label: "one" }
      // The same file every time, so only the id says that it is another question.
      const ask = (serial: number) => ({
        ...one,
        conflict: {
          questionId: question(serial),
          item: 0,
          name: "x",
          sourceSize: 1,
          targetSize: 1,
          targetModified: moment
        }
      })
      yield* memory.plantJob({ ...ask(9), label: "two", jobId: failed.jobId })
      yield* memory.plantJob(one)
      yield* TestHost.settle
      yield* play.click(every)
      yield* play.click(inTask("Copying two", "Replace"))
      yield* play.click(inTask("Copying one", "Replace"))
      // Ticked for a question that somebody else then answered.
      yield* memory.plantJob(ask(1))
      yield* TestHost.settle
      yield* play.click(every)
      yield* memory.plantJob(ask(2))
      yield* TestHost.settle
      yield* play.click(inTask("Copying one", "Keep Both"))
      expect(answer).toEqual([
        [question(9), false],
        [question(0), true],
        [question(2), false]
      ])
    })
  )

  it.effect("shows an upload once although the server lists it too, and dismisses both", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const { memory, play } = yield* openBucket({ change: recordStart(sent) })
      yield* play.drop(files, { files: [new File(["new"], "c.txt")] })
      yield* TestHost.settle
      const [request] = sent
      if (!request) throw new Error("nothing was sent")
      const job = { ...failed, jobId: request.uploadId, kind: JobKind.UPLOAD, label: "c.txt" }
      yield* memory.plantJob({ ...job, state: JobState.SUCCEEDED, failedCount: 0 })
      yield* TestHost.settle
      yield* play.expect(task("c.txt")).toHaveCount(1)
      yield* play.click(inTask("c.txt", "Dismiss"))
      yield* play.expect(task("c.txt")).toBeAbsent()
      expect(yield* memory.call).toContain("JobDismiss")
    })
  )

  it.effect("replaces only the version it showed, and asks again when that has changed", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const asked = (size: number) => ({
        questionId: question(size),
        version: { etag: `"${size}"`, size, modified: moment }
      })
      const key = ObjectKey.make("a.txt")
      let late = true
      const { play } = yield* openBucket({
        change: () =>
          Layer.merge(
            FinderRpc.toLayerHandler("UploadStart", (request) => {
              sent.push(request)
              if (request.replace === question(7)) {
                return Effect.succeed({
                  _tag: "Send",
                  uploadId: request.uploadId,
                  partSize: 1,
                  partCount: 0,
                  received: []
                })
              }
              return new ObjectConflict({ key, question: asked(request.replace ? 7 : 5) })
            }),
            FinderRpc.toLayerHandler("UploadFinish", () => {
              if (!late) return Effect.succeed({ key, name: "a.txt" })
              late = false
              return new ObjectConflict({ key, question: asked(7) })
            })
          )
      })
      yield* play.drop(files, { files: [new File(["again"], "a.txt", { lastModified: 42 })] })
      yield* play.expect(task("a.txt")).toHaveText(/Existing: 5 bytes/)
      yield* play.click(inTask("a.txt", "Replace"))
      yield* play.expect(task("a.txt")).toHaveText(/Existing: 7 bytes/)
      yield* play.click(inTask("a.txt", "Replace"))
      // This time it was the last step that met another object.
      yield* play.expect(task("a.txt")).toHaveText(/Existing: 7 bytes/)
      yield* play.click(inTask("a.txt", "Replace"))
      yield* play.expect(task("a.txt")).toHaveText(/Uploaded/)
      expect(sent.map(({ conflict, replace }) => [conflict, replace])).toEqual([
        [ConflictPolicy.ASK, undefined],
        [ConflictPolicy.REPLACE, question(5)],
        [ConflictPolicy.REPLACE, question(7)],
        [ConflictPolicy.REPLACE, question(7)]
      ])
      expect(sent.every(({ modifiedEpoch }) => modifiedEpoch === 42)).toBe(true)
      expect(new Set(sent.map(({ uploadId }) => uploadId)).size).toBe(4)
    })
  )

  const cut: Job = {
    ...failed,
    kind: JobKind.UPLOAD,
    state: JobState.INTERRUPTED,
    label: "film.mov",
    failedCount: 0,
    action: [JobAction.RESELECT, JobAction.DISMISS],
    detail: "The browser went away."
  }
  const begun: UploadRequest = {
    uploadId: cut.jobId,
    location: SampleLocation,
    folder: [EntryName.make("trip")],
    name: EntryName.make("film.mov"),
    size: 4,
    contentType: "video/quicktime",
    conflict: ConflictPolicy.KEEP_BOTH,
    modifiedEpoch: 42
  }
  const describe = FinderRpc.toLayerHandler("UploadDescribe", () => Effect.succeed(begun))

  it.effect("goes on with an expired upload when its file is chosen again", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const { memory, play } = yield* openBucket({
        change: (client) => Layer.merge(describe, recordStart(sent)(client))
      })
      yield* memory.plantJob(cut)
      yield* TestHost.settle
      yield* play.click(role("button", { name: /^Activity/ }))
      yield* play.expect(inTask("film.mov", "Dismiss")).toExist()
      yield* play.click(inTask("film.mov", "Choose File Again…"))
      yield* TestFiles.choose([])
      yield* TestHost.settle
      expect(sent).toEqual([])
      yield* play.click(inTask("film.mov", "Choose File Again…"))
      yield* TestFiles.choose([new File(["film"], "film.mov", { lastModified: 42 })])
      yield* TestHost.settle
      yield* play.expect(task("film.mov")).toHaveCount(1)
      expect(sent).toEqual([begun])
    })
  )

  it.effect("starts over when another file is chosen for an expired upload", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const { memory, play } = yield* openBucket({
        change: (client) =>
          Layer.merge(
            describe,
            FinderRpc.toLayerHandler("UploadStart", (request) => {
              sent.push(request)
              return request.uploadId === cut.jobId
                ? new UploadRejected({ reason: UploadReason.ID_REUSED, detail: "Another upload." })
                : startIn(client, request)
            })
          )
      })
      yield* memory.plantJob(cut)
      yield* TestHost.settle
      yield* play.click(role("button", { name: /^Activity/ }))
      yield* play.click(inTask("film.mov", "Choose File Again…"))
      yield* TestFiles.choose([new File(["other"], "other.mov")])
      yield* TestHost.settle
      yield* play.expect(task("film.mov")).toBeAbsent()
      yield* play.expect(task("other.mov")).toHaveText(/Uploaded/)
      expect(sent.map(({ conflict, name }) => [name, conflict])).toEqual([
        ["other.mov", ConflictPolicy.KEEP_BOTH],
        ["other.mov", ConflictPolicy.ASK]
      ])
      expect(yield* memory.call).toContain("JobDismiss")
    })
  )

  it.effect("offers the file again when an upload expired while it was being sent", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const { memory, play } = yield* openBucket({
        answer: { uploadPart: (uploadId) => Effect.fail(new UploadNotFound({ uploadId })) },
        change: recordStart(sent)
      })
      yield* play.drop(files, { files: [new File(["film"], "film.mov")] })
      yield* TestHost.settle
      yield* memory.plantJob({ ...cut, jobId: sent[0]?.uploadId ?? cut.jobId })
      yield* TestHost.settle
      yield* play.expect(task("film.mov")).toHaveCount(1)
      yield* play.expect(inTask("film.mov", "Choose File Again…")).toExist()
      // Aborting would throw away what the server still holds.
      expect(yield* memory.call).not.toContain("UploadAbort")
      yield* play.click(inTask("film.mov", "Dismiss"))
      yield* play.expect(task("film.mov")).toBeAbsent()
    })
  )

  it.effect("opens the menu for what was clicked and copies into another folder", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* play.fire(row("a.txt"), "mousedown", { button: 2 })
      yield* play.fire(row("a.txt"), "contextmenu", { x: 10, y: 10 })
      yield* play.click(role("menuitem", { name: /^Copy/ }))
      yield* twice(play, row("trip"))
      yield* play.focus(files)
      yield* play.press("v", { code: "KeyV", meta: true })
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/a\.txt/)
    })
  )

  it.effect("folds the sidebar away on a narrow screen", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const sidebar = role("navigation", { name: "Remotes" })
      yield* TestMediaQueries.set("(max-width: 720px)", true)
      yield* TestHost.settle
      yield* play.expect(sidebar).toBeAbsent()
      yield* play.click(role("button", { name: "Sidebar" }))
      yield* play.expect(sidebar).toExist()
      // Choosing a bucket is why it was opened, so it makes room for the files again.
      yield* twice(play, row("trip"))
      yield* play.expect(sidebar).toBeAbsent()
      yield* play.click(role("button", { name: "Sidebar" }))
      yield* play.click(Locator.inside(sidebar, role("button", { name: SampleBucket })))
      yield* play.expect(sidebar).toBeAbsent()
    })
  )

  it.effect("asks what to do with taken names before anything is copied", () =>
    Effect.gen(function* () {
      const taken = { item: 0, name: "a.txt", sourceSize: 12, targetSize: 9, targetModified: moment }
      const { memory, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("JobPlan", (request) =>
            Stream.map(client.JobPlan(request), (event) =>
              event._tag === "Ready"
                ? {
                    ...event,
                    plan: { ...event.plan, conflictCount: 140, conflict: [taken], notice: [JobNotice.RACE] }
                  }
                : event
            ).pipe(Stream.orDie)
          )
      })
      yield* play.click(row("a.txt"))
      yield* play.focus(files)
      yield* play.press("c", { code: "KeyC", meta: true })
      yield* play.press("v", { code: "KeyV", meta: true })
      yield* play.expect(role("dialog")).toHaveText(/140 names are already taken.*a\.txt.*139 more/)
      yield* play.click(role("button", { name: "Cancel" }))
      expect(yield* memory.call).not.toContain("JobStart")
      yield* play.press("v", { code: "KeyV", meta: true })
      yield* play.click(role("button", { name: "Replace" }))
      expect(yield* memory.call).toContain("JobStart")
    })
  )

  it.effect("can stop while the server still counts", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({
        change: () =>
          FinderRpc.toLayerHandler("JobPlan", () =>
            Stream.concat(Stream.succeed(PlanEvent.cases.Counting.make({ count: 1_200, size: 5_000 })), Stream.never)
          )
      })
      yield* play.click(row("trip"))
      yield* play.click(role("button", { name: "Delete" }))
      yield* play.expect(role("dialog")).toHaveText(/1,200 items so far, 5 KB/)
      yield* play.click(role("button", { name: "Cancel" }))
      yield* play.expect(role("dialog")).toBeAbsent()
    })
  )

  it.effect("says in a corner notice why nothing happened", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({
        change: () =>
          FinderRpc.toLayerHandler("JobPlan", () =>
            Stream.fail(new JobRejected({ reason: JobReason.EMPTY, detail: "Nothing there." }))
          )
      })
      yield* play.click(row("a.txt"))
      yield* play.click(role("button", { name: "Delete" }))
      yield* play.expect(Locator.className("toast")).toExist()
      yield* play.click(role("button", { name: "Dismiss" }))
      yield* play.expect(Locator.className("toast")).toHaveAttribute("data-ending-style")
    })
  )

  it.effect("returns to the login page as soon as a call says the session is over", () =>
    Effect.gen(function* () {
      const { endSession, play } = yield* openBucket()
      yield* endSession
      yield* twice(play, row("trip"))
      yield* play.expect(HtmlLocator.label("Password")).toExist()
      yield* play.expect(role("alert")).toHaveText(/session has ended/)
    })
  )

  it.effect("opens folders again after the server forgot them", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      yield* memory.expire
      yield* play.click(role("button", { name: "Kind" }))
      yield* play.expect(row("a.txt")).toExist()
      expect((yield* memory.call).filter((tag) => tag === "ListingOpen")).toHaveLength(2)
    })
  )

  it.effect("labels a folder that is only partly loaded and offers the ways on", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket({
        change: (client) =>
          Layer.merge(
            FinderRpc.toLayerHandler("ListingOpen", (request) =>
              Effect.orDie(client.ListingOpen(request)).pipe(
                Effect.map((listing) => ({ ...listing, phase: ListingPhase.PAUSED, complete: false }))
              )
            ),
            FinderRpc.toLayerHandler("ListingWatch", () => Stream.never)
          )
      })
      yield* play.expect(Locator.text("Partial")).toExist()
      yield* play.click(role("button", { name: "Load More" }))
      expect(yield* memory.call).toContain("ListingMore")
    })
  )

  it.effect("moves what is dragged onto a folder, a bucket or the path", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      const plans = Effect.map(memory.call, (call) => call.filter((tag) => tag === "JobPlan").length)
      const data = yield* lift(play, row("a.txt"))
      yield* play.fire(row("trip"), "dragenter")
      yield* play.expect(row("trip")).toHaveAttribute("class", /over/)
      yield* play.drop(row("trip"), { data })
      yield* play.expect(row("trip")).toHaveAttribute("class", /^(?!.*over)/)
      expect(yield* plans).toBe(1)

      yield* twice(play, row("trip"))
      const other = yield* lift(play, row("sun.jpg"))
      const bucket = Locator.inside(role("navigation", { name: "Remotes" }), role("button", { name: SampleBucket }))
      yield* play.fire(bucket, "dragenter")
      yield* play.fire(bucket, "dragleave")
      yield* play.drop(bucket, { data: other })
      expect(yield* plans).toBe(2)
      yield* play.drop(row("sun.jpg"), { files: [new File(["x"], "e.txt")] })
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/e\.txt/)
    })
  )

  it.effect("takes nothing into a folder of a copy, nor into the folder around it", () =>
    Effect.gen(function* () {
      const sent: UploadRequest[] = []
      const { play } = yield* openBucket({
        change: (client) =>
          Layer.merge(
            recordStart(sent)(client),
            Layer.merge(
              FinderRpc.toLayerHandler("ListingOpen", (request) =>
                Effect.map(Effect.orDie(client.ListingOpen(request)), (listing) => ({
                  ...listing,
                  seen: { epoch: 0, label: "1 Jan 1970, 07:00" }
                }))
              ),
              FinderRpc.toLayerHandler("ListingWatch", () => Stream.never)
            )
          )
      })
      yield* play.drop(row("trip"), { files: [new File(["x"], "e.txt")] })
      yield* play.drop(files, { files: [new File(["x"], "f.txt")] })
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/f\.txt/)
      expect(sent.map(({ name }) => String(name))).toEqual(["f.txt"])
    })
  )

  it.effect("selects by pointer, clears on empty space, and jumps to typed letters", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket()
      yield* play.fire(row("trip"), "click", { shift: false, meta: false, ctrl: false })
      yield* play.fire(row("b.txt"), "click", { shift: true, meta: false, ctrl: false })
      yield* play.expect(chosen).toHaveCount(3)
      yield* play.fire(role("rowgroup"), "click", {})
      yield* play.expect(chosen).toHaveCount(0)
      yield* play.focus(files)
      yield* play.press("b")
      yield* play.expect(chosen).toHaveText(/b\.txt/)
      yield* later("5 seconds")
      yield* play.press("a")
      yield* play.expect(chosen).toHaveText(/a\.txt/)
      yield* play.press("a", { code: "KeyA", meta: true })
      yield* play.expect(chosen).toHaveCount(3)
      yield* play.press("Escape")
      yield* play.expect(chosen).toHaveCount(0)
    })
  )

  it.effect("shows a name it cannot reach, but lets nothing act on it", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({ row: [{ ...ObjectRow("odd.txt", 1), addressable: false }] })
      yield* play.click(row("odd.txt"))
      yield* play.expect(role("button", { name: "Delete" })).toBeDisabled()
      yield* play.expect(role("button", { name: "Download" })).toBeDisabled()
    })
  )

  it.effect("says that an empty folder is empty", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({ row: [] })
      yield* play.expect(files).toHaveText(/This folder is empty.*Drop files here/)
      for (const view of ["as Icons", "as Columns", "as Gallery"]) {
        yield* choose(play, "View", view)
        yield* play.expect(files).toHaveText(/This folder is empty/)
      }
    })
  )

  it.effect("explains a broken remote and an unreachable provider beside each other", () =>
    Effect.gen(function* () {
      const down = new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "No route.", status: null })
      const { play } = yield* open({
        change: (client) =>
          Layer.merge(
            FinderRpc.toLayerHandler("BucketList", () => Effect.fail(down)),
            FinderRpc.toLayerHandler("RemoteList", () =>
              Effect.map(Effect.orDie(client.RemoteList()), (list) => [
                ...list,
                { state: RemoteState.BROKEN, id: other, detail: "Its saved file cannot be read." }
              ])
            )
          )
      })
      const sidebar = role("navigation", { name: "Remotes" })
      yield* play.expect(sidebar).toHaveText(/provider cannot be reached/)
      yield* play.expect(sidebar).toHaveText(/saved file cannot be read/)
      yield* play.click(role("button", { name: "NAS" }))
      yield* play.expect(role("button", { name: "NAS" })).toHaveAttribute("aria-expanded", "false")
    })
  )

  it.effect("shows the buckets of the last look while the provider cannot be reached", () =>
    Effect.gen(function* () {
      const down = new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "No route.", status: null })
      const seen = { bucket: [{ name: BucketName.make("seen-before"), created: null }], pinned: false }
      const { play } = yield* open({
        change: () =>
          Layer.merge(
            FinderRpc.toLayerHandler("BucketRecall", () => Effect.succeed(seen)),
            FinderRpc.toLayerHandler("BucketList", () => Effect.fail(down))
          )
      })
      const sidebar = role("navigation", { name: "Remotes" })
      yield* play.expect(sidebar).toHaveText(/provider cannot be reached/)
      yield* play.expect(sidebar).toHaveText(/seen-before/)
    })
  )

  it.effect("shows no buckets of an earlier setting once a remote is saved", () =>
    Effect.gen(function* () {
      const down = new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "No route.", status: null })
      const seen = { bucket: [{ name: BucketName.make("seen-before"), created: null }], pinned: false }
      let saved = false
      const { play } = yield* open({
        change: () =>
          Layer.merge(
            FinderRpc.toLayerHandler("BucketRecall", () =>
              Effect.suspend(() => (saved ? Effect.never : Effect.succeed(seen)))
            ),
            FinderRpc.toLayerHandler("BucketList", () => Effect.fail(down))
          )
      })
      const sidebar = role("navigation", { name: "Remotes" })
      yield* play.expect(sidebar).toHaveText(/seen-before/)
      saved = true
      yield* play.click(role("button", { name: "Options for NAS" }))
      yield* play.click(role("menuitem", { name: "Edit…" }))
      yield* play.click(role("button", { name: "Save" }))
      yield* play.expect(role("dialog")).toBeAbsent()
      yield* play.expect(sidebar).toHaveText(/provider cannot be reached/)
      yield* play.expect(role("button", { name: "seen-before" })).toBeAbsent()
    })
  )

  it.effect("adds a remote from a provider's preset", () =>
    Effect.gen(function* () {
      const { play } = yield* open()
      yield* play.click(role("button", { name: "Add remote" }))
      yield* play.change(HtmlLocator.label("Provider"), Provider.MINIO)
      yield* play.expect(HtmlLocator.label("Endpoint")).toHaveValue("")
      yield* play.click(role("button", { name: "Advanced" }))
      yield* play.change(HtmlLocator.label("Addressing"), "virtual-host")
      yield* play.type(HtmlLocator.label("Endpoint"), "http://nas.local:9000")
      yield* play.expect(role("dialog")).toHaveText(/HTTP/)
      yield* play.click(role("button", { name: "Cancel" }))
      yield* play.expect(role("dialog")).toBeAbsent()
    })
  )

  it.effect.each([
    [PreviewKind.IMAGE, "img"],
    [PreviewKind.VIDEO, "video"],
    [PreviewKind.AUDIO, "audio"]
  ] as const)("gives Quick Look the element for %s", ([kind, tag]) =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("PreviewDescribe", (request) =>
            Effect.map(Effect.orDie(client.PreviewDescribe(request)), (preview) => ({ ...preview, kind }))
          )
      })
      yield* play.click(row("a.txt"))
      yield* play.focus(files)
      yield* play.press(" ")
      yield* play.expect(Locator.tag(tag)).toHaveAttribute("src", /mode=inline/)
    })
  )

  it.effect("says when the selection cannot be checked, and offers to try again", () =>
    Effect.gen(function* () {
      let heard = false
      let asked = 0
      const { later, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("ListingCheck", (request) => {
            asked++
            return heard ? Effect.orDie(client.ListingCheck(request)) : Effect.never
          })
      })
      const status = Locator.className("status-main")
      const remove = role("button", { name: /^Delete/ })
      yield* play.click(row("a.txt"))
      yield* play.press("r", { code: "KeyR", meta: true })
      yield* later("3 seconds")
      yield* play.expect(remove).toBeDisabled()
      expect(asked).toBe(1)
      yield* later("5 seconds")
      expect(asked).toBe(2)
      yield* later("6 seconds")
      yield* later("8 seconds")
      yield* later("4 seconds")
      expect(asked).toBe(4)
      yield* play.expect(status).toHaveText(/selected.*not checked/)
      heard = true
      yield* play.click(Locator.inside(status, role("button", { name: "Try Again" })))
      yield* later("1 second")
      yield* play.expect(status).toHaveText(/1 of 3 selected, 12 bytes$/)
      yield* play.click(remove)
      yield* play.expect(role("dialog")).toHaveText(/Delete “a\.txt”\?/)
    })
  )

  it.effect("says when another order never comes, and offers to try again", () =>
    Effect.gen(function* () {
      let heard = false
      let asked = 0
      const { later, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("ListingArrange", (request) => {
            asked++
            return heard ? Effect.orDie(client.ListingArrange(request)) : Effect.never
          })
      })
      const status = Locator.className("status-main")
      const remove = role("button", { name: /^Delete/ })
      yield* play.click(row("a.txt"))
      yield* play.click(role("button", { name: /^Size/ }))
      for (const pause of ["5 seconds", "6 seconds", "8 seconds"] as const) yield* later(pause)
      yield* play.expect(remove).toBeDisabled()
      yield* later("4 seconds")
      expect(asked).toBe(4)
      yield* play.expect(status).toHaveText(/selected.*Order not applied/)
      heard = true
      yield* play.click(Locator.inside(status, role("button", { name: "Try Again" })))
      yield* later("1 second")
      yield* play.expect(status).toHaveText(/1 of 3 selected, 12 bytes$/)
      yield* play.click(remove)
      yield* play.expect(role("dialog")).toHaveText(/Delete “a\.txt”\?/)
    })
  )

  it.effect("has one check open at most, and none once nobody waits for it", () =>
    Effect.gen(function* () {
      const check = makeHang()
      const { later, play } = yield* openBucket({
        change: () => FinderRpc.toLayerHandler("ListingCheck", () => check.hang)
      })
      yield* play.click(row("a.txt"))
      yield* play.press("r", { code: "KeyR", meta: true })
      for (const pause of ["5 seconds", "6 seconds", "8 seconds", "4 seconds"] as const) yield* later(pause)
      expect(check).toMatchObject({ asked: 4, open: 1, most: 1 })
      yield* play.click(role("button", { name: "Try Again" }))
      yield* later("1 second")
      expect(check).toMatchObject({ asked: 5, open: 1, most: 1 })
      yield* play.focus(files)
      yield* play.press("Escape")
      yield* later("1 second")
      expect(check).toMatchObject({ asked: 5, open: 0 })
    })
  )

  it.effect("has one request for an order open at most, and none once the folder is left", () =>
    Effect.gen(function* () {
      const order = makeHang()
      const { later, play } = yield* openBucket({
        change: () => FinderRpc.toLayerHandler("ListingArrange", () => order.hang)
      })
      yield* play.click(role("button", { name: /^Size/ }))
      for (const pause of ["5 seconds", "6 seconds", "8 seconds", "4 seconds"] as const) yield* later(pause)
      expect(order).toMatchObject({ asked: 4, open: 1, most: 1 })
      yield* play.click(role("button", { name: "Try Again" }))
      yield* later("1 second")
      expect(order).toMatchObject({ asked: 5, open: 1, most: 1 })
      yield* twice(play, row("trip"))
      yield* later("1 second")
      expect(order.open).toBe(0)
    })
  )

  it.effect("has one freeze open at most, frees what comes too late, and cuts off what never comes", () =>
    Effect.gen(function* () {
      const count = { open: 0, most: 0, frozen: 0, freed: 0 }
      let slow: Duration.Input = "1 second"
      const { later, play } = yield* openBucket({
        row: Array.from({ length: 700 }, (_, index) => ObjectRow(`${String(index).padStart(3, "0")}.txt`, index)),
        change: (client) =>
          Layer.mergeAll(
            FinderRpc.toLayerHandler("SelectionFreeze", (request) =>
              Effect.acquireUseRelease(
                Effect.sync(() => void (count.most = Math.max(count.most, ++count.open))),
                () =>
                  Effect.andThen(
                    Effect.sleep(slow),
                    Effect.tap(Effect.orDie(client.SelectionFreeze(request)), () => Effect.sync(() => count.frozen++))
                  ),
                () => Effect.sync(() => void count.open--)
              )
            ),
            FinderRpc.toLayerHandler("SelectionRelease", (request) =>
              Effect.andThen(
                Effect.sync(() => void count.freed++),
                Effect.orDie(client.SelectionRelease(request))
              )
            )
          )
      })
      const status = Locator.className("status-main")
      const all = play.press("a", { code: "KeyA", meta: true })
      yield* play.click(row("000.txt"))
      // Nobody waits for the first any more, and the third waits for its turn.
      yield* all
      yield* play.click(row("001.txt"))
      yield* all
      yield* TestHost.settle
      expect(count).toEqual({ open: 1, most: 1, frozen: 0, freed: 0 })
      yield* later("1 second")
      expect(count).toEqual({ open: 1, most: 1, frozen: 1, freed: 1 })
      yield* later("1 second")
      expect(count).toEqual({ open: 0, most: 1, frozen: 2, freed: 1 })
      yield* play.expect(status).toHaveText(/^700 loaded items selected/)

      slow = "1 hour"
      yield* play.click(row("001.txt"))
      yield* all
      yield* later("1 second")
      yield* play.click(row("002.txt"))
      yield* later("1 second")
      expect(count).toEqual({ open: 1, most: 1, frozen: 2, freed: 2 })
      yield* later("2 seconds")
      expect(count).toEqual({ open: 0, most: 1, frozen: 2, freed: 2 })
      yield* play.expect(status).toHaveText(/^1 of 700 selected/)
    })
  )

  it.effect("does not let a release without an answer hold up the next Select All", () =>
    Effect.gen(function* () {
      const release = makeHang()
      const { later, play } = yield* openBucket({
        row: Array.from({ length: 700 }, (_, index) => ObjectRow(`${String(index).padStart(3, "0")}.txt`, index)),
        change: (client) =>
          Layer.mergeAll(
            FinderRpc.toLayerHandler("SelectionFreeze", (request) =>
              Effect.delay(Effect.orDie(client.SelectionFreeze(request)), "1 second")
            ),
            FinderRpc.toLayerHandler("SelectionRelease", () => release.hang)
          )
      })
      const all = play.press("a", { code: "KeyA", meta: true })
      yield* play.click(row("000.txt"))
      yield* all
      yield* play.click(row("001.txt"))
      yield* all
      yield* later("1 second")
      expect(release).toMatchObject({ asked: 1, open: 1 })
      // Two seconds are all that an unwanted freeze gets, with its release. The next one takes a second.
      yield* later("1 second")
      expect(release.open).toBe(0)
      yield* later("1 second")
      yield* play.expect(Locator.className("status-main")).toHaveText(/^700 loaded items selected/)
    })
  )

  it.effect("offers a download when there is nothing to preview, and describes folders", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("PreviewDescribe", (request) =>
            request.key === "b.txt"
              ? Effect.fail(new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "", status: null }))
              : Effect.map(Effect.orDie(client.PreviewDescribe(request)), (one) => ({ ...one, kind: PreviewKind.NONE }))
          )
      })
      const look = role("dialog", { name: /^Quick Look/ })
      yield* play.click(row("a.txt"))
      yield* play.focus(files)
      yield* play.press(" ")
      yield* play.expect(look).toHaveText(/No preview.*Download it/)
      yield* play.press("ArrowDown")
      yield* play.expect(look).toHaveText(/provider cannot be reached/)
      yield* play.press("Home")
      yield* play.expect(look).toHaveText(/tripFolder/)
      yield* play.click(role("button", { name: "Close Quick Look" }))
      yield* play.press("i", { code: "KeyI", meta: true })
      yield* later("1 second")
      yield* play.expect(role("dialog")).toHaveText(/trip Info.*Folder/)
    })
  )

  it.effect("lists the items a job left behind, and resumes or cancels others", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket({
        change: () =>
          FinderRpc.toLayerHandler("JobReport", () =>
            Effect.succeed({
              total: 3,
              item: [{ item: 0, name: "x.jpg", outcome: ItemOutcome.FAILED, detail: "Refused." }]
            })
          )
      })
      yield* memory.plantJob(failed)
      yield* memory.plantJob({
        ...waiting,
        state: JobState.INTERRUPTED,
        conflict: null,
        action: [JobAction.RESUME, JobAction.CANCEL]
      })
      yield* TestHost.settle
      yield* play.click(role("button", { name: /^Activity/ }))
      yield* play.click(role("button", { name: "Details" }))
      yield* play.expect(role("list", { name: "Items that need attention" })).toHaveText(/x\.jpg.*Refused.*2 more/)
      yield* play.click(role("button", { name: "Resume" }))
      expect(yield* memory.call).toContain("JobResume")
    })
  )

  it.effect("says when the server is away and tries again on request", () =>
    Effect.gen(function* () {
      const { play } = yield* open({ answer: { session: Effect.fail(away) } })
      yield* play.expect(role("alert")).toHaveText(/did not answer/)
      yield* play.click(role("button", { name: "Try Again" }))
      yield* play.expect(role("heading", { level: 1 })).toHaveText(/cannot be reached/)
    })
  )

  it.effect("says why signing in could not be tried", () =>
    Effect.gen(function* () {
      const { play } = yield* open({ password: "open sesame", answer: { login: () => Effect.fail(away) } })
      yield* play.fire(Locator.tag("form"), "submit", { fields: { password: "open sesame" } })
      yield* play.expect(role("alert")).toHaveText("No route.")
    })
  )

  it.effect("says why the remotes or the jobs cannot be shown", () =>
    Effect.gen(function* () {
      const broken = new StateError({ reason: StateReason.READ, detail: "The data directory cannot be read." })
      const { play } = yield* open({
        change: () =>
          Layer.merge(
            FinderRpc.toLayerHandler("RemoteList", () => Effect.fail(broken)),
            FinderRpc.toLayerHandler("JobFeed", () => Stream.fail(broken))
          )
      })
      yield* play.expect(role("navigation", { name: "Remotes" })).toHaveText(/data directory cannot be read/)
      yield* play.expect(Locator.className("toast")).toHaveText(/Jobs cannot be shown/)
    })
  )

  it.effect("tells what a folder and an object really are in Get Info", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket({
        change: (client) =>
          FinderRpc.toLayerHandler("ObjectStat", (request) =>
            request.key === "b.txt"
              ? Effect.fail(new ObjectNotFound({ key: request.key }))
              : Effect.map(Effect.orDie(client.ObjectStat(request)), (found) =>
                  found._tag === "Folder"
                    ? { ...found, marker: false }
                    : { ...found, storageClass: "GLACIER", metadata: { owner: "h" }, race: false }
                )
          )
      })
      const info = role("dialog")
      yield* play.click(row("trip"))
      yield* play.click(role("button", { name: "Get Info" }))
      yield* later("1 second")
      yield* play.expect(info).toHaveText(/disappears when its last file is removed/)
      // The panel stays and follows the selection.
      yield* play.click(row("a.txt"))
      yield* later("1 second")
      yield* play.expect(info).toHaveText(/GLACIER.*owner/)
      yield* play.click(row("b.txt"))
      yield* later("1 second")
      yield* play.expect(role("alert")).toExist()
      yield* play.press("a", { code: "KeyA", meta: true })
      yield* play.expect(info).toHaveText(/Selected3 items.*Folders1.*without what is in the folders/)
      yield* play.click(role("rowgroup"))
      yield* play.expect(info).toHaveText(/photo Info.*Bucket/)
      yield* play.click(role("button", { name: "Get Info" }))
      yield* play.expect(info).toBeAbsent()
    })
  )

  it.effect("closes Quick Look, the sidebar and the search with one key or click", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const look = role("dialog", { name: /^Quick Look/ })
      yield* play.click(row("a.txt"))
      yield* play.focus(files)
      yield* play.press(" ")
      yield* play.keydown(role("button", { name: "Close Quick Look" }), "Escape")
      yield* play.expect(look).toBeAbsent()

      yield* TestMediaQueries.set("(max-width: 720px)", true)
      yield* TestHost.settle
      yield* play.click(role("button", { name: "Sidebar" }))
      yield* play.click(Locator.className("scrim"))
      yield* play.expect(role("navigation", { name: "Remotes" })).toBeAbsent()
    })
  )

  it.effect("groups and sorts from the toolbar, with a header above each group", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const head = Locator.className("group-head")
      yield* play.click(role("button", { name: "Group By" }))
      yield* play.expect(role("menuitemradio", { name: "None" })).toHaveAttribute("aria-checked", "true")
      yield* play.click(role("menuitemradio", { name: "Kind" }))
      yield* play.expect(head).toHaveCount(2)
      yield* play.expect(files).toHaveText(/Folders.*trip.*Documents.*a\.txt.*b\.txt/)
      yield* choose(play, "Sort By", "Size")
      yield* choose(play, "Sort By", "Ascending")
      yield* play.expect(files).toHaveText(/Folders.*trip.*Documents.*b\.txt.*a\.txt/)
      yield* play.expect(role("columnheader", { name: /Size/ })).toHaveAttribute("aria-sort", "ascending")
      for (const view of ["as Icons", "as Columns"]) {
        yield* choose(play, "View", view)
        yield* play.expect(head).toHaveCount(2)
      }
      yield* choose(play, "View", "as Gallery")
      yield* play.expect(Locator.className("strip-head")).toHaveCount(2)
      yield* choose(play, "Group By", "None")
      yield* play.expect(Locator.className("strip-head")).toHaveCount(0)
    })
  )

  it.effect("offers grouping, sorting and the view options on the empty space only", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const space = role("rowgroup")
      yield* play.fire(space, "mousedown", { button: 2 })
      yield* play.fire(files, "contextmenu")
      yield* play.expect(role("menuitem", { name: /New Folder/ })).toExist()
      yield* play.keydown(role("menuitem", { name: /Group By/ }), "ArrowRight")
      yield* play.click(role("menuitemradio", { name: "Kind" }))
      yield* play.expect(role("menu")).toBeAbsent()
      yield* play.expect(files).toHaveText(/Folders.*trip/)

      yield* play.fire(files, "contextmenu")
      yield* play.click(role("menuitem", { name: /Show View Options/ }))
      const option = role("dialog", { name: "View Options" })
      yield* play.expect(option).toExist()
      // Icons have a size, and a list has none.
      yield* play.expect(HtmlLocator.label("Icon Size:")).toBeAbsent()
      yield* choose(play, "View", "as Icons")
      yield* play.change(HtmlLocator.label("Icon Size:"), "large")
      yield* play.expect(HtmlLocator.label("Icon Size:")).toHaveValue("large")
      yield* play.expect(files).toHaveText(/a\.txt12 bytes/)
      yield* play.change(HtmlLocator.label("Show item info"), { checked: false })
      yield* play.expect(files).toHaveText(/a\.txt(?!12)/)
      yield* play.change(HtmlLocator.label("Group By:"), "none")
      yield* play.expect(Locator.className("group-head")).toHaveCount(0)
      yield* play.press("j", { code: "KeyJ", meta: true })
      yield* play.expect(option).toBeAbsent()

      yield* play.click(role("option", { name: /a\.txt/ }))
      yield* play.fire(files, "contextmenu")
      yield* play.expect(role("menuitem", { name: /Rename/ })).toExist()
      yield* play.expect(role("menuitem", { name: /Group By/ })).toBeAbsent()
    })
  )

  it.effect("shows the selected item large in the gallery, and loads only what is small", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openBucket({
        look: { view: ViewMode.GALLERY },
        change: (client) =>
          FinderRpc.toLayerHandler("PreviewDescribe", (request) =>
            Effect.map(Effect.orDie(client.PreviewDescribe(request)), (one) =>
              request.key === "b.txt" ? { ...one, kind: PreviewKind.PDF, automatic: false } : one
            )
          )
      })
      const large = role("group", { name: "Preview" })
      yield* play.expect(large).toHaveText(/Select an item/)
      yield* play.click(role("option", { name: /a\.txt/ }))
      yield* play.expect(large).toHaveText(/^a\.txt/)
      yield* later("1 second")
      yield* play.expect(large).toHaveText(/hello world.*a\.txt/)
      yield* play.press("ArrowRight")
      yield* later("1 second")
      yield* play.expect(large).toHaveText(/Quick Look opens this file/)
      yield* play.click(Locator.inside(large, role("button", { name: "Quick Look" })))
      yield* play.expect(role("dialog", { name: "Quick Look: b.txt" })).toExist()
      yield* play.press("a", { code: "KeyA", meta: true })
      yield* play.expect(large).toHaveText("3 items selected")
      yield* play.click(role("option", { name: /trip/ }))
      yield* play.click(Locator.inside(large, role("button", { name: "Open" })))
      yield* play.expect(title).toHaveText("trip")
    })
  )

  it.effect("puts as many icons in a line as fit, and starts a line at each group", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({ look: { view: ViewMode.ICON, group: GroupField.KIND } })
      const line = Locator.className("line")
      yield* play.expect(line).toHaveCount(3)
      yield* play.mounted(WatchSize, { width: 400, height: 300 })
      yield* play.expect(line).toHaveCount(2)
      yield* play.click(role("option", { name: /trip/ }))
      yield* play.press("ArrowDown")
      yield* play.expect(chosen).toHaveText(/a\.txt/)
      yield* play.press("ArrowRight")
      yield* play.expect(chosen).toHaveText(/b\.txt/)
    })
  )

  it.effect("copies the row under the pointer while Option is down, and not an older selection", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      yield* play.click(row("a.txt"))
      const data = yield* lift(play, row("b.txt"), { alt: true })
      yield* play.mounted(WatchCopy, true)
      yield* play.drop(row("trip"), { data })
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/Cop(y|ied).*b\.txt/)
      yield* play.expect(role("complementary", { name: "Activity" })).toHaveText(/^(?!.*a\.txt)/)
    })
  )

  it.effect("ignores a release, a double click and a drag that land on another row than the one pressed", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      const a = play.root.query(row("a.txt"))
      yield* play.click(row("a.txt"))
      yield* play.fire(row("a.txt"), "mousedown", pointer)
      // A row comes in above, and each one below it moves down under the pointer.
      yield* memory.fill([...sample, ObjectRow("a.jpg", 1)])
      yield* play.press("r", { code: "KeyR", meta: true })
      yield* play.expect(row("a.jpg")).toExist()
      expect(play.root.query(row("a.txt"))).toBe(a)
      yield* play.fire(row("a.jpg"), "click", pointer)
      yield* play.expect(chosen).toHaveText(/a\.txt/)
      yield* play.fire(row("a.jpg"), "dblclick", pointer)
      yield* play.expect(role("dialog")).toBeAbsent()
      // Released between two rows, the click goes to what is around both.
      yield* play.fire(row("a.txt"), "mousedown", pointer)
      yield* play.fire(Locator.className("viewport"), "click", pointer)
      yield* play.expect(chosen).toHaveText(/a\.txt/)
      yield* play.fire(row("a.txt"), "mousedown", pointer)
      yield* play.fire(row("a.jpg"), "dragstart", {})
      yield* play.expect(chosen).toHaveText(/a\.txt/)
      const node = play.root.query(row("trip"))
      expect(node?._tag === "Element" && node.eventOptions["drop"]).toMatchObject({ accepts: ["Files"] })
      yield* twice(play, row("a.txt"))
      yield* play.expect(role("dialog", { name: "Quick Look: a.txt" })).toExist()
    })
  )

  it.effect("leaves plain keys to a button in the file area, and takes them when the files have the focus", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const settled = Effect.gen(function* () {
        yield* play.expect(HtmlLocator.label("New name for a.txt")).toBeAbsent()
        yield* play.expect(role("dialog")).toBeAbsent()
        yield* play.expect(chosen).toHaveText(/a\.txt/)
      })
      const everyButton = Effect.fnUntraced(function* (least: number) {
        const button = Locator.inside(files, Locator.tag("button"))
        const { length } = play.root.all(button)
        expect(length).toBeGreaterThanOrEqual(least)
        for (let at = 0; at < length; at++) {
          yield* play.focus(Locator.make("one button", (root) => Locator.all(root, button).slice(at, at + 1)))
          for (const key of ["Enter", " ", "ArrowDown", "b"]) {
            yield* play.press(key)
            yield* play.expectIgnored()
          }
        }
        yield* settled
      })
      yield* play.click(row("a.txt"))
      yield* everyButton(4)
      yield* choose(play, "View", "as Columns")
      yield* everyButton(1)
      yield* choose(play, "View", "as Gallery")
      yield* play.expect(role("group", { name: "Preview" })).toExist()
      yield* play.focus(files)
      yield* play.press("Enter")
      yield* play.expect(HtmlLocator.label("New name for a.txt")).toExist()
    })
  )

  it.effect("takes rows only where they may go, and only from a drag of this window", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket()
      const accepts = (locator: Locator.Locator) => {
        const node = play.root.query(locator)
        return node?._tag === "Element" ? node.eventOptions["drop"] : undefined
      }
      const path = Locator.inside(role("navigation", { name: "Path" }), role("button", { name: SampleBucket }))
      expect([accepts(row("trip")), accepts(path)]).toMatchObject([{ accepts: ["Files"] }, { accepts: [] }])
      yield* lift(play, row("a.txt"))
      expect([accepts(row("trip")), accepts(path)]).toMatchObject([{ accepts: [DragType, "Files"] }, { accepts: [] }])
      yield* play.fire(row("a.txt"), "dragend", { dropped: false })
      expect(accepts(row("trip"))).toMatchObject({ accepts: ["Files"] })
      yield* lift(play, row("trip"))
      expect(accepts(row("trip"))).toMatchObject({ accepts: ["Files"] })
    })
  )

  it.effect("ends the columns with the selected file, unless that is turned off", () =>
    Effect.gen(function* () {
      const { play } = yield* openBucket({ look: { view: ViewMode.COLUMN } })
      const detail = role("group", { name: "Details" })
      yield* play.click(role("option", { name: /a\.txt/ }))
      yield* play.expect(detail).toHaveText(/a\.txt.*12 bytes/)
      yield* play.press("j", { code: "KeyJ", meta: true })
      yield* play.change(HtmlLocator.label("Show details column"), { checked: false })
      yield* play.expect(detail).toBeAbsent()
    })
  )

  it.effect("reads the column again that could not be read", () =>
    Effect.gen(function* () {
      let broken = true
      const { play } = yield* openBucket({
        look: { view: ViewMode.COLUMN },
        change: (client) =>
          FinderRpc.toLayerHandler("ListingOpen", (request) =>
            broken && request.target._tag === "Folder" && request.target.location.prefix === "trip/"
              ? Effect.fail(new ProviderError({ reason: ProviderReason.UNREACHABLE, detail: "", status: null }))
              : Effect.orDie(client.ListingOpen(request))
          )
      })
      yield* play.click(role("option", { name: /trip/ }))
      yield* play.expect(role("alert")).toHaveText(/cannot be opened/)
      broken = false
      yield* play.click(role("button", { name: "Try Again" }))
      yield* play.expect(role("option", { name: /sun\.jpg/ })).toExist()
      yield* play.expect(role("alert")).toBeAbsent()
    })
  )

  it.effect("takes a new name when the user clicks elsewhere", () =>
    Effect.gen(function* () {
      const { memory, play } = yield* openBucket()
      yield* play.click(row("a.txt"))
      yield* play.press("Enter")
      yield* play.type(HtmlLocator.label("New name for a.txt"), "c.txt")
      yield* play.click(row("b.txt"))
      expect(yield* memory.call).toContain("JobPlan")
      yield* play.expect(HtmlLocator.label("New name for a.txt")).toBeAbsent()
    })
  )
})

test("a file that changes while it is shown", (it) => {
  const look = role("dialog", { name: /^Quick Look/ })
  /** Another program writes the file `write` times: each time after it was described and before it is read. */
  const openChanging = Effect.fnUntraced(function* (
    write: number,
    setup: Pick<Setup, "look"> & { readonly kind?: PreviewKind } = {}
  ) {
    let now = 1
    let left = write
    const asked: Array<string | null> = []
    const described: string[] = []
    const change = () => {
      if (left === 0) return
      left--
      now++
    }
    const window = yield* openBucket({
      ...setup,
      read: (version) => {
        asked.push(version)
        change()
        return version === `v${now}` ? new Response(`text ${now}`) : new Response(null, { status: 409 })
      },
      change: (client) =>
        FinderRpc.toLayerHandler("PreviewDescribe", (request) =>
          Effect.map(Effect.orDie(client.PreviewDescribe(request)), (one) => {
            described.push(`v${now}`)
            return { ...one, kind: setup.kind ?? one.kind, version: `v${now}` }
          })
        )
    })
    yield* window.play.click(role(setup.look ? "option" : "row", { name: /^a\.txt/ }))
    if (!setup.look) {
      yield* window.play.focus(files)
      yield* window.play.press(" ")
    }
    yield* window.later("1 second")
    return { ...window, asked, change, described }
  })

  it.effect("is described again and shown as it is now", () =>
    Effect.gen(function* () {
      const { asked, play } = yield* openChanging(1)
      yield* play.expect(look).toHaveText(/text 2/)
      expect(asked).toEqual(["v1", "v2"])
    })
  )

  it.effect("is loaded twice at most, then the panel says that it changed, and a new look tries again", () =>
    Effect.gen(function* () {
      const { asked, later, play } = yield* openChanging(2)
      yield* play.expect(look).toHaveText(/changed while it was opened/)
      yield* later("1 minute")
      expect(asked).toEqual(["v1", "v2"])
      yield* play.press(" ")
      yield* play.expect(look).toBeAbsent()
      yield* play.press(" ")
      yield* later("1 second")
      yield* play.expect(look).toHaveText(/text 3/)
    })
  )

  it.effect("is followed in the gallery too", () =>
    Effect.gen(function* () {
      const large = role("group", { name: "Preview" })
      const one = yield* openChanging(1, { look: { view: ViewMode.GALLERY } })
      yield* one.play.expect(large).toHaveText(/text 2/)
      const two = yield* openChanging(2, { look: { view: ViewMode.GALLERY } })
      yield* two.play.expect(large).toHaveText(/changed while it was opened/)
    })
  )

  it.effect.each([
    [PreviewKind.IMAGE, "img"],
    [PreviewKind.VIDEO, "video"],
    [PreviewKind.AUDIO, "audio"]
  ] as const)("is noticed when the page itself loads the %s", ([kind, tag]) =>
    Effect.gen(function* () {
      const { change, described, later, play } = yield* openChanging(2, { kind })
      const part = Locator.tag(tag)
      yield* play.expect(part).toHaveAttribute("src", /version=v1/)
      change()
      yield* play.fire(part, "error")
      yield* later("1 second")
      yield* play.expect(part).toHaveAttribute("src", /version=v2/)
      change()
      yield* play.fire(part, "error")
      yield* later("1 second")
      yield* play.expect(part).toBeAbsent()
      yield* play.expect(look).toHaveText(/changed while it was opened/)
      expect(described[0]).toBe("v1")
    })
  )

  it.effect("is not blamed for an image that cannot be drawn", () =>
    Effect.gen(function* () {
      const { later, play } = yield* openChanging(0, { kind: PreviewKind.IMAGE })
      yield* play.fire(Locator.tag("img"), "error")
      yield* later("1 second")
      yield* play.expect(look).toHaveText(/could not be loaded/)
    })
  )

  it.effect("is looked for after a PDF was loaded, because its frame does not tell", () =>
    Effect.gen(function* () {
      const { change, described, later, play } = yield* openChanging(1, { kind: PreviewKind.PDF })
      const part = Locator.tag("iframe")
      yield* play.fire(part, "load")
      yield* later("1 second")
      yield* play.expect(part).toHaveAttribute("src", /version=v1/)
      expect(described).toEqual(["v1", "v1"])
      change()
      yield* play.fire(part, "load")
      yield* later("1 second")
      yield* play.expect(part).toHaveAttribute("src", /version=v2/)
    })
  )
})

const page = { build: "0123456789abcdef", script: "http://nas.local:8080/main.js" }
const at = (column: number) =>
  Object.assign(new RangeError("a"), { stack: `RangeError: a\n    at a (${page.script}:1:${column})` })

/** The page, and a server that hears it unless `mute`. */
const watched = Effect.gen(function* () {
  const context = yield* Layer.build(FinderMemoryLayer)
  const socket = { open: 0, opened: 0, mute: false }
  const close = () => Effect.sync(() => socket.open--)
  const own = Layer.effect(
    FinderClient,
    Effect.acquireRelease(
      Effect.suspend(() => {
        socket.open++
        socket.opened++
        return socket.mute
          ? Effect.onInterrupt(Effect.never, close)
          : Effect.succeed(Context.get(context, FinderClient))
      }),
      close,
      { interruptible: true }
    )
  )
  const { note } = yield* Layer.build(
    WatchFaultLayer.pipe(Layer.provide(FaultRepositoryFrom(own)), Layer.provideMerge(FaultFrom(page)))
  ).pipe(Effect.map(Context.get(Fault)))
  const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true })
  return { memory: Context.get(context, FinderMemory), note, settle, socket }
})

it.effect("tells of each defect once, over a connection of its own, and never too often", () =>
  Effect.gen(function* () {
    const { memory, note, settle, socket } = yield* watched
    yield* settle
    expect(socket.opened).toBe(0)
    note("nothing")
    for (let turn = 0; turn < 3; turn++) note(at(20))
    yield* settle
    expect(yield* memory.fault).toEqual([{ build: page.build, type: "RangeError", place: [{ line: 1, column: 20 }] }])
    expect(socket).toMatchObject({ open: 0, opened: 1 })
    for (let column = 100; column < 120; column++) {
      note(at(column))
      yield* settle
    }
    expect(yield* memory.fault).toHaveLength(5)
    expect(socket).toMatchObject({ open: 0, opened: 5 })
  })
)

it.effect("lets no defect wait for another, and gives up on a server that does not answer", () =>
  Effect.gen(function* () {
    const { memory, note, settle, socket } = yield* watched
    socket.mute = true
    note(at(1))
    yield* settle
    socket.mute = false
    note(at(2))
    yield* settle
    expect(yield* memory.fault).toMatchObject([{ place: [{ line: 1, column: 2 }] }])
    expect(socket).toEqual({ open: 1, opened: 2, mute: false })
    yield* TestClock.adjust("4 seconds")
    yield* settle
    expect(socket).toMatchObject({ open: 0, opened: 2 })
  })
)
