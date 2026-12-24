import { RowKind } from "@/shared/config/listing.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"

import { RowCount } from "./pane.usecase"
import { PlaceName } from "./place.usecase"
import { ChoiceCount, OnlyRow } from "./selection.usecase"
import { ActivePane, RefOf, type FinderModel } from "./state.usecase"

/** What Get Info tells about: always the selection, or the open folder when nothing is selected. */
export type InfoSubject =
  | { readonly _tag: "One"; readonly name: string; readonly ref: ObjectRef }
  /** A bucket is no object, so the server has no facts about it. */
  | { readonly _tag: "Bucket"; readonly name: string; readonly count: number; readonly complete: boolean }
  /** `size` leaves out what is inside the folders. */
  | { readonly _tag: "Many"; readonly count: number; readonly folderCount: number; readonly size: number }

export const SubjectOf = (model: FinderModel): InfoSubject | undefined => {
  const pane = ActivePane(model)
  if (!pane) return
  const place = pane.target.location
  const { frozen, row } = model.choice
  const only = OnlyRow(model.choice)
  if (only) return { _tag: "One", name: only.name, ref: RefOf(place, only) }
  const count = ChoiceCount(model.choice)
  if (count > 0) {
    const folderCount = frozen?.manifest.folderCount ?? row.filter(({ kind }) => kind === RowKind.FOLDER).length
    const size =
      frozen?.manifest.size ?? row.reduce((total, one) => total + (one.kind === RowKind.OBJECT ? one.size : 0), 0)
    return { _tag: "Many", count, folderCount, size }
  }
  const name = PlaceName(place)
  if (place.prefix === "") {
    const { listing } = pane
    // A copy is of everything that was there.
    const complete = listing !== null && (listing.complete || listing.seen !== undefined)
    return { _tag: "Bucket", name, count: RowCount(pane), complete }
  }
  return {
    _tag: "One",
    name,
    ref: { remoteId: place.remoteId, bucket: place.bucket, key: ObjectKey.make(place.prefix) }
  }
}
