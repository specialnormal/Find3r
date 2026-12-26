import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import {
  Cause,
  Context,
  Data,
  Effect,
  Exit,
  Latch,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
  SubscriptionRef
} from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"
import { Virtualizer } from "effect/ui"
import {
  HtmlLocator,
  HtmlPlay,
  TestFiles,
  TestGlobalEvents,
  TestHtmlHost,
  TestMediaQueries
} from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import { afterAll, vi } from "vitest"

import section from "@/app/parity/section.json"
import { WatchCopy } from "@/app/web/controller/workspace.controller"
import { Assemble } from "@/app/web/main"
import { Connection } from "@/client/adapter/connection.adapter"
import { ContentMemoryFrom } from "@/client/adapter/content.memory.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import { FinderMemory, type FinderMemoryHandlerLayer, FinderMemoryLayer } from "@/client/adapter/finder.memory.adapter"
import { StoreName } from "@/client/config/finder.config"
import { IconBox } from "@/client/config/grid.config"
import { GroupText, OrderText, PickMenu, PickMenuText, SortText, ViewText } from "@/client/config/menu.config"
import { PolicyText } from "@/client/usecase/job.usecase"
import { CellAt, HeaderOf, SectionOf, VisibleOf } from "@/client/usecase/section.usecase"
import { LostText } from "@/client/usecase/status.usecase"
import { Platform } from "@/shared/config/feature.config"
import { JobAction, JobState } from "@/shared/config/job.config"
import { ListingLimit, GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { RemoteState } from "@/shared/config/remote.config"
import { SettingText } from "@/shared/config/setting.config"
import { ConflictPolicy, ContentMode } from "@/shared/config/transfer.config"
import { FinderRpc, SessionGuard, WebRpc } from "@/shared/dto/finder.dto"
import type { Job, JobRequest, JobSource } from "@/shared/dto/job.dto"
import { DisplayKey, EntryName, type ObjectKey } from "@/shared/dto/key.dto"
import type { Location } from "@/shared/dto/object.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import {
  Act,
  Choice,
  Command,
  Dialog,
  Field,
  Hold,
  Key,
  Note,
  ParityEnvironment,
  ParityFile,
  ParityFolder,
  Report,
  Route,
  ScenarioFile,
  Spot,
  World,
  type Gesture,
  type Line,
  type Observation,
  type Scenario
} from "./parity"

it.each(section.vector)(
  "places rows and headers of $name",
  ({ cell, group, header, lane, line, rowCount, visible }) => {
    const own = SectionOf({ lane, rowCount, group })
    expect(own.line).toBe(line)
    expect(HeaderOf(own)).toEqual(header)
    for (const { offset, ...place } of cell) expect(CellAt(own, offset)).toEqual(place)
    for (const { end, first, last, start } of visible) expect(VisibleOf(own, first, last)).toEqual({ start, end })
  }
)

// The rest of this file is the web player. `app/parity/README.md` says what one does.

// Addresses are relative to the page, which Node does not have. The keys are those of a Mac.
vi.stubGlobal("location", new URL("http://find3r.test/"))
vi.stubGlobal("navigator", { userAgent: "Macintosh; Intel Mac OS X" })

const { label, role } = HtmlLocator
const { all, className, elements, inside, tag, textOf } = Locator
type Node = Locator.Node

/** The person finds no such control, or finds it disabled. */
class Missing extends Data.TaggedError("Missing")<{ readonly what: string }> {}

const find = <A extends string>(every: Readonly<Record<string, A>>, text: string | undefined) =>
  Object.values(every).find((one) => one === text)
/** The value whose text is on the screen. */
const valueOf = <A extends string>(text: Readonly<Record<A, string>>, every: Readonly<Record<string, A>>, on: string) =>
  Object.values(every).find((one) => text[one] === on)

// ---- What is on the screen

type Seen<Part extends keyof Observation> = Exclude<Observation[Part], undefined>

const first = (root: Node, locator: Locator.Locator): Node | undefined => all(root, locator)[0]
const textIn = (root: Node, locator: Locator.Locator) => {
  const node = first(root, locator)
  return node ? textOf(node) : null
}
const valueIn = (root: Node, locator: Locator.Locator) => {
  const node = first(root, locator)
  return node ? (HtmlLocator.value(node) ?? null) : null
}
const has = (node: Node, name: string) => (node.attrs?.["class"] ?? "").split(/\s+/).includes(name)

const files = className("files")
const viewport = className("viewport")
const sheet = Locator.and(className("dialog"), role("dialog"))
const look = className("look")
const option = className("option-panel")
const panel = className("panel")
const renaming = className("rename-field")

/** A row's name as it is written, or being written. */
const nameOf = (row: Node) =>
  textIn(row, className("name")) ?? textIn(row, className("caption-text")) ?? valueIn(row, renaming) ?? ""
const rowIn = (root: Node) => all(root, className("row")).filter((node) => !has(node, "waiting"))
const lineIn = (pane: Node): ReadonlyArray<Line> =>
  elements(pane).flatMap((node): ReadonlyArray<Line> => {
    if (has(node, "group-head") || has(node, "strip-head")) return [{ header: textOf(node) }]
    return has(node, "row") && !has(node, "waiting") ? [{ row: nameOf(node) }] : []
  })
/** The column that has the keyboard, in column view. */
const activeColumn = Locator.and(className("column"), className("active"))

/** What a toolbar menu is set to, which its button tells. */
const pickedIn = (root: Node, menu: PickMenu) => {
  const button = first(root, role("button", { name: PickMenuText[menu] }))
  return (button?.attrs?.["title"] ?? "").replace(`${PickMenuText[menu]}: `, "").split(", ")
}

