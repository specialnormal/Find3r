import { Effect, Layer, Option, Redacted } from "effect"

import { KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { VaultRepository, type VaultRecord } from "./vault.repository"

export interface VaultMemoryOption {
  readonly supported?: ReadonlyArray<KeySourceName>
  readonly record?: VaultRecord
  readonly hasCiphertext?: boolean
  /** Keys already present. `null` stands for content that is not a key. */
  readonly key?: Partial<Record<KeySourceName, Uint8Array | null>>
  readonly unavailable?: ReadonlyArray<KeySourceName>
}

const failure = (reason: StateReason, detail: string) => new StateError({ reason, detail })

/** Any starting state of a data directory, for testing which key `VaultUsecase` picks. A key's fingerprint is its first byte. */
export const VaultMemoryRepositoryFrom = ({
  hasCiphertext = false,
  key = {},
  record,
  supported = [KeySourceName.DATA_FILE],
  unavailable = []
}: VaultMemoryOption) =>
  Layer.sync(VaultRepository, () => {
    const store = new Map(supported.map((source) => [source, key[source]]))
    let saved = record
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
      supported,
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
          if (Option.isSome(yield* readKey(source))) return yield* failure(StateReason.WRITE, "A key exists.")
          const created = new Uint8Array(32).fill(1)
          store.set(source, created)
          return Redacted.make(created)
        }),
      fingerprint: (value) => Effect.sync(() => `print-${Redacted.value(value)[0]}`),
      unlock: () => Effect.void
    })
  })

export const VaultMemoryRepositoryLayer = VaultMemoryRepositoryFrom({})
