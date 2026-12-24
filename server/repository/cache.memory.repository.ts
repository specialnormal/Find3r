import { Effect, Layer, Option } from "effect"

import type { BucketCopy, ListingCopy, PreviewCopy } from "./cache.mapper"
import { CacheRepository, type CacheShelf } from "./cache.repository"

/** What was kept, by owner and address. Two layers over one of these are two starts of Find3r. */
export interface CacheKept {
  readonly listing: Map<string, ListingCopy>
  readonly bucket: Map<string, BucketCopy>
  readonly preview: Map<string, PreviewCopy>
}
export const MakeCacheKept = (): CacheKept => ({ listing: new Map(), bucket: new Map(), preview: new Map() })

const shelf = <A>(kept: Map<string, A>): CacheShelf<A> => {
  const change = (scope: string | undefined, work: () => void) =>
    Effect.sync(() => {
      if (scope !== undefined) work()
    })
  const nameOf = (...part: ReadonlyArray<string | undefined>) => JSON.stringify(part)
  return {
    read: ({ endpoint, remoteId, scope }, address) =>
      Effect.sync(() => Option.fromUndefinedOr(kept.get(nameOf(remoteId, scope, endpoint, ...address)))),
    save: ({ endpoint, remoteId, scope }, address, copy) =>
      change(scope, () => kept.set(nameOf(remoteId, scope, endpoint, ...address), copy)),
    drop: ({ endpoint, remoteId, scope }, address) =>
      change(scope, () => kept.delete(nameOf(remoteId, scope, endpoint, ...address)))
  }
}

/** Keeps every copy at once and for good. */
export const CacheMemoryRepositoryFrom = (kept: CacheKept) => {
  const remove = (test: (name: string) => boolean) =>
    Effect.sync(() => {
      for (const own of Object.values(kept)) {
        for (const name of own.keys()) if (test(name)) own.delete(name)
      }
    })
  return Layer.succeed(
    CacheRepository,
    CacheRepository.of({
      listing: shelf(kept.listing),
      bucket: shelf(kept.bucket),
      preview: shelf(kept.preview),
      clear: (remoteId) => remove((name) => name.startsWith(`["${remoteId}"`)),
      retain: (remoteId) => remove((name) => !remoteId.some((id) => name.startsWith(`["${id}"`)))
    })
  )
}

export const CacheMemoryRepositoryLayer = Layer.suspend(() => CacheMemoryRepositoryFrom(MakeCacheKept()))
