import { Schema } from "effect"

import { ListingLimit, RowKind } from "@/shared/config/listing.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import { Manifest, type Listing } from "@/shared/dto/listing.dto"
import { Row, Selection } from "@/shared/dto/object.dto"

import type { Pane } from "./pane.usecase"

const Frozen = Schema.Struct({
  /** Its offsets are the highlight. They mean something only for their revision, so the selection ends with that. */
  manifest: Manifest,
  except: Schema.Array(ObjectKey)
})

/** What is highlighted. Rows are remembered by key; the two offsets only steer the keyboard. */
export const Choice = Schema.Struct({
  row: Schema.Array(Row),
  /** Set instead of `row` when there are too many rows to name one by one. */
  frozen: Schema.NullOr(Frozen),
  /** Where a Shift selection starts. */
  anchor: Schema.NullOr(Schema.Int),
  /** Where the keyboard is. */
  cursor: Schema.NullOr(Schema.Int)
})
export interface Choice extends Schema.Schema.Type<typeof Choice> {}

export const NoChoice: Choice = { row: [], frozen: null, anchor: null, cursor: null }

export const PickRow = (row: Row, index: number): Choice => ({ row: [row], frozen: null, anchor: index, cursor: index })

export const PickRange = (choice: Choice, row: ReadonlyArray<Row>, cursor: number): Choice => ({
  row,
  frozen: null,
  anchor: choice.anchor ?? cursor,
  cursor
})

export const Freeze = (choice: Choice, manifest: Manifest): Choice => ({
  ...choice,
  row: [],
  frozen: { manifest, except: [] }
})

const isInside = ({ end, start }: Manifest, index: number) => index >= start && index < end

const without = (choice: Choice, key: string) => choice.row.filter((row) => row.key !== key)

/** Cmd-click. Returns undefined when the selection has no room for one more name. */
export const ToggleRow = (choice: Choice, row: Row, index: number): Choice | undefined => {
  const at = { anchor: index, cursor: index }
  const { frozen } = choice
  if (frozen) {
    const inside = isInside(frozen.manifest, index)
    const back = frozen.except.includes(row.key)
    if (!inside || (!back && frozen.except.length >= ListingLimit.SELECTION)) return
    const except = back ? frozen.except.filter((key) => key !== row.key) : [...frozen.except, row.key]
    return except.length === frozen.manifest.count ? NoChoice : { ...choice, ...at, frozen: { ...frozen, except } }
  }
  const rest = without(choice, row.key)
  if (rest.length < choice.row.length) return { ...choice, ...at, row: rest }
  return rest.length >= ListingLimit.SELECTION ? undefined : { ...choice, ...at, row: [...rest, row] }
}

export const IsChosen = ({ frozen, row }: Choice, item: Row, index: number): boolean =>
  frozen
    ? isInside(frozen.manifest, index) && !frozen.except.includes(item.key)
    : row.some(({ key }) => key === item.key)

export const ChoiceCount = ({ frozen, row }: Choice) =>
  frozen ? frozen.manifest.count - frozen.except.length : row.length

/** The single chosen row, for actions that make sense for one item only. */
export const OnlyRow = ({ frozen, row }: Choice): Row | undefined => (frozen || row.length !== 1 ? undefined : row[0])

export const ToSelection = ({ frozen, row }: Choice): Selection | undefined => {
  if (frozen) return Selection.cases.Manifest.make({ manifestId: frozen.manifest.manifestId, except: frozen.except })
  return row.length === 0 ? undefined : Selection.cases.Pick.make({ key: row.map(({ key }) => key) })
}

/** Rows no operation accepts, because their keys hold a `.` or `..` segment. */
export const HasUnsafe = ({ row }: Choice) => row.some(({ addressable }) => !addressable)

export const HasFolder = ({ frozen, row }: Choice) =>
  frozen ? frozen.manifest.folderCount > 0 : row.some(({ kind }) => kind === RowKind.FOLDER)

/**
 * What survives when the rows change places. Named rows always do. A frozen selection never does: its highlight is a
 * range of offsets, and nothing here can tell whether the rows now at those offsets are the ones on the server's list.
 * Not even an equal count proves that.
 */
export const Resettle = (choice: Choice, before: Pane, after: Listing): Choice => {
  if (before.listing?.revision === after.revision && before.listing.listingId === after.listingId) return choice
  return choice.frozen ? NoChoice : { ...choice, anchor: null, cursor: null }
}
