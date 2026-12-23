import { Context, Effect, Layer, Option, Result, Semaphore, type Redacted } from "effect"

import { AppWarning, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { VaultRepository, type VaultRecord } from "../repository/vault.repository"

export interface VaultState {
  readonly source: KeySourceName
  readonly warning: ReadonlyArray<AppWarning>
}

/**
 * Chooses and checks the master key. An entrypoint runs `unlock` before it serves anything and exits on failure.
 *
 * - A recorded key source is the only one tried. A missing key is `key-missing`; a different one is `key-wrong`.
 * - An explicitly configured key that is invalid is `key-invalid`, even when another source would work.
 * - Without a record but with stored remotes it refuses with `key-missing`.
 * - Only an empty data directory may get a new key, from the first supported source that works.
 */
export interface VaultUsecaseInterface {
  /** Repeatable. Later calls return the same state. */
  readonly unlock: Effect.Effect<VaultState, StateError>
}

export class VaultUsecase extends Context.Service<VaultUsecase, VaultUsecaseInterface>()("find3r/VaultUsecase") {}

type Key = Redacted.Redacted<Uint8Array>

interface Choice {
  readonly source: KeySourceName
  readonly key: Key
  readonly warning: ReadonlyArray<AppWarning>
}

/** Sources that exist only because the operator named them. */
const isConfigured = (source: KeySourceName) => source === KeySourceName.ENV_FILE || source === KeySourceName.ENV

const missing = (detail: string) => new StateError({ reason: StateReason.KEY_MISSING, detail })
const absent = (source: KeySourceName) => missing(`The key source "${source}" holds no key. Restore the key to go on.`)

export const VaultUsecaseLayer = Layer.effect(
  VaultUsecase,
  Effect.gen(function* () {
    const vault = yield* VaultRepository
    const gate = yield* Semaphore.make(1)
    const configured = vault.supported.filter(isConfigured)
    let state: VaultState | undefined

    const required = Effect.fnUntraced(function* (source: KeySourceName) {
      if (!vault.supported.includes(source)) return yield* absent(source)
      const key = yield* vault.readKey(source)
      return Option.isSome(key) ? key.value : yield* absent(source)
    })

    /** The recorded source, checked against the recorded fingerprint. Nothing here creates or switches a key. */
    const recall = Effect.fnUntraced(function* (record: VaultRecord) {
      for (const source of configured.filter((value) => value !== record.source)) {
        // Another configured key is not used, but one that is no key at all means the operator made a mistake.
        const other = yield* Effect.result(vault.readKey(source))
        if (Result.isFailure(other) && other.failure.reason === StateReason.KEY_INVALID) return yield* other.failure
      }
      const key = yield* required(record.source)
      if ((yield* vault.fingerprint(key)) !== record.fingerprint) {
        const detail = `The key from "${record.source}" is not the one that protects this directory.`
        return yield* new StateError({ reason: StateReason.KEY_WRONG, detail })
      }
      return key
    })

    /** Uses what is there, which is also how a first start that stopped half way continues. */
    const obtain = Effect.fnUntraced(function* (source: KeySourceName) {
      const found = yield* vault.readKey(source)
      return Option.isSome(found) ? found.value : yield* vault.createKey(source)
    })

    const choose = Effect.gen(function* () {
      const named: Choice[] = []
      for (const source of configured) named.push({ source, key: yield* required(source), warning: [] })
      if (named[0]) return named[0]

      const warning: AppWarning[] = []
      let failure = missing("No key source is available.")
      for (const source of vault.supported) {
        const key = yield* Effect.result(obtain(source))
        if (Result.isSuccess(key)) {
          if (source === KeySourceName.DATA_FILE) warning.push(AppWarning.KEY_BESIDE_DATA)
          const choice: Choice = { source, key: key.success, warning }
          return choice
        }
        // Only a place that cannot be reached may be passed over. A damaged key or a full disk must be seen.
        if (key.failure.reason !== StateReason.KEY_UNAVAILABLE) return yield* key.failure
        failure = key.failure
        if (source === KeySourceName.KEYCHAIN) warning.push(AppWarning.KEYCHAIN_UNAVAILABLE)
      }
      return yield* failure
    })

    const setUp = Effect.gen(function* () {
      if (yield* vault.hasCiphertext) {
        return yield* missing("Remotes are stored here, but the record of the key that protects them is gone.")
      }
      const { key, source, warning } = yield* choose
      yield* vault.saveRecord({ version: 1, source, fingerprint: yield* vault.fingerprint(key), warning })
      return { source, key, warning }
    })

    const open = Effect.gen(function* () {
      const record = yield* vault.record
      const { key, source, warning } = Option.isSome(record)
        ? { ...record.value, key: yield* recall(record.value) }
        : yield* setUp
      yield* vault.unlock(key)
      state = { source, warning }
      return state
    })

    return VaultUsecase.of({
      unlock: gate.withPermit(Effect.suspend(() => (state ? Effect.succeed(state) : open)))
    })
  })
)