const element = [
  [className("look-text"), PreviewKind.TEXT],
  [className("look-image"), PreviewKind.IMAGE],
  [className("look-pdf"), PreviewKind.PDF],
  [tag("audio"), PreviewKind.AUDIO],
  [tag("video"), PreviewKind.VIDEO],
  // An icon says why there is nothing else. One without a reason is still waiting.
  [Locator.and(tag("p"), Locator.attr("role", "status")), PreviewKind.NONE]
] as const
const previewIn = (root: Node): Seen<"preview"> => {
  const area = first(root, look) ?? first(root, className("gallery"))
  if (!area) return null
  const name = textIn(area, tag("h2")) ?? textIn(area, inside(className("gallery-foot"), tag("strong")))
  const kind = element.find(([locator]) => first(area, locator))?.[1]
  if (name === null || !kind) return null
  return { name, kind, text: kind === PreviewKind.TEXT ? textIn(area, tag("pre")) : null }
}

const noteIn = (root: Node): ReadonlyArray<Note> => {
  // A notice that alerts or waits is about something else.
  const area = first(root, activeColumn) ?? first(root, files)
  const empty = area && all(area, className("notice")).some((node) => node.attrs?.["role"] === undefined)
  const lost = first(root, className("lost"))
  const says = (text: RegExp) => all(root, className("later")).some((node) => text.test(textOf(node)))
  return [
    ...(empty ? [Note.EMPTY] : []),
    ...(first(root, className("tag")) ? [Note.PARTIAL] : []),
    ...(says(/^Groups appear/) ? [Note.GROUP_LATER] : []),
    ...(first(root, className("offline")) ? [Note.AWAY] : []),
    ...(lost && textOf(lost) === LostText.CHECK.short ? [Note.UNSURE] : [])
  ]
}

const dialogIn = (root: Node): Dialog | null => {
  const open = first(root, sheet)
  if (open) {
    if (first(open, className("remote-form"))) return Dialog.REMOTE
    if (first(open, className("setting"))) return Dialog.SETTING
    if (first(open, tag("form"))) return Dialog.NEW_FOLDER
    if (first(open, className("conflict"))) return Dialog.CONFLICT
    return textIn(open, className("alert-title"))?.startsWith("Remove ") ? Dialog.REMOTE_REMOVE : Dialog.PLAN
  }
  if (first(root, look)) return Dialog.LOOK
  if (first(root, option)) return Dialog.VIEW_OPTION
  return first(root, inside(className("gate"), label("Password"))) ? Dialog.SIGN_IN : null
}

const sidebarIn = (root: Node): Seen<"sidebar"> => {
  const side = first(root, className("sidebar"))
  if (!side) return null
  const home = all(side, tag("li")).find((node) => first(node, className("remote")) && first(node, className("here")))
  return {
    remote: all(side, className("remote-name")).map(textOf),
    bucket: home ? all(home, className("bucket")).map(textOf) : []
  }
}

const actionText = {
  [JobAction.CANCEL]: "Cancel",
  [JobAction.RESUME]: "Resume",
  [JobAction.DISMISS]: "Dismiss",
  [JobAction.RESELECT]: "Choose File Again…",
  [JobAction.RESOLVE]: PolicyText[ConflictPolicy.REPLACE]
} as const satisfies Record<JobAction, string>
const jobIn = (root: Node): Seen<"job"> => {
  const open = first(root, panel)
  if (!open) return null
  return all(open, className("task")).map((task) => {
    const [, verb = "", name = ""] = /^(\S+) (.+?)(?: to \S+)?$/.exec(textIn(task, className("task-title")) ?? "") ?? []
    const said = textIn(task, className("task-line")) ?? ""
    const action = Object.values(JobAction).filter((one) => first(task, role("button", { name: actionText[one] })))
    const state = has(task, "failed")
      ? JobState.FAILED
      : verb.endsWith("ing")
        ? action.includes(JobAction.RESOLVE)
          ? JobState.WAITING
          : said.startsWith("Canceled")
            ? JobState.CANCELED
            : action.includes(JobAction.CANCEL)
              ? JobState.RUNNING
              : JobState.INTERRUPTED
        : JobState.SUCCEEDED
    return { label: name, state, action }
  })
}

/** Everything that can be seen, except what reached the server. */
const seeIn = (root: Node): Observation => {
  const area = first(root, files)
  const pane = area ? all(area, viewport) : []
  const row = area ? rowIn(area) : []
  const [sorted = "", order = ""] = pickedIn(root, PickMenu.SORT)
  const [grouped = ""] = pickedIn(root, PickMenu.GROUP)
  const view = find(
    ViewMode,
    Object.values(ViewMode).find((one) => area && has(area, one))
  )
  const field = valueOf(SortText, SortField, sorted)
  const direction = valueOf(OrderText, SortOrder, order)
  const group = valueOf(GroupText, GroupField, grouped)
  const art = first(root, className("files-frame"))?.attrs?.["style"] ?? ""
  const iconSize = Object.values(IconSize).find((one) => art.includes(`--art:${IconBox[one].art}px`))
  const info = all(root, className("info-panel")).find((node) => !has(node, "option-panel"))
  const report = first(root, className("report"))
  return {
    ...(view ? { view } : {}),
    ...(field && direction ? { sort: { field, order: direction } } : {}),
    ...(group ? { group } : {}),
    ...(iconSize ? { iconSize } : {}),
    place: [
      ...all(root, className("path-home")).map(textOf),
      ...all(root, inside(className("path"), role("button"))).map(textOf)
    ],
    pane: pane.map(lineIn),
    active: Math.max(
      area ? all(area, inside(files, className("column"))).findIndex((node) => has(node, "active")) : 0,
      0
    ),
    selection: row.filter((node) => node.attrs?.["aria-selected"] === "true").map(nameOf),
    itemInfo: row.filter((node) => first(node, className("fact"))).map(nameOf),
    detail: textIn(root, inside(role("group", { name: "Details" }), className("summary-name"))),
    info: info ? (textIn(info, tag("h2")) ?? "").replace(/ Info$/, "") : null,
    preview: previewIn(root),
    note: noteIn(root),
    dialog: dialogIn(root),
    rename: valueIn(root, renaming),
    sidebar: sidebarIn(root),
    job: jobIn(root),
    report: report ? all(report, className("report-name")).map(textOf) : null
  }
}

