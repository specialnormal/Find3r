import { expect, it } from "@effect/vitest"

import { FolderRow, ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { Action } from "@/client/config/keyboard.config"
import { ListingPhase } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"
import { FolderPrefix } from "@/shared/dto/key.dto"
import { ListingId, Revision, type Listing } from "@/shared/dto/listing.dto"
import type { Row } from "@/shared/dto/object.dto"

import { CanDo, ClaimsKey, HintOf, MenuOf } from "./action.usecase"
import { Adopt, FolderTarget, MakePane } from "./pane.usecase"
import { NoChoice, PickRow, See } from "./selection.usecase"
import { StartModel, type FinderModel } from "./state.usecase"

const folder = FolderRow("trip/")
const file = ObjectRow("a.txt", 12)
const unsafe: Row = { ...ObjectRow("../x", 1), addressable: false }

const listing: Listing = {
  listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
  revision: Revision.make(1),
  target: FolderTarget(SampleLocation),
  arrangement: StartModel.arrangement,
  phase: ListingPhase.COMPLETE,
  rowCount: 3,
  loadedCount: 3,
  complete: true,
  sorted: true,
  group: [],
  failure: null
}
const root: FinderModel = { ...StartModel, pane: [Adopt(MakePane(1, FolderTarget(SampleLocation)), listing)] }
const inside: FinderModel = {
  ...root,
  pane: [MakePane(1, FolderTarget({ ...SampleLocation, prefix: FolderPrefix.make("trip/") }))]
}
const picked = (...row: ReadonlyArray<Row>): FinderModel => ({ ...root, choice: See({ ...NoChoice, row }, listing) })
const allowed = (model: FinderModel) => Object.values(Action).filter((action) => CanDo(model, action))

it("offers nothing that needs a folder before one is open", () => {
  const free = [Action.VIEW_ICON, Action.VIEW_COLUMN, Action.VIEW_GALLERY, Action.CLEAR, Action.SETTING]
  expect(allowed(StartModel)).toEqual(free)
})

it.each([
  { name: "one file", model: picked(file), yes: [Action.OPEN, Action.RENAME, Action.LOOK, Action.DOWNLOAD], no: [] },
  { name: "one folder", model: picked(folder), yes: [Action.OPEN, Action.DELETE, Action.COPY], no: [Action.DOWNLOAD] },
  {
    name: "several items",
    model: picked(file, folder),
    yes: [Action.DELETE, Action.COPY, Action.INFO],
    no: [Action.OPEN, Action.RENAME, Action.LOOK]
  },
  {
    name: "a name that cannot be reached safely",
    model: picked(unsafe),
    yes: [],
    no: [Action.OPEN, Action.RENAME, Action.DELETE, Action.COPY, Action.DOWNLOAD, Action.LOOK, Action.INFO]
  },
  { name: "nothing in the root", model: root, yes: [Action.UPLOAD, Action.SEARCH, Action.INFO], no: [Action.PARENT] },
  { name: "nothing in a folder", model: inside, yes: [Action.INFO, Action.PARENT], no: [Action.DELETE, Action.PASTE] }
])("knows what $name allows", ({ model, no, yes }) => {
  const can = allowed(model)
  expect(can).toEqual(expect.arrayContaining(yes))
  expect(can.filter((action) => no.some((one) => one === action))).toEqual([])
})

it("lets nothing act on a selection that may still change", () => {
  const using = [Action.OPEN, Action.RENAME, Action.DELETE, Action.COPY, Action.DOWNLOAD]
  const one = picked(file)
  expect(using.filter((action) => CanDo(one, action))).toEqual(using)
  for (const model of [
    { ...one, quest: { id: 1, seek: null } },
    { ...one, awaited: 9 },
    { ...one, choice: { ...one.choice, seen: null } },
    { ...one, choice: See(one.choice, { ...listing, revision: Revision.make(2) }) }
  ]) {
    expect(using.filter((action) => CanDo(model, action))).toEqual([])
    expect([CanDo(model, Action.INFO), CanDo(model, Action.LOOK)]).toEqual([true, true])
  }
})

it("pastes only after a copy", () => {
  const clipboard = { source: SampleLocation, choice: PickRow(file, 0) }
  expect(CanDo(root, Action.PASTE)).toBe(false)
  expect(CanDo({ ...root, clipboard }, Action.PASTE)).toBe(true)
})

it("leaves a useless shortcut to the browser, but never lets Back leave the app", () => {
  expect(ClaimsKey(root, Action.COPY)).toBe(false)
  expect(ClaimsKey(picked(file), Action.COPY)).toBe(true)
  expect(ClaimsKey(root, Action.BACK)).toBe(true)
  expect(ClaimsKey({ ...root, mode: ViewMode.ICON }, Action.VIEW_ICON)).toBe(false)
})

it("fills the menu for the selection, or for the folder without one", () => {
  const value = (model: FinderModel) => MenuOf(model).map((group) => group.map((one) => one.value))
  expect(value(picked(file)).at(-1)).toEqual([Action.DELETE])
  expect(value(root)[0]).toEqual([Action.NEW_FOLDER, Action.UPLOAD])
  expect(value(root).at(-1)).toEqual([Action.VIEW_OPTION])
  expect(value(root).flat()).not.toContain(Action.PASTE)
  const clipboard = { source: SampleLocation, choice: PickRow(file, 0) }
  expect(MenuOf({ ...root, clipboard }).flat()).toContainEqual({ value: Action.PASTE, label: "Paste", disabled: false })
  expect(MenuOf(root).flat()).toContainEqual({ value: Action.INFO, label: "Get Info", disabled: false })
  expect([HintOf(Action.COPY), HintOf(Action.UPLOAD)]).toEqual(["⌘C", ""])
})
