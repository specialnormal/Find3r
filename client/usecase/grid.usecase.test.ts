import { expect, it } from "@effect/vitest"

import { SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"
import { ListingId, Revision, type Listing } from "@/shared/dto/listing.dto"

import { LaneOf, PageOf, RevealAt, RowSize, SectionIn, SizeOf, type Frame } from "./grid.usecase"
import { FolderTarget, MakePane } from "./pane.usecase"

const frame = (mode: ViewMode, more: Partial<Frame> = {}): Frame => ({
  mode,
  iconSize: IconSize.MEDIUM,
  itemInfo: false,
  size: { width: 500, height: 300 },
  ...more
})
const target = FolderTarget(SampleLocation)
const listing = (rowCount: number, group: Listing["group"]): Listing => ({
  listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
  revision: Revision.make(1),
  target,
  arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.KIND },
  phase: ListingPhase.COMPLETE,
  rowCount,
  loadedCount: rowCount,
  complete: true,
  sorted: true,
  group,
  failure: null
})

it("fits whole icons in a line, and at least one", () => {
  expect(LaneOf(frame(ViewMode.ICON))).toBe(4)
  expect(LaneOf(frame(ViewMode.ICON, { iconSize: IconSize.LARGE }))).toBe(2)
  expect(LaneOf(frame(ViewMode.ICON, { size: { width: 0, height: 0 } }))).toBe(1)
  expect([LaneOf(frame(ViewMode.LIST)), LaneOf(frame(ViewMode.COLUMN))]).toEqual([1, 1])
  expect(LaneOf(frame(ViewMode.GALLERY))).toBeNull()
})

it("moves by what is on screen", () => {
  expect(PageOf(frame(ViewMode.LIST))).toBe(12)
  expect(PageOf(frame(ViewMode.ICON))).toBe(2)
  expect(PageOf(frame(ViewMode.GALLERY))).toBe(4)
  expect(PageOf(frame(ViewMode.LIST, { size: { width: 0, height: 0 } }))).toBe(1)
})

it("makes room for a line of facts under icons only", () => {
  const more = (mode: ViewMode) => RowSize(frame(mode, { itemInfo: true })) - RowSize(frame(mode))
  expect([more(ViewMode.ICON), more(ViewMode.LIST), more(ViewMode.GALLERY)]).toEqual([15, 0, 0])
})

it("gives headers between icons a height of their own, and takes new groups under an old revision", () => {
  const icon = frame(ViewMode.ICON)
  const pane = {
    ...MakePane(1, target),
    listing: listing(7, [
      { label: "Today", count: 5 },
      { label: "Older", count: 2 }
    ])
  }
  const size = SizeOf(icon, pane, SectionIn(icon, pane))
  expect(size).toEqual([30, 120, 120, 30, 120])
  expect(SizeOf(icon, pane, SectionIn(icon, pane))).toBe(size)
  const next = { ...pane, listing: listing(7, [{ label: "Yesterday", count: 7 }]) }
  expect(SizeOf(icon, next, SectionIn(icon, next))).toEqual([30, 120, 120])
  const list = frame(ViewMode.LIST)
  expect(SizeOf(list, pane, SectionIn(list, pane))).toBeUndefined()
  const plain = { ...pane, listing: listing(7, []) }
  expect(SizeOf(icon, plain, SectionIn(icon, plain))).toBeUndefined()
  expect(SectionIn(icon, MakePane(1, target)).line).toBe(0)
})

it("shows the header with the first row of a group where the row stays in sight", () => {
  const pane = {
    ...MakePane(1, target),
    listing: listing(7, [
      { label: "Today", count: 5 },
      { label: "Older", count: 2 }
    ])
  }
  const list = SectionIn(frame(ViewMode.LIST), pane)
  expect([RevealAt(list, 0, false), RevealAt(list, 5, false), RevealAt(list, 5, true)]).toEqual([0, 7, 6])
  expect(RevealAt(SectionIn(frame(ViewMode.GALLERY), pane), 5, true)).toBe(5)
})
