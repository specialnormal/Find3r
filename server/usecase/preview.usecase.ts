import { Context, Effect, Layer, Option, Scope, Semaphore } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { ObjectNotFound, ObjectUnaddressable, StateError } from "@/shared/dto/error.dto"
import { IsAddressable, NormalKey } from "@/shared/dto/key.dto"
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

const make = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const scope = yield* Scope.Scope
  const gate = yield* Semaphore.make(1)
  const mutex = MakeMutex<string>()
  /**
   * Copies by object address, and a cut one by its length too: whoever asks for the whole object never gets the start
   * of it. `slot` is the copy's own folder, so that every file keeps its name.
   */
  const copy = new Map<string, { readonly slot: number; readonly etag: string }>()
  let directory: string | undefined
  let serial = 0

  /** Made for the first preview, so that the web server never makes one. Deleted with the application's scope. */
  const folder = Effect.gen(function* () {
    directory ??= yield* path.temporary.pipe(Scope.provide(scope), Effect.mapError(toStateError))
    return directory
  }).pipe(gate.withPermit)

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
    const root = yield* folder
    const place = object.locate(connection, { bucket, key })
    const address = cut ? `${place}\n${size}` : place
    const known = copy.get(address)
    const slot = known?.slot ?? ++serial
    const name = `${slot}/${SafeName(preview.name)}`
    const file = { path: `${root}/${name}`, preview }
    const [found] = yield* path.exist(root, [name])
    // Another app may have moved or changed the file it was given.
    if (known?.etag === head.etag && found?.size === size) return file
    copy.delete(address)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const range = cut ? { range: { start: 0, end: size - 1 } } : {}
        const { body } = yield* object.read(connection, { bucket, key, version: head, ...range })
        // It writes exactly `size` bytes or fails.
        yield* path.save({ directory: root, name, size, replace: found ?? null }, body)
      })
    )
    copy.set(address, { slot, etag: head.etag })
    return file
  })

  return PreviewUsecase.of({
    describe: (ref) => Effect.map(look(ref), ({ head }) => DescribePreview(ref, head)),
    fetch: (request) =>
      mutex.run(
        // Two spellings may be one object, whose copy has one place.
        `${request.remoteId}/${request.bucket}/${NormalKey(request.key)}`,
        save(request).pipe(
          // Replaced between the look and the download. Whoever wants the whole object wants the new one, and a bounded
          // request stands for the old one, which the second look refuses.
          Effect.catchTag("ObjectChanged", () => save(request)),
          Effect.catchTag("DiskError", (error) => Effect.fail(toStateError(error)))
        )
      )
  })
})

export const PreviewUsecaseLayer = Layer.effect(PreviewUsecase, make)
