import { Context, Schema, type Effect } from "effect"

/** The bytes are damaged, or larger than was allowed. */
export class CompressError extends Schema.TaggedError<CompressError>()("CompressError", {}) {}

/** Zstandard, away from the event loop. */
export interface CompressInterface {
  readonly pack: (plain: Uint8Array) => Effect.Effect<Uint8Array, CompressError>
  /** Fails rather than give more than `limit` bytes. */
  readonly unpack: (packed: Uint8Array, limit: number) => Effect.Effect<Uint8Array, CompressError>
}

export class Compress extends Context.Service<Compress, CompressInterface>()("find3r/Compress") {}
