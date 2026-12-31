import { Context, Effect, Layer, Option } from "effect"

import { Cache, type CacheRow } from "./cache.adapter"

export interface CacheMemoryInterface {
  readonly content: Effect.Effect<ReadonlyArray<CacheRow>>
  /** Puts other bytes into every entry, as a damaged disk would. */
  readonly spoil: Effect.Effect<void>
  /** From now on no cache can be made, as on a disk that refuses. */
  readonly refuse: Effect.Effect<void>
}

export class CacheMemory extends Context.Service<CacheMemory, CacheMemoryInterface>()("find3r/CacheMemory") {}

export type CacheContent = Map<string, CacheRow>

const nameOf = (place: Uint8Array) => place.join()

/** Two layers over one content are two starts of Find3r. */
export const CacheMemoryFrom = (content: CacheContent) =>
  Layer.effectContext(
    Effect.sync(() => {
      let refused = false
      const remove = (test: (row: CacheRow) => boolean) =>
        Effect.sync(() => {
          for (const [name, row] of content) if (test(row)) content.delete(name)
        })
      const cache = Cache.of({
        read: (place) => Effect.sync(() => Option.fromUndefinedOr(content.get(nameOf(place))?.sealed)),
        write: (row) => Effect.sync(() => void content.set(nameOf(row.place), row)),
        touch: (place, used) =>
          Effect.sync(() => {
            const row = content.get(nameOf(place))
            if (row) content.set(nameOf(place), { ...row, used })
          }),
        drop: (place) => Effect.sync(() => void content.delete(nameOf(place))),
        trim: (kind, size) =>
          Effect.sync(() => {
            const own = Array.from(content.values()).filter((row) => kind.includes(row.kind))
            const excess = own.reduce((sum, { sealed }) => sum + sealed.length, 0) - size
            if (excess <= 0) return 0
            let removed = 0
            for (const oldest of own.toSorted((left, right) => left.used - right.used)) {
              if (removed >= excess) break
              content.delete(nameOf(oldest.place))
              removed += oldest.sealed.length
            }
            return removed
          }),
        clear: (remote) => remove((row) => row.remote === remote),
        retain: (remote) => remove((row) => !remote.includes(row.remote)),
        size: Effect.sync(() =>
          refused
            ? Option.none()
            : Option.some(Array.from(content.values()).reduce((sum, { sealed }) => sum + sealed.length, 0))
        ),
        renew: Effect.sync(() => {
          content.clear()
          return !refused
        })
      })
      const memory = CacheMemory.of({
        content: Effect.sync(() => Array.from(content.values())),
        refuse: Effect.sync(() => void (refused = true)),
        spoil: Effect.sync(() => {
          for (const [name, row] of content) content.set(name, { ...row, sealed: row.sealed.map((byte) => byte ^ 1) })
        })
      })
      return Context.empty().pipe(Context.add(Cache, cache), Context.add(CacheMemory, memory))
    })
  )

export const CacheMemoryLayer = Layer.suspend(() => CacheMemoryFrom(new Map()))
