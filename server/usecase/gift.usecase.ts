import { Effect, Option } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { PartialPrefix, type DiskFile } from "../entity/disk.entity"
import type { GiftNote } from "../entity/gift.entity"
import { GiftRepository } from "../repository/gift.repository"
import { AlternateName } from "./media.usecase"

/** What Finder writes into every folder that somebody opens. */
const finderFile = ".DS_Store"

/** Whether deleting this loses nothing: we wrote every byte of it. */
const isOurs = Effect.fnUntraced(function* (note: Option.Option<GiftNote>, file: DiskFile) {
  if (file.folder) return false
  // A download that was cut off, which nobody was given.
  if (file.name.startsWith(PartialPrefix) || file.name === finderFile) return true
  if (Option.isNone(note)) return false
  const { digest, modifiedEpoch, name, size } = note.value
  if (file.name !== name || file.size !== size || file.modifiedEpoch !== modifiedEpoch) return false
  // An app may write as many bytes as before and put the old time back.
  return (yield* (yield* GiftRepository).digest(file)) === digest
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

const list = Effect.gen(function* () {
  return yield* (yield* GiftRepository).list
}).pipe(
  Effect.tapError(({ detail }) => Effect.logWarning(`Files given to other apps cannot be listed: ${detail}`)),
  Effect.orElseSucceed(() => [])
)
const settleEvery = Effect.fnUntraced(function* (every: ReadonlyArray<string>) {
  for (const id of every) {
    yield* settle(id).pipe(
      Effect.catch(({ detail }) => Effect.logWarning(`A file given to another app stays where it is: ${detail}`))
    )
  }
})

/**
 * Settles what other apps were given when the scope closes, and now what an earlier run left when it crashed. Nobody
 * waits for the latter.
 */
export const CareForGift = Effect.gen(function* () {
  const old = yield* list
  yield* Effect.addFinalizer(() => Effect.flatMap(list, settleEvery))
  yield* Effect.forkScoped(settleEvery(old))
})