// ---- The pretend server, which notes what reaches it

type Client = typeof FinderClient.Service
type Told = NonNullable<Observation["done"]>[number]

const pathOf = ({ bucket, prefix }: Pick<Location, "bucket" | "prefix">) => `${bucket}/${DisplayKey(prefix)}`

const makeServer = Effect.fnUntraced(function* (world: World, { start }: Scenario) {
  const told: Told[] = []
  const opened = new Map<string, string>()
  const frozen = new Map<string, ReadonlyArray<ObjectKey>>()
  const planned = new Map<string, JobRequest>()
  const begun = new Set<string>()
  /** Closed while a person ticks one item after the other faster than the server answers. */
  const arranging = yield* Latch.make(true)
  /** False while nobody says which of the selected rows are still there. */
  let checking = true
  let away = false

  const note = (act: Act, item: string | ReadonlyArray<string>, target: string | null = null) => {
    told.push({ act, item: typeof item === "string" ? [item] : item.toSorted(), target })
  }
  const itemOf = ({ bucket, selection }: JobSource) => {
    const key =
      selection._tag === "Pick"
        ? selection.key
        : (frozen.get(selection.manifestId) ?? []).filter((one) => !selection.except.includes(one))
    return key.map((one) => `${bucket}/${DisplayKey(one)}`)
  }
  const noteJob = (request: JobRequest) => {
    switch (request._tag) {
      case "Copy":
        return note(Act.COPY, itemOf(request.source), pathOf(request.target))
      case "Move":
        return note(Act.MOVE, itemOf(request.source), pathOf(request.target))
      case "Delete":
        return note(Act.DELETE, itemOf(request.source))
      case "Rename":
        return note(Act.RENAME, `${request.source.bucket}/${DisplayKey(request.source.key)}`, request.name)
    }
  }
  /** What the server would still know about an upload that broke off. */
  const requestOf = ({ jobId, label: name, size, target }: Job): UploadRequest | undefined => {
    const place = world.listing.find((one) => one.target._tag === "Folder" && pathOf(one.target.location) === target)
    return (
      place && {
        uploadId: jobId,
        location: place.target.location,
        folder: [],
        name: EntryName.make(name),
        size,
        contentType: "application/octet-stream",
        conflict: ConflictPolicy.ASK
      }
    )
  }

  /** The memory server answers. Nothing in the recorded world fails, so a failure is a mistake in this file. */
  const change = (memory: Client) => {
    const jobName = (jobId: string) =>
      Effect.map(Effect.orDie(memory.JobList()), (job) => job.find((one) => one.jobId === jobId)?.label ?? jobId)
    return Layer.mergeAll(
      FinderRpc.toLayerHandler("ListingOpen", (request) =>
        Effect.tap(Effect.orDie(memory.ListingOpen(request)), ({ listingId, target }) =>
          Effect.sync(() => opened.set(listingId, pathOf(target.location)))
        )
      ),
      FinderRpc.toLayerHandler("ListingArrange", (request) =>
        Effect.andThen(arranging.await, Effect.orDie(memory.ListingArrange(request)))
      ),
      FinderRpc.toLayerHandler("ListingCheck", (request) =>
        Effect.suspend(() => (checking ? Effect.orDie(memory.ListingCheck(request)) : Effect.never))
      ),
      FinderRpc.toLayerHandler("ListingRefresh", (request) => {
        // An app that looks again after it changed something was not asked to.
        if (told.length === 0) note(Act.RELOAD, opened.get(request.listingId) ?? "")
        return Effect.orDie(memory.ListingRefresh(request))
      }),
      FinderRpc.toLayerHandler("ListingMore", (request) => {
        note(Act.LOAD_MORE, opened.get(request.listingId) ?? "")
        return Effect.orDie(memory.ListingMore(request))
      }),
      FinderRpc.toLayerHandler("SelectionFreeze", (request) =>
        Effect.gen(function* () {
          const manifest = yield* memory.SelectionFreeze(request)
          const { count, listingId, revision, start } = manifest
          const limit = ListingLimit.WINDOW
          const offset = Array.from({ length: Math.ceil(count / limit) }, (_, at) => start + at * limit)
          const window = yield* Effect.forEach(offset, (from) =>
            memory.ListingWindow({ listingId, revision, offset: from, limit })
          )
          const key = window.flatMap(({ row }) => row.map((one) => one.key))
          frozen.set(manifest.manifestId, key.slice(0, count))
          return manifest
        }).pipe(Effect.orDie)
      ),
      FinderRpc.toLayerHandler("FolderCreate", (request) => {
        note(Act.NEW_FOLDER, `${pathOf(request.location)}${request.name}/`)
        return Effect.orDie(memory.FolderCreate(request))
      }),
      FinderRpc.toLayerHandler("JobPlan", (request) => {
        planned.set(request.jobId, request.request)
        return Stream.orDie(memory.JobPlan(request))
      }),
      FinderRpc.toLayerHandler("JobStart", (request) => {
        const plan = planned.get(request.jobId)
        if (plan && !begun.has(request.jobId)) noteJob(plan)
        begun.add(request.jobId)
        return Effect.orDie(memory.JobStart(request))
      }),
      FinderRpc.toLayerHandler("UploadStart", (request) => {
        const [folder] = request.folder
        if (!begun.has(request.uploadId))
          note(Act.UPLOAD, folder ? `${folder}/` : request.name, pathOf(request.location))
        begun.add(request.uploadId)
        return Effect.orDie(memory.UploadStart(request))
      }),
      FinderRpc.toLayerHandler("UploadDescribe", (request) => {
        const job = start.job.find(({ jobId }) => jobId === request.uploadId)
        const known = job && requestOf(job)
        return known ? Effect.succeed(known) : Effect.orDie(memory.UploadDescribe(request))
      }),
      FinderRpc.toLayerHandler("JobResolve", (request) =>
        Effect.gen(function* () {
          note(Act.RESOLVE, yield* jobName(request.jobId), request.resolution.choice)
          return yield* memory.JobResolve(request)
        }).pipe(Effect.orDie)
      ),
      FinderRpc.toLayerHandler("JobCancel", (request) =>
        Effect.gen(function* () {
          note(Act.CANCEL, yield* jobName(request.jobId))
          return yield* memory.JobCancel(request)
        }).pipe(Effect.orDie)
      ),
      FinderRpc.toLayerHandler("JobResume", (request) =>
        Effect.gen(function* () {
          note(Act.RESUME, yield* jobName(request.jobId))
          return yield* memory.JobResume(request)
        }).pipe(Effect.orDie)
      ),
      FinderRpc.toLayerHandler("JobDismiss", (request) =>
        Effect.gen(function* () {
          note(Act.DISMISS, yield* jobName(request.jobId))
          return yield* memory.JobDismiss(request)
        }).pipe(Effect.orDie)
      ),
      FinderRpc.toLayerHandler("RemoteConnect", (request) => {
        note(Act.REMOTE_SAVE, request.setting.name)
        return Effect.orDie(memory.RemoteConnect(request))
      }),
      FinderRpc.toLayerHandler("UpdateCheck", (request) => {
        // The daily look is nobody's wish of the moment.
        if (!request.due) note(Act.UPDATE_CHECK, [])
        return Effect.orDie(memory.UpdateCheck(request))
      }),
      FinderRpc.toLayerHandler("UpdateChoose", (request) => {
        note(Act.UPDATE_CHOOSE, [], request.automatic ? "on" : "off")
        return Effect.orDie(memory.UpdateChoose(request))
      }),
      FinderRpc.toLayerHandler("ReportChoose", (request) => {
        note(Act.REPORT_CHOOSE, [], request.enabled ? "on" : "off")
        return Effect.orDie(memory.ReportChoose(request))
      }),
      FinderRpc.toLayerHandler("CacheClear", () => {
        note(Act.CACHE_CLEAR, [])
        return Effect.orDie(memory.CacheClear())
      }),
      FinderRpc.toLayerHandler("RemoteRemove", (request) =>
        Effect.gen(function* () {
          const remote = (yield* memory.RemoteList()).find(({ id }) => id === request.remoteId)
          note(Act.REMOTE_REMOVE, remote?.state === RemoteState.READY ? remote.setting.name : request.remoteId)
          return yield* memory.RemoteRemove(request)
        }).pipe(Effect.orDie)
      )
    )
  }
  const finder = Layer.unwrap(
    Effect.gen(function* () {
      const handler = yield* Effect.context<Layer.Success<typeof FinderMemoryHandlerLayer>>()
      const memory = yield* FinderClient
      return Layer.effect(FinderClient, RpcTest.makeClient(WebRpc)).pipe(
        Layer.provide(Layer.succeed(SessionGuard, (effect) => effect)),
        Layer.provide(Layer.mergeAll(Layer.succeedContext(handler), change(memory)))
      )
    })
  ).pipe(Layer.provideMerge(FinderMemoryLayer))

  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        const found = world.object.find(({ key }) => key === url.searchParams.get("key"))
        const shown = found?.preview.version === url.searchParams.get("version")
        const answer =
          found?.text === undefined
            ? new Response(null, { status: 404 })
            : shown
              ? new Response(found.text)
              : new Response(null, { status: 409 })
        return HttpClientResponse.fromWeb(request, answer)
      })
    )
  )
  const connection = Layer.effect(
    Connection,
    Effect.map(SubscriptionRef.make({ online: true, epoch: 0 }), (state) => ({
      state,
      hurry: Effect.never,
      retry: Effect.suspend(() =>
        away ? Effect.void : SubscriptionRef.update(state, ({ epoch }) => ({ online: true, epoch: epoch + 1 }))
      )
    }))
  )
  const context = yield* Layer.build(Layer.mergeAll(finder, http, connection, ContentMemoryFrom(start.password)))
  const memory = Context.get(context, FinderMemory)
  const { state } = Context.get(context, Connection)
  yield* memory.follow(world)
  yield* Effect.forEach(start.job, memory.plantJob)
  return {
    outside: Layer.succeedContext(context),
    arrive: memory.arrive,
    arranging,
    check: (answer: boolean) => Effect.sync(() => (checking = answer)),
    note,
    /** What came in since the last time. */
    take: Effect.sync(() => told.splice(0)),
    lose: Effect.andThen(
      // Like the real one, it forgets everything it held for the connection.
      memory.expire,
      Effect.andThen(
        Effect.sync(() => (away = true)),
        SubscriptionRef.update(state, ({ epoch }) => ({ online: false, epoch }))
      )
    ),
    regain: Effect.sync(() => (away = false))
  }
})

