import { Effect, Option } from "effect"

import { DataPath } from "@/shared/config/app.config"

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
