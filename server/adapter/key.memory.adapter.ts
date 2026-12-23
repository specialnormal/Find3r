import { Effect, Layer, Option, Redacted } from "effect"

import { KeySourceName } from "@/shared/config/app.config"

import { KeyError, KeyReason, KeySource } from "./key.adapter"

export interface KeyMemoryOption {
  readonly supported: ReadonlyArray<KeySourceName>
  /** Keys already present. `null` stands for content that is not a key. */
  readonly key?: Partial<Record<KeySourceName, Uint8Array | null>>
  readonly unavailable?: ReadonlyArray<KeySourceName>
}

/** Key places with chosen content. Created keys are predictable: 32 bytes of 1, then of 2, and so on. */
export const KeyMemoryFrom = ({ key = {}, supported, unavailable = [] }: KeyMemoryOption) =>
  Layer.sync(KeySource, () => {
    const store = new Map(supported.map((source) => [source, key[source]]))
    let serial = 0
    const failure = (source: KeySourceName, reason: KeyError["reason"]) =>
      new KeyError({ source, reason, detail: `${source}: ${reason}` })
    const read = Effect.fnUntraced(function* (source: KeySourceName) {
      if (unavailable.includes(source) || !store.has(source)) return yield* failure(source, KeyReason.UNAVAILABLE)
      const found = store.get(source)
      if (found === null) return yield* failure(source, KeyReason.INVALID)
      return Option.map(Option.fromUndefinedOr(found), (byte) => Redacted.make(byte))
    })
    return KeySource.of({
      supported,
      read,
      create: Effect.fnUntraced(function* (source) {
        const environment = source === KeySourceName.ENV || source === KeySourceName.ENV_FILE
        if (environment || Option.isSome(yield* read(source))) return yield* failure(source, KeyReason.REFUSED)
        const created = new Uint8Array(32).fill(++serial)
        store.set(source, created)
        return Redacted.make(created)
      })
    })
  })

export const KeyMemoryLayer = KeyMemoryFrom({ supported: [KeySourceName.DATA_FILE] })
