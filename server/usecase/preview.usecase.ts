import { Context, Effect, Exit, Layer, Option, Scope } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { PreviewBound, PreviewLimit } from "@/shared/config/preview.config"
import { ObjectNotFound, ObjectUnaddressable, StateError } from "@/shared/dto/error.dto"
import { IsAddressable } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"
import type { PreviewRequest } from "@/shared/dto/preview.dto"

import type { Call } from "../entity/call.entity"
import type { DiskError } from "../entity/disk.entity"
import { ObjectRepository } from "../repository/object.repository"
import { PathRepository } from "../repository/path.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { BoundSize, DescribePreview } from "./bound.usecase"
import { SafeName } from "./media.usecase"
import { MakeMutex } from "./signal.usecase"

export interface PreviewUsecaseInterface {
  readonly describe: Call<"PreviewDescribe">
  /** Needs a real `PathRepository`, so only the Mac helper exposes it. */
  readonly fetch: Call<"PreviewFetch">
}

export class PreviewUsecase extends Context.Service<PreviewUsecase, PreviewUsecaseInterface>()(
  "find3r/PreviewUsecase"
) {}

const toStateError = ({ detail }: DiskError) => new StateError({ reason: StateReason.WRITE, detail })

/** One temporary copy, in a folder of its own so that every file keeps its name. */
interface Copy {
  readonly directory: string
  /** Closing it deletes the folder. */
  readonly scope: Scope.Closeable
  /** Undefined until all bytes are there. */
  etag: string | undefined
  size: number
  /** Another app was given it and may open it at any time, so it stays until the program ends. */
  given: boolean
  /** Requests that write or answer with it now. */
  user: number
}

export interface PreviewCache {
  /** Bytes that copies for previews may hold together. */
  readonly byte: number
  /** The last so many copies stay in any case. */
  readonly count: number
}

const make = Effect.fnUntraced(function* (cache: PreviewCache) {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const scope = yield* Scope.Scope
  const mutex = MakeMutex<string>()
  /**
   * Copies by object address, and a cut one by its length too: whoever asks for the whole object never gets the start
   * of it. The least recently used comes first.
   */
  const copy = new Map<string, Copy>()

  /** Makes a copy the most recent one. */
  const touch = (address: string, own: Copy) => {
    copy.delete(address)
    copy.set(address, own)
  }

  /** Makes room. What is in use, was given to another app or was only just shown stays. */
  const trim = Effect.gen(function* () {
    let [byte, count] = [0, 0]
    for (const [address, one] of Array.from(copy).toReversed()) {
      // Another request may have been here while the last folder was being deleted.
      if (one.given || one.user > 0 || copy.get(address) !== one) continue
      byte += one.size
      if (one.etag !== undefined && (++count <= cache.count || byte <= cache.byte)) continue
      byte -= one.size
      copy.delete(address)
      yield* Scope.close(one.scope, Exit.void)
    }
  })

  const makeCopy = Effect.gen(function* () {
    const own = yield* Scope.fork(scope)
    const directory = yield* path.temporary.pipe(
      Scope.provide(own),
      Effect.mapError(toStateError),
      Effect.tapError(() => Scope.close(own, Exit.void))
    )
    const fresh: Copy = { directory, scope: own, etag: undefined, size: 0, given: false, user: 0 }
    return fresh
  })

  /** The copy at an address while somebody works with it. The web server never comes here, so it makes no folder. */
  const hold = (address: string) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const known = copy.get(address)
        const own = yield* known ? Effect.succeed(known) : makeCopy
        own.user++
        touch(address, own)
        return own
      }),
      (own) =>
        Effect.suspend(() => {
          own.user--
          // It may have taken long, and only now somebody begins to read it.
          touch(address, own)
          return trim
        })
    )

  const look = Effect.fnUntraced(function* (ref: ObjectRef) {
    const { bucket, key, remoteId } = ref
    if (!IsAddressable(key)) return yield* new ObjectUnaddressable({ key })
    const connection = yield* remote.connect(remoteId)
    const head = yield* object.head(connection, { bucket, key })
    if (Option.isNone(head)) return yield* new ObjectNotFound({ key })
    return { connection, head: head.value }
  })

  const save = Effect.fnUntraced(function* (request: PreviewRequest) {
    const { bucket, key, remoteId } = request
    const ref = { remoteId, bucket, key }
    const { connection, head } = yield* look(ref)
    const described = DescribePreview(ref, head)
    const size = yield* BoundSize(request, described)
    const cut = size < head.size
    const preview = cut ? { ...described, previewSize: size } : described
    const place = object.locate(connection, { bucket, key })
    const address = cut ? `${place}\n${size}` : place
    const name = SafeName(preview.name)
    // Two spellings may be one object, and two remotes may lead to it. Its copy has one place.
    return yield* mutex.run(
      address,
      Effect.scoped(
        Effect.gen(function* () {
          const own = yield* hold(address)
          const { directory } = own
          const file = { path: `${directory}/${name}`, preview }
          const [found] = yield* path.exist(directory, [name])
          // Another app may have moved or changed the file it was given.
          if (own.etag !== head.etag || found?.size !== size) {
            own.etag = undefined
            const range = cut ? { range: { start: 0, end: size - 1 } } : {}
            const { body } = yield* object.read(connection, { bucket, key, version: head, ...range })
            // It writes exactly `size` bytes or fails.
            yield* path.save({ directory, name, size, replace: found ?? null }, body)
            own.etag = head.etag
            own.size = size
          }
          if (request.bound === PreviewBound.NONE) own.given = true
          return file
        })
      )
    )
  })

  return PreviewUsecase.of({
    describe: (ref) => Effect.map(look(ref), ({ head }) => DescribePreview(ref, head)),
    fetch: (request) =>
      save(request).pipe(
        // Replaced between the look and the download. Whoever wants the whole object wants the new one, and a bounded
        // request stands for the old one, which the second look refuses.
        Effect.catchTag("ObjectChanged", () => save(request)),
        Effect.catchTag("DiskError", (error) => Effect.fail(toStateError(error)))
      )
  })
})

export const PreviewUsecaseFrom = (cache: PreviewCache) => Layer.effect(PreviewUsecase, make(cache))

export const PreviewUsecaseLayer = PreviewUsecaseFrom({
  byte: PreviewLimit.COPY_BYTE,
  count: PreviewLimit.COPY_COUNT
})
