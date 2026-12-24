import { Effect, Layer, Option, Redacted } from "effect"

import { KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { VaultRepository, type VaultRecord } from "./vault.repository"

export interface VaultMemoryOption {
  readonly supported?: ReadonlyArray<KeySourceName>
  readonly record?: VaultRecord
  /** What an older version recorded. */
  readonly former?: VaultRecord
  readonly hasCiphertext?: boolean
  /** Keys already present. `null` stands for content that is not a key. */
  readonly key?: Partial<Record<KeySourceName, Uint8Array | null>>
  readonly unavailable?: ReadonlyArray<KeySourceName>
}

const failure = (reason: StateReason, detail: string) => new StateError({ reason, detail })

/** Any starting state of a data directory, for testing which key `VaultUsecase` picks. A key's fingerprint is its first byte. */
export const VaultMemoryRepositoryFrom = ({
  former,
  hasCiphertext = false,
  key = {},
  record,
  supported = [KeySourceName.DATA_FILE],
  unavailable = []
}: VaultMemoryOption) =>
  Layer.sync(VaultRepository, () => {
    const store = new Map(supported.map((source) => [source, key[source]]))
    let saved = record
    let left = former
    const readKey = (source: KeySourceName) =>
      Effect.suspend(() => {
        if (unavailable.includes(source) || !store.has(source)) {
          return failure(StateReason.KEY_UNAVAILABLE, source)
        }
        const found = store.get(source)
        if (found === null) return failure(StateReason.KEY_INVALID, source)
        return Effect.succeed(Option.map(Option.fromUndefinedOr(found), (byte) => Redacted.make(byte)))
      })
    return VaultRepository.of({
      supported: supported.filter((source) => source !== KeySourceName.KEYCHAIN),
      former: Effect.sync(() => Option.fromUndefinedOr(left)),
      record: Effect.sync(() => Option.fromUndefinedOr(saved)),
      saveRecord: (next) =>
        Effect.suspend(() => {
          if (saved) return failure(StateReason.WRITE, "A vault record exists.")
          saved = next
          return Effect.void
        }),
      hasCiphertext: Effect.succeed(hasCiphertext),
      readKey,
      createKey: (source) =>
        Effect.gen(function* () {
          if (source !== KeySourceName.DATA_FILE || Option.isSome(yield* readKey(source)))
            return yield* failure(StateReason.WRITE, "A key exists.")
          const created = new Uint8Array(32).fill(1)
          store.set(source, created)
          return Redacted.make(created)
        }),
      keepKey: (value) =>
        Effect.suspend(() => {
          const [next, found] = [Redacted.value(value), store.get(KeySourceName.DATA_FILE)]
          if (found && found[0] !== next[0]) return failure(StateReason.WRITE, "Another key is there.")
          store.set(KeySourceName.DATA_FILE, next)
          return Effect.void
        }),
      adopt: (next) =>
        Effect.sync(() => {
          saved = next
          left = undefined
        }),
      tidy: Effect.sync(() => {
        left = undefined
      }),
      fingerprint: (value) => Effect.sync(() => `print-${Redacted.value(value)[0]}`),
      unlock: () => Effect.void
    })
  })

export const VaultMemoryRepositoryLayer = VaultMemoryRepositoryFrom({})
