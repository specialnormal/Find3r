import { expect, it } from "@effect/vitest"

import { FolderRow, ObjectRow, SampleBucket, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { ListingPhase } from "@/shared/config/listing.config"
import { FolderPrefix } from "@/shared/dto/key.dto"
import { ListingId, ManifestId, Revision, type Listing } from "@/shared/dto/listing.dto"

import { SubjectOf } from "./info.usecase"
import { Adopt, FolderTarget, MakePane } from "./pane.usecase"
import { NoChoice, PickRow } from "./selection.usecase"
import { StartModel, type FinderModel } from "./state.usecase"

const inside = (prefix: string): FinderModel => ({
  ...StartModel,
  pane: [MakePane(1, FolderTarget({ ...SampleLocation, prefix: FolderPrefix.make(prefix) }))]
})
const file = ObjectRow("trip/a.txt", 12)

it("tells about the selection, and about the folder without one", () => {
  const trip = inside("trip/")
  expect(SubjectOf(StartModel)).toBeUndefined()
  expect(SubjectOf(trip)).toMatchObject({ _tag: "One", name: "trip", ref: { key: "trip/" } })
  expect(SubjectOf(inside(""))).toEqual({ _tag: "Bucket", name: SampleBucket, count: 0, complete: false })
  expect(SubjectOf({ ...trip, choice: PickRow(file, 0) })).toMatchObject({ name: "a.txt", ref: { key: "trip/a.txt" } })
  const several = { ...NoChoice, row: [file, ObjectRow("trip/b.txt", 5), FolderRow("trip/day/")] }
  expect(SubjectOf({ ...trip, choice: several })).toEqual({ _tag: "Many", count: 3, folderCount: 1, size: 17 })
})

it("counts a selection that the server holds", () => {
  const manifest = {
    manifestId: ManifestId.make("00000002-0000-4000-8000-000000000001"),
    listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
    revision: Revision.make(1),
    start: 0,
    end: 5_000,
    count: 5_000,
    folderCount: 20,
    size: 900,
    moreExist: false
  }
  const choice = { ...NoChoice, frozen: { manifest, except: [file.key] } }
  expect(SubjectOf({ ...inside(""), choice })).toEqual({ _tag: "Many", count: 4_999, folderCount: 20, size: 900 })
})

it("counts a bucket shown from a copy as whole, because it was", () => {
  const model = inside("")
  const listing: Listing = {
    listingId: ListingId.make("00000001-0000-4000-8000-000000000001"),
    revision: Revision.make(1),
    target: FolderTarget(SampleLocation),
    arrangement: model.arrangement,
    phase: ListingPhase.LOADING,
    rowCount: 3,
    loadedCount: 3,
    complete: false,
    sorted: true,
    group: [],
    failure: null
  }
  const of = (own: Listing) => SubjectOf({ ...model, pane: model.pane.map((pane) => Adopt(pane, own)) })
  expect(of(listing)).toMatchObject({ count: 3, complete: false })
  expect(of({ ...listing, seen: { epoch: 0, label: "24 Dec 2026, 14:02" } })).toMatchObject({
    count: 3,
    complete: true
  })
})
