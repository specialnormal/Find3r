import { expect, it } from "@effect/vitest"

import { FolderRow, ObjectRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { GroupField, ListingLimit, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { ListingId, ManifestId, Revision, type Listing } from "@/shared/dto/listing.dto"

import { Adopt, FolderTarget, MakePane } from "./pane.usecase"
import {
  ChoiceCount,
  Freeze,
  HasFolder,
  HasUnsafe,
  IsChosen,
  NoChoice,
  OnlyRow,
  PickRange,
  PickRow,
  Resettle,
  ToggleRow,
  ToSelection
} from "./selection.usecase"

const row = Array.from({ length: 5 }, (_, index) => ObjectRow(`${index}.txt`, 10))
const [first = FolderRow("x/"), second = FolderRow("y/")] = row
const manifest = {
  manifestId: ManifestId.make("00000002-0000-4000-8000-000000000001"),
  listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
  revision: Revision.make(1),
  start: 0,
  end: 42_000,
  count: 42_000,
  folderCount: 1,
  size: 9,
  moreExist: true
}
const listing = (rowCount: number, revision: number): Listing => ({
  listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
  revision: Revision.make(revision),
  target: FolderTarget(SampleLocation),
  arrangement: { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE },
  phase: ListingPhase.LOADING,
  rowCount,
  loadedCount: rowCount,
  complete: false,
  sorted: false,
  group: [],
  failure: null
})

it("picks, adds and removes rows by key", () => {
  const one = PickRow(first, 0)
  expect(OnlyRow(one)).toBe(first)
  const two = ToggleRow(one, second, 1) ?? NoChoice
  expect(ToSelection(two)).toMatchObject({ _tag: "Pick", key: ["0.txt", "1.txt"] })
  expect(OnlyRow(two)).toBeUndefined()
  expect(IsChosen(two, second, 99)).toBe(true)
  expect(ToggleRow(two, first, 0)?.row).toEqual([second])
  expect(ToSelection(NoChoice)).toBeUndefined()
})

it("extends from where the selection started, not from where the keyboard is", () => {
  const range = PickRange(PickRow(first, 0), row.slice(0, 3), 2)
  expect(range).toMatchObject({ anchor: 0, cursor: 2 })
  expect(PickRange(range, row, 4)).toMatchObject({ anchor: 0, cursor: 4 })
  expect(PickRange(NoChoice, row.slice(3, 4), 3).anchor).toBe(3)
})

it("names at most as many rows as one request may hold", () => {
  const full = PickRange(
    NoChoice,
    Array.from({ length: ListingLimit.SELECTION }, (_, i) => ObjectRow(`f${i}`, 1)),
    0
  )
  expect(ToggleRow(full, first, 0)).toBeUndefined()
})

it("takes rows out of a frozen selection and puts them back", () => {
  const all = Freeze(NoChoice, manifest, [])
  expect(ChoiceCount(all)).toBe(42_000)
  expect(HasFolder(all)).toBe(true)
  const less = ToggleRow(all, first, 0) ?? NoChoice
  expect(ToSelection(less)).toMatchObject({ _tag: "Manifest", except: ["0.txt"] })
  expect(ChoiceCount(less)).toBe(41_999)
  expect(IsChosen(less, first, 0)).toBe(false)
  expect(IsChosen(less, second, 1)).toBe(true)
  expect(ToggleRow(less, first, 0)).toMatchObject({ frozen: { except: [] } })
  expect(ToggleRow(all, first, 42_001)).toBeUndefined()
  expect(ToggleRow(Freeze(NoChoice, { ...manifest, end: 1, count: 1 }, []), first, 0)).toBe(NoChoice)
})

it("keeps named rows after a re-sort but forgets offsets", () => {
  const pane = Adopt(MakePane(1, FolderTarget(SampleLocation)), listing(5, 1))
  const one = PickRow(first, 0)
  expect(Resettle(one, pane, listing(6, 1))).toBe(one)
  expect(Resettle(one, pane, listing(5, 2))).toEqual({ ...one, anchor: null, cursor: null })
})

it("drops a frozen selection as soon as the rows change places, even when their number stays", () => {
  const pane = Adopt(MakePane(1, FolderTarget(SampleLocation)), listing(5, 1))
  const whole = Freeze(NoChoice, { ...manifest, end: 5, count: 5 }, [])
  expect(Resettle(whole, pane, listing(9, 1))).toBe(whole)
  expect(Resettle(whole, pane, listing(5, 2))).toBe(NoChoice)
  expect(Resettle(Freeze(NoChoice, { ...manifest, start: 1, end: 3, count: 2 }, []), pane, listing(5, 2))).toBe(
    NoChoice
  )
})

it("notices rows no operation accepts", () => {
  expect(HasUnsafe(PickRow({ ...first, addressable: false }, 0))).toBe(true)
  expect(HasUnsafe(PickRow(first, 0))).toBe(false)
  expect(HasFolder(PickRow(FolderRow("a/"), 0))).toBe(true)
})
