import { Effect, Schema } from "effect"

import { GroupField, ListingLimit, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"

import { ProviderError } from "./error.dto"
import { KeyPrefix } from "./key.dto"
import { Count } from "./number.dto"
import { Location, Row } from "./object.dto"
import { Moment } from "./time.dto"

/** One opened view. Private to the client that opened it, even when the server shares cached entries. */
export const ListingId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("ListingId"))
export type ListingId = typeof ListingId.Type

/** Grows whenever any row's offset may have changed. */
export const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand("Revision"))
export type Revision = typeof Revision.Type

export const Arrangement = Schema.Struct({
  field: Schema.Enum(SortField),
  order: Schema.Enum(SortOrder),
  /** Case-insensitive text a name must contain. Empty shows every row. It covers loaded rows only. */
  filter: Schema.String.check(Schema.isMaxLength(200)),
  /** Rows are put together by this first, then sorted inside each group. A client from before groups sends none. */
  group: Schema.Enum(GroupField).pipe(Schema.withDecodingDefaultKey(Effect.succeed(GroupField.NONE)))
})
export interface Arrangement extends Schema.Schema.Type<typeof Arrangement> {}
/** Whether two arrangements put rows in the same order. */
export const SameArrangement = Schema.toEquivalence(Arrangement)

export const ListingTarget = Schema.TaggedUnion({
  /** The folder's direct children. */
  Folder: { location: Location },
  /** Every key in the bucket that starts with `start`, without folders. Used for prefix search. */
  Search: { location: Location, start: KeyPrefix }
})
export type ListingTarget = typeof ListingTarget.Type

/** Rows that follow each other under one header. A header is not a row and has no offset. */
export const ListingGroup = Schema.Struct({
  label: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})
export interface ListingGroup extends Schema.Schema.Type<typeof ListingGroup> {}

export const Listing = Schema.Struct({
  listingId: ListingId,
  revision: Revision,
  target: ListingTarget,
  arrangement: Arrangement,
  phase: Schema.Enum(ListingPhase),
  /** Rows after the filter. Valid offsets are below this. */
  rowCount: Count,
  /** Entries read from the provider so far. */
  loadedCount: Count,
  /** False until the last page was read. The UI then labels the listing partial. */
  complete: Schema.Boolean,
  /** Rows follow `arrangement`. False means provider order. */
  sorted: Schema.Boolean,
  /**
   * The groups in row order. Their counts add up to `rowCount`. Empty when nothing is grouped or rows are not sorted.
   * At midnight labels may change under the SAME revision, so never keep them by revision alone.
   */
  group: Schema.Array(ListingGroup).check(Schema.isMaxLength(ListingLimit.GROUP)),
  /** Present only in the failed phase. */
  failure: Schema.NullOr(ProviderError),
  /**
   * The rows are a copy from an earlier look at this moment, and nobody has asked the provider since. They may be shown
   * and opened, but nothing may be done to them. The copy goes under the SAME revision when the provider still has
   * exactly these rows. A watched listing is always read again.
   */
  seen: Schema.optionalKey(Moment)
})
export interface Listing extends Schema.Schema.Type<typeof Listing> {}

export const ListingWindow = Schema.Struct({
  listingId: ListingId,
  revision: Revision,
  offset: Count,
  /** Fewer rows than asked for only at the end of the listing. */
  row: Schema.Array(Row).check(Schema.isMaxLength(ListingLimit.WINDOW))
})
export interface ListingWindow extends Schema.Schema.Type<typeof ListingWindow> {}

/** Where a row is in one revision. */
export const ListingPosition = Schema.Struct({
  listingId: ListingId,
  /** The revision asked about. An answer for another one than the client shows is late and must be ignored. */
  revision: Revision,
  /** Null when no row matches. */
  offset: Schema.NullOr(Count)
})
export interface ListingPosition extends Schema.Schema.Type<typeof ListingPosition> {}

/** Where many rows are, all in one revision. */
export const ListingCheck = Schema.Struct({
  listingId: ListingId,
  /** The revision asked about. An answer for another one than the client shows is late and must be ignored. */
  revision: Revision,
  /** One for each key asked about, in the same order. Null when the key is not a row of this revision. */
  offset: Schema.Array(Schema.NullOr(Count)).check(Schema.isMaxLength(ListingLimit.SELECTION)),
  /**
   * Taken in the same moment as the rows: the phase is one of `FinishedPhase` and no reload is due. When false, a null
   * offset means "not there yet".
   */
  finished: Schema.Boolean
})
export interface ListingCheck extends Schema.Schema.Type<typeof ListingCheck> {}

export const ManifestId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("ManifestId"))
export type ManifestId = typeof ManifestId.Type

export const Manifest = Schema.Struct({
  manifestId: ManifestId,
  listingId: ListingId,
  /** The revision asked about. An answer for another one than the client shows is late and must be released. */
  revision: Revision,
  /** Offset of the first row that was frozen. */
  start: Count,
  /** Offset after the last one. Less than was asked for when the listing has fewer rows. */
  end: Count,
  /** Rows captured, for "42,000 loaded items". Always `end - start`. */
  count: Count,
  folderCount: Count,
  /** Known object bytes. Folder contents are not included. */
  size: Count,
  /** The provider holds keys this selection does not. */
  moreExist: Schema.Boolean
})
export interface Manifest extends Schema.Schema.Type<typeof Manifest> {}
