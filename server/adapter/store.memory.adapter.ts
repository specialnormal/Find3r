import { Context, Effect, Layer, Option } from "effect"

import { Store, StoreError, StoreReason, type StoreRow } from "./store.adapter"

/** What a data directory's database holds. Two layers over one of these are two starts of Find3r. */
export interface StoreContent {
  record?: string
  readonly row: Map<string, string>
}

export interface StoreMemoryInterface {
  readonly content: Effect.Effect<Readonly<Record<string, string>>>
  /** Puts a row in place, bypassing failures. */
  readonly plant: (row: StoreRow) => Effect.Effect<void>
  /** Fails every change after this many succeed. */
  readonly failAfter: (count: number) => Effect.Effect<void>
}

export class StoreMemory extends Context.Service<StoreMemory, StoreMemoryInterface>()("find3r/StoreMemory") {}

export const StoreMemoryFrom = (content: StoreContent) =>
  Layer.effectContext(
    Effect.sync(() => {
      let budget = Number.POSITIVE_INFINITY
      const failure = (reason: StoreError["reason"]) => new StoreError({ reason, detail: `The store: ${reason}` })
      const change = (work: () => void) =>
        Effect.suspend(() => {
          if (budget-- <= 0) return failure(StoreReason.WRITE)
          return Effect.sync(work)
        })
      const store = Store.of({
        record: Effect.sync(() => Option.fromUndefinedOr(content.record)),
        list: Effect.sync(() => Array.from(content.row.keys()).sort()),
        read: (id) => Effect.sync(() => Option.fromUndefinedOr(content.row.get(id))),
        write: ({ id, sealed }) => change(() => void content.row.set(id, sealed)),
        remove: (id) => change(() => void content.row.delete(id)),
        begin: (record, row) =>
          Effect.suspend(() => {
            if (content.record !== undefined) return failure(StoreReason.EXISTS)
            return change(() => {
              content.record = record
              for (const { id, sealed } of row) content.row.set(id, sealed)
            })
          })
      })
      const memory = StoreMemory.of({
        content: Effect.sync(() => Object.fromEntries(content.row)),
        plant: ({ id, sealed }) => Effect.sync(() => void content.row.set(id, sealed)),
        failAfter: (count) =>
          Effect.sync(() => {
            budget = count
          })
      })
      return Context.empty().pipe(Context.add(Store, store), Context.add(StoreMemory, memory))
    })
  )

export const StoreMemoryLayer = Layer.suspend(() => StoreMemoryFrom({ row: new Map() }))