// ---- What a person can use

/** The keys of each command, as the menus and the README of the project tell them. */
const keyOf: Partial<Record<Command, { readonly key: string; readonly code: string } & Held>> = {
  [Command.OPEN]: { key: "ArrowDown", code: "ArrowDown", meta: true },
  [Command.PARENT]: { key: "ArrowUp", code: "ArrowUp", meta: true },
  [Command.BACK]: { key: "[", code: "BracketLeft", meta: true },
  [Command.FORWARD]: { key: "]", code: "BracketRight", meta: true },
  [Command.RELOAD]: { key: "r", code: "KeyR", meta: true },
  [Command.VIEW_ICON]: { key: "1", code: "Digit1", meta: true },
  [Command.VIEW_LIST]: { key: "2", code: "Digit2", meta: true },
  [Command.VIEW_COLUMN]: { key: "3", code: "Digit3", meta: true },
  [Command.VIEW_GALLERY]: { key: "4", code: "Digit4", meta: true },
  [Command.VIEW_OPTION]: { key: "j", code: "KeyJ", meta: true },
  [Command.SEARCH]: { key: "f", code: "KeyF", meta: true },
  [Command.SELECT_ALL]: { key: "a", code: "KeyA", meta: true },
  [Command.NEW_FOLDER]: { key: "N", code: "KeyN", meta: true, shift: true },
  [Command.RENAME]: { key: "Enter", code: "Enter" },
  [Command.DELETE]: { key: "Backspace", code: "Backspace", meta: true },
  [Command.COPY]: { key: "c", code: "KeyC", meta: true },
  [Command.PASTE]: { key: "v", code: "KeyV", meta: true },
  [Command.MOVE]: { key: "v", code: "KeyV", meta: true, alt: true },
  [Command.LOOK]: { key: " ", code: "Space" },
  [Command.INFO]: { key: "i", code: "KeyI", meta: true }
}
interface Held {
  readonly shift?: boolean
  readonly alt?: boolean
  readonly meta?: boolean
}
const heldOf = (hold: ReadonlyArray<Hold> = []) => ({
  shift: hold.includes(Hold.SHIFT),
  meta: hold.includes(Hold.COMMAND),
  alt: hold.includes(Hold.OPTION)
})
const plainKey = {
  [Key.UP]: "ArrowUp",
  [Key.DOWN]: "ArrowDown",
  [Key.LEFT]: "ArrowLeft",
  [Key.RIGHT]: "ArrowRight",
  [Key.HOME]: "Home",
  [Key.END]: "End",
  [Key.ENTER]: "Enter",
  [Key.ESCAPE]: "Escape",
  [Key.SPACE]: " "
} as const satisfies Record<Key, string>

