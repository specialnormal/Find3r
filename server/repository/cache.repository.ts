import { Clock, Context, Effect, Latch, Layer, Option, type Schema } from "effect"

import type { RemoteId } from "@/shared/dto/remote.dto"

import { Cache, type CacheRow } from "../adapter/cache.adapter"
import { Compress } from "../adapter/compress.adapter"
import { Vault } from "../adapter/vault.adapter"
import { CacheKind, CacheLimit, CacheRoom } from "../config/cache.config"
import type { Connection } from "../entity/connection.entity"
import { FaultSource, Watched } from "../entity/report.entity"
import {
  DecodeBucket,
  DecodeListing,
  DecodePreview,
  EncodeBucket,
  EncodeListing,
  EncodePreview,
  type BucketCopy,
  type ListingCopy,
  type PreviewCopy
} from "./cache.mapper"

/** Whose entries these are. A connection without a scope is only being tried out, and nothing is kept for it. */
export type CacheOwner = Pick<Connection, "remoteId" | "endpoint" | "scope">

/** Copies of one kind, by address. */
export interface CacheShelf<A> {
  /** None when there is no copy or it is of no use. */
  readonly read: (owner: CacheOwner, address: ReadonlyArray<string>) => Effect.Effect<Option.Option<A>>
  /** Returns at once. The copy is written later, or given up when too much is waiting. */
  readonly save: (owner: CacheOwner, address: ReadonlyArray<string>, copy: A) => Effect.Effect<void>
  /** Also stops a copy that still waits to be written. */
  readonly drop: (owner: CacheOwner, address: ReadonlyArray<string>) => Effect.Effect<void>
}

/**
 * What was seen last, sealed in `cache.db`. It never fails: whatever goes wrong only means that something is not there.
 * Nothing in it is proof of what the provider has now.
 */
export interface CacheRepositoryInterface {
  /** Folders by bucket and prefix. */
  readonly listing: CacheShelf<ListingCopy>
  /** The buckets of a remote. There is one list, so the address is empty. */
  readonly bucket: CacheShelf<BucketCopy>
  /** Previews by bucket, key and size, since the start of a long text is another preview than more of it. */
  readonly preview: CacheShelf<PreviewCopy>
  /**
   * Wipes all that was kept for a remote whose connection had this scope. Nothing is kept for that one any more, because
   * something that was asked before may be answered only later.
   */
  readonly clear: (remoteId: RemoteId, scope?: string) => Effect.Effect<void>
  /** Wipes what was kept for every other remote. */
  readonly retain: (remoteId: ReadonlyArray<RemoteId>) => Effect.Effect<void>
  /** The bytes of all copies. None when there is no cache. */
  readonly size: Effect.Effect<Option.Option<number>>
  /**
   * Throws everything away, with what still waits to be written. A folder that was read before does not come back when
   * it is saved only now. False when no new cache could be made.
   */
  readonly renew: Effect.Effect<boolean>
}

export class CacheRepository extends Context.Service<CacheRepository, CacheRepositoryInterface>()(
  "find3r/CacheRepository"
) {}

/** Raise it with every change of what an entry holds. Older entries are then never found. */
const Format = 1

/** Work of the writer. `gone` means that its result is not wanted any more. */
interface Task {
  readonly remoteId: RemoteId
  readonly run: Effect.Effect<CacheRow, unknown>
  /** Estimated bytes that the copy holds while it waits. */
  readonly weight: number
  gone: boolean
}

