import { expect, it } from "@effect/vitest"

import { ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { PaneConfig } from "@/client/config/finder.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { ListingId, Revision, type Listing } from "@/shared/dto/listing.dto"

import {
  Adopt,
  Ask,
  DropNeed,
  FolderTarget,
  IndexOf,
  IsLoading,
  MakePane,
  PaneState,
  PutWindow,
  RowAt,
  RowDrawn,
  RowsBetween,
  SearchTarget,
  type Pane
} from "./pane.usecase"

const target = FolderTarget(SampleLocation)
const listingId = ListingId.make("00000001-0000-4000-8000-000000000001")
const listing = (rowCount: number, revision = 1, phase: Listing["phase"] = ListingPhase.COMPLETE): Listing => ({
  listingId,
  revision: Revision.make(revision),
  target,
  arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE },
  phase,
  rowCount,
  loadedCount: rowCount,
  complete: phase === ListingPhase.COMPLETE,
  sorted: true,
  group: [],
  failure: null
})
const row = (offset: number, count: number, tag = "") =>
  Array.from({ length: count }, (_, index) => ObjectRow(`${tag}${offset + index}.txt`, 1))
const window = (offset: number, count: number, revision = 1, tag = "") => ({
  listingId,
  revision: Revision.make(revision),
  offset,
  row: row(offset, count, tag)
})
const opened = (rowCount: number) => Adopt(live, listing(rowCount))
const offsetOf = (pane: Pane) => Ask(pane)[1].map(({ offset }) => offset)
const see = (pane: Pane, first: number, last: number): Pane => ({ ...pane, first, last })
const live = { ...MakePane(1, target), state: PaneState.LIVE }

it("never takes rows that were read again for a copy again", () => {
  const copy = { ...listing(3, 1, ListingPhase.LOADING), seen: { epoch: 0, label: "24 Dec 2026, 14:02" } }
  expect(Adopt(Adopt(live, copy), listing(3)).listing?.seen).toBeUndefined()
  expect(Adopt(Adopt(live, listing(3)), copy).listing).toEqual(listing(3))
  // A folder that was opened again is another listing.
  const next = { ...copy, listingId: ListingId.make("00000001-0000-4000-8000-000000000002") }
  expect(Adopt(Adopt(live, listing(3)), next).listing).toEqual(next)
})

it("asks for the visible window and its neighbours only", () => {
  const pane = see(opened(100_000), 50_000, 50_040)
  expect(offsetOf(pane)).toEqual([49_800, 50_000])
  const held = PutWindow(PutWindow(pane, window(49_800, 200)), window(50_000, 200))
  expect(offsetOf(held)).toEqual([])
  expect(RowAt(held, 50_007)?.name).toBe("50007.txt")
  expect(IndexOf(held, "49900.txt")).toBe(49_900)
  expect(IndexOf(held, "7.txt")).toBeUndefined()
  expect(RowAt(held, 7)).toBeUndefined()
  expect(RowAt(held, -1)).toBeUndefined()
})

it("reads the last window again when more rows arrive", () => {
  const pane = PutWindow(see(Adopt(live, listing(150, 1, ListingPhase.LOADING)), 0, 30), window(0, 150))
  expect(offsetOf(pane)).toEqual([])
  expect(offsetOf(Adopt(pane, listing(400, 1, ListingPhase.LOADING)))).toEqual([0])
})

it("asks once for each window until it arrives or is given up", () => {
  const [waiting, need] = Ask(opened(50))
  expect(need).toHaveLength(1)
  expect(offsetOf(waiting)).toEqual([])
  expect(offsetOf(DropNeed(waiting, { listingId, revision: Revision.make(1), offset: 0 }))).toEqual([0])
  expect(PutWindow(waiting, window(0, 50)).asked).toEqual([])
})

it("does not hammer a server that answers with fewer rows than it counted", () => {
  expect(offsetOf(PutWindow(opened(50), window(0, 40)))).toEqual([])
})

