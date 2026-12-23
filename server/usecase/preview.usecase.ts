import { Context, Effect, Layer, Option, Scope, Semaphore } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { ObjectNotFound, ObjectUnaddressable, StateError } from "@/shared/dto/error.dto"
import { DisplayName, IsAddressable, NormalKey } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import type { Call } from "../entity/call.entity"
import type { DiskError } from "../entity/disk.entity"
import type { ObjectHead } from "../entity/object.entity"
import { ObjectRepository } from "../repository/object.repository"
import { PathRepository } from "../repository/path.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { InlineTypeOf, PreviewKindOf, SafeName } from "./media.usecase"
import { MakeMutex } from "./signal.usecase"

export interface PreviewUsecaseInterface {
  readonly describe: Call<"PreviewDescribe">
  /** Needs a real `PathRepository`, so only the Mac helper exposes it. */
  readonly fetch: Call<"PreviewFetch">
}

export class PreviewUsecase extends Context.Service<PreviewUsecase, PreviewUsecaseInterface>()(
  "find3r/PreviewUsecase"
) {}

const describe = (ref: ObjectRef, { header, size }: ObjectHead): Preview => {
  const name = DisplayName(ref.key)
  const contentType = InlineTypeOf(name, header.contentType)
  const kind = PreviewKindOf(contentType) ?? PreviewKind.NONE
  const long = kind === PreviewKind.TEXT && size > PreviewLimit.TEXT_BYTE
  // A compressed text cannot be cut, and a huge image would fill the client's memory.
  const hidden =
    (long && header.contentEncoding !== undefined) || (kind === PreviewKind.IMAGE && size > PreviewLimit.IMAGE_BYTE)
  if (contentType === undefined || hidden) {
    return {
      ref,
      name,
      kind: PreviewKind.NONE,
      contentType: "application/octet-stream",
      size,
      previewSize: 0,
      automatic: false
    }
  }
  return { ref, name, kind, contentType, size, previewSize: long ? PreviewLimit.TEXT_BYTE : size, automatic: false }
}

const toStateError = ({ detail }: DiskError) => new StateError({ reason: StateReason.WRITE, detail })

const make = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const scope = yield* Scope.Scope
  const gate = yield* Semaphore.make(1)
  const mutex = MakeMutex<string>()
  /** Copies by object address. `slot` is the copy's own folder, so that every file keeps its name. */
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

  const save = Effect.fnUntraced(function* (ref: ObjectRef) {
    const { connection, head } = yield* look(ref)
    const { bucket, key } = ref
    const preview = describe(ref, head)
    const root = yield* folder
    const address = object.locate(connection, { bucket, key })
    const known = copy.get(address)
    const slot = known?.slot ?? ++serial
    const name = `${slot}/${SafeName(preview.name)}`
    const file = { path: `${root}/${name}`, preview }
    const [found] = yield* path.exist(root, [name])
    // Another app may have moved or changed the file it was given.
    if (known?.etag === head.etag && found?.size === head.size) return file
    copy.delete(address)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { body } = yield* object.read(connection, { bucket, key, version: head })
        yield* path.save({ directory: root, name, size: head.size, replace: found ?? null }, body)
      })
    )
    copy.set(address, { slot, etag: head.etag })
    return file
  })

  return PreviewUsecase.of({
    describe: (ref) => Effect.map(look(ref), ({ head }) => describe(ref, head)),
    fetch: (ref) =>
      mutex.run(
        // Two spellings may be one object, whose copy has one place.
        `${ref.remoteId}/${ref.bucket}/${NormalKey(ref.key)}`,
        // The object may be replaced between the look and the download. The second look sees the new one.
        Effect.catchTag(save(ref), "ObjectChanged", () => save(ref)).pipe(
          Effect.catchTags({
            ObjectChanged: () => Effect.fail(new ObjectNotFound({ key: ref.key })),
            DiskError: (error) => Effect.fail(toStateError(error))
          })
        )
      )
  })
})

export const PreviewUsecaseLayer = Layer.effect(PreviewUsecase, make)
