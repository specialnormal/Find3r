import { Context, Effect, Layer } from "effect"

import { Privacy, PrivacyCode, PrivacyError, type PrivacyKind } from "./privacy.adapter"

export interface PrivacyMemoryInterface {
  /** Makes a file or folder that others may read. */
  readonly expose: (path: string, kind: PrivacyKind) => Effect.Effect<void>
  /** From now on nothing can be closed, as on a disk that knows no owners. */
  readonly refuse: Effect.Effect<void>
  /** Everything there, sorted. */
  readonly path: Effect.Effect<ReadonlyArray<string>>
}

export class PrivacyMemory extends Context.Service<PrivacyMemory, PrivacyMemoryInterface>()("find3r/PrivacyMemory") {}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"))

const make = Effect.sync(() => {
  /** Whether each of them is closed. */
  const closed = new Map<string, boolean>([["", false]])
  let refused = false
  const failure = (path: string, code: string) => Effect.fail(new PrivacyError({ path, code }))
  const look = (path: string) => {
    const found = closed.get(path)
    return found === undefined ? failure(path, PrivacyCode.ABSENT) : Effect.succeed(found)
  }

  const privacy = Privacy.of({
    create: Effect.fnUntraced(function* (path) {
      if (closed.has(path)) return yield* failure(path, PrivacyCode.EXISTS)
      yield* look(parentOf(path))
      if (refused) return yield* failure(path, PrivacyCode.OPEN)
      closed.set(path, true)
    }),
    close: Effect.fnUntraced(function* (path) {
      yield* look(path)
      if (refused) return yield* failure(path, PrivacyCode.OPEN)
      closed.set(path, true)
    }),
    isClosed: (path) => Effect.suspend(() => look(path)),
    // Every file here is empty.
    read: Effect.fnUntraced(function* (path) {
      return (yield* look(path)) ? "" : yield* failure(path, PrivacyCode.OPEN)
    }),
    repair: (path) => `close ${path}`
  })
  const memory = PrivacyMemory.of({
    expose: (path) => Effect.sync(() => void closed.set(path, false)),
    refuse: Effect.sync(() => void (refused = true)),
    path: Effect.sync(() => Array.from(closed.keys()).filter(Boolean).sort())
  })
  return Context.empty().pipe(Context.add(Privacy, privacy), Context.add(PrivacyMemory, memory))
})

export const PrivacyMemoryLayer = Layer.effectContext(make)
