import { expect, it } from "@effect/vitest"

import { Action } from "@/client/config/keyboard.config"
import { PickMenu } from "@/client/config/menu.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"

import { PickedFrom, PickOf } from "./menu.usecase"
import { FinderMessage, StartModel } from "./state.usecase"

const model = {
  ...StartModel,
  mode: ViewMode.GALLERY,
  arrangement: { field: SortField.SIZE, order: SortOrder.DESCENDING, filter: "", group: GroupField.KIND }
}
const ticked = (menu: PickMenu) =>
  PickOf(model, menu).map((list) => list.filter(({ checked }) => checked).map(({ label }) => label))

it("ticks what is chosen now", () => {
  expect(ticked(PickMenu.VIEW)).toEqual([["as Gallery"]])
  expect(ticked(PickMenu.GROUP)).toEqual([[], ["Kind"]])
  expect(ticked(PickMenu.SORT)).toEqual([["Size"], ["Descending"]])
  expect(PickOf(model, PickMenu.VIEW)[0]?.map(({ hint }) => hint)).toEqual(["⌘1", "⌘2", "⌘3", "⌘4"])
})

it("offers no group that is a sort, and no sort that is none", () => {
  const value = (menu: PickMenu) => PickOf(model, menu).map((list) => list.map((item) => item.value))
  expect(value(PickMenu.GROUP)).toEqual([["none"], ["name", "kind", "modified", "size"]])
  expect(value(PickMenu.SORT)).toEqual([
    ["name", "kind", "modified", "size"],
    ["ascending", "descending"]
  ])
})

it("tells what a picked item asks for", () => {
  expect(PickedFrom(PickMenu.VIEW, "list")).toEqual(FinderMessage.Acted({ action: Action.VIEW_LIST }))
  expect(PickedFrom(PickMenu.GROUP, "none")).toEqual(FinderMessage.PickedGroup({ group: GroupField.NONE }))
  expect(PickedFrom(PickMenu.SORT, "name")).toEqual(FinderMessage.PickedSort({ field: SortField.NAME }))
  expect(PickedFrom(PickMenu.SORT, "ascending")).toEqual(FinderMessage.PickedOrder({ order: SortOrder.ASCENDING }))
  expect(PickedFrom(PickMenu.SORT, "none")).toBeUndefined()
})
