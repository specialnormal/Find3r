import { expect, it } from "@effect/vitest"

import { ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { PaneConfig } from "@/client/config/finder.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { ListingId, Revision, type Listing } from "@/shared/dto/listing.dto"
import type { Row } from "@/shared/dto/object.dto"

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

type Page = Pane["page"][number]

const otherId = ListingId.make("00000001-0000-4000-8000-000000000002")
const listingWith = (id: ListingId, rowCount: number, revision = 1): Listing => ({
  ...listing(rowCount, revision),
  listingId: id
})
const pageOf = (number: number, id: ListingId, revision: number, rows: Row[]): Page => ({
  number,
  listingId: id,
  revision: Revision.make(revision),
  rowCount: rows.length,
  row: rows
})
const paneOf = (rows: Listing | null, pages: Page[]): Pane => ({
  ...live,
  listing: rows,
  page: pages,
  first: 0,
  last: 60
})

/** Copy of the scan RowDrawn used before the cached index, kept independent of the usecase helpers. */
const drawnByScan = (pane: Pane, index: number): Row | undefined => {
  const number = Math.floor(index / PaneConfig.PAGE)
  const page = pane.page.find((item) => item.number === number)
  const row = index < 0 ? undefined : page?.row[index % PaneConfig.PAGE]
  if (!page || !row) return row
  const current =
    pane.listing !== null && page.listingId === pane.listing.listingId && page.revision === pane.listing.revision
  if (current) return row
  const age = (item: Page) => (item.listingId === pane.listing?.listingId ? item.revision : 0)
  const ageHere = age(page)
  const elsewhere = pane.page.some((other) => {
    const newer = age(other) - ageHere || page.number - other.number
    return other !== page && newer > 0 && other.row.some(({ key }) => key === row.key)
  })
  return elsewhere ? undefined : row
}

type Counter = { item: number; iterator: number }
const track = (rows: Row[]) => {
  const counter: Counter = { item: 0, iterator: 0 }
  const proxy = new Proxy(rows, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) counter.iterator++
      else if (typeof property === "string" && /^\d+$/.test(property)) counter.item++
      return Reflect.get(target, property, receiver)
    }
  })
  return { rows: proxy, counter }
}
const reset = (counter: Counter) => {
  counter.item = 0
  counter.iterator = 0
}

it("draws the lower page on equal age and hides the higher one", () => {
  const old = pageOf(0, listingId, 2, row(0, 1, "dup-"))
  const same = pageOf(1, listingId, 2, row(0, 1, "dup-"))
  const pane = paneOf(listing(400, 3), [old, same])
  expect(RowDrawn(pane, 0)).toBe(old.row[0])
  expect(RowDrawn(pane, PaneConfig.PAGE)).toBeUndefined()
})

it("draws nothing for missing pages or empty row lists", () => {
  expect(RowDrawn(paneOf(listing(400, 1), []), 0)).toBeUndefined()
  expect(RowDrawn(paneOf(listing(400, 1), [pageOf(0, listingId, 1, [])]), 0)).toBeUndefined()
  expect(RowDrawn(paneOf(null, [pageOf(0, listingId, 1, row(0, 1))]), 0)?.name).toBe("0.txt")
})

it("matches the original stale-page scan across random pages, revisions, ties and duplicate keys", () => {
  let state = 0x12345678
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
  const pick = (size: number) => Math.floor(next() * size)
  const randomRows = () => Array.from({ length: pick(15) }, () => ObjectRow(`k${pick(12)}.txt`, 1))
  const check = (pane: Pane, limit: number) => {
    for (let index = -1; index < limit; index++) {
      const actual = RowDrawn(pane, index)
      const expected = drawnByScan(pane, index)
      if (actual !== expected) throw new Error(`index ${index}: expected ${expected?.name}, got ${actual?.name}`)
    }
  }
  for (let testCase = 0; testCase < 80; testCase++) {
    const pages: Page[] = Array.from({ length: pick(7) }, () => {
      const id = pick(2) === 0 ? listingId : otherId
      return pageOf(pick(7), id, 1 + pick(4), randomRows())
    })
    const id = pick(2) === 0 ? listingId : otherId
    const facts = next() < 0.2 ? null : listingWith(id, 400, 1 + pick(4))
    const pane = paneOf(facts, pages)
    const maxNumber = pages.reduce((max, page) => Math.max(max, page.number), 0)
    const limit = (maxNumber + 2) * PaneConfig.PAGE + 5
    check(pane, limit)
    if (facts) {
      // The same page array survives a listing revision or identity change, so the cache must revalidate.
      check({ ...pane, listing: { ...facts, revision: Revision.make(facts.revision + 1) } }, limit)
      const other = id === listingId ? otherId : listingId
      check({ ...pane, listing: { ...facts, listingId: other } }, limit)
    }
    check({ ...pane, listing: null }, limit)
  }
})

