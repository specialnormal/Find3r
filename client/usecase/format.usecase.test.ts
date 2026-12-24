import { expect, it } from "@effect/vitest"

import { FolderRow, ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { ListingId, ManifestId, Revision, type Listing } from "@/shared/dto/listing.dto"

import { ItemText, PartialOf, SizeText, SplitName, StatusText } from "./format.usecase"
import { Adopt, FolderTarget, MakePane } from "./pane.usecase"
import { Freeze, NoChoice, PickRange, PickRow, ToggleRow } from "./selection.usecase"

const pane = MakePane(1, FolderTarget(SampleLocation))
const holding = (phase: ListingPhase, rowCount: number, loadedCount = rowCount, filter = "") => {
  const listing: Listing = {
    listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
    revision: Revision.make(1),
    target: pane.target,
    arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter, group: GroupField.NONE },
    phase,
    rowCount,
    loadedCount,
    complete: phase === ListingPhase.COMPLETE,
    sorted: false,
    group: [],
    failure: null
  }
  return Adopt(pane, listing)
}

it.each([
  [0, "0 bytes"],
  [1, "1 byte"],
  [999, "999 bytes"],
  [1_000, "1 KB"],
  [999_950, "1 MB"],
  [2_400_000, "2.4 MB"],
  [7_516_192_768, "7.52 GB"],
  [5_497_558_138_880, "5.5 TB"]
])("writes %d bytes as %s", (size, text) => {
  expect(SizeText(size)).toBe(text)
})

it("counts what is here and says when it is not everything", () => {
  expect(StatusText(pane, NoChoice)).toBe("Loading…")
  expect(StatusText({ ...pane, problem: "Down." }, NoChoice)).toBe("")
  expect(StatusText(holding(ListingPhase.COMPLETE, 1), NoChoice)).toBe("1 item")
  expect(StatusText(holding(ListingPhase.LOADING, 12_000), NoChoice)).toBe("12,000 items loaded, loading more…")
  expect(StatusText(holding(ListingPhase.PAUSED, 100_000), NoChoice)).toBe("100,000 items loaded, paused, more exist")
  expect(StatusText(holding(ListingPhase.COMPLETE, 3, 40, "a"), NoChoice)).toBe("3 of 40 items")
})

it("says how old a copy is and whether it is being checked, and never calls it partial", () => {
  const copy = (phase: ListingPhase) => {
    const { listing, ...rest } = holding(phase, 1_200)
    const seen = { epoch: 0, label: "24 Dec 2026, 14:02" }
    return { ...rest, listing: listing && { ...listing, seen } }
  }
  expect(StatusText(copy(ListingPhase.LOADING), NoChoice)).toBe("1,200 items, as of 24 Dec 2026, 14:02, checking…")
  expect(StatusText(copy(ListingPhase.FAILED), NoChoice)).toBe("1,200 items, as of 24 Dec 2026, 14:02, not updated")
  expect(PartialOf(copy(ListingPhase.FAILED))).toMatchObject({ partial: false, retry: true })
})

it("describes the selection by count and known size", () => {
  const full = holding(ListingPhase.COMPLETE, 9)
  expect(StatusText(full, PickRow(FolderRow("a/"), 0))).toBe("1 of 9 selected")
  expect(StatusText(full, PickRange(NoChoice, [ObjectRow("a", 400), ObjectRow("b", 800)], 1))).toBe(
    "2 of 9 selected, 1 KB"
  )
})

it("never lets Select All sound like the whole bucket", () => {
  const manifest = {
    manifestId: ManifestId.make("00000002-0000-4000-8000-000000000001"),
    listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
    revision: Revision.make(1),
    start: 0,
    end: 42_000,
    count: 42_000,
    folderCount: 0,
    size: 0,
    moreExist: true
  }
  const all = Freeze(NoChoice, manifest)
  const loading = holding(ListingPhase.LOADING, 42_000)
  expect(StatusText(loading, all)).toBe("42,000 loaded items selected, more exist")
  expect(StatusText(loading, ToggleRow(all, ObjectRow("a", 1), 0) ?? all)).toBe("41,999 of 42,000 selected, more exist")
})

it("offers a way out of a partial folder", () => {
  expect(PartialOf(holding(ListingPhase.PAUSED, 9))).toMatchObject({ partial: true, more: true, search: true })
  expect(PartialOf(holding(ListingPhase.FULL, 9))).toMatchObject({ more: false, search: true })
  expect(PartialOf(holding(ListingPhase.FAILED, 9))).toMatchObject({ retry: true })
  expect(PartialOf(holding(ListingPhase.COMPLETE, 9))).toMatchObject({ partial: false, search: false })
  expect(PartialOf(pane).partial).toBe(false)
  expect(ItemText(0)).toBe("0 items")
})

it("says that groups come later while the rows are unsorted", () => {
  const { listing } = holding(ListingPhase.LOADING, 9)
  if (!listing) throw new Error("not open")
  const later = (group: GroupField, sorted: boolean) =>
    PartialOf({ ...pane, listing: { ...listing, sorted, arrangement: { ...listing.arrangement, group } } }).later
  expect([later(GroupField.KIND, false), later(GroupField.KIND, true), later(GroupField.NONE, false)]).toEqual([
    true,
    false,
    false
  ])
  expect(PartialOf(pane).later).toBe(false)
})

it("cuts a long name in its middle and never inside a letter", () => {
  expect(SplitName("short.txt")).toEqual(["short.txt", ""])
  const name = "Meeting notes from the quarterly session.txt"
  expect(SplitName(name)).toEqual(["Meeting notes from the quarterly se", "ssion.txt"])
  const thai = "รายงานการประชุมคณะกรรมการบริหารโครงการที่น้ำ"
  const [head, tail] = SplitName(thai)
  expect(head + tail).toBe(thai)
  // A mark that belongs to the letter before it would show up alone at the start.
  expect(tail).not.toMatch(/^\p{M}/u)
})
