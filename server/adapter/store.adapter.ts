import { Context, Schema, type Effect, type Option } from "effect"

export const StoreReason = {
  READ: "read",
  WRITE: "write",
  /** What is there may not be replaced. */
  EXISTS: "exists",
  /** Not a database, or another program's. It is left as it is. */
  CORRUPT: "corrupt",
  /** One of a newer version, which is left as it is too. */
  NEWER: "newer"
} as const

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  reason: Schema.Enum(StoreReason),
  /** Never quotes content or an absolute path. */
  detail: Schema.String
}) {
  /** What a log shows, since a store that cannot be opened ends the start. */
  override get message() {
    return this.detail
  }
}

export interface StoreRow {
  readonly id: string
  readonly sealed: string
}

/**
 * `DATA_DIR/find3r.db`: one vault record, and one sealed text per remote. It knows nothing of what the texts mean.
 * A write that returned survives a power cut, and one that failed changed nothing.
 */
export interface StoreInterface {
  readonly record: Effect.Effect<Option.Option<string>, StoreError>
  /** The ids of every row, sorted. */
  readonly list: Effect.Effect<ReadonlyArray<string>, StoreError>
  readonly read: (id: string) => Effect.Effect<Option.Option<string>, StoreError>
  readonly write: (row: StoreRow) => Effect.Effect<void, StoreError>
  /** Succeeds for an absent row. */
  readonly remove: (id: string) => Effect.Effect<void, StoreError>
  /** The first record with every row that comes with it, all or nothing. Fails with `exists` when there is a record. */
  readonly begin: (record: string, row: ReadonlyArray<StoreRow>) => Effect.Effect<void, StoreError>
}

export class Store extends Context.Service<Store, StoreInterface>()("find3r/Store") {}