const button = (name: string | RegExp) => role("button", { name })
/** Buttons in sight, in the toolbar, the bars and the panels. */
const buttonOf: Partial<Record<Command, Locator.Locator>> = {
  [Command.BACK]: button("Back"),
  [Command.FORWARD]: button("Forward"),
  [Command.SIDEBAR]: button("Sidebar"),
  [Command.NEW_FOLDER]: button("New Folder"),
  [Command.UPLOAD]: button("Upload Files"),
  [Command.UPLOAD_FOLDER]: button(/^Upload Folder/),
  [Command.DOWNLOAD]: button("Download"),
  [Command.INFO]: button("Get Info"),
  [Command.DELETE]: button("Delete"),
  [Command.LOAD_MORE]: button("Load More"),
  [Command.RECONNECT]: button("Try Now"),
  [Command.CHECK_AGAIN]: button("Try Again"),
  [Command.SEARCH_PREFIX]: button("Names starting with"),
  [Command.JOB_PANEL]: button(/^Activity/),
  [Command.REMOTE_ADD]: button("Add remote"),
  [Command.SETTING]: button(SettingText.TITLE),
  [Command.UPDATE_CHECK]: inside(sheet, button(SettingText.CHECK)),
  [Command.UPDATE_DAILY]: inside(sheet, label(SettingText.DAILY)),
  [Command.REPORT_SEND]: inside(sheet, label(SettingText.SEND)),
  [Command.CACHE_CLEAR]: inside(sheet, button(SettingText.CLEAR)),
  [Command.OPEN_APP]: inside(look, button(/^Open/)),
  [Command.QUIT]: button(/^Quit/)
}
const viewOf: Partial<Record<Command, ViewMode>> = {
  [Command.VIEW_ICON]: ViewMode.ICON,
  [Command.VIEW_LIST]: ViewMode.LIST,
  [Command.VIEW_COLUMN]: ViewMode.COLUMN,
  [Command.VIEW_GALLERY]: ViewMode.GALLERY
}
/** Items of the menu of a row or of the empty space. */
const itemOf: Partial<Record<Command, RegExp>> = {
  [Command.OPEN]: /^Open/,
  [Command.LOOK]: /^Quick Look/,
  [Command.INFO]: /^Get Info/,
  [Command.RENAME]: /^Rename/,
  [Command.COPY]: /^Copy/,
  [Command.PASTE]: /^Paste/,
  [Command.MOVE]: /^Move Here/,
  [Command.DOWNLOAD]: /^Download/,
  [Command.DELETE]: /^Delete/,
  [Command.NEW_FOLDER]: /^New Folder/,
  [Command.UPLOAD]: /^Upload Files/,
  [Command.UPLOAD_FOLDER]: /^Upload Folder/,
  [Command.SELECT_ALL]: /^Select All/,
  [Command.RELOAD]: /^Refresh/,
  [Command.VIEW_OPTION]: /^Show View Options/
}
/** Items of the menu beside a remote. */
const remoteItemOf: Partial<Record<Command, RegExp>> = {
  [Command.OPEN_REMOTE]: /^Open/,
  [Command.RELOAD_BUCKET]: /^(Reload|Refresh)/,
  [Command.REMOTE_EDIT]: /^Edit/,
  [Command.REMOTE_REMOVE]: /^Remove/
}
const jobButtonOf: Partial<Record<Command, string>> = {
  [Command.JOB_DETAIL]: "Details",
  [Command.CANCEL]: "Cancel",
  [Command.RESUME]: "Resume",
  [Command.DISMISS]: "Dismiss",
  [Command.RESELECT]: "Choose File Again…"
}
const labelOf = {
  [Field.NAME]: "Name",
  [Field.FILTER]: "Search this folder",
  [Field.REGION]: "Region",
  [Field.ACCESS_KEY]: "Access key ID",
  [Field.SECRET_KEY]: "Secret access key",
  [Field.PASSWORD]: "Password"
} as const satisfies Record<Field, string>

/** The first of the elements that `locator` finds and `matches` accepts. */
const pickFirst = (what: string, locator: Locator.Locator, matches: (node: Node) => boolean = () => true) =>
  Locator.make(what, (root) =>
    all(root, locator)
      .filter((node) => matches(node))
      .slice(0, 1)
  )
const rowNamed = (name: string) =>
  pickFirst(`the row ${name}`, className("row"), (node) => !has(node, "waiting") && nameOf(node) === name)
const taskNamed = (name: string) =>
  pickFirst(`the job ${name}`, className("task"), (node) =>
    (textIn(node, className("task-title")) ?? "").includes(name)
  )
const columnNamed = (name: string) =>
  pickFirst(`the column ${name}`, inside(className("column"), viewport), (node) => node.attrs?.["aria-label"] === name)
