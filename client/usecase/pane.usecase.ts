import { Equal, Schema } from "effect"

import { PaneConfig } from "@/client/config/finder.config"
import { ListingPhase } from "@/shared/config/listing.config"
import type { ValueOf } from "@/shared/config/value.config"
import { EncodeKey, KeyPrefix } from "@/shared/dto/key.dto"
import { Arrangement, Listing, ListingId, ListingTarget, Revision, type ListingWindow } from "@/shared/dto/listing.dto"
import { type Location, Row } from "@/shared/dto/object.dto"

const Page = Schema.Struct({
  number: Schema.Int,
  listingId: ListingId,
  revision: Revision,
  /** Rows the listing had when this window arrived. A short window is worth asking for again only once it grows. */
  rowCount: Schema.Int,
  row: Schema.Array(Row)
})
type Page = typeof Page.Type

/** Whether a pane has a listing on the server. Only so many may, so columns far from the active one go to sleep. */
export const PaneState = {
  /** Nothing is open. Rows that were loaded stay on screen, and the place in them is kept. */
  ASLEEP: "asleep",
  /** The listing was asked for. */
  OPENING: "opening",
  LIVE: "live",
  /** It could not be opened, and waits to be told to try again. */
  FAILED: "failed"
} as const
export type PaneState = ValueOf<typeof PaneState>

export const WaitState = {
  ASKING: "asking",
  /** There was no answer. It is asked again after a pause, or as soon as there is news of the rows. */
  RESTING: "resting",
  /** There was no answer several times. The user is told, and may ask again. */
  LOST: "lost"
} as const
export type WaitState = ValueOf<typeof WaitState>

/** The wait for the rows to follow the arrangement last asked for. */
const Wait = Schema.Struct({
  /** A new one for each question, so that a clock or a refusal counts only for its own. */
  turn: Schema.Int,
  /** Questions without an answer, one after another. */
  miss: Schema.Int,
  state: Schema.Enum(WaitState),
  /** How the listing was when this was asked. */
  revision: Revision,
  loadedCount: Schema.Int,
  phase: Schema.Enum(ListingPhase)
})
type Wait = typeof Wait.Type

/** One folder or search on screen: a single one in list and icon view, one per column in column view. */
export const Pane = Schema.Struct({
  /** Tells an answer for this pane from one for the pane that was here before. */
  serial: Schema.Int,
  target: ListingTarget,
  state: Schema.Enum(PaneState),
  /** Null until the first page has arrived. The server knows it only while the pane is live. */
  listing: Schema.NullOr(Listing),
  /** The arrangement last asked for. Null when nothing was asked since the listing was opened. */
  sought: Schema.NullOr(Arrangement),
  /** Null when no answer to that is awaited. */
  wait: Schema.NullOr(Wait),
  /** Why it could not be opened. */
  problem: Schema.NullOr(Schema.String),
  /** Rows by window. Only the ones near the visible part are kept. */
  page: Schema.Array(Page),
  /** Windows on their way, so that scrolling does not ask twice. */
  asked: Schema.Array(Schema.String),
  first: Schema.Int,
  last: Schema.Int
})
export interface Pane extends Schema.Schema.Type<typeof Pane> {}

export interface Need {
  readonly listingId: ListingId
  readonly revision: Revision
  readonly offset: number
  readonly limit: number
}

/** Rows to load before the view has reported what fits on screen. */
const firstLook = 60

export const MakePane = (serial: number, target: ListingTarget): Pane => ({
  serial,
  target,
  state: PaneState.ASLEEP,
  listing: null,
  sought: null,
  wait: null,
  problem: null,
  page: [],
  asked: [],
  first: 0,
  last: firstLook
})

/** Lets go of the listing. Whoever closes it on the server must do so before the pane forgets which one it was. */
export const Sleep = (pane: Pane): Pane => ({
  ...pane,
  state: PaneState.ASLEEP,
  sought: null,
  wait: null,
  problem: null,
  asked: []
})

/** The listing, while questions about it can be answered. */
export const LiveListing = ({ listing, state }: Pane): Listing | null => (state === PaneState.LIVE ? listing : null)

