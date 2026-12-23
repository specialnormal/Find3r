import { DateTime, Effect } from "effect"

import { GroupField } from "@/shared/config/listing.config"
import { DefaultOrder } from "@/shared/config/look.config"
import type { Arrangement, ListingGroup } from "@/shared/dto/listing.dto"

import { KindGroup, KindGroupOf } from "./media.usecase"

/** What a row's group follows from. `order` is its `NaturalKey`. */
export interface GroupEntry {
  readonly name: string
  readonly order: string
  readonly folder: boolean
  readonly size: number
  readonly epoch: number
}

export interface Grouped {
  readonly order: Uint32Array
  readonly group: ReadonlyArray<ListingGroup>
  /** From this moment on the labels are those of another day. */
  readonly until: number
}

/** Every label a listing may show in its listed order, and which of them a row belongs to. */
interface Shelf {
  readonly label: ReadonlyArray<string>
  readonly place: (entry: GroupEntry) => number
}

/** Rows handled between two turns of the event loop. */
const slice = 8_192
const folderLabel = "Folders"

const latin = Array.from({ length: 26 }, (_, index) => String.fromCharCode(0x41 + index))
/** Every letter from ko kai to ho nokhuk, without the two vowels ru and lu that Unicode has among them. */
const thai = Array.from({ length: 0x2e }, (_, index) => String.fromCharCode(0x0e01 + index)).filter(
  (letter) => letter !== "\u0e24" && letter !== "\u0e26"
)
const nameLabel = ["0-9", ...latin, ...thai, "Other"]
const nameRank = new Map(nameLabel.slice(1, -1).map((label, index) => [label.toLowerCase(), index + 1]))
/** `NaturalKey` has folded case and accents, put Thai vowels after their consonant, and begins every number with "0". */
const nameShelf: Shelf = {
  label: nameLabel,
  place: ({ order }) => {
    const first = order.charAt(0)
    return first === "0" ? 0 : (nameRank.get(first) ?? nameLabel.length - 1)
  }
}

const kindLabel = Object.values(KindGroup)
const kindShelf: Shelf = { label: kindLabel, place: ({ name }) => kindLabel.indexOf(KindGroupOf(name)) }

/** A shelf of ranges, each from its lower bound up to the one before it. The last bound takes the rest. */
const rangeShelf = (
  range: ReadonlyArray<readonly [least: number, label: string]>,
  read: (entry: GroupEntry) => number
) => {
  const least = range.map(([value]) => value)
  return {
    label: range.map(([, label]) => label),
    place: (entry) => {
      const value = read(entry)
      let at = 0
      while (at < least.length - 1 && value < (least[at] ?? 0)) at++
      return at
    }
  } satisfies Shelf
}

const sizeShelf = rangeShelf(
  [
    [1_000_000_000, "1 GB or more"],
    [100_000_000, "100 MB to 1 GB"],
    [10_000_000, "10 to 100 MB"],
    [1_000_000, "1 to 10 MB"],
    [100_000, "100 KB to 1 MB"],
    [1, "Under 100 KB"],
    [0, "Zero bytes"]
  ],
  ({ size }) => size
)

const Month = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
] as const
/** Earlier years that get a group of their own. */
const yearCount = 20

/** The first moment of a day of the calendar. Whole days are counted by date, because not all of them have 24 hours. */
const dayStart = (year: number, month: number, day: number, zone: DateTime.TimeZone) => {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(date, { timeZone: zone, adjustForTimeZone: true, disambiguation: "compatible" })
  )
}

/** When the next day begins in this zone. */
export const MidnightAfter = (now: number, zone: DateTime.TimeZone): number => {
  const { day, month, year } = DateTime.toParts(DateTime.makeZonedUnsafe(now, { timeZone: zone }))
  return dayStart(year, month, day + 1, zone)
}

const dateShelf = (now: number, zone: DateTime.TimeZone): Shelf => {
  const { day, month, year } = DateTime.toParts(DateTime.makeZonedUnsafe(now, { timeZone: zone }))
  const back = (count: number) => dayStart(year, month, day - count, zone)
  const recent = [
    [back(-1), "Future"],
    [back(0), "Today"],
    [back(1), "Yesterday"],
    [back(7), "Previous 7 Days"],
    [back(30), "Previous 30 Days"]
  ] as const
  const longer = [
    ...Month.slice(0, month)
      .map((label, index) => [dayStart(year, index + 1, 1, zone), label] as const)
      .toReversed(),
    ...Array.from(
      { length: yearCount },
      (_, index) => [dayStart(year - index - 1, 1, 1, zone), String(year - index - 1)] as const
    )
    // The days before today reach into the month or year before. What they cover whole has no rows left.
  ].filter(([least]) => least < back(30))
  return rangeShelf([...recent, ...longer, [Number.NEGATIVE_INFINITY, "Earlier"]], ({ epoch }) => epoch)
}

const shelfOf = (group: GroupField, now: number, zone: DateTime.TimeZone): Shelf | undefined => {
  switch (group) {
    case GroupField.NONE:
      return undefined
    case GroupField.NAME:
      return nameShelf
    case GroupField.KIND:
      return kindShelf
    case GroupField.SIZE:
      return sizeShelf
    case GroupField.MODIFIED:
      return dateShelf(now, zone)
  }
}

/**
 * Puts sorted row numbers together by group without changing the order inside one, so the sort still holds there.
 * Folders come first whatever the direction. Reads nothing but the rows, and gives the event loop regular turns.
 */
export const GroupIndex = Effect.fnUntraced(function* (
  index: Uint32Array,
  entry: ReadonlyArray<GroupEntry>,
  { field, group, order }: Arrangement,
  now: number,
  zone: DateTime.TimeZone
): Effect.fn.Return<Grouped> {
  const shelf = shelfOf(group, now, zone)
  if (shelf === undefined || group === GroupField.NONE) {
    return { order: index, group: [], until: Number.POSITIVE_INFINITY }
  }
  // The listed order is the one the field starts with. Sorting by that field the other way turns the groups round.
  const turned = field === group && order !== DefaultOrder[group]
  const size = shelf.label.length
  const label = [folderLabel, ...(turned ? shelf.label.toReversed() : shelf.label)]
  const count = new Uint32Array(label.length)
  const place = new Uint8Array(index.length)
  for (let at = 0; at < index.length; at++) {
    const item = entry[index[at] ?? 0]
    const rank = item === undefined || item.folder ? 0 : turned ? size - shelf.place(item) : shelf.place(item) + 1
    place[at] = rank
    count[rank] = (count[rank] ?? 0) + 1
    if ((at + 1) % slice === 0) yield* Effect.yieldNow
  }
  const next = new Uint32Array(label.length)
  for (let rank = 1; rank < next.length; rank++) next[rank] = (next[rank - 1] ?? 0) + (count[rank - 1] ?? 0)
  const result = new Uint32Array(index.length)
  for (let at = 0; at < index.length; at++) {
    const rank = place[at] ?? 0
    const offset = next[rank] ?? 0
    result[offset] = index[at] ?? 0
    next[rank] = offset + 1
    if ((at + 1) % slice === 0) yield* Effect.yieldNow
  }
  return {
    order: result,
    group: label.map((text, rank) => ({ label: text, count: count[rank] ?? 0 })).filter((one) => one.count > 0),
    until: group === GroupField.MODIFIED ? MidnightAfter(now, zone) : Number.POSITIVE_INFINITY
  }
})