/** The space after the rows. In columns, that of the column that has the keyboard. */
const space = Locator.make("the empty space", (root) => {
  const column = all(root, inside(activeColumn, viewport))
  return column.length > 0 ? column : all(root, inside(files, viewport))
})
const spotOf = ({ name, spot }: { readonly spot: Spot; readonly name: string }) =>
  ({
    [Spot.ROW]: rowNamed(name),
    [Spot.COLUMN]: columnNamed(name),
    [Spot.BUCKET]: inside(className("bucket-list"), button(name)),
    [Spot.STEP]: inside(className("path"), button(name))
  })[spot]

const isOff = (node: Node) => node.attrs?.["disabled"] !== undefined || node.attrs?.["aria-disabled"] === "true"
const pointer = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false }
const fileOf = (file: ReadonlyArray<{ readonly name: string; readonly text: string }> = []) =>
  file.map(({ name, text }) => new File([text], name))

/** What the page does by itself to keep the keyboard where it belongs. A test never runs the body of a mount. */
/** A window in which every row of a scenario fits. */
const tall = Virtualizer.Message.MovedViewport({
  start: 0,
  height: 10_000,
  length: 10_000,
  atStart: true,
  atEnd: true,
  overflowing: false,
  anchor: null,
  scrolled: null
})
const DragData = Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) })
const DropTarget = Schema.Struct({ accepts: Schema.Array(Schema.String) })
const Care = Schema.Struct({ token: Schema.String })
const Seek = Schema.Struct({ seek: Schema.Int })

// ---- One window, and the hands of a person

const storeOf = (name: string, value: unknown) =>
  Effect.gen(function* () {
    const store = Context.get(yield* Layer.build(KeyValueStore.layerMemory), KeyValueStore.KeyValueStore)
    yield* Effect.orDie(store.set(name, JSON.stringify(value)))
    return Layer.succeed(KeyValueStore.KeyValueStore, store)
  })

