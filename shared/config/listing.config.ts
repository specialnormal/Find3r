import type { ValueOf } from "./value.config"

export const ListingLimit = {
  /** Keys per provider request. */
  PAGE: 1_000,
  /** Fetching pauses here until the user asks for more. */
  PAUSE: 100_000,
  MAXIMUM: 250_000,
  /** Entries held across every listing. */
  CACHE: 500_000,
  /** Rows one window request may return. */
  WINDOW: 500,
  /** Groups one listing may have. */
  GROUP: 100,
  /** Keys one explicit selection may name. Larger selections use a manifest. */
  SELECTION: 1_000,
  REVALIDATE_MILLIS: 30_000,
  /** A changed listing reloads after this much quiet, unless the max wait comes first. */
  REFRESH_QUIET_MILLIS: 3_000,
  /** Continuous changes never delay a background reload longer than this. */
  REFRESH_MAX_MILLIS: 20_000
} as const

export const SortField = { NAME: "name", SIZE: "size", MODIFIED: "modified", KIND: "kind" } as const
export type SortField = ValueOf<typeof SortField>

/** What rows are put together by. "none" is a choice of its own and never a sort. */
export const GroupField = { NONE: "none", NAME: "name", KIND: "kind", MODIFIED: "modified", SIZE: "size" } as const
export type GroupField = ValueOf<typeof GroupField>

export const SortOrder = { ASCENDING: "ascending", DESCENDING: "descending" } as const
export type SortOrder = ValueOf<typeof SortOrder>

export const ListingPhase = {
  /** Fetching pages. Rows are in provider order. */
  LOADING: "loading",
  /** Nobody watches, so fetching stopped. The cursor is kept. */
  IDLE: "idle",
  /** Stopped at `ListingLimit.PAUSE`. `ListingMore` continues. */
  PAUSED: "paused",
  /** Stopped at `ListingLimit.MAXIMUM`. Offer prefix search. */
  FULL: "full",
  /** Stopped because only watched listings fill the cache. */
  CROWDED: "crowded",
  /** Every key was read and the rows are sorted. */
  COMPLETE: "complete",
  /** A page failed. The rows so far stay; `ListingRefresh` retries. */
  FAILED: "failed"
} as const
export type ListingPhase = ValueOf<typeof ListingPhase>

/**
 * Phases in which no row is on its way unless the user asks. In every other one, a row that is not there may only be
 * not there yet.
 */
export const FinishedPhase: ReadonlyArray<ListingPhase> = [
  ListingPhase.COMPLETE,
  ListingPhase.PAUSED,
  ListingPhase.FULL
]

export const RowKind = { FOLDER: "folder", OBJECT: "object" } as const
export type RowKind = ValueOf<typeof RowKind>
