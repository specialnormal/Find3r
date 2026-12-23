import { Schema } from "effect"

import { ParentPrefix } from "@/shared/dto/key.dto"
import { Location, type Row } from "@/shared/dto/object.dto"

import type { Pane } from "./pane.usecase"
import { Choice } from "./selection.usecase"

/**
 * Rows that move with the pointer. What they are is decided when the drag starts and never again. When something else is
 * highlighted by the time they are dropped, the drop is refused, because nobody sees any more what it would move.
 */
export const Carry = Schema.Struct({
  /** Goes along with the drag, so that a drop can tell it from any other. */
  id: Schema.String,
  /** The folder the rows were listed in, or the one a search was started in. */
  source: Location,
  search: Schema.Boolean,
  choice: Choice
})
export interface Carry extends Schema.Schema.Type<typeof Carry> {}

/** Names a drag by the row that was pressed. */
export const CarryId = ({ serial }: Pane, { key }: Row) => `${serial}:${key}`

export const IsNear = ({ source }: Carry, target: Location) =>
  source.remoteId === target.remoteId && source.bucket === target.bucket

/** Whether these rows may be dropped there: not where they all are already, and not into one of themselves. */
export const CanTake = (carry: Carry | null, target: Location): carry is Carry => {
  if (!carry) return false
  if (!IsNear(carry, target)) return true
  const { choice, search, source } = carry
  if (choice.frozen) return search || target.prefix !== source.prefix
  return (
    choice.row.some(({ key }) => ParentPrefix(key) !== target.prefix) &&
    !choice.row.some(({ key, kind }) => kind === "folder" && target.prefix.startsWith(key))
  )
}