const makeWindow = Effect.fnUntraced(function* (world: World, scenario: Scenario) {
  const server = yield* makeServer(world, scenario)
  const { host } = yield* TestHost.TestHost
  const { activeElement } = yield* TestHtmlHost.TestHtmlHost
  const { look: ownLook, place } = scenario.start.desk
  const lookStore = yield* storeOf(StoreName.LOOK, ownLook)
  const placeStore = yield* storeOf(StoreName.DESK, { place: place?._tag === "Folder" ? place.location : null })
  const App = Assemble({ content: server.outside, socket: server.outside, look: lookStore, place: placeStore })
  const parent = yield* Effect.scope

  const launch = Effect.gen(function* () {
    const scope = yield* Scope.fork(parent)
    const play = yield* HtmlPlay.make(App, {}).pipe(Scope.provide(scope))
    return { play, scope, token: "", seek: 0, renaming: false }
  })
  let app = yield* launch
  const downloaded = new WeakSet<Node>()

  /** A person may also do what changes nothing. Tells whether it did. */
  const heard = Effect.map(
    Effect.exit(Effect.suspend(() => app.play.expectIgnored())),
    (ignored) => ignored._tag === "Failure"
  )
  const use = Effect.fnUntraced(function* (locator: Locator.Locator) {
    const [node] = app.play.root.all(locator)
    if (!node || isOff(node)) return yield* new Missing({ what: locator.description })
    return node
  })
  const click = Effect.fnUntraced(function* (locator: Locator.Locator) {
    yield* use(locator)
    yield* app.play.click(locator)
    yield* heard
  })
  const fire = Effect.fnUntraced(function* (locator: Locator.Locator, event: string, more: object = {}) {
    yield* use(locator)
    yield* app.play.fire(locator, event, { ...pointer, ...more })
    yield* heard
  })
  const focus = Effect.fnUntraced(function* (node: Node) {
    yield* app.play.focus(
      Locator.make("what takes the keyboard", (root) => elements(root).filter((one) => one === node))
    )
    yield* heard
  })

  /** Moves the keyboard as `TendFiles`, `EditName` and `SeekFocus` do in the page. */
  const tend = Effect.gen(function* () {
    const mount = host.mounts()
    for (const one of mount) if (one.mount.name === "TrackVirtualList") one.answer(tall)
    yield* TestHost.settle
    const argument = <A>(name: string, schema: Schema.Decoder<A>) =>
      mount.flatMap(({ mount: { args, name: own }, node }) =>
        own === name
          ? Option.toArray(Option.map(Schema.decodeUnknownOption(schema)(args), (value) => ({ node, value })))
          : []
      )[0]
    const care = argument("TendFiles", Care)
    const seek = argument("SeekFocus", Seek)
    const edit = mount.find((one) => one.mount.name === "EditName")
    if (care && care.value.token !== app.token) {
      const on = activeElement()
      let busy = on?.tag === "input"
      for (let node = on; node; node = node.parent) busy ||= node.attrs["role"] === "dialog"
      if (!busy) yield* focus(care.node)
    }
    if (edit && !app.renaming) yield* focus(edit.node)
    if (seek && seek.value.seek !== app.seek) yield* focus(seek.node)
    app = { ...app, token: care?.value.token ?? "", seek: seek?.value.seek ?? 0, renaming: edit !== undefined }
  })
  /** Uploads take a few turns of the real clock, because a file is read outside the app. */
  const settle = Effect.andThen(Effect.repeat(TestHost.settle, { times: 3 }), tend)

  const press = Effect.fnUntraced(function* (key: string, more: Held & { readonly code?: string } = {}) {
    // The page gives Escape to the topmost dialog, wherever the keyboard is.
    const dialog = host.mounts().findLast(({ mount }) => mount.name === "TrackDialog")
    if (key === "Escape" && dialog) {
      dialog.answer({ _tag: "PressedEscape" })
      return true
    }
    yield* app.play.press(key, more)
    return yield* heard
  })
  const openMenu = Effect.fnUntraced(function* (on: Locator.Locator) {
    yield* fire(on, "mousedown", { button: 2 })
    yield* fire(on, "contextmenu", { button: 2 })
  })
  const openPanel = Effect.suspend(() => (app.play.root.query(panel) ? Effect.void : click(button(/^Activity/))))

  /** Every way there is to give a command, each only where the app has it. */
  const wayOf = Effect.fnUntraced(function* ({ by, command, on, text }: Extract<Gesture, { _tag: "Press" }>) {
    const view = viewOf[command]
    const item = itemOf[command]
    const shortcut = keyOf[command]
    const tool = buttonOf[command]
    const ofRemote = remoteItemOf[command]
    const ofJob = jobButtonOf[command]
    if (command === Command.SIGN_IN) {
      const field = label("Password")
      const name = (yield* use(field)).attrs?.["name"] ?? ""
      yield* use(button("Sign In"))
      // The browser keeps what is typed here until the form is sent.
      return yield* fire(tag("form"), "submit", { fields: { [name]: text ?? "" } })
    }
    if (ofRemote) {
      yield* click(button(`Options for ${on ?? ""}`))
      return yield* click(role("menuitem", { name: ofRemote }))
    }
    if (ofJob !== undefined) {
      yield* openPanel
      return yield* click(inside(taskNamed(on ?? ""), button(ofJob)))
    }
    if (by === Route.CONTEXT && item) {
      yield* openMenu(on === undefined ? space : rowNamed(on))
      return yield* click(role("menuitem", { name: item }))
    }
    if (by !== Route.KEY && view) return yield* pickItem(PickMenu.VIEW, ViewText[view].label)
    if (by !== Route.KEY && tool) return yield* click(tool)
    if (by !== Route.TOOLBAR && shortcut && (yield* press(shortcut.key, shortcut))) return
    return yield* new Missing({ what: command })
  })
  const pickItem = Effect.fnUntraced(function* (menu: PickMenu, name: string) {
    yield* click(button(PickMenuText[menu]))
    yield* click(role("menuitemradio", { name }))
  })

  const choose = Effect.fnUntraced(function* ({ by, item, menu }: Extract<Gesture, { _tag: "Choose" }>) {
    if (menu === Choice.ITEM_INFO || menu === Choice.DETAIL) {
      const box = inside(option, label(menu === Choice.DETAIL ? "Show details column" : "Show item info"))
      yield* use(box)
      yield* app.play.change(box, { checked: item === "on" })
      return yield* heard
    }
    if (menu === Choice.ICON_SIZE) {
      const list = inside(option, label("Icon Size:"))
      yield* use(inside(list, Locator.attr("value", item)))
      yield* app.play.change(list, item)
      return yield* heard
    }
    const name = {
      [Choice.SORT]: SortText[find(SortField, item) ?? SortField.NAME],
      [Choice.ORDER]: OrderText[find(SortOrder, item) ?? SortOrder.ASCENDING],
      [Choice.GROUP]: GroupText[find(GroupField, item) ?? GroupField.NONE]
    }[menu]
    const own = menu === Choice.GROUP ? PickMenu.GROUP : PickMenu.SORT
    if (by !== Route.CONTEXT) return yield* pickItem(own, name)
    yield* openMenu(space)
    const parentItem = role("menuitem", { name: PickMenuText[own] })
    yield* use(parentItem)
    yield* app.play.keydown(parentItem, "ArrowRight")
    yield* heard
    return yield* click(role("menuitemradio", { name }))
  })

  const clickRow = Effect.fnUntraced(function* (name: string, hold: ReadonlyArray<Hold> = []) {
    const row = rowNamed(name)
    if (hold.length === 0) return yield* click(row)
    const node = yield* use(row)
    yield* fire(row, "mousedown", heldOf(hold))
    yield* fire(row, "click", heldOf(hold))
    for (let one = node._tag === "Element" ? node : undefined; one; one = one.parent) {
      if (has(one, "files")) yield* focus(one)
    }
  })
  /** Lets go of something over the innermost element that takes it. */
  const drop = Effect.fnUntraced(function* (onto: Locator.Locator, payload: Parameters<typeof app.play.drop>[1]) {
    const node = yield* use(onto)
    let taker = node._tag === "Element" ? node : undefined
    const kind = Object.keys(payload?.data ?? { Files: "" })
    const takes = (one: typeof taker) =>
      Option.exists(Schema.decodeUnknownOption(DropTarget)(one?.eventOptions["drop"]), ({ accepts }) =>
        kind.some((type) => accepts.includes(type))
      )
    while (taker && !takes(taker)) taker = taker.parent
    if (!taker) return yield* new Missing({ what: `a place to drop on ${onto.description}` })
    if (Object.hasOwn(taker.handlers, "dragenter")) yield* fire(onto, "dragenter")
    yield* app.play.drop(onto, payload)
    yield* heard
  })

  const act = Effect.fnUntraced(function* (gesture: Gesture) {
    switch (gesture._tag) {
      case "Press": {
        yield* gesture.attempt ? Effect.catchTag(wayOf(gesture), "Missing", () => Effect.void) : wayOf(gesture)
        if (gesture.file) yield* TestFiles.choose(fileOf(gesture.file))
        return
      }
      case "Choose":
        return yield* choose(gesture)
      case "Click":
        return yield* clickRow(gesture.row, gesture.hold)
      case "DoubleClick": {
        const row = rowNamed(gesture.row)
        yield* click(row)
        yield* click(row)
        return yield* fire(row, "dblclick")
      }
      case "ClickEmpty":
        return yield* click(space)
      case "ClickPlace":
        return yield* click(spotOf(gesture))
      case "Key":
        return yield* press(plainKey[gesture.key], heldOf(gesture.hold))
      case "Type":
        return yield* Effect.forEach(Array.from(gesture.text), (letter) => press(letter))
      case "Fill": {
        const inPlace = gesture.field === Field.NAME && app.play.root.query(renaming)
        const field = inPlace ? renaming : label(labelOf[gesture.field])
        yield* focus(yield* use(field))
        yield* app.play.type(field, gesture.text)
        return yield* heard
      }
      case "Submit":
        return yield* click(inside(sheet, Locator.attr("type", "submit")))
      case "Agree": {
        const agree = inside(
          sheet,
          pickFirst(
            "the button that agrees",
            Locator.attr("type", "button"),
            (node) => has(node, "primary") || has(node, "danger")
          )
        )
        return app.play.root.query(agree) ? yield* click(agree) : undefined
      }
      case "Answer": {
        yield* openPanel
        const ask = pickFirst("the question", className("ask"))
        if (gesture.everyItem) yield* click(inside(ask, label("Do this for every conflict")))
        return yield* click(inside(ask, button(PolicyText[gesture.choice])))
      }
      case "Drag": {
        // Several rows are selected first. A single one is just picked up, whatever is selected.
        if (gesture.row.length > 1) {
          for (const [at, name] of gesture.row.entries()) yield* clickRow(name, at === 0 ? [] : [Hold.COMMAND])
        }
        const last = gesture.row.at(-1) ?? ""
        const row = rowNamed(last)
        const held = heldOf(gesture.hold)
        yield* fire(row, "mousedown", gesture.early ? held : heldOf([]))
        const node = yield* use(row)
        if (node._tag !== "Element" || node.attrs["draggable"] !== "true") return yield* new Missing({ what: last })
        const { data } = yield* Effect.orDie(Schema.decodeUnknownEffect(DragData)(node.eventOptions["dragstart"]))
        yield* fire(row, "dragstart")
        yield* app.play.mounted(WatchCopy, held.alt)
        yield* drop(spotOf(gesture.onto), { data })
        // The browser tells the row that was picked up, if it is still there.
        return app.play.root.query(row) ? yield* fire(row, "dragend", { dropped: true }) : undefined
      }
      case "DropFile":
        return yield* drop(gesture.onto ? spotOf(gesture.onto) : space, { files: fileOf(gesture.file) })
      case "Rest":
        return yield* TestClock.adjust(gesture.millis)
      case "Arrive":
        return yield* server.arrive
      case "Check":
        return yield* server.check(gesture.answer)
      case "Lose":
        return yield* server.lose
      case "Regain":
        return yield* server.regain
      case "Restart":
        yield* Scope.close(app.scope, Exit.void)
        app = yield* launch
    }
  })

  /** The browser itself asks for what a hidden frame points at. */
  const noteDownload = Effect.sync(() => {
    const item: string[] = []
    for (const node of app.play.root.all(tag("iframe"))) {
      const url = new URL(node._tag === "Element" ? (node.attrs["src"] ?? "") : "", location.href)
      if (url.searchParams.get("mode") !== ContentMode.ATTACHMENT || downloaded.has(node)) continue
      downloaded.add(node)
      const { bucket = "", key = "" } = Object.fromEntries(url.searchParams)
      item.push(`${bucket}/${DisplayKey(key)}`)
    }
    // One press, whatever number of frames it takes.
    if (item.length > 0) server.note(Act.DOWNLOAD, item)
  })
  const see = Effect.gen(function* () {
    const done = yield* server.take
    return { ...seeIn(app.play.root.container), done }
  })
  const play = (gesture: Gesture) =>
    gesture._tag === "Choose" && gesture.quick
      ? Effect.andThen(server.arranging.close, act(gesture))
      : Effect.andThen(act(gesture), Effect.andThen(server.arranging.open, Effect.andThen(settle, noteDownload)))
  return { play, see, settle }
})

