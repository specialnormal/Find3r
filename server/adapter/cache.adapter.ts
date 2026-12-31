import { Context, type Effect, type Option } from "effect"

import type { CacheKind } from "../config/cache.config"

export interface CacheRow {
  /** 32 bytes that stand for what the entry is about. */
  readonly place: Uint8Array
  /** The id of the remote, in plain text, so that its entries can be found when it goes. */
  readonly remote: string
  readonly kind: CacheKind
  /** When it was last of use, in milliseconds. */
  readonly used: number
  readonly sealed: Uint8Array
}

/**
 * Sealed entries that may vanish at any time. Nothing here fails: what cannot be read is not there, what cannot be
 * written is given up, and a database with any damage is made anew.
 */
export interface CacheInterface {
  readonly read: (place: Uint8Array) => Effect.Effect<Option.Option<Uint8Array>>
  /** Replaces the entry of the same place. */
  readonly write: (row: CacheRow) => Effect.Effect<void>
  readonly touch: (place: Uint8Array, used: number) => Effect.Effect<void>
  readonly drop: (place: Uint8Array) => Effect.Effect<void>
  /**
   * Drops the least recently used entries until those of these kinds take at most `size` bytes. Returns how many bytes
   * were dropped. Zero when they already fit.
   */
  readonly trim: (kind: ReadonlyArray<CacheKind>, size: number) => Effect.Effect<number>
  /** Wipes the entries of a remote off the disk. */
  readonly clear: (remote: string) => Effect.Effect<void>
  /** Wipes those of every other remote. */
  readonly retain: (remote: ReadonlyArray<string>) => Effect.Effect<void>
  /** The bytes of all entries. None when there is no cache to write to. */
  readonly size: Effect.Effect<Option.Option<number>>
  /** Throws the whole cache away and begins another. False when that failed, and then there is none. */
  readonly renew: Effect.Effect<boolean>
}

export class Cache extends Context.Service<Cache, CacheInterface>()("find3r/Cache") {}