/** The arrangement the rows have, or will have once the server has answered. */
export const SoughtBy = ({ listing, sought }: Pane): Arrangement | undefined => sought ?? listing?.arrangement

/** Whether the rows are about to change places because the user asked for that. */
export const IsMoving = (pane: Pane) =>
  LiveListing(pane) !== null && !Equal.equals(SoughtBy(pane), pane.listing?.arrangement)

/** Whether the listing has changed since its arrangement was asked for. */
export const HasNews = ({ listing }: Pane, wait: Wait) =>
  listing?.revision !== wait.revision || listing.loadedCount !== wait.loadedCount || listing.phase !== wait.phase

export const FolderTarget = (location: Location) => ListingTarget.cases.Folder.make({ location })

/** Searching starts below the open folder, because S3 can only match the beginning of a key. */
export const SearchTarget = (location: Location, text: string) =>
  ListingTarget.cases.Search.make({ location, start: KeyPrefix.make(`${location.prefix}${EncodeKey(text)}`) })

const numberOf = (index: number) => Math.floor(index / PaneConfig.PAGE)
const pageAt = ({ page }: Pane, index: number) => page.find(({ number }) => number === numberOf(index))

/** The row at an offset, or undefined while its window is on the way. */
export const RowAt = (pane: Pane, index: number): Row | undefined =>
  index < 0 ? undefined : pageAt(pane, index)?.row[index % PaneConfig.PAGE]

const isCurrent = ({ listing }: Pane, page: Page) =>
  page.listingId === listing?.listingId && page.revision === listing.revision

/** Like `RowAt`, but undefined for a row still on screen from before the rows changed places. */
export const RowNow = (pane: Pane, index: number): Row | undefined => {
  const page = pageAt(pane, index)
  return page && isCurrent(pane, page) ? RowAt(pane, index) : undefined
}

/** How new a window is. Those of another listing are older than all of this one. */
const ageOf = ({ listing }: Pane, page: Page) => (page.listingId === listing?.listingId ? page.revision : 0)

type StaleIndex = {
  readonly listingId: ListingId | undefined
  readonly revision: Revision | undefined
  readonly best: Map<string, Page>
}

/**
 * The newest held page for each key, keyed by the immutable page array. Only the kept windows are walked, so the map
 * holds at most `KEEP x PAGE` keys however large the folder is. Building it is deferred until a stale row is drawn.
 */
const StaleIndexes = new WeakMap<ReadonlyArray<Page>, StaleIndex>()

const staleIndex = (pane: Pane): Map<string, Page> => {
  const known = StaleIndexes.get(pane.page)
  const listingId = pane.listing?.listingId
  const revision = pane.listing?.revision
  if (known && known.listingId === listingId && known.revision === revision) return known.best
  const best = new Map<string, Page>()
  for (const other of pane.page) {
    const age = other.listingId === listingId ? other.revision : 0
    for (const { key } of other.row) {
      const held = best.get(key)
      const heldAge = held === undefined ? 0 : held.listingId === listingId ? held.revision : 0
      // Higher age wins; equal age goes to the lower page number, as the scan's `page.number - other.number` did.
      if (held === undefined || age > heldAge || (age === heldAge && other.number < held.number)) {
        best.set(key, other)
      }
    }
  }
  StaleIndexes.set(pane.page, { listingId, revision, best })
  return best
}

/**
 * The row to draw at an offset. While some windows are newer than others, one row may be in two of them, at its old
 * place and at its new one. Only the new one is drawn, because a row on screen is known by its key.
 */
export const RowDrawn = (pane: Pane, index: number): Row | undefined => {
  const page = pageAt(pane, index)
  const row = RowAt(pane, index)
  if (!page || !row || isCurrent(pane, page)) return row
  const age = ageOf(pane, page)
  const held = staleIndex(pane).get(row.key)
  const heldAge = held === undefined ? 0 : held.listingId === pane.listing?.listingId ? held.revision : 0
  // Equal rank (duplicate page numbers) does not hide either row, matching the scan's strict `newer > 0`.
  const elsewhere = held !== undefined && (heldAge > age || (heldAge === age && page.number > held.number))
  return elsewhere ? undefined : row
}