it("reads everything again when the folder was opened anew", () => {
  const pane = PutWindow(opened(50), window(0, 50))
  const again = Adopt(pane, { ...listing(50), listingId: ListingId.make("00000001-0000-4000-8000-000000000002") })
  expect(RowAt(again, 0)).toBeDefined()
  expect(offsetOf(again)).toEqual([0])
})

it("keeps showing old rows after a re-sort until the new ones arrive", () => {
  const pane = PutWindow(see(opened(50), 0, 30), window(0, 50))
  const sorted = Adopt(pane, listing(50, 2))
  expect(RowAt(sorted, 0)?.name).toBe("0.txt")
  expect(offsetOf(sorted)).toEqual([0])
  expect(RowAt(PutWindow(sorted, window(0, 50, 2, "new-")), 0)?.name).toBe("new-0.txt")
})

it("discards windows and facts from a revision that has passed", () => {
  const pane = Adopt(opened(50), listing(50, 3))
  expect(PutWindow(pane, window(0, 50, 2))).toEqual(pane)
  expect(Adopt(pane, listing(50, 2))).toBe(pane)
})

it("drops rows beyond the new end, and all of them when nothing is left", () => {
  const pane = PutWindow(PutWindow(see(opened(400), 0, 399), window(0, 200)), window(200, 200))
  expect(RowAt(Adopt(pane, listing(150, 2)), 250)).toBeUndefined()
  const empty = Adopt(pane, listing(0, 2))
  expect(RowAt(empty, 0)).toBeUndefined()
  expect(offsetOf(empty)).toEqual([])
})

it("forgets far windows while scrolling", () => {
  let pane = opened(100_000)
  for (let offset = 0; offset < 20 * PaneConfig.PAGE; offset += PaneConfig.PAGE) {
    pane = PutWindow(see(pane, offset, offset + 40), window(offset, PaneConfig.PAGE))
  }
  expect(pane.page).toHaveLength(PaneConfig.KEEP)
  expect(RowAt(pane, 0)).toBeUndefined()
  expect(RowAt(pane, 19 * PaneConfig.PAGE)).toBeDefined()
})

it("answers a range only when every row is here", () => {
  const pane = PutWindow(opened(400), window(0, 200))
  expect(RowsBetween(pane, 10, 13)?.map(({ name }) => name)).toEqual(["10.txt", "11.txt", "12.txt"])
  expect(RowsBetween(pane, 190, 210)).toBeUndefined()
})

it("searches below the open folder and is loading until it has an answer", () => {
  const search = SearchTarget({ ...SampleLocation }, "ภาพ 1")
  expect(search).toMatchObject({ _tag: "Search", start: "%E0%B8%A0%E0%B8%B2%E0%B8%9E%201" })
  const pane = MakePane(1, search)
  expect(IsLoading(pane)).toBe(true)
  expect(IsLoading({ ...pane, problem: "No." })).toBe(false)
  expect(IsLoading(opened(3))).toBe(false)
  expect(offsetOf(pane)).toEqual([])
})

it("draws no row twice while old rows wait for their replacements", () => {
  const old = PutWindow(PutWindow(see(opened(400), 0, 399), window(0, 200)), window(200, 200))
  const moved = Adopt(old, listing(401, 2))
  // One row came in at the top, so the last one of the first window begins the second one now.
  const next = { ...window(200, 200, 2), row: [...row(199, 1), ...row(200, 199)] }
  const half = PutWindow(moved, next)
  expect(RowDrawn(half, 200)?.name).toBe("199.txt")
  expect(RowAt(half, 199)?.name).toBe("199.txt")
  expect(RowDrawn(half, 199)).toBeUndefined()
  expect(RowDrawn(half, 198)?.name).toBe("198.txt")
  // Two windows of listings that are both gone, as after the server was started again twice.
  const other = { ...listing(400), listingId: ListingId.make("00000001-0000-4000-8000-000000000002") }
  const again = Adopt(half, other)
  const name = Array.from({ length: 400 }, (_, index) => RowDrawn(again, index)?.name).filter(Boolean)
  expect(new Set(name).size).toBe(name.length)
  expect(name).toHaveLength(399)
})
