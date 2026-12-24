import { GroupField, ListingLimit, ListingPhase } from "@/shared/config/listing.config"
import type { Row } from "@/shared/dto/object.dto"
import type { Moment } from "@/shared/dto/time.dto"

import { RowCount, type Pane } from "./pane.usecase"
import { ChoiceCount, type Choice } from "./selection.usecase"

const number = new Intl.NumberFormat("en-US")
const unit = ["bytes", "KB", "MB", "GB", "TB", "PB"] as const

export const CountText = (count: number) => number.format(count)
export const ItemText = (count: number) => (count === 1 ? "1 item" : `${CountText(count)} items`)

/** Decimal units, as macOS counts them. */
export const SizeText = (size: number): string => {
  if (size < 1_000) return size === 1 ? "1 byte" : `${size} bytes`
  // Rounding first keeps 999,950 bytes from reading "1000 KB".
  const power = Math.min(Math.floor(Math.log10(size) / 3), unit.length - 1)
  const rounded = (at: number) => Number((size / 1_000 ** at).toFixed(at < 2 ? 0 : at < 3 ? 1 : 2))
  const at = rounded(power) >= 1_000 && power < unit.length - 1 ? power + 1 : power
  return `${CountText(rounded(at))} ${unit[at]}`
}

const sizeOf = (row: ReadonlyArray<Row>) =>
  row.reduce((total, item) => total + (item.kind === "object" ? item.size : 0), 0)

const chosen = (choice: Choice, count: number): string | undefined => {
  const { frozen, row } = choice
  const picked = ChoiceCount(choice)
  if (picked === 0) return
  if (frozen) {
    const more = frozen.manifest.moreExist ? ", more exist" : ""
    return frozen.except.length === 0
      ? `${CountText(picked)} loaded items selected${more}`
      : `${CountText(picked)} of ${CountText(count)} selected${more}`
  }
  const size = sizeOf(row)
  return `${CountText(picked)} of ${CountText(count)} selected${size > 0 ? `, ${SizeText(size)}` : ""}`
}

const progress = {
  [ListingPhase.LOADING]: "loading more…",
  [ListingPhase.IDLE]: "more exist",
  [ListingPhase.PAUSED]: "paused, more exist",
  [ListingPhase.FULL]: `${CountText(ListingLimit.MAXIMUM)} is the most Find3r lists. Search by prefix to find the rest.`,
  [ListingPhase.CROWDED]: "paused because other open folders use all the memory",
  [ListingPhase.COMPLETE]: "",
  [ListingPhase.FAILED]: "the rest could not be read"
} as const satisfies Record<ListingPhase, string>

/** How old the rows of a copy are, and whether newer ones are on their way. */
export const CopyText = ({ label }: Moment, phase: ListingPhase) =>
  phase === ListingPhase.FAILED ? `as of ${label}, not updated` : `as of ${label}, checking…`

/** The status bar's middle: what is selected, or how much of the folder is here. */
export const StatusText = (pane: Pane, choice: Choice): string => {
  const { listing } = pane
  if (!listing) return pane.problem === null ? "Loading…" : ""
  const selected = chosen(choice, RowCount(pane))
  const count =
    listing.arrangement.filter === ""
      ? ItemText(listing.rowCount)
      : `${CountText(listing.rowCount)} of ${ItemText(listing.loadedCount)}`
  const rest = progress[listing.phase]
  if (selected !== undefined) return selected
  if (listing.seen) return `${count}, ${CopyText(listing.seen, listing.phase)}`
  return rest === "" ? count : `${count} loaded, ${rest}`
}

/** Whether the rows shown are only part of the folder, and which way out to offer. */
export const PartialOf = ({ listing }: Pane) => ({
  partial: listing !== null && !listing.complete && !listing.seen,
  more: listing?.phase === ListingPhase.PAUSED,
  retry: listing?.phase === ListingPhase.FAILED,
  search: listing?.phase === ListingPhase.PAUSED || listing?.phase === ListingPhase.FULL,
  /** The rows are still in the provider's order, so they have no groups yet. */
  later: listing !== null && !listing.sorted && listing.arrangement.group !== GroupField.NONE
})

export const LaterText = "Groups appear when loading pauses or ends."

const tailLength = 9
const grapheme = new Intl.Segmenter("und", { granularity: "grapheme" })

/**
 * Splits a name so that a narrow column can cut its middle, as Finder does, and still show how it ends. The cut falls
 * between whole letters, because a Thai vowel or tone mark means nothing on its own.
 */
export const SplitName = (name: string): readonly [head: string, tail: string] => {
  if (name.length <= tailLength * 2) return [name, ""]
  const end = Array.from(grapheme.segment(name.slice(-tailLength * 4)), ({ segment }) => segment)
  // The first piece may be half a letter.
  const tail = end.slice(1).slice(-tailLength).join("")
  return [name.slice(0, name.length - tail.length), tail]
}

const nameLimit = 48
/** For a name inside a sentence, where the page cannot cut it. */
export const ShortName = (name: string): string => {
  const [head, tail] = SplitName(name)
  const letter = Array.from(grapheme.segment(head), ({ segment }) => segment)
  return letter.length > nameLimit ? `${letter.slice(0, nameLimit).join("")}…${tail}` : name
}
