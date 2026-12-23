import { Context, Effect, Exit, Layer, Option, Scope } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { PreviewBound, PreviewLimit } from "@/shared/config/preview.config"
import { ObjectNotFound, ObjectUnaddressable, StateError } from "@/shared/dto/error.dto"
import { IsAddressable } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"
import type { PreviewRequest } from "@/shared/dto/preview.dto"

import type { Call } from "../entity/call.entity"
import type { DiskError, DiskVersion } from "../entity/disk.entity"
import { IsStrongEtag } from "../entity/object.entity"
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

/** Every file has a folder of its own, so that it keeps its name. */
interface Folder {
  readonly directory: string
  /** Closing it deletes the folder. */
  readonly scope: Scope.Closeable
}

/** One temporary copy for previews. */
interface Copy extends Folder {
  /** The described version it holds. Undefined until all bytes are there. */
  version: string | undefined
  size: number
  /** Requests that write or answer with it now. */
  user: number
}

/**
 * A file that another app was given. It belongs to the user from then on and may hold their edits, so nothing here
 * shows it, writes to it or drops it before the program ends.
 */
interface Gift {
  readonly directory: string
  readonly version: string
  /** How it was when it was given. */
  readonly written: DiskVersion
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
  /** The last file given for each object address. */
  const gift = new Map<string, Gift>()

  /** Makes a copy the most recent one. */
  const touch = (address: string, own: Copy) => {
    copy.delete(address)
    copy.set(address, own)
  }

  /**
   * Makes room. What is in use or was only just shown stays. All that has to go is chosen and forgotten in one step:
   * the disk is slow, and meanwhile somebody may be shown one of the copies that are still to be deleted.
   */
  const trim = Effect.suspend(() => {
    let [byte, count] = [0, 0]
    const old: Copy[] = []
    for (const [address, one] of Array.from(copy).toReversed()) {
      if (one.user > 0) continue
      byte += one.size
      if (one.version !== undefined && (++count <= cache.count || byte <= cache.byte)) continue
      byte -= one.size
      copy.delete(address)
      old.push(one)
    }
    // Nobody has to wait for it, only the end of the program does.
    return Effect.forEach(old, (one) => Scope.close(one.scope, Exit.void), { discard: true }).pipe(
      Effect.uninterruptible,
      Effect.forkIn(scope, { startImmediately: true })
    )
  })

  const makeFolder = Effect.gen(function* () {
    const own = yield* Scope.fork(scope)
    const directory = yield* path.temporary.pipe(
      Scope.provide(own),
      Effect.mapError(toStateError),
      Effect.tapError(() => Scope.close(own, Exit.void))
    )
    const folder: Folder = { directory, scope: own }
    return folder
  })
  const makeCopy = Effect.map(makeFolder, (folder): Copy => ({ ...folder, version: undefined, size: 0, user: 0 }))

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
    const { version } = described
    /** Whether a copy of `known` still has the bytes of the object. */
    const isCurrent = (known: string | undefined) => known === version && IsStrongEtag(head.etag)
    /** Writes exactly `size` bytes or fails. */
    const write = Effect.fnUntraced(function* (directory: string, replace: DiskVersion | null) {
      const range = cut ? { range: { start: 0, end: size - 1 } } : {}
      const { body } = yield* object.read(connection, { bucket, key, version: head, ...range })
      return yield* path.save({ directory, name, size, replace }, body)
    }, Effect.scoped)
    const fileIn = (directory: string) => Effect.map(path.exist(directory, [name]), ([found]) => found)

    if (request.bound === PreviewBound.NONE) {
      const give = Effect.gen(function* () {
        const known = gift.get(place)
        // Opening an object twice shows the file that is open already, unless the user has changed that one.
        if (known && isCurrent(known.version)) {
          const { size, modifiedEpoch } = known.written
          const found = yield* fileIn(known.directory)
          if (found?.size === size && found.modifiedEpoch === modifiedEpoch) return known.directory
        }
        const { directory, scope } = yield* makeFolder
        const written = yield* write(directory, null).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))
        gift.set(place, { directory, version, written })
        return directory
      })
      const directory = yield* mutex.run(`${place}\ngift`, give)
      return { path: `${directory}/${name}`, preview }
    }

    // Two spellings may be one object, and two remotes may lead to it. Its copy has one place.
    return yield* mutex.run(
      address,
      Effect.scoped(
        Effect.gen(function* () {
          const own = yield* hold(address)
          const { directory } = own
          const found = yield* fileIn(directory)
          if (!isCurrent(own.version) || found?.size !== size) {
            own.version = undefined
            yield* write(directory, found ?? null)
            own.version = version
            own.size = size
          }
          return { path: `${directory}/${name}`, preview }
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