it("builds the stale index lazily, caches it, and does not build it for current rows", () => {
  const staleRows = track(
    Array.from({ length: PaneConfig.PAGE }, (_, index) => ObjectRow(index === 0 ? "same.txt" : `s${index}.txt`, index))
  )
  const currentRows = track([ObjectRow("same.txt", 1)])
  const pages = [pageOf(0, listingId, 1, staleRows.rows), pageOf(1, listingId, 2, currentRows.rows)]
  const pane = paneOf(listing(400, 2), pages)

  // Current row: the fast path returns before any stale page is read.
  expect(RowDrawn(pane, PaneConfig.PAGE)?.name).toBe("same.txt")
  expect(currentRows.counter.item).toBe(1)
  expect(staleRows.counter.item).toBe(0)
  expect(currentRows.counter.iterator).toBe(0)
  expect(staleRows.counter.iterator).toBe(0)

  reset(currentRows.counter)
  reset(staleRows.counter)
  // First stale row builds the index once: one pass over every held page, then every row once.
  expect(RowDrawn(pane, 0)).toBeUndefined()
  expect(staleRows.counter.iterator).toBe(1)
  expect(currentRows.counter.iterator).toBe(1)
  expect(staleRows.counter.item).toBe(PaneConfig.PAGE + 1)
  expect(currentRows.counter.item).toBe(1)

  reset(currentRows.counter)
  reset(staleRows.counter)
  // Repeated draws reuse the cached index: only the queried row is read.
  expect(RowDrawn(pane, 0)).toBeUndefined()
  expect(RowDrawn(pane, 0)).toBeUndefined()
  expect(staleRows.counter.item).toBe(2)
  expect(staleRows.counter.iterator).toBe(0)
  expect(currentRows.counter.item).toBe(0)
  expect(currentRows.counter.iterator).toBe(0)
})

it("keeps the stale index bounded by held pages however many rows the folder has", () => {
  const tracked = Array.from({ length: PaneConfig.KEEP }, (_, page) =>
    track(
      Array.from({ length: PaneConfig.PAGE }, (_, index) =>
        ObjectRow(`${page === 0 ? "old" : "new"}-${index}.txt`, index)
      )
    )
  )
  const pages = tracked.map(({ rows }, page) => pageOf(page, listingId, page === 0 ? 1 : 2, rows))
  const pane = paneOf(listing(250_000, 2), pages)
  expect(RowDrawn(pane, 0)?.name).toBe("old-0.txt")
  const readAll = tracked.reduce((sum, { counter }) => sum + counter.item, 0)
  expect(readAll).toBe(PaneConfig.KEEP * PaneConfig.PAGE + 1)
  expect(tracked.reduce((sum, { counter }) => sum + counter.iterator, 0)).toBe(PaneConfig.KEEP)

  for (const { counter } of tracked) reset(counter)
  expect(RowDrawn(pane, 0)?.name).toBe("old-0.txt")
  expect(tracked.reduce((sum, { counter }) => sum + counter.item, 0)).toBe(1)
  expect(tracked.reduce((sum, { counter }) => sum + counter.iterator, 0)).toBe(0)
})

it("revalidates the stale index when listing id, revision or page array changes", () => {
  const oldRows = track([ObjectRow("shared.txt", 1), ObjectRow("only-old.txt", 2)])
  const newRows = track([ObjectRow("shared.txt", 3)])
  const pages = [pageOf(0, listingId, 5, oldRows.rows), pageOf(1, otherId, 2, newRows.rows)]
  const onMain = paneOf(listingWith(listingId, 400, 2), pages)
  expect(RowDrawn(onMain, 0)?.name).toBe("shared.txt")
  expect(oldRows.counter.iterator).toBe(1)
  expect(newRows.counter.iterator).toBe(1)

  reset(oldRows.counter)
  reset(newRows.counter)
  expect(RowDrawn(onMain, 0)?.name).toBe("shared.txt")
  expect(oldRows.counter.item).toBe(1)
  expect(oldRows.counter.iterator).toBe(0)

  reset(oldRows.counter)
  reset(newRows.counter)
  expect(RowDrawn({ ...onMain, listing: listingWith(listingId, 400, 3) }, 0)?.name).toBe("shared.txt")
  expect(oldRows.counter.iterator).toBe(1)
  expect(newRows.counter.iterator).toBe(1)

  // Another listing makes the old page older than the new one, hiding the shared key.
  expect(RowDrawn({ ...onMain, listing: listingWith(otherId, 400, 2) }, 0)).toBeUndefined()
  // Without a listing every page has age 0, so the lower page number wins the tie.
  expect(RowDrawn({ ...onMain, listing: null }, 0)?.name).toBe("shared.txt")

  // A replaced page array is another identity and must not reuse the old index.
  const freshPage = pageOf(1, listingId, 6, [ObjectRow("shared.txt", 3)])
  const replaced = paneOf(listingWith(listingId, 400, 2), [pages[0] ?? pageOf(0, listingId, 5, []), freshPage])
  expect(RowDrawn(replaced, 0)).toBeUndefined()
})