// ---- The scenarios

type Result = Report["result"][number]

const readFile = <A>(schema: Schema.Decoder<A>, name: string) =>
  Schema.decodeSync(Schema.fromJsonString(schema))(readFileSync(join(ParityFolder, name), "utf8"))
const world = readFile(World, ParityFile.LISTING)
const { scenario: every } = readFile(ScenarioFile, ParityFile.SCENARIO)

const playScenario = (scenario: Scenario): Effect.Effect<Result, never, Layer.Success<typeof layer>> =>
  Effect.gen(function* () {
    const seen: Observation[] = []
    let missing: Result["missing"] = null
    const run = Effect.gen(function* () {
      const window = yield* makeWindow(world, scenario)
      yield* window.settle
      for (const [act, step] of scenario.act.entries()) {
        for (const [gesture, one] of step.do.entries()) {
          const made = yield* Effect.match(window.play(one), {
            onFailure: (error) => error,
            onSuccess: () => undefined
          })
          if (made?._tag === "Missing") {
            missing = { act, gesture }
            return
          }
          if (made) return yield* made
        }
        seen.push(yield* window.see)
      }
    }).pipe(Effect.scoped)
    // The test clock stands still, so a window that hangs is noticed by the real one.
    const limit = TestClock.withLive(Effect.sleep("20 seconds")).pipe(Effect.andThen(Effect.die("timeout")))
    const ended = yield* Effect.exit(Effect.raceFirst(run, limit))
    return {
      scenario: scenario.name,
      seen,
      missing,
      error: Exit.isFailure(ended) ? Cause.pretty(ended.cause) : null
    }
  })

const layer = Layer.mergeAll(
  TestHost.layer(),
  TestFiles.layer,
  TestGlobalEvents.layer,
  TestMediaQueries.layer,
  TestHtmlHost.layer()
)

const played: Result[] = []
it.layer(layer, { buildPerTest: true })("the web player", (it) => {
  it.effect.each(every.map((scenario) => [scenario.name, scenario] as const))("%s", ([, scenario]) =>
    Effect.gen(function* () {
      const result = yield* playScenario(scenario)
      played.push(result)
      // Whether the rest is right is for the check to say.
      expect(result.error).toBeNull()
    })
  )
})

afterAll(() => {
  const file = process.env[ParityEnvironment.REPORT]
  if (!file) return
  const run = process.env[ParityEnvironment.RUN] ?? ""
  writeFileSync(file, Schema.encodeSync(Schema.fromJsonString(Report))({ platform: Platform.WEB, run, result: played }))
})
