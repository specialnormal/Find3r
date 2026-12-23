import { Effect, Option, Semaphore, Stream, type Scope } from "effect"

import { AppConfig, DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { PreviewLimit } from "@/shared/config/preview.config"
import { StateError } from "@/shared/dto/error.dto"

import type { DiskFile } from "../entity/disk.entity"
import type { GiftNote } from "../entity/gift.entity"
import { GiftRepository } from "../repository/gift.repository"
import { AlternateName } from "./media.usecase"

/** Whether deleting this loses nothing: it is what the note says. No name proves that. */
const isOurs = Effect.fnUntraced(function* (note: Option.Option<GiftNote>, file: DiskFile) {
  if (file.folder || Option.isNone(note)) return false
  const { digest, modifiedEpoch, name, size } = note.value
  if (file.name !== name || file.size !== size || file.modifiedEpoch !== modifiedEpoch) return false
  // An app may write as many bytes as before and put the old time back. What cannot be read is not known to be ours.
  const now = yield* Effect.option((yield* GiftRepository).digest(file))
  return Option.isSome(now) && now.value === digest
})

/** Moves a file to where a person finds it, under the first name that is free. */
const keep = Effect.fnUntraced(function* (file: DiskFile) {
  const gift = yield* GiftRepository
  let name = file.name
  for (let serial = 2; !(yield* gift.keep(file, name)); serial++) {
    name = AlternateName(file.name, serial, (text) => text)
  }
  yield* Effect.logWarning(`Another app changed a file that it was given. It is now in ${DataPath.KEPT}.`)
})

/** Deletes a gift that is as it was given, and keeps everything else. A failure leaves the rest for the next time. */
const settle = Effect.fnUntraced(function* (id: string) {
  const gift = yield* GiftRepository
  const { file, note } = yield* gift.find(id)
  for (const one of file) yield* (yield* isOurs(note, one)) ? gift.remove(one) : keep(one)
  yield* gift.forget(id)
})

const settleEvery = Effect.fnUntraced(function* (every: ReadonlyArray<string>) {
  for (const id of every) {
    yield* settle(id).pipe(
      Effect.catch(({ detail }) => Effect.logWarning(`A file given to another app stays where it is: ${detail}`))
    )
  }
})
const settleSome = Effect.fnUntraced(function* (which: "list" | "earlier") {
  const list = (yield* GiftRepository)[which].pipe(
    Effect.tapError(({ detail }) => Effect.logWarning(`Files given to other apps cannot be listed: ${detail}`)),
    Effect.orElseSucceed(() => [])
  )
  yield* settleEvery(yield* list)
})

/**
 * Settles what other apps were given when the scope closes, and now what an earlier run left when it crashed. Nobody
 * waits for the latter.
 */
export const CareForGift = Effect.gen(function* () {
  yield* Effect.addFinalizer(() => settleSome("list"))
  const { clear } = yield* GiftRepository
  yield* Effect.forkScoped(Effect.andThen(settleSome("earlier"), Effect.ignore(clear)))
})

/** Whole gigabytes, as macOS counts them. */
const reserve = `${PreviewLimit.RESERVE_BYTE / 1_000_000_000} GB`

/** Gives files to other apps, as long as the disk has room for them. */
export const MakeGiver = Effect.gen(function* () {
  const gift = yield* GiftRepository
  yield* CareForGift
  const gate = Semaphore.makeUnsafe(1)
  /** Files on their way, each with what has not arrived. The disk does not know of that yet. */
  const coming = new Set<{ byte: number }>()

  const claim = Effect.fnUntraced(function* (name: string, size: number) {
    // A disk that does not tell is not known to be full, and a write that does not fit fails safely.
    const free = yield* Effect.orElseSucceed(gift.free, () => Number.POSITIVE_INFINITY)
    const promised = Array.from(coming).reduce((sum, { byte }) => sum + byte, 0)
    if (free - promised - size < PreviewLimit.RESERVE_BYTE) {
      return yield* new StateError({
        reason: StateReason.FULL,
        detail: `“${name}” was not opened, because less than ${reserve} would stay free on this disk. Quitting ${AppConfig.NAME} deletes the files it gave to other apps, except changed ones.`
      })
    }
    const own = { byte: size }
    coming.add(own)
    return own
  })

  return <E1, E2, R>(
    name: string,
    size: number,
    read: Effect.Effect<Stream.Stream<Uint8Array, E1>, E2, R | Scope.Scope>
  ) =>
    Effect.acquireUseRelease(
      gate.withPermit(claim(name, size)),
      (own) =>
        Effect.scoped(
          Effect.flatMap(read, (body) =>
            gift.create(
              name,
              size,
              Stream.tap(body, ({ length }) => Effect.sync(() => void (own.byte -= length)))
            )
          )
        ),
      (own) => Effect.sync(() => coming.delete(own))
    )
})
