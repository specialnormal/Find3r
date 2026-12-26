import { Feature } from "@/shared/config/feature.config"
import { JobAction, JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { DefaultOrder, IconSize, LookDefault, ViewMode } from "@/shared/config/look.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { ConflictChoice } from "@/shared/config/transfer.config"
import { DeskPlace, type Look } from "@/shared/dto/desk.dto"
import { JobId, type Job } from "@/shared/dto/job.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { QuestionId } from "@/shared/dto/question.dto"

import {
  Act,
  Choice,
  Command,
  Dialog,
  Field,
  Gesture,
  Hold,
  Key,
  Note,
  Route,
  Spot,
  type Line,
  type Observation,
  type Scenario,
  type World
} from "./parity"
import { BulkFolder, FolderLine, LineOf, PhotoFolder, type View } from "./parity-world"

const { cases } = Gesture

// ---- Gestures in few words

type Press = Omit<Parameters<typeof cases.Press.make>[0], "command">
const press = (command: Command, more: Press = {}) => cases.Press.make({ command, ...more })
const pick = (menu: Choice, item: string, by?: Route) => cases.Choose.make({ menu, item, ...(by ? { by } : {}) })
const click = (row: string, ...hold: ReadonlyArray<Hold>) =>
  cases.Click.make({ row, ...(hold.length > 0 ? { hold } : {}) })
const twice = (row: string) => cases.DoubleClick.make({ row })
const key = (name: Key) => cases.Key.make({ key: name })
const fill = (field: Field, text: string) => cases.Fill.make({ field, text })
const go = (spot: Spot, name: string) => cases.ClickPlace.make({ spot, name })
const drag = (row: string, spot: Spot, name: string, ...hold: ReadonlyArray<Hold>) =>
  cases.Drag.make({ row: [row], onto: { spot, name }, ...(hold.length > 0 ? { hold } : {}) })
/** Ticks an item and does not wait for the rows. */
const flick = (menu: Choice, item: string) => cases.Choose.make({ menu, item, quick: true })
const submit = cases.Submit.make({})
const agree = cases.Agree.make({})
/** Longer than any pause before a folder opens, a preview is fetched or a filter is sent. */
const rest = cases.Rest.make({ millis: 1_000 })
const check = (answer: boolean) => cases.Check.make({ answer })
/** An app may ask a few times, with rests, before it says that nobody answers. */
const patience = Array.from({ length: 10 }, () => cases.Rest.make({ millis: 4_000 }))

// ---- Where a scenario begins

const startIn = (prefix: string, look: Partial<Look> = {}, job: ReadonlyArray<Job> = []): Scenario["start"] => ({
  desk: {
    place: DeskPlace.cases.Folder.make({ location: PhotoFolder(prefix) }),
    look: { ...LookDefault, ...look }
  },
  job
})

const moment = { epoch: Date.parse("2026-08-14T09:00:00+07:00"), label: "14 Aug 2026, 09:00" }
const jobOf = (label: string, state: JobState, action: ReadonlyArray<JobAction>, more: Partial<Job> = {}): Job => ({
  jobId: JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  kind: JobKind.COPY,
  state,
  phase: JobPhase.TRANSFER,
  label,
  target: "photo/trip/",
  count: 2,
  doneCount: 0,
  skippedCount: 0,
  failedCount: 0,
  keptCount: 0,
  size: 30,
  doneSize: 0,
  current: null,
  conflict: null,
  action,
  detail: null,
  created: moment,
  updated: moment,
  ...more
})
const running = jobOf("plans", JobState.RUNNING, [JobAction.CANCEL])
const stopped = jobOf("plans", JobState.INTERRUPTED, [JobAction.RESUME, JobAction.DISMISS])
const finished = jobOf("plans", JobState.SUCCEEDED, [JobAction.DISMISS], { doneCount: 2, doneSize: 30 })
const failed = jobOf("old-trip", JobState.FAILED, [JobAction.DISMISS], {
  failedCount: 2,
  detail: "Two items could not be copied."
})
const waiting = jobOf("plans", JobState.WAITING, [JobAction.CANCEL, JobAction.RESOLVE], {
  conflict: {
    questionId: QuestionId.make("00000005-0000-4000-8000-000000000001"),
    item: 0,
    name: "photo/trip/log.txt",
    sourceSize: 20,
    targetSize: 14,
    targetModified: moment
  }
})
const cut = jobOf("film.mov", JobState.INTERRUPTED, [JobAction.DISMISS, JobAction.RESELECT], {
  kind: JobKind.UPLOAD,
  count: 1,
  size: 4
})

// ---- What is seen

const nameOf = (line: ReadonlyArray<Line>) => line.flatMap((one) => ("row" in one ? [one.row] : []))
const row = (...name: ReadonlyArray<string>) => name.map((one) => ({ row: one }))
const path = (...folder: ReadonlyArray<string>) => ["Home NAS", "photo", ...folder]
const one = (act: Act, item: string | ReadonlyArray<string>, target: string | null = null) => ({
  done: [{ act, item: typeof item === "string" ? [item] : item.toSorted(), target }]
})
const shows = (name: string, kind: PreviewKind, text: string | null = null) => ({ preview: { name, kind, text } })

type Step = Scenario["act"][number]
const then = (gesture: ReadonlyArray<Gesture>, see: Observation): Step => ({ do: gesture, see })
const scene = (
  feature: Feature,
  name: string,
  start: Scenario["start"],
  ...act: readonly [Step, ...Step[]]
): Scenario => ({ name, feature, start, act })

/** One act for each field. The first choice of a field takes the direction that suits it. */
const sortStep = (world: World): readonly [Step, ...Step[]] => {
  const step = (field: SortField) => {
    const order = DefaultOrder[field]
    const pane = [FolderLine(world, "", { field, order })]
    return then([pick(Choice.SORT, field, Route.TOOLBAR)], { sort: { field, order }, pane })
  }
  return [step(SortField.SIZE), step(SortField.MODIFIED), step(SortField.KIND), step(SortField.NAME)]
}

const groupStep = (world: World): readonly [Step, ...Step[]] => {
  const step = (group: GroupField) =>
    then([pick(Choice.GROUP, group, Route.TOOLBAR)], { group, pane: [FolderLine(world, "", { group })] })
  const { KIND, MODIFIED, NAME, NONE, SIZE } = GroupField
  return [step(NAME), step(KIND), step(MODIFIED), step(SIZE), step(NONE)]
}

const dragScene = (): ReadonlyArray<Scenario> => {
  const sun = "photo/trip/sun.jpg"
  const onto = (name: string, gesture: Gesture, act: Act, target: string) =>
    scene(Feature.DRAG_ROW, name, startIn("trip/"), then([gesture, agree], one(act, sun, target)))
  return [
    onto("moves what is dragged onto a folder", drag("sun.jpg", Spot.ROW, "day"), Act.MOVE, "photo/trip/day/"),
    onto("moves what is dragged onto a step of the path", drag("sun.jpg", Spot.STEP, "photo"), Act.MOVE, "photo/"),
    onto("copies what is dragged onto another bucket", drag("sun.jpg", Spot.BUCKET, "archive"), Act.COPY, "archive/"),
    onto(
      "copies what is dragged with Option",
      drag("sun.jpg", Spot.ROW, "day", Hold.OPTION),
      Act.COPY,
      "photo/trip/day/"
    ),
    scene(
      Feature.DRAG_ROW,
      "drags the row under the mouse and not the selected one when Option was down before",
      startIn("trip/"),
      then(
        [
          click("sun.jpg"),
          cases.Drag.make({
            row: ["log.txt"],
            onto: { spot: Spot.ROW, name: "day" },
            hold: [Hold.OPTION],
            early: true
          }),
          agree
        ],
        one(Act.COPY, "photo/trip/log.txt", "photo/trip/day/")
      )
    ),
    scene(
      Feature.DRAG_ROW,
      "moves what is dragged onto another column",
      startIn("", { view: ViewMode.COLUMN }),
      then([click("trip"), rest, drag("sun.jpg", Spot.COLUMN, "photo"), agree], one(Act.MOVE, sun, "photo/"))
    )
  ]
}

/** With nothing selected, an arrow begins at the end it comes from. */
const arrowScene = (world: World): ReadonlyArray<Scenario> => {
  const name = nameOf(FolderLine(world, ""))
  const [first = "", last = ""] = [name[0], name.at(-1)]
  const nothing = key(Key.ESCAPE)
  return Object.values(ViewMode).map((view) => {
    const step = (at: Key, ...row: ReadonlyArray<string>): readonly [Step, Step] => [
      then([nothing], { selection: [] }),
      then([key(at)], { selection: row })
    ]
    const side = {
      [ViewMode.ICON]: [...step(Key.RIGHT, first), ...step(Key.LEFT, last)],
      // A list has nothing beside a row.
      [ViewMode.LIST]: [...step(Key.RIGHT), ...step(Key.LEFT)],
      // Left goes to the column before, which on the Mac is the list of buckets.
      [ViewMode.COLUMN]: step(Key.RIGHT, first),
      [ViewMode.GALLERY]: [...step(Key.RIGHT, first), ...step(Key.LEFT, last)]
    }[view]
    return scene(
      Feature.SELECT,
      `begins at the first or the last item when nothing is selected, view ${view}`,
      startIn("", { view }),
      ...step(Key.DOWN, first),
      ...step(Key.UP, last),
      ...side
    )
  })
}

/** `world` gives every order and span, so that none of them is written here. */
export const MakeScenario = (world: World): ReadonlyArray<Scenario> => {
  const line = (prefix: string, view?: View) => FolderLine(world, prefix, view)
  const search = world.listing.find(({ target }) => target._tag === "Search")
  const inTrip = nameOf(line("trip/"))

  const going = [
    scene(
      Feature.OPEN,
      "opens folders with the mouse and the keyboard",
      startIn(""),
      then([twice("trip")], { place: path("trip"), pane: [line("trip/")] }),
      then([click("day"), press(Command.OPEN, { by: Route.KEY })], {
        place: path("trip", "day"),
        pane: [line("trip/day/")]
      })
    ),
    scene(
      Feature.OPEN,
      "says that a folder is empty",
      startIn(""),
      then([twice("void")], { place: path("void"), pane: [[]], note: [Note.EMPTY] })
    ),
    scene(
      Feature.OPEN_APP,
      "opens a file in another app from Quick Look",
      startIn("trip/"),
      then([click("log.txt"), press(Command.LOOK)], { dialog: Dialog.LOOK }),
      then([press(Command.OPEN_APP)], one(Act.OPEN_APP, "photo/trip/log.txt"))
    ),
    scene(
      Feature.PARENT,
      "goes up and selects the folder it came from",
      startIn("trip/day/"),
      then([press(Command.PARENT, { by: Route.KEY })], { place: path("trip"), selection: ["day"] })
    ),
    scene(
      Feature.HISTORY,
      "goes back and forward",
      startIn(""),
      then([twice("trip"), press(Command.BACK)], { place: path(), pane: [line("")] }),
      then([press(Command.FORWARD)], { place: path("trip"), pane: [line("trip/")] })
    ),
    scene(
      Feature.PATH_BAR,
      "goes to a step of the path",
      startIn("trip/day/"),
      then([go(Spot.STEP, "trip")], { place: path("trip") }),
      then([go(Spot.STEP, "photo")], { place: path(), pane: [line("")] })
    ),
    scene(
      Feature.SIDEBAR,
      "lists the remotes and opens a bucket",
      startIn(""),
      then([], { sidebar: { remote: ["Home NAS", "Office"], bucket: ["archive", "photo"] } }),
      then([go(Spot.BUCKET, "archive")], { place: ["Home NAS", "archive"], pane: [row("old", "keep.txt")] })
    ),
    scene(
      Feature.SIDEBAR_TOGGLE,
      "folds the sidebar away and back",
      startIn(""),
      then([press(Command.SIDEBAR, { by: Route.TOOLBAR })], { sidebar: null }),
      then([press(Command.SIDEBAR, { by: Route.TOOLBAR })], {
        sidebar: { remote: ["Home NAS", "Office"], bucket: ["archive", "photo"] }
      })
    ),
    scene(
      Feature.REMOTE_PAGE,
      "shows the buckets of a remote as a page",
      startIn(""),
      then([press(Command.OPEN_REMOTE, { on: "Home NAS" })], { place: ["Home NAS"], pane: [row("archive", "photo")] })
    ),
    scene(
      Feature.RELOAD,
      "reads the open folder again",
      startIn("trip/"),
      then([press(Command.RELOAD)], { pane: [line("trip/")], ...one(Act.RELOAD, "photo/trip/") })
    ),
    scene(
      Feature.BUCKET_RELOAD,
      "reads the buckets of a remote again",
      startIn(""),
      then([press(Command.RELOAD_BUCKET, { on: "Home NAS" })], one(Act.RELOAD_BUCKET, "Home NAS"))
    ),
    scene(
      Feature.LOAD_MORE,
      "goes on where loading paused, in groups before and after",
      startIn("many/", { group: GroupField.KIND }),
      then([], { note: [Note.PARTIAL], pane: [line("many/", { group: GroupField.KIND })] }),
      then([press(Command.LOAD_MORE)], {
        note: [],
        pane: [line("many/", { group: GroupField.KIND, stage: 1 })],
        ...one(Act.LOAD_MORE, "photo/many/")
      })
    ),
    scene(
      Feature.RESTORE,
      "comes back to the same place and look",
      startIn(""),
      then(
        [
          twice("trip"),
          press(Command.VIEW_ICON),
          pick(Choice.SORT, SortField.SIZE),
          pick(Choice.GROUP, GroupField.KIND),
          cases.Restart.make({})
        ],
        {
          place: path("trip"),
          view: ViewMode.ICON,
          sort: { field: SortField.SIZE, order: SortOrder.DESCENDING },
          group: GroupField.KIND,
          selection: [],
          pane: [line("trip/", { field: SortField.SIZE, order: SortOrder.DESCENDING, group: GroupField.KIND })]
        }
      )
    ),
    scene(
      Feature.RESTORE,
      "brings neither a filter nor a selection back",
      startIn(""),
      then([click("notes.txt"), press(Command.SEARCH), fill(Field.FILTER, "note"), rest], {
        pane: [line("", { filter: "note" })]
      }),
      then([cases.Restart.make({})], { pane: [line("")], selection: [] })
    ),
    scene(
      Feature.RECONNECT,
      "says that the connection is lost and tries again when asked",
      startIn("trip/"),
      then([cases.Lose.make({})], { note: [Note.AWAY] }),
      then([cases.Regain.make({}), press(Command.RECONNECT)], {
        note: [],
        place: path("trip"),
        pane: [line("trip/")]
      })
    )
  ]

  const looking = [
    scene(
      Feature.VIEW_ICON,
      "shows icons in the same order as the list",
      startIn(""),
      then([press(Command.VIEW_ICON, { by: Route.TOOLBAR })], { view: ViewMode.ICON, pane: [line("")] }),
      then([press(Command.VIEW_LIST), press(Command.VIEW_ICON, { by: Route.KEY })], { view: ViewMode.ICON })
    ),
    scene(
      Feature.VIEW_LIST,
      "goes back to the list",
      startIn("", { view: ViewMode.GALLERY }),
      then([press(Command.VIEW_LIST, { by: Route.TOOLBAR })], { view: ViewMode.LIST, pane: [line("")] }),
      then([press(Command.VIEW_ICON), press(Command.VIEW_LIST, { by: Route.KEY })], { view: ViewMode.LIST })
    ),
    scene(
      Feature.VIEW_COLUMN,
      "walks down and up the columns with the keyboard",
      startIn(""),
      then([press(Command.VIEW_COLUMN, { by: Route.KEY })], { view: ViewMode.COLUMN, pane: [line("")], active: 0 }),
      then([click("trip"), rest], { pane: [line(""), line("trip/")], active: 0, selection: ["trip"] }),
      then([key(Key.RIGHT), rest], {
        pane: [line(""), line("trip/"), line("trip/day/")],
        active: 1,
        selection: ["day"],
        place: path("trip")
      }),
      then([key(Key.DOWN), rest], {
        pane: [line(""), line("trip/")],
        active: 1,
        selection: ["log.txt"],
        detail: "log.txt"
      }),
      then([key(Key.LEFT), rest], { active: 0, selection: ["trip"], place: path() })
    ),
    scene(
      Feature.VIEW_COLUMN,
      "acts on the column that has the keyboard and on nothing else",
      startIn("", { view: ViewMode.COLUMN }),
      then([click("trip"), rest, click("sun.jpg"), press(Command.DELETE), agree], {
        pane: [line(""), line("trip/")],
        ...one(Act.DELETE, "photo/trip/sun.jpg")
      })
    ),
    scene(
      Feature.VIEW_GALLERY,
      "shows the strip in the same order and the first choice large",
      startIn("trip/"),
      then([press(Command.VIEW_GALLERY, { by: Route.TOOLBAR })], { view: ViewMode.GALLERY, pane: [line("trip/")] }),
      then([click("log.txt"), rest], shows("log.txt", PreviewKind.TEXT, "We went north.")),
      then([key(Key.RIGHT), rest], { selection: ["sea.jpg"], ...shows("sea.jpg", PreviewKind.IMAGE) }),
      then([press(Command.VIEW_LIST), press(Command.VIEW_GALLERY, { by: Route.KEY })], { view: ViewMode.GALLERY })
    ),
    scene(
      Feature.VIEW_OPTION,
      "opens the view options",
      startIn("trip/", { view: ViewMode.ICON }),
      then([press(Command.VIEW_OPTION, { by: Route.KEY })], { dialog: Dialog.VIEW_OPTION }),
      then([key(Key.ESCAPE)], { dialog: null }),
      then([press(Command.VIEW_OPTION, { by: Route.CONTEXT })], { dialog: Dialog.VIEW_OPTION })
    ),
    scene(
      Feature.ICON_SIZE,
      "makes the icons larger and smaller",
      startIn("trip/", { view: ViewMode.ICON }),
      then([press(Command.VIEW_OPTION), pick(Choice.ICON_SIZE, IconSize.LARGE)], {
        iconSize: IconSize.LARGE,
        pane: [line("trip/")]
      }),
      then([pick(Choice.ICON_SIZE, IconSize.SMALL)], { iconSize: IconSize.SMALL, pane: [line("trip/")] })
    ),
    scene(
      Feature.ITEM_INFO,
      "tells the size of files under their icons until that is turned off",
      startIn("trip/", { view: ViewMode.ICON }),
      then([], { itemInfo: inTrip.filter((name) => name !== "day") }),
      then([press(Command.VIEW_OPTION), pick(Choice.ITEM_INFO, "off")], { itemInfo: [] }),
      then([pick(Choice.ITEM_INFO, "on")], { itemInfo: inTrip.filter((name) => name !== "day") })
    ),
    scene(
      Feature.COLUMN_DETAIL,
      "ends the columns with the selected file until that is turned off",
      startIn("trip/", { view: ViewMode.COLUMN }),
      then([click("sun.jpg"), rest], { detail: "sun.jpg" }),
      then([press(Command.VIEW_OPTION), pick(Choice.DETAIL, "off")], { detail: null })
    ),
    scene(Feature.SORT, "sorts by every field, each in its own direction first", startIn(""), ...sortStep(world)),
    scene(
      Feature.SORT,
      "sorts from the menu of the empty space, in the other direction too",
      startIn("", { view: ViewMode.ICON }),
      then([pick(Choice.SORT, SortField.KIND, Route.CONTEXT)], { pane: [line("", { field: SortField.KIND })] }),
      then([pick(Choice.ORDER, SortOrder.DESCENDING, Route.CONTEXT)], {
        sort: { field: SortField.KIND, order: SortOrder.DESCENDING },
        pane: [line("", { field: SortField.KIND, order: SortOrder.DESCENDING })]
      })
    ),
    scene(
      Feature.SORT,
      "ends as the toolbar says when the sort is changed twice in a moment",
      startIn(""),
      then([flick(Choice.SORT, SortField.SIZE), pick(Choice.SORT, SortField.KIND)], {
        sort: { field: SortField.KIND, order: DefaultOrder[SortField.KIND] },
        pane: [line("", { field: SortField.KIND })]
      }),
      then([flick(Choice.SORT, SortField.MODIFIED), pick(Choice.SORT, SortField.SIZE)], {
        sort: { field: SortField.SIZE, order: DefaultOrder[SortField.SIZE] },
        pane: [line("", { field: SortField.SIZE, order: DefaultOrder[SortField.SIZE] })]
      })
    ),
    scene(Feature.GROUP, "groups by every field", startIn(""), ...groupStep(world)),
    scene(
      Feature.GROUP,
      "groups from the menu of the empty space and sorts inside the groups",
      startIn("", { view: ViewMode.ICON }),
      then([pick(Choice.GROUP, GroupField.KIND, Route.CONTEXT), pick(Choice.SORT, SortField.SIZE)], {
        pane: [line("", { group: GroupField.KIND, field: SortField.SIZE, order: SortOrder.DESCENDING })]
      })
    ),
    scene(
      Feature.GROUP,
      "turns the groups around with the sort of the same field",
      startIn("", { group: GroupField.SIZE, field: SortField.SIZE, order: SortOrder.DESCENDING }),
      then([pick(Choice.ORDER, SortOrder.ASCENDING)], {
        pane: [line("", { group: GroupField.SIZE, field: SortField.SIZE })]
      })
    ),
    scene(
      Feature.GROUP,
      "keeps the groups in every view and in every column",
      startIn("", { group: GroupField.KIND, view: ViewMode.COLUMN }),
      then([click("trip"), rest], {
        pane: [line("", { group: GroupField.KIND }), line("trip/", { group: GroupField.KIND })]
      }),
      then([press(Command.VIEW_GALLERY)], { group: GroupField.KIND })
    ),
    scene(
      Feature.GROUP,
      "says that groups come later while a folder loads",
      startIn("slow/", { group: GroupField.KIND }),
      then([], { note: [Note.PARTIAL, Note.GROUP_LATER], pane: [line("slow/")] }),
      then([cases.Arrive.make({})], { note: [], pane: [line("slow/", { group: GroupField.KIND, stage: 1 })] })
    ),
    scene(
      Feature.GROUP,
      "filters inside the groups and leaves empty ones out",
      startIn("", { group: GroupField.KIND }),
      then([press(Command.SEARCH), fill(Field.FILTER, "n"), rest], {
        pane: [line("", { group: GroupField.KIND, filter: "n" })]
      })
    )
  ]

  const across = nameOf(line("", { group: GroupField.KIND }))
  const span = across.slice(across.indexOf("trip"), across.indexOf("beach.jpg") + 1)
  const choosing = [
    scene(
      Feature.SELECT,
      "selects one row, and more with Command",
      startIn("trip/"),
      then([click("sun.jpg")], { selection: ["sun.jpg"] }),
      then([click("log.txt", Hold.COMMAND)], { selection: ["log.txt", "sun.jpg"] }),
      then([click("sun.jpg", Hold.COMMAND)], { selection: ["log.txt"] }),
      then([key(Key.DOWN)], { selection: ["sea.jpg"] })
    ),
    scene(
      Feature.SELECT_RANGE,
      "selects exactly the rows between, across the header of a group",
      startIn("", { group: GroupField.KIND }),
      then([click("trip"), click("beach.jpg", Hold.SHIFT)], { selection: span }),
      then(
        [press(Command.DELETE), agree],
        one(
          Act.DELETE,
          span.map((name) => (name.includes(".") ? `photo/${name}` : `photo/${name}/`))
        )
      )
    ),
    scene(
      Feature.SELECT_RANGE,
      "steps over a header with the arrows and takes the rows on both sides with Shift",
      startIn("", { group: GroupField.KIND }),
      then([click("void"), key(Key.DOWN)], { selection: ["beach.jpg"] }),
      then([cases.Key.make({ key: Key.UP, hold: [Hold.SHIFT] })], { selection: ["void", "beach.jpg"] })
    ),
    scene(
      Feature.SELECT_ALL,
      "selects every row of the folder",
      startIn("trip/"),
      then([press(Command.SELECT_ALL, { by: Route.KEY })], { selection: inTrip })
    ),
    scene(
      Feature.CLEAR,
      "selects nothing after a click on the empty space or Escape",
      startIn("trip/"),
      then([click("sun.jpg"), cases.ClickEmpty.make({})], { selection: [] }),
      then([click("sun.jpg"), key(Key.ESCAPE)], { selection: [] })
    ),
    ...arrowScene(world),
    scene(
      Feature.SELECT,
      "keeps a selected row whose page comes late after a reload, and leaves it alone until then",
      startIn("slow/"),
      then([cases.Arrive.make({}), click("e.pdf")], { selection: ["e.pdf"] }),
      then([press(Command.RELOAD)], { pane: [line("slow/", { stage: 2 })] }),
      then([press(Command.DELETE, { attempt: true }), agree], { dialog: null, done: [] }),
      then([cases.Arrive.make({})], { pane: [line("slow/", { stage: 3 })], selection: ["e.pdf"] }),
      then([press(Command.DELETE), agree], one(Act.DELETE, "photo/slow/e.pdf"))
    ),
    scene(
      Feature.SELECT,
      "keeps a selected row that nobody can check, and checks it again when asked",
      startIn("trip/"),
      then([click("sun.jpg"), check(false), press(Command.RELOAD), ...patience], {
        note: [Note.UNSURE],
        pane: [line("trip/")]
      }),
      then([press(Command.DELETE, { attempt: true }), agree], { dialog: null, done: [] }),
      then([check(true), press(Command.CHECK_AGAIN)], { note: [], selection: ["sun.jpg"] }),
      then([press(Command.DELETE), agree], one(Act.DELETE, "photo/trip/sun.jpg"))
    ),
    scene(
      Feature.TYPE_AHEAD,
      "goes to the name that is typed",
      startIn(""),
      then([click("album"), cases.Type.make({ text: "su" })], { selection: ["sunset.png"] })
    ),
    scene(
      Feature.FILTER,
      "shows only the names that hold the text",
      startIn(""),
      then([press(Command.SEARCH, { by: Route.KEY }), fill(Field.FILTER, "BE"), rest], {
        pane: [line("", { filter: "BE" })]
      }),
      then([fill(Field.FILTER, ""), rest], { pane: [line("")] })
    ),
    scene(
      Feature.SEARCH_PREFIX,
      "finds the names that start with the text",
      startIn("trip/"),
      then([press(Command.SEARCH), fill(Field.FILTER, "s"), press(Command.SEARCH_PREFIX), rest], {
        pane: [search ? LineOf(world, search.target) : []]
      })
    )
  ]

  const sun = "photo/trip/sun.jpg"
  const note = [{ name: "note.txt", text: "Remember the milk." }]
  const changing = [
    scene(
      Feature.NEW_FOLDER,
      "makes a folder in the open one",
      startIn("trip/"),
      then([press(Command.NEW_FOLDER)], { dialog: Dialog.NEW_FOLDER }),
      then([fill(Field.NAME, "new"), submit], { dialog: null, ...one(Act.NEW_FOLDER, "photo/trip/new/") })
    ),
    scene(
      Feature.NEW_FOLDER,
      "makes a folder in the column that has the keyboard",
      startIn("", { view: ViewMode.COLUMN }),
      then(
        [
          click("trip"),
          rest,
          click("sun.jpg"),
          press(Command.NEW_FOLDER, { by: Route.CONTEXT }),
          fill(Field.NAME, "new"),
          submit
        ],
        one(Act.NEW_FOLDER, "photo/trip/new/")
      )
    ),
    scene(
      Feature.RENAME,
      "renames in place",
      startIn("trip/"),
      then([click("log.txt"), press(Command.RENAME, { by: Route.KEY })], { rename: "log.txt" }),
      then([fill(Field.NAME, "diary.txt"), key(Key.ENTER), agree], {
        rename: null,
        ...one(Act.RENAME, "photo/trip/log.txt", "diary.txt")
      })
    ),
    scene(
      Feature.RENAME,
      "leaves the name alone after Escape",
      startIn("trip/"),
      then([click("log.txt"), press(Command.RENAME), fill(Field.NAME, "diary.txt"), key(Key.ESCAPE)], {
        rename: null,
        done: []
      })
    ),
    scene(
      Feature.RENAME_LEAVE,
      "takes the new name when the field is left",
      startIn("trip/"),
      then([click("log.txt"), press(Command.RENAME), fill(Field.NAME, "diary.txt"), click("sun.jpg"), agree], {
        rename: null,
        ...one(Act.RENAME, "photo/trip/log.txt", "diary.txt")
      })
    ),
    scene(
      Feature.DELETE,
      "asks before it deletes",
      startIn("trip/"),
      then([click("sun.jpg"), press(Command.DELETE, { by: Route.TOOLBAR })], { dialog: Dialog.PLAN, done: [] }),
      then([key(Key.ESCAPE)], { dialog: null, done: [] }),
      then([press(Command.DELETE, { by: Route.KEY }), agree], one(Act.DELETE, sun))
    ),
    scene(
      Feature.DELETE,
      "cannot delete a selected file that the filter hides",
      startIn("trip/"),
      then([click("sun.jpg"), press(Command.SEARCH), fill(Field.FILTER, "log"), rest], {
        pane: [line("trip/", { filter: "log" })],
        selection: []
      }),
      then([press(Command.DELETE, { by: Route.TOOLBAR, attempt: true }), agree], { dialog: null, done: [] })
    ),
    scene(
      Feature.COPY,
      "copies into another bucket",
      startIn("trip/"),
      then(
        [click("sun.jpg"), press(Command.COPY), go(Spot.BUCKET, "archive"), press(Command.PASTE), agree],
        one(Act.COPY, sun, "archive/")
      )
    ),
    scene(
      Feature.MOVE,
      "moves into another folder",
      startIn("trip/"),
      then(
        [click("sun.jpg"), press(Command.COPY), twice("day"), press(Command.MOVE), agree],
        one(Act.MOVE, sun, "photo/trip/day/")
      )
    ),
    ...dragScene()
  ]

  const carrying = [
    scene(
      Feature.UPLOAD,
      "uploads a chosen file",
      startIn("trip/"),
      then([press(Command.UPLOAD, { file: note }), agree], one(Act.UPLOAD, "note.txt", "photo/trip/"))
    ),
    scene(
      Feature.UPLOAD_DROP,
      "uploads files dropped on the open folder",
      startIn("trip/"),
      then([cases.DropFile.make({ file: note }), agree], one(Act.UPLOAD, "note.txt", "photo/trip/"))
    ),
    scene(
      Feature.UPLOAD_DROP,
      "uploads into the column under the files",
      startIn("", { view: ViewMode.COLUMN }),
      then(
        [click("trip"), rest, cases.DropFile.make({ file: note, onto: { spot: Spot.COLUMN, name: "trip" } }), agree],
        one(Act.UPLOAD, "note.txt", "photo/trip/")
      )
    ),
    scene(
      Feature.UPLOAD_FOLDER,
      "uploads a chosen folder",
      startIn("trip/"),
      then(
        [press(Command.UPLOAD_FOLDER, { file: [{ name: "pack/note.txt", text: "Remember the milk." }] }), agree],
        one(Act.UPLOAD, "pack/", "photo/trip/")
      )
    ),
    scene(
      Feature.UPLOAD_RESELECT,
      "goes on with an upload when its file is chosen again",
      startIn("trip/", {}, [cut]),
      then(
        [press(Command.RESELECT, { on: "film.mov", file: [{ name: "film.mov", text: "film" }] })],
        one(Act.UPLOAD, "film.mov", "photo/trip/")
      )
    ),
    scene(
      Feature.DOWNLOAD,
      "downloads a file",
      startIn("trip/"),
      then([click("sun.jpg"), press(Command.DOWNLOAD), agree], one(Act.DOWNLOAD, sun))
    ),
    scene(
      Feature.DOWNLOAD,
      "downloads every file that Select All named",
      startIn("look/"),
      then(
        [press(Command.SELECT_ALL), press(Command.DOWNLOAD), agree],
        one(
          Act.DOWNLOAD,
          nameOf(line("look/")).map((name) => `photo/look/${name}`)
        )
      )
    ),
    scene(
      Feature.DOWNLOAD_FOLDER,
      "downloads a folder",
      startIn("trip/"),
      then([click("day"), press(Command.DOWNLOAD), agree], one(Act.DOWNLOAD, "photo/trip/day/"))
    ),
    scene(
      Feature.DOWNLOAD_ALL,
      "downloads more files than a selection can name",
      {
        desk: { place: DeskPlace.cases.Folder.make({ location: BulkFolder }), look: LookDefault },
        job: []
      },
      then(
        [press(Command.SELECT_ALL), press(Command.DOWNLOAD), agree],
        one(
          Act.DOWNLOAD,
          nameOf(LineOf(world, ListingTarget.cases.Folder.make({ location: BulkFolder }))).map(
            (name) => `paper/bulk/${name}`
          )
        )
      )
    )
  ]

  const previewing = [
    scene(
      Feature.LOOK,
      "shows a file and follows the selection",
      startIn("trip/"),
      then([click("log.txt"), key(Key.SPACE)], {
        dialog: Dialog.LOOK,
        ...shows("log.txt", PreviewKind.TEXT, "We went north.")
      }),
      then([key(Key.DOWN)], { selection: ["sea.jpg"], ...shows("sea.jpg", PreviewKind.IMAGE) }),
      then([key(Key.SPACE)], { dialog: null, preview: null })
    ),
    scene(
      Feature.LOOK,
      "says when there is nothing to show",
      startIn("look/"),
      then([click("raw.bin"), key(Key.SPACE)], { dialog: Dialog.LOOK, ...shows("raw.bin", PreviewKind.NONE) })
    ),
    scene(
      Feature.LOOK_PDF,
      "shows a PDF",
      startIn("look/"),
      then([click("manual.pdf"), key(Key.SPACE)], { dialog: Dialog.LOOK, ...shows("manual.pdf", PreviewKind.PDF) })
    ),
    scene(
      Feature.LOOK_AUDIO,
      "plays a sound",
      startIn("look/"),
      then([click("tune.mp3"), key(Key.SPACE)], { dialog: Dialog.LOOK, ...shows("tune.mp3", PreviewKind.AUDIO) })
    ),
    scene(
      Feature.LOOK_VIDEO,
      "plays a video",
      startIn("look/"),
      then([click("movie.mp4"), key(Key.SPACE)], { dialog: Dialog.LOOK, ...shows("movie.mp4", PreviewKind.VIDEO) })
    ),
    scene(
      Feature.GALLERY_PREVIEW,
      "loads small images and texts by itself, and nothing else",
      startIn("look/", { view: ViewMode.GALLERY }),
      then([click("letter.txt"), rest], shows("letter.txt", PreviewKind.TEXT, "Dear reader, all is well.")),
      then([click("photo.png"), rest], shows("photo.png", PreviewKind.IMAGE)),
      then([click("wide.png"), rest], shows("wide.png", PreviewKind.NONE)),
      then([click("tune.mp3"), rest], shows("tune.mp3", PreviewKind.NONE))
    ),
    scene(
      Feature.IMAGE_GUARD,
      "does not decode an image with too many pixels",
      startIn("look/", { view: ViewMode.GALLERY }),
      then([click("bomb.png"), rest], shows("bomb.png", PreviewKind.NONE))
    ),
    scene(
      Feature.INFO,
      "tells the facts about a file",
      startIn("trip/"),
      then([click("sun.jpg"), press(Command.INFO, { by: Route.KEY })], { info: "sun.jpg" }),
      then([press(Command.INFO, { by: Route.KEY })], { info: null }),
      then([press(Command.INFO, { by: Route.CONTEXT, on: "log.txt" })], { info: "log.txt" })
    ),
    scene(
      Feature.INFO_FOLLOW,
      "tells the facts about whatever is selected next",
      startIn("trip/"),
      then([click("sun.jpg"), press(Command.INFO)], { info: "sun.jpg" }),
      then([click("sea.jpg"), rest], { info: "sea.jpg", selection: ["sea.jpg"] })
    )
  ]

  const telling = ({ action, label, state }: Job) => ({ label, state, action })
  const working = [
    scene(
      Feature.JOB_PANEL,
      "opens and closes the panel with the jobs",
      startIn("", {}, [finished]),
      then([press(Command.JOB_PANEL)], { job: [telling(finished)] }),
      then([press(Command.JOB_PANEL)], { job: null })
    ),
    scene(
      Feature.JOB_CONTROL,
      "cancels a job",
      startIn("", {}, [running]),
      then([press(Command.CANCEL, { on: "plans" })], one(Act.CANCEL, "plans"))
    ),
    scene(
      Feature.JOB_CONTROL,
      "resumes a job",
      startIn("", {}, [stopped]),
      then([press(Command.RESUME, { on: "plans" })], one(Act.RESUME, "plans"))
    ),
    scene(
      Feature.JOB_CONTROL,
      "dismisses a job",
      startIn("", {}, [stopped]),
      then([press(Command.DISMISS, { on: "plans" })], one(Act.DISMISS, "plans"))
    ),
    scene(
      Feature.JOB_CONFLICT,
      "asks what to do with a taken name",
      startIn("", {}, [waiting]),
      then(
        [cases.Answer.make({ choice: ConflictChoice.REPLACE, everyItem: false })],
        one(Act.RESOLVE, "plans", ConflictChoice.REPLACE)
      )
    ),
    scene(
      Feature.JOB_DETAIL,
      "lists what a job could not do",
      startIn("", {}, [failed]),
      then([press(Command.JOB_DETAIL, { on: "old-trip" })], {
        report: world.report.find(({ job }) => job === "old-trip")?.item ?? null
      })
    )
  ]

  const settling = [
    scene(
      Feature.REMOTE_ADD,
      "adds a remote",
      startIn(""),
      then([press(Command.REMOTE_ADD)], { dialog: Dialog.REMOTE }),
      then(
        [
          fill(Field.NAME, "Lab"),
          fill(Field.REGION, "eu-west-1"),
          fill(Field.ACCESS_KEY, "sample-key"),
          fill(Field.SECRET_KEY, "sample-secret"),
          submit
        ],
        { dialog: null, ...one(Act.REMOTE_SAVE, "Lab") }
      )
    ),
    scene(
      Feature.REMOTE_EDIT,
      "changes a remote without asking for its secret again",
      startIn(""),
      then([press(Command.REMOTE_EDIT, { on: "Office" })], { dialog: Dialog.REMOTE }),
      then([fill(Field.NAME, "Office 2"), submit], { dialog: null, ...one(Act.REMOTE_SAVE, "Office 2") })
    ),
    scene(
      Feature.REMOTE_REMOVE,
      "asks before it forgets a remote",
      startIn(""),
      then([press(Command.REMOTE_REMOVE, { on: "Office" })], { dialog: Dialog.REMOTE_REMOVE, done: [] }),
      then([agree], {
        dialog: null,
        sidebar: { remote: ["Home NAS"], bucket: ["archive", "photo"] },
        ...one(Act.REMOTE_REMOVE, "Office")
      })
    ),
    scene(
      Feature.SETTING,
      "opens Settings and closes them",
      startIn(""),
      then([press(Command.SETTING)], { dialog: Dialog.SETTING }),
      then([key(Key.ESCAPE)], { dialog: null })
    ),
    scene(
      Feature.UPDATE,
      "asks for a newer version and remembers to do so each day",
      startIn(""),
      then([press(Command.SETTING), press(Command.UPDATE_CHECK)], {
        dialog: Dialog.SETTING,
        ...one(Act.UPDATE_CHECK, [])
      }),
      then([press(Command.UPDATE_DAILY)], one(Act.UPDATE_CHOOSE, [], "on")),
      then([press(Command.UPDATE_DAILY)], one(Act.UPDATE_CHOOSE, [], "off"))
    ),
    scene(
      Feature.REPORT,
      "stops the reports and allows them again",
      startIn(""),
      then([press(Command.SETTING), press(Command.REPORT_SEND)], {
        dialog: Dialog.SETTING,
        ...one(Act.REPORT_CHOOSE, [], "off")
      }),
      then([press(Command.REPORT_SEND)], one(Act.REPORT_CHOOSE, [], "on"))
    ),
    scene(
      Feature.CACHE_CLEAR,
      "clears the cache",
      startIn(""),
      then([press(Command.SETTING), press(Command.CACHE_CLEAR)], {
        dialog: Dialog.SETTING,
        ...one(Act.CACHE_CLEAR, [])
      })
    ),
    scene(
      Feature.SIGN_IN,
      "opens with the password",
      { ...startIn("trip/"), password: "open sesame" },
      then([press(Command.SIGN_IN, { text: "open sesame" })], { dialog: null, place: path("trip") })
    ),
    scene(
      Feature.WINDOW,
      "asks before it quits while a job runs",
      startIn("", {}, [running]),
      then([press(Command.QUIT)], { dialog: Dialog.QUIT })
    )
  ]
  return [...going, ...looking, ...choosing, ...changing, ...carrying, ...previewing, ...working, ...settling]
}