export const CacheRepositoryLayer = Layer.effect(
  CacheRepository,
  Effect.gen(function* () {
    const [cache, compress, vault] = [yield* Cache, yield* Compress, yield* Vault]
    /** By address, so that a newer copy takes the place of one that still waits. */
    const waiting = new Map<string, Task>()
    /** Sum of the weights of the tasks in `waiting`. */
    let waitingWeight = 0
    let running: { readonly name: string; readonly task: Task } | undefined
    const wake = yield* Latch.make()
    const ended = new Set<string>()
    /** When everything was thrown away. */
    let renewed = 0

    const forget = (name: string) => {
      const task = waiting.get(name)
      if (task === undefined) return
      waiting.delete(name)
      waitingWeight -= task.weight
    }

    const queue = (name: string, task: Omit<Task, "gone">) =>
      Effect.sync(() => {
        forget(name)
        waiting.set(name, { ...task, gone: false })
        waitingWeight += task.weight
        // Keep at least the newest task, even when it alone is over the weight budget.
        while (waiting.size > CacheLimit.WAITING || (waiting.size > 1 && waitingWeight > CacheLimit.WAITING_BYTE)) {
          const [oldest] = waiting.keys()
          if (oldest === undefined) break
          forget(oldest)
        }
        wake.openUnsafe()
      })

    const cancel = (test: (name: string, task: Task) => boolean) => {
      for (const [name, task] of waiting) if (test(name, task)) forget(name)
      if (running && test(running.name, running.task)) running.task.gone = true
    }

    /** Only the room that the written entry belongs to can have grown. */
    const makeRoom = (kind: CacheKind) =>
      Effect.gen(function* () {
        for (const room of Object.values(CacheRoom)) {
          if (room.kind.some((own) => own === kind)) yield* cache.trim(room.kind, room.size)
        }
      })

    const writeNext = Effect.gen(function* () {
      const [next] = waiting
      if (!next) {
        wake.closeUnsafe()
        return yield* wake.await
      }
      const [name, task] = next
      forget(name)
      running = { name, task }
      const row = yield* Effect.option(task.run)
      // From here on nothing yields before the write, so what is dropped now cannot come back.
      if (Option.isSome(row) && !task.gone) {
        yield* cache.write(row.value)
        yield* makeRoom(row.value.kind)
      }
      running = undefined
      yield* Effect.yieldNow
    })
    yield* Effect.forkScoped(Watched(FaultSource.CACHE)(Effect.forever(writeNext)))

    const shelf = <A>(
      kind: CacheKind,
      weigh: (copy: A) => number,
      encode: (copy: A) => Effect.Effect<Uint8Array, Schema.SchemaError>,
      decode: (byte: Uint8Array) => Effect.Effect<A, unknown>
    ): CacheShelf<A> => {
      /** Everything that decides whether a copy fits. It names the place, and the seal is bound to it as well. */
      const nameOf = ({ endpoint, remoteId, scope }: CacheOwner, address: ReadonlyArray<string>) =>
        scope === undefined || ended.has(scope)
          ? Option.none<string>()
          : Option.some(JSON.stringify([Format, kind, remoteId, scope, endpoint, ...address]))
      return {
        read: (owner, address) =>
          Effect.gen(function* () {
            const name = yield* Effect.fromOption(nameOf(owner, address))
            const place = yield* vault.name(name)
            const sealed = yield* Effect.flatMap(cache.read(place), Effect.fromOption)
            const packed = yield* vault.unwrap(sealed, name)
            const copy = yield* decode(yield* compress.unpack(packed, CacheLimit.UNPACKED))
            // Its scope may have ended meanwhile.
            yield* Effect.fromOption(nameOf(owner, address))
            yield* cache.touch(place, yield* Clock.currentTimeMillis)
            return copy
          }).pipe(Effect.option),
        save: (owner, address, copy) =>
          Option.match(nameOf(owner, address), {
            onNone: () => Effect.void,
            onSome: (name) => {
              const { remoteId } = owner
              const run = Effect.gen(function* () {
                const place = yield* vault.name(name)
                const sealed = yield* vault.wrap(yield* compress.pack(yield* encode(copy)), name)
                return { place, remote: remoteId, kind, used: yield* Clock.currentTimeMillis, sealed }
              })
              return queue(name, { remoteId, run, weight: weigh(copy) })
            }
          }),
        drop: (owner, address) =>
          Effect.gen(function* () {
            const name = yield* Effect.fromOption(nameOf(owner, address))
            cancel((one) => one === name)
            yield* cache.drop(yield* vault.name(name))
          }).pipe(Effect.ignore)
      }
    }

    const listing = shelf(
      CacheKind.LISTING,
      (copy) => copy.row.length * CacheLimit.LISTING_ROW_BYTE,
      EncodeListing,
      DecodeListing
    )

    return CacheRepository.of({
      listing: {
        ...listing,
        save: (owner, address, copy) => (copy.seen < renewed ? Effect.void : listing.save(owner, address, copy))
      },
      bucket: shelf(
        CacheKind.BUCKET,
        (copy) => Math.max(1, copy.bucket.length) * CacheLimit.BUCKET_ROW_BYTE,
        EncodeBucket,
        DecodeBucket
      ),
      preview: shelf(CacheKind.PREVIEW, (copy) => copy.byte.length, EncodePreview, DecodePreview),
      clear: (remoteId, scope) =>
        Effect.suspend(() => {
          if (scope !== undefined) ended.add(scope)
          cancel((_, task) => task.remoteId === remoteId)
          return cache.clear(remoteId)
        }),
      retain: (remoteId) => cache.retain(remoteId),
      size: cache.size,
      renew: Effect.gen(function* () {
        renewed = yield* Clock.currentTimeMillis
        cancel(() => true)
        return yield* cache.renew
      })
    })
  })
)