/** Lets go of rows from before the rows changed places, for when a highlight goes by offset. */
export const DropStale = (pane: Pane): Pane => ({ ...pane, page: pane.page.filter((page) => isCurrent(pane, page)) })

/** The offset of a key among the rows held here. Undefined does not mean it is absent from the folder. */
export const IndexOf = ({ page }: Pane, key: string): number | undefined => {
  for (const { number, row } of page) {
    const index = row.findIndex((item) => item.key === key)
    if (index >= 0) return number * PaneConfig.PAGE + index
  }
}

export const RowCount = ({ listing }: Pane) => listing?.rowCount ?? 0

export const RowsBetween = (pane: Pane, start: number, end: number): ReadonlyArray<Row> | undefined => {
  const row: Row[] = []
  for (let index = start; index < end; index++) {
    const found = RowNow(pane, index)
    if (!found) return
    row.push(found)
  }
  return row
}

/** Takes newer facts about the listing. Rows on screen stay until their replacements arrive, so nothing flashes. */
export const Adopt = (pane: Pane, listing: Listing): Pane => {
  const old = pane.listing
  if (old && old.listingId === listing.listingId) {
    if (old.revision > listing.revision) return pane
    // Rows that were read again are never a copy again, so this is late news.
    if (listing.seen && !old.seen) return pane
  }
  const last = numberOf(Math.max(listing.rowCount - 1, 0))
  return {
    ...pane,
    listing,
    problem: null,
    page: listing.rowCount === 0 ? [] : pane.page.filter(({ number }) => number <= last)
  }
}

const ticketOf = ({ listingId, offset, revision }: Pick<Need, "listingId" | "offset" | "revision">) =>
  `${listingId}/${revision}/${offset}`

/** Files a window, unless the listing has moved on since it was asked for. */
export const PutWindow = (pane: Pane, window: ListingWindow): Pane => {
  const { listingId, offset, revision, row } = window
  const asked = pane.asked.filter((ticket) => ticket !== ticketOf(window))
  if (pane.listing?.listingId !== listingId || pane.listing.revision !== revision) return { ...pane, asked }
  const number = numberOf(offset)
  const middle = numberOf((pane.first + pane.last) / 2)
  const page: ReadonlyArray<Page> = [
    ...pane.page.filter((item) => item.number !== number),
    { number, listingId, revision, rowCount: pane.listing.rowCount, row }
  ]
  return {
    ...pane,
    asked,
    page: page
      .toSorted((left, right) => Math.abs(left.number - middle) - Math.abs(right.number - middle))
      .slice(0, PaneConfig.KEEP)
  }
}

/** Gives up on a window that did not come, so that it can be asked for again. */
export const DropNeed = (pane: Pane, need: Pick<Need, "listingId" | "offset" | "revision">): Pane => ({
  ...pane,
  asked: pane.asked.filter((ticket) => ticket !== ticketOf(need))
})

/** Windows to ask for now so that the visible rows, and a little around them, are there and current. */
export const Ask = (pane: Pane): readonly [Pane, ReadonlyArray<Need>] => {
  const { asked, first, last } = pane
  const listing = LiveListing(pane)
  if (!listing || listing.rowCount === 0) return [pane, []]
  const { listingId, revision, rowCount } = listing
  const end = rowCount - 1
  const half = PaneConfig.PAGE / 2
  const from = numberOf(Math.max(Math.min(first, end) - half, 0))
  const to = numberOf(Math.min(last + half, end))
  const need: Need[] = []
  for (let number = from; number <= to; number++) {
    const wanted = { listingId, revision, offset: number * PaneConfig.PAGE, limit: PaneConfig.PAGE }
    const page = pane.page.find((item) => item.number === number)
    const current = page !== undefined && isCurrent(pane, page)
    const short = current && page.row.length < PaneConfig.PAGE && page.rowCount < rowCount
    if ((!current || short) && !asked.includes(ticketOf(wanted))) need.push(wanted)
  }
  return need.length === 0 ? [pane, need] : [{ ...pane, asked: [...asked, ...need.map(ticketOf)] }, need]
}

/** Still fetching, or waiting for its first page. */
export const IsLoading = ({ listing, problem }: Pane) =>
  problem === null && (listing === null || listing.phase === ListingPhase.LOADING)
