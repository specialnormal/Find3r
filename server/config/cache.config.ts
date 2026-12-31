import type { ValueOf } from "@/shared/config/value.config"

/** What a cached entry holds. The names are part of the stored format. */
export const CacheKind = { LISTING: "listing", BUCKET: "bucket", PREVIEW: "preview" } as const
export type CacheKind = ValueOf<typeof CacheKind>

const mebibyte = 1024 * 1024

/** Kinds that share one limit. An entry never goes for its age, only for lack of room, the least recently used first. */
export const CacheRoom = {
  TEXT: { kind: [CacheKind.LISTING, CacheKind.BUCKET], size: 64 * mebibyte },
  PREVIEW: { kind: [CacheKind.PREVIEW], size: 256 * mebibyte }
} as const
export type CacheRoom = ValueOf<typeof CacheRoom>

export const CacheLimit = {
  /** Work that may wait to be written. Beyond that the oldest is given up, since it is only a cache. */
  WAITING: 32,
  /**
   * Bytes that copies waiting to be written may take together, counted by the estimates below. Beyond that the oldest
   * is given up as well. A single newest copy is always kept, even when it alone is over this budget.
   */
  WAITING_BYTE: 32 * mebibyte,
  /** Estimated bytes kept for one row of a waiting listing, including keys, numbers and encoder slices. */
  LISTING_ROW_BYTE: 1024,
  /** Estimated bytes kept for one bucket of a waiting bucket list. */
  BUCKET_ROW_BYTE: 256,
  /** The largest preview that is kept. A longer one is read again each time. */
  PREVIEW: 8 * mebibyte,
  /** What one entry may take once it is unpacked. */
  UNPACKED: 128 * mebibyte
} as const
